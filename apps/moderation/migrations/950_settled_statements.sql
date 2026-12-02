-- Settled-without-device proof, phase 1 (lead call: option C, hybrid; apps/moderation settled.ts).
-- Moderation number 950 (the API's is 960_settled_statements; its 950 is 950_delete_account).
--
-- mod_settled_statements: the settled statement (@x2f/trade SettledStatement: trade, escrow address,
-- kind, tx hash, tx secret key) this service signed for each sweep its watcher counted and the API
-- accepted as `settled`, kept until the API took it (`posted_at`) or refused it for good (`refused`,
-- the API's reason). One per (trade, tx): the same sweep again changes nothing. It holds the sweep's
-- tx secret key, so it goes with the trade (the trade shred, TRADE_SHRED_TABLES). That key is not a
-- spend secret: it only proves where this one tx paid (check_tx_key) and can never move coins.
create table mod_settled_statements (
  trade text not null,
  tx_hash text not null check (tx_hash ~ '^[0-9a-f]{64}$'),
  statement jsonb not null,
  sig text not null check (sig ~ '^[0-9a-f]{128}$'),
  created_at timestamptz not null default now(),
  posted_at timestamptz,
  refused text,
  primary key (trade, tx_hash)
);

revoke all on mod_settled_statements from public;
