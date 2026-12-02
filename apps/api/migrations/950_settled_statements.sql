-- Settled-without-device proof, phase 1 (lead call: option C, hybrid): the moderation service's
-- signed statement of the sweep its watcher counted for a trade (@x2f/trade SettledStatement: the
-- trade, the escrow address, the kind, the tx hash and the tx secret key). Posted over the signed
-- internal listener (`settled-statement`) after the `settled` report, checked against
-- MOD_SIGNING_PUBLIC and the trade's own record (escrow, recorded tx, kind) before it is stored, and
-- served to the two traders once the trade is closed, for the tx the trade recorded
-- (GET /v1/trades/:code/settled-statement). A device that took no part in the settlement verifies it
-- itself and proves the tx on its own daemon with the key. One per trade and tx: the first stays.
-- It goes with its trade (on delete cascade: the whole-trade purge and the trade shred).
create table settled_statements (
  code text not null references trades (code) on delete cascade,
  tx_hash text not null check (tx_hash ~ '^[0-9a-f]{64}$'),
  statement jsonb not null,
  sig text not null,
  created_at timestamptz not null default now(),
  primary key (code, tx_hash)
);
