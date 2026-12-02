/// <reference types="vite/client" />
/**
 * The buyer's payment proof, on this device (Plan 5 Task 15). PRIVACY-critical.
 *
 * 1. `prepareProof(file)`: refuse the file from its header before any decode (P5-A25), read the
 *    photo's own time (owner G16; only that leaves the device, as a UTC minute), decode it upright,
 *    scaled to PROOF_MAX_SIDE and flattened onto white (the browser half, `ProofImageDeps.decode`),
 *    OCR it on the device, and propose the automatic regions (`detectSensitive`, `padAndMerge`; the
 *    trade amount is never covered by them).
 * 2. The editor (screens/proof/BlurEditor.tsx) lets the buyer remove any region and draw their own
 *    (`manualRegion`).
 * 3. `sendProof`: `finishProof` burns the regions into a COPY of the pixels (`redact`: each region
 *    becomes its mean colour and a fixed texture, which cannot be undone), encodes that copy afresh
 *    (PNG, or JPEG 0.85 over the cap), and cleans it (`cleanImage` + `assertClean`: only the image
 *    chunks or segments survive). Then `encryptProof` under a fresh key, `PUT` the ciphertext, and
 *    post the key in a sealed `proof.attached` envelope through the chat engine.
 *
 * What never leaves the device and is never logged: the picked file, its bytes and metadata, and
 * the unredacted pixels. Nothing here calls `console`. Errors carry codes only. A failure in the
 * finishing steps never falls back to uncleaned or unredacted bytes. Proven in
 * apps/web/test/proofUpload.test.ts.
 *
 * Seams (named, not wired here):
 * - The OCR (Plan 5 Task 13, proof/ocr.ts): on this device, in one worker, from /ocr/ only. When it
 *   cannot run it answers null, so the editor opens with no regions and says so (Review Focus 3).
 * - Task 14 (proof storage), wired: `putProof` calls `PUT /v1/trades/:code/proofs/:id?kind=`
 *   (apps/api/src/proofs/routes.ts), proven end to end in apps/api/test/proofUploadWire.test.ts.
 *   The screen stays behind `VITE_X2F_PROOF_UPLOAD=1` (`proofUploadOn`, off by default) until the
 *   proof stack lands on main.
 * - Wired in the proof stack (screens/proof/AddProof.tsx): `ProofSendDeps.onPosted` is the blur check's
 *   `proofPosted(code, proofId, blurKindOf(...))`, and the code notice (`proofCodeNotice`) goes with the proof.
 */
import {
  type Box,
  type HiddenKind,
  type Keep,
  type OcrWord,
  type ProofAttachedPayload,
  type ProofKind,
  type ProofMime,
  type ProofUnblurredPayload,
  type Region,
  PROOF_MAX_CIPHERTEXT,
  PROOF_MAX_INPUT_BYTES,
  PROOF_MAX_SIDE,
  ProofReceiveError,
  amountBoxes,
  assertClean,
  cleanImage,
  codeBoxes,
  detectSensitive,
  encryptProof,
  newProofId,
  padAndMerge,
  parseProofPayload,
  proofKeyToBase64,
  readInputHeader,
  redact,
} from '@x2f/proof';
import { ApiCallError, type ApiErrorCode } from '../api/client.js';
import { photoTakenAt } from './photoDate.js';

// COPY-UNSIGNED: Review Focus 3's line, as the plan words it.
export const PROOF_NO_AUTO_CHECK = "We couldn't check this image automatically. Blur anything private yourself.";
// COPY-UNSIGNED: Review Focus 2's line.
// not-a-refusal: an input check on the picked image (try another), not an X2F rule
export const PROOF_CANT_USE = "This image can't be used. Try a screenshot.";

/** The flag lives in proof/flag.ts (one flag function); re-exported for the upload's callers. */
export { proofUploadOn } from './flag.js';

export type ProofInputErrorCode = 'too-large' | 'unsupported' | 'undecodable';

/** A picked file that cannot be used. The message is the code alone (never a name or bytes). */
export class ProofInputError extends Error {
  constructor(readonly code: ProofInputErrorCode) {
    super(code);
    this.name = 'ProofInputError';
  }
}

/** How the proof was blurred (the blur check's `BlurKind`, owner Q18 / P-015). */
export type BlurKind = 'auto' | 'manual' | 'both' | 'none';

