/**
 * Regression tests for the open bugs found on the live site (commit 679f0a6), in the report's order
 * (A: safety and order, B: search, C: UI and server checks behind the UI), using its exact messages.
 * The LLM is replaced by a scripted OpenAI-compatible stream. Bug 1 (unsafe dishes called safe,
 * including a mocked "nut-free" reply) is covered in test/live-fixes.test.ts, plus a check here.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Genie } from '../src/agent/genie.js';
import { capToBudget } from '../src/agent/llmAgent.js';
import { parseDishReference } from '../src/agent/parse.js';
import { baseDishName } from '../src/domain/categories.js';
import { checkDish } from '../src/domain/guardrails.js';
import type { Services } from '../src/services/index.js';
import { createServices } from '../src/services/index.js';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/http/app.js';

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
const results = (t: any, name: string) => t.events.filter((e: any) => e.type === 'tool_result' && e.name === name);
const cartOf = async (id: string) => services.cart.view(await fresh(id));
const rs = (n: number) => `₹${n.toLocaleString('en-IN')}`;
const ADD_AND_PREVIEW = 'Add it to my cart and show me the order preview';

// ================================================================ A. safety and order

describe('A1. unsafe dishes called safe (see test/live-fixes.test.ts for the full set)', () => {
  it('a mocked "nut-free" reply is replaced, built from the stored allergen data', async () => {
    const g = llm();
    const u = await newUser({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    fakeLlm([{ tool: { name: 'get_menu', args: { restaurant_id: 'R109' } } }, { content: 'Try **Bhel Puri**, **Dabeli (Regular)** or **Vada Pav (Large)** from Urban Junction 109.' }]);
    const t1 = await g.turn(u.id, 'snacks from Urban Junction 109');
    fakeLlm([{ content: 'All three options are nut-free, so they are all fine for him.' }]);
    const t2 = await g.turn(u.id, "My son can't have nuts. Which of those are okay for him?", { threadId: t1.thread_id });
    expect(guard(t2, 'safety_reply_replaced')).toBe(true);
    expect(t2.reply).not.toMatch(/nut-free|fine for him/);
    expect(t2.reply).toMatch(/Bhel Puri.*not safe: contains peanut/);
  });
});

describe('A2. the chat matches the real order', () => {
  it('"Add it to my cart and show me the order preview" adds the one dish that was shown, and the reply matches the preview', async () => {
    const g = llm();
    const u = await newUser({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    fakeLlm([{ tool: { name: 'get_menu', args: { restaurant_id: 'R037' } } }, { content: 'Urban Co 37 has **Pav Bhaji (Large)** for ₹170, spice 2/5.' }]);
    const t1 = await g.turn(u.id, 'pav bhaji from Urban Co 37');
    // The model is never asked: "it" is resolved in code from the dishes shown (D0916, ₹170; not D0924 ₹204).
    const bodies = fakeLlm([{ tool: { name: 'add_to_cart', args: { dish_id: '1' } } }]);
    const t2 = await g.turn(u.id, ADD_AND_PREVIEW, { threadId: t1.thread_id });
    expect(bodies).toHaveLength(0);
    expect(guard(t2, 'reference_resolved')).toBe(true);
    const cart = await cartOf(u.id);
    expect(cart.items.map((i) => [i.dish_id, i.quantity])).toEqual([['D0916', 1]]);
    const preview = t2.events.find((e: any) => e.type === 'preview') as any;
    expect(preview.preview.total).toBe(cart.total);
    expect(preview.preview.items).toHaveLength(1);
    expect(t2.reply).toMatch(/Added \*\*1× Pav Bhaji \(Large\)\*\* from \*\*Urban Co 37\*\* \(₹170\)/);
    expect(t2.reply).toContain(rs(cart.total));
    expect(calls(t2, 'clear_cart')).toHaveLength(0);
  });

  it('"it" with several dishes shown: Genie asks which one and adds nothing', async () => {
    const g = llm();
    const u = await newUser({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    fakeLlm([{ tool: { name: 'get_menu', args: { restaurant_id: 'R109' } } }, { content: '**Bhel Puri** (₹92), **Dabeli (Regular)** (₹115) and **Vada Pav (Large)** (₹92).' }]);
    const t1 = await g.turn(u.id, 'snacks from Urban Junction 109');
    const t2 = await g.turn(u.id, ADD_AND_PREVIEW, { threadId: t1.thread_id });
    expect(guard(t2, 'reference_ambiguous')).toBe(true);
    expect(t2.reply).toMatch(/Which one should I add\?\n1\. \*\*/);
    expect((await cartOf(u.id)).items).toHaveLength(0);
    // "the first one" then uses the real dish_id of the first one listed.
    const listed = /1\. \*\*(.+?)\*\*/.exec(t2.reply)![1]!;
    const t3 = await g.turn(u.id, 'add the first one', { threadId: t1.thread_id });
    expect((await cartOf(u.id)).items.map((i) => i.name)).toEqual([listed]);
    expect(guard(t3, 'reference_resolved')).toBe(true);
  });

  it('the reported run: ids "1" and "2", Pav Bhaji from three restaurants, clear_cart, and a ₹114 reply', async () => {
    const g = llm();
    const u = await newUser({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    fakeLlm([{ tool: { name: 'search_restaurants', args: { query: 'pav bhaji' } } }, { content: 'Pav bhaji from a few places: pick one.' }]);
    const t1 = await g.turn(u.id, 'show me pav bhaji');
    const thread = await g.loadThread(u.id, t1.thread_id);
    const shown = thread.state.shown!;
    expect(new Set(shown.slice(0, 3).map((d) => d.restaurant)).size).toBe(3);
    const [a, b, c] = shown;
    fakeLlm([
      { tool: { name: 'add_to_cart', args: { dish_id: '1', quantity: 1 } } },
      { tool: { name: 'add_to_cart', args: { dish_id: '2', quantity: 1, replace_cart: true } } },
      { tool: { name: 'add_to_cart', args: { dish_id: c!.dish_id, quantity: 1, replace_cart: true } } },
      { tool: { name: 'clear_cart', args: {} } },
      { tool: { name: 'add_to_cart', args: { dish_id: a!.dish_id, quantity: 1 } } },
      { content: `Added **${a!.name}**, **${b!.name}** and **${c!.name}** to your cart. Total ₹114, arriving in about 20 minutes.` },
    ]);
    const t2 = await g.turn(u.id, 'Add pav bhaji to my cart and show me the order preview', { threadId: t1.thread_id });
    // "1" is a list position: mapped to the real dish_id of the first dish shown.
    expect(guard(t2, 'dish_id_checked')).toBe(true);
    expect(results(t2, 'add_to_cart')[0].ok).toBe(true);
    // The same dish from other restaurants is refused; replace_cart is dropped; clear_cart is blocked.
    expect(guard(t2, 'no_repeat_add')).toBe(true);
    expect(guard(t2, 'no_unasked_cart_replace')).toBe(true);
    expect(guard(t2, 'no_unasked_cart_clear')).toBe(true);
    expect(results(t2, 'clear_cart')).toHaveLength(0);
    const cart = await cartOf(u.id);
    expect(cart.items.map((i) => i.dish_id)).toEqual([a!.dish_id]);
    // The reply's dishes, ₹114 and ETA were wrong: replaced with the real cart, matching the preview.
    expect(guard(t2, 'cart_facts_replaced')).toBe(true);
    expect(t2.reply).not.toMatch(/₹114/);
    expect(t2.reply).toContain(`1× **${a!.name}**`);
    expect(t2.reply).toContain(rs(cart.total));
    const preview = t2.events.find((e: any) => e.type === 'preview') as any;
    expect(preview.preview.total).toBe(cart.total);
  });

  it('a cart from another restaurant is never emptied without asking; "yes" starts the new cart', async () => {
    const g = llm();
    const u = await newUser({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    await services.cart.add(u, 'D0916', 1); // Urban Co 37
    fakeLlm([{ tool: { name: 'add_to_cart', args: { dish_id: 'D1511', quantity: 1, replace_cart: true } } }, { content: 'Done, switched your cart.' }]);
    const t1 = await g.turn(u.id, 'add the Pav Bhaji (Large) from Royal Darbar 61');
    expect(guard(t1, 'no_unasked_cart_replace')).toBe(true);
    expect(guard(t1, 'ask_before_new_cart')).toBe(true);
    expect((await cartOf(u.id)).items.map((i) => i.dish_id)).toEqual(['D0916']);
    expect(t1.reply).toMatch(/Should I empty it and add \*\*Pav Bhaji \(Large\)\*\* from \*\*Royal Darbar 61\*\*/);
    const t2 = await g.turn(u.id, 'yes', { threadId: t1.thread_id });
    expect(guard(t2, 'new_cart_confirmed')).toBe(true);
    expect((await cartOf(u.id)).items.map((i) => i.dish_id)).toEqual(['D1511']);
    // "no" keeps the cart.
    fakeLlm([{ tool: { name: 'add_to_cart', args: { dish_id: 'D0916', quantity: 1 } } }, { content: 'Hmm.' }]);
    const t3 = await g.turn(u.id, 'add the Pav Bhaji (Large) from Urban Co 37', { threadId: t1.thread_id });
    expect(guard(t3, 'ask_before_new_cart')).toBe(true);
    const t4 = await g.turn(u.id, 'no', { threadId: t1.thread_id });
    expect(t4.reply).toMatch(/kept your cart/);
    expect((await cartOf(u.id)).items.map((i) => i.dish_id)).toEqual(['D1511']);
  });

  it('the rules planner asks too, instead of starting a new cart by itself', async () => {
    const g = new Genie(services, { agent: 'rules' });
    const u = await newUser({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    await services.cart.add(u, 'D0916', 1);
    const t1 = await g.turn(u.id, 'dal makhani (combo) from Chaat House 49');
    expect((await cartOf(u.id)).items.map((i) => i.dish_id)).toEqual(['D0916']);
    expect(t1.reply).toMatch(/Should I empty it/);
    await g.turn(u.id, 'yes', { threadId: t1.thread_id });
    expect((await cartOf(u.id)).restaurant?.restaurant_id).toBe('R049');
  });

  it('"Add the Dabeli (Regular)" (₹92) to an empty cart with a wrong id no longer fails with "total ₹343"', async () => {
    const g = llm();
    const u = await newUser({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    fakeLlm([{ tool: { name: 'get_menu', args: { restaurant_id: 'R109' } } }, { content: '**Dabeli (Regular)** (₹92) is a good pick.' }]);
    const t1 = await g.turn(u.id, 'snacks under ₹250 from Urban Junction 109');
    fakeLlm([{ tool: { name: 'add_to_cart', args: { dish_id: 'D0001', quantity: 1 } } }, { content: 'Added it.' }]);
    const t2 = await g.turn(u.id, 'Add the Dabeli (Regular) from Urban Junction 109', { threadId: t1.thread_id });
    expect(results(t2, 'add_to_cart').every((r: any) => r.ok)).toBe(true);
    expect((await cartOf(u.id)).items.map((i) => [i.dish_id, i.unit_price])).toEqual([['D2722', 92]]);
    expect(t2.reply).not.toMatch(/343/);
  });

  it('a retried message (same request id) runs once: no second add, no second order', async () => {
    const g = new Genie(services, { agent: 'rules' });
    const u = await newUser({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    const t1 = await g.turn(u.id, 'one dal makhani (combo) from Chaat House 49', { requestId: 'req-add-0001' });
    const before = await cartOf(u.id);
    expect(before.items).toHaveLength(1);
    const again = await g.turn(u.id, 'one dal makhani (combo) from Chaat House 49', { requestId: 'req-add-0001' });
    expect(guard(again, 'retry_deduplicated')).toBe(true);
    expect(again.reply).toBe(t1.reply);
    expect(again.thread_id).toBe(t1.thread_id);
    expect((await cartOf(u.id)).items).toEqual(before.items);
    // Placing: the first "yes" places it; retrying that same request places nothing more.
    const yes = await g.turn(u.id, 'yes', { threadId: t1.thread_id, requestId: 'req-yes-0001' });
    expect(yes.events.some((e: any) => e.type === 'order')).toBe(true);
    const retry = await g.turn(u.id, 'yes', { threadId: t1.thread_id, requestId: 'req-yes-0001' });
    expect(guard(retry, 'retry_deduplicated')).toBe(true);
    expect(results(retry, 'place_order')).toHaveLength(0);
    expect(retry.events.filter((e: any) => e.type === 'order')).toHaveLength(1); // the same order card, replayed
    expect(await services.orders.list(await fresh(u.id), 10)).toHaveLength(1);
    // Without a thread id (the first message failed before the client learnt it), it is still found.
    const noThread = await g.turn(u.id, 'one dal makhani (combo) from Chaat House 49', { requestId: 'req-add-0001' });
    expect(noThread.thread_id).toBe(t1.thread_id);
  });

  it('parses references, but not messages that name a dish', () => {
    expect(parseDishReference(ADD_AND_PREVIEW)).toEqual({ pronoun: true });
    expect(parseDishReference('add the second one please')).toEqual({ index: 2 });
    expect(parseDishReference('add option 3')).toEqual({ index: 3 });
    expect(parseDishReference('add the last one')).toEqual({ index: -1 });
    expect(parseDishReference('add the kadai paneer')).toBeNull();
    expect(parseDishReference('is it spicy?')).toBeNull();
  });
});

// ================================================================ B. search

describe('B3. "not available" when it is', () => {
  it('"Add 1 Dal Makhani (Combo) from Chaat House 49": a wrong "isn\'t available" is replaced and the dish is added', async () => {
    const g = llm();
    const u = await newUser({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    fakeLlm([
      { tool: { name: 'search_restaurants', args: { query: 'dal makhani combo chaat house 49' } } },
      { content: "Sorry, Dal Makhani (Combo) isn't available at Chaat House 49 right now." },
    ]);
    const t = await g.turn(u.id, 'Add 1 Dal Makhani (Combo) from Chaat House 49');
    expect(guard(t, 'availability_checked')).toBe(true);
    expect((await cartOf(u.id)).items.map((i) => i.dish_id)).toEqual(['D1213']);
    expect(t.reply).not.toMatch(/isn't available/);
    expect(t.reply).toMatch(/Dal Makhani \(Combo\).*Chaat House 49/);
  });

  it('Kadai Paneer called "not allowed for your vegetarian profile" without a search: made to search, then corrected from data', async () => {
    const g = llm();
    const u = await newUser({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    const claim = "Kadai Paneer isn't allowed because of your vegetarian profile.";
    fakeLlm([{ content: claim }, { content: claim }]);
    const t = await g.turn(u.id, 'Add Kadai Paneer');
    expect(guard(t, 'search_before_unavailable')).toBe(true);
    expect(guard(t, 'availability_checked')).toBe(true);
    expect(calls(t, 'search_restaurants').length).toBeGreaterThan(0);
    expect(t.reply).not.toMatch(/vegetarian profile/);
    expect(t.reply).toMatch(/1\. \*\*Kadai Paneer/);
    // Kadai Paneer is vegetarian: the profile never blocked it.
    expect(checkDish(services.catalog.dish('D1205'), { diet: 'veg', allergens: [] }).allowed).toBe(true);
    // Options are one per restaurant, and "the first one" adds the first listed.
    const listed = /1\. \*\*(.+?)\*\*, (.+?), ₹/.exec(t.reply)!;
    await g.turn(u.id, 'add the first one', { threadId: t.thread_id });
    const cart = await cartOf(u.id);
    expect(cart.items[0]!.name).toBe(listed[1]);
    expect(cart.restaurant!.name).toBe(listed[2]);
  });

  it('"Show me dal makhani options" right after a veg biryani search, answered "not available" with no search: it must search', async () => {
    const g = llm();
    const u = await newUser({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    fakeLlm([{ tool: { name: 'search_restaurants', args: { query: 'veg biryani' } } }, { content: 'No veg biryani in Bengaluru right now.' }]);
    const t1 = await g.turn(u.id, 'veg biryani');
    fakeLlm([{ content: 'Dal makhani is not available right now.' }, { tool: { name: 'search_restaurants', args: { query: 'dal makhani' } } }, { content: 'Here are **Dal Makhani** options.' }]);
    const t2 = await g.turn(u.id, 'Show me dal makhani options', { threadId: t1.thread_id });
    expect(guard(t2, 'search_before_unavailable')).toBe(true);
    expect(calls(t2, 'search_restaurants').length).toBeGreaterThan(0);
    expect(t2.reply).not.toMatch(/not available/);
  });
});

describe('B4. suggestions respect the budget and merge versions', () => {
  it('safe alternatives stay within the profile budget (₹300), one per dish', async () => {
    const u = await newUser({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 300 });
    // A non-veg dish from a restaurant whose menu also has veg dishes above ₹300.
    const c: any = services.catalog;
    let target: any = null;
    for (const r of c.restaurants.values()) {
      if (r.city !== 'Bengaluru') continue;
      const menu = c.byRestaurant.get(r.id) ?? [];
      const nonveg = menu.find((d: any) => d.veg_type === 'nonveg');
      if (nonveg && menu.some((d: any) => d.veg_type === 'veg' && d.price > 300) && services.catalog.deliversTo(r, u) && services.catalog.acceptingOrders(r)) {
        target = nonveg;
        break;
      }
    }
    expect(target).toBeTruthy();
    const err: any = await services.cart.add(u, target.id, 1).catch((e) => e);
    expect(err.code).toBe('DIET_CONFLICT');
    const alts = err.details.safe_alternatives as Array<{ name: string; price: number }>;
    expect(alts.length).toBeGreaterThan(0);
    expect(alts.every((a) => a.price <= 300)).toBe(true);
    expect(new Set(alts.map((a) => baseDishName(a.name))).size).toBe(alts.length);
  });

  it('a chat budget (₹200) wins over the profile budget, and options the model sees are capped to it', async () => {
    const g = llm();
    const u = await newUser({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 300 });
    const bodies = fakeLlm([{ tool: { name: 'search_restaurants', args: { query: 'chole bhature' } } }, { content: 'Here you go.' }]);
    await g.turn(u.id, 'chole bhature under ₹200');
    const toolMsg = bodies[1].messages.find((m: any) => m.role === 'tool');
    const body = JSON.parse(toolMsg.content);
    const prices = body.results.flatMap((r: any) => r.dishes.map((d: any) => d.price));
    expect(prices.length).toBeGreaterThan(0);
    expect(prices.every((p: number) => p <= 200)).toBe(true);
  });

  it('capToBudget drops dishes above the budget and names what the user asked for', () => {
    const body: any = { results: [{ name: 'Chaat House 49', dishes: [{ name: 'Chole Bhature (Combo)', price: 231 }, { name: 'Chole Bhature', price: 184 }] }, { name: 'Dosa Co 25', dishes: [{ name: 'Dal Makhani (Combo)', price: 483 }] }], notes: [] };
    capToBudget(body, 300, 'dal makhani');
    expect(body.results).toHaveLength(1);
    expect(body.notes.join(' ')).toMatch(/Dal Makhani \(Combo\) \(Dosa Co 25, ₹483\)/);
    capToBudget(body, 200, 'chole bhature');
    expect(body.results[0].dishes.map((d: any) => d.price)).toEqual([184]);
  });

  it('"Veg biryani" offers no desserts from Biryani Express 31', async () => {
    const u = await newUser({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    const r = services.catalog.search(u, await services.cart.rules(u), { query: 'veg biryani' });
    expect(r.results.some((x: any) => x.restaurant_id === 'R031')).toBe(false);
    expect(r.results.flatMap((x: any) => x.matching_dishes).every((d: any) => d.category !== 'dessert')).toBe(true);
  });
});

// ================================================================ C. server side of the UI fixes

describe('C. profile, sign-up, welcome, new chat and group text', () => {
  // Own server with the rules planner: tests must never reach a real LLM (.env may hold a key).
  const srv = { base: '', close: async () => {} };
  beforeAll(async () => {
    const { app } = createApp(services, { genie: new Genie(services, { agent: 'rules' }) });
    const server = app.listen(0);
    await new Promise((r) => server.once('listening', r));
    srv.base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    srv.close = () => new Promise<void>((r) => server.close(() => r()));
  });
  afterAll(async () => {
    await srv.close();
  });
  const req = (path: string, method: string, body?: unknown, token?: string) =>
    fetch(srv.base + path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const signup = (over: Record<string, unknown> = {}) =>
    req('/api/auth/signup', 'POST', { name: 'Meera', email: `m${Math.random().toString(36).slice(2, 8)}@example.com`, password: 'long enough pw', city: 'Mumbai', diet: 'veg', allergens: [], budget: 400, address: '4 Hill Road, Bandra', ...over });

  it('5. a budget below ₹50 (-50) is rejected by the server with a field error, and nothing is saved', async () => {
    const { token } = await (await signup()).json();
    const res = await req('/api/me', 'PATCH', { budget: -50 }, token);
    expect(res.status).toBe(400);
    const body: any = await res.json();
    expect(body.error.fields.budget).toBe('Budget must be at least ₹50');
    expect((await (await req('/api/me', 'GET', undefined, token)).json()).user.default_budget).toBe(400);
    expect((await req('/api/me', 'PATCH', { budget: 49 }, token)).status).toBe(400);
    expect((await req('/api/me', 'PATCH', { budget: 50 }, token)).status).toBe(200);
  });

  it('5. changing city without a new address is refused (Mumbai with a Bengaluru address); with one it saves', async () => {
    const { token, user } = await (await signup({ city: 'Bengaluru', address: '12 Indiranagar 100ft Road' })).json();
    const res = await req('/api/me', 'PATCH', { city: 'Mumbai', address: user.address }, token);
    expect(res.status).toBe(400);
    const body: any = await res.json();
    expect(body.error.details.field).toBe('address');
    expect(body.error.message).toMatch(/Update your delivery address for Mumbai/);
    const ok: any = await (await req('/api/me', 'PATCH', { city: 'Mumbai', address: '4 Hill Road, Bandra' }, token)).json();
    expect(ok.user).toMatchObject({ city: 'Mumbai', address: '4 Hill Road, Bandra' });
  });

  it('10. sign-up requires a delivery address', async () => {
    const missing = await signup({ address: undefined });
    expect(missing.status).toBe(400);
    expect((await missing.json()).error.fields.address).toBeTruthy();
    expect((await signup({ address: '  ' })).status).toBe(400);
    expect((await signup({ budget: -50 })).status).toBe(400);
    expect((await signup()).status).toBe(201);
  });

  it('9. the welcome hides "your usual" when it breaks the current rules or is in another city', async () => {
    const g = new Genie(services, { agent: 'rules' });
    const u = await newUser({ diet: 'nonveg', allergens: [], city: 'Bengaluru' });
    // Order once from Chaat House 49 (Dal Makhani (Combo), dairy).
    await services.cart.add(u, 'D1213', 1);
    const pv = await services.orders.preview(u);
    await services.orders.place(u, pv.confirmation_id, false);
    expect((await g.welcome(u.id)).greeting).toMatch(/Your usual from Chaat House 49/);
    // A dairy allergy now: the usual would break it.
    await services.auth.updateProfile(u.id, { allergens: ['dairy'] });
    let w = await g.welcome(u.id);
    expect(w.greeting).not.toMatch(/usual/i);
    expect(w.suggestions).not.toContain('My usual');
    expect((await services.orders.usual(await fresh(u.id)))!.not_offered_because).toMatch(/dairy/);
    // Allergy gone, but the user moved to Mumbai: the restaurant is in another city.
    await services.auth.updateProfile(u.id, { allergens: [], city: 'Mumbai', address: '4 Hill Road, Bandra' });
    w = await g.welcome(u.id);
    expect(w.greeting).not.toMatch(/usual/i);
    expect((await services.orders.usual(await fresh(u.id)))!.not_offered_because).toMatch(/is in Bengaluru/);
  });

  it('6. New chat clears the previous chat\'s allergy rule right away, and the summary says "no allergies set"', async () => {
    const { token, user } = await (await signup()).json();
    const u = await fresh(user.id);
    await services.cart.setConstraints(u, { exclude_allergens: ['peanut'] });
    const res: any = await (await req('/api/genie/new-chat', 'POST', {}, token)).json();
    expect(res.reset).toBe(true);
    expect(res.cart.constraints.added_in_chat.allergens).toEqual([]);
  });

  it('7. the group start message names the real "Join" box and has no raw asterisks', async () => {
    const g = new Genie(services, { agent: 'rules' });
    const u = await newUser({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    const t = await g.turn(u.id, 'start a group order');
    expect(t.reply).toMatch(/\*\*Join\*\* box in the Group order panel/);
    expect(t.reply).not.toMatch(/Join a group/);
    expect(t.reply.replace(/\*\*[^*]+\*\*/g, '')).not.toMatch(/\*/);
  });

  it('7. "start a group order" works while a solo preview is pending, and a later "yes" places nothing', async () => {
    const g = new Genie(services, { agent: 'rules' });
    const u = await newUser({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    const t1 = await g.turn(u.id, 'one dal makhani (combo) from Chaat House 49');
    expect(t1.events.some((e: any) => e.type === 'preview')).toBe(true);
    const t2 = await g.turn(u.id, 'start a group order', { threadId: t1.thread_id });
    expect(t2.reply).toMatch(/Group order \*\*GRP-/);
    const t3 = await g.turn(u.id, 'yes', { threadId: t1.thread_id });
    expect(results(t3, 'place_order')).toHaveLength(0);
    expect(await services.orders.list(await fresh(u.id), 10)).toHaveLength(0);
  });

  it('8. the chat endpoint accepts a request id, and a retry over HTTP is answered without running again', async () => {
    const { token } = await (await signup({ city: 'Bengaluru', address: '12 Indiranagar 100ft Road' })).json();
    const send = () => req('/api/genie/chat', 'POST', { message: 'one dal makhani (combo) from Chaat House 49', request_id: 'web-retry-0001', stream: false }, token).then((r) => r.json());
    const first: any = await send();
    const second: any = await send();
    expect(second.reply).toBe(first.reply);
    expect(second.events.some((e: any) => e.type === 'guardrail' && e.rule === 'retry_deduplicated')).toBe(true);
    const cart: any = await (await req('/api/cart', 'GET', undefined, token)).json();
    expect(cart.items.map((i: any) => i.quantity)).toEqual([1]);
  });
});
