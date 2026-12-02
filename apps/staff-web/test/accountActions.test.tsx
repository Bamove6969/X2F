// @vitest-environment happy-dom
// Spec 6.6 "Account actions" (Plan 4 Task 27): the Accounts page, ModCase's Account actions card and
// the owner's Reset security, against a fake staff API in the shapes of apps/api/src/staff/
// accountLookup.ts, bans.ts, holds.ts and invites.ts. Every action has a sheet saying exactly what
// happens; bans and lifts are tapped (ban-account, lift-ban), the holds are not (the API takes no
// tap); the role gates match the API's (accounts.ban, accounts.freeze: senior moderators and the
// owner; reset-security: the owner only).
import { BAN_REASON_CODES, BAN_RULES, NAV, inviteTokenHash } from '@x2f/staff';
import { BAN_REASON_TEXT, BAN_TIER_COPY, banEndText } from '@x2f/trade';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App.js';
import { BAN_TAP_LABEL, KIND_WORDS, LIFT_TAP_LABEL, REASON_WORDS, banBody, banOutcomeText, banPreview, banSpanText, banSubLine, banTierWords, banUntil, holdExtendUntil, pickedUntil, statusLines, traderSeesText } from '../src/screens/AccountActions.js';
import { describeLog } from '../src/screens/logModel.js';
import { button, cleanup, click, fakeApi, field, honestTapStart, refused, render, settle, tick, typeInto } from './helpers.js';

const webauthn = vi.hoisted(() => ({ startAuthentication: vi.fn(), startRegistration: vi.fn() }));
vi.mock('@simplewebauthn/browser', () => webauthn);

const H = 3_600_000;
const DAY = 24 * H;
const ends = () => new Date(Date.now() + H).toISOString();
const OWNER = { displayName: 'lumen.k', role: 'owner', nav: NAV.owner, sessionEndsAt: ends() };
const SENIOR = { displayName: 'sarah.v', role: 'senior', nav: NAV.senior, grants: ['accounts.ban', 'accounts.unban'], sessionEndsAt: ends() };
const MOD = { displayName: 'dmitri_k', role: 'mod', nav: NAV.mod, sessionEndsAt: ends() };
const ACCT = '7c3f6a52-2f0e-4b8a-9d55-0a1b2c3d4e5f';
const SELLER = '1b2c3d4e-2f0e-4b8a-9d55-0a1b2c3d4e5f';
const BAN = '0d6f8a52-2f4e-4c55-9d0b-6a3f2b1c0e9d';
const CODE = '7RWD3MXEKQ84HN2T';

const account = (o: Record<string, unknown> = {}) => ({
  accountId: ACCT, displayName: 'harbor_lin', matchedBy: 'name', side: null, completedTrades: 30, positivePct: 97,
  disputes: { won: 1, lost: 2 }, stage: 'graduated', status: { bans: [], hold: null, frozen: false, lien: false }, ...o,
});
const bans = (o: Record<string, unknown> = {}) => ({ traderSince: '2026-03-02T10:00:00.000Z', priorOffences: 0, bans: [], rules: BAN_RULES, ...o });
const TAPS = { 'POST /staff/v1/taps/start': honestTapStart('tap-1'), 'POST /staff/v1/taps/:id/finish': { body: { tapId: 'tap-1' } } };
const tapIntents = (calls: { path: string; body: unknown }[]) => calls.filter((c) => c.path === '/staff/v1/taps/start').map((c) => c.body as Record<string, unknown>);
const part = (p: string) => document.querySelector(`[data-part="${p}"]`);
const pick = async (name: string, value: string) => {
  const input = document.querySelector<HTMLInputElement>(`[data-part="${name}"] input[value="${value}"]`);
  if (!input) throw new Error(`no ${name} ${value}`);
  await click(input);
};

async function open(path: string) {
  render(
    <MemoryRouter initialEntries={[path]}>
      <App />
    </MemoryRouter>,
  );
  await settle();
}

async function lookUp(q: string) {
  typeInto(field('Display name or trade code'), q);
  await click(button('Look up'));
  // The lookup, then each card's own bans read.
  await settle();
}

beforeEach(() => {
  webauthn.startAuthentication.mockReset().mockResolvedValue({ id: 'cred', response: {} });
});

describe('helpers', () => {
  it('a ban end is an exact ISO instant with milliseconds; a hold extension stops at 30 days from now', () => {
    const now = new Date('2026-11-26T12:00:00.000Z');
    expect(banUntil(7, now)).toBe('2026-12-03T12:00:00.000Z');
    expect(holdExtendUntil('2026-11-27T12:00:00.000Z', 3, now)).toBe('2026-11-30T12:00:00.000Z');
    expect(holdExtendUntil('2026-12-24T12:00:00.000Z', 7, now)).toBeNull();
  });
  it('the ban body says what happens: a trade ban lets open trades finish; a permanent site ban puts names and keys on the ban list', () => {
    const rule = BAN_RULES.find((r) => r.id === 'scamming')!;
    expect(banBody('harbor_lin', 'trade', rule, '2026-12-03T12:00:00.000Z')).toContain("harbor_lin can't post or take offers until 2026-12-03 12:00 UTC. Trades already open still finish.");
    const site = banBody('harbor_lin', 'site', rule, null);
    expect(site).toContain('for good');
    expect(site).toContain('ban list');
    expect(site).toContain('"Problems in trades"');
    expect(site).toContain('never the rule or your note');
  });
  it('the status lines: bans with their end and general reason, a hold, a freeze and a lien', () => {
    const lines = statusLines(account({
      status: {
        bans: [{ id: BAN, kind: 'site', reasonCode: 'abuse', until: null, permanent: true }],
        hold: { until: '2026-11-27T12:00:00.000Z', reason: 'recovery-code' },
        frozen: true,
        lien: true,
      },
    }) as never);
    expect(lines).toEqual([
      'Lifetime ban, Permanent: Abuse of other traders',
      'Account hold until 2026-11-27 12:00 UTC, after a login with a recovery code',
      'Frozen in a dispute',
      'Lien: until it is repaid, what they receive in their trades goes to the person owed',
    ]);
  });
});

