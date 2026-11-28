// @vitest-environment happy-dom
// Owner note at /setup/pgp-key (28 Nov 2026), carried to the staff app's PGP key box (PgpProof:
// owner setup, where the PGP key is required, invite and login): "Paste from clipboard" above the
// box reads navigator.clipboard.readText() into it; Send message then checks it as typed text.
// No clipboard API, or a refused read, gives a short line and no crash.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PRIVATE_KEY_REFUSED, PgpProof } from '../src/ui/PgpProof.js';
import { PASTE_DENIED, PASTE_LABEL, PASTE_UNAVAILABLE } from '../../web/src/ui/PasteButton.js';
import { button, click, render, typeInto } from './helpers.js';

const KEY = '-----BEGIN PGP PUBLIC KEY BLOCK-----\nmDMEZx3kQhYJKwYBBAHaRw8BAQdA0r9p\n-----END PGP PUBLIC KEY BLOCK-----\n';

function clipboardIs(clipboard: Partial<Clipboard> | undefined) {
  Object.defineProperty(navigator, 'clipboard', { configurable: true, get: () => clipboard });
}

const PRIVATE = '-----BEGIN PGP PRIVATE KEY BLOCK-----\nxVgEZx3kQhYJKwYBBAHaRw8BAQdA0r9p\n-----END PGP PRIVATE KEY BLOCK-----\n';

function mount(start = vi.fn().mockResolvedValue({ challengeId: 'g', encryptedMessage: 'msg', expiresAt: new Date().toISOString() })) {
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
    expect(note(host)?.getAttribute('role')).toBe('alert');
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

  it('typing a key by hand clears the line', async () => {
    clipboardIs(undefined);
    const { host } = mount();
    await click(button(PASTE_LABEL, host));
    expect(note(host)).not.toBeNull();
    typeInto(host.querySelector('textarea'), KEY);
    expect(note(host)).toBeNull();
  });

  it('the paste button is off while Send message is in flight', async () => {
    clipboardIs({ readText: vi.fn().mockResolvedValue(KEY) });
    const { host, start } = mount(vi.fn(() => new Promise<never>(() => undefined)));
    await click(button(PASTE_LABEL, host));
    expect(button(PASTE_LABEL, host)!.disabled).toBe(false);
    await click(button('Send message', host));
    expect(start).toHaveBeenCalledTimes(1);
    expect(button(PASTE_LABEL, host)!.disabled).toBe(true);
  });

  it('a private key block is refused on the device: start is never called', async () => {
    clipboardIs({ readText: vi.fn().mockResolvedValue(PRIVATE) });
    const { host, start } = mount();
    await click(button(PASTE_LABEL, host));
    await click(button('Send message', host));
    expect(start).not.toHaveBeenCalled();
    expect(host.querySelector('[data-part="pgp-fault"]')?.textContent).toBe(PRIVATE_KEY_REFUSED);
    // Typed by hand, a public block pasted after a private one, or lower case: still refused.
    typeInto(host.querySelector('textarea'), KEY + PRIVATE.toLowerCase());
    await click(button('Send message', host));
    expect(start).not.toHaveBeenCalled();
    // The legacy PGP 2.x secret-key header is refused too.
    typeInto(host.querySelector('textarea'), PRIVATE.replace('PRIVATE KEY BLOCK', 'SECRET KEY BLOCK'));
    await click(button('Send message', host));
    expect(start).not.toHaveBeenCalled();
    expect(host.querySelector('[data-part="pgp-fault"]')?.textContent).toBe(PRIVATE_KEY_REFUSED);
  });
});
