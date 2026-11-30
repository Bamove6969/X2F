// A video piece of dispute evidence on the receiving device (owner 30 Nov 2026). It takes the
// decrypted bytes and the type the `proof.attached` envelope declares, runs the receiving device's
// check (`playableVideo`: the declared type is MP4, QuickTime or WebM and the bytes' magic is that
// type, within the video cap) and plays the checked copy from a Blob URL that is revoked when the
// player goes. A video that fails the check is never played: the user sees the refusal instead.
// Unlike a picture there is no redraw; the browser's own player decodes the file.
import { useEffect, useRef, useState } from 'react';
import { Notice } from '../../ui/Notice.js';
import { playableVideo } from '../../proof/receive.js';
import './proof.css';

// COPY-UNSIGNED
export const VIDEO_REFUSED_TITLE = 'Could not play this video';
// COPY-UNSIGNED
export const VIDEO_REFUSED_BODY = 'This video could not be checked safely on your device, so it is not played.';

type State = { kind: 'checking' } | { kind: 'ready'; url: string } | { kind: 'refused' };

export function VideoThumb({ bytes, mime, label, onChecked }: { bytes: Uint8Array; mime: string; label: string; onChecked?: (ok: boolean) => void }) {
  const [state, setState] = useState<State>({ kind: 'checking' });
  const report = useRef(onChecked);
  report.current = onChecked;
  // The check runs once per bytes and type, and its Blob is kept: the caller zeroes the plaintext once
  // told it was checked, and a re-run of the effect (React's StrictMode) makes a new URL from this Blob.
  const checked = useRef<{ bytes: Uint8Array; mime: string; blob: Blob | null } | null>(null);
  if (checked.current === null || checked.current.bytes !== bytes || checked.current.mime !== mime) {
    let blob: Blob | null;
    try {
      blob = playableVideo(bytes, mime);
    } catch {
      blob = null;
    }
    checked.current = { bytes, mime, blob };
  }
  const blob = checked.current.blob;
  useEffect(() => {
    if (blob === null) {
      setState({ kind: 'refused' });
      report.current?.(false);
      return;
    }
    const url = URL.createObjectURL(blob);
    setState({ kind: 'ready', url });
    report.current?.(true);
    return () => URL.revokeObjectURL(url);
  }, [blob]);

  if (state.kind === 'refused') {
    return (
      <Notice tone="danger" title={VIDEO_REFUSED_TITLE} data-part="video-refused">
        {VIDEO_REFUSED_BODY}
      </Notice>
    );
  }
  if (state.kind === 'checking') return null;
  return <video className="x2f-chat-video" data-part="chat-video" src={state.url} controls preload="metadata" playsInline aria-label={label} />;
}
