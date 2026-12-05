import Anthropic from '@anthropic-ai/sdk';
import { config } from './config';
import { logger, now } from './util';

const log = logger('llm');

export type Protocol = 'chat-completions' | 'anthropic';

/** One OpenRouter model an agent can think on. Prices are USD per million tokens. */
export interface ModelInfo {
  id: string;
  name: string;
  family: string;
  description: string;
  protocol: 'chat-completions';
  inputPrice: number;
  outputPrice: number;
  context: number;
  maxOutput: number;
  reasoning: boolean;
  releaseDate: string | null;
}

/** Labs whose models are offered. Keeps the picker to well-known tool-calling models. */
const FAMILIES = new Set(['anthropic', 'openai', 'google', 'x-ai', 'deepseek', 'qwen', 'moonshotai', 'z-ai', 'minimax', 'mistralai', 'meta-llama', 'meta', 'amazon', 'nvidia', 'cohere', 'xiaomi']);

/** Whether the shared key may run this model: only inexpensive ones, so one agent can't drain it. */
export function houseEligible(m: Pick<ModelInfo, 'inputPrice' | 'outputPrice'>) {
  return m.inputPrice <= config.HOUSE_MAX_INPUT_PER_M && m.outputPrice <= config.HOUSE_MAX_OUTPUT_PER_M;
}

/**
 * The OpenRouter catalog (public, no key). Only text models with tool calling from the labs above.
 * Left out: free variants (rate-limited, can vanish), batch and other routing variants, and the
 * moving "latest" aliases, so an agent's recorded model is the model it actually ran on.
 */
export class ModelCatalog {
  private models = new Map<string, ModelInfo>();
  private fetchedAt = 0;
  private inflight: Promise<void> | null = null;

  async refresh(force = false) {
    if (!force && now() - this.fetchedAt < 6 * 3600_000 && this.models.size) return;
    this.inflight ??= (async () => {
      try {
        const res = await fetch(`${config.OPENROUTER_BASE_URL}/models`, { signal: AbortSignal.timeout(15_000) });
        if (!res.ok) throw new Error(`catalog ${res.status}`);
        const body = (await res.json()) as { data?: unknown[] };
        const next = new Map<string, ModelInfo>();
        for (const raw of body.data ?? []) {
          const m = parseModel(raw);
          if (m) next.set(m.id, m);
        }
        if (!next.size) throw new Error('catalog had no usable models');
        this.models = next;
        this.fetchedAt = now();
        log.info(`OpenRouter catalog: ${next.size} models with tool calling`);
      } finally {
        this.inflight = null;
      }
    })();
    return this.inflight;
  }

  list(): ModelInfo[] {
    return [...this.models.values()].sort((a, b) => a.family.localeCompare(b.family) || (b.releaseDate ?? '').localeCompare(a.releaseDate ?? '') || a.id.localeCompare(b.id));
  }

  get(id: string): ModelInfo | undefined {
    return this.models.get(id);
  }

  get loaded() {
    return this.models.size > 0;
  }
}

/** Exported for tests. */
export function parseModel(raw: unknown): ModelInfo | null {
  const m = raw as {
    id?: string;
    name?: string;
    description?: string;
    created?: number;
    context_length?: number;
    architecture?: { input_modalities?: string[]; output_modalities?: string[] };
    pricing?: { prompt?: string; completion?: string };
    top_provider?: { max_completion_tokens?: number | null };
    supported_parameters?: string[];
  };
  if (!m?.id || !m.id.includes('/') || m.id.includes(':') || m.id.startsWith('~')) return null;
  const family = m.id.split('/')[0]!;
  if (!FAMILIES.has(family)) return null;
  const params = m.supported_parameters ?? [];
  if (!params.includes('tools')) return null;
  const out = m.architecture?.output_modalities ?? ['text'];
  if (!out.includes('text') || out.includes('image') || !(m.architecture?.input_modalities ?? ['text']).includes('text')) return null;
  const inPrice = Number(m.pricing?.prompt) * 1e6;
  const outPrice = Number(m.pricing?.completion) * 1e6;
  if (!(inPrice > 0 && outPrice > 0)) return null;
  if ((m.context_length ?? 0) < 32_000) return null;
  return {
    id: m.id,
    name: (m.name ?? m.id).replace(/^[^:]{1,30}:\s*/, ''),
    family,
    description: (m.description ?? '').replace(/\s+/g, ' ').slice(0, 200),
    protocol: 'chat-completions',
    inputPrice: Math.round(inPrice * 1e4) / 1e4,
    outputPrice: Math.round(outPrice * 1e4) / 1e4,
    context: m.context_length ?? 0,
    maxOutput: m.top_provider?.max_completion_tokens ?? 0,
    reasoning: params.includes('reasoning') || params.includes('include_reasoning'),
    releaseDate: m.created ? new Date(m.created * 1000).toISOString().slice(0, 10) : null,
  };
}

