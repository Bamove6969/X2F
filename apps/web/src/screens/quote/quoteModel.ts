// The quote as BuyQuote and SellQuote show it (plan Task 18, spec 2.2 step 3). Kept free of React so
// the unit tests and the Playwright stubs share it. Every money figure comes from @x2f/trade (Task 1):
// the rate from offerRate, XMR for a fiat amount from atomicForFiat, the fiat total from fiatCents
// and what the seller locks from escrowPlan. This file only reads what the person typed and picks
// which of those results to show; it does no money maths of its own.
import {
  atomicForFiat,
  escrowPlan,
  fiatCents,
  formatXmr,
  formatXmrExact,
  offerRate,
  posterRole,
  rangeAllows,
  rateFor,
  tradeFiatLimits,
  type AmountUnit,
  type OfferRange,
  type Price,
  type Pricing,
} from '@x2f/trade';

/** The ad's side: a sell ad (the poster sells XMR, the taker buys: BuyQuote) or a buy ad (SellQuote). */
export type AdSide = 'sell' | 'buy';
export type Stage = 'starter' | 'building' | 'graduated';
export type OpensAt = 'building' | 'graduated';
export type Unit = 'fiat' | 'xmr';

/** The offer fields a quote reads (Task 4 `OfferCard`, plus the side and currency it was listed under). */
export interface QuoteOffer {
  id: string;
  side: AdSide;
  currency: string;
  /** Public fields only: the poster's Trade Tag (spec 6.1) and stage. */
  poster: { tradeTag: string; stage: Stage };
  pricing: Pricing;
  /**
   * The range in the unit the poster set (owner, 8 Nov): that pair is exact and is the one the take
   * checks (@x2f/trade rangeAllows); the other pair is the API's conversion at load time, or null,
   * and the quote never checks against it (review M1).
   */
  amountUnit: AmountUnit;
  minAtomic: bigint | null;
  maxAtomic: bigint | null;
  minFiatCents: bigint | null;
  maxFiatCents: bigint | null;
  minTrades: number;
  /** Set by the API for a signed-in viewer whose cap is below the offer's minimum (Revision 2026-10-24). */
  opensAt?: OpensAt;
  /** J-16: the method the person browsed by, the one the take sends; its price change over a band's price. */
  methodId: string;
  adjustBps: number;
  /**
   * J-16: the listed currency's bands offered with `methodId` (covered ranges in `amountUnit`'s minor
   * units); [] for an answer from before J-16, which the quote prices from `pricing` and the range.
   */
  tiers: QuoteTier[];
  /** The signed-in viewer's completed trades (the API's count, which the take picks the band by); null when unknown. */
  viewerTrades: number | null;
}

/** One band as the quote reads it (J-16, @x2f/trade Tier): both ends included, in `amountUnit`'s minor units. */
export interface QuoteTier {
  min: bigint;
  max: bigint;
  marginBps: number;
  minTrades: number | null;
}

/**
 * `GET /v1/price` for the offer's currency: the market price in the currency's minor units, the
 * currency's ISO 4217 exponent (how many decimals a minor unit is: 0 for JPY, 3 for KWD, 2 for
 * most; Revision 2026-10-20) and the same XMR in US-dollar cents.
 */
export interface MarketNow {
  centsPerXmr: bigint;
  exponent: number;
  usdCentsPerXmr: bigint | null;
  /** When the feed took this price (the route's `at`), for the bands card's "updated 14:05 UTC". */
  at?: string;
}

/**
 * The currency's exponent from the currency itself (Intl's ISO 4217 table), for showing an offer's
 * own fiat range while the feed is down (nothing quotes then: every offer is market ± %, owner Q1);
 * 2 for a code Intl does not know.
 */
export function currencyExponent(currency: string): number {
  try {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ?? 2;
  } catch {
    return 2;
  }
}

/** The exponent every fiat figure of this quote uses: the feed's when it is up, else the currency's own. */
export function quoteExponent(offer: Pick<QuoteOffer, 'currency'>, market: MarketNow | null): number {
  return market?.exponent ?? currencyExponent(offer.currency);
}

