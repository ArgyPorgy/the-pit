import { api, session, type Session } from './api';

interface Eip1193 {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
  on?(event: string, fn: (...a: unknown[]) => void): void;
}
declare global {
  interface Window {
    ethereum?: Eip1193;
  }
}

const BURNER_KEY = 'pit.burner';
const BURNER_ADDR = 'pit.burner.address';

export function hasInjectedWallet() {
  return typeof window !== 'undefined' && !!window.ethereum;
}

/** The burner's address, cached next to the key so the signing library loads only when it signs. */
export function burnerAddress(): string | null {
  return localStorage.getItem(BURNER_KEY) ? localStorage.getItem(BURNER_ADDR) : null;
}

async function burnerAccount() {
  const { generatePrivateKey, privateKeyToAccount } = await import('viem/accounts');
  let k = localStorage.getItem(BURNER_KEY) as `0x${string}` | null;
  if (!k) {
    k = generatePrivateKey();
    localStorage.setItem(BURNER_KEY, k);
  }
  const acct = privateKeyToAccount(k);
  localStorage.setItem(BURNER_ADDR, acct.address);
  return acct;
}

/** The burner's private key, for the owner to back up. It only ever signs sign-in messages. */
export function exportBurnerKey(): string | null {
  return localStorage.getItem(BURNER_KEY);
}

/**
 * Signs in with a wallet: the server issues an EIP-4361 message, the wallet signs it (free, no
 * transaction), and the server returns a session. The address becomes the owner of any agent created.
 */
export async function signIn(kind: 'injected' | 'burner'): Promise<Session> {
  let address: string;
  let signMessage: (m: string) => Promise<string>;
  if (kind === 'injected') {
    const eth = window.ethereum;
    if (!eth) throw new Error('No browser wallet found. Install one, or use a burner wallet.');
    const accounts = (await eth.request({ method: 'eth_requestAccounts' })) as string[];
    if (!accounts?.[0]) throw new Error('The wallet did not share an account.');
    address = accounts[0];
    signMessage = async (m) => (await eth.request({ method: 'personal_sign', params: [utf8ToHex(m), address] })) as string;
  } else {
    const acct = await burnerAccount();
    address = acct.address;
    signMessage = (m) => acct.signMessage({ message: m });
  }
  const { message } = await api<{ message: string }>('/v1/auth/nonce', { method: 'POST', body: JSON.stringify({ address, domain: window.location.host }) });
  const signature = await signMessage(message);
  const r = await api<{ token: string; address: string; expiresAt: number }>('/v1/auth/verify', { method: 'POST', body: JSON.stringify({ message, signature }) });
  const s: Session = { token: r.token, address: r.address, expiresAt: r.expiresAt, wallet: kind };
  session.set(s);
  return s;
}

export async function signOut() {
  await api('/v1/auth/logout', { method: 'POST' }).catch(() => undefined);
  session.set(null);
}

function utf8ToHex(s: string) {
  return '0x' + Array.from(new TextEncoder().encode(s), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Ends the session if the browser wallet switches account, so an agent is never driven by the wrong owner. */
export function watchInjectedAccount() {
  window.ethereum?.on?.('accountsChanged', (accs: unknown) => {
    const s = session.get();
    const next = (accs as string[])?.[0]?.toLowerCase();
    if (s?.wallet === 'injected' && next !== s.address) session.set(null);
  });
}
