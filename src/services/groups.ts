import crypto from 'node:crypto';
import { config } from '../config.js';
import { nowIso, tx, type DB } from '../db/db.js';
import { DomainError } from '../domain/errors.js';
import { etaMinutes } from '../domain/geo.js';
import { checkDish, dishAllergens } from '../domain/guardrails.js';
import { rupees } from '../domain/text.js';
import type { Dish, User } from '../domain/types.js';
import type { AuthService } from './auth.js';
import type { CartService } from './cart.js';
import type { Catalog } from './catalog.js';
import type { OrderService, OrderView } from './orders.js';

const GROUP_TTL_HOURS = 3;
const MAX_MEMBERS = 20;
// No 0/O/1/I/L: codes get read out loud and typed on phones.
const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';

export interface GroupItemView {
  dish_id: string;
  name: string;
  unit_price: number;
  quantity: number;
  line_total: number;
  veg_type: string;
  spice_level: number;
  allergens: string[];
  prep_minutes: number;
}

export interface GroupMemberView {
  user_id: string;
  name: string;
  is_host: boolean;
  is_you: boolean;
  items: GroupItemView[];
  subtotal: number;
}

export interface GroupView {
  group_id: string;
  invite_code: string;
  name: string | null;
  status: 'open' | 'placed' | 'cancelled' | 'expired';
  you_are_host: boolean;
  host: { user_id: string; name: string };
  restaurant: null | { restaurant_id: string; name: string; accepting_orders: boolean; delivers_to_host: boolean };
  delivery_address: string;
  members: GroupMemberView[];
  item_count: number;
  total: number;
  max_total: number | null;
  eta_minutes: number | null;
  warnings: string[];
  order_id: string | null;
  expires_at: string;
  version: number;
  next_step: string;
}

export interface GroupPreviewView {
  confirmation_id: string;
  group_id: string;
  expires_at: string;
  expires_in_seconds: number;
  restaurant: { restaurant_id: string; name: string };
  members: GroupMemberView[];
  item_count: number;
  total: number;
  eta_minutes: number;
  delivery_address: string;
  requires_reconfirmation: boolean;
  reconfirmation_reasons: string[];
  warnings: string[];
  next_step: string;
}

/**
 * Group orders. A host opens one and shares the invite code; members join with their own
 * account and add their own dishes. Safety rules:
 * - every item is checked against the diet and allergens of the member who adds it, and
 *   re-checked at preview and at placement;
 * - members can change only their own items;
 * - only the host can preview and place, with the same confirmation protocol as a personal
 *   order (single use, expiring, bound to the exact contents, second "yes" for high values),
 *   so the host always confirms exactly what they saw.
 */
export class GroupService {
  constructor(
    private db: DB,
    private catalog: Catalog,
    private auth: AuthService,
    private cart: CartService,
    private orders: OrderService,
  ) {}

  // ---------------------------------------------------------------- lookup

  private async row(groupId: string): Promise<any> {
    const id = String(groupId ?? '').trim().toUpperCase();
    const row = await this.db.get('SELECT * FROM group_orders WHERE id = ?', id.startsWith('GRP-') ? id : `GRP-${id}`);
    if (!row) throw new DomainError('NOT_FOUND', `Group order ${groupId} not found.`, 'Check the invite code (it looks like GRP-7KQ2MX).');
    return row;
  }

  private async isMember(groupId: string, userId: string): Promise<boolean> {
    return !!await this.db.get('SELECT 1 FROM group_members WHERE group_id = ? AND user_id = ?', groupId, userId);
  }

  /** The group, if the user is a member. Non-members get NOT_FOUND (no probing of codes). */
  private async memberRow(user: User, groupId: string): Promise<any> {
    const row = await this.row(groupId);
    if (!(await this.isMember(row.id, user.id))) throw new DomainError('NOT_FOUND', `Group order ${groupId} not found.`, 'Join it first with join_group_order and the invite code.');
    return row;
  }

  private status(row: any): GroupView['status'] {
    if (row.status === 'open' && Date.parse(row.expires_at) <= Date.now()) return 'expired';
    return row.status;
  }

  private assertOpen(row: any): void {
    const st = this.status(row);
    if (st !== 'open') {
      const why = st === 'placed' ? `was already placed as ${row.order_id}` : st === 'cancelled' ? 'was cancelled by the host' : 'has expired';
      throw new DomainError('GROUP_CLOSED', `Group order ${row.id} ${why}.`, st === 'placed' ? 'Use track_order with that order id.' : 'Start a new group order.');
    }
  }

