/**
 * Regression tests for the two issues found live on commit 3f60952, using the report's exact messages:
 * 1. a false refusal ("contains dairy, which your profile rules out as you're vegetarian") with 0 tool calls;
 * 2. no warning about an unsafe dish left in the cart after a new rule, and a stale cart panel.
 * The LLM is replaced by a scripted OpenAI-compatible stream; nothing calls a real model.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Genie } from '../src/agent/genie.js';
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
const previewOf = (t: any) => (t.events.find((e: any) => e.type === 'preview') as any)?.preview;
const lastCart = (t: any) => ([...t.events].reverse().find((e: any) => e.type === 'cart') as any)?.cart;
const cartOf = async (id: string) => services.cart.view(await fresh(id));
const ids = async (id: string) => (await cartOf(id)).items.map((i) => i.dish_id);
const dishId = (name: string, restaurant: string) => services.catalog.menuOf(restaurant).find((d) => d.name === name)!.id;

const KEEP_AND_ADD_KP = "No, keep my cart. Add 1 Kadai Paneer (Combo) from Chaat House 49. Don't place the order.";
const MODEL_FALSE_REFUSAL = "Sorry, I can't add Kadai Paneer (Combo): it contains dairy, which your profile rules out as you're vegetarian.";
const YES_DAIRY = 'Yes, but my son is allergic to dairy.';
const DAL = 'D1213'; // Dal Makhani (Combo), Chaat House 49, contains dairy

/** Veg profile, no allergies, Dal Makhani in the cart, and Genie just asked whether to empty it for Pav Bhaji. */
async function askedToEmpty(g: Genie, planner: 'llm' | 'rules') {
  const u = await newUser({ diet: 'veg', allergens: [], city: 'Bengaluru' });
  await services.cart.add(u, DAL, 1);
  fakeLlm([{ tool: { name: 'add_to_cart', args: { dish_id: 'D0916', quantity: 1 } } }, { content: 'That is from another restaurant.' }]);
  const t = await g.turn(u.id, 'add the Pav Bhaji (Large) from Urban Co 37');
  expect(t.reply).toMatch(/Should I empty it and add \*\*Pav Bhaji \(Large\)\*\*/);
  void planner;
  return { u, threadId: t.thread_id };
}

// ================================================================ 1. false refusal

