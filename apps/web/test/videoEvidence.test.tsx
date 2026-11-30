// @vitest-environment happy-dom
// Owner Jess, 30 Nov 2026: "You can upload a video or a picture but automatic privacy filter tools
// only apply to pictures. For video they would, if they are concerned about what can be seen in the
// video they must use their own video editing like tools".
//
// - proof/video.ts: the picked file's type comes from its bytes; the bytes are encrypted exactly as
//   picked (no OCR, blur, redraw or metadata strip) under the picture's AEAD, PUT with media=video,
//   and the key posted as a `proof.attached` video payload (evidence only).
// - screens/proof/AddVideo.tsx: the pictures-only warning shows before a file is picked and beside
//   Send; a file that is not MP4, MOV or WebM by its bytes is refused with a clear line.
// - screens/proof/ChatProof.tsx -> VideoThumb.tsx: a video line is fetched, decrypted under the video
//   cap, checked (`playableVideo`) and played from a Blob URL that is revoked when it goes.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act } from 'react';
import {
  EVIDENCE_VIDEO_MAX_CIPHERTEXT,
  VIDEO_MAX_BYTES,
  decryptProof,
  encryptProof,
  newProofId,
  parseProofPayload,
  proofKeyFromBase64,
  proofKeyToBase64,
  type ProofAttachedPayload,
  type VideoAttachedPayload,
} from '@x2f/proof';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProofInputError, putVideoEvidence } from '../src/proof/upload.js';
import { type PickedVideo, prepareVideo, sendVideoEvidence } from '../src/proof/video.js';
import { AddVideo, VIDEO_NOT_VIDEO, VIDEO_PRIVACY_BODY, VIDEO_PRIVACY_TITLE, VIDEO_SENT, VIDEO_TOO_LARGE } from '../src/screens/proof/AddVideo.js';
import { ChatProof } from '../src/screens/proof/ChatProof.js';
import { VIDEO_REFUSED_TITLE } from '../src/screens/proof/VideoThumb.js';
import { fire, render } from './render.js';

// A path, not `new URL(...)`: under happy-dom the global URL is the DOM's, which node's fileURLToPath refuses.
const ROOT = `${resolve(dirname(fileURLToPath(import.meta.url)), '../../..')}/`;
const CODE = 'K7M2-9QXA-4FTR-8WPN';
const enc = (s: string): number[] => [...s].map((c) => c.charCodeAt(0));

/** An MP4: an `ftyp` box (isom) and a little `mdat`. */
function mp4(extra = 64): Uint8Array {
  const ftyp = [0, 0, 0, 24, ...enc('ftyp'), ...enc('isom'), 0, 0, 2, 0, ...enc('isom'), ...enc('mp41')];
  return new Uint8Array([...ftyp, 0, 0, 0, 8 + extra, ...enc('mdat'), ...new Array<number>(extra).fill(0x5a)]);
}
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, ...enc('IHDR')]);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const inputCode = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (e) {
    if (e instanceof ProofInputError) return e.code;
    throw e;
  }
  return 'no error';
};

describe('prepareVideo: the type from the bytes, never the name or the browser type', () => {
  it('an MP4 named and typed as a picture is a video; a picture named and typed as MP4 is refused', async () => {
    const v = await prepareVideo(new File([mp4() as Uint8Array<ArrayBuffer>], 'holiday.png', { type: 'image/png' }));
    expect(v.mime).toBe('video/mp4');
    expect(await inputCode(prepareVideo(new File([PNG], 'clip.mp4', { type: 'video/mp4' })))).toBe('unsupported');
    expect(await inputCode(prepareVideo(new File([new Uint8Array(0)], 'empty.mp4', { type: 'video/mp4' })))).toBe('undecodable');
  });

  it('over the video cap is too-large before the file is read', async () => {
    const arrayBuffer = vi.fn();
    const big = { size: VIDEO_MAX_BYTES + 1, arrayBuffer } as unknown as Blob;
    expect(await inputCode(prepareVideo(big))).toBe('too-large');
    expect(arrayBuffer).not.toHaveBeenCalled();
  });
});

