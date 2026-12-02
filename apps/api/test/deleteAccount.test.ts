// Plan 7 Task 18 (owner Q7; Revision 2026-10-29b: both names burned forever; P7-A12 lead defaults,
// Revision 2026-10-29c): Delete my account. Each refusal, the step-up, what goes and what stays, the
// burned names at sign-up (years later too), the readers' "Deleted user", and a deleted account's
// trade still purged on its own date. Real Postgres, one database for the file.
import { createHash } from 'node:crypto';
import { DELETED_USER_NAME } from '@x2f/accounts';
import { TIMERS, TRADE_KEEP_DAYS } from '@x2f/trade';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DELETED, DELETE_REFUSALS, KEPT_TABLES, deleteRefusal } from '../src/account/delete.js';
import { addAlert } from '../src/alerts.js';
import { assertDisplayNameFree, createAccount, loginTag } from '../src/accounts.js';
import type { Deps } from '../src/app.js';
import { issueConfirmToken } from '../src/auth/confirm.js';
import { insertPgpKey } from '../src/auth/pgp.js';
import { withTx } from '../src/auth/hold.js';
import { withDispute } from '../src/disputes/store.js';
import { ApiError } from '../src/errors.js';
import { purgeTrades } from '../src/retention/tradePurge.js';
import { traderSummary } from '../src/traders/summary.js';
import { accountIdByLoginName, makeVendor, seedAccount } from './helpers/accounts.js';
import { insertOffer } from './helpers/offers.js';
import { genKey } from './helpers/pgpKeys.js';
import { tradeApp } from './helpers/tradeApp.js';
import type { Browser } from './helpers/totp.js';
import { driveTo, fakeAddress, seedTrade } from './helpers/trades.js';
import { markStatsCollected } from './helpers/stats.js';

const DAY = 86_400_000;
const HOUR = 3_600_000;
const START = new Date('2026-10-17T12:00:00Z');

let app: FastifyInstance;
let deps: Deps;
let setNow: (d: Date) => void;
let now = START;
let trader: Awaited<ReturnType<typeof tradeApp>>['trader'];
type Who = Awaited<ReturnType<typeof trader>>;

beforeAll(async () => {
  const t = await tradeApp();
  ({ app, deps, trader } = t);
  await markStatsCollected(deps.db);
  setNow = (d) => {
    now = d;
    t.setNow(d);
  };
});
afterAll(async () => {
  await app.close();
});

async function sessionId(b: Browser): Promise<string> {
  const { rows } = await deps.db.query<{ id: string }>("select id from sessions where token_hash = sha256(convert_to($1, 'utf8'))", [
    b.cookies['__Host-x2f_session'],
  ]);
  return rows[0]!.id;
}

async function token(who: Who): Promise<string> {
  return issueConfirmToken(deps, { sessionId: await sessionId(who.browser), accountId: who.id, action: { kind: 'delete-account' }, method: 'pgp' });
}

const tokenUsed = async (t: string): Promise<boolean> =>
  (await deps.db.query<{ used: boolean }>('select used_at is not null as used from confirm_tokens where token_hash = $1', [createHash('sha256').update(t).digest()]))
    .rows[0]!.used;

const del = async (who: Who, confirmToken?: string) => who.browser.post('/v1/account/delete', confirmToken === undefined ? {} : { confirmToken });

const accountRow = async (id: string) =>
  (await deps.db.query<{ display_name: string; display_key: string; closed_reason: string | null; login_tag: Buffer | null }>(
    'select display_name, display_key, closed_reason, login_tag from accounts where id = $1',
    [id],
  )).rows[0]!;

/** A closed trade between `a` (seller) and `b` (buyer), in `state`, closed at `closedAt`. */
async function closedTrade(seller: string, buyer: string, closedAt: Date, state: 'released' | 'refunded' | 'cancelled' = 'released'): Promise<string> {
  const { code } = await seedTrade(deps, { sellerId: seller, buyerId: buyer, poster: 'seller' });
  await deps.db.query('update trades set state = $2, closed_at = $3 where code = $1', [code, state, closedAt]);
  return code;
}

