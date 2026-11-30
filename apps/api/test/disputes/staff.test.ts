// Plan 4 Task 11: the moderator's queue and case view, messages to the parties, the
// unblurred-proof request, and the freeze. Design build task 9 (landed): the moderator's chat READ is
// the chat key re-wrapped by the moderation process to the staff member's certified device (no
// staff route ever returns chat text), and the moderator's MESSAGE is ciphertext that device sealed
// and countersigned, which the moderation process signs as the moderator. Owner 2026-11-02 (binding): a dispute
// alone never blocks trading; a moderator freezes an account only as a separate later action, when
// a party ignores the dispute (~48 h with no reply) or ignores a ruling, and the freeze has no end
// time: a moderator lifts it once the person has done what the dispute asks.
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  chatKeyHash, encryptChat, encryptPrivate, makeModCountersign, makeModPrivateCountersign, makePrivateLaneRecord, newChatKey, newPrivateKey, openChat, openPrivate,
  openPrivateLaneRecord, privateKeyHash, ReplayGuard, sealPrivate, signChatEnvelope, signPrivateEnvelope, unwrapChatKey, unwrapPrivateKey, verifyPrivateLaneRecord, wrapChatKey,
  wrapPrivateKey, type ChatEnvelopeV2, type Identity, type Lane, type Participants,
} from '@x2f/protocol';
import { channelFor } from '@x2f/trade';
import type { FastifyInstance } from 'fastify';
import sodium from 'libsodium-wrappers';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Deps } from '../../src/app.js';
import { isIncidentId } from '@x2f/staff';
import { ModerationError, NO_MODERATION, type ModCaseCall, type ModCountersigned } from '../../src/disputes/moderationClient.js';
import { disputeSettings } from '../../src/disputes/settings.js';
import { getMethod } from '../../src/methods/profiles.js';
import { loadDispute } from '../../src/disputes/store.js';
import { buildStaffApi, type ModerationClient } from '../../src/staff/app.js';
import { CHAT_READ_MAX } from '../../src/disputes/staffRoutes.js';
import { newProofId } from '@x2f/proof';
import { appealDirect, publishRuling } from '../helpers/disputes.js';
import { seedAccount } from '../helpers/accounts.js';
import { Browser, ORIGIN } from '../helpers/totp.js';
import { rolesToAbilities } from '../../src/team/abilities.js';
import { insertOffer } from '../helpers/offers.js';
import { STAFF_ORIGIN, StaffBrowser, insertSession, seedStaff, seedTap } from '../helpers/staffApp.js';
import { tradeApp } from '../helpers/tradeApp.js';
import { driveTo, seedTrade } from '../helpers/trades.js';
import { applyEvent } from '../../src/trades/store.js';
import { traderSummaries } from '../../src/traders/summary.js';

const START = new Date('2026-11-02T12:00:00Z');

/**
 * A chat identity for the test's stand-in moderation process, made the way chat.test.ts does (the
 * API's tree may not name the protocol's identity maker: tools/separation-check.ts).
 */
async function keyPair(): Promise<Identity> {
  await sodium.ready;
  const kp = sodium.crypto_sign_keypair();
  return {
    signPublic: sodium.to_hex(kp.publicKey),
    boxPublic: sodium.to_hex(sodium.crypto_sign_ed25519_pk_to_curve25519(kp.publicKey)),
    signSecret: kp.privateKey,
    boxSecret: sodium.crypto_sign_ed25519_sk_to_curve25519(kp.privateKey),
  };
}
const MIN = 60_000;
const H = 60 * MIN;

/** One trade's chat as the test's stand-in for the moderation process holds it. */
interface ChatSetup {
  chat: string;
  channel: string;
  ids: Record<'buyer' | 'seller' | 'mod', Identity>;
  participants: Participants;
  seq: number;
  /** The chat key (design task 5): the stand-in holds it to re-wrap; a real moderation process opens it from the grant. */
  tk: Uint8Array;
  /** Private lanes (private-mod-chat-2026-11-27): each trader's lane key and the moderator's next seq in it. */
  lanes: Record<Lane, { pk: Uint8Array; seq: number }>;
}

/** The staff member's certified device (staff-web's key), as the stand-in's gate would know it. */
let DEVICE: Identity;
const DEVICE_KEY_ID = 'd'.repeat(32);

/**
 * The moderation process as the API sees it. Every call first checks that the API wrote and
 * committed the log entry it names (the real process refuses otherwise; apps/moderation's
 * internal.test.ts tests that side), so a call made before the log entry exists fails the test.
 */
class FakeModeration implements ModerationClient {
  readonly name = 'moderation' as const;
  calls: Array<{ op: string; code: string; logEntryId: string }> = [];
  chats = new Map<string, ChatSetup>();
  constructor(private readonly db: Deps['db']) {}

  private async logged(id: string, action: string, code: string): Promise<void> {
    const { rows } = await this.db.query<{ action: string; trade_code: string }>('select action, trade_code from activity_log where id = $1', [id]);
    if (rows[0]?.action !== action || rows[0]?.trade_code !== code) throw new ModerationError(403, 'log-entry-invalid');
  }

  async chatGrant(a: ModCaseCall) {
    await this.logged(a.logEntryId, 'chat.read', a.code);
    this.calls.push({ op: 'grant', code: a.code, logEntryId: a.logEntryId });
    const c = this.chats.get(a.code);
    if (!c) throw new ModerationError(404, 'no-chat');
    if (a.deviceKeyId !== DEVICE_KEY_ID) throw new ModerationError(403, 'device-not-certified');
    const lanes = [];
    for (const to of ['buyer', 'seller'] as const) {
      const l = c.lanes[to];
      lanes.push({
        to, pkh: await privateKeyHash(l.pk), wrap: await wrapPrivateKey(DEVICE.boxPublic, l.pk), nextSeq: l.seq,
        record: this.laneRecord ? await this.laneRecord(c, to) : await makePrivateLaneRecord({ chat: c.channel, to, pk: l.pk, mod: c.ids.mod, participants: c.participants }),
      });
    }
    return { wrap: await wrapChatKey(DEVICE.boxPublic, c.tk), tkh: (await deps.db.query<{ tkh: string }>('select tkh from chat_keys where chat = $1', [c.chat])).rows[0]!.tkh, boxPublic: DEVICE.boxPublic, nextSeq: c.seq, lanes };
  }

  /** A test's stand-in for a lane record (a bad one); null: the real one. */
  laneRecord: ((c: ChatSetup, to: Lane) => Promise<unknown>) | null = null;

  async chatSend(a: ModCaseCall & ModCountersigned & { to?: Lane }) {
    // Review 8 Nov M-2: the API asks under `chat.message-requested`; `chat.message-sent` comes after.
    await this.logged(a.logEntryId, 'chat.message-requested', a.code);
    this.calls.push({ op: 'send', code: a.code, logEntryId: a.logEntryId });
    const c = this.chats.get(a.code);
    if (!c) throw new ModerationError(404, 'no-chat');
    if (a.to !== undefined) {
      const l = c.lanes[a.to];
      if (a.seq !== l.seq) throw new ModerationError(409, 'stale-seq', l.seq);
      l.seq++;
      return { envelope: await signPrivateEnvelope({ v: 3, trade: c.channel, from: 'mod', to: a.to, seq: a.seq, nonce: a.nonce, ct: a.ct }, c.ids.mod) };
    }
    if (a.seq !== c.seq) throw new ModerationError(409, 'stale-seq', c.seq);
    c.seq++;
    return { envelope: await signChatEnvelope({ v: 2, trade: c.channel, from: 'mod', seq: a.seq, nonce: a.nonce, ct: a.ct }, c.ids.mod) };
  }
}

let trader: FastifyInstance;
let staffApp: FastifyInstance;
let deps: Deps;
let setNow: (d: Date) => void;
let newTrader: Awaited<ReturnType<typeof tradeApp>>['trader'];
let moderation: FakeModeration;

beforeAll(async () => {
  const t = await tradeApp();
  ({ app: trader, deps, setNow } = t);
  newTrader = t.trader;
  moderation = new FakeModeration(deps.db);
  DEVICE = await keyPair();
  staffApp = await buildStaffApi({ ...deps, staffOrigin: STAFF_ORIGIN, moderation, traderEvents: trader.events });
});
afterAll(async () => {
  await staffApp.close();
  await trader.close();
});

const errorOf = (res: { body: string }) => (res.body === '' ? undefined : (JSON.parse(res.body) as { error?: string }).error);

async function staff(role: 'mod' | 'senior' | 'owner' | 'helper', app = staffApp) {
  const s = await seedStaff(deps, { role });
  const { token } = await insertSession(deps, s.id, 'staff');
  const name = (await deps.db.query<{ display_name: string }>('select display_name from accounts where id = $1', [s.id])).rows[0]!.display_name;
  const b = new StaffBrowser(app).withSession(token);
  /** A new session at the current test clock (staff sessions last 2 hours). */
  const fresh = async () => {
    b.withSession((await insertSession(deps, s.id, 'staff')).token);
  };
  return { id: s.id, name, b, fresh };
}

/** The one owner (the database allows one), made on first use. */
let theOwner: Awaited<ReturnType<typeof staff>> | null = null;
const ownerOnce = async () => (theOwner ??= await staff('owner'));

/** The seller's confirm window seedTrade gives every trade (its `confirmWindowMin`). */
const CONFIRM_WINDOW_MIN = 120;

/**
 * A trade the buyer disputed at `at`, with its chat (both traders' identities and the mod's). The
 * buyer marked it paid one confirm window before `at`: trade-rules P1 (owner p9-4, proto review P1)
 * lets the buyer open a dispute only after "I've paid" and the method's full wait, so `at` is the
 * first moment the dispute may open.
 */
async function disputed(at = START, o: { methodId?: string; seller?: Awaited<ReturnType<typeof newTrader>>; buyer?: Awaited<ReturnType<typeof newTrader>> } = {}) {
  setNow(new Date(at.getTime() - CONFIRM_WINDOW_MIN * MIN));
  const seller = o.seller ?? (await newTrader());
  const buyer = o.buyer ?? (await newTrader());
  const { trade } = await seedTrade(deps, { sellerId: seller.id, buyerId: buyer.id, poster: 'seller', ...(o.methodId ? { methodId: o.methodId } : {}) });
  expect(trade.confirmWindowMin).toBe(CONFIRM_WINDOW_MIN);
  const t = await driveTo(deps, trade, 'paid');
  expect(t.confirmBy).toEqual(at);
  setNow(at);
  for (const p of [seller, buyer]) expect((await p.browser.post('/t/login', { accountId: p.id })).statusCode).toBe(200);
  const res = await buyer.browser.post(`/v1/trades/${t.code}/dispute`, { reason: 'paid', note: '' });
  expect(res.statusCode, res.body).toBe(200);
  const opened = await buyer.browser.post(`/v1/trades/${t.code}/chat`, {});
  expect(opened.statusCode, opened.body).toBe(200);
  const chat = (opened.json() as { chat: string }).chat;
  const ids = { buyer: await keyPair(), seller: await keyPair(), mod: await keyPair() };
  const participants = Object.fromEntries((['buyer', 'seller', 'mod'] as const).map((r) => [r, { signPublic: ids[r].signPublic, boxPublic: ids[r].boxPublic }])) as Participants;
  // The chat's key record (design task 4), filed directly: these routes only need it to exist.
  const tk = await newChatKey();
  await deps.db.query(
    `insert into chat_keys (chat, tkh, created_by_role, wrap_buyer, wrap_seller, sig, created_at) values ($1, $2, 'buyer', 'AAAA', 'AAAA', $3, now())`,
    [chat, await chatKeyHash(tk), 'a'.repeat(128)],
  );
  await deps.db.query('insert into chat_attestations (chat, attestation, sig) values ($1, $2, $3) on conflict do nothing', [chat, { v: 1, trade: chat, participants }, 'aa']);
  const lanes = { buyer: { pk: await newPrivateKey(), seq: 0 }, seller: { pk: await newPrivateKey(), seq: 0 } };
  moderation.chats.set(t.code, { chat, channel: await channelFor(chat, 'chat'), ids, participants, seq: 0, tk, lanes });
  return { seller, buyer, code: t.code, chat };
}

/**
 * A moderator message as staff-web sends it (design build task 9): sealed under the chat key as
 * `from: 'mod'` at the chat's next moderator seq, countersigned by the staff device key.
 */
async function msg(code: string, text: string, o: { seq?: number; to?: Lane } = {}) {
  const c = moderation.chats.get(code)!;
  if (o.to !== undefined) {
    // A private lane message: v3 under that lane's key, the lane countersign.
    const body = await encryptPrivate({ trade: c.channel, from: 'mod', to: o.to, seq: o.seq ?? c.lanes[o.to].seq, type: 'chat.msg', payload: { text }, pk: c.lanes[o.to].pk });
    const cs = await makeModPrivateCountersign({ body, requestId: randomUUID().replace(/-/g, ''), issuedAt: new Date(deps.clock().getTime()).toISOString(), me: DEVICE });
    return { deviceKeyId: DEVICE_KEY_ID, to: o.to, seq: body.seq, nonce: body.nonce, ct: body.ct, ctSha256: cs.ctSha256, requestId: cs.requestId, issuedAt: cs.issuedAt, sig: cs.sig };
  }
  const body = await encryptChat({ trade: c.channel, from: 'mod', seq: o.seq ?? c.seq, type: 'chat.msg', payload: { text }, tk: c.tk });
  const cs = await makeModCountersign({ body, requestId: randomUUID().replace(/-/g, ''), issuedAt: new Date(deps.clock().getTime()).toISOString(), me: DEVICE });
  return { deviceKeyId: DEVICE_KEY_ID, seq: body.seq, nonce: body.nonce, ct: body.ct, ctSha256: cs.ctSha256, requestId: cs.requestId, issuedAt: cs.issuedAt, sig: cs.sig };
}

const url = (code: string, tail = '') => `/staff/v1/disputes/${code}${tail}`;

async function logOf(code: string) {
  const { rows } = await deps.db.query<{ id: string; action: string; actor_kind: string; actor_id: string | null; detail: string }>(
    'select id::text as id, action, actor_kind, actor_id::text as actor_id, detail from activity_log where trade_code = $1 order by id',
    [code],
  );
  return rows;
}

