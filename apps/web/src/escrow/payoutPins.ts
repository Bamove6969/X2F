/**
 * payoutPins (Plan 6 Task 17): the buyer's own payout addresses, pinned on this device, in
 * IndexedDB `x2f-payout-pins`.
 *
 * An address is pinned when the user adds a wallet on this device (walletRecord.ts, the address
 * as typed here), or when the user confirms "Is this your wallet 4AdUnd…k3Fzq9Xs?" the first time this
 * device is about to be paid at an address the API listed (the escrow worker's `confirm-payout`).
 * The escrow runtime gives cosignPolicy the buyer's `own.payout` only from a pinned address, so an
 * API that swaps the buyer's payout (in the wallet list and the attestation alike) gets no
 * co-signature for a release to it: the device asks first, and never settles silently.
 *
 * The pin is local: removing a wallet on the API removes no pin, so a trade already started with
 * it still settles. A new device starts with no pins and asks once per wallet. Nothing here is
 * ever removed by the API; losing the database only means the device asks again (fail closed).
 *
 * Wrapped like escrowStore: each value is stored as { iv, ct } under one non-extractable
 * AES-256-GCM key kept in the same database, with the address bound in as additional data, so a
 * record copied under another address does not open (and is not a pin).
 */

export const PINS_DB_NAME = 'x2f-payout-pins';
export const PINS = 'pins';
export const PIN_KEYS = 'keys';
const KEY_ID = 'wrap';
const DB_VERSION = 1;
/** The longest address pinned (as ui/addressEnd MAX_ADDRESS_LENGTH and the runtime's confirmed record). */
const MAX_ADDRESS = 256;
const MAX_LABEL = 200;

export interface PayoutPin {
  address: string;
  /** The wallet's name when it was pinned ('' when none was known). */
  label: string;
  /** Device clock (ms) when this device first pinned the address. */
  pinnedAt: number;
}

export interface PayoutPins {
  /** Pins `address` (kept as given). A second pin of the same address keeps the first record. */
  pin(address: string, label?: string): Promise<void>;
  /** True only for an address this device pinned. Never throws: any failure is false (fail closed). */
  isPinned(address: string): Promise<boolean>;
  list(): Promise<PayoutPin[]>;
}

export class PayoutPinsError extends Error {
  constructor(readonly code: 'bad-address' | 'unavailable') {
    super(code);
    this.name = 'PayoutPinsError';
  }
}

interface Wrapped {
  iv: Uint8Array<ArrayBuffer>;
  ct: ArrayBuffer;
}

const pinnable = (a: unknown): a is string => typeof a === 'string' && a !== '' && a.length <= MAX_ADDRESS && a.trim() === a;

function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error ?? new PayoutPinsError('unavailable'));
  });
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new PayoutPinsError('unavailable'));
    tx.onabort = () => reject(tx.error ?? new PayoutPinsError('unavailable'));
  });
}

function openDb(idb: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    let r: IDBOpenDBRequest;
    try {
      r = idb.open(PINS_DB_NAME, DB_VERSION);
    } catch {
      reject(new PayoutPinsError('unavailable'));
      return;
    }
    r.onupgradeneeded = () => {
      const db = r.result;
      for (const name of [PINS, PIN_KEYS]) if (!db.objectStoreNames.contains(name)) db.createObjectStore(name);
    };
    r.onsuccess = () => {
      const db = r.result;
      // Another tab's upgrade or delete is never stalled by this one.
      db.onversionchange = () => db.close();
      resolve(db);
    };
    r.onerror = (e) => {
      e.preventDefault();
      reject(new PayoutPinsError('unavailable'));
    };
    r.onblocked = () => reject(new PayoutPinsError('unavailable'));
  });
}

/** The wrapping key, made once (non-extractable); `make` false: a missing key is no key (nothing is pinned). */
async function wrapKey(db: IDBDatabase, subtle: SubtleCrypto, make: boolean): Promise<CryptoKey | null> {
  const existing = await req(db.transaction(PIN_KEYS).objectStore(PIN_KEYS).get(KEY_ID));
  if (existing instanceof CryptoKey) return existing;
  if (!make) return null;
  const fresh = await subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  // get-then-put in one transaction: two tabs (or the page and the worker) end up with one key.
  const tx = db.transaction(PIN_KEYS, 'readwrite');
  const store = tx.objectStore(PIN_KEYS);
  let chosen: CryptoKey = fresh;
  const got = store.get(KEY_ID);
  got.onsuccess = () => {
    if (got.result instanceof CryptoKey) chosen = got.result;
    else store.put(fresh, KEY_ID);
  };
  await done(tx);
  return chosen;
}

