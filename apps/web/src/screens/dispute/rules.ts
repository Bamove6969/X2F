// Pure rules and copy for the trader-side dispute screens (Plan 3 Task 27; spec 2.3, 6.6). Every
// "now" here is the server's clock (useServerClock), never the device's alone (Review Focus 3).
// Copy is from the DisputeOpen, DisputeRoom and DisputeRuling boards; lines marked COPY-UNSIGNED
// have no board yet (spec wording or Plan 4 A8) and wait for the owner's sign-off.
import { REFUND_REASONS, TIMERS, escrowPlan, formatXmr, formatXmrExact, type RefundReason } from '@x2f/trade';
import { formatRemaining, type DurationPart } from '../../ui/Countdown.js';
import { formatDateTime, formatUtcTime } from '../../ui/dates.js';
import type { DisputeReason, DisputeTrade, DisputeView, Party, Reason, RulingView } from './api.js';

/** The buyer's reasons, from the DisputeOpen board. */
export const BUYER_REASONS: readonly (readonly [Reason, string])[] = [
  ['paid', "I paid, but the seller hasn't released"],
  ['silent', "The seller isn't replying"],
  ['terms', 'The seller asked for more money or a different payment'],
  ['other', 'Something else'],
];

/** The seller's reasons, from Plan 4 A8 (no board). COPY-UNSIGNED */
export const SELLER_REASONS: readonly (readonly [Reason, string])[] = [
  ['paid', "I haven't received the payment"],
  ['silent', "The buyer isn't replying"],
  ['terms', 'The buyer asked for something outside the terms'],
  ['other', 'Something else'],
];

export const reasonsFor = (side: Party) => (side === 'buyer' ? BUYER_REASONS : SELLER_REASONS);

/** A reason as the side that chose it wrote it. */
export function reasonLabel(by: Party, r: DisputeReason): string {
  return reasonsFor(by).find(([id]) => id === r)?.[1] ?? 'Something else';
}

/** Owner Q38 via design (board DisputeRoom v119): the line under the hourglass, and on DisputeOpen before filing. COPY-UNSIGNED */
export const HOURGLASS_LINE = "A moderator steps in within 24 h at the most. Usually it's much sooner.";

/**
 * Owner rule (28 Nov, demo note on /trade/:code/dispute): "It will be a rule that mods require video
 * evidence, not just photo evidence to help minimize scams". Shown next to the evidence on
 * DisputeOpen and DisputeRoom (and in the help library, `dispute-evidence`).
 * Owner 30 Nov 2026: a video is a standard evidence upload (screens/proof/AddVideo.tsx, on
 * DisputeRoom once the dispute is open), and X2F doesn't blur or remove anything from videos, so
 * `keep` echoes VIDEO_PRIVACY_BODY (remove location and edit first). The upload is behind the
 * proof-upload flag like the rest of the proof pipeline (proof/flag.ts); a build without it shows
 * `keepOnDevice` instead (VideoEvidenceNotice). COPY-UNSIGNED; DESIGNER-REVIEW (no board draws it).
 */
export const VIDEO_EVIDENCE = {
  title: 'Video evidence is required',
  body: "Moderators need a video, not only photos or screenshots. Record your screen while you open your bank or payment app and show the payment, or show that it didn't arrive. Photos and screenshots alone can be faked.",
  keep: "Once the dispute is open, add the recording under Evidence on the dispute screen. X2F doesn't blur or remove anything from videos, so your video is sent exactly as it is: remove location with your video editor or share sheet first, and crop or cover anything you don't want seen.",
  keepOnDevice: 'Keep the recording on your device until the dispute closes.',
} as const;

export const NOTE_MAX = 1000;
/** The board's appeal form enables "Send appeal" from 10 characters (not counting spaces at the ends). */
export const APPEAL_MIN = 10;

/**
 * The appeal window's length in hours (spec Revision 2026-10-29: 48 h; Plan 4's `appealWindowH`
 * setting defaults to it). The ruling's "(48 h)" reads this, not appealUntil − ruledAt (review N3).
 */
export const APPEAL_WINDOW_H = 48;

const HOUR_MS = 60 * 60_000;
const ms = (iso: string | null): number | null => (iso === null ? null : Date.parse(iso));

