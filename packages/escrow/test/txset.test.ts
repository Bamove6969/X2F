import { blake256 } from '@noble/hashes/blake1.js';
import { describe, expect, it } from 'vitest';
import { chacha20 } from '../src/txset/chacha20.js';
import { cnSlowHashV0 } from '../src/txset/cryptonight.js';
import { groestl256 } from '../src/txset/groestl.js';
import { jh256 } from '../src/txset/jh.js';
import {
  TxSetReadError,
  decryptMultisigTxSet,
  parseMultisigTxSet,
  paysChangeAddress,
  txSetKey,
  type PendingTxInfo,
} from '../src/txset/multisigTxSet.js';
import { skein512_256 } from '../src/txset/skein.js';
import { markChangeDestinations, type DescribedTx } from '../src/verify.js';
import { encrypted, plainSet, type Dest } from './txset-forge.js';
import { BLAKE, GROESTL, JH, SKEIN, SLOW } from './txset-vectors.js';

const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex');
const bytes = (h: string): Uint8Array => Uint8Array.from(Buffer.from(h, 'hex'));

describe("CryptoNight v0 and its parts match Monero's own test vectors", () => {
  for (const [name, f, vectors] of [
    ['BLAKE-256', blake256, BLAKE],
    ['Grøstl-256', groestl256, GROESTL],
    ['JH-256', jh256, JH],
    ['Skein-512-256', skein512_256, SKEIN],
  ] as const) {
    it(name, () => {
      for (const [want, input] of vectors) expect(hex(f(bytes(input))), `${input.length / 2} bytes`).toBe(want);
    });
  }

  it('cn_slow_hash variant 0 (tests-slow.txt)', () => {
    for (const [want, input] of SLOW) expect(hex(cnSlowHashV0(bytes(input)))).toBe(want);
  });

  it('ChaCha20 with an 8-byte IV (the original construction) gives the known keystream', () => {
    const ks = chacha20(new Uint8Array(64), new Uint8Array(32), new Uint8Array(8));
    expect(hex(ks)).toBe(
      '76b8e0ada0f13d90405d6ae55386bd28bdd219b8a08ded1aa836efcc8b770dc7da41597c5157488d7724e03fb8d84a376a43b8f41518a11cc387b669b2ee6586',
    );
  });
});

const BUYER: Dest = { amount: 1_237_000_000_000n, spend: 0xb1, view: 0xb2 };
const FEE: Dest = { amount: 12_500_000_000n, spend: 0xf1, view: 0xf2 };
const INPUT = BUYER.amount + FEE.amount + 30_000_000n;
const KEY = new Uint8Array(32).fill(7);

function read(o: Parameters<typeof plainSet>[0]): PendingTxInfo {
  const info = parseMultisigTxSet(decryptMultisigTxSet(encrypted(plainSet(o), KEY), KEY));
  expect(info).toHaveLength(1);
  return info[0]!;
}

