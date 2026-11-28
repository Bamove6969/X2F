// Owner decision (Jess, 26 Nov 2026), "Pool first, auto-assign if untaken": cases wait in the pool;
// one nobody takes within the owner's setting (lead default 15 minutes) goes, on the dispute timer's
// pass, to the least-busy moderator on shift. Seniors and the owner can still reassign.
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Deps } from '../../src/app.js';
import { AUTO_ASSIGN_LOCK_KEY, onShiftCandidates } from '../../src/disputes/autoAssign.js';
import { NO_MODERATION } from '../../src/disputes/moderationClient.js';
import { disputeTimerJob } from '../../src/disputes/timers.js';
import { appendLog } from '../../src/log/append.js';
import { buildStaffApi } from '../../src/staff/app.js';
import { publishRuling } from '../helpers/disputes.js';
import { STAFF_ORIGIN, StaffBrowser, insertSession, seedStaff } from '../helpers/staffApp.js';
import { tradeApp } from '../helpers/tradeApp.js';
import { Browser } from '../helpers/totp.js';
import { driveTo, seedTrade } from '../helpers/trades.js';

let app: FastifyInstance;
let staffApp: FastifyInstance;
let deps: Deps;
let setNow: (d: Date) => void;
let trader: Awaited<ReturnType<typeof tradeApp>>['trader'];
let ownerId: string;

const START = new Date('2026-11-27T12:00:00Z');
const MIN = 60_000;
const H = 60 * MIN;
let base = START.getTime();
const at = (ms: number) => new Date(base + ms);
const push = { send: vi.fn(async () => true) };
const tick = () => disputeTimerJob(undefined, push).run(deps.db, deps.clock());

beforeAll(async () => {
  ({ app, deps, trader, setNow } = await tradeApp());
  staffApp = await buildStaffApi({ ...deps, staffOrigin: STAFF_ORIGIN, moderation: NO_MODERATION, traderEvents: app.events });
  setNow(START);
  ownerId = (await seedStaff(deps, { role: 'owner' })).id;
});
afterAll(async () => {
  await staffApp.close();
  await app.close();
});

// Each test starts on its own day with nobody on shift, every earlier case out of the pool (paused)
// and the default settings.
beforeEach(async () => {
  base += 3 * 24 * H;
  setNow(at(0));
  await deps.db.query(`update sessions set revoked_at = $1 where app = 'staff' and revoked_at is null`, [at(0)]);
  await deps.db.query(`update disputes set paused_since = $1 where status <> 'closed' and paused_since is null`, [at(0)]);
  await deps.db.query('update settings set auto_assign_min = 15, auto_assign_on = true');
  push.send.mockClear();
});

/** A dispute the buyer opened at `at(when)`: in the pool, its first reply due 4 hours later. */
async function openCase(when = 0): Promise<{ code: string; seller: string; buyer: string }> {
  setNow(at(when - 2 * H));
  const s = await trader();
  const b = await trader();
  const { trade } = await seedTrade(deps, { sellerId: s.id, buyerId: b.id, poster: 'seller' });
  const t = await driveTo(deps, trade, 'paid');
  setNow(at(when));
  expect((await b.browser.post('/t/login', { accountId: b.id })).statusCode).toBe(200);
  const res = await b.browser.post(`/v1/trades/${t.code}/dispute`, { reason: 'paid', note: '' });
  expect(res.statusCode, res.body).toBe(200);
  return { code: t.code, seller: s.id, buyer: b.id };
}

/** A staff member clocked in now (a live staff session, whose shift migration 420's trigger opens). */
async function onShift(role: 'mod' | 'senior' | 'owner' | 'helper', id?: string) {
  const sid = id ?? (await seedStaff(deps, { role })).id;
  const { token, sessionId } = await insertSession(deps, sid, 'staff');
  return { id: sid, sessionId, b: new StaffBrowser(staffApp).withSession(token) };
}

const row = async (code: string) =>
  (await deps.db.query<{ assignee: string | null; auto_assigned: boolean; assigned_at: Date | null; pooled_at: Date | null; pool_alert_round: number | null }>(
    `select assignee::text as assignee, auto_assigned, assigned_at, pooled_at, pool_alert_round from disputes where code = $1 order by seq desc limit 1`,
    [code],
  )).rows[0]!;

const assignedLog = async (code: string) =>
  (await deps.db.query<{ actor_kind: string; actor_id: string | null; detail: string }>(
    `select actor_kind, actor_id::text as actor_id, detail from activity_log where trade_code = $1 and action = 'dispute.assigned' order by id`,
    [code],
  )).rows.map((r) => ({ actor: r.actor_kind, actorId: r.actor_id, detail: JSON.parse(r.detail) as Record<string, unknown> }));

const alertsOf = async (accountId: string, kind: string) =>
  (await deps.db.query<{ detail: Record<string, unknown> }>(`select detail from alerts where account_id = $1 and kind = $2 order by created_at, id`, [accountId, kind])).rows.map((r) => r.detail);

