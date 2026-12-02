import { moneroUri, nextDeadline, releasableEta, type Party, type RefundReason, type Trade } from '@x2f/trade';
import type { TradeViewProfile } from '../methods/profiles.js';
import type { TraderSummary } from '../traders/summary.js';

// The counterparty's summary is Task 4's (traders/summary.ts); re-exported for existing importers.
export { ONLINE_MS, traderSummary, type TraderSummary } from '../traders/summary.js';

/** The viewer's side of the trade, or null for anyone else. */
export function roleOf(t: Trade, accountId: string): Party | null {
  if (t.buyerId === accountId) return 'buyer';
  if (t.sellerId === accountId) return 'seller';
  return null;
}

const iso = (d: Date | null): string | null => (d === null ? null : d.toISOString());

/**
 * What `GET /v1/trades/:code` returns. Amounts are decimal strings (atomic units, or the
 * currency's minor units), dates ISO strings. `fee` exists only in the poster's view (the taker
 * never sees a fee, Global Constraints). The escrow address, the funding link and the exact
 * amount to send go only to the seller and only while the trade is unfunded (Revision
 * 2026-10-21: once funded they are never returned again).
 */
export interface TradeView {
  code: string;
  role: Party;
  poster: Party;
  state: Trade['state'];
  counterparty: TraderSummary;
  methodId: string;
  /**
   * J-16 (Task 34): the chosen method's instructions from the offer, locked at take (the payment
   * details). Lead default (Task 34 builder, 29 Oct): shown to the two traders only once the escrow
   * was secured (`securedAt` set), so taking an offer never reveals the poster's payment details by
   * itself; null before that. '' when the offer gave none (offers from before migration 490).
   */
  paymentInstructions: string | null;
  /** The method's profile, as both traders may see it (`TradeViewProfile`); null when the routes were built without a lookup. */
  profile: TradeViewProfile | null;
  amountAtomic: string;
  fiatCents: string;
  lockedRate: { currency: string; centsPerXmr: string };
  /**
   * The offer's maximum fiat total, fixed at take (Revision 2026-10-20): a growth stays within
   * it. The browser escrow runtime (Task 12) checks it against the deal the user confirmed.
   */
  maxFiatCents: string;
  grown: { at: string; fromAtomic: string; fromFiatCents: string } | null;
  /** What the escrow received; to the buyer, less the seller's lien extra (owner 27 Nov 2026: never shown it). */
  receivedAtomic: string;
  confirmations: number;
  releasable: boolean;
  releasableEtaMin: number | null;
  funding: { sellerFundsAtomic: string; escrowAddress: string | null; uri: string | null; walletApp: string | null } | null;
  fee?: { atomic: string };
  extensions: number;
  cancelProposedBy: Party | null;
  settling: Trade['settling'];
  dispute: { by: 'buyer' | 'seller' | 'system'; at: string } | null;
  /**
   * D-005 (Plan 4 Task 24): until when this viewer may still file an appeal against the trade's
   * dispute ruling (a published round-1 ruling, no appeal yet, before its `appealEndsAt`), so the
   * trade page and the completed-trades list can show "File appeal" and drop it at the deadline.
   * Null otherwise, and for a team member without the File an appeal box. Null when the view is
   * built without it (live events).
   */
  appealUntil: string | null;
  /**
   * Lien recovery (owner 16 Nov 2026, docs/lien-recovery.md): to the buyer only, the part of
   * their proceeds this trade pays to the person they owe; absent when none. The buyer's device
   * confirms it (ConfirmedDeal.lienRecoveryAtomic) and accepts only signed terms that carry it.
   */
  lienRecoveryAtomic?: string;
  /**
   * Seller lien recovery (owner 27 Nov 2026, docs/lien-recovery.md "Debtor is the seller"): to the
   * seller only, the extra XMR this trade's escrow holds for the person they owe (part of
   * `funding.sellerFundsAtomic`); absent when none. Never in the buyer's view. The seller's device
   * confirms it (ConfirmedDeal.sellerLienRecoveryAtomic) and accepts only signed terms that carry it.
   */
  sellerLienRecoveryAtomic?: string;
  /**
   * Owed fees (disputes/feeOwed.ts): to the buyer only, the part of its proceeds this trade pays
   * toward a 1% it owes from an earlier trade; to the seller only, the owed fee its escrow holds on
   * top (part of `funding.sellerFundsAtomic`). Absent when none; never in the other party's view.
   * The debtor's device confirms it (ConfirmedDeal) and accepts only signed terms that carry it.
   */
  buyerFeeOwedAtomic?: string;
  sellerFeeOwedAtomic?: string;
  txHash: string | null;
  /**
   * Settled-without-device proof, phase 2 (migration 970): the trade's `settled` report was recorded
   * after the settled statement shipped, so the moderation service owes a signed settled statement
   * for its sweep (GET /v1/trades/:code/settled-statement). A trader's device that took no part in the
   * settlement then requires it (verified, and its tx proven on its own daemon) before it calls the
   * trade settled; without it, escrow-failed. Set with the report, not when the statement arrives, so
   * a slow statement never reads as "none will come". The device expects one by itself as well for a
   * trade attested after a pinned time, so this can only add to what it expects.
   */
  settledStatementExpected: boolean;
  /**
   * Why the trade was refunded (migration 990, @x2f/trade refundReasonFor), recorded when the refund
   * closed it; to both traders. Null when it was not refunded, or was refunded before 990: the apps
   * then infer the reason from `settling` and `dispute` as before.
   */
  refundReason: RefundReason | null;
  takenAt: string;
  setupBy: string | null;
  fundBy: string | null;
  fundingSeenAt: string | null;
  /** When the seller tapped "Fund escrow" (Revision 2026-10-29b); after it the seller can't walk away. */
  fundStartedAt: string | null;
  securedAt: string | null;
  payBy: string | null;
  /** The buyer's time to pay in minutes, the payment method's, fixed at take (owner p9-6). */
  payWindowMin: number;
  paidAt: string | null;
  confirmBy: string | null;
  /**
   * The trade's confirm window in minutes, fixed at take by the payment type (owner 2026-11-07 F9:
   * 90 for instant types up to 4 days for cash by mail). `confirmBy` is paid time plus this, later by
   * any maintenance; it is also when either side may open a dispute in `paid` (owner p9-4).
   */
  confirmWindowMin: number;
  settleBy: string | null;
  /**
   * When the moderator's watcher reported that a buyer or seller says their side of the
   * settlement is done (Task 9 I/O, lead decision b): from then on the trade waits for the network
   * to show the sweep, and the settle window no longer reverts it. The claim time only, for both
   * traders; nothing else about the moderator. `settleBy` is unchanged (a dispute stays open after it).
   * Null outside `settling`: an escalation from `settling` leaves the claim on the trade, and it is
   * not live there (plan Revision 2026-10-29), so the view never sends it (lead decision M5).
   */
  releaseClaimedAt: string | null;
  pausedAt: string | null;
  closedAt: string | null;
  /**
   * Plan 7 Task 3: when the trade self-destructs (retention/tradePurge.ts `tradeSelfDestruct`, the
   * @x2f/trade rule): 30 days after it closed, or 90 days after its last dispute closed; null while
   * it has no date (open, a dispute or appeal open, a cancel waiting for Confirm cancel). The same
   * for both traders. The device deletes its own copies then too.
   */
  deleteAt: string | null;
  /** The seller's "Confirm cancel" after a buyer-cancel refund (owner 2026-10-29); null until then. */
  cancelConfirmedAt: string | null;
  /** When the seller's Confirm cancel became available; the trade closes by itself 48 h later (owner 2026-10-29). */
  cancelConfirmableAt: string | null;
  /**
   * When the seller first nudged the buyer after the escrow was secured (migration 119); null = not
   * yet. A record only: nudges are optional (owner 8 Nov, p6-1), the seller's cancel needs none.
   */
  sellerNudgedAt: string | null;
  nextDeadline: string | null;
  serverNow: string;
}