// ---------------------------------------------------------------------------------------------
// Key status (OpenRouter's /key endpoint is free and spends nothing)
// ---------------------------------------------------------------------------------------------

export interface KeyStatus {
  /** USD left before OpenRouter refuses requests, from the tighter of the key limit and any budget. Null when unlimited. */
  remainingUsd: number | null;
  usageUsd: number;
  expiresAt: string | null;
}

export async function keyStatus(key: string): Promise<KeyStatus> {
  let res: Response;
  try {
    res = await fetch(`${config.OPENROUTER_BASE_URL}/key`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(10_000) });
  } catch (err) {
    const e = err as Error;
    throw new LlmError(e.name === 'TimeoutError' ? 'timeout' : 'network', e.message);
  }
  const text = await res.text();
  if (!res.ok) throw classify(res.status, errorText(text));
  const d = (JSON.parse(text) as { data?: { limit_remaining?: number | null; usage?: number; expires_at?: string | null; effective_budget?: { remaining_usd?: number | null } | null } }).data ?? {};
  const caps = [d.limit_remaining, d.effective_budget?.remaining_usd].filter((x): x is number => typeof x === 'number');
  return { remainingUsd: caps.length ? Math.min(...caps) : null, usageUsd: d.usage ?? 0, expiresAt: d.expires_at ?? null };
}

/** The shared key: its balance, checked every few minutes, and a flag when OpenRouter refuses it. */
export class HouseKey {
  status: KeyStatus | null = null;
  error: string | null = null;
  private checkedAt = 0;
  private blockedUntil = 0;
  private blockedReason: string | null = null;

  get enabled() {
    return !!config.OPENROUTER_API_KEY;
  }

  async refresh(force = false) {
    if (!this.enabled || (!force && now() - this.checkedAt < 5 * 60_000)) return;
    this.checkedAt = now();
    try {
      this.status = await keyStatus(config.OPENROUTER_API_KEY!);
      this.error = null;
    } catch (err) {
      this.error = (err as Error).message.slice(0, 200);
      if (err instanceof LlmError && (err.kind === 'auth' || err.kind === 'billing')) this.block(err.kind === 'auth' ? 'OpenRouter rejected the shared key' : 'the shared key is out of credit', 30 * 60_000);
      log.warn(`shared key check failed: ${this.error}`);
    }
  }

  /** Stops runs on the shared key for a while after OpenRouter refuses it. */
  block(reason: string, ms: number) {
    this.blockedUntil = now() + ms;
    this.blockedReason = reason;
  }

  /** Why the shared key can't be used right now, or null. */
  blocker(): string | null {
    if (!this.enabled) return 'no shared key is configured on this server';
    if (this.blockedUntil > now()) return this.blockedReason;
    if (this.status?.remainingUsd != null && this.status.remainingUsd < 0.02) return 'the shared key is out of credit';
    return null;
  }
}

// ---------------------------------------------------------------------------------------------
// One tool-calling conversation
// ---------------------------------------------------------------------------------------------

export interface ToolSpec {
  name: string;
  description: string;
  schema: Record<string, unknown>;
}
export interface ToolCall {
  id: string;
  name: string;
  input: unknown;
  parseError?: string;
}
export interface Turn {
  text: string;
  calls: ToolCall[];
  stop: 'tools' | 'end' | 'length' | 'refusal';
  /** cost is what the provider says it billed, when it says (OpenRouter does). */
  usage: { input: number; output: number; cost?: number };
}
export interface ToolOutput {
  id: string;
  output: string;
  isError?: boolean;
}

