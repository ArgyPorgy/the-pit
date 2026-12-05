import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  HEADER_PAYMENT_LEGACY, HEADER_PAYMENT_REQUIRED, HEADER_PAYMENT_RESPONSE, HEADER_PAYMENT_SIGNATURE, X402_VERSION,
  asLocalPayload, canonicalJson, encodeHeader, parsePaymentHeader, requirementsEqual, sha256Hex, verifyLocalAuthorization,
  type PaymentPayload, type PaymentRequired, type PaymentRequirements, type SettlementResponse, type VerifyResponse,
} from '@pit/core';
import { HttpFacilitator, LocalSigner, fetchWithPayment, type Facilitator, type PaymentSigner } from '@pit/sdk';
import type { Db } from './db';
import { config } from './config';
import { HttpError, assertPublicUrl, logger, newId, now, readCapped } from './util';

const log = logger('payments');

// ---------------------------------------------------------------------------------------------
// LocalChain: the `pit:local` settlement ledger. It plays the role a chain plays for a real
// facilitator: balances, single-use nonces, atomic transfers. Integer atomic units only.
// ---------------------------------------------------------------------------------------------
export class LocalChain {
  constructor(private db: Db) {}

  ensureWallet(address: string, label?: string) {
    this.db.run('INSERT OR IGNORE INTO wallets(address, balance_atomic, label, created_at) VALUES (?, ?, ?, ?)', address, '0', label ?? null, now());
    if (label) this.db.run('UPDATE wallets SET label = ? WHERE address = ? AND label IS NULL', label, address);
  }

  balance(address: string): bigint {
    return BigInt(this.db.get<{ balance_atomic: string }>('SELECT balance_atomic FROM wallets WHERE address = ?', address)?.balance_atomic ?? '0');
  }

  private setBalance(address: string, v: bigint) {
    this.db.run('UPDATE wallets SET balance_atomic = ? WHERE address = ?', v.toString(), address);
  }

  mint(address: string, amount: bigint, memo: string) {
    this.db.tx(() => {
      this.ensureWallet(address);
      this.setBalance(address, this.balance(address) + amount);
      this.db.run('INSERT INTO wallet_transfers(id, from_addr, to_addr, amount_atomic, memo, ts) VALUES (?, ?, ?, ?, ?, ?)', newId('wtx'), 'mint', address, amount.toString(), memo, now());
    });
  }

  transfer(from: string, to: string, amount: bigint, memo: string): string {
    if (amount <= 0n) throw new Error('transfer amount must be positive');
    return this.db.tx(() => {
      this.ensureWallet(from);
      this.ensureWallet(to);
      const bal = this.balance(from);
      if (bal < amount) throw new HttpError(402, 'insufficient_balance', `wallet ${from.slice(0, 8)}… has ${bal}, needs ${amount}`);
      this.setBalance(from, bal - amount);
      this.setBalance(to, this.balance(to) + amount);
      const id = newId('wtx');
      this.db.run('INSERT INTO wallet_transfers(id, from_addr, to_addr, amount_atomic, memo, ts) VALUES (?, ?, ?, ?, ?, ?)', id, from, to, amount.toString(), memo, now());
      return id;
    });
  }

  verify(payload: PaymentPayload, req: PaymentRequirements): VerifyResponse {
    if (payload.x402Version !== X402_VERSION) return { isValid: false, invalidReason: 'unsupported_version' };
    if (req.scheme !== 'exact' || req.network !== config.payments.network) return { isValid: false, invalidReason: 'unsupported_scheme_or_network' };
    const p = asLocalPayload(payload.payload);
    if (!p) return { isValid: false, invalidReason: 'invalid_payload' };
    const a = p.authorization;
    if (a.network !== req.network || a.asset !== req.asset) return { isValid: false, invalidReason: 'asset_mismatch', payer: a.from };
    if (a.to !== req.payTo) return { isValid: false, invalidReason: 'recipient_mismatch', payer: a.from };
    if (a.value !== req.amount) return { isValid: false, invalidReason: 'amount_mismatch', payer: a.from };
    const t = Math.floor(Date.now() / 1000);
    if (t < a.validAfter) return { isValid: false, invalidReason: 'not_yet_valid', payer: a.from };
    if (t > a.validBefore) return { isValid: false, invalidReason: 'expired', payer: a.from };
    if (a.validBefore - t > 3600) return { isValid: false, invalidReason: 'validity_too_long', payer: a.from };
    if (!verifyLocalAuthorization(p)) return { isValid: false, invalidReason: 'invalid_signature', payer: a.from };
    if (this.db.get('SELECT 1 FROM wallet_nonces WHERE nonce = ?', a.nonce)) return { isValid: false, invalidReason: 'nonce_used', payer: a.from };
    if (this.balance(a.from) < BigInt(a.value)) return { isValid: false, invalidReason: 'insufficient_funds', payer: a.from };
    return { isValid: true, payer: a.from };
  }

