import { base64JsonDecode, base64JsonEncode, canonicalJson, isHex, randomHex } from './encoding';
import { signMessage, verifyMessage } from './keys';

/**
 * x402 protocol, version 2 (the version Blocky402 and current facilitators speak).
 *
 *  1. Client requests a paid resource.
 *  2. Server answers HTTP 402 with a PAYMENT-REQUIRED header (base64 JSON PaymentRequired)
 *     and the same JSON as the body.
 *  3. Client picks one `accepts` entry, builds a scheme-specific payload, and retries with a
 *     PAYMENT-SIGNATURE header (base64 JSON PaymentPayload). Legacy X-PAYMENT is accepted.
 *  4. Server asks a facilitator to /verify then /settle, does the work, and returns the
 *     settlement as a PAYMENT-RESPONSE header (base64 JSON SettlementResponse).
 */

export const X402_VERSION = 2 as const;
export const HEADER_PAYMENT_REQUIRED = 'payment-required';
export const HEADER_PAYMENT_SIGNATURE = 'payment-signature';
export const HEADER_PAYMENT_LEGACY = 'x-payment';
export const HEADER_PAYMENT_RESPONSE = 'payment-response';

/** The local development network. Real deployments use `hedera:testnet` / `hedera:mainnet`. */
export const LOCAL_NETWORK = 'pit:local';
/** Local dev dollar, 6 decimals like USDC. */
export const LOCAL_ASSET = 'PUSD';
export const USD_DECIMALS = 6;

export interface PaymentRequirements {
  scheme: 'exact';
  network: string;
  /** Atomic units of `asset`, as a decimal string. */
  amount: string;
  asset: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra?: Record<string, unknown>;
}

export interface ResourceInfo {
  url: string;
  description?: string;
  mimeType?: string;
}

export interface PaymentRequired {
  x402Version: typeof X402_VERSION;
  error?: string;
  resource: ResourceInfo;
  accepts: PaymentRequirements[];
}

export interface PaymentPayload {
  x402Version: typeof X402_VERSION;
  resource?: ResourceInfo;
  accepted: PaymentRequirements;
  payload: Record<string, unknown>;
}

export interface VerifyResponse {
  isValid: boolean;
  payer?: string;
  invalidReason?: string;
  invalidMessage?: string;
}

export interface SettlementResponse {
  success: boolean;
  transaction: string;
  network: string;
  payer?: string;
  errorReason?: string;
  errorMessage?: string;
}

export const encodeHeader = base64JsonEncode;
export const decodeHeader = base64JsonDecode;

export function requirementsEqual(a: PaymentRequirements, b: PaymentRequirements): boolean {
  return (
    a.scheme === b.scheme &&
    a.network === b.network &&
    a.amount === b.amount &&
    a.asset === b.asset &&
    a.payTo === b.payTo
  );
}

/** Parse and shape-check a PaymentPayload from an untrusted header. Returns null if malformed. */
export function parsePaymentHeader(header: string | undefined | null): PaymentPayload | null {
  if (!header || header.length > 16_384) return null;
  let v: unknown;
  try {
    v = base64JsonDecode(header);
  } catch {
    return null;
  }
  if (!v || typeof v !== 'object') return null;
  const p = v as Partial<PaymentPayload>;
  if (p.x402Version !== X402_VERSION) return null;
  const acc = p.accepted as Partial<PaymentRequirements> | undefined;
  if (!acc || acc.scheme !== 'exact' || typeof acc.network !== 'string' || typeof acc.amount !== 'string') return null;
  if (typeof acc.asset !== 'string' || typeof acc.payTo !== 'string') return null;
  if (!/^\d{1,30}$/.test(acc.amount)) return null;
  if (!p.payload || typeof p.payload !== 'object') return null;
  return p as PaymentPayload;
}

// ---------------------------------------------------------------------------------------------
// `exact` scheme on the local network: an EIP-3009-style signed transfer authorization.
// ---------------------------------------------------------------------------------------------

export interface LocalAuthorization {
  network: string;
  asset: string;
  from: string; // ed25519 public key hex
  to: string;
  value: string; // atomic
  validAfter: number; // unix seconds
  validBefore: number; // unix seconds
  nonce: string; // 32-byte hex
}

export interface LocalExactPayload {
  authorization: LocalAuthorization;
  signature: string;
}

const LOCAL_DOMAIN = 'pit-x402:exact:v1:';

export function signLocalAuthorization(privateKeyHex: string, auth: LocalAuthorization): string {
  return signMessage(privateKeyHex, LOCAL_DOMAIN, canonicalJson(auth));
}

export function verifyLocalAuthorization(payload: LocalExactPayload): boolean {
  const a = payload.authorization;
  return verifyMessage(a.from, LOCAL_DOMAIN, canonicalJson(a), payload.signature);
}

export function buildLocalPayment(
  requirements: PaymentRequirements,
  wallet: { privateKey: string; publicKey: string },
  nowSec = Math.floor(Date.now() / 1000),
): PaymentPayload {
  const authorization: LocalAuthorization = {
    network: requirements.network,
    asset: requirements.asset,
    from: wallet.publicKey,
    to: requirements.payTo,
    value: requirements.amount,
    validAfter: nowSec - 5,
    validBefore: nowSec + Math.max(30, Math.min(requirements.maxTimeoutSeconds, 600)),
    nonce: randomHex(32),
  };
  const payload: LocalExactPayload = { authorization, signature: signLocalAuthorization(wallet.privateKey, authorization) };
  return { x402Version: X402_VERSION, accepted: requirements, payload: payload as unknown as Record<string, unknown> };
}

export function asLocalPayload(payload: Record<string, unknown>): LocalExactPayload | null {
  const p = payload as Partial<LocalExactPayload>;
  const a = p.authorization as Partial<LocalAuthorization> | undefined;
  if (!a || typeof p.signature !== 'string') return null;
  if (typeof a.from !== 'string' || !isHex(a.from, 32)) return null;
  if (typeof a.to !== 'string' || typeof a.value !== 'string' || !/^\d{1,30}$/.test(a.value)) return null;
  if (typeof a.network !== 'string' || typeof a.asset !== 'string') return null;
  if (!Number.isInteger(a.validAfter) || !Number.isInteger(a.validBefore)) return null;
  if (typeof a.nonce !== 'string' || !isHex(a.nonce, 32)) return null;
  return p as LocalExactPayload;
}

// ---------------------------------------------------------------------------------------------
// Money helpers. Real money is always integer atomic units; floats are display only.
// ---------------------------------------------------------------------------------------------

export function usdToAtomic(usd: number, decimals = USD_DECIMALS): bigint {
  if (!Number.isFinite(usd)) throw new RangeError('usdToAtomic: non-finite');
  return BigInt(Math.round(usd * 10 ** decimals));
}

export function atomicToUsd(atomic: bigint | string, decimals = USD_DECIMALS): number {
  return Number(BigInt(atomic)) / 10 ** decimals;
}
