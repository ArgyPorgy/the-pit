export interface MarketRow {
  coin: string;
  mid: number | null;
  mark: number | null;
  oracle: number | null;
  fundingHourly: number | null;
  fundingAnnualPct: number | null;
  openInterest: number | null;
  openInterestUsd: number | null;
  change24hPct: number | null;
  volume24hUsd: number | null;
  maxLeverage: number;
  szDecimals: number;
  fresh: boolean;
  updatedAt: number;
}

export interface HcsLink {
  id: number;
  topic: string;
  refType: string;
  refId: string;
  hash: string;
  prevHash: string;
  status: 'on_hedera' | 'publishing' | 'local_only';
  topicId: string | null;
  seq: number | null;
  url: string | null;
  mirrorUrl: string | null;
  createdAt: number;
  sentAt: number | null;
}

export interface BoardRow {
  id: string;
  slug: string;
  name: string;
  kind: 'user' | 'fund';
  owner: string;
  model: string;
  status: 'running' | 'paused' | 'error' | 'deleted';
  statusNote: string | null;
  markets: string[];
  intervalMin: number;
  equity: number;
  startEquity: number;
  pnl: number;
  pnlPct: number;
  dayPnl: number;
  trades: number;
  winRate: number | null;
  maxDrawdownPct: number;
  grossNotional: number;
  leverage: number;
  positions: { coin: string; side: 'long' | 'short'; notional: number; unrealizedPnl: number }[];
  liquidations: number;
  weight: number;
  score: number;
  lastRunAt: number | null;
  nextRunAt: number | null;
  createdAt: number;
  thinking?: boolean;
  ens?: string | null;
  challenge?: ChallengeState | null;
}

export type ChallengeState = 'active' | 'passed' | 'failed';

export interface ChallengeInfo {
  state: ChallengeState;
  endedAt: number | null;
  endEquity: number | null;
  maxLossPct: number;
  targetPct: number;
  floorEquity: number;
  targetEquity: number;
}

export interface AgentView {
  id: string;
  slug: string;
  name: string;
  kind: 'user' | 'fund';
  owner: string;
  isOwner: boolean;
  model: string;
  modelName: string;
  strategy: string | null;
  strategyPublic: boolean;
  strategyHash: string;
  markets: string[];
  maxLeverage: number;
  intervalMin: number;
  status: 'running' | 'paused' | 'error' | 'deleted';
  statusNote: string | null;
  thinking: boolean;
  lastRunAt: number | null;
  nextRunAt: number | null;
  nextReason: string | null;
  createdAt: number;
  keyHint: string | null;
  keySource: 'shared' | 'own' | 'fund';
  ens: string | null;
  challenge: ChallengeInfo | null;
  entryPayment: string | null;
}

export interface Position {
  coin: string;
  side: 'long' | 'short';
  size: number;
  signedSize: number;
  entryPx: number;
  markPx: number;
  notional: number;
  unrealizedPnl: number;
  roePct: number;
  leverage: number;
  margin: number;
  liqPx: number | null;
  slPx: number | null;
  tpPx: number | null;
  fundingSinceOpen: number;
  openedAt: number;
  fresh: boolean;
}

export interface OrderView {
  id: string;
  runId: string | null;
  coin: string;
  side: 'buy' | 'sell';
  type: 'market' | 'limit';
  size: number;
  limitPx: number | null;
  leverage: number;
  reduceOnly: boolean;
  slPx: number | null;
  tpPx: number | null;
  status: 'open' | 'filled' | 'cancelled' | 'rejected';
  note: string | null;
  reason: string | null;
  createdAt: number;
  closedAt: number | null;
}

export interface Account {
  agentId: string;
  startEquity: number;
  cash: number;
  equity: number;
  pnl: number;
  pnlPct: number;
  dayPnl: number;
  unrealizedPnl: number;
  realizedPnl: number;
  feesPaid: number;
  fundingPaid: number;
  marginUsed: number;
  orderMargin: number;
  available: number;
  maintenance: number;
  grossNotional: number;
  leverage: number;
  peakEquity: number;
  maxDrawdownPct: number;
  trades: number;
  wins: number;
  winRate: number | null;
  liquidations: number;
  venue: 'paper' | 'hyperliquid';
  positions: Position[];
  openOrders: OrderView[];
  updatedAt: number;
}

export interface Fill {
  id: string;
  agentId: string;
  agentSlug?: string;
  agentName?: string;
  orderId: string | null;
  coin: string;
  side: 'buy' | 'sell';
  size: number;
  px: number;
  notional: number;
  fee: number;
  liquidity: 'taker' | 'maker';
  kind: string;
  realizedPnl: number;
  venue: 'paper' | 'hyperliquid';
  ts: number;
  hcs?: HcsLink | null;
}

export interface RunStep {
  idx: number;
  tool: string;
  input: unknown;
  output: unknown;
  ok: boolean;
  ts: number;
}

export interface Run {
  id: string;
  trigger: 'schedule' | 'chat' | 'manual';
  status: 'running' | 'ok' | 'error';
  summary: string | null;
  private: boolean;
  error: string | null;
  model: string;
  steps: RunStep[];
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  equity: number | null;
  startedAt: number;
  finishedAt: number | null;
  hcs: HcsLink | null;
}

export interface ModelOption {
  id: string;
  name: string;
  family: string;
  description: string;
  inputPrice: number;
  outputPrice: number;
  context: number;
  reasoning: boolean;
  releaseDate: string | null;
  /** Allowed on the server's shared key. */
  shared: boolean;
}

export interface AppConfig {
  publicUrl: string;
  markets: string[];
  startEquity: number;
  intervalMin: number;
  sharedKey: {
    enabled: boolean;
    available: boolean;
    blocker: string | null;
    defaultModel: string;
    maxInputPerM: number;
    maxOutputPerM: number;
    dailyBudgetUsd: number;
    perAgentDailyUsd: number;
    spentTodayUsd: number;
    remainingUsd: number | null;
  };
  maxLeverage: number;
  maxAgentsPerOwner: number;
  maxSteps: number;
  fees: { takerRate: number; makerRate: number };
  fund: { slug: string; name: string; mode: 'waiting' | 'live' };
  hedera: { enabled: boolean; network: string; topics: { key: string; topicId: string | null; url: string | null; sent: number; total: number; pending: number; lastError: string | null }[] };
  ens: { enabled: boolean; parent: string | null; chain: string; resolver: string | null; signer: string; gateway: string; appUrl: string | null };
  payments: { enabled: boolean; network: string; priceUsd: number; asset: string; decimals: number; assetUsdPrice: number; payTo: string; facilitator: string | null };
  challenge: { maxLossPct: number; targetPct: number; feeUsd: number; feeEnabled: boolean; rewardPusd: number; rewardSymbol?: string; rewardLive: boolean };
  killSwitch: boolean;
}
