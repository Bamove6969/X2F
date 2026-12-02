/**
 * Owner 30 Nov 2026 (video evidence): the moderator's read of a dispute's evidence ciphertext, so the
 * staff app can play a video (and later show a picture) a trader added as evidence.
 *
 * `GET /staff/v1/disputes/:code/proofs/:id` (disputes.handle; `:code` a trade code or incident ID):
 * the stored ciphertext of a piece of `evidence` of that trade, as octet-stream, never cached. The
 * caller must be allowed to work the case exactly as for the logged chat read
 * (disputes/staffRoutes.ts `staffMayReadEvidence`: 404 / 403 forbidden-case / 409 wrong-state); an
 * unknown id, another trade's id, a payment proof or an unblurred copy is 404.
 *
 * Why this does not break review 8 Nov I-1 ("never bytes relayed through this API"): the API serves
 * ciphertext only, as it does to the traders. The key is in the trade chat's `proof.attached`
 * envelope (v2, under the chat key, decision 16 item 1), which only a device the chat key was
 * re-wrapped to can open; staff-web decrypts in its chat key worker (keys/reader.ts). The unblurred
 * copy stays unreadable here (its v1 envelope is sealed to the moderation key, NEEDS_P5_PROOF_ENVELOPE).
 * Nothing about the request is logged beyond Fastify's route pattern (R5).
 * Review N5 (30 Nov 2026): the side that uploaded it is sent too (`x-x2f-uploader: buyer|seller`), so
 * the staff device can refuse a ciphertext whose uploader is not the trader whose signed envelope
 * carries its key.
 */
import type { FastifyInstance } from 'fastify';
import { isProofId } from '@x2f/proof';
import { codeOf, staffMayReadEvidence } from '../disputes/staffRoutes.js';
import { ApiError } from '../errors.js';
import { requireStaff } from '../staff/guard.js';
import { readableEvidence } from './store.js';

export function staffProofRoutes(app: FastifyInstance): void {
  const guard = requireStaff('disputes.handle');
  app.get('/staff/v1/disputes/:code/proofs/:id', { preHandler: guard, config: { perm: 'disputes.handle' as const } }, async (req, reply) => {
    const db = req.server.deps.db;
    const code = await codeOf(db, req);
    const id = (req.params as { id?: unknown }).id;
    if (!isProofId(id)) throw new ApiError(400, 'bad-request');
    await staffMayReadEvidence(req, code);
    const ciphertext = await readableEvidence(db, code, id);
    if (ciphertext === null) throw new ApiError(404, 'not-found');
    return reply
      .header('x-x2f-uploader', ciphertext.uploader)
      .header('content-type', 'application/octet-stream')
      .header('cache-control', 'no-store')
      .header('x-content-type-options', 'nosniff')
      .send(ciphertext.ciphertext);
  });
}
