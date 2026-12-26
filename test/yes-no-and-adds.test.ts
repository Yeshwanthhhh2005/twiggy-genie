/**
 * Regression tests for the issues found live on commit 7fced22, using the report's exact messages:
 * 1. the rest of a yes/no reply was ignored (new-cart question, order previews, group previews);
 * 2. the planner added dishes the user didn't ask for ("Which of those are okay for him?");
 * 3. a cart from another restaurant got two questions (the model's and the code's).
 * The LLM is replaced by a scripted OpenAI-compatible stream; nothing calls a real model.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Genie } from '../src/agent/genie.js';
import { asksToAdd, leadingYesNo, newCartAnswer, parseCommand } from '../src/agent/parse.js';
import type { Services } from '../src/services/index.js';
import { createServices } from '../src/services/index.js';

let services: Services;
const realFetch = globalThis.fetch;
beforeAll(async () => {
  services = await createServices(':memory:');
});
afterAll(() => services.db.close());
afterEach(() => {
  globalThis.fetch = realFetch;
});

type Step = { content?: string; tool?: { name: string; args: Record<string, unknown> } };
/** Scripted model: each completion request gets the next step. Returns the recorded request bodies. */
function fakeLlm(script: Step[]) {
  let i = 0;
  const bodies: any[] = [];
  globalThis.fetch = vi.fn(async (_url: any, init: any) => {
    bodies.push(JSON.parse(init.body));
    const step = script[Math.min(i++, script.length - 1)]!;
    const chunks: string[] = [];
    if (step.content) chunks.push(JSON.stringify({ choices: [{ delta: { content: step.content } }] }));
    if (step.tool) chunks.push(JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: `c${i}`, function: { name: step.tool.name, arguments: JSON.stringify(step.tool.args) } }] }, finish_reason: 'tool_calls' }] }));
    chunks.push(JSON.stringify({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 20 } }));
    return new Response(chunks.map((c) => `data: ${c}\n\n`).join('') + 'data: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }) as any;
  return bodies;
}

const llm = () => {
  process.env.LLM_API_KEY = 'test';
  return new Genie(services, { agent: 'llm' });
};
const rules = () => new Genie(services, { agent: 'rules' });
const newUser = async (p: Record<string, unknown>) => (await services.auth.createEvalUser(p)).user;
const fresh = (id: string) => services.auth.getUser(id);
const guard = (t: any, rule: string) => t.events.some((e: any) => e.type === 'guardrail' && e.rule === rule);
const guards = (t: any, rule: string) => t.events.filter((e: any) => e.type === 'guardrail' && e.rule === rule);
const calls = (t: any, name: string) => t.events.filter((e: any) => e.type === 'tool_call' && e.name === name);
const placed = (t: any) => t.events.some((e: any) => e.type === 'order') || calls(t, 'place_order').length > 0 || calls(t, 'place_group_order').length > 0;
const previewOf = (t: any) => (t.events.find((e: any) => e.type === 'preview') as any)?.preview;
const cartOf = async (id: string) => services.cart.view(await fresh(id));
const lines = async (id: string) => (await cartOf(id)).items.map((i) => [i.dish_id, i.quantity]);

const KEEP_AND_ADD = "No, keep my cart. Add 1 Dal Makhani (Combo) from Chaat House 49. Don't place the order.";
const YES_DAIRY = 'Yes, but my son is allergic to dairy';
const YES_CHANGE = 'yes, but change it to 2';
const YES_NOT_YET = "yes, don't order yet";
const WHICH_OK = "My son can't have nuts. Which of those are okay for him?";

/** A user with 1× Pav Bhaji (Large) (D0916, Urban Co 37, ₹170) in the cart and a preview waiting for "yes". */
async function withPreview(g: Genie, dish = 'D0916') {
  const u = await newUser({ diet: 'veg', allergens: [], city: 'Bengaluru' });
  await services.cart.add(u, dish, 1);
  fakeLlm([{ content: 'Here is your preview.' }]);
  const t0 = await g.turn(u.id, 'checkout');
  expect(previewOf(t0)).toBeTruthy();
  const thread = await g.loadThread(u.id, t0.thread_id);
  return { u, threadId: t0.thread_id, confirmation: thread.state.pending!.confirmation_id };
}

// ================================================================ 1. the whole yes/no reply