async function addDispute(code: string, status: string, o: { appealEndsAt?: Date | null; closedAt?: Date | null } = {}): Promise<void> {
  await deps.db.query(
    `insert into disputes (code, seq, opened_by, reason, opened_at, status, reply_due_at, ruling_due_at, usd_cents, limit_usd_cents,
       published_at, appeal_ends_at, closed_at)
     values ($1, 1, 'buyer', 'paid', $2, $3, $2, $2, 0, 100000, $4, $5, $6)`,
    [code, new Date(now.getTime() - 5 * DAY), status, o.appealEndsAt === undefined ? null : new Date(now.getTime() - 4 * DAY), o.appealEndsAt ?? null, o.closedAt ?? null],
  );
  await deps.db.query(`update trades set dispute_by = 'buyer', dispute_at = $2 where code = $1`, [code, new Date(now.getTime() - 5 * DAY)]);
}

async function insertLien(debtor: string, creditor: string, code: string, status: 'active' | 'suspended' | 'repaid' = 'active'): Promise<void> {
  await deps.db.query(
    `insert into liens (debtor_account_id, creditor_account_id, amount_atomic, fee_atomic, from_code, dispute_seq, round, cause, status, created_at, changed_at, lifted_at)
     values ($1, $2, 1000000000000, 0, $3, 1, 1, 'restitution', $4, $5, $5, case when $4 = 'repaid' then $5::timestamptz end)`,
    [debtor, creditor, code, status, now],
  );
}

