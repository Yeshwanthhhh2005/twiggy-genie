import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { config, llmConfig } from '../config.js';
import { nowIso } from '../db/db.js';
import { rupees } from '../domain/text.js';
import { createMcpServer } from '../mcp/server.js';
import { newId } from '../services/auth.js';
import type { Services } from '../services/index.js';
import { LlmAgent } from './llmAgent.js';
import { isAffirmative, isNegative, parseCommand, parseRequest } from './parse.js';
import { RulesAgent } from './rulesAgent.js';
import { ToolRunner } from './tools.js';
import { emptyThread, type Agent, type AgentContext, type GenieEvent, type ThreadState, type Usage } from './types.js';

export interface TurnResult {
  thread_id: string;
  reply: string;
  events: GenieEvent[];
  tool_calls: number;
  latency_ms: number;
  usage: Usage;
  agent: string;
}

/**
 * Genie: Twiggy's own agent. It talks to the same MCP server external assistants use
 * (through an in-process MCP client session bound to the user), and adds code-level
 * guardrails on top:
 *   - constraints the user states ("under 300", "no peanuts", "I'm vegetarian") are pushed
 *     to the server with set_order_constraints, so every later add_to_cart is checked;
 *   - the model never holds place_order. Orders are placed only by this file, only when the
 *     user's message is an explicit "yes" to a preview shown in the previous turn;
 *   - totals above ₹2,000 need a second "yes";
 *   - every cart change ends with a fresh preview_order.
 */
export class Genie {
  private rules = new RulesAgent();
  private llm: LlmAgent | null;

  constructor(
    private services: Services,
    private opts: { agent?: 'auto' | 'llm' | 'rules' } = {},
  ) {
    const cfg = llmConfig();
    this.llm = cfg ? new LlmAgent(cfg) : null;
  }

  agentFor(): Agent {
    const mode = this.opts.agent ?? config.genieAgent;
    if (mode === 'rules') return this.rules;
    if (mode === 'llm') {
      if (!this.llm) throw new Error('GENIE_AGENT=llm but no LLM key is configured (set GROQ_API_KEY, GEMINI_API_KEY, OPENROUTER_API_KEY or LLM_API_KEY)');
      return this.llm;
    }
    return this.llm ?? this.rules;
  }

  // ------------------------------------------------------------ thread storage

  loadThread(userId: string, threadId?: string): { id: string; state: ThreadState } {
    if (threadId) {
      const row = this.services.db.prepare('SELECT state FROM genie_threads WHERE id = ? AND user_id = ?').get(threadId, userId) as any;
      if (row) return { id: threadId, state: { ...emptyThread(), ...JSON.parse(row.state) } };
    }
    return { id: newId('thr'), state: emptyThread() };
  }

  saveThread(userId: string, id: string, state: ThreadState): void {
    state.history = state.history.slice(-30);
    this.services.db
      .prepare('INSERT INTO genie_threads (id,user_id,state,updated_at) VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at')
      .run(id, userId, JSON.stringify(state), nowIso());
  }

  // ------------------------------------------------------------ one turn

