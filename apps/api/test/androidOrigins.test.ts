import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Deps } from '../src/app.js';
import { fileAttestationPolicy } from '../src/auth/attestation.js';
import { androidOriginsFor, assetLinksFor, certFingerprint, loadAndroidConfig, parseAndroidOrigins } from '../src/auth/androidOrigins.js';
import { verifyWebAuthnAssertion, verifyWebAuthnRegistration, webauthnAssertionOptions, webauthnRegistrationOptions } from '../src/auth/webauthn.js';
import { loadConfig } from '../src/config.js';
import { seedAccount } from './helpers/accounts.js';
import { testApp } from './helpers/app.js';
import { createSoftAuthenticator, createTestCa, writeTestMds, type TestCa } from './helpers/softAuthenticator.js';
import { VAPID_ENV } from './helpers/vapid.js';

/**
 * Native Android passkeys (auth/androidOrigins.ts): an `android:apk-key-hash:` origin is accepted
 * only when it is exactly one configured for the account's kind; nothing changes when unset; the
 * owner never; start-up refuses a malformed list.
 */

const hashOf = (cert: string) => createHash('sha256').update(cert).digest('base64url');
const APP = `android:apk-key-hash:${hashOf('x2f trader app signing cert')}`;
const OTHER_APP = `android:apk-key-hash:${hashOf('someone else')}`;
const STAFF_APP = `android:apk-key-hash:${hashOf('x2f staff app signing cert')}`;
const WEB = 'https://x2f.test';
const ALLOWED = '11111111-2222-4333-8444-555555555555';

const FULL_ENV = {
  X2F_ORIGINS: WEB,
  X2F_RP_ID: 'x2f.test',
  DATABASE_URL: 'postgres://u:p@127.0.0.1:5432/x2f',
  X2F_SERVER_KEY: Buffer.alloc(32, 7).toString('base64'),
  X2F_MONERO_NETWORK: 'stagenet',
  X2F_TERMS_VERSION: '2026-10-17',
  X2F_PGP_SIGNING_KEY_PATH: '/srv/x2f/signing.asc',
  X2F_PGP_SIGNING_FINGERPRINT: 'a'.repeat(40),
  X2F_RECOVERY_CODE_KEYS: `1:${Buffer.alloc(32, 2).toString('base64')}`,
  X2F_TOTP_KEYS: `1:${Buffer.alloc(32, 3).toString('base64')}`,
  X2F_LOGIN_NAME_KEYS: `1:${Buffer.alloc(32, 4).toString('base64')}`,
  X2F_TICKET_KEYS: `1:${Buffer.alloc(32, 5).toString('base64')}`,
  ...VAPID_ENV,
};

