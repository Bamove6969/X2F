import type { OpenedVideo } from './types.js';

/** The video types the chat key worker checks a decrypted video against (@x2f/proof VIDEO_MIMES). */
const MIMES: readonly string[] = ['video/mp4', 'video/quicktime', 'video/webm'];

/**
 * Owner 30 Nov 2026: the Blob the staff app plays a video piece of evidence from (ui/EvidenceVideo.tsx).
 * The worker decrypted it and checked its bytes are the type its envelope declared (keys/reader.ts
 * `openVideo`, @x2f/proof `receiveVideo`); the Blob is typed with that checked type, and anything
 * else the worker answered is refused here (a TypeError), so the player never gets an untyped file.
 */
export function videoBlob(v: OpenedVideo): Blob {
  if (v === null || typeof v !== 'object' || !(v.bytes instanceof Uint8Array) || !MIMES.includes(v.mime)) throw new TypeError('videoBlob: not a checked video');
  return new Blob([v.bytes as Uint8Array<ArrayBuffer>], { type: v.mime });
}
