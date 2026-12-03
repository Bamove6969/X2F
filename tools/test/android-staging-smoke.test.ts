// npm run smoke:android-staging (scripts/androidStagingSmoke.ts): the pure parts — the target guard,
// the result table and exit code, the redaction, the cookie jar, the event-stream reader and the
// logins file, plus the client, the authenticator retry and the mainnet stop over a fake fetch. The
// walk itself runs against the seeded API in apps/api/test/androidStagingSmoke.test.ts.
import { describe, expect, it } from 'vitest';
import {
  CookieJar, SmokeClient, exitCodeFor, failure, formatTable, isMainnetAddress, msToNextStep, parseLoginsFile, runSmoke, safeDetail, smokeRefusal,
  sseSignals, traderLogin, urlRefusal, type CheckResult, type SmokeLogin,
} from '../../scripts/androidStagingSmoke.js';
import { stepOf, totpCode } from '../regtest/totp.js';

const ENV = { X2F_STAGING_URL: 'https://api.staging.x2f.example', X2F_STAGING_ORIGIN: 'https://staging.x2f.example' };

describe('smoke:android-staging guard', () => {
  it('lets through staging and this machine', () => {
    for (const u of [
      'https://api.staging.x2f.example', 'https://stg.x2f.example', 'https://dev.x2f.example/',
      'https://sandbox.example:8443', 'http://127.0.0.1:8080', 'http://127.4.5.6', 'http://localhost:8080', 'http://[::1]:8080',
    ]) expect(urlRefusal('X', u, false), u).toBeNull();
  });

  it('counts only localhost, 127.0.0.0/8 and ::1 as this machine, not *.localhost', () => {
    for (const u of ['http://app.localhost', 'http://localhost.example', 'http://128.0.0.1', 'http://[::2]']) {
      expect(urlRefusal('X', u, true), u).toMatch(/plain http/);
    }
    expect(urlRefusal('X', 'https://app.localhost', false)).toMatch(/does not look like staging/);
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
    // The base URL is the parsed origin: host lower-cased, default port dropped, whitespace and slash gone.
    expect(smokeRefusal({ ...ENV, X2F_STAGING_URL: ' HTTPS://API.Staging.x2f.example:443/ ' }, false)).toMatchObject({
      target: { baseUrl: 'https://api.staging.x2f.example' },
    });
    expect(smokeRefusal({ ...ENV, X2F_STAGING_URL: 'http://127.1:8080' }, false)).toMatchObject({ target: { baseUrl: 'http://127.0.0.1:8080' } });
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

// ── over a fake fetch ────────────────────────────────────────────────────────

type FakeFetch = (url: string, init: RequestInit) => Promise<Response>;
const asFetch = (f: FakeFetch) => f as unknown as typeof fetch;
const json = (status: number, body: unknown, setCookie: string[] = []) =>
  new Response(body === undefined ? null : JSON.stringify(body), { status, headers: [['content-type', 'application/json'], ...setCookie.map((c) => ['set-cookie', c] as [string, string])] });

// A valid base32 authenticator secret (not a real one).
const SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';

describe('smoke:android-staging authenticator retry over the wire', () => {
  it('logs in with the next step when the current step was spent, after waiting for it', async () => {
    const start = Date.UTC(2026, 11, 3, 12, 0, 10);
    const spent = totpCode(SECRET, stepOf(start));
    let clock = start;
    const sent: string[] = [];
    const slept: number[] = [];
    const fake: FakeFetch = async (url, init) => {
      expect(url).toBe('https://api.staging.x2f.example/v1/login/totp');
      const code = (JSON.parse(init.body as string) as { code: string }).code;
      sent.push(code);
      // The API takes each code once: the current step's code is already spent.
      if (code === spent) return json(401, { error: 'credentials-invalid' });
      return code === totpCode(SECRET, stepOf(clock)) ? json(200, { status: 'ok' }, ['__Host-x2f_session=s1; Path=/; Secure; HttpOnly']) : json(401, { error: 'credentials-invalid' });
    };
    const c = new SmokeClient('https://api.staging.x2f.example', 'https://staging.x2f.example', asFetch(fake));
    const login: SmokeLogin = { kind: 'trader', tradeTag: 'seed_a', loginName: 'seed-a-login', pgpPrivateKeys: [], totpSecret: SECRET };
    const out = await traderLogin(c, login, 'totp', () => new Date(clock), async (ms) => {
      slept.push(ms);
      clock += ms;
    });
    expect(out).toEqual({ ok: true, via: 'authenticator code (next step)' });
    expect(slept).toEqual([20_500]);
    expect(sent).toEqual([spent, totpCode(SECRET, stepOf(start) + 1)]);
    expect(stepOf(clock)).toBe(stepOf(start) + 1);
    expect(c.jar.has('__Host-x2f_session')).toBe(true);
  });

  it('tries once more only, and reports the second refusal', async () => {
    let clock = Date.UTC(2026, 11, 3, 12, 0, 0);
    let calls = 0;
    const c = new SmokeClient('https://api.staging.x2f.example', 'https://staging.x2f.example', asFetch(async () => {
      calls++;
      return json(401, { error: 'credentials-invalid' });
    }));
    const out = await traderLogin(c, { kind: 'trader', tradeTag: 't', loginName: 'n', pgpPrivateKeys: [], totpSecret: SECRET }, 'totp', () => new Date(clock), async (ms) => {
      clock += ms;
    });
    expect(out).toEqual({ ok: false, detail: 'finish 401 credentials-invalid' });
    expect(calls).toBe(2);
  });
});

/** A streamed answer: `chunks` in order, then held open until the request is aborted. */
function streaming(chunks: string[], signal: AbortSignal, contentType = 'text/event-stream; charset=utf-8'): Response {
  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(ctl) {
      for (const ch of chunks) ctl.enqueue(enc.encode(ch));
      signal.addEventListener('abort', () => {
        try {
          ctl.error(signal.reason);
        } catch {
          /* already closed */
        }
      });
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': contentType } });
}

describe('smoke:android-staging SmokeClient.stream', () => {
  const client = (f: FakeFetch) => {
    const c = new SmokeClient('https://api.staging.x2f.example', 'https://staging.x2f.example', asFetch(f));
    c.jar.store(['__Host-x2f_session=s1; Path=/']);
    return c;
  };

  it('sends Origin and the cookie, and reads a signal split across chunks mid-line', async () => {
    let headers: Record<string, string> = {};
    const c = client(async (url, init) => {
      expect(url).toBe('https://api.staging.x2f.example/v1/events');
      headers = init.headers as Record<string, string>;
      // `data:` is split in the middle; the first chunk's `retry:` is not wanted.
      return streaming(['retry: 3000\n\nda', 'ta: {"type":"tr', 'ade"}\n\n'], init.signal!);
    });
    expect(await c.stream('/v1/events', ['event'], 5_000)).toEqual({ status: 200, error: null, contentType: 'text/event-stream; charset=utf-8', got: 'event' });
    expect(headers).toMatchObject({ accept: 'text/event-stream', origin: 'https://staging.x2f.example', cookie: '__Host-x2f_session=s1' });
  });

  it('does not read half a line: a `:` that is the start of a longer line is not a heartbeat yet', async () => {
    const c = client(async (_u, init) => streaming([':', ' ping\r', '\n'], init.signal!));
    expect((await c.stream('/v1/events', ['heartbeat'], 5_000)).got).toBe('heartbeat');
    const d = client(async (_u, init) => streaming(['retry: 3000\n', 'data: x'], init.signal!));
    expect((await d.stream('/v1/events', ['event'], 50)).got).toBeNull();
  });

  it('answers timed-out when no answer arrives in time', async () => {
    const c = client((_u, init) => new Promise<Response>((_, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason))));
    expect(await c.stream('/v1/events', ['retry'], 20)).toEqual({ status: 0, error: 'timed-out', contentType: '', got: null });
  });

  it('answers 200 and nothing got when the stream stays quiet past the timeout', async () => {
    const c = client(async (_u, init) => streaming(['retry: 3000\n\n'], init.signal!));
    expect(await c.stream('/v1/events', ['heartbeat', 'event'], 30)).toEqual({ status: 200, error: null, contentType: 'text/event-stream; charset=utf-8', got: null });
  });

  it('answers the status and the API error code of a refused stream, never the body', async () => {
    const c = client(async () => json(401, { error: 'not-authenticated', detail: 'secret-ish text' }));
    expect(await c.stream('/v1/events', ['retry'], 5_000)).toEqual({ status: 401, error: 'not-authenticated', contentType: 'application/json', got: null });
    const d = client(async () => new Response('<html>oops</html>', { status: 502, headers: { 'content-type': 'text/html' } }));
    expect(await d.stream('/v1/events', ['retry'], 5_000)).toEqual({ status: 502, error: null, contentType: 'text/html', got: null });
    const e = client(async () => json(403, { error: 'Not A Plain Code: https://x.example/?token=abc' }));
    expect((await e.stream('/v1/events', ['retry'], 5_000)).error).toBeNull();
  });
});

describe('smoke:android-staging request errors', () => {
  const leaky = 'connect failed https://api.staging.x2f.example/v1/login/totp body {"code":"123456","loginName":"seed-a-login"}';

  it('reduces a thrown error to its system code or its name', () => {
    expect(failure(new TypeError(leaky, { cause: { code: 'ECONNREFUSED', message: leaky } }))).toBe('ECONNREFUSED');
    expect(failure(new TypeError(leaky))).toBe('TypeError');
    expect(failure(new TypeError(leaky, { cause: { code: leaky } }))).toBe('TypeError');
    expect(failure(leaky)).toBe('error');
  });

  it('prints none of the message in the table', async () => {
    const results = await runSmoke({
      target: { baseUrl: 'https://api.staging.x2f.example', origin: 'https://staging.x2f.example', staff: null },
      logins: [],
      fetch: asFetch(async () => {
        throw new TypeError(leaky, { cause: { code: 'ENOTFOUND' } });
      }),
    });
    expect(results).toEqual([{ who: '-', check: 'GET /healthz', outcome: 'FAIL', detail: 'unreachable: ENOTFOUND' }]);
    const table = formatTable(results);
    expect(table).not.toMatch(/https:|123456|seed-a-login|body/);
  });
});

describe('smoke:android-staging mainnet stop', () => {
  const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  const addr = (first: string, n: number) => first + Array.from({ length: n - 1 }, (_, i) => B58[(i * 7) % B58.length]).join('');

  it('knows a full-length mainnet address by its prefix', () => {
    expect(isMainnetAddress(addr('4', 95))).toBe(true);
    expect(isMainnetAddress(addr('8', 95))).toBe(true);
    expect(isMainnetAddress(addr('4', 106))).toBe(true);
    for (const a of [addr('5', 95), addr('7', 95), addr('9', 95), addr('A', 95), addr('B', 106), addr('8', 106), addr('4', 94), addr('4', 96), `4${'0'.repeat(94)}`, 4, null]) {
      expect(isMainnetAddress(a), String(a)).toBe(false);
    }
  });

  it('fails and stops the run when a wallet holds a mainnet address, after logging out', async () => {
    const mainnet = addr('4', 95);
    const seen: string[] = [];
    const fake: FakeFetch = async (url, init) => {
      const path = url.replace('https://api.staging.x2f.example', '');
      const method = init.method ?? 'GET';
      seen.push(`${method} ${path}`);
      const h = init.headers as Record<string, string>;
      if (path === '/healthz') return json(200, { ok: true });
      if (path === '/v1/site') return json(200, {});
      if (path === '/v1/logout') return h.origin === undefined ? json(403, { error: 'origin-refused' }) : json(200, {}, ['__Host-x2f_session=; Path=/; Max-Age=0']);
      if (path === '/v1/login/totp') return json(200, { status: 'ok' }, ['__Host-x2f_session=s1; Path=/']);
      if (path.startsWith('/v1/trades')) return json(200, { trades: [] });
      if (path === '/v1/account/me') return json(200, {});
      if (path === '/v1/account/offers') return json(200, []);
      if (path === '/v1/wallets') return json(200, [{ id: 'w1', address: addr('5', 95) }, { id: 'w2', address: mainnet }]);
      return json(200, {});
    };
    const logins: SmokeLogin[] = ['seed_a', 'seed_b'].map((t) => ({ kind: 'trader', tradeTag: t, loginName: `${t}-login`, pgpPrivateKeys: [], totpSecret: SECRET }));
    const results = await runSmoke({
      target: { baseUrl: 'https://api.staging.x2f.example', origin: 'https://staging.x2f.example', staff: null },
      logins, traderLogin: 'totp', fetch: asFetch(fake), sleep: async () => undefined,
    });
    expect(exitCodeFor(results)).toBe(1);
    expect(results.find((r) => r.check === 'wallets are not on mainnet')).toEqual({
      who: 'seed_a', check: 'wallets are not on mainnet', outcome: 'FAIL', detail: '1 mainnet addresses: not a staging API, run stopped',
    });
    // The session was logged out, and nothing ran after it: no other read, no other trader, no staff row.
    expect(results.at(-1)).toMatchObject({ who: 'seed_a', check: 'POST /v1/logout', outcome: 'PASS' });
    expect(results.some((r) => r.who === 'seed_b' || r.check === 'has a seeded wallet' || r.check === 'staff API')).toBe(false);
    expect(seen.slice(seen.indexOf('GET /v1/wallets'))).toEqual(['GET /v1/wallets', 'POST /v1/logout']);
    expect(formatTable(results)).not.toContain(mainnet.slice(0, 24));
  });

  it('passes the row for stagenet wallets', async () => {
    const fake: FakeFetch = async (url) => {
      const path = url.replace('https://api.staging.x2f.example', '');
      if (path === '/healthz') return json(200, { ok: true });
      if (path === '/v1/login/totp') return json(200, { status: 'ok' }, ['__Host-x2f_session=s1; Path=/']);
      if (path === '/v1/wallets') return json(200, [{ address: addr('5', 95) }]);
      if (path === '/v1/logout') return json(200, {}, ['__Host-x2f_session=; Path=/']);
      return json(200, []);
    };
    const results = await runSmoke({
      target: { baseUrl: 'https://api.staging.x2f.example', origin: 'https://staging.x2f.example', staff: null },
      logins: [{ kind: 'trader', tradeTag: 'seed_a', loginName: 'x', pgpPrivateKeys: [], totpSecret: SECRET }], traderLogin: 'totp', fetch: asFetch(fake), sleep: async () => undefined,
    });
    expect(results.find((r) => r.check === 'wallets are not on mainnet')).toMatchObject({ outcome: 'PASS', detail: '1 wallets' });
    expect(results.find((r) => r.check === 'has a seeded wallet')).toMatchObject({ outcome: 'PASS' });
  });
});
