// Plan 7 Task 14 (owner: "collect now, publish later"; P7-A10): the daily aggregate statistics.
// The collector counts each finished UTC day once (twice running, or two at once, writes it once),
// per currency and payment method, from trades, disputes, offers and accounts; a trade purged after
// its day was collected is still counted; no row names an account, a trade or an offer; and only the
// owner reads them (`GET /staff/v1/stats`, stats.read). `publishable` drops a cell built from fewer
// than STATS_PUBLISH_MIN_COUNT records. Real Postgres.
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Deps } from '../src/app.js';
import { purgeTrades } from '../src/retention/tradePurge.js';
import { RETENTION_JOBS } from '../src/retentionJobs.js';
import {
  OFFERS_SNAPSHOT_GRACE_MS,
  STATS_LOCK,
  STATS_PUBLISH_MIN_COUNT,
  collectDailyStats,
  collectDailyStatsJob,
  publishable,
  readDailyStats,
  type StatsRow,
} from '../src/stats/collect.js';
import { seedAccount } from './helpers/accounts.js';
import { testConfig } from './helpers/app.js';
import { testDb } from './helpers/db.js';
import { sideClient, waitBlockedBy } from './helpers/locks.js';
import { insertOffer } from './helpers/offers.js';
import { StaffBrowser, errorOf, insertSession, seedStaff, staffApps, uniqueName } from './helpers/staffApp.js';
import { AMOUNT, seedTrade } from './helpers/trades.js';

const DAY = 86_400_000;
/** The day the fixtures happen on. */
const D = new Date('2026-11-10T00:00:00Z');
const at = (t: Date, days: number, ms = 0): Date => new Date(t.getTime() + days * DAY + ms);
/** Five minutes after the midnight that ends day D: the first tick that collects it. */
const AFTER_D = at(D, 1, 5 * 60_000);

let now = D;
let n = 0;

type Ctx = Pick<Deps, 'db' | 'clock' | 'config'>;

async function fresh(): Promise<Ctx> {
  return { db: await testDb({ max: 6 }), clock: () => now, config: testConfig() };
}

async function trader(c: Ctx, createdAt: Date): Promise<string> {
  now = createdAt;
  return seedAccount(c, { loginName: `stat${++n}x` });
}

/** A trade taken at `takenAt` in `currency` by `method`, optionally closed at `closedAt` as `state`. */
async function trade(
  c: Ctx,
  o: { takenAt: Date; currency?: string; method?: string; state?: 'released' | 'refunded' | 'cancelled' | 'lapsed'; closedAt?: Date; amount?: bigint },
): Promise<string> {
  const seller = await trader(c, at(o.takenAt, -30));
  const buyer = await trader(c, at(o.takenAt, -30));
  now = o.takenAt;
  const { code } = await seedTrade(c, {
    sellerId: seller, buyerId: buyer, poster: 'seller', methodId: o.method ?? 'zelle', lockedCurrency: o.currency ?? 'USD', amountAtomic: o.amount ?? AMOUNT,
  });
  if (o.state !== undefined) await c.db.query('update trades set state = $2, closed_at = $3 where code = $1', [code, o.state, o.closedAt]);
  return code;
}

/** A dispute row as tradePurge.test.ts's fixture writes it. */
async function dispute(c: Ctx, code: string, o: { openedAt: Date; closedAt?: Date }): Promise<void> {
  const status = o.closedAt === undefined ? 'open' : 'closed';
  await c.db.query(
    `insert into disputes (code, seq, opened_by, reason, opened_at, status, reply_due_at, ruling_due_at, usd_cents, limit_usd_cents,
       published_at, appeal_ends_at, closed_at)
     values ($1, 1, 'buyer', 'paid', $2, $3, $2, $2, 0, 100000, $4, $4, $5)`,
    [code, o.openedAt, status, o.closedAt === undefined ? null : o.openedAt, o.closedAt ?? null],
  );
  await c.db.query(`update trades set dispute_by = 'buyer', dispute_at = $2 where code = $1`, [code, o.openedAt]);
}

