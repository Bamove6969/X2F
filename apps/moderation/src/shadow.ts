import { apply, isAttestedTerms, MAX_CONFIRM_WINDOW_MIN, newTrade, TradeRuleError, type AttestedTerms, type By, type Trade, type TradeEvent } from '@x2f/trade';

/**
 * The moderation service's shadow Trade (Plan 3 Task 10): its own copy of the trade, built from the
 * deal it attested and fed ONLY by its own chain watcher (setup-done, chain, settled) and by
 * signals it opened itself (trade.paid, trade.extend, trade.refund-request, trade.cancel), through
 * the same pure `apply` the API uses, on this service's clock. The seller-cancel refund guard reads
 * payBy, paidAt and the shadow's own settling from here, never from the API: a lying API can delay
 * a refund, never cause one.
 *
 * Fields the attested deal does not carry are filled so they can never loosen a rule: the offer's
 * minimum (1 minor unit: only growth reads the limits, and it reads the maximum), the confirm window
 * (the longest the machine allows, MAX_CONFIRM_WINDOW_MIN; only disputes after paid read it), placeholder ids. The trade's code is the
 * real one.
 *
 * The time to pay is the trade's own, from the attested terms (`terms.payWindowMin`, the payment
 * method's, fixed at take, owner p9-6), never the machine's default TIMERS.payMin: for a method
 * whose time to pay is longer (bank transfers 3 h, cash by mail 24 h) a lying API cannot get this
 * service to co-sign the seller's refund after 90 minutes while the buyer is still inside their
 * window. The API fills it from the trade record and refuses an attestation whose value differs
 * (409 terms-mismatch); the trader apps check it against the trade view they were shown.
 *
 * Deploy note: an attestation signed before `payWindowMin` joined the terms, or before the deal's
 * `methodId` and `instructionsSha256` came back (instr-hash, Task 34 review I1 restored for flex
 * offers), lacks those keys, so isAttestedTerms refuses it everywhere: the work item is skipped as
 * BadTerms, the API answers 400 bad-attestation, the moderator party refuses its stored terms,
 * newShadow below builds no shadow (so no refund is co-signed), and a trader app holding one stops
 * the trade (participants-mismatch, kept). This is pre-launch
 * with no real trades, so there is nothing to migrate.
 */
export function newShadow(code: string, terms: AttestedTerms, takenAt: Date): Trade {
  const d = terms.deal;
  // Never the machine's default for terms without the trade's own time to pay (signed before it
  // joined the terms): newTrade would fill in TIMERS.payMin. Refused instead; no shadow, no refund.
  if (!isAttestedTerms(terms)) throw new RangeError('shadow: bad attested terms');
  return newTrade(
    {
      code,
      offerId: 'shadow',
      poster: d.poster,
      sellerId: 'seller',
      buyerId: 'buyer',
      methodId: 'shadow',
      amountAtomic: BigInt(d.takeAmountAtomic),
      lockedRate: { currency: d.currency, centsPerXmr: BigInt(d.centsPerXmr) },
      confirmWindowMin: MAX_CONFIRM_WINDOW_MIN,
      payWindowMin: terms.payWindowMin,
      minFiatCents: 1n,
      maxFiatCents: BigInt(d.maxFiatCents),
      // Owner 27 Nov 2026: a selling debtor's extra is part of what the escrow must hold (signed terms only).
      ...(terms.sellerLienRecovery !== undefined ? { sellerLienRecoveryAtomic: BigInt(terms.sellerLienRecovery.amountAtomic) } : {}),
      // Owed fees: the seller's is part of what the escrow must hold too (signed terms only).
      ...(terms.sellerFeeOwedAtomic !== undefined ? { sellerFeeOwedAtomic: BigInt(terms.sellerFeeOwedAtomic) } : {}),
    },
    takenAt,
  );
}

/** Applies one event; the rule code instead of the next trade when the machine refuses it. */
export function applyShadow(t: Trade, e: TradeEvent, by: By, now: Date): { trade: Trade; refused: null } | { trade: Trade; refused: string } {
  try {
    return { trade: apply(t, e, by, now), refused: null };
  } catch (err) {
    if (err instanceof TradeRuleError) return { trade: t, refused: err.code };
    if (err instanceof RangeError) return { trade: t, refused: 'bad-event' };
    throw err;
  }
}

/** JSON with bigints and Dates tagged (`{ $bigint }`, `{ $date }`), for the desk record. */
export function toJson(v: unknown): unknown {
  if (typeof v === 'bigint') return { $bigint: v.toString() };
  if (v instanceof Date) return { $date: v.toISOString() };
  if (Array.isArray(v)) return v.map(toJson);
  if (v !== null && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, toJson(x)]));
  return v;
}

const BIGINT = /^-?(0|[1-9]\d{0,40})$/;

export function fromJson(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(fromJson);
  if (v !== null && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    const keys = Object.keys(o);
    if (keys.length === 1 && typeof o.$bigint === 'string') {
      if (!BIGINT.test(o.$bigint)) throw new RangeError('bad desk record');
      return BigInt(o.$bigint);
    }
    if (keys.length === 1 && typeof o.$date === 'string') {
      const d = new Date(o.$date);
      if (Number.isNaN(d.getTime())) throw new RangeError('bad desk record');
      return d;
    }
    return Object.fromEntries(keys.map((k) => [k, fromJson(o[k])]));
  }
  return v;
}
