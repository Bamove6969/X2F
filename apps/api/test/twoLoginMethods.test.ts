// Owner Jess, 28 Nov 2026 (PR #120): a trader is set up with at least two login methods, counted as
// keys (a second security key or a second passkey counts). The web held sign-up to that rule; these
// check the API does too, for an account made without a password (`accounts.second_method_owed`,
// migration 930; auth/setupOnly.ts):
// - `POST /v1/account/onboarding/end` with one login method is 409 `second-method-required`;
// - "Finish on another device" (the web logs out with one key): the next login, on any device, is a
//   setup-only session (`me.setupOnly`, which the web routes by) until the second method is added,
//   confirmed with the key the account has;
// - accounts made before the rule (no flag) and password sign-ups are not changed.
// Also the 403 `confirm-required` path for a second key of the same kind inside the sign-up window
// (`onlyIfNew` on the WebAuthn add), which was untested.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Deps } from '../src/app.js';
import { fileAttestationPolicy } from '../src/auth/attestation.js';
import { insertPgpKey } from '../src/auth/pgp.js';
import { accountIdByLoginName, seedAccount } from './helpers/accounts.js';
import { testApp } from './helpers/app.js';
import { fixtureLeakedList } from './helpers/leaked.js';
import { codeOf, decrypt, genKey, type Pair } from './helpers/pgpKeys.js';
import { SIG } from './helpers/signature.js';
import { createSoftAuthenticator, createTestCa, writeTestMds, type SoftAuthenticator } from './helpers/softAuthenticator.js';
import { Browser, ORIGIN, addTestLogin } from './helpers/totp.js';

const T0 = new Date('2026-11-28T06:00:00Z');
const HOUR = 3600_000;
const MIN = 60_000;
const ALLOWED = '11111111-2222-4333-8444-555555555555';

let app: FastifyInstance;
let deps: Deps;
let setNow: (d: Date) => void;
let now = T0;
let step = 0;
let n = 0;
let mdsDir: string;
let cleanup: () => Promise<void>;

beforeAll(async () => {
  const ca = createTestCa();
  mdsDir = await mkdtemp(join(tmpdir(), 'x2f-mds-'));
  await writeTestMds(mdsDir, ca, { statements: [ALLOWED], allow: [ALLOWED], ownerAllow: [ALLOWED] });
  const attestation = fileAttestationPolicy(mdsDir);
  await attestation.init();
  const fixture = await fixtureLeakedList();
  cleanup = fixture.cleanup;
  let set: (d: Date) => void;
  ({ app, deps, setNow: set } = await testApp({ attestation, leaked: fixture.list }));
  setNow = (d) => {
    now = d;
    set(d);
  };
  addTestLogin(app, deps);
});
afterAll(async () => {
  await app.close();
  await rm(mdsDir, { recursive: true, force: true });
  await cleanup();
});
beforeEach(() => setNow(new Date(T0.getTime() + ++step * 24 * HOUR)));

const loginName = () => `twom${String(process.pid % 1000).padStart(3, '0')}n${String(++n).padStart(3, '0')}`;
const errorOf = (res: LightMyRequestResponse) => (res.json() as { error?: string }).error;
const key = (kind: 'passkey' | 'security-key') => createSoftAuthenticator({ backedUp: kind === 'passkey', userVerified: true });

/** A passwordless sign-up, as the web makes it: the account is made with one passkey or security key. */
async function signUp(kind: 'passkey' | 'security-key') {
  const name = loginName();
  const b = new Browser(app);
  const auth = key(kind);
  const start = await b.post('/v1/register/webauthn/start', { displayName: `D${name}`, loginName: name, kind });
  expect(start.statusCode, start.body).toBe(200);
  const fin = await b.post('/v1/register/webauthn/finish', {
    challengeId: start.json().challengeId, response: auth.register(start.json().options, ORIGIN), deviceLabel: 'Laptop', acceptedTerms: deps.config.termsVersion, termsSignature: SIG,
  });
  expect(fin.statusCode, fin.body).toBe(201);
  return { b, auth, name, id: (await accountIdByLoginName(deps, name))! };
}

/** Adds a key through the account's own add (`confirmToken` when one is given). */
async function addKey(b: Browser, kind: 'passkey' | 'security-key', confirmToken?: string) {
  const auth = key(kind);
  const start = await b.post('/v1/account/webauthn/start', { kind, ...(confirmToken !== undefined ? { confirmToken } : {}) });
  if (start.statusCode !== 200) return { start, finish: null, auth };
  const finish = await b.post('/v1/account/webauthn/finish', { challengeId: start.json().challengeId, response: auth.register(start.json().options, ORIGIN), ...(confirmToken !== undefined ? { confirmToken } : {}) });
  return { start, finish, auth };
}