describe('refusals (409, nothing written, the confirm token not spent)', () => {
  async function refused(who: Who, code: string): Promise<void> {
    const before = await accountRow(who.id);
    const t = await token(who);
    // The check the screen reads first says the same.
    const check = await who.browser.get('/v1/account/delete');
    expect(check.statusCode).toBe(200);
    expect(check.json()).toEqual({ refusal: code });
    const res = await del(who, t);
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json().error).toBe(code);
    expect(await accountRow(who.id)).toEqual(before);
    expect(await tokenUsed(t)).toBe(false);
    expect((await who.browser.get('/v1/account/me')).statusCode).toBe(200);
  }

  it('trade-open: a trade not closed yet', async () => {
    setNow(START);
    const a = await trader();
    const b = await trader();
    await seedTrade(deps, { sellerId: a.id, buyerId: b.id, poster: 'seller' });
    await refused(a, 'trade-open');
    await refused(b, 'trade-open');
  });

  it('trade-open: a trade in dispute, even with a close time', async () => {
    const a = await trader();
    const b = await trader();
    const code = await closedTrade(a.id, b.id, new Date(now.getTime() - 10 * DAY));
    await deps.db.query(`update trades set state = 'disputed' where code = $1`, [code]);
    await refused(a, 'trade-open');
  });

  it('dispute-open: a dispute not closed (a payout still owed), the trade itself closed', async () => {
    const a = await trader();
    const b = await trader();
    const code = await closedTrade(a.id, b.id, new Date(now.getTime() - 10 * DAY));
    await addDispute(code, 'final');
    await refused(a, 'dispute-open');
    await refused(b, 'dispute-open');
  });

  it('appeal-window: a ruling inside its 48-hour appeal window', async () => {
    const a = await trader();
    const b = await trader();
    const code = await closedTrade(a.id, b.id, new Date(now.getTime() - 10 * DAY));
    // Closed on the dispute row, the appeal window still running: the window alone refuses.
    await addDispute(code, 'closed', { appealEndsAt: new Date(now.getTime() + 47 * HOUR), closedAt: new Date(now.getTime() - HOUR) });
    await refused(b, 'appeal-window');
  });

  it('appeal-window: the trader-visible ruling row alone refuses too', async () => {
    const a = await trader();
    const b = await trader();
    const code = await closedTrade(a.id, b.id, new Date(now.getTime() - 10 * DAY));
    await addDispute(code, 'closed', { closedAt: new Date(now.getTime() - HOUR) });
    await deps.db.query(
      `insert into dispute_rulings (code, seq, round, outcome, reason, evidence, moderator_name, ruled_at, appeal_until)
       values ($1, 1, 1, 'release-to-buyer', 'Reason.', '["The trade chat"]', 'sarah.v', $2, $3)`,
      [code, new Date(now.getTime() - HOUR), new Date(now.getTime() + HOUR)],
    );
    await refused(a, 'appeal-window');
  });

  it('lien: an active lien the account owes, and one owed to it', async () => {
    const a = await trader();
    const b = await trader();
    const code = await closedTrade(a.id, b.id, new Date(now.getTime() - 10 * DAY));
    await insertLien(a.id, b.id, code);
    await refused(a, 'lien');
    await refused(b, 'lien');
  });

  it('lien: a suspended lien (an appeal is open) refuses too; a repaid one does not', async () => {
    const a = await trader();
    const b = await trader();
    const code = await closedTrade(a.id, b.id, new Date(now.getTime() - 40 * DAY));
    await insertLien(a.id, b.id, code, 'suspended');
    await refused(a, 'lien');
    const c = await trader();
    const d = await trader();
    const code2 = await closedTrade(c.id, d.id, new Date(now.getTime() - 40 * DAY));
    await insertLien(c.id, d.id, code2, 'repaid');
    expect(await deleteRefusal(deps.db, c.id, now)).toBeNull();
  });

  it('lien: an unpaid fee, and a moderator freeze', async () => {
    const a = await trader();
    const b = await trader();
    const code = await closedTrade(a.id, b.id, new Date(now.getTime() - 40 * DAY));
    await deps.db.query(`insert into fees_owed (account_id, amount_atomic, from_code, dispute_seq, created_at) values ($1, 1000, $2, 1, $3)`, [a.id, code, now]);
    await refused(a, 'lien');
    const staff = await seedAccount(deps, { loginName: 'freezer01x', kind: 'staff' });
    await deps.db.query(
      `insert into trading_holds (account_id, created_at, kind, dispute_code, dispute_seq, side, reason, placed_by) values ($1, $2, 'freeze', $3, 1, 'buyer', 'no-reply', $4)`,
      [b.id, now, code, staff],
    );
    await refused(b, 'lien');
  });

  it('refund-dispute-window: a refund the buyer may still dispute; the window over, no refusal', async () => {
    const a = await trader();
    const b = await trader();
    const closedAt = new Date(now.getTime() - (TIMERS.disputeAfterRefundHours - 1) * HOUR);
    await closedTrade(a.id, b.id, closedAt, 'refunded');
    await refused(a, 'refund-dispute-window');
    await refused(b, 'refund-dispute-window');
    // The trade machine still takes the buyer's dispute at exactly the limit (now > limit is too late),
    // so the delete refuses at that instant too, and only a millisecond later lets it go.
    const limit = new Date(closedAt.getTime() + TIMERS.disputeAfterRefundHours * HOUR);
    expect(await deleteRefusal(deps.db, a.id, limit)).toBe('refund-dispute-window');
    expect(await deleteRefusal(deps.db, b.id, limit)).toBe('refund-dispute-window');
    expect(await deleteRefusal(deps.db, a.id, new Date(limit.getTime() + 1))).toBeNull();
  });

  it('team-not-empty: a team member, or an open invite', async () => {
    const a = await trader();
    await makeVendor(deps, a.id);
    await deps.db.query(
      `insert into team_members (account_id, display_name, display_key, abilities, invite_expires_at, created_at) values ($1, 'Helper1', 'helper1', '{}', $2, $2)`,
      [a.id, now],
    );
    await refused(a, 'team-not-empty');
  });

  it('every refusal code is an API error code the tests cover', () => {
    expect([...DELETE_REFUSALS].sort()).toEqual(['appeal-window', 'dispute-open', 'lien', 'refund-dispute-window', 'team-not-empty', 'trade-open']);
  });
});