const aad = (address: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(`x2f-payout-pins/v1\0${PINS}\0${address}`);

/**
 * Opens the pins. Each call opens the database and closes it again, so neither the page nor the
 * worker holds a connection that could stall another tab's upgrade.
 */
export function openPayoutPins(o: { indexedDB?: IDBFactory; crypto?: Crypto; now?: () => number } = {}): PayoutPins {
  const idb = o.indexedDB ?? globalThis.indexedDB;
  const cr = o.crypto ?? globalThis.crypto;
  const now = o.now ?? (() => Date.now());

  const withDb = async <T>(fn: (db: IDBDatabase) => Promise<T>): Promise<T> => {
    if (!idb || !cr?.subtle) throw new PayoutPinsError('unavailable');
    const db = await openDb(idb);
    try {
      return await fn(db);
    } finally {
      db.close();
    }
  };

  const read = async (key: CryptoKey, address: string, raw: unknown): Promise<PayoutPin | null> => {
    const w = raw as Partial<Wrapped> | null | undefined;
    if (!w || !(w.iv instanceof Uint8Array) || !(w.ct instanceof ArrayBuffer)) return null;
    let plain: ArrayBuffer;
    try {
      plain = await cr.subtle.decrypt({ name: 'AES-GCM', iv: w.iv, additionalData: aad(address) }, key, w.ct);
    } catch {
      return null;
    }
    const v = JSON.parse(new TextDecoder().decode(plain)) as Partial<PayoutPin> | null;
    if (!v || v.address !== address || typeof v.label !== 'string' || typeof v.pinnedAt !== 'number') return null;
    return { address: v.address, label: v.label, pinnedAt: v.pinnedAt };
  };

  return {
    async pin(address, label = '') {
      if (!pinnable(address)) throw new PayoutPinsError('bad-address');
      await withDb(async (db) => {
        const key = (await wrapKey(db, cr.subtle, true))!;
        const have = await req(db.transaction(PINS).objectStore(PINS).get(address));
        if ((await read(key, address, have)) !== null) return;
        const rec: PayoutPin = { address, label: typeof label === 'string' ? label.slice(0, MAX_LABEL) : '', pinnedAt: now() };
        const iv = cr.getRandomValues(new Uint8Array(12));
        const ct = await cr.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad(address) }, key, new TextEncoder().encode(JSON.stringify(rec)));
        const tx = db.transaction(PINS, 'readwrite');
        tx.objectStore(PINS).put({ iv, ct } satisfies Wrapped, address);
        await done(tx);
      });
    },
    async isPinned(address) {
      if (!pinnable(address)) return false;
      try {
        return await withDb(async (db) => {
          const key = await wrapKey(db, cr.subtle, false);
          if (key === null) return false;
          const raw = await req(db.transaction(PINS).objectStore(PINS).get(address));
          return (await read(key, address, raw)) !== null;
        });
      } catch {
        return false;
      }
    },
    async list() {
      return withDb(async (db) => {
        const key = await wrapKey(db, cr.subtle, false);
        if (key === null) return [];
        const keys = await req(db.transaction(PINS).objectStore(PINS).getAllKeys());
        const out: PayoutPin[] = [];
        for (const k of keys) {
          if (typeof k !== 'string') continue;
          const raw = await req(db.transaction(PINS).objectStore(PINS).get(k));
          const p = await read(key, k, raw);
          if (p !== null) out.push(p);
        }
        return out;
      });
    },
  };
}

/**
 * The page's pin for an address the user typed on this device (walletRecord.ts): best effort, never
 * throws. A pin that fails to save only means the escrow worker asks the user to confirm the wallet
 * before it is paid there.
 */
export function pinTypedPayout(address: string, label = ''): Promise<void> {
  try {
    return openPayoutPins().pin(address.trim(), label).catch(() => undefined);
  } catch {
    return Promise.resolve();
  }
}
