import { useEffect, useRef, useState } from 'react';
import {
  BaselineSeries,
  CandlestickSeries,
  ColorType,
  CrosshairMode,
  HistogramSeries,
  LineStyle,
  createChart,
  createSeriesMarkers,
  type IChartApi,
  type ISeriesApi,
  type ISeriesMarkersPluginApi,
  type SeriesMarker,
  type Time,
  type UTCTimestamp,
} from 'lightweight-charts';
import { api, useStream } from '../lib/api';
import { Seg } from './ui';
import type { Fill } from '../lib/types';

const C = {
  bg: '#121417',
  text: '#9aa0a7',
  grid: '#1b1e23',
  border: '#22262b',
  up: '#53c556',
  down: '#eb6263',
  upFill: 'rgba(83, 197, 86, 0.16)',
  downFill: 'rgba(235, 98, 99, 0.16)',
  series: '#338ced',
  cross: '#646a72',
};

// ---------------------------------------------------------------------------------------------
// Lightweight Charts (by TradingView): Hyperliquid candles with an agent's fills marked on them.
// ---------------------------------------------------------------------------------------------

const INTERVALS = [
  { value: '5m', label: '5m', sec: 300 },
  { value: '15m', label: '15m', sec: 900 },
  { value: '1h', label: '1h', sec: 3600 },
  { value: '4h', label: '4h', sec: 14400 },
  { value: '1d', label: '1D', sec: 86400 },
] as const;
type Iv = (typeof INTERVALS)[number]['value'];

function baseOptions(height: number) {
  return {
    height,
    autoSize: true,
    layout: { background: { type: ColorType.Solid, color: C.bg }, textColor: C.text, fontSize: 11, fontFamily: 'system-ui, -apple-system, Segoe UI, Roboto, sans-serif', attributionLogo: true },
    grid: { vertLines: { color: C.grid }, horzLines: { color: C.grid } },
    rightPriceScale: { borderColor: C.border },
    timeScale: { borderColor: C.border, timeVisible: true, secondsVisible: false },
    crosshair: { mode: CrosshairMode.Normal, vertLine: { color: C.cross, style: LineStyle.Dashed, labelBackgroundColor: '#2c3137' }, horzLine: { color: C.cross, style: LineStyle.Dashed, labelBackgroundColor: '#2c3137' } },
  };
}

