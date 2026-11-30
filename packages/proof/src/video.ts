/**
 * Video as dispute evidence (owner 30 Nov 2026: "You can upload a video or a picture but automatic
 * privacy filter tools only apply to pictures. For video they would, if they are concerned about
 * what can be seen in the video they must use their own video editing like tools").
 *
 * A video travels the picture's path: one fresh key and nonce, XChaCha20-Poly1305 over the whole
 * file (seal.ts `encryptProof`), the ciphertext PUT to the API, its key in a `proof.attached`
 * envelope (payloads.ts) of kind `evidence` only. What differs:
 * - nothing on the device blurs, redacts, re-encodes or strips it: the trader's own file goes as it
 *   is, after the warning that the privacy tools work on pictures only (apps/web);
 * - the type is decided from the bytes (an ISO-BMFF `ftyp` box or a WebM EBML header), never from the
 *   file name or the browser's word, on the sender's device and again on every receiving device;
 * - the cap is EVIDENCE_VIDEO_MAX_CIPHERTEXT, not PROOF_MAX_CIPHERTEXT (see there for why 50 MiB);
 * - a video is never a payment proof (`kind: 'proof'`) or an unblurred copy: those stay pictures,
 *   since the seller's proof check and the blur check read pictures.
 *
 * The checks that throw (`readVideoInput`, `receiveVideo`) are in receive.ts, beside the picture's.
 * Pure logic, no I/O, no Node-only APIs.
 */
export type VideoMime = 'video/mp4' | 'video/quicktime' | 'video/webm';
export const VIDEO_MIMES: readonly VideoMime[] = ['video/mp4', 'video/quicktime', 'video/webm'];

/**
 * The largest video ciphertext (nonce + video + tag) anyone stores or decrypts: 50 MiB.
 *
 * Not 100 MiB: the whole file is encrypted in one piece in the browser (libsodium's wasm build, the
 * picture's path), which holds the file, its copy in the wasm heap, the AEAD output and the
 * ciphertext at once, and the wasm heap never shrinks afterwards. Measured with libsodium-wrappers
 * 0.8.4 on Node 24 (encrypt then decrypt): 50 MiB peaks near 280 MB resident, 100 MiB near 535 MB,
 * which a phone browser tab may not have. The API also buffers each body whole (proofs/routes.ts
 * `readCapped`) and keeps it in one Postgres bytea row. A minute or two of a phone's screen
 * recording fits in 50 MiB; a longer one is trimmed first.
 */
export const EVIDENCE_VIDEO_MAX_CIPHERTEXT = 50 * 1024 * 1024;
/**
 * Owner 30 Nov 2026: of a side's pieces of dispute evidence (the API's EVIDENCE_MAX_PER_SIDE, 5), at
 * most this many may be videos. Here so the trader app can say the number it is held to (review N3).
 */
export const EVIDENCE_VIDEO_MAX_PER_SIDE = 2;
/** The cap on the video file itself: the ciphertext adds a 24-byte nonce and a 16-byte tag. */
export const VIDEO_MAX_BYTES = EVIDENCE_VIDEO_MAX_CIPHERTEXT - 40;

export const isVideoMime = (m: unknown): m is VideoMime => typeof m === 'string' && (VIDEO_MIMES as readonly string[]).includes(m);

const ascii = (b: Uint8Array, at: number, n: number): string => String.fromCharCode(...b.subarray(at, at + n));
const u32be = (b: Uint8Array, at: number): number => ((b[at]! << 24) | (b[at + 1]! << 16) | (b[at + 2]! << 8) | b[at + 3]!) >>> 0;

/** QuickTime's own major brand. */
const QT_BRAND = 'qt  ';
/** Major brands of MP4 video files (ISO/IEC 14496-12 and -14, and the common camera and phone ones). */
const MP4_BRANDS = new Set(['isom', 'iso2', 'iso3', 'iso4', 'iso5', 'iso6', 'iso7', 'iso8', 'iso9', 'mp41', 'mp42', 'avc1', 'M4V ', 'M4VH', 'M4VP', 'dash', 'mmp4', 'MSNV']);
/**
 * Brands that put an `ftyp` box on something that is not a video: HEIF/HEIC and AVIF pictures, MP4
 * audio, JPEG 2000, 3GP (phone video, but not a type we take), CR3 raw photos. Any of these as the
 * major brand is refused even when an MP4 brand is listed as compatible.
 */
const NOT_VIDEO_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1', 'avif', 'avis', 'avci', 'M4A ', 'M4B ', 'M4P ', 'jp2 ', 'jpx ', 'crx ', '3gp4', '3gp5', '3gp6', '3g2a']);

/** An ISO-BMFF file's type from its leading `ftyp` box, or null. */
function sniffBmff(b: Uint8Array): VideoMime | null {
  if (b.length < 16 || ascii(b, 4, 4) !== 'ftyp') return null;
  const size = u32be(b, 0);
  // size: 8-byte header, major brand, minor version, then whole 4-byte compatible brands.
  if (size < 16 || size > b.length || size > 4096 || size % 4 !== 0) return null;
  const major = ascii(b, 8, 4);
  if (major === QT_BRAND) return 'video/quicktime';
  if (MP4_BRANDS.has(major)) return 'video/mp4';
  if (NOT_VIDEO_BRANDS.has(major)) return null;
  // An unknown major brand counts only when an MP4 brand is listed as compatible and no picture,
  // audio or other non-video brand is.
  const compatible: string[] = [];
  for (let at = 16; at < size; at += 4) compatible.push(ascii(b, at, 4));
  if (compatible.some((c) => NOT_VIDEO_BRANDS.has(c))) return null;
  return compatible.some((c) => MP4_BRANDS.has(c)) ? 'video/mp4' : null;
}

/** An EBML variable-length integer at `at`: its length (1..8) and value with the marker bit removed; null if malformed. */
function vint(b: Uint8Array, at: number, keepMarker: boolean): { len: number; value: number } | null {
  if (at >= b.length) return null;
  const first = b[at]!;
  let len = 1;
  while (len <= 8 && (first & (0x80 >> (len - 1))) === 0) len++;
  if (len > 8 || at + len > b.length) return null;
  let value = keepMarker ? first : first & (0xff >> len);
  for (let i = 1; i < len; i++) value = value * 256 + b[at + i]!;
  return { len, value };
}

const EBML_ID = 0x1a45dfa3;
const DOCTYPE_ID = 0x4282;

/** A WebM file: an EBML header whose DocType is exactly "webm" (Matroska's "matroska" is not taken). */
function sniffWebm(b: Uint8Array): VideoMime | null {
  if (b.length < 8 || u32be(b, 0) !== EBML_ID) return null;
  const size = vint(b, 4, false);
  if (size === null) return null;
  const start = 4 + size.len;
  const end = start + size.value;
  if (size.value > 4096 || end > b.length) return null;
  let at = start;
  while (at < end) {
    const id = vint(b, at, true);
    if (id === null || id.len > 4) return null;
    const len = vint(b, at + id.len, false);
    if (len === null) return null;
    const data = at + id.len + len.len;
    if (data + len.value > end) return null;
    if (id.value === DOCTYPE_ID) return ascii(b, data, len.value).replace(/\0+$/, '') === 'webm' ? 'video/webm' : null;
    at = data + len.value;
  }
  return null;
}

/** The video type the magic bytes say (MP4, QuickTime or WebM), or null. */
export function sniffVideo(b: Uint8Array): VideoMime | null {
  if (!(b instanceof Uint8Array)) return null;
  return sniffBmff(b) ?? sniffWebm(b);
}
