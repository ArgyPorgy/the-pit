import { encode } from '@msgpack/msgpack';
import { type Hex, concat, hexToBytes, keccak256, numberToHex, parseSignature, toHex, zeroAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import type { Db } from './db';
import type { Hcs } from './hcs';
import type { MarketData } from './market';
import { roundPrice, roundSize } from './market';
import type { OrderInput, OrderResult } from './paper';
import { MIN_NOTIONAL_USD } from './paper';
import type { AccountView, Venue } from './venue';
import { config, liveBlocker } from './config';
import { bus, logger, newId, now, utcDayKey } from './util';

const log = logger('hyperliquid');

// ---------------------------------------------------------------------------------------------
// Signing: a TypeScript port of the official Python SDK's L1 action signing, checked in the tests
// against the SDK's published vectors. Nothing here sends anything.
// ---------------------------------------------------------------------------------------------

/** Formats a number the way Hyperliquid's wire format expects (Python SDK's float_to_wire). */
export function floatToWire(x: number): string {
  const rounded = x.toFixed(8);
  if (Math.abs(Number(rounded) - x) >= 1e-12) throw new Error(`float_to_wire causes rounding: ${x}`);
  let s = rounded.includes('.') ? rounded.replace(/0+$/, '').replace(/\.$/, '') : rounded;
  if (s === '-0') s = '0';
  return s;
}

export function actionHash(action: unknown, vaultAddress: string | null, nonce: number, expiresAfter?: number | null): Hex {
  const parts: Uint8Array[] = [encode(action), hexToBytes(numberToHex(BigInt(nonce), { size: 8 }))];
  if (vaultAddress === null) parts.push(new Uint8Array([0]));
  else parts.push(new Uint8Array([1]), hexToBytes(vaultAddress as Hex));
  if (expiresAfter !== undefined && expiresAfter !== null) parts.push(new Uint8Array([0]), hexToBytes(numberToHex(BigInt(expiresAfter), { size: 8 })));
  return keccak256(concat(parts));
}

export function phantomAgent(hash: Hex, isMainnet: boolean) {
  return { source: isMainnet ? 'a' : 'b', connectionId: hash };
}

export async function signL1Action(privateKey: Hex, action: unknown, vaultAddress: string | null, nonce: number, isMainnet: boolean, expiresAfter?: number | null) {
  const account = privateKeyToAccount(privateKey);
  const sig = await account.signTypedData({
    domain: { name: 'Exchange', version: '1', chainId: 1337, verifyingContract: zeroAddress },
    types: { Agent: [{ name: 'source', type: 'string' }, { name: 'connectionId', type: 'bytes32' }] },
    primaryType: 'Agent',
    message: phantomAgent(actionHash(action, vaultAddress, nonce, expiresAfter), isMainnet),
  });
  const p = parseSignature(sig);
  return { r: p.r, s: p.s, v: Number(p.v ?? (p.yParity ? 28n : 27n)) };
}

export type Tif = 'Alo' | 'Ioc' | 'Gtc';
export interface WireOrder {
  a: number;
  b: boolean;
  p: string;
  s: string;
  r: boolean;
  t: { limit: { tif: Tif } } | { trigger: { isMarket: boolean; triggerPx: string; tpsl: 'tp' | 'sl' } };
  c?: string;
}

/** Field order matters: msgpack encodes keys in insertion order, exactly as the Python SDK does. */
export function orderWire(o: { asset: number; isBuy: boolean; px: number; sz: number; reduceOnly: boolean; type: { limit: { tif: Tif } } | { trigger: { isMarket: boolean; triggerPx: number; tpsl: 'tp' | 'sl' } }; cloid?: string }): WireOrder {
  const t = 'limit' in o.type ? { limit: o.type.limit } : { trigger: { isMarket: o.type.trigger.isMarket, triggerPx: floatToWire(o.type.trigger.triggerPx), tpsl: o.type.trigger.tpsl } };
  const w: WireOrder = { a: o.asset, b: o.isBuy, p: floatToWire(o.px), s: floatToWire(o.sz), r: o.reduceOnly, t };
  if (o.cloid) w.c = o.cloid;
  return w;
}

export function orderAction(orders: WireOrder[], grouping: 'na' | 'normalTpsl' | 'positionTpsl' = 'na') {
  return { type: 'order', orders, grouping };
}

// ---------------------------------------------------------------------------------------------
// The fund's live venue. Off unless every guard in config.liveBlocker() passes. Every order is
// bounded by hard limits that hold whatever the model asks for.
// ---------------------------------------------------------------------------------------------

interface SpotState {
  balances: { coin: string; token: number; total: string; hold: string }[];
  tokenToAvailableAfterMaintenance?: [number, string][];
}

interface ChState {
  marginSummary: { accountValue: string; totalNtlPos: string; totalMarginUsed: string };
  crossMaintenanceMarginUsed: string;
  withdrawable: string;
  assetPositions: { position: { coin: string; szi: string; entryPx: string; positionValue: string; unrealizedPnl: string; returnOnEquity: string; liquidationPx: string | null; leverage: { type: string; value: number }; marginUsed: string; cumFunding: { sinceOpen: string; allTime: string } } }[];
}
interface HlOpenOrder {
  coin: string;
  side: 'B' | 'A';
  limitPx: string;
  sz: string;
  oid: number;
  timestamp: number;
  isTrigger: boolean;
  triggerPx: string;
  orderType: string;
  reduceOnly: boolean;
  isPositionTpsl: boolean;
}
interface HlFill {
  coin: string;
  px: string;
  sz: string;
  side: 'B' | 'A';
  time: number;
  startPosition: string;
  dir: string;
  closedPnl: string;
  oid: number;
  crossed: boolean;
  fee: string;
  tid: number;
  liquidation?: unknown;
}

export class LiveVenue implements Venue {
  readonly kind = 'hyperliquid' as const;
  private readonly api: string;
  private readonly mainnet: boolean;
  private meta = new Map<string, { asset: number; szDecimals: number; maxLeverage: number }>();
  private lastNonce = 0;
  private lastSync = 0;

  constructor(
    private db: Db,
    private market: MarketData,
    private hcs: Hcs,
    private fundId: string,
    private fundSlug: string,
  ) {
    this.mainnet = config.HL_NETWORK === 'mainnet';
    this.api = this.mainnet ? 'https://api.hyperliquid.xyz' : 'https://api.hyperliquid-testnet.xyz';
  }

  get account_() {
    return config.HL_ACCOUNT_ADDRESS!;
  }

  limits() {
    return {
      network: config.HL_NETWORK,
      maxOrderUsd: config.FUND_MAX_ORDER_USD,
      maxGrossUsd: config.FUND_MAX_GROSS_USD,
      dailyLossLimitUsd: config.FUND_DAILY_LOSS_USD,
      maxLeverage: config.FUND_MAX_LEVERAGE,
      killSwitch: !!config.KILL_SWITCH,
    };
  }

  private async info<T>(body: unknown): Promise<T> {
    const res = await fetch(`${this.api}/info`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`hyperliquid info ${res.status}`);
    return (await res.json()) as T;
  }

  private async loadMeta() {
    if (this.meta.size) return;
    // Asset ids differ between mainnet and testnet, so they come from the network we trade on.
    const meta = await this.info<{ universe: { name: string; szDecimals: number; maxLeverage: number }[] }>({ type: 'meta' });
    meta.universe.forEach((u, i) => this.meta.set(u.name, { asset: i, szDecimals: u.szDecimals, maxLeverage: u.maxLeverage }));
  }

  private nonce() {
    this.lastNonce = Math.max(now(), this.lastNonce + 1);
    return this.lastNonce;
  }

  private async exchange(action: unknown): Promise<{ status: string; response: unknown }> {
    const blocker = liveBlocker();
    if (blocker) throw new Error(`live trading is off: ${blocker}`);
    const nonce = this.nonce();
    const signature = await signL1Action(config.HL_API_WALLET_KEY as Hex, action, null, nonce, this.mainnet);
    const res = await fetch(`${this.api}/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action, nonce, signature, vaultAddress: null }),
      signal: AbortSignal.timeout(10_000),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`hyperliquid exchange ${res.status}: ${text.slice(0, 200)}`);
    return JSON.parse(text) as { status: string; response: unknown };
  }

  private dayStart(equity: number) {
    const key = `fund_live_day:${utcDayKey(now())}`;
    const v = this.db.kvGet(key);
    if (v) return Number(v);
    this.db.kvSet(key, String(equity));
    return equity;
  }

  private abstraction: { mode: string; at: number } | null = null;

  /** Standard accounts keep perps collateral apart; unified and portfolio-margin accounts trade on spot USDC. */
  private async accountMode(): Promise<string> {
    if (this.abstraction && now() - this.abstraction.at < 10 * 60_000) return this.abstraction.mode;
    const mode = await this.info<string>({ type: 'userAbstraction', user: this.account_ }).catch(() => 'default');
    this.abstraction = { mode: typeof mode === 'string' ? mode : 'default', at: now() };
    return this.abstraction.mode;
  }

  async account(): Promise<AccountView> {
    const [st, orders, mode] = await Promise.all([
      this.info<ChState>({ type: 'clearinghouseState', user: this.account_ }),
      this.info<HlOpenOrder[]>({ type: 'frontendOpenOrders', user: this.account_ }),
      this.accountMode(),
    ]);
    void this.syncFills().catch((err) => log.debug('fill sync failed', err));
    // In a unified account the perps view reports no collateral: the USDC sits in spot and backs the
    // perps directly. Equity is then spot USDC plus the open positions' unrealised P&L.
    const unified = mode === 'unifiedAccount' || mode === 'portfolioMargin';
    let spotUsdc = 0;
    let spotAvailable = 0;
    if (unified) {
      const sp = await this.info<SpotState>({ type: 'spotClearinghouseState', user: this.account_ });
      const usdc = sp.balances.find((b) => b.coin === 'USDC');
      spotUsdc = Number(usdc?.total ?? 0);
      const avail = sp.tokenToAvailableAfterMaintenance?.find(([t]) => t === (usdc?.token ?? 0));
      spotAvailable = Number(avail?.[1] ?? spotUsdc - Number(usdc?.hold ?? 0));
    }
    const upnl = st.assetPositions.reduce((a, { position: p }) => a + Number(p.unrealizedPnl), 0);
    const equity = unified ? spotUsdc + upnl : Number(st.marginSummary.accountValue);
    let start = Number(this.db.kvGet('fund_live_start_equity') ?? 0);
    if (!start && equity > 0) {
      start = equity;
      this.db.kvSet('fund_live_start_equity', String(equity));
    }
    const dayStart = this.dayStart(equity);
    const stats = this.db.get<{ trades: number; wins: number; realized: number; fees: number }>(
      "SELECT SUM(kind IN ('reduce','close','flip','liquidation','stop','take_profit')) AS trades, SUM(realized_pnl > 0) AS wins, COALESCE(SUM(realized_pnl), 0) AS realized, COALESCE(SUM(fee), 0) AS fees FROM fills WHERE agent_id = ? AND venue = 'hyperliquid'",
      this.fundId,
    )!;
    const positions = st.assetPositions.map(({ position: p }) => {
      const size = Number(p.szi);
      const mark = this.market.price(p.coin) ?? Number(p.positionValue) / Math.abs(size);
      const tpsl = orders.filter((o) => o.coin === p.coin && o.isTrigger && o.reduceOnly);
      const sl = tpsl.find((o) => /stop/i.test(o.orderType));
      const tp = tpsl.find((o) => /take profit/i.test(o.orderType));
      return {
        coin: p.coin,
        side: size > 0 ? ('long' as const) : ('short' as const),
        size: Math.abs(size),
        signedSize: size,
        entryPx: Number(p.entryPx),
        markPx: mark,
        notional: Number(p.positionValue),
        unrealizedPnl: Number(p.unrealizedPnl),
        roePct: Number(p.returnOnEquity) * 100,
        leverage: p.leverage.value,
        margin: Number(p.marginUsed),
        liqPx: p.liquidationPx ? Number(p.liquidationPx) : null,
        slPx: sl ? Number(sl.triggerPx) : null,
        tpPx: tp ? Number(tp.triggerPx) : null,
        fundingSinceOpen: Number(p.cumFunding.sinceOpen),
        openedAt: now(),
        fresh: this.market.isFresh(p.coin),
      };
    });
    const gross = Number(st.marginSummary.totalNtlPos);
    return {
      agentId: this.fundId,
      startEquity: start,
      cash: equity - positions.reduce((a, p) => a + p.unrealizedPnl, 0),
      equity,
      pnl: equity - start,
      pnlPct: start ? ((equity - start) / start) * 100 : 0,
      dayPnl: equity - dayStart,
      unrealizedPnl: positions.reduce((a, p) => a + p.unrealizedPnl, 0),
      realizedPnl: stats.realized,
      feesPaid: stats.fees,
      fundingPaid: -positions.reduce((a, p) => a + p.fundingSinceOpen, 0),
      marginUsed: Number(st.marginSummary.totalMarginUsed),
      orderMargin: 0,
      available: unified ? spotAvailable : Number(st.withdrawable),
      maintenance: Number(st.crossMaintenanceMarginUsed),
      grossNotional: gross,
      leverage: equity > 0 ? gross / equity : 0,
      peakEquity: Math.max(start, equity),
      maxDrawdownPct: 0,
      trades: Number(stats.trades ?? 0),
      wins: Number(stats.wins ?? 0),
      winRate: stats.trades ? Number(stats.wins) / Number(stats.trades) : null,
      liquidations: 0,
      venue: 'hyperliquid',
      positions,
      openOrders: orders
        .filter((o) => !o.isPositionTpsl)
        .map((o) => ({
          id: String(o.oid),
          runId: null,
          coin: o.coin,
          side: o.side === 'B' ? ('buy' as const) : ('sell' as const),
          type: 'limit' as const,
          size: Number(o.sz),
          limitPx: Number(o.limitPx),
          leverage: 0,
          reduceOnly: o.reduceOnly,
          slPx: null,
          tpPx: null,
          status: 'open' as const,
          note: o.isTrigger ? `${o.orderType} @ ${o.triggerPx}` : null,
          reason: null,
          createdAt: o.timestamp,
          closedAt: null,
        })),
      updatedAt: now(),
    };
  }

  /** Copies new Hyperliquid fills into the fund's fill history and onto Hedera. */
  async syncFills() {
    if (now() - this.lastSync < 3000) return;
    this.lastSync = now();
    const fills = await this.info<HlFill[]>({ type: 'userFills', user: this.account_ });
    const fresh = fills.filter((f) => !this.db.get('SELECT 1 FROM fills WHERE id = ?', `hl_${f.tid}`)).sort((a, b) => a.time - b.time);
    if (!fresh.length) return;
    this.db.tx(() => {
      for (const f of fresh) {
        const sz = Number(f.sz);
        const start = Number(f.startPosition);
        const kind = f.liquidation ? 'liquidation' : f.dir.includes('>') ? 'flip' : f.dir.startsWith('Open') ? (start === 0 ? 'open' : 'add') : Math.abs(start) <= sz + 1e-12 ? 'close' : 'reduce';
        const side = f.side === 'B' ? 'buy' : 'sell';
        const id = `hl_${f.tid}`;
        this.db.run(
          `INSERT OR IGNORE INTO fills(id, agent_id, order_id, coin, side, size, px, fee, liquidity, kind, realized_pnl, venue, venue_ref, ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'hyperliquid', ?, ?)`,
          id, this.fundId, String(f.oid), f.coin, side, sz, Number(f.px), Number(f.fee), f.crossed ? 'taker' : 'maker', kind, Number(f.closedPnl), String(f.tid), f.time,
        );
        this.hcs.enqueue('trades', 'fill', id, { agent: this.fundSlug, coin: f.coin, side, size: sz, px: Number(f.px), fee: Number(f.fee), kind, pnl: Number(f.closedPnl), venue: 'hyperliquid', network: config.HL_NETWORK, tid: f.tid, oid: f.oid });
        bus.publish({ type: 'fill', data: { id, agentId: this.fundId, agentSlug: this.fundSlug, coin: f.coin, side, size: sz, px: Number(f.px), kind, venue: 'hyperliquid', ts: f.time } });
      }
    });
  }

  private reject(code: string, message: string): OrderResult {
    return { ok: false, orderId: null, code, message };
  }

  async placeOrder(o: OrderInput): Promise<OrderResult> {
    const blocker = liveBlocker();
    if (blocker) return this.reject('live_off', `Live trading is off: ${blocker}`);
    await this.loadMeta();
    const coin = String(o.coin).toUpperCase();
    const m = this.meta.get(coin);
    if (!m) return this.reject('unknown_market', `${coin} is not listed on Hyperliquid ${config.HL_NETWORK}.`);
    if (!config.markets.includes(coin)) return this.reject('market_not_allowed', `The fund trades only ${config.markets.join(', ')}.`);
    if (!this.market.isFresh(coin)) return this.reject('stale_price', `Live ${coin} prices are unavailable; not trading on old data.`);
    if (config.KILL_SWITCH && !o.reduceOnly) return this.reject('halted', 'Kill switch is on: reduce-only orders only.');
    const mid = this.market.price(coin)!;
    const acct = await this.account();
    const pos = acct.positions.find((p) => p.coin === coin);
    let size = o.size !== undefined ? roundSize(o.size, m.szDecimals) : o.notionalUsd !== undefined ? roundSize(o.notionalUsd / mid, m.szDecimals) : o.reduceOnly && pos ? pos.size : 0;
    if (!(size > 0)) return this.reject('bad_size', 'Size rounds to zero.');
    const isBuy = o.side === 'buy';
    if (o.reduceOnly) {
      if (!pos || (pos.side === 'long') === isBuy) return this.reject('nothing_to_reduce', `No ${isBuy ? 'short' : 'long'} ${coin} position.`);
      size = Math.min(size, pos.size);
    }
    const notional = size * mid;
    const increasing = !o.reduceOnly && (!pos || (pos.side === 'long') === isBuy || size > pos.size);
    if (increasing) {
      if (notional < MIN_NOTIONAL_USD) return this.reject('below_min_notional', `Hyperliquid's minimum order is $${MIN_NOTIONAL_USD}.`);
      if (notional > config.FUND_MAX_ORDER_USD + 1e-9) return this.reject('over_order_limit', `Live orders are capped at $${config.FUND_MAX_ORDER_USD}; this one is $${notional.toFixed(2)}.`);
      if (acct.grossNotional + notional > config.FUND_MAX_GROSS_USD + 1e-9) return this.reject('over_gross_limit', `Gross exposure would reach $${(acct.grossNotional + notional).toFixed(2)}; the cap is $${config.FUND_MAX_GROSS_USD}.`);
      if (acct.dayPnl <= -config.FUND_DAILY_LOSS_USD) return this.reject('daily_loss_limit', `Down $${(-acct.dayPnl).toFixed(2)} today; the daily loss limit is $${config.FUND_DAILY_LOSS_USD}. Reduce-only until tomorrow (UTC).`);
    }
    const leverage = Math.min(Math.round(o.leverage ?? pos?.leverage ?? 2), config.FUND_MAX_LEVERAGE, m.maxLeverage);
    if (increasing && (!pos || pos.leverage !== leverage)) {
      const r = await this.exchange({ type: 'updateLeverage', asset: m.asset, isCross: true, leverage });
      if (r.status !== 'ok') return this.reject('leverage_failed', `Could not set ${leverage}x: ${JSON.stringify(r.response).slice(0, 160)}`);
    }
    const slip = Math.min(5, Math.max(0.05, o.maxSlippagePct ?? 1)) / 100;
    const px = o.type === 'limit' && o.limitPx ? roundPrice(o.limitPx, m.szDecimals) : roundPrice(isBuy ? mid * (1 + slip) : mid * (1 - slip), m.szDecimals);
    const tif: Tif = o.type === 'limit' ? 'Gtc' : 'Ioc';
    const action = orderAction([orderWire({ asset: m.asset, isBuy, px, sz: size, reduceOnly: !!o.reduceOnly, type: { limit: { tif } } })]);
    const orderId = newId('ord');
    let r: { status: string; response: unknown };
    try {
      r = await this.exchange(action);
    } catch (err) {
      return this.reject('exchange_error', (err as Error).message);
    }
    const statuses = (r.response as { data?: { statuses?: Record<string, { oid?: number; totalSz?: string; avgPx?: string } | string>[] } })?.data?.statuses ?? [];
    const st = statuses[0] ?? {};
    this.db.run(
      `INSERT INTO orders(id, agent_id, run_id, coin, side, type, size, limit_px, leverage, reduce_only, sl_px, tp_px, status, note, reason, created_at, closed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      orderId, this.fundId, o.runId ?? null, coin, o.side, o.type, size, px, leverage, o.reduceOnly ? 1 : 0, o.slPx ?? null, o.tpPx ?? null,
      r.status !== 'ok' || 'error' in st ? 'rejected' : 'resting' in st ? 'open' : 'filled', o.note?.slice(0, 280) ?? null,
      r.status !== 'ok' ? String(r.response).slice(0, 300) : 'error' in st ? String(st.error).slice(0, 300) : `hyperliquid ${JSON.stringify(st).slice(0, 200)}`, now(), 'resting' in st ? null : now(),
    );
    if (r.status !== 'ok') return this.reject('exchange_rejected', String(r.response).slice(0, 300));
    if ('error' in st) return this.reject('exchange_rejected', String(st.error).slice(0, 300));
    await new Promise((res) => setTimeout(res, 500));
    this.lastSync = 0;
    await this.syncFills().catch(() => undefined);
    if (!o.reduceOnly && (o.slPx || o.tpPx)) await this.setProtection(coin, o.slPx ?? undefined, o.tpPx ?? undefined).catch((err) => log.warn('protection after entry failed', err));
    const filled = 'filled' in st ? (st.filled as { totalSz: string; avgPx: string }) : null;
    return {
      ok: true,
      orderId,
      status: filled ? 'filled' : 'open',
      fills: [],
      message: filled ? `Hyperliquid filled ${filled.totalSz} ${coin} at ${filled.avgPx}.` : `Resting on Hyperliquid at ${px}.`,
    };
  }

  async cancelOrder(orderId: string) {
    await this.loadMeta();
    const orders = await this.info<HlOpenOrder[]>({ type: 'frontendOpenOrders', user: this.account_ });
    const o = orders.find((x) => String(x.oid) === orderId);
    if (!o) return false;
    const r = await this.exchange({ type: 'cancel', cancels: [{ a: this.meta.get(o.coin)!.asset, o: o.oid }] });
    return r.status === 'ok';
  }

  async cancelAll(coin?: string) {
    await this.loadMeta();
    const orders = (await this.info<HlOpenOrder[]>({ type: 'frontendOpenOrders', user: this.account_ })).filter((o) => (!coin || o.coin === coin) && !o.isPositionTpsl);
    if (!orders.length) return 0;
    const r = await this.exchange({ type: 'cancel', cancels: orders.map((o) => ({ a: this.meta.get(o.coin)!.asset, o: o.oid })) });
    return r.status === 'ok' ? orders.length : 0;
  }

  async closePosition(coin: string, fraction: number, runId: string | null, note?: string) {
    const acct = await this.account();
    const pos = acct.positions.find((p) => p.coin === coin.toUpperCase());
    if (!pos) return this.reject('no_position', `No open ${coin} position.`);
    await this.loadMeta();
    const m = this.meta.get(pos.coin)!;
    const size = fraction >= 1 ? pos.size : roundSize(pos.size * fraction, m.szDecimals);
    const res = await this.placeOrder({ coin: pos.coin, side: pos.side === 'long' ? 'sell' : 'buy', type: 'market', size, reduceOnly: true, maxSlippagePct: 2, runId, note });
    if (res.ok && fraction >= 1) await this.cancelTpsl(pos.coin).catch(() => undefined);
    return res;
  }

  private async cancelTpsl(coin: string) {
    const orders = (await this.info<HlOpenOrder[]>({ type: 'frontendOpenOrders', user: this.account_ })).filter((o) => o.coin === coin && o.isTrigger && o.reduceOnly);
    if (orders.length) await this.exchange({ type: 'cancel', cancels: orders.map((o) => ({ a: this.meta.get(o.coin)!.asset, o: o.oid })) });
  }

  async setProtection(coin: string, slPx: number | null | undefined, tpPx: number | null | undefined) {
    if (liveBlocker()) return { ok: false, message: `Live trading is off: ${liveBlocker()}` };
    await this.loadMeta();
    const c = coin.toUpperCase();
    const m = this.meta.get(c);
    const acct = await this.account();
    const pos = acct.positions.find((p) => p.coin === c);
    if (!m || !pos) return { ok: false, message: `No open ${c} position.` };
    const long = pos.side === 'long';
    const px = this.market.price(c) ?? pos.markPx;
    const sl = slPx === undefined ? pos.slPx : slPx;
    const tp = tpPx === undefined ? pos.tpPx : tpPx;
    if (sl != null && (long ? sl >= px : sl <= px)) return { ok: false, message: `Stop ${sl} must be ${long ? 'below' : 'above'} the price (${px}).` };
    if (tp != null && (long ? tp <= px : tp >= px)) return { ok: false, message: `Take-profit ${tp} must be ${long ? 'above' : 'below'} the price (${px}).` };
    await this.cancelTpsl(c);
    const wires: WireOrder[] = [];
    if (sl != null) wires.push(orderWire({ asset: m.asset, isBuy: !long, px: roundPrice(sl, m.szDecimals), sz: pos.size, reduceOnly: true, type: { trigger: { isMarket: true, triggerPx: roundPrice(sl, m.szDecimals), tpsl: 'sl' } } }));
    if (tp != null) wires.push(orderWire({ asset: m.asset, isBuy: !long, px: roundPrice(tp, m.szDecimals), sz: pos.size, reduceOnly: true, type: { trigger: { isMarket: true, triggerPx: roundPrice(tp, m.szDecimals), tpsl: 'tp' } } }));
    if (!wires.length) return { ok: true, message: `${c}: protection removed.` };
    const r = await this.exchange(orderAction(wires));
    return r.status === 'ok' ? { ok: true, message: `${c} stop ${sl ?? 'none'}, take-profit ${tp ?? 'none'} on Hyperliquid.` } : { ok: false, message: JSON.stringify(r.response).slice(0, 200) };
  }
}

export { toHex };
