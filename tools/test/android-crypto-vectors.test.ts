// The cross-platform crypto vectors (docs/android-crypto-vectors.json, tools/android-crypto-vectors.ts):
// the committed file is what the code produces now, and every vector re-verifies with the apps' own
// verify functions, each tampered one failing with the reason the web app gives.
import { createPublicKey, verify as nodeVerify, webcrypto } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { normalizeTradeCode } from '@x2f/core';
import { chainHash, verifyChain, type ChainReader, type ChainRow } from '@x2f/logchain';
import { canonicalJson } from '@x2f/protocol';
import {
  afterRefundStatementBytes,
  afterRefundStatementValid,
  attestationBytes,
  channelFor,
  chatIdentityProofBytes,
  chatIdentityProofValid,
  identityProofValid,
  rulingStatementBytes,
  rulingStatementValid,
  settledStatementBytes,
  settledStatementValid,
  type AfterRefundStatement,
  type Attestation,
  type ChannelKind,
  type RulingStatement,
  type SettledStatement,
  type SettledStatementExpect,
} from '@x2f/trade';
import { IDBFactory } from 'fake-indexeddb';
import sodium from 'libsodium-wrappers';
import { beforeAll, describe, expect, it } from 'vitest';
import { proofSignatureValid } from '../../apps/api/src/auth/deviceBound.js';
import { openPayoutPins } from '../../apps/web/src/escrow/payoutPins.js';
import { proofMessage } from '../../apps/web/src/session/deviceKey.js';
import { attestationVerdict, buildVectors, derToP1363, p1363ToDer, render, VECTORS_PATH } from '../android-crypto-vectors.js';

let v: any;
const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex');
const unhex = (h: string): Uint8Array => new Uint8Array(Buffer.from(h, 'hex'));
type Verdict = { ok: true } | { ok: false; reason: string };
const verdictOf = (r: { ok: true } | { ok: false; reason: string }): Verdict => (r.ok ? { ok: true } : { ok: false, reason: r.reason });

beforeAll(async () => {
  await sodium.ready;
  v = JSON.parse(await readFile(VECTORS_PATH, 'utf8'));
});

