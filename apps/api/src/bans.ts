/**
 * The ban list (owner, 2 Nov 2026; docs/design-hold-model-2026-11-02.md): when an account is
 * banned, its usernames (display name and login name), its PGP key fingerprints and its secure
 * Jabber account are recorded, and none of them can be used again. Of a PGP key, only what the
 * account has shown it controls (security review 8 Nov I1, `bannableFingerprints`): the primary
 * key, every subkey a code was encrypted to and proved (`pgp_keys.proved_subkeys`), and signing
 * subkeys with a valid binding and back-signature. Anyone can append another person's key to their
 * own as a subkey; banning that would ban the other person.
 * Not tracked: Monero addresses, payment details, IP addresses, device fingerprints.
 *
 * Storage (migration 017): only keyed tags under X2F_LOGIN_NAME_KEYS, matched under every key of
 * the ring, as login names are since FU-D. Names are tagged exactly as login names are
 * (`loginTag`), so they are checked inside `namesTaken` (accounts.ts) with every other name rule,
 * in one namespace: a banned display name can be neither a display nor a login name, and the same
 * for a banned login name. Fingerprints and Jabber addresses get their own `banTag`.
 *
 * Where each check runs:
 * - names: `createAccount`, `setLoginName` and a login name waiting out the hold (all through
 *   `namesTaken`: 409 `names-unavailable`, never saying why); a banned display name is also
 *   refused early by `assertDisplayNameFree` (409 `display-name-taken`; display names are public).
 * - PGP keys: `assertKeyNotBanned` (409 `key-unavailable`) only where a key is written, after its
 *   code proved it: `insertPgpKey` (sign-up, a team member's and a staff invitee's join) and
 *   `applyPgpKey` (an added key, at once or when the hold ends). Never at a start: a check there
 *   would tell anyone, with no login and no proof, whether a key is banned (lead review 2026-11-06
 *   item 1). A login's key refresh checks the merged key before writing it (`pgp.ts` login finish).
 * - Jabber: `jabberBanned` (409 `jabber-address-unavailable`) in the Jabber alert set-up
 *   (jabber/routes.ts), at `POST /v1/account/jabber/verify` once the code proved the address. Never
 *   at the test message, for the same reason as keys: it would answer anyone logged in, with no proof.
 *   An address proven before the ban stays live on the account that proved it (the check runs only
 *   when an address is proven, never on sending): the banned account's own alerts keep going to it,
 *   as its own PGP keys still log it in (review MF2).
 *
 * The ban action itself is staff-side: a permanent site ban (staff/bans.ts) calls `recordBan` in
 * its own transaction.
 */
import { domainToASCII } from 'node:url';
import { createHmac } from 'node:crypto';
import * as openpgp from 'openpgp';
import { loginTag, loginTags } from './accounts.js';
import type { Deps } from './app.js';
import type { Config } from './config.js';
import type { Queryable } from './db/pool.js';
import { ApiError } from './errors.js';
import { openJid } from './jabber/address.js';

export type BannedKind = 'display-name' | 'login-name' | 'pgp-fingerprint' | 'jabber';

/** Domain separation of the fingerprint and Jabber tags (names use `loginTag`'s own). */
const BAN_TAG_CONTEXT: Record<Exclude<BannedKind, 'display-name' | 'login-name'>, string> = {
  'pgp-fingerprint': 'x2f/ban/pgp-fingerprint\0',
  jabber: 'x2f/ban/jabber\0',
};

/** The tag of a fingerprint (lower-case hex) or a normalized Jabber address under one ring key. */
export function banTag(key: Uint8Array, kind: 'pgp-fingerprint' | 'jabber', value: string): Buffer {
  return createHmac('sha256', key).update(BAN_TAG_CONTEXT[kind] + value, 'utf8').digest();
}

