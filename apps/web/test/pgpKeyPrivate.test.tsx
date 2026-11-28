// @vitest-environment happy-dom
// Review of the paste button (28 Nov 2026): /setup/pgp-key already refuses a private key on the
// device (@x2f/accounts inspectPublicKey, key-private) and never sends it: Continue stays off.
// A real generated private key, pasted from the clipboard.
import * as openpgp from 'openpgp';
import { act } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { INITIAL, SetupContext, type SetupApi } from '../src/screens/setup/kit.js';
import { PgpKey } from '../src/screens/setup/PgpKey.js';
import { fire, render } from './render.js';

const PRIVATE = 'This is a private key. Paste your public key; never share the private one.';

describe('/setup/pgp-key: a private key', () => {
  afterEach(() => {
    delete (navigator as { clipboard?: unknown }).clipboard;
    vi.unstubAllGlobals();
  });

  it('is refused on the device, and Continue stays off', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const { privateKey } = await openpgp.generateKey({ type: 'ecc', curve: 'ed25519Legacy', userIDs: [{ name: 'T' }], format: 'armored' });
    Object.defineProperty(navigator, 'clipboard', { configurable: true, get: () => ({ readText: async () => privateKey }) });
    const api: SetupApi = {
      state: { ...INITIAL, terms: { version: 'v1' }, displayName: 'Lumen.K', loginName: 'juniper.oak' },
      update: vi.fn(),
      returnTo: '/sell',
      go: vi.fn(),
      path: (s) => `/setup/${s}`,
    };
    const { host } = render(
      <MemoryRouter>
        <SetupContext.Provider value={api}>
          <PgpKey />
        </SetupContext.Provider>
      </MemoryRouter>,
    );
    fire(host.querySelector('[data-part="paste-key"]')!, new MouseEvent('click', { bubbles: true }));
    for (let i = 0; i < 300 && host.querySelector('[data-part="key-refused"]') === null; i++) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 10));
      });
    }
    expect(host.querySelector('textarea')!.value).toBe(privateKey);
    expect(host.querySelector('[data-part="key-refused"]')!.textContent).toBe(PRIVATE);
    expect(host.querySelector('[data-part="key-check"]')).toBeNull();
    const cont = host.querySelector<HTMLButtonElement>('[data-part="key-continue"]')!;
    expect(cont.disabled).toBe(true);
    fire(cont, new MouseEvent('click', { bubbles: true }));
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