describe('docs/android-crypto-vectors.json', () => {
  it('is exactly what the generator produces from the code now (npm run crypto-vectors -- --check)', async () => {
    expect(render(await buildVectors(v))).toBe(render(v));
  });

  it('uses only test keys derived from public labels', () => {
    for (const k of Object.values(v.keys) as any[]) {
      expect(k.seedLabel).toMatch(/^x2f-android-crypto-vectors\/v1\//);
      const kp = sodium.crypto_sign_seed_keypair(unhex(k.seed));
      expect(hex(kp.publicKey)).toBe(k.ed25519Public);
      expect(hex(kp.privateKey)).toBe(k.libsodiumSecretKey);
      expect(hex(sodium.crypto_sign_ed25519_pk_to_curve25519(kp.publicKey))).toBe(k.x25519Public);
      expect(hex(sodium.crypto_sign_ed25519_sk_to_curve25519(kp.privateKey))).toBe(k.x25519Secret);
    }
  });
});

describe('encodings', () => {
  it('canonical JSON', () => {
    for (const c of v.canonicalJson.vectors) {
      expect(canonicalJson(c.input)).toBe(c.canonical);
      expect(hex(new TextEncoder().encode(c.canonical))).toBe(c.canonicalUtf8Hex);
    }
  });

  it('trade codes', () => {
    for (const c of v.tradeCode.vectors) expect(normalizeTradeCode(c.input)).toBe(c.normalized);
  });

  it('relay channels', async () => {
    for (const c of v.channels.vectors) expect(await channelFor(c.code, c.kind as ChannelKind)).toBe(c.channel);
  });
});

describe('identity proofs', () => {
  it('trade identity proofs verify (or not) as the API and moderation check them', async () => {
    for (const c of v.identityProof.trade.vectors) {
      expect(await identityProofValid(c.code, c.role, c.keys), c.name).toBe(c.valid);
      expect(c.valid, c.name).toBe(c.name.startsWith('valid'));
    }
  });

  it('chat identity proofs', async () => {
    for (const c of v.identityProof.chat.vectors) {
      expect(await chatIdentityProofValid(c.chat, c.role, c.keys), c.name).toBe(c.valid);
      expect(hex(chatIdentityProofBytes(c.chat, c.role, c.keys.signPublic, c.keys.boxPublic))).toBe(c.messageHex);
    }
  });
});

/** The raw Ed25519 check over the stated bytes, and the statement's own bytes. */
function rawSignature(section: any, bytesOf: (s: any) => Uint8Array): void {
  expect(hex(bytesOf(section.statement ?? section.attestation))).toBe(section.messageHex);
  const msg = unhex(section.messageHex);
  const pk = unhex(section.modSigningPublic);
  expect(sodium.crypto_sign_verify_detached(unhex(section.signature), msg, pk)).toBe(true);
  for (let i = 0; i < msg.length; i += Math.max(1, Math.floor(msg.length / 7))) {
    const bad = msg.slice();
    bad[i]! ^= 0x01;
    expect(sodium.crypto_sign_verify_detached(unhex(section.signature), bad, pk)).toBe(false);
  }
}

describe('signed statements: every vector re-verified with the app', () => {
  it('ruling statements (escrow runtime loadRuling and cosignPolicy)', () => {
    rawSignature(v.rulingStatement, (s) => rulingStatementBytes(s as RulingStatement));
    const reasons: Record<string, string> = {};
    for (const c of v.rulingStatement.cases) {
      const want = { ...c.want, ...(c.want.payouts ? { payouts: c.want.payouts.map((p: any) => ({ address: p.address, amountAtomic: BigInt(p.amountAtomic) })) } : {}) };
      expect(verdictOf(rulingStatementValid(c.statement, c.sig, c.modSigningPublic, want)), c.name).toEqual(c.verdict);
      reasons[c.name] = c.verdict.ok ? 'ok' : c.verdict.reason;
    }
    expect(reasons).toEqual({
      valid: 'ok',
      'valid-cosign': 'ok',
      'valid-unnormalised-trade': 'ok',
      'valid-round-2': 'ok',
      'valid-seller-wins': 'ok',
      'message-byte-flipped': 'bad-signature',
      'signature-byte-flipped': 'bad-signature',
      'wrong-pinned-key': 'bad-signature',
      'signed-by-wrong-key': 'bad-signature',
      'no-domain': 'bad-signature',
      'upper-case-signature-hex': 'bad-signature',
      'extra-key': 'bad-signature',
      'wrong-trade': 'wrong-trade',
      'wrong-escrow': 'wrong-escrow',
      'not-winner': 'not-winner',
      'wrong-payouts': 'wrong-payouts',
      'payouts-reordered': 'wrong-payouts',
    });
  });

  it('after-refund statements', () => {
    rawSignature(v.afterRefundStatement, (s) => afterRefundStatementBytes(s as AfterRefundStatement));
    const reasons: Record<string, string> = {};
    for (const c of v.afterRefundStatement.cases) {
      const got = afterRefundStatementValid(c.statement, c.sig, c.modSigningPublic, { ...c.want, amountAtomic: BigInt(c.want.amountAtomic) });
      expect(verdictOf(got), c.name).toEqual(c.verdict);
      reasons[c.name] = c.verdict.ok ? 'ok' : c.verdict.reason;
    }
    expect(reasons).toEqual({
      valid: 'ok',
      'message-byte-flipped': 'bad-signature',
      'wrong-pinned-key': 'bad-signature',
      'ruling-signature-reused': 'bad-signature',
      'wrong-trade': 'wrong-trade',
      'wrong-amount': 'wrong-amount',
      'wrong-address': 'wrong-address',
    });
  });

  it('settled statements', () => {
    rawSignature(v.settledStatement, (s) => settledStatementBytes(s as SettledStatement));
    const reasons: Record<string, string> = {};
    for (const c of v.settledStatement.cases) {
      expect(verdictOf(settledStatementValid(c.statement, c.sig, c.modSigningPublic, c.want as SettledStatementExpect)), c.name).toEqual(c.verdict);
      reasons[c.name] = c.verdict.ok ? 'ok' : c.verdict.reason;
    }
    expect(reasons).toEqual({
      valid: 'ok',
      'valid-no-kinds': 'ok',
      'message-changed': 'bad-signature',
      'signature-byte-flipped': 'bad-signature',
      'wrong-pinned-key': 'bad-signature',
      'wrong-trade': 'wrong-trade',
      'wrong-escrow': 'wrong-escrow',
      'wrong-kind': 'wrong-kind',
    });
  });

  it('trade attestations', async () => {
    rawSignature(v.attestation, (a) => attestationBytes(a as Attestation));
    const reasons: Record<string, string> = {};
    for (const c of v.attestation.cases) {
      expect(await attestationVerdict(c.attestation, c.sig, c.modSigningPublic, c.me), c.name).toEqual(c.verdict);
      reasons[c.name] = c.verdict.ok ? 'ok' : c.verdict.reason;
    }
    expect(reasons).toEqual({
      'valid-buyer': 'ok',
      'valid-seller': 'ok',
      'message-byte-flipped': 'bad-signature',
      'signature-byte-flipped': 'bad-signature',
      'wrong-pinned-key': 'bad-signature',
      'not-me': 'not-me',
      'wrong-trade': 'wrong-trade',
      'wrong-channel': 'wrong-channel',
      'wrong-terms-address': 'wrong-terms',
      'wrong-terms-deal': 'wrong-terms',
      'bad-time-future': 'bad-time',
      'bad-time-before-identity': 'bad-time',
    });
  });
});

describe('activity log hash chain', () => {
  const rowsOf = (rs: any[]): ChainRow[] =>
    rs.map((x) => ({ ...x.row, at: new Date(x.row.at), prevHash: x.prevHash === null ? null : Buffer.from(x.prevHash, 'hex'), hash: Buffer.from(x.hash, 'hex') }));
  const reader = (rs: ChainRow[]): ChainReader => ({
    row: async (id) => rs.find((r) => r.id === id) ?? null,
    after: async (id, limit) => rs.filter((r) => BigInt(r.id) > BigInt(id)).slice(0, limit),
  });

  it('each entry hashes as the API computes it, linked to the one before', () => {
    let prev: string | null = null;
    for (const e of v.activityLog.chain) {
      expect(e.prevHash).toBe(prev);
      const [row] = rowsOf([e]);
      expect(chainHash(row!.prevHash, row!).toString('hex')).toBe(e.hash);
      expect(Buffer.concat([row!.prevHash ?? Buffer.alloc(0), Buffer.from(e.hashedLine, 'utf8')]).toString('hex')).toBe(e.hashInputHex);
      prev = e.hash;
    }
  });

  it('verifyChain gives each tampered chain its stated result', async () => {
    const results: Record<string, unknown> = {};
    for (const t of v.activityLog.tampers) {
      const rows = rowsOf(t.rows === 'chain' ? v.activityLog.chain : t.rows);
      const got = await verifyChain(reader(rows), t.from);
      expect(got, t.name).toEqual(t.result);
      results[t.name] = got.ok ? 'ok' : got.brokenAt;
    }
    expect(results).toEqual({ intact: 'ok', 'from-checkpoint': 'ok', 'detail-edited': '1002', 'entry-removed': '1003', 'first-prev-not-null': '1001', 'checkpoint-mismatch': '1002' });
  });
});

describe('device-bound session proof', () => {
  it('the message is the web and API proofMessage', () => {
    const s = v.sessionProof;
    expect(proofMessage(s.origin, s.session, s.challenge)).toBe(s.message);
    expect(s.message.startsWith('x2f-session-proof-v2\n')).toBe(true);
    expect(hex(new TextEncoder().encode(s.message))).toBe(s.messageHex);
    expect(Buffer.from(s.key.sessionKeyHeader, 'base64url').toString('hex')).toBe(s.key.spkiDerHex);
  });

  it('each signature verifies in both encodings, and P1363 <-> DER converts both ways', () => {
    const s = v.sessionProof;
    const key = createPublicKey({ key: Buffer.from(s.key.spkiDerHex, 'hex'), format: 'der', type: 'spki' });
    for (const sig of s.signatures) {
      expect(sig.p1363Hex).toBe(sig.rHex + sig.sHex);
      expect(proofSignatureValid(Buffer.from(s.key.spkiDerHex, 'hex'), s.message, sig.p1363Base64url), sig.name).toBe(true);
      expect(nodeVerify('sha256', Buffer.from(s.message, 'utf8'), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig.p1363Hex, 'hex'))).toBe(true);
      // node's own DER verifier, independent of the generator's converter.
      expect(nodeVerify('sha256', Buffer.from(s.message, 'utf8'), { key, dsaEncoding: 'der' }, Buffer.from(sig.derHex, 'hex'))).toBe(true);
      expect(hex(p1363ToDer(unhex(sig.p1363Hex)))).toBe(sig.derHex);
      expect(hex(derToP1363(unhex(sig.derHex)))).toBe(sig.p1363Hex);
    }
    expect(s.signatures.map((x: any) => x.name)).toEqual(['plain', 'r-high-bit', 'r-leading-zero']);
    // The shapes they were picked for: r's DER INTEGER is 32, 33 and 31 bytes long.
    expect(s.signatures.map((x: any) => unhex(x.derHex)[3])).toEqual([32, 33, 31]);
  });

  it('the API accepts and refuses each case as stated', () => {
    const got: Record<string, boolean> = {};
    for (const c of v.sessionProof.cases) {
      const ok = proofSignatureValid(Buffer.from(c.boundKeySpkiHex, 'hex'), c.message, c.signature);
      expect(ok, c.name).toBe(c.valid);
      got[c.name] = ok;
    }
    expect(got).toEqual({
      valid: true,
      'wrong-origin': false,
      'wrong-session': false,
      'no-context-line': false,
      'signature-byte-flipped': false,
      'other-device-key': false,
      'der-sent': false,
      'high-s-accepted': true,
    });
  });
});

