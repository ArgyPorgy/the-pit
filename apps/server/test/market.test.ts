// Market data without the network: the WebSocket stream, candle series, REST backoff and the
// open-interest history the server keeps because Hyperliquid has none.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MarketData, type MarketInfo, OI_KEEP_MS, OI_SAMPLE_MS, UpstreamError } from '../src/market';
import { bus } from '../src/util';

const H = 3600_000;
const T0 = Date.UTC(2026, 11, 5, 0, 0, 0);

/** Feeds `hours` of samples every 2 minutes, growing open interest by `perHourPct` each hour. */
function feed(m: MarketData, hours: number, perHourPct: number, start = T0) {
  for (let t = start; t <= start + hours * H; t += OI_SAMPLE_MS) m.sampleOi('BTC', t, 1000 * (1 + perHourPct / 100) ** ((t - start) / H));
}

describe('open-interest history', () => {
  it('reports change in contracts over each window', () => {
    const m = new MarketData('http://127.0.0.1:9');
    feed(m, 25, 1);
    const at = T0 + 25 * H;
    expect(m.oiChangePct('BTC', 60, at)).toBeCloseTo(1, 1);
    expect(m.oiChangePct('BTC', 240, at)).toBeCloseTo(4.06, 1);
    expect(m.oiChangePct('BTC', 1440, at)).toBeCloseTo(26.97, 0);
  });

  it('says nothing about a window it has not watched', () => {
    const m = new MarketData('http://127.0.0.1:9');
    feed(m, 1.5, 2);
    const at = T0 + 1.5 * H;
    expect(m.oiChangePct('BTC', 60, at)).not.toBeNull();
    expect(m.oiChangePct('BTC', 240, at)).toBeNull();
    expect(m.oiChangePct('ETH', 60, at)).toBeNull();
  });

  it('samples at most every two minutes and forgets after a day', () => {
    const m = new MarketData('http://127.0.0.1:9');
    m.sampleOi('BTC', T0, 1000);
    m.sampleOi('BTC', T0 + 5_000, 2000); // too soon: ignored
    expect(m.oiSamples().BTC).toEqual([[T0, 1000]]);
    m.sampleOi('BTC', T0 + OI_KEEP_MS + OI_SAMPLE_MS, 1100);
    expect(m.oiSamples().BTC).toEqual([[T0 + OI_KEEP_MS + OI_SAMPLE_MS, 1100]]);
  });

  it('survives a restart and drops junk and stale samples', () => {
    const a = new MarketData('http://127.0.0.1:9');
    feed(a, 3, 1);
    const saved = JSON.parse(JSON.stringify({ ...a.oiSamples(), ETH: [[T0, 'x'], [T0 - 2 * OI_KEEP_MS, 5], null] }));
    const b = new MarketData('http://127.0.0.1:9');
    b.loadOiSamples(saved, T0 + 3 * H);
    b.loadOiSamples('not json at all');
    expect(b.oiSamples().BTC).toEqual(a.oiSamples().BTC);
    expect(b.oiSamples().ETH).toBeUndefined();
    expect(b.oiChangePct('BTC', 60, T0 + 3 * H)).toBeCloseTo(a.oiChangePct('BTC', 60, T0 + 3 * H)!, 6);
  });
});

function market() {
  const m = new MarketData('http://127.0.0.1:9');
  const info: MarketInfo = { coin: 'BTC', assetId: 0, szDecimals: 5, maxLeverage: 40, mid: 100, mark: 100, oracle: 100, funding: 0.0000125, openInterest: 1000, prevDayPx: 100, dayNtlVlm: 1, premium: 0, updatedAt: 0 };
  m.info.set('BTC', info);
  return m;
}

const H1 = 3600_000;
const bars = (n: number, end = Date.now()) =>
  Array.from({ length: n }, (_, i) => {
    const t = Math.floor(end / H1) * H1 - (n - 1 - i) * H1;
    return { t, T: t + H1 - 1, s: 'BTC', i: '1h', o: '100', h: '101', l: '99', c: '100.5', v: '10', n: 5 };
  });

function stubFetch(handler: (body: { type: string }) => { status?: number; json?: unknown }) {
  const calls: { type: string }[] = [];
  vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
    const body = JSON.parse(init.body) as { type: string };
    calls.push(body);
    const r = handler(body);
    return new Response(JSON.stringify(r.json ?? null), { status: r.status ?? 200 });
  });
  return calls;
}

afterEach(() => vi.unstubAllGlobals());

