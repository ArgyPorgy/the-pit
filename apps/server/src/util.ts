import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';

// ---------------------------------------------------------------------------------------------
// IDs: time-sortable, URL-safe, prefixed by entity type.
// ---------------------------------------------------------------------------------------------
const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';
export function newId(prefix: string): string {
  let t = Date.now();
  let time = '';
  for (let i = 0; i < 9; i++) {
    time = ALPHABET[t % 32] + time;
    t = Math.floor(t / 32);
  }
  const rnd = randomBytes(8);
  let r = '';
  for (const b of rnd) r += ALPHABET[b % 32];
  return `${prefix}_${time}${r}`;
}

export const now = () => Date.now();
export const utcDayKey = (ts: number) => new Date(ts).toISOString().slice(0, 10);

// ---------------------------------------------------------------------------------------------
// Errors surfaced to API clients. `code` is stable and machine-readable.
// ---------------------------------------------------------------------------------------------
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}
export const badRequest = (code: string, msg: string, details?: unknown) => new HttpError(400, code, msg, details);
export const notFound = (what: string) => new HttpError(404, 'not_found', `${what} not found`);
export const conflict = (code: string, msg: string) => new HttpError(409, code, msg);

// ---------------------------------------------------------------------------------------------
// Logger: compact human-readable lines. Secrets must never be passed in `data`.
// ---------------------------------------------------------------------------------------------
const LEVELS = { trace: 10, debug: 20, info: 30, warn: 40, error: 50, fatal: 60 } as const;
type Level = keyof typeof LEVELS;
let minLevel: number = LEVELS.info;
export function setLogLevel(l: Level) {
  minLevel = LEVELS[l];
}
function emit(level: Level, mod: string, msg: string, data?: unknown) {
  if (LEVELS[level] < minLevel) return;
  const ts = new Date().toISOString().slice(11, 23);
  const tag = level === 'info' ? '' : ` ${level.toUpperCase()}`;
  const extra = data === undefined ? '' : ' ' + (data instanceof Error ? data.message : JSON.stringify(data));
  const line = `${ts}${tag} [${mod}] ${msg}${extra}`;
  (LEVELS[level] >= LEVELS.warn ? console.error : console.log)(line);
}
export function logger(mod: string) {
  return {
    debug: (m: string, d?: unknown) => emit('debug', mod, m, d),
    info: (m: string, d?: unknown) => emit('info', mod, m, d),
    warn: (m: string, d?: unknown) => emit('warn', mod, m, d),
    error: (m: string, d?: unknown) => emit('error', mod, m, d),
  };
}

// ---------------------------------------------------------------------------------------------
// Token-bucket rate limiter keyed by caller.
// ---------------------------------------------------------------------------------------------
export class RateLimiter {
  private buckets = new Map<string, { tokens: number; at: number }>();
  constructor(
    private capacity: number,
    private refillPerSec: number,
  ) {
    setInterval(() => this.sweep(), 60_000).unref();
  }
  /** Returns 0 when allowed, else the seconds to wait. */
  take(key: string, cost = 1): number {
    const t = Date.now();
    const b = this.buckets.get(key) ?? { tokens: this.capacity, at: t };
    b.tokens = Math.min(this.capacity, b.tokens + ((t - b.at) / 1000) * this.refillPerSec);
    b.at = t;
    if (b.tokens >= cost) {
      b.tokens -= cost;
      this.buckets.set(key, b);
      return 0;
    }
    this.buckets.set(key, b);
    return Math.ceil((cost - b.tokens) / this.refillPerSec);
  }
  private sweep() {
    const cutoff = Date.now() - 3600_000;
    for (const [k, b] of this.buckets) if (b.at < cutoff) this.buckets.delete(k);
  }
}

// ---------------------------------------------------------------------------------------------
// SSRF-guarded fetch for URLs supplied by agents (tip sources, seller endpoints).
// Blocks private, loopback, link-local and metadata ranges unless explicitly allowed (dev),
// re-checks every redirect hop, caps time and body size. Residual risk: DNS rebinding between
// the check and the connect; acceptable here because responses are size-capped and never
// forwarded with credentials.
// ---------------------------------------------------------------------------------------------
function isPrivateAddress(ip: string): boolean {
  if (isIP(ip) === 4) {
    const [a, b] = ip.split('.').map(Number) as [number, number];
    return (
      a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224
    );
  }
  const v = ip.toLowerCase();
  if (v.startsWith('::ffff:')) return isPrivateAddress(v.slice(7));
  return v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80') || v.startsWith('ff');
}