describe('StaffBan (backlog 12 Nov §6): the trader-sees lines, the preview and the tap labels', () => {
  it("the reasons are the trader app's own words (shared from @x2f/trade, never a copy), for every reason code the API has", () => {
    expect(REASON_WORDS).toBe(BAN_REASON_TEXT);
    expect(Object.keys(BAN_REASON_TEXT).sort()).toEqual([...BAN_REASON_CODES].sort());
    expect(traderSeesText({ reasonCode: 'abuse' })).toBe('Trader sees: Abuse of other traders');
    expect(BAN_TAP_LABEL).toBe('Tap key and ban');
    expect(LIFT_TAP_LABEL).toBe('Tap key and lift ban');
  });
  it("the preview is what the trader's notice says: the tier's headline, the general reason and the end", () => {
    const until = '2026-12-03T12:00:00.000Z';
    expect(banPreview('trade', until, 'abuse')).toMatchObject({
      title: BAN_TIER_COPY.trade.title,
      reasonLabel: 'Reason',
      reason: 'Abuse of other traders',
      endLabel: 'Ends',
      end: 'Your trade ban ends on 3 Dec 2026, 12:00 UTC.',
      lead: BAN_TIER_COPY.trade.lead,
      means: BAN_TIER_COPY.trade.means,
    });
    expect(banPreview('site', until, 'terms')).toMatchObject({
      title: 'Your account has been suspended',
      endLabel: 'Lifted automatically',
      end: banEndText({ kind: 'site', until, permanent: false }),
    });
    expect(banPreview('site', null, 'trade-problems')).toMatchObject({ title: 'Your account has been permanently banned', end: 'Permanent', page: 'Account banned' });
    expect(banPreview('trade', null, 'trade-problems')).toMatchObject({ title: BAN_TIER_COPY.trade.title, end: 'Permanent' });
  });
  it('the form: "Trader sees" under each rule, then "What <name> will see" once kind, rule and length are picked, with "See their notice"', async () => {
    fakeApi({
      'GET /staff/v1/me': { body: SENIOR },
      'GET /staff/v1/accounts/lookup': { body: { accounts: [account()] } },
      'GET /staff/v1/accounts/:id/bans': { body: bans() },
    });
    await open('/accounts');
    await lookUp('harbor_lin');
    await click(button('Ban harbor_lin'));
    const rules = [...document.querySelectorAll('[data-part="ban-rule"]')].map((e) => e.textContent).join('|');
    for (const r of BAN_RULES) expect(rules).toContain(`${r.label}Trader sees: ${BAN_REASON_TEXT[r.reasonCode]}`);
    expect(rules).not.toContain('The trader sees:');
    expect(part('ban-rule-hint')?.textContent?.trim()).toBe('The trader sees only the general reason (shown under each rule), never the rule or your note.');
    expect(part('ban-preview')).toBeNull();
    await pick('ban-kind', 'trade');
    await pick('ban-rule', 'abuse');
    expect(part('ban-preview')).toBeNull();
    await pick('ban-term', '7');
    const preview = part('ban-preview')!;
    expect(preview.querySelector('h3')?.textContent).toBe('What harbor_lin will see');
    expect(part('ban-preview-title')?.textContent).toBe(BAN_TIER_COPY.trade.title);
    expect(part('ban-preview-reason')?.textContent).toBe(BAN_REASON_TEXT.abuse);
    expect(part('ban-preview-reason')?.previousElementSibling?.textContent).toBe('Reason');
    const end = part('ban-preview-end')!;
    expect(end.textContent).toMatch(/^Your trade ban ends on \d{1,2} [A-Z][a-z]{2} \d{4}, \d{2}:\d{2} UTC\.$/);
    expect(end.hasAttribute('data-mono')).toBe(true);
    // The staff note never reaches the preview.
    typeInto(field('Staff note'), 'Threatened a buyer in chat');
    expect(preview.textContent).not.toContain('Threatened');
    expect(preview.textContent).not.toContain('Abuse of other traders, ');
    expect(part('ban-preview-notice')).toBeNull();
    await click(button('See their notice'));
    expect(button('See their notice')?.getAttribute('aria-expanded')).toBe('true');
    expect(part('ban-preview-notice')?.textContent).toContain(BAN_TIER_COPY.trade.lead);
    expect(part('ban-preview-notice')?.textContent).toContain(BAN_TIER_COPY.trade.means);
  });
  it('a lifetime site ban previews the permanent notice', async () => {
    fakeApi({
      'GET /staff/v1/me': { body: OWNER },
      'GET /staff/v1/accounts/lookup': { body: { accounts: [account()] } },
      'GET /staff/v1/accounts/:id/bans': { body: bans() },
    });
    await open('/accounts');
    await lookUp('harbor_lin');
    await click(button('Ban harbor_lin'));
    await pick('ban-kind', 'site');
    await pick('ban-rule', 'scamming');
    await pick('ban-term', 'permanent');
    expect(part('ban-preview-title')?.textContent).toBe(BAN_TIER_COPY.lifetime.title);
    expect(part('ban-preview-reason')?.textContent).toBe(BAN_REASON_TEXT['trade-problems']);
    expect(part('ban-preview-end')?.textContent).toBe('Permanent');
    await pick('ban-term', '30');
    expect(part('ban-preview-title')?.textContent).toBe(BAN_TIER_COPY.suspension.title);
    expect(part('ban-preview-end')?.previousElementSibling?.textContent).toBe('Lifted automatically');
    expect(part('ban-preview-end')?.textContent).toMatch(/^Your suspension will be lifted automatically on .+ UTC\.$/);
  });
});