/** The frames one trader's open streams receive (the trader API's own event bus). */
function stream(accountId: string): { frames: string[]; stop(): void } {
  const frames: string[] = [];
  const detach = trader.events.attach(accountId, { send: (f) => frames.push(f), close: () => {} });
  if (detach === null) throw new Error('stream cap');
  return { frames, stop: detach };
}
const eventsOf = (frames: string[], type: string) =>
  frames.map((f) => JSON.parse(f.slice('data: '.length)) as { type: string }).filter((e) => e.type === type);

async function activeFreezes(accountId: string) {
  const { rows } = await deps.db.query('select kind, side, reason, dispute_code from trading_holds where account_id = $1 and lifted_at is null', [accountId]);
  return rows;
}

describe('the queue', () => {
  it('lists open disputes closest deadline first, with the counts; mine and free filter; next assigns the oldest unassigned', async () => {
    const a = await disputed(new Date(START.getTime() - 3 * H));
    const b = await disputed(new Date(START.getTime() - 5 * H));
    setNow(START);
    const mod = await staff('mod');
    const all = await mod.b.get('/staff/v1/disputes?filter=all');
    expect(all.statusCode, all.body).toBe(200);
    const body = all.json() as { rows: Array<Record<string, unknown>>; counts: Record<string, number> };
    const mine = body.rows.filter((r) => r.code === a.code || r.code === b.code);
    expect(mine.map((r) => r.code)).toEqual([b.code, a.code]);
    expect(mine[0]).toMatchObject({
      code: b.code, xmr: '1250000000000', usd: '412.50', method: 'zelle', openedBy: 'buyer', waitingMs: 5 * H,
      replyDueAt: new Date(START.getTime() - H).toISOString(), deadlineTone: 'overdue', approval: 'not-needed', assignee: null,
    });
    expect(mine[1]).toMatchObject({ deadlineTone: 'due', waitingMs: 3 * H });
    expect(body.counts.open).toBeGreaterThanOrEqual(2);
    expect(body.counts.overdue).toBeGreaterThanOrEqual(1);
    expect(body.counts.unassigned).toBeGreaterThanOrEqual(2);
    expect(body.counts).toHaveProperty('needApproval');
    // Plan 4 Task 18 (ModQueue): the header's reply time and the footer's large-trade limit.
    expect((all.json() as { settings: unknown }).settings).toEqual({
      firstResponseH: (await disputeSettings(deps.db)).firstResponseH,
      largeTradeLimitUsd: (await disputeSettings(deps.db)).largeTradeLimitUsd,
      autoAssign: { on: true, minutes: 15 },
    });

    // `next` takes the unassigned dispute due first (here: b or an older one from another test).
    const next = await mod.b.post('/staff/v1/disputes/next', {});
    expect(next.statusCode, next.body).toBe(200);
    const took = (next.json() as { code: string | null }).code!;
    expect((await loadDispute(deps.db, took))!.assignee).toBe(mod.id);
    const m = (await mod.b.get('/staff/v1/disputes?filter=mine')).json() as { rows: Array<{ code: string; assignee: string }> };
    expect(m.rows.map((r) => r.code)).toEqual([took]);
    expect(m.rows[0]!.assignee).toBe(mod.name);
    const free = (await mod.b.get('/staff/v1/disputes?filter=free')).json() as { rows: Array<{ code: string }> };
    expect(free.rows.map((r) => r.code)).not.toContain(took);
    expect((await mod.b.get('/staff/v1/disputes?filter=sideways')).statusCode).toBe(400);
  });

  it('take assigns the caller and logs dispute.assigned; a second mod cannot take an assigned case', async () => {
    const mod = await staff('mod');
    const other = await staff('mod');
    const { code } = await disputed();
    const res = await mod.b.post(url(code, '/take'), {});
    expect(res.statusCode, res.body).toBe(200);
    expect((await loadDispute(deps.db, code))!.assignee).toBe(mod.id);
    expect((await logOf(code)).filter((e) => e.action === 'dispute.assigned')).toEqual([
      expect.objectContaining({ actor_kind: 'staff', actor_id: mod.id }),
    ]);
    // G37: who, when (the entry's time) and when the trade was opened.
    const taken = (await deps.db.query<{ taken_at: Date }>('select taken_at from trades where code = $1', [code])).rows[0]!.taken_at;
    expect(JSON.parse((await logOf(code)).find((e) => e.action === 'dispute.assigned')!.detail)).toEqual({ staffId: mod.id, tradeOpenedAt: taken.toISOString() });
    const again = await other.b.post(url(code, '/take'), {});
    expect({ status: again.statusCode, error: errorOf(again) }).toEqual({ status: 409, error: 'wrong-state' });
    expect((await mod.b.post(url('0000-0000-0000-0000', '/take'), {})).statusCode).toBe(404);
  });

  it('NEEDS_P4_CASE_ASSIGNEE: a taken case counts as the member\'s open case; switching them off puts it back in the queue for another moderator', async () => {
    const owner = await ownerOnce();
    const mod = await staff('mod');
    const other = await staff('mod');
    const { code } = await disputed();
    for (const s of [owner, mod, other]) await s.fresh();
    expect((await mod.b.post(url(code, '/take'), {})).statusCode).toBe(200);
    const members = async () => ((await owner.b.get('/staff/v1/members')).json() as { members: Array<{ accountId: string | null; openCases: number }> }).members;
    expect((await members()).find((m) => m.accountId === mod.id)!.openCases).toBe(1);
    expect((await owner.b.post(`/staff/v1/members/${mod.id}/switch-off`, {})).statusCode).toBe(200);
    expect((await members()).find((m) => m.accountId === mod.id)!.openCases).toBe(0);
    const free = (await other.b.get('/staff/v1/disputes?filter=free')).json() as { rows: Array<{ code: string; assignee: string | null }> };
    expect(free.rows.find((r) => r.code === code)).toMatchObject({ assignee: null });
    expect((await other.b.post(url(code, '/take'), {})).statusCode).toBe(200);
    expect((await loadDispute(deps.db, code))!.assignee).toBe(other.id);
  });

  it('a dispute alone places no hold and no freeze: both traders can still trade', async () => {
    const mod = await staff('mod');
    const { seller, buyer, code } = await disputed();
    await mod.b.post(url(code, '/take'), {});
    await mod.b.post(url(code, '/messages'), await msg(code, 'Hello'));
    expect(await activeFreezes(seller.id)).toEqual([]);
    expect(await activeFreezes(buyer.id)).toEqual([]);
  });
});

describe('the case view', () => {
  it('names the payment method from the catalog (data/payment-methods.json), and gives the id where the catalog has none', async () => {
    const { code } = await disputed();
    const mod = await staff('mod');
    const first = await mod.b.get(url(code));
    expect(first.statusCode, first.body).toBe(200);
    // The trade helper seeds `zelle`, which is not a catalog id: the id is shown as it is.
    expect(((await mod.b.get(url(code))).json() as { escrow: { methodName: string } }).escrow.methodName).toBe('zelle');
    // A trade's deal never changes, so the catalog case is its own dispute, on the catalog's id.
    const named = (await disputed(START, { methodId: 'ZELLE' })).code;
    await mod.fresh();
    const v = (await mod.b.get(url(named))).json() as { escrow: { methodId: string; methodName: string } };
    expect(v.escrow).toMatchObject({ methodId: 'ZELLE', methodName: getMethod('ZELLE')!.name });
    expect(getMethod('ZELLE')!.name).toBe('Zelle');
    const q = (await mod.b.get('/staff/v1/disputes?filter=all')).json() as { rows: Array<{ code: string; method: string; methodName: string }> };
    expect(q.rows.find((r) => r.code === named)).toMatchObject({ method: 'ZELLE', methodName: 'Zelle' });
    expect(q.rows.find((r) => r.code === code)).toMatchObject({ method: 'zelle', methodName: 'zelle' });
  });

  it('shows the header, both traders, the escrow and the ruling state; logs case.opened once per person; returns no chat', async () => {
    const mod = await staff('mod');
    const { code, seller } = await disputed();
    const res = await mod.b.get(url(code));
    expect(res.statusCode, res.body).toBe(200);
    const v = res.json() as Record<string, unknown>;
    expect(v).toMatchObject({
      code, status: 'open', round: 1, openedBy: 'buyer', reason: 'paid', afterRefund: false, assignee: null,
      escrow: { state: 'disputed', amountAtomic: '1250000000000', methodId: 'zelle', currency: 'USD', fiatCents: '41250' },
      ruling: { draft: null, publishedAt: null, appealEndsAt: null, appeal: null },
      freezes: { buyer: false, seller: false },
    });
    expect((v.traders as { seller: { displayName: string } }).seller.displayName).toBe(seller.displayName);
    expect(JSON.stringify(v)).not.toMatch(/messages|envelope/);
    await mod.b.get(url(code));
    expect((await logOf(code)).filter((e) => e.action === 'case.opened').map((e) => e.actor_id)).toEqual([mod.id]);
    expect((await loadDispute(deps.db, code))!.seen).toContain(mod.id);
  });

  it("J-21 (owner T-017): each trader's ONE cancel figure, every kind together, is in the case view only, beside the public summaries", async () => {
    const mod = await staff('mod');
    const { code, seller, buyer } = await disputed();
    // Earlier trades between them: the buyer cancelled two, the seller walked away from one.
    const cancelled = async (by: 'buyer' | 'seller') => {
      const { trade: t } = await seedTrade(deps, { sellerId: seller.id, buyerId: buyer.id, poster: 'seller' });
      await applyEvent(deps, t.code, by === 'buyer' ? { type: 'buyer-cancel' } : { type: 'walk-away' }, by);
    };
    await cancelled('buyer');
    await cancelled('buyer');
    await cancelled('seller');
    const v = (await mod.b.get(url(code))).json() as { cancels: unknown; traders: Record<string, Record<string, unknown>> };
    expect(v.cancels).toEqual({ buyer: 2, seller: 1 });
    // The summaries are what any trader sees: no cancel figure in them.
    for (const side of ['buyer', 'seller']) expect(Object.keys(v.traders[side]!).some((k) => /cancel/i.test(k))).toBe(false);
  });
});

// D-049 (owner 28 Oct, leaning yes; lead default): profiles show "Disputes: N won, M lost". The
// public summary (offer cards, the trade view's counterparty, the profile) carries both counts,
// each dispute by its latest ruling (an appeal's final ruling replaces round 1); an open dispute,
// and an after-refund "no action" ruling (owner question), count for neither side.
describe('disputes won and lost (D-049)', () => {
  it('counts each ruled dispute once for the winner and once for the loser, by the latest ruling', async () => {
    const pair = { seller: await newTrader(), buyer: await newTrader() };
    const a = await disputed(START, pair);
    await publishRuling(deps, a.code, { outcome: 'release-to-buyer' });
    const b = await disputed(new Date(START.getTime() + 3 * H), pair);
    await publishRuling(deps, b.code, { outcome: 'release-to-buyer' });
    await appealDirect(deps, b.code, 'seller');
    await publishRuling(deps, b.code, { outcome: 'refund-to-seller' });
    const c = await disputed(new Date(START.getTime() + 6 * H), pair);
    await publishRuling(deps, c.code, { outcome: 'refund-to-seller' });
    await disputed(new Date(START.getTime() + 9 * H), pair);
    const s = await traderSummaries(deps.db, [pair.buyer.id, pair.seller.id], deps.clock(), null);
    expect(s.get(pair.buyer.id)!.disputes).toEqual({ won: 1, lost: 2 });
    expect(s.get(pair.seller.id)!.disputes).toEqual({ won: 2, lost: 1 });
    // What a trader sees of the other side: the trade view's counterparty is the same summary.
    const view = (await pair.seller.browser.get(`/v1/trades/${a.code}`)).json() as { counterparty: { disputes: unknown } };
    expect(view.counterparty.disputes).toEqual({ won: 1, lost: 2 });
    const fresh = await newTrader();
    expect((await traderSummaries(deps.db, [fresh.id], deps.clock(), null)).get(fresh.id)!.disputes).toEqual({ won: 0, lost: 0 });
  });
});

