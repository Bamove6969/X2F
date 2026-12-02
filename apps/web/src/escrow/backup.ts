/**
 * Plan 6 Task 18 (spec 6.4): the escrow-key backup, encrypted on the device to the user's own PGP
 * key, and the restore on a new device after the old one is lost.
 *
 * - `makeBackup` encrypts one trade's escrow record and its wallet password (R27) to the public key
 *   whose fingerprint this device pinned (backupPin.ts). A key with any other fingerprint is
 *   `wrong-key`: the API serves the key, so it could serve its own; the pin is the device's.
 * - The API stores only the armored ciphertext (`PUT /v1/trades/:code/escrow-backup`); it never
 *   sees a key share, a wallet password or any other part of the record.
 * - Restoring: the user decrypts the backup with their own PGP key, outside X2F, and pastes the text
 *   (`readBackup`). The record is marked `restored`, and the runtime's first run of it goes through
 *   `restoredForRun`: a fresh export/import round before any build or co-sign (R26).
 *
 * Nothing here logs, and no error carries the record, the password or the plaintext.
 */
import { freshRoundAfterRestore, RESTORE_SEQ_GAP } from '@x2f/escrow';
import { normalizeTradeCode } from '@x2f/core';
import sodium from 'libsodium-wrappers';
import { decode, encode, type EscrowRecord, type EscrowStore } from './store.js';

/** The API's limit on one stored backup (armored), and so the device's. */
export const BACKUP_MAX_BYTES = 64 * 1024;
/** The first line of a backup's plaintext: what a pasted text must start with. */
export const BACKUP_HEADER = 'X2F escrow backup v1';
/** How long the device reuses the account's key list before asking the API again. */
export const BACKUP_KEY_TTL_MS = 10 * 60_000;

export type BackupErrorCode = 'wrong-key' | 'bad-key' | 'too-large' | 'bad-backup';

export class BackupError extends Error {
  constructor(readonly code: BackupErrorCode) {
    super(code);
    this.name = 'BackupError';
  }
}

/** What a backup holds: one trade's record and its wallet password (the saved wallet opens only with it). */
export interface BackupContent {
  record: EscrowRecord;
  password: string;
}

const PASSWORD = /^[0-9a-f]{64}$/;
const FINGERPRINT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** A fingerprint as the API and the pin keep it: lower-case hex, nothing else; null otherwise. */
export function normalFingerprint(fp: string): string | null {
  const f = fp.trim().toLowerCase();
  return FINGERPRINT.test(f) ? f : null;
}

/** openpgp is large: loaded only when a backup is made (in the escrow worker). */
const loadPgp = () => import('openpgp');

/**
 * The armored PGP message of `content`, encrypted to `publicKeyArmored` only. Throws `wrong-key`
 * when that key's fingerprint is not `expectedFingerprint`, `bad-key` when it cannot be read or
 * cannot encrypt (expired, revoked, no encryption subkey), `too-large` above BACKUP_MAX_BYTES.
 */
export async function makeBackup(content: BackupContent, publicKeyArmored: string, expectedFingerprint: string): Promise<string> {
  const expected = normalFingerprint(expectedFingerprint);
  if (expected === null) throw new BackupError('wrong-key');
  if (content.record.v !== 1 || !PASSWORD.test(content.password)) throw new BackupError('bad-backup');
  const pgp = await loadPgp();
  let key: Awaited<ReturnType<typeof pgp.readKey>>;
  try {
    key = await pgp.readKey({ armoredKey: publicKeyArmored });
  } catch {
    throw new BackupError('bad-key');
  }
  if (key.isPrivate()) throw new BackupError('bad-key');
  if (key.getFingerprint().toLowerCase() !== expected) throw new BackupError('wrong-key');
  const body = new TextDecoder().decode(encode({ v: 1, record: withoutWalletCache(content.record), password: content.password }));
  let armored: string;
  try {
    armored = await pgp.encrypt({
      message: await pgp.createMessage({ text: `${BACKUP_HEADER}\n${body}\n` }),
      encryptionKeys: key,
      // Not compressed (security review nit 5): the keys-only record fits uncompressed.
      format: 'armored',
    });
  } catch {
    throw new BackupError('bad-key');
  }
  if (new TextEncoder().encode(armored).length > BACKUP_MAX_BYTES) throw new BackupError('too-large');
  return armored;
}

