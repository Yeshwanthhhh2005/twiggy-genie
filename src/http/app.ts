import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { config, ROOT } from '../config.js';
import { Genie } from '../agent/genie.js';
import { DomainError } from '../domain/errors.js';
import type { User } from '../domain/types.js';
import { createMcpServer } from '../mcp/server.js';
import { publicUser } from '../services/auth.js';
import type { Services } from '../services/index.js';
import type { OrderEvent } from '../services/orders.js';
import { log, newStats, round, withStats } from '../timing.js';

const COOKIE = 'twiggy_session';

declare module 'express-serve-static-core' {
  interface Request {
    user?: User;
    token?: string;
  }
}

// ------------------------------------------------------------------ helpers

function bearer(req: Request): string | null {
  const h = req.headers.authorization;
  if (h && /^Bearer\s+/i.test(h)) return h.replace(/^Bearer\s+/i, '').trim();
  return null;
}

function cookieToken(req: Request): string | null {
  const raw = req.headers.cookie;
  if (!raw) return null;
  for (const part of raw.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === COOKIE) return decodeURIComponent(v.join('='));
  }
  return null;
}

function setSessionCookie(res: Response, token: string): void {
  res.cookie(COOKIE, token, { httpOnly: true, sameSite: 'lax', secure: config.cookieSecure, maxAge: config.sessionTtlDays * 86400_000, path: '/' });
}

/** Tiny fixed-window rate limiter (per IP + bucket). Enough for a single instance. */
function rateLimit(bucket: string, max: number, windowMs: number, by: 'ip' | 'user' = 'ip') {
  const hits = new Map<string, { n: number; reset: number }>();
  return (req: Request, _res: Response, next: NextFunction) => {
    const key = `${bucket}:${by === 'user' && req.user ? req.user.id : req.ip}`;
    const now = Date.now();
    const h = hits.get(key);
    if (!h || h.reset < now) hits.set(key, { n: 1, reset: now + windowMs });
    else if (++h.n > max) return next(new DomainError('RATE_LIMITED', 'Too many requests, slow down.'));
    if (hits.size > 10_000) for (const [k, v] of hits) if (v.reset < now) hits.delete(k);
    next();
  };
}

const wrap =
  (fn: (req: Request, res: Response) => unknown) =>
  (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve()
      .then(() => fn(req, res))
      .catch(next);
  };

// ------------------------------------------------------------------ app