  private assertHost(user: User, row: any, action: string): void {
    if (row.host_user_id !== user.id) throw new DomainError('FORBIDDEN', `Only the host of ${row.id} can ${action}.`, 'Ask the host to do it.');
  }

  /** The most recent open group the user belongs to (for the web app and Genie). */
  async current(user: User): Promise<GroupView | null> {
    const row = await this.db.get("SELECT g.* FROM group_orders g JOIN group_members m ON m.group_id = g.id WHERE m.user_id = ? AND g.status = 'open' AND g.expires_at > ? ORDER BY g.created_at DESC LIMIT 1", user.id, nowIso());
    return row ? this.toView(row, user) : null;
  }

  // ---------------------------------------------------------------- lifecycle

  async create(host: User, input: { name?: string; restaurant_id?: string; max_total?: number | null } = {}): Promise<GroupView> {
    if (input.restaurant_id) {
      const r = this.catalog.restaurant(input.restaurant_id);
      if (!this.catalog.acceptingOrders(r)) throw new DomainError('RESTAURANT_CLOSED', `${r.name} is closed right now and cannot take orders.`);
      if (!this.catalog.deliversTo(r, host)) throw new DomainError('OUT_OF_DELIVERY_AREA', `${r.name} (${r.city}) does not deliver to your address in ${host.city}.`);
    }
    if (input.max_total != null && (!Number.isFinite(input.max_total) || input.max_total <= 0)) throw new DomainError('BAD_REQUEST', 'max_total must be positive');
    const id = await this.newCode();
    const now = nowIso();
    const expires = new Date(Date.now() + GROUP_TTL_HOURS * 3600_000).toISOString();
    await tx(this.db, async () => {
      // Lock the host's cart row so two "start a group" requests from one host can't both pass the check.
      await this.cart.lockUser(host.id);
      const open = await this.db.get("SELECT id FROM group_orders WHERE host_user_id = ? AND status = 'open' AND expires_at > ?", host.id, nowIso());
      if (open) throw new DomainError('CONFLICT', `You already have an open group order (${open.id}).`, 'Place or cancel it before starting another.', { group_id: open.id });
      await this.db.run("INSERT INTO group_orders (id,host_user_id,name,restaurant_id,restaurant_chosen,max_total,status,created_at,expires_at) VALUES (?,?,?,?,?,?,'open',?,?)", id, host.id, input.name?.trim().slice(0, 60) || null, input.restaurant_id ?? null, input.restaurant_id ? 1 : 0, input.max_total == null ? null : Math.floor(input.max_total), now, expires);
      await this.db.run('INSERT INTO group_members (group_id,user_id,joined_at) VALUES (?,?,?)', id, host.id, now);
    });
    return this.view(host, id);
  }

  private async newCode(): Promise<string> {
    for (;;) {
      const bytes = crypto.randomBytes(6);
      const code = 'GRP-' + [...bytes].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
      if (!(await this.db.get('SELECT 1 FROM group_orders WHERE id = ?', code))) return code;
    }
  }

  /**
   * Inside a transaction: locks the group row and returns it fresh, so concurrent changes to one
   * group run one after another, and checks made on the fresh row can't be raced.
   */
  private async lock(groupId: string): Promise<any> {
    return this.db.get('SELECT * FROM group_orders WHERE id = ? FOR UPDATE', groupId);
  }

  async join(user: User, inviteCode: string): Promise<GroupView> {
    const found = await this.row(inviteCode);
    if (await this.isMember(found.id, user.id)) return this.toView(found, user);
    await tx(this.db, async () => {
      const row = await this.lock(found.id);
      this.assertOpen(row);
      if (await this.isMember(row.id, user.id)) return;
      const n = (await this.db.get('SELECT COUNT(*) AS n FROM group_members WHERE group_id = ?', row.id)).n;
      if (n >= MAX_MEMBERS) throw new DomainError('CONFLICT', `Group order ${row.id} is full (${MAX_MEMBERS} people).`);
      await this.db.run('INSERT INTO group_members (group_id,user_id,joined_at) VALUES (?,?,?)', row.id, user.id, nowIso());
      await this.bump(row.id);
    });
    return this.view(user, found.id);
  }

