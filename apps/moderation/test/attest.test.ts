import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { newTradeCode, type Role } from '@x2f/core';
import type { PartyHandle } from '@x2f/escrow';
import { generateIdentity, type Identity } from '@x2f/protocol';
import {
  attestationBytes,
  channelFor,
  identityProofBytes,
  INTERNAL_AT_HEADER,
  INTERNAL_SIG_HEADER,
  internalSignedBytes,
  isAttestedTerms,
  LIEN_BUYER_KEEPS_ATOMIC,
  LIEN_DEFAULT_RATE_BPS,
  LIEN_RECOVERY_MIN_ATOMIC,
  expectedRecovery,
  expectedSellerRecovery,
  lienStatementValid,
  signRecoveryAddress,
  verifyAttestation,
  type Attestation,
  type LienStatement,
  type AttestedTerms,
  type ConfirmedDeal,
  type ModPartyArgs,
} from '@x2f/trade';
import sodium from 'libsodium-wrappers';
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import {
  loadParty,
  modSubkey,
  open,
  relayRegisterMessage,
  startModeration,
  type Fetch,
  type ModerationDeps,
  type ModerationHandle,
  type WorkItem,
} from '../src/main.js';
import { checkLienRecoveries, freeLienRecoveries, LienRefused, recordLienRecovery } from '../src/lienRecovery.js';
import { MOD_TEMPLATE_DB } from './setup/postgres.js';

