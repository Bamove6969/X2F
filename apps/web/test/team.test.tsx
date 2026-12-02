// @vitest-environment happy-dom
// Plan 2 Task 18: the Team screen and the join page against a stubbed API.
import { act } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PRESETS, catalogueView } from '../../api/src/team/abilities.js';
import { firstLogins } from '../src/screens/settings/FirstLoginNotice.js';
import { MemberInvite, inviteFromHash } from '../src/screens/auth/MemberInvite.js';
import { Team, inviteLink } from '../src/screens/settings/Team.js';
import { INVITE_INVALID_COPY } from '../src/screens/auth/InviteInvalid.js';
import { refreshSession } from '../src/session/useSession.js';
import { JOIN_COPY, rolesText } from '../src/screens/settings/teamCopy.js';
import { TERMS_TEXT_VERSION } from '../src/screens/setup/termsText.js';
import { fire, render } from './render.js';

interface Call {
  url: string;
  method: string;
  body: unknown;
}

let calls: Call[];
let members: unknown[];
let audit: unknown[];
let teamStatus: number;
let meMember: unknown;
let teamMe: { status: number; body: unknown };
let inviteReply: { status: number; body: unknown };
let signedIn: boolean;
let alerts: unknown[];

const CODE = 'A'.repeat(43);