/** The extra facts a view needs that are not trade fields. */
export interface ViewContext {
  counterparty: TraderSummary;
  /** Task 3's method profile for `t.methodId` (`tradeViewProfile`), or null. */
  profile: TradeViewProfile | null;
  sellerWalletApp: string | null;
  /** `trades.method_instructions` (J-16, 490); absent → ''. */
  paymentInstructions?: string;
  /** See `TradeView.appealUntil`. */
  appealUntil?: Date | null;
  /** See `TradeView.deleteAt`; absent → null. */
  deleteAt?: Date | null;
  /** See `TradeView.lienRecoveryAtomic`: the trade's reserved recovery, or null. */
  lienRecoveryAtomic?: bigint | null;
  /** See `TradeView.buyerFeeOwedAtomic`: the trade's reserved buyer owed fee, or null. */
  buyerFeeOwedAtomic?: bigint | null;
}

/** What the escrow received, as the buyer may see it: less the seller's lien extra and owed fee, never below 0. */
function buyerSeesReceived(t: Trade): bigint {
  const extra = (t.sellerLienRecoveryAtomic ?? 0n) + (t.sellerFeeOwedAtomic ?? 0n);
  return t.receivedAtomic > extra ? t.receivedAtomic - extra : 0n;
}

/**
 * The single serializer for a trade (Task 6). Throws for a viewer who is not a participant; the
 * route answers 404 before calling it.
 */
