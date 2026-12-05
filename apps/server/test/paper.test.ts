// The paper perps engine against a stub order book: no network, deterministic prices.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { type Db, openDb } from '../src/db';
import { Hcs } from '../src/hcs';
import { type Book, MarketData, type MarketInfo } from '../src/market';
import { applyToPosition, liquidationPrice, PaperEngine } from '../src/paper';

const TAKER = 0.00045;
const MAKER = 0.00015;

/** Market data with fixed prices and a synthetic book: two thin levels, then deep ones, $1 apart. */
class StubMarket extends MarketData {
  constructor() {
    super('http://127.0.0.1:9');
    this.add('BTC', 5, 40, 100_000);
    this.add('ETH', 4, 25, 4_000);
    this.add('SOL', 2, 20, 200);
  }
  add(coin: string, szDecimals: number, maxLeverage: number, mid: number) {
    const m: MarketInfo = { coin, assetId: this.info.size, szDecimals, maxLeverage, mid, mark: mid, oracle: mid, funding: 0.0000125, openInterest: 1, prevDayPx: mid, dayNtlVlm: 1, premium: 0, updatedAt: Date.now() };
    this.info.set(coin, m);
  }
  setMid(coin: string, mid: number) {
    const m = this.info.get(coin)!;
    this.info.set(coin, { ...m, mid, mark: mid, updatedAt: Date.now() });
  }
  override async book(coin: string): Promise<Book> {
    const mid = this.price(coin)!;
    const lv = (sign: 1 | -1) => Array.from({ length: 20 }, (_, i) => ({ px: mid + sign * (i + 1), sz: i < 2 ? 0.1 : 10, n: 1 }));
    return { coin, time: Date.now(), bids: lv(-1), asks: lv(1) };
  }
  override async settledFunding(): Promise<number | null> {
    return null;
  }
}

function setup(maxLeverage = 5) {
  const db: Db = openDb(mkdtempSync(join(tmpdir(), 'pit-paper-')));
  const market = new StubMarket();
  const hcs = new Hcs(db);
  const paper = new PaperEngine(db, market, hcs);
  const id = 'agt_test01';
  db.run(
    `INSERT INTO agents(id, slug, name, kind, owner_address, model, protocol, strategy, strategy_hash, strategy_public, key_enc, key_hint, markets, max_leverage, interval_min, status, status_note, next_run_at, created_at)
     VALUES (?, 'tester', 'Tester', 'user', '0x0000000000000000000000000000000000000001', 'm', 'messages', 's', 'h', 1, NULL, NULL, ?, ?, 15, 'paused', NULL, NULL, ?)`,
    id, JSON.stringify(['BTC', 'ETH']), maxLeverage, Date.now(),
  );
  paper.openAccount(id, 100_000);
  const position = (coin: string) => paper.account(id)!.positions.find((p) => p.coin === coin);
  return { db, market, hcs, paper, id, position };
}

const until = async (cond: () => boolean, ms = 2000) => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
};

