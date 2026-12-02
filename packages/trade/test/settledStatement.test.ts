// Settled-without-device proof, phase 1 (lead call: option C, hybrid): the moderation service's
// signed statement of the sweep that settled a trade's escrow (trade, escrow address, kind, tx hash
// and tx key). A device that took no part verifies it against the pinned key and its own trade and
// escrow before it checks the tx on its own daemon. Each test is an attack: a forgery, another
// statement's signature, a statement replayed from another trade or escrow, a tampered field.
import { canonicalJson } from '@x2f/protocol';
import sodium from 'libsodium-wrappers';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  afterRefundStatementBytes,
  isSettledStatement,
  rulingStatementBytes,
  settledStatementBytes,
  settledStatementValid,
  signRulingStatement,
  signSettledStatement,
  verifySettledStatement,
  type AfterRefundStatement,
  type SettledStatement,
} from '../src/index.js';

const TRADE = 'AB12-CD34-EF56-GH78';
const OTHER = 'ZZ12-CD34-EF56-GH78';
const ESCROW = '5'.padEnd(95, 'E');
const TX = 'a'.repeat(64);
const KEY = '0'.repeat(62) + '01';

let mod: { publicKey: Uint8Array; privateKey: Uint8Array };
let modPublic: string;
beforeAll(async () => {
  await sodium.ready;
  mod = sodium.crypto_sign_keypair();
  modPublic = sodium.to_hex(mod.publicKey);
});

const statement = (o: Partial<SettledStatement> = {}): SettledStatement => ({ v: 1, trade: TRADE, escrowAddress: ESCROW, kind: 'buyer-cancel', txHash: TX, txKey: KEY, ...o });
const want = { trade: TRADE, escrowAddress: ESCROW };

