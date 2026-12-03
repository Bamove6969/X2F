// Golden cross-platform test vectors (docs/android-crypto-vectors.json) for a native (Kotlin) port
// of the trader app: every byte a native client must sign, hash or verify exactly as the web app
// and the servers do, produced by the REAL code paths (the moderation process's signers, the API's
// log append and proof check, the web app's own verifiers) with FIXED TEST KEYS ONLY. No key here
// is, or may ever become, a real key: each is SHA-256 of a public label (`seed` below).
//
// Every vector's verdict is worked out here by calling the app's own verify function, and the run
// fails when it is not the verdict this file intends (`expectVerdict`), so a tampered vector that
// starts passing (or a valid one that starts failing) stops the generator. tools/test/
// android-crypto-vectors.test.ts re-verifies every vector from the committed JSON the same way.
//
// Deterministic: Ed25519, SHA-256, HKDF and AES-GCM (with a fixed key and IV) are. ECDSA P-256 is
// not (WebCrypto has no deterministic mode), so the session-proof signatures are made once and then
// kept from the committed file while they still verify and still have the DER shape they were picked
// for (`sessionProof`).
//
// Run from the repo root: npm run crypto-vectors (writes the file), npm run crypto-vectors -- --check
// (exit 1 when the committed file is not what the code produces now).
import { createECDH, createHash, createPublicKey, verify as nodeVerify, webcrypto } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeTradeCode } from '@x2f/core';
import { chainHash, verifyChain, type ChainReader, type ChainRow } from '@x2f/logchain';
import { canonicalJson } from '@x2f/protocol';
import { canonicalJson as staffCanonicalJson } from '@x2f/staff';
import {
  AttestationError,
  afterRefundStatementBytes,
  afterRefundStatementValid,
  attestationBytes,
  attestationKeys,
  channelFor,
  chatIdentityProofBytes,
  chatIdentityProofValid,
  identityProofBytes,
  identityProofValid,
  instructionsSha256,
  rulingStatementBytes,
  rulingStatementValid,
  settledStatementBytes,
  settledStatementValid,
  signAfterRefundStatement,
  signRulingStatement,
  signSettledStatement,
  verifyAttestation,
  type AfterRefundStatement,
  type Attestation,
  type AttestationSelf,
  type AttestedTerms,
  type ConfirmedDeal,
  type RulingStatement,
  type RulingStatementExpect,
  type SettledStatement,
  type SettledStatementExpect,
} from '@x2f/trade';
import { IDBFactory } from 'fake-indexeddb';
import sodium from 'libsodium-wrappers';
import { proofMessage as apiProofMessage, proofSignatureValid } from '../apps/api/src/auth/deviceBound.js';
import { appendLog } from '../apps/api/src/log/append.js';
import { signAttestation } from '../apps/moderation/src/attest.js';
import { openPayoutPins, PINS, PINS_DB_NAME } from '../apps/web/src/escrow/payoutPins.js';
import { proofMessage as webProofMessage } from '../apps/web/src/session/deviceKey.js';

const REPO = fileURLToPath(new URL('..', import.meta.url));
export const VECTORS_PATH = join(REPO, 'docs', 'android-crypto-vectors.json');

// ---------------------------------------------------------------------------------------------
// Encodings and fixed test material
// ---------------------------------------------------------------------------------------------

const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex');
const unhex = (h: string): Uint8Array => new Uint8Array(Buffer.from(h, 'hex'));
const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);
const sha256 = (b: Uint8Array | string): Uint8Array => new Uint8Array(createHash('sha256').update(b).digest());
const b64url = (b: Uint8Array): string => Buffer.from(b).toString('base64url');

/** A fixed 32-byte test seed: SHA-256 of a public label. Never a real key. */
export const seed = (label: string): Uint8Array => sha256(`x2f-android-crypto-vectors/v1/${label}`);

/** The moderation key and the other Ed25519 keys, as `generateIdentity` (@x2f/protocol) makes them, but from a fixed seed. */
function identityFrom(label: string) {
  const kp = sodium.crypto_sign_seed_keypair(seed(label));
  return {
    label,
    seedHex: hex(seed(label)),
    signPublic: hex(kp.publicKey),
    boxPublic: hex(sodium.crypto_sign_ed25519_pk_to_curve25519(kp.publicKey)),
    signSecret: kp.privateKey,
    boxSecret: sodium.crypto_sign_ed25519_sk_to_curve25519(kp.privateKey),
  };
}
type TestIdentity = ReturnType<typeof identityFrom>;
const keyJson = (k: TestIdentity) => ({
  seedLabel: `x2f-android-crypto-vectors/v1/${k.label}`,
  seed: k.seedHex,
  ed25519Public: k.signPublic,
  libsodiumSecretKey: hex(k.signSecret),
  x25519Public: k.boxPublic,
  x25519Secret: hex(k.boxSecret),
});

const CODE = 'ABCD-EFGH-JKMN-PQRS';
const OTHER_CODE = 'WXYZ-2345-6789-ABCD';
const ESCROW = '5TestEscrowMultisigAddressOnlyForVectorsNotARealMoneroAddress0000000000000000000000000000';
const OTHER_ESCROW = '5TestOtherEscrowAddressOnlyForVectorsNotARealMoneroAddress000000000000000000000000000000';
const BUYER_PAYOUT = '4TestBuyerPayoutAddressOnlyForVectorsNotARealMoneroAddress0000000000000000000000000000000';
const SELLER_REFUND = '4TestSellerRefundAddressOnlyForVectorsNotARealMoneroAddress000000000000000000000000000000';
const FEE_WALLET = '4TestFeeWalletAddressOnlyForVectorsNotARealMoneroAddress000000000000000000000000000000000';
const SOMEONE_ELSE = '4TestSomeoneElsesAddressOnlyForVectorsNotARealMoneroAddress0000000000000000000000000000000';
const ISSUED_AT = '2026-12-01T12:00:00.000Z';

type Verdict = { ok: true } | { ok: false; reason: string };

/** Throws unless the app's own verdict is the one this vector is meant to have. */
function expectVerdict(name: string, got: Verdict, want: Verdict): Verdict {
  if (got.ok !== want.ok || (!got.ok && !want.ok && got.reason !== want.reason)) {
    throw new Error(`crypto-vectors: ${name}: the app says ${JSON.stringify(got)}, the vector means ${JSON.stringify(want)}`);
  }
  return got;
}

const flipHexByte = (h: string, byteIndex = 0): string => {
  const b = unhex(h);
  b[byteIndex]! ^= 0x01;
  return hex(b);
};

/** A deep copy with one change, for tampered inputs (JSON-safe values only). */
const edit = <T>(v: T, f: (c: T) => void): T => {
  const c = structuredClone(v);
  f(c);
  return c;
};

/** Bytes that differ in exactly one position (asserted, so "one byte flipped" stays true). */
function oneByteApart(a: Uint8Array, b: Uint8Array): number {
  if (a.length !== b.length) throw new Error('crypto-vectors: not one byte apart (lengths differ)');
  const at = [...a.keys()].filter((i) => a[i] !== b[i]);
  if (at.length !== 1) throw new Error(`crypto-vectors: not one byte apart (${at.length} differ)`);
  return at[0]!;
}

// ---------------------------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------------------------

function canonicalJsonSection() {
  // UTF-16 key order (as JS sort and Kotlin String.compareTo), JSON.stringify string escaping
  // (control characters as \u00XX lower-case, U+2028 and non-ASCII left as they are, a lone
  // surrogate as \udXXX) and JS number formatting.
  const inputs: Array<{ name: string; value: unknown }> = [
    { name: 'key-order', value: { b: 1, a: { d: [3, 2, 1], c: null }, A: true, _: false, '10': 'ten', '9': 'nine' } },
    { name: 'utf16-key-order', value: { z: 1, 'é': 2, 'ｚ': 3, '\u{1F600}': 4, Z: 5 } },
    { name: 'string-escapes', value: { s: 'quote " backslash \\ nul \u0000 tab \t newline \n del \u007f ls   e-acute é emoji \u{1F600}' } },
    { name: 'lone-surrogate', value: { s: 'a\ud800b' } },
    { name: 'numbers', value: [0, -0, 1, -1, 0.1, 1.5e-7, 1e21, 123456789012345680000, 2 ** 53, 60, 1440] },
    { name: 'empty', value: { a: {}, b: [], c: '' } },
  ];
  const vectors = inputs.map(({ name, value }) => {
    const out = canonicalJson(value);
    const staff = staffCanonicalJson(value);
    if (staff !== out) throw new Error(`crypto-vectors: @x2f/staff and @x2f/protocol canonicalJson differ on ${name}`);
    return { name, input: value, canonical: out, canonicalUtf8Hex: hex(utf8(out)) };
  });
  return {
    description:
      'Canonical JSON as every signed statement and the activity log use it: object keys sorted in UTF-16 code unit order, no whitespace, strings and numbers exactly as JS JSON.stringify writes them. `input` is the value (JSON); `canonical` is the exact text; `canonicalUtf8Hex` its UTF-8 bytes (a lone surrogate is written as the escape \\ud800, so the bytes stay valid UTF-8). Both implementations are checked equal here. Signed statements only ever hold strings, small integers, booleans, null, arrays and objects.',
    source: ['packages/protocol/src/payload.ts:canonicalJson', 'packages/staff/src/canonical.ts:canonicalJson'],
    vectors,
  };
}