/**
 * The record with its wallet's cache left out: the keys only (a few KiB; a real cache is hundreds of
 * KiB and grows with the chain, far past the API's 64 KiB). The restored wallet opens from its keys
 * and scans the chain again (@x2f/escrow SavedSession), so it holds no multisig nonce from before the
 * loss at all; its key images come back with the fresh export/import round `restoredForRun` asks for.
 */
function withoutWalletCache(rec: EscrowRecord): EscrowRecord {
  if (rec.partyState === null) return rec;
  return { ...rec, partyState: { ...rec.partyState, session: { ...rec.partyState.session, cache: '' } } };
}

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

/**
 * The record and password in a backup's decrypted text, the record marked `restored`. Anything that
 * is not a whole backup made by makeBackup is `bad-backup` (never says which part).
 */
export function readBackup(decryptedText: string): BackupContent {
  const text = decryptedText.replace(/\r\n/g, '\n').trim();
  if (!text.startsWith(`${BACKUP_HEADER}\n`)) throw new BackupError('bad-backup');
  let v: unknown;
  try {
    v = decode(new TextEncoder().encode(text.slice(BACKUP_HEADER.length + 1)));
  } catch {
    throw new BackupError('bad-backup');
  }
  if (!isRecord(v) || v.v !== 1 || typeof v.password !== 'string' || !PASSWORD.test(v.password) || !isRecord(v.record)) throw new BackupError('bad-backup');
  const r = v.record;
  const id = r.identity;
  const ok =
    r.v === 1 &&
    typeof r.code === 'string' &&
    normalizeTradeCode(r.code) === r.code &&
    (r.role === 'buyer' || r.role === 'seller') &&
    isRecord(id) &&
    typeof id.signPublic === 'string' &&
    typeof id.boxPublic === 'string' &&
    id.signSecret instanceof Uint8Array &&
    id.boxSecret instanceof Uint8Array &&
    isRecord(r.deal) &&
    typeof r.signalSeq === 'number' &&
    Number.isSafeInteger(r.signalSeq) &&
    (r.partyState === null || isRecord(r.partyState));
  if (!ok) throw new BackupError('bad-backup');
  const record = { ...(r as unknown as EscrowRecord), restored: true };
  return { record, password: v.password };
}

/**
 * Security review (optional item): the restored identity's secret keys are the ones its public keys
 * name (an Ed25519 signing pair and its X25519 box pair), so a backup cannot pair one trade's public
 * identity with other secrets. The runtime then verifies the moderation-signed attestation against
 * this identity before anything else runs, as on every start (participants-mismatch otherwise).
 */
export async function identityMatches(rec: EscrowRecord): Promise<boolean> {
  await sodium.ready;
  const id = rec.identity;
  try {
    if (id.signSecret.length !== 64 || id.boxSecret.length !== 32) return false;
    // An Ed25519 secret key is its seed then its public key: both must give the named public key.
    const fromSeed = sodium.crypto_sign_seed_keypair(id.signSecret.slice(0, 32)).publicKey;
    if (sodium.to_hex(id.signSecret.slice(32)) !== sodium.to_hex(fromSeed)) return false;
    const signPublic = sodium.to_hex(fromSeed);
    const boxPublic = sodium.to_hex(sodium.crypto_scalarmult_base(id.boxSecret));
    return signPublic === id.signPublic && boxPublic === id.boxPublic;
  } catch {
    return false;
  }
}