/**
 * Whether this side may open a dispute now, mirroring the state machine's `open-dispute` rules
 * (the API decides; this only keeps the screen from sending what would be refused):
 * - securing or secured: the seller only (the buyer can cancel instead until "I've paid");
 * - paid: either side only from confirmBy, the payment method's full wait from "I've paid"
 *   (owner p9-4, 8 Nov; the seller used to dispute at once);
 * - settling: either side once the signing window has passed; the buyer at once while the seller's
 *   cancel refund settles (`auto-refund`: a buyer who paid late, owner 8 Nov p9-2);
 * - refunded: the buyer, until 72 hours after the refund (owner 2 Dec 2026; was 48 hours, before that 90 days).
 * `wait` carries the explanation shown instead of sending anything.
 */
/**
 * The wait before a dispute in words, as the owner says them (2026-11-07 F9): "90 minutes", "3 hours",
 * "24 hours", "2 days", "3 days", "4 days". Whole days from 2 days, whole hours from 2 hours,
 * otherwise minutes.
 */
export function waitInWords(min: number): string {
  const { n, unit } = waitPart(min);
  const word = unit === 'd' ? 'days' : unit === 'h' ? 'hours' : n === '1' ? 'minute' : 'minutes';
  return `${n} ${word}`;
}

/**
 * The same wait as one number and unit, the way a Duration writes it: "90 min", "24 h", "4 d" (the
 * BuyerPaidWaiting board's "90 min" in step 3; the duration rule, design review P1-4). The owner's
 * units, never "1 h 30 min" for the 90-minute wait.
 */
export function waitPart(min: number): DurationPart {
  const DAY = 24 * 60;
  if (min >= 2 * DAY && min % DAY === 0) return { n: String(min / DAY), unit: 'd' };
  if (min >= 120 && min % 60 === 0) return { n: String(min / 60), unit: 'h' };
  return { n: String(min), unit: 'min' };
}

export type Entry = { kind: 'open' } | { kind: 'wait'; text: string; until: Date } | { kind: 'opened' } | { kind: 'none' };

export function disputeEntry(t: DisputeTrade, now: Date): Entry {
  const n = now.getTime();
  if (t.state === 'disputed') return { kind: 'opened' };
  switch (t.state) {
    case 'securing':
    case 'secured':
      // Never the buyer before "I've paid" (design proto review P1, 8 Nov): the machine refuses it (too-early).
      return t.role === 'buyer' ? { kind: 'none' } : { kind: 'open' };
    case 'paid': {
      // Either side from confirmBy, the server's time, which maintenance moves (owner p9-4; 2026-11-06 Q10).
      const by = ms(t.confirmBy);
      if (ms(t.paidAt) === null || by === null) return { kind: 'none' };
      if (n >= by) return { kind: 'open' };
      // The rule in working time ("within 90 minutes"), however long a maintenance paused it.
      // DESIGN: wording (the wait in words only; the sentence is unchanged).
      const window = waitInWords(t.confirmWindowMin);
      return {
        kind: 'wait',
        until: new Date(by),
        text:
          t.role === 'seller'
            ? // COPY-UNSIGNED (owner p9-4: the other side waits the method's full time too).
              `You can open a dispute if the payment hasn't arrived within ${window} of the buyer marking it paid.`
            : `You can open a dispute if the seller hasn't confirmed within ${window} of your payment.`,
      };
    }
    case 'settling': {
      if (t.role === 'buyer' && t.settling === 'auto-refund') return { kind: 'open' };
      const by = ms(t.settleBy);
      return by !== null && n > by ? { kind: 'open' } : { kind: 'none' };
    }
    case 'refunded': {
      // One dispute per trade: a refund that was already disputed (and ruled) offers none again.
      if (t.dispute !== null) return { kind: 'opened' };
      // A cancel itself can't be disputed (owner 2026-10-29, question 4): the buyer's own cancel or
      // one both agreed to. Disputing a refund of the wrong amount is not built yet (coordination.md).
      if (isCancelRefund(t.settling ?? null, t.dispute, t.paidAt)) return { kind: 'none' };
      const closed = ms(t.closedAt);
      if (t.role !== 'buyer' || closed === null) return { kind: 'none' };
      return n <= closed + TIMERS.disputeAfterRefundHours * HOUR_MS ? { kind: 'open' } : { kind: 'none' };
    }
    default:
      return { kind: 'none' };
  }
}