/** A confirm-it's-you token from the key `auth` for `action`. */
async function confirmWith(b: Browser, auth: SoftAuthenticator, action: Record<string, unknown>): Promise<string> {
  const start = await b.post('/v1/confirm/webauthn/start', { action });
  expect(start.statusCode, start.body).toBe(200);
  const res = await b.post('/v1/confirm/webauthn/finish', { challengeId: start.json().challengeId, response: auth.authenticate(start.json().options, ORIGIN) });
  expect(res.statusCode, res.body).toBe(200);
  return res.json().confirmToken as string;
}

/** A discoverable login with `auth` from a new browser (another device). */
async function loginElsewhere(auth: SoftAuthenticator) {
  const b = new Browser(app);
  const start = await b.post('/v1/login/webauthn/start', {});
  const res = await b.post('/v1/login/webauthn/finish', { challengeId: start.json().challengeId, response: auth.authenticate(start.json().options, ORIGIN), deviceLabel: 'Phone' });
  return { b, res };
}

/** A PGP-only sign-up, as the web makes it when PGP is ticked first. */
async function pgpSignUp() {
  const name = loginName();
  const b = new Browser(app);
  const k = await genKey();
  const start = await b.post('/v1/register/pgp/start', { displayName: `D${name}`, loginName: name, publicKey: k.publicKey });
  expect(start.statusCode, start.body).toBe(200);
  const code = codeOf(await decrypt(start.json().encryptedMessage, k.privateKey));
  const fin = await b.post('/v1/register/pgp/finish', { challengeId: start.json().challengeId, code, deviceLabel: 'L', acceptedTerms: deps.config.termsVersion, termsSignature: SIG });
  expect(fin.statusCode, fin.body).toBe(201);
  return { b, k, name, id: (await accountIdByLoginName(deps, name))! };
}

/** A confirm-it's-you token from the PGP key `k` for `action` (confirm/pgp/start, then the decrypted code). */
async function confirmWithPgp(b: Browser, k: Pair, action: Record<string, unknown>): Promise<string> {
  const start = await b.post('/v1/confirm/pgp/start', { action });
  expect(start.statusCode, start.body).toBe(200);
  const code = codeOf(await decrypt(start.json().encryptedMessage, k.privateKey));
  const res = await b.post('/v1/confirm/pgp/finish', { challengeId: start.json().challengeId, code });
  expect(res.statusCode, res.body).toBe(200);
  return res.json().confirmToken as string;
}

const owed = async (id: string) => (await deps.db.query<{ owed: boolean }>('select second_method_owed as owed from accounts where id = $1', [id])).rows[0]!.owed;

const methodRows = async (id: string) => (await deps.db.query('select 1 from webauthn_credentials where account_id = $1', [id])).rows.length;