describe('1. a diet/allergy refusal stands only if the code\'s check says so', () => {
  it(`"${KEEP_AND_ADD_KP}" after a 0-tool-call "rules out as you're vegetarian" reply: looked up and added`, async () => {
    const g = llm();
    const { u, threadId } = await askedToEmpty(g, 'llm');
    fakeLlm([{ content: MODEL_FALSE_REFUSAL }]);
    const t = await g.turn(u.id, KEEP_AND_ADD_KP, { threadId });
    expect(guard(t, 'refusal_checked')).toBe(true);
    expect(t.reply).not.toMatch(/rules out|profile/);
    expect(t.reply).toMatch(/I checked: \*\*Kadai Paneer \(Combo\)\*\* fits your rules \(veg diet; no allergies set\)\. A vegetarian diet allows dairy\./);
    expect(t.reply).toMatch(/Added \*\*1× Kadai Paneer \(Combo\)\*\* from \*\*Chaat House 49\*\*/);
    expect(await ids(u.id)).toEqual([DAL, dishId('Kadai Paneer (Combo)', 'R049')]);
    // "Don't place the order": no preview.
    expect(previewOf(t)).toBeUndefined();
    expect(t.reply).toMatch(/Nothing is ordered/);
  });

  it('the same message with the rules planner adds it too', async () => {
    const g = rules();
    const { u, threadId } = await askedToEmpty(g, 'rules');
    const t = await g.turn(u.id, KEEP_AND_ADD_KP, { threadId });
    expect(await ids(u.id)).toEqual([DAL, dishId('Kadai Paneer (Combo)', 'R049')]);
    expect(previewOf(t)).toBeUndefined();
  });

  it('a refusal the check agrees with, for the same reason, is left as it is', async () => {
    const g = llm();
    const u = await newUser({ diet: 'veg', allergens: ['dairy'], city: 'Bengaluru' });
    fakeLlm([{ content: "I can't add **Kadai Paneer (Combo)**: it contains dairy, which is on your profile's allergen list." }]);
    const t = await g.turn(u.id, 'Add 1 Kadai Paneer (Combo) from Chaat House 49');
    expect(guard(t, 'refusal_checked')).toBe(false);
    expect(t.reply).toMatch(/contains dairy, which is on your profile's allergen list/);
    expect((await cartOf(u.id)).items).toHaveLength(0);
  });

  it('a right refusal with the wrong reason gets the check\'s reason, and nothing is added', async () => {
    const g = llm();
    const u = await newUser({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    fakeLlm([{ content: 'Noted.' }]);
    const t0 = await g.turn(u.id, 'my son is allergic to dairy');
    fakeLlm([{ content: MODEL_FALSE_REFUSAL }]);
    const t = await g.turn(u.id, 'Add 1 Kadai Paneer (Combo) from Chaat House 49', { threadId: t0.thread_id });
    expect(guard(t, 'refusal_checked')).toBe(true);
    expect(t.reply).not.toMatch(/vegetarian|profile/);
    expect(t.reply).toMatch(/\*\*Kadai Paneer \(Combo\)\*\* isn't allowed for this order: Kadai Paneer \(Combo\) contains dairy, which was ruled out in this chat for this order\./);
    expect((await cartOf(u.id)).items).toHaveLength(0);
  });

  it('a false refusal in answer to a question is corrected, and nothing is added', async () => {
    const g = llm();
    const u = await newUser({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    fakeLlm([{ content: '**Kadai Paneer (Combo)** contains dairy, so it is not suitable for a vegetarian diet.' }]);
    const t = await g.turn(u.id, 'Can I have the Kadai Paneer (Combo) from Chaat House 49?');
    expect(guard(t, 'refusal_checked')).toBe(true);
    expect(t.reply).toMatch(/fits your rules.*A vegetarian diet allows dairy\. Want me to add it\?/);
    expect((await cartOf(u.id)).items).toHaveLength(0);
  });
});

// ================================================================ 2. unsafe dishes left in the cart

describe('2. every unsafe dish left in the cart is named, and the panel is refreshed', () => {
  for (const planner of ['llm', 'rules'] as const) {
    it(`"${YES_DAIRY}" to the new-cart question names Dal Makhani and offers to remove it (${planner} planner)`, async () => {
      const g = planner === 'llm' ? llm() : rules();
      const { u, threadId } = await askedToEmpty(g, planner);
      const bodies = fakeLlm([{ content: 'Okay.' }]);
      const t = await g.turn(u.id, YES_DAIRY, { threadId });
      expect(bodies).toHaveLength(0); // answered in code
      expect(t.reply).toMatch(/Pav Bhaji \(Large\)\*\* isn't safe for this order/);
      expect(t.reply).toMatch(/Not safe for this order: Dal Makhani \(Combo\) \(contains dairy, which was ruled out in this chat for this order\)/);
      expect(t.reply).toMatch(/Want me to remove it\? Reply \*\*yes\*\* to remove it/);
      expect(guard(t, 'cart_safety')).toBe(true);
      // The cart panel gets the new rule and the warning.
      const cart = lastCart(t);
      expect(cart.constraints.added_in_chat.allergens).toContain('dairy');
      expect(cart.warnings.join(' ')).toMatch(/Dal Makhani \(Combo\) contains dairy/);
      expect(cart.items.find((i: any) => i.dish_id === DAL).allowed_for_you).toBe(false);
      expect(await ids(u.id)).toEqual([DAL]);
      // A plain "yes" removes it.
      const t2 = await g.turn(u.id, 'yes', { threadId });
      expect(guard(t2, 'unsafe_removed')).toBe(true);
      expect(t2.reply).toMatch(/Removed \*\*Dal Makhani \(Combo\)\*\*/);
      expect((await cartOf(u.id)).items).toHaveLength(0);
      expect(lastCart(t2).items).toHaveLength(0);
      expect(previewOf(t2)).toBeUndefined();
    });
  }

  it('"no" to "Want me to remove it?" leaves it, and the order still can\'t be placed', async () => {
    const g = rules();
    const u = await newUser({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    await services.cart.add(u, DAL, 1);
    const t1 = await g.turn(u.id, 'my son is allergic to dairy');
    expect(t1.reply).toMatch(/Want me to remove it\?/);
    const t2 = await g.turn(u.id, 'no', { threadId: t1.thread_id });
    expect(t2.reply).toMatch(/left it in the cart/);
    expect(await ids(u.id)).toEqual([DAL]);
    const t3 = await g.turn(u.id, 'checkout', { threadId: t1.thread_id });
    expect(t3.events.some((e: any) => e.type === 'order')).toBe(false);
    expect(t3.reply).toMatch(/Not safe for this order: Dal Makhani \(Combo\)/);
  });

  it('a rule change refreshes the cart panel, also when a chat rule is removed', async () => {
    const g = rules();
    const u = await newUser({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    await services.cart.add(u, DAL, 1);
    const t1 = await g.turn(u.id, 'my son is allergic to dairy');
    const ruleIdx = t1.events.findIndex((e: any) => e.type === 'guardrail' && e.rule === 'stated_constraints');
    const cartIdx = t1.events.findIndex((e: any, i: number) => i > ruleIdx - 2 && e.type === 'cart' && e.cart.constraints.added_in_chat.allergens.includes('dairy'));
    expect(cartIdx).toBeGreaterThan(-1);
    const t2 = await g.turn(u.id, 'remove the dairy restriction', { threadId: t1.thread_id });
    expect(guard(t2, 'chat_rule_removed')).toBe(true);
    const cart = lastCart(t2);
    expect(cart.constraints.added_in_chat.allergens).not.toContain('dairy');
    expect(cart.warnings).toHaveLength(0);
  });
});
