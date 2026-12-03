/**
 * Owed fees (Revision 2026-10-29c, R41; Plan 3 "Fees", Plan 4 Task 12): a party who lost a dispute
 * with nothing in the escrow still owes the trade's 1% (`fees_owed` in the API). It is collected
 * from that account's next completed trades (`release`, `dispute-buyer`) through a figure fixed in
 * the signed terms, added to the trade's fee outputs (split like the 1%, `feeSplit`):
 *
 * - the debtor is the BUYER: `buyerFeeOwedAtomic` comes out of the buyer's proceeds;
 * - the debtor is the SELLER: the seller funds `sellerFeeOwedAtomic` on top (`escrowPlan`), which a
 *   completed trade pays to X2F's fee outputs and every refund returns to the seller.
 *
 * The owner's rule (Jess, 2 Dec 2026): a share of each later trade goes to the debt until it is
 * repaid. The share escalates with the debt's age (`fees_owed.created_at`): the first rate (50%) for
 * the first `stepDays` (7) days after the debt arises, the later rate (75%) from then on. All three
 * are owner settings (@x2f/staff FEE_OWED_RATE_DEFAULTS; the API's `owner_settings`). The rate is
 * chosen at take from the age of the debtor's oldest debt this trade collects (`feeOwedRateFor`),
 * pinned in the signed terms (`buyerFeeOwedRateBps` / `sellerFeeOwedRateBps`) and in the holds, so a
 * later change of the settings never makes a signed figure wrong. Trades stay allowed while a debt is
 * open. Lead defaults (2 Dec 2026):
 * - liens come first (`FEE_OWED_BEFORE_LIENS` false): the person owed is a user, X2F can wait; a lien
 *   at 100% leaves no room, so the owed fee waits until the lien is repaid;
 * - the buyer pays min(floor(proceeds × rate), the remaining debt, the room the buyer's proceeds
 *   still have after the lien) (together with a lien recovery, never more than `lienRecoveryCap`:
 *   the buyer's output keeps LIEN_BUYER_KEEPS_ATOMIC so the payout works);
 * - the seller funds min(floor(amount at take × rate), the remaining debt), and together with a
 *   seller lien recovery never more than the trade amount (`sellerLienRecoveryCap`), as seller lien
 *   recovery's `min(amount × rate, left)`; no floor (it is not an output of its own, so it can never
 *   be dust).
 *
 * `FEE_OWED_BEFORE_LIENS` is the one ordering switch: it decides only which figure is worked out
 * first. Every co-signer checks the combined limits, which hold in either order.
 */
import { lienRecoveryCap, sellerLienRecoveryCap } from './payouts.js';

/** Lead default (2 Dec 2026): a lien is collected before an owed fee. `true`: the owed fee first. */
export const FEE_OWED_BEFORE_LIENS: boolean = false;

/** The largest collection rate, 100% of the trade (basis points). The smallest is 1. */
export const FEE_OWED_RATE_MAX_BPS = 10_000;

/** Whether `x` is a collection rate in basis points (a whole number, 1..10000). */
export function isFeeOwedRateBps(x: unknown): x is number {
  return typeof x === 'number' && Number.isInteger(x) && x >= 1 && x <= FEE_OWED_RATE_MAX_BPS;
}

/** The owner's collection rates (Jess, 2 Dec 2026): the first rate, the later rate, and the debt age in days where it steps. */
export interface FeeOwedRates {
  firstRateBps: number;
  laterRateBps: number;
  stepDays: number;
}

const DAY_MS = 86_400_000;

/**
 * The rate a trade taken at `at` collects at, from the age of the debt it collects first (the
 * debtor's oldest open debt): `firstRateBps` while the debt is younger than `stepDays` whole days
 * (days 1 to 7 by default), `laterRateBps` from then on (day 8 on). A debt dated after `at` (clock
 * skew) counts as new.
 */
export function feeOwedRateFor(debtCreatedAt: Date, at: Date, r: FeeOwedRates): number {
  if (!isFeeOwedRateBps(r.firstRateBps) || !isFeeOwedRateBps(r.laterRateBps) || !Number.isInteger(r.stepDays) || r.stepDays < 0) throw new RangeError('bad owed fee rates');
  const age = at.getTime() - debtCreatedAt.getTime();
  if (!Number.isFinite(age)) throw new RangeError('bad owed fee date');
  return age < r.stepDays * DAY_MS ? r.firstRateBps : r.laterRateBps;
}

/** floor(basis × rate / 10000): the share of a trade one rate collects. */
export function feeOwedShare(basisAtomic: bigint, rateBps: number): bigint {
  nonNegative(basisAtomic, 'basis');
  if (!isFeeOwedRateBps(rateBps)) throw new RangeError('bad owed fee rate');
  return (basisAtomic * BigInt(rateBps)) / 10_000n;
}

const nonNegative = (x: unknown, what: string): bigint => {
  if (typeof x !== 'bigint' || x < 0n) throw new RangeError(`${what} must not be negative`);
  return x;
};

/**
 * The basis a lien's figure is worked out on (the buyer's proceeds, or the seller's amount at take)
 * once the owed fee is known: under fee-first it is reduced by the owed fee, under lien-first (the
 * default) it is the whole basis (the owed fee is worked out after the lien, on what is left).
 */