describe('auto-assign: the pool time', () => {
  it('a case untaken for 15 minutes goes to the moderator on shift, logged as automatic, with an alert and a push', async () => {
    const { code } = await openCase();
    const mod = await onShift('mod');
    // The owner on shift too, idle: never auto-assigned (lead default).
    await onShift('owner', ownerId);
    setNow(at(14 * MIN + 59_000));
    await tick();
    expect((await row(code)).assignee).toBeNull();
    // The queue says when it will be assigned.
    const q1 = (await mod.b.get('/staff/v1/disputes?filter=free')).json() as { rows: { code: string; autoAssignAt: string | null }[]; settings: { autoAssign: unknown } };
    expect(q1.settings.autoAssign).toEqual({ on: true, minutes: 15 });
    expect(q1.rows.find((r) => r.code === code)?.autoAssignAt).toBe(at(15 * MIN).toISOString());

    setNow(at(15 * MIN));
    await tick();
    const r = await row(code);
    expect(r).toMatchObject({ assignee: mod.id, auto_assigned: true });
    expect(r.assigned_at?.toISOString()).toBe(at(15 * MIN).toISOString());
    const log = await assignedLog(code);
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ actor: 'system', actorId: null, detail: { staffId: mod.id, auto: true } });
    expect(await alertsOf(mod.id, 'dispute-auto-assigned')).toEqual([{ trade: code }]);
    expect(push.send.mock.calls).toEqual([[mod.id, 'alert']]);

    // "Assigned to you automatically": the queue row and the case view.
    const q2 = (await mod.b.get('/staff/v1/disputes?filter=mine')).json() as { rows: { code: string; autoAssigned: boolean; autoAssignAt: string | null }[] };
    expect(q2.rows.find((x) => x.code === code)).toMatchObject({ autoAssigned: true, autoAssignAt: null });
    const c = (await mod.b.get(`/staff/v1/disputes/${code}`)).json() as { assignedToYou: boolean; autoAssigned: boolean; taken: { auto: boolean; at: string } | null };
    expect(c).toMatchObject({ assignedToYou: true, autoAssigned: true, taken: { auto: true, at: at(15 * MIN).toISOString() } });

    // Another pass changes nothing.
    await tick();
    expect(await assignedLog(code)).toHaveLength(1);
  });

  it("follows the owner's setting, and does nothing while it is off", async () => {
    const owner0 = await onShift('owner', ownerId);
    const bad = await owner0.b.send('PUT', '/staff/v1/settings', { autoAssignMin: 0 });
    expect(bad.statusCode).toBe(400);
    expect((await owner0.b.send('PUT', '/staff/v1/settings', { autoAssignMin: 1441 })).statusCode).toBe(400);
    expect((await owner0.b.send('PUT', '/staff/v1/settings', { autoAssignOn: 'yes' })).statusCode).toBe(400);
    const ok = await owner0.b.send('PUT', '/staff/v1/settings', { autoAssignMin: 30, autoAssignOn: false });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toMatchObject({ autoAssignMin: 30, autoAssignOn: false });
    const changes = (await deps.db.query<{ detail: string }>(
      `select detail from activity_log where action = 'settings.changed' and at = $1 order by id`, [deps.clock()],
    )).rows.map((x) => JSON.parse(x.detail) as unknown);
    expect(changes).toEqual([{ field: 'autoAssignMin', from: 15, to: 30 }, { field: 'autoAssignOn', from: true, to: false }]);
    await deps.db.query(`update sessions set revoked_at = $1 where id = $2`, [deps.clock(), owner0.sessionId]);

    const { code } = await openCase();
    const mod = await onShift('mod');
    setNow(at(31 * MIN));
    await tick();
    expect((await row(code)).assignee).toBeNull();
    const q = (await mod.b.get('/staff/v1/disputes?filter=free')).json() as { rows: { code: string; autoAssignAt: string | null }[] };
    expect(q.rows.find((r) => r.code === code)?.autoAssignAt).toBeNull();
    // Off, a case past its reply deadline alerts nobody either.
    setNow(at(4 * H + MIN));
    await deps.db.query('update sessions set expires_at = $2 where id = $1', [mod.sessionId, at(5 * H)]);
    await tick();
    expect((await alertsOf(ownerId, 'dispute-unassigned-overdue')).filter((d) => d.trade === code)).toEqual([]);
    await deps.db.query('update settings set auto_assign_on = true');
    await tick();
    expect((await row(code)).assignee).toBe(mod.id);
    // Assigned before the alert step ran: no alert.
    expect((await alertsOf(ownerId, 'dispute-unassigned-overdue')).filter((d) => d.trade === code)).toEqual([]);
  });
});

describe('auto-assign: who gets it', () => {
  it('the fewest open cases first; ties go to the least recently assigned, then the id', async () => {
    const a = await onShift('mod');
    const b = await onShift('mod');
    // `a` already works a case it took: `b` is less busy.
    const first = await openCase();
    expect((await a.b.post(`/staff/v1/disputes/${first.code}/take`)).statusCode).toBe(200);
    const second = await openCase();
    setNow(at(15 * MIN));
    await tick();
    expect((await row(second.code)).assignee).toBe(b.id);
    // Now one each; `a` was assigned at 0, `b` at 15 min: `a` is the least recently assigned.
    const third = await openCase(15 * MIN);
    setNow(at(30 * MIN));
    await tick();
    expect((await row(third.code)).assignee).toBe(a.id);
    // `a` has two now, `b` one: `b`.
    const fourth = await openCase(30 * MIN);
    setNow(at(45 * MIN));
    await tick();
    expect((await row(fourth.code)).assignee).toBe(b.id);
  });

  it('two never-assigned people tie on load and time: the lower id wins', async () => {
    const x = await onShift('mod');
    const y = await onShift('mod');
    const { code } = await openCase();
    setNow(at(15 * MIN));
    await tick();
    expect((await row(code)).assignee).toBe([x.id, y.id].sort()[0]);
  });

  it('never the owner, nor someone off shift, switched off, removed, locked, disabled or a helper', async () => {
    const { code } = await openCase();
    await onShift('owner', ownerId);
    await onShift('helper');
    const off = await onShift('mod');
    await deps.db.query('update staff_members set switched_off_at = $2 where account_id = $1', [off.id, deps.clock()]);
    const removed = await onShift('mod');
    await deps.db.query('update staff_members set removed_at = $2, switched_off_at = $2 where account_id = $1', [removed.id, deps.clock()]);
    const locked = await onShift('mod');
    await deps.db.query('insert into account_locks (account_id, locked_at, set_disabled) values ($1, $2, false)', [locked.id, deps.clock()]);
    const disabled = await onShift('mod');
    await deps.db.query('update accounts set disabled_at = $2 where id = $1', [disabled.id, deps.clock()]);
    // Clocked out (the session revoked, the shift ended) and a session that ran out.
    const out = await onShift('mod');
    await deps.db.query('update sessions set revoked_at = $2 where id = $1', [out.sessionId, deps.clock()]);
    const expired = await onShift('mod');
    await deps.db.query('update sessions set expires_at = $2 where id = $1', [expired.sessionId, at(10 * MIN)]);
    setNow(at(15 * MIN));
    await tick();
    expect((await row(code)).assignee).toBeNull();
    const mod = await onShift('mod');
    await tick();
    expect((await row(code)).assignee).toBe(mod.id);
  });

  it("an appeal goes only to a senior who had no part in round 1, from the appeal's time", async () => {
    const { code, buyer } = await openCase();
    const ruler = await onShift('mod');
    const involvedSenior = await onShift('senior');
    setNow(at(5 * MIN));
    await publishRuling(deps, code, { outcome: 'release-to-buyer', staffId: ruler.id });
    const client = await deps.db.connect();
    try {
      await client.query('begin');
      await appendLog(client, { at: deps.clock(), actor: { kind: 'staff', id: involvedSenior.id, role: 'senior' }, tradeCode: code, action: 'case.opened', detail: {} });
      await client.query('commit');
    } finally {
      client.release();
    }
    await deps.db.query(`update disputes set seen = array_append(seen, $2::uuid) where code = $1`, [code, involvedSenior.id]);
    // The owner (on shift) is never auto-assigned: only a fresh senior gets it.
    await onShift('owner', ownerId);
    setNow(at(H));
    const bb = new Browser(app);
    expect((await bb.post('/t/login', { accountId: buyer })).statusCode).toBe(200);
    const res = await bb.post(`/v1/trades/${code}/appeal`, { why: 'The moderator missed my bank statement.' });
    expect(res.statusCode, res.body).toBe(200);
    const r = await row(code);
    expect(r.assignee).toBeNull();
    expect(r.pooled_at?.toISOString()).toBe(at(H).toISOString());
    // 15 minutes after the appeal, not after the opening: nobody eligible yet.
    setNow(at(H + 15 * MIN));
    await tick();
    expect((await row(code)).assignee).toBeNull();
    const fresh = await onShift('senior');
    await tick();
    expect((await row(code)).assignee).toBe(fresh.id);
    expect((await assignedLog(code)).at(-1)).toMatchObject({ actor: 'system', detail: { staffId: fresh.id, auto: true } });
  });
});

