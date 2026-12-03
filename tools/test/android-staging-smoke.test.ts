// npm run smoke:android-staging (scripts/androidStagingSmoke.ts): the pure parts — the target guard,
// the result table and exit code, the redaction, the cookie jar, the event-stream reader and the
// logins file. The walk itself runs against the seeded API in apps/api/test/androidStagingSmoke.test.ts.
import { describe, expect, it } from 'vitest';
import {
  CookieJar, exitCodeFor, formatTable, msToNextStep, parseLoginsFile, safeDetail, smokeRefusal, sseSignals, urlRefusal, type CheckResult,
} from '../../scripts/androidStagingSmoke.js';

const ENV = { X2F_STAGING_URL: 'https://api.staging.x2f.example', X2F_STAGING_ORIGIN: 'https://staging.x2f.example' };

describe('smoke:android-staging guard', () => {
  it('lets through staging and this machine', () => {
    for (const u of [
      'https://api.staging.x2f.example', 'https://stg.x2f.example', 'https://dev.x2f.example/',
      'https://sandbox.example:8443', 'http://127.0.0.1:8080', 'http://localhost:8080', 'http://[::1]:8080', 'http://app.localhost',
    ]) expect(urlRefusal('X', u, false), u).toBeNull();
  });

  it('refuses production-looking hosts, even with --i-know', () => {
    for (const u of ['https://x2f.prod.example', 'https://api-production.staging.example', 'https://live.x2f.example', 'https://mainnet.staging.example', 'https://x2fproduction.com']) {
      expect(urlRefusal('X', u, false), u).toMatch(/production/);
      expect(urlRefusal('X', u, true), u).toMatch(/production/);
    }
  });

  it('refuses a remote host without a staging label unless --i-know', () => {
    for (const u of ['https://x2f.example', 'https://api.x2f.dev', 'https://staging-x2f.example', 'https://10.0.0.5', 'https://x2f.staging']) {
      expect(urlRefusal('X', u, false), u).toMatch(/does not look like staging/);
      expect(urlRefusal('X', u, true), u).toBeNull();
    }
  });

  it('refuses plain http off this machine, even with --i-know', () => {
    expect(urlRefusal('X', 'http://api.staging.x2f.example', false)).toMatch(/plain http/);
    expect(urlRefusal('X', 'http://api.staging.x2f.example', true)).toMatch(/plain http/);
  });

  it('refuses anything but a plain origin', () => {
    expect(urlRefusal('X2F_STAGING_URL', undefined, false)).toBe('X2F_STAGING_URL is not set');
    expect(urlRefusal('X', '  ', false)).toMatch(/not set/);
    expect(urlRefusal('X', 'not a url', false)).toMatch(/not a URL/);
    expect(urlRefusal('X', 'ftp://staging.example', false)).toMatch(/http\(s\)/);
    expect(urlRefusal('X', 'https://u:p@api.staging.example', false)).toMatch(/credentials/);
    expect(urlRefusal('X', 'https://api.staging.example/v1', false)).toMatch(/origin/);
    expect(urlRefusal('X', 'https://api.staging.example/?x=1', false)).toMatch(/origin/);
    expect(urlRefusal('X', 'https://api.staging.example/#x', false)).toMatch(/origin/);
    expect(urlRefusal('X', 'https://api.staging.example?', false)).toMatch(/origin/);
  });

  it('reads the target from the environment', () => {
    expect(smokeRefusal({ ...ENV, X2F_STAGING_URL: 'https://api.staging.x2f.example/' }, false)).toEqual({
      target: { baseUrl: 'https://api.staging.x2f.example', origin: 'https://staging.x2f.example', staff: null },
    });
    expect(smokeRefusal({ ...ENV, X2F_STAGING_STAFF_URL: 'https://staff.staging.x2f.example', X2F_STAGING_STAFF_ORIGIN: 'https://staff.staging.x2f.example' }, false)).toEqual({
      target: { baseUrl: 'https://api.staging.x2f.example', origin: 'https://staging.x2f.example', staff: { baseUrl: 'https://staff.staging.x2f.example', origin: 'https://staff.staging.x2f.example' } },
    });
  });

  it('refuses production settings and a malformed or half-given target', () => {
    const refused = (env: Record<string, string | undefined>, iKnow = false) => {
      const r = smokeRefusal(env, iKnow);
      return 'refused' in r ? r.refused : null;
    };
    expect(refused({ ...ENV, NODE_ENV: ' Production ' }, true)).toMatch(/NODE_ENV/);
    expect(refused({ ...ENV, X2F_MONERO_NETWORK: 'mainnet' }, true)).toMatch(/mainnet/);
    expect(refused({ ...ENV, X2F_MONERO_NETWORK: 'stagenet' })).toBeNull();
    expect(refused({ X2F_STAGING_URL: ENV.X2F_STAGING_URL })).toMatch(/X2F_STAGING_ORIGIN is not set/);
    expect(refused({ ...ENV, X2F_STAGING_ORIGIN: 'https://staging.x2f.example/' })).toMatch(/exactly as an Origin/);
    expect(refused({ ...ENV, X2F_STAGING_ORIGIN: 'https://Staging.x2f.example' })).toMatch(/exactly as an Origin/);
    expect(refused({ ...ENV, X2F_STAGING_ORIGIN: 'https://x2f.prod.example' }, true)).toMatch(/production/);
    expect(refused({ ...ENV, X2F_STAGING_STAFF_URL: 'https://staff.staging.x2f.example' })).toMatch(/X2F_STAGING_STAFF_ORIGIN is not set/);
    expect(refused({ ...ENV, X2F_STAGING_STAFF_ORIGIN: 'https://staff.staging.x2f.example' })).toMatch(/X2F_STAGING_STAFF_URL is not set/);
    expect(refused({ ...ENV, X2F_STAGING_STAFF_URL: 'https://staff.live.example', X2F_STAGING_STAFF_ORIGIN: 'https://staff.live.example' }, true)).toMatch(/production/);
  });
});

