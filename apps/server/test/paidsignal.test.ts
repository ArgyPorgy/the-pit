// Pit Boss buying an input over x402: pays once, books the expense and the HCS record, reuses a
// recent result for free, refuses other assets and stops at the daily budget.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { encodeHeader, HEADER_PAYMENT_REQUIRED, HEADER_PAYMENT_RESPONSE } from '@pit/core';
import { config } from '../src/config';
import { openDb } from '../src/db';
import { Hcs } from '../src/hcs';
import { PaidSignal } from '../src/paidsignal';
import type { Payments } from '../src/payments';

class Ready extends PaidSignal {
  override get blocker() {
    return null;
  }
}

const usdc = config.payments.asset;
const fakePayments = {
  usdToAtomic: (usd: number) => BigInt(Math.round(usd * 1e6)),
  atomicToUsd: (a: bigint | string) => Number(BigInt(a)) / 1e6,
  rail: { signer: () => ({ network: 'hedera:mainnet', address: '0.0.10978546', sign: async (req: unknown) => ({ x402Version: 2, accepted: req, payload: { transaction: 'AA==' } }) }) },
} as unknown as Payments;

function seller(asset = usdc, amount = '3000') {
  const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
    const paid = new Headers(init?.headers).get('payment-signature');
    if (!paid) {
      const req = { x402Version: 2, resource: { url: 'x' }, accepts: [{ scheme: 'exact', network: 'hedera:mainnet', amount, asset, payTo: '0.0.10976861', maxTimeoutSeconds: 300, extra: { feePayer: '0.0.10571514' } }] };
      return new Response('{"error":"Payment required"}', { status: 402, headers: { [HEADER_PAYMENT_REQUIRED]: encodeHeader(req) } });
    }
    return new Response(JSON.stringify({ asset: 'BTC', sentiment: 0.4, quorum: '2/3' }), { status: 200, headers: { [HEADER_PAYMENT_RESPONSE]: encodeHeader({ success: true, transaction: '0.0.10571514@1796000000.000000001', network: 'hedera:mainnet' }) } });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function setup() {
  const db = openDb(mkdtempSync(join(tmpdir(), 'pit-signal-')));
  const hcs = new Hcs(db);
  return { db, s: new Ready(db, hcs, fakePayments) };
}

afterEach(() => vi.unstubAllGlobals());

describe('PaidSignal', () => {
  it('is off without Hedera payments', () => {
    const db = openDb(mkdtempSync(join(tmpdir(), 'pit-signal-')));
    const s = new PaidSignal(db, new Hcs(db), null);
    expect(s.enabled).toBe(false);
    expect(s.blocker).toBeTruthy();
  });

  it('pays once, books the expense and the HCS record, then reuses the result', async () => {
    const { db, s } = setup();
    const f = seller();
    const a = await s.get('BTC', 'fnd_1', 'run_1');
    expect(a.fresh).toBe(true);
    expect(a.costUsd).toBeCloseTo(0.003);
    expect(a.signal).toMatchObject({ sentiment: 0.4 });
    expect(f).toHaveBeenCalledTimes(2);
    const b = await s.get('BTC', 'fnd_1', 'run_2');
    expect(b.fresh).toBe(false);
    expect(f).toHaveBeenCalledTimes(2);
    expect(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM payments WHERE purpose = 'fund_signal' AND status = 'settled'")!.n).toBe(1);
    expect(s.stats()).toMatchObject({ purchases: 1, last: { tx: '0.0.10571514@1796000000.000000001' } });
    expect(s.stats().spentUsd).toBeCloseTo(0.003);
    const ev = db.get<{ payload: string }>("SELECT payload FROM hcs_messages WHERE topic_key = 'fund' AND ref_type = 'payment'");
    expect(JSON.parse(ev!.payload).d).toMatchObject({ event: 'x402_purchase', amount: '3000', payTo: '0.0.10976861' });
  });

  it('refuses to pay in another asset', async () => {
    const { s } = setup();
    seller('0.0.999999', '3000');
    await expect(s.get('HBAR', 'fnd_1', 'run_1')).rejects.toThrow(/not/);
  });

  it('stops at the daily budget', async () => {
    const { db, s } = setup();
    seller();
    db.run("INSERT INTO ledger_entries(id, ts, kind, category, amount_usd, note, ref) VALUES ('led_x', ?, 'expense', 'x402_data', ?, 'x', null)", Date.now(), -config.FUND_SIGNAL_DAILY_USD);
    await expect(s.get('BTC', 'fnd_1', 'run_1')).rejects.toThrow(/budget/);
  });
});
