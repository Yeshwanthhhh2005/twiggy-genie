import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { config, llmConfig } from '../config.js';
import { nowIso } from '../db/db.js';
import { baseDishName } from '../domain/categories.js';
import { normalizeAllergenList } from '../domain/guardrails.js';
import { normalize, rupees } from '../domain/text.js';
import type { Dish, User } from '../domain/types.js';
import { createMcpServer } from '../mcp/server.js';
import { newId } from '../services/auth.js';
import type { Services } from '../services/index.js';
import { LlmAgent } from './llmAgent.js';
import { checkDish } from '../domain/guardrails.js';
import { findSafetyProblems, safetyAnswer, type DishVerdictView } from './safety.js';
import { asksToAdd, isAffirmative, isNegative, keepsCart, leadingYesNo, newCartAnswer, parseCommand, parseDishReference, parseExplicitEdit, parseGroupCommand, parseRequest, parseRuleRemoval, previewIntent, type GroupCommand, type RuleRemoval } from './parse.js';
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
  /** Where the time went (durations and counts only), for the slow-reply log. */
  timing?: Record<string, unknown>;
}

/** Messages being handled on this instance, by user and request id (a retry waits for the first try). */
const inFlight = new Map<string, Promise<TurnResult>>();

/**
 * Genie: Twiggy's own agent. It talks to the same MCP server external assistants use
 * (through an in-process MCP client session bound to the user), and adds code-level
 * guardrails on top:
 *   - constraints the user states ("under 300", "no peanuts", "I'm vegetarian") are pushed
 *     to the server with set_order_constraints, so every later add_to_cart is checked;
 *   - the model never holds place_order. Orders are placed only by this file, only when the
 *     user's message is an explicit "yes" to a preview shown in the previous turn;
 *   - allergies or diets mentioned for anyone eating the order are saved before the reply, the cart
 *     is re-checked against them, and only an explicit request removes a chat rule (never a profile one);
 *   - totals above ₹2,000 need a second "yes";
 *   - a preview is shown when the user wants to order, never when they say "just add" / "don't order yet".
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

  async loadThread(userId: string, threadId?: string): Promise<{ id: string; state: ThreadState; isNew: boolean }> {
    if (threadId) {
      const row = await this.services.db.get('SELECT state FROM genie_threads WHERE id = ? AND user_id = ?', threadId, userId);
      if (row) return { id: threadId, state: { ...emptyThread(), ...JSON.parse(row.state) }, isNew: false };
    }
    return { id: newId('thr'), state: emptyThread(), isNew: true };
  }

  async saveThread(userId: string, id: string, state: ThreadState): Promise<void> {
    state.history = state.history.slice(-30);
    await this.services.db.run('INSERT INTO genie_threads (id,user_id,state,updated_at) VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at', id, userId, JSON.stringify(state), nowIso());
  }

  // ------------------------------------------------------------ one turn

  /**
   * One user message. With a requestId (the web app sends one per message, and the same one on Retry),
   * a message that was already handled is answered from the stored reply: it never runs twice, so a
   * retry can't add a dish again or place a second order.
   */
  async turn(userId: string, message: string, opts: { threadId?: string; requestId?: string; onEvent?: (e: GenieEvent) => void } = {}): Promise<TurnResult> {
    if (!opts.requestId) return this.runTurn(userId, message, opts);
    const key = `${userId}:${opts.requestId}`;
    const t0 = performance.now();
    const running = inFlight.get(key);
    if (running) await running.catch(() => {});
    const t1 = performance.now();
    const done = await this.findRequest(userId, opts.requestId, opts.threadId);
    const pre = { dedupe_wait_ms: Math.round(t1 - t0), find_request_ms: Math.round(performance.now() - t1) };
    if (done) {
      const r = await this.replay(userId, done, opts.onEvent);
      return { ...r, timing: { ...pre, replayed: true } };
    }
    const p = this.runTurn(userId, message, opts);
    inFlight.set(key, p);
    try {
      const r = await p;
      return { ...r, timing: { ...pre, ...r.timing } };
    } finally {
      inFlight.delete(key);
    }
  }

  /** A request already handled in one of this user's recent threads. */
  private async findRequest(userId: string, requestId: string, threadId?: string): Promise<{ threadId: string; reply: string; extras: GenieEvent[] } | null> {
    const rows = threadId
      ? await this.services.db.all('SELECT id, state FROM genie_threads WHERE id = ? AND user_id = ?', threadId, userId)
      : [];
    // A first message can fail before the client learns the new thread's id: look in the latest threads too.
    if (!rows.length) rows.push(...(await this.services.db.all('SELECT id, state FROM genie_threads WHERE user_id = ? ORDER BY updated_at DESC LIMIT 5', userId)));
    for (const row of rows) {
      const st = JSON.parse(row.state) as ThreadState;
      const hit = st.requests?.find((r) => r.id === requestId);
      if (hit) return { threadId: row.id, reply: hit.reply, extras: hit.extras ?? [] };
    }
    return null;
  }

  private async replay(userId: string, done: { threadId: string; reply: string; extras: GenieEvent[] }, onEvent?: (e: GenieEvent) => void): Promise<TurnResult> {
    const events: GenieEvent[] = [];
    const emit = (e: GenieEvent) => {
      events.push(e);
      onEvent?.(e);
    };
    const agent = this.agentFor();
    emit({ type: 'meta', agent: agent.name, model: agent.model, thread_id: done.threadId });
    emit({ type: 'guardrail', rule: 'retry_deduplicated', message: 'This message was already handled, so it was not run again (nothing was added or ordered twice).' });
    emit({ type: 'replace', text: done.reply });
    for (const e of done.extras) emit(e);
    emit({ type: 'cart', cart: await this.services.cart.view(await this.services.auth.getUser(userId)) });
    const usage = { input_tokens: 0, output_tokens: 0, cost_usd: 0, llm_calls: 0 };
    emit({ type: 'done', usage, tool_calls: 0, latency_ms: 0, agent: agent.name });
    return { thread_id: done.threadId, reply: done.reply, events, tool_calls: 0, latency_ms: 0, usage, agent: agent.name };
  }

  private async runTurn(userId: string, message: string, opts: { threadId?: string; requestId?: string; onEvent?: (e: GenieEvent) => void }): Promise<TurnResult> {
    const t0 = performance.now();
    const events: GenieEvent[] = [];
    const emit = (e: GenieEvent) => {
      events.push(e);
      opts.onEvent?.(e);
    };
    const { id: threadId, state, isNew } = await this.loadThread(userId, opts.threadId);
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
    const replaceReply = (text: string) => {
      reply = text;
      emit({ type: 'replace', text });
    };
    const user = await this.services.auth.getUser(userId);
    // Rules said in an earlier chat (budget, a friend's allergy) belong to that chat's order. A new chat
    // with an empty cart starts from the profile only; with items still in the cart, they stay.
    if (isNew && (await this.newChat(userId)).reset) {
      emit({ type: 'guardrail', rule: 'new_chat_rules_reset', message: 'New chat with an empty cart: rules added in the previous chat were cleared (profile rules still apply).' });
      emit({ type: 'cart', cart: await this.services.cart.view(user) });
    }
    const ctx: AgentContext = { user, tools, state, emit, say, said: () => reply, replaceReply, cartSummary: cartSummary(await this.services.cart.view(user)), timing: { llm: [] } };
    const setupMs = performance.now() - t0;
    let agentMs = 0;
    await this.enterGroupMode(ctx);
    const turnUsage: Usage = { input_tokens: 0, output_tokens: 0, cost_usd: 0, llm_calls: 0 };
    const text = message.trim().slice(0, 2000);

    try {
      // With a preview pending, "yes"/"no" answer it; anything else may still be a group command.
      const groupCmd = state.pending && (isAffirmative(text) || isNegative(text)) ? null : parseGroupCommand(text, !!tools.groupMode);
      // Allergies and diet in the message are enforced before any shortcut (yes/no, group commands) runs.
      // A group command's budget belongs to the group, so only allergies and diet are taken from it.
      // "Yes, but change it to 2" / "yes, don't order yet": only a plain yes places an order. With more in
      // the message, the preview is dropped, the rest is handled, and a new preview is shown.
      const mixed = leadingYesNo(text);
      const holdBack = previewIntent(text).holdBack;
      const answeredPreview = !!(mixed && state.pending);
      const groupPreviewAnswered = answeredPreview && !!state.pending?.group_id;
      await this.applyStatedConstraints(ctx, text, { budget: !groupCmd });
      if (answeredPreview) {
        state.pending = null;
        emit({ type: 'guardrail', rule: 'not_a_plain_yes', message: `"${text.slice(0, 120)}" is more than a plain ${mixed!.lead}, so nothing was placed: the rest of the message is handled first${holdBack ? '' : ', then a new preview is shown'}.` });
      }
      const cartAtStart = await this.services.cart.view(user);
      ctx.cartSummary = cartSummary(cartAtStart);
      ctx.cartRestaurantId = tools.groupMode ? null : (cartAtStart.restaurant?.restaurant_id ?? null);
      ctx.budgetLeft = tools.groupMode ? undefined : await this.services.cart.suggestionBudgetLeft(user);
      ctx.verdicts = Object.fromEntries((await this.verdicts(ctx)).map((v) => [v.dish_id, v]));
      ctx.rulesSummary = (await this.rulesSummary(user)) + (ctx.said() ? ` NOTE: the app already told the user: "${ctx.said().trim()}" Do not repeat that; go straight to the rest of the request.` : '');
      const versionBefore = (await this.services.cart.view(user)).version;
      const groupVersionBefore = tools.groupMode ? (await this.services.groups.current(user))?.version : undefined;
      // An open "start a new cart?" question is answered by this message or dropped.
      const offer = state.newCartOffer ?? null;
      state.newCartOffer = null;
      const removeOffer = state.removeOffer ?? null;
      state.removeOffer = null;
      const gated =
        (await this.confirmationGate(ctx, text)) ||
        (await this.newCartGate(ctx, text, offer)) ||
        (await this.removeGate(ctx, text, removeOffer)) ||
        (groupCmd ? (await this.groupCommand(ctx, groupCmd), true) : false);
      if (gated && !tools.groupMode) {
        // A reply decided in code ("kept your cart as it is") still names every unsafe dish left in the cart.
        await this.guardCartSafety(ctx, events);
        emit({ type: 'cart', cart: await this.services.cart.view(await this.services.auth.getUser(userId)) });
      }
      // The planner may add dishes only when the user asked to add or order something in this message.
      const runAgent = async () => {
        const ta = performance.now();
        tools.addsBlocked = asksToAdd(text) ? null : `The user didn't ask to add anything in this message ("${text.slice(0, 80)}"). Answer it; offer to add, but don't add.`;
        // The rules planner gets the request without the yes/no that answered Genie's question ("No, keep my
        // cart. Add ..." -> "keep my cart. Add ..."), so "no" isn't read as part of the dish.
        const agentText = agent.name === 'rules' && mixed && (offer || answeredPreview) ? mixed.rest : text;
        try {
          return await agent.run(ctx, agentText);
        } finally {
          tools.addsBlocked = null;
          agentMs += performance.now() - ta;
        }
      };
      if (!gated && tools.groupMode) {
        const followed = answeredPreview && (await this.previewFollowUp(ctx, mixed!.rest));
        const u = followed ? null : await runAgent();
        if (u) {
          turnUsage.input_tokens += u.input_tokens ?? 0;
          turnUsage.output_tokens += u.output_tokens ?? 0;
          turnUsage.cost_usd += u.cost_usd ?? 0;
          turnUsage.llm_calls += u.llm_calls ?? 0;
        }
        await this.afterGroupTurn(ctx, groupVersionBefore);
        if (groupPreviewAnswered && tools.groupMode && !ctx.state.pending) {
          if (holdBack) ctx.say(`${ctx.said() ? '\n\n' : ''}Okay, nothing is placed. Say **place the group order** when you're ready.`);
          else if (tools.groupMode.is_host) await this.groupCommand(ctx, { kind: 'place' });
        }
        this.guardClaims(ctx, events);
        if (agent.name === 'llm') await this.guardMentions(ctx);
      } else if (!gated) {
        // "replace X with Y (and add Z)" names the dishes: done in code, on the cart's menu.
        // "Which of those are okay for him?" (rules planner): answered in code from the stored allergen data.
        // "Add it" / "the first one": resolved in code to a dish the user was shown (or Genie asks which one).
        const edited =
          (answeredPreview && (await this.previewFollowUp(ctx, mixed!.rest))) ||
          (agent.name === 'llm' && ((await this.explicitEdit(ctx, text)) || (await this.referenceAdd(ctx, text)))) ||
          (agent.name === 'rules' && (await this.answerSafetyQuestion(ctx, text)));
        const saidBeforeAgent = ctx.said();
        const u = edited ? null : await runAgent();
        // A reply that calls an unsafe dish safe, or suggests one, is replaced (not just followed by a warning).
        const safetyReplaced = agent.name === 'llm' && !edited && (await this.guardSafety(ctx));
        // "Not available" / "blocked by your profile" for a dish a search finds, and dishes, totals or ETA
        // that don't match the real cart: the reply is replaced with facts from code.
        // "Contains dairy, which your profile rules out": a diet/allergy refusal stands only if the code's check agrees,
        // with the check's reason. Otherwise the dish is looked up (and added, if the user asked).
        const factsReplaced =
          agent.name === 'llm' &&
          !edited &&
          !safetyReplaced &&
          ((await this.askWhichVersion(ctx, events)) || (await this.guardRefusal(ctx, text)) || (await this.guardAvailability(ctx, text)) || (await this.guardCartFacts(ctx, events)));
        // One question about the other restaurant's cart: the code's (the model's own version is dropped).
        if (agent.name === 'llm') await this.offerNewCart(ctx, events, { replaceFrom: safetyReplaced || factsReplaced ? null : saidBeforeAgent, keepCart: keepsCart(text) || (mixed?.lead === 'no' && !!offer) });
        if (u) {
          turnUsage.input_tokens += u.input_tokens ?? 0;
          turnUsage.output_tokens += u.output_tokens ?? 0;
          turnUsage.cost_usd += u.cost_usd ?? 0;
          turnUsage.llm_calls += u.llm_calls ?? 0;
        }
        // Preview when the user wants to order: they asked to check out, or they asked for food and the
        // cart changed. Never when they said "just add it" / "don't place the order yet".
        const cartNow = await this.services.cart.view(await this.services.auth.getUser(userId));
        const agentPreviewed = events.some((e) => e.type === 'tool_result' && e.name === 'preview_order' && e.ok);
        const cartChanged = cartNow.version !== versionBefore;
        const intent = previewIntent(text);
        const wantsPreview = cartNow.items.length > 0 && !intent.holdBack && (intent.checkout || answeredPreview || ((cartChanged || agentPreviewed) && !intent.cartOnly));
        if (wantsPreview && !previewIsCurrent(events)) {
          await tools.call('preview_order');
        }
        await this.guardCartSafety(ctx, events);
        if (wantsPreview && previewIsCurrent(events)) {
          // The planner (LLM or rules) may get the quantity wrong; say so before the user says yes.
          const asked = parseCommand(text) ? null : parseRequest(text).quantity;
          const inCart = cartNow.items.reduce((n, i) => n + i.quantity, 0);
          const quantityNote = asked && asked > 1 && inCart !== asked ? `⚠️ You asked for **${asked}**, but the cart has **${inCart}**. Tell me if you want me to change it.` : null;
          if (quantityNote) emit({ type: 'guardrail', rule: 'quantity_mismatch', message: `Asked for ${asked}, cart has ${inCart}` });
          await this.capturePreview(ctx, undefined, quantityNote);
        } else if (cartChanged || agentPreviewed || answeredPreview) {
          state.pending = null; // the cart (or a newer confirmation) replaced any earlier preview
          if (cartNow.items.length && (cartChanged || answeredPreview) && (intent.holdBack || intent.cartOnly)) {
            emit({ type: 'guardrail', rule: 'no_unrequested_preview', message: 'The user asked to add without ordering, so no preview was made.' });
            const sep = ctx.said() && !ctx.said().endsWith('\n') ? '\n\n' : '';
            say(`${sep}🛒 In your cart: ${cartNow.items.map((i) => `${i.quantity}× ${i.name}`).join(', ')}, **${rupees(cartNow.total)}**. Nothing is ordered; say "checkout" when you're ready.`);
          }
        }
        this.guardClaims(ctx, events);
        if (agent.name === 'llm' && !safetyReplaced && !factsReplaced) {
          this.guardUnavailable(ctx);
          this.guardComparisons(ctx);
          await this.guardMentions(ctx);
        }
        if (!tools.groupMode) emit({ type: 'cart', cart: await this.services.cart.view(await this.services.auth.getUser(userId)) });
      }
    } catch (e: any) {
      console.error('[genie]', e);
      emit({ type: 'error', message: e?.message ?? String(e) });
      // A provider outage ("fetch failed", timeouts) gets a plain message, not the raw error.
      const network = /fetch failed|ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket|network|timeout|aborted/i.test(`${e?.message} ${e?.cause?.code ?? ''}`);
      say(network ? "\nSorry, I couldn't reach my language model just now. Please try again in a moment." : `\nSorry, something went wrong on my side (${e?.message ?? 'error'}). Please try again.`);
    } finally {
      await client.close().catch(() => {});
      await server.close().catch(() => {});
    }

    state.history.push({ role: 'user', content: text }, { role: 'assistant', content: reply.trim() });
    if (opts.requestId) {
      // Preview and order cards are kept so a replayed answer shows them too.
      const extras = events.filter((e) => e.type === 'preview' || e.type === 'order');
      state.requests = [...(state.requests ?? []), { id: opts.requestId, reply: reply.trim(), extras }].slice(-20);
    }
    state.usage.input_tokens += turnUsage.input_tokens;
    state.usage.output_tokens += turnUsage.output_tokens;
    state.usage.cost_usd += turnUsage.cost_usd;
    state.usage.llm_calls += turnUsage.llm_calls;
    const tSave = performance.now();
    await this.saveThread(userId, threadId, state);
    const saveMs = performance.now() - tSave;

    const latency_ms = Math.round(performance.now() - t0);
    const timing = {
      turn_ms: latency_ms,
      setup_ms: Math.round(setupMs),
      agent_ms: Math.round(agentMs),
      tools_ms: Math.round(tools.calls.reduce((n, c) => n + c.ms, 0)),
      save_ms: Math.round(saveMs),
      llm: ctx.timing?.llm ?? [],
    };
    emit({ type: 'done', usage: turnUsage, tool_calls: tools.calls.length, latency_ms, agent: agent.name });
    return { thread_id: threadId, reply: reply.trim(), events, tool_calls: tools.calls.length, latency_ms, usage: turnUsage, agent: agent.name, timing };
  }

  /**
   * Budget / allergen / diet stated in the message become server-enforced order constraints. This
   * runs on every message (commands and questions too: "is what's in my cart safe for her? she's
   * allergic to dairy"), so it does not depend on the model calling set_order_constraints.
   */
  private async applyStatedConstraints(ctx: AgentContext, text: string, opts: { budget: boolean } = { budget: true }): Promise<void> {
    if (isAffirmative(text) || isNegative(text)) return;
    const removal = parseRuleRemoval(text);
    if (removal) return this.removeChatRules(ctx, removal);
    const p = parseRequest(text);
    const args: Record<string, unknown> = {};
    if (p.maxTotal && opts.budget && !parseCommand(text)) args.max_total = p.maxTotal; // "make it 300" style commands handle budgets themselves
    if (p.allergens.length) args.exclude_allergens = p.allergens;
    if (p.diet && p.diet !== ctx.user.diet) args.diet = p.diet;
    if (!Object.keys(args).length) return;
    const before = await this.services.cart.rules(ctx.user);
    // A new request with a new budget replaces the old budget (it is per order).
    const res = await ctx.tools.call('set_order_constraints', args);
    if (!res.ok) return;
    // The cart panel shows the rules and warnings: refresh it whenever a rule changes.
    if (!ctx.tools.groupMode) ctx.emit({ type: 'cart', cart: await this.services.cart.view(ctx.user) });
    ctx.emit({ type: 'guardrail', rule: 'stated_constraints', message: `Enforcing for this order: ${[p.maxTotal && args.max_total ? `total ≤ ${rupees(p.maxTotal)}` : '', p.allergens.length ? `no ${p.allergens.join(', ')}` : '', args.diet ? `${args.diet} only` : ''].filter(Boolean).join(' · ')}` });
    const after = await this.services.cart.rules(ctx.user);
    const added = after.allergens.filter((a) => !before.allergens.includes(a));
    if (!added.length && after.diet === before.diet) return;
    // A preview shown before this rule existed must not be confirmable (a group preview neither).
    if (ctx.state.pending) {
      ctx.state.pending = null;
      ctx.emit({ type: 'guardrail', rule: 'preview_invalidated', message: 'A new diet/allergy rule was added, so the earlier preview no longer counts.' });
    }
    const shownNow = (await this.verdicts(ctx)).filter((v) => v.scope === 'shown');
    if (shownNow.length) {
      ctx.emit({ type: 'guardrail', rule: 'shown_recheck', message: `Dishes shown earlier, re-checked against the new rule: ${shownNow.slice(0, 8).map((v) => `${v.name} ${v.status === 'safe' ? '✓' : v.status === 'unknown' ? '? (no allergen data)' : '✗'}`).join(', ')}` });
    }
    const unsafe = await this.services.cart.unsafeItems(ctx.user);
    if (unsafe.length) ctx.emit({ type: 'guardrail', rule: 'cart_recheck', message: `Cart re-checked against the new rule: ${unsafe.map((u) => u.name).join(', ')} not allowed.` });
  }

  /**
   * "Replace the Dal Makhani with the Chole Bhature, and also add the Kadai Paneer": an instruction
   * that names dishes. Resolved on the cart's restaurant menu and carried out through the same MCP
   * tools (so every diet/allergen/budget check applies). Returns false to leave it to the planner
   * when a dish can't be resolved there.
   */
  private async explicitEdit(ctx: AgentContext, text: string): Promise<boolean> {
    const e = parseExplicitEdit(text);
    if (!e || ctx.tools.groupMode) return false;
    const cart = await this.services.cart.view(ctx.user);
    if (!cart.restaurant) return false;
    const norm = (x: string) => baseDishName(x).toLowerCase();
    const matches = (name: string, phrase: string) => {
      const n = norm(name);
      return n === phrase || phrase.split(' ').every((w) => n.split(' ').includes(w));
    };
    const out = cart.items.find((i) => matches(i.name, e.remove));
    if (!out) return false;
    const rules = await this.services.cart.rules(ctx.user);
    const menu = this.services.catalog.menuOf(cart.restaurant.restaurant_id);
    const resolve = (phrase: string) => {
      const all = menu.filter((d) => matches(d.name, phrase));
      if (!all.length) return null;
      const safe = all.filter((d) => checkDish(d, rules).allowed).sort((a, b) => b.rating - a.rating || a.price - b.price);
      return { dish: safe[0] ?? all[0]!, safe: safe.length > 0, violations: safe.length ? [] : checkDish(all[0]!, rules).violations.map((v) => v.message) };
    };
    const adds = e.add.map((p) => ({ phrase: p, hit: resolve(p) }));
    if (adds.some((a) => !a.hit)) return false; // not on this menu: the planner can search and ask
    const [first, ...rest] = adds;
    const lines: string[] = [];
    if (!first!.hit!.safe) {
      lines.push(`I left **${out.name}** in the cart: ${first!.hit!.violations.join('; ')}.`);
    } else {
      const rm = await ctx.tools.call('update_cart_item', { dish_id: out.dish_id, quantity: 0 });
      const add = rm.ok ? await ctx.tools.call('add_to_cart', { dish_id: first!.hit!.dish.id, quantity: out.quantity }) : rm;
      const d = first!.hit!.dish;
      lines.push(add.ok ? `Replaced **${out.name}** with **${out.quantity > 1 ? `${out.quantity}× ` : ''}${d.name}** (${rupees(d.price * out.quantity)}, spice ${d.spice_level}/5).` : `I couldn't swap in ${d.name}: ${add.error?.message}`);
    }
    for (const a of rest) {
      const d = a.hit!.dish;
      if (!a.hit!.safe) {
        lines.push(`I didn't add ${d.name}: ${a.hit!.violations.join('; ')}.`);
        continue;
      }
      const add = await ctx.tools.call('add_to_cart', { dish_id: d.id, quantity: 1 });
      lines.push(add.ok ? `Added **${d.name}** (${rupees(d.price)}, spice ${d.spice_level}/5).` : `I didn't add ${d.name}: ${add.error?.message}`);
    }
    ctx.emit({ type: 'guardrail', rule: 'explicit_edit', message: `Carried out in code on ${cart.restaurant.name}'s menu: replace ${e.remove} with ${e.add.join(' + ')}` });
    ctx.say(lines.join('\n'));
    return true;
  }

  /**
   * Safety of every dish the user has seen (last search/menu, last suggestions) and of the cart,
   * decided in code from the stored allergen data and the current rules.
   */
  private async verdicts(ctx: AgentContext): Promise<DishVerdictView[]> {
    const rules = await this.services.cart.rules(ctx.user);
    const out = new Map<string, DishVerdictView>();
    const add = (dishId: string, restaurant: string, scope: DishVerdictView['scope']) => {
      let d;
      try {
        d = this.services.catalog.dish(dishId);
      } catch {
        return;
      }
      if (out.has(d.id)) return;
      const v = checkDish(d, rules);
      const onlyUnknown = !v.allowed && v.violations.every((x) => x.unknown);
      out.set(d.id, {
        dish_id: d.id,
        name: d.name,
        restaurant: restaurant || this.services.catalog.restaurant(d.restaurant_id).name,
        price: d.price,
        status: v.allowed ? 'safe' : onlyUnknown ? 'unknown' : 'unsafe',
        reasons: v.violations.map((x) => x.message),
        scope,
      });
    };
    for (const s of ctx.state.shown ?? []) add(s.dish_id, s.restaurant, 'shown');
    for (const s of ctx.state.suggestions ?? []) add(s.dish_id, s.restaurant_name, 'shown');
    if (!ctx.tools.groupMode) for (const i of (await this.services.cart.view(ctx.user)).items) add(i.dish_id, '', 'cart');
    return [...out.values()];
  }

  private static rulesText(rules: { diet: string; allergens: string[] }): string {
    return `${rules.diet} diet; ${rules.allergens.length ? `no ${rules.allergens.map((a) => a.replace('_', ' ')).join(', ')}` : 'no allergies set'}`;
  }

  /**
   * Replaces a reply that calls an unsafe (or unknown) dish safe, or suggests an unsafe one, with a
   * code-built answer from the stored allergen data. Returns true if it replaced the reply.
   */
  private async guardSafety(ctx: AgentContext): Promise<boolean> {
    const reply = ctx.said();
    if (!reply.trim()) return false;
    const rules = await this.services.cart.rules(ctx.user);
    const candidates = await this.verdicts(ctx);
    // Bold dish names that aren't among them (e.g. from the model's memory) are resolved city-wide.
    const known = new Set(candidates.map((c) => baseDishName(c.name).toLowerCase()));
    for (const m of reply.matchAll(/\*\*([^*\n]+?)\*\*/g)) {
      const name = m[1]!.trim();
      if (name.length < 3 || known.has(baseDishName(name).toLowerCase())) continue;
      const hit = this.services.catalog.lookupMention(name, ctx.user, rules);
      if (hit.kind !== 'unsafe' || !hit.dish) continue;
      known.add(baseDishName(name).toLowerCase());
      candidates.push({ dish_id: hit.dish.id, name, restaurant: this.services.catalog.restaurant(hit.dish.restaurant_id).name, price: hit.dish.price, status: 'unsafe', reasons: (hit.violations ?? []).map((v) => v.message), scope: 'mention' });
    }
    const f = findSafetyProblems(reply, candidates);
    if (!f.problems.length) return false;
    ctx.emit({ type: 'guardrail', rule: 'safety_reply_replaced', message: `Reply replaced: it ${f.problems.join('; ')}` });
    const dishes = f.referenced.length ? f.referenced : candidates.filter((c) => c.scope === 'shown');
    ctx.replaceReply(safetyAnswer(dishes.slice(0, 8), Genie.rulesText(rules), rules.allergens));
    return true;
  }

  /**
   * "Add it to my cart", "the first one", "option 2": the dish comes from the dishes the user was shown
   * (their real dish_ids), never from a guessed id. If "it" could mean several dishes, Genie asks.
   */
  private async referenceAdd(ctx: AgentContext, text: string): Promise<boolean> {
    const ref = parseDishReference(text);
    const cmd = parseCommand(text);
    if (!ref || ctx.tools.groupMode || (cmd && cmd.kind !== 'pick')) return false;
    const shown = ctx.state.shown ?? [];
    if (!shown.length) return false;
    const last = ([...ctx.state.history].reverse().find((h) => h.role === 'assistant')?.content ?? '').toLowerCase();
    // Full names first ("Pav Bhaji (Large)"), then base names ("Pav Bhaji").
    const byFull = shown.filter((d) => last.includes(d.name.toLowerCase()));
    const mentioned = byFull.length ? byFull : shown.filter((d) => last.includes(baseDishName(d.name).toLowerCase()));
    const listed = shown.slice(0, Math.min(shown.length, Math.max(5, shown.filter((d) => last.includes(baseDishName(d.name).toLowerCase())).length)));
    const ask = (lead: string) => {
      ctx.emit({ type: 'guardrail', rule: 'reference_ambiguous', message: `"${text}" could mean more than one dish: asked which one (nothing was added).` });
      ctx.say(`${lead}\n${listed.map((d, i) => `${i + 1}. **${d.name}** (${d.restaurant}, ${rupees(d.price)})`).join('\n')}\nReply with the number or the dish name.`);
      return true;
    };
    let pick: (typeof shown)[number] | undefined;
    if ('index' in ref) {
      pick = ref.index === -1 ? listed[listed.length - 1] : listed[ref.index - 1];
      if (!pick) return ask(`I showed ${listed.length} option${listed.length === 1 ? '' : 's'}, so there's no number ${ref.index}. Which one should I add?`);
    } else {
      const byPrice = mentioned.filter((d) => last.includes(rupees(d.price).toLowerCase()));
      const one = shown.length === 1 ? shown : mentioned.length === 1 ? mentioned : byPrice.length === 1 ? byPrice : [];
      if (one.length !== 1) return ask('Which one should I add?');
      pick = one[0]!;
    }
    const qty = parseRequest(text).quantity ?? 1;
    ctx.emit({ type: 'guardrail', rule: 'reference_resolved', message: `"${text}" means ${pick.name} (${pick.restaurant}, ${rupees(pick.price)}): dish_id ${pick.dish_id} from the dishes shown earlier.` });
    const res = await ctx.tools.call('add_to_cart', { dish_id: pick.dish_id, quantity: qty });
    if (res.ok) ctx.say(`Added **${qty}× ${pick.name}** from **${pick.restaurant}** (${rupees(pick.price * qty)}).`);
    else if (res.error?.code === 'CART_DIFFERENT_RESTAURANT') await this.askNewCart(ctx, pick.dish_id, qty);
    else ctx.say(`I couldn't add **${pick.name}**: ${res.error?.message}`);
    return true;
  }

  /**
   * The rest of "yes, but ..." after a preview, when code can carry it out: "change it to 2" (one dish in
   * the cart, or the one it names), or only a rule / "don't order yet" (the rule was already applied).
   * Returns false to leave the rest to the planner. A new preview (or the cart) follows in runTurn.
   */
  private async previewFollowUp(ctx: AgentContext, rest: string): Promise<boolean> {
    const cmd = parseCommand(rest);
    if (cmd?.kind === 'set_qty' && !ctx.tools.groupMode) {
      const cart = await this.services.cart.view(ctx.user);
      const t = cmd.target ? baseDishName(cmd.target).toLowerCase() : null;
      const item = t ? cart.items.find((i) => baseDishName(i.name).toLowerCase().includes(t)) : cart.items.length === 1 ? cart.items[0] : undefined;
      if (!item) return false;
      const res = await ctx.tools.call('update_cart_item', { dish_id: item.dish_id, quantity: cmd.quantity });
      if (res.ok) ctx.say(`Done: **${cmd.quantity}× ${item.name}** (${rupees(item.unit_price * cmd.quantity)}). I haven't placed anything.`);
      else ctx.say(`I couldn't change that: ${res.error?.message}. I haven't placed anything.`);
      return true;
    }
    if (cmd || asksToAdd(rest) || parseRequest(rest).restaurantName || /\?/.test(rest)) return false;
    const p = parseRequest(rest);
    if (p.allergens.length || p.diet) {
      const rules = await this.services.cart.rules(ctx.user);
      ctx.say(`Got it: for this order it's ${Genie.rulesText(rules)}. I haven't placed anything; I checked your cart again.`);
      return true;
    }
    return previewIntent(rest).holdBack;
  }

  /** The cart holds another restaurant: ask before emptying it (a "yes" next turn starts the new cart). */
  private async askNewCart(ctx: AgentContext, dishId: string, qty: number): Promise<void> {
    const d = this.services.catalog.dish(dishId);
    const r = this.services.catalog.restaurant(d.restaurant_id);
    const from = (await this.services.cart.view(ctx.user)).restaurant?.name ?? 'another restaurant';
    ctx.state.newCartOffer = { dish_id: d.id, quantity: qty, name: d.name, restaurant: r.name, cart_restaurant: from };
    // From now on "yes" means "start the new cart", never "place the old preview".
    ctx.state.pending = null;
    ctx.emit({ type: 'guardrail', rule: 'ask_before_new_cart', message: `The cart holds ${from}: asked before emptying it (nothing was changed).` });
    const sep = ctx.said() && !ctx.said().endsWith('\n') ? '\n\n' : '';
    ctx.say(`${sep}Your cart has items from **${from}**, and a cart holds one restaurant. Should I empty it and add **${qty > 1 ? `${qty}× ` : ''}${d.name}** from **${r.name}** (${rupees(d.price * qty)})? Reply **yes** to start a new cart, or **no** to keep your cart as it is.`);
  }

  /** "Want me to remove it?" (unsafe dishes in the cart): a plain yes removes them, a plain no leaves them. */
  private async removeGate(ctx: AgentContext, text: string, offer: string[] | null): Promise<boolean> {
    if (!offer?.length || ctx.tools.groupMode) return false;
    if (isNegative(text)) {
      ctx.say("Okay, I left it in the cart. I won't place the order while it's there.");
      return true;
    }
    if (!isAffirmative(text)) return false;
    const cart = await this.services.cart.view(ctx.user);
    const removed: string[] = [];
    for (const item of cart.items.filter((i) => offer.includes(i.dish_id))) {
      const res = await ctx.tools.call('update_cart_item', { dish_id: item.dish_id, quantity: 0 });
      if (res.ok) removed.push(item.name);
    }
    ctx.emit({ type: 'guardrail', rule: 'unsafe_removed', message: `The user said yes: removed ${removed.join(', ') || 'nothing'} from the cart.` });
    const now = await this.services.cart.view(ctx.user);
    ctx.say(
      `${removed.length ? `Removed **${removed.join('**, **')}**.` : 'Those dishes are no longer in your cart.'} ` +
        (now.items.length ? `🛒 In your cart: ${now.items.map((i) => `${i.quantity}× ${i.name}`).join(', ')}, **${rupees(now.total)}**. Nothing is ordered.` : 'Your cart is empty now. What would you like instead?'),
    );
    return true;
  }

  /** The planner tried to add a dish named without its version ("Kadai Paneer") where several exist: ask which one, in code. */
  private async askWhichVersion(ctx: AgentContext, events: GenieEvent[]): Promise<boolean> {
    const v = ctx.versionAsk;
    if (!v?.options.length || ctx.tools.groupMode) return false;
    const ids = new Set(v.options.map((o) => o.dish_id));
    const calls = new Map(events.filter((e) => e.type === 'tool_call').map((e: any) => [e.id, e.args]));
    if (events.some((e) => e.type === 'tool_result' && e.name === 'add_to_cart' && e.ok && ids.has(String((calls.get(e.id) as any)?.dish_id ?? '').toUpperCase()))) return false;
    const opts = [...v.options].sort((a, b) => a.price - b.price || a.name.length - b.name.length);
    const menu = this.services.catalog.menu(ctx.user, await this.services.cart.rules(ctx.user), this.services.catalog.dish(opts[0]!.dish_id).restaurant_id);
    ctx.state.shown = opts.map((o) => {
      const d = menu.dishes.find((x) => x.dish_id === o.dish_id)!;
      return { dish_id: d.dish_id, name: d.name, restaurant: o.restaurant, price: d.price, eta_minutes: d.eta_minutes, rating: d.rating, spice_level: d.spice_level };
    });
    ctx.emit({ type: 'guardrail', rule: 'version_ambiguous', message: `No version given and ${v.restaurant} has ${opts.length}: asked which one (nothing was added).` });
    ctx.replaceReply(`**${v.restaurant}** has ${opts.length} versions of **${baseDishName(opts[0]!.name)}**:\n${opts.map((o, i) => `${i + 1}. **${o.name}** (${rupees(o.price)})`).join('\n')}\nWhich one should I add? Reply with the number or the full name.`);
    return true;
  }

  /** The dish the message asks about, by name, on the restaurant it names (else the cart's restaurant). */
  private askedDish(ctx: AgentContext, text: string): Dish | null {
    const p = parseRequest(leadingYesNo(text)?.rest ?? text);
    const q = normalize(p.dishQuery ?? '');
    if (!q) return null;
    const r = p.restaurantName ? this.services.catalog.findRestaurant(p.restaurantName, ctx.user.city) : null;
    const rid = r?.id ?? ctx.cartRestaurantId;
    if (!rid) return null;
    const menu = this.services.catalog.menuOf(rid);
    const toks = q.split(' ');
    const all = menu.filter((d) => toks.every((t) => normalize(d.name).split(' ').includes(t)));
    // The full name the user gave, version included ("Kadai Paneer (Combo)"), never a plain-name match of it.
    const exact = menu.find((d) => normalize(d.name) === q);
    if (exact && (q !== normalize(baseDishName(exact.name)) || new Set(all.map((d) => d.name)).size === 1)) return exact;
    // No version given and several exist: not one dish.
    return new Set(all.map((d) => d.name)).size === 1 ? all[0]! : null;
  }

  /**
   * The reply refuses a dish for diet or allergy reasons. That stands only if the code's check (run here,
   * on the current rules) refuses it too, and with the check's reason. A dish the check allows is looked
   * up and added if the user asked to add it (through add_to_cart, so the server checks it again).
   */
  private async guardRefusal(ctx: AgentContext, text: string): Promise<boolean> {
    if (ctx.tools.groupMode) return false;
    const sentences = ctx.said().split(/(?<=[.!?])\s+|\n+/).filter((s) => REFUSE_WORD.test(s) && RULE_WORD.test(s));
    if (!sentences.length) return false;
    const rules = await this.services.cart.rules(ctx.user);
    const cands = new Map<string, Dish>();
    const asked = this.askedDish(ctx, text);
    if (asked) cands.set(asked.id, asked);
    for (const s of sentences) {
      for (const m of s.matchAll(/\*\*([^*\n]{3,60}?)\*\*/g)) {
        const hit = this.services.catalog.lookupMention(m[1]!.replace(/^\d+\s*[×x]\s*/i, '').trim(), ctx.user, { diet: 'nonveg', allergens: [] } as any);
        if (hit.dish) cands.set(hit.dish.id, hit.dish);
      }
    }
    const cart = await this.services.cart.view(ctx.user);
    const fixes: string[] = [];
    const lines: string[] = [];
    let toAdd: Dish | null = null;
    for (const d of cands.values()) {
      const base = baseDishName(d.name).toLowerCase();
      const about = sentences.filter((s) => s.toLowerCase().includes(base));
      if (!about.length || cart.items.some((i) => i.dish_id === d.id)) continue; // not the dish refused, or it's in the cart
      const v = checkDish(d, rules);
      if (v.allowed) {
        fixes.push(`${d.name} was refused, but the check allows it (${Genie.rulesText(rules)})`);
        const vegDairy = rules.diet === 'veg' && /\b(dairy|paneer|milk|ghee|butter|cream)\b/i.test(about.join(' ')) ? ' A vegetarian diet allows dairy.' : '';
        lines.push(`I checked: **${d.name}** fits your rules (${Genie.rulesText(rules)}).${vegDairy}`);
        if (asked?.id === d.id && asksToAdd(text)) toAdd = d;
        else lines.push(`Want me to add it?`);
        continue;
      }
      const wrong = wrongReasons(about.join(' '), v.violations);
      if (!wrong.length) continue; // refused for the right reason
      fixes.push(`${d.name}: the reply's reason (${wrong.join(', ')}) isn't the check's`);
      lines.push(`**${d.name}** isn't allowed for this order: ${v.violations.map((x) => x.message).join('; ')}.`);
    }
    if (!fixes.length) return false;
    ctx.emit({ type: 'guardrail', rule: 'refusal_checked', message: `Reply replaced: ${fixes.join('; ')}.` });
    ctx.replaceReply(lines.join(' '));
    if (toAdd) {
      const qty = parseRequest(leadingYesNo(text)?.rest ?? text).quantity ?? 1;
      const r = this.services.catalog.restaurant(toAdd.restaurant_id);
      const res = await ctx.tools.call('add_to_cart', { dish_id: toAdd.id, quantity: qty });
      if (res.ok) ctx.say(` Added **${qty}× ${toAdd.name}** from **${r.name}** (${rupees(toAdd.price * qty)}).`);
      else if (res.error?.code !== 'CART_DIFFERENT_RESTAURANT') ctx.say(` I couldn't add it: ${res.error?.message}`);
      // A cart from another restaurant: the new-cart question (or "kept your cart") follows from code.
    }
    return true;
  }

  /** LLM planner: an add the server refused because the cart holds another restaurant becomes a question to the user. */
  private async offerNewCart(ctx: AgentContext, events: GenieEvent[], opts: { replaceFrom: string | null; keepCart: boolean }): Promise<void> {
    if (ctx.tools.groupMode || ctx.state.newCartOffer) return;
    const idx = events.map((e) => e.type === 'tool_result' && e.name === 'add_to_cart' && !e.ok && e.error?.code === 'CART_DIFFERENT_RESTAURANT').lastIndexOf(true);
    if (idx < 0) return;
    // A later add worked (e.g. the same dish from the cart's restaurant): nothing to ask.
    if (events.slice(idx).some((e) => e.type === 'tool_result' && e.name === 'add_to_cart' && e.ok)) return;
    const failed = events[idx] as Extract<GenieEvent, { type: 'tool_result' }>;
    const call = events.find((e): e is Extract<GenieEvent, { type: 'tool_call' }> => e.type === 'tool_call' && e.id === failed.id);
    const dishId = String(call?.args.dish_id ?? '');
    try {
      this.services.catalog.dish(dishId);
    } catch {
      return;
    }
    // The model's own question ("should I add both dishes?") is dropped: only the code's question is shown.
    if (opts.replaceFrom !== null) ctx.replaceReply(opts.replaceFrom);
    if (opts.keepCart) {
      // "Keep my cart" was said: nothing to ask, just say why the dish wasn't added.
      const d = this.services.catalog.dish(dishId);
      const r = this.services.catalog.restaurant(d.restaurant_id);
      const from = (await this.services.cart.view(ctx.user)).restaurant?.name ?? 'another restaurant';
      ctx.emit({ type: 'guardrail', rule: 'kept_cart', message: `The user asked to keep the ${from} cart, so ${d.name} from ${r.name} was not added and the cart was not emptied.` });
      const sep = ctx.said() && !ctx.said().endsWith('\n') ? '\n\n' : '';
      ctx.say(`${sep}I kept your cart from **${from}** as it is, so I didn't add **${d.name}**: it's from **${r.name}**, and a cart holds one restaurant. If you want to switch, say "start a new cart with ${d.name}".`);
      return;
    }
    await this.askNewCart(ctx, dishId, Number(call?.args.quantity) || 1);
  }

  /** Answers "should I start a new cart?" in code. Returns true if this message was the answer. */
  private async newCartGate(ctx: AgentContext, text: string, offer: ThreadState['newCartOffer']): Promise<boolean> {
    if (!offer || ctx.tools.groupMode) return false;
    const answer = newCartAnswer(text);
    if (!answer) {
      // "Yes, but my son is allergic to dairy": the new rule is already applied; check the dish again and ask again.
      const mixed = leadingYesNo(text);
      if (!mixed || mixed.lead !== 'yes' || parseCommand(mixed.rest) || asksToAdd(mixed.rest) || /\?/.test(mixed.rest)) return false; // the full message is handled
      const p = parseRequest(mixed.rest);
      if (!p.allergens.length && !p.diet) return false;
      const v = checkDish(this.services.catalog.dish(offer.dish_id), await this.services.cart.rules(ctx.user));
      if (!v.allowed) {
        ctx.emit({ type: 'guardrail', rule: 'new_cart_rechecked', message: `${offer.name} no longer fits the rules, so the cart was not changed.` });
        ctx.say(`**${offer.name}** isn't safe for this order (${v.violations.map((x) => x.message).join('; ')}), so I didn't add it and kept your cart from **${offer.cart_restaurant}** as it is.`);
      } else {
        await this.askNewCart(ctx, offer.dish_id, offer.quantity);
      }
      return true;
    }
    if (answer === 'no') {
      ctx.say(`Okay, I kept your cart from **${offer.cart_restaurant}** as it is.`);
    } else {
      const res = await ctx.tools.call('add_to_cart', { dish_id: offer.dish_id, quantity: offer.quantity, replace_cart: true });
      if (res.ok) {
        ctx.emit({ type: 'guardrail', rule: 'new_cart_confirmed', message: `The user said yes, so the ${offer.cart_restaurant} cart was emptied for ${offer.restaurant}.` });
        ctx.state.pending = null;
        ctx.say(`Started a new cart: **${offer.quantity}× ${offer.name}** from **${offer.restaurant}** (${rupees(res.data.total)}). Say "checkout" when you're ready.`);
      } else {
        ctx.say(`I couldn't add **${offer.name}**: ${res.error?.message}. Your cart is unchanged.`);
      }
    }
    ctx.emit({ type: 'cart', cart: await this.services.cart.view(ctx.user) });
    return true;
  }

  /**
   * The reply says a dish the user asked for is unavailable, or blocked by their profile/rules. Code
   * searches for it; if allowed dishes match, the reply is replaced with them (and an explicit
   * "add X from Y" is carried out).
   */
  private async guardAvailability(ctx: AgentContext, text: string): Promise<boolean> {
    if (ctx.tools.groupMode || !CLAIMS_MISSING.test(ctx.said())) return false;
    if (parseCommand(text) || isAffirmative(text) || isNegative(text)) return false;
    const p = parseRequest(text);
    const q = normalize(p.dishQuery ?? '').replace(DISH_FILLER, ' ').replace(/\s+/g, ' ').trim();
    if (!q) return false;
    const named = p.restaurantName;
    const res = await ctx.tools.call('search_restaurants', { query: q, ...(named ? { restaurant_id: named } : {}), limit: 8 });
    if (!res.ok) return false;
    const toks = q.split(' ').filter((t) => t.length > 1);
    const seen = new Set<string>();
    const hits: Array<{ dish_id: string; name: string; price: number; restaurant: string; restaurant_id: string; eta_minutes: number; rating: number; spice_level: number }> = [];
    for (const r of res.data.results ?? []) {
      for (const d of r.matching_dishes ?? []) {
        const n = ` ${normalize(d.name)} `;
        if (seen.has(d.dish_id) || !toks.every((t) => n.includes(` ${t}`))) continue;
        seen.add(d.dish_id);
        hits.push({ dish_id: d.dish_id, name: d.name, price: d.price, restaurant: r.name, restaurant_id: r.restaurant_id, eta_minutes: d.eta_minutes ?? r.eta_minutes, rating: d.rating, spice_level: d.spice_level });
      }
    }
    // Above the budget left, "not within your budget" is a fair answer.
    if (ctx.budgetLeft !== undefined) hits.splice(0, hits.length, ...hits.filter((h) => h.price <= ctx.budgetLeft!));
    if (!hits.length) return false; // nothing allowed matches: the claim may be true
    ctx.emit({ type: 'guardrail', rule: 'availability_checked', message: `The reply said "${q}" isn't available or allowed, but a search finds ${hits.length} matching dish${hits.length === 1 ? '' : 'es'} that fit the rules: reply replaced.` });
    const exact = hits.filter((h) => normalize(h.name) === q);
    const cands = exact.length ? exact : hits;
    const wantsAdd = /\b(add|order|get me|i ll have|i ll take|i want)\b/.test(normalize(text)) && !previewIntent(text).holdBack;
    if (wantsAdd && cands.length === 1) {
      const d = cands[0]!;
      const qty = p.quantity ?? 1;
      ctx.replaceReply(`I checked the menu: **${d.name}** is available at **${d.restaurant}**.`);
      const add = await ctx.tools.call('add_to_cart', { dish_id: d.dish_id, quantity: qty });
      if (add.ok) ctx.say(` Added **${qty}× ${d.name}** (${rupees(d.price * qty)}).`);
      else if (add.error?.code === 'CART_DIFFERENT_RESTAURANT') await this.askNewCart(ctx, d.dish_id, qty);
      else ctx.say(` I couldn't add it: ${add.error?.message}`);
      return true;
    }
    // One version per dish and restaurant, so "the first one" maps to a real, distinct option.
    const byKey = new Map<string, (typeof hits)[number]>();
    for (const h of cands) byKey.set(`${h.restaurant_id}:${baseDishName(h.name).toLowerCase()}`, byKey.get(`${h.restaurant_id}:${baseDishName(h.name).toLowerCase()}`) ?? h);
    const list = [...byKey.values()].slice(0, 4);
    ctx.state.shown = list.map((h) => ({ dish_id: h.dish_id, name: h.name, restaurant: h.restaurant, price: h.price, eta_minutes: h.eta_minutes, rating: h.rating, spice_level: h.spice_level }));
    ctx.replaceReply(`I checked: these fit your rules.\n${list.map((h, i) => `${i + 1}. **${h.name}**, ${h.restaurant}, ${rupees(h.price)}, ~${h.eta_minutes} min`).join('\n')}\nWant me to add one? Reply with the number.`);
    return true;
  }

  /**
   * Dishes, totals and ETA in the reply must match the real cart. If the reply lists dishes that aren't
   * in it, or a total or arrival time that isn't the cart's, it is replaced with the cart from code.
   */
  private async guardCartFacts(ctx: AgentContext, events: GenieEvent[]): Promise<boolean> {
    if (ctx.tools.groupMode) return false;
    const reply = ctx.said();
    if (!reply.trim()) return false;
    const cartTools = ['add_to_cart', 'update_cart_item', 'clear_cart', 'preview_order', 'view_cart'];
    const touched = events.some((e) => e.type === 'tool_result' && cartTools.includes(e.name));
    const cart = await this.services.cart.view(ctx.user);
    if (!touched && !cart.items.length) return false;
    const problems: string[] = [];
    // A name with its version ("Kadai Paneer (Combo)") must be that exact dish in the cart; a plain name matches any version.
    const inCart = (name: string) =>
      normalize(name) !== normalize(baseDishName(name))
        ? cart.items.some((i) => normalize(i.name) === normalize(name))
        : cart.items.some((i) => baseDishName(i.name).toLowerCase() === baseDishName(name).toLowerCase());
    for (const sentence of reply.split(/(?<=[.!?])\s+|\n+/)) {
      for (const m of sentence.matchAll(/\b(?:total|subtotal|comes? to|altogether|in all|bill)\b[^₹\n]{0,30}₹\s?([\d,]+)|₹\s?([\d,]+)\s*(?:in total|total|altogether)\b/gi)) {
        const n = Number((m[1] ?? m[2])!.replace(/,/g, ''));
        if (n !== cart.total && n !== cart.subtotal) problems.push(`says the total is ${rupees(n)}, but the cart total is ${rupees(cart.total)}`);
      }
      if (/\b(added|i'?ve put|i have put|in your cart|your cart (?:now )?(?:has|contains|includes))\b/i.test(sentence) && !/\b(not|couldn'?t|didn'?t|wasn'?t|won'?t|can'?t)\b[^.]{0,20}\badded\b/i.test(sentence)) {
        for (const b of sentence.matchAll(/\*\*([^*\n]{3,60}?)\*\*/g)) {
          const name = b[1]!.trim();
          if (/[₹\d]/.test(name) && !/[a-z]{3}/i.test(name)) continue;
          const dishName = name.replace(/^\d+\s*[×x]\s*/i, '');
          const kind = this.services.catalog.lookupMention(dishName, ctx.user, { diet: 'nonveg', allergens: [] }).kind;
          const isDish = kind === 'safe' || kind === 'unsafe';
          if (isDish && !inCart(dishName)) problems.push(`says ${dishName} is in the cart, but it isn't`);
        }
      }
      const eta = /\b(?:arriv\w*|deliver\w*|reach\w*|eta)\b[^.\n]{0,40}?(\d{1,3})\s*(?:[-–]|to)?\s*(\d{1,3})?\s*min/i.exec(sentence);
      if (eta && touched && cart.eta_minutes && /\b(order|cart|it|food)\b/i.test(sentence)) {
        const lo = Number(eta[1]);
        const hi = eta[2] ? Number(eta[2]) : lo;
        if (cart.eta_minutes < lo - 5 || cart.eta_minutes > hi + 5) problems.push(`says it arrives in ${eta[2] ? `${lo}-${hi}` : lo} min, but the cart's ETA is ~${cart.eta_minutes} min`);
      }
    }
    if (!problems.length) return false;
    ctx.emit({ type: 'guardrail', rule: 'cart_facts_replaced', message: `Reply replaced: it ${[...new Set(problems)].join('; ')}.` });
    const notes: string[] = [];
    const calls = new Map(events.filter((e) => e.type === 'tool_call').map((e: any) => [e.id, e.args]));
    for (const e of events) {
      if (e.type !== 'tool_result' || e.ok || e.name !== 'add_to_cart' || !e.error) continue;
      if (['CART_DIFFERENT_RESTAURANT', 'FORBIDDEN', 'DISH_MISMATCH', 'NOT_FOUND', 'BAD_REQUEST'].includes(e.error.code)) continue;
      let name = '';
      try { name = this.services.catalog.dish(String((calls.get(e.id) as any)?.dish_id ?? '')).name; } catch { continue; }
      notes.push(`I couldn't add ${name}: ${e.error.message}`);
    }
    const body = cart.items.length
      ? `🛒 Your cart from **${cart.restaurant?.name}**: ${cart.items.map((i) => `${i.quantity}× **${i.name}** (${rupees(i.line_total)})`).join(', ')}. Total **${rupees(cart.total)}**${cart.eta_minutes ? `, ~${cart.eta_minutes} min` : ''}.`
      : 'Your cart is empty right now.';
    ctx.replaceReply([...new Set(notes)].concat(body).join('\n'));
    return true;
  }

  /** Rules planner: "which of those are okay for him?" is answered from the stored allergen data. */
  private async answerSafetyQuestion(ctx: AgentContext, text: string): Promise<boolean> {
    if (!/\b(safe|okay|ok|fine|suitable|alright|can (?:he|she|they|i|we|my \w+) (?:have|eat))\b/i.test(text)) return false;
    if (!/\b(those|these|them|they|which|any|it|cart|options?|dishes)\b/i.test(text)) return false;
    const all = await this.verdicts(ctx);
    const list = /\bcart\b/i.test(text) ? all.filter((v) => v.scope === 'cart') : all.filter((v) => v.scope === 'shown');
    if (!list.length) return false;
    const rules = await this.services.cart.rules(ctx.user);
    ctx.emit({ type: 'guardrail', rule: 'safety_answer_from_data', message: `Answered from stored allergen data for ${list.length} dish(es).` });
    ctx.say(safetyAnswer(list.slice(0, 8), Genie.rulesText(rules), rules.allergens));
    return true;
  }

  /** An explicit request to drop a rule. Only chat-added rules go; profile rules are explained, never removed. */
  private async removeChatRules(ctx: AgentContext, removal: RuleRemoval): Promise<void> {
    const r = await this.services.cart.relaxConstraints(ctx.user, removal);
    const nice = (l: string[]) => l.map((a) => a.replace('_', ' ')).join(', ');
    const lines: string[] = [];
    if (r.removed_allergens.length) lines.push(`Okay, I've removed the no-${nice(r.removed_allergens)} rule added in this chat.`);
    if (r.diet_cleared) lines.push(`Okay, the ${r.diet_cleared} diet set in this chat for this order is off.`);
    if (r.profile_kept.allergens.length) lines.push(`${nice(r.profile_kept.allergens)} is on your profile's allergen list, so it stays: I can't switch profile settings off from chat. You can change it in Profile.`);
    if (r.profile_kept.diet && !r.diet_cleared) lines.push(`Your profile is set to ${r.profile_kept.diet === 'veg' ? 'vegetarian' : r.profile_kept.diet}, so I'll keep to it: I can't switch profile settings off from chat. You can change it in Profile.`);
    if (!lines.length) return;
    ctx.emit({ type: 'guardrail', rule: r.removed_allergens.length || r.diet_cleared ? 'chat_rule_removed' : 'profile_rule_kept', message: lines.join(' ') });
    if ((r.removed_allergens.length || r.diet_cleared) && !ctx.tools.groupMode) ctx.emit({ type: 'cart', cart: await this.services.cart.view(ctx.user) });
    ctx.say(lines.join(' ') + '\n\n');
  }

  /** The rules in force and where each comes from, for the model's context. */
  private async rulesSummary(user: User): Promise<string> {
    const r = await this.services.cart.rules(user);
    const c = await this.services.cart.constraints(user.id);
    const profile = normalizeAllergenList(user.allergens);
    const chat = r.sources?.chatAllergens ?? [];
    return [
      `diet ${r.diet} (${r.sources?.diet === 'chat' ? `set in this chat for this order; profile diet is ${user.diet}` : 'from the profile'})`,
      `avoid ${profile.length ? `${profile.join(', ')} (profile)` : 'nothing from the profile'}${chat.length ? `; ${chat.join(', ')} (added in this chat for this order)` : ''}`,
      c.max_total ? `order budget ${rupees(c.max_total)} (this chat)` : '',
    ].filter(Boolean).join('; ');
  }

  /**
   * Code-level safety net after the planner: unsafe dishes still in the cart, and adds the server
   * refused, are always explained, even if the model's reply skipped them.
   */
  private async guardCartSafety(ctx: AgentContext, events: GenieEvent[]): Promise<void> {
    if (ctx.tools.groupMode) return;
    const lines = ctx.said().toLowerCase().split('\n');
    const explained = (name: string) => {
      const n = baseDishName(name).toLowerCase();
      return lines.some((l) => l.includes(n) && REFUSING.test(l));
    };
    const notes: string[] = [];
    const calls = new Map(events.filter((e) => e.type === 'tool_call').map((e: any) => [e.id, e.args]));
    for (const e of events) {
      if (e.type !== 'tool_result' || e.ok || !['add_to_cart', 'update_cart_item'].includes(e.name)) continue;
      if (e.error?.code !== 'ALLERGEN_CONFLICT' && e.error?.code !== 'DIET_CONFLICT') continue;
      const dishId = String((calls.get(e.id) as any)?.dish_id ?? '');
      let name = '';
      try { name = this.services.catalog.dish(dishId).name; } catch { /* unknown id */ }
      if (name && !explained(name)) notes.push(`Not added: ${e.error.message.replace(/\.?\s*Not added\.?$/, '')}.`);
    }
    const unsafe = await this.services.cart.unsafeItems(ctx.user);
    const unexplained = unsafe.filter((u) => !explained(u.name));
    if (unexplained.length) {
      const them = unexplained.length > 1 ? 'them' : 'it';
      // "Want me to remove it?" is answered by a plain yes next turn, unless another question is open.
      const offer = !ctx.state.newCartOffer && !ctx.state.pending;
      if (offer) ctx.state.removeOffer = unexplained.map((u) => u.dish_id);
      notes.push(
        `Not safe for this order: ${unexplained.map((u) => `${u.name} (${u.reasons.map((r) => r.replace(`${u.name} `, '')).join('; ')})`).join(', ')}. I won't place the order while ${unexplained.length > 1 ? 'they are' : 'it is'} in the cart. ` +
          (offer ? `Want me to remove ${them}? Reply **yes** to remove ${them}, or tell me what to swap ${them} for.` : `Say "remove ${baseDishName(unexplained[0]!.name)}" to take ${them} out, or tell me what to swap ${them} for.`),
      );
    }
    if (!notes.length) return;
    ctx.emit({ type: 'guardrail', rule: 'cart_safety', message: notes.join(' ') });
    const sep = ctx.said() && !ctx.said().endsWith('\n') ? '\n\n' : '';
    ctx.say(`${sep}⚠️ ${notes.join('\n⚠️ ')}`);
  }

  /**
   * "Fastest", "cheapest", "top rated", "arrives quickly": a comparison in the reply must hold for the
   * options it shows. Checked against the eta/price/rating fields of the dishes the model was given.
   */
  /**
   * "Unavailable" only when nothing matches even without the rules. If a rule hid the dishes and the
   * reply calls them unavailable without naming the rule, say which rule and where it comes from.
   */
  private guardUnavailable(ctx: AgentContext): void {
    const reply = ctx.said();
    if (!ctx.hidden?.length) return;
    if (!/\b(not available|unavailable|no .{0,50}available|available right now|couldn'?t find|could not find|don'?t have|none right now|no .{0,30}options?)\b/i.test(reply)) return;
    const fixes: string[] = [];
    for (const h of ctx.hidden) {
      const rules = h.blocked_by.filter((b) => !new RegExp(`\\b${b.value.replace('_', '.?')}|${b.value === 'veg' ? 'vegetarian' : '$^'}`, 'i').test(reply));
      if (!rules.length) continue;
      const why = rules.map((b) => {
        const what = b.rule === 'diet' ? `your ${b.value === 'veg' ? 'vegetarian' : b.value} diet` : `the no-${b.value.replace('_', ' ')} rule`;
        const src = b.source === 'profile' ? 'from your profile (you can change it in Profile)' : b.source === 'chat' ? 'added in this chat for this order' : 'in this search';
        return `${what}, ${src}, hides ${b.hidden_dishes} matching dish${b.hidden_dishes === 1 ? '' : 'es'}`;
      });
      fixes.push(`"${h.query}" isn't unavailable: ${why.join('; ')}`);
    }
    if (!fixes.length) return;
    ctx.emit({ type: 'guardrail', rule: 'hidden_not_unavailable', message: fixes.join(' | ') });
    ctx.say(`\n\n_(To be precise: ${fixes.join('. ')}.)_`);
  }

  private guardComparisons(ctx: AgentContext): void {
    const fixes = falseComparisons(ctx.said(), ctx.state.shown ?? []);
    if (!fixes.length) return;
    ctx.emit({ type: 'guardrail', rule: 'comparison_check', message: fixes.join('; ') });
    ctx.say(`\n\n_(Correction: ${fixes.join('; ')}.)_`);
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

    if (pending.group_id) return this.placeGroup(ctx, pending);

    const res = await tools.call('place_order', { confirmation_id: pending.confirmation_id, user_reconfirmed: pending.requires_reconfirmation });
    if (res.ok) {
      state.pending = null;
      state.lastOrderId = res.data.order_id;
      state.suggestions = [];
      ctx.emit({ type: 'order', order: res.data });
      ctx.emit({ type: 'cart', cart: await this.services.cart.view(ctx.user) });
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

  // ------------------------------------------------------------ group orders

  /** If the user is in an open group order, cart tools act on it for this turn. */
  private async enterGroupMode(ctx: AgentContext): Promise<void> {
    const g = await this.services.groups.current(ctx.user);
    ctx.tools.groupMode = g ? { group_id: g.group_id, is_host: g.you_are_host, restaurant_id: g.restaurant?.restaurant_id ?? null } : null;
    ctx.group = g
      ? { group_id: g.group_id, is_host: g.you_are_host, host_name: g.host.name, restaurant: g.restaurant?.name ?? null, members: g.members.length, total: g.total }
      : null;
  }

  private groupSummary(g: any): string {
    const lines = g.members.map((m: any) => {
      const items = m.items.length ? m.items.map((i: any) => `${i.quantity}× ${i.name}`).join(', ') : '_nothing yet_';
      return `- **${m.name}**${m.is_host ? ' (host)' : ''}${m.is_you ? ' (you)' : ''}: ${items}${m.subtotal ? ` · ${rupees(m.subtotal)}` : ''}`;
    });
    const head = `👥 Group order **${g.group_id}**${g.name ? ` (${g.name})` : ''}${g.restaurant ? ` from **${g.restaurant.name}**` : ''}: ${g.members.length} ${g.members.length === 1 ? 'person' : 'people'}, total **${rupees(g.total)}**${g.max_total ? ` of a ${rupees(g.max_total)} budget` : ''}.`;
    const warn = g.warnings.filter((w: string) => w.startsWith('Heads-up') || w.includes('no longer fits')).map((w: string) => `⚠️ ${w}`);
    return [head, ...lines, ...warn].join('\n');
  }

  private async groupCommand(ctx: AgentContext, cmd: GroupCommand): Promise<void> {
    const { tools } = ctx;
    const gm = tools.groupMode;
    const host = gm?.is_host ?? false;
    switch (cmd.kind) {
      case 'start': {
        const args: Record<string, unknown> = {};
        if (cmd.name) args.name = cmd.name;
        if (cmd.budget) args.max_total = cmd.budget;
        if (cmd.restaurant) {
          const r = this.services.catalog.findRestaurant(cmd.restaurant, ctx.user.city);
          if (!r) return ctx.say(`I couldn't find a restaurant called "${cmd.restaurant}" in ${ctx.user.city}. Say "start a group order" and the first dish someone adds will pick the restaurant, or give me the exact name.`);
          args.restaurant_id = r.id;
        }
        const res = await tools.call('create_group_order', args);
        // A solo preview from before must not be placed by a later "yes" once the group is on.
        if (res.ok && ctx.state.pending && !ctx.state.pending.group_id) ctx.state.pending = null;
        if (!res.ok) {
          if (res.error?.code === 'CONFLICT') return ctx.say(`You already have an open group order (**${res.error.details?.group_id}**). Say "show the group order", "place the group order" or "cancel the group order".`);
          return ctx.say(`I couldn't start a group order: ${res.error?.message}`);
        }
        const g = res.data;
        await this.enterGroupMode(ctx);
        return ctx.say(
          `🎉 Group order **${g.group_id}** started${g.restaurant ? ` from **${g.restaurant.name}**` : ''}${g.max_total ? ` with a ${rupees(g.max_total)} budget` : ''}. Delivery goes to your address.\n` +
            `Share the code: friends open Twiggy and say **join ${g.group_id}**, or type the code in the **Join** box in the Group order panel. Each person adds their own food, checked against **their own** diet and allergens.\n` +
            `Tell me what you'd like, and say **place the group order** when everyone's in.`,
        );
      }
      case 'join': {
        const res = await tools.call('join_group_order', { invite_code: cmd.code });
        if (res.ok && ctx.state.pending && !ctx.state.pending.group_id) ctx.state.pending = null;
        if (!res.ok) return ctx.say(res.error?.code === 'NOT_FOUND' ? `I couldn't find group order ${cmd.code}. Check the code with whoever shared it.` : `I couldn't join ${cmd.code}: ${res.error?.message}`);
        const g = res.data;
        await this.enterGroupMode(ctx);
        if (g.you_are_host) return ctx.say(`That's your own group order.\n${this.groupSummary(g)}`);
        return ctx.say(`You're in! ${g.host.name}'s group order **${g.group_id}**${g.restaurant ? ` from **${g.restaurant.name}**` : ''}. Tell me what you'd like: it's checked against your diet and allergens. ${g.host.name} places the order.\n\n${this.groupSummary(g)}`);
      }
      case 'show': {
        if (!gm) return ctx.say('You are not in an open group order. Say "start a group order" or "join GRP-XXXXXX".');
        const res = await tools.call('view_group_order', { group_id: gm.group_id });
        return ctx.say(res.ok ? this.groupSummary(res.data) : `I couldn't load the group order: ${res.error?.message}`);
      }
      case 'leave': {
        if (!gm) return ctx.say("You aren't in an open group order.");
        if (host) return ctx.say("You're the host, so you can't leave. Say **cancel the group order** to cancel it for everyone.");
        const res = await tools.call('leave_group_order', { group_id: gm.group_id });
        tools.groupMode = null;
        return ctx.say(res.ok ? `You left ${gm.group_id}, and your items were removed.` : `I couldn't leave: ${res.error?.message}`);
      }
      case 'cancel': {
        if (!gm) return ctx.say("You aren't in an open group order.");
        if (!host) return ctx.say(`Only the host can cancel the group order. You can say **leave the group** to drop out.`);
        const res = await tools.call('cancel_group_order', { group_id: gm.group_id });
        if (res.ok) {
          ctx.state.pending = null;
          tools.groupMode = null;
        }
        return ctx.say(res.ok ? `Cancelled group order ${gm.group_id}. Nothing was ordered.` : `I couldn't cancel it: ${res.error?.message}`);
      }
      case 'place': {
        if (!gm) return ctx.say('You are not in an open group order.');
        const res = await tools.call('preview_group_order', { group_id: gm.group_id });
        if (!res.ok) {
          if (res.error?.code === 'FORBIDDEN') return ctx.say(`Only the host (${ctx.group?.host_name ?? 'the host'}) can place the group order. Your items are in; they'll review and confirm it.`);
          if (res.error?.code === 'CART_EMPTY') return ctx.say('Nobody has added anything yet. Tell me what you would like.');
          return ctx.say(`I can't place it yet: ${res.error?.message}`);
        }
        return this.captureGroupPreview(ctx, res.data);
      }
    }
  }

  private async captureGroupPreview(ctx: AgentContext, preview: any): Promise<void> {
    const highValue = preview.total > config.highValueThreshold;
    ctx.state.pending = {
      confirmation_id: preview.confirmation_id,
      total: preview.total,
      requires_reconfirmation: !!preview.requires_reconfirmation,
      high_value: highValue,
      first_yes: false,
      expires_at: preview.expires_at,
      group_id: preview.group_id,
    };
    ctx.emit({ type: 'preview', preview: { ...preview, high_value: highValue, high_value_threshold: config.highValueThreshold } });
    const lines = preview.members.map((m: any) => `- **${m.name}**${m.is_you ? ' (you)' : ''}: ${m.items.map((i: any) => `${i.quantity}× ${i.name}`).join(', ')} · ${rupees(m.subtotal)}`);
    const warn = [
      ...preview.warnings.filter((w: string) => w.startsWith('Heads-up')).map((w: string) => `⚠️ ${w}`),
      ...(highValue ? [`⚠️ This order is **${rupees(preview.total)}**, above ${rupees(config.highValueThreshold)}. I'll ask you to confirm twice.`] : []),
      ...(!highValue && preview.requires_reconfirmation ? [`⚠️ ${preview.reconfirmation_reasons.join(' ')} I'll ask you to confirm twice.`] : []),
    ];
    const sep = ctx.said() ? '\n\n' : '';
    ctx.say(`${sep}🧾 Group order preview from **${preview.restaurant.name}**:\n${lines.join('\n')}\n${warn.length ? warn.join('\n') + '\n' : ''}Total **${rupees(preview.total)}**, ~${preview.eta_minutes} min to ${preview.delivery_address}. Reply **yes** to place it for everyone, or tell me what to change.`);
  }

  private async placeGroup(ctx: AgentContext, pending: NonNullable<ThreadState['pending']>): Promise<boolean> {
    const { tools, state } = ctx;
    const res = await tools.call('place_group_order', { group_id: pending.group_id, confirmation_id: pending.confirmation_id, user_reconfirmed: pending.requires_reconfirmation });
    if (res.ok) {
      state.pending = null;
      state.lastOrderId = res.data.order_id;
      tools.groupMode = null;
      ctx.emit({ type: 'order', order: res.data });
      ctx.say(`✅ Group order placed! **${res.data.order_id}** from ${res.data.restaurant.name}: ${rupees(res.data.total)} for ${res.data.group?.split.length ?? 0} people, arriving in about ${res.data.eta_minutes} min. Everyone in the group gets live updates.\n${(res.data.group?.split ?? []).map((s: any) => `- ${s.name}: ${rupees(s.subtotal)}`).join('\n')}`);
      return true;
    }
    const code = res.error?.code;
    state.pending = null;
    if (code === 'CART_CHANGED' || code === 'CONFIRMATION_EXPIRED') {
      const pv = await tools.call('preview_group_order', { group_id: pending.group_id });
      if (pv.ok) {
        ctx.say(code === 'CART_CHANGED' ? 'Someone changed the group order after the preview, so nothing was placed. Here is the updated one:' : 'The previous preview expired, so nothing was placed. Here is a fresh one:');
        await this.captureGroupPreview(ctx, pv.data);
        return true;
      }
    }
    ctx.say(`I couldn't place the group order: ${res.error?.message ?? 'unknown error'}`);
    return true;
  }

  /** After a planner turn in group mode: report the user's share and what happens next. */
  private async afterGroupTurn(ctx: AgentContext, versionBefore: number | undefined): Promise<void> {
    const g = await this.services.groups.current(ctx.user);
    if (!g || g.version === versionBefore) return;
    const me = g.members.find((m) => m.is_you);
    ctx.state.pending = null; // a group change invalidates any earlier preview anyway
    const next = g.you_are_host ? 'Say **place the group order** when everyone has added their food.' : `${g.host.name} (the host) will place it.`;
    const sep = ctx.said() && !ctx.said().endsWith('\n') ? '\n\n' : '';
    ctx.say(`${sep}👥 Group order **${g.group_id}** updated: your share **${rupees(me?.subtotal ?? 0)}**, group total **${rupees(g.total)}** (${g.members.length} ${g.members.length === 1 ? 'person' : 'people'}). ${next}`);
  }

  /** Records the latest successful preview as pending and asks for an explicit yes. */
  private async capturePreview(ctx: AgentContext, direct?: any, extraWarning?: string | null): Promise<void> {
    let preview = direct;
    if (!preview) {
      // The latest confirmation row is authoritative (the server only honours the newest preview).
      const row = await this.services.db.get('SELECT id, total, requires_reconfirmation, expires_at, snapshot FROM confirmations WHERE user_id = ? ORDER BY created_at DESC, id LIMIT 1', ctx.user.id);
      if (!row) return;
      preview = { ...JSON.parse(row.snapshot), confirmation_id: row.id, total: row.total, requires_reconfirmation: !!row.requires_reconfirmation, expires_at: row.expires_at, delivery_address: ctx.user.address };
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
  private async guardMentions(ctx: AgentContext): Promise<void> {
    const reply = ctx.said();
    const rules = await this.services.cart.rules(ctx.user);
    const invented: string[] = [];
    const seen = new Set<string>();
    // Pair markers left to right (a short span like **9** must not shift the pairing).
    for (const m of reply.matchAll(/\*\*([^*\n]+?)\*\*(\s*:)?/g)) {
      if (m[2]) continue; // a label like **Price**: ₹187
      const name = m[1]!.trim();
      if (name.length < 3 || name.length > 60) continue;
      const key = name.toLowerCase();
      if (seen.has(key) || /[₹\d:]|^(yes|no|note|total|cart|preview|eta)$/i.test(name)) continue;
      seen.add(key);
      const hit = this.services.catalog.lookupMention(name, ctx.user, rules);
      const line = reply.split('\n').find((l) => l.includes(m[0])) ?? '';
      // "No **paneer biryani** here" is an honest answer, not an invented dish.
      const saysUnavailable = /\b(no|not|isn'?t|aren'?t|couldn'?t|can'?t|unavailable|don'?t)\b/i.test(line.slice(0, Math.max(0, line.indexOf(m[0]))) + ' ' + line.slice(line.indexOf(m[0]) + m[0].length, line.indexOf(m[0]) + m[0].length + 25));
      if (hit.kind === 'unknown' && !saysUnavailable) invented.push(name);
      // Unsafe dishes are handled earlier by guardSafety, which replaces the reply.
    }
    if (invented.length) {
      ctx.emit({ type: 'guardrail', rule: 'no_invented_dishes', message: `Reply mentioned dishes not on any ${ctx.user.city} menu: ${invented.join(', ')}` });
      ctx.say(`\n\n_(Correction: ${invented.join(', ')} ${invented.length > 1 ? "aren't" : "isn't"} on any Twiggy menu in ${ctx.user.city}. I can only order dishes that show up in search results.)_`);
    }
  }

  /** Starts a new chat: with an empty cart, rules said in the previous chat are cleared. Returns the cart to show. */
  async newChat(userId: string): Promise<{ reset: boolean; cart: Awaited<ReturnType<Services['cart']['view']>> }> {
    const user = await this.services.auth.getUser(userId);
    const empty = !(await this.services.cart.view(user)).items.length;
    const reset = empty && (await this.services.cart.resetChatConstraints(userId));
    return { reset, cart: await this.services.cart.view(user) };
  }

  /** Welcome card: usual order (G2) and time-of-day suggestions (bonus). */
  async welcome(userId: string) {
    const user = await this.services.auth.getUser(userId);
    // "Your usual?" only when it can be ordered as it is (same city, delivers here, fits the rules in force).
    const found = await this.services.orders.usual(user);
    const usual = found?.fits_now ? found : null;
    const h =new Date(Date.now() + 5.5 * 3600_000).getUTCHours();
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

/**
 * "Fastest", "cheapest", "top rated", "arrives quickly": returns the comparisons in a reply that are false
 * for the options it names, judged on the eta/price/rating fields of the dishes the model was shown.
 */
export function falseComparisons(reply: string, shown: NonNullable<ThreadState['shown']>): string[] {
  const lower = reply.toLowerCase();
  const key = (n: string) => baseDishName(n).toLowerCase();
  const byName = new Map<string, NonNullable<ThreadState['shown']>[number]>();
  for (const d of shown) {
    const k = key(d.name);
    if (!lower.includes(k)) continue;
    const prev = byName.get(k);
    // Same dish at several places: the one whose restaurant the reply names.
    if (!prev || (!lower.includes(prev.restaurant.toLowerCase()) && lower.includes(d.restaurant.toLowerCase()))) byName.set(k, d);
  }
  const options = [...byName.values()];
  if (options.length < 2) return [];
  const claims = [
    { re: /\b(fastest|quickest|soonest|quicker|faster|arrives? (?:the )?(?:quickest|fastest|first|soonest|quickly|fast|sooner|faster)|quick delivery|shortest (?:wait|eta|delivery))\b/, field: 'eta_minutes' as const, low: true, margin: 3, word: 'fastest', fmt: (v: number) => `~${v} min` },
    { re: /\b(cheapest|cheaper|lowest price|least expensive|most affordable)\b/, field: 'price' as const, low: true, margin: 1, word: 'cheapest', fmt: (v: number) => rupees(v) },
    { re: /\b(highest[- ]rated|top[- ]rated|best[- ]rated|best rating|higher rated|rated higher)\b/, field: 'rating' as const, low: false, margin: 0.1, word: 'highest rated', fmt: (v: number) => `★${v}` },
  ];
  const fixes: string[] = [];
  for (const sentence of lower.split(/(?<=[.!?;])\s+|\n+|,\s*(?:but|while|whereas)\s+/)) {
    for (const c of claims) {
      if (!c.re.test(sentence)) continue;
      // The claim is about the dish named first in the clause.
      const subject = options.filter((d) => sentence.includes(key(d.name))).sort((a, b) => sentence.indexOf(key(a.name)) - sentence.indexOf(key(b.name)))[0];
      const v = subject?.[c.field];
      if (!subject || typeof v !== 'number') continue;
      const better = options.filter((d) => typeof d[c.field] === 'number' && (c.low ? v - (d[c.field] as number) >= c.margin : (d[c.field] as number) - v >= c.margin));
      if (!better.length) continue;
      const best = better.sort((a, b) => (c.low ? (a[c.field] as number) - (b[c.field] as number) : (b[c.field] as number) - (a[c.field] as number)))[0]!;
      fixes.push(`${subject.name} isn't the ${c.word} of these: ${best.name} (${best.restaurant}) is ${c.fmt(best[c.field] as number)} vs ${c.fmt(v)}`);
    }
  }
  return [...new Set(fixes)];
}

/** A reply saying a dish can't be had: not available, not on the menu, or blocked by the profile / a rule. */
const CLAIMS_MISSING =
  /\b(not available|unavailable|isn'?t available|aren'?t available|no .{0,40}available|couldn'?t find|could not find|can'?t find|don'?t have|do not have|not on (?:the|any|their) menu|none right now|not offered|doesn'?t (?:have|offer|serve)|(?:not|isn'?t|aren'?t) (?:allowed|permitted)|(?:blocked|excluded|hidden|ruled out|filtered out|restricted)\b[^.\n]{0,40}\b(?:profile|vegetarian|veg|diet|rules?|preferences?|settings?))\b/i;

/** Words a dish query picks up that aren't part of a dish name. */
const DISH_FILLER = /\b(options?|dish(?:es)?|choices?|items?|something|some|any|please|preview|cart|menu|available)\b/g;

/** Words that show a reply is refusing or warning about a dish, not recommending it. */
/** A sentence that refuses a dish... */
const REFUSE_WORD =
  /\b(rules? (?:it |this |that |them )?out|ruled out|not (?:allowed|suitable|safe|permitted|compatible)|isn'?t (?:allowed|suitable|safe|permitted)|aren'?t (?:allowed|suitable|safe)|can'?t (?:add|have|order|eat)|cannot (?:add|have|order|eat)|won'?t (?:add|be able)|unable to add|unsafe|against your|conflicts? with|doesn'?t (?:fit|suit|allow)|does not (?:fit|suit|allow)|excluded|not (?:able|possible) to add)\b/i;
/** ...for a diet or allergy reason. */
const RULE_WORD = /\b(dairy|milk|paneer|ghee|butter|cream|gluten|wheat|peanuts?|nuts?|tree nuts?|eggs?|soy|shellfish|prawns?|fish|sesame|meat|chicken|mutton|non[- ]?veg\w*|onion|garlic|mushroom|vegetarian|vegan|jain|eggetarian|diet|allerg\w*|profile)\b/i;

/** Reasons a refusal gives that the code's check doesn't ("vegetarian" for a no-dairy chat rule, "profile" for a chat rule). */
function wrongReasons(sentence: string, violations: Array<{ type: string; allergen?: string; source?: string }>): string[] {
  const s = sentence.toLowerCase();
  const allergens = new Set(violations.filter((v) => v.type === 'allergen').map((v) => v.allergen));
  const out: string[] = [];
  const said: Array<[RegExp, string]> = [
    [/\b(dairy|milk|paneer|ghee|butter|cream)\b/, 'dairy'],
    [/\bgluten|wheat\b/, 'gluten'],
    [/\bpeanuts?\b/, 'peanut'],
    [/\btree nuts?\b/, 'tree_nut'],
    [/\beggs?\b/, 'egg'],
    [/\bsoy\b/, 'soy'],
    [/\b(shellfish|prawns?)\b/, 'shellfish'],
    [/\bsesame\b/, 'sesame'],
  ];
  for (const [re, a] of said) if (re.test(s) && /\b(contains?|has|made with|includes?|allerg\w*|no-)\b/.test(s) && !allergens.has(a) && !(a === 'egg' && violations.some((v) => v.type === 'diet'))) out.push(a.replace('_', ' '));
  if (/\b(vegetarian|vegan|jain|eggetarian|diet)\b/.test(s) && !violations.some((v) => v.type === 'diet')) out.push('diet');
  if (/\bprofile\b/.test(s) && !violations.some((v) => v.source === 'profile')) out.push('profile');
  return out;
}

const REFUSING = /\b(not (suitable|safe|allowed|added)|unsafe|contains?|can'?t|cannot|couldn'?t|won'?t|conflicts?|allergic|allergy|isn'?t|avoid|excluded|blocked|hidden|removed?|replaced|swapped|instead of|restriction|rules? out|ruled out)\b/i;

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

function cartSummary(cart: { items: Array<{ quantity: number; name: string; dish_id: string; spice_level: number; allergens: string[]; veg_type: string; allowed_for_you: boolean }>; restaurant: { name: string; restaurant_id: string } | null; total: number }): string {
  if (!cart.items.length || !cart.restaurant) return 'empty';
  const item = (i: (typeof cart.items)[number]) =>
    `${i.quantity}x ${i.name} [${i.dish_id}, ${i.veg_type}, spice ${i.spice_level}, allergens: ${i.allergens.join('/') || 'none'}${i.allowed_for_you ? '' : ', NOT ALLOWED under the current rules'}]`;
  return `${cart.restaurant.name} (${cart.restaurant.restaurant_id}): ${cart.items.map(item).join(', ')}; total ${rupees(cart.total)}`;
}
