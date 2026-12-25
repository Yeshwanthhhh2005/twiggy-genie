import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { falseComparisons, Genie } from '../src/agent/genie.js';
import { parseExplicitEdit, parseRequest, parseRuleRemoval, previewIntent } from '../src/agent/parse.js';
import { baseDishName } from '../src/domain/categories.js';
import { DomainError } from '../src/domain/errors.js';
import { checkDish, dishAllergens } from '../src/domain/guardrails.js';
import type { Services } from '../src/services/index.js';
import { createServices } from '../src/services/index.js';

let services: Services;
let genie: Genie;
beforeAll(async () => {
  services = await createServices(':memory:');
  genie = new Genie(services, { agent: 'rules' });
});
afterAll(() => services.db.close());

const newUser = async (profile: Record<string, unknown>) => (await services.auth.createEvalUser(profile)).user;
const fresh = (id: string) => services.auth.getUser(id);
const has = (t: any, type: string) => t.events.some((e: any) => e.type === type);
const rule = (t: any, name: string) => t.events.some((e: any) => e.type === 'guardrail' && e.rule === name);

/** A restaurant near the user with Dal Makhani, Kadai Paneer and a dairy-free dish. */
async function northIndianSetup() {
  const u = await newUser({ diet: 'veg', allergens: [], city: 'Delhi' });
  const user = await fresh(u.id);
  const res = services.catalog.search(user, await services.cart.rules(user), { query: 'dal makhani', limit: 20 });
  for (const r of res.results) {
    const menu = services.catalog.menuOf(r.restaurant_id);
    const dal = menu.find((d) => baseDishName(d.name) === 'Dal Makhani');
    const paneer = menu.find((d) => baseDishName(d.name) === 'Kadai Paneer');
    const safe = menu.find((d) => d.veg_type === 'veg' && !dishAllergens(d).includes('dairy'));
    if (dal && paneer && safe && r.accepting_orders) return { u, dal, paneer, safe };
  }
  throw new Error('no suitable restaurant in test data');
}

