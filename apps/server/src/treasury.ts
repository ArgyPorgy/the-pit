// Pit Boss's governed treasury: a Bloxchain account on Base Sepolia that holds deposits and lets
// the Pit Boss agent move them only within its on-chain policy. Set up by
// scripts/bloxchain-treasury.ts, which writes bloxchain/deployment.json; this module serves that
// record plus live balances read from the chain. Read-only: the server holds no treasury keys.
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createPublicClient, erc20Abi, formatUnits, http, type Address } from 'viem';
import { config } from './config';
import { logger, now } from './util';

const log = logger('treasury');

interface Deployment {
  network: string;
  chainId: number;
  explorer: string;
  factory: Address;
  implementation: Address;
  owner: Address;
  broadcaster: Address;
  recovery: Address;
  agent: Address;
  agentRole?: { name: string; hash: string };
  desk: Address;
  tokens: { pusd: { address: Address; tx: string }; prisk: { address: Address; tx: string } };
  account: Address;
  steps: Record<string, { tx?: string; at?: string; reason?: string | null; why?: string; amount?: string; signer?: string; [k: string]: unknown }>;
}

export class Treasury {
  private dep: Deployment | null = null;
  private balances: { treasuryPusd: number; treasuryPrisk: number; deskPusd: number; at: number } | null = null;
  private client = createPublicClient({ transport: http(process.env.BLOX_RPC ?? 'https://sepolia.base.org') });

  constructor(path = resolve(config.root, 'bloxchain/deployment.json')) {
    try {
      if (existsSync(path)) {
        const d = JSON.parse(readFileSync(path, 'utf8')) as Deployment;
        if (d.account && d.tokens?.pusd && d.tokens?.prisk) this.dep = d;
      }
    } catch (err) {
      log.warn('bloxchain/deployment.json is unreadable', err instanceof Error ? err.message : err);
    }
  }

  get enabled() {
    return !!this.dep;
  }

  async refresh() {
    const d = this.dep;
    if (!d) return;
    try {
      const read = (token: Address, who: Address) => this.client.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [who] });
      const [tp, tr, dp] = await Promise.all([read(d.tokens.pusd.address, d.account), read(d.tokens.prisk.address, d.account), read(d.tokens.pusd.address, d.desk)]);
      this.balances = { treasuryPusd: Number(formatUnits(tp, 6)), treasuryPrisk: Number(formatUnits(tr, 18)), deskPusd: Number(formatUnits(dp, 6)), at: now() };
    } catch (err) {
      log.warn('could not read treasury balances from Base Sepolia', err instanceof Error ? err.message : err);
    }
  }

  info() {
    const d = this.dep;
    if (!d) return null;
    const tx = (h?: string) => (h ? `${d.explorer}/tx/${h}` : null);
    const addr = (a: string) => `${d.explorer}/address/${a}`;
    const step = (k: string) => d.steps[k];
    const proof = (k: string, label: string) => {
      const s = step(k);
      return s?.tx ? { key: k, label, tx: s.tx, url: tx(s.tx), outcome: s.reason ? 'refused' : 'completed', reason: s.reason ?? null, why: s.why ?? null, amount: s.amount ?? null, signer: s.signer ?? null } : null;
    };
    return {
      network: d.network,
      chainId: d.chainId,
      explorer: d.explorer,
      protocol: 'Bloxchain BasicAccount (official BasicFactory clone)',
      account: { address: d.account, url: addr(d.account), mintTx: tx(step('mint')?.tx) },
      factory: { address: d.factory, url: addr(d.factory) },
      roles: {
        owner: d.owner,
        broadcaster: d.broadcaster,
        recovery: d.recovery,
        agent: d.agent,
        agentRole: d.agentRole?.name ?? 'PIT_BOSS_AGENT',
      },
      desk: { address: d.desk, url: addr(d.desk) },
      tokens: {
        pusd: { symbol: 'pUSD', address: d.tokens.pusd.address, url: addr(d.tokens.pusd.address), whitelisted: true },
        prisk: { symbol: 'pRISK', address: d.tokens.prisk.address, url: addr(d.tokens.prisk.address), whitelisted: false },
      },
      policy: [
        { text: 'The agent holds its own role (PIT_BOSS_AGENT) and may sign one thing: an ERC-20 transfer request.', tx: tx(step('agentRole')?.tx) },
        { text: 'Only pUSD, the deposit asset, is whitelisted as a transfer target. Every other token is refused.', tx: tx(step('whitelist')?.tx) },
        { text: 'The broadcaster submits the agent’s signed request and pays gas; it can’t sign for the agent.', tx: null },
        { text: 'Config, roles, recovery and the 24-hour time lock stay with the owner, a person.', tx: null },
      ],
      proofs: [proof('allowed', 'Agent moves pUSD to the desk'), proof('refusedToken', 'Agent tries to move pRISK'), proof('refusedSigner', 'A key with no role tries to move pUSD')].filter(Boolean),
      deposit: { tx: tx(step('deposit')?.tx), pusd: step('deposit')?.pusd ?? null },
      balances: this.balances,
    };
  }
}