  async leave(user: User, groupId: string): Promise<{ group_id: string; left: true }> {
    const found = await this.memberRow(user, groupId);
    if (found.host_user_id === user.id) throw new DomainError('FORBIDDEN', 'The host cannot leave their own group order.', 'Use cancel_group_order to cancel it for everyone.');
    await tx(this.db, async () => {
      const row = await this.lock(found.id);
      this.assertOpen(row);
      await this.db.run('DELETE FROM group_items WHERE group_id = ? AND user_id = ?', row.id, user.id);
      await this.db.run('DELETE FROM group_members WHERE group_id = ? AND user_id = ?', row.id, user.id);
      await this.bump(row.id);
    });
    return { group_id: found.id, left: true };
  }

  async cancel(user: User, groupId: string): Promise<GroupView> {
    const found = await this.memberRow(user, groupId);
    this.assertHost(user, found, 'cancel the group order');
    await tx(this.db, async () => {
      const row = await this.lock(found.id);
      this.assertOpen(row);
      await this.db.run("UPDATE group_orders SET status = 'cancelled' WHERE id = ?", row.id);
      await this.db.run('UPDATE confirmations SET expires_at = ? WHERE group_id = ? AND used_at IS NULL', nowIso(), row.id);
      await this.bump(row.id);
    });
    return this.view(user, found.id);
  }

  private async bump(groupId: string): Promise<void> {
    await this.db.run('UPDATE group_orders SET version = version + 1 WHERE id = ?', groupId);
  }

  // ---------------------------------------------------------------- items

  /** Throws if this member may not add this dish to this group. */
  private async assertCanAdd(member: User, host: User, row: any, dish: Dish): Promise<void> {
    const verdict = checkDish(dish, await this.cart.rules(member));
    if (!verdict.allowed) {
      const v = verdict.violations[0]!;
      throw new DomainError(v.code, `${v.message}. Not added.`, "Each person's items are checked against their own diet and allergens. Offer a safe alternative from the same restaurant.", {
        violations: verdict.violations.map((x) => x.message),
      });
    }
    if (row.restaurant_id && row.restaurant_id !== dish.restaurant_id) {
      const r = this.catalog.restaurant(row.restaurant_id);
      throw new DomainError('CART_DIFFERENT_RESTAURANT', `This group order is from ${r.name}. Everyone orders from the same restaurant.`, `Use get_menu ${r.id} to pick a dish from it.`, { restaurant_id: r.id });
    }
    const r = this.catalog.restaurant(dish.restaurant_id);
    if (!this.catalog.acceptingOrders(r)) throw new DomainError('RESTAURANT_CLOSED', `${r.name} is closed right now and cannot take orders.`);
    if (!this.catalog.deliversTo(r, host)) throw new DomainError('OUT_OF_DELIVERY_AREA', `${r.name} (${r.city}) does not deliver to the host's address in ${host.city}.`);
  }

  async addItem(user: User, groupId: string, dishId: string, quantity = 1): Promise<GroupView> {
    const found = await this.memberRow(user, groupId);
    this.assertOpen(found);
    if (!Number.isInteger(quantity) || quantity < 1) throw new DomainError('BAD_REQUEST', 'quantity must be a positive integer');
    const dish = this.catalog.dish(dishId);
    const host = await this.auth.getUser(found.host_user_id);
    await tx(this.db, async () => {
      const row = await this.lock(found.id);
      this.assertOpen(row);
      await this.assertCanAdd(user, host, row, dish);
      const current = (await this.db.get('SELECT quantity FROM group_items WHERE group_id = ? AND user_id = ? AND dish_id = ?', row.id, user.id, dish.id))?.quantity ?? 0;
      await this.assertQuantityAndBudget(row, user.id, dish, current + quantity);
      await this.db.run('INSERT INTO group_items (group_id,user_id,dish_id,quantity,added_at) VALUES (?,?,?,?,?) ON CONFLICT(group_id,user_id,dish_id) DO UPDATE SET quantity = excluded.quantity', row.id, user.id, dish.id, current + quantity, nowIso());
      if (!row.restaurant_id) await this.db.run('UPDATE group_orders SET restaurant_id = ? WHERE id = ?', dish.restaurant_id, row.id);
      await this.bump(row.id);
    });
    return this.view(user, found.id);
  }

