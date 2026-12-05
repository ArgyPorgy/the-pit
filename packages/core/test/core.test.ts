import { describe, expect, it } from 'vitest';
import {
  canonicalJson, eventLeafHex, merkleRootHex, inclusionProofHex, verifyInclusion,
  generateKeyPair, buildLocalPayment, asLocalPayload, verifyLocalAuthorization, parsePaymentHeader, encodeHeader,
  makeTip, commitHashOf, validateTipShape, lmsr, quoteBuyBase, quoteSellBase, quoteBuyBaseExactOut, poolMidPrice,
  digitalProbability, textSimilarity, LOCAL_NETWORK, LOCAL_ASSET, sha256Hex,
} from '../src/index';

describe('canonical json', () => {
  it('sorts keys and drops undefined', () => {
    expect(canonicalJson({ b: 1, a: [1, { d: 2, c: undefined }], z: 'x' })).toBe('{"a":[1,{"d":2}],"b":1,"z":"x"}');
  });
  it('rejects non-finite numbers', () => {
    expect(() => canonicalJson({ a: NaN })).toThrow();
  });
});

describe('merkle (RFC 6962)', () => {
  it('matches the RFC empty-tree hash', () => {
    expect(merkleRootHex([])).toBe(sha256Hex(new Uint8Array()));
  });
  it('proves every leaf for many tree sizes and rejects tampering', () => {
    for (let n = 1; n <= 33; n++) {
      const leaves = Array.from({ length: n }, (_, i) => eventLeafHex({ i, t: 'fill' }));
      const root = merkleRootHex(leaves);
      for (let i = 0; i < n; i++) {
        const proof = inclusionProofHex(leaves, i);
        expect(verifyInclusion(leaves[i]!, i, n, proof, root)).toBe(true);
        if (n > 1) expect(verifyInclusion(leaves[(i + 1) % n]!, i, n, proof, root)).toBe(false);
      }
    }
  });
  it('different leaf orders give different roots', () => {
    const a = eventLeafHex({ x: 1 }), b = eventLeafHex({ x: 2 });
    expect(merkleRootHex([a, b])).not.toBe(merkleRootHex([b, a]));
  });
});

describe('x402 local exact scheme', () => {
  const req = { scheme: 'exact' as const, network: LOCAL_NETWORK, amount: '2000000', asset: LOCAL_ASSET, payTo: 'ab'.repeat(32), maxTimeoutSeconds: 120 };
  it('round-trips through the header and verifies', () => {
    const w = generateKeyPair();
    const p = buildLocalPayment(req, w);
    const parsed = parsePaymentHeader(encodeHeader(p))!;
    expect(parsed).not.toBeNull();
    const lp = asLocalPayload(parsed.payload)!;
    expect(verifyLocalAuthorization(lp)).toBe(true);
    lp.authorization.value = '1';
    expect(verifyLocalAuthorization(lp)).toBe(false);
  });
  it('rejects garbage headers', () => {
    expect(parsePaymentHeader('not-base64!!')).toBeNull();
    expect(parsePaymentHeader(encodeHeader({ x402Version: 1 }))).toBeNull();
  });
});

describe('oracle commit scheme', () => {
  it('binds every field', () => {
    const t = makeTip({ marketId: 'm1', direction: 'YES', probabilityBps: 6100, expiresAt: 1, sources: ['https://a.b/c'] }, 'reason');
    expect(validateTipShape(t.reveal)).toBeNull();
    expect(commitHashOf(t.reveal)).toBe(t.commitHash);
    expect(commitHashOf({ ...t.reveal, probabilityBps: 6200 })).not.toBe(t.commitHash);
    expect(validateTipShape({ ...t.reveal, direction: 'NO' })).toMatch(/NO tip/);
  });
});

describe('lmsr', () => {
  it('opens at the requested probability and spend/shares are consistent', () => {
    const b = 100;
    const { qYes, qNo } = lmsr.initialQ(0.3, b);
    expect(lmsr.priceYes(qYes, qNo, b)).toBeCloseTo(0.3, 6);
    const shares = lmsr.sharesForSpend(qYes, qNo, b, 'YES', 10);
    expect(lmsr.tradeCost(qYes, qNo, b, 'YES', shares)).toBeCloseTo(10, 6);
    expect(lmsr.priceYes(qYes + shares, qNo, b)).toBeGreaterThan(0.3);
    const noShares = lmsr.sharesForSpend(qYes, qNo, b, 'NO', 10);
    expect(lmsr.tradeCost(qYes, qNo, b, 'NO', noShares)).toBeCloseTo(10, 6);
  });
});

describe('uniswap v3 math', () => {
  // Real slot0/liquidity read from the Base WETH/USDC 0.05% pool.
  const pool = { sqrtPriceX96: BigInt('0x2730ca45668978b5de8a7').toString(), liquidity: BigInt('0x03aa9da241c6bc2d').toString(), fee: 500, decimals0: 18, decimals1: 6 };
  it('prices the pool and charges fee plus impact', () => {
    const mid = poolMidPrice(pool);
    expect(mid).toBeGreaterThan(100);
    const buy = quoteBuyBase(pool, 1000);
    expect(buy.avgPrice).toBeGreaterThan(mid);
    expect(buy.impactBps).toBeGreaterThan(0);
    const sell = quoteSellBase(pool, buy.amountOut);
    expect(sell.amountOut).toBeLessThan(1000);
    expect(1000 - sell.amountOut).toBeGreaterThan(0.9); // ~ 2x 5bps fee
    const exact = quoteBuyBaseExactOut(pool, 0.5)!;
    expect(exact.amountOut).toBeCloseTo(0.5, 9);
  });
});

describe('models', () => {
  it('digital probability is sane', () => {
    expect(digitalProbability(100, 100, 0.5, 1 / 365)).toBeCloseTo(0.5, 1);
    expect(digitalProbability(110, 100, 0.5, 1 / 365 / 24)).toBeGreaterThan(0.99);
  });
  it('near-duplicate text scores high', () => {
    const a = 'Realized vol is 41% annualized; spot sits 0.6 sigma above strike so YES is underpriced.';
    const b = 'Realized vol is 43% annualized; spot sits 0.7 sigma above strike so YES is underpriced!';
    expect(textSimilarity(a, b)).toBeGreaterThan(0.8);
    expect(textSimilarity(a, 'Headline: SEC approves new ETF, flows bullish for the week ahead')).toBeLessThan(0.2);
  });
});