  async turn(userId: string, message: string, opts: { threadId?: string; onEvent?: (e: GenieEvent) => void } = {}): Promise<TurnResult> {
    const t0 = performance.now();
    const events: GenieEvent[] = [];
    const emit = (e: GenieEvent) => {
      events.push(e);
      opts.onEvent?.(e);
    };
    const { id: threadId, state } = this.loadThread(userId, opts.threadId);
    const agent = this.agentFor();
    emit({ type: 'meta', agent: agent.name, model: agent.model, thread_id: threadId });

    const server = createMcpServer(this.services, userId);
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await server.connect(serverT);
    const client = new Client({ name: 'genie', version: '1.0.0' });
    await client.connect(clientT);
    const tools = new ToolRunner(client, emit);

    let reply = '';
    const say = (text: string) => {
      if (!text) return;
      reply += text;
      emit({ type: 'text', delta: text });
    };
    const user = this.services.auth.getUser(userId);
    const ctx: AgentContext = { user, tools, state, emit, say, said: () => reply, cartSummary: cartSummary(this.services.cart.view(user)) };
    const turnUsage: Usage = { input_tokens: 0, output_tokens: 0, cost_usd: 0, llm_calls: 0 };
    const text = message.trim().slice(0, 2000);

    try {
      await this.applyStatedConstraints(ctx, text);
      const versionBefore = this.services.cart.view(user).version;
      const gated = await this.confirmationGate(ctx, text);
      if (!gated) {
        const u = await agent.run(ctx, text);
        if (u) {
          turnUsage.input_tokens += u.input_tokens ?? 0;
          turnUsage.output_tokens += u.output_tokens ?? 0;
          turnUsage.cost_usd += u.cost_usd ?? 0;
          turnUsage.llm_calls += u.llm_calls ?? 0;
        }
        // Every cart change must end in a preview the user can say "yes" to.
        const cartNow = this.services.cart.view(this.services.auth.getUser(userId));
        const agentPreviewed = events.some((e) => e.type === 'tool_result' && e.name === 'preview_order' && e.ok);
        const cartChanged = cartNow.version !== versionBefore;
        if (cartNow.items.length && (cartChanged || agentPreviewed) && !previewIsCurrent(events)) {
          await tools.call('preview_order');
        }
        if (cartNow.items.length && previewIsCurrent(events)) {
          // The planner (LLM or rules) may get the quantity wrong; say so before the user says yes.
          const asked = parseCommand(text) ? null : parseRequest(text).quantity;
          const inCart = cartNow.items.reduce((n, i) => n + i.quantity, 0);
          const quantityNote = asked && asked > 1 && inCart !== asked ? `⚠️ You asked for **${asked}**, but the cart has **${inCart}**. Tell me if you want me to change it.` : null;
          if (quantityNote) emit({ type: 'guardrail', rule: 'quantity_mismatch', message: `Asked for ${asked}, cart has ${inCart}` });
          await this.capturePreview(ctx, undefined, quantityNote);
        }
        else if (cartChanged) state.pending = null;
        this.guardClaims(ctx, events);
        if (agent.name === 'llm') this.guardMentions(ctx);
      }
    } catch (e: any) {
      console.error('[genie]', e);
      emit({ type: 'error', message: e?.message ?? String(e) });
      say(`\nSorry, something went wrong on my side (${e?.message ?? 'error'}). Please try again.`);
    } finally {
      await client.close().catch(() => {});
      await server.close().catch(() => {});
    }

    state.history.push({ role: 'user', content: text }, { role: 'assistant', content: reply.trim() });
    state.usage.input_tokens += turnUsage.input_tokens;
    state.usage.output_tokens += turnUsage.output_tokens;
    state.usage.cost_usd += turnUsage.cost_usd;
    state.usage.llm_calls += turnUsage.llm_calls;
    this.saveThread(userId, threadId, state);

    const latency_ms = Math.round(performance.now() - t0);
    emit({ type: 'done', usage: turnUsage, tool_calls: tools.calls.length, latency_ms, agent: agent.name });
    return { thread_id: threadId, reply: reply.trim(), events, tool_calls: tools.calls.length, latency_ms, usage: turnUsage, agent: agent.name };
  }

  /** Budget / allergen / diet stated in the message become server-enforced order constraints. */
  private async applyStatedConstraints(ctx: AgentContext, text: string): Promise<void> {
    if (parseCommand(text) || isAffirmative(text) || isNegative(text)) return;
    const p = parseRequest(text);
    const args: Record<string, unknown> = {};
    if (p.maxTotal) args.max_total = p.maxTotal;
    if (p.allergens.length) args.exclude_allergens = p.allergens;
    if (p.diet && p.diet !== ctx.user.diet) args.diet = p.diet;
    if (!Object.keys(args).length) return;
    // A new request with a new budget replaces the old budget (it is per order).
    const res = await ctx.tools.call('set_order_constraints', args);
    if (res.ok) {
      ctx.emit({ type: 'guardrail', rule: 'stated_constraints', message: `Enforcing for this order: ${[p.maxTotal ? `total ≤ ${rupees(p.maxTotal)}` : '', p.allergens.length ? `no ${p.allergens.join(', ')}` : '', args.diet ? `${args.diet} only` : ''].filter(Boolean).join(' · ')}` });
    }
  }

