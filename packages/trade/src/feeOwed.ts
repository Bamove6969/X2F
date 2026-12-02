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
 * Lead defaults (2 Dec 2026, owner deciding; docs/lien-recovery.md "Owed fees"):
 * - liens come first (`FEE_OWED_BEFORE_LIENS` false): the person owed is a user, X2F can wait;
 * - the buyer pays the whole remaining debt, at most what the buyer's proceeds allow after the lien
 *   (together with a lien recovery, never more than `lienRecoveryCap`: the buyer's output keeps
 *   LIEN_BUYER_KEEPS_ATOMIC so the payout works);
 * - the seller funds min(the trade amount at take, the remaining debt), and together with a seller
 *   lien recovery never more than the trade amount (`sellerLienRecoveryCap`); no floor (it is not
 *   an output of its own, so it can never be dust).
 *
 * `FEE_OWED_BEFORE_LIENS` is the one ordering switch: it decides only which figure is worked out
 * first. Every co-signer checks the combined limits, which hold in either order.
 */
import { lienRecoveryCap, sellerLienRecoveryCap } from './payouts.js';

/** Lead default (2 Dec 2026): a lien is collected before an owed fee. `true`: the owed fee first. */
export const FEE_OWED_BEFORE_LIENS: boolean = false;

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

/**
 * The owed fee a BUYER pays on this trade: min(what is left of the debts, the room the buyer's
 * proceeds still have). The room is `lienRecoveryCap(proceeds)` less the lien recovery when liens come
 * first; the whole cap when the fee comes first (the lien is then worked out on the rest).
 */
export function expectedBuyerFeeOwed(a: { proceedsAtomic: bigint; lienRecoveryAtomic: bigint; leftAtomic: bigint; feeFirst?: boolean }): bigint {
  const proceeds = nonNegative(a.proceedsAtomic, 'proceeds');
  const rec = nonNegative(a.lienRecoveryAtomic, 'recovery');
  const left = nonNegative(a.leftAtomic, 'remainder');
  const cap = lienRecoveryCap(proceeds);
  const taken = (a.feeFirst ?? FEE_OWED_BEFORE_LIENS) ? 0n : rec;
  const room = cap > taken ? cap - taken : 0n;
  return left < room ? left : room;
}

/**
 * The owed fee a SELLER funds on this trade: min(what is left of the debts, the trade amount at take
 * less the seller's lien recovery when liens come first).
 */
export function expectedSellerFeeOwed(a: { takeAmountAtomic: bigint; sellerLienRecoveryAtomic: bigint; leftAtomic: bigint; feeFirst?: boolean }): bigint {
  const take = nonNegative(a.takeAmountAtomic, 'amount');
  const rec = nonNegative(a.sellerLienRecoveryAtomic, 'recovery');
  const left = nonNegative(a.leftAtomic, 'remainder');
  const cap = sellerLienRecoveryCap(take);
  const taken = (a.feeFirst ?? FEE_OWED_BEFORE_LIENS) ? 0n : rec;
  const room = cap > taken ? cap - taken : 0n;
  return left < room ? left : room;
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