describe('board StaffBan: header line, earlier bans, length chips, the "For life" box and the placed state', () => {
  const ended = { id: SELLER, kind: 'trade', ruleId: 'trade-problems', reasonCode: 'trade-problems', until: '2026-09-10T08:00:00.000Z', permanent: false, note: null, createdAt: '2026-09-03T08:00:00.000Z', endedAt: '2026-09-10T08:00:00.000Z', liftedAt: null, placedBy: 'sarah.v', liftedBy: null, active: false };
  const lifted = { ...ended, id: BAN, ruleId: 'abuse', reasonCode: 'abuse', until: '2026-10-29T08:00:00.000Z', createdAt: '2026-10-01T08:00:00.000Z', endedAt: null, liftedAt: '2026-10-15T08:00:00.000Z', liftedBy: 'elena.t' };

  it('helpers: the header line, an earlier ban\'s dates and outcome, and a picked date read as UTC', () => {
    expect(banSubLine('2026-03-02T10:00:00.000Z', 212, 1)).toBe('Trader since Mar 2026 · 212 trades · 1 earlier ban');
    expect(banSubLine('2026-03-02T10:00:00.000Z', 1, 0)).toBe('Trader since Mar 2026 · 1 trade · no earlier bans');
    expect(banSubLine('2026-03-02T10:00:00.000Z', 5, 2)).toBe('Trader since Mar 2026 · 5 trades · 2 earlier bans');
    expect(banSpanText(ended as never)).toBe('3 Sep – 10 Sep 2026');
    expect(banSpanText(lifted as never)).toBe('1 Oct – 15 Oct 2026');
    expect(banSpanText({ createdAt: '2025-12-20T08:00:00.000Z', until: '2026-01-03T08:00:00.000Z', endedAt: null, liftedAt: null })).toBe('20 Dec 2025 – 3 Jan 2026');
    expect(banSpanText({ createdAt: '2026-11-20T08:00:00.000Z', until: null, endedAt: null, liftedAt: null })).toBe('20 Nov 2026 – Permanent');
    expect(banOutcomeText(ended as never)).toBe('Ended');
    expect(banOutcomeText(lifted as never)).toBe('Lifted by elena.t');
    expect(banOutcomeText({ active: true, liftedAt: null, liftedBy: null })).toBe('In force');
    const now = new Date('2026-11-12T14:05:00.000Z');
    expect(pickedUntil('2026-12-01T09:00', now)).toBe('2026-12-01T09:00:00.000Z');
    expect(pickedUntil('2026-11-12T14:05', now)).toBeNull();
    expect(pickedUntil('2026-02-30T09:00', now)).toBeNull();
    expect(pickedUntil('', now)).toBeNull();
  });

  it('the form: the header line, the earlier bans card, the chips with their end, and "Pick a date" binds the exact end', async () => {
    const api = fakeApi({
      'GET /staff/v1/me': { body: SENIOR },
      'GET /staff/v1/accounts/lookup': { body: { accounts: [account({ completedTrades: 212 })] } },
      'GET /staff/v1/accounts/:id/bans': { body: bans({ priorOffences: 1, bans: [ended] }) },
      ...TAPS,
      'POST /staff/v1/accounts/:id/bans': (b) => ({ status: 201, body: { id: (b as { banId: string }).banId } }),
    });
    await open('/accounts');
    await lookUp('harbor_lin');
    await click(button('Ban harbor_lin'));
    const form = part('ban-form')!;
    expect(part('ban-sub')?.textContent).toBe('Trader since Mar 2026 · 212 trades · 1 earlier ban');
    const earlier = form.querySelector('[data-part="earlier-bans"]')!;
    expect(earlier.textContent).toContain('Each one counts as an offence. The third is a ban for life.');
    expect(earlier.querySelector('li')?.textContent).toBe('Trade banProblems in trades3 Sep – 10 Sep 2026Ended');
    await pick('ban-kind', 'trade');
    await pick('ban-rule', 'abuse');
    const chips = [...document.querySelectorAll('[data-part="ban-term"]')].map((e) => e.textContent);
    expect(chips).toEqual(['24 h', '7 days', '30 days', 'Pick a date']);
    expect(part('ban-life-hint')).toBeNull();
    await pick('ban-term', '1');
    expect(part('ban-term-end')?.textContent).toMatch(/^Ends at about \d{1,2} [A-Z][a-z]{2} \d{4}, \d{2}:\d{2} UTC; the exact time is fixed when you tap\.$/);
    await pick('ban-term', 'pick');
    expect(button('Review the ban')?.disabled).toBe(true);
    typeInto(field('End (UTC)'), '2020-01-01T09:00');
    expect(part('ban-date-hint')?.textContent).toBe('Pick a time after now.');
    expect(button('Review the ban')?.disabled).toBe(true);
    const later = new Date(Date.now() + 10 * DAY);
    const value = later.toISOString().slice(0, 16);
    typeInto(field('End (UTC)'), value);
    expect(part('ban-date-hint')).toBeNull();
    const exact = `${value}:00.000Z`;
    expect(part('ban-term-end')?.textContent).toMatch(/^Ends \d{1,2} [A-Z][a-z]{2} \d{4}, \d{2}:\d{2} UTC$/);
    expect(part('ban-preview')).not.toBeNull();
    await click(button('Review the ban'));
    await click(button('Tap key and ban'));
    const [intent] = tapIntents(api.calls);
    expect(intent).toMatchObject({ kind: 'ban-account', banKind: 'trade', ruleId: 'abuse', until: exact });
    expect(api.calls.find((c) => c.method === 'POST' && c.path === `/staff/v1/accounts/${ACCT}/bans`)?.body).toMatchObject({ until: exact });
  });

  it('scamming adds "For life" to the chips, with its hint; no earlier bans says it would be the first offence', async () => {
    fakeApi({
      'GET /staff/v1/me': { body: OWNER },
      'GET /staff/v1/accounts/lookup': { body: { accounts: [account()] } },
      'GET /staff/v1/accounts/:id/bans': { body: bans() },
    });
    await open('/accounts');
    await lookUp('harbor_lin');
    await click(button('Ban harbor_lin'));
    expect(part('ban-sub')?.textContent).toBe('Trader since Mar 2026 · 30 trades · no earlier bans');
    expect(part('ban-form')?.querySelector('[data-part="ban-history-empty"]')?.textContent).toBe('No earlier bans. This would be their first offence.');
    await pick('ban-kind', 'site');
    await pick('ban-rule', 'scamming');
    expect([...document.querySelectorAll('[data-part="ban-term"]')].map((e) => e.textContent)).toEqual(['24 h', '7 days', '30 days', 'Pick a date', 'For life']);
    expect(part('ban-life-hint')?.textContent).toBe('Scamming can be a ban for life from the first time. "For life" is one of the choices above.');
    await pick('ban-term', 'permanent');
    expect(part('ban-term-end')?.textContent).toBe('Ends never (for life)');
  });

  it('placed: the ban in force with who placed it, the rule, what the trader sees, the end and the note; the earlier bans below with who lifted them', async () => {
    const active = { ...ended, id: '5e6f7a8b-2f0e-4b8a-9d55-0a1b2c3d4e5f', ruleId: 'trade-problems', until: '2026-11-19T14:05:00.000Z', createdAt: '2026-11-12T14:05:00.000Z', endedAt: null, note: 'Left three buyers unpaid this week.', placedBy: 'elena.t', active: true };
    fakeApi({
      'GET /staff/v1/me': { body: SENIOR },
      'GET /staff/v1/accounts/lookup': { body: { accounts: [account({ status: { bans: [{ id: active.id, kind: 'trade', reasonCode: 'trade-problems', until: active.until, permanent: false }], hold: null, frozen: false, lien: false } })] } },
      'GET /staff/v1/accounts/:id/bans': { body: bans({ priorOffences: 3, bans: [active, lifted, ended] }) },
    });
    await open('/accounts');
    await lookUp('harbor_lin');
    const now = part('ban-in-force')!;
    expect(now.querySelector('h3')?.textContent).toBe('Trade ban in force');
    expect(part('ban-placed-by')?.textContent).toBe('Placed by elena.t, 12 Nov 2026, 14:05 UTC');
    expect([...now.querySelectorAll('dt, dd')].map((e) => e.textContent)).toEqual([
      'Rule', 'Problems in trades', 'Trader sees', 'Problems in trades', 'Ends', '19 Nov 2026, 14:05 UTC', 'Staff note', 'Left three buyers unpaid this week.',
    ]);
    expect(now.textContent).toContain('Lifting ends it now. It still counts as an offence.');
    expect(button('Lift this trade ban', now)).toBeDefined();
    expect([...document.querySelectorAll('[data-part="ban-outcome"]')].map((e) => e.textContent)).toEqual(['Lifted by elena.t', 'Ended']);
    cleanup();

    // Without the lift box the ban in force shows, but no lift.
    fakeApi({
      'GET /staff/v1/me': { body: { ...SENIOR, grants: ['accounts.ban'] } },
      'GET /staff/v1/accounts/lookup': { body: { accounts: [account()] } },
      'GET /staff/v1/accounts/:id/bans': { body: bans({ priorOffences: 1, bans: [active] }) },
    });
    await open('/accounts');
    await lookUp('harbor_lin');
    expect(part('ban-in-force')).not.toBeNull();
    expect(part('ban-in-force')?.textContent).not.toContain('Lifting ends it now');
  });
});

