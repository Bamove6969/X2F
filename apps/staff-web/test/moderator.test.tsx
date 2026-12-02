// @vitest-environment happy-dom
// Plan 4 Task 18: the moderator pages, ModQueue and ModCase (boards ModQueue and ModCase), over a
// fake staff API. What each role sees follows the staff route matrix (apps/api/test/staff/routes.ts):
// disputes.handle for owner, senior and mod; rulings.approve for owner and senior only.
import { createHash } from 'node:crypto';
import { NAV } from '@x2f/staff';
import { act } from 'react';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App.js';
import { decidesProposal } from '../src/screens/ModCase.js';
import { ageChoices, hhmm, olderThan, oldestWaiting, VIDEO_RULE_LINE, videoEvidenceReady } from '../src/screens/modModel.js';
import { button, click, fakeApi, field, refused, render, settle, typeInto } from './helpers.js';
import { honestTapStart } from './helpers.js';

const webauthn = vi.hoisted(() => ({ startAuthentication: vi.fn(), startRegistration: vi.fn() }));
vi.mock('@simplewebauthn/browser', () => webauthn);

const H = 3_600_000;
const ends = () => new Date(Date.now() + 3600_000).toISOString();
const MOD = { tradeTag: 'dmitri_k', role: 'mod', nav: NAV.mod, sessionEndsAt: ends() };
const SENIOR = { tradeTag: 'sarah.v', role: 'senior', nav: NAV.senior, sessionEndsAt: ends() };
const OWNER = { tradeTag: 'lumen.k', role: 'owner', nav: NAV.owner, sessionEndsAt: ends() };
const HELPER = { tradeTag: 'help.desk', role: 'helper', nav: NAV.helper, sessionEndsAt: ends() };

const CODE = '7RWD3MXEKQ84HN2T';
const REASON = 'The bank statement shows the Zelle payment arrived on time and in full.';

const row = (o: Record<string, unknown> = {}) => ({
  code: CODE, incidentId: 'D-7RWD', status: 'open', round: 1, xmr: '4000000000000', usd: '1320.00', method: 'ZELLE', methodName: 'Zelle', openedBy: 'buyer',
  waitingMs: 2 * H, replyDueAt: new Date(Date.now() + 2 * H).toISOString(), rulingDueAt: new Date(Date.now() + 46 * H).toISOString(),
  deadlineTone: 'due', approval: 'needs-second', assignee: null, mine: false, ...o,
});

const QUEUE = {
  settings: { firstResponseH: 4, largeTradeLimitUsd: 1000 },
  counts: { open: 4, overdue: 1, unassigned: 2, needApproval: 1 },
  rows: [
    row({ code: 'M3TB9HQZ6WCR1FXA', usd: '693.00', approval: 'not-needed', deadlineTone: 'overdue', waitingMs: 5 * H, assignee: 'dmitri_k', mine: true }),
    row(),
    row({ code: 'K7M29QXA4FTR8WPN', usd: '412.50', approval: 'not-needed', deadlineTone: 'replied', assignee: 'sarah.v' }),
    row({ code: 'B8NE4YJW2PVK7DSG', status: 'awaiting-approval', usd: '2145.00', approval: { waitingFor: 'second-approval', proposedBy: 'sarah.v' }, assignee: 'sarah.v', deadlineTone: 'replied' }),
    row({ code: 'A9PE4YJW2PVK7DSZ', status: 'appealed', round: 2, usd: '50.00', approval: 'not-needed' }),
  ],
};

const trader = (name: string, trades: number, pct: number | null) => ({
  tradeTag: name, completedTrades: trades, online: false, lastSeenAt: null, typicalMinutes: null, positivePct: pct, badges: [], stage: 'graduated', tradedOverXmr: null, imported: [],
});

const kase = (o: Record<string, unknown> = {}, ruling: Record<string, unknown> = {}) => ({
  code: CODE, incidentId: 'D-7RWD', seq: 1, status: 'open', round: 1, openedBy: 'buyer', reason: 'paid', note: 'Paid by Zelle at 08:51.',
  afterRefund: false, openedAt: new Date(Date.now() - 2 * H).toISOString(), replyDueAt: new Date(Date.now() + 2 * H).toISOString(),
  rulingDueAt: new Date(Date.now() + 46 * H).toISOString(), firstReplyAt: null, usd: '1320.00', overLimit: true, limitUsd: 1000,
  assignee: 'dmitri_k', assignedToYou: true, proposedByYou: false, taken: null, mayWork: true, moderator: null,
  traders: { buyer: trader('harbor_lin', 31, 100), seller: trader('quietfox', 145, 97) },
  escrow: { state: 'escrow-secured', amountAtomic: '4000000000000', methodId: 'ZELLE', methodName: 'Zelle', currency: 'USD', centsPerXmr: '33000', fiatCents: '132000', confirmations: 10, takenAt: new Date(Date.now() - 3 * H).toISOString() },
  ruling: { proposal: null, sentBack: null, draft: null, round1: null, publishedAt: null, appealEndsAt: null, appeal: null, complyBy: null, ...ruling },
  freezes: { buyer: false, seller: false },
  ...o,
});

async function open(path: string) {
  render(
    <MemoryRouter initialEntries={[path]}>
      <App />
    </MemoryRouter>,
  );
  await settle();
}

const screen = () => document.querySelector('[data-screen]')?.getAttribute('data-screen');
const part = (p: string) => document.querySelector(`[data-part="${p}"]`);
const text = (p: string) => part(p)?.textContent ?? '';
const rows = () => [...document.querySelectorAll('table[aria-label="Disputes"] tbody tr')];
const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

beforeEach(() => {
  webauthn.startAuthentication.mockReset().mockResolvedValue({ id: 'cred', response: {} });
});

