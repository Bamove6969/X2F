// Owner Jess, 30 Nov 2026: a video is standard dispute evidence. The moderator's device opens a
// trader's `proof.attached` (v2 under the chat key) as a proof line with its facts only; the chat key
// worker keeps the proof key, decrypts the video (AAD-bound to the trade code, proof id and kind,
// SHA-256 checked) and checks its bytes are the declared video type before the page plays it.
import { newProofId, encryptProof, proofKeyToBase64, EVIDENCE_VIDEO_MAX_CIPHERTEXT } from '@x2f/proof';
import { sealChat } from '@x2f/protocol';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { readCaseEvidence, StaffApiError } from '../src/api.js';
import { ChatKeyError, EVIDENCE_VIDEO_MAX_CIPHERTEXT_BYTES } from '../src/chat/types.js';
import { videoBlob } from '../src/chat/video.js';
import { CaseChatError, forget, openCaseChat, openVideo } from '../src/keys/reader.js';
import { memory, MOD_PUB, workerPair, world } from './chatWorld.js';

let MOD = '';
beforeAll(async () => {
  MOD = await MOD_PUB();
});

const enc = (s: string) => [...s].map((c) => c.charCodeAt(0));
/** An MP4: an `ftyp` box (isom) and a little `mdat`. */
function mp4(extra = 64): Uint8Array {
  const ftyp = [0, 0, 0, 24, ...enc('ftyp'), ...enc('isom'), 0, 0, 2, 0, ...enc('isom'), ...enc('mp41')];
  return new Uint8Array([...ftyp, 0, 0, 0, 8 + extra, ...enc('mdat'), ...new Array<number>(extra).fill(0x5a)]);
}
/** A PNG's first bytes: not a video. */
const png = () => Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0);

type W = Awaited<ReturnType<typeof world>>;

/** A sealed piece of evidence: its ciphertext and the `proof.attached` payload that carries its key. */
async function evidence(w: W, bytes: Uint8Array, o: { mime?: string; kind?: 'evidence' | 'proof'; picture?: boolean } = {}) {
  const proofId = newProofId();
  const kind = o.kind ?? 'evidence';
  const { ciphertext, key, sha256 } = await encryptProof(bytes.slice(), { code: w.chat, proofId, kind });
  const payload = o.picture
    ? { proofId, kind, key: await proofKeyToBase64(key), sha256, width: 4, height: 3, mime: 'image/png', hidden: [], photoTakenAt: null }
    : { proofId, kind, key: await proofKeyToBase64(key), sha256, width: null, height: null, mime: o.mime ?? 'video/mp4', hidden: [], photoTakenAt: null };
  return { proofId, ciphertext, payload };
}

/** The world's answer with these `proof.attached` envelopes after its three. */
async function withProofs(w: W, items: Array<{ from: 'buyer' | 'seller' | 'mod'; seq: number; payload: unknown; senderRole?: string }>) {
  const extra = [];
  let n = 10;
  for (const it of items) {
    const envelope = await sealChat({ trade: w.channel, from: it.from, seq: it.seq, type: 'proof.attached', payload: it.payload, tk: w.tk, me: w.ids[it.from] });
    extra.push({ id: String(n++), senderRole: it.senderRole ?? it.from, envelope, at: `t${n}` });
  }
  return { ...w.answer, envelopes: [...w.answer.envelopes, ...extra] };
}

