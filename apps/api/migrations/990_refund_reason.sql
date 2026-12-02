-- Plan 3 Revision 2026-10-29 (coordination.md "Refund reasons", review Minor 1): why a trade was
-- refunded, recorded instead of inferred. Set by the state machine's `settled` event when it closes
-- the trade as `refunded` (@x2f/trade refundReasonFor), written in the same transaction by the
-- store's applyEvent, from the settlement's kind: 'no-show' (auto-refund, the seller's cancel after the
-- time to pay), 'buyer-cancel', 'mutual-cancel', 'lapse' (lapse-refund, the funding time ran out)
-- and 'ruling' (dispute-seller, a dispute decision's refund to the seller). A record only: no
-- amount, payout or ordering reads it. The trade view sends it to both traders (`refundReason`).
--
-- Rows refunded before this migration stay null and the apps keep inferring the reason from
-- `settling` and the dispute, as before; nothing is backfilled.
alter table trades add column refund_reason text
  check (refund_reason in ('no-show', 'buyer-cancel', 'mutual-cancel', 'ruling', 'lapse'));
