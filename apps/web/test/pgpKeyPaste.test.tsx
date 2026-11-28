// @vitest-environment happy-dom
// Owner note at /setup/pgp-key (28 Nov 2026): "Can we add a 'Paste from clipboard' button at the
// top of the square". The button reads navigator.clipboard.readText() into the key box, and the
// box's own check runs on it; no clipboard API, or a refused read, gives a short line, never a crash.
import { MemoryRouter } from 'react-router';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { INITIAL, SetupContext, type SetupApi } from '../src/screens/setup/kit.js';
import { KEY_CHECK_DEBOUNCE_MS, PgpKey } from '../src/screens/setup/PgpKey.js';
import { PASTE_DENIED, PASTE_EMPTY, PASTE_LABEL, PASTE_UNAVAILABLE, readClipboard } from '../src/ui/PasteButton.js';
import { fire, render } from './render.js';

const inspect = vi.hoisted(() => vi.fn());
vi.mock('@x2f/auth-client', async (orig) => ({ ...(await orig<typeof import('@x2f/auth-client')>()), inspectPublicKey: inspect }));

const KEY = '-----BEGIN PGP PUBLIC KEY BLOCK-----\nmDMEZx3kQhYJKwYBBAHaRw8BAQdA0r9p\n-----END PGP PUBLIC KEY BLOCK-----\n';

/** Puts `clipboard` on navigator (undefined: the browser has none), as a page sees it. */
function clipboardIs(clipboard: Partial<Clipboard> | undefined) {
  Object.defineProperty(navigator, 'clipboard', { configurable: true, get: () => clipboard });
}

const api = (): SetupApi => ({
  state: { ...INITIAL, terms: { version: 'v1' }, displayName: 'Lumen.K', loginName: 'juniper.oak' },
  update: vi.fn(),
  returnTo: '/sell',
  go: vi.fn(),
  path: (s) => `/setup/${s}`,
});

function mount() {
  return render(
    <MemoryRouter>
      <SetupContext.Provider value={api()}>
        <PgpKey />
      </SetupContext.Provider>
    </MemoryRouter>,
  ).host;
}

const byPart = (host: ParentNode, part: string) => host.querySelector<HTMLElement>(`[data-part="${part}"]`);
const tick = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
async function tapPaste(host: HTMLElement) {
  fire(byPart(host, 'paste-key')!, new MouseEvent('click', { bubbles: true }));
  await tick(0);
}

describe('/setup/pgp-key: Paste from clipboard', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    inspect.mockReset();
    inspect.mockResolvedValue({ ok: false, reason: 'key-unreadable', detail: 'Checked.' });
  });
  afterEach(() => {
    vi.useRealTimers();
    delete (navigator as { clipboard?: unknown }).clipboard;
  });

  it('is the kit secondary button, above the key box', () => {
    clipboardIs({ readText: vi.fn() });
    const host = mount();
    const button = byPart(host, 'paste-key')!;
    expect(button.textContent).toBe(PASTE_LABEL);
    expect(button.className).toContain('x2f-button--secondary');
    expect(button.hasAttribute('data-primary')).toBe(false);
    const box = host.querySelector('textarea')!;
    expect(button.compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('success: the clipboard text goes into the box and the key check runs on it', async () => {
    const readText = vi.fn().mockResolvedValue(KEY);
    clipboardIs({ readText });
    const host = mount();
    await tapPaste(host);
    expect(readText).toHaveBeenCalledTimes(1);
    expect(host.querySelector('textarea')!.value).toBe(KEY);
    expect(byPart(host, 'paste-note')).toBeNull();
    await tick(KEY_CHECK_DEBOUNCE_MS + 10);
    expect(inspect).toHaveBeenCalledTimes(1);
    expect(inspect.mock.calls[0]![0]).toBe(KEY.trim());
    expect(byPart(host, 'key-refused')!.textContent).toBe('Checked.');
  });

  it('denied: a refused read shows the short line, leaves the box as it was, and does not throw', async () => {
    clipboardIs({ readText: vi.fn().mockRejectedValue(new DOMException('Read permission denied.', 'NotAllowedError')) });
    const host = mount();
    await tapPaste(host);
    expect(byPart(host, 'paste-note')!.textContent).toBe(PASTE_DENIED);
    expect(host.querySelector('textarea')!.value).toBe('');
    expect((byPart(host, 'paste-key') as HTMLButtonElement).disabled).toBe(false);
    await tick(KEY_CHECK_DEBOUNCE_MS + 10);
    expect(inspect).not.toHaveBeenCalled();
  });

  it('unavailable: no clipboard API shows the short line and the box still takes typing', async () => {
    clipboardIs(undefined);
    const host = mount();
    await tapPaste(host);
    expect(byPart(host, 'paste-note')!.textContent).toBe(PASTE_UNAVAILABLE);
    expect(host.querySelector('textarea')!.value).toBe('');
  });

  it('unavailable: a clipboard without readText (write-only) reads the same', async () => {
    clipboardIs({ writeText: vi.fn() });
    expect(await readClipboard()).toEqual({ ok: false, reason: 'unavailable' });
  });

  it('an empty clipboard says so and a later good paste clears the line', async () => {
    const readText = vi.fn().mockResolvedValueOnce('  \n').mockResolvedValueOnce(KEY);
    clipboardIs({ readText });
    const host = mount();
    await tapPaste(host);
    expect(byPart(host, 'paste-note')!.textContent).toBe(PASTE_EMPTY);
    await tapPaste(host);
    expect(byPart(host, 'paste-note')).toBeNull();
    expect(host.querySelector('textarea')!.value).toBe(KEY);
  });
});