/** A region in the editor: the tool's (`auto`) or the buyer's own (`manual`, kind 'manual'). */
export interface EditorRegion extends Region {
  id: string;
  source: 'auto' | 'manual';
}

/** The decoded picture and what the tool proposed. Holds no reference to the picked file. */
export interface PreparedProof {
  /** Upright, at most PROOF_MAX_SIDE a side, flattened onto white. Never changed after this, but zeroed when dropped (AddProof, review M1). */
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
  /** The OCR of this picture ([] when OCR was not available): for the poster's checks only. */
  words: OcrWord[];
  ocrOk: boolean;
  /** The automatic regions, padded and merged. */
  auto: EditorRegion[];
  /** Where the trade amount and the trade code are (the own-blur warning, ProofHiddenByYou). */
  amount: Box[];
  memo: Box[];
  /** The photo's own time, a UTC minute, or null (owner G16). */
  photoTakenAt: string | null;
}

/** The browser parts, passed in so the rule is tested without a canvas. */
export interface ProofImageDeps {
  /** Decode upright (Exif orientation applied), scale to `maxSide`, flatten onto white. */
  decode(file: Blob, maxSide: number): Promise<{ rgba: Uint8ClampedArray; width: number; height: number }>;
  /** Encode pixels afresh (a canvas keeps only pixels). */
  encode(rgba: Uint8ClampedArray, width: number, height: number, mime: ProofMime): Promise<Uint8Array>;
  /** On-device OCR; null (or a throw) when it is not available. */
  ocr(rgba: Uint8ClampedArray, width: number, height: number): Promise<OcrWord[] | null>;
}

/**
 * The picked file, read ONCE (review M3) and decoded upright: the header check, the photo time and
 * the decode all use these bytes, so a file that changes on disk between reads cannot slip past the
 * check, and the decoder is told the type the check found, not the file's own. The bytes are the
 * original file, metadata included: they are zeroed on every way out (review M1). The Blob made from
 * them is the browser's copy, like the File itself, and goes with it to GC.
 */
async function readPicked(file: Blob, deps: Pick<ProofImageDeps, 'decode'>): Promise<{ img: { rgba: Uint8ClampedArray; width: number; height: number }; takenAt: string | null }> {
  if (file.size === 0) throw new ProofInputError('undecodable');
  if (file.size > PROOF_MAX_INPUT_BYTES) throw new ProofInputError('too-large');
  const bytes = new Uint8Array(await file.arrayBuffer());
  try {
    if (bytes.length === 0) throw new ProofInputError('undecodable');
    if (bytes.length > PROOF_MAX_INPUT_BYTES) throw new ProofInputError('too-large');
    let checked: Blob;
    try {
      checked = new Blob([bytes], { type: readInputHeader(bytes).mime });
    } catch (e) {
      if (e instanceof ProofReceiveError && (e.code === 'too-large' || e.code === 'unsupported')) throw new ProofInputError(e.code);
      throw new ProofInputError('undecodable');
    }
    // Before the decode: the time comes from the file's own metadata, which the decode drops.
    const takenAt = await photoTakenAt(checked);
    try {
      return { img: await deps.decode(checked, PROOF_MAX_SIDE), takenAt };
    } catch {
      throw new ProofInputError('undecodable');
    }
  } finally {
    bytes.fill(0);
  }
}

/** Refuses decoded pixels of the wrong size (zeroing them first). */
function checkedPixels(img: { rgba: Uint8ClampedArray; width: number; height: number }): void {
  const { rgba, width, height } = img;
  if (!(width >= 1 && height >= 1 && width <= PROOF_MAX_SIDE && height <= PROOF_MAX_SIDE) || rgba.length !== width * height * 4) {
    rgba.fill(0);
    throw new ProofInputError('undecodable');
  }
}