describe('the ban tiers (owner, 28 Nov 2026)', () => {
  it('names each tier the same way everywhere: Trade ban, Suspension, Lifetime ban', () => {
    expect(banTierWords('trade', '2026-12-03T12:00:00.000Z')).toBe('Trade ban');
    expect(banTierWords('trade', null)).toBe('Trade ban');
    expect(banTierWords('site', '2026-12-03T12:00:00.000Z')).toBe('Suspension');
    expect(banTierWords('site', null)).toBe('Lifetime ban');
    // The form's kind, before the end is picked.
    expect(KIND_WORDS).toEqual({ trade: 'Trade ban', site: 'Suspension or lifetime ban' });
    const bans = [
      { id: BAN, kind: 'trade', reasonCode: 'abuse', until: '2026-12-03T12:00:00.000Z', permanent: false },
      { id: SELLER, kind: 'site', reasonCode: 'terms', until: '2026-12-10T12:00:00.000Z', permanent: false },
    ];
    expect(statusLines(account({ status: { bans, hold: null, frozen: false, lien: false } }) as never)).toEqual([
      'Trade ban, until 2026-12-03 12:00 UTC: Abuse of other traders',
      'Suspension, until 2026-12-10 12:00 UTC: Breaking the Terms of Service',
    ]);
  });
  it('the activity log words each tier', () => {
    const actor = { kind: 'staff', role: 'senior', id: 's-1', name: 'sarah.v' } as const;
    const at = '2026-11-26T12:00:00.000Z';
    const row = (action: string, permanent: boolean) => ({ id: 1, at, actor, tradeCode: null, action, detail: { accountId: ACCT, permanent } });
    expect(describeLog(row('account.trade-banned', false) as never)).toBe('Placed a trade ban on an account, for a set time');
    expect(describeLog(row('account.site-banned', false) as never)).toBe('Suspended an account for a set time');
    expect(describeLog(row('account.site-banned', true) as never)).toBe('Placed a lifetime ban on an account');
  });
});

