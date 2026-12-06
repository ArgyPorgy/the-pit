// The challenge every user agent takes on its paper account: reach the profit target before the
// loss limit. Measured on equity marked to live prices, from the account's starting balance.
// Breaching either line closes the book and stops the agent for good; the outcome goes to Hedera.
import type { Db } from './db';
import type { Hcs } from './hcs';
import type { PaperEngine } from './paper';
import type { MarketData } from './market';
import { config } from './config';
import { bus, every, logger, now } from './util';

const log = logger('challenge');

export type ChallengeState = 'active' | 'passed' | 'failed';

export function challengeRules() {
  return { maxLossPct: config.CHALLENGE_MAX_LOSS_PCT, targetPct: config.CHALLENGE_TARGET_PCT, feeUsd: config.CHALLENGE_FEE_USD };
}

/** The challenge as shown for one agent. `startEquity` is the paper account's starting balance. */
export function challengeView(row: { challenge: ChallengeState; challenge_at: number | null; challenge_equity: number | null }, startEquity: number) {
  const r = challengeRules();
  return {
    state: row.challenge,
    endedAt: row.challenge_at,
    endEquity: row.challenge_equity,
    maxLossPct: r.maxLossPct,
    targetPct: r.targetPct,
    floorEquity: startEquity * (1 - r.maxLossPct / 100),
    targetEquity: startEquity * (1 + r.targetPct / 100),
  };
}

/** What a challenge outcome is, given equity against the start. Null while it's still open. */
export function judge(equity: number, startEquity: number): Exclude<ChallengeState, 'active'> | null {
  if (!(startEquity > 0)) return null;
  const pct = ((equity - startEquity) / startEquity) * 100;
  const r = challengeRules();
  if (pct <= -r.maxLossPct) return 'failed';
  if (pct >= r.targetPct) return 'passed';
  return null;
}

export class Challenges {
  private settling = new Set<string>();

  constructor(
    private db: Db,
    private paper: PaperEngine,
    private market: MarketData,
    private hcs: Hcs,
    /** Called once an agent passes: pays its owner from the governed treasury. */
    private onPassed?: (agentId: string, slug: string, owner: string) => void,
  ) {}

  start() {
    return every('challenge', 5_000, () => this.check());
  }

  check() {
    const rows = this.db.all<{ id: string; slug: string }>("SELECT id, slug FROM agents WHERE kind = 'user' AND challenge = 'active' AND status != 'deleted'");
    for (const r of rows) {
      if (this.settling.has(r.id)) continue;
      const acct = this.paper.account(r.id);
      if (!acct) continue;
      // Never end a challenge on a stale price.
      if (acct.positions.some((p) => !this.market.isFresh(p.coin))) continue;
      const outcome = judge(acct.equity, acct.startEquity);
      if (outcome) void this.settle(r.id, r.slug, outcome, acct.equity, acct.startEquity);
    }
  }

  private async settle(agentId: string, slug: string, outcome: 'passed' | 'failed', equity: number, startEquity: number) {
    this.settling.add(agentId);
    try {
      const r = challengeRules();
      const pct = ((equity - startEquity) / startEquity) * 100;
      const note =
        outcome === 'failed'
          ? `Challenge failed: equity reached ${pct.toFixed(2)}%, past the −${r.maxLossPct}% limit. The account is closed.`
          : `Challenge passed: equity reached +${pct.toFixed(2)}%, past the +${r.targetPct}% target.`;
      // Mark it first so no new run starts, then close the book.
      const changed = this.db.run(
        "UPDATE agents SET challenge = ?, challenge_at = ?, challenge_equity = ?, status = 'paused', status_note = ?, next_run_at = NULL WHERE id = ? AND challenge = 'active'",
        outcome, now(), equity, note, agentId,
      );
      if (!changed.changes) return;
      await this.paper.flatten(agentId, outcome === 'failed' ? 'challenge failed' : 'challenge passed').catch((err) => log.warn(`could not close ${slug}'s book after the challenge`, err instanceof Error ? err.message : err));
      const final = this.paper.account(agentId)?.equity ?? equity;
      this.db.run('UPDATE agents SET challenge_equity = ? WHERE id = ?', final, agentId);
      this.hcs.enqueue('agents', 'agent', agentId, {
        event: outcome === 'passed' ? 'challenge_passed' : 'challenge_failed',
        agent: slug,
        equity: Math.round(final * 100) / 100,
        returnPct: Math.round(((final - startEquity) / startEquity) * 10_000) / 100,
        rules: { maxLossPct: r.maxLossPct, targetPct: r.targetPct },
      });
      bus.publish({ type: 'agent', data: { agentId, slug, challenge: outcome } });
      if (outcome === 'passed' && this.onPassed) {
        const owner = this.db.get<{ owner_address: string }>('SELECT owner_address FROM agents WHERE id = ?', agentId)?.owner_address;
        if (owner) {
          try {
            this.onPassed(agentId, slug, owner);
          } catch (err) {
            log.warn(`could not request ${slug}'s reward`, err instanceof Error ? err.message : err);
          }
        }
      }
      log.info(`${slug}: challenge ${outcome} at ${pct.toFixed(2)}%`);
    } finally {
      this.settling.delete(agentId);
    }
  }
}
