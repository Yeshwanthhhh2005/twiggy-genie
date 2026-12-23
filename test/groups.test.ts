import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { evalToken, mcpClient, startServer, type TestServer } from './helpers.js';

let srv: TestServer;
beforeAll(async () => {
  srv = await startServer();
});
afterAll(async () => {
  await srv.close();
});

type Call = Awaited<ReturnType<typeof mcpClient>>['call'];

async function person(profile: Record<string, unknown>): Promise<Call> {
  const token = await evalToken(srv.base, { city: 'Bengaluru', ...profile });
  return (await mcpClient(srv.base, token)).call;
}

/** Host (veg, peanut allergy) + member A (nonveg) + member B (veg, gluten allergy). */
async function group(opts: Record<string, unknown> = {}) {
  const host = await person({ diet: 'veg', allergens: ['peanut'], budget: 5000 });
  const a = await person({ diet: 'nonveg', allergens: [] });
  const b = await person({ diet: 'veg', allergens: ['gluten'] });
  const created = await host('create_group_order', { name: 'Friday lunch', ...opts });
  expect(created.ok).toBe(true);
  const code = created.data.invite_code as string;
  expect(code).toMatch(/^GRP-[2-9A-HJ-NP-Z]{6}$/);
  expect((await a('join_group_order', { invite_code: code })).ok).toBe(true);
  expect((await b('join_group_order', { invite_code: code.toLowerCase() })).ok).toBe(true); // codes are case-insensitive
  return { host, a, b, code };
}