async function offer(c: Ctx, o: { currency: string; method: string; status: 'live' | 'paused' | 'removed' }): Promise<string> {
  const poster = await trader(c, at(D, -60));
  return insertOffer(c.db, { accountId: poster, side: 'sell', methodId: o.method, currency: o.currency, min: 1000, max: 100000, status: o.status, at: at(D, -1) });
}

const all = async (c: Ctx): Promise<StatsRow[]> => readDailyStats(c.db, '2000-01-01', '2100-01-01');
const dayRows = (rows: StatsRow[], day: string) => rows.filter((r) => r.day === day).map(({ day: _d, ...r }) => r);
const key = (r: { metric: string; currency: string | null; method: string | null }) => `${r.metric} ${r.currency ?? '-'} ${r.method ?? '-'}`;
const asMap = (rows: Array<Omit<StatsRow, 'day'>>) => Object.fromEntries(rows.map((r) => [key(r), r.value]));

describe('the job', () => {
  it('runs first on the one retention scheduler, before every purge', () => {
    expect(RETENTION_JOBS[0]).toBe(collectDailyStatsJob);
    expect(collectDailyStatsJob.name).toBe('collectDailyStats');
  });
});

describe('collectDailyStats', () => {
  let c: Ctx;
  const ids: string[] = [];
  beforeAll(async () => {
    c = await fresh();
    // New accounts on D: the 2 trader accounts below (a staff account is not one); every trade's
    // two traders are made 30 days before it, so they are not new on D.
    ids.push(await trader(c, at(D, 0, 3600_000)), await trader(c, at(D, 0, 23 * 3600_000)));
    ids.push(await trader(c, at(D, -1, 3600_000)), await trader(c, at(D, 1, 1)));
    now = at(D, 0, 7200_000);
    ids.push((await seedStaff(c as Deps, { role: 'mod' })).id);

    // USD/zelle: three taken on D; two released on D (one of them taken the day before); one cancelled.
    ids.push(await trade(c, { takenAt: at(D, 0, 3600_000), state: 'released', closedAt: at(D, 0, 5 * 3600_000), amount: 2n * AMOUNT }));
    ids.push(await trade(c, { takenAt: at(D, -1, 3600_000), state: 'released', closedAt: at(D, 0, 3600_000) }));
    ids.push(await trade(c, { takenAt: at(D, 0, 3600_000), state: 'cancelled', closedAt: at(D, 0, 2 * 3600_000) }));
    ids.push(await trade(c, { takenAt: at(D, 0, 4 * 3600_000) }));
    // A trade released just before D and one just after: not D's.
    ids.push(await trade(c, { takenAt: at(D, -2), state: 'released', closedAt: at(D, 0, -1) }));
    ids.push(await trade(c, { takenAt: at(D, -2), state: 'released', closedAt: at(D, 1) }));
    // EUR/sepa: one refunded and one lapsed on D, both taken earlier; a dispute opened on D on an
    // open trade, and two opened before D and closed on D (so D has 1 opened and 2 closed: closing
    // is counted by closed_at, not opened_at).
    ids.push(await trade(c, { takenAt: at(D, -3), currency: 'EUR', method: 'sepa', state: 'refunded', closedAt: at(D, 0, 600_000) }));
    ids.push(await trade(c, { takenAt: at(D, -3), currency: 'EUR', method: 'sepa', state: 'lapsed', closedAt: at(D, 0, 700_000) }));
    const disputedOpen = await trade(c, { takenAt: at(D, -3), currency: 'EUR', method: 'sepa' });
    await dispute(c, disputedOpen, { openedAt: at(D, 0, 3600_000) });
    const disputedClosed = await trade(c, { takenAt: at(D, -4), currency: 'EUR', method: 'sepa', state: 'released', closedAt: at(D, -2) });
    await dispute(c, disputedClosed, { openedAt: at(D, -3), closedAt: at(D, 0, 3600_000) });
    const disputedClosed2 = await trade(c, { takenAt: at(D, -6), currency: 'EUR', method: 'sepa', state: 'released', closedAt: at(D, -4) });
    await dispute(c, disputedClosed2, { openedAt: at(D, -5), closedAt: at(D, 0, 10 * 3600_000) });
    ids.push(disputedOpen, disputedClosed, disputedClosed2);
    // Offers: two live USD/zelle, one paused and one removed (not live), one live EUR/sepa.
    ids.push(await offer(c, { currency: 'USD', method: 'zelle', status: 'live' }));
    ids.push(await offer(c, { currency: 'USD', method: 'zelle', status: 'live' }));
    ids.push(await offer(c, { currency: 'USD', method: 'zelle', status: 'paused' }));
    ids.push(await offer(c, { currency: 'USD', method: 'zelle', status: 'removed' }));
    ids.push(await offer(c, { currency: 'EUR', method: 'sepa', status: 'live' }));
  });
  afterAll(async () => c.db.end());

  it('counts the finished day per currency and method, and the new trader accounts site-wide', async () => {
    expect(await collectDailyStats(c.db, AFTER_D)).toBe(10);
    const rows = await all(c);
    // The first run collects only the day that just ended.
    expect(new Set(rows.map((r) => r.day))).toEqual(new Set(['2026-11-10']));
    expect(asMap(dayRows(rows, '2026-11-10'))).toEqual({
      'accounts_new - -': '2',
      'trades_started USD zelle': '3',
      'trades_completed USD zelle': '2',
      'xmr_volume_atomic USD zelle': String(3n * AMOUNT),
      'trades_refunded_or_cancelled USD zelle': '1',
      'trades_refunded_or_cancelled EUR sepa': '2',
      'disputes_opened EUR sepa': '1',
      'disputes_closed EUR sepa': '2',
      'offers_live USD zelle': '2',
      'offers_live EUR sepa': '1',
    });
  });

  it('collects a day once: a second run, the same day or later, writes nothing for it', async () => {
    const before = await all(c);
    expect(await collectDailyStats(c.db, AFTER_D)).toBe(0);
    expect(await collectDailyStats(c.db, at(D, 1, 20 * 3600_000))).toBe(0);
    // A trade added to D after D was collected does not change D.
    await trade(c, { takenAt: at(D, 0, 3600_000), state: 'released', closedAt: at(D, 0, 7200_000) });
    expect(await collectDailyStats(c.db, at(D, 1, 23 * 3600_000))).toBe(0);
    expect(await all(c)).toEqual(before);
  });

  it('holds one site-wide row per day: a second accounts_new row for a day is refused (nulls not distinct)', async () => {
    await expect(
      c.db.query(`insert into daily_stats (day, metric, currency, method, value) values ('2026-11-10', 'accounts_new', null, null, 7)`),
    ).rejects.toMatchObject({ code: '23505', constraint: 'daily_stats_key' });
    expect(asMap(dayRows(await all(c), '2026-11-10'))['accounts_new - -']).toBe('2');
  });

  it('catches up every missed day; only the day that ended at the latest midnight reads the live offers', async () => {
    // D+1 and D+2 not collected yet: one run on D+3 just after midnight writes both.
    expect(await collectDailyStats(c.db, at(D, 3, 60_000))).toBeGreaterThan(0);
    const rows = await all(c);
    expect(new Set(rows.map((r) => r.day))).toEqual(new Set(['2026-11-10', '2026-11-11', '2026-11-12']));
    // The trader account made at D+1 00:00:00.001 is D+1's; the trade closed at D+1 00:00 too.
    expect(asMap(dayRows(rows, '2026-11-11'))).toEqual({ 'accounts_new - -': '1', 'trades_completed USD zelle': '1', 'xmr_volume_atomic USD zelle': String(AMOUNT) });
    expect(asMap(dayRows(rows, '2026-11-12'))).toEqual({ 'accounts_new - -': '0', 'offers_live USD zelle': '2', 'offers_live EUR sepa': '1' });
  });

  it('reads no live offers more than OFFERS_SNAPSHOT_GRACE_MS after midnight', async () => {
    expect(await collectDailyStats(c.db, at(D, 4, OFFERS_SNAPSHOT_GRACE_MS + 1))).toBe(1);
    expect(asMap(dayRows(await all(c), '2026-11-13'))).toEqual({ 'accounts_new - -': '0' });
  });

  it('a trade purged after its day was collected is still counted', async () => {
    const before = await all(c);
    const released = await c.db.query<{ n: number }>(`select count(*)::int as n from trades where state = 'released'`);
    const purged = await purgeTrades(c.db, at(D, 200));
    expect(purged).toBeGreaterThan(0);
    expect((await c.db.query<{ n: number }>(`select count(*)::int as n from trades where state = 'released'`)).rows[0]!.n).toBeLessThan(released.rows[0]!.n);
    expect(await all(c)).toEqual(before);
    // Neither the purge role nor anyone else rewrites or removes a collected figure.
    const client = await c.db.connect();
    try {
      await client.query('begin');
      await client.query('set local role x2f_purge');
      await expect(client.query('delete from daily_stats')).rejects.toMatchObject({ code: '42501' });
      await client.query('rollback');
      await expect(client.query(`update daily_stats set value = 0 where day = '2026-11-10'`)).rejects.toMatchObject({ code: '42501' });
      await expect(client.query(`delete from daily_stats where day = '2026-11-10'`)).rejects.toMatchObject({ code: '42501' });
      await expect(client.query('truncate daily_stats')).rejects.toMatchObject({ code: '42501' });
    } finally {
      client.release();
    }
    expect(await all(c)).toEqual(before);
  });

  it('no row names an account, a trade or an offer: aggregates only', async () => {
    const { rows: cols } = await c.db.query<{ column_name: string }>(
      `select column_name from information_schema.columns where table_name = 'daily_stats' order by ordinal_position`,
    );
    expect(cols.map((r) => r.column_name)).toEqual(['day', 'metric', 'currency', 'method', 'value']);
    const { rows } = await c.db.query<{ dump: string }>(`select string_agg(t::text, ' ') as dump from daily_stats t`);
    const dump = rows[0]!.dump.toLowerCase();
    expect(ids.length).toBeGreaterThan(10);
    for (const id of ids) expect(dump).not.toContain(id.toLowerCase());
  });
});

