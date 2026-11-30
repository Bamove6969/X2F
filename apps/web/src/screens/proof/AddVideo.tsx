import { useEffect, useId, useRef, useState } from 'react';
import { ChatFailed, chatClient, openTradeChat } from '../../chat/client.js';
import { ProofInputError, putVideoEvidence } from '../../proof/upload.js';
import { type PickedVideo, type VideoSendDeps, prepareVideo, sendVideoEvidence } from '../../proof/video.js';
import { Button } from '../../ui/Button.js';
import { Notice } from '../../ui/Notice.js';

// Owner Jess, 30 Nov 2026: a video is standard dispute evidence, but the automatic privacy tools
// work on pictures only; a trader worried about what a video shows edits it in their own tools
// first. DESIGNER-REVIEW: no board draws the video row (DisputeRoom.dc.html has only "Add more
// evidence"); it follows that row's dashed slot. Every line below is COPY-UNSIGNED.

// COPY-UNSIGNED
export const VIDEO_ADD_TITLE = 'Add a video';
// COPY-UNSIGNED
export const VIDEO_ADD_HINT = 'MP4, MOV or WebM. The other trader and the moderator can see it in the chat.';
// COPY-UNSIGNED: shown before a video is picked, and again beside Send (owner 30 Nov 2026).
export const VIDEO_PRIVACY_TITLE = 'Nothing in a video is blurred for you';
// COPY-UNSIGNED
export const VIDEO_PRIVACY_BODY =
  "The automatic privacy tools work on pictures only. A video is sent exactly as it is. If it shows anything private, such as card or account numbers, names, or other chats, crop it or cover those parts with your own video editor before you add it.";
// COPY-UNSIGNED
export const VIDEO_READY = 'Video ready to send.';
// COPY-UNSIGNED
export const VIDEO_PREPARING = 'Getting your video ready…';
// COPY-UNSIGNED
export const VIDEO_SENT = 'Video sent. The moderator and the other trader can see it in the chat.';
// COPY-UNSIGNED
// not-a-refusal: an input check on the picked file (pick another), not an X2F rule
export const VIDEO_NOT_VIDEO = "This file isn't an MP4, MOV or WebM video. Pick another file.";
// COPY-UNSIGNED
// not-a-refusal: an input check on the picked file (trim it), not an X2F rule
export const VIDEO_TOO_LARGE = 'This video is over 50 MB. Trim it with your video editor, then add it again.';
// COPY-UNSIGNED
export const VIDEO_UNREADABLE = 'This file is empty or unreadable. Pick another file.';
// COPY-UNSIGNED
export const VIDEO_SEND_FAILED = "Couldn't send your video. Check your connection and try again.";
// COPY-UNSIGNED: as PROOF_SEND_UNCERTAIN (AddProof.tsx).
export const VIDEO_SEND_UNCERTAIN = 'Your video may have been sent. Check the chat before you send it again.';

/** What a refused pick says, by ProofInputError code. */
function pickError(e: unknown): string {
  if (e instanceof ProofInputError && e.code === 'unsupported') return VIDEO_NOT_VIDEO;
  if (e instanceof ProofInputError && e.code === 'too-large') return VIDEO_TOO_LARGE;
  return VIDEO_UNREADABLE;
}

/** The real send: the ciphertext up with `media=video`, its key in the trade's chat. Never counted as a payment proof. */
export function tradeVideoDeps(): VideoSendDeps {
  return {
    put: (code, proofId, ciphertext) => putVideoEvidence(code, proofId, ciphertext),
    postAttached: async (code, payload) => {
      await chatClient().sendProof(await openTradeChat(code), payload);
    },
  };
}

type Step = { s: 'pick'; error: string | null } | { s: 'preparing' } | { s: 'ready'; busy: boolean } | { s: 'sent' };

const MB = 1024 * 1024;

/**
 * DisputeRoom's "Add a video" (owner 30 Nov 2026): the privacy warning first, then pick, then send.
 * The picked file's name is never shown or sent; its bytes are zeroed when the screen goes, on
 * Choose another, and by the send itself.
 */
