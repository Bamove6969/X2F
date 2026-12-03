/**
 * Who gets what when a trade settles (spec 11.1, owner decision 2026-10-20).
 *
 * Every party derives the same list from the same trade facts and the escrow's
 * observed balance, taken only when balance == unlocked, so the payouts sweep
 * the whole escrow (Plan 1: no change output). Index 0 is always the party
 * receiving the trade's XMR. Who pays the payout's network fee (owner, 16 Nov:
 * "paid by the person who is set to receive it ... We should also pay for our
 * fees"): the payout's network fee is shared by its receiving outputs, one
 * equal share per output. On a completed trade (release, dispute-buyer) the
 * buyer's output and the X2F fee output are marked `bearsNetworkFee` and each
 * pays its share as wallet2 splits it (@x2f/core `networkFeeShares`: any odd
 * atomic unit off the buyer's), so the fee output is feeFor(amount) before its
 * share of the network fee; a surplus returned to the seller pays none of it. A refund's one
 * output to the seller is unmarked and bears all of it, as before.
 *
 * Extra XMR: a trade funded above its amount before "I've paid" grows, once releasable, to the
 * funded amount within the offer's limits (the state machine does that, so the
 * amount here is already the grown one). Whatever is left above
 * sellerFundsAtomic (dust, above the offer maximum, or after "I've paid") goes
 * back to the seller. Every refund or cancel pays everything to the seller.
 * A moderator's ruling pays by the `dispute-buyer` / `dispute-seller` sets
 * (Plan 4 Task 15; owner g63, 7 Nov: the poster pays the 1% only when the trade completes).
 */
import { networkFeeShares } from '@x2f/core';
import { MAX_NETWORK_FEE, type Payout } from '@x2f/escrow';
import type { AttestedTerms } from './attestation.js';
import { checkFeeOwed } from './feeOwed.js';
import { escrowPlan } from './money.js';

export type SettleKind = 'release' | 'mutual-cancel' | 'buyer-cancel' | 'auto-refund' | 'lapse-refund';

export const SETTLE_KINDS: readonly SettleKind[] = ['release', 'mutual-cancel', 'buyer-cancel', 'auto-refund', 'lapse-refund'];

/**
 * A moderator-built set for a published ruling (Plan 4 Tasks 13-15; owner g63, 7 Nov, replacing
 * Revision 2026-10-29c's "a settled dispute pays the 1%"):
 * - 'dispute-buyer': the ruling moves the trade forward, so it completes and the poster pays the
 *   1%: the release (buyer first, then the exact fee, any surplus to the seller);
 * - 'dispute-seller': a full reversal (all funds back to the original parties), so no fee: the
 *   whole balance to the seller, whoever posted (the site pays the moderator itself).
 * Which outcomes charge the fee, including appeals and liens, is `rulingFee` in @x2f/staff.
 * Kept apart from SettleKind: no trader route settles these, only the moderator builds them.
 */
export type RulingKind = 'dispute-buyer' | 'dispute-seller';

/** Plan 4 Task 14 (R-M2): the kinds a ruling's own payout is reported and recorded as. */
export const RULING_KINDS: readonly RulingKind[] = ['dispute-buyer', 'dispute-seller'];
export const isRulingKind = (k: unknown): k is RulingKind => k === 'dispute-buyer' || k === 'dispute-seller';

/**
 * Why a trade ended `refunded`, recorded on the trade when the refund is seen on chain (Plan 3
 * Revision 2026-10-29; API migration 990 `trades.refund_reason`): 'no-show' the seller's cancel
 * after the time to pay (`auto-refund`), 'buyer-cancel' and 'mutual-cancel' the cancels, 'lapse'
 * the funding time running out (`lapse-refund`), 'ruling' a dispute decision's refund to the seller
 * (`dispute-seller`). A record only: it never changes what is paid or to whom.
 */
export type RefundReason = 'no-show' | 'buyer-cancel' | 'mutual-cancel' | 'ruling' | 'lapse';

export const REFUND_REASONS: readonly RefundReason[] = ['no-show', 'buyer-cancel', 'mutual-cancel', 'ruling', 'lapse'];

