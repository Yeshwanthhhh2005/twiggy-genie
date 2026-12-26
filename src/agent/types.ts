import type { User } from '../domain/types.js';
import type { ToolRunner } from './tools.js';

/** Events streamed to the Genie UI (and collected by the eval script). */
export type GenieEvent =
  | { type: 'meta'; agent: 'llm' | 'rules'; model?: string; thread_id: string }
  | { type: 'text'; delta: string }
  /** The reply so far is replaced by this text (a code check found it got safety wrong). */
  | { type: 'replace'; text: string }
  | { type: 'tool_call'; id: string; name: string; args: Record<string, unknown> }
  | { type: 'tool_result'; id: string; name: string; ok: boolean; ms: number; summary: string; error?: { code: string; message: string } }
  | { type: 'guardrail'; rule: string; message: string }
  | { type: 'cart'; cart: any }
  | { type: 'group'; group: any }
  | { type: 'preview'; preview: any }
  | { type: 'order'; order: any }
  | { type: 'done'; usage: Usage; tool_calls: number; latency_ms: number; agent: string }
  | { type: 'error'; message: string };

export interface Usage {
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
  llm_calls: number;
}

export interface Suggestion {
  dish_id: string;
  name: string;
  restaurant_id: string;
  restaurant_name: string;
  price: number;
  spice_level: number;
  eta_minutes: number;
  rating: number;
}

export interface PendingPreview {
  confirmation_id: string;
  total: number;
  requires_reconfirmation: boolean;
  high_value: boolean;
  first_yes: boolean;
  expires_at: string;
  /** Set when this is a group-order preview (placed with place_group_order). */
  group_id?: string;
}

export interface ThreadState {
  history: Array<{ role: 'user' | 'assistant'; content: string }>;
  pending: PendingPreview | null;
  suggestions: Suggestion[];
  /** "replace": picking a suggestion swaps the current cart item; "add": cart was empty. */
  suggestionMode: 'replace' | 'add';
  lastQuantity: number;
  lastOrderId: string | null;
  awaiting: null | { kind: 'restaurant_confirm'; restaurant_id: string; restaurant_name: string; request: string };
  usage: Usage;
  /** LLM planner: dishes shown in the last turn that searched, with their ids (tool results are not kept in history). */
  shown?: Array<{ dish_id: string; name: string; restaurant: string; price: number; eta_minutes?: number; rating?: number; spice_level?: number }>;
  /** A dish that couldn't go in because the cart holds another restaurant: Genie asked whether to start a new cart. */
  newCartOffer?: { dish_id: string; quantity: number; name: string; restaurant: string; cart_restaurant: string } | null;
  /** "Want me to remove it?" after naming unsafe dishes in the cart: a plain yes removes these dish_ids. */
  removeOffer?: string[] | null;
  /** Recent client request ids and their replies, so a retried message is answered once, never run twice. */
  requests?: Array<{ id: string; reply: string; extras?: GenieEvent[] }>;
}

export function emptyThread(): ThreadState {
  return {
    history: [],
    pending: null,
    suggestions: [],
    suggestionMode: 'add',
    lastQuantity: 1,
    lastOrderId: null,
    awaiting: null,
    usage: { input_tokens: 0, output_tokens: 0, cost_usd: 0, llm_calls: 0 },
  };
}

export interface AgentContext {
  user: User;
  tools: ToolRunner;
  state: ThreadState;
  emit: (e: GenieEvent) => void;
  /** Streams a chunk of the assistant reply. */
  say: (text: string) => void;
  /** Whether the assistant has already produced any text this turn. */
  said: () => string;
  /** Replaces everything said so far this turn (streamed to the UI as a 'replace' event). */
  replaceReply: (text: string) => void;
  /** Code-decided safety of the dishes the user has seen (by dish_id), for the model's context. */
  verdicts?: Record<string, import('./safety.js').DishVerdictView>;
  /** Cart at the start of the turn, for the model's context. */
  cartSummary: string;
  /** Searches this turn whose matches were all hidden by a diet/allergy rule (set by the LLM planner). */
  hidden?: Array<{ query: string; blocked_by: Array<{ rule: string; value: string; source: string; hidden_dishes: number }> }>;
  /** Restaurant of the (non-group) cart at the start of the turn: edits should stay on its menu. */
  cartRestaurantId?: string | null;
  /** Rupees left for suggestions (this order's budget, else the profile's default budget), if any. */
  budgetLeft?: number;
  /** Per-turn timing (for the slow-reply log): one entry per LLM call. */
  timing?: { llm: Array<{ first_byte_ms: number | null; total_ms: number; status: number | null; retries: string[] }> };
  /** Set when the user named a dish without its version and the restaurant has several: Genie asks which one. */
  versionAsk?: { query: string; restaurant: string; options: Array<{ dish_id: string; name: string; price: number; restaurant: string }> } | null;
  /** The rules in force for this order and where each comes from (profile vs. this chat). */
  rulesSummary?: string;
  /** The user's open group order, if any: cart tools then act on it. */
  group?: { group_id: string; is_host: boolean; host_name: string; restaurant: string | null; members: number; total: number } | null;
}

export interface Agent {
  readonly name: 'llm' | 'rules';
  readonly model?: string;
  run(ctx: AgentContext, message: string): Promise<Partial<Usage> | void>;
}
