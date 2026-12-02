// Plan 6 Task 18 (spec 6.4): the escrow-key backup, encrypted on the device to the user's own PGP
// key. The round trip through a test key pair, `wrong-key` for a swapped key, a restored record that
// runs a fresh export/import round before any co-sign, no plaintext secret in the armored text, and
// the uploader that backs up only to the key this device pinned.
import type { PartyArgs, PartyState } from '@x2f/escrow';
import { RESTORE_SEQ_GAP } from '@x2f/escrow';
import { IDBFactory } from 'fake-indexeddb';
import * as openpgp from 'openpgp';
import sodium from 'libsodium-wrappers';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  BACKUP_HEADER,
  BACKUP_RETRY_MAX_MS,
  BACKUP_RETRY_MS,
  BackupError,
  backUpEvery,
  backupUploader,
  makeBackup,
  readBackup,
  restoredForRun,
  withBackup,
  type BackupApi,
  type BackupContent,
} from '../src/escrow/backup.js';
import { backupLedger, backupPin, fingerprintEnd } from '../src/escrow/backupPin.js';
import { openEscrowStore, type EscrowRecord } from '../src/escrow/store.js';
import { workerClient } from '../src/escrow/useEscrow.js';
import { withKeySync, type KeySyncApi } from '../src/escrow/keySync.js';
import { generateBoxKeyPair } from '@x2f/protocol';
import { serveEscrow, type FromWorker, type Port } from '../src/escrow/worker.js';
import { CODE, Hub, Parties, device, makeApi, modKey, tradeView, until, type ApiState, type Device } from './escrow-helpers.js';

type Pair = { publicKey: string; privateKey: string; fingerprint: string };

async function pair(): Promise<Pair> {
  const k = await openpgp.generateKey({ type: 'curve25519', userIDs: [{ name: 'Backup Test' }], format: 'armored' });
  return { publicKey: k.publicKey, privateKey: k.privateKey, fingerprint: (await openpgp.readKey({ armoredKey: k.publicKey })).getFingerprint() };
}

async function decrypt(armored: string, privateKey: string): Promise<string> {
  const message = await openpgp.readMessage({ armoredMessage: armored });
  const decryptionKeys = await openpgp.readPrivateKey({ armoredKey: privateKey });
  return (await openpgp.decrypt({ message, decryptionKeys })).data as string;
}

const BOX_SECRET = new Uint8Array(32).map((_, i) => (i * 11 + 5) & 0xff);
/** A real identity (its secrets are the ones its publics name), set in beforeAll. */
let IDENT: EscrowRecord['identity'];
const PASSWORD = '9f'.repeat(32);
const SESSION_KEYS = 'wallet-keys-marker-1c0ffee';

const hex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

function partyState(release: PartyState['release'] = null): PartyState {
  return {
    v: 1,
    session: { v: 1, keys: SESSION_KEYS, cache: 'cache-marker' },
    guard: { trade: 'x', seen: { buyer: 4 } },
    seq: 12,
    step: 'msig.addr:0',
    address: '5EscrowMultisigAddress',
    sent: {},
    received: {},
    release,
  };
}

function record(over: Partial<EscrowRecord> = {}): EscrowRecord {
  return {
    v: 1,
    code: CODE,
    role: 'seller',
    identity: IDENT,
    registered: true,
    chatPrepared: true,
    attestation: null,
    partyState: partyState(),
    signalGuard: { trade: 'y', seen: { mod: 2 } },
    signalSeq: 7,
    ownAddress: '4SellerRefund',
    theirAddress: '4BuyerPayout',
    deal: { poster: 'seller', takeAmountAtomic: 1_250_000_000_000n, currency: 'USD', centsPerXmr: 33_000n, maxFiatCents: 50_000n },
    theirDeal: null,
    sizeAtomic: 1_250_000_000_000n,
    paidSeen: true,
    termsAcked: true,
    intent: null,
    acceptedAtomic: 1_250_000_000_000n,
    fundedSeen: true,
    ...over,
  };
}

let key: Pair;
let other: Pair;
beforeAll(async () => {
  [key, other] = await Promise.all([pair(), pair()]);
  await sodium.ready;
  const sign = sodium.crypto_sign_seed_keypair(new Uint8Array(32).map((_, i) => (i * 7 + 3) & 0xff));
  IDENT = { signPublic: sodium.to_hex(sign.publicKey), boxPublic: sodium.to_hex(sodium.crypto_scalarmult_base(BOX_SECRET)), signSecret: sign.privateKey, boxSecret: BOX_SECRET };
});