/** The refund reason a settlement of `kind` records, or null for one that is not a refund (a release, the buyer's ruling). */
export function refundReasonFor(kind: SettleKind | RulingKind): RefundReason | null {
  switch (kind) {
    case 'auto-refund':
      return 'no-show';
    case 'buyer-cancel':
      return 'buyer-cancel';
    case 'mutual-cancel':
      return 'mutual-cancel';
    case 'lapse-refund':
      return 'lapse';
    case 'dispute-seller':
      return 'ruling';
    default:
      return null;
  }
}

export interface PayoutFacts {
  kind: SettleKind | RulingKind;
  amountAtomic: bigint;
  feeAtomic: bigint;
  poster: 'seller' | 'buyer';
  sellerFundsAtomic: bigint;
  /** The escrow's whole balance, read only while balance == unlocked. */
  balanceAtomic: bigint;
  buyerPayout: string;
  sellerRefund: string;
  /** X2F's watch-only fee wallet (wallet 1; its spend key stays offline): half the 1%, the odd unit included. */
  feeWallet: string;
  /** X2F's hot payroll wallet (wallet 2; pays staff at clock-out): the other half of the 1% (`feeSplit`). */
  payrollWallet: string;
  /**
   * Lien recovery from the attested terms (`AttestedTerms.lienRecovery`; docs/lien-recovery.md):
   * paid to the creditor out of the buyer's proceeds on a completed trade only. Absent: none.
   * Network fee (review M5 plan, done 27 Nov 2026 with the seller's recovery): the creditor's output
   * is a receiving output, so it is marked `bearsNetworkFee` and pays its own equal share (the owner's
   * rule: each receiver pays its own share), never the buyer for it. Safe: a recovery is at least
   * LIEN_RECOVERY_MIN_ATOMIC = MAX_NETWORK_FEE, more than any share. The ledger keeps the gross figure;
   * `feeWalletNetworkFee` takes the recovery outputs into the bearer list.
   */
  lienRecovery?: { address: string; amountAtomic: bigint };
  /**
   * Seller lien recovery from the attested terms (`AttestedTerms.sellerLienRecovery`; owner 27 Nov
   * 2026, docs/lien-recovery.md "Debtor is the seller"): the seller funded it on top of
   * amount + fee (`sellerFundsAtomic` includes it, `escrowPlan`). A completed trade pays it to the
   * creditor as its own output; every refund and a full reversal return it to the seller with the
   * rest of the balance. Network fee: as the buyer's recovery, the creditor's output is marked
   * `bearsNetworkFee` and pays its own share.
   */
  sellerLienRecovery?: { address: string; amountAtomic: bigint };
  /**
   * Owed fee the BUYER pays on this trade (feeOwed.ts; the attested terms' `buyerFeeOwedAtomic`):
   * on a completed trade it comes out of the buyer's proceeds and is added to X2F's fee outputs
   * (split like the 1%). Absent or 0: none.
   */
  buyerFeeOwedAtomic?: bigint;
  /**
   * Owed fee the SELLER funded on top (`escrowPlan`; the attested terms' `sellerFeeOwedAtomic`): a
   * completed trade adds it to X2F's fee outputs; every refund and a full reversal return it to the
   * seller with the rest of the balance. Absent or 0: none.
   */
  sellerFeeOwedAtomic?: bigint;
}

/**
 * Owner, 26 Nov 2026: the 1% is paid as two outputs, half to the watch-only fee wallet (wallet 1)
 * and half to the hot payroll wallet (wallet 2) that pays staff at clock-out. The fee wallet gets the
 * odd atomic unit. A half of zero (a 1-unit fee) is no output at all (`out` drops it).
 */
export function feeSplit(feeAtomic: bigint): { feeWalletAtomic: bigint; payrollAtomic: bigint } {
  if (typeof feeAtomic !== 'bigint' || feeAtomic < 0n) throw new RangeError('fee must not be negative');
  const payrollAtomic = feeAtomic / 2n;
  return { feeWalletAtomic: feeAtomic - payrollAtomic, payrollAtomic };
}

/** The fee wallet's and the payroll wallet's outputs of a completed trade's 1%, both bearing their share of the network fee. */
function feeOutputs(feeAtomic: bigint, feeWallet: string, payrollWallet: string): Payout[] {
  const { feeWalletAtomic, payrollAtomic } = feeSplit(feeAtomic);
  return [
    { address: feeWallet, amountAtomic: feeWalletAtomic, bearsNetworkFee: true },
    { address: payrollWallet, amountAtomic: payrollAtomic, bearsNetworkFee: true },
  ];
}

