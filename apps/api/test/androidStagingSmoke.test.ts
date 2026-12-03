// npm run smoke:android-staging (scripts/androidStagingSmoke.ts) end to end: the seed on a migrated
// test database, the trader and staff APIs listening on loopback, then the smoke walk over real HTTP
// as the Android client would make it (own cookie jar, Origin header, raw event stream).
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { emptySeedFile, fixedMarketPrices, seedAndroidStaging, throwawayAddresses } from '../scripts/androidSeed.js';
import {
  exitCodeFor, formatTable, parseLoginsFile, runSmoke, type CheckResult, type SmokeTarget,
} from '../../../scripts/androidStagingSmoke.js';
import { pendingNudgeWiring } from '../src/nudge/wiring.js';
import { moneroAddressValidator } from '../src/wallets/address.js';
import { STAFF_ORIGIN, TRADER_ORIGIN, staffApps } from './helpers/staffApp.js';

// Real time: the walk's cookie jar and authenticator codes run on this machine's clock.
const clock = () => new Date();
let trader: FastifyInstance;
let staff: FastifyInstance;
let close: () => Promise<void>;
let target: SmokeTarget;
let logins: ReturnType<typeof parseLoginsFile>;

const listen = async (app: FastifyInstance): Promise<string> => {
  const at = await app.listen({ host: '127.0.0.1', port: 0 });
  return at.replace(/\/$/, '');
};

beforeAll(async () => {
  const t = await staffApps({
    clock,
    prices: fixedMarketPrices(clock),
    addresses: await moneroAddressValidator('stagenet'),
    nudges: pendingNudgeWiring,
  });
  trader = t.trader;
  staff = t.app;
  close = t.close;
  await t.deps.prices.poll();
  const saved = emptySeedFile();
  const report = await seedAndroidStaging({ app: trader, deps: t.deps, saved, newAddress: throwawayAddresses('stagenet') });
  expect(report.warnings).toEqual([]);
  // The file as the seed writes it, read back as the script reads it.
  logins = parseLoginsFile(JSON.stringify(saved));
  target = { baseUrl: await listen(trader), origin: TRADER_ORIGIN, staff: { baseUrl: await listen(staff), origin: STAFF_ORIGIN } };
}, 300_000);

afterAll(async () => {
  await close?.();
});

const failed = (rs: CheckResult[]) => rs.filter((r) => r.outcome !== 'PASS');

/** Every cookie value the APIs set during the walks, seen through the fetch the walk is given. */
const cookieValues = new Set<string>();
const recordingFetch: typeof fetch = async (input, init) => {
  const res = await fetch(input, init);
  for (const sc of res.headers.getSetCookie()) {
    const value = sc.split(';')[0]!.split('=').slice(1).join('=').trim();
    if (value !== '') cookieValues.add(value);
  }
  return res;
};

/** Nothing secret in what the script prints: the table and each progress row. */
function expectNoLeak(results: CheckResult[]): void {
  const output = `${formatTable(results)}\n${JSON.stringify(results)}`;
  expect(output).not.toMatch(/__Host-|BEGIN PGP/);
  for (const l of logins) {
    expect(output, `loginName of ${l.tradeTag}`).not.toContain(l.loginName);
    if (l.totpSecret !== undefined) expect(output, `TOTP secret of ${l.tradeTag}`).not.toContain(l.totpSecret);
  }
  for (const v of cookieValues) expect(output, 'a cookie value').not.toContain(v);
}

describe('smoke:android-staging against the seeded API', () => {
  it('passes every check with PGP logins, the staff API included', async () => {
    const results = await runSmoke({ target, logins, now: clock, fetch: recordingFetch });
    expect(failed(results), formatTable(results)).toEqual([]);
    expect(cookieValues.size).toBeGreaterThan(0);
    expectNoLeak(results);
    expect(exitCodeFor(results)).toBe(0);
    const checks = new Set(results.map((r) => r.check));
    for (const c of [
      'POST without Origin is refused', 'login (pgp)', 'GET /v1/trades', 'GET /v1/trades/:code/dispute', 'GET /v1/account/offers',
      'GET /v1/wallets', 'wallets are not on mainnet', 'GET /v1/account/liens', 'GET /v1/account/alerts', 'SSE GET /v1/events', 'login (pgp + pgp)', 'GET /staff/v1/disputes',
    ]) expect(checks, c).toContain(c);
    // Every trader logged in and out again; a second run is not held for approval.
    expect(results.filter((r) => r.check === 'POST /v1/logout' && r.outcome === 'PASS')).toHaveLength(6);
  }, 120_000);

  it('passes again with authenticator-code logins (the sessions of the first run were logged out)', async () => {
    // The seed spent each account's code of its own step; the next step's code (inside the API's
    // one-step window) logs in without waiting for the clock.
    const ahead = () => new Date(Date.now() + 30_000);
    const results = await runSmoke({ target: { ...target, staff: null }, logins, traderLogin: 'totp', now: ahead, sleep: async () => undefined, fetch: recordingFetch });
    expect(results.filter((r) => r.outcome === 'FAIL'), formatTable(results)).toEqual([]);
    expectNoLeak(results);
    expect(results.find((r) => r.check === 'staff API')?.outcome).toBe('SKIP');
  }, 120_000);

  it('fails, and says why, when the Origin is not one the API accepts', async () => {
    const results = await runSmoke({ target: { ...target, origin: 'https://other.x2f.test', staff: null }, logins: logins.slice(0, 1), fetch: recordingFetch });
    expect(exitCodeFor(results)).toBe(1);
    expect(results.find((r) => r.check === 'POST with X2F_STAGING_ORIGIN is accepted')).toMatchObject({ outcome: 'FAIL', detail: expect.stringMatching(/origin-refused/) });
    // Nothing secret reaches the table.
    expectNoLeak(results);
  }, 60_000);
});
