/**
 * Plan 6 Task 18 (spec 6.4): the escrow-key backup routes. The trader's device encrypts its escrow
 * record to the trader's own PGP key (apps/web/src/escrow/backup.ts) and stores the armored
 * ciphertext here, after every saved state change; a new device fetches it after the old one is
 * lost, and the trader decrypts it with their own key.
 *
 * - `PUT /v1/trades/:code/escrow-backup { armored, version }`: participants only, the side from the
 *   session (never the body); the ciphertext at most 64 KiB (413 `backup-too-large`); `version`
 *   strictly greater than the stored one, else 409 `backup-version-stale`.
 * - `GET /v1/trades/:code/escrow-backup`: the caller's own side's latest, 204 while there is none.
 * - `GET /v1/account/escrow-backup-key`: the account's usable PGP public keys to encrypt to. The
 *   device encrypts only to the key it pinned, so a key served here is a candidate, never trusted.
 *
 * The account owner only (a member's session gets 403 `owner-only`), with any trader session: a
 * lost device is when a trader logs in on a new one, and open trades may be finished then (R42).
 * Anyone else gets the same 404 as an unknown trade.
 * Nothing here logs the ciphertext.
 */
import { normalizeTradeCode } from '@x2f/core';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { escrowBackupKeys } from '../auth/pgp.js';
import { requireSession } from '../auth/sessions.js';
import type { Queryable } from '../db/pool.js';
import { ApiError } from '../errors.js';

/** The longest armored backup stored (bytes). */
export const ESCROW_BACKUP_MAX_BYTES = 64 * 1024;
/** The request body: the armored text and a little JSON around it; past this Fastify answers 413 itself. */
const BODY_LIMIT = ESCROW_BACKUP_MAX_BYTES + 4 * 1024;

const ARMOR_BEGIN = '-----BEGIN PGP MESSAGE-----';
const ARMOR_END = '-----END PGP MESSAGE-----';
/** Armor is ASCII: printable characters, spaces and line breaks only. */
const ARMOR_CHARS = /^[\x20-\x7e\r\n]+$/;

const ownerOnly = requireSession({ kinds: ['trader'] });

/** The caller's side in the trade, from the session alone; 404 for a stranger or an unknown code. */
async function sideIn(db: Queryable, req: FastifyRequest): Promise<{ code: string; role: 'buyer' | 'seller' }> {
  const raw = (req.params as { code?: unknown }).code;
  const code = typeof raw === 'string' ? normalizeTradeCode(raw) : null;
  if (code === null) throw new ApiError(404, 'not-found');
  const { rows } = await db.query<{ buyer_account_id: string; seller_account_id: string }>('select buyer_account_id, seller_account_id from trades where code = $1', [code]);
  const t = rows[0];
  if (!t) throw new ApiError(404, 'not-found');
  if (t.buyer_account_id === req.auth.accountId) return { code, role: 'buyer' };
  if (t.seller_account_id === req.auth.accountId) return { code, role: 'seller' };
  throw new ApiError(404, 'not-found');
}

/** The exact body: `armored` (a PGP message, at most 64 KiB, stored trimmed) and `version` (a positive safe integer). */
function backupBody(body: unknown): { armored: string; version: number } {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new ApiError(400, 'bad-request');
  const keys = Object.keys(body);
  if (keys.length !== 2 || !keys.includes('armored') || !keys.includes('version')) throw new ApiError(400, 'bad-request');
  const { armored, version } = body as { armored: unknown; version: unknown };
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version <= 0) throw new ApiError(400, 'bad-request');
  if (typeof armored !== 'string') throw new ApiError(400, 'bad-request');
  if (Buffer.byteLength(armored, 'utf8') > ESCROW_BACKUP_MAX_BYTES) throw new ApiError(413, 'backup-too-large');
  const t = armored.trim();
  if (!ARMOR_CHARS.test(armored) || !t.startsWith(ARMOR_BEGIN) || !t.endsWith(ARMOR_END)) throw new ApiError(400, 'bad-request');
  // Stored trimmed: exactly the armor, never white space around it.
  return { armored: t, version };
}

export function escrowBackupRoutes(app: FastifyInstance): void {
  app.put('/v1/trades/:code/escrow-backup', { preHandler: ownerOnly, bodyLimit: BODY_LIMIT }, async (req, reply) => {
    const deps = req.server.deps;
    const { code, role } = await sideIn(deps.db, req);
    const { armored, version } = backupBody(req.body);
    // One statement: a first backup is inserted, a later one replaces the stored one only when its
    // version is strictly greater. Nothing written: 409.
    const { rowCount } = await deps.db.query(
      `insert into escrow_backups (code, role, version, armored, updated_at) values ($1, $2, $3, $4, $5)
       on conflict (code, role) do update set version = excluded.version, armored = excluded.armored, updated_at = excluded.updated_at
        where escrow_backups.version < excluded.version`,
      [code, role, version, armored, deps.clock()],
    );
    if (rowCount === 0) throw new ApiError(409, 'backup-version-stale');
    return reply.code(204).send();
  });

  app.get('/v1/trades/:code/escrow-backup', { preHandler: ownerOnly }, async (req, reply) => {
    const deps = req.server.deps;
    const { code, role } = await sideIn(deps.db, req);
    const { rows } = await deps.db.query<{ armored: string; version: string }>('select armored, version from escrow_backups where code = $1 and role = $2', [code, role]);
    const row = rows[0];
    if (!row) return reply.code(204).send();
    return reply.send({ armored: row.armored, version: Number(row.version) });
  });

  app.get('/v1/account/escrow-backup-key', { preHandler: ownerOnly }, async (req) => {
    const deps = req.server.deps;
    const keys = await escrowBackupKeys(deps, req.auth.accountId, deps.clock());
    return { keys: keys.map((k) => ({ fingerprint: k.fingerprint, publicKey: k.armored })) };
  });
}
