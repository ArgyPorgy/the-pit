// Pit Boss's governed treasury (Bloxchain on Base Sepolia): where deposits sit, the on-chain policy
// that limits the agent, and the transactions that prove it: one allowed, the rest refused.
import { useResource } from '../lib/api';
import { num, short } from '../lib/format';
import { Badge, Card, Copy, Icon } from './ui';

interface Treasury {
  network: string;
  explorer: string;
  account: { address: string; url: string; mintTx: string | null };
  roles: { owner: string; broadcaster: string; recovery: string; agent: string; agentRole: string };
  desk: { address: string; url: string };
  tokens: Record<'pusd' | 'prisk', { symbol: string; address: string; url: string; whitelisted: boolean }>;
  policy: { text: string; tx: string | null }[];
  proofs: { key: string; label: string; url: string; outcome: 'completed' | 'refused'; reason: string | null; why: string | null; amount: string | null }[];
  balances: { treasuryPusd: number; treasuryPrisk: number; deskPusd: number; at: number } | null;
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

export function TreasuryCard({ fundName }: { fundName: string }) {
  const { data } = useResource<{ treasury: Treasury | null }>('/v1/treasury', { intervalMs: 120_000 });
  const t = data?.treasury;
  if (!t) return null;
  const b = t.balances;
  return (
    <Card title="Governed treasury" sub={`Deposits for ${fundName}, held in a Bloxchain account on Base Sepolia`}>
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
            <span className="faint">Treasury pUSD</span>
            <b className="num">{b ? num(b.treasuryPusd, 0) : '—'}</b>
          </div>
          <div>
            <span className="faint">Treasury pRISK</span>
            <b className="num">{b ? num(b.treasuryPrisk, 0) : '—'}</b>
          </div>
          <div>
            <span className="faint">Moved to the desk</span>
            <b className="num">{b ? num(b.deskPusd, 0) : '—'}</b>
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

        <p className="note" style={{ margin: 0 }}>
          Agent key <span className="mono">{short(t.roles.agent)}</span> holds the {t.roles.agentRole} role; owner <span className="mono">{short(t.roles.owner)}</span> keeps config and recovery. These are testnet tokens: the treasury shows the guardrails {fundName} works under. Its trading on Hyperliquid uses real money only, once its operator connects an account.
        </p>
      </div>
    </Card>
  );
}
