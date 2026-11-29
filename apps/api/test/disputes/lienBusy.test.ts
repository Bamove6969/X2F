// LienHoldsGrew past its last attempt (disputes/lien.ts retryLienHolds): takes kept adding recovery
// holds on the dispute's liens between the upfront trade lock and the lien lock, on every try. An
// HTTP route answers 503 `lien-busy` with Retry-After (app.ts installErrorAnswers, both APIs) instead
// of a 500, nothing written; the dispute timers keep it as a failure of the pass, and the next pass
// makes the change. Real Postgres, real races (a take's uncommitted hold, as in lien.test.ts).
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Deps } from '../../src/app.js';
import { LIEN_BUSY_RETRY_SECONDS, LIEN_HOLD_LOCK_ATTEMPTS, LienHoldsGrew } from '../../src/disputes/lien.js';
import { NO_MODERATION } from '../../src/disputes/moderationClient.js';
import { startDispute } from '../../src/disputes/store.js';
import { disputeTimerJob } from '../../src/disputes/timers.js';
import { buildStaffApi } from '../../src/staff/app.js';
import { publishRuling } from '../helpers/disputes.js';
import { sideClient, waitBlockedBy } from '../helpers/locks.js';
import { STAFF_ORIGIN, StaffBrowser, insertSession, seedStaff, seedTap } from '../helpers/staffApp.js';
import { driveTo, seedTrade } from '../helpers/trades.js';
import { tradeApp } from '../helpers/tradeApp.js';

const START = new Date('2026-11-12T12:00:00Z');
const H = 3_600_000;
const at = (ms: number) => new Date(START.getTime() + ms);

let app: FastifyInstance;
let staffApp: FastifyInstance;
let deps: Deps;
let setNow: (d: Date) => void;
let trader: Awaited<ReturnType<typeof tradeApp>>['trader'];

beforeAll(async () => {
  ({ app, deps, trader, setNow } = await tradeApp());
  staffApp = await buildStaffApi({ ...deps, staffOrigin: STAFF_ORIGIN, moderation: NO_MODERATION, traderEvents: app.events });
  await deps.db.query('update site_flags set liens_enabled = true');
});
afterAll(async () => {
  await staffApp.close();
  await app.close();
});

const errorOf = (res: { body: string }) => (JSON.parse(res.body) as { error?: string }).error;
const holdOn = (c: { query: (sql: string, p: unknown[]) => Promise<unknown> }, lien: string, code: string) =>
  c.query(`insert into lien_recovery_holds (lien_id, trade_code, amount_atomic, rate_bps, address, created_at) values ($1, $2, 1000, 5000, 'creditor-address', now())`, [lien, code]);

/**
 * A refunded trade the buyer disputed, ruled `seller-sends-xmr` at START + 1 h (a lien on the
 * seller), and LIEN_HOLD_LOCK_ATTEMPTS trades of the seller's as buyer for takes to hold recoveries on.
 */
async function liened() {
  setNow(START);
  const seller = await trader();
  const buyer = await trader();
  const { trade } = await seedTrade(deps, { sellerId: seller.id, buyerId: buyer.id, poster: 'buyer' });
  const t = await driveTo(deps, trade, 'paid');
  const client = await deps.db.connect();
  try {
    await client.query('begin');
    await startDispute(client, t, { openedBy: 'buyer', reason: 'paid', note: '', afterRefund: true, now: START, prices: null });
    await client.query('commit');
  } finally {
    client.release();
  }
  setNow(at(H));
  await publishRuling(deps, t.code, { outcome: 'seller-sends-xmr' });
  const lien = (await deps.db.query<{ id: string }>('select id::text from liens where from_code = $1', [t.code])).rows[0]!.id;
  const others: string[] = [];
  for (let i = 0; i < LIEN_HOLD_LOCK_ATTEMPTS; i++) {
    const other = await trader();
    others.push((await seedTrade(deps, { sellerId: other.id, buyerId: seller.id, poster: 'seller' })).code);
  }
  return { seller, buyer, code: t.code, lien, others };
}

/**
 * Runs `run` while a take commits a new hold on `lien` between the trade lock and the lien lock of
 * every one of its LIEN_HOLD_LOCK_ATTEMPTS tries: try i waits on the lien behind take i (a hold on
 * `others[i]`, not yet committed); a holder locks `others[i]` so that try i + 1, which locks it
 * upfront, waits there until take i + 1 has its hold in; then take i commits.
 */
