import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { resolve } from 'node:path';

type Param = string | number | bigint | null | Uint8Array;
type Params = Param[] | [Record<string, Param>];

/**
 * Thin, synchronous SQLite layer (node:sqlite). Every state change in the engine happens inside
 * `tx()`, which is synchronous on purpose: no network I/O can interleave with a half-applied
 * transaction, so a crash or an exception always leaves the books consistent.
 */
export class Db {
  readonly raw: DatabaseSync;
  private stmts = new Map<string, StatementSync>();
  private depth = 0;

  close() {
    this.stmts.clear();
    if (this.raw.isOpen) this.raw.close();
  }

  constructor(path: string) {
    this.raw = new DatabaseSync(path);
    this.raw.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
    `);
  }

  private stmt(sql: string): StatementSync {
    let s = this.stmts.get(sql);
    if (!s) {
      s = this.raw.prepare(sql);
      this.stmts.set(sql, s);
    }
    return s;
  }

  run(sql: string, ...params: Params) {
    return this.stmt(sql).run(...(params as Param[]));
  }

  get<T = Record<string, unknown>>(sql: string, ...params: Params): T | undefined {
    return this.stmt(sql).get(...(params as Param[])) as T | undefined;
  }

  all<T = Record<string, unknown>>(sql: string, ...params: Params): T[] {
    return this.stmt(sql).all(...(params as Param[])) as T[];
  }

  exec(sql: string) {
    this.raw.exec(sql);
  }

  tx<T>(fn: () => T): T {
    const sp = `sp${this.depth}`;
    this.raw.exec(this.depth === 0 ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${sp}`);
    this.depth++;
    try {
      const out = fn();
      if (out instanceof Promise) throw new Error('Db.tx callback must be synchronous');
      this.depth--;
      this.raw.exec(this.depth === 0 ? 'COMMIT' : `RELEASE ${sp}`);
      return out;
    } catch (err) {
      this.depth--;
      this.raw.exec(this.depth === 0 ? 'ROLLBACK' : `ROLLBACK TO ${sp}; RELEASE ${sp}`);
      throw err;
    }
  }

  kvGet(key: string): string | undefined {
    return this.get<{ value: string }>('SELECT value FROM kv WHERE key = ?', key)?.value;
  }

  kvSet(key: string, value: string) {
    this.run('INSERT INTO kv(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, value);
  }

  migrate() {
    const version = (this.get<{ user_version: number }>('PRAGMA user_version')?.user_version ?? 0) as number;
    for (let v = version; v < MIGRATIONS.length; v++) {
      this.tx(() => {
        this.raw.exec(MIGRATIONS[v]!);
        this.raw.exec(`PRAGMA user_version = ${v + 1}`);
      });
    }
  }
}

