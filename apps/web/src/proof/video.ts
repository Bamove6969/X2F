/**
 * A video as dispute evidence, on this device (owner Jess, 30 Nov 2026: "You can upload a video or a
 * picture but automatic privacy filter tools only apply to pictures. For video they would, if they
 * are concerned about what can be seen in the video they must use their own video editing like
 * tools - even easy ones like cropping and redacting.").
 *
 * 1. `prepareVideo(file)`: the picked file is read ONCE, and its type is decided from its bytes
 *    (@x2f/proof `readVideoInput`: an MP4 or QuickTime `ftyp` box, or a WebM EBML header), never from
 *    its name or the browser's type. Over VIDEO_MAX_BYTES is refused before it is read.
 * 2. `sendVideoEvidence`: those bytes, unchanged, are encrypted as kind `evidence` under a fresh key
 *    (`encryptProof`, the picture's AEAD and AAD), the ciphertext is PUT with `media=video`
 *    (`putVideoEvidence`), and the key goes in a sealed `proof.attached` envelope through the chat
 *    engine, to the buyer, the seller and the moderator, as a picture's does.
 *
 * What is NOT done, on purpose (the owner's decision): no OCR, no automatic regions, no blur editor,
 * no redraw or re-encode, no metadata stripping. The screen says so before the file is picked
 * (screens/proof/AddVideo.tsx VIDEO_PRIVACY_*), and the trader edits the video in their own tools
 * first. The payload therefore says nothing was hidden (`hidden: []`) and carries no photo time.
 * Picture proofs keep every guarantee they had (proof/upload.ts is unchanged for them: the unblurred
 * original never leaves the device unless a moderator asks for it).
 *
 * The video's bytes are zeroed on every way out once encrypted. Nothing here calls `console`, and
 * errors carry codes only.
 */
import {
  type ProofAttachedPayload,
  type VideoMime,
  EVIDENCE_VIDEO_MAX_CIPHERTEXT,
  ProofReceiveError,
  VIDEO_MAX_BYTES,
  encryptProof,
  newProofId,
  parseProofPayload,
  proofKeyToBase64,
  readVideoInput,
} from '@x2f/proof';
import { ProofInputError } from './upload.js';

/** The picked video: its bytes as picked, and the type its bytes say. */
export interface PickedVideo {
  bytes: Uint8Array;
  mime: VideoMime;
}

/**
 * Read the picked file and decide its type from its bytes. Throws ProofInputError: `too-large` over
 * VIDEO_MAX_BYTES (before reading it), `unsupported` when it is not MP4, QuickTime or WebM,
 * `undecodable` when it is empty or cannot be read.
 */
export async function prepareVideo(file: Blob): Promise<PickedVideo> {
  if (file.size === 0) throw new ProofInputError('undecodable');
  if (file.size > VIDEO_MAX_BYTES) throw new ProofInputError('too-large');
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await file.arrayBuffer());
  } catch {
    throw new ProofInputError('undecodable');
  }
  try {
    return { bytes, mime: readVideoInput(bytes) };
  } catch (e) {
    bytes.fill(0);
    if (e instanceof ProofReceiveError && (e.code === 'too-large' || e.code === 'unsupported')) throw new ProofInputError(e.code);
    throw new ProofInputError('undecodable');
  }
}

/**
 * Review N4 (30 Nov 2026): the video is stored (the PUT succeeded; its proof id is spent) but its key
 * did not reach the chat. `retry` posts the same `proof.attached` again for the same proof id, and only
 * that: nothing is encrypted or uploaded again. The payload (the key and the type, never the video)
 * stays in this closure, in memory only, as proof/upload.ts UnblurredPostFailed does.
 */
export class VideoKeyNotPosted extends Error {
  constructor(
    readonly proofId: string,
    /** The post's error (a ChatFailed: uncertain, slow-down, not-ready...). */
    readonly last: unknown,
    readonly retry: () => Promise<{ proofId: string }>,
  ) {
    super('the video is stored but its key was not posted');
    this.name = 'VideoKeyNotPosted';
  }
}

export interface VideoSendDeps {
  /** `putVideoEvidence`: the ciphertext, `?kind=evidence&media=video`. */
  put(code: string, proofId: string, ciphertext: Uint8Array): Promise<void>;
  /** Seal `proof.attached` to buyer, seller and mod and post it in the trade's chat (chat engine). */
  postAttached(code: string, payload: ProofAttachedPayload): Promise<void>;
}

/**
 * Encrypt the picked video as it is (no privacy tools: see the top of this file), upload the
 * ciphertext, then post its key. The video's bytes are zeroed once encrypted, whatever happens.
 */
export async function sendVideoEvidence(a: { code: string; video: PickedVideo }, deps: VideoSendDeps): Promise<{ proofId: string }> {
  const proofId = newProofId();
  let sealed: Awaited<ReturnType<typeof encryptProof>>;
  try {
    sealed = await encryptProof(a.video.bytes, { code: a.code, proofId, kind: 'evidence' });
  } finally {
    a.video.bytes.fill(0);
  }
  const { ciphertext, key, sha256 } = sealed;
  let keyB64: string;
  try {
    keyB64 = await proofKeyToBase64(key);
  } finally {
    key.fill(0);
  }
  if (ciphertext.length > EVIDENCE_VIDEO_MAX_CIPHERTEXT) throw new ProofInputError('too-large');
  await deps.put(a.code, proofId, ciphertext);
  const env = parseProofPayload('proof.attached', {
    proofId,
    kind: 'evidence',
    key: keyB64,
    sha256,
    width: null,
    height: null,
    mime: a.video.mime,
    hidden: [],
    photoTakenAt: null,
  });
  const payload = env.payload as ProofAttachedPayload;
  const post = async (): Promise<{ proofId: string }> => {
    try {
      await deps.postAttached(a.code, payload);
    } catch (e) {
      throw new VideoKeyNotPosted(proofId, e, post);
    }
    return { proofId };
  };
  return post();
}