function tradeCodeSection() {
  const inputs = ['ABCD-EFGH-JKMN-PQRS', 'abcdefghjkmnpqrs', ' abcd efgh jkmn pqrs ', 'ABCD-EFGH-JKMN-PQRO', 'ABCD-EFGH-JKMN-PQRI', 'ABCD-EFGH-JKMN-PQRL', 'ABCD-EFGH-JKMN-PQRU', 'ABCD-EFGH-JKMN-PQR', 'ABCD-EFGH-JKMN-PQRSA', 'ABCD-EFGH-JKMN-PQRß', ''];
  return {
    description:
      'Trade code normalisation, which every verifier applies to both sides before comparing trade codes (`wrong-trade`): upper-case, strip whitespace and dashes, O→0, I/L→1, Crockford base32 only, exactly 16 symbols, any non-ASCII refused; `normalized` null = invalid.',
    source: ['packages/core/src/tradeCode.ts:normalizeTradeCode'],
    vectors: inputs.map((input) => ({ input, normalized: normalizeTradeCode(input) })),
  };
}

async function channelsSection() {
  const vectors = [];
  for (const code of [CODE, 'abcdefghjkmnpqrs', OTHER_CODE]) {
    for (const kind of ['escrow', 'signals', 'chat'] as const) vectors.push({ code, kind, channel: await channelFor(code, kind) });
  }
  return {
    description:
      'Relay channel ids: the first 10 bytes of HKDF-SHA256(ikm = UTF-8 of the normalised code, salt = empty, info = "x2f/relay-channel/v1/<kind>"), as 16 Crockford base32 characters (big-endian, 5 bits each) grouped XXXX-XXXX-XXXX-XXXX. A trade attestation must carry exactly escrow and signals with these values.',
    source: ['packages/trade/src/channels.ts:channelFor'],
    vectors,
  };
}

function identitySection(buyer: TestIdentity, seller: TestIdentity) {
  // The trader's registration proof, made as apps/web/src/escrow/runtime.ts does it.
  const proofFor = (id: TestIdentity, role: 'buyer' | 'seller', code: string) => hex(sodium.crypto_sign_detached(identityProofBytes(code, role, id.signPublic, id.boxPublic), id.signSecret));
  const chatProofFor = (id: TestIdentity, role: 'buyer' | 'seller', chat: string) => hex(sodium.crypto_sign_detached(chatIdentityProofBytes(chat, role, id.signPublic, id.boxPublic), id.signSecret));
  return { proofFor, chatProofFor, buyer, seller };
}

async function identityProofs(buyer: TestIdentity, seller: TestIdentity) {
  const { proofFor, chatProofFor } = identitySection(buyer, seller);
  const trade = [];
  const cases: Array<{ name: string; description: string; code: string; role: 'buyer' | 'seller'; keys: { signPublic: string; boxPublic: string; proof: string }; valid: boolean }> = [
    { name: 'valid-buyer', description: 'The buyer registers its per-trade identity.', code: CODE, role: 'buyer', keys: { signPublic: buyer.signPublic, boxPublic: buyer.boxPublic, proof: proofFor(buyer, 'buyer', CODE) }, valid: true },
    { name: 'valid-seller', description: 'The seller registers its per-trade identity.', code: CODE, role: 'seller', keys: { signPublic: seller.signPublic, boxPublic: seller.boxPublic, proof: proofFor(seller, 'seller', CODE) }, valid: true },
    { name: 'wrong-role', description: "The buyer's proof presented for the seller slot.", code: CODE, role: 'seller', keys: { signPublic: buyer.signPublic, boxPublic: buyer.boxPublic, proof: proofFor(buyer, 'buyer', CODE) }, valid: false },
    { name: 'wrong-trade', description: 'A proof made for another trade.', code: CODE, role: 'buyer', keys: { signPublic: buyer.signPublic, boxPublic: buyer.boxPublic, proof: proofFor(buyer, 'buyer', OTHER_CODE) }, valid: false },
    { name: 'code-not-normalised', description: 'identityProofBytes uses the code VERBATIM (no normalising): a proof over the lower-case spelling does not verify for the canonical code.', code: CODE, role: 'buyer', keys: { signPublic: buyer.signPublic, boxPublic: buyer.boxPublic, proof: proofFor(buyer, 'buyer', CODE.toLowerCase()) }, valid: false },
    { name: 'box-key-not-converted', description: "boxPublic must be the X25519 conversion of signPublic; the seller's box key with the buyer's signing key is refused.", code: CODE, role: 'buyer', keys: { signPublic: buyer.signPublic, boxPublic: seller.boxPublic, proof: hex(sodium.crypto_sign_detached(identityProofBytes(CODE, 'buyer', buyer.signPublic, seller.boxPublic), buyer.signSecret)) }, valid: false },
    { name: 'upper-case-hex', description: 'Keys and proof must be lower-case hex.', code: CODE, role: 'buyer', keys: { signPublic: buyer.signPublic.toUpperCase(), boxPublic: buyer.boxPublic, proof: proofFor(buyer, 'buyer', CODE) }, valid: false },
  ];
  for (const c of cases) {
    const got = await identityProofValid(c.code, c.role, c.keys);
    if (got !== c.valid) throw new Error(`crypto-vectors: identity proof ${c.name}: the app says ${got}`);
    let message: string | null = null;
    if (/^[0-9a-f]{64}$/.test(c.keys.signPublic)) message = hex(identityProofBytes(c.code, c.role, c.keys.signPublic, c.keys.boxPublic));
    trade.push({ ...c, messageHex: message });
  }
  const chat = [];
  const chatCases: Array<{ name: string; description: string; chat: string; role: 'buyer' | 'seller'; keys: { signPublic: string; boxPublic: string; proof: string }; valid: boolean }> = [
    { name: 'valid-buyer', description: 'The buyer registers its per-chat identity.', chat: CODE, role: 'buyer', keys: { signPublic: buyer.signPublic, boxPublic: buyer.boxPublic, proof: chatProofFor(buyer, 'buyer', CODE) }, valid: true },
    { name: 'normalised-chat-code', description: 'Unlike the trade proof, the chat proof normalises the code: a proof made over the lower-case spelling verifies.', chat: CODE, role: 'buyer', keys: { signPublic: buyer.signPublic, boxPublic: buyer.boxPublic, proof: chatProofFor(buyer, 'buyer', CODE.toLowerCase()) }, valid: true },
    { name: 'trade-proof-is-not-a-chat-proof', description: 'A trade identity proof (domain x2f/trade-identity/v1) never passes as a chat proof (x2f/chat-identity/v1).', chat: CODE, role: 'buyer', keys: { signPublic: buyer.signPublic, boxPublic: buyer.boxPublic, proof: proofFor(buyer, 'buyer', CODE) }, valid: false },
    { name: 'wrong-role', description: "The buyer's chat proof presented for the seller slot.", chat: CODE, role: 'seller', keys: { signPublic: buyer.signPublic, boxPublic: buyer.boxPublic, proof: chatProofFor(buyer, 'buyer', CODE) }, valid: false },
  ];
  for (const c of chatCases) {
    const got = await chatIdentityProofValid(c.chat, c.role, c.keys);
    if (got !== c.valid) throw new Error(`crypto-vectors: chat identity proof ${c.name}: the app says ${got}`);
    chat.push({ ...c, messageHex: hex(chatIdentityProofBytes(c.chat, c.role, c.keys.signPublic, c.keys.boxPublic)) });
  }
  return {
    trade: {
      description:
        'A trader\'s proof of possession of its per-trade identity: Ed25519 (libsodium crypto_sign_detached) over UTF-8 "x2f/trade-identity/v1\\0" + code + "\\0" + role + "\\0" + signPublic hex + boxPublic hex, with the code exactly as given. `valid` is identityProofValid\'s answer (which also requires boxPublic = crypto_sign_ed25519_pk_to_curve25519(signPublic)). The API and the moderation service check it.',
      source: ['packages/trade/src/attestation.ts:identityProofBytes', 'packages/trade/src/attestation.ts:identityProofValid', 'apps/web/src/escrow/runtime.ts (registration: sodium.crypto_sign_detached(identityProofBytes(...)))'],
      vectors: trade,
    },
    chat: {
      description: 'The per-chat identity proof: Ed25519 over UTF-8 "x2f/chat-identity/v1\\0" + normalised chat code + "\\0" + role + "\\0" + signPublic hex + boxPublic hex.',
      source: ['packages/trade/src/chat.ts:chatIdentityProofBytes', 'packages/trade/src/chat.ts:chatIdentityProofValid', 'apps/web/src/chat/chatCrypto.ts'],
      vectors: chat,
    },
  };
}

type WantJson = { trade: string; escrowAddress: string; winner?: 'buyer' | 'seller'; payouts?: Array<{ address: string; amountAtomic: string }> };
const rulingWant = (w: WantJson): RulingStatementExpect => ({
  trade: w.trade,
  escrowAddress: w.escrowAddress,
  ...(w.winner !== undefined ? { winner: w.winner } : {}),
  ...(w.payouts !== undefined ? { payouts: w.payouts.map((p) => ({ address: p.address, amountAtomic: BigInt(p.amountAtomic) })) } : {}),
});

