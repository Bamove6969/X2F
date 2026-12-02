// Plan 6 Task 18 (spec 6.4): the escrow-key backup routes. The API stores the trader's armored
// ciphertext per trade and side, participants only (the side from the session), at most 64 KiB,
// each write newer than the last; it serves the account's own PGP public keys to encrypt to; the
// backup goes with its trade in the retention purge; and nothing of it reaches the logs.
import type { FastifyInstance } from 'fastify';
import * as openpgp from 'openpgp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Deps } from '../src/app.js';
import { insertPgpKey } from '../src/auth/pgp.js';
import { purgeTrades } from '../src/retention/tradePurge.js';
import { ESCROW_BACKUP_MAX_BYTES } from '../src/trades/backupRoutes.js';
import { seedAccount } from './helpers/accounts.js';
import { testApp } from './helpers/app.js';
import { genKey, KEY_DATE } from './helpers/pgpKeys.js';
import { markStatsCollected } from './helpers/stats.js';
import { Browser, addTestLogin } from './helpers/totp.js';
import { seedTrade } from './helpers/trades.js';

let app: FastifyInstance;
let deps: Deps;
let logs: string[];
let n = 0;

const DAY = 86_400_000;
const START = new Date('2026-10-17T12:00:00Z');

beforeAll(async () => {
  ({ app, deps, logs } = await testApp());
  addTestLogin(app, deps);
  await markStatsCollected(deps.db);
});

afterAll(async () => {
  await app.close();
});

async function trader(level: 'full' | 'recovery' = 'full'): Promise<{ id: string; b: Browser }> {
  const id = await seedAccount(deps, { loginName: `ebk${String(++n).padStart(4, '0')}` });
  const b = new Browser(app);
  expect((await b.post('/t/login', { accountId: id, level })).statusCode).toBe(200);
  return { id, b };
}

async function tradeOf(): Promise<{ code: string; buyer: { id: string; b: Browser }; seller: { id: string; b: Browser } }> {
  const buyer = await trader();
  const seller = await trader();
  const { code } = await seedTrade(deps, { sellerId: seller.id, buyerId: buyer.id, poster: 'seller' });
  return { code, buyer, seller };
}

/** A real PGP message (the API only checks the armor; the device encrypts). */
async function armoredMessage(text = 'x2f test backup'): Promise<string> {
  const k = await genKey();
  const encryptionKeys = await openpgp.readKey({ armoredKey: k.publicKey });
  // Trimmed, as the API stores it.
  return (await openpgp.encrypt({ message: await openpgp.createMessage({ text }), encryptionKeys, format: 'armored' })).trim();
}

const path = (code: string) => `/v1/trades/${code}/escrow-backup`;