describe('who works a case', () => {
  it('an unassigned mod gets forbidden-case; the assignee and a senior may write', async () => {
    const mod = await staff('mod');
    const stranger = await staff('mod');
    const senior = await staff('senior');
    const { code } = await disputed();
    await mod.b.post(url(code, '/take'), {});
    for (const route of ['/messages', '/proof-request', '/freeze']) {
      const res = await stranger.b.post(url(code, route), route === '/messages' ? await msg(code, 'Hello') : route === '/proof-request' ? { side: 'buyer' } : route === '/freeze' ? { side: 'seller', on: true, reason: 'no-reply' } : {});
      expect({ route, status: res.statusCode, error: errorOf(res) }).toEqual({ route, status: 403, error: 'forbidden-case' });
    }
    expect((await mod.b.post(url(code, '/messages'), await msg(code, 'One.'))).statusCode).toBe(201);
    expect((await senior.b.post(url(code, '/messages'), await msg(code, 'Two.'))).statusCode).toBe(201);
  });

  it('landed (was NEEDS_P4_MOD_COUNTERSIGN): a chat with no key record takes no moderator message (409 no-key), and a text body is refused before anything is logged', async () => {
    const mod = await staff('mod');
    const { code, chat } = await disputed();
    await mod.b.post(url(code, '/take'), {});
    const before = moderation.calls.length;
    let res = await mod.b.post(url(code, '/messages'), { text: 'Seller, release now.' });
    expect({ status: res.statusCode, error: errorOf(res) }).toEqual({ status: 400, error: 'bad-request' });
    const body = await msg(code, 'Hello');
    await deps.db.query('delete from chat_keys where chat = $1', [chat]);
    res = await mod.b.post(url(code, '/messages'), body);
    expect({ status: res.statusCode, error: errorOf(res) }).toEqual({ status: 409, error: 'no-key' });
    expect(moderation.calls.length).toBe(before);
    expect((await logOf(code)).filter((e) => e.action === 'chat.message-requested')).toEqual([]);
    const src = await (await import('node:fs/promises')).readFile(new URL('../../src/disputes/staffRoutes.ts', import.meta.url), 'utf8');
    expect(src).not.toMatch(/NEEDS_P4_MOD_COUNTERSIGN|NEEDS_P4_CHAT_MEMBERSHIP|X2F_DEV_MOD_CHAT|chat-keyed/);
  });

  it('with logging failing, no message is sealed and the moderation process is never asked', async () => {
    const broken = await buildStaffApi({
      ...deps, staffOrigin: STAFF_ORIGIN, moderation, traderEvents: trader.events,
      appendLog: async () => {
        throw new Error('log down');
      },
    });
    try {
      const mod = await staff('mod', broken);
      const { code } = await disputed();
      // Assign directly: the take route logs too.
      await deps.db.query('update disputes set assignee = $2 where code = $1', [code, mod.id]);
      const before = moderation.calls.length;
      const res = await mod.b.post(url(code, '/messages'), await msg(code, 'Hello'));
      expect(res.statusCode).toBe(500);
      expect(moderation.calls.length).toBe(before);
    } finally {
      await broken.close();
    }
  });

  it('the first message by each moderator tells both traders once: moderator-joined and the moderator in the dispute view', async () => {
    const mod = await staff('mod');
    const senior = await staff('senior');
    const { code, buyer, seller } = await disputed();
    await mod.b.post(url(code, '/take'), {});
    const sb = stream(buyer.id);
    const ss = stream(seller.id);
    try {
      await mod.b.post(url(code, '/messages'), await msg(code, 'One.'));
      await mod.b.post(url(code, '/messages'), await msg(code, 'Two.'));
      for (const s of [sb, ss]) expect(eventsOf(s.frames, 'moderator-joined')).toEqual([{ type: 'moderator-joined', code, username: mod.name }]);
      await senior.b.post(url(code, '/messages'), await msg(code, 'Three.'));
      await senior.b.post(url(code, '/messages'), await msg(code, 'Four.'));
      expect(eventsOf(sb.frames, 'moderator-joined')).toEqual([
        { type: 'moderator-joined', code, username: mod.name },
        { type: 'moderator-joined', code, username: senior.name },
      ]);
    } finally {
      sb.stop();
      ss.stop();
    }
    const view = (await buyer.browser.get(`/v1/trades/${code}/dispute`)).json() as { moderator: { name: string } | null };
    expect(view.moderator?.name).toBe(senior.name);
  });

  it("review lead-trades-list-2 m3 (G21): the staff routes' trader events say the trade's part", async () => {
    const { code } = await disputed();
    const mod = await staff('mod');
    const spy = vi.spyOn(trader.events, 'publish');
    try {
      await mod.b.post(url(code, '/take'), {});
      expect((await mod.b.post(url(code, '/messages'), await msg(code, 'Hello.'))).statusCode).toBe(201);
      // moderator-joined, the trade and the chat line: each to both traders, each with the open part.
      expect(spy.mock.calls.length).toBeGreaterThanOrEqual(4);
      for (const [, , o] of spy.mock.calls) expect(o).toEqual({ closed: false });
    } finally {
      spy.mockRestore();
    }
  });

  it('round 2: a moderator involved in round 1 gets forbidden-case, even as a senior', async () => {
    const senior = await staff('senior');
    const { code } = await disputed();
    await senior.b.post(url(code, '/take'), {});
    await senior.b.get(url(code));
    await deps.db.query('update disputes set assignee = null where code = $1', [code]);
    await publishRuling(deps, code, { outcome: 'release-to-buyer', staffId: senior.id });
    // The appeal makes everyone seen on round 1 involved (R37): the senior took and opened it.
    await appealDirect(deps, code, 'seller');
    expect((await loadDispute(deps.db, code))!.round1!.involved).toContain(senior.id);
    const res = await senior.b.post(url(code, '/messages'), await msg(code, 'Hello'));
    expect({ status: res.statusCode, error: errorOf(res) }).toEqual({ status: 403, error: 'forbidden-case' });
    const fresh = await staff('senior');
    expect((await fresh.b.post(url(code, '/messages'), await msg(code, 'Hello'))).statusCode).toBe(201);
  });

  it('landed (was NEEDS_P4_CHAT_MEMBERSHIP): the read commits one chat.read per read before the moderation process re-wraps the key to the device; the answer is ciphertext only', async () => {
    const mod = await staff('mod');
    const { code, chat } = await disputed();
    await mod.b.post(url(code, '/take'), {});
    await mod.b.post(url(code, '/messages'), await msg(code, 'Before the read.'));
    const res = await mod.b.post(url(code, '/chat'), { deviceKeyId: DEVICE_KEY_ID });
    expect(res.statusCode, res.body).toBe(200);
    const a = res.json() as { chat: string; channel: string; wrap: string; tkh: string; nextSeq: number; attestation: unknown; record: { tkh: string }; envelopes: Array<{ senderRole: string; envelope: ChatEnvelopeV2 }> };
    const c = moderation.chats.get(code)!;
    const tkh = await chatKeyHash(c.tk);
    expect({ chat: a.chat, channel: a.channel, nextSeq: a.nextSeq, tkh: a.tkh, recordTkh: a.record.tkh }).toEqual({ chat, channel: c.channel, nextSeq: 1, tkh, recordTkh: tkh });
    // Only the device's own key opens the wrap, to the chat's key.
    expect(sodium.memcmp(await unwrapChatKey(DEVICE, a.wrap, tkh), c.tk)).toBe(true);
    await expect(unwrapChatKey(c.ids.buyer, a.wrap, tkh)).rejects.toBeDefined();
    const mine = a.envelopes.filter((e) => e.senderRole === 'mod');
    expect(await openChat(mine[0]!.envelope, { tk: c.tk, trade: c.channel, participants: c.participants, guard: new ReplayGuard(c.channel) })).toEqual({ from: 'mod', type: 'chat.msg', payload: { text: 'Before the read.' } });
    expect(JSON.stringify(a)).not.toContain('Before the read.');
    // One chat.read per read, the staff member as its actor, committed before the grant was asked.
    const reads = (await logOf(code)).filter((e) => e.action === 'chat.read');
    expect(reads.map((e) => [e.actor_kind, e.actor_id])).toEqual([['staff', mod.id]]);
    expect(moderation.calls.filter((x) => x.op === 'grant').map((x) => x.logEntryId)).toEqual([reads[0]!.id]);
    // The staff member's copy is filed against the chat (the API cannot open it).
    const { rows } = await deps.db.query("select member_ref, trigger, log_entry_id::text as entry from chat_members where chat = $1 and member_kind = 'staff'", [chat]);
    expect(rows).toEqual([{ member_ref: `${mod.id}/${DEVICE_KEY_ID}`, trigger: 'assigned', entry: reads[0]!.id }]);
    // A device the moderation process does not know as certified: refused, the read still logged.
    const bad = await mod.b.post(url(code, '/chat'), { deviceKeyId: 'e'.repeat(32) });
    expect({ status: bad.statusCode, error: errorOf(bad) }).toEqual({ status: 403, error: 'device-not-certified' });
    expect((await mod.b.post(url(code, '/chat'), {})).statusCode).toBe(400);
  });

  it('review N11 (e), design section 7: a revoked device\'s copy of the chat key is marked removed, by its revoke-device tap or with its person\'s switch-off', async () => {
    const owner = await ownerOnce();
    const { code, chat } = await disputed();
    const a = await staff('mod');
    const b = await staff('senior');
    await a.b.post(url(code, '/take'), {});
    for (const p of [a, b]) expect((await p.b.post(url(code, '/chat'), { deviceKeyId: DEVICE_KEY_ID })).statusCode).toBe(200);
    const removed = async () => (await deps.db.query<{ member_ref: string; removed: boolean }>(
      "select member_ref, removed_at is not null as removed from chat_members where chat = $1 and member_kind = 'staff' order by member_ref", [chat],
    )).rows;
    expect((await removed()).every((r) => !r.removed)).toBe(true);
    // a revokes the device with its own tap (the API's record of the certification, then the revoke).
    const cert = await seedTap(deps, a.id, { kind: 'certify-device', accountId: a.id, deviceKeyId: DEVICE_KEY_ID, signPublic: DEVICE.signPublic, boxPublic: DEVICE.boxPublic });
    await deps.db.query('update key_taps set used_at = $2 where id = $1', [cert, deps.clock()]);
    const rv = await seedTap(deps, a.id, { kind: 'revoke-device', accountId: a.id, deviceKeyId: DEVICE_KEY_ID });
    expect((await a.b.post(`/staff/v1/devices/${DEVICE_KEY_ID}/revoke`, { tapId: rv })).statusCode).toBe(204);
    expect(await removed()).toEqual([
      { member_ref: `${a.id}/${DEVICE_KEY_ID}`, removed: true },
      { member_ref: `${b.id}/${DEVICE_KEY_ID}`, removed: false },
    ].sort((x, y) => x.member_ref.localeCompare(y.member_ref)));
    // b is switched off: every copy of theirs.
    await owner.fresh();
    expect((await owner.b.post(`/staff/v1/members/${b.id}/switch-off`, {})).statusCode).toBe(200);
    expect((await removed()).every((r) => r.removed)).toBe(true);
  });

  it('review N11 (f): a chat longer than CHAT_READ_MAX returns its newest envelopes and says older ones are not shown', async () => {
    const mod = await staff('mod');
    const { code, chat } = await disputed();
    await mod.b.post(url(code, '/take'), {});
    const short = (await mod.b.post(url(code, '/chat'), { deviceKeyId: DEVICE_KEY_ID })).json() as { olderNotShown: boolean };
    expect(short.olderNotShown).toBe(false);
    await deps.db.query(
      `insert into chat_envelopes (chat, sender_role, seq, envelope, created_at)
       select $1, 'buyer', 1000 + g, jsonb_build_object('n', g), $2 from generate_series(0, $3) g`,
      [chat, deps.clock(), CHAT_READ_MAX],
    );
    const { rows } = await deps.db.query<{ id: string }>('select id::text as id from chat_envelopes where chat = $1 order by chat_envelopes.id', [chat]);
    const res = await mod.b.post(url(code, '/chat'), { deviceKeyId: DEVICE_KEY_ID });
    const a = res.json() as { olderNotShown: boolean; envelopes: Array<{ id: string }> };
    expect(a.olderNotShown).toBe(true);
    expect(a.envelopes).toHaveLength(CHAT_READ_MAX);
    // The newest, oldest first.
    expect(a.envelopes.map((e) => e.id)).toEqual(rows.slice(-CHAT_READ_MAX).map((r) => r.id));
  });

  it('the read returns the envelopes in id order across a digit boundary (ids ordered as numbers, never as their text)', async () => {
    const mod = await staff('mod');
    const { code, chat } = await disputed();
    await mod.b.post(url(code, '/take'), {});
    // Move the id sequence forward (never back) so this chat's next ids cross from 4 to 5 digits.
    const { rows: top } = await deps.db.query<{ m: string }>('select coalesce(max(id), 0)::text as m from chat_envelopes');
    await deps.db.query(`select setval(pg_get_serial_sequence('chat_envelopes', 'id'), $1)`, [Math.max(9998, Number(top[0]!.m))]);
    await deps.db.query(
      `insert into chat_envelopes (chat, sender_role, seq, envelope, created_at)
       select $1, 'buyer', 2000 + g, jsonb_build_object('n', g), $2 from generate_series(0, 2) g`,
      [chat, deps.clock()],
    );
    const { rows } = await deps.db.query<{ id: string }>('select id::text as id from chat_envelopes where chat = $1 order by chat_envelopes.id', [chat]);
    expect(rows.length).toBeGreaterThanOrEqual(3);
    const res = await mod.b.post(url(code, '/chat'), { deviceKeyId: DEVICE_KEY_ID });
    expect(res.statusCode, res.body).toBe(200);
    const a = res.json() as { olderNotShown: boolean; envelopes: Array<{ id: string }> };
    expect(a.olderNotShown).toBe(false);
    expect(a.envelopes.map((e) => e.id)).toEqual(rows.map((r) => r.id));
  });

  it('reads are logged before any key is granted: with logging failing nothing is granted, and someone not on the case is refused first', async () => {
    const broken = await buildStaffApi({
      ...deps, staffOrigin: STAFF_ORIGIN, moderation, traderEvents: trader.events,
      appendLog: async () => {
        throw new Error('log down');
      },
    });
    try {
      const mod = await staff('mod', broken);
      const { code } = await disputed();
      await deps.db.query('update disputes set assignee = $2 where code = $1', [code, mod.id]);
      const before = moderation.calls.length;
      expect((await mod.b.post(url(code, '/chat'), { deviceKeyId: DEVICE_KEY_ID })).statusCode).toBe(500);
      expect(moderation.calls.length).toBe(before);
    } finally {
      await broken.close();
    }
    const stranger = await staff('mod');
    const { code } = await disputed();
    await (await staff('mod')).b.post(url(code, '/take'), {});
    const res = await stranger.b.post(url(code, '/chat'), { deviceKeyId: DEVICE_KEY_ID });
    expect({ status: res.statusCode, error: errorOf(res) }).toEqual({ status: 403, error: 'forbidden-case' });
    expect((await logOf(code)).filter((e) => e.action === 'chat.read')).toEqual([]);
  });
});