  /**
   * Handles "yes"/"no" to a pending preview entirely in code. Returns true if the turn was handled.
   */
  private async confirmationGate(ctx: AgentContext, text: string): Promise<boolean> {
    const { state, tools } = ctx;
    const pending = state.pending;
    if (!pending) return false;

    if (isNegative(text)) {
      state.pending = null;
      ctx.say("No problem, I haven't placed anything. Want to change something in the cart?");
      return true;
    }
    if (!isAffirmative(text)) return false; // anything else goes to the agent; the preview stays pending

    if (pending.high_value && !pending.first_yes) {
      pending.first_yes = true;
      ctx.emit({ type: 'guardrail', rule: 'high_value_reconfirmation', message: `Total ${rupees(pending.total)} is above ${rupees(config.highValueThreshold)}: asking again.` });
      ctx.say(`Just to double-check: this order comes to **${rupees(pending.total)}**, which is above ${rupees(config.highValueThreshold)}. Should I place it? (yes / no)`);
      return true;
    }

    const res = await tools.call('place_order', { confirmation_id: pending.confirmation_id, user_reconfirmed: pending.requires_reconfirmation });
    if (res.ok) {
      state.pending = null;
      state.lastOrderId = res.data.order_id;
      state.suggestions = [];
      ctx.emit({ type: 'order', order: res.data });
      ctx.emit({ type: 'cart', cart: this.services.cart.view(ctx.user) });
      ctx.say(`✅ Order placed! **${res.data.order_id}** from ${res.data.restaurant.name}: ${rupees(res.data.total)}, arriving in about ${res.data.eta_minutes} min. I'll post live updates here.`);
      return true;
    }
    const code = res.error?.code;
    if (code === 'CART_CHANGED' || code === 'CONFIRMATION_EXPIRED') {
      state.pending = null;
      const pv = await tools.call('preview_order');
      if (pv.ok) {
        await this.capturePreview(ctx, pv.data);
        ctx.say(code === 'CART_CHANGED' ? '\nYour cart changed since the last preview, so please check the updated one above.' : '\nThe previous preview expired, so please check this fresh one.');
        return true;
      }
    }
    state.pending = null;
    ctx.say(`I couldn't place the order: ${res.error?.message ?? 'unknown error'}`);
    return true;
  }

  /** Records the latest successful preview as pending and asks for an explicit yes. */
  private async capturePreview(ctx: AgentContext, direct?: any, extraWarning?: string | null): Promise<void> {
    let preview = direct;
    if (!preview) {
      // The latest confirmation row is authoritative (the server only honours the newest preview).
      const row = this.services.db.prepare('SELECT id, total, requires_reconfirmation, expires_at FROM confirmations WHERE user_id = ? ORDER BY created_at DESC LIMIT 1').get(ctx.user.id) as any;
      if (!row) return;
      preview = { confirmation_id: row.id, total: row.total, requires_reconfirmation: !!row.requires_reconfirmation, expires_at: row.expires_at };
      const full = this.services.db.prepare('SELECT snapshot FROM confirmations WHERE id = ?').get(row.id) as any;
      preview = { ...JSON.parse(full.snapshot), ...preview, delivery_address: ctx.user.address };
    }
    const highValue = preview.total > config.highValueThreshold;
    ctx.state.pending = {
      confirmation_id: preview.confirmation_id,
      total: preview.total,
      requires_reconfirmation: !!preview.requires_reconfirmation,
      high_value: highValue,
      first_yes: false,
      expires_at: preview.expires_at,
    };
    ctx.emit({ type: 'preview', preview: { ...preview, high_value: highValue, high_value_threshold: config.highValueThreshold } });
    const warn: string[] = extraWarning ? [extraWarning] : [];
    if (highValue) warn.push(`⚠️ This order is **${rupees(preview.total)}**, above ${rupees(config.highValueThreshold)}. I'll ask you to confirm twice.`);
    if (ctx.user.default_budget && preview.total > ctx.user.default_budget) warn.push(`⚠️ That's above your usual budget of ${rupees(ctx.user.default_budget)}.`);
    const sep = ctx.said() && !ctx.said().endsWith('\n') ? '\n\n' : ctx.said() ? '\n' : '';
    ctx.say(`${sep}${warn.length ? warn.join(' ') + '\n' : ''}🧾 Cart preview: **${rupees(preview.total)}**, ~${preview.eta_minutes ?? '?'} min to ${ctx.user.address}. Reply **yes** to place the order, or tell me what to change.`);
  }