describe('the step-up', () => {
  it('no token: 403 confirm-required; a token for another action: 403 confirm-invalid; nothing deleted', async () => {
    const a = await trader();
    const r1 = await del(a);
    expect(r1.statusCode).toBe(403);
    expect(r1.json()).toMatchObject({ error: 'confirm-required', action: 'delete-account' });
    const other = await issueConfirmToken(deps, { sessionId: await sessionId(a.browser), accountId: a.id, action: { kind: 'become-vendor' }, method: 'pgp' });
    const r2 = await del(a, other);
    expect(r2.statusCode).toBe(403);
    expect(r2.json().error).toBe('confirm-invalid');
    expect((await accountRow(a.id)).closed_reason).toBeNull();
  });

  it('a session whose login waits: 403 weak-session, never staged, token not spent', async () => {
    const a = await trader();
    const t = await token(a);
    await deps.db.query(`update sessions set strength = 'weak-single', onboarding_until = null where id = $1`, [await sessionId(a.browser)]);
    const res = await del(a, t);
    expect(res.statusCode, res.body).toBe(403);
    expect(res.json().error).toBe('weak-session');
    expect(await tokenUsed(t)).toBe(false);
    expect((await deps.db.query('select 1 from hold_changes where account_id = $1', [a.id])).rowCount).toBe(0);
    expect((await accountRow(a.id)).closed_reason).toBeNull();
  });

  it("during the account's hold: 403 recovery-hold", async () => {
    const a = await trader();
    const t = await token(a);
    await deps.db.query(
      `insert into account_holds (account_id, started_at, hold_until, reason, started_methods) values ($1, $2, $3, 'weak-new-device', '{}')`,
      [a.id, now, new Date(now.getTime() + DAY)],
    );
    const res = await del(a, t);
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe('recovery-hold');
    expect(await tokenUsed(t)).toBe(false);
  });

  it('a backup (recovery) session: 403 recovery-session', async () => {
    const id = await seedAccount(deps, { loginName: 'backupdel01x' });
    const { Browser } = await import('./helpers/totp.js');
    const b = new Browser(app);
    expect((await b.post('/t/login', { accountId: id, level: 'recovery' })).statusCode).toBe(200);
    const res = await b.post('/v1/account/delete', { confirmToken: 'x'.repeat(43) });
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe('recovery-session');
  });

  it('a staff account: 403 wrong-account-kind', async () => {
    const s = await trader('staff');
    const res = await s.browser.post('/v1/account/delete', { confirmToken: 'x'.repeat(43) });
    expect(res.statusCode).toBe(403);
  });
});