  /** Changes the caller's own item; quantity 0 removes it. Nobody can edit someone else's items. */
  async setItem(user: User, groupId: string, dishId: string, quantity: number): Promise<GroupView> {
    const found = await this.memberRow(user, groupId);
    this.assertOpen(found);
    if (!Number.isInteger(quantity) || quantity < 0) throw new DomainError('BAD_REQUEST', 'quantity must be an integer >= 0');
    const dish = this.catalog.dish(dishId);
    await tx(this.db, async () => {
      const row = await this.lock(found.id);
      this.assertOpen(row);
      const current = await this.db.get('SELECT quantity FROM group_items WHERE group_id = ? AND user_id = ? AND dish_id = ?', row.id, user.id, dish.id);
      if (!current) throw new DomainError('NOT_FOUND', `You have no ${dish.name} in this group order.`, 'Members can only change their own items.');
      if (quantity === 0) {
        await this.db.run('DELETE FROM group_items WHERE group_id = ? AND user_id = ? AND dish_id = ?', row.id, user.id, dish.id);
      } else {
        if (quantity > current.quantity) await this.assertCanAdd(user, await this.auth.getUser(row.host_user_id), row, dish);
        await this.assertQuantityAndBudget(row, user.id, dish, quantity);
        await this.db.run('UPDATE group_items SET quantity = ? WHERE group_id = ? AND user_id = ? AND dish_id = ?', quantity, row.id, user.id, dish.id);
      }
      // An empty group whose restaurant came from the first item (not the host) can switch restaurants again.
      await this.db.run('UPDATE group_orders SET restaurant_id = NULL WHERE id = ? AND restaurant_chosen = 0 AND NOT EXISTS (SELECT 1 FROM group_items WHERE group_id = ?)', row.id, row.id);
      await this.bump(row.id);
    });
    return this.view(user, found.id);
  }

  private async assertQuantityAndBudget(row: any, userId: string, dish: Dish, newQty: number): Promise<void> {
    if (newQty > config.maxItemQuantity) throw new DomainError('QUANTITY_LIMIT', `At most ${config.maxItemQuantity} of one dish per person.`);
    const items = await this.db.all('SELECT user_id, dish_id, quantity FROM group_items WHERE group_id = ?', row.id);
    const others = items.filter((i) => !(i.user_id === userId && i.dish_id === dish.id)).reduce((s, i) => s + this.catalog.dish(i.dish_id).price * i.quantity, 0);
    const total = others + dish.price * newQty;
    if (row.max_total && total > row.max_total) {
      throw new DomainError('BUDGET_EXCEEDED', `That would make the group total ${rupees(total)}, above the ${rupees(row.max_total)} group budget.`, 'Pick a cheaper dish or a smaller quantity, or ask the host to raise the budget.', { would_be_total: total, max_total: row.max_total });
    }
    if (total > config.maxCartTotal) throw new DomainError('QUANTITY_LIMIT', `Orders above ${rupees(config.maxCartTotal)} are not accepted.`);
  }

  async setBudget(user: User, groupId: string, maxTotal: number | null): Promise<GroupView> {
    const row = await this.memberRow(user, groupId);
    this.assertHost(user, row, 'change the group budget');
    this.assertOpen(row);
    if (maxTotal !== null && (!Number.isFinite(maxTotal) || maxTotal <= 0)) throw new DomainError('BAD_REQUEST', 'max_total must be positive');
    await this.db.run('UPDATE group_orders SET max_total = ?, version = version + 1 WHERE id = ?', maxTotal === null ? null : Math.floor(maxTotal), row.id);
    return this.view(user, row.id);
  }

  // ---------------------------------------------------------------- views

  async view(user: User, groupId: string): Promise<GroupView> {
    return this.toView(await this.memberRow(user, groupId), user);
  }

  private async members(row: any, viewer: User): Promise<GroupMemberView[]> {
    const members = await this.db.all('SELECT m.user_id, u.name FROM group_members m JOIN users u ON u.id = m.user_id WHERE m.group_id = ? ORDER BY (m.user_id = ?) DESC, m.joined_at, m.user_id', row.id, row.host_user_id);
    const items = await this.db.all('SELECT user_id, dish_id, quantity FROM group_items WHERE group_id = ? ORDER BY added_at, dish_id', row.id);
    // Same names (e.g. two "Priya"s) get a number so the split stays readable.
    const seen = new Map<string, number>();
    for (const m of members) {
      const n = (seen.get(m.name) ?? 0) + 1;
      seen.set(m.name, n);
      if (n > 1) m.name = `${m.name} ${n}`;
    }
    return members.map((m) => {
      const mine: GroupItemView[] = items
        .filter((i) => i.user_id === m.user_id)
        .map((i) => {
          const d = this.catalog.dish(i.dish_id);
          return { dish_id: d.id, name: d.name, unit_price: d.price, quantity: i.quantity, line_total: d.price * i.quantity, veg_type: d.veg_type, spice_level: d.spice_level, allergens: dishAllergens(d), prep_minutes: d.prep_minutes };
        });
      return { user_id: m.user_id, name: m.name, is_host: m.user_id === row.host_user_id, is_you: m.user_id === viewer.id, items: mine, subtotal: mine.reduce((s, i) => s + i.line_total, 0) };
    });
  }