/** A value's tags under every key of the ring (`ids[i]` ↔ `tags[i]`) and the one under the current key. */
function ringTags(config: Config, kind: BannedKind, value: string): { ids: number[]; tags: Buffer[]; current: Buffer } {
  if (kind === 'display-name' || kind === 'login-name') return loginTags(config, value);
  const ids: number[] = [];
  const tags: Buffer[] = [];
  let current: Buffer | undefined;
  for (const [id, key] of config.loginNameKeys.keys) {
    const t = banTag(key, kind, value);
    ids.push(id);
    tags.push(t);
    if (id === config.loginNameKeys.current) current = t;
  }
  return { ids, tags, current: current! };
}

/**
 * True when `subkey` has a binding signature from `key`'s primary key that verifies (time aside:
 * an expired binding still shows the primary key's holder bound it). A subkey without one is
 * a packet anyone can append (security review 8 Nov I1); `storableKey` drops it.
 */
export async function hasBinding(key: openpgp.Key, subkey: openpgp.Subkey): Promise<boolean> {
  return (await validBindings(key, subkey)).length > 0;
}

async function validBindings(key: openpgp.Key, subkey: openpgp.Subkey): Promise<openpgp.SignaturePacket[]> {
  const data = { key: key.keyPacket, bind: subkey.keyPacket };
  const ok: openpgp.SignaturePacket[] = [];
  for (const sig of subkey.bindingSignatures) {
    try {
      await sig.verify(key.keyPacket, openpgp.enums.signature.subkeyBinding, data, null as unknown as Date);
      ok.push(sig);
    } catch {
      // not a binding by this primary key
    }
  }
  return ok;
}

/**
 * True for a signing subkey whose binding carries a valid back-signature (the embedded primary-key
 * binding signature made by the subkey itself): only the subkey's holder can make one, so it shows
 * the key's holder controls the subkey.
 */
async function signedBack(key: openpgp.Key, subkey: openpgp.Subkey): Promise<boolean> {
  const data = { key: key.keyPacket, bind: subkey.keyPacket };
  for (const sig of await validBindings(key, subkey)) {
    const flags = sig.keyFlags?.[0] ?? 0;
    if ((flags & openpgp.enums.keyFlags.signData) === 0 || !sig.embeddedSignature) continue;
    try {
      await sig.embeddedSignature.verify(subkey.keyPacket, openpgp.enums.signature.keyBinding, data, null as unknown as Date);
      return true;
    } catch {
      // no valid back-signature
    }
  }
  return false;
}

/**
 * The fingerprints of a key a ban records (security review 8 Nov I1), lower-case hex: the primary
 * key, the subkeys in `proved` (a code was encrypted to them and proved; `pgp_keys.proved_subkeys`)
 * and signing subkeys that signed back. Never an unbound subkey, nor an encryption subkey no code
 * proved: anyone can append another person's key to their own as either.
 */
export async function bannableFingerprints(armored: string, proved: readonly string[]): Promise<string[]> {
  const key = await openpgp.readKey({ armoredKey: armored });
  const out = new Set([key.getFingerprint().toLowerCase(), ...proved.map((f) => f.toLowerCase())]);
  for (const s of key.getSubkeys()) if (await signedBack(key, s)) out.add(s.getFingerprint().toLowerCase());
  return [...out];
}

/** Every fingerprint in an armored public key: the primary key's, then each subkey's (lower-case hex). */
export async function keyFingerprints(armored: string): Promise<string[]> {
  const key = await openpgp.readKey({ armoredKey: armored });
  return [key.getFingerprint(), ...key.getSubkeys().map((s) => s.getFingerprint())].map((f) => f.toLowerCase());
}

/**
 * A Jabber (XMPP) address as it is banned and checked: trimmed, without its `/resource`, NFKC
 * (full-width and other compatibility forms fold to plain ones), lower-cased; the domain without a
 * trailing dot and in its ASCII (punycode) form, so `ÉXAMPLE.org.` and `xn--xample-9ua.org` match
 * (lead vendor review, minor). Null when it is not `local@domain` or the domain is not valid.
 */
