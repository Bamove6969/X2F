/**
 * cosignPolicy: the only gate in front of every `settle` call the trader's app makes.
 *
 * An outcome is allowed only when its payouts are exactly (same order, same amounts, same
 * addresses) what `payoutsFor` gives for one of the shapes this side may settle, over the
 * escrow balance this device read itself (`funds()`, only while balance == unlocked) and the
 * addresses each side signed in its `trade.terms`. Every surplus goes to the seller (Revision
 * 2026-10-20), so a list paying a surplus to anyone else never matches.
 *
 * Buyer: co-signs a seller-built release (index 0 = its own payout address) or a seller-built
 * lapse refund (only on a lapsed, underfunded escrow, where the buyer was never asked to pay);
 * builds its own buyer-cancel (mod co-signs) and mutual cancel (seller co-signs).
 * Seller: builds the release, the lapse refund and the refund of its own cancel after the time to
 * pay (`auto-refund`, mod co-signs, only while the trade settles it and the buyer never marked paid:
 * owner 8 Nov); co-signs a buyer-built mutual cancel; never touches a buyer-cancel.
 * Mod-built (Plan 4 rulings, only while disputed): co-signed only against the moderation service's
 * signed ruling statement (RetoSwap/Haveno review 2026-11-12, finding 2, lead call: the API's
 * unsigned "disputed" is never enough): signed by the pinned moderation key, for this trade and the
 * escrow address this device's own party derived, round 1 (or 2, review p4t22 m1), naming the winner, and paying exactly
 * the set this device works out itself (`ruling` below, `@x2f/trade` rulingStatementValid); and only when it is exactly the ruling's
 * set for this side at its own address (Plan 4 Task 15; owner g63, 7 Nov: the poster pays the 1%
 * only when the trade completes): `payoutsFor('dispute-buyer')` for the buyer (its payout first,
 * then the exact fees) and `payoutsFor('dispute-seller')` for the seller (a full reversal: the whole
 * balance, no fee), so no split can move this side's share to the counterparty or add a fee. Owner
 * 26 Nov: either side co-signs (whichever app opens first), the loser only the winner's exact set
 * under a statement naming that winner, so a losing app can never sign anything else. The
 * runtime builds that set with `rulingOutcomeFor` once the signed statement verified (Plan 4 Task 21
 * fix). The signed statement is the only thing that allows a mod-built set: the API's unsigned
 * dispute view never does (its old gate, rulingAllowsCosign, was deleted in review m2, 22 Nov).
 *
 * The trade's size is bounded by this device, never set by the API alone: `deal` is what this
 * device stored at trade start and both sides signed in trade.terms (amount at take, poster,
 * locked rate, offer maximum), with growth worked out on this device from its own funds()
 * (`deviceAmount`). The runtime accepts the API's amount only from the amount at take up to that
 * device-grown size (growth can stop lower, at a starter cap) and passes it as `deal.amountAtomic`;
 * a TradeView whose amount or poster disagrees with `deal` refuses every outcome.
 *
 * Seller lien recovery (owner 27 Nov 2026, docs/lien-recovery.md "Debtor is the seller"): the signed
 * terms' `sellerLienRecovery` is extra the seller funded on top of amount + fee. Every expected set is
 * worked out with it (`payoutsFor`: a completed trade pays it to the creditor, every refund to the
 * seller), growth never counts it (`deviceAmount`), and the seller (the debtor) co-signs only signed
 * terms whose extra is exactly the one it accepted before committing (`own.sellerLienRecoveryAtomic`).
 * The buyer loses nothing by it and is not asked; its device still builds the same set.
 *
 * Owed fees (docs/lien-recovery.md "Owed fees"): the signed terms' `buyerFeeOwedAtomic` comes out of
 * the buyer's proceeds and `sellerFeeOwedAtomic` is funded by the seller on top; a completed trade
 * pays both to X2F's fee outputs with the 1%, every refund returns the seller's (`payoutsFor`).
 * Growth never counts the seller's (`deviceAmount`), and each side co-signs only signed terms whose
 * own figure is exactly the one it accepted before committing (`own.buyerFeeOwedAtomic`,
 * `own.sellerFeeOwedAtomic`).
 */
import type { Outcome, Payout } from '@x2f/escrow';
import { amountForFunds, escrowPlan, fiatCents, payoutsFor, rulingStatementValid, type RulingKind, type SettleKind, type TradeState } from '@x2f/trade';