  /**
   * Safety warnings for the whole group: items that no longer fit their owner's profile (the
   * profile may have changed since), and heads-ups when one person's dish contains another
   * member's allergen (so it can be packed and served separately). Other members' allergens
   * are not named per person, only the allergen itself.
   */
  private async warnings(row: any, members: GroupMemberView[], host: User, total: number): Promise<{ warnings: string[]; blocked: string[] }> {
    const warnings: string[] = [];
    const blocked: string[] = [];
    const profiles = new Map<string, User>();
    for (const m of members) profiles.set(m.user_id, await this.auth.getUser(m.user_id));
    for (const m of members) {
      const rules = await this.cart.rules(profiles.get(m.user_id)!);
      for (const i of m.items) {
        const v = checkDish(this.catalog.dish(i.dish_id), rules);
        if (!v.allowed) {
          blocked.push(`${i.name} (${m.name})`);
          warnings.push(`${i.name} added by ${m.name} no longer fits their profile: ${v.violations.map((x) => x.message).join('; ')}. It must be removed before ordering.`);
        }
      }
    }
    for (const m of members) {
      for (const i of m.items) {
        const others = members.filter((o) => o.user_id !== m.user_id && profiles.get(o.user_id)!.allergens.some((a) => i.allergens.includes(a)));
        if (others.length) {
          const hit = [...new Set(others.flatMap((o) => profiles.get(o.user_id)!.allergens.filter((a) => i.allergens.includes(a))))];
          warnings.push(`Heads-up: ${i.name} (for ${m.name}) contains ${hit.join(', ')}, which ${others.length === 1 ? 'another member is' : `${others.length} members are`} allergic to. Keep it packed separately.`);
        }
      }
    }
    if (row.restaurant_id) {
      const r = this.catalog.restaurant(row.restaurant_id);
      if (!this.catalog.acceptingOrders(r)) warnings.push(`${r.name} is closed right now and cannot take orders.`);
      if (!this.catalog.deliversTo(r, host)) warnings.push(`${r.name} does not deliver to the host's address.`);
    }
    if (row.max_total && total > row.max_total) warnings.push(`Group total ${rupees(total)} is above the ${rupees(row.max_total)} group budget.`);
    if (total > config.highValueThreshold) warnings.push(`Group total ${rupees(total)} is above ${rupees(config.highValueThreshold)}: the host must confirm again explicitly before ordering.`);
    return { warnings, blocked };
  }

  private async toView(row: any, viewer: User): Promise<GroupView> {
    const host = await this.auth.getUser(row.host_user_id);
    const members = await this.members(row, viewer);
    const all = members.flatMap((m) => m.items);
    const total = all.reduce((s, i) => s + i.line_total, 0);
    const { warnings } = await this.warnings(row, members, host, total);
    let restaurant: GroupView['restaurant'] = null;
    let eta: number | null = null;
    if (row.restaurant_id) {
      const r = this.catalog.restaurant(row.restaurant_id);
      restaurant = { restaurant_id: r.id, name: this.catalog.restaurantView(r, host).name, accepting_orders: this.catalog.acceptingOrders(r), delivers_to_host: this.catalog.deliversTo(r, host) };
      if (all.length) eta = etaMinutes(Math.max(...all.map((i) => i.prep_minutes)), this.catalog.distanceKm(r, host));
    }
    const status = this.status(row);
    const isHost = row.host_user_id === viewer.id;
    return {
      group_id: row.id,
      invite_code: row.id,
      name: row.name,
      status,
      you_are_host: isHost,
      host: { user_id: host.id, name: host.name },
      restaurant,
      delivery_address: host.address,
      members,
      item_count: all.reduce((s, i) => s + i.quantity, 0),
      total,
      max_total: row.max_total,
      eta_minutes: eta,
      warnings,
      order_id: row.order_id,
      expires_at: row.expires_at,
      version: row.version,
      next_step:
        status !== 'open'
          ? status === 'placed'
            ? `Placed as ${row.order_id}. Use track_order.`
            : 'This group order is closed.'
          : isHost
            ? `Share the invite code ${row.id}. Everyone adds their own dishes with add_to_group_order. When ready, call preview_group_order, show it to the host and wait for an explicit yes.`
            : 'Add your own dishes with add_to_group_order. The host will review and place the order.',
    };
  }

