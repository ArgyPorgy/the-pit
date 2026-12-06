import type { Db } from './db';
import type { Hcs } from './hcs';
import { type MarketData, roundPrice, roundSize, walkBook } from './market';
import { config } from './config';
import { type BusEvent, bus, every, logger, newId, now, utcDayKey } from './util';

const log = logger('paper');

/** Hyperliquid's minimum order value. */
export const MIN_NOTIONAL_USD = 10;
const MAX_OPEN_ORDERS = 20;
const STOP_SLIPPAGE = 0.05;
const BOOK_MAX_AGE_MS = 10_000;

export type Side = 'buy' | 'sell';
export type FillKind = 'open' | 'add' | 'reduce' | 'close' | 'flip' | 'stop' | 'take_profit' | 'liquidation';

export interface OrderInput {
  coin: string;
  side: Side;
  type: 'market' | 'limit';
  /** Base units (e.g. BTC). Give this or notionalUsd. */
  size?: number;
  /** USD notional, converted to size at the live price. */
  notionalUsd?: number;
  limitPx?: number;
  leverage?: number;
  reduceOnly?: boolean;
  slPx?: number | null;
  tpPx?: number | null;
  /** Market orders: worst acceptable price as a % away from mid (default 1). */
  maxSlippagePct?: number;
  note?: string;
  runId?: string | null;
}

export interface AccountRow {
  agent_id: string;
  start_equity: number;
  cash: number;
  realized_pnl: number;
  fees_paid: number;
  funding_paid: number;
  peak_equity: number;
  max_drawdown: number;
  trades: number;
  wins: number;
  liquidations: number;
  day_key: string;
  day_start_equity: number;
  updated_at: number;
}
export interface PositionRow {
  agent_id: string;
  coin: string;
  size: number;
  entry_px: number;
  leverage: number;
  sl_px: number | null;
  tp_px: number | null;
  opened_at: number;
  updated_at: number;
}
export interface OrderRow {
  id: string;
  agent_id: string;
  run_id: string | null;
  coin: string;
  side: Side;
  type: 'market' | 'limit';
  size: number;
  limit_px: number | null;
  leverage: number;
  reduce_only: number;
  sl_px: number | null;
  tp_px: number | null;
  status: 'open' | 'filled' | 'cancelled' | 'rejected';
  note: string | null;
  reason: string | null;
  created_at: number;
  closed_at: number | null;
}
export interface FillRow {
  id: string;
  agent_id: string;
  order_id: string | null;
  coin: string;
  side: Side;
  size: number;
  px: number;
  fee: number;
  liquidity: 'taker' | 'maker';
  kind: FillKind;
  realized_pnl: number;
  venue: 'paper' | 'hyperliquid';
  venue_ref: string | null;
  ts: number;
}

export type OrderResult =
  | { ok: true; orderId: string; status: 'filled' | 'open' | 'partially_filled'; fills: FillView[]; message: string }
  | { ok: false; orderId: string | null; code: string; message: string };

export type FillView = ReturnType<PaperEngine['fillView']>;

class Reject extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** How a fill changes a position. Pure; exported for tests. */
export function applyToPosition(pos: { size: number; entry: number } | null, q: number, px: number, szDecimals: number) {
  const s = pos?.size ?? 0;
  const e = pos?.entry ?? 0;
  const round = (v: number) => Math.round(v * 10 ** szDecimals) / 10 ** szDecimals;
  if (s === 0) return { size: round(q), entry: px, realized: 0, closedQty: 0, kind: 'open' as const };
  if (Math.sign(s) === Math.sign(q)) {
    const ns = round(s + q);
    return { size: ns, entry: (s * e + q * px) / (s + q), realized: 0, closedQty: 0, kind: 'add' as const };
  }
  const closed = Math.min(Math.abs(q), Math.abs(s));
  const realized = closed * (px - e) * Math.sign(s);
  const ns = round(s + q);
  if (ns === 0) return { size: 0, entry: 0, realized, closedQty: closed, kind: 'close' as const };
  if (Math.sign(ns) === Math.sign(s)) return { size: ns, entry: e, realized, closedQty: closed, kind: 'reduce' as const };
  return { size: ns, entry: px, realized, closedQty: closed, kind: 'flip' as const };
}

/**
 * Cross-margin liquidation price for one position, holding every other position's price fixed.
 * Liquidation happens when equity falls below maintenance margin (notional / (2 x max leverage)).
 */
export function liquidationPrice(size: number, px: number, equity: number, maintenanceTotal: number, mmr: number): number | null {
  if (!size) return null;
  const otherMaint = maintenanceTotal - Math.abs(size) * px * mmr;
  const denom = size - Math.abs(size) * mmr;
  const p = (otherMaint - (equity - size * px)) / denom;
  return Number.isFinite(p) && p > 0 ? p : null;
}

/**
 * Paper perpetual futures at live Hyperliquid prices. Each agent has its own cross-margin account
 * (default $100,000) that exists only in these books: no orders reach any exchange.
 *
 * What is real: the prices, the order book a market order walks, Hyperliquid's fee schedule
 * (0.045% taker, 0.015% maker), its size and price precision, its minimum order value, the funding
 * rate it actually settled each hour, and its per-asset leverage limits and maintenance margins.
 *
 * Approximations, stated plainly:
 *   - a resting limit order fills at its limit price once the mid trades through it;
 *   - stops and take-profits trigger on the mid and fill against the live book;
 *   - market orders take liquidity from the top 20 levels without moving the real book.
 */
export class PaperEngine {
  private locks = new Map<string, Promise<void>>();
  private inFlight = new Set<string>();
  /** Accounts whose equity history is recorded elsewhere (the fund when it trades live). */
  readonly external = new Set<string>();
  private stops: (() => void)[] = [];

  constructor(
    private db: Db,
    private market: MarketData,
    private hcs: Hcs,
  ) {}

  start() {
    const onEvent = (e: BusEvent) => {
      if (e.type === 'tick') this.onTick();
    };
    bus.on('event', onEvent);
    this.stops.push(() => bus.off('event', onEvent));
    this.stops.push(every('equity', 60_000, () => this.snapshotAll()));
    this.stops.push(every('funding', 20_000, () => this.settleFunding(), { immediate: true }));
  }

