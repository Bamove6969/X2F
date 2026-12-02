-- Plan 6 Task 18 (spec 6.4): each trader's escrow-key backup for a trade, encrypted on their own
-- device to their own PGP key (apps/web/src/escrow/backup.ts). The API stores only the armored
-- ciphertext and never sees a key share or a wallet password. One row per trade and side; a write
-- must carry a strictly greater `version` than the stored one (PUT /v1/trades/:code/escrow-backup).
-- It goes with its trade (on delete cascade: the whole-trade purge, 30 days after close or later,
-- and the trade shred), so it never outlives the trade the device keeps its escrow store for.
create table escrow_backups (
  code text not null references trades (code) on delete cascade,
  role text not null check (role in ('buyer', 'seller')),
  version bigint not null check (version > 0),
  armored text not null check (octet_length(armored) <= 65536 and armored like '-----BEGIN PGP MESSAGE-----%'),
  updated_at timestamptz not null,
  primary key (code, role)
);
