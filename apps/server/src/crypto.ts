import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';
import { config } from './config';

let cached: Buffer | null = null;
function key(): Buffer {
  cached ??= Buffer.from(hkdfSync('sha256', Buffer.from(config.appSecret, 'hex'), Buffer.alloc(0), 'the-pit/agent-keys/v1', 32));
  return cached;
}

/**
 * Encrypts an agent's model API key at rest (AES-256-GCM). The ciphertext is bound to the agent
 * id through the additional authenticated data, so a key row copied onto another agent will not decrypt.
 */
export function sealSecret(plain: string, bindTo: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key(), iv);
  c.setAAD(Buffer.from(bindTo));
  const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return ['v1', iv.toString('base64url'), ct.toString('base64url'), c.getAuthTag().toString('base64url')].join('.');
}

export function openSecret(sealed: string, bindTo: string): string {
  const [v, iv, ct, tag] = sealed.split('.');
  if (v !== 'v1' || !iv || !ct || !tag) throw new Error('unrecognised secret format');
  const d = createDecipheriv('aes-256-gcm', key(), Buffer.from(iv, 'base64url'));
  d.setAAD(Buffer.from(bindTo));
  d.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([d.update(Buffer.from(ct, 'base64url')), d.final()]).toString('utf8');
}

/** What the UI may show of a key: never more than its first and last four characters. */
export function keyHint(k: string): string {
  const t = k.trim();
  return t.length >= 16 ? `${t.slice(0, 4)}…${t.slice(-4)}` : '••••';
}

export const sha256 = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
export const randomToken = (bytes = 32) => randomBytes(bytes).toString('base64url');
