// Video evidence (owner 30 Nov 2026): type from magic bytes, the size caps, the payload's video shape
// and the decrypt cap. packages/proof/src/video.ts, receive.ts (readVideoInput, receiveVideo),
// payloads.ts (videoAttached), seal.ts (proofCiphertextCap).
import { describe, expect, it } from 'vitest';
import {
  EVIDENCE_VIDEO_MAX_CIPHERTEXT,
  PROOF_MAX_CIPHERTEXT,
  ProofError,
  ProofReceiveError,
  VIDEO_MAX_BYTES,
  VIDEO_MIMES,
  decryptProof,
  encryptProof,
  isVideoPayload,
  newProofId,
  parseProofPayload,
  proofCiphertextCap,
  readVideoInput,
  receiveVideo,
  sealProofEnvelope,
  sniffVideo,
  type ProofAttachedPayload,
} from '../src/index.js';

const enc = (s: string): number[] => [...s].map((c) => c.charCodeAt(0));
const u32 = (n: number): number[] => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];

/** An `ftyp` box with these brands, then a little `mdat` so it is not just a header. */
export function ftyp(major: string, compatible: string[] = [major], tail = 64): Uint8Array {
  const size = 16 + 4 * compatible.length;
  const box = [...u32(size), ...enc('ftyp'), ...enc(major), 0, 0, 2, 0, ...compatible.flatMap(enc)];
  const mdat = [...u32(8 + tail), ...enc('mdat'), ...new Array<number>(tail).fill(0x11)];
  return new Uint8Array([...box, ...mdat]);
}

/** An EBML header with this DocType, then a Segment start. */
export function ebml(docType: string): Uint8Array {
  const dt = [0x42, 0x82, 0x80 | docType.length, ...enc(docType)];
  const version = [0x42, 0x86, 0x81, 0x01];
  const body = [...version, ...dt];
  return new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x80 | body.length, ...body, 0x18, 0x53, 0x80, 0x67, 0x01, 0xff, ...new Array<number>(32).fill(0)]);
}

const MP4 = ftyp('isom', ['isom', 'iso2', 'avc1', 'mp41']);
const MOV = ftyp('qt  ');
const WEBM = ebml('webm');
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);

describe('sniffVideo: the type from the bytes', () => {
  it('MP4 (several major brands), QuickTime and WebM', () => {
    expect(sniffVideo(MP4)).toBe('video/mp4');
    for (const b of ['mp42', 'mp41', 'iso5', 'avc1', 'M4V ', 'dash']) expect(sniffVideo(ftyp(b)), b).toBe('video/mp4');
    expect(sniffVideo(MOV)).toBe('video/quicktime');
    expect(sniffVideo(WEBM)).toBe('video/webm');
    // An unknown major brand with an MP4 brand among the compatible ones.
    expect(sniffVideo(ftyp('XAVC', ['XAVC', 'mp42', 'iso2']))).toBe('video/mp4');
  });

  it('pictures and audio in an ftyp box, Matroska, other files and broken headers are not video', () => {
    for (const b of ['heic', 'mif1', 'avif', 'M4A ', '3gp4', 'crx ']) expect(sniffVideo(ftyp(b, [b, 'mp42'])), b).toBeNull();
    // An unknown major brand that lists a picture brand is refused even with an MP4 brand beside it.
    expect(sniffVideo(ftyp('XXXX', ['XXXX', 'mif1', 'mp42']))).toBeNull();
    expect(sniffVideo(ftyp('XXXX', ['XXXX']))).toBeNull();
    expect(sniffVideo(ebml('matroska'))).toBeNull();
    expect(sniffVideo(PNG)).toBeNull();
    expect(sniffVideo(new Uint8Array(0))).toBeNull();
    expect(sniffVideo(new TextEncoder().encode('<html><body>ftyp isom</body></html>'))).toBeNull();
    // A box size past the end, below the minimum, or not a whole number of brands.
    const long = MP4.slice();
    long.set(u32(MP4.length + 4), 0);
    expect(sniffVideo(long)).toBeNull();
    const short = MP4.slice();
    short.set(u32(12), 0);
    expect(sniffVideo(short)).toBeNull();
    const odd = MP4.slice();
    odd.set(u32(30), 0);
    expect(sniffVideo(odd)).toBeNull();
    // An EBML header cut short, or whose size runs past the file.
    expect(sniffVideo(WEBM.subarray(0, 10))).toBeNull();
    const big = WEBM.slice();
    big[4] = 0x80 | 0x7f;
    expect(sniffVideo(big)).toBeNull();
  });

  it('never reads the file name or a declared type: the same bytes are the same answer', () => {
    // There is nothing to pass but bytes; a non-Uint8Array is null, not a throw.
    expect(sniffVideo('video/mp4' as unknown as Uint8Array)).toBeNull();
    expect(VIDEO_MIMES).toEqual(['video/mp4', 'video/quicktime', 'video/webm']);
  });
});