describe('the settled statement (settled-without-device, phase 1)', () => {
  it('round trip: signs over a domain-separated canonical encoding and verifies for its own trade and escrow, every kind', async () => {
    for (const kind of ['release', 'mutual-cancel', 'buyer-cancel', 'auto-refund', 'lapse-refund', 'dispute-buyer', 'dispute-seller'] as const) {
      const s = statement({ kind });
      const sig = await signSettledStatement(s, mod.privateKey);
      expect(isSettledStatement(s)).toBe(true);
      expect(settledStatementValid(s, sig, modPublic, want)).toEqual({ ok: true, statement: s });
      expect(await verifySettledStatement(s, sig, modPublic, { ...want, kinds: [kind] })).toEqual({ ok: true, statement: s });
    }
    const s = statement();
    expect(new TextDecoder().decode(settledStatementBytes(s)).startsWith('x2f/settled-statement/v1\0')).toBe(true);
    // Deterministic: the same sweep signed again (a restart) is byte-for-byte the same signature.
    expect(await signSettledStatement(statement(), mod.privateKey)).toBe(await signSettledStatement(s, mod.privateKey));
    // A key with additional keys (a subaddress payout) is a key.
    const extra = statement({ txKey: KEY + 'b'.repeat(64) });
    expect(settledStatementValid(extra, await signSettledStatement(extra, mod.privateKey), modPublic, want).ok).toBe(true);
  });

  it('a forgery: another key, or any field changed after signing, is refused as bad-signature', async () => {
    const s = statement();
    const forger = sodium.crypto_sign_keypair();
    expect(settledStatementValid(s, await signSettledStatement(s, forger.privateKey), modPublic, want)).toEqual({ ok: false, reason: 'bad-signature' });
    const sig = await signSettledStatement(s, mod.privateKey);
    for (const tampered of [
      { ...s, txHash: 'b'.repeat(64) },
      { ...s, txKey: '0'.repeat(62) + '02' },
      { ...s, kind: 'release' as const },
      { ...s, escrowAddress: '5'.padEnd(95, 'X') },
      { ...s, trade: OTHER },
    ]) {
      expect(settledStatementValid(tampered, sig, modPublic, { trade: tampered.trade, escrowAddress: tampered.escrowAddress })).toEqual({ ok: false, reason: 'bad-signature' });
    }
    // A flipped signature byte, a short one, and a bad moderation key.
    const flipped = (sig[0] === 'a' ? 'b' : 'a') + sig.slice(1);
    expect(settledStatementValid(s, flipped, modPublic, want)).toEqual({ ok: false, reason: 'bad-signature' });
    expect(settledStatementValid(s, sig.slice(2), modPublic, want)).toEqual({ ok: false, reason: 'bad-signature' });
    expect(settledStatementValid(s, sig, 'zz', want)).toEqual({ ok: false, reason: 'bad-signature' });
  });

  it('another statement signed by the same key never passes for it (domain separation), nor it for them', async () => {
    const s = statement();
    const body = canonicalJson(s);
    expect(new TextDecoder().decode(settledStatementBytes(s))).toBe(`x2f/settled-statement/v1\0${body}`);
    for (const domain of ['x2f/ruling-statement/v1\0', 'x2f/ruling-statement-after-refund/v1\0', 'x2f/attestation/v1\0', '']) {
      const sig = sodium.to_hex(sodium.crypto_sign_detached(new TextEncoder().encode(domain + body), mod.privateKey));
      expect(settledStatementValid(s, sig, modPublic, want)).toEqual({ ok: false, reason: 'bad-signature' });
    }
    // The settled statement's signature over its bytes is not a ruling statement's.
    const ruling = {
      v: 1 as const, trade: TRADE, escrowAddress: ESCROW, round: 1 as const, rulingId: 'r', outcome: 'release-to-buyer' as const, winner: 'buyer' as const,
      payouts: [{ address: '4'.padEnd(95, 'B'), amountAtomic: '1' }], issuedAt: '2026-12-02T00:00:00.000Z',
    };
    const settledSig = await signSettledStatement(s, mod.privateKey);
    expect(sodium.crypto_sign_verify_detached(sodium.from_hex(settledSig), rulingStatementBytes(ruling), mod.publicKey)).toBe(false);
    expect(settledSig).not.toBe(await signRulingStatement(ruling, mod.privateKey));
    const ar: AfterRefundStatement = { v: 1, kind: 'after-refund', trade: TRADE, round: 1, rulingId: 'r', outcome: 'no-action', amountAtomic: '1', buyerPayout: 'x', issuedAt: 'now' };
    expect(sodium.crypto_sign_verify_detached(sodium.from_hex(settledSig), afterRefundStatementBytes(ar), mod.publicKey)).toBe(false);
  });

  it('malformed statements are bad-signature, and signing one throws', async () => {
    const s = statement();
    const sig = await signSettledStatement(s, mod.privateKey);
    for (const bad of [
      null, 'x', 42, [], { ...s, extra: 1 }, { ...s, v: 2 }, { ...s, kind: 'ruling' }, { ...s, txHash: 'A'.repeat(64) }, { ...s, txHash: 'a'.repeat(63) },
      { ...s, txKey: '' }, { ...s, txKey: 'a'.repeat(65) }, { ...s, txKey: 'a'.repeat(64 * 18) }, { ...s, trade: '' }, { ...s, escrowAddress: 'x'.repeat(257) },
      (({ txKey: _k, ...rest }) => rest)(s),
    ]) {
      expect(isSettledStatement(bad)).toBe(false);
      expect(settledStatementValid(bad, sig, modPublic, want)).toEqual({ ok: false, reason: 'bad-signature' });
    }
    await expect(signSettledStatement({ ...s, txKey: '' }, mod.privateKey)).rejects.toThrow(TypeError);
  });

  it('a statement replayed from another trade or escrow is refused, though validly signed; and a kind this side does not accept', async () => {
    const other = statement({ trade: OTHER });
    expect(settledStatementValid(other, await signSettledStatement(other, mod.privateKey), modPublic, want)).toEqual({ ok: false, reason: 'wrong-trade' });
    const otherEscrow = statement({ escrowAddress: '5'.padEnd(95, 'X') });
    expect(settledStatementValid(otherEscrow, await signSettledStatement(otherEscrow, mod.privateKey), modPublic, want)).toEqual({ ok: false, reason: 'wrong-escrow' });
    const s = statement();
    const sig = await signSettledStatement(s, mod.privateKey);
    expect(settledStatementValid(s, sig, modPublic, { ...want, escrowAddress: '' })).toEqual({ ok: false, reason: 'wrong-escrow' });
    expect(settledStatementValid(s, sig, modPublic, { ...want, kinds: ['auto-refund', 'lapse-refund'] })).toEqual({ ok: false, reason: 'wrong-kind' });
    expect(settledStatementValid(s, sig, modPublic, { ...want, kinds: [] })).toEqual({ ok: false, reason: 'wrong-kind' });
    // The trade code is compared normalised, as everywhere.
    expect(settledStatementValid(s, sig, modPublic, { ...want, trade: TRADE.toLowerCase() }).ok).toBe(true);
  });
});
