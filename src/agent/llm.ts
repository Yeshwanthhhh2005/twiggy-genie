import type { LlmConfig } from '../config.js';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>;
  tool_call_id?: string;
}

export interface ToolSpec {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export interface CompletionResult {
  content: string;
  toolCalls: Array<{ id: string; name: string; arguments: string }>;
  usage: { input_tokens: number; output_tokens: number };
  finishReason: string | null;
}

/**
 * Minimal streaming client for any OpenAI-compatible /chat/completions endpoint with tool calling.
 * Text deltas are passed to onText as they arrive.
 */
export async function streamCompletion(
  cfg: LlmConfig,
  messages: ChatMessage[],
  tools: ToolSpec[],
  onText: (delta: string) => void,
  signal?: AbortSignal,
): Promise<CompletionResult> {
  const body: Record<string, unknown> = {
    model: cfg.model,
    messages,
    tools,
    tool_choice: 'auto',
    temperature: 0.2,
    stream: true,
    stream_options: { include_usage: true },
  };
  const FIRST_BYTE_TIMEOUT_MS = Number(process.env.LLM_FIRST_BYTE_TIMEOUT_MS ?? 20_000);
  const IDLE_TIMEOUT_MS = Number(process.env.LLM_IDLE_TIMEOUT_MS ?? 30_000);
  const TOTAL_TIMEOUT_MS = Number(process.env.LLM_TIMEOUT_MS ?? 90_000);
  // A provider can stall mid-stream. Without limits a chat turn (or an eval run) would hang forever.
  const ctrl = new AbortController();
  const abort = (why: string) => ctrl.abort(new Error(why));
  signal?.addEventListener('abort', () => abort('cancelled'), { once: true });
  const total = setTimeout(() => abort(`LLM request took longer than ${TOTAL_TIMEOUT_MS / 1000}s`), TOTAL_TIMEOUT_MS);
  let idle = setTimeout(() => abort(`LLM did not respond within ${FIRST_BYTE_TIMEOUT_MS / 1000}s`), FIRST_BYTE_TIMEOUT_MS);
  const touch = () => {
    clearTimeout(idle);
    idle = setTimeout(() => abort(`LLM stream stalled for ${IDLE_TIMEOUT_MS / 1000}s`), IDLE_TIMEOUT_MS);
  };
  try {
    let res = await post(cfg, body, ctrl.signal);
    if (res.status === 400) {
      // Some providers reject stream_options; retry once without it.
      delete body.stream_options;
      res = await post(cfg, body, ctrl.signal);
    }
    if (res.status === 429 || res.status >= 500) {
      await res.body?.cancel().catch(() => {});
      await new Promise((r) => setTimeout(r, 1500));
      touch();
      res = await post(cfg, body, ctrl.signal);
    }
    if (!res.ok || !res.body) {
      const text = await res.text().catch(() => '');
      throw new Error(`LLM request failed (${res.status}): ${text.slice(0, 300)}`);
    }
    touch();
    const watched = res.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({ transform: (chunk, c) => { touch(); c.enqueue(chunk); } }));
    return await parseStream(watched, onText, messages);
  } catch (e: any) {
    if (ctrl.signal.aborted && ctrl.signal.reason instanceof Error) throw ctrl.signal.reason;
    throw e;
  } finally {
    clearTimeout(total);
    clearTimeout(idle);
  }
}



async function post(cfg: LlmConfig, body: Record<string, unknown>, signal?: AbortSignal) {
  return fetch(`${cfg.baseUrl.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
    body: JSON.stringify(body),
    signal,
  });
}

export async function parseStream(stream: ReadableStream<Uint8Array>, onText: (d: string) => void, promptForEstimate: ChatMessage[] = []): Promise<CompletionResult> {
  const decoder = new TextDecoder();
  let buffer = '';
  let content = '';
  let finishReason: string | null = null;
  let usage: CompletionResult['usage'] | null = null;
  const calls = new Map<number, { id: string; name: string; arguments: string }>();

  const handle = (line: string) => {
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') return;
    let chunk: any;
    try {
      chunk = JSON.parse(data);
    } catch {
      return;
    }
    if (chunk.usage) usage = { input_tokens: chunk.usage.prompt_tokens ?? 0, output_tokens: chunk.usage.completion_tokens ?? 0 };
    const choice = chunk.choices?.[0];
    if (!choice) return;
    if (choice.finish_reason) finishReason = choice.finish_reason;
    const delta = choice.delta ?? {};
    if (typeof delta.content === 'string' && delta.content) {
      content += delta.content;
      onText(delta.content);
    }
    for (const tc of delta.tool_calls ?? []) {
      const idx = tc.index ?? calls.size;
      const cur = calls.get(idx) ?? { id: '', name: '', arguments: '' };
      if (tc.id) cur.id = tc.id;
      if (tc.function?.name) cur.name += tc.function.name;
      if (tc.function?.arguments) cur.arguments += tc.function.arguments;
      calls.set(idx, cur);
    }
  };

  const reader = stream.getReader();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let nl: number;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      handle(buffer.slice(0, nl).trim());
      buffer = buffer.slice(nl + 1);
    }
  }
  if (buffer.trim()) handle(buffer.trim());

  const toolCalls = [...calls.values()].map((c, i) => ({ ...c, id: c.id || `call_${i}` }));
  const estimate = () => ({
    input_tokens: Math.ceil(JSON.stringify(promptForEstimate).length / 4),
    output_tokens: Math.ceil((content.length + JSON.stringify(toolCalls).length) / 4),
  });
  return { content, toolCalls, usage: usage ?? estimate(), finishReason };
}

/** Converts an MCP tool's JSON Schema into something every OpenAI-compatible provider accepts. */
export function toToolSpec(tool: { name: string; description?: string; inputSchema: any }): ToolSpec {
  return {
    type: 'function',
    function: { name: tool.name, description: (tool.description ?? '').slice(0, 1000), parameters: cleanSchema(tool.inputSchema ?? { type: 'object', properties: {} }) },
  };
}

function cleanSchema(schema: any): any {
  if (Array.isArray(schema)) return schema.map(cleanSchema);
  if (!schema || typeof schema !== 'object') return schema;
  const out: any = {};
  for (const [k, v] of Object.entries(schema)) {
    if (['$schema', 'additionalProperties', '$id', 'default', 'exclusiveMinimum', 'exclusiveMaximum'].includes(k)) continue;
    out[k] = cleanSchema(v);
  }
  if (out.type === 'object' && !out.properties) out.properties = {};
  return out;
}
