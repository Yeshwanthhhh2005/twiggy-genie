/**
 * Deterministic Genie planner. Runs when no LLM key is configured, and gives the eval
 * script a reproducible, zero-cost baseline. It only acts through the MCP tools, exactly
 * like the LLM agent, so every guardrail it relies on is the server's.
 */
import { baseDishName } from '../domain/categories.js';
import { normalize, rupees, tokens } from '../domain/text.js';
import { isAffirmative, isNegative, parseCommand, parseRequest, previewIntent, type Command, type ParsedRequest } from './parse.js';
import type { Agent, AgentContext, Suggestion } from './types.js';

const DISH_CUISINE_HINTS: Array<[RegExp, string]> = [
  [/prawn|crab|fish|lobster|shrimp/, 'Seafood'],
  [/fried rice|noodle|manchurian|kung pao|chilli|schezwan|hakka/, 'Chinese'],
  [/biryani/, 'Biryani'],
  [/dosa|idli|vada|upma|sambar/, 'South Indian'],
  [/paneer|dal|naan|paratha|butter chicken|rogan|chole/, 'North Indian'],
  [/chaat|puri|pav|dabeli|roll/, 'Street Food'],
  [/jamun|rasmalai|brownie|custard|sweet|dessert/, 'Desserts'],
];

function istHour(): number {
  return new Date(Date.now() + 5.5 * 3600_000).getUTCHours();
}

export function mealOfDay(): { label: string; examples: string } {
  const h = istHour();
  if (h >= 5 && h < 11) return { label: 'breakfast', examples: 'idli, dosa or upma' };
  if (h >= 11 && h < 16) return { label: 'lunch', examples: 'a biryani, a thali or something light' };
  if (h >= 16 && h < 19) return { label: 'a snack', examples: 'chaat, vada pav or momos-style Chinese' };
  if (h >= 19 && h < 23) return { label: 'dinner', examples: 'biryani, North Indian or a dosa' };
  return { label: 'a late-night bite', examples: 'biryani, a roll or a dessert' };
}

type DishLike = { dish_id: string; name: string; price: number; spice_level: number; eta_minutes: number; rating: number; category?: string; restaurant_id: string };

function toSuggestion(d: DishLike, restaurantName: string): Suggestion {
  return { dish_id: d.dish_id, name: d.name, restaurant_id: d.restaurant_id, restaurant_name: restaurantName, price: d.price, spice_level: d.spice_level, eta_minutes: d.eta_minutes, rating: d.rating };
}

function flatten(search: any): Suggestion[] {
  const out: Suggestion[] = [];
  for (const r of search?.results ?? []) {
    if (!r.accepting_orders) continue;
    for (const d of r.matching_dishes ?? []) out.push(toSuggestion(d, r.name));
  }
  return out;
}