export function normalizeJabber(jid: string): string | null {
  const bare = jid.trim().split('/')[0]!.normalize('NFKC').toLowerCase();
  const m = /^([^\s@]+)@([^\s@]+)$/.exec(bare);
  if (!m) return null;
  const domain = domainToASCII(m[2]!.replace(/\.$/, ''));
  return domain === '' ? null : `${m[1]}@${domain}`;
}

/** SQL: true when any of `$<ids>` (smallint[]) / `$<ids + 1>` (bytea[]) is a banned tag of a kind in `kinds`. */
export const bannedTagSql = (kinds: readonly BannedKind[], ids: number): string =>
  `exists (select 1 from banned_identifiers b where b.kind in (${kinds.map((k) => `'${k}'`).join(', ')})
             and (b.tag_key_id, b.tag) in (select * from unnest($${ids}::smallint[], $${ids + 1}::bytea[])))`;

/**
 * True when any of `values` (already normalized) is banned as `kind`, under any key of the ring.
 * `exceptAccountId`: rows recorded as that account's own identifiers do not count (review MF2).
 */
async function anyBanned(
  db: Queryable, config: Config, kinds: readonly BannedKind[], tagKind: BannedKind, values: readonly string[], exceptAccountId: string | null = null,
): Promise<boolean> {
  if (values.length === 0) return false;
  const ids: number[] = [];
  const tags: Buffer[] = [];
  for (const v of values) {
    const t = ringTags(config, tagKind, v);
    ids.push(...t.ids);
    tags.push(...t.tags);
  }
  if (exceptAccountId !== null) {
    const { rows } = await db.query<{ banned: boolean }>(
      `select exists (select 1 from banned_identifiers b where b.kind in (${kinds.map((k) => `'${k}'`).join(', ')})
                 and (b.tag_key_id, b.tag) in (select * from unnest($1::smallint[], $2::bytea[]))
                 and b.account_id is distinct from $3::uuid) as banned`,
      [ids, tags, exceptAccountId],
    );
    return rows[0]!.banned;
  }
  const { rows } = await db.query<{ banned: boolean }>(`select ${bannedTagSql(kinds, 1)} as banned`, [ids, tags]);
  return rows[0]!.banned;
}

/**
 * 409 `key-unavailable` when the key's primary fingerprint or any subkey's is on the ban list. Every
 * subkey counts here (a key that carries a banned key in any form is refused), unlike what a ban
 * records (`bannableFingerprints`).
 *
 * Review MF2 (lead call, 12 Nov): `ownAccountId` is the account a login proved the key for. The
 * fingerprints a ban recorded as that account's own (`banned_identifiers.account_id`) never refuse
 * its login, so a site-banned person can still log in and finish open trades (A5); a subkey banned
 * as anyone else's still does. Only the PGP login passes it; adding a key never does.
 */
export async function assertKeyNotBanned(db: Queryable, config: Config, armored: string, o: { ownAccountId?: string } = {}): Promise<void> {
  if (await anyBanned(db, config, ['pgp-fingerprint'], 'pgp-fingerprint', await keyFingerprints(armored), o.ownAccountId ?? null)) {
    throw new ApiError(409, 'key-unavailable');
  }
}

/** True when the display name (its case-insensitive key) is banned as a display name. */
export async function displayNameBanned(db: Queryable, config: Config, displayKey: string): Promise<boolean> {
  return anyBanned(db, config, ['display-name'], 'display-name', [displayKey]);
}

/**
 * True when the address (any case, with or without a resource) is on the ban list; the Jabber
 * set-up's verify step refuses it. A malformed address is not banned (its own setup check refuses it).
 */
export async function jabberBanned(db: Queryable, config: Config, jid: string): Promise<boolean> {
  const bare = normalizeJabber(jid);
  return bare === null ? false : anyBanned(db, config, ['jabber'], 'jabber', [bare]);
}

