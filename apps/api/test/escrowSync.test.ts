import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Deps } from '../src/app.js';
import { issueConfirmToken } from '../src/auth/confirm.js';
import { sealKey } from '../src/auth/pgp.js';
import { ESCROW_SYNC_ROUTES } from '../src/escrowSync/routes.js';
import { ESCROW_COPY_KEEP_AFTER_CLOSE_MS, purgeEscrowBlobs } from '../src/escrowSync/store.js';
import { rolesToAbilities, sortAbilities } from '../src/team/abilities.js';
import { addUnusedKeys, makeVendor, seedAccount } from './helpers/accounts.js';
import { testDb } from './helpers/db.js';
import { Browser, ORIGIN } from './helpers/totp.js';
import { driveTo, seedTrade } from './helpers/trades.js';
import { tradeApp } from './helpers/tradeApp.js';

// Escrow-key sync (migration 864, escrowSync/routes.ts): the API keeps ciphertext only, for the
// account holder and the members the holder assigned ("Hold trade keys"). Real Postgres, one
// database for the file (helpers/db.ts copies the template per file).

let app: FastifyInstance;
let deps: Deps;
let trader: Awaited<ReturnType<typeof tradeApp>>['trader'];
let n = 0;

beforeAll(async () => {
  ({ app, deps, trader } = await tradeApp({}, { db: await testDb({ max: 4 }) }));
});
afterAll(async () => {
  await app.close();
  await deps.db.end();
});

type Who = Awaited<ReturnType<typeof trader>>;
const b64 = (len: number): string => randomBytes(len).toString('base64url');
const hexKey = (): string => randomBytes(32).toString('hex');
const err = (r: { statusCode: number; json(): unknown }) => ({ status: r.statusCode, error: (r.json() as { error: string }).error });

async function team(): Promise<Who> {
  const t = await trader();
  await makeVendor(deps, t.id);
  return t;
}

async function member(teamId: string, abilities: string[]): Promise<{ id: string; browser: Browser }> {
  const name = `Keyholder${String(++n).padStart(4, '0')}`;
  const loginId = await seedAccount(deps, { loginName: `klogin${n}x`, tradeTag: `k-${n}-placeholder`, kind: 'member' });
  const now = deps.clock();
  const { rows } = await deps.db.query<{ id: string }>(
    `insert into team_members (account_id, trade_tag, display_key, abilities, invite_expires_at, member_account_id, joined_at, created_at)
     values ($1, $2, $3, $4, $5, $6, $5, $5) returning id`,
    [teamId, name, name.toLowerCase(), abilities, now, loginId],
  );
  const browser = new Browser(app);
  expect((await browser.post('/t/login', { accountId: loginId })).statusCode).toBe(200);
  return { id: rows[0]!.id, browser };
}

const prfUnlock = () => ({ method: 'prf', ref: b64(16), salt: b64(32), envelope: b64(92) });
const pgpUnlock = () => ({ method: 'pgp', ref: 'A'.repeat(40), envelope: b64(400) });

async function register(b: Browser, publicKey = hexKey(), unlocks: unknown[] = [prfUnlock()]): Promise<string> {
  const res = await b.put('/v1/escrow-keys/reader', { publicKey, unlocks });
  expect(res.statusCode, res.body).toBe(200);
  return (res.json() as { id: string }).id;
}

async function tradeOf(seller: Who): Promise<string> {
  const buyer = await trader();
  return (await seedTrade(deps, { sellerId: seller.id, buyerId: buyer.id, poster: 'seller' })).code;
}