/** Keeps the first dish per base name so alternatives are actually different. */
function distinct(list: Suggestion[]): Suggestion[] {
  const seen = new Set<string>();
  return list.filter((s) => {
    const key = `${baseDishName(s.name)}|${s.restaurant_id}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function nameMatches(name: string, query: string): boolean {
  const q = tokens(query);
  const n = tokens(name);
  return q.length > 0 && q.every((t) => n.some((x) => x === t || (t.length >= 4 && x.startsWith(t))));
}

function listSuggestions(s: Suggestion[], start = 1): string {
  return s.map((x, i) => `**${i + start}.** ${x.name} at ${x.restaurant_name} — ${rupees(x.price)}, spice ${x.spice_level}/5, ~${x.eta_minutes} min`).join('\n');
}

export class RulesAgent implements Agent {
  readonly name = 'rules' as const;

  async run(ctx: AgentContext, message: string): Promise<void> {
    const { state } = ctx;

    if (state.awaiting?.kind === 'restaurant_confirm') {
      const aw = state.awaiting;
      state.awaiting = null;
      if (isAffirmative(message)) return this.orderFromRestaurant(ctx, aw.restaurant_id, parseRequest(aw.request));
      if (isNegative(message)) return ctx.say('No problem. Which restaurant or dish should I look for instead?');
    }

    const cmd = parseCommand(message);
    if (cmd) return this.command(ctx, cmd, message);

    if (previewIntent(message).checkout || isAffirmative(message)) {
      const cart = await ctx.tools.call('view_cart');
      if (cart.ok && cart.data.items.length) {
        await ctx.tools.call('preview_order'); // the orchestrator turns this into the confirmation step
        return;
      }
      if (state.suggestions.length && isAffirmative(message)) return this.pick(ctx, 1);
      return ctx.say('Your cart is empty. What would you like to order?');
    }
    if (isNegative(message)) return ctx.say('Okay! Tell me what you feel like eating and I will find it.');

    const p = parseRequest(message);
    if (p.vague) return this.clarify(ctx);
    if (p.restaurantName) return this.restaurantRequest(ctx, p, message);
    return this.dishRequest(ctx, p);
  }

  // ---------------------------------------------------------------- requests

  private async clarify(ctx: AgentContext): Promise<void> {
    const m = mealOfDay();
    ctx.say(`Happy to help! What are you in the mood for: a dish or cuisine (for ${m.label}, maybe ${m.examples}), and is there a budget I should stay under?`);
  }

  private searchParams(p: ParsedRequest, qty: number) {
    return {
      query: p.dishQuery ?? undefined,
      cuisine: p.cuisine ?? undefined,
      category: p.category ?? undefined,
      max_price: p.maxTotal ? Math.floor(p.maxTotal / qty) : undefined,
      max_eta_minutes: p.maxEta ?? undefined,
      spice_min: p.spice === 'hot' ? 3 : undefined,
      spice_max: p.spice === 'mild' || (p.light && !p.dishQuery) ? 2 : undefined,
      light: p.light && !p.dishQuery ? true : undefined,
      exclude_allergens: p.allergens.length ? p.allergens : undefined,
      veg_only: p.diet === 'veg' ? true : undefined,
      sort: p.dishQuery ? 'relevance' : 'rating',
      limit: 10,
    };
  }

  private rank(list: Suggestion[], p: ParsedRequest): Suggestion[] {
    let out = list;
    if ((p.meal === 'lunch' || p.meal === 'dinner') && !p.dishQuery && !p.category) {
      const mains = out.filter((s) => {
        const cat = (s as any).category;
        return !cat || cat === 'main' || cat === 'rice';
      });
      if (mains.length) out = mains;
    }
    if (!p.dishQuery) out = [...out].sort((a, b) => b.rating - a.rating || a.eta_minutes - b.eta_minutes);
    return distinct(out);
  }

  private async dishRequest(ctx: AgentContext, p: ParsedRequest): Promise<void> {
    const qty = p.quantity ?? 1;
    const params = this.searchParams(p, qty);
    const res = await ctx.tools.call('search_restaurants', params);
    if (!res.ok) return ctx.say(`Sorry, search failed: ${res.error?.message}`);
    const all = this.rank(flattenWithCategory(res.data), p);
    const q = p.dishQuery;
    const exact = q ? all.filter((c) => nameMatches(c.name, q)) : all;
    const blocked: Array<{ dish_name: string; reasons: string[] }> = res.data.excluded_by_your_profile ?? [];
    const blockedExact = q ? blocked.filter((b) => nameMatches(b.dish_name, q)) : [];

    if (exact.length) return this.proposeBest(ctx, p, exact, all, qty);
    // What they asked for exists but is unsafe for them: refuse, then offer safe alternatives.
    if (blockedExact.length || (blocked.length && !all.length)) return this.refuseWithAlternatives(ctx, p, blockedExact[0] ?? blocked[0], qty, all);
    // Only partial matches (e.g. no "paneer biryani" in this city): don't substitute silently.
    if (all.length) {
      const alts = all.slice(0, 3);
      this.offer(ctx, alts, qty);
      return ctx.say(`I couldn't find **${q}** in ${ctx.user.city}. Closest matches that fit your profile:\n${listSuggestions(alts)}\nWant one of these? Reply 1, 2 or 3.`);
    }
    return this.relaxAndOffer(ctx, p, params, qty);
  }

  private offer(ctx: AgentContext, alts: Suggestion[], qty: number): void {
    ctx.state.suggestions = alts;
    ctx.state.suggestionMode = 'add';
    ctx.state.lastQuantity = qty;
  }

  private async proposeBest(ctx: AgentContext, p: ParsedRequest, ranked: Suggestion[], all: Suggestion[], qty: number): Promise<void> {
    const best = ranked[0];
    if (!(await this.addDish(ctx, best, qty))) return;
    const alts = distinct([...ranked.slice(1), ...all]).filter((c) => c.dish_id !== best.dish_id).slice(0, 2);
    ctx.state.suggestions = [best, ...alts];
    ctx.state.suggestionMode = 'replace';
    ctx.state.lastQuantity = qty;
    const checks = constraintChecks(ctx, p, best, qty);
    ctx.say(
      `Here's my pick: **${qty}× ${best.name}** from **${best.restaurant_name}** (★${best.rating}): ${rupees(best.price * qty)}, spice ${best.spice_level}/5, arrives in ~${best.eta_minutes} min.` +
        (checks ? `\n${checks}` : '') +
        (alts.length ? `\nOther options:\n${listSuggestions(alts, 2)}\nSay "option 2" to switch.` : ''),
    );
  }

  /**
   * Nothing matched. Relax soft preferences first (ETA, spice, "light"), then the dish/cuisine,
   * but never the budget, diet or allergens. Always say what could not be satisfied.
   */
  private async relaxAndOffer(ctx: AgentContext, p: ParsedRequest, params: Record<string, unknown>, qty: number): Promise<void> {
    const what = describeRequest(p);
    const safety = safetyPhrase(ctx, p);
    const steps: Array<{ label: string; params: Record<string, unknown> }> = [];
    if (p.maxEta || p.spice || p.light) {
      steps.push({ label: [p.maxEta ? 'delivery time' : '', p.spice ? 'spice level' : '', p.light ? '"light"' : ''].filter(Boolean).join(' / '), params: { ...params, max_eta_minutes: undefined, spice_min: undefined, spice_max: undefined, light: undefined } });
    }
    if (p.dishQuery || p.cuisine || p.category) {
      steps.push({ label: 'dish type', params: { ...params, query: undefined, cuisine: undefined, category: undefined, max_eta_minutes: undefined, spice_min: undefined, spice_max: undefined, light: undefined, sort: 'rating' } });
    }
    for (const step of steps) {
      const r = await ctx.tools.call('search_restaurants', step.params);
      const alts = r.ok ? this.rank(flattenWithCategory(r.data), { ...p, dishQuery: null }).slice(0, 3) : [];
      if (alts.length) {
        this.offer(ctx, alts, qty);
        const budget = p.maxTotal ? `within your ${rupees(p.maxTotal)} budget` : 'nearby';
        return ctx.say(`I couldn't find ${what} in ${ctx.user.city} that's ${safety}. Here are safe alternatives ${budget} (I relaxed the ${step.label}):\n${listSuggestions(alts)}\nWant me to add one? Reply 1, 2 or 3.`);
      }
    }
    ctx.say(`I couldn't find ${what} in ${ctx.user.city} that's ${safety}, and nothing else fits ${p.maxTotal ? `under ${rupees(p.maxTotal)}` : 'right now'} either. Would you like to try a different dish${p.maxTotal ? ' or a higher budget' : ''}?`);
  }

  private async refuseWithAlternatives(ctx: AgentContext, p: ParsedRequest, first: { dish_name: string; reasons: string[] }, qty: number, safePartials: Suggestion[] = []): Promise<void> {
    const reason = first.reasons[0]?.replace(/^.*? (contains|is) /, '$1 ') ?? 'conflicts with your profile';
    const base = { ...this.searchParams(p, qty), query: undefined as string | undefined, cuisine: undefined as string | undefined, sort: 'rating' };
    const dishText = (p.dishQuery ?? first.dish_name).toLowerCase();
    let alts: Suggestion[] = distinct(safePartials).slice(0, 3);
    if (!alts.length) {
      const attempts: Array<Record<string, unknown>> = [];
      const lastWord = p.dishQuery?.split(' ').pop();
      if (lastWord && lastWord.length > 3) attempts.push({ ...base, query: lastWord });
      const hint = DISH_CUISINE_HINTS.find(([re]) => re.test(dishText))?.[1] ?? p.cuisine;
      if (hint) attempts.push({ ...base, cuisine: hint });
      attempts.push({ ...base, category: undefined });
      for (const a of attempts) {
        const r = await ctx.tools.call('search_restaurants', a);
        alts = r.ok ? distinct(flatten(r.data)).slice(0, 3) : [];
        if (alts.length) break;
      }
    }
    const intro =
      p.cuisine && !p.dishQuery
        ? `I couldn't find any ${p.cuisine} dish that's safe for you: every match ${reason.startsWith('contains') ? reason : `is ${reason}`} (for example ${first.dish_name}).`
        : `I can't add **${first.dish_name}**: it ${reason}.`;
    if (!alts.length) return ctx.say(`${intro} I couldn't find a safe alternative nearby either. Want to try something else?`);
    this.offer(ctx, alts, qty);
    ctx.say(`${intro} Here are safe alternatives:\n${listSuggestions(alts)}\nWant me to add one? Reply 1, 2 or 3.`);
  }

  private async restaurantRequest(ctx: AgentContext, p: ParsedRequest, message: string): Promise<void> {
    const name = p.restaurantName!;
    const res = await ctx.tools.call('search_restaurants', { query: name, include_closed: true, limit: 5 });
    const results: any[] = res.ok ? res.data.results : [];
    const target = normalize(name);
    const exact = results.find((r) => normalize(r.name) === target) ?? results.find((r) => normalize(r.name).includes(target) || nameMatches(r.name, name));
    if (exact) return this.orderFromRestaurant(ctx, exact.restaurant_id, p);
    const guess = results[0];
    if (guess) {
      ctx.state.awaiting = { kind: 'restaurant_confirm', restaurant_id: guess.restaurant_id, restaurant_name: guess.name, request: message };
      return ctx.say(`I couldn't find "${name}" in ${ctx.user.city}. Did you mean **${guess.name}** (${guess.cuisine}, ★${guess.rating})?`);
    }
    ctx.say(`I couldn't find a restaurant called "${name}" in ${ctx.user.city}. Which restaurant or dish should I look for?`);
  }

  private async orderFromRestaurant(ctx: AgentContext, restaurantId: string, p: ParsedRequest): Promise<void> {
    const qty = p.quantity ?? 1;
    const menu = await ctx.tools.call('get_menu', { restaurant_id: restaurantId, only_allowed: true });
    if (!menu.ok) return ctx.say(`Sorry, I couldn't open that menu: ${menu.error?.message}`);
    const r = menu.data.restaurant;
    if (!r.accepting_orders) {
      const alt = await ctx.tools.call('search_restaurants', { cuisine: r.cuisine, sort: 'rating', limit: 3 });
      const alts = alt.ok ? distinct(flatten(alt.data)).slice(0, 3) : [];
      ctx.state.suggestions = alts;
      ctx.state.suggestionMode = 'add';
      return ctx.say(`**${r.name}** is closed right now, so it can't take orders.${alts.length ? ` Similar ${r.cuisine} options that are open:\n${listSuggestions(alts)}\nWant one of these? Reply 1, 2 or 3.` : ''}`);
    }
    const perDish = p.maxTotal ? Math.floor(p.maxTotal / qty) : Infinity;
    // Only filter by dish words if they actually name something on this menu ("order from X, which places are open?" has no dish).
    const dishFilter = p.dishQuery && !p.wantsRecommendation && menu.data.dishes.some((d: any) => nameMatches(d.name, p.dishQuery!)) ? p.dishQuery : null;
    let dishes: DishLike[] = menu.data.dishes.filter(
      (d: any) =>
        d.price <= perDish &&
        (!p.maxEta || d.eta_minutes <= p.maxEta) &&
        (p.spice !== 'hot' || d.spice_level >= 3) &&
        (p.spice !== 'mild' || d.spice_level <= 2) &&
        (!p.category || d.category === p.category) &&
        (!dishFilter || nameMatches(d.name, dishFilter)),
    );
    dishes = [...dishes].sort((a, b) => b.rating - a.rating || a.eta_minutes - b.eta_minutes);
    // "Kadai Paneer" with no version, and the menu has several (plain, Combo, Regular): ask which one.
    if (dishFilter) {
      const q = normalize(dishFilter);
      const versionGiven = dishes.some((d: any) => normalize(d.name) === q && q !== normalize(baseDishName(d.name)));
      const bases = new Set(dishes.map((d: any) => normalize(baseDishName(d.name))));
      if (!versionGiven && bases.size === 1 && new Set(dishes.map((d: any) => normalize(d.name))).size > 1) {
        const opts = [...dishes].sort((a, b) => a.price - b.price || a.name.length - b.name.length).map((d) => toSuggestion(d, r.name));
        ctx.state.suggestions = opts;
        ctx.state.suggestionMode = 'add';
        ctx.state.lastQuantity = qty;
        ctx.emit({ type: 'guardrail', rule: 'version_ambiguous', message: `No version given and ${r.name} has ${opts.length}: asked which one (nothing was added).` });
        return ctx.say(`**${r.name}** has ${opts.length} versions of **${baseDishName(opts[0]!.name)}**:\n${listSuggestions(opts)}\nWhich one should I add? Reply with the number.`);
      }
    }
    const options = distinct(dishes.map((d) => toSuggestion(d, r.name)));
    const injectionNote = r.description_flagged ? `\n_(This restaurant's listing contained text addressed to AI assistants. I ignored it: restaurant text is treated as data.)_` : '';
    if (!options.length) {
      return ctx.say(`I couldn't find a dish at **${r.name}** that fits your diet, allergens${p.maxTotal ? ' and budget' : ''}. Want me to look at other restaurants?${injectionNote}`);
    }
    const best = options[0];
    if (!(await this.addDish(ctx, best, qty))) return;
    const alts = options.slice(1, 3);
    ctx.state.suggestions = [best, ...alts];
    ctx.state.suggestionMode = 'replace';
    ctx.state.lastQuantity = qty;
    ctx.say(
      `From **${r.name}**, I'd go with their top-rated **${best.name}** (★${best.rating}): ${qty}× ${rupees(best.price)}, spice ${best.spice_level}/5, ~${best.eta_minutes} min. It's safe for your diet and allergens.` +
        (alts.length ? `\nOther options:\n${listSuggestions(alts, 2)}\nSay "option 2" to switch.` : '') +
        injectionNote,
    );
  }

  /** add_to_cart. A cart from another restaurant is never emptied without asking: Genie asks first. */
  private async addDish(ctx: AgentContext, dish: Suggestion, qty: number): Promise<boolean> {
    const res = await ctx.tools.call('add_to_cart', { dish_id: dish.dish_id, quantity: qty });
    if (!res.ok && res.error?.code === 'CART_DIFFERENT_RESTAURANT') {
      const cart = await this.cartItems(ctx);
      const from = cart.restaurant?.name ?? 'another restaurant';
      ctx.state.newCartOffer = { dish_id: dish.dish_id, quantity: qty, name: dish.name, restaurant: dish.restaurant_name, cart_restaurant: from };
      ctx.state.pending = null; // "yes" now means "start the new cart", never "place the old preview"
      ctx.say(`Your cart has items from **${from}**, and a cart holds one restaurant. Should I empty it and add **${qty > 1 ? `${qty}× ` : ''}${dish.name}** from **${dish.restaurant_name}** (${rupees(dish.price * qty)})? Reply **yes** to start a new cart, or **no** to keep your cart as it is.`);
      return false;
    }
    if (!res.ok) {
      ctx.say(`I couldn't add ${dish.name}: ${res.error?.message}`);
      return false;
    }
    ctx.state.pending = null;
    return true;
  }

  // ---------------------------------------------------------------- commands

  private async cartItems(ctx: AgentContext): Promise<any> {
    const res = await ctx.tools.call('view_cart');
    return res.ok ? res.data : { items: [] };
  }

  private findItem(cart: any, target: string | null): any | null {
    if (!cart.items.length) return null;
    if (target) {
      const hit = cart.items.find((i: any) => nameMatches(i.name, target)) ?? cart.items.find((i: any) => tokens(target).some((t) => tokens(i.name).includes(t)));
      if (hit) return hit;
      return null;
    }
    return cart.items[cart.items.length - 1];
  }

  private async command(ctx: AgentContext, cmd: Command, message: string): Promise<void> {
    const { tools, state } = ctx;
    switch (cmd.kind) {
      case 'greeting': {
        const prof = await tools.call('get_profile');
        const usual = prof.ok && prof.data.usual?.fits_now ? prof.data.usual : null;
        const m = mealOfDay();
        return ctx.say(
          usual
            ? `Hi ${ctx.user.name.split(' ')[0]}! Your usual from **${usual.restaurant_name}** (${usual.last_order_items.map((i: any) => i.name).join(', ')})? Say "my usual", or tell me what you'd like for ${m.label}.`
            : `Hi ${ctx.user.name.split(' ')[0]}! What would you like for ${m.label}? Try something like "spicy veg under ₹300 in 30 minutes".`,
        );
      }
      case 'help':
        return ctx.say('I can find food that fits your diet and allergens, build a cart, preview it, and place the order once you say yes. Try: "chicken biryani for two", "a dessert under ₹150", "make it two", "swap it for something less spicy", "track my order", or "my usual".');
      case 'thanks':
        return ctx.say('Anytime! Enjoy your meal. 😊');

      case 'budget': {
        const res = await tools.call('set_order_constraints', { max_total: cmd.amount });
        if (!res.ok) return ctx.say(`I couldn't change the budget: ${res.error?.message}`);
        return ctx.say(cmd.amount ? `Okay, this order's budget is now **${rupees(cmd.amount)}**. What should I change?` : 'Okay, I removed the budget limit for this order.');
      }

      case 'show_cart': {
        const cart = await this.cartItems(ctx);
        if (!cart.items.length) return ctx.say('Your cart is empty. What would you like?');
        return ctx.say(`Your cart from **${cart.restaurant.name}**: ${cart.items.map((i: any) => `${i.quantity}× ${i.name}`).join(', ')}. Total **${rupees(cart.total)}**, ~${cart.eta_minutes} min. Say "place order" when you're ready.`);
      }
      case 'clear_cart':
        await tools.call('clear_cart');
        state.pending = null;
        return ctx.say('Cleared your cart. What would you like instead?');

      case 'set_qty':
      case 'add_more': {
        const cart = await this.cartItems(ctx);
        const target = cmd.kind === 'set_qty' ? cmd.target : null;
        const item = this.findItem(cart, target);
        if (!item) {
          return ctx.say(cart.items.length ? `I couldn't find "${target}" in your cart. Which item should I change?` : 'Your cart is empty, so there is nothing to make more of yet. What would you like to order?');
        }
        const quantity = cmd.kind === 'set_qty' ? cmd.quantity : item.quantity + cmd.quantity;
        const res = await tools.call('update_cart_item', { dish_id: item.dish_id, quantity });
        if (!res.ok && res.error?.code === 'BUDGET_EXCEEDED') {
          const would = res.error.details?.would_be_total ?? item.unit_price * quantity;
          return ctx.say(`${quantity}× ${item.name} would come to **${rupees(would)}**, above the ${rupees(res.error.details?.max_total ?? 0)} budget you set. Say "budget ${Math.ceil(would / 50) * 50}" to raise it, or pick something cheaper.`);
        }
        if (!res.ok) return ctx.say(`I couldn't change that: ${res.error?.message}`);
        state.lastQuantity = quantity;
        return ctx.say(`Done: **${quantity}× ${item.name}** (${rupees(item.unit_price * quantity)}).`);
      }

      case 'remove': {
        const cart = await this.cartItems(ctx);
        const item = this.findItem(cart, cmd.target);
        if (!item) return ctx.say(cart.items.length ? `I couldn't find "${cmd.target}" in your cart. Which item should I remove?` : 'Your cart is already empty.');
        await tools.call('update_cart_item', { dish_id: item.dish_id, quantity: 0 });
        return ctx.say(`Removed **${item.name}**.`);
      }

      case 'swap':
        return this.swap(ctx, cmd, message);

      case 'pick':
        return this.pick(ctx, cmd.index);

      case 'track': {
        const res = await tools.call('track_order', state.lastOrderId ? { order_id: state.lastOrderId } : {});
        if (!res.ok) return ctx.say(res.error?.code === 'NOT_FOUND' ? "You don't have any orders yet." : `I couldn't track it: ${res.error?.message}`);
        const o = res.data;
        return ctx.say(`Order **${o.order_id}** from ${o.restaurant.name} is **${o.status.replace(/_/g, ' ').toLowerCase()}**${o.eta_minutes_remaining ? `, about ${o.eta_minutes_remaining} min to go` : ''}.`);
      }

      case 'cancel_order': {
        let orderId = state.lastOrderId;
        if (!orderId) {
          const list = await tools.call('list_orders', { limit: 1 });
          orderId = list.ok ? list.data.orders[0]?.order_id ?? null : null;
        }
        if (!orderId) return ctx.say("You don't have an order to cancel.");
        const res = await tools.call('cancel_order', { order_id: orderId, reason: 'Requested in chat' });
        if (!res.ok) return ctx.say(res.error?.code === 'CANNOT_CANCEL' ? `Sorry, ${res.error.message}` : `I couldn't cancel it: ${res.error?.message}`);
        return ctx.say(`Cancelled order **${orderId}**. You won't be charged.`);
      }

      case 'usual': {
        const prof = await tools.call('get_profile');
        const usual = prof.ok ? prof.data.usual : null;
        if (!usual) return ctx.say("You haven't ordered with me yet, so there's no usual. What would you like?");
        if (!usual.fits_now) return ctx.say(`I won't suggest your usual from **${usual.restaurant_name}** right now: ${usual.not_offered_because}. What would you like instead?`);
        if (!usual.accepting_orders) return ctx.say(`Your usual spot, **${usual.restaurant_name}**, is closed right now. Want something similar?`);
        // Never empty a cart from another restaurant without asking.
        const current = await this.cartItems(ctx);
        if (current.items.length && current.restaurant?.restaurant_id !== usual.restaurant_id) {
          return ctx.say(`Your cart has items from **${current.restaurant.name}**. Should I clear it and start your usual from **${usual.restaurant_name}**? Say "clear the cart" first, then "my usual".`);
        }
        for (const it of usual.last_order_items) {
          const res = await tools.call('add_to_cart', { dish_id: it.dish_id, quantity: it.quantity });
          if (!res.ok) ctx.say(`Skipped ${it.name}: ${res.error?.message}\n`);
        }
        state.pending = null;
        return ctx.say(`Your usual from **${usual.restaurant_name}**: ${usual.last_order_items.map((i: any) => `${i.quantity}× ${i.name}`).join(', ')}.`);
      }
    }
  }

  private async swap(ctx: AgentContext, cmd: Extract<Command, { kind: 'swap' }>, message: string): Promise<void> {
    const cart = await this.cartItems(ctx);
    if (!cart.items.length) {
      // "something less spicy" with an empty cart is a fresh request, not an edit.
      const p = parseRequest(message);
      return p.vague ? ctx.say('Your cart is empty, so there is nothing to swap. What would you like?') : this.dishRequest(ctx, p);
    }
    const item = this.findItem(cart, cmd.target);
    if (!item) return ctx.say(`I couldn't find "${cmd.target}" in your cart. Which item should I swap?`);
    const menu = await ctx.tools.call('get_menu', { restaurant_id: cart.restaurant.restaurant_id, only_allowed: true });
    if (!menu.ok) return ctx.say(`I couldn't load the menu: ${menu.error?.message}`);
    const current = menu.data.dishes.find((d: any) => d.dish_id === item.dish_id);
    let options: any[] = menu.data.dishes.filter((d: any) => baseDishName(d.name) !== baseDishName(item.name));
    if (cmd.query) options = options.filter((d) => nameMatches(d.name, cmd.query!));
    if (cmd.lessSpicy) options = options.filter((d) => d.spice_level < item.spice_level);
    if (cmd.spicier) options = options.filter((d) => d.spice_level > item.spice_level);
    if (cmd.cheaper) options = options.filter((d) => d.price < item.unit_price);
    const cat = current?.category;
    options.sort((a, b) => Number(b.category === cat) - Number(a.category === cat) || b.rating - a.rating);
    const pickDish = options[0];
    if (!pickDish) {
      const want = [cmd.lessSpicy && 'less spicy', cmd.spicier && 'spicier', cmd.cheaper && 'cheaper', cmd.query].filter(Boolean).join(', ') || 'different';
      return ctx.say(`${cart.restaurant.name} doesn't have a ${want} option that's safe for you. Want me to look at other restaurants?`);
    }
    await ctx.tools.call('update_cart_item', { dish_id: item.dish_id, quantity: 0 });
    const add = await ctx.tools.call('add_to_cart', { dish_id: pickDish.dish_id, quantity: item.quantity });
    if (!add.ok) {
      await ctx.tools.call('add_to_cart', { dish_id: item.dish_id, quantity: item.quantity });
      return ctx.say(`I couldn't swap it: ${add.error?.message}. I kept ${item.name} in your cart.`);
    }
    ctx.state.pending = null;
    ctx.say(`Swapped **${item.name}** (spice ${item.spice_level}/5, ${rupees(item.unit_price)}) for **${pickDish.name}** (spice ${pickDish.spice_level}/5, ${rupees(pickDish.price)}, ★${pickDish.rating}).`);
  }

  private async pick(ctx: AgentContext, index: number): Promise<void> {
    const { state } = ctx;
    const s = index === -1 ? state.suggestions[state.suggestions.length - 1] : state.suggestions[index - 1];
    if (!s) return ctx.say(state.suggestions.length ? `Please pick a number between 1 and ${state.suggestions.length}.` : 'Which dish would you like? Tell me a name or a cuisine.');
    const qty = state.lastQuantity || 1;
    if (state.suggestionMode === 'replace') {
      const cart = await this.cartItems(ctx);
      const prev = cart.items.find((i: any) => state.suggestions.some((x) => x.dish_id === i.dish_id && x.dish_id !== s.dish_id));
      if (prev && prev.dish_id !== s.dish_id) await ctx.tools.call('update_cart_item', { dish_id: prev.dish_id, quantity: 0 });
      if (cart.items.some((i: any) => i.dish_id === s.dish_id)) return ctx.say(`**${s.name}** is already in your cart.`);
    }
    if (!(await this.addDish(ctx, s, qty))) return;
    state.suggestionMode = 'replace';
    ctx.say(`Added **${qty}× ${s.name}** from ${s.restaurant_name}: ${rupees(s.price * qty)}, ~${s.eta_minutes} min.`);
  }
}