/**
 * The record a restored trade's first run uses (and stores before anything else): the party state
 * starts a fresh export/import round before any build or co-sign (@x2f/escrow
 * freshRoundAfterRestore, R26), both seqs jump past anything the lost device may have sent after the
 * backup, and the trade chat is prepared again (its keys were on the lost device). `restored` is
 * cleared: once stored, a reload resumes it like any other record.
 */
export function restoredForRun(rec: EscrowRecord): EscrowRecord {
  const out: EscrowRecord = structuredClone(rec);
  delete out.restored;
  delete out.chatPrepared;
  out.signalSeq = rec.signalSeq + RESTORE_SEQ_GAP;
  out.partyState = rec.partyState === null ? null : freshRoundAfterRestore(rec.partyState);
  return out;
}

// ── Uploading: after every saved state change ───────────────────────────────

/** One of the account's PGP keys the API offers for backups. */
export interface BackupKey {
  fingerprint: string;
  publicKey: string;
}

export interface BackupApi {
  /** The account's usable PGP public keys (empty: none). */
  backupKeys(): Promise<BackupKey[]>;
  putBackup(code: string, body: { armored: string; version: number }): Promise<void>;
}

/** The fingerprint this device pinned for backups, or null (backupPin.ts). */
export interface BackupPinReader {
  get(): Promise<string | null>;
}

/**
 * What this device last backed up for each trade, as a digest of the pinned fingerprint and the
 * backed-up content (backupPin.ts keeps it across reloads). Only a digest: no key material.
 */
export interface BackupLedger {
  last(code: string): Promise<string | null>;
  mark(code: string, digest: string): Promise<void>;
}

/** A ledger that lasts as long as the uploader (the default; the worker passes backupLedger()). */
export function memoryLedger(): BackupLedger {
  const m = new Map<string, string>();
  return { last: async (code) => m.get(code) ?? null, mark: async (code, d) => void m.set(code, d) };
}

/**
 * A failure that the same content would hit again (a request the API refuses as such, a member's
 * session refused as owner-only (403), a key that will not encrypt, a backup too large or not
 * whole): not retried until the next save. A 409
 * (another version raced), a 5xx, a network fault or a timeout is retried.
 */
export function isDeterministicFailure(e: unknown): boolean {
  if (e instanceof BackupError) return e.code === 'bad-key' || e.code === 'too-large' || e.code === 'bad-backup';
  const status = (e as { status?: unknown } | null)?.status;
  return status === 400 || status === 403 || status === 404 || status === 413;
}

export interface BackupUploader {
  /**
   * Backs up `code` again soon, from what `read` gives then (null: nothing to back up).
   * `unlessUnchanged`: skip it when the content and pinned key are what last went up (a save of
   * the trade in the meantime clears this).
   */
  schedule(code: string, read: () => Promise<BackupContent | null>, opts?: { unlessUnchanged?: boolean }): void;
  /** Resolves once nothing is running (tests; a retry waiting on its timer does not count). */
  idle(): Promise<void>;
}

/** The first retry of a failed upload waits this long; each next one twice as long, up to BACKUP_RETRY_MAX_MS. */
export const BACKUP_RETRY_MS = 30_000;
export const BACKUP_RETRY_MAX_MS = 30 * 60_000;

/** A timer the uploader's retries run on (setTimeout by default; tests pass their own). */
export type RetryTimer = (fn: () => void, ms: number) => unknown;

/**
 * Uploads each trade's latest backup, one at a time per trade; a save while one is running asks for
 * one more run afterwards (never a queue of stale ones). Backs up only to the pinned key, and only
 * when the API still offers that key: without a pin, or with a pin the API no longer offers, it
 * uploads nothing (and the settings card says backups stopped). `version` is the device clock in ms,
 * always above the last one sent for the trade.
 *
 * Security review B1: a failed backup (the API or the network, a key that will not read) is tried
 * again on its own, BACKUP_RETRY_MS later and then twice as long each time up to
 * BACKUP_RETRY_MAX_MS, until one goes through; a save in between runs at once and starts the wait
 * over. Nothing about a failure is logged.
 */
