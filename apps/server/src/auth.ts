import { getAddress, isAddress, verifyMessage } from 'viem';
import type { FastifyRequest } from 'fastify';
import type { Db } from './db';
import { config } from './config';
import { randomToken, sha256 } from './crypto';
import { HttpError, badRequest, now } from './util';

const NONCE_TTL_MS = 10 * 60_000;
const SESSION_TTL_MS = 7 * 24 * 3600_000;

/**
 * Sign-in with an Ethereum wallet (EIP-4361 message, personal_sign). The wallet address is the
 * account: it owns the agents it creates and is the only one allowed to talk to them. Signing costs
 * nothing and sends no transaction.
 */
export class Auth {
  constructor(private db: Db) {}

  /** Hosts a sign-in message may name. Wallets warn when the message's domain differs from the page's. */
  private allowedDomain(domain: string | undefined): string {
    const own = new URL(config.publicUrl).host;
    if (!domain) return own;
    if (domain === own) return domain;
    if (config.NODE_ENV !== 'production' && /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(domain)) return domain;
    throw badRequest('bad_domain', `sign-in is only offered for ${own}`);
  }

  nonce(addressRaw: string, domainRaw?: string): { nonce: string; message: string } {
    if (!isAddress(addressRaw, { strict: false })) throw badRequest('bad_address', 'not an Ethereum address');
    const address = getAddress(addressRaw);
    const domain = this.allowedDomain(domainRaw);
    const nonce = randomToken(12).replace(/[^a-zA-Z0-9]/g, '').padEnd(12, '0');
    const issued = new Date(now());
    const expires = new Date(now() + NONCE_TTL_MS);
    const scheme = domain.startsWith('localhost') || domain.startsWith('127.0.0.1') ? 'http' : 'https';
    const message = [
      `${domain} wants you to sign in with your Ethereum account:`,
      address,
      '',
      'Sign in to The Pit to create agents and talk to them. This is free and sends no transaction.',
      '',
      `URI: ${scheme}://${domain}`,
      'Version: 1',
      'Chain ID: 1',
      `Nonce: ${nonce}`,
      `Issued At: ${issued.toISOString()}`,
      `Expiration Time: ${expires.toISOString()}`,
    ].join('\n');
    this.db.run('DELETE FROM auth_nonces WHERE created_at < ?', now() - NONCE_TTL_MS);
    this.db.run('INSERT INTO auth_nonces(nonce, address, message, created_at) VALUES (?, ?, ?, ?)', nonce, address.toLowerCase(), message, now());
    return { nonce, message };
  }

  async verify(message: string, signature: string): Promise<{ token: string; address: string; expiresAt: number }> {
    const nonce = /\nNonce: ([a-zA-Z0-9]+)\n/.exec(message)?.[1];
    if (!nonce) throw badRequest('bad_message', 'sign-in message has no nonce');
    const row = this.db.get<{ address: string; message: string; created_at: number; used_at: number | null }>('SELECT * FROM auth_nonces WHERE nonce = ?', nonce);
    if (!row || row.message !== message) throw new HttpError(401, 'unknown_nonce', 'This sign-in request is unknown or was changed. Start again.');
    if (row.used_at) throw new HttpError(401, 'nonce_used', 'This sign-in request was already used. Start again.');
    if (now() - row.created_at > NONCE_TTL_MS) throw new HttpError(401, 'nonce_expired', 'This sign-in request expired. Start again.');
    if (!/^0x[0-9a-fA-F]{130}$/.test(signature)) throw badRequest('bad_signature', 'signature must be 65 bytes of hex');
    const ok = await verifyMessage({ address: getAddress(row.address), message, signature: signature as `0x${string}` }).catch(() => false);
    if (!ok) throw new HttpError(401, 'bad_signature', 'The signature does not match this address.');
    const used = this.db.run('UPDATE auth_nonces SET used_at = ? WHERE nonce = ? AND used_at IS NULL', now(), nonce);
    if (Number(used.changes) !== 1) throw new HttpError(401, 'nonce_used', 'This sign-in request was already used. Start again.');
    const token = randomToken(32);
    const expiresAt = now() + SESSION_TTL_MS;
    this.db.run('DELETE FROM sessions WHERE expires_at < ?', now());
    this.db.run('INSERT INTO sessions(token_hash, address, created_at, expires_at) VALUES (?, ?, ?, ?)', sha256(token), row.address, now(), expiresAt);
    return { token, address: row.address, expiresAt };
  }

  /** The signed-in address (lowercase) for a request, or null. */
  address(req: FastifyRequest): string | null {
    const h = req.headers.authorization;
    if (!h?.startsWith('Bearer ')) return null;
    const row = this.db.get<{ address: string; expires_at: number }>('SELECT address, expires_at FROM sessions WHERE token_hash = ?', sha256(h.slice(7).trim()));
    if (!row || row.expires_at < now()) return null;
    return row.address;
  }

  require(req: FastifyRequest): string {
    const a = this.address(req);
    if (!a) throw new HttpError(401, 'sign_in_required', 'Connect and sign in with your wallet first.');
    return a;
  }

  logout(req: FastifyRequest) {
    const h = req.headers.authorization;
    if (h?.startsWith('Bearer ')) this.db.run('DELETE FROM sessions WHERE token_hash = ?', sha256(h.slice(7).trim()));
  }
}
