import type { OrderInput, OrderResult, PaperEngine } from './paper';

export type AccountView = NonNullable<ReturnType<PaperEngine['account']>>;

/** Where an agent's orders go. User agents always trade the paper books; the fund may trade Hyperliquid. */
export interface Venue {
  readonly kind: 'paper' | 'hyperliquid';
  account(): Promise<AccountView>;
  placeOrder(o: OrderInput): Promise<OrderResult>;
  cancelOrder(orderId: string): Promise<boolean>;
  cancelAll(coin?: string): Promise<number>;
  closePosition(coin: string, fraction: number, runId: string | null, note?: string): Promise<OrderResult>;
  setProtection(coin: string, slPx: number | null | undefined, tpPx: number | null | undefined): Promise<{ ok: boolean; message: string }>;
}

export class PaperVenue implements Venue {
  readonly kind = 'paper' as const;
  constructor(
    private paper: PaperEngine,
    private agentId: string,
  ) {}
  async account() {
    const a = this.paper.account(this.agentId);
    if (!a) throw new Error('agent has no paper account');
    return a;
  }
  placeOrder(o: OrderInput) {
    return this.paper.placeOrder(this.agentId, o);
  }
  async cancelOrder(orderId: string) {
    return this.paper.cancelOrder(this.agentId, orderId);
  }
  async cancelAll(coin?: string) {
    return this.paper.cancelAll(this.agentId, coin);
  }
  closePosition(coin: string, fraction: number, runId: string | null, note?: string) {
    return this.paper.closePosition(this.agentId, coin, fraction, runId, note);
  }
  async setProtection(coin: string, slPx: number | null | undefined, tpPx: number | null | undefined) {
    return this.paper.setProtection(this.agentId, coin, slPx, tpPx);
  }
}
