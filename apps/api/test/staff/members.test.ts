// Plan 4 Task 7: staff management (members, invites, switch off and on, hours, roles, removal).
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { checkNewTradeTag } from '@x2f/accounts';
import { keyCheckCode, type LoginHours } from '@x2f/staff';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { recordBannedValues } from '../../src/bans.js';
import { verifyLogChain } from '../../src/log/verify.js';
import { codeOf, decrypt, genKey, type Pair } from '../helpers/pgpKeys.js';
import type { SoftAuthenticator } from '../helpers/softAuthenticator.js';
import { SESSION_COOKIE, STAFF_ORIGIN, StaffBrowser, errorOf, insertSession, logEntries, seedStaff, uniqueName } from '../helpers/staffApp.js';
import { seedAccount } from '../helpers/accounts.js';
import { driveTo, seedTrade } from '../helpers/trades.js';
import { applyEvent } from '../../src/trades/store.js';
import { RETENTION_JOBS } from '../../src/retentionJobs.js';
import { purgeStaffInviteLeftovers } from '../../src/staff/invites.js';
import { openTermsSignature, sealTermsSignature } from '../../src/termsSignature.js';
import { SIG } from '../helpers/signature.js';
import { KEY_AAGUID, addPgpKey, attestedStaffApps, resetBudgets, newInvite, registerKey, staffWithKeys, tap, type AttestedStaffApps, type Person } from '../helpers/staffKeys.js';
import { createSoftAuthenticator } from '../helpers/softAuthenticator.js';