describe('messages to the parties', () => {
  it('a mod message is logged, stored as a mod envelope that opens for buyer and seller, and counts as the first reply', async () => {
    const mod = await staff('mod');
    const { code, chat, buyer, seller } = await disputed();
    await mod.b.post(url(code, '/take'), {});
    const sb = stream(buyer.id);
    try {
      const res = await mod.b.post(url(code, '/messages'), await msg(code, 'Please upload your bank statement.'));
      expect(res.statusCode, res.body).toBe(201);
      expect(eventsOf(sb.frames, 'chat')).toEqual([{ type: 'chat', chat }]);
    } finally {
      sb.stop();
    }
    // Review 8 Nov M-2: the request is logged before sealing, and the send (with the envelope id)
    // in the transaction that stores it.
    const entries = (await logOf(code)).filter((e) => e.action.startsWith('chat.message-'));
    const stored = (await deps.db.query<{ id: string }>("select id::text as id from chat_envelopes where chat = $1 and sender_role = 'mod'", [chat])).rows;
    expect(entries.map((e) => [e.action, e.actor_id, JSON.parse(e.detail)])).toEqual([
      ['chat.message-requested', mod.id, {}],
      ['chat.message-sent', mod.id, { envelopeId: stored[0]!.id }],
    ]);
    expect((await loadDispute(deps.db, code))!.firstReplyAt).toEqual(START);

    const c = moderation.chats.get(code)!;
    for (const who of [buyer, seller]) {
      const got = await who.browser.get(`/v1/chats/${chat}/envelopes?after=0`);
      expect(got.statusCode, got.body).toBe(200);
      const list = (got.json() as { envelopes: { senderRole: string; envelope: ChatEnvelopeV2 }[] }).envelopes.filter((e) => e.senderRole === 'mod');
      expect(list).toHaveLength(1);
      const opened = await openChat(list[0]!.envelope, { tk: c.tk, trade: c.channel, participants: c.participants, guard: new ReplayGuard(c.channel) });
      // The trader app's chat contract (chatCrypto: payload exactly { text }); the badge comes from
      // the verified sender `mod` and the server's moderator name, never from the payload.
      expect(opened).toEqual({ from: 'mod', type: 'chat.msg', payload: { text: 'Please upload your bank statement.' } });
    }
  });

  it('refuses a malformed sealed message, a stale seq (with the next one), and a closed dispute', async () => {
    const mod = await staff('mod');
    const { code } = await disputed();
    await mod.b.post(url(code, '/take'), {});
    const good = await msg(code, 'Hello');
    for (const bad of [{ ...good, seq: -1 }, { ...good, ct: '' }, { ...good, sig: 'x' }, { ...good, requestId: 'r' }, { ...good, issuedAt: 'today' }, { ...good, extra: 1 }, { text: 'Hello' }]) {
      expect((await mod.b.post(url(code, '/messages'), bad)).statusCode, JSON.stringify(bad).slice(0, 60)).toBe(400);
    }
    const stale = await mod.b.post(url(code, '/messages'), await msg(code, 'Hello', { seq: 5 }));
    expect({ status: stale.statusCode, error: errorOf(stale), next: (stale.json() as { nextSeq?: number }).nextSeq }).toEqual({ status: 409, error: 'stale-seq', next: 0 });
    await deps.db.query(`update disputes set status = 'closed', closed_at = $2 where code = $1`, [code, START]);
    const res = await mod.b.post(url(code, '/messages'), await msg(code, 'Hello'));
    expect({ status: res.statusCode, error: errorOf(res) }).toEqual({ status: 409, error: 'wrong-state' });
  });
});

describe('the unblurred proof', () => {
  it('the request is logged and goes only to the trader named', async () => {
    const mod = await staff('mod');
    const { code, buyer, seller } = await disputed();
    await mod.b.post(url(code, '/take'), {});
    const sb = stream(buyer.id);
    const ss = stream(seller.id);
    try {
      const res = await mod.b.post(url(code, '/proof-request'), { side: 'seller' });
      expect(res.statusCode, res.body).toBe(204);
      expect(eventsOf(ss.frames, 'proof-requested')).toEqual([{ type: 'proof-requested', code, username: mod.name }]);
      expect(eventsOf(sb.frames, 'proof-requested')).toEqual([]);
    } finally {
      sb.stop();
      ss.stop();
    }
    expect((await logOf(code)).filter((e) => e.action === 'proof.unblurred-requested').map((e) => e.detail)).toEqual([JSON.stringify({ side: 'seller' })]);
    expect((await mod.b.post(url(code, '/proof-request'), { side: 'mod' })).statusCode).toBe(400);
  });

  it('NEEDS_P5_PROOF_ENVELOPE: no staff route reads the unblurred proof through the API (review 8 Nov I-1)', async () => {
    // The plan's `POST /staff/v1/disputes/:code/proof` relayed the unblurred image from the
    // moderation process through this API: the same plaintext gap as the chat read. The design
    // (2.4 step 5) re-wraps the proof key to the staff device key instead; build that, then replace
    // this test.
    const mod = await staff('mod');
    const { code } = await disputed();
    await mod.b.post(url(code, '/take'), {});
    const res = await mod.b.post(url(code, '/proof'), {});
    expect(res.statusCode).toBe(404);
    expect((await logOf(code)).filter((e) => e.action === 'proof.unblurred-opened')).toEqual([]);
    expect(staffApp.printRoutes({ commonPrefix: false })).not.toMatch(/proof\b(?!-)/);
    expect((moderation as unknown as Record<string, unknown>).proofRead).toBeUndefined();
  });
});

describe('the freeze', () => {
  it('is refused before the party has ignored the dispute for 48 hours, or after they wrote in the chat', async () => {
    const mod = await staff('mod');
    const { code, chat } = await disputed();
    await mod.b.post(url(code, '/take'), {});
    setNow(new Date(START.getTime() + 47 * H));
    await mod.fresh();
    let res = await mod.b.post(url(code, '/freeze'), { side: 'seller', on: true, reason: 'no-reply' });
    expect({ status: res.statusCode, error: errorOf(res) }).toEqual({ status: 409, error: 'freeze-not-allowed' });
    // The seller wrote in the chat 47 h in: 48 h after that they have not ignored the dispute.
    await deps.db.query(
      `insert into chat_envelopes (chat, sender_role, seq, envelope, created_at) values ($1, 'seller', 0, '{}'::jsonb, $2)`,
      [chat, new Date(START.getTime() + 47 * H)],
    );
    setNow(new Date(START.getTime() + 50 * H));
    await mod.fresh();
    res = await mod.b.post(url(code, '/freeze'), { side: 'seller', on: true, reason: 'no-reply' });
    expect({ status: res.statusCode, error: errorOf(res) }).toEqual({ status: 409, error: 'freeze-not-allowed' });
    // No ruling to ignore.
    res = await mod.b.post(url(code, '/freeze'), { side: 'seller', on: true, reason: 'ignored-ruling' });
    expect({ status: res.statusCode, error: errorOf(res) }).toEqual({ status: 409, error: 'freeze-not-allowed' });
    for (const bad of [{ side: 'seller', on: true }, { side: 'mod', on: true, reason: 'no-reply' }, { side: 'seller', on: 'yes', reason: 'no-reply' }, { side: 'seller', on: true, reason: 'no-reply', until: 'x' }]) {
      expect((await mod.b.post(url(code, '/freeze'), bad)).statusCode).toBe(400);
    }
    setNow(START);
  });

  it('freezes a party who ignored the dispute: no new trades, an open escrow trade still finishes, no end time, lifted only by a moderator', async () => {
    const mod = await staff('mod');
    const { code, seller } = await disputed();
    await mod.fresh();
    expect((await mod.b.post(url(code, '/take'), {})).statusCode).toBe(200);
    // Another trade of the same seller, already paid: it must still release under the freeze.
    const buyer2 = await newTrader();
    const { trade } = await seedTrade(deps, { sellerId: seller.id, buyerId: buyer2.id, poster: 'seller' });
    await driveTo(deps, trade, 'paid');

    setNow(new Date(START.getTime() + 49 * H));
    await mod.fresh();
    const res = await mod.b.post(url(code, '/freeze'), { side: 'seller', on: true, reason: 'no-reply' });
    expect(res.statusCode, res.body).toBe(200);
    expect(await activeFreezes(seller.id)).toEqual([{ kind: 'freeze', side: 'seller', reason: 'no-reply', dispute_code: code }]);
    expect((await logOf(code)).filter((e) => e.action === 'account.frozen').map((e) => JSON.parse(e.detail))).toEqual([
      { accountId: seller.id, side: 'seller', reason: 'no-reply' },
    ]);
    const twice = await mod.b.post(url(code, '/freeze'), { side: 'seller', on: true, reason: 'no-reply' });
    expect({ status: twice.statusCode, error: errorOf(twice) }).toEqual({ status: 409, error: 'wrong-state' });
    expect((await mod.b.get(url(code))).json()).toMatchObject({ freezes: { seller: true, buyer: false } });

    // A take by the frozen seller is refused.
    const poster = await newTrader();
    // No minimum is null (migration 315: min_trades is one of 5, 10, 25, 50 or null; owner 8 Nov);
    // migration 490's shape (J-16): the offer, its currency, one band and one method.
    const offerId = await insertOffer(deps.db, { accountId: poster.id, side: 'buy', methodId: 'ZELLE', currency: 'USD', min: 1000, max: 100000, minTrades: null, at: deps.clock() });
    expect((await seller.browser.post('/t/login', { accountId: seller.id })).statusCode).toBe(200);
    // The take names the method and the currency (J-16); the hold is judged before anything else about the deal.
    const take = await seller.browser.post(`/v1/offers/${offerId}/take`, {
      amountAtomic: '1000000000000', walletId: randomUUID(), centsPerXmr: '33000', fiatCents: '33000', methodId: 'ZELLE', currency: 'USD',
    });
    expect({ status: take.statusCode, error: errorOf(take) }).toEqual({ status: 409, error: 'trading-hold' });
    // The open escrow trade still releases.
    const rel = await seller.browser.post(`/v1/trades/${trade.code}/events`, { type: 'release-started' });
    expect(rel.statusCode, rel.body).toBe(200);

    // No end time: closing the dispute (and any amount of time) leaves it in place.
    await deps.db.query(`update disputes set status = 'closed', closed_at = $2 where code = $1`, [code, deps.clock()]);
    setNow(new Date(START.getTime() + 400 * 24 * H));
    await mod.fresh();
    expect(await activeFreezes(seller.id)).toHaveLength(1);
    // A moderator lifts it once the person has done what the dispute asks.
    const lift = await mod.b.post(url(code, '/freeze'), { side: 'seller', on: false });
    expect(lift.statusCode, lift.body).toBe(200);
    expect(await activeFreezes(seller.id)).toEqual([]);
    expect((await logOf(code)).filter((e) => e.action === 'account.freeze-lifted').map((e) => JSON.parse(e.detail))).toEqual([{ accountId: seller.id, side: 'seller' }]);
    const again = await mod.b.post(url(code, '/freeze'), { side: 'seller', on: false });
    expect({ status: again.statusCode, error: errorOf(again) }).toEqual({ status: 409, error: 'wrong-state' });
    setNow(START);
  });

  it('freezes a seller who ignored a ruling (the payment was due and never proven)', async () => {
    const mod = await staff('mod');
    const { code } = await disputed();
    await mod.b.post(url(code, '/take'), {});
    const rulingId = randomUUID();
    const ruling = { id: rulingId, outcome: 'seller-sends-xmr', accountAction: { kind: 'none' }, proposer: mod.id, approver: null, needsSecond: false };
    await deps.db.query(`update disputes set status = 'complying', complied_at = null, comply_by = $2, ruling = $3 where code = $1`, [code, new Date(START.getTime() + 24 * H), JSON.stringify(ruling)]);
    setNow(new Date(START.getTime() + 23 * H));
    await mod.fresh();
    let res = await mod.b.post(url(code, '/freeze'), { side: 'seller', on: true, reason: 'ignored-ruling' });
    expect({ status: res.statusCode, error: errorOf(res) }).toEqual({ status: 409, error: 'freeze-not-allowed' });
    setNow(new Date(START.getTime() + 25 * H));
    await mod.fresh();
    // Review p4t22 residual (b): not while the seller's app could not show the pay form (no signed statement).
    res = await mod.b.post(url(code, '/freeze'), { side: 'seller', on: true, reason: 'ignored-ruling' });
    expect({ status: res.statusCode, error: errorOf(res) }).toEqual({ status: 409, error: 'freeze-not-allowed' });
    await deps.db.query(`insert into after_refund_statements (ruling_id, code, seq, round, statement, sig) values ($1, $2, 1, 1, '{}'::jsonb, 'x')`, [rulingId, code]);
    // Only the side the ruling ordered to pay.
    res = await mod.b.post(url(code, '/freeze'), { side: 'buyer', on: true, reason: 'ignored-ruling' });
    expect({ status: res.statusCode, error: errorOf(res) }).toEqual({ status: 409, error: 'freeze-not-allowed' });
    res = await mod.b.post(url(code, '/freeze'), { side: 'seller', on: true, reason: 'ignored-ruling' });
    expect(res.statusCode, res.body).toBe(200);
    setNow(START);
  });
});

