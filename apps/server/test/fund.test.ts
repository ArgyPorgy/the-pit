// The house fund trades real money only: without live credentials it waits, with no paper book.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Agents } from '../src/agents';
import { openDb } from '../src/db';
import { Fund } from '../src/fund';
import { Hcs } from '../src/hcs';
import { ModelCatalog } from '../src/llm';
import { type Book, MarketData } from '../src/market';
import { PaperEngine } from '../src/paper';
import type { AgentRow } from '../src/tools';
import { Weights } from '../src/weights';

class StubMarket extends MarketData {
  constructor() {
    super('http://127.0.0.1:9');
    this.info.set('BTC', { coin: 'BTC', assetId: 0, szDecimals: 5, maxLeverage: 40, mid: 100_000, mark: 100_000, oracle: 100_000, funding: 0, openInterest: 1, prevDayPx: 100_000, dayNtlVlm: 1, premium: 0, updatedAt: Date.now() });
  }
  override async book(coin: string): Promise<Book> {
    const mid = this.price(coin)!;
    const lv = (sign: 1 | -1) => Array.from({ length: 20 }, (_, i) => ({ px: mid + sign * (i + 1), sz: 10, n: 1 }));
    return { coin, time: Date.now(), bids: lv(-1), asks: lv(1) };
  }
}

function setup() {
  const db = openDb(mkdtempSync(join(tmpdir(), 'pit-fund-')));
  const market = new StubMarket();
  const hcs = new Hcs(db);
  const paper = new PaperEngine(db, market, hcs);
  const fund = new Fund(db, market, paper, hcs, new ModelCatalog(), new Weights(db, paper));
  const agents = { fund: null } as unknown as Agents;
  return { db, paper, fund, agents };
}

describe('house fund', () => {
  it('waits for live credentials instead of trading paper', async () => {
    const { db, paper, fund, agents } = setup();
    fund.ensure(agents);
    const row = db.get<AgentRow>("SELECT * FROM agents WHERE kind = 'fund'")!;
    expect(fund.mode).toBe('waiting');
    expect(row.status).toBe('paused');
    expect(row.status_note).toMatch(/^Waiting for configuration: it trades real money only, and FUND_LIVE is off/);
    expect(paper.account(row.id)).toBeNull();
    expect(() => fund.venue()).toThrow(/real money only/);
    const status = await fund.status();
    expect(status).toMatchObject({ mode: 'waiting', account: null, accountError: null, limits: { venue: 'hyperliquid' } });
    expect(status.blocker).toMatch(/real money only/);
  });

  it('closes a paper book left over from an older version', async () => {
    const { db, paper, fund, agents } = setup();
    db.run(
      `INSERT INTO agents(id, slug, name, kind, owner_address, model, protocol, strategy, strategy_hash, strategy_public, markets, max_leverage, interval_min, status, created_at)
       VALUES ('fnd_old', 'pit-boss', 'Pit Boss', 'fund', '0x0000000000000000000000000000000000000000', 'm', 'chat-completions', 's', 'h', 1, '["BTC"]', 3, 30, 'running', ?)`,
      Date.now(),
    );
    paper.openAccount('fnd_old', 100_000);
    const r = await paper.placeOrder('fnd_old', { coin: 'BTC', side: 'buy', type: 'limit', limitPx: 90_000, notionalUsd: 10_000, leverage: 2 });
    expect(r.ok).toBe(true);
    expect(paper.account('fnd_old')!.openOrders).toHaveLength(1);

    fund.ensure(agents);
    await new Promise((res) => setTimeout(res, 20));
    expect(paper.account('fnd_old')!.openOrders).toHaveLength(0);
    expect(paper.external.has('fnd_old')).toBe(true);
    expect(db.get<AgentRow>("SELECT * FROM agents WHERE id = 'fnd_old'")!.status).toBe('paused');
  });
});