describe('a delete', () => {
  let a: Who;
  let b: Who;
  let code: string;
  let namedOffer: string;
  let freeOffer: string;
  let oldTag: Buffer;

  beforeAll(async () => {
    setNow(new Date(START.getTime() + 200 * DAY));
    a = await trader();
    b = await trader();
    oldTag = (await accountRow(a.id)).login_tag!;
    // A finished trade (outside every window), reviewed both ways.
    const t = await seedTrade(deps, { sellerId: a.id, buyerId: b.id, poster: 'seller' });
    code = t.code;
    await driveTo(deps, t.trade, 'released');
    namedOffer = (await deps.db.query<{ offer_id: string }>('select offer_id from trades where code = $1', [code])).rows[0]!.offer_id;
    // Everything the account holds.
    const key = await genKey();
    await insertPgpKey(deps.db, deps.config, { accountId: a.id, fingerprint: key.fingerprint, armored: key.publicKey, now });
    await deps.db.query(`insert into wallets (account_id, app, label, address, created_at, usable_from) values ($1, 'cake', 'Main', $2, $3, $3)`, [a.id, fakeAddress(), now]);
    await deps.db.query(`insert into nudge_settings (account_id, enabled) values ($1, true)`, [a.id]);
    await deps.db.query(`insert into account_blocks (account_id, blocked_id, created_at) values ($1, $2, $3), ($2, $1, $3)`, [a.id, b.id, now]);
    expect((await deps.db.query('select 1 from account_traded_totals where account_id = $1', [a.id])).rowCount).toBe(1);
    freeOffer = await insertOffer(deps.db, { accountId: a.id, side: 'sell', methodId: 'ZELLE', currency: 'USD', min: 1000, max: 5000, terms: 'Zelle only.', instructions: 'pay me at a@b.c', at: now });
    await deps.db.query(`update offers set terms = 'Old terms' where id = $1`, [namedOffer]);
    await deps.db.query(`update offer_methods set instructions = 'secret instructions' where offer_id = $1`, [namedOffer]).catch(() => undefined);
    await deps.db.query(`insert into alerts (account_id, kind, detail, created_at) values ($1, 'became-vendor', '{}', $2)`, [a.id, now]);
    // b reviews a (the review about the deleted account stays).
    const rev = await b.browser.post(`/v1/trades/${code}/review`, { neutral: true });
    expect(rev.statusCode, rev.body).toBeLessThan(300);
    const res = await del(a, await token(a));
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ deleted: true });
    expect(String(res.headers['set-cookie'])).toContain('__Host-x2f_session=;');
  });

  it('the old session no longer works and no login method is left', async () => {
    expect((await a.browser.get('/v1/account/me')).statusCode).toBe(401);
    expect(await accountIdByLoginName(deps, a.loginName)).toBeUndefined();
    for (const table of ['sessions', 'passwords', 'totp', 'recovery_codes', 'pgp_keys', 'webauthn_credentials', 'trusted_devices', 'confirm_tokens']) {
      expect((await deps.db.query(`select 1 from ${table} where account_id = $1`, [a.id])).rowCount, table).toBe(0);
    }
  });

  it('every table in DELETED holds no row of the account', async () => {
    for (const [table, columns] of DELETED) {
      const { rowCount } = await deps.db.query(`select 1 from ${table} where ${columns.map((c) => `${c} = $1`).join(' or ')}`, [a.id]);
      expect(rowCount, table).toBe(0);
    }
  });

  it('no row holds either name or the login tag; the tombstone shows "Deleted user"', async () => {
    const row = await accountRow(a.id);
    expect(row).toEqual({ display_name: DELETED_USER_NAME, display_key: `deleted:${a.id}`, closed_reason: 'deleted', login_tag: null });
    const lower = a.displayName.toLowerCase();
    expect((await deps.db.query('select 1 from accounts where display_key = $1 or login_tag = $2', [lower, oldTag])).rowCount).toBe(0);
    expect((await deps.db.query('select 1 from name_keys where key = $1', [lower])).rowCount).toBe(0);
    // The whole database, as text: neither name appears in any row of any table.
    const { rows: tables } = await deps.db.query<{ t: string }>(`select table_name as t from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE'`);
    for (const { t } of tables) {
      const { rowCount } = await deps.db.query(`select 1 from "${t}" x where lower(x::text) like $1 or lower(x::text) like $2`, [`%${lower}%`, `%${a.loginName.toLowerCase()}%`]);
      expect(rowCount, t).toBe(0);
    }
  });

  it('offers: an unnamed one goes; one a trade names is taken down and emptied', async () => {
    expect((await deps.db.query('select 1 from offers where id = $1', [freeOffer])).rowCount).toBe(0);
    const { rows } = await deps.db.query<{ status: string; terms: string }>('select status, terms from offers where id = $1', [namedOffer]);
    expect(rows).toEqual([{ status: 'removed', terms: '' }]);
    const { rows: m } = await deps.db.query<{ instructions: string }>('select instructions from offer_methods where offer_id = $1', [namedOffer]);
    expect(m.every((r) => r.instructions === '')).toBe(true);
  });

  it('what stays: the trade and the review about the account', async () => {
    expect((await deps.db.query('select 1 from trades where code = $1', [code])).rowCount).toBe(1);
    expect((await deps.db.query('select 1 from reviews where subject_id = $1', [a.id])).rowCount).toBe(1);
  });

  it('readers: the profile is gone; the trade, the summary and the pending review show "Deleted user"', async () => {
    expect((await b.browser.get(`/v1/traders/${encodeURIComponent(a.displayName)}`)).statusCode).toBe(404);
    expect((await b.browser.get(`/v1/traders/${encodeURIComponent(DELETED_USER_NAME)}`)).statusCode).toBe(404);
    const view = await b.browser.get(`/v1/trades/${code}`);
    expect(view.statusCode, view.body).toBe(200);
    expect(view.json().counterparty.displayName).toBe(DELETED_USER_NAME);
    expect(view.body).not.toContain(a.displayName);
    expect((await traderSummary(deps.db, a.id, now, null)).displayName).toBe(DELETED_USER_NAME);
  });

  it('a review left about the deleted account afterwards names it "Deleted user" in the pending list', async () => {
    const c = await trader();
    const d = await trader();
    const t = await seedTrade(deps, { sellerId: c.id, buyerId: d.id, poster: 'seller' });
    await driveTo(deps, t.trade, 'released');
    expect((await del(c, await token(c))).statusCode).toBe(200);
    const pending = await d.browser.get('/v1/reviews/pending');
    expect(pending.statusCode).toBe(200);
    expect(pending.json().trades).toEqual([expect.objectContaining({ code: t.code, counterparty: DELETED_USER_NAME })]);
    const rev = await d.browser.post(`/v1/trades/${t.code}/review`, { neutral: true });
    expect(rev.statusCode, rev.body).toBeLessThan(300);
    expect((await deps.db.query('select 1 from reviews where subject_id = $1', [c.id])).rowCount).toBe(1);
    // The deleted account gets no alert for it.
    expect((await deps.db.query('select 1 from alerts where account_id = $1', [c.id])).rowCount).toBe(0);
    // Nor any other alert, from any writer; a live account still gets its own.
    await addAlert(deps.db, c.id, 'became-vendor', {}, now);
    await addAlert(deps.db, d.id, 'became-vendor', {}, now);
    expect((await deps.db.query('select 1 from alerts where account_id = $1', [c.id])).rowCount).toBe(0);
    expect((await deps.db.query(`select 1 from alerts where account_id = $1 and kind = 'became-vendor'`, [d.id])).rowCount).toBe(1);
  });

  it('a second delete of the same account finds no session', async () => {
    expect((await del(a, 'x'.repeat(43))).statusCode).toBe(401);
  });
});