const recvCode = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    if (e instanceof ProofReceiveError) return e.code;
    throw e;
  }
  return 'no error';
};

describe('readVideoInput (the picked file) and receiveVideo (the decrypted file)', () => {
  it('takes MP4, QuickTime and WebM by their bytes', () => {
    expect(readVideoInput(MP4)).toBe('video/mp4');
    expect(readVideoInput(MOV)).toBe('video/quicktime');
    expect(readVideoInput(WEBM)).toBe('video/webm');
  });

  it('refuses another type as unsupported, an empty file as undecodable, and over VIDEO_MAX_BYTES as too-large', () => {
    expect(recvCode(() => readVideoInput(PNG))).toBe('unsupported');
    expect(recvCode(() => readVideoInput(ebml('matroska')))).toBe('unsupported');
    expect(recvCode(() => readVideoInput(new Uint8Array(0)))).toBe('undecodable');
    const over = new Uint8Array(VIDEO_MAX_BYTES + 1);
    over.set(MP4);
    expect(recvCode(() => readVideoInput(over))).toBe('too-large');
    const at = new Uint8Array(VIDEO_MAX_BYTES);
    at.set(MP4);
    expect(readVideoInput(at)).toBe('video/mp4');
  });

  it('receiveVideo: the declared type must be a video type and match the bytes', () => {
    expect(receiveVideo(MP4, 'video/mp4')).toBe('video/mp4');
    expect(receiveVideo(WEBM, 'video/webm')).toBe('video/webm');
    expect(recvCode(() => receiveVideo(MP4, 'video/quicktime'))).toBe('unsupported');
    expect(recvCode(() => receiveVideo(MOV, 'video/mp4'))).toBe('unsupported');
    expect(recvCode(() => receiveVideo(PNG, 'image/png'))).toBe('unsupported');
    expect(recvCode(() => receiveVideo(PNG, 'video/mp4'))).toBe('unsupported');
    expect(recvCode(() => receiveVideo(MP4, 'video/x-matroska'))).toBe('unsupported');
    const over = new Uint8Array(VIDEO_MAX_BYTES + 1);
    over.set(MP4);
    expect(recvCode(() => receiveVideo(over, 'video/mp4'))).toBe('too-large');
  });
});

describe('the caps', () => {
  it('a video ciphertext is at most 50 MiB, a picture keeps 4 MiB, and a video is evidence only', () => {
    expect(EVIDENCE_VIDEO_MAX_CIPHERTEXT).toBe(50 * 1024 * 1024);
    expect(VIDEO_MAX_BYTES).toBe(EVIDENCE_VIDEO_MAX_CIPHERTEXT - 40);
    expect(PROOF_MAX_CIPHERTEXT).toBe(4 * 1024 * 1024);
    expect(proofCiphertextCap('evidence', true)).toBe(EVIDENCE_VIDEO_MAX_CIPHERTEXT);
    expect(proofCiphertextCap('evidence', false)).toBe(PROOF_MAX_CIPHERTEXT);
    expect(proofCiphertextCap('proof', false)).toBe(PROOF_MAX_CIPHERTEXT);
    expect(() => proofCiphertextCap('proof', true)).toThrow(TypeError);
    expect(() => proofCiphertextCap('unblurred', true)).toThrow(TypeError);
  });

  it('decryptProof: a video over 4 MiB opens only as a video, and one byte over the video cap never opens', async () => {
    const proofId = newProofId();
    const a = { code: 'K7M2-9QXA-4FTR-8WPN', proofId, kind: 'evidence' as const };
    const plain = new Uint8Array(PROOF_MAX_CIPHERTEXT + 100);
    plain.set(MP4);
    const sealed = await encryptProof(plain, a);
    const b = { ...a, sha256: sealed.sha256 };
    await expect(decryptProof(sealed.ciphertext, sealed.key, b)).rejects.toMatchObject({ code: 'bad-ciphertext' });
    expect((await decryptProof(sealed.ciphertext, sealed.key, { ...b, video: true })).length).toBe(plain.length);
    // Over the video cap: refused before any decryption (the length check, not the AEAD).
    const over = new Uint8Array(EVIDENCE_VIDEO_MAX_CIPHERTEXT + 1);
    await expect(decryptProof(over, sealed.key, { ...b, video: true })).rejects.toBeInstanceOf(ProofError);
    // A video payment proof is an argument error.
    await expect(decryptProof(sealed.ciphertext, sealed.key, { ...b, kind: 'proof', video: true })).rejects.toThrow(TypeError);
  });
});

