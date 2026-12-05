import type { Candle } from './market';

export function ema(values: number[], period: number): number | null {
  if (values.length < period) return null;
  const k = 2 / (period + 1);
  let e = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < values.length; i++) e = values[i]! * k + e * (1 - k);
  return e;
}

/** Wilder's RSI. */
export function rsi(values: number[], period = 14): number | null {
  if (values.length <= period) return null;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = values[i]! - values[i - 1]!;
    if (d >= 0) gain += d;
    else loss -= d;
  }
  gain /= period;
  loss /= period;
  for (let i = period + 1; i < values.length; i++) {
    const d = values[i]! - values[i - 1]!;
    gain = (gain * (period - 1) + Math.max(0, d)) / period;
    loss = (loss * (period - 1) + Math.max(0, -d)) / period;
  }
  if (loss === 0) return 100;
  return 100 - 100 / (1 + gain / loss);
}

/** Wilder's average true range. */
export function atr(c: Candle[], period = 14): number | null {
  if (c.length <= period) return null;
  const tr: number[] = [];
  for (let i = 1; i < c.length; i++) tr.push(Math.max(c[i]!.h - c[i]!.l, Math.abs(c[i]!.h - c[i - 1]!.c), Math.abs(c[i]!.l - c[i - 1]!.c)));
  let a = tr.slice(0, period).reduce((x, y) => x + y, 0) / period;
  for (let i = period; i < tr.length; i++) a = (a * (period - 1) + tr[i]!) / period;
  return a;
}

/** Rounds to 6 significant figures: enough precision for any of these prices, far fewer tokens. */
export function sig(v: number | null | undefined, digits = 6): number | null {
  if (v === null || v === undefined || !Number.isFinite(v)) return null;
  return Number(v.toPrecision(digits));
}

export function summarize(candles: Candle[]) {
  const closes = candles.map((k) => k.c);
  const last = candles.at(-1);
  const first = candles[0];
  return {
    last: sig(last?.c),
    changePct: last && first ? sig(((last.c - first.o) / first.o) * 100, 3) : null,
    high: sig(Math.max(...candles.map((k) => k.h))),
    low: sig(Math.min(...candles.map((k) => k.l))),
    ema20: sig(ema(closes, 20)),
    ema50: sig(ema(closes, 50)),
    ema200: sig(ema(closes, 200)),
    rsi14: sig(rsi(closes, 14), 3),
    atr14: sig(atr(candles, 14), 4),
  };
}
