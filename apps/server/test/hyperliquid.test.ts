// Hyperliquid L1 action signing, checked against the official Python SDK's published test vectors
// (hyperliquid-python-sdk tests/signing_test.py). The key is the SDK's public test key.
import { describe, expect, it } from 'vitest';
import { actionHash, floatToWire, orderAction, orderWire, phantomAgent, signL1Action } from '../src/hyperliquid';

const KEY = '0x0123456789012345678901234567890123456789012345678901234567890123' as const;
const big = (h: string) => BigInt(h);

describe('floatToWire', () => {
  it('formats like the Python SDK', () => {
    expect(floatToWire(1670.1)).toBe('1670.1');
    expect(floatToWire(0.0147)).toBe('0.0147');
    expect(floatToWire(100)).toBe('100');
    expect(floatToWire(-0)).toBe('0');
    expect(floatToWire(0.1 + 0.2)).toBe('0.3');
    expect(floatToWire(1.23456789)).toBe('1.23456789');
  });
  it('refuses values that lose precision at 8 decimals', () => {
    expect(() => floatToWire(1.000000001)).toThrow();
  });
});

describe('L1 signing', () => {
  it('builds the phantom agent the exchange expects', () => {
    const action = orderAction([orderWire({ asset: 4, isBuy: true, sz: 0.0147, px: 1670.1, reduceOnly: false, type: { limit: { tif: 'Ioc' } } })]);
    const hash = actionHash(action, null, 1677777606040);
    expect(hash).toBe('0x0fcbeda5ae3c4950a548021552a4fea2226858c4453571bf3f24ba017eac2908');
    expect(phantomAgent(hash, true)).toEqual({ source: 'a', connectionId: hash });
    expect(phantomAgent(hash, false).source).toBe('b');
  });

  it('signs a dummy action (mainnet and testnet)', async () => {
    const action = { type: 'dummy', num: 100000000000 };
    const main = await signL1Action(KEY, action, null, 0, true);
    expect(big(main.r)).toBe(big('0x53749d5b30552aeb2fca34b530185976545bb22d0b3ce6f62e31be961a59298'));
    expect(big(main.s)).toBe(big('0x755c40ba9bf05223521753995abb2f73ab3229be8ec921f350cb447e384d8ed8'));
    expect(main.v).toBe(27);
    const test = await signL1Action(KEY, action, null, 0, false);
    expect(big(test.r)).toBe(big('0x542af61ef1f429707e3c76c5293c80d01f74ef853e34b76efffcb57e574f9510'));
    expect(big(test.s)).toBe(big('0x17b8b32f086e8cdede991f1e2c529f5dd5297cbe8128500e00cbaf766204a613'));
    expect(test.v).toBe(28);
  });

  it('signs a GTC limit order', async () => {
    const action = orderAction([orderWire({ asset: 1, isBuy: true, sz: 100, px: 100, reduceOnly: false, type: { limit: { tif: 'Gtc' } } })]);
    const main = await signL1Action(KEY, action, null, 0, true);
    expect(big(main.r)).toBe(big('0xd65369825a9df5d80099e513cce430311d7d26ddf477f5b3a33d2806b100d78e'));
    expect(big(main.s)).toBe(big('0x2b54116ff64054968aa237c20ca9ff68000f977c93289157748a3162b6ea940e'));
    expect(main.v).toBe(28);
    const test = await signL1Action(KEY, action, null, 0, false);
    expect(big(test.r)).toBe(big('0x82b2ba28e76b3d761093aaded1b1cdad4960b3af30212b343fb2e6cdfa4e3d54'));
    expect(big(test.s)).toBe(big('0x6b53878fc99d26047f4d7e8c90eb98955a109f44209163f52d8dc4278cbbd9f5'));
    expect(test.v).toBe(27);
  });

  it('signs a stop-loss trigger order', async () => {
    const action = orderAction([orderWire({ asset: 1, isBuy: true, sz: 100, px: 100, reduceOnly: false, type: { trigger: { isMarket: true, triggerPx: 103, tpsl: 'sl' } } })]);
    const main = await signL1Action(KEY, action, null, 0, true);
    expect(big(main.r)).toBe(big('0x98343f2b5ae8e26bb2587daad3863bc70d8792b09af1841b6fdd530a2065a3f9'));
    expect(big(main.s)).toBe(big('0x6b5bb6bb0633b710aa22b721dd9dee6d083646a5f8e581a20b545be6c1feb405'));
    expect(main.v).toBe(27);
    const test = await signL1Action(KEY, action, null, 0, false);
    expect(big(test.r)).toBe(big('0x971c554d917c44e0e1b6cc45d8f9404f32172a9d3b3566262347d0302896a2e4'));
    expect(big(test.s)).toBe(big('0x206257b104788f80450f8e786c329daa589aa0b32ba96948201ae556d5637eac'));
    expect(test.v).toBe(28);
  });

  it('keeps the wire key order the exchange hashes', () => {
    const w = orderWire({ asset: 0, isBuy: false, sz: 1, px: 2, reduceOnly: true, type: { limit: { tif: 'Alo' } }, cloid: '0x00000000000000000000000000000001' });
    expect(Object.keys(w)).toEqual(['a', 'b', 'p', 's', 'r', 't', 'c']);
  });
});