describe('burned names at sign-up', () => {
  it("a deleted account's display name and login name can never be registered again, even years later", async () => {
    setNow(new Date(START.getTime() + 300 * DAY));
    const a = await trader();
    expect((await del(a, await token(a))).statusCode).toBe(200);
    // Ten years later (fake clock): nothing in burned_names has a date.
    setNow(new Date(START.getTime() + 3650 * DAY));
    const display = a.displayName.toLowerCase();
    const login = a.loginName.toLowerCase();
    const attempt = async (displayName: string, loginKey: string): Promise<string> => {
      try {
        await withTx(deps.db, async (c) => {
          await assertDisplayNameFree(c, { displayName, displayKey: displayName.toLowerCase(), loginKey }, deps.config);
          await createAccount(c, deps.config, {
            displayName, displayKey: displayName.toLowerCase(), loginKey, kind: 'trader', termsVersion: deps.config.termsVersion, termsSignature: null, now,
          });
        });
        return 'created';
      } catch (e) {
        if (e instanceof ApiError) return e.code;
        throw e;
      }
    };
    // The old display name, as a display name (early) and as a login name (at the end).
    expect(await attempt(a.displayName, 'freshlogin01x')).toBe('display-name-taken');
    expect(await attempt('Freshdisp01x', display)).toBe('names-unavailable');
    // The old login name, as a login name and as a display name.
    expect(await attempt('Freshdisp02x', login)).toBe('names-unavailable');
    // As a display name it is refused only at the end, generically: the early answer never says a
    // private login name existed.
    expect(await attempt(a.loginName, 'freshlogin03x')).toBe('names-unavailable');
    // The live tick at sign-up says taken too.
    const { Browser } = await import('./helpers/totp.js');
    const visitor = new Browser(app);
    const tick = await visitor.post('/v1/register/name-check', { loginName: a.loginName });
    expect(tick.statusCode, tick.body).toBe(200);
    expect(tick.json()).toEqual({ available: false });
    expect((await visitor.post('/v1/register/name-check', { loginName: 'freshlogin05x' })).json()).toEqual({ available: true });
    // A fresh pair still registers.
    expect(await attempt('Freshdisp04x', 'freshlogin04x')).toBe('created');
    // Burned forever: the rows can't be removed.
    await expect(deps.db.query('delete from burned_names')).rejects.toThrow(/kept forever/);
  });

  it('burned_names holds only tags: no account id, no date, no name', async () => {
    const { rows } = await deps.db.query<{ column_name: string }>(`select column_name from information_schema.columns where table_name = 'burned_names' order by 1`);
    expect(rows.map((r) => r.column_name)).toEqual(['kind', 'name_hash', 'tag_key_id']);
    const key = deps.config.loginNameKeys.keys.get(deps.config.loginNameKeys.current)!;
    expect(loginTag(key, 'x')).toHaveLength(32);
  });
});

