// Plan 3 Task 9: the API timer loop (`startTimers`) applying `timerEvents` through the trade store.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { SELLER_CONFIRM_CANCEL_TIMEOUT_H, TIMERS, type Trade } from '@x2f/trade';
const addMin = (d: Date, min: number): Date => new Date(d.getTime() + min * 60_000);
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Deps } from '../src/app.js';
import { loadTrade } from '../src/trades/store.js';
import { siteMaintenanceSince, startTimers } from '../src/trades/timers.js';
import { applyEvent } from '../src/trades/store.js';
import { seedAccount } from './helpers/accounts.js';
import { testApp } from './helpers/app.js';
import { driveTo, seedTrade } from './helpers/trades.js';

let app: FastifyInstance;
let deps: Deps;
let n = 0;
let now = new Date('2026-10-28T12:00:00Z');
const clock = () => now;

async function trade(): Promise<Trade> {
  const sellerId = await seedAccount(deps, { loginName: `tm${String(++n).padStart(4, '0')}s` });
  const buyerId = await seedAccount(deps, { loginName: `tm${String(n).padStart(4, '0')}b` });
  return (await seedTrade({ db: deps.db, clock }, { sellerId, buyerId, poster: 'seller' })).trade;
}

async function events(code: string): Promise<string[]> {
  const { rows } = await deps.db.query<{ event: { type: string } }>('select event from trade_events where code = $1 order by id', [code]);
  return rows.map((r) => r.event.type);
}

beforeAll(async () => {
  ({ app, deps } = await testApp());
});

afterAll(async () => {
  await app.close();
});

