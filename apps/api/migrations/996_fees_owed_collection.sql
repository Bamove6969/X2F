-- Owed fees collected from the debtor's next completed trades (Revision 2026-10-29c, R41; Plan 3
-- "Fees", Plan 4 Task 12; lead defaults of 2 Dec 2026, owner deciding: docs/lien-recovery.md "Owed
-- fees"). A `fees_owed` row (migration 400) is the 1% a dispute loser with nothing in the escrow still
-- owes. Each later trade of that account reserves part of it at take, fixed in the signed terms
-- (@x2f/trade feeOwed.ts): a buyer pays it out of its proceeds, a seller funds it on top of amount +
-- fee. A completed trade (release, dispute-buyer, seen on chain) pays it with the trade's own 1% to
-- X2F's fee outputs and raises `fees_owed.collected_atomic`; a refund returns it and collects nothing.
--
-- 1. fee_owed_holds: what a trade in progress reserved against one owed fee, per side. A trade may
--    collect several owed fees of its debtor (oldest first), and both parties may owe. `open` ->
--    `collected` (the completed payout was seen on chain; `fees_owed` rises in the same transaction)
--    or `released` (refunded, cancelled before an escrow, or stale: nothing was collected). Two
--    concurrent trades never reserve the same remainder: at take `free = amount - collected - open
--    holds that still count`, under the owed fee's row lock (after the liens': lock order trade ->
--    dispute -> totals -> accounts -> liens and owed fees -> chats).
create table fee_owed_holds (
  id uuid primary key default gen_random_uuid(),
  fee_owed_id uuid not null references fees_owed (id),
  trade_code text not null,
  debtor_side text not null check (debtor_side in ('buyer', 'seller')),
  amount_atomic numeric(30, 0) not null check (amount_atomic > 0),
  status text not null default 'open' check (status in ('open', 'collected', 'released')),
  created_at timestamptz not null,
  closed_at timestamptz,
  check ((status = 'open') = (closed_at is null)),
  unique (fee_owed_id, trade_code, debtor_side)
);
create index fee_owed_holds_open on fee_owed_holds (fee_owed_id) where status = 'open';
create index fee_owed_holds_trade on fee_owed_holds (trade_code, debtor_side);

-- A hold only closes, once; its debt, trade, side and amount never change.
create function fee_owed_holds_guard() returns trigger
  language plpgsql
  set search_path = pg_catalog
as $$
begin
  if tg_op in ('DELETE', 'TRUNCATE') then
    raise exception 'owed fee holds are never deleted' using errcode = 'insufficient_privilege';
  end if;
  if new.id <> old.id or new.fee_owed_id <> old.fee_owed_id or new.trade_code <> old.trade_code or new.debtor_side <> old.debtor_side
     or new.amount_atomic <> old.amount_atomic or new.created_at <> old.created_at or old.status <> 'open' then
    raise exception 'an owed fee hold only closes, once' using errcode = 'insufficient_privilege';
  end if;
  return new;
end
$$;
create trigger fee_owed_holds_guard before update or delete on fee_owed_holds for each row execute function fee_owed_holds_guard();
create trigger fee_owed_holds_no_truncate before truncate on fee_owed_holds for each statement execute function fee_owed_holds_guard();

-- 2. trades.seller_fee_owed_atomic: the owed fee the seller funds, fixed at take (the sum of the
--    trade's seller holds, and the signed terms' `sellerFeeOwedAtomic`). Part of
--    `seller_funds_atomic` (@x2f/trade escrowPlan); growth never counts it. 0: none. Written once by
--    the take and never changed, so the funding plan stays what the seller accepted. The buyer's
--    figure is not part of the funding plan: it is the sum of the trade's open buyer holds.
alter table trades add column seller_fee_owed_atomic numeric(30, 0) not null default 0 check (seller_fee_owed_atomic >= 0);

create function trades_seller_fee_owed_fixed() returns trigger
  language plpgsql
  set search_path = pg_catalog
as $$
begin
  if new.seller_fee_owed_atomic is distinct from old.seller_fee_owed_atomic then
    raise exception 'a trade''s seller owed fee never changes' using errcode = 'integrity_constraint_violation';
  end if;
  return new;
end
$$;
create trigger trades_seller_fee_owed_fixed before update on trades for each row execute function trades_seller_fee_owed_fixed();
