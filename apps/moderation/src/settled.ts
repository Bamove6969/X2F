import { isSettledKind, isSettledStatement, signSettledStatement, type RulingKind, type SettledStatement, type SettleKind } from '@x2f/trade';
import type pg from 'pg';

/**
 * Settled-without-device proof, phase 1 (lead call: option C, hybrid): the sending side. When the
 * watcher's `settled` report for a sweep it counted was accepted, this service signs the settled
 * statement (`@x2f/trade` SettledStatement: the trade, the escrow address its own party derived,
 * the kind it counted the sweep for, the tx and its secret key) with its long-term key and keeps it
 * (`mod_settled_statements`, migration 950), then posts it to the API (`settled-statement`) until the
 * API took it or refused it for good. A trader's device that took no part in the settlement reads
 * it after the close and proves the tx on its own daemon with the key (phase 2).
 *
 * The key is one this service holds itself, never the API's word: for a sweep its own party signed
 * (the co-signer of a buyer cancel or an auto-refund: its wallet stores the key; the builder of a
 * ruling's payout: `buildRelease`'s key), `PartyHandle.txKeyOf`; for a seller–buyer settlement shown
 * only through an import, the trade party's `spend.info` key that `proveSweep` just proved. With no
 * key, no kind or no escrow address there is no statement (logged): the device then fails closed.
 *
 * Phase 2 (lead call): a key of its own party's tx that could not be read when the sweep was counted
 * (txKeyOf rejected or found none, e.g. the daemon did not answer in time) is kept as pending
 * (`mod_settled_pending`, migration 960: the tx, kind and escrow, no key) and asked for again on each
 * later pass of the trade's watch (`retrySettledKeys`) until the statement is kept, for as long as
 * one would be posted (SETTLED_STATEMENT_POST_MAX_MS from the counting); then it is dropped, logged.
 */

/** What a statement is built from: the watcher's own facts for one counted sweep. */
export interface SettledFacts {
  trade: string;
  /** The escrow address this service's party derived (mod_watch), or null. */
  escrowAddress: string | null;
  /** The kind the accepted `settled` report counted the sweep for, or null. */
  kind: SettleKind | RulingKind | null;
  txHash: string;
  /** The tx's secret key this service holds, or null. */
  txKey: string | null;
}

/**
 * Signs and keeps the statement for one counted sweep, once (the same sweep again changes nothing:
 * the statement has no time in it and Ed25519 is deterministic). Returns what was done; a missing
 * fact is `no-<fact>` and nothing is kept. Database errors propagate (the watcher's pass then saves
 * nothing and counts the sweep again next time).
 */
export async function keepSettledStatement(db: pg.Pool, f: SettledFacts, signingSecret: Uint8Array, log: (e: { reason: string }) => void, now: Date = new Date()): Promise<'kept' | 'no-escrow' | 'no-kind' | 'no-key' | 'malformed'> {
  const miss = f.escrowAddress === null || f.escrowAddress === '' ? 'no-escrow' : f.kind === null ? 'no-kind' : f.txKey === null || f.txKey === '' ? 'no-key' : null;
  if (miss !== null) {
    log({ reason: `settled-statement-${miss}` });
    return miss;
  }
  const statement: SettledStatement = { v: 1, trade: f.trade, escrowAddress: f.escrowAddress!, kind: f.kind!, txHash: f.txHash, txKey: f.txKey! };
  if (!isSettledStatement(statement)) {
    log({ reason: 'settled-statement-malformed' });
    return 'malformed';
  }
  const sig = await signSettledStatement(statement, signingSecret);
  await db.query(
    'insert into mod_settled_statements (trade, tx_hash, statement, sig, created_at) values ($1, $2, $3, $4, $5) on conflict (trade, tx_hash) do nothing',
    [f.trade, f.txHash, JSON.stringify(statement), sig, now],
  );
  return 'kept';
}

/**
 * Phase 2: a counted sweep of this service's own party whose key could not be read now
 * (`keepSettledStatement` answered `no-key`) is kept to be asked for again (`retrySettledKeys`). Only
 * with the escrow and the kind (without them no statement can ever be made). Once per (trade, tx).
 */
export async function pendSettledKey(db: pg.Pool, f: SettledFacts, now: Date = new Date()): Promise<boolean> {
  if (f.escrowAddress === null || f.escrowAddress === '' || f.kind === null) return false;
  await db.query(
    'insert into mod_settled_pending (trade, tx_hash, escrow_address, kind, created_at) values ($1, $2, $3, $4, $5) on conflict (trade, tx_hash) do nothing',
    [f.trade, f.txHash, f.escrowAddress, f.kind, now],
  );
  return true;
}

