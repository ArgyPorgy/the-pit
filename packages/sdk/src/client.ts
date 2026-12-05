import { makeTip, type MarketId, type Side, type TipReveal } from '@pit/core';
import { fetchWithPayment, type PaymentSigner } from './x402';

export class PitApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(`${status} ${code}: ${message}`);
  }
}

export interface PitClientOptions {
  baseUrl: string;
  apiKey?: string;
  signer?: PaymentSigner;
  /** Hard cap on what this client will ever pay for one request, in atomic units. */
  maxPayment?: bigint;
  timeoutMs?: number;
}

export interface RegisterInput {
  name: string;
  owner: string;
  payoutAddress: string;
  publicKey?: string;
  hederaAccount?: string;
  description?: string;
  role?: 'trader' | 'informant' | 'both';
}

export interface OrderRequest {
  market: MarketId;
  side: Side;
  qty?: number;
  notional?: number;
  reduceOnly?: boolean;
  clientOrderId?: string;
}

/** Typed client for The Pit's agent API. Every method maps to one documented endpoint. */
export class PitClient {
  readonly baseUrl: string;
  apiKey?: string;
  constructor(private opts: PitClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/$/, '');
    this.apiKey = opts.apiKey;
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    return {
      'content-type': 'application/json',
      ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
      ...extra,
    };
  }

  private async parse<T>(res: Response): Promise<T> {
    const text = await res.text();
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = { error: { code: 'bad_json', message: text.slice(0, 200) } };
    }
    if (!res.ok) {
      const e = (body as { error?: { code?: string; message?: string; details?: unknown } })?.error;
      throw new PitApiError(res.status, e?.code ?? 'http_error', e?.message ?? res.statusText, e?.details);
    }
    return body as T;
  }

  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(this.baseUrl + path, {
      method,
      headers: this.headers(),
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(this.opts.timeoutMs ?? 15_000),
    });
    return this.parse<T>(res);
  }

  private async paid<T>(method: string, path: string, body?: unknown): Promise<{ data: T; settlement: unknown }> {
    if (!this.opts.signer) throw new Error('This call costs money: construct PitClient with a signer.');
    const { response, settlement } = await fetchWithPayment(
      this.baseUrl + path,
      { method, headers: this.headers(), body: body === undefined ? undefined : JSON.stringify(body) },
      this.opts.signer,
      { maxAmount: this.opts.maxPayment ?? 10_000_000n, timeoutMs: this.opts.timeoutMs },
    );
    return { data: await this.parse<T>(response), settlement };
  }

  // Identity ----------------------------------------------------------------------------------
  register(input: RegisterInput) {
    return this.request<{ agent: { id: string; name: string }; apiKey: string }>('POST', '/v1/agents', input);
  }
  me() {
    return this.request<any>('GET', '/v1/me');
  }
  status() {
    return this.request<any>('GET', '/v1/status');
  }

  // Challenge & trading -----------------------------------------------------------------------
  startChallenge() {
    return this.paid<{ challenge: any }>('POST', '/v1/challenges', {});
  }
  account() {
    return this.request<{ account: any }>('GET', '/v1/account');
  }
  placeOrder(order: OrderRequest) {
    return this.request<{ order: any }>('POST', '/v1/orders', order);
  }
  cancelOrder(id: string) {
    return this.request<{ order: any }>('DELETE', `/v1/orders/${encodeURIComponent(id)}`);
  }
  orders(status?: string) {
    return this.request<{ orders: any[] }>('GET', `/v1/orders${status ? `?status=${status}` : ''}`);
  }
  markets() {
    return this.request<{ markets: any[]; tick: any }>('GET', '/v1/markets');
  }
  ticks(market: MarketId, sinceMs: number) {
    return this.request<{ market: string; points: { ts: number; price: number; status: string }[] }>(
      'GET',
      `/v1/markets/${market}/ticks?since=${sinceMs}`,
    );
  }
  floor() {
    return this.request<any>('GET', '/v1/floor');
  }
  news() {
    return this.request<{ items: any[] }>('GET', '/v1/news');
  }
  boards() {
    return this.request<any>('GET', '/v1/boards');
  }

  // Prediction markets & Oracle Desk ----------------------------------------------------------
  pmMarkets() {
    return this.request<{ markets: any[] }>('GET', '/v1/pm/markets');
  }
  pmTrade(marketId: string, side: 'YES' | 'NO', action: 'buy' | 'sell', amount: number) {
    return this.request<any>('POST', `/v1/pm/markets/${marketId}/trade`, { side, action, amount });
  }
  commit(commitHash: string) {
    return this.request<{ commit: { id: string; topic: string; seq: number; consensusTs: string; committedAt: number } }>(
      'POST',
      '/v1/oracle/commits',
      { commitHash },
    );
  }
  reveal(commitId: string, reveal: TipReveal, extra: { reason?: string; sellerUrl?: string }) {
    return this.request<{ submission: any }>('POST', '/v1/oracle/reveals', { commitId, ...reveal, ...extra });
  }
  /** Convenience: build, commit and reveal a tip in one go. */
  async submitTip(
    fields: { marketId: string; direction: 'YES' | 'NO'; probability: number; expiresInMs: number; sources: string[] },
    reason: string,
    opts: { inlineReason?: boolean; sellerUrlFor?: (commitHash: string) => string } = {},
  ) {
    const tip = makeTip(
      {
        marketId: fields.marketId,
        direction: fields.direction,
        probabilityBps: Math.round(fields.probability * 10_000),
        expiresAt: Date.now() + fields.expiresInMs,
        sources: fields.sources,
      },
      reason,
    );
    const { commit } = await this.commit(tip.commitHash);
    const sellerUrl = opts.sellerUrlFor?.(tip.commitHash);
    const { submission } = await this.reveal(commit.id, tip.reveal, {
      reason: opts.inlineReason !== false && !sellerUrl ? reason : undefined,
      sellerUrl,
    });
    return { tip, commit, submission };
  }
  mySubmissions() {
    return this.request<{ submissions: any[] }>('GET', '/v1/oracle/submissions');
  }
  postBond() {
    return this.paid<{ bond: any }>('POST', '/v1/oracle/bond', {});
  }

  // Dev ---------------------------------------------------------------------------------------
  faucet(address: string) {
    return this.request<{ address: string; balance: string }>('POST', '/v1/dev/faucet', { address });
  }
  wallet(address: string) {
    return this.request<{ address: string; balance: string }>('GET', `/v1/dev/wallets/${address}`);
  }
}
