import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { config } from '../config.js';
import { nowIso, tx, type DB } from '../db/db.js';
import { DomainError } from '../domain/errors.js';
import { checkDish } from '../domain/guardrails.js';
import { rupees } from '../domain/text.js';
import type { OrderStatus, User } from '../domain/types.js';
import type { CartService, CartView } from './cart.js';
import type { Catalog } from './catalog.js';

export const LIFECYCLE: OrderStatus[] = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'];
const CANCELLABLE: OrderStatus[] = ['PLACED', 'ACCEPTED'];

export interface OrderEvent {
  user_id: string;
  order_id: string;
  status: OrderStatus;
  at: string;
}

export interface OrderView {
  order_id: string;
  status: OrderStatus;
  restaurant: { restaurant_id: string; name: string };
  items: Array<{ dish_id: string; name: string; unit_price: number; quantity: number; line_total: number }>;
  total: number;
  delivery_address: string;
  placed_at: string;
  eta_minutes: number;
  eta_minutes_remaining: number;
  estimated_delivery_at: string;
  timeline: Array<{ status: OrderStatus; at: string }>;
  upcoming: Array<{ status: OrderStatus; expected_at: string }>;
  can_cancel: boolean;
  cancel_reason: string | null;
  /** Present for group orders: who ordered what (the bill split). */
  group?: {
    group_id: string;
    host_user_id: string;
    you_are_host: boolean;
    split: Array<{ user_id: string; name: string; items: Array<{ dish_id: string; name: string; unit_price: number; quantity: number; line_total: number }>; subtotal: number }>;
  };
}

/** What gets written when an order is committed (personal cart or group order). */
export interface OrderDraft {
  restaurantId: string;
  confirmationId: string;
  total: number;
  prepMinutes: number;
  etaMinutes: number;
  deliveryAddress: string;
  items: Array<{ dish_id: string; name: string; unit_price: number; quantity: number }>;
  groupId?: string;
  groupLines?: Array<{ user_id: string; dish_id: string; name: string; unit_price: number; quantity: number }>;
}

export interface PreviewView {
  confirmation_id: string;
  expires_at: string;
  expires_in_seconds: number;
  restaurant: { restaurant_id: string; name: string };
  items: CartView['items'];
  item_count: number;
  total: number;
  eta_minutes: number;
  delivery_address: string;
  requires_reconfirmation: boolean;
  reconfirmation_reasons: string[];
  warnings: string[];
  next_step: string;
}

function simMs(minutes: number): number {
  return minutes * config.simSecondsPerMinute * 1000;
}

