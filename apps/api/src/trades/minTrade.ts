import { MIN_TRADE_DEFAULT_ATOMIC, bandBelowMinTrade, minTradeAllowed, type AmountUnit, type MinTradeBand, type MinTradeMethod } from '@x2f/trade';
import type { Queryable } from '../db/pool.js';
import { ApiError } from '../errors.js';
import type { MarketPrices } from '../price/market.js';

/**
 * The minimum trade size (owner Jess, 2 Dec 2026; migration 997, `settings.min_trade_atomic`, the
 * owner's setting on the staff site). The rules, all in XMR atomic units at the rate a take would
 * lock now (market + band margin + method change; @x2f/trade minTrade.ts):
 *
 * - Posting an offer (POST /v1/offers): every band of every currency must start at or above the
 *   minimum with every method it is offered with, else 409 `below-min-trade` `{ minAtomic }`. An
 *   XMR band needs no price. A fiat band in a currency with no market price now cannot be judged
 *   and is not refused here (lead default: the launch cap already fails closed for every currency
 *   but US dollars, which it judges without a price, and the minimum must not take that away); the
 *   take checks every trade's own amount, and the lists hide a band that cannot reach the minimum
 *   once the price is back.
 * - Relisting one (PATCH status live, My offers' Turn on, Away off): the same check. There is no
 *   other way to edit an offer's bands: they are written once at post.
 * - Taking (POST /v1/offers/:id/take): the trade's amount must be at least the minimum (409
 *   `below-min-trade`), whatever the offer says. This is what holds for an offer posted before the
 *   minimum (or before it was raised) or whose fiat band has drifted below it with the price.
 * - Lists (GET /v1/offers, /v1/offers/:id): a band that can never reach the minimum (its top is
 *   below it at its own rate) is left off a card, and an offer with no band left is not listed,
 *   as a band above a poster's limit is (offers/routes.ts toCard). Offers are never changed or removed.
 *
 * A team member's trade-size band (team/limits.ts, J-20) is a further limit on top of this one: a
 * member's post, relist and take pass the same checks as the owner's.
 */

/** The owner's minimum now, atomic units; the default when the row is missing or out of bounds (fail safe: never 0). */
export async function readMinTradeAtomic(q: Queryable): Promise<bigint> {
  const { rows } = await q.query<{ v: string }>('select min_trade_atomic::text as v from settings where id = 1');
  const raw = rows[0]?.v;
  const v = raw !== undefined && /^\d{1,20}$/.test(raw) ? BigInt(raw) : null;
  return v !== null && minTradeAllowed(v) ? v : MIN_TRADE_DEFAULT_ATOMIC;
}

/** 409 `below-min-trade` with the minimum (a decimal string, atomic units). */
export function belowMinTradeError(minAtomic: bigint): ApiError {
  return new ApiError(409, 'below-min-trade', { minAtomic: minAtomic.toString() });
}

export type MinTradeRefusal = 'below-min-trade';

/** One currency of an offer as offers/routes.ts `Flex` carries it, and the methods it is offered with. */
export interface MinTradeCurrency {
  currency: string;
  tiers: readonly MinTradeBand[];
}
export interface MinTradeOfferMethod extends MinTradeMethod {
  /** The offer currencies this method is offered in. */
  currencies: readonly string[];
}

/**
 * Whether an offer's bands may go live under the minimum (see the header): 'below-min-trade' when
 * any band starts below it (an XMR band by its own start; a fiat band at each method's rate now, in
 * a currency with a market price), else null.
 */
export function offerMinTradeRefusal(
  unit: AmountUnit,
  currencies: readonly MinTradeCurrency[],
  methods: readonly MinTradeOfferMethod[],
  prices: Pick<MarketPrices, 'current'>,
  minAtomic: bigint,
): MinTradeRefusal | null {
  for (const c of currencies) {
    // An XMR band's start is its own size: no price needed.
    if (unit === 'xmr') {
      if (c.tiers.some((t) => BigInt(t.min) < minAtomic)) return 'below-min-trade';
      continue;
    }
    const market = prices.current(c.currency);
    if (market === null) continue;
    const offered = methods.filter((m) => m.currencies.includes(c.currency));
    if (bandBelowMinTrade(unit, c.tiers, offered, market, minAtomic) !== -1) return 'below-min-trade';
  }
  return null;
}

/** Throws the refusal `offerMinTradeRefusal` gave (nothing for null). */
export function throwMinTradeRefusal(refused: MinTradeRefusal | null, minAtomic: bigint): void {
  if (refused === 'below-min-trade') throw belowMinTradeError(minAtomic);
}