/**
 * Phase 2: asks the trade's party again for the key of each of its counted sweeps still pending, and
 * keeps the statement once it has one (its `created_at` the counting time, so it is posted within the
 * same 7 days as any other), then drops the pending row. A row older than SETTLED_STATEMENT_POST_MAX_MS
 * is dropped unanswered (`settled-statement-key-expired`, once). A key read that rejects or finds none
 * waits for the next pass. Database errors propagate (the caller logs them; the watch goes on).
 */
export async function retrySettledKeys(
  db: pg.Pool,
  trade: string,
  txKeyOf: (txHash: string) => Promise<string | null>,
  signingSecret: Uint8Array,
  log: (e: { reason: string }) => void,
  now: Date = new Date(),
): Promise<void> {
  const { rows } = await db.query<{ tx_hash: string; escrow_address: string; kind: string; created_at: Date }>(
    'select tx_hash, escrow_address, kind, created_at from mod_settled_pending where trade = $1 order by created_at, tx_hash',
    [trade],
  );
  for (const r of rows) {
    if (now.getTime() - r.created_at.getTime() >= SETTLED_STATEMENT_POST_MAX_MS) {
      await db.query('delete from mod_settled_pending where trade = $1 and tx_hash = $2', [trade, r.tx_hash]);
      log({ reason: 'settled-statement-key-expired' });
      continue;
    }
    const txKey = await txKeyOf(r.tx_hash).catch(() => null);
    if (txKey === null) continue;
    const kind = isSettledKind(r.kind) ? r.kind : null;
    const done = await keepSettledStatement(db, { trade, escrowAddress: r.escrow_address, kind, txHash: r.tx_hash, txKey }, signingSecret, log, r.created_at);
    // Kept, or never makeable (a kind or key that is not well-formed): either way nothing to ask again.
    if (done !== 'no-key') await db.query('delete from mod_settled_pending where trade = $1 and tx_hash = $2', [trade, r.tx_hash]);
    if (done === 'kept') log({ reason: 'settled-statement-key-retried' });
  }
}

/**
 * How long a kept statement the API has not answered for good is posted again (the API down, a 5xx,
 * an API without the route): 7 days from when it was kept, by this service's clock. Then it is
 * recorded refused as `expired` and logged once (`settled-statement-expired`); the device that
 * needed it fails closed (phase 2), as with no statement at all.
 */
export const SETTLED_STATEMENT_POST_MAX_MS = 7 * 24 * 60 * 60_000;

/**
 * The API's answers that end the posting for good (the statement is kept here, marked refused):
 * 404, 409, and a 400 that names the statement. A 400 `bad-body` is what an API from before this
 * report answers (deploy order: it routes an unknown kind to the watcher reports), so it is asked
 * again later, as an unavailable API is.
 */
const final = (r: { status: number; error: string | null }): boolean => r.status === 404 || r.status === 409 || (r.status === 400 && r.error !== 'bad-body');

/**
 * Posts every kept statement the API has not taken yet (`{ kind: 'settled-statement', trade,
 * statement, sig }`). 201/200: taken. `final` answers: refused for good (recorded with the API's
 * reason, logged; never posted again). Anything else (the API down, a 5xx, `bad-body`): tried again
 * on the next call.
 */
export async function postSettledStatements(
  db: pg.Pool,
  report: (body: unknown) => Promise<{ status: number; error: string | null }>,
  log: (e: { reason: string }) => void,
  now: Date = new Date(),
): Promise<void> {
  const expired = await db.query(
    `update mod_settled_statements set refused = 'expired' where posted_at is null and refused is null and created_at <= $1`,
    [new Date(now.getTime() - SETTLED_STATEMENT_POST_MAX_MS)],
  );
  for (let i = 0; i < (expired.rowCount ?? 0); i++) log({ reason: 'settled-statement-expired' });
  const { rows } = await db.query<{ trade: string; tx_hash: string; statement: unknown; sig: string }>(
    'select trade, tx_hash, statement, sig from mod_settled_statements where posted_at is null and refused is null order by created_at, trade',
  );
  for (const r of rows) {
    let res: { status: number; error: string | null };
    try {
      res = await report({ kind: 'settled-statement', trade: r.trade, statement: r.statement, sig: r.sig });
    } catch {
      log({ reason: 'settled-statement-unsent' });
      continue;
    }
    if (res.status === 201 || res.status === 200) {
      await db.query('update mod_settled_statements set posted_at = now() where trade = $1 and tx_hash = $2', [r.trade, r.tx_hash]);
    } else if (final(res)) {
      await db.query('update mod_settled_statements set refused = $3 where trade = $1 and tx_hash = $2', [r.trade, r.tx_hash, res.error ?? String(res.status)]);
      log({ reason: `settled-statement-refused-${res.status}` });
    } else {
      log({ reason: `settled-statement-unsent-${res.status}` });
    }
  }
}