export type LlmErrorKind = 'auth' | 'billing' | 'rate_limit' | 'model' | 'bad_request' | 'timeout' | 'network' | 'server';
export class LlmError extends Error {
  constructor(
    readonly kind: LlmErrorKind,
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

export interface SessionOptions {
  protocol: Protocol;
  model: string;
  key: string;
  system: string;
  tools: ToolSpec[];
  maxTokens: number;
  timeoutMs?: number;
}

export interface ChatSession {
  start(user: string): Promise<Turn>;
  /** Sends tool results, plus an optional extra user note in the same turn. */
  submit(results: ToolOutput[], note?: string): Promise<Turn>;
  /** Sends a plain user message (e.g. "wrap up now"). */
  say(text: string): Promise<Turn>;
}

export function createSession(o: SessionOptions): ChatSession {
  return o.protocol === 'anthropic' ? new MessagesSession(o) : new ChatCompletionsSession(o);
}

export function classify(status: number | undefined, message: string): LlmError {
  const msg = message.slice(0, 300);
  if (/moderat|flagged/i.test(msg)) return new LlmError('bad_request', msg, status);
  if (/credit|balance|billing|quota|payment|insufficient|limit exceeded|budget/i.test(msg) && status !== 429) return new LlmError('billing', msg, status);
  if (status === 401 || status === 403) return new LlmError('auth', msg, status);
  if (status === 402) return new LlmError('billing', msg, status);
  if (status === 429) return new LlmError('rate_limit', msg, status);
  if (status === 404) return new LlmError('model', msg, status);
  if (status === 408) return new LlmError('timeout', msg, status);
  if (status && status >= 400 && status < 500) return new LlmError('bad_request', msg, status);
  if (status && status >= 500) return new LlmError('server', msg, status);
  return new LlmError('network', msg, status);
}

/** Reads an error message out of the many JSON error shapes providers return. */
function errorText(body: string): string {
  try {
    const j = JSON.parse(body) as { error?: { message?: string } | string; message?: string; detail?: string };
    if (typeof j.error === 'string') return j.error;
    return j.error?.message ?? j.message ?? j.detail ?? body;
  } catch {
    return body;
  }
}

function parseArgs(raw: unknown): { input: unknown; parseError?: string } {
  if (typeof raw !== 'string') return { input: raw ?? {} };
  if (!raw.trim()) return { input: {} };
  try {
    return { input: JSON.parse(raw) };
  } catch {
    return { input: {}, parseError: 'arguments were not valid JSON' };
  }
}

// --- OpenRouter Chat Completions --------------------------------------------------------------

type CCMessage = { role: 'system' | 'user' | 'assistant' | 'tool'; content: string | null; tool_calls?: unknown[]; tool_call_id?: string; reasoning_details?: unknown };

class ChatCompletionsSession implements ChatSession {
  private messages: CCMessage[];
  constructor(private o: SessionOptions) {
    this.messages = [{ role: 'system', content: o.system }];
  }

  private async call(): Promise<Turn> {
    const timeoutMs = this.o.timeoutMs ?? config.LLM_TIMEOUT_MS;
    const tools = this.o.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.schema } }));
    const body = {
      model: this.o.model,
      messages: this.messages,
      max_tokens: this.o.maxTokens,
      ...(tools.length ? { tools, tool_choice: 'auto', provider: { require_parameters: true } } : {}),
      usage: { include: true },
    };
    let res: Response;
    try {
      res = await fetch(`${config.OPENROUTER_BASE_URL}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.o.key}`, 'HTTP-Referer': config.publicUrl, 'X-Title': 'The Pit' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const e = err as Error;
      if (e.name === 'TimeoutError' || e.name === 'AbortError') throw new LlmError('timeout', `model did not answer within ${Math.round(timeoutMs / 1000)}s`);
      throw new LlmError('network', e.message);
    }
    const text = await res.text();
    if (!res.ok) throw classify(res.status, errorText(text));
    let r: {
      error?: { message?: string; code?: number };
      choices?: { message?: { content?: string | null; tool_calls?: { id?: string; function: { name: string; arguments: string } }[]; reasoning_details?: unknown }; finish_reason?: string; error?: { message?: string; code?: number } }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number; cost?: number };
    };
    try {
      r = JSON.parse(text);
    } catch {
      throw new LlmError('server', 'model returned a non-JSON response');
    }
    // OpenRouter can report an upstream failure inside a 200 response.
    const upstream = r.error ?? r.choices?.[0]?.error;
    if (upstream) throw classify(upstream.code, upstream.message ?? 'upstream provider error');
    const choice = r.choices?.[0];
    const m = choice?.message;
    if (!m) throw new LlmError('server', 'model returned no message');
    const toolCalls = (m.tool_calls ?? []).map((c, i) => ({ ...c, id: c.id || `call_${this.messages.length}_${i}` }));
    const assistant: CCMessage = { role: 'assistant', content: m.content ?? null };
    if (toolCalls.length) assistant.tool_calls = toolCalls;
    // Reasoning models expect their reasoning back within a tool-calling turn.
    if (m.reasoning_details != null) assistant.reasoning_details = m.reasoning_details;
    this.messages.push(assistant);
    const calls = toolCalls.map((c) => ({ id: c.id, name: c.function?.name, ...parseArgs(c.function?.arguments) }));
    const stop = choice?.finish_reason === 'length' ? 'length' : choice?.finish_reason === 'content_filter' ? 'refusal' : calls.length ? 'tools' : 'end';
    return { text: (m.content ?? '').trim(), calls, stop, usage: { input: r.usage?.prompt_tokens ?? 0, output: r.usage?.completion_tokens ?? 0, cost: typeof r.usage?.cost === 'number' ? r.usage.cost : undefined } };
  }

  start(user: string) {
    this.messages.push({ role: 'user', content: user });
    return this.call();
  }

  submit(results: ToolOutput[], note?: string) {
    for (const r of results) this.messages.push({ role: 'tool', tool_call_id: r.id, content: r.isError ? `ERROR: ${r.output}` : r.output });
    if (note) this.messages.push({ role: 'user', content: note });
    return this.call();
  }

  say(text: string) {
    this.messages.push({ role: 'user', content: text });
    return this.call();
  }
}

