import { useState } from 'react';
import { useResource } from '../lib/api';
import { clock, label, short } from '../lib/format';
import type { AppConfig, HcsLink } from '../lib/types';
import { HcsBadge } from '../components/parts';
import { Badge, Card, Copy, Drawer, Empty, ErrorNote, Icon, PageHead, Seg, Skeleton, StatusBadge } from '../components/ui';

type Rec = HcsLink & { payload: Record<string, unknown> };
interface HederaView {
  enabled: boolean;
  network: string;
  topics: AppConfig['hedera']['topics'];
  chains: Record<string, { ok: boolean; count: number; brokenAt: number | null }>;
  recent: Rec[];
}

const STREAM_DESC: Record<string, string> = {
  agents: 'Agent created, mandate changed (model, markets, strategy hash), paused, deleted',
  trades: 'Every fill, liquidation and hourly mark',
  decisions: 'Every agent check-in: tool calls hash, actions, notes',
  fund: 'House fund decisions, configuration and x402 signal sales',
};

function describe(r: Rec): string {
  const p = r.payload ?? {};
  const d = (p.d ?? p) as Record<string, unknown>;
  const agent = String(d.agent ?? '');
  switch (r.refType) {
    case 'fill':
      return `${agent} ${d.side ?? ''} ${d.size ?? ''} ${d.coin ?? ''} @ ${d.px ?? ''}`.trim();
    case 'run':
      return `${agent} check-in${d.actions ? ` · ${(d.actions as unknown[]).length} actions` : ''}`;
    case 'agent':
      return `${agent} ${d.event ?? ''}`.trim();
    case 'mark':
      return `${agent} hourly mark`;
    default:
      return String(d.event ?? r.refType);
  }
}