export function backupUploader(o: { api: BackupApi; pin: BackupPinReader; now?: () => number; timer?: RetryTimer; ledger?: BackupLedger }): BackupUploader {
  const now = o.now ?? Date.now;
  const ledger = o.ledger ?? memoryLedger();
  const timer: RetryTimer = o.timer ?? ((fn, ms) => setTimeout(fn, ms));
  const runs = new Map<string, { dirty: boolean; unlessUnchanged: boolean; read: () => Promise<BackupContent | null>; done: Promise<void> }>();
  const lastVersion = new Map<string, number>();
  /** Per trade: the wait before its next retry, and the generation of the retry timer in force. */
  const retry = new Map<string, { delay: number; gen: number }>();
  let keys: { at: number; list: Promise<BackupKey[]> } | null = null;
  const backupKeys = (): Promise<BackupKey[]> => {
    if (keys === null || now() - keys.at >= BACKUP_KEY_TTL_MS) {
      const list = o.api.backupKeys();
      keys = { at: now(), list };
      list.catch(() => (keys = null));
    }
    return keys.list;
  };
  const once = async (code: string, read: () => Promise<BackupContent | null>, unlessUnchanged: boolean): Promise<void> => {
    const pinned = await o.pin.get();
    const fp = pinned === null ? null : normalFingerprint(pinned);
    if (fp === null) return;
    const content = await read();
    if (content === null) return;
    const key = (await backupKeys()).find((k) => normalFingerprint(k.fingerprint) === fp);
    if (!key) return;
    // The served key itself is in the digest: a key re-issued under the same primary fingerprint
    // (a new encryption subkey) gets a fresh upload.
    const d = await digest(fp, key.publicKey, content);
    if (unlessUnchanged && (await ledger.last(code).catch(() => null)) === d) return;
    const armored = await makeBackup(content, key.publicKey, fp);
    const version = Math.max(now(), (lastVersion.get(code) ?? 0) + 1);
    lastVersion.set(code, version);
    await o.api.putBackup(code, { armored, version });
    await ledger.mark(code, d).catch(() => undefined);
  };
  const up: BackupUploader = {
    schedule(code, read, opts = {}) {
      const unlessUnchanged = opts.unlessUnchanged === true;
      const run = runs.get(code);
      if (run) {
        // A save asks for a backup whatever the ledger says; a pending one stays a save's.
        run.unlessUnchanged = (run.dirty ? run.unlessUnchanged : true) && unlessUnchanged;
        run.dirty = true;
        run.read = read;
        return;
      }
      const r = { dirty: true, unlessUnchanged, read, done: Promise.resolve() };
      runs.set(code, r);
      r.done = (async () => {
        let failed: 'no' | 'retry' | 'final' = 'no';
        while (r.dirty) {
          r.dirty = false;
          const skip = r.unlessUnchanged;
          r.unlessUnchanged = false;
          failed = await once(code, r.read, skip).then(
            () => 'no' as const,
            (e: unknown) => (isDeterministicFailure(e) ? ('final' as const) : ('retry' as const)),
          );
        }
        runs.delete(code);
        const prev = retry.get(code);
        // Done, or a failure the same content would hit again: nothing retried until the next save.
        if (failed !== 'retry') {
          retry.delete(code);
          return;
        }
        const delay = prev ? Math.min(prev.delay * 2, BACKUP_RETRY_MAX_MS) : BACKUP_RETRY_MS;
        const gen = (prev?.gen ?? 0) + 1;
        retry.set(code, { delay, gen });
        const read = r.read;
        timer(() => {
          // Only the latest failure's timer runs; a later success cleared it.
          if (retry.get(code)?.gen === gen) up.schedule(code, read);
        }, delay);
      })();
    },
    async idle() {
      while (runs.size > 0) await Promise.all([...runs.values()].map((r) => r.done));
    },
  };
  return up;
}