function out(list: Payout[]): Payout[] {
  const kept = list.filter((p) => p.amountAtomic !== 0n);
  if (kept.length === 0) throw new RangeError('nothing-to-pay');
  return kept;
}

/**
 * Lien recovery limits (review B1, B3; docs/lien-recovery.md). Each is one constant, so an owner
 * answer changes one line.
 *
 * Q1 (owner, 26 Nov 2026, answering OQ1: "100% of their earnings are pulled until they pay back in
 * full"): the largest share of the buyer's proceeds any recovery may take, in basis points, whatever
 * rate a lien carries: 100%, less only what the buyer's output must keep for the payout to work
 * (LIEN_BUYER_KEEPS_ATOMIC). Every co-signer and the moderation gate refuse more from the signed
 * terms alone. A rate other than the 100% default (only ever lower) needs a senior moderator's key
 * tap that the moderation service itself verifies (apps/moderation lienRecovery.ts).
 */
export const LIEN_RECOVERY_MAX_BPS = 10_000;
/** The owner's default rate (rule 3; owner 26 Nov 2026): 100% of the debtor's proceeds. */
export const LIEN_DEFAULT_RATE_BPS = 10_000;
/**
 * Q1 margin: what the buyer's output keeps above the largest network fee: 1 atomic unit.
 *
 * Why not 0, and why no longer 0.01 XMR (owner 26 Nov 2026: 100%). The 17 Nov provisional answer
 * kept 0.01 XMR so the buyer kept 0.01 XMR net; that was a policy choice, not a technical one, and
 * the owner's 100% replaces it. What stays is what the payout set needs to work:
 * - the buyer's output must stay in the set: it is index 0 (the party receiving the trade's XMR,
 *   which every co-signer, sweepMinimums and the landed/key proofs rely on) and the first network-fee
 *   bearer, so `feeWalletNetworkFee` (X2F pays everything but the buyer's share) holds only while it
 *   exists; an output of 0 would be dropped by `out`, and X2F's outputs would bear the whole fee;
 * - it bears its wallet2 share of the network fee, at most MAX_NETWORK_FEE, and wallet2 cannot take a
 *   fee share off an output that is not larger than it; and the key proofs (party.ts keyProof, review
 *   N-m1) require every payout to receive more than 0 after its share.
 * So the buyer's output keeps MAX_NETWORK_FEE + 1: whatever the fee, it pays its share and receives
 * at least 1 atomic unit, and every remaining atomic unit of the proceeds can go to the creditor.
 */
export const LIEN_BUYER_MARGIN_ATOMIC = 1n;
/**
 * Review B3 and Q1: what the buyer's output always keeps after a recovery: the largest network fee a
 * release may take from it (index 0 bears it, `MAX_NETWORK_FEE`) plus the 1-unit margin, so its
 * output stays in the set and is always larger than its share of the fee.
 */
export const LIEN_BUYER_KEEPS_ATOMIC = MAX_NETWORK_FEE + LIEN_BUYER_MARGIN_ATOMIC;
/**
 * Q5: the smallest recovery a trade pays the creditor, 0.01 XMR. A smaller one (a small trade, or the
 * lien's last remainder) is not paid: the remainder carries forward to a trade that can pay it.
 */
export const LIEN_RECOVERY_MIN_ATOMIC = 10_000_000_000n;

const isRateBps = (bps: unknown): bps is number => typeof bps === 'number' && Number.isSafeInteger(bps) && bps >= 1 && bps <= LIEN_RECOVERY_MAX_BPS;

/**
 * The most one trade may recover from `proceedsAtomic` (the buyer's share of a release):
 * LIEN_RECOVERY_MAX_BPS of it (100%), rounded down, reduced so the buyer keeps
 * LIEN_BUYER_KEEPS_ATOMIC; 0 when nothing fits.
 */
export function lienRecoveryCap(proceedsAtomic: bigint): bigint {
  if (typeof proceedsAtomic !== 'bigint' || proceedsAtomic <= LIEN_BUYER_KEEPS_ATOMIC) return 0n;
  const byRate = (proceedsAtomic * BigInt(LIEN_RECOVERY_MAX_BPS)) / 10_000n;
  const keep = proceedsAtomic - LIEN_BUYER_KEEPS_ATOMIC;
  return byRate < keep ? byRate : keep;
}

