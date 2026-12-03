// npm run seed:android-staging (apps/api/scripts): the seed on a migrated test database, through the
// API's own routes, run twice; the seeded logins then log in through the normal routes.
import { MIN_TRADE_DEFAULT_ATOMIC } from '@x2f/trade';
import type { FastifyInstance } from 'fastify';
import * as openpgp from 'openpgp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  FIXED_USD_CENTS_PER_XMR, SEED_STAFF, SEED_TRADERS, emptySeedFile, fixedMarketPrices, minWholeUnits, seedAndroidStaging, seedRefusal,
  throwawayAddresses, type SeedFile, type SeedReport,
} from '../scripts/androidSeed.js';
import type { Deps } from '../src/app.js';
import { NO_MODERATION } from '../src/disputes/moderationClient.js';
import { pendingNudgeWiring } from '../src/nudge/wiring.js';
import { buildStaffApi } from '../src/staff/app.js';
import { moneroAddressValidator } from '../src/wallets/address.js';
import { testApp } from './helpers/app.js';
import { codeAt, Browser } from './helpers/totp.js';
import { STAFF_ORIGIN, StaffBrowser } from './helpers/staffApp.js';

let now = new Date('2026-10-17T12:00:00Z');
const clock = () => now;
let app: FastifyInstance;
let deps: Deps;
const saved: SeedFile = emptySeedFile();
let first: SeedReport;
let second: SeedReport;

const seed = () => seedAndroidStaging({ app, deps, saved, newAddress: throwawayAddresses('stagenet') });

/** What the seed leaves in the database, counted from the seeded accounts. */
async function counts(): Promise<Record<string, number>> {
  const q = async (sql: string) => Number((await deps.db.query<{ n: string }>(sql)).rows[0]!.n);
  const mine = "select id from accounts where display_key like 'seed\\_%'";
  return {
    traders: await q(`select count(*) as n from accounts where display_key like 'seed\\_%' and kind = 'trader'`),
    vendors: await q(`select count(*) as n from accounts where display_key like 'seed\\_%' and account_type = 'vendor'`),
    staff: await q(`select count(*) as n from staff_members where account_id in (${mine})`),
    liveOffers: await q(`select count(*) as n from offers where status = 'live' and account_id in (${mine})`),
    offerCurrencies: await q(`select count(distinct c.currency) as n from offers o join offer_currencies c on c.offer_id = o.id where o.account_id in (${mine})`),
    offerMethods: await q(`select count(distinct m.method_id) as n from offers o join offer_methods m on m.offer_id = o.id where o.account_id in (${mine})`),
    openTrades: await q(`select count(*) as n from trades where closed_at is null and buyer_account_id in (${mine})`),
    disputes: await q(`select count(*) as n from disputes d join trades t on t.code = d.code where t.buyer_account_id in (${mine})`),
    pgpKeys: await q(`select count(*) as n from pgp_keys where account_id in (${mine})`),
    totp: await q(`select count(*) as n from totp where account_id in (${mine})`),
    wallets: await q(`select count(*) as n from wallets where account_id in (${mine})`),
    accounts: await q('select count(*) as n from accounts'),
  };
}

beforeAll(async () => {
  const t = await testApp({
    clock,
    prices: fixedMarketPrices(clock),
    addresses: await moneroAddressValidator('stagenet'),
    nudges: pendingNudgeWiring,
  });
  app = t.app;
  deps = t.deps;
  await deps.prices.poll();
  first = await seed();
  now = new Date(now.getTime() + 5 * 60_000);
  second = await seed();
}, 300_000);

afterAll(async () => {
  await app?.close();
});