describe('makeBackup and readBackup', () => {
  it('round trip through a test key pair: the same record and password, marked restored', async () => {
    const rec = record();
    const armored = await makeBackup({ record: rec, password: PASSWORD }, key.publicKey, key.fingerprint);
    expect(armored.startsWith('-----BEGIN PGP MESSAGE-----')).toBe(true);
    const text = await decrypt(armored, key.privateKey);
    expect(text.startsWith(`${BACKUP_HEADER}\n`)).toBe(true);
    const back = readBackup(text);
    expect(back.password).toBe(PASSWORD);
    // Everything but the wallet's cache: the keys only (the restored wallet scans afresh, no nonce kept).
    expect(back.record).toEqual({ ...rec, partyState: { ...rec.partyState!, session: { v: 1, keys: SESSION_KEYS, cache: '' } }, restored: true });
    expect(rec.partyState!.session.cache).toBe('cache-marker');
    // bigints and bytes come back as bigints and bytes.
    expect(back.record.identity.signSecret).toBeInstanceOf(Uint8Array);
    expect(back.record.sizeAtomic).toBe(1_250_000_000_000n);
    // A text pasted with CRLF line ends and around white space still reads.
    expect(readBackup(`\r\n  ${text.replace(/\n/g, '\r\n')}  `).record.code).toBe(CODE);
  });

  it('only the key it was encrypted to opens it', async () => {
    const armored = await makeBackup({ record: record(), password: PASSWORD }, key.publicKey, key.fingerprint);
    await expect(decrypt(armored, other.privateKey)).rejects.toThrow();
  });

  it('wrong-key for a swapped key: the API serves a key whose fingerprint is not the pinned one', async () => {
    const err = await makeBackup({ record: record(), password: PASSWORD }, other.publicKey, key.fingerprint).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BackupError);
    expect((err as BackupError).code).toBe('wrong-key');
    // Upper case or spaces in the pin are not a different key; anything that is not a fingerprint is.
    await expect(makeBackup({ record: record(), password: PASSWORD }, key.publicKey, key.fingerprint.toUpperCase())).resolves.toMatch(/BEGIN PGP MESSAGE/);
    await expect(makeBackup({ record: record(), password: PASSWORD }, key.publicKey, '')).rejects.toMatchObject({ code: 'wrong-key' });
  });

  it('bad-key for a private key or garbage instead of a public key', async () => {
    await expect(makeBackup({ record: record(), password: PASSWORD }, key.privateKey, key.fingerprint)).rejects.toMatchObject({ code: 'bad-key' });
    await expect(makeBackup({ record: record(), password: PASSWORD }, 'not a key', key.fingerprint)).rejects.toMatchObject({ code: 'bad-key' });
  });

  it('no plaintext secret appears in the armored text', async () => {
    const armored = await makeBackup({ record: record(), password: PASSWORD }, key.publicKey, key.fingerprint);
    const flat = armored.replace(/\s/g, '');
    for (const secret of [hex(IDENT.signSecret), hex(BOX_SECRET), PASSWORD, SESSION_KEYS, 'signSecret', BACKUP_HEADER.replace(/\s/g, '')]) {
      expect(flat.includes(secret), secret.slice(0, 12)).toBe(false);
      expect(armored.includes(btoa(secret).slice(4, 24)), secret.slice(0, 12)).toBe(false);
    }
  });

  it('bad-backup for anything that is not a whole backup', () => {
    const good = `${BACKUP_HEADER}\n`;
    for (const text of ['', 'hello', `${good}{`, `${good}{"v":1}`, `${good}${JSON.stringify({ v: 1, record: {}, password: PASSWORD })}`, `X2F escrow backup v2\n{}`]) {
      expect(() => readBackup(text)).toThrow(BackupError);
    }
  });
});

describe('restoredForRun: a fresh export/import round before any co-sign (R26)', () => {
  const rel = (phase: string, part: 'builder' | 'cosigner' = 'cosigner') =>
    ({ outcome: 'ab'.repeat(32), part, counterpart: part === 'builder' ? 'buyer' : 'seller', attempt: 3, committed: true, phase, txSet: 'set', feeCeiling: '9' }) as unknown as PartyState['release'];

  it.each(['waiting-funds', 'export', 'cosigning'])('a release in %s starts the next attempt, uncommitted, with nothing of the old one', (phase) => {
    const out = restoredForRun({ ...record({ partyState: partyState(rel(phase)) }), restored: true });
    expect(out.partyState!.release).toEqual({ outcome: 'ab'.repeat(32), part: 'cosigner', counterpart: 'seller', attempt: 4, committed: false, phase: 'waiting-funds' });
  });

  it.each(['built', 'signed', 'done', 'exhausted', 'superseded'])('a release in %s is kept (its saved content is only resent)', (phase) => {
    const r = rel(phase, 'builder');
    expect(restoredForRun(record({ partyState: partyState(r) })).partyState!.release).toEqual(r);
  });

  it('both seqs jump past anything the lost device sent; restored and chatPrepared are cleared; the input is not changed', () => {
    const rec = { ...record(), restored: true };
    const out = restoredForRun(rec);
    expect(out.partyState!.seq).toBe(12 + RESTORE_SEQ_GAP);
    expect(out.signalSeq).toBe(7 + RESTORE_SEQ_GAP);
    expect(out.restored).toBeUndefined();
    expect(out.chatPrepared).toBeUndefined();
    expect(rec.partyState!.seq).toBe(12);
    expect(rec.restored).toBe(true);
  });
});

