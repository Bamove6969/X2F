/**
 * Burned names (Plan 7 Task 18, owner 2026-10-29b): the display name and the login name of a
 * deleted account are never used again, by anyone, however long after. Stored in `burned_names`
 * (migration 950) only as keyed tags with no account id and no date: a name is tagged exactly as a
 * login name is (accounts.ts `loginTag`, under a key of X2F_LOGIN_NAME_KEYS), because a login name
 * exists only as that tag (FU-D). Checked in both namespaces inside `namesTaken` (accounts.ts), with
 * the ban list, so a burned name can be neither a display name nor a login name: 409
 * `names-unavailable` at the end of a sign-up, and a burned display name already 409
 * `display-name-taken` early (`assertDisplayNameFree`; display names are public).
 */
import { loginTag, loginTags } from '../accounts.js';
import type { Config } from '../config.js';
import type { Queryable } from '../db/pool.js';

/**
 * SQL: true when any of `$<ids>` (smallint[]) / `$<ids + 1>` (bytea[]) is a burned name's tag;
 * `kind` limits it to one kind (default either).
 */
export const burnedTagSql = (ids: number, kind?: 'display' | 'login'): string =>
  `exists (select 1 from burned_names bn
            where (bn.tag_key_id, bn.name_hash) in (select * from unnest($${ids}::smallint[], $${ids + 1}::bytea[]))${kind === undefined ? '' : ` and bn.kind = '${kind}'`})`;

/**
 * True when the display key is a burned DISPLAY name, under any key of the ring. Only display names:
 * this answers early, and a burned private login name must never be told apart from any other
 * taken name (`namesTaken` finds it at the end, generically), as `displayNameBanned` does.
 */
export async function displayNameBurned(db: Queryable, config: Config, key: string): Promise<boolean> {
  const t = loginTags(config, key);
  const { rows } = await db.query<{ burned: boolean }>(`select ${burnedTagSql(1, 'display')} as burned`, [t.ids, t.tags]);
  return rows[0]!.burned;
}

/**
 * Inside the delete's transaction, under the account lock and before the names leave the row: burns
 * the account's display name (tagged under the current ring key) and its login name (its stored tag,
 * under the key it is stored under). A pre-009 account whose login name is its display name burns
 * one tag. Throws when the account holds no display name to burn (fail closed: nothing is deleted).
 */
export async function burnNames(db: Queryable, config: Config, accountId: string): Promise<void> {
  const { rows } = await db.query<{ display_key: string; login_tag: Buffer | null; login_tag_key_id: number | null; login_key: string | null }>(
    'select display_key, login_tag, login_tag_key_id, login_key from accounts where id = $1',
    [accountId],
  );
  const a = rows[0];
  if (!a) throw new Error('burnNames: account missing');
  const ring = config.loginNameKeys;
  const key = ring.keys.get(ring.current);
  if (key === undefined) throw new Error('burnNames: no current login-name key');
  const burns: { tag: Buffer; keyId: number; kind: 'display' | 'login' }[] = [{ tag: loginTag(key, a.display_key), keyId: ring.current, kind: 'display' }];
  if (a.login_tag !== null && a.login_tag_key_id !== null) burns.push({ tag: a.login_tag, keyId: a.login_tag_key_id, kind: 'login' });
  // A row from before FU-D's tool still holding its login name in plaintext (the API refuses to
  // start with one, `assertLoginNamesTagged`; kept for safety).
  else if (a.login_key !== null) burns.push({ tag: loginTag(key, a.login_key), keyId: ring.current, kind: 'login' });
  for (const b of burns) {
    await db.query('insert into burned_names (name_hash, tag_key_id, kind) values ($1, $2, $3) on conflict (name_hash) do nothing', [b.tag, b.keyId, b.kind]);
  }
}