async function rulingSection(mod: TestIdentity, wrongMod: TestIdentity) {
  // As apps/moderation/src/execute.ts builds it for a ruling for the buyer.
  const statement: RulingStatement = {
    v: 1,
    trade: CODE,
    escrowAddress: ESCROW,
    round: 1,
    rulingId: '00000000-0000-4000-8000-000000000001',
    outcome: 'release-to-buyer',
    winner: 'buyer',
    payouts: [
      { address: BUYER_PAYOUT, amountAtomic: '995000000000' },
      { address: FEE_WALLET, amountAtomic: '5000000000' },
    ],
    issuedAt: ISSUED_AT,
  };
  const sig = await signRulingStatement(statement, mod.signSecret);
  const bytes = rulingStatementBytes(statement);
  const round2: RulingStatement = { ...statement, round: 2, rulingId: '00000000-0000-4000-8000-000000000002' };
  const sellerWins: RulingStatement = { ...statement, outcome: 'refund-to-seller', winner: 'seller', payouts: [{ address: SELLER_REFUND, amountAtomic: '1005000000000' }] };
  const flipped = edit(statement, (s) => {
    s.payouts[0]!.amountAtomic = '995000000001';
  });
  const flippedAt = oneByteApart(bytes, rulingStatementBytes(flipped));
  const runtimeWant: WantJson = { trade: CODE, escrowAddress: ESCROW };
  const policyWant: WantJson = { trade: CODE, escrowAddress: ESCROW, winner: 'buyer', payouts: statement.payouts };
  const undomained = hex(sodium.crypto_sign_detached(utf8(canonicalJson(statement)), mod.signSecret));

  type Case = { name: string; description: string; context: string; statement: unknown; sig: unknown; modSigningPublic: string; want: WantJson; verdict: Verdict };
  const raw: Case[] = [
    { name: 'valid', description: 'A genuine statement, checked as the escrow runtime checks it before it records the ruling (trade + escrow only).', context: 'runtime.loadRuling', statement, sig, modSigningPublic: mod.signPublic, want: runtimeWant, verdict: { ok: true } },
    { name: 'valid-cosign', description: 'The same statement, checked as cosignPolicy checks it before co-signing: also the winner and the exact payout set (order, addresses, amounts).', context: 'policy.ruled', statement, sig, modSigningPublic: mod.signPublic, want: policyWant, verdict: { ok: true } },
    { name: 'valid-unnormalised-trade', description: 'The device may hold the code in another spelling: both sides are normalised before comparing.', context: 'runtime.loadRuling', statement, sig, modSigningPublic: mod.signPublic, want: { trade: 'abcd efgh jkmn pqrs', escrowAddress: ESCROW }, verdict: { ok: true } },
    { name: 'valid-round-2', description: 'Round 2 (an appeal that overturned round 1 before its payout ran) is accepted.', context: 'runtime.loadRuling', statement: round2, sig: await signRulingStatement(round2, mod.signSecret), modSigningPublic: mod.signPublic, want: runtimeWant, verdict: { ok: true } },
    { name: 'valid-seller-wins', description: 'A refund-to-seller ruling, checked by the seller before co-signing.', context: 'policy.ruled', statement: sellerWins, sig: await signRulingStatement(sellerWins, mod.signSecret), modSigningPublic: mod.signPublic, want: { trade: CODE, escrowAddress: ESCROW, winner: 'seller', payouts: sellerWins.payouts }, verdict: { ok: true } },
    { name: 'message-byte-flipped', description: `One byte of the signed message changed (byte ${flippedAt}: the first payout amount's last digit 0→1), signature unchanged.`, context: 'runtime.loadRuling', statement: flipped, sig, modSigningPublic: mod.signPublic, want: runtimeWant, verdict: { ok: false, reason: 'bad-signature' } },
    { name: 'signature-byte-flipped', description: "The signature's first byte XOR 0x01.", context: 'runtime.loadRuling', statement, sig: flipHexByte(sig), modSigningPublic: mod.signPublic, want: runtimeWant, verdict: { ok: false, reason: 'bad-signature' } },
    { name: 'wrong-pinned-key', description: 'Verified under another Ed25519 key than the one that signed.', context: 'runtime.loadRuling', statement, sig, modSigningPublic: wrongMod.signPublic, want: runtimeWant, verdict: { ok: false, reason: 'bad-signature' } },
    { name: 'signed-by-wrong-key', description: 'Signed by a key that is not the pinned moderation key.', context: 'runtime.loadRuling', statement, sig: await signRulingStatement(statement, wrongMod.signSecret), modSigningPublic: mod.signPublic, want: runtimeWant, verdict: { ok: false, reason: 'bad-signature' } },
    { name: 'no-domain', description: 'A signature over the canonical JSON without the "x2f/ruling-statement/v1\\0" domain prefix.', context: 'runtime.loadRuling', statement, sig: undomained, modSigningPublic: mod.signPublic, want: runtimeWant, verdict: { ok: false, reason: 'bad-signature' } },
    { name: 'upper-case-signature-hex', description: 'Signature hex must be lower case (the shape check), although the bytes are the genuine signature.', context: 'runtime.loadRuling', statement, sig: sig.toUpperCase(), modSigningPublic: mod.signPublic, want: runtimeWant, verdict: { ok: false, reason: 'bad-signature' } },
    { name: 'extra-key', description: 'Any key outside the exact set is malformed, and every malformed statement is bad-signature.', context: 'runtime.loadRuling', statement: { ...statement, note: 'x' }, sig, modSigningPublic: mod.signPublic, want: runtimeWant, verdict: { ok: false, reason: 'bad-signature' } },
    { name: 'wrong-trade', description: 'A genuine statement for this escrow, but the device is in another trade.', context: 'runtime.loadRuling', statement, sig, modSigningPublic: mod.signPublic, want: { trade: OTHER_CODE, escrowAddress: ESCROW }, verdict: { ok: false, reason: 'wrong-trade' } },
    { name: 'wrong-escrow', description: "A genuine statement for this trade, but not this device's escrow address.", context: 'runtime.loadRuling', statement, sig, modSigningPublic: mod.signPublic, want: { trade: CODE, escrowAddress: OTHER_ESCROW }, verdict: { ok: false, reason: 'wrong-escrow' } },
    { name: 'not-winner', description: 'The seller would co-sign for itself, but the statement rules for the buyer.', context: 'policy.ruled', statement, sig, modSigningPublic: mod.signPublic, want: { ...policyWant, winner: 'seller' }, verdict: { ok: false, reason: 'not-winner' } },
    { name: 'wrong-payouts', description: "The payout set this device built is not the statement's (one amount differs).", context: 'policy.ruled', statement, sig, modSigningPublic: mod.signPublic, want: { ...policyWant, payouts: [{ address: BUYER_PAYOUT, amountAtomic: '995000000001' }, { address: FEE_WALLET, amountAtomic: '5000000000' }] }, verdict: { ok: false, reason: 'wrong-payouts' } },
    { name: 'payouts-reordered', description: 'The payout set must match in order too.', context: 'policy.ruled', statement, sig, modSigningPublic: mod.signPublic, want: { ...policyWant, payouts: [...statement.payouts].reverse() }, verdict: { ok: false, reason: 'wrong-payouts' } },
  ];
  const cases = raw.map((c) => {
    const got = rulingStatementValid(c.statement, c.sig, c.modSigningPublic, rulingWant(c.want));
    return { ...c, verdict: expectVerdict(`ruling ${c.name}`, got.ok ? { ok: true } : { ok: false, reason: got.reason }, c.verdict) };
  });
  return {
    description:
      "The moderation service's signed statement of a dispute payout, the only ruling a trader's device co-signs against. Bytes signed: UTF-8 of \"x2f/ruling-statement/v1\\0\" + canonicalJson(statement); Ed25519 (libsodium crypto_sign_detached), signature as 128 lower-case hex. The verifier (in order): exact shape and the signature under the pinned key (bad-signature, also for any malformed input), then the trade after normalising both (wrong-trade), the escrow address exactly (wrong-escrow), round 1 or 2 (wrong-round), the winner when given (not-winner), the exact payout set when given (wrong-payouts). In `want`, payouts[].amountAtomic is a bigint in the app; it is a decimal string here.",
    source: [
      'apps/moderation/src/execute.ts (builds the statement) -> packages/trade/src/rulingStatement.ts:signRulingStatement',
      'packages/trade/src/rulingStatement.ts:rulingStatementBytes',
      'apps/web/src/escrow/runtime.ts:loadRuling -> packages/trade/src/rulingStatement.ts:verifyRulingStatement (context runtime.loadRuling)',
      'apps/web/src/escrow/policy.ts:ruled -> packages/trade/src/rulingStatement.ts:rulingStatementValid (context policy.ruled)',
    ],
    statement,
    canonicalJson: canonicalJson(statement),
    messageHex: hex(bytes),
    signature: sig,
    modSigningPublic: mod.signPublic,
    cases,
  };
}