const API = 'http://api-internal.test';
const RELAY = 'http://relay-admin.test';
const NOW = new Date('2026-10-24T12:00:00Z');
/** The trade record's terms, as the API's work list hands them over (lead answer 4). */
const TERMS: AttestedTerms = {
  deal: { poster: 'seller', takeAmountAtomic: '250000000000', currency: 'USD', centsPerXmr: '16250', maxFiatCents: '100000', methodId: 'ZELLE', instructionsSha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855' },
  payWindowMin: 90,
  buyerPayout: '4'.padEnd(95, 'B'),
  sellerRefund: '8'.padEnd(95, 'S'),
};
const DEAL: ConfirmedDeal = { poster: 'seller', takeAmountAtomic: 250_000_000_000n, currency: 'USD', centsPerXmr: 16_250n, maxFiatCents: 100_000n };
const ownAddress = (role: 'buyer' | 'seller'): string => (role === 'buyer' ? TERMS.buyerPayout : TERMS.sellerRefund);

let db: pg.Pool;
let dbName: string;
let keystoreKey: Uint8Array;
let modSign: { public: string; secret: Uint8Array };

beforeAll(async () => {
  await sodium.ready;
  dbName = `x2f_mod_t_${randomBytes(8).toString('hex')}`;
  const admin = new pg.Client({ connectionString: `${inject('modPgUrl')}/postgres` });
  await admin.connect();
  try {
    await admin.query(`create database ${dbName} template ${MOD_TEMPLATE_DB}`);
  } finally {
    await admin.end();
  }
  db = new pg.Pool({ connectionString: `${inject('modPgUrl')}/${dbName}`, max: 4 });
  keystoreKey = new Uint8Array(randomBytes(32));
  const kp = sodium.crypto_sign_keypair();
  modSign = { public: sodium.to_hex(kp.publicKey), secret: kp.privateKey };
});

afterAll(async () => {
  await db.end();
});

const sha256Hex = (s: string): string => createHash('sha256').update(s).digest('hex');

/** A trader's own identity and its registration proof for one slot of one trade. */
async function trader(code: string, role: 'buyer' | 'seller'): Promise<{ id: Identity; reg: WorkItem['participants']['buyer'] }> {
  const id = await generateIdentity();
  const proof = sodium.to_hex(sodium.crypto_sign_detached(identityProofBytes(code, role, id.signPublic, id.boxPublic), id.signSecret));
  return { id, reg: { signPublic: id.signPublic, boxPublic: id.boxPublic, proof } };
}

/**
 * A stand-in for the API's internal listener and the relay's admin listener, reached only through
 * the injected fetch. It CHECKS every moderation signature exactly as the real listeners do, and
 * records what was posted.
 */
function fakeNetwork(work: () => WorkItem[], watch?: () => unknown[], o: { attestationStatus?: () => number } = {}) {
  const reports: Array<{ attestation: Attestation; sig: string }> = [];
  const registered: Array<{ channel: string; signPublics: Record<Role, string> }> = [];
  const refused: string[] = [];
  /** Terminal `refused` reports posted to the API (signed like every internal request). */
  const refusals: Array<{ trade: string; reason: string }> = [];
  /** Review B1: the moderation service's signed lien statements, posted after an attestation. */
  const lienStatements: Array<{ statement: LienStatement; sig: string }> = [];
  /** The watcher's reports (chain, settled, ...), when a watch list is served. */
  const watchReports: Array<{ kind: string; trade: string }> = [];
  /** Attestations the fake API refused, as the real report route does (bad-attestation, terms-mismatch). */
  const badAttestations: Array<{ trade: string; error: string }> = [];
  const modKey = sodium.from_hex(modSign.public);
  const fetch: Fetch = async (url, init) => {
    const reply = (status: number, body: unknown = {}) => ({ status, json: async () => body });
    const u = new URL(url);
    if (u.origin === API) {
      const at = Number(init.headers[INTERNAL_AT_HEADER]);
      const sig = init.headers[INTERNAL_SIG_HEADER];
      const msg = internalSignedBytes({ method: init.method, path: u.pathname, at, bodyHash: sha256Hex(init.body ?? '') });
      if (!sig || !sodium.crypto_sign_verify_detached(sodium.from_base64(sig, sodium.base64_variants.ORIGINAL), msg, modKey)) {
        refused.push(u.pathname);
        return reply(401);
      }
      if (init.method === 'GET' && u.pathname === '/internal/v1/work') return reply(200, { work: work() });
      if (init.method === 'GET' && u.pathname === '/internal/v1/watch' && watch) return reply(200, { trades: watch() });
      if (init.method === 'POST' && u.pathname === '/internal/v1/reports') {
        const body = JSON.parse(init.body ?? '{}') as { kind: string; attestation: Attestation; sig: string; trade: string; reason: string; statement: LienStatement };
        if (watch && body.kind !== 'attestation' && body.kind !== 'refused' && body.kind !== 'lien-statement') watchReports.push({ kind: body.kind, trade: body.trade });
        else if (body.kind === 'refused') refusals.push({ trade: body.trade, reason: body.reason });
        else if (body.kind === 'lien-statement') lienStatements.push({ statement: body.statement, sig: body.sig });
        else {
          // As the API's report route (apps/api/src/internal/routes.ts): the signature over the
          // attestation and the terms' shape (isAttestedTerms), else 400 bad-attestation.
          const a = body.attestation;
          const sigOk = typeof body.sig === 'string' && sodium.crypto_sign_verify_detached(sodium.from_hex(body.sig), attestationBytes(a), modKey);
          if (!sigOk || !isAttestedTerms(a.terms)) {
            badAttestations.push({ trade: a?.trade, error: 'bad-attestation' });
            return reply(400, { error: 'bad-attestation' });
          }
          const status = o.attestationStatus?.() ?? 201;
          if (status !== 201) return reply(status, { error: 'refused' });
          reports.push({ attestation: body.attestation, sig: body.sig });
        }
        return reply(201, { ok: true });
      }
      return reply(404);
    }
    if (u.origin === RELAY && u.pathname === '/v1/admin/trades') {
      const body = JSON.parse(init.body ?? '{}') as { channel: string; signPublics: Record<Role, string>; at: number; sig: string };
      const msg = relayRegisterMessage({ channel: body.channel, signPublics: body.signPublics, at: body.at });
      if (!sodium.crypto_sign_verify_detached(sodium.from_base64(body.sig, sodium.base64_variants.ORIGINAL), msg, modKey)) {
        refused.push('relay');
        return reply(401);
      }
      if (registered.some((r) => r.channel === body.channel)) return reply(409, { error: 'exists' });
      registered.push({ channel: body.channel, signPublics: body.signPublics });
      return reply(201, { ok: true });
    }
    if (u.origin === RELAY && u.pathname === '/v1/admin/trades/close' && watch) return reply(200, { ok: true });
    return reply(404);
  };
  return { fetch, reports, registered, refused, refusals, lienStatements, watchReports, badAttestations };
}

/** The running service: one at a time (instance lock, security review 7 Nov finding 2), so a new start is a restart. */
const live: ModerationHandle[] = [];
afterEach(async () => {
  await Promise.all(live.splice(0).map((h) => h.stop()));
});

async function moderation(
  fetch: Fetch,
  runParty: (a: ModPartyArgs) => void = () => {},
  log?: (e: { reason: string }) => void,
  extra: Pick<ModerationDeps, 'lienRulings' | 'lienRates' | 'now' | 'intervalMs' | 'startParty'> & { lienRecovery?: boolean | 'unset'; db?: pg.Pool } = {},
): Promise<ModerationHandle> {
  // Re-review N1: the lien suites run with MOD_LIEN_RECOVERY=on unless they say otherwise; 'unset' leaves the option out (the production default).
  const { lienRecovery = true, db: modDb = db, ...deps } = extra;
  await Promise.all(live.splice(0).map((h) => h.stop()));
  const h = await startModeration(
    {
      apiInternalUrl: API,
      relayAdminUrl: RELAY,
      daemonUri: 'http://127.0.0.1:1',
      db: modDb,
      keystoreKey,
      signingSecret: modSign.secret,
      feeWallet: '5'.repeat(95),
      payrollWallet: '6'.repeat(95),
      relayUrl: 'ws://relay.test',
      network: 'regtest',
      ...(lienRecovery === 'unset' ? {} : { lienRecovery }),
    },
    { fetch, runParty, now: () => NOW, intervalMs: 0, watchIntervalMs: 0, ...(log ? { log } : {}), ...deps },
  );
  live.push(h);
  return h;
}

describe('attesting a trade', () => {
  it('signs, registers both channels and posts an attestation both real traders accept', async () => {
    const code = newTradeCode();
    const buyer = await trader(code, 'buyer');
    const seller = await trader(code, 'seller');
    const net = fakeNetwork(() => [{ trade: code, participants: { buyer: buyer.reg, seller: seller.reg }, terms: TERMS }]);
    const mod = await moderation(net.fetch);
    expect(await mod.tick()).toEqual([code]);
    expect(net.refused).toEqual([]);

    const report = net.reports.find((r) => r.attestation.trade === code)!;
    expect(report).toBeDefined();
    for (const [role, t] of [['buyer', buyer], ['seller', seller]] as const) {
      await expect(
        verifyAttestation(report.attestation, report.sig, modSign.public, { trade: code, role, signPublic: t.id.signPublic, boxPublic: t.id.boxPublic, deal: DEAL, ownAddress: ownAddress(role), identityCreatedAt: NOW.getTime() }),
      ).resolves.toBeUndefined();
    }
    const channels = net.registered.map((r) => r.channel);
    expect(channels).toContain(await channelFor(code, 'escrow'));
    expect(channels).toContain(await channelFor(code, 'signals'));
    // Posting again after a restart re-sends the SAME attestation, never a new mod identity.
    const again = fakeNetwork(() => [{ trade: code, participants: { buyer: buyer.reg, seller: seller.reg }, terms: TERMS }]);
    await (await moderation(again.fetch)).tick();
    expect(again.reports[0]).toEqual(report);
    await mod.stop();
  });

  it('attests nothing when a proof does not verify', async () => {
    const code = newTradeCode();
    const buyer = await trader(code, 'buyer');
    const seller = await trader(code, 'seller');
    const forged = { ...seller.reg, proof: sodium.to_hex(sodium.randombytes_buf(64)) };
    const net = fakeNetwork(() => [{ trade: code, participants: { buyer: buyer.reg, seller: forged }, terms: TERMS }]);
    expect(await (await moderation(net.fetch)).tick()).toEqual([]);
    expect(net.reports).toHaveLength(0);
    expect(net.registered).toHaveLength(0);
    // The refusal is final and reported, so the API drops the trade from work.
    expect(net.refusals).toEqual([{ trade: code, reason: 'bad-proof' }]);
    expect(net.refused).toEqual([]);
    const { rows } = await db.query('select 1 from signed_terms where trade = $1', [code]);
    expect(rows).toHaveLength(0);
  });

  it('signs the terms from the work item, and both traders refuse an attestation whose deal or own address differs', async () => {
    const code = newTradeCode();
    const buyer = await trader(code, 'buyer');
    const seller = await trader(code, 'seller');
    const net = fakeNetwork(() => [{ trade: code, participants: { buyer: buyer.reg, seller: seller.reg }, terms: TERMS }]);
    expect(await (await moderation(net.fetch)).tick()).toEqual([code]);
    const report = net.reports.find((r) => r.attestation.trade === code)!;
    expect(report.attestation.terms).toEqual(TERMS);
    const me = { trade: code, role: 'buyer' as const, signPublic: buyer.id.signPublic, boxPublic: buyer.id.boxPublic, identityCreatedAt: NOW.getTime() };
    // The time to pay is signed as the work item gave it; a device shown another one refuses it.
    await expect(verifyAttestation(report.attestation, report.sig, modSign.public, { ...me, deal: DEAL, ownAddress: TERMS.buyerPayout, payWindowMin: TERMS.payWindowMin }))
      .resolves.toBeUndefined();
    await expect(verifyAttestation(report.attestation, report.sig, modSign.public, { ...me, deal: DEAL, ownAddress: TERMS.buyerPayout, payWindowMin: 1440 }))
      .rejects.toMatchObject({ code: 'wrong-terms' });
    await expect(verifyAttestation(report.attestation, report.sig, modSign.public, { ...me, deal: { ...DEAL, centsPerXmr: 1n }, ownAddress: TERMS.buyerPayout }))
      .rejects.toMatchObject({ code: 'wrong-terms' });
    await expect(verifyAttestation(report.attestation, report.sig, modSign.public, { ...me, deal: DEAL, ownAddress: TERMS.sellerRefund }))
      .rejects.toMatchObject({ code: 'wrong-terms' });
  });

  it('skips work with missing or malformed terms (logged bad-terms, never a final refusal) and signs nothing (review M3)', async () => {
    const { payWindowMin: _p, ...noPayWindow } = TERMS; // a work item from an API before the time to pay joined the terms
    const bad: unknown[] = [
      undefined, null, { ...TERMS, buyerPayout: '' }, { ...TERMS, deal: { ...TERMS.deal, takeAmountAtomic: '01' } }, { ...TERMS, extra: 1 },
      noPayWindow, { ...TERMS, payWindowMin: 0 }, { ...TERMS, payWindowMin: 1441 }, { ...TERMS, payWindowMin: '90' },
    ];
    for (const terms of bad) {
      const code = newTradeCode();
      const buyer = await trader(code, 'buyer');
      const seller = await trader(code, 'seller');
      const reasons: string[] = [];
      const net = fakeNetwork(() => [{ trade: code, participants: { buyer: buyer.reg, seller: seller.reg }, terms } as unknown as WorkItem]);
      const mod = await moderation(net.fetch, () => {}, (e) => void reasons.push(e.reason));
      expect(await mod.tick()).toEqual([]);
      expect(net.reports).toHaveLength(0);
      expect(net.refusals).toEqual([]);
      expect(reasons).toContain('bad-terms');
      const { rows } = await db.query('select 1 from signed_terms where trade = $1', [code]);
      expect(rows).toHaveLength(0);
      // Once the API serves the terms (e.g. after a deploy skew), the same trade is attested.
      const fixed = fakeNetwork(() => [{ trade: code, participants: { buyer: buyer.reg, seller: seller.reg }, terms: TERMS }]);
      expect(await (await moderation(fixed.fetch)).tick()).toEqual([code]);
    }
  });

  it('hands runParty the attested terms from its own signed record, never a later work item (review M5)', async () => {
    const code = newTradeCode();
    const buyer = await trader(code, 'buyer');
    const seller = await trader(code, 'seller');
    const passed: ModPartyArgs[] = [];
    const net = fakeNetwork(() => [{ trade: code, participants: { buyer: buyer.reg, seller: seller.reg }, terms: TERMS }]);
    await (await moderation(net.fetch, (a) => void passed.push(a))).tick();
    expect(passed.map((p) => p.terms)).toEqual([TERMS]);
    // A restart whose work item now says other terms: the stored signed attestation's terms win.
    const other = { ...TERMS, buyerPayout: '4'.padEnd(95, 'X') };
    const again = fakeNetwork(() => [{ trade: code, participants: { buyer: buyer.reg, seller: seller.reg }, terms: other }]);
    await (await moderation(again.fetch, (a) => void passed.push(a))).tick();
    expect(passed.map((p) => p.terms)).toEqual([TERMS, TERMS]);
    expect(again.reports[0]!.attestation.terms).toEqual(TERMS);
  });

  it('101 refused trades at the front of the work list do not stall a fresh trade (I1)', async () => {
    // One person with two accounts and the same key in both slots: moderation refuses each one.
    // The fake API serves the OLDEST 100 open items, like the real listener, and drops refused ones.
    type Item = WorkItem & { done: boolean };
    const items: Item[] = [];
    for (let i = 0; i < 101; i++) {
      const code = newTradeCode();
      const t = await trader(code, 'buyer');
      const seller = { ...t.reg, proof: sodium.to_hex(sodium.crypto_sign_detached(identityProofBytes(code, 'seller', t.id.signPublic, t.id.boxPublic), t.id.signSecret)) };
      items.push({ trade: code, participants: { buyer: t.reg, seller }, terms: TERMS, done: false });
    }
    const fresh = newTradeCode();
    const buyer = await trader(fresh, 'buyer');
    const seller = await trader(fresh, 'seller');
    items.push({ trade: fresh, participants: { buyer: buyer.reg, seller: seller.reg }, terms: TERMS, done: false });

    const net = fakeNetwork(() => items.filter((w) => !w.done).slice(0, 100).map(({ trade, participants, terms }) => ({ trade, participants, terms })));
    const markDone = () => {
      for (const r of net.refusals) items.find((w) => w.trade === r.trade)!.done = true;
      for (const r of net.reports) items.find((w) => w.trade === r.attestation.trade)!.done = true;
    };
    const mod = await moderation(net.fetch);
    expect(await mod.tick()).toEqual([]);
    markDone();
    expect(net.refusals).toHaveLength(100);
    expect(new Set(net.refusals.map((r) => r.reason))).toEqual(new Set(['bad-work']));
    expect(await mod.tick()).toEqual([fresh]);
    markDone();
    expect(net.refusals).toHaveLength(101);
    expect(net.reports.map((r) => r.attestation.trade)).toEqual([fresh]);
    await mod.stop();
  });

  it('swapped list: an API-generated buyer identity makes the real buyer abort, and no attestation pairs the real seller with an API-chosen mod', async () => {
    const code = newTradeCode();
    const realBuyer = await trader(code, 'buyer');
    const seller = await trader(code, 'seller');
    // The API generates a buyer identity itself (it can sign a valid proof for a key it holds) and
    // stores it in place of the real buyer's.
    const apiBuyer = await trader(code, 'buyer');
    const apiKeys = new Set([apiBuyer.id.signPublic]);
    const net = fakeNetwork(() => [{ trade: code, participants: { buyer: apiBuyer.reg, seller: seller.reg }, terms: TERMS }]);
    await (await moderation(net.fetch)).tick();

    const report = net.reports.find((r) => r.attestation.trade === code)!;
    // The real buyer checks its own slot: setup aborts.
    await expect(
      verifyAttestation(report.attestation, report.sig, modSign.public, {
        trade: code, role: 'buyer', signPublic: realBuyer.id.signPublic, boxPublic: realBuyer.id.boxPublic, deal: DEAL, ownAddress: TERMS.buyerPayout, identityCreatedAt: NOW.getTime(),
      }),
    ).rejects.toMatchObject({ code: 'not-me' });

    // The mod key in every moderation-signed attestation is the one this service minted and sealed,
    // never a key the API chose.
    const sealed = await loadParty<{ me: { signPublic: string } }>(db, keystoreKey, code);
    expect(report.attestation.participants.mod.signPublic).toBe(sealed!.me.signPublic);
    expect(apiKeys.has(report.attestation.participants.mod.signPublic)).toBe(false);

    // The API cannot make its own attestation listing the real buyer, the real seller and a mod it
    // chose: it does not hold the moderation signing key, so the real buyer refuses it.
    const apiMod = await generateIdentity();
    const forged: Attestation = {
      v: 1,
      trade: code,
      channels: { escrow: await channelFor(code, 'escrow'), signals: await channelFor(code, 'signals') },
      participants: {
        buyer: { signPublic: realBuyer.id.signPublic, boxPublic: realBuyer.id.boxPublic },
        seller: { signPublic: seller.id.signPublic, boxPublic: seller.id.boxPublic },
        mod: { signPublic: apiMod.signPublic, boxPublic: apiMod.boxPublic },
      },
      issuedAt: NOW.toISOString(),
      terms: TERMS,
    };
    const apiKey = sodium.crypto_sign_keypair();
    const forgedSig = sodium.to_hex(sodium.crypto_sign_detached(attestationBytes(forged), apiKey.privateKey));
    await expect(
      verifyAttestation(forged, forgedSig, modSign.public, {
        trade: code, role: 'buyer', signPublic: realBuyer.id.signPublic, boxPublic: realBuyer.id.boxPublic, deal: DEAL, ownAddress: TERMS.buyerPayout, identityCreatedAt: NOW.getTime(),
      }),
    ).rejects.toMatchObject({ code: 'bad-signature' });

    // And none of the attestations this service ever signed lists the real seller with that mod.
    const { rows } = await db.query<{ attestation: Attestation }>('select attestation from signed_terms');
    expect(rows.some((r) => r.attestation.participants.seller.signPublic === seller.id.signPublic && r.attestation.participants.mod.signPublic === apiMod.signPublic)).toBe(false);
  });
});

describe('R27: the escrow wallet password', () => {
  it('is 32 random bytes per trade, different per trade, and never in mod_party_state', async () => {
    const codes = [newTradeCode(), newTradeCode()];
    const items: WorkItem[] = [];
    for (const code of codes) {
      items.push({ trade: code, participants: { buyer: (await trader(code, 'buyer')).reg, seller: (await trader(code, 'seller')).reg }, terms: TERMS });
    }
    const passed: ModPartyArgs[] = [];
    const net = fakeNetwork(() => items);
    await (await moderation(net.fetch, (a) => void passed.push(a))).tick();

    expect(passed.map((p) => p.trade).sort()).toEqual([...codes].sort());
    const passwords = passed.map((p) => p.password);
    for (const pw of passwords) {
      expect(pw).toMatch(/^[0-9a-f]{64}$/);
      expect(Buffer.from(pw, 'hex')).toHaveLength(32);
    }
    expect(passwords[0]).not.toBe(passwords[1]);

    for (const p of passed) {
      // Stored only in mod_wallet_secrets, sealed under the separate wallet subkey.
      const w = await db.query<{ sealed: Buffer }>('select sealed from mod_wallet_secrets where trade = $1', [p.trade]);
      expect(Buffer.from(open(modSubkey(keystoreKey, 'wallet'), `x2f/mod/wallet/${p.trade}`, w.rows[0]!.sealed)).toString('hex')).toBe(p.password);
      // The wallet subkey is not the party-state key: the party key cannot open it.
      expect(() => open(keystoreKey, `x2f/mod/wallet/${p.trade}`, w.rows[0]!.sealed)).toThrow();
    }
    // No mod_party_state row contains any password, sealed or opened.
    const { rows } = await db.query<{ trade: string; sealed: Buffer }>('select trade, sealed from mod_party_state');
    for (const row of rows) {
      const plain = Buffer.from(open(keystoreKey, `x2f/mod/party/${row.trade}`, row.sealed));
      for (const pw of passwords) {
        const raw = Buffer.from(pw, 'hex');
        expect(plain.includes(pw)).toBe(false);
        expect(plain.includes(raw)).toBe(false);
        expect(plain.includes(raw.toString('base64'))).toBe(false);
        expect(row.sealed.includes(raw)).toBe(false);
      }
    }
  });
});

describe('database separation', () => {
  it("the API's database role cannot SELECT mod_party_state or mod_wallet_secrets", async () => {
    const host = new URL(inject('modPgUrl')).host;
    const api = new pg.Client({ connectionString: `postgres://x2f_api:${inject('apiRolePassword')}@${host}/${dbName}` });
    await api.connect();
    try {
      for (const table of ['mod_party_state', 'mod_wallet_secrets', 'signed_terms']) {
        await expect(api.query(`select * from ${table}`)).rejects.toMatchObject({ code: '42501' }); // insufficient_privilege
      }
    } finally {
      await api.end();
    }
  });
});

// Review B1 (lien recovery, 2026-11-16): the moderation service no longer signs whatever recovery
// the API hands it. A recovery is signed only when this service's own records back it: the source
// trade it attested, a lien creditor of that trade's rulings as its gate verified them (staff key
// taps), the creditor's own address from that trade's signed terms, at most the lien's rate of the
// buyer's proceeds (100% by default, owner 26 Nov 2026; never leaving the buyer under the network fee), and never more in total than that
// trade's XMR across the trades it signed and has not seen end without paying.
describe('lien recovery at attestation (review B1, owner answers of 17 and 26 Nov)', () => {
  /** A new trade by the debtor, as buyer, on other addresses than the source trade's. */
  const N_TERMS: AttestedTerms = { ...TERMS, buyerPayout: '4'.padEnd(95, 'N'), sellerRefund: '8'.padEnd(95, 'M') };
  // N_TERMS: a seller's ad of 0.25 XMR, so the buyer's proceeds are 0.25 XMR.
  // The exact figure at the 100% default (owner 26 Nov 2026) on a lien of 0.25 XMR: all of the
  // proceeds but what the buyer's output keeps (MAX_NETWORK_FEE + 1 atomic unit).
  const FULL = 250_000_000_000n - LIEN_BUYER_KEEPS_ATOMIC;
  const HALF = 125_000_000_000n; // the exact figure at a 50% rate a senior approved
  const CREDITOR_ADDRESS = '4'.padEnd(95, 'R');
  const DEBTOR = '11111111-1111-4111-8111-111111111111';
  const CREDITOR = '22222222-2222-4222-8222-222222222222';
  const reasonsOf = () => {
    const reasons: string[] = [];
    return { reasons, log: (e: { reason: string }) => void reasons.push(e.reason) };
  };

  /** Attests the source trade (the disputed one) exactly as any trade; the buyer there is the creditor. */
  async function sourceTrade(): Promise<{ code: string; creditor: Identity; seller: Identity }> {
    const code = newTradeCode();
    const buyer = await trader(code, 'buyer');
    const seller = await trader(code, 'seller');
    const net = fakeNetwork(() => [{ trade: code, participants: { buyer: buyer.reg, seller: seller.reg }, terms: TERMS }]);
    expect(await (await moderation(net.fetch)).tick()).toEqual([code]);
    return { code, creditor: buyer.id, seller: seller.id };
  }

  /** Q2: the creditor's device's signed "pay my recoveries to `address`" (its identity in the source trade). */
  async function signedAddress(src: { code: string }, key: Identity, address = CREDITOR_ADDRESS, side: 'buyer' | 'seller' = 'buyer') {
    const statement = { v: 1 as const, fromCode: src.code, creditorSide: side, address, issuedAt: NOW.toISOString() };
    return { statement, sig: await signRecoveryAddress(statement, key.signSecret) };
  }

  /** The work item's lien source as the API names it. */
  async function sourceOf(src: { code: string; creditor: Identity }, over: Record<string, unknown> = {}) {
    return {
      fromCode: src.code, creditor: 'buyer', lienId: LIEN, debtorAccount: DEBTOR, creditorAccount: CREDITOR, buyerAccount: DEBTOR, rateBps: LIEN_DEFAULT_RATE_BPS,
      address: await signedAddress(src, src.creditor), ...over,
    };
  }
  let LIEN = '';

  async function debtorTrade(
    rec: { address: string; amountAtomic: bigint } | null,
    lienSource: unknown,
    rulings: NonNullable<ModerationDeps['lienRulings']> | null,
    extra: Pick<ModerationDeps, 'lienRates'> & { lienRecovery?: boolean | 'unset' } = {},
  ) {
    const code = newTradeCode();
    const buyer = await trader(code, 'buyer');
    const seller = await trader(code, 'seller');
    const terms: AttestedTerms = rec === null ? N_TERMS : { ...N_TERMS, lienRecovery: { address: rec.address, amountAtomic: rec.amountAtomic.toString() } };
    const item = { trade: code, participants: { buyer: buyer.reg, seller: seller.reg }, terms, ...(lienSource !== undefined ? { lienSource } : {}) } as WorkItem;
    const net = fakeNetwork(() => [item]);
    const r = reasonsOf();
    const done = await (await moderation(net.fetch, () => {}, r.log, { ...(rulings === null ? {} : { lienRulings: rulings }), ...extra })).tick();
    const signed = (await db.query('select 1 from signed_terms where trade = $1', [code])).rows.length === 1;
    return { code, done, signed, reasons: r.reasons, net, item };
  }

  const creditorBuyer: NonNullable<ModerationDeps['lienRulings']> = { creditors: async () => ['buyer'] };
  const rec = (amountAtomic: bigint, address = CREDITOR_ADDRESS) => ({ address, amountAtomic });

  beforeEach(() => {
    LIEN = randomUUID();
  });

  it('signs exactly the expected recovery to the creditor\'s signed address, records it against the lien, and signs and posts a lien statement', async () => {
    const src = await sourceTrade();
    const n = await debtorTrade(rec(FULL), await sourceOf(src), creditorBuyer);
    expect(n.done).toEqual([n.code]);
    const report = n.net.reports.find((x) => x.attestation.trade === n.code)!;
    expect(report.attestation.terms?.lienRecovery).toEqual({ address: CREDITOR_ADDRESS, amountAtomic: FULL.toString() });
    const { rows } = await db.query('select lien_id, source_code, creditor, amount_atomic::text as amount, freed_at from mod_lien_recoveries where trade = $1', [n.code]);
    expect(rows).toEqual([{ lien_id: LIEN, source_code: src.code, creditor: 'buyer', amount: FULL.toString(), freed_at: null }]);
    expect(n.net.lienStatements).toHaveLength(1);
    const ls = n.net.lienStatements[0]!;
    expect(lienStatementValid(ls.statement, ls.sig, modSign.public)).toBe(true);
    expect(ls.statement).toMatchObject({ lienId: LIEN, fromCode: src.code, creditorSide: 'buyer', debtor: DEBTOR, creditor: CREDITOR, amountAtomic: '250000000000', rateBps: LIEN_DEFAULT_RATE_BPS });
  });

  it('re-review N1: with MOD_LIEN_RECOVERY off (the default, or off) every recovery is refused and no lien statement is signed; on, the same item is signed', async () => {
    const src = await sourceTrade();
    for (const lienRecovery of ['unset', false] as const) {
      const n = await debtorTrade(rec(FULL), await sourceOf(src), creditorBuyer, { lienRecovery });
      expect(n.done, String(lienRecovery)).toEqual([]);
      expect(n.signed).toBe(false);
      expect(n.reasons).toContain('lien-refused-off');
      expect(n.net.reports.filter((x) => x.attestation.trade === n.code)).toEqual([]);
      expect(n.net.lienStatements).toEqual([]);
      expect((await db.query('select 1 from mod_lien_recoveries where lien_id = $1', [LIEN])).rows).toEqual([]);
      expect((await db.query('select 1 from mod_liens where lien_id = $1', [LIEN])).rows).toEqual([]);
    }
    // A trade with no recovery is attested as ever while it is off.
    const plain = await debtorTrade(null, undefined, creditorBuyer, { lienRecovery: false });
    expect(plain.done).toEqual([plain.code]);
    // On: the same lien and source are signed.
    const on = await debtorTrade(rec(FULL), await sourceOf(src), creditorBuyer, { lienRecovery: true });
    expect(on.done).toEqual([on.code]);
    expect(on.net.lienStatements).toHaveLength(1);
  });

  it('owner 2 Dec 2026: MOD_LIEN_RECOVERY is on unless it says off; anything else refuses the start', async () => {
    const { lienRecoveryFromEnv } = await import('../src/main.js');
    expect(lienRecoveryFromEnv({})).toBe(true);
    expect(lienRecoveryFromEnv({ MOD_LIEN_RECOVERY: '' })).toBe(true);
    expect(lienRecoveryFromEnv({ MOD_LIEN_RECOVERY: 'off' })).toBe(false);
    expect(lienRecoveryFromEnv({ MOD_LIEN_RECOVERY: 'on' })).toBe(true);
    for (const v of ['1', 'true', 'ON', 'yes', ' on']) expect(() => lienRecoveryFromEnv({ MOD_LIEN_RECOVERY: v }), v).toThrow('MOD_LIEN_RECOVERY');
    // The process entry passes it to startModeration.
    const main = readFileSync(fileURLToPath(new URL('../src/main.ts', import.meta.url)), 'utf8');
    expect(main.slice(main.indexOf('// `tsx apps/moderation/src/main.ts`'))).toContain('lienRecovery: lienRecoveryFromEnv(env)');
  });

  it('compromised API (review B1): an injected or inflated recovery, or one to any address the creditor did not sign, is refused and nothing is signed', async () => {
    const src = await sourceTrade();
    const ok = await sourceOf(src);
    const cases: Array<[string, Awaited<ReturnType<typeof debtorTrade>>]> = [
      // Injected: no source, no gate, a source for no lien.
      ['lien-refused-no-authority', await debtorTrade(rec(FULL), ok, null)],
      ['lien-refused-no-source', await debtorTrade(rec(FULL), undefined, creditorBuyer)],
      ['lien-refused-bad-source', await debtorTrade(null, ok, creditorBuyer)],
      ['lien-refused-bad-source', await debtorTrade(rec(FULL), { fromCode: src.code, creditor: 'buyer' }, creditorBuyer)],
      ['lien-refused-source-unknown', await debtorTrade(rec(FULL), await sourceOf({ code: newTradeCode(), creditor: src.creditor }), creditorBuyer)],
      // Inflated: one atomic unit over the exact figure, which at the 100% default is also over the
      // cap (lienRecoveryCap); all of the proceeds; under 0.01 XMR. (A figure under the exact one is
      // signed: fix-lien-reserve-order, below.)
      ['lien-refused-over-rate', await debtorTrade(rec(FULL + 1n), ok, creditorBuyer)],
      ['lien-refused-over-rate', await debtorTrade(rec(250_000_000_000n), ok, creditorBuyer)],
      ['lien-refused-over-rate', await debtorTrade(rec(9_999_999_999n), ok, creditorBuyer)],
      // Redirected: the API's own address; the address signed by the API instead of the creditor; the
      // creditor's statement for another trade or side; this trade's own payout (B2).
      ['lien-refused-wrong-address', await debtorTrade(rec(FULL, '4'.padEnd(95, 'Z')), ok, creditorBuyer)],
      ['lien-refused-wrong-address', await debtorTrade(rec(FULL, '4'.padEnd(95, 'Z')), await sourceOf(src, { address: await signedAddress(src, await generateIdentity(), '4'.padEnd(95, 'Z')) }), creditorBuyer)],
      ['lien-refused-wrong-address', await debtorTrade(rec(FULL), await sourceOf(src, { address: await signedAddress(src, src.seller, CREDITOR_ADDRESS, 'seller') }), creditorBuyer)],
      ['lien-refused-wrong-address', await debtorTrade(rec(FULL, N_TERMS.buyerPayout), await sourceOf(src, { address: await signedAddress(src, src.creditor, N_TERMS.buyerPayout) }), creditorBuyer)],
      ['lien-refused-wrong-address', await debtorTrade(rec(FULL, '5'.repeat(95)), await sourceOf(src, { address: await signedAddress(src, src.creditor, '5'.repeat(95)) }), creditorBuyer)],
      // The rulings make the buyer the creditor; the API names the seller. No verified ruling at all.
      ['lien-refused-not-creditor', await debtorTrade(rec(FULL), ok, { creditors: async () => [] })],
      ['lien-refused-no-authority', await debtorTrade(rec(FULL), ok, { creditors: async () => null })],
      // A lien whose debtor is not this trade's buyer.
      ['lien-refused-not-debtor', await debtorTrade(rec(FULL), await sourceOf(src, { buyerAccount: '33333333-3333-4333-8333-333333333333' }), creditorBuyer)],
      // Another rate with no senior's key tap the gate verified (Q1), or above 100%.
      ['lien-refused-rate-unverified', await debtorTrade(rec(HALF), await sourceOf(src, { rateBps: 5000 }), creditorBuyer)],
      ['lien-refused-rate-unverified', await debtorTrade(rec(HALF), await sourceOf(src, { rateBps: 5000 }), creditorBuyer, { lienRates: { approvals: async () => [{ rateBps: 7000, nonce: 'aa'.repeat(32) }] } })],
      ['lien-refused-over-rate', await debtorTrade(rec(FULL), await sourceOf(src, { rateBps: 10_001 }), creditorBuyer, { lienRates: { approvals: async () => [{ rateBps: 10_001, nonce: 'ab'.repeat(32) }] } })],
    ];
    for (const [reason, c] of cases) {
      expect(c.done, reason).toEqual([]);
      expect(c.signed, reason).toBe(false);
      expect(c.reasons, reason).toContain(reason);
      expect(c.net.refusals, reason).toEqual([]);
      expect(c.net.reports, reason).toEqual([]);
    }
  });

  it('Q1: a rate other than the 100% default is signed once the gate verified a senior\'s tap for it, and the statement carries it', async () => {
    const src = await sourceTrade();
    const asked: string[] = [];
    const rates = { approvals: async (lienId: string) => (asked.push(lienId), [{ rateBps: 5000, nonce: 'a1'.repeat(32) }]) };
    const n = await debtorTrade(rec(HALF), await sourceOf(src, { rateBps: 5000 }), creditorBuyer, { lienRates: rates });
    expect(n.done).toEqual([n.code]);
    expect(asked).toEqual([LIEN]);
    expect(n.net.lienStatements[0]!.statement.rateBps).toBe(5000);
    const { rows } = await db.query('select nonce, lien_id, rate_bps, from_rate_bps, trade from mod_lien_rate_taps where lien_id = $1', [LIEN]);
    expect(rows).toEqual([{ nonce: 'a1'.repeat(32), lien_id: LIEN, rate_bps: 5000, from_rate_bps: LIEN_DEFAULT_RATE_BPS, trade: n.code }]);
  });

  it('Q1, compromised API: an applied tap is spent (no replay of an old approval, no return to the default without a new tap); the replaced rate is good only for the grace period', async () => {
    const src = await sourceTrade(); // 0.25 XMR owed; each trade's proceeds 0.25 XMR
    const SIXTY = 150_000_000_000n; // 60% of 0.25 XMR
    const QUARTER = 62_500_000_000n; // 25%
    const t60 = { rateBps: 6000, nonce: 'b1'.repeat(32) };
    const t25 = { rateBps: 2500, nonce: 'b2'.repeat(32) };
    const taps: Array<{ rateBps: number; nonce: string }> = [t60];
    const lienRates = { approvals: async () => [...taps] };
    // The senior approves 60%: applied, and the tap spent.
    const a = await debtorTrade(rec(SIXTY), await sourceOf(src, { rateBps: 6000 }), creditorBuyer, { lienRates });
    expect(a.signed).toBe(true);
    await freeLienRecoveries(db, a.code);
    // A senior then lowers it to 25% and it is applied.
    taps.push(t25);
    const b = await debtorTrade(rec(QUARTER), await sourceOf(src, { rateBps: 2500 }), creditorBuyer, { lienRates });
    expect(b.signed).toBe(true);
    expect(b.net.lienStatements[0]!.statement.rateBps).toBe(2500);
    await freeLienRecoveries(db, b.code);
    // A day later the API replays the old 60% approval: refused (its tap is spent).
    await db.query(`update mod_lien_rate_taps set applied_at = now() - interval '25 hours' where lien_id = $1`, [LIEN]);
    const replay = await debtorTrade(rec(SIXTY), await sourceOf(src, { rateBps: 6000 }), creditorBuyer, { lienRates });
    expect(replay.signed).toBe(false);
    expect(replay.reasons).toContain('lien-refused-rate-unverified');
    // Nor may it go back to the 100% default without a new tap.
    const back = await debtorTrade(rec(FULL), await sourceOf(src), creditorBuyer, { lienRates });
    expect(back.signed).toBe(false);
    expect(back.reasons).toContain('lien-refused-rate-unverified');
    // Within the grace period the rate 25% replaced (60%) is still good for a trade reserved before
    // the change, and the lien keeps 25%.
    await db.query('update mod_lien_rate_taps set applied_at = now() where lien_id = $1 and rate_bps = 2500', [LIEN]);
    const late = await debtorTrade(rec(SIXTY), await sourceOf(src, { rateBps: 6000 }), creditorBuyer, { lienRates });
    expect(late.signed).toBe(true);
    expect(late.net.lienStatements).toEqual([]);
    expect((await db.query('select rate_bps from mod_liens where lien_id = $1', [LIEN])).rows).toEqual([{ rate_bps: 2500 }]);
  });

  it('fix-rate-spend: applying an older approval spends only that tap and older ones, keeping newer approvals unspent for subsequent trades', async () => {
    const src = await sourceTrade();
    const t50 = { rateBps: 5000, nonce: 'c1'.repeat(32) };
    const t25 = { rateBps: 2500, nonce: 'c2'.repeat(32) };
    const lienRates = { approvals: async () => [t50, t25] };

    // In-flight trade reserved at 50% arrives after 25% was approved.
    const a = await debtorTrade(rec(HALF), await sourceOf(src, { rateBps: 5000 }), creditorBuyer, { lienRates });
    expect(a.signed).toBe(true);
    await freeLienRecoveries(db, a.code);

    // The newer 25% tap must not have been spent by trade a.
    const QUARTER = 62_500_000_000n;
    const b = await debtorTrade(rec(QUARTER), await sourceOf(src, { rateBps: 2500 }), creditorBuyer, { lienRates });
    expect(b.signed).toBe(true);
    expect(b.net.lienStatements[0]!.statement.rateBps).toBe(2500);
  });

  it('fix-rate-spend: repeated rate [25%, 50%, 25%] uses the last matching index and spends exact nonces', async () => {
    const QUARTER = 62_500_000_000n;
    const spentNonces = async (lienId: string) =>
      (await db.query<{ nonce: string }>('select nonce from mod_lien_rate_taps where lien_id = $1 order by nonce', [lienId])).rows.map((r) => r.nonce);

    // Case 1: applying 25% against [25%, 50%, 25%] matches the last 25% approval and spends all three.
    const src1 = await sourceTrade();
    const d1 = { rateBps: 2500, nonce: 'd1'.repeat(32) };
    const d2 = { rateBps: 5000, nonce: 'd2'.repeat(32) };
    const d3 = { rateBps: 2500, nonce: 'd3'.repeat(32) };
    const rates1 = { approvals: async () => [d1, d2, d3] };
    const a = await debtorTrade(rec(QUARTER), await sourceOf(src1, { rateBps: 2500 }), creditorBuyer, { lienRates: rates1 });
    expect(a.signed).toBe(true);
    expect(await spentNonces(LIEN)).toEqual([d1.nonce, d2.nonce, d3.nonce]);
    await freeLienRecoveries(db, a.code);
    // The intermediate 50% tap was spent as older than the latest 25%, so 50% cannot be replayed.
    const replay50 = await debtorTrade(rec(HALF), await sourceOf(src1, { rateBps: 5000 }), creditorBuyer, { lienRates: rates1 });
    expect(replay50.signed).toBe(false);
    expect(replay50.reasons).toContain('lien-refused-rate-unverified');

    // Case 2: applying 50% against [25%, 50%, 25%] spends the first 25% and 50%, leaving the newer 25% pending.
    const src2 = await sourceTrade();
    const lien2 = randomUUID();
    const e1 = { rateBps: 2500, nonce: 'e1'.repeat(32) };
    const e2 = { rateBps: 5000, nonce: 'e2'.repeat(32) };
    const e3 = { rateBps: 2500, nonce: 'e3'.repeat(32) };
    const rates2 = { approvals: async () => [e1, e2, e3] };
    const b = await debtorTrade(rec(HALF), await sourceOf(src2, { lienId: lien2, rateBps: 5000 }), creditorBuyer, { lienRates: rates2 });
    expect(b.signed).toBe(true);
    expect(await spentNonces(lien2)).toEqual([e1.nonce, e2.nonce]);
    await freeLienRecoveries(db, b.code);
    // The newer 25% approval (e3) is still pending and can be applied on a subsequent trade.
    const c = await debtorTrade(rec(QUARTER), await sourceOf(src2, { lienId: lien2, rateBps: 2500 }), creditorBuyer, { lienRates: rates2 });
    expect(c.signed).toBe(true);
    expect(c.net.lienStatements[0]!.statement.rateBps).toBe(2500);
    expect(await spentNonces(lien2)).toEqual([e1.nonce, e2.nonce, e3.nonce]);
  });

  it('fix-lien-recovery-race: interleaved check-then-commit sequence cannot overwrite a newer pinned rate with an older one', async () => {
    const src = await sourceTrade();
    const SIXTY = 150_000_000_000n;
    const QUARTER = 62_500_000_000n;
    const t60 = { rateBps: 6000, nonce: 'f1'.repeat(32) };
    const t25 = { rateBps: 2500, nonce: 'f2'.repeat(32) };
    const deps = {
      enabled: true,
      db,
      feeWallet: '5'.repeat(95),
      payrollWallet: '6'.repeat(95),
      rulings: creditorBuyer,
      rates: { approvals: async () => [t60, t25] },
    };

    const code60 = newTradeCode();
    const code25 = newTradeCode();
    const work60 = {
      trade: code60,
      terms: { ...N_TERMS, lienRecovery: { address: CREDITOR_ADDRESS, amountAtomic: SIXTY.toString() } },
      lienSource: await sourceOf(src, { rateBps: 6000 }),
    };
    const work25 = {
      trade: code25,
      terms: { ...N_TERMS, lienRecovery: { address: CREDITOR_ADDRESS, amountAtomic: QUARTER.toString() } },
      lienSource: await sourceOf(src, { rateBps: 2500 }),
    };

    // Both trades pass checkLienRecoveries before either enters the DB transaction.
    const [rec60] = await checkLienRecoveries(work60, deps);
    const [rec25] = await checkLienRecoveries(work25, deps);
    expect(rec60).toBeDefined();
    expect(rec25).toBeDefined();

    const commitInTx = async (code: string, recovery: NonNullable<typeof rec25>) => {
      const client = await db.connect();
      try {
        await client.query('begin');
        await client.query('insert into signed_terms (trade, attestation, sig, created_at) values ($1, $2, $3, $4)', [code, {}, 'sig', NOW]);
        await recordLienRecovery(client, code, recovery, { signingSecret: modSign.secret, now: NOW });
        await client.query('commit');
      } catch (e) {
        await client.query('rollback');
        throw e;
      } finally {
        client.release();
      }
    };

    // The 25% trade commits first, pinning 2500 and spending both [t60, t25].
    await commitInTx(code25, rec25!);

    // The stale 60% trade now enters recordLienRecovery: must be refused and rolled back.
    const err = await commitInTx(code60, rec60!).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LienRefused);
    expect(err).toMatchObject({ reason: 'rate-unverified', message: 'lien-refused-rate-unverified' });

    // mod_liens must stay pinned at 2500, and code60 must have no signed_terms or recovery row.
    expect((await db.query('select rate_bps from mod_liens where lien_id = $1', [LIEN])).rows).toEqual([{ rate_bps: 2500 }]);
    expect((await db.query('select 1 from signed_terms where trade = $1', [code60])).rows).toEqual([]);
    expect((await db.query('select trade from mod_lien_recoveries where lien_id = $1', [LIEN])).rows).toEqual([{ trade: code25 }]);
  });

  it('fix-lien-first-sight: in-tx lien-changed check rejects mismatched fields both when kept exists and on concurrent first-sight upsert', async () => {
    const deps = {
      enabled: true,
      db,
      feeWallet: '5'.repeat(95),
      payrollWallet: '6'.repeat(95),
      rulings: creditorBuyer,
    };
    const commitInTx = async (
      code: string,
      recovery: Awaited<ReturnType<typeof checkLienRecoveries>>[number],
      beforeInsertModLiens?: () => Promise<void>,
    ) => {
      const client = await db.connect();
      const wrapped = beforeInsertModLiens === undefined
        ? client
        : new Proxy(client, {
            get(target, prop, receiver) {
              if (prop === 'query') {
                return async (...args: unknown[]) => {
                  if (typeof args[0] === 'string' && args[0].includes('insert into mod_liens')) await beforeInsertModLiens();
                  return (target.query as (...a: unknown[]) => unknown)(...args);
                };
              }
              const v = Reflect.get(target, prop, receiver);
              return typeof v === 'function' ? v.bind(target) : v;
            },
          });
      try {
        await client.query('begin');
        await client.query('insert into signed_terms (trade, attestation, sig, created_at) values ($1, $2, $3, $4)', [code, {}, 'sig', NOW]);
        await recordLienRecovery(wrapped, code, recovery, { signingSecret: modSign.secret, now: NOW });
        await client.query('commit');
      } catch (e) {
        await client.query('rollback');
        throw e;
      } finally {
        client.release();
      }
    };

    // Sub-case 1: `kept !== undefined` field mismatch under the lock (interleaved checkLienRecoveries on same source).
    const src = await sourceTrade();
    const otherDebtor = '44444444-4444-4444-8444-444444444444';
    const codeA = newTradeCode();
    const codeB = newTradeCode();
    const [recA] = await checkLienRecoveries(
      { trade: codeA, terms: { ...N_TERMS, lienRecovery: { address: CREDITOR_ADDRESS, amountAtomic: FULL.toString() } }, lienSource: await sourceOf(src) },
      deps,
    );
    const [recB] = await checkLienRecoveries(
      {
        trade: codeB,
        terms: { ...N_TERMS, lienRecovery: { address: CREDITOR_ADDRESS, amountAtomic: FULL.toString() } },
        lienSource: await sourceOf(src, { debtorAccount: otherDebtor, buyerAccount: otherDebtor }),
      },
      deps,
    );
    await commitInTx(codeA, recA!);
    const errKept = await commitInTx(codeB, recB!).catch((e: unknown) => e);
    expect(errKept).toBeInstanceOf(LienRefused);
    expect(errKept).toMatchObject({ reason: 'lien-changed', message: 'lien-refused-lien-changed' });
    expect((await db.query('select debtor from mod_liens where lien_id = $1', [LIEN])).rows).toEqual([{ debtor: DEBTOR }]);
    expect((await db.query('select trade from mod_lien_recoveries where lien_id = $1', [LIEN])).rows).toEqual([{ trade: codeA }]);

    // Sub-case 2: true concurrent first-sight race with same lienId but different source:creditor (different advisory locks).
    const src1 = await sourceTrade();
    const src2 = await sourceTrade();
    const raceLien = randomUUID();
    const code1 = newTradeCode();
    const code2 = newTradeCode();
    const [rec1] = await checkLienRecoveries(
      { trade: code1, terms: { ...N_TERMS, lienRecovery: { address: CREDITOR_ADDRESS, amountAtomic: FULL.toString() } }, lienSource: await sourceOf(src1, { lienId: raceLien }) },
      deps,
    );
    const [rec2] = await checkLienRecoveries(
      { trade: code2, terms: { ...N_TERMS, lienRecovery: { address: CREDITOR_ADDRESS, amountAtomic: FULL.toString() } }, lienSource: await sourceOf(src2, { lienId: raceLien }) },
      deps,
    );
    // Barrier ensures both connections pass `select ... from mod_liens for update` (seeing kept === undefined) before either inserts.
    let arrived = 0;
    let release!: () => void;
    const bothAtInsert = new Promise<void>((resolve) => {
      release = resolve;
    });
    const waitAtInsert = async () => {
      if (++arrived === 2) release();
      await bothAtInsert;
    };
    const [r1, r2] = await Promise.allSettled([
      commitInTx(code1, rec1!, waitAtInsert),
      commitInTx(code2, rec2!, waitAtInsert),
    ]);
    const fulfilled = [r1, r2].filter((r) => r.status === 'fulfilled');
    const rejected = [r1, r2].filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.reason).toBeInstanceOf(LienRefused);
    expect(rejected[0]!.reason).toMatchObject({ reason: 'lien-changed', message: 'lien-refused-lien-changed' });
    const pinned = (await db.query<{ source_code: string; from_code: string }>(`select source_code, statement ->> 'fromCode' as from_code from mod_liens where lien_id = $1`, [raceLien])).rows;
    expect(pinned).toHaveLength(1);
    expect(pinned[0]!.source_code).toBe(pinned[0]!.from_code);
    expect((await db.query('select trade from mod_lien_recoveries where lien_id = $1', [raceLien])).rows).toHaveLength(1);
  });

  it('fix-lien-first-sight: mod_lien_rate_taps.applied_at uses clock_timestamp() rather than transaction start now()', async () => {
    const src = await sourceTrade();
    const t50 = { rateBps: 5000, nonce: 'f3'.repeat(32) };
    const code = newTradeCode();
    const [rec50] = await checkLienRecoveries(
      { trade: code, terms: { ...N_TERMS, lienRecovery: { address: CREDITOR_ADDRESS, amountAtomic: HALF.toString() } }, lienSource: await sourceOf(src, { rateBps: 5000 }) },
      { enabled: true, db, feeWallet: '5'.repeat(95), payrollWallet: '6'.repeat(95), rulings: creditorBuyer, rates: { approvals: async () => [t50] } },
    );
    const client = await db.connect();
    try {
      await client.query('begin');
      const txStart = (await client.query<{ t: Date }>('select now() as t')).rows[0]!.t;
      await new Promise((r) => setTimeout(r, 15));
      await client.query('insert into signed_terms (trade, attestation, sig, created_at) values ($1, $2, $3, $4)', [code, {}, 'sig', NOW]);
      await recordLienRecovery(client, code, rec50!, { signingSecret: modSign.secret, now: NOW });
      const appliedAt = (await client.query<{ applied_at: Date }>('select applied_at from mod_lien_rate_taps where lien_id = $1', [LIEN])).rows[0]!.applied_at;
      await client.query('commit');
      expect(appliedAt.getTime()).toBeGreaterThan(txStart.getTime());
    } catch (e) {
      await client.query('rollback');
      throw e;
    } finally {
      client.release();
    }
  });

  it('pins the lien\'s parties on first sight: a later item naming another debtor or creditor for the same lien is refused', async () => {
    const src = await sourceTrade();
    const first = await debtorTrade(rec(FULL), await sourceOf(src, { lienId: LIEN }), creditorBuyer);
    expect(first.signed).toBe(true);
    const other = '44444444-4444-4444-8444-444444444444';
    const c = await debtorTrade(rec(FULL), await sourceOf(src, { lienId: LIEN, debtorAccount: other, buyerAccount: other }), creditorBuyer);
    expect(c.signed).toBe(false);
    expect(c.reasons).toContain('lien-refused-lien-changed');
  });

  it('partial: never more in total than the lien (the source trade\'s XMR); the last trade gets exactly what is left; freed recoveries count no more', async () => {
    const src = await sourceTrade(); // 0.25 XMR owed: a full recovery and the 0.010000000001 XMR left use it up
    const ok = await sourceOf(src);
    const a = await debtorTrade(rec(FULL), ok, creditorBuyer);
    const b = await debtorTrade(rec(250_000_000_000n - FULL), ok, creditorBuyer);
    expect([a.signed, b.signed]).toEqual([true, true]);
    const c = await debtorTrade(rec(LIEN_RECOVERY_MIN_ATOMIC), ok, creditorBuyer);
    expect(c.signed).toBe(false);
    expect(c.reasons).toContain('lien-refused-over-owed');
    // Trade a ends without paying it (the watcher saw it refunded): its share is free again.
    await freeLienRecoveries(db, a.code);
    const d = await debtorTrade(rec(FULL), ok, creditorBuyer);
    expect(d.signed).toBe(true);
  });

  // fix-lien-reserve-order (audit, medium): the API reserves at take against every open hold of the
  // lien, also the holds of trades whose terms this service has not signed yet; this service counts
  // only what it signed. Trade A is taken first and reserves all it can; B, taken before A is signed,
  // reserves the rest. Whatever order the two are signed in, both are signed, and the total never
  // passes the lien. The figures are the API's own arithmetic (pickRecovery: expectedRecovery on
  // owed − recovered − open holds; apps/api take.test.ts covers the API side of the same story).
  describe('fix-lien-reserve-order: the figure the API reserved while another trade was unsigned', () => {
    const OWED = 250_000_000_000n; // the source trade's XMR
    const PROCEEDS = 250_000_000_000n; // N_TERMS: each of the debtor's buys pays 0.25 XMR
    const holdA = expectedRecovery({ proceedsAtomic: PROCEEDS, rateBps: LIEN_DEFAULT_RATE_BPS, leftAtomic: OWED });
    const holdB = expectedRecovery({ proceedsAtomic: PROCEEDS, rateBps: LIEN_DEFAULT_RATE_BPS, leftAtomic: OWED - holdA });
    const signedTotal = async () =>
      BigInt((await db.query<{ s: string }>('select coalesce(sum(amount_atomic), 0)::text as s from mod_lien_recoveries where lien_id = $1 and freed_at is null', [LIEN])).rows[0]!.s);

    it('the API figures: A reserves all it can, B (taken before A is signed) the rest, at least 0.01 XMR', () => {
      expect(holdA).toBe(FULL);
      expect(holdB).toBe(OWED - FULL);
      expect(holdB).toBeGreaterThanOrEqual(LIEN_RECOVERY_MIN_ATOMIC);
      expect(holdB).toBeLessThan(holdA);
    });

    for (const order of ['A then B', 'B then A'] as const) {
      it(`${order}: both are signed with the figures the buyers accepted, and the total is the lien`, async () => {
        const src = await sourceTrade();
        const ok = await sourceOf(src);
        const first = order === 'A then B' ? holdA : holdB;
        const second = order === 'A then B' ? holdB : holdA;
        const x = await debtorTrade(rec(first), ok, creditorBuyer);
        expect(x.reasons.filter((m) => m.startsWith('lien-refused'))).toEqual([]);
        expect([x.signed, x.done]).toEqual([true, [x.code]]);
        const y = await debtorTrade(rec(second), ok, creditorBuyer);
        expect(y.reasons.filter((m) => m.startsWith('lien-refused'))).toEqual([]);
        expect([y.signed, y.done]).toEqual([true, [y.code]]);
        for (const [t, amount] of [[x, first], [y, second]] as const) {
          const report = t.net.reports.find((r) => r.attestation.trade === t.code)!;
          expect(report.attestation.terms?.lienRecovery).toEqual({ address: CREDITOR_ADDRESS, amountAtomic: amount.toString() });
        }
        expect(await signedTotal()).toBe(OWED);
        // Nothing more for the lien: a third trade's figure (any, even the 0.01 XMR floor) is refused.
        const z = await debtorTrade(rec(LIEN_RECOVERY_MIN_ATOMIC), ok, creditorBuyer);
        expect(z.signed).toBe(false);
        expect(z.reasons).toContain('lien-refused-over-owed');
        expect(await signedTotal()).toBe(OWED);
      });
    }

    it('A is cancelled before it is signed: B is still signed (it no longer waits for good), and the next trade gets what A had', async () => {
      const src = await sourceTrade();
      const ok = await sourceOf(src);
      // A never comes up as work (the API released its hold at the cancel). B does.
      const b = await debtorTrade(rec(holdB), ok, creditorBuyer);
      expect(b.reasons).not.toContain('lien-refused-not-expected');
      expect([b.signed, b.done]).toEqual([true, [b.code]]);
      // The API's next figure: owed − B's hold, as this service now counts it too.
      const holdC = expectedRecovery({ proceedsAtomic: PROCEEDS, rateBps: LIEN_DEFAULT_RATE_BPS, leftAtomic: OWED - holdB });
      expect(holdC).toBe(holdA);
      const c = await debtorTrade(rec(holdC), ok, creditorBuyer);
      expect([c.signed, c.done]).toEqual([true, [c.code]]);
      expect(await signedTotal()).toBe(OWED);
    });

    it('never more than its own figure: one atomic unit over what is left at an approved 50% rate is refused, under it is signed', async () => {
      const src = await sourceTrade();
      const lienRates = { approvals: async () => [{ rateBps: 5000, nonce: 'c1'.repeat(32) }] };
      const half = await sourceOf(src, { rateBps: 5000 });
      // At 50% the rate figure (HALF) is under the cap, so a figure over it is not-expected, not over-rate.
      const over = await debtorTrade(rec(HALF + 1n), half, creditorBuyer, { lienRates });
      expect(over.signed).toBe(false);
      expect(over.reasons).toContain('lien-refused-not-expected');
      const under = await debtorTrade(rec(HALF - 1n), half, creditorBuyer, { lienRates });
      expect(under.signed).toBe(true);
      // What is left is now OWED − (HALF − 1) = HALF + 1: the next figure is HALF again; HALF + 1 is past the rate.
      const next = await debtorTrade(rec(HALF + 1n), half, creditorBuyer, { lienRates });
      expect(next.signed).toBe(false);
      expect(next.reasons).toContain('lien-refused-not-expected');
      expect(await signedTotal()).toBe(HALF - 1n);
    });

    it('recordLienRecovery itself (the audit\'s probe): a lower figure is recorded; over what is left, or under 0.01 XMR, is refused', async () => {
      const src = await sourceTrade();
      const secret = sodium.crypto_sign_keypair().privateKey;
      const base = {
        side: 'buyer' as const, source: src.code, creditor: 'buyer' as const, owedAtomic: OWED, proceedsAtomic: PROCEEDS,
        lienId: LIEN, debtor: DEBTOR, creditorAccount: CREDITOR, rateBps: LIEN_DEFAULT_RATE_BPS, rateApprovals: [],
      };
      const attempt = async (amountAtomic: bigint, trade = newTradeCode()) => {
        const c = await db.connect();
        try {
          await c.query('begin');
          const out = await recordLienRecovery(c, trade, { ...base, amountAtomic }, { signingSecret: secret, now: NOW }).then(() => 'ok', (e: unknown) => e);
          await c.query(out === 'ok' ? 'commit' : 'rollback');
          return out;
        } finally {
          c.release();
        }
      };
      for (const bad of [LIEN_RECOVERY_MIN_ATOMIC - 1n, 0n, FULL + 1n]) {
        const e = await attempt(bad);
        expect(e, String(bad)).toBeInstanceOf(LienRefused);
      }
      expect(((await attempt(FULL + 1n)) as LienRefused).reason).toBe('not-expected');
      expect(await attempt(holdB)).toBe('ok');
      // Left is now FULL: one atomic unit more is refused, the figure itself is recorded.
      expect(((await attempt(FULL + 1n)) as LienRefused).reason).toBe('over-owed');
      expect(await attempt(FULL)).toBe('ok');
      expect(await signedTotal()).toBe(OWED);
    });

    it('a seller who owes: a sale taken while another was unsigned (the rest of the lien) is signed first, then the other', async () => {
      // The seller's extra is the same remainder (pickFor): A reserves the whole lien, B the rest; with
      // a 0.25 XMR take and lien, B's rest is under the floor, so here A is a buy and B a sale.
      const src = await sourceTrade();
      const sale = expectedSellerRecovery({ takeAmountAtomic: PROCEEDS, rateBps: LIEN_DEFAULT_RATE_BPS, leftAtomic: OWED - holdA });
      expect(sale).toBe(OWED - FULL);
      const { buyerAccount: _b, ...rest } = await sourceOf(src);
      const code = newTradeCode();
      const buyer = await trader(code, 'buyer');
      const seller = await trader(code, 'seller');
      const item = {
        trade: code, participants: { buyer: buyer.reg, seller: seller.reg },
        terms: { ...N_TERMS, sellerLienRecovery: { address: CREDITOR_ADDRESS, amountAtomic: sale.toString() } },
        sellerLienSource: { ...rest, sellerAccount: DEBTOR },
      } as WorkItem;
      const r = reasonsOf();
      const net = fakeNetwork(() => [item]);
      expect(await (await moderation(net.fetch, () => {}, r.log, { lienRulings: creditorBuyer })).tick()).toEqual([code]);
      expect(r.reasons.filter((m) => m.startsWith('lien-refused'))).toEqual([]);
      const a = await debtorTrade(rec(holdA), await sourceOf(src), creditorBuyer);
      expect(a.signed).toBe(true);
      expect(await signedTotal()).toBe(OWED);
    });
  });

  it('a restart re-posts a trade it already signed without counting its recovery twice', async () => {
    const src = await sourceTrade();
    const a = await debtorTrade(rec(FULL), await sourceOf(src), creditorBuyer);
    expect(a.signed).toBe(true);
    const again = fakeNetwork(() => [a.item]);
    await (await moderation(again.fetch, () => {}, undefined, { lienRulings: creditorBuyer })).tick();
    const { rows } = await db.query<{ n: number }>('select count(*)::int as n from mod_lien_recoveries where trade = $1', [a.code]);
    expect(rows[0]!.n).toBe(1);
  });

  // Owner 27 Nov 2026 (docs/lien-recovery.md "Debtor is the seller"): a selling debtor's extra, in its
  // own `sellerLienRecovery` with its own `sellerLienSource` (this trade's seller), checked by the same
  // rules; the figure is expectedSellerRecovery of the amount at take.
  describe('a seller who owes the lien (owner 27 Nov 2026)', () => {
    const TAKE = 250_000_000_000n; // N_TERMS: 0.25 XMR at take; the lien (the source trade's XMR) is 0.25 XMR too
    async function sellerSourceOf(src: { code: string; creditor: Identity }, over: Record<string, unknown> = {}) {
      const { buyerAccount: _b, ...rest } = await sourceOf(src);
      return { ...rest, sellerAccount: DEBTOR, ...over };
    }
    async function sellerTrade(
      srec: { address: string; amountAtomic: bigint } | null,
      sellerLienSource: unknown,
      over: { lienRecovery?: { address: string; amountAtomic: bigint }; lienSource?: unknown; lienRecoveryOn?: boolean; lienRates?: ModerationDeps['lienRates'] } = {},
    ) {
      const code = newTradeCode();
      const buyer = await trader(code, 'buyer');
      const seller = await trader(code, 'seller');
      const terms: AttestedTerms = {
        ...N_TERMS,
        ...(over.lienRecovery !== undefined ? { lienRecovery: { address: over.lienRecovery.address, amountAtomic: over.lienRecovery.amountAtomic.toString() } } : {}),
        ...(srec !== null ? { sellerLienRecovery: { address: srec.address, amountAtomic: srec.amountAtomic.toString() } } : {}),
      };
      const item = {
        trade: code, participants: { buyer: buyer.reg, seller: seller.reg }, terms,
        ...(over.lienSource !== undefined ? { lienSource: over.lienSource } : {}),
        ...(sellerLienSource !== undefined ? { sellerLienSource } : {}),
      } as WorkItem;
      const net = fakeNetwork(() => [item]);
      const r = reasonsOf();
      const done = await (await moderation(net.fetch, () => {}, r.log, {
        lienRulings: creditorBuyer,
        ...(over.lienRecoveryOn === false ? { lienRecovery: false } : {}),
        ...(over.lienRates !== undefined ? { lienRates: over.lienRates } : {}),
      })).tick();
      const signed = (await db.query('select 1 from signed_terms where trade = $1', [code])).rows.length === 1;
      return { code, done, signed, reasons: r.reasons, net, item, seller };
    }

    it('signs exactly the expected extra to the creditor\'s signed address and records it as the seller\'s', async () => {
      const src = await sourceTrade();
      const n = await sellerTrade(rec(TAKE), await sellerSourceOf(src));
      expect(n.done).toEqual([n.code]);
      const report = n.net.reports.find((x) => x.attestation.trade === n.code)!;
      expect(report.attestation.terms?.sellerLienRecovery).toEqual({ address: CREDITOR_ADDRESS, amountAtomic: TAKE.toString() });
      expect(report.attestation.terms).not.toHaveProperty('lienRecovery');
      const { rows } = await db.query('select debtor_side, lien_id, creditor, amount_atomic::text as amount from mod_lien_recoveries where trade = $1', [n.code]);
      expect(rows).toEqual([{ debtor_side: 'seller', lien_id: LIEN, creditor: 'buyer', amount: TAKE.toString() }]);
      expect(n.net.lienStatements[0]!.statement).toMatchObject({ lienId: LIEN, debtor: DEBTOR, rateBps: LIEN_DEFAULT_RATE_BPS });
      // The seller's device accepts exactly the extra it confirmed, and none other.
      const seller = n.item.participants.seller;
      const base = { trade: n.code, role: 'seller' as const, signPublic: seller.signPublic, boxPublic: seller.boxPublic, ownAddress: N_TERMS.sellerRefund, identityCreatedAt: NOW.getTime() };
      await expect(verifyAttestation(report.attestation, report.sig, modSign.public, { ...base, deal: { ...DEAL, sellerLienRecoveryAtomic: TAKE } })).resolves.toBeUndefined();
      await expect(verifyAttestation(report.attestation, report.sig, modSign.public, { ...base, deal: DEAL })).rejects.toMatchObject({ code: 'wrong-terms' });
    });

    it('compromised API: a seller extra that is injected, inflated, mis-sourced or redirected is refused and nothing is signed', async () => {
      const src = await sourceTrade();
      const ok = await sellerSourceOf(src);
      const cases: Array<[string, Awaited<ReturnType<typeof sellerTrade>>]> = [
        ['lien-refused-off', await sellerTrade(rec(TAKE), ok, { lienRecoveryOn: false })],
        ['lien-refused-no-source', await sellerTrade(rec(TAKE), undefined)],
        ['lien-refused-bad-source', await sellerTrade(null, ok)],
        // The buyer's source shape (buyerAccount) is not a seller source.
        ['lien-refused-bad-source', await sellerTrade(rec(TAKE), await sourceOf(src))],
        ['lien-refused-not-debtor', await sellerTrade(rec(TAKE), await sellerSourceOf(src, { sellerAccount: '33333333-3333-4333-8333-333333333333' }))],
        ['lien-refused-over-rate', await sellerTrade(rec(TAKE + 1n), ok)],
        ['lien-refused-over-rate', await sellerTrade(rec(LIEN_RECOVERY_MIN_ATOMIC - 1n), ok)],
        ['lien-refused-wrong-address', await sellerTrade(rec(TAKE, '4'.padEnd(95, 'Z')), ok)],
        ['lien-refused-wrong-address', await sellerTrade(rec(TAKE, N_TERMS.sellerRefund), await sellerSourceOf(src, { address: await signedAddress(src, src.creditor, N_TERMS.sellerRefund) }))],
      ];
      for (const [reason, c] of cases) {
        expect(c.done, reason).toEqual([]);
        expect(c.signed, reason).toBe(false);
        expect(c.reasons, reason).toContain(reason);
        expect(c.net.reports, reason).toEqual([]);
      }
    });

    it('one remainder for buys and sales: after a buyer recovery the next sale\'s extra is exactly what is left; more is over-owed', async () => {
      const src = await sourceTrade();
      const a = await debtorTrade(rec(FULL), await sourceOf(src), creditorBuyer);
      expect(a.signed).toBe(true);
      const over = await sellerTrade(rec(TAKE), await sellerSourceOf(src));
      expect(over.signed).toBe(false);
      expect(over.reasons).toContain('lien-refused-over-owed');
      const left = TAKE - FULL; // 0.010000000001 XMR: at least the 0.01 XMR floor
      const b = await sellerTrade(rec(left), await sellerSourceOf(src));
      expect(b.signed).toBe(true);
    });

    it("finding F1: a sale that lapsed with no coin frees the seller's extra once the watcher sees it closed, and the debtor's next sale attests", async () => {
      const src = await sourceTrade();
      const a = await sellerTrade(rec(TAKE), await sellerSourceOf(src));
      expect(a.signed).toBe(true);
      // The whole lien is in a's extra: another sale's is over-owed while it counts.
      const blocked = await sellerTrade(rec(TAKE), await sellerSourceOf(src));
      expect(blocked.signed).toBe(false);
      expect(blocked.reasons).toContain('lien-refused-over-owed');
      // a's escrow is set up and never gets a coin; past fundBy the API lapses it with its record
      // closed (`closedAt`, the watch list's `closed`) and stops counting the seller's hold.
      const api = { state: 'funding', closed: false };
      const net = fakeNetwork(() => [], () => [{ trade: a.code, chat: null, settleKind: null, paused: false, ...api }]);
      const coinless = {
        ready: async () => '5'.padEnd(95, 'E'),
        settle: async () => null,
        funds: async () => ({ balance: 0n, unlocked: 0n, incoming: [], chainHeight: 100, outgoing: [] }),
        spendInfo: async () => {
          throw new Error('not used');
        },
        importSpendInfo: async () => {
          throw new Error('not used');
        },
        stop: async () => {},
      } as unknown as PartyHandle;
      const r = reasonsOf();
      const mod = await moderation(net.fetch, () => {}, r.log, { lienRulings: creditorBuyer, startParty: async () => coinless });
      const freed = async () =>
        (await db.query<{ f: boolean }>(`select freed_at is not null as f from mod_lien_recoveries where trade = $1 and debtor_side = 'seller'`, [a.code])).rows[0]!.f;
      await expect.poll(async () => {
        await mod.watch();
        return net.watchReports.some((x) => x.trade === a.code && x.kind === 'chain');
      }).toBe(true);
      expect(await freed()).toBe(false);
      api.state = 'lapsed';
      api.closed = true;
      await mod.watch();
      expect(await freed()).toBe(true);
      const next = await sellerTrade(rec(TAKE), await sellerSourceOf(src));
      expect(next.reasons).not.toContain('lien-refused-over-owed');
      expect(next.signed).toBe(true);
      expect(next.done).toEqual([next.code]);
    });

    it('both parties owe: one trade carries both recoveries, each checked against its own lien and recorded by side', async () => {
      const srcB = await sourceTrade();
      const srcS = await sourceTrade();
      const buyerLien = LIEN;
      const sellerLien = randomUUID();
      const BUYER_DEBTOR = '55555555-5555-4555-8555-555555555555';
      const n = await sellerTrade(
        rec(TAKE, '4'.padEnd(95, 'Q')),
        await sellerSourceOf(srcS, { lienId: sellerLien, address: await signedAddress(srcS, srcS.creditor, '4'.padEnd(95, 'Q')) }),
        { lienRecovery: rec(FULL), lienSource: await sourceOf(srcB, { lienId: buyerLien, debtorAccount: BUYER_DEBTOR, buyerAccount: BUYER_DEBTOR }) },
      );
      expect(n.done).toEqual([n.code]);
      const terms = n.net.reports.find((x) => x.attestation.trade === n.code)!.attestation.terms!;
      expect(terms.lienRecovery).toEqual({ address: CREDITOR_ADDRESS, amountAtomic: FULL.toString() });
      expect(terms.sellerLienRecovery).toEqual({ address: '4'.padEnd(95, 'Q'), amountAtomic: TAKE.toString() });
      const { rows } = await db.query('select debtor_side, lien_id from mod_lien_recoveries where trade = $1 order by debtor_side', [n.code]);
      expect(rows).toEqual([{ debtor_side: 'buyer', lien_id: buyerLien }, { debtor_side: 'seller', lien_id: sellerLien }]);
      // Never both to one address.
      const same = await sellerTrade(
        rec(TAKE),
        await sellerSourceOf(srcS, { lienId: randomUUID() }),
        { lienRecovery: rec(FULL), lienSource: await sourceOf(srcB, { lienId: randomUUID(), debtorAccount: BUYER_DEBTOR, buyerAccount: BUYER_DEBTOR }) },
      );
      expect(same.signed).toBe(false);
      expect(same.reasons).toContain('lien-refused-wrong-address');
    });

    it('fix-lien-first-sight: main.ts records multiple recoveries in deterministic source:creditor lock order', async () => {
      const s1 = await sourceTrade();
      const s2 = await sourceTrade();
      const [low, high] = s1.code < s2.code ? [s1, s2] : [s2, s1];
      const buyerLien = LIEN;
      const sellerLien = randomUUID();
      const BUYER_DEBTOR = '55555555-5555-4555-8555-555555555555';
      // checkLienRecoveries returns buyer (high) before seller (low); main.ts must sort to low before high.
      const n = await sellerTrade(
        rec(TAKE, '4'.padEnd(95, 'Q')),
        await sellerSourceOf(low, { lienId: sellerLien, address: await signedAddress(low, low.creditor, '4'.padEnd(95, 'Q')) }),
        { lienRecovery: rec(FULL), lienSource: await sourceOf(high, { lienId: buyerLien, debtorAccount: BUYER_DEBTOR, buyerAccount: BUYER_DEBTOR }) },
      );
      expect(n.done).toEqual([n.code]);
      const { rows } = await db.query<{ source_code: string; debtor_side: string }>(
        'select source_code, debtor_side from mod_lien_recoveries where trade = $1 order by id',
        [n.code],
      );
      expect(rows).toEqual([
        { source_code: low.code, debtor_side: 'seller' },
        { source_code: high.code, debtor_side: 'buyer' },
      ]);
    });

    it('senior-approved lower share (#45) scales the seller extra, spends the request approval once, and rejects unapproved rates', async () => {
      const src = await sourceTrade();
      const quarter = (TAKE * 2500n) / 10_000n; // 0.0625 XMR
      // Without an approval, a 25% seller recovery is refused.
      const unapproved = await sellerTrade(rec(quarter), await sellerSourceOf(src, { rateBps: 2500 }));
      expect(unapproved.signed).toBe(false);
      expect(unapproved.reasons).toContain('lien-refused-rate-unverified');

      // With a tap-less senior rate-request approval (`req:<lienId>:<reqId>`), 25% is accepted and pinned.
      const reqNonce = `req:${LIEN}:${randomUUID()}`;
      const lienRates = { approvals: async () => [{ rateBps: 2500, nonce: reqNonce }] };
      const ok = await sellerTrade(rec(quarter), await sellerSourceOf(src, { rateBps: 2500 }), { lienRates });
      expect(ok.signed).toBe(true);
      expect((await db.query('select rate_bps from mod_liens where lien_id = $1', [LIEN])).rows).toEqual([{ rate_bps: 2500 }]);
      expect((await db.query('select nonce, rate_bps, from_rate_bps from mod_lien_rate_taps where lien_id = $1', [LIEN])).rows)
        .toEqual([{ nonce: reqNonce, rate_bps: 2500, from_rate_bps: LIEN_DEFAULT_RATE_BPS }]);
      await freeLienRecoveries(db, ok.code);

      // Immediately after lowering 100% -> 25%, an in-flight sale reserved at 100% still passes during LIEN_RATE_GRACE_HOURS without reverting the pinned 25% rate.
      const inFlight = await sellerTrade(rec(TAKE), await sellerSourceOf(src, { rateBps: LIEN_DEFAULT_RATE_BPS }), { lienRates });
      expect(inFlight.signed).toBe(true);
      expect((await db.query('select rate_bps from mod_liens where lien_id = $1', [LIEN])).rows).toEqual([{ rate_bps: 2500 }]);
      await freeLienRecoveries(db, inFlight.code);

      // Past the 24-hour grace window, 100% without a new approval is refused.
      await db.query(`update mod_lien_rate_taps set applied_at = now() - interval '25 hours' where lien_id = $1`, [LIEN]);
      const expired = await sellerTrade(rec(TAKE), await sellerSourceOf(src, { rateBps: LIEN_DEFAULT_RATE_BPS }), { lienRates });
      expect(expired.signed).toBe(false);
      expect(expired.reasons).toContain('lien-refused-rate-unverified');
    });

    it('never more than its own figure: one atomic unit over expected at an approved rate below 100% is refused not-expected', async () => {
      const src = await sourceTrade();
      const lienRates = { approvals: async () => [{ rateBps: 5000, nonce: `req:${LIEN}:${randomUUID()}` }] };
      const halfSrc = await sellerSourceOf(src, { rateBps: 5000 });
      const expected = expectedSellerRecovery({ takeAmountAtomic: TAKE, rateBps: 5000, leftAtomic: TAKE });
      expect(expected).toBe(HALF);
      // At 50% the expected seller recovery (HALF) is under the 100% cap (TAKE), so expected + 1n passes
      // checkSide and is refused in recordLienRecovery as not-expected (not over-rate).
      const over = await sellerTrade(rec(expected + 1n), halfSrc, { lienRates });
      expect(over.done).toEqual([]);
      expect(over.signed).toBe(false);
      expect(over.reasons).toContain('lien-refused-not-expected');
      expect(over.net.reports).toEqual([]);
      // Under expected is signed, and a subsequent sale 1 atomic unit above expected (still within owed) is also refused not-expected.
      const under = await sellerTrade(rec(expected - 1n), halfSrc, { lienRates });
      expect(under.signed).toBe(true);
      const nextOver = await sellerTrade(rec(expected + 1n), halfSrc, { lienRates });
      expect(nextOver.done).toEqual([]);
      expect(nextOver.signed).toBe(false);
      expect(nextOver.reasons).toContain('lien-refused-not-expected');
      const { rows } = await db.query<{ s: string }>('select coalesce(sum(amount_atomic), 0)::text as s from mod_lien_recoveries where lien_id = $1 and freed_at is null', [LIEN]);
      expect(BigInt(rows[0]!.s)).toBe(expected - 1n);
    });
  });

  it('the co-signing devices refuse what an API could get past nothing else: the buyer accepts only its own figure (review B1)', async () => {
    const src = await sourceTrade();
    const n = await debtorTrade(rec(FULL), await sourceOf(src), creditorBuyer);
    const report = n.net.reports.find((x) => x.attestation.trade === n.code)!;
    const buyer = n.item.participants.buyer;
    const base = { trade: n.code, role: 'buyer' as const, signPublic: buyer.signPublic, boxPublic: buyer.boxPublic, ownAddress: N_TERMS.buyerPayout, identityCreatedAt: NOW.getTime() };
    await expect(verifyAttestation(report.attestation, report.sig, modSign.public, { ...base, deal: { ...DEAL, lienRecoveryAtomic: FULL } })).resolves.toBeUndefined();
    await expect(verifyAttestation(report.attestation, report.sig, modSign.public, { ...base, deal: DEAL })).rejects.toMatchObject({ code: 'wrong-terms' });
    await expect(verifyAttestation(report.attestation, report.sig, modSign.public, { ...base, deal: { ...DEAL, lienRecoveryAtomic: FULL - 1n } })).rejects.toMatchObject({ code: 'wrong-terms' });
  });

  it('fix-lien-statements-tick: tick() posts unposted mod_liens rows even when pullWork() returns []', async () => {
    const src = await sourceTrade();
    const n = await debtorTrade(rec(FULL), await sourceOf(src), creditorBuyer);
    expect(n.done).toEqual([n.code]);
    // Simulate a transient failure or restart that left the signed statement unposted.
    await db.query('update mod_liens set posted_at = null where lien_id = $1', [LIEN]);

    const net = fakeNetwork(() => []);
    const mod = await moderation(net.fetch);
    expect(await mod.tick()).toEqual([]);
    expect(net.lienStatements).toHaveLength(1);
    expect(net.lienStatements[0]!.statement).toMatchObject({ lienId: LIEN, debtor: DEBTOR });
    const { rows } = await db.query<{ posted_at: Date | null }>('select posted_at from mod_liens where lien_id = $1', [LIEN]);
    expect(rows[0]!.posted_at).not.toBeNull();
  });

  it('fix-lien-statements-tick: permanent 409 lien-mismatch backs off and does not spam logs on repeated tick() calls', async () => {
    const src = await sourceTrade();
    const n = await debtorTrade(rec(FULL), await sourceOf(src), creditorBuyer);
    expect(n.done).toEqual([n.code]);
    await db.query('update mod_liens set posted_at = null where lien_id = $1', [LIEN]);

    let atMs = NOW.getTime();
    let posts = 0;
    let mode: '409' | '500' | '201' = '409';
    const baseNet = fakeNetwork(() => []);
    const fetch: Fetch = async (url, init) => {
      const u = new URL(url);
      if (u.origin === API && init.method === 'POST' && u.pathname === '/internal/v1/reports') {
        const body = JSON.parse(init.body ?? '{}') as { kind?: string };
        if (body.kind === 'lien-statement') {
          posts += 1;
          if (mode === '409') return { status: 409, json: async () => ({ error: 'lien-mismatch' }) };
          if (mode === '500') return { status: 500, json: async () => ({ error: 'boom' }) };
          return baseNet.fetch(url, init);
        }
      }
      return baseNet.fetch(url, init);
    };

    const r = reasonsOf();
    const mod = await moderation(fetch, () => {}, r.log, { now: () => new Date(atMs) });

    // Five consecutive ticks at the same time: only one attempt and one log line.
    for (let i = 0; i < 5; i++) await mod.tick();
    expect(posts).toBe(1);
    expect(r.reasons.filter((x) => x === 'lien-statement-refused-409')).toEqual(['lien-statement-refused-409']);

    // Even after the backoff window elapses and a retry still returns 409 lien-mismatch, no duplicate log is emitted.
    atMs += 61_000;
    await mod.tick();
    expect(posts).toBe(2);
    expect(r.reasons.filter((x) => x === 'lien-statement-refused-409')).toEqual(['lien-statement-refused-409']);

    // Backoff doubled (2 minutes): ticking +61s later still skips.
    atMs += 61_000;
    await mod.tick();
    expect(posts).toBe(2);

    // Once the next backoff elapses and the API accepts (201), it marks posted and stops retrying.
    mode = '201';
    atMs += 61_000;
    await mod.tick();
    expect(posts).toBe(3);
    expect(baseNet.lienStatements).toHaveLength(1);
    const { rows } = await db.query<{ posted_at: Date | null }>('select posted_at from mod_liens where lien_id = $1', [LIEN]);
    expect(rows[0]!.posted_at).not.toBeNull();
  });

  /** The test pool, with the queries `fail` picks rejected (a database error on exactly those). */
  const failingDb = (fail: (sql: string, params: unknown[]) => boolean): pg.Pool =>
    new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === 'query') {
          return async (...args: unknown[]) => {
            if (typeof args[0] === 'string' && fail(args[0], Array.isArray(args[1]) ? args[1] : [])) throw new Error('db down');
            return (target.query as (...a: unknown[]) => unknown).apply(target, args);
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
  const UNPOSTED_SQL = 'from mod_liens where posted_at is null';

  it('fix-lien-statements-tick: a new signature inside the 409 backoff window is posted on the next tick, with a fresh backoff', async () => {
    const src = await sourceTrade();
    const n = await debtorTrade(rec(FULL), await sourceOf(src), creditorBuyer);
    expect(n.done).toEqual([n.code]);
    await db.query('update mod_liens set posted_at = null where lien_id = $1', [LIEN]);

    let atMs = NOW.getTime();
    const sent: string[] = [];
    let mode: '409' | '201' = '409';
    const baseNet = fakeNetwork(() => []);
    const fetch: Fetch = async (url, init) => {
      const u = new URL(url);
      if (u.origin === API && init.method === 'POST' && u.pathname === '/internal/v1/reports') {
        const body = JSON.parse(init.body ?? '{}') as { kind?: string; sig?: string };
        if (body.kind === 'lien-statement') {
          sent.push(body.sig!);
          if (mode === '409') return { status: 409, json: async () => ({ error: 'lien-mismatch' }) };
        }
      }
      return baseNet.fetch(url, init);
    };
    const r = reasonsOf();
    const mod = await moderation(fetch, () => {}, r.log, { now: () => new Date(atMs) });

    await mod.tick();
    const oldSig = (await db.query<{ sig: string }>('select sig from mod_liens where lien_id = $1', [LIEN])).rows[0]!.sig;
    expect(sent).toEqual([oldSig]);
    await mod.tick(); // inside the 60 s window: skipped
    expect(sent).toEqual([oldSig]);

    // Re-signed (a new statement, e.g. a rate change) while the old one is still backing off.
    const newSig = 'cd'.repeat(64);
    await db.query('update mod_liens set sig = $2, posted_at = null where lien_id = $1', [LIEN, newSig]);
    await mod.tick();
    expect(sent).toEqual([oldSig, newSig]);
    // Refused again: a new refusal for the new signature is logged, and its backoff starts afresh at 60 s.
    expect(r.reasons.filter((x) => x === 'lien-statement-refused-409')).toHaveLength(2);

    mode = '201';
    atMs += 61_000;
    await mod.tick();
    expect(sent).toEqual([oldSig, newSig, newSig]);
    expect(baseNet.lienStatements.map((x) => x.sig)).toEqual([newSig]);
    expect((await db.query<{ posted_at: Date | null }>('select posted_at from mod_liens where lien_id = $1', [LIEN])).rows[0]!.posted_at).not.toBeNull();
  });

  it('fix-lien-statements-tick: a transient refusal (500) or network error (status 0) is retried on every tick without backoff and logged once', async () => {
    const src = await sourceTrade();
    const n = await debtorTrade(rec(FULL), await sourceOf(src), creditorBuyer);
    expect(n.done).toEqual([n.code]);
    await db.query('update mod_liens set posted_at = null where lien_id = $1', [LIEN]);

    let posts = 0;
    let mode: '500' | 'throw' | '201' = '500';
    const baseNet = fakeNetwork(() => []);
    const fetch: Fetch = async (url, init) => {
      const u = new URL(url);
      if (u.origin === API && init.method === 'POST' && u.pathname === '/internal/v1/reports') {
        const body = JSON.parse(init.body ?? '{}') as { kind?: string };
        if (body.kind === 'lien-statement') {
          posts += 1;
          if (mode === '500') return { status: 500, json: async () => ({ error: 'boom' }) };
          if (mode === 'throw') throw new Error('ECONNRESET');
        }
      }
      return baseNet.fetch(url, init);
    };
    const r = reasonsOf();
    // The clock never moves: a backoff of any length would skip every retry.
    const mod = await moderation(fetch, () => {}, r.log, { now: () => NOW });

    for (let i = 0; i < 3; i++) await mod.tick();
    expect(posts).toBe(3);
    expect(r.reasons.filter((x) => x === 'lien-statement-refused-500')).toEqual(['lien-statement-refused-500']);

    mode = 'throw';
    for (let i = 0; i < 3; i++) await mod.tick();
    expect(posts).toBe(6);
    expect(r.reasons.filter((x) => x === 'lien-statement-refused-0')).toEqual(['lien-statement-refused-0']);

    mode = '201';
    await mod.tick();
    expect(posts).toBe(7);
    expect(baseNet.lienStatements).toHaveLength(1);
    expect((await db.query<{ posted_at: Date | null }>('select posted_at from mod_liens where lien_id = $1', [LIEN])).rows[0]!.posted_at).not.toBeNull();
  });

  it('fix-lien-statements-tick: statements are posted even when pullWork() fails', async () => {
    const src = await sourceTrade();
    const n = await debtorTrade(rec(FULL), await sourceOf(src), creditorBuyer);
    expect(n.done).toEqual([n.code]);
    await db.query('update mod_liens set posted_at = null where lien_id = $1', [LIEN]);

    const baseNet = fakeNetwork(() => []);
    const fetch: Fetch = async (url, init) => {
      const u = new URL(url);
      if (u.origin === API && init.method === 'GET' && u.pathname === '/internal/v1/work') return { status: 503, json: async () => ({}) };
      return baseNet.fetch(url, init);
    };
    const r = reasonsOf();
    const mod = await moderation(fetch, () => {}, r.log);
    expect(await mod.tick()).toEqual([]);
    expect(r.reasons).toContain('work-unavailable');
    expect(baseNet.lienStatements).toHaveLength(1);
    expect((await db.query<{ posted_at: Date | null }>('select posted_at from mod_liens where lien_id = $1', [LIEN])).rows[0]!.posted_at).not.toBeNull();
  });

  it('fix-lien-statements-tick: a failing mod_liens query is logged once, tick() still resolves with its work, and the pass goes on to the other ticks', async () => {
    const code = newTradeCode();
    const buyer = await trader(code, 'buyer');
    const seller = await trader(code, 'seller');
    const net = fakeNetwork(() => [{ trade: code, participants: { buyer: buyer.reg, seller: seller.reg }, terms: TERMS }]);
    const r = reasonsOf();
    const broken = failingDb((sql) => sql.includes(UNPOSTED_SQL));
    const mod = await moderation(net.fetch, () => {}, r.log, { db: broken });
    await expect(mod.tick()).resolves.toEqual([code]);
    await expect(mod.tick()).resolves.toEqual([code]);
    expect(r.reasons.filter((x) => x === 'lien-statements-failed')).toEqual(['lien-statements-failed']);
    await mod.stop();

    // The running loop: the chat work (the pass after tick) is still asked for.
    let chatAsked!: () => void;
    const asked = new Promise<void>((resolve) => (chatAsked = resolve));
    const fetch: Fetch = async (url, init) => {
      if (new URL(url).pathname === '/internal/v1/chat-work') chatAsked();
      return net.fetch(url, init);
    };
    const looping = reasonsOf();
    await moderation(fetch, () => {}, looping.log, { db: broken, intervalMs: 5 });
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([asked, new Promise((_, reject) => (timer = setTimeout(() => reject(new Error('chatTick never ran')), 2_000)))]);
    clearTimeout(timer);
    expect(looping.reasons).toContain('lien-statements-failed');
    expect(looping.reasons).not.toContain('work-pass-failed');
  });

  it('fix-lien-statements-tick: a failure marking one lien posted does not stop the others being posted', async () => {
    const src = await sourceTrade();
    const n = await debtorTrade(rec(FULL), await sourceOf(src), creditorBuyer);
    expect(n.done).toEqual([n.code]);
    // This lien comes first (oldest updated_at), then another unposted one.
    await db.query(`update mod_liens set posted_at = null, updated_at = now() - interval '1 hour' where lien_id = $1`, [LIEN]);
    const other = randomUUID();
    await db.query(
      `insert into mod_liens (lien_id, source_code, creditor_side, debtor, creditor, amount_atomic, rate_bps, statement, sig)
       values ($1, 'SRCE-0000-0000-0000', 'buyer', 'debtor', 'creditor', 1000000, 5000, '{}', $2)`,
      [other, 'ab'.repeat(64)],
    );

    const net = fakeNetwork(() => []);
    const r = reasonsOf();
    const broken = failingDb((sql, params) => sql.includes('update mod_liens set posted_at = now()') && params[0] === LIEN);
    const mod = await moderation(net.fetch, () => {}, r.log, { db: broken });
    await expect(mod.tick()).resolves.toEqual([]);
    await expect(mod.tick()).resolves.toEqual([]);
    expect(r.reasons.filter((x) => x === 'lien-statements-failed')).toEqual(['lien-statements-failed']);
    const posted = async (id: string) => (await db.query<{ posted_at: Date | null }>('select posted_at from mod_liens where lien_id = $1', [id])).rows[0]!.posted_at;
    expect(await posted(LIEN)).toBeNull();
    expect(await posted(other)).not.toBeNull();
    expect(net.lienStatements.map((x) => x.statement.lienId ?? null)).toEqual([LIEN, null, LIEN]);
    // Leave nothing unposted for the tests after this one.
    await db.query('update mod_liens set posted_at = now() where lien_id = $1', [LIEN]);
  });
});