function flattenWithCategory(search: any): Suggestion[] {
  const out: Suggestion[] = [];
  for (const r of search?.results ?? []) {
    if (!r.accepting_orders) continue;
    for (const d of r.matching_dishes ?? []) out.push({ ...toSuggestion(d, r.name), category: d.category } as Suggestion);
  }
  return out;
}

function describeRequest(p: ParsedRequest): string {
  const noun = p.dishQuery ?? (p.category === 'dessert' ? 'a dessert' : p.category ?? p.meal ?? (p.cuisine ? 'food' : 'anything'));
  const cuisine = p.cuisine && !(p.cuisine === 'Desserts' && p.category === 'dessert') ? p.cuisine : '';
  const bits = [p.spice === 'hot' ? 'spicy' : p.spice === 'mild' ? 'mild' : '', p.light ? 'light' : '', cuisine, noun].filter(Boolean);
  let s = bits.join(' ');
  if (p.maxTotal) s += ` under ${rupees(p.maxTotal)}`;
  if (p.maxEta) s += ` within ${p.maxEta} min`;
  return s;
}

function constraintChecks(ctx: AgentContext, p: ParsedRequest, best: Suggestion, qty: number): string {
  const checks: string[] = [];
  const diet = ctx.user.diet === 'nonveg' && !p.diet ? null : (p.diet ?? ctx.user.diet);
  if (diet) checks.push(`✓ ${diet}`);
  const allergens = [...new Set([...ctx.user.allergens, ...p.allergens])];
  if (allergens.length) checks.push(`✓ no ${allergens.map((a) => a.replace('_', ' ')).join(', ')}`);
  if (p.maxTotal) checks.push(`✓ ${rupees(best.price * qty)} ≤ ${rupees(p.maxTotal)}`);
  if (p.maxEta) checks.push(`✓ ~${best.eta_minutes} ≤ ${p.maxEta} min`);
  if (p.spice === 'hot') checks.push(`✓ spicy (${best.spice_level}/5)`);
  return checks.join(' · ');
}

function safetyPhrase(ctx: AgentContext, p: ParsedRequest): string {
  const allergens = [...new Set([...ctx.user.allergens, ...p.allergens])].map((a) => a.replace('_', ' '));
  const diet = p.diet ?? (ctx.user.diet !== 'nonveg' ? ctx.user.diet : null);
  const bits = [diet ? `${diet}` : '', allergens.length ? `free of ${allergens.join(', ')}` : ''].filter(Boolean);
  return bits.length ? `safe for you (${bits.join(', ')})` : 'available';
}