describe('sendVideoEvidence: no privacy filter, the same end-to-end encryption', () => {
  it('the ciphertext opens, with the payload key, to exactly the picked bytes: nothing blurred, redrawn or stripped', async () => {
    const original = mp4(500);
    const video: PickedVideo = { bytes: original.slice(), mime: 'video/mp4' };
    const calls: string[] = [];
    let stored: Uint8Array | null = null;
    let posted: ProofAttachedPayload | null = null;
    const r = await sendVideoEvidence(
      { code: CODE, video },
      {
        put: async (_c, _id, ct) => {
          calls.push('put');
          stored = ct;
        },
        postAttached: async (_c, p) => {
          calls.push('post');
          posted = p;
        },
      },
    );
    expect(calls).toEqual(['put', 'post']);
    const p = posted! as VideoAttachedPayload;
    expect(p).toMatchObject({ proofId: r.proofId, kind: 'evidence', mime: 'video/mp4', width: null, height: null, hidden: [], photoTakenAt: null });
    // The payload is one parseProofPayload takes as it is.
    expect(parseProofPayload('proof.attached', p).payload).toEqual(p);
    const key = await proofKeyFromBase64(p.key);
    const plain = await decryptProof(stored!, key, { code: CODE, proofId: p.proofId, kind: 'evidence', sha256: p.sha256, video: true });
    expect(Buffer.from(plain).equals(Buffer.from(original))).toBe(true);
    // This device's copy of the video is zeroed once encrypted.
    expect(video.bytes.every((b) => b === 0)).toBe(true);
  });

  it('proof/video.ts reaches none of the picture privacy tools (OCR, detection, blur, clean, redraw)', () => {
    const src = readFileSync(`${ROOT}apps/web/src/proof/video.ts`, 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
    for (const name of ['detectSensitive', 'padAndMerge', 'redact', 'cleanImage', 'assertClean', 'readPhotoTime', 'photoTakenAt(', 'ocr', 'finishProof', 'prepareProof', 'BlurEditor', 'encode(']) {
      expect(src, name).not.toContain(name);
    }
  });

  it('putVideoEvidence asks for media=video as evidence', async () => {
    const f = vi.fn(async () => new Response(null, { status: 204 }));
    await putVideoEvidence(CODE, 'P'.repeat(26), new Uint8Array(40), f as unknown as typeof fetch);
    expect((f.mock.calls as unknown as [string][])[0]![0]).toBe(`/v1/trades/${CODE}/proofs/${'P'.repeat(26)}?kind=evidence&media=video`);
  });
});

const settle = () => act(async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0)); });

function pickFile(host: HTMLElement, file: File) {
  const input = host.querySelector('input[type=file]') as HTMLInputElement;
  Object.defineProperty(input, 'files', { value: [file], configurable: true });
  fire(input, new Event('change', { bubbles: true }));
}

describe('AddVideo: the warning before upload, then send', () => {
  it('shows the pictures-only warning before anything is picked, and the picker takes video only', () => {
    const { host } = render(<AddVideo code={CODE} deps={{ put: vi.fn(), postAttached: vi.fn() }} />);
    const warn = host.querySelector('[data-part="video-privacy"]')!;
    expect(warn.textContent).toContain(VIDEO_PRIVACY_TITLE);
    expect(warn.textContent).toContain(VIDEO_PRIVACY_BODY);
    expect(VIDEO_PRIVACY_BODY).toMatch(/automatic privacy tools work on pictures only/);
    expect(VIDEO_PRIVACY_BODY).toMatch(/crop it or cover those parts with your own video editor/);
    // Part of the page, read with the picker.
    expect(warn.getAttribute('role')).toBeNull();
    const input = host.querySelector('input[type=file]') as HTMLInputElement;
    expect(input.accept).not.toMatch(/image/);
    expect(input.getAttribute('aria-describedby')).toBe(warn.parentElement!.id);
  });

  it('a file that is not a video by its bytes gets a clear line; one over the cap says to trim it', async () => {
    const { host } = render(<AddVideo code={CODE} deps={{ put: vi.fn(), postAttached: vi.fn() }} />);
    pickFile(host, new File([PNG], 'clip.mp4', { type: 'video/mp4' }));
    await settle();
    expect(host.querySelector('[data-part="video-cant-use"]')?.textContent).toBe(VIDEO_NOT_VIDEO);
    const tooBig = render(<AddVideo code={CODE} prepare={async () => Promise.reject(new ProofInputError('too-large'))} deps={{ put: vi.fn(), postAttached: vi.fn() }} />);
    pickFile(tooBig.host, new File([mp4() as Uint8Array<ArrayBuffer>], 'long.mp4'));
    await settle();
    expect(tooBig.host.querySelector('[data-part="video-cant-use"]')?.textContent).toBe(VIDEO_TOO_LARGE);
  });

  it('a video goes up as it is, with the warning still beside Send', async () => {
    const put = vi.fn(async () => undefined);
    const postAttached = vi.fn(async () => undefined);
    const onSent = vi.fn();
    const { host } = render(<AddVideo code={CODE} deps={{ put, postAttached }} onSent={onSent} />);
    pickFile(host, new File([mp4() as Uint8Array<ArrayBuffer>], 'screen.mov'));
    await settle();
    expect(host.querySelector('[data-part="video-privacy"]')).not.toBeNull();
    const send = host.querySelector('[data-part="video-send"]') as HTMLButtonElement;
    expect(send).not.toBeNull();
    fire(send, new MouseEvent('click', { bubbles: true }));
    await settle();
    expect(put).toHaveBeenCalledTimes(1);
    expect(postAttached).toHaveBeenCalledTimes(1);
    expect((postAttached.mock.calls[0] as unknown as [string, ProofAttachedPayload])[1]).toMatchObject({ kind: 'evidence', mime: 'video/mp4', hidden: [] });
    expect(onSent).toHaveBeenCalled();
    expect(host.querySelector('[data-part="video-sent"]')?.textContent).toBe(VIDEO_SENT);
    // The file name is never shown.
    expect(host.textContent).not.toContain('screen.mov');
  });
});

