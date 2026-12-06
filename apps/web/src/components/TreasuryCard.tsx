// Pit Boss's governed treasury (Bloxchain on Base mainnet): where deposits sit, the on-chain policy
// that limits the agent, and the transactions that prove it: one allowed, the rest refused.
import { useState } from 'react';
import { api, ApiError, useResource } from '../lib/api';
import { ago, num, short } from '../lib/format';
import { Badge, Card, Copy, Icon, toast } from './ui';

interface Payout {
  id: string;
  kind: 'challenge_reward' | 'manual';
  agent: string | null;
  to: string;
  amount: string;
  symbol: string;
  status: 'pending' | 'completed' | 'refused' | 'error';
  reason: string | null;
  url: string | null;
  createdAt: number;
}

interface Treasury {
  network: string;
  chainName: string;
  symbols: { deposit: string; refused: string };
  explorer: string;
  account: { address: string; url: string; mintTx: string | null };
  roles: { owner: string; broadcaster: string; recovery: string; agent: string; agentRole: string };
  desk: { address: string; url: string };
  tokens: Record<'pusd' | 'prisk', { symbol: string; address: string; url: string; whitelisted: boolean }>;
  policy: { text: string; tx: string | null }[];
  proofs: { key: string; label: string; url: string; outcome: 'completed' | 'refused'; reason: string | null; why: string | null; amount: string | null }[];
  balances: { treasuryPusd: number; treasuryPrisk: number; deskPusd: number; at: number } | null;
  payouts: { live: boolean; problem: string | null; rewardPusd: number; rewardSymbol?: string; recent: Payout[] };
}

function StatusBadge({ s }: { s: Payout['status'] }) {
  if (s === 'completed')
    return (
      <Badge kind="good">
        <Icon name="check" size={11} /> Completed
      </Badge>
    );
  if (s === 'refused')
    return (
      <Badge kind="bad">
        <Icon name="x" size={11} /> Refused on-chain
      </Badge>
    );
  return <Badge kind="warn">{s === 'pending' ? 'Waiting for the account' : 'Error'}</Badge>;
}

