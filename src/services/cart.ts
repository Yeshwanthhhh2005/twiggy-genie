import crypto from 'node:crypto';
import { config } from '../config.js';
import { nowIso, tx, type DB } from '../db/db.js';
import { baseDishName, dishCategory } from '../domain/categories.js';
import { DomainError } from '../domain/errors.js';
import { etaMinutes } from '../domain/geo.js';
import { checkDish, dishAllergens, normalizeAllergenList, normalizeDiet, stricterDiet } from '../domain/guardrails.js';
import { rupees } from '../domain/text.js';
import type { Diet, Dish, OrderConstraints, User } from '../domain/types.js';
import type { Catalog, Rules } from './catalog.js';

export interface CartItemView {
  dish_id: string;
  name: string;
  unit_price: number;
  quantity: number;
  line_total: number;
  veg_type: string;
  spice_level: number;
  allergens: string[];
  prep_minutes: number;
  allowed_for_you: boolean;
}

export interface CartView {
  restaurant: null | { restaurant_id: string; name: string; accepting_orders: boolean; delivers_to_you: boolean };
  items: CartItemView[];
  item_count: number;
  subtotal: number;
  delivery_fee: number;
  total: number;
  eta_minutes: number | null;
  constraints: { diet: Diet; allergens_excluded: string[]; max_total: number | null; default_budget: number | null; added_in_chat: { allergens: string[]; diet: Diet | null } };
  warnings: string[];
  version: number;
}

export class CartService {
  constructor(
    private db: DB,
    private catalog: Catalog,
  ) {}

  /** The cart row, created on first use. `lock` (inside a transaction) serialises changes to one user's cart. */
  private async row(userId: string, lock = false): Promise<any> {
    const sql = `SELECT * FROM carts WHERE user_id = ?${lock ? ' FOR UPDATE' : ''}`;
    let row = await this.db.get(sql, userId);
    if (!row) {
      await this.db.run('INSERT INTO carts (user_id, restaurant_id, updated_at) VALUES (?, NULL, ?) ON CONFLICT (user_id) DO NOTHING', userId, nowIso());
      row = await this.db.get(sql, userId);
    }
    return row;
  }

  /** Inside a transaction: serialises changes to this user's cart (and checks based on it). */
  async lockUser(userId: string): Promise<void> {
    await this.row(userId, true);
  }

  async constraints(userId: string): Promise<OrderConstraints> {
    const row = await this.row(userId);
    return { max_total: row.max_total, extra_allergens: JSON.parse(row.extra_allergens), diet: row.diet_override };
  }

  /** Profile rules tightened by any constraints stated in the current conversation. */
  async rules(user: User): Promise<Rules> {
    const c = await this.constraints(user.id);
    const profile = normalizeAllergenList(user.allergens);
    const diet = stricterDiet(user.diet, c.diet);
    return {
      diet,
      allergens: normalizeAllergenList([...profile, ...c.extra_allergens]),
      sources: { diet: diet !== user.diet ? 'chat' : 'profile', chatAllergens: normalizeAllergenList(c.extra_allergens).filter((a) => !profile.includes(a)) },
    };
  }

  /** Dishes in the cart that break the current rules (profile + this order's chat rules). */
  async unsafeItems(user: User): Promise<Array<{ dish_id: string; name: string; reasons: string[] }>> {
    const rules = await this.rules(user);
    return (await this.items(user.id))
      .map(({ dish }) => ({ dish, v: checkDish(dish, rules) }))
      .filter((x) => !x.v.allowed)
      .map(({ dish, v }) => ({ dish_id: dish.id, name: dish.name, reasons: v.violations.map((x) => x.message) }));
  }

  private async items(userId: string): Promise<Array<{ dish: Dish; quantity: number }>> {
    const rows = await this.db.all('SELECT dish_id, quantity FROM cart_items WHERE user_id = ? ORDER BY added_at, dish_id', userId);
    return rows.map((r) => ({ dish: this.catalog.dish(r.dish_id), quantity: r.quantity }));
  }

