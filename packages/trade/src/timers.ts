/** Trade timers (Global Constraints). All are measured on the server clock. */
export const TIMERS = {
  /**
   * Owner Q11 (6 Nov): the poster has 60 minutes to answer a trade request (pick the trade's wallet)
   * before it closes by itself (was 15).
   */
  setupMin: 60,
  fundMin: 30,
  /**
   * The shortest time to pay, the instant methods' (owner F9). Each trade has its own, the
   * payment method's, fixed at take (`Trade.payWindowMin`, owner p9-6); this is its default.
   */
  payMin: 90,
  extendMin: 30,
  maxExtensions: 2,
  settleMin: 15,
  lapseCosignMin: 30,
  /**
   * The window to open a dispute after a trade closes: 72 hours (owner 2 Dec 2026, decision card,
   * settling p11-17/p11-51; was 48 hours from owner 2026-10-29, and 90 days before that). The only
   * closed trade a dispute can still be opened on is a refunded one, by the buyer (to prove they
   * paid; machine.ts `refunded`), so this is that window. It counts from `closedAt` for every trade,
   * those closed before the change included (rulings-and-lessons.md, R36).
   */
  disputeAfterRefundHours: 72,
} as const;

/** Confirmations after which Monero coins unlock. */
export const UNLOCK_CONFIRMATIONS = 10;

/**
 * Owner 2026-10-29: when the seller never taps "Confirm cancel" after a buyer's cancel, the trade
 * stays in their active trades ("Your input is needed to cancel this trade.") and closes as
 * cancelled this many hours after the button became available (`cancelConfirmableAt`). Frozen by
 * maintenance like every other trade timer.
 */
export const SELLER_CONFIRM_CANCEL_TIMEOUT_H = 48;

const MIN_MS = 60_000;

export function addMin(d: Date, min: number): Date {
  return new Date(d.getTime() + min * MIN_MS);
}