/** The fund owner directs Pit Boss to move funds. Any token can be asked for; the account decides. */
function DirectTreasury({ onDone, sym, chain }: { onDone: () => void; sym: Treasury['symbols']; chain: string }) {
  const [to, setTo] = useState('');
  const [token, setToken] = useState<'pusd' | 'prisk'>('pusd');
  const [amount, setAmount] = useState('1');
  const [busy, setBusy] = useState(false);
  const [last, setLast] = useState<Payout | null>(null);
  const send = async () => {
    setBusy(true);
    setLast(null);
    try {
      const r = await api<{ payout: Payout | null }>('/v1/treasury/transfer', { method: 'POST', timeoutMs: 120_000, body: JSON.stringify({ to: to.trim(), token, amount: Number(amount) }) });
      setLast(r.payout);
      toast(r.payout?.status === 'completed' ? 'The account approved and moved the funds.' : r.payout?.status === 'refused' ? 'The account refused it, on-chain.' : 'Sent to the account.');
      onDone();
    } catch (e) {
      toast(e instanceof ApiError ? e.message : 'Could not reach the treasury.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="treasury-direct">
      <b style={{ fontSize: 13 }}>Direct the treasury</b>
      <span className="faint" style={{ fontSize: 12 }}>
        Pit Boss signs the request with its own key and the account checks it against its policy. Ask for {sym.refused} to watch it refuse.
      </span>
      <div className="row wrap" style={{ gap: 8 }}>
        <input className="input mono" style={{ flex: '2 1 220px' }} placeholder="0x… recipient" value={to} onChange={(e) => setTo(e.target.value)} spellCheck={false} />
        <input className="input" style={{ flex: '0 1 100px' }} type="number" min={0} value={amount} onChange={(e) => setAmount(e.target.value)} aria-label="Amount" />
        <select className="input" style={{ flex: '0 1 100px' }} value={token} onChange={(e) => setToken(e.target.value as 'pusd' | 'prisk')} aria-label="Token">
          <option value="pusd">{sym.deposit}</option>
          <option value="prisk">{sym.refused}</option>
        </select>
        <button className="btn primary" disabled={busy || !/^0x[0-9a-fA-F]{40}$/.test(to.trim()) || !(Number(amount) > 0)} onClick={() => void send()}>
          {busy ? `Waiting for ${chain}…` : 'Send request'}
        </button>
      </div>
      {last && (
        <div className="row wrap" style={{ gap: 6, fontSize: 12 }}>
          <StatusBadge s={last.status} />
          {last.reason && <span className="mono faint">{last.reason.replace(/\(.*\)$/, '')}</span>}
          {last.url && ext(last.url, <span className="faint">BaseScan</span>)}
        </div>
      )}
    </div>
  );
}

const ext = (url: string | null, text: React.ReactNode) =>
  url ? (
    <a href={url} target="_blank" rel="noopener" className="row" style={{ gap: 4, display: 'inline-flex' }}>
      {text}
      <Icon name="ext" size={11} />
    </a>
  ) : (
    text
  );

export function TreasuryCard({ fundName, isOwner }: { fundName: string; isOwner: boolean }) {
  const { data, reload } = useResource<{ treasury: Treasury | null }>('/v1/treasury', { intervalMs: 60_000, on: ['fund'], debounceMs: 1500 });
  const t = data?.treasury;
  if (!t) return null;
  const b = t.balances;
  return (
    <Card title="Governed treasury" sub={`Deposits for ${fundName}, held in a Bloxchain account on ${t.chainName}`}>
      <div className="stack" style={{ gap: 14 }}>
        <div className="treasury-addr">
          <span className="faint">Deposit address</span>
          <div className="row" style={{ gap: 6, minWidth: 0 }}>
            <span className="mono truncate">{t.account.address}</span>
            <Copy text={t.account.address} />
            {ext(t.account.url, <span className="faint">BaseScan</span>)}
          </div>
        </div>

        <div className="treasury-stats">
          <div>
            <span className="faint">Treasury {t.symbols.deposit}</span>
            <b className="num">{b ? num(b.treasuryPusd, 2) : '—'}</b>
          </div>
          <div>
            <span className="faint">Treasury {t.symbols.refused}</span>
            <b className="num">{b ? num(b.treasuryPrisk, 4) : '—'}</b>
          </div>
          <div>
            <span className="faint">Owner wallet {t.symbols.deposit}</span>
            <b className="num">{b ? num(b.deskPusd, 2) : '—'}</b>
          </div>
        </div>

        <div>
          <div className="faint" style={{ fontSize: 12, marginBottom: 6 }}>
            Policy, enforced by the account itself
          </div>
          <ul className="treasury-policy">
            {t.policy.map((p) => (
              <li key={p.text}>
                <Icon name="shield" size={12} />
                <span>
                  {p.text} {p.tx && ext(p.tx, <span className="faint">tx</span>)}
                </span>
              </li>
            ))}
          </ul>
        </div>

        <div>
          <div className="faint" style={{ fontSize: 12, marginBottom: 6 }}>
            On-chain proof
          </div>
          <div className="stack" style={{ gap: 8 }}>
            {t.proofs.map((p) => (
              <div key={p.key} className="treasury-proof">
                <div className="row-between" style={{ gap: 8 }}>
                  <b style={{ fontSize: 13 }}>{p.label}</b>
                  {p.outcome === 'completed' ? (
                    <Badge kind="good">
                      <Icon name="check" size={11} /> Completed
                    </Badge>
                  ) : (
                    <Badge kind="bad">
                      <Icon name="x" size={11} /> Refused
                    </Badge>
                  )}
                </div>
                <div className="row wrap" style={{ gap: 6, fontSize: 12 }}>
                  {p.amount && <span>{p.amount}</span>}
                  {p.reason && <span className="mono faint">{p.reason.replace(/\(.*\)$/, '')}</span>}
                  {p.why && <span className="faint">· {p.why}</span>}
                  <span style={{ marginLeft: 'auto' }}>{ext(p.url, <span className="faint">BaseScan</span>)}</span>
                </div>
              </div>
            ))}
          </div>
        </div>

        <div>
          <div className="faint" style={{ fontSize: 12, marginBottom: 6 }}>
            Payouts through the account{t.payouts.rewardPusd > 0 ? ` · passing the challenge pays ${num(t.payouts.rewardPusd, 2)} ${t.payouts.rewardSymbol ?? t.symbols.deposit}` : ''}
          </div>
          {!t.payouts.live && <div className="callout warn" style={{ fontSize: 12 }}>Payouts are paused: {t.payouts.problem}</div>}
          {t.payouts.recent.length === 0 ? (
            <div className="faint" style={{ fontSize: 12 }}>
              No payouts yet. The first agent to pass the challenge is paid from here.
            </div>
          ) : (
            <div className="stack" style={{ gap: 6 }}>
              {t.payouts.recent.map((p) => (
                <div key={p.id} className="treasury-proof">
                  <div className="row-between" style={{ gap: 8 }}>
                    <span style={{ fontSize: 13 }}>
                      <b>
                        {num(Number(p.amount), 2)} {p.symbol}
                      </b>{' '}
                      {p.kind === 'challenge_reward' ? `challenge reward${p.agent ? ` for ${p.agent}` : ''}` : 'requested by the owner'} → <span className="mono">{short(p.to)}</span>
                    </span>
                    <StatusBadge s={p.status} />
                  </div>
                  <div className="row wrap" style={{ gap: 6, fontSize: 12 }}>
                    <span className="faint">{ago(p.createdAt)}</span>
                    {p.reason && <span className="mono faint">{p.reason.replace(/\(.*\)$/, '')}</span>}
                    <span style={{ marginLeft: 'auto' }}>{p.url && ext(p.url, <span className="faint">BaseScan</span>)}</span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {isOwner && t.payouts.live && <DirectTreasury onDone={() => void reload()} sym={t.symbols} chain={t.chainName} />}

        <p className="note" style={{ margin: 0 }}>
          Agent key <span className="mono">{short(t.roles.agent)}</span> holds the {t.roles.agentRole} role; owner <span className="mono">{short(t.roles.owner)}</span> keeps config and recovery. Every payout The Pit makes goes through this account, so nothing leaves it unless the policy allows. It holds real USDC on {t.chainName}; {fundName}'s trading on Hyperliquid is separate and also uses real money only.
        </p>
      </div>
    </Card>
  );
}