describe('payout pins', () => {
  it('the stored record opens only with its own address bound in', async () => {
    const r = v.payoutPins.record;
    const subtle = webcrypto.subtle;
    const key = await subtle.importKey('raw', unhex(r.aesKeyHex), { name: 'AES-GCM' }, false, ['decrypt']);
    const open = (aad: string) => subtle.decrypt({ name: 'AES-GCM', iv: unhex(r.ivHex), additionalData: new TextEncoder().encode(aad) }, key, unhex(r.ciphertextWithTagHex));
    expect(new TextDecoder().decode(await open(r.aadText))).toBe(r.plaintext);
    expect(JSON.parse(r.plaintext)).toEqual({ address: r.address, label: r.label, pinnedAt: r.pinnedAt });
    await expect(open(`x2f-payout-pins/v1\0pins\0${r.address}x`)).rejects.toThrow();
    expect(r.copiedUnderAnotherAddressIsPinned).toBe(false);
  });

  it('pins exactly the addresses the app pins', async () => {
    for (const p of v.payoutPins.pinnable) {
      const pins = openPayoutPins({ indexedDB: new IDBFactory() });
      const accepted = await pins.pin(p.input).then(
        () => true,
        () => false,
      );
      expect(accepted, JSON.stringify(p.input)).toBe(p.accepted);
      expect(await pins.isPinned(p.input)).toBe(p.accepted);
    }
  });
});