describe("a deleted account's trade", () => {
  it('is still purged on its own date, not earlier, and adds nothing to the deleted totals', async () => {
    const t0 = new Date(START.getTime() + 400 * DAY);
    setNow(new Date(t0.getTime() - DAY));
    const a = await trader();
    const b = await trader();
    const t = await seedTrade(deps, { sellerId: a.id, buyerId: b.id, poster: 'seller' });
    await driveTo(deps, t.trade, 'released');
    await deps.db.query('update trades set closed_at = $2 where code = $1', [t.code, t0]);
    setNow(new Date(t0.getTime() + 3 * DAY));
    expect((await a.browser.post('/t/login', { accountId: a.id })).statusCode).toBe(200);
    expect((await del(a, await token(a))).statusCode).toBe(200);
    await purgeTrades(deps.db, new Date(t0.getTime() + TRADE_KEEP_DAYS * DAY));
    expect((await deps.db.query('select 1 from trades where code = $1', [t.code])).rowCount).toBe(1);
    await purgeTrades(deps.db, new Date(t0.getTime() + TRADE_KEEP_DAYS * DAY + 1));
    expect((await deps.db.query('select 1 from trades where code = $1', [t.code])).rowCount).toBe(0);
    expect((await deps.db.query('select 1 from account_traded_totals where account_id = $1', [a.id])).rowCount).toBe(0);
    // The live counterparty's totals did get the trade.
    expect((await deps.db.query<{ n: number }>('select purged_completed as n from account_traded_totals where account_id = $1', [b.id])).rows[0]?.n).toBe(1);
  });
});

describe('after a delete, against the plan\'s locks', () => {
  it('a dispute action on a kept trade of the deleted account writes no totals row for it', async () => {
    setNow(new Date(START.getTime() + 800 * DAY));
    const a = await trader();
    const b = await trader();
    const code = await closedTrade(a.id, b.id, new Date(now.getTime() - 10 * DAY));
    await addDispute(code, 'closed', { appealEndsAt: new Date(now.getTime() - 5 * DAY), closedAt: new Date(now.getTime() - 5 * DAY) });
    await deps.db.query('delete from account_traded_totals where account_id = any($1::uuid[])', [[a.id, b.id]]);
    expect((await del(a, await token(a))).statusCode).toBe(200);
    // withDispute locks both parties' totals rows (lockPartyTotals), creating an empty one where
    // there is none: the deleted account's is skipped (950), the live party's is still made.
    await withDispute(deps, { code }, async (d) => d);
    expect((await deps.db.query('select 1 from account_traded_totals where account_id = $1', [a.id])).rowCount).toBe(0);
    expect((await deps.db.query('select 1 from account_traded_totals where account_id = $1', [b.id])).rowCount).toBe(1);
  });

  it('a dispute opened on a refund at the edge of its window, racing the delete: the delete waits on the trade and refuses', async () => {
    setNow(new Date(START.getTime() + 900 * DAY));
    const a = await trader();
    const b = await trader();
    // The refund's dispute window ends exactly now.
    const code = await closedTrade(a.id, b.id, new Date(now.getTime() - TIMERS.disputeAfterRefundHours * HOUR), 'refunded');
    const t = await token(a);
    // The buyer's dispute, accepted at the limit (the machine's `now > limit` is too late), holds the
    // trade row and has not committed yet: trade events lock the trade row first.
    const client = await (deps.db as unknown as { connect(): Promise<import('pg').PoolClient> }).connect();
    try {
      await client.query('begin');
      await client.query('select 1 from trades where code = $1 for update', [code]);
      await client.query(`update trades set state = 'disputed', dispute_by = 'buyer', dispute_at = $2 where code = $1`, [code, now]);
      // A millisecond later, past the window, the seller deletes.
      setNow(new Date(now.getTime() + 1));
      const pending = del(a, t);
      await new Promise((r) => setTimeout(r, 400));
      await client.query('commit');
      const res = await pending;
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json().error).toBe('trade-open');
    } finally {
      client.release();
    }
    expect((await accountRow(a.id)).closed_reason).toBeNull();
    expect(await tokenUsed(t)).toBe(false);
  });
});

describe('the schema', () => {
  it('every table with a foreign key to accounts is deleted, kept with a reason, or handled by name', async () => {
    const { rows } = await deps.db.query<{ t: string }>(
      `select distinct c.conrelid::regclass::text as t from pg_constraint c where c.contype = 'f' and c.confrelid = 'accounts'::regclass`,
    );
    const known = new Set([...DELETED.map(([t]) => t), ...Object.keys(KEPT_TABLES)]);
    expect(rows.map((r) => r.t).filter((t) => !known.has(t)).sort()).toEqual([]);
  });
});
