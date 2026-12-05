import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, ApiError, useNow, useResource, useStream } from '../lib/api';
import { ago, clock, label, num, price, qty, signedPct, signedUsd, tone, usd } from '../lib/format';
import { linkTo } from '../lib/router';
import type { Account, Fill, HcsLink, OrderView, Position, Run, RunStep } from '../lib/types';
import { Badge, Card, Delta, Empty, Icon, Stat, StatusBadge, toast } from './ui';

// ---------------------------------------------------------------------------------------------
// Hedera proof link: every fill and decision carries one.
// ---------------------------------------------------------------------------------------------
export function HcsBadge({ link, compact }: { link: HcsLink | null | undefined; compact?: boolean }) {
  if (!link) return <span className="faint">—</span>;
  if (link.status === 'on_hedera' && link.url)
    return (
      <a href={link.url} target="_blank" rel="noopener" className="badge good" title={`Topic ${link.topicId}, message #${link.seq}. sha256 ${link.hash}`}>
        <Icon name="check" size={11} />
        {compact ? `#${link.seq}` : `HCS #${link.seq}`}
        <Icon name="ext" size={10} />
      </a>
    );
  if (link.status === 'publishing')
    return (
      <span className="badge warn" title={`Queued for Hedera. sha256 ${link.hash}`}>
        <Icon name="clock" size={11} />
        {compact ? 'Queued' : 'Publishing'}
      </span>
    );
  return (
    <span className="badge" title={`Hash-chained locally (sha256 ${link.hash}); published once Hedera is configured.`}>
      <Icon name="shield" size={11} />
      {compact ? 'Chained' : 'Hash-chained'}
    </span>
  );
}

// ---------------------------------------------------------------------------------------------
// Account
// ---------------------------------------------------------------------------------------------
export function AccountStats({ account }: { account: Account }) {
  return (
    <div className="grid cols-5">
      <Stat label="Equity" value={<span className="num">{usd(account.equity, 0)}</span>} sub={`Started at ${usd(account.startEquity, 0)}`} />
      <Stat
        label="Total P&L"
        value={<Delta value={account.pnl}>{signedUsd(account.pnl, 0)}</Delta>}
        sub={
          <span className={tone(account.pnlPct)}>
            {signedPct(account.pnlPct)} · realized {signedUsd(account.realizedPnl, 0)}
          </span>
        }
      />
      <Stat label="Today" value={<Delta value={account.dayPnl}>{signedUsd(account.dayPnl, 0)}</Delta>} sub={`Fees ${usd(account.feesPaid, 2)} · funding ${signedUsd(-account.fundingPaid, 2)}`} />
      <Stat label="Exposure" value={<span className="num">{usd(account.grossNotional, 0)}</span>} sub={`${num(account.leverage, 2)}x · margin ${usd(account.marginUsed, 0)} · free ${usd(account.available, 0)}`} />
      <Stat
        label="Record"
        value={
          <span className="num">
            {account.trades} {account.trades === 1 ? 'trade' : 'trades'}
          </span>
        }
        sub={`Win rate ${account.winRate == null ? '—' : `${Math.round(account.winRate * 100)}%`} · max DD ${num(account.maxDrawdownPct, 1)}%${account.liquidations ? ` · ${account.liquidations} liq.` : ''}`}
      />
    </div>
  );
}