describe('the activity log', () => {
  it('words a lookup, by the account found or none', () => {
    const actor = { kind: 'staff', role: 'senior', id: 's-1', name: 'sarah.v' } as const;
    expect(describeLog({ action: 'account.looked-up', detail: { by: 'code', accountId: ACCT }, actor }, { [ACCT]: 'harbor_lin' })).toBe('Looked up harbor_lin by trade code');
    expect(describeLog({ action: 'account.looked-up', detail: { by: 'name', found: 0 }, actor })).toBe('Looked up an account by display name; none matched');
  });
});

describe('the Accounts page (spec 6.6)', () => {
  it('is in the menu of the owner and senior moderators only; a moderator who opens it sees nothing for their role', async () => {
    fakeApi({ 'GET /staff/v1/me': { body: SENIOR } });
    await open('/accounts');
    expect(document.querySelector('[data-nav="accounts"]')?.textContent).toBe('Accounts');
    expect(document.querySelector('[data-screen="accounts"]')).not.toBeNull();
    cleanup();
  });

  it('a moderator has no Accounts item, and the page is not served at /accounts', async () => {
    const api = fakeApi({ 'GET /staff/v1/me': { body: MOD } });
    await open('/accounts');
    expect(document.querySelector('[data-nav="accounts"]')).toBeNull();
    expect(document.querySelector('[data-screen="accounts"]')).toBeNull();
    expect(part('nothing-for-role')).not.toBeNull();
    expect(api.calls.some((c) => c.path.startsWith('/staff/v1/accounts'))).toBe(false);
  });

  it('owner 26 Nov 2026: a senior moderator without the Ban box sees the history but no ban button', async () => {
    fakeApi({
      'GET /staff/v1/me': { body: { ...SENIOR, grants: [] } },
      'GET /staff/v1/accounts/lookup': { body: { accounts: [account()] } },
      'GET /staff/v1/accounts/:id/bans': { body: bans() },
    });
    await open('/accounts');
    await lookUp('harbor_lin');
    expect(part('account-bans')).not.toBeNull();
    expect(button('Ban harbor_lin')).toBeUndefined();
  });

  it('looks up by name and shows the card: reputation and status; no match says so', async () => {
    const api = fakeApi({
      'GET /staff/v1/me': { body: SENIOR },
      'GET /staff/v1/accounts/lookup': (_b, path) => ({ body: { accounts: path.includes('nobody') ? [] : [account()] } }),
      'GET /staff/v1/accounts/:id/bans': { body: bans() },
    });
    await open('/accounts');
    await lookUp('harbor_lin');
    expect(api.calls.find((c) => c.path.startsWith('/staff/v1/accounts/lookup'))!.path).toBe('/staff/v1/accounts/lookup?q=harbor_lin');
    expect(part('account-reputation')?.textContent).toBe('30 trades · 97% positive · Disputes: 1 won, 2 lost');
    expect(part('account-status')?.textContent).toBe('No ban, hold, freeze or lien.');
    expect(button('Ban harbor_lin')).toBeDefined();
    await lookUp('nobody');
    expect(part('lookup-empty')?.textContent).toContain('"nobody"');
  });

  it('bans: kind, reason and length, then the tap dialog says exactly what happens; the tap binds the ban; the card reads again', async () => {
    let placed: Record<string, unknown> | null = null;
    const api = fakeApi({
      'GET /staff/v1/me': { body: SENIOR },
      'GET /staff/v1/accounts/lookup': () => ({ body: { accounts: [account(placed ? { status: { bans: [{ id: placed.banId, kind: 'trade', reasonCode: 'abuse', until: placed.until, permanent: false }], hold: null, frozen: false, lien: false } } : {})] } }),
      'GET /staff/v1/accounts/:id/bans': { body: bans() },
      ...TAPS,
      'POST /staff/v1/accounts/:id/bans': (b) => {
        placed = b as Record<string, unknown>;
        return { status: 201, body: { id: placed.banId } };
      },
    });
    await open('/accounts');
    await lookUp('harbor_lin');
    await click(button('Ban harbor_lin'));
    const review = button('Review the ban');
    expect(review?.disabled).toBe(true);
    await pick('ban-kind', 'trade');
    await pick('ban-rule', 'abuse');
    // A first offence of a rule that is not lifetime-from-first: lengths only, no Permanent.
    expect(document.querySelector('[data-part="ban-term"] input[value="permanent"]')).toBeNull();
    await pick('ban-term', '7');
    typeInto(field('Staff note'), 'Threatened a buyer in chat');
    expect(review?.disabled).toBe(false);
    const before = Date.now();
    await click(review);
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain("harbor_lin can't post or take offers until");
    expect(dialog.textContent).toContain('Trades already open still finish.');
    expect(dialog.textContent).toContain('"Abuse of other traders"');
    // Backlog 12 Nov §6 (StaffBan): the board's words on the tap button.
    expect(button('Tap security key')).toBeUndefined();
    await click(button('Tap key and ban'));
    const [intent] = tapIntents(api.calls);
    expect(intent).toMatchObject({ kind: 'ban-account', accountId: ACCT, banKind: 'trade', ruleId: 'abuse' });
    const until = Date.parse(intent!.until as string);
    expect(until - before).toBeGreaterThanOrEqual(7 * DAY - 60_000);
    expect(until - before).toBeLessThanOrEqual(7 * DAY + 60_000);
    expect(placed).toEqual({ banId: intent!.banId, kind: 'trade', ruleId: 'abuse', until: intent!.until, note: 'Threatened a buyer in chat', tapId: 'tap-1' });
    expect(part('account-done')?.textContent).toContain('harbor_lin is banned from trading until');
    expect(part('account-status')?.textContent).toContain('Trade ban, until');
    // The trade ban stands, so only a site ban is left to offer.
    await click(button('Ban harbor_lin'));
    expect(document.querySelector('[data-part="ban-kind"] input[value="trade"]')).toBeNull();
    expect(document.querySelector('[data-part="ban-kind"] input[value="site"]')).not.toBeNull();
  });

  it('the third offence is permanent only; a scam can be permanent from the first', async () => {
    fakeApi({
      'GET /staff/v1/me': { body: OWNER },
      'GET /staff/v1/accounts/lookup': { body: { accounts: [account()] } },
      'GET /staff/v1/accounts/:id/bans': { body: bans({ priorOffences: 2 }) },
    });
    await open('/accounts');
    await lookUp('harbor_lin');
    await click(button('Ban harbor_lin'));
    await pick('ban-kind', 'site');
    await pick('ban-rule', 'terms');
    // Board StaffBan, offence third: the length is locked to the "For life" danger box, no chips.
    const life = part('ban-term-lifetime')!;
    expect(life.getAttribute('data-tone')).toBe('danger');
    expect(life.textContent).toBe('For lifeThis is their third offence, so the ban is for life. Only a moderator lifting it ends it.');
    expect(part('ban-term')).toBeNull();
    expect(part('ban-term-end')?.textContent).toBe('Ends never (for life)');
    expect(button('Review the ban')?.disabled).toBe(false);
    cleanup();

    fakeApi({
      'GET /staff/v1/me': { body: OWNER },
      'GET /staff/v1/accounts/lookup': { body: { accounts: [account()] } },
      'GET /staff/v1/accounts/:id/bans': { body: bans() },
    });
    await open('/accounts');
    await lookUp('harbor_lin');
    await click(button('Ban harbor_lin'));
    await pick('ban-kind', 'site');
    await pick('ban-rule', 'scamming');
    expect(document.querySelector('[data-part="ban-term"] input[value="permanent"]')).not.toBeNull();
  });

  it('a ban placed meanwhile is a fault that says so, and nothing else changes', async () => {
    fakeApi({
      'GET /staff/v1/me': { body: SENIOR },
      'GET /staff/v1/accounts/lookup': { body: { accounts: [account()] } },
      'GET /staff/v1/accounts/:id/bans': { body: bans() },
      ...TAPS,
      'POST /staff/v1/accounts/:id/bans': refused(409, 'already-banned'),
    });
    await open('/accounts');
    await lookUp('harbor_lin');
    await click(button('Ban harbor_lin'));
    await pick('ban-kind', 'trade');
    await pick('ban-rule', 'abuse');
    await pick('ban-term', '1');
    await click(button('Review the ban'));
    await click(button('Tap key and ban'));
    expect(part('account-fault')?.textContent).toBe('harbor_lin already has a trade ban in force. The list is up to date now.');
  });

  it('lifts a ban in force with a lift-ban tap, after saying what happens', async () => {
    const active = { id: BAN, kind: 'site', ruleId: 'abuse', reasonCode: 'abuse', until: null, permanent: true, note: 'Doxxed a seller', createdAt: '2026-11-20T10:00:00.000Z', endedAt: null, liftedAt: null, active: true };
    const api = fakeApi({
      'GET /staff/v1/me': { body: SENIOR },
      'GET /staff/v1/accounts/lookup': { body: { accounts: [account({ status: { bans: [{ id: BAN, kind: 'site', reasonCode: 'abuse', until: null, permanent: true }], hold: null, frozen: false, lien: false } })] } },
      'GET /staff/v1/accounts/:id/bans': { body: bans({ priorOffences: 1, bans: [active] }) },
      ...TAPS,
      'POST /staff/v1/accounts/:id/bans/:banId/lift': { body: { ...active, active: false, liftedAt: new Date().toISOString() } },
    });
    await open('/accounts');
    await lookUp('harbor_lin');
    // Board StaffBan, state placed: the ban in force, not a row of the earlier bans.
    expect(part('ban-in-force')?.textContent).toContain('Lifetime ban in force');
    expect(part('ban-in-force')?.textContent).toContain('Doxxed a seller');
    expect(part('ban-in-force-end')?.textContent).toBe('Permanent');
    expect(part('ban-history')).toBeNull();
    await click(button('Lift this lifetime ban'));
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('The lifetime ban on harbor_lin ends now');
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('their names and keys come off the ban list');
    expect(button('Tap security key')).toBeUndefined();
    await click(button('Tap key and lift ban'));
    expect(tapIntents(api.calls)).toEqual([{ kind: 'lift-ban', accountId: ACCT, banId: BAN }]);
    expect(api.calls.find((c) => c.path.endsWith('/lift'))).toMatchObject({ path: `/staff/v1/accounts/${ACCT}/bans/${BAN}/lift`, body: { tapId: 'tap-1' } });
  });

  it('extends a hold after a confirm sheet; ends it, optionally saying staff reached them on secure Jabber', async () => {
    const holdEnd = new Date(Date.now() + DAY).toISOString();
    const api = fakeApi({
      'GET /staff/v1/me': { body: SENIOR },
      'GET /staff/v1/accounts/lookup': { body: { accounts: [account({ status: { bans: [], hold: { until: holdEnd, reason: 'recovery-code' }, frozen: false, lien: false } })] } },
      'GET /staff/v1/accounts/:id/bans': { body: bans() },
      'POST /staff/v1/accounts/:id/hold/extend': (b) => ({ body: { holdUntil: (b as { until: string }).until } }),
      'POST /staff/v1/accounts/:id/hold/end': { status: 204 },
    });
    await open('/accounts');
    await lookUp('harbor_lin');
    await click(button('Extend the hold'));
    const want = new Date(Date.parse(holdEnd) + 3 * DAY).toISOString();
    await pick('hold-days', want);
    await click(button('Review the extension'));
    expect(part('account-confirm')?.textContent).toContain("can't trade or change their security");
    expect(api.calls.some((c) => c.path.endsWith('/hold/extend'))).toBe(false);
    await click(button('Extend the hold', part('account-confirm')!));
    expect(api.calls.find((c) => c.path.endsWith('/hold/extend'))?.body).toEqual({ until: want });

    await click(button('End the hold'));
    expect(part('account-confirm')?.textContent).toContain('dropped, not applied');
    await tick(document.querySelector('[data-part="hold-jabber"]'));
    await click(button('End the hold', part('account-confirm')!));
    expect(api.calls.find((c) => c.path.endsWith('/hold/end'))?.body).toEqual({ via: 'secure-jabber' });
  });
});