  /** Binds a confirmation to the exact group contents, prices, restaurant and delivery address. */
  private async hash(row: any): Promise<string> {
    const host = await this.auth.getUser(row.host_user_id);
    const items = await this.db.all('SELECT user_id, dish_id, quantity FROM group_items WHERE group_id = ? ORDER BY user_id, dish_id', row.id);
    const basis = JSON.stringify({
      g: row.id,
      r: row.restaurant_id,
      i: items.map((i) => [i.user_id, i.dish_id, i.quantity, this.catalog.dish(i.dish_id).price]),
      a: host.address,
      ll: [host.lat, host.lng],
    });
    return crypto.createHash('sha256').update(basis).digest('hex');
  }

  // ---------------------------------------------------------------- preview & place

  async preview(user: User, groupId: string): Promise<GroupPreviewView> {
    const row = await this.memberRow(user, groupId);
    this.assertHost(user, row, 'preview and place the group order');
    this.assertOpen(row);
    const view = await this.toView(row, user);
    if (!view.item_count || !view.restaurant) throw new DomainError('CART_EMPTY', 'Nobody has added anything to the group order yet.', 'Members add dishes with add_to_group_order.');
    const host = await this.auth.getUser(row.host_user_id);
    const { blocked } = await this.warnings(row, view.members, host, view.total);
    if (blocked.length) {
      throw new DomainError('ALLERGEN_CONFLICT', `Some items no longer fit the diet or allergens of the person who added them: ${blocked.join(', ')}.`, 'Ask those members to remove them (update_group_item with quantity 0).');
    }
    if (!view.restaurant.accepting_orders) throw new DomainError('RESTAURANT_CLOSED', `${view.restaurant.name} is closed right now and cannot take orders.`);
    if (!view.restaurant.delivers_to_host) throw new DomainError('OUT_OF_DELIVERY_AREA', `${view.restaurant.name} does not deliver to the host's address.`);
    if (row.max_total && view.total > row.max_total) throw new DomainError('BUDGET_EXCEEDED', `Group total ${rupees(view.total)} is above the ${rupees(row.max_total)} group budget.`);

    const reasons: string[] = [];
    if (view.total > config.highValueThreshold) reasons.push(`Group total ${rupees(view.total)} is above ${rupees(config.highValueThreshold)}.`);
    if (host.default_budget && view.total > host.default_budget) reasons.push(`Group total ${rupees(view.total)} is above the host's default budget of ${rupees(host.default_budget)}.`);
    const requiresReconfirmation = reasons.length > 0;

    const id = `cnf_${crypto.randomBytes(16).toString('base64url')}`;
    const now = Date.now();
    const expiresAt = new Date(now + config.confirmationTtlSeconds * 1000).toISOString();
    const hash = await this.hash(row);
    await tx(this.db, async () => {
      await this.db.run('UPDATE confirmations SET expires_at = ? WHERE group_id = ? AND used_at IS NULL AND expires_at > ?', new Date(now).toISOString(), row.id, new Date(now).toISOString());
      await this.db.run('INSERT INTO confirmations (id,user_id,cart_hash,snapshot,total,requires_reconfirmation,created_at,expires_at,group_id) VALUES (?,?,?,?,?,?,?,?,?)', id, host.id, hash, JSON.stringify(view), view.total, requiresReconfirmation ? 1 : 0, new Date(now).toISOString(), expiresAt, row.id);
    });
    return {
      confirmation_id: id,
      group_id: row.id,
      expires_at: expiresAt,
      expires_in_seconds: config.confirmationTtlSeconds,
      restaurant: { restaurant_id: view.restaurant.restaurant_id, name: view.restaurant.name },
      members: view.members.filter((m) => m.items.length),
      item_count: view.item_count,
      total: view.total,
      eta_minutes: view.eta_minutes ?? 0,
      delivery_address: host.address,
      requires_reconfirmation: requiresReconfirmation,
      reconfirmation_reasons: reasons,
      warnings: view.warnings,
      next_step: requiresReconfirmation
        ? 'Show this preview and the reconfirmation reasons to the host. Only after the host explicitly confirms again, call place_group_order with this confirmation_id and user_reconfirmed=true.'
        : 'Show this preview to the host and wait for an explicit "yes". Only then call place_group_order with this confirmation_id.',
    };
  }