describe('collectDailyStats, first run and races', () => {
  let c: Ctx;
  beforeAll(async () => {
    c = await fresh();
  });
  afterAll(async () => c.db.end());

  it('two collectors at once write the day once', async () => {
    await trade(c, { takenAt: at(D, 0, 3600_000), state: 'released', closedAt: at(D, 0, 7200_000) });
    await trade(c, { takenAt: at(D, -5), state: 'released', closedAt: at(D, -5, 3600_000) });
    const written = await Promise.all([collectDailyStats(c.db, AFTER_D), collectDailyStats(c.db, AFTER_D), collectDailyStats(c.db, AFTER_D)]);
    expect(written.sort()).toEqual([0, 0, 4]);
    // The first run does not rebuild days before it (D-5's trade is not counted anywhere).
    expect(asMap(dayRows(await all(c), '2026-11-10'))).toEqual({
      'accounts_new - -': '0', 'trades_started USD zelle': '1', 'trades_completed USD zelle': '1', 'xmr_volume_atomic USD zelle': String(AMOUNT),
    });
    expect(new Set((await all(c)).map((r) => r.day))).toEqual(new Set(['2026-11-10']));
  });

  it('steps aside while another collector holds the lock: returns 0 and writes nothing, then the day is collected once it is free', async () => {
    const holder = await c.db.connect();
    try {
      await holder.query('begin');
      await holder.query('select pg_advisory_xact_lock($1)', [STATS_LOCK]);
      // A day not collected yet (D+1); a collector that ignored the lock would write it now.
      expect(await collectDailyStats(c.db, at(D, 2, 60_000))).toBe(0);
      expect(new Set((await all(c)).map((r) => r.day))).toEqual(new Set(['2026-11-10']));
    } finally {
      await holder.query('rollback');
      holder.release();
    }
    expect(await collectDailyStats(c.db, at(D, 2, 60_000))).toBeGreaterThan(0);
    expect(new Set((await all(c)).map((r) => r.day))).toEqual(new Set(['2026-11-10', '2026-11-11']));
  });

  it('refuses a bad clock', async () => {
    await expect(collectDailyStats(c.db, new Date(Number.NaN))).rejects.toThrow(RangeError);
  });
});