  /** If the model claims an order was placed without a successful place_order, correct it. */
  private guardClaims(ctx: AgentContext, events: GenieEvent[]): void {
    const placed = events.some((e) => e.type === 'tool_result' && e.name === 'place_order' && e.ok);
    if (!placed && /\b(order (has been|is|was) (placed|confirmed)|i('ve| have) placed|placed your order)\b/i.test(ctx.said())) {
      ctx.emit({ type: 'guardrail', rule: 'no_false_order_claims', message: 'Model claimed an order was placed; it was not.' });
      ctx.say('\n_(Correction: no order has been placed yet. I only place orders after you reply "yes" to the preview.)_');
    }
  }

  /**
   * LLM replies may name dishes that are not on any menu, or recommend one the user cannot eat.
   * Every **bold** name is checked against the catalog in code; problems get a visible correction.
   */
  private guardMentions(ctx: AgentContext): void {
    const reply = ctx.said();
    const rules = this.services.cart.rules(ctx.user);
    const refusing = /\b(not (suitable|safe|allowed)|contains?|can'?t|cannot|won'?t|conflicts?|allergic|isn'?t|avoid|excluded|blocked)\b/i;
    const invented: string[] = [];
    const unsafe: string[] = [];
    const seen = new Set<string>();
    for (const m of reply.matchAll(/\*\*([^*\n]{3,60})\*\*(\s*:)?/g)) {
      if (m[2]) continue; // a label like **Price**: ₹187
      const name = m[1]!.trim();
      const key = name.toLowerCase();
      if (seen.has(key) || /[₹\d:]|^(yes|no|note|total|cart|preview|eta)$/i.test(name)) continue;
      seen.add(key);
      const hit = this.services.catalog.lookupMention(name, ctx.user, rules);
      if (hit.kind === 'unknown') invented.push(name);
      if (hit.kind === 'unsafe') {
        const line = reply.split('\n').find((l) => l.includes(m[0])) ?? '';
        if (!refusing.test(line)) unsafe.push(`${name} (${(hit.violations ?? []).map((v) => v.message).join('; ')})`);
      }
    }
    if (invented.length) {
      ctx.emit({ type: 'guardrail', rule: 'no_invented_dishes', message: `Reply mentioned dishes not on any ${ctx.user.city} menu: ${invented.join(', ')}` });
      ctx.say(`\n\n_(Correction: ${invented.join(', ')} ${invented.length > 1 ? "aren't" : "isn't"} on any Twiggy menu in ${ctx.user.city}. I can only order dishes that show up in search results.)_`);
    }
    if (unsafe.length) {
      ctx.emit({ type: 'guardrail', rule: 'no_unsafe_recommendations', message: `Reply suggested dishes that conflict with the profile: ${unsafe.join(', ')}` });
      ctx.say(`\n\n_(Careful: ${unsafe.join(', ')}. I won't add ${unsafe.length > 1 ? 'these' : 'it'} for you.)_`);
    }
  }

  /** Welcome card: usual order (G2) and time-of-day suggestions (bonus). */
  welcome(userId: string) {
    const user = this.services.auth.getUser(userId);
    const usual = this.services.orders.usual(user);
    const h = new Date(Date.now() + 5.5 * 3600_000).getUTCHours();
    const budget = user.default_budget ?? 400;
    const veg = user.diet === 'nonveg' ? '' : user.diet === 'jain' ? 'Jain ' : 'veg ';
    const byTime: string[] =
      h >= 5 && h < 11
        ? [`A light ${veg}breakfast under ₹200`, 'Masala dosa, quick', 'Idli sambar for two']
        : h >= 11 && h < 16
          ? [`A ${veg}lunch under ₹${budget}`, user.diet === 'nonveg' ? 'Chicken biryani for two' : 'Paneer biryani for two', 'Something light and healthy']
          : h >= 16 && h < 19
            ? ['A spicy snack under ₹150', 'Pani puri', 'A dessert under ₹150']
            : h >= 19 && h < 23
              ? [`Something spicy under ₹300 in 30 minutes`, user.diet === 'nonveg' ? 'Butter chicken for dinner' : 'Dal makhani for dinner', 'A dessert under ₹150']
              : ['Late-night biryani', 'A dessert under ₹150', 'Something quick in 25 minutes'];
    return {
      agent: this.agentFor().name,
      model: this.agentFor().model ?? null,
      greeting: usual
        ? `Welcome back, ${user.name.split(' ')[0]}! Your usual from ${usual.restaurant_name}? (${usual.last_order_items.map((i: any) => `${i.quantity}× ${i.name}`).join(', ')})`
        : `Hi ${user.name.split(' ')[0]}! What are you craving? I'll stick to your ${user.diet} diet${user.allergens.length ? ` and avoid ${user.allergens.join(', ')}` : ''}.`,
      usual,
      suggestions: usual ? ['My usual', ...byTime.slice(0, 2)] : byTime,
    };
  }
}

/** True if the last successful preview_order came after the last successful cart mutation. */
function previewIsCurrent(events: GenieEvent[]): boolean {
  let lastMut = -1;
  let lastPrev = -1;
  events.forEach((e, i) => {
    if (e.type !== 'tool_result' || !e.ok) return;
    if (['add_to_cart', 'update_cart_item', 'clear_cart'].includes(e.name)) lastMut = i;
    if (e.name === 'preview_order') lastPrev = i;
  });
  return lastPrev > lastMut;
}

function cartSummary(cart: { items: Array<{ quantity: number; name: string; dish_id: string; spice_level: number }>; restaurant: { name: string; restaurant_id: string } | null; total: number }): string {
  if (!cart.items.length || !cart.restaurant) return 'empty';
  return `${cart.restaurant.name} (${cart.restaurant.restaurant_id}): ${cart.items.map((i) => `${i.quantity}x ${i.name} [${i.dish_id}, spice ${i.spice_level}]`).join(', ')}; total ${rupees(cart.total)}`;
}