async function afterRefundSection(mod: TestIdentity, wrongMod: TestIdentity) {
  const statement: AfterRefundStatement = {
    v: 1,
    kind: 'after-refund',
    trade: CODE,
    round: 1,
    rulingId: '00000000-0000-4000-8000-000000000003',
    outcome: 'seller-sends-xmr',
    amountAtomic: '1000000000000',
    buyerPayout: BUYER_PAYOUT,
    issuedAt: ISSUED_AT,
  };
  const sig = await signAfterRefundStatement(statement, mod.signSecret);
  const bytes = afterRefundStatementBytes(statement);
  const flipped = { ...statement, amountAtomic: '1000000000001' };
  const flippedAt = oneByteApart(bytes, afterRefundStatementBytes(flipped));
  const want = { trade: CODE, amountAtomic: '1000000000000', buyerPayout: BUYER_PAYOUT };
  const ruling: RulingStatement = { v: 1, trade: CODE, escrowAddress: ESCROW, round: 1, rulingId: statement.rulingId, outcome: 'release-to-buyer', winner: 'buyer', payouts: [{ address: BUYER_PAYOUT, amountAtomic: '1000000000000' }], issuedAt: ISSUED_AT };
  type Case = { name: string; description: string; statement: unknown; sig: unknown; modSigningPublic: string; want: typeof want; verdict: Verdict };
  const raw: Case[] = [
    { name: 'valid', description: 'A genuine order for the seller to send the XMR back, checked by the seller.', statement, sig, modSigningPublic: mod.signPublic, want, verdict: { ok: true } },
    { name: 'message-byte-flipped', description: `One byte of the signed message changed (byte ${flippedAt}: the amount's last digit), signature unchanged.`, statement: flipped, sig, modSigningPublic: mod.signPublic, want, verdict: { ok: false, reason: 'bad-signature' } },
    { name: 'wrong-pinned-key', description: 'Verified under another key.', statement, sig, modSigningPublic: wrongMod.signPublic, want, verdict: { ok: false, reason: 'bad-signature' } },
    { name: 'ruling-signature-reused', description: "A ruling statement's signature (domain x2f/ruling-statement/v1) can never pass for an after-refund statement.", statement, sig: await signRulingStatement(ruling, mod.signSecret), modSigningPublic: mod.signPublic, want, verdict: { ok: false, reason: 'bad-signature' } },
    { name: 'wrong-trade', description: 'The device is in another trade.', statement, sig, modSigningPublic: mod.signPublic, want: { ...want, trade: OTHER_CODE }, verdict: { ok: false, reason: 'wrong-trade' } },
    { name: 'wrong-amount', description: "Not the amount this device's own record holds.", statement, sig, modSigningPublic: mod.signPublic, want: { ...want, amountAtomic: '999999999999' }, verdict: { ok: false, reason: 'wrong-amount' } },
    { name: 'wrong-address', description: "Not the buyer payout from this device's own attested terms.", statement, sig, modSigningPublic: mod.signPublic, want: { ...want, buyerPayout: SOMEONE_ELSE }, verdict: { ok: false, reason: 'wrong-address' } },
  ];
  const cases = raw.map((c) => {
    const got = afterRefundStatementValid(c.statement, c.sig, c.modSigningPublic, { trade: c.want.trade, amountAtomic: BigInt(c.want.amountAtomic), buyerPayout: c.want.buyerPayout });
    return { ...c, verdict: expectVerdict(`after-refund ${c.name}`, got.ok ? { ok: true } : { ok: false, reason: got.reason }, c.verdict) };
  });
  return {
    description:
      'The moderation service\'s signed after-refund ruling (the escrow is already refunded; the seller pays by hand only on a verified seller-sends-xmr order). Bytes signed: UTF-8 of "x2f/ruling-statement-after-refund/v1\\0" + canonicalJson(statement); Ed25519. Verifier order: shape + signature (bad-signature), trade (wrong-trade), amount (wrong-amount; a bigint in the app, a decimal string here), buyer payout address (wrong-address).',
    source: ['packages/trade/src/rulingStatement.ts:signAfterRefundStatement', 'packages/trade/src/rulingStatement.ts:afterRefundStatementBytes', 'apps/web/src/escrow/runtime.ts -> packages/trade/src/rulingStatement.ts:verifyAfterRefundStatement'],
    statement,
    canonicalJson: canonicalJson(statement),
    messageHex: hex(bytes),
    signature: sig,
    modSigningPublic: mod.signPublic,
    cases,
  };
}

async function settledSection(mod: TestIdentity, wrongMod: TestIdentity) {
  const statement: SettledStatement = {
    v: 1,
    trade: CODE,
    escrowAddress: ESCROW,
    kind: 'release',
    txHash: hex(seed('settled-tx-hash')),
    txKey: hex(seed('settled-tx-key')),
  };
  const sig = await signSettledStatement(statement, mod.signSecret);
  const bytes = settledStatementBytes(statement);
  const flipped = { ...statement, kind: 'dispute-buyer' as const };
  const want = { trade: CODE, escrowAddress: ESCROW, kinds: ['release', 'dispute-buyer'] as Array<SettledStatement['kind']> };
  type Case = { name: string; description: string; statement: unknown; sig: unknown; modSigningPublic: string; want: SettledStatementExpect & { kinds?: Array<SettledStatement['kind']> }; verdict: Verdict };
  const raw: Case[] = [
    { name: 'valid', description: "A genuine statement of the sweep that settled this trade's escrow.", statement, sig, modSigningPublic: mod.signPublic, want, verdict: { ok: true } },
    { name: 'valid-no-kinds', description: 'Without `kinds`, any settle or ruling kind is accepted.', statement, sig, modSigningPublic: mod.signPublic, want: { trade: CODE, escrowAddress: ESCROW }, verdict: { ok: true } },
    { name: 'message-changed', description: 'The kind changed (release → dispute-buyer), signature unchanged.', statement: flipped, sig, modSigningPublic: mod.signPublic, want, verdict: { ok: false, reason: 'bad-signature' } },
    { name: 'signature-byte-flipped', description: "The signature's first byte XOR 0x01.", statement, sig: flipHexByte(sig), modSigningPublic: mod.signPublic, want, verdict: { ok: false, reason: 'bad-signature' } },
    { name: 'wrong-pinned-key', description: 'Verified under another key.', statement, sig, modSigningPublic: wrongMod.signPublic, want, verdict: { ok: false, reason: 'bad-signature' } },
    { name: 'wrong-trade', description: 'The device is in another trade.', statement, sig, modSigningPublic: mod.signPublic, want: { ...want, trade: OTHER_CODE }, verdict: { ok: false, reason: 'wrong-trade' } },
    { name: 'wrong-escrow', description: "Not this device's escrow address.", statement, sig, modSigningPublic: mod.signPublic, want: { ...want, escrowAddress: OTHER_ESCROW }, verdict: { ok: false, reason: 'wrong-escrow' } },
    { name: 'wrong-kind', description: 'A kind this side does not accept here.', statement, sig, modSigningPublic: mod.signPublic, want: { ...want, kinds: ['mutual-cancel'] }, verdict: { ok: false, reason: 'wrong-kind' } },
  ];
  const cases = raw.map((c) => {
    const got = settledStatementValid(c.statement, c.sig, c.modSigningPublic, c.want);
    return { ...c, verdict: expectVerdict(`settled ${c.name}`, got.ok ? { ok: true } : { ok: false, reason: got.reason }, c.verdict) };
  });
  return {
    description:
      'The moderation service\'s signed statement of the sweep that settled an escrow (tx hash and secret tx key, so the device can check the tx proof itself). Bytes signed: UTF-8 of "x2f/settled-statement/v1\\0" + canonicalJson(statement); Ed25519. Verifier order: shape + signature (bad-signature), trade (wrong-trade), escrow (wrong-escrow), kind in `kinds` when given (wrong-kind).',
    source: ['packages/trade/src/settledStatement.ts:signSettledStatement', 'packages/trade/src/settledStatement.ts:settledStatementBytes', 'apps/web/src/escrow/settled.ts -> packages/trade/src/settledStatement.ts:verifySettledStatement'],
    statement,
    canonicalJson: canonicalJson(statement),
    messageHex: hex(bytes),
    signature: sig,
    modSigningPublic: mod.signPublic,
    cases,
  };
}

/** `me` as JSON: the bigints of the confirmed deal as decimal strings. */
type SelfJson = Omit<AttestationSelf, 'deal'> & { deal?: Record<string, string> };
export const selfFromJson = (m: SelfJson): AttestationSelf => {
  const { deal, ...rest } = m;
  if (deal === undefined) return rest;
  const d: Record<string, unknown> = { ...deal };
  for (const k of ['takeAmountAtomic', 'centsPerXmr', 'maxFiatCents', 'lienRecoveryAtomic', 'sellerLienRecoveryAtomic', 'buyerFeeOwedAtomic', 'sellerFeeOwedAtomic']) {
    if (typeof d[k] === 'string') d[k] = BigInt(d[k]);
  }
  return { ...rest, deal: d as unknown as ConfirmedDeal };
};

export async function attestationVerdict(a: unknown, sig: unknown, modSigningPublic: string, me: SelfJson): Promise<Verdict> {
  try {
    await verifyAttestation(a as Attestation, sig as string, attestationKeys(modSigningPublic), selfFromJson(me));
    return { ok: true };
  } catch (e) {
    if (e instanceof AttestationError) return { ok: false, reason: e.code };
    throw e;
  }
}

