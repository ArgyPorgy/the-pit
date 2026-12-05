const usdFmt = new Map<number, Intl.NumberFormat>();
function nf(digits: number) {
  let f = usdFmt.get(digits);
  if (!f) {
    f = new Intl.NumberFormat('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
    usdFmt.set(digits, f);
  }
  return f;
}

export const isNum = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

/** $1,234.56 ; small values keep more precision ($0.0200). */
export function usd(x: number | null | undefined, digits?: number) {
  if (!isNum(x)) return '—';
  const d = digits ?? (Math.abs(x) > 0 && Math.abs(x) < 1 ? 4 : 2);
  return `${x < 0 ? '−' : ''}$${nf(d).format(Math.abs(x))}`;
}

/** Signed money: +$12.30 / −$4.00. Sign is always explicit so color is never the only cue. */
export function signedUsd(x: number | null | undefined, digits?: number) {
  if (!isNum(x)) return '—';
  if (x === 0) return usd(0, digits);
  return `${x > 0 ? '+' : '−'}${usd(Math.abs(x), digits)}`;
}

export function signedPct(x: number | null | undefined, digits = 2) {
  if (!isNum(x)) return '—';
  if (Math.abs(x) < 10 ** -digits / 2) return `${nf(digits).format(0)}%`;
  return `${x > 0 ? '+' : '−'}${nf(digits).format(Math.abs(x))}%`;
}

export function pct(x: number | null | undefined, digits = 1) {
  if (!isNum(x)) return '—';
  return `${nf(digits).format(x * 100)}%`;
}

export function num(x: number | null | undefined, digits = 2) {
  if (!isNum(x)) return '—';
  return `${x < 0 ? '−' : ''}${nf(digits).format(Math.abs(x))}`;
}

export function price(x: number | null | undefined) {
  if (!isNum(x)) return '—';
  return nf(x >= 1000 ? 2 : x >= 1 ? 3 : 5).format(x);
}

export function compact(x: number | null | undefined) {
  if (!isNum(x)) return '—';
  return new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 }).format(x);
}

export function clock(ts: number | null | undefined, seconds = false) {
  if (!isNum(ts)) return '—';
  return new Date(ts).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: seconds ? '2-digit' : undefined, hour12: false });
}

export function ago(ts: number | null | undefined, nowTs = Date.now()) {
  if (!isNum(ts)) return '—';
  const s = Math.max(0, Math.round((nowTs - ts) / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

export function until(ts: number | null | undefined, nowTs = Date.now()) {
  if (!isNum(ts)) return '—';
  const s = Math.round((ts - nowTs) / 1000);
  if (s <= 0) return 'expired';
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

export function short(hex: string | null | undefined, n = 6) {
  if (!hex) return '—';
  return hex.length <= n * 2 + 1 ? hex : `${hex.slice(0, n)}…${hex.slice(-4)}`;
}

export const tone = (x: number | null | undefined) => (!isNum(x) || x === 0 ? '' : x > 0 ? 'up' : 'down');

/** Labels for raw reason codes so the UI never shows snake_case. */
const LABELS: Record<string, string> = {
  on_hedera: 'On Hedera',
  local_only: 'Local only',
  publishing: 'Publishing',
  take_profit: 'Take profit',
  stop: 'Stop loss',
  liquidation: 'Liquidation',
  open: 'Open',
  add: 'Add',
  reduce: 'Reduce',
  close: 'Close',
  flip: 'Flip',
  schedule: 'Scheduled',
  chat: 'Chat',
  manual: 'Manual',
  paper: 'Paper',
  live: 'Live',
  hyperliquid: 'Hyperliquid',
  get_market: 'Market snapshot',
  get_candles: 'Candles',
  get_orderbook: 'Order book',
  get_news: 'News',
  get_account: 'Account',
  place_order: 'Place order',
  close_position: 'Close position',
  cancel_orders: 'Cancel orders',
  set_protection: 'Set stop / target',
  get_leaderboard: 'Leaderboard',
  schedule_next_check: 'Schedule next check',
  get_agent_signals: 'Agent signals',
  get_crowd: 'Crowd positioning',
  agents: 'Agents',
  trades: 'Trades',
  decisions: 'Decisions',
  fund: 'Fund',
};
export function label(code: string | null | undefined) {
  if (!code) return '—';
  return LABELS[code] ?? code.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
}

const qtyFmt = new Intl.NumberFormat('en-US', { maximumFractionDigits: 6 });
/** Order and position sizes: exact to Hyperliquid's size decimals (≤ 6), no padding. */
export function qty(x: number | null | undefined) {
  if (!isNum(x)) return '—';
  return `${x < 0 ? '−' : ''}${qtyFmt.format(Math.abs(x))}`;
}
