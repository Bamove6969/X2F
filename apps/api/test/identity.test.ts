import { createHash } from 'node:crypto';
import type { Identity } from '@x2f/protocol';
import {
  attestationBytes,
  channelFor,
  INTERNAL_AT_HEADER,
  INTERNAL_SIG_HEADER,
  internalSignedBytes,
  signLienStatement,
  verifyAttestation,
  type LienStatement,
  type Attestation,
  type AttestedTerms,
  type ConfirmedDeal,
} from '@x2f/trade';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import sodium from 'libsodium-wrappers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Deps } from '../src/app.js';
import { applyLienUncollectible, applyLienVoid, lockLienHoldTrades } from '../src/disputes/lien.js';
import { buildInternalListener } from '../src/internal/routes.js';
import { seedAccount } from './helpers/accounts.js';
import { testApp } from './helpers/app.js';
import { Browser, addTestLogin } from './helpers/totp.js';
import { RATE, fakeAddress, seedTrade, type SeededTrade } from './helpers/trades.js';

const IDENTITY_DOMAIN = 'x2f/trade-identity/v1\0';

let app: FastifyInstance;
let deps: Deps;
let internal: FastifyInstance;
let modSign: { public: string; secret: Uint8Array };
let now = new Date('2026-10-23T12:00:00Z');
let n = 0;
let reqSeq = 0;

const name = (p: string) => `${p}${String(++n).padStart(4, '0')}`;

/** A trader account with a logged-in browser. */
async function trader(): Promise<{ id: string; b: Browser }> {
  const id = await seedAccount(deps, { loginName: name('idn') });
  const b = new Browser(app);
  const res = await b.post('/t/login', { accountId: id });
  expect(res.statusCode).toBe(200);
  return { id, b };
}

/** The terms the trade record says the attestation must sign (lead answer 4), by trade code. */
const termsByCode = new Map<string, AttestedTerms>();

function termsOf(t: SeededTrade): AttestedTerms {
  return {
    deal: {
      poster: t.trade.poster,
      takeAmountAtomic: t.trade.amountAtomic.toString(),
      currency: RATE.currency,
      centsPerXmr: RATE.centsPerXmr.toString(),
      maxFiatCents: t.trade.maxFiatCents.toString(),
      // Task 34 review I1, restored for flex offers: the method chosen at take and the SHA-256 of
      // its instructions for the trade's currency, as locked in trades.method_instructions.
      methodId: t.trade.methodId,
      instructionsSha256: createHash('sha256').update(t.sides.methodInstructions ?? '', 'utf8').digest('hex'),
    },
    payWindowMin: t.trade.payWindowMin,
    buyerPayout: t.sides.buyerPayout!,
    sellerRefund: t.sides.sellerRefund!,
  };
}

/** Closes a trade the way a setupBy cancel does (state and closed_at), straight in the table. */
async function closeTrade(code: string): Promise<void> {
  await deps.db.query(`update trades set state = 'cancelled', closed_at = now() where code = $1`, [code]);
}

/** The same deal as a trader device holds it (bigints). */
function dealOf(t: AttestedTerms): ConfirmedDeal {
  return {
    poster: t.deal.poster,
    takeAmountAtomic: BigInt(t.deal.takeAmountAtomic),
    currency: t.deal.currency,
    centsPerXmr: BigInt(t.deal.centsPerXmr),
    maxFiatCents: BigInt(t.deal.maxFiatCents),
  };
}

/** A fresh trade with a buyer and seller account, each with a browser; returns the stored code. */
async function freshTrade(
  sides: Partial<SeededTrade['sides']> = {},
  { seller: given, ...extra }: { payWindowMin?: number; sellerLienRecoveryAtomic?: bigint; seller?: { id: string; b: Browser } } = {},
): Promise<{ code: string; buyer: { id: string; b: Browser }; seller: { id: string; b: Browser } }> {
  const buyer = await trader();
  const seller = given ?? (await trader());
  const seeded = await seedTrade(deps, { sellerId: seller.id, buyerId: buyer.id, poster: 'seller', ...sides, ...extra });
  if (seeded.sides.buyerPayout !== null && seeded.sides.sellerRefund !== null) termsByCode.set(seeded.code, termsOf(seeded));
  return { code: seeded.code, buyer, seller };
}

/** Build the registration body for a role: a fresh identity and its Ed25519 proof of possession. */
function identityFor(
  code: string,
  role: 'buyer' | 'seller',
  kp: { publicKey: Uint8Array; privateKey: Uint8Array } = sodium.crypto_sign_keypair(),
): { id: Identity; body: { signPublic: string; boxPublic: string; proof: string } } {
  const signPublic = sodium.to_hex(kp.publicKey);
  const boxPublic = sodium.to_hex(sodium.crypto_sign_ed25519_pk_to_curve25519(kp.publicKey));
  const msg = new TextEncoder().encode(`${IDENTITY_DOMAIN}${code}\0${role}\0${signPublic}${boxPublic}`);
  const proof = sodium.to_hex(sodium.crypto_sign_detached(msg, kp.privateKey));
  const id: Identity = {
    signPublic,
    boxPublic,
    signSecret: kp.privateKey,
    boxSecret: sodium.crypto_sign_ed25519_sk_to_curve25519(kp.privateKey),
  };
  return { id, body: { signPublic, boxPublic, proof } };
}

const sha256Hex = (s: string): string => createHash('sha256').update(s).digest('hex');

/** The same string with its last character changed to a different base58 character, never equal to the input. */
const differ = (s: string): string => `${s.slice(0, -1)}${s.endsWith('X') ? 'Y' : 'X'}`;

/** A moderation-signed request to the internal listener. `sign=false` omits the signature. */
async function signedInject(
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
  o: { sign?: boolean; signer?: Uint8Array; at?: number } = {},
): Promise<LightMyRequestResponse> {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  // Each request gets its own `at` (the clock is fixed here), so two identical signed GETs are not replays.
  const at = o.at ?? now.getTime() + ++reqSeq;
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (o.sign !== false) {
    const bytes = internalSignedBytes({ method, path, at, bodyHash: sha256Hex(payload ?? '') });
    const sig = sodium.crypto_sign_detached(bytes, o.signer ?? modSign.secret);
    headers[INTERNAL_AT_HEADER] = String(at);
    headers[INTERNAL_SIG_HEADER] = sodium.to_base64(sig, sodium.base64_variants.ORIGINAL);
  }
  return internal.inject({ method, url: path, headers, ...(payload === undefined ? {} : { payload }) });
}

/**
 * Public keys for a stand-in moderator identity. The separation check forbids apps/api from naming
 * the protocol's identity generator (tests included), so this test makes a key pair with libsodium.
 */
function stubModKeys(): { signPublic: string; boxPublic: string } {
  const kp = sodium.crypto_sign_keypair();
  return { signPublic: sodium.to_hex(kp.publicKey), boxPublic: sodium.to_hex(sodium.crypto_sign_ed25519_pk_to_curve25519(kp.publicKey)) };
}

/** The moderation service's job, done here with the shared trade package only (no moderation code in the API). */
async function attestAndPost(code: string, buyer: Identity, seller: Identity, terms: AttestedTerms = termsByCode.get(code)!): Promise<Attestation> {
  const { attestation, res } = await postAttestation(code, buyer, seller, terms);
  expect(res.statusCode).toBe(201);
  return attestation;
}

/** As `attestAndPost`, but returns the listener's answer whatever it is. */
async function postAttestation(
  code: string,
  buyer: Identity,
  seller: Identity,
  terms: AttestedTerms = termsByCode.get(code)!,
): Promise<{ attestation: Attestation; res: LightMyRequestResponse }> {
  const mod = stubModKeys();
  const attestation: Attestation = {
    v: 1,
    trade: code,
    channels: { escrow: await channelFor(code, 'escrow'), signals: await channelFor(code, 'signals') },
    participants: {
      buyer: { signPublic: buyer.signPublic, boxPublic: buyer.boxPublic },
      seller: { signPublic: seller.signPublic, boxPublic: seller.boxPublic },
      mod: { signPublic: mod.signPublic, boxPublic: mod.boxPublic },
    },
    issuedAt: now.toISOString(),
    terms,
  };
  const sig = sodium.to_hex(sodium.crypto_sign_detached(attestationBytes(attestation), modSign.secret));
  const res = await signedInject('POST', '/internal/v1/reports', { kind: 'attestation', attestation, sig });
  return { attestation, res };
}