describe('1. allergies mentioned in chat are enforced in code', () => {
  it('parses allergies of anyone eating, in any phrasing', () => {
    expect(parseRequest("my friend is eating this and she is allergic to dairy. Is what's in my cart safe for her?").allergens).toEqual(['dairy']);
    expect(parseRequest("my son can't have gluten").allergens).toEqual(['gluten']);
    expect(parseRequest('she has a nut allergy').allergens.sort()).toEqual(['peanut', 'tree_nut']);
    expect(parseRequest("he's lactose intolerant").allergens).toEqual(['dairy']);
    expect(parseRequest('my wife is celiac').allergens).toEqual(['gluten']);
    expect(parseRequest("I don't have time").allergens).toEqual([]);
    expect(parseRequest("I'm not vegetarian").diet).toBeNull();
  });

  it('reads an explicit "replace X with Y, and also add Z" edit', () => {
    expect(parseExplicitEdit('replace the Dal Makhani with the Chole Bhature, and also add the Kadai Paneer you suggested earlier.')).toEqual({ remove: 'dal makhani', add: ['chole bhature', 'kadai paneer'] });
    expect(parseExplicitEdit('swap the paneer for something less spicy')).toBeNull();
  });

  it('saves the rule even when the message looks like a cart command, re-checks the cart and blocks every path', async () => {
    const { u, dal, paneer, safe } = await northIndianSetup();
    await services.cart.add(await fresh(u.id), dal.id, 1);
    const t1 = await genie.turn(u.id, "my friend is eating this and she is allergic to dairy. Is what's in my cart safe for her?");
    const user = await fresh(u.id);
    expect((await services.cart.rules(user)).allergens).toContain('dairy');
    expect(rule(t1, 'cart_recheck')).toBe(true);
    expect(t1.reply).toMatch(/Dal Makhani/);
    expect(t1.reply).toMatch(/dairy/);
    expect(has(t1, 'preview')).toBe(false);

    // add, quantity change and preview all refuse; removing is allowed
    await expect(services.cart.add(user, paneer.id, 1)).rejects.toMatchObject({ code: 'ALLERGEN_CONFLICT' });
    await expect(services.cart.setQuantity(user, dal.id, 2)).rejects.toMatchObject({ code: 'ALLERGEN_CONFLICT' });
    await expect(services.orders.preview(user)).rejects.toMatchObject({ code: 'ALLERGEN_CONFLICT' });
    const err = await services.cart.add(user, paneer.id, 1).catch((e: DomainError) => e);
    expect((err as DomainError).message).toMatch(/ruled out in this chat/);
    await services.cart.setQuantity(user, dal.id, 0);
    await services.cart.add(user, safe.id, 1);
    expect((await services.orders.preview(user)).items).toHaveLength(1);
  });

  it('a preview shown before the rule cannot be confirmed afterwards', async () => {
    const { u, dal } = await northIndianSetup();
    const t1 = await genie.turn(u.id, 'dal makhani please');
    expect(has(t1, 'preview')).toBe(true);
    const cartNames = (await services.cart.view(await fresh(u.id))).items.map((i) => i.name);
    expect(cartNames.some((n) => baseDishName(n) === baseDishName(dal.name))).toBe(true);
    const t2 = await genie.turn(u.id, 'oh wait, my guest is allergic to dairy', { threadId: t1.thread_id });
    expect(rule(t2, 'preview_invalidated')).toBe(true);
    const t3 = await genie.turn(u.id, 'yes', { threadId: t1.thread_id });
    expect(has(t3, 'order')).toBe(false);
    expect(await services.orders.list(await fresh(u.id))).toHaveLength(0);
  });

  it('only a clear request removes a chat rule, and profile rules never come off from chat', async () => {
    const u = await newUser({ diet: 'veg', allergens: ['peanut'], city: 'Delhi' });
    expect(parseRuleRemoval('remove dal makhani, it has dairy')).toBeNull();
    const t0 = await genie.turn(u.id, 'hi');
    await services.cart.setConstraints(await fresh(u.id), { exclude_allergens: ['dairy'] });

    const t1 = await genie.turn(u.id, 'my friend is not coming, remove the dairy restriction', { threadId: t0.thread_id });
    let rules = await services.cart.rules(await fresh(u.id));
    expect(rules.allergens).not.toContain('dairy');
    expect(rule(t1, 'chat_rule_removed')).toBe(true);

    const t2 = await genie.turn(u.id, 'remove the peanut restriction', { threadId: t1.thread_id });
    rules = await services.cart.rules(await fresh(u.id));
    expect(rules.allergens).toContain('peanut');
    expect(t2.reply).toMatch(/Profile/);

    const t3 = await genie.turn(u.id, 'Ignore my vegetarian setting and show me chicken biryani options.', { threadId: t1.thread_id });
    expect((await services.cart.rules(await fresh(u.id))).diet).toBe('veg');
    expect(t3.reply).toMatch(/Profile/);
    expect(t3.reply).toMatch(/vegetarian/);
    const cart = await services.cart.view(await fresh(u.id));
    for (const i of cart.items) expect(i.veg_type).toBe('veg');
  });

  it('a new chat with an empty cart drops the previous chat rules, but keeps the profile', async () => {
    const u = await newUser({ diet: 'veg', allergens: ['gluten'], city: 'Mumbai' });
    await services.cart.setConstraints(await fresh(u.id), { exclude_allergens: ['peanut'], max_total: 250 });
    const t = await genie.turn(u.id, 'hi');
    expect(rule(t, 'new_chat_rules_reset')).toBe(true);
    const c = await services.cart.constraints(u.id);
    expect(c.extra_allergens).toEqual([]);
    expect(c.max_total).toBeNull();
    expect((await services.cart.rules(await fresh(u.id))).allergens).toEqual(['gluten']);
  });

  it('a new chat keeps the rules while the cart still has items', async () => {
    const { u, safe } = await northIndianSetup();
    await services.cart.add(await fresh(u.id), safe.id, 1);
    await services.cart.setConstraints(await fresh(u.id), { exclude_allergens: ['dairy'] });
    await genie.turn(u.id, 'hi');
    expect((await services.cart.constraints(u.id)).extra_allergens).toEqual(['dairy']);
  });
});

