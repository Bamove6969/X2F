/**
 * Plan 6 Task 18 (spec 6.4): a party state restored from a backup on a new device.
 *
 * A backup may be older than the lost device's last step: the lost device may have exported fresh
 * multisig nonces, built a set or signed with them after the backup it last uploaded. Signing a
 * different message with the same nonces leaks the key share (R26), so a restored party never
 * builds or co-signs from the nonces in the backup. Every release that has not signed yet starts a
 * new attempt: the next step is a fresh exportState/importState round with the counterpart (which
 * follows a party one attempt ahead, party.ts `counterpartNext`), and only then a build or a sign.
 *
 * Kept as they are: a builder's `built` release (its set was saved before it left the device and is
 * only ever resent, never rebuilt; if the counterpart moves on, the party starts the fresh round
 * itself), a release already `signed` (the signed tx is only re-submitted, nothing new is signed),
 * `done`, `exhausted`, `unbuildable` and `superseded`. The earlier releases (`releases`) are history only.
 *
 * The party's seq jumps by RESTORE_SEQ_GAP, so the peers' replay guards (strictly newer seq) take
 * the new device's messages even when the lost device sent more after the backup.
 */
import type { PartyState } from './party.js';

/** Far more messages than a device sends between two backups (each saved step is backed up). */
export const RESTORE_SEQ_GAP = 1_000_000;

/** The most attempts a release has (party.ts MAX_ATTEMPT). */
const MAX_ATTEMPT = 20;

/** Phases whose next step builds or signs with the saved nonces: a restored release in one of them starts afresh. */
const UNSIGNED = new Set(['waiting-funds', 'export', 'cosigning']);

/** The restored state the party may resume from (a copy; `saved` is not changed). */
export function freshRoundAfterRestore(saved: PartyState): PartyState {
  const s = structuredClone(saved);
  s.seq += RESTORE_SEQ_GAP;
  const rel = s.release;
  if (rel && UNSIGNED.has(rel.phase)) {
    rel.attempt += 1;
    rel.committed = false;
    delete rel.txSet;
    delete rel.txKey;
    delete rel.txFee;
    delete rel.feeCeiling;
    rel.phase = rel.attempt > MAX_ATTEMPT ? 'exhausted' : 'waiting-funds';
  }
  return s;
}