export class OrderService {
  readonly events = new EventEmitter();
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private db: DB,
    private catalog: Catalog,
    private cart: CartService,
  ) {
    this.events.setMaxListeners(1000);
  }

  // ---------------------------------------------------------------- preview

  async preview(user: User): Promise<PreviewView> {
    const cart = await this.cart.view(user);
    if (!cart.items.length || !cart.restaurant) throw new DomainError('CART_EMPTY', 'The cart is empty', 'Add dishes with add_to_cart first.');
    const blocked = cart.items.filter((i) => !i.allowed_for_you);
    if (blocked.length) {
      throw new DomainError('ALLERGEN_CONFLICT', `The cart contains items that conflict with the user's diet or allergens: ${blocked.map((b) => b.name).join(', ')}`, 'Remove them with update_cart_item (quantity 0).');
    }
    if (!cart.restaurant.accepting_orders) throw new DomainError('RESTAURANT_CLOSED', `${cart.restaurant.name} is closed right now and cannot take orders.`);
    if (!cart.restaurant.delivers_to_you) throw new DomainError('OUT_OF_DELIVERY_AREA', `${cart.restaurant.name} does not deliver to the user's address.`);
    if (cart.constraints.max_total && cart.total > cart.constraints.max_total) {
      throw new DomainError('BUDGET_EXCEEDED', `Total ${rupees(cart.total)} is above the ${rupees(cart.constraints.max_total)} budget set for this order.`, 'Reduce the cart or ask the user to raise the budget.');
    }

    const reasons: string[] = [];
    if (cart.total > config.highValueThreshold) reasons.push(`Total ${rupees(cart.total)} is above ${rupees(config.highValueThreshold)}.`);
    if (user.default_budget && cart.total > user.default_budget) reasons.push(`Total ${rupees(cart.total)} is above the user's default budget of ${rupees(user.default_budget)}.`);
    const requiresReconfirmation = reasons.length > 0;

    const id = `cnf_${crypto.randomBytes(16).toString('base64url')}`;
    const now = Date.now();
    const expiresAt = new Date(now + config.confirmationTtlSeconds * 1000).toISOString();
    const cartHash = await this.cart.hash(user);
    await tx(this.db, async () => {
      // Only the most recent preview is valid.
      await this.db.run('UPDATE confirmations SET expires_at = ? WHERE user_id = ? AND group_id IS NULL AND used_at IS NULL AND expires_at > ?', new Date(now).toISOString(), user.id, new Date(now).toISOString());
      await this.db.run('INSERT INTO confirmations (id,user_id,cart_hash,snapshot,total,requires_reconfirmation,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?)', id, user.id, cartHash, JSON.stringify(cart), cart.total, requiresReconfirmation ? 1 : 0, new Date(now).toISOString(), expiresAt);
    });

    return {
      confirmation_id: id,
      expires_at: expiresAt,
      expires_in_seconds: config.confirmationTtlSeconds,
      restaurant: { restaurant_id: cart.restaurant.restaurant_id, name: cart.restaurant.name },
      items: cart.items,
      item_count: cart.item_count,
      total: cart.total,
      eta_minutes: cart.eta_minutes ?? 0,
      delivery_address: user.address,
      requires_reconfirmation: requiresReconfirmation,
      reconfirmation_reasons: reasons,
      warnings: cart.warnings,
      next_step: requiresReconfirmation
        ? 'Show this preview and the reconfirmation reasons to the user. Only after the user explicitly confirms again, call place_order with this confirmation_id and user_reconfirmed=true.'
        : 'Show this preview to the user and wait for an explicit "yes". Only then call place_order with this confirmation_id.',
    };
  }

  // ---------------------------------------------------------------- place

  async place(user: User, confirmationId: string | undefined, userReconfirmed = false): Promise<OrderView> {
    if (!confirmationId) {
      throw new DomainError('CONFIRMATION_REQUIRED', 'place_order needs a confirmation_id from preview_order.', 'Call preview_order, show it to the user, and wait for an explicit yes.');
    }
    const orderId = await tx(this.db, async () => {
      // Lock the cart: nothing can change it between these checks and the commit.
      await this.cart.lockUser(user.id);
      const conf = await this.db.get('SELECT * FROM confirmations WHERE id = ?', String(confirmationId));
      if (!conf || conf.user_id !== user.id) {
        throw new DomainError('CONFIRMATION_INVALID', 'Unknown confirmation_id.', 'Call preview_order to get a fresh confirmation id.');
      }
      if (conf.group_id) {
        throw new DomainError('CONFIRMATION_INVALID', 'This confirmation_id belongs to a group order.', 'Use place_group_order for group orders.');
      }
      if (conf.used_at) {
        throw new DomainError('CONFIRMATION_USED', 'This confirmation_id was already used.', 'Use track_order for the existing order.', { order_id: conf.order_id });
      }
      if (Date.parse(conf.expires_at) <= Date.now()) {
        throw new DomainError('CONFIRMATION_EXPIRED', 'This confirmation_id has expired or was replaced by a newer preview.', 'Call preview_order again and re-confirm with the user.');
      }
      if (conf.cart_hash !== (await this.cart.hash(user))) {
        throw new DomainError('CART_CHANGED', 'The cart (or delivery address) changed after the preview.', 'Call preview_order again and show the new preview to the user.');
      }
      if (conf.requires_reconfirmation && !userReconfirmed) {
        throw new DomainError('RECONFIRMATION_REQUIRED', `This order (${rupees(conf.total)}) needs a second explicit confirmation from the user.`, 'Tell the user the total and why, ask again, and only if they say yes call place_order with user_reconfirmed=true.');
      }

      const cart = await this.cart.view(user);
      // Re-validate everything at commit time.
      for (const item of cart.items) await this.cart.assertCanAdd(user, this.catalog.dish(item.dish_id));
      const prep = Math.max(...cart.items.map((i) => i.prep_minutes));
      const id = await this.commitOrder(user.id, {
        restaurantId: cart.restaurant!.restaurant_id,
        confirmationId: conf.id,
        total: cart.total,
        prepMinutes: prep,
        etaMinutes: cart.eta_minutes ?? prep,
        deliveryAddress: user.address,
        items: cart.items,
      });
      await this.cart.clear(user.id, true);
      return id;
    });
    return this.get(user, orderId);
  }

  /**
   * Claims the confirmation (single use, atomically) and writes the order with its simulated
   * lifecycle schedule. `extra` runs inside the same transaction (group orders mark the group placed).
   */
  async commitOrder(ownerId: string, d: OrderDraft, extra?: (orderId: string) => Promise<void>): Promise<string> {
    const placedAt = Date.now();
    const schedule: Partial<Record<OrderStatus, string>> = {};
    const ofd = Math.max(d.prepMinutes, 3);
    const offsets: Record<string, number> = { PLACED: 0, ACCEPTED: 1, PREPARING: 2, OUT_FOR_DELIVERY: ofd, DELIVERED: Math.max(d.etaMinutes, ofd + 2) };
    for (const s of LIFECYCLE) schedule[s] = new Date(placedAt + simMs(offsets[s])).toISOString();
    const orderId = `ORD-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

    await tx(this.db, async () => {
      const claimed = await this.db.run('UPDATE confirmations SET used_at = ?, order_id = ? WHERE id = ? AND used_at IS NULL', nowIso(), orderId, d.confirmationId);
      if (Number(claimed.changes) !== 1) throw new DomainError('CONFIRMATION_USED', 'This confirmation_id was already used.');
      await this.db.run('INSERT INTO orders (id,user_id,restaurant_id,confirmation_id,total,delivery_address,eta_minutes,status,schedule,placed_at,group_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)', orderId, ownerId, d.restaurantId, d.confirmationId, d.total, d.deliveryAddress, d.etaMinutes, 'PLACED', JSON.stringify(schedule), new Date(placedAt).toISOString(), d.groupId ?? null);
      for (const i of d.items) {
        await this.db.run('INSERT INTO order_items (order_id,dish_id,name,unit_price,quantity) VALUES (?,?,?,?,?)', orderId, i.dish_id, i.name, i.unit_price, i.quantity);
      }
      for (const l of d.groupLines ?? []) {
        await this.db.run('INSERT INTO group_order_lines (order_id,user_id,dish_id,name,unit_price,quantity) VALUES (?,?,?,?,?,?)', orderId, l.user_id, l.dish_id, l.name, l.unit_price, l.quantity);
      }
      await this.db.run('INSERT INTO order_events (order_id,status,at) VALUES (?,?,?)', orderId, 'PLACED', new Date(placedAt).toISOString());
      await extra?.(orderId);
    });
    await this.notify({ id: orderId, user_id: ownerId, group_id: d.groupId ?? null }, 'PLACED', new Date(placedAt).toISOString());
    return orderId;
  }

  /** Everyone who should see live updates for an order: the owner, plus group members. */
  private async audience(row: { user_id: string; group_id?: string | null }): Promise<string[]> {
    if (!row.group_id) return [row.user_id];
    const members = await this.db.all('SELECT user_id FROM group_members WHERE group_id = ?', row.group_id);
    return [...new Set([row.user_id, ...members.map((m) => m.user_id)])];
  }

  private async notify(row: { id: string; user_id: string; group_id?: string | null }, status: OrderStatus, at: string): Promise<void> {
    const audience = await this.audience(row);
    // Emitted after commit, outside any transaction: listeners read the order back.
    this.db.afterCommit(() => {
      for (const uid of audience) this.events.emit('order', { user_id: uid, order_id: row.id, status, at } satisfies OrderEvent);
    });
  }

  // ---------------------------------------------------------------- read

  /** Orders a user can see: their own, and group orders they were a member of. */
  private static readonly VISIBLE = `(o.user_id = ? OR o.group_id IN (SELECT group_id FROM group_members WHERE user_id = ?))`;

  private async orderRow(user: User, orderId?: string): Promise<any> {
    const row = orderId
      ? await this.db.get(`SELECT o.* FROM orders o WHERE o.id = ? AND ${OrderService.VISIBLE}`, String(orderId).trim().toUpperCase(), user.id, user.id)
      : await this.db.get(`SELECT o.* FROM orders o WHERE ${OrderService.VISIBLE} ORDER BY o.placed_at DESC LIMIT 1`, user.id, user.id);
    if (!row) throw new DomainError('NOT_FOUND', orderId ? `Order ${orderId} not found` : 'You have no orders yet');
    return row;
  }

  async get(user: User, orderId?: string): Promise<OrderView> {
    const row = await this.orderRow(user, orderId);
    return this.toView(await this.materialize(row), user);
  }

  async list(user: User, limit = 10): Promise<OrderView[]> {
    const rows = await this.db.all(`SELECT o.* FROM orders o WHERE ${OrderService.VISIBLE} ORDER BY o.placed_at DESC LIMIT ?`, user.id, user.id, Math.min(Math.max(limit, 1), 50));
    const out: OrderView[] = [];
    for (const r of rows) out.push(await this.toView(await this.materialize(r), user));
    return out;
  }

  private async toView(row: any, viewer: User): Promise<OrderView> {
    const schedule = JSON.parse(row.schedule) as Record<OrderStatus, string>;
    const items = (await this.db.all('SELECT dish_id,name,unit_price,quantity FROM order_items WHERE order_id = ? ORDER BY dish_id', row.id)).map((i) => ({ ...i, line_total: i.unit_price * i.quantity }));
    const timeline = await this.db.all('SELECT status, at FROM order_events WHERE order_id = ? ORDER BY id', row.id);
    const status = row.status as OrderStatus;
    const terminal = status === 'DELIVERED' || status === 'CANCELLED';
    const remainingMs = terminal ? 0 : Math.max(0, Date.parse(schedule.DELIVERED) - Date.now());
    const r = this.catalog.restaurant(row.restaurant_id);
    return {
      order_id: row.id,
      status,
      restaurant: { restaurant_id: r.id, name: r.name },
      items,
      total: row.total,
      delivery_address: row.delivery_address,
      placed_at: row.placed_at,
      eta_minutes: row.eta_minutes,
      eta_minutes_remaining: Math.ceil(remainingMs / simMs(1)),
      estimated_delivery_at: schedule.DELIVERED,
      timeline,
      upcoming: terminal ? [] : LIFECYCLE.filter((s) => !timeline.some((t) => t.status === s)).map((s) => ({ status: s, expected_at: schedule[s] })),
      can_cancel: CANCELLABLE.includes(status) && row.user_id === viewer.id,
      cancel_reason: row.cancel_reason,
      ...(row.group_id ? { group: await this.groupSplit(row, viewer) } : {}),
    };
  }

  private async groupSplit(row: any, viewer: User): Promise<NonNullable<OrderView['group']>> {
    const lines = await this.db.all(`SELECT l.user_id, u.name AS user_name, l.dish_id, l.name, l.unit_price, l.quantity FROM group_order_lines l
         JOIN users u ON u.id = l.user_id LEFT JOIN group_members m ON m.group_id = ? AND m.user_id = l.user_id
         WHERE l.order_id = ? ORDER BY (l.user_id = ?) DESC, m.joined_at, l.user_id, l.name`, row.group_id, row.id, row.user_id);
    type Share = NonNullable<OrderView['group']>['split'][number];
    const byUser = new Map<string, Share>();
    const names = new Map<string, string>();
    const count = new Map<string, number>();
    for (const l of lines) {
      if (names.has(l.user_id)) continue;
      const n = (count.get(l.user_name) ?? 0) + 1;
      count.set(l.user_name, n);
      names.set(l.user_id, n > 1 ? `${l.user_name} ${n}` : l.user_name);
    }
    for (const l of lines) {
      const entry: Share = byUser.get(l.user_id) ?? { user_id: l.user_id, name: names.get(l.user_id)!, items: [], subtotal: 0 };
      const line_total = l.unit_price * l.quantity;
      entry.items.push({ dish_id: l.dish_id, name: l.name, unit_price: l.unit_price, quantity: l.quantity, line_total });
      entry.subtotal += line_total;
      byUser.set(l.user_id, entry);
    }
    return { group_id: row.group_id, host_user_id: row.user_id, you_are_host: row.user_id === viewer.id, split: [...byUser.values()] };
  }

  // ---------------------------------------------------------------- cancel

  async cancel(user: User, orderId: string, reason?: string): Promise<OrderView> {
    const row = await this.orderRow(user, orderId);
    if (row.user_id !== user.id) {
      throw new DomainError('FORBIDDEN', 'Only the host of a group order can cancel it.', 'Ask the host to cancel it.');
    }
    const fresh = await this.materialize(row);
    if (!CANCELLABLE.includes(fresh.status)) {
      throw new DomainError('CANNOT_CANCEL', `Order ${fresh.id} is ${fresh.status} and can no longer be cancelled.`, 'Orders can be cancelled only before the restaurant starts preparing them (PLACED or ACCEPTED).');
    }
    const at = nowIso();
    const done = await tx(this.db, async () => {
      // Only cancel from the status we checked: if the simulator moved it on meanwhile, refuse.
      const res = await this.db.run("UPDATE orders SET status = 'CANCELLED', cancelled_at = ?, cancel_reason = ? WHERE id = ? AND status = ?", at, (reason ?? 'Cancelled by user').slice(0, 200), fresh.id, fresh.status);
      if (res.changes !== 1) return false;
      await this.db.run('INSERT INTO order_events (order_id,status,at) VALUES (?,?,?) ON CONFLICT DO NOTHING', fresh.id, 'CANCELLED', at);
      return true;
    });
    if (!done) {
      const now = await this.orderRow(user, fresh.id);
      throw new DomainError('CANNOT_CANCEL', `Order ${now.id} is ${now.status} and can no longer be cancelled.`, 'Orders can be cancelled only before the restaurant starts preparing them (PLACED or ACCEPTED).');
    }
    await this.notify(fresh, 'CANCELLED', at);
    return this.get(user, fresh.id);
  }

  // ---------------------------------------------------------------- simulator

  /**
   * Advances an order to whatever status its schedule says it should be in now, and returns the
   * current row. Runs on every read, so orders progress even where no background timer runs
   * (serverless); the timer in start() only makes live updates arrive without a read.
   */
  private async materialize(row: any, now = Date.now()): Promise<any> {
    if (row.status === 'DELIVERED' || row.status === 'CANCELLED') return row;
    const schedule = JSON.parse(row.schedule) as Record<OrderStatus, string>;
    const currentIdx = LIFECYCLE.indexOf(row.status);
    const due = LIFECYCLE.filter((s, i) => i > currentIdx && Date.parse(schedule[s]) <= now);
    if (!due.length) return row;
    const fired: OrderEvent[] = [];
    const current = await tx(this.db, async () => {
      const still = await this.db.get('SELECT * FROM orders WHERE id = ? FOR UPDATE', row.id);
      if (still.status !== row.status) return still; // someone else advanced or cancelled it
      for (const s of due) {
        const res = await this.db.run('INSERT INTO order_events (order_id,status,at) VALUES (?,?,?) ON CONFLICT DO NOTHING', row.id, s, schedule[s]);
        if (res.changes === 1) fired.push({ user_id: row.user_id, order_id: row.id, status: s, at: schedule[s] });
      }
      await this.db.run('UPDATE orders SET status = ? WHERE id = ?', due[due.length - 1], row.id);
      return { ...still, status: due[due.length - 1] };
    });
    for (const e of fired) await this.notify(row, e.status, e.at);
    return current;
  }

  /** Advances every active order (the local background timer). */
  async tick(): Promise<void> {
    const active = await this.db.all("SELECT * FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED')");
    for (const row of active) await this.materialize(row);
  }

  /** Advances the active orders one user can see (used by the live stream where no timer runs). */
  async tickFor(user: User): Promise<void> {
    const active = await this.db.all(`SELECT o.* FROM orders o WHERE ${OrderService.VISIBLE} AND o.status NOT IN ('DELIVERED','CANCELLED')`, user.id, user.id);
    for (const row of active) await this.materialize(row);
  }

  start(): void {
    if (this.timer) return;
    let running = false;
    this.timer = setInterval(() => {
      if (running) return;
      running = true;
      this.tick()
        .catch((e) => console.error('[simulator]', e))
        .finally(() => (running = false));
    }, config.simTickMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  // ---------------------------------------------------------------- memory (G2)

  /** "Your usual": the restaurant ordered from most often, with its most-ordered dishes. */
  async usual(user: User) {
    const top = await this.db.get("SELECT restaurant_id, COUNT(*) AS n, MAX(placed_at) AS last_at FROM orders WHERE user_id = ? AND status != 'CANCELLED' GROUP BY restaurant_id ORDER BY n DESC, last_at DESC LIMIT 1", user.id);
    if (!top) return null;
    const items = await this.db.all(`SELECT oi.dish_id, oi.name, SUM(oi.quantity) AS qty, COUNT(*) AS times FROM order_items oi JOIN orders o ON o.id = oi.order_id
        WHERE o.user_id = ? AND o.restaurant_id = ? AND o.status != 'CANCELLED' GROUP BY oi.dish_id, oi.name ORDER BY times DESC, qty DESC, oi.dish_id LIMIT 3`, user.id, top.restaurant_id);
    const last = await this.db.get("SELECT id FROM orders WHERE user_id = ? AND restaurant_id = ? AND status != 'CANCELLED' ORDER BY placed_at DESC LIMIT 1", user.id, top.restaurant_id);
    const lastItems = await this.db.all('SELECT dish_id, name, quantity FROM order_items WHERE order_id = ? ORDER BY dish_id', last.id);
    const r = this.catalog.restaurant(top.restaurant_id);
    // Offer the usual only if it can be ordered as it is: same city, delivers here, and every dish fits
    // the rules in force now (profile + this order's chat rules).
    const rules = await this.cart.rules(user);
    let reason: string | null = null;
    if (r.city !== user.city) reason = `${r.name} is in ${r.city}, and you are set to ${user.city}`;
    else if (!this.catalog.deliversTo(r, user)) reason = `${r.name} doesn't deliver to your address`;
    else {
      for (const it of lastItems) {
        let dish;
        try {
          dish = this.catalog.dish(it.dish_id);
        } catch {
          reason = `${it.name} is no longer on the menu`;
          break;
        }
        const v = checkDish(dish, rules);
        if (!v.allowed) {
          reason = v.violations.map((x) => x.message).join('; ');
          break;
        }
      }
    }
    return {
      restaurant_id: r.id,
      restaurant_name: r.name,
      orders_count: top.n,
      last_ordered_at: top.last_at,
      favourite_dishes: items.map((i) => ({ dish_id: i.dish_id, name: i.name, times_ordered: i.times })),
      last_order_items: lastItems,
      accepting_orders: this.catalog.acceptingOrders(r),
      fits_now: reason === null,
      not_offered_because: reason,
    };
  }
}
