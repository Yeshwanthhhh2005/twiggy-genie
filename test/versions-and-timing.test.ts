/**
 * Regression tests for the two issues found live on commit ba7df93:
 * 1. "Kadai Paneer (Combo)" was corrected to the plain Kadai Paneer (D1205) instead of D1216, and the chat
 *    still said "(Combo)". Every version of one dish is covered: Kadai Paneer at Chaat House 49 (R049)
 *    comes as Kadai Paneer (D1205), Kadai Paneer (Combo) (D1216) and Kadai Paneer (Regular) (D1220).
 * 2. Slow replies: model timeouts and the bounded retry, per-turn timing, and the timing log (no message text).
 * The LLM is replaced by scripted streams; nothing calls a real model.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Genie } from '../src/agent/genie.js';
import { streamCompletion } from '../src/agent/llm.js';
import { openDb } from '../src/db/db.js';
import { createApp } from '../src/http/app.js';
import type { Services } from '../src/services/index.js';
import { createServices } from '../src/services/index.js';
import { newStats, setLogSink, withStats } from '../src/timing.js';

let services: Services;
const realFetch = globalThis.fetch;
beforeAll(async () => {
  services = await createServices(':memory:');
});
afterAll(() => services.db.close());
afterEach(() => {
  globalThis.fetch = realFetch;
  setLogSink(null);
});

type Step = { content?: string; tool?: { name: string; args: Record<string, unknown> } };
const sse = (step: Step, i: number) => {
  const chunks: string[] = [];
  if (step.content) chunks.push(JSON.stringify({ choices: [{ delta: { content: step.content } }] }));
  if (step.tool) chunks.push(JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: `c${i}`, function: { name: step.tool.name, arguments: JSON.stringify(step.tool.args) } }] }, finish_reason: 'tool_calls' }] }));
  chunks.push(JSON.stringify({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 20 } }));
  return new Response(chunks.map((c) => `data: ${c}\n\n`).join('') + 'data: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
};
/** Scripted model; requests to anything but the model endpoint (the test's own HTTP server) go to the real fetch. */
function fakeLlm(script: Step[]) {
  let i = 0;
  globalThis.fetch = vi.fn(async (url: any, init: any) => {
    if (!String(url).includes('/chat/completions')) return realFetch(url, init);
    return sse(script[Math.min(i++, script.length - 1)]!, i);
  }) as any;
}

const llm = () => {
  process.env.LLM_API_KEY = 'test';
  return new Genie(services, { agent: 'llm' });
};
const rules = () => new Genie(services, { agent: 'rules' });
const newUser = async () => (await services.auth.createEvalUser({ diet: 'veg', allergens: [], city: 'Bengaluru' })).user;
const fresh = (id: string) => services.auth.getUser(id);
const guard = (t: any, rule: string) => t.events.some((e: any) => e.type === 'guardrail' && e.rule === rule);
const cartNames = async (id: string) => (await services.cart.view(await fresh(id))).items.map((i) => `${i.dish_id} ${i.name}`);

const KP = { plain: 'D1205', combo: 'D1216', regular: 'D1220' };
const KEEP_AND_ADD_KP = "No, keep my cart. Add 1 Kadai Paneer (Combo) from Chaat House 49. Don't place the order.";

// ================================================================ 1. dish versions