describe('escrow-key sync routes', () => {
  it('registers all nine routes', () => {
    for (const r of ESCROW_SYNC_ROUTES) {
      const [method, url] = r.split(' ') as ['GET' | 'PUT' | 'DELETE', string];
      expect(app.hasRoute({ method, url }), r).toBe(true);
    }
  });

  it('the holder stores a copy, reads it back byte for byte, lists it, and deletes it; the API holds only what was posted', async () => {
    const holder = await team();
    const readerId = await register(holder.browser);
    const readers = (await holder.browser.get('/v1/escrow-keys/readers')).json() as { readers: { id: string; memberId: string | null }[] };
    expect(readers.readers).toEqual([expect.objectContaining({ id: readerId, memberId: null })]);
    const code = await tradeOf(holder);
    const ciphertext = b64(500);
    const wrapped = b64(80);
    const put = await holder.browser.put(`/v1/escrow-keys/trades/${code}`, { version: 1, ciphertext, wraps: [{ readerId, wrapped }] });
    expect(put.statusCode, put.body).toBe(200);
    const got = (await holder.browser.get(`/v1/escrow-keys/trades/${code}`)).json() as { ciphertext: string; wrapped: string; version: number };
    expect(got).toMatchObject({ ciphertext, wrapped, version: 1 });
    expect(((await holder.browser.get('/v1/escrow-keys/trades')).json() as { trades: { code: string }[] }).trades.map((t) => t.code)).toEqual([code]);
    // An older or equal version is refused (no rollback by a stale tab).
    expect(err(await holder.browser.put(`/v1/escrow-keys/trades/${code}`, { version: 1, ciphertext, wraps: [{ readerId, wrapped }] }))).toEqual({ status: 409, error: 'stale-version' });
    expect((await holder.browser.put(`/v1/escrow-keys/trades/${code}`, { version: 2, ciphertext: b64(600), wraps: [{ readerId, wrapped }] })).statusCode).toBe(200);
    expect((await holder.browser.delete(`/v1/escrow-keys/trades/${code}`)).statusCode).toBe(204);
    expect((await holder.browser.get(`/v1/escrow-keys/trades/${code}`)).statusCode).toBe(404);
    expect((await holder.browser.delete(`/v1/escrow-keys/trades/${code}`)).statusCode).toBe(204);
  });

  it("only the holder's own trades, always with the holder's own wrap, and only to readers the holder assigned", async () => {
    const holder = await team();
    const readerId = await register(holder.browser);
    const code = await tradeOf(holder);
    // Someone else's trade: 404.
    const other = await team();
    await register(other.browser);
    const theirs = await tradeOf(other);
    expect(err(await holder.browser.put(`/v1/escrow-keys/trades/${theirs}`, { version: 1, ciphertext: b64(100), wraps: [{ readerId, wrapped: b64(80) }] }))).toEqual({ status: 404, error: 'not-found' });
    // A member who registered a reader key but holds no "Hold trade keys" box cannot even register.
    const plain = await member(holder.id, rolesToAbilities(['trades']));
    expect(err(await plain.browser.put('/v1/escrow-keys/reader', { publicKey: hexKey(), unlocks: [prfUnlock()] }))).toEqual({ status: 403, error: 'trade-access-ended' });
    // An unassigned reader (another account's) is refused; so is a copy without the holder's own wrap.
    const otherReader = ((await other.browser.get('/v1/escrow-keys/reader')).json() as { id: string }).id;
    expect(err(await holder.browser.put(`/v1/escrow-keys/trades/${code}`, { version: 1, ciphertext: b64(100), wraps: [{ readerId, wrapped: b64(80) }, { readerId: otherReader, wrapped: b64(80) }] })))
      .toEqual({ status: 400, error: 'reader-not-assigned' });
    const assigned = await member(holder.id, sortAbilities([...rolesToAbilities(['trades']), 'trades-escrow-keys']));
    const memberReader = await register(assigned.browser);
    expect(err(await holder.browser.put(`/v1/escrow-keys/trades/${code}`, { version: 1, ciphertext: b64(100), wraps: [{ readerId: memberReader, wrapped: b64(80) }] })))
      .toEqual({ status: 400, error: 'holder-wrap-missing' });
    // Members never write or delete a copy.
    expect(err(await assigned.browser.put(`/v1/escrow-keys/trades/${code}`, { version: 1, ciphertext: b64(100), wraps: [{ readerId: memberReader, wrapped: b64(80) }] })))
      .toEqual({ status: 403, error: 'owner-only' });
    expect(err(await assigned.browser.delete(`/v1/escrow-keys/trades/${code}`))).toEqual({ status: 403, error: 'owner-only' });
    expect(err(await assigned.browser.get('/v1/escrow-keys/readers'))).toEqual({ status: 403, error: 'owner-only' });
  });

  it('an assigned member reads only its own wrap; unticking the box or removing the member takes the copies away', async () => {
    const holder = await team();
    const holderReader = await register(holder.browser);
    const abilities = sortAbilities([...rolesToAbilities(['trades']), 'trades-escrow-keys']);
    const m = await member(holder.id, abilities);
    const memberReader = await register(m.browser, hexKey(), [prfUnlock(), pgpUnlock()]);
    const readers = (await holder.browser.get('/v1/escrow-keys/readers')).json() as { readers: { id: string; memberId: string | null }[] };
    expect(readers.readers.map((r) => [r.id, r.memberId])).toEqual([[holderReader, null], [memberReader, m.id]]);
    const code = await tradeOf(holder);
    const holderWrap = b64(80);
    const memberWrap = b64(80);
    const ciphertext = b64(300);
    expect((await holder.browser.put(`/v1/escrow-keys/trades/${code}`, { version: 1, ciphertext, wraps: [{ readerId: holderReader, wrapped: holderWrap }, { readerId: memberReader, wrapped: memberWrap }] })).statusCode).toBe(200);
    const got = (await m.browser.get(`/v1/escrow-keys/trades/${code}`)).json() as { ciphertext: string; wrapped: string };
    expect(got).toMatchObject({ ciphertext, wrapped: memberWrap });
    expect(JSON.stringify(got)).not.toContain(holderWrap);
    const mine = (await m.browser.get('/v1/escrow-keys/reader')).json() as { unlocks: { method: string }[] };
    expect(mine.unlocks.map((u) => u.method)).toEqual(['prf', 'pgp']);

    // Unticking "Hold trade keys" (the lead's confirmed PATCH) deletes the member's wraps and refuses the read.
    const { rows } = await deps.db.query<{ id: string }>("select id from sessions where account_id = $1 and member_id is null and revoked_at is null order by created_at desc limit 1", [holder.id]);
    const without = rolesToAbilities(['trades']);
    const confirmToken = await issueConfirmToken(deps, { sessionId: rows[0]!.id, accountId: holder.id, action: { kind: 'team-abilities', memberId: m.id, abilities: without.join(',') }, method: 'passkey' });
    const patched = await holder.browser.patch(`/v1/team/members/${m.id}`, { abilities: without, confirmToken });
    expect(patched.statusCode, patched.body).toBe(200);
    expect(err(await m.browser.get(`/v1/escrow-keys/trades/${code}`))).toEqual({ status: 403, error: 'trade-access-ended' });
    const left = await deps.db.query('select reader_id from escrow_blob_wraps where account_id = $1 and trade_code = $2', [holder.id, code]);
    expect(left.rows).toEqual([{ reader_id: holderReader }]);
    // No longer a reader the holder may seal to.
    expect(err(await holder.browser.put(`/v1/escrow-keys/trades/${code}`, { version: 2, ciphertext, wraps: [{ readerId: holderReader, wrapped: holderWrap }, { readerId: memberReader, wrapped: memberWrap }] })))
      .toEqual({ status: 400, error: 'reader-not-assigned' });
  });

  it('a new reader key drops what was sealed to the old one', async () => {
    const holder = await team();
    const id = await register(holder.browser);
    const code = await tradeOf(holder);
    expect((await holder.browser.put(`/v1/escrow-keys/trades/${code}`, { version: 1, ciphertext: b64(100), wraps: [{ readerId: id, wrapped: b64(80) }] })).statusCode).toBe(200);
    expect(await register(holder.browser)).toBe(id);
    expect((await holder.browser.get(`/v1/escrow-keys/trades/${code}`)).statusCode).toBe(404);
  });

  it('an authenticator (TOTP) code, a password or any other way never unlocks: only prf and pgp', async () => {
    const holder = await team();
    for (const method of ['totp', 'password', 'recovery-code', 'sms']) {
      expect(err(await holder.browser.put('/v1/escrow-keys/reader', { publicKey: hexKey(), unlocks: [{ method, ref: 'x', envelope: b64(64) }] }))).toEqual({ status: 400, error: 'unlock-method-not-allowed' });
    }
    // The database refuses one too, whatever wrote it.
    const id = await register(holder.browser);
    await expect(deps.db.query("insert into escrow_reader_unlocks (reader_id, method, ref, envelope, created_at, position) values ($1, 'totp', 'x', $2, now(), 5)", [id, randomBytes(64)])).rejects.toThrow();
    // A prf unlock needs its salt; a pgp one has none.
    expect(err(await holder.browser.put('/v1/escrow-keys/reader', { publicKey: hexKey(), unlocks: [{ method: 'prf', ref: 'x', envelope: b64(64) }] }))).toEqual({ status: 400, error: 'bad-request' });
    expect(err(await holder.browser.put('/v1/escrow-keys/reader', { publicKey: hexKey(), unlocks: [{ method: 'pgp', ref: 'x', salt: b64(32), envelope: b64(64) }] }))).toEqual({ status: 400, error: 'bad-request' });
  });

  it('retention deletes a copy whose trade closed longer ago than the device keeps it, or is gone', async () => {
    const holder = await team();
    const readerId = await register(holder.browser);
    const open = await tradeOf(holder);
    const closed = await tradeOf(holder);
    for (const code of [open, closed]) {
      expect((await holder.browser.put(`/v1/escrow-keys/trades/${code}`, { version: 1, ciphertext: b64(100), wraps: [{ readerId, wrapped: b64(80) }] })).statusCode).toBe(200);
    }
    const now = deps.clock();
    await deps.db.query('update trades set closed_at = $2 where code = $1', [closed, new Date(now.getTime() - ESCROW_COPY_KEEP_AFTER_CLOSE_MS - 1000)]);
    await deps.db.query("insert into escrow_blobs (account_id, trade_code, ciphertext, version, updated_at) values ($1, 'GONE-TRADE', $2, 1, now())", [holder.id, randomBytes(64)]);
    await purgeEscrowBlobs.run(deps.db, now);
    const { rows } = await deps.db.query<{ trade_code: string }>('select trade_code from escrow_blobs where account_id = $1', [holder.id]);
    expect(rows.map((r) => r.trade_code)).toEqual([open]);
  });

  it("unlock-methods lists the person's own passkeys, security keys and PGP public keys, never an authenticator app", async () => {
    const holder = await team();
    await addUnusedKeys(deps, holder.id);
    const fingerprint = randomBytes(20).toString('hex');
    const armored = '-----BEGIN PGP PUBLIC KEY BLOCK-----\n\nplaceholder\n-----END PGP PUBLIC KEY BLOCK-----\n';
    await deps.db.query('insert into pgp_keys (account_id, fingerprint, armored_enc, created_at) values ($1, $2, $3, $4)', [holder.id, fingerprint, sealKey(deps.config, armored, fingerprint), deps.clock()]);
    const res = await holder.browser.get('/v1/escrow-keys/unlock-methods');
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json() as { keys: { kind: string; label: string; credentialId: string }[]; pgp: { fingerprint: string; label: string; publicKey: string }[] };
    const { rows } = await deps.db.query<{ kind: string; credential_id: Buffer }>('select kind, credential_id from webauthn_credentials where account_id = $1 order by created_at, id', [holder.id]);
    expect(body.keys.map((k) => [k.kind, k.credentialId]).sort()).toEqual(rows.map((r) => [r.kind, r.credential_id.toString('base64url')]).sort());
    expect(body.pgp).toEqual([{ fingerprint: fingerprint.toUpperCase(), label: fingerprint.slice(-16), publicKey: armored }]);
    expect(Object.keys(body).sort()).toEqual(['keys', 'pgp']);
    // A member's are their own login's; a member without "Hold trade keys" is refused.
    const plain = await member(holder.id, rolesToAbilities(['trades']));
    expect(err(await plain.browser.get('/v1/escrow-keys/unlock-methods'))).toEqual({ status: 403, error: 'trade-access-ended' });
    const assigned = await member(holder.id, sortAbilities([...rolesToAbilities(['trades']), 'trades-escrow-keys']));
    const theirs = (await assigned.browser.get('/v1/escrow-keys/unlock-methods')).json() as { keys: unknown[]; pgp: unknown[] };
    expect(theirs.pgp).toEqual([]);
    expect(JSON.stringify(theirs)).not.toContain(fingerprint.toUpperCase());
  });

  // Owner Jess, 2 Dec 2026: when the lead takes a member's trade access away, the member loses
  // access to ALL trades at once, including ones they already opened (migration 970).
  describe('revoking trade access ends it on every trade at once (owner 2 Dec 2026)', () => {
    const keysBoxes = sortAbilities(['trades-see-active', 'trades-escrow-keys', 'trades-fund', 'trades-release', 'trades-upload-proof', 'trades-mark-paid']);

    async function holderSession(holder: Who): Promise<string> {
      const { rows } = await deps.db.query<{ id: string }>('select id from sessions where account_id = $1 and member_id is null and revoked_at is null order by created_at desc limit 1', [holder.id]);
      return rows[0]!.id;
    }
    async function setBoxes(holder: Who, memberId: string, abilities: string[]): Promise<void> {
      const confirmToken = await issueConfirmToken(deps, { sessionId: await holderSession(holder), accountId: holder.id, action: { kind: 'team-abilities', memberId, abilities: abilities.join(',') }, method: 'passkey' });
      const r = await holder.browser.patch(`/v1/team/members/${memberId}`, { abilities, confirmToken });
      expect(r.statusCode, r.body).toBe(200);
    }
    async function removeMember(holder: Who, memberId: string): Promise<void> {
      const confirmToken = await issueConfirmToken(deps, { sessionId: await holderSession(holder), accountId: holder.id, action: { kind: 'team-remove', memberId }, method: 'passkey' });
      const r = await app.inject({ method: 'DELETE', url: `/v1/team/members/${memberId}`, headers: { origin: ORIGIN }, cookies: holder.browser.cookies, payload: { confirmToken } });
      expect(r.statusCode, r.body).toBe(204);
    }
    /** A holder with two trades, each sealed to the holder and the member (who has read both already). */
    async function setUp(abilities = keysBoxes) {
      const holder = await team();
      const holderReader = await register(holder.browser);
      const m = await member(holder.id, abilities);
      const memberReader = await register(m.browser);
      const buyer = await trader();
      const sell = await seedTrade(deps, { sellerId: holder.id, buyerId: buyer.id, poster: 'seller' });
      const seller = await trader();
      const buy = await seedTrade(deps, { sellerId: seller.id, buyerId: holder.id, poster: 'seller' });
      for (const code of [sell.code, buy.code]) {
        const put = await holder.browser.put(`/v1/escrow-keys/trades/${code}`, { version: 1, ciphertext: b64(200), wraps: [{ readerId: holderReader, wrapped: b64(80) }, { readerId: memberReader, wrapped: b64(80) }] });
        expect(put.statusCode, put.body).toBe(200);
        // The member opened both before the revoke.
        expect((await m.browser.get(`/v1/escrow-keys/trades/${code}`)).statusCode).toBe(200);
      }
      expect((await holder.browser.get('/v1/escrow-keys/reseal')).json()).toEqual({ codes: [] });
      return { holder, holderReader, m, memberReader, sell, buy };
    }
    const memberWraps = async (memberReader: string) =>
      (await deps.db.query('select trade_code from escrow_blob_wraps where reader_id = $1', [memberReader])).rows.length;
    /** Every member route that needs trade access, in the same (still live) member session. */
    const tradeAccessRoutes = (m: { browser: Browser }, sell: string, buy: string) => [
      () => m.browser.get('/v1/escrow-keys/reader'),
      () => m.browser.put('/v1/escrow-keys/reader', { publicKey: hexKey(), unlocks: [prfUnlock()] }),
      () => m.browser.get('/v1/escrow-keys/trades'),
      () => m.browser.get(`/v1/escrow-keys/trades/${sell}`),
      () => m.browser.get(`/v1/escrow-keys/trades/${buy}`),
      () => m.browser.get('/v1/escrow-keys/unlock-methods'),
      () => m.browser.post(`/v1/trades/${sell}/events`, { type: 'fund-started', confirmToken: 'x' }),
      () => m.browser.post(`/v1/trades/${sell}/events`, { type: 'release-started', confirmToken: 'x' }),
      () => m.browser.post(`/v1/trades/${buy}/events`, { type: 'mark-paid', fiatCents: '100' }),
      () => app.inject({ method: 'PUT', url: `/v1/trades/${buy}/proofs/${'a'.repeat(32)}?kind=proof`, headers: { origin: ORIGIN, 'content-type': 'application/octet-stream' }, cookies: m.browser.cookies, payload: randomBytes(64) }),
    ];

    it("unticking Hold trade keys (and the boxes that need it) refuses every route at once, mid-session, deletes the member's keys on every trade, and flags them for reseal", async () => {
      const { holder, m, memberReader, sell, buy } = await setUp();
      await driveTo(deps, sell.trade, 'funding');
      expect(await memberWraps(memberReader)).toBe(2);
      // The lead keeps only See active trades: the same member session, no new login.
      await setBoxes(holder, m.id, ['trades-see-active']);
      expect(await memberWraps(memberReader)).toBe(0);
      for (const call of tradeAccessRoutes(m, sell.code, buy.code)) expect(err(await call())).toEqual({ status: 403, error: 'trade-access-ended' });
      // The trade itself is still readable with See active trades (the room shows it plainly).
      expect((await m.browser.get(`/v1/trades/${sell.code}`)).statusCode).toBe(200);
      // Both copies must be sealed again under a new key; a write clears each.
      expect(((await holder.browser.get('/v1/escrow-keys/reseal')).json() as { codes: string[] }).codes.sort()).toEqual([sell.code, buy.code].sort());
      expect(err(await m.browser.get('/v1/escrow-keys/reseal'))).toEqual({ status: 403, error: 'owner-only' });
      const holderReader = ((await holder.browser.get('/v1/escrow-keys/reader')).json() as { id: string }).id;
      expect(err(await holder.browser.put(`/v1/escrow-keys/trades/${sell.code}`, { version: 2, ciphertext: b64(200), wraps: [{ readerId: holderReader, wrapped: b64(80) }, { readerId: memberReader, wrapped: b64(80) }] })))
        .toEqual({ status: 400, error: 'reader-not-assigned' });
      expect((await holder.browser.put(`/v1/escrow-keys/trades/${sell.code}`, { version: 2, ciphertext: b64(200), wraps: [{ readerId: holderReader, wrapped: b64(80) }] })).statusCode).toBe(200);
      expect((await holder.browser.get('/v1/escrow-keys/reseal')).json()).toEqual({ codes: [buy.code] });
    });

    it('taking one member trade step away refuses that step on every trade, including one the member already started', async () => {
      const { holder, m, sell, buy } = await setUp();
      await driveTo(deps, sell.trade, 'funding');
      // Keys stay; the four steps go.
      await setBoxes(holder, m.id, ['trades-see-active', 'trades-escrow-keys']);
      const steps = tradeAccessRoutes(m, sell.code, buy.code).slice(6);
      for (const call of steps) expect(err(await call())).toEqual({ status: 403, error: 'trade-access-ended' });
      // Hold trade keys alone still reads the copies (no reseal: nothing was unsealed).
      expect((await m.browser.get(`/v1/escrow-keys/trades/${sell.code}`)).statusCode).toBe(200);
      expect((await holder.browser.get('/v1/escrow-keys/reseal')).json()).toEqual({ codes: [] });
    });

    it("removing the member ends the session at once, deletes their keys and reader on every trade, and flags the copies", async () => {
      const { holder, m, memberReader, sell, buy } = await setUp();
      await removeMember(holder, m.id);
      for (const call of tradeAccessRoutes(m, sell.code, buy.code)) expect((await call()).statusCode).toBe(401);
      expect(await memberWraps(memberReader)).toBe(0);
      expect((await deps.db.query('select 1 from escrow_readers where id = $1', [memberReader])).rows).toEqual([]);
      expect(((await holder.browser.get('/v1/escrow-keys/reseal')).json() as { codes: string[] }).codes.sort()).toEqual([sell.code, buy.code].sort());
    });

    it("a member's disabled login (suspended) is refused at once and their keys go in the same write", async () => {
      const { holder, m, memberReader, sell, buy } = await setUp();
      const { rows } = await deps.db.query<{ member_account_id: string }>('select member_account_id from team_members where id = $1', [m.id]);
      await deps.db.query('update accounts set disabled_at = $2 where id = $1', [rows[0]!.member_account_id, deps.clock()]);
      for (const call of tradeAccessRoutes(m, sell.code, buy.code)) expect(err(await call())).toEqual({ status: 403, error: 'account-disabled' });
      expect(await memberWraps(memberReader)).toBe(0);
      expect(((await holder.browser.get('/v1/escrow-keys/reseal')).json() as { codes: string[] }).codes.sort()).toEqual([sell.code, buy.code].sort());
    });

    it('any write path revokes: a direct boxes update drops the wraps in its own transaction, and a rollback keeps them', async () => {
      const { m, memberReader } = await setUp();
      const c = await deps.db.connect();
      try {
        await c.query('begin');
        await c.query("update team_members set abilities = array['trades-see-active'] where id = $1", [m.id]);
        expect((await c.query('select 1 from escrow_blob_wraps where reader_id = $1', [memberReader])).rows).toEqual([]);
        await c.query('rollback');
      } finally {
        c.release();
      }
      expect(await memberWraps(memberReader)).toBe(2);
      // Other changes (a box that is not Hold trade keys) leave them alone.
      await deps.db.query('update team_members set abilities = $2 where id = $1', [m.id, keysBoxes.filter((a) => a !== 'trades-mark-paid')]);
      expect(await memberWraps(memberReader)).toBe(2);
    });
  });
});
