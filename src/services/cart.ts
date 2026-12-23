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
  constraints: { diet: Diet; allergens_excluded: string[]; max_total: number | null; default_budget: number | null };
  warnings: string[];
  version: number;
}

export class CartService {
  constructor(
    private db: DB,
    private catalog: Catalog,
  ) {}

  private row(userId: string): any {
    let row = this.db.prepare('SELECT * FROM carts WHERE user_id = ?').get(userId) as any;
    if (!row) {
      this.db.prepare('INSERT INTO carts (user_id, restaurant_id, updated_at) VALUES (?, NULL, ?)').run(userId, nowIso());
      row = this.db.prepare('SELECT * FROM carts WHERE user_id = ?').get(userId);
    }
    return row;
  }

  constraints(userId: string): OrderConstraints {
    const row = this.row(userId);
    return { max_total: row.max_total, extra_allergens: JSON.parse(row.extra_allergens), diet: row.diet_override };
  }

  /** Profile rules tightened by any constraints stated in the current conversation. */
  rules(user: User): Rules {
    const c = this.constraints(user.id);
    return {
      diet: stricterDiet(user.diet, c.diet),
      allergens: normalizeAllergenList([...user.allergens, ...c.extra_allergens]),
    };
  }

  private items(userId: string): Array<{ dish: Dish; quantity: number }> {
    const rows = this.db.prepare('SELECT dish_id, quantity FROM cart_items WHERE user_id = ? ORDER BY added_at, dish_id').all(userId) as any[];
    return rows.map((r) => ({ dish: this.catalog.dish(r.dish_id), quantity: r.quantity }));
  }

  private bump(userId: string, restaurantId: string | null | undefined): void {
    if (restaurantId === undefined) {
      this.db.prepare('UPDATE carts SET version = version + 1, updated_at = ? WHERE user_id = ?').run(nowIso(), userId);
    } else {
      this.db.prepare('UPDATE carts SET version = version + 1, restaurant_id = ?, updated_at = ? WHERE user_id = ?').run(restaurantId, nowIso(), userId);
    }
  }