const MIGRATIONS = [
  /* sql */ `
  CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);

  -- Wallet sign-in
  CREATE TABLE auth_nonces (nonce TEXT PRIMARY KEY, address TEXT NOT NULL, message TEXT NOT NULL, created_at INTEGER NOT NULL, used_at INTEGER);
  CREATE TABLE sessions (token_hash TEXT PRIMARY KEY, address TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
  CREATE INDEX sessions_address ON sessions(address);

  -- Agents: user-created (kind = user) and the operator's hedge fund (kind = fund)
  CREATE TABLE agents (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    kind TEXT NOT NULL,                 -- user | fund
    owner_address TEXT NOT NULL,        -- lowercase 0x address
    model TEXT NOT NULL,
    protocol TEXT NOT NULL,             -- messages | chat-completions | responses | anthropic
    strategy TEXT NOT NULL,
    strategy_hash TEXT NOT NULL,
    strategy_public INTEGER NOT NULL DEFAULT 1,
    key_enc TEXT,                       -- AES-256-GCM, never returned by the API
    key_hint TEXT,
    markets TEXT NOT NULL,              -- JSON array of coins
    max_leverage INTEGER NOT NULL,
    interval_min INTEGER NOT NULL,
    status TEXT NOT NULL,               -- running | paused | error | deleted
    status_note TEXT,
    fail_count INTEGER NOT NULL DEFAULT 0,
    next_reason TEXT,                   -- why the agent chose its next wake-up time
    last_run_at INTEGER,
    next_run_at INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX agents_owner ON agents(owner_address);
  CREATE INDEX agents_due ON agents(status, next_run_at);

  -- Paper accounts at live Hyperliquid prices
  CREATE TABLE accounts (
    agent_id TEXT PRIMARY KEY REFERENCES agents(id),
    start_equity REAL NOT NULL,
    cash REAL NOT NULL,                 -- start + realized P&L - fees - funding
    realized_pnl REAL NOT NULL DEFAULT 0,
    fees_paid REAL NOT NULL DEFAULT 0,
    funding_paid REAL NOT NULL DEFAULT 0,
    peak_equity REAL NOT NULL,
    max_drawdown REAL NOT NULL DEFAULT 0,  -- fraction of peak
    trades INTEGER NOT NULL DEFAULT 0,     -- closed or reduced round trips
    wins INTEGER NOT NULL DEFAULT 0,
    liquidations INTEGER NOT NULL DEFAULT 0,
    day_key TEXT NOT NULL,
    day_start_equity REAL NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE positions (
    agent_id TEXT NOT NULL REFERENCES agents(id),
    coin TEXT NOT NULL,
    size REAL NOT NULL,                 -- signed base units, + long / - short
    entry_px REAL NOT NULL,
    leverage INTEGER NOT NULL,
    sl_px REAL,
    tp_px REAL,
    opened_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (agent_id, coin)
  );
  CREATE TABLE orders (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL REFERENCES agents(id),
    run_id TEXT,
    coin TEXT NOT NULL,
    side TEXT NOT NULL,                 -- buy | sell
    type TEXT NOT NULL,                 -- market | limit
    size REAL NOT NULL,
    limit_px REAL,
    leverage INTEGER NOT NULL,
    reduce_only INTEGER NOT NULL DEFAULT 0,
    sl_px REAL,
    tp_px REAL,
    status TEXT NOT NULL,               -- open | filled | cancelled | rejected
    note TEXT,
    reason TEXT,
    created_at INTEGER NOT NULL,
    closed_at INTEGER
  );
  CREATE INDEX orders_open ON orders(status, coin);
  CREATE INDEX orders_agent ON orders(agent_id, created_at);
  CREATE TABLE fills (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL REFERENCES agents(id),
    order_id TEXT,
    coin TEXT NOT NULL,
    side TEXT NOT NULL,
    size REAL NOT NULL,
    px REAL NOT NULL,
    fee REAL NOT NULL,
    liquidity TEXT NOT NULL,            -- taker | maker
    kind TEXT NOT NULL,                 -- open | add | reduce | close | flip | stop | take_profit | liquidation
    realized_pnl REAL NOT NULL DEFAULT 0,
    venue TEXT NOT NULL,                -- paper | hyperliquid
    venue_ref TEXT,
    ts INTEGER NOT NULL
  );
  CREATE INDEX fills_agent ON fills(agent_id, ts);
  CREATE INDEX fills_ts ON fills(ts);
  CREATE TABLE funding_payments (
    agent_id TEXT NOT NULL, coin TEXT NOT NULL, hour INTEGER NOT NULL, rate REAL NOT NULL, payment REAL NOT NULL,
    PRIMARY KEY (agent_id, coin, hour)
  );
  CREATE TABLE equity_points (agent_id TEXT NOT NULL, ts INTEGER NOT NULL, equity REAL NOT NULL, PRIMARY KEY (agent_id, ts));

  -- Agent runs (public reasoning trail) and owner chat (private)
  CREATE TABLE runs (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL REFERENCES agents(id),
    trigger TEXT NOT NULL,              -- schedule | chat | manual
    status TEXT NOT NULL,               -- running | ok | error
    summary TEXT,
    error TEXT,
    model TEXT NOT NULL,
    steps INTEGER NOT NULL DEFAULT 0,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL NOT NULL DEFAULT 0,
    equity REAL,
    started_at INTEGER NOT NULL,
    finished_at INTEGER
  );
  CREATE INDEX runs_agent ON runs(agent_id, started_at);
  CREATE INDEX runs_started ON runs(started_at);
  CREATE TABLE run_steps (
    run_id TEXT NOT NULL REFERENCES runs(id),
    idx INTEGER NOT NULL,
    tool TEXT NOT NULL,
    input TEXT NOT NULL,
    output TEXT NOT NULL,
    ok INTEGER NOT NULL,
    ts INTEGER NOT NULL,
    PRIMARY KEY (run_id, idx)
  );
  CREATE TABLE chat_messages (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL REFERENCES agents(id),
    role TEXT NOT NULL,                 -- owner | agent
    content TEXT NOT NULL,
    run_id TEXT,
    ts INTEGER NOT NULL
  );
  CREATE INDEX chat_agent ON chat_messages(agent_id, ts);

  -- Hedera Consensus Service outbox: written in the same transaction as the event it records
  CREATE TABLE hcs_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    topic_key TEXT NOT NULL,            -- agents | trades | decisions | fund
    ref_type TEXT NOT NULL,
    ref_id TEXT NOT NULL,
    payload TEXT NOT NULL,
    hash TEXT NOT NULL,                 -- sha256 of payload
    prev_hash TEXT NOT NULL,            -- local hash chain per topic
    status TEXT NOT NULL,               -- pending | sent | failed
    attempts INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    topic_id TEXT,
    seq INTEGER,
    tx_id TEXT,
    created_at INTEGER NOT NULL,
    sent_at INTEGER
  );
  CREATE INDEX hcs_pending ON hcs_messages(status, id);
  CREATE INDEX hcs_ref ON hcs_messages(ref_type, ref_id);

  -- Reputation weights, recomputed every few minutes
  CREATE TABLE weights (
    agent_id TEXT PRIMARY KEY, score REAL NOT NULL, weight REAL NOT NULL, inputs TEXT NOT NULL, updated_at INTEGER NOT NULL
  );

  -- Fund ledger (inference costs, x402 income)
  CREATE TABLE ledger_entries (
    id TEXT PRIMARY KEY, ts INTEGER NOT NULL, kind TEXT NOT NULL, category TEXT NOT NULL, amount_usd REAL NOT NULL, note TEXT, ref TEXT
  );
  CREATE INDEX ledger_ts ON ledger_entries(ts);

  -- x402 payments (Hedera via Blocky402)
  CREATE TABLE payments (
    id TEXT PRIMARY KEY,
    direction TEXT NOT NULL,
    network TEXT NOT NULL,
    payer TEXT NOT NULL,
    payee TEXT NOT NULL,
    amount_atomic TEXT NOT NULL,
    asset TEXT NOT NULL,
    purpose TEXT NOT NULL,
    ref TEXT,
    agent_id TEXT,
    status TEXT NOT NULL,
    tx TEXT,
    error TEXT,
    consumed_by TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX payments_created ON payments(created_at);
  -- Test-only local x402 ledger (PAYMENT_NETWORK=pit:local under NODE_ENV=test)
  CREATE TABLE wallets (address TEXT PRIMARY KEY, balance_atomic TEXT NOT NULL, label TEXT, created_at INTEGER NOT NULL);
  CREATE TABLE wallet_nonces (nonce TEXT PRIMARY KEY, address TEXT NOT NULL, used_at INTEGER NOT NULL);
  CREATE TABLE wallet_transfers (id TEXT PRIMARY KEY, from_addr TEXT NOT NULL, to_addr TEXT NOT NULL, amount_atomic TEXT NOT NULL, memo TEXT, ts INTEGER NOT NULL);

  CREATE TABLE news_items (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, link TEXT NOT NULL, source TEXT NOT NULL, published_at INTEGER NOT NULL,
    fetched_at INTEGER NOT NULL, sentiment REAL NOT NULL, assets TEXT NOT NULL
  );
  CREATE INDEX news_published ON news_items(published_at);
  `,
  /* sql */ `
  -- Which key paid for a run: 'shared' (the server's OpenRouter key), 'own' (the creator's key) or
  -- 'fund'. Recorded per run so daily budgets stay right when an agent changes keys or is deleted.
  ALTER TABLE runs ADD COLUMN key_source TEXT NOT NULL DEFAULT 'own';
  CREATE INDEX runs_key_day ON runs(key_source, started_at);
  `,
  /* sql */ `
  -- The challenge each user agent takes: active until it hits the profit target (passed) or the
  -- loss limit (failed). entry_payment is the x402 payment that paid its entry fee, if any.
  ALTER TABLE agents ADD COLUMN challenge TEXT NOT NULL DEFAULT 'active';
  ALTER TABLE agents ADD COLUMN challenge_at INTEGER;
  ALTER TABLE agents ADD COLUMN challenge_equity REAL;
  ALTER TABLE agents ADD COLUMN entry_payment TEXT;
  `,
  // Governed payouts from Pit Boss's Bloxchain treasury: every request the agent signs, and what
  // the account did with it (completed on-chain, or refused by its policy).
  `
  CREATE TABLE treasury_payouts (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,                 -- challenge_reward | manual
    agent_id TEXT,                      -- the agent rewarded, if any
    recipient TEXT NOT NULL,
    token TEXT NOT NULL,                -- token address
    symbol TEXT NOT NULL,
    amount TEXT NOT NULL,               -- whole tokens, as text
    status TEXT NOT NULL,               -- pending | completed | refused | error
    reason TEXT,
    tx TEXT,
    requested_by TEXT,
    created_at INTEGER NOT NULL,
    settled_at INTEGER
  );
  CREATE UNIQUE INDEX treasury_reward_once ON treasury_payouts(agent_id) WHERE kind = 'challenge_reward';
  `,
];

export function openDb(dataDir: string): Db {
  const db = new Db(resolve(dataDir, 'pit-v2.sqlite'));
  db.migrate();
  return db;
}
