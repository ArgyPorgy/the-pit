// Pit Boss buys an input from another team's agent over x402 on Hedera: Vouch's verified news
// sentiment signal (3 headline feeds, 3 models, 2-of-3 quorum). It pays from The Pit's own Hedera
// account, the same account that earns entry fees and signal sales, so income and costs share one
// ledger on HashScan. Spending is capped per day, results are cached, and every purchase is booked
// as an expense and recorded on the Hedera `fund` topic.
import { fetchWithPayment, type PaymentSigner } from '@pit/sdk';
import type { Db } from './db';
import type { Hcs } from './hcs';
import type { Payments } from './payments';
import { config } from './config';
import { logger, newId, now } from './util';

const log = logger('paidsignal');

export const SIGNAL_ASSETS = ['BTC', 'HBAR'] as const;
export type SignalAsset = (typeof SIGNAL_ASSETS)[number];

export interface SignalPurchase {
  asset: SignalAsset;
  fresh: boolean;
  signal: unknown;
  costUsd: number;
  tx: string | null;
  boughtAt: number;
  seller: string;
}

const dayStart = () => Date.parse(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`);

export class PaidSignal {
  private cache = new Map<SignalAsset, SignalPurchase>();
  private inflight = new Map<SignalAsset, Promise<SignalPurchase>>();

  constructor(
    private db: Db,
    private hcs: Hcs,
    private payments: Payments | null,
  ) {}

  /** Why Pit Boss can't buy right now, or null. */
  get blocker(): string | null {
    if (!config.FUND_SIGNAL_URL) return 'no paid signal is configured';
    if (!this.payments || config.payments.local) return 'x402 payments on Hedera are off';
    if (!config.HEDERA_OPERATOR_ID || !config.HEDERA_OPERATOR_KEY) return 'the Hedera account is not configured';
    return null;
  }

  get enabled() {
    return this.blocker === null;
  }

  spentTodayUsd(): number {
    return -this.db.get<{ s: number }>("SELECT COALESCE(SUM(amount_usd), 0) AS s FROM ledger_entries WHERE category = 'x402_data' AND ts >= ?", dayStart())!.s;
  }

  stats() {
    const all = this.db.get<{ s: number; n: number }>("SELECT COALESCE(SUM(amount_usd), 0) AS s, COUNT(*) AS n FROM ledger_entries WHERE category = 'x402_data'")!;
    const last = this.db.get<{ ts: number; ref: string | null }>("SELECT ts, ref FROM ledger_entries WHERE category = 'x402_data' ORDER BY ts DESC LIMIT 1");
    return {
      enabled: this.enabled,
      blocker: this.blocker,
      seller: config.FUND_SIGNAL_URL,
      payer: config.HEDERA_OPERATOR_ID ?? null,
      spentUsd: -all.s,
      purchases: all.n,
      spentTodayUsd: this.spentTodayUsd(),
      dailyCapUsd: config.FUND_SIGNAL_DAILY_USD,
      last: last ? { at: last.ts, tx: last.ref, url: last.ref ? hashscanTx(last.ref) : null } : null,
    };
  }

  /** Returns a cached signal if it is recent; otherwise pays for a fresh one. */
  async get(asset: SignalAsset, agentId: string, runId: string): Promise<SignalPurchase> {
    const cached = this.cache.get(asset);
    if (cached && now() - cached.boughtAt < config.FUND_SIGNAL_CACHE_MIN * 60_000) return { ...cached, fresh: false };
    const pending = this.inflight.get(asset);
    if (pending) return pending;
    const p = this.buy(asset, agentId, runId).finally(() => this.inflight.delete(asset));
    this.inflight.set(asset, p);
    return p;
  }

  private async buy(asset: SignalAsset, agentId: string, runId: string): Promise<SignalPurchase> {
    const why = this.blocker;
    if (why) throw new Error(why);
    const maxAtomic = this.payments!.usdToAtomic(config.FUND_SIGNAL_MAX_USD);
    if (this.spentTodayUsd() + config.FUND_SIGNAL_MAX_USD > config.FUND_SIGNAL_DAILY_USD + 1e-9) {
      throw new Error(`today's budget for paid data ($${config.FUND_SIGNAL_DAILY_USD}) is spent`);
    }
    // Only pay in the asset our books are kept in (USDC), never in whatever else a seller lists.
    const base = this.payments!.rail.signer();
    const signer: PaymentSigner = {
      network: base.network,
      address: base.address,
      sign: (req) => {
        if (req.asset !== config.payments.asset) throw new Error(`the seller asked for ${req.asset}, not ${config.payments.asset}`);
        return base.sign(req);
      },
    };
    const url = `${config.FUND_SIGNAL_URL}?asset=${asset}`;
    const { response, paid, settlement } = await fetchWithPayment(url, { method: 'GET', redirect: 'error', headers: { accept: 'application/json' } }, signer, { maxAmount: maxAtomic, timeoutMs: 30_000 });
    const text = (await response.text()).slice(0, 16 * 1024);
    if (!response.ok) throw new Error(`the seller answered ${response.status}${text ? `: ${text.slice(0, 160)}` : ''}`);
    let signal: unknown;
    try {
      signal = JSON.parse(text);
    } catch {
      signal = text;
    }
    const at = now();
    const tx = settlement?.success ? settlement.transaction : null;
    const costUsd = paid ? this.payments!.atomicToUsd(paid.amount) : 0;
    if (paid) {
      const id = newId('payo');
      this.db.tx(() => {
        this.db.run(
          `INSERT INTO payments(id, direction, network, payer, payee, amount_atomic, asset, purpose, ref, agent_id, status, tx, created_at)
           VALUES (?, 'out', ?, ?, ?, ?, ?, 'fund_signal', ?, ?, ?, ?, ?)`,
          id, paid.network, signer.address, paid.payTo, paid.amount, paid.asset, runId, agentId, tx ? 'settled' : 'unconfirmed', tx, at,
        );
        this.db.run("INSERT INTO ledger_entries(id, ts, kind, category, amount_usd, note, ref) VALUES (?, ?, 'expense', 'x402_data', ?, ?, ?)", newId('led'), at, -costUsd, `${asset} news signal from ${new URL(url).host}`, tx);
        this.hcs.enqueue('fund', 'payment', id, { event: 'x402_purchase', agent: agentId, run: runId, seller: config.FUND_SIGNAL_URL, asset, payTo: paid.payTo, token: paid.asset, amount: paid.amount, usd: costUsd, tx });
      });
      log.info('bought a paid signal', { asset, usd: costUsd, tx });
    }
    const purchase: SignalPurchase = { asset, fresh: true, signal, costUsd, tx, boughtAt: at, seller: config.FUND_SIGNAL_URL! };
    this.cache.set(asset, purchase);
    return purchase;
  }
}

export function hashscanTx(tx: string) {
  // Hedera transaction ids look like 0.0.123@1700000000.123456789; HashScan wants them as is.
  return `https://hashscan.io/${config.HEDERA_NETWORK}/transaction/${encodeURIComponent(tx)}`;
}
