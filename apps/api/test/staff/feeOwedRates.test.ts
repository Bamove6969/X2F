// Owner (Jess, 2 Dec 2026; docs/lien-recovery.md "Owed fees"): the owed-fee collection rates are owner
// settings on the staff API (perm settings.write), built as the starter limits. Every number is sent
// with a `fee-owed-rates` tap bound to all of them; each changed number writes one `settings.changed`
// entry with from and to; the take reads the new numbers (loadFeeOwedRates). Migration 996 writes the
// defaults: 50% for a debt's first 7 days, 75% after.
import { FEE_OWED_RATE_DEFAULTS, type FeeOwedRateSettings, type KeyTapIntent } from '@x2f/staff';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Deps } from '../../src/app.js';
import { FEE_OWED_RATE_KEYS, loadFeeOwedRates } from '../../src/disputes/feeOwed.js';
import { StaffBrowser, errorOf, insertSession, logEntries, seedStaff, seedTap, staffApps } from '../helpers/staffApp.js';

const T0 = new Date('2026-12-02T12:00:00Z');

let app: FastifyInstance;
let deps: Deps;
let setNow: (d: Date) => void;
let close: () => Promise<void>;
let owner: StaffBrowser;
let ownerId: string;
let seeded: Array<{ key: string; value: string }>;

const DEFAULTS: FeeOwedRateSettings = { ...FEE_OWED_RATE_DEFAULTS };
const KEYS = Object.values(FEE_OWED_RATE_KEYS);

beforeAll(async () => {
  ({ app, deps, setNow, close } = await staffApps());
  setNow(T0);
  seeded = (await deps.db.query<{ key: string; value: string }>('select key, value::text from owner_settings where key = any($1) order by key', [KEYS])).rows;
  ownerId = (await seedStaff(deps, { role: 'owner' })).id;
  owner = new StaffBrowser(app).withSession((await insertSession(deps, ownerId, 'staff')).token);
});
afterAll(async () => close());
beforeEach(async () => {
  setNow(T0);
  await deps.db.query('delete from owner_settings where key = any($1)', [KEYS]);
});

const tapOf = (s: FeeOwedRateSettings): KeyTapIntent => ({ kind: 'fee-owed-rates', ...s });
const put = (body: unknown) => owner.send('PUT', '/staff/v1/fee-owed-rates', body);
const changes = async () => (await logEntries(deps, 'settings.changed')).map((r) => JSON.parse(r.detail) as Record<string, unknown>);

describe('the stored defaults (migration 996)', () => {
  it('writes 50%, 75% and 7 days as owner_settings rows', () => {
    expect(seeded).toEqual([
      { key: 'fee_owed_first_rate_bps', value: '5000' },
      { key: 'fee_owed_later_rate_bps', value: '7500' },
      { key: 'fee_owed_step_days', value: '7' },
    ]);
  });

  it('a missing or out-of-range row means the default', async () => {
    expect(await loadFeeOwedRates(deps.db)).toEqual(DEFAULTS);
    await deps.db.query(`insert into owner_settings (key, value, updated_at) values ('fee_owed_first_rate_bps', 0, now()), ('fee_owed_later_rate_bps', 10001, now()), ('fee_owed_step_days', 3, now())`);
    expect(await loadFeeOwedRates(deps.db)).toEqual({ ...DEFAULTS, stepDays: 3 });
  });
});

describe('GET /staff/v1/fee-owed-rates', () => {
  it('answers the defaults with no saved change', async () => {
    const res = await owner.get('/staff/v1/fee-owed-rates');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ...DEFAULTS, updatedAt: null });
  });
});

