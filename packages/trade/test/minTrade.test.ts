// Owner Jess, 2 Dec 2026: a minimum trade size, in XMR, compared with a fiat figure by the XMR it
// buys at the rate a take would lock. The edges: at, one below, one above, and the fiat boundary.
import { describe, expect, it } from 'vitest';
import {
  MIN_TRADE_DEFAULT_ATOMIC,
  atomicForFiat,
  bandBelowMinTrade,
  belowMinTrade,
  minTradeAllowed,
  minTradeFiat,
  minTradeXmrText,
  rateFor,
  type Price,
} from '../src/index.js';

const usd = (centsPerXmr: bigint): Price => ({ currency: 'USD', centsPerXmr });
const MARKET = usd(33_000n); // $330.00 / XMR
const MIN = MIN_TRADE_DEFAULT_ATOMIC; // 0.004 XMR

describe('the default and its bounds', () => {
  it('is 0.004 XMR, and 1 atomic unit to 1 XMR may be set', () => {
    expect(MIN).toBe(4_000_000_000n);
    expect(minTradeAllowed(1n)).toBe(true);
    expect(minTradeAllowed(1_000_000_000_000n)).toBe(true);
    expect(minTradeAllowed(0n)).toBe(false);
    expect(minTradeAllowed(1_000_000_000_001n)).toBe(false);
  });
});

describe('minTradeXmrText', () => {
  it('shows the minimum with no trailing zeros', () => {
    expect(minTradeXmrText(MIN)).toBe('0.004');
    expect(minTradeXmrText(1_000_000_000_000n)).toBe('1');
    expect(minTradeXmrText(10_000_000_000_000n)).toBe('10');
    expect(minTradeXmrText(1n)).toBe('0.000000000001');
    expect(minTradeXmrText(1_250_000_000n)).toBe('0.00125');
  });
});

describe('minTradeFiat', () => {
  it('is the smallest total that buys the minimum: one minor unit less buys less', () => {
    // 0.004 × 330 = $1.32 exactly.
    expect(minTradeFiat(MIN, MARKET)).toBe(132n);
    expect(atomicForFiat(132n, MARKET)).toBe(MIN);
    // A rate where the figure is not whole: rounded up, never down.
    const odd = usd(33_333n);
    const f = minTradeFiat(MIN, odd);
    expect(f).toBe(134n); // 0.004 × 333.33 = 1.33332 → $1.34
    expect(atomicForFiat(f, odd) >= MIN).toBe(true);
    expect(atomicForFiat(f - 1n, odd) < MIN).toBe(true);
  });
  it('refuses a rate of zero', () => {
    expect(() => minTradeFiat(MIN, usd(0n))).toThrow(RangeError);
  });
});

describe('belowMinTrade', () => {
  it('XMR: below, at and above', () => {
    expect(belowMinTrade('xmr', MIN - 1n, MARKET, MIN)).toBe(true);
    expect(belowMinTrade('xmr', MIN, MARKET, MIN)).toBe(false);
    expect(belowMinTrade('xmr', MIN + 1n, MARKET, MIN)).toBe(false);
  });
  it('fiat: by the XMR it buys at the rate (floored)', () => {
    expect(belowMinTrade('fiat', 131n, MARKET, MIN)).toBe(true);
    expect(belowMinTrade('fiat', 132n, MARKET, MIN)).toBe(false);
    expect(belowMinTrade('fiat', 133n, MARKET, MIN)).toBe(false);
  });
});

describe('bandBelowMinTrade', () => {
  const card = [{ methodId: 'ZELLE', adjustBps: 0 }];
  it('an XMR band starting at the minimum passes; one atomic unit below does not', () => {
    expect(bandBelowMinTrade('xmr', [{ min: MIN.toString(), marginBps: 0 }], card, MARKET, MIN)).toBe(-1);
    expect(bandBelowMinTrade('xmr', [{ min: (MIN - 1n).toString(), marginBps: 0 }], card, MARKET, MIN)).toBe(0);
  });
  it('a fiat band is judged at its own price with each method: a higher price buys less XMR', () => {
    // $1.32 buys exactly 0.004 at market, but less at +1% (the rate a take of it would lock).
    const bands = [{ min: 132n, marginBps: 0 }];
    expect(bandBelowMinTrade('fiat', bands, card, MARKET, MIN)).toBe(-1);
    expect(bandBelowMinTrade('fiat', bands, [{ methodId: 'ZELLE', adjustBps: 100 }], MARKET, MIN)).toBe(0);
    expect(bandBelowMinTrade('fiat', [{ min: 132n, marginBps: 100 }], card, MARKET, MIN)).toBe(0);
    // A lower price buys more.
    expect(bandBelowMinTrade('fiat', [{ min: 132n, marginBps: -100 }], card, MARKET, MIN)).toBe(-1);
    // The rule's own figure at that rate passes.
    const at = rateFor(MARKET, 100);
    expect(bandBelowMinTrade('fiat', [{ min: minTradeFiat(MIN, at), marginBps: 100 }], card, MARKET, MIN)).toBe(-1);
  });
  it('names the first band below, and skips a method the band is not for', () => {
    const bands = [
      { min: 10_000n, marginBps: 0 },
      { min: 100n, marginBps: 0, methodIds: ['PAYPAL'] },
    ];
    expect(bandBelowMinTrade('fiat', bands, card, MARKET, MIN)).toBe(-1);
    expect(bandBelowMinTrade('fiat', bands, [...card, { methodId: 'PAYPAL', adjustBps: 0 }], MARKET, MIN)).toBe(1);
  });
});