export function createApp(services: Services, opts: { genie?: Genie } = {}) {
  const app = express();
  const genie = opts.genie ?? new Genie(services);
  const { auth, catalog, cart, orders, groups } = services;

  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    next();
  });

  /** Web and REST: session cookie or bearer token. */
  const requireUser = (req: Request, _res: Response, next: NextFunction) => {
    const token = bearer(req) ?? cookieToken(req);
    auth
      .authenticate(token)
      .then((user) => {
        if (!user) return next(new DomainError('UNAUTHORIZED', 'Sign in, or send Authorization: Bearer <token>'));
        req.user = user;
        req.token = token!;
        next();
      })
      .catch(next);
  };

  // ---------------------------------------------------------------- MCP (Streamable HTTP, stateless)
  const mcpCors = (req: Request, res: Response, next: NextFunction) => {
    // Bearer-only auth (cookies are ignored here), so a permissive CORS policy is safe and lets browser clients like MCP Inspector connect.
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, GET, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-Id');
    res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id, WWW-Authenticate');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  };
  app.use('/mcp', mcpCors);
  app.post('/mcp', express.json({ limit: '256kb' }), wrap(async (req, res) => {
    let user: User | null;
    try {
      user = await auth.authenticate(bearer(req));
    } catch (e) {
      console.error('[mcp] auth', e);
      return res.status(503).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Temporarily unavailable, retry shortly' }, id: req.body?.id ?? null });
    }
    if (!user) {
      res.setHeader('WWW-Authenticate', 'Bearer realm="twiggy", error="invalid_token", error_description="Get a token from POST /api/eval/token or your Twiggy profile page"');
      return res.status(401).json({ jsonrpc: '2.0', error: { code: -32001, message: 'Unauthorized: missing or invalid bearer token' }, id: req.body?.id ?? null });
    }
    const server = createMcpServer(services, user.id);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (e) {
      console.error('[mcp]', e);
      if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null });
    }
  }));
  const mcpNoSession = (_req: Request, res: Response) =>
    res.status(405).setHeader('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed: this server is stateless, use POST' }, id: null });
  app.get('/mcp', mcpNoSession);
  app.delete('/mcp', mcpNoSession);

  // ---------------------------------------------------------------- JSON API
  const api = express.Router();
  // When the request arrived (set earlier by the serverless entry on Vercel, which also marks cold starts).
  api.use((req, _res, next) => {
    (req as any).timing ??= { t0: performance.now(), cold: false };
    next();
  });
  api.use(express.json({ limit: '64kb' }));

  api.get('/health', (_req, res) => res.json({ ok: true, ...catalog.stats, agent: genie.agentFor().name, db: services.db.kind }));

  // Auth
  api.post('/auth/signup', rateLimit('auth', 20, 60_000), wrap(async (req, res) => {
    const { user, token } = await auth.signup(req.body);
    setSessionCookie(res, token);
    res.status(201).json({ user: publicUser(user), token });
  }));
  api.post('/auth/login', rateLimit('auth', 20, 60_000), wrap(async (req, res) => {
    const { user, token } = await auth.login(req.body);
    setSessionCookie(res, token);
    res.json({ user: publicUser(user), token });
  }));
  // One-click demo account for reviewers: a fresh user with the chosen profile, signed in via cookie.
  api.post('/auth/demo', rateLimit('auth', 20, 60_000), wrap(async (req, res) => {
    const { user } = await auth.createEvalUser({ name: 'Demo Diner', ...(req.body ?? {}) });
    const token = await auth.issueToken(user.id, 'session');
    setSessionCookie(res, token);
    res.status(201).json({ user: publicUser(user), token });
  }));
  api.post('/auth/logout', requireUser, wrap(async (req, res) => {
    await auth.revokeToken(req.token!);
    res.clearCookie(COOKIE, { path: '/' });
    res.json({ ok: true });
  }));

  // Contract for automated tests: fresh user with a profile -> bearer token usable on /mcp.
  api.post('/eval/token', rateLimit('eval', 120, 60_000), wrap(async (req, res) => {
    if (!config.evalTokenEnabled) throw new DomainError('FORBIDDEN', 'Eval tokens are disabled on this deployment');
    const { user, token } = await auth.createEvalUser(req.body ?? {});
    res.status(201).json({ token, user: publicUser(user) });
  }));

  // Profile
  api.get('/me', requireUser, wrap(async (req, res) => res.json({ user: publicUser(req.user!), usual: await orders.usual(req.user!) })));
  api.patch('/me', requireUser, wrap(async (req, res) => res.json({ user: publicUser(await auth.updateProfile(req.user!.id, req.body)) })));
  api.get('/me/mcp-tokens', requireUser, wrap(async (req, res) => res.json({ tokens: await auth.listMcpTokens(req.user!.id) })));
  api.post('/me/mcp-tokens', requireUser, wrap(async (req, res) => {
    const label = z.object({ label: z.string().trim().max(60).optional() }).parse(req.body ?? {}).label ?? 'MCP client';
    res.status(201).json({ token: await auth.issueToken(req.user!.id, 'mcp', label), label });
  }));
  api.delete('/me/mcp-tokens/:id', requireUser, wrap(async (req, res) => {
    await auth.revokeTokenById(req.user!.id, req.params.id);
    res.json({ ok: true });
  }));

  // Catalog
  const searchQuery = z.object({
    q: z.string().optional(),
    cuisine: z.string().optional(),
    category: z.enum(['breakfast', 'snack', 'main', 'rice', 'dessert']).optional(),
    veg_only: z.coerce.boolean().optional(),
    max_price: z.coerce.number().positive().optional(),
    min_rating: z.coerce.number().min(0).max(5).optional(),
    max_eta: z.coerce.number().positive().optional(),
    spice_min: z.coerce.number().int().min(0).max(5).optional(),
    spice_max: z.coerce.number().int().min(0).max(5).optional(),
    include_closed: z.coerce.boolean().optional(),
    sort: z.enum(['relevance', 'rating', 'eta', 'price']).optional(),
    limit: z.coerce.number().int().min(1).max(20).optional(),
  });
  api.get('/restaurants', requireUser, wrap(async (req, res) => {
    const q = searchQuery.parse(req.query);
    res.json(catalog.search(req.user!, await cart.rules(req.user!), { ...q, query: q.q, max_eta_minutes: q.max_eta }));
  }));
  api.get('/restaurants/:id/menu', requireUser, wrap(async (req, res) => res.json(catalog.menu(req.user!, await cart.rules(req.user!), req.params.id))));

  // Cart
  api.get('/cart', requireUser, wrap(async (req, res) => res.json(await cart.view(req.user!))));
  api.post('/cart/items', requireUser, wrap(async (req, res) => {
    const b = z.object({ dish_id: z.string(), quantity: z.number().int().min(1).default(1), replace_cart: z.boolean().optional() }).parse(req.body);
    res.json(await cart.add(req.user!, b.dish_id, b.quantity, b.replace_cart ?? false));
  }));
  api.patch('/cart/items/:dishId', requireUser, wrap(async (req, res) => {
    const b = z.object({ quantity: z.number().int().min(0) }).parse(req.body);
    res.json(await cart.setQuantity(req.user!, req.params.dishId, b.quantity));
  }));
  api.delete('/cart', requireUser, wrap(async (req, res) => {
    await cart.clear(req.user!.id);
    res.json(await cart.view(req.user!));
  }));
  api.post('/cart/constraints', requireUser, wrap(async (req, res) => res.json(await cart.setConstraints(req.user!, req.body ?? {}))));

  // Orders
  api.post('/orders/preview', requireUser, wrap(async (req, res) => res.json(await orders.preview(req.user!))));
  api.post('/orders', requireUser, wrap(async (req, res) => {
    const b = z.object({ confirmation_id: z.string().optional(), user_reconfirmed: z.boolean().optional() }).parse(req.body ?? {});
    res.status(201).json(await orders.place(req.user!, b.confirmation_id, b.user_reconfirmed ?? false));
  }));
  api.get('/orders', requireUser, wrap(async (req, res) => res.json({ orders: await orders.list(req.user!, Number(req.query.limit) || 10) })));

  // Live order updates (G3): Server-Sent Events for the signed-in user's orders.
  api.get('/orders/stream', requireUser, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write(': connected\n\n');
    const user = req.user!;
    let closed = false;
    const onEvent = (e: OrderEvent) => {
      if (e.user_id !== user.id || closed) return;
      orders
        .get(user, e.order_id)
        .then((order) => {
          if (!closed) res.write(`event: order\ndata: ${JSON.stringify({ ...e, order })}\n\n`);
        })
        .catch(() => {
          /* order vanished */
        });
    };
    orders.events.on('order', onEvent);
    // Serverless has no background simulator, so the stream itself advances this user's orders
    // (each step is emitted once, through the listener above). Harmless where the timer runs too.
    let ticking = false;
    const tick = setInterval(() => {
      if (ticking || closed) return;
      ticking = true;
      orders
        .tickFor(user)
        .catch((e) => console.error('[stream] tick', e))
        .finally(() => (ticking = false));
    }, config.streamTickMs);
    const ping = setInterval(() => res.write(': ping\n\n'), 20_000);
    req.on('close', () => {
      closed = true;
      clearInterval(ping);
      clearInterval(tick);
      orders.events.off('order', onEvent);
    });
  });
  api.get('/orders/:id', requireUser, wrap(async (req, res) => res.json(await orders.get(req.user!, req.params.id))));
  api.post('/orders/:id/cancel', requireUser, wrap(async (req, res) => {
    const b = z.object({ reason: z.string().max(200).optional() }).parse(req.body ?? {});
    res.json(await orders.cancel(req.user!, req.params.id, b.reason));
  }));

  // Genie
  // Group orders (same rules as the MCP tools: per-member safety checks, host-only preview/place).
  const groupId = z.object({ group_id: z.string().min(3).max(20) });
  api.get('/groups/current', requireUser, wrap(async (req, res) => res.json({ group: await groups.current(req.user!) })));
  api.post('/groups', requireUser, wrap(async (req, res) => {
    const b = z.object({ name: z.string().max(60).optional(), restaurant_id: z.string().optional(), max_total: z.number().positive().optional() }).parse(req.body ?? {});
    res.status(201).json(await groups.create(req.user!, b));
  }));
  api.post('/groups/join', requireUser, rateLimit('group-join', 30, 60_000, 'user'), wrap(async (req, res) => {
    const b = z.object({ invite_code: z.string().min(3).max(20) }).parse(req.body ?? {});
    res.json(await groups.join(req.user!, b.invite_code));
  }));
  api.get('/groups/:id', requireUser, wrap(async (req, res) => res.json(await groups.view(req.user!, groupId.parse({ group_id: req.params.id }).group_id))));
  api.post('/groups/:id/items', requireUser, wrap(async (req, res) => {
    const b = z.object({ dish_id: z.string(), quantity: z.number().int().min(1).max(20).optional() }).parse(req.body ?? {});
    res.json(await groups.addItem(req.user!, req.params.id, b.dish_id, b.quantity ?? 1));
  }));
  api.patch('/groups/:id/items/:dishId', requireUser, wrap(async (req, res) => {
    const b = z.object({ quantity: z.number().int().min(0).max(20) }).parse(req.body ?? {});
    res.json(await groups.setItem(req.user!, req.params.id, req.params.dishId, b.quantity));
  }));
  api.post('/groups/:id/leave', requireUser, wrap(async (req, res) => res.json(await groups.leave(req.user!, req.params.id))));
  api.delete('/groups/:id', requireUser, wrap(async (req, res) => res.json(await groups.cancel(req.user!, req.params.id))));
  api.post('/groups/:id/preview', requireUser, wrap(async (req, res) => res.json(await groups.preview(req.user!, req.params.id))));
  api.post('/groups/:id/place', requireUser, wrap(async (req, res) => {
    const b = z.object({ confirmation_id: z.string().optional(), user_reconfirmed: z.boolean().optional() }).parse(req.body ?? {});
    res.status(201).json(await groups.place(req.user!, req.params.id, b.confirmation_id, b.user_reconfirmed ?? false));
  }));

  api.get('/genie/welcome', requireUser, wrap(async (req, res) => res.json(await genie.welcome(req.user!.id))));
  // "New chat": rules said in the previous chat end with it (when the cart is empty); returns the fresh cart.
  api.post('/genie/new-chat', requireUser, wrap(async (req, res) => res.json(await genie.newChat(req.user!.id))));
  api.get('/genie/threads/:id', requireUser, wrap(async (req, res) => {
    const t = await genie.loadThread(req.user!.id, req.params.id);
    res.json({ thread_id: t.id, history: t.state.history, pending: t.state.pending });
  }));
  api.post('/genie/chat', requireUser, rateLimit('genie', 30, 60_000, 'user'), wrap(async (req, res) => {
    // request_id: the web app sends one per message and the same one on Retry, so a retried message runs once.
    const b = z.object({ message: z.string().trim().min(1).max(2000), thread_id: z.string().max(64).optional(), stream: z.boolean().optional(), request_id: z.string().min(8).max(64).optional() }).parse(req.body);
    const wantsStream = b.stream !== false && (req.headers.accept ?? '').includes('text/event-stream');
    // Timing log for slow replies: durations and counts only (no message text, ids or secrets).
    const tm = (req as any).timing as { t0: number; cold: boolean; app_ready_ms?: number };
    const stats = newStats();
    const handlerAt = performance.now();
    let firstEventAt: number | null = null;
    const report = (result: Awaited<ReturnType<Genie['turn']>> | null, error?: string) =>
      log('genie_chat', {
        cold: tm.cold,
        app_ready_ms: tm.app_ready_ms ?? 0,
        before_handler_ms: round(handlerAt - tm.t0), // startup + sign-in check
        first_event_ms: firstEventAt === null ? null : round(firstEventAt - tm.t0),
        total_ms: round(performance.now() - tm.t0),
        stream: wantsStream,
        agent: result?.agent,
        tool_calls: result?.tool_calls,
        llm_calls: result?.usage.llm_calls,
        ...(result?.timing ?? {}),
        db: stats,
        ...(error ? { error } : {}),
      });
    if (!wantsStream) {
      const result = await withStats(stats, () => genie.turn(req.user!.id, b.message, { threadId: b.thread_id, requestId: b.request_id }));
      report(result);
      return res.json(result);
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write(': connected\n\n'); // first byte now, so a slow first event shows as work, not as a stalled connection
    try {
      const result = await withStats(stats, () =>
        genie.turn(req.user!.id, b.message, {
          threadId: b.thread_id,
          requestId: b.request_id,
          onEvent: (e) => {
            firstEventAt ??= performance.now();
            res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
          },
        }),
      );
      report(result);
    } catch (e: any) {
      report(null, String(e?.name ?? 'Error'));
      throw e;
    }
    res.end();
  }));

  app.use('/api', api);

  // ---------------------------------------------------------------- web app
  app.use(
    express.static(path.join(ROOT, 'public'), {
      setHeaders: (res) => {
        res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
      },
    }),
  );

  // ---------------------------------------------------------------- errors
  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) return res.end();
    if (err instanceof DomainError) return res.status(err.status).json(err.toJSON());
    if (err instanceof z.ZodError) {
      // `fields` lets the web app show each message next to its field.
      const fields: Record<string, string> = {};
      for (const i of err.issues) fields[String(i.path[0] ?? 'body')] ??= i.message;
      return res.status(400).json({ error: { code: 'BAD_REQUEST', message: err.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '), fields } });
    }
    if ((err as any)?.type === 'entity.parse.failed') return res.status(400).json({ error: { code: 'BAD_REQUEST', message: 'Malformed JSON body' } });
    console.error(`[http] ${req.method} ${req.path}`, err);
    res.status(500).json({ error: { code: 'INTERNAL', message: 'Unexpected server error' } });
  });

  return { app, genie };
}