describe('startTimers', () => {
  it('ticks a trade whose deadline passed (setupBy cancels a stuck setup), and leaves one not yet due alone', async () => {
    const stuck = await trade();
    const fresh = await trade();
    await deps.db.query('update trades set setup_by = $2 where code = $1', [fresh.code, addMin(now, 60 * 24)]);
    const timers = startTimers({ db: deps.db, clock, intervalMs: 0 });
    now = new Date(stuck.setupBy!.getTime() + 1);
    const pass = await timers.tick();
    expect(pass.applied).toContainEqual({ code: stuck.code, type: 'tick' });
    expect((await loadTrade(deps.db, stuck.code))!.state).toBe('cancelled');
    expect((await loadTrade(deps.db, fresh.code))!.state).toBe('setup');
    // Nothing more is due: a second pass writes nothing for it.
    const before = await events(stuck.code);
    await timers.tick();
    expect(await events(stuck.code)).toEqual(before);
    await timers.stop();
  });

  it('the signing window returns an unclaimed release to settleFrom, but never a claimed one (Task 9 I/O, lead decision b)', async () => {
    const plain = await trade();
    const claimed = await trade();
    for (const t of [plain, claimed]) await driveTo({ db: deps.db, clock }, t, 'settling');
    await applyEvent({ db: deps.db, clock }, claimed.code, { type: 'release-claimed' }, 'system');
    const settleBy = (await loadTrade(deps.db, plain.code))!.settleBy!;
    const timers = startTimers({ db: deps.db, clock, intervalMs: 0 });
    now = new Date(settleBy.getTime() + 1);
    const pass = await timers.tick();
    expect(pass.applied).toContainEqual({ code: plain.code, type: 'tick' });
    expect(pass.applied.filter((a) => a.code === claimed.code)).toEqual([]);
    expect((await loadTrade(deps.db, plain.code))!.state).toBe('paid');
    now = addMin(now, 7 * 60);
    await timers.tick();
    expect(await loadTrade(deps.db, claimed.code)).toMatchObject({ state: 'settling', settling: 'release' });
    expect(await events(claimed.code)).not.toContain('tick');
    await timers.stop();
  });

  it("closes an unconfirmed buyer's cancel 48 h after Confirm cancel became available, though the trade is closed (Task 39)", async () => {
    const t = await trade();
    await driveTo({ db: deps.db, clock }, t, 'secured');
    await applyEvent({ db: deps.db, clock }, t.code, { type: 'buyer-cancel' }, 'buyer');
    await applyEvent({ db: deps.db, clock }, t.code, { type: 'settled', kind: 'buyer-cancel', txHash: 'fc'.repeat(32) }, 'system');
    const confirmable = now;
    await deps.db.query('update trades set cancel_confirmable_at = $2 where code = $1', [t.code, confirmable]);
    const closed = (await loadTrade(deps.db, t.code))!;
    expect(closed).toMatchObject({ state: 'refunded', cancelConfirmedAt: null });
    expect(closed.closedAt).not.toBeNull();
    const timers = startTimers({ db: deps.db, clock, intervalMs: 0 });
    now = addMin(confirmable, SELLER_CONFIRM_CANCEL_TIMEOUT_H * 60);
    await timers.tick();
    expect((await loadTrade(deps.db, t.code))!.cancelConfirmedAt).toBeNull();
    now = new Date(now.getTime() + 1);
    const pass = await timers.tick();
    expect(pass.applied).toContainEqual({ code: t.code, type: 'tick' });
    expect((await loadTrade(deps.db, t.code))!.cancelConfirmedAt).toEqual(now);
    // Confirmed: no longer read, nothing more is due.
    const before = await events(t.code);
    now = addMin(now, 60);
    await timers.tick();
    expect(await events(t.code)).toEqual(before);
    await timers.stop();
  });

  it('maintenance on for 20 min moves payBy by 20 min, and no tick fires meanwhile', async () => {
    const t0 = new Date('2026-11-02T10:00:00Z');
    now = t0;
    const t = await driveTo({ db: deps.db, clock }, await trade(), 'secured');
    const payBy = t.payBy!;
    let maintenance: Date | null = null;
    const timers = startTimers({ db: deps.db, clock, intervalMs: 0, maintenanceSince: async () => maintenance });
    maintenance = new Date(t0.getTime() + 60_000);
    now = new Date(t0.getTime() + 2 * 60_000);
    await timers.tick();
    const paused = (await loadTrade(deps.db, t.code))!;
    // The pause is at maintenance_since, not at the loop's clock.
    expect(paused.pausedAt).toEqual(maintenance);
    // Past payBy (and every other deadline) while paused: nothing ticks.
    now = new Date(payBy.getTime() + TIMERS.payMin * 2 * 60_000);
    const during = await events(t.code);
    await timers.tick();
    expect(await events(t.code)).toEqual(during);
    // Maintenance ends 20 min after it began: payBy moves by the pause's length.
    maintenance = null;
    now = new Date(t0.getTime() + 60_000 + 20 * 60_000);
    await timers.tick();
    const resumed = (await loadTrade(deps.db, t.code))!;
    expect(resumed.pausedAt).toBeNull();
    expect(resumed.payBy!.getTime() - payBy.getTime()).toBe(20 * 60_000);
    await timers.stop();
  });

  it('siteMaintenanceSince reads site_flags.maintenance_since (what main.ts passes; the NEEDS_SITE_FLAGS landing)', async () => {
    expect(await siteMaintenanceSince(deps.db)).toBeNull();
    const since = new Date('2026-11-02T10:00:00Z');
    await deps.db.query("update site_flags set maintenance_since = $1, maintenance_kind = 'unplanned'", [since]);
    try {
      expect(await siteMaintenanceSince(deps.db)).toEqual(since);
    } finally {
      await deps.db.query('update site_flags set maintenance_since = null, maintenance_kind = null');
    }
  });

  it('main.ts starts the timer loop with the site maintenance flag', () => {
    const main = readFileSync(fileURLToPath(new URL('../src/main.ts', import.meta.url)), 'utf8');
    expect(main).toMatch(/startTimers\(\{[^}]*maintenanceSince: \(\) => siteMaintenanceSince\(db\)/s);
  });

  it('a failing pass is logged and the loop keeps running; stop() ends it', async () => {
    const reasons: string[] = [];
    let calls = 0;
    const timers = startTimers({
      db: deps.db,
      clock,
      intervalMs: 5,
      maintenanceSince: async () => {
        calls++;
        throw new Error('flag store down');
      },
      log: (e) => reasons.push(e.reason),
    });
    await expect.poll(() => calls, { timeout: 5_000 }).toBeGreaterThanOrEqual(2);
    await timers.stop();
    const after = calls;
    await new Promise((r) => setTimeout(r, 50));
    expect(calls).toBe(after);
    expect(reasons).toContain('timers-pass-failed');
  });

  /** Polls pg_stat_activity until a query is blocked by `holderPid` (fails immediately if `done()` or after timeout). */
  async function waitUntilBlockedBy(holderPid: number, done: () => boolean, timeoutMs = 5000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (done()) throw new Error('timers.tick() finished without blocking on trades FOR UPDATE');
      const { rows } = await deps.db.query(
        'select 1 from pg_stat_activity where $1 = any(pg_blocking_pids(pid))',
        [holderPid],
      );
      if (rows.length > 0) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`timed out waiting for timers.tick() to block on holder pid ${holderPid}`);
  }

  it('resume re-checks held_trades under the trade row lock so a concurrent hold keeps the trade paused (F5, fix-resume-held)', async () => {
    const t0 = new Date('2026-11-03T10:00:00Z');
    now = t0;
    const t = await driveTo({ db: deps.db, clock }, await trade(), 'secured');

    let maintenance: Date | null = new Date(t0.getTime() + 60_000);
    now = maintenance;
    const reasons: string[] = [];
    const timers = startTimers({ db: deps.db, clock, intervalMs: 0, maintenanceSince: async () => maintenance, log: (e) => reasons.push(e.reason) });
    await timers.tick();
    expect((await loadTrade(deps.db, t.code))!.pausedAt).not.toBeNull();
    expect(reasons).not.toContain('timer-skipped-held');

    // Maintenance ends: tick() will try to resume `t.code`.
    maintenance = null;
    now = new Date(t0.getTime() + 21 * 60_000);

    const c = await deps.db.connect();
    let pass: ReturnType<typeof timers.tick> | undefined;
    let finished = false;
    try {
      await c.query('begin');
      const holderPid = (await c.query<{ pid: number }>('select pg_backend_pid() as pid')).rows[0]!.pid;
      await c.query('select 1 from trades where code = $1 for update', [t.code]);
      pass = timers.tick().finally(() => {
        finished = true;
      });
      await waitUntilBlockedBy(holderPid, () => finished);
      await c.query(
        `insert into held_trades (code, account_id, action, held_at, paused) values ($1, $2, 'pause', $3, 'paused')`,
        [t.code, t.buyerId, now],
      );
      await c.query('commit');
    } catch (err) {
      await c.query('rollback').catch(() => {});
      throw err;
    } finally {
      c.release();
    }
    const result = (await pass)!;
    await timers.stop();

    expect((await loadTrade(deps.db, t.code))!.pausedAt).not.toBeNull();
    // The stopped resume is logged and reported as skipped, never as applied.
    expect(reasons).toContain('timer-skipped-held');
    expect(result.skipped).toContainEqual({ code: t.code, reason: 'held' });
    expect(result.applied).not.toContainEqual({ code: t.code, type: 'resume' });
  });
});