describe('ChatProof plays a video line through VideoThumb', () => {
  async function made(plain: Uint8Array, mime: VideoAttachedPayload['mime'] = 'video/mp4') {
    const proofId = newProofId();
    const { ciphertext, key, sha256 } = await encryptProof(plain, { code: CODE, proofId, kind: 'evidence' });
    const payload: VideoAttachedPayload = { proofId, kind: 'evidence', key: await proofKeyToBase64(key), sha256, width: null, height: null, mime, hidden: [], photoTakenAt: null };
    return { payload, ciphertext };
  }
  async function shown(host: HTMLElement) {
    const until = Date.now() + 4000;
    while (host.querySelector('[data-part="proof-checking"]') !== null && Date.now() < until) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 5));
      });
    }
    await settle();
  }

  it('a <video controls> on a Blob URL of the checked type, revoked when it goes; never an <img>', async () => {
    // Over the picture cap: a video reads and decrypts under its own cap.
    const plain = mp4(4 * 1024 * 1024);
    const { payload, ciphertext } = await made(plain);
    expect(ciphertext.length).toBeLessThan(EVIDENCE_VIDEO_MAX_CIPHERTEXT);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(ciphertext as Uint8Array<ArrayBuffer>, { status: 200 })));
    const blobs: Blob[] = [];
    const create = vi.spyOn(URL, 'createObjectURL').mockImplementation((b) => {
      blobs.push(b as Blob);
      return `blob:x2f/${blobs.length}`;
    });
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const r = render(<ChatProof tradeCode={CODE} proof={payload} />);
    await shown(r.host);
    const video = r.host.querySelector('video[data-part="chat-video"]') as HTMLVideoElement;
    expect(video).not.toBeNull();
    expect(video.hasAttribute('controls')).toBe(true);
    expect(video.getAttribute('src')).toMatch(/^blob:x2f\//);
    expect(r.host.querySelector('img')).toBeNull();
    expect(create).toHaveBeenCalled();
    expect(blobs.at(-1)!.type).toBe('video/mp4');
    expect(Buffer.from(await blobs.at(-1)!.arrayBuffer()).equals(Buffer.from(plain))).toBe(true);
    const url = video.getAttribute('src');
    r.unmount();
    expect(revoke).toHaveBeenCalledWith(url);
  });

  it('a decrypted file whose bytes are not the declared video type is refused and never played', async () => {
    const { payload, ciphertext } = await made(mp4(), 'video/webm');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(ciphertext as Uint8Array<ArrayBuffer>, { status: 200 })));
    const create = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => 'blob:x2f/never');
    const r = render(<ChatProof tradeCode={CODE} proof={payload} />);
    await shown(r.host);
    expect(r.host.textContent).toContain(VIDEO_REFUSED_TITLE);
    expect(r.host.querySelector('video')).toBeNull();
    expect(create).not.toHaveBeenCalled();
  });
});