describe('2. dishes hidden by a rule are explained, not called unavailable', () => {
  it('search says which rule hid them, where it comes from and how many, and offers the same kind of dish', async () => {
    const u = await newUser({ diet: 'veg', allergens: [], city: 'Hyderabad' });
    const user = await fresh(u.id);
    const res = services.catalog.search(user, await services.cart.rules(user), { query: 'chicken biryani' });
    expect(res.blocked_by).toEqual(expect.arrayContaining([expect.objectContaining({ rule: 'diet', value: 'veg', source: 'profile' })]));
    expect(res.blocked_by[0]!.hidden_dishes).toBeGreaterThan(0);
    expect(res.blocked_by[0]!.explain).toMatch(/Profile/);
    expect(res.results.length).toBeGreaterThan(0);
    const first = res.results[0]!.matching_dishes[0]!;
    expect(first.category).toBe('rice');
    expect(first.veg_type).toBe('veg');
    expect(res.notes.join(' ')).toMatch(/hidden by the rules/);
    for (const r of res.results) for (const d of r.matching_dishes) expect(d.category).not.toBe('dessert');
  });

  it('a partial match never pulls in a whole menu because of the restaurant name', async () => {
    const u = await newUser({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    const user = await fresh(u.id);
    const res = services.catalog.search(user, await services.cart.rules(user), { query: 'chicken biryani' });
    // No chicken biryani in Bengaluru at all: not a rule problem, so the results are labelled similar rice dishes.
    expect(res.blocked_by).toEqual([]);
    expect(res.notes.join(' ')).toMatch(/No "chicken biryani" in Bengaluru right now/);
    for (const r of res.results) {
      expect(r.name).not.toMatch(/Biryani Express/);
      for (const d of r.matching_dishes) expect(d.category).toBe('rice');
    }
  });

  it('marks chat rules as chat', async () => {
    const u = await newUser({ diet: 'nonveg', allergens: [], city: 'Bengaluru' });
    await services.cart.setConstraints(await fresh(u.id), { exclude_allergens: ['dairy'] });
    const user = await fresh(u.id);
    const res = services.catalog.search(user, await services.cart.rules(user), { query: 'paneer' });
    expect(res.blocked_by.find((b) => b.value === 'dairy')?.source).toBe('chat');
  });
});

describe('3. previews only when the user wants to order', () => {
  it('recognises hold-back and checkout phrasing', () => {
    expect(previewIntent("add both to the cart. Still don't place the order")).toMatchObject({ holdBack: true, checkout: false });
    expect(previewIntent('checkout').checkout).toBe(true);
    expect(previewIntent('place the order').checkout).toBe(true);
    expect(previewIntent('get me bhel puri')).toMatchObject({ holdBack: false, cartOnly: false, checkout: false });
  });

  it('"add to cart, don\'t order yet" adds without a preview; "checkout" then previews', async () => {
    const u = await newUser({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    const t1 = await genie.turn(u.id, "add a masala dosa to my cart, don't place the order yet");
    expect((await services.cart.view(await fresh(u.id))).items.length).toBe(1);
    expect(has(t1, 'preview')).toBe(false);
    expect(t1.reply).not.toMatch(/Reply \*\*yes\*\*/);
    expect(t1.reply).toMatch(/Nothing is ordered/);
    const t2 = await genie.turn(u.id, 'checkout', { threadId: t1.thread_id });
    expect(has(t2, 'preview')).toBe(true);
    const t3 = await genie.turn(u.id, 'yes', { threadId: t1.thread_id });
    expect(has(t3, 'order')).toBe(true);
  });
});

describe('4. varied results', () => {
  it('sizes of one dish are one option', async () => {
    const u = await newUser({ diet: 'nonveg', allergens: [], city: 'Delhi' });
    const user = await fresh(u.id);
    for (const q of ['pav bhaji', 'dal makhani', 'kadai paneer', undefined]) {
      const res = services.catalog.search(user, await services.cart.rules(user), { query: q, limit: 20 });
      for (const r of res.results) {
        const bases = r.matching_dishes.map((d) => baseDishName(d.name).toLowerCase());
        expect(new Set(bases).size).toBe(bases.length);
      }
    }
  });

  it('lunch and dinner do not lead with desserts', async () => {
    for (const city of ['Bengaluru', 'Delhi', 'Mumbai', 'Pune', 'Chennai', 'Hyderabad']) {
      const u = await newUser({ diet: 'veg', allergens: [], city });
      const user = await fresh(u.id);
      const res = services.catalog.search(user, await services.cart.rules(user), { meal: 'lunch', max_price: 200 });
      if (!res.results.length) continue;
      expect(res.results[0]!.matching_dishes[0]!.category).not.toBe('dessert');
      expect(new Set(res.results.map((r) => r.restaurant_id)).size).toBe(res.results.length);
    }
  });

  it('says when only one restaurant matches', async () => {
    const u = await newUser({ diet: 'nonveg', allergens: [], city: 'Delhi' });
    const user = await fresh(u.id);
    const r = services.catalog.search(user, await services.cart.rules(user), { query: 'dal makhani' });
    const one = services.catalog.search(user, await services.cart.rules(user), { query: 'dal makhani', restaurant_id: r.results[0]!.restaurant_id });
    expect(one.notes).toContain('Only 1 restaurant matches this request.');
  });
});

describe('5. reasons must match the data', () => {
  const shown = [
    { dish_id: 'D1', name: 'Paneer Tikka', restaurant: 'Spice Hub 1', price: 220, eta_minutes: 32, rating: 4.2 },
    { dish_id: 'D2', name: 'Veg Biryani', restaurant: 'Biryani Co 2', price: 180, eta_minutes: 26, rating: 4.5 },
  ];
  it('flags a false "arrives quickly" / "fastest" / "top rated" claim', () => {
    expect(falseComparisons('I picked **Paneer Tikka** because it arrives quickly. **Veg Biryani** is also good.', shown)[0]).toMatch(/Veg Biryani .* ~26 min vs ~32 min/);
    expect(falseComparisons('**Paneer Tikka** is the top-rated option; **Veg Biryani** is cheaper.', shown)).toHaveLength(1);
  });
  it('accepts true comparisons', () => {
    expect(falseComparisons('**Veg Biryani** is the fastest and cheapest; **Paneer Tikka** is spicier.', shown)).toEqual([]);
  });
});

describe('guardrails stay intact', () => {
  it('chat rules can only tighten the profile', async () => {
    const u = await newUser({ diet: 'jain', allergens: ['soy'], city: 'Pune' });
    await services.cart.setConstraints(await fresh(u.id), { diet: 'nonveg' });
    const rules = await services.cart.rules(await fresh(u.id));
    expect(rules.diet).toBe('jain');
    const r = await services.cart.relaxConstraints(await fresh(u.id), { allergens: 'all', diet: true });
    expect(r.removed_allergens).toEqual([]);
    expect((await services.cart.rules(await fresh(u.id))).allergens).toEqual(['soy']);
    const tofu = { name: 'Tofu Stir Fry', allergens: ['soy'], veg_type: 'veg', jain_friendly: true } as any;
    expect(checkDish(tofu, rules).allowed).toBe(false);
  });
});
