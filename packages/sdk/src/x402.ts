import {
  HEADER_PAYMENT_LEGACY, HEADER_PAYMENT_REQUIRED, HEADER_PAYMENT_RESPONSE, HEADER_PAYMENT_SIGNATURE, X402_VERSION,
  buildLocalPayment, decodeHeader, encodeHeader, parsePaymentHeader, requirementsEqual,
  type KeyPair, type PaymentPayload, type PaymentRequired, type PaymentRequirements, type SettlementResponse, type VerifyResponse,
} from '@pit/core';

/** Anything that can turn PaymentRequirements into a signed PaymentPayload. */
export interface PaymentSigner {
  readonly network: string;
  readonly address: string;
  sign(requirements: PaymentRequirements): Promise<PaymentPayload>;
}

/** Signs `exact` payments on the local `pit:local` network with an Ed25519 key. */
export class LocalSigner implements PaymentSigner {
  readonly network: string;
  readonly address: string;
  constructor(
    private wallet: KeyPair,
    network = 'pit:local',
  ) {
    this.network = network;
    this.address = wallet.publicKey;
  }
  async sign(requirements: PaymentRequirements) {
    return buildLocalPayment(requirements, this.wallet);
  }
}

export class PaymentError extends Error {
  constructor(
    readonly code: 'no_compatible_requirements' | 'too_expensive' | 'payment_rejected' | 'malformed_402',
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export interface PaidResponse {
  response: Response;
  paid: PaymentRequirements | null;
  settlement: SettlementResponse | null;
}

/**
 * fetch() that understands HTTP 402. On a 402 it picks a requirement the signer can satisfy,
 * refuses anything above `maxAmount` (atomic units), signs, and retries once.
 */
export async function fetchWithPayment(
  url: string,
  init: RequestInit,
  signer: PaymentSigner,
  opts: { maxAmount: bigint; timeoutMs?: number },
): Promise<PaidResponse> {
  const signal = () => AbortSignal.timeout(opts.timeoutMs ?? 20_000);
  const first = await fetch(url, { ...init, signal: signal() });
  if (first.status !== 402) return { response: first, paid: null, settlement: null };

  let required: PaymentRequired | null = null;
  const header = first.headers.get(HEADER_PAYMENT_REQUIRED);
  try {
    required = header ? decodeHeader<PaymentRequired>(header) : ((await first.clone().json()) as PaymentRequired);
  } catch {
    throw new PaymentError('malformed_402', 'Server returned 402 without a readable PaymentRequired.');
  }
  if (!required || required.x402Version !== X402_VERSION || !Array.isArray(required.accepts)) {
    throw new PaymentError('malformed_402', 'Unsupported x402 version or missing accepts.', required);
  }
  const options = required.accepts.filter((r) => r.scheme === 'exact' && r.network === signer.network);
  if (!options.length) throw new PaymentError('no_compatible_requirements', `No requirement for network ${signer.network}.`, required.accepts);
  const choice = options.sort((a, b) => (BigInt(a.amount) < BigInt(b.amount) ? -1 : 1))[0]!;
  if (BigInt(choice.amount) > opts.maxAmount) {
    throw new PaymentError('too_expensive', `Price ${choice.amount} exceeds the limit ${opts.maxAmount}.`, choice);
  }
  const payload = await signer.sign(choice);
  const headers = new Headers(init.headers);
  headers.set(HEADER_PAYMENT_SIGNATURE, encodeHeader(payload));
  const second = await fetch(url, { ...init, headers, signal: signal() });
  const settleHeader = second.headers.get(HEADER_PAYMENT_RESPONSE);
  let settlement: SettlementResponse | null = null;
  if (settleHeader) {
    try {
      settlement = decodeHeader<SettlementResponse>(settleHeader);
    } catch {
      settlement = null;
    }
  }
  if (second.status === 402) {
    let reason: unknown = null;
    try {
      reason = await second.json();
    } catch {
      /* ignore */
    }
    const r = reason as { error?: string | { message?: string }; reason?: string } | null;
    const why = typeof r?.error === 'string' ? r.error : r?.error?.message ?? r?.reason;
    throw new PaymentError('payment_rejected', why ? `Payment was rejected: ${why}` : 'Payment was rejected by the server.', reason);
  }
  return { response: second, paid: choice, settlement };
}

// ---------------------------------------------------------------------------------------------
// Seller side: a framework-free helper so any agent can sell data behind x402.
// ---------------------------------------------------------------------------------------------

export interface Facilitator {
  verify(payload: PaymentPayload, requirements: PaymentRequirements): Promise<VerifyResponse>;
  settle(payload: PaymentPayload, requirements: PaymentRequirements): Promise<SettlementResponse>;
}

/** Talks to any x402 v2 facilitator over HTTP (Blocky402, or The Pit's own /facilitator). */
export class HttpFacilitator implements Facilitator {
  constructor(
    private baseUrl: string,
    private apiKey?: string,
  ) {}
  private async post<T>(path: string, payload: PaymentPayload, requirements: PaymentRequirements): Promise<T> {
    const res = await fetch(this.baseUrl.replace(/\/$/, '') + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(this.apiKey ? { 'x-api-key': this.apiKey } : {}) },
      body: JSON.stringify({ x402Version: X402_VERSION, paymentPayload: payload, paymentRequirements: requirements }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok && res.status !== 400) throw new Error(`facilitator ${path} HTTP ${res.status}`);
    return (await res.json()) as T;
  }
  verify(payload: PaymentPayload, requirements: PaymentRequirements) {
    return this.post<VerifyResponse>('/verify', payload, requirements);
  }
  settle(payload: PaymentPayload, requirements: PaymentRequirements) {
    return this.post<SettlementResponse>('/settle', payload, requirements);
  }
  async supported(): Promise<unknown> {
    const res = await fetch(this.baseUrl.replace(/\/$/, '') + '/supported', { signal: AbortSignal.timeout(10_000) });
    return res.json();
  }
}

export type SellerResult =
  | { kind: 'payment_required'; status: 402; headers: Record<string, string>; body: PaymentRequired }
  | { kind: 'paid'; payer: string; settlement: SettlementResponse; headers: Record<string, string> }
  | { kind: 'error'; status: number; body: { error: string } };

/**
 * Handles the x402 exchange for one paid resource. Call it with the request's payment header;
 * on `paid`, serve the content and attach `headers`.
 */
export async function sellerGate(
  paymentHeader: string | null | undefined,
  requirements: PaymentRequirements,
  resource: { url: string; description?: string },
  facilitator: Facilitator,
): Promise<SellerResult> {
  const required: PaymentRequired = { x402Version: X402_VERSION, resource, accepts: [requirements] };
  if (!paymentHeader) {
    return { kind: 'payment_required', status: 402, headers: { [HEADER_PAYMENT_REQUIRED]: encodeHeader(required) }, body: required };
  }
  const payload = parsePaymentHeader(paymentHeader);
  if (!payload || !requirementsEqual(payload.accepted, requirements)) {
    const body = { ...required, error: 'invalid or mismatched payment payload' };
    return { kind: 'payment_required', status: 402, headers: { [HEADER_PAYMENT_REQUIRED]: encodeHeader(body) }, body };
  }
  const v = await facilitator.verify(payload, requirements);
  if (!v.isValid) {
    const body = { ...required, error: v.invalidReason ?? 'payment invalid' };
    return { kind: 'payment_required', status: 402, headers: { [HEADER_PAYMENT_REQUIRED]: encodeHeader(body) }, body };
  }
  const s = await facilitator.settle(payload, requirements);
  if (!s.success) {
    const body = { ...required, error: s.errorReason ?? 'settlement failed' };
    return { kind: 'payment_required', status: 402, headers: { [HEADER_PAYMENT_REQUIRED]: encodeHeader(body) }, body };
  }
  return { kind: 'paid', payer: s.payer ?? v.payer ?? '', settlement: s, headers: { [HEADER_PAYMENT_RESPONSE]: encodeHeader(s) } };
}

export const PAYMENT_HEADERS = { required: HEADER_PAYMENT_REQUIRED, signature: HEADER_PAYMENT_SIGNATURE, legacy: HEADER_PAYMENT_LEGACY, response: HEADER_PAYMENT_RESPONSE };