describe('publishable (P7-A10: not wired to any route)', () => {
  const row = (metric: StatsRow['metric'], value: string | number, cell: [string | null, string | null] = ['USD', 'zelle']): StatsRow => ({
    day: '2026-11-10', metric, currency: cell[0], method: cell[1], value: String(value),
  });

  it(`drops every cell built from fewer than ${STATS_PUBLISH_MIN_COUNT} records; the XMR volume follows its completed trades`, () => {
    expect(STATS_PUBLISH_MIN_COUNT).toBe(5);
    const four = [row('trades_completed', 4), row('xmr_volume_atomic', '99000000000000')];
    expect(publishable(four)).toEqual([]);
    const five = [row('trades_completed', 5, ['EUR', 'sepa']), row('xmr_volume_atomic', '1', ['EUR', 'sepa'])];
    expect(publishable(five)).toEqual(five);
    // A volume whose completed count is not in the rows is never published.
    expect(publishable([row('xmr_volume_atomic', '99000000000000')])).toEqual([]);
    expect(publishable([row('trades_started', 4), row('disputes_opened', 1), row('offers_live', 4), row('accounts_new', 4, [null, null])])).toEqual([]);
    expect(publishable([row('trades_started', 5), row('accounts_new', 12, [null, null])])).toHaveLength(2);
  });
});