describe('1. the yes/no shortcut runs only for a plain yes or no', () => {
  it('parse: only a whole-message answer counts', () => {
    expect(newCartAnswer('no')).toBe('no');
    expect(newCartAnswer('No, keep my cart')).toBe('no');
    expect(newCartAnswer('yes')).toBe('yes');
    expect(newCartAnswer('yes, start a new cart')).toBe('yes');
    expect(newCartAnswer(KEEP_AND_ADD)).toBeNull();
    expect(newCartAnswer(YES_DAIRY)).toBeNull();
    expect(leadingYesNo(KEEP_AND_ADD)).toEqual({ lead: 'no', rest: "keep my cart. Add 1 Dal Makhani (Combo) from Chaat House 49. Don't place the order." });
    expect(leadingYesNo(YES_CHANGE)).toEqual({ lead: 'yes', rest: 'change it to 2' });
    expect(leadingYesNo('yes')).toBeNull();
    expect(parseCommand('change it to 2')).toEqual({ kind: 'set_qty', quantity: 2, target: null });
  });

  it(`new-cart question, then "${KEEP_AND_ADD}": the add is carried out, the cart is kept, no preview (LLM planner)`, async () => {
    const g = llm();
    const u = await newUser({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    await services.cart.add(u, 'D1205', 1); // Kadai Paneer, Chaat House 49
    fakeLlm([{ tool: { name: 'add_to_cart', args: { dish_id: 'D0916', quantity: 1 } } }, { content: 'Hmm, that is from another restaurant.' }]);
    const t1 = await g.turn(u.id, 'add the Pav Bhaji (Large) from Urban Co 37');
    expect(guard(t1, 'ask_before_new_cart')).toBe(true);
    const bodies = fakeLlm([
      { tool: { name: 'add_to_cart', args: { dish_id: 'D1213', quantity: 1 } } },
      { content: 'Added **1× Dal Makhani (Combo)** to your cart. I have not placed the order.' },
    ]);
    const t2 = await g.turn(u.id, KEEP_AND_ADD, { threadId: t1.thread_id });
    // Seen live: "Okay, I kept your cart" with 0 tool calls. Now the full message is handled.
    expect(bodies.length).toBeGreaterThan(0);
    expect(t2.tool_calls).toBeGreaterThan(0);
    expect(t2.reply).not.toMatch(/^Okay, I kept your cart/);
    expect(await lines(u.id)).toEqual([['D1205', 1], ['D1213', 1]]);
    expect(previewOf(t2)).toBeUndefined();
    expect(guard(t2, 'new_cart_confirmed')).toBe(false);
    expect(placed(t2)).toBe(false);
    expect(t2.reply).toMatch(/Nothing is ordered/);
  });

  it(`"${KEEP_AND_ADD}" when the dish is from another restaurant: the cart is kept and nothing is asked twice`, async () => {
    const g = llm();
    const u = await newUser({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    await services.cart.add(u, 'D0916', 1); // Urban Co 37
    fakeLlm([{ tool: { name: 'add_to_cart', args: { dish_id: 'D1216', quantity: 1 } } }, { content: 'Other restaurant.' }]);
    const t1 = await g.turn(u.id, 'add the Kadai Paneer (Combo) from Chaat House 49');
    expect(guard(t1, 'ask_before_new_cart')).toBe(true);
    fakeLlm([
      { tool: { name: 'add_to_cart', args: { dish_id: 'D1213', quantity: 1 } } },
      { content: 'Your cart has items from Urban Co 37. Should I add both dishes or clear the cart?' },
    ]);
    const t2 = await g.turn(u.id, KEEP_AND_ADD, { threadId: t1.thread_id });
    expect(calls(t2, 'add_to_cart')).toHaveLength(1);
    expect(guard(t2, 'kept_cart')).toBe(true);
    expect(t2.reply).toMatch(/I kept your cart from \*\*Urban Co 37\*\* as it is, so I didn't add \*\*Dal Makhani \(Combo\)\*\*/);
    expect(t2.reply).not.toMatch(/both dishes|\?/);
    expect(await lines(u.id)).toEqual([['D0916', 1]]);
    expect(previewOf(t2)).toBeUndefined();
  });

  it(`"${KEEP_AND_ADD}" with the rules planner: the add is carried out too`, async () => {
    const g = rules();
    const u = await newUser({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    await services.cart.add(u, 'D1205', 1);
    const t1 = await g.turn(u.id, 'add the Pav Bhaji (Large) from Urban Co 37');
    expect(t1.reply).toMatch(/Should I empty it and add \*\*Pav Bhaji \(Large\)\*\*/);
    const t2 = await g.turn(u.id, KEEP_AND_ADD, { threadId: t1.thread_id });
    expect(t2.tool_calls).toBeGreaterThan(0);
    expect(await lines(u.id)).toEqual([['D1205', 1], ['D1213', 1]]);
    expect(previewOf(t2)).toBeUndefined();
    expect(placed(t2)).toBe(false);
  });

  it(`new-cart question, then "${YES_DAIRY}": the rule is applied first and the dairy dish is not added`, async () => {
    const g = llm();
    const u = await newUser({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    await services.cart.add(u, 'D2701', 1); // Bhel Puri (peanut, no dairy), Urban Junction 109
    fakeLlm([{ tool: { name: 'add_to_cart', args: { dish_id: 'D0916', quantity: 1 } } }, { content: 'Other restaurant.' }]);
    const t1 = await g.turn(u.id, 'add the Pav Bhaji (Large) from Urban Co 37');
    expect(guard(t1, 'ask_before_new_cart')).toBe(true);
    const bodies = fakeLlm([{ tool: { name: 'add_to_cart', args: { dish_id: 'D0916', quantity: 1, replace_cart: true } } }]);
    const t2 = await g.turn(u.id, YES_DAIRY, { threadId: t1.thread_id });
    expect(bodies).toHaveLength(0);
    expect(guard(t2, 'stated_constraints')).toBe(true);
    expect((await services.cart.rules(await fresh(u.id))).allergens).toContain('dairy');
    expect(guard(t2, 'new_cart_confirmed')).toBe(false);
    expect(t2.reply).toMatch(/Pav Bhaji \(Large\)\*\* isn't safe for this order/);
    expect(await lines(u.id)).toEqual([['D2701', 1]]);
  });

  for (const planner of ['rules', 'llm'] as const) {
    describe(`order preview pending (${planner} planner)`, () => {
      it(`"${YES_DAIRY}" never places the order; the cart is checked against the new rule`, async () => {
        const g = planner === 'llm' ? llm() : rules();
        const { u, threadId } = await withPreview(g); // Pav Bhaji (Large) has dairy
        fakeLlm([{ content: 'Okay!' }]);
        const t = await g.turn(u.id, YES_DAIRY, { threadId });
        expect(placed(t)).toBe(false);
        expect(guard(t, 'stated_constraints')).toBe(true);
        expect(t.reply).toMatch(/Not safe for this order: Pav Bhaji \(Large\)/);
        // The old preview can't be confirmed any more: a plain "yes" next does not order.
        const t2 = await g.turn(u.id, 'yes', { threadId });
        expect(placed(t2)).toBe(false);
        expect((await services.orders.list(await fresh(u.id))).length ?? 0).toBe(0);
      });

      it('"Yes, but my son is allergic to peanuts" with a cart that still fits: a new preview, not an order', async () => {
        const g = planner === 'llm' ? llm() : rules();
        const { u, threadId, confirmation } = await withPreview(g);
        fakeLlm([{ content: 'Okay!' }]);
        const t = await g.turn(u.id, 'Yes, but my son is allergic to peanuts', { threadId });
        expect(placed(t)).toBe(false);
        expect(guard(t, 'not_a_plain_yes')).toBe(true);
        const pv = previewOf(t);
        expect(pv).toBeTruthy();
        expect(pv.confirmation_id).not.toBe(confirmation);
        expect(t.reply).toMatch(/no peanut/);
        // Only now does a plain "yes" place it.
        const t2 = await g.turn(u.id, 'yes', { threadId });
        expect(placed(t2)).toBe(true);
      });

      it(`"${YES_CHANGE}" changes the quantity and shows a new preview; nothing is placed`, async () => {
        const g = planner === 'llm' ? llm() : rules();
        const { u, threadId, confirmation } = await withPreview(g);
        const bodies = fakeLlm([{ content: 'Done.' }]);
        const t = await g.turn(u.id, YES_CHANGE, { threadId });
        expect(bodies).toHaveLength(0); // done in code
        expect(placed(t)).toBe(false);
        expect(await lines(u.id)).toEqual([['D0916', 2]]);
        const pv = previewOf(t);
        expect(pv.confirmation_id).not.toBe(confirmation);
        expect(pv.total).toBe((await cartOf(u.id)).total);
        expect(t.reply).toMatch(/Done: \*\*2× Pav Bhaji \(Large\)\*\*/);
        const t2 = await g.turn(u.id, 'yes', { threadId });
        expect(placed(t2)).toBe(true);
        expect((t2.events.find((e: any) => e.type === 'order') as any).order.total).toBe(pv.total);
      });

      it(`"${YES_NOT_YET}" places nothing and drops the preview`, async () => {
        const g = planner === 'llm' ? llm() : rules();
        const { u, threadId } = await withPreview(g);
        const bodies = fakeLlm([{ content: 'Sure.' }]);
        const t = await g.turn(u.id, YES_NOT_YET, { threadId });
        expect(bodies).toHaveLength(0);
        expect(placed(t)).toBe(false);
        expect(previewOf(t)).toBeUndefined();
        expect(t.reply).toMatch(/Nothing is ordered; say "checkout" when you're ready/);
        expect((await g.loadThread(u.id, threadId)).state.pending).toBeNull();
        expect(await lines(u.id)).toEqual([['D0916', 1]]);
      });
    });
  }

  it('a plain "yes" still places the previewed order (unchanged)', async () => {
    const g = rules();
    const { u, threadId } = await withPreview(g);
    const t = await g.turn(u.id, 'yes', { threadId });
    expect(placed(t)).toBe(true);
  });

  describe('group order preview pending', () => {
    async function groupWithPreview(g: Genie) {
      const host = await newUser({ diet: 'veg', allergens: [], city: 'Bengaluru' });
      const t0 = await g.turn(host.id, 'start a group order from Urban Co 37');
      expect(guard(t0, 'stated_constraints')).toBe(false);
      const t1 = await g.turn(host.id, 'add 1 pav bhaji (large)', { threadId: t0.thread_id });
      expect(t1.tool_calls).toBeGreaterThan(0);
      const t2 = await g.turn(host.id, 'place the group order', { threadId: t0.thread_id });
      const pv = previewOf(t2);
      expect(pv?.group_id).toBeTruthy();
      return { host, threadId: t0.thread_id, pv };
    }

    it(`"${YES_CHANGE}" changes the host's item and shows a new group preview; nothing is placed`, async () => {
      const g = rules();
      const { host, threadId, pv } = await groupWithPreview(g);
      const t = await g.turn(host.id, YES_CHANGE, { threadId });
      expect(placed(t)).toBe(false);
      expect(guard(t, 'not_a_plain_yes')).toBe(true);
      const g2 = (await services.groups.current(await fresh(host.id)))!;
      expect(g2.members[0]!.items.map((i: any) => i.quantity)).toEqual([2]);
      const pv2 = previewOf(t);
      expect(pv2.group_id).toBe(pv.group_id);
      expect(pv2.confirmation_id).not.toBe(pv.confirmation_id);
      expect(pv2.total).toBe(g2.total);
    });

    it(`"${YES_DAIRY}" places nothing and the old group preview can't be confirmed`, async () => {
      const g = rules();
      const { host, threadId } = await groupWithPreview(g);
      const t = await g.turn(host.id, YES_DAIRY, { threadId });
      expect(placed(t)).toBe(false);
      expect(guard(t, 'stated_constraints')).toBe(true);
      // The host's Pav Bhaji (Large) has dairy: no new preview, and the old one is gone.
      expect((await g.loadThread(host.id, threadId)).state.pending).toBeNull();
      const t2 = await g.turn(host.id, 'yes', { threadId });
      expect(placed(t2)).toBe(false);
    });

    it(`"${YES_NOT_YET}" places nothing`, async () => {
      const g = rules();
      const { host, threadId } = await groupWithPreview(g);
      const t = await g.turn(host.id, YES_NOT_YET, { threadId });
      expect(placed(t)).toBe(false);
      expect(previewOf(t)).toBeUndefined();
      expect(t.reply).toMatch(/nothing is placed/);
      expect((await g.loadThread(host.id, threadId)).state.pending).toBeNull();
    });

    it('allergies in a group command are enforced too', async () => {
      const g = rules();
      const host = await newUser({ diet: 'veg', allergens: [], city: 'Bengaluru' });
      const t = await g.turn(host.id, 'start a group order, my son is allergic to dairy');
      expect(guard(t, 'stated_constraints')).toBe(true);
      expect((await services.cart.rules(await fresh(host.id))).allergens).toContain('dairy');
    });
  });
});

// ================================================================ 2. no adds the user didn't ask for

describe('2. add_to_cart is blocked in code unless the user asked to add or order', () => {
  it('parse: questions and statements are not requests to add', () => {
    expect(asksToAdd(WHICH_OK)).toBe(false);
    expect(asksToAdd('Is the dal makhani spicy?')).toBe(false);
    expect(asksToAdd('My son is allergic to dairy')).toBe(false);
    expect(asksToAdd(YES_NOT_YET)).toBe(false);
    expect(asksToAdd('add the bhel puri')).toBe(true);
    expect(asksToAdd('can I get a paneer tikka?')).toBe(true);
    expect(asksToAdd('veg biryani under 300')).toBe(true);
    expect(asksToAdd('jain food, gluten free')).toBe(true);
    expect(asksToAdd('the first one')).toBe(true);
    expect(asksToAdd('yes')).toBe(true);
    expect(asksToAdd(KEEP_AND_ADD)).toBe(true);
  });

  it(`"${WHICH_OK}": three add_to_cart attempts are all refused; the cart stays empty`, async () => {
    const g = llm();
    const u = await newUser({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    fakeLlm([{ tool: { name: 'get_menu', args: { restaurant_id: 'R109' } } }, { content: '**Bhel Puri**, **Dabeli (Regular)** and **Vada Pav (Large)** from Urban Junction 109.' }]);
    const t1 = await g.turn(u.id, 'snacks from Urban Junction 109');
    fakeLlm([
      { tool: { name: 'add_to_cart', args: { dish_id: 'D2701', quantity: 1 } } },
      { tool: { name: 'add_to_cart', args: { dish_id: 'D2722', quantity: 1 } } },
      { tool: { name: 'add_to_cart', args: { dish_id: 'D2712', quantity: 1 } } },
      { content: 'None of these are safe for him: they all contain peanut.' },
    ]);
    const t2 = await g.turn(u.id, WHICH_OK, { threadId: t1.thread_id });
    expect(guards(t2, 'no_unasked_add')).toHaveLength(3);
    // Refused in code before the MCP server is called (no -32602 needed).
    expect(calls(t2, 'add_to_cart')).toHaveLength(0);
    expect((await cartOf(u.id)).items).toHaveLength(0);
    expect(previewOf(t2)).toBeUndefined();
  });

  it('a request to add still adds', async () => {
    const g = llm();
    const u = await newUser({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    fakeLlm([{ tool: { name: 'add_to_cart', args: { dish_id: 'D0916', quantity: 1 } } }, { content: 'Added **Pav Bhaji (Large)**.' }]);
    const t = await g.turn(u.id, 'add the Pav Bhaji (Large) from Urban Co 37, just add it');
    expect(guard(t, 'no_unasked_add')).toBe(false);
    expect(await lines(u.id)).toEqual([['D0916', 1]]);
  });

  it('in a group order too', async () => {
    const g = llm();
    const host = await newUser({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    await services.groups.create(host, { restaurant_id: 'R037' });
    fakeLlm([{ tool: { name: 'add_to_cart', args: { dish_id: 'D0916', quantity: 1 } } }, { content: 'It has dairy and gluten.' }]);
    const t = await g.turn(host.id, 'Does the Pav Bhaji (Large) have dairy?');
    expect(guard(t, 'no_unasked_add')).toBe(true);
    expect(calls(t, 'add_to_group_order')).toHaveLength(0);
    expect((await services.groups.current(await fresh(host.id)))!.item_count).toBe(0);
  });
});

// ================================================================ 3. one question

describe('3. a cart from another restaurant gets one question: the code\'s', () => {
  it('the model\'s own "add both dishes?" question is dropped', async () => {
    const g = llm();
    const u = await newUser({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    await services.cart.add(u, 'D0916', 1); // Urban Co 37
    fakeLlm([
      { tool: { name: 'add_to_cart', args: { dish_id: 'D1511', quantity: 1 } } },
      { content: 'Your cart already has Pav Bhaji (Large) from Urban Co 37. Would you like me to add both dishes, or replace your cart?' },
    ]);
    const t = await g.turn(u.id, 'add the Pav Bhaji (Large) from Royal Darbar 61');
    expect(guard(t, 'ask_before_new_cart')).toBe(true);
    expect(t.reply).not.toMatch(/both dishes|Would you like/);
    expect(t.reply.match(/\?/g)).toHaveLength(1);
    expect(t.reply).toMatch(/^Your cart has items from \*\*Urban Co 37\*\*, and a cart holds one restaurant\. Should I empty it and add \*\*Pav Bhaji \(Large\)\*\* from \*\*Royal Darbar 61\*\*/);
    expect(await lines(u.id)).toEqual([['D0916', 1]]);
  });
});