const MON_NOON = new Date('2026-11-02T12:00:00Z');
const HOUR = 3_600_000;
const OFFICE: LoginHours = { days: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'], start: '09:00', end: '17:00', tz: 'UTC' };

let t: AttestedStaffApps;
let owner: Person;

beforeAll(async () => {
  t = await attestedStaffApps();
  t.setNow(MON_NOON);
  owner = await staffWithKeys(t, { role: 'owner' });
});
afterAll(async () => t.close());
beforeEach(() => {
  t.setNow(MON_NOON);
  // The in-memory budgets (limits.ts) are per process and shared by all; each test starts full.
  resetBudgets(t);
});

let names = 0;
const loginName = () => `invitee${++names}${Date.now().toString(36)}`;

/** The owner creates an invite (tap and all); returns the token and the reply. */
async function createInvite(role: 'senior' | 'mod' | 'helper', hours: LoginHours = OFFICE) {
  const inv = newInvite(t.deps.clock(), { role });
  const tapId = await tap(owner, inv.intent);
  const res = await owner.browser.post('/staff/v1/invites', { role, hours, inviteId: inv.inviteId, token: inv.token, expiresAt: inv.expiresAt, tapId });
  return { ...inv, res };
}

/** The invitee's browser on the staff origin (no session). */
const invitee = () => new StaffBrowser(t.app);
const acceptUrl = (token: string, step = '') => `/staff/v1/invites/accept/${token}${step}`;

/** The Terms every staff invitee accepts and signs with their names (owner 9 Nov 2026, p11-14). */
const signed = () => ({ acceptedTerms: t.deps.config.termsVersion, termsSignature: SIG });

/**
 * A login name whose Trade Tag `Kes<login>` passes the new-name rules. The base-36 clock part can
 * spell a reserved word on the look-alike skeleton (digits fold to letters: `m0d`, `r00t`, `x2f`),
 * which made this test flaky with 400 `trade-tag-reserved`; such a pick is skipped, never sent.
 */
function safeLoginName(): string {
  for (;;) {
    const n = loginName();
    if (checkNewTradeTag(`Kes${n}`).ok) return n;
  }
}

async function pickNames(b: StaffBrowser, token: string) {
  const n = safeLoginName();
  const res = await b.post(acceptUrl(token, '/account'), { tradeTag: `Kes${n}`, loginName: n, ...signed() });
  return { res, loginName: n, tradeTag: `Kes${n}` };
}

async function addInviteKey(b: StaffBrowser, token: string, key: SoftAuthenticator, kind: 'security-key' | 'passkey' = 'security-key') {
  const start = await b.post(acceptUrl(token, '/key/start'), { kind });
  if (start.statusCode !== 200) return start;
  return b.post(acceptUrl(token, '/key/finish'), { kind, response: key.register(start.json().options, STAFF_ORIGIN) });
}

async function addInvitePgp(b: StaffBrowser, token: string, pair: Pair) {
  const start = await b.post(acceptUrl(token, '/pgp/start'), { publicKey: pair.publicKey });
  if (start.statusCode !== 200) return start;
  const { challengeId, encryptedMessage } = start.json();
  const code = codeOf(await decrypt(encryptedMessage, pair.privateKey, undefined, t.deps.clock()));
  return b.post(acceptUrl(token, '/pgp/finish'), { challengeId, code });
}

/**
 * A whole sign-up: names, a security key (unless `noKey`), one PGP key (two with `twoPgp`), a passkey
 * with `passkey` (owner G3: a moderator holds all three), finish.
 */
async function signUp(token: string, o: { noKey?: boolean; twoPgp?: boolean; passkey?: boolean } = {}) {
  const b = invitee();
  const names = await pickNames(b, token);
  expect(names.res.statusCode, names.res.body).toBe(201);
  const key = t.newKey();
  if (!o.noKey) expect((await addInviteKey(b, token, key)).statusCode).toBe(201);
  expect((await addInvitePgp(b, token, await genKey())).statusCode).toBe(201);
  if (o.twoPgp) expect((await addInvitePgp(b, token, await genKey())).statusCode).toBe(201);
  if (o.passkey) expect((await addInviteKey(b, token, t.newKey({ passkey: true }), 'passkey')).statusCode).toBe(201);
  const finish = await b.post(acceptUrl(token, '/finish'), {});
  return { b, key, finish, ...names };
}

async function accountOf(loginName: string): Promise<string> {
  const { accountIdByLoginName } = await import('../helpers/accounts.js');
  return (await accountIdByLoginName(t.deps, loginName))!;
}

describe('invites', () => {
  it('creates a moderator with a security key; the link works once', async () => {
    const inv = await createInvite('mod');
    expect(inv.res.statusCode, inv.res.body).toBe(201);
    expect(inv.res.json()).toEqual({ inviteId: inv.inviteId, link: `${STAFF_ORIGIN}/invite/${inv.token}`, expiresAt: inv.expiresAt });
    // The token is never stored: only its hash.
    const { rows } = await t.deps.db.query<{ token_hash: string; role: string; tap_id: string }>(
      'select token_hash, role, tap_id from staff_invites where id = $1',
      [inv.inviteId],
    );
    expect(rows).toEqual([{ token_hash: inv.tokenHash, role: 'mod', tap_id: expect.any(String) }]);
    const dump = JSON.stringify((await t.deps.db.query('select * from staff_invites')).rows);
    expect(dump).not.toContain(inv.token);
    expect(await logEntries(t.deps, 'staff.invite-created')).toContainEqual({ actor_kind: 'staff', detail: JSON.stringify({ inviteId: inv.inviteId, role: 'mod' }) });

    const view = await invitee().get(acceptUrl(inv.token));
    expect(view.json()).toEqual({ role: 'mod', hours: OFFICE, expiresAt: inv.expiresAt, resume: null });

    const s = await signUp(inv.token, { passkey: true });
    expect(s.finish.statusCode, s.finish.body).toBe(201);
    const id = await accountOf(s.loginName);
    const { rows: cred } = await t.deps.db.query<{ public_key: Buffer }>("select public_key from webauthn_credentials where account_id = $1 and kind = 'security-key'", [id]);
    expect(s.finish.json()).toEqual({ keyCheckCode: keyCheckCode(new Uint8Array(cred[0]!.public_key)) });
    const { rows: m } = await t.deps.db.query('select role, hours, has_security_key, switched_off_at from staff_members where account_id = $1', [id]);
    expect(m).toEqual([{ role: 'mod', hours: OFFICE, has_security_key: true, switched_off_at: null }]);
    const { rows: a } = await t.deps.db.query('select kind, disabled_at from accounts where id = $1', [id]);
    expect(a).toEqual([{ kind: 'staff', disabled_at: null }]);
    expect(await logEntries(t.deps, 'staff.joined')).toContainEqual({ actor_kind: 'staff', detail: JSON.stringify({ role: 'mod', staffId: id }) });

    // A second use of the link.
    expect(errorOf(await invitee().get(acceptUrl(inv.token)))).toBe('invite-invalid');
    expect(errorOf(await invitee().post(acceptUrl(inv.token, '/account'), { tradeTag: 'Again1', loginName: 'againlogin1' }))).toBe('invite-invalid');
    expect(errorOf(await s.b.post(acceptUrl(inv.token, '/finish'), {}))).toBe('invite-invalid');
  });

  it('the registration challenge is inviteRegistrationChallenge(tokenHash)', async () => {
    const { inviteRegistrationChallenge } = await import('@x2f/staff');
    const inv = await createInvite('mod');
    const b = invitee();
    await pickNames(b, inv.token);
    const start = await b.post(acceptUrl(inv.token, '/key/start'), { kind: 'security-key' });
    expect(start.json().options.challenge).toBe(Buffer.from(inviteRegistrationChallenge(inv.tokenHash)).toString('base64url'));
  });

  it('keeps the attested key and passkey registrations for the moderation gate (Task 13; owner Jess, 2 Dec 2026: passkeys tap too)', async () => {
    const inv = await createInvite('mod');
    const s = await signUp(inv.token, { passkey: true });
    expect(s.finish.statusCode, s.finish.body).toBe(201);
    const id = await accountOf(s.loginName);
    const { rows } = await t.deps.db.query<{ kind: string; invite_id: string; response: { id: string; rawId: string; type: string; clientExtensionResults: object; response: Record<string, string> } }>(
      `select w.kind, r.invite_id, r.response from staff_key_registrations r join webauthn_credentials w on w.credential_id = r.credential_id
        where w.account_id = $1`,
      [id],
    );
    expect(rows.map((r) => r.kind).sort()).toEqual(['passkey', 'security-key']);
    expect(rows.every((r) => r.invite_id === inv.inviteId)).toBe(true);
    rows.sort((a, b) => (a.kind === 'security-key' ? -1 : b.kind === 'security-key' ? 1 : 0));
    expect(rows[0]!.response.id).toBe(s.key.credentialId);
    // Only what verification read: the attestation and the client data, nothing else the client sent.
    expect(Object.keys(rows[0]!.response.response).sort()).toEqual(['attestationObject', 'clientDataJSON']);
    expect(Object.keys(rows[0]!.response).sort()).toEqual(['clientExtensionResults', 'id', 'rawId', 'response', 'type']);
  });

  it('a link is invalid after 24 hours, and once cancelled', async () => {
    const late = await createInvite('helper');
    t.setNow(new Date(MON_NOON.getTime() + 24 * HOUR));
    expect(errorOf(await invitee().get(acceptUrl(late.token)))).toBe('invite-invalid');
    t.setNow(MON_NOON);

    const gone = await createInvite('helper');
    const b = invitee();
    expect((await pickNames(b, gone.token)).res.statusCode).toBe(201);
    const del = await owner.browser.send('DELETE', `/staff/v1/invites/${gone.inviteId}`);
    expect(del.statusCode).toBe(204);
    expect(await logEntries(t.deps, 'staff.invite-cancelled')).toContainEqual({ actor_kind: 'staff', detail: JSON.stringify({ inviteId: gone.inviteId }) });
    expect(errorOf(await invitee().get(acceptUrl(gone.token)))).toBe('invite-invalid');
    expect(errorOf(await b.post(acceptUrl(gone.token, '/finish'), {}))).toBe('invite-invalid');
    // Cancelling twice, or an unknown invite: 404.
    expect((await owner.browser.send('DELETE', `/staff/v1/invites/${gone.inviteId}`)).statusCode).toBe(404);
    // A made-up token.
    expect(errorOf(await invitee().get(acceptUrl('A'.repeat(43))))).toBe('invite-invalid');
  });

  // Owner 9 Nov 2026 (p11-13): "Erase it when the account closes." A half-made staff account (the
  // names picked, the invite not finished) is disabled and never logs in once its invite is
  // cancelled or has expired: that is its close, so the sealed signature goes with it (security
  // review 2026-11-09, minor 3). The Terms version and acceptance time stay, as at removal.
  const signatureOf = async (id: string) =>
    (await t.deps.db.query<{ terms_signature: Buffer | null; terms_version: string | null }>('select terms_signature, terms_version from accounts where id = $1', [id])).rows[0]!;

  it('cancelling an invite erases the half-made account\'s Terms signature (owner p11-13)', async () => {
    const inv = await createInvite('helper');
    const n = await pickNames(invitee(), inv.token);
    expect(n.res.statusCode).toBe(201);
    const id = await accountOf(n.loginName);
    expect((await signatureOf(id)).terms_signature).not.toBeNull();
    // Another half-made account, on an invite that stays open: untouched.
    const other = await createInvite('helper');
    const o = await pickNames(invitee(), other.token);
    const otherId = await accountOf(o.loginName);
    expect((await owner.browser.send('DELETE', `/staff/v1/invites/${inv.inviteId}`)).statusCode).toBe(204);
    const row = await signatureOf(id);
    expect(row.terms_signature).toBeNull();
    expect(row.terms_version).toBe(t.deps.config.termsVersion);
    expect((await signatureOf(otherId)).terms_signature).not.toBeNull();
    // Cancelling before the names (no account yet) is still a plain 204.
    const bare = await createInvite('helper');
    expect((await owner.browser.send('DELETE', `/staff/v1/invites/${bare.inviteId}`)).statusCode).toBe(204);
  });

  it('the retention sweep erases the signature of a half-made account whose invite expired over an hour ago; a finished one keeps it', async () => {
    expect(RETENTION_JOBS).toContain(purgeStaffInviteLeftovers);
    // Half-made: the names picked, nothing more.
    const half = await createInvite('helper');
    const n = await pickNames(invitee(), half.token);
    expect(n.res.statusCode).toBe(201);
    const halfId = await accountOf(n.loginName);
    // Finished on the same expiry: a staff member, whose signature stays until removal.
    const done = await createInvite('helper');
    const d = await signUp(done.token, { noKey: true, twoPgp: true });
    expect(d.finish.statusCode, d.finish.body).toBe(201);
    const doneId = await accountOf(d.loginName);
    // Expired, but less than an hour ago: nothing yet (the margin keeps the sweep clear of a finish
    // racing the deadline on another process's clock).
    t.setNow(new Date(MON_NOON.getTime() + 24 * HOUR + 30 * 60_000));
    await purgeStaffInviteLeftovers.run(t.deps.db, t.deps.clock());
    expect((await signatureOf(halfId)).terms_signature).not.toBeNull();
    expect((await signatureOf(doneId)).terms_signature).not.toBeNull();
    // Over an hour past expiry: the half-made account's goes; the staff member's stays.
    t.setNow(new Date(MON_NOON.getTime() + 25 * HOUR + 60_000));
    expect(await purgeStaffInviteLeftovers.run(t.deps.db, t.deps.clock())).toBeGreaterThanOrEqual(1);
    const row = await signatureOf(halfId);
    expect(row.terms_signature).toBeNull();
    expect(row.terms_version).toBe(t.deps.config.termsVersion);
    expect((await signatureOf(doneId)).terms_signature).not.toBeNull();
    // Nothing left to touch for these two: a second sweep does not count them again.
    const before = await t.deps.db.query<{ n: number }>(
      "select count(*)::int as n from accounts a join staff_invites i on i.account_id = a.id where i.used_at is null and a.terms_signature is not null and i.expires_at <= $1",
      [new Date(t.deps.clock().getTime() - HOUR)],
    );
    expect(before.rows[0]!.n).toBe(0);
  });

  it('owner Jess, 2 Dec 2026 (lead call replacing D-070): every role finishes with any two credentials, two of one kind included', async () => {
    // Two PGP keys, no security key or passkey: a moderator joins.
    const mod = await createInvite('mod');
    const m = await signUp(mod.token, { noKey: true, twoPgp: true });
    expect([m.finish.statusCode, m.finish.json()]).toEqual([201, { keyCheckCode: null }]);
    const id = await accountOf(m.loginName);
    expect((await t.deps.db.query('select role, has_security_key from staff_members where account_id = $1', [id])).rows).toEqual([{ role: 'mod', has_security_key: false }]);

    // A security key and a PGP key, no passkey: a senior joins.
    const senior = await createInvite('senior');
    const s1 = await signUp(senior.token);
    expect(s1.finish.statusCode, s1.finish.body).toBe(201);

    // Two passkeys and nothing else: a moderator joins, and the gate gets both registrations.
    const pk = await createInvite('mod');
    const b = invitee();
    expect((await pickNames(b, pk.token)).res.statusCode).toBe(201);
    // Each passkey has a key check code (lead call, round 3), from its public key like a security
    // key's; the finish shows the first one's, for the owner to compare.
    const pk1 = t.newKey({ passkey: true });
    const k1 = await addInviteKey(b, pk.token, pk1, 'passkey');
    expect([k1.statusCode, k1.json()]).toEqual([201, { kind: 'passkey', keyCheckCode: keyCheckCode(new Uint8Array(pk1.cosePublicKey)) }]);
    const one = await b.post(acceptUrl(pk.token, '/finish'), {});
    expect([one.statusCode, errorOf(one)]).toEqual([409, 'two-factors-required']);
    // A second later, so "the first passkey" is the first by time, not by a tie-break.
    t.setNow(new Date(t.deps.clock().getTime() + 1000));
    const pk2 = t.newKey({ passkey: true });
    const k2 = await addInviteKey(b, pk.token, pk2, 'passkey');
    expect([k2.statusCode, k2.json()]).toEqual([201, { kind: 'passkey', keyCheckCode: keyCheckCode(new Uint8Array(pk2.cosePublicKey)) }]);
    expect((await invitee().get(acceptUrl(pk.token))).json().resume).toMatchObject({ passkeys: 2, keyCheckCode: keyCheckCode(new Uint8Array(pk1.cosePublicKey)) });
    const two = await b.post(acceptUrl(pk.token, '/finish'), {});
    expect([two.statusCode, two.json()]).toEqual([201, { keyCheckCode: keyCheckCode(new Uint8Array(pk1.cosePublicKey)) }]);
    const { rows: regs } = await t.deps.db.query(
      `select 1 from staff_key_registrations r join staff_invites i on i.id = r.invite_id where i.id = $1`,
      [pk.inviteId],
    );
    expect(regs).toHaveLength(2);

    // Reviewer nit (round 3): the API's "pinned" is the gate's. A passkey that answers with a
    // self-attested `packed` statement (no certificate chain) is a login passkey, but the gate
    // refuses its registration, so it gets no registration row and no key check code.
    const sp = await createInvite('mod');
    const c = invitee();
    expect((await pickNames(c, sp.token)).res.statusCode).toBe(201);
    const selfAtt = createSoftAuthenticator({ backedUp: true, userVerified: true, attestation: { aaguid: '9a9a9a9a-1111-4222-8333-444455556666', self: true } });
    const sa = await addInviteKey(c, sp.token, selfAtt, 'passkey');
    expect([sa.statusCode, sa.json()]).toEqual([201, { kind: 'passkey', keyCheckCode: null }]);
    expect((await t.deps.db.query('select 1 from staff_key_registrations r join staff_invites i on i.id = r.invite_id where i.id = $1', [sp.inviteId])).rows).toHaveLength(0);
    expect((await invitee().get(acceptUrl(sp.token))).json().resume).toMatchObject({ passkeys: 1, keyCheckCode: null });

    // One PGP key alone: not enough, whatever the role.
    const helper = await createInvite('helper');
    const h = invitee();
    expect((await pickNames(h, helper.token)).res.statusCode).toBe(201);
    expect((await addInvitePgp(h, helper.token, await genKey())).statusCode).toBe(201);
    const lone = await h.post(acceptUrl(helper.token, '/finish'), {});
    expect([lone.statusCode, errorOf(lone)]).toEqual([409, 'two-factors-required']);
  });

  it('owner G3 (review P-m1): a passkey that reports a security-key model is refused (passkey-is-security-key)', async () => {
    const mod = await createInvite('mod');
    const b = invitee();
    expect((await pickNames(b, mod.token)).res.statusCode).toBe(201);
    expect((await addInviteKey(b, mod.token, t.newKey())).statusCode).toBe(201);
    // The same model registered again as a resident passkey: with the attestation stripped (the
    // AAGUID still reported), or with the full attestation statement.
    const stripped = createSoftAuthenticator({ backedUp: false, userVerified: true, attestation: { aaguid: KEY_AAGUID, none: true } });
    for (const key of [stripped, t.newKey()]) {
      const res = await addInviteKey(b, mod.token, key, 'passkey');
      expect([res.statusCode, errorOf(res)]).toEqual([409, 'passkey-is-security-key']);
    }
    const { rows } = await t.deps.db.query<{ kind: string }>(
      "select w.kind from webauthn_credentials w join staff_invites i on i.account_id = w.account_id where i.id = $1",
      [mod.inviteId],
    );
    expect(rows.map((r) => r.kind)).toEqual(['security-key']);
    // Another device (a phone's passkey, no allowlisted AAGUID) is accepted.
    expect((await addInviteKey(b, mod.token, t.newKey({ passkey: true }), 'passkey')).statusCode).toBe(201);
  });

  it('every staff login is two factors: one PGP key alone gets two-factors-required', async () => {
    const helper = await createInvite('helper');
    const h = await signUp(helper.token, { noKey: true });
    expect(h.finish.statusCode).toBe(409);
    expect(errorOf(h.finish)).toBe('two-factors-required');
    // A passkey is PGP's partner for staff (spec 6.6).
    expect((await addInviteKey(h.b, helper.token, t.newKey({ passkey: true }), 'passkey')).statusCode).toBe(201);
    expect((await h.b.post(acceptUrl(helper.token, '/finish'), {})).statusCode).toBe(201);
  });

  it('the account cannot log in before finish, and the names are picked once, with the Terms signed (owner 9 Nov 2026, p11-14)', async () => {
    const inv = await createInvite('mod');
    const b = invitee();
    // Everyone who gets a login signs: the names step refuses without the current version and a
    // signature, and makes nothing (the same invite takes the names after).
    for (const [extra, error] of [
      [{}, 'terms-not-accepted'],
      [{ acceptedTerms: '2020-01-01', termsSignature: SIG }, 'terms-not-accepted'],
      [{ acceptedTerms: t.deps.config.termsVersion }, 'signature-required'],
      [{ acceptedTerms: t.deps.config.termsVersion, termsSignature: { kind: 'typed', name: '' } }, 'signature-invalid'],
    ] as const) {
      const res = await b.post(acceptUrl(inv.token, '/account'), { tradeTag: 'Unsigned1x', loginName: 'unsignedlogin1x', ...extra });
      expect(res.statusCode, res.body).toBe(400);
      expect(errorOf(res)).toBe(error);
    }
    const n = await pickNames(b, inv.token);
    const id = await accountOf(n.loginName);
    const signedRow = await t.deps.db.query<{ terms_version: string | null; terms_accepted_at: Date | null; terms_signature: Buffer | null }>(
      'select terms_version, terms_accepted_at, terms_signature from accounts where id = $1', [id],
    );
    expect(signedRow.rows[0]!.terms_version).toBe(t.deps.config.termsVersion);
    expect(signedRow.rows[0]!.terms_accepted_at).not.toBeNull();
    expect(openTermsSignature(t.deps.config, signedRow.rows[0]!.terms_signature!, id)).toEqual(SIG);
    const { rows } = await t.deps.db.query<{ disabled_at: Date | null }>('select disabled_at from accounts where id = $1', [id]);
    expect(rows[0]!.disabled_at).not.toBeNull();
    const again = await b.post(acceptUrl(inv.token, '/account'), { tradeTag: 'Other1x', loginName: 'otherlogin1x' });
    expect(again.statusCode).toBe(409);
    // A return visit resumes: the account is made, and the keys added so far are counted.
    const resume = async () => (await invitee().get(acceptUrl(inv.token))).json().resume;
    expect(await resume()).toEqual({ keys: 0, passkeys: 0, pgp: 0, keyCheckCode: null });
    expect((await addInviteKey(b, inv.token, t.newKey())).statusCode).toBe(201);
    expect((await addInviteKey(b, inv.token, t.newKey({ passkey: true }), 'passkey')).statusCode).toBe(201);
    expect((await addInvitePgp(b, inv.token, await genKey())).statusCode).toBe(201);
    const { rows: cred } = await t.deps.db.query<{ public_key: Buffer }>("select public_key from webauthn_credentials where account_id = $1 and kind = 'security-key'", [id]);
    expect(await resume()).toEqual({ keys: 1, passkeys: 1, pgp: 1, keyCheckCode: keyCheckCode(new Uint8Array(cred[0]!.public_key)) });
    // Keys and PGP before the names: refused.
    const fresh = await createInvite('mod');
    expect((await invitee().post(acceptUrl(fresh.token, '/key/start'), { kind: 'security-key' })).statusCode).toBe(409);
  });

  it('GET /staff/v1/terms answers the Terms version and nothing else; HEAD works (owner 9 Nov 2026, p11-14)', async () => {
    // The staff origin's answer to the trader API's `GET /v1/terms`: the same X2F_TERMS_VERSION, no
    // text, no headings, no token (the matrix proves it public; this pins the body).
    const res = await invitee().get('/staff/v1/terms');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ version: t.deps.config.termsVersion });
    expect(res.headers['cache-control']).toBe('no-store');
    const head = await invitee().send('HEAD', '/staff/v1/terms');
    expect(head.statusCode).toBe(200);
    expect(head.body).toBe('');
  });

  it('refuses an invite whose tap was for another invite, and a tap reused', async () => {
    const a = newInvite(t.deps.clock(), { role: 'mod' });
    const b = newInvite(t.deps.clock(), { role: 'mod' });
    const tapA = await tap(owner, a.intent);
    const wrong = await owner.browser.post('/staff/v1/invites', { role: 'mod', hours: OFFICE, inviteId: b.inviteId, token: b.token, expiresAt: b.expiresAt, tapId: tapA });
    expect(errorOf(wrong)).toBe('tap-invalid');
    // The role is in the intent too.
    const asSenior = await owner.browser.post('/staff/v1/invites', { role: 'senior', hours: OFFICE, inviteId: a.inviteId, token: a.token, expiresAt: a.expiresAt, tapId: tapA });
    expect(errorOf(asSenior)).toBe('tap-invalid');
    const ok = await owner.browser.post('/staff/v1/invites', { role: 'mod', hours: OFFICE, inviteId: a.inviteId, token: a.token, expiresAt: a.expiresAt, tapId: tapA });
    expect(ok.statusCode).toBe(201);
    const c = newInvite(t.deps.clock(), { role: 'mod' });
    const reused = await owner.browser.post('/staff/v1/invites', { role: 'mod', hours: OFFICE, inviteId: c.inviteId, token: c.token, expiresAt: c.expiresAt, tapId: tapA });
    expect(errorOf(reused)).toBe('tap-invalid');
  });

  it('checks the input: the role, the hours, the token and the expiry', async () => {
    const bad = async (patch: Record<string, unknown>, intentRole: 'mod' | 'helper' = 'mod') => {
      const inv = newInvite(t.deps.clock(), { role: intentRole });
      return owner.browser.post('/staff/v1/invites', {
        role: intentRole, hours: OFFICE, inviteId: inv.inviteId, token: inv.token, expiresAt: inv.expiresAt, tapId: '00000000-0000-4000-8000-000000000000', ...patch,
      });
    };
    expect(errorOf(await bad({ role: 'owner' }))).toBe('bad-request');
    expect(errorOf(await bad({ hours: { days: [], start: '09:00', end: '17:00', tz: 'UTC' } }))).toBe('bad-request');
    expect(errorOf(await bad({ token: 'short' }))).toBe('bad-request');
    expect(errorOf(await bad({ expiresAt: new Date(MON_NOON.getTime() + 25 * HOUR).toISOString() }))).toBe('bad-request');
    expect(errorOf(await bad({ expiresAt: new Date(MON_NOON.getTime() - 1).toISOString() }))).toBe('bad-request');
  });
});