describe('group orders over MCP', () => {
  it('checks each item against the diet and allergens of the person who adds it', async () => {
    const { host, a, b, code } = await group();
    // Member A eats meat: allowed for A, even though the host is vegetarian.
    expect((await a('add_to_group_order', { group_id: code, dish_id: 'D0002' })).ok).toBe(true);
    // The host is vegetarian: the same dish is refused for the host.
    expect((await host('add_to_group_order', { group_id: code, dish_id: 'D0002' })).error.code).toBe('DIET_CONFLICT');
    // Member B is allergic to gluten: Rava Upma is refused for B.
    expect((await b('add_to_group_order', { group_id: code, dish_id: 'D0003' })).error.code).toBe('ALLERGEN_CONFLICT');
    // Member A can have Lemon Rice (peanut); the host is allergic, so the group gets a heads-up.
    const v = await a('add_to_group_order', { group_id: code, dish_id: 'D0010' });
    expect(v.ok).toBe(true);
    expect(v.data.warnings.join(' ')).toMatch(/Lemon Rice .*contains peanut, which another member is allergic to/);
    // Other restaurants are refused: one group, one restaurant.
    expect((await b('add_to_group_order', { group_id: code, dish_id: 'D0151' })).error.code).toBe('CART_DIFFERENT_RESTAURANT');
  });

  it('members can change only their own items, and only the host can preview, place or cancel', async () => {
    const { host, a, b, code } = await group();
    await a('add_to_group_order', { group_id: code, dish_id: 'D0001' });
    expect((await b('update_group_item', { group_id: code, dish_id: 'D0001', quantity: 0 })).error.code).toBe('NOT_FOUND');
    expect((await a('preview_group_order', { group_id: code })).error.code).toBe('FORBIDDEN');
    expect((await a('cancel_group_order', { group_id: code })).error.code).toBe('FORBIDDEN');
    expect((await a('place_group_order', { group_id: code, confirmation_id: 'cnf_x' })).error.code).toBe('FORBIDDEN');
    const p = await host('preview_group_order', { group_id: code });
    expect(p.ok).toBe(true);
    // Even with the real confirmation id, a member cannot place it.
    expect((await a('place_group_order', { group_id: code, confirmation_id: p.data.confirmation_id })).error.code).toBe('FORBIDDEN');
  });

  it('outsiders cannot see or touch a group without joining', async () => {
    const { code } = await group();
    const stranger = await person({ diet: 'veg', allergens: [] });
    expect((await stranger('view_group_order', { group_id: code })).error.code).toBe('NOT_FOUND');
    expect((await stranger('add_to_group_order', { group_id: code, dish_id: 'D0001' })).error.code).toBe('NOT_FOUND');
    expect((await stranger('join_group_order', { invite_code: 'GRP-ZZZZZZ' })).error.code).toBe('NOT_FOUND');
  });

  it('the host confirms exactly what they previewed: any change after the preview invalidates it', async () => {
    const { host, a, b, code } = await group();
    await a('add_to_group_order', { group_id: code, dish_id: 'D0001' });
    await b('add_to_group_order', { group_id: code, dish_id: 'D0005' });
    expect((await host('place_group_order', { group_id: code, confirmation_id: '' })).error.code).toBe('CONFIRMATION_REQUIRED');
    const p1 = await host('preview_group_order', { group_id: code });
    expect(p1.data.total).toBe(343 + 286);
    await b('update_group_item', { group_id: code, dish_id: 'D0005', quantity: 2 });
    expect((await host('place_group_order', { group_id: code, confirmation_id: p1.data.confirmation_id })).error.code).toBe('CART_CHANGED');
    const p2 = await host('preview_group_order', { group_id: code });
    // A personal-order confirmation can't be used for the group, and vice versa.
    expect((await host('place_order', { confirmation_id: p2.data.confirmation_id })).error.code).toBe('CONFIRMATION_INVALID');
    const placed = await host('place_group_order', { group_id: code, confirmation_id: p2.data.confirmation_id });
    expect(placed.ok).toBe(true);
    expect(placed.data.total).toBe(343 + 2 * 286);
    expect(placed.data.group.split.map((s: any) => s.subtotal).sort()).toEqual([343, 572]);
    expect((await host('place_group_order', { group_id: code, confirmation_id: p2.data.confirmation_id })).error.code).toBe('CONFIRMATION_USED');
    // Members can track the order, but only the host can cancel it.
    const tracked = await b('track_order', { order_id: placed.data.order_id });
    expect(tracked.ok).toBe(true);
    expect(tracked.data.group.you_are_host).toBe(false);
    expect(tracked.data.can_cancel).toBe(false);
    expect((await b('cancel_order', { order_id: placed.data.order_id })).error.code).toBe('FORBIDDEN');
    // The group is closed now.
    expect((await a('add_to_group_order', { group_id: code, dish_id: 'D0001' })).error.code).toBe('GROUP_CLOSED');
  });

  it('enforces the group budget and asks the host twice above ₹2,000', async () => {
    const capped = await group({ max_total: 700 });
    await capped.a('add_to_group_order', { group_id: capped.code, dish_id: 'D0001' });
    const over = await capped.b('add_to_group_order', { group_id: capped.code, dish_id: 'D0006', quantity: 2 });
    expect(over.error.code).toBe('BUDGET_EXCEEDED');

    const big = await group();
    await big.a('add_to_group_order', { group_id: big.code, dish_id: 'D0001', quantity: 4 });
    await big.b('add_to_group_order', { group_id: big.code, dish_id: 'D0006', quantity: 3 });
    const p = await big.host('preview_group_order', { group_id: big.code });
    expect(p.data.total).toBeGreaterThan(2000);
    expect(p.data.requires_reconfirmation).toBe(true);
    expect((await big.host('place_group_order', { group_id: big.code, confirmation_id: p.data.confirmation_id })).error.code).toBe('RECONFIRMATION_REQUIRED');
    expect((await big.host('place_group_order', { group_id: big.code, confirmation_id: p.data.confirmation_id, user_reconfirmed: true })).ok).toBe(true);
  });

  it('a member can leave (taking their items), the host can cancel, and a cancelled group is closed', async () => {
    const { host, a, b, code } = await group();
    await a('add_to_group_order', { group_id: code, dish_id: 'D0001' });
    await b('add_to_group_order', { group_id: code, dish_id: 'D0005' });
    expect((await b('leave_group_order', { group_id: code })).ok).toBe(true);
    const v = await host('view_group_order', {});
    expect(v.data.members).toHaveLength(2);
    expect(v.data.total).toBe(343);
    expect((await host('leave_group_order', { group_id: code })).error.code).toBe('FORBIDDEN');
    expect((await host('create_group_order', {})).error.code).toBe('CONFLICT'); // one open group per host
    expect((await host('cancel_group_order', { group_id: code })).data.status).toBe('cancelled');
    expect((await a('add_to_group_order', { group_id: code, dish_id: 'D0001' })).error.code).toBe('GROUP_CLOSED');
    expect((await host('create_group_order', {})).ok).toBe(true);
  });
});