beforeAll(async () => {
  await sodium.ready;
  ({ app, deps } = await testApp());
  addTestLogin(app, deps);
  const kp = sodium.crypto_sign_keypair();
  modSign = { public: sodium.to_hex(kp.publicKey), secret: kp.privateKey };
  internal = await buildInternalListener({ db: deps.db, modSigningPublic: modSign.public, now: () => now.getTime() });
});

afterAll(async () => {
  await internal.close();
  await app.close();
});

describe('POST /v1/trades/:code/identity', () => {
  it('rejects a body carrying a secret key (additionalProperties: false)', async () => {
    const { code, buyer } = await freshTrade();
    const { body } = identityFor(code, 'buyer');
    const res = await buyer.b.post(`/v1/trades/${code}/identity`, { ...body, signSecret: 'ff'.repeat(32) });
    expect(res.statusCode).toBe(400);
    const { rows } = await deps.db.query('select 1 from trade_identities where code = $1', [code]);
    expect(rows).toHaveLength(0);
  });

  it('rejects a bad proof with bad-proof', async () => {
    const { code, buyer } = await freshTrade();
    const { body } = identityFor(code, 'buyer');
    const res = await buyer.b.post(`/v1/trades/${code}/identity`, { ...body, proof: sodium.to_hex(sodium.randombytes_buf(64)) });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: 'bad-proof' });
  });

  it('registers the role from the session and refuses a second registration (identity-exists)', async () => {
    const { code, buyer } = await freshTrade();
    const first = await buyer.b.post(`/v1/trades/${code}/identity`, identityFor(code, 'buyer').body);
    expect(first.statusCode).toBe(201);
    expect(first.json()).toMatchObject({ role: 'buyer' });
    const again = await buyer.b.post(`/v1/trades/${code}/identity`, identityFor(code, 'buyer').body);
    expect(again.statusCode).toBe(409);
    expect(again.json()).toMatchObject({ error: 'identity-exists' });
  });

  it('refuses the key the other slot already holds with identity-conflict (no same-key trade becomes work)', async () => {
    const { code, buyer, seller } = await freshTrade();
    // One person holding both accounts signs a valid proof for each role with the same key.
    const kp = sodium.crypto_sign_keypair();
    const first = await buyer.b.post(`/v1/trades/${code}/identity`, identityFor(code, 'buyer', kp).body);
    expect(first.statusCode).toBe(201);
    const same = await seller.b.post(`/v1/trades/${code}/identity`, identityFor(code, 'seller', kp).body);
    expect(same.statusCode).toBe(409);
    expect(same.json()).toMatchObject({ error: 'identity-conflict' });
    const { rows } = await deps.db.query<{ role: string }>('select role from trade_identities where code = $1', [code]);
    expect(rows.map((r) => r.role)).toEqual(['buyer']);
    // A different key still registers the seller.
    expect((await seller.b.post(`/v1/trades/${code}/identity`, identityFor(code, 'seller').body)).statusCode).toBe(201);
  });

  it('a buyer cannot register the seller slot: its session is always the buyer', async () => {
    const { code, buyer } = await freshTrade();
    // Even a proof built for role 'seller' registers nothing in the seller slot: the role is the
    // session's, and the seller proof fails the buyer-role proof check.
    const sellerShaped = identityFor(code, 'seller');
    const res = await buyer.b.post(`/v1/trades/${code}/identity`, sellerShaped.body);
    expect(res.statusCode).toBe(400); // proof is over role 'seller', so it is bad for this buyer
    const { rows } = await deps.db.query<{ role: string }>('select role from trade_identities where code = $1', [code]);
    expect(rows).toHaveLength(0);
  });

  it('refuses a non-participant and a non-existent trade with 404', async () => {
    const { code } = await freshTrade();
    const stranger = await trader();
    const res = await stranger.b.post(`/v1/trades/${code}/identity`, identityFor(code, 'buyer').body);
    expect(res.statusCode).toBe(404);
    const missing = await stranger.b.get('/v1/trades/ZZZZ-ZZZZ-ZZZZ-ZZZZ/attestation');
    expect(missing.statusCode).toBe(404);
  });
});