describe('reading a multisig tx set (review B1: describe hides 0-amount change)', () => {
  it('reads the change destinations, the outputs and the input sum of an honest set', () => {
    const info = read({ input: INPUT, outs: [BUYER, FEE] });
    expect(info.splittedDsts.map((d) => d.amount)).toEqual([BUYER.amount, FEE.amount]);
    expect(info.splittedDsts[0]!.spendKey).toBe('b1'.repeat(32));
    expect(info.splittedDsts[0]!.viewKey).toBe('b2'.repeat(32));
    expect(info.constructionChange.spendKey).toBe('00'.repeat(32));
    expect(info.inputSum).toBe(INPUT);
    expect(info.outputCount).toBe(2);
    expect(info.unlockTime).toBe(0n);
    expect(paysChangeAddress(info)).toBe(false);
  });

  it("flags a set whose construction change address is a payee's (amount 0)", () => {
    expect(paysChangeAddress(read({ input: INPUT, outs: [BUYER, FEE], constructionChange: { ...BUYER, amount: 0n } }))).toBe(true);
  });

  it("flags a set whose pending_tx change address is a payee's", () => {
    expect(paysChangeAddress(read({ input: INPUT, outs: [BUYER, FEE], change: { ...FEE, amount: 0n } }))).toBe(true);
  });

  it('flags a change address that shares only the spend key or only the view key with a payee', () => {
    expect(paysChangeAddress(read({ input: INPUT, outs: [BUYER, FEE], constructionChange: { amount: 0n, spend: BUYER.spend, view: 0x99 } }))).toBe(true);
    expect(paysChangeAddress(read({ input: INPUT, outs: [BUYER, FEE], constructionChange: { amount: 0n, spend: 0x99, view: BUYER.view } }))).toBe(true);
  });

  it("does not flag wallet2's dummy 0-amount change output to a random address (a one-payout sweep)", () => {
    const dummy: Dest = { amount: 0n, spend: 0x55, view: 0x56 };
    const info = read({ input: INPUT, outs: [{ ...BUYER, amount: INPUT - 30_000_000n }, dummy], constructionChange: dummy, change: dummy });
    expect(paysChangeAddress(info)).toBe(false);
  });

  it('refuses a set that is not one: wrong magic, truncated, or decrypted with another key', () => {
    const good = encrypted(plainSet({ input: INPUT, outs: [BUYER, FEE] }), KEY);
    expect(() => decryptMultisigTxSet('00' + good.slice(2), KEY)).toThrow(TxSetReadError);
    expect(() => decryptMultisigTxSet(good.slice(0, 40), KEY)).toThrow(TxSetReadError);
    expect(() => decryptMultisigTxSet('zz', KEY)).toThrow(TxSetReadError);
    const plain = plainSet({ input: INPUT, outs: [BUYER, FEE] });
    expect(() => parseMultisigTxSet(plain.subarray(0, plain.length - 200))).toThrow(TxSetReadError);
    expect(() => parseMultisigTxSet(decryptMultisigTxSet(good, new Uint8Array(32).fill(8)))).toThrow(TxSetReadError);
  });

  it('derives the key from the view secret key with CryptoNight and round-trips', () => {
    const key = txSetKey('0a'.repeat(32));
    expect(key).toEqual(cnSlowHashV0(new Uint8Array(32).fill(0x0a)));
    const info = parseMultisigTxSet(decryptMultisigTxSet(encrypted(plainSet({ input: INPUT, outs: [BUYER, FEE] }), key), key));
    expect(paysChangeAddress(info[0]!)).toBe(false);
  });
});

describe('markChangeDestinations', () => {
  const described = (): DescribedTx => ({
    fee: 30_000_000n,
    unlockTime: 0n,
    changeAmount: 0n,
    inputSum: INPUT,
    outputSum: BUYER.amount + FEE.amount,
    destinations: [],
    paysChangeAddress: undefined,
  });

  it('marks each described tx from its pending_tx', () => {
    expect(markChangeDestinations([described()], [read({ input: INPUT, outs: [BUYER, FEE] })])[0]!.paysChangeAddress).toBe(false);
    const forged = read({ input: INPUT, outs: [BUYER, FEE], constructionChange: { ...BUYER, amount: 0n } });
    expect(markChangeDestinations([described()], [forged])[0]!.paysChangeAddress).toBe(true);
  });

  it('leaves it unknown (refused) when the set could not be read or does not match the description', () => {
    const info = read({ input: INPUT, outs: [BUYER, FEE] });
    expect(markChangeDestinations([described()], null)[0]!.paysChangeAddress).toBeUndefined();
    expect(markChangeDestinations([described(), described()], [info])[0]!.paysChangeAddress).toBeUndefined();
    expect(markChangeDestinations([{ ...described(), inputSum: INPUT + 1n }], [info])[0]!.paysChangeAddress).toBeUndefined();
    expect(markChangeDestinations([{ ...described(), outputSum: 1n }], [info])[0]!.paysChangeAddress).toBeUndefined();
    expect(markChangeDestinations([{ ...described(), unlockTime: 5n }], [info])[0]!.paysChangeAddress).toBeUndefined();
  });
});
