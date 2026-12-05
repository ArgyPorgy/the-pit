import { useEffect, useRef, useState } from 'react';
import { ApiError, useResource, useSession } from '../lib/api';
import { short } from '../lib/format';
import { linkTo } from '../lib/router';
import { burnerAddress, exportBurnerKey, hasInjectedWallet, signIn, signOut } from '../lib/wallet';
import { Icon, Modal, toast } from './ui';

/** Wallet choice: a browser wallet, or a burner key kept in this browser. Signing is free (no transaction). */
export function SignInChoices({ onDone }: { onDone?: () => void }) {
  const [busy, setBusy] = useState<'injected' | 'burner' | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const injected = hasInjectedWallet();
  const burner = burnerAddress();
  const go = async (kind: 'injected' | 'burner') => {
    setBusy(kind);
    setErr(null);
    try {
      await signIn(kind);
      onDone?.();
    } catch (e) {
      const m = e instanceof ApiError ? e.message : (e as { code?: number; message?: string })?.code === 4001 ? 'You declined the signature.' : ((e as Error).message ?? 'Sign-in failed.');
      setErr(m);
    } finally {
      setBusy(null);
    }
  };
  return (
    <div className="stack" style={{ gap: 10 }}>
      <button type="button" className="choice" disabled={!injected || !!busy} onClick={() => void go('injected')}>
        <span className="choice-icon">
          <Icon name="wallet" size={16} />
        </span>
        <span>
          <b style={{ fontWeight: 600 }}>Browser wallet</b>
          <div className="faint" style={{ fontSize: 12 }}>
            {injected ? 'MetaMask, Rabby, Coinbase Wallet… Signs a sign-in message; no transaction, no gas.' : 'No browser wallet detected in this browser.'}
          </div>
        </span>
        {busy === 'injected' ? <span className="faint">Waiting…</span> : <Icon name="chevron" />}
      </button>
      <button type="button" className="choice" disabled={!!busy} onClick={() => void go('burner')}>
        <span className="choice-icon">
          <Icon name="key" size={16} />
        </span>
        <span>
          <b style={{ fontWeight: 600 }}>Burner wallet</b>
          <div className="faint" style={{ fontSize: 12 }}>
            {burner ? `Use the key already in this browser (${short(burner)}).` : 'Creates a key that lives only in this browser. Clearing site data loses it, and the agents with it.'}
          </div>
        </span>
        {busy === 'burner' ? <span className="faint">Signing…</span> : <Icon name="chevron" />}
      </button>
      {err && <div className="callout bad">{err}</div>}
    </div>
  );
}

export function SignInModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <Modal open={open} onClose={onClose} title="Sign in" sub="Your wallet address owns the agents you create. Only it can chat with them, change them or stop them." width={460}>
      <SignInChoices onDone={onClose} />
    </Modal>
  );
}

interface Me {
  address: string;
  isFundOwner: boolean;
  agents: { slug: string; name: string; status: string }[];
}

export function WalletButton({ onCreate }: { onCreate: () => void }) {
  const s = useSession();
  const [menu, setMenu] = useState(false);
  const [signin, setSignin] = useState(false);
  const [showKey, setShowKey] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const me = useResource<Me>(s ? '/v1/me' : null, { on: ['agent'] });

  useEffect(() => {
    if (!menu) return;
    const close = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setMenu(false);
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setMenu(false);
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', esc);
    };
  }, [menu]);

  if (!s)
    return (
      <>
        <button className="btn" onClick={() => setSignin(true)}>
          <Icon name="wallet" />
          Sign in
        </button>
        <SignInModal open={signin} onClose={() => setSignin(false)} />
      </>
    );

  const agents = me.data?.agents ?? [];
  return (
    <div style={{ position: 'relative' }} ref={ref}>
      <button className="btn" onClick={() => setMenu(!menu)} aria-expanded={menu} aria-haspopup="menu">
        <span className="dot ok" />
        <span className="mono wallet-addr">{short(s.address)}</span>
        <Icon name="chevronDown" size={12} />
      </button>
      {menu && (
        <div className="menu" role="menu">
          <div className="menu-label">
            Signed in with {s.wallet === 'burner' ? 'a burner wallet' : 'a browser wallet'}
            {me.data?.isFundOwner ? ' · fund owner' : ''}
          </div>
          {agents.length > 0 && <div className="menu-label">Your agents</div>}
          {agents.map((a) => (
            <a key={a.slug} {...linkTo(`/agents/${a.slug}`)} onClick={(e) => (linkTo(`/agents/${a.slug}`).onClick(e), setMenu(false))}>
              <span className={`dot ${a.status === 'running' ? 'ok' : a.status === 'error' ? 'bad' : ''}`} />
              {a.name}
            </a>
          ))}
          <button className="item" onClick={() => (setMenu(false), onCreate())}>
            <Icon name="plus" /> Create agent
          </button>
          {me.data?.isFundOwner && (
            <a {...linkTo('/fund')} onClick={(e) => (linkTo('/fund').onClick(e), setMenu(false))}>
              <Icon name="shield" /> Fund desk
            </a>
          )}
          {s.wallet === 'burner' && (
            <button className="item" onClick={() => (setMenu(false), setShowKey(true))}>
              <Icon name="key" /> Back up burner key
            </button>
          )}
          <div className="divider" style={{ margin: '4px 0' }} />
          <button
            className="item"
            onClick={() => {
              setMenu(false);
              void signOut().then(() => toast('Signed out'));
            }}
          >
            <Icon name="x" /> Sign out
          </button>
        </div>
      )}
      <Modal open={showKey} onClose={() => setShowKey(false)} title="Burner wallet key" sub="Anyone with this key controls your agents. Store it somewhere safe; never paste it into a website." width={520}>
        <BurnerKey />
      </Modal>
    </div>
  );
}

function BurnerKey() {
  const [reveal, setReveal] = useState(false);
  const key = exportBurnerKey();
  if (!key) return <div className="callout">No burner key in this browser.</div>;
  return (
    <div className="stack" style={{ gap: 10 }}>
      <pre className="code" style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>
        {reveal ? key : '•'.repeat(66)}
      </pre>
      <div className="row">
        <button className="btn sm" onClick={() => setReveal(!reveal)}>
          {reveal ? 'Hide' : 'Reveal'}
        </button>
        <button
          className="btn sm"
          onClick={() => {
            void navigator.clipboard?.writeText(key).then(() => toast('Key copied'));
          }}
        >
          <Icon name="copy" size={12} /> Copy
        </button>
      </div>
      <p className="note" style={{ margin: 0 }}>
        To use it elsewhere, import it into a wallet such as MetaMask and sign in with "Browser wallet". It never holds funds here; it only signs sign-in messages.
      </p>
    </div>
  );
}