describe('owner Jess, 28 Nov 2026: a passwordless account finishes sign-up with two login methods', () => {
  it('a passwordless sign-up is flagged; a seeded (older) account is not', async () => {
    const { id } = await signUp('passkey');
    const older = await seedAccount(deps, { loginName: loginName() });
    const { rows } = await deps.db.query<{ id: string; owed: boolean }>('select id, second_method_owed as owed from accounts where id = any($1::uuid[])', [[id, older]]);
    expect(Object.fromEntries(rows.map((r) => [r.id, r.owed]))).toEqual({ [id]: true, [older]: false });
  });

  for (const kind of ['passkey', 'security-key'] as const) {
    it(`onboarding/end with one ${kind} is 409 second-method-required, and the window stays open`, async () => {
      const { b, id } = await signUp(kind);
      const end = await b.post('/v1/account/onboarding/end', {});
      expect(end.statusCode, end.body).toBe(409);
      expect(errorOf(end)).toBe('second-method-required');
      const { rows } = await deps.db.query<{ until: Date | null }>('select onboarding_until as until from sessions where account_id = $1', [id]);
      expect(rows.map((r) => r.until !== null)).toEqual([true]);
      // Still inside the window: a first key of the other kind needs no confirm, and then sign-up ends.
      const other = kind === 'passkey' ? 'security-key' : 'passkey';
      expect((await addKey(b, other)).finish?.statusCode).toBe(201);
      expect((await b.post('/v1/account/onboarding/end', {})).statusCode).toBe(200);
      expect((await deps.db.query<{ owed: boolean }>('select second_method_owed as owed from accounts where id = $1', [id])).rows[0]!.owed).toBe(false);
    });
  }

  it('a second key of the same kind counts (the reviewer: keys, not kinds), confirmed with the first', async () => {
    const { b, auth, id } = await signUp('security-key');
    const token = await confirmWith(b, auth, { kind: 'add-method', method: 'security-key' });
    const added = await addKey(b, 'security-key', token);
    expect(added.finish?.statusCode, added.finish?.body).toBe(201);
    expect(await methodRows(id)).toBe(2);
    expect((await b.post('/v1/account/onboarding/end', {})).statusCode).toBe(200);
  });

  it('the creating session is setup-only once its window has passed with one key', async () => {
    const { b } = await signUp('passkey');
    expect((await b.get('/v1/account/me')).json()).toMatchObject({ setupOnly: false });
    setNow(new Date(now.getTime() + 31 * MIN));
    expect((await b.get('/v1/account/me')).json()).toMatchObject({ setupOnly: true, methods: ['passkey'] });
    const wallets = await b.get('/v1/wallets');
    expect(wallets.statusCode).toBe(403);
    expect(errorOf(wallets)).toBe('second-method-required');
  });

  it('"Finish on another device": logged out with one key, the next login elsewhere is setup-only until the second method is added', async () => {
    const { b, auth, id } = await signUp('passkey');
    // The web's "Finish on another device" logs out at once (still inside the window).
    expect((await b.post('/v1/logout')).statusCode).toBe(200);
    const { b: phone, res } = await loginElsewhere(auth);
    expect(res.statusCode, res.body).toBe(200);
    const me = await phone.get('/v1/account/me');
    expect(me.json()).toMatchObject({ setupOnly: true, methods: ['passkey'] });
    for (const [method, url] of [['GET', '/v1/wallets'], ['GET', '/v1/trades'], ['GET', '/v1/account/offers']] as const) {
      const r = method === 'GET' ? await phone.get(url) : await phone.post(url);
      expect(r.statusCode, url).toBe(403);
      expect(errorOf(r), url).toBe('second-method-required');
    }
    // What it may do: confirm with its passkey and add a second one (Settings, Security).
    const token = await confirmWith(phone, auth, { kind: 'add-method', method: 'security-key' });
    const added = await addKey(phone, 'security-key', token);
    expect(added.finish?.statusCode, added.finish?.body).toBe(201);
    expect((await phone.get('/v1/account/me')).json()).toMatchObject({ setupOnly: false });
    expect((await phone.get('/v1/wallets')).statusCode).toBe(200);
    // Seen with two once, the flag is cleared for good.
    expect((await deps.db.query<{ owed: boolean }>('select second_method_owed as owed from accounts where id = $1', [id])).rows[0]!.owed).toBe(false);
  });

  it('a PGP sign-up is held the same way: 409 at the end with only its key, a passkey then ends it', async () => {
    const { b } = await pgpSignUp();
    const end = await b.post('/v1/account/onboarding/end', {});
    expect(end.statusCode).toBe(409);
    expect(errorOf(end)).toBe('second-method-required');
    expect((await addKey(b, 'passkey')).finish?.statusCode).toBe(201);
    expect((await b.post('/v1/account/onboarding/end', {})).statusCode).toBe(200);
  });

  it('"Finish on another device" after a PGP-only sign-up: the setup-only login confirms with its PGP key and adds a passkey', async () => {
    const { b, k, name, id } = await pgpSignUp();
    expect((await b.post('/v1/logout')).statusCode).toBe(200);
    const other = new Browser(app);
    const start = await other.post('/v1/login/pgp/start', { key: k.publicKey, loginName: name });
    expect(start.statusCode, start.body).toBe(200);
    const code = codeOf(await decrypt(start.json().encryptedMessage, k.privateKey));
    const login = await other.post('/v1/login/pgp/finish', { challengeId: start.json().challengeId, code, deviceLabel: 'Desk' });
    expect(login.statusCode, login.body).toBe(200);
    expect((await other.get('/v1/account/me')).json()).toMatchObject({ setupOnly: true, methods: ['pgp'] });
    expect(errorOf(await other.get('/v1/wallets'))).toBe('second-method-required');
    // The setup-only allowlist lets it confirm with the PGP key it has (confirm/pgp/start and finish).
    const token = await confirmWithPgp(other, k, { kind: 'add-method', method: 'passkey' });
    const added = await addKey(other, 'passkey', token);
    expect(added.finish?.statusCode, added.finish?.body).toBe(201);
    expect((await other.get('/v1/account/me')).json()).toMatchObject({ setupOnly: false });
    expect(await owed(id)).toBe(false);
  });

  it('a PGP key that is no longer usable (expired) does not count: 409 at the end, then setup-only', async () => {
    const { b, id } = await signUp('passkey');
    // Valid when added (made 10 minutes ago, good for 50), expired 40 minutes later: past the
    // 30-minute window, inside the session's length.
    const k = await genKey({ date: new Date(now.getTime() - 10 * MIN), keyExpirationTime: 50 * 60 });
    await insertPgpKey(deps.db, deps.config, { accountId: id, fingerprint: k.fingerprint, armored: k.publicKey, now });
    expect((await deps.db.query('select 1 from pgp_keys where account_id = $1', [id])).rows).toHaveLength(1);
    setNow(new Date(now.getTime() + 45 * MIN));
    const end = await b.post('/v1/account/onboarding/end', {});
    expect(end.statusCode, end.body).toBe(409);
    expect(errorOf(end)).toBe('second-method-required');
    // Past the window too: the session is setup-only, and the flag stays.
    expect((await b.get('/v1/account/me')).json()).toMatchObject({ setupOnly: true });
    expect(errorOf(await b.get('/v1/wallets'))).toBe('second-method-required');
    expect(await owed(id)).toBe(true);
  });

  it('a password sign-up is not flagged (its own rule, review M2, is unchanged)', async () => {
    const name = loginName();
    const b = new Browser(app);
    const reg = await b.post('/v1/register/password', { displayName: `P${name}`, loginName: name, password: 'Correct-Horse-9', deviceLabel: 'P', acceptedTerms: deps.config.termsVersion, termsSignature: SIG });
    expect(reg.statusCode, reg.body).toBe(201);
    expect(await owed((await accountIdByLoginName(deps, name))!)).toBe(false);
  });

  it('a PGP key usable now counts as a login method', async () => {
    const { b, id } = await signUp('passkey');
    const k = await genKey();
    await insertPgpKey(deps.db, deps.config, { accountId: id, fingerprint: k.fingerprint, armored: k.publicKey, now });
    expect((await b.post('/v1/account/onboarding/end', {})).statusCode).toBe(200);
  });

  it('an account made before the rule (no flag) with one key is not changed', async () => {
    const id = await seedAccount(deps, { loginName: loginName() });
    const b = new Browser(app);
    expect((await b.post('/t/login', { accountId: id, firstSession: true })).statusCode).toBe(200);
    const a = key('passkey');
    await deps.db.query(
      `insert into webauthn_credentials (account_id, credential_id, public_key, counter, kind, backed_up, device_type, label, created_at)
       values ($1, $2, $3, 0, 'passkey', true, 'multiDevice', 'k', $4)`,
      [id, Buffer.from(a.credentialId, 'base64url'), a.cosePublicKey, now],
    );
    expect((await b.post('/v1/account/onboarding/end', {})).statusCode).toBe(200);
    setNow(new Date(now.getTime() + 31 * MIN));
    expect((await b.get('/v1/account/me')).json()).toMatchObject({ setupOnly: false });
    expect((await b.get('/v1/wallets')).statusCode).toBe(200);
  });
});

describe('the 403 confirm-required path: a second key of the same kind in the sign-up window', () => {
  for (const kind of ['passkey', 'security-key'] as const) {
    it(`${kind}: without a confirm token the add is 403 confirm-required (action add-method), and nothing is added`, async () => {
      const { b, id } = await signUp(kind);
      const { start } = await addKey(b, kind);
      expect(start.statusCode, start.body).toBe(403);
      expect(start.json()).toEqual({ error: 'confirm-required', action: 'add-method' });
      expect(await methodRows(id)).toBe(1);
    });

    it(`${kind}: with a token from the first key it is added (the web's confirm sheet, then the add again)`, async () => {
      const { b, auth, id } = await signUp(kind);
      expect((await addKey(b, kind)).start.statusCode).toBe(403);
      const token = await confirmWith(b, auth, { kind: 'add-method', method: kind });
      const added = await addKey(b, kind, token);
      expect(added.finish?.statusCode, added.finish?.body).toBe(201);
      expect(await methodRows(id)).toBe(2);
    });
  }

  it('the first key of the other kind still needs no token in the window', async () => {
    const { b } = await signUp('passkey');
    expect((await addKey(b, 'security-key')).finish?.statusCode).toBe(201);
  });
});
