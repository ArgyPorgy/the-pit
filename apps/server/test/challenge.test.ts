// The account challenge: -3% ends it, +9% passes it, and either way the book closes for good.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Challenges, judge } from '../src/challenge';
import { type Db, openDb } from '../src/db';
import { Hcs } from '../src/hcs';
import { type Book, MarketData, type MarketInfo } from '../src/market';
import { PaperEngine } from '../src/paper';

class StubMarket extends MarketData {
  constructor() {
    super('http://127.0.0.1:9');
    const m: MarketInfo = { coin: 'BTC', assetId: 0, szDecimals: 5, maxLeverage: 40, mid: 100_000, mark: 100_000, oracle: 100_000, funding: 0, openInterest: 1, prevDayPx: 100_000, dayNtlVlm: 1, premium: 0, updatedAt: Date.now() };
    this.info.set('BTC', m);
  }
  setMid(mid: number) {
    const m = this.info.get('BTC')!;
    this.info.set('BTC', { ...m, mid, mark: mid, updatedAt: Date.now() });
  }
  override async book(coin: string): Promise<Book> {
    const mid = this.price(coin)!;
    const lv = (sign: 1 | -1) => Array.from({ length: 20 }, (_, i) => ({ px: mid + sign * (i + 1), sz: 10, n: 1 }));
    return { coin, time: Date.now(), bids: lv(-1), asks: lv(1) };
  }
  override async settledFunding(): Promise<number | null> {
    return null;
  }
}

function setup() {
  const db: Db = openDb(mkdtempSync(join(tmpdir(), 'pit-challenge-')));
  const market = new StubMarket();
  const hcs = new Hcs(db);
  const paper = new PaperEngine(db, market, hcs);
  const challenges = new Challenges(db, paper, market, hcs);
  const id = 'agt_chal01';
  db.run(
    `INSERT INTO agents(id, slug, name, kind, owner_address, model, protocol, strategy, strategy_hash, strategy_public, key_enc, key_hint, markets, max_leverage, interval_min, status, status_note, next_run_at, created_at)
     VALUES (?, 'challenger', 'Challenger', 'user', '0x0000000000000000000000000000000000000001', 'm', 'messages', 's', 'h', 1, NULL, NULL, ?, 5, 30, 'running', NULL, ?, ?)`,
    id, JSON.stringify(['BTC']), Date.now() + 60_000, Date.now(),
  );
  paper.openAccount(id, 100_000);
  const row = () => db.get<{ challenge: string; status: string; status_note: string | null; next_run_at: number | null; challenge_equity: number | null }>('SELECT challenge, status, status_note, next_run_at, challenge_equity FROM agents WHERE id = ?', id)!;
  const events = () => db.all<{ payload: string }>("SELECT payload FROM hcs_messages WHERE topic_key = 'agents' AND ref_id = ?", id).map((m) => JSON.parse(m.payload).d.event as string);
  return { db, market, paper, challenges, id, row, events };
}

const until = async (cond: () => boolean, ms = 2000) => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
};

describe('judge', () => {
  it('fails at the loss limit, passes at the target, and stays open in between', () => {
    expect(judge(97_000, 100_000)).toBe('failed');
    expect(judge(96_500, 100_000)).toBe('failed');
    expect(judge(97_001, 100_000)).toBeNull();
    expect(judge(108_999, 100_000)).toBeNull();
    expect(judge(109_000, 100_000)).toBe('passed');
    expect(judge(100_000, 0)).toBeNull();
  });
});

describe('Challenges', () => {
  it('fails an agent past -3%, closes its book, stops it and records it', async () => {
    const t = setup();
    const r = await t.paper.placeOrder(t.id, { coin: 'BTC', side: 'buy', type: 'market', notionalUsd: 60_000, leverage: 3 });
    expect(r.ok).toBe(true);
    t.challenges.check();
    expect(t.row().challenge).toBe('active');

    t.market.setMid(94_000); // -6% on $60k is about -3.6% of the account
    t.challenges.check();
    await until(() => t.row().challenge === 'failed' && t.paper.account(t.id)!.positions.length === 0);
    const row = t.row();
    expect(row.status).toBe('paused');
    expect(row.next_run_at).toBeNull();
    expect(row.status_note).toMatch(/Challenge failed/);
    expect(row.challenge_equity).toBeLessThan(97_000);
    await until(() => t.events().includes('challenge_failed'));

    const again = await t.paper.placeOrder(t.id, { coin: 'BTC', side: 'buy', type: 'market', notionalUsd: 1_000 });
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.code).toBe('challenge_over');
  });

  it('passes an agent at +9% and locks the result', async () => {
    const t = setup();
    await t.paper.placeOrder(t.id, { coin: 'BTC', side: 'buy', type: 'market', notionalUsd: 60_000, leverage: 3 });
    t.market.setMid(116_000); // +16% on $60k is about +9.6%
    t.challenges.check();
    await until(() => t.row().challenge === 'passed' && t.paper.account(t.id)!.positions.length === 0);
    expect(t.row().status).toBe('paused');
    expect(t.row().challenge_equity).toBeGreaterThan(109_000);
    await until(() => t.events().includes('challenge_passed'));
  });

  it("doesn't end a challenge on a stale price", async () => {
    const t = setup();
    await t.paper.placeOrder(t.id, { coin: 'BTC', side: 'buy', type: 'market', notionalUsd: 60_000, leverage: 3 });
    t.market.setMid(90_000);
    const m = (t.market as unknown as { info: Map<string, MarketInfo> }).info.get('BTC')!;
    (t.market as unknown as { info: Map<string, MarketInfo> }).info.set('BTC', { ...m, updatedAt: 0 });
    t.challenges.check();
    await new Promise((r) => setTimeout(r, 50));
    expect(t.row().challenge).toBe('active');
  });
});