describe('Android origin configuration', () => {
  it('is empty when unset, and loadConfig then behaves as before', () => {
    expect(parseAndroidOrigins('X', undefined)).toEqual([]);
    expect(parseAndroidOrigins('X', '')).toEqual([]);
    const c = loadConfig(FULL_ENV);
    expect(c.androidTraderOrigins).toEqual([]);
    expect(c.androidStaffOrigins).toEqual([]);
    expect(c.androidPackage).toBeNull();
    expect(c.origins).toEqual([WEB]);
  });

  it('loads exact entries, trader and staff separately', () => {
    const c = loadConfig({
      ...FULL_ENV,
      X2F_ANDROID_APK_KEY_HASHES: `${APP} , ${OTHER_APP}`,
      X2F_ANDROID_STAFF_APK_KEY_HASHES: STAFF_APP,
      X2F_ANDROID_PACKAGE: 'org.x2f.app',
    });
    expect(c.androidTraderOrigins).toEqual([APP, OTHER_APP]);
    expect(c.androidStaffOrigins).toEqual([STAFF_APP]);
    expect(c.androidPackage).toBe('org.x2f.app');
    // The web origins are untouched by the Android lists.
    expect(c.origins).toEqual([WEB]);
  });

  const hash = APP.slice('android:apk-key-hash:'.length);
  it.each([
    ['a wildcard', 'android:apk-key-hash:*'],
    ['a prefix wildcard', `android:apk-key-hash:${hash.slice(0, 20)}*`],
    ['no prefix', hash],
    ['a bare prefix', 'android:apk-key-hash:'],
    ['a different prefix', `android:apk-hash:${hash}`],
    ['an upper-case prefix', `ANDROID:apk-key-hash:${hash}`],
    ['42 characters', `android:apk-key-hash:${hash.slice(0, 42)}`],
    ['44 characters', `android:apk-key-hash:${hash}A`],
    ['padding', `android:apk-key-hash:${hash}=`],
    ['standard base64', `android:apk-key-hash:${'+/'.repeat(21)}A`],
    ['a non-canonical last character', `android:apk-key-hash:${hash.slice(0, 42)}${hash.endsWith('B') ? 'C' : 'B'}`],
    ['a hex fingerprint', `android:apk-key-hash:${'AB:'.repeat(31)}AB`],
    ['a web origin', 'https://x2f.test'],
    ['an empty entry', `${APP},`],
    ['a blank entry', `${APP}, ,${OTHER_APP}`],
    ['a duplicate', `${APP},${APP}`],
    ['a trailing space inside the hash', `android:apk-key-hash:${hash.slice(0, 21)} ${hash.slice(21)}`],
  ])('refuses to start with %s', (_what, raw) => {
    expect(() => loadConfig({ ...FULL_ENV, X2F_ANDROID_APK_KEY_HASHES: raw })).toThrow(/X2F_ANDROID_APK_KEY_HASHES is malformed/);
    expect(() => loadConfig({ ...FULL_ENV, X2F_ANDROID_STAFF_APK_KEY_HASHES: raw })).toThrow(/X2F_ANDROID_STAFF_APK_KEY_HASHES is malformed/);
  });

  it('accepts only canonical hashes: a sample last character with stray bits is refused', () => {
    // 32 bytes → 43 characters whose last carries 4 bits and 2 zero bits: only A, E, I, ... w, 0, 4, 8.
    const canonical = APP;
    expect(parseAndroidOrigins('X', canonical)).toEqual([canonical]);
    const last = canonical.at(-1)!;
    const sibling = String.fromCharCode(last.charCodeAt(0) + 1);
    expect(() => parseAndroidOrigins('X', canonical.slice(0, -1) + sibling)).toThrow(/malformed/);
  });

  it('refuses a malformed package, or a package with no certificate', () => {
    expect(() => loadAndroidConfig({ X2F_ANDROID_APK_KEY_HASHES: APP, X2F_ANDROID_PACKAGE: 'x2f' })).toThrow(/X2F_ANDROID_PACKAGE/);
    expect(() => loadAndroidConfig({ X2F_ANDROID_APK_KEY_HASHES: APP, X2F_ANDROID_PACKAGE: 'org.x2f.*' })).toThrow(/X2F_ANDROID_PACKAGE/);
    expect(() => loadAndroidConfig({ X2F_ANDROID_APK_KEY_HASHES: APP, X2F_ANDROID_PACKAGE: '1org.x2f' })).toThrow(/X2F_ANDROID_PACKAGE/);
    expect(() => loadAndroidConfig({ X2F_ANDROID_PACKAGE: 'org.x2f.app' })).toThrow(/X2F_ANDROID_PACKAGE.*X2F_ANDROID_APK_KEY_HASHES/);
    expect(() => loadAndroidConfig({ X2F_ANDROID_STAFF_APK_KEY_HASHES: STAFF_APP, X2F_ANDROID_PACKAGE: 'org.x2f.app' })).toThrow(/X2F_ANDROID_PACKAGE/);
  });

  it('gives trader and member the trader list, staff only the staff list, the owner nothing', () => {
    const c = { androidTraderOrigins: [APP], androidStaffOrigins: [STAFF_APP] };
    expect(androidOriginsFor(c, 'trader')).toEqual([APP]);
    expect(androidOriginsFor(c, 'member')).toEqual([APP]);
    expect(androidOriginsFor(c, 'staff')).toEqual([STAFF_APP]);
    expect(androidOriginsFor(c, 'owner')).toEqual([]);
    // Staff default: a trader list alone never lets staff in.
    expect(androidOriginsFor({ androidTraderOrigins: [APP] }, 'staff')).toEqual([]);
    expect(androidOriginsFor({}, 'trader')).toEqual([]);
  });

  it('turns a hash into the colon-separated SHA-256 fingerprint asset links use', () => {
    const hex = createHash('sha256').update('x2f trader app signing cert').digest('hex').toUpperCase();
    expect(certFingerprint(APP)).toBe(hex.match(/../g)!.join(':'));
    expect(assetLinksFor({ androidTraderOrigins: [APP] })).toBeNull();
    expect(assetLinksFor({ androidTraderOrigins: [APP], androidPackage: 'org.x2f.app' })).toEqual([
      {
        relation: ['delegate_permission/common.get_login_creds'],
        target: { namespace: 'android_app', package_name: 'org.x2f.app', sha256_cert_fingerprints: [hex.match(/../g)!.join(':')] },
      },
    ]);
  });
});