  settle(payload: PaymentPayload, req: PaymentRequirements): SettlementResponse {
    try {
      return this.db.tx(() => {
        const v = this.verify(payload, req);
        if (!v.isValid) return { success: false, transaction: '', network: req.network, payer: v.payer, errorReason: v.invalidReason };
        const a = asLocalPayload(payload.payload)!.authorization;
        this.db.run('INSERT INTO wallet_nonces(nonce, address, used_at) VALUES (?, ?, ?)', a.nonce, a.from, now());
        const tx = this.transfer(a.from, a.to, BigInt(a.value), 'x402');
        return { success: true, transaction: tx, network: req.network, payer: a.from };
      });
    } catch (err) {
      return { success: false, transaction: '', network: req.network, errorReason: err instanceof Error ? err.message : 'settle_failed' };
    }
  }
}

export class LocalFacilitator implements Facilitator {
  constructor(private chain: LocalChain) {}
  async verify(p: PaymentPayload, r: PaymentRequirements) {
    return this.chain.verify(p, r);
  }
  async settle(p: PaymentPayload, r: PaymentRequirements) {
    return this.chain.settle(p, r);
  }
}

// ---------------------------------------------------------------------------------------------
// Payment rails: how the desk pushes money out (payouts, up-front info payments).
// ---------------------------------------------------------------------------------------------
export interface PaymentRail {
  readonly network: string;
  readonly address: string;
  transfer(to: string, amount: bigint, memo: string): Promise<string>;
  balance(): Promise<bigint>;
  /** Signer the desk uses when it buys from an x402 seller. */
  signer(): PaymentSigner;
}

class LocalRail implements PaymentRail {
  readonly network = 'pit:local';
  readonly address = config.deskWallet.publicKey;
  constructor(private chain: LocalChain) {}
  async transfer(to: string, amount: bigint, memo: string) {
    return this.chain.transfer(this.address, to, amount, memo);
  }
  async balance() {
    return this.chain.balance(this.address);
  }
  signer() {
    return new LocalSigner(config.deskWallet, 'pit:local');
  }
}

class HederaRail implements PaymentRail {
  readonly network = config.payments.network;
  readonly address = config.HEDERA_OPERATOR_ID!;
  private async client() {
    const sdk = await import('@hashgraph/sdk');
    const { parseHederaKey } = await import('./hcs');
    const client = config.HEDERA_NETWORK === 'mainnet' ? sdk.Client.forMainnet() : sdk.Client.forTestnet();
    client.setOperator(config.HEDERA_OPERATOR_ID!, parseHederaKey(sdk, config.HEDERA_OPERATOR_KEY!));
    return { sdk, client };
  }
  async transfer(to: string, amount: bigint, memo: string) {
    const { sdk, client } = await this.client();
    const tx = new sdk.TransferTransaction().setTransactionMemo(memo.slice(0, 100));
    if (config.payments.asset === '0.0.0') tx.addHbarTransfer(this.address, sdk.Hbar.fromTinybars((-amount).toString())).addHbarTransfer(to, sdk.Hbar.fromTinybars(amount.toString()));
    else tx.addTokenTransfer(config.payments.asset, this.address, -amount).addTokenTransfer(config.payments.asset, to, amount);
    const resp = await tx.execute(client);
    await resp.getReceipt(client);
    client.close();
    return resp.transactionId.toString();
  }
  async balance() {
    const { sdk, client } = await this.client();
    const b = await new sdk.AccountBalanceQuery().setAccountId(this.address).execute(client);
    client.close();
    if (config.payments.asset === '0.0.0') return BigInt(b.hbars.toTinybars().toString());
    const tokens = b.tokens as unknown as { get(id: string): { toString(): string } | null } | null;
    return BigInt(tokens?.get(config.payments.asset)?.toString() ?? '0');
  }
  signer(): PaymentSigner {
    // Lazily constructed so the optional Hedera SDK is only loaded in Hedera mode.
    const self = this;
    return {
      network: config.payments.network,
      address: self.address,
      async sign(req) {
        const { HederaSigner } = await import('@pit/sdk/hedera');
        return new HederaSigner(self.address, config.HEDERA_OPERATOR_KEY!, config.payments.network as 'hedera:testnet').sign(req);
      },
    };
  }
}