describe('auto-assign: nobody on shift', () => {
  it('the case stays in the pool; past its reply deadline the owner and the seniors are alerted once; a clock-in assigns the oldest first', async () => {
    const older = await openCase();
    const newer = await openCase(MIN);
    const senior = (await seedStaff(deps, { role: 'senior' })).id;
    setNow(at(3 * H));
    await tick();
    expect((await row(older.code)).assignee).toBeNull();
    expect(await alertsOf(ownerId, 'dispute-unassigned-overdue')).not.toContainEqual({ trade: older.code, round: 1 });
    // The reply deadline (4 hours) passes: one alert each, once.
    setNow(at(4 * H + MIN));
    await tick();
    await tick();
    expect((await alertsOf(ownerId, 'dispute-unassigned-overdue')).filter((d) => d.trade === older.code)).toEqual([{ trade: older.code, round: 1 }]);
    expect((await alertsOf(senior, 'dispute-unassigned-overdue')).filter((d) => d.trade === older.code)).toEqual([{ trade: older.code, round: 1 }]);
    expect((await row(older.code)).pool_alert_round).toBe(1);
    expect(push.send.mock.calls).toContainEqual([ownerId, 'alert']);
    expect(push.send.mock.calls).toContainEqual([senior, 'alert']);
    // A moderator clocks in: the next pass hands both out, the older one first (to the least busy then).
    const mod = await onShift('mod');
    await tick();
    expect((await row(older.code)).assignee).toBe(mod.id);
    const order = (await deps.db.query<{ trade_code: string }>(
      `select trade_code from activity_log where action = 'dispute.assigned' and trade_code = any($1::text[]) order by id`,
      [[older.code, newer.code]],
    )).rows.map((x) => x.trade_code);
    expect(order).toEqual([older.code, newer.code]);
  });

  it("a moderator's cases stay with them when they clock out", async () => {
    const { code } = await openCase();
    const mod = await onShift('mod');
    setNow(at(15 * MIN));
    await tick();
    expect((await row(code)).assignee).toBe(mod.id);
    await deps.db.query('update sessions set revoked_at = $2 where id = $1', [mod.sessionId, deps.clock()]);
    await onShift('mod');
    setNow(at(H));
    await tick();
    expect((await row(code)).assignee).toBe(mod.id);
  });

  it('a switched-off moderator\'s case goes back to the pool and waits the full time again', async () => {
    const { code } = await openCase();
    const mod = await onShift('mod');
    setNow(at(15 * MIN));
    await tick();
    expect((await row(code)).assignee).toBe(mod.id);
    setNow(at(20 * MIN));
    const owner0 = await onShift('owner', ownerId);
    // The owner switches the moderator off (Task 7): the case goes back to the pool now.
    const res = await owner0.b.post(`/staff/v1/members/${mod.id}/switch-off`, {});
    expect(res.statusCode, res.body).toBe(200);
    expect(await row(code)).toMatchObject({ assignee: null, auto_assigned: false });
    expect((await row(code)).pooled_at?.toISOString()).toBe(at(20 * MIN).toISOString());
    await deps.db.query(`update sessions set revoked_at = $1 where id = $2`, [deps.clock(), owner0.sessionId]);
    const other = await onShift('mod');
    setNow(at(34 * MIN));
    await tick();
    expect((await row(code)).assignee).toBeNull();
    setNow(at(35 * MIN));
    await tick();
    expect(await row(code)).toMatchObject({ assignee: other.id, auto_assigned: true });
  });
});

