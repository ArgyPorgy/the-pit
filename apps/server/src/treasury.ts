// Pit Boss's governed treasury: a Bloxchain account on Base mainnet that holds the fund's real USDC.
// Every payout the app makes (challenge rewards, and the operator's manual transfers) goes through
// it: Pit Boss's agent key signs a transfer request, the broadcaster submits it, and the account
// decides. The server holds only those two keys. It can't change the policy, add roles or pay in a
// token the policy doesn't allow; the account refuses, on-chain, and the refusal is recorded here.
//
// Set up by scripts/bloxchain-treasury.ts, which writes bloxchain/deployment.json.
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  BaseError,
  createPublicClient,
  createWalletClient,
  decodeErrorResult,
  defineChain,
  encodeAbiParameters,
  erc20Abi,
  formatUnits,
  http,
  isAddress,
  keccak256,
  parseEventLogs,
  parseUnits,
  toHex,
  type Abi,
  type Address,
  type Hex,
  type Log,
  type PublicClient,
  type WalletClient,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { EngineBlox, GUARD_CONTROLLER_FUNCTION_SELECTORS as GC_SEL, GuardController, MetaTransactionSigner, TxAction, TxStatus, metaTxDeadlineFor } from '@bloxchain/sdk';
import engineBloxAbi from '@bloxchain/contracts/abi/EngineBlox.abi.json' with { type: 'json' };
import type { Db } from './db';
import type { Hcs } from './hcs';
import { config } from './config';
import { bus, logger, newId, now } from './util';

const log = logger('treasury');
const ERC20_TRANSFER_OP = keccak256(toHex('ERC20_TRANSFER'));
const TRANSFER_GAS = 3_000_000n;

interface Deployment {
  network: string;
  chainId: number;
  chainName?: string;
  explorer: string;
  factory: Address;
  implementation: Address;
  owner: Address;
  broadcaster: Address;
  recovery: Address;
  agent: Address;
  agentRole?: { name: string; hash: string };
  desk: Address;
  /** pusd: the whitelisted deposit token (USDC on mainnet); prisk: a token the policy refuses. */
  tokens: Record<'pusd' | 'prisk', { address: Address; tx?: string | null; symbol?: string; decimals?: number }>;
  account: Address;
  rehearsal?: { network: string; explorer: string; account: Address; note?: string };
  steps: Record<string, { tx?: string; at?: string; reason?: string | null; why?: string; amount?: string; signer?: string; [k: string]: unknown }>;
}

export interface PayoutRow {
  id: string;
  kind: 'challenge_reward' | 'manual';
  agent_id: string | null;
  recipient: string;
  token: string;
  symbol: string;
  amount: string;
  status: 'pending' | 'completed' | 'refused' | 'error';
  reason: string | null;
  tx: string | null;
  requested_by: string | null;
  created_at: number;
  settled_at: number | null;
}

