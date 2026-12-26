import type { IncomingMessage, ServerResponse } from 'node:http';
import { createApp } from './http/app.js';
import { createServices } from './services/index.js';
import { instance, log, round } from './timing.js';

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
    const t = performance.now();
    const services = await createServices();
    instance.startupMs = round(performance.now() - t);
    log('startup', { startup_ms: instance.startupMs, since_boot_ms: Date.now() - instance.startedAt });
    return createApp(services).app;
  })();
  ready.catch(() => (ready = undefined)); // let the next request retry (e.g. after a database hiccup)
  return ready;
}

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  // Timing: when the request reached this instance, and whether it is the instance's first (a cold start).
  (req as any).timing = { t0: performance.now(), cold: instance.requests++ === 0 };
  try {
    const app = await getApp();
    (req as any).timing.app_ready_ms = round(performance.now() - (req as any).timing.t0);
    app(req as any, res as any);
  } catch (e) {
    console.error('[startup]', e);
    res.statusCode = 503;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ error: { code: 'UNAVAILABLE', message: e instanceof Error ? e.message : 'Server is starting up, retry shortly' } }));
  }
}
