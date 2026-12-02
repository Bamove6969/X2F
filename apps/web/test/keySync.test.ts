import { IDBFactory } from 'fake-indexeddb';
import * as openpgp from 'openpgp';
import { describe, expect, it } from 'vitest';
import {
  KeySyncError, fromB64, newReaderKey, openPgpPaste, openPrfEnvelope, openTrade, pgpEnvelope, pgpEnvelopeText, prfEnvelope,
  SYNC_VERSION_TAG, restoreTrades, sealTrade, toB64, withKeySync, type KeySyncApi, type Reader, type TradeCopy, type UnlockEnvelope,
} from '../src/escrow/keySync.js';
import { encode, openEscrowStore, type EscrowRecord } from '../src/escrow/store.js';
import { sealTo } from '@x2f/protocol';
import { forgetMemberTrades, openMemberCopies, restoreSyncedTrades } from '../src/escrow/memberCopies.js';
import { restoredForRun } from '../src/escrow/backup.js';
import { storeHolds } from '../src/escrow/memberKey.js';
import type { PartyState } from '@x2f/escrow';

// Escrow-key sync (migration 860): the browser's end-to-end wrap and unwrap. The server (here a
// fake API) only ever sees ciphertext; each reader opens only with its own reader secret.

const CODE = 'AAAA-BBBB-CCCC-DDDD';
const MARK = 'party-state-marker-9e1c';

function record(code: string): EscrowRecord {
  return {
    v: 1,
    code,
    role: 'seller',
    identity: { signPublic: 'ab'.repeat(32), boxPublic: 'cd'.repeat(32), signSecret: new Uint8Array(64).fill(7), boxSecret: new Uint8Array(32).fill(8) },
    registered: true,
    attestation: null,
    partyState: { v: 1, session: { v: 1, keys: MARK, cache: 'c' }, guard: { trade: 'x', seen: {} }, seq: 3, step: 'msig.prepare:0', address: null, sent: {}, received: {}, release: null },
    signalGuard: null,
    signalSeq: 1,
    ownAddress: '4SellerRefund',
    theirAddress: null,
    deal: { poster: 'seller', takeAmountAtomic: 1_250_000_000_000n, currency: 'USD', centsPerXmr: 33_000n, maxFiatCents: 50_000n },
    theirDeal: null,
    sizeAtomic: 1_250_000_000_000n,
    paidSeen: false,
    termsAcked: false,
    intent: null,
  } as EscrowRecord;
}

const PASSWORD = 'f0'.repeat(32);
const asText = (b64: string): string => new TextDecoder('latin1').decode(fromB64(b64));

describe('trade copies: seal and open', () => {
  it('each reader opens the copy with its own key; the ciphertext holds none of the secrets in the clear', async () => {
    const holder = await newReaderKey();
    const member = await newReaderKey();
    const readers: Reader[] = [{ id: 'h', publicKey: holder.boxPublic }, { id: 'm', publicKey: member.boxPublic }];
    const copy = await sealTrade(CODE, 5, record(CODE), PASSWORD, readers);
    expect(asText(copy.ciphertext)).not.toContain(MARK);
    expect(asText(copy.ciphertext)).not.toContain(PASSWORD);
    for (const [pair, id] of [[holder, 'h'], [member, 'm']] as const) {
      const wrap = copy.wraps.find((w) => w.readerId === id)!.wrapped;
      expect(fromB64(wrap)).toHaveLength(80);
      const opened = await openTrade(CODE, 5, copy.ciphertext, wrap, pair);
      expect(opened.password).toBe(PASSWORD);
      expect(opened.record.sizeAtomic).toBe(1_250_000_000_000n);
      expect(opened.record.identity.signSecret).toEqual(new Uint8Array(64).fill(7));
      expect((opened.record.partyState as unknown as { session: { keys: string } }).session.keys).toBe(MARK);
    }
  });

  it('refuses another reader, another trade code, another version or a tampered copy', async () => {
    const holder = await newReaderKey();
    const stranger = await newReaderKey();
    const copy = await sealTrade(CODE, 5, record(CODE), PASSWORD, [{ id: 'h', publicKey: holder.boxPublic }]);
    const wrap = copy.wraps[0]!.wrapped;
    await expect(openTrade(CODE, 5, copy.ciphertext, wrap, stranger)).rejects.toThrow(KeySyncError);
    await expect(openTrade('EEEE-FFFF-GGGG-HHHH', 5, copy.ciphertext, wrap, holder)).rejects.toThrow(KeySyncError);
    await expect(openTrade(CODE, 4, copy.ciphertext, wrap, holder)).rejects.toThrow(KeySyncError);
    const bytes = fromB64(copy.ciphertext);
    bytes[bytes.length - 1]! ^= 1;
    await expect(openTrade(CODE, 5, toB64(bytes), wrap, holder)).rejects.toThrow(KeySyncError);
    // A wrap sealed for another copy (another content key) does not open this one.
    const other = await sealTrade(CODE, 5, record(CODE), PASSWORD, [{ id: 'h', publicKey: holder.boxPublic }]);
    await expect(openTrade(CODE, 5, copy.ciphertext, other.wraps[0]!.wrapped, holder)).rejects.toThrow(KeySyncError);
  });

  it('seals to nobody is refused (a copy no one could open)', async () => {
    await expect(sealTrade(CODE, 1, record(CODE), null, [])).rejects.toThrow(KeySyncError);
  });
});