describe('a restored trade on a new device', () => {
  const running: Device[] = [];
  afterEach(async () => {
    await Promise.all(running.splice(0).map((d) => d.runtime.stopAll()));
  });

  it('is stored with its password, and its first run hands the party a fresh round, saved before the party runs', async () => {
    const mod = await modKey();
    const state: ApiState = { identities: {}, view: tradeView() };
    const api = await makeApi(mod, state);
    const hub = new Hub();
    const parties = new Parties();
    const mk = async (role: 'buyer' | 'seller', idb?: IDBFactory) => {
      const d = await device(role, { api: api.forRole(role), hub, parties, modPublic: mod.publicHex, ...(idb ? { idb } : {}) });
      running.push(d);
      return d;
    };
    // The trade runs on the old device up to the party, as usual.
    const buyer = await mk('buyer');
    const seller = await mk('seller');
    await buyer.runtime.start(CODE);
    await seller.runtime.start(CODE);
    await until(() => parties.calls.some((c) => c.role === 'seller'));
    await seller.runtime.stopAll();
    const lost = (await seller.store.load(CODE))!;
    const password = (await seller.store.password(CODE))!;
    // Its last backup: a co-sign under way (the lost device may have signed after it).
    const cosigning = { outcome: 'cd'.repeat(32), part: 'cosigner', counterpart: 'buyer', attempt: 1, committed: true, phase: 'cosigning', txSet: 'set' } as unknown as PartyState['release'];
    const backedUp: EscrowRecord = { ...lost, partyState: { ...partyState(cosigning), seq: 40 } };
    const armored = await makeBackup({ record: backedUp, password }, key.publicKey, key.fingerprint);

    // The new device: the user decrypts with their own key and pastes the text.
    const restored = readBackup(await decrypt(armored, key.privateKey));
    const handed: (PartyState | null)[] = [];
    const real = parties.runParty;
    parties.runParty = (args: PartyArgs) => {
      void args.store.load().then((s) => handed.push(s));
      return real(args);
    };
    const fresh = await mk('seller', new IDBFactory());
    expect(await fresh.store.restore(restored.record, restored.password)).toBe(true);
    expect(await fresh.store.password(CODE)).toBe(password);
    // A second restore never replaces what the device holds.
    expect(await fresh.store.restore(restored.record, PASSWORD)).toBe(false);
    expect(await fresh.store.password(CODE)).toBe(password);

    await fresh.runtime.start(CODE);
    await until(() => handed.length > 0);
    const got = handed[0]!;
    expect(got.release).toMatchObject({ attempt: 2, committed: false, phase: 'waiting-funds' });
    expect(got.release).not.toHaveProperty('txSet');
    expect(got.seq).toBe(40 + RESTORE_SEQ_GAP);
    const stored = (await fresh.store.load(CODE))!;
    expect(stored.restored).toBeUndefined();
    expect(stored.signalSeq).toBeGreaterThanOrEqual(lost.signalSeq + RESTORE_SEQ_GAP);
  });
});