/** The ledger's digest of a backup: SHA-256 over the pinned fingerprint, the served key and what the backup holds. */
async function digest(fp: string, publicKey: string, content: BackupContent): Promise<string> {
  const body = encode({ fp, publicKey: publicKey.replace(/\r\n/g, '\n').trim(), record: withoutWalletCache(content.record), password: content.password });
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', body));
  return Array.from(h, (x) => x.toString(16).padStart(2, '0')).join('');
}

/**
 * What the uploader reads for `code` from `store`: the stored record and password, as a resume
 * would. `skipClosed`: nothing for a trade this device has seen closed.
 */
function storedContent(store: EscrowStore, code: string, skipClosed = false): () => Promise<BackupContent | null> {
  return async () => {
    const record = await store.load(code);
    if (record === null || (skipClosed && typeof record.closedSeenAt === 'number')) return null;
    const password = await store.password(code);
    return password === null ? null : { record, password };
  };
}

/**
 * `store`, backing a trade up after each of its saves (never before the save is stored, never
 * holding the save up). The backup reads the stored record and password again, so it holds what
 * the device would resume from.
 */
export function withBackup(store: EscrowStore, uploader: BackupUploader): EscrowStore {
  return {
    ...store,
    async save(rec) {
      await store.save(rec);
      uploader.schedule(rec.code, storedContent(store, rec.code));
    },
  };
}

/**
 * Security review B1: backs up every trade the store holds now, with no save needed: when a key is
 * pinned (the settings card asks the worker), and once when the worker starts (a trade whose last
 * backup failed before a reload, or that was saved before any pin). Skips a trade whose content
 * and pinned key are what last went up (the ledger), and a trade this device has seen closed.
 */
export async function backUpEvery(store: EscrowStore, uploader: BackupUploader): Promise<void> {
  for (const code of await store.codes()) uploader.schedule(code, storedContent(store, code, true), { unlessUnchanged: true });
}

/** The API side of the uploader (worker fetch, same origin, bounded like the escrow API). */
export function httpBackupApi(f: typeof fetch = (u, i) => fetch(u, i), timeoutMs = 15_000): BackupApi & { getBackup(code: string): Promise<{ armored: string; version: number } | null> } {
  const call = (url: string, init: RequestInit = {}): Promise<Response> =>
    f(url, {
      ...init,
      credentials: 'same-origin',
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { accept: 'application/json', ...(init.body ? { 'content-type': 'application/json' } : {}) },
    });
  const fail = (res: Response): never => {
    throw Object.assign(new Error(`api ${res.status}`), { status: res.status });
  };
  return {
    async backupKeys() {
      const res = await call('/v1/account/escrow-backup-key');
      if (!res.ok) return fail(res);
      const b = (await res.json()) as { keys?: unknown } | null;
      const list = Array.isArray(b?.keys) ? b.keys : [];
      return list.filter((k): k is BackupKey => isRecord(k) && typeof k.fingerprint === 'string' && typeof k.publicKey === 'string');
    },
    async putBackup(code, body) {
      const res = await call(`/v1/trades/${encodeURIComponent(code)}/escrow-backup`, { method: 'PUT', body: JSON.stringify(body) });
      if (!res.ok) fail(res);
    },
    async getBackup(code) {
      const res = await call(`/v1/trades/${encodeURIComponent(code)}/escrow-backup`);
      if (res.status === 204) return null;
      if (!res.ok) return fail(res);
      const b = (await res.json()) as { armored?: unknown; version?: unknown } | null;
      return typeof b?.armored === 'string' && typeof b.version === 'number' ? { armored: b.armored, version: b.version } : null;
    },
  };
}
