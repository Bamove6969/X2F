import { useEffect, useState } from 'react';
import { readCaseEvidence } from '../api.js';
import type { ChatKeys } from '../chat/client.js';
import { EVIDENCE_VIDEO_MAX_CIPHERTEXT_BYTES } from '../chat/types.js';
import { videoBlob } from '../chat/video.js';
import { Button } from './kit.js';

// Owner 30 Nov 2026: a trader's video evidence in the moderator's case (ModCase's full chat).
// DESIGNER-REVIEW: no board draws it. COPY-UNSIGNED.

// COPY-UNSIGNED
export const VIDEO_LOAD = 'Play video';
// COPY-UNSIGNED
export const VIDEO_LOADING = 'Opening the video on this device…';
// COPY-UNSIGNED
// not-a-refusal: a check on what the server sent, or a fault, not a rule
export const VIDEO_UNOPENED = 'This video did not open on this device. It may be gone, or it did not check out.';
// COPY-UNSIGNED: the traders' own edits are the only privacy step a video gets (owner 30 Nov 2026).
export const VIDEO_NOT_BLURRED = 'Videos are not blurred by X2F. The trader was asked to crop or cover anything private first.';

type State = { kind: 'idle' } | { kind: 'loading' } | { kind: 'ready'; blob: Blob } | { kind: 'refused' };

/**
 * One video piece of evidence: on "Play video", its ciphertext is read from the API
 * (`readCaseEvidence`, at most the video cap) and decrypted and type-checked in the chat key worker
 * (`keys.openVideo`); the checked bytes become a typed Blob (`videoBlob`) played in <video controls>
 * from a Blob URL that is revoked when the player goes. Nothing is fetched until asked: a video can
 * be 50 MiB.
 */
export function EvidenceVideo({
  code,
  handle,
  proofId,
  keys,
  label,
  read = readCaseEvidence,
}: {
  code: string;
  handle: string;
  proofId: string;
  keys: Pick<ChatKeys, 'openVideo'>;
  label: string;
  read?: typeof readCaseEvidence;
}) {
  const [state, setState] = useState<State>({ kind: 'idle' });
  const [url, setUrl] = useState<string | null>(null);
  const blob = state.kind === 'ready' ? state.blob : null;
  useEffect(() => {
    if (blob === null) return;
    const url = URL.createObjectURL(blob);
    setUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [blob]);

  const load = async () => {
    setState({ kind: 'loading' });
    try {
      const { ciphertext, uploader } = await read(code, proofId, EVIDENCE_VIDEO_MAX_CIPHERTEXT_BYTES);
      const v = await keys.openVideo(handle, code, proofId, ciphertext, uploader);
      let checked: Blob;
      try {
        checked = videoBlob(v);
      } finally {
        v.bytes.fill(0);
      }
      setState({ kind: 'ready', blob: checked });
    } catch {
      setState({ kind: 'refused' });
    }
  };

  if (state.kind === 'refused') {
    return (
      <p className="x2f-staff-hint" data-part="evidence-video-refused">
        {VIDEO_UNOPENED}
      </p>
    );
  }
  if (state.kind === 'idle' || state.kind === 'loading') {
    return (
      <span className="x2f-staff-video">
        <Button variant="secondary" disabled={state.kind === 'loading'} onClick={() => void load()} data-part="evidence-video-load">
          {state.kind === 'loading' ? VIDEO_LOADING : VIDEO_LOAD}
        </Button>
        <span className="x2f-staff-hint">{VIDEO_NOT_BLURRED}</span>
      </span>
    );
  }
  return (
    <span className="x2f-staff-video">
      {url === null ? null : <video className="x2f-staff-video__player" data-part="evidence-video" src={url} controls preload="metadata" playsInline aria-label={label} />}
      <span className="x2f-staff-hint">{VIDEO_NOT_BLURRED}</span>
    </span>
  );
}