describe('the uploader', () => {
  function fakeApi(keys: { fingerprint: string; publicKey: string }[]) {
    const puts: { code: string; armored: string; version: number }[] = [];
    let keyCalls = 0;
    const api: BackupApi = {
      backupKeys: async () => (keyCalls++, keys),
      putBackup: async (code, body) => {
        puts.push({ code, ...body });
      },
    };
    return { api, puts, keyCalls: () => keyCalls };
  }
  const content = (): Promise<BackupContent> => Promise.resolve({ record: record(), password: PASSWORD });

  it('backs up to the pinned key only, after every save, versions always rising', async () => {
    const f = fakeApi([{ fingerprint: other.fingerprint, publicKey: other.publicKey }, { fingerprint: key.fingerprint, publicKey: key.publicKey }]);
    let clock = 1_000;
    const up = backupUploader({ api: f.api, pin: { get: async () => key.fingerprint }, now: () => clock });
    up.schedule(CODE, content);
    await up.idle();
    up.schedule(CODE, content);
    await up.idle();
    expect(f.puts.map((p) => p.version)).toEqual([1_000, 1_001]);
    for (const p of f.puts) expect(readBackup(await decrypt(p.armored, key.privateKey)).record.code).toBe(CODE);
    // The key list is asked for again only after BACKUP_KEY_TTL_MS.
    expect(f.keyCalls()).toBe(1);
    clock += 11 * 60_000;
    up.schedule(CODE, content);
    await up.idle();
    expect(f.keyCalls()).toBe(2);
  });

  it('uploads nothing without a pin, or when the API no longer offers the pinned key (a swapped key)', async () => {
    const swapped = fakeApi([{ fingerprint: other.fingerprint, publicKey: other.publicKey }]);
    const up = backupUploader({ api: swapped.api, pin: { get: async () => key.fingerprint } });
    up.schedule(CODE, content);
    await up.idle();
    expect(swapped.puts).toEqual([]);
    // The API names the pinned fingerprint but serves another key: wrong-key, nothing uploaded.
    const lying = fakeApi([{ fingerprint: key.fingerprint, publicKey: other.publicKey }]);
    const up2 = backupUploader({ api: lying.api, pin: { get: async () => key.fingerprint } });
    up2.schedule(CODE, content);
    await up2.idle();
    expect(lying.puts).toEqual([]);
    const none = fakeApi([{ fingerprint: key.fingerprint, publicKey: key.publicKey }]);
    const up3 = backupUploader({ api: none.api, pin: { get: async () => null } });
    up3.schedule(CODE, content);
    await up3.idle();
    expect(none.puts).toEqual([]);
  });

  it('a failed upload is silent and the next save tries again', async () => {
    let fail = true;
    const puts: number[] = [];
    const api: BackupApi = {
      backupKeys: async () => [{ fingerprint: key.fingerprint, publicKey: key.publicKey }],
      putBackup: async (_c, b) => {
        if (fail) throw new Error('api 503');
        puts.push(b.version);
      },
    };
    const up = backupUploader({ api, pin: { get: async () => key.fingerprint }, now: () => 5, timer: () => undefined });
    up.schedule(CODE, content);
    await up.idle();
    fail = false;
    up.schedule(CODE, content);
    await up.idle();
    expect(puts).toEqual([6]);
  });

  it('failed upload retried with no further save, waiting twice as long each time, until one goes through', async () => {
    let failures = 2;
    const puts: number[] = [];
    const api: BackupApi = {
      backupKeys: async () => [{ fingerprint: key.fingerprint, publicKey: key.publicKey }],
      putBackup: async (_c, b) => {
        if (failures > 0) {
          failures--;
          throw new Error('api 503');
        }
        puts.push(b.version);
      },
    };
    const timers: { fn: () => void; ms: number }[] = [];
    let clock = 100;
    const up = backupUploader({ api, pin: { get: async () => key.fingerprint }, now: () => clock, timer: (fn, ms) => timers.push({ fn, ms }) });
    up.schedule(CODE, content);
    await up.idle();
    expect(puts).toEqual([]);
    expect(timers.map((t) => t.ms)).toEqual([BACKUP_RETRY_MS]);
    // No save: the retry timer alone backs the trade up again.
    clock = 200;
    timers[0]!.fn();
    await up.idle();
    expect(timers.map((t) => t.ms)).toEqual([BACKUP_RETRY_MS, 2 * BACKUP_RETRY_MS]);
    clock = 300;
    timers[1]!.fn();
    await up.idle();
    expect(puts).toEqual([300]);
    // Once one went through, nothing more is retried.
    expect(timers).toHaveLength(2);
  });

  it('the wait between retries stops growing at BACKUP_RETRY_MAX_MS; a success in between cancels the waiting retry', async () => {
    let fail = true;
    const puts: number[] = [];
    const api: BackupApi = {
      backupKeys: async () => [{ fingerprint: key.fingerprint, publicKey: key.publicKey }],
      putBackup: async (_c, b) => {
        if (fail) throw new Error('offline');
        puts.push(b.version);
      },
    };
    const timers: { fn: () => void; ms: number }[] = [];
    const up = backupUploader({ api, pin: { get: async () => key.fingerprint }, now: () => 1, timer: (fn, ms) => timers.push({ fn, ms }) });
    up.schedule(CODE, content);
    await up.idle();
    for (let i = 0; i < 10; i++) {
      timers.at(-1)!.fn();
      await up.idle();
    }
    expect(timers.at(-1)!.ms).toBe(BACKUP_RETRY_MAX_MS);
    expect(Math.max(...timers.map((t) => t.ms))).toBe(BACKUP_RETRY_MAX_MS);
    // A save goes through; the retry still waiting on its timer then does nothing.
    fail = false;
    up.schedule(CODE, content);
    await up.idle();
    expect(puts).toHaveLength(1);
    const n = timers.length;
    timers.at(-1)!.fn();
    await up.idle();
    expect(puts).toHaveLength(1);
    expect(timers).toHaveLength(n);
  });

  it('a failure the same content would hit again (400, 404, 413, bad-key) is not retried until the next save; 409 and network faults are', async () => {
    const cases: { fail: unknown; retried: boolean; publicKey?: string }[] = [
      { fail: Object.assign(new Error('api 400'), { status: 400 }), retried: false },
      { fail: Object.assign(new Error('api 404'), { status: 404 }), retried: false },
      { fail: Object.assign(new Error('api 403'), { status: 403 }), retried: false },
      { fail: Object.assign(new Error('api 413'), { status: 413 }), retried: false },
      { fail: null, retried: false, publicKey: key.privateKey },
      { fail: Object.assign(new Error('api 409'), { status: 409 }), retried: true },
      { fail: Object.assign(new Error('api 503'), { status: 503 }), retried: true },
      { fail: new TypeError('Failed to fetch'), retried: true },
      { fail: new DOMException('timed out', 'TimeoutError'), retried: true },
    ];
    for (const c of cases) {
      let failing = true;
      const puts: number[] = [];
      const api: BackupApi = {
        backupKeys: async () => [{ fingerprint: key.fingerprint, publicKey: failing && c.publicKey ? c.publicKey : key.publicKey }],
        putBackup: async (_c, b) => {
          if (failing && c.fail !== null) throw c.fail;
          puts.push(b.version);
        },
      };
      const timers: (() => void)[] = [];
      let clock = 10;
      const up = backupUploader({ api, pin: { get: async () => key.fingerprint }, now: () => clock, timer: (fn) => timers.push(fn) });
      up.schedule(CODE, content);
      await up.idle();
      expect(timers.length, String(c.fail ?? 'bad-key')).toBe(c.retried ? 1 : 0);
      // The next save tries again either way (the key list is fetched again after its TTL).
      failing = false;
      clock += 11 * 60_000;
      up.schedule(CODE, content);
      await up.idle();
      expect(puts).toHaveLength(1);
    }
  });

  it('no pin or no offered key is not a failure: nothing is retried', async () => {
    const f = fakeApi([{ fingerprint: other.fingerprint, publicKey: other.publicKey }]);
    const timers: number[] = [];
    const up = backupUploader({ api: f.api, pin: { get: async () => key.fingerprint }, timer: (_fn, ms) => timers.push(ms) });
    up.schedule(CODE, content);
    await up.idle();
    const up2 = backupUploader({ api: f.api, pin: { get: async () => null }, timer: (_fn, ms) => timers.push(ms) });
    up2.schedule(CODE, content);
    await up2.idle();
    expect(timers).toEqual([]);
  });

  it('withBackup backs a trade up from what was stored, after the save', async () => {
    const f = fakeApi([{ fingerprint: key.fingerprint, publicKey: key.publicKey }]);
    const up = backupUploader({ api: f.api, pin: { get: async () => key.fingerprint } });
    const base = await openEscrowStore({ indexedDB: new IDBFactory() });
    const store = withBackup(base, up);
    await store.createPassword(CODE);
    await store.save(record({ signalSeq: 99 }));
    await up.idle();
    expect(f.puts).toHaveLength(1);
    const back = readBackup(await decrypt(f.puts[0]!.armored, key.privateKey));
    expect(back.record.signalSeq).toBe(99);
    expect(back.password).toBe(await base.password(CODE));
    base.close();
  });
});

