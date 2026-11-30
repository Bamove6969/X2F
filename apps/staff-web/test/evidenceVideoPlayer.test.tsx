// @vitest-environment happy-dom
// Owner 30 Nov 2026: the moderator plays a trader's video evidence. Nothing is fetched until "Play
// video"; then the ciphertext is read (at most the video cap), opened in the chat key worker, and
// played in <video controls> from a Blob URL that is revoked when the player goes.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EVIDENCE_VIDEO_MAX_CIPHERTEXT_BYTES } from '../src/chat/types.js';
import { EvidenceVideo, VIDEO_LOAD, VIDEO_NOT_BLURRED, VIDEO_UNOPENED } from '../src/ui/EvidenceVideo.js';
import { cleanup, click, render, settle } from './helpers.js';

const part = (p: string) => document.querySelector(`[data-part="${p}"]`);
const bytes = () => Uint8Array.of(0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 1, 2, 3, 4);

function urls() {
  const made: Blob[] = [];
  const revoked: string[] = [];
  vi.spyOn(URL, 'createObjectURL').mockImplementation((b) => {
    made.push(b as Blob);
    return `blob:test/${made.length}`;
  });
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation((u) => {
    revoked.push(u);
  });
  return { made, revoked };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('EvidenceVideo (owner 30 Nov 2026)', () => {
  it('reads nothing until asked; then plays the checked video in <video controls> from a Blob URL, revoked when it goes; the opened bytes are wiped', async () => {
    const u = urls();
    const read = vi.fn(async () => ({ ciphertext: new Uint8Array(40), uploader: 'seller' as const }));
    const opened = { bytes: bytes(), mime: 'video/mp4' as const };
    const openVideo = vi.fn(async () => opened);
    render(<EvidenceVideo code="7RWD3MXEKQ84HN2T" handle="h" proofId="p" keys={{ openVideo }} label="Video evidence from the seller" read={read} />);
    expect(read).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain(VIDEO_NOT_BLURRED);
    expect(part('evidence-video-load')?.textContent).toBe(VIDEO_LOAD);
    await click(part('evidence-video-load'));
    await settle();
    expect(read).toHaveBeenCalledWith('7RWD3MXEKQ84HN2T', 'p', EVIDENCE_VIDEO_MAX_CIPHERTEXT_BYTES);
    expect(openVideo).toHaveBeenCalledWith('h', '7RWD3MXEKQ84HN2T', 'p', new Uint8Array(40), 'seller');
    const video = part('evidence-video') as HTMLVideoElement;
    expect(video.tagName).toBe('VIDEO');
    expect(video.hasAttribute('controls')).toBe(true);
    expect(video.getAttribute('src')).toBe('blob:test/1');
    expect(video.getAttribute('aria-label')).toBe('Video evidence from the seller');
    expect(u.made).toHaveLength(1);
    expect(u.made[0]!.type).toBe('video/mp4');
    expect(u.made[0]!.size).toBe(12);
    expect(opened.bytes.every((b) => b === 0)).toBe(true);
    expect(u.revoked).toEqual([]);
    cleanup();
    expect(u.revoked).toEqual(['blob:test/1']);
  });

  it('a video that does not open, or opens as another type, is not played: no Blob URL', async () => {
    const u = urls();
    for (const openVideo of [
      vi.fn(async () => {
        throw new Error('unreadable');
      }),
      vi.fn(async () => ({ bytes: bytes(), mime: 'text/html' as never })),
    ]) {
      render(<EvidenceVideo code="7RWD3MXEKQ84HN2T" handle="h" proofId="p" keys={{ openVideo }} label="v" read={async () => ({ ciphertext: new Uint8Array(1), uploader: 'buyer' as const })} />);
      await click(part('evidence-video-load'));
      await settle();
      expect(part('evidence-video-refused')?.textContent).toBe(VIDEO_UNOPENED);
      expect(document.querySelector('video')).toBeNull();
      cleanup();
    }
    expect(u.made).toEqual([]);
  });
});