/** What the API's TradeView says (untrusted: only cross-checked), plus the fee wallet from config. */
export interface PolicyTrade {
  state: TradeState;
  poster: 'seller' | 'buyer';
  amountAtomic: bigint;
  /** X2F's fee wallet, from the app's build config (VITE_FEE_WALLET), never from the API. */
  feeWallet: string;
  /** X2F's payroll wallet (owner 26 Nov: the other half of the 1%), from the build config (VITE_PAYROLL_WALLET), never from the API. */
  payrollWallet: string;
  /** When the buyer marked paid (the API's view), null before: no cancel of any kind after it (review round 2, N4). */
  paidAt: string | null;
  /** The settlement in progress (the API's view): the seller's cancel refund only while it is `auto-refund` (owner 8 Nov). */
  settling: string | null;
}

/** The trade as this device holds it: signed by both sides at setup, size worked out on the device. */
export interface PolicyDeal {
  poster: 'seller' | 'buyer';
  /** The trade's current size: the amount at take, or the grown amount from `deviceAmount`. */
  amountAtomic: bigint;
}

/** The deal both sides sign in trade.terms (fixed at take, OD-5). */
export interface Deal {
  poster: 'seller' | 'buyer';
  takeAmountAtomic: bigint;
  currency: string;
  centsPerXmr: bigint;
  maxFiatCents: bigint;
}

/**
 * The trade's size from this device's own escrow reading, by the @x2f/trade growth rule
 * (Revision 2026-10-20, 2026-10-21): worked out again from the amount at take; only releasable
 * coins grow it; while some are locked it keeps at most its current size; a grown fiat total
 * above the offer maximum keeps the current size. Call it only while the trade may still grow
 * (funding, securing, secured, and before this device knows of "I've paid"); afterwards keep
 * the last value.
 */
export function deviceAmount(d: Deal, currentAtomic: bigint, balance: bigint, unlocked: bigint, sellerLienRecoveryAtomic = 0n, sellerFeeOwedAtomic = 0n): bigint {
  const releasable = balance > 0n && balance === unlocked;
  const currentFunds = escrowPlan({ amountAtomic: currentAtomic, poster: d.poster, sellerLienRecoveryAtomic, sellerFeeOwedAtomic }).sellerFundsAtomic;
  // The seller's signed lien extra and owed fee are never growth: the size is worked out on what is above them.
  const basis = (releasable ? balance : balance < currentFunds ? balance : currentFunds) - sellerLienRecoveryAtomic - sellerFeeOwedAtomic;
  if (basis <= escrowPlan({ amountAtomic: d.takeAmountAtomic, poster: d.poster }).sellerFundsAtomic) return d.takeAmountAtomic;
  const candidate = amountForFunds(basis, d.poster);
  if (candidate <= d.takeAmountAtomic) return d.takeAmountAtomic;
  return fiatCents(candidate, { currency: d.currency, centsPerXmr: d.centsPerXmr }) <= d.maxFiatCents ? candidate : currentAtomic;
}

export interface PolicyContext {
  role: 'buyer' | 'seller';
  /**
   * This device's own address: the buyer's payout, the seller's refund. `lienRecoveryAtomic`
   * (review B1, buyer only): the recovery the buyer accepted on the quote before the take (absent:
   * none); a buyer co-signs nothing whose signed terms carry any other figure.
   * `sellerLienRecoveryAtomic` (owner 27 Nov 2026, seller only): the extra the seller accepted before
   * committing (absent: none); a seller co-signs nothing whose signed terms carry any other figure.
   * `buyerFeeOwedAtomic` / `sellerFeeOwedAtomic` (owed fees, each side its own): the same for the
   * fee owed from an earlier trade this trade collects.
   */
  own: { payout?: string; refund?: string; lienRecoveryAtomic?: bigint; sellerLienRecoveryAtomic?: bigint; buyerFeeOwedAtomic?: bigint; sellerFeeOwedAtomic?: bigint };
  // Plan 6 Task 17: `own.payout` is set only from an address this device pinned (payoutPins.ts); a
  // buyer co-signs nothing that pays its payout unless it equals the signed payout address.
  /** From this device's own funds(), only when balance == unlocked. */
  balance: bigint;
  trade: PolicyTrade;
  deal: PolicyDeal;
  /** The addresses each side signed in its trade.terms signal. */
  signedTerms: {
    payout: string;
    refund: string;
    lienRecovery?: { address: string; amountAtomic: bigint };
    /** Owner 27 Nov 2026: the seller's signed lien extra (verified attestation only). */
    sellerLienRecovery?: { address: string; amountAtomic: bigint };
    /** Owed fees: each side's signed figure (verified attestation only); absent: none. */
    buyerFeeOwedAtomic?: bigint;
    sellerFeeOwedAtomic?: bigint;
  };
  /**
   * Haveno review finding 2: the moderation service's ruling statement as the API served it
   * (`statement`, `sig`: untrusted, verified here), with what this device knows itself: the trade
   * code, the escrow address its own party derived, and the pinned moderation key (build config).
   * Without it no mod-built ruling set is co-signed.
   */
  ruling?: { code: string; escrowAddress: string; modSigningPublic: string; statement: unknown; sig: unknown } | null;
}