describe('a staff name that looks like an existing trader or member (review lead-signup-rules-main M1)', () => {
  it('is refused at invite accept with 400 trade-tag-reserved, in either direction of punctuation and look-alikes; the invite stays open', async () => {
    // A day earlier: the owner's tap starts here stay out of the later tests' 10-minute window (in memory).
    t.setNow(new Date(MON_NOON.getTime() - 2 * 86_400_000));
    const tag = Date.now().toString(36).slice(-5);
    const trader = await seedAccount(t.deps, { loginName: `trlogin${tag}`, tradeTag: `Mira_${tag}` });
    await t.deps.db.query(
      `insert into team_members (account_id, trade_tag, display_key, abilities, invite_expires_at, created_at)
       values ($1, $2, lower($2), '{offers-see}', $3, $3)`,
      [trader, `Ren_${tag}`, new Date(MON_NOON.getTime() + 86_400_000)],
    );
    const inv = await createInvite('mod');
    const b = invitee();
    const pick = (tradeTag: string) => b.post(acceptUrl(inv.token, '/account'), { tradeTag, loginName: loginName(), ...signed() });
    for (const name of [`Mira.${tag}`, `M1ra${tag}`, `ren-${tag}`, `Re-n${tag}`]) {
      const res = await pick(name);
      expect({ name, status: res.statusCode, error: errorOf(res) }).toEqual({ name, status: 400, error: 'trade-tag-reserved' });
    }
    expect((await t.deps.db.query('select account_id from staff_invites where id = $1', [inv.inviteId])).rows).toEqual([{ account_id: null }]);
    // A name unlike both still works.
    const ok = await pick(`Lark_${tag}`);
    expect(ok.statusCode, ok.body).toBe(201);
  });
});