export function PositionsTable({ positions }: { positions: Position[] }) {
  if (!positions.length) return <Empty title="Flat">No open positions.</Empty>;
  return (
    <div className="table-wrap">
      <table className="t">
        <thead>
          <tr>
            <th>Market</th>
            <th className="right">Size</th>
            <th className="right">Entry</th>
            <th className="right">Mark</th>
            <th className="right">Notional</th>
            <th className="right">Unrealized</th>
            <th className="right">Liq. price</th>
            <th className="right">Stop / target</th>
            <th className="right">Funding</th>
          </tr>
        </thead>
        <tbody>
          {positions.map((p) => (
            <tr key={p.coin}>
              <td>
                <div className="row">
                  <b>{p.coin}</b>
                  <span className={p.side === 'long' ? 'side-long' : 'side-short'}>{p.side === 'long' ? 'Long' : 'Short'}</span>
                  <span className="faint">{num(p.leverage, 0)}x</span>
                  {!p.fresh && <Badge kind="warn" title="Price feed is stale">stale</Badge>}
                </div>
              </td>
              <td className="right num">{qty(p.size)}</td>
              <td className="right num">{price(p.entryPx)}</td>
              <td className="right num">{price(p.markPx)}</td>
              <td className="right num">{usd(p.notional, 0)}</td>
              <td className="right">
                <Delta value={p.unrealizedPnl}>
                  {signedUsd(p.unrealizedPnl, 2)} <span className="faint">({signedPct(p.roePct, 1)})</span>
                </Delta>
              </td>
              <td className="right num">{p.liqPx ? price(p.liqPx) : <span className="faint">—</span>}</td>
              <td className="right num">
                {p.slPx ? price(p.slPx) : <span className="faint">—</span>} / {p.tpPx ? price(p.tpPx) : <span className="faint">—</span>}
              </td>
              <td className="right num">{signedUsd(-p.fundingSinceOpen, 2)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function OrdersTable({ orders, empty = 'No orders yet.' }: { orders: OrderView[]; empty?: string }) {
  if (!orders.length) return <Empty>{empty}</Empty>;
  return (
    <div className="table-wrap scroll-y">
      <table className="t compact">
        <thead>
          <tr>
            <th>Time</th>
            <th>Order</th>
            <th className="right">Size</th>
            <th className="right">Limit</th>
            <th className="right">Stop / target</th>
            <th>Status</th>
            <th>Note</th>
          </tr>
        </thead>
        <tbody>
          {orders.map((o) => (
            <tr key={o.id}>
              <td className="mono faint nowrap">{clock(o.createdAt)}</td>
              <td className="nowrap">
                <span className={o.side === 'buy' ? 'side-long' : 'side-short'}>{o.side === 'buy' ? 'Buy' : 'Sell'}</span> <b>{o.coin}</b> <span className="faint">{o.type}{o.reduceOnly ? ' · reduce-only' : ''} · {o.leverage}x</span>
              </td>
              <td className="right num">{qty(o.size)}</td>
              <td className="right num">{o.limitPx ? price(o.limitPx) : <span className="faint">market</span>}</td>
              <td className="right num">
                {o.slPx ? price(o.slPx) : '—'} / {o.tpPx ? price(o.tpPx) : '—'}
              </td>
              <td>
                <StatusBadge status={o.status} />
              </td>
              <td className="reason" style={{ maxWidth: 220 }}>
                <span className="truncate" style={{ display: 'block' }} title={o.reason ?? o.note ?? ''}>
                  {o.reason ?? o.note ?? ''}
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function FillsTable({ fills, showAgent }: { fills: Fill[]; showAgent?: boolean }) {
  if (!fills.length) return <Empty>No fills yet.</Empty>;
  return (
    <div className="table-wrap scroll-y">
      <table className="t compact">
        <thead>
          <tr>
            <th>Time</th>
            {showAgent && <th>Agent</th>}
            <th>Fill</th>
            <th className="right">Size</th>
            <th className="right">Price</th>
            <th className="right">Notional</th>
            <th className="right">Fee</th>
            <th className="right">Realized</th>
            <th>Hedera</th>
          </tr>
        </thead>
        <tbody>
          {fills.map((f) => (
            <tr key={f.id}>
              <td className="mono faint nowrap">{clock(f.ts, true)}</td>
              {showAgent && <td>{f.agentSlug ? <a {...linkTo(`/agents/${f.agentSlug}`)}>{f.agentName ?? f.agentSlug}</a> : '—'}</td>}
              <td className="nowrap">
                <span className={f.side === 'buy' ? 'side-long' : 'side-short'}>{f.side === 'buy' ? 'Buy' : 'Sell'}</span> <b>{f.coin}</b> <span className="faint">{label(f.kind)} · {f.liquidity}</span>
              </td>
              <td className="right num">{qty(f.size)}</td>
              <td className="right num">{price(f.px)}</td>
              <td className="right num">{usd(f.notional, 0)}</td>
              <td className="right num faint">{usd(f.fee, 2)}</td>
              <td className="right">{f.realizedPnl ? <Delta value={f.realizedPnl}>{signedUsd(f.realizedPnl, 2)}</Delta> : <span className="faint">—</span>}</td>
              <td>
                <HcsBadge link={f.hcs} compact />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// Decisions: every run, its reasoning summary, and each tool call it made.
// ---------------------------------------------------------------------------------------------
function stepBrief(s: RunStep): string {
  const i = (s.input ?? {}) as Record<string, unknown>;
  const o = (s.output ?? {}) as Record<string, unknown>;
  switch (s.tool) {
    case 'place_order': {
      const size = i.size ?? (i.notional_usd ? `$${Number(i.notional_usd).toLocaleString('en-US')}` : '');
      const what = `${String(i.side ?? '').toUpperCase()} ${size} ${i.coin ?? ''} ${i.type ?? 'market'}${i.limit_px ? ` @ ${i.limit_px}` : ''}${i.leverage ? ` ${i.leverage}x` : ''}${i.reduce_only ? ' reduce-only' : ''}${i.reason ? ` — ${i.reason}` : ''}`;
      return o.ok === false ? `${what} · rejected: ${o.message ?? o.error ?? ''}` : what;
    }
    case 'close_position':
      return `${i.coin ?? ''}${i.fraction && i.fraction !== 1 ? ` ${Math.round(Number(i.fraction) * 100)}%` : ''}${i.reason ? ` — ${i.reason}` : ''}`;
    case 'set_protection':
      return `${i.coin ?? ''}${i.stop_loss ? ` stop ${i.stop_loss}` : i.stop_loss === null ? ' remove stop' : ''}${i.take_profit ? ` target ${i.take_profit}` : i.take_profit === null ? ' remove target' : ''}`;
    case 'get_candles':
      return `${i.coin ?? ''} ${i.interval ?? ''}`;
    case 'get_market':
      return Array.isArray(i.coins) ? i.coins.join(', ') : 'all markets';
    case 'get_orderbook':
    case 'get_news':
      return String(i.coin ?? '');
    case 'schedule_next_check':
      return `in ${i.minutes ?? '?'} min${i.reason ? ` — ${i.reason}` : ''}`;
    case 'cancel_orders':
      return String(i.order_id ?? i.coin ?? 'all');
    default:
      return '';
  }
}

function RunItem({ run, now }: { run: Run; now: number }) {
  const [open, setOpen] = useState(false);
  const trades = run.steps.filter((s) => ['place_order', 'close_position', 'set_protection', 'cancel_orders'].includes(s.tool));
  return (
    <div className="run" data-open={open}>
      <button type="button" className="run-head" onClick={() => setOpen(!open)} aria-expanded={open}>
        <Icon name="chevron" size={12} className="chev" />
        <div style={{ minWidth: 0 }}>
          <div className="row wrap" style={{ gap: 6 }}>
            <span className="mono faint">{clock(run.startedAt)}</span>
            <Badge kind="outline">{label(run.trigger)}</Badge>
            {run.status === 'running' ? (
              <Badge kind="info">
                <span className="live-dot" /> Thinking
              </Badge>
            ) : run.status === 'error' ? (
              <StatusBadge status="error" text="Failed" />
            ) : null}
            {trades.length > 0 && <Badge>{trades.length} {trades.length === 1 ? 'action' : 'actions'}</Badge>}
            <span className="faint" style={{ fontSize: 12 }}>
              {run.steps.length} tool {run.steps.length === 1 ? 'call' : 'calls'}
            </span>
          </div>
          {run.error ? (
            <div className="run-summary" style={{ color: '#f3a3a3' }}>
              {run.error}
            </div>
          ) : run.summary ? (
            <div className={`run-summary ${open ? '' : 'clamp'}`}>{run.summary}</div>
          ) : run.private ? (
            <div className="run-summary faint">Reply to its owner is private. The tool calls and any trades are public.</div>
          ) : run.status === 'running' ? null : (
            <div className="run-summary faint">No notes.</div>
          )}
        </div>
        <div className="row" onClick={(e) => e.stopPropagation()}>
          <span className="faint nowrap" style={{ fontSize: 12 }}>
            {ago(run.startedAt, now)}
          </span>
          <HcsBadge link={run.hcs} compact />
        </div>
      </button>
      {open && (
        <div className="run-body">
          {run.steps.length === 0 && <span className="faint">No tool calls.</span>}
          {run.steps.map((s) => (
            <details key={s.idx} className="step">
              <summary>
                <Icon name={s.ok ? 'check' : 'x'} size={12} className={s.ok ? 'up' : 'down'} />
                <b style={{ fontWeight: 500 }}>{label(s.tool)}</b>
                <span className="muted truncate">{stepBrief(s)}</span>
              </summary>
              <pre className="code">{JSON.stringify({ input: s.input, output: s.output }, null, 2)}</pre>
            </details>
          ))}
          <div className="faint" style={{ fontSize: 12 }}>
            {run.model} · {run.inputTokens.toLocaleString()} in / {run.outputTokens.toLocaleString()} out tokens · {usd(run.costUsd, 4)} inference
            {run.equity != null ? ` · equity ${usd(run.equity, 0)}` : ''}
            {run.finishedAt ? ` · ${Math.max(1, Math.round((run.finishedAt - run.startedAt) / 1000))}s` : ''}
          </div>
        </div>
      )}
    </div>
  );
}

export function RunsTimeline({ slug, agentId, title = 'Decisions', sub }: { slug: string; agentId: string; title?: string; sub?: string }) {
  const [limit, setLimit] = useState(15);
  const { data, error, reload } = useResource<{ runs: Run[] }>(`/v1/agents/${slug}/runs?limit=${limit}`, { intervalMs: 30_000 });
  const now = useNow(15_000);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Reload when this agent starts or finishes a run; debounced so a burst of events is one fetch.
  useStream((type, d) => {
    if (type !== 'run' || (d as { agentId?: string })?.agentId !== agentId) return;
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => void reload(), 500);
  });
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  const runs = data?.runs ?? null;
  return (
    <Card title={title} sub={sub ?? 'Every check-in, its notes and each tool call, newest first'} flush>
      {error && <div className="callout bad" style={{ margin: '0 16px 8px' }}>{error.message}</div>}
      {!runs ? (
        <div style={{ padding: 16 }}>
          <div className="skeleton" style={{ height: 80 }} />
        </div>
      ) : runs.length === 0 ? (
        <Empty title="No decisions yet">The first check-in starts a few seconds after the agent is created.</Empty>
      ) : (
        <>
          {runs.map((r) => (
            <RunItem key={r.id} run={r} now={now} />
          ))}
          {runs.length >= limit && limit < 50 && (
            <div style={{ padding: 12, textAlign: 'center' }}>
              <button className="btn sm" onClick={() => setLimit(50)}>
                Show more
              </button>
            </div>
          )}
        </>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------------------------------------
// Owner chat
// ---------------------------------------------------------------------------------------------
interface ChatMsg {
  id: string;
  role: 'owner' | 'agent' | string;
  content: string;
  run_id: string | null;
  ts: number;
}

export function ChatPanel({ slug, agentId, name, disabled }: { slug: string; agentId: string; name: string; disabled?: string | null }) {
  const [msgs, setMsgs] = useState<ChatMsg[] | null>(null);
  const [thinking, setThinking] = useState(false);
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const log = useRef<HTMLDivElement>(null);

  const load = async () => {
    try {
      const r = await api<{ messages: ChatMsg[]; thinking: boolean }>(`/v1/agents/${slug}/chat`);
      setMsgs(r.messages);
      setThinking(r.thinking);
      setErr(null);
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slug]);
  useEffect(() => {
    if (!thinking) return;
    const id = setInterval(() => void load(), 3000);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [thinking, slug]);
  useStream((type, d) => {
    if (type === 'run' && (d as { agentId?: string })?.agentId === agentId) void load();
  });
  useEffect(() => {
    log.current?.scrollTo({ top: log.current.scrollHeight });
  }, [msgs?.length, thinking]);

  const send = async (e?: FormEvent) => {
    e?.preventDefault();
    const m = text.trim();
    if (!m || sending) return;
    setSending(true);
    try {
      await api(`/v1/agents/${slug}/chat`, { method: 'POST', body: JSON.stringify({ message: m }) });
      setText('');
      setThinking(true);
      await load();
    } catch (e2) {
      toast(e2 instanceof ApiError ? e2.message : 'Could not send the message.');
    } finally {
      setSending(false);
    }
  };

  return (
    <Card title="Chat" sub="Only you can see this conversation" flush>
      <div className="chat">
        <div className="chat-log" ref={log}>
          {err && <div className="callout bad">{err}</div>}
          {msgs && msgs.length === 0 && (
            <Empty title={`Talk to ${name}`}>Ask why it took a trade, tell it to cut risk, or change its focus. It answers on its next turn and can act on what you say.</Empty>
          )}
          {msgs?.map((m) => (
            <div key={m.id} style={{ display: 'flex', flexDirection: 'column' }}>
              <div className={`msg ${m.role === 'owner' ? 'owner' : 'agent'}`}>{m.content}</div>
              <div className="msg-meta" style={{ alignSelf: m.role === 'owner' ? 'flex-end' : 'flex-start' }}>
                {m.role === 'owner' ? 'You' : name} · {clock(m.ts)}
              </div>
            </div>
          ))}
          {thinking && (
            <div className="msg agent" aria-live="polite">
              <span className="typing">
                <i />
                <i />
                <i />
              </span>
            </div>
          )}
        </div>
        <form className="chat-form" onSubmit={send}>
          <textarea
            className="input"
            placeholder={disabled ?? `Message ${name}`}
            value={text}
            maxLength={2000}
            disabled={!!disabled}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void send();
              }
            }}
          />
          <button className="btn primary" type="submit" disabled={!text.trim() || sending || !!disabled} aria-label="Send">
            <Icon name="send" />
          </button>
        </form>
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------------------------------------
// Hedera records for one agent
// ---------------------------------------------------------------------------------------------
export function HederaRecords({ slug }: { slug: string }) {
  const { data } = useResource<{ messages: (HcsLink & { payload: Record<string, unknown> })[] }>(`/v1/agents/${slug}/hedera`, { on: ['hcs', 'fill', 'run'], debounceMs: 2000 });
  const msgs = data?.messages ?? null;
  return (
    <Card title="On-chain record" sub="Hedera Consensus Service" flush>
      {!msgs ? (
        <div style={{ padding: 16 }}>
          <div className="skeleton" style={{ height: 60 }} />
        </div>
      ) : msgs.length === 0 ? (
        <Empty>No records yet.</Empty>
      ) : (
        <div className="scroll-y">
          {msgs.slice(0, 40).map((m) => (
            <div key={m.id} className="feed-item" style={{ gridTemplateColumns: '64px 1fr auto' }}>
              <span className="feed-time">{clock(m.createdAt)}</span>
              <span className="truncate">
                <span className="muted">{label(m.topic)}</span> · {String(m.payload?.event ?? m.refType)}
                <span className="hash" style={{ marginLeft: 6 }}>
                  {m.hash.slice(0, 10)}…
                </span>
              </span>
              <HcsBadge link={m} compact />
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}