type Party = Outcome['builder'];

/** Who builds and who co-signs each kind (spec 2.3, 3.1, 3.3). */
const ROUTE: Record<SettleKind, { builder: Party; cosigner: Party }> = {
  release: { builder: 'seller', cosigner: 'buyer' },
  'lapse-refund': { builder: 'seller', cosigner: 'buyer' },
  'auto-refund': { builder: 'seller', cosigner: 'mod' },
  'buyer-cancel': { builder: 'buyer', cosigner: 'mod' },
  'mutual-cancel': { builder: 'buyer', cosigner: 'seller' },
};

/** Whether this trader builds or co-signs the settlement of this kind (from ROUTE; the mod's part is never a trader's). */
export function signsIn(kind: SettleKind, role: 'buyer' | 'seller'): boolean {
  const r = ROUTE[kind];
  return r.builder === role || r.cosigner === role;
}

/** Open states in which the buyer may cancel alone after funding (Task 2); never `paid` (no cancel after "I've paid", Task 39 review I2). */
const BUYER_CANCEL_STATES: readonly TradeState[] = ['funding', 'securing', 'secured', 'settling'];
const RELEASE_STATES: readonly TradeState[] = ['secured', 'paid', 'settling'];

function samePayouts(a: readonly Payout[], b: readonly Payout[]): boolean {
  return (
    Array.isArray(a) &&
    a.length === b.length &&
    a.every((p, i) => {
      const q = b[i]!;
      // Owner 16 Nov: who bears the network fee is part of what the tx pays (the engine builds and
      // checks by it), so a set that moves it to another output is not the same set.
      return typeof p === 'object' && p !== null && p.address === q.address && typeof p.amountAtomic === 'bigint' && p.amountAtomic === q.amountAtomic
        && (p.bearsNetworkFee === true) === (q.bearsNetworkFee === true);
    })
  );
}

function expected(kind: SettleKind | RulingKind, c: PolicyContext): Payout[] {
  const plan = escrowPlan({
    amountAtomic: c.deal.amountAtomic, poster: c.deal.poster,
    sellerLienRecoveryAtomic: c.signedTerms.sellerLienRecovery?.amountAtomic ?? 0n, sellerFeeOwedAtomic: c.signedTerms.sellerFeeOwedAtomic ?? 0n,
  });
  return payoutsFor({
    kind,
    amountAtomic: c.deal.amountAtomic,
    feeAtomic: plan.feeAtomic,
    poster: c.deal.poster,
    sellerFundsAtomic: plan.sellerFundsAtomic,
    balanceAtomic: c.balance,
    buyerPayout: c.signedTerms.payout,
    sellerRefund: c.signedTerms.refund,
    feeWallet: c.trade.feeWallet,
    payrollWallet: c.trade.payrollWallet,
    // Lien recovery (docs/lien-recovery.md): a completed trade pays it from the buyer's proceeds.
    ...(c.signedTerms.lienRecovery !== undefined ? { lienRecovery: c.signedTerms.lienRecovery } : {}),
    ...(c.signedTerms.sellerLienRecovery !== undefined ? { sellerLienRecovery: c.signedTerms.sellerLienRecovery } : {}),
    // Owed fees: paid with the 1% on completion (the buyer's from its proceeds, the seller's funded on top).
    ...(c.signedTerms.buyerFeeOwedAtomic !== undefined ? { buyerFeeOwedAtomic: c.signedTerms.buyerFeeOwedAtomic } : {}),
    ...(c.signedTerms.sellerFeeOwedAtomic !== undefined ? { sellerFeeOwedAtomic: c.signedTerms.sellerFeeOwedAtomic } : {}),
  });
}