describe('a banned PGP key on a staff invite (lead review 2026-11-06 item 1)', () => {
  it('pgp/start answers as for any key (no answer before proof); pgp/finish reaches insertPgpKey and refuses 409 key-unavailable', async () => {
    // A day earlier: the owner's tap starts here stay out of the later tests' 10-minute window (in memory).
    t.setNow(new Date(MON_NOON.getTime() - 86_400_000));
    const inv = await createInvite('mod');
    const b = invitee();
    expect((await pickNames(b, inv.token)).res.statusCode).toBe(201);
    const pair = await genKey();
    await recordBannedValues(t.deps.db, t.deps.config, { kind: 'pgp-fingerprint', values: [pair.fingerprint.toLowerCase()], accountId: null, now: t.deps.clock() });
    const start = await b.post(acceptUrl(inv.token, '/pgp/start'), { publicKey: pair.publicKey });
    expect(start.statusCode, start.body).toBe(200);
    const { challengeId, encryptedMessage } = start.json();
    const code = codeOf(await decrypt(encryptedMessage, pair.privateKey, undefined, t.deps.clock()));
    const finish = await b.post(acceptUrl(inv.token, '/pgp/finish'), { challengeId, code });
    expect(finish.statusCode, finish.body).toBe(409);
    expect(finish.json()).toEqual({ error: 'key-unavailable' });
    expect((await t.deps.db.query('select 1 from pgp_keys where fingerprint = $1', [pair.fingerprint.toLowerCase()])).rowCount).toBe(0);
  });
});

