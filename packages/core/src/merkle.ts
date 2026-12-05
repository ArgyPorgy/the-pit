import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils';
import { canonicalJson } from './encoding';

/**
 * Merkle trees exactly as RFC 6962 / RFC 9162 (Certificate Transparency) define them.
 * Leaves and interior nodes use different prefixes (0x00 / 0x01) so a leaf can never be
 * passed off as an interior node, and the split rule (largest power of two below n) means
 * no leaf is ever duplicated, which avoids the CVE-2012-2459 class of root collisions.
 */

const LEAF = new Uint8Array([0x00]);
const NODE = new Uint8Array([0x01]);

function concat(...parts: Uint8Array[]): Uint8Array {
  const len = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(len);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

export function leafHash(data: Uint8Array): Uint8Array {
  return sha256(concat(LEAF, data));
}

export function nodeHash(left: Uint8Array, right: Uint8Array): Uint8Array {
  return sha256(concat(NODE, left, right));
}

/** Leaf hash of a JSON event, the unit the audit log commits to. */
export function eventLeafHex(event: unknown): string {
  return bytesToHex(leafHash(utf8ToBytes(canonicalJson(event))));
}

function largestPow2Below(n: number): number {
  let k = 1;
  while (k << 1 < n) k <<= 1;
  return k;
}

function mth(leaves: Uint8Array[], lo: number, hi: number): Uint8Array {
  const n = hi - lo;
  if (n === 0) return sha256(new Uint8Array());
  if (n === 1) return leaves[lo]!;
  const k = largestPow2Below(n);
  return nodeHash(mth(leaves, lo, lo + k), mth(leaves, lo + k, hi));
}

/** Root over already-hashed leaves (hex). */
export function merkleRootHex(leafHashesHex: string[]): string {
  const leaves = leafHashesHex.map((h) => hexToBytes(h));
  return bytesToHex(mth(leaves, 0, leaves.length));
}

function path(leaves: Uint8Array[], m: number, lo: number, hi: number): Uint8Array[] {
  const n = hi - lo;
  if (n <= 1) return [];
  const k = largestPow2Below(n);
  if (m < k) return [...path(leaves, m, lo, lo + k), mth(leaves, lo + k, hi)];
  return [...path(leaves, m - k, lo + k, hi), mth(leaves, lo, lo + k)];
}

/** Inclusion proof (audit path) for leaf `index`, bottom-up, hex encoded. */
export function inclusionProofHex(leafHashesHex: string[], index: number): string[] {
  if (index < 0 || index >= leafHashesHex.length) throw new RangeError('leaf index out of range');
  const leaves = leafHashesHex.map((h) => hexToBytes(h));
  return path(leaves, index, 0, leaves.length).map(bytesToHex);
}

/** RFC 9162 section 2.1.3.2 inclusion verification. */
export function verifyInclusion(
  leafHex: string,
  index: number,
  treeSize: number,
  proofHex: string[],
  rootHex: string,
): boolean {
  if (!Number.isInteger(index) || !Number.isInteger(treeSize) || index < 0 || index >= treeSize) return false;
  let fn = index;
  let sn = treeSize - 1;
  let r = hexToBytes(leafHex);
  for (const pHex of proofHex) {
    const p = hexToBytes(pHex);
    if (sn === 0) return false;
    if ((fn & 1) === 1 || fn === sn) {
      r = nodeHash(p, r);
      if ((fn & 1) === 0) {
        while ((fn & 1) === 0 && fn !== 0) {
          fn >>= 1;
          sn >>= 1;
        }
      }
    } else {
      r = nodeHash(r, p);
    }
    fn >>= 1;
    sn >>= 1;
  }
  return sn === 0 && bytesToHex(r) === rootHex.toLowerCase();
}
