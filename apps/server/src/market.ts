import { config } from './config';
import { bus, logger, now } from './util';

const log = logger('market');

/** One perp market as Hyperliquid reports it. Every number is real exchange data; nothing is simulated. */
export interface MarketInfo {
  coin: string;
  assetId: number; // index in Hyperliquid's perp universe (used to sign live orders)
  szDecimals: number;
  maxLeverage: number;
  mid: number | null;
  mark: number | null;
  oracle: number | null;
  funding: number | null; // hourly rate (positive: longs pay shorts)
  openInterest: number | null; // base units
  prevDayPx: number | null;
  dayNtlVlm: number | null;
  premium: number | null;
  updatedAt: number; // last time any field for this coin was refreshed
}

export interface BookLevel {
  px: number;
  sz: number;
  n: number;
}
export interface Book {
  coin: string;
  time: number;
  bids: BookLevel[];
  asks: BookLevel[];
}
export interface Candle {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
  n: number;
}

export const INTERVALS = ['1m', '5m', '15m', '1h', '4h', '1d'] as const;
export type Interval = (typeof INTERVALS)[number];
const INTERVAL_MS: Record<Interval, number> = { '1m': 60_000, '5m': 300_000, '15m': 900_000, '1h': 3_600_000, '4h': 14_400_000, '1d': 86_400_000 };

/** A price older than this is not good enough to trade on. */
export const STALE_MS = 20_000;

/** Hyperliquid publishes no open-interest history, so the server samples it and keeps a day of it. */
export const OI_SAMPLE_MS = 120_000;
export const OI_KEEP_MS = 25 * 3600_000;
type OiSample = [t: number, oi: number];

/**
 * Hyperliquid allows 1200 REST weight per minute per IP. Cloud hosts (Render, Railway, Fly) send
 * many customers' traffic out of a few shared IPs, so this server keeps itself well under that and
 * streams everything it can over the WebSocket instead, which doesn't draw on the REST budget.
 */
export const REST_BUDGET_PER_MIN = 600;
const WS_PING_MS = 30_000;
/** No message for this long and the stream counts as down: REST polling takes over. */
const WS_FRESH_MS = 15_000;
const SERIES_MAX = 1000;

/** Hyperliquid refused or failed a request. The message is safe to show to users. */
export class UpstreamError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

interface Series {
  candles: Candle[];
  /** How many bars were asked for when seeding (a young market may return fewer). */
  depth: number;
  seededAt: number;
  /** The stream dropped since seeding, so bars may be missing: reseed on next read. */
  stale: boolean;
  pending?: Promise<Candle[]>;
}

/**
 * Hyperliquid market data, read-only and keyless.
 *
 * Streamed over wss://…/ws (no REST weight):
 * - allMids drives fills, stops and live equity;
 * - activeAssetCtx per coin carries mark, oracle, funding and open interest;
 * - candle per coin and interval keeps chart and agent candles current once seeded.
 * Over REST, within REST_BUDGET_PER_MIN and backing off on 429:
 * - metaAndAssetCtxs at boot and every 5 minutes (universe, leverage limits), and every 5 s
 *   with allMids every 1.5 s only while the stream is down;
 * - candleSnapshot once per coin and interval to seed a series;
 * - l2Book when an order executes, so market orders walk the real book.
 */
export class MarketData {
  readonly info = new Map<string, MarketInfo>();
  private bookCache = new Map<string, { at: number; book: Book; pending?: Promise<Book> }>();
  private series = new Map<string, Series>();
  private lastMidsAt = 0;
  private lastCtxAt = 0;
  private failures = 0;
  private stops: (() => void)[] = [];
  private stopped = false;
  private ws: WebSocket | null = null;
  private wsLastMsgAt = 0;
  private wsAttempts = 0;
  private restSpent: [t: number, weight: number][] = [];
  private cooldownUntil = 0;
  private cooldownMs = 0;
  private lastError: { at: number; message: string } | null = null;
  /** Open interest in contracts (not USD, so price moves don't read as positioning), oldest first. */
  private oiHistory = new Map<string, OiSample[]>();
  /** Coins the server was asked to list but Hyperliquid doesn't have (or has delisted). */
  readonly missing: string[] = [];