describe('members', () => {
  it('lists staff and waiting invites', async () => {
    const mod = await staffWithKeys(t, { role: 'mod', hours: OFFICE });
    const inv = await createInvite('helper');
    const res = await owner.browser.get('/staff/v1/members');
    expect(res.statusCode).toBe(200);
    const rows = res.json().members as Array<Record<string, unknown>>;
    expect(rows).toContainEqual({
      accountId: mod.id, inviteId: null, tradeTag: `D${mod.loginName}`, role: 'mod', status: 'active', hours: OFFICE,
      joinedAt: MON_NOON.toISOString(), lastActiveAt: MON_NOON.toISOString(), openCases: 0, expiresAt: null,
      // This moderator holds only a security key so far (short of two): the kinds they hold none of.
      missingMethods: ['pgp', 'passkey'],
      // J-21 (owner Q60): the per-person checkboxes as stored.
      grants: [],
    });
    expect(rows).toContainEqual({
      accountId: null, inviteId: inv.inviteId, tradeTag: null, role: 'helper', status: 'waiting', hours: OFFICE,
      joinedAt: null, lastActiveAt: null, openCases: 0, expiresAt: inv.expiresAt, missingMethods: [], grants: [],
    });
    expect(rows.find((r) => r.accountId === owner.id)).toMatchObject({ role: 'owner', status: 'active', hours: 'any', missingMethods: [] });
    // Owner Jess, 2 Dec 2026: a second credential of any kind (another security key) is enough.
    await registerKey(t.app, mod.id, t.newKey());
    const after = (await owner.browser.get('/staff/v1/members')).json().members as Array<Record<string, unknown>>;
    expect(after.find((r) => r.accountId === mod.id)).toMatchObject({ missingMethods: [] });
  });

  it('switch-off takes effect at once; past log entries stay and the chain verifies', async () => {
    const mod = await staffWithKeys(t, { role: 'mod' });
    expect((await mod.browser.get('/staff/v1/me')).statusCode).toBe(200);
    // A trader-site session left from before the split (RV5 Q5): switch-off ends it as well.
    const old = await insertSession(t.deps, mod.id, 'trader');
    const before = (await t.deps.db.query('select id, hash from activity_log order by id')).rows;
    const res = await owner.browser.post(`/staff/v1/members/${mod.id}/switch-off`, {});
    expect(res.statusCode, res.body).toBe(200);
    // Its session is ended: the next request is refused.
    const me = await mod.browser.get('/staff/v1/me');
    expect(me.statusCode).toBe(401);
    expect(errorOf(me)).toBe('not-authenticated');
    const { rows: live } = await t.deps.db.query('select 1 from sessions where account_id = $1 and revoked_at is null', [mod.id]);
    expect(live).toEqual([]);
    const onTrader = await t.trader.inject({ method: 'GET', url: '/v1/account/me', headers: { cookie: `${SESSION_COOKIE}=${old.token}` } });
    expect(onTrader.statusCode).toBe(401);
    const { rows: a } = await t.deps.db.query<{ disabled_at: Date | null; switched_off_at: Date | null }>(
      'select a.disabled_at, m.switched_off_at from accounts a join staff_members m on m.account_id = a.id where a.id = $1',
      [mod.id],
    );
    expect(a[0]!.disabled_at).toEqual(MON_NOON);
    expect(a[0]!.switched_off_at).toEqual(MON_NOON);
    expect(await logEntries(t.deps, 'staff.switched-off')).toContainEqual({ actor_kind: 'staff', detail: JSON.stringify({ staffId: mod.id }) });
    const after = (await t.deps.db.query('select id, hash from activity_log order by id')).rows;
    expect(after.slice(0, before.length)).toEqual(before);
    expect(await verifyLogChain(t.deps.db)).toMatchObject({ ok: true });
    // Switched off already.
    expect(errorOf(await owner.browser.post(`/staff/v1/members/${mod.id}/switch-off`, {}))).toBe('wrong-state');
    expect((await owner.browser.get('/staff/v1/members')).json().members).toContainEqual(expect.objectContaining({ accountId: mod.id, status: 'switched-off' }));
  });

  it('switch-on needs a tap bound to the person and their role', async () => {
    const mod = await staffWithKeys(t, { role: 'mod' });
    await owner.browser.post(`/staff/v1/members/${mod.id}/switch-off`, {});
    // Owner G3 (review P-m2), as owner Jess changed it on 2 Dec 2026: someone short of two
    // credentials (one security key here) is not switched on, and the tap stays unused.
    const early = await tap(owner, { kind: 'switch-on', accountId: mod.id, role: 'mod' });
    const refused = await owner.browser.post(`/staff/v1/members/${mod.id}/switch-on`, { tapId: early });
    expect([refused.statusCode, errorOf(refused)]).toEqual([409, 'two-factors-required']);
    expect((await t.deps.db.query('select used_at from key_taps where id = $1', [early])).rows).toEqual([{ used_at: null }]);
    // A second security key is enough (no kind required).
    await registerKey(t.app, mod.id, t.newKey());
    expect(errorOf(await owner.browser.post(`/staff/v1/members/${mod.id}/switch-on`, {}))).toBe('tap-invalid');
    const wrongRole = await tap(owner, { kind: 'switch-on', accountId: mod.id, role: 'senior' });
    expect(errorOf(await owner.browser.post(`/staff/v1/members/${mod.id}/switch-on`, { tapId: wrongRole }))).toBe('tap-invalid');
    const tapId = await tap(owner, { kind: 'switch-on', accountId: mod.id, role: 'mod' });
    const res = await owner.browser.post(`/staff/v1/members/${mod.id}/switch-on`, { tapId });
    expect(res.statusCode, res.body).toBe(200);
    expect(await logEntries(t.deps, 'staff.switched-on')).toContainEqual({ actor_kind: 'staff', detail: JSON.stringify({ role: 'mod', staffId: mod.id }) });
    const { token } = await insertSession(t.deps, mod.id, 'staff');
    expect((await new StaffBrowser(t.app).withSession(token).get('/staff/v1/me')).statusCode).toBe(200);
  });

  it('sets login hours (checked), logged; the session follows the new hours at once', async () => {
    const mod = await staffWithKeys(t, { role: 'mod' });
    expect(errorOf(await owner.browser.send('PUT', `/staff/v1/members/${mod.id}/hours`, { hours: { days: ['Mon'], start: '09:00', end: '09:00', tz: 'UTC' } }))).toBe('bad-request');
    const night: LoginHours = { days: ['Sun'], start: '00:00', end: '00:01', tz: 'UTC' };
    const res = await owner.browser.send('PUT', `/staff/v1/members/${mod.id}/hours`, { hours: night });
    expect(res.statusCode, res.body).toBe(200);
    expect(await logEntries(t.deps, 'staff.hours-set')).toContainEqual({ actor_kind: 'staff', detail: JSON.stringify({ staffId: mod.id }) });
    expect(errorOf(await mod.browser.get('/staff/v1/me'))).toBe('outside-login-hours');
  });

  it('sets a role with a tap; any role needs two credentials of any kinds (owner Jess, 2 Dec 2026, replacing D-070)', async () => {
    const helperOnlyPgp = await seedStaff(t.deps, { role: 'helper' });
    await t.deps.db.query('update staff_members set has_security_key = false where account_id = $1', [helperOnlyPgp.id]);
    const up = await tap(owner, { kind: 'set-role', accountId: helperOnlyPgp.id, role: 'mod' });
    expect(errorOf(await owner.browser.send('PUT', `/staff/v1/members/${helperOnlyPgp.id}/role`, { role: 'mod', tapId: up }))).toBe('two-factors-required');
    // Two passkeys and nothing else: the keyless helper becomes a moderator (no security key, no PGP key).
    await registerKey(t.app, helperOnlyPgp.id, t.newKey({ passkey: true }), { passkey: true });
    await registerKey(t.app, helperOnlyPgp.id, t.newKey({ passkey: true }), { passkey: true });
    const res1 = await owner.browser.send('PUT', `/staff/v1/members/${helperOnlyPgp.id}/role`, { role: 'mod', tapId: up });
    expect(res1.statusCode, res1.body).toBe(200);
    expect((await t.deps.db.query('select has_security_key from staff_members where account_id = $1', [helperOnlyPgp.id])).rows).toEqual([{ has_security_key: false }]);

    const mod = await staffWithKeys(t, { role: 'mod' });
    // This moderator has only a security key so far: short of two credentials.
    const early = await tap(owner, { kind: 'set-role', accountId: mod.id, role: 'senior' });
    expect(errorOf(await owner.browser.send('PUT', `/staff/v1/members/${mod.id}/role`, { role: 'senior', tapId: early }))).toBe('two-factors-required');
    await addPgpKey(t.deps, mod.id);
    expect(errorOf(await owner.browser.send('PUT', `/staff/v1/members/${mod.id}/role`, { role: 'senior' }))).toBe('tap-invalid');
    const wrong = await tap(owner, { kind: 'set-role', accountId: mod.id, role: 'helper' });
    expect(errorOf(await owner.browser.send('PUT', `/staff/v1/members/${mod.id}/role`, { role: 'senior', tapId: wrong }))).toBe('tap-invalid');
    const tapId = await tap(owner, { kind: 'set-role', accountId: mod.id, role: 'senior' });
    const res = await owner.browser.send('PUT', `/staff/v1/members/${mod.id}/role`, { role: 'senior', tapId });
    expect(res.statusCode, res.body).toBe(200);
    expect(await logEntries(t.deps, 'staff.role-set')).toContainEqual({ actor_kind: 'staff', detail: JSON.stringify({ from: 'mod', staffId: mod.id, to: 'senior' }) });
    expect((await mod.browser.get('/staff/v1/me')).json().role).toBe('senior');
    expect(errorOf(await owner.browser.send('PUT', `/staff/v1/members/${mod.id}/role`, { role: 'owner', tapId }))).toBe('bad-request');
  });

  it('removes a staff member with a tap bound to them (owner G4): switched off for good, gone from the list', async () => {
    const mod = await staffWithKeys(t, { role: 'mod' });
    // No tap, or a tap for someone else: refused, nothing removed.
    expect(errorOf(await owner.browser.send('DELETE', `/staff/v1/members/${mod.id}`))).toBe('tap-invalid');
    const otherTap = await tap(owner, { kind: 'remove-staff', accountId: owner.id });
    expect(errorOf(await owner.browser.send('DELETE', `/staff/v1/members/${mod.id}`, { tapId: otherTap }))).toBe('tap-invalid');
    expect((await mod.browser.get('/staff/v1/me')).statusCode).toBe(200);
    const removeTap = await tap(owner, { kind: 'remove-staff', accountId: mod.id });
    const res = await owner.browser.send('DELETE', `/staff/v1/members/${mod.id}`, { tapId: removeTap });
    expect(res.statusCode, res.body).toBe(204);
    expect(errorOf(await mod.browser.get('/staff/v1/me'))).toBe('not-authenticated');
    const { token } = await insertSession(t.deps, mod.id, 'staff');
    expect(errorOf(await new StaffBrowser(t.app).withSession(token).get('/staff/v1/me'))).toBe('account-disabled');
    expect((await owner.browser.get('/staff/v1/members')).json().members.map((r: { accountId: string }) => r.accountId)).not.toContain(mod.id);
    const tapId = await tap(owner, { kind: 'switch-on', accountId: mod.id, role: 'mod' });
    expect((await owner.browser.post(`/staff/v1/members/${mod.id}/switch-on`, { tapId })).statusCode).toBe(404);
    expect((await owner.browser.send('DELETE', `/staff/v1/members/${mod.id}`)).statusCode).toBe(404);
  });

  it('removal erases the stored Terms signature; switch-off keeps it (owner 9 Nov, p11-13: erase it when the account closes)', async () => {
    const signature = async (id: string) =>
      (await t.deps.db.query<{ terms_signature: Buffer | null }>('select terms_signature from accounts where id = $1', [id])).rows[0]!.terms_signature;
    const mod = await staffWithKeys(t, { role: 'mod' });
    await t.deps.db.query('update accounts set terms_signature = $2 where id = $1', [mod.id, sealTermsSignature(t.deps.config, SIG, mod.id)]);
    const other = await staffWithKeys(t, { role: 'helper' });
    await t.deps.db.query('update accounts set terms_signature = $2 where id = $1', [other.id, sealTermsSignature(t.deps.config, SIG, other.id)]);
    // Switch-off can be undone: the login is not closed, so its signature stays.
    expect((await owner.browser.post(`/staff/v1/members/${mod.id}/switch-off`, {})).statusCode).toBe(200);
    expect(await signature(mod.id)).not.toBeNull();
    // Removal needs a tap bound to them (owner G4, batch 3).
    const removeTap = await tap(owner, { kind: 'remove-staff', accountId: mod.id });
    expect((await owner.browser.send('DELETE', `/staff/v1/members/${mod.id}`, { tapId: removeTap })).statusCode).toBe(204);
    expect(await signature(mod.id)).toBeNull();
    // Only the removed person's.
    expect(await signature(other.id)).not.toBeNull();
  });

  it('a member route for someone who is not staff: 404', async () => {
    const res = await owner.browser.post('/staff/v1/members/00000000-0000-4000-8000-000000000000/switch-off', {});
    expect(res.statusCode).toBe(404);
  });
});