describe('smoke:android-staging results', () => {
  const rows: CheckResult[] = [
    { who: '-', check: 'GET /healthz', outcome: 'PASS', detail: '200' },
    { who: 'seed_ana_buys', check: 'GET /v1/wallets', outcome: 'FAIL', detail: '401 not-authenticated' },
    { who: '-', check: 'staff API', outcome: 'SKIP', detail: 'X2F_STAGING_STAFF_URL / X2F_STAGING_STAFF_ORIGIN not set' },
  ];

  it('prints aligned columns and a summary', () => {
    const lines = formatTable(rows).split('\n');
    expect(lines[0]).toBe('RESULT  WHO            CHECK            DETAIL');
    expect(lines[1]).toBe('------  -------------  ---------------  ------');
    expect(lines[2]).toBe('PASS    -              GET /healthz     200');
    expect(lines[3]).toBe('FAIL    seed_ana_buys  GET /v1/wallets  401 not-authenticated');
    expect(lines[4]).toBe('SKIP    -              staff API        X2F_STAGING_STAFF_URL / X2F_STAGING_STAFF_ORIGIN not set');
    expect(lines.at(-1)).toBe('1 passed, 1 failed, 1 skipped');
  });

  it('redacts secrets that reach a detail anyway', () => {
    const table = formatTable([{ who: '-', check: 'x', outcome: 'FAIL', detail: 'set-cookie __Host-x2f_session=abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG; Path=/' }]);
    expect(table).not.toContain('abcdefghijklmnop');
    expect(table).toContain('[redacted]');
  });

  it('exits 1 on any failure or when nothing passed', () => {
    expect(exitCodeFor(rows)).toBe(1);
    expect(exitCodeFor(rows.filter((r) => r.outcome !== 'FAIL'))).toBe(0);
    expect(exitCodeFor(rows.filter((r) => r.outcome === 'SKIP'))).toBe(1);
    expect(exitCodeFor([])).toBe(1);
  });
});

