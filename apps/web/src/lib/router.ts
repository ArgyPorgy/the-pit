import { useSyncExternalStore, type MouseEvent } from 'react';

export type Route = { name: 'floor' } | { name: 'agent'; slug: string } | { name: 'fund' } | { name: 'proof' } | { name: 'notfound' };

function parse(path: string): Route {
  const p = path.replace(/\/+$/, '') || '/';
  if (p === '/') return { name: 'floor' };
  if (p === '/fund') return { name: 'fund' };
  if (p === '/proof') return { name: 'proof' };
  const m = /^\/agents\/([a-z0-9-]{1,40})$/.exec(p);
  if (m) return { name: 'agent', slug: m[1]! };
  return { name: 'notfound' };
}

const listeners = new Set<() => void>();
let route = parse(window.location.pathname);
window.addEventListener('popstate', () => {
  route = parse(window.location.pathname);
  listeners.forEach((l) => l());
});

export function navigate(path: string) {
  if (path === window.location.pathname) return;
  window.history.pushState(null, '', path);
  route = parse(window.location.pathname);
  listeners.forEach((l) => l());
  window.scrollTo({ top: 0 });
}

export function useRoute(): Route {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => route,
  );
}

/** onClick for <a href>: client-side navigation, but modified clicks still open new tabs. */
export function linkTo(path: string) {
  return {
    href: path,
    onClick: (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      e.preventDefault();
      navigate(path);
    },
  };
}
