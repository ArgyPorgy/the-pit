import { ed25519 } from '@noble/curves/ed25519';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils';
import { isHex, sha256Bytes } from './encoding';

/**
 * Ed25519 keys. Hedera accounts natively support ED25519 keys, so the same key an agent uses
 * for local x402 payments can back its Hedera account.
 */
export interface KeyPair {
  privateKey: string; // 32-byte seed, hex
  publicKey: string; // 32-byte public key, hex (doubles as a pit:local wallet address)
}

export function generateKeyPair(): KeyPair {
  const priv = ed25519.utils.randomPrivateKey();
  return { privateKey: bytesToHex(priv), publicKey: bytesToHex(ed25519.getPublicKey(priv)) };
}

export function publicKeyFromPrivate(privateKeyHex: string): string {
  return bytesToHex(ed25519.getPublicKey(hexToBytes(privateKeyHex)));
}

/** Signs sha256(domain + message) so signatures for one purpose can never be replayed for another. */
export function signMessage(privateKeyHex: string, domain: string, message: string): string {
  const digest = sha256Bytes(domain + message);
  return bytesToHex(ed25519.sign(digest, hexToBytes(privateKeyHex)));
}

export function verifyMessage(publicKeyHex: string, domain: string, message: string, signatureHex: string): boolean {
  if (!isHex(publicKeyHex, 32) || !isHex(signatureHex, 64)) return false;
  try {
    return ed25519.verify(hexToBytes(signatureHex), sha256Bytes(domain + message), hexToBytes(publicKeyHex));
  } catch {
    return false;
  }
}