describe('ModCase: Account actions', () => {
  const trader = (name: string) => ({ displayName: name, completedTrades: 30, online: false, lastSeenAt: null, typicalMinutes: null, positivePct: 100, badges: [], stage: 'graduated', tradedOverXmr: null, imported: [] });
  const kase = () => ({
    code: CODE, incidentId: 'D-7RWD', seq: 1, status: 'open', round: 1, openedBy: 'buyer', reason: 'paid', note: '',
    afterRefund: false, openedAt: new Date(Date.now() - 2 * H).toISOString(), replyDueAt: new Date(Date.now() + 2 * H).toISOString(),
    rulingDueAt: new Date(Date.now() + 46 * H).toISOString(), firstReplyAt: null, usd: '330.00', overLimit: false, limitUsd: 1000,
    assignee: 'dmitri_k', assignedToYou: false, proposedByYou: false, taken: null, mayWork: true, moderator: null,
    traders: { buyer: trader('harbor_lin'), seller: trader('quietfox') },
    escrow: { state: 'escrow-secured', amountAtomic: '1000000000000', methodId: 'ZELLE', methodName: 'Zelle', currency: 'USD', centsPerXmr: '33000', fiatCents: '33000', confirmations: 10, takenAt: new Date(Date.now() - 3 * H).toISOString() },
    ruling: { proposal: null, sentBack: null, draft: null, round1: null, publishedAt: null, appealEndsAt: null, appeal: null, complyBy: null },
    freezes: { buyer: false, seller: false },
  });

  it('a senior moderator opens both accounts by the case code (only when asked); each card offers the ban', async () => {
    const api = fakeApi({
      'GET /staff/v1/me': { body: SENIOR },
      [`GET /staff/v1/disputes/${CODE}`]: { body: kase() },
      'GET /staff/v1/accounts/lookup': {
        body: { accounts: [account({ matchedBy: 'code', side: 'seller', accountId: SELLER, displayName: 'quietfox' }), account({ matchedBy: 'code', side: 'buyer' })] },
      },
      'GET /staff/v1/accounts/:id/bans': { body: bans() },
    });
    await open(`/disputes/${CODE}`);
    const card = part('account-actions')!;
    expect(card).not.toBeNull();
    expect(api.calls.some((c) => c.path.startsWith('/staff/v1/accounts/lookup'))).toBe(false);
    expect(part('ruling')).toBeNull();
    await click(button('Show both accounts', card));
    expect(api.calls.find((c) => c.path.startsWith('/staff/v1/accounts/lookup'))!.path).toBe(`/staff/v1/accounts/lookup?q=${CODE}`);
    const cards = [...card.querySelectorAll('[data-part="account-card"]')];
    expect(cards.map((c) => c.querySelector('.x2f-staff-eyebrow')?.textContent)).toEqual(['Buyer', 'Seller']);
    expect(button('Ban harbor_lin', card)).toBeDefined();
    expect(button('Ban quietfox', card)).toBeDefined();
  });

  it('a moderator sees no Account actions card and never looks accounts up', async () => {
    const api = fakeApi({ 'GET /staff/v1/me': { body: MOD }, [`GET /staff/v1/disputes/${CODE}`]: { body: { ...kase(), assignedToYou: true } } });
    await open(`/disputes/${CODE}`);
    expect(document.querySelector('[data-screen="mod-case"]')).not.toBeNull();
    expect(part('account-actions')).toBeNull();
    expect(api.calls.some((c) => c.path.startsWith('/staff/v1/accounts'))).toBe(false);
  });

  it('the ruling form no longer says bans come later', async () => {
    fakeApi({ 'GET /staff/v1/me': { body: MOD }, [`GET /staff/v1/disputes/${CODE}`]: { body: { ...kase(), assignedToYou: true } } });
    await open(`/disputes/${CODE}`);
    expect(part('ruling')?.textContent).not.toContain('bans come later');
    expect(part('ruling')?.textContent).toContain('a senior moderator or the owner bans in Account actions');
  });
});