export interface SafeFetchOptions {
  allowPrivate: boolean;
  timeoutMs?: number;
  maxBytes?: number;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}

/** Throws unless the URL is http(s), carries no credentials and (unless allowed) resolves only to public addresses. */
export async function assertPublicUrl(url: string, allowPrivate: boolean) {
  const u = new URL(url);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('only http(s) URLs are allowed');
  if (u.username || u.password) throw new Error('credentials in URL are not allowed');
  if (allowPrivate) return;
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const addrs = isIP(host) ? [{ address: host }] : await lookup(host, { all: true });
  if (!addrs.length || addrs.some((a) => isPrivateAddress(a.address))) throw new Error('URL resolves to a private address');
}

/** Read at most maxBytes of a response body as UTF-8. */
export async function readCapped(res: Response, maxBytes: number): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > maxBytes) {
      await reader.cancel();
      break;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function safeFetch(url: string, opts: SafeFetchOptions): Promise<{ status: number; headers: Headers; body: string }> {
  let current = url;
  for (let hop = 0; hop < 4; hop++) {
    const u = new URL(current);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('only http(s) URLs are allowed');
    if (u.username || u.password) throw new Error('credentials in URL are not allowed');
    if (!opts.allowPrivate) {
      const host = u.hostname.replace(/^\[|\]$/g, '');
      const addrs = isIP(host) ? [{ address: host }] : await lookup(host, { all: true });
      if (!addrs.length || addrs.some((a) => isPrivateAddress(a.address))) throw new Error('URL resolves to a private address');
    }
    const res = await fetch(current, {
      method: opts.method ?? 'GET',
      headers: { 'user-agent': 'the-pit/1.0 (+source-check)', ...opts.headers },
      body: opts.body,
      redirect: 'manual',
      signal: AbortSignal.timeout(opts.timeoutMs ?? 4000),
    });
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      current = new URL(res.headers.get('location')!, current).toString();
      continue;
    }
    const max = opts.maxBytes ?? 256 * 1024;
    const reader = res.body?.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (reader) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > max) {
          await reader.cancel();
          break;
        }
        chunks.push(value);
      }
    }
    return { status: res.status, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') };
  }
  throw new Error('too many redirects');
}

// ---------------------------------------------------------------------------------------------
// Process-wide event bus feeding the live stream.
// ---------------------------------------------------------------------------------------------
export type BusEvent =
  | { type: 'tick'; data: { ts: number; mids: Record<string, number> } }
  | { type: 'fill'; data: unknown }
  | { type: 'order'; data: unknown }
  | { type: 'run'; data: unknown }
  | { type: 'agent'; data: unknown }
  | { type: 'chat'; data: unknown }
  | { type: 'hcs'; data: unknown }
  | { type: 'fund'; data: unknown };

class Bus extends EventEmitter {
  publish(e: BusEvent) {
    this.emit('event', e);
  }
}
export const bus = new Bus();
bus.setMaxListeners(1000);

/** Runs `fn` every `ms`, never overlapping itself, isolating failures. */
export function every(name: string, ms: number, fn: () => Promise<void> | void, opts: { jitterMs?: number; immediate?: boolean } = {}) {
  const log = logger('loop');
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const schedule = (delay: number) => {
    if (stopped) return;
    timer = setTimeout(run, Math.max(0, delay + (opts.jitterMs ? Math.round((Math.random() * 2 - 1) * opts.jitterMs) : 0)));
  };
  const run = async () => {
    const started = Date.now();
    try {
      await fn();
    } catch (err) {
      log.error(`${name} failed`, err instanceof Error ? err.stack?.split('\n').slice(0, 3).join(' | ') : err);
    }
    schedule(Math.max(0, ms - (Date.now() - started)));
  };
  schedule(opts.immediate ? 0 : ms);
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