async function growingOnEveryTry<T>(lien: string, others: string[], run: () => Promise<T>): Promise<PromiseSettledResult<T>> {
  const open: pg.Client[] = [];
  const side = async () => {
    const s = await sideClient(deps.db);
    open.push(s.c);
    await s.c.query('begin');
    return s;
  };
  let done = false;
  let p: Promise<PromiseSettledResult<T>> | undefined;
  try {
    let take = await side();
    await holdOn(take.c, lien, others[0]!);
    p = run().then((value) => ({ status: 'fulfilled' as const, value }), (reason: unknown) => ({ status: 'rejected' as const, reason })).finally(() => (done = true));
    for (let i = 0; i < LIEN_HOLD_LOCK_ATTEMPTS; i++) {
      await waitBlockedBy(deps.db, take.pid, `try ${i + 1} (lien lock)`, () => done);
      const last = i === LIEN_HOLD_LOCK_ATTEMPTS - 1;
      const holder = last ? undefined : await side();
      if (holder) await holder.c.query('select 1 from trades where code = $1 for update', [others[i]]);
      await take.c.query('commit');
      if (holder) {
        await waitBlockedBy(deps.db, holder.pid, `try ${i + 2} (trade lock)`, () => done);
        take = await side();
        await holdOn(take.c, lien, others[i + 1]!);
        await holder.c.query('commit');
      }
    }
    return await p;
  } finally {
    for (const c of open) {
      await c.query('rollback').catch(() => undefined);
      await c.end();
    }
    await p;
  }
}

describe('LienHoldsGrew past its last try', () => {
  it('a withDispute route (the trader appeal) answers 503 lien-busy with Retry-After, writes nothing, and goes through when tried again', async () => {
    const { seller, code, lien, others } = await liened();
    setNow(at(2 * H));
    expect((await seller.browser.post('/t/login', { accountId: seller.id })).statusCode).toBe(200);
    const why = { why: 'The moderator missed my bank statement.' };
    const r = await growingOnEveryTry(lien, others, () => seller.browser.post(`/v1/trades/${code}/appeal`, why));
    if (r.status !== 'fulfilled') throw r.reason;
    const res = r.value;
    expect(res.statusCode, res.body).toBe(503);
    expect(res.json()).toEqual({ error: 'lien-busy', retryAfterSeconds: LIEN_BUSY_RETRY_SECONDS });
    expect(res.headers['retry-after']).toBe(String(LIEN_BUSY_RETRY_SECONDS));
    expect((await deps.db.query('select 1 from dispute_appeals where code = $1', [code])).rowCount).toBe(0);
    expect((await deps.db.query<{ status: string }>('select status from disputes where code = $1', [code])).rows[0]!.status).toBe('published');
    const again = await seller.browser.post(`/v1/trades/${code}/appeal`, why);
    expect(again.statusCode, again.body).toBe(200);
    expect(again.json()).toMatchObject({ status: 'appealed' });
  });

  it("the owner's uncollectible route answers 503 lien-busy with Retry-After, the lien untouched, and goes through when tried again", async () => {
    const { lien, others } = await liened();
    const owner = await seedStaff(deps, { role: 'owner' });
    const b = new StaffBrowser(staffApp).withSession((await insertSession(deps, owner.id, 'staff')).token);
    const r = await growingOnEveryTry(lien, others, async () =>
      b.post(`/staff/v1/liens/${lien}/uncollectible`, { tapId: await seedTap(deps, owner.id, { kind: 'lien-uncollectible', lienId: lien }) }),
    );
    if (r.status !== 'fulfilled') throw r.reason;
    expect(r.value.statusCode, r.value.body).toBe(503);
    expect(errorOf(r.value)).toBe('lien-busy');
    expect(r.value.headers['retry-after']).toBe(String(LIEN_BUSY_RETRY_SECONDS));
    expect((await deps.db.query<{ status: string }>('select status from liens where id = $1', [lien])).rows[0]!.status).toBe('active');
    const again = await b.post(`/staff/v1/liens/${lien}/uncollectible`, { tapId: await seedTap(deps, owner.id, { kind: 'lien-uncollectible', lienId: lien }) });
    expect(again.statusCode, again.body).toBe(200);
    expect((await deps.db.query<{ status: string }>('select status from liens where id = $1', [lien])).rows[0]!.status).toBe('uncollectible');
  });

  it('a dispute timer pass keeps it as a failure (rolled back), and the next pass makes the change', async () => {
    const { code, lien, others } = await liened();
    const due = at(H + 49 * H);
    setNow(due);
    const job = disputeTimerJob();
    const r = await growingOnEveryTry(lien, others, () => job.run(deps.db, due));
    expect(r.status).toBe('rejected');
    const failures = ((r as PromiseRejectedResult).reason as AggregateError).errors;
    expect(failures.some((e) => e instanceof LienHoldsGrew)).toBe(true);
    const status = async () => (await deps.db.query<{ status: string }>('select status from disputes where code = $1', [code])).rows[0]!.status;
    expect(await status()).toBe('published');
    await job.run(deps.db, due);
    expect(await status()).not.toBe('published');
  });
});
