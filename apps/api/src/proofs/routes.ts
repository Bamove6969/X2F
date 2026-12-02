/**
 * Plan 5 Task 14: the proof routes. PRIVACY: the body is ciphertext the API cannot open; it is
 * stored as is, never parsed, and nothing about it is logged (no id, trade code or size; the app's
 * logger keeps only the method and route pattern and redacts bodies, app.ts R5).
 *
 * - `PUT /v1/trades/:code/proofs/:id?kind=proof|evidence|unblurred[&media=video]`,
 *   `application/octet-stream` only (415 otherwise), 40 bytes to PROOF_MAX_CIPHERTEXT (400 / 413).
 *   Owner 30 Nov 2026: `media=video` (with `kind=evidence` only, else 400) is a video, up to
 *   EVIDENCE_VIDEO_MAX_CIPHERTEXT (50 MiB); a stated content-length over the declared media's cap is
 *   413 before the body is read, and a body is cut at its media's cap as it is read (chunked too).
 *   Review B1: a video must state its length (411), and its uploader must be a party with a dispute
 *   open (404 / 409), before any of it is read. At most EVIDENCE_VIDEO_MAX_PER_SIDE of a side's evidence may be
 *   videos (409 too-many-proofs). The API cannot see inside the ciphertext: `media` only sizes and
 *   counts it, and the receiving device checks the decrypted bytes' type. A party to the trade:
 *   - `proof`: the buyer only (403 wrong-party), in secured | paid | refund_requested | disputed
 *     (409 wrong-state). Not while securing (lead 2026-11-12): no proof before the escrow is
 *     secured. The server decides this on its own; the upload's web half has the same gate
 *     (wip/lead-proof-upload review M4: its proof slot and the chat engine's sendProof wait for
 *     secured), which a client need not have;
 *   - `evidence`: either side while a dispute is open (409 wrong-state; P5-A30);
 *   - `unblurred`: only the side the open dispute's moderator asked (Plan 4's `proof_request_*` on
 *     `disputes`), one per request (409 not-requested); storing it sets that dispute's
 *     `proof_request_sent_at` in the same transaction (migration 585, Task 15's "Sent to <mod>").
 *   An id ever stored before is 409 proof-exists (one-time ids, kept after a purge). Over the cap
 *   is 409 too-many-proofs: PROOF_MAX_PER_SIDE payment proofs and, apart, EVIDENCE_MAX_PER_SIDE
 *   pieces of evidence per side; an unblurred copy never counts (one per request already; lead
 *   2026-11-12, review M4). The trade row is locked for the whole check, so parallel uploads
 *   cannot pass the cap, and only for a party (review M2: the party test is in the locking query,
 *   so an outsider never takes or waits on another trade's lock). The session is checked in an
 *   onRequest hook before any of the body is read (review M1), and again before the handler; a
 *   per-account budget (PROOF_PUT_BUCKET, 429 slow-down) is taken there too. 204, no body.
 * - `GET /v1/trades/:code/proofs/:id`: a party reads a `proof` or `evidence` ciphertext; an
 *   `unblurred` one is 404 to every trader (it is for the moderator only).
 *   NEEDS_P4_CHAT_MEMBERSHIP: no moderator read here (lead 2026-11-08: the moderator's copy follows
 *   the key-membership design, never plaintext through the API). Owner 30 Nov 2026: the case's
 *   moderator reads an `evidence` ciphertext through the staff API instead (proofs/staffRoutes.ts),
 *   and opens it with the key from the chat; the unblurred copy still has no read.
 *
 * Someone outside the trade gets 404, as for an unknown trade. Owner-only, like the chat: a team
 * member gets 403 owner-only (proof-upload and proof-see-partner are waits-member-chat-key: members
 * hold no chat key that could open a proof). One exception (owner 26 Nov 2026 18:41 UTC, Jess: "allow
 * them to upload proof"): the PUT of a buyer's `proof` by a member holding Upload payment proof
 * (`trades-upload-proof`) and the box that reads the trade (See active trades / See trade history,
 * as every trade step a member takes), logged under the member's name (`proof-uploaded`) in the
 * upload's transaction; without the box 403 `forbidden`, and `evidence` / `unblurred` stay 403
 * `owner-only`. Contract: team/memberTrade.ts.
 */