describe('open cases (was NEEDS_P4_CASE_ASSIGNEE)', () => {
  it('the list counts a member\'s open cases; switch-off sends them back to the queue, one log entry each', async () => {
    const mod = await staffWithKeys(t, { role: 'mod' });
    const seller = await seedAccount(t.deps, { loginName: uniqueName('cs') });
    const buyer = await seedAccount(t.deps, { loginName: uniqueName('cb') });
    const { trade } = await seedTrade(t.deps, { sellerId: seller, buyerId: buyer, poster: 'seller' });
    await driveTo(t.deps, trade, 'released');
    await applyEvent(t.deps, trade.code, { type: 'escalate' }, 'system');
    await t.deps.db.query('update disputes set assignee = $2 where code = $1', [trade.code, mod.id]);
    const before = (await owner.browser.get('/staff/v1/members')).json().members as Array<{ accountId: string | null; openCases: number }>;
    expect(before.find((m) => m.accountId === mod.id)!.openCases).toBe(1);
    expect((await owner.browser.post(`/staff/v1/members/${mod.id}/switch-off`, {})).statusCode).toBe(200);
    const { rows } = await t.deps.db.query<{ assignee: string | null }>('select assignee::text from disputes where code = $1', [trade.code]);
    expect(rows[0]!.assignee).toBeNull();
    expect(await logEntries(t.deps, 'dispute.unassigned')).toContainEqual({ actor_kind: 'system', detail: JSON.stringify({ staffId: mod.id }) });
    const after = (await owner.browser.get('/staff/v1/members')).json().members as Array<{ accountId: string | null; openCases: number }>;
    expect(after.find((m) => m.accountId === mod.id)!.openCases).toBe(0);
  });
});

