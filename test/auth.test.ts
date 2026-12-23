import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startServer, type TestServer } from './helpers.js';

let srv: TestServer;
beforeAll(async () => {
  srv = await startServer();
});
afterAll(async () => {
  await srv.close();
});

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(srv.base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

describe('web auth', () => {
  const account = { name: 'Asha', email: 'asha@example.com', password: 'correct horse', city: 'Pune', diet: 'jain', allergens: ['peanuts'], budget: 400, address: '12 MG Road' };

  it('signs up, sets an httpOnly cookie and stores the profile', async () => {
    const res = await post('/api/auth/signup', account);
    expect(res.status).toBe(201);
    expect(res.headers.get('set-cookie')).toMatch(/twiggy_session=twg_.*HttpOnly.*SameSite=Lax/i);
    const body: any = await res.json();
    expect(body.user).toMatchObject({ city: 'Pune', diet: 'jain', allergens: ['peanut'], default_budget: 400, address: '12 MG Road' });
    expect(JSON.stringify(body)).not.toMatch(/password|hash/i);
  });

  it('rejects duplicate emails, short passwords and bad credentials', async () => {
    expect((await post('/api/auth/signup', account)).status).toBe(409);
    expect((await post('/api/auth/signup', { ...account, email: 'x@example.com', password: 'short' })).status).toBe(400);
    expect((await post('/api/auth/login', { email: account.email, password: 'wrong password' })).status).toBe(401);
    expect((await post('/api/auth/login', { email: 'nobody@example.com', password: 'whatever1' })).status).toBe(401);
  });

  it('logs in, reads and updates the profile, and logout revokes the token', async () => {
    const login: any = await (await post('/api/auth/login', { email: account.email, password: account.password })).json();
    const auth = { authorization: `Bearer ${login.token}` };
    const me: any = await (await fetch(`${srv.base}/api/me`, { headers: auth })).json();
    expect(me.user.email).toBe(account.email);
    const patched: any = await (await fetch(`${srv.base}/api/me`, { method: 'PATCH', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ diet: 'veg', allergens: ['soy'] }) })).json();
    expect(patched.user).toMatchObject({ diet: 'veg', allergens: ['soy'] });
    expect((await post('/api/auth/logout', {}, auth)).status).toBe(200);
    expect((await fetch(`${srv.base}/api/me`, { headers: auth })).status).toBe(401);
  });

  it('protects every user API and keeps carts per user', async () => {
    expect((await fetch(`${srv.base}/api/cart`)).status).toBe(401);
    expect((await fetch(`${srv.base}/api/orders`)).status).toBe(401);
    const a: any = await (await post('/api/eval/token', { diet: 'veg', city: 'Bengaluru' })).json();
    const b: any = await (await post('/api/eval/token', { diet: 'veg', city: 'Bengaluru' })).json();
    await post('/api/cart/items', { dish_id: 'D0001', quantity: 1 }, { authorization: `Bearer ${a.token}` });
    const cartB: any = await (await fetch(`${srv.base}/api/cart`, { headers: { authorization: `Bearer ${b.token}` } })).json();
    expect(cartB.items).toHaveLength(0);
  });

  it('MCP tokens can be minted from the profile and revoked', async () => {
    const login: any = await (await post('/api/auth/login', { email: account.email, password: account.password })).json();
    const auth = { authorization: `Bearer ${login.token}` };
    const minted: any = await (await post('/api/me/mcp-tokens', { label: 'Claude' }, auth)).json();
    expect(minted.token).toMatch(/^twg_/);
    const list: any = await (await fetch(`${srv.base}/api/me/mcp-tokens`, { headers: auth })).json();
    expect(list.tokens[0].label).toBe('Claude');
    await fetch(`${srv.base}/api/me/mcp-tokens/${list.tokens[0].id}`, { method: 'DELETE', headers: auth });
    const mcp = await fetch(`${srv.base}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${minted.token}`, 'content-type': 'application/json' }, body: '{}' });
    expect(mcp.status).toBe(401);
  });
});
