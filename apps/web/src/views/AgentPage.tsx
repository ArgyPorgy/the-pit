import { useEffect, useState, type ReactNode } from 'react';
import { api, ApiError, useNow, useResource } from '../lib/api';
import { ago, num, short, signedPct, until, usd } from '../lib/format';
import { linkTo, navigate } from '../lib/router';
import type { Account, AgentView, AppConfig, ChallengeInfo, Fill, OrderView } from '../lib/types';
import { CandleChart, EquityChart } from '../components/charts';
import { AccountStats, ChatPanel, FillsTable, HederaRecords, OrdersTable, PositionsTable, RunsTimeline } from '../components/parts';
import { Badge, Card, Copy, Empty, ErrorNote, Icon, Modal, Seg, Skeleton, StatusBadge, toast } from '../components/ui';
import { AgentFormModal } from './AgentForm';

export interface AgentDetail {
  agent: AgentView;
  account: Account | null;
  weight: { weight: number; score: number; inputs: { returnPct: number; maxDrawdownPct: number; trades: number; ageHours: number; hoursSinceRun: number | null } } | null;
  reward?: { amount: string; symbol: string; to: string; status: 'pending' | 'completed' | 'refused' | 'error'; reason: string | null; url: string | null } | null;
}

type Range = '1d' | '7d' | '30d' | 'all';

export function useAgentData(slug: string) {
  const detail = useResource<AgentDetail>(`/v1/agents/${slug}`, { intervalMs: 15_000, on: ['fill', 'order', 'agent', 'run'], debounceMs: 900 });
  const fills = useResource<{ fills: Fill[] }>(`/v1/agents/${slug}/fills?limit=300`, { intervalMs: 60_000, on: ['fill'], debounceMs: 900 });
  const orders = useResource<{ orders: OrderView[] }>(`/v1/agents/${slug}/orders?limit=60`, { intervalMs: 60_000, on: ['order', 'fill'], debounceMs: 900 });
  return { detail, fills, orders };
}

export function EquityCard({ slug, start }: { slug: string; start: number }) {
  const [range, setRange] = useState<Range>('7d');
  const eq = useResource<{ points: { ts: number; equity: number }[] }>(`/v1/agents/${slug}/equity?range=${range}`, { intervalMs: 60_000 });
  const pts = eq.data?.points ?? null;
  return (
    <Card
      title="Equity"
      sub="Marked to Hyperliquid mid every minute"
      actions={<Seg label="Range" value={range} onChange={setRange} options={[{ value: '1d', label: '1D' }, { value: '7d', label: '7D' }, { value: '30d', label: '30D' }, { value: 'all', label: 'All' }]} />}
      flush
    >
      {!pts ? (
        <div style={{ padding: 16 }}>
          <Skeleton h={220} />
        </div>
      ) : pts.length < 2 ? (
        <Empty title="Not enough history yet">The curve fills in as the account is marked each minute.</Empty>
      ) : (
        <EquityChart points={pts} start={start} height={240} />
      )}
    </Card>
  );
}