describe('smoke:android-staging safeDetail', () => {
  it('keeps statuses, codes and setting names', () => {
    expect(safeDetail('409 wrong-state')).toBe('409 wrong-state');
    expect(safeDetail('X2F_STAGING_STAFF_URL / X2F_STAGING_STAFF_ORIGIN not set')).toBe('X2F_STAGING_STAFF_URL / X2F_STAGING_STAFF_ORIGIN not set');
  });

  it('removes cookies, tokens, keys and control characters, and caps the length', () => {
    expect(safeDetail('token: s3cr3t')).toBe('[redacted]');
    expect(safeDetail('session=abc')).toBe('[redacted]');
    expect(safeDetail('cookie Ab3dEfGh1jKlMn0pQrStUvWx_yz-12')).toBe('cookie [redacted]');
    expect(safeDetail(`a ${'0123456789abcdef'.repeat(4)} b`)).toBe('a [redacted] b');
    expect(safeDetail('x -----BEGIN PGP PRIVATE KEY BLOCK-----\nabc\n-----END PGP PRIVATE KEY BLOCK----- y')).toBe('x [redacted] y');
    expect(safeDetail('a\u001b[31mb\nc')).toBe('a [31mb c');
    expect(safeDetail('word '.repeat(40))).toHaveLength(80);
  });
});

describe('smoke:android-staging cookie jar', () => {
  const now = new Date('2026-12-03T12:00:00Z');

  it('keeps, replaces and sends cookies by name', () => {
    const jar = new CookieJar();
    expect(jar.header()).toBeUndefined();
    jar.store(['__Host-x2f_dev=d1; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=34560000', '__Host-x2f_session=s1; Path=/; Secure; HttpOnly'], now);
    expect(jar.header()).toBe('__Host-x2f_dev=d1; __Host-x2f_session=s1');
    jar.store(['__Host-x2f_session=s2=x; Path=/'], now);
    expect(jar.header()).toBe('__Host-x2f_dev=d1; __Host-x2f_session=s2=x');
  });

  it('drops a cookie cleared by an empty value, Max-Age=0 or a past Expires', () => {
    for (const clear of ['__Host-x2f_session=; Path=/', '__Host-x2f_session=x; Max-Age=0', '__Host-x2f_session=x; Expires=Thu, 01 Jan 1970 00:00:00 GMT']) {
      const jar = new CookieJar();
      jar.store(['__Host-x2f_session=s1; Path=/'], now);
      jar.store([clear], now);
      expect(jar.has('__Host-x2f_session'), clear).toBe(false);
    }
    const jar = new CookieJar();
    jar.store(['__Host-x2f_session=s1; Expires=Thu, 01 Jan 2099 00:00:00 GMT', 'garbage', '=nameless'], now);
    expect(jar.header()).toBe('__Host-x2f_session=s1');
  });
});

describe('smoke:android-staging event stream', () => {
  it('reads the preamble, heartbeats and events by line', () => {
    expect(sseSignals('retry: 3000\n\n')).toEqual(['retry']);
    expect(sseSignals(':\n\n')).toEqual(['heartbeat']);
    expect(sseSignals('data: {"type":"trade"}\r\n\r\n:\r\n')).toEqual(['event', 'heartbeat']);
    expect(sseSignals('event: x\nid: 1\n\n')).toEqual([]);
  });
});

describe('smoke:android-staging authenticator retry', () => {
  it('waits for the start of the next 30-second step', () => {
    expect(msToNextStep(new Date(Date.UTC(2026, 11, 3, 12, 0, 0)))).toBe(30_500);
    expect(msToNextStep(new Date(Date.UTC(2026, 11, 3, 12, 0, 29, 900)))).toBe(600);
  });
});

describe('smoke:android-staging logins file', () => {
  it('reads the seed file and refuses anything else', () => {
    const file = { version: 1, logins: { a: { kind: 'trader', tradeTag: 'seed_a', loginName: 'a', vendor: true, pgpPrivateKeys: ['k'], totpSecret: 'S', createdAt: 'x' } } };
    expect(parseLoginsFile(JSON.stringify(file)).map((l) => l.tradeTag)).toEqual(['seed_a']);
    expect(() => parseLoginsFile('{')).toThrow(/not JSON/);
    expect(() => parseLoginsFile('{"version":2,"logins":{}}')).toThrow(/not a seed/);
    expect(() => parseLoginsFile('{"version":1,"logins":{"a":{"kind":"owner"}}}')).toThrow(/wrong shape/);
  });
});
