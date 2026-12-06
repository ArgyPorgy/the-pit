import type { Db } from './db';
import type { PaperEngine } from './paper';
import { now } from './util';

/**
 * Caps every weight at agentCap and every owner's combined weight at ownerCap, redistributing the
 * excess pro rata, so neither one lucky agent nor one person running five agents can steer the fund.
 */
export function capWeights(items: { id: string; owner: string; score: number }[], agentCap: number, ownerCap: number): Map<string, number> {
  const out = new Map<string, number>();
  const live = items.filter((i) => i.score > 0);
  if (!live.length) return out;
  const fixed = new Map<string, number>();
  for (let iter = 0; iter < 50; iter++) {
    const free = live.filter((i) => !fixed.has(i.id));
    const fixedMass = [...fixed.values()].reduce((a, b) => a + b, 0);
    const freeScore = free.reduce((a, i) => a + i.score, 0);
    const w = new Map(fixed);
    for (const i of free) w.set(i.id, freeScore > 0 ? ((1 - fixedMass) * i.score) / freeScore : 0);
    let changed = false;
    for (const i of free)
      if ((w.get(i.id) ?? 0) > agentCap + 1e-12) {
        fixed.set(i.id, agentCap);
        changed = true;
      }
    if (!changed) {
      const byOwner = new Map<string, typeof live>();
      for (const i of live) byOwner.set(i.owner, [...(byOwner.get(i.owner) ?? []), i]);
      for (const [, group] of byOwner) {
        const sum = group.reduce((a, i) => a + (w.get(i.id) ?? 0), 0);
        if (sum > ownerCap + 1e-12) {
          for (const i of group) fixed.set(i.id, ((w.get(i.id) ?? 0) * ownerCap) / sum);
          changed = true;
        }
      }
    }
    if (!changed) {
      for (const [k, v] of w) out.set(k, v);
      return out;
    }
  }
  for (const [k, v] of fixed) out.set(k, v);
  return out;
}

export const AGENT_CAP = 0.2;
export const OWNER_CAP = 0.3;
export const MIN_TRADES = 3;

export interface ScoreInputs {
  returnPct: number;
  maxDrawdownPct: number;
  trades: number;
  ageHours: number;
  hoursSinceRun: number | null;
}

/**
 * Trust in an agent's book, from its own record: return per unit of drawdown, shrunk toward zero
 * until it has a track record (closed trades and age), and faded when it stops running.
 * Losing agents score zero. Pure; exported for tests.
 */
export function agentScore(i: ScoreInputs): number {
  if (i.trades < MIN_TRADES || i.returnPct <= 0) return 0;
  const r = i.returnPct / 100;
  const dd = Math.max(i.maxDrawdownPct / 100, 0.01);
  const confidence = (i.trades / (i.trades + 8)) * Math.min(1, i.ageHours / 24);
  const activity = i.hoursSinceRun === null ? 0 : i.hoursSinceRun <= 6 ? 1 : i.hoursSinceRun <= 24 ? 0.5 : 0;
  return (r / dd) * confidence * activity;
}

interface AgentLite {
  id: string;
  slug: string;
  name: string;
  kind: 'user' | 'fund';
  owner_address: string;
  model: string;
  status: string;
  status_note: string | null;
  last_run_at: number | null;
  next_run_at: number | null;
  created_at: number;
  interval_min: number;
  markets: string;
  challenge: 'active' | 'passed' | 'failed';
}

export class Weights {
  private board: { at: number; rows: ReturnType<Weights['computeBoard']> } | null = null;
  /** Accounts that live outside the paper books (the fund in live mode), refreshed by their owner. */
  readonly overrides = new Map<string, NonNullable<ReturnType<PaperEngine['account']>>>();

  constructor(
    private db: Db,
    private paper: PaperEngine,
  ) {}

