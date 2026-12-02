-- Escrow-key sync: a member's trade access ends at once (owner Jess, 2 Dec 2026: when the lead takes
-- away a member's trade access, "Hold trade keys" or the member, the member loses access to ALL
-- trades, including ones they already opened, not just future ones). apps/api/src/escrowSync/routes.ts.
--
-- In the same transaction as the team change (the triggers below, whatever path makes it):
-- - every trade key sealed to that member's reader key (escrow_blob_wraps) is deleted, for every
--   trade of the team account;
-- - each trade copy that had one is flagged `reseal`: the lead's device, on its next app load, seals
--   that trade's record again under a NEW content key to the readers left (GET /v1/escrow-keys/reseal,
--   then the usual compare-and-swap PUT, which clears the flag). A content key the member copied
--   before then opens no later version of the record.
--
-- The revokes: the member removed (removed_at set), "Hold trade keys" (`trades-escrow-keys`)
-- unticked, or the member's own login account disabled. The API also refuses the member's every
-- escrow-key read and trade step from the next request on (requireSession reads the boxes live).
alter table escrow_blobs add column reseal boolean not null default false;

create function escrow_revoke_member(p_member uuid) returns void
  language plpgsql
  set search_path = pg_catalog, public
as $$
begin
  with gone as (
    delete from escrow_blob_wraps w
     using escrow_readers r
     where r.id = w.reader_id and r.member_id = p_member
    returning w.account_id, w.trade_code
  )
  update escrow_blobs b set reseal = true
    from gone
   where b.account_id = gone.account_id and b.trade_code = gone.trade_code;
end
$$;

create function escrow_member_revoked() returns trigger
  language plpgsql
  set search_path = pg_catalog, public
as $$
begin
  if (old.removed_at is null and new.removed_at is not null)
     or ('trades-escrow-keys' = any (old.abilities) and not ('trades-escrow-keys' = any (new.abilities))) then
    perform escrow_revoke_member(new.id);
  end if;
  return new;
end
$$;

create trigger escrow_member_revoked
  after update of removed_at, abilities on team_members
  for each row execute function escrow_member_revoked();

create function escrow_member_login_disabled() returns trigger
  language plpgsql
  set search_path = pg_catalog, public
as $$
declare
  m uuid;
begin
  if new.kind = 'member' and old.disabled_at is null and new.disabled_at is not null then
    for m in select id from team_members where member_account_id = new.id loop
      perform escrow_revoke_member(m);
    end loop;
  end if;
  return new;
end
$$;

create trigger escrow_member_login_disabled
  after update of disabled_at on accounts
  for each row execute function escrow_member_login_disabled();