// --- Anthropic Messages, directly (the fund with FUND_PROVIDER=anthropic) ----------------------

/** Claude models from the 4.6 generation on think adaptively. */
function adaptiveThinking(model: string) {
  return /^claude-(fable|mythos|opus-5|sonnet-5|haiku-5|opus-4-[6-9]|sonnet-4-[6-9])/.test(model);
}

class MessagesSession implements ChatSession {
  private client: Anthropic;
  private messages: Anthropic.MessageParam[] = [];
  private tools: Anthropic.Tool[];

  constructor(private o: SessionOptions) {
    this.client = new Anthropic({ apiKey: o.key, maxRetries: 1, timeout: o.timeoutMs ?? config.LLM_TIMEOUT_MS });
    this.tools = o.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.schema as Anthropic.Tool.InputSchema }));
  }

  private async call(): Promise<Turn> {
    let msg: Anthropic.Message;
    try {
      const stream = this.client.messages.stream({
        model: this.o.model,
        max_tokens: this.o.maxTokens,
        system: this.o.system,
        tools: this.tools,
        messages: this.messages,
        ...(adaptiveThinking(this.o.model) ? { thinking: { type: 'adaptive' as const } } : {}),
      });
      msg = await stream.finalMessage();
    } catch (err) {
      if (err instanceof Anthropic.APIError) throw classify(err.status, err.message);
      const e = err as Error;
      if (/timed? ?out/i.test(e.message)) throw new LlmError('timeout', e.message);
      throw new LlmError('network', e.message);
    }
    this.messages.push({ role: 'assistant', content: msg.content });
    const calls = msg.content.filter((b): b is Anthropic.ToolUseBlock => b.type === 'tool_use').map((b) => ({ id: b.id, name: b.name, input: b.input }));
    const text = msg.content
      .filter((b): b is Anthropic.TextBlock => b.type === 'text')
      .map((b) => b.text)
      .join('\n')
      .trim();
    const stop = msg.stop_reason === 'max_tokens' ? 'length' : msg.stop_reason === 'refusal' ? 'refusal' : calls.length ? 'tools' : 'end';
    return { text, calls, stop, usage: { input: msg.usage.input_tokens + (msg.usage.cache_read_input_tokens ?? 0) + (msg.usage.cache_creation_input_tokens ?? 0), output: msg.usage.output_tokens } };
  }

  start(user: string) {
    this.messages.push({ role: 'user', content: user });
    return this.call();
  }

  submit(results: ToolOutput[], note?: string) {
    const content: Anthropic.ContentBlockParam[] = results.map((r) => ({ type: 'tool_result', tool_use_id: r.id, content: r.output, is_error: r.isError || undefined }));
    if (note) content.push({ type: 'text', text: note });
    this.messages.push({ role: 'user', content });
    return this.call();
  }

  say(text: string) {
    this.messages.push({ role: 'user', content: text });
    return this.call();
  }
}

/** Estimated cost from list prices, for providers that don't report what they billed. */
export function costUsd(model: Pick<ModelInfo, 'inputPrice' | 'outputPrice'> | undefined, input: number, output: number) {
  if (!model) return 0;
  return (input * model.inputPrice + output * model.outputPrice) / 1e6;
}