describe('auto-assign: races and reassigning', () => {
  it("a moderator's Take racing the timer never double-assigns", async () => {
    for (let i = 0; i < 4; i++) {
      const { code } = await openCase();
      const taker = await onShift('mod');
      setNow(at(15 * MIN));
      const [res] = await Promise.all([taker.b.post(`/staff/v1/disputes/${code}/take`), tick()]);
      const log = await assignedLog(code);
      expect(log, JSON.stringify(log)).toHaveLength(1);
      const r = await row(code);
      if (res.statusCode === 200) expect(r).toMatchObject({ assignee: taker.id, auto_assigned: false });
      else {
        expect(res.statusCode).toBe(409);
        expect(r.auto_assigned).toBe(true);
      }
      await deps.db.query(`update sessions set revoked_at = $1 where app = 'staff' and revoked_at is null`, [deps.clock()]);
      await deps.db.query(`update disputes set paused_since = $1 where status <> 'closed' and paused_since is null`, [deps.clock()]);
      base += H;
      setNow(at(0));
    }
  });

  it('the timer waits on its advisory lock while another pass holds it', async () => {
    const { code } = await openCase();
    const mod = await onShift('mod');
    setNow(at(15 * MIN));
    const holder = await deps.db.connect();
    try {
      await holder.query('begin');
      await holder.query('select pg_advisory_xact_lock($1)', [AUTO_ASSIGN_LOCK_KEY]);
      const pass = tick();
      await new Promise((r) => setTimeout(r, 150));
      expect((await row(code)).assignee).toBeNull();
      await holder.query('commit');
      await pass;
    } finally {
      holder.release();
    }
    expect((await row(code)).assignee).toBe(mod.id);
  });

  it("a senior's take of an auto-assigned case reassigns it and clears the mark", async () => {
    const { code } = await openCase();
    const mod = await onShift('mod');
    setNow(at(15 * MIN));
    await tick();
    expect((await row(code)).auto_assigned).toBe(true);
    const senior = await onShift('senior');
    expect((await senior.b.post(`/staff/v1/disputes/${code}/take`)).statusCode).toBe(200);
    expect(await row(code)).toMatchObject({ assignee: senior.id, auto_assigned: false });
    const c = (await mod.b.get(`/staff/v1/disputes?filter=all`)).json() as { rows: { code: string; autoAssigned: boolean; mine: boolean }[] };
    expect(c.rows.find((x) => x.code === code)).toMatchObject({ autoAssigned: false, mine: false });
  });
});

// Tests for PR #42 (added after the merge): how the timer spreads cases when several arrive together,
// how the tie-break is ordered, and who is "on shift". The order the code uses
// (autoAssign.ts onShiftCandidates): the fewest open assigned cases (status open, awaiting-approval
// or appealed, latest round only), then the oldest `assigned_at` of any case ever assigned to them
// (never assigned first), then the account id; cases are handed out oldest pool time first, then by
// trade code, one transaction each, so every case sees the load the one before it left.
describe('auto-assign: cases arriving together (PR #42 follow-up tests)', () => {
  const assigneesOf = async (codes: string[]) => Promise.all(codes.map(async (c) => (await row(c)).assignee));

  it('two cases due in the same pass go one to each of two idle moderators, never both to one', async () => {
    const a = await onShift('mod');
    const b = await onShift('mod');
    const one = await openCase();
    const two = await openCase();
    setNow(at(15 * MIN));
    await tick();
    expect(new Set(await assigneesOf([one.code, two.code]))).toEqual(new Set([a.id, b.id]));
    // Same pool time: the lower trade code goes first, to the lower id (both never assigned).
    const [firstCode, secondCode] = [one.code, two.code].sort();
    const [lo, hi] = [a.id, b.id].sort();
    expect((await row(firstCode!)).assignee).toBe(lo);
    expect((await row(secondCode!)).assignee).toBe(hi);
    // Now one each, both assigned at the same instant: a full tie, the lower id gets the next one.
    const three = await openCase(15 * MIN);
    setNow(at(30 * MIN));
    await tick();
    expect((await row(three.code)).assignee).toBe(lo);
  });

  it('three cases and two idle moderators in one pass split 2 and 1, oldest case first', async () => {
    const a = await onShift('mod');
    const b = await onShift('mod');
    const cases = [await openCase(), await openCase(MIN), await openCase(2 * MIN)];
    setNow(at(17 * MIN));
    await tick();
    const got = await assigneesOf(cases.map((c) => c.code));
    expect([a.id, b.id].map((id) => got.filter((x) => x === id).length).sort()).toEqual([1, 2]);
    // The first two go one each; the third to whoever got the first (the less recently assigned).
    expect(got[0]).not.toBe(got[1]);
    expect(got[2]).toBe(got[0]);
  });

  it('two timer passes running at once (two API processes) still split two cases between two moderators', async () => {
    const a = await onShift('mod');
    const b = await onShift('mod');
    const one = await openCase();
    const two = await openCase();
    setNow(at(15 * MIN));
    await Promise.all([tick(), tick()]);
    expect(new Set(await assigneesOf([one.code, two.code]))).toEqual(new Set([a.id, b.id]));
    expect(await assignedLog(one.code)).toHaveLength(1);
    expect(await assignedLog(two.code)).toHaveLength(1);
  });

  it('a busy moderator gets nothing while a less busy one is on shift, even with several cases due', async () => {
    const busy = await onShift('mod');
    const idle = await onShift('mod');
    // `busy` already works two cases it took.
    for (let i = 0; i < 2; i++) {
      const c = await openCase();
      expect((await busy.b.post(`/staff/v1/disputes/${c.code}/take`)).statusCode).toBe(200);
    }
    const one = await openCase();
    const two = await openCase();
    setNow(at(15 * MIN));
    await tick();
    // 2 vs 0: the idle one gets the first; 2 vs 1: and the second.
    expect(await assigneesOf([one.code, two.code])).toEqual([idle.id, idle.id]);
  });
});

describe('auto-assign: what counts as load and as the tie-break (PR #42 follow-up tests)', () => {
  it('a closed case is not load, but it still counts as "last assigned": someone never assigned wins the tie', async () => {
    const veteran = await onShift('mod');
    const fresh = await onShift('mod');
    const old = await openCase();
    expect((await veteran.b.post(`/staff/v1/disputes/${old.code}/take`)).statusCode).toBe(200);
    await deps.db.query(`update disputes set status = 'closed', closed_at = $2 where code = $1`, [old.code, deps.clock()]);
    const next = await openCase(MIN);
    setNow(at(16 * MIN));
    await tick();
    expect((await row(next.code)).assignee).toBe(fresh.id);
    // That one closes too: 0 open each; `veteran` was assigned longer ago, so it goes there.
    await deps.db.query(`update disputes set status = 'closed', closed_at = $2 where code = $1`, [next.code, deps.clock()]);
    const third = await openCase(16 * MIN);
    setNow(at(31 * MIN));
    await tick();
    expect((await row(third.code)).assignee).toBe(veteran.id);
  });

  it('an assigned case awaiting approval or appealed counts as load', async () => {
    for (const status of ['awaiting-approval', 'appealed'] as const) {
      const a = await onShift('mod');
      const b = await onShift('mod');
      // `lo` holds one case in this status; `hi` holds nothing, so it wins despite the higher id.
      const [lo, hi] = [a, b].sort((x, y) => (x.id < y.id ? -1 : 1));
      const held = await openCase();
      expect((await lo!.b.post(`/staff/v1/disputes/${held.code}/take`)).statusCode).toBe(200);
      await deps.db.query('update disputes set status = $2 where code = $1', [held.code, status]);
      const next = await openCase(MIN);
      setNow(at(16 * MIN));
      await tick();
      expect((await row(next.code)).assignee, status).toBe(hi!.id);
      // A fresh day for the next status.
      await deps.db.query(`update sessions set revoked_at = $1 where app = 'staff' and revoked_at is null`, [deps.clock()]);
      await deps.db.query(`update disputes set paused_since = $1 where status <> 'closed' and paused_since is null`, [deps.clock()]);
      base += 24 * H;
      setNow(at(0));
    }
  });
});