describe('reader unlocks', () => {
  it('prf: the same PRF output opens the envelope; another output, or the envelope moved to another credential, does not', async () => {
    const reader = await newReaderKey();
    const salt = crypto.getRandomValues(new Uint8Array(32));
    const prf = crypto.getRandomValues(new Uint8Array(32));
    const env = await prfEnvelope(reader, 'cred-1', salt, prf);
    expect(env).toMatchObject({ method: 'prf', ref: 'cred-1', salt: toB64(salt) });
    expect(asText(env.envelope)).not.toContain(new TextDecoder('latin1').decode(reader.boxSecret));
    const opened = await openPrfEnvelope(env, reader.boxPublic, prf);
    expect(opened.boxSecret).toEqual(reader.boxSecret);
    await expect(openPrfEnvelope(env, reader.boxPublic, crypto.getRandomValues(new Uint8Array(32)))).rejects.toThrow(KeySyncError);
    await expect(openPrfEnvelope({ ...env, ref: 'cred-2' }, reader.boxPublic, prf)).rejects.toThrow(KeySyncError);
    // A server that names another public key gets nothing that opens.
    await expect(openPrfEnvelope(env, (await newReaderKey()).boxPublic, prf)).rejects.toThrow(KeySyncError);
  });

  it("pgp: encrypted to the person's own public key; their own decryption, pasted back, unlocks", async () => {
    const reader = await newReaderKey();
    const { privateKey, publicKey } = await openpgp.generateKey({ type: 'curve25519', userIDs: [{ name: 'Test' }], format: 'armored' });
    const env = await pgpEnvelope(reader, publicKey);
    expect(env.method).toBe('pgp');
    const armored = pgpEnvelopeText(env);
    expect(armored).toMatch(/^-----BEGIN PGP MESSAGE-----/);
    // The person's own tool (here openpgp with their private key, outside X2F).
    const { data } = await openpgp.decrypt({
      message: await openpgp.readMessage({ armoredMessage: armored }),
      decryptionKeys: await openpgp.readPrivateKey({ armoredKey: privateKey }),
    });
    const opened = await openPgpPaste(String(data), reader.boxPublic);
    expect(opened.boxSecret).toEqual(reader.boxSecret);
    await expect(openPgpPaste('not a key', reader.boxPublic)).rejects.toThrow(KeySyncError);
    await expect(openPgpPaste('ab'.repeat(32), reader.boxPublic)).rejects.toThrow(KeySyncError);
  });

  it('there is no authenticator (TOTP) unlock: only prf and pgp envelopes exist, and neither opens as the other', async () => {
    const reader = await newReaderKey();
    const env: UnlockEnvelope = { method: 'totp' as never, ref: 'x', envelope: toB64(new Uint8Array(64)) };
    await expect(openPrfEnvelope(env, reader.boxPublic, new Uint8Array(32))).rejects.toThrow(KeySyncError);
    expect(() => pgpEnvelopeText(env)).toThrow(KeySyncError);
  });
});

/** An in-memory API that keeps exactly what the browser sends (the server's view). */
function fakeApi(readers: Reader[], me: string, reseal: string[] = []) {
  const copies = new Map<string, { version: number } & TradeCopy>();
  const api: KeySyncApi = {
    readers: async () => readers,
    resealCodes: async () => reseal.filter((c) => copies.has(c)),
    async putTrade(code, body) {
      const had = copies.get(code)?.version ?? 0;
      if (body.version <= had) return { stale: had };
      copies.set(code, body);
      // The PUT clears the reseal flag (migration 970).
      if (reseal.includes(code)) reseal.splice(reseal.indexOf(code), 1);
      return { ok: true };
    },
    async deleteTrade(code) {
      copies.delete(code);
    },
    listTrades: async () => [...copies].filter(([, c]) => c.wraps.some((w) => w.readerId === me)).map(([code, c]) => ({ code, version: c.version })),
    async getTrade(code) {
      const c = copies.get(code);
      const w = c?.wraps.find((x) => x.readerId === me);
      return c && w ? { version: c.version, ciphertext: c.ciphertext, wrapped: w.wrapped } : null;
    },
    getReader: async () => null,
    putReader: async () => ({ id: me }),
  };
  return { api, copies, reseal };
}