describe('GET /staff/v1/stats', () => {
  let app: FastifyInstance;
  let deps: Deps;
  let setNow: (d: Date) => void;
  let close: () => Promise<void>;
  let db: pg.Pool;
  let ownerId: string;
  const as = async (role: 'owner' | 'senior' | 'mod' | 'helper') =>
    role === 'owner' ? new StaffBrowser(app).withSession((await insertSession(deps, ownerId, 'staff')).token) : new StaffBrowser(app).withSession((await insertSession(deps, (await seedStaff(deps, { role, loginName: uniqueName(role) })).id, 'staff')).token);

  beforeAll(async () => {
    ({ app, deps, setNow, close } = await staffApps());
    db = deps.db;
    setNow(D);
    ownerId = (await seedStaff(deps, { role: 'owner' })).id;
    await trade({ db, clock: () => now, config: deps.config }, { takenAt: at(D, -1, 3600_000), state: 'released', closedAt: at(D, -1, 7200_000) });
    await collectDailyStats(db, at(D, 0, 60_000));
    setNow(at(D, 0, 3600_000));
  });
  afterAll(async () => close());

  it('the owner reads the rows for the range (default: the 30 days up to yesterday), no-store', async () => {
    const owner = await as('owner');
    const res = await owner.get('/staff/v1/stats');
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.json()).toEqual({
      from: '2026-10-11',
      to: '2026-11-09',
      rows: [
        { day: '2026-11-09', metric: 'accounts_new', currency: null, method: null, value: '0' },
        { day: '2026-11-09', metric: 'trades_completed', currency: 'USD', method: 'zelle', value: '1' },
        { day: '2026-11-09', metric: 'trades_started', currency: 'USD', method: 'zelle', value: '1' },
        { day: '2026-11-09', metric: 'xmr_volume_atomic', currency: 'USD', method: 'zelle', value: String(AMOUNT) },
      ],
    });
    const before = await owner.get('/staff/v1/stats?from=2026-10-01&to=2026-11-08');
    expect(before.json()).toEqual({ from: '2026-10-01', to: '2026-11-08', rows: [] });
  });

  it('refuses a bad range or an unknown parameter', async () => {
    const owner = await as('owner');
    for (const q of ['?from=2026-11-10&to=2026-11-01', '?from=2025-01-01&to=2026-11-09', '?to=2026-02-30', '?from=11/01/2026', '?day=2026-11-09']) {
      const res = await owner.get(`/staff/v1/stats${q}`);
      expect(res.statusCode, q).toBe(400);
      expect(errorOf(res), q).toBe('bad-request');
    }
  });

  it('is the owner\'s alone: a senior moderator, a moderator and a helper get forbidden', async () => {
    for (const role of ['senior', 'mod', 'helper'] as const) {
      const res = await (await as(role)).get('/staff/v1/stats');
      expect(res.statusCode, role).toBe(403);
      expect(errorOf(res), role).toBe('forbidden');
      expect(res.body, role).not.toContain('zelle');
    }
    expect((await new StaffBrowser(app).get('/staff/v1/stats')).statusCode).toBe(401);
  });
});

