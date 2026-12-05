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
 * Hyperliquid market data over the public info endpoint (no key, read-only).
 *
 * - allMids every ~1.5 s (weight 2) drives fills, stops and live equity.
 * - metaAndAssetCtxs every 5 s (weight 20) refreshes mark, oracle, funding and open interest.
 * - l2Book (weight 2) is fetched when an order executes, so market orders walk the real book.
 * - candleSnapshot is proxied with a short cache for charts and agent tools.
 * That is roughly 400 of Hyperliquid's 1200 weight per minute per IP, leaving room for charts.
 */
export class MarketData {
  readonly info = new Map<string, MarketInfo>();
  private bookCache = new Map<string, { at: number; book: Book; pending?: Promise<Book> }>();
  private candleCache = new Map<string, { at: number; candles: Candle[] }>();
  private lastMidsAt = 0;
  private lastCtxAt = 0;
  private failures = 0;
  private stops: (() => void)[] = [];
  /** Open interest in contracts (not USD, so price moves don't read as positioning), oldest first. */
  private oiHistory = new Map<string, OiSample[]>();
  /** Coins the server was asked to list but Hyperliquid doesn't have (or has delisted). */
  readonly missing: string[] = [];

  constructor(private apiUrl = config.HL_API_URL) {}

  private async post<T>(body: unknown, timeoutMs = 8000): Promise<T> {
    const res = await fetch(`${this.apiUrl}/info`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`hyperliquid ${res.status} ${(await res.text().catch(() => '')).slice(0, 120)}`);
    return (await res.json()) as T;
  }

  /** Loads the universe and the first prices. Throws if Hyperliquid is unreachable at boot. */
  async start() {
    await this.refreshCtx();
    await this.refreshMids();
    const loop = (name: string, ms: number, fn: () => Promise<void>) => {
      let stopped = false;
      let timer: NodeJS.Timeout;
      const run = async () => {
        try {
          await fn();
          this.failures = 0;
        } catch (err) {
          this.failures++;
          if (this.failures === 1 || this.failures % 20 === 0) log.warn(`${name} failed (${this.failures}x)`, err instanceof Error ? err.message : err);
        }
        if (!stopped) timer = setTimeout(run, ms);
      };
      timer = setTimeout(run, ms);
      this.stops.push(() => {
        stopped = true;
        clearTimeout(timer);
      });
    };
    loop('allMids', 1500, () => this.refreshMids());
    loop('assetCtxs', 5000, () => this.refreshCtx());
  }

  stop() {
    for (const s of this.stops) s();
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
    const age = now() - this.lastMidsAt;
    return { ok: age < STALE_MS, lastUpdate: this.lastMidsAt, ageMs: age, source: 'hyperliquid', apiUrl: this.apiUrl };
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
    const rows = await this.post<{ coin: string; fundingRate: string; time: number }[]>({ type: 'fundingHistory', coin, startTime: hourMs - 60_000, endTime: hourMs + 10 * 60_000 }, 8000);
    const hit = rows.find((r) => r.time >= hourMs - 60_000 && r.time < hourMs + 10 * 60_000);
    return hit ? Number(hit.fundingRate) : null;
  }

  async candles(coin: string, interval: Interval, limit = 300): Promise<Candle[]> {
    if (!this.info.has(coin)) throw new Error(`unknown market ${coin}`);
    const n = Math.min(Math.max(10, Math.floor(limit)), 1000);
    const key = `${coin}:${interval}:${n}`;
    const ttl = interval === '1m' ? 5_000 : interval === '5m' ? 15_000 : 30_000;
    const c = this.candleCache.get(key);
    if (c && now() - c.at < ttl) return c.candles;
    const endTime = now();
    const startTime = endTime - INTERVAL_MS[interval] * (n + 1);
    const raw = await this.post<{ t: number; o: string; h: string; l: string; c: string; v: string; n: number }[]>({ type: 'candleSnapshot', req: { coin, interval, startTime, endTime } }, 8000);
    const candles = raw.map((k) => ({ t: k.t, o: +k.o, h: +k.h, l: +k.l, c: +k.c, v: +k.v, n: k.n })).slice(-n);
    this.candleCache.set(key, { at: now(), candles });
    if (this.candleCache.size > 200) this.candleCache.delete(this.candleCache.keys().next().value!);
    return candles;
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
