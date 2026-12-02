// Plan 6 Task 18 (spec 6.4): the escrow-key backup, encrypted on the device to the user's own PGP
// key. The round trip through a test key pair, `wrong-key` for a swapped key, a restored record that
// runs a fresh export/import round before any co-sign, no plaintext secret in the armored text, and
// the uploader that backs up only to the key this device pinned.
import type { PartyArgs, PartyState } from '@x2f/escrow';
import { RESTORE_SEQ_GAP } from '@x2f/escrow';
import { IDBFactory } from 'fake-indexeddb';
import * as openpgp from 'openpgp';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  BACKUP_HEADER,
  BackupError,
  backupUploader,
  makeBackup,
  readBackup,
  restoredForRun,
  withBackup,
  type BackupApi,
  type BackupContent,
} from '../src/escrow/backup.js';
import { backupPin, fingerprintEnd } from '../src/escrow/backupPin.js';
import { openEscrowStore, type EscrowRecord } from '../src/escrow/store.js';
import { workerClient } from '../src/escrow/useEscrow.js';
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

const SIGN_SECRET = new Uint8Array(64).map((_, i) => (i * 7 + 3) & 0xff);
const BOX_SECRET = new Uint8Array(32).map((_, i) => (i * 11 + 5) & 0xff);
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
    identity: { signPublic: 'ab'.repeat(32), boxPublic: 'cd'.repeat(32), signSecret: SIGN_SECRET, boxSecret: BOX_SECRET },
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
    for (const secret of [hex(SIGN_SECRET), hex(BOX_SECRET), PASSWORD, SESSION_KEYS, 'signSecret', BACKUP_HEADER.replace(/\s/g, '')]) {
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
    const up = backupUploader({ api, pin: { get: async () => key.fingerprint }, now: () => 5 });
    up.schedule(CODE, content);
    await up.idle();
    fail = false;
    up.schedule(CODE, content);
    await up.idle();
    expect(puts).toEqual([6]);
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
      (c) => base.restore(c.record, c.password),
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
});
