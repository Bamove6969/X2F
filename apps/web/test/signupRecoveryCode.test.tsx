// @vitest-environment happy-dom
// Owner 1 Nov 2026 (register S-017; lead job J-09): the recovery code is required at sign-up:
// shown, ticked "I've written it down" and checked before going on. Owner proposal, 2 Dec 2026: 16
// words and a two-question word check in place of the type-back. Against a stubbed API.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Backup } from '../src/screens/setup/Backup.js';
import { INITIAL, SetupContext, type SetupApi, type SetupState } from '../src/screens/setup/kit.js';
import { needsBackup } from '../src/screens/setup/SetupFlow.js';
import { fire, render } from './render.js';
import { PHRASE, answer, listedWords, passQuiz } from './recoveryWordsHelper.js';

/** The server's one code (16 words, owner proposal of 2 Dec 2026). */
const CODES = [PHRASE];

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

let route: (url: string, init: RequestInit) => Promise<Response>;

beforeEach(() => {
  route = async (url) => {
    if (url === '/v1/account/recovery-codes') return json(200, { codes: [CODES[0]] });
    return json(500, { error: 'internal' });
  };
  vi.stubGlobal('fetch', async (input: string, init: RequestInit = {}) => {
    return route(input, init);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const flush = () =>
  act(async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  });

const byPart = (host: ParentNode, part: string) => host.querySelector<HTMLElement>(`[data-part="${part}"]`);
const click = (el: Element | null) => fire(el!, new MouseEvent('click', { bubbles: true }));

function setup(state: Partial<SetupState> = {}): SetupApi {
  return {
    state: { ...INITIAL, terms: { version: 'v1' }, tradeTag: 'Lumen.K', loginName: 'juniper.oak', ...state },
    update: vi.fn(),
    returnTo: '/sell',
    go: vi.fn(),
    path: (s) => `/setup/${s}`,
  };
}

function show(el: React.ReactNode, api: SetupApi) {
  return render(
    <MemoryRouter>
      <SetupContext.Provider value={api}>{el}</SetupContext.Provider>
    </MemoryRouter>,
  ).host;
}

describe('S-017: the recovery code is required at sign-up', () => {
  async function shown(api = setup({ registered: true })) {
    const host = show(<Backup />, api);
    expect(byPart(host, 'backup-skip')).toBeNull();
    click(byPart(host, 'recovery-understood'));
    click(byPart(host, 'recovery-make'));
    await flush();
    return { host, api };
  }

  it('offers no way past the step before the code is made: no Skip, no other method', () => {
    const host = show(<Backup />, setup({ registered: true }));
    expect(byPart(host, 'backup-skip')).toBeNull();
    expect(host.querySelector('[data-backup="security-key"]')).toBeNull();
    expect(byPart(host, 'recovery-make')).not.toBeNull();
  });

  it('owner, 26 Nov 2026: the warning is shown, and the code is made only once it is ticked as understood', async () => {
    const host = show(<Backup />, setup({ registered: true }));
    expect(byPart(host, 'backup-warning')).not.toBeNull();
    expect(byPart(host, 'recovery-make')!.hasAttribute('disabled')).toBe(true);
    click(byPart(host, 'recovery-make'));
    await flush();
    expect(byPart(host, 'recovery-code')).toBeNull();
    click(byPart(host, 'recovery-understood'));
    expect(byPart(host, 'recovery-make')!.hasAttribute('disabled')).toBe(false);
    click(byPart(host, 'recovery-make'));
    await flush();
    expect(byPart(host, 'recovery-code')).not.toBeNull();
  });

  it('shows the one code, and going on waits for the tick and two right words', async () => {
    const { host, api } = await shown();
    expect(listedWords(host)).toEqual(CODES[0]!.split(' '));
    expect(host.querySelector('[data-part="recovery-code"]')!.tagName).toBe('OL');
    // Without the tick there is no way to the questions.
    expect(byPart(host, 'recovery-next')!.hasAttribute('disabled')).toBe(true);
    click(byPart(host, 'recovery-written'));
    click(byPart(host, 'recovery-next'));
    // One right answer is not enough.
    answer(host, CODES[0]!);
    expect(byPart(host, 'recovery-continue')).toBeNull();
    answer(host, CODES[0]!);
    click(byPart(host, 'recovery-continue'));
    expect(api.update).toHaveBeenCalledWith({ backup: 'recovery-codes' });
  });

  it('after the code, it goes straight on to the wallet: no other backup is offered (lead call, 12 Nov 2026)', async () => {
    const { host, api } = await shown();
    passQuiz(host, CODES[0]!);
    click(byPart(host, 'recovery-continue'));
    expect(host.querySelector('[data-backup]')).toBeNull();
    expect(byPart(host, 'backup-skip')).toBeNull();
    expect(api.go).toHaveBeenCalledWith('wallet');
  });

  // Owner, 2 Dec 2026 (approved this screen as it is; supersedes the 28 Nov "get rid of the
  // triangle" note): the caution sign stands above EXTREMELY IMPORTANT, both centred.
  it('says EXTREMELY IMPORTANT under a caution sign, centred', () => {
    const host = show(<Backup />, setup({ registered: true }));
    const shout = byPart(host, 'backup-important')!;
    expect(shout.textContent).toBe('EXTREMELY IMPORTANT');
    expect(shout.querySelector('svg')).not.toBeNull();
    const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../src/screens/setup/setup.css'), 'utf8');
    const rule = /\[data-screen='setup-backup'\] \.x2f-start__shout\s*\{([^}]*)\}/.exec(css)![1]!;
    expect(rule).toMatch(/flex-direction:\s*column/);
    expect(rule).toMatch(/text-align:\s*center/);
  });

  it('the wallet and welcome steps wait for the code once the account exists', () => {
    expect(needsBackup({ ...INITIAL, registered: true, backup: null })).toBe(true);
    expect(needsBackup({ ...INITIAL, registered: true, backup: 'recovery-codes' })).toBe(false);
    // Someone already signed in who comes to link a wallet did not sign up in this flow.
    expect(needsBackup({ ...INITIAL, registered: false, backup: null })).toBe(false);
  });
});