/** How a refunded trade ended: `TradeView.settling` keeps the settle kind after the refund. */
export type SettleKind = 'release' | 'mutual-cancel' | 'buyer-cancel' | 'auto-refund' | 'lapse-refund';

/**
 * Why a refunded trade was refunded. The API records it when the refund closes the trade
 * (`TradeView.refundReason`, API migration 990) and that record wins. A trade refunded before it
 * was recorded (null, or absent from an older API or a live-event view) falls back to the old
 * inference: a trade that had a dispute was refunded by its decision (a moderator's refund to the
 * seller is the `dispute-seller` set, Plan 4 Task 15), otherwise `settling` names the refund.
 */
export function refundReasonOf(t: { refundReason?: unknown; settling?: SettleKind | null; dispute: DisputeTrade['dispute'] }): RefundReason | null {
  if (REFUND_REASONS.includes(t.refundReason as RefundReason)) return t.refundReason as RefundReason;
  if (t.dispute !== null) return 'ruling';
  switch (t.settling ?? null) {
    case 'buyer-cancel':
      return 'buyer-cancel';
    case 'mutual-cancel':
      return 'mutual-cancel';
    case 'auto-refund':
      return 'no-show';
    case 'lapse-refund':
      return 'lapse';
    default:
      return null;
  }
}

/**
 * The buyer's refunded view says why the XMR went back to the seller, for every kind of refund
 * (owner 2026-10-29; the seller is "the seller", never named): the buyer cancelled; the payment
 * time ran out and the seller cancelled; a dispute decision; both agreed to cancel; the funding
 * time ran out. One line per `refundReasonOf` reason. COPY-UNSIGNED (no board).
 */
export function refundReason(reason: RefundReason | null): { title: string; text: string } {
  switch (reason) {
    case 'ruling':
      return {
        title: 'Refunded by the dispute decision',
        text: 'A moderator decided this trade\'s dispute and the XMR went back to the seller. The ruling and its reasons are on the dispute page.',
      };
    case 'buyer-cancel':
      return { title: 'You cancelled this trade', text: `You cancelled, so all the XMR went back to the seller.` };
    case 'no-show':
      return {
        title: 'The payment time ran out',
        // The owner's wording (Plan 3 Revision 2026-10-29, Decision 7). COPY-UNSIGNED
        text: 'Payment time ran out, the seller cancelled; everything in escrow went back to the original owner.',
      };
    case 'mutual-cancel':
      return { title: 'You both cancelled this trade', text: `You and the seller agreed to cancel, so all the XMR went back to the seller.` };
    case 'lapse':
      return { title: 'The funding time ran out', text: `The escrow wasn't fully funded in time, so all the XMR went back to the seller.` }; // COPY-UNSIGNED
    default:
      return { title: 'Refunded', text: `The XMR went back to the seller.` };
  }
}

/**
 * The refund came from a cancel (the buyer's, or both sides'), with no dispute. A cancel itself
 * can't be disputed (owner 2026-10-29, question 4; this replaces Revision 2026-10-29b's "Did you
 * pay before you cancelled? Open a dispute."). Not a no-show (auto) refund, a lapse or a dispute
 * decision, and not a cancel's refund that landed after the buyer marked paid (it keeps the
 * dispute: review I1, the seller holding the refund back until the buyer paid).
 */
export function isCancelRefund(settling: SettleKind | null, dispute: DisputeTrade['dispute'], paidAt: string | null): boolean {
  return dispute === null && paidAt === null && (settling === 'buyer-cancel' || settling === 'mutual-cancel');
}

/**
 * An XMR amount inside a sentence ("1.250000 XMR"): the kit's 6 places, trailing zeros kept, cut and
 * never rounded up (design kit handoff 1.5, kit review 5), like amounts shown on their own.
 */
export function xmrInText(atomic: string | bigint): string {
  return formatXmr(typeof atomic === 'bigint' ? atomic : BigInt(atomic));
}

/**
 * As xmrInText, but for an amount a side must send (review kit round 1, finding 1): exact to the
 * atomic unit (formatXmrExact), so 0.610529733574 is never written as 0.610529. Like every XMR
 * figure (design kit handoff 1.5) it keeps at least 6 places: an aligned amount reads "1.250000".
 */
export function xmrInTextExact(atomic: string | bigint): string {
  return formatXmrExact(typeof atomic === 'bigint' ? atomic : BigInt(atomic));
}

