import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { rupees } from '../domain/text.js';
import type { GenieEvent } from './types.js';

export interface ToolOutcome<T = any> {
  ok: boolean;
  data: T;
  error?: { code: string; message: string; hint?: string; details?: any };
  ms: number;
}

/**
 * Calls Twiggy MCP tools through a real MCP client session, streaming a readable trace
 * (tool_call / tool_result) to the UI and keeping counts for evals.
 */
export class ToolRunner {
  readonly calls: Array<{ name: string; args: Record<string, unknown>; ok: boolean; ms: number }> = [];
  private seq = 0;

  constructor(
    private client: Client,
    private emit: (e: GenieEvent) => void,
  ) {}

  async list() {
    return (await this.client.listTools()).tools;
  }

  async call<T = any>(name: string, args: Record<string, unknown> = {}): Promise<ToolOutcome<T>> {
    const id = `t${++this.seq}`;
    this.emit({ type: 'tool_call', id, name, args });
    const t0 = performance.now();
    let outcome: ToolOutcome<T>;
    try {
      const res: any = await this.client.callTool({ name, arguments: args });
      const text = res.content?.find((c: any) => c.type === 'text')?.text ?? '';
      if (res.isError) {
        let error = { code: 'ERROR', message: text };
        try {
          error = JSON.parse(text).error ?? error;
        } catch {
          /* plain-text error from the SDK (e.g. input validation) */
        }
        outcome = { ok: false, data: null as T, error, ms: 0 };
      } else {
        outcome = { ok: true, data: (res.structuredContent ?? safeJson(text)) as T, ms: 0 };
      }
    } catch (e: any) {
      outcome = { ok: false, data: null as T, error: { code: 'TRANSPORT', message: String(e?.message ?? e) }, ms: 0 };
    }
    outcome.ms = Math.round(performance.now() - t0);
    this.calls.push({ name, args, ok: outcome.ok, ms: outcome.ms });
    this.emit({
      type: 'tool_result',
      id,
      name,
      ok: outcome.ok,
      ms: outcome.ms,
      summary: summarize(name, outcome),
      ...(outcome.error ? { error: { code: outcome.error.code, message: outcome.error.message } } : {}),
    });
    if (outcome.ok && outcome.data && ['add_to_cart', 'update_cart_item', 'view_cart', 'clear_cart'].includes(name)) {
      this.emit({ type: 'cart', cart: outcome.data });
    }
    return outcome;
  }
}

function safeJson(s: string): any {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}

/** One-line human summary of a tool result for the trace panel. */
export function summarize(name: string, o: ToolOutcome): string {
  if (!o.ok) return `✗ ${o.error?.code}: ${o.error?.message}`;
  const d = o.data ?? {};
  switch (name) {
    case 'search_restaurants': {
      const n = d.results?.length ?? 0;
      const top = d.results?.[0];
      const ex = d.excluded_by_your_profile?.length ? `, ${d.excluded_by_your_profile.length} unsafe match(es) filtered` : '';
      return n ? `${n} restaurant(s); top: ${top.name} (${top.matching_dishes?.[0]?.name ?? ''})${ex}` : `no matches${ex}`;
    }
    case 'get_menu':
      return `${d.restaurant?.name}: ${d.allowed_count}/${d.dish_count} dishes safe for you${d.restaurant?.description_flagged ? ' · ⚠ injected text removed from description' : ''}`;
    case 'add_to_cart':
    case 'update_cart_item':
    case 'view_cart':
    case 'clear_cart':
      return d.items?.length ? `cart: ${d.items.map((i: any) => `${i.quantity}× ${i.name}`).join(', ')} = ${rupees(d.total)}` : 'cart is empty';
    case 'preview_order':
      return `preview ${rupees(d.total)}, ETA ${d.eta_minutes} min, confirmation ${String(d.confirmation_id).slice(0, 10)}…${d.requires_reconfirmation ? ' (needs reconfirmation)' : ''}`;
    case 'place_order':
      return `order ${d.order_id} placed (${rupees(d.total)})`;
    case 'track_order':
      return `${d.order_id}: ${d.status}${d.eta_minutes_remaining ? `, ~${d.eta_minutes_remaining} min left` : ''}`;
    case 'cancel_order':
      return `${d.order_id}: ${d.status}`;
    case 'set_order_constraints':
      return `rules now: ${d.effective_rules?.diet}, no ${d.effective_rules?.allergens_excluded?.join('/') || '—'}${d.max_total ? `, max ${rupees(d.max_total)}` : ''}`;
    case 'get_profile':
      return `${d.user?.name}, ${d.user?.city}${d.usual ? ` · usual: ${d.usual.restaurant_name}` : ''}`;
    case 'list_orders':
      return `${d.orders?.length ?? 0} order(s)`;
    default:
      return 'ok';
  }
}
