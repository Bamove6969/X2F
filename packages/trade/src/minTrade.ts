/**
 * The smallest trade X2F takes (owner Jess, 2 Dec 2026: "add a minimum trade size"; the number is
 * an owner setting, `settings.min_trade_atomic`, migration 997). Since the 1% fee was split into two
 * 0.5% halves, each half pays its share of the Monero network fee; below about 67 network fees
 * (about 0.004 XMR on mainnet) a trade can never be released or paid out on a buyer-wins ruling.
 *
 * The minimum is in XMR (atomic units), so it does not move with the price. A fiat figure is
 * compared by the XMR it buys at the rate a take would lock (market + band margin + method change,
 * `rateFor`), floored as the quote floors it (`atomicForFiat`). These helpers are shared by the API
 * (the post, relist and take checks) and the web (the offer form and the quote), so both count the
 * same way; the API's answer is the one that counts.
 */
import { atomicForFiat, formatXmrExact, rateFor, type Price } from './money.js';
import type { AmountUnit } from './offerRange.js';

/** The lead default the owner can change: 0.004 XMR (about 67 network fees on mainnet). */
export const MIN_TRADE_DEFAULT_ATOMIC = 4_000_000_000n;
/** The owner setting's bounds, both included (migration 997's check): 1 atomic unit to 1 XMR. */
export const MIN_TRADE_LOWEST_ATOMIC = 1n;
export const MIN_TRADE_HIGHEST_ATOMIC = 1_000_000_000_000n;

/** Whether `v` is a minimum the owner may set (an integer in the bounds above). */
export function minTradeAllowed(v: bigint): boolean {
  return v >= MIN_TRADE_LOWEST_ATOMIC && v <= MIN_TRADE_HIGHEST_ATOMIC;
}

/**
 * The minimum as XMR text with no trailing zeros ("0.004", "1"), as every screen that names it
 * shows it (the web's form, quote and refusals; the staff settings field).
 */
export function minTradeXmrText(atomic: bigint): string {
  return formatXmrExact(atomic).replace(/\.?0+$/, '');
}

/**
 * The smallest fiat total (minor units) whose XMR at `rate` is at least `minAtomic`: the ceiling of
 * minAtomic × rate / 10^12, so `atomicForFiat(minTradeFiat(m, r), r) >= m` and one minor unit less
 * buys less than `m`.
 */
export function minTradeFiat(minAtomic: bigint, rate: Price): bigint {
  if (rate.centsPerXmr <= 0n) throw new RangeError('rate must be positive');
  if (minAtomic <= 0n) return 0n;
  const ATOMIC = 1_000_000_000_000n;
  return (minAtomic * rate.centsPerXmr + ATOMIC - 1n) / ATOMIC;
}

/** A figure in `unit`'s minor units as XMR at `rate`: XMR as it is, fiat by the XMR it buys (floored). */
export function atomicAt(unit: AmountUnit, minor: bigint, rate: Price): bigint {
  return unit === 'xmr' ? minor : atomicForFiat(minor, rate);
}

/** Whether a trade (or a band start) of `minor` in `unit` at `rate` is below `minAtomic`. */
export function belowMinTrade(unit: AmountUnit, minor: bigint, rate: Price, minAtomic: bigint): boolean {
  return atomicAt(unit, minor, rate) < minAtomic;
}

/** A band as these checks read it: its start in `unit`'s minor units, its margin, the methods it is for (null or absent: all). */
export interface MinTradeBand {
  min: string | bigint;
  marginBps: number;
  methodIds?: readonly string[] | null;
}

/** A method as these checks read it: its id and its price change. */
export interface MinTradeMethod {
  methodId: string;
  adjustBps: number;
}

/**
 * The first band of one currency whose start is below `minAtomic` with any method it is offered
 * with, at the rate a take of it would lock now (`market` + margin + change); its index, or -1 when
 * every band starts at or above the minimum. A margin + change outside `rateFor`'s range is left to
 * the margin check (it cannot be posted anyway).
 */
export function bandBelowMinTrade(
  unit: AmountUnit,
  bands: readonly MinTradeBand[],
  methods: readonly MinTradeMethod[],
  market: Price,
  minAtomic: bigint,
): number {
  for (let i = 0; i < bands.length; i++) {
    const b = bands[i]!;
    for (const m of methods) {
      if (b.methodIds != null && !b.methodIds.includes(m.methodId)) continue;
      let rate: Price;
      try {
        rate = rateFor(market, b.marginBps + m.adjustBps);
      } catch {
        continue;
      }
      if (belowMinTrade(unit, BigInt(b.min), rate, minAtomic)) return i;
    }
  }
  return -1;
}
