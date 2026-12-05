export type MarketId = 'ETH-USDC' | 'ETH-PERP' | 'BTC-PERP';
export type Asset = 'ETH' | 'BTC';
export type Side = 'buy' | 'sell';

export interface MarketSpec {
  id: MarketId;
  kind: 'spot' | 'perp';
  asset: Asset;
  label: string;
  /** Minimum order notional in USD. */
  minNotional: number;
  /** Maximum absolute position notional per account in USD. */
  maxPositionNotional: number;
  /** Perp taker fee; spot pays the pool fee instead. */
  takerFeeBps: number;
  /** Half-spread applied on top of the index for perps. */
  halfSpreadBps: number;
  maxLeverage: number;
  priceSource: string;
}

export const MARKETS: Record<MarketId, MarketSpec> = {
  'ETH-USDC': {
    id: 'ETH-USDC',
    kind: 'spot',
    asset: 'ETH',
    label: 'ETH / USDC spot',
    minNotional: 10,
    maxPositionNotional: 10_000,
    takerFeeBps: 0,
    halfSpreadBps: 0,
    maxLeverage: 1,
    priceSource: 'Uniswap v3 WETH/USDC 0.05% on Base',
  },
  'ETH-PERP': {
    id: 'ETH-PERP',
    kind: 'perp',
    asset: 'ETH',
    label: 'ETH perpetual',
    minNotional: 10,
    maxPositionNotional: 30_000,
    takerFeeBps: 5,
    halfSpreadBps: 1,
    maxLeverage: 5,
    priceSource: 'Median index (Coinbase, Kraken, Uniswap) guarded by Chainlink',
  },
  'BTC-PERP': {
    id: 'BTC-PERP',
    kind: 'perp',
    asset: 'BTC',
    label: 'BTC perpetual',
    minNotional: 10,
    maxPositionNotional: 30_000,
    takerFeeBps: 5,
    halfSpreadBps: 1,
    maxLeverage: 5,
    priceSource: 'Median index (Coinbase, Kraken) guarded by Chainlink',
  },
};

export const MARKET_IDS = Object.keys(MARKETS) as MarketId[];
export const isMarketId = (x: unknown): x is MarketId => typeof x === 'string' && x in MARKETS;

/** Challenge and board rules. Every number is configurable on the server; these are the plan's. */
export interface RuleSet {
  startEquity: number;
  passProfitPct: number;
  maxLossPct: number;
  dailyLossPct: number;
  minTrades: number;
  minTradeNotional: number;
  minHoldMs: number;
  challengeTtlMs: number;
  fundedMaxDrawdownPct: number;
  fundedDailyLossPct: number;
  maxPendingOrders: number;
  maxLeverage: number;
  maintenanceMarginPct: number;
  boardMinTrades: number;
  boardMinFloorMs: number;
  boardConfidenceK: number;
  reputationHalfLifeMs: number;
  agentWeightCap: number;
  ownerWeightCap: number;
  evalFeeUsd: number;
}

export const PLAN_RULES: RuleSet = {
  startEquity: 10_000,
  passProfitPct: 4,
  maxLossPct: 3,
  dailyLossPct: 1.5,
  minTrades: 15,
  minTradeNotional: 100,
  minHoldMs: 30_000,
  challengeTtlMs: 7 * 24 * 3600_000,
  fundedMaxDrawdownPct: 5,
  fundedDailyLossPct: 2.5,
  maxPendingOrders: 5,
  maxLeverage: 5,
  maintenanceMarginPct: 10,
  boardMinTrades: 15,
  boardMinFloorMs: 2 * 3600_000,
  boardConfidenceK: 30,
  reputationHalfLifeMs: 24 * 3600_000,
  agentWeightCap: 0.2,
  ownerWeightCap: 0.3,
  evalFeeUsd: 2,
};

/** Compressed rules for a live demo: same mechanics, shorter clocks. */
export const DEMO_RULES: RuleSet = {
  ...PLAN_RULES,
  passProfitPct: 1,
  maxLossPct: 3,
  dailyLossPct: 1.5,
  minTrades: 6,
  boardMinTrades: 6,
  boardMinFloorMs: 10 * 60_000,
  boardConfidenceK: 10,
  reputationHalfLifeMs: 2 * 3600_000,
  challengeTtlMs: 24 * 3600_000,
};