/**
 * Records values (already normalized: lower-case fingerprints, a bare Jabber address, a name key)
 * as banned, each as its tag under the current ring key. A value already banned is left as it is.
 * Returns how many rows were new.
 */
export async function recordBannedValues(
  db: Queryable,
  config: Config,
  a: { kind: BannedKind; values: readonly string[]; accountId: string | null; now: Date },
): Promise<number> {
  const ring = config.loginNameKeys;
  const key = ring.keys.get(ring.current)!;
  let added = 0;
  for (const v of new Set(a.values)) {
    if (await anyBanned(db, config, [a.kind], a.kind, [v])) continue;
    const tag = a.kind === 'display-name' || a.kind === 'login-name' ? loginTag(key, v) : banTag(key, a.kind, v);
    added += await insertTag(db, { kind: a.kind, keyId: ring.current, tag, accountId: a.accountId, now: a.now });
  }
  return added;
}

async function insertTag(db: Queryable, r: { kind: BannedKind; keyId: number; tag: Buffer; accountId: string | null; now: Date }): Promise<number> {
  const res = await db.query(
    `insert into banned_identifiers (kind, tag_key_id, tag, account_id, banned_at) values ($1, $2, $3, $4, $5)
     on conflict (kind, tag_key_id, tag) do nothing`,
    [r.kind, r.keyId, r.tag, r.accountId, r.now],
  );
  return res.rowCount ?? 0;
}

/**
 * Puts a banned account's identifiers on the ban list (the internal function Plan 4's ban action
 * calls, in its transaction when given one): its display name, its login name (its stored tag,
 * copied as it is: the plaintext is never kept), what it controls of each PGP key on it
 * (`bannableFingerprints`; and the keys the 60-day close kept, M2), its proven Jabber alert address
 * (`jabber_contacts.jid_sealed`, opened under X2F_JABBER_KEYS; none when the deployment has no keys
 * or the blob no longer opens) and `jabber` when given, and for a team account each member login's
 * login name, PGP keys and proven Jabber address (owner G27). Nothing else.
 * Idempotent. Returns how many rows were new.
 */
export async function recordBan(
  deps: Pick<Deps, 'db' | 'config' | 'clock'>,
  accountId: string,
  o: { jabber?: string | null } = {},
): Promise<{ recorded: number }> {
  const { db, config } = deps;
  const now = deps.clock();
  const { rows } = await db.query<{ display_key: string; login_tag: Buffer | null; login_tag_key_id: number | null }>(
    'select display_key, login_tag, login_tag_key_id from accounts where id = $1',
    [accountId],
  );
  const acc = rows[0];
  if (!acc) throw new ApiError(404, 'not-found');
  let recorded = await recordBannedValues(db, config, { kind: 'display-name', values: [acc.display_key], accountId, now });
  recorded += await recordLoginAndKeys(deps, accountId, acc, now);
  // Owner G27 (7 Nov): banning a team account bans its members' entries too: each member login
  // that still exists gives its login name and its PGP keys (a member's display name is a random
  // placeholder on its login account, so there is no public name to ban).
  const members = await db.query<{ id: string; login_tag: Buffer | null; login_tag_key_id: number | null }>(
    `select a.id, a.login_tag, a.login_tag_key_id from team_members m join accounts a on a.id = m.member_account_id
      where m.account_id = $1 order by a.id`,
    [accountId],
  );
  for (const m of members.rows) recorded += await recordLoginAndKeys(deps, m.id, m, now);
  if (o.jabber !== undefined && o.jabber !== null) {
    const bare = normalizeJabber(o.jabber);
    if (bare === null) throw new ApiError(400, 'bad-request');
    recorded += await recordBannedValues(db, config, { kind: 'jabber', values: [bare], accountId, now });
  }
  for (const id of [accountId, ...members.rows.map((m) => m.id)]) {
    const bare = await provenJabber(deps, id);
    if (bare !== null) recorded += await recordBannedValues(db, config, { kind: 'jabber', values: [bare], accountId: id, now });
  }
  return { recorded };
}

