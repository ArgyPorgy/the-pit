import { XMLParser } from 'fast-xml-parser';
import { sha256Hex } from '@pit/core';
import type { Db } from './db';
import { logger, now } from './util';

const log = logger('news');

const FEEDS = [
  { source: 'coindesk', url: 'https://www.coindesk.com/arc/outboundfeeds/rss/' },
  { source: 'cointelegraph', url: 'https://cointelegraph.com/rss' },
];

// Word-prefix stems, matched at word starts so "ban" never fires on "bank" and "gain" never on "against".
const BULL = ['surg', 'soar', 'rall', 'jump', 'gains', 'record high', 'all-time high', 'approv', 'inflow', 'bull', 'breakout', 'adopt', 'upgrad', 'rebound', 'climb', 'beat', 'tops', 'accumulat', 'reclaim', 'recover'];
const BEAR = ['plung', 'crash', 'drop', 'falls', 'fell', 'slump', 'hack', 'exploit', 'outflow', 'bear', 'sell-off', 'selloff', 'lawsuit', 'bans', 'banned', 'reject', 'liquidat', 'fear', 'slid', 'dump', 'probe', 'fined', 'margin call', 'nosediv', 'tumbl', 'sink', 'sank', 'tank', 'bankrupt', 'insolven', 'default', 'outage', 'losses', 'below'];
const stem = (w: string) => new RegExp(`(^|[^a-z])${w.replace(/[-]/g, '\\-')}`, 'i');
const BULL_RE = BULL.map(stem);
const BEAR_RE = BEAR.map(stem);

/** Tiny lexicon sentiment in [-1, 1]. Deliberately simple and transparent; the LLM is the smarter layer. */
export function headlineSentiment(title: string): number {
  let s = 0;
  for (const r of BULL_RE) if (r.test(title)) s += 1;
  for (const r of BEAR_RE) if (r.test(title)) s -= 1;
  return Math.max(-1, Math.min(1, s / 2));
}

export function headlineAssets(title: string): string[] {
  const t = title.toLowerCase();
  const out: string[] = [];
  if (/\b(eth|ether|ethereum)\b/.test(t)) out.push('ETH');
  if (/\b(btc|bitcoin)\b/.test(t)) out.push('BTC');
  if (!out.length && /\b(crypto|market|stablecoin|sec|etf)\b/.test(t)) out.push('MARKET');
  return out;
}

export interface NewsItem {
  id: string;
  title: string;
  link: string;
  source: string;
  published_at: number;
  sentiment: number;
  assets: string;
}

/** Free RSS headlines. Each fetch is a no-op on failure; stale news is simply older news. */
export class News {
  private parser = new XMLParser({ ignoreAttributes: true });
  constructor(private db: Db) {}

  async refresh() {
    for (const f of FEEDS) {
      try {
        const res = await fetch(f.url, { signal: AbortSignal.timeout(6000), headers: { 'user-agent': 'the-pit/1.0 (+news)' } });
        if (!res.ok) continue;
        const xml = (await res.text()).slice(0, 2_000_000);
        const doc = this.parser.parse(xml) as { rss?: { channel?: { item?: unknown } } };
        const raw = doc.rss?.channel?.item;
        const items = (Array.isArray(raw) ? raw : raw ? [raw] : []) as { title?: unknown; link?: unknown; pubDate?: unknown }[];
        let added = 0;
        for (const it of items.slice(0, 40)) {
          const title = String(it.title ?? '').replace(/<[^>]+>/g, '').trim().slice(0, 300);
          const link = String(it.link ?? '').trim();
          if (!title || !/^https?:\/\//.test(link)) continue;
          const published = Date.parse(String(it.pubDate ?? '')) || now();
          const r = this.db.run(
            'INSERT OR IGNORE INTO news_items(id, title, link, source, published_at, fetched_at, sentiment, assets) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            sha256Hex(link).slice(0, 32), title, link, f.source, Math.min(published, now()), now(), headlineSentiment(title), JSON.stringify(headlineAssets(title)),
          );
          added += Number(r.changes);
        }
        if (added) log.debug(`${f.source}: +${added}`);
      } catch (err) {
        log.debug(`${f.source} fetch failed`, err);
      }
    }
    this.db.run('DELETE FROM news_items WHERE published_at < ?', now() - 7 * 24 * 3600_000);
  }

  recent(sinceMs = 6 * 3600_000, limit = 40): NewsItem[] {
    return this.db.all<NewsItem>('SELECT * FROM news_items WHERE published_at >= ? ORDER BY published_at DESC LIMIT ?', now() - sinceMs, limit);
  }

  /** Recency-weighted sentiment for an asset over the last few hours. */
  sentiment(asset: string, windowMs = 3 * 3600_000): { score: number; n: number } {
    const items = this.recent(windowMs, 100).filter((i) => {
      const a = JSON.parse(i.assets) as string[];
      return a.includes(asset) || a.includes('MARKET');
    });
    if (!items.length) return { score: 0, n: 0 };
    let w = 0;
    let s = 0;
    for (const i of items) {
      const wt = Math.pow(0.5, (now() - i.published_at) / 3600_000);
      w += wt;
      s += wt * i.sentiment;
    }
    return { score: w ? s / w : 0, n: items.length };
  }
}