describe('auto-assign: off shift is never assigned (PR #42 follow-up tests)', () => {
  it('a moderator whose shift was clocked out while the session row is still live is off shift', async () => {
    const { code } = await openCase();
    const out = await onShift('mod');
    await deps.db.query(`update staff_shifts set ended = 'clock-out', ended_at = $2 where session_id = $1`, [out.sessionId, deps.clock()]);
    setNow(at(15 * MIN));
    await tick();
    expect((await row(code)).assignee).toBeNull();
  });

  it('a moderator signed in only to the trader app is off shift', async () => {
    const { code } = await openCase();
    const mod = (await seedStaff(deps, { role: 'mod' })).id;
    await insertSession(deps, mod, 'trader');
    setNow(at(15 * MIN));
    await tick();
    expect((await row(code)).assignee).toBeNull();
  });

  it('a moderator who clocks out between two passes gets nothing on the second; the new case stays in the pool', async () => {
    const first = await openCase();
    const mod = await onShift('mod');
    setNow(at(15 * MIN));
    await tick();
    expect((await row(first.code)).assignee).toBe(mod.id);
    await deps.db.query('update sessions set revoked_at = $2 where id = $1', [mod.sessionId, deps.clock()]);
    const second = await openCase(15 * MIN);
    setNow(at(H));
    await tick();
    expect((await row(second.code)).assignee).toBeNull();
    // Their earlier case stays theirs (lead default).
    expect((await row(first.code)).assignee).toBe(mod.id);
  });

  it('nobody on shift at all: several overdue cases all stay in the pool, nothing logged or pushed', async () => {
    const cases = [await openCase(), await openCase(), await openCase()];
    // A moderator exists but is not clocked in.
    const idle = (await seedStaff(deps, { role: 'mod' })).id;
    setNow(at(2 * H));
    await tick();
    for (const c of cases) {
      expect((await row(c.code)).assignee).toBeNull();
      expect(await assignedLog(c.code)).toEqual([]);
    }
    expect(await alertsOf(idle, 'dispute-auto-assigned')).toEqual([]);
    expect(push.send.mock.calls.filter((c) => (c as unknown[])[0] === idle)).toEqual([]);
  });

  it("a moderator on shift who is the trade's seller is never assigned that trade's case", async () => {
    const mod = await onShift('mod');
    setNow(at(-2 * H));
    const b = await trader();
    const { trade } = await seedTrade(deps, { sellerId: mod.id, buyerId: b.id, poster: 'seller' });
    const t = await driveTo(deps, trade, 'paid');
    setNow(at(0));
    expect((await b.browser.post('/t/login', { accountId: b.id })).statusCode).toBe(200);
    const res = await b.browser.post(`/v1/trades/${t.code}/dispute`, { reason: 'paid', note: '' });
    expect(res.statusCode, res.body).toBe(200);
    setNow(at(15 * MIN));
    await tick();
    expect((await row(t.code)).assignee).toBeNull();
    const other = await onShift('mod');
    await tick();
    expect((await row(t.code)).assignee).toBe(other.id);
  });
});