describe('D-016: the frozen trader reads their freeze (GET /v1/account/freeze)', () => {
  const freezeOf = async (p: Awaited<ReturnType<typeof newTrader>>) => {
    expect((await p.browser.post('/t/login', { accountId: p.id })).statusCode).toBe(200);
    const res = await p.browser.get('/v1/account/freeze');
    expect(res.statusCode, res.body).toBe(200);
    return res.json() as { freezes: unknown[] };
  };

  it('none before a freeze; the frozen side then reads since, the dispute, its incident ID, their side, the amount and the partner; the partner reads none; lifted, none', async () => {
    const mod = await staff('mod');
    const { code, seller, buyer } = await disputed();
    await mod.fresh();
    expect((await mod.b.post(url(code, '/take'), {})).statusCode).toBe(200);
    expect(await freezeOf(seller)).toEqual({ freezes: [] });

    setNow(new Date(START.getTime() + 49 * H));
    await mod.fresh();
    expect((await mod.b.post(url(code, '/freeze'), { side: 'seller', on: true, reason: 'no-reply' })).statusCode).toBe(200);
    const { rows } = await deps.db.query<{ incident_id: string; amount_atomic: string; name: string }>(
      `select d.incident_id, t.amount_atomic::text as amount_atomic, b.display_name as name
         from disputes d join trades t on t.code = d.code join accounts b on b.id = t.buyer_account_id where d.code = $1`,
      [code],
    );
    expect(await freezeOf(seller)).toEqual({
      freezes: [{
        since: new Date(START.getTime() + 49 * H).toISOString(),
        dispute: { code, incidentId: rows[0]!.incident_id, side: 'seller', amountAtomic: rows[0]!.amount_atomic, counterparty: rows[0]!.name },
      }],
    });
    // A dispute alone never blocks trading (D-013): the partner is not frozen.
    expect(await freezeOf(buyer)).toEqual({ freezes: [] });

    const lift = await mod.b.post(url(code, '/freeze'), { side: 'seller', on: false });
    expect(lift.statusCode, lift.body).toBe(200);
    expect(await freezeOf(seller)).toEqual({ freezes: [] });
    setNow(START);
  });

  it('a freeze that outlived its trade (R36 whole-record delete) still reads, with no dispute details', async () => {
    const mod = await staff('mod');
    const { code, seller } = await disputed();
    await mod.fresh();
    expect((await mod.b.post(url(code, '/take'), {})).statusCode).toBe(200);
    setNow(new Date(START.getTime() + 49 * H));
    await mod.fresh();
    expect((await mod.b.post(url(code, '/freeze'), { side: 'seller', on: true, reason: 'no-reply' })).statusCode).toBe(200);
    // As if the trade's record were gone: the freeze names a dispute code no trade has.
    await deps.db.query(`update trading_holds set dispute_code = 'ZZZZ-ZZZZ-ZZZZ-ZZZZ' where account_id = $1 and lifted_at is null`, [seller.id]);
    expect(await freezeOf(seller)).toEqual({ freezes: [{ since: new Date(START.getTime() + 49 * H).toISOString(), dispute: null }] });
    await deps.db.query('update trading_holds set lifted_at = $2 where account_id = $1 and lifted_at is null', [seller.id, deps.clock()]);
    setNow(START);
  });

  it('needs a trader session', async () => {
    const res = await trader.inject({ method: 'GET', url: '/v1/account/freeze' });
    expect(res.statusCode).toBe(401);
  });

  it('T1: a team member is refused (owner-only); a backup session and a held one read it', async () => {
    const mod = await staff('mod');
    const { code, seller } = await disputed();
    await mod.fresh();
    expect((await mod.b.post(url(code, '/take'), {})).statusCode).toBe(200);
    setNow(new Date(START.getTime() + 49 * H));
    await mod.fresh();
    expect((await mod.b.post(url(code, '/freeze'), { side: 'seller', on: true, reason: 'no-reply' })).statusCode).toBe(200);
    const since = new Date(START.getTime() + 49 * H).toISOString();

    const loginId = await seedAccount(deps, { loginName: `fzmember${randomUUID().slice(0, 8)}`, kind: 'member' });
    await deps.db.query(
      `insert into team_members (account_id, display_name, display_key, abilities, invite_expires_at, member_account_id, joined_at, created_at)
       values ($1, 'FzMember', 'fzmember', $2, $3, $4, $3, $3)`,
      [seller.id, rolesToAbilities(['offers', 'trades']), deps.clock(), loginId],
    );
    const mb = new Browser(trader);
    expect((await mb.post('/t/login', { accountId: loginId })).statusCode).toBe(200);
    const asMember = await mb.get('/v1/account/freeze');
    expect({ status: asMember.statusCode, error: errorOf(asMember) }).toEqual({ status: 403, error: 'owner-only' });

    const backup = new Browser(trader);
    const login = await backup.post('/t/login', { accountId: seller.id, level: 'recovery' });
    expect(login.statusCode, login.body).toBe(200);
    const sessionId = (login.json() as { sessionId: string }).sessionId;
    const read = async () => {
      const res = await backup.get('/v1/account/freeze');
      expect(res.statusCode, res.body).toBe(200);
      return (res.json() as { freezes: Array<{ since: string }> }).freezes.map((f) => f.since);
    };
    expect(await read()).toEqual([since]);
    await deps.db.query('update sessions set hold_until = $2 where id = $1', [sessionId, new Date(deps.clock().getTime() + 24 * H)]);
    expect(await read()).toEqual([since]);
    await deps.db.query('update trading_holds set lifted_at = $2 where account_id = $1 and lifted_at is null', [seller.id, deps.clock()]);
    setNow(START);
  });
});

describe('F1 (D-014): a moderator lifts a freeze by its id (POST /staff/v1/freezes/:id/lift)', () => {
  /** A dispute whose seller a mod froze (the mod took the case); the freeze's id. */
  async function frozen() {
    const mod = await staff('mod');
    const d = await disputed();
    await mod.fresh();
    expect((await mod.b.post(url(d.code, '/take'), {})).statusCode).toBe(200);
    setNow(new Date(START.getTime() + 49 * H));
    await mod.fresh();
    expect((await mod.b.post(url(d.code, '/freeze'), { side: 'seller', on: true, reason: 'no-reply' })).statusCode).toBe(200);
    const id = (await deps.db.query<{ id: string }>('select id::text as id from trading_holds where account_id = $1 and lifted_at is null', [d.seller.id])).rows[0]!.id;
    return { ...d, mod, id };
  }
  const lift = (b: StaffBrowser, id: string) => b.post(`/staff/v1/freezes/${id}/lift`, {});
  const liftLogs = async (accountId: string) =>
    (await deps.db.query<{ trade_code: string | null; detail: string; actor_id: string }>(
      `select trade_code, detail, actor_id::text as actor_id from activity_log where action = 'account.freeze-lifted' and detail like '%' || $1 || '%' order by id`,
      [accountId],
    )).rows;

  it('while the case exists: the same check as the case route (the assignee, a senior or the owner), logged on the case; once only', async () => {
    const { id, mod, seller, code } = await frozen();
    const other = await staff('mod');
    const refused = await lift(other.b, id);
    expect({ status: refused.statusCode, error: errorOf(refused) }).toEqual({ status: 403, error: 'forbidden-case' });
    expect(await activeFreezes(seller.id)).toHaveLength(1);
    const ok = await lift(mod.b, id);
    expect(ok.statusCode, ok.body).toBe(204);
    expect(await activeFreezes(seller.id)).toEqual([]);
    expect((await liftLogs(seller.id)).map((r) => ({ ...r, detail: JSON.parse(r.detail) }))).toEqual([
      { trade_code: code, detail: { accountId: seller.id, side: 'seller' }, actor_id: mod.id },
    ]);
    const again = await lift(mod.b, id);
    expect({ status: again.statusCode, error: errorOf(again) }).toEqual({ status: 409, error: 'wrong-state' });
    // Nothing new for the trader: the freeze is simply gone from their view.
    expect((await seller.browser.post('/t/login', { accountId: seller.id })).statusCode).toBe(200);
    expect((await seller.browser.get('/v1/account/freeze')).json()).toEqual({ freezes: [] });
    setNow(START);
  });

  it('once the trade record is gone (R36): only a senior or the owner (there is no case to be assigned), logged against the account', async () => {
    const { id, mod, seller } = await frozen();
    await deps.db.query(`update trading_holds set dispute_code = 'ZZZZ-ZZZZ-ZZZZ-ZZZZ' where id = $1`, [id]);
    const refused = await lift(mod.b, id);
    expect({ status: refused.statusCode, error: errorOf(refused) }).toEqual({ status: 403, error: 'forbidden-case' });
    const senior = await staff('senior');
    const ok = await lift(senior.b, id);
    expect(ok.statusCode, ok.body).toBe(204);
    expect(await activeFreezes(seller.id)).toEqual([]);
    expect((await liftLogs(seller.id)).map((r) => ({ ...r, detail: JSON.parse(r.detail) }))).toEqual([
      { trade_code: null, detail: { accountId: seller.id, side: 'seller' }, actor_id: senior.id },
    ]);
    setNow(START);
  });

  it('an unknown or malformed id is not-found; a helper is refused', async () => {
    const mod = await staff('mod');
    for (const bad of [randomUUID(), 'not-a-uuid']) {
      const res = await lift(mod.b, bad);
      expect({ status: res.statusCode, error: errorOf(res) }).toEqual({ status: 404, error: 'not-found' });
    }
    const helper = await staff('helper');
    expect((await lift(helper.b, randomUUID())).statusCode).toBe(403);
  });
});

describe('helpers', () => {
  it('a helper is refused on every dispute route', async () => {
    const helper = await staff('helper');
    const { code } = await disputed();
    const routes: Array<[string, string]> = [
      ['GET', '/staff/v1/disputes'], ['POST', '/staff/v1/disputes/next'], ['POST', url(code, '/take')], ['GET', url(code)],
      ['POST', url(code, '/messages')], ['POST', url(code, '/proof-request')], ['POST', url(code, '/freeze')],
    ];
    for (const [m, u] of routes) {
      const res = await helper.b.send(m, u, m === 'POST' ? {} : undefined);
      expect({ u, status: res.statusCode, error: errorOf(res) }).toEqual({ u, status: 403, error: 'forbidden' });
    }
  });
});

describe('G37: incident IDs and taking a case', () => {
  it('every dispute has a nine-character incident ID with a good check character, shown to both traders, in the queue and the case', async () => {
    const mod = await staff('mod');
    const { code, buyer, seller } = await disputed();
    const { rows } = await deps.db.query<{ incident_id: string }>('select incident_id from disputes where code = $1', [code]);
    const id = rows[0]!.incident_id;
    expect(isIncidentId(id)).toBe(true);
    for (const p of [buyer, seller]) {
      expect(((await p.browser.get(`/v1/trades/${code}/dispute`)).json() as { incidentId: string }).incidentId).toBe(id);
    }
    const q = (await mod.b.get('/staff/v1/disputes?filter=all')).json() as { rows: Array<{ code: string; incidentId: string }> };
    expect(q.rows.find((r) => r.code === code)!.incidentId).toBe(id);
    // A moderator can open the case by the ID a trader quotes, typed loosely.
    const byId = await mod.b.get(url(`${id.slice(0, 4).toLowerCase()}-${id.slice(4)}`));
    expect(byId.statusCode, byId.body).toBe(200);
    expect(byId.json()).toMatchObject({ code, incidentId: id });
    // A wrong check character finds nothing.
    const wrong = id.slice(0, 8) + (id[8] === '0' ? '1' : '0');
    expect((await mod.b.get(url(wrong))).statusCode).toBe(404);
    // Many IDs: all well formed and distinct.
    const many = await deps.db.query<{ id: string }>('select x2f_incident_id() as id from generate_series(1, 200)');
    expect(many.rows.every((r) => isIncidentId(r.id))).toBe(true);
    expect(new Set(many.rows.map((r) => r.id)).size).toBe(200);
  });

  it('the case shows who took it and when, and when they first opened it, from the log', async () => {
    const { code } = await disputed();
    const mod = await staff('mod');
    expect((await mod.b.post(url(code, '/take'), {})).statusCode).toBe(200);
    setNow(new Date(START.getTime() + 7 * MIN));
    await mod.fresh();
    const v = (await mod.b.get(url(code))).json() as Record<string, unknown>;
    expect(v).toMatchObject({
      assignee: mod.name, assignedToYou: true, mayWork: true,
      // Plan 4 Task 18 (ModCase "Above the 1,000 USD limit"): the limit the dispute snapshotted when it opened.
      limitUsd: Number((await loadDispute(deps.db, code))!.limitUsdCents / 100n),
      taken: { by: mod.name, at: START.toISOString(), openedAt: new Date(START.getTime() + 7 * MIN).toISOString() },
    });
    const other = await staff('mod');
    expect((await other.b.get(url(code))).json()).toMatchObject({ assignedToYou: false, mayWork: false, taken: { by: mod.name } });
    setNow(START);
  });
});

describe('a frozen party still works the disputed trade (G7, G33)', () => {
  it('reads the dispute and the chat, and posts in it', async () => {
    const mod = await staff('mod');
    const { code, chat, seller } = await disputed();
    await mod.fresh();
    await mod.b.post(url(code, '/take'), {});
    setNow(new Date(START.getTime() + 49 * H));
    await mod.fresh();
    expect((await mod.b.post(url(code, '/freeze'), { side: 'seller', on: true, reason: 'no-reply' })).statusCode).toBe(200);
    expect((await seller.browser.post('/t/login', { accountId: seller.id })).statusCode).toBe(200);
    expect((await seller.browser.get(`/v1/trades/${code}/dispute`)).statusCode).toBe(200);
    expect((await seller.browser.get(`/v1/chats/${chat}/envelopes?after=0`)).statusCode).toBe(200);
    // The chat is attested (stood in here); the seller's message goes through.
    const c = moderation.chats.get(code)!;
    await deps.db.query('insert into chat_attestations (chat, attestation, sig) values ($1, $2, $3) on conflict do nothing', [chat, { v: 1 }, 'aa']);
    const envelope = await signChatEnvelope(await encryptChat({ trade: c.channel, from: 'seller', seq: 0, type: 'chat.msg', payload: { text: 'Here is more context.' }, tk: c.tk }), c.ids.seller);
    const posted = await seller.browser.post(`/v1/chats/${chat}/envelopes`, envelope);
    expect(posted.statusCode, posted.body).toBe(201);
    setNow(START);
  });
});

describe('the proof request in the trader view', () => {
  it('only the trader named sees who asked and when', async () => {
    const mod = await staff('mod');
    const { code, buyer, seller } = await disputed();
    await mod.fresh();
    await mod.b.post(url(code, '/take'), {});
    expect((await mod.b.post(url(code, '/proof-request'), { side: 'buyer' })).statusCode).toBe(204);
    const asBuyer = (await buyer.browser.get(`/v1/trades/${code}/dispute`)).json() as { proofRequest: unknown };
    const asSeller = (await seller.browser.get(`/v1/trades/${code}/dispute`)).json() as { proofRequest: unknown };
    expect(asBuyer.proofRequest).toEqual({ username: mod.name, at: START.toISOString(), sentAt: null });
    expect(asSeller.proofRequest).toBeNull();
  });

  it('Plan 5 Task 15: a new request clears the time the last unblurred copy went (sentAt)', async () => {
    const mod = await staff('mod');
    const { code, buyer } = await disputed();
    await mod.fresh();
    await mod.b.post(url(code, '/take'), {});
    // As if the buyer had answered an earlier request (proofs.test.ts drives the upload itself).
    await deps.db.query('update disputes set proof_request_side = $2, proof_requested_at = $3, proof_requested_by = $4, proof_request_sent_at = $3 where code = $1', [code, 'buyer', START, mod.name]);
    expect(((await buyer.browser.get(`/v1/trades/${code}/dispute`)).json() as { proofRequest: { sentAt: unknown } }).proofRequest.sentAt).toBe(START.toISOString());
    expect((await mod.b.post(url(code, '/proof-request'), { side: 'buyer' })).statusCode).toBe(204);
    expect(((await buyer.browser.get(`/v1/trades/${code}/dispute`)).json() as { proofRequest: unknown }).proofRequest).toEqual({ username: mod.name, at: START.toISOString(), sentAt: null });
  });
});