import { normalizeTradeCode } from '@x2f/core';
import { EVIDENCE_VIDEO_MAX_CIPHERTEXT, PROOF_MAX_CIPHERTEXT, isProofId } from '@x2f/proof';
import type { FastifyInstance, FastifyRequest, onRequestAsyncHookHandler } from 'fastify';
import { requireSession } from '../auth/sessions.js';
import { ApiError } from '../errors.js';
import { auditMember } from '../team/audit.js';
import { assertMemberMay, TRADE_READ, tradePartAbility } from '../team/perms.js';
import {
  EVIDENCE_MAX_PER_SIDE,
  EVIDENCE_VIDEO_MAX_PER_SIDE,
  PROOF_MAX_PER_SIDE,
  PROOF_MIN_CIPHERTEXT,
  type StoredProofKind,
  type StoredProofMedia,
  claimProofId,
  countProofs,
  insertProof,
  readableProof,
} from './store.js';

const KINDS: readonly StoredProofKind[] = ['proof', 'evidence', 'unblurred'];
/** Where the buyer's payment proof belongs: from the escrow arriving to a dispute. */
const PROOF_STATES = new Set(['secured', 'paid', 'refund_requested', 'disputed']);

const requireTrader = requireSession({ kinds: ['trader'] });
/** Owner 26 Nov 2026 18:41 UTC: the box that lets a member PUT the buyer's payment proof (team/memberTrade.ts). */
const UPLOAD_PROOF = 'trades-upload-proof';
/**
 * Review M1: the session is checked in an onRequest hook too, so a PUT with no live session is 401
 * before any of its body is read. The preHandler (the route lists' guard) checks it again after the
 * upload and records the activity; this early check does not touch the session.
 */
const requireTraderFirst = requireSession({ kinds: ['trader'], touch: false, member: UPLOAD_PROOF }) as unknown as onRequestAsyncHookHandler;
/** The PUT's own session check: the account owner, or a member with Upload payment proof (only for `kind=proof`). */
const requireUploader = requireSession({ kinds: ['trader'], member: UPLOAD_PROOF });
/** Per account, after the early session check and before the body is read: 429 slow-down (PROOF_PUT_BUCKET). */
const proofBudget: onRequestAsyncHookHandler = async (req) => req.server.budgets.proofPut.take(req.auth.accountId);
/** The cap per side for each kind; an unblurred copy has none (one per moderator request). */
const CAP: Readonly<Record<StoredProofKind, number | null>> = { proof: PROOF_MAX_PER_SIDE, evidence: EVIDENCE_MAX_PER_SIDE, unblurred: null };
const notFound = () => new ApiError(404, 'not-found');
const bad = () => new ApiError(400, 'bad-request');
/** Over the declared media's cap (Fastify's own body limit answers the same). */
const tooLarge = () => new ApiError(413, 'bad-request');
/** The largest ciphertext of each media: a picture keeps 4 MiB (P5-A25), a video 50 MiB (owner 30 Nov 2026). */
const MEDIA_CAP: Readonly<Record<StoredProofMedia, number>> = { picture: PROOF_MAX_CIPHERTEXT, video: EVIDENCE_VIDEO_MAX_CIPHERTEXT };

/**
 * The PUT's query: exactly `kind`, or `kind` and `media=video` (evidence only). Anything else is 400.
 */
function putQuery(q: Record<string, unknown>): { kind: StoredProofKind; media: StoredProofMedia } {
  const keys = Object.keys(q);
  const kind = q.kind;
  if (typeof kind !== 'string' || !(KINDS as readonly string[]).includes(kind)) throw bad();
  if (keys.length === 1) return { kind: kind as StoredProofKind, media: 'picture' };
  if (keys.length !== 2 || q.media !== 'video' || kind !== 'evidence') throw bad();
  return { kind, media: 'video' };
}

/** A PUT's declared media, or a picture when the query is bad (the handler refuses it as 400). */
function mediaOf(q: unknown): StoredProofMedia {
  try {
    return putQuery(q as Record<string, unknown>).media;
  } catch {
    return 'picture';
  }
}

/**
 * Before the body is read: a stated content-length over the declared media's cap is 413, so a
 * picture upload cannot make the server buffer a video's 50 MiB. Review B1 (30 Nov 2026): a video
 * must state its length (411 otherwise, chunked included), and its uploader must be a party to the
 * trade (404) with a dispute open (409 wrong-state), checked here with one indexed read, so nobody
 * makes the server hold 50 MiB for a trade they cannot add evidence to. The handler checks all of
 * it again under the trade's lock.
 */
