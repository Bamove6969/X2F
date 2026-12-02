/**
 * Plan 6 Task 18: the PGP key this device backs escrow keys up to, pinned by its fingerprint in
 * IndexedDB `x2f-backup-pin`. The page pins it only after showing it to the user ("Back up to your
 * PGP key ending ..."); the escrow worker reads it before every backup (backup.ts). The API serves
 * the account's keys, so without this pin it could hand the device a key of its own.
 *
 * A plain module (no openpgp, no escrow engine): the settings page imports it.
 */
export const PIN_DB = 'x2f-backup-pin';
const STORE = 'pin';
const KEY = 'fingerprint';

const FINGERPRINT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export interface BackupPin {
  get(): Promise<string | null>;
  /** Pins `fingerprint` (lower-case hex); the user saw it and chose it. */
  set(fingerprint: string): Promise<void>;
}

function open(idb: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const r = idb.open(PIN_DB, 1);
    r.onupgradeneeded = () => {
      if (!r.result.objectStoreNames.contains(STORE)) r.result.createObjectStore(STORE);
    };
    r.onsuccess = () => {
      const db = r.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
    r.onerror = (e) => {
      e.preventDefault();
      reject(new Error('backup pin unavailable'));
    };
    r.onblocked = () => reject(new Error('backup pin unavailable'));
  });
}

export function backupPin(o: { indexedDB?: IDBFactory } = {}): BackupPin {
  const idb = (): IDBFactory => {
    const f = o.indexedDB ?? globalThis.indexedDB;
    if (!f) throw new Error('backup pin unavailable');
    return f;
  };
  return {
    async get() {
      const db = await open(idb());
      try {
        const v = await new Promise<unknown>((resolve, reject) => {
          const r = db.transaction(STORE).objectStore(STORE).get(KEY);
          r.onsuccess = () => resolve(r.result);
          r.onerror = () => reject(new Error('backup pin unavailable'));
        });
        return typeof v === 'string' && FINGERPRINT.test(v) ? v : null;
      } finally {
        db.close();
      }
    },
    async set(fingerprint) {
      const fp = fingerprint.trim().toLowerCase();
      if (!FINGERPRINT.test(fp)) throw new Error('not a fingerprint');
      const db = await open(idb());
      try {
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction(STORE, 'readwrite');
          tx.objectStore(STORE).put(fp, KEY);
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(new Error('backup pin unavailable'));
          tx.onabort = () => reject(new Error('backup pin unavailable'));
        });
      } finally {
        db.close();
      }
    },
  };
}

/**
 * What the escrow worker last backed up for each trade (backup.ts BackupLedger), in the same
 * database as the pin, under `uploaded:<code>`: a SHA-256 hex digest only, never key material.
 * It lets the worker's start skip trades unchanged since their last upload.
 */
export function backupLedger(o: { indexedDB?: IDBFactory } = {}): { last(code: string): Promise<string | null>; mark(code: string, digest: string): Promise<void> } {
  const idb = (): IDBFactory => {
    const f = o.indexedDB ?? globalThis.indexedDB;
    if (!f) throw new Error('backup pin unavailable');
    return f;
  };
  const at = (code: string) => `uploaded:${code}`;
  return {
    async last(code) {
      const db = await open(idb());
      try {
        const v = await new Promise<unknown>((resolve, reject) => {
          const r = db.transaction(STORE).objectStore(STORE).get(at(code));
          r.onsuccess = () => resolve(r.result);
          r.onerror = () => reject(new Error('backup pin unavailable'));
        });
        return typeof v === 'string' && /^[0-9a-f]{64}$/.test(v) ? v : null;
      } finally {
        db.close();
      }
    },
    async mark(code, digest) {
      const db = await open(idb());
      try {
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction(STORE, 'readwrite');
          tx.objectStore(STORE).put(digest, at(code));
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(new Error('backup pin unavailable'));
          tx.onabort = () => reject(new Error('backup pin unavailable'));
        });
      } finally {
        db.close();
      }
    },
  };
}

/** The whole fingerprint, upper case, in fours (what the user compares against their own key). */
export function fingerprintFull(fingerprint: string): string {
  return (fingerprint.replace(/\s/g, '').toUpperCase().match(/.{1,4}/g) ?? []).join(' ');
}

/** The end of a fingerprint the user is shown: its last 16 hex digits, upper case, in fours. */
export function fingerprintEnd(fingerprint: string): string {
  return (fingerprint.slice(-16).toUpperCase().match(/.{1,4}/g) ?? []).join(' ');
}