async function attestationSection(mod: TestIdentity, wrongMod: TestIdentity, buyer: TestIdentity, seller: TestIdentity, modParty: TestIdentity) {
  const instructions = 'Pay by SEPA to the test IBAN XX00 TEST 0000 0000 0000 00, reference: the trade code.';
  const terms: AttestedTerms = {
    deal: { poster: 'seller', takeAmountAtomic: '1000000000000', currency: 'EUR', centsPerXmr: '15000', maxFiatCents: '30000', methodId: 'sepa', instructionsSha256: await instructionsSha256(instructions) },
    payWindowMin: 60,
    buyerPayout: BUYER_PAYOUT,
    sellerRefund: SELLER_REFUND,
  };
  const participants = {
    buyer: { signPublic: buyer.signPublic, boxPublic: buyer.boxPublic },
    seller: { signPublic: seller.signPublic, boxPublic: seller.boxPublic },
    mod: { signPublic: modParty.signPublic, boxPublic: modParty.boxPublic },
  };
  const issued = new Date(ISSUED_AT);
  const { attestation, sig } = await signAttestation(CODE, participants, terms, mod.signSecret, issued);
  const bytes = attestationBytes(attestation);
  const deal = { poster: 'seller', takeAmountAtomic: '1000000000000', currency: 'EUR', centsPerXmr: '15000', maxFiatCents: '30000' };
  const now = issued.getTime() + 60_000;
  const made = issued.getTime() - 3_600_000;
  const buyerMe: SelfJson = { trade: CODE, role: 'buyer', signPublic: buyer.signPublic, boxPublic: buyer.boxPublic, context: 'trade', deal, ownAddress: BUYER_PAYOUT, payWindowMin: 60, methodId: 'sepa', now, identityCreatedAt: made };
  const sellerMe: SelfJson = { ...buyerMe, role: 'seller', signPublic: seller.signPublic, boxPublic: seller.boxPublic, ownAddress: SELLER_REFUND };
  const flipped = edit(attestation, (a) => {
    a.terms!.payWindowMin = 61;
  });
  const flippedAt = oneByteApart(bytes, attestationBytes(flipped));
  const badChannel = edit(attestation, (a) => {
    a.channels.escrow = a.channels.signals!;
  });
  type Case = { name: string; description: string; attestation: unknown; sig: unknown; modSigningPublic: string; me: SelfJson; verdict: Verdict };
  const raw: Case[] = [
    { name: 'valid-buyer', description: "The buyer's device checks the trade attestation (its slot, the trade, the channels, the deal it confirmed, its own payout address, the time).", attestation, sig, modSigningPublic: mod.signPublic, me: buyerMe, verdict: { ok: true } },
    { name: 'valid-seller', description: "The seller's device checks the same attestation (its own refund address).", attestation, sig, modSigningPublic: mod.signPublic, me: sellerMe, verdict: { ok: true } },
    { name: 'message-byte-flipped', description: `One byte of the signed message changed (byte ${flippedAt}: payWindowMin 60→61), signature unchanged.`, attestation: flipped, sig, modSigningPublic: mod.signPublic, me: buyerMe, verdict: { ok: false, reason: 'bad-signature' } },
    { name: 'signature-byte-flipped', description: "The signature's first byte XOR 0x01.", attestation, sig: flipHexByte(sig), modSigningPublic: mod.signPublic, me: buyerMe, verdict: { ok: false, reason: 'bad-signature' } },
    { name: 'wrong-pinned-key', description: 'Verified under another key.', attestation, sig, modSigningPublic: wrongMod.signPublic, me: buyerMe, verdict: { ok: false, reason: 'bad-signature' } },
    { name: 'not-me', description: "The device's own identity is not in its slot (a swapped participant).", attestation, sig, modSigningPublic: mod.signPublic, me: { ...buyerMe, signPublic: seller.signPublic, boxPublic: seller.boxPublic }, verdict: { ok: false, reason: 'not-me' } },
    { name: 'wrong-trade', description: 'The device is in another trade.', attestation, sig, modSigningPublic: mod.signPublic, me: { ...buyerMe, trade: OTHER_CODE }, verdict: { ok: false, reason: 'wrong-trade' } },
    { name: 'wrong-channel', description: 'Genuinely signed, but the escrow channel is not channelFor(trade, "escrow").', attestation: badChannel, sig: hex(sodium.crypto_sign_detached(attestationBytes(badChannel), mod.signSecret)), modSigningPublic: mod.signPublic, me: buyerMe, verdict: { ok: false, reason: 'wrong-channel' } },
    { name: 'wrong-terms-address', description: "The attested buyer payout is not this device's own address.", attestation, sig, modSigningPublic: mod.signPublic, me: { ...buyerMe, ownAddress: SOMEONE_ELSE }, verdict: { ok: false, reason: 'wrong-terms' } },
    { name: 'wrong-terms-deal', description: 'The attested deal is not the one the user confirmed (another amount).', attestation, sig, modSigningPublic: mod.signPublic, me: { ...buyerMe, deal: { ...deal, takeAmountAtomic: '1000000000001' } }, verdict: { ok: false, reason: 'wrong-terms' } },
    { name: 'bad-time-future', description: "Issued more than ATTESTATION_CLOCK_SKEW_MS (10 min) in the device's future.", attestation, sig, modSigningPublic: mod.signPublic, me: { ...buyerMe, now: issued.getTime() - 600_001 }, verdict: { ok: false, reason: 'bad-time' } },
    { name: 'bad-time-before-identity', description: 'Issued more than 10 min before this device made the identity it names.', attestation, sig, modSigningPublic: mod.signPublic, me: { ...buyerMe, identityCreatedAt: issued.getTime() + 600_001 }, verdict: { ok: false, reason: 'bad-time' } },
  ];
  const cases = [];
  for (const c of raw) cases.push({ ...c, verdict: expectVerdict(`attestation ${c.name}`, await attestationVerdict(c.attestation, c.sig, c.modSigningPublic, c.me), c.verdict) });
  return {
    description:
      'The moderation service\'s trade attestation: who the three parties are, the relay channels and the attested terms. Bytes signed: UTF-8 of "x2f/attestation/v1\\0" + canonicalJson(attestation); Ed25519. `me` is what the verifying device knows itself (AttestationSelf); in me.deal the amounts are bigints in the app and decimal strings here; `now` and `identityCreatedAt` are ms. Verifier order: shape + signature by a pinned key whose range holds issuedAt (bad-signature), own slot holds both own keys (not-me), trade (wrong-trade), exact channel set (wrong-channel), terms vs the confirmed deal and own address (wrong-terms), issuedAt against now / identityCreatedAt / takenAt with 10 min skew (bad-time). issuedAt must be exactly Date.toISOString() form.',
    source: ['apps/moderation/src/attest.ts:signAttestation', 'packages/trade/src/attestation.ts:attestationBytes', 'apps/web/src/escrow/runtime.ts + apps/web/src/chat/engine.ts -> packages/trade/src/attestation.ts:verifyAttestation (keys: attestationKeys)'],
    instructions,
    attestation,
    canonicalJson: canonicalJson(attestation),
    messageHex: hex(bytes),
    signature: sig,
    modSigningPublic: mod.signPublic,
    cases,
  };
}