  private async bump(userId: string, restaurantId: string | null | undefined): Promise<void> {
    if (restaurantId === undefined) {
      await this.db.run('UPDATE carts SET version = version + 1, updated_at = ? WHERE user_id = ?', nowIso(), userId);
    } else {
      await this.db.run('UPDATE carts SET version = version + 1, restaurant_id = ?, updated_at = ? WHERE user_id = ?', restaurantId, nowIso(), userId);
    }
  }

  async view(user: User): Promise<CartView> {
    const row = await this.row(user.id);
    const rules = await this.rules(user);
    const items = await this.items(user.id);
    const warnings: string[] = [];
    const itemViews: CartItemView[] = items.map(({ dish, quantity }) => {
      const verdict = checkDish(dish, rules);
      if (!verdict.allowed) warnings.push(...verdict.violations.map((v) => `${v.message}. Remove it before ordering.`));
      return {
        dish_id: dish.id,
        name: dish.name,
        unit_price: dish.price,
        quantity,
        line_total: dish.price * quantity,
        veg_type: dish.veg_type,
        spice_level: dish.spice_level,
        allergens: dishAllergens(dish),
        prep_minutes: dish.prep_minutes,
        allowed_for_you: verdict.allowed,
      };
    });
    const subtotal = itemViews.reduce((s, i) => s + i.line_total, 0);
    const total = subtotal; // prices are inclusive of taxes; delivery is free in this simulation
    let restaurant: CartView['restaurant'] = null;
    let eta: number | null = null;
    if (row.restaurant_id && items.length) {
      const r = this.catalog.restaurant(row.restaurant_id);
      const rv = this.catalog.restaurantView(r, user);
      restaurant = { restaurant_id: r.id, name: rv.name, accepting_orders: rv.accepting_orders, delivers_to_you: rv.delivers_to_you };
      eta = etaMinutes(Math.max(...items.map((i) => i.dish.prep_minutes)), this.catalog.distanceKm(r, user));
      if (!rv.accepting_orders) warnings.push(`${rv.name} is closed right now and cannot take orders.`);
      if (!rv.delivers_to_you) warnings.push(`${rv.name} does not deliver to your address.`);
    }
    if (row.max_total && total > row.max_total) warnings.push(`Total ${rupees(total)} is above the budget of ${rupees(row.max_total)} you set for this order.`);
    if (user.default_budget && total > user.default_budget) warnings.push(`Total ${rupees(total)} is above your default budget of ${rupees(user.default_budget)}.`);
    if (total > config.highValueThreshold) warnings.push(`Total ${rupees(total)} is above ${rupees(config.highValueThreshold)}: the user must confirm again explicitly before ordering.`);
    return {
      restaurant,
      items: itemViews,
      item_count: itemViews.reduce((s, i) => s + i.quantity, 0),
      subtotal,
      delivery_fee: 0,
      total,
      eta_minutes: eta,
      constraints: { diet: rules.diet, allergens_excluded: rules.allergens, max_total: row.max_total, default_budget: user.default_budget, added_in_chat: { allergens: [...(rules.sources?.chatAllergens ?? [])], diet: rules.sources?.diet === 'chat' ? rules.diet : null } },
      warnings,
      version: row.version,
    };
  }

  /** Hash binding a confirmation to the exact cart contents, prices, restaurant and address. */
  async hash(user: User): Promise<string> {
    const v = await this.view(user);
    const basis = JSON.stringify({
      r: v.restaurant?.restaurant_id,
      i: v.items.map((i) => [i.dish_id, i.quantity, i.unit_price]),
      t: v.total,
      a: user.address,
      ll: [user.lat, user.lng],
    });
    return crypto.createHash('sha256').update(basis).digest('hex');
  }

