import { useEffect, useState } from 'react';
import { api, ApiError, useResource } from '../lib/api';
import { TreasuryCard } from '../components/TreasuryCard';
import { num, short, signedPct, usd } from '../lib/format';
import { linkTo } from '../lib/router';
import type { Account, AgentView, BoardRow, Fill, OrderView } from '../lib/types';
import { CandleChart } from '../components/charts';
import { AccountStats, ChatPanel, FillsTable, HederaRecords, OrdersTable, PositionsTable, RunsTimeline } from '../components/parts';
import { Badge, Card, Delta, Empty, ErrorNote, Icon, Seg, Skeleton, toast } from '../components/ui';
import { AgentHeader, EquityCard } from './AgentPage';

interface FundStatus {
  mode: 'waiting' | 'live';
  /** Why it isn't trading: it trades real money only. */
  blocker: string | null;
  liveBlocker: string | null;
  llmBlocker: string | null;
  provider: string;
  model: string;
  owner: string | null;
  limits: { venue: string; network: string; maxOrderUsd: number; maxGrossUsd: number; dailyLossLimitUsd: number; maxLeverage: number };
  account: Account | null;
  accountError: string | null;
  economics: { inferenceUsd: number; runs: number; signalIncomeUsd: number; dataUsd: number };
  paidData: { enabled: boolean; blocker: string | null; seller: string | null; payer: string | null; spentUsd: number; purchases: number; spentTodayUsd: number; dailyCapUsd: number; last: { at: number; tx: string | null; url: string | null } | null } | null;
  intervalMin: number;
  dailyBudgetUsd: number;
  spentTodayUsd: number;
  hyperliquidAccount: string | null;
}
interface Crowd {
  agents: number;
  weightedAgents: number;
  coins: Record<string, { longs: number; shorts: number; netNotional: number; weightedNet: number; weightedAgents: number }>;
}

/** Diverging bar: net weighted exposure, long to the right, short to the left, with the sign in text too. */
function Stance({ value, scale = 0.5 }: { value: number; scale?: number }) {
  const w = Math.min(50, (Math.abs(value) / scale) * 50);
  return (
    <div className="stance" aria-hidden>
      {value !== 0 && <span style={value > 0 ? { left: '50%', width: `${w}%`, background: 'var(--up)' } : { right: '50%', width: `${w}%`, background: 'var(--down)' }} />}
    </div>
  );
}