describe('owner Q54: the public name is tradeTag; a field named username is refused', () => {
  it('the invitee names the account with tradeTag and loginName; username is not taken', async () => {
    const inv = await createInvite('helper');
    const res = await invitee().post(acceptUrl(inv.token, '/account'), { username: 'Public1x', loginName: 'secretlogin1x', ...signed() });
    expect(res.statusCode).toBe(400);
  });
});

describe('per-person grants (owner Q60)', () => {
  it('the owner ticks feedback for a moderator with a tap bound to the exact list; the moderator then reads feedback', async () => {
    // 11 minutes on: the owner's earlier tap starts (in memory, 20 per 10 minutes) are out of the window.
    t.setNow(new Date(MON_NOON.getTime() + 11 * 60_000));
    const mod = await staffWithKeys(t, { role: 'mod' });
    expect((await mod.browser.get('/staff/v1/feedback')).statusCode).toBe(403);
    const put = (grants: unknown, tapId?: string) => owner.browser.send('PUT', `/staff/v1/members/${mod.id}/grants`, { grants, ...(tapId ? { tapId } : {}) });
    expect(errorOf(await put(['feedback.read']))).toBe('tap-invalid');
    // A tap for another list does not set this one.
    const both = await tap(owner, { kind: 'set-grants', accountId: mod.id, grants: ['feedback.read', 'tickets.handle'] });
    expect(errorOf(await put(['feedback.read'], both))).toBe('tap-invalid');
    const res = await put(['feedback.read'], await tap(owner, { kind: 'set-grants', accountId: mod.id, grants: ['feedback.read'] }));
    expect([res.statusCode, res.json()]).toEqual([200, { grants: ['feedback.read'] }]);
    expect((await mod.browser.get('/staff/v1/feedback')).statusCode).toBe(200);
    expect((await mod.browser.get('/staff/v1/me')).json().nav).toContain('feedback');
    // J-21: the Staff page's checkboxes read the stored grants from the member list.
    expect(((await owner.browser.get('/staff/v1/members')).json().members as Array<{ accountId: string; grants: string[] }>).find((r) => r.accountId === mod.id)!.grants).toEqual(['feedback.read']);
    // D-058 (owner G20; lead 12 Nov, replacing lead review 7 Nov M5): a named row shows the sender's
    // account to everyone who reads feedback, a grant holder included, so staff can follow up.
    await t.deps.db.query("insert into feedback_form (kind, body, account_id, from_code, created_on) values ('feedback', 'named', $1, null, '2026-11-02')", [mod.id]);
    const name = (await t.deps.db.query<{ trade_tag: string }>('select trade_tag from accounts where id = $1', [mod.id])).rows[0]!.trade_tag;
    // Review m1 (lead 12 Nov): the sender's Trade Tag only, never the raw account id, for anyone.
    const asMod = (await mod.browser.get('/staff/v1/feedback/form')).json().items as Array<{ text: string; accountName: string | null }>;
    expect(asMod.find((i) => i.text === 'named')).toMatchObject({ accountName: name });
    expect(asMod.find((i) => i.text === 'named')).not.toHaveProperty('accountId');
    const asOwner = (await owner.browser.get('/staff/v1/feedback/form')).json().items as Array<{ text: string; accountName: string | null }>;
    expect(asOwner.find((i) => i.text === 'named')).toMatchObject({ accountName: name });
    expect(asOwner.find((i) => i.text === 'named')).not.toHaveProperty('accountId');
    expect(await logEntries(t.deps, 'staff.grants-set')).toContainEqual({
      actor_kind: 'staff', detail: JSON.stringify({ ban: false, feedbackRead: true, liftBan: false, staffId: mod.id, ticketsHandle: false }),
    });
    // Unknown or repeated grants are 400; the owner's own row is protected.
    expect((await put(['staff.manage'])).statusCode).toBe(400);
    expect((await put(['feedback.read', 'feedback.read'])).statusCode).toBe(400);
    expect(errorOf(await owner.browser.send('PUT', `/staff/v1/members/${owner.id}/grants`, { grants: [] }))).toBe('owner-protected');
  });

  it('a senior moderator reads feedback by role (owner Q60)', async () => {
    const senior = await staffWithKeys(t, { role: 'senior' });
    expect((await senior.browser.get('/staff/v1/feedback')).statusCode).toBe(200);
    expect((await senior.browser.get('/staff/v1/me')).json().nav).toEqual(['disputes', 'past-reputation', 'accounts', 'training', 'log', 'feedback']);
  });

  // J-21 review F5 (lead, 12 Nov): a box the role holds anyway is never a stored per-person grant,
  // so it is never shown as one and never comes back on its own after a role change.
  it('a role-held grant is not stored or shown: not on save, not in the list, and a promotion clears it (F5)', async () => {
    t.setNow(new Date(MON_NOON.getTime() + 22 * 60_000));
    const grantsOf = async (id: string) =>
      (await t.deps.db.query<{ grants: string[] }>('select grants from staff_members where account_id = $1', [id])).rows[0]!.grants;
    const listed = async (id: string) =>
      ((await owner.browser.get('/staff/v1/members')).json().members as Array<{ accountId: string; grants: string[] }>).find((r) => r.accountId === id)!.grants;

    // A senior's stored Feedback (left from before) is not listed as a ticked per-person box.
    const senior = await staffWithKeys(t, { role: 'senior' });
    await t.deps.db.query("update staff_members set grants = '{feedback.read,tickets.handle}' where account_id = $1", [senior.id]);
    expect(await listed(senior.id)).toEqual(['tickets.handle']);
    // Saving the page with the role's box still in the list stores only the per-person part.
    const list = ['feedback.read', 'tickets.handle'];
    const res = await owner.browser.send('PUT', `/staff/v1/members/${senior.id}/grants`, {
      grants: list, tapId: await tap(owner, { kind: 'set-grants', accountId: senior.id, grants: list }),
    });
    expect([res.statusCode, res.json()]).toEqual([200, { grants: ['tickets.handle'] }]);
    expect(await grantsOf(senior.id)).toEqual(['tickets.handle']);

    // A moderator ticked for Feedback and then promoted: the senior role holds it, so the stored box goes;
    // demoted again, they do not get it back on their own.
    const mod = await staffWithKeys(t, { role: 'mod' });
    await addPgpKey(t.deps, mod.id);
    await registerKey(t.app, mod.id, t.newKey({ passkey: true }), { passkey: true });
    const one = ['feedback.read'];
    expect((await owner.browser.send('PUT', `/staff/v1/members/${mod.id}/grants`, {
      grants: one, tapId: await tap(owner, { kind: 'set-grants', accountId: mod.id, grants: one }),
    })).statusCode).toBe(200);
    expect(await grantsOf(mod.id)).toEqual(['feedback.read']);
    const up = await owner.browser.send('PUT', `/staff/v1/members/${mod.id}/role`, {
      role: 'senior', tapId: await tap(owner, { kind: 'set-role', accountId: mod.id, role: 'senior' }),
    });
    expect(up.statusCode, up.body).toBe(200);
    expect(await grantsOf(mod.id)).toEqual([]);
    const down = await owner.browser.send('PUT', `/staff/v1/members/${mod.id}/role`, {
      role: 'mod', tapId: await tap(owner, { kind: 'set-role', accountId: mod.id, role: 'mod' }),
    });
    expect(down.statusCode, down.body).toBe(200);
    expect(await listed(mod.id)).toEqual([]);
    expect((await mod.browser.get('/staff/v1/feedback')).statusCode).toBe(403);
  });

  // J-21 re-verify R1 (12 Nov): a role-held box stored before the F5 fix is dropped on any role
  // change, including a demotion, so it never comes back on its own.
  it('a senior with a stored Feedback left from before, demoted to moderator, does not get it back (R1)', async () => {
    t.setNow(new Date(MON_NOON.getTime() + 40 * 60_000));
    const senior = await staffWithKeys(t, { role: 'senior' });
    await addPgpKey(t.deps, senior.id);
    await registerKey(t.app, senior.id, t.newKey({ passkey: true }), { passkey: true });
    await t.deps.db.query("update staff_members set grants = '{feedback.read}' where account_id = $1", [senior.id]);
    const down = await owner.browser.send('PUT', `/staff/v1/members/${senior.id}/role`, {
      role: 'mod', tapId: await tap(owner, { kind: 'set-role', accountId: senior.id, role: 'mod' }),
    });
    expect(down.statusCode, down.body).toBe(200);
    const { rows } = await t.deps.db.query<{ grants: string[] }>('select grants from staff_members where account_id = $1', [senior.id]);
    expect(rows[0]!.grants).toEqual([]);
    expect((await senior.browser.get('/staff/v1/feedback')).statusCode).toBe(403);
  });
});