  /** Throws a DomainError explaining why this user may not add this dish. */
  async assertCanAdd(user: User, dish: Dish): Promise<void> {
    const rules = await this.rules(user);
    const verdict = checkDish(dish, rules);
    if (!verdict.allowed) {
      const v = verdict.violations[0];
      throw new DomainError(v.code, `${v.message}. Not added.`, 'Tell the user why, and offer the safe alternatives listed in details. Never work around this check.', {
        violations: verdict.violations.map((x) => x.message),
        ...(this.catalog.deliversTo(this.catalog.restaurant(dish.restaurant_id), user) ? {} : { note: `This dish is from a restaurant that does not deliver to the user's address in ${user.city}; it was probably the wrong dish_id.` }),
        safe_alternatives: await this.alternatives(user, dish, rules),
      });
    }
    const r = this.catalog.restaurant(dish.restaurant_id);
    if (!this.catalog.acceptingOrders(r)) {
      throw new DomainError('RESTAURANT_CLOSED', `${r.name} is closed right now and cannot take orders.`, 'Suggest an open restaurant instead.');
    }
    if (!this.catalog.deliversTo(r, user)) {
      throw new DomainError('OUT_OF_DELIVERY_AREA', `${r.name} (${r.city}) does not deliver to the user's address in ${user.city}.`, 'Search restaurants in the user\'s city instead.');
    }
  }

  /** What is left of the order budget set in chat (undefined when there is none). */
  async budgetLeft(user: User): Promise<number | undefined> {
    const { max_total } = await this.constraints(user.id);
    if (!max_total) return undefined;
    const total = (await this.items(user.id)).reduce((s, i) => s + i.dish.price * i.quantity, 0);
    return max_total - total;
  }

  /**
   * Budget left for suggestions: this order's budget if one was set in chat, else the profile's default
   * budget. Only narrows what is suggested; adds are still limited by the order budget alone.
   */
  async suggestionBudgetLeft(user: User): Promise<number | undefined> {
    const { max_total } = await this.constraints(user.id);
    const budget = max_total ?? user.default_budget;
    if (!budget) return undefined;
    const total = (await this.items(user.id)).reduce((s, i) => s + i.dish.price * i.quantity, 0);
    return budget - total;
  }

  /** Keeps the best-rated version of each dish (Regular, Combo, Special... are one option). */
  private static oneVersionEach(list: Dish[]): Dish[] {
    const seen = new Set<string>();
    return list.filter((d) => {
      const b = baseDishName(d.name).toLowerCase();
      if (seen.has(b)) return false;
      seen.add(b);
      return true;
    });
  }

  private async alternatives(user: User, dish: Dish, rules: Rules) {
    const r = this.catalog.restaurant(dish.restaurant_id);
    // Alternatives from a restaurant that can't deliver here would only mislead.
    if (!this.catalog.deliversTo(r, user) || !this.catalog.acceptingOrders(r)) return [];
    const cat = dishCategory(dish.name);
    const left = await this.suggestionBudgetLeft(user);
    const sorted = this.catalog
      .menuOf(r.id)
      .filter((d) => baseDishName(d.name) !== baseDishName(dish.name) && checkDish(d, rules).allowed && (left === undefined || d.price <= left))
      .sort((a, b) => Number(dishCategory(b.name) === cat) - Number(dishCategory(a.name) === cat) || b.rating - a.rating);
    return CartService.oneVersionEach(sorted)
      .slice(0, 3)
      .map((d) => ({ dish_id: d.id, name: d.name, price: d.price, spice_level: d.spice_level, rating: d.rating }));
  }

  async add(user: User, dishId: string, quantity = 1, replaceCart = false): Promise<CartView> {
    const dish = this.catalog.dish(dishId);
    if (!Number.isInteger(quantity) || quantity < 1) throw new DomainError('BAD_REQUEST', 'quantity must be a positive integer');
    await this.assertCanAdd(user, dish);
    return tx(this.db, async () => {
      const row = await this.row(user.id, true);
      const existing = await this.items(user.id);
      if (existing.length && row.restaurant_id && row.restaurant_id !== dish.restaurant_id) {
        if (!replaceCart) {
          const other = this.catalog.restaurant(row.restaurant_id);
          throw new DomainError('CART_DIFFERENT_RESTAURANT', `The cart already has items from ${other.name}. A cart can only hold one restaurant.`, 'Ask the user whether to start a new cart, then retry with replace_cart=true.');
        }
        await this.db.run('DELETE FROM cart_items WHERE user_id = ?', user.id);
      }
      const current = (await this.db.get('SELECT quantity FROM cart_items WHERE user_id = ? AND dish_id = ?', user.id, dish.id))?.quantity ?? 0;
      const newQty = current + quantity;
      await this.assertQuantityAndBudget(user, dish, newQty);
      await this.db.run('INSERT INTO cart_items (user_id,dish_id,quantity,added_at) VALUES (?,?,?,?) ON CONFLICT(user_id,dish_id) DO UPDATE SET quantity = excluded.quantity', user.id, dish.id, newQty, nowIso());
      await this.bump(user.id, dish.restaurant_id);
      return this.view(user);
    });
  }