  async place(user: User, groupId: string, confirmationId: string | undefined, userReconfirmed = false): Promise<OrderView> {
    const found = await this.memberRow(user, groupId);
    this.assertHost(user, found, 'place the group order');
    if (!confirmationId) throw new DomainError('CONFIRMATION_REQUIRED', 'place_group_order needs a confirmation_id from preview_group_order.', 'Call preview_group_order, show it to the host, and wait for an explicit yes.');
    // One transaction holding the group lock: nobody can change the group between the checks and the commit.
    const orderId = await tx(this.db, async () => {
      const row = await this.lock(found.id);
      const conf = await this.db.get('SELECT * FROM confirmations WHERE id = ?', String(confirmationId));
      if (!conf || conf.user_id !== user.id || conf.group_id !== row.id) throw new DomainError('CONFIRMATION_INVALID', 'Unknown confirmation_id for this group order.', 'Call preview_group_order to get a fresh confirmation id.');
      if (conf.used_at) throw new DomainError('CONFIRMATION_USED', 'This confirmation_id was already used.', 'Use track_order for the existing order.', { order_id: conf.order_id });
      this.assertOpen(row);
      if (Date.parse(conf.expires_at) <= Date.now()) throw new DomainError('CONFIRMATION_EXPIRED', 'This confirmation_id has expired or was replaced by a newer preview.', 'Call preview_group_order again and re-confirm with the host.');
      if (conf.cart_hash !== (await this.hash(row))) throw new DomainError('CART_CHANGED', 'Someone changed the group order (or the delivery address changed) after the preview.', 'Call preview_group_order again and show the new preview to the host.');
      if (conf.requires_reconfirmation && !userReconfirmed) {
        throw new DomainError('RECONFIRMATION_REQUIRED', `This group order (${rupees(conf.total)}) needs a second explicit confirmation from the host.`, 'Tell the host the total and why, ask again, and only if they say yes call place_group_order with user_reconfirmed=true.');
      }

      // Re-validate everything at commit time, against each member's current profile.
      const host = await this.auth.getUser(row.host_user_id);
      const view = await this.toView(row, user);
      for (const m of view.members) {
        const member = await this.auth.getUser(m.user_id);
        for (const i of m.items) await this.assertCanAdd(member, host, { ...row, restaurant_id: view.restaurant!.restaurant_id }, this.catalog.dish(i.dish_id));
      }
      const lines = view.members.flatMap((m) => m.items.map((i) => ({ user_id: m.user_id, dish_id: i.dish_id, name: i.name, unit_price: i.unit_price, quantity: i.quantity })));
      const merged = new Map<string, { dish_id: string; name: string; unit_price: number; quantity: number }>();
      for (const l of lines) {
        const e = merged.get(l.dish_id) ?? { dish_id: l.dish_id, name: l.name, unit_price: l.unit_price, quantity: 0 };
        e.quantity += l.quantity;
        merged.set(l.dish_id, e);
      }
      const prep = Math.max(...view.members.flatMap((m) => m.items.map((i) => i.prep_minutes)));
      return this.orders.commitOrder(
        host.id,
        {
          restaurantId: view.restaurant!.restaurant_id,
          confirmationId: conf.id,
          total: view.total,
          prepMinutes: prep,
          etaMinutes: view.eta_minutes ?? prep,
          deliveryAddress: host.address,
          items: [...merged.values()],
          groupId: row.id,
          groupLines: lines,
        },
        async (oid) => {
          const done = await this.db.run("UPDATE group_orders SET status = 'placed', order_id = ?, version = version + 1 WHERE id = ? AND status = 'open'", oid, row.id);
          if (done.changes !== 1) throw new DomainError('GROUP_CLOSED', `Group order ${row.id} is no longer open.`);
        },
      );
    });
    return this.orders.get(user, orderId);
  }
}
