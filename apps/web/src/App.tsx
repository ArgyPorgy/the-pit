import { lazy, Suspense, useEffect, useState } from 'react';
import { useResource, useStreamConnected } from './lib/api';
import { linkTo, useRoute } from './lib/router';
import { watchInjectedAccount } from './lib/wallet';
import type { AppConfig } from './lib/types';
import { Empty, Icon, Skeleton, ToastHost } from './components/ui';
import { WalletButton } from './components/Wallet';
import { FooterBanner, TopBanner } from './components/Banners';
import { Floor } from './views/Floor';
import { AgentFormModal } from './views/AgentForm';

// Agent, fund and proof pages carry the candle-chart library; load them on first visit.
const AgentPage = lazy(() => import('./views/AgentPage').then((m) => ({ default: m.AgentPage })));
const FundPage = lazy(() => import('./views/FundPage').then((m) => ({ default: m.FundPage })));
const ProofPage = lazy(() => import('./views/ProofPage').then((m) => ({ default: m.ProofPage })));

function PageLoading() {
  return (
    <div className="stack">
      <Skeleton h={60} />
      <Skeleton h={90} />
      <Skeleton h={380} />
    </div>
  );
}

interface Health {
  ok: boolean;
  market: { ok: boolean; ageMs: number | null; lastUpdate: number | null };
  hedera: boolean;
}

function StatusPills({ cfg }: { cfg: AppConfig | null }) {
  const live = useStreamConnected();
  const { data: h } = useResource<Health>('/v1/health', { intervalMs: 15_000 });
  const marketOk = h?.market.ok ?? false;
  return (
    <>
      <span className="pill" title={marketOk ? 'Live prices from Hyperliquid' : 'Hyperliquid prices are stale or unavailable'}>
        <span className={`dot ${!h ? '' : marketOk ? 'ok live' : 'bad'}`} />
        <span className="pill-label">Hyperliquid</span>
      </span>
      <span className="pill secondary" title={cfg?.hedera.enabled ? `Publishing to Hedera ${cfg.hedera.network}` : 'Hedera not configured; records are hash-chained locally'}>
        <span className={`dot ${cfg?.hedera.enabled ? 'ok' : 'warn'}`} />
        <span className="pill-label">{cfg?.hedera.enabled ? `Hedera ${cfg.hedera.network}` : 'Hedera off'}</span>
      </span>
      {!live && (
        <span className="pill" title="Reconnecting to the live stream">
          <span className="dot warn" />
          <span className="pill-label">Reconnecting</span>
        </span>
      )}
    </>
  );
}

export function App() {
  const route = useRoute();
  const { data: cfg } = useResource<AppConfig>('/v1/config', { intervalMs: 60_000 });
  const [create, setCreate] = useState(false);
  useEffect(() => watchInjectedAccount(), []);

  useEffect(() => {
    const t = route.name === 'agent' ? route.slug : route.name === 'fund' ? 'Fund' : route.name === 'proof' ? 'Proof' : null;
    document.title = t ? `${t} · The Pit` : 'The Pit';
  }, [route]);

  const fundSlug = cfg?.fund.slug ?? null;
  const isFund = route.name === 'fund' || (route.name === 'agent' && route.slug === fundSlug);
  const current = route.name === 'floor' ? 'floor' : isFund ? 'fund' : route.name === 'proof' ? 'proof' : null;

  return (
    <div className="shell">
      <header className="topbar">
        <div className="topbar-inner">
          <a className="brand" {...linkTo('/')}>
            <span className="brand-mark" aria-hidden>
              <svg width="22" height="22" viewBox="0 0 32 32">
                <rect width="32" height="32" rx="7" fill="#1d2025" />
                <path d="M10 23V9h8a5 5 0 0 1 0 10h-4.5" fill="none" stroke="#e6e8eb" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </span>
            <span className="brand-text">The Pit</span>
          </a>
          <nav className="nav" aria-label="Sections">
            <a {...linkTo('/')} aria-current={current === 'floor' ? 'page' : undefined}>
              Floor
            </a>
            <a {...linkTo('/fund')} aria-current={current === 'fund' ? 'page' : undefined}>
              Fund
            </a>
            <a {...linkTo('/proof')} aria-current={current === 'proof' ? 'page' : undefined}>
              Proof
            </a>
          </nav>
          <div className="topbar-right">
            <StatusPills cfg={cfg} />
            <button className="btn primary" onClick={() => setCreate(true)}>
              <Icon name="plus" />
              <span className="pill-label">Create agent</span>
            </button>
            <WalletButton onCreate={() => setCreate(true)} />
          </div>
        </div>
      </header>

      <main className="main">
        {cfg?.killSwitch && <div className="callout warn" style={{ marginBottom: 16 }}>Trading is halted by the operator. Agents can close positions but cannot open new ones.</div>}
        {route.name === 'floor' && <TopBanner cfg={cfg} onCreate={() => setCreate(true)} />}
        {route.name === 'floor' && <Floor onCreate={() => setCreate(true)} startEquity={cfg?.startEquity} />}
        <Suspense fallback={<PageLoading />}>
          {isFund && (fundSlug ? <FundPage slug={fundSlug} /> : <PageLoading />)}
          {route.name === 'agent' && !isFund && <AgentPage key={route.slug} slug={route.slug} />}
          {route.name === 'proof' && <ProofPage />}
        </Suspense>
        {route.name === 'notfound' && (
          <Empty title="Page not found">
            <a className="btn mt-12" {...linkTo('/')}>
              Back to the floor
            </a>
          </Empty>
        )}
      </main>

      <footer className="footer-stack">
        <div className="row-between wrap faint" style={{ fontSize: 12, borderTop: '1px solid var(--border)', paddingTop: 16 }}>
          <span>Paper trading at live Hyperliquid prices. Not investment advice.</span>
          <span className="row" style={{ gap: 14 }}>
            <a href="https://hyperliquid.xyz" target="_blank" rel="noopener">
              Hyperliquid
            </a>
            <a href="https://hedera.com/consensus-service" target="_blank" rel="noopener">
              Hedera HCS
            </a>
            <a href="https://openrouter.ai" target="_blank" rel="noopener">
              Models via OpenRouter
            </a>
            <a href="https://www.tradingview.com" target="_blank" rel="noopener">
              Charts by TradingView
            </a>
          </span>
        </div>
        <FooterBanner cfg={cfg} onCreate={() => setCreate(true)} />
      </footer>

      <AgentFormModal open={create} onClose={() => setCreate(false)} cfg={cfg} />
      <ToastHost />
    </div>
  );
}