describe('sync on write and restore on a new device', () => {
  it('a save uploads a sealed copy, a new device restores record and password after unlock, and a delete removes the copy', async () => {
    const reader = await newReaderKey();
    const { api, copies } = fakeApi([{ id: 'h', publicKey: reader.boxPublic }], 'h');
    const local = withKeySync(await openEscrowStore({ indexedDB: new IDBFactory() }), api);
    await local.save(record(CODE));
    const pw = await local.createPassword(CODE);
    await local.idle();
    const stored = copies.get(CODE)!;
    expect(stored.wraps.map((w) => w.readerId)).toEqual(['h']);
    expect(asText(stored.ciphertext)).not.toContain(pw);

    const fresh = await openEscrowStore({ indexedDB: new IDBFactory() });
    expect(await restoreTrades(fresh, api, reader)).toEqual([CODE]);
    // R26: the copy carries the wallet's keys only, and runs as a restored trade on the new device.
    const back = (await fresh.load(CODE))!;
    expect(back.partyState).toEqual({ ...record(CODE).partyState!, session: { v: 1, keys: MARK, cache: '' } });
    expect(back.restored).toBe(true);
    expect(await fresh.password(CODE)).toBe(pw);
    // Already there: not restored twice; a stranger's key restores nothing.
    expect(await restoreTrades(fresh, api, reader)).toEqual([]);
    expect(await restoreTrades(await openEscrowStore({ indexedDB: new IDBFactory() }), api, await newReaderKey())).toEqual([]);

    await local.delete(CODE);
    await local.idle();
    expect(copies.has(CODE)).toBe(false);
  });

  it('with no reader registered nothing is uploaded; a stale version is retried above the stored one', async () => {
    const none = fakeApi([], 'h');
    const a = withKeySync(await openEscrowStore({ indexedDB: new IDBFactory() }), none.api);
    await a.save(record(CODE));
    await a.idle();
    expect(none.copies.size).toBe(0);

    const reader = await newReaderKey();
    const some = fakeApi([{ id: 'h', publicKey: reader.boxPublic }], 'h');
    some.copies.set(CODE, { version: 10_000, ciphertext: 'x', wraps: [] });
    const b = withKeySync(await openEscrowStore({ indexedDB: new IDBFactory() }), some.api, { now: () => 5 });
    await b.save(record(CODE));
    await b.idle();
    expect(some.copies.get(CODE)!.version).toBe(10_001);
  });
});

// Owner Jess, 2 Dec 2026: revoking a member rotates the trade's key. The API dropped the member's
// wrap and flagged the copy; the holder's device seals it again under a new content key to the
// readers left, with the same compare-and-swap write.
describe('reseal after a revoke (keySync.ts reseal)', () => {
  it("seals each flagged trade this device holds again under a new key, to the readers left; the member's old key opens nothing newer", async () => {
    const holder = await newReaderKey();
    const member = await newReaderKey();
    const OTHER = 'EEEE-FFFF-GGGG-HHHH';
    const readers: Reader[] = [{ id: 'h', publicKey: holder.boxPublic }, { id: 'm', publicKey: member.boxPublic }];
    const server = fakeApi(readers, 'h');
    let t = 1000;
    const local = withKeySync(await openEscrowStore({ indexedDB: new IDBFactory() }), server.api, { now: () => t++ });
    await local.save(record(CODE));
    await local.idle();
    const before = server.copies.get(CODE)!;
    expect(before.wraps.map((w) => w.readerId)).toEqual(['h', 'm']);
    // What the member could open (and copy) before the revoke.
    const oldWrap = before.wraps.find((w) => w.readerId === 'm')!.wrapped;
    expect((await openTrade(CODE, before.version, before.ciphertext, oldWrap, member)).record.code).toBe(CODE);

    // The revoke: the member leaves the readers; this copy (and one this device does not hold) is flagged.
    readers.splice(1, 1);
    server.copies.set(OTHER, { version: 1, ciphertext: 'x', wraps: [] });
    server.reseal.push(CODE, OTHER);
    expect(await local.reseal()).toEqual([CODE]);
    const after = server.copies.get(CODE)!;
    expect(after.version).toBeGreaterThan(before.version);
    expect(after.wraps.map((w) => w.readerId)).toEqual(['h']);
    expect(after.ciphertext).not.toBe(before.ciphertext);
    // The holder still opens it; the member's old wrap (its old content key) opens no new version.
    expect((await openTrade(CODE, after.version, after.ciphertext, after.wraps[0]!.wrapped, holder)).record.code).toBe(CODE);
    await expect(openTrade(CODE, after.version, after.ciphertext, oldWrap, member)).rejects.toThrow(KeySyncError);
    // The write cleared the flag; the trade this device does not hold waits for another holder device.
    expect(server.reseal).toEqual([OTHER]);
    expect(await local.reseal()).toEqual([]);
  });

  it('a stale write is retried above the stored version; an API without the route (a member) reseals nothing', async () => {
    const holder = await newReaderKey();
    const server = fakeApi([{ id: 'h', publicKey: holder.boxPublic }], 'h');
    const local = withKeySync(await openEscrowStore({ indexedDB: new IDBFactory() }), server.api, { now: () => 5 });
    await local.save(record(CODE));
    await local.idle();
    server.copies.set(CODE, { ...server.copies.get(CODE)!, version: 9_000 });
    server.reseal.push(CODE);
    expect(await local.reseal()).toEqual([CODE]);
    expect(server.copies.get(CODE)!.version).toBe(9_001);
    const { resealCodes: _gone, ...noRoute } = server.api;
    expect(await withKeySync(await openEscrowStore({ indexedDB: new IDBFactory() }), noRoute).reseal()).toEqual([]);
  });
});