describe('1. the dish version the user named is the one added', () => {
  it('the versions of Kadai Paneer at Chaat House 49 are the ones these tests expect', () => {
    const menu = services.catalog.menuOf('R049').filter((d) => /^Kadai Paneer/.test(d.name));
    expect(menu.map((d) => `${d.id} ${d.name}`)).toEqual(['D1205 Kadai Paneer', 'D1216 Kadai Paneer (Combo)', 'D1220 Kadai Paneer (Regular)']);
  });

  it(`the reported message: "${KEEP_AND_ADD_KP}" with the model's wrong D1214 is corrected to D1216, not D1205`, async () => {
    const g = llm();
    const u = await newUser();
    await services.cart.add(u, 'D1213', 1); // Dal Makhani (Combo)
    fakeLlm([{ tool: { name: 'add_to_cart', args: { dish_id: 'D1214', quantity: 1 } } }, { content: 'Added **1× Kadai Paneer (Combo)** to your cart.' }]);
    const t = await g.turn(u.id, KEEP_AND_ADD_KP);
    const note = t.events.find((e: any) => e.type === 'guardrail' && e.rule === 'dish_id_checked') as any;
    expect(note.message).toMatch(/corrected to D1216 \(Kadai Paneer \(Combo\)/);
    expect(await cartNames(u.id)).toEqual(['D1213 Dal Makhani (Combo)', 'D1216 Kadai Paneer (Combo)']);
    expect(t.reply).toMatch(/Kadai Paneer \(Combo\)/);
  });

  for (const [version, id, name] of [
    ['(Combo)', KP.combo, 'Kadai Paneer (Combo)'],
    ['(Regular)', KP.regular, 'Kadai Paneer (Regular)'],
  ] as const) {
    it(`LLM: "Add 1 Kadai Paneer ${version} from Chaat House 49" with a wrong id adds ${id}`, async () => {
      const g = llm();
      const u = await newUser();
      fakeLlm([{ tool: { name: 'add_to_cart', args: { dish_id: KP.plain, quantity: 1 } } }, { content: 'Done.' }]);
      await g.turn(u.id, `Add 1 Kadai Paneer ${version} from Chaat House 49`);
      expect(await cartNames(u.id)).toEqual([`${id} ${name}`]);
    });

    it(`rules planner: "Add 1 Kadai Paneer ${version} from Chaat House 49" adds ${id}`, async () => {
      const g = rules();
      const u = await newUser();
      await g.turn(u.id, `Add 1 Kadai Paneer ${version} from Chaat House 49`);
      expect(await cartNames(u.id)).toEqual([`${id} ${name}`]);
    });
  }

  it('LLM: no version given and three exist: Genie asks which one, adds nothing, and "2" adds the second', async () => {
    const g = llm();
    const u = await newUser();
    fakeLlm([{ tool: { name: 'add_to_cart', args: { dish_id: KP.combo, quantity: 1 } } }, { content: 'Added **Kadai Paneer (Combo)**.' }]);
    const t = await g.turn(u.id, 'Add 1 Kadai Paneer from Chaat House 49');
    expect(guard(t, 'version_ambiguous')).toBe(true);
    expect((await cartNames(u.id))).toEqual([]);
    expect(t.reply).toBe(
      '**Chaat House 49** has 3 versions of **Kadai Paneer**:\n1. **Kadai Paneer** (₹184)\n2. **Kadai Paneer (Combo)** (₹184)\n3. **Kadai Paneer (Regular)** (₹277)\nWhich one should I add? Reply with the number or the full name.',
    );
    fakeLlm([{ tool: { name: 'add_to_cart', args: { dish_id: '2', quantity: 1 } } }, { content: 'Added it.' }]);
    await g.turn(u.id, '2', { threadId: t.thread_id });
    expect(await cartNames(u.id)).toEqual([`${KP.combo} Kadai Paneer (Combo)`]);
  });

  it('rules planner: no version given: asks which one; "1" adds the plain Kadai Paneer', async () => {
    const g = rules();
    const u = await newUser();
    const t = await g.turn(u.id, 'Add 1 Kadai Paneer from Chaat House 49');
    expect(guard(t, 'version_ambiguous')).toBe(true);
    expect(t.reply).toMatch(/has 3 versions of \*\*Kadai Paneer\*\*/);
    expect(await cartNames(u.id)).toEqual([]);
    await g.turn(u.id, '1', { threadId: t.thread_id });
    expect(await cartNames(u.id)).toEqual([`${KP.plain} Kadai Paneer`]);
  });

  it('a version the user was just shown is used without asking again', async () => {
    const g = llm();
    const u = await newUser();
    fakeLlm([{ tool: { name: 'get_menu', args: { restaurant_id: 'R049' } } }, { content: 'Chaat House 49 has **Kadai Paneer (Regular)** for ₹277.' }]);
    const t1 = await g.turn(u.id, 'what paneer dishes does Chaat House 49 have');
    await g.loadThread(u.id, t1.thread_id).then(async (th) => {
      th.state.shown = [{ dish_id: KP.regular, name: 'Kadai Paneer (Regular)', restaurant: 'Chaat House 49', price: 277, eta_minutes: 50, rating: 4, spice_level: 3 }];
      await g.saveThread(u.id, t1.thread_id, th.state);
    });
    fakeLlm([{ tool: { name: 'add_to_cart', args: { dish_id: KP.plain, quantity: 1 } } }, { content: 'Done.' }]);
    const t2 = await g.turn(u.id, 'add the kadai paneer from Chaat House 49', { threadId: t1.thread_id });
    expect(guard(t2, 'version_ambiguous')).toBe(false);
    expect(await cartNames(u.id)).toEqual([`${KP.regular} Kadai Paneer (Regular)`]);
  });

  it('a reply naming a version that is not the one in the cart is replaced with the real cart', async () => {
    const g = llm();
    const u = await newUser();
    await services.cart.add(u, KP.plain, 1);
    fakeLlm([{ content: 'Added **1× Kadai Paneer (Combo)** to your cart.' }]);
    const t = await g.turn(u.id, 'what is in my cart?');
    expect(guard(t, 'cart_facts_replaced')).toBe(true);
    expect(t.reply).not.toMatch(/\(Combo\)/);
    expect(t.reply).toMatch(/1× \*\*Kadai Paneer\*\*/);
  });
});

// ================================================================ 2. slow replies

describe('2. slow replies: timeouts, retries and timing', () => {
  const cfg = { baseUrl: 'https://llm.invalid/v1', apiKey: 'test', model: 'm' } as any;

  it('a model that never answers is cut off at the first-byte timeout', async () => {
    process.env.LLM_FIRST_BYTE_TIMEOUT_MS = '200';
    try {
      globalThis.fetch = vi.fn((_u: any, init: any) => new Promise((_r, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)))) as any;
      const t0 = performance.now();
      await expect(streamCompletion(cfg, [{ role: 'user', content: 'hi' }], [], () => {})).rejects.toThrow(/did not respond within 0.2s/);
      expect(performance.now() - t0).toBeLessThan(2000);
    } finally {
      delete process.env.LLM_FIRST_BYTE_TIMEOUT_MS;
    }
  });

  it('the per-call limit can be shortened by the turn (totalMs)', async () => {
    globalThis.fetch = vi.fn((_u: any, init: any) => new Promise((_r, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)))) as any;
    await expect(streamCompletion(cfg, [{ role: 'user', content: 'hi' }], [], () => {}, undefined, { totalMs: 150 })).rejects.toThrow(/took longer than 0s/);
  });

  it('a 429 is retried once (waiting what Retry-After says, at most 3 s) and the retry is in the timing', async () => {
    let n = 0;
    globalThis.fetch = vi.fn(async () => (n++ === 0 ? new Response('busy', { status: 429, headers: { 'retry-after': '0.2' } }) : sse({ content: 'Hello' }, n))) as any;
    const t0 = performance.now();
    const out = await streamCompletion(cfg, [{ role: 'user', content: 'hi' }], [], () => {});
    expect(out.content).toBe('Hello');
    expect(n).toBe(2);
    expect(performance.now() - t0).toBeGreaterThanOrEqual(150);
    expect(out.timing).toMatchObject({ status: 200, retries: ['429'] });
    expect(out.timing!.first_byte_ms).toBeGreaterThanOrEqual(0);
  });

  it('a second 429 is not retried again', async () => {
    let n = 0;
    globalThis.fetch = vi.fn(async () => {
      n++;
      return new Response('busy', { status: 429, headers: { 'retry-after': '0' } });
    }) as any;
    await expect(streamCompletion(cfg, [{ role: 'user', content: 'hi' }], [], () => {})).rejects.toThrow(/LLM request failed \(429\)/);
    expect(n).toBe(2);
  });

  it('a turn reports where its time went (setup, model calls, tools, save) and the database work', async () => {
    const g = llm();
    const u = await newUser();
    fakeLlm([{ tool: { name: 'get_menu', args: { restaurant_id: 'R049' } } }, { content: 'Here is the menu.' }]);
    const stats = newStats();
    const t = await withStats(stats, () => g.turn(u.id, 'show me the menu of Chaat House 49', { requestId: 'req-timing-1' }));
    expect(t.timing).toMatchObject({ dedupe_wait_ms: expect.any(Number), find_request_ms: expect.any(Number), turn_ms: expect.any(Number), setup_ms: expect.any(Number), agent_ms: expect.any(Number), tools_ms: expect.any(Number), save_ms: expect.any(Number) });
    expect((t.timing!.llm as any[]).length).toBe(2);
    expect((t.timing!.llm as any[])[0]).toMatchObject({ status: 200, retries: [] });
    expect(stats.db_queries).toBeGreaterThan(0);
    // A replayed request says so.
    const again = await g.turn(u.id, 'show me the menu of Chaat House 49', { requestId: 'req-timing-1', threadId: t.thread_id });
    expect(again.timing).toMatchObject({ replayed: true });
  });

  it('the chat endpoint sends a first byte at once and logs timing without message text or secrets', async () => {
    const { app } = createApp(services, { genie: rules() });
    const server = app.listen(0);
    await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const lines: string[] = [];
      setLogSink((l) => lines.push(l));
      const signup = await fetch(base + '/api/auth/signup', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Meera', email: `t${Math.random().toString(36).slice(2, 8)}@example.com`, password: 'long enough pw', city: 'Bengaluru', diet: 'veg', allergens: [], budget: 400, address: '12 Indiranagar 100ft Road' }),
      });
      const { token } = await signup.json();
      const secretish = 'my-private-message-text-1234';
      const res = await fetch(base + '/api/genie/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'text/event-stream', authorization: `Bearer ${token}` },
        body: JSON.stringify({ message: `veg biryani ${secretish}`, request_id: 'req-http-timing-1' }),
      });
      const reader = res.body!.getReader();
      const first = new TextDecoder().decode((await reader.read()).value);
      expect(first.startsWith(': connected')).toBe(true);
      while (!(await reader.read()).done);
      const log = lines.map((l) => JSON.parse(l)).find((l) => l.evt === 'genie_chat');
      expect(log).toMatchObject({ evt: 'genie_chat', cold: false, stream: true, agent: 'rules', total_ms: expect.any(Number), before_handler_ms: expect.any(Number), first_event_ms: expect.any(Number), turn_ms: expect.any(Number), db: { db_queries: expect.any(Number) } });
      const all = lines.join('\n');
      expect(all).not.toContain(secretish);
      expect(all).not.toContain(token);
      expect(all).not.toContain('req-http-timing-1');
      expect(all).not.toMatch(/sk-|postgres(ql)?:\/\//i);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('startup skips the table setup when every table and index already exists, and still opens', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'twiggy-db-'));
    const a = await openDb(dir);
    await a.close();
    const t0 = performance.now();
    const b = await openDb(dir);
    const ms = performance.now() - t0;
    const n = await b.get<{ n: number }>("SELECT count(*)::int AS n FROM pg_class WHERE relname = 'genie_threads'");
    expect(n?.n).toBe(1);
    await b.close();
    expect(ms).toBeLessThan(30_000);
    fs.rmSync(dir, { recursive: true, force: true });
  }, 120_000);
});