/**
 * The exact recovery one trade pays (review B1: the API reserves it, the moderation service signs any
 * figure from the minimum up to this one, the buyer's quote shows it): `min(floor(proceeds × rate / 10000), left, cap)`, where
 * `left` is what is owed less what is already recovered or signed into other trades' terms, and the cap
 * is `lienRecoveryCap`; 0 when that is below LIEN_RECOVERY_MIN_ATOMIC (Q5: carried forward). Throws
 * RangeError on a rate outside 1..LIEN_RECOVERY_MAX_BPS or a negative figure.
 */
export function expectedRecovery(a: { proceedsAtomic: bigint; rateBps: number; leftAtomic: bigint }): bigint {
  if (typeof a.proceedsAtomic !== 'bigint' || a.proceedsAtomic < 0n) throw new RangeError('proceeds must not be negative');
  if (typeof a.leftAtomic !== 'bigint' || a.leftAtomic < 0n) throw new RangeError('remainder must not be negative');
  if (!isRateBps(a.rateBps)) throw new RangeError('bad rate');
  let r = (a.proceedsAtomic * BigInt(a.rateBps)) / 10_000n;
  if (a.leftAtomic < r) r = a.leftAtomic;
  const cap = lienRecoveryCap(a.proceedsAtomic);
  if (cap < r) r = cap;
  return r >= LIEN_RECOVERY_MIN_ATOMIC ? r : 0n;
}

/**
 * Seller lien recovery (owner 27 Nov 2026: "Extra XMR on each sale ... goes to the person owed until
 * it's paid off"; earlier: "100% of their earnings are pulled"): a selling debtor's earnings are the
 * trade amount, paid to them in fiat off-platform, so nothing can be withheld from a payout; the
 * seller funds the recovery on top instead. The most one sale may recover: LIEN_RECOVERY_MAX_BPS
 * (100%) of the trade amount at take, rounded down. Unlike the buyer's cap nothing is kept back:
 * the extra is its own output, never taken from another one.
 */
export function sellerLienRecoveryCap(takeAmountAtomic: bigint): bigint {
  if (typeof takeAmountAtomic !== 'bigint' || takeAmountAtomic <= 0n) return 0n;
  return (takeAmountAtomic * BigInt(LIEN_RECOVERY_MAX_BPS)) / 10_000n;
}

/**
 * The exact extra a selling debtor funds (the API reserves it, the moderation service signs any
 * figure from the minimum up to this one, the seller's quote or accepted sheet shows it): `min(floor(take × rate / 10000),
 * left)`, 0 when that is below LIEN_RECOVERY_MIN_ATOMIC (Q5: carried forward). `take` is the trade
 * amount at take; a trade that grows later keeps the figure it was signed with. Throws RangeError on
 * a rate outside 1..LIEN_RECOVERY_MAX_BPS or a negative figure.
 */
export function expectedSellerRecovery(a: { takeAmountAtomic: bigint; rateBps: number; leftAtomic: bigint }): bigint {
  if (typeof a.takeAmountAtomic !== 'bigint' || a.takeAmountAtomic < 0n) throw new RangeError('amount must not be negative');
  if (typeof a.leftAtomic !== 'bigint' || a.leftAtomic < 0n) throw new RangeError('remainder must not be negative');
  if (!isRateBps(a.rateBps)) throw new RangeError('bad rate');
  let r = (a.takeAmountAtomic * BigInt(a.rateBps)) / 10_000n;
  if (a.leftAtomic < r) r = a.leftAtomic;
  const cap = sellerLienRecoveryCap(a.takeAmountAtomic);
  if (cap < r) r = cap;
  return r >= LIEN_RECOVERY_MIN_ATOMIC ? r : 0n;
}

/** What a completed trade (`release`, `dispute-buyer`) pays the buyer before any recovery, from the signed deal. */
export function buyerProceeds(deal: Pick<AttestedTerms['deal'], 'poster' | 'takeAmountAtomic'>): bigint {
  const take = BigInt(deal.takeAmountAtomic);
  return deal.poster === 'seller' ? take : take - escrowPlan({ amountAtomic: take, poster: deal.poster }).feeAtomic;
}

/**
 * A lien recovery checked against the buyer's proceeds: at least LIEN_RECOVERY_MIN_ATOMIC (Q5), at
 * most `lienRecoveryCap` (review B1, B3, Q1), to an address that is none of the trade's own (B2).
 * None: amount 0. Every co-signer and the gate build the set through here, so a forged set is refused.
 */