export type Quote =
  /** A market-priced offer while the feed is down or stale (Review Focus 5, spec 11.6). */
  | { kind: 'price-unavailable' }
  /** The viewer's starter-limits stage is below the offer's minimum (spec 2.3). */
  | { kind: 'opens-at'; stage: OpensAt }
  /** Nothing readable typed yet. */
  | { kind: 'enter'; rate: Price }
  | { kind: 'too-low'; rate: Price }
  /** Owner Jess, 2 Dec 2026: below X2F's minimum trade size (`GET /v1/site` `minTradeAtomic`); the take refuses it too. */
  | { kind: 'below-min'; rate: Price; minAtomic: bigint }
  | { kind: 'too-high'; rate: Price }
  | {
      kind: 'ok';
      rate: Price;
      /** The trade amount sent to take. */
      amountAtomic: bigint;
      /** The fiat total, exactly as Task 5 stores it at take (OD-5). */
      fiatCents: bigint;
      /** What a taking buyer receives: the whole amount (the taker pays no X2F fee). */
      receiveAtomic: bigint;
      /** What a taking seller locks in escrow (escrowPlan; on a buy ad that is the amount). */
      sellerFundsAtomic: bigint;
      /** The total's US-dollar value beside a non-USD trade (spec 11.6); null for USD or with no feed. */
      usdCents: bigint | null;
      /** The rate's US-dollar value per XMR beside a non-USD trade; null for USD or with no feed. */
      usdPerXmrCents: bigint | null;
      /** The range the take checks and the trade records: the band's (J-16), or the offer's own before J-16. */
      range: OfferRange;
    };

const XMR_DECIMALS = 12;

/**
 * What the person typed, in the currency's minor units (fiat, `exponent` places: cents for USD,
 * whole yen for JPY) or atomic units (XMR, 12 places); null unless it is a plain non-negative
 * decimal with at most that many places. Thousands commas and spaces are ignored.
 */
export function parseAmount(text: string, unit: Unit, exponent = 2): bigint | null {
  const t = text.replace(/[,\s]/g, '');
  const m = /^(\d{0,15})(?:\.(\d*))?$/.exec(t);
  if (!m) return null;
  const whole = m[1] ?? '';
  const frac = m[2] ?? '';
  if (whole === '' && frac === '') return null;
  const places = unit === 'xmr' ? XMR_DECIMALS : exponent;
  if (frac.length > places) return null;
  return BigInt(whole === '' ? '0' : whole) * 10n ** BigInt(places) + BigInt(frac.padEnd(places, '0') || '0');
}

/**
 * The quote for what the person typed. `minTradeAtomic` (owner 2 Dec 2026) is the site's minimum
 * trade size: an amount under it is `below-min` whatever the offer's own range says (the take
 * refuses it with `below-min-trade`); null or absent while it is not known (the take still checks).
 */
export function quote(i: { offer: QuoteOffer; market: MarketNow | null; text: string; unit: Unit; minTradeAtomic?: bigint | null }): Quote {
  const q = quoteInRange(i);
  const min = i.minTradeAtomic ?? null;
  if (min === null) return q;
  if (q.kind === 'ok' && q.amountAtomic < min) return { kind: 'below-min', rate: q.rate, minAtomic: min };
  // Under the offer's range too: the site's minimum is the one to say when it is the higher.
  if (q.kind === 'too-low') {
    const typed = parseAmount(i.text, i.unit, quoteExponent(i.offer, i.market));
    if (typed !== null && (i.unit === 'xmr' ? typed : atomicForFiat(typed, q.rate)) < min) return { kind: 'below-min', rate: q.rate, minAtomic: min };
  }
  return q;
}

function quoteInRange(i: { offer: QuoteOffer; market: MarketNow | null; text: string; unit: Unit }): Quote {
  const { offer, market, text, unit } = i;
  if (offer.opensAt !== undefined) return { kind: 'opens-at', stage: offer.opensAt };
  const rate = offerRate(offer.pricing, offer.currency, market ? { currency: offer.currency, centsPerXmr: market.centsPerXmr } : null);
  if (rate === null) return { kind: 'price-unavailable' };

  const typed = parseAmount(text, unit, quoteExponent(offer, market));
  if (typed === null || typed === 0n) return { kind: 'enter', rate };
  if (offer.tiers.length > 0 && market !== null) {
    const banded = inTier(offer, { currency: offer.currency, centsPerXmr: market.centsPerXmr }, typed, unit);
    if (banded !== null) return okQuote(offer, market, banded.rate, banded.amountAtomic, banded.range);
  }
  const range = quoteRange(offer);
  let amountAtomic = unit === 'fiat' ? atomicForFiat(typed, rate) : typed;
  // Fiat typed on an XMR range: the card shows each bound as its fiat total (rounded half up), and
  // flooring that total back to XMR can land a few atomic units outside. When the bound's own fiat
  // total is the figure typed, the bound itself is the amount (review M1).
  if (unit === 'fiat' && range.unit === 'xmr') {
    if (amountAtomic < range.min && fiatCents(range.min, rate) === typed) amountAtomic = range.min;
    if (amountAtomic > range.max && fiatCents(range.max, rate) === typed) amountAtomic = range.max;
  }
  if (amountAtomic === 0n) return { kind: 'too-low', rate };
  // The take's own check, in the poster's unit, at the rate now (review M1).
  const fits = rangeAllows(range, amountAtomic, rate);
  if (fits !== 'ok') return { kind: fits, rate };
  // J-16: inside the bands' envelope but in no band at its own price (the edge between two bands
  // priced apart): the take would refuse it, so it is not quoted.
  if (offer.tiers.length > 0) return { kind: 'too-high', rate };
  return okQuote(offer, market, rate, amountAtomic, range);
}