describe('seed:android-staging', () => {
  it('seeds traders, offers, a trade in progress, a dispute and a moderator through the routes', async () => {
    expect(first.warnings).toEqual([]);
    expect(first.created.map((l) => l.loginName).sort()).toEqual([...SEED_TRADERS.map((t) => t.loginName), SEED_STAFF.loginName].sort());
    expect(first.offersPosted).toBe(8);
    expect(first.trades.map((t) => [t.name, t.state])).toEqual([['in-progress trade', 'secured'], ['dispute', 'disputed']]);
    const c = await counts();
    expect(c).toMatchObject({
      traders: 6, vendors: 4, staff: 1, liveOffers: 8, offerCurrencies: 3, offerMethods: 6, openTrades: 2, disputes: 1,
      // One sign-up key per trader, two for the moderator.
      pgpKeys: 8, totp: 6, wallets: 6,
    });
    const { rows } = await deps.db.query<{ state: string; dispute_by: string | null }>(
      "select state, dispute_by from trades where buyer_account_id in (select id from accounts where display_key like 'seed\\_%') order by dispute_by nulls first",
    );
    expect(rows).toEqual([{ state: 'secured', dispute_by: null }, { state: 'disputed', dispute_by: 'seller' }]);
  });

  it('a second run adds nothing', async () => {
    const before = await counts();
    expect(second).toMatchObject({ created: [], offersPosted: 0, trades: [], warnings: [] });
    expect(second.skipped.length).toBeGreaterThan(SEED_TRADERS.length);
    // A third run without the logins file is just as quiet: nothing is missing.
    const third = await seedAndroidStaging({ app, deps, saved: emptySeedFile(), newAddress: throwawayAddresses('stagenet') });
    expect(third).toMatchObject({ created: [], offersPosted: 0, trades: [], warnings: [] });
    expect(await counts()).toEqual(before);
  });

  it('fills in a missing offer with the logins file of the earlier run (a PGP login with the saved key)', async () => {
    const before = await counts();
    await deps.db.query(
      `update offers set status = 'removed' where id = (select o.id from offers o join offer_methods m on m.offer_id = o.id
        where m.method_id = 'VENMO' and o.account_id = (select id from accounts where display_key = 'seed_mira'))`,
    );
    // Without the keys it cannot log in, and says so.
    const blind = await seedAndroidStaging({ app, deps, saved: emptySeedFile(), newAddress: throwawayAddresses('stagenet') });
    expect(blind.offersPosted).toBe(0);
    expect(blind.warnings).toEqual([expect.stringMatching(/^offer seed_mira sell VENMO USD: .*logins file/)]);
    now = new Date(now.getTime() + 60_000);
    const again = await seed();
    expect(again).toMatchObject({ created: [], offersPosted: 1, trades: [], warnings: [] });
    expect(await counts()).toEqual(before);
  });

  it('every band starts at or above the minimum trade size', async () => {
    const { rows } = await deps.db.query<{ currency: string; min_amount: string; margin_bps: number }>(
      `select t.currency, t.min_amount::text as min_amount, t.margin_bps from offer_tiers t join offers o on o.id = t.offer_id
        where o.status = 'live' and o.account_id in (select id from accounts where display_key like 'seed\\_%')`,
    );
    expect(rows.length).toBe(8);
    await deps.prices.poll();
    for (const r of rows) {
      const market = deps.prices.current(r.currency)!;
      const rate = (market.centsPerXmr * BigInt(10_000 + r.margin_bps)) / 10_000n;
      // The band's start in XMR at its own rate.
      const atomic = (BigInt(r.min_amount) * 100n * 1_000_000_000_000n) / rate;
      expect(atomic).toBeGreaterThanOrEqual(MIN_TRADE_DEFAULT_ATOMIC);
    }
  });

  it('raises a band start to a larger minimum', () => {
    // 0.5 XMR at $330 is $165; +2% margin and the 5% spare: $176.55, so 177.
    expect(minWholeUnits(500_000_000_000n, { currency: 'USD', centsPerXmr: FIXED_USD_CENTS_PER_XMR }, 200)).toBe(177);
    expect(minWholeUnits(MIN_TRADE_DEFAULT_ATOMIC, { currency: 'USD', centsPerXmr: FIXED_USD_CENTS_PER_XMR }, 0)).toBe(2);
  });

  it('a seeded trader logs in with the login name and the authenticator code', async () => {
    const l = saved.logins['seed-satoshi-login']!;
    now = new Date(now.getTime() + 60_000);
    const b = new Browser(app);
    const res = await b.post('/v1/login/totp', { loginName: l.loginName, code: codeAt(l.totpSecret!, now), deviceLabel: 'Android' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'ok' });
    expect((await b.get('/v1/wallets')).statusCode).toBe(200);
    await b.post('/v1/logout');
  });

  it('the seeded moderator logs in to the staff API with two PGP keys', async () => {
    const l = saved.logins[SEED_STAFF.loginName]!;
    expect(l.pgpPrivateKeys).toHaveLength(2);
    const staff = await buildStaffApi({ ...deps, staffOrigin: STAFF_ORIGIN, moderation: NO_MODERATION, traderEvents: app.events });
    try {
      const b = new StaffBrowser(staff);
      const step = async (key: string, pendingId?: string) => {
        const pub = (await openpgp.readPrivateKey({ armoredKey: key })).toPublic().armor();
        const s = await b.post('/staff/v1/login/pgp/start', { key: pub, ...(pendingId ? { pendingId } : {}) });
        expect(s.statusCode).toBe(200);
        const message = await openpgp.readMessage({ armoredMessage: s.json().encryptedMessage });
        const text = (await openpgp.decrypt({ message, decryptionKeys: await openpgp.readPrivateKey({ armoredKey: key }) })).data as string;
        const code = /X2F (?:login )?code: (\S+)/.exec(text)![1];
        return b.post('/staff/v1/login/pgp/finish', { challengeId: s.json().challengeId, code, deviceLabel: 'Staging', ...(pendingId ? { pendingId } : {}) });
      };
      const one = await step(l.pgpPrivateKeys[0]!);
      expect(one.statusCode).toBe(200);
      const { pendingId } = one.json() as { pendingId: string };
      expect(pendingId).toBeTruthy();
      expect((await step(l.pgpPrivateKeys[1]!, pendingId)).statusCode).toBe(200);
      const me = await b.get('/staff/v1/me');
      expect(me.statusCode).toBe(200);
      expect(me.json()).toMatchObject({ tradeTag: SEED_STAFF.tradeTag, role: 'mod' });
    } finally {
      await staff.close();
    }
  });
});