describe('WebAuthn ceremonies with Android origins', () => {
  let app: FastifyInstance;
  let deps: Deps;
  let ca: TestCa;
  let mdsDir: string;
  let seq = 0;
  let owners: string[] = [];
  const name = (p: string) => `${p}${String(++seq).padStart(4, '0')}and`;

  beforeAll(async () => {
    ca = createTestCa();
    mdsDir = await mkdtemp(join(tmpdir(), 'x2f-mds-android-'));
    await writeTestMds(mdsDir, ca, { statements: [ALLOWED], allow: [ALLOWED] });
    const attestation = fileAttestationPolicy(mdsDir);
    await attestation.init();
    ({ app, deps } = await testApp({ attestation }));
  });
  afterAll(async () => {
    await app.close();
    await rm(mdsDir, { recursive: true, force: true });
  });
  afterEach(async () => {
    if (owners.length > 0) await deps.db.query('delete from accounts where id = any($1::uuid[])', [owners]);
    owners = [];
    delete deps.config.androidTraderOrigins;
    delete deps.config.androidStaffOrigins;
    delete deps.config.androidPackage;
  });

  /** Registers a passkey for `accountId` with `origin` in clientDataJSON; then asserts with `assertOrigin`. */
  async function passkey(accountId: string, origin: string) {
    const challenge = new Uint8Array(32).fill(++seq % 250);
    const options = await webauthnRegistrationOptions(deps, accountId, { kind: 'passkey', challenge });
    const key = createSoftAuthenticator({ backedUp: true, userVerified: true });
    const register = () => verifyWebAuthnRegistration(deps, accountId, key.register(options, origin), challenge, { kind: 'passkey' });
    const assert = async (assertOrigin: string) => {
      const c = new Uint8Array(32).fill(++seq % 250);
      const o = await webauthnAssertionOptions(deps, accountId, c);
      return verifyWebAuthnAssertion(deps, accountId, key.authenticate(o, assertOrigin), c);
    };
    return { register, assert, key };
  }

  const refused = { status: 401, code: 'webauthn-failed' };

  it('refuses an Android origin when nothing is configured', async () => {
    const trader = await seedAccount(deps, { loginName: name('trd'), kind: 'trader', methods: false });
    await expect((await passkey(trader, APP)).register()).rejects.toMatchObject(refused);
    // Assertion too: a credential registered on the web cannot then be used from the app.
    const web = await passkey(trader, WEB);
    await web.register();
    await expect(web.assert(APP)).rejects.toMatchObject(refused);
    expect(await web.assert(WEB)).toMatchObject({ kind: 'passkey' });
  });

  it('accepts exactly a configured hash for a trader, registration and login', async () => {
    deps.config.androidTraderOrigins = [APP];
    const trader = await seedAccount(deps, { loginName: name('trd'), kind: 'trader', methods: false });
    const pk = await passkey(trader, APP);
    expect(await pk.register()).toMatchObject({ kind: 'passkey', credentialId: pk.key.credentialId });
    expect(await pk.assert(APP)).toMatchObject({ kind: 'passkey' });
    // The same passkey still works on the web, unchanged.
    expect(await pk.assert(WEB)).toMatchObject({ kind: 'passkey' });
  });

  it('refuses a different hash, a near miss, or a non-exact spelling', async () => {
    deps.config.androidTraderOrigins = [APP];
    const trader = await seedAccount(deps, { loginName: name('trd'), kind: 'trader', methods: false });
    for (const origin of [OTHER_APP, `${APP}=`, APP.slice(0, -1), APP.toLowerCase() === APP ? APP.toUpperCase() : APP.toLowerCase(), `${APP}/`, ` ${APP}`, 'android:apk-key-hash:*']) {
      await expect((await passkey(trader, origin)).register(), origin).rejects.toMatchObject(refused);
    }
    const web = await passkey(trader, WEB);
    await web.register();
    await expect(web.assert(OTHER_APP)).rejects.toMatchObject(refused);
  });

  it('keeps web origins exactly as before (a configured Android list adds nothing for the web)', async () => {
    deps.config.androidTraderOrigins = [APP];
    const trader = await seedAccount(deps, { loginName: name('trd'), kind: 'trader', methods: false });
    expect(await (await passkey(trader, WEB)).register()).toMatchObject({ kind: 'passkey' });
    for (const origin of ['https://x2f.test/', 'https://evil.test', 'http://x2f.test', 'https://x2f.test:444']) {
      await expect((await passkey(trader, origin)).register(), origin).rejects.toMatchObject(refused);
    }
  });

  it('accepts the trader list for a team member', async () => {
    deps.config.androidTraderOrigins = [APP];
    const member = await seedAccount(deps, { loginName: name('mbr'), kind: 'member' });
    expect(await (await passkey(member, APP)).register()).toMatchObject({ kind: 'passkey' });
  });

  it('refuses staff by default, even with a trader list configured', async () => {
    deps.config.androidTraderOrigins = [APP, STAFF_APP];
    const staff = await seedAccount(deps, { loginName: name('crew'), kind: 'staff' });
    await expect((await passkey(staff, APP)).register()).rejects.toMatchObject(refused);
    await expect((await passkey(staff, STAFF_APP)).register()).rejects.toMatchObject(refused);
    const web = await passkey(staff, WEB);
    await web.register();
    await expect(web.assert(APP)).rejects.toMatchObject(refused);
  });

  it('accepts staff only with the separate staff list, and only its own hashes', async () => {
    deps.config.androidStaffOrigins = [STAFF_APP];
    const staff = await seedAccount(deps, { loginName: name('crew'), kind: 'staff' });
    const pk = await passkey(staff, STAFF_APP);
    expect(await pk.register()).toMatchObject({ kind: 'passkey' });
    expect(await pk.assert(STAFF_APP)).toMatchObject({ kind: 'passkey' });
    await expect(pk.assert(APP)).rejects.toMatchObject(refused);
    // A trader is not let in by the staff list.
    const trader = await seedAccount(deps, { loginName: name('trd'), kind: 'trader', methods: false });
    await expect((await passkey(trader, STAFF_APP)).register()).rejects.toMatchObject(refused);
  });

  it('never accepts an Android origin for the owner, whatever is configured', async () => {
    deps.config.androidTraderOrigins = [APP];
    deps.config.androidStaffOrigins = [STAFF_APP];
    const owner = await seedAccount(deps, { loginName: name('boss'), kind: 'owner' });
    owners.push(owner);
    const challenge = new Uint8Array(32).fill(3);
    const options = await webauthnRegistrationOptions(deps, owner, { kind: 'security-key', challenge });
    const make = () => createSoftAuthenticator({ backedUp: false, userVerified: true, attestation: { aaguid: ALLOWED, ca } });
    for (const origin of [APP, STAFF_APP]) {
      await expect(verifyWebAuthnRegistration(deps, owner, make().register(options, origin), challenge, { kind: 'security-key' })).rejects.toMatchObject(refused);
    }
    const key = make();
    expect(await verifyWebAuthnRegistration(deps, owner, key.register(options, WEB), challenge, { kind: 'security-key' })).toMatchObject({ attested: true });
    const c = new Uint8Array(32).fill(4);
    const o = await webauthnAssertionOptions(deps, owner, c);
    await expect(verifyWebAuthnAssertion(deps, owner, key.authenticate(o, STAFF_APP), c)).rejects.toMatchObject(refused);
    await expect(verifyWebAuthnAssertion(deps, owner, key.authenticate(o, APP), c)).rejects.toMatchObject(refused);
  });

  it('keeps the RP ID: an Android origin with another RP ID is refused', async () => {
    deps.config.androidTraderOrigins = [APP];
    const trader = await seedAccount(deps, { loginName: name('trd'), kind: 'trader', methods: false });
    const challenge = new Uint8Array(32).fill(8);
    const options = await webauthnRegistrationOptions(deps, trader, { kind: 'passkey', challenge });
    const key = createSoftAuthenticator({ backedUp: true, userVerified: true });
    await expect(
      verifyWebAuthnRegistration(deps, trader, key.register(options, APP, { rpId: 'app.x2f.test' }), challenge, { kind: 'passkey' }),
    ).rejects.toMatchObject(refused);
  });

  it('serves /.well-known/assetlinks.json only when configured', async () => {
    let res = await app.inject({ method: 'GET', url: '/.well-known/assetlinks.json' });
    expect(res.statusCode).toBe(404);
    deps.config.androidTraderOrigins = [APP];
    deps.config.androidStaffOrigins = [STAFF_APP];
    deps.config.androidPackage = 'org.x2f.app';
    res = await app.inject({ method: 'GET', url: '/.well-known/assetlinks.json' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/^application\/json/);
    // Only the trader app: the staff certificate is never published here.
    expect(res.json()).toEqual([
      {
        relation: ['delegate_permission/common.get_login_creds'],
        target: { namespace: 'android_app', package_name: 'org.x2f.app', sha256_cert_fingerprints: [certFingerprint(APP)] },
      },
    ]);
  });
});