describe('StaffList: Reset this member\'s security (owner, D-032)', () => {
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  const MEMBERS = () => [
    { accountId: 'o-1', inviteId: null, displayName: 'lumen.k', role: 'owner', status: 'active', grants: [], hours: 'any', joinedAt: '2026-08-01T00:00:00Z', lastActiveAt: ago(20_000), openCases: 0, expiresAt: null, missingMethods: [] },
    { accountId: 'm-1', inviteId: null, displayName: 'dmitri_k', role: 'mod', status: 'active', grants: [], hours: 'any', joinedAt: '2026-10-02T00:00:00Z', lastActiveAt: ago(H), openCases: 17, expiresAt: null, missingMethods: [] },
  ];
  const row = (name: string) => [...document.querySelectorAll('table[aria-label="Staff"] tbody tr')].find((tr) => tr.querySelector('td')?.textContent === name)!;

  it('a strong confirm: what happens, the username typed, then a reset-staff-security tap bound to the link; the link shows once', async () => {
    const api = fakeApi({
      'GET /staff/v1/me': { body: OWNER },
      'GET /staff/v1/members': { body: { members: MEMBERS() } },
      ...TAPS,
      'POST /staff/v1/members/:id/reset-security': (b) => ({ status: 201, body: { inviteId: (b as { inviteId: string }).inviteId, link: 'https://staff.x2f.test/invite/TOKEN', expiresAt: (b as { expiresAt: string }).expiresAt } }),
    });
    await open('/staff');
    await click(button('Change', row('dmitri_k')));
    await click(button("Reset this member's security"));
    const sheet = part('reset-confirm')!;
    expect(sheet.textContent).toContain('is deleted');
    expect(sheet.textContent).toContain('every session of theirs ends now');
    expect(sheet.textContent).toContain('Their open cases go back to the queue.');
    expect(sheet.textContent).toContain('works for 24 hours');
    const go = button('Reset their security', sheet)!;
    expect(go.disabled).toBe(true);
    typeInto(field('Type dmitri_k to confirm', sheet), 'dmitri');
    await settle();
    expect(go.disabled).toBe(true);
    typeInto(field('Type dmitri_k to confirm', sheet), 'dmitri_k');
    await settle();
    expect(go.disabled).toBe(false);
    await click(go);
    expect(api.calls.some((c) => c.path.endsWith('/reset-security'))).toBe(false);
    // Board StaffList (docs/design-12nov/backlog.md section 3): the danger confirm's words and its one-tap button.
    const dialog = document.querySelector('[data-part="key-tap"]')!.closest('[role="dialog"]') ?? document.body;
    expect(dialog.textContent).toContain("Reset dmitri_k's security?");
    expect(document.querySelector('[data-part="key-tap"] p')?.textContent).toBe(
      "Do this only after you've checked it's really them, for example on a call. Their passkeys, security keys, PGP keys and known devices stop working at once, and they're logged out everywhere. Their open cases go back to the queue. Their names, role, login hours and signed Terms stay.",
    );
    expect(button('Tap security key')).toBeUndefined();
    expect(button('Cancel', document.querySelector('[data-part="key-tap"]')!)).toBeDefined();
    await click(button('Tap key and reset'));
    const [intent] = tapIntents(api.calls);
    const call = api.calls.find((c) => c.path.endsWith('/reset-security'))!;
    const body = call.body as { inviteId: string; token: string; expiresAt: string; tapId: string };
    expect(call.path).toBe('/staff/v1/members/m-1/reset-security');
    expect(intent).toEqual({ kind: 'reset-staff-security', accountId: 'm-1', inviteId: body.inviteId, tokenHash: inviteTokenHash(body.token), expiresAt: body.expiresAt });
    expect(body.tapId).toBe('tap-1');
    expect(Date.parse(body.expiresAt) - Date.now()).toBeLessThanOrEqual(24 * H);
    expect((document.querySelector('input[aria-label="Security reset link"]') as HTMLInputElement).value).toBe('https://staff.x2f.test/invite/TOKEN');
    // Board StaffList: the reset link panel's title, line and "See the reset page" (a new tab, so the link stays shown).
    const panel = document.querySelector('[data-part="reset-link"]')!;
    expect(panel.classList.contains('x2f-staff-reset-panel')).toBe(true);
    expect(panel.querySelector('h2')?.textContent).toBe('Reset link for dmitri_k');
    expect(panel.querySelector('p')?.textContent).toBe('Their old keys are gone. Send them this link privately. It works once and ends in 24 h. They add new keys, then log in as before.');
    const see = [...panel.querySelectorAll('a')].find((a) => a.textContent === 'See the reset page')!;
    expect(see.getAttribute('href')).toBe('https://staff.x2f.test/invite/TOKEN');
    expect(see.getAttribute('target')).toBe('_blank');
    expect(button('Copy link', panel)).toBeDefined();
  });

  it('a non-owner never sees the button (the page is the owner\'s; the API refuses anyone else)', async () => {
    // The Change sheet as rendered for a role other than the owner: StaffList reads the role from the shell.
    fakeApi({ 'GET /staff/v1/me': { body: { ...SENIOR, nav: [...NAV.senior, 'staff'] } }, 'GET /staff/v1/members': { body: { members: MEMBERS() } } });
    await open('/staff');
    await click(button('Change', row('dmitri_k')));
    expect(part('member-edit')).not.toBeNull();
    expect(button("Reset this member's security")).toBeUndefined();
  });
});