describe('the backup pin', () => {
  it('keeps the fingerprint the user chose, lower case, and shows its end in fours', async () => {
    const pin = backupPin({ indexedDB: new IDBFactory() });
    expect(await pin.get()).toBeNull();
    await pin.set(key.fingerprint.toUpperCase());
    expect(await pin.get()).toBe(key.fingerprint);
    await expect(pin.set('not-hex')).rejects.toThrow();
    expect(fingerprintEnd('0123456789abcdef0123456789abcdef01234567')).toBe('89AB CDEF 0123 4567');
  });
});

describe('the worker\'s restore message', () => {
  function pairPorts() {
    const toWorker: ((e: { data: unknown }) => void)[] = [];
    const toPage: ((e: MessageEvent<FromWorker>) => void)[] = [];
    const port: Port = {
      postMessage: (m) => queueMicrotask(() => toPage.forEach((cb) => cb({ data: structuredClone(m) } as MessageEvent<FromWorker>))),
      addEventListener: (_t, cb) => toWorker.push(cb),
    };
    const worker = {
      postMessage: (m: unknown) => queueMicrotask(() => toWorker.forEach((cb) => cb({ data: structuredClone(m) }))),
      addEventListener: (_t: string, cb: (e: MessageEvent<FromWorker>) => void) => toPage.push(cb),
    } as unknown as Worker;
    return { port, worker };
  }

  it('reads the text, stores the record and its password, then starts the trade; a bad text or a held trade is refused', async () => {
    const { port, worker } = pairPorts();
    const started: string[] = [];
    const base = await openEscrowStore({ indexedDB: new IDBFactory() });
    serveEscrow(
      port,
      async () => ({ start: async (code) => void started.push(code), resumeAll: async () => {}, act: async () => {}, retry: async () => {}, stop: async () => {}, stopAll: async () => {} }),
      undefined,
      undefined,
      undefined,
      { restoreInto: (c) => base.restore(c.record, c.password) },
    );
    const client = workerClient(worker);
    const armored = await makeBackup({ record: record(), password: PASSWORD }, key.publicKey, key.fingerprint);
    const text = await decrypt(armored, key.privateKey);
    expect(await client.restore!('not a backup')).toEqual({ ok: false, error: 'bad-backup' });
    expect(await client.restore!(text)).toEqual({ ok: true, code: CODE });
    await until(() => started.length > 0);
    expect(started).toEqual([CODE]);
    expect((await base.load(CODE))?.restored).toBe(true);
    expect(await base.password(CODE)).toBe(PASSWORD);
    expect(await client.restore!(text)).toEqual({ ok: false, error: 'exists' });
    expect(started).toEqual([CODE]);
    base.close();
  });

  it('refuses a backup whose secret keys are not the ones its identity names (bad-backup), storing nothing', async () => {
    const { port, worker } = pairPorts();
    const base = await openEscrowStore({ indexedDB: new IDBFactory() });
    const started: string[] = [];
    serveEscrow(
      port,
      async () => ({ start: async (code) => void started.push(code), resumeAll: async () => {}, act: async () => {}, retry: async () => {}, stop: async () => {}, stopAll: async () => {} }),
      undefined,
      undefined,
      undefined,
      { restoreInto: (c) => base.restore(c.record, c.password) },
    );
    const client = workerClient(worker);
    for (const identity of [{ ...IDENT, boxPublic: 'cd'.repeat(32) }, { ...IDENT, signPublic: 'ab'.repeat(32) }, { ...IDENT, signSecret: IDENT.signSecret.slice(0, 32) }, { ...IDENT, signSecret: Uint8Array.of(...IDENT.signSecret.slice(0, 32), ...new Uint8Array(32).fill(9)) }]) {
      const armored = await makeBackup({ record: record({ identity }), password: PASSWORD }, key.publicKey, key.fingerprint);
      expect(await client.restore!(await decrypt(armored, key.privateKey))).toEqual({ ok: false, error: 'bad-backup' });
    }
    expect(await base.load(CODE)).toBeNull();
    expect(await base.password(CODE)).toBeNull();
    expect(started).toEqual([]);
    base.close();
  });
});