/**
 * The band a typed amount trades in (J-16, as the API's take: @x2f/trade pickTier): of the bands
 * offered with the method, those holding it at their own price (market + band margin + method
 * change), of those the ones whose rule the viewer meets (all of them when none: the take then
 * refuses `not-enough-trades`, worded by takeErrors), the best for the taker: a sell ad's lowest
 * margin, a buy ad's highest, the first on a tie. Null when no band holds it.
 */
function inTier(offer: QuoteOffer, market: Price, typed: bigint, unit: Unit): { rate: Price; amountAtomic: bigint; range: OfferRange } | null {
  const holding: { tier: QuoteTier; rate: Price; amountAtomic: bigint; range: OfferRange }[] = [];
  for (const tier of offer.tiers) {
    let rate: Price;
    try {
      rate = rateFor(market, tier.marginBps + offer.adjustBps);
    } catch {
      continue;
    }
    let amountAtomic = unit === 'fiat' ? atomicForFiat(typed, rate) : typed;
    const range: OfferRange = { unit: offer.amountUnit, min: tier.min, max: tier.max };
    // As for the offer's own range (review M1): fiat typed on an XMR band whose bound totals exactly that is the bound.
    if (unit === 'fiat' && range.unit === 'xmr') {
      if (amountAtomic < range.min && fiatCents(range.min, rate) === typed) amountAtomic = range.min;
      if (amountAtomic > range.max && fiatCents(range.max, rate) === typed) amountAtomic = range.max;
    }
    if (amountAtomic > 0n && rangeAllows(range, amountAtomic, rate) === 'ok') holding.push({ tier, rate, amountAtomic, range });
  }
  if (holding.length === 0) return null;
  const done = offer.viewerTrades ?? 0;
  const open = holding.filter((h) => (h.tier.minTrades ?? 0) <= done);
  const pool = open.length > 0 ? open : holding;
  let best = pool[0]!;
  for (const h of pool) if (offer.side === 'buy' ? h.tier.marginBps > best.tier.marginBps : h.tier.marginBps < best.tier.marginBps) best = h;
  return best;
}

function okQuote(offer: QuoteOffer, market: MarketNow | null, rate: Price, amountAtomic: bigint, range: OfferRange): Quote {
  const total = fiatCents(amountAtomic, rate);
  // The US-dollar figures are the trade's own figures (at the offer's rate, the margin
  // included) converted at the exchange rate the feed implies, usdCentsPerXmr / centsPerXmr: never
  // the raw market XMR/USD, which would leave out the margin (Task 18 review, item 3).
  const toUsd = offer.currency !== 'USD' && market?.usdCentsPerXmr != null ? (cents: bigint) => mulDivHalfUp(cents, market.usdCentsPerXmr!, market.centsPerXmr) : null;
  return {
    kind: 'ok',
    rate,
    amountAtomic,
    fiatCents: total,
    receiveAtomic: amountAtomic,
    sellerFundsAtomic: escrowPlan({ amountAtomic, poster: posterRole(offer.side) }).sellerFundsAtomic,
    usdCents: toUsd ? toUsd(total) : null,
    usdPerXmrCents: toUsd ? toUsd(rate.centsPerXmr) : null,
    range,
  };
}

/** a * b / d, rounded half up (bigint only; the same rounding as the rest of the quote). */
function mulDivHalfUp(a: bigint, b: bigint, d: bigint): bigint {
  return (a * b + d / 2n) / d;
}

/**
 * The XMR figure as shown: exactly what is sent. The board's 6 places, and more (up to all 12) only
 * when the amount has non-zero digits past the sixth, so 1.0000009 typed on SellQuote is never
 * shown as "1.000000" (Task 18 review, item 5). The rule is @x2f/trade formatXmrExact, which every
 * figure the user must send uses.
 */
export const xmrText = formatXmrExact;

/** The site's minimum trade size as words: "0.004 XMR" (no trailing zeros). */
export function minTradeXmr(atomic: bigint): string {
  return `${formatXmrExact(atomic).replace(/\.?0+$/, '')} XMR`;
}