/** "10:14 UTC": a time under a heading that names the day (ui/dates.ts, the one format; review M1). */
export function clockTime(d: Date): string {
  return formatUtcTime(d);
}

/** "16 Oct 2026, 10:14 UTC" (ui/dates.ts, the one date format; review M1). */
export function dayTime(d: Date): string {
  return formatDateTime(d);
}

/** Design X5 (7 Nov): "6 Nov 2026, 15:00 UTC", shown in mono; the same for every viewer. */
export function utcDateTime(d: Date): string {
  return formatDateTime(d);
}

/** "in 23 h" or "in 40 min" (whole hours down, minutes up, as the DisputeRoom board's "(in 23 h)"). */
export function inTime(msLeft: number): string {
  const left = Math.max(0, msLeft);
  if (left >= 60 * 60_000) return `in ${Math.floor(left / (60 * 60_000))} h`;
  return `in ${Math.max(1, Math.ceil(left / 60_000))} min`;
}

/** "38 min" from the dispute opening to the moderator joining (the board's "Replied in 38 min"). */
export function repliedIn(d: DisputeView): string | null {
  if (d.moderator === null) return null;
  return formatRemaining(Date.parse(d.moderator.joinedAt) - Date.parse(d.openedAt), 'minutes');
}

const WALLET_APPS: Record<string, string> = {
  cake: 'Cake Wallet',
  edge: 'Edge',
  feather: 'Feather',
  monerujo: 'Monerujo',
  stack: 'Stack Wallet',
  'monero-gui-cli': 'Monero GUI or CLI',
  'ledger-trezor': 'Ledger or Trezor',
};

/** Which side an outcome pays XMR to from the escrow (none for the after-refund outcomes). */
export function paidSide(outcome: RulingView['outcome']): Party | null {
  if (outcome === 'release-to-buyer') return 'buyer';
  if (outcome === 'refund-to-seller') return 'seller';
  return null;
}

/**
 * Plan 4 Review Focus 4 (Task 21's "winner offline" row), smallest version: a round-1 ruling that
 * pays from the escrow completes only once the winner's own app co-signs the moderator-built set,
 * so while the trade is still `disputed` the other trader reads whom it waits for. Null for the
 * winner, once the payout moved the trade on, after a refund, for round 2 and for a ruling that
 * moves no escrow coins.
 */
export function waitingForWinner(d: DisputeView, trade: Pick<DisputeTrade, 'role' | 'state' | 'counterparty'>): string | null {
  const r = d.ruling;
  if (r === null || r.round !== 1 || d.afterRefund || trade.state !== 'disputed') return null;
  const winner = paidSide(r.outcome);
  if (winner === null || winner === trade.role) return null;
  return `Waiting for ${trade.counterparty} to open X2F. The payout completes when they do.`; // COPY-UNSIGNED
}

/** Who lost (the ruling shows on their profile as a lost dispute); none for no-action. */
export function loserOf(outcome: RulingView['outcome']): Party | null {
  if (outcome === 'release-to-buyer' || outcome === 'seller-sends-xmr' || outcome === 'seller-returns-fiat') return 'seller';
  if (outcome === 'refund-to-seller') return 'buyer';
  return null;
}

/** Whether the ruling is final for this side: the appeal round, or round 1 past its window with no appeal. */
export function rulingFinal(d: DisputeView, now: Date): boolean {
  const r = d.ruling;
  if (r === null) return false;
  if (r.round === 2 || r.appealUntil === null) return true;
  return d.appeal === null && now.getTime() >= Date.parse(r.appealUntil);
}

export interface RulingCopy {
  label: string;
  title: string;
  /** Only for the side the ruling pays, when the API sent the destination. */
  destination: { app: string | null; end: string } | null;
  /** The API reports the ruling's escrow payout executed: "Sent to …" rather than "Goes to …". */
  sent: boolean;
  footer: string;
}

/**
 * The XMR a ruling pays to the side it favours, in atomic units (the escrow fully funded).
 * `sellerExtraAtomic`: the seller's own lien extra (owner 27 Nov 2026), returned with a full
 * reversal; pass it only for the seller's own copy (the buyer is never told of it).
 */
