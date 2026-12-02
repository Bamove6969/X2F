import { normalizeTradeCode } from '@x2f/core';
import { canonicalJson } from '@x2f/protocol';
import sodium from 'libsodium-wrappers';
import { isRulingKind, SETTLE_KINDS, type RulingKind, type SettleKind } from './payouts.js';

/**
 * Settled-without-device proof, phase 1 (lead call: option C, hybrid; docs/coordination.md, the
 * Task 12 `afterClose` TODO): the moderation service's signed statement that a sweep it counted
 * settled this trade's escrow. A trader's device that took no part in the settlement (the seller in
 * a buyer cancel; a buyer that never tapped "I've paid" in an auto or lapse refund; the other
 * trader's co-sign of a ruling's payout) reads it from the API after the close, verifies it here
 * against the pinned moderation key, its own trade and the escrow address its own party derived,
 * and then checks the tx itself on its own daemon with `txKey` (monero `check_tx_key`, the payout
 * to itself), so the API's closed kind is never enough (phase 2, the device side).
 *
 * The moderation process signs it only for a sweep its watcher counted: one its own party signed
 * (the co-signer of a buyer cancel or an auto-refund, whose wallet stores the key; the builder of a
 * ruling's payout, which keeps `buildRelease`'s key), or one a trade party's `spend.info` key proved
 * (`proveSweep`, a seller–buyer settlement). `kind` is the kind it counted the sweep for.
 *
 * No time in it: the same sweep always gives the same statement (and, Ed25519 being deterministic,
 * the same signature), so a restart that signs it again never conflicts with the first.
 * Canonical JSON in its own domain `x2f/settled-statement/v1\0`, so no other statement (ruling,
 * after-refund, attestation, lien) can pass for it, nor it for them.
 */
export interface SettledStatement {
  v: 1;
  trade: string;
  escrowAddress: string;
  kind: SettleKind | RulingKind;
  /** The sweep tx (64 lower-case hex). */
  txHash: string;
  /** Its secret tx key, additional keys appended (64 lower-case hex each, 1 to 17 of them). */
  txKey: string;
}

/**
 * Settled-without-device proof, phase 2 (the device side): a trade whose moderator-signed attestation
 * was issued at or after this time settled after the sending side (phase 1: the moderation service
 * signs, the API stores and serves) was in production, so a settled statement is due for it whatever
 * the API says. A device then never treats it as a trade from before the statement (no statement will
 * ever come, so the API's closed kind decides): only the API's own `settledStatementExpected` can add
 * the expectation for an older trade, and nothing the API says removes it from a newer one.
 *
 * Why the attestation's `issuedAt`: the moderation key is the root of trust (the API is honest but may
 * be compromised), and the attestation is signed by it and checked on the device against its own
 * clock (never in the device's future, never before this device made its trade identity). It must be
 * no earlier than when phase 1 was live in production: too early, and a trade attested before then
 * but closed with no statement shows escrow-failed; later only narrows the device's own expectation
 * (the API's field still carries every trade it settled after migration 970).
 */
export const SETTLED_STATEMENT_REQUIRED_FROM = '2026-12-16T00:00:00.000Z';

/** Why a statement is not one to rely on. Every malformed input is `bad-signature`. */
export type SettledStatementRefusal = 'bad-signature' | 'wrong-trade' | 'wrong-escrow' | 'wrong-kind';
export type SettledStatementCheck = { ok: true; statement: SettledStatement } | { ok: false; reason: SettledStatementRefusal };

/** What the verifying side knows itself: never taken from the statement or the API. */
export interface SettledStatementExpect {
  trade: string;
  escrowAddress: string;
  /** The kinds this side accepts, when given (`wrong-kind` otherwise). */
  kinds?: ReadonlyArray<SettleKind | RulingKind>;
}

