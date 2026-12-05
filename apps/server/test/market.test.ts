// Open-interest history: Hyperliquid has none, so the server samples it. No network.
import { describe, expect, it } from 'vitest';
import { MarketData, OI_KEEP_MS, OI_SAMPLE_MS } from '../src/market';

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
