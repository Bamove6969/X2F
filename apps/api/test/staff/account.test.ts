// Lead re-review 6 Nov, items 1 and 2: staff and the owner change their own login methods, end
// sessions, read alerts and subscribe to Web Push on the staff site (they are refused on the trader
// site: owner Q19, Q13). Method changes need a security-key tap bound to the exact change.
import { createECDH, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest';
import type { PushCall, PushTransport } from '../../src/push/send.js';
import { addAlert } from '../../src/alerts.js';
import { SESSION_COOKIE } from '../../src/auth/sessions.js';
import { seedAccount } from '../helpers/accounts.js';
import { codeOf, decrypt, genKey } from '../helpers/pgpKeys.js';
import { fakeAddress } from '../helpers/trades.js';
import { StaffBrowser, errorOf, insertSession, logEntries, seedTap, uniqueName } from '../helpers/staffApp.js';
import { addPgpKey, attestedStaffApps, registerKey, staffWithKeys, tap, type AttestedStaffApps } from '../helpers/staffKeys.js';

const MON_NOON = new Date('2026-11-02T12:00:00Z');
const calls: PushCall[] = [];
const fake: PushTransport = async (call) => {
  calls.push(call);
  return { statusCode: 201 };
};

let t: AttestedStaffApps;
// One owner per database (`one_owner`): made once, shared.
let ownerP: Awaited<ReturnType<typeof staffWithKeys>> | undefined;
const theOwner = async () => (ownerP ??= await staffWithKeys(t, { role: 'owner', keys: 2 }));
beforeAll(async () => {
  t = await attestedStaffApps({ pushTransport: fake });
  t.setNow(MON_NOON);
});
afterAll(async () => t.close());

const methods = async (accountId: string) =>
  (await t.deps.db.query<{ fingerprint: string }>('select fingerprint from pgp_keys where account_id = $1 order by fingerprint', [accountId])).rows.map((r) => r.fingerprint);

describe('one\'s own PGP keys on the staff site', () => {
  it('adds a key: the code proves it, a tap bound to its fingerprint confirms it; a tap for another key adds nothing', async () => {
    const mod = await staffWithKeys(t, { role: 'mod' });
    const fresh = await genKey();
    const add = async (tapId: string) => {
      const start = await mod.browser.post('/staff/v1/account/pgp/start', { publicKey: fresh.publicKey });
      expect(start.statusCode, start.body).toBe(200);
      // The staff site builds its tap from the fingerprint the start names (and shows it first).
      expect(start.json().fingerprint).toBe(fresh.fingerprint.toLowerCase());
      const code = codeOf(await decrypt(start.json().encryptedMessage, fresh.privateKey, undefined, t.deps.clock()));
      return mod.browser.post('/staff/v1/account/pgp/finish', { challengeId: start.json().challengeId, code, tapId });
    };
    const other = await tap(mod, { kind: 'add-pgp-key', fingerprint: 'a'.repeat(40) });
    const wrong = await add(other);
    expect(errorOf(wrong)).toBe('tap-invalid');
    expect(await methods(mod.id)).toEqual([]);
    const ok = await add(await tap(mod, { kind: 'add-pgp-key', fingerprint: fresh.fingerprint.toLowerCase() }));
    expect([ok.statusCode, ok.json()]).toEqual([200, { fingerprint: fresh.fingerprint }]);
    expect(await methods(mod.id)).toEqual([fresh.fingerprint]);
    expect(await logEntries(t.deps, 'staff.method-added')).toContainEqual({ actor_kind: 'staff', detail: JSON.stringify({ method: 'pgp' }) });
    expect(((await mod.browser.get('/staff/v1/account/methods')).json() as Array<{ type: string }>).map((m) => m.type).sort()).toEqual(['pgp', 'security-key']);
  });

  it('removes a key with a tap bound to it; other sessions end; the last way to log in stays (409)', async () => {
    const mod = await staffWithKeys(t, { role: 'mod' });
    const pairA = await addPgpKey(t.deps, mod.id);
    await addPgpKey(t.deps, mod.id);
    const ids = (await t.deps.db.query<{ id: string; fingerprint: string }>('select id, fingerprint from pgp_keys where account_id = $1', [mod.id])).rows;
    const a = ids.find((r) => r.fingerprint === pairA.fingerprint)!.id;
    const b = ids.find((r) => r.fingerprint !== pairA.fingerprint)!.id;
    const other = await insertSession(t.deps, mod.id, 'staff');
    const del = (id: string, tapId: string) => mod.browser.send('DELETE', `/staff/v1/account/methods/pgp/${id}`, { tapId });
    // A tap for another method does not remove this one.
    expect(errorOf(await del(a, await tap(mod, { kind: 'remove-method', methodType: 'pgp', methodId: b })))).toBe('tap-invalid');
    expect((await del(a, await tap(mod, { kind: 'remove-method', methodType: 'pgp', methodId: a }))).statusCode).toBe(204);
    const { rows: live } = await t.deps.db.query('select 1 from sessions where id = $1 and revoked_at is null', [other.sessionId]);
    expect(live).toEqual([]);
    expect((await mod.browser.get('/staff/v1/me')).statusCode).toBe(200);
    expect(await logEntries(t.deps, 'staff.method-removed')).toContainEqual({ actor_kind: 'staff', detail: JSON.stringify({ method: 'pgp' }) });
    // The last PGP key would leave one security key alone: two credentials stay (owner Jess, 2 Dec 2026).
    const last = await del(b, await tap(mod, { kind: 'remove-method', methodType: 'pgp', methodId: b }));
    expect([last.statusCode, errorOf(last)]).toEqual([409, 'last-login-method']);
  });

  it('the owner keeps two security keys (409 owner-needs-two-keys)', async () => {
    const owner = await theOwner();
    await addPgpKey(t.deps, owner.id);
    const keyIds = (await t.deps.db.query<{ id: string }>("select id from webauthn_credentials where account_id = $1 and kind = 'security-key' order by id", [owner.id])).rows.map((r) => r.id);
    const del = async (id: string) =>
      owner.browser.send('DELETE', `/staff/v1/account/methods/security-key/${id}`, { tapId: await tap(owner, { kind: 'remove-method', methodType: 'security-key', methodId: id }) });
    expect(errorOf(await del(keyIds[0]!))).toBe('owner-needs-two-keys');
  });

  it('owner G4 (review P-I1): the owner adds a PGP key only with taps by both owner keys', async () => {
    const owner = await theOwner();
    const fresh = await genKey();
    const intent = { kind: 'add-pgp-key' as const, fingerprint: fresh.fingerprint.toLowerCase() };
    const add = async (taps: { tapId: string; secondTapId?: string }) => {
      const start = await owner.browser.post('/staff/v1/account/pgp/start', { publicKey: fresh.publicKey });
      expect(start.statusCode, start.body).toBe(200);
      const code = codeOf(await decrypt(start.json().encryptedMessage, fresh.privateKey, undefined, t.deps.clock()));
      return owner.browser.post('/staff/v1/account/pgp/finish', { challengeId: start.json().challengeId, code, ...taps });
    };
    const before = await methods(owner.id);
    // One key's tap alone, or the same key twice: not both keys, nothing added.
    expect(errorOf(await add({ tapId: await tap(owner, intent, owner.keys[0]) }))).toBe('both-owner-keys-required');
    const same = await add({ tapId: await tap(owner, intent, owner.keys[0]), secondTapId: await tap(owner, intent, owner.keys[0]) });
    expect([same.statusCode, errorOf(same)]).toEqual([409, 'both-owner-keys-required']);
    expect(await methods(owner.id)).toEqual(before);
    const ok = await add({ tapId: await tap(owner, intent, owner.keys[0]), secondTapId: await tap(owner, intent, owner.keys[1]) });
    expect([ok.statusCode, ok.json()]).toEqual([200, { fingerprint: fresh.fingerprint }]);
    expect(await methods(owner.id)).toContain(fresh.fingerprint);
  });

  it('owner G4 (review P-I1): the owner removes a PGP key only with taps by both owner keys', async () => {
    const owner = await theOwner();
    // Two PGP keys, so one may go (the owner keeps a usable PGP key).
    await addPgpKey(t.deps, owner.id);
    await addPgpKey(t.deps, owner.id);
    const id = (await t.deps.db.query<{ id: string }>('select id from pgp_keys where account_id = $1 order by id limit 1', [owner.id])).rows[0]!.id;
    const intent = { kind: 'remove-method' as const, methodType: 'pgp' as const, methodId: id };
    const del = (b: Record<string, unknown>) => owner.browser.send('DELETE', `/staff/v1/account/methods/pgp/${id}`, b);
    const one = await del({ tapId: await tap(owner, intent, owner.keys[1]) });
    expect([one.statusCode, errorOf(one)]).toEqual([409, 'both-owner-keys-required']);
    const same = await del({ tapId: await tap(owner, intent, owner.keys[1]), secondTapId: await tap(owner, intent, owner.keys[1]) });
    expect([same.statusCode, errorOf(same)]).toEqual([409, 'both-owner-keys-required']);
    expect((await t.deps.db.query('select 1 from pgp_keys where id = $1', [id])).rows).toHaveLength(1);
    const ok = await del({ tapId: await tap(owner, intent, owner.keys[1]), secondTapId: await tap(owner, intent, owner.keys[0]) });
    expect(ok.statusCode, ok.body).toBe(204);
    expect((await t.deps.db.query('select 1 from pgp_keys where id = $1', [id])).rows).toEqual([]);
  });

  it('owner Jess, 2 Dec 2026: a moderator may go down to two security keys and nothing else; never below two credentials', async () => {
    const mod = await staffWithKeys(t, { role: 'mod', keys: 2 });
    await addPgpKey(t.deps, mod.id);
    const pgpId = (await t.deps.db.query<{ id: string }>('select id from pgp_keys where account_id = $1', [mod.id])).rows[0]!.id;
    const gone = await mod.browser.send('DELETE', `/staff/v1/account/methods/pgp/${pgpId}`, { tapId: await tap(mod, { kind: 'remove-method', methodType: 'pgp', methodId: pgpId }) });
    expect(gone.statusCode, gone.body).toBe(204);
    const ids = (await t.deps.db.query<{ id: string }>("select id from webauthn_credentials where account_id = $1 and kind = 'security-key'", [mod.id])).rows;
    expect(ids).toHaveLength(2);
    const res = await mod.browser.send('DELETE', `/staff/v1/account/methods/security-key/${ids[0]!.id}`, {
      tapId: await tap(mod, { kind: 'remove-method', methodType: 'security-key', methodId: ids[0]!.id }),
    });
    expect([res.statusCode, errorOf(res)]).toEqual([409, 'last-login-method']);
  });

  it('owner Jess, 2 Dec 2026: a moderator removes their last security key with a passkey tap (security-key-required is retired)', async () => {
    const mod = await staffWithKeys(t, { role: 'mod', keys: 1 });
    const p1 = t.newKey({ passkey: true });
    const p2 = t.newKey({ passkey: true });
    await registerKey(t.app, mod.id, p1, { passkey: true });
    await registerKey(t.app, mod.id, p2, { passkey: true });
    const keyId = (await t.deps.db.query<{ id: string }>("select id from webauthn_credentials where account_id = $1 and kind = 'security-key'", [mod.id])).rows[0]!.id;
    const res = await mod.browser.send('DELETE', `/staff/v1/account/methods/security-key/${keyId}`, {
      tapId: await tap(mod, { kind: 'remove-method', methodType: 'security-key', methodId: keyId }, p1),
    });
    expect(res.statusCode, res.body).toBe(204);
    const { rows } = await t.deps.db.query<{ has_security_key: boolean }>('select has_security_key from staff_members where account_id = $1', [mod.id]);
    expect(rows[0]!.has_security_key).toBe(false);
    // Two passkeys and nothing else: one may not go.
    const pkId = (await t.deps.db.query<{ id: string }>("select id from webauthn_credentials where account_id = $1 and kind = 'passkey' order by id limit 1", [mod.id])).rows[0]!.id;
    const one = await mod.browser.send('DELETE', `/staff/v1/account/methods/passkey/${pkId}`, {
      tapId: await tap(mod, { kind: 'remove-method', methodType: 'passkey', methodId: pkId }, p2),
    });
    expect([one.statusCode, errorOf(one)]).toEqual([409, 'last-login-method']);
  });

  it('lead call, 2 Dec 2026 (round 3): a moderator keeps their last gate-pinned key (409 last-ruling-key); unpinned keys go as before', async () => {
    const mod = await staffWithKeys(t, { role: 'mod', keys: 2 });
    const pk = t.newKey({ passkey: true });
    await registerKey(t.app, mod.id, pk, { passkey: true });
    await addPgpKey(t.deps, mod.id);
    // As the invite pages leave them: the first security key and the passkey registered through an
    // owner-tapped invite (a staff_key_registrations row each); the second key added some other way.
    const owner = await theOwner();
    const invite = { id: randomUUID(), tokenHash: randomBytes(32).toString('hex'), expiresAt: new Date(MON_NOON.getTime() + 3_600_000) };
    const inviteTap = await seedTap(t.deps, owner.id, { kind: 'create-invite', inviteId: invite.id, role: 'mod', tokenHash: invite.tokenHash, expiresAt: invite.expiresAt.toISOString() });
    const { rows: inv } = await t.deps.db.query<{ id: string }>(
      `insert into staff_invites (id, token_hash, role, hours, created_by, created_at, expires_at, used_at, tap_id, account_id)
       values ($1, $2, 'mod', '"any"', $3, $4, $5, $4, $6, $7) returning id`,
      [invite.id, invite.tokenHash, owner.id, MON_NOON, invite.expiresAt, inviteTap, mod.id],
    );
    const cred = async (kind: string, credentialId: string) =>
      (await t.deps.db.query<{ id: string; credential_id: Buffer }>('select id, credential_id from webauthn_credentials where account_id = $1 and kind = $2 and credential_id = $3', [mod.id, kind, Buffer.from(credentialId, 'base64url')])).rows[0]!;
    const k1 = await cred('security-key', mod.keys[0]!.credentialId);
    const k2 = await cred('security-key', mod.keys[1]!.credentialId);
    const p = await cred('passkey', pk.credentialId);
    for (const c of [k1, p]) {
      await t.deps.db.query('insert into staff_key_registrations (credential_id, invite_id, response, created_at) values ($1, $2, $3, $4)', [c.credential_id, inv[0]!.id, '{}', MON_NOON]);
    }
    const remove = async (type: 'security-key' | 'passkey', id: string, by = mod.keys[1]!) =>
      mod.browser.send('DELETE', `/staff/v1/account/methods/${type}/${id}`, { tapId: await tap(mod, { kind: 'remove-method', methodType: type, methodId: id }, by) });
    // A pinned key while another pinned one stays: removed.
    expect((await remove('security-key', k1.id)).statusCode).toBe(204);
    // The last pinned key: refused, though the login rule would still hold (a key, a PGP key).
    const last = await remove('passkey', p.id);
    expect([last.statusCode, errorOf(last)]).toEqual([409, 'last-ruling-key']);
    expect((await t.deps.db.query('select 1 from webauthn_credentials where id = $1', [p.id])).rows).toHaveLength(1);
    // A key with no registration row goes as before (the passkey and the PGP key stay).
    expect((await remove('security-key', k2.id, pk)).statusCode).toBe(204);
  });

  it('owner Jess, 2 Dec 2026: a moderator with passkeys only adds a payout address with a passkey tap', async () => {
    const mod = await staffWithKeys(t, { role: 'mod', keys: 0 });
    const p1 = t.newKey({ passkey: true });
    await registerKey(t.app, mod.id, p1, { passkey: true });
    await registerKey(t.app, mod.id, t.newKey({ passkey: true }), { passkey: true });
    const address = fakeAddress();
    // The address validator is the wallet's (Task 12); this app has none, so a stand-in says ok.
    const appDeps = t.app.deps as { addresses: unknown };
    const validator = appDeps.addresses;
    appDeps.addresses = { check: async () => 'ok' };
    onTestFinished(() => {
      appDeps.addresses = validator;
    });
    const start = await mod.browser.post('/staff/v1/taps/start', { kind: 'payout-address', address });
    expect(start.statusCode, start.body).toBe(200);
    expect(start.json().options.allowCredentials.map((c: { id: string }) => c.id)).toContain(p1.credentialId);
    const tapId = await tap(mod, { kind: 'payout-address', address }, p1);
    const res = await mod.browser.post('/staff/v1/pay/addresses', { address, tapId });
    expect(res.statusCode, res.body).toBe(200);
    const { rows } = await t.deps.db.query<{ credential_id: string }>('select credential_id from key_taps where id = $1 and used_at is not null', [tapId]);
    expect(rows).toEqual([{ credential_id: p1.credentialId }]);
  });

  it('an unknown type or id is 404; a malformed tap intent is 400', async () => {
    const mod = await staffWithKeys(t, { role: 'mod' });
    expect((await mod.browser.send('DELETE', `/staff/v1/account/methods/password/${randomUUID()}`, { tapId: randomUUID() })).statusCode).toBe(404);
    expect((await mod.browser.send('DELETE', '/staff/v1/account/methods/pgp/nope', { tapId: randomUUID() })).statusCode).toBe(404);
    expect((await mod.browser.post('/staff/v1/taps/start', { kind: 'add-pgp-key', fingerprint: 'xyz' })).statusCode).toBe(400);
    expect((await mod.browser.post('/staff/v1/taps/start', { kind: 'remove-method', methodType: 'totp', methodId: randomUUID() })).statusCode).toBe(400);
  });

  it('GET /staff/v1/account/methods returns exact fields without secrets, reflects live PGP add/remove, and rejects unauthenticated or trader-cookie callers', async () => {
    const mod = await staffWithKeys(t, { role: 'mod' });
    const initialPgp = await addPgpKey(t.deps, mod.id);

    const r1 = await mod.browser.get('/staff/v1/account/methods');
    expect(r1.statusCode, r1.body).toBe(200);
    const list1 = r1.json() as Array<Record<string, unknown>>;
    expect(list1).toHaveLength(2);
    for (const entry of list1) {
      expect(Object.keys(entry).sort()).toEqual(['createdAt', 'id', 'label', 'lastUsedAt', 'type']);
    }
    expect(list1.map((m) => m.type)).toEqual(['pgp', 'security-key']);
    expect(list1[0]!.label).toBe(initialPgp.fingerprint.slice(-16));
    // No secret/private material, full fingerprint, armoured key, or credential IDs leaked.
    expect(r1.body).not.toContain(initialPgp.fingerprint);
    expect(r1.body).not.toContain('BEGIN PGP');
    expect(r1.body).not.toContain(mod.keys[0]!.credentialId);

    // Live reflection after adding a second PGP key.
    const fresh = await genKey();
    const start = await mod.browser.post('/staff/v1/account/pgp/start', { publicKey: fresh.publicKey });
    expect(start.statusCode, start.body).toBe(200);
    const code = codeOf(await decrypt(start.json().encryptedMessage, fresh.privateKey, undefined, t.deps.clock()));
    const addTap = await tap(mod, { kind: 'add-pgp-key', fingerprint: fresh.fingerprint.toLowerCase() });
    expect((await mod.browser.post('/staff/v1/account/pgp/finish', { challengeId: start.json().challengeId, code, tapId: addTap })).statusCode).toBe(200);

    const r2 = await mod.browser.get('/staff/v1/account/methods');
    expect(r2.statusCode, r2.body).toBe(200);
    const list2 = r2.json() as Array<{ id: string; type: string; label: string }>;
    const added = list2.find((m) => m.type === 'pgp' && m.label === fresh.fingerprint.slice(-16));
    expect(added).toBeDefined();
    expect(list2).toHaveLength(3);
    expect(r2.body).not.toContain(fresh.fingerprint);

    // Live reflection after removing the second PGP key.
    const delTap = await tap(mod, { kind: 'remove-method', methodType: 'pgp', methodId: added!.id });
    expect((await mod.browser.send('DELETE', `/staff/v1/account/methods/pgp/${added!.id}`, { tapId: delTap })).statusCode).toBe(204);
    const r3 = await mod.browser.get('/staff/v1/account/methods');
    expect(r3.statusCode, r3.body).toBe(200);
    const list3 = r3.json() as Array<{ id: string; type: string; label: string }>;
    expect(list3.map((m) => [m.type, m.label])).toEqual([['pgp', initialPgp.fingerprint.slice(-16)], ['security-key', list1[1]!.label]]);

    // Unauthenticated caller -> 401.
    const anon = await new StaffBrowser(t.app).get('/staff/v1/account/methods');
    expect([anon.statusCode, errorOf(anon)]).toEqual([401, 'not-authenticated']);

    // Trader-cookie caller (both SESSION_COOKIE and trader token in staff cookie) -> 401.
    const traderId = await seedAccount(t.deps, { loginName: uniqueName('tr') });
    const traderSess = await insertSession(t.deps, traderId, 'trader');
    const traderCookieBrowser = new StaffBrowser(t.app);
    traderCookieBrowser.cookies[SESSION_COOKIE] = traderSess.token;
    const withTraderCookie = await traderCookieBrowser.get('/staff/v1/account/methods');
    expect([withTraderCookie.statusCode, errorOf(withTraderCookie)]).toEqual([401, 'not-authenticated']);
    const withStaffCookie = await new StaffBrowser(t.app).withSession(traderSess.token).get('/staff/v1/account/methods');
    expect([withStaffCookie.statusCode, errorOf(withStaffCookie)]).toEqual([401, 'not-authenticated']);
  });
});

describe('sessions, alerts and push on the staff site', () => {
  it('lists the account\'s live sessions on both sites and ends one; another account\'s is 404', async () => {
    const mod = await staffWithKeys(t, { role: 'mod' });
    const old = await insertSession(t.deps, mod.id, 'trader');
    const list = (await mod.browser.get('/staff/v1/account/sessions')).json() as Array<{ id: string; site: string; current: boolean }>;
    expect(list.map((s) => s.site).sort()).toEqual(['staff', 'trader']);
    expect(list.filter((s) => s.current)).toHaveLength(1);
    expect((await mod.browser.send('DELETE', `/staff/v1/account/sessions/${old.sessionId}`)).statusCode).toBe(204);
    expect(((await mod.browser.get('/staff/v1/account/sessions')).json() as unknown[]).length).toBe(1);
    const stranger = await staffWithKeys(t, { role: 'helper' });
    expect((await stranger.browser.send('DELETE', `/staff/v1/account/sessions/${list.find((s) => s.current)!.id}`)).statusCode).toBe(404);
    expect(await logEntries(t.deps, 'staff.session-ended')).toHaveLength(1);
  });

  it('the owner reads alerts and marks one seen', async () => {
    const owner = await theOwner();
    await addAlert(t.deps.db, owner.id, 'market-prices-paused', { currency: 'GBP' }, t.deps.clock());
    const alerts = (await owner.browser.get('/staff/v1/account/alerts')).json() as Array<{ id: string; kind: string; seenAt: string | null }>;
    expect(alerts.map((a) => a.kind)).toContain('market-prices-paused');
    const a = alerts.find((x) => x.kind === 'market-prices-paused')!;
    expect((await owner.browser.post(`/staff/v1/account/alerts/${a.id}/seen`, {})).statusCode).toBe(204);
    expect(((await owner.browser.get('/staff/v1/account/alerts')).json() as Array<{ id: string; seenAt: string | null }>).find((x) => x.id === a.id)!.seenAt).not.toBeNull();
    expect((await owner.browser.post(`/staff/v1/account/alerts/${randomUUID()}/seen`, {})).statusCode).toBe(404);
  });

  it('lead review M1: marking an alert seen and unsubscribing are logged; a bare DELETE drops only this session\'s subscriptions', async () => {
    const owner = await theOwner();
    await addAlert(t.deps.db, owner.id, 'market-prices-paused', { currency: 'JPY' }, t.deps.clock());
    // The alert just added (batch 9: other alerts of the owner, e.g. a login method's, may be unseen too).
    const a = ((await owner.browser.get('/staff/v1/account/alerts')).json() as Array<{ id: string; kind: string; detail: { currency?: string }; seenAt: string | null }>)
      .find((x) => x.seenAt === null && x.kind === 'market-prices-paused' && x.detail.currency === 'JPY')!;
    const before = (await logEntries(t.deps, 'staff.alert-seen')).length;
    await owner.browser.post(`/staff/v1/account/alerts/${a.id}/seen`, {});
    await owner.browser.post(`/staff/v1/account/alerts/${a.id}/seen`, {}); // already seen: not logged again
    expect(await logEntries(t.deps, 'staff.alert-seen')).toHaveLength(before + 1);
    // Owner-alerts review OA2: the entry names the kind of alert hidden.
    expect(JSON.parse((await logEntries(t.deps, 'staff.alert-seen')).at(-1)!.detail)).toEqual({ kind: 'market-prices-paused' });
    const sub = () => {
      const ecdh = createECDH('prime256v1');
      ecdh.generateKeys();
      return { endpoint: `https://fcm.googleapis.com/fcm/send/${randomBytes(24).toString('base64url')}`, keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') } };
    };
    const other = await insertSession(t.deps, owner.id, 'staff');
    const { StaffBrowser } = await import('../helpers/staffApp.js');
    const second = new StaffBrowser(t.app).withSession(other.token);
    expect((await owner.browser.post('/staff/v1/account/push', sub())).statusCode).toBe(204);
    expect((await second.post('/staff/v1/account/push', sub())).statusCode).toBe(204);
    expect((await owner.browser.send('DELETE', '/staff/v1/account/push')).statusCode).toBe(204);
    const { rows } = await t.deps.db.query('select session_id from push_subscriptions where account_id = $1', [owner.id]);
    expect(rows).toEqual([{ session_id: other.sessionId }]);
    expect((await logEntries(t.deps, 'staff.push-removed')).length).toBeGreaterThan(0);
    await second.send('DELETE', '/staff/v1/account/push');
  });

  it('the owner subscribes on the staff site and the staff app pushes to it; unsubscribe removes it', async () => {
    const owner = await theOwner();
    const ecdh = createECDH('prime256v1');
    ecdh.generateKeys();
    const sub = {
      endpoint: `https://fcm.googleapis.com/fcm/send/${randomBytes(24).toString('base64url')}`,
      keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') },
    };
    expect((await owner.browser.get('/staff/v1/account/push')).json()).toEqual({ vapidPublic: t.deps.config.vapidPublic });
    expect((await owner.browser.post('/staff/v1/account/push', sub)).statusCode).toBe(204);
    calls.length = 0;
    expect(await t.app.push.send(owner.id, 'alert')).toBe(true);
    expect(calls.map((c) => c.subscription.endpoint)).toEqual([sub.endpoint]);
    expect((await owner.browser.send('DELETE', '/staff/v1/account/push', { endpoint: sub.endpoint })).statusCode).toBe(204);
    expect(await t.app.push.send(owner.id, 'alert')).toBe(false);
  });
});