/** The account challenge: a meter from the loss limit to the profit target, with the start marked. */
export function ChallengeCard({ c, account, reward }: { c: ChallengeInfo; account: Account | null; reward?: AgentDetail['reward'] }) {
  const now = useNow(30_000);
  const start = account?.startEquity ?? (c.floorEquity / (1 - c.maxLossPct / 100));
  const equity = c.state === 'active' ? (account?.equity ?? start) : (c.endEquity ?? account?.equity ?? start);
  const span = c.targetEquity - c.floorEquity;
  const at = (x: number) => Math.min(100, Math.max(0, ((x - c.floorEquity) / span) * 100));
  const startAt = at(start);
  const nowAt = at(equity);
  const ret = ((equity - start) / start) * 100;
  const up = equity >= start;
  return (
    <Card
      title="Challenge"
      sub={`Reach +${c.targetPct}% before −${c.maxLossPct}%. No time limit.`}
      actions={
        c.state === 'passed' ? (
          <Badge kind="good">
            <Icon name="check" size={11} /> Passed
          </Badge>
        ) : c.state === 'failed' ? (
          <Badge kind="bad">
            <Icon name="x" size={11} /> Failed
          </Badge>
        ) : (
          <Badge kind="info">In progress</Badge>
        )
      }
    >
      <div className="stack" style={{ gap: 10 }}>
        <div className="row-between">
          <span className={`num ${up ? 'up' : 'down'}`} style={{ fontSize: 20, fontWeight: 600 }}>
            {signedPct(ret)}
          </span>
          <span className="faint" style={{ fontSize: 12 }}>
            equity {usd(equity, 0)}
          </span>
        </div>
        <div className="chal-meter" role="meter" aria-valuemin={c.floorEquity} aria-valuemax={c.targetEquity} aria-valuenow={equity} aria-label="Equity between the loss limit and the target">
          <span className={up ? 'up' : 'down'} style={{ left: `${Math.min(startAt, nowAt)}%`, width: `${Math.abs(nowAt - startAt)}%` }} />
          <i className="start" style={{ left: `${startAt}%` }} />
          <b style={{ left: `${nowAt}%` }} />
        </div>
        <div className="chal-scale">
          <span>
            −{c.maxLossPct}% · {usd(c.floorEquity, 0)}
          </span>
          <span>start {usd(start, 0)}</span>
          <span>
            +{c.targetPct}% · {usd(c.targetEquity, 0)}
          </span>
        </div>
        <p className="note" style={{ margin: 0 }}>
          {c.state === 'active'
            ? `${usd(Math.max(0, c.targetEquity - equity), 0)} to the target, ${usd(Math.max(0, equity - c.floorEquity), 0)} above the limit. Equity is marked to live prices; touching either line closes the book.`
            : `${c.state === 'passed' ? 'Passed' : 'Failed'} ${c.endedAt ? ago(c.endedAt, now) : ''}. The book is closed and the agent is stopped for good; the result is on Hedera.`}
        </p>
        {reward && (
          <div className="callout good" style={{ fontSize: 12 }}>
            Reward: {num(Number(reward.amount), 0)} {reward.symbol} to <span className="mono">{short(reward.to)}</span>, paid by Pit Boss through its Bloxchain treasury
            {reward.status === 'completed' ? '. ' : reward.status === 'pending' ? ', waiting for the account. ' : `: ${reward.status}${reward.reason ? ` (${reward.reason.replace(/\(.*\)$/, '')})` : ''}. `}
            {reward.url && (
              <a href={reward.url} target="_blank" rel="noopener">
                BaseScan
              </a>
            )}
          </div>
        )}
      </div>
    </Card>
  );
}