export function paidOutAtomic(outcome: RulingView['outcome'], amountAtomic: string, poster: Party, sellerExtraAtomic = 0n): bigint {
  const amount = BigInt(amountAtomic);
  const plan = escrowPlan({ amountAtomic: amount, poster, sellerLienRecoveryAtomic: sellerExtraAtomic });
  if (outcome === 'release-to-buyer' && poster === 'buyer') return amount - plan.feeAtomic;
  // Owner g63 (7 Nov): a full reversal takes no fee, so the seller gets back all it funded.
  if (outcome === 'refund-to-seller') return plan.sellerFundsAtomic;
  return amount;
}

/**
 * The ruling card's words for this side. `me` is this side, `other` the other trader's display name.
 * Board lines (DisputeRuling, wip/design-brief): "Ruling: release to the buyer", "1.25 XMR goes to
 * you" and the footer. The board's "Sent to Cake Wallet, address ending …k3Fz." once the API
 * reports the payout executed (`ruling.executedAt`); "Goes to …" before it (C11 review I1).
 *
 * The spec, Plan 4 ("A1 dropped", Revision 2026-10-29c) and the owner (Q37, 6 Nov: "at once, with
 * a lien covering a reversal") move the coins at the ruling: the moderator builds and either
 * trader's app co-signs (owner 26 Nov, whichever opens first), appeal or not (escrow/runtime.ts,
 * against the signed ruling statement).
 */
export function rulingCopy(d: DisputeView, me: Party, other: string, amountAtomic: string, _now: Date, poster: Party, sellerExtraAtomic = 0n): RulingCopy {
  const r = d.ruling;
  if (r === null) throw new Error('no ruling');
  // What the seller must send on a seller-sends-xmr ruling: exact, never cut at 6 places.
  const amount = `${xmrInTextExact(amountAtomic)} XMR`;
  // Lead review 7 Nov: what the ruling pays out, as `payoutsFor('dispute-buyer' | 'dispute-seller')`
  // builds it for a fully funded escrow. A release completes the trade and the poster pays the 1%:
  // on a buyer's ad the buyer gets the amount less the fee. A refund is a full reversal (owner g63):
  // no fee, the seller gets back everything it funded.
  // TODO(design, owner g63): the explanation of the fee rule for users (DisputeView.fee).
  // Owner 27 Nov 2026: the seller's own lien extra comes back with a full reversal; only the seller is told.
  const paidOut = `${xmrInText(paidOutAtomic(r.outcome, amountAtomic, poster, me === 'seller' ? sellerExtraAtomic : 0n))} XMR`;
  const otherSide: Party = me === 'buyer' ? 'seller' : 'buyer';
  const nameOf = (p: Party) => (p === me ? 'you' : other);
  let label: string;
  let title: string;
  switch (r.outcome) {
    case 'release-to-buyer':
      label = 'Ruling: release to the buyer';
      title = me === 'buyer' ? `${paidOut} goes to you` : `${paidOut} goes to ${other}`;
      break;
    case 'refund-to-seller':
      label = 'Ruling: refund to the seller'; // COPY-UNSIGNED
      title = me === 'seller' ? `${paidOut} goes to you` : `${paidOut} goes to ${other}`; // COPY-UNSIGNED
      break;
    case 'seller-sends-xmr':
      label = 'Ruling: the seller sends the XMR'; // COPY-UNSIGNED
      title = me === 'seller' ? `You must send ${other} ${amount}` : `${other} must send you ${amount}`; // COPY-UNSIGNED; not-a-refusal: what a ruling asks of a side
      break;
    case 'seller-returns-fiat':
      label = 'Ruling: the seller returns the payment'; // COPY-UNSIGNED
      title = me === 'seller' ? `You must return ${other}'s payment` : `${other} must return your payment`; // COPY-UNSIGNED; not-a-refusal: what a ruling asks of a side
      break;
    case 'no-action':
      label = 'Ruling: no action'; // COPY-UNSIGNED
      title = 'Nothing more happens in this trade'; // COPY-UNSIGNED
      break;
  }
  let destination: RulingCopy['destination'] = null;
  if (r.destination !== null && paidSide(r.outcome) === me) {
    const app = r.destination.walletApp === null ? null : (WALLET_APPS[r.destination.walletApp] ?? null);
    destination = { app, end: r.destination.addressEnd.slice(-4) };
  }
  const loser = loserOf(r.outcome);
  // The board's line, true and neutral on how long: dispute records live exactly as long as the
  // trade (Plan 4 Task 23 / Plan 7 Task 2: the whole trade goes 90 days after its last dispute
  // closes, owner p11-11), and the trade room shows that date (SelfDestruct.tsx). The lost-dispute
  // clause is the board's; a lost dispute still counts as a completed trade and drops no stage
  // (owner 2026-10-29), and it stays on the profile after the purge (701 purged_lost). COPY-UNSIGNED
  let footer = 'This ruling and its evidence are kept with the trade.';
  if (loser !== null) footer += loser === me ? ' It appears on your profile as a lost dispute.' : ` It appears on ${nameOf(otherSide)}'s profile as a lost dispute.`;
  return { label, title, destination, sent: (r.executedAt ?? null) !== null, footer };
}

