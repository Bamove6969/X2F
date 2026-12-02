import { useEffect, useState } from 'react';
import { Button } from './Button.js';

/**
 * "Paste from clipboard" above a key box (owner note at /setup/pgp-key, 28 Nov 2026: "Can we add a
 * 'Paste from clipboard' button at the top of the square"). Also on the staff app's PGP key box
 * (PgpProof: owner setup, invite, login). It reads the clipboard with navigator.clipboard.readText()
 * and hands the text to `onPaste`, which puts it in the box, so the box's own check runs on it as on
 * typed or pasted text. No clipboard API (an older browser, or a page not served over https) or a
 * refused read gives one short line under the button; nothing throws, and the box still takes a
 * normal paste. The line clears when the box's text changes (pass the box's `value`), so it never
 * sits under text the person has typed or pasted since. The button is off while a read is in
 * flight and while `disabled` (the screen's own request). The kit's secondary button: 48 px tall,
 * so a phone tap fits (44 px or more).
 * No board draws it. DESIGNER-REVIEW. Words: COPY-UNSIGNED
 */
export const PASTE_LABEL = 'Paste from clipboard';
// COPY-UNSIGNED
export const PASTE_UNAVAILABLE = 'This browser does not let X2F read the clipboard. Paste the key into the box instead.';
// COPY-UNSIGNED
export const PASTE_DENIED = 'X2F could not read your clipboard. Allow clipboard access, or paste the key into the box.';
// COPY-UNSIGNED
export const PASTE_EMPTY = 'Your clipboard is empty. Copy your public key in your PGP app, then try again.';

export type ClipboardRead = { ok: true; text: string } | { ok: false; reason: 'unavailable' | 'denied' | 'empty' };

/** The clipboard's text, or why there is none. Never throws. */
export async function readClipboard(): Promise<ClipboardRead> {
  const clip = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
  if (clip === undefined || clip === null || typeof clip.readText !== 'function') return { ok: false, reason: 'unavailable' };
  let text: string;
  try {
    text = await clip.readText();
  } catch {
    // NotAllowedError (permission refused or dismissed), or any other read failure.
    return { ok: false, reason: 'denied' };
  }
  if (typeof text !== 'string' || text.trim() === '') return { ok: false, reason: 'empty' };
  return { ok: true, text };
}

const NOTE: Record<'unavailable' | 'denied' | 'empty', string> = {
  unavailable: PASTE_UNAVAILABLE,
  denied: PASTE_DENIED,
  empty: PASTE_EMPTY,
};

export function PasteButton({ onPaste, value, disabled = false }: { onPaste: (text: string) => void; value?: string; disabled?: boolean }) {
  const [note, setNote] = useState<string | null>(null);
  const [reading, setReading] = useState(false);
  // The box changed (typed, a normal paste, or this button): the last line no longer applies.
  useEffect(() => setNote(null), [value]);

  const paste = async () => {
    setReading(true);
    setNote(null);
    const r = await readClipboard();
    setReading(false);
    if (r.ok) onPaste(r.text);
    else setNote(NOTE[r.reason]);
  };

  return (
    <>
      <Button variant="secondary" disabled={disabled || reading} onClick={() => void paste()} data-part="paste-key">
        {PASTE_LABEL}
      </Button>
      {note !== null ? (
        <p className="x2f-error" role="alert" data-part="paste-note">
          {note}
        </p>
      ) : null}
    </>
  );
}