describe('PUT and GET /v1/trades/:code/escrow-backup', () => {
  it('stores each side its own backup; GET answers the caller\'s side only, 204 before any', async () => {
    const t = await tradeOf();
    expect((await t.buyer.b.get(path(t.code))).statusCode).toBe(204);
    const mine = await armoredMessage('buyer');
    const theirs = await armoredMessage('seller');
    expect((await t.buyer.b.put(path(t.code), { armored: mine, version: 1 })).statusCode).toBe(204);
    expect((await t.seller.b.put(path(t.code), { armored: theirs, version: 5 })).statusCode).toBe(204);
    const got = await t.buyer.b.get(path(t.code));
    expect(got.statusCode).toBe(200);
    expect(got.json()).toEqual({ armored: mine, version: 1 });
    expect((await t.seller.b.get(path(t.code))).json()).toEqual({ armored: theirs, version: 5 });
    // The side is the session's: the row is keyed by role, never by anything in the body.
    const { rows } = await deps.db.query<{ role: string }>('select role from escrow_backups where code = $1 order by role', [t.code]);
    expect(rows.map((r) => r.role)).toEqual(['buyer', 'seller']);
  });

  it('a non-participant gets 404 for both, as for an unknown trade; a logged-out caller 401', async () => {
    const t = await tradeOf();
    await t.buyer.b.put(path(t.code), { armored: await armoredMessage(), version: 1 });
    const stranger = await trader();
    expect((await stranger.b.get(path(t.code))).statusCode).toBe(404);
    expect((await stranger.b.put(path(t.code), { armored: await armoredMessage(), version: 2 })).statusCode).toBe(404);
    expect((await stranger.b.get(path('ZZZZ-ZZZZ-ZZZZ'))).statusCode).toBe(404);
    expect((await new Browser(app).get(path(t.code))).statusCode).toBe(401);
    expect((await t.buyer.b.get(path(t.code))).json().version).toBe(1);
  });

  it('an older or equal version is 409 backup-version-stale and keeps the stored one', async () => {
    const t = await tradeOf();
    const first = await armoredMessage('first');
    expect((await t.buyer.b.put(path(t.code), { armored: first, version: 10 })).statusCode).toBe(204);
    for (const version of [10, 9]) {
      const res = await t.buyer.b.put(path(t.code), { armored: await armoredMessage('older'), version });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({ error: 'backup-version-stale' });
    }
    expect((await t.buyer.b.get(path(t.code))).json()).toEqual({ armored: first, version: 10 });
    const later = await armoredMessage('later');
    expect((await t.buyer.b.put(path(t.code), { armored: later, version: 11 })).statusCode).toBe(204);
    expect((await t.buyer.b.get(path(t.code))).json()).toEqual({ armored: later, version: 11 });
  });

  it('over 64 KiB is 413; exactly 64 KiB is stored', async () => {
    const t = await tradeOf();
    const head = '-----BEGIN PGP MESSAGE-----\n\n';
    const tail = '\n-----END PGP MESSAGE-----\n';
    const fill = (size: number) => head + 'A'.repeat(size - head.length - tail.length) + tail;
    const over = await t.buyer.b.put(path(t.code), { armored: fill(ESCROW_BACKUP_MAX_BYTES + 1), version: 1 });
    expect(over.statusCode).toBe(413);
    expect(over.json()).toEqual({ error: 'backup-too-large' });
    // Far over: Fastify's body limit answers 413 before the route runs.
    expect((await t.buyer.b.put(path(t.code), { armored: fill(4 * ESCROW_BACKUP_MAX_BYTES), version: 1 })).statusCode).toBe(413);
    expect((await t.buyer.b.get(path(t.code))).statusCode).toBe(204);
    expect((await t.buyer.b.put(path(t.code), { armored: fill(ESCROW_BACKUP_MAX_BYTES), version: 1 })).statusCode).toBe(204);
  });

  it('refuses anything but { armored: a PGP message, version: a positive integer }', async () => {
    const t = await tradeOf();
    const armored = await armoredMessage();
    for (const body of [
      {},
      { armored },
      { armored, version: 0 },
      { armored, version: 1.5 },
      { armored, version: '2' },
      { armored, version: 2, role: 'seller' },
      { armored: 'plain text, not a PGP message', version: 2 },
      { armored: '-----BEGIN PGP PUBLIC KEY BLOCK-----\n\nAA\n-----END PGP PUBLIC KEY BLOCK-----', version: 2 },
    ]) {
      expect((await t.buyer.b.put(path(t.code), body)).statusCode, JSON.stringify(Object.keys(body))).toBe(400);
    }
    expect((await t.buyer.b.get(path(t.code))).statusCode).toBe(204);
  });

  it('works from a backup (recovery) session: a lost device is when a trader logs in that way', async () => {
    const buyer = await trader('recovery');
    const seller = await trader();
    const { code } = await seedTrade(deps, { sellerId: seller.id, buyerId: buyer.id, poster: 'seller' });
    const armored = await armoredMessage();
    expect((await buyer.b.put(path(code), { armored, version: 3 })).statusCode).toBe(204);
    expect((await buyer.b.get(path(code))).json()).toEqual({ armored, version: 3 });
  });

  it('stores the armor trimmed, without the white space around it', async () => {
    const t = await tradeOf();
    const armored = await armoredMessage();
    expect((await t.buyer.b.put(path(t.code), { armored: `\n  ${armored}\n\n`, version: 1 })).statusCode).toBe(204);
    expect((await t.buyer.b.get(path(t.code))).json()).toEqual({ armored, version: 1 });
  });

  it('works for an account on hold: open trades may be finished then (R42)', async () => {
    const t = await tradeOf();
    await deps.db.query(
      `insert into account_holds (account_id, started_at, hold_until, reason, pending_change, started_methods, started_by)
       values ($1, $2, $3, 'weak-new-device', null, '{}', null)`,
      [t.buyer.id, deps.clock(), new Date(deps.clock().getTime() + DAY)],
    );
    const armored = await armoredMessage();
    expect((await t.buyer.b.put(path(t.code), { armored, version: 4 })).statusCode).toBe(204);
    expect((await t.buyer.b.get(path(t.code))).json()).toEqual({ armored, version: 4 });
    expect((await t.buyer.b.get('/v1/account/escrow-backup-key')).statusCode).toBe(200);
  });

  it('a team member gets 403 owner-only on every backup route: only the owner\'s device holds the escrow key (R44)', async () => {
    const t = await tradeOf();
    const loginId = await seedAccount(deps, { loginName: `ebkm${String(++n).padStart(4, '0')}`, kind: 'member' });
    const name = `EbkMember${n}`;
    await deps.db.query(
      `insert into team_members (account_id, display_name, display_key, abilities, invite_expires_at, member_account_id, joined_at, created_at)
       values ($1, $2, $3, $4, $5, $6, $5, $5)`,
      [t.buyer.id, name, name.toLowerCase(), ['trades-see-active', 'trades-see-history', 'trades-take', 'trades-accept'], deps.clock(), loginId],
    );
    const m = new Browser(app);
    expect((await m.post('/t/login', { accountId: loginId })).statusCode).toBe(200);
    for (const res of [
      await m.put(path(t.code), { armored: await armoredMessage(), version: 1 }),
      await m.get(path(t.code)),
      await m.get('/v1/account/escrow-backup-key'),
    ]) {
      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual({ error: 'owner-only' });
    }
    expect((await t.buyer.b.get(path(t.code))).statusCode).toBe(204);
  });

  it('never writes the ciphertext to the logs', async () => {
    const t = await tradeOf();
    const armored = await armoredMessage('do not log me');
    const body = armored.split('\n').find((l) => l.length > 40)!;
    await t.buyer.b.put(path(t.code), { armored, version: 1 });
    await t.buyer.b.put(path(t.code), { armored, version: 1 }); // 409
    await t.buyer.b.get(path(t.code));
    expect(logs.join('\n')).not.toContain(body);
  });
});