describe('owed fees at attestation (feeOwed.ts, migration 996)', () => {
  /** The debtor's later trade, on other addresses than the source trade's: a seller's ad of 0.25 XMR. */
  const N_TERMS: AttestedTerms = { ...TERMS, buyerPayout: '4'.padEnd(95, 'N'), sellerRefund: '8'.padEnd(95, 'M') };
  const SOURCE_FEE = 2_500_000_000n; // the source trade's 1% (0.25 XMR)
  const DEBTOR = '11111111-1111-4111-8111-111111111111';
  const OTHER = '33333333-3333-4333-8333-333333333333';
  const owes: NonNullable<ModerationDeps['lienRulings']> = { creditors: async () => [], feeOwedByPoster: async () => true };
  let DEBT = '';
  beforeEach(() => {
    DEBT = randomUUID();
  });

  /** Attests the source trade (the disputed one); its poster (the seller in TERMS) is the debtor. */
  async function sourceTrade(): Promise<string> {
    const code = newTradeCode();
    const buyer = await trader(code, 'buyer');
    const seller = await trader(code, 'seller');
    const net = fakeNetwork(() => [{ trade: code, participants: { buyer: buyer.reg, seller: seller.reg }, terms: TERMS }]);
    expect(await (await moderation(net.fetch)).tick()).toEqual([code]);
    return code;
  }

  const part = (src: string, amountAtomic: bigint, over: Record<string, unknown> = {}) => ({
    feeOwedId: DEBT, fromCode: src, disputeSeq: 1, debtorAccount: DEBTOR, debtorSide: 'seller', owedAtomic: SOURCE_FEE.toString(), amountAtomic: amountAtomic.toString(), ...over,
  });

  /** A later trade of the debtor's, on `side`, whose terms carry `figure` and whose work item names `source`. */
  async function debtorTrade(side: 'buyer' | 'seller', figure: bigint | null, source: unknown, rulings: NonNullable<ModerationDeps['lienRulings']> | null = owes, terms: AttestedTerms = N_TERMS, rateBps = 10_000) {
    const code = newTradeCode();
    const buyer = await trader(code, 'buyer');
    const seller = await trader(code, 'seller');
    const key = side === 'buyer' ? 'buyerFeeOwedAtomic' : 'sellerFeeOwedAtomic';
    // Owner 2 Dec 2026: a figure carries the rate pinned at take (100% here unless a case says otherwise).
    const rateKey = side === 'buyer' ? 'buyerFeeOwedRateBps' : 'sellerFeeOwedRateBps';
    const t: AttestedTerms = figure === null ? terms : { ...terms, [key]: figure.toString(), [rateKey]: rateBps };
    const srcKey = side === 'buyer' ? 'feeOwedSource' : 'sellerFeeOwedSource';
    const item = { trade: code, participants: { buyer: buyer.reg, seller: seller.reg }, terms: t, ...(source !== undefined ? { [srcKey]: source } : {}) } as WorkItem;
    const net = fakeNetwork(() => [item]);
    const reasons: string[] = [];
    const done = await (await moderation(net.fetch, () => {}, (e) => void reasons.push(e.reason), rulings === null ? {} : { lienRulings: rulings })).tick();
    const signed = (await db.query('select 1 from signed_terms where trade = $1', [code])).rows.length === 1;
    return { code, done, signed, reasons, net, buyer, seller };
  }
  /**
   * Review of 0dff897b5 (B1): the round trip. The reported attestation passes the API's report checks
   * (the fake network refuses a bad one, as the real route does) and the debtor's own device accepts
   * it with the figure it confirmed, so a field the signer drops fails here.
   */
  async function roundTrip(n: Awaited<ReturnType<typeof debtorTrade>>, side: 'buyer' | 'seller', figure: bigint, rateBps: number) {
    expect(n.net.badAttestations).toEqual([]);
    const report = n.net.reports.find((x) => x.attestation.trade === n.code)!;
    const terms = report.attestation.terms!;
    expect(isAttestedTerms(terms)).toBe(true);
    expect(side === 'buyer' ? [terms.buyerFeeOwedAtomic, terms.buyerFeeOwedRateBps] : [terms.sellerFeeOwedAtomic, terms.sellerFeeOwedRateBps]).toEqual([figure.toString(), rateBps]);
    const id = (side === 'buyer' ? n.buyer : n.seller).id;
    await expect(
      verifyAttestation(report.attestation, report.sig, modSign.public, {
        trade: n.code, role: side, signPublic: id.signPublic, boxPublic: id.boxPublic,
        deal: { ...DEAL, ...(side === 'buyer' ? { buyerFeeOwedAtomic: figure } : { sellerFeeOwedAtomic: figure }) },
        ownAddress: side === 'buyer' ? N_TERMS.buyerPayout : N_TERMS.sellerRefund, identityCreatedAt: NOW.getTime(),
      }),
    ).resolves.toBeUndefined();
  }
  const buyerSource = (parts: unknown[], buyerAccount = DEBTOR) => ({ buyerAccount, parts });
  const sellerSource = (parts: unknown[], sellerAccount = DEBTOR) => ({ sellerAccount, parts });
  const collections = async () =>
    (await db.query('select trade, debtor_side, amount_atomic::text as amount, freed_at from mod_fee_owed_collections where fee_owed_id = $1 order by id', [DEBT])).rows;

  it('signs the buyer\'s owed fee its records back, pins the debt on first sight and records the part', async () => {
    const src = await sourceTrade();
    const n = await debtorTrade('buyer', 1_000_000_000n, buyerSource([part(src, 1_000_000_000n)]), owes, N_TERMS, 5000);
    expect(n.done).toEqual([n.code]);
    await roundTrip(n, 'buyer', 1_000_000_000n, 5000);
    const report = n.net.reports.find((x) => x.attestation.trade === n.code)!;
    expect(report.attestation.terms?.buyerFeeOwedAtomic).toBe('1000000000');
    expect(report.attestation.terms?.sellerFeeOwedAtomic).toBeUndefined();
    const pin = (await db.query('select source_code, dispute_seq, debtor_side, debtor, amount_atomic::text as amount from mod_fees_owed where fee_owed_id = $1', [DEBT])).rows;
    expect(pin).toEqual([{ source_code: src, dispute_seq: 1, debtor_side: 'seller', debtor: DEBTOR, amount: SOURCE_FEE.toString() }]);
    expect(await collections()).toEqual([{ trade: n.code, debtor_side: 'buyer', amount: '1000000000', freed_at: null }]);
  });

  it('signs the seller\'s owed fee (funded on top) and records it on the seller side', async () => {
    const src = await sourceTrade();
    const n = await debtorTrade('seller', SOURCE_FEE, sellerSource([part(src, SOURCE_FEE)]), owes, N_TERMS, 7500);
    expect(n.done).toEqual([n.code]);
    await roundTrip(n, 'seller', SOURCE_FEE, 7500);
    const report = n.net.reports.find((x) => x.attestation.trade === n.code)!;
    expect(report.attestation.terms?.sellerFeeOwedAtomic).toBe(SOURCE_FEE.toString());
    expect(await collections()).toEqual([{ trade: n.code, debtor_side: 'seller', amount: SOURCE_FEE.toString(), freed_at: null }]);
  });

  it('compromised API: an injected, inflated or misattributed owed fee is refused and nothing is signed', async () => {
    const src = await sourceTrade();
    const ok = buyerSource([part(src, 1_000_000_000n)]);
    const buyerPostedSrc = newTradeCode();
    {
      // A source the debtor did not post: the buyer posted it, so its seller never owes.
      const b = await trader(buyerPostedSrc, 'buyer');
      const s = await trader(buyerPostedSrc, 'seller');
      const t: AttestedTerms = { ...TERMS, deal: { ...TERMS.deal, poster: 'buyer' } };
      const net = fakeNetwork(() => [{ trade: buyerPostedSrc, participants: { buyer: b.reg, seller: s.reg }, terms: t }]);
      expect(await (await moderation(net.fetch)).tick()).toEqual([buyerPostedSrc]);
    }
    const cases: Array<[string, Awaited<ReturnType<typeof debtorTrade>>]> = [
      ['fee-owed-refused-no-source', await debtorTrade('buyer', 1_000_000_000n, undefined)],
      ['fee-owed-refused-bad-source', await debtorTrade('buyer', null, ok)],
      ['fee-owed-refused-bad-source', await debtorTrade('buyer', 1_000_000_001n, ok)],
      ['fee-owed-refused-bad-source', await debtorTrade('buyer', 1_000_000_000n, sellerSource([part(src, 1_000_000_000n)]))],
      ['fee-owed-refused-bad-source', await debtorTrade('buyer', 1_000_000_000n, buyerSource([{ ...part(src, 1_000_000_000n), extra: 1 }]))],
      ['fee-owed-refused-bad-source', await debtorTrade('buyer', 3_000_000_000n, buyerSource([part(src, 3_000_000_000n)]))],
      ['fee-owed-refused-no-authority', await debtorTrade('buyer', 1_000_000_000n, ok, null)],
      ['fee-owed-refused-no-authority', await debtorTrade('buyer', 1_000_000_000n, ok, { creditors: async () => [] })],
      ['fee-owed-refused-no-authority', await debtorTrade('buyer', 1_000_000_000n, ok, { creditors: async () => [], feeOwedByPoster: async () => null })],
      ['fee-owed-refused-not-owed', await debtorTrade('buyer', 1_000_000_000n, ok, { creditors: async () => [], feeOwedByPoster: async () => false })],
      ['fee-owed-refused-source-unknown', await debtorTrade('buyer', 1_000_000_000n, buyerSource([part(newTradeCode(), 1_000_000_000n)]))],
      ['fee-owed-refused-not-poster', await debtorTrade('buyer', 1_000_000_000n, buyerSource([part(src, 1_000_000_000n, { debtorSide: 'buyer' })]))],
      ['fee-owed-refused-not-poster', await debtorTrade('buyer', 1_000_000_000n, buyerSource([part(buyerPostedSrc, 1_000_000_000n)]))],
      ['fee-owed-refused-over-owed', await debtorTrade('buyer', 1_000_000_000n, buyerSource([part(src, 1_000_000_000n, { owedAtomic: (SOURCE_FEE + 1n).toString() })]))],
      ['fee-owed-refused-not-debtor', await debtorTrade('buyer', 1_000_000_000n, buyerSource([part(src, 1_000_000_000n)], OTHER))],
      // Over the buyer's cap: more than its proceeds less what its output keeps.
      ['fee-owed-refused-over-cap', await debtorTrade('buyer', 250_000_000_000n, buyerSource([part(src, 250_000_000_000n)]))],
      // Owner 2 Dec 2026: over its pinned rate's share of the trade (0.01% of 0.25 XMR is 25000000).
      ['fee-owed-refused-over-rate', await debtorTrade('buyer', 25_000_001n, buyerSource([part(src, 25_000_001n)]), owes, N_TERMS, 1)],
      ['fee-owed-refused-over-rate', await debtorTrade('seller', 125_000_000_001n, sellerSource([part(src, 125_000_000_001n)]), owes, N_TERMS, 5000)],
    ];
    for (const [reason, c] of cases) {
      expect(c.done, reason).toEqual([]);
      expect(c.signed, reason).toBe(false);
      expect(c.reasons, reason).toContain(reason);
      expect(c.net.refusals, reason).toEqual([]);
      expect(c.net.reports, reason).toEqual([]);
    }
    expect(await collections()).toEqual([]);
    expect((await db.query('select 1 from mod_fees_owed where fee_owed_id = $1', [DEBT])).rows).toEqual([]);
  });

  it('a debt\'s pin never changes: a later trade naming another amount, source or debtor for it is refused', async () => {
    const src = await sourceTrade();
    const other = await sourceTrade();
    expect((await debtorTrade('buyer', 1_000_000_000n, buyerSource([part(src, 1_000_000_000n)]))).signed).toBe(true);
    for (const over of [{ owedAtomic: '2000000000' }, { fromCode: other }, { disputeSeq: 2 }]) {
      const c = await debtorTrade('buyer', 500_000_000n, buyerSource([part(src, 500_000_000n, over)]));
      expect(c.signed, JSON.stringify(over)).toBe(false);
      expect(c.reasons, JSON.stringify(over)).toContain('fee-owed-refused-debt-changed');
    }
    const c = await debtorTrade('buyer', 500_000_000n, buyerSource([part(src, 500_000_000n, { debtorAccount: OTHER })], OTHER));
    expect(c.reasons).toContain('fee-owed-refused-debt-changed');
  });

  it('security review B1: one source\'s 1% is collected once, whatever debt id or dispute number the API names', async () => {
    const src = await sourceTrade();
    // Three trades for one source, each naming the full 1%: the real debt; a new id; dispute 2; another new id.
    const first = await debtorTrade('buyer', SOURCE_FEE, buyerSource([part(src, SOURCE_FEE)]));
    expect(first.signed).toBe(true);
    const tries: Array<Record<string, unknown>> = [{ feeOwedId: randomUUID() }, { feeOwedId: randomUUID(), disputeSeq: 2 }, { feeOwedId: randomUUID() }];
    for (const over of tries) {
      const c = await debtorTrade('seller', SOURCE_FEE, sellerSource([part(src, SOURCE_FEE, over)]));
      expect(c.signed, JSON.stringify(over)).toBe(false);
      expect(c.reasons, JSON.stringify(over)).toContain('fee-owed-refused-debt-changed');
    }
    expect((await db.query('select fee_owed_id from mod_fees_owed where source_code = $1', [src])).rows).toEqual([{ fee_owed_id: DEBT }]);
    // Even past the early check (two attestations at once): the record itself refuses a second id or an over-collection.
    const { recordFeeOwed } = await import('../src/feeOwed.js');
    const base = { side: 'seller' as const, source: src, disputeSeq: 1, debtorSide: 'seller' as const, debtor: DEBTOR, owedAtomic: SOURCE_FEE, amountAtomic: 1n, sourceFeeAtomic: SOURCE_FEE };
    for (const [p, reason] of [[{ ...base, feeOwedId: randomUUID() }, 'fee-owed-refused-debt-changed'], [{ ...base, feeOwedId: DEBT }, 'fee-owed-refused-over-owed']] as const) {
      const client = await db.connect();
      try {
        await client.query('begin');
        await expect(recordFeeOwed(client, newTradeCode(), p)).rejects.toThrow(reason);
      } finally {
        await client.query('rollback');
        client.release();
      }
    }
  });

  it('security review B2: an overturned round-1 refund is passed as owed only once this service saw that refund settle', async () => {
    const src = await sourceTrade();
    const seen: boolean[] = [];
    const rulings = { creditors: async () => [], feeOwedByPoster: async (_c: string, _r: unknown, refunded: boolean) => (seen.push(refunded), refunded) };
    const before = await debtorTrade('buyer', SOURCE_FEE, buyerSource([part(src, SOURCE_FEE)]), rulings);
    expect(before.signed).toBe(false);
    expect(before.reasons).toContain('fee-owed-refused-not-owed');
    await db.query(`insert into mod_settled_pending (trade, tx_hash, escrow_address, kind) values ($1, $2, 'x', 'dispute-buyer')`, [src, 'a'.repeat(64)]);
    expect((await debtorTrade('buyer', SOURCE_FEE, buyerSource([part(src, SOURCE_FEE)]), rulings)).signed).toBe(false);
    await db.query(`insert into mod_settled_pending (trade, tx_hash, escrow_address, kind) values ($1, $2, 'x', 'dispute-seller')`, [src, 'b'.repeat(64)]);
    expect((await debtorTrade('buyer', SOURCE_FEE, buyerSource([part(src, SOURCE_FEE)]), rulings)).signed).toBe(true);
    expect(seen).toEqual([false, false, true]);
  });

  it('never more in total than the debt: parts not freed count; a freed part stops counting; a restart re-records nothing twice', async () => {
    const src = await sourceTrade();
    const a = await debtorTrade('buyer', 2_000_000_000n, buyerSource([part(src, 2_000_000_000n)]));
    expect(a.signed).toBe(true);
    // 0.5 of 2.5 left: one atomic unit more is refused; the exact rest is signed.
    const over = await debtorTrade('seller', 500_000_001n, sellerSource([part(src, 500_000_001n)]));
    expect(over.signed).toBe(false);
    expect(over.reasons).toContain('fee-owed-refused-over-owed');
    const b = await debtorTrade('seller', 500_000_000n, sellerSource([part(src, 500_000_000n)]));
    expect(b.signed).toBe(true);
    const full = await debtorTrade('buyer', 1n, buyerSource([part(src, 1n)]));
    expect(full.reasons).toContain('fee-owed-refused-over-owed');
    // The first trade ends without paying (a refund): its part is freed and the room comes back.
    await freeLienRecoveries(db, a.code);
    expect((await collections()).map((r) => [r.trade, r.freed_at === null])).toEqual([[a.code, false], [b.code, true]]);
    const c = await debtorTrade('buyer', 2_000_000_000n, buyerSource([part(src, 2_000_000_000n)]));
    expect(c.signed).toBe(true);
    // A restart signs the same trade again from its stored attestation; the debt is not counted twice.
    const before = await collections();
    const { recordFeeOwed } = await import('../src/feeOwed.js');
    const client = await db.connect();
    try {
      await client.query('begin');
      await recordFeeOwed(client, c.code, { side: 'buyer', feeOwedId: DEBT, source: src, disputeSeq: 1, debtorSide: 'seller', debtor: DEBTOR, owedAtomic: SOURCE_FEE, amountAtomic: 2_000_000_000n, sourceFeeAtomic: SOURCE_FEE });
      await client.query('commit');
    } finally {
      client.release();
    }
    expect(await collections()).toEqual(before);
  });

  it('review of 0dff897b5: a report the API does not take frees its parts while unposted; a later post counts them again only if they still fit', async () => {
    const src = await sourceTrade();
    const freedOf = async (code: string) =>
      (await db.query<{ freed: boolean }>('select freed_at is not null as freed from mod_fee_owed_collections where trade = $1', [code])).rows.map((r) => r.freed);
    const unposted = async (code: string) => (await db.query('select 1 from signed_terms where trade = $1 and posted_at is null', [code])).rows.length === 1;
    /** A debtor's buy that the fake API answers with `status()` while true. */
    const pending = async (figure: bigint, status: () => number) => {
      const code = newTradeCode();
      const buyer = await trader(code, 'buyer');
      const seller = await trader(code, 'seller');
      const item = {
        trade: code, participants: { buyer: buyer.reg, seller: seller.reg },
        terms: { ...N_TERMS, buyerFeeOwedAtomic: figure.toString(), buyerFeeOwedRateBps: 10_000 }, feeOwedSource: buyerSource([part(src, figure)]),
      } as WorkItem;
      const net = fakeNetwork(() => [item], undefined, { attestationStatus: status });
      const reasons: string[] = [];
      const mod = await moderation(net.fetch, () => {}, (e) => void reasons.push(e.reason), { lienRulings: owes });
      return { code, net, reasons, mod };
    };
    // A: signed for 2 of the 2.5 owed, the API answers 503: not posted, the part stops counting.
    let answer = 503;
    const a = await pending(2_000_000_000n, () => answer);
    expect(await a.mod.tick()).toEqual([]);
    expect(a.reasons).toContain('report-refused-503');
    expect(await unposted(a.code)).toBe(true);
    expect(await freedOf(a.code)).toEqual([true]);
    // The API takes it on the next pass: the part counts again before it is posted.
    answer = 201;
    expect(await a.mod.tick()).toEqual([a.code]);
    expect(await freedOf(a.code)).toEqual([false]);
    expect(await unposted(a.code)).toBe(false);

    // B: refused (part freed); meanwhile C takes the rest of the debt's room; B's later post is refused
    // over-owed and nothing is posted, its part staying freed.
    const b = await pending(500_000_000n, () => 400);
    expect(await b.mod.tick()).toEqual([]);
    expect(await freedOf(b.code)).toEqual([true]);
    const c = await pending(500_000_000n, () => 201);
    expect(await c.mod.tick()).toEqual([c.code]);
    // B's work item served again (its stored signed attestation is reused): the reclaim refuses first.
    const reasons: string[] = [];
    const bRetry = await moderation(b.net.fetch, () => {}, (e) => void reasons.push(e.reason), { lienRulings: owes });
    expect(await bRetry.tick()).toEqual([]);
    expect(reasons).toContain('fee-owed-refused-over-owed');
    expect(await freedOf(b.code)).toEqual([true]);
    expect(await unposted(b.code)).toBe(true);
    // Never more counted than owed: A's 2 and C's 0.5.
    const counted = await db.query<{ s: string }>('select coalesce(sum(amount_atomic), 0)::text as s from mod_fee_owed_collections where fee_owed_id = $1 and freed_at is null', [DEBT]);
    expect(counted.rows[0]!.s).toBe(SOURCE_FEE.toString());
  });

  it('owed fees and a lien recovery together stay within the caps every co-signer checks', async () => {
    const { checkFeesOwed, FeeOwedRefused } = await import('../src/feeOwed.js');
    const d = { db, feeWallet: '5'.repeat(95), payrollWallet: '6'.repeat(95), rulings: owes };
    // Seller side: the owed fee and the seller's lien extra together at most the trade amount.
    const sellerLien = { address: '4'.padEnd(95, 'R'), amountAtomic: '249000000000' };
    const over = { trade: newTradeCode(), terms: { ...N_TERMS, sellerLienRecovery: sellerLien, sellerFeeOwedAtomic: '1000000001', sellerFeeOwedRateBps: 10_000 } };
    await expect(checkFeesOwed(over, d)).rejects.toThrow(new FeeOwedRefused('over-cap'));
    // At the cap exactly, the caps pass and the next rule (its source) decides.
    const at = { trade: newTradeCode(), terms: { ...N_TERMS, sellerLienRecovery: sellerLien, sellerFeeOwedAtomic: '1000000000', sellerFeeOwedRateBps: 10_000 } };
    await expect(checkFeesOwed(at, d)).rejects.toThrow(new FeeOwedRefused('no-source'));
    // Buyer side: the lien recovery and the owed fee together at most the proceeds less the keep.
    const room = 250_000_000_000n - LIEN_BUYER_KEEPS_ATOMIC;
    const lien = { address: '4'.padEnd(95, 'R'), amountAtomic: (room - 5n).toString() };
    await expect(checkFeesOwed({ trade: newTradeCode(), terms: { ...N_TERMS, lienRecovery: lien, buyerFeeOwedAtomic: '6', buyerFeeOwedRateBps: 10_000 } }, d)).rejects.toThrow(new FeeOwedRefused('over-cap'));
    await expect(checkFeesOwed({ trade: newTradeCode(), terms: { ...N_TERMS, lienRecovery: lien, buyerFeeOwedAtomic: '5', buyerFeeOwedRateBps: 10_000 } }, d)).rejects.toThrow(new FeeOwedRefused('no-source'));
  });

  it('owner 2 Dec 2026: a figure over its pinned rate, or with no rate, is refused; at the share it passes to the next rule', async () => {
    const { checkFeesOwed, FeeOwedRefused } = await import('../src/feeOwed.js');
    const d = { db, feeWallet: '5'.repeat(95), payrollWallet: '6'.repeat(95), rulings: owes };
    // N_TERMS: 0.25 XMR on a seller's ad; 50% is 0.125 XMR of the buyer's proceeds or the seller's amount.
    const half = 125_000_000_000n;
    const t = (o: Partial<AttestedTerms>) => ({ trade: newTradeCode(), terms: { ...N_TERMS, ...o } });
    await expect(checkFeesOwed(t({ buyerFeeOwedAtomic: half.toString(), buyerFeeOwedRateBps: 5000 }), d)).rejects.toThrow(new FeeOwedRefused('no-source'));
    await expect(checkFeesOwed(t({ buyerFeeOwedAtomic: (half + 1n).toString(), buyerFeeOwedRateBps: 5000 }), d)).rejects.toThrow(new FeeOwedRefused('over-rate'));
    await expect(checkFeesOwed(t({ sellerFeeOwedAtomic: half.toString(), sellerFeeOwedRateBps: 5000 }), d)).rejects.toThrow(new FeeOwedRefused('no-source'));
    await expect(checkFeesOwed(t({ sellerFeeOwedAtomic: (half + 1n).toString(), sellerFeeOwedRateBps: 5000 }), d)).rejects.toThrow(new FeeOwedRefused('over-rate'));
    await expect(checkFeesOwed(t({ sellerFeeOwedAtomic: ((half * 3n) / 2n).toString(), sellerFeeOwedRateBps: 7500 }), d)).rejects.toThrow(new FeeOwedRefused('no-source'));
    await expect(checkFeesOwed(t({ sellerFeeOwedAtomic: '1' }), d)).rejects.toThrow(new FeeOwedRefused('over-rate'));
  });
});
