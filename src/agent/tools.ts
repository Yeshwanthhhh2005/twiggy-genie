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
export interface GroupMode {
  group_id: string;
  is_host: boolean;
  restaurant_id: string | null;
}

export class ToolRunner {
  readonly calls: Array<{ name: string; args: Record<string, unknown>; ok: boolean; ms: number }> = [];
  /** Latest outcome per tool name (the orchestrator reads previews from here). */
  readonly last = new Map<string, ToolOutcome>();
  /**
   * When the user is in an open group order, personal-cart tools are routed to the group tools,
   * so both planners work unchanged. The trace shows the real (group) tool names.
   * preview_order never creates a group confirmation implicitly: the host previews only when they
   * explicitly ask to place the group order.
   */
  groupMode: GroupMode | null = null;
  /**
   * Set while the planner runs a message that doesn't ask to add or order anything ("Which of those are
   * okay for him?"): add_to_cart / add_to_group_order are refused in code with this message.
   */
  addsBlocked: string | null = null;
  private seq = 0;

  constructor(
    private client: Client,
    private emit: (e: GenieEvent) => void,
  ) {}

  async list() {
    return (await this.client.listTools()).tools;
  }

  async call<T = any>(name: string, args: Record<string, unknown> = {}): Promise<ToolOutcome<T>> {
    if (this.addsBlocked && (name === 'add_to_cart' || name === 'add_to_group_order')) {
      this.emit({ type: 'guardrail', rule: 'no_unasked_add', message: `Blocked ${name}: the user didn't ask to add or order anything in this message.` });
      const outcome: ToolOutcome<T> = { ok: false, data: null as T, error: { code: 'FORBIDDEN', message: this.addsBlocked }, ms: 0 };
      return outcome;
    }
    const g = this.groupMode;
    if (g) {
      const gid = { group_id: g.group_id };
      switch (name) {
        case 'search_restaurants':
          if (g.restaurant_id && !args.restaurant_id) args = { ...args, restaurant_id: g.restaurant_id };
          break;
        case 'add_to_cart': {
          const out = await this.call('add_to_group_order', { ...gid, dish_id: args.dish_id, quantity: args.quantity ?? 1 });
          if (out.ok) g.restaurant_id = out.data.restaurant?.restaurant_id ?? g.restaurant_id;
          return this.asCart(out) as ToolOutcome<T>;
        }
        case 'update_cart_item':
          return this.asCart(await this.call('update_group_item', { ...gid, dish_id: args.dish_id, quantity: args.quantity })) as ToolOutcome<T>;
        case 'view_cart':
        case 'preview_order':
          return this.asCart(await this.call('view_group_order', gid)) as ToolOutcome<T>;
        case 'clear_cart': {
          let view = await this.call('view_group_order', gid);
          const mine = view.ok ? (view.data.members.find((m: any) => m.is_you)?.items ?? []) : [];
          for (const i of mine) view = await this.call('update_group_item', { ...gid, dish_id: i.dish_id, quantity: 0 });
          return this.asCart(view) as ToolOutcome<T>;
        }
      }
    }
    return this.raw<T>(name, args);
  }

  /** A group view presented as this member's cart (their own items), with the full group attached. */
  private asCart(out: ToolOutcome): ToolOutcome {
    if (!out.ok) return out;
    const gview = out.data;
    const me = gview.members.find((m: any) => m.is_you);
    const items = (me?.items ?? []).map((i: any) => ({ ...i, allowed_for_you: true }));
    return {
      ...out,
      data: {
        restaurant: gview.restaurant ? { ...gview.restaurant, delivers_to_you: gview.restaurant.delivers_to_host } : null,
        items,
        item_count: items.reduce((n: number, i: any) => n + i.quantity, 0),
        subtotal: me?.subtotal ?? 0,
        total: me?.subtotal ?? 0,
        eta_minutes: gview.eta_minutes,
        warnings: gview.warnings,
        group: gview,
      },
    };
  }

  private async raw<T = any>(name: string, args: Record<string, unknown>): Promise<ToolOutcome<T>> {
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
    this.last.set(name, outcome);
    if (outcome.ok && outcome.data && ['add_to_cart', 'update_cart_item', 'view_cart', 'clear_cart'].includes(name)) {
      this.emit({ type: 'cart', cart: outcome.data });
    }
    if (outcome.ok && (outcome.data as any)?.invite_code) this.emit({ type: 'group', group: outcome.data });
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
      return `rules now: ${d.effective_rules?.diet}, ${d.effective_rules?.allergens_excluded?.length ? `no ${d.effective_rules.allergens_excluded.join('/')}` : 'no allergies set'}${d.max_total ? `, max ${rupees(d.max_total)}` : ''}`;
    case 'get_profile':
      return `${d.user?.name}, ${d.user?.city}${d.usual ? ` · usual: ${d.usual.restaurant_name}` : ''}`;
    case 'list_orders':
      return `${d.orders?.length ?? 0} order(s)`;
    case 'create_group_order':
    case 'join_group_order':
    case 'view_group_order':
    case 'add_to_group_order':
    case 'update_group_item':
    case 'cancel_group_order':
      return `group ${d.group_id} (${d.status}): ${d.members?.length ?? 0} people, ${d.item_count} item(s), ${rupees(d.total ?? 0)}${d.restaurant ? ` from ${d.restaurant.name}` : ''}`;
    case 'leave_group_order':
      return `left ${d.group_id}`;
    case 'preview_group_order':
      return `group preview ${rupees(d.total)} for ${d.members?.length ?? 0} people, confirmation ${String(d.confirmation_id).slice(0, 10)}…${d.requires_reconfirmation ? ' (needs reconfirmation)' : ''}`;
    case 'place_group_order':
      return `group order ${d.order_id} placed (${rupees(d.total)})`;
    default:
      return 'ok';
  }
}
