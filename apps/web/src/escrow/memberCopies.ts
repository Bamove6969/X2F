/**
 * Which trade records on this device a team member restored from the account's synced trade keys
 * (memberKey.ts `loadMemberTrade`), so they can be deleted the moment the member's trade access ends
 * (owner Jess, 2 Dec 2026: the member loses access to ALL trades at once, including ones they
 * already opened). Only these codes are ever deleted: a record this device made itself (the account
 * owner's own trades, should the owner use the same browser) is never touched.
 *
 * A small IndexedDB database of its own (`x2f-member-copies`, codes only, no secret), next to the
 * escrow store, opened only in the escrow worker.
 *
 * Said plainly (not UI): deleting here cannot reach a copy the member took off this device after it
 * was decrypted. X2F blocks every use of such a copy through X2F (the API refuses the member with
 * `trade-access-ended` on every request) and the lead's device seals each trade again under a new
 * key (keySync.ts `reseal`), so an old key opens no later version of the record.
 */
import { normalizeTradeCode } from '@x2f/core';
import type { BoxKeyPair } from '@x2f/protocol';
import { restoreTrades, type KeySyncApi } from './keySync.js';
import type { EscrowStore } from './store.js';

export const MEMBER_COPIES_DB = 'x2f-member-copies';
const STORE = 'codes';

export interface MemberCopies {
  add(codes: readonly string[]): Promise<void>;
  list(): Promise<string[]>;
  remove(codes: readonly string[]): Promise<void>;
  close(): void;
}

const done = (tx: IDBTransaction): Promise<void> =>
  new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('member copies'));
    tx.onabort = () => reject(tx.error ?? new Error('member copies'));
  });

/** Opens the member-copies list (fake-indexeddb in tests). */
export async function openMemberCopies(o: { indexedDB?: IDBFactory } = {}): Promise<MemberCopies> {
  const idb = o.indexedDB ?? globalThis.indexedDB;
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const r = idb.open(MEMBER_COPIES_DB, 1);
    r.onupgradeneeded = () => {
      if (!r.result.objectStoreNames.contains(STORE)) r.result.createObjectStore(STORE);
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error ?? new Error('member copies'));
  });
  return {
    async add(codes) {
      const tx = db.transaction(STORE, 'readwrite');
      for (const c of codes) tx.objectStore(STORE).put(true, c);
      await done(tx);
    },
    async list() {
      const tx = db.transaction(STORE, 'readonly');
      const req = tx.objectStore(STORE).getAllKeys();
      await done(tx);
      return (req.result as IDBValidKey[]).filter((k): k is string => typeof k === 'string');
    },
    async remove(codes) {
      const tx = db.transaction(STORE, 'readwrite');
      for (const c of codes) tx.objectStore(STORE).delete(c);
      await done(tx);
    },
    close: () => db.close(),
  };
}

/**
 * Deletes every trade record the member restored on this device: each trade's escrow is stopped
 * first (`stop`), then its record and wallet password are deleted from the plain store (never the
 * synced one: the server copy is the account owner's, and the API already took the member's keys).
 * Returns the codes deleted.
 */
export async function forgetMemberTrades(store: Pick<EscrowStore, 'codes' | 'delete'>, copies: Pick<MemberCopies, 'list' | 'remove'>, stop: (code: string) => Promise<void>): Promise<string[]> {
  const listed = (await copies.list()).map((c) => normalizeTradeCode(c)).filter((c): c is string => c !== null);
  const held = new Set(await store.codes());
  const gone: string[] = [];
  for (const code of listed) {
    await stop(code).catch(() => undefined);
    if (held.has(code)) {
      await store.delete(code);
      gone.push(code);
    }
  }
  await copies.remove(await copies.list());
  return gone;
}

/**
 * The worker's escrow-key sync restore (worker.ts `restore-trades`), for the holder's new device and
 * a team member's device alike: every copy sealed to `reader` that this device lacks is stored as a
 * restored trade (keySync.ts restoreTrades: keys only, `restored`, so its first run takes a fresh
 * export/import round before any co-sign, R26). A member's codes are listed, to delete them the
 * moment their trade access ends. `openStore` is the plain store: a restored trade is not pushed back.
 */
export async function restoreSyncedTrades(
  deps: { openStore: () => Promise<EscrowStore>; api: KeySyncApi; openCopies: () => Promise<Pick<MemberCopies, 'add' | 'close'>> },
  reader: BoxKeyPair,
  o: { member: boolean },
): Promise<string[]> {
  const store = await deps.openStore();
  try {
    const codes = await restoreTrades(store, deps.api, reader);
    if (o.member && codes.length > 0) {
      const copies = await deps.openCopies();
      try {
        await copies.add(codes);
      } finally {
        copies.close();
      }
    }
    return codes;
  } finally {
    store.close();
  }
}