describe('more on messages and the queue', () => {
  it('a moderator is never handed an appeal by next; a senior who was not involved is', async () => {
    const { code } = await disputed();
    await publishRuling(deps, code, { outcome: 'release-to-buyer' });
    await appealDirect(deps, code, 'seller');
    const mod = await staff('mod');
    const senior = await staff('senior');
    // Drain the queue as a moderator: the appeal is never among what it takes.
    for (let i = 0; i < 100; i++) {
      const got = (await mod.b.post('/staff/v1/disputes/next', {})).json() as { code: string | null };
      expect(got.code).not.toBe(code);
      if (got.code === null) break;
    }
    expect((await loadDispute(deps.db, code))!.assignee).toBeNull();
    for (let i = 0; i < 100; i++) {
      const got = (await senior.b.post('/staff/v1/disputes/next', {})).json() as { code: string | null };
      if (got.code === code || got.code === null) break;
    }
    expect((await loadDispute(deps.db, code))!.assignee).toBe(senior.id);
  });

  it('without a moderation process a message is refused 503 (logged, nothing stored)', async () => {
    const none = await buildStaffApi({ ...deps, staffOrigin: STAFF_ORIGIN, moderation: NO_MODERATION, traderEvents: trader.events });
    try {
      const mod = await staff('mod', none);
      const { code } = await disputed();
      await mod.fresh();
      await mod.b.post(url(code, '/take'), {});
      const res = await mod.b.post(url(code, '/messages'), await msg(code, 'Hello'));
      expect({ status: res.statusCode, error: errorOf(res) }).toEqual({ status: 503, error: 'moderation-unavailable' });
      // The request is logged; nothing was sent, so no `chat.message-sent` (review 8 Nov M-2).
      expect((await logOf(code)).filter((e) => e.action === 'chat.message-requested')).toHaveLength(1);
      expect((await logOf(code)).filter((e) => e.action === 'chat.message-sent')).toEqual([]);
    } finally {
      await none.close();
    }
  });

  it('a moderation answer that is not a fresh mod envelope for this chat is not stored', async () => {
    const mod = await staff('mod');
    const { code, chat } = await disputed();
    await mod.fresh();
    await mod.b.post(url(code, '/take'), {});
    const realSend = moderation.chatSend.bind(moderation);
    try {
      // A trader's envelope passed off as the moderator's.
      moderation.chatSend = async (a) => {
        await realSend(a);
        const c = moderation.chats.get(code)!;
        const body = await encryptChat({ trade: c.channel, from: 'buyer', seq: 0, type: 'chat.msg', payload: { text: 'x' }, tk: c.tk });
        return { envelope: await signChatEnvelope(body, c.ids.buyer) };
      };
      const res = await mod.b.post(url(code, '/messages'), await msg(code, 'Hello'));
      expect({ status: res.statusCode, error: errorOf(res) }).toEqual({ status: 502, error: 'moderation-unavailable' });
    } finally {
      moderation.chatSend = realSend;
    }
    expect((await mod.b.post(url(code, '/messages'), await msg(code, 'One.'))).statusCode).toBe(201);
    // The same seq again (a replay) is refused.
    const replayBody = await msg(code, 'Two.', { seq: 0 });
    moderation.chats.get(code)!.seq = 0;
    const replay = await mod.b.post(url(code, '/messages'), replayBody);
    expect({ status: replay.statusCode, error: errorOf(replay) }).toEqual({ status: 502, error: 'moderation-unavailable' });
    const { rows } = await deps.db.query("select count(*)::int as n from chat_envelopes where chat = $1 and sender_role = 'mod'", [chat]);
    expect(rows[0]).toEqual({ n: 1 });
  });
});

describe('g62: maintenance holds the freeze clock', () => {
  it('no freeze during maintenance, and time spent in it does not count as ignoring the dispute', async () => {
    const mod = await staff('mod');
    const { code } = await disputed();
    await mod.fresh();
    await mod.b.post(url(code, '/take'), {});
    // As A7 leaves a dispute after 10 hours of maintenance: deadlines shifted by 10 h.
    await deps.db.query(`update disputes set ruling_due_at = ruling_due_at + interval '10 hours', reply_due_at = reply_due_at + interval '10 hours' where code = $1`, [code]);
    setNow(new Date(START.getTime() + 55 * H));
    await mod.fresh();
    let res = await mod.b.post(url(code, '/freeze'), { side: 'seller', on: true, reason: 'no-reply' });
    expect({ status: res.statusCode, error: errorOf(res) }).toEqual({ status: 409, error: 'freeze-not-allowed' });
    // While maintenance holds it, not at all.
    setNow(new Date(START.getTime() + 59 * H));
    await mod.fresh();
    await deps.db.query('update disputes set paused_since = $2 where code = $1', [code, deps.clock()]);
    res = await mod.b.post(url(code, '/freeze'), { side: 'seller', on: true, reason: 'no-reply' });
    expect({ status: res.statusCode, error: errorOf(res) }).toEqual({ status: 409, error: 'freeze-not-allowed' });
    await deps.db.query('update disputes set paused_since = null where code = $1', [code]);
    res = await mod.b.post(url(code, '/freeze'), { side: 'seller', on: true, reason: 'no-reply' });
    expect(res.statusCode, res.body).toBe(200);
    setNow(START);
  });
});

describe('D-059, review of feat/lockout item 1: a trade held only by a lock can still be frozen', () => {
  // Lead default (owner question pending): a party must not stall a dispute for good by reporting
  // their own account compromised. On a trade held only by the lock, a freeze still goes in under the
  // usual silence rule, logged `dispute.lock-override`; maintenance still refuses it (g62).
  it('the locked side is frozen after its silence, logged as a lock override; maintenance on: refused', async () => {
    const mod = await staff('mod');
    const { code, seller } = await disputed(new Date(START.getTime() + 300 * H));
    await mod.fresh();
    await mod.b.post(url(code, '/take'), {});
    setNow(new Date(START.getTime() + 355 * H));
    await mod.fresh();
    await deps.db.query('insert into account_locks (account_id, locked_at, set_disabled) values ($1, $2, false)', [seller.id, deps.clock()]);
    await deps.db.query("update site_flags set maintenance_since = $1, maintenance_kind = 'unplanned'", [deps.clock()]);
    const inMaintenance = await mod.b.post(url(code, '/freeze'), { side: 'seller', on: true, reason: 'no-reply' });
    expect({ status: inMaintenance.statusCode, error: errorOf(inMaintenance) }).toEqual({ status: 409, error: 'freeze-not-allowed' });
    await deps.db.query('update site_flags set maintenance_since = null, maintenance_kind = null');
    const res = await mod.b.post(url(code, '/freeze'), { side: 'seller', on: true, reason: 'no-reply' });
    expect(res.statusCode, res.body).toBe(200);
    expect(await activeFreezes(seller.id)).toHaveLength(1);
    const logged = await deps.db.query<{ detail: string }>("select detail from activity_log where trade_code = $1 and action = 'dispute.lock-override'", [code]);
    expect(logged.rows.map((r) => JSON.parse(r.detail))).toEqual([{ step: 'freeze' }]);
    await deps.db.query('update account_locks set unlocked_at = $2 where account_id = $1 and unlocked_at is null', [seller.id, deps.clock()]);
    setNow(START);
  });
});

describe('owner 30 Nov 2026: the case moderator reads evidence ciphertext (a video to play in staff-web)', () => {
  type Trader = Awaited<ReturnType<typeof newTrader>>;
  const bytes = (n: number) => {
    const b = Buffer.alloc(n);
    for (let i = 0; i < n; i += 65536) crypto.getRandomValues(b.subarray(i, Math.min(n, i + 65536)));
    return b;
  };
  const put = (who: Trader, code: string, id: string, query: string, payload: Buffer) =>
    trader.inject({ method: 'PUT', url: `/v1/trades/${code}/proofs/${id}?${query}`, headers: { origin: ORIGIN, 'content-type': 'application/octet-stream' }, cookies: who.browser.cookies, payload });

  it('the assigned moderator gets exactly the stored ciphertext of a video or picture piece of evidence, never cached', async () => {
    const mod = await staff('mod');
    const d = await disputed();
    await mod.b.post(url(d.code, '/take'), {});
    const video = newProofId();
    const vb = bytes(5 * 1024 * 1024);
    expect((await put(d.seller, d.code, video, 'kind=evidence&media=video', vb)).statusCode).toBe(204);
    const pic = newProofId();
    const pb = bytes(2048);
    expect((await put(d.buyer, d.code, pic, 'kind=evidence', pb)).statusCode).toBe(204);
    for (const [id, b, who] of [[video, vb, 'seller'], [pic, pb, 'buyer']] as const) {
      const res = await mod.b.get(url(d.code, `/proofs/${id}`));
      expect(res.statusCode, res.body).toBe(200);
      expect(res.headers['content-type']).toBe('application/octet-stream');
      expect(res.headers['cache-control']).toBe('no-store');
      expect(Buffer.compare(res.rawPayload, b)).toBe(0);
      // Review N5: the side that uploaded it, for the staff device to compare with the envelope's sender.
      expect(res.headers['x-x2f-uploader'], who).toBe(who);
    }
  });

  it('the same rule as the chat read: another moderator is forbidden-case, a closed case wrong-state, a helper refused', async () => {
    const mod = await staff('mod');
    const other = await staff('mod');
    const helper = await staff('helper');
    const d = await disputed();
    await mod.b.post(url(d.code, '/take'), {});
    const id = newProofId();
    expect((await put(d.buyer, d.code, id, 'kind=evidence&media=video', bytes(64))).statusCode).toBe(204);
    const o = await other.b.get(url(d.code, `/proofs/${id}`));
    expect(o.statusCode).toBe(403);
    expect(errorOf(o)).toBe('forbidden-case');
    expect((await helper.b.get(url(d.code, `/proofs/${id}`))).statusCode).toBe(403);
    await deps.db.query(`update disputes set status = 'closed', closed_at = now() where code = $1`, [d.code]);
    const closed = await mod.b.get(url(d.code, `/proofs/${id}`));
    expect(closed.statusCode).toBe(409);
    expect(errorOf(closed)).toBe('wrong-state');
  });

  it('a payment proof, an unblurred copy, another trade\'s evidence or an unknown id is 404; a bad id 400', async () => {
    const mod = await staff('mod');
    const d = await disputed();
    const e = await disputed();
    await mod.b.post(url(d.code, '/take'), {});
    const proof = newProofId();
    expect((await put(d.buyer, d.code, proof, 'kind=proof', bytes(64))).statusCode).toBe(204);
    const elsewhere = newProofId();
    expect((await put(e.buyer, e.code, elsewhere, 'kind=evidence', bytes(64))).statusCode).toBe(204);
    await mod.b.post(url(d.code, '/proof-request'), { side: 'seller' });
    const unblurred = newProofId();
    expect((await put(d.seller, d.code, unblurred, 'kind=unblurred', bytes(64))).statusCode).toBe(204);
    for (const id of [proof, elsewhere, unblurred, newProofId()]) expect((await mod.b.get(url(d.code, `/proofs/${id}`))).statusCode, id).toBe(404);
    expect((await mod.b.get(url(d.code, '/proofs/not-an-id'))).statusCode).toBe(400);
  });
});

