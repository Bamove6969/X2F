-- Owner Jess, 28 Nov 2026 (PR #120): a trader account is set up with at least two login methods,
-- counted as keys (a second security key or a second passkey counts). The web held sign-up to that
-- rule; the API now does too, for the accounts made under it only.
--
-- `second_method_owed` is set when a trader account is made without a password (register/webauthn,
-- register/pgp finish; auth/setupOnly.ts) and cleared the first time the account is seen holding
-- two login methods. While it is set and the account holds fewer than two:
-- - `POST /v1/account/onboarding/end` is 409 `second-method-required` (sign-up does not finish);
-- - once the creating session's sign-up window is over (it lapsed, "Finish on another device"
--   logged out, or any later login on any device), the session is setup-only, as a password-only
--   account's is (review M2): `me.setupOnly` is true, and it reaches only the routes that add a
--   second method.
-- Every account made before this migration keeps false: existing accounts are not changed (whether
-- to hold them to two methods too is the owner's open question).
alter table accounts add column second_method_owed boolean not null default false;

-- Jabber change paths (apps/api/src/jabber/changePaths.ts): the flag is bookkeeping (it is set in the
-- sign-up transaction and cleared when the second method is seen; that method's add notifies), so a
-- write to it alone queues no notice.
drop trigger jabber_note_change on accounts;
create trigger jabber_note_change after update on accounts for each row
  execute function jabber_note_change('id', 'had_wallet', 'webauthn_user_id', 'login_tag', 'login_tag_key_id', 'login_name', 'login_key', 'last_login_at', 'terms_signature', 'chat_key_epoch', 'second_method_owed');