async function activityLogSection() {
  const rows: ChainRow[] = [];
  let nextId = 1001;
  // Just enough of pg for appendLog: the lock, the head, the next id and the insert.
  const client = {
    async query(sql: string, params: unknown[] = []) {
      const s = sql.trim();
      if (s.startsWith('select pg_advisory_xact_lock')) return { rows: [], rowCount: 1 };
      if (s.startsWith('select hash from activity_log')) return { rows: rows.length ? [{ hash: rows[rows.length - 1]!.hash }] : [], rowCount: rows.length ? 1 : 0 };
      if (s.includes('nextval')) return { rows: [{ id: String(nextId++) }], rowCount: 1 };
      if (s.startsWith('insert into activity_log')) {
        const [id, at, actorKind, actorId, actorRole, tradeCode, action, detail, prevHash, hash] = params as [string, Date, ChainRow['actorKind'], string | null, string | null, string | null, string, string, Buffer | null, Buffer];
        rows.push({ id, at, actorKind, actorId, actorRole, tradeCode, action, detail, prevHash, hash });
        return { rows: [], rowCount: 1 };
      }
      throw new Error(`crypto-vectors: unexpected query ${s.slice(0, 40)}`);
    },
  } as unknown as Parameters<typeof appendLog>[0];
  const entries: Array<Parameters<typeof appendLog>[1] & { note: string }> = [
    { note: 'The first entry: prev_hash is null (an empty prefix).', at: new Date('2026-12-01T12:00:00.000Z'), actor: { kind: 'trader', side: 'buyer' }, tradeCode: CODE, action: 'trade.mark-paid', detail: { fiatCents: '15000' } },
    { note: 'A staff actor: the id is stored lower-case (given here in upper case) and the role is the staff role.', at: new Date('2026-12-01T12:05:30.250Z'), actor: { kind: 'staff', id: '0F0E0D0C-0B0A-4908-8706-050403020100', role: 'mod' }, tradeCode: 'abcd efgh jkmn pqrs', action: 'dispute.assigned', detail: { staffId: '0f0e0d0c-0b0a-4908-8706-050403020100', tradeOpenedAt: '2026-12-01T11:00:00.000Z', auto: false } },
    { note: 'A system actor: actor id and role are null (empty strings in the hashed line).', at: new Date('2026-12-01T12:10:00.001Z'), actor: { kind: 'system' }, tradeCode: CODE, action: 'trade.settled', detail: { txHash: hex(seed('settled-tx-hash')), kind: 'release' } },
    { note: 'No trade: trade_code is null (an empty string in the hashed line).', at: new Date('2026-12-01T13:00:00.000Z'), actor: { kind: 'staff', id: '0f0e0d0c-0b0a-4908-8706-050403020100', role: 'mod' }, tradeCode: null, action: 'shift.clocked-in', detail: { shiftId: 'shift-0001' } },
  ];
  for (const { note: _note, ...e } of entries) await appendLog(client, e);
  const chain = rows.map((r, i) => {
    const line = [r.id, r.at.toISOString(), r.actorKind, r.actorId ?? '', r.actorRole ?? '', r.tradeCode ?? '', r.action, r.detail].join('|');
    const input = Buffer.concat([r.prevHash ?? Buffer.alloc(0), Buffer.from(line, 'utf8')]);
    if (!chainHash(r.prevHash, r).equals(r.hash) || !createHash('sha256').update(input).digest().equals(r.hash)) throw new Error('crypto-vectors: log hash mismatch');
    return {
      note: entries[i]!.note,
      appended: { at: entries[i]!.at.toISOString(), actor: entries[i]!.actor, tradeCode: entries[i]!.tradeCode, action: entries[i]!.action, detail: entries[i]!.detail },
      row: { id: r.id, at: r.at.toISOString(), actorKind: r.actorKind, actorId: r.actorId, actorRole: r.actorRole, tradeCode: r.tradeCode, action: r.action, detail: r.detail },
      prevHash: r.prevHash ? r.prevHash.toString('hex') : null,
      hashedLine: line,
      hashInputHex: input.toString('hex'),
      hash: r.hash.toString('hex'),
    };
  });
  const reader = (rs: ChainRow[]): ChainReader => ({
    async row(id) {
      return rs.find((r) => r.id === id) ?? null;
    },
    async after(id, limit) {
      return rs.filter((r) => BigInt(r.id) > BigInt(id)).slice(0, limit);
    },
  });
  type Tamper = { name: string; description: string; rows: typeof chain; from?: { id: string; hash: string }; result: { ok: true; head: { id: string; hash: string } | null } | { ok: false; brokenAt: string } };
  const asRows = (c: typeof chain): ChainRow[] =>
    c.map((x) => ({ ...x.row, at: new Date(x.row.at), prevHash: x.prevHash === null ? null : Buffer.from(x.prevHash, 'hex'), hash: Buffer.from(x.hash, 'hex') }));
  const head = { id: chain[3]!.row.id, hash: chain[3]!.hash };
  const tampers: Tamper[] = [
    { name: 'intact', description: 'The whole chain verifies; the head is the last entry.', rows: chain, result: { ok: true, head } },
    { name: 'from-checkpoint', description: 'Verifying from a checkpoint (entry 1002 and its hash) covers only later entries.', rows: chain, from: { id: chain[1]!.row.id, hash: chain[1]!.hash }, result: { ok: true, head } },
    { name: 'detail-edited', description: "Entry 1002's detail edited in place (hash and links kept): it no longer hashes to its stored hash.", rows: edit(chain, (c) => void (c[1]!.row.detail = c[1]!.row.detail.replace('false', 'true'))), result: { ok: false, brokenAt: '1002' } },
    { name: 'entry-removed', description: 'Entry 1002 deleted: entry 1003 links to a hash that is no longer before it.', rows: chain.filter((_, i) => i !== 1), result: { ok: false, brokenAt: '1003' } },
    { name: 'first-prev-not-null', description: 'The first entry must have a null prev_hash.', rows: edit(chain, (c) => void (c[0]!.prevHash = '00'.repeat(32))), result: { ok: false, brokenAt: '1001' } },
    { name: 'checkpoint-mismatch', description: "A checkpoint whose hash is not the stored entry's.", rows: chain, from: { id: chain[1]!.row.id, hash: flipHexByte(chain[1]!.hash) }, result: { ok: false, brokenAt: '1002' } },
  ];
  for (const t of tampers) {
    const got = await verifyChain(reader(asRows(t.rows)), t.from);
    if (JSON.stringify(got) !== JSON.stringify(t.result)) throw new Error(`crypto-vectors: log ${t.name}: verifyChain says ${JSON.stringify(got)}`);
  }
  return {
    description:
      'The activity_log hash chain: hash = SHA-256(prev_hash || UTF-8(id|at|actor_kind|actor_id|actor_role|trade_code|action|detail)), with `at` as ISO-8601 UTC with milliseconds and Z, nulls as empty strings, prev_hash empty for the first entry, and detail the canonical JSON of the detail object. The trade code is stored normalised. Hashes are 32 bytes (hex here). Server-side only (the API appends, the API and moderation verify); a native client never computes it, but it can check an exported chain. `tampers` give verifyChain\'s result for edited chains (`rows` are the stored rows, `from` an optional checkpoint).',
    source: ['apps/api/src/log/append.ts:appendLog', 'packages/logchain/src/index.ts:chainHash', 'packages/logchain/src/index.ts:verifyChain (apps/api/src/log/verify.ts:verifyLogChain)'],
    chain,
    tampers: tampers.map((t) => ({ name: t.name, description: t.description, ...(t.rows === chain ? { rows: 'chain' } : { rows: t.rows.map((r) => ({ row: r.row, prevHash: r.prevHash, hash: r.hash })) }), ...(t.from ? { from: t.from } : {}), result: t.result })),
  };
}

// ---- Session proof (ECDSA P-256) ----

const P256_N = BigInt('0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551');

/** IEEE-P1363 (r || s, 32 bytes each) to ASN.1 DER: SEQUENCE { INTEGER r, INTEGER s }, minimal, with a 0x00 before a high bit. */
export function p1363ToDer(sig: Uint8Array): Uint8Array {
  if (sig.length !== 64) throw new Error('p1363ToDer: 64 bytes');
  const int = (b: Uint8Array): number[] => {
    let i = 0;
    while (i < b.length - 1 && b[i] === 0) i++;
    const v = [...b.subarray(i)];
    if (v[0]! & 0x80) v.unshift(0);
    return [0x02, v.length, ...v];
  };
  const body = [...int(sig.subarray(0, 32)), ...int(sig.subarray(32))];
  return new Uint8Array([0x30, body.length, ...body]);
}

/** ASN.1 DER back to IEEE-P1363 (each integer left-padded to 32 bytes). */
export function derToP1363(der: Uint8Array): Uint8Array {
  if (der[0] !== 0x30 || der[1] !== der.length - 2) throw new Error('derToP1363: not a DER sequence');
  const out = new Uint8Array(64);
  let at = 2;
  for (const half of [0, 1]) {
    if (der[at] !== 0x02) throw new Error('derToP1363: not an INTEGER');
    const len = der[at + 1]!;
    let v = der.subarray(at + 2, at + 2 + len);
    while (v.length > 32 && v[0] === 0) v = v.subarray(1);
    if (v.length > 32) throw new Error('derToP1363: integer too long');
    out.set(v, half * 32 + 32 - v.length);
    at += 2 + len;
  }
  return out;
}

const bigOf = (b: Uint8Array): bigint => BigInt(`0x${hex(b) || '0'}`);
const bytes32 = (n: bigint): Uint8Array => unhex(n.toString(16).padStart(64, '0'));

/** The DER shapes a P1363→DER converter must get right, one signature each. */
const SIG_SHAPES: Array<{ name: string; description: string; holds: (r: Uint8Array, s: Uint8Array) => boolean }> = [
  { name: 'plain', description: 'r and s both 32 bytes with the high bit clear: DER integers of 32 bytes each, no padding.', holds: (r, s) => r[0]! >= 0x01 && r[0]! < 0x80 && s[0]! >= 0x01 && s[0]! < 0x80 },
  { name: 'r-high-bit', description: "r's first byte has the high bit set: DER needs a 0x00 before r (33-byte INTEGER).", holds: (r, s) => r[0]! >= 0x80 && s[0]! >= 0x01 && s[0]! < 0x80 },
  { name: 'r-leading-zero', description: "r's first byte is 0x00 and its second byte has the high bit clear: DER drops the zero (31-byte INTEGER), and DER→P1363 must left-pad it back to 32.", holds: (r) => r[0] === 0 && r[1]! < 0x80 },
];

