// Numerical building blocks shared by the engine, the funds and the house agents.

export const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
export const round = (x: number, dp = 6) => {
  const f = 10 ** dp;
  return Math.round((x + Number.EPSILON * Math.sign(x)) * f) / f;
};

export function mean(xs: number[]): number {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;
}

/** Sample standard deviation. */
export function stdev(xs: number[]): number {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1));
}

export function median(xs: number[]): number {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

export function ema(xs: number[], period: number): number[] {
  const k = 2 / (period + 1);
  const out: number[] = [];
  let prev = xs[0] ?? 0;
  for (const x of xs) {
    prev = x * k + prev * (1 - k);
    out.push(prev);
  }
  return out;
}

/** Standard normal CDF (Abramowitz & Stegun 7.1.26, |error| < 1.5e-7). */
export function normCdf(x: number): number {
  const t = 1 / (1 + 0.3275911 * Math.abs(x) / Math.SQRT2);
  const y =
    1 -
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
      t *
      Math.exp(-(x * x) / 2);
  return x >= 0 ? 0.5 * (1 + y) : 0.5 * (1 - y);
}

/** P(S_T >= K) under a driftless lognormal model: a cash-or-nothing digital's probability. */
export function digitalProbability(spot: number, strike: number, sigmaAnnual: number, yearsToExpiry: number): number {
  if (!(spot > 0) || !(strike > 0)) return 0.5;
  if (yearsToExpiry <= 0 || sigmaAnnual <= 0) return spot >= strike ? 1 : 0;
  const sd = sigmaAnnual * Math.sqrt(yearsToExpiry);
  const d2 = (Math.log(spot / strike) - 0.5 * sd * sd) / sd;
  return normCdf(d2);
}

/** Annualised volatility from a price series sampled every `intervalMs`. */
export function realizedVol(prices: number[], intervalMs: number): number {
  const rets: number[] = [];
  for (let i = 1; i < prices.length; i++) {
    const a = prices[i - 1]!;
    const b = prices[i]!;
    if (a > 0 && b > 0) rets.push(Math.log(b / a));
  }
  if (rets.length < 5) return 0;
  const perYear = (365 * 24 * 3600 * 1000) / intervalMs;
  return stdev(rets) * Math.sqrt(perYear);
}

export const brier = (p: number, outcome: 0 | 1) => (p - outcome) ** 2;
export const logit = (p: number) => Math.log(p / (1 - p));
export const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));

/** Exponential decay weight for an event `ageMs` old with the given half-life. */
export const decay = (ageMs: number, halfLifeMs: number) => Math.pow(0.5, Math.max(0, ageMs) / halfLifeMs);

// ---------------------------------------------------------------------------------------------
// LMSR automated market maker (Hanson). Binary YES/NO, each winning share pays 1.
// ---------------------------------------------------------------------------------------------

function logSumExp(a: number, b: number): number {
  const m = Math.max(a, b);
  return m + Math.log(Math.exp(a - m) + Math.exp(b - m));
}

export const lmsr = {
  cost(qYes: number, qNo: number, b: number): number {
    return b * logSumExp(qYes / b, qNo / b);
  },
  priceYes(qYes: number, qNo: number, b: number): number {
    return 1 / (1 + Math.exp((qNo - qYes) / b));
  },
  /** Starting quantities so the market opens at probability p. */
  initialQ(p: number, b: number): { qYes: number; qNo: number } {
    const pp = clamp(p, 0.01, 0.99);
    return { qYes: b * Math.log(pp / (1 - pp)), qNo: 0 };
  },
  /** Cost of buying `shares` (negative = selling) of one side. */
  tradeCost(qYes: number, qNo: number, b: number, side: 'YES' | 'NO', shares: number): number {
    const before = lmsr.cost(qYes, qNo, b);
    const after = side === 'YES' ? lmsr.cost(qYes + shares, qNo, b) : lmsr.cost(qYes, qNo + shares, b);
    return after - before;
  },
  /** Shares received for spending exactly `spend` on one side (closed form, numerically stable). */
  sharesForSpend(qYes: number, qNo: number, b: number, side: 'YES' | 'NO', spend: number): number {
    if (spend <= 0) return 0;
    const c1 = lmsr.cost(qYes, qNo, b) + spend;
    const [mine, other] = side === 'YES' ? [qYes, qNo] : [qNo, qYes];
    // b*ln(e^{c1/b} - e^{other/b}) - mine, rewritten to avoid overflow.
    const x = (other - c1) / b; // always < 0
    return c1 + b * Math.log1p(-Math.exp(x)) - mine;
  },
};

// ---------------------------------------------------------------------------------------------
// Uniswap v3 swap math within the active tick range.
// Virtual reserves: x = L / sqrtP, y = L * sqrtP (raw units). Exact for swaps that do not cross
// an initialized tick; the engine caps order size so that holds for the deep WETH/USDC pool.
// ---------------------------------------------------------------------------------------------