describe('retention', () => {
  it('a backup is deleted with its trade by the retention purge, 30 days after close', async () => {
    const closedAt = new Date(START.getTime() + DAY);
    const t = await tradeOf();
    await t.seller.b.put(path(t.code), { armored: await armoredMessage(), version: 1 });
    await deps.db.query(`update trades set state = 'released', closed_at = $2 where code = $1`, [t.code, closedAt]);
    const count = async () => (await deps.db.query('select 1 from escrow_backups where code = $1', [t.code])).rowCount;
    await purgeTrades(deps.db, new Date(closedAt.getTime() + 30 * DAY));
    expect(await count()).toBe(1);
    await purgeTrades(deps.db, new Date(closedAt.getTime() + 30 * DAY + 1));
    expect(await count()).toBe(0);
    expect((await deps.db.query('select 1 from trades where code = $1', [t.code])).rowCount).toBe(0);
  });
});

describe('GET /v1/account/escrow-backup-key', () => {
  it('answers the account\'s own usable PGP public keys, and none without one', async () => {
    const me = await trader();
    expect((await me.b.get('/v1/account/escrow-backup-key')).json()).toEqual({ keys: [] });
    const key = await genKey();
    await insertPgpKey(deps.db, deps.config, { accountId: me.id, fingerprint: key.fingerprint, armored: key.publicKey, now: KEY_DATE });
    const other = await trader();
    const theirs = await genKey();
    await insertPgpKey(deps.db, deps.config, { accountId: other.id, fingerprint: theirs.fingerprint, armored: theirs.publicKey, now: KEY_DATE });
    const res = await me.b.get('/v1/account/escrow-backup-key');
    expect(res.statusCode).toBe(200);
    const keys = (res.json() as { keys: { fingerprint: string; publicKey: string }[] }).keys;
    expect(keys.map((k) => k.fingerprint)).toEqual([key.fingerprint]);
    // A public key the device can encrypt to, never a private one.
    const read = await openpgp.readKey({ armoredKey: keys[0]!.publicKey });
    expect(read.isPrivate()).toBe(false);
    expect(read.getFingerprint()).toBe(key.fingerprint);
    expect((await new Browser(app).get('/v1/account/escrow-backup-key')).statusCode).toBe(401);
  });
});