describe('auto-assign: round-2 escalation and settings bounds (#42)', () => {
  it('a round-1 overdue alert does not suppress round-2 overdue alert when no eligible senior is on shift', async () => {
    const { code, buyer } = await openCase();
    const senior = (await seedStaff(deps, { role: 'senior' })).id;
    // Round 1 goes past its 4h reply deadline with nobody on shift -> round-1 alert fires.
    setNow(at(4 * H + MIN));
    await tick();
    expect((await row(code)).pool_alert_round).toBe(1);
    expect((await alertsOf(ownerId, 'dispute-unassigned-overdue')).filter((d) => d.trade === code)).toEqual([{ trade: code, round: 1 }]);

    // A moderator handles round 1 and publishes a ruling; buyer appeals.
    const mod = await onShift('mod');
    await publishRuling(deps, code, { outcome: 'release-to-buyer', staffId: mod.id });
    await deps.db.query(`update sessions set revoked_at = $2 where id = $1`, [mod.sessionId, deps.clock()]);
    setNow(at(5 * H));
    const bb = new Browser(app);
    expect((await bb.post('/t/login', { accountId: buyer })).statusCode).toBe(200);
    expect((await bb.post(`/v1/trades/${code}/appeal`, { why: 'Need senior review.' })).statusCode).toBe(200);

    // Round 2 goes past its reply deadline with no senior on shift -> round-2 alert fires once.
    setNow(at(10 * H));
    await tick();
    await tick();
    expect((await row(code)).pool_alert_round).toBe(2);
    expect((await alertsOf(ownerId, 'dispute-unassigned-overdue')).filter((d) => d.trade === code)).toEqual([
      { trade: code, round: 1 },
      { trade: code, round: 2 },
    ]);
    expect((await alertsOf(senior, 'dispute-unassigned-overdue')).filter((d) => d.trade === code)).toEqual([
      { trade: code, round: 1 },
      { trade: code, round: 2 },
    ]);
  });

  it('enforces owner-only access and exact 1..1440 minute boundaries on auto-assign settings', async () => {
    const mod = await onShift('mod');
    const senior = await onShift('senior');
    const owner = await onShift('owner', ownerId);
    expect((await mod.b.send('PUT', '/staff/v1/settings', { autoAssignMin: 10 })).statusCode).toBe(403);
    expect((await senior.b.send('PUT', '/staff/v1/settings', { autoAssignOn: false })).statusCode).toBe(403);
    expect((await owner.b.send('PUT', '/staff/v1/settings', { autoAssignMin: 1 })).statusCode).toBe(200);
    expect((await owner.b.send('PUT', '/staff/v1/settings', { autoAssignMin: 1440 })).statusCode).toBe(200);
    expect((await owner.b.send('PUT', '/staff/v1/settings', { autoAssignMin: 15.5 })).statusCode).toBe(400);
  });

  /** Closes and unpauses every earlier dispute so `tick()` only processes `code` (no backlog of paused rows). */
  const closeOthers = (code: string) =>
    deps.db.query(
      "update disputes set status = 'closed', closed_at = coalesce(closed_at, $1), paused_since = null where (status <> 'closed' or paused_since is not null) and code <> $2",
      [deps.clock(), code],
    );

  /** Polls pg_stat_activity until a query is blocked by `holderPid` (fails immediately if `done()` or after timeout). */
  async function waitUntilBlockedBy(holderPid: number, done: () => boolean, timeoutMs = 5000): Promise<void> {
    const holderQuery = async (): Promise<string> =>
      (await deps.db.query<{ query: string }>('select query from pg_stat_activity where pid = $1', [holderPid])).rows[0]?.query ?? '(gone)';
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (done()) throw new Error(`auto-assign finished without blocking on holder pid ${holderPid} (holder's last query: ${await holderQuery()})`);
      const { rows } = await deps.db.query(
        'select 1 from pg_stat_activity where $1 = any(pg_blocking_pids(pid))',
        [holderPid],
      );
      if (rows.length > 0) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`timed out after ${timeoutMs} ms waiting for auto-assign to block on holder pid ${holderPid} (holder's last query: ${await holderQuery()})`);
  }

  it('locks staff_members FOR SHARE and skips a moderator switched off concurrently (fix-assign-lock)', async () => {
    const { code } = await openCase();
    const a = await onShift('mod');
    const b = await onShift('mod');
    const [mod1, mod2] = [a, b].sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0)) as [typeof a, typeof b];
    setNow(at(15 * MIN));
    await closeOthers(code);

    const c = await deps.db.connect();
    let running: Promise<unknown> | undefined;
    let finished = false;
    try {
      await c.query('begin');
      const holderPid = (await c.query<{ pid: number }>('select pg_backend_pid() as pid')).rows[0]!.pid;
      await c.query('select 1 from staff_members where account_id = $1 for update', [mod1.id]);
      await c.query('update staff_members set switched_off_at = $2 where account_id = $1', [mod1.id, deps.clock()]);
      running = tick().finally(() => {
        finished = true;
      });
      await waitUntilBlockedBy(holderPid, () => finished);
      await c.query('commit');
    } catch (err) {
      await c.query('rollback').catch(() => {});
      await running?.catch(() => {});
      throw err;
    } finally {
      c.release();
    }
    await running;

    expect((await row(code)).assignee).toBe(mod2.id);
  });

  it('re-checks role under FOR SHARE and skips a senior demoted to mod concurrently on a round-2 appeal (fix-assign-lock)', async () => {
    const { code, buyer } = await openCase();
    const r1Mod = await onShift('mod');
    await publishRuling(deps, code, { outcome: 'release-to-buyer', staffId: r1Mod.id });
    await deps.db.query('update sessions set revoked_at = $2 where id = $1', [r1Mod.sessionId, deps.clock()]);
    setNow(at(H));
    const bb = new Browser(app);
    expect((await bb.post('/t/login', { accountId: buyer })).statusCode).toBe(200);
    expect((await bb.post(`/v1/trades/${code}/appeal`, { why: 'Need senior review.' })).statusCode).toBe(200);

    const a = await onShift('senior');
    const b = await onShift('senior');
    const [sen1, sen2] = [a, b].sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0)) as [typeof a, typeof b];
    setNow(at(H + 15 * MIN));
    await closeOthers(code);

    const c = await deps.db.connect();
    let running: Promise<unknown> | undefined;
    let finished = false;
    try {
      await c.query('begin');
      const holderPid = (await c.query<{ pid: number }>('select pg_backend_pid() as pid')).rows[0]!.pid;
      await c.query('select 1 from staff_members where account_id = $1 for update', [sen1.id]);
      // Demote sen1 to 'mod': still in AUTO_ASSIGN_ROLES and still holds disputes.handle,
      // so only the role re-check via autoAssignDispute under FOR SHARE rejects sen1 for round 2.
      await c.query("update staff_members set role = 'mod' where account_id = $1", [sen1.id]);
      running = tick().finally(() => {
        finished = true;
      });
      await waitUntilBlockedBy(holderPid, () => finished);
      await c.query('commit');
    } catch (err) {
      await c.query('rollback').catch(() => {});
      await running?.catch(() => {});
      throw err;
    } finally {
      c.release();
    }
    await running;

    expect((await row(code)).assignee).toBe(sen2.id);
  });

  it('hides autoAssignAt while paused and shifts pooled_at on resume so remaining pool time is preserved (fix-pooled-at-pause)', async () => {
    const { code } = await openCase();
    const mod = await onShift('mod');
    // Close any earlier tests' open disputes so only `code` is in the pool.
    await closeOthers(code);

    try {
      // Pause at t = 5 min via maintenance.
      setNow(at(5 * MIN));
      await deps.db.query("update site_flags set maintenance_since = $1, maintenance_kind = 'unplanned'", [at(5 * MIN)]);
      await tick();

      const qPaused = (await mod.b.get('/staff/v1/disputes?filter=free')).json() as { rows: { code: string; autoAssignAt: string | null }[] };
      expect(qPaused.rows.find((r) => r.code === code)?.autoAssignAt).toBeNull();

      // Resume at t = 25 min (20 min paused): 10 min of pool time remain (due at t = 35 min).
      setNow(at(25 * MIN));
      await deps.db.query('update site_flags set maintenance_since = null, maintenance_kind = null');
      await tick();
      expect((await row(code)).assignee).toBeNull();

      const qResumed = (await mod.b.get('/staff/v1/disputes?filter=free')).json() as { rows: { code: string; autoAssignAt: string | null }[] };
      expect(qResumed.rows.find((r) => r.code === code)?.autoAssignAt).toBe(at(35 * MIN).toISOString());

      // At t = 35 min, auto-assign fires.
      setNow(at(35 * MIN));
      await tick();
      expect((await row(code)).assignee).toBe(mod.id);
    } finally {
      await deps.db.query('update site_flags set maintenance_since = null, maintenance_kind = null');
    }
  });

  it('hides autoAssignAt while held by a trade account lock and shifts pooled_at on release (fix-pooled-at-pause)', async () => {
    const { code, buyer } = await openCase();
    const mod = await onShift('mod');
    await closeOthers(code);

    // Hold via account lock at t = 5 min.
    setNow(at(5 * MIN));
    await deps.db.query('insert into account_locks (account_id, locked_at, set_disabled) values ($1, $2, false)', [buyer, at(5 * MIN)]);
    await tick();

    const qHeld = (await mod.b.get('/staff/v1/disputes?filter=free')).json() as { rows: { code: string; autoAssignAt: string | null }[] };
    expect(qHeld.rows.find((r) => r.code === code)?.autoAssignAt).toBeNull();

    // Release hold at t = 25 min (20 min held): pooled_at shifts to t = 20 min, due at t = 35 min.
    setNow(at(25 * MIN));
    await deps.db.query('update account_locks set unlocked_at = $2 where account_id = $1 and unlocked_at is null', [buyer, at(25 * MIN)]);
    await tick();
    expect((await row(code)).assignee).toBeNull();
    expect((await row(code)).pooled_at?.toISOString()).toBe(at(20 * MIN).toISOString());

    const qResumed = (await mod.b.get('/staff/v1/disputes?filter=free')).json() as { rows: { code: string; autoAssignAt: string | null }[] };
    expect(qResumed.rows.find((r) => r.code === code)?.autoAssignAt).toBe(at(35 * MIN).toISOString());

    setNow(at(35 * MIN));
    await tick();
    expect((await row(code)).assignee).toBe(mod.id);
  });

  it('clamps pooled_at to resume time when a case enters the pool during a pause (fix-pooled-at-pause)', async () => {
    const { code, buyer } = await openCase();
    const mod1 = await onShift('mod');
    const mod2 = await onShift('mod');
    await closeOthers(code);
    // mod1 takes the case at t = 0.
    expect((await mod1.b.post(`/staff/v1/disputes/${code}/take`)).statusCode).toBe(200);

    // Pause at t = 5 min via trade hold.
    setNow(at(5 * MIN));
    await deps.db.query('insert into account_locks (account_id, locked_at, set_disabled) values ($1, $2, false)', [buyer, at(5 * MIN)]);
    await tick();

    // Switch off mod1 during the pause at t = 15 min -> case returns to the pool with pooled_at = t = 15 min.
    setNow(at(15 * MIN));
    const owner0 = await onShift('owner', ownerId);
    const offRes = await owner0.b.post(`/staff/v1/members/${mod1.id}/switch-off`, {});
    expect(offRes.statusCode, offRes.body).toBe(200);
    await deps.db.query('update sessions set revoked_at = $1 where id = $2', [deps.clock(), owner0.sessionId]);
    expect((await row(code)).pooled_at?.toISOString()).toBe(at(15 * MIN).toISOString());

    // Resume at t = 25 min: pooled_at must be t = 25 min (resume time), NOT t = 35 min (over-shifted).
    setNow(at(25 * MIN));
    await deps.db.query('update account_locks set unlocked_at = $2 where account_id = $1 and unlocked_at is null', [buyer, at(25 * MIN)]);
    await tick();
    expect((await row(code)).assignee).toBeNull();
    expect((await row(code)).pooled_at?.toISOString()).toBe(at(25 * MIN).toISOString());

    // Full 15 min from resume: still unassigned at t = 39 min, assigned to mod2 at t = 40 min.
    setNow(at(39 * MIN));
    await tick();
    expect((await row(code)).assignee).toBeNull();
    setNow(at(40 * MIN));
    await tick();
    expect((await row(code)).assignee).toBe(mod2.id);
  });

  // Round 2 (an appeal): the pool time runs from the appeal, so the resume shift starts there too:
  // from `pooled_at` (set when round 2 opened), or, for a row older than that column (null
  // `pooled_at`), from `dispute_appeals.at`, never from the round-1 opening.
  for (const legacy of [false, true]) {
    it(`shifts a round-2 appeal's pool time on resume from the appeal${legacy ? ' (null pooled_at: the appeal row)' : ''} (fix-pooled-at-pause)`, async () => {
      const { code, buyer } = await openCase();
      const r1Mod = await onShift('mod');
      await publishRuling(deps, code, { outcome: 'release-to-buyer', staffId: r1Mod.id });
      await deps.db.query('update sessions set revoked_at = $2 where id = $1', [r1Mod.sessionId, deps.clock()]);
      setNow(at(H));
      const bb = new Browser(app);
      expect((await bb.post('/t/login', { accountId: buyer })).statusCode).toBe(200);
      expect((await bb.post(`/v1/trades/${code}/appeal`, { why: 'Need senior review.' })).statusCode).toBe(200);
      await closeOthers(code);
      expect((await row(code)).pooled_at?.toISOString()).toBe(at(H).toISOString());
      if (legacy) await deps.db.query('update disputes set pooled_at = null where code = $1', [code]);
      const senior = await onShift('senior');

      // Held by an account lock at 1h05 (5 of the 15 minutes used), released at 1h25 (20 minutes held).
      setNow(at(H + 5 * MIN));
      await deps.db.query('insert into account_locks (account_id, locked_at, set_disabled) values ($1, $2, false)', [buyer, at(H + 5 * MIN)]);
      await tick();
      const qHeld = (await senior.b.get('/staff/v1/disputes?filter=free')).json() as { rows: { code: string; status: string; autoAssignAt: string | null }[] };
      expect(qHeld.rows.find((r) => r.code === code)).toMatchObject({ status: 'appealed', autoAssignAt: null });

      setNow(at(H + 25 * MIN));
      await deps.db.query('update account_locks set unlocked_at = $2 where account_id = $1 and unlocked_at is null', [buyer, at(H + 25 * MIN)]);
      await tick();
      expect((await row(code)).assignee).toBeNull();
      // The appeal's 1h00 plus the 20 minutes held: 10 minutes left, due at 1h35.
      expect((await row(code)).pooled_at?.toISOString()).toBe(at(H + 20 * MIN).toISOString());
      const qResumed = (await senior.b.get('/staff/v1/disputes?filter=free')).json() as { rows: { code: string; autoAssignAt: string | null }[] };
      expect(qResumed.rows.find((r) => r.code === code)?.autoAssignAt).toBe(at(H + 35 * MIN).toISOString());

      setNow(at(H + 35 * MIN - 1000));
      await tick();
      expect((await row(code)).assignee).toBeNull();
      setNow(at(H + 35 * MIN));
      await tick();
      expect((await row(code)).assignee).toBe(senior.id);
    });
  }

  it('skips clocked-in moderators outside their login hours or with invalid hours (fix-autoassign-hours)', async () => {
    const realH = new Date().getUTCHours();
    const offsetH = (realH + 6 - at(0).getUTCHours() + 24) % 24;
    const openAt = offsetH * H;
    const dueAt = at(openAt + 15 * MIN);
    const { code } = await openCase(openAt);
    const outMod = await onShift('mod');
    const badMod = await onShift('mod');
    const allDays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const h = dueAt.getUTCHours();
    const hh = (n: number) => `${String((n + 24) % 24).padStart(2, '0')}:00`;
    // Window covers the real current UTC hour but excludes `dueAt`, so swapping `now` for `new Date()` fails.
    await deps.db.query('update staff_members set hours = $2::jsonb where account_id = $1', [
      outMod.id,
      JSON.stringify({ tz: 'UTC', days: allDays, start: hh(realH), end: hh(realH + 2) }),
    ]);
    await deps.db.query('update staff_members set hours = $2::jsonb where account_id = $1', [
      badMod.id,
      JSON.stringify({ invalid: true }),
    ]);

    setNow(dueAt);
    await tick();
    expect((await row(code)).assignee).toBeNull();

    const inMod = await onShift('mod');
    await deps.db.query('update staff_members set hours = $2::jsonb where account_id = $1', [
      inMod.id,
      JSON.stringify({ tz: 'UTC', days: allDays, start: hh(h), end: hh(h + 2) }),
    ]);
    await tick();
    expect((await row(code)).assignee).toBe(inMod.id);
  });

  it('re-checks login hours under FOR SHARE and skips a moderator whose hours changed out-of-window concurrently (fix-autoassign-hours)', async () => {
    const realH = new Date().getUTCHours();
    const offsetH = (realH + 6 - at(0).getUTCHours() + 24) % 24;
    const openAt = offsetH * H;
    const dueAt = at(openAt + 15 * MIN);
    const { code } = await openCase(openAt);
    const a = await onShift('mod');
    const b = await onShift('mod');
    const [mod1, mod2] = [a, b].sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0)) as [typeof a, typeof b];
    setNow(dueAt);
    await closeOthers(code);

    const allDays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const hh = (n: number) => `${String((n + 24) % 24).padStart(2, '0')}:00`;
    const outWindow = JSON.stringify({ tz: 'UTC', days: allDays, start: hh(realH), end: hh(realH + 2) });

    const c = await deps.db.connect();
    let running: Promise<unknown> | undefined;
    let finished = false;
    try {
      await c.query('begin');
      const holderPid = (await c.query<{ pid: number }>('select pg_backend_pid() as pid')).rows[0]!.pid;
      await c.query('select 1 from staff_members where account_id = $1 for update', [mod1.id]);
      await c.query('update staff_members set hours = $2::jsonb where account_id = $1', [mod1.id, outWindow]);
      running = tick().finally(() => {
        finished = true;
      });
      await waitUntilBlockedBy(holderPid, () => finished);
      await c.query('commit');
    } catch (err) {
      await c.query('rollback').catch(() => {});
      await running?.catch(() => {});
      throw err;
    } finally {
      c.release();
    }
    await running;

    expect((await row(code)).assignee).toBe(mod2.id);
  });

  it('the first-pass candidate list itself leaves out moderators outside their login hours or with invalid hours (review follow-up)', async () => {
    // onShiftCandidates is also the pass's "anyone on shift?" gate (runAutoAssign), so its own
    // filter matters even though the FOR SHARE re-read checks the hours again.
    const realH = new Date().getUTCHours();
    const now = at(((realH + 6 - at(0).getUTCHours() + 24) % 24) * H);
    setNow(now);
    const allDays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const hh = (n: number) => `${String((n + 24) % 24).padStart(2, '0')}:00`;
    const outMod = await onShift('mod');
    const badMod = await onShift('mod');
    const inMod = await onShift('mod');
    const anyMod = await onShift('mod');
    const setHours = (id: string, hours: unknown) =>
      deps.db.query('update staff_members set hours = $2::jsonb where account_id = $1', [id, JSON.stringify(hours)]);
    // Covers the real current UTC hour but not `now`, so checking `new Date()` instead of `now` fails too.
    await setHours(outMod.id, { tz: 'UTC', days: allDays, start: hh(realH), end: hh(realH + 2) });
    await setHours(badMod.id, { invalid: true });
    await setHours(inMod.id, { tz: 'UTC', days: allDays, start: hh(now.getUTCHours()), end: hh(now.getUTCHours() + 2) });
    await setHours(anyMod.id, 'any');

    const ids = (await onShiftCandidates(deps.db, now)).map((c) => c.id);
    expect(ids).toContain(inMod.id);
    expect(ids).toContain(anyMod.id);
    expect(ids).not.toContain(outMod.id);
    expect(ids).not.toContain(badMod.id);

    // Only out-of-hours people on shift: the list is empty, so the pass locks no case at all.
    await deps.db.query('update sessions set revoked_at = $1 where id = any($2::uuid[])', [now, [inMod.sessionId, anyMod.sessionId]]);
    expect(await onShiftCandidates(deps.db, now)).toEqual([]);
  });
});