export interface PoolState {
  sqrtPriceX96: string; // decimal string
  liquidity: string; // decimal string
  fee: number; // in hundredths of a bip, e.g. 500 = 0.05%
  decimals0: number; // token0 = base (WETH)
  decimals1: number; // token1 = quote (USDC)
}

const Q96 = 2 ** 96;

export function poolMidPrice(pool: PoolState): number {
  const s = Number(pool.sqrtPriceX96) / Q96;
  return s * s * 10 ** (pool.decimals0 - pool.decimals1);
}

export interface SwapQuote {
  amountIn: number; // human units of the input token, fee included
  amountOut: number; // human units of the output token
  avgPrice: number; // quote per base
  midBefore: number;
  midAfter: number;
  impactBps: number; // avg price vs mid, excluding the fee
  feePaid: number; // in input token units
}

/** Swap quote token (USDC) in for base (WETH) out, exact input. */
export function quoteBuyBase(pool: PoolState, quoteIn: number): SwapQuote {
  const L = Number(pool.liquidity);
  const sqrtP = Number(pool.sqrtPriceX96) / Q96;
  const fee = pool.fee / 1e6;
  const inRaw = quoteIn * 10 ** pool.decimals1;
  const inAfterFee = inRaw * (1 - fee);
  const sqrtP2 = sqrtP + inAfterFee / L;
  const outRaw = L * (1 / sqrtP - 1 / sqrtP2);
  const amountOut = outRaw / 10 ** pool.decimals0;
  const midBefore = poolMidPrice(pool);
  const midAfter = sqrtP2 * sqrtP2 * 10 ** (pool.decimals0 - pool.decimals1);
  const avgExFee = (inAfterFee / 10 ** pool.decimals1) / amountOut;
  return {
    amountIn: quoteIn,
    amountOut,
    avgPrice: quoteIn / amountOut,
    midBefore,
    midAfter,
    impactBps: ((avgExFee - midBefore) / midBefore) * 1e4,
    feePaid: quoteIn * fee,
  };
}

/** Swap base (WETH) in for quote (USDC) out, exact input. */
export function quoteSellBase(pool: PoolState, baseIn: number): SwapQuote {
  const L = Number(pool.liquidity);
  const sqrtP = Number(pool.sqrtPriceX96) / Q96;
  const fee = pool.fee / 1e6;
  const inRaw = baseIn * 10 ** pool.decimals0;
  const inAfterFee = inRaw * (1 - fee);
  const invSqrtP2 = 1 / sqrtP + inAfterFee / L;
  const sqrtP2 = 1 / invSqrtP2;
  const outRaw = L * (sqrtP - sqrtP2);
  const amountOut = outRaw / 10 ** pool.decimals1;
  const midBefore = poolMidPrice(pool);
  const midAfter = sqrtP2 * sqrtP2 * 10 ** (pool.decimals0 - pool.decimals1);
  const avgExFee = amountOut / (inAfterFee / 10 ** pool.decimals0);
  return {
    amountIn: baseIn,
    amountOut,
    avgPrice: amountOut / baseIn,
    midBefore,
    midAfter,
    impactBps: ((midBefore - avgExFee) / midBefore) * 1e4,
    feePaid: baseIn * fee,
  };
}

/** Quote needed to receive exactly `baseOut` (exact output buy). Returns null if it would drain the range. */
export function quoteBuyBaseExactOut(pool: PoolState, baseOut: number): SwapQuote | null {
  const L = Number(pool.liquidity);
  const sqrtP = Number(pool.sqrtPriceX96) / Q96;
  const fee = pool.fee / 1e6;
  const outRaw = baseOut * 10 ** pool.decimals0;
  const inv2 = 1 / sqrtP - outRaw / L;
  if (inv2 <= 0) return null;
  const sqrtP2 = 1 / inv2;
  const inAfterFeeRaw = L * (sqrtP2 - sqrtP);
  const quoteIn = inAfterFeeRaw / (1 - fee) / 10 ** pool.decimals1;
  return quoteBuyBase(pool, quoteIn);
}

// ---------------------------------------------------------------------------------------------
// Near-duplicate text detection: word 3-shingles + Jaccard similarity.
// ---------------------------------------------------------------------------------------------

export function shingles(text: string, k = 3): Set<string> {
  const words = text
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, ' url ')
    .replace(/[0-9]+(\.[0-9]+)?/g, ' # ')
    .replace(/[^a-z#\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  const out = new Set<string>();
  if (words.length < k) {
    if (words.length) out.add(words.join(' '));
    return out;
  }
  for (let i = 0; i + k <= words.length; i++) out.add(words.slice(i, i + k).join(' '));
  return out;
}

export function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size && !b.size) return 1;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

export function textSimilarity(a: string, b: string): number {
  return jaccard(shingles(a), shingles(b));
}