const mediaGateFirst: onRequestAsyncHookHandler = async (req) => {
  const media = mediaOf(req.query);
  const stated = req.headers['content-length'];
  if (stated !== undefined && !(/^\d+$/.test(stated) && Number(stated) <= MEDIA_CAP[media])) throw tooLarge();
  if (media !== 'video') return;
  if (stated === undefined || req.headers['transfer-encoding'] !== undefined) throw new ApiError(411, 'bad-request');
  const { code } = target(req);
  const { rows } = await req.server.deps.db.query<{ open: boolean }>(
    `select (t.state = 'disputed' or exists (select 1 from disputes d where d.code = t.code and d.status <> 'closed')) as open
       from trades t where t.code = $1 and $2 in (t.buyer_account_id, t.seller_account_id)`,
    [code, req.auth.accountId],
  );
  if (rows.length === 0) throw notFound();
  if (!rows[0]!.open) throw new ApiError(409, 'wrong-state');
};

/**
 * Review B1 (30 Nov 2026): the body parser, capped by the declared media: a picture is cut at 4 MiB
 * and a video at 50 MiB, whether or not a length was stated (chunked included). Over the cap is 413
 * at once and the rest is discarded, never buffered; a body that ends short of its stated length is
 * 400. (Fastify's own limit is per route, so it cannot tell the two media apart.)
 */
function readCapped(req: FastifyRequest, payload: NodeJS.ReadableStream, done: (err: Error | null, body?: Buffer) => void): void {
  const cap = MEDIA_CAP[mediaOf(req.query)];
  const parts: Buffer[] = [];
  let total = 0;
  let finished = false;
  const finish = (err: Error | null, body?: Buffer) => {
    if (finished) return;
    finished = true;
    payload.removeListener('data', onData);
    payload.removeListener('end', onEnd);
    payload.removeListener('error', onError);
    if (err !== null) {
      parts.length = 0;
      // Read no more of a refused body (Node discards what is left once the answer is sent).
      payload.pause();
    }
    done(err, body);
  };
  const onData = (c: Buffer) => {
    total += c.length;
    if (total > cap) finish(tooLarge());
    else parts.push(c);
  };
  const onEnd = () => {
    const stated = req.headers['content-length'];
    if (stated !== undefined && Number(stated) !== total) finish(bad());
    else finish(null, Buffer.concat(parts, total));
  };
  const onError = (e: Error) => finish(e);
  payload.on('data', onData);
  payload.on('end', onEnd);
  payload.on('error', onError);
}

function target(req: { params: unknown }): { code: string; id: string } {
  const p = req.params as { code: string; id: string };
  const code = normalizeTradeCode(p.code);
  if (code === null) throw notFound();
  if (!isProofId(p.id)) throw bad();
  return { code, id: p.id };
}

