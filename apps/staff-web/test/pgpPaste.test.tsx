// @vitest-environment happy-dom
// Owner note at /setup/pgp-key (28 Nov 2026), carried to the staff app's PGP key box (PgpProof:
// owner setup, where the PGP key is required, invite and login): "Paste from clipboard" above the
// box reads navigator.clipboard.readText() into it; Send message then checks it as typed text.
// No clipboard API, or a refused read, gives a short line and no crash.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PgpProof } from '../src/ui/PgpProof.js';
import { PASTE_DENIED, PASTE_LABEL, PASTE_UNAVAILABLE } from '../../web/src/ui/PasteButton.js';
import { button, click, render } from './helpers.js';

const KEY = '-----BEGIN PGP PUBLIC KEY BLOCK-----\nmDMEZx3kQhYJKwYBBAHaRw8BAQdA0r9p\n-----END PGP PUBLIC KEY BLOCK-----\n';

function clipboardIs(clipboard: Partial<Clipboard> | undefined) {
  Object.defineProperty(navigator, 'clipboard', { configurable: true, get: () => clipboard });
}

function mount() {
  const start = vi.fn().mockResolvedValue({ challengeId: 'g', encryptedMessage: 'msg', expiresAt: new Date().toISOString() });
  const host = render(<PgpProof start={start} finish={async () => undefined} onProved={() => undefined} />);
  return { host, start };
}

const note = (host: ParentNode) => host.querySelector('[data-part="paste-note"]');

describe('staff PgpProof: Paste from clipboard', () => {
  afterEach(() => {
    delete (navigator as { clipboard?: unknown }).clipboard;
  });

  it('success: the clipboard text fills the key box, above which the kit button sits, and Send message uses it', async () => {
    clipboardIs({ readText: vi.fn().mockResolvedValue(KEY) });
    const { host, start } = mount();
    const paste = button(PASTE_LABEL, host)!;
    expect(paste.className).toContain('x2f-button--secondary');
    const box = host.querySelector('textarea')!;
    expect(paste.compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await click(paste);
    expect(host.querySelector('textarea')!.value).toBe(KEY);
    expect(note(host)).toBeNull();
    await click(button('Send message', host));
    expect(start).toHaveBeenCalledWith(KEY);
  });

  it('denied: a refused read shows the short line and leaves the box empty', async () => {
    clipboardIs({ readText: vi.fn().mockRejectedValue(new DOMException('denied', 'NotAllowedError')) });
    const { host, start } = mount();
    await click(button(PASTE_LABEL, host));
    expect(note(host)?.textContent).toBe(PASTE_DENIED);
    expect(host.querySelector('textarea')!.value).toBe('');
    expect(start).not.toHaveBeenCalled();
  });

  it('unavailable: no clipboard API shows the short line', async () => {
    clipboardIs(undefined);
    const { host } = mount();
    await click(button(PASTE_LABEL, host));
    expect(note(host)?.textContent).toBe(PASTE_UNAVAILABLE);
    expect(host.querySelector('textarea')!.value).toBe('');
  });
});