  constructor(private apiUrl = config.HL_API_URL) {}

  /** Weight Hyperliquid will charge for an info request (its published table). */
  static weight(body: { type: string }, items = 0): number {
    if (['l2Book', 'allMids', 'clearinghouseState', 'orderStatus', 'spotClearinghouseState', 'exchangeStatus'].includes(body.type)) return 2;
    if (body.type === 'candleSnapshot') return 20 + Math.ceil(items / 60);
    if (body.type === 'fundingHistory') return 20 + Math.ceil(items / 20);
    return 20;
  }

  private restWeightLastMin(t = now()): number {
    while (this.restSpent[0] && t - this.restSpent[0][0] > 60_000) this.restSpent.shift();
    return this.restSpent.reduce((s, [, w]) => s + w, 0);
  }

  private noteError(message: string) {
    this.lastError = { at: now(), message };
  }

  private async post<T>(body: { type: string; [k: string]: unknown }, timeoutMs = 8000, items = 0): Promise<T> {
    const t = now();
    if (t < this.cooldownUntil) throw new UpstreamError(`Hyperliquid is rate-limiting this server; retrying in ${Math.ceil((this.cooldownUntil - t) / 1000)}s.`, 429);
    const weight = MarketData.weight(body, items);
    if (this.restWeightLastMin(t) + weight > REST_BUDGET_PER_MIN) throw new UpstreamError('This server has used its Hyperliquid request budget for the minute; retrying shortly.', 429);
    this.restSpent.push([t, weight]);
    let res: Response;
    try {
      res = await fetch(`${this.apiUrl}/info`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
      const why = err instanceof Error && err.name === 'TimeoutError' ? 'timed out' : 'unreachable';
      this.noteError(`${body.type}: Hyperliquid ${why}`);
      throw new UpstreamError(`Hyperliquid is ${why} from this server right now.`);
    }
    if (res.status === 429) {
      this.cooldownMs = Math.min(60_000, Math.max(5_000, this.cooldownMs * 2));
      this.cooldownUntil = now() + this.cooldownMs;
      this.noteError(`${body.type}: HTTP 429 (rate limited), backing off ${this.cooldownMs / 1000}s`);
      throw new UpstreamError(`Hyperliquid is rate-limiting this server; retrying in ${this.cooldownMs / 1000}s.`, 429);
    }
    if (!res.ok) {
      const text = (await res.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 120);
      this.noteError(`${body.type}: HTTP ${res.status} ${text}`);
      throw new UpstreamError(`Hyperliquid answered HTTP ${res.status}.`, res.status);
    }
    this.cooldownMs = 0;
    return (await res.json()) as T;
  }

  /** Loads the universe and the first prices, then streams. Throws if Hyperliquid is unreachable at boot. */
  async start() {
    await this.refreshCtx();
    await this.refreshMids();
    const loop = (name: string, ms: number, fn: () => Promise<void>) => {
      let timer: NodeJS.Timeout;
      const run = async () => {
        try {
          await fn();
          this.failures = 0;
        } catch (err) {
          this.failures++;
          if (this.failures === 1 || this.failures % 20 === 0) log.warn(`${name} failed (${this.failures}x)`, err instanceof Error ? err.message : err);
        }
        if (!this.stopped) timer = setTimeout(run, ms);
      };
      timer = setTimeout(run, ms);
      this.stops.push(() => clearTimeout(timer));
    };
    // REST only fills in while the stream is down, plus a slow refresh of the universe and limits.
    loop('allMids', 1500, async () => {
      if (!this.streaming()) await this.refreshMids();
    });
    loop('assetCtxs', 5000, async () => {
      if (!this.streaming() || now() - this.lastCtxAt > 5 * 60_000) await this.refreshCtx();
    });
    this.connect();
  }

  stop() {
    this.stopped = true;
    for (const s of this.stops) s();
    this.ws?.close();
    this.ws = null;
  }

  /** True while the WebSocket is open and delivering. */
  streaming(t = now()): boolean {
    return !!this.ws && this.ws.readyState === WebSocket.OPEN && t - this.wsLastMsgAt < WS_FRESH_MS;
  }

  private connect() {
    if (this.stopped || typeof WebSocket === 'undefined') return;
    const url = this.apiUrl.replace(/^http/, 'ws').replace(/\/+$/, '') + '/ws';
    const ws = new WebSocket(url);
    this.ws = ws;
    let ping: NodeJS.Timeout | undefined;
    let watchdog: NodeJS.Timeout | undefined;
    ws.onopen = () => {
      this.wsAttempts = 0;
      this.wsLastMsgAt = now();
      this.subscribe({ type: 'allMids' });
      for (const coin of this.coins()) this.subscribe({ type: 'activeAssetCtx', coin });
      for (const key of this.series.keys()) {
        const [coin = '', interval = ''] = key.split(':');
        this.subscribe({ type: 'candle', coin, interval });
      }
      ping = setInterval(() => ws.readyState === WebSocket.OPEN && ws.send('{"method":"ping"}'), WS_PING_MS);
      watchdog = setInterval(() => now() - this.wsLastMsgAt > 2 * WS_PING_MS && ws.close(), WS_PING_MS);
      log.info(`streaming Hyperliquid over ${url}`);
    };
    ws.onmessage = (ev) => {
      try {
        this.onStream(JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)));
      } catch {
        // a malformed frame is skipped; the next one carries fresh state
      }
    };
    ws.onerror = () => this.noteError('WebSocket error');
    ws.onclose = () => {
      clearInterval(ping);
      clearInterval(watchdog);
      if (this.ws !== ws) return;
      this.ws = null;
      for (const s of this.series.values()) s.stale = true;
      if (this.stopped) return;
      const wait = Math.min(30_000, 1000 * 2 ** this.wsAttempts++);
      if (this.wsAttempts === 1 || this.wsAttempts % 10 === 0) log.warn(`Hyperliquid stream closed; reconnecting in ${wait / 1000}s (REST covers prices meanwhile)`);
      const timer = setTimeout(() => this.connect(), wait);
      this.stops.push(() => clearTimeout(timer));
    };
  }

  private subscribe(subscription: Record<string, string>) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ method: 'subscribe', subscription }));
  }

  /** Applies one stream message. Public so tests can feed it without a socket. */
  onStream(msg: { channel?: string; data?: unknown }, t = now()) {
    this.wsLastMsgAt = t;
    const str = (v: unknown) => (typeof v === 'string' && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
    if (msg.channel === 'allMids') {
      const mids = (msg.data as { mids?: Record<string, string> })?.mids ?? {};
      const changed: Record<string, number> = {};
      for (const [coin, m] of this.info) {
        const v = str(mids[coin]);
        if (v && v > 0) {
          m.mid = v;
          m.updatedAt = t;
          changed[coin] = v;
        }
      }
      this.lastMidsAt = t;
      if (Object.keys(changed).length) bus.publish({ type: 'tick', data: { ts: t, mids: changed } });
    } else if (msg.channel === 'activeAssetCtx') {
      const { coin, ctx } = (msg.data ?? {}) as { coin?: string; ctx?: Record<string, unknown> };
      const m = coin ? this.info.get(coin) : undefined;
      if (!m || !ctx) return;
      m.mark = str(ctx.markPx) ?? m.mark;
      m.oracle = str(ctx.oraclePx) ?? m.oracle;
      m.funding = str(ctx.funding) ?? m.funding;
      m.openInterest = str(ctx.openInterest) ?? m.openInterest;
      m.prevDayPx = str(ctx.prevDayPx) ?? m.prevDayPx;
      m.dayNtlVlm = str(ctx.dayNtlVlm) ?? m.dayNtlVlm;
      m.premium = str(ctx.premium) ?? m.premium;
      const mid = str(ctx.midPx);
      if (mid && mid > 0) m.mid = mid;
      m.updatedAt = t;
      if (m.openInterest && m.openInterest > 0) this.sampleOi(m.coin, t, m.openInterest);
    } else if (msg.channel === 'candle') {
      for (const k of (Array.isArray(msg.data) ? msg.data : [msg.data]) as { t: number; s: string; i: string; o: string; h: string; l: string; c: string; v: string; n: number }[]) {
        const s = k && this.series.get(`${k.s}:${k.i}`);
        if (!s) continue;
        const bar = { t: k.t, o: +k.o, h: +k.h, l: +k.l, c: +k.c, v: +k.v, n: k.n };
        if (![bar.t, bar.o, bar.h, bar.l, bar.c].every(Number.isFinite)) continue;
        const last = s.candles[s.candles.length - 1];
        if (!last || bar.t > last.t) {
          s.candles.push(bar);
          if (s.candles.length > SERIES_MAX) s.candles.shift();
        } else if (bar.t === last.t) s.candles[s.candles.length - 1] = bar;
      }
    }
  }

  async refreshCtx() {
    const [meta, ctxs] = await this.post<[{ universe: { name: string; szDecimals: number; maxLeverage: number; isDelisted?: boolean }[] }, Record<string, string | null | string[]>[]]>({ type: 'metaAndAssetCtxs' });
    const t = now();
    const seen = new Set<string>();
    meta.universe.forEach((u, i) => {
      if (!config.markets.includes(u.name) || u.isDelisted) return;
      seen.add(u.name);
      const c = ctxs[i] ?? {};
      const num = (k: string) => (typeof c[k] === 'string' && c[k] !== '' ? Number(c[k]) : null);
      const prev = this.info.get(u.name);
      this.info.set(u.name, {
        coin: u.name,
        assetId: i,
        szDecimals: u.szDecimals,
        maxLeverage: u.maxLeverage,
        mid: num('midPx') ?? prev?.mid ?? null,
        mark: num('markPx'),
        oracle: num('oraclePx'),
        funding: num('funding'),
        openInterest: num('openInterest'),
        prevDayPx: num('prevDayPx'),
        dayNtlVlm: num('dayNtlVlm'),
        premium: num('premium'),
        updatedAt: t,
      });
      const oi = num('openInterest');
      if (oi !== null && oi > 0) this.sampleOi(u.name, t, oi);
    });
    if (!this.lastCtxAt) {
      for (const m of config.markets) if (!seen.has(m)) this.missing.push(m);
      if (this.missing.length) log.warn(`not listed on Hyperliquid, skipped: ${this.missing.join(', ')}`);
      log.info(`tracking ${seen.size} Hyperliquid perps: ${[...seen].join(', ')}`);
    }
    this.lastCtxAt = t;
  }

  async refreshMids() {
    const mids = await this.post<Record<string, string>>({ type: 'allMids' }, 5000);
    const t = now();
    const changed: Record<string, number> = {};
    for (const [coin, m] of this.info) {
      const v = Number(mids[coin]);
      if (Number.isFinite(v) && v > 0) {
        m.mid = v;
        m.updatedAt = t;
        changed[coin] = v;
      }
    }
    this.lastMidsAt = t;
    bus.publish({ type: 'tick', data: { ts: t, mids: changed } });
  }

  sampleOi(coin: string, t: number, oi: number) {
    let h = this.oiHistory.get(coin);
    if (!h) this.oiHistory.set(coin, (h = []));
    const last = h[h.length - 1];
    if (last && t - last[0] < OI_SAMPLE_MS) return;
    h.push([t, oi]);
    while (h[0] && t - h[0][0] > OI_KEEP_MS) h.shift();
  }

  /**
   * Percent change in open interest (contracts) over the last `minutes`, or null while the server
   * hasn't been watching that long.
   */
  oiChangePct(coin: string, minutes: number, at = now()): number | null {
    const h = this.oiHistory.get(coin);
    const cur = this.info.get(coin)?.openInterest ?? h?.[h.length - 1]?.[1];
    let base = h?.[0];
    if (!h || !base || !cur) return null;
    const target = at - minutes * 60_000;
    if (base[0] > target + 2 * OI_SAMPLE_MS) return null;
    for (const s of h) {
      if (s[0] > target) break;
      base = s;
    }
    return base[1] > 0 ? (cur / base[1] - 1) * 100 : null;
  }

  /** The sampled history, to carry it across restarts. */
  oiSamples(): Record<string, OiSample[]> {
    return Object.fromEntries(this.oiHistory);
  }

  loadOiSamples(data: unknown, at = now()) {
    if (!data || typeof data !== 'object') return;
    for (const [coin, list] of Object.entries(data as Record<string, unknown>)) {
      if (!Array.isArray(list)) continue;
      const kept = list
        .filter((s): s is OiSample => Array.isArray(s) && s.length === 2 && Number.isFinite(s[0]) && Number.isFinite(s[1]) && s[1] > 0 && at - s[0] <= OI_KEEP_MS && s[0] <= at)
        .sort((a, b) => a[0] - b[0]);
      const live = this.oiHistory.get(coin) ?? [];
      const first = live[0]?.[0] ?? Infinity;
      const merged = [...kept.filter((s) => s[0] < first), ...live];
      if (merged.length) this.oiHistory.set(coin, merged);
    }
  }

  coins() {
    return [...this.info.keys()];
  }

  get(coin: string): MarketInfo | undefined {
    return this.info.get(coin);
  }

  /** Price used for valuation and triggers: the live mid, falling back to the mark. */
  price(coin: string): number | null {
    const m = this.info.get(coin);
    if (!m) return null;
    return m.mid ?? m.mark ?? null;
  }

  isFresh(coin: string): boolean {
    const m = this.info.get(coin);
    return !!m && now() - m.updatedAt < STALE_MS && (m.mid ?? m.mark ?? 0) > 0;
  }

  status() {
    const t = now();
    const age = t - this.lastMidsAt;
    return {
      ok: age < STALE_MS,
      lastUpdate: this.lastMidsAt,
      ageMs: age,
      source: 'hyperliquid',
      apiUrl: this.apiUrl,
      stream: this.streaming(t) ? 'websocket' : 'rest',
      restWeightLastMin: this.restWeightLastMin(t),
      restBudgetPerMin: REST_BUDGET_PER_MIN,
      backoffUntil: this.cooldownUntil > t ? this.cooldownUntil : null,
      lastError: this.lastError,
    };
  }

  snapshot() {
    return this.coins().map((c) => {
      const m = this.info.get(c)!;
      const px = m.mid ?? m.mark;
      return {
        coin: c,
        mid: m.mid,
        mark: m.mark,
        oracle: m.oracle,
        fundingHourly: m.funding,
        fundingAnnualPct: m.funding !== null ? m.funding * 24 * 365 * 100 : null,
        openInterest: m.openInterest,
        openInterestUsd: m.openInterest !== null && px ? m.openInterest * px : null,
        change24hPct: m.prevDayPx && px ? (px / m.prevDayPx - 1) * 100 : null,
        volume24hUsd: m.dayNtlVlm,
        maxLeverage: m.maxLeverage,
        szDecimals: m.szDecimals,
        fresh: this.isFresh(c),
        updatedAt: m.updatedAt,
      };
    });
  }

  /** The live L2 book (20 levels a side). Cached for 1 s and de-duplicated across callers. */
  async book(coin: string, maxAgeMs = 1000): Promise<Book> {
    if (!this.info.has(coin)) throw new Error(`unknown market ${coin}`);
    const c = this.bookCache.get(coin);
    if (c && now() - c.at < maxAgeMs) return c.book;
    if (c?.pending) return c.pending;
    const pending = (async () => {
      const r = await this.post<{ coin: string; time: number; levels: [{ px: string; sz: string; n: number }[], { px: string; sz: string; n: number }[]] }>({ type: 'l2Book', coin }, 5000);
      const conv = (l: { px: string; sz: string; n: number }) => ({ px: Number(l.px), sz: Number(l.sz), n: l.n });
      const book: Book = { coin, time: r.time, bids: (r.levels[0] ?? []).map(conv), asks: (r.levels[1] ?? []).map(conv) };
      this.bookCache.set(coin, { at: now(), book });
      return book;
    })();
    this.bookCache.set(coin, { at: c?.at ?? 0, book: c?.book ?? { coin, time: 0, bids: [], asks: [] }, pending });
    try {
      return await pending;
    } finally {
      const cur = this.bookCache.get(coin);
      if (cur?.pending === pending) delete cur.pending;
    }
  }

  /** The funding rate Hyperliquid actually settled at the top of `hourMs`, or null if not published yet. */
  async settledFunding(coin: string, hourMs: number): Promise<number | null> {
    const rows = await this.post<{ coin: string; fundingRate: string; time: number }[]>({ type: 'fundingHistory', coin, startTime: hourMs - 60_000, endTime: hourMs + 10 * 60_000 }, 8000, 1);
    const hit = rows.find((r) => r.time >= hourMs - 60_000 && r.time < hourMs + 10 * 60_000);
    return hit ? Number(hit.fundingRate) : null;
  }

  /**
   * Recent candles. The first read of a coin and interval seeds a series over REST and subscribes
   * to it on the stream, which keeps it current from then on. If Hyperliquid refuses a reseed, the
   * last good series is served rather than nothing.
   */
  async candles(coin: string, interval: Interval, limit = 300): Promise<Candle[]> {
    if (!this.info.has(coin)) throw new Error(`unknown market ${coin}`);
    const n = Math.min(Math.max(10, Math.floor(limit)), SERIES_MAX);
    const key = `${coin}:${interval}`;
    const s = this.series.get(key);
    const ttl = interval === '1m' ? 5_000 : interval === '5m' ? 15_000 : 30_000;
    const current = s && !s.stale && s.depth >= n && (this.streaming() || now() - s.seededAt < ttl);
    if (current) return s.candles.slice(-n);
    try {
      return (await this.seed(coin, interval, Math.max(n, 500))).slice(-n);
    } catch (err) {
      if (s?.candles.length) return s.candles.slice(-n);
      throw err;
    }
  }

  private seed(coin: string, interval: Interval, depth: number): Promise<Candle[]> {
    const key = `${coin}:${interval}`;
    const prev = this.series.get(key);
    if (prev?.pending) return prev.pending;
    // Subscribe first so no bar is missed between the snapshot and the stream picking up.
    if (!prev) this.subscribe({ type: 'candle', coin, interval });
    const pending = (async () => {
      const endTime = now();
      const startTime = endTime - INTERVAL_MS[interval] * (depth + 1);
      const raw = await this.post<{ t: number; o: string; h: string; l: string; c: string; v: string; n: number }[]>({ type: 'candleSnapshot', req: { coin, interval, startTime, endTime } }, 8000, depth);
      const candles = raw.map((k) => ({ t: k.t, o: +k.o, h: +k.h, l: +k.l, c: +k.c, v: +k.v, n: k.n })).slice(-SERIES_MAX);
      this.series.set(key, { candles, depth, seededAt: now(), stale: false });
      return candles;
    })();
    if (prev) prev.pending = pending;
    else this.series.set(key, { candles: [], depth: 0, seededAt: 0, stale: true, pending });
    return pending.finally(() => {
      const cur = this.series.get(key);
      if (cur?.pending === pending) delete cur.pending;
      if (cur && !cur.candles.length && !cur.seededAt) this.series.delete(key);
    });
  }
}

/** Average fill price for taking `size` (base units) from one side of the book. */
export function walkBook(levels: BookLevel[], size: number): { avgPx: number; filled: number; worstPx: number } | null {
  let remaining = size;
  let cost = 0;
  let worst = 0;
  for (const l of levels) {
    if (remaining <= 0) break;
    const take = Math.min(remaining, l.sz);
    cost += take * l.px;
    remaining -= take;
    worst = l.px;
  }
  const filled = size - remaining;
  if (filled <= 0) return null;
  return { avgPx: cost / filled, filled, worstPx: worst };
}

/** Rounds a size down to the coin's size precision. */
export function roundSize(size: number, szDecimals: number): number {
  const f = 10 ** szDecimals;
  return Math.floor(Math.abs(size) * f + 1e-9) / f;
}

/** Hyperliquid price rule for perps: at most 5 significant figures and at most (6 - szDecimals) decimals. */
export function roundPrice(px: number, szDecimals: number): number {
  if (!(px > 0)) return px;
  const sig = Number(px.toPrecision(5));
  const maxDecimals = Math.max(0, 6 - szDecimals);
  return Number(sig.toFixed(maxDecimals));
}