describe('with escrow-key sync', () => {
  function syncApi() {
    const puts: string[] = [];
    const api: KeySyncApi = {
      readers: async () => [{ id: 'h', publicKey: (await generateBoxKeyPair()).boxPublic }],
      putTrade: async (code) => (puts.push(code), { ok: true }),
      deleteTrade: async () => {},
      listTrades: async () => [],
      getTrade: async () => null,
      getReader: async () => null,
      putReader: async () => ({ id: 'h' }),
    };
    return { api, puts };
  }

  it('both wrappers see every save (key sync around the backup, as the worker composes them), and a restore', async () => {
    const f: string[] = [];
    const up = backupUploader({
      api: { backupKeys: async () => [{ fingerprint: key.fingerprint, publicKey: key.publicKey }], putBackup: async (code) => void f.push(code) },
      pin: { get: async () => key.fingerprint },
      timer: () => undefined,
    });
    const sync = syncApi();
    const base = await openEscrowStore({ indexedDB: new IDBFactory() });
    const store = withKeySync(withBackup(base, up), sync.api);
    await store.createPassword(CODE);
    await store.save(record({ signalSeq: 1 }));
    await store.save(record({ signalSeq: 2 }));
    await up.idle();
    await store.idle();
    expect(f).toEqual([CODE, CODE]);
    expect(sync.puts).toEqual([CODE, CODE]);
    // A trade restored from its backup through the composed store is sealed for the readers too.
    const other = { ...record(), code: 'H4KD-7QWP-2MXN-9RTC' };
    const before = sync.puts.length;
    expect(await store.restore(other, PASSWORD)).toBe(true);
    await store.idle();
    expect(sync.puts.slice(before)).toEqual(['H4KD-7QWP-2MXN-9RTC']);
    base.close();
  });

  it('a backup restore waits for a key-sync restore under way (and so finds its trade), never running beside it', async () => {
    const toWorker: ((e: { data: unknown }) => void)[] = [];
    const toPage: ((e: MessageEvent<FromWorker>) => void)[] = [];
    const port: Port = {
      postMessage: (m) => queueMicrotask(() => toPage.forEach((cb) => cb({ data: structuredClone(m) } as MessageEvent<FromWorker>))),
      addEventListener: (_t, cb) => toWorker.push(cb),
    };
    const worker = {
      postMessage: (m: unknown) => queueMicrotask(() => toWorker.forEach((cb) => cb({ data: structuredClone(m) }))),
      addEventListener: (_t: string, cb: (e: MessageEvent<FromWorker>) => void) => toPage.push(cb),
    } as unknown as Worker;
    const base = await openEscrowStore({ indexedDB: new IDBFactory() });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const order: string[] = [];
    serveEscrow(
      port,
      async () => ({ start: async () => {}, resumeAll: async () => {}, act: async () => {}, retry: async () => {}, stop: async () => {}, stopAll: async () => {} }),
      async () => {
        order.push('sync-start');
        await gate;
        // Key sync writes the trade (a put) before the backup restore runs.
        await base.importPassword(CODE, '7e'.repeat(32));
        await base.save(record({ signalSeq: 500 }));
        order.push('sync-end');
        return [CODE];
      },
      undefined,
      undefined,
      {
        restoreInto: async (c) => {
          order.push('backup');
          return base.restore(c.record, c.password);
        },
      },
    );
    const client = workerClient(worker);
    const synced = client.restoreTrades!(await generateBoxKeyPair());
    await until(() => order.length > 0);
    const text = await decrypt(await makeBackup({ record: record(), password: PASSWORD }, key.publicKey, key.fingerprint), key.privateKey);
    const restored = client.restore!(text);
    await new Promise((r) => setTimeout(r, 20));
    expect(order).toEqual(['sync-start']);
    release();
    expect(await synced).toEqual([CODE]);
    expect(await restored).toEqual({ ok: false, error: 'exists' });
    expect(order).toEqual(['sync-start', 'sync-end', 'backup']);
    expect((await base.load(CODE))?.signalSeq).toBe(500);
    base.close();
  });
});

describe('after a key-sync restore', () => {
  it('the trades key sync brought in are backed up at once (unchanged ones skipped); not on a member\'s device or when none came', async () => {
    const toWorker: ((e: { data: unknown }) => void)[] = [];
    const toPage: ((e: MessageEvent<FromWorker>) => void)[] = [];
    const port: Port = {
      postMessage: (m) => queueMicrotask(() => toPage.forEach((cb) => cb({ data: structuredClone(m) } as MessageEvent<FromWorker>))),
      addEventListener: (_t, cb) => toWorker.push(cb),
    };
    const worker = {
      postMessage: (m: unknown) => queueMicrotask(() => toWorker.forEach((cb) => cb({ data: structuredClone(m) }))),
      addEventListener: (_t: string, cb: (e: MessageEvent<FromWorker>) => void) => toPage.push(cb),
    } as unknown as Worker;
    const puts: string[] = [];
    const up = backupUploader({
      api: { backupKeys: async () => [{ fingerprint: key.fingerprint, publicKey: key.publicKey }], putBackup: async (code) => void puts.push(code) },
      pin: { get: async () => key.fingerprint },
      timer: () => undefined,
    });
    const base = await openEscrowStore({ indexedDB: new IDBFactory() });
    let found: string[] = [];
    serveEscrow(
      port,
      async () => ({ start: async () => {}, resumeAll: async () => {}, act: async () => {}, retry: async () => {}, stop: async () => {}, stopAll: async () => {} }),
      async () => {
        // Key sync writes to the plain store: no backup goes up on these saves.
        for (const code of found) {
          await base.importPassword(code, PASSWORD);
          await base.save({ ...record(), code });
        }
        return found;
      },
      undefined,
      undefined,
      { backupAll: () => backUpEvery(withBackup(base, up), up) },
    );
    const client = workerClient(worker);
    const reader = await generateBoxKeyPair();
    // Nothing came: nothing backed up.
    expect(await client.restoreTrades!(reader)).toEqual([]);
    await up.idle();
    expect(puts).toEqual([]);
    // A member's restore: never backed up from their device.
    found = ['H4KD-7QWP-2MXN-9RTC'];
    expect(await client.restoreTrades!(reader, { member: true })).toEqual(found);
    await new Promise((r) => setTimeout(r, 20));
    await up.idle();
    expect(puts).toEqual([]);
    // The owner's restore: the trade goes up at once, with no save.
    found = [CODE];
    expect(await client.restoreTrades!(reader)).toEqual([CODE]);
    await until(() => puts.length > 0);
    await up.idle();
    expect(puts.sort()).toEqual([CODE, 'H4KD-7QWP-2MXN-9RTC'].sort());
    // Another restore with nothing new: the unchanged trades are skipped.
    found = [];
    found.push(CODE);
    await client.restoreTrades!(reader).catch(() => null);
    await new Promise((r) => setTimeout(r, 20));
    await up.idle();
    expect(puts).toHaveLength(2);
    base.close();
  });
});

