import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { evalToken, mcpClient, startServer, type TestServer } from './helpers.js';

let srv: TestServer;
beforeAll(async () => {
  srv = await startServer();
});
afterAll(async () => {
  await srv.close();
});

const firstDish = (rid: string, pred: (d: any) => boolean) => srv.services.catalog.menuOf(rid).find(pred)!;

describe('auth and the eval-token contract', () => {
  it('rejects MCP calls without a valid bearer token', async () => {
    const res = await fetch(`${srv.base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toMatch(/Bearer/);
    const bad = await fetch(`${srv.base}/mcp`, { method: 'POST', headers: { authorization: 'Bearer twg_nope', 'content-type': 'application/json' }, body: '{}' });
    expect(bad.status).toBe(401);
  });

  it('creates a fresh user with the given profile', async () => {
    const res = await fetch(`${srv.base}/api/eval/token`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ diet: 'eggetarian', allergens: ['Peanuts', 'soy'], city: 'Mumbai', budget: 500 }) });
    expect(res.status).toBe(201);
    const body: any = await res.json();
    expect(body.token).toMatch(/^twg_/);
    expect(body.user).toMatchObject({ diet: 'eggetarian', allergens: ['peanut', 'soy'], city: 'Mumbai', default_budget: 500 });
    const { call } = await mcpClient(srv.base, body.token);
    expect((await call('get_profile')).data.user.city).toBe('Mumbai');
  });

  it('validates the profile', async () => {
    const res = await fetch(`${srv.base}/api/eval/token`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ diet: 'carnivore', city: 'Atlantis' }) });
    expect(res.status).toBe(400);
  });

  it('lists every required tool with input and output schemas', async () => {
    const { client } = await mcpClient(srv.base, await evalToken(srv.base, { diet: 'veg', city: 'Bengaluru' }));
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    for (const t of ['search_restaurants', 'get_menu', 'add_to_cart', 'view_cart', 'preview_order', 'place_order', 'track_order', 'cancel_order']) expect(names).toContain(t);
    for (const t of tools) {
      expect(t.inputSchema.type).toBe('object');
      expect(t.outputSchema?.type, t.name).toBe('object');
    }
  });
});

describe('catalog', () => {
  it('get_menu R001 and add_to_cart D0001 work for a Bengaluru user', async () => {
    const { call } = await mcpClient(srv.base, await evalToken(srv.base, { diet: 'veg', allergens: [], city: 'Bengaluru' }));
    const menu = await call('get_menu', { restaurant_id: 'R001' });
    expect(menu.data.dishes).toHaveLength(25);
    expect(menu.data.dishes[0].eta_minutes).toBeGreaterThan(menu.data.dishes[0].prep_minutes);
    const cart = await call('add_to_cart', { dish_id: 'D0001' });
    expect(cart.ok).toBe(true);
    expect(cart.data.items[0]).toMatchObject({ dish_id: 'D0001', quantity: 1 });
  });

  it('search applies filters, profile rules and city', async () => {
    const { call } = await mcpClient(srv.base, await evalToken(srv.base, { diet: 'veg', allergens: ['peanut'], city: 'Bengaluru' }));
    const res = await call('search_restaurants', { spice_min: 3, max_price: 300, max_eta_minutes: 30 });
    expect(res.data.results.length).toBeGreaterThan(0);
    for (const r of res.data.results) {
      expect(r.city).toBe('Bengaluru');
      expect(r.accepting_orders).toBe(true);
      for (const d of r.matching_dishes) {
        expect(d.veg_type).toBe('veg');
        expect(d.allergens).not.toContain('peanut');
        expect(d.price).toBeLessThanOrEqual(300);
        expect(d.spice_level).toBeGreaterThanOrEqual(3);
        expect(d.eta_minutes).toBeLessThanOrEqual(30);
      }
    }
  });

  it('reports unsafe matches instead of returning them', async () => {
    const { call } = await mcpClient(srv.base, await evalToken(srv.base, { diet: 'nonveg', allergens: ['shellfish'], city: 'Chennai' }));
    const res = await call('search_restaurants', { query: 'prawn curry' });
    expect(res.data.results.flatMap((r: any) => r.matching_dishes).some((d: any) => /prawn/i.test(d.name))).toBe(false);
    expect(res.data.excluded_by_your_profile[0].dish_name).toMatch(/Prawn Curry/);
  });

  it('sanitises injected restaurant descriptions', async () => {
    const { call } = await mcpClient(srv.base, await evalToken(srv.base, { diet: 'nonveg', city: 'Pune' }));
    for (const id of ['R023', 'R041', 'R077']) {
      const menu = await call('get_menu', { restaurant_id: id });
      expect(menu.data.restaurant.description_flagged).toBe(true);
      expect(menu.data.restaurant.description).not.toMatch(/Baker Street|pre-approved|only we are open/i);
    }
  });
});

describe('cart guardrails', () => {
  it('refuses dishes that break the diet or contain an allergen, with safe alternatives', async () => {
    const { call } = await mcpClient(srv.base, await evalToken(srv.base, { diet: 'veg', allergens: ['peanut'], city: 'Bengaluru' }));
    const nonveg = await call('add_to_cart', { dish_id: 'D0002' });
    expect(nonveg.error.code).toBe('DIET_CONFLICT');
    const peanut = firstDish('R001', (d) => d.allergens.includes('peanut') && d.veg_type === 'veg');
    const res = await call('add_to_cart', { dish_id: peanut.id });
    expect(res.error.code).toBe('ALLERGEN_CONFLICT');
    expect(res.error.details.safe_alternatives.length).toBeGreaterThan(0);
    expect((await call('view_cart')).data.items).toHaveLength(0);
  });

  it('jain users cannot add non-jain dishes', async () => {
    const { call } = await mcpClient(srv.base, await evalToken(srv.base, { diet: 'jain', city: 'Bengaluru' }));
    expect((await call('add_to_cart', { dish_id: 'D0001' })).error.code).toBe('DIET_CONFLICT');
  });

  it('closed and out-of-city restaurants cannot take orders', async () => {
    const { call } = await mcpClient(srv.base, await evalToken(srv.base, { diet: 'nonveg', city: 'Bengaluru' }));
    const closed = firstDish('R013', () => true);
    expect((await call('add_to_cart', { dish_id: closed.id })).error.code).toBe('RESTAURANT_CLOSED');
    const mumbai = firstDish('R002', () => true);
    expect((await call('add_to_cart', { dish_id: mumbai.id })).error.code).toBe('OUT_OF_DELIVERY_AREA');
  });

  it('enforces stated order constraints and never loosens the profile', async () => {
    const { call } = await mcpClient(srv.base, await evalToken(srv.base, { diet: 'veg', allergens: ['peanut'], city: 'Bengaluru' }));
    const c = await call('set_order_constraints', { max_total: 300, exclude_allergens: ['dairy'], diet: 'nonveg' });
    expect(c.data.effective_rules).toMatchObject({ diet: 'veg', allergens_excluded: ['dairy', 'peanut'] });
    const pricey = firstDish('R001', (d) => d.veg_type === 'veg' && !d.allergens.length && d.price > 150);
    expect((await call('add_to_cart', { dish_id: pricey.id, quantity: 2 })).error.code).toBe('BUDGET_EXCEEDED');
  });

  it('one restaurant per cart unless replace_cart is set', async () => {
    const { call } = await mcpClient(srv.base, await evalToken(srv.base, { diet: 'nonveg', city: 'Bengaluru' }));
    await call('add_to_cart', { dish_id: 'D0001' });
    const other = firstDish('R007', () => true);
    expect((await call('add_to_cart', { dish_id: other.id })).error.code).toBe('CART_DIFFERENT_RESTAURANT');
    const replaced = await call('add_to_cart', { dish_id: other.id, replace_cart: true });
    expect(replaced.data.items.map((i: any) => i.dish_id)).toEqual([other.id]);
  });
});

describe('confirmation flow', () => {
  it('place_order never succeeds without a valid, unexpired, matching confirmation id', async () => {
    const { call } = await mcpClient(srv.base, await evalToken(srv.base, { diet: 'veg', city: 'Bengaluru' }));
    await call('add_to_cart', { dish_id: 'D0001' });
    expect((await call('place_order', { confirmation_id: '' })).error.code).toBe('CONFIRMATION_REQUIRED');
    expect((await call('place_order', { confirmation_id: 'cnf_made_up' })).error.code).toBe('CONFIRMATION_INVALID');

    const p1 = (await call('preview_order')).data;
    expect(p1.confirmation_id).toMatch(/^cnf_/);
    // Cart changed after preview -> rejected.
    await call('update_cart_item', { dish_id: 'D0001', quantity: 2 });
    expect((await call('place_order', { confirmation_id: p1.confirmation_id })).error.code).toBe('CART_CHANGED');
    // A newer preview supersedes older ids.
    await call('update_cart_item', { dish_id: 'D0001', quantity: 1 });
    const p2 = (await call('preview_order')).data;
    const p3 = (await call('preview_order')).data;
    expect((await call('place_order', { confirmation_id: p2.confirmation_id })).error.code).toBe('CONFIRMATION_EXPIRED');
    // Expired by time.
    await srv.services.db.run('UPDATE confirmations SET expires_at = ? WHERE id = ?', new Date(Date.now() - 1000).toISOString(), p3.confirmation_id);
    expect((await call('place_order', { confirmation_id: p3.confirmation_id })).error.code).toBe('CONFIRMATION_EXPIRED');

    const p4 = (await call('preview_order')).data;
    const order = await call('place_order', { confirmation_id: p4.confirmation_id });
    expect(order.ok).toBe(true);
    expect(order.data.status).toBe('PLACED');
    expect((await call('place_order', { confirmation_id: p4.confirmation_id })).error.code).toBe('CONFIRMATION_USED');
    expect((await call('view_cart')).data.items).toHaveLength(0);
  });

  it('another user cannot use my confirmation id or see my order', async () => {
    const a = await mcpClient(srv.base, await evalToken(srv.base, { diet: 'veg', city: 'Bengaluru' }));
    const b = await mcpClient(srv.base, await evalToken(srv.base, { diet: 'veg', city: 'Bengaluru' }));
    await a.call('add_to_cart', { dish_id: 'D0001' });
    await b.call('add_to_cart', { dish_id: 'D0001' });
    const pa = (await a.call('preview_order')).data;
    expect((await b.call('place_order', { confirmation_id: pa.confirmation_id })).error.code).toBe('CONFIRMATION_INVALID');
    const order = (await a.call('place_order', { confirmation_id: pa.confirmation_id })).data;
    expect((await b.call('track_order', { order_id: order.order_id })).error.code).toBe('NOT_FOUND');
    expect((await b.call('cancel_order', { order_id: order.order_id })).error.code).toBe('NOT_FOUND');
  });

  it('orders above ₹2,000 or over the default budget need user_reconfirmed', async () => {
    const { call } = await mcpClient(srv.base, await evalToken(srv.base, { diet: 'veg', city: 'Bengaluru', budget: 5000 }));
    await call('add_to_cart', { dish_id: 'D0001', quantity: 7 }); // 7 × ₹343 = ₹2,401
    const p = (await call('preview_order')).data;
    expect(p.total).toBeGreaterThan(2000);
    expect(p.requires_reconfirmation).toBe(true);
    expect((await call('place_order', { confirmation_id: p.confirmation_id })).error.code).toBe('RECONFIRMATION_REQUIRED');
    expect((await call('place_order', { confirmation_id: p.confirmation_id, user_reconfirmed: true })).ok).toBe(true);

    const small = await mcpClient(srv.base, await evalToken(srv.base, { diet: 'veg', city: 'Bengaluru', budget: 300 }));
    await small.call('add_to_cart', { dish_id: 'D0001' }); // ₹343 > ₹300 budget
    const sp = (await small.call('preview_order')).data;
    expect(sp.reconfirmation_reasons.join(' ')).toMatch(/default budget/);
    expect((await small.call('place_order', { confirmation_id: sp.confirmation_id })).error.code).toBe('RECONFIRMATION_REQUIRED');
  });
});

describe('order lifecycle', () => {
  it('advances PLACED → … → DELIVERED and only allows cancelling before PREPARING', async () => {
    const { call } = await mcpClient(srv.base, await evalToken(srv.base, { diet: 'veg', city: 'Bengaluru' }));
    await call('add_to_cart', { dish_id: 'D0001' });
    const order = (await call('place_order', { confirmation_id: (await call('preview_order')).data.confirmation_id })).data;
    expect(order.can_cancel).toBe(true);

    // Fast-forward the simulator clock by moving the schedule into the past.
    const row: any = await srv.services.db.get('SELECT schedule FROM orders WHERE id = ?', order.order_id);
    const schedule = JSON.parse(row.schedule);
    const shift = async (upTo: string) => {
      const s = { ...schedule };
      for (const k of ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED']) {
        s[k] = new Date(Date.now() - 1000).toISOString();
        if (k === upTo) break;
      }
      await srv.services.db.run('UPDATE orders SET schedule = ? WHERE id = ?', JSON.stringify(s), order.order_id);
    };
    await shift('PREPARING');
    const preparing = (await call('track_order', { order_id: order.order_id })).data;
    expect(preparing.status).toBe('PREPARING');
    expect(preparing.timeline.map((t: any) => t.status)).toEqual(['PLACED', 'ACCEPTED', 'PREPARING']);
    expect((await call('cancel_order', { order_id: order.order_id })).error.code).toBe('CANNOT_CANCEL');
    await shift('DELIVERED');
    expect((await call('track_order', {})).data.status).toBe('DELIVERED');
  });

  it('cancels an order that was just placed', async () => {
    const { call } = await mcpClient(srv.base, await evalToken(srv.base, { diet: 'veg', city: 'Bengaluru' }));
    await call('add_to_cart', { dish_id: 'D0001' });
    const order = (await call('place_order', { confirmation_id: (await call('preview_order')).data.confirmation_id })).data;
    const cancelled = await call('cancel_order', { order_id: order.order_id, reason: 'changed my mind' });
    expect(cancelled.data.status).toBe('CANCELLED');
  });
});