const DOMAIN = 'x2f/settled-statement/v1\0';
const KEYS = ['v', 'trade', 'escrowAddress', 'kind', 'txHash', 'txKey'] as const;
const TX_HASH = /^[0-9a-f]{64}$/;
/** As @x2f/escrow's TX_KEY: the tx key, then any additional keys (a subaddress payout). */
const TX_KEY = /^(?:[0-9a-f]{64}){1,17}$/;
const HEX_KEY = /^[0-9a-f]{64}$/;
const HEX_SIG = /^[0-9a-f]{128}$/;
const MAX_ADDRESS = 256;

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const exactKeys = (o: Record<string, unknown>, keys: readonly string[]): boolean => {
  const own = Object.keys(o);
  return own.length === keys.length && keys.every((k) => own.includes(k));
};
const shortString = (x: unknown, max: number): x is string => typeof x === 'string' && x.length > 0 && x.length <= max;

/** A settle kind or a ruling kind. */
export const isSettledKind = (k: unknown): k is SettleKind | RulingKind => (SETTLE_KINDS as readonly unknown[]).includes(k) || isRulingKind(k);

/** Exactly the `SettledStatement` shape. */
export function isSettledStatement(x: unknown): x is SettledStatement {
  if (!isRecord(x) || !exactKeys(x, KEYS)) return false;
  if (x.v !== 1 || !isSettledKind(x.kind)) return false;
  if (!shortString(x.trade, 32) || !shortString(x.escrowAddress, MAX_ADDRESS)) return false;
  return typeof x.txHash === 'string' && TX_HASH.test(x.txHash) && typeof x.txKey === 'string' && TX_KEY.test(x.txKey);
}

/** The bytes the moderation key signs: the domain, then canonical JSON of the whole statement. */
export function settledStatementBytes(s: SettledStatement): Uint8Array {
  return new TextEncoder().encode(DOMAIN + canonicalJson(s));
}

/** The moderation service's signature (hex) over `settledStatementBytes`. */
export async function signSettledStatement(s: SettledStatement, signingSecret: Uint8Array): Promise<string> {
  await sodium.ready;
  if (!isSettledStatement(s)) throw new TypeError('settled statement: not a well-formed statement');
  return sodium.to_hex(sodium.crypto_sign_detached(settledStatementBytes(s), signingSecret));
}

/**
 * Synchronous check (libsodium must be ready; before that every statement is `bad-signature`, so it
 * fails closed). In order: the shape and the signature under `modSigningPublic` (`bad-signature`);
 * the trade (`wrong-trade`) and the escrow address (`wrong-escrow`) this side knows; the kind, when
 * `want.kinds` is given (`wrong-kind`). Never throws. A statement that passes says only what the
 * moderation service saw: the device still proves the tx on its own daemon with `txKey`.
 */
export function settledStatementValid(s: unknown, sig: unknown, modSigningPublic: string, want: SettledStatementExpect): SettledStatementCheck {
  try {
    if (!isSettledStatement(s) || typeof sig !== 'string' || !HEX_SIG.test(sig) || typeof modSigningPublic !== 'string' || !HEX_KEY.test(modSigningPublic)) {
      return { ok: false, reason: 'bad-signature' };
    }
    if (!sodium.crypto_sign_verify_detached(sodium.from_hex(sig), settledStatementBytes(s), sodium.from_hex(modSigningPublic))) return { ok: false, reason: 'bad-signature' };
    const trade = normalizeTradeCode(s.trade);
    const expected = typeof want.trade === 'string' ? normalizeTradeCode(want.trade) : null;
    if (trade === null || expected === null || trade !== expected) return { ok: false, reason: 'wrong-trade' };
    if (typeof want.escrowAddress !== 'string' || want.escrowAddress === '' || s.escrowAddress !== want.escrowAddress) return { ok: false, reason: 'wrong-escrow' };
    if (want.kinds !== undefined && !(Array.isArray(want.kinds) && want.kinds.includes(s.kind))) return { ok: false, reason: 'wrong-kind' };
    return { ok: true, statement: s };
  } catch {
    return { ok: false, reason: 'bad-signature' };
  }
}

/** `settledStatementValid` once libsodium is ready. */
export async function verifySettledStatement(s: unknown, sig: unknown, modSigningPublic: string, want: SettledStatementExpect): Promise<SettledStatementCheck> {
  await sodium.ready;
  return settledStatementValid(s, sig, modSigningPublic, want);
}