describe('ModQueue (board ModQueue)', () => {
  it('shows the reply-time header, Take next case, the four tiles, the filter chips with counts, the rows and the limit footer', async () => {
    fakeApi({ 'GET /staff/v1/me': { body: MOD }, 'GET /staff/v1/disputes': { body: QUEUE } });
    await open('/disputes');
    expect(screen()).toBe('mod-queue');
    expect(text('queue-lead')).toContain('A moderator must reply within 4 hours of a dispute opening.');
    expect(button('Take next case')).toBeDefined();
    const tiles = [...document.querySelectorAll('[data-part="queue-counts"] li')].map((li) => li.textContent);
    expect(tiles).toEqual(['4Open', '1Overdue', '2Unassigned', '1Need a second approval']);
    const chips = [...document.querySelectorAll('[data-part="queue-filters"] button')].map((b) => b.textContent);
    expect(chips).toEqual(['All open (5)', 'Assigned to you (1)', 'Unassigned (2)', 'Needs approval (1)']);
    expect(rows()).toHaveLength(5);
    const bar = rows()[1]!.querySelector('[role="progressbar"]');
    expect(bar?.getAttribute('aria-label')).toBe('Time used of the 4-hour reply deadline');
    expect(bar?.getAttribute('aria-valuenow')).toBe('50');
    expect(rows()[0]!.textContent).toContain('Overdue by');
    expect(rows()[0]!.textContent).toContain('You');
    expect(rows()[1]!.textContent).toContain('Needs second approval');
    expect(rows()[1]!.textContent).toContain('Unassigned');
    expect(rows()[1]!.textContent).toContain('$1,320.00');
    expect(rows()[1]!.textContent).toContain('4.00 XMR');
    expect(rows()[1]!.textContent).toContain('Zelle');
    expect(rows()[1]!.textContent).not.toContain('ZELLE');
    expect(rows()[2]!.textContent).toContain('Not needed');
    expect(rows()[2]!.textContent).toContain('sarah.v');
    expect(rows()[3]!.textContent).toContain('Ruling waiting for a second approval');
    expect(text('queue-foot')).toContain('1,000 USD large-trade limit');
  });

  it('filters by chip; Take and Open case; a moderator is never offered an appeal to take', async () => {
    const api = fakeApi({
      'GET /staff/v1/me': { body: MOD },
      'GET /staff/v1/disputes': { body: QUEUE },
      [`POST /staff/v1/disputes/:code/take`]: { body: { code: CODE } },
    });
    await open('/disputes');
    await click(button('Unassigned (2)'));
    expect(rows().map((r) => r.querySelector('[data-part="queue-code"]')?.textContent)).toEqual(['7RWD-3MXE-KQ84-HN2T', 'A9PE-4YJW-2PVK-7DSZ']);
    // The appeal (round 2) row has no Take for a moderator (only a senior or the owner takes an appeal).
    expect(button('Take', rows()[1]!)).toBeUndefined();
    expect(rows()[1]!.querySelector('a')?.textContent).toBe('Open case');
    await click(button('Take', rows()[0]!));
    expect(api.calls.some((c) => c.method === 'POST' && c.path === `/staff/v1/disputes/${CODE}/take`)).toBe(true);
    await click(button('Needs approval (1)'));
    expect(rows()).toHaveLength(1);
  });

  it('a senior is offered the appeal to take', async () => {
    fakeApi({ 'GET /staff/v1/me': { body: SENIOR }, 'GET /staff/v1/disputes': { body: QUEUE } });
    await open('/disputes');
    expect(button('Take', rows()[4]!)).toBeDefined();
  });

  it('Take next case opens the case it took, or says there is none', async () => {
    const api = fakeApi({
      'GET /staff/v1/me': { body: MOD },
      'GET /staff/v1/disputes': { body: QUEUE },
      'POST /staff/v1/disputes/next': { body: { code: CODE } },
      'GET /staff/v1/disputes/:code': { body: kase() },
    });
    await open('/disputes');
    await click(button('Take next case'));
    expect(screen()).toBe('mod-case');
    api.set('POST /staff/v1/disputes/next', { body: { code: null } });
    await open('/disputes');
    await click(button('Take next case', document.querySelectorAll('[data-screen="mod-queue"]')[0]!));
    expect(text('queue-fault')).toContain('No case is free to take right now.');
  });

  it('the Disputes page uses the role the shell read: a second /me answer that fails never leaves it loading (review I3)', async () => {
    let n = 0;
    const api = fakeApi({
      'GET /staff/v1/me': () => (++n === 1 ? { body: MOD } : { status: 500, body: { error: 'internal' } }),
      'GET /staff/v1/disputes': { body: QUEUE },
    });
    await open('/disputes');
    expect(screen()).toBe('mod-queue');
    expect(api.calls.filter((c) => c.path === '/staff/v1/me')).toHaveLength(1);
  });

  it('a helper has no Disputes page', async () => {
    const api = fakeApi({ 'GET /staff/v1/me': { body: HELPER } });
    await open('/disputes');
    expect(screen()).toBeUndefined();
    expect(part('nothing-for-role')).not.toBeNull();
    expect(api.calls.some((c) => c.path.startsWith('/staff/v1/disputes'))).toBe(false);
  });
});

describe('ModQueue: status and age filters, the count badge and the oldest-waiting timer (mod polish)', () => {
  const choose = async (el: Element | null, v: string) => {
    const sel = el as HTMLSelectElement;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(sel, v);
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await settle();
  };
  const codes = () => rows().map((r) => r.querySelector('[data-part="queue-code"]')?.textContent);

  it('names the case that has waited longest for its first reply, against the first-reply setting', async () => {
    fakeApi({ 'GET /staff/v1/me': { body: MOD }, 'GET /staff/v1/disputes': { body: QUEUE } });
    await open('/disputes');
    // The overdue row (5 h, past the 4-hour setting) is the oldest of those not yet replied to.
    expect(text('queue-oldest')).toMatch(/^Oldest waiting for a first reply: M3TB-9HQZ-6WCR-1FXA, waiting 5 h( \d+ min)?\. Overdue by /);
    expect(part('queue-oldest-code')?.getAttribute('href')).toBe('/disputes/M3TB9HQZ6WCR1FXA');
    expect(text('queue-badge')).toBe('5 of 5');
  });

  it('the timer says overdue once the reply deadline has passed, and every case replied to says so', async () => {
    const late = row({ code: 'M3TB9HQZ6WCR1FXA', deadlineTone: 'overdue', waitingMs: 5 * H, replyDueAt: new Date(Date.now() - H).toISOString() });
    fakeApi({ 'GET /staff/v1/me': { body: MOD }, 'GET /staff/v1/disputes': { body: { ...QUEUE, rows: [late, row({ code: 'K7M29QXA4FTR8WPN', deadlineTone: 'replied' })] } } });
    await open('/disputes');
    expect(text('queue-oldest')).toMatch(/Overdue by 1 h/);
    expect(part('queue-oldest')?.getAttribute('data-tone')).toBe('overdue');
    document.body.innerHTML = '';
    fakeApi({ 'GET /staff/v1/me': { body: MOD }, 'GET /staff/v1/disputes': { body: { ...QUEUE, rows: [row({ deadlineTone: 'replied' })] } } });
    await open('/disputes');
    expect(text('queue-oldest')).toBe('Every open case has had its first reply.');
  });

  it('filters by status and by age, with the chips and the badge counting what the filters leave', async () => {
    fakeApi({ 'GET /staff/v1/me': { body: SENIOR }, 'GET /staff/v1/disputes': { body: QUEUE } });
    await open('/disputes');
    const status = part('queue-status');
    expect([...(status as HTMLSelectElement).options].map((o) => o.textContent)).toEqual(['Any status', 'Open', 'Waiting for approval', 'Appealed']);
    await choose(status, 'appealed');
    expect(codes()).toEqual(['A9PE-4YJW-2PVK-7DSZ']);
    expect(text('queue-badge')).toBe('1 of 5');
    await choose(status, 'open');
    expect(codes()).toEqual(['M3TB-9HQZ-6WCR-1FXA', '7RWD-3MXE-KQ84-HN2T', 'K7M2-9QXA-4FTR-8WPN']);
    const age = part('queue-age');
    expect([...(age as HTMLSelectElement).options].map((o) => o.textContent)).toEqual([
      'Any wait', 'Waiting over 1 hour', 'Waiting over 4 hours (the first-reply time)', 'Waiting over 24 hours',
    ]);
    await choose(age, 'reply');
    expect(codes()).toEqual(['M3TB-9HQZ-6WCR-1FXA']);
    expect([...document.querySelectorAll('[data-part="queue-filters"] button')].map((b) => b.textContent)).toEqual([
      'All open (1)', 'Assigned to you (1)', 'Unassigned (0)', 'Needs approval (0)',
    ]);
    await choose(age, '24h');
    expect(codes()).toEqual([undefined]);
    expect(rows()[0]!.textContent).toBe('Nothing here right now.');
    expect(text('queue-badge')).toBe('0 of 5');
    await choose(status, '');
    await choose(age, 'any');
    expect(rows()).toHaveLength(5);
  });

  it('the age choices and the oldest row, as pure rules', () => {
    expect(ageChoices(1).map(([k]) => k)).toEqual(['any', '1h', '24h']);
    expect(ageChoices(24).map(([k]) => k)).toEqual(['any', '1h', '24h']);
    expect(ageChoices(8).map(([k]) => k)).toEqual(['any', '1h', 'reply', '24h']);
    expect(olderThan('1h', H, 4)).toBe(false);
    expect(olderThan('1h', H + 1, 4)).toBe(true);
    expect(olderThan('reply', 4 * H + 1, 4)).toBe(true);
    expect(olderThan('any', 0, 4)).toBe(true);
    const due = (code: string, waitingMs: number, dueIn: number, tone: 'due' | 'overdue' | 'replied' = 'due') => ({ code, waitingMs, deadlineTone: tone, replyDueAt: new Date(1e12 + dueIn).toISOString() });
    expect(oldestWaiting([due('A', 9 * H, 0, 'replied'), due('B', H, 0)])?.code).toBe('B');
    expect(oldestWaiting([due('B', H, 5), due('A', H, 5)])?.code).toBe('A');
    expect(oldestWaiting([due('B', H, 5), due('C', H, 1)])?.code).toBe('C');
    expect(oldestWaiting([due('A', 9 * H, 0, 'replied')])).toBeNull();
  });
});