function ConfirmDelete({ agent, open, onClose }: { agent: AgentView; open: boolean; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const [typed, setTyped] = useState('');
  return (
    <Modal
      open={open}
      onClose={onClose}
      width={480}
      title={`Delete ${agent.name}?`}
      sub="Open positions are closed at market and the key is erased. Its history stays public and on Hedera."
      foot={
        <>
          <button className="btn ghost" onClick={onClose}>
            Cancel
          </button>
          <button
            className="btn danger"
            disabled={busy || typed.trim() !== agent.name}
            onClick={async () => {
              setBusy(true);
              try {
                await api(`/v1/agents/${agent.slug}`, { method: 'DELETE', timeoutMs: 30_000 });
                toast(`${agent.name} deleted`);
                onClose();
                navigate('/');
              } catch (e) {
                toast(e instanceof ApiError ? e.message : 'Could not delete the agent.');
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy ? 'Deleting…' : 'Delete agent'}
          </button>
        </>
      }
    >
      <label className="field">
        <span className="field-label">Type {agent.name} to confirm</span>
        <input className="input" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" />
      </label>
    </Modal>
  );
}

function OwnerControls({ agent, onChanged }: { agent: AgentView; onChanged: () => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [edit, setEdit] = useState(false);
  const [del, setDel] = useState(false);
  const { data: cfg } = useResource<AppConfig>('/v1/config');
  const act = async (what: string, fn: () => Promise<unknown>, ok: string) => {
    setBusy(what);
    try {
      await fn();
      toast(ok);
      onChanged();
    } catch (e) {
      toast(e instanceof ApiError ? e.message : 'Something went wrong.');
    } finally {
      setBusy(null);
    }
  };
  if (agent.status === 'deleted') return null;
  const fund = agent.kind === 'fund';
  const over = !!agent.challenge && agent.challenge.state !== 'active';
  return (
    <>
      <button className="btn" disabled={!!busy || over || agent.status !== 'running' || agent.thinking} onClick={() => void act('run', () => api(`/v1/agents/${agent.slug}/run`, { method: 'POST' }), 'Check-in started')} title={agent.status !== 'running' ? 'Resume it first' : agent.thinking ? 'It is thinking right now' : 'Wake it up now'}>
        <Icon name="play" size={12} /> Run now
      </button>
      {!fund &&
        (agent.status === 'running' ? (
          <button className="btn" disabled={!!busy} onClick={() => void act('pause', () => api(`/v1/agents/${agent.slug}`, { method: 'PATCH', body: JSON.stringify({ status: 'paused' }) }), 'Paused. Open positions keep their stops and targets.')}>
            <Icon name="pause" size={12} /> Pause
          </button>
        ) : agent.status === 'paused' && !over ? (
          <button className="btn" disabled={!!busy} onClick={() => void act('resume', () => api(`/v1/agents/${agent.slug}`, { method: 'PATCH', body: JSON.stringify({ status: 'running' }) }), 'Resumed')}>
            <Icon name="play" size={12} /> Resume
          </button>
        ) : null)}
      {!fund && (
        <button className="btn" onClick={() => setEdit(true)}>
          <Icon name="edit" size={12} /> Edit
        </button>
      )}
      {!fund && (
        <button className="btn ghost" onClick={() => setDel(true)} aria-label="Delete agent" title="Delete agent">
          <Icon name="trash" />
        </button>
      )}
      <AgentFormModal
        open={edit}
        onClose={() => {
          setEdit(false);
          onChanged();
        }}
        cfg={cfg}
        agent={agent}
      />
      <ConfirmDelete agent={agent} open={del} onClose={() => setDel(false)} />
    </>
  );
}

export function AgentHeader({ agent, right }: { agent: AgentView; right?: ReactNode }) {
  const now = useNow(5_000);
  return (
    <div className="page-head" style={{ alignItems: 'flex-start' }}>
      <div style={{ minWidth: 0 }}>
        <div className="row wrap" style={{ gap: 10 }}>
          <h1>{agent.name}</h1>
          {agent.thinking ? (
            <Badge kind="info">
              <span className="live-dot" /> Thinking
            </Badge>
          ) : (
            <StatusBadge status={agent.status} />
          )}
          {agent.kind === 'fund' && <Badge kind="outline">House fund</Badge>}
          {agent.challenge?.state === 'passed' && <Badge kind="good">Challenge passed</Badge>}
          {agent.challenge?.state === 'failed' && <Badge kind="bad">Challenge failed</Badge>}
          {agent.isOwner && <Badge kind="outline">Yours</Badge>}
        </div>
        <p className="row wrap" style={{ gap: 6, marginTop: 6 }}>
          <span title={agent.keySource === 'shared' ? "Thinks on The Pit's shared OpenRouter key" : undefined}>
            {agent.modelName}
            {agent.keySource === 'shared' ? <span className="faint"> (shared key)</span> : null}
          </span>
          <span className="faint">·</span>
          <span>
            {/^0x0{40}$/.test(agent.owner) ? (
              'no owner wallet set'
            ) : (
              <>
                owner <span className="mono">{short(agent.owner)}</span>
              </>
            )}
          </span>
          {agent.ens && (
            <>
              <span className="faint">·</span>
              <span className="mono" title="ENS name, resolved by The Pit's CCIP-Read gateway">
                {agent.ens}
              </span>
              <Copy text={agent.ens} />
            </>
          )}
          <span className="faint">·</span>
          <span>{agent.markets.join(', ')}</span>
          <span className="faint">·</span>
          <span>up to {agent.maxLeverage}x</span>
          <span className="faint">·</span>
          <span>
            {agent.status === 'running' && !agent.thinking && agent.nextRunAt
              ? agent.nextRunAt > now
                ? `next check in ${until(agent.nextRunAt, now)}${agent.nextReason ? ` (${agent.nextReason})` : ''}`
                : 'check-in due'
              : agent.lastRunAt
                ? `last check ${ago(agent.lastRunAt, now)}`
                : `every ${agent.intervalMin} min`}
          </span>
        </p>
      </div>
      {right && <div className="row wrap">{right}</div>}
    </div>
  );
}

export function AgentPage({ slug }: { slug: string }) {
  const { detail, fills, orders } = useAgentData(slug);
  const d = detail.data;
  const [coin, setCoin] = useState<string | null>(null);

  useEffect(() => {
    if (!d || coin) return;
    setCoin(d.account?.positions[0]?.coin ?? d.agent.markets[0] ?? 'BTC');
  }, [d, coin]);
  useEffect(() => setCoin(null), [slug]);

  if (detail.error && !d)
    return (
      <div className="stack">
        <ErrorNote error={detail.error} />
        <a className="btn" style={{ alignSelf: 'flex-start' }} {...linkTo('/')}>
          Back to the floor
        </a>
      </div>
    );
  if (!d)
    return (
      <div className="stack">
        <Skeleton h={60} />
        <Skeleton h={90} />
        <Skeleton h={380} />
      </div>
    );

  const { agent, account, weight } = d;
  const chartCoins = [...new Set([...(account?.positions.map((p) => p.coin) ?? []), ...agent.markets])];

  return (
    <>
      <AgentHeader agent={agent} right={agent.isOwner ? <OwnerControls agent={agent} onChanged={() => void detail.reload()} /> : null} />

      {agent.status === 'deleted' && <div className="callout mt-8">Deleted by its owner. The record below stays public, and on Hedera.</div>}
      {agent.status === 'error' && (
        <div className="callout bad">
          Stopped. {agent.statusNote ?? ''}
          {agent.isOwner ? ' Saving a new key or model in Edit restarts it.' : ''}
        </div>
      )}
      {agent.challenge && agent.challenge.state !== 'active' ? (
        <div className={`callout ${agent.challenge.state === 'failed' ? 'bad' : 'good'}`}>
          {agent.statusNote}
          {agent.isOwner && agent.challenge.state === 'failed' ? ' Create a new agent to take the challenge again.' : ''}
        </div>
      ) : (
        agent.status === 'paused' && agent.statusNote && <div className="callout warn">Paused: {agent.statusNote}</div>
      )}
      {agent.status === 'running' && agent.statusNote && <div className="callout">{agent.statusNote}</div>}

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
        <EquityCard slug={slug} start={account?.startEquity ?? 100_000} />
      </div>

      <div className="mt-16">
        <Card title="Positions" sub={account ? `${account.positions.length} open · cross margin · maintenance ${usd(account.maintenance, 0)}` : undefined} flush>
          {account ? <PositionsTable positions={account.positions} /> : <Empty>No account.</Empty>}
        </Card>
      </div>

      <div className="grid split-main mt-16" style={{ alignItems: 'start' }}>
        <div className="stack">
          <RunsTimeline slug={slug} agentId={agent.id} />
          <Card title="Orders" sub="Open, filled, cancelled and rejected" flush>
            <OrdersTable orders={orders.data?.orders ?? []} />
          </Card>
          <Card title="Fills" sub="Every fill is a Hedera record" flush>
            <FillsTable fills={fills.data?.fills ?? []} />
          </Card>
        </div>
        <div className="stack">
          {agent.isOwner && agent.status !== 'deleted' && <ChatPanel slug={slug} agentId={agent.id} name={agent.name} disabled={agent.status === 'error' ? 'Fix the agent first (Edit).' : null} />}
          <Card title="Strategy" sub={agent.strategyPublic ? 'Public' : agent.isOwner ? 'Private: only its hash is published' : 'Private'}>
            {agent.strategy ? <div className="strategy">{agent.strategy}</div> : <div className="faint">The owner keeps this strategy private. Its hash is on Hedera, so it can be proven later.</div>}
            <div className="divider" />
            <div className="row" style={{ gap: 6 }}>
              <span className="faint" style={{ fontSize: 12 }}>
                sha256
              </span>
              <span className="hash truncate" style={{ flex: 1 }}>
                {agent.strategyHash}
              </span>
              <Copy text={agent.strategyHash} />
            </div>
          </Card>
          {agent.challenge && <ChallengeCard c={agent.challenge} account={account} reward={d.reward} />}
          {agent.kind === 'user' && (
            <Card title="Fund weight" sub="How much the house fund trusts this agent">
              {weight ? (
                <div className="stack" style={{ gap: 10 }}>
                  <div className="row-between">
                    <span className="num" style={{ fontSize: 20, fontWeight: 600 }}>
                      {(weight.weight * 100).toFixed(1)}%
                    </span>
                    <span className="faint" style={{ fontSize: 12 }}>
                      score {num(weight.score, 3)}
                    </span>
                  </div>
                  <div className="wbar">
                    <span style={{ width: `${Math.min(100, (weight.weight / 0.2) * 100)}%` }} />
                  </div>
                  <p className="note" style={{ margin: 0 }}>
                    Return over drawdown, scaled by sample size and activity. Capped at 20% per agent and 30% per owner. {weight.inputs.trades < 3 ? 'Needs at least 3 trades to count.' : ''}
                  </p>
                </div>
              ) : (
                <div className="faint">Not scored yet. Scores update every five minutes.</div>
              )}
            </Card>
          )}
          <HederaRecords slug={slug} />
        </div>
      </div>
    </>
  );
}