  private computeBoard() {
    const agents = this.db.all<AgentLite>("SELECT id, slug, name, kind, owner_address, model, status, status_note, last_run_at, next_run_at, created_at, interval_min, markets, challenge FROM agents WHERE status != 'deleted'");
    const weights = new Map(this.db.all<{ agent_id: string; weight: number; score: number }>('SELECT agent_id, weight, score FROM weights').map((w) => [w.agent_id, w]));
    return agents
      .map((a) => {
        // The fund's only book is its live Hyperliquid account (an old paper account is ignored).
        const acct = this.overrides.get(a.id) ?? (a.kind === 'fund' ? null : this.paper.account(a.id));
        return {
          id: a.id,
          slug: a.slug,
          name: a.name,
          kind: a.kind,
          owner: a.owner_address,
          model: a.model,
          status: a.status,
          statusNote: a.status_note,
          challenge: a.kind === 'user' ? a.challenge : null,
          markets: JSON.parse(a.markets) as string[],
          intervalMin: a.interval_min,
          equity: acct?.equity ?? 0,
          startEquity: acct?.startEquity ?? 0,
          pnl: acct?.pnl ?? 0,
          pnlPct: acct?.pnlPct ?? 0,
          dayPnl: acct?.dayPnl ?? 0,
          trades: acct?.trades ?? 0,
          winRate: acct?.winRate ?? null,
          maxDrawdownPct: acct?.maxDrawdownPct ?? 0,
          grossNotional: acct?.grossNotional ?? 0,
          leverage: acct?.leverage ?? 0,
          positions: (acct?.positions ?? []).map((p) => ({ coin: p.coin, side: p.side, notional: p.notional, unrealizedPnl: p.unrealizedPnl })),
          liquidations: acct?.liquidations ?? 0,
          weight: weights.get(a.id)?.weight ?? 0,
          score: weights.get(a.id)?.score ?? 0,
          lastRunAt: a.last_run_at,
          nextRunAt: a.next_run_at,
          createdAt: a.created_at,
        };
      })
      .sort((x, y) => y.pnlPct - x.pnlPct);
  }

  /** All agents ranked by return. Cached for two seconds. */
  leaderboard() {
    if (!this.board || now() - this.board.at > 2000) this.board = { at: now(), rows: this.computeBoard() };
    return this.board.rows;
  }

  recompute() {
    const t = now();
    const rows = this.computeBoard().filter((r) => r.kind === 'user');
    const scored = rows.map((r) => {
      const inputs: ScoreInputs = {
        returnPct: r.pnlPct,
        maxDrawdownPct: r.maxDrawdownPct,
        trades: r.trades,
        ageHours: (t - r.createdAt) / 3600_000,
        hoursSinceRun: r.lastRunAt ? (t - r.lastRunAt) / 3600_000 : null,
      };
      return { id: r.id, owner: r.owner, score: r.status === 'running' ? agentScore(inputs) : 0, inputs };
    });
    const w = capWeights(scored, AGENT_CAP, OWNER_CAP);
    this.db.tx(() => {
      this.db.run('DELETE FROM weights');
      for (const s of scored) this.db.run('INSERT INTO weights(agent_id, score, weight, inputs, updated_at) VALUES (?, ?, ?, ?, ?)', s.id, s.score, w.get(s.id) ?? 0, JSON.stringify(s.inputs), t);
    });
    this.board = null;
    return w;
  }

  /** Weight-adjusted net exposure per coin across user agents: what the crowd is doing, and what the good part of it is doing. */
  crowd() {
    const rows = this.leaderboard().filter((r) => r.kind === 'user' && r.status !== 'deleted');
    const coins = new Map<string, { longs: number; shorts: number; netNotional: number; weightedNet: number; weightedAgents: number }>();
    for (const r of rows) {
      for (const p of r.positions) {
        const c = coins.get(p.coin) ?? { longs: 0, shorts: 0, netNotional: 0, weightedNet: 0, weightedAgents: 0 };
        const dir = p.side === 'long' ? 1 : -1;
        if (dir > 0) c.longs++;
        else c.shorts++;
        c.netNotional += dir * p.notional;
        if (r.weight > 0 && r.equity > 0) {
          // Exposure as a fraction of the agent's own equity, so big and small books count by conviction.
          c.weightedNet += r.weight * dir * (p.notional / r.equity);
          c.weightedAgents++;
        }
        coins.set(p.coin, c);
      }
    }
    return { agents: rows.length, weightedAgents: rows.filter((r) => r.weight > 0).length, coins: Object.fromEntries(coins) };
  }
}
