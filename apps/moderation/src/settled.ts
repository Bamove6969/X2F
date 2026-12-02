import { isSettledStatement, signSettledStatement, type RulingKind, type SettledStatement, type SettleKind } from '@x2f/trade';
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
export async function keepSettledStatement(db: pg.Pool, f: SettledFacts, signingSecret: Uint8Array, log: (e: { reason: string }) => void): Promise<'kept' | 'no-escrow' | 'no-kind' | 'no-key' | 'malformed'> {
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
    'insert into mod_settled_statements (trade, tx_hash, statement, sig) values ($1, $2, $3, $4) on conflict (trade, tx_hash) do nothing',
    [f.trade, f.txHash, JSON.stringify(statement), sig],
  );
  return 'kept';
}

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
): Promise<void> {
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