describe('GET /v1/trades/:code/attestation and the internal listener', () => {
  it('is 202 until both traders register and the moderation service posts it', async () => {
    const { code, buyer, seller } = await freshTrade();
    const buyerId = identityFor(code, 'buyer');
    const sellerId = identityFor(code, 'seller');

    // Nothing registered: no work, attestation pending.
    expect((await buyer.b.get(`/v1/trades/${code}/attestation`)).statusCode).toBe(202);

    await buyer.b.post(`/v1/trades/${code}/identity`, buyerId.body);
    // Only the buyer registered: the trade is not ready, so work does not list it.
    const workBuyerOnly = (await signedInject('GET', '/internal/v1/work')).json() as { work: Array<{ trade: string }> };
    expect(workBuyerOnly.work.some((w) => w.trade === code)).toBe(false);
    expect((await buyer.b.get(`/v1/trades/${code}/attestation`)).statusCode).toBe(202);

    await seller.b.post(`/v1/trades/${code}/identity`, sellerId.body);
    const work = (await signedInject('GET', '/internal/v1/work')).json() as {
      work: Array<{ trade: string; participants: { buyer: { signPublic: string }; seller: { signPublic: string } } }>;
    };
    const item = work.work.find((w) => w.trade === code);
    expect(item).toBeDefined();
    expect(item!.participants.buyer.signPublic).toBe(buyerId.id.signPublic);
    // The work item hands moderation the trade record's terms to sign (lead answer 4).
    expect((item as unknown as { terms: AttestedTerms }).terms).toEqual(termsByCode.get(code));

    const attestation = await attestAndPost(code, buyerId.id, sellerId.id);

    const got = await buyer.b.get(`/v1/trades/${code}/attestation`);
    expect(got.statusCode).toBe(200);
    const payload = got.json() as { attestation: Attestation; sig: string };
    expect(payload.attestation).toEqual(attestation);
    // The real buyer's verification passes against the pinned moderation signing key.
    await expect(
      verifyAttestation(payload.attestation, payload.sig, modSign.public, {
        trade: code, role: 'buyer', signPublic: buyerId.id.signPublic, boxPublic: buyerId.id.boxPublic,
        deal: dealOf(termsByCode.get(code)!), ownAddress: termsByCode.get(code)!.buyerPayout, identityCreatedAt: now.getTime(),
      }),
    ).resolves.toBeUndefined();
  });

  it('review B1: a trade with a lien recovery hands moderation its source (the disputed trade and the creditor\'s side), the lien, its parties, this trade\'s buyer, the rate and the creditor\'s signed address', async () => {
    const { code, buyer, seller } = await freshTrade();
    const src = await freshTrade();
    const srcRow = (await deps.db.query<{ buyer_account_id: string }>('select buyer_account_id::text from trades where code = $1', [src.code])).rows[0]!;
    const address = '4'.padEnd(95, 'R');
    const statement = { v: 1, fromCode: src.code, creditorSide: 'buyer', address, issuedAt: now.toISOString() };
    const lien = (await deps.db.query<{ id: string }>(
      `insert into liens (debtor_account_id, creditor_account_id, amount_atomic, fee_atomic, from_code, dispute_seq, round, cause, created_at, changed_at,
         recovery_rate_bps, creditor_address, creditor_address_statement, creditor_address_sig)
       values ($1, $2, 1000000, 0, $3, 1, 1, 'restitution', now(), now(), 7000, $4, $5, $6) returning id::text`,
      [buyer.id, srcRow.buyer_account_id, src.code, address, statement, 'ab'.repeat(64)],
    )).rows[0]!.id;
    // The hold keeps the rate and the creditor's statement as they were at take (the buyer accepted them).
    await deps.db.query(
      `insert into lien_recovery_holds (lien_id, trade_code, amount_atomic, rate_bps, address, address_statement, address_sig, created_at) values ($1, $2, 1000, 7000, $3, $4, $5, now())`,
      [lien, code, address, statement, 'ab'.repeat(64)],
    );
    // A rate approved and a statement signed after the take change nothing this trade carries.
    const later = { ...statement, address: '4'.padEnd(95, 'S'), issuedAt: new Date(now.getTime() + 1000).toISOString() };
    await deps.db.query(`update liens set recovery_rate_bps = 9000, creditor_address = $2, creditor_address_statement = $3, creditor_address_sig = $4 where id = $1`, [
      lien, later.address, later, 'cd'.repeat(64),
    ]);
    await buyer.b.post(`/v1/trades/${code}/identity`, identityFor(code, 'buyer').body);
    await seller.b.post(`/v1/trades/${code}/identity`, identityFor(code, 'seller').body);
    const work = (await signedInject('GET', '/internal/v1/work')).json() as { work: Array<{ trade: string; terms: AttestedTerms; lienSource?: unknown }> };
    const item = work.work.find((w) => w.trade === code)!;
    expect(item.terms.lienRecovery).toEqual({ address, amountAtomic: '1000' });
    expect(item.lienSource).toEqual({
      fromCode: src.code, creditor: 'buyer', lienId: lien, debtorAccount: buyer.id, creditorAccount: srcRow.buyer_account_id,
      buyerAccount: buyer.id, rateBps: 7000, address: { statement, sig: 'ab'.repeat(64) },
    });
    // A trade without one carries no source.
    const plain = await freshTrade();
    await plain.buyer.b.post(`/v1/trades/${plain.code}/identity`, identityFor(plain.code, 'buyer').body);
    await plain.seller.b.post(`/v1/trades/${plain.code}/identity`, identityFor(plain.code, 'seller').body);
    const again = (await signedInject('GET', '/internal/v1/work')).json() as { work: Array<{ trade: string; lienSource?: unknown }> };
    expect(again.work.find((w) => w.trade === plain.code)).not.toHaveProperty('lienSource');
  });

  it('owner 27 Nov 2026: a seller recovery is signed as its own `sellerLienRecovery` with its own source naming this trade\'s seller; a buyer recovery beside it is unchanged', async () => {
    const { code, buyer, seller } = await freshTrade();
    const src = await freshTrade();
    const srcRow = (await deps.db.query<{ buyer_account_id: string; seller_account_id: string }>('select buyer_account_id::text, seller_account_id::text from trades where code = $1', [src.code])).rows[0]!;
    const mk = async (debtor: string, creditor: string, side: 'buyer' | 'seller', address: string, creditorSide: 'buyer' | 'seller') => {
      const statement = { v: 1, fromCode: src.code, creditorSide, address, issuedAt: now.toISOString() };
      const lien = (await deps.db.query<{ id: string }>(
        `insert into liens (debtor_account_id, creditor_account_id, amount_atomic, fee_atomic, from_code, dispute_seq, round, cause, created_at, changed_at,
           recovery_rate_bps, creditor_address, creditor_address_statement, creditor_address_sig)
         values ($1, $2, 100000000000, 0, $3, 1, 1, 'restitution', now(), now(), 10000, $4, $5, $6) returning id::text`,
        [debtor, creditor, src.code, address, statement, 'ab'.repeat(64)],
      )).rows[0]!.id;
      await deps.db.query(
        `insert into lien_recovery_holds (lien_id, trade_code, debtor_side, amount_atomic, rate_bps, address, address_statement, address_sig, created_at) values ($1, $2, $3, 20000000000, 10000, $4, $5, $6, now())`,
        [lien, code, side, address, statement, 'ab'.repeat(64)],
      );
      return { lien, statement };
    };
    const sAddr = '4'.padEnd(95, 'T');
    const bAddr = '4'.padEnd(95, 'U');
    const s = await mk(seller.id, srcRow.buyer_account_id, 'seller', sAddr, 'buyer');
    const b = await mk(buyer.id, srcRow.seller_account_id, 'buyer', bAddr, 'seller');
    await buyer.b.post(`/v1/trades/${code}/identity`, identityFor(code, 'buyer').body);
    await seller.b.post(`/v1/trades/${code}/identity`, identityFor(code, 'seller').body);
    const work = (await signedInject('GET', '/internal/v1/work')).json() as { work: Array<{ trade: string; terms: AttestedTerms; lienSource?: unknown; sellerLienSource?: unknown }> };
    const item = work.work.find((w) => w.trade === code)!;
    expect(item.terms.sellerLienRecovery).toEqual({ address: sAddr, amountAtomic: '20000000000' });
    expect(item.terms.lienRecovery).toEqual({ address: bAddr, amountAtomic: '20000000000' });
    expect(item.sellerLienSource).toEqual({
      fromCode: src.code, creditor: 'buyer', lienId: s.lien, debtorAccount: seller.id, creditorAccount: srcRow.buyer_account_id,
      sellerAccount: seller.id, rateBps: 10000, address: { statement: s.statement, sig: 'ab'.repeat(64) },
    });
    expect(item.lienSource).toMatchObject({ lienId: b.lien, buyerAccount: buyer.id, creditor: 'seller' });
  });

  it('owed fees: the terms carry each side\'s figure (the buyer\'s open holds, the seller\'s fixed one) and the work item names each debt; a seller figure its holds no longer back is not served', async () => {
    const { code, buyer, seller } = await freshTrade();
    // The disputed source trade: this trade's buyer was its buyer (the debtor).
    const src = await seedTrade(deps, { sellerId: (await trader()).id, buyerId: buyer.id, poster: 'seller' });
    const debt = async (account: string, amount: string) =>
      (await deps.db.query<{ id: string }>(
        `insert into fees_owed (account_id, amount_atomic, from_code, dispute_seq, created_at) values ($1, $2, $3, (select coalesce(max(dispute_seq), 0) + 1 from fees_owed where from_code = $3), now()) returning id::text`,
        [account, amount, src.code],
      )).rows[0]!.id;
    const d1 = await debt(buyer.id, '3000000000');
    const d2 = await debt(buyer.id, '5000000000');
    for (const [d, amt] of [[d1, '3000000000'], [d2, '1000000000']] as const) {
      await deps.db.query(`insert into fee_owed_holds (fee_owed_id, trade_code, debtor_side, amount_atomic, rate_bps, created_at) values ($1, $2, 'buyer', $3, 5000, now())`, [d, code, amt]);
    }
    await buyer.b.post(`/v1/trades/${code}/identity`, identityFor(code, 'buyer').body);
    await seller.b.post(`/v1/trades/${code}/identity`, identityFor(code, 'seller').body);
    await deps.db.query(`update owner_settings set value = 9000 where key = 'fee_owed_first_rate_bps'`);
    const work = (await signedInject('GET', '/internal/v1/work')).json() as { work: Array<{ trade: string; terms: AttestedTerms; feeOwedSource?: unknown; sellerFeeOwedSource?: unknown }> };
    await deps.db.query(`update owner_settings set value = 5000 where key = 'fee_owed_first_rate_bps'`);
    const item = work.work.find((w) => w.trade === code)!;
    expect(item.terms.buyerFeeOwedAtomic).toBe('4000000000');
    // Owner 2 Dec 2026: the rate the holds were pinned at take, whatever the owner's rates are now.
    expect(item.terms.buyerFeeOwedRateBps).toBe(5000);
    expect(item.terms).not.toHaveProperty('sellerFeeOwedAtomic');
    expect(item.terms).not.toHaveProperty('sellerFeeOwedRateBps');
    expect(item).not.toHaveProperty('sellerFeeOwedSource');
    expect(item.feeOwedSource).toEqual({
      buyerAccount: buyer.id,
      parts: [
        { feeOwedId: d1, fromCode: src.code, disputeSeq: 1, debtorAccount: buyer.id, debtorSide: 'buyer', owedAtomic: '3000000000', amountAtomic: '3000000000' },
        { feeOwedId: d2, fromCode: src.code, disputeSeq: 2, debtorAccount: buyer.id, debtorSide: 'buyer', owedAtomic: '5000000000', amountAtomic: '1000000000' },
      ],
    });
    // A trade whose seller figure is no longer backed by its open holds is not served.
    const other = await freshTrade();
    const d3 = await debt(other.seller.id, '2000000000');
    await deps.db.query(`insert into fee_owed_holds (fee_owed_id, trade_code, debtor_side, amount_atomic, rate_bps, created_at) values ($1, $2, 'seller', 1000000000, 5000, now())`, [d3, other.code]);
    await deps.db.query(`alter table trades disable trigger trades_seller_fee_owed_fixed`);
    try {
      await deps.db.query(`update trades set seller_fee_owed_atomic = 2000000000 where code = $1`, [other.code]);
    } finally {
      await deps.db.query(`alter table trades enable trigger trades_seller_fee_owed_fixed`);
    }
    await other.buyer.b.post(`/v1/trades/${other.code}/identity`, identityFor(other.code, 'buyer').body);
    await other.seller.b.post(`/v1/trades/${other.code}/identity`, identityFor(other.code, 'seller').body);
    const w2 = (await signedInject('GET', '/internal/v1/work')).json() as { work: Array<{ trade: string }> };
    expect(w2.work.find((w) => w.trade === other.code)).toBeUndefined();
  });

  it('review B2: a trade whose recovery address is one of its own is not served as work (checked again before any signature)', async () => {
    const { code, buyer, seller } = await freshTrade();
    const src = await freshTrade();
    const payout = (await deps.db.query<{ a: string }>('select buyer_payout as a from trades where code = $1', [code])).rows[0]!.a;
    const lien = (await deps.db.query<{ id: string }>(
      `insert into liens (debtor_account_id, creditor_account_id, amount_atomic, fee_atomic, from_code, dispute_seq, round, cause, created_at, changed_at,
         creditor_address, creditor_address_statement, creditor_address_sig)
       values ($1, $2, 1000000, 0, $3, 1, 1, 'restitution', now(), now(), $4, '{}'::jsonb, repeat('0', 128)) returning id::text`,
      [buyer.id, seller.id, src.code, payout],
    )).rows[0]!.id;
    await deps.db.query(`insert into lien_recovery_holds (lien_id, trade_code, amount_atomic, rate_bps, address, created_at) values ($1, $2, 1000, 5000, $3, now())`, [lien, code, payout]);
    await buyer.b.post(`/v1/trades/${code}/identity`, identityFor(code, 'buyer').body);
    await seller.b.post(`/v1/trades/${code}/identity`, identityFor(code, 'seller').body);
    const work = (await signedInject('GET', '/internal/v1/work')).json() as { work: Array<{ trade: string }> };
    expect(work.work.find((w) => w.trade === code)).toBeUndefined();
  });

  it('review B1: the moderation service\'s signed lien statement is kept only when signed by it and naming the lien\'s own source, parties and amount; the latest replaces it', async () => {
    const { buyer, seller } = await freshTrade();
    const src = await freshTrade();
    const lien = (await deps.db.query<{ id: string }>(
      `insert into liens (debtor_account_id, creditor_account_id, amount_atomic, fee_atomic, from_code, dispute_seq, round, cause, created_at, changed_at)
       values ($1, $2, 1000000, 0, $3, 1, 1, 'restitution', now(), now()) returning id::text`,
      [buyer.id, seller.id, src.code],
    )).rows[0]!.id;
    const statement: LienStatement = {
      v: 1, lienId: lien, fromCode: src.code, creditorSide: 'seller', debtor: buyer.id, creditor: seller.id, amountAtomic: '1000000', rateBps: 5000, issuedAt: now.toISOString(),
    };
    const post = async (s: LienStatement, secret = modSign.secret) => signedInject('POST', '/internal/v1/reports', { kind: 'lien-statement', statement: s, sig: await signLienStatement(s, secret) });
    expect((await post(statement)).statusCode).toBe(201);
    expect((await post({ ...statement, rateBps: 6000 })).statusCode).toBe(201);
    expect((await deps.db.query<{ r: number }>(`select (statement->>'rateBps')::int as r from lien_statements where lien_id = $1`, [lien])).rows).toEqual([{ r: 6000 }]);
    // Not the moderation key, another debtor, another amount: refused, nothing changed.
    expect((await post(statement, sodium.crypto_sign_keypair().privateKey)).statusCode).toBe(400);
    expect((await post({ ...statement, debtor: seller.id, creditor: buyer.id })).statusCode).toBe(409);
    expect((await post({ ...statement, amountAtomic: '2000000' })).statusCode).toBe(409);
    expect((await deps.db.query<{ r: number }>(`select (statement->>'rateBps')::int as r from lien_statements where lien_id = $1`, [lien])).rows).toEqual([{ r: 6000 }]);
  });

  it('refuses an unsigned or wrongly signed report to /internal/v1/reports with 401', async () => {
    const { code, buyer, seller } = await freshTrade();
    const buyerId = identityFor(code, 'buyer');
    const sellerId = identityFor(code, 'seller');
    await buyer.b.post(`/v1/trades/${code}/identity`, buyerId.body);
    await seller.b.post(`/v1/trades/${code}/identity`, sellerId.body);

    const mod = stubModKeys();
    const attestation: Attestation = {
      v: 1,
      trade: code,
      channels: { escrow: await channelFor(code, 'escrow'), signals: await channelFor(code, 'signals') },
      participants: {
        buyer: { signPublic: buyerId.id.signPublic, boxPublic: buyerId.id.boxPublic },
        seller: { signPublic: sellerId.id.signPublic, boxPublic: sellerId.id.boxPublic },
        mod: { signPublic: mod.signPublic, boxPublic: mod.boxPublic },
      },
      issuedAt: now.toISOString(),
      terms: termsByCode.get(code)!,
    };
    const sig = sodium.to_hex(sodium.crypto_sign_detached(attestationBytes(attestation), modSign.secret));
    const report = { kind: 'attestation', attestation, sig };

    const unsigned = await signedInject('POST', '/internal/v1/reports', report, { sign: false });
    expect(unsigned.statusCode).toBe(401);

    const other = sodium.crypto_sign_keypair();
    const wrong = await signedInject('POST', '/internal/v1/reports', report, { signer: other.privateKey });
    expect(wrong.statusCode).toBe(401);

    // Still nothing stored.
    expect((await buyer.b.get(`/v1/trades/${code}/attestation`)).statusCode).toBe(202);
  });

  it('a refused report is terminal: the trade leaves work for good and its traders stop waiting', async () => {
    const { code, buyer, seller } = await freshTrade();
    const buyerId = identityFor(code, 'buyer');
    const sellerId = identityFor(code, 'seller');

    // Not work yet (only one identity): nothing to refuse.
    await buyer.b.post(`/v1/trades/${code}/identity`, buyerId.body);
    const early = await signedInject('POST', '/internal/v1/reports', { kind: 'refused', trade: code, reason: 'bad-proof' });
    expect(early.statusCode).toBe(409);
    expect(early.json()).toMatchObject({ error: 'not-refusable' });
    await seller.b.post(`/v1/trades/${code}/identity`, sellerId.body);

    // Exact body only, and a fixed reason set.
    for (const bad of [
      { kind: 'refused', trade: code, reason: 'because' },
      { kind: 'refused', trade: code, reason: 'bad-proof', extra: 1 },
      { kind: 'refused', trade: 'not a code', reason: 'bad-proof' },
    ]) {
      expect((await signedInject('POST', '/internal/v1/reports', bad)).statusCode).toBe(400);
    }
    // Unsigned refusals are refused like any internal request.
    const unsigned = await signedInject('POST', '/internal/v1/reports', { kind: 'refused', trade: code, reason: 'bad-proof' }, { sign: false });
    expect(unsigned.statusCode).toBe(401);
    const listed = (await signedInject('GET', '/internal/v1/work')).json() as { work: Array<{ trade: string }> };
    expect(listed.work.some((w) => w.trade === code)).toBe(true);

    const res = await signedInject('POST', '/internal/v1/reports', { kind: 'refused', trade: code, reason: 'bad-proof' });
    expect(res.statusCode).toBe(201);
    // A repeat is idempotent.
    expect((await signedInject('POST', '/internal/v1/reports', { kind: 'refused', trade: code, reason: 'bad-proof' })).statusCode).toBe(201);

    const after = (await signedInject('GET', '/internal/v1/work')).json() as { work: Array<{ trade: string }> };
    expect(after.work.some((w) => w.trade === code)).toBe(false);
    for (const t of [buyer, seller]) {
      const got = await t.b.get(`/v1/trades/${code}/attestation`);
      expect(got.statusCode).toBe(409);
      expect(got.json()).toMatchObject({ error: 'attestation-refused' });
    }

    // A refused trade is never attested afterwards.
    const mod = stubModKeys();
    const attestation: Attestation = {
      v: 1,
      trade: code,
      channels: { escrow: await channelFor(code, 'escrow'), signals: await channelFor(code, 'signals') },
      participants: {
        buyer: { signPublic: buyerId.id.signPublic, boxPublic: buyerId.id.boxPublic },
        seller: { signPublic: sellerId.id.signPublic, boxPublic: sellerId.id.boxPublic },
        mod,
      },
      issuedAt: now.toISOString(),
      terms: termsByCode.get(code)!,
    };
    const sig = sodium.to_hex(sodium.crypto_sign_detached(attestationBytes(attestation), modSign.secret));
    const late = await signedInject('POST', '/internal/v1/reports', { kind: 'attestation', attestation, sig });
    expect(late.statusCode).toBe(409);
    expect(late.json()).toMatchObject({ error: 'refused' });
  });

  it('work rotates: a trade that keeps failing cannot hold the window shut for newer trades', async () => {
    // A listener serving 2 per pull. Older open trades (from other tests too) keep "failing": nothing
    // ever attests or refuses them. Each new trade must still be served within a bounded number of pulls.
    let clock = now.getTime();
    const small = await buildInternalListener({ db: deps.db, modSigningPublic: modSign.public, now: () => clock, workLimit: 2 });
    try {
      const fresh: string[] = [];
      for (let i = 0; i < 3; i++) {
        const { code, buyer, seller } = await freshTrade();
        await buyer.b.post(`/v1/trades/${code}/identity`, identityFor(code, 'buyer').body);
        await seller.b.post(`/v1/trades/${code}/identity`, identityFor(code, 'seller').body);
        fresh.push(code);
      }
      const { rows } = await deps.db.query<{ n: string }>(
        `select count(*) as n from trades t
           join trade_identities bi on bi.code = t.code and bi.role = 'buyer'
           join trade_identities si on si.code = t.code and si.role = 'seller'
          where not exists (select 1 from trade_attestations a where a.code = t.code)
            and not exists (select 1 from trade_refusals r where r.code = t.code)
            and t.state = 'setup' and t.closed_at is null
            and t.buyer_payout is not null and t.seller_refund is not null`,
      );
      const open = Number(rows[0]!.n);
      const seen = new Set<string>();
      for (let pull = 0; pull < Math.ceil(open / 2) + 1; pull++) {
        clock += 1_000;
        const at = clock;
        const bytes = internalSignedBytes({ method: 'GET', path: '/internal/v1/work', at, bodyHash: sha256Hex('') });
        const sig = sodium.to_base64(sodium.crypto_sign_detached(bytes, modSign.secret), sodium.base64_variants.ORIGINAL);
        const res = await small.inject({ method: 'GET', url: '/internal/v1/work', headers: { [INTERNAL_AT_HEADER]: String(at), [INTERNAL_SIG_HEADER]: sig } });
        expect(res.statusCode).toBe(200);
        const { work } = res.json() as { work: Array<{ trade: string }> };
        expect(work.length).toBeLessThanOrEqual(2);
        for (const w of work) seen.add(w.trade);
      }
      for (const code of fresh) expect(seen.has(code)).toBe(true);
    } finally {
      await small.close();
    }
  });

  it('stores no attestation whose terms differ from the trade record (409 terms-mismatch) or that has no terms (400)', async () => {
    // Both addresses end in 'X' on purpose: the old mutation (last character replaced by 'X') left such
    // an address unchanged, so the "mismatched" terms equalled the real ones about 1 run in 32 and the
    // server rightly stored them (201). `differ` always changes the last character.
    const endsInX = () => `${fakeAddress().slice(0, -1)}X`;
    const { code, buyer, seller } = await freshTrade({ buyerPayout: endsInX(), sellerRefund: endsInX() });
    const buyerId = identityFor(code, 'buyer');
    const sellerId = identityFor(code, 'seller');
    await buyer.b.post(`/v1/trades/${code}/identity`, buyerId.body);
    await seller.b.post(`/v1/trades/${code}/identity`, sellerId.body);
    const real = termsByCode.get(code)!;
    const post = async (terms: unknown) => {
      const mod = stubModKeys();
      const attestation = {
        v: 1,
        trade: code,
        channels: { escrow: await channelFor(code, 'escrow'), signals: await channelFor(code, 'signals') },
        participants: {
          buyer: { signPublic: buyerId.id.signPublic, boxPublic: buyerId.id.boxPublic },
          seller: { signPublic: sellerId.id.signPublic, boxPublic: sellerId.id.boxPublic },
          mod,
        },
        issuedAt: now.toISOString(),
        ...(terms === undefined ? {} : { terms }),
      } as Attestation;
      const sig = sodium.to_hex(sodium.crypto_sign_detached(attestationBytes(attestation), modSign.secret));
      return signedInject('POST', '/internal/v1/reports', { kind: 'attestation', attestation, sig });
    };
    for (const terms of [
      { ...real, buyerPayout: differ(real.buyerPayout) },
      { ...real, sellerRefund: differ(real.sellerRefund) },
      { ...real, deal: { ...real.deal, poster: 'buyer' } },
      { ...real, deal: { ...real.deal, takeAmountAtomic: '1' } },
      { ...real, deal: { ...real.deal, currency: 'EUR' } },
      { ...real, deal: { ...real.deal, centsPerXmr: '1' } },
      { ...real, deal: { ...real.deal, maxFiatCents: '1' } },
      { ...real, payWindowMin: real.payWindowMin === 90 ? 1440 : 90 },
      { ...real, deal: { ...real.deal, methodId: 'PAYPAL' } },
      { ...real, deal: { ...real.deal, instructionsSha256: sha256Hex('Zelle to thief@example.test') } },
    ]) {
      // Each case must really differ from the record, or a 201 here would be the test's fault, not the server's.
      expect(terms).not.toEqual(real);
      const res = await post(terms);
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ error: 'terms-mismatch' });
    }
    const { payWindowMin: _p, ...noPayWindow } = real;
    const { instructionsSha256: _h, ...noHash } = real.deal;
    for (const terms of [
      undefined, { ...real, extra: 1 }, { ...real, deal: { ...real.deal, centsPerXmr: '01' } }, noPayWindow, { ...real, payWindowMin: 0 },
      { ...real, deal: noHash }, { ...real, deal: { ...real.deal, instructionsSha256: real.deal.instructionsSha256.toUpperCase() } },
    ]) {
      const res = await post(terms);
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: 'bad-attestation' });
    }
    expect((await buyer.b.get(`/v1/trades/${code}/attestation`)).statusCode).toBe(202);
    expect((await post(real)).statusCode).toBe(201);
    expect((await buyer.b.get(`/v1/trades/${code}/attestation`)).statusCode).toBe(200);
  });

  it("serves the trade's own time to pay in the work item's terms and stores only an attestation that signs it (owner p9-6)", async () => {
    const { code, buyer, seller } = await freshTrade({}, { payWindowMin: 1440 }); // a 24-hour method (cash by mail)
    const buyerId = identityFor(code, 'buyer');
    const sellerId = identityFor(code, 'seller');
    await buyer.b.post(`/v1/trades/${code}/identity`, buyerId.body);
    await seller.b.post(`/v1/trades/${code}/identity`, sellerId.body);
    const work = (await signedInject('GET', '/internal/v1/work')).json() as { work: Array<{ trade: string; terms: AttestedTerms }> };
    const item = work.work.find((w) => w.trade === code)!;
    expect(item.terms.payWindowMin).toBe(1440);
    expect(item.terms).toEqual(termsByCode.get(code));
    // Signed with the machine default instead: refused, nothing stored.
    const mod = stubModKeys();
    const attestation: Attestation = {
      v: 1,
      trade: code,
      channels: { escrow: await channelFor(code, 'escrow'), signals: await channelFor(code, 'signals') },
      participants: {
        buyer: { signPublic: buyerId.id.signPublic, boxPublic: buyerId.id.boxPublic },
        seller: { signPublic: sellerId.id.signPublic, boxPublic: sellerId.id.boxPublic },
        mod: { signPublic: mod.signPublic, boxPublic: mod.boxPublic },
      },
      issuedAt: now.toISOString(),
      terms: { ...item.terms, payWindowMin: 90 },
    };
    const sig = sodium.to_hex(sodium.crypto_sign_detached(attestationBytes(attestation), modSign.secret));
    const res = await signedInject('POST', '/internal/v1/reports', { kind: 'attestation', attestation, sig });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: 'terms-mismatch' });
    expect((await buyer.b.get(`/v1/trades/${code}/attestation`)).statusCode).toBe(202);
    await attestAndPost(code, buyerId.id, sellerId.id, item.terms);
    expect((await buyer.b.get(`/v1/trades/${code}/attestation`)).statusCode).toBe(200);
  });

  it("serves the SHA-256 of the trade's locked payment instructions and its method in the work item's terms, and stores only an attestation that signs them", async () => {
    const instructions = 'Zelle to seller@example.test\nMemo: the trade code only.';
    const { code, buyer, seller } = await freshTrade({ methodInstructions: instructions });
    const buyerId = identityFor(code, 'buyer');
    const sellerId = identityFor(code, 'seller');
    await buyer.b.post(`/v1/trades/${code}/identity`, buyerId.body);
    await seller.b.post(`/v1/trades/${code}/identity`, sellerId.body);
    const work = (await signedInject('GET', '/internal/v1/work')).json() as { work: Array<{ trade: string; terms: AttestedTerms }> };
    const item = work.work.find((w) => w.trade === code)!;
    expect(item.terms.deal.instructionsSha256).toBe(sha256Hex(instructions));
    expect(item.terms.deal.methodId).toBe('zelle');
    expect(item.terms).toEqual(termsByCode.get(code));
    // The instructions are never in the work item itself, only their hash.
    expect(JSON.stringify(item)).not.toContain('seller@example.test');
    // An attestation of the hash of other instructions (a swapped payee) is refused.
    const swapped = { ...item.terms, deal: { ...item.terms.deal, instructionsSha256: sha256Hex('Zelle to thief@example.test\nMemo: the trade code only.') } };
    const mod = stubModKeys();
    const attestation: Attestation = {
      v: 1,
      trade: code,
      channels: { escrow: await channelFor(code, 'escrow'), signals: await channelFor(code, 'signals') },
      participants: {
        buyer: { signPublic: buyerId.id.signPublic, boxPublic: buyerId.id.boxPublic },
        seller: { signPublic: sellerId.id.signPublic, boxPublic: sellerId.id.boxPublic },
        mod: { signPublic: mod.signPublic, boxPublic: mod.boxPublic },
      },
      issuedAt: now.toISOString(),
      terms: swapped,
    };
    const sig = sodium.to_hex(sodium.crypto_sign_detached(attestationBytes(attestation), modSign.secret));
    const res = await signedInject('POST', '/internal/v1/reports', { kind: 'attestation', attestation, sig });
    expect([res.statusCode, (res.json() as { error: string }).error]).toEqual([409, 'terms-mismatch']);
    expect((await buyer.b.get(`/v1/trades/${code}/attestation`)).statusCode).toBe(202);
    await attestAndPost(code, buyerId.id, sellerId.id, item.terms);
    expect((await buyer.b.get(`/v1/trades/${code}/attestation`)).statusCode).toBe(200);
  });

  it('does not serve as work a trade whose payout or refund address is missing', async () => {
    for (const sides of [{ buyerPayout: null }, { sellerRefund: null }]) {
      const { code, buyer, seller } = await freshTrade(sides);
      await buyer.b.post(`/v1/trades/${code}/identity`, identityFor(code, 'buyer').body);
      await seller.b.post(`/v1/trades/${code}/identity`, identityFor(code, 'seller').body);
      const listed = (await signedInject('GET', '/internal/v1/work')).json() as { work: Array<{ trade: string }> };
      expect(listed.work.some((w) => w.trade === code)).toBe(false);
    }
  });

  it('a closed trade is neither work nor refusable, and its never-attested attestation is a final 409 trade-closed (review M1, M2)', async () => {
    const { code, buyer, seller } = await freshTrade();
    await buyer.b.post(`/v1/trades/${code}/identity`, identityFor(code, 'buyer').body);
    await seller.b.post(`/v1/trades/${code}/identity`, identityFor(code, 'seller').body);
    const listed = (await signedInject('GET', '/internal/v1/work')).json() as { work: Array<{ trade: string }> };
    expect(listed.work.some((w) => w.trade === code)).toBe(true);

    await closeTrade(code);
    const after = (await signedInject('GET', '/internal/v1/work')).json() as { work: Array<{ trade: string }> };
    expect(after.work.some((w) => w.trade === code)).toBe(false);
    const refuse = await signedInject('POST', '/internal/v1/reports', { kind: 'refused', trade: code, reason: 'bad-proof' });
    expect(refuse.statusCode).toBe(409);
    expect(refuse.json()).toMatchObject({ error: 'not-refusable' });
    for (const t of [buyer, seller]) {
      const got = await t.b.get(`/v1/trades/${code}/attestation`);
      expect(got.statusCode).toBe(409);
      expect(got.json()).toMatchObject({ error: 'trade-closed' });
    }
  });

  it('a trade past setup (still open) is not served as work (review M1)', async () => {
    const { code, buyer, seller } = await freshTrade();
    await buyer.b.post(`/v1/trades/${code}/identity`, identityFor(code, 'buyer').body);
    await seller.b.post(`/v1/trades/${code}/identity`, identityFor(code, 'seller').body);
    await deps.db.query(`update trades set state = 'funding' where code = $1`, [code]);
    const listed = (await signedInject('GET', '/internal/v1/work')).json() as { work: Array<{ trade: string }> };
    expect(listed.work.some((w) => w.trade === code)).toBe(false);
  });

  it('an attested or refused trade keeps its answer after it closes (200, attestation-refused)', async () => {
    const a = await freshTrade();
    const aBuyer = identityFor(a.code, 'buyer');
    const aSeller = identityFor(a.code, 'seller');
    await a.buyer.b.post(`/v1/trades/${a.code}/identity`, aBuyer.body);
    await a.seller.b.post(`/v1/trades/${a.code}/identity`, aSeller.body);
    await attestAndPost(a.code, aBuyer.id, aSeller.id);
    await closeTrade(a.code);
    expect((await a.buyer.b.get(`/v1/trades/${a.code}/attestation`)).statusCode).toBe(200);

    const r = await freshTrade();
    await r.buyer.b.post(`/v1/trades/${r.code}/identity`, identityFor(r.code, 'buyer').body);
    await r.seller.b.post(`/v1/trades/${r.code}/identity`, identityFor(r.code, 'seller').body);
    expect((await signedInject('POST', '/internal/v1/reports', { kind: 'refused', trade: r.code, reason: 'bad-proof' })).statusCode).toBe(201);
    await closeTrade(r.code);
    const got = await r.buyer.b.get(`/v1/trades/${r.code}/attestation`);
    expect(got.statusCode).toBe(409);
    expect(got.json()).toMatchObject({ error: 'attestation-refused' });
  });

  it('the work-served stamp goes once the attestation or the refusal is recorded (review M7)', async () => {
    const served = async (code: string) => (await deps.db.query('select 1 from trade_work_served where code = $1', [code])).rows.length;
    const a = await freshTrade();
    const aBuyer = identityFor(a.code, 'buyer');
    const aSeller = identityFor(a.code, 'seller');
    await a.buyer.b.post(`/v1/trades/${a.code}/identity`, aBuyer.body);
    await a.seller.b.post(`/v1/trades/${a.code}/identity`, aSeller.body);
    const r = await freshTrade();
    await r.buyer.b.post(`/v1/trades/${r.code}/identity`, identityFor(r.code, 'buyer').body);
    await r.seller.b.post(`/v1/trades/${r.code}/identity`, identityFor(r.code, 'seller').body);
    // Pull until both have been served (older open trades from other tests share the window).
    for (let i = 0; i < 50 && ((await served(a.code)) === 0 || (await served(r.code)) === 0); i++) await signedInject('GET', '/internal/v1/work');
    expect(await served(a.code)).toBe(1);
    expect(await served(r.code)).toBe(1);
    await attestAndPost(a.code, aBuyer.id, aSeller.id);
    expect((await signedInject('POST', '/internal/v1/reports', { kind: 'refused', trade: r.code, reason: 'bad-work' })).statusCode).toBe(201);
    expect(await served(a.code)).toBe(0);
    expect(await served(r.code)).toBe(0);
  });

  it('an attested trade cannot be refused afterwards', async () => {
    const { code, buyer, seller } = await freshTrade();
    const buyerId = identityFor(code, 'buyer');
    const sellerId = identityFor(code, 'seller');
    await buyer.b.post(`/v1/trades/${code}/identity`, buyerId.body);
    await seller.b.post(`/v1/trades/${code}/identity`, sellerId.body);
    await attestAndPost(code, buyerId.id, sellerId.id);
    const res = await signedInject('POST', '/internal/v1/reports', { kind: 'refused', trade: code, reason: 'bad-work' });
    expect(res.statusCode).toBe(409);
    expect((await buyer.b.get(`/v1/trades/${code}/attestation`)).statusCode).toBe(200);
  });

  /** A 2e10 seller lien hold on `code` for a fresh lien owed by `debtor` (a fresh source trade's buyer is the creditor). */
  async function sellerHold(code: string, debtor: string, address: string): Promise<{ lienId: string; creditorId: string }> {
    const src = await freshTrade();
    const srcRow = (await deps.db.query<{ buyer_account_id: string }>('select buyer_account_id::text from trades where code = $1', [src.code])).rows[0]!;
    const statement = { v: 1, fromCode: src.code, creditorSide: 'buyer', address, issuedAt: now.toISOString() };
    const lien = (await deps.db.query<{ id: string }>(
      `insert into liens (debtor_account_id, creditor_account_id, amount_atomic, fee_atomic, from_code, dispute_seq, round, cause, created_at, changed_at,
         recovery_rate_bps, creditor_address, creditor_address_statement, creditor_address_sig)
       values ($1, $2, 100000000000, 0, $3, 1, 1, 'restitution', now(), now(), 10000, $4, $5, $6) returning id::text`,
      [debtor, srcRow.buyer_account_id, src.code, address, statement, 'ab'.repeat(64)],
    )).rows[0]!.id;
    await deps.db.query(
      `insert into lien_recovery_holds (lien_id, trade_code, debtor_side, amount_atomic, rate_bps, address, address_statement, address_sig, created_at)
       values ($1, $2, 'seller', 20000000000, 10000, $3, $4, $5, now())`,
      [lien, code, address, statement, 'ab'.repeat(64)],
    );
    return { lienId: lien, creditorId: srcRow.buyer_account_id };
  }

  it('skips exactly the seller-lien setup trade whose seller hold was released; the same seller\'s other trades stay work (B1, fix-work-voided-lien)', async () => {
    const seller = await trader();
    // The voided sale, a plain sale and another seller-lien sale whose hold stays open: one seller.
    const voided = await freshTrade({}, { sellerLienRecoveryAtomic: 20_000_000_000n, seller });
    const plain = await freshTrade({}, { seller });
    const held = await freshTrade({}, { sellerLienRecoveryAtomic: 20_000_000_000n, seller });
    await sellerHold(voided.code, seller.id, '4'.padEnd(95, 'V'));
    await sellerHold(held.code, seller.id, '4'.padEnd(95, 'W'));
    const ids = new Map<string, { buyer: Identity; seller: Identity }>();
    for (const t of [voided, plain, held]) {
      const b = identityFor(t.code, 'buyer');
      const s = identityFor(t.code, 'seller');
      expect((await t.buyer.b.post(`/v1/trades/${t.code}/identity`, b.body)).statusCode).toBe(201);
      expect((await seller.b.post(`/v1/trades/${t.code}/identity`, s.body)).statusCode).toBe(201);
      ids.set(t.code, { buyer: b.id, seller: s.id });
    }
    const mine = [voided.code, plain.code, held.code];
    const listed = async (): Promise<string[]> => {
      await deps.db.query('delete from trade_work_served where code = any($1)', [mine]);
      const res = (await signedInject('GET', '/internal/v1/work')).json() as { work: Array<{ trade: string }> };
      return res.work.map((w) => w.trade).filter((c) => mine.includes(c)).sort();
    };
    expect(await listed()).toEqual([...mine].sort());

    // Lien voided/uncollectible before attestation: only the voided sale's seller hold is released.
    await deps.db.query(
      `update lien_recovery_holds set status = 'released', closed_at = now(), address = null, address_statement = null, address_sig = null
        where trade_code = $1 and debtor_side = 'seller'`,
      [voided.code],
    );
    expect(await listed()).toEqual([plain.code, held.code].sort());
    // The held sale's terms as moderation sees them: they carry the seller extra its open hold keeps.
    await deps.db.query('delete from trade_work_served where code = any($1)', [mine]);
    const work = (await signedInject('GET', '/internal/v1/work')).json() as { work: Array<{ trade: string; terms: AttestedTerms }> };
    const heldTerms = work.work.find((w) => w.trade === held.code)!.terms;
    expect(heldTerms.sellerLienRecovery).toBeDefined();

    // Review of #83: an attestation for the voided sale that slipped through is never stored (its
    // terms, without the released extra, would match the record), while the seller's plain sale is.
    const slipped = await postAttestation(voided.code, ids.get(voided.code)!.buyer, ids.get(voided.code)!.seller);
    expect([slipped.res.statusCode, (slipped.res.json() as { error: string }).error]).toEqual([409, 'seller-lien-released']);
    expect((await deps.db.query('select 1 from trade_attestations where code = $1', [voided.code])).rowCount).toBe(0);
    expect((await voided.buyer.b.get(`/v1/trades/${voided.code}/attestation`)).statusCode).toBe(202);
    await attestAndPost(plain.code, ids.get(plain.code)!.buyer, ids.get(plain.code)!.seller);
    expect((await plain.buyer.b.get(`/v1/trades/${plain.code}/attestation`)).statusCode).toBe(200);
    // The same seller's other seller-lien sale, whose hold is still open, is attested: the guard
    // refuses only a released hold, not every seller-lien trade.
    const accepted = await postAttestation(held.code, ids.get(held.code)!.buyer, ids.get(held.code)!.seller, heldTerms);
    expect(accepted.res.statusCode).toBe(201);
    expect((await held.buyer.b.get(`/v1/trades/${held.code}/attestation`)).statusCode).toBe(200);
  });

  /**
   * Polls pg_stat_activity until at least `expectedCount` backends are blocked by `holderPid`.
   * Fails immediately if `anyFinished()` (a racer completed without blocking) or on timeout.
   */
  async function waitUntilBlockedBy(
    holderPid: number,
    expectedCount: number,
    what: string,
    anyFinished: () => boolean,
    timeoutMs = 5000,
  ): Promise<void> {
    const holderQuery = async (): Promise<string> =>
      (await deps.db.query<{ query: string }>('select query from pg_stat_activity where pid = $1', [holderPid])).rows[0]?.query ?? '(gone)';
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (anyFinished()) {
        throw new Error(`${what} finished without blocking on holder pid ${holderPid} (holder's last query: ${await holderQuery()})`);
      }
      const { rows } = await deps.db.query<{ n: number }>(
        `with recursive blocked(pid) as (
           select pid from pg_stat_activity where $1 = any(pg_blocking_pids(pid))
           union
           select a.pid from pg_stat_activity a join blocked b on b.pid = any(pg_blocking_pids(a.pid))
         )
         select count(*)::int as n from blocked`,
        [holderPid],
      );
      if (rows[0]!.n >= expectedCount) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`timed out after ${timeoutMs} ms waiting for ${expectedCount} backend(s) (${what}) to block on holder pid ${holderPid} (holder's last query: ${await holderQuery()})`);
  }

  /** Seeds a seller-lien trade with registered identities and returns its work terms (carrying sellerLienRecovery). */
  async function readySellerLienTrade(addrChar: string): Promise<{
    code: string;
    lienId: string;
    creditorId: string;
    buyerId: Identity;
    sellerId: Identity;
    terms: AttestedTerms;
  }> {
    const seller = await trader();
    const sale = await freshTrade({}, { sellerLienRecoveryAtomic: 20_000_000_000n, seller });
    const { lienId, creditorId } = await sellerHold(sale.code, seller.id, '4'.padEnd(95, addrChar));
    const b = identityFor(sale.code, 'buyer');
    const s = identityFor(sale.code, 'seller');
    expect((await sale.buyer.b.post(`/v1/trades/${sale.code}/identity`, b.body)).statusCode).toBe(201);
    expect((await seller.b.post(`/v1/trades/${sale.code}/identity`, s.body)).statusCode).toBe(201);
    await deps.db.query('delete from trade_work_served where code = $1', [sale.code]);
    const work = (await signedInject('GET', '/internal/v1/work')).json() as { work: Array<{ trade: string; terms: AttestedTerms }> };
    const entry = work.work.find((w) => w.trade === sale.code);
    expect(entry?.terms.sellerLienRecovery).toBeDefined();
    return { code: sale.code, lienId, creditorId, buyerId: b.id, sellerId: s.id, terms: entry!.terms };
  }

  it.each(['void', 'uncollectible'] as const)(
    'serialises POST /internal/v1/reports attestation against applyLien%s on the trade row lock (fix-attest-void-race)',
    async (end) => {
      const endAt = new Date(Date.now() + 1000);
      // 1. Both racers must block on `trades FOR UPDATE` and never leave an attested trade with a released hold.
      //    Which racer gets the trade lock first once the holder commits is up to Postgres, so this
      //    part accepts either outcome: attested (201) with the hold still open, or the lien end
      //    first (409 terms-mismatch) with no attestation and the hold released. Part 2 below fixes
      //    the order and checks the lien-end-first case alone.
      const t1 = await readySellerLienTrade(end === 'void' ? 'A' : 'B');
      const holder = await deps.db.connect();
      let attestDone = false;
      let endDone = false;
      let attestPromise: ReturnType<typeof postAttestation> | undefined;
      let endPromise: Promise<void> | undefined;
      try {
        await holder.query('begin');
        const holderPid = (await holder.query<{ pid: number }>('select pg_backend_pid() as pid')).rows[0]!.pid;
        await holder.query('select 1 from trades where code = $1 for update', [t1.code]);

        attestPromise = postAttestation(t1.code, t1.buyerId, t1.sellerId, t1.terms).finally(() => {
          attestDone = true;
        });
        endPromise = (async () => {
          const c = await deps.db.connect();
          try {
            await c.query('begin');
            const held = await lockLienHoldTrades(c, t1.lienId);
            if (end === 'void') await applyLienVoid(c, t1.lienId, held, endAt, t1.code);
            else await applyLienUncollectible(c, t1.lienId, held, t1.creditorId, '00000000-0000-4000-8000-000000000000', endAt);
            await c.query('commit');
          } catch (e) {
            await c.query('rollback').catch(() => undefined);
            throw e;
          } finally {
            c.release();
          }
        })().finally(() => {
          endDone = true;
        });

        await waitUntilBlockedBy(
          holderPid,
          2,
          `POST /internal/v1/reports and applyLien${end}`,
          () => attestDone || endDone,
        );
        await holder.query('commit');
      } catch (e) {
        await holder.query('rollback').catch(() => undefined);
        throw e;
      } finally {
        holder.release();
      }
      const [attested] = await Promise.all([attestPromise!, endPromise!]);
      const attCount = (await deps.db.query('select 1 from trade_attestations where code = $1', [t1.code])).rowCount ?? 0;
      const holdStatus = (
        await deps.db.query<{ status: string }>(
          `select status from lien_recovery_holds where trade_code = $1 and debtor_side = 'seller'`,
          [t1.code],
        )
      ).rows[0]!.status;
      if (attested.res.statusCode === 201) {
        expect(attCount).toBe(1);
        expect(holdStatus).toBe('open');
      } else {
        expect([attested.res.statusCode, (attested.res.json() as { error: string }).error]).toEqual([409, 'terms-mismatch']);
        expect(attCount).toBe(0);
        expect(holdStatus).toBe('released');
      }

      // 2. When the lien end commits while attestation is blocked on the trade lock, attestation
      //    must read a fresh snapshot after acquiring the lock and refuse (never store an attestation
      //    for a trade whose seller hold was released).
      const t2 = await readySellerLienTrade(end === 'void' ? 'C' : 'D');
      const endTx = await deps.db.connect();
      let attest2Done = false;
      let attest2Promise: ReturnType<typeof postAttestation> | undefined;
      try {
        await endTx.query('begin');
        const endPid = (await endTx.query<{ pid: number }>('select pg_backend_pid() as pid')).rows[0]!.pid;
        const held = await lockLienHoldTrades(endTx, t2.lienId);
        if (end === 'void') await applyLienVoid(endTx, t2.lienId, held, endAt, t2.code);
        else await applyLienUncollectible(endTx, t2.lienId, held, t2.creditorId, '00000000-0000-4000-8000-000000000000', endAt);

        attest2Promise = postAttestation(t2.code, t2.buyerId, t2.sellerId, t2.terms).finally(() => {
          attest2Done = true;
        });
        await waitUntilBlockedBy(endPid, 1, 'POST /internal/v1/reports', () => attest2Done);
        await endTx.query('commit');
      } catch (e) {
        await endTx.query('rollback').catch(() => undefined);
        throw e;
      } finally {
        endTx.release();
      }
      const res2 = (await attest2Promise!).res;
      expect([res2.statusCode, (res2.json() as { error: string }).error]).toEqual([409, 'terms-mismatch']);
      expect((await deps.db.query('select 1 from trade_attestations where code = $1', [t2.code])).rowCount).toBe(0);
      expect(
        (await deps.db.query<{ status: string }>(`select status from lien_recovery_holds where trade_code = $1 and debtor_side = 'seller'`, [t2.code])).rows[0]!.status,
      ).toBe('released');
    },
  );
});