// Owner Jess, 2 Dec 2026: a member's device deletes the trades it restored the moment their access ends.
describe("a member device's restored trades (memberCopies.ts)", () => {
  it('only the codes the member restored are stopped and deleted, never a record this device made itself', async () => {
    const idb = new IDBFactory();
    const store = await openEscrowStore({ indexedDB: idb });
    const OWN = 'EEEE-FFFF-GGGG-HHHH';
    await store.save(record(CODE));
    await store.save(record(OWN));
    const copies = await openMemberCopies({ indexedDB: idb });
    await copies.add([CODE]);
    expect(await copies.list()).toEqual([CODE]);
    const stopped: string[] = [];
    expect(await forgetMemberTrades(store, copies, async (c) => void stopped.push(c))).toEqual([CODE]);
    expect(stopped).toEqual([CODE]);
    expect(await store.load(CODE)).toBeNull();
    expect((await store.load(OWN))?.code).toBe(OWN);
    expect(await copies.list()).toEqual([]);
    // Nothing listed: nothing deleted.
    expect(await forgetMemberTrades(store, copies, async () => undefined)).toEqual([]);
    copies.close();
  });
});

/** A trade copy as a device before the R26 fix sealed it: the record as stored, wallet cache and all. */
async function sealTradeRaw(code: string, version: number, rec: EscrowRecord, password: string, readers: Reader[]): Promise<TradeCopy> {
  const contentKey = crypto.getRandomValues(new Uint8Array(32));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await crypto.subtle.importKey('raw', contentKey, 'AES-GCM', false, ['encrypt']);
  const aad = new TextEncoder().encode(`${SYNC_VERSION_TAG}\0trade\0${code}\0${version}`);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, encode({ v: 1, code, record: rec, password })));
  const out = new Uint8Array(12 + ct.length);
  out.set(iv);
  out.set(ct, 12);
  const wraps = [];
  for (const r of readers) wraps.push({ readerId: r.id, wrapped: toB64(await sealTo(r.publicKey, contentKey)) });
  return { ciphertext: toB64(out), wraps };
}