describe('the moderator opens a trader\'s video evidence (owner 30 Nov 2026)', () => {
  it('a video `proof.attached` is a proof line with its facts only (no key); openVideo gives back the exact bytes and the checked type', async () => {
    const w = await world();
    const bytes = mp4();
    const ev = await evidence(w, bytes);
    const o = await openCaseChat(await withProofs(w, [{ from: 'seller', seq: 2, payload: ev.payload }]), w.device, MOD);
    const line = o.lines.find((l) => l.kind === 'proof');
    expect(line).toMatchObject({ kind: 'proof', from: 'seller', proofId: ev.proofId, proofKind: 'evidence', video: true });
    expect(JSON.stringify(o.lines)).not.toContain(ev.payload.key);
    const v = await openVideo(o, w.chat, ev.proofId, ev.ciphertext, 'seller');
    expect(v.mime).toBe('video/mp4');
    expect(Buffer.from(v.bytes).equals(Buffer.from(bytes))).toBe(true);
    const blob = videoBlob(v);
    expect(blob.type).toBe('video/mp4');
    expect(blob.size).toBe(bytes.length);
    forget(o);
    await expect(openVideo(o, w.chat, ev.proofId, ev.ciphertext, 'seller')).rejects.toEqual(new CaseChatError('unreadable'));
  });

  it('openVideo refuses: another trade code (AAD), another proof id, a picture, a tampered ciphertext, bytes not of the declared type', async () => {
    const w = await world();
    const video = await evidence(w, mp4());
    const webmDeclared = await evidence(w, mp4(), { mime: 'video/webm' });
    const notVideo = await evidence(w, png(), { mime: 'video/mp4' });
    const picture = await evidence(w, png(), { picture: true });
    const o = await openCaseChat(
      await withProofs(w, [
        { from: 'buyer', seq: 1, payload: video.payload },
        { from: 'buyer', seq: 2, payload: webmDeclared.payload },
        { from: 'buyer', seq: 3, payload: notVideo.payload },
        { from: 'buyer', seq: 4, payload: picture.payload },
      ]),
      w.device,
      MOD,
    );
    expect(o.lines.filter((l) => l.kind === 'proof').map((l) => (l.kind === 'proof' ? l.video : null))).toEqual([true, true, true, false]);
    const other = await world();
    const tampered = video.ciphertext.slice();
    tampered[tampered.length - 1]! ^= 1;
    const cases: Array<[string, () => Promise<unknown>]> = [
      ['another trade code', () => openVideo(o, other.chat, video.proofId, video.ciphertext, 'buyer')],
      ['another proof\'s ciphertext', () => openVideo(o, w.chat, webmDeclared.proofId, video.ciphertext, 'buyer')],
      ['an unknown proof id', () => openVideo(o, w.chat, newProofId(), video.ciphertext, 'buyer')],
      ['a picture', () => openVideo(o, w.chat, picture.proofId, picture.ciphertext, 'buyer')],
      ['a tampered ciphertext', () => openVideo(o, w.chat, video.proofId, tampered, 'buyer')],
      ['an MP4 declared WebM', () => openVideo(o, w.chat, webmDeclared.proofId, webmDeclared.ciphertext, 'buyer')],
      ['a PNG declared MP4', () => openVideo(o, w.chat, notVideo.proofId, notVideo.ciphertext, 'buyer')],
      // Review N5: the API says the other side uploaded it.
      ['another uploader than the envelope\'s sender', () => openVideo(o, w.chat, video.proofId, video.ciphertext, 'seller')],
    ];
    for (const [why, p] of cases) await expect(p(), why).rejects.toEqual(new CaseChatError('unreadable'));
    await expect(openVideo(o, w.chat, video.proofId, video.ciphertext, 'buyer')).resolves.toMatchObject({ mime: 'video/mp4' });
  });

  it('a proof envelope is unreadable when its sender is not the trader the API names, it is the moderator\'s, a payment proof from the seller, a repeat, or not a proof payload', async () => {
    const w = await world();
    const a = await evidence(w, mp4());
    const sellerProof = await evidence(w, png(), { kind: 'proof', picture: true });
    const buyerProof = await evidence(w, png(), { kind: 'proof', picture: true });
    const o = await openCaseChat(
      await withProofs(w, [
        // Its own proof id, so a repeat cannot hide it.
        { from: 'buyer', seq: 1, payload: { ...a.payload, proofId: newProofId() }, senderRole: 'seller' },
        { from: 'mod', seq: 0, payload: { ...a.payload, proofId: newProofId() } },
        { from: 'seller', seq: 2, payload: sellerProof.payload },
        { from: 'buyer', seq: 2, payload: a.payload },
        { from: 'buyer', seq: 3, payload: a.payload },
        { from: 'buyer', seq: 4, payload: { ...a.payload, proofId: newProofId(), hidden: [{ x: 0, y: 0, w: 1, h: 1 }] } },
        { from: 'buyer', seq: 5, payload: buyerProof.payload },
      ]),
      w.device,
      MOD,
    );
    const proofs = o.lines.filter((l) => l.kind === 'proof');
    // Only the buyer's first video (seq 2) and the buyer's payment proof show.
    expect(proofs.map((l) => (l.kind === 'proof' ? [l.from, l.proofKind, l.video] : null))).toEqual([['buyer', 'evidence', true], ['buyer', 'proof', false]]);
    // The world's own unreadable one, then: wrong sender, mod, seller's payment proof, repeat, a video that claims hidden regions.
    expect(o.unreadable).toBe(1 + 5);
  });

  it('through the chat key worker: the page gets the checked bytes and type, never the key; an unknown handle is gone', async () => {
    const backend = memory();
    const w = await world({ backend });
    const { keys, keeper } = await workerPair({ backend });
    // Review N6: what the worker answered is kept here, to see it zeroed once posted.
    const answered: Uint8Array[] = [];
    const real = keeper.openVideo.bind(keeper);
    keeper.openVideo = async (...a: Parameters<typeof real>) => {
      const r = await real(...a);
      answered.push(r.bytes);
      return r;
    };
    const bytes = mp4(200);
    const ev = await evidence(w, bytes);
    const v = await keys.open(await withProofs(w, [{ from: 'buyer', seq: 1, payload: ev.payload }]));
    expect(JSON.stringify(v)).not.toContain(ev.payload.key);
    expect(v.lines.find((l) => l.kind === 'proof')).toMatchObject({ proofId: ev.proofId, video: true });
    const got = await keys.openVideo(v.handle, w.chat, ev.proofId, ev.ciphertext, 'buyer');
    expect(got.mime).toBe('video/mp4');
    expect(Buffer.from(got.bytes).equals(Buffer.from(bytes))).toBe(true);
    // The page got a copy; the worker's own plaintext is zeroed.
    expect(answered).toHaveLength(1);
    expect(answered[0]!.length).toBe(bytes.length);
    expect(answered[0]!.every((b) => b === 0)).toBe(true);
    // Review N5: a ciphertext the API says the other side uploaded is refused.
    await expect(keys.openVideo(v.handle, w.chat, ev.proofId, ev.ciphertext, 'seller')).rejects.toEqual(new ChatKeyError('unreadable'));
    await expect(keys.openVideo('0'.repeat(32), w.chat, ev.proofId, ev.ciphertext, 'buyer')).rejects.toEqual(new ChatKeyError('gone'));
    await expect(keys.openVideo(v.handle, w.chat, ev.proofId, new Uint8Array(64), 'buyer')).rejects.toEqual(new ChatKeyError('unreadable'));
  });

  it('the page reads at most the video cap, the same number as @x2f/proof (the page never imports it)', () => {
    expect(EVIDENCE_VIDEO_MAX_CIPHERTEXT_BYTES).toBe(EVIDENCE_VIDEO_MAX_CIPHERTEXT);
  });

  it('videoBlob refuses anything but a checked video type', () => {
    expect(() => videoBlob({ bytes: mp4(), mime: 'image/png' } as never)).toThrow(TypeError);
    expect(() => videoBlob({ bytes: 'x', mime: 'video/mp4' } as never)).toThrow(TypeError);
    expect(() => videoBlob(null as never)).toThrow(TypeError);
    expect(videoBlob({ bytes: mp4(), mime: 'video/webm' }).type).toBe('video/webm');
  });
});