export function toTradeView(t: Trade, viewerId: string, serverNow: Date, ctx: ViewContext): TradeView {
  const role = roleOf(t, viewerId);
  if (role === null) throw new Error('not a participant');
  const unfunded = t.state === 'setup' || t.state === 'funding';
  const view: TradeView = {
    code: t.code,
    role,
    poster: t.poster,
    state: t.state,
    counterparty: ctx.counterparty,
    methodId: t.methodId,
    paymentInstructions: t.securedAt === null ? null : (ctx.paymentInstructions ?? ''),
    profile: ctx.profile,
    amountAtomic: t.amountAtomic.toString(),
    fiatCents: t.fiatCents.toString(),
    lockedRate: { currency: t.lockedRate.currency, centsPerXmr: t.lockedRate.centsPerXmr.toString() },
    maxFiatCents: t.maxFiatCents.toString(),
    grown: t.grown
      ? { at: t.grown.at.toISOString(), fromAtomic: t.grown.fromAtomic.toString(), fromFiatCents: t.grown.fromFiatCents.toString() }
      : null,
    // Review of feat/seller-lien item 2 (privacy): the buyer is never told of the seller's lien, so
    // the buyer's figure leaves out the seller's extra (what it would read without the lien).
    receivedAtomic: (role === 'buyer' ? buyerSeesReceived(t) : t.receivedAtomic).toString(),
    confirmations: t.confirmations,
    releasable: t.releasable,
    releasableEtaMin: releasableEta(t),
    funding:
      role === 'seller' && unfunded
        ? {
            sellerFundsAtomic: t.sellerFundsAtomic.toString(),
            escrowAddress: t.escrowAddress,
            uri: t.escrowAddress === null ? null : moneroUri(t.escrowAddress, t.sellerFundsAtomic),
            walletApp: ctx.sellerWalletApp,
          }
        : null,
    extensions: t.extensions,
    cancelProposedBy: t.cancelProposedBy,
    settling: t.settling,
    dispute: t.dispute ? { by: t.dispute.by, at: t.dispute.at.toISOString() } : null,
    appealUntil: ctx.appealUntil ? ctx.appealUntil.toISOString() : null,
    ...(role === 'buyer' && typeof ctx.lienRecoveryAtomic === 'bigint' ? { lienRecoveryAtomic: ctx.lienRecoveryAtomic.toString() } : {}),
    ...(role === 'seller' && (t.sellerLienRecoveryAtomic ?? 0n) > 0n ? { sellerLienRecoveryAtomic: t.sellerLienRecoveryAtomic!.toString() } : {}),
    ...(role === 'buyer' && typeof ctx.buyerFeeOwedAtomic === 'bigint' ? { buyerFeeOwedAtomic: ctx.buyerFeeOwedAtomic.toString() } : {}),
    ...(role === 'seller' && (t.sellerFeeOwedAtomic ?? 0n) > 0n ? { sellerFeeOwedAtomic: t.sellerFeeOwedAtomic!.toString() } : {}),
    txHash: t.txHash,
    settledStatementExpected: t.settledStatementExpected === true,
    refundReason: t.refundReason ?? null,
    takenAt: t.takenAt.toISOString(),
    setupBy: iso(t.setupBy),
    fundBy: iso(t.fundBy),
    fundingSeenAt: iso(t.fundingSeenAt),
    fundStartedAt: iso(t.fundStartedAt),
    securedAt: iso(t.securedAt),
    payBy: iso(t.payBy),
    payWindowMin: t.payWindowMin,
    paidAt: iso(t.paidAt),
    confirmBy: iso(t.confirmBy),
    confirmWindowMin: t.confirmWindowMin,
    settleBy: iso(t.settleBy),
    releaseClaimedAt: t.state === 'settling' ? iso(t.releaseClaimedAt) : null,
    pausedAt: iso(t.pausedAt),
    closedAt: iso(t.closedAt),
    deleteAt: iso(ctx.deleteAt ?? null),
    cancelConfirmedAt: iso(t.cancelConfirmedAt),
    cancelConfirmableAt: iso(t.cancelConfirmableAt),
    sellerNudgedAt: iso(t.sellerNudgedAt),
    nextDeadline: iso(nextDeadline(t)),
    serverNow: serverNow.toISOString(),
  };
  if (role === t.poster) view.fee = { atomic: t.feeAtomic.toString() };
  return view;
}