async function sessionProofSection(previous: unknown) {
  const d = seed('session-device-key-p256');
  if (bigOf(d) === 0n || bigOf(d) >= P256_N) throw new Error('crypto-vectors: P-256 test scalar out of range');
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(Buffer.from(d));
  const pub = new Uint8Array(ecdh.getPublicKey());
  const jwkPublic = { kty: 'EC', crv: 'P-256', x: b64url(pub.subarray(1, 33)), y: b64url(pub.subarray(33, 65)) };
  const jwkPrivate = { ...jwkPublic, d: b64url(d) };
  const subtle = webcrypto.subtle;
  const privateKey = await subtle.importKey('jwk', jwkPrivate, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const publicKey = await subtle.importKey('jwk', jwkPublic, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['verify']);
  // The `X2F-Session-Key` header value, as apps/web/src/session/deviceKey.ts sessionKeyHeader makes it.
  const spki = new Uint8Array(await subtle.exportKey('spki', publicKey));
  const k = createPublicKey({ key: Buffer.from(spki), format: 'der', type: 'spki' });
  if (k.asymmetricKeyType !== 'ec' || k.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw new Error('crypto-vectors: not a P-256 SPKI');

  const origin = 'https://x2f.example';
  const session = '6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b';
  const challenge = Buffer.concat([seed('session-proof-challenge-a'), seed('session-proof-challenge-b')]).subarray(0, 56).toString('base64url');
  if (!/^[A-Za-z0-9_-]{75}$/.test(challenge)) throw new Error('crypto-vectors: challenge shape');
  const message = webProofMessage(origin, session, challenge);
  if (message !== apiProofMessage(origin, session, challenge)) throw new Error('crypto-vectors: web and API proof messages differ');
  const messageBytes = utf8(message);

  // Reuse the committed signatures while they verify and keep their shape: ECDSA is randomised.
  const prev = new Map<string, string>();
  const p = previous as { sessionProof?: { signatures?: Array<{ name?: unknown; p1363Hex?: unknown }> } } | null;
  for (const s of p?.sessionProof?.signatures ?? []) if (typeof s.name === 'string' && typeof s.p1363Hex === 'string') prev.set(s.name, s.p1363Hex);
  const signatures = [];
  for (const shape of SIG_SHAPES) {
    let sig: Uint8Array | null = null;
    const kept = prev.get(shape.name);
    if (kept !== undefined && /^[0-9a-f]{128}$/.test(kept)) {
      const b = unhex(kept);
      if (shape.holds(b.subarray(0, 32), b.subarray(32)) && proofSignatureValid(Buffer.from(spki), message, b64url(b))) sig = b;
    }
    for (let i = 0; sig === null && i < 20_000; i++) {
      // As deviceKey.ts renewOnce signs it: WebCrypto ECDSA with SHA-256, IEEE-P1363 out.
      const b = new Uint8Array(await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, messageBytes));
      if (shape.holds(b.subarray(0, 32), b.subarray(32))) sig = b;
    }
    if (sig === null) throw new Error(`crypto-vectors: no ${shape.name} signature found`);
    const der = p1363ToDer(sig);
    if (hex(derToP1363(der)) !== hex(sig)) throw new Error('crypto-vectors: DER round trip');
    if (!nodeVerify('sha256', Buffer.from(messageBytes), { key: k, dsaEncoding: 'der' }, Buffer.from(der))) throw new Error('crypto-vectors: DER form does not verify');
    if (!proofSignatureValid(Buffer.from(spki), message, b64url(sig))) throw new Error('crypto-vectors: API refuses the proof');
    signatures.push({
      name: shape.name,
      description: shape.description,
      p1363Hex: hex(sig),
      p1363Base64url: b64url(sig),
      rHex: hex(sig.subarray(0, 32)),
      sHex: hex(sig.subarray(32)),
      derHex: hex(der),
      derBase64url: b64url(der),
    });
  }

  const sig0 = unhex(signatures[0]!.p1363Hex);
  const other = createECDH('prime256v1');
  other.setPrivateKey(Buffer.from(seed('session-other-device-key-p256')));
  const otherPub = new Uint8Array(other.getPublicKey());
  const otherSpki = new Uint8Array(await subtle.exportKey('spki', await subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x: b64url(otherPub.subarray(1, 33)), y: b64url(otherPub.subarray(33, 65)) }, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['verify'])));
  const highS = new Uint8Array(64);
  highS.set(sig0.subarray(0, 32));
  highS.set(bytes32(P256_N - bigOf(sig0.subarray(32))), 32);
  // A signature over the v1 message (kept from the committed file while it verifies there, as above).
  const v1Message = Buffer.from(`${origin}\n${session}\n${challenge}`, 'utf8');
  const keptV1 = (p as { sessionProof?: { cases?: Array<{ name?: unknown; signature?: unknown }> } } | null)?.sessionProof?.cases?.find((c) => c.name === 'no-context-line')?.signature;
  const v1Sig =
    typeof keptV1 === 'string' && /^[A-Za-z0-9_-]{86}$/.test(keptV1) && nodeVerify('sha256', v1Message, { key: k, dsaEncoding: 'ieee-p1363' }, Buffer.from(keptV1, 'base64url'))
      ? keptV1
      : b64url(new Uint8Array(await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, v1Message)));
  type Case = { name: string; description: string; boundKeySpkiHex: string; message: string; signature: string; valid: boolean };
  const raw: Case[] = [
    { name: 'valid', description: 'The proof the API accepts.', boundKeySpkiHex: hex(spki), message, signature: b64url(sig0), valid: true },
    { name: 'wrong-origin', description: 'Signed for this session and challenge, but the API sees another origin.', boundKeySpkiHex: hex(spki), message: apiProofMessage('https://evil.example', session, challenge), signature: b64url(sig0), valid: false },
    { name: 'wrong-session', description: 'Another session id in the message.', boundKeySpkiHex: hex(spki), message: apiProofMessage(origin, '00000000-0000-4000-8000-000000000000', challenge), signature: b64url(sig0), valid: false },
    { name: 'no-context-line', description: 'v1 shape (no "x2f-session-proof-v2" first line): a signature over origin\\nsession\\nchallenge does not verify against the v2 message.', boundKeySpkiHex: hex(spki), message, signature: v1Sig, valid: false },
    { name: 'signature-byte-flipped', description: "The P1363 signature's last byte XOR 0x01.", boundKeySpkiHex: hex(spki), message, signature: b64url(unhex(flipHexByte(hex(sig0), 63))), valid: false },
    { name: 'other-device-key', description: "Verified under another device's key (the session is bound to the first).", boundKeySpkiHex: hex(otherSpki), message, signature: b64url(sig0), valid: false },
    { name: 'der-sent', description: 'The DER form sent instead of IEEE-P1363: refused by shape (the API takes exactly 86 base64url characters). Android Keystore signs DER: convert before sending.', boundKeySpkiHex: hex(spki), message, signature: signatures[0]!.derBase64url, valid: false },
    { name: 'high-s-accepted', description: 'The same signature with s replaced by n - s: still a valid ECDSA signature, and the API has no low-S rule, so it is accepted. A native signer need not normalise s.', boundKeySpkiHex: hex(spki), message, signature: b64url(highS), valid: true },
  ];
  const cases = raw.map((c) => {
    const got = proofSignatureValid(Buffer.from(unhex(c.boundKeySpkiHex)), c.message, c.signature);
    if (got !== c.valid) throw new Error(`crypto-vectors: session proof ${c.name}: the API says ${got}`);
    return c;
  });
  return {
    description:
      'Device-bound session proof (S-085): the browser\'s non-extractable ECDSA P-256 key signs UTF-8 of "x2f-session-proof-v2\\n" + origin + "\\n" + session id + "\\n" + challenge with SHA-256; the signature travels as base64url (no padding) of IEEE-P1363 r || s (64 bytes, 86 characters). The public key is sent once, at login, as base64url SPKI DER in the X2F-Session-Key header. The challenge is opaque to the client (the server\'s HMAC; 56 bytes, 75 base64url characters). ECDSA is randomised, so a native signer will never reproduce these signature bytes: verify them, and check P1363<->DER conversion with them. `cases` give the API\'s verdict (proofSignatureValid) for a bound key, a message and a signature.',
    source: ['apps/web/src/session/deviceKey.ts:proofMessage', 'apps/web/src/session/deviceKey.ts:renewOnce (crypto.subtle.sign ECDSA SHA-256)', 'apps/web/src/session/deviceKey.ts:sessionKeyHeader', 'apps/api/src/auth/deviceBound.ts:proofMessage', 'apps/api/src/auth/deviceBound.ts:proofSignatureValid'],
    key: { privateScalarHex: hex(d), jwkPrivate, uncompressedPublicHex: hex(pub), spkiDerHex: hex(spki), sessionKeyHeader: b64url(spki) },
    origin,
    session,
    challenge,
    message,
    messageHex: hex(messageBytes),
    signatures,
    cases,
  };
}

// ---- Payout pins ----