/**
 * The appeal window's lien sentence (spec Revision 2026-10-29c "Liens": an overturned ruling puts the
 * lien on whoever received the coins), for a ruling that moves the XMR; '' for the others. The
 * receiver reads the board's words; the other side reads who it would fall on (COPY-UNSIGNED).
 */
export function overturnLien(outcome: RulingView['outcome'], me: Party, other: string): string {
  const receiver = paidSide(outcome);
  if (receiver === null) return '';
  // Review O2 (J-06): the lien is the trade's XMR (owner D-006), on a buyer's ad more than the payout. COPY-UNSIGNED
  // not-a-refusal: what an overturned ruling would mean, explained before any appeal (board DisputeRuling)
  if (receiver === me) return " If an appeal overturns the ruling, you get a lien. You can't trade until you pay the trade's XMR back.";
  return ` If an appeal overturns the ruling, ${other} gets a lien until they pay the trade's XMR back.`; // COPY-UNSIGNED
}

/**
 * The line once an appeal is in. Board DisputeRuling: "Appeal sent. A second moderator will look at
 * it. The XMR has already moved; if they overturn the ruling, the other trader gets a lien until they
 * pay it back." Review I1: until the API reports the payout executed (`ruling.executedAt`) the page
 * keeps the lien and drops "The XMR has already moved" (COPY-UNSIGNED); once it is, the board's
 * sentence. The other side's appeal and the receiver's lien are worded to match (COPY-UNSIGNED).
 */
export function appealSentText(d: DisputeView, me: Party, other: string): string {
  const a = d.appeal;
  const r = d.ruling;
  if (a === null || r === null) return '';
  const who = a.by === me ? 'Appeal sent.' : `${other} appealed.`;
  if (d.afterRefund) return `${who} A second moderator will decide.`; // COPY-UNSIGNED
  const receiver = paidSide(r.outcome);
  if (receiver !== null && (r.executedAt ?? null) !== null) {
    // The board's words once the payout ran.
    return receiver === me
      ? `${who} A second moderator will look at it. The XMR has already moved; if they overturn the ruling, you get a lien until you pay it back.` // COPY-UNSIGNED (the receiver's side)
      : `${who} A second moderator will look at it. The XMR has already moved; if they overturn the ruling, the other trader gets a lien until they pay it back.`;
  }
  const lien =
    receiver === null
      ? ''
      : receiver === me
        ? " If they overturn the ruling, you get a lien until you pay the trade's XMR back." // COPY-UNSIGNED (review I1)
        : " If they overturn the ruling, the other trader gets a lien until they pay the trade's XMR back."; // COPY-UNSIGNED (review I1)
  return `${who} A second moderator will look at it.${lien}`;
}

/**
 * Revision 2026-10-29c "Fees on settled disputes": the party who lost a dispute with no money in the
 * escrow still owes the 1%. The sentence is the plan's, COPY-UNSIGNED beyond the owner's meaning.
 * Shown only when the server's dispute view says this side owes it (NEEDS_TASK_12_FEES_OWED).
 */
export function feeOwedLine(atomic: string): string {
  return `This also means you still owe the 1% fee for this trade, equal to ${xmrInText(atomic)} XMR, which will be deducted automatically from your future trades.`;
}

/** A Monero transaction ID or transaction key: 64 lowercase hex characters. */
export function isTxHex(s: string): boolean {
  return /^[0-9a-f]{64}$/.test(s);
}

/**
 * A transaction key as a wallet gives it: the main key, then one more per output when the payment
 * went to a subaddress among other outputs (1 to 17 chunks of 64 hex, as the API's `TX_KEY`).
 */
export function isTxKeyHex(s: string): boolean {
  return /^(?:[0-9a-f]{64}){1,17}$/.test(s);
}
