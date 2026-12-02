-- Settled-without-device proof, phase 2 (apps/moderation settled.ts): the sweeps this watcher counted
-- (the API accepted `settled`) that are its own party's tx but whose secret key could not be read
-- then (PartyHandle.txKeyOf rejected or found none, e.g. the daemon did not answer in time), so no
-- settled statement was kept. A later pass of the trade's watch asks the party again and, with the
-- key, keeps the statement (created_at stays the counting time: the same 7-day posting window), then
-- deletes the row. A row older than SETTLED_STATEMENT_POST_MAX_MS is dropped (logged once): the device
-- that needed the statement then fails closed. One per (trade, tx). It names only the tx and kind (no
-- key), and goes with the trade (the trade shred, TRADE_SHRED_TABLES).
create table mod_settled_pending (
  trade text not null,
  tx_hash text not null check (tx_hash ~ '^[0-9a-f]{64}$'),
  escrow_address text not null,
  kind text not null,
  created_at timestamptz not null default now(),
  primary key (trade, tx_hash)
);

revoke all on mod_settled_pending from public;