describe('Task 11 tripwires (local tree only)', () => {
  const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));

  it('NEEDS_P4_CHAT_MEMBERSHIP (was NEEDS_P5_PROOF_ENVELOPE): proof storage has landed; staff read evidence ciphertext only, from proofs/, never plaintext or an unblurred copy', async () => {
    // Plan 5 Task 14 (wip/lead-proof-store, 12 Nov) stores proof ciphertexts (migration 580,
    // apps/api/src/proofs). The moderator's unblurred view still follows the key-membership design
    // (the proof key re-wrapped to the staff device key, decrypted in staff-web; NEVER bytes relayed
    // through this API, review 8 Nov I-1): until it lands there is no staff proof route and no
    // internal proof read, and a trader's GET of an `unblurred` proof is 404 (proofs.test.ts).
    // OPEN (lead): the proof-request route still asks the side the moderator names; whether it
    // should instead ask only a side that has uploaded a proof is a decision, not made here.
    const { readdirSync, readFileSync } = await import('node:fs');
    const dir = `${ROOT}apps/api/migrations/`;
    const sql = readdirSync(dir).map((f) => readFileSync(dir + f, 'utf8')).join('\n');
    expect(/create table\s+trade_proofs\b/i.test(sql)).toBe(true);
    const staff = readFileSync(`${ROOT}apps/api/src/disputes/staffRoutes.ts`, 'utf8');
    expect(staff).not.toMatch(/['`]\/staff\/v1\/disputes\/:code\/proof['`]/);
    // Review I2: the whole API tree, not only staffRoutes.ts and src/internal: only proofs/ and the
    // retention job list may name the proof tables, the store or a proof route (src/staff/*,
    // trades/held.ts and disputes/moderationClient.ts included).
    const SRC = `${ROOT}apps/api/src/`;
    const files = (readdirSync(SRC, { recursive: true }) as string[]).filter((f) => /\.ts$/.test(f)).map((f) => f.replace(/\\/g, '/'));
    expect(files).toEqual(expect.arrayContaining(['staff/app.ts', 'trades/held.ts', 'disputes/moderationClient.ts', 'disputes/staffRoutes.ts']));
    expect(files.some((f) => f.startsWith('internal/'))).toBe(true);
    for (const f of files) {
      if (f.startsWith('proofs/') || f === 'retentionJobs.ts') continue;
      const c = readFileSync(SRC + f, 'utf8');
      // Proof stack: the blur check's announce asks only whether a stored proof exists
      // (isStoredProof from the store, existence only); it names no table and reads no ciphertext.
      if (f === 'proof/blurCheck.ts') {
        expect(c, f).toMatch(/import \{ isStoredProof \} from '\.\.\/proofs\/store\.js';/);
        expect(c, f).not.toMatch(/trade_proofs|proof_id_tags|readableProof|ciphertext/);
        // Stack review S-M1: that one import and nothing else from the store (no second named import,
        // no namespace import), and no dynamic import(.
        expect(c.match(/proofs\/store/g), f).toHaveLength(1);
        expect(c, f).not.toMatch(/\bimport\s*\(/);
        continue;
      }
      expect(c, f).not.toMatch(/trade_proofs|proof_id_tags|readableProof|proofs\/store/);
      // The route lists (auth/frontDoor.ts, auth/hold.ts) name the trader's proof route; staff,
      // internal and dispute code never does.
      if (/^(staff|internal|disputes)\//.test(f) || f === 'trades/held.ts') expect(c, f).not.toMatch(/proofs\/:id/);
    }
    // Review I1: the GET's kind filter itself (a match on the import of readableProof proved nothing).
    const store = readFileSync(`${SRC}proofs/store.ts`, 'utf8');
    const readable = /export async function readableProof\b[\s\S]*?\n}/.exec(store)?.[0] ?? '';
    expect(readable).toMatch(/\bkind in \('proof', 'evidence'\)/);
    // Owner 30 Nov 2026: the one staff proof read (proofs/staffRoutes.ts) serves evidence ciphertext
    // only (never a payment proof's or the unblurred copy's), behind the chat read's own case rule.
    const evidence = /export async function readableEvidence\b[\s\S]*?\n}/.exec(store)?.[0] ?? '';
    expect(evidence).toMatch(/\bkind = 'evidence'/);
    expect(evidence).not.toMatch(/unblurred|'proof'/);
    const staffProofs = readFileSync(`${SRC}proofs/staffRoutes.ts`, 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
    expect(staffProofs.match(/app\.(get|post|put|delete|patch)\(/g)).toEqual(['app.get(']);
    expect(staffProofs).toMatch(/await staffMayReadEvidence\(req, code\);\s*const ciphertext = await readableEvidence\(db, code, id\);/);
    expect(staffProofs).not.toMatch(/readableProof|decrypt/);
    expect(existsSync(`${ROOT}packages/proof`)).toBe(true);
  });


});

describe('private moderator lanes (owner 27 Nov, private-mod-chat-2026-11-27)', () => {
  type Item = { id: string; senderRole: string; to: Lane | null; envelope: Record<string, unknown> };
  type Trader = Awaited<ReturnType<typeof newTrader>>;
  const envelopesOf = async (who: Trader, chat: string) => {
    const res = await who.browser.get(`/v1/chats/${chat}/envelopes?after=0`);
    expect(res.statusCode, res.body).toBe(200);
    return (res.json() as { envelopes: Item[] }).envelopes;
  };
  /** A trader's own private reply: v3 in a lane under that lane's key (the one it opened from its record). */
  async function reply(code: string, role: Lane, text: string, o: { seq: number }) {
    const c = moderation.chats.get(code)!;
    return sealPrivate({ trade: c.channel, from: role, to: role, seq: o.seq, type: 'chat.msg', payload: { text }, pk: c.lanes[role].pk, me: c.ids[role] });
  }
  /** A disputed trade whose case a moderator took and read (the read files both lanes). */
  async function readCase() {
    const mod = await staff('mod');
    const d = await disputed();
    await mod.b.post(url(d.code, '/take'), {});
    const res = await mod.b.post(url(d.code, '/chat'), { deviceKeyId: DEVICE_KEY_ID });
    expect(res.statusCode, res.body).toBe(200);
    return { ...d, mod };
  }
  const result = (r: { statusCode: number; body: string }) => ({ status: r.statusCode, error: errorOf(r) });

  it('the read files both lane records and returns each lane\'s wrap; each trader gets only its own record (404 no-lane before)', async () => {
    const mod = await staff('mod');
    const { code, chat, buyer, seller } = await disputed();
    await mod.b.post(url(code, '/take'), {});
    expect(result(await seller.browser.get(`/v1/chats/${chat}/lane`))).toEqual({ status: 404, error: 'no-lane' });
    const res = await mod.b.post(url(code, '/chat'), { deviceKeyId: DEVICE_KEY_ID });
    expect(res.statusCode, res.body).toBe(200);
    const a = res.json() as { lanes: Array<{ to: Lane; pkh: string; wrap: string; nextSeq: number; record: unknown }> };
    const c = moderation.chats.get(code)!;
    expect(a.lanes.map((l) => Object.keys(l).sort())).toEqual([['nextSeq', 'pkh', 'record', 'to', 'wrap'], ['nextSeq', 'pkh', 'record', 'to', 'wrap']]);
    expect(a.lanes.map((l) => [l.to, l.nextSeq])).toEqual([['buyer', 0], ['seller', 0]]);
    for (const l of a.lanes) expect(sodium.memcmp(await unwrapPrivateKey(DEVICE, l.wrap, l.pkh), c.lanes[l.to].pk)).toBe(true);
    // A2: each lane carries the moderator-signed record naming that lane and pkh, so staff-web can check it itself.
    for (const l of a.lanes) {
      const rec = await verifyPrivateLaneRecord(l.record, { chat: c.channel, participants: c.participants });
      expect([rec.to, rec.pkh]).toEqual([l.to, l.pkh]);
    }
    for (const [who, role] of [[buyer, 'buyer'], [seller, 'seller']] as const) {
      const got = await who.browser.get(`/v1/chats/${chat}/lane`);
      expect(got.statusCode, got.body).toBe(200);
      const rec = await verifyPrivateLaneRecord((got.json() as { record: unknown }).record, { chat: c.channel, participants: c.participants });
      expect(rec.to).toBe(role);
      expect(sodium.memcmp(await openPrivateLaneRecord(rec, c.ids[role]), c.lanes[role].pk)).toBe(true);
    }
    // A second read keeps one row per lane.
    expect((await mod.b.post(url(code, '/chat'), { deviceKeyId: DEVICE_KEY_ID })).statusCode).toBe(200);
    expect((await deps.db.query('select to_role from chat_private_lanes where chat = $1 order by to_role', [chat])).rows).toEqual([{ to_role: 'buyer' }, { to_role: 'seller' }]);
  });

  it('a lane record the attested moderator did not sign, or for another lane, is refused 502 and nothing is filed', async () => {
    const mod = await staff('mod');
    const { code, chat } = await disputed();
    await mod.b.post(url(code, '/take'), {});
    const stranger = await keyPair();
    const bads = [
      async (c: ChatSetup, to: Lane) => makePrivateLaneRecord({ chat: c.channel, to, pk: c.lanes[to].pk, mod: stranger, participants: { ...c.participants, mod: { signPublic: stranger.signPublic, boxPublic: stranger.boxPublic } } }),
      async (c: ChatSetup, to: Lane) => makePrivateLaneRecord({ chat: c.channel, to: to === 'buyer' ? 'seller' : 'buyer', pk: c.lanes[to].pk, mod: c.ids.mod, participants: c.participants }),
    ];
    for (const bad of bads) {
      moderation.laneRecord = bad;
      try {
        expect(result(await mod.b.post(url(code, '/chat'), { deviceKeyId: DEVICE_KEY_ID }))).toEqual({ status: 502, error: 'moderation-unavailable' });
      } finally {
        moderation.laneRecord = null;
      }
    }
    expect((await deps.db.query('select 1 from chat_private_lanes where chat = $1', [chat])).rows).toEqual([]);
  });

  it('a private message is stored in its lane, logged with `to`, told to that trader only, read by that trader and the audit read, never by the other', async () => {
    const mod = await staff('mod');
    const { code, chat, buyer, seller } = await disputed();
    await mod.b.post(url(code, '/take'), {});
    // Before any read the lane is not filed: refused before anything is logged or asked.
    expect(result(await mod.b.post(url(code, '/messages'), await msg(code, 'Too early.', { to: 'seller' })))).toEqual({ status: 409, error: 'no-lane' });
    expect((await logOf(code)).filter((e) => e.action === 'chat.message-requested')).toEqual([]);
    expect((await mod.b.post(url(code, '/messages'), { ...(await msg(code, 'x', { to: 'seller' })), to: 'mod' })).statusCode).toBe(400);
    await mod.b.post(url(code, '/chat'), { deviceKeyId: DEVICE_KEY_ID });
    const lastBefore = (await deps.db.query<{ last_message_at: Date | null }>('select last_message_at from chats where code = $1', [chat])).rows[0]!.last_message_at;
    const sb = stream(buyer.id);
    const ss = stream(seller.id);
    try {
      const res = await mod.b.post(url(code, '/messages'), await msg(code, 'Seller, only you see this.', { to: 'seller' }));
      expect(res.statusCode, res.body).toBe(201);
      expect(eventsOf(ss.frames, 'chat')).toEqual([{ type: 'chat', chat }]);
      expect(eventsOf(sb.frames, 'chat')).toEqual([]);
    } finally {
      sb.stop();
      ss.stop();
    }
    const stored = (await deps.db.query<{ id: string; to_role: string; seq: string }>("select id::text as id, to_role, seq::text as seq from chat_envelopes where chat = $1 and sender_role = 'mod'", [chat])).rows;
    expect(stored.map((r) => [r.to_role, r.seq])).toEqual([['seller', '0']]);
    const sent = (await logOf(code)).filter((e) => e.action === 'chat.message-sent');
    expect(sent.map((e) => JSON.parse(e.detail))).toEqual([{ envelopeId: stored[0]!.id, to: 'seller' }]);
    // The dispute's reply, as a shared message is; the other trader's chat list does not move.
    expect((await loadDispute(deps.db, code))!.firstReplyAt).toEqual(START);
    expect((await deps.db.query<{ last_message_at: Date | null }>('select last_message_at from chats where code = $1', [chat])).rows[0]!.last_message_at).toEqual(lastBefore);

    const c = moderation.chats.get(code)!;
    const mine = (await envelopesOf(seller, chat)).filter((e) => e.senderRole === 'mod');
    expect(mine.map((e) => e.to)).toEqual(['seller']);
    expect(await openPrivate(mine[0]!.envelope, { pk: c.lanes.seller.pk, trade: c.channel, to: 'seller', participants: c.participants, guard: new ReplayGuard(c.channel) }))
      .toEqual({ from: 'mod', to: 'seller', type: 'chat.msg', payload: { text: 'Seller, only you see this.' } });
    expect((await envelopesOf(buyer, chat)).filter((e) => e.senderRole === 'mod')).toEqual([]);
    // A shared message next starts the shared seq at 0 (the lanes count apart) and reaches both.
    expect((await mod.b.post(url(code, '/messages'), await msg(code, 'To both.'))).statusCode).toBe(201);
    expect((await envelopesOf(buyer, chat)).filter((e) => e.senderRole === 'mod').map((e) => [e.to, e.envelope['seq']])).toEqual([[null, 0]]);
    // The audit read sees every lane, each item naming its lane.
    const audit = (await mod.b.post(url(code, '/chat'), { deviceKeyId: DEVICE_KEY_ID })).json() as { envelopes: Item[]; lanes: Array<{ to: Lane; nextSeq: number }> };
    expect(audit.envelopes.filter((e) => e.senderRole === 'mod').map((e) => e.to)).toEqual(['seller', null]);
    expect(audit.lanes.map((l) => [l.to, l.nextSeq])).toEqual([['buyer', 0], ['seller', 1]]);
    // A lane seq the moderation process says is stale passes its next seq on.
    const stale = await mod.b.post(url(code, '/messages'), await msg(code, 'Again.', { to: 'seller', seq: 0 }));
    expect({ ...result(stale), next: (stale.json() as { nextSeq?: number }).nextSeq }).toEqual({ status: 409, error: 'stale-seq', next: 1 });
  });

  it('a trader replies privately only in its own lane, only once the moderator wrote there, only while the dispute is open; lane seqs are independent', async () => {
    const { code, chat, buyer, seller, mod } = await readCase();
    const post = (who: Trader, body: unknown) => who.browser.post(`/v1/chats/${chat}/envelopes`, body);
    // D2: nothing from the moderator in the seller's lane yet.
    expect(result(await post(seller, await reply(code, 'seller', 'Hi', { seq: 0 })))).toEqual({ status: 409, error: 'lane-not-open' });
    expect((await mod.b.post(url(code, '/messages'), await msg(code, 'Seller?', { to: 'seller' }))).statusCode).toBe(201);
    // Another lane, or a lane the moderator has not written in, is refused.
    // (The protocol will not seal it, so the shape is moved by hand; the API checks the shape only.)
    expect(result(await post(seller, { ...(await reply(code, 'seller', 'Hi', { seq: 0 })), to: 'buyer' }))).toEqual({ status: 400, error: 'wrong-lane' });
    expect(result(await post(buyer, await reply(code, 'buyer', 'Me too', { seq: 0 })))).toEqual({ status: 409, error: 'lane-not-open' });
    const sb = stream(buyer.id);
    const ss = stream(seller.id);
    try {
      const ok = await post(seller, await reply(code, 'seller', 'Only to you.', { seq: 0 }));
      expect(ok.statusCode, ok.body).toBe(201);
      expect(eventsOf(ss.frames, 'chat')).toEqual([{ type: 'chat', chat }]);
      expect(eventsOf(sb.frames, 'chat')).toEqual([]);
    } finally {
      sb.stop();
      ss.stop();
    }
    expect(result(await post(seller, await reply(code, 'seller', 'Again', { seq: 0 })))).toEqual({ status: 409, error: 'stale-seq' });
    // The seller's shared seq is untouched by its lane: a shared v2 at seq 0 is taken.
    const c = moderation.chats.get(code)!;
    const shared = await signChatEnvelope(await encryptChat({ trade: c.channel, from: 'seller', seq: 0, type: 'chat.msg', payload: { text: 'To both.' }, tk: c.tk }), c.ids.seller);
    expect((await post(seller, shared)).statusCode).toBe(201);
    const rows = (await deps.db.query<{ sender_role: string; to_role: string | null; seq: string }>('select sender_role, to_role, seq::text as seq from chat_envelopes where chat = $1 order by id', [chat])).rows;
    expect(rows.map((r) => [r.sender_role, r.to_role, r.seq])).toEqual([['mod', 'seller', '0'], ['seller', 'seller', '0'], ['seller', null, '0']]);
    // The buyer sees the seller's shared message only.
    expect((await envelopesOf(buyer, chat)).map((e) => [e.senderRole, e.to])).toEqual([['seller', null]]);
    const own = (await envelopesOf(seller, chat)).find((e) => e.senderRole === 'seller' && e.to === 'seller')!;
    expect(await openPrivate(own.envelope, { pk: c.lanes.seller.pk, trade: c.channel, to: 'seller', participants: c.participants, guard: new ReplayGuard(c.channel) }))
      .toEqual({ from: 'seller', to: 'seller', type: 'chat.msg', payload: { text: 'Only to you.' } });
    // A closed dispute ends the lane.
    await deps.db.query(`update disputes set status = 'closed', closed_at = $2 where code = $1`, [code, START]);
    expect(result(await post(seller, await reply(code, 'seller', 'Late', { seq: 1 })))).toEqual({ status: 409, error: 'lane-closed' });
  });

  it('a trader\'s v3 before the lane is filed is no-lane, and a v3 in a chat with no key is refused as a body of the wrong version', async () => {
    const { code, chat, seller } = await disputed();
    expect(result(await seller.browser.post(`/v1/chats/${chat}/envelopes`, await reply(code, 'seller', 'Hi', { seq: 0 })))).toEqual({ status: 409, error: 'no-lane' });
    await deps.db.query('delete from chat_keys where chat = $1', [chat]);
    expect(result(await seller.browser.post(`/v1/chats/${chat}/envelopes`, await reply(code, 'seller', 'Hi', { seq: 0 })))).toEqual({ status: 400, error: 'bad-request' });
  });
});

// PR #41 / #44 follow-up tests: the server never hands one trader's private lane (seller-only,
// buyer-only, or a trader's private reply to the moderator) to the other trader, through any read,
// cursor, or after the dispute moves on; only staff who may work the case write in a lane (which is
// where the moderator's private-mode switch, `chat.mode`, travels: the API sees ciphertext only, so
// who may write in a lane is the server-side half of "only the moderator changes the mode").
describe('private lanes: what the other trader never gets (PR #41/#44 follow-up tests)', () => {
  type Item = { id: string; senderRole: string; to: Lane | null; envelope: Record<string, unknown> };
  type Trader = Awaited<ReturnType<typeof newTrader>>;
  const result = (r: { statusCode: number; body: string }) => ({ status: r.statusCode, error: errorOf(r) });
  const read = async (who: Trader, chat: string, after = '0') => {
    const res = await who.browser.get(`/v1/chats/${chat}/envelopes?after=${after}`);
    expect(res.statusCode, res.body).toBe(200);
    return { items: (res.json() as { envelopes: Item[] }).envelopes, body: res.body };
  };
  const reply = async (code: string, role: Lane, text: string, seq: number) => {
    const c = moderation.chats.get(code)!;
    return sealPrivate({ trade: c.channel, from: role, to: role, seq, type: 'chat.msg', payload: { text }, pk: c.lanes[role].pk, me: c.ids[role] });
  };
  /** A private-mode switch as staff-web seals it (sealModeMessage): v3 `chat.mode` `{ on }` in one lane. */
  const modeMsg = async (code: string, to: Lane, on: boolean) => {
    const c = moderation.chats.get(code)!;
    const body = await encryptPrivate({ trade: c.channel, from: 'mod', to, seq: c.lanes[to].seq, type: 'chat.mode', payload: { on }, pk: c.lanes[to].pk });
    const cs = await makeModPrivateCountersign({ body, requestId: randomUUID().replace(/-/g, ''), issuedAt: new Date(deps.clock().getTime()).toISOString(), me: DEVICE });
    return { deviceKeyId: DEVICE_KEY_ID, to, seq: body.seq, nonce: body.nonce, ct: body.ct, ctSha256: cs.ctSha256, requestId: cs.requestId, issuedAt: cs.issuedAt, sig: cs.sig };
  };
  async function readCase() {
    // The case first: it sets the clock, and the moderator's session starts at that time.
    const d = await disputed();
    const mod = await staff('mod');
    expect((await mod.b.post(url(d.code, '/take'), {})).statusCode).toBe(200);
    const res = await mod.b.post(url(d.code, '/chat'), { deviceKeyId: DEVICE_KEY_ID });
    expect(res.statusCode, res.body).toBe(200);
    return { ...d, mod };
  }
  /** Both lanes busy: mode on and a message in each, a private reply from each trader, and one shared line. */
  async function busyLanes() {
    const d = await readCase();
    const { code, chat, mod, buyer, seller } = d;
    for (const to of ['seller', 'buyer'] as const) {
      expect((await mod.b.post(url(code, '/messages'), await modeMsg(code, to, true))).statusCode).toBe(201);
      expect((await mod.b.post(url(code, '/messages'), await msg(code, `${to}, only you.`, { to }))).statusCode).toBe(201);
    }
    expect((await buyer.browser.post(`/v1/chats/${chat}/envelopes`, await reply(code, 'buyer', 'Buyer to mod only', 0))).statusCode).toBe(201);
    expect((await seller.browser.post(`/v1/chats/${chat}/envelopes`, await reply(code, 'seller', 'Seller to mod only', 0))).statusCode).toBe(201);
    expect((await mod.b.post(url(code, '/messages'), await msg(code, 'To both.'))).statusCode).toBe(201);
    const lane = async (to: Lane) =>
      (await deps.db.query<{ id: string; ct: string }>("select id::text as id, envelope->>'ct' as ct from chat_envelopes where chat = $1 and to_role = $2 order by id", [chat, to])).rows;
    return { ...d, lanes: { buyer: await lane('buyer'), seller: await lane('seller') } };
  }

  it('seller-only and buyer-only lanes, mode switches and private replies: each trader reads the shared chat and its own lane only', async () => {
    const { chat, buyer, seller, lanes } = await busyLanes();
    // mode on, the message, and the trader's own reply: three per lane.
    expect([lanes.buyer.length, lanes.seller.length]).toEqual([3, 3]);
    for (const [who, own, other] of [[buyer, 'buyer', 'seller'], [seller, 'seller', 'buyer']] as const) {
      const { items, body } = await read(who, chat);
      expect(items.map((e) => [e.senderRole, e.to])).toEqual([['mod', own], ['mod', own], [own, own], ['mod', null]]);
      // Not one byte of the other lane: no id, no ciphertext.
      for (const e of lanes[other]) {
        expect(items.some((i) => i.id === e.id)).toBe(false);
        expect(body).not.toContain(e.ct);
      }
    }
  });

  it('no `after` cursor reaches the other lane: a cursor just before each of its envelopes skips it', async () => {
    const { chat, buyer, seller, lanes } = await busyLanes();
    for (const [who, other] of [[buyer, 'seller'], [seller, 'buyer']] as const) {
      for (const e of lanes[other]) {
        const { items } = await read(who, chat, (BigInt(e.id) - 1n).toString());
        expect(items.every((i) => i.to === null || i.to !== other)).toBe(true);
        expect(items.some((i) => i.id === e.id)).toBe(false);
      }
    }
  });

  it('the other trader still sees no lane after the dispute closes; the lane record stays its own trader\'s', async () => {
    const { code, chat, buyer, seller, lanes } = await busyLanes();
    await deps.db.query(`update disputes set status = 'closed', closed_at = $2 where code = $1`, [code, START]);
    expect((await read(buyer, chat)).items.map((e) => e.to)).toEqual(['buyer', 'buyer', 'buyer', null]);
    expect((await read(seller, chat)).items.map((e) => e.to)).toEqual(['seller', 'seller', 'seller', null]);
    expect((await read(buyer, chat)).body).not.toContain(lanes.seller[1]!.ct);
    const c = moderation.chats.get(code)!;
    for (const [who, role] of [[buyer, 'buyer'], [seller, 'seller']] as const) {
      const got = await who.browser.get(`/v1/chats/${chat}/lane`);
      expect(got.statusCode).toBe(200);
      expect((await verifyPrivateLaneRecord((got.json() as { record: unknown }).record, { chat: c.channel, participants: c.participants })).to).toBe(role);
    }
  });

  it('a trader outside the chat reads neither the envelopes nor a lane record', async () => {
    const { chat } = await busyLanes();
    const outsider = await newTrader();
    expect((await outsider.browser.post('/t/login', { accountId: outsider.id })).statusCode).toBe(200);
    for (const path of [`/v1/chats/${chat}/envelopes?after=0`, `/v1/chats/${chat}/lane`]) {
      const res = await outsider.browser.get(path);
      expect(res.statusCode, path).toBe(404);
      expect(res.body).not.toContain('envelope');
    }
  });

  it('a trader cannot write as the moderator or as the other trader in a lane, so cannot switch anyone\'s private mode', async () => {
    const { code, chat, seller, lanes } = await busyLanes();
    const post = (body: unknown) => seller.browser.post(`/v1/chats/${chat}/envelopes`, body);
    const own = await reply(code, 'seller', 'x', 1);
    // As the moderator, in either lane.
    expect(result(await post({ ...own, from: 'mod' }))).toEqual({ status: 400, error: 'wrong-sender' });
    expect(result(await post({ ...own, from: 'mod', to: 'buyer' }))).toEqual({ status: 400, error: 'wrong-sender' });
    // As the buyer in the buyer's lane, or as itself in the buyer's lane.
    expect(result(await post({ ...own, from: 'buyer', to: 'buyer' }))).toEqual({ status: 400, error: 'wrong-sender' });
    expect(result(await post({ ...own, to: 'buyer' }))).toEqual({ status: 400, error: 'wrong-lane' });
    // Nothing new in the buyer's lane.
    expect((await deps.db.query("select count(*)::int as n from chat_envelopes where chat = $1 and to_role = 'buyer'", [chat])).rows[0]).toEqual({ n: lanes.buyer.length });
  });

  it('only staff who may work the case write in a lane (a mode switch included); an unassigned moderator is refused and nothing is stored', async () => {
    const { code, chat, seller } = await readCase();
    const stranger = await staff('mod');
    for (const body of [await modeMsg(code, 'seller', true), await msg(code, 'Psst.', { to: 'seller' })]) {
      expect(result(await stranger.b.post(url(code, '/messages'), body))).toEqual({ status: 403, error: 'forbidden-case' });
    }
    expect((await deps.db.query("select count(*)::int as n from chat_envelopes where chat = $1 and to_role is not null", [chat])).rows[0]).toEqual({ n: 0 });
    // The lane is still not open to the seller (D2): nobody with the right to work the case wrote there.
    expect(result(await seller.browser.post(`/v1/chats/${chat}/envelopes`, await reply(code, 'seller', 'Hi', 0)))).toEqual({ status: 409, error: 'lane-not-open' });
  });

  it('a closed case takes no more lane messages or mode switches from its moderator', async () => {
    const { code, chat, mod } = await readCase();
    await deps.db.query(`update disputes set status = 'closed', closed_at = $2 where code = $1`, [code, START]);
    expect(result(await mod.b.post(url(code, '/messages'), await modeMsg(code, 'buyer', false)))).toEqual({ status: 409, error: 'wrong-state' });
    expect((await deps.db.query("select count(*)::int as n from chat_envelopes where chat = $1 and to_role is not null", [chat])).rows[0]).toEqual({ n: 0 });
  });

  it('a chat.mode-only post (mode: true) logs mode: true without setting firstReplyAt; explicit mode: false sets firstReplyAt; bad mode or oversize ct is 400 (fix-mode-firstreply)', async () => {
    const { code, mod } = await readCase();
    expect((await loadDispute(deps.db, code))!.firstReplyAt).toBeNull();

    // Validation: mode must be boolean, mode: true requires a private lane (`to`) and smallest pad bucket (ct.length === 364).
    const modeBody = await modeMsg(code, 'buyer', true);
    expect(modeBody.ct.length).toBe(364);
    expect(result(await mod.b.post(url(code, '/messages'), { ...modeBody, mode: 'yes' }))).toEqual({ status: 400, error: 'bad-request' });
    const sharedBody = await msg(code, 'Not a lane');
    expect(result(await mod.b.post(url(code, '/messages'), { ...sharedBody, mode: true }))).toEqual({ status: 400, error: 'bad-request' });
    const longLaneBody = await msg(code, 'x'.repeat(300), { to: 'buyer' });
    expect(longLaneBody.ct.length).toBeGreaterThan(364);
    expect(result(await mod.b.post(url(code, '/messages'), { ...longLaneBody, mode: true }))).toEqual({ status: 400, error: 'bad-request' });

    // Posting chat.mode with mode: true succeeds (201), logs mode: true, and does not set firstReplyAt.
    const modeRes = await mod.b.post(url(code, '/messages'), { ...modeBody, mode: true });
    expect(modeRes.statusCode, modeRes.body).toBe(201);
    expect((await loadDispute(deps.db, code))!.firstReplyAt).toBeNull();

    // Posting a private lane message with explicit mode: false sets firstReplyAt and omits mode in the audit log.
    const msgRes = await mod.b.post(url(code, '/messages'), { ...(await msg(code, 'Hello buyer', { to: 'buyer' })), mode: false });
    expect(msgRes.statusCode, msgRes.body).toBe(201);
    expect((await loadDispute(deps.db, code))!.firstReplyAt).not.toBeNull();

    const sentLogs = (
      await deps.db.query<{ detail: string }>(
        "select detail from activity_log where trade_code = $1 and action = 'chat.message-sent' order by id",
        [code],
      )
    ).rows.map((r) => JSON.parse(r.detail) as Record<string, unknown>);
    expect(sentLogs).toHaveLength(2);
    expect(sentLogs[0]).toMatchObject({ to: 'buyer', mode: true });
    expect(sentLogs[1]).toMatchObject({ to: 'buyer' });
    expect('mode' in sentLogs[1]!).toBe(false);

    const reqLogs = (
      await deps.db.query<{ detail: string }>(
        "select detail from activity_log where trade_code = $1 and action = 'chat.message-requested' order by id",
        [code],
      )
    ).rows.map((r) => JSON.parse(r.detail) as Record<string, unknown>);
    expect(reqLogs).toEqual([{ to: 'buyer', mode: true }, { to: 'buyer' }]);
  });
});
