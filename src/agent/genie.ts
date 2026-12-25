import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { config, llmConfig } from '../config.js';
import { nowIso } from '../db/db.js';
import { baseDishName } from '../domain/categories.js';
import { normalizeAllergenList } from '../domain/guardrails.js';
import { rupees } from '../domain/text.js';
import type { User } from '../domain/types.js';
import { createMcpServer } from '../mcp/server.js';
import { newId } from '../services/auth.js';
import type { Services } from '../services/index.js';
import { LlmAgent } from './llmAgent.js';
import { checkDish } from '../domain/guardrails.js';
import { findSafetyProblems, safetyAnswer, type DishVerdictView } from './safety.js';
import { isAffirmative, isNegative, parseCommand, parseExplicitEdit, parseGroupCommand, parseRequest, parseRuleRemoval, previewIntent, type GroupCommand, type RuleRemoval } from './parse.js';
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

  async turn(userId: string, message: string, opts: { threadId?: string; onEvent?: (e: GenieEvent) => void } = {}): Promise<TurnResult> {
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
    const ctx: AgentContext = { user, tools, state, emit, say, said: () => reply, replaceReply, cartSummary: cartSummary(await this.services.cart.view(user)) };
    await this.enterGroupMode(ctx);
    const turnUsage: Usage = { input_tokens: 0, output_tokens: 0, cost_usd: 0, llm_calls: 0 };
    const text = message.trim().slice(0, 2000);

    try {
      const groupCmd = state.pending ? null : parseGroupCommand(text, !!tools.groupMode);
      if (!groupCmd) await this.applyStatedConstraints(ctx, text);
      const cartAtStart = await this.services.cart.view(user);
      ctx.cartSummary = cartSummary(cartAtStart);
      ctx.cartRestaurantId = tools.groupMode ? null : (cartAtStart.restaurant?.restaurant_id ?? null);
      ctx.verdicts = Object.fromEntries((await this.verdicts(ctx)).map((v) => [v.dish_id, v]));
      ctx.rulesSummary = (await this.rulesSummary(user)) + (ctx.said() ? ` NOTE: the app already told the user: "${ctx.said().trim()}" Do not repeat that; go straight to the rest of the request.` : '');
      const versionBefore = (await this.services.cart.view(user)).version;
      const groupVersionBefore = tools.groupMode ? (await this.services.groups.current(user))?.version : undefined;
      const gated = (await this.confirmationGate(ctx, text)) || (groupCmd ? (await this.groupCommand(ctx, groupCmd), true) : false);
      if (!gated && tools.groupMode) {
        const u = await agent.run(ctx, text);
        if (u) {
          turnUsage.input_tokens += u.input_tokens ?? 0;
          turnUsage.output_tokens += u.output_tokens ?? 0;
          turnUsage.cost_usd += u.cost_usd ?? 0;
          turnUsage.llm_calls += u.llm_calls ?? 0;
        }
        await this.afterGroupTurn(ctx, groupVersionBefore);
        this.guardClaims(ctx, events);
        if (agent.name === 'llm') await this.guardMentions(ctx);
      } else if (!gated) {
        // "replace X with Y (and add Z)" names the dishes: done in code, on the cart's menu.
        // "Which of those are okay for him?" (rules planner): answered in code from the stored allergen data.
        const edited = (agent.name === 'llm' && (await this.explicitEdit(ctx, text))) || (agent.name === 'rules' && (await this.answerSafetyQuestion(ctx, text)));
        const u = edited ? null : await agent.run(ctx, text);
        // A reply that calls an unsafe dish safe, or suggests one, is replaced (not just followed by a warning).
        const safetyReplaced = agent.name === 'llm' && !edited && (await this.guardSafety(ctx));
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
        const wantsPreview = cartNow.items.length > 0 && !intent.holdBack && (intent.checkout || ((cartChanged || agentPreviewed) && !intent.cartOnly));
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
        } else if (cartChanged || agentPreviewed) {
          state.pending = null; // the cart (or a newer confirmation) replaced any earlier preview
          if (cartNow.items.length && cartChanged && (intent.holdBack || intent.cartOnly)) {
            emit({ type: 'guardrail', rule: 'no_unrequested_preview', message: 'The user asked to add without ordering, so no preview was made.' });
            const sep = ctx.said() && !ctx.said().endsWith('\n') ? '\n\n' : '';
            say(`${sep}🛒 In your cart: ${cartNow.items.map((i) => `${i.quantity}× ${i.name}`).join(', ')}, **${rupees(cartNow.total)}**. Nothing is ordered; say "checkout" when you're ready.`);
          }
        }
        this.guardClaims(ctx, events);
        if (agent.name === 'llm' && !safetyReplaced) {
          this.guardUnavailable(ctx);
          this.guardComparisons(ctx);
          await this.guardMentions(ctx);
        }
        if (!tools.groupMode) emit({ type: 'cart', cart: await this.services.cart.view(await this.services.auth.getUser(userId)) });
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
    await this.saveThread(userId, threadId, state);

    const latency_ms = Math.round(performance.now() - t0);
    emit({ type: 'done', usage: turnUsage, tool_calls: tools.calls.length, latency_ms, agent: agent.name });
    return { thread_id: threadId, reply: reply.trim(), events, tool_calls: tools.calls.length, latency_ms, usage: turnUsage, agent: agent.name };
  }

  /**
   * Budget / allergen / diet stated in the message become server-enforced order constraints. This
   * runs on every message (commands and questions too: "is what's in my cart safe for her? she's
   * allergic to dairy"), so it does not depend on the model calling set_order_constraints.
   */
  private async applyStatedConstraints(ctx: AgentContext, text: string): Promise<void> {
    if (isAffirmative(text) || isNegative(text)) return;
    const removal = parseRuleRemoval(text);
    if (removal) return this.removeChatRules(ctx, removal);
    const p = parseRequest(text);
    const args: Record<string, unknown> = {};
    if (p.maxTotal && !parseCommand(text)) args.max_total = p.maxTotal; // "make it 300" style commands handle budgets themselves
    if (p.allergens.length) args.exclude_allergens = p.allergens;
    if (p.diet && p.diet !== ctx.user.diet) args.diet = p.diet;
    if (!Object.keys(args).length) return;
    const before = await this.services.cart.rules(ctx.user);
    // A new request with a new budget replaces the old budget (it is per order).
    const res = await ctx.tools.call('set_order_constraints', args);
    if (!res.ok) return;
    ctx.emit({ type: 'guardrail', rule: 'stated_constraints', message: `Enforcing for this order: ${[p.maxTotal && args.max_total ? `total ≤ ${rupees(p.maxTotal)}` : '', p.allergens.length ? `no ${p.allergens.join(', ')}` : '', args.diet ? `${args.diet} only` : ''].filter(Boolean).join(' · ')}` });
    const after = await this.services.cart.rules(ctx.user);
    const added = after.allergens.filter((a) => !before.allergens.includes(a));
    if (!added.length && after.diet === before.diet) return;
    // A preview shown before this rule existed must not be confirmable.
    if (ctx.state.pending && !ctx.state.pending.group_id) {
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
      notes.push(`Not safe for this order: ${unexplained.map((u) => `${u.name} (${u.reasons.map((r) => r.replace(`${u.name} `, '')).join('; ')})`).join(', ')}. I won't place the order while ${unexplained.length > 1 ? 'they are' : 'it is'} in the cart: say "remove it" or tell me what to swap it for.`);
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
        if (!res.ok) {
          if (res.error?.code === 'CONFLICT') return ctx.say(`You already have an open group order (**${res.error.details?.group_id}**). Say "show the group order", "place the group order" or "cancel the group order".`);
          return ctx.say(`I couldn't start a group order: ${res.error?.message}`);
        }
        const g = res.data;
        await this.enterGroupMode(ctx);
        return ctx.say(
          `🎉 Group order **${g.group_id}** started${g.restaurant ? ` from **${g.restaurant.name}**` : ''}${g.max_total ? ` with a ${rupees(g.max_total)} budget` : ''}. Delivery goes to your address.\n` +
            `Share the code: friends open Twiggy and say **join ${g.group_id}** (or use *Join a group* in the cart panel). Each person adds their own food, checked against **their own** diet and allergens.\n` +
            `Tell me what you'd like, and say **place the group order** when everyone's in.`,
        );
      }
      case 'join': {
        const res = await tools.call('join_group_order', { invite_code: cmd.code });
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
    const usual = await this.services.orders.usual(user);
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

/** Words that show a reply is refusing or warning about a dish, not recommending it. */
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