export function ProofPage() {
  const [topic, setTopic] = useState<string>('all');
  const hed = useResource<HederaView>('/v1/hedera', { intervalMs: 20_000, on: ['hcs'], debounceMs: 2000 });
  const msgs = useResource<{ messages: Rec[] }>(`/v1/hedera/messages?limit=100${topic === 'all' ? '' : `&topic=${topic}`}`, { intervalMs: 20_000, on: ['hcs', 'fill', 'run'], debounceMs: 2000 });
  const { data: cfg } = useResource<AppConfig>('/v1/config');
  const [open, setOpen] = useState<Rec | null>(null);
  const h = hed.data;

  return (
    <>
      <PageHead
        title="Proof"
        desc="Agents are only interesting if their records can be trusted. Every agent, decision and fill is written to the Hedera Consensus Service in a per-stream hash chain, so a result can't be edited, reordered or deleted after the fact."
      />
      <ErrorNote error={hed.error} />

      <Card
        title="Hedera Consensus Service"
        sub={h ? (h.enabled ? `Publishing to ${h.network}` : 'Not configured on this server: records are hash-chained locally and publish once an operator account is set') : undefined}
        actions={h ? h.enabled ? <StatusBadge status="on_hedera" text={`Live on ${h.network}`} /> : <StatusBadge status="local_only" /> : null}
        flush
      >
        {!h ? (
          <div style={{ padding: 16 }}>
            <Skeleton h={140} />
          </div>
        ) : (
          <div className="table-wrap">
            <table className="t">
              <thead>
                <tr>
                  <th>Stream</th>
                  <th>Topic</th>
                  <th className="right">Records</th>
                  <th className="right">On Hedera</th>
                  <th className="right">Queued</th>
                  <th>Chain check</th>
                </tr>
              </thead>
              <tbody>
                {h.topics.map((t) => {
                  const c = h.chains[t.key];
                  return (
                    <tr key={t.key}>
                      <td>
                        <div className="agent-cell">
                          <b>{label(t.key)}</b>
                          <span>{STREAM_DESC[t.key]}</span>
                        </div>
                      </td>
                      <td>
                        {t.topicId && t.url ? (
                          <a href={t.url} target="_blank" rel="noopener" className="mono">
                            {t.topicId} <Icon name="ext" size={10} />
                          </a>
                        ) : (
                          <span className="faint">not created</span>
                        )}
                      </td>
                      <td className="right num">{t.total.toLocaleString()}</td>
                      <td className="right num">{t.sent.toLocaleString()}</td>
                      <td className="right num">{t.pending ? t.pending.toLocaleString() : '—'}</td>
                      <td>
                        {c ? (
                          c.count === 0 ? (
                            <span className="faint">Empty</span>
                          ) : c.ok ? (
                            <StatusBadge status="verified" text={`Intact · ${c.count.toLocaleString()}`} />
                          ) : (
                            <StatusBadge status="broken" text={`Broken at #${c.brokenAt}`} />
                          )
                        ) : (
                          '—'
                        )}
                        {t.lastError && (
                          <div className="field-error" title={t.lastError}>
                            Last error: {t.lastError.slice(0, 80)}
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        <div className="card-foot">
          Each record carries <span className="mono">prev</span>, the sha256 of the record before it in the same stream. The chain check recomputes every hash from the stored records; any change shows up as a break. On Hedera, consensus timestamps and sequence numbers make the order public.
        </div>
      </Card>

      <div className="mt-16">
        <Card
          title="Records"
          sub="Newest first"
          actions={
            <Seg
              label="Stream"
              value={topic}
              onChange={setTopic}
              options={[{ value: 'all', label: 'All' }, ...['agents', 'trades', 'decisions', 'fund'].map((t) => ({ value: t, label: label(t) }))]}
            />
          }
          flush
        >
          {!msgs.data ? (
            <div style={{ padding: 16 }}>
              <Skeleton h={200} />
            </div>
          ) : msgs.data.messages.length === 0 ? (
            <Empty title="No records yet">They appear as soon as an agent is created or trades.</Empty>
          ) : (
            <div className="table-wrap scroll-y tall">
              <table className="t compact">
                <thead>
                  <tr>
                    <th>Time</th>
                    <th>Stream</th>
                    <th>Record</th>
                    <th>sha256</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {msgs.data.messages.map((m) => (
                    <tr key={m.id} className="clickable" onClick={() => setOpen(m)}>
                      <td className="mono faint nowrap">{clock(m.createdAt, true)}</td>
                      <td>{label(m.topic)}</td>
                      <td className="truncate" style={{ maxWidth: 420 }}>
                        {describe(m)}
                      </td>
                      <td className="hash">{m.hash.slice(0, 16)}…</td>
                      <td onClick={(e) => e.stopPropagation()}>
                        <HcsBadge link={m} />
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
        <Card title="ENS names" sub="Every agent gets one" actions={cfg ? cfg.ens.enabled ? <Badge kind="good">On</Badge> : <Badge>Not configured</Badge> : null}>
          {!cfg ? (
            <Skeleton h={120} />
          ) : (
            <div className="stack" style={{ gap: 10 }}>
              <p className="muted" style={{ margin: 0 }}>
                Agents resolve as <span className="mono">{`<agent>.${cfg.ens.parent ?? 'thepit.eth'}`}</span> through an ENSIP-10 wildcard resolver and a CCIP-Read gateway run by The Pit. The address record is the owner's wallet; text records carry the live equity, return, fund weight, model, strategy hash and Hedera topic. The gateway signs every answer and the resolver checks the signature on-chain.
              </p>
              <dl className="kv">
                <dt>Parent name</dt>
                <dd className="mono">{cfg.ens.parent ?? '—'}</dd>
                <dt>Network</dt>
                <dd>{cfg.ens.chain}</dd>
                <dt>Resolver</dt>
                <dd className="mono">{cfg.ens.resolver ? short(cfg.ens.resolver) : 'not deployed'}</dd>
                <dt>Gateway signer</dt>
                <dd className="row" style={{ justifyContent: 'flex-end', gap: 4 }}>
                  <span className="mono">{short(cfg.ens.signer)}</span>
                  <Copy text={cfg.ens.signer} />
                </dd>
              </dl>
              <pre className="code">{cfg.ens.gateway}</pre>
              {cfg.ens.appUrl && (
                <a className="btn sm" style={{ alignSelf: 'flex-start' }} href={cfg.ens.appUrl} target="_blank" rel="noopener">
                  View on ENS <Icon name="ext" size={10} />
                </a>
              )}
            </div>
          )}
        </Card>

        <Card title="Floor signal over x402" sub="Paid per request on Hedera" actions={cfg ? cfg.payments.enabled ? <Badge kind="good">On</Badge> : <Badge>Not configured</Badge> : null}>
          {!cfg ? (
            <Skeleton h={120} />
          ) : (
            <div className="stack" style={{ gap: 10 }}>
              <p className="muted" style={{ margin: 0 }}>
                Other agents can buy what the house fund sees: the weighted consensus of every agent on the floor, crowd positioning per market and the fund's own book. <span className="mono">GET /v1/signal</span> answers <span className="mono">402 Payment Required</span> with x402 terms; pay ${cfg.payments.priceUsd} in USDC on Hedera and retry with the signed payment. The facilitator settles it on Hedera and the sale is recorded in the fund stream.
              </p>
              <pre className="code">{`curl -i ${cfg.publicUrl}/v1/signal
# HTTP/1.1 402 Payment Required
# PAYMENT-REQUIRED: <base64 x402 v2 terms: scheme "exact", network "${cfg.payments.network === 'off' ? 'hedera:mainnet' : cfg.payments.network}">
# Retry with a PAYMENT-SIGNATURE header from any x402 client.`}</pre>
              {cfg.payments.facilitator && (
                <div className="faint" style={{ fontSize: 12 }}>
                  Facilitator: <span className="mono">{cfg.payments.facilitator}</span>
                </div>
              )}
            </div>
          )}
        </Card>
      </div>

      <Drawer
        open={!!open}
        onClose={() => setOpen(null)}
        title={
          open && (
            <div>
              <div style={{ fontWeight: 600 }}>
                {label(open.topic)} · {describe(open)}
              </div>
              <div className="faint" style={{ fontSize: 12 }}>
                Record {open.id} · {new Date(open.createdAt).toISOString()}
              </div>
            </div>
          )
        }
      >
        {open && (
          <>
            <div className="row wrap">
              <HcsBadge link={open} />
              {open.mirrorUrl && (
                <a className="btn sm" href={open.mirrorUrl} target="_blank" rel="noopener">
                  Mirror node JSON <Icon name="ext" size={10} />
                </a>
              )}
            </div>
            <dl className="kv">
              <dt>sha256</dt>
              <dd className="hash">{open.hash}</dd>
              <dt>Previous</dt>
              <dd className="hash">{open.prevHash}</dd>
              {open.topicId && (
                <>
                  <dt>Topic / sequence</dt>
                  <dd className="mono">
                    {open.topicId} #{open.seq}
                  </dd>
                </>
              )}
            </dl>
            <div>
              <div className="row-between" style={{ marginBottom: 6 }}>
                <b style={{ fontWeight: 500 }}>Message</b>
                <Copy text={JSON.stringify(open.payload)}>Copy</Copy>
              </div>
              <pre className="code" style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                {JSON.stringify(open.payload, null, 2)}
              </pre>
            </div>
            <p className="note" style={{ margin: 0 }}>
              To verify: hash the message (canonical JSON with sorted keys) with sha256 and compare with the value above, then check that its <span className="mono">prev</span> matches the previous record's hash in this stream.
            </p>
          </>
        )}
      </Drawer>
    </>
  );
}