describe('ModCase (board ModCase)', () => {
  it('shows the header line, deadline chips, traders, proof and escrow cards; the full chat is never fetched', async () => {
    const api = fakeApi({ 'GET /staff/v1/me': { body: MOD }, 'GET /staff/v1/disputes/:code': { body: kase() } });
    await open(`/disputes/${CODE}`);
    expect(screen()).toBe('mod-case');
    expect(document.querySelector('h1')?.textContent).toBe('7RWD-3MXE-KQ84-HN2T');
    // The catalog's name (data/payment-methods.json, through the staff API), never the raw id.
    expect(text('case-line')).toContain('Zelle · 4.00 XMR for $1,320.00 at $330.00 / XMR · opened by the buyer');
    expect(text('case-line')).not.toContain('ZELLE');
    expect(text('case-line')).toContain("paid, but the seller hasn't released");
    const chips = text('case-chips');
    expect(chips).toContain('First reply due in');
    expect(chips).toContain('Above the 1,000 USD limit');
    expect(chips).toContain('Assigned to you');
    expect(text('traders')).toContain('harbor_lin');
    expect(text('traders')).toContain('31 trades · 100% positive');
    expect(text('traders')).toContain('145 trades · 97% positive');
    expect(text('escrow')).toContain('4.000000 XMR locked');
    expect(text('escrow')).toContain('10 confirmations');
    expect(button('Request unblurred proof from harbor_lin')).toBeDefined();
    // Plan 5 Task 16, P5-A36 (b) (lead default): what the moderator looks for on the proof, from the
    // case's own figures, and no automatic check (no OCR on the staff origin).
    expect(text('proof-look-for')).toBe('Look for a $1,320.00 payment with the note 7RWD-3MXE-KQ84-HN2T.');
    expect(text('proof')).not.toMatch(/the right amount|We checked/);
    // Design build task 9: the chat opens only on a confirmed device (this test browser keeps no device
    // key: no IndexedDB), and nothing asks for it until the moderator opens it.
    const chat = part('chat')!;
    expect(button('Open the full chat', chat)?.disabled).toBe(true);
    expect(api.calls.filter((c) => /\/chat\b/.test(c.path))).toEqual([]);
    expect(text('message')).toContain('Open the full chat on this device to write to both traders.');
  });

  it('the ruling: two outcomes, the 40-character hint, "Send ruling for approval" above the limit; the tap binds exactly this ruling', async () => {
    const api = fakeApi({
      'GET /staff/v1/me': { body: MOD },
      'GET /staff/v1/disputes/:code': { body: kase() },
      'POST /staff/v1/taps/start': honestTapStart('tap-1'),
      'POST /staff/v1/taps/:id/finish': { body: { tapId: 'tap-1' } },
      'POST /staff/v1/disputes/:code/rulings': { body: { code: CODE, ruling: { proposal: null, sentBack: null } } },
    });
    await open(`/disputes/${CODE}`);
    const panel = part('ruling')!;
    expect(panel.querySelectorAll('[data-part="ruling-outcome"] input[type="radio"]')).toHaveLength(2);
    expect(panel.textContent).toContain('Release to buyer');
    expect(panel.textContent).toContain('Refund to seller');
    const send = button('Send ruling for approval', panel)!;
    expect(send.disabled).toBe(true);
    typeInto(field('Reason (required, both traders see it)'), 'Too short.');
    await settle();
    expect(text('reason-hint')).toBe('At least 40 characters. 10 so far.');
    await click(panel.querySelector('input[value="release-to-buyer"]'));
    // Owner rule 28 Nov: the moderator says what evidence they saw.
    await click(panel.querySelector('input[value="video"]'));
    typeInto(field('Reason (required, both traders see it)'), REASON);
    typeInto(field('Evidence'), 'Bank statement line 08:51\n\nZelle confirmation');
    await settle();
    expect(send.disabled).toBe(false);
    await click(send);
    await click(button('Tap security key or passkey'));
    const start = api.calls.find((c) => c.path === '/staff/v1/taps/start')!;
    const post = api.calls.find((c) => c.method === 'POST' && c.path === `/staff/v1/disputes/${CODE}/rulings`)!;
    expect(start.body).toEqual({
      kind: 'ruling', step: 'propose', rulingId: (post.body as { rulingId: string }).rulingId, code: CODE, round: 1, outcome: 'release-to-buyer',
      accountAction: { kind: 'none' }, amountAtomic: '4000000000000', reasonSha256: sha(REASON),
      // Review mod-screens M1: the evidence lines as posted, bound by the tap.
      evidenceSha256: sha(JSON.stringify(['Bank statement line 08:51', 'Zelle confirmation'])),
      round1Id: null,
    });
    expect(post.body).toEqual({
      rulingId: (start.body as { rulingId: string }).rulingId, outcome: 'release-to-buyer', accountAction: { kind: 'none' }, reason: REASON,
      evidence: ['Bank statement line 08:51', 'Zelle confirmation'], tapId: 'tap-1',
    });
  });

  it('owner rule 28 Nov: the case says video is the rule; photos only is a clear warning with its own tick, never a hard block', async () => {
    const api = fakeApi({
      'GET /staff/v1/me': { body: MOD },
      'GET /staff/v1/disputes/:code': { body: kase({ overLimit: false }) },
      'POST /staff/v1/taps/start': honestTapStart('tap-1'),
      'POST /staff/v1/taps/:id/finish': { body: { tapId: 'tap-1' } },
      'POST /staff/v1/disputes/:code/rulings': { body: { code: CODE, ruling: { proposal: null, sentBack: null } } },
    });
    await open(`/disputes/${CODE}`);
    expect(text('video-evidence')).toBe(VIDEO_RULE_LINE);
    expect(part('proof')!.contains(part('video-evidence'))).toBe(true);
    const panel = part('ruling')!;
    const send = button('Send ruling', panel)!;
    await click(panel.querySelector('input[value="refund-to-seller"]'));
    typeInto(field('Reason (required, both traders see it)'), REASON);
    await settle();
    // Unanswered: the ruling waits for the moderator to say what they saw.
    expect(send.disabled).toBe(true);
    expect(panel.textContent).toContain('Say what evidence you saw to continue.');
    expect(part('photos-only-warning')).toBeNull();
    // Photos only: the warning, and the send waits for its tick.
    await click(panel.querySelector('input[value="photos-only"]'));
    const warning = part('photos-only-warning')!;
    expect(warning.getAttribute('role')).toBe('alert');
    expect(warning.textContent).toContain('No video evidence');
    expect(warning.textContent).toContain('photos and screenshots can be faked');
    expect(send.disabled).toBe(true);
    expect(panel.textContent).toContain('Tick "Rule on photos only" to continue.');
    await click(panel.querySelector('[data-part="rule-on-photos"]'));
    expect(send.disabled).toBe(false);
    // No evidence at all: no tick asked; video: no warning.
    await click(panel.querySelector('input[value="none"]'));
    expect(part('photos-only-warning')).toBeNull();
    expect(send.disabled).toBe(false);
    await click(panel.querySelector('input[value="video"]'));
    expect(part('photos-only-warning')).toBeNull();
    expect(send.disabled).toBe(false);
    // The answer is the moderator's own check: the ruling and its tap are as before.
    await click(panel.querySelector('input[value="photos-only"]'));
    expect(send.disabled).toBe(false);
    await click(send);
    await click(button('Tap security key or passkey'));
    const post = api.calls.find((c) => c.method === 'POST' && c.path === `/staff/v1/disputes/${CODE}/rulings`)!;
    expect(Object.keys(post.body as object).sort()).toEqual(['accountAction', 'evidence', 'outcome', 'reason', 'rulingId', 'tapId']);
  });

  it('videoEvidenceReady: answered, and photos only only once ticked through', () => {
    expect(videoEvidenceReady(null, false)).toBe(false);
    expect(videoEvidenceReady(null, true)).toBe(false);
    expect(videoEvidenceReady('video', false)).toBe(true);
    expect(videoEvidenceReady('none', false)).toBe(true);
    expect(videoEvidenceReady('photos-only', false)).toBe(false);
    expect(videoEvidenceReady('photos-only', true)).toBe(true);
  });

  it('"Send ruling" below the limit; three outcomes after a refund; the proposer then sees the case waiting', async () => {
    const proposedAt = new Date().toISOString();
    fakeApi({
      'GET /staff/v1/me': { body: MOD },
      'GET /staff/v1/disputes/:code': { body: kase({ overLimit: false, afterRefund: true }) },
    });
    await open(`/disputes/${CODE}`);
    expect(button('Send ruling', part('ruling')!)).toBeDefined();
    expect(part('ruling')!.querySelectorAll('[data-part="ruling-outcome"] input[type="radio"]')).toHaveLength(3);

    fakeApi({
      'GET /staff/v1/me': { body: MOD },
      'GET /staff/v1/disputes/:code': {
        body: kase({ status: 'awaiting-approval', proposedByYou: true }, { proposal: { rulingId: 'r1', reason: REASON, evidence: [], proposer: 'me', proposedAt }, draft: { id: 'r1', outcome: 'refund-to-seller' } }),
      },
    });
    await open(`/disputes/${CODE}`);
    expect(text('ruling-waiting')).toContain(`Waiting for approval from a senior moderator or the owner. Proposed at ${hhmm(proposedAt)} and logged.`);
    expect(part('approve')).toBeNull();
  });

  it('an approver sees the waiting proposal with "Approve ruling" (tapped) and "Send back"', async () => {
    const proposedAt = new Date().toISOString();
    const waiting = kase(
      { status: 'awaiting-approval', assignedToYou: false, assignee: 'dmitri_k' },
      { proposal: { rulingId: 'r1', reason: REASON, evidence: ['Bank statement'], proposer: 'p', proposedAt }, draft: { id: 'r1', outcome: 'refund-to-seller' } },
    );
    const api = fakeApi({
      'GET /staff/v1/me': { body: OWNER },
      'GET /staff/v1/disputes/:code': { body: waiting },
      'POST /staff/v1/taps/start': honestTapStart('tap-2'),
      'POST /staff/v1/taps/:id/finish': { body: { tapId: 'tap-2' } },
      'POST /staff/v1/disputes/:code/rulings/:id/approve': { body: { code: CODE, ruling: { proposal: null, sentBack: null } } },
      'POST /staff/v1/disputes/:code/rulings/:id/send-back': { body: { code: CODE, ruling: { proposal: null, sentBack: null } } },
    });
    await open(`/disputes/${CODE}`);
    const approve = part('approve')!;
    expect(approve.textContent).toContain('Refund to seller');
    expect(approve.textContent).toContain(REASON);
    expect(approve.textContent).toContain('Bank statement');
    expect(part('ruling')).toBeNull();
    await click(approve.querySelector('input[value="video"]'));
    await click(button('Approve ruling', approve));
    await click(button('Tap security key'));
    expect(api.calls.find((c) => c.path === '/staff/v1/taps/start')!.body).toEqual({
      kind: 'ruling', step: 'approve', rulingId: 'r1', code: CODE, round: 1, outcome: 'refund-to-seller', accountAction: { kind: 'none' },
      amountAtomic: '4000000000000', reasonSha256: sha(REASON), evidenceSha256: sha(JSON.stringify(['Bank statement'])), round1Id: null,
    });
    expect(api.calls.find((c) => c.path === `/staff/v1/disputes/${CODE}/rulings/r1/approve`)!.body).toEqual({ tapId: 'tap-2' });

    await click(button('Send back', part('approve')!));
    typeInto(field('Note for the moderator'), 'Look at the bank statement again.');
    await settle();
    await click(button('Send back to the moderator'));
    expect(api.calls.find((c) => c.path === `/staff/v1/disputes/${CODE}/rulings/r1/send-back`)!.body).toEqual({ note: 'Look at the bank statement again.' });
  });

  it('owner rule 28 Nov: a second approver also says what evidence they saw and sees the photos-only warning with its own tick', async () => {
    const waiting = kase(
      { status: 'awaiting-approval', assignedToYou: false, assignee: 'dmitri_k' },
      { proposal: { rulingId: 'r1', reason: REASON, evidence: ['Bank statement'], proposer: 'p', proposedAt: new Date().toISOString() }, draft: { id: 'r1', outcome: 'refund-to-seller' } },
    );
    const api = fakeApi({
      'GET /staff/v1/me': { body: OWNER },
      'GET /staff/v1/disputes/:code': { body: waiting },
      'POST /staff/v1/taps/start': honestTapStart('tap-2'),
      'POST /staff/v1/taps/:id/finish': { body: { tapId: 'tap-2' } },
      'POST /staff/v1/disputes/:code/rulings/:id/approve': { body: { code: CODE, ruling: { proposal: null, sentBack: null } } },
    });
    await open(`/disputes/${CODE}`);
    const approve = part('approve')!;
    const ok = button('Approve ruling', approve)!;
    // Unanswered: Approve ruling waits for the approver to say what they saw; Send back stays available.
    expect(ok.disabled).toBe(true);
    expect(button('Send back', approve)!.disabled).toBe(false);
    expect(approve.textContent).toContain('Say what evidence you saw to continue.');
    expect(part('photos-only-warning')).toBeNull();
    // Photos only: the exact same warning and tick as the propose form.
    await click(approve.querySelector('input[value="photos-only"]'));
    const warning = part('photos-only-warning')!;
    expect(warning.getAttribute('role')).toBe('alert');
    expect(warning.textContent).toContain('No video evidence');
    expect(warning.textContent).toContain('photos and screenshots can be faked');
    expect(warning.querySelector('label.x2f-check [data-part="rule-on-photos"]')).not.toBeNull();
    expect(ok.disabled).toBe(true);
    expect(approve.textContent).toContain('Tick "Rule on photos only" to continue.');
    await click(approve.querySelector('[data-part="rule-on-photos"]'));
    expect(ok.disabled).toBe(false);
    // No evidence or video: no warning, approve stays enabled.
    await click(approve.querySelector('input[value="none"]'));
    expect(part('photos-only-warning')).toBeNull();
    expect(ok.disabled).toBe(false);
    await click(approve.querySelector('input[value="video"]'));
    expect(part('photos-only-warning')).toBeNull();
    expect(ok.disabled).toBe(false);
    // Switching back to photos-only keeps the tick and approves with the same API payload.
    await click(approve.querySelector('input[value="photos-only"]'));
    expect(ok.disabled).toBe(false);
    await click(ok);
    await click(button('Tap security key'));
    expect(api.calls.find((c) => c.path === `/staff/v1/disputes/${CODE}/rulings/r1/approve`)!.body).toEqual({ tapId: 'tap-2' });
  });

  // X3 (re-verify round 3, lead call 12 Nov): each KeyTapDialog caller computes its intent's
  // hashes itself, from what the person typed or sees, and shows names next to ids.
  const dialogText = () => document.querySelector('[data-part="key-tap-intent"]')?.textContent ?? '';
  const dd = (k: string) => [...document.querySelectorAll('[data-part="key-tap-intent"] div')].find((d) => d.querySelector('dt')?.textContent === k)?.querySelector('dd')?.textContent ?? '';

  it('X3 propose: the hashes are of the reason and evidence typed here, and the dialog names what each id is', async () => {
    fakeApi({ 'GET /staff/v1/me': { body: MOD }, 'GET /staff/v1/disputes/:code': { body: kase({ overLimit: false }) } });
    await open(`/disputes/${CODE}`);
    const panel = part('ruling')!;
    await click(panel.querySelector('input[value="refund-to-seller"]'));
    // Owner rule 28 Nov: the moderator says what evidence they saw.
    await click(panel.querySelector('input[value="video"]'));
    typeInto(field('Reason (required, both traders see it)'), REASON);
    typeInto(field('Evidence'), 'One line\nTwo line');
    await settle();
    await click(button('Send ruling', panel));
    expect(dd('reasonSha256')).toContain(sha(REASON));
    expect(dd('reasonSha256')).toContain('the reason above');
    expect(dd('evidenceSha256')).toContain(sha(JSON.stringify(['One line', 'Two line'])));
    expect(dd('evidenceSha256')).toContain('the evidence lines above');
    // X3-1 (disputes-stack review 2026-11-16): the code is labelled from the signed code itself, never the API's incident id.
    expect(dd('code')).toContain(`the trade on this page, ${CODE.replace(/(.{4})(?=.)/g, '$1-')}`);
    expect(dd('code')).not.toContain('D-7RWD');
    expect(dd('outcome')).toContain('Refund to seller');
    expect(dd('amountAtomic')).toContain('4.00 XMR');
    expect(dialogText()).toContain('this ruling');
  });

  it('X3 approve: the hashes are of the reason and evidence shown in the panel, and round 2 names round 1\'s ruling', async () => {
    const waiting = kase(
      { status: 'awaiting-approval', assignedToYou: false, assignee: 'dmitri_k', round: 2 },
      {
        proposal: { rulingId: 'r2', reason: REASON, evidence: ['Shown line'], proposer: 'p', proposedAt: new Date().toISOString() },
        draft: { id: 'r2', outcome: 'refund-to-seller' }, round1: { id: 'r1-round-one', outcome: 'release-to-buyer' },
      },
    );
    const api = fakeApi({ 'GET /staff/v1/me': { body: OWNER }, 'GET /staff/v1/disputes/:code': { body: waiting }, 'POST /staff/v1/taps/start': honestTapStart('tap-9') });
    await open(`/disputes/${CODE}`);
    const approve = part('approve')!;
    expect(approve.textContent).toContain(REASON);
    expect(approve.textContent).toContain('Shown line');
    await click(approve.querySelector('input[value="video"]'));
    await click(button('Approve ruling', approve));
    expect(dd('reasonSha256')).toContain(sha(REASON));
    expect(dd('evidenceSha256')).toContain(sha(JSON.stringify(['Shown line'])));
    expect(dd('round1Id')).toContain('r1-round-one');
    expect(dd('round1Id')).toContain('round 1 ruling (Release to buyer)');
    await click(button('Tap security key'));
    expect(api.calls.find((c) => c.path === '/staff/v1/taps/start')!.body).toMatchObject({ round: 2, round1Id: 'r1-round-one' });
  });

  // X3-1 (a): the page signs the code the API returned only when it is the code in the page's address.
  it('X3-1: a case whose code is not the one in the address is never tapped (propose or approve); a typed form of the same code is', async () => {
    const OTHER = 'K7M29QXA4FTR8WPN';
    const mismatch = 'This case is not the one you opened: its trade code differs from the address. Nothing can be signed here.';
    // Propose: the API answers /disputes/CODE with another trade's case.
    let api = fakeApi({ 'GET /staff/v1/me': { body: MOD }, 'GET /staff/v1/disputes/:code': { body: kase({ code: OTHER, overLimit: false }) }, 'POST /staff/v1/taps/start': honestTapStart('tap-1') });
    await open(`/disputes/${CODE}`);
    expect(document.body.textContent).toContain(mismatch);
    const panel = part('ruling')!;
    await click(panel.querySelector('input[value="refund-to-seller"]'));
    // Owner rule 28 Nov: the moderator says what evidence they saw.
    await click(panel.querySelector('input[value="video"]'));
    typeInto(field('Reason (required, both traders see it)'), REASON);
    await settle();
    await click(button('Send ruling', panel));
    expect(document.querySelector('[data-part="key-tap-intent"]')).toBeNull();
    expect(api.calls.some((c) => c.path === '/staff/v1/taps/start')).toBe(false);
    // Approve: the same for a waiting proposal.
    document.body.innerHTML = '';
    const waiting = kase(
      { code: OTHER, status: 'awaiting-approval', assignedToYou: false, assignee: 'dmitri_k' },
      { proposal: { rulingId: 'r1', reason: REASON, evidence: [], proposer: 'p', proposedAt: new Date().toISOString() }, draft: { id: 'r1', outcome: 'refund-to-seller' } },
    );
    api = fakeApi({ 'GET /staff/v1/me': { body: OWNER }, 'GET /staff/v1/disputes/:code': { body: waiting }, 'POST /staff/v1/taps/start': honestTapStart('tap-2') });
    await open(`/disputes/${CODE}`);
    expect(document.body.textContent).toContain(mismatch);
    await click(part('approve')!.querySelector('input[value="video"]'));
    await click(button('Approve ruling', part('approve')!));
    expect(document.querySelector('[data-part="key-tap-intent"]')).toBeNull();
    expect(api.calls.some((c) => c.path === '/staff/v1/taps/start')).toBe(false);
    // The same code typed in lower case with dashes is the same case: the tap opens.
    document.body.innerHTML = '';
    fakeApi({ 'GET /staff/v1/me': { body: MOD }, 'GET /staff/v1/disputes/:code': { body: kase({ overLimit: false }) } });
    await open(`/disputes/${CODE.toLowerCase().replace(/(.{4})(?=.)/g, '$1-')}`);
    expect(document.body.textContent).not.toContain(mismatch);
    const again = part('ruling')!;
    await click(again.querySelector('input[value="refund-to-seller"]'));
    // Owner rule 28 Nov: the moderator says what evidence they saw.
    await click(again.querySelector('input[value="video"]'));
    typeInto(field('Reason (required, both traders see it)'), REASON);
    await settle();
    await click(button('Send ruling', again));
    expect(document.querySelector('[data-part="key-tap-intent"]')).not.toBeNull();
  });

  it('mod polish, the send-back gate: only a senior moderator or the owner who did not propose it, and in an appeal only one not involved in round 1', () => {
    const c = (o: Record<string, unknown> = {}) => ({ status: 'awaiting-approval' as const, proposedByYou: false, round: 1 as 1 | 2, mayWork: true, ruling: { proposal: { rulingId: 'r1', reason: REASON, evidence: [], proposer: 'p', proposedAt: '' } }, ...o });
    expect(decidesProposal(c(), 'senior')).toBe(true);
    expect(decidesProposal(c(), 'owner')).toBe(true);
    expect(decidesProposal(c(), 'mod')).toBe(false);
    expect(decidesProposal(c(), 'helper')).toBe(false);
    expect(decidesProposal(c({ proposedByYou: true }), 'senior')).toBe(false);
    expect(decidesProposal(c({ proposedByYou: true }), 'owner')).toBe(false);
    expect(decidesProposal(c({ round: 2, mayWork: false }), 'senior')).toBe(false);
    expect(decidesProposal(c({ round: 2, mayWork: true }), 'senior')).toBe(true);
    // Round 1: mayWork (the assignee's tools) does not decide it.
    expect(decidesProposal(c({ mayWork: false }), 'senior')).toBe(true);
    for (const status of ['open', 'published', 'appealed', 'closed']) expect(decidesProposal(c({ status }), 'owner'), status).toBe(false);
    expect(decidesProposal(c({ ruling: { proposal: null } }), 'owner')).toBe(false);
  });

  it('mod polish: a send-back needs a note (not only spaces), can be dropped, sends the note as typed and reloads the case', async () => {
    const waiting = kase(
      { status: 'awaiting-approval', assignedToYou: false, assignee: 'dmitri_k' },
      { proposal: { rulingId: 'r1', reason: REASON, evidence: [], proposer: 'p', proposedAt: new Date().toISOString() }, draft: { id: 'r1', outcome: 'refund-to-seller' } },
    );
    const api = fakeApi({
      'GET /staff/v1/me': { body: SENIOR },
      'GET /staff/v1/disputes/:code': { body: waiting },
      'POST /staff/v1/disputes/:code/rulings/:id/send-back': { body: { code: CODE, ruling: { proposal: null, sentBack: null } } },
    });
    await open(`/disputes/${CODE}`);
    await click(button('Send back', part('approve')!));
    expect(text('send-back-hint')).toBe('Required. Staff see this note; the traders do not. The case goes back to the moderator who proposed it.');
    expect(field('Note for the moderator').maxLength).toBe(1000);
    const send = () => button('Send back to the moderator')!;
    expect(send().disabled).toBe(true);
    typeInto(field('Note for the moderator'), '   ');
    await settle();
    expect(send().disabled).toBe(true);
    await click(button('Keep the proposal'));
    expect(part('send-back-form')).toBeNull();
    await click(button('Send back', part('approve')!));
    expect((field('Note for the moderator') as HTMLTextAreaElement).value).toBe('');
    typeInto(field('Note for the moderator'), '  Ask for the bank reference.');
    await settle();
    const loads = api.calls.filter((c) => c.path === `/staff/v1/disputes/${CODE}`).length;
    await click(send());
    expect(api.calls.filter((c) => c.path.endsWith('/send-back')).map((c) => c.body)).toEqual([{ note: '  Ask for the bank reference.' }]);
    expect(api.calls.filter((c) => c.path === `/staff/v1/disputes/${CODE}`).length).toBe(loads + 1);
  });

  it('mod polish: a send-back the API refuses because the case moved on says so', async () => {
    const waiting = kase(
      { status: 'awaiting-approval', assignedToYou: false, assignee: 'dmitri_k' },
      { proposal: { rulingId: 'r1', reason: REASON, evidence: [], proposer: 'p', proposedAt: new Date().toISOString() }, draft: { id: 'r1', outcome: 'refund-to-seller' } },
    );
    fakeApi({
      'GET /staff/v1/me': { body: OWNER },
      'GET /staff/v1/disputes/:code': { body: waiting },
      'POST /staff/v1/disputes/:code/rulings/:id/send-back': refused(409, 'wrong-state'),
    });
    await open(`/disputes/${CODE}`);
    await click(button('Send back', part('approve')!));
    typeInto(field('Note for the moderator'), 'Ask for the bank reference.');
    await settle();
    await click(button('Send back to the moderator'));
    expect(part('approve')!.textContent).toContain('The case changed meanwhile. Reload it.');
  });

  it('a moderator never sees the approval panel of a waiting ruling (rulings.approve is owner and senior only)', async () => {
    const waiting = kase(
      { status: 'awaiting-approval', assignedToYou: false, assignee: 'sarah.v', mayWork: false },
      { proposal: { rulingId: 'r1', reason: REASON, evidence: [], proposer: 'p', proposedAt: new Date().toISOString() }, draft: { id: 'r1', outcome: 'refund-to-seller' } },
    );
    fakeApi({ 'GET /staff/v1/me': { body: MOD }, 'GET /staff/v1/disputes/:code': { body: waiting } });
    await open(`/disputes/${CODE}`);
    expect(part('approve')).toBeNull();
    expect(text('ruling-waiting')).toContain('waiting for approval');
  });

  it('a ruling refused while maintenance pauses the dispute or trading is stopped says so (lead call Q1)', async () => {
    for (const [code, words] of [['dispute-paused', 'Rulings wait while maintenance pauses this dispute.'], ['trading-paused', 'Rulings wait while trading is stopped.']] as const) {
      document.body.innerHTML = '';
      fakeApi({
        'GET /staff/v1/me': { body: MOD },
        'GET /staff/v1/disputes/:code': { body: kase() },
        'POST /staff/v1/taps/start': honestTapStart('tap-1'),
        'POST /staff/v1/taps/:id/finish': { body: { tapId: 'tap-1' } },
        'POST /staff/v1/disputes/:code/rulings': refused(409, code),
      });
      await open(`/disputes/${CODE}`);
      const panel = [...document.querySelectorAll('[data-part="ruling"]')].at(-1)!;
      await click(panel.querySelector('input[value="refund-to-seller"]'));
      // Owner rule 28 Nov: the moderator says what evidence they saw.
      await click(panel.querySelector('input[value="video"]'));
      typeInto(field('Reason (required, both traders see it)', panel), REASON);
      await settle();
      await click(button('Send ruling for approval', panel));
      await click(button('Tap security key or passkey'));
      expect(panel.textContent, code).toContain(words);
    }
  });

  it('a senior or the owner who proposed the ruling never sees its approval panel (review M3)', async () => {
    for (const who of [SENIOR, OWNER]) {
      document.body.innerHTML = '';
      fakeApi({
        'GET /staff/v1/me': { body: who },
        'GET /staff/v1/disputes/:code': {
          body: kase(
            { status: 'awaiting-approval', proposedByYou: true },
            { proposal: { rulingId: 'r1', reason: REASON, evidence: [], proposer: 'me', proposedAt: new Date().toISOString() }, draft: { id: 'r1', outcome: 'refund-to-seller' } },
          ),
        },
      });
      await open(`/disputes/${CODE}`);
      expect(part('approve'), who.role).toBeNull();
      expect(text('ruling-waiting'), who.role).toContain('Waiting for approval from a senior moderator or the owner.');
    }
  });

  it('Plan 4 Task 12 (re-review m3 follow-up, RC-4 lead default): the case lists the seller\'s proofs the checker could not take, with the time', async () => {
    const t1 = new Date(Date.now() - 30 * 60_000).toISOString();
    const t2 = new Date(Date.now() - 90 * 60_000).toISOString();
    const published = kase(
      { status: 'published', afterRefund: true, assignedToYou: false },
      {
        publishedAt: new Date(Date.now() - 2 * H).toISOString(),
        draft: { id: 'r1', outcome: 'seller-sends-xmr' },
        compliance: { lapsedAt: null, proof: null, failedChecks: [{ at: t1, reason: 'busy' }, { at: t2, reason: 'node-unavailable' }] },
      },
    );
    fakeApi({ 'GET /staff/v1/me': { body: SENIOR }, 'GET /staff/v1/disputes/:code': { body: published } });
    await open(`/disputes/${CODE}`);
    const lines = [...document.querySelectorAll('[data-part="proof-check-failed"] li')].map((li) => li.textContent);
    expect(lines).toEqual([`Payment proof tried at ${hhmm(t1)}, checker busy.`, `Payment proof tried at ${hhmm(t2)}, node unavailable.`]);

    // None (or an older API without the field): no list.
    for (const compliance of [{ lapsedAt: null, proof: null, failedChecks: [] }, undefined]) {
      document.body.innerHTML = '';
      fakeApi({ 'GET /staff/v1/me': { body: SENIOR }, 'GET /staff/v1/disputes/:code': { body: { ...published, ruling: { ...published.ruling, compliance } } } });
      await open(`/disputes/${CODE}`);
      expect(part('proof-check-failed')).toBeNull();
    }
  });

  it("ruling-winner reasons (lead 22 Nov): the case says why the ruling's payout waits on the winner, with the time; nothing when it does not", async () => {
    const since = new Date(Date.now() - 2 * H).toISOString();
    const published = (payoutWait: unknown) =>
      kase({ status: 'published', assignedToYou: false }, { publishedAt: new Date(Date.now() - 3 * H).toISOString(), draft: { id: 'r1', outcome: 'release-to-buyer' }, payoutWait } as never);
    fakeApi({ 'GET /staff/v1/me': { body: SENIOR }, 'GET /staff/v1/disputes/:code': { body: published({ reason: 'winner-committed', since }) } });
    await open(`/disputes/${CODE}`);
    expect(text('payout-waiting')).toBe(
      `Since ${hhmm(since)}, the payout has been waiting: the winner's app reports it is committed to an earlier payout it built (it sent the moderator a built set for another outcome), so it will not sign this ruling's payout.`,
    );
    document.body.innerHTML = '';
    fakeApi({ 'GET /staff/v1/me': { body: SENIOR }, 'GET /staff/v1/disputes/:code': { body: published({ reason: 'winner-offline', since }) } });
    await open(`/disputes/${CODE}`);
    expect(text('payout-waiting')).toBe(
      `Since ${hhmm(since)}, the payout has been waiting: the winner's app has not taken part. Either it has not been opened, or it is committed to an earlier payout the moderator takes no part in.`,
    );
    document.body.innerHTML = '';
    fakeApi({ 'GET /staff/v1/me': { body: SENIOR }, 'GET /staff/v1/disputes/:code': { body: published({ reason: 'unbuildable', since }) } });
    await open(`/disputes/${CODE}`);
    expect(text('payout-waiting')).toBe(
      `Since ${hhmm(since)}, the payout could not be built: one of the payout amounts is too small to cover its share of the network fee. The moderation service has stopped retrying this payout.`,
    );
    // None (or an older API without the field): no line.
    for (const payoutWait of [null, undefined]) {
      document.body.innerHTML = '';
      fakeApi({ 'GET /staff/v1/me': { body: SENIOR }, 'GET /staff/v1/disputes/:code': { body: published(payoutWait) } });
      await open(`/disputes/${CODE}`);
      expect(part('payout-waiting')).toBeNull();
    }
  });

  it('review p4t22 M1 (OQ1): a trade not priced in US dollars says it needs a second approval, not that it is above the limit', async () => {
    fakeApi({ 'GET /staff/v1/me': { body: MOD }, 'GET /staff/v1/disputes/:code': { body: kase({ status: 'open', assignedToYou: true, overLimit: true, secondReason: 'non-usd' }) } });
    await open(`/disputes/${CODE}`);
    expect(text('case-chips')).toContain('Needs a second approval: not in US dollars');
    expect(text('case-chips')).not.toContain('Above the');
    expect(document.body.textContent).toContain('This trade is not priced in US dollars, so its ruling needs a second person to approve it.');
  });

  it('review p4t22 M1: the case says the moderation service will not carry out a ruling, and why; a senior adds the second approval it asks for (tapped)', async () => {
    const since = new Date(Date.now() - 2 * H).toISOString();
    const second = { rulingId: 'r1', outcome: 'release-to-buyer', reason: REASON, evidence: ['Bank statement'], proposedByYou: false };
    const stuck = (gateRefusal: unknown) =>
      kase({ status: 'published', assignedToYou: false }, { publishedAt: new Date(Date.now() - 3 * H).toISOString(), draft: { id: 'r1', outcome: 'release-to-buyer' }, gateRefusal } as never);
    const api = fakeApi({
      'GET /staff/v1/me': { body: SENIOR },
      'GET /staff/v1/disputes/:code': { body: stuck({ rulingId: 'r1', reason: 'needs-second', since, secondApproval: second }) },
      'POST /staff/v1/taps/start': honestTapStart('tap-9'),
      'POST /staff/v1/taps/:id/finish': { body: { tapId: 'tap-9' } },
      'POST /staff/v1/disputes/:code/rulings/:id/second-approval': { body: { code: CODE, ruling: { proposal: null, sentBack: null } } },
    });
    await open(`/disputes/${CODE}`);
    expect(text('gate-refused')).toBe(`Since ${hhmm(since)}, the moderation service will not carry out this ruling: it needs a second person's approval (a senior moderator or the owner).`);
    const panel = part('second-approval')!;
    expect(panel.textContent).toContain('Release to buyer');
    expect(panel.textContent).toContain(REASON);
    const add = button('Add the second approval', panel)!;
    // Owner rule 28 Nov: the rescue second approval also asks what evidence was seen and warns on photos only.
    expect(add.disabled).toBe(true);
    expect(panel.textContent).toContain('Say what evidence you saw to continue.');
    expect(part('photos-only-warning')).toBeNull();
    await click(panel.querySelector('input[value="photos-only"]'));
    const warning = part('photos-only-warning')!;
    expect(warning.getAttribute('role')).toBe('alert');
    expect(warning.textContent).toContain('No video evidence');
    expect(add.disabled).toBe(true);
    expect(panel.textContent).toContain('Tick "Rule on photos only" to continue.');
    await click(panel.querySelector('[data-part="rule-on-photos"]'));
    expect(add.disabled).toBe(false);
    await click(panel.querySelector('input[value="video"]'));
    expect(part('photos-only-warning')).toBeNull();
    expect(add.disabled).toBe(false);
    await click(add);
    await click(button('Tap security key or passkey'));
    // Exactly the approve tap of the published ruling: nothing a normal approval would not sign.
    expect(api.calls.find((c) => c.path === '/staff/v1/taps/start')!.body).toEqual({
      kind: 'ruling', step: 'approve', rulingId: 'r1', code: CODE, round: 1, outcome: 'release-to-buyer', accountAction: { kind: 'none' },
      amountAtomic: '4000000000000', reasonSha256: sha(REASON), evidenceSha256: sha(JSON.stringify(['Bank statement'])), round1Id: null,
    });
    expect(api.calls.find((c) => c.path === `/staff/v1/disputes/${CODE}/rulings/r1/second-approval`)!.body).toEqual({ tapId: 'tap-9' });

    // Its proposer, a moderator, or another refusal: the line only, no panel.
    for (const [me, refusal] of [
      [SENIOR, { rulingId: 'r1', reason: 'needs-second', since, secondApproval: { ...second, proposedByYou: true } }],
      [MOD, { rulingId: 'r1', reason: 'needs-second', since, secondApproval: second }],
      [SENIOR, { rulingId: 'r1', reason: 'stopped', since, secondApproval: null }],
    ] as const) {
      document.body.innerHTML = '';
      fakeApi({ 'GET /staff/v1/me': { body: me }, 'GET /staff/v1/disputes/:code': { body: stuck(refusal) } });
      await open(`/disputes/${CODE}`);
      expect(part('gate-refused')).not.toBeNull();
      expect(part('second-approval')).toBeNull();
    }
    expect(text('gate-refused')).toBe(`Since ${hhmm(since)}, the moderation service will not carry out this ruling (stopped).`);
    // None (or an older API): nothing.
    for (const gateRefusal of [null, undefined]) {
      document.body.innerHTML = '';
      fakeApi({ 'GET /staff/v1/me': { body: SENIOR }, 'GET /staff/v1/disputes/:code': { body: stuck(gateRefusal) } });
      await open(`/disputes/${CODE}`);
      expect(part('gate-refused')).toBeNull();
    }
  });

  it('review p4t22 N1: a ruling refused because its moderator was removed; a senior proposes a new round 1 with their own tap', async () => {
    const since = new Date(Date.now() - 2 * H).toISOString();
    const stuck = (gateRefusal: unknown, o: Record<string, unknown> = {}) =>
      kase({ status: 'published', assignedToYou: false, overLimit: false, ...o }, { publishedAt: new Date(Date.now() - 3 * H).toISOString(), draft: { id: 'r1', outcome: 'release-to-buyer' }, gateRefusal } as never);
    const refusal = { rulingId: 'r1', reason: 'revoked', since, secondApproval: null, rePropose: { rulingId: 'r1' } };
    const api = fakeApi({
      'GET /staff/v1/me': { body: SENIOR },
      'GET /staff/v1/disputes/:code': { body: stuck(refusal) },
      'POST /staff/v1/taps/start': honestTapStart('tap-9'),
      'POST /staff/v1/taps/:id/finish': { body: { tapId: 'tap-9' } },
      'POST /staff/v1/disputes/:code/rulings/:id/re-propose': { body: { code: CODE, ruling: { proposal: null, sentBack: null } } },
    });
    await open(`/disputes/${CODE}`);
    expect(text('gate-refused')).toBe(
      `Since ${hhmm(since)}, the moderation service will not carry out this ruling: the moderator who signed it was switched off, removed or had their security keys reset before it was carried out. A senior moderator or the owner can propose a new ruling in its place.`,
    );
    const panel = part('re-propose')!;
    await click(panel.querySelector('input[value="refund-to-seller"]'));
    // Owner rule 28 Nov: the moderator says what evidence they saw.
    await click(panel.querySelector('input[value="video"]'));
    typeInto(field('Reason (required, both traders see it)'), REASON);
    typeInto(field('Evidence'), 'One line');
    await settle();
    await click(button('Send new ruling', panel));
    await click(button('Tap security key or passkey'));
    // A normal round-1 proposal tap for a new ruling id: nothing a proposal would not sign.
    const intent = api.calls.find((c) => c.path === '/staff/v1/taps/start')!.body as { rulingId: string };
    expect(intent).toEqual({
      kind: 'ruling', step: 'propose', rulingId: intent.rulingId, code: CODE, round: 1, outcome: 'refund-to-seller', accountAction: { kind: 'none' },
      amountAtomic: '4000000000000', reasonSha256: sha(REASON), evidenceSha256: sha(JSON.stringify(['One line'])), round1Id: null,
    });
    expect(intent.rulingId).not.toBe('r1');
    expect(api.calls.find((c) => c.path === `/staff/v1/disputes/${CODE}/rulings/r1/re-propose`)!.body).toEqual({
      rulingId: intent.rulingId, outcome: 'refund-to-seller', accountAction: { kind: 'none' }, reason: REASON, evidence: ['One line'], tapId: 'tap-9',
    });
    // Residual (b): no recorded terms, said in words.
    document.body.innerHTML = '';
    fakeApi({ 'GET /staff/v1/me': { body: SENIOR }, 'GET /staff/v1/disputes/:code': { body: stuck({ rulingId: 'r1', reason: 'no-terms', since, secondApproval: null, rePropose: null }, { afterRefund: true }) } });
    await open(`/disputes/${CODE}`);
    expect(text('gate-refused')).toBe(
      `Since ${hhmm(since)}, the moderation service will not carry out this ruling: it has no record of this trade's terms. The seller is shown no payment form, and the time to comply does not run out meanwhile.`,
    );
    // A moderator, or no re-proposal offered (an appeal is open): the line only.
    for (const [me, r] of [[MOD, refusal], [SENIOR, { ...refusal, rePropose: null }]] as const) {
      document.body.innerHTML = '';
      fakeApi({ 'GET /staff/v1/me': { body: me }, 'GET /staff/v1/disputes/:code': { body: stuck(r) } });
      await open(`/disputes/${CODE}`);
      expect(part('gate-refused')).not.toBeNull();
      expect(part('re-propose')).toBeNull();
    }
  });

  it('in an appeal, a senior who took part in round 1 (mayWork false) is offered neither the approval nor Take (review M2)', async () => {
    const waiting = kase(
      { round: 2, status: 'awaiting-approval', assignedToYou: false, assignee: 'sarah.v', mayWork: false },
      { proposal: { rulingId: 'r2', reason: REASON, evidence: [], proposer: 'p', proposedAt: new Date().toISOString() }, draft: { id: 'r2', outcome: 'refund-to-seller' } },
    );
    fakeApi({ 'GET /staff/v1/me': { body: SENIOR }, 'GET /staff/v1/disputes/:code': { body: waiting } });
    await open(`/disputes/${CODE}`);
    expect(part('approve')).toBeNull();

    document.body.innerHTML = '';
    fakeApi({ 'GET /staff/v1/me': { body: SENIOR }, 'GET /staff/v1/disputes/:code': { body: kase({ round: 2, status: 'appealed', assignedToYou: false, assignee: null, mayWork: false }) } });
    await open(`/disputes/${CODE}`);
    expect(button('Take this case')).toBeUndefined();

    // An uninvolved senior (mayWork true) is offered both.
    document.body.innerHTML = '';
    fakeApi({ 'GET /staff/v1/me': { body: SENIOR }, 'GET /staff/v1/disputes/:code': { body: kase({ round: 2, status: 'appealed', assignedToYou: false, assignee: null, mayWork: true }) } });
    await open(`/disputes/${CODE}`);
    expect(button('Take this case')).toBeDefined();
    document.body.innerHTML = '';
    fakeApi({ 'GET /staff/v1/me': { body: SENIOR }, 'GET /staff/v1/disputes/:code': { body: { ...waiting, mayWork: true } } });
    await open(`/disputes/${CODE}`);
    expect(part('approve')).not.toBeNull();
  });

  it('a sent-back proposal shows its note above the ruling form', async () => {
    const at = new Date().toISOString();
    fakeApi({
      'GET /staff/v1/me': { body: MOD },
      'GET /staff/v1/disputes/:code': { body: kase({}, { sentBack: { rulingId: 'r1', note: 'Check the bank statement.', at } }) },
    });
    await open(`/disputes/${CODE}`);
    expect(text('sent-back')).toContain(`Sent back at ${hhmm(at)}: Check the bank statement.`);
    expect(part('ruling')).not.toBeNull();
  });

  it('never sends a message as text (design build task 9: sealed on a confirmed device only), asks for unblurred proof and freezes or lifts a party', async () => {
    const api = fakeApi({
      'GET /staff/v1/me': { body: MOD },
      'GET /staff/v1/disputes/:code': { body: kase({}, {}) },
      'POST /staff/v1/disputes/:code/messages': { status: 201, body: { id: 'e1' } },
      'POST /staff/v1/disputes/:code/proof-request': { status: 204 },
      'POST /staff/v1/disputes/:code/freeze': (b) =>
        (b as { side: string }).side === 'buyer' ? refused(409, 'freeze-not-allowed') : { body: { freezes: { buyer: false, seller: true } } },
    });
    await open(`/disputes/${CODE}`);
    typeInto(field('Message both traders'), 'Hello both, I am looking at this now.');
    await settle();
    // Until the chat is open on a confirmed device there is no key to seal with: Send stays off,
    // and no text ever goes to the API (the sealing itself is tested in caseChat.test.ts).
    expect(button('Send', part('message')!)?.disabled).toBe(true);
    await click(button('Send', part('message')!));
    expect(api.calls.filter((c) => c.path === `/staff/v1/disputes/${CODE}/messages`)).toEqual([]);

    await click(button('Request unblurred proof from harbor_lin'));
    expect(api.calls.find((c) => c.path === `/staff/v1/disputes/${CODE}/proof-request`)!.body).toEqual({ side: 'buyer' });
    expect(text('proof')).toMatch(/Requested at \d\d:\d\d and logged\. Waiting for harbor_lin to send it\./);

    await click(button('Freeze harbor_lin'));
    expect(api.calls.find((c) => c.path === `/staff/v1/disputes/${CODE}/freeze`)!.body).toEqual({ side: 'buyer', on: true, reason: 'no-reply' });
    expect(text('freeze')).toContain('X2F does not allow this freeze yet');
    await click(button('Freeze quietfox'));
    expect(text('freeze')).toContain('quietfox is frozen');
    expect(button('Lift the freeze on quietfox')).toBeDefined();
  });

  it("someone else's case: no message, proof, freeze or ruling tools", async () => {
    fakeApi({
      'GET /staff/v1/me': { body: MOD },
      'GET /staff/v1/disputes/:code': { body: kase({ assignedToYou: false, assignee: 'sarah.v', mayWork: false }) },
    });
    await open(`/disputes/${CODE}`);
    expect(text('case-chips')).toContain('Assigned to sarah.v');
    for (const p of ['message', 'proof-actions', 'freeze', 'ruling', 'approve']) expect(part(p), p).toBeNull();
  });

  it('an unassigned case offers Take', async () => {
    const api = fakeApi({
      'GET /staff/v1/me': { body: MOD },
      'GET /staff/v1/disputes/:code': { body: kase({ assignedToYou: false, assignee: null, mayWork: false }) },
      'POST /staff/v1/disputes/:code/take': { body: { code: CODE } },
    });
    await open(`/disputes/${CODE}`);
    expect(text('case-chips')).toContain('Unassigned');
    await click(button('Take this case'));
    expect(api.calls.some((c) => c.path === `/staff/v1/disputes/${CODE}/take`)).toBe(true);
  });
});