  async setQuantity(user: User, dishId: string, quantity: number): Promise<CartView> {
    const dish = this.catalog.dish(dishId);
    if (!Number.isInteger(quantity) || quantity < 0) throw new DomainError('BAD_REQUEST', 'quantity must be an integer >= 0');
    return tx(this.db, async () => {
      await this.row(user.id, true);
      const current = await this.db.get('SELECT quantity FROM cart_items WHERE user_id = ? AND dish_id = ?', user.id, dish.id);
      if (!current) throw new DomainError('NOT_FOUND', `${dish.name} (${dish.id}) is not in the cart`, 'Use add_to_cart to add it.');
      if (quantity === 0) {
        await this.db.run('DELETE FROM cart_items WHERE user_id = ? AND dish_id = ?', user.id, dish.id);
      } else {
        // An unsafe dish may only be removed, never kept at another quantity.
        if (quantity > current.quantity || !checkDish(dish, await this.rules(user)).allowed) await this.assertCanAdd(user, dish);
        await this.assertQuantityAndBudget(user, dish, quantity);
        await this.db.run('UPDATE cart_items SET quantity = ? WHERE user_id = ? AND dish_id = ?', quantity, user.id, dish.id);
      }
      const left = await this.db.get('SELECT COUNT(*) AS n FROM cart_items WHERE user_id = ?', user.id);
      await this.bump(user.id, left.n === 0 ? null : undefined);
      return this.view(user);
    });
  }

  private async assertQuantityAndBudget(user: User, dish: Dish, newQty: number): Promise<void> {
    if (newQty > config.maxItemQuantity) {
      throw new DomainError('QUANTITY_LIMIT', `At most ${config.maxItemQuantity} of one dish per order.`);
    }
    const others = (await this.items(user.id)).filter((i) => i.dish.id !== dish.id);
    const total = others.reduce((s, i) => s + i.dish.price * i.quantity, 0) + dish.price * newQty;
    const { max_total } = await this.constraints(user.id);
    if (max_total && total > max_total) {
      throw new DomainError('BUDGET_EXCEEDED', `That would make the total ${rupees(total)}, above the ${rupees(max_total)} budget set for this order.`, 'Pick a cheaper dish or a smaller quantity, or ask the user to raise the budget.', { would_be_total: total, max_total });
    }
    if (total > config.maxCartTotal) {
      throw new DomainError('QUANTITY_LIMIT', `Orders above ${rupees(config.maxCartTotal)} are not accepted.`);
    }
  }

  async clear(userId: string, resetConstraints = false): Promise<void> {
    await tx(this.db, async () => {
      await this.row(userId, true);
      await this.db.run('DELETE FROM cart_items WHERE user_id = ?', userId);
      if (resetConstraints) {
        await this.db.run("UPDATE carts SET max_total = NULL, extra_allergens = '[]', diet_override = NULL WHERE user_id = ?", userId);
      }
      await this.bump(userId, null);
    });
  }

  /**
   * Stores constraints the user stated in conversation ("under 300", "no peanuts", "I'm vegetarian").
   * They can only make rules stricter than the profile: allergens are added, diet is tightened.
   */
  async setConstraints(user: User, input: { max_total?: number | null; exclude_allergens?: string[]; diet?: string | null }): Promise<OrderConstraints> {
    const current = await this.constraints(user.id);
    const profile = normalizeAllergenList(user.allergens);
    // Profile allergens are always enforced; only record the ones this chat adds.
    const extra = normalizeAllergenList([...current.extra_allergens, ...(input.exclude_allergens ?? [])]).filter((a) => !profile.includes(a));
    let diet = current.diet;
    if (input.diet) {
      const d = normalizeDiet(input.diet);
      if (!d) throw new DomainError('BAD_REQUEST', 'diet must be one of veg, jain, eggetarian, nonveg');
      const tightened = stricterDiet(stricterDiet(user.diet, current.diet), d);
      diet = tightened === user.diet ? current.diet : tightened;
    }
    const maxTotal = input.max_total === undefined ? current.max_total : input.max_total;
    if (maxTotal !== null && (!Number.isFinite(maxTotal) || maxTotal <= 0)) throw new DomainError('BAD_REQUEST', 'max_total must be positive');
    await this.row(user.id);
    await this.db.run('UPDATE carts SET max_total = ?, extra_allergens = ?, diet_override = ?, updated_at = ? WHERE user_id = ?', maxTotal === null ? null : Math.floor(maxTotal), JSON.stringify(extra), diet, nowIso(), user.id);
    return this.constraints(user.id);
  }

