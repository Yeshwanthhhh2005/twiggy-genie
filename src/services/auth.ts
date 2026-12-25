import crypto from 'node:crypto';
import { z } from 'zod';
import { CITY_CENTRES, config, normalizeCity } from '../config.js';
import { nowIso, tx, type DB } from '../db/db.js';
import { DomainError } from '../domain/errors.js';
import { normalizeAllergenList, normalizeDiet } from '../domain/guardrails.js';
import type { Diet, User } from '../domain/types.js';

export type TokenKind = 'session' | 'mcp' | 'eval';

const SCRYPT_N = 16384;

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(password, salt, 32, { N: SCRYPT_N });
  return `scrypt$${SCRYPT_N}$${salt.toString('base64url')}$${key.toString('base64url')}`;
}

export function verifyPassword(password: string, stored: string | null): boolean {
  if (!stored) return false;
  const [scheme, n, saltB64, keyB64] = stored.split('$');
  if (scheme !== 'scrypt') return false;
  const expected = Buffer.from(keyB64, 'base64url');
  const key = crypto.scryptSync(password, Buffer.from(saltB64, 'base64url'), expected.length, { N: Number(n) });
  return crypto.timingSafeEqual(key, expected);
}

/** Verified against when the email is unknown, so both paths cost one scrypt. */
const DUMMY_HASH = hashPassword(crypto.randomBytes(16).toString('hex'));

export function sha256(s: string): string {
  return crypto.createHash('sha256').update(s).digest('hex');
}

export function newId(prefix: string, bytes = 9): string {
  return `${prefix}_${crypto.randomBytes(bytes).toString('base64url')}`;
}

const dietSchema = z
  .string()
  .transform((v, ctx) => {
    const d = normalizeDiet(v);
    if (!d) {
      ctx.addIssue({ code: 'custom', message: 'diet must be one of veg, jain, eggetarian, nonveg' });
      return z.NEVER;
    }
    return d;
  });

const citySchema = z.string().transform((v, ctx) => {
  const c = normalizeCity(v);
  if (!c) {
    ctx.addIssue({ code: 'custom', message: `city must be one of ${Object.keys(CITY_CENTRES).join(', ')}` });
    return z.NEVER;
  }
  return c;
});

export const profileSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  city: citySchema,
  address: z.string().trim().max(300).optional(),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
  diet: dietSchema.default('veg'),
  allergens: z.array(z.string().trim().min(1).max(40)).max(20).default([]),
  budget: z.number().int().positive().max(100000).nullable().optional(),
});
export type ProfileInput = z.input<typeof profileSchema>;

/** Budgets a person types in the web app: at least ₹50 (eval tokens keep accepting any positive budget). */
export const MIN_BUDGET = 50;
const webBudget = z
  .number({ message: 'Budget must be a number' })
  .int({ message: 'Budget must be a whole number of rupees' })
  .min(MIN_BUDGET, { message: `Budget must be at least ₹${MIN_BUDGET}` })
  .max(100000, { message: 'Budget can be at most ₹1,00,000' })
  .nullable()
  .optional();

export const signupSchema = profileSchema.extend({
  email: z.string().trim().toLowerCase().email().max(200),
  password: z.string().min(8).max(200),
  name: z.string().trim().min(1).max(80),
  // Orders are delivered to this address, so an account needs a real one from the start.
  address: z.string({ message: 'Delivery address is required' }).trim().min(5, { message: 'Enter your delivery address (flat, street, area)' }).max(300),
  budget: webBudget,
});

export const profileUpdateSchema = profileSchema.partial().extend({
  address: z.string().trim().min(5, { message: 'Enter your delivery address (flat, street, area)' }).max(300).optional(),
  budget: webBudget,
});

function rowToUser(row: any): User {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    city: row.city,
    address: row.address,
    lat: row.lat,
    lng: row.lng,
    diet: row.diet as Diet,
    allergens: JSON.parse(row.allergens),
    default_budget: row.default_budget,
    is_eval: !!row.is_eval,
    created_at: row.created_at,
  };
}

export function publicUser(u: User) {
  return {
    id: u.id,
    email: u.email,
    name: u.name,
    city: u.city,
    address: u.address,
    location: { lat: u.lat, lng: u.lng },
    diet: u.diet,
    allergens: u.allergens,
    default_budget: u.default_budget,
  };
}

export class AuthService {
  constructor(private db: DB) {}

  async getUser(id: string): Promise<User> {
    const row = await this.db.get('SELECT * FROM users WHERE id = ?', id);
    if (!row) throw new DomainError('NOT_FOUND', 'User not found');
    return rowToUser(row);
  }

  private async insertUser(p: z.output<typeof profileSchema>, extra: { email?: string; passwordHash?: string; isEval?: boolean; name?: string }): Promise<User> {
    const id = newId('usr');
    const centre = CITY_CENTRES[p.city];
    const lat = p.lat ?? centre.lat;
    const lng = p.lng ?? centre.lng;
    const name = extra.name ?? p.name ?? (extra.isEval ? 'Eval User' : 'Twiggy User');
    const address = p.address || `${name}'s place, ${p.city}`;
    await this.db.run(`INSERT INTO users (id,email,password_hash,name,city,address,lat,lng,diet,allergens,default_budget,is_eval,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`, id, extra.email ?? null, extra.passwordHash ?? null, name, p.city, address, lat, lng, p.diet, JSON.stringify(normalizeAllergenList(p.allergens)), p.budget ?? null, extra.isEval ? 1 : 0, nowIso());
    return this.getUser(id);
  }