export function AddVideo({
  code,
  prepare = prepareVideo,
  deps = tradeVideoDeps(),
  onSent,
}: {
  code: string;
  prepare?: (file: File) => Promise<PickedVideo>;
  deps?: VideoSendDeps;
  onSent?: () => void;
}) {
  const inputId = useId();
  const warnId = useId();
  const input = useRef<HTMLInputElement>(null);
  const [step, setStep] = useState<Step>({ s: 'pick', error: null });
  const held = useRef<PickedVideo | null>(null);
  const sending = useRef(false);
  const alive = useRef(true);
  const release = () => {
    held.current?.bytes.fill(0);
    held.current = null;
  };
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      if (!sending.current) release();
    };
  }, []);

  const pick = async (file: File | undefined) => {
    if (input.current) input.current.value = '';
    if (!file) return;
    release();
    setStep({ s: 'preparing' });
    let v: PickedVideo;
    try {
      v = await prepare(file);
    } catch (e) {
      if (alive.current) setStep({ s: 'pick', error: pickError(e) });
      return;
    }
    if (!alive.current) {
      v.bytes.fill(0);
      return;
    }
    held.current = v;
    setStep({ s: 'ready', busy: false });
  };

  const send = () => {
    const v = held.current;
    if (v === null) return;
    setStep({ s: 'ready', busy: true });
    sending.current = true;
    sendVideoEvidence({ code, video: v }, deps).then(
      () => {
        sending.current = false;
        held.current = null;
        onSent?.();
        if (alive.current) setStep({ s: 'sent' });
      },
      (e: unknown) => {
        sending.current = false;
        // The send zeroed the bytes once it encrypted them: a retry picks the file again.
        held.current = null;
        if (alive.current) setStep({ s: 'pick', error: e instanceof ChatFailed && e.code === 'uncertain' ? VIDEO_SEND_UNCERTAIN : VIDEO_SEND_FAILED });
      },
    );
  };

  // Part of the page (not an alert): read with the file input and Send, which it describes.
  const warning = (
    <div id={warnId}>
      <Notice tone="caution" live="off" title={VIDEO_PRIVACY_TITLE} data-part="video-privacy">
        {VIDEO_PRIVACY_BODY}
      </Notice>
    </div>
  );

  if (step.s === 'sent') {
    return (
      <div className="x2f-stack" data-part="add-video">
        <Notice tone="plain" live="status" data-part="video-sent">
          {VIDEO_SENT}
        </Notice>
        <Button variant="quiet" onClick={() => setStep({ s: 'pick', error: null })}>
          {VIDEO_ADD_TITLE}
        </Button>
      </div>
    );
  }

  if (step.s === 'ready') {
    const size = held.current === null ? '' : ` ${(held.current.bytes.length / MB).toFixed(1)} MB.`;
    return (
      <div className="x2f-stack" data-part="add-video">
        {warning}
        <p className="x2f-note" data-part="video-ready">
          {VIDEO_READY}
          {size}
        </p>
        <div className="dispute-video-actions">
          <Button variant="primary" disabled={step.busy} aria-describedby={warnId} onClick={send} data-part="video-send">
            Send video
          </Button>
          <Button
            variant="quiet"
            disabled={step.busy}
            onClick={() => {
              release();
              setStep({ s: 'pick', error: null });
            }}
          >
            Choose another
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="x2f-stack" data-part="add-video">
      {warning}
      {step.s === 'pick' && step.error ? (
        <Notice tone="caution" live="alert" data-part="video-cant-use">
          {step.error}
        </Notice>
      ) : null}
      {step.s === 'preparing' ? (
        <p className="x2f-note" role="status">
          {VIDEO_PREPARING}
        </p>
      ) : null}
      <label htmlFor={inputId} className="dispute-add-evidence dispute-add-video">
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true" focusable="false">
          <rect x="3" y="6" width="13" height="12" rx="2" />
          <path d="M16 10l5-3v10l-5-3" />
        </svg>
        <span className="dispute-stack">
          <span className="dispute-strong">{VIDEO_ADD_TITLE}</span>
          <span className="dispute-muted-sm">{VIDEO_ADD_HINT}</span>
        </span>
        <input
          ref={input}
          id={inputId}
          type="file"
          accept="video/mp4,video/quicktime,video/webm,.mp4,.mov,.webm"
          aria-describedby={warnId}
          disabled={step.s === 'preparing'}
          className="x2f-visually-hidden"
          onChange={(e) => void pick(e.currentTarget.files?.[0])}
        />
      </label>
    </div>
  );
}