async function payoutPinsSection() {
  const keyBytes = seed('payout-pins-wrap-key');
  const iv = seed('payout-pins-iv').subarray(0, 12);
  const real = webcrypto.subtle;
  // A crypto whose wrapping key and IV are fixed, so the stored record is deterministic: the app
  // still generates, wraps and binds as it always does.
  const subtle = {
    generateKey: () => real.importKey('raw', keyBytes, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']),
    encrypt: real.encrypt.bind(real),
    decrypt: real.decrypt.bind(real),
  };
  const fixedCrypto = { subtle, getRandomValues: <T extends ArrayBufferView>(a: T): T => (new Uint8Array(a.buffer, a.byteOffset, a.byteLength).set(iv), a) } as unknown as Crypto;
  const idb = new IDBFactory();
  const pinnedAt = Date.parse('2026-12-01T12:00:00.000Z');
  const pins = openPayoutPins({ indexedDB: idb, crypto: fixedCrypto, now: () => pinnedAt });
  await pins.pin(BUYER_PAYOUT, 'Cake');
  const db = await new Promise<IDBDatabase>((res, rej) => {
    const r = idb.open(PINS_DB_NAME);
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  const get = (k: string) =>
    new Promise<{ iv: Uint8Array; ct: ArrayBuffer } | undefined>((res) => {
      const g = db.transaction(PINS).objectStore(PINS).get(k);
      g.onsuccess = () => res(g.result as { iv: Uint8Array; ct: ArrayBuffer } | undefined);
    });
  const put = (k: string, v: unknown) =>
    new Promise<void>((res) => {
      const tx = db.transaction(PINS, 'readwrite');
      tx.objectStore(PINS).put(v, k);
      tx.oncomplete = () => res();
    });
  const stored = (await get(BUYER_PAYOUT))!;
  const aadText = `x2f-payout-pins/v1\0${PINS}\0${BUYER_PAYOUT}`;
  const key = await real.importKey('raw', keyBytes, { name: 'AES-GCM' }, false, ['decrypt']);
  const plain = new TextDecoder().decode(await real.decrypt({ name: 'AES-GCM', iv: new Uint8Array(stored.iv), additionalData: utf8(aadText) }, key, stored.ct));
  // A record copied under another address does not open there: the address is bound in.
  await put(SOMEONE_ELSE, stored);
  const copiedIsPin = await pins.isPinned(SOMEONE_ELSE);
  if (!(await pins.isPinned(BUYER_PAYOUT)) || copiedIsPin) throw new Error('crypto-vectors: payout pin binding');
  db.close();

  const addresses: Array<{ input: string; description: string }> = [
    { input: BUYER_PAYOUT, description: 'An address as typed.' },
    { input: '', description: 'Empty.' },
    { input: ` ${BUYER_PAYOUT}`, description: 'Leading space (the app pins only trimmed text; pinTypedPayout trims first).' },
    { input: `${BUYER_PAYOUT}\n`, description: 'Trailing newline.' },
    { input: '4'.repeat(256), description: '256 characters: the longest pinned.' },
    { input: '4'.repeat(257), description: '257 characters: too long.' },
  ];
  const pinnable = [];
  for (const a of addresses) {
    let accepted = true;
    try {
      await openPayoutPins({ indexedDB: new IDBFactory(), crypto: fixedCrypto, now: () => pinnedAt }).pin(a.input);
    } catch (e) {
      if (!(e instanceof Error) || e.message !== 'bad-address') throw e;
      accepted = false;
    }
    pinnable.push({ ...a, accepted });
  }
  return {
    description:
      "Payout pins are LOCAL to the device and carry no cross-platform bytes: there is no pin hash. A buyer's payout address is 'pinned' when this device stored it (a wallet added here, or the user confirmed it once); cosignPolicy then treats the payout as pinned only when the attested buyer payout equals the device's own pinned address EXACTLY (policy.ts: `payoutPinned = c.own.payout === c.signedTerms.payout`, plain string equality, no case or whitespace folding). On the web each pin is a JSON record {address,label,pinnedAt} sealed with AES-256-GCM under a non-extractable key kept in IndexedDB, with additional data UTF-8 \"x2f-payout-pins/v1\\0pins\\0\" + address, so a record copied under another address does not open. A native client may store pins its own way (Android Keystore); `record` shows the web's exact layout with a FIXED test key and IV for reference, and `pinnable` the address rule (non-empty, at most 256 UTF-16 units, no leading/trailing whitespace).",
    source: ['apps/web/src/escrow/payoutPins.ts:openPayoutPins (pin, isPinned)', 'apps/web/src/escrow/policy.ts:check (payoutPinned)', 'apps/web/src/escrow/runtime.ts (own.payout only from a pinned address)'],
    record: {
      address: BUYER_PAYOUT,
      label: 'Cake',
      pinnedAt,
      plaintext: plain,
      aesKeyHex: hex(keyBytes),
      ivHex: hex(new Uint8Array(stored.iv)),
      aadText,
      aadHex: hex(utf8(aadText)),
      ciphertextWithTagHex: hex(new Uint8Array(stored.ct)),
      copiedUnderAnotherAddressIsPinned: copiedIsPin,
    },
    pinnable,
  };
}

// ---------------------------------------------------------------------------------------------

const NOT_VECTORISED = [
  { what: 'Chat protocol (envelopes v1/v2/v3, chat key records, private-lane records, grants, accepted grants, dispute notices, moderator countersigns)', source: 'packages/protocol/src/chatV2.ts and siblings; apps/web/src/chat/engine.ts, chatCrypto.ts', why: 'Sealing draws its nonces and sealed-box ephemeral keys from libsodium randombytes inside the functions, so the real code path cannot be made deterministic without an injectable RNG. The Ed25519 statements inside (domain + canonical JSON, as here) can be vectorised in a follow-up once the randomness is injectable.' },
  { what: 'OMEMO / Jabber alerts', source: 'packages/omemo', why: 'A separate XMPP stack (libsignal sessions); stateful and randomised, out of scope for byte vectors.' },
  { what: 'Portable reputation record and PGP login challenge', source: 'apps/web/src/screens/profile/verifyRecord.ts, packages/auth-client', why: 'OpenPGP cleartext signatures (signature creation time, salted v6 signatures) by the server\'s PGP key; a native client should use an OpenPGP library and its own test key, not byte vectors from here. The checks the web adds are text rules: the pinned primary fingerprint, the purpose@x2f=reputation-record-v1 notation on every signature, and the first line "X2F portable reputation record v1".' },
  { what: 'Escrow key backup', source: 'apps/web/src/escrow/backup.ts', why: 'OpenPGP encryption to the user\'s own key (randomised session keys); the ledger digest is SHA-256 over the app\'s own record encoding, which is device-local.' },
  { what: 'Monero multisig, tx proofs and wallet addresses', source: 'packages/escrow (monero-ts)', why: 'Done by monero-ts/wallet2 itself; a native client must use the same Monero library, not reimplement it. The addresses in these vectors are placeholders, not Monero addresses.' },
  { what: 'Session proof signature bytes', source: 'apps/web/src/session/deviceKey.ts', why: 'ECDSA P-256 is randomised (WebCrypto and Android Keystore alike), so only verification and DER/P1363 conversion can be vectorised (done above).' },
  { what: 'Device-local encrypted stores (escrow store, chat store, payout pins)', source: 'apps/web/src/escrow/store.ts, apps/web/src/chat/store.ts, apps/web/src/escrow/payoutPins.ts', why: 'AES-GCM under non-extractable per-device keys with random IVs; never leave the device, so a native client need not match them (payout pins documented above for reference).' },
  { what: 'Server-only secrets: the proof-challenge HMAC, moderation internal API MAC, internal request signatures', source: 'apps/api/src/auth/deviceBound.ts:newChallenge, packages/trade/src/internalAuth.ts', why: 'Never computed or checked by a client.' },
  { what: 'Lien and recovery-address statements', source: 'packages/trade/src/lienStatement.ts', why: 'Signed by moderation and checked by the API and moderation; the web app does not verify them today.' },
  { what: 'cosignPolicy, payoutsFor and the trade machine', source: 'apps/web/src/escrow/policy.ts, packages/trade/src/payouts.ts', why: 'Logic, not cryptography (skipped as asked); the ruling vectors give the payout set as input.' },
];

/** The whole document; `previous` (the committed file, or null) supplies the kept ECDSA signatures. */
export async function buildVectors(previous: unknown = null): Promise<Record<string, unknown>> {
  await sodium.ready;
  const mod = identityFrom('moderation-signing-key');
  const wrongMod = identityFrom('not-the-moderation-key');
  const buyer = identityFrom('buyer-trade-identity');
  const seller = identityFrom('seller-trade-identity');
  const modParty = identityFrom('moderator-trade-identity');
  return {
    about: {
      title: 'X2F cross-platform crypto test vectors',
      warning: 'TEST KEYS ONLY. Every key below is SHA-256 of a public label; none is or may become a real key. Addresses are placeholders, not Monero addresses.',
      generatedBy: 'tools/android-crypto-vectors.ts (npm run crypto-vectors; --check to verify). Re-verified by tools/test/android-crypto-vectors.test.ts with the apps\' own verify functions.',
      conventions: [
        'Byte strings are lower-case hex unless a field says base64url (RFC 4648 section 5, no padding).',
        'Text that is signed or hashed is UTF-8; "\\u0000" in a JSON string is the NUL byte (0x00) that separates a domain from its payload.',
        'Ed25519 is libsodium crypto_sign_detached / crypto_sign_verify_detached (RFC 8032 pure Ed25519); a libsodium secret key is seed || public key (64 bytes). X25519 keys are libsodium crypto_sign_ed25519_pk_to_curve25519 / sk_to_curve25519 of the Ed25519 keys.',
        'A verdict is {"ok": true} or {"ok": false, "reason": <the app\'s refusal code>}; a native verifier must give the same reason, checked in the same order.',
      ],
    },
    keys: {
      moderationSigning: keyJson(mod),
      notTheModerationKey: keyJson(wrongMod),
      buyerTradeIdentity: keyJson(buyer),
      sellerTradeIdentity: keyJson(seller),
      moderatorTradeIdentity: keyJson(modParty),
    },
    canonicalJson: canonicalJsonSection(),
    tradeCode: tradeCodeSection(),
    channels: await channelsSection(),
    identityProof: await identityProofs(buyer, seller),
    rulingStatement: await rulingSection(mod, wrongMod),
    afterRefundStatement: await afterRefundSection(mod, wrongMod),
    settledStatement: await settledSection(mod, wrongMod),
    attestation: await attestationSection(mod, wrongMod, buyer, seller, modParty),
    activityLog: await activityLogSection(),
    sessionProof: await sessionProofSection(previous),
    payoutPins: await payoutPinsSection(),
    notVectorised: NOT_VECTORISED,
  };
}

export const render = (v: unknown): string => `${JSON.stringify(v, null, 2)}\n`;

async function readCommitted(): Promise<unknown> {
  try {
    return JSON.parse(await readFile(VECTORS_PATH, 'utf8')) as unknown;
  } catch {
    return null;
  }
}

async function main(): Promise<void> {
  const committed = await readCommitted();
  const text = render(await buildVectors(committed));
  if (process.argv.includes('--check')) {
    if (committed === null || render(committed) !== text) {
      console.error('crypto-vectors: docs/android-crypto-vectors.json is out of date; run npm run crypto-vectors');
      process.exit(1);
    }
    console.log('crypto-vectors: up to date');
  } else {
    await writeFile(VECTORS_PATH, text);
    console.log(`crypto-vectors: wrote ${VECTORS_PATH}`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((e: unknown) => {
    console.error(e);
    process.exit(1);
  });
}