  async signup(input: unknown): Promise<{ user: User; token: string }> {
    const p = signupSchema.parse(input);
    const passwordHash = hashPassword(p.password);
    try {
      return await tx(this.db, async () => {
        const exists = await this.db.get('SELECT 1 FROM users WHERE email = ?', p.email);
        if (exists) throw new DomainError('CONFLICT', 'An account with this email already exists');
        const user = await this.insertUser(p, { email: p.email, passwordHash, name: p.name });
        return { user, token: await this.issueToken(user.id, 'session') };
      });
    } catch (e) {
      // Two signups racing for one email: the UNIQUE constraint catches the second.
      if ((e as any)?.code === '23505') throw new DomainError('CONFLICT', 'An account with this email already exists');
      throw e;
    }
  }

  async login(input: unknown): Promise<{ user: User; token: string }> {
    const { email, password } = z.object({ email: z.string().trim().toLowerCase(), password: z.string() }).parse(input);
    const row = await this.db.get('SELECT * FROM users WHERE email = ?', email);
    // Always run exactly one scrypt so response time does not reveal whether the email exists.
    const ok = verifyPassword(password, row?.password_hash ?? DUMMY_HASH);
    if (!row || !ok) throw new DomainError('UNAUTHORIZED', 'Invalid email or password');
    return { user: rowToUser(row), token: await this.issueToken(row.id, 'session') };
  }

  /** Contract: POST /api/eval/token creates a fresh user with the given profile. */
  async createEvalUser(input: unknown): Promise<{ user: User; token: string }> {
    const p = profileSchema.parse(input ?? {});
    return tx(this.db, async () => {
      const user = await this.insertUser(p, { isEval: true });
      return { user, token: await this.issueToken(user.id, 'eval') };
    });
  }

  async updateProfile(userId: string, input: unknown): Promise<User> {
    const p = profileUpdateSchema.parse(input);
    const current = await this.getUser(userId);
    const city = p.city ?? current.city;
    const cityChanged = city !== current.city;
    // Moving city with the old street address would send orders to an address in the wrong city.
    if (cityChanged && (p.address === undefined || p.address === current.address)) {
      throw new DomainError('BAD_REQUEST', `You changed your city to ${city}. Update your delivery address for ${city} too, then save.`, undefined, { field: 'address' });
    }
    const centre = CITY_CENTRES[city];
    const lat = p.lat ?? (cityChanged ? centre.lat : current.lat);
    const lng = p.lng ?? (cityChanged ? centre.lng : current.lng);
    await this.db.run('UPDATE users SET name=?, city=?, address=?, lat=?, lng=?, diet=?, allergens=?, default_budget=? WHERE id=?', p.name ?? current.name,
        city,
        p.address ?? current.address,
        lat,
        lng,
        p.diet ?? current.diet,
        JSON.stringify(p.allergens ? normalizeAllergenList(p.allergens) : current.allergens),
        p.budget === undefined ? current.default_budget : p.budget,
        userId,);
    return this.getUser(userId);
  }

  async issueToken(userId: string, kind: TokenKind, label?: string): Promise<string> {
    const token = `twg_${crypto.randomBytes(32).toString('base64url')}`;
    const ttlDays = kind === 'session' ? config.sessionTtlDays : kind === 'eval' ? config.evalTokenTtlDays : null;
    const expires = ttlDays ? new Date(Date.now() + ttlDays * 86400_000).toISOString() : null;
    await this.db.run('INSERT INTO api_tokens (id,user_id,token_hash,kind,label,created_at,expires_at) VALUES (?,?,?,?,?,?,?)', newId('tok'), userId, sha256(token), kind, label ?? null, nowIso(), expires);
    return token;
  }

  /** Resolves a bearer token to its user, or null. Constant-time by construction (hash lookup). */
  async authenticate(token: string | undefined | null): Promise<User | null> {
    if (!token || !token.startsWith('twg_') || token.length > 200) return null;
    // One round trip: the token and its user together (this runs on every request).
    const row = await this.db.get(
      `SELECT t.id AS token_id, t.expires_at, t.revoked_at, t.last_used_at, u.*
       FROM api_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = ?`,
      sha256(token),
    );
    if (!row || row.revoked_at) return null;
    if (row.expires_at && Date.parse(row.expires_at) < Date.now()) return null;
    // last_used_at is informational; refreshing it at most once a minute saves a write per request.
    if (!row.last_used_at || Date.parse(row.last_used_at) < Date.now() - 60_000) {
      await this.db.run('UPDATE api_tokens SET last_used_at = ? WHERE id = ?', nowIso(), row.token_id);
    }
    return rowToUser(row);
  }

  async revokeToken(token: string): Promise<void> {
    await this.db.run('UPDATE api_tokens SET revoked_at = ? WHERE token_hash = ?', nowIso(), sha256(token));
  }

  async listMcpTokens(userId: string) {
    return await this.db.all("SELECT id, label, created_at, last_used_at FROM api_tokens WHERE user_id = ? AND kind = 'mcp' AND revoked_at IS NULL ORDER BY created_at DESC", userId);
  }

  async revokeTokenById(userId: string, tokenId: string): Promise<void> {
    await this.db.run('UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND user_id = ?', nowIso(), tokenId, userId);
  }
}