export async function prepareProof(file: Blob, keep: Keep, deps: ProofImageDeps): Promise<PreparedProof> {
  const { img, takenAt } = await readPicked(file, deps);
  const { rgba, width, height } = img;
  // Re-verify Z1: from here on the decoded (unblurred) pixels are ours; any failure zeroes them
  // before it is passed on, so a refused picture leaves nothing readable behind.
  try {
    if (!(width >= 1 && height >= 1 && width <= PROOF_MAX_SIDE && height <= PROOF_MAX_SIDE) || rgba.length !== width * height * 4) throw new ProofInputError('undecodable');
    let words: OcrWord[] | null;
    try {
      words = await deps.ocr(rgba, width, height);
    } catch {
      words = null;
    }
    if (words === null) return { rgba, width, height, words: [], ocrOk: false, auto: [], amount: [], memo: [], photoTakenAt: takenAt };
    const amount = amountBoxes(words, keep);
    const auto = padAndMerge(detectSensitive(words, keep), width, height, amount).map((r, i): EditorRegion => ({ ...r, id: `a${i}`, source: 'auto' }));
    return { rgba, width, height, words, ocrOk: true, auto, amount, memo: codeBoxes(words, keep.tradeCode), photoTakenAt: takenAt };
  } catch (e) {
    rgba.fill(0);
    throw e;
  }
}

let manualIds = 0;
/** Smaller than this (either side) is a tap, not a region. */
const MIN_SIDE = 4;

/** The buyer's own region from a drag between two points, clamped to the picture; null for a tap. */
export function manualRegion(a: { x: number; y: number }, b: { x: number; y: number }, width: number, height: number): EditorRegion | null {
  const x0 = Math.max(0, Math.min(a.x, b.x));
  const y0 = Math.max(0, Math.min(a.y, b.y));
  const x1 = Math.min(width, Math.max(a.x, b.x));
  const y1 = Math.min(height, Math.max(a.y, b.y));
  if (!(x1 - x0 >= MIN_SIDE && y1 - y0 >= MIN_SIDE)) return null;
  return { id: `m${++manualIds}`, source: 'manual', kind: 'manual', x0, y0, x1, y1 };
}

/**
 * `none`: nothing blurred. `manual`: only the buyer's own regions. `auto`: exactly the tool's
 * regions, untouched. `both`: the tool's regions with the buyer's changes (one added or removed).
 */
export function blurKindOf(auto: readonly EditorRegion[], regions: readonly EditorRegion[]): BlurKind {
  if (regions.length === 0) return 'none';
  const autoKept = regions.filter((r) => r.source === 'auto').length;
  const manual = regions.length - autoKept;
  if (autoKept === 0) return 'manual';
  if (manual === 0 && autoKept === auto.length) return 'auto';
  return 'both';
}

/** The ciphertext adds a 24-byte nonce and a 16-byte tag to the image. */
const SEAL_OVERHEAD = 40;

/**
 * Burn the regions into a copy, encode it afresh and clean it. Never returns uncleaned bytes. Review
 * m1 (wip/lead-proof-upload): every working buffer is zeroed on every way out, the copy, a PNG
 * dropped for JPEG, the uncleaned bytes and a cleaned result that is refused; only the returned
 * bytes survive, and the caller zeroes those.
 */
export async function finishProof(
  p: Pick<PreparedProof, 'rgba' | 'width' | 'height'>,
  regions: readonly EditorRegion[],
  deps: Pick<ProofImageDeps, 'encode'>,
): Promise<{ bytes: Uint8Array; mime: ProofMime; width: number; height: number; hidden: HiddenKind[] }> {
  const copy = new Uint8ClampedArray(p.rgba);
  let clean: Uint8Array;
  let mime: ProofMime = 'image/png';
  try {
    redact(copy, p.width, p.height, [...regions]);
    let bytes = await deps.encode(copy, p.width, p.height, mime);
    if (bytes.length + SEAL_OVERHEAD > PROOF_MAX_CIPHERTEXT) {
      const png = bytes;
      mime = 'image/jpeg';
      let jpeg: Uint8Array;
      try {
        jpeg = await deps.encode(copy, p.width, p.height, mime);
      } catch (e) {
        png.fill(0);
        throw e;
      }
      // The dropped PNG (unless the encoder handed the same buffer back).
      if (jpeg !== png) png.fill(0);
      bytes = jpeg;
    }
    try {
      clean = cleanImage(bytes);
    } finally {
      bytes.fill(0);
    }
  } finally {
    copy.fill(0);
  }
  try {
    assertClean(clean);
    if (clean.length + SEAL_OVERHEAD > PROOF_MAX_CIPHERTEXT) throw new ProofInputError('too-large');
  } catch (e) {
    clean.fill(0);
    throw e;
  }
  const hidden = [...new Set(regions.map((r) => r.kind))];
  return { bytes: clean, mime, width: p.width, height: p.height, hidden };
}