/**
 * Minor units as a currency string with `exponent` decimals: 41250n USD → "$412.50", 41250n JPY
 * (exponent 0) → "¥41,250", 1234n KWD (3) → "KWD 1.234". Exact for any bigint: the whole part is
 * formatted as a bigint and the fraction written in by hand (@x2f/trade formatFiat does the same
 * for 2 decimals).
 */
export function formatMinor(minor: bigint, currency: string, exponent: number): string {
  const unit = 10n ** BigInt(exponent);
  const whole = minor / unit;
  const frac = (minor % unit).toString().padStart(exponent, '0');
  const nf = new Intl.NumberFormat('en-US', { style: 'currency', currency, minimumFractionDigits: exponent, maximumFractionDigits: exponent });
  return nf
    .formatToParts(whole)
    .map((p) => (p.type === 'fraction' ? frac : p.value))
    .join('');
}

/** Money with no fraction shown when it is zero: the board's "$50 to $1,500". */
export function fiatWhole(minor: bigint, currency: string, exponent = 2): string {
  const s = formatMinor(minor, currency, exponent);
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- exponent is a number (currency minor-unit digits), not text
  return exponent > 0 && minor % 10n ** BigInt(exponent) === 0n ? s.replace(new RegExp(`\\.0{${exponent}}(?=\\D*$)`), '') : s;
}

/** The currency's sign for the amount box ("$" on the board). */
export function currencySign(currency: string): string {
  return formatMinor(0n, currency, 0).replace(/[\d.,\s-]/g, '');
}

/**
 * The text Max puts in the amount box for `fiatMinorMax`: the minor units as a plain decimal with
 * `exponent` places, or the XMR that buys at most that much at `rate` (atomicForFiat floors,
 * formatXmr truncates).
 */
export function amountText(fiatMinorMax: bigint, unit: Unit, rate: Price, exponent = 2): string {
  if (unit === 'fiat') {
    const u = 10n ** BigInt(exponent);
    return exponent === 0 ? `${fiatMinorMax}` : `${fiatMinorMax / u}.${(fiatMinorMax % u).toString().padStart(exponent, '0')}`;
  }
  return formatXmr(atomicForFiat(fiatMinorMax, rate));
}

/** The poster's own range, exact (the pair `amountUnit` names; the offer parser checked it is there). */
export function quoteRange(o: Pick<QuoteOffer, 'amountUnit' | 'minAtomic' | 'maxAtomic' | 'minFiatCents' | 'maxFiatCents'>): OfferRange {
  return o.amountUnit === 'xmr' ? { unit: 'xmr', min: o.minAtomic!, max: o.maxAtomic! } : { unit: 'fiat', min: o.minFiatCents!, max: o.maxFiatCents! };
}

/** The range as the help line says it, in the poster's unit: "$50" and "$1,500", or "0.100000 XMR". */
export function rangeText(o: QuoteOffer, exponent: number): { min: string; max: string } {
  const r = quoteRange(o);
  if (r.unit === 'xmr') return { min: `${xmrText(r.min)} XMR`, max: `${xmrText(r.max)} XMR` };
  return { min: fiatWhole(r.min, o.currency, exponent), max: fiatWhole(r.max, o.currency, exponent) };
}

/** What Max puts in the box in `unit`: an amount the quote passes at `rate`, the offer's maximum or just under it. */
export function maxText(o: QuoteOffer, unit: Unit, rate: Price, exponent: number): string {
  const r = quoteRange(o);
  if (r.unit === 'fiat') return amountText(r.max, unit, rate, exponent);
  return unit === 'xmr' ? xmrText(r.max) : amountText(fiatCents(r.max, rate), 'fiat', rate, exponent);
}

/**
 * The fiat maximum the trade records at `rate` (@x2f/trade tradeFiatLimits), for the trade room's
 * deal: of `range`, the band the quote picked (J-16: the take records the band's limits), else the offer's.
 */
export function dealMaxFiat(o: QuoteOffer, rate: Price, range: OfferRange = quoteRange(o)): bigint {
  return tradeFiatLimits(range, rate).maxFiatCents;
}

export const STAGE_NAMES: Record<Stage, string> = { starter: 'Starter', building: 'Building', graduated: 'Graduated' };

/**
 * The quote for an offer card's Trade (Tasks 16 and 17 navigate here): `/buy/<method>/<offer>` for
 * a sell ad (BuyQuote), `/sell/<method>/<offer>` for a buy ad (SellQuote).
 */
export function quotePath(adSide: AdSide, methodId: string, offerId: string, currency: string): string {
  const viewer = adSide === 'sell' ? 'buy' : 'sell';
  return `/${viewer}/${encodeURIComponent(methodId)}/${encodeURIComponent(offerId)}?${new URLSearchParams({ currency })}`;
}