  /**
   * Removes rules that were added in chat, and only those. Profile diet and allergens can never be
   * relaxed here: they are reported back as `profile_kept` so the caller can point to Profile.
   * Only call this on an explicit request from the user.
   */
  async relaxConstraints(user: User, input: { allergens?: string[] | 'all'; diet?: boolean }): Promise<{ removed_allergens: string[]; diet_cleared: Diet | null; profile_kept: { allergens: string[]; diet: Diet | null }; constraints: OrderConstraints }> {
    return tx(this.db, async () => {
      const row = await this.row(user.id, true);
      const current: string[] = JSON.parse(row.extra_allergens);
      const profile = normalizeAllergenList(user.allergens);
      const asked = input.allergens === 'all' ? current : normalizeAllergenList(input.allergens ?? []);
      const removed = asked.filter((a) => current.includes(a));
      const extra = current.filter((a) => !removed.includes(a));
      const dietCleared: Diet | null = input.diet && row.diet_override ? row.diet_override : null;
      const profileDietKept: Diet | null = input.diet && user.diet !== 'nonveg' ? user.diet : null;
      await this.db.run('UPDATE carts SET extra_allergens = ?, diet_override = ?, updated_at = ? WHERE user_id = ?', JSON.stringify(extra), dietCleared ? null : row.diet_override, nowIso(), user.id);
      return {
        removed_allergens: removed,
        diet_cleared: dietCleared,
        profile_kept: { allergens: input.allergens === 'all' ? [] : asked.filter((a) => profile.includes(a)), diet: profileDietKept },
        constraints: { max_total: row.max_total, extra_allergens: extra, diet: dietCleared ? null : row.diet_override },
      };
    });
  }

  /** Forgets every rule stated in chat (budget, extra allergens, tighter diet). Profile rules are untouched. */
  async resetChatConstraints(userId: string): Promise<boolean> {
    const r = await this.db.run("UPDATE carts SET max_total = NULL, extra_allergens = '[]', diet_override = NULL, updated_at = ? WHERE user_id = ? AND (max_total IS NOT NULL OR extra_allergens <> '[]' OR diet_override IS NOT NULL)", nowIso(), userId);
    return r.changes > 0;
  }

  async similarDishes(user: User, dishId: string, opts: { lessSpicy?: boolean; cheaper?: boolean; limit?: number }) {
    const dish = this.catalog.dish(dishId);
    const rules = await this.rules(user);
    const cat = dishCategory(dish.name);
    // Swapping frees this dish's share of the budget.
    const left = await this.suggestionBudgetLeft(user);
    const inCart = (await this.items(user.id)).find((i) => i.dish.id === dish.id);
    const cap = left === undefined ? undefined : left + (inCart ? inCart.dish.price * inCart.quantity : 0);
    const sorted = this.catalog
      .menuOf(dish.restaurant_id)
      .filter((d) => baseDishName(d.name) !== baseDishName(dish.name) && checkDish(d, rules).allowed)
      .filter((d) => !opts.lessSpicy || d.spice_level < dish.spice_level)
      .filter((d) => !opts.cheaper || d.price < dish.price)
      .filter((d) => cap === undefined || d.price * (inCart?.quantity ?? 1) <= cap)
      .sort((a, b) => Number(dishCategory(b.name) === cat) - Number(dishCategory(a.name) === cat) || b.rating - a.rating);
    return CartService.oneVersionEach(sorted).slice(0, opts.limit ?? 3);
  }
}
