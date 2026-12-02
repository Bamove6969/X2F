// @vitest-environment happy-dom
// D-032's reset page (board StaffInvite, link = reset; docs/design-12nov/backlog.md section 3): the
// API's `GET /staff/v1/invites/accept/:token` sends `reset: true` for a security-reset link
// (apps/api/src/staff/invites.ts). The page then reads "Set up your login again" with the caution
// box, has no Terms or names steps, ends on "Your login is set up again", and never says
// "You're invited as ...".
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App.js';
import { RESET_COPY } from '../src/screens/Invite.js';
import { button, click, fakeApi, render, settle, type Call } from './helpers.js';

const webauthn = vi.hoisted(() => ({ startAuthentication: vi.fn(), startRegistration: vi.fn() }));
vi.mock('@simplewebauthn/browser', () => webauthn);

const CODE = 'AB12-CD34-EF56-GH78';
const empty = { keys: 0, passkeys: 0, pgp: 0, keyCheckCode: null };
const resetView = (resume: typeof empty | { keys: number; passkeys: number; pgp: number; keyCheckCode: string | null } | null = empty) => ({
  role: 'mod',
  hours: 'any',
  expiresAt: '2026-11-13T14:05:00.000Z',
  resume,
  reset: true,
});

async function open(path = '/invite/tok_reset') {
  render(
    <MemoryRouter initialEntries={[path]}>
      <App />
    </MemoryRouter>,
  );
  await settle();
}

const part = (name: string) => document.querySelector(`[data-part="${name}"]`);
const h1 = () => document.querySelector('h1')?.textContent;
const h2 = () => document.querySelector('h2')?.textContent;
/** The invite's own wording, which a reset page must never show. */
const saysInvite = () => /invited|Join the X2F staff|You're on the staff/i.test(document.body.textContent ?? '');
const termsOrNames = (calls: Call[]) => calls.filter((c) => c.path === '/staff/v1/terms' || c.path.endsWith('/account'));

beforeEach(() => {
  webauthn.startRegistration.mockReset().mockResolvedValue({ id: 'new', response: {} });
});

describe('Invite page for a security-reset link (D-032)', () => {
  it('reads "Set up your login again" with the sub and the caution box, straight at the keys', async () => {
    const api = fakeApi({ 'GET /staff/v1/invites/accept/:token': { body: resetView() } });
    await open();
    expect(document.querySelector('[data-screen]')?.getAttribute('data-screen')).toBe('invite-reset');
    // The screen name beside the logo, and the link's end from the API's expiresAt (mono, UTC).
    expect(part('screen-name')?.textContent).toBe('Reset your login');
    expect(part('reset-link-line')?.textContent).toBe('This reset link works once. It ends on 13 Nov 2026, 14:05 UTC.');
    expect(part('reset-link-line')?.querySelector('.x2f-staff-mono')?.textContent).toBe('13 Nov 2026, 14:05 UTC');
    expect(h1()).toBe('Set up your login again');
    expect(part('reset-sub')?.textContent).toBe(
      'The owner reset your login. Add new keys to get back in. Your names, role, login hours and signed Terms stay as they were.',
    );
    const caution = part('reset-caution')!;
    expect(caution.getAttribute('data-tone')).toBe('caution');
    expect(caution.querySelector('.x2f-outcome__title')?.textContent).toBe('Your old keys no longer work');
    expect(caution.querySelector('.x2f-outcome__body')?.textContent).toBe(
      'Your passkeys, security keys and PGP keys were removed and you were logged out everywhere. Your open cases went back to the queue.',
    );
    // No Terms or names steps; the keys card has no step number.
    expect(part('invite-terms')).toBeNull();
    expect(document.querySelector('label')?.textContent ?? '').not.toMatch(/Username|Login name/);
    expect(h2()).toBe('Your login keys');
    expect(button('Finish')!.disabled).toBe(true);
    expect(termsOrNames(api.calls)).toEqual([]);
  });

  it('never says "You\'re invited as ..." from opening to done', async () => {
    const api = fakeApi({
      'GET /staff/v1/invites/accept/:token': { body: resetView({ keys: 0, passkeys: 1, pgp: 1, keyCheckCode: null }) },
      'POST /staff/v1/invites/accept/:token/key/start': { body: { options: { challenge: 'r' } } },
      'POST /staff/v1/invites/accept/:token/key/finish': { status: 201, body: { kind: 'security-key', keyCheckCode: CODE } },
      'POST /staff/v1/invites/accept/:token/finish': { status: 201, body: { keyCheckCode: CODE } },
    });
    await open();
    expect(part('invite-role')).toBeNull();
    expect(saysInvite()).toBe(false);
    const keyRow = [...document.querySelectorAll('.x2f-staff-key-row')].find((r) => r.querySelector('.x2f-staff-key-row__name')?.textContent === 'Security key')!;
    await click(button('Tap key to register', keyRow));
    expect(saysInvite()).toBe(false);
    expect(button('Finish')!.disabled).toBe(false);
    await click(button('Finish'));
    expect(saysInvite()).toBe(false);
    expect(termsOrNames(api.calls)).toEqual([]);
  });

  it('done: "Your login is set up again", the key check code and Log in', async () => {
    fakeApi({
      'GET /staff/v1/invites/accept/:token': { body: resetView({ keys: 1, passkeys: 1, pgp: 1, keyCheckCode: CODE }) },
      'POST /staff/v1/invites/accept/:token/finish': { status: 201, body: { keyCheckCode: CODE } },
    });
    await open();
    await click(button('Finish'));
    expect(h1()).toBe('Your login is set up again');
    expect(part('key-check')?.textContent).toBe(`Your key check code: ${CODE}. Read it to the owner.`);
    const login = [...document.querySelectorAll('a')].find((a) => a.textContent === 'Log in');
    expect(login?.getAttribute('href')).toBe('/login');
    expect(part('reset-caution')).toBeNull();
  });

  it('leaves the link line out when the API sends no usable expiry', async () => {
    fakeApi({ 'GET /staff/v1/invites/accept/:token': { body: { ...resetView(), expiresAt: undefined } } });
    await open();
    expect(h1()).toBe(RESET_COPY.title);
    expect(part('reset-link-line')).toBeNull();
  });

  it('goes to the keys even without a resume (the reset link always has the account)', async () => {
    fakeApi({ 'GET /staff/v1/invites/accept/:token': { body: resetView(null) } });
    await open();
    expect(h1()).toBe(RESET_COPY.title);
    expect(h2()).toBe(RESET_COPY.keysTitle);
    expect(part('invite-terms')).toBeNull();
  });

  it('an ordinary invite keeps its own page (w11-19): the role line, the Terms first, no reset wording', async () => {
    fakeApi({
      'GET /staff/v1/invites/accept/:token': { body: { role: 'mod', hours: 'any', expiresAt: new Date().toISOString(), resume: null } },
      'GET /staff/v1/terms': { body: { version: 'x' } },
    });
    await open('/invite/tok_invite');
    expect(h1()).toBe('Join the X2F staff');
    expect(part('invite-role')?.textContent).toBe("You're invited as Moderator. You can log in at any time.");
    expect(part('reset-caution')).toBeNull();
    expect(part('screen-name')).toBeNull();
    expect(part('reset-link-line')).toBeNull();
    expect(document.body.textContent).not.toContain(RESET_COPY.title);
  });
});