export function lienBasisAfterFeeOwed(basisAtomic: bigint, feeOwedAtomic: bigint, feeFirst: boolean = FEE_OWED_BEFORE_LIENS): bigint {
  nonNegative(basisAtomic, 'basis');
  nonNegative(feeOwedAtomic, 'owed fee');
  if (!feeFirst) return basisAtomic;
  return basisAtomic > feeOwedAtomic ? basisAtomic - feeOwedAtomic : 0n;
}

const min3 = (a: bigint, b: bigint, c: bigint): bigint => {
  const ab = a < b ? a : b;
  return ab < c ? ab : c;
};

/**
 * The owed fee a BUYER pays on this trade: min(floor(proceeds × rate), what is left of the debts, the
 * room the buyer's proceeds still have). The room is `lienRecoveryCap(proceeds)` less the lien
 * recovery when liens come first; the whole cap when the fee comes first (the lien is then worked
 * out on the rest).
 */
export function expectedBuyerFeeOwed(a: { proceedsAtomic: bigint; lienRecoveryAtomic: bigint; leftAtomic: bigint; rateBps: number; feeFirst?: boolean }): bigint {
  const proceeds = nonNegative(a.proceedsAtomic, 'proceeds');
  const rec = nonNegative(a.lienRecoveryAtomic, 'recovery');
  const left = nonNegative(a.leftAtomic, 'remainder');
  const share = feeOwedShare(proceeds, a.rateBps);
  const cap = lienRecoveryCap(proceeds);
  const taken = (a.feeFirst ?? FEE_OWED_BEFORE_LIENS) ? 0n : rec;
  const room = cap > taken ? cap - taken : 0n;
  return min3(share, left, room);
}

/**
 * The owed fee a SELLER funds on this trade: min(floor(amount at take × rate), what is left of the
 * debts, the trade amount at take less the seller's lien recovery when liens come first).
 */
export function expectedSellerFeeOwed(a: { takeAmountAtomic: bigint; sellerLienRecoveryAtomic: bigint; leftAtomic: bigint; rateBps: number; feeFirst?: boolean }): bigint {
  const take = nonNegative(a.takeAmountAtomic, 'amount');
  const rec = nonNegative(a.sellerLienRecoveryAtomic, 'recovery');
  const left = nonNegative(a.leftAtomic, 'remainder');
  const share = feeOwedShare(take, a.rateBps);
  const cap = sellerLienRecoveryCap(take);
  const taken = (a.feeFirst ?? FEE_OWED_BEFORE_LIENS) ? 0n : rec;
  const room = cap > taken ? cap - taken : 0n;
  return min3(share, left, room);
}

/**
 * The combined limits every co-signer applies, in either order: the buyer's lien recovery and owed
 * fee together at most `lienRecoveryCap` of the proceeds; the seller's together at most
 * `sellerLienRecoveryCap` of the amount. Throws RangeError otherwise.
 */
export function checkFeeOwed(a: { proceedsAtomic: bigint; takeAmountAtomic: bigint; lienRecoveryAtomic: bigint; sellerLienRecoveryAtomic: bigint; buyerFeeOwedAtomic: bigint; sellerFeeOwedAtomic: bigint }): void {
  const buyer = nonNegative(a.buyerFeeOwedAtomic, 'owed fee');
  const seller = nonNegative(a.sellerFeeOwedAtomic, 'owed fee');
  if (buyer > 0n && a.lienRecoveryAtomic + buyer > lienRecoveryCap(a.proceedsAtomic)) throw new RangeError('bad owed fee');
  if (seller > 0n && a.sellerLienRecoveryAtomic + seller > sellerLienRecoveryCap(a.takeAmountAtomic)) throw new RangeError('bad owed fee');
}

/**
 * The pinned rates of the signed terms (owner 2 Dec 2026), checked by everyone who accepts them (the
 * moderation service before signing, each device in `verifyAttestation`) from the terms alone: a figure carries a valid rate (1..10000) and is at most that rate's share
 * (`feeOwedShare`) of the take-time proceeds (buyer) or amount at take (seller). The exact figure
 * also depends on the remaining debt, which only the API knows: the debtor's device checks it is the
 * one it accepted, the moderation service that it is within its own record of the debt. Throws
 * RangeError otherwise.
 */
export function checkFeeOwedRates(a: {
  proceedsAtomic: bigint; takeAmountAtomic: bigint; buyerFeeOwedAtomic: bigint; sellerFeeOwedAtomic: bigint;
  buyerFeeOwedRateBps: number | undefined; sellerFeeOwedRateBps: number | undefined;
}): void {
  const buyer = nonNegative(a.buyerFeeOwedAtomic, 'owed fee');
  const seller = nonNegative(a.sellerFeeOwedAtomic, 'owed fee');
  if (buyer > 0n && (!isFeeOwedRateBps(a.buyerFeeOwedRateBps) || buyer > feeOwedShare(a.proceedsAtomic, a.buyerFeeOwedRateBps))) throw new RangeError('bad owed fee');
  if (seller > 0n && (!isFeeOwedRateBps(a.sellerFeeOwedRateBps) || seller > feeOwedShare(a.takeAmountAtomic, a.sellerFeeOwedRateBps))) throw new RangeError('bad owed fee');
}