describe('paper engine: orders', () => {
  it('fills a market order by walking the live book, with taker fees', async () => {
    const { paper, id, position, hcs } = setup();
    const r = await paper.placeOrder(id, { coin: 'BTC', side: 'buy', type: 'market', notionalUsd: 20_000, leverage: 3 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    // 0.2 BTC: 0.1 at 100,001 and 0.1 at 100,002.
    expect(r.fills[0]!.size).toBe(0.2);
    expect(r.fills[0]!.px).toBeCloseTo(100_001.5, 6);
    expect(r.fills[0]!.fee).toBeCloseTo(0.2 * 100_001.5 * TAKER, 9);
    const p = position('BTC')!;
    expect(p.size).toBe(0.2);
    expect(p.entryPx).toBeCloseTo(100_001.5, 6);
    const acct = paper.account(id)!;
    expect(acct.cash).toBeCloseTo(100_000 - r.fills[0]!.fee, 6);
    expect(acct.marginUsed).toBeCloseTo((0.2 * 100_000) / 3, 6);
    expect(hcs.verifyChain('trades')).toMatchObject({ ok: true, count: 1 });
  });

  it('rejects what Hyperliquid would reject, and records the rejection', async () => {
    const { paper, id, db } = setup();
    const cases: [Parameters<PaperEngine['placeOrder']>[1], string][] = [
      [{ coin: 'BTC', side: 'buy', type: 'market', notionalUsd: 5 }, 'below_min_notional'],
      [{ coin: 'SOL', side: 'buy', type: 'market', notionalUsd: 1_000 }, 'market_not_allowed'],
      [{ coin: 'DOGE', side: 'buy', type: 'market', notionalUsd: 1_000 }, 'unknown_market'],
      [{ coin: 'BTC', side: 'buy', type: 'market', notionalUsd: 1_000, leverage: 10 }, 'leverage_too_high'],
      [{ coin: 'BTC', side: 'buy', type: 'market', notionalUsd: 600_000, leverage: 5 }, 'insufficient_margin'],
      [{ coin: 'BTC', side: 'buy', type: 'market', notionalUsd: 1_000, slPx: 101_000 }, 'bad_stop'],
      [{ coin: 'BTC', side: 'sell', type: 'market', notionalUsd: 1_000, tpPx: 101_000 }, 'bad_take_profit'],
      [{ coin: 'BTC', side: 'sell', type: 'market', size: 0.01, reduceOnly: true }, 'nothing_to_reduce'],
      [{ coin: 'BTC', side: 'buy', type: 'market', size: 0.000001 }, 'size_too_small'],
      [{ coin: 'BTC', side: 'buy', type: 'limit', size: 0.01, limitPx: 10_000 }, 'price_too_far'],
    ];
    for (const [order, code] of cases) {
      const r = await paper.placeOrder(id, order);
      expect(r.ok, code).toBe(false);
      if (!r.ok) expect(r.code).toBe(code);
    }
    expect(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM orders WHERE status = 'rejected'")!.n).toBe(cases.length);
    expect(paper.account(id)!.positions).toHaveLength(0);
    expect(paper.account(id)!.cash).toBe(100_000);
  });

  it('refuses to trade on stale prices', async () => {
    const { paper, id, market } = setup();
    const m = market.info.get('BTC')!;
    market.info.set('BTC', { ...m, updatedAt: Date.now() - 60_000 });
    const r = await paper.placeOrder(id, { coin: 'BTC', side: 'buy', type: 'market', notionalUsd: 1_000 });
    expect(r.ok ? 'ok' : r.code).toBe('stale_price');
  });

  it('rests a limit order, locks its margin, and fills it as maker when price trades through', async () => {
    const { paper, id, market, position, db } = setup();
    const r = await paper.placeOrder(id, { coin: 'BTC', side: 'buy', type: 'limit', size: 0.1, limitPx: 99_000, leverage: 2 });
    expect(r.ok && r.status).toBe('open');
    expect(paper.account(id)!.orderMargin).toBeCloseTo((0.1 * 99_000) / 2, 6);

    paper.onTick(); // price has not reached the limit
    expect(position('BTC')).toBeUndefined();

    market.setMid('BTC', 98_950);
    paper.onTick();
    const p = position('BTC')!;
    expect(p.size).toBe(0.1);
    expect(p.entryPx).toBe(99_000);
    const fill = db.get<{ liquidity: string; fee: number; px: number }>('SELECT liquidity, fee, px FROM fills WHERE agent_id = ?', id)!;
    expect(fill.liquidity).toBe('maker');
    expect(fill.fee).toBeCloseTo(0.1 * 99_000 * MAKER, 9);
    expect(paper.account(id)!.orderMargin).toBe(0);
  });

  it('cancels open orders', async () => {
    const { paper, id } = setup();
    await paper.placeOrder(id, { coin: 'ETH', side: 'sell', type: 'limit', size: 1, limitPx: 4_100 });
    await paper.placeOrder(id, { coin: 'BTC', side: 'buy', type: 'limit', size: 0.01, limitPx: 95_000 });
    expect(paper.cancelAll(id, 'ETH')).toBe(1);
    expect(paper.account(id)!.openOrders).toHaveLength(1);
    expect(paper.cancelAll(id)).toBe(1);
    expect(paper.account(id)!.openOrders).toHaveLength(0);
  });
});

describe('paper engine: positions', () => {
  it('realizes P&L when a position is reduced and closed', async () => {
    const { paper, id, market, position, db } = setup();
    await paper.placeOrder(id, { coin: 'BTC', side: 'buy', type: 'market', size: 0.2, leverage: 2 });
    const entry = position('BTC')!.entryPx;
    market.setMid('BTC', 101_000);

    const half = await paper.closePosition(id, 'BTC', 0.5);
    expect(half.ok).toBe(true);
    expect(position('BTC')!.size).toBe(0.1);
    // Bids: 0.1 at 100,999.
    const r1 = db.get<{ realized_pnl: number; kind: string }>("SELECT realized_pnl, kind FROM fills WHERE agent_id = ? AND side = 'sell'", id)!;
    expect(r1.kind).toBe('reduce');
    expect(r1.realized_pnl).toBeCloseTo(0.1 * (100_999 - entry), 6);

    await paper.closePosition(id, 'BTC', 1);
    expect(position('BTC')).toBeUndefined();
    const acct = paper.account(id)!;
    expect(acct.trades).toBe(2);
    expect(acct.wins).toBe(2);
    const fees = db.get<{ f: number }>('SELECT SUM(fee) AS f FROM fills WHERE agent_id = ?', id)!.f;
    expect(acct.cash).toBeCloseTo(100_000 + acct.realizedPnl - fees, 6);
    expect(acct.equity).toBeCloseTo(acct.cash, 6);
  });

  it('flips a position in one fill', async () => {
    const { paper, id, position } = setup();
    await paper.placeOrder(id, { coin: 'ETH', side: 'buy', type: 'market', size: 1 });
    const r = await paper.placeOrder(id, { coin: 'ETH', side: 'sell', type: 'market', size: 1.5 });
    expect(r.ok && r.fills[0]!.kind).toBe('flip');
    expect(position('ETH')!.signedSize).toBe(-0.5);
  });

  it('triggers a stop-loss on the live price and closes against the book', async () => {
    const { paper, id, market, position, db } = setup();
    const r = await paper.placeOrder(id, { coin: 'BTC', side: 'buy', type: 'market', size: 0.1, slPx: 99_000, tpPx: 103_000 });
    expect(r.ok).toBe(true);
    expect(position('BTC')!.slPx).toBe(99_000);

    market.setMid('BTC', 98_900);
    paper.onTick();
    await until(() => position('BTC') === undefined);
    const stop = db.get<{ kind: string; realized_pnl: number; px: number }>("SELECT kind, realized_pnl, px FROM fills WHERE agent_id = ? AND side = 'sell'", id)!;
    expect(stop.kind).toBe('stop');
    expect(stop.px).toBeCloseTo(98_899, 6);
    expect(stop.realized_pnl).toBeLessThan(0);
    expect(paper.account(id)!.wins).toBe(0);
  });

  it('takes profit', async () => {
    const { paper, id, market, position, db } = setup();
    await paper.placeOrder(id, { coin: 'ETH', side: 'sell', type: 'market', size: 2, tpPx: 3_800 });
    market.setMid('ETH', 3_790);
    paper.onTick();
    await until(() => position('ETH') === undefined);
    expect(db.get<{ kind: string }>("SELECT kind FROM fills WHERE agent_id = ? AND side = 'buy'", id)!.kind).toBe('take_profit');
    expect(paper.account(id)!.pnl).toBeGreaterThan(0);
  });

  it('liquidates on the mark when equity falls under maintenance margin', async () => {
    const { paper, id, market, position, db } = setup(40);
    await paper.placeOrder(id, { coin: 'BTC', side: 'buy', type: 'market', size: 30, leverage: 40 });
    const liq = paper.account(id)!.positions[0]!.liqPx!;
    expect(liq).toBeGreaterThan(96_000);
    expect(liq).toBeLessThan(100_000);
    market.setMid('BTC', Math.floor(liq) - 5);
    paper.onTick();
    await until(() => position('BTC') === undefined);
    expect(db.get<{ kind: string }>("SELECT kind FROM fills WHERE agent_id = ? AND side = 'sell'", id)!.kind).toBe('liquidation');
    expect(paper.account(id)!.liquidations).toBe(1);
  });
});

describe('position math', () => {
  it('handles open, add, reduce, close and flip', () => {
    expect(applyToPosition(null, 1, 100, 4)).toMatchObject({ size: 1, entry: 100, kind: 'open' });
    expect(applyToPosition({ size: 1, entry: 100 }, 1, 110, 4)).toMatchObject({ size: 2, entry: 105, kind: 'add', realized: 0 });
    expect(applyToPosition({ size: 2, entry: 100 }, -0.5, 120, 4)).toMatchObject({ size: 1.5, entry: 100, kind: 'reduce', realized: 10, closedQty: 0.5 });
    expect(applyToPosition({ size: -1, entry: 100 }, 1, 90, 4)).toMatchObject({ size: 0, kind: 'close', realized: 10 });
    expect(applyToPosition({ size: 1, entry: 100 }, -3, 95, 4)).toMatchObject({ size: -2, entry: 95, kind: 'flip', realized: -5 });
  });

  it('puts the liquidation price where equity equals maintenance margin', () => {
    const mmr = 1 / (2 * 40);
    // Long 1 at entry 100 with $10 of equity and no other positions.
    const p = liquidationPrice(1, 100, 10, 100 * mmr, mmr)!;
    expect(10 + (p - 100)).toBeCloseTo(p * mmr, 9);
    // Short: the price rises to it.
    const s = liquidationPrice(-1, 100, 10, 100 * mmr, mmr)!;
    expect(s).toBeGreaterThan(100);
    expect(10 - (s - 100)).toBeCloseTo(s * mmr, 9);
    expect(liquidationPrice(0, 100, 10, 0, mmr)).toBeNull();
  });
});