interface Candle {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

export function CandleChart({ coin, fills = [], height = 380, defaultInterval = '15m' }: { coin: string; fills?: Fill[]; height?: number; defaultInterval?: Iv }) {
  const host = useRef<HTMLDivElement>(null);
  const chart = useRef<IChartApi | null>(null);
  const candles = useRef<ISeriesApi<'Candlestick'> | null>(null);
  const volume = useRef<ISeriesApi<'Histogram'> | null>(null);
  const markers = useRef<ISeriesMarkersPluginApi<Time> | null>(null);
  const last = useRef<{ time: number; open: number; high: number; low: number; close: number } | null>(null);
  const [iv, setIv] = useState<Iv>(defaultInterval);
  const [err, setErr] = useState<string | null>(null);
  const sec = INTERVALS.find((i) => i.value === iv)!.sec;

  useEffect(() => {
    if (!host.current) return;
    const c = createChart(host.current, baseOptions(height));
    candles.current = c.addSeries(CandlestickSeries, { upColor: C.up, downColor: C.down, borderUpColor: C.up, borderDownColor: C.down, wickUpColor: C.up, wickDownColor: C.down, priceLineColor: '#646a72' });
    volume.current = c.addSeries(HistogramSeries, { priceScaleId: 'vol', priceFormat: { type: 'volume' }, lastValueVisible: false, priceLineVisible: false });
    c.priceScale('vol').applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });
    markers.current = createSeriesMarkers(candles.current, []);
    chart.current = c;
    return () => {
      c.remove();
      chart.current = null;
    };
  }, [height]);

  useEffect(() => {
    let cancelled = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    setErr(null);
    // If Hyperliquid is briefly refusing the server, keep trying (5 s, 10 s, 20 s, then every 30 s).
    const load = (attempt: number) =>
      api<{ candles: Candle[] }>(`/v1/markets/${coin}/candles?interval=${iv}&limit=400`)
      .then(({ candles: rows }) => {
        if (cancelled || !candles.current) return;
        setErr(null);
        const data = rows.map((k) => ({ time: (k.t / 1000) as UTCTimestamp, open: k.o, high: k.h, low: k.l, close: k.c }));
        candles.current.setData(data);
        volume.current?.setData(rows.map((k) => ({ time: (k.t / 1000) as UTCTimestamp, value: k.v, color: k.c >= k.o ? 'rgba(83,197,86,0.25)' : 'rgba(235,98,99,0.25)' })));
        const l = data.at(-1);
        last.current = l ? { time: l.time, open: l.open, high: l.high, low: l.low, close: l.close } : null;
        const precision = l && l.close < 1 ? 5 : l && l.close < 100 ? 3 : 1;
        candles.current.applyOptions({ priceFormat: { type: 'price', precision, minMove: 1 / 10 ** precision } });
        chart.current?.timeScale().fitContent();
      })
      .catch((e: Error) => {
        if (cancelled) return;
        setErr(e.message);
        retry = setTimeout(() => load(attempt + 1), Math.min(30_000, 5_000 * 2 ** attempt));
      });
    load(0);
    return () => {
      cancelled = true;
      clearTimeout(retry);
    };
  }, [coin, iv, height]);

  // Fills, snapped to the candle they happened in.
  useEffect(() => {
    if (!markers.current) return;
    const ms: SeriesMarker<Time>[] = fills
      .filter((f) => f.coin === coin)
      .map((f) => ({
        time: (Math.floor(f.ts / 1000 / sec) * sec) as UTCTimestamp,
        position: f.side === 'buy' ? ('belowBar' as const) : ('aboveBar' as const),
        color: f.side === 'buy' ? C.up : C.down,
        shape: f.side === 'buy' ? ('arrowUp' as const) : ('arrowDown' as const),
        text: f.kind === 'liquidation' ? 'LIQ' : f.kind === 'stop' ? 'SL' : f.kind === 'take_profit' ? 'TP' : f.side === 'buy' ? 'B' : 'S',
      }))
      .sort((a, b) => (a.time as number) - (b.time as number));
    markers.current.setMarkers(ms);
  }, [fills, coin, sec, height]);

  // Live mid from the stream extends the current candle.
  useStream((type, data) => {
    if (type !== 'tick' || !candles.current || !last.current) return;
    const mid = (data as { mids?: Record<string, number> })?.mids?.[coin];
    if (!mid) return;
    const bucket = Math.floor(Date.now() / 1000 / sec) * sec;
    const cur = last.current;
    const next = bucket > cur.time ? { time: bucket, open: cur.close, high: mid, low: mid, close: mid } : { ...cur, high: Math.max(cur.high, mid), low: Math.min(cur.low, mid), close: mid };
    last.current = next;
    candles.current.update({ ...next, time: next.time as UTCTimestamp });
  });

  return (
    <div>
      <div className="row-between" style={{ padding: '0 16px 8px' }}>
        <span className="faint" style={{ fontSize: 12 }}>
          Hyperliquid {coin}-USDC perp{fills.some((f) => f.coin === coin) ? ' · arrows mark this agent’s fills' : ''}
        </span>
        <Seg label="Interval" value={iv} onChange={setIv} options={INTERVALS.map((i) => ({ value: i.value, label: i.label }))} />
      </div>
      {err && <div className="callout warn" style={{ margin: '0 16px 8px' }}>Candles aren’t loading yet: {err} Retrying automatically.</div>}
      <div ref={host} style={{ height }} />
    </div>
  );
}

export function EquityChart({ points, start, height = 220 }: { points: { ts: number; equity: number }[]; start: number; height?: number }) {
  const host = useRef<HTMLDivElement>(null);
  const series = useRef<ISeriesApi<'Baseline'> | null>(null);
  const chart = useRef<IChartApi | null>(null);
  useEffect(() => {
    if (!host.current) return;
    const c = createChart(host.current, {
      ...baseOptions(height),
      rightPriceScale: { borderColor: C.border, scaleMargins: { top: 0.15, bottom: 0.1 } },
      localization: { priceFormatter: (p: number) => `$${Math.round(p).toLocaleString('en-US')}` },
    });
    series.current = c.addSeries(BaselineSeries, {
      baseValue: { type: 'price', price: start },
      topLineColor: C.up,
      topFillColor1: C.upFill,
      topFillColor2: 'rgba(83,197,86,0.02)',
      bottomLineColor: C.down,
      bottomFillColor1: 'rgba(235,98,99,0.02)',
      bottomFillColor2: C.downFill,
      lineWidth: 2,
      priceFormat: { type: 'price', precision: 0, minMove: 1 },
    });
    series.current.createPriceLine({ price: start, color: '#3a4047', lineStyle: LineStyle.Dotted, lineWidth: 1, axisLabelVisible: true, title: 'start' });
    chart.current = c;
    return () => c.remove();
  }, [height, start]);
  useEffect(() => {
    if (!series.current) return;
    const seen = new Set<number>();
    const data = points
      .map((p) => ({ time: Math.floor(p.ts / 1000) as UTCTimestamp, value: p.equity }))
      .filter((p) => (seen.has(p.time) ? false : (seen.add(p.time), true)));
    series.current.setData(data);
    chart.current?.timeScale().fitContent();
  }, [points, height, start]);
  return <div ref={host} style={{ height }} />;
}