export function proofRoutes(app: FastifyInstance): void {
  void app.register(async (scope) => {
    // This scope reads raw octets only: JSON, forms and text are 415 here (and only here).
    scope.removeAllContentTypeParsers();
    // Each media's own cap, as the body is read (readCapped), before it (mediaGateFirst) and in the handler.
    scope.addContentTypeParser('application/octet-stream', readCapped);

    scope.put('/v1/trades/:code/proofs/:id', { onRequest: [requireTraderFirst, proofBudget, mediaGateFirst], preHandler: requireUploader, bodyLimit: EVIDENCE_VIDEO_MAX_CIPHERTEXT }, async (req, reply) => {
      const { code, id } = target(req);
      const { kind, media } = putQuery(req.query as Record<string, unknown>);
      // A member: only the buyer's payment proof (evidence and the unblurred copy wait for member
      // chat keys), and only on a trade their boxes let them read (as the trade events route).
      const member = req.auth.memberId !== null;
      if (member && kind !== 'proof') throw new ApiError(403, 'owner-only');
      assertMemberMay(req.auth, TRADE_READ);
      const ciphertext = req.body;
      if (!Buffer.isBuffer(ciphertext) || ciphertext.length < PROOF_MIN_CIPHERTEXT) throw bad();
      if (ciphertext.length > MEDIA_CAP[media]) throw tooLarge();
      const deps = req.server.deps;
      const me = req.auth.accountId;
      const now = deps.clock();
      const client = await deps.db.connect();
      try {
        await client.query('begin');
        try {
          // Only a party's row is locked: an outsider (or an unknown code) matches nothing and is 404.
          const { rows } = await client.query<{ buyer_account_id: string; seller_account_id: string; state: string; closed_at: Date | null }>(
            'select buyer_account_id, seller_account_id, state, closed_at from trades where code = $1 and $2 in (buyer_account_id, seller_account_id) for update',
            [code, me],
          );
          const t = rows[0];
          if (!t) throw notFound();
          assertMemberMay(req.auth, tradePartAbility(t.closed_at));
          const role = t.buyer_account_id === me ? 'buyer' : 'seller';
          /** The dispute (seq) whose request an unblurred copy answers. */
          let unblurredFor: number | null = null;
          if (kind === 'proof') {
            if (role !== 'buyer') throw new ApiError(403, 'wrong-party');
            if (!PROOF_STATES.has(t.state)) throw new ApiError(409, 'wrong-state');
          } else if (kind === 'evidence') {
            const open = await client.query("select 1 from disputes where code = $1 and status <> 'closed' limit 1", [code]);
            if (t.state !== 'disputed' && open.rows.length === 0) throw new ApiError(409, 'wrong-state');
          } else {
            // The open dispute's request names this side, and no unblurred copy from it answers that request yet.
            const r = await client.query<{ seq: number }>(
              `select d.seq from disputes d
                where d.code = $1 and d.status <> 'closed' and d.proof_request_side = $2
                  and not exists (select 1 from trade_proofs p where p.trade_code = d.code and p.uploader_role = $2
                                     and p.kind = 'unblurred' and p.created_at >= d.proof_requested_at)
                order by d.seq desc limit 1`,
              [code, role],
            );
            if (r.rows.length === 0) throw new ApiError(409, 'not-requested');
            unblurredFor = r.rows[0]!.seq;
          }
          const cap = CAP[kind];
          if (cap !== null && (await countProofs(client, code, role, kind)) >= cap) throw new ApiError(409, 'too-many-proofs');
          // Owner 30 Nov 2026: videos share the evidence allowance, and have their own cap inside it.
          if (media === 'video' && (await countProofs(client, code, role, kind, 'video')) >= EVIDENCE_VIDEO_MAX_PER_SIDE) throw new ApiError(409, 'too-many-proofs');
          if (!(await claimProofId(client, id, now))) throw new ApiError(409, 'proof-exists');
          await insertProof(client, { id, code, role, kind, media, ciphertext, now });
          // A member's upload is in the team log under their name, with the trade's amount (never the
          // proof's id or size); auditMember re-reads the member live (removed 401, box gone 403,
          // hours, band) and a refusal rolls the upload back. Nothing for the account owner.
          if (member) await auditMember(client, req.auth, { action: 'proof-uploaded', tradeCode: code }, now);
          // Plan 5 Task 15: the asked side's "Sent to <mod> at …" (the dispute view's proofRequest.sentAt),
          // in this transaction, so the time exists exactly when the copy does. A time only.
          if (unblurredFor !== null) await client.query('update disputes set proof_request_sent_at = $3 where code = $1 and seq = $2', [code, unblurredFor, now]);
          await client.query('commit');
        } catch (e) {
          await client.query('rollback');
          throw e;
        }
      } finally {
        client.release();
      }
      return reply.code(204).send();
    });
  });

  app.get('/v1/trades/:code/proofs/:id', { preHandler: requireTrader }, async (req, reply) => {
    const { code, id } = target(req);
    const deps = req.server.deps;
    const me = req.auth.accountId;
    const { rows } = await deps.db.query<{ party: boolean }>(
      'select (buyer_account_id = $2 or seller_account_id = $2) as party from trades where code = $1',
      [code, me],
    );
    if (!rows[0]?.party) throw notFound();
    const ciphertext = await readableProof(deps.db, code, id);
    if (ciphertext === null) throw notFound();
    return reply
      .header('content-type', 'application/octet-stream')
      .header('cache-control', 'no-store')
      .header('x-content-type-options', 'nosniff')
      .send(ciphertext);
  });
}
