import type { IncomingMessage, ServerResponse } from 'node:http';
import { createApp } from './http/app.js';
import { createServices } from './services/index.js';

/**
 * Entry for serverless hosts (Vercel). The app is built once per instance and reused across
 * requests. There is no background simulator here: orders advance whenever they are read, and
 * an open live-tracking stream advances its user's orders itself.
 */
let ready: Promise<ReturnType<typeof createApp>['app']> | undefined;

function getApp() {
  ready ??= (async () => {
    if (process.env.VERCEL && !(process.env.DATABASE_URL || process.env.POSTGRES_URL)) {
      // Each serverless instance would get its own empty in-memory database: tokens and carts
      // made on one would be unknown to the next. Refuse loudly instead.
      throw new Error('DATABASE_URL is not set. Connect a Neon (Postgres) database to this Vercel project.');
    }
    const services = await createServices();
    return createApp(services).app;
  })();
  ready.catch(() => (ready = undefined)); // let the next request retry (e.g. after a database hiccup)
  return ready;
}

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  try {
    const app = await getApp();
    app(req as any, res as any);
  } catch (e) {
    console.error('[startup]', e);
    res.statusCode = 503;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ error: { code: 'UNAVAILABLE', message: e instanceof Error ? e.message : 'Server is starting up, retry shortly' } }));
  }
}