describe('the store\'s restore', () => {
  it('a password already stored with no record: refused (add, never put), the password kept and no record written', async () => {
    const base = await openEscrowStore({ indexedDB: new IDBFactory() });
    const existing = await base.createPassword(CODE);
    expect(await base.restore(record(), PASSWORD)).toBe(false);
    expect(await base.password(CODE)).toBe(existing);
    expect(existing).not.toBe(PASSWORD);
    expect(await base.load(CODE)).toBeNull();
    // A record already stored with no password: refused too, nothing changed.
    const other = await openEscrowStore({ indexedDB: new IDBFactory() });
    await other.save(record({ signalSeq: 3 }));
    expect(await other.restore(record({ signalSeq: 50 }), PASSWORD)).toBe(false);
    expect((await other.load(CODE))?.signalSeq).toBe(3);
    expect(await other.password(CODE)).toBeNull();
    base.close();
    other.close();
  });
});

describe('backing up every stored trade (no save needed)', () => {
  it('pin, then trade backed up with no further save', async () => {
    const { port, worker } = (() => {
      const toWorker: ((e: { data: unknown }) => void)[] = [];
      const p: Port = { postMessage: () => undefined, addEventListener: (_t, cb) => toWorker.push(cb) };
      const w = { postMessage: (m: unknown) => queueMicrotask(() => toWorker.forEach((cb) => cb({ data: structuredClone(m) }))), addEventListener: () => undefined } as unknown as Worker;
      return { port: p, worker: w };
    })();
    const puts: { code: string; armored: string }[] = [];
    const api: BackupApi = {
      backupKeys: async () => [{ fingerprint: key.fingerprint, publicKey: key.publicKey }],
      putBackup: async (code, b) => void puts.push({ code, armored: b.armored }),
    };
    const pin = backupPin({ indexedDB: new IDBFactory() });
    const up = backupUploader({ api, pin, timer: () => undefined });
    // A trade saved before any key was pinned: its one save backed up nothing.
    const base = await openEscrowStore({ indexedDB: new IDBFactory() });
    const store = withBackup(base, up);
    await store.createPassword(CODE);
    await store.save(record({ signalSeq: 77 }));
    await up.idle();
    // The worker starts: every stored trade once (still no pin, so nothing).
    await backUpEvery(store, up);
    await up.idle();
    expect(puts).toEqual([]);
    serveEscrow(
      port,
      async () => ({ start: async () => {}, resumeAll: async () => {}, act: async () => {}, retry: async () => {}, stop: async () => {}, stopAll: async () => {} }),
      undefined,
      undefined,
      undefined,
      { backupAll: () => backUpEvery(store, up) },
    );
    const client = workerClient(worker);
    // The settings card pins a key, then asks the worker: the trade is backed up with no further save.
    await pin.set(key.fingerprint);
    client.backupAll!();
    await until(() => puts.length > 0);
    await up.idle();
    expect(puts.map((p) => p.code)).toEqual([CODE]);
    const back = readBackup(await decrypt(puts[0]!.armored, key.privateKey));
    expect(back.record.signalSeq).toBe(77);
    expect(back.password).toBe(await base.password(CODE));
    base.close();
  });

  it('the worker starting skips trades unchanged since their last upload, and closed trades; a save always backs up', async () => {
    const puts: string[] = [];
    const api: BackupApi = {
      backupKeys: async () => [
        { fingerprint: key.fingerprint, publicKey: key.publicKey },
        { fingerprint: other.fingerprint, publicKey: other.publicKey },
      ],
      putBackup: async (code) => void puts.push(code),
    };
    const pinIdb = new IDBFactory();
    const pin = backupPin({ indexedDB: pinIdb });
    await pin.set(key.fingerprint);
    // Each "worker" is a new uploader over the same pin database (a reload keeps the ledger).
    const worker = () => backupUploader({ api, pin, timer: () => undefined, ledger: backupLedger({ indexedDB: pinIdb }) });
    const base = await openEscrowStore({ indexedDB: new IDBFactory() });
    await base.createPassword(CODE);
    const first = worker();
    await withBackup(base, first).save(record({ signalSeq: 1 }));
    await first.idle();
    expect(puts).toHaveLength(1);
    // Reload: nothing changed since that upload, so nothing goes up.
    const second = worker();
    await backUpEvery(withBackup(base, second), second);
    await second.idle();
    expect(puts).toHaveLength(1);
    // A wallet-cache-only change is not in the backup: still skipped.
    const rec = (await base.load(CODE))!;
    await base.save({ ...rec, partyState: { ...rec.partyState!, session: { ...rec.partyState!.session, cache: 'other-cache' } } });
    await backUpEvery(withBackup(base, second), second);
    await second.idle();
    expect(puts).toHaveLength(1);
    // A change stored without a backup going up (the last one failed, then a reload): backed up.
    await base.save(record({ signalSeq: 2 }));
    const third = worker();
    await backUpEvery(withBackup(base, third), third);
    await third.idle();
    expect(puts).toHaveLength(2);
    // Another key pinned: the same content goes up again, to it.
    await pin.set(other.fingerprint);
    await backUpEvery(withBackup(base, third), third);
    await third.idle();
    expect(puts).toHaveLength(3);
    // A save backs up even when nothing changed.
    await withBackup(base, third).save(record({ signalSeq: 2 }));
    await third.idle();
    expect(puts).toHaveLength(4);
    // A trade this device has seen closed is not backed up at start.
    await base.save(record({ signalSeq: 3, closedSeenAt: 1_000 }));
    const fourth = worker();
    await backUpEvery(withBackup(base, fourth), fourth);
    await fourth.idle();
    expect(puts).toHaveLength(4);
    base.close();
  });

  it('a failed upload (5xx or 413) leaves no ledger record, so the next start uploads the trade again', async () => {
    for (const status of [503, 413]) {
      let failing = true;
      const puts: string[] = [];
      const api: BackupApi = {
        backupKeys: async () => [{ fingerprint: key.fingerprint, publicKey: key.publicKey }],
        putBackup: async (code) => {
          if (failing) throw Object.assign(new Error(`api ${status}`), { status });
          puts.push(code);
        },
      };
      const pinIdb = new IDBFactory();
      const pin = backupPin({ indexedDB: pinIdb });
      await pin.set(key.fingerprint);
      const ledger = backupLedger({ indexedDB: pinIdb });
      const base = await openEscrowStore({ indexedDB: new IDBFactory() });
      await base.createPassword(CODE);
      const first = backupUploader({ api, pin, timer: () => undefined, ledger });
      await withBackup(base, first).save(record({ signalSeq: 5 }));
      await first.idle();
      expect(puts, String(status)).toEqual([]);
      expect(await ledger.last(CODE), String(status)).toBeNull();
      // Reload, the API answers again: the start uploads the unchanged trade, then records it.
      failing = false;
      const second = backupUploader({ api, pin, timer: () => undefined, ledger });
      await backUpEvery(withBackup(base, second), second);
      await second.idle();
      expect(puts, String(status)).toEqual([CODE]);
      expect(await ledger.last(CODE)).toMatch(/^[0-9a-f]{64}$/);
      base.close();
    }
  });

  it('a key re-issued under the same primary fingerprint gets a fresh upload at start', async () => {
    let served = key.publicKey;
    const puts: string[] = [];
    const api: BackupApi = {
      backupKeys: async () => [{ fingerprint: key.fingerprint, publicKey: served }],
      putBackup: async (_c, b) => void puts.push(b.armored),
    };
    // The same primary key with a new encryption subkey: same fingerprint, different key served.
    const priv = await openpgp.readPrivateKey({ armoredKey: key.privateKey });
    const reissued = (await priv.addSubkey({ type: 'curve25519' })).toPublic().armor();
    expect((await openpgp.readKey({ armoredKey: reissued })).getFingerprint()).toBe(key.fingerprint);
    const pinIdb = new IDBFactory();
    const pin = backupPin({ indexedDB: pinIdb });
    await pin.set(key.fingerprint);
    const ledger = backupLedger({ indexedDB: pinIdb });
    const base = await openEscrowStore({ indexedDB: new IDBFactory() });
    await base.createPassword(CODE);
    const first = backupUploader({ api, pin, timer: () => undefined, ledger });
    await withBackup(base, first).save(record());
    await first.idle();
    expect(puts).toHaveLength(1);
    // Same key served: skipped.
    const second = backupUploader({ api, pin, timer: () => undefined, ledger });
    await backUpEvery(withBackup(base, second), second);
    await second.idle();
    expect(puts).toHaveLength(1);
    // Re-issued key served: uploaded again.
    served = reissued;
    const third = backupUploader({ api, pin, timer: () => undefined, ledger });
    await backUpEvery(withBackup(base, third), third);
    await third.idle();
    expect(puts).toHaveLength(2);
    base.close();
  });

  it('the worker starting backs up every stored trade once, with a pin already set', async () => {
    const puts: string[] = [];
    const api: BackupApi = {
      backupKeys: async () => [{ fingerprint: key.fingerprint, publicKey: key.publicKey }],
      putBackup: async (code) => void puts.push(code),
    };
    const base = await openEscrowStore({ indexedDB: new IDBFactory() });
    await base.createPassword(CODE);
    await base.save(record());
    const up = backupUploader({ api, pin: { get: async () => key.fingerprint }, timer: () => undefined });
    await backUpEvery(withBackup(base, up), up);
    await up.idle();
    expect(puts).toEqual([CODE]);
    base.close();
  });
});
