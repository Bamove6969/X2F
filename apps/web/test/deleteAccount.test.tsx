// @vitest-environment happy-dom
// Plan 7 Task 18 (owner Q7; board DeleteAccount): Settings > Account > Delete my account, against a
// stubbed API: the blocked state from the API's check, the danger confirm that stays off until the
// username is typed, confirm-it's-you for `delete-account`, a refusal at the delete through
// CantDoThat, and the done state.
import { act } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeleteAccount } from '../src/screens/settings/DeleteAccount.js';
import { DELETE_ACCOUNT_COPY as C } from '../src/screens/settings/deleteAccountCopy.js';
import { settingsTabOf } from '../src/screens/settings/settingsCopy.js';
import { TEAM_PATH } from '../src/screens/settings/teamCopy.js';
import { LIENS_PATH } from '../src/screens/liens/Liens.js';
import { CANT_DO_CODES, deleteAccountCantDoText } from '../src/ui/cantDoCodes.js';
import { refreshSession } from '../src/session/useSession.js';
import { fire, render } from './render.js';

interface Call {
  url: string;
  method: string;
  body: unknown;
}

let calls: Call[];
let check: { refusal: string | null };
let deleteReply: { status: number; body: unknown };

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

beforeEach(() => {
  calls = [];
  check = { refusal: null };
  deleteReply = { status: 403, body: { error: 'confirm-required', action: 'delete-account' } };
  refreshSession();
  vi.stubGlobal('fetch', async (input: string, init: RequestInit = {}) => {
    const method = init.method ?? 'GET';
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ url: input, method, body });
    if (input === '/v1/account/me') {
      return json(200, { kind: 'trader', level: 'full', displayName: 'nightowl_44', methods: ['pgp', 'passkey'], accountType: 'trader', member: null, termsCurrent: true });
    }
    if (input === '/v1/account/delete' && method === 'GET') return json(200, check);
    if (input === '/v1/account/delete' && method === 'POST') return json(deleteReply.status, deleteReply.body);
    return json(500, { error: 'internal' });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const settle = () =>
  act(async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  });

const byPart = (host: ParentNode, part: string) => host.querySelector(`[data-part="${part}"]`);
const click = (el: Element | null) => fire(el!, new MouseEvent('click', { bubbles: true }));

function type(el: Element | null, value: string): void {
  const input = el as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

const deletes = () => calls.filter((c) => c.url === '/v1/account/delete' && c.method === 'POST');

describe('Delete my account', () => {
  it('blocked: the open trade refusal, the way to the trades, and nothing to type or press', async () => {
    check = { refusal: 'trade-open' };
    const { host } = render(<MemoryRouter><DeleteAccount /></MemoryRouter>);
    await settle();
    const blocked = byPart(host, 'blocked');
    expect(blocked?.getAttribute('data-refusal')).toBe('trade-open');
    expect(blocked?.textContent).toContain("You can't delete your account while a trade or dispute is open");
    expect(byPart(host, 'see-trades')?.getAttribute('href')).toBe('/trades');
    expect(byPart(host, 'typed')).toBeNull();
    expect(byPart(host, 'delete')).toBeNull();
    expect(host.querySelectorAll('[data-primary]').length).toBe(1);
  });

  it('each refusal points to where it is settled', async () => {
    const want: Record<string, [string, string, string]> = {
      'trade-open': ['see-trades', '/trades', 'See my open trades'],
      'dispute-open': ['see-trades', '/trades', 'See my open trades'],
      'appeal-window': ['see-trades', '/trades', 'See my trades'],
      'refund-dispute-window': ['see-trades', '/trades', 'See my trades'],
      lien: ['see-liens', LIENS_PATH, 'See what you owe'],
      'team-not-empty': ['see-team', TEAM_PATH, 'Go to Team'],
      // A refusal the web does not know takes the open trade's way.
      'something-new': ['see-trades', '/trades', 'See my open trades'],
    };
    for (const [code, [part, href, label]] of Object.entries(want)) {
      check = { refusal: code };
      const { host } = render(<MemoryRouter><DeleteAccount /></MemoryRouter>);
      await settle();
      const way = host.querySelector('[data-primary]');
      expect(way?.getAttribute('data-part'), code).toBe(part);
      expect(way?.getAttribute('href'), code).toBe(href);
      expect(way?.textContent, code).toBe(label);
    }
  });

  it('a refusal the web does not know still blocks', async () => {
    check = { refusal: 'something-new' };
    const { host } = render(<MemoryRouter><DeleteAccount /></MemoryRouter>);
    await settle();
    expect(byPart(host, 'blocked')).not.toBeNull();
    expect(byPart(host, 'delete')).toBeNull();
  });

  it('ready: what happens, the danger confirm off until the username is typed exactly, then confirm-it\'s-you, then done', async () => {
    const { host } = render(<MemoryRouter><DeleteAccount /></MemoryRouter>);
    await settle();
    expect(byPart(host, 'permanent')?.textContent).toBe(C.permanent);
    expect(byPart(host, 'what')?.textContent).toContain('Deleted user');
    expect(byPart(host, 'name')?.textContent).toBe('nightowl_44');
    const button = byPart(host, 'delete') as HTMLButtonElement;
    expect(button.className).toContain('danger-outline');
    expect(button.disabled).toBe(true);
    // A near miss (case) keeps it off.
    type(byPart(host, 'typed'), 'NightOwl_44');
    await settle();
    expect((byPart(host, 'delete') as HTMLButtonElement).disabled).toBe(true);
    click(byPart(host, 'delete'));
    await settle();
    expect(deletes()).toHaveLength(0);
    // So does a stray space: the name must be typed exactly.
    type(byPart(host, 'typed'), 'nightowl_44 ');
    await settle();
    expect((byPart(host, 'delete') as HTMLButtonElement).disabled).toBe(true);
    type(byPart(host, 'typed'), 'nightowl_44');
    await settle();
    expect((byPart(host, 'delete') as HTMLButtonElement).disabled).toBe(false);
    click(byPart(host, 'delete'));
    await settle();
    // First try has no token; the API asks for confirm-it's-you on delete-account.
    expect(deletes()[0]?.body).toEqual({});
    expect(byPart(document, 'action')?.textContent).toContain('delete your account for good');
  });

  it('the delete succeeding shows the done state', async () => {
    deleteReply = { status: 200, body: { deleted: true } };
    const { host } = render(<MemoryRouter><DeleteAccount /></MemoryRouter>);
    await settle();
    type(byPart(host, 'typed'), 'nightowl_44');
    await settle();
    click(byPart(host, 'delete'));
    await settle();
    expect(deletes()).toHaveLength(1);
    expect(byPart(host, 'deleted')?.textContent).toContain(C.doneTitle);
    expect(byPart(host, 'home')?.getAttribute('href')).toBe('/');
  });

  it('a refusal at the delete itself goes through CantDoThat and blocks the screen', async () => {
    deleteReply = { status: 409, body: { error: 'appeal-window' } };
    const { host } = render(<MemoryRouter><DeleteAccount /></MemoryRouter>);
    await settle();
    type(byPart(host, 'typed'), 'nightowl_44');
    await settle();
    click(byPart(host, 'delete'));
    await settle();
    expect(byPart(document, 'cant-do-that')?.getAttribute('data-from')).toBe('appeal-window');
    expect(byPart(host, 'blocked')?.getAttribute('data-refusal')).toBe('appeal-window');
  });

  it('every delete refusal is a known refusal with its own words, and the screen sits under Settings > Account', () => {
    for (const code of ['trade-open', 'dispute-open', 'appeal-window', 'lien', 'refund-dispute-window', 'team-not-empty'] as const) {
      expect(CANT_DO_CODES).toContain(code);
      expect(deleteAccountCantDoText(code)).not.toBe("Your account can't be deleted right now.");
    }
    expect(settingsTabOf('/settings/delete-account')).toBe('account');
  });
});