  stop() {
    for (const s of this.stops) s();
  }

  // ------------------------------------------------------------------------------------------
  // Accounts
  // ------------------------------------------------------------------------------------------

  openAccount(agentId: string, startEquity: number) {
    const t = now();
    this.db.run(
      `INSERT INTO accounts(agent_id, start_equity, cash, peak_equity, day_key, day_start_equity, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      agentId, startEquity, startEquity, startEquity, utcDayKey(t), startEquity, t,
    );
    this.db.run('INSERT OR REPLACE INTO equity_points(agent_id, ts, equity) VALUES (?, ?, ?)', agentId, Math.floor(t / 60_000) * 60_000, startEquity);
  }

  private accountRow(agentId: string) {
    return this.db.get<AccountRow>('SELECT * FROM accounts WHERE agent_id = ?', agentId);
  }
  private positionRows(agentId: string) {
    return this.db.all<PositionRow>('SELECT * FROM positions WHERE agent_id = ? ORDER BY opened_at', agentId);
  }
  private openOrderRows(agentId: string) {
    return this.db.all<OrderRow>("SELECT * FROM orders WHERE agent_id = ? AND status = 'open' ORDER BY created_at", agentId);
  }

  private mmr(coin: string) {
    const m = this.market.get(coin);
    return 1 / (2 * (m?.maxLeverage ?? 20));
  }

  /** Price for valuation: live mid, else mark, else the entry (only when Hyperliquid is unreachable). */
  private px(coin: string, fallback: number) {
    return this.market.price(coin) ?? fallback;
  }

  /** Margin an order would lock if it rested: zero when it can only reduce a position. */
  private orderMargin(o: Pick<OrderRow, 'coin' | 'side' | 'size' | 'limit_px' | 'leverage' | 'reduce_only'>, positions: PositionRow[]) {
    if (o.reduce_only) return 0;
    const pos = positions.find((p) => p.coin === o.coin);
    const q = o.side === 'buy' ? o.size : -o.size;
    let increase = Math.abs(q);
    if (pos && Math.sign(pos.size) !== Math.sign(q)) increase = Math.max(0, Math.abs(q) - Math.abs(pos.size));
    const px = o.limit_px ?? this.px(o.coin, 0);
    return (increase * px) / Math.max(1, o.leverage);
  }

  /** Equity and margin from rows, at current prices. */
  private measure(cash: number, positions: Pick<PositionRow, 'coin' | 'size' | 'entry_px' | 'leverage'>[], orders: OrderRow[], allPositions: PositionRow[], priceOf: (coin: string, fallback: number) => number = (c, f) => this.px(c, f)) {
    let unrealized = 0;
    let initial = 0;
    let maintenance = 0;
    let gross = 0;
    for (const p of positions) {
      const px = priceOf(p.coin, p.entry_px);
      unrealized += p.size * (px - p.entry_px);
      const notional = Math.abs(p.size) * px;
      gross += notional;
      initial += notional / Math.max(1, p.leverage);
      maintenance += notional * this.mmr(p.coin);
    }
    const orderMargin = orders.reduce((a, o) => a + this.orderMargin(o, allPositions), 0);
    const equity = cash + unrealized;
    return { unrealized, initial, maintenance, gross, orderMargin, equity, available: equity - initial - orderMargin };
  }

  // ------------------------------------------------------------------------------------------
  // Orders
  // ------------------------------------------------------------------------------------------

  private async withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const tail = prev.then(() => gate);
    this.locks.set(key, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(key) === tail) this.locks.delete(key);
    }
  }

  private agent(agentId: string) {
    return this.db.get<{ id: string; slug: string; kind: string; markets: string; max_leverage: number; status: string; challenge: string }>(
      'SELECT id, slug, kind, markets, max_leverage, status, challenge FROM agents WHERE id = ?',
      agentId,
    );
  }

  async placeOrder(agentId: string, o: OrderInput): Promise<OrderResult> {
    return this.withLock(agentId, async () => {
      try {
        return await this.place(agentId, o);
      } catch (err) {
        if (err instanceof Reject) {
          const id = this.recordRejection(agentId, o, err);
          return { ok: false, orderId: id, code: err.code, message: err.message };
        }
        throw err;
      }
    });
  }

  private recordRejection(agentId: string, o: OrderInput, err: Reject): string | null {
    const coin = String(o.coin ?? '').toUpperCase().slice(0, 12);
    if (!coin || !(o.side === 'buy' || o.side === 'sell')) return null;
    const id = newId('ord');
    this.db.run(
      `INSERT INTO orders(id, agent_id, run_id, coin, side, type, size, limit_px, leverage, reduce_only, status, note, reason, created_at, closed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'rejected', ?, ?, ?, ?)`,
      id, agentId, o.runId ?? null, coin, o.side, o.type === 'limit' ? 'limit' : 'market', Number(o.size) || 0, o.limitPx ?? null, Math.round(o.leverage ?? 1), o.reduceOnly ? 1 : 0, o.note?.slice(0, 280) ?? null, `${err.code}: ${err.message}`.slice(0, 300), now(), now(),
    );
    return id;
  }

  private async place(agentId: string, o: OrderInput): Promise<OrderResult> {
    const agent = this.agent(agentId);
    if (!agent || agent.status === 'deleted') throw new Reject('no_agent', 'agent not found');
    if (config.KILL_SWITCH && !o.reduceOnly) throw new Reject('halted', 'Trading is halted by the operator. Only reduce-only orders are accepted.');
    if (agent.kind === 'user' && agent.challenge !== 'active' && !o.reduceOnly) throw new Reject('challenge_over', `This agent's challenge is over (${agent.challenge}). It can't open new positions.`);
    const coin = String(o.coin ?? '').toUpperCase();
    const m = this.market.get(coin);
    if (!m) throw new Reject('unknown_market', `${coin || '(none)'} is not a market here. Markets: ${this.market.coins().join(', ')}`);
    const allowed = JSON.parse(agent.markets) as string[];
    if (!allowed.includes(coin)) throw new Reject('market_not_allowed', `This agent trades only ${allowed.join(', ')}.`);
    if (o.side !== 'buy' && o.side !== 'sell') throw new Reject('bad_side', 'side must be buy or sell');
    if (o.type !== 'market' && o.type !== 'limit') throw new Reject('bad_type', 'type must be market or limit');
    if (!this.market.isFresh(coin)) throw new Reject('stale_price', `Live ${coin} prices from Hyperliquid are unavailable right now; not trading on old data.`);
    const mid = this.market.price(coin)!;

    const pos = this.db.get<PositionRow>('SELECT * FROM positions WHERE agent_id = ? AND coin = ?', agentId, coin);
    if (o.size !== undefined && o.notionalUsd !== undefined) throw new Reject('bad_size', 'give size or notionalUsd, not both');
    let size: number;
    if (o.size !== undefined) size = roundSize(Number(o.size), m.szDecimals);
    else if (o.notionalUsd !== undefined) size = roundSize(Number(o.notionalUsd) / mid, m.szDecimals);
    else if (o.reduceOnly && pos) size = Math.abs(pos.size);
    else throw new Reject('bad_size', 'give size (in coins) or notionalUsd');
    if (!(size > 0)) throw new Reject('size_too_small', `Size rounds to zero. ${coin} trades in steps of ${10 ** -m.szDecimals}.`);
    const q = o.side === 'buy' ? size : -size;

    if (o.reduceOnly) {
      if (!pos || Math.sign(pos.size) === Math.sign(q)) throw new Reject('nothing_to_reduce', `No ${o.side === 'buy' ? 'short' : 'long'} ${coin} position to reduce.`);
      size = Math.min(size, Math.abs(pos.size));
    }
    const notional = size * mid;
    const closesWhole = !!pos && Math.sign(pos.size) !== Math.sign(q) && size >= Math.abs(pos.size);
    if (notional < MIN_NOTIONAL_USD && !closesWhole) throw new Reject('below_min_notional', `Order value $${notional.toFixed(2)} is under Hyperliquid's $${MIN_NOTIONAL_USD} minimum.`);

    const maxLev = Math.min(agent.max_leverage, m.maxLeverage);
    const leverage = Math.round(o.leverage ?? pos?.leverage ?? Math.min(3, maxLev));
    if (!(leverage >= 1)) throw new Reject('bad_leverage', 'leverage must be at least 1');
    if (leverage > maxLev) throw new Reject('leverage_too_high', `Max leverage for ${coin} here is ${maxLev}x.`);

    // Protection applies to the position this order leaves behind.
    const resultingLong = pos && Math.sign(pos.size) !== Math.sign(q) && size < Math.abs(pos.size) ? pos.size > 0 : q > 0;
    const sl = o.reduceOnly || o.slPx == null ? null : roundPrice(Number(o.slPx), m.szDecimals);
    const tp = o.reduceOnly || o.tpPx == null ? null : roundPrice(Number(o.tpPx), m.szDecimals);
    const refPx = o.type === 'limit' && o.limitPx ? o.limitPx : mid;
    if (sl !== null && (!(sl > 0) || (resultingLong ? sl >= refPx : sl <= refPx))) throw new Reject('bad_stop', `Stop-loss ${sl} must be ${resultingLong ? 'below' : 'above'} the entry (${refPx}).`);
    if (tp !== null && (!(tp > 0) || (resultingLong ? tp <= refPx : tp >= refPx))) throw new Reject('bad_take_profit', `Take-profit ${tp} must be ${resultingLong ? 'above' : 'below'} the entry (${refPx}).`);

    if (o.type === 'market') {
      const slip = Math.min(10, Math.max(0.05, Number(o.maxSlippagePct ?? 1))) / 100;
      const worst = o.side === 'buy' ? mid * (1 + slip) : mid * (1 - slip);
      return this.take(agent, { coin, side: o.side, size, worst, leverage, sl, tp, reduceOnly: !!o.reduceOnly, note: o.note, runId: o.runId ?? null, type: 'market', rest: false });
    }

    const limitPx = roundPrice(Number(o.limitPx), m.szDecimals);
    if (!(limitPx > 0)) throw new Reject('bad_price', 'limit orders need limitPx');
    if (Math.abs(limitPx / mid - 1) > 0.5) throw new Reject('price_too_far', `Limit ${limitPx} is more than 50% from the ${coin} mid (${mid}).`);
    if (this.openOrderRows(agentId).length >= MAX_OPEN_ORDERS) throw new Reject('too_many_orders', `At most ${MAX_OPEN_ORDERS} open orders per agent.`);
    const marketable = o.side === 'buy' ? limitPx >= mid : limitPx <= mid;
    if (marketable) return this.take(agent, { coin, side: o.side, size, worst: limitPx, leverage, sl, tp, reduceOnly: !!o.reduceOnly, note: o.note, runId: o.runId ?? null, type: 'limit', rest: true, limitPx });
    return this.rest(agent, { coin, side: o.side, size, limitPx, leverage, sl, tp, reduceOnly: !!o.reduceOnly, note: o.note, runId: o.runId ?? null });
  }

  /** Takes liquidity from the live book up to `worst`, then (limit orders) rests what is left. */
  private async take(
    agent: { id: string; slug: string },
    a: { coin: string; side: Side; size: number; worst: number; leverage: number; sl: number | null; tp: number | null; reduceOnly: boolean; note?: string; runId: string | null; type: 'market' | 'limit'; rest: boolean; limitPx?: number },
  ): Promise<OrderResult> {
    const m = this.market.get(a.coin)!;
    let book;
    try {
      book = await this.market.book(a.coin, 1000);
    } catch {
      throw new Reject('book_unavailable', `Could not load the live ${a.coin} order book from Hyperliquid. Try again.`);
    }
    if (now() - book.time > BOOK_MAX_AGE_MS) throw new Reject('book_stale', `The ${a.coin} order book from Hyperliquid is stale.`);
    const levels = a.side === 'buy' ? book.asks.filter((l) => l.px <= a.worst) : book.bids.filter((l) => l.px >= a.worst);
    const w = walkBook(levels, a.size);
    const filled = w ? roundSize(w.filled, m.szDecimals) : 0;
    if (!w || filled <= 0) {
      if (a.rest && a.limitPx) return this.rest(agent, { ...a, limitPx: a.limitPx });
      throw new Reject('no_liquidity', `No ${a.side === 'buy' ? 'asks' : 'bids'} within your price limit (${roundPrice(a.worst, m.szDecimals)}).`);
    }
    const avgPx = w.avgPx;
    const orderId = newId('ord');
    const remaining = roundSize(a.size - filled, m.szDecimals);
    const fill = this.db.tx(() => {
      // Re-check against the state at the moment of the fill: resting orders or a stop may have filled meanwhile.
      let q = a.side === 'buy' ? filled : -filled;
      if (a.reduceOnly) {
        const pos = this.db.get<PositionRow>('SELECT * FROM positions WHERE agent_id = ? AND coin = ?', agent.id, a.coin);
        if (!pos || Math.sign(pos.size) === Math.sign(q)) throw new Reject('nothing_to_reduce', 'The position was already closed.');
        q = Math.sign(q) * Math.min(Math.abs(q), Math.abs(pos.size));
      }
      const rests = a.rest && remaining > 0 && !!a.limitPx;
      this.db.run(
        `INSERT INTO orders(id, agent_id, run_id, coin, side, type, size, limit_px, leverage, reduce_only, sl_px, tp_px, status, note, reason, created_at, closed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        orderId, agent.id, a.runId, a.coin, a.side, a.type, rests ? remaining : a.size, a.limitPx ?? null, a.leverage, a.reduceOnly ? 1 : 0, a.sl, a.tp,
        rests ? 'open' : 'filled', a.note?.slice(0, 280) ?? null,
        remaining > 0 ? (rests ? `${filled} filled on entry, ${remaining} resting` : `partially filled: ${filled} of ${a.size} within the price limit`) : null,
        now(), rests ? null : now(),
      );
      return this.applyFill({ agentId: agent.id, slug: agent.slug, orderId, coin: a.coin, q, px: avgPx, liquidity: 'taker', leverage: a.leverage, sl: a.sl, tp: a.tp, setProtection: a.sl !== null || a.tp !== null, checkMargin: !a.reduceOnly, excludeOrder: orderId });
    });
    bus.publish({ type: 'fill', data: fill });
    const status = remaining > 0 ? (a.rest ? 'partially_filled' : 'filled') : 'filled';
    const msg =
      remaining > 0 && !a.rest
        ? `Filled ${filled} of ${a.size} ${a.coin} at avg ${fmtPx(avgPx)}; the rest was beyond your price limit.`
        : remaining > 0
          ? `Filled ${filled} ${a.coin} at avg ${fmtPx(avgPx)}; ${remaining} resting at ${a.limitPx}.`
          : `Filled ${filled} ${a.coin} at avg ${fmtPx(avgPx)} (fee $${fill.fee.toFixed(2)}).`;
    return { ok: true, orderId, status, fills: [fill], message: msg };
  }

  private rest(
    agent: { id: string; slug: string },
    a: { coin: string; side: Side; size: number; limitPx: number; leverage: number; sl: number | null; tp: number | null; reduceOnly: boolean; note?: string; runId: string | null },
  ): OrderResult {
    return this.db.tx(() => {
      const positions = this.positionRows(agent.id);
      const acct = this.accountRow(agent.id)!;
      const orders = this.openOrderRows(agent.id);
      const draft = { coin: a.coin, side: a.side, size: a.size, limit_px: a.limitPx, leverage: a.leverage, reduce_only: a.reduceOnly ? 1 : 0 };
      const need = this.orderMargin(draft, positions);
      const s = this.measure(acct.cash, positions, orders, positions);
      if (need > s.available + 1e-6) throw new Reject('insufficient_margin', `This order locks $${need.toFixed(2)} of margin; $${Math.max(0, s.available).toFixed(2)} is available.`);
      const id = newId('ord');
      this.db.run(
        `INSERT INTO orders(id, agent_id, run_id, coin, side, type, size, limit_px, leverage, reduce_only, sl_px, tp_px, status, note, created_at)
         VALUES (?, ?, ?, ?, ?, 'limit', ?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
        id, agent.id, a.runId, a.coin, a.side, a.size, a.limitPx, a.leverage, a.reduceOnly ? 1 : 0, a.sl, a.tp, a.note?.slice(0, 280) ?? null, now(),
      );
      bus.publish({ type: 'order', data: { agentId: agent.id, orderId: id, coin: a.coin, side: a.side, size: a.size, limitPx: a.limitPx, status: 'open' } });
      return { ok: true as const, orderId: id, status: 'open' as const, fills: [], message: `Resting ${a.side} ${a.size} ${a.coin} at ${a.limitPx}.` };
    });
  }

  /**
   * Books one fill: position, cash, fees, realised P&L, the fill row and its Hedera record.
   * Must run inside a transaction. Throws Reject when an exposure-increasing fill lacks margin.
   */
  private applyFill(a: {
    agentId: string;
    slug: string;
    orderId: string | null;
    coin: string;
    q: number;
    px: number;
    liquidity: 'taker' | 'maker';
    leverage: number;
    sl: number | null;
    tp: number | null;
    setProtection: boolean;
    checkMargin: boolean;
    excludeOrder?: string;
    force?: 'stop' | 'take_profit' | 'liquidation';
  }) {
    const m = this.market.get(a.coin);
    const szDec = m?.szDecimals ?? 4;
    const acct = this.accountRow(a.agentId);
    if (!acct) throw new Reject('no_account', 'agent has no account');
    const positions = this.positionRows(a.agentId);
    const pos = positions.find((p) => p.coin === a.coin) ?? null;
    const r = applyToPosition(pos ? { size: pos.size, entry: pos.entry_px } : null, a.q, a.px, szDec);
    const fee = Math.abs(a.q) * a.px * (a.liquidity === 'maker' ? config.fees.makerRate : config.fees.takerRate);
    const cash = acct.cash + r.realized - fee;
    const leverage = r.kind === 'reduce' && pos ? pos.leverage : a.leverage;

    if (a.checkMargin && (r.kind === 'open' || r.kind === 'add' || r.kind === 'flip')) {
      const after = positions.filter((p) => p.coin !== a.coin).map((p) => ({ ...p }));
      if (r.size !== 0) after.push({ ...(pos ?? ({} as PositionRow)), agent_id: a.agentId, coin: a.coin, size: r.size, entry_px: r.entry, leverage });
      const orders = this.openOrderRows(a.agentId).filter((o) => o.id !== a.excludeOrder);
      const s = this.measure(cash, after, orders, after as PositionRow[], (c, f) => (c === a.coin ? a.px : this.px(c, f)));
      if (s.initial + s.orderMargin > s.equity + 1e-6) {
        throw new Reject('insufficient_margin', `Needs $${(s.initial + s.orderMargin).toFixed(2)} of margin at ${leverage}x; account equity is $${s.equity.toFixed(2)}. Lower the size or raise leverage.`);
      }
    }

    const t = now();
    if (r.size === 0) {
      this.db.run('DELETE FROM positions WHERE agent_id = ? AND coin = ?', a.agentId, a.coin);
    } else if (!pos || r.kind === 'flip') {
      this.db.run(
        `INSERT OR REPLACE INTO positions(agent_id, coin, size, entry_px, leverage, sl_px, tp_px, opened_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        a.agentId, a.coin, r.size, r.entry, leverage, a.sl, a.tp, t, t,
      );
    } else {
      this.db.run(
        'UPDATE positions SET size = ?, entry_px = ?, leverage = ?, sl_px = ?, tp_px = ?, updated_at = ? WHERE agent_id = ? AND coin = ?',
        r.size, r.entry, leverage, a.setProtection ? a.sl : pos.sl_px, a.setProtection ? a.tp : pos.tp_px, t, a.agentId, a.coin,
      );
    }
    const closedTrade = r.closedQty > 0;
    this.db.run(
      `UPDATE accounts SET cash = ?, realized_pnl = realized_pnl + ?, fees_paid = fees_paid + ?, trades = trades + ?, wins = wins + ?, updated_at = ? WHERE agent_id = ?`,
      cash, r.realized, fee, closedTrade ? 1 : 0, closedTrade && r.realized > 0 ? 1 : 0, t, a.agentId,
    );
    const kind: FillKind = a.force ?? r.kind;
    const side: Side = a.q > 0 ? 'buy' : 'sell';
    const id = newId('fil');
    const row: FillRow = { id, agent_id: a.agentId, order_id: a.orderId, coin: a.coin, side, size: Math.abs(a.q), px: a.px, fee, liquidity: a.liquidity, kind, realized_pnl: r.realized, venue: 'paper', venue_ref: null, ts: t };
    this.db.run(
      `INSERT INTO fills(id, agent_id, order_id, coin, side, size, px, fee, liquidity, kind, realized_pnl, venue, venue_ref, ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, a.agentId, a.orderId, a.coin, side, row.size, a.px, fee, a.liquidity, kind, r.realized, 'paper', null, t,
    );
    this.hcs.enqueue('trades', 'fill', id, {
      agent: a.slug, coin: a.coin, side, size: row.size, px: round6(a.px), fee: round6(fee), kind, pnl: round6(r.realized), liq: a.liquidity, venue: 'paper', order: a.orderId,
      pos: r.size, entry: round6(r.entry), cash: round2(cash),
    });
    return this.fillView(row, a.slug);
  }

  fillView(f: FillRow, slug?: string) {
    return {
      id: f.id,
      agentId: f.agent_id,
      agentSlug: slug,
      orderId: f.order_id,
      coin: f.coin,
      side: f.side,
      size: f.size,
      px: f.px,
      notional: f.size * f.px,
      fee: f.fee,
      liquidity: f.liquidity,
      kind: f.kind,
      realizedPnl: f.realized_pnl,
      venue: f.venue,
      venueRef: f.venue_ref,
      ts: f.ts,
    };
  }

  cancelOrder(agentId: string, orderId: string, reason = 'cancelled by agent'): boolean {
    const r = this.db.run("UPDATE orders SET status = 'cancelled', reason = ?, closed_at = ? WHERE id = ? AND agent_id = ? AND status = 'open'", reason.slice(0, 300), now(), orderId, agentId);
    const ok = Number(r.changes) === 1;
    if (ok) bus.publish({ type: 'order', data: { agentId, orderId, status: 'cancelled' } });
    return ok;
  }

  cancelAll(agentId: string, coin?: string, reason = 'cancelled by agent'): number {
    const ids = this.openOrderRows(agentId).filter((o) => !coin || o.coin === coin).map((o) => o.id);
    let n = 0;
    for (const id of ids) if (this.cancelOrder(agentId, id, reason)) n++;
    return n;
  }

  async closePosition(agentId: string, coin: string, fraction = 1, runId: string | null = null, note?: string): Promise<OrderResult> {
    const c = coin.toUpperCase();
    const pos = this.db.get<PositionRow>('SELECT * FROM positions WHERE agent_id = ? AND coin = ?', agentId, c);
    if (!pos) return { ok: false, orderId: null, code: 'no_position', message: `No open ${c} position.` };
    const f = Math.min(1, Math.max(0.01, fraction));
    const m = this.market.get(c);
    const size = f >= 1 ? Math.abs(pos.size) : roundSize(Math.abs(pos.size) * f, m?.szDecimals ?? 4);
    return this.placeOrder(agentId, { coin: c, side: pos.size > 0 ? 'sell' : 'buy', type: 'market', size, reduceOnly: true, maxSlippagePct: 2, runId, note });
  }

  setProtection(agentId: string, coin: string, slPx: number | null | undefined, tpPx: number | null | undefined): { ok: boolean; message: string } {
    const c = coin.toUpperCase();
    const pos = this.db.get<PositionRow>('SELECT * FROM positions WHERE agent_id = ? AND coin = ?', agentId, c);
    if (!pos) return { ok: false, message: `No open ${c} position.` };
    const m = this.market.get(c);
    const px = this.market.price(c);
    if (!m || !px) return { ok: false, message: `No live ${c} price.` };
    const long = pos.size > 0;
    const sl = slPx === undefined ? pos.sl_px : slPx === null ? null : roundPrice(slPx, m.szDecimals);
    const tp = tpPx === undefined ? pos.tp_px : tpPx === null ? null : roundPrice(tpPx, m.szDecimals);
    if (sl !== null && (long ? sl >= px : sl <= px)) return { ok: false, message: `Stop ${sl} would trigger immediately (price ${px}). It must be ${long ? 'below' : 'above'} the current price.` };
    if (tp !== null && (long ? tp <= px : tp >= px)) return { ok: false, message: `Take-profit ${tp} would trigger immediately (price ${px}). It must be ${long ? 'above' : 'below'} the current price.` };
    this.db.run('UPDATE positions SET sl_px = ?, tp_px = ?, updated_at = ? WHERE agent_id = ? AND coin = ?', sl, tp, now(), agentId, c);
    return { ok: true, message: `${c} stop ${sl ?? 'none'}, take-profit ${tp ?? 'none'}.` };
  }

  /** Closes everything (used when an agent is deleted or by the kill switch). */
  async flatten(agentId: string, reason: string) {
    this.cancelAll(agentId, undefined, reason);
    for (const p of this.positionRows(agentId)) await this.closePosition(agentId, p.coin, 1, null, reason);
  }

  // ------------------------------------------------------------------------------------------
  // Live price loop: resting limits, stops and take-profits, liquidations
  // ------------------------------------------------------------------------------------------

  onTick() {
    try {
      this.fillResting();
      this.checkTriggers();
      this.checkLiquidations();
    } catch (err) {
      log.error('tick failed', err);
    }
  }

  private fillResting() {
    const open = this.db.all<OrderRow & { slug: string }>("SELECT o.*, a.slug FROM orders o JOIN agents a ON a.id = o.agent_id WHERE o.status = 'open'");
    for (const o of open) {
      if (!this.market.isFresh(o.coin) || o.limit_px === null) continue;
      const mid = this.market.price(o.coin)!;
      if (o.side === 'buy' ? mid > o.limit_px : mid < o.limit_px) continue;
      try {
        const fill = this.db.tx(() => {
          const cur = this.db.get<{ status: string }>('SELECT status FROM orders WHERE id = ?', o.id);
          if (cur?.status !== 'open') return null;
          let q = o.side === 'buy' ? o.size : -o.size;
          if (o.reduce_only) {
            const pos = this.db.get<PositionRow>('SELECT * FROM positions WHERE agent_id = ? AND coin = ?', o.agent_id, o.coin);
            if (!pos || Math.sign(pos.size) === Math.sign(q)) throw new Reject('nothing_to_reduce', 'position already closed');
            q = Math.sign(q) * Math.min(Math.abs(q), Math.abs(pos.size));
          }
          const f = this.applyFill({ agentId: o.agent_id, slug: o.slug, orderId: o.id, coin: o.coin, q, px: o.limit_px!, liquidity: 'maker', leverage: o.leverage, sl: o.sl_px, tp: o.tp_px, setProtection: o.sl_px !== null || o.tp_px !== null, checkMargin: !o.reduce_only, excludeOrder: o.id });
          this.db.run("UPDATE orders SET status = 'filled', closed_at = ? WHERE id = ?", now(), o.id);
          return f;
        });
        if (fill) bus.publish({ type: 'fill', data: fill });
      } catch (err) {
        if (err instanceof Reject) this.cancelOrder(o.agent_id, o.id, `not filled: ${err.message}`);
        else log.error(`resting order ${o.id} failed`, err);
      }
    }
  }

  private checkTriggers() {
    const rows = this.db.all<PositionRow & { slug: string }>(
      "SELECT p.*, a.slug FROM positions p JOIN agents a ON a.id = p.agent_id WHERE p.sl_px IS NOT NULL OR p.tp_px IS NOT NULL",
    );
    for (const p of rows) {
      if (!this.market.isFresh(p.coin)) continue;
      const px = this.market.price(p.coin)!;
      const long = p.size > 0;
      const stopHit = p.sl_px !== null && (long ? px <= p.sl_px : px >= p.sl_px);
      const tpHit = p.tp_px !== null && (long ? px >= p.tp_px : px <= p.tp_px);
      if (!stopHit && !tpHit) continue;
      const key = `${p.agent_id}:${p.coin}`;
      if (this.inFlight.has(key)) continue;
      this.inFlight.add(key);
      void this.withLock(p.agent_id, () => this.marketClose(p.agent_id, p.slug, p.coin, stopHit ? 'stop' : 'take_profit'))
        .catch((err) => log.warn(`${stopHit ? 'stop' : 'take-profit'} on ${p.coin} for ${p.slug} not executed yet`, err))
        .finally(() => this.inFlight.delete(key));
    }
  }

  private checkLiquidations() {
    const rows = this.db.all<PositionRow & { slug: string; cash: number }>(
      'SELECT p.*, a.slug, ac.cash FROM positions p JOIN agents a ON a.id = p.agent_id JOIN accounts ac ON ac.agent_id = p.agent_id',
    );
    const byAgent = new Map<string, typeof rows>();
    for (const r of rows) byAgent.set(r.agent_id, [...(byAgent.get(r.agent_id) ?? []), r]);
    for (const [agentId, ps] of byAgent) {
      if (ps.some((p) => !this.market.isFresh(p.coin))) continue;
      // Hyperliquid liquidates on the mark price.
      const markOf = (c: string, f: number) => this.market.get(c)?.mark ?? this.px(c, f);
      const s = this.measure(ps[0]!.cash, ps, [], ps, markOf);
      if (s.equity >= s.maintenance) continue;
      const key = `${agentId}:liquidation`;
      if (this.inFlight.has(key)) continue;
      this.inFlight.add(key);
      const slug = ps[0]!.slug;
      log.warn(`liquidating ${slug}: equity $${s.equity.toFixed(2)} < maintenance $${s.maintenance.toFixed(2)}`);
      void this.withLock(agentId, async () => {
        this.cancelAll(agentId, undefined, 'liquidation');
        for (const p of this.positionRows(agentId)) await this.marketClose(agentId, slug, p.coin, 'liquidation', true);
        this.db.run('UPDATE accounts SET liquidations = liquidations + 1 WHERE agent_id = ?', agentId);
      })
        .catch((err) => log.error(`liquidation of ${slug} incomplete`, err))
        .finally(() => this.inFlight.delete(key));
    }
  }

  /** Closes a whole position at market against the live book. Caller holds the agent lock. */
  private async marketClose(agentId: string, slug: string, coin: string, why: 'stop' | 'take_profit' | 'liquidation', skipRecheck = false) {
    const pos = this.db.get<PositionRow>('SELECT * FROM positions WHERE agent_id = ? AND coin = ?', agentId, coin);
    if (!pos) return;
    const px = this.market.price(coin);
    if (!px) return;
    if (!skipRecheck && why !== 'liquidation') {
      const long = pos.size > 0;
      const still = why === 'stop' ? pos.sl_px !== null && (long ? px <= pos.sl_px : px >= pos.sl_px) : pos.tp_px !== null && (long ? px >= pos.tp_px : px <= pos.tp_px);
      if (!still) return;
    }
    const book = await this.market.book(coin, 500);
    const sell = pos.size > 0;
    const worst = sell ? px * (1 - STOP_SLIPPAGE) : px * (1 + STOP_SLIPPAGE);
    const levels = sell ? book.bids.filter((l) => l.px >= worst) : book.asks.filter((l) => l.px <= worst);
    const w = walkBook(levels, Math.abs(pos.size));
    if (!w) throw new Error('no liquidity within 5%');
    const m = this.market.get(coin);
    const filled = roundSize(w.filled, m?.szDecimals ?? 4);
    if (filled <= 0) throw new Error('no liquidity within 5%');
    const fill = this.db.tx(() => {
      const cur = this.db.get<PositionRow>('SELECT * FROM positions WHERE agent_id = ? AND coin = ?', agentId, coin);
      if (!cur || Math.sign(cur.size) !== Math.sign(pos.size)) return null;
      const q = (sell ? -1 : 1) * Math.min(filled, Math.abs(cur.size));
      const orderId = newId('ord');
      this.db.run(
        `INSERT INTO orders(id, agent_id, coin, side, type, size, leverage, reduce_only, status, note, created_at, closed_at) VALUES (?, ?, ?, ?, 'market', ?, ?, 1, 'filled', ?, ?, ?)`,
        orderId, agentId, coin, sell ? 'sell' : 'buy', Math.abs(q), cur.leverage, why === 'stop' ? 'stop-loss triggered' : why === 'take_profit' ? 'take-profit triggered' : 'liquidation', now(), now(),
      );
      return this.applyFill({ agentId, slug, orderId, coin, q, px: w.avgPx, liquidity: 'taker', leverage: cur.leverage, sl: null, tp: null, setProtection: false, checkMargin: false, force: why });
    });
    if (fill) bus.publish({ type: 'fill', data: fill });
  }

  // ------------------------------------------------------------------------------------------
  // Funding and equity history
  // ------------------------------------------------------------------------------------------

  /** Charges or credits each open position the funding rate Hyperliquid settled at the top of the hour. */
  async settleFunding() {
    const hourMs = Math.floor(now() / 3600_000) * 3600_000;
    const last = Number(this.db.kvGet('funding_hour') ?? 0);
    if (!last) {
      this.db.kvSet('funding_hour', String(hourMs));
      return;
    }
    if (hourMs <= last) return;
    const positions = this.db.all<PositionRow>('SELECT * FROM positions');
    const coins = [...new Set(positions.map((p) => p.coin))];
    const rates = new Map<string, number>();
    const late = now() - hourMs > 10 * 60_000;
    for (const c of coins) {
      try {
        const r = await this.market.settledFunding(c, hourMs);
        if (r !== null) rates.set(c, r);
        else if (late && this.market.get(c)?.funding != null) rates.set(c, this.market.get(c)!.funding!);
      } catch (err) {
        if (late && this.market.get(c)?.funding != null) rates.set(c, this.market.get(c)!.funding!);
        else log.debug(`funding for ${c} not available yet`, err);
      }
    }
    if (coins.some((c) => !rates.has(c))) return; // try again on the next pass
    this.db.tx(() => {
      for (const p of positions) {
        const rate = rates.get(p.coin)!;
        const m = this.market.get(p.coin);
        const oracle = m?.oracle ?? this.px(p.coin, p.entry_px);
        const payment = p.size * oracle * rate; // positive: this position pays
        const ins = this.db.run('INSERT OR IGNORE INTO funding_payments(agent_id, coin, hour, rate, payment) VALUES (?, ?, ?, ?, ?)', p.agent_id, p.coin, hourMs, rate, payment);
        if (Number(ins.changes) === 1) this.db.run('UPDATE accounts SET cash = cash - ?, funding_paid = funding_paid + ? WHERE agent_id = ?', payment, payment, p.agent_id);
      }
      this.db.kvSet('funding_hour', String(hourMs));
    });
    if (positions.length) log.info(`funding settled for ${positions.length} positions at ${new Date(hourMs).toISOString().slice(11, 16)} UTC`);
    this.hourlyMarks(hourMs);
  }

  /** Once an hour, each agent's equity and positions go to Hedera, so the whole curve is on record. */
  private hourlyMarks(hourMs: number) {
    const agents = this.db.all<{ id: string; slug: string }>("SELECT a.id, a.slug FROM agents a JOIN accounts ac ON ac.agent_id = a.id WHERE a.status != 'deleted'");
    this.db.tx(() => {
      for (const a of agents) {
        const v = this.account(a.id);
        if (!v) continue;
        this.hcs.enqueue('trades', 'mark', `${a.id}:${hourMs}`, {
          agent: a.slug, hour: hourMs, equity: round2(v.equity), cash: round2(v.cash), pnl: round2(v.pnl), fees: round2(v.feesPaid), funding: round2(v.fundingPaid),
          pos: v.positions.map((p) => [p.coin, p.size, round6(p.entryPx)]),
        });
      }
    });
  }

  snapshotAll() {
    const t = now();
    const ts = Math.floor(t / 60_000) * 60_000;
    const today = utcDayKey(t);
    const rows = this.db.all<AccountRow>("SELECT ac.* FROM accounts ac JOIN agents a ON a.id = ac.agent_id WHERE a.status != 'deleted'");
    this.db.tx(() => {
      for (const acct of rows) {
        if (this.external.has(acct.agent_id)) continue;
        const positions = this.positionRows(acct.agent_id);
        if (positions.some((p) => !this.market.isFresh(p.coin))) continue; // don't record equity on stale prices
        const equity = this.measure(acct.cash, positions, [], positions).equity;
        const peak = Math.max(acct.peak_equity, equity);
        const dd = Math.max(acct.max_drawdown, peak > 0 ? 1 - equity / peak : 0);
        const roll = acct.day_key !== today;
        this.db.run('INSERT OR REPLACE INTO equity_points(agent_id, ts, equity) VALUES (?, ?, ?)', acct.agent_id, ts, equity);
        this.db.run(
          'UPDATE accounts SET peak_equity = ?, max_drawdown = ?, day_key = ?, day_start_equity = ?, updated_at = ? WHERE agent_id = ?',
          peak, dd, today, roll ? equity : acct.day_start_equity, t, acct.agent_id,
        );
      }
      // Keep minute resolution for two days, then 15-minute points.
      this.db.run('DELETE FROM equity_points WHERE ts < ? AND ts % 900000 != 0', t - 2 * 24 * 3600_000);
    });
  }

  // ------------------------------------------------------------------------------------------
  // Views
  // ------------------------------------------------------------------------------------------

  account(agentId: string) {
    const acct = this.accountRow(agentId);
    if (!acct) return null;
    const positions = this.positionRows(agentId);
    const orders = this.openOrderRows(agentId);
    const s = this.measure(acct.cash, positions, orders, positions);
    const funding = this.db.all<{ coin: string; total: number }>(
      'SELECT f.coin, SUM(f.payment) AS total FROM funding_payments f JOIN positions p ON p.agent_id = f.agent_id AND p.coin = f.coin AND f.hour >= p.opened_at WHERE f.agent_id = ? GROUP BY f.coin',
      agentId,
    );
    const fundingBy = new Map(funding.map((f) => [f.coin, f.total]));
    const pnl = s.equity - acct.start_equity;
    return {
      agentId,
      startEquity: acct.start_equity,
      cash: acct.cash,
      equity: s.equity,
      pnl,
      pnlPct: (pnl / acct.start_equity) * 100,
      dayPnl: s.equity - acct.day_start_equity,
      unrealizedPnl: s.unrealized,
      realizedPnl: acct.realized_pnl,
      feesPaid: acct.fees_paid,
      fundingPaid: acct.funding_paid,
      marginUsed: s.initial,
      orderMargin: s.orderMargin,
      available: s.available,
      maintenance: s.maintenance,
      grossNotional: s.gross,
      leverage: s.equity > 0 ? s.gross / s.equity : 0,
      peakEquity: Math.max(acct.peak_equity, s.equity),
      maxDrawdownPct: Math.max(acct.max_drawdown, acct.peak_equity > 0 ? 1 - s.equity / acct.peak_equity : 0) * 100,
      trades: acct.trades,
      wins: acct.wins,
      winRate: acct.trades ? acct.wins / acct.trades : null,
      liquidations: acct.liquidations,
      venue: 'paper' as 'paper' | 'hyperliquid',
      positions: positions.map((p) => {
        const px = this.px(p.coin, p.entry_px);
        const notional = Math.abs(p.size) * px;
        const upnl = p.size * (px - p.entry_px);
        const margin = notional / Math.max(1, p.leverage);
        return {
          coin: p.coin,
          side: p.size > 0 ? ('long' as const) : ('short' as const),
          size: Math.abs(p.size),
          signedSize: p.size,
          entryPx: p.entry_px,
          markPx: px,
          notional,
          unrealizedPnl: upnl,
          roePct: margin > 0 ? (upnl / margin) * 100 : 0,
          leverage: p.leverage,
          margin,
          liqPx: liquidationPrice(p.size, px, s.equity, s.maintenance, this.mmr(p.coin)),
          slPx: p.sl_px,
          tpPx: p.tp_px,
          fundingSinceOpen: fundingBy.get(p.coin) ?? 0,
          openedAt: p.opened_at,
          fresh: this.market.isFresh(p.coin),
        };
      }),
      openOrders: orders.map((o) => this.orderView(o)),
      updatedAt: now(),
    };
  }

  orderView(o: OrderRow) {
    return {
      id: o.id,
      runId: o.run_id,
      coin: o.coin,
      side: o.side,
      type: o.type,
      size: o.size,
      limitPx: o.limit_px,
      leverage: o.leverage,
      reduceOnly: !!o.reduce_only,
      slPx: o.sl_px,
      tpPx: o.tp_px,
      status: o.status,
      note: o.note,
      reason: o.reason,
      createdAt: o.created_at,
      closedAt: o.closed_at,
    };
  }

  orders(agentId: string, limit = 50) {
    return this.db.all<OrderRow>('SELECT * FROM orders WHERE agent_id = ? ORDER BY created_at DESC LIMIT ?', agentId, limit).map((o) => this.orderView(o));
  }

  fills(agentId: string, limit = 100) {
    return this.db.all<FillRow>('SELECT * FROM fills WHERE agent_id = ? ORDER BY ts DESC LIMIT ?', agentId, limit).map((f) => this.fillView(f));
  }

  recentFills(limit = 50) {
    return this.db
      .all<FillRow & { slug: string; name: string }>("SELECT f.*, a.slug, a.name FROM fills f JOIN agents a ON a.id = f.agent_id WHERE a.status != 'deleted' ORDER BY f.ts DESC LIMIT ?", limit)
      .map((f) => ({ ...this.fillView(f, f.slug), agentName: f.name }));
  }

  equityCurve(agentId: string, sinceMs = 7 * 24 * 3600_000) {
    return this.db.all<{ ts: number; equity: number }>('SELECT ts, equity FROM equity_points WHERE agent_id = ? AND ts >= ? ORDER BY ts', agentId, now() - sinceMs);
  }
}

const round2 = (v: number) => Math.round(v * 100) / 100;
const round6 = (v: number) => Math.round(v * 1e6) / 1e6;
function fmtPx(v: number) {
  return v >= 1000 ? v.toFixed(1) : v >= 1 ? v.toFixed(4) : v.toPrecision(5);
}
