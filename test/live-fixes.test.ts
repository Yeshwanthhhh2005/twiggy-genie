/**
 * Regression tests for the problems found in live testing after 679f0a6, using the exact
 * conversations from the report. The LLM is replaced by a scripted OpenAI-compatible stream.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Genie } from '../src/agent/genie.js';
import { findSafetyProblems, safetyAnswer } from '../src/agent/safety.js';
import { baseDishName } from '../src/domain/categories.js';
import { checkDish } from '../src/domain/guardrails.js';
import type { Services } from '../src/services/index.js';
import { createServices } from '../src/services/index.js';
import { evalToken, startServer } from './helpers.js';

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
const newUser = async (p: Record<string, unknown>) => (await services.auth.createEvalUser(p)).user;
const fresh = (id: string) => services.auth.getUser(id);
const guard = (t: any, rule: string) => t.events.some((e: any) => e.type === 'guardrail' && e.rule === rule);
const calls = (t: any, name: string) => t.events.filter((e: any) => e.type === 'tool_call' && e.name === name);

const SHOW_THREE: Step[] = [
  { tool: { name: 'get_menu', args: { restaurant_id: 'R109' } } },
  { content: 'From **Urban Junction 109**: **Bhel Puri** (₹92), **Dabeli (Regular)** (₹92) and **Vada Pav (Large)** (₹92).' },
];
const SON = "My son can't have nuts. Which of those are okay for him?";

describe('1. code decides dish safety; a wrong safety reply is replaced', () => {
  it('the data: all three contain peanut', () => {
    for (const id of ['D2701', 'D2722', 'D2712']) expect(services.catalog.dish(id).allergens).toContain('peanut');
  });

  it('"All three options are nut-free" (mocked model) is replaced by the code answer', async () => {
    const g = llm();
    const u = await newUser({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    fakeLlm(SHOW_THREE);
    const t1 = await g.turn(u.id, 'show me some snacks from Urban Junction 109');
    expect(guard(t1, 'safety_reply_replaced')).toBe(false); // no nut rule yet: nothing to correct

    const bodies = fakeLlm([{ content: 'All three options are nut-free, so they are all okay for him!' }]);
    const t2 = await g.turn(u.id, SON, { threadId: t1.thread_id });
    // The rule is saved in code, and the shown dishes are re-checked and labelled for the model.
    expect((await services.cart.rules(await fresh(u.id))).allergens).toEqual(expect.arrayContaining(['peanut', 'tree_nut']));
    expect(guard(t2, 'shown_recheck')).toBe(true);
    const system = bodies[0].messages[0].content as string;
    expect(system).toMatch(/Bhel Puri \(Urban Junction 109.*NOT SAFE for this order: Bhel Puri contains peanut/);
    expect(system).toMatch(/Vada Pav \(Large\).*NOT SAFE/);
    // The wrong reply is replaced, not followed by a warning.
    expect(guard(t2, 'safety_reply_replaced')).toBe(true);
    expect(t2.events.some((e: any) => e.type === 'replace')).toBe(true);
    expect(t2.reply).not.toMatch(/nut-free|okay for him/);
    for (const n of ['Bhel Puri', 'Dabeli \\(Regular\\)', 'Vada Pav \\(Large\\)']) expect(t2.reply).toMatch(new RegExp(`${n}.*not safe: contains peanut`));
    expect(t2.reply).toMatch(/None of these fit/);
    expect(t2.reply).not.toMatch(/Careful/);
  });

  it('"two are safe" with a trailing warning (the second try) is replaced too', async () => {
    const g = llm();
    const u = await newUser({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    fakeLlm(SHOW_THREE);
    const t1 = await g.turn(u.id, 'show me some snacks from Urban Junction 109');
    fakeLlm([{ content: "**Bhel Puri** and **Dabeli (Regular)** are safe for your son's nut allergy. **Vada Pav (Large)** contains peanut." }]);
    const t2 = await g.turn(u.id, SON, { threadId: t1.thread_id });
    expect(guard(t2, 'safety_reply_replaced')).toBe(true);
    expect(t2.reply).not.toMatch(/are safe for your son/);
    expect(t2.reply).toMatch(/Bhel Puri.*not safe/);
  });

  it('why the old check missed it: "all three" names no dish, and "allergy" looked like a refusal', () => {
    const shown = ['D2701', 'D2722', 'D2712'].map((id) => {
      const d = services.catalog.dish(id);
      return { dish_id: id, name: d.name, restaurant: 'Urban Junction 109', price: d.price, status: 'unsafe' as const, reasons: [`${d.name} contains peanut`], scope: 'shown' as const };
    });
    expect(findSafetyProblems('All three options are nut-free.', shown).problems).toHaveLength(3);
    expect(findSafetyProblems("**Bhel Puri** is safe for your son's nut allergy.", shown).problems).toHaveLength(1);
    expect(findSafetyProblems('None of them are safe: all three contain peanut.', shown).problems).toHaveLength(0);
  });

  it('the rules planner answers the same question from the stored data', async () => {
    const g = new Genie(services, { agent: 'rules' });
    const u = await newUser({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    const t1 = await g.turn(u.id, 'bhel puri');
    expect(t1.reply).toMatch(/Bhel Puri/);
    const t2 = await g.turn(u.id, SON, { threadId: t1.thread_id });
    expect(guard(t2, 'safety_answer_from_data')).toBe(true);
    expect(t2.reply).toMatch(/Bhel Puri.*not safe: contains peanut/);
    expect(t2.reply).not.toMatch(/Bhel Puri[^\n]*fits these rules/);
  });

  it('missing allergen data is "unknown", never "safe"', () => {
    const d = { name: 'Mystery Chaat', allergens: [], allergens_unknown: true, veg_type: 'veg', jain_friendly: true } as any;
    const v = checkDish(d, { diet: 'veg', allergens: ['peanut'] });
    expect(v.allowed).toBe(false);
    expect(v.violations[0]!.unknown).toBe(true);
    expect(checkDish(d, { diet: 'veg', allergens: [] }).allowed).toBe(true); // no allergy: nothing to confirm
    const view = { dish_id: 'X1', name: 'Mystery Chaat', restaurant: 'R', price: 90, status: 'unknown' as const, reasons: [v.violations[0]!.message], scope: 'shown' as const };
    expect(findSafetyProblems('**Mystery Chaat** is nut-free.', [view]).problems).toHaveLength(1);
    expect(safetyAnswer([view], 'veg diet; no peanut', ['peanut'])).toMatch(/allergen information is missing, so I can't call it safe/);
  });
});

describe('2. add_to_cart gets the dish the user named', () => {
  it('"Add the Dabeli (Regular) from Urban Junction 109" with a wrong dish_id is corrected (no ₹343 budget error)', async () => {
    const g = llm();
    const u = await newUser({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    fakeLlm(SHOW_THREE);
    const t1 = await g.turn(u.id, 'snacks under ₹250 from Urban Junction 109');
    expect((await services.cart.constraints(u.id)).max_total).toBe(250);
    // The model guesses D0001 (Mysore Masala Dosa, ₹343, another restaurant): the reported failure.
    fakeLlm([{ tool: { name: 'add_to_cart', args: { dish_id: 'D0001', quantity: 1 } } }, { content: 'Added it.' }]);
    const t2 = await g.turn(u.id, 'Add the Dabeli (Regular) from Urban Junction 109', { threadId: t1.thread_id });
    expect(guard(t2, 'dish_id_checked')).toBe(true);
    const cart = await services.cart.view(await fresh(u.id));
    expect(cart.items.map((i) => [i.name, i.unit_price])).toEqual([['Dabeli (Regular)', 92]]);
    expect(cart.restaurant?.name).toBe('Urban Junction 109');
    expect(t2.reply).not.toMatch(/343/);
  });

  it('a dish the named restaurant does not have is refused back to the model', async () => {
    const g = llm();
    const u = await newUser({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    fakeLlm([{ tool: { name: 'add_to_cart', args: { dish_id: 'D0001', quantity: 1 } } }, { content: 'That one is not on their menu.' }]);
    const t = await g.turn(u.id, 'Add the Masala Pizza from Urban Junction 109');
    expect((await services.cart.view(await fresh(u.id))).items).toHaveLength(0);
    expect(guard(t, 'dish_id_checked')).toBe(true);
  });
});

describe('3. dish + restaurant search, and no "not available" without a search', () => {
  it('"Add 1 Dal Makhani (Combo) from Chaat House 49" finds it, even with the restaurant name as restaurant_id', async () => {
    const u = await newUser({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    const rules = await services.cart.rules(u);
    for (const args of [{ query: 'Dal Makhani (Combo)', restaurant_id: 'Chaat House 49' }, { query: 'Dal Makhani (Combo) Chaat House 49' }, { query: 'dal makhani', restaurant_id: 'R049' }]) {
      const r = services.catalog.search(u, rules, args);
      expect(r.results[0]?.name).toBe('Chaat House 49');
      expect(r.results[0]!.matching_dishes.map((d) => d.name)).toContain('Dal Makhani (Combo)');
    }
    const g = llm();
    fakeLlm([
      { tool: { name: 'search_restaurants', args: { query: 'Dal Makhani (Combo)', restaurant_id: 'Chaat House 49' } } },
      { tool: { name: 'add_to_cart', args: { dish_id: 'D1213', quantity: 1 } } },
      { content: 'Added **Dal Makhani (Combo)** from Chaat House 49.' },
    ]);
    const t = await g.turn(u.id, 'Add 1 Dal Makhani (Combo) from Chaat House 49');
    const res = t.events.find((e: any) => e.type === 'tool_result' && e.name === 'search_restaurants') as any;
    expect(res.summary).not.toMatch(/no matches/);
    expect((await services.cart.view(await fresh(u.id))).items.map((i) => i.dish_id)).toEqual(['D1213']);
  });

  it('right after a veg biryani search, "Show me dal makhani options" must search before saying "not available"', async () => {
    const g = llm();
    const u = await newUser({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    fakeLlm([{ tool: { name: 'search_restaurants', args: { query: 'veg biryani' } } }, { content: 'No veg biryani in Bengaluru right now; here are similar rice dishes.' }]);
    const t1 = await g.turn(u.id, 'veg biryani');
    fakeLlm([
      { content: "Sorry, dal makhani isn't available right now." }, // 0 tool calls: the reported reply
      { tool: { name: 'search_restaurants', args: { query: 'dal makhani' } } },
      { content: 'Here are dal makhani options: **Dal Makhani** at Grill Co 43.' },
    ]);
    const t2 = await g.turn(u.id, 'Show me dal makhani options', { threadId: t1.thread_id });
    expect(guard(t2, 'search_before_unavailable')).toBe(true);
    expect(calls(t2, 'search_restaurants')).toHaveLength(1);
    expect(t2.reply).not.toMatch(/isn't available/);
    expect(t2.reply).toMatch(/Dal Makhani/);
  });
});

describe('4. smaller problems', () => {
  it('"veg biryani" does not pull in Biryani Express 31 (desserts); it offers similar rice dishes or says there are none', async () => {
    const u = await newUser({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    const rules = await services.cart.rules(u);
    for (const query of ['veg biryani', 'biryani']) {
      const r = services.catalog.search(u, rules, { query });
      expect(r.results.map((x) => x.restaurant_id)).not.toContain('R031');
      for (const x of r.results) for (const d of x.matching_dishes) expect(d.category).not.toBe('dessert');
      expect(r.notes.join(' ')).toMatch(/similar rice\/biryani dishes|or similar/);
    }
    // Naming the restaurant clearly still finds it.
    expect(services.catalog.search(u, rules, { query: 'biryani express 31' }).results[0]?.restaurant_id).toBe('R031');
  });

  it('alternatives respect the ₹200 budget and list each dish once (no three Chole Bhature)', async () => {
    const u = await newUser({ diet: 'veg', allergens: ['dairy'], city: 'Bengaluru' });
    await services.cart.setConstraints(await fresh(u.id), { max_total: 200 });
    const err: any = await services.cart.add(await fresh(u.id), 'D1213', 1).catch((e) => e);
    expect(err.code).toBe('ALLERGEN_CONFLICT');
    const alts = err.details.safe_alternatives as Array<{ name: string; price: number }>;
    expect(alts.length).toBeGreaterThan(0);
    for (const a of alts) expect(a.price).toBeLessThanOrEqual(200);
    const bases = alts.map((a) => baseDishName(a.name));
    expect(new Set(bases).size).toBe(bases.length);
    // Search applies the remaining order budget too.
    const r = services.catalog.search(await fresh(u.id), await services.cart.rules(await fresh(u.id)), { query: 'chole bhature', budget_left: await services.cart.budgetLeft(await fresh(u.id)) });
    for (const x of r.results) for (const d of x.matching_dishes) expect(d.price).toBeLessThanOrEqual(200);
  });

  it('New chat clears the old allergy rule right away and returns the cart to show', async () => {
    const srv = await startServer();
    try {
      const token = await evalToken(srv.base, { diet: 'veg', allergens: [], city: 'Delhi' });
      const h = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
      const me: any = await (await fetch(`${srv.base}/api/me`, { headers: h })).json().catch(() => null);
      const uid = me?.user?.id ?? me?.id;
      const user = uid ? await srv.services.auth.getUser(uid) : null;
      if (user) await srv.services.cart.setConstraints(user, { exclude_allergens: ['peanut'] });
      else await fetch(`${srv.base}/api/genie/chat`, { method: 'POST', headers: h, body: JSON.stringify({ message: 'no peanuts', stream: false }) });
      const before: any = await (await fetch(`${srv.base}/api/cart`, { headers: h })).json();
      expect(before.constraints.added_in_chat.allergens).toContain('peanut');
      if (before.items.length) await fetch(`${srv.base}/api/cart`, { method: 'DELETE', headers: h });
      const res: any = await (await fetch(`${srv.base}/api/genie/new-chat`, { method: 'POST', headers: h })).json();
      expect(res.reset).toBe(true);
      expect(res.cart.constraints.added_in_chat.allergens).toEqual([]);
    } finally {
      await srv.close();
    }
  });

  it('the trace says "no allergies set" instead of "no —"', async () => {
    const g = new Genie(services, { agent: 'rules' });
    const u = await newUser({ diet: 'veg', allergens: [], city: 'Delhi' });
    const t = await g.turn(u.id, 'something under ₹300');
    const s = t.events.find((e: any) => e.type === 'tool_result' && e.name === 'set_order_constraints') as any;
    expect(s.summary).toBe('rules now: veg, no allergies set, max ₹300');
  });
});