// Plan 4 "exactly one data-primary per screen" (the e2e parity check's rule): a staff member's page
// inside the shell carries the screen's one primary action, and the shell's own chrome (the rail,
// with main's Clock out beside Log out) carries none, as apps/web's tab bar carries none. Merge
// 3c63c18e put main's primary Clock out in the rail beside each page's own primary: two.
describe('one [data-primary] per staff screen, the rail carries none', () => {
  it('a moderator\'s ModQueue and ModCase each have exactly one, the page\'s own', async () => {
    fakeApi({ 'GET /staff/v1/me': { body: MOD }, 'GET /staff/v1/disputes': { body: QUEUE } });
    await open('/disputes');
    expect(screen()).toBe('mod-queue');
    expect(document.querySelectorAll('.x2f-staff__rail [data-primary]')).toHaveLength(0);
    expect([...document.querySelectorAll('[data-primary]')].map((e) => e.textContent)).toEqual(['Take next case']);
    document.body.innerHTML = '';
    fakeApi({ 'GET /staff/v1/me': { body: MOD }, 'GET /staff/v1/disputes/:code': { body: kase() } });
    await open(`/disputes/${CODE}`);
    expect(screen()).toBe('mod-case');
    expect(document.querySelectorAll('.x2f-staff__rail [data-primary]')).toHaveLength(0);
    expect(document.querySelectorAll('[data-primary]')).toHaveLength(1);
    expect(document.querySelector('[data-part="mod-case"] [data-primary], [data-screen="mod-case"] [data-primary]')).not.toBeNull();
  });
});