function json(status: number, body: unknown): Response {
  return new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

beforeEach(() => {
  calls = [];
  signedIn = true;
  alerts = [];
  refreshSession();
  teamStatus = 200;
  meMember = null;
  teamMe = { status: 403, body: { error: 'forbidden' } };
  members = [
    { id: 'm1', displayName: 'Aurora', roles: ['trades'], status: 'active', inviteExpiresAt: null, joinedAt: '2026-10-29T10:00:00.000Z', createdAt: '2026-10-29T09:00:00.000Z' },
    { id: 'm2', displayName: 'Basil', roles: ['offers', 'trades'], status: 'invited', inviteExpiresAt: '2026-10-31T10:00:00.000Z', joinedAt: null, createdAt: '2026-10-30T10:00:00.000Z' },
  ];
  audit = [{ id: '1', at: '2026-10-30T08:00:00.000Z', memberId: 'm1', memberName: 'Aurora', action: 'mark-paid', tradeCode: 'AAAA-BBBB-CCCC-DDDD', detail: {} }];
  inviteReply = { status: 201, body: { id: 'm3', invite: CODE, expiresAt: '2026-10-31T10:00:00.000Z' } };
  vi.stubGlobal('fetch', async (input: string, init: RequestInit = {}) => {
    const method = init.method ?? 'GET';
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ url: input, method, body });
    if (input === '/v1/account/me' && !signedIn) return json(401, { error: 'not-authenticated' });
    if (input === '/v1/account/me') return json(200, { kind: 'trader', level: 'full', displayName: 'Calcium', methods: ['pgp'], member: meMember });
    if (input === '/v1/team' && method === 'GET') return teamStatus === 200 ? json(200, { members, max: 3 }) : json(teamStatus, { error: 'owner-only' });
    if (input === '/v1/team/audit') return teamStatus === 200 ? json(200, audit) : json(teamStatus, { error: 'owner-only' });
    if (input === '/v1/team/permissions') return json(200, catalogueView());
    if (input === '/v1/team/me') return json(teamMe.status, teamMe.body);
    if (input === '/v1/team/invites') return json(inviteReply.status, inviteReply.body);
    if (input === '/v1/team/members/m1/limits' && method === 'PUT') return json(200, { ...(members[0] as object), band: body?.band, hours: body?.hours });
    if (input === '/v1/team/invite') return body?.invite === CODE ? json(200, { displayName: 'Aurora', roles: ['trades'], expiresAt: '2026-10-31T10:00:00.000Z' }) : json(404, { error: 'not-found' });
    if (input === '/v1/account/alerts') return json(200, alerts);
    if (/^\/v1\/account\/alerts\/[^/]+\/seen$/.test(input)) return json(204, null);
    if (input === '/v1/team/join/second/pgp/start') return json(200, { challengeId: 'c2', encryptedMessage: 'MSG2', fingerprint: 'G' });
    if (input === '/v1/team/join/second/pgp/finish') return json(201, { status: 'ok' });
    if (input === '/v1/terms') return json(200, { version: TERMS_TEXT_VERSION });
    if (input === '/v1/team/join/start') return json(200, { challengeId: 'c1', encryptedMessage: 'MSG', fingerprint: 'F' });
    if (input === '/v1/team/join/finish') return json(201, { setupId: 's1', needs: ['security-key', 'passkey', 'pgp'], setupUntil: '2026-10-31T10:00:00.000Z' });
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

function type(input: HTMLInputElement, value: string) {
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  set.call(input, value);
  fire(input, new Event('input', { bubbles: true }));
}

describe('helpers', () => {
  it('the invite link carries the code in the fragment only', () => {
    expect(inviteLink('https://x2f.test', CODE)).toBe(`https://x2f.test/team/join#${CODE}`);
    expect(inviteFromHash(`#${CODE}`)).toBe(CODE);
    expect(inviteFromHash('#short')).toBeNull();
    expect(inviteFromHash('')).toBeNull();
  });

  it('S-104: an invite with no boxes yet reads without a role list', () => {
    expect(JOIN_COPY.invited('Aurora', ['trades'])).toBe('You are invited to a team as Aurora, for Trades.');
    expect(JOIN_COPY.invited('Aurora', [])).not.toMatch(/for \.$/);
    expect(JOIN_COPY.invited('Aurora', [])).toContain('Aurora');
  });

  it('roles read in a fixed order', () => {
    expect(rolesText(['trades', 'offers'])).toBe('Offers and Trades');
    expect(rolesText(['trades'])).toBe('Trades');
  });
});

describe('Team (settings)', () => {
  it('lists members with roles and status, the count, and the activity log', async () => {
    const { host } = render(<MemoryRouter><Team /></MemoryRouter>);
    await settle();
    expect([...host.querySelectorAll('[data-part="member-list"] [data-username]')].map((e) => e.textContent)).toEqual(['Aurora', 'Basil']);
    expect(byPart(host, 'team-count')?.textContent).toBe('2 of 3 members');
    expect(host.querySelector('[data-member="Basil"]')?.textContent).toContain('Offers and Trades · Invited');
    expect(host.querySelector('[data-action="mark-paid"]')?.textContent).toContain('Aurora marked the payment sent');
    expect(host.querySelector('[data-action="mark-paid"]')?.textContent).toContain('trade AAAA-BBBB-CCCC-DDDD');
    // One primary on the screen.
    expect(host.querySelectorAll('[data-primary]').length).toBe(1);
  });

  it('a member whose boxes no role describes reads "Custom", not a role (review 2026-11-09 m3)', async () => {
    members = [
      { id: 'm4', displayName: 'Dana', roles: ['trades'], abilities: ['trades-see-active'], preset: null, custom: true, status: 'active', inviteExpiresAt: null, joinedAt: '2026-10-29T10:00:00.000Z', createdAt: '2026-10-29T09:00:00.000Z' },
    ];
    const { host } = render(<MemoryRouter><Team /></MemoryRouter>);
    await settle();
    expect(host.querySelector('[data-member="Dana"]')?.textContent).toContain('Custom · Active');
    expect(host.querySelector('[data-member="Dana"]')?.textContent).not.toContain('Trades');
  });

  it('S-105 (owner p11-25): each member shows how chats label them, the lead\'s name and a number, never their own name', async () => {
    members = [
      { id: 'm1', displayName: 'Aurora', chatLabel: 'Calcium Assistant 1', roles: ['trades'], status: 'active', inviteExpiresAt: null, joinedAt: '2026-10-29T10:00:00.000Z', createdAt: '2026-10-29T09:00:00.000Z' },
      { id: 'm2', displayName: 'Basil', chatLabel: 'Calcium Assistant 2', roles: ['offers'], status: 'invited', inviteExpiresAt: '2026-10-31T10:00:00.000Z', joinedAt: null, createdAt: '2026-10-30T10:00:00.000Z' },
    ];
    const { host } = render(<MemoryRouter><Team /></MemoryRouter>);
    await settle();
    expect([...host.querySelectorAll('[data-part="chat-label"]')].map((e) => e.textContent)).toEqual(['In chats: Calcium Assistant 1', 'In chats: Calcium Assistant 2']);
    // The invite form no longer says chats show the member's name.
    expect(host.querySelector('#team-name-hint')?.textContent).not.toContain('<their name>');
    expect(host.querySelector('#team-name-hint')?.textContent).toContain('Assistant');
  });

  it('S-104 (owner p11-21): an invite from a username-and-password login shows the link and says its boxes wait as a draft', async () => {
    inviteReply = { status: 201, body: { id: 'm3', invite: CODE, expiresAt: '2026-10-31T10:00:00.000Z', status: 'staged', changeId: 'ch1' } };
    const { host } = render(<MemoryRouter><Team /></MemoryRouter>);
    await settle();
    type(host.querySelector<HTMLInputElement>('#team-name')!, 'Cosmo');
    await settle();
    fire(byPart(host, 'invite')!, new MouseEvent('click', { bubbles: true }));
    await settle();
    expect(byPart(host, 'invite-url')?.textContent).toBe(`${window.location.origin}/team/join#${CODE}`);
    expect(byPart(host, 'staged-note')).not.toBeNull();
  });

  it('S-104: a member with no boxes yet says so instead of an empty role list', async () => {
    members = [
      { id: 'm5', displayName: 'Eden', chatLabel: 'Calcium Assistant 1', roles: [], abilities: [], preset: null, custom: false, status: 'invited', inviteExpiresAt: '2026-10-31T10:00:00.000Z', joinedAt: null, createdAt: '2026-10-30T10:00:00.000Z' },
    ];
    const { host } = render(<MemoryRouter><Team /></MemoryRouter>);
    await settle();
    expect(host.querySelector('[data-member="Eden"]')?.textContent).toContain('No roles yet · Invited');
  });

  it('J-20: each row shows its limits; Limits sends the band in atomic units and the hours, and a bad band sends nothing', async () => {
    members = [
      { ...(members[0] as object), band: { minAtomic: '500000000000', maxAtomic: '2000000000000' }, hours: { days: ['Mon', 'Fri'], start: '08:00', end: '18:00', tz: 'UTC' } },
      members[1],
    ];
    const { host } = render(<MemoryRouter><Team /></MemoryRouter>);
    await settle();
    expect(host.querySelector('[data-member="Aurora"] [data-part="member-limits"]')?.textContent).toBe('Trades of 0.5 to 2 XMR · Mon, Fri 08:00 to 18:00 (UTC)');
    expect(host.querySelector('[data-member="Basil"] [data-part="member-limits"]')?.textContent).toBe('Any trade size · Any time');
    fire(host.querySelector('[data-member="Aurora"] [data-part="edit-limits"]')!, new MouseEvent('click', { bubbles: true }));
    await settle();
    type(byPart(host, 'band-min') as HTMLInputElement, '0.1');
    type(byPart(host, 'band-max') as HTMLInputElement, '0.05');
    await settle();
    fire(byPart(host, 'save-limits')!, new MouseEvent('click', { bubbles: true }));
    await settle();
    expect(calls.some((c) => c.url.endsWith('/limits'))).toBe(false);
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('largest above zero');
    type(byPart(host, 'band-max') as HTMLInputElement, '2.5');
    fire(host.querySelector('[data-day="Tue"]')!, new MouseEvent('click', { bubbles: true }));
    await settle();
    fire(byPart(host, 'save-limits')!, new MouseEvent('click', { bubbles: true }));
    await settle();
    expect(calls.find((c) => c.url === '/v1/team/members/m1/limits')).toMatchObject({
      method: 'PUT',
      body: { band: { minAtomic: '100000000000', maxAtomic: '2500000000000' }, hours: { days: ['Mon', 'Tue', 'Fri'], start: '08:00', end: '18:00', tz: 'UTC' } },
    });
  });

  it('Make an invite link sends the name and the start set\'s boxes (Job 1c), and shows the link once', async () => {
    const { host } = render(<MemoryRouter><Team /></MemoryRouter>);
    await settle();
    type(host.querySelector<HTMLInputElement>('#team-name')!, 'Cosmo');
    await settle();
    fire(byPart(host, 'invite')!, new MouseEvent('click', { bubbles: true }));
    await settle();
    const start = [...catalogueView().presets.find((p) => p.id === 'start')!.abilities];
    expect(start.length).toBeGreaterThan(0);
    expect(calls.find((c) => c.url === '/v1/team/invites')).toEqual({ url: '/v1/team/invites', method: 'POST', body: { displayName: 'Cosmo', abilities: start } });
    expect(byPart(host, 'invite-url')?.textContent).toBe(`${window.location.origin}/team/join#${CODE}`);
  });

  it('note #219: with every box unticked, Make an invite link is dimmed, says why, and sends nothing', async () => {
    const { host } = render(<MemoryRouter><Team /></MemoryRouter>);
    await settle();
    type(host.querySelector<HTMLInputElement>('#team-name')!, 'Cosmo');
    await settle();
    const button = byPart(host, 'invite')!;
    expect(button.getAttribute('aria-disabled')).toBe('false');
    expect(byPart(host, 'invite-pick-role')).toBeNull();
    const invite = byPart(host, 'team-invite')!;
    for (const g of invite.querySelectorAll<HTMLButtonElement>('[data-part^="group-"]')) fire(g, new MouseEvent('click', { bubbles: true }));
    await settle();
    for (const box of invite.querySelectorAll<HTMLInputElement>('input[data-box]:checked:not(:disabled)')) {
      fire(box, new MouseEvent('click', { bubbles: true }));
      await settle();
    }
    expect(button.getAttribute('aria-disabled')).toBe('true');
    const note = byPart(host, 'invite-pick-role')!;
    expect(note.textContent).toBe('Tick at least one box.');
    expect(button.getAttribute('aria-describedby')).toBe(note.id);
    fire(button, new MouseEvent('click', { bubbles: true }));
    await settle();
    expect(calls.some((c) => c.url === '/v1/team/invites')).toBe(false);
    fire(invite.querySelector('[data-preset="trades"]')!, new MouseEvent('click', { bubbles: true }));
    await settle();
    expect(button.getAttribute('aria-disabled')).toBe('false');
    expect(byPart(host, 'invite-pick-role')).toBeNull();
  });

  it('the member limit opens CantDoThat with the feedback line', async () => {
    inviteReply = { status: 409, body: { error: 'too-many-members', max: 3 } };
    const { host } = render(<MemoryRouter><Team /></MemoryRouter>);
    await settle();
    type(host.querySelector<HTMLInputElement>('#team-name')!, 'Cosmo');
    await settle();
    fire(byPart(host, 'invite')!, new MouseEvent('click', { bubbles: true }));
    await settle();
    const popup = byPart(document, 'cant-do-that');
    expect(popup?.getAttribute('data-from')).toBe('too-many-members');
    expect(popup?.textContent).toContain('A team can have at most 3 members.');
    // Review shot 19: the title says what happened.
    expect(document.querySelector('[role="dialog"] h2')?.textContent).toBe('Your team is full');
  });

  // Design review shot 19 (Team board, the full state): at the limit the invite control is disabled
  // and the board's note says why, so no popup is reached from a full list (the server's
  // too-many-members stays as a fallback, test above).
  it('a full team: Make an invite link is disabled with the board note, and tapping it opens nothing', async () => {
    members = [
      ...members,
      { id: 'm3', displayName: 'Cedric', roles: ['offers'], status: 'active', inviteExpiresAt: null, joinedAt: '2026-10-29T10:00:00.000Z', createdAt: '2026-10-29T09:00:00.000Z' },
    ];
    const { host } = render(<MemoryRouter><Team /></MemoryRouter>);
    await settle();
    expect(byPart(host, 'team-count')?.textContent).toBe('3 of 3 members');
    const note = byPart(host, 'team-full');
    expect(note?.textContent).toBe('You have 3 members, the most allowed. Remove one to add another.');
    const button = byPart(host, 'invite')!;
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(button.getAttribute('aria-describedby')).toBe(note?.id);
    type(host.querySelector<HTMLInputElement>('#team-name')!, 'Dora');
    await settle();
    fire(button, new MouseEvent('click', { bubbles: true }));
    await settle();
    expect(byPart(document, 'cant-do-that')).toBeNull();
    expect(calls.some((c) => c.url === '/v1/team/invites')).toBe(false);
    expect(host.querySelectorAll('[data-primary]').length).toBe(1);
  });

  it('with room on the team there is no full note', async () => {
    const { host } = render(<MemoryRouter><Team /></MemoryRouter>);
    await settle();
    expect(byPart(host, 'team-full')).toBeNull();
  });

  it("during the account's 24-hour hold a team change opens CantDoThat with the hold's sentence (owner 2026-10-30)", async () => {
    inviteReply = { status: 403, body: { error: 'recovery-hold', holdUntil: '2026-10-31T10:00:00.000Z' } };
    const { host } = render(<MemoryRouter><Team /></MemoryRouter>);
    await settle();
    type(host.querySelector<HTMLInputElement>('#team-name')!, 'Cosmo');
    await settle();
    fire(byPart(host, 'invite')!, new MouseEvent('click', { bubbles: true }));
    await settle();
    const popup = byPart(document, 'cant-do-that');
    expect(popup?.getAttribute('data-from')).toBe('recovery-hold');
    expect(popup?.textContent).toContain('Your account is on a 24-hour hold');
    expect(byPart(host, 'invite-url')).toBeNull();
  });

  it('a weak session inviting opens CantDoThat saying team changes need a stronger login (owner 1 Nov 2026)', async () => {
    inviteReply = { status: 403, body: { error: 'weak-session' } };
    const { host } = render(<MemoryRouter><Team /></MemoryRouter>);
    await settle();
    type(host.querySelector<HTMLInputElement>('#team-name')!, 'Cosmo');
    await settle();
    fire(byPart(host, 'invite')!, new MouseEvent('click', { bubbles: true }));
    await settle();
    const popup = byPart(document, 'cant-do-that');
    expect(popup?.getAttribute('data-from')).toBe('weak-session');
    expect(popup?.textContent).toContain("can't invite team members");
    // Lead review 8 Nov: role changes and removals from such a device wait 24 hours; they are not refused.
    expect(popup?.textContent).not.toContain('change their roles');
    expect(byPart(host, 'invite-url')).toBeNull();
  });

  it('a team member opening the screen gets owner-only through CantDoThat', async () => {
    teamStatus = 403;
    render(<MemoryRouter><Team /></MemoryRouter>);
    await settle();
    expect(byPart(document, 'cant-do-that')?.getAttribute('data-from')).toBe('owner-only');
  });

  it('J-20 F8 (p11-136, lead default): a team member sees their own access: lead, boxes, trade sizes and working hours', async () => {
    teamStatus = 403;
    teamMe = {
      status: 200,
      body: {
        name: 'Aurora', chatLabel: 'Calcium Assistant 1', lead: { displayName: 'Calcium' }, preset: null,
        groups: [{ id: 'trades', label: 'Trades', boxes: [{ id: 'trades-see-active', label: 'See active trades', does: 'See open trades', always: false, ready: true }] }],
        limits: {
          band: { minAtomic: '500000000000', maxAtomic: '2000000000000' }, hours: { days: ['Mon', 'Fri'], start: '08:00', end: '18:00', tz: 'UTC' },
          insideNow: true, workingUntil: '2026-10-30T18:00:00.000Z',
        },
        serverNow: '2026-10-30T12:00:00.000Z',
      },
    };
    const { host } = render(<MemoryRouter><Team /></MemoryRouter>);
    await settle();
    const card = byPart(host, 'my-access');
    expect(byPart(card!, 'my-access-lead')?.textContent).toBe('Team lead: Calcium');
    expect(card?.querySelector('[data-box="trades-see-active"]')?.textContent).toContain('See active trades');
    expect(byPart(card!, 'my-access-band')?.textContent).toBe('Trades of 0.5 to 2 XMR');
    expect(byPart(card!, 'my-access-hours')?.textContent).toBe('Mon, Fri 08:00 to 18:00 (UTC)');
    expect(byPart(card!, 'my-access-now')?.textContent).toBe('You are inside your working hours now. They end at 30 Oct 2026, 18:00 UTC.');
    // No "See the team log" box: no link to it.
    expect(byPart(card!, 'my-team-log-link')).toBeNull();
    // The owner (no owner-only refusal) never asks for a member's access.
    teamStatus = 200;
    calls = [];
    const owner = render(<MemoryRouter><Team /></MemoryRouter>);
    await settle();
    expect(byPart(owner.host, 'my-access')).toBeNull();
    expect(calls.some((c) => c.url === '/v1/team/me')).toBe(false);
  });
});

describe('first-login notice (board MemberApproval, lead side; owner p11-27)', () => {
  const START = PRESETS.find((p) => p.id === 'start')!.abilities;
  const firstLogin = (id: string, member: string, createdAt: string, extra: Record<string, unknown> = {}, seenAt: string | null = null) => ({
    id, kind: 'team-member-first-login', detail: { member, method: 'pgp', deviceLabel: 'Firefox, Linux', ...extra }, createdAt, seenAt,
  });

  it('one notice per member, newest first, from unseen joined or first-login alerts only', () => {
    const list = firstLogins([
      { id: 'a1', kind: 'team-member-joined', detail: { member: 'Aurora' }, createdAt: '2026-11-03T09:00:00.000Z', seenAt: null },
      firstLogin('a2', 'Aurora', '2026-11-03T09:12:00.000Z'),
      firstLogin('a3', 'Basil', '2026-11-03T10:00:00.000Z', {}, '2026-11-03T10:01:00.000Z'),
      { id: 'a4', kind: 'team-member-login', detail: { member: 'Basil' }, createdAt: '2026-11-03T11:00:00.000Z', seenAt: null },
      { id: 'a5', kind: 'team-member-joined', detail: { member: 'Cleo' }, createdAt: '2026-11-03T12:00:00.000Z', seenAt: null },
    ] as never);
    expect(list).toEqual([
      { member: 'Cleo', alertIds: ['a5'], at: '2026-11-03T12:00:00.000Z', deviceLabel: null },
      { member: 'Aurora', alertIds: ['a2', 'a1'], at: '2026-11-03T09:12:00.000Z', deviceLabel: 'Firefox, Linux' },
    ]);
  });

  it('Team opens the notice with the set, device and time; OK marks it seen and "Show the notice again" reopens it', async () => {
    members = [{ ...(members[0] as object), abilities: START, preset: 'start' }, members[1]];
    alerts = [firstLogin('a2', 'Aurora', '2026-11-03T09:12:00.000Z')];
    render(<MemoryRouter><Team /></MemoryRouter>);
    await settle();
    const notice = document.querySelector('[data-part="first-login-notice"]')!;
    expect(notice).not.toBeNull();
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Aurora logged in for the first time');
    const facts = document.querySelector('[data-part="first-login-facts"]')!.textContent!;
    const tickable = catalogueView().groups.flatMap((g) => g.abilities).filter((a) => ['grantable', 'not-built', 'waits-member-keys', 'waits-member-chat-key'].includes(a.availability)).length;
    expect(facts).toContain(`Starting set (${START.length} of ${tickable} allowed)`);
    expect(facts).toContain('Firefox, Linux · 09:12 UTC');
    expect(notice.textContent).not.toMatch(/Approve|Refuse/);
    await act(async () => {
      (document.querySelector('[data-part="first-login-ok"]') as HTMLButtonElement).click();
    });
    await settle();
    expect(calls.filter((c) => c.method === 'POST' && c.url.startsWith('/v1/account/alerts/')).map((c) => c.url)).toEqual(['/v1/account/alerts/a2/seen']);
    expect(document.querySelector('[data-part="first-login-notice"]')).toBeNull();
    await act(async () => {
      (document.querySelector('[data-part="first-login-again"]') as HTMLButtonElement).click();
    });
    expect(document.querySelector('[data-part="first-login-notice"]')).not.toBeNull();
    await act(async () => {
      (document.querySelector('[data-part="first-login-ok"]') as HTMLButtonElement).click();
    });
    await settle();
    // Reopened, it is not marked twice.
    expect(calls.filter((c) => c.method === 'POST' && c.url.startsWith('/v1/account/alerts/')).length).toBe(1);
  });

  it('"Review what they can do" opens that member\'s boxes; a seen alert opens nothing', async () => {
    alerts = [firstLogin('a2', 'Aurora', '2026-11-03T09:12:00.000Z')];
    const { host } = render(<MemoryRouter><Team /></MemoryRouter>);
    await settle();
    await act(async () => {
      (document.querySelector('[data-part="first-login-review"]') as HTMLButtonElement).click();
    });
    expect(host.querySelector('[data-member="Aurora"] [data-part="save-boxes"]')).not.toBeNull();

    alerts = [firstLogin('a2', 'Aurora', '2026-11-03T09:12:00.000Z', {}, '2026-11-03T09:13:00.000Z')];
    render(<MemoryRouter><Team /></MemoryRouter>);
    await settle();
    expect(document.querySelector('[data-part="first-login-notice"]')).toBeNull();
  });
});

describe('MemberInvite (join)', () => {
  it('reads the invite from the fragment, clears it from the address bar, has the Terms signed first, then shows the invite without naming the vendor', async () => {
    window.history.replaceState(null, '', `/team/join#${CODE}`);
    const { host } = render(<MemoryRouter><MemberInvite /></MemoryRouter>);
    await settle();
    expect(calls.find((c) => c.url === '/v1/team/invite')?.body).toEqual({ invite: CODE });
    expect(window.location.hash).toBe('');
    // Review 2026-11-08 F1: the Terms come first; no name or key field until they are accepted.
    expect(host.querySelector('[data-screen="team-join-terms"]')).not.toBeNull();
    expect(byPart(host, 'join-first')).toBeNull();
    const accept = byPart(host, 'terms-accept') as HTMLButtonElement;
    expect(accept.disabled).toBe(true);
    await act(async () => {
      (byPart(host, 'terms-tick') as HTMLInputElement).click();
    });
    // Owner 9 Nov 2026 (p11-14): everyone who gets a login signs; the tick alone is not enough.
    expect(accept.disabled).toBe(true);
    await act(async () => {
      (byPart(host, 'signature-type') as HTMLButtonElement).click();
    });
    type(byPart(host, 'signature-name') as HTMLInputElement, 'AK');
    await settle();
    expect(accept.disabled).toBe(false);
    await act(async () => {
      accept.click();
    });
    await settle();
    // Review 2026-11-08 F3: the invite never names the team account before joining.
    expect(byPart(host, 'invite-who')?.textContent).toBe('You are invited to a team as Aurora, for Trades.');
    expect(host.textContent).not.toContain('Calcium');
    // The accepted version goes with the first step.
    type(host.querySelector('#join-login') as HTMLInputElement, 'aurora.login');
    const key = host.querySelector('#join-key') as HTMLTextAreaElement;
    const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    set.call(key, 'KEY');
    fire(key, new Event('input', { bubbles: true }));
    await act(async () => {
      (byPart(host, 'send-message') as HTMLButtonElement).click();
    });
    await settle();
    expect(calls.find((c) => c.url === '/v1/team/join/start')?.body).toEqual({ invite: CODE, loginName: 'aurora.login', publicKey: 'KEY', acceptedTerms: TERMS_TEXT_VERSION });
    // The signature goes with the first factor's finish, where the login account is made.
    type(host.querySelector('input[aria-label="Code"]') as HTMLInputElement, '12345678');
    await act(async () => {
      (byPart(host, 'prove') as HTMLButtonElement).click();
    });
    await settle();
    expect(calls.find((c) => c.url === '/v1/team/join/finish')?.body).toEqual({ challengeId: 'c1', code: '12345678', termsSignature: { kind: 'typed', name: 'AK' } });
    expect(byPart(host, 'join-second')).not.toBeNull();

    // Board MemberApproval, state `in`: the second step ends on "You're in", naming the lead now.
    teamMe = { status: 200, body: { name: 'Aurora', chatLabel: 'Calcium Assistant 1', lead: { displayName: 'Calcium' }, preset: 'start', groups: [{ id: 'trades', label: 'Trades', boxes: PRESETS.find((p) => p.id === 'start')!.abilities.map((id) => ({ id, label: id, does: id, always: false, ready: true })) }], serverNow: '2026-10-30T10:00:00.000Z' } };
    await act(async () => {
      (byPart(host, 'second-pgp') as HTMLButtonElement).click();
    });
    const key2 = host.querySelector('#join-key') as HTMLTextAreaElement;
    set.call(key2, 'KEY2');
    fire(key2, new Event('input', { bubbles: true }));
    await act(async () => {
      (byPart(host, 'send-message') as HTMLButtonElement).click();
    });
    await settle();
    type(host.querySelector('input[aria-label="Code"]') as HTMLInputElement, '87654321');
    await act(async () => {
      (byPart(host, 'prove') as HTMLButtonElement).click();
    });
    await settle();
    expect(calls.some((c) => c.url === '/v1/team/join/second/pgp/finish')).toBe(true);
    expect(host.querySelector('[data-screen="team-join-in"]')).not.toBeNull();
    expect(host.querySelector('h1')?.textContent).toBe("You're in");
    expect(byPart(host, 'member-in')?.textContent).toMatch(/^Signed/);
    expect(byPart(host, 'member-in')?.textContent).toMatch(/Welcome to Calcium's team\. We've let them know you're in\. You start with the starting set \(\d+ of \d+ allowed\)\./);
    expect(byPart(host, 'member-in-who')?.textContent).toContain('Aurora');
    expect(byPart(host, 'member-in-continue')?.textContent).toBe('Continue');
  });

  it('a used or expired invite says so without naming the vendor (front door, design board InviteInvalid)', async () => {
    window.history.replaceState(null, '', `/team/join#${CODE.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A'))}`);
    const { host } = render(<MemoryRouter><MemberInvite /></MemoryRouter>);
    await settle();
    expect(calls.some((c) => c.url === '/v1/team/invite')).toBe(true);
    expect(byPart(host, 'invite-gone')).not.toBeNull();
    expect(byPart(host, 'invite-who')).toBeNull();
    expect(host.textContent).not.toContain('Calcium');
  });

  it('board InviteInvalid, logged out: one message for every reason, naming nobody, with Log in and Create account', async () => {
    signedIn = false;
    for (const hash of [`#${CODE.replace(/.$/, 'B')}`, '#nope']) {
      refreshSession();
      window.history.replaceState(null, '', `/team/join${hash}`);
      const { host } = render(<MemoryRouter><MemberInvite /></MemoryRouter>);
      await settle();
      const screen = host.querySelector('[data-screen="invite-invalid"]')!;
      expect(screen.getAttribute('data-session'), hash).toBe('out');
      expect(screen.getAttribute('data-reason'), hash).toBe('any');
      expect(host.querySelector('h1')?.textContent).toBe(INVITE_INVALID_COPY.title);
      expect(host.textContent).toContain(INVITE_INVALID_COPY.outLead);
      expect(host.textContent).toContain(INVITE_INVALID_COPY.outChip);
      expect(host.textContent).not.toContain(INVITE_INVALID_COPY.incompleteHeadline);
      expect(byPart(host, 'invite-invalid-login')?.textContent).toBe('Log in');
      expect(byPart(host, 'invite-invalid-create')?.textContent).toBe('Create account');
      expect(byPart(host, 'invite-invalid-trade')).toBeNull();
    }
  });

  it('board InviteInvalid, logged in: a cut-short link is named as incomplete; a refused one keeps the general words, with Go to Trade', async () => {
    window.history.replaceState(null, '', '/team/join#nope');
    const cut = render(<MemoryRouter><MemberInvite /></MemoryRouter>);
    await settle();
    expect(cut.host.querySelector('[data-screen="invite-invalid"]')?.getAttribute('data-reason')).toBe('incomplete');
    expect(byPart(cut.host, 'invite-invalid-headline')?.textContent).toBe(INVITE_INVALID_COPY.incompleteHeadline);
    expect(byPart(cut.host, 'invite-invalid-ask')?.textContent).toContain(INVITE_INVALID_COPY.incompleteAskTitle);
    expect(byPart(cut.host, 'invite-invalid-trade')?.textContent).toBe('Go to Trade');
    expect(byPart(cut.host, 'invite-invalid-login')).toBeNull();

    window.history.replaceState(null, '', `/team/join#${CODE.replace(/.$/, 'B')}`);
    const refused = render(<MemoryRouter><MemberInvite /></MemoryRouter>);
    await settle();
    expect(refused.host.querySelector('[data-screen="invite-invalid"]')?.getAttribute('data-reason')).toBe('any');
    expect(refused.host.textContent).toContain(INVITE_INVALID_COPY.outLead);
    expect(byPart(refused.host, 'invite-invalid-trade')).not.toBeNull();
    expect(refused.host.textContent).not.toContain('Calcium');
  });

  it('a link without a usable code says so and calls nothing', async () => {
    window.history.replaceState(null, '', '/team/join#nope');
    const { host } = render(<MemoryRouter><MemberInvite /></MemoryRouter>);
    await settle();
    expect(byPart(host, 'invite-gone')).not.toBeNull();
    expect(calls.some((c) => c.url === '/v1/team/invite')).toBe(false);
  });
});
