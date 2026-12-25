import { openDb, type DB } from '../db/db.js';
import { AuthService } from './auth.js';
import { CartService } from './cart.js';
import { Catalog } from './catalog.js';
import { GroupService } from './groups.js';
import { OrderService } from './orders.js';

export interface Services {
  db: DB;
  catalog: Catalog;
  auth: AuthService;
  cart: CartService;
  orders: OrderService;
  groups: GroupService;
}

export async function createServices(dbPath?: string): Promise<Services> {
  const db = await openDb(dbPath);
  const catalog = new Catalog();
  const auth = new AuthService(db);
  const cart = new CartService(db, catalog);
  const orders = new OrderService(db, catalog, cart);
  const groups = new GroupService(db, catalog, auth, cart, orders);
  return { db, catalog, auth, cart, orders, groups };
}
