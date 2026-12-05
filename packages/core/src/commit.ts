import { canonicalJson, isHex, randomHex, sha256Hex } from './encoding';

/**
 * Oracle Desk commit/reveal.
 *
 * An info agent first publishes `commitHash` (to the HCS submissions topic, which timestamps it),
 * then privately reveals the fields plus the salt. The reason text itself is bound by
 * `reasonHash`, so it can be sold separately behind x402 and still be checked against the commit.
 * Probability is integer basis points so every language hashes the same bytes.
 */
export interface TipFields {
  marketId: string;
  direction: 'YES' | 'NO';
  probabilityBps: number; // 0..10000, the agent's probability that the market resolves YES
  expiresAt: number; // unix ms, after which the tip should no longer be used
  sources: string[]; // URLs backing the claim
  reasonHash: string; // sha256 hex of the UTF-8 reason text
}

export interface TipReveal extends TipFields {
  salt: string; // 32-byte hex
}

const COMMIT_DOMAIN = 'pit-oracle-commit:v1:';

export function reasonHashOf(reason: string): string {
  return sha256Hex(reason);
}

export function commitHashOf(reveal: TipReveal): string {
  const body = {
    marketId: reveal.marketId,
    direction: reveal.direction,
    probabilityBps: reveal.probabilityBps,
    expiresAt: reveal.expiresAt,
    sources: reveal.sources,
    reasonHash: reveal.reasonHash,
    salt: reveal.salt,
  };
  return sha256Hex(COMMIT_DOMAIN + canonicalJson(body));
}

export function makeTip(fields: Omit<TipFields, 'reasonHash'>, reason: string): { reveal: TipReveal; commitHash: string; reason: string } {
  const reveal: TipReveal = { ...fields, reasonHash: reasonHashOf(reason), salt: randomHex(32) };
  return { reveal, commitHash: commitHashOf(reveal), reason };
}

export function validateTipShape(r: Partial<TipReveal>): string | null {
  if (typeof r.marketId !== 'string' || r.marketId.length < 1 || r.marketId.length > 64) return 'invalid marketId';
  if (r.direction !== 'YES' && r.direction !== 'NO') return 'direction must be YES or NO';
  if (!Number.isInteger(r.probabilityBps) || r.probabilityBps! < 0 || r.probabilityBps! > 10_000) return 'probabilityBps must be an integer 0..10000';
  if (r.direction === 'YES' && r.probabilityBps! < 5000) return 'a YES tip must have probability >= 50%';
  if (r.direction === 'NO' && r.probabilityBps! > 5000) return 'a NO tip must have probability <= 50%';
  if (!Number.isInteger(r.expiresAt)) return 'expiresAt must be unix ms';
  if (!Array.isArray(r.sources) || r.sources.length < 1 || r.sources.length > 8) return 'sources must list 1..8 URLs';
  for (const s of r.sources) {
    if (typeof s !== 'string' || s.length > 512 || !/^https?:\/\//i.test(s)) return 'each source must be an http(s) URL';
  }
  if (!isHex(r.reasonHash, 32)) return 'reasonHash must be 32-byte hex';
  if (!isHex(r.salt, 32)) return 'salt must be 32-byte hex';
  return null;
}
