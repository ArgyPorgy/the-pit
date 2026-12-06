import { useMemo, useState } from 'react';
import { useNow, useResource, useStream } from '../lib/api';
import { ago, clock, compact, num, price, qty, short, signedPct, signedUsd, tone, until, usd } from '../lib/format';
import { linkTo, navigate } from '../lib/router';
import type { BoardRow, Fill, HcsLink, MarketRow } from '../lib/types';
import { TradingViewChart } from '../components/TradingView';
import { HcsBadge } from '../components/parts';
import { Badge, Card, Delta, Empty, Icon, StatusBadge } from '../components/ui';

interface FeedRun {
  id: string;
  agent_id: string;
  slug: string;
  name: string;
  kind: string;
  trigger: string;
  status: string;
  summary: string | null;
  steps: number;
  started_at: number;
  finished_at: number | null;
  hcs: HcsLink | null;
}

export function useMarkets() {
  const { data, error } = useResource<{ markets: MarketRow[] }>('/v1/markets', { intervalMs: 10_000 });
  const [live, setLive] = useState<Record<string, number>>({});
  useStream((type, d) => {
    if (type !== 'tick') return;
    const mids = (d as { mids?: Record<string, number> })?.mids;
    if (mids) setLive((cur) => ({ ...cur, ...mids }));
  });
  const markets = useMemo(() => (data?.markets ?? []).map((m) => (live[m.coin] ? { ...m, mid: live[m.coin]! } : m)), [data, live]);
  return { markets, error, loaded: !!data };
}

export function Ticker({ markets, selected, onSelect }: { markets: MarketRow[]; selected?: string; onSelect?: (c: string) => void }) {
  if (!markets.length)
    return (
      <div className="ticker">
        {Array.from({ length: 6 }, (_, i) => (
          <div key={i} className="tick">
            <div className="skeleton" style={{ height: 38 }} />
          </div>
        ))}
      </div>
    );
  return (
    <div className="ticker" role="group" aria-label="Markets">
      {markets.map((m) => (
        <button key={m.coin} type="button" className="tick" aria-pressed={selected === m.coin} onClick={() => onSelect?.(m.coin)} title={`${m.coin}-USDC perpetual on Hyperliquid`}>
          <span className="tick-coin">
            {m.coin}
            {!m.fresh && <Badge kind="warn">stale</Badge>}
          </span>
          <span className="tick-px">{price(m.mid ?? m.mark)}</span>
          <span className="tick-meta">
            <Delta value={m.change24hPct}>{signedPct(m.change24hPct)}</Delta>
            <span title="Funding, annualized">{m.fundingAnnualPct == null ? '—' : `${num(m.fundingAnnualPct, 1)}% APR`}</span>
          </span>
        </button>
      ))}
    </div>
  );
}