function recoveryOf(r: { address: string; amountAtomic: bigint } | undefined, proceeds: bigint, own: readonly string[]): Payout {
  if (r === undefined) return { address: '', amountAtomic: 0n };
  if (typeof r !== 'object' || r === null || typeof r.address !== 'string' || r.address === '' || own.includes(r.address)) {
    throw new RangeError('bad recovery address');
  }
  if (typeof r.amountAtomic !== 'bigint' || r.amountAtomic < LIEN_RECOVERY_MIN_ATOMIC || r.amountAtomic > lienRecoveryCap(proceeds)) throw new RangeError('bad recovery amount');
  return { address: r.address, amountAtomic: r.amountAtomic, bearsNetworkFee: true };
}

/**
 * The seller's recovery checked like the buyer's (`recoveryOf`): at least LIEN_RECOVERY_MIN_ATOMIC,
 * at most `sellerLienRecoveryCap` of `amount`, to an address that is none of the trade's own and not
 * the buyer's recovery's (two outputs to one address are refused: the API never reserves that).
 */
function sellerRecoveryOf(r: { address: string; amountAtomic: bigint } | undefined, amount: bigint, own: readonly string[], buyerRecovery: Payout): Payout {
  if (r === undefined) return { address: '', amountAtomic: 0n };
  if (typeof r !== 'object' || r === null || typeof r.address !== 'string' || r.address === '' || own.includes(r.address) || r.address === buyerRecovery.address) {
    throw new RangeError('bad recovery address');
  }
  if (typeof r.amountAtomic !== 'bigint' || r.amountAtomic < LIEN_RECOVERY_MIN_ATOMIC || r.amountAtomic > sellerLienRecoveryCap(amount)) throw new RangeError('bad recovery amount');
  return { address: r.address, amountAtomic: r.amountAtomic, bearsNetworkFee: true };
}

/** The attested seller recovery as `payoutsFor` takes it (bigint), or undefined. */
export function attestedSellerRecovery(terms: Pick<AttestedTerms, 'sellerLienRecovery'>): { address: string; amountAtomic: bigint } | undefined {
  const r = terms.sellerLienRecovery;
  return r === undefined ? undefined : { address: r.address, amountAtomic: BigInt(r.amountAtomic) };
}

/** The attested owed fees as `payoutsFor` takes them (bigint; 0 for none). */
export function attestedFeeOwed(terms: Pick<AttestedTerms, 'buyerFeeOwedAtomic' | 'sellerFeeOwedAtomic'>): { buyerFeeOwedAtomic: bigint; sellerFeeOwedAtomic: bigint } {
  return {
    buyerFeeOwedAtomic: terms.buyerFeeOwedAtomic === undefined ? 0n : BigInt(terms.buyerFeeOwedAtomic),
    sellerFeeOwedAtomic: terms.sellerFeeOwedAtomic === undefined ? 0n : BigInt(terms.sellerFeeOwedAtomic),
  };
}

/** The attested recovery as `payoutsFor` takes it (bigint), or undefined. */
export function attestedRecovery(terms: Pick<AttestedTerms, 'lienRecovery'>): { address: string; amountAtomic: bigint } | undefined {
  const r = terms.lienRecovery;
  return r === undefined ? undefined : { address: r.address, amountAtomic: BigInt(r.amountAtomic) };
}