/** `PUT /v1/trades/:code/proofs/:id?kind=` (Task 14): the ciphertext alone, as octet-stream. */
export async function putProof(code: string, proofId: string, kind: ProofKind, ciphertext: Uint8Array, f: typeof fetch = globalThis.fetch): Promise<void> {
  return putTo(code, proofId, `kind=${kind}`, ciphertext, f);
}

/**
 * Owner 30 Nov 2026: a video's ciphertext, `PUT ...?kind=evidence&media=video` (dispute evidence
 * only; the API's video cap and count, apps/api/src/proofs/routes.ts). proof/video.ts sends it.
 */
export async function putVideoEvidence(code: string, proofId: string, ciphertext: Uint8Array, f: typeof fetch = globalThis.fetch): Promise<void> {
  return putTo(code, proofId, 'kind=evidence&media=video', ciphertext, f);
}

async function putTo(code: string, proofId: string, query: string, ciphertext: Uint8Array, f: typeof fetch): Promise<void> {
  const res = await f(`/v1/trades/${encodeURIComponent(code)}/proofs/${encodeURIComponent(proofId)}?${query}`, {
    method: 'PUT',
    credentials: 'same-origin',
    headers: { accept: 'application/json', 'content-type': 'application/octet-stream' },
    body: ciphertext as Uint8Array<ArrayBuffer>,
  });
  if (res.ok) return;
  let code_: ApiErrorCode = 'internal';
  try {
    const b = (await res.json()) as { error?: unknown };
    if (typeof b?.error === 'string') code_ = b.error as ApiErrorCode;
  } catch {
    // no body
  }
  throw new ApiCallError(res.status, code_);
}

export interface ProofSendDeps extends Pick<ProofImageDeps, 'encode'> {
  put(code: string, proofId: string, kind: ProofKind, ciphertext: Uint8Array): Promise<void>;
  /** Seal `proof.attached` to buyer, seller and mod and post it in the trade's chat (chat engine). */
  postAttached(code: string, payload: ProofAttachedPayload): Promise<void>;
  /**
   * The blur check's `proofPosted(code, proofId, blur)` (AddProof.tsx tradeProofDeps), answering
   * whether to ask the poster (P-012/P-013). Its failure never fails the send (then no ask).
   */
  onPosted?(code: string, proofId: string, blur: BlurKind): Promise<{ ask: boolean } | void>;
}

export async function sendProof(
  a: { code: string; prepared: PreparedProof; regions: readonly EditorRegion[] },
  deps: ProofSendDeps,
): Promise<{ proofId: string; blur: BlurKind; hidden: HiddenKind[]; ask: boolean }> {
  const proofId = newProofId();
  const fin = await finishProof(a.prepared, a.regions, deps);
  let sealed: Awaited<ReturnType<typeof encryptProof>>;
  try {
    sealed = await encryptProof(fin.bytes, { code: a.code, proofId, kind: 'proof' });
  } finally {
    // Review m1: zeroed even when the encryption throws.
    fin.bytes.fill(0);
  }
  const { ciphertext, key, sha256 } = sealed;
  let keyB64: string;
  try {
    keyB64 = await proofKeyToBase64(key);
  } finally {
    key.fill(0);
  }
  await deps.put(a.code, proofId, 'proof', ciphertext);
  const env = parseProofPayload('proof.attached', {
    proofId,
    kind: 'proof',
    key: keyB64,
    sha256,
    width: fin.width,
    height: fin.height,
    mime: fin.mime,
    hidden: fin.hidden,
    photoTakenAt: a.prepared.photoTakenAt,
  });
  await deps.postAttached(a.code, env.payload as ProofAttachedPayload);
  const blur = blurKindOf(a.prepared.auto, a.regions);
  let ask = false;
  if (deps.onPosted) {
    try {
      ask = (await deps.onPosted(a.code, proofId, blur))?.ask === true;
    } catch {
      // The blur check is a survey: the proof is sent whatever happens to it.
    }
  }
  return { proofId, blur, hidden: fin.hidden, ask };
}

/**
 * The unblurred copy a moderator asked for (Task 15 SendUnblurred, Review Focus 4): the picked file,
 * decoded upright and scaled like a proof, no OCR and no blur. Only its pixels are kept; the caller
 * zeroes them, and sendUnblurred does whatever happens to the send. X2F keeps no original on the
 * device (no `localOriginals`), so the trader always picks the screenshot again.
 */