describe('Task 7 tripwires (local tree only)', () => {
  const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
  const migrations = (): string => readdirSync(`${ROOT}apps/api/migrations`).map((f) => readFileSync(`${ROOT}apps/api/migrations/${f}`, 'utf8')).join('\n');

  it('Task 13: the ruling gate reads switch-off and removal itself, before every ruling it checks', () => {
    // Revocation needs no signature, and the gate does not wait to be told: `syncRegistry` reads
    // `staff_members.switched_off_at` / `removed_at` through the read-only role on each sync, and
    // `gateCheck` syncs before every `authorizeRuling` (apps/moderation/src/gate). Nothing for
    // `switchOff` to call.
    const registry = readFileSync(`${ROOT}apps/moderation/src/gate/registry.ts`, 'utf8');
    expect(registry).toMatch(/switched_off_at/);
    expect(registry).toMatch(/removed_at/);
    expect(readFileSync(`${ROOT}apps/moderation/src/gate/check.ts`, 'utf8')).toMatch(/await syncRegistry\([^)]*\);[\s\S]*authorizeRuling\(/);
  });

  it('NEEDS_P4_TASK16: the staff web invite page signs the Terms before it names the account', () => {
    // Owner 9 Nov 2026 (p11-14): staff sign too. `POST …/accept/:token/account` needs
    // `acceptedTerms` and `termsSignature` (staff/invites.ts). When Task 16's staff web lands, its
    // invite page must show the Terms with the signature pad and send both.
    const page = `${ROOT}apps/staff-web/src/screens/Invite.tsx`;
    if (!existsSync(page)) return;
    const text = readFileSync(page, 'utf8');
    expect(text.includes('termsSignature') && text.includes('acceptedTerms'), 'the staff invite page must send acceptedTerms and termsSignature').toBe(true);
  });

});
