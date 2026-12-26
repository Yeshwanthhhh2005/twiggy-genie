import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import { config } from '../config.js';
import { recordConnectionWait, recordQuery } from '../timing.js';

/**
 * Storage is Postgres. In production that is Neon (or any Postgres) via DATABASE_URL; locally and
 * in tests it is PGlite, an embedded Postgres, so the same SQL runs everywhere and nothing extra
 * has to be installed. The catalog (restaurants, dishes) is read-only and lives in memory, loaded
 * from data/*.json; only user state is stored here.
 *
 * Queries use `?` placeholders; they are rewritten to $1, $2, ... for Postgres.
 */
export interface DB {
  readonly kind: 'postgres' | 'pglite';
  get<T = any>(sql: string, ...params: unknown[]): Promise<T | undefined>;
  all<T = any>(sql: string, ...params: unknown[]): Promise<T[]>;
  run(sql: string, ...params: unknown[]): Promise<{ changes: number }>;
  exec(sql: string): Promise<void>;
  /** Runs fn in a transaction. Queries made inside fn (on this DB) join it; nested calls reuse it. */
  tx<T>(fn: () => Promise<T>): Promise<T>;
  /**
   * Runs fn once the current transaction commits (now, if there is none), outside it. Used for
   * side effects such as live-update events, so listeners never act on uncommitted data or query
   * a connection that has been handed back to the pool.
   */
  afterCommit(fn: () => void): void;
  close(): Promise<void>;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id             TEXT PRIMARY KEY,
  email          TEXT UNIQUE,            -- NULL for eval users
  password_hash  TEXT,
  name           TEXT NOT NULL,
  city           TEXT NOT NULL,
  address        TEXT NOT NULL,
  lat            DOUBLE PRECISION NOT NULL,
  lng            DOUBLE PRECISION NOT NULL,
  diet           TEXT NOT NULL CHECK (diet IN ('veg','jain','eggetarian','nonveg')),
  allergens      TEXT NOT NULL,          -- JSON array of canonical allergen tags
  default_budget INTEGER,
  is_eval        INTEGER NOT NULL DEFAULT 0,
  created_at     TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS api_tokens (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash   TEXT NOT NULL UNIQUE,     -- sha256 of the bearer token; the token itself is never stored
  kind         TEXT NOT NULL CHECK (kind IN ('session','mcp','eval')),
  label        TEXT,
  created_at   TEXT NOT NULL,
  expires_at   TEXT,
  last_used_at TEXT,
  revoked_at   TEXT
);
CREATE INDEX IF NOT EXISTS idx_tokens_user ON api_tokens(user_id);

CREATE TABLE IF NOT EXISTS carts (
  user_id         TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id   TEXT,
  max_total       INTEGER,               -- per-order budget stated in conversation
  extra_allergens TEXT NOT NULL DEFAULT '[]',
  diet_override   TEXT,                  -- may only be stricter than the profile diet
  version         INTEGER NOT NULL DEFAULT 0,
  updated_at      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cart_items (
  user_id  TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  dish_id  TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  added_at TEXT NOT NULL,
  PRIMARY KEY (user_id, dish_id)
);

CREATE TABLE IF NOT EXISTS confirmations (
  id                      TEXT PRIMARY KEY,
  user_id                 TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cart_hash               TEXT NOT NULL,
  snapshot                TEXT NOT NULL, -- JSON of the previewed cart
  total                   INTEGER NOT NULL,
  requires_reconfirmation INTEGER NOT NULL,
  created_at              TEXT NOT NULL,
  expires_at              TEXT NOT NULL,
  used_at                 TEXT,
  order_id                TEXT,
  group_id                TEXT
);
CREATE INDEX IF NOT EXISTS idx_confirmations_user ON confirmations(user_id);
CREATE INDEX IF NOT EXISTS idx_confirmations_group ON confirmations(group_id);

CREATE TABLE IF NOT EXISTS orders (
  id               TEXT PRIMARY KEY,
  user_id          TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id    TEXT NOT NULL,
  confirmation_id  TEXT NOT NULL UNIQUE REFERENCES confirmations(id),
  total            INTEGER NOT NULL,
  delivery_address TEXT NOT NULL,
  eta_minutes      INTEGER NOT NULL,
  status           TEXT NOT NULL,
  schedule         TEXT NOT NULL,        -- JSON: status -> ISO time it becomes active
  placed_at        TEXT NOT NULL,
  cancelled_at     TEXT,
  cancel_reason    TEXT,
  group_id         TEXT
);
CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id, placed_at);
CREATE INDEX IF NOT EXISTS idx_orders_group ON orders(group_id);
CREATE INDEX IF NOT EXISTS idx_orders_active ON orders(status);

CREATE TABLE IF NOT EXISTS order_items (
  order_id   TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  dish_id    TEXT NOT NULL,
  name       TEXT NOT NULL,
  unit_price INTEGER NOT NULL,
  quantity   INTEGER NOT NULL,
  PRIMARY KEY (order_id, dish_id)
);

CREATE TABLE IF NOT EXISTS order_events (
  id       BIGSERIAL PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  status   TEXT NOT NULL,
  at       TEXT NOT NULL,
  UNIQUE (order_id, status)
);

-- Group orders: a host opens one, members join with the invite code and add their own dishes.
-- Each item is checked against the diet/allergens of the member who added it. Only the host can
-- preview and place; delivery goes to the host's address.
CREATE TABLE IF NOT EXISTS group_orders (
  id            TEXT PRIMARY KEY,        -- also the invite code, e.g. GRP-7KQ2MX
  host_user_id  TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name          TEXT,
  restaurant_id TEXT,
  restaurant_chosen INTEGER NOT NULL DEFAULT 0, -- 1 if the host picked it (it then stays even when the group is empty)
  max_total     INTEGER,                 -- optional group budget set by the host
  status        TEXT NOT NULL CHECK (status IN ('open','placed','cancelled')),
  order_id      TEXT,
  version       INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL,
  expires_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_group_orders_host ON group_orders(host_user_id);

CREATE TABLE IF NOT EXISTS group_members (
  group_id  TEXT NOT NULL REFERENCES group_orders(id) ON DELETE CASCADE,
  user_id   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  joined_at TEXT NOT NULL,
  PRIMARY KEY (group_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_group_members_user ON group_members(user_id);

CREATE TABLE IF NOT EXISTS group_items (
  group_id TEXT NOT NULL REFERENCES group_orders(id) ON DELETE CASCADE,
  user_id  TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  dish_id  TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  added_at TEXT NOT NULL,
  PRIMARY KEY (group_id, user_id, dish_id)
);

-- Who ordered what in a placed group order (the bill split).
CREATE TABLE IF NOT EXISTS group_order_lines (
  order_id   TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL,
  dish_id    TEXT NOT NULL,
  name       TEXT NOT NULL,
  unit_price INTEGER NOT NULL,
  quantity   INTEGER NOT NULL,
  PRIMARY KEY (order_id, user_id, dish_id)
);

CREATE TABLE IF NOT EXISTS genie_threads (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  state      TEXT NOT NULL,              -- JSON: messages + agent state
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_threads_user ON genie_threads(user_id);
`;

/** Any number above 2^53 would lose precision; counts and sums here never get near that. */
const toNumber = (v: string) => Number(v);
const INT8 = 20;
const NUMERIC = 1700;

/** `?` -> `$1, $2, ...`, skipping string literals. */
const converted = new Map<string, string>();
export function toPg(sql: string): string {
  let out = converted.get(sql);
  if (out !== undefined) return out;
  let n = 0;
  let inStr = false;
  out = '';
  for (const ch of sql) {
    if (ch === "'") inStr = !inStr;
    out += ch === '?' && !inStr ? `$${++n}` : ch;
  }
  converted.set(sql, out);
  return out;
}

interface Executor {
  query(sql: string, params: unknown[]): Promise<{ rows: any[]; changes: number }>;
  exec(sql: string): Promise<void>;
}

interface TxState {
  ex: Executor;
  after: Array<() => void>;
}

class Database implements DB {
  private als = new AsyncLocalStorage<TxState>();

  constructor(
    readonly kind: DB['kind'],
    private root: Executor,
    private begin: <T>(fn: (ex: Executor) => Promise<T>) => Promise<T>,
    private shutdown: () => Promise<void>,
  ) {}

  private ex(): Executor {
    return this.als.getStore()?.ex ?? this.root;
  }

  async get<T>(sql: string, ...params: unknown[]): Promise<T | undefined> {
    return (await this.ex().query(toPg(sql), params)).rows[0];
  }

  async all<T>(sql: string, ...params: unknown[]): Promise<T[]> {
    return (await this.ex().query(toPg(sql), params)).rows;
  }

  async run(sql: string, ...params: unknown[]): Promise<{ changes: number }> {
    return { changes: (await this.ex().query(toPg(sql), params)).changes };
  }

  async exec(sql: string): Promise<void> {
    await this.ex().exec(sql);
  }

  async tx<T>(fn: () => Promise<T>): Promise<T> {
    if (this.als.getStore()) return fn();
    const state: TxState = { ex: this.root, after: [] };
    const out = await this.begin((ex) => {
      state.ex = ex;
      return this.als.run(state, fn);
    });
    for (const cb of state.after) this.runDetached(cb);
    return out;
  }

  afterCommit(fn: () => void): void {
    const state = this.als.getStore();
    if (state) state.after.push(fn);
    else this.runDetached(fn);
  }

  private runDetached(fn: () => void): void {
    try {
      this.als.exit(fn);
    } catch (e) {
      console.error('[db] afterCommit callback failed', e);
    }
  }

  close(): Promise<void> {
    return this.shutdown();
  }
}

async function openPostgres(url: string): Promise<DB> {
  const pg = (await import('pg')).default;
  pg.types.setTypeParser(INT8, toNumber);
  pg.types.setTypeParser(NUMERIC, toNumber);
  const pool = new pg.Pool({
    connectionString: url,
    max: Number(process.env.DB_POOL_MAX ?? 5),
    idleTimeoutMillis: 10_000,
    // A waking Neon compute answers in a few seconds; a connection that takes longer fails instead of hanging.
    connectionTimeoutMillis: 10_000,
    // Sockets of a frozen serverless instance can die silently: keep-alive finds them, and a query never hangs.
    keepAlive: true,
    query_timeout: 20_000,
  });
  pool.on('error', (e) => console.error('[db] idle client error', e.message));
  const wrap = (c: { query: (...a: any[]) => Promise<any> }): Executor => ({
    query: async (sql, params) => {
      const t = performance.now();
      const r = await c.query(sql, params);
      recordQuery(sql, performance.now() - t);
      return { rows: r.rows, changes: r.rowCount ?? 0 };
    },
    exec: async (sql) => {
      await c.query(sql);
    },
  });
  return new Database(
    'postgres',
    wrap(pool),
    async (fn) => {
      const t = performance.now();
      const client = await pool.connect();
      recordConnectionWait(performance.now() - t, pool);
      try {
        await client.query('BEGIN');
        const out = await fn(wrap(client));
        await client.query('COMMIT');
        return out;
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    },
    () => pool.end(),
  );
}

async function openPglite(dir: string): Promise<DB> {
  const { PGlite } = await import('@electric-sql/pglite');
  if (dir !== ':memory:') fs.mkdirSync(dir, { recursive: true });
  const db = new PGlite(dir === ':memory:' ? undefined : dir, { parsers: { [INT8]: toNumber, [NUMERIC]: toNumber } });
  await db.waitReady;
  const wrap = (c: { query: (...a: any[]) => Promise<any>; exec: (sql: string) => Promise<any> }): Executor => ({
    query: async (sql, params) => {
      const t = performance.now();
      const r = await c.query(sql, params);
      recordQuery(sql, performance.now() - t);
      return { rows: r.rows, changes: r.affectedRows ?? 0 };
    },
    exec: async (sql) => {
      await c.exec(sql);
    },
  });
  return new Database('pglite', wrap(db), (fn) => db.transaction((t) => fn(wrap(t))), () => db.close());
}

/**
 * Opens the database and creates the schema. DATABASE_URL (or POSTGRES_URL, which the Vercel
 * Neon integration sets) selects Postgres; otherwise PGlite at `file` (":memory:" for tests).
 */
export async function openDb(file = config.dbPath): Promise<DB> {
  const url = process.env.DATABASE_URL || process.env.POSTGRES_URL;
  const db = url ? await openPostgres(url) : await openPglite(file);
  // Every table and index already there (the usual cold start): skip the DDL. Running it takes an advisory
  // lock and table locks, so instances starting together would wait for each other and for running writes.
  const names = [...SCHEMA.matchAll(/CREATE (?:UNIQUE )?(?:TABLE|INDEX) IF NOT EXISTS (\w+)/g)].map((m) => m[1]!);
  const found = await db.get<{ n: number }>("SELECT count(DISTINCT relname)::int AS n FROM pg_class WHERE relname = ANY(?) AND relnamespace = 'public'::regnamespace", names);
  if (found?.n === new Set(names).size) return db;
  // Serverless cold starts can run this concurrently; the advisory lock makes it one at a time.
  await db.tx(async () => {
    await db.get('SELECT pg_advisory_xact_lock(727274)');
    await db.exec(SCHEMA);
  });
  return db;
}

export function nowIso(): string {
  return new Date().toISOString();
}

/** Runs fn inside a transaction; queries on db inside fn join it. */
export function tx<T>(db: DB, fn: () => Promise<T>): Promise<T> {
  return db.tx(fn);
}
