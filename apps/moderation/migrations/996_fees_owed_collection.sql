-- Owed fees collected from the debtor's later trades (Revision 2026-10-29c, R41; API migration 996;
-- docs/lien-recovery.md "Owed fees"). This service signs a trade's `buyerFeeOwedAtomic` /
-- `sellerFeeOwedAtomic` only against its own record of the debts (apps/moderation feeOwed.ts), never
-- on the API's word.
--
-- mod_fees_owed: each owed fee it checked: the disputed trade it attested, the dispute's number, the
-- debtor's side there (always that trade's poster) and account as the API named it the first time,
-- and the amount (at most that trade's 1% as this service recorded it). Pinned on first sight: a later
-- work item naming another source, debtor or amount for the same debt is refused. Security review B1:
-- at most one debt per source trade and side (a trade's poster owes its 1% once), so a compromised
-- API cannot collect the same 1% again under a new id or dispute number.
create table mod_fees_owed (
  fee_owed_id text primary key,
  source_code text not null,
  dispute_seq integer not null check (dispute_seq >= 1),
  debtor_side text not null check (debtor_side in ('buyer', 'seller')),
  debtor text not null,
  amount_atomic numeric(30, 0) not null check (amount_atomic > 0),
  created_at timestamptz not null default now()
);
create unique index mod_fees_owed_one_per_source on mod_fees_owed (source_code, debtor_side);

-- mod_fee_owed_collections: every part of an owed fee it signed into a trade's terms, counted against
-- the debt so that across all trades it never signs more than is owed. One row per trade, side and
-- debt, written in the transaction that stores the signed attestation. `freed_at`: the watcher saw
-- the trade end without paying it (as mod_lien_recoveries, freed and unfreed with them); a freed part
-- no longer counts. Never deleted; the trade shred blanks `trade` and keeps the row.
create table mod_fee_owed_collections (
  id bigint generated always as identity primary key,
  trade text not null,
  debtor_side text not null check (debtor_side in ('buyer', 'seller')),
  fee_owed_id text not null references mod_fees_owed (fee_owed_id),
  amount_atomic numeric(30, 0) not null check (amount_atomic > 0),
  created_at timestamptz not null default now(),
  freed_at timestamptz
);
create unique index mod_fee_owed_collections_trade on mod_fee_owed_collections (trade, debtor_side, fee_owed_id) where trade <> '';
create index mod_fee_owed_collections_debt on mod_fee_owed_collections (fee_owed_id) where freed_at is null;
revoke all on mod_fees_owed, mod_fee_owed_collections from public;
