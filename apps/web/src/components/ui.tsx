import { useEffect, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { label } from '../lib/format';

// ---------------------------------------------------------------------------------------------
// Icons (16px, 1.5 stroke, currentColor)
// ---------------------------------------------------------------------------------------------
const paths: Record<string, ReactNode> = {
  check: <path d="M3.5 8.5l3 3 6-7" />,
  x: <path d="M4 4l8 8M12 4l-8 8" />,
  alert: (
    <>
      <path d="M8 2.5l6 11H2l6-11z" />
      <path d="M8 7v3M8 12v.01" />
    </>
  ),
  up: <path d="M8 13V3M4 7l4-4 4 4" />,
  down: <path d="M8 3v10M4 9l4 4 4-4" />,
  clock: (
    <>
      <circle cx="8" cy="8" r="5.5" />
      <path d="M8 5v3l2 1.5" />
    </>
  ),
  shield: <path d="M8 2l5 2v4c0 3-2.2 5.2-5 6-2.8-.8-5-3-5-6V4l5-2z" />,
  ext: <path d="M6 3H3v10h10v-3M9 3h4v4M13 3L7 9" />,
  pause: <path d="M5.5 3.5v9M10.5 3.5v9" />,
  key: (
    <>
      <circle cx="5.5" cy="10.5" r="2.5" />
      <path d="M7.5 8.5L13 3M11 5l1.5 1.5" />
    </>
  ),
  copy: (
    <>
      <rect x="5" y="5" width="8" height="8" rx="1.5" />
      <path d="M3 10.5V3.5A.5.5 0 0 1 3.5 3H10" />
    </>
  ),
  dot: <circle cx="8" cy="8" r="2.5" fill="currentColor" />,
  plus: <path d="M8 3v10M3 8h10" />,
  play: <path d="M5 3.5l7 4.5-7 4.5v-9z" />,
  trash: <path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5" />,
  edit: <path d="M10.5 3l2.5 2.5L6 12.5H3.5V10L10.5 3z" />,
  send: <path d="M2.5 8L13.5 3l-3 10.5-2.5-4.5-5.5-1z" />,
  wallet: (
    <>
      <rect x="2" y="4" width="12" height="9" rx="1.5" />
      <path d="M10.5 8.5h1.5M2 6.5h9.5a1 1 0 0 0 1-1V4" />
    </>
  ),
  chevron: <path d="M6 4l4 4-4 4" />,
  chevronDown: <path d="M4 6l4 4 4-4" />,
  link: <path d="M7 9l2-2M6 5.5l1-1a2.5 2.5 0 0 1 3.5 3.5l-1 1M10 10.5l-1 1A2.5 2.5 0 0 1 5.5 8l1-1" />,
  minus: <path d="M4 8h8" />,
};
export function Icon({ name, size = 14, className }: { name: keyof typeof paths | string; size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden>
      {paths[name]}
    </svg>
  );
}

// ---------------------------------------------------------------------------------------------
// Layout primitives
// ---------------------------------------------------------------------------------------------
export function Card({ title, sub, actions, children, foot, flush, className }: { title?: ReactNode; sub?: ReactNode; actions?: ReactNode; children?: ReactNode; foot?: ReactNode; flush?: boolean; className?: string }) {
  return (
    <section className={`card ${className ?? ''}`}>
      {(title || actions) && (
        <div className="card-head">
          <div className="card-title">
            {title}
            {sub && <span className="card-sub">{sub}</span>}
          </div>
          {actions && <div className="row">{actions}</div>}
        </div>
      )}
      <div className={`card-body ${flush ? 'flush' : ''}`}>{children}</div>
      {foot && <div className="card-foot">{foot}</div>}
    </section>
  );
}

export function Stat({ label: l, value, sub, tone, icon }: { label: ReactNode; value: ReactNode; sub?: ReactNode; tone?: string; icon?: ReactNode }) {
  return (
    <div className="card stat">
      <div className="stat-label">
        {icon}
        {l}
      </div>
      <div className={`stat-value ${tone ?? ''}`}>{value}</div>
      {sub && <div className="stat-sub">{sub}</div>}
    </div>
  );
}

export function PageHead({ title, desc, right }: { title: string; desc?: ReactNode; right?: ReactNode }) {
  return (
    <div className="page-head">
      <div>
        <h1>{title}</h1>
        {desc && <p>{desc}</p>}
      </div>
      {right && <div className="row">{right}</div>}
    </div>
  );
}

export function Empty({ title, children }: { title?: string; children?: ReactNode }) {
  return (
    <div className="empty">
      {title && <b>{title}</b>}
      {children}
    </div>
  );
}

export function Skeleton({ h = 120 }: { h?: number }) {
  return <div className="skeleton" style={{ height: h }} />;
}

export function Seg<T extends string>({ value, options, onChange, label: aria }: { value: T; options: { value: T; label: string }[]; onChange: (v: T) => void; label: string }) {
  return (
    <div className="seg" role="group" aria-label={aria}>
      {options.map((o) => (
        <button key={o.value} type="button" aria-pressed={o.value === value} onClick={() => onChange(o.value)}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// State badges: always icon + label, never color alone.
// ---------------------------------------------------------------------------------------------
const STATUS: Record<string, { cls: string; icon: string }> = {
  running: { cls: 'good', icon: 'dot' },
  paused: { cls: '', icon: 'pause' },
  error: { cls: 'bad', icon: 'alert' },
  deleted: { cls: '', icon: 'minus' },
  thinking: { cls: 'info', icon: 'dot' },
  open: { cls: 'info', icon: 'dot' },
  filled: { cls: 'good', icon: 'check' },
  cancelled: { cls: '', icon: 'minus' },
  rejected: { cls: 'warn', icon: 'x' },
  ok: { cls: 'good', icon: 'check' },
  on_hedera: { cls: 'good', icon: 'check' },
  publishing: { cls: 'warn', icon: 'clock' },
  local_only: { cls: '', icon: 'shield' },
  live: { cls: 'warn', icon: 'alert' },
  paper: { cls: 'info', icon: 'shield' },
  verified: { cls: 'good', icon: 'shield' },
  broken: { cls: 'bad', icon: 'x' },
};
export function StatusBadge({ status, text }: { status: string; text?: string }) {
  const s = STATUS[status] ?? { cls: '', icon: 'dot' };
  return (
    <span className={`badge ${s.cls}`}>
      <Icon name={s.icon} size={11} />
      {text ?? label(status)}
    </span>
  );
}

export function Badge({ children, kind, title }: { children: ReactNode; kind?: 'good' | 'bad' | 'warn' | 'info' | 'outline'; title?: string }) {
  return (
    <span className={`badge ${kind ?? ''}`} title={title}>
      {children}
    </span>
  );
}

/** Signed number with an arrow, so direction never relies on color. */
export function Delta({ value, children }: { value: number | null | undefined; children: ReactNode }) {
  if (value == null || !Number.isFinite(value) || value === 0) return <span className="num">{children}</span>;
  return (
    <span className={`num ${value > 0 ? 'up' : 'down'}`} style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
      <Icon name={value > 0 ? 'up' : 'down'} size={11} />
      {children}
    </span>
  );
}

export function Copy({ text, children }: { text: string; children?: ReactNode }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="btn ghost sm"
      onClick={() => {
        void navigator.clipboard?.writeText(text).then(() => {
          setDone(true);
          setTimeout(() => setDone(false), 1200);
        });
      }}
      title="Copy"
    >
      <Icon name={done ? 'check' : 'copy'} size={12} />
      {children}
    </button>
  );
}

export function Modal({ open, onClose, title, sub, children, foot, width = 640 }: { open: boolean; onClose: () => void; title: ReactNode; sub?: ReactNode; children: ReactNode; foot?: ReactNode; width?: number }) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      window.removeEventListener('keydown', onKey);
      document.body.style.overflow = prev;
    };
  }, [open, onClose]);
  if (!open) return null;
  // Portalled to <body>: a dialog opened from the sticky, blurred top bar would otherwise be
  // clipped to the bar, because backdrop-filter makes it the containing block of fixed children.
  return createPortal(
    <div className="modal-scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal" role="dialog" aria-modal="true" style={{ maxWidth: width }}>
        <div className="modal-head">
          <div style={{ flex: 1, minWidth: 0 }}>
            <div className="modal-title">{title}</div>
            {sub && <div className="modal-sub">{sub}</div>}
          </div>
          <button className="btn ghost sm" onClick={onClose} aria-label="Close">
            <Icon name="x" />
          </button>
        </div>
        <div className="modal-body">{children}</div>
        {foot && <div className="modal-foot">{foot}</div>}
      </div>
    </div>,
    document.body,
  );
}

export function Field({ label: l, hint, error, children, htmlFor }: { label: ReactNode; hint?: ReactNode; error?: string | null; children: ReactNode; htmlFor?: string }) {
  return (
    <div className="field">
      <label className="field-label" htmlFor={htmlFor}>
        {l}
      </label>
      {children}
      {error ? <div className="field-error">{error}</div> : hint ? <div className="field-hint">{hint}</div> : null}
    </div>
  );
}

export function Drawer({ open, onClose, title, children }: { open: boolean; onClose: () => void; title: ReactNode; children: ReactNode }) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);
  if (!open) return null;
  return createPortal(
    <>
      <div className="drawer-scrim" onClick={onClose} />
      <aside className="drawer" role="dialog" aria-modal="true">
        <div className="drawer-head">
          <div style={{ flex: 1, minWidth: 0 }}>{title}</div>
          <button className="btn ghost sm" onClick={onClose} aria-label="Close">
            <Icon name="x" />
          </button>
        </div>
        <div className="drawer-body">{children}</div>
      </aside>
    </>,
    document.body,
  );
}

let toastSet: ((m: string | null) => void) | null = null;
export function toast(msg: string) {
  toastSet?.(msg);
}
export function ToastHost() {
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => {
    toastSet = setMsg;
    return () => {
      toastSet = null;
    };
  }, []);
  useEffect(() => {
    if (!msg) return;
    const id = setTimeout(() => setMsg(null), 3200);
    return () => clearTimeout(id);
  }, [msg]);
  return msg ? (
    <div className="toast" role="status">
      {msg}
    </div>
  ) : null;
}

export function ErrorNote({ error }: { error: Error | null }) {
  if (!error) return null;
  return <div className="callout bad">Could not load: {error.message}</div>;
}
