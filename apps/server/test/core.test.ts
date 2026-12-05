import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodePacked, keccak256, stringToHex, toHex } from 'viem';
import { describe, expect, it } from 'vitest';
import { keyHint, openSecret, sealSecret } from '../src/crypto';
import { openDb } from '../src/db';
import { decodeDnsName, signatureHash } from '../src/ens';
import { Hcs } from '../src/hcs';
import { roundPrice, roundSize, walkBook } from '../src/market';
import { AGENT_CAP, agentScore, capWeights, MIN_TRADES, OWNER_CAP } from '../src/weights';

describe('weights', () => {
  it('caps any one agent and any one owner, and redistributes the rest', () => {
    const w = capWeights(
      [
        { id: 'a', owner: 'alice', score: 10 },
        { id: 'b', owner: 'alice', score: 9 },
        { id: 'c', owner: 'alice', score: 8 },
        { id: 'd', owner: 'bob', score: 1 },
        { id: 'e', owner: 'carol', score: 1 },
        { id: 'f', owner: 'dave', score: 1 },
        { id: 'g', owner: 'erin', score: 1 },
      ],
      AGENT_CAP,
      OWNER_CAP,
    );
    const sum = [...w.values()].reduce((a, b) => a + b, 0);
    expect(sum).toBeCloseTo(1, 9);
    for (const v of w.values()) expect(v).toBeLessThanOrEqual(AGENT_CAP + 1e-9);
    const alice = (w.get('a') ?? 0) + (w.get('b') ?? 0) + (w.get('c') ?? 0);
    expect(alice).toBeLessThanOrEqual(OWNER_CAP + 1e-9);
  });

  it('gives nothing to agents without a positive score', () => {
    expect(capWeights([{ id: 'a', owner: 'x', score: 0 }], AGENT_CAP, OWNER_CAP).size).toBe(0);
  });

  it('scores only winning agents with a record, and fades idle ones', () => {
    const base = { returnPct: 5, maxDrawdownPct: 2, trades: 10, ageHours: 48, hoursSinceRun: 1 };
    expect(agentScore({ ...base, trades: MIN_TRADES - 1 })).toBe(0);
    expect(agentScore({ ...base, returnPct: -1 })).toBe(0);
    expect(agentScore({ ...base, hoursSinceRun: 30 })).toBe(0);
    expect(agentScore({ ...base, hoursSinceRun: 12 })).toBeCloseTo(agentScore(base) / 2, 12);
    expect(agentScore({ ...base, maxDrawdownPct: 1 })).toBeGreaterThan(agentScore(base));
    expect(agentScore({ ...base, ageHours: 6 })).toBeLessThan(agentScore(base));
  });
});

describe('secrets at rest', () => {
  it('round-trips and is bound to its agent', () => {
    const sealed = sealSecret('sk-test-0123456789', 'agt_1');
    expect(sealed).not.toContain('sk-test');
    expect(openSecret(sealed, 'agt_1')).toBe('sk-test-0123456789');
    expect(() => openSecret(sealed, 'agt_2')).toThrow();
  });
  it('detects tampering', () => {
    const sealed = sealSecret('sk-test-0123456789', 'agt_1');
    const parts = sealed.split('.');
    const ct = Buffer.from(parts[2]!, 'base64url');
    ct[0] = ct[0]! ^ 1;
    parts[2] = ct.toString('base64url');
    expect(() => openSecret(parts.join('.'), 'agt_1')).toThrow();
  });
  it('shows only a hint', () => {
    expect(keyHint('sk-abcdefghijklmnop')).toBe('sk-a…mnop');
    expect(keyHint('short')).toBe('••••');
  });
});

describe('Hedera outbox hash chain', () => {
  it('links every record to the previous one and detects edits', () => {
    const db = openDb(mkdtempSync(join(tmpdir(), 'pit-hcs-')));
    const hcs = new Hcs(db);
    const a = hcs.enqueue('trades', 'fill', 'f1', { coin: 'BTC', px: 100 });
    const b = hcs.enqueue('trades', 'fill', 'f2', { coin: 'ETH', px: 10 });
    hcs.enqueue('decisions', 'run', 'r1', { steps: 2 });
    const msgs = hcs.recent(10, 'trades');
    expect(msgs).toHaveLength(2);
    expect(msgs[0]!.prevHash).toBe(a.hash);
    expect((msgs[0]!.payload as { n: number }).n).toBe(2);
    expect(hcs.verifyChain('trades')).toEqual({ ok: true, count: 2, brokenAt: null });

    // Rewrite history: change the first fill's price without fixing its hash.
    const row = db.get<{ payload: string }>('SELECT payload FROM hcs_messages WHERE id = ?', a.id)!;
    db.run('UPDATE hcs_messages SET payload = ? WHERE id = ?', row.payload.replace('"px":100', '"px":101'), a.id);
    const v = hcs.verifyChain('trades');
    expect(v.ok).toBe(false);
    expect(v.brokenAt).toBe(a.id);
    expect(hcs.verifyChain('decisions').ok).toBe(true);
    expect(b.hash).toMatch(/^[0-9a-f]{64}$/);
    hcs.close();
    db.close();
  });
});

describe('ENS CCIP-Read gateway', () => {
  it('decodes DNS-encoded names', () => {
    const enc = (name: string) => toHex(Buffer.concat([...name.split('.').map((l) => Buffer.concat([Buffer.from([l.length]), Buffer.from(l)])), Buffer.from([0])]));
    expect(decodeDnsName(enc('mean-reverter.thepit.eth'))).toBe('mean-reverter.thepit.eth');
  });
  it('signs the same digest the resolver checks on-chain', () => {
    const target = '0x1111111111111111111111111111111111111111' as const;
    const request = stringToHex('request');
    const result = stringToHex('result');
    const expected = keccak256(encodePacked(['bytes2', 'address', 'uint64', 'bytes32', 'bytes32'], ['0x1900', target, 1_800_000_000n, keccak256(request), keccak256(result)]));
    expect(signatureHash(target, 1_800_000_000n, request, result)).toBe(expected);
  });
});

describe('market helpers', () => {
  it('walks the book for the average price', () => {
    const asks = [
      { px: 100, sz: 1, n: 1 },
      { px: 101, sz: 1, n: 1 },
      { px: 103, sz: 5, n: 2 },
    ];
    expect(walkBook(asks, 2)).toEqual({ avgPx: 100.5, filled: 2, worstPx: 101 });
    expect(walkBook(asks, 10)!.filled).toBe(7);
    expect(walkBook([], 1)).toBeNull();
  });
  it('rounds like Hyperliquid', () => {
    expect(roundSize(0.123456, 3)).toBe(0.123);
    expect(roundSize(0.29, 2)).toBe(0.29); // 0.29 * 100 is 28.999... in floating point
    expect(roundSize(1.999, 2)).toBe(1.99);
    expect(roundPrice(42543.27, 5)).toBe(42543);
    expect(roundPrice(1.234567, 0)).toBe(1.2346);
    expect(roundPrice(0.0123456, 0)).toBe(0.012346);
    expect(roundPrice(0.0123456, 4)).toBe(0.01);
  });
});