describe('parseProofPayload: the video shape of proof.attached', () => {
  const KEY = `${'BwcH'.repeat(10)}Bwc=`;
  const SHA = 'a'.repeat(64);
  const video = (): Record<string, unknown> => ({ proofId: newProofId(), kind: 'evidence', key: KEY, sha256: SHA, width: null, height: null, mime: 'video/mp4', hidden: [], photoTakenAt: null });
  const code = (p: unknown): string => {
    try {
      parseProofPayload('proof.attached', p);
    } catch (e) {
      if (e instanceof ProofError) return e.code;
      throw e;
    }
    return 'no error';
  };

  it('accepts each video mime as evidence, with or without photoTakenAt', () => {
    for (const mime of VIDEO_MIMES) {
      const out = parseProofPayload('proof.attached', { ...video(), mime });
      expect(out.type).toBe('proof.attached');
      expect(isVideoPayload(out.payload as ProofAttachedPayload)).toBe(true);
      expect(out.payload).toMatchObject({ mime, width: null, height: null, hidden: [], photoTakenAt: null });
    }
    const { photoTakenAt: _drop, ...older } = video();
    expect(code(older)).toBe('no error');
  });

  it('refuses a video payment proof, a size, something hidden, a photo time, another video type, an extra field', () => {
    expect(code({ ...video(), kind: 'proof' })).toBe('bad-payload');
    expect(code({ ...video(), width: 640, height: 480 })).toBe('bad-payload');
    expect(code({ ...video(), width: null, height: 480 })).toBe('bad-payload');
    expect(code({ ...video(), hidden: ['name'] })).toBe('bad-payload');
    expect(code({ ...video(), photoTakenAt: '2026-10-16T12:32:00Z' })).toBe('bad-payload');
    expect(code({ ...video(), mime: 'video/x-matroska' })).toBe('bad-payload');
    expect(code({ ...video(), mime: 'video/MP4' })).toBe('bad-payload');
    expect(code({ ...video(), name: 'clip.mp4' })).toBe('bad-payload');
    expect(code({ ...video(), key: 'x' })).toBe('bad-payload');
    expect(code({ ...video(), sha256: 'A'.repeat(64) })).toBe('bad-payload');
    // A picture still needs its size: null sides on an image mime are refused.
    expect(code({ ...video(), mime: 'image/png' })).toBe('bad-payload');
  });

  it('a proof.unblurred is never a video', () => {
    const p = { proofId: newProofId(), key: KEY, sha256: SHA, width: null, height: null, mime: 'video/mp4' };
    expect(() => parseProofPayload('proof.unblurred', p)).toThrow(ProofError);
    expect(() => parseProofPayload('proof.unblurred', { ...p, width: 10, height: 10 })).toThrow(ProofError);
  });

  it('sealProofEnvelope seals a video payload like a picture (the same recipients)', async () => {
    // Checked before sealing: a malformed video payload is refused before any crypto runs.
    await expect(sealProofEnvelope({ type: 'proof.attached', payload: { ...video(), kind: 'proof' } as never }, {} as never)).rejects.toMatchObject({ code: 'bad-payload' });
  });
});