describe('PUT /staff/v1/fee-owed-rates', () => {
  it('saves with a tap bound to every number, logs each change from and to, and the take reads it', async () => {
    const next = { firstRateBps: 4000, laterRateBps: 9000, stepDays: 14 };
    const before = (await changes()).length;
    const tapId = await seedTap(deps, ownerId, tapOf(next));
    const res = await put({ ...next, tapId });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ ...next, updatedAt: T0.toISOString() });
    expect(await loadFeeOwedRates(deps.db)).toEqual(next);
    expect((await changes()).slice(before)).toEqual([
      { field: 'firstRateBps', from: 5000, to: 4000 },
      { field: 'laterRateBps', from: 7500, to: 9000 },
      { field: 'stepDays', from: 7, to: 14 },
    ]);
    expect((await logEntries(deps, 'settings.changed')).at(-1)!.actor_kind).toBe('staff');
    expect(errorOf(await put({ ...next, stepDays: 1, tapId }))).toBe('tap-invalid');
  });

  it('refuses a change without a valid tap (none, for other numbers, another kind, another person): nothing changes or is logged', async () => {
    const next = { ...DEFAULTS, laterRateBps: 10_000 };
    const other = await seedStaff(deps, { role: 'senior' });
    const taps = [
      '00000000-0000-4000-8000-000000000000',
      await seedTap(deps, ownerId, tapOf({ ...next, laterRateBps: 9999 })),
      await seedTap(deps, ownerId, { kind: 'starter-limits', starterCapUsd: 200, starterMaxOpenTrades: 3, buildingCapUsd: 1000, buildingMinTrades: 5, buildingMinDays: 7, graduatedMinTrades: 20, graduatedMinDays: 30 }),
      await seedTap(deps, other.id, tapOf(next)),
    ];
    const before = await changes();
    for (const tapId of taps) {
      const res = await put({ ...next, tapId });
      expect([res.statusCode, errorOf(res)], tapId).toEqual([403, 'tap-invalid']);
    }
    expect(await loadFeeOwedRates(deps.db)).toEqual(DEFAULTS);
    expect(await changes()).toEqual(before);
  });

  it('the same numbers again need no tap and log nothing', async () => {
    const before = await changes();
    const res = await put({ ...DEFAULTS, tapId: 'not-a-tap' });
    expect(res.statusCode, res.body).toBe(200);
    expect(await changes()).toEqual(before);
  });

  it('validates every number: rates 1..10000 and days 0..3650, whole, every field present and nothing else', async () => {
    const tapId = await seedTap(deps, ownerId, tapOf(DEFAULTS));
    const bad: Array<[Record<string, unknown>, string | undefined]> = [
      [{ ...DEFAULTS, firstRateBps: 0 }, 'firstRateBps'],
      [{ ...DEFAULTS, firstRateBps: 10_001 }, 'firstRateBps'],
      [{ ...DEFAULTS, firstRateBps: 50.5 }, 'firstRateBps'],
      [{ ...DEFAULTS, laterRateBps: '7500' }, 'laterRateBps'],
      [{ ...DEFAULTS, stepDays: -1 }, 'stepDays'],
      [{ ...DEFAULTS, stepDays: 3651 }, 'stepDays'],
      [{ ...DEFAULTS, stepDays: undefined }, undefined],
      [{ ...DEFAULTS, extra: 1 }, undefined],
    ];
    for (const [body, field] of bad) {
      const res = await put({ ...body, tapId });
      expect([res.statusCode, errorOf(res), (res.json() as { field?: string }).field], JSON.stringify(body)).toEqual([400, 'bad-request', field]);
    }
    expect(errorOf(await put([]))).toBe('bad-request');
    expect(await loadFeeOwedRates(deps.db)).toEqual(DEFAULTS);
  });

  it('is the owner\'s only: a senior moderator, a moderator and a helper are forbidden', async () => {
    const next = { ...DEFAULTS, firstRateBps: 10_000 };
    for (const role of ['senior', 'mod', 'helper'] as const) {
      const s = await seedStaff(deps, { role });
      const b = new StaffBrowser(app).withSession((await insertSession(deps, s.id, 'staff')).token);
      expect(errorOf(await b.get('/staff/v1/fee-owed-rates')), role).toBe('forbidden');
      const tapId = await seedTap(deps, s.id, tapOf(next));
      const res = await b.send('PUT', '/staff/v1/fee-owed-rates', { ...next, tapId });
      expect([res.statusCode, errorOf(res)], role).toEqual([403, 'forbidden']);
    }
    expect(await loadFeeOwedRates(deps.db)).toEqual(DEFAULTS);
  });
});