export function payoutsFor(f: PayoutFacts): Payout[] {
  const buyerOwed = f.buyerFeeOwedAtomic ?? 0n;
  const sellerOwed = f.sellerFeeOwedAtomic ?? 0n;
  if (typeof buyerOwed !== 'bigint' || buyerOwed < 0n || typeof sellerOwed !== 'bigint' || sellerOwed < 0n) throw new RangeError('bad owed fee');
  const plan = escrowPlan({ amountAtomic: f.amountAtomic, poster: f.poster, sellerLienRecoveryAtomic: f.sellerLienRecovery?.amountAtomic ?? 0n, sellerFeeOwedAtomic: sellerOwed });
  if (f.feeAtomic !== plan.feeAtomic) throw new RangeError('fee does not match the amount');
  if (f.sellerFundsAtomic !== plan.sellerFundsAtomic) throw new RangeError('seller funds do not match the trade');
  if (f.balanceAtomic < 0n) throw new RangeError('balance must not be negative');
  const addresses = [f.buyerPayout, f.sellerRefund, f.feeWallet, f.payrollWallet];
  for (const a of addresses) {
    if (typeof a !== 'string' || a === '') throw new RangeError('missing address');
  }
  if (new Set(addresses).size !== addresses.length) throw new RangeError('duplicate address');
  const balance = f.balanceAtomic;

  switch (f.kind) {
    case 'release':
    case 'dispute-buyer': {
      if (balance < f.sellerFundsAtomic) throw new RangeError('underfunded');
      const surplus = balance - f.sellerFundsAtomic;
      const toBuyer = f.poster === 'seller' ? f.amountAtomic : f.amountAtomic - f.feeAtomic;
      const rec = recoveryOf(f.lienRecovery, toBuyer, addresses);
      // The seller's recovery is extra funding, its own output: the buyer's share is untouched.
      const sellerRec = sellerRecoveryOf(f.sellerLienRecovery, f.amountAtomic, addresses, rec);
      // Owed fees (feeOwed.ts): the buyer's out of its proceeds, the seller's funded on top; both
      // paid with the 1% to X2F's fee outputs. Together with a lien recovery within the same caps.
      checkFeeOwed({
        proceedsAtomic: toBuyer, takeAmountAtomic: f.amountAtomic, lienRecoveryAtomic: rec.amountAtomic, sellerLienRecoveryAtomic: sellerRec.amountAtomic,
        buyerFeeOwedAtomic: buyerOwed, sellerFeeOwedAtomic: sellerOwed,
      });
      return out([
        { address: f.buyerPayout, amountAtomic: toBuyer - rec.amountAtomic - buyerOwed, bearsNetworkFee: true },
        ...feeOutputs(f.feeAtomic + buyerOwed + sellerOwed, f.feeWallet, f.payrollWallet),
        ...(rec.amountAtomic > 0n ? [rec] : []),
        ...(sellerRec.amountAtomic > 0n ? [sellerRec] : []),
        { address: f.sellerRefund, amountAtomic: surplus },
      ]);
    }
    case 'mutual-cancel':
    case 'buyer-cancel':
    case 'auto-refund':
    case 'lapse-refund':
    case 'dispute-seller':
      // Every refund, and a ruling's full reversal (owner g63: no fee): the whole balance, surplus
      // and any seller recovery or owed fee included (nothing is collected; the debt stays) (owner 27 Nov 2026: refunded, nothing recovered), to the
      // seller's signed refund address.
      return out([{ address: f.sellerRefund, amountAtomic: balance }]);
    default:
      throw new RangeError('unknown settle kind');
  }
}

/**
 * Review I1 (2026-10-29): the least a sweep must provably pay (by its tx key) before the moderator's
 * watcher counts a sweep that its wallet shows only through a party's imported multisig info, i.e. a
 * seller–buyer settlement it did not co-sign. A trade party could otherwise forge partial key images
 * so that the mod's wallet attributes some unrelated tx to the escrow. With this check such a "fake"
 * sweep is harmless: the tx really paid the right parties at least what they are owed.
 *
 * From the moderator's OWN signed terms only (addresses and the take-time deal), never an API read,
 * plus the sweep's spent amount as the mod's wallet records it:
 * - `release`: the buyer's signed payout gets at least the take-time buyer amount (amount on a
 *   seller's ad, amount − fee on a buyer's ad) and the fee wallet at least the take-time fee. A grown
 *   trade (payoutsFor) only pays more, so an honest release always passes; the seller's surplus is
 *   not checked (only the seller could lose it, and only by forging against itself).
 * - `lapse-refund`, `mutual-cancel` (the seller–buyer refunds): the seller's signed refund address gets
 *   everything the sweep spent.
 * - `auto-refund`, `buyer-cancel`: the moderator co-signs these, so its own wallet shows them; null
 *   (an import never shows one).
 * The buyer's and the fee wallet's minimums are marked `bearsNetworkFee` as in payoutsFor: the check
 * (PartyHandle.proveSweep) allows each to be short by exactly its wallet2 share of the tx's fee.
 */
