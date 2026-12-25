import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
/** Repository root (works from both src/ via tsx and dist/ via node). */
export const ROOT = path.resolve(here, '..');

// Load .env if present (Node's built-in loader; real environment variables win).
try {
  process.loadEnvFile(path.join(ROOT, '.env'));
} catch {
  /* no .env file */
}

function num(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

function bool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(raw.toLowerCase());
}

export const config = {
  port: num('PORT', 3000),
  /**
   * Without DATABASE_URL (Neon/Postgres), data is kept in an embedded Postgres (PGlite) in this
   * folder. Use ":memory:" for tests.
   */
  dbPath: process.env.DB_PATH ?? path.join(ROOT, 'var', 'pgdata'),
  dataDir: process.env.DATA_DIR ?? path.join(ROOT, 'data'),
  publicBaseUrl: process.env.PUBLIC_BASE_URL ?? '',

  /** Orders at or above this total need a second, explicit confirmation. */
  highValueThreshold: num('HIGH_VALUE_THRESHOLD', 2000),
  /** preview_order confirmation ids expire after this many seconds. */
  confirmationTtlSeconds: num('CONFIRMATION_TTL_SECONDS', 300),
  maxItemQuantity: num('MAX_ITEM_QUANTITY', 20),
  maxCartTotal: num('MAX_CART_TOTAL', 25000),
  deliveryRadiusKm: num('DELIVERY_RADIUS_KM', 15),

  /** Simulator: real seconds per simulated minute (2 => a 30 min order delivers in 60 s). */
  simSecondsPerMinute: num('SIM_SECONDS_PER_MINUTE', 2),
  simTickMs: num('SIM_TICK_MS', 1000),
  /** How often an open live-tracking stream advances its user's orders (serverless has no timer). */
  streamTickMs: num('STREAM_TICK_MS', 2000),
  /** When true, restaurants outside their open_hours (IST) are treated as closed too. */
  enforceOpenHours: bool('ENFORCE_OPEN_HOURS', false),

  /** POST /api/eval/token is required by the grading contract; can be disabled in production. */
  evalTokenEnabled: bool('EVAL_TOKEN_ENABLED', true),
  sessionTtlDays: num('SESSION_TTL_DAYS', 30),
  evalTokenTtlDays: num('EVAL_TOKEN_TTL_DAYS', 7),
  cookieSecure: bool('COOKIE_SECURE', process.env.NODE_ENV === 'production'),

  /** Genie agent: "auto" uses the LLM when a key is configured, otherwise the deterministic planner. */
  genieAgent: (process.env.GENIE_AGENT ?? 'auto') as 'auto' | 'llm' | 'rules',
};

export interface LlmConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  /** USD per million tokens, for cost reporting. */
  priceInPerM: number;
  priceOutPerM: number;
  provider: string;
}

/** Any OpenAI-compatible chat-completions endpoint with tool calling (Groq, Gemini, OpenRouter, OpenAI...). */
export function llmConfig(): LlmConfig | null {
  const explicit = process.env.LLM_API_KEY;
  let cfg: Omit<LlmConfig, 'priceInPerM' | 'priceOutPerM'> | null = null;
  if (explicit) {
    cfg = {
      provider: 'custom',
      apiKey: explicit,
      baseUrl: process.env.LLM_BASE_URL ?? 'https://api.openai.com/v1',
      model: process.env.LLM_MODEL ?? 'gpt-4o-mini',
    };
  } else if (process.env.GROQ_API_KEY) {
    cfg = {
      provider: 'groq',
      apiKey: process.env.GROQ_API_KEY,
      baseUrl: 'https://api.groq.com/openai/v1',
      model: process.env.LLM_MODEL ?? 'llama-3.3-70b-versatile',
    };
  } else if (process.env.GEMINI_API_KEY) {
    cfg = {
      provider: 'gemini',
      apiKey: process.env.GEMINI_API_KEY,
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
      model: process.env.LLM_MODEL ?? 'gemini-2.5-flash',
    };
  } else if (process.env.OPENROUTER_API_KEY) {
    cfg = {
      provider: 'openrouter',
      apiKey: process.env.OPENROUTER_API_KEY,
      baseUrl: 'https://openrouter.ai/api/v1',
      model: process.env.LLM_MODEL ?? 'openai/gpt-4o-mini',
    };
  } else if (process.env.OPENAI_API_KEY) {
    cfg = {
      provider: 'openai',
      apiKey: process.env.OPENAI_API_KEY,
      baseUrl: 'https://api.openai.com/v1',
      model: process.env.LLM_MODEL ?? 'gpt-4o-mini',
    };
  }
  if (!cfg) return null;
  const known = KNOWN_PRICES[cfg.model] ?? [0, 0];
  return {
    ...cfg,
    priceInPerM: num('LLM_PRICE_IN_PER_M', known[0]),
    priceOutPerM: num('LLM_PRICE_OUT_PER_M', known[1]),
  };
}

/** Public list prices (USD per 1M input/output tokens) used only for eval cost estimates. Override via env. */
const KNOWN_PRICES: Record<string, [number, number]> = {
  'llama-3.3-70b-versatile': [0.59, 0.79],
  'openai/gpt-oss-120b': [0.15, 0.75],
  'gemini-2.5-flash': [0.3, 2.5],
  'gemini-2.5-flash-lite': [0.1, 0.4],
  'gpt-4o-mini': [0.15, 0.6],
  'openai/gpt-4o-mini': [0.15, 0.6],
};

/** City centres: users without explicit coordinates are placed here. */
export const CITY_CENTRES: Record<string, { lat: number; lng: number }> = {
  Bengaluru: { lat: 12.9716, lng: 77.5946 },
  Mumbai: { lat: 19.076, lng: 72.8777 },
  Delhi: { lat: 28.6139, lng: 77.209 },
  Hyderabad: { lat: 17.385, lng: 78.4867 },
  Chennai: { lat: 13.0827, lng: 80.2707 },
  Pune: { lat: 18.5204, lng: 73.8567 },
};

const CITY_ALIASES: Record<string, string> = {
  bangalore: 'Bengaluru',
  bengaluru: 'Bengaluru',
  blr: 'Bengaluru',
  mumbai: 'Mumbai',
  bombay: 'Mumbai',
  delhi: 'Delhi',
  'new delhi': 'Delhi',
  hyderabad: 'Hyderabad',
  chennai: 'Chennai',
  madras: 'Chennai',
  pune: 'Pune',
  poona: 'Pune',
};

export function normalizeCity(input: string | undefined | null): string | null {
  if (!input) return null;
  return CITY_ALIASES[input.trim().toLowerCase()] ?? null;
}