describe('R26: a synced copy never shares nonces with the device it came from', () => {
  const cosigning = (): PartyState['release'] =>
    ({ outcome: 'ab'.repeat(32), part: 'cosigner', counterpart: 'buyer', attempt: 1, committed: true, phase: 'cosigning', txSet: 'set', feeCeiling: '9' }) as unknown as PartyState['release'];
  const live = (code: string): EscrowRecord => {
    const r = record(code);
    return { ...r, partyState: { ...r.partyState!, release: cosigning(), session: { v: 1, keys: MARK, cache: 'CACHE-WITH-NONCES' } }, restored: true };
  };

  it('a pushed copy carries no wallet cache and no restored mark (seal, and reseal)', async () => {
    const reader = await newReaderKey();
    const { api, copies, reseal } = fakeApi([{ id: 'h', publicKey: reader.boxPublic }], 'h');
    const local = withKeySync(await openEscrowStore({ indexedDB: new IDBFactory() }), api);
    await local.save(live(CODE));
    await local.idle();
    // A member was revoked after that: the trade is flagged for reseal.
    reseal.push(CODE);
    const first = copies.get(CODE)!;
    expect(asText(first.ciphertext)).not.toContain('CACHE-WITH-NONCES');
    const opened = await openTrade(CODE, first.version, first.ciphertext, first.wraps[0]!.wrapped, reader);
    expect(opened.record.partyState!.session.cache).toBe('');
    expect(opened.record.restored).toBeUndefined();
    // reseal goes through the same push.
    expect(await local.reseal()).toEqual([CODE]);
    const again = copies.get(CODE)!;
    expect(again.version).toBeGreaterThan(first.version);
    expect((await openTrade(CODE, again.version, again.ciphertext, again.wraps[0]!.wrapped, reader)).record.partyState!.session.cache).toBe('');
  });

  it('a copy sealed with a cache (before this fix) is restored with none, marked restored', async () => {
    const reader = await newReaderKey();
    const { api, copies } = fakeApi([{ id: 'h', publicKey: reader.boxPublic }], 'h');
    // Sealed by hand, as an older device would have: cache included.
    const old = live(CODE);
    copies.set(CODE, { version: 7, ...(await sealTradeRaw(CODE, 7, old, PASSWORD, [{ id: 'h', publicKey: reader.boxPublic }])) });
    const fresh = await openEscrowStore({ indexedDB: new IDBFactory() });
    expect(await restoreTrades(fresh, api, reader)).toEqual([CODE]);
    const got = (await fresh.load(CODE))!;
    expect(got.partyState!.session.cache).toBe('');
    expect(got.restored).toBe(true);
  });

  it('two devices restoring the same trade each run a fresh export/import round before signing, with no cache carried', async () => {
    const reader = await newReaderKey();
    const { api } = fakeApi([{ id: 'h', publicKey: reader.boxPublic }], 'h');
    const origin = withKeySync(await openEscrowStore({ indexedDB: new IDBFactory() }), api);
    await origin.importPassword(CODE, PASSWORD);
    await origin.save(live(CODE));
    await origin.idle();
    const runs: EscrowRecord[] = [];
    for (let i = 0; i < 2; i++) {
      const device = await openEscrowStore({ indexedDB: new IDBFactory() });
      expect(await restoreTrades(device, api, reader)).toEqual([CODE]);
      const stored = (await device.load(CODE))!;
      expect(stored.restored).toBe(true);
      // What the runtime runs first on that device (runtime.ts: restored records go through restoredForRun).
      runs.push(restoredForRun(stored));
    }
    for (const r of runs) {
      expect(r.partyState!.session.cache).toBe('');
      // The co-sign under way on the origin device is abandoned: the next attempt, uncommitted, from a
      // fresh export/import round, with no transaction set of the old one.
      expect(r.partyState!.release).toEqual({ outcome: 'ab'.repeat(32), part: 'cosigner', counterpart: 'buyer', attempt: 2, committed: false, phase: 'waiting-funds' });
    }
  });

  it('a team member\'s trade-box restore stores restored, keys-only trades too, listed for forgetting; holds-trade sees them', async () => {
    const reader = await newReaderKey();
    const { api } = fakeApi([{ id: 'm', publicKey: reader.boxPublic }], 'm');
    const origin = withKeySync(await openEscrowStore({ indexedDB: new IDBFactory() }), api);
    await origin.importPassword(CODE, PASSWORD);
    await origin.save(live(CODE));
    await origin.idle();
    const idb = new IDBFactory();
    const copiesIdb = new IDBFactory();
    const codes = await restoreSyncedTrades(
      { openStore: () => openEscrowStore({ indexedDB: idb }), api, openCopies: () => openMemberCopies({ indexedDB: copiesIdb }) },
      reader,
      { member: true },
    );
    expect(codes).toEqual([CODE]);
    const device = await openEscrowStore({ indexedDB: idb });
    const got = (await device.load(CODE))!;
    expect(got.restored).toBe(true);
    expect(got.partyState!.session.cache).toBe('');
    expect(await storeHolds(device, CODE)).toBe(true);
    const copies = await openMemberCopies({ indexedDB: copiesIdb });
    expect(await copies.list()).toEqual([CODE]);
    // Their access ends: the restored trade is stopped and deleted.
    const stopped: string[] = [];
    expect(await forgetMemberTrades(device, copies, async (c) => void stopped.push(c))).toEqual([CODE]);
    expect(stopped).toEqual([CODE]);
    expect(await storeHolds(device, CODE)).toBe(false);
    copies.close();
  });
});
