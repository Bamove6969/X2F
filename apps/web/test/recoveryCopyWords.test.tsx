// @vitest-environment happy-dom
// Owner, 2 Dec 2026: "Copy words" under the recovery words; the clipboard is cleared after a minute.
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CLIPBOARD_CLEAR_MS, CopyWords } from '../src/screens/settings/RecoveryWords.js';
import { WORDS_COPY } from '../src/screens/settings/recoveryCopy.js';
import { render } from './render.js';
import { PHRASE } from './recoveryWordsHelper.js';

const part = (host: ParentNode, p: string) => host.querySelector<HTMLElement>(`[data-part="${p}"]`);
const tap = async (el: HTMLElement | null) => {
  await act(async () => {
    el!.click();
  });
};

afterEach(() => vi.useRealTimers());

describe('CopyWords', () => {
  it('copies the 16 words, says so, and clears the clipboard after a minute', async () => {
    vi.useFakeTimers();
    const write = vi.fn((_: string) => Promise.resolve());
    const { host } = render(<CopyWords phrase={PHRASE} write={write} />);
    expect(part(host, 'recovery-copy')!.textContent).toBe(WORDS_COPY.copy);
    await tap(part(host, 'recovery-copy'));
    expect(write).toHaveBeenCalledWith(PHRASE);
    expect(part(host, 'recovery-copied')!.textContent).toBe(WORDS_COPY.copied);
    await act(async () => {
      vi.advanceTimersByTime(CLIPBOARD_CLEAR_MS - 1);
    });
    expect(write).toHaveBeenCalledTimes(1);
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(write).toHaveBeenLastCalledWith('');
    expect(part(host, 'recovery-copied')).toBeNull();
  });

  it('says to write them by hand when copying fails', async () => {
    const write = vi.fn(() => Promise.reject(new Error('denied')));
    const { host } = render(<CopyWords phrase={PHRASE} write={write} />);
    await tap(part(host, 'recovery-copy'));
    expect(part(host, 'recovery-copy-failed')!.textContent).toBe(WORDS_COPY.copyFailed);
  });
});