export function sweepMinimums(a: { kind: SettleKind; terms: AttestedTerms; feeWallet: string; payrollWallet: string; sweptAtomic: bigint }): Payout[] | null {
  const { terms, feeWallet, payrollWallet } = a;
  const addresses = [terms.buyerPayout, terms.sellerRefund, feeWallet, payrollWallet];
  for (const x of addresses) if (typeof x !== 'string' || x === '') throw new RangeError('missing address');
  if (new Set(addresses).size !== addresses.length) throw new RangeError('duplicate address');
  switch (a.kind) {
    case 'release': {
      const take = BigInt(terms.deal.takeAmountAtomic);
      const plan = escrowPlan({ amountAtomic: take, poster: terms.deal.poster });
      const toBuyer = terms.deal.poster === 'seller' ? take : take - plan.feeAtomic;
      const rec = recoveryOf(attestedRecovery(terms), toBuyer, addresses);
      // Owner 27 Nov 2026: the seller's signed recovery is paid at release too (at least its figure).
      const sellerRec = sellerRecoveryOf(attestedSellerRecovery(terms), take, addresses, rec);
      // Owed fees: the signed figures are paid with the 1% (feeOwed.ts).
      const { buyerFeeOwedAtomic: buyerOwed, sellerFeeOwedAtomic: sellerOwed } = attestedFeeOwed(terms);
      checkFeeOwed({
        proceedsAtomic: toBuyer, takeAmountAtomic: take, lienRecoveryAtomic: rec.amountAtomic, sellerLienRecoveryAtomic: sellerRec.amountAtomic,
        buyerFeeOwedAtomic: buyerOwed, sellerFeeOwedAtomic: sellerOwed,
      });
      return out([
        { address: terms.buyerPayout, amountAtomic: toBuyer - rec.amountAtomic - buyerOwed, bearsNetworkFee: true },
        ...feeOutputs(plan.feeAtomic + buyerOwed + sellerOwed, feeWallet, payrollWallet),
        ...(rec.amountAtomic > 0n ? [rec] : []),
        ...(sellerRec.amountAtomic > 0n ? [sellerRec] : []),
      ]);
    }
    case 'lapse-refund':
    case 'mutual-cancel':
      if (typeof a.sweptAtomic !== 'bigint' || a.sweptAtomic <= 0n) throw new RangeError('nothing-to-pay');
      return [{ address: terms.sellerRefund, amountAtomic: a.sweptAtomic }];
    case 'auto-refund':
    case 'buyer-cancel':
      return null;
    default:
      throw new RangeError('unknown settle kind');
  }
}

/**
 * Owner 16 Nov 2026: what X2F's fee outputs paid of a settlement's network fee `txFeeAtomic`, for
 * the books (the API's revenue ledger). The payout's network fee is shared by its receiving outputs,
 * one equal share per output: a completed trade (`release`, `dispute-buyer`) marks the buyer's
 * output (index 0) and X2F's outputs in payoutsFor: since 26 Nov the fee wallet's and the payroll
 * wallet's halves of the 1% (`feeSplit`; a half of zero is no output). X2F pays its outputs' shares
 * (the buyer's output is the first bearer wallet2 pays, so it takes the odd unit). `recoveryOutputs`
 * (0..2): the lien recovery outputs the signed terms paid (the buyer's, the seller's), bearers too
 * since 27 Nov 2026. Every other kind has no fee output: none. `feeAtomic` is the trade's 1% (zero:
 * book nothing).
 */
export function feeWalletNetworkFee(kind: SettleKind | RulingKind, txFeeAtomic: bigint, feeAtomic: bigint, recoveryOutputs = 0): bigint {
  if (typeof txFeeAtomic !== 'bigint' || txFeeAtomic < 0n) throw new RangeError('network fee must not be negative');
  if (!Number.isInteger(recoveryOutputs) || recoveryOutputs < 0 || recoveryOutputs > 2) throw new RangeError('bad recovery outputs');
  if (kind !== 'release' && kind !== 'dispute-buyer') return 0n;
  const { feeWalletAtomic, payrollAtomic } = feeSplit(feeAtomic);
  const x2f = (feeWalletAtomic > 0n ? 1 : 0) + (payrollAtomic > 0n ? 1 : 0);
  if (x2f === 0) return 0n;
  // The real bearer list, in payoutsFor's order: the buyer, X2F's outputs, then each lien recovery
  // output (the buyer's and the seller's, each marked since 27 Nov 2026). The seller's surplus bears
  // nothing; X2F's shares are the same with it or without it (tested).
  const shares = networkFeeShares(txFeeAtomic, [true, ...Array<boolean>(x2f + recoveryOutputs).fill(true)]);
  return shares.slice(1, 1 + x2f).reduce((a, b) => a + b, 0n);
}
