-- Plan 7 Task 18 (owner Q7, 2026-10-29: "Delete my account", yes; Revision 2026-10-29b: both names
-- are burned forever). apps/api/src/account/delete.ts does the delete; this file holds what it needs.
--
-- 1. A deleted account keeps only a tombstone row (trades, disputes, reviews, liens and moderation
--    records name accounts by foreign key, and those records stay until their own auto-delete date,
--    owner 2026-10-29b). The tombstone holds no name, no login and no key: `closed_reason`
--    'deleted', the display name "Deleted user" (what every reader then shows), a display key that
--    no display name can ever have (`deleted:<id>`, longer than any display name), no login tag, a
--    fresh random WebAuthn user id, no Terms signature. The check below holds that in the database.
alter table accounts drop constraint accounts_closed_reason_check;
alter table accounts add constraint accounts_closed_reason_check check (closed_reason in ('inactive', 'deleted'));
alter table accounts add constraint accounts_deleted_holds_nothing check (
  closed_reason is distinct from 'deleted'
  or (login_tag is null and login_tag_key_id is null and login_name is null and login_key is null
      and terms_signature is null and display_key = 'deleted:' || id::text and display_name = 'Deleted user')
);

-- 2. burned_names (owner 2026-10-29b): the display name and the login name of a deleted account are
--    never used again. Each is stored only as a keyed tag (no account id, no date): HMAC-SHA-256
--    under one key of X2F_LOGIN_NAME_KEYS (`tag_key_id`), exactly as a login name is tagged
--    (apps/api/src/accounts.ts `loginTag`), because the login name exists only as that tag (FU-D):
--    there is no plaintext to hash under any other key. The display name is tagged the same way, so
--    both are checked in one namespace inside `namesTaken`, with the ban list (017): a burned name
--    can be neither a display name nor a login name. Retiring a ring key retires the burns tagged
--    under it, as it does the bans: keep old keys in the ring.
create table burned_names (
  name_hash bytea primary key check (octet_length(name_hash) = 32),
  tag_key_id smallint not null check (tag_key_id between 1 and 32767),
  kind text not null check (kind in ('display', 'login'))
);

-- Burned forever: a row is never changed or removed.
create function burned_names_forever() returns trigger
  language plpgsql
  set search_path = pg_catalog
as $$
begin
  raise exception 'burned names are kept forever' using errcode = 'insufficient_privilege';
end
$$;
create trigger burned_names_forever before update or delete on burned_names for each row execute function burned_names_forever();
create trigger burned_names_no_truncate before truncate on burned_names for each statement execute function burned_names_forever();

-- 3. The team log goes with a deleted account: 855's append-only rule let a row go only once its
--    account row was gone (a cascade); a deleted account keeps a tombstone, so its rows may also go
--    once the account is marked deleted. Every other change is refused exactly as before.
create or replace function team_audit_append_only() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    -- The cascade from deleting the account has already removed the account row; a deleted
    -- account's tombstone (950) lets its log go too.
    if exists (select 1 from accounts where id = old.account_id and closed_reason is distinct from 'deleted') then
      raise exception 'team_audit is append-only';
    end if;
    return old;
  end if;
  if new.trade_code is null and old.trade_code is not null
     and new.id = old.id and new.account_id = old.account_id and new.member_id is not distinct from old.member_id
     and new.at = old.at and new.action = old.action and new.detail = old.detail
     and new.actor_kind = old.actor_kind and new.subject_id is not distinct from old.subject_id
     and new.category = old.category and new.trade_commit is not distinct from old.trade_commit
     and new.prev_hash is not distinct from old.prev_hash and new.hash = old.hash then
    return new;
  end if;
  raise exception 'team_audit is append-only';
end
$$;

-- 4. No running totals come back for a deleted account. The delete removes its row; a later writer
--    (lockPartyTotals in a dispute action on one of its kept trades, a trade purge) would otherwise
--    insert an empty one again. The insert is skipped, not refused, so the other party's row is
--    still written and the action goes on.
create or replace function account_traded_totals_not_deleted() returns trigger language plpgsql as $$
begin
  if exists (select 1 from accounts where id = new.account_id and closed_reason = 'deleted') then
    return null;
  end if;
  return new;
end
$$;
create trigger account_traded_totals_not_deleted before insert on account_traded_totals
  for each row execute function account_traded_totals_not_deleted();