describe('readCaseEvidence: the ciphertext, at most the cap (owner 30 Nov 2026)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });
  const serve = (body: Uint8Array, headers: Record<string, string> = { 'x-x2f-uploader': 'buyer' }, status = 200) => {
    const paths: string[] = [];
    vi.stubGlobal('fetch', async (path: string) => {
      paths.push(path);
      return new Response(status === 200 ? body.slice() : JSON.stringify({ error: 'not-found' }), { status, headers });
    });
    return paths;
  };

  it('reads the exact bytes from the staff route', async () => {
    const paths = serve(Uint8Array.of(1, 2, 3));
    await expect(readCaseEvidence('7RWD3MXEKQ84HN2T', 'abc', 3)).resolves.toEqual({ ciphertext: Uint8Array.of(1, 2, 3), uploader: 'buyer' });
    expect(paths).toEqual(['/staff/v1/disputes/7RWD3MXEKQ84HN2T/proofs/abc']);
  });

  it('refuses a body over the cap (stated or not) and an error status, with codes only', async () => {
    serve(new Uint8Array(4));
    await expect(readCaseEvidence('7RWD3MXEKQ84HN2T', 'abc', 3)).rejects.toEqual(new StaffApiError(413, 'too-large'));
    serve(new Uint8Array(2), { 'content-length': '99', 'x-x2f-uploader': 'buyer' });
    await expect(readCaseEvidence('7RWD3MXEKQ84HN2T', 'abc', 3)).rejects.toEqual(new StaffApiError(413, 'too-large'));
    serve(new Uint8Array(0), {}, 404);
    await expect(readCaseEvidence('7RWD3MXEKQ84HN2T', 'abc', 3)).rejects.toEqual(new StaffApiError(404, 'not-found'));
    // Review N5: an answer that does not say who uploaded it is not used.
    for (const h of [{}, { 'x-x2f-uploader': 'mod' }]) {
      serve(Uint8Array.of(1), h);
      await expect(readCaseEvidence('7RWD3MXEKQ84HN2T', 'abc', 3), JSON.stringify(h)).rejects.toBeInstanceOf(StaffApiError);
    }
  });
});