function check(c: PolicyContext, o: Outcome): boolean {
  if (o.kind !== 'release' || (c.role !== 'buyer' && c.role !== 'seller')) return false;
  if (typeof c.balance !== 'bigint' || c.balance <= 0n) return false;
  // The API's view must agree with the deal this device holds, or nothing is settled.
  if (c.trade.poster !== c.deal.poster || c.trade.amountAtomic !== c.deal.amountAtomic) return false;
  if (o.builder === o.cosigner || (o.builder !== c.role && o.cosigner !== c.role)) return false;
  // p3 follow-up 4 (as settledPayouts, review (c)): the runtime builds `own` and signedTerms' own
  // address from the same record field, so comparing them proved nothing and is gone. The address is
  // bound by every run's verifyAttestation (`ownAddress`, deal-mismatch otherwise) before any party
  // runs. Here only that the signed set has this side's address to pay.
  const mine = c.role === 'buyer' ? c.signedTerms.payout : c.signedTerms.refund;
  if (typeof mine !== 'string' || mine === '') return false;
  // Review B1: the buyer (the debtor) co-signs only signed terms whose recovery is exactly the one it
  // accepted before the take (none accepted: none), whatever the API or the signed terms say.
  if (c.role === 'buyer' && (c.signedTerms.lienRecovery?.amountAtomic ?? 0n) !== (c.own.lienRecoveryAtomic ?? 0n)) return false;
  // Owner 27 Nov 2026: the seller (who funds the extra) co-signs only the extra it accepted.
  if (c.role === 'seller' && (c.signedTerms.sellerLienRecovery?.amountAtomic ?? 0n) !== (c.own.sellerLienRecoveryAtomic ?? 0n)) return false;
  // Owed fees: each side co-signs only the owed fee it accepted (none accepted: none).
  if (c.role === 'buyer' && (c.signedTerms.buyerFeeOwedAtomic ?? 0n) !== (c.own.buyerFeeOwedAtomic ?? 0n)) return false;
  if (c.role === 'seller' && (c.signedTerms.sellerFeeOwedAtomic ?? 0n) !== (c.own.sellerFeeOwedAtomic ?? 0n)) return false;

  const state = c.trade.state;
  const { sellerFundsAtomic } = escrowPlan({
    amountAtomic: c.deal.amountAtomic, poster: c.deal.poster,
    sellerLienRecoveryAtomic: c.signedTerms.sellerLienRecovery?.amountAtomic ?? 0n, sellerFeeOwedAtomic: c.signedTerms.sellerFeeOwedAtomic ?? 0n,
  });
  const is = (kind: SettleKind | RulingKind, builder: Party, cosigner: Party): boolean => {
    if (o.builder !== builder || o.cosigner !== cosigner) return false;
    let want: Payout[];
    try {
      want = expected(kind, c);
    } catch {
      return false; // underfunded release, bad facts: nothing to settle
    }
    return samePayouts(o.to, want);
  };
  const route = (kind: SettleKind): boolean => is(kind, ROUTE[kind].builder, ROUTE[kind].cosigner);

  if (c.role === 'buyer') {
    // Plan 6 Task 17: an outcome that pays the buyer's own payout (the release, a ruling for the
    // buyer) is co-signed only when this device pinned that address: the runtime sets `own.payout`
    // only from a pinned address (payoutPins.ts), so an address the API chose and the user never
    // confirmed on this device gets no co-signature. Outcomes that pay the seller's refund (the
    // lapse refund, every cancel, a ruling for the seller) never depend on it.
    // (`mine`, the signed payout, is a non-empty string: checked above.)
    const payoutPinned = c.own.payout === c.signedTerms.payout;
    if (route('release')) return payoutPinned;
    if (route('lapse-refund')) return state === 'lapsed' && c.balance < sellerFundsAtomic;
    // Owner g67 (7 Nov): the buyer may cancel after escrow until "I've paid"; after it only a dispute.
    if (route('buyer-cancel')) return BUYER_CANCEL_STATES.includes(state) && c.trade.paidAt === null;
    // No cancel of any kind after "I've paid" (option B, Task 39 review I2 and round 2 N4). Gap 3:
    // the buyer's Accept saves its tap on this device BEFORE it posts accept-cancel, so a proposal
    // that merely stands (secured) never gets a buyer-built cancel: only once the API settles the
    // trade as a mutual cancel (both sides agreed) is it built. A post that fails, or a proposal
    // withdrawn meanwhile, then leaves nothing signed that could refund the seller after the buyer pays.
    if (route('mutual-cancel')) return state === 'settling' && c.trade.settling === 'mutual-cancel' && c.trade.paidAt === null;
    if (state === 'disputed' && is('dispute-buyer', 'mod', 'buyer') && ruled(c, o, 'buyer')) return payoutPinned;
    // Owner 26 Nov: the losing side's app may co-sign too, but only the exact set the ruling fixed.
    return state === 'disputed' && is('dispute-seller', 'mod', 'buyer') && ruled(c, o, 'seller');
  }
  if (route('release')) return RELEASE_STATES.includes(state);
  if (route('lapse-refund')) return state === 'lapsed';
  if (route('auto-refund')) return state === 'settling' && c.trade.settling === 'auto-refund' && c.trade.paidAt === null;
  if (route('mutual-cancel')) return true;
  if (state === 'disputed' && is('dispute-seller', 'mod', 'seller') && ruled(c, o, 'seller')) return true;
  return state === 'disputed' && is('dispute-buyer', 'mod', 'seller') && ruled(c, o, 'buyer');
}