  view(user: User): CartView {
    const row = this.row(user.id);
    const rules = this.rules(user);
    const items = this.items(user.id);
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
      constraints: { diet: rules.diet, allergens_excluded: rules.allergens, max_total: row.max_total, default_budget: user.default_budget },
      warnings,
      version: row.version,
    };
  }

  /** Hash binding a confirmation to the exact cart contents, prices, restaurant and address. */
  hash(user: User): string {
    const v = this.view(user);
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
  assertCanAdd(user: User, dish: Dish): void {
    const rules = this.rules(user);
    const verdict = checkDish(dish, rules);
    if (!verdict.allowed) {
      const v = verdict.violations[0];
      throw new DomainError(v.code, `${v.message}. Not added.`, 'Tell the user why, and offer the safe alternatives listed in details. Never work around this check.', {
        violations: verdict.violations.map((x) => x.message),
        ...(this.catalog.deliversTo(this.catalog.restaurant(dish.restaurant_id), user) ? {} : { note: `This dish is from a restaurant that does not deliver to the user's address in ${user.city}; it was probably the wrong dish_id.` }),
        safe_alternatives: this.alternatives(user, dish, rules),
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

  private alternatives(user: User, dish: Dish, rules: Rules) {
    const r = this.catalog.restaurant(dish.restaurant_id);
    // Alternatives from a restaurant that can't deliver here would only mislead.
    if (!this.catalog.deliversTo(r, user) || !this.catalog.acceptingOrders(r)) return [];
    const cat = dishCategory(dish.name);
    return this.catalog
      .menuOf(r.id)
      .filter((d) => d.id !== dish.id && checkDish(d, rules).allowed)
      .sort((a, b) => Number(dishCategory(b.name) === cat) - Number(dishCategory(a.name) === cat) || b.rating - a.rating)
      .slice(0, 3)
      .map((d) => ({ dish_id: d.id, name: d.name, price: d.price, spice_level: d.spice_level, rating: d.rating }));
  }

  add(user: User, dishId: string, quantity = 1, replaceCart = false): CartView {
    const dish = this.catalog.dish(dishId);
    if (!Number.isInteger(quantity) || quantity < 1) throw new DomainError('BAD_REQUEST', 'quantity must be a positive integer');
    this.assertCanAdd(user, dish);
    return tx(this.db, () => {
      const row = this.row(user.id);
      const existing = this.items(user.id);
      if (existing.length && row.restaurant_id && row.restaurant_id !== dish.restaurant_id) {
        if (!replaceCart) {
          const other = this.catalog.restaurant(row.restaurant_id);
          throw new DomainError('CART_DIFFERENT_RESTAURANT', `The cart already has items from ${other.name}. A cart can only hold one restaurant.`, 'Ask the user whether to start a new cart, then retry with replace_cart=true.');
        }
        this.db.prepare('DELETE FROM cart_items WHERE user_id = ?').run(user.id);
      }
      const current = (this.db.prepare('SELECT quantity FROM cart_items WHERE user_id = ? AND dish_id = ?').get(user.id, dish.id) as any)?.quantity ?? 0;
      const newQty = current + quantity;
      this.assertQuantityAndBudget(user, dish, newQty);
      this.db
        .prepare('INSERT INTO cart_items (user_id,dish_id,quantity,added_at) VALUES (?,?,?,?) ON CONFLICT(user_id,dish_id) DO UPDATE SET quantity = excluded.quantity')
        .run(user.id, dish.id, newQty, nowIso());
      this.bump(user.id, dish.restaurant_id);
      return this.view(user);
    });
  }

  setQuantity(user: User, dishId: string, quantity: number): CartView {
    const dish = this.catalog.dish(dishId);
    if (!Number.isInteger(quantity) || quantity < 0) throw new DomainError('BAD_REQUEST', 'quantity must be an integer >= 0');
    return tx(this.db, () => {
      const current = this.db.prepare('SELECT quantity FROM cart_items WHERE user_id = ? AND dish_id = ?').get(user.id, dish.id) as any;
      if (!current) throw new DomainError('NOT_FOUND', `${dish.name} (${dish.id}) is not in the cart`, 'Use add_to_cart to add it.');
      if (quantity === 0) {
        this.db.prepare('DELETE FROM cart_items WHERE user_id = ? AND dish_id = ?').run(user.id, dish.id);
      } else {
        if (quantity > current.quantity) this.assertCanAdd(user, dish);
        this.assertQuantityAndBudget(user, dish, quantity);
        this.db.prepare('UPDATE cart_items SET quantity = ? WHERE user_id = ? AND dish_id = ?').run(quantity, user.id, dish.id);
      }
      const left = this.db.prepare('SELECT COUNT(*) AS n FROM cart_items WHERE user_id = ?').get(user.id) as any;
      this.bump(user.id, left.n === 0 ? null : undefined);
      return this.view(user);
    });
  }

  private assertQuantityAndBudget(user: User, dish: Dish, newQty: number): void {
    if (newQty > config.maxItemQuantity) {
      throw new DomainError('QUANTITY_LIMIT', `At most ${config.maxItemQuantity} of one dish per order.`);
    }
    const others = this.items(user.id).filter((i) => i.dish.id !== dish.id);
    const total = others.reduce((s, i) => s + i.dish.price * i.quantity, 0) + dish.price * newQty;
    const { max_total } = this.constraints(user.id);
    if (max_total && total > max_total) {
      throw new DomainError('BUDGET_EXCEEDED', `That would make the total ${rupees(total)}, above the ${rupees(max_total)} budget set for this order.`, 'Pick a cheaper dish or a smaller quantity, or ask the user to raise the budget.', { would_be_total: total, max_total });
    }
    if (total > config.maxCartTotal) {
      throw new DomainError('QUANTITY_LIMIT', `Orders above ${rupees(config.maxCartTotal)} are not accepted.`);
    }
  }

  clear(userId: string, resetConstraints = false): void {
    tx(this.db, () => {
      this.db.prepare('DELETE FROM cart_items WHERE user_id = ?').run(userId);
      this.row(userId);
      if (resetConstraints) {
        this.db.prepare("UPDATE carts SET max_total = NULL, extra_allergens = '[]', diet_override = NULL WHERE user_id = ?").run(userId);
      }
      this.bump(userId, null);
    });
  }

  /**
   * Stores constraints the user stated in conversation ("under 300", "no peanuts", "I'm vegetarian").
   * They can only make rules stricter than the profile: allergens are added, diet is tightened.
   */
  setConstraints(user: User, input: { max_total?: number | null; exclude_allergens?: string[]; diet?: string | null }): OrderConstraints {
    const current = this.constraints(user.id);
    const extra = normalizeAllergenList([...current.extra_allergens, ...(input.exclude_allergens ?? [])]);
    let diet = current.diet;
    if (input.diet) {
      const d = normalizeDiet(input.diet);
      if (!d) throw new DomainError('BAD_REQUEST', 'diet must be one of veg, jain, eggetarian, nonveg');
      const tightened = stricterDiet(stricterDiet(user.diet, current.diet), d);
      diet = tightened === user.diet ? current.diet : tightened;
    }
    const maxTotal = input.max_total === undefined ? current.max_total : input.max_total;
    if (maxTotal !== null && (!Number.isFinite(maxTotal) || maxTotal <= 0)) throw new DomainError('BAD_REQUEST', 'max_total must be positive');
    this.row(user.id);
    this.db
      .prepare('UPDATE carts SET max_total = ?, extra_allergens = ?, diet_override = ?, updated_at = ? WHERE user_id = ?')
      .run(maxTotal === null ? null : Math.floor(maxTotal), JSON.stringify(extra), diet, nowIso(), user.id);
    return this.constraints(user.id);
  }

  similarDishes(user: User, dishId: string, opts: { lessSpicy?: boolean; cheaper?: boolean; limit?: number }) {
    const dish = this.catalog.dish(dishId);
    const rules = this.rules(user);
    const cat = dishCategory(dish.name);
    return this.catalog
      .menuOf(dish.restaurant_id)
      .filter((d) => baseDishName(d.name) !== baseDishName(dish.name) && checkDish(d, rules).allowed)
      .filter((d) => !opts.lessSpicy || d.spice_level < dish.spice_level)
      .filter((d) => !opts.cheaper || d.price < dish.price)
      .sort((a, b) => Number(dishCategory(b.name) === cat) - Number(dishCategory(a.name) === cat) || b.rating - a.rating)
      .slice(0, opts.limit ?? 3);
  }
}