// ---------------------------------------------------------------------------------------------
// Payments service: the x402 resource-server side plus outgoing payments.
// ---------------------------------------------------------------------------------------------
export interface Charge {
  paymentId: string;
  payer: string;
  amount: bigint;
  tx: string;
  consumedBy: string | null;
}

export class Payments {
  readonly chain: LocalChain;
  readonly facilitator: Facilitator;
  readonly rail: PaymentRail;
  private feePayer: string | null = null;

  constructor(private db: Db) {
    this.chain = new LocalChain(db);
    if (config.payments.local) {
      this.facilitator = new LocalFacilitator(this.chain);
      this.rail = new LocalRail(this.chain);
      this.chain.ensureWallet(config.deskWallet.publicKey, 'oracle-desk');
    } else {
      this.facilitator = new HttpFacilitator(config.payments.facilitatorUrl, config.FACILITATOR_API_KEY);
      this.rail = new HederaRail();
    }
  }

  /** Genesis: the local desk wallet starts with working capital for info payments. */
  bootstrap() {
    if (!config.payments.local) return;
    if (this.db.kvGet('genesis_minted')) return;
    this.chain.mint(config.deskWallet.publicKey, this.usdToAtomic(50), 'genesis working capital');
    this.db.kvSet('genesis_minted', '1');
  }

  async init() {
    if (config.payments.local) return;
    try {
      const sup = (await (this.facilitator as HttpFacilitator).supported()) as { kinds?: { network: string; extra?: { feePayer?: string } }[] };
      const kind = sup.kinds?.find((k) => k.network === config.payments.network);
      this.feePayer = kind?.extra?.feePayer ?? null;
      log.info('facilitator ready', { network: config.payments.network, feePayer: this.feePayer });
    } catch (err) {
      log.warn('could not reach facilitator /supported', err);
    }
  }

  usdToAtomic(usd: number): bigint {
    const units = usd / config.payments.assetUsdPrice;
    return BigInt(Math.round(units * 10 ** config.payments.decimals));
  }

  atomicToUsd(a: bigint | string): number {
    return (Number(BigInt(a)) / 10 ** config.payments.decimals) * config.payments.assetUsdPrice;
  }

  requirements(amount: bigint, payTo = config.payments.payTo): PaymentRequirements {
    return {
      scheme: 'exact',
      network: config.payments.network,
      amount: amount.toString(),
      asset: config.payments.asset,
      payTo,
      maxTimeoutSeconds: 300,
      extra: this.feePayer ? { feePayer: this.feePayer } : { name: 'Pit USD', decimals: config.payments.decimals },
    };
  }