export class Treasury {
  private dep: Deployment | null = null;
  private balances: { treasuryPusd: number; treasuryPrisk: number; deskPusd: number; at: number } | null = null;
  private client: PublicClient;
  private broadcasterWallet: WalletClient | null = null;
  private agentKey: Hex | null = null;
  private signerProblem: string | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private db: Db,
    private hcs: Hcs,
    path = resolve(config.root, 'bloxchain/deployment.json'),
  ) {
    try {
      if (existsSync(path)) {
        const d = JSON.parse(readFileSync(path, 'utf8')) as Deployment;
        if (d.account && d.tokens?.pusd && d.tokens?.prisk) this.dep = d;
      }
    } catch (err) {
      log.warn('bloxchain/deployment.json is unreadable', err instanceof Error ? err.message : err);
    }
    const chain = defineChain({ id: this.dep?.chainId ?? 8453, name: this.dep?.chainName ?? 'Base', nativeCurrency: { decimals: 18, name: 'Ether', symbol: 'ETH' }, rpcUrls: { default: { http: [config.BLOX_RPC] } } });
    this.client = createPublicClient({ chain, transport: http(config.BLOX_RPC) }) as PublicClient;
    if (!this.dep) return;
    if (!config.BLOX_AGENT_KEY || !config.BLOX_BROADCASTER_KEY) {
      this.signerProblem = 'BLOX_AGENT_KEY and BLOX_BROADCASTER_KEY are not set, so the server cannot submit payouts';
      return;
    }
    const agent = privateKeyToAccount(config.BLOX_AGENT_KEY as Hex);
    const broadcaster = privateKeyToAccount(config.BLOX_BROADCASTER_KEY as Hex);
    if (agent.address.toLowerCase() !== this.dep.agent.toLowerCase()) this.signerProblem = `BLOX_AGENT_KEY is for ${agent.address}, but the treasury's agent is ${this.dep.agent}`;
    else if (broadcaster.address.toLowerCase() !== this.dep.broadcaster.toLowerCase()) this.signerProblem = `BLOX_BROADCASTER_KEY is for ${broadcaster.address}, but the treasury's broadcaster is ${this.dep.broadcaster}`;
    else {
      this.agentKey = config.BLOX_AGENT_KEY as Hex;
      this.broadcasterWallet = createWalletClient({ account: broadcaster, chain, transport: http(config.BLOX_RPC) }) as WalletClient;
    }
  }

  get enabled() {
    return !!this.dep;
  }

  /** True when the server can submit Pit Boss's requests to the account. */
  get canPay() {
    return !!(this.dep && this.agentKey && this.broadcasterWallet);
  }

  get problem() {
    return this.signerProblem;
  }

  private isCurrentToken(token: string) {
    const d = this.dep;
    return !!d && [d.tokens.pusd.address, d.tokens.prisk.address].some((a) => a.toLowerCase() === token.toLowerCase());
  }

  private txUrl(token: string, tx: string | null) {
    const d = this.dep;
    if (!tx || !d) return null;
    return `${this.isCurrentToken(token) ? d.explorer : (d.rehearsal?.explorer ?? d.explorer)}/tx/${tx}`;
  }

  symbol(k: 'pusd' | 'prisk') {
    return this.dep?.tokens[k].symbol ?? (k === 'pusd' ? 'pUSD' : 'pRISK');
  }

  decimals(k: 'pusd' | 'prisk') {
    return this.dep?.tokens[k].decimals ?? (k === 'pusd' ? 6 : 18);
  }

  async refresh() {
    const d = this.dep;
    if (!d) return;
    try {
      const read = (token: Address, who: Address) => this.client.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [who] });
      const [tp, tr, dp] = await Promise.all([read(d.tokens.pusd.address, d.account), read(d.tokens.prisk.address, d.account), read(d.tokens.pusd.address, d.desk)]);
      this.balances = { treasuryPusd: Number(formatUnits(tp, this.decimals('pusd'))), treasuryPrisk: Number(formatUnits(tr, this.decimals('prisk'))), deskPusd: Number(formatUnits(dp, this.decimals('pusd'))), at: now() };
    } catch (err) {
      log.warn(`could not read treasury balances from ${d.chainName ?? d.network}`, err instanceof Error ? err.message : err);
    }
  }

  // ------------------------------------------------------------------------------------------
  // Payouts
  // ------------------------------------------------------------------------------------------

  /** Pays a passed agent's owner its challenge reward, once. Safe to call repeatedly. */
  rewardPassedAgent(agentId: string, slug: string, owner: string) {
    const amount = config.CHALLENGE_REWARD_PUSD;
    if (!this.dep || amount <= 0) return null;
    if (!isAddress(owner) || /^0x0{40}$/i.test(owner)) return null;
    const existing = this.db.get<{ id: string }>("SELECT id FROM treasury_payouts WHERE kind = 'challenge_reward' AND agent_id = ?", agentId);
    if (existing) return existing.id;
    const id = this.record('challenge_reward', agentId, owner, 'pusd', String(amount), `challenge:${slug}`);
    void this.enqueue(id);
    return id;
  }

  /**
   * The operator asks Pit Boss to move treasury funds. The request goes to the account whatever the
   * token: the account, not this server, decides whether the policy allows it.
   */
  requestTransfer(by: string, to: string, token: 'pusd' | 'prisk', amount: number) {
    if (!this.dep) throw new Error('The treasury is not deployed.');
    const id = this.record('manual', null, to, token, String(amount), by);
    return this.enqueue(id);
  }

  /** Retries payouts left pending by a restart. */
  resume() {
    if (!this.canPay) return;
    for (const r of this.db.all<{ id: string }>("SELECT id FROM treasury_payouts WHERE status = 'pending' ORDER BY created_at")) void this.enqueue(r.id);
  }

  private record(kind: PayoutRow['kind'], agentId: string | null, recipient: string, token: 'pusd' | 'prisk', amount: string, by: string) {
    const d = this.dep!;
    const id = newId('pay');
    this.db.run(
      `INSERT INTO treasury_payouts(id, kind, agent_id, recipient, token, symbol, amount, status, requested_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      id, kind, agentId, recipient, d.tokens[token].address, this.symbol(token), amount, by, now(),
    );
    return id;
  }

  /** One at a time: the agent's meta-transactions share a nonce. */
  private enqueue(id: string): Promise<PayoutRow> {
    const run = this.queue.then(() => this.execute(id));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async execute(id: string): Promise<PayoutRow> {
    const row = this.db.get<PayoutRow>('SELECT * FROM treasury_payouts WHERE id = ?', id)!;
    if (row.status !== 'pending') return row;
    if (!this.canPay) {
      log.warn(`payout ${id} waits: ${this.signerProblem ?? 'treasury not deployed'}`);
      return row;
    }
    const d = this.dep!;
    if (!this.isCurrentToken(row.token)) {
      // Booked against an earlier deployment (the Base Sepolia rehearsal): never resubmit it here.
      this.db.run("UPDATE treasury_payouts SET status = 'error', reason = ? WHERE id = ?", 'booked on the earlier testnet treasury', id);
      return this.db.get<PayoutRow>('SELECT * FROM treasury_payouts WHERE id = ?', id)!;
    }
    const decimals = row.token.toLowerCase() === d.tokens.pusd.address.toLowerCase() ? this.decimals('pusd') : this.decimals('prisk');
    let status: PayoutRow['status'];
    let reason: string | null;
    let tx: string;
    try {
      const r = await this.submit(row.token as Address, row.recipient as Address, parseUnits(row.amount, decimals));
      tx = r.tx;
      status = r.reason ? 'refused' : 'completed';
      reason = r.reason;
    } catch (err) {
      // It never reached the account (RPC down, no gas): keep it pending so a restart retries it.
      const why = (err instanceof Error ? err.message : String(err)).split('\n')[0]!.slice(0, 240);
      this.db.run('UPDATE treasury_payouts SET reason = ? WHERE id = ?', why, id);
      log.warn(`payout ${id} did not reach the account: ${why}`);
      return this.db.get<PayoutRow>('SELECT * FROM treasury_payouts WHERE id = ?', id)!;
    }
    this.db.run('UPDATE treasury_payouts SET status = ?, reason = ?, tx = ?, settled_at = ? WHERE id = ?', status, reason, tx, now(), id);
    const done = this.db.get<PayoutRow>('SELECT * FROM treasury_payouts WHERE id = ?', id)!;
    this.hcs.enqueue('fund', 'treasury', id, {
      event: status === 'completed' ? 'treasury_payout' : 'treasury_payout_refused',
      kind: done.kind,
      agentId: done.agent_id,
      to: done.recipient,
      token: done.symbol,
      amount: done.amount,
      network: d.network,
      account: d.account,
      tx,
      reason,
    });
    bus.publish({ type: 'fund', data: { event: 'treasury', id, status } });
    log.info(`payout ${id}: ${done.amount} ${done.symbol} to ${done.recipient.slice(0, 10)}… ${status}${reason ? ` (${reason})` : ''}${tx ? ` ${d.explorer}/tx/${tx}` : ''}`);
    if (status === 'completed') void this.refresh();
    return done;
  }

  /** Pit Boss signs a transfer request; the broadcaster submits it; the account decides. */
  private async submit(token: Address, to: Address, amount: bigint): Promise<{ tx: string; reason: string | null }> {
    const d = this.dep!;
    const chain = this.client.chain!;
    const account = d.account;
    const signerAddr = d.agent;
    const base = new GuardController(this.client, undefined, account, chain);
    const metaTxParams = await base.createMetaTxParams(account, GC_SEL.REQUEST_AND_APPROVE_EXECUTION_SELECTOR as Hex, TxAction.SIGN_META_REQUEST_AND_APPROVE, await metaTxDeadlineFor(this.client, 3600), 0n, signerAddr);
    const signer = new MetaTransactionSigner(this.client, undefined, account, chain);
    const unsigned = await signer.createUnsignedMetaTransactionForNew(
      {
        requester: signerAddr,
        target: token,
        value: 0n,
        gasLimit: 120_000n,
        operationType: ERC20_TRANSFER_OP,
        executionSelector: EngineBlox.ERC20_TRANSFER_SELECTOR as Hex,
        executionParams: encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [to, amount]),
      },
      metaTxParams,
    );
    const signed = await signer.signMetaTransaction(unsigned, signerAddr, this.agentKey!);
    const guard = new GuardController(this.client, this.broadcasterWallet!, account, chain);
    // No simulation: a refused request still lands on-chain, where anyone can see the refusal.
    const res = await guard.requestAndApproveExecution(signed, { from: d.broadcaster, gas: TRANSFER_GAS, simulationMode: 'skip' });
    const receipt = await this.client.waitForTransactionReceipt({ hash: res.hash as Hex });
    if (receipt.status !== 'success') return { tx: res.hash, reason: await this.revertReason(res.hash as Hex) };
    const inner = await this.innerStatus(account, receipt.logs);
    return { tx: res.hash, reason: inner === TxStatus.COMPLETED ? null : `inner status ${inner}` };
  }

  private async innerStatus(account: Address, logs: readonly Log[]): Promise<number | null> {
    for (const eventName of ['TransactionEvent', 'TxExecutionResult'] as const) {
      try {
        const ev = parseEventLogs({ abi: engineBloxAbi as Abi, logs: logs as Log[], eventName }).filter((l) => l.address.toLowerCase() === account.toLowerCase());
        const id = (ev[ev.length - 1]?.args as { txId?: bigint } | undefined)?.txId;
        if (typeof id === 'bigint') {
          const rec = await new GuardController(this.client, this.broadcasterWallet!, account, this.client.chain!).getTransaction(id, this.dep!.broadcaster);
          return Number((rec as { status?: number | bigint }).status ?? -1);
        }
      } catch {
        // try the next event
      }
    }
    return null;
  }

  private async revertReason(hash: Hex): Promise<string> {
    const tx = await this.client.getTransaction({ hash });
    try {
      await this.client.call({ account: tx.from, to: tx.to!, data: tx.input, gas: tx.gas });
      return 'reverted';
    } catch (err) {
      const data = err instanceof BaseError ? (err.walk((e) => typeof (e as { data?: unknown }).data === 'string') as { data?: Hex } | null)?.data : undefined;
      if (data && data.length >= 10) {
        try {
          const e = decodeErrorResult({ abi: engineBloxAbi as Abi, data });
          return `${e.errorName}(${(e.args ?? []).map(String).join(', ')})`;
        } catch {
          return `custom error ${data.slice(0, 10)}`;
        }
      }
      return 'reverted';
    }
  }

  // ------------------------------------------------------------------------------------------
  // Views
  // ------------------------------------------------------------------------------------------

  payouts(limit = 20) {
    const d = this.dep;
    return this.db
      .all<PayoutRow & { slug: string | null }>('SELECT p.*, a.slug FROM treasury_payouts p LEFT JOIN agents a ON a.id = p.agent_id ORDER BY p.created_at DESC LIMIT ?', limit)
      .map((p) => ({
        id: p.id,
        kind: p.kind,
        agent: p.slug,
        to: p.recipient,
        amount: p.amount,
        symbol: p.symbol,
        status: p.status,
        reason: p.reason,
        tx: p.tx,
        url: d ? this.txUrl(p.token, p.tx) : null,
        createdAt: p.created_at,
        settledAt: p.settled_at,
      }));
  }

  rewardFor(agentId: string) {
    const p = this.db.get<PayoutRow>("SELECT * FROM treasury_payouts WHERE kind = 'challenge_reward' AND agent_id = ?", agentId);
    if (!p) return null;
    return { amount: p.amount, symbol: p.symbol, to: p.recipient, status: p.status, reason: p.reason, tx: p.tx, url: this.txUrl(p.token, p.tx) };
  }

  info() {
    const d = this.dep;
    if (!d) return null;
    const tx = (h?: string) => (h ? `${d.explorer}/tx/${h}` : null);
    const addr = (a: string) => `${d.explorer}/address/${a}`;
    const step = (k: string) => d.steps[k];
    const proof = (k: string, label: string) => {
      const s = step(k);
      const ex = typeof s?.explorer === 'string' ? s.explorer : d.explorer;
      return s?.tx ? { key: k, label: s.network && s.network !== d.network ? `${label} (${s.network === 'base-sepolia' ? 'Base Sepolia rehearsal' : s.network})` : label, tx: s.tx, url: `${ex}/tx/${s.tx}`, outcome: s.reason ? 'refused' : 'completed', reason: s.reason ?? null, why: s.why ?? null, amount: s.amount ?? null, signer: s.signer ?? null } : null;
    };
    return {
      network: d.network,
      chainName: d.chainName ?? d.network,
      chainId: d.chainId,
      symbols: { deposit: this.symbol('pusd'), refused: this.symbol('prisk') },
      explorer: d.explorer,
      protocol: 'Bloxchain BasicAccount (official BasicFactory clone)',
      account: { address: d.account, url: addr(d.account), mintTx: tx(step('mint')?.tx) },
      factory: { address: d.factory, url: addr(d.factory) },
      roles: { owner: d.owner, broadcaster: d.broadcaster, recovery: d.recovery, agent: d.agent, agentRole: d.agentRole?.name ?? 'PIT_BOSS_AGENT' },
      desk: { address: d.desk, url: addr(d.desk) },
      tokens: {
        pusd: { symbol: this.symbol('pusd'), address: d.tokens.pusd.address, url: addr(d.tokens.pusd.address), whitelisted: true },
        prisk: { symbol: this.symbol('prisk'), address: d.tokens.prisk.address, url: addr(d.tokens.prisk.address), whitelisted: false },
      },
      policy: [
        { text: 'The agent holds its own role (PIT_BOSS_AGENT) and may sign one thing: an ERC-20 transfer request.', tx: tx(step('agentRole')?.tx) },
        { text: `Only ${this.symbol('pusd')}, the deposit asset, is whitelisted as a transfer target. Every other token is refused.`, tx: tx(step('whitelist')?.tx) },
        { text: 'The broadcaster submits the agent’s signed request and pays gas; it can’t sign for the agent.', tx: null },
        { text: 'Config, roles, recovery and the 24-hour time lock stay with the owner, a person.', tx: null },
      ],
      proofs: [proof('mint', 'Account minted from the official BasicFactory'), proof('whitelist', `Policy: whitelist ${this.symbol('pusd')} for transfer`), proof('agentRole', 'Role: PIT_BOSS_AGENT for the agent key'), proof('allowed', 'Agent moves funds to the desk'), proof('refusedToken', 'Agent tries to move a token off the whitelist'), proof('refusedSigner', 'A key with no role tries to move funds')].filter(Boolean),
      deposit: { tx: tx(step('deposit')?.tx), pusd: step('deposit')?.pusd ?? null },
      rehearsal: d.rehearsal ? { ...d.rehearsal, url: `${d.rehearsal.explorer}/address/${d.rehearsal.account}` } : null,
      balances: this.balances,
      payouts: { live: this.canPay, problem: this.canPay ? null : this.signerProblem, rewardPusd: config.CHALLENGE_REWARD_PUSD, rewardSymbol: this.symbol("pusd"), recent: this.payouts() },
    };
  }
}