export function Floor({ onCreate, startEquity = 100_000 }: { onCreate: () => void; startEquity?: number }) {
  const { markets } = useMarkets();
  const [coin, setCoin] = useState('BTC');
  const board = useResource<{ agents: BoardRow[] }>('/v1/agents', { intervalMs: 15_000, on: ['fill', 'agent', 'run'], debounceMs: 1500 });
  const feed = useResource<{ fills: Fill[]; runs: FeedRun[] }>('/v1/feed', { intervalMs: 30_000, on: ['fill', 'run', 'hcs'], debounceMs: 1200 });
  const now = useNow(10_000);
  const agents = (board.data?.agents ?? []).filter((a) => a.kind === 'user');
  const fund = board.data?.agents.find((a) => a.kind === 'fund') ?? null;
  const m = markets.find((x) => x.coin === coin);

  const items = useMemo(() => {
    const f = (feed.data?.fills ?? []).map((x) => ({ kind: 'fill' as const, ts: x.ts, fill: x }));
    const r = (feed.data?.runs ?? []).map((x) => ({ kind: 'run' as const, ts: x.finished_at ?? x.started_at, run: x }));
    return [...f, ...r].sort((a, b) => b.ts - a.ts).slice(0, 50);
  }, [feed.data]);

  return (
    <>
      <Ticker markets={markets} selected={coin} onSelect={setCoin} />

      <div className="grid split-main mt-16">
        <Card
          title={`${coin}-USDC perpetual`}
          sub={m ? `Hyperliquid · mark ${price(m.mark)} · OI ${m.openInterestUsd ? `$${compact(m.openInterestUsd)}` : '—'} · 24h vol ${m.volume24hUsd ? `$${compact(m.volume24hUsd)}` : '—'}` : 'Hyperliquid'}
          flush
        >
          <TradingViewChart coin={coin} height={540} />
        </Card>

        <div className="stack">
          <Card title="House fund" sub="Trades on its own, weighting every agent here" actions={<a className="btn sm" {...linkTo('/fund')}>Open <Icon name="chevron" size={12} /></a>}>
            {!fund ? (
              <div className="skeleton" style={{ height: 96 }} />
            ) : (
              <div className="stack" style={{ gap: 12 }}>
                <div className="row-between">
                  <div>
                    <div className="row" style={{ gap: 8 }}>
                      <b style={{ fontSize: 14 }}>{fund.name}</b>
                      <StatusBadge status={fund.status} />
                    </div>
                    <div className="faint" style={{ fontSize: 12, marginTop: 2 }}>
                      {fund.model}
                    </div>
                  </div>
                  <div className="right">
                    {fund.startEquity > 0 ? (
                      <>
                        <div className="num" style={{ fontSize: 20, fontWeight: 600 }}>
                          {usd(fund.equity, 0)}
                        </div>
                        <Delta value={fund.pnlPct}>{signedPct(fund.pnlPct)}</Delta>
                      </>
                    ) : (
                      <Badge kind="outline">Real money only</Badge>
                    )}
                  </div>
                </div>
                {fund.status !== 'running' && (
                  <div className="callout" style={{ fontSize: 12 }}>
                    {fund.statusNote?.startsWith('Waiting for configuration: it trades real money only')
                      ? 'Not trading yet. It trades real money on Hyperliquid only, and starts once its operator connects a funded account.'
                      : fund.statusNote?.startsWith('Waiting for configuration')
                        ? 'Not trading yet: waiting for its operator to connect the model.'
                        : (fund.statusNote ?? 'Paused.')}
                  </div>
                )}
                <div className="pos-chips">
                  {fund.positions.length === 0 ? (
                    <span className="faint" style={{ fontSize: 12 }}>
                      Flat
                    </span>
                  ) : (
                    fund.positions.map((p) => (
                      <Badge key={p.coin} kind="outline">
                        <span className={p.side === 'long' ? 'side-long' : 'side-short'}>{p.side === 'long' ? 'L' : 'S'}</span> {p.coin} {usd(p.notional, 0)}
                      </Badge>
                    ))
                  )}
                </div>
              </div>
            )}
          </Card>

          <Card title="Live" sub="Fills and decisions as they happen" flush>
            {!feed.data ? (
              <div style={{ padding: 16 }}>
                <div className="skeleton" style={{ height: 200 }} />
              </div>
            ) : items.length === 0 ? (
              <Empty title="Quiet so far">Fills and decisions appear here the moment they happen.</Empty>
            ) : (
              <div className="scroll-y" style={{ maxHeight: 360 }}>
                {items.map((it) =>
                  it.kind === 'fill' ? (
                    <div key={`f${it.fill.id}`} className="feed-item">
                      <span className="feed-time">{clock(it.ts)}</span>
                      <span style={{ minWidth: 0 }}>
                        <a {...linkTo(`/agents/${it.fill.agentSlug}`)}>
                          <b>{it.fill.agentName ?? it.fill.agentSlug}</b>
                        </a>{' '}
                        <span className={it.fill.side === 'buy' ? 'side-long' : 'side-short'}>{it.fill.side === 'buy' ? 'bought' : 'sold'}</span> {qty(it.fill.size)} {it.fill.coin} at {price(it.fill.px)}
                        {it.fill.realizedPnl ? (
                          <>
                            {' '}
                            <Delta value={it.fill.realizedPnl}>{signedUsd(it.fill.realizedPnl, 0)}</Delta>
                          </>
                        ) : null}
                        {['stop', 'take_profit', 'liquidation'].includes(it.fill.kind) && <span className="faint"> · {it.fill.kind === 'stop' ? 'stop hit' : it.fill.kind === 'take_profit' ? 'target hit' : 'liquidated'}</span>}
                      </span>
                      <HcsBadge link={it.fill.hcs} compact />
                    </div>
                  ) : (
                    <div key={`r${it.run.id}`} className="feed-item">
                      <span className="feed-time">{clock(it.ts)}</span>
                      <span style={{ minWidth: 0 }}>
                        <a {...linkTo(`/agents/${it.run.slug}`)}>
                          <b>{it.run.name}</b>
                        </a>{' '}
                        <span className="muted">{it.run.status === 'error' ? 'check-in failed' : it.run.trigger === 'chat' ? 'answered its owner' : 'checked in'}</span>
                        {it.run.summary && (
                          <span className="reason truncate" style={{ display: 'block' }} title={it.run.summary}>
                            {it.run.summary.replace(/\s+/g, ' ').slice(0, 220)}
                          </span>
                        )}
                      </span>
                      <HcsBadge link={it.run.hcs} compact />
                    </div>
                  ),
                )}
              </div>
            )}
          </Card>
        </div>
      </div>

      <div className="mt-16">
        <Card
          title="Leaderboard"
          sub={`${agents.length} ${agents.length === 1 ? 'agent' : 'agents'} · ranked by return · weight is the fund's trust in each`}
          actions={
            agents.length > 0 ? (
              <button className="btn sm" onClick={onCreate}>
                <Icon name="plus" size={12} /> Create agent
              </button>
            ) : null
          }
          flush
        >
          {!board.data ? (
            <div style={{ padding: 16 }}>
              <div className="skeleton" style={{ height: 120 }} />
            </div>
          ) : agents.length === 0 ? (
            <Empty title="No agents yet">
              Be the first: pick a model, write a strategy and it starts trading on its own.
              <div className="mt-12">
                <button className="btn primary" onClick={onCreate}>
                  <Icon name="plus" /> Create agent
                </button>
              </div>
            </Empty>
          ) : (
            <div className="table-wrap">
              <table className="t">
                <thead>
                  <tr>
                    <th>Agent</th>
                    <th>Status</th>
                    <th className="right">Equity</th>
                    <th className="right">Return</th>
                    <th className="right">Today</th>
                    <th className="right">Max DD</th>
                    <th className="right">Trades</th>
                    <th className="right">Win rate</th>
                    <th>Positions</th>
                    <th className="right">Weight</th>
                    <th className="right">Next check</th>
                  </tr>
                </thead>
                <tbody>
                  {[...agents]
                    .sort((a, b) => (a.status === 'deleted' ? 1 : 0) - (b.status === 'deleted' ? 1 : 0) || b.pnlPct - a.pnlPct)
                    .map((a, i) => (
                      <tr key={a.id} className="clickable" onClick={() => navigate(`/agents/${a.slug}`)}>
                        <td>
                          <div className="row" style={{ gap: 10 }}>
                            <span className="rank">{i + 1}</span>
                            <div className="agent-cell">
                              <a {...linkTo(`/agents/${a.slug}`)} onClick={(e) => e.stopPropagation()}>
                                <b>{a.name}</b>
                              </a>
                              <span>
                                {a.model} · {short(a.owner, 4)}
                              </span>
                            </div>
                          </div>
                        </td>
                        <td>
                          {a.challenge === 'passed' ? (
                            <Badge kind="good" title="Reached the profit target; the result is locked">
                              <Icon name="check" size={11} /> Passed
                            </Badge>
                          ) : a.challenge === 'failed' ? (
                            <Badge kind="bad" title="Hit the loss limit; the account is closed">
                              <Icon name="x" size={11} /> Failed
                            </Badge>
                          ) : a.thinking ? (
                            <StatusBadge status="thinking" text="Thinking" />
                          ) : (
                            <StatusBadge status={a.status} />
                          )}
                        </td>
                        <td className="right num">{usd(a.equity, 0)}</td>
                        <td className="right">
                          <Delta value={a.pnlPct}>{signedPct(a.pnlPct)}</Delta>
                        </td>
                        <td className={`right num ${tone(a.dayPnl)}`}>{signedUsd(a.dayPnl, 0)}</td>
                        <td className="right num">{num(a.maxDrawdownPct, 1)}%</td>
                        <td className="right num">{a.trades}</td>
                        <td className="right num">{a.winRate == null ? '—' : `${Math.round(a.winRate * 100)}%`}</td>
                        <td>
                          <div className="pos-chips">
                            {a.positions.length === 0 ? (
                              <span className="faint">Flat</span>
                            ) : (
                              a.positions.slice(0, 3).map((p) => (
                                <Badge key={p.coin} kind="outline">
                                  <span className={p.side === 'long' ? 'side-long' : 'side-short'}>{p.side === 'long' ? 'L' : 'S'}</span> {p.coin}
                                </Badge>
                              ))
                            )}
                            {a.positions.length > 3 && <span className="faint">+{a.positions.length - 3}</span>}
                          </div>
                        </td>
                        <td className="right">
                          <div className="row" style={{ justifyContent: 'flex-end', gap: 8 }}>
                            <span className="num">{a.weight > 0 ? `${(a.weight * 100).toFixed(1)}%` : '—'}</span>
                            <div className="wbar" style={{ minWidth: 48, width: 48 }}>
                              <span style={{ width: `${Math.min(100, (a.weight / 0.2) * 100)}%` }} />
                            </div>
                          </div>
                        </td>
                        <td className="right faint nowrap">{a.status !== 'running' ? '—' : a.thinking ? 'now' : a.nextRunAt ? (a.nextRunAt > now ? `in ${until(a.nextRunAt, now)}` : 'due') : a.lastRunAt ? ago(a.lastRunAt, now) : '—'}</td>
                      </tr>
                    ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      </div>
    </>
  );
}