describe('WebSocket stream', () => {
  it('moves mids and publishes a tick', () => {
    const m = market();
    const ticks: unknown[] = [];
    const onEvent = (e: { type: string; data: unknown }) => e.type === 'tick' && ticks.push(e.data);
    bus.on('event', onEvent);
    m.onStream({ channel: 'allMids', data: { mids: { BTC: '43500.5', ETH: '1300' } } }, 1000);
    bus.off('event', onEvent);
    expect(m.get('BTC')!.mid).toBe(43500.5);
    expect(m.get('BTC')!.updatedAt).toBe(1000);
    expect(ticks).toEqual([{ ts: 1000, mids: { BTC: 43500.5 } }]);
  });

  it('applies asset contexts and records open interest', () => {
    const m = market();
    m.onStream({ channel: 'activeAssetCtx', data: { coin: 'BTC', ctx: { funding: '0.0001', openInterest: '51000.5', markPx: '43490', oraclePx: '43480', midPx: '43495', prevDayPx: '48000', dayNtlVlm: '1.4e10', premium: '0.0002' } } }, T0);
    expect(m.get('BTC')).toMatchObject({ funding: 0.0001, openInterest: 51000.5, mark: 43490, oracle: 43480, mid: 43495, prevDayPx: 48000, updatedAt: T0 });
    expect(m.oiSamples().BTC).toEqual([[T0, 51000.5]]);
  });

  it('ignores junk without losing state', () => {
    const m = market();
    m.onStream({ channel: 'activeAssetCtx', data: { coin: 'BTC', ctx: { funding: 'NaN', markPx: '' } } });
    m.onStream({ channel: 'activeAssetCtx', data: { coin: 'NOPE', ctx: { funding: '1' } } });
    m.onStream({ channel: 'candle', data: null });
    expect(m.get('BTC')).toMatchObject({ funding: 0.0000125, mark: 100 });
  });
});

describe('candles', () => {
  it('seeds once over REST, then follows the stream', async () => {
    const m = market();
    const calls = stubFetch(() => ({ json: bars(600) }));
    const first = await m.candles('BTC', '1h', 300);
    expect(first).toHaveLength(300);
    expect(calls.map((c) => c.type)).toEqual(['candleSnapshot']);

    const last = first[first.length - 1]!;
    m.onStream({ channel: 'candle', data: { t: last.t, T: last.t + H1 - 1, s: 'BTC', i: '1h', o: '100', h: '105', l: '99', c: '104', v: '12', n: 9 } });
    m.onStream({ channel: 'candle', data: { t: last.t + H1, T: last.t + 2 * H1 - 1, s: 'BTC', i: '1h', o: '104', h: '104', l: '103', c: '103.5', v: '1', n: 1 } });
    const next = await m.candles('BTC', '1h', 300);
    expect(calls).toHaveLength(1);
    expect(next.at(-2)).toMatchObject({ t: last.t, h: 105, c: 104 });
    expect(next.at(-1)).toMatchObject({ t: last.t + H1, c: 103.5 });
  });

  it('backs off on 429 and keeps serving the last good series', async () => {
    const m = market();
    let status = 200;
    const calls = stubFetch(() => (status === 200 ? { json: bars(600) } : { status }));
    await m.candles('BTC', '1h', 300);
    status = 429;
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000); // past the REST cache window
    const stale = await m.candles('BTC', '1h', 300);
    expect(stale).toHaveLength(300);
    expect(calls).toHaveLength(2);
    expect(m.status().lastError?.message).toMatch(/429/);
    expect(m.status().backoffUntil).not.toBeNull();
    // While backing off nothing goes to Hyperliquid at all.
    await expect(m.candles('BTC', '4h', 100)).rejects.toBeInstanceOf(UpstreamError);
    expect(calls).toHaveLength(2);
    vi.restoreAllMocks();
  });

  it('reports a clear error when there is nothing to fall back on', async () => {
    const m = market();
    stubFetch(() => ({ status: 403, json: { error: 'blocked' } }));
    const err = await m.candles('BTC', '15m', 100).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UpstreamError);
    expect((err as UpstreamError).message).toBe('Hyperliquid answered HTTP 403.');
    expect(m.status().lastError?.message).toMatch(/candleSnapshot: HTTP 403/);
  });

  it('charges Hyperliquid weights and stays inside its own budget', () => {
    expect(MarketData.weight({ type: 'allMids' })).toBe(2);
    expect(MarketData.weight({ type: 'l2Book' })).toBe(2);
    expect(MarketData.weight({ type: 'metaAndAssetCtxs' })).toBe(20);
    expect(MarketData.weight({ type: 'candleSnapshot' }, 500)).toBe(29);
  });
});
