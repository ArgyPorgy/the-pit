import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex, hexToBytes, randomBytes, utf8ToBytes } from '@noble/hashes/utils';

export { bytesToHex, hexToBytes, randomBytes, utf8ToBytes };

/**
 * Canonical JSON: object keys sorted lexicographically (by UTF-16 code unit), no whitespace,
 * `undefined` members dropped, non-finite numbers rejected. Two parties that hold the same
 * logical value always produce the same bytes, which is what makes hashes and signatures portable.
 */
export function canonicalJson(value: unknown): string {
  return encode(value, new Set());
}

function encode(value: unknown, seen: Set<unknown>): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value)) throw new TypeError('canonicalJson: non-finite number');
      return JSON.stringify(value);
    case 'string':
      return JSON.stringify(value);
    case 'bigint':
      return JSON.stringify(value.toString());
    case 'object': {
      if (seen.has(value)) throw new TypeError('canonicalJson: circular reference');
      seen.add(value);
      let out: string;
      if (Array.isArray(value)) {
        out = '[' + value.map((v) => (v === undefined ? 'null' : encode(v, seen))).join(',') + ']';
      } else {
        const obj = value as Record<string, unknown>;
        const keys = Object.keys(obj)
          .filter((k) => obj[k] !== undefined)
          .sort();
        out = '{' + keys.map((k) => JSON.stringify(k) + ':' + encode(obj[k], seen)).join(',') + '}';
      }
      seen.delete(value);
      return out;
    }
    default:
      throw new TypeError(`canonicalJson: unsupported type ${typeof value}`);
  }
}

export function sha256Hex(data: string | Uint8Array): string {
  return bytesToHex(sha256(typeof data === 'string' ? utf8ToBytes(data) : data));
}

export function sha256Bytes(data: string | Uint8Array): Uint8Array {
  return sha256(typeof data === 'string' ? utf8ToBytes(data) : data);
}

export function randomHex(bytes = 32): string {
  return bytesToHex(randomBytes(bytes));
}

export function isHex(value: unknown, bytes?: number): value is string {
  if (typeof value !== 'string') return false;
  if (!/^[0-9a-f]*$/.test(value) || value.length % 2 !== 0) return false;
  return bytes === undefined || value.length === bytes * 2;
}

/** UTF-8 safe base64 that works in Node and browsers. */
export function base64EncodeUtf8(text: string): string {
  const bytes = utf8ToBytes(text);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin);
}

export function base64DecodeUtf8(b64: string): string {
  const bin = atob(b64.trim());
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

export function base64JsonEncode(value: unknown): string {
  return base64EncodeUtf8(JSON.stringify(value));
}

export function base64JsonDecode<T = unknown>(b64: string): T {
  return JSON.parse(base64DecodeUtf8(b64)) as T;
}
