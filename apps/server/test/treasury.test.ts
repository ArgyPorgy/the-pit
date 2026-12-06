// The governed treasury without a chain: it reads the deployment record, knows when it can't pay,
// and books each passed agent's reward exactly once (pending until the account settles it).
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db';
import { Hcs } from '../src/hcs';
import { Treasury } from '../src/treasury';

const deployment = {
  network: 'base-sepolia', chainId: 84532, explorer: 'https://sepolia.basescan.org',
  factory: '0xd0b7fb73518a6f02a06213c909ecb9f410c48da8', implementation: '0xcd82b509a099b69e612ebc8c20bbe9f900b17402',
  owner: '0x0000000000000000000000000000000000000001', broadcaster: '0x0000000000000000000000000000000000000002',
  recovery: '0x0000000000000000000000000000000000000003', agent: '0x0000000000000000000000000000000000000004',
  desk: '0x0000000000000000000000000000000000000005', account: '0x0000000000000000000000000000000000000006',
  tokens: { pusd: { address: '0x0000000000000000000000000000000000000007', tx: '0x01' }, prisk: { address: '0x0000000000000000000000000000000000000008', tx: '0x02' } },
  steps: { allowed: { tx: '0xaa', at: 'x' }, refusedToken: { tx: '0xbb', at: 'x', reason: 'TargetNotWhitelisted(…)' } },
};

function setup(dep: unknown = deployment) {
  const dir = mkdtempSync(join(tmpdir(), 'pit-treasury-'));
  const path = join(dir, 'deployment.json');
  writeFileSync(path, JSON.stringify(dep));
  const db = openDb(dir);
  db.run(`INSERT INTO agents(id, slug, name, kind, owner_address, model, protocol, strategy, strategy_hash, strategy_public, markets, max_leverage, interval_min, status, created_at) VALUES ('agt_w','winner','Winner','user','0x000000000000000000000000000000000000bEEF','m','messages','s','h',1,'["BTC"]',2,30,'paused',1)`);
  return { db, t: new Treasury(db, new Hcs(db), path) };
}

describe('Treasury', () => {
  it('serves the deployment and its proofs, and says why it cannot pay without keys', () => {
    const { t } = setup();
    expect(t.enabled).toBe(true);
    expect(t.canPay).toBe(false);
    const info = t.info()!;
    expect(info.account.address).toBe(deployment.account);
    expect(info.proofs.map((p) => p!.outcome)).toEqual(['completed', 'refused']);
    expect(info.payouts.live).toBe(false);
    expect(info.payouts.problem).toMatch(/BLOX_AGENT_KEY/);
  });

  it('books a passed agent’s reward once, to its owner, in pUSD', () => {
    const { t, db } = setup();
    const a = t.rewardPassedAgent('agt_w', 'winner', '0x000000000000000000000000000000000000bEEF');
    const b = t.rewardPassedAgent('agt_w', 'winner', '0x000000000000000000000000000000000000bEEF');
    expect(a).toBe(b);
    expect(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM treasury_payouts")!.n).toBe(1);
    const r = t.rewardFor('agt_w')!;
    expect(r).toMatchObject({ symbol: 'pUSD', status: 'pending', to: '0x000000000000000000000000000000000000bEEF' });
    expect(t.payouts()[0]).toMatchObject({ kind: 'challenge_reward', agent: 'winner' });
  });

  it('pays no reward to an agent without a real owner wallet', () => {
    const { t } = setup();
    expect(t.rewardPassedAgent('agt_w', 'winner', '0x0000000000000000000000000000000000000000')).toBeNull();
  });

  it('is off without a deployment record', () => {
    const { t } = setup({});
    expect(t.enabled).toBe(false);
    expect(t.info()).toBeNull();
  });
});