export interface UnblurredPicture {
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
}

export async function prepareUnblurred(file: Blob, deps: Pick<ProofImageDeps, 'decode'>): Promise<UnblurredPicture> {
  const { img } = await readPicked(file, deps);
  checkedPixels(img);
  return { rgba: img.rgba, width: img.width, height: img.height };
}

export interface UnblurredSendDeps extends Pick<ProofImageDeps, 'encode'> {
  put(code: string, proofId: string, kind: ProofKind, ciphertext: Uint8Array): Promise<void>;
  /** Seal `proof.unblurred` to the moderator only and post it in the trade's chat (chat engine). */
  postUnblurred(code: string, payload: ProofUnblurredPayload): Promise<void>;
  /** The wait between tries of the post (tests); setTimeout otherwise. */
  sleep?(ms: number): Promise<void>;
}

/**
 * Review I2: the waits between tries of the key's post once the copy is stored. One try, then one
 * more after each wait: four in all, about 13 s, then UnblurredPostFailed.
 */
export const UNBLURRED_POST_BACKOFF_MS: readonly number[] = [1000, 3000, 9000];

/**
 * Review I2 (wip/lead-proof-upload): the copy is stored (the PUT succeeded, and the API takes one
 * copy per request, so it is never sent up again) but its key did not reach the chat after the
 * bounded tries. `retry` posts the same payload again (another bounded round), and only that. The
 * payload (the key and the picture's facts, never its pixels) stays in this closure, in memory only.
 */
export class UnblurredPostFailed extends Error {
  constructor(
    readonly proofId: string,
    /** The last post's error (a ChatFailed: slow-down, uncertain, refused, not-ready...). */
    readonly last: unknown,
    readonly retry: () => Promise<{ proofId: string }>,
  ) {
    super('the unblurred copy is stored but its key was not posted');
    this.name = 'UnblurredPostFailed';
  }
}

/** A payload the engine refuses as malformed: another try fails the same way. */
const malformed = (e: unknown): boolean => (e as { code?: unknown } | null)?.code === 'bad-proof';

async function postKept(code: string, proofId: string, payload: ProofUnblurredPayload, deps: UnblurredSendDeps): Promise<{ proofId: string }> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let last: unknown;
  for (let i = 0; ; i++) {
    try {
      await deps.postUnblurred(code, payload);
      return { proofId };
    } catch (e) {
      last = e;
      const wait = UNBLURRED_POST_BACKOFF_MS[i];
      if (malformed(e) || wait === undefined) break;
      await sleep(wait);
    }
  }
  throw new UnblurredPostFailed(proofId, last, () => postKept(code, proofId, payload, deps));
}

/**
 * Re-encode the picture from its pixels (no regions) and clean it (finishProof: only the image
 * chunks or segments survive), encrypt it as kind `unblurred`, `PUT ?kind=unblurred` (the API takes
 * it only from the side the open dispute's moderator asked), then post its key sealed to the
 * moderator only. The pixels and the encoded bytes are zeroed on every way out, before the upload:
 * a failed upload asks for the file again. A failed post after the upload is tried again with
 * backoff and then throws UnblurredPostFailed, whose `retry` posts only (review I2).
 */
export async function sendUnblurred(a: { code: string; picture: UnblurredPicture }, deps: UnblurredSendDeps): Promise<{ proofId: string }> {
  const proofId = newProofId();
  let sealed: { ciphertext: Uint8Array; keyB64: string; sha256: string; width: number; height: number; mime: ProofMime };
  try {
    const fin = await finishProof(a.picture, [], deps);
    try {
      const { ciphertext, key, sha256 } = await encryptProof(fin.bytes, { code: a.code, proofId, kind: 'unblurred' });
      try {
        sealed = { ciphertext, keyB64: await proofKeyToBase64(key), sha256, width: fin.width, height: fin.height, mime: fin.mime };
      } finally {
        key.fill(0);
      }
    } finally {
      fin.bytes.fill(0);
    }
  } finally {
    a.picture.rgba.fill(0);
  }
  await deps.put(a.code, proofId, 'unblurred', sealed.ciphertext);
  const env = parseProofPayload('proof.unblurred', { proofId, key: sealed.keyB64, sha256: sealed.sha256, width: sealed.width, height: sealed.height, mime: sealed.mime });
  return postKept(a.code, proofId, env.payload as ProofUnblurredPayload, deps);
}