export function FundPage({ slug }: { slug: string }) {
  const fund = useResource<{ agent: AgentView | null; status: FundStatus; crowd: Crowd }>('/v1/fund', { intervalMs: 20_000, on: ['fill', 'order', 'run', 'fund', 'agent'], debounceMs: 1200 });
  const board = useResource<{ agents: BoardRow[] }>('/v1/agents', { intervalMs: 30_000, on: ['agent'], debounceMs: 2000 });
  const fills = useResource<{ fills: Fill[] }>(`/v1/agents/${slug}/fills?limit=300`, { intervalMs: 60_000, on: ['fill'], debounceMs: 900 });
  const orders = useResource<{ orders: OrderView[] }>(`/v1/agents/${slug}/orders?limit=60`, { intervalMs: 60_000, on: ['order', 'fill'], debounceMs: 900 });
  const [coin, setCoin] = useState<string | null>(null);
  const d = fund.data;

  useEffect(() => {
    if (!d?.agent || coin) return;
    setCoin(d.status.account?.positions[0]?.coin ?? 'BTC');
  }, [d, coin]);

  if (fund.error && !d) return <ErrorNote error={fund.error} />;
  if (!d)
    return (
      <div className="stack">
        <Skeleton h={60} />
        <Skeleton h={90} />
        <Skeleton h={380} />
      </div>
    );
  if (!d.agent) return <Empty title="The fund is not set up on this server" />;

  const { agent, status, crowd } = d;
  const account = status.account;
  const weighted = (board.data?.agents ?? []).filter((a) => a.kind === 'user' && a.weight > 0).sort((a, b) => b.weight - a.weight);
  const crowdRows = Object.entries(crowd.coins).sort((a, b) => Math.abs(b[1].weightedNet) - Math.abs(a[1].weightedNet));
  const chartCoins = [...new Set([...(account?.positions.map((p) => p.coin) ?? []), ...agent.markets])];

  return (
    <>
      <AgentHeader
        agent={agent}
        right={
          <>
            {status.mode === 'live' ? (
              <Badge kind="warn">
                <Icon name="alert" size={11} /> Live on Hyperliquid {status.limits.network}
              </Badge>
            ) : (
              <Badge kind="info">
                <Icon name="shield" size={11} /> Real money only · not trading yet
              </Badge>
            )}
            {agent.isOwner && (
              <button
                className="btn"
                disabled={agent.status !== 'running' || agent.thinking || !!status.blocker}
                onClick={() =>
                  void api(`/v1/agents/${agent.slug}/run`, { method: 'POST' })
                    .then(() => toast('Check-in started'))
                    .catch((e) => toast(e instanceof ApiError ? e.message : 'Could not start a run.'))
                }
              >
                <Icon name="play" size={12} /> Run now
              </button>
            )}
          </>
        }
      />

      <div className="stack" style={{ gap: 8 }}>
        {status.mode === 'waiting' ? (
          <div className="callout warn">
            {agent.name} trades real money on Hyperliquid and nothing else: no paper book. It isn't trading yet ({status.liveBlocker}). Until the operator connects a funded Hyperliquid API wallet it doesn't think, trade or spend model budget.
          </div>
        ) : (
          status.blocker && <div className="callout warn">Waiting for configuration: {status.blocker}. Until then the fund holds its positions and places no new orders.</div>
        )}
        {status.accountError && <div className="callout bad">Could not read the account: {status.accountError}</div>}
      </div>

      {account && (
        <div className="mt-16">
          <AccountStats account={account} />
        </div>
      )}

      <div className="grid split-main mt-16">
        <Card
          title="Price and fills"
          sub="Live Hyperliquid candles"
          actions={chartCoins.length > 1 ? <Seg label="Market" value={coin ?? chartCoins[0]!} onChange={setCoin} options={chartCoins.map((c) => ({ value: c, label: c }))} /> : null}
          flush
        >
          {coin && <CandleChart coin={coin} fills={fills.data?.fills ?? []} height={360} />}
        </Card>
        <Card title="Crowd positioning" sub={`${crowd.agents} agents · ${crowd.weightedAgents} weighted`} flush>
          {crowdRows.length === 0 ? (
            <Empty title="No agent positions yet">The fund reads this when agents hold positions: who is long, who is short, and how much the skilled ones lean.</Empty>
          ) : (
            <div className="table-wrap">
              <table className="t compact">
                <thead>
                  <tr>
                    <th>Market</th>
                    <th className="right">Long / short</th>
                    <th className="right">Net notional</th>
                    <th>Weighted lean</th>
                  </tr>
                </thead>
                <tbody>
                  {crowdRows.map(([c, v]) => (
                    <tr key={c}>
                      <td>
                        <b>{c}</b>
                      </td>
                      <td className="right num">
                        <span className="side-long">{v.longs}</span> / <span className="side-short">{v.shorts}</span>
                      </td>
                      <td className="right">
                        <Delta value={v.netNotional}>{usd(Math.abs(v.netNotional), 0)}</Delta>
                      </td>
                      <td>
                        <div className="row" style={{ gap: 8 }}>
                          <Stance value={v.weightedNet} />
                          <span className="num faint" style={{ fontSize: 12 }}>
                            {v.weightedNet === 0 ? 'neutral' : `${v.weightedNet > 0 ? 'long' : 'short'} ${num(Math.abs(v.weightedNet), 2)}`}
                          </span>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      </div>

      <div className="grid cols-2 mt-16">
        {account ? (
          <EquityCard slug={slug} start={account.startEquity} />
        ) : (
          <Card title="Equity">
            <Empty title="No live account connected">Equity shows here from the fund's Hyperliquid account once live trading is on.</Empty>
          </Card>
        )}
        <Card title="Positions" sub={account ? `${account.positions.length} open` : undefined} flush>
          {account ? <PositionsTable positions={account.positions} /> : <Empty>No live account connected yet.</Empty>}
        </Card>
      </div>

      <div className="grid split-main mt-16" style={{ alignItems: 'start' }}>
        <div className="stack">
          <RunsTimeline slug={slug} agentId={agent.id} title="Journal" sub="Tape, positioning, the floor, the decision, and when it checks next" />
          <Card title="Orders" flush>
            <OrdersTable orders={orders.data?.orders ?? []} />
          </Card>
          <Card title="Fills" sub="Every fill is a Hedera record" flush>
            <FillsTable fills={fills.data?.fills ?? []} />
          </Card>
        </div>
        <div className="stack">
          {agent.isOwner ? (
            <ChatPanel slug={slug} agentId={agent.id} name={agent.name} disabled={status.blocker ? `Not yet: ${status.blocker}.` : null} />
          ) : (
            <Card title="Chat">
              <div className="faint">
                Only the fund's owner wallet{status.owner ? <> (<span className="mono">{short(status.owner)}</span>)</> : ''} can talk to {agent.name}. Everything it does is public here.
              </div>
            </Card>
          )}
          <TreasuryCard fundName={agent.name} isOwner={agent.isOwner} />
          <Card title="Mandate">
            <div className="strategy">{agent.strategy}</div>
          </Card>
          <Card title="Limits and cost">
            <dl className="kv">
              <dt>Venue</dt>
              <dd>
                Hyperliquid {status.limits.network}, real money{status.mode === 'live' ? '' : ' (not connected yet)'}
              </dd>
              <dt>Max order</dt>
              <dd>{usd(status.limits.maxOrderUsd, 0)}</dd>
              <dt>Max gross exposure</dt>
              <dd>{usd(status.limits.maxGrossUsd, 0)}</dd>
              <dt>Daily loss limit</dt>
              <dd>{usd(status.limits.dailyLossLimitUsd, 0)}</dd>
              {status.hyperliquidAccount && (
                <>
                  <dt>Account</dt>
                  <dd>
                    <a href={`https://app.hyperliquid.xyz/explorer/address/${status.hyperliquidAccount}`} target="_blank" rel="noopener" className="mono">
                      {short(status.hyperliquidAccount)} <Icon name="ext" size={10} />
                    </a>
                  </dd>
                </>
              )}
              <dt>Max leverage</dt>
              <dd>{status.limits.maxLeverage}x</dd>
              <dt>Model</dt>
              <dd>{agent.modelName}</dd>
              <dt>Thinks</dt>
              <dd>every {status.intervalMin} min</dd>
              <dt>Model budget today</dt>
              <dd>
                {usd(status.spentTodayUsd, 2)} of {usd(status.dailyBudgetUsd, 2)}
              </dd>
              <dt>Inference spent</dt>
              <dd>
                {usd(status.economics.inferenceUsd, 2)} over {status.economics.runs} runs
              </dd>
              <dt>Signal sales (x402)</dt>
              <dd>{usd(status.economics.signalIncomeUsd, 2)}</dd>
              {status.paidData && (
                <>
                  <dt>Data bought (x402)</dt>
                  <dd>
                    {status.paidData.enabled ? (
                      <>
                        {usd(status.paidData.spentUsd, 3)} over {status.paidData.purchases} {status.paidData.purchases === 1 ? 'purchase' : 'purchases'} from {status.paidData.seller ? new URL(status.paidData.seller).host : 'another agent'}, paid by Hedera {status.paidData.payer}
                        {status.paidData.last?.url && (
                          <>
                            {' · '}
                            <a href={status.paidData.last.url} target="_blank" rel="noopener">
                              last on HashScan
                            </a>
                          </>
                        )}
                      </>
                    ) : (
                      <span className="faint">off: {status.paidData.blocker}</span>
                    )}
                  </dd>
                </>
              )}
            </dl>
          </Card>
          <Card title="Agent weights" sub="Who the fund listens to" flush>
            {weighted.length === 0 ? (
              <Empty>No agent has earned weight yet. It takes at least 3 trades and a positive risk-adjusted record.</Empty>
            ) : (
              <div className="table-wrap">
                <table className="t compact">
                  <tbody>
                    {weighted.map((a) => (
                      <tr key={a.id}>
                        <td>
                          <a {...linkTo(`/agents/${a.slug}`)}>{a.name}</a>
                        </td>
                        <td className="right">
                          <Delta value={a.pnlPct}>{signedPct(a.pnlPct)}</Delta>
                        </td>
                        <td style={{ width: 110 }}>
                          <div className="wbar">
                            <span style={{ width: `${Math.min(100, (a.weight / 0.2) * 100)}%` }} />
                          </div>
                        </td>
                        <td className="right num">{(a.weight * 100).toFixed(1)}%</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
          <HederaRecords slug={slug} />
        </div>
      </div>
    </>
  );
}