  /**
   * Resource-server half of x402. Returns a settled Charge, or sends the 402 and returns null.
   * Idempotent: replaying the same signed payload returns the original charge (and what consumed it)
   * instead of charging twice.
   */
  async charge(
    req: FastifyRequest,
    reply: FastifyReply,
    o: { amount: bigint; description: string; purpose: string; agentId: string; resourcePath: string },
  ): Promise<Charge | null> {
    const requirements = this.requirements(o.amount);
    const resource = { url: config.publicUrl + o.resourcePath, description: o.description, mimeType: 'application/json' };
    const send402 = (error?: string) => {
      const body: PaymentRequired = { x402Version: X402_VERSION, error, resource, accepts: [requirements] };
      reply.code(402).header(HEADER_PAYMENT_REQUIRED, encodeHeader(body)).send(body);
      return null;
    };
    const header = (req.headers[HEADER_PAYMENT_SIGNATURE] ?? req.headers[HEADER_PAYMENT_LEGACY]) as string | undefined;
    if (!header) return send402();
    const payload = parsePaymentHeader(header);
    if (!payload) return send402('malformed payment header');
    if (!requirementsEqual(payload.accepted, requirements)) return send402('payment does not match the current requirements');

    const paymentId = sha256Hex(canonicalJson(payload.payload));
    const existing = this.db.get<{ payer: string; amount_atomic: string; tx: string; consumed_by: string | null; agent_id: string }>(
      "SELECT payer, amount_atomic, tx, consumed_by, agent_id FROM payments WHERE id = ? AND status = 'settled'",
      paymentId,
    );
    if (existing) {
      if (existing.agent_id !== o.agentId) return send402('payment belongs to another agent');
      return { paymentId, payer: existing.payer, amount: BigInt(existing.amount_atomic), tx: existing.tx, consumedBy: existing.consumed_by };
    }

    const v = await this.facilitator.verify(payload, requirements);
    if (!v.isValid) return send402(v.invalidReason ?? 'payment invalid');
    const s = await this.facilitator.settle(payload, requirements);
    if (!s.success) {
      this.db.run(
        `INSERT OR IGNORE INTO payments(id, direction, network, payer, payee, amount_atomic, asset, purpose, agent_id, status, error, created_at)
         VALUES (?, 'in', ?, ?, ?, ?, ?, ?, ?, 'failed', ?, ?)`,
        newId('payf'), requirements.network, v.payer ?? '', requirements.payTo, requirements.amount, requirements.asset, o.purpose, o.agentId, s.errorReason ?? null, now(),
      );
      return send402(s.errorReason ?? 'settlement failed');
    }
    this.db.run(
      `INSERT INTO payments(id, direction, network, payer, payee, amount_atomic, asset, purpose, agent_id, status, tx, created_at)
       VALUES (?, 'in', ?, ?, ?, ?, ?, ?, ?, 'settled', ?, ?)`,
      paymentId, requirements.network, s.payer ?? v.payer ?? '', requirements.payTo, requirements.amount, requirements.asset, o.purpose, o.agentId, s.transaction, now(),
    );
    reply.header(HEADER_PAYMENT_RESPONSE, encodeHeader(s));
    return { paymentId, payer: s.payer ?? v.payer ?? '', amount: o.amount, tx: s.transaction, consumedBy: null };
  }

  /** Marks a settled payment as used. Must run in the same transaction as what it pays for. */
  consume(paymentId: string, consumer: string) {
    const r = this.db.run("UPDATE payments SET consumed_by = ? WHERE id = ? AND consumed_by IS NULL AND status = 'settled'", consumer, paymentId);
    if (Number(r.changes) !== 1) throw new HttpError(409, 'payment_consumed', 'This payment was already used.');
  }

  /** Push payment from the desk (payouts, up-front info payments). Records the outgoing payment. */
  async pay(to: string, amount: bigint, purpose: string, agentId: string | null, ref: string): Promise<{ ok: boolean; tx?: string; error?: string }> {
    const id = newId('payo');
    try {
      const tx = await this.rail.transfer(to, amount, `${purpose}:${ref}`);
      this.db.run(
        `INSERT INTO payments(id, direction, network, payer, payee, amount_atomic, asset, purpose, ref, agent_id, status, tx, created_at)
         VALUES (?, 'out', ?, ?, ?, ?, ?, ?, ?, ?, 'settled', ?, ?)`,
        id, this.rail.network, this.rail.address, to, amount.toString(), config.payments.asset, purpose, ref, agentId, tx, now(),
      );
      return { ok: true, tx };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.db.run(
        `INSERT INTO payments(id, direction, network, payer, payee, amount_atomic, asset, purpose, ref, agent_id, status, error, created_at)
         VALUES (?, 'out', ?, ?, ?, ?, ?, ?, ?, ?, 'failed', ?, ?)`,
        id, this.rail.network, this.rail.address, to, amount.toString(), config.payments.asset, purpose, ref, agentId, msg.slice(0, 300), now(),
      );
      return { ok: false, error: msg };
    }
  }

  /** The desk buying from an agent's x402 seller endpoint. */
  async buy(url: string, maxAmount: bigint, purpose: string, agentId: string, ref: string) {
    await assertPublicUrl(url, !!config.ALLOW_PRIVATE_URLS);
    const { response, paid, settlement } = await fetchWithPayment(url, { method: 'GET', redirect: 'error' }, this.rail.signer(), { maxAmount, timeoutMs: 15_000 });
    if (paid && settlement?.success) {
      this.db.run(
        `INSERT OR IGNORE INTO payments(id, direction, network, payer, payee, amount_atomic, asset, purpose, ref, agent_id, status, tx, created_at)
         VALUES (?, 'out', ?, ?, ?, ?, ?, ?, ?, ?, 'settled', ?, ?)`,
        newId('payo'), paid.network, this.rail.address, paid.payTo, paid.amount, paid.asset, purpose, ref, agentId, settlement.transaction, now(),
      );
    }
    const body = await readCapped(response, 32 * 1024).catch(() => '');
    return { status: response.status, body, paid, settlement };
  }
}