/**
 * Haveno finding 2: the outcome is the verified statement's own payout set, for this trade, escrow,
 * round 1 or 2 (review p4t22 m1) and this winner (this side, or the other side when this side lost).
 */
function ruled(c: PolicyContext, o: Outcome, winner: 'buyer' | 'seller'): boolean {
  const r = c.ruling;
  if (r === null || r === undefined) return false;
  return rulingStatementValid(r.statement, r.sig, r.modSigningPublic, { trade: r.code, escrowAddress: r.escrowAddress, winner, payouts: o.to }).ok;
}

/** True only for an outcome this side may settle (see the module comment). Never throws. */
export function cosignPolicy(ctx: PolicyContext, outcome: Outcome): boolean {
  try {
    return check(ctx, outcome);
  } catch {
    return false;
  }
}

/**
 * Plan 4 rulings: the moderator-built set this side co-signs for `winner` (`dispute-buyer` when the
 * buyer won, `dispute-seller` when the seller won; this side by default, the other side when this
 * side lost: owner 26 Nov, either trader's app may co-sign the ruled payout), worked out from this side's own facts, or null when
 * cosignPolicy refuses it (not disputed, no verified statement for this trade, escrow, round 1 or 2 and
 * this side, or a statement paying anything else). Never built from the statement's own list.
 */
export function rulingOutcomeFor(ctx: PolicyContext, winner: 'buyer' | 'seller' = ctx.role === 'seller' ? 'seller' : 'buyer'): Outcome | null {
  const kind: RulingKind = winner === 'buyer' ? 'dispute-buyer' : 'dispute-seller';
  let to: Payout[];
  try {
    to = expected(kind, ctx);
  } catch {
    return null;
  }
  const o: Outcome = { kind: 'release', to, builder: 'mod', cosigner: ctx.role };
  return cosignPolicy(ctx, o) ? o : null;
}

/** The outcome for `kind` from this side's facts, or null when cosignPolicy would refuse it. */
export function outcomeFor(kind: SettleKind, ctx: PolicyContext): Outcome | null {
  let to: Payout[];
  try {
    to = expected(kind, ctx);
  } catch {
    return null;
  }
  const o: Outcome = { kind: 'release', to, ...ROUTE[kind] };
  return cosignPolicy(ctx, o) ? o : null;
}

/**
 * Settled-without-device proof, phase 2: the payouts a sweep of `kind` must make over `ctx.balance`
 * (the whole escrow as this device read it), worked out exactly as this device builds or approves
 * that settlement (`payoutsFor` over its own facts and the signed terms, never the statement's), or
 * null when this device cannot work them out (its own address is not the signed one, an underfunded
 * release, missing facts). The runtime checks the statement's tx against every payout of it, so the
 * whole escrow is accounted for, this device's own payout included when it is a payee.
 */
export function settledPayouts(kind: SettleKind | RulingKind, ctx: PolicyContext): Payout[] | null {
  try {
    // Review (c): the runtime builds signedTerms' own address from the same record field as `own`, so
    // comparing the two proved nothing and is gone. That address is bound where it matters: every run
    // verifies the moderator's attestation against it (verifyAttestation `ownAddress`, deal-mismatch
    // otherwise) before any party or proof runs. Here only that the set has an address to pay.
    const mine = ctx.role === 'buyer' ? ctx.signedTerms.payout : ctx.signedTerms.refund;
    if (typeof mine !== 'string' || mine === '') return null;
    if (typeof ctx.balance !== 'bigint' || ctx.balance <= 0n) return null;
    return expected(kind, ctx);
  } catch {
    return null;
  }
}
