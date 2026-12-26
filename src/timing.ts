/**
 * Request timing for diagnosing slow replies. Logs are one JSON line each and never contain message
 * text, ids, tokens, keys or connection strings: only durations, counts and status codes.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export interface RequestStats {
  db_queries: number;
  db_ms: number;
  /** Time spent waiting for a pooled connection (transactions). */
  db_wait_ms: number;
  db_slow: number;
}

const store = new AsyncLocalStorage<RequestStats>();

export function newStats(): RequestStats {
  return { db_queries: 0, db_ms: 0, db_wait_ms: 0, db_slow: 0 };
}

/** Runs fn with DB timing collected into stats. */
export function withStats<T>(stats: RequestStats, fn: () => T): T {
  return store.run(stats, fn);
}

const SLOW_QUERY_MS = 1000;

/** Records one database query (the SQL is parameterized; only its first words are logged when slow). */
export function recordQuery(sql: string, ms: number): void {
  const s = store.getStore();
  if (s) {
    s.db_queries++;
    s.db_ms += ms;
  }
  if (ms >= SLOW_QUERY_MS) {
    if (s) s.db_slow++;
    log('db_slow_query', { ms: Math.round(ms), sql: sql.replace(/\s+/g, ' ').trim().slice(0, 40) });
  }
}

export function recordConnectionWait(ms: number, pool: { totalCount: number; idleCount: number; waitingCount: number }): void {
  const s = store.getStore();
  if (s) s.db_wait_ms += ms;
  if (ms >= 500) log('db_connection_wait', { ms: Math.round(ms), total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount });
}

/** This instance: when it started and how long startup (database + catalog) took. */
export const instance = { startedAt: Date.now(), startupMs: null as number | null, requests: 0 };

let sink: ((line: string) => void) | null = null;
/** Tests capture the log lines here (they are not printed during tests otherwise). */
export function setLogSink(fn: ((line: string) => void) | null): void {
  sink = fn;
}

export function log(evt: string, data: Record<string, unknown>): void {
  const line = JSON.stringify({ evt, ...data });
  if (sink) return sink(line);
  if (process.env.NODE_ENV === 'test' || process.env.VITEST) return;
  console.log(line);
}

export const round = (ms: number) => Math.round(ms);
