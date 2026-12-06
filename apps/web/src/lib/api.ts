import type { PaymentRequired } from './hederaPay';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** HTTP 402 from an x402 resource: `required` holds what to pay. */
export class PaymentRequiredError extends ApiError {
  constructor(readonly required: PaymentRequired) {
    super(402, 'payment_required', required.error ?? 'Payment required.');
  }
}

const SESSION_KEY = 'pit.session';

export interface Session {
  token: string;
  address: string;
  expiresAt: number;
  wallet: 'injected' | 'burner';
}

function readSession(): Session | null {
  try {
    const s = JSON.parse(localStorage.getItem(SESSION_KEY) ?? 'null') as Session | null;
    return s && s.expiresAt > Date.now() ? s : null;
  } catch {
    return null;
  }
}
let current: Session | null = readSession();
const sessionListeners = new Set<() => void>();

export const session = {
  get(): Session | null {
    return current;
  },
  set(s: Session | null) {
    current = s;
    if (s) localStorage.setItem(SESSION_KEY, JSON.stringify(s));
    else localStorage.removeItem(SESSION_KEY);
    sessionListeners.forEach((l) => l());
  },
};

export function useSession() {
  return useSyncExternalStore(
    (cb) => {
      sessionListeners.add(cb);
      return () => sessionListeners.delete(cb);
    },
    () => current,
  );
}

export async function api<T>(path: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<T> {
  const headers: Record<string, string> = { ...(init.body ? { 'content-type': 'application/json' } : {}), ...(init.headers as Record<string, string>) };
  if (current) headers.authorization = `Bearer ${current.token}`;
  const res = await fetch(path, { ...init, headers, signal: init.signal ?? AbortSignal.timeout(init.timeoutMs ?? 15_000) });
  const text = await res.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (res.status === 401 && current && body?.error?.code === 'sign_in_required') session.set(null);
  if (res.status === 402 && Array.isArray(body?.accepts)) throw new PaymentRequiredError(body as PaymentRequired);
  if (!res.ok) throw new ApiError(res.status, body?.error?.code ?? 'http_error', body?.error?.message ?? `HTTP ${res.status}`);
  return body as T;
}

// ---------------------------------------------------------------------------------------------
// Live stream: one EventSource for the whole app; views subscribe to the event types they care about.
// ---------------------------------------------------------------------------------------------
type Listener = (type: string, data: unknown) => void;
const listeners = new Set<Listener>();
let es: EventSource | null = null;
let connected = false;
const connListeners = new Set<() => void>();
const TYPES = ['tick', 'fill', 'order', 'run', 'agent', 'hcs', 'fund'];

function ensureStream() {
  if (es) return;
  es = new EventSource('/v1/stream');
  es.onopen = () => {
    connected = true;
    connListeners.forEach((l) => l());
  };
  es.onerror = () => {
    connected = false;
    connListeners.forEach((l) => l());
  };
  for (const t of TYPES) {
    es.addEventListener(t, (e) => {
      let data: unknown = null;
      try {
        data = JSON.parse((e as MessageEvent).data);
      } catch {
        /* ignore */
      }
      listeners.forEach((l) => l(t, data));
    });
  }
}

export function useStreamConnected() {
  ensureStream();
  return useSyncExternalStore(
    (cb) => {
      connListeners.add(cb);
      return () => connListeners.delete(cb);
    },
    () => connected,
  );
}

export function useStream(handler: Listener) {
  const ref = useRef(handler);
  ref.current = handler;
  useEffect(() => {
    ensureStream();
    const l: Listener = (t, d) => ref.current(t, d);
    listeners.add(l);
    return () => {
      listeners.delete(l);
    };
  }, []);
}

/**
 * Fetch a resource, refetch on an interval and whenever one of `on` stream events arrives
 * (debounced). Keeps the last good data while refreshing, so the page never flashes empty.
 */
export function useResource<T>(path: string | null, opts: { intervalMs?: number; on?: string[]; debounceMs?: number } = {}) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<ApiError | Error | null>(null);
  const [loading, setLoading] = useState(true);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inflight = useRef(false);
  const pathRef = useRef(path);
  pathRef.current = path;

  const load = useCallback(async () => {
    const p = pathRef.current;
    if (!p || inflight.current) return;
    inflight.current = true;
    try {
      const d = await api<T>(p);
      if (pathRef.current === p) {
        setData(d);
        setError(null);
      }
    } catch (err) {
      if (pathRef.current === p) setError(err as Error);
    } finally {
      inflight.current = false;
      setLoading(false);
    }
  }, []);

  const authKey = useSession()?.token ?? '';
  useEffect(() => {
    setData(null);
    setLoading(true);
    void load();
    if (!opts.intervalMs) return;
    const id = setInterval(() => {
      if (document.visibilityState === 'visible') void load();
    }, opts.intervalMs);
    return () => clearInterval(id);
  }, [path, opts.intervalMs, load, authKey]);

  const on = opts.on?.join(',') ?? '';
  useStream((type) => {
    if (!on || !on.split(',').includes(type)) return;
    if (timer.current) return;
    timer.current = setTimeout(() => {
      timer.current = null;
      void load();
    }, opts.debounceMs ?? 600);
  });

  return { data, error, loading, reload: load };
}

/** Current time that re-renders every `ms`, for countdowns and "x ago". */
export function useNow(ms = 1000) {
  const [t, setT] = useState(Date.now());
  useEffect(() => {
    const id = setInterval(() => setT(Date.now()), ms);
    return () => clearInterval(id);
  }, [ms]);
  return t;
}