/** The account's proven Jabber alert address, normalized; null when it has none or it cannot be opened. */
async function provenJabber(deps: Pick<Deps, 'db' | 'config'>, accountId: string): Promise<string | null> {
  const ring = deps.config.jabberKeys;
  if (ring === null) return null;
  const { rows } = await deps.db.query<{ jid_sealed: Buffer | null }>('select jid_sealed from jabber_contacts where account_id = $1', [accountId]);
  const sealed = rows[0]?.jid_sealed ?? null;
  if (sealed === null) return null;
  try {
    return normalizeJabber(openJid(ring, accountId, sealed));
  } catch {
    // Sealed under a key the ring no longer holds (status `broken`): nothing to read.
    return null;
  }
}

/** One account's login name (its stored tag, copied as it is) and what a ban records of its PGP keys. */
async function recordLoginAndKeys(
  deps: Pick<Deps, 'db' | 'config'>,
  accountId: string,
  acc: { login_tag: Buffer | null; login_tag_key_id: number | null },
  now: Date,
): Promise<number> {
  const { db, config } = deps;
  let recorded = 0;
  if (acc.login_tag !== null && acc.login_tag_key_id !== null) {
    recorded += await insertTag(db, { kind: 'login-name', keyId: acc.login_tag_key_id, tag: acc.login_tag, accountId, now });
  }
  const fingerprints = await keysBannable(deps, accountId);
  // Security review 8 Nov M2: the keys of an account the 60-day close closed are gone from
  // pgp_keys (owner G14); the close kept their tags, copied here as they are.
  const closed = await db.query<{ tag_key_id: number; tag: Buffer }>('select tag_key_id, tag from closed_account_keys where account_id = $1', [accountId]);
  for (const r of closed.rows) recorded += await insertTag(db, { kind: 'pgp-fingerprint', keyId: r.tag_key_id, tag: r.tag, accountId, now });
  return recorded + (await recordBannedValues(db, config, { kind: 'pgp-fingerprint', values: fingerprints, accountId, now }));
}

/** What a ban of the account would record of its PGP keys (`bannableFingerprints` of each). */
export async function keysBannable(deps: { db: Queryable; config: Config }, accountId: string): Promise<string[]> {
  const keys = await deps.db.query<{ fingerprint: string; armored_enc: Buffer; proved_subkeys: string[] }>(
    'select fingerprint, armored_enc, proved_subkeys from pgp_keys where account_id = $1',
    [accountId],
  );
  const fingerprints: string[] = [];
  // Imported here, not at the top: auth/pgp.ts imports this module (its key checks), and
  // accounts.ts does too (the name checks), so a static import would close a cycle.
  const { openKey } = await import('./auth/pgp.js');
  for (const k of keys.rows) {
    fingerprints.push(k.fingerprint, ...(await bannableFingerprints(openKey(deps.config, k.armored_enc, k.fingerprint), k.proved_subkeys)));
  }
  return fingerprints;
}

/**
 * Security review 8 Nov M2: keeps, as keyed tags under the current ring key, what a ban would
 * record of the account's PGP keys, before the 60-day close deletes them (owner G14). Only
 * `recordBan` reads them.
 */
export async function keepClosedAccountKeys(deps: { db: Queryable; config: Config }, accountId: string, now: Date): Promise<void> {
  const ring = deps.config.loginNameKeys;
  const key = ring.keys.get(ring.current)!;
  for (const fp of new Set(await keysBannable(deps, accountId))) {
    await deps.db.query(
      `insert into closed_account_keys (account_id, tag_key_id, tag, closed_at) values ($1, $2, $3, $4) on conflict do nothing`,
      [accountId, ring.current, banTag(key, 'pgp-fingerprint', fp), now],
    );
  }
}