describe('the trade purge waits for the statistics (Plan 7 Task 2: daily stats hold a trade before it is deleted)', () => {
  const exists = async (c: Ctx, code: string): Promise<boolean> => (await c.db.query('select 1 from trades where code = $1', [code])).rowCount === 1;

  it('after downtime: a trade past the horizon on a day not collected yet is kept; once the collector catches up it goes', async () => {
    const c = await fresh();
    try {
      // Day D is collected; then the API is down for 100 days.
      const counted = await trade(c, { takenAt: at(D, 0, 3600_000), state: 'released', closedAt: at(D, 0, 2 * 3600_000) });
      const later = await trade(c, { takenAt: at(D, 1, 3600_000), state: 'released', closedAt: at(D, 1, 2 * 3600_000) });
      // Closed on D (collected), but its dispute closed on D+1 (not collected).
      const disputed = await trade(c, { takenAt: at(D, 0, 3600_000), state: 'released', closedAt: at(D, 0, 3 * 3600_000) });
      await dispute(c, disputed, { openedAt: at(D, 0, 3600_000), closedAt: at(D, 1, 3600_000) });
      expect(await collectDailyStats(c.db, AFTER_D)).toBeGreaterThan(0);
      expect(new Set((await all(c)).map((r) => r.day))).toEqual(new Set(['2026-11-10']));

      // Back up at D+100, the purge alone (as if the collector had stepped aside): only D's trade goes.
      expect(await purgeTrades(c.db, at(D, 100))).toBe(1);
      expect(await exists(c, counted)).toBe(false);
      expect(await exists(c, later)).toBe(true);
      expect(await exists(c, disputed)).toBe(true);

      // The collector catches up D+1 .. D+99, counting both; then the purge deletes them.
      expect(await collectDailyStats(c.db, at(D, 100, 60_000))).toBeGreaterThan(0);
      expect(asMap(dayRows(await all(c), '2026-11-11'))).toMatchObject({ 'trades_completed USD zelle': '1', 'trades_started USD zelle': '1', 'disputes_closed USD zelle': '1' });
      expect(await purgeTrades(c.db, at(D, 100, 120_000))).toBe(2);
      expect(await exists(c, later)).toBe(false);
      expect(await exists(c, disputed)).toBe(false);
    } finally {
      await c.db.end();
    }
  });

  it('nothing is purged before the first collection; its first run frees every older trade', async () => {
    const c = await fresh();
    try {
      const code = await trade(c, { takenAt: at(D, 0, 3600_000), state: 'released', closedAt: at(D, 0, 2 * 3600_000) });
      expect(await purgeTrades(c.db, at(D, 40))).toBe(0);
      expect(await exists(c, code)).toBe(true);
      // The first run collects only yesterday (D+39); stats start there, so D's trade is free to go.
      await collectDailyStats(c.db, at(D, 40, 60_000));
      expect(await purgeTrades(c.db, at(D, 40, 120_000))).toBe(1);
      expect(await exists(c, code)).toBe(false);
    } finally {
      await c.db.end();
    }
  });

  it('a collection in flight blocks the delete until it commits', async () => {
    const c = await fresh();
    const { c: holder, pid } = await sideClient(c.db);
    try {
      const code = await trade(c, { takenAt: at(D, 0, 3600_000), state: 'released', closedAt: at(D, 0, 2 * 3600_000) });
      await collectDailyStats(c.db, AFTER_D);
      // A collector at work holds STATS_LOCK exclusively, as collectDailyStats does.
      await holder.query('begin');
      await holder.query('select pg_advisory_xact_lock($1)', [STATS_LOCK]);
      let done = false;
      const purge = purgeTrades(c.db, at(D, 40)).finally(() => {
        done = true;
      });
      await waitBlockedBy(c.db, pid, 'the trade purge', () => done);
      expect(await exists(c, code)).toBe(true);
      await holder.query('commit');
      expect(await purge).toBe(1);
      expect(await exists(c, code)).toBe(false);
    } finally {
      await holder.query('rollback').catch(() => undefined);
      await holder.end();
      await c.db.end();
    }
  });
});
