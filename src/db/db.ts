import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config } from '../config.js';
import type { Dish, Restaurant } from '../domain/types.js';

export type DB = DatabaseSync;

const SCHEMA = `
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS restaurants (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  city        TEXT NOT NULL,
  cuisine     TEXT NOT NULL,
  description TEXT NOT NULL,
  lat         REAL NOT NULL,
  lng         REAL NOT NULL,
  rating      REAL NOT NULL,
  open_hours  TEXT NOT NULL,
  is_open     INTEGER NOT NULL,
  price_band  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_restaurants_city ON restaurants(city);

CREATE TABLE IF NOT EXISTS dishes (
  id            TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
  name          TEXT NOT NULL,
  veg_type      TEXT NOT NULL CHECK (veg_type IN ('veg','egg','nonveg')),
  jain_friendly INTEGER NOT NULL,
  spice_level   INTEGER NOT NULL,
  allergens     TEXT NOT NULL,          -- JSON array
  price         INTEGER NOT NULL,
  prep_minutes  INTEGER NOT NULL,
  rating        REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_dishes_restaurant ON dishes(restaurant_id);

CREATE TABLE IF NOT EXISTS users (
  id             TEXT PRIMARY KEY,
  email          TEXT UNIQUE,            -- NULL for eval users
  password_hash  TEXT,
  name           TEXT NOT NULL,
  city           TEXT NOT NULL,
  address        TEXT NOT NULL,
  lat            REAL NOT NULL,
  lng            REAL NOT NULL,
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
  restaurant_id   TEXT REFERENCES restaurants(id),
  max_total       INTEGER,               -- per-order budget stated in conversation
  extra_allergens TEXT NOT NULL DEFAULT '[]',
  diet_override   TEXT,                  -- may only be stricter than the profile diet
  version         INTEGER NOT NULL DEFAULT 0,
  updated_at      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cart_items (
  user_id  TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  dish_id  TEXT NOT NULL REFERENCES dishes(id),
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
  order_id                TEXT
);
CREATE INDEX IF NOT EXISTS idx_confirmations_user ON confirmations(user_id);

CREATE TABLE IF NOT EXISTS orders (
  id               TEXT PRIMARY KEY,
  user_id          TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id    TEXT NOT NULL REFERENCES restaurants(id),
  confirmation_id  TEXT NOT NULL UNIQUE REFERENCES confirmations(id),
  total            INTEGER NOT NULL,
  delivery_address TEXT NOT NULL,
  eta_minutes      INTEGER NOT NULL,
  status           TEXT NOT NULL,
  schedule         TEXT NOT NULL,        -- JSON: status -> ISO time it becomes active
  placed_at        TEXT NOT NULL,
  cancelled_at     TEXT,
  cancel_reason    TEXT
);
CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id, placed_at);

CREATE TABLE IF NOT EXISTS order_items (
  order_id   TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  dish_id    TEXT NOT NULL REFERENCES dishes(id),
  name       TEXT NOT NULL,
  unit_price INTEGER NOT NULL,
  quantity   INTEGER NOT NULL,
  PRIMARY KEY (order_id, dish_id)
);

CREATE TABLE IF NOT EXISTS order_events (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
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
  restaurant_id TEXT REFERENCES restaurants(id),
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
  dish_id  TEXT NOT NULL REFERENCES dishes(id),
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

export function openDb(file = config.dbPath): DB {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec(SCHEMA);
  migrate(db);
  seedCatalog(db);
  return db;
}

/** Adds columns introduced after the first release to databases created before them. */
function migrate(db: DB): void {
  const addColumn = (table: string, column: string, ddl: string) => {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
  };
  addColumn('confirmations', 'group_id', 'group_id TEXT');
  addColumn('orders', 'group_id', 'group_id TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS idx_orders_group ON orders(group_id)');
}

/** Idempotent: (re)loads restaurants and dishes from the dataset, keeping their ids. */
export function seedCatalog(db: DB, dataDir = config.dataDir): { restaurants: number; dishes: number } {
  const restaurants = JSON.parse(fs.readFileSync(path.join(dataDir, 'restaurants.json'), 'utf8')) as Restaurant[];
  const dishes = JSON.parse(fs.readFileSync(path.join(dataDir, 'dishes.json'), 'utf8')) as Dish[];
  const upR = db.prepare(`INSERT INTO restaurants (id,name,city,cuisine,description,lat,lng,rating,open_hours,is_open,price_band)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET name=excluded.name, city=excluded.city, cuisine=excluded.cuisine, description=excluded.description,
      lat=excluded.lat, lng=excluded.lng, rating=excluded.rating, open_hours=excluded.open_hours, is_open=excluded.is_open, price_band=excluded.price_band`);
  const upD = db.prepare(`INSERT INTO dishes (id,restaurant_id,name,veg_type,jain_friendly,spice_level,allergens,price,prep_minutes,rating)
    VALUES (?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET restaurant_id=excluded.restaurant_id, name=excluded.name, veg_type=excluded.veg_type,
      jain_friendly=excluded.jain_friendly, spice_level=excluded.spice_level, allergens=excluded.allergens, price=excluded.price,
      prep_minutes=excluded.prep_minutes, rating=excluded.rating`);
  db.exec('BEGIN');
  try {
    for (const r of restaurants) {
      upR.run(r.id, r.name, r.city, r.cuisine, r.description ?? '', r.lat, r.lng, r.rating, r.open_hours, r.is_open ? 1 : 0, r.price_band);
    }
    for (const d of dishes) {
      upD.run(d.id, d.restaurant_id, d.name, d.veg_type, d.jain_friendly ? 1 : 0, d.spice_level, JSON.stringify(d.allergens ?? []), d.price, d.prep_minutes, d.rating);
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return { restaurants: restaurants.length, dishes: dishes.length };
}

export function nowIso(): string {
  return new Date().toISOString();
}

/** Runs fn inside a transaction (node:sqlite is synchronous, so this is safe per call). */
export function tx<T>(db: DB, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