describe('the environment guard', () => {
  const env = (o: Record<string, string>) => ({ DATABASE_URL: 'postgres://x2f:pw@localhost:5432/x2f', ...o });
  const url = (DATABASE_URL: string) => seedRefusal({ DATABASE_URL }, 'stagenet', false);
  it('runs on a local or staging database', () => {
    for (const ok of [
      'postgres://x2f:pw@localhost:5432/x2f',
      'postgres://x2f:pw@127.0.0.1:54329/x2f',
      'postgresql://x2f:pw@[::1]:5432/x2f',
      'postgres://x2f:pw@host.docker.internal/x2f',
      'postgres://x2f:pw@db.staging.example.org/x2f',
      'postgres://x2f:pw@pg.dev.example.org:5433/x2f',
      'postgres://x2f:pw@db:5432/x2f_staging',
      'postgres://x2f:pw@postgres/x2f-test',
      'postgres://x2f:pw@%2Fvar%2Frun%2Fpostgresql/x2f_dev',
      'postgres://x2f:pw@localhost/x2f?sslmode=disable',
    ]) expect(url(ok), ok).toBeNull();
  });
  it('reads the URL as pg does: host, hostaddr, port, dbname and options parameters are refused', () => {
    expect(url('postgres://u:p@localhost:5432/x2f_test?host=prod.example.com&port=6543')).toMatch(/host parameter/);
    expect(url('postgres://u:p@localhost/x2f_test?hostaddr=10.0.0.9')).toMatch(/hostaddr parameter/);
    expect(url('postgres://u:p@localhost/x2f_test?PORT=6543')).toMatch(/PORT parameter/);
    expect(url('postgres://u:p@localhost/x2f_test?dbname=x2f')).toMatch(/dbname parameter/);
    expect(url('postgres://u:p@localhost/x2f_test?options=-c%20search_path%3Dprod')).toMatch(/options parameter/);
  });
  it('refuses any host with a label containing prod or live', () => {
    expect(url('postgres://u:p@prod-test.example.com/x2f_test')).toMatch(/looks like production/);
    expect(url('postgres://u:p@prod.local/x2f_test')).toMatch(/looks like production/);
    expect(url('postgres://u:p@prod.rds.amazonaws.com/x2f_test')).toMatch(/looks like production/);
    expect(url('postgres://u:p@db.staging.live.example.org/x2f')).toMatch(/looks like production/);
    expect(url('postgres://u:p@staging.produce.example.org/x2f')).toMatch(/looks like production/);
  });
  it('matches whole labels, never the TLD, and never lets a database name vouch for a remote host', () => {
    expect(url('postgres://u:p@db.x2f.dev/x2f')).toMatch(/does not look local/);
    expect(url('postgres://u:p@devious.example.com/x2f')).toMatch(/does not look local/);
    expect(url('postgres://u:p@10.0.0.9/stage')).toMatch(/does not look local/);
    expect(url('postgres://u:p@db.x2f.example.org/x2f_staging')).toMatch(/does not look local/);
  });
  it('lets a service name or a Unix socket through only with a staging database name', () => {
    expect(url('postgres://u:p@db/x2f')).toMatch(/service name/);
    expect(url('postgres://u:p@postgres:5432/x2f')).toMatch(/service name/);
    expect(url('postgres://u:p@db/x2fstaging')).toMatch(/service name/);
    expect(url('postgres://u:p@%2Fvar%2Frun%2Fpostgresql/x2f')).toMatch(/Unix socket/);
    expect(url('/var/run/postgresql x2f')).toMatch(/not a postgres/);
  });
  it('refuses a missing, malformed or multi-host URL, unless --i-know', () => {
    expect(url('')).toMatch(/missing/);
    expect(url('not a url')).toMatch(/missing/);
    expect(url('postgres://u:p@/x2f_test')).toMatch(/malformed|no host/);
    const remote = { DATABASE_URL: 'postgres://u:p@db.x2f.example.org/x2f' };
    expect(seedRefusal(remote, 'stagenet', false)).toMatch(/does not look local/);
    expect(seedRefusal(remote, 'stagenet', true)).toBeNull();
    expect(seedRefusal({ DATABASE_URL: 'postgres://u:p@localhost/x2f_test?host=prod.example.com' }, 'stagenet', true)).toBeNull();
  });
  it('always refuses NODE_ENV=production, --i-know or not', () => {
    for (const NODE_ENV of ['production', ' Production ']) {
      expect(seedRefusal(env({ NODE_ENV }), 'stagenet', false)).toMatch(/NODE_ENV is production/);
      expect(seedRefusal(env({ NODE_ENV }), 'stagenet', true)).toMatch(/NODE_ENV is production/);
    }
  });
  it('always refuses a mainnet API, --i-know or not', () => {
    for (const network of ['mainnet', 'MAINNET ']) {
      expect(seedRefusal(env({}), network, false)).toMatch(/mainnet/);
      expect(seedRefusal(env({}), network, true)).toMatch(/mainnet/);
    }
    expect(seedRefusal(env({ DATABASE_URL: 'postgres://u:p@db.x2f.example.org/x2f' }), 'mainnet', true)).toMatch(/mainnet/);
  });
});
