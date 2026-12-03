// Owed fees (Revision 2026-10-29c, R41; feeOwed.ts): a dispute loser with nothing in the escrow owes
// the 1% from their next completed trades. Owner 2 Dec 2026: a share of each trade (50% for the debt's
// first 7 days, 75% after) until repaid. Lead defaults: liens first; the buyer's within its proceeds less
// what the payout keeps; the seller's funded on top; collected with the 1% (split like it); only
// `release` and `dispute-buyer` collect.
import { describe, expect, test } from 'vitest';
import {
  FEE_OWED_BEFORE_LIENS,
  LIEN_BUYER_KEEPS_ATOMIC,
  apply,
  attestedFeeOwed,
  checkFeeOwedRates,
  escrowPlan,
  expectedBuyerFeeOwed,
  expectedRecovery,
  expectedSellerFeeOwed,
  expectedSellerRecovery,
  feeOwedRateFor,
  feeOwedShare,
  feeSplit,
  isFeeOwedRateBps,
  lienBasisAfterFeeOwed,
  newTrade,
  payoutsFor,
  sweepMinimums,
  type AttestedTerms,
  type PayoutFacts,
  type RulingKind,
  type SettleKind,
} from '../src/index.js';

const BUYER = 'buyer-payout-address';
const SELLER = 'seller-refund-address';
const FEE = 'x2f-fee-wallet';
const PAYROLL = 'x2f-payroll-wallet';
const CREDITOR = 'creditor-address';
const CREDITOR2 = 'seller-creditor-address';
const AMOUNT = 1_250_000_000_000n; // 1.25 XMR
const FEE_AMOUNT = 12_500_000_000n;
const OWED = 4_000_000_000n; // 0.004 XMR owed from an earlier trade

function facts(kind: SettleKind | RulingKind, poster: 'seller' | 'buyer', o: { buyer?: bigint; seller?: bigint; surplus?: bigint; rec?: bigint; srec?: bigint } = {}): PayoutFacts {
  const plan = escrowPlan({ amountAtomic: AMOUNT, poster, sellerLienRecoveryAtomic: o.srec ?? 0n, sellerFeeOwedAtomic: o.seller ?? 0n });
  return {
    kind, amountAtomic: AMOUNT, feeAtomic: plan.feeAtomic, poster, sellerFundsAtomic: plan.sellerFundsAtomic, balanceAtomic: plan.sellerFundsAtomic + (o.surplus ?? 0n),
    buyerPayout: BUYER, sellerRefund: SELLER, feeWallet: FEE, payrollWallet: PAYROLL,
    ...(o.rec !== undefined ? { lienRecovery: { address: CREDITOR, amountAtomic: o.rec } } : {}),
    ...(o.srec !== undefined ? { sellerLienRecovery: { address: CREDITOR2, amountAtomic: o.srec } } : {}),
    ...(o.buyer !== undefined ? { buyerFeeOwedAtomic: o.buyer } : {}),
    ...(o.seller !== undefined ? { sellerFeeOwedAtomic: o.seller } : {}),
  };
}

const amountTo = (list: ReturnType<typeof payoutsFor>, address: string) => list.filter((p) => p.address === address).reduce((a, p) => a + p.amountAtomic, 0n);

describe('the ordering switch', () => {
  test('liens come first by default (lead default, owner deciding)', () => {
    expect(FEE_OWED_BEFORE_LIENS).toBe(false);
  });
});

describe('expected figures (owner 2 Dec 2026: a share of each later trade until repaid)', () => {
  const HALF = 5000;
  test('buyer: min(floor(proceeds × rate), remaining, room after the lien)', () => {
    // Capped at what is left of the debt.
    expect(expectedBuyerFeeOwed({ proceedsAtomic: AMOUNT, lienRecoveryAtomic: 0n, leftAtomic: OWED, rateBps: HALF })).toBe(OWED);
    // 50% of the proceeds when the debt is bigger.
    expect(expectedBuyerFeeOwed({ proceedsAtomic: AMOUNT, lienRecoveryAtomic: 0n, leftAtomic: 10n * AMOUNT, rateBps: HALF })).toBe(AMOUNT / 2n);
    expect(expectedBuyerFeeOwed({ proceedsAtomic: AMOUNT, lienRecoveryAtomic: 0n, leftAtomic: 10n * AMOUNT, rateBps: 7500 })).toBe((AMOUNT * 3n) / 4n);
    // Rounds down: 1 bp of 1.25 XMR, and an odd atomic amount at 50%.
    expect(expectedBuyerFeeOwed({ proceedsAtomic: AMOUNT, lienRecoveryAtomic: 0n, leftAtomic: 10n * AMOUNT, rateBps: 1 })).toBe(125_000_000n);
    expect(expectedBuyerFeeOwed({ proceedsAtomic: AMOUNT + 1n, lienRecoveryAtomic: 0n, leftAtomic: 10n * AMOUNT, rateBps: HALF })).toBe(AMOUNT / 2n);
    // At 100% only the room after what the payout keeps.
    expect(expectedBuyerFeeOwed({ proceedsAtomic: AMOUNT, lienRecoveryAtomic: 0n, leftAtomic: 10n * AMOUNT, rateBps: 10_000 })).toBe(AMOUNT - LIEN_BUYER_KEEPS_ATOMIC);
    // Lien first: a 100% lien leaves no room at all, so the fee waits until the lien is repaid.
    const rec = expectedRecovery({ proceedsAtomic: AMOUNT, rateBps: 10_000, leftAtomic: 10n * AMOUNT });
    expect(expectedBuyerFeeOwed({ proceedsAtomic: AMOUNT, lienRecoveryAtomic: rec, leftAtomic: OWED, rateBps: HALF })).toBe(0n);
    // A 50% lien leaves the room after it, less than the fee's own 50%.
    const half = expectedRecovery({ proceedsAtomic: AMOUNT, rateBps: 5000, leftAtomic: 10n * AMOUNT });
    expect(expectedBuyerFeeOwed({ proceedsAtomic: AMOUNT, lienRecoveryAtomic: half, leftAtomic: 10n * AMOUNT, rateBps: HALF })).toBe(AMOUNT - LIEN_BUYER_KEEPS_ATOMIC - half);
    expect(expectedBuyerFeeOwed({ proceedsAtomic: AMOUNT, lienRecoveryAtomic: AMOUNT - LIEN_BUYER_KEEPS_ATOMIC - 1n, leftAtomic: OWED, rateBps: HALF })).toBe(1n);
    // Fee first: the fee takes its share and the lien works on the rest.
    expect(expectedBuyerFeeOwed({ proceedsAtomic: AMOUNT, lienRecoveryAtomic: rec, leftAtomic: OWED, rateBps: HALF, feeFirst: true })).toBe(OWED);
    expect(lienBasisAfterFeeOwed(AMOUNT, OWED, true)).toBe(AMOUNT - OWED);
    expect(lienBasisAfterFeeOwed(AMOUNT, OWED, false)).toBe(AMOUNT);
    expect(lienBasisAfterFeeOwed(OWED, AMOUNT, true)).toBe(0n);
    // A trade too small for the payout to keep its network fee share pays nothing.
    expect(expectedBuyerFeeOwed({ proceedsAtomic: LIEN_BUYER_KEEPS_ATOMIC, lienRecoveryAtomic: 0n, leftAtomic: OWED, rateBps: HALF })).toBe(0n);
    // Just above it, 50% can be more than the room: the room wins.
    expect(expectedBuyerFeeOwed({ proceedsAtomic: LIEN_BUYER_KEEPS_ATOMIC + 10n, lienRecoveryAtomic: 0n, leftAtomic: OWED, rateBps: HALF })).toBe(10n);
  });

  test('seller: min(floor(amount at take × rate), remaining), less the seller lien recovery when liens come first; no floor', () => {
    expect(expectedSellerFeeOwed({ takeAmountAtomic: AMOUNT, sellerLienRecoveryAtomic: 0n, leftAtomic: OWED, rateBps: HALF })).toBe(OWED);
    expect(expectedSellerFeeOwed({ takeAmountAtomic: AMOUNT, sellerLienRecoveryAtomic: 0n, leftAtomic: 1n, rateBps: HALF })).toBe(1n);
    expect(expectedSellerFeeOwed({ takeAmountAtomic: AMOUNT, sellerLienRecoveryAtomic: 0n, leftAtomic: 3n * AMOUNT, rateBps: HALF })).toBe(AMOUNT / 2n);
    expect(expectedSellerFeeOwed({ takeAmountAtomic: AMOUNT, sellerLienRecoveryAtomic: 0n, leftAtomic: 3n * AMOUNT, rateBps: 7500 })).toBe((AMOUNT * 3n) / 4n);
    expect(expectedSellerFeeOwed({ takeAmountAtomic: AMOUNT, sellerLienRecoveryAtomic: 0n, leftAtomic: 3n * AMOUNT, rateBps: 10_000 })).toBe(AMOUNT);
    expect(expectedSellerFeeOwed({ takeAmountAtomic: 3n, sellerLienRecoveryAtomic: 0n, leftAtomic: OWED, rateBps: HALF })).toBe(1n);
    const srec = expectedSellerRecovery({ takeAmountAtomic: AMOUNT, rateBps: 10_000, leftAtomic: 10n * AMOUNT });
    expect(expectedSellerFeeOwed({ takeAmountAtomic: AMOUNT, sellerLienRecoveryAtomic: srec, leftAtomic: OWED, rateBps: HALF })).toBe(0n);
    expect(expectedSellerFeeOwed({ takeAmountAtomic: AMOUNT, sellerLienRecoveryAtomic: AMOUNT - 5n, leftAtomic: OWED, rateBps: HALF })).toBe(5n);
    expect(expectedSellerFeeOwed({ takeAmountAtomic: AMOUNT, sellerLienRecoveryAtomic: srec, leftAtomic: OWED, rateBps: HALF, feeFirst: true })).toBe(OWED);
  });

  test('negative inputs and bad rates throw', () => {
    expect(() => expectedBuyerFeeOwed({ proceedsAtomic: AMOUNT, lienRecoveryAtomic: 0n, leftAtomic: -1n, rateBps: HALF })).toThrow(RangeError);
    expect(() => expectedSellerFeeOwed({ takeAmountAtomic: -1n, sellerLienRecoveryAtomic: 0n, leftAtomic: 1n, rateBps: HALF })).toThrow(RangeError);
    for (const bad of [0, 10_001, 0.5, Number.NaN]) {
      expect(() => expectedBuyerFeeOwed({ proceedsAtomic: AMOUNT, lienRecoveryAtomic: 0n, leftAtomic: OWED, rateBps: bad })).toThrow(RangeError);
      expect(() => expectedSellerFeeOwed({ takeAmountAtomic: AMOUNT, sellerLienRecoveryAtomic: 0n, leftAtomic: OWED, rateBps: bad })).toThrow(RangeError);
    }
    expect(() => escrowPlan({ amountAtomic: AMOUNT, poster: 'seller', sellerFeeOwedAtomic: -1n })).toThrow(RangeError);
  });
});

describe('the rate by the debt\'s age (owner 2 Dec 2026: 50% for 7 days, then 75%)', () => {
  const RATES = { firstRateBps: 5000, laterRateBps: 7500, stepDays: 7 };
  const DEBT = new Date('2026-12-01T10:00:00.000Z');
  const after = (ms: number) => new Date(DEBT.getTime() + ms);
  const DAY = 86_400_000;
  test('the first rate up to the step, the later rate from it (both sides of the boundary)', () => {
    expect(feeOwedRateFor(DEBT, DEBT, RATES)).toBe(5000);
    expect(feeOwedRateFor(DEBT, after(7 * DAY - 1), RATES)).toBe(5000);
    expect(feeOwedRateFor(DEBT, after(7 * DAY), RATES)).toBe(7500);
    expect(feeOwedRateFor(DEBT, after(30 * DAY), RATES)).toBe(7500);
    // A debt dated after the take (clock skew) counts as new.
    expect(feeOwedRateFor(DEBT, after(-DAY), RATES)).toBe(5000);
    // Step 0: the later rate at once.
    expect(feeOwedRateFor(DEBT, DEBT, { ...RATES, stepDays: 0 })).toBe(7500);
  });
  test('bad settings throw', () => {
    expect(() => feeOwedRateFor(DEBT, DEBT, { ...RATES, firstRateBps: 0 })).toThrow(RangeError);
    expect(() => feeOwedRateFor(DEBT, DEBT, { ...RATES, laterRateBps: 10_001 })).toThrow(RangeError);
    expect(() => feeOwedRateFor(DEBT, DEBT, { ...RATES, stepDays: -1 })).toThrow(RangeError);
    expect(() => feeOwedRateFor(new Date(Number.NaN), DEBT, RATES)).toThrow(RangeError);
  });
  test('isFeeOwedRateBps and feeOwedShare', () => {
    expect([1, 5000, 10_000].every(isFeeOwedRateBps)).toBe(true);
    expect([0, 10_001, 1.5, '5000', null].some(isFeeOwedRateBps)).toBe(false);
    expect(feeOwedShare(3n, 5000)).toBe(1n);
    expect(feeOwedShare(AMOUNT, 10_000)).toBe(AMOUNT);
  });
});

describe('checkFeeOwedRates: each figure within its pinned rate', () => {
  const base = { proceedsAtomic: AMOUNT, takeAmountAtomic: AMOUNT, buyerFeeOwedAtomic: 0n, sellerFeeOwedAtomic: 0n, buyerFeeOwedRateBps: undefined, sellerFeeOwedRateBps: undefined };
  test('at the share passes, one over fails, a figure needs a valid rate', () => {
    expect(() => checkFeeOwedRates(base)).not.toThrow();
    expect(() => checkFeeOwedRates({ ...base, buyerFeeOwedAtomic: AMOUNT / 2n, buyerFeeOwedRateBps: 5000 })).not.toThrow();
    expect(() => checkFeeOwedRates({ ...base, buyerFeeOwedAtomic: AMOUNT / 2n + 1n, buyerFeeOwedRateBps: 5000 })).toThrow(RangeError);
    expect(() => checkFeeOwedRates({ ...base, buyerFeeOwedAtomic: OWED })).toThrow(RangeError);
    expect(() => checkFeeOwedRates({ ...base, sellerFeeOwedAtomic: (AMOUNT * 3n) / 4n, sellerFeeOwedRateBps: 7500 })).not.toThrow();
    expect(() => checkFeeOwedRates({ ...base, sellerFeeOwedAtomic: (AMOUNT * 3n) / 4n, sellerFeeOwedRateBps: 5000 })).toThrow(RangeError);
    expect(() => checkFeeOwedRates({ ...base, sellerFeeOwedAtomic: 1n, sellerFeeOwedRateBps: 0 })).toThrow(RangeError);
  });
});

describe('escrowPlan and the machine', () => {
  test('the seller funds the owed fee on top; the 1% is unchanged', () => {
    expect(escrowPlan({ amountAtomic: AMOUNT, poster: 'seller', sellerFeeOwedAtomic: OWED })).toEqual({ sellerFundsAtomic: AMOUNT + FEE_AMOUNT + OWED, feeAtomic: FEE_AMOUNT });
    expect(escrowPlan({ amountAtomic: AMOUNT, poster: 'buyer', sellerFeeOwedAtomic: OWED, sellerLienRecoveryAtomic: 7n })).toEqual({ sellerFundsAtomic: AMOUNT + OWED + 7n, feeAtomic: FEE_AMOUNT });
  });

  const T0 = new Date('2026-11-27T12:00:00.000Z');
  const at = (min: number) => new Date(T0.getTime() + min * 60_000);
  const TAKE = {
    code: 'ABCD2345EFGH6789', offerId: 'offer-1', sellerId: 'acct-s', buyerId: 'acct-b', methodId: 'revolut', amountAtomic: AMOUNT,
    lockedRate: { currency: 'USD', centsPerXmr: 33000n }, confirmWindowMin: 120, minFiatCents: 10_000n, maxFiatCents: 50_000n,
  };
  const chain = (received: bigint) => ({ type: 'chain' as const, receivedAtomic: received, unlockedAtomic: received, confirmations: 10 });
  const funding = (o: { owed?: bigint; extra?: bigint }) =>
    apply(newTrade({ ...TAKE, poster: 'seller', ...(o.owed !== undefined ? { sellerFeeOwedAtomic: o.owed } : {}), ...(o.extra !== undefined ? { sellerLienRecoveryAtomic: o.extra } : {}) }, T0), { type: 'setup-done', escrowAddress: '4Escrow' }, 'system', at(1));

  test('a new trade carries it in sellerFundsAtomic; a trade without one has no field', () => {
    const t = newTrade({ ...TAKE, poster: 'seller', sellerFeeOwedAtomic: OWED }, T0);
    expect(t.sellerFeeOwedAtomic).toBe(OWED);
    expect(t.sellerFundsAtomic).toBe(AMOUNT + FEE_AMOUNT + OWED);
    expect(Object.keys(newTrade({ ...TAKE, poster: 'seller' }, T0))).not.toContain('sellerFeeOwedAtomic');
    expect(Object.keys(newTrade({ ...TAKE, poster: 'seller', sellerFeeOwedAtomic: 0n }, T0))).not.toContain('sellerFeeOwedAtomic');
  });

  test('amount + fee alone is not funded; with the owed fee it secures and does not grow', () => {
    expect(apply(funding({ owed: OWED }), chain(AMOUNT + FEE_AMOUNT), 'system', at(5)).state).toBe('funding');
    const full = apply(funding({ owed: OWED }), chain(AMOUNT + FEE_AMOUNT + OWED), 'system', at(5));
    expect(full.state).toBe('secured');
    expect(full.amountAtomic).toBe(AMOUNT);
    expect(full.grown).toBeNull();
  });

  test('growth counts only what is above the owed fee and the lien extra, and keeps both', () => {
    const X = 100_000_000_000n;
    const more = 50_000_000_000n;
    const received = AMOUNT + FEE_AMOUNT + X + OWED + more;
    const t = apply(funding({ owed: OWED, extra: X }), chain(received), 'system', at(5));
    expect(t.amountAtomic).toBeGreaterThan(AMOUNT);
    expect(t.sellerFeeOwedAtomic).toBe(OWED);
    expect(t.sellerFundsAtomic).toBe(escrowPlan({ amountAtomic: t.amountAtomic, poster: 'seller', sellerLienRecoveryAtomic: X, sellerFeeOwedAtomic: OWED }).sellerFundsAtomic);
    expect(t.sellerFundsAtomic).toBeLessThanOrEqual(received);
  });
});

describe('payoutsFor', () => {
  for (const kind of ['release', 'dispute-buyer'] as const) {
    test(`${kind}: the buyer's owed fee comes out of its proceeds and goes with the 1%, split like it`, () => {
      const list = payoutsFor(facts(kind, 'seller', { buyer: OWED, surplus: 3n }));
      const split = feeSplit(FEE_AMOUNT + OWED);
      expect(list).toEqual([
        { address: BUYER, amountAtomic: AMOUNT - OWED, bearsNetworkFee: true },
        { address: FEE, amountAtomic: split.feeWalletAtomic, bearsNetworkFee: true },
        { address: PAYROLL, amountAtomic: split.payrollAtomic, bearsNetworkFee: true },
        { address: SELLER, amountAtomic: 3n },
      ]);
    });

    test(`${kind}: the seller's owed fee, funded on top, goes with the 1%; the buyer gets what it would without it`, () => {
      const list = payoutsFor(facts(kind, 'buyer', { seller: OWED }));
      expect(amountTo(list, BUYER)).toBe(AMOUNT - FEE_AMOUNT);
      expect(amountTo(list, FEE) + amountTo(list, PAYROLL)).toBe(FEE_AMOUNT + OWED);
      expect(amountTo(list, SELLER)).toBe(0n);
    });

    test(`${kind}: both debtors and liens: every output adds up to the balance`, () => {
      const f = facts(kind, 'seller', { buyer: OWED, seller: OWED + 1n, rec: 100_000_000_000n, srec: 200_000_000_000n, surplus: 9n });
      const list = payoutsFor(f);
      expect(list.reduce((a, p) => a + p.amountAtomic, 0n)).toBe(f.balanceAtomic);
      expect(amountTo(list, BUYER)).toBe(AMOUNT - 100_000_000_000n - OWED);
      expect(amountTo(list, FEE) + amountTo(list, PAYROLL)).toBe(FEE_AMOUNT + OWED + OWED + 1n);
      expect(amountTo(list, CREDITOR) + amountTo(list, CREDITOR2)).toBe(300_000_000_000n);
    });
  }

  for (const kind of ['mutual-cancel', 'buyer-cancel', 'auto-refund', 'lapse-refund', 'dispute-seller'] as const) {
    test(`${kind}: nothing is collected, the seller's owed fee goes back to the seller`, () => {
      const f = facts(kind, 'seller', { buyer: OWED, seller: OWED });
      expect(payoutsFor(f)).toEqual([{ address: SELLER, amountAtomic: f.balanceAtomic }]);
    });
  }

  test('refused: over the caps, alone or with a lien recovery, and negative figures', () => {
    const buyerMax = AMOUNT - LIEN_BUYER_KEEPS_ATOMIC;
    expect(() => payoutsFor(facts('release', 'seller', { buyer: buyerMax }))).not.toThrow();
    expect(amountTo(payoutsFor(facts('release', 'seller', { buyer: buyerMax })), BUYER)).toBe(LIEN_BUYER_KEEPS_ATOMIC);
    expect(() => payoutsFor(facts('release', 'seller', { buyer: buyerMax + 1n }))).toThrow(RangeError);
    expect(() => payoutsFor(facts('release', 'seller', { buyer: buyerMax - 100_000_000_000n + 1n, rec: 100_000_000_000n }))).toThrow(RangeError);
    expect(() => payoutsFor(facts('release', 'seller', { seller: AMOUNT }))).not.toThrow();
    expect(() => payoutsFor(facts('release', 'seller', { seller: AMOUNT + 1n }))).toThrow(RangeError);
    expect(() => payoutsFor(facts('release', 'seller', { seller: AMOUNT - 200_000_000_000n + 1n, srec: 200_000_000_000n }))).toThrow(RangeError);
    expect(() => payoutsFor({ ...facts('release', 'seller'), buyerFeeOwedAtomic: -1n })).toThrow(RangeError);
  });

  test("the seller's funds must include its owed fee", () => {
    const f = facts('release', 'seller', { seller: OWED });
    expect(() => payoutsFor({ ...f, sellerFundsAtomic: f.sellerFundsAtomic - OWED })).toThrow(/seller funds/);
  });
});

describe('sweepMinimums and attestedFeeOwed', () => {
  const terms: AttestedTerms = {
    deal: { poster: 'seller', takeAmountAtomic: AMOUNT.toString(), currency: 'USD', centsPerXmr: '16250', maxFiatCents: '100000000', methodId: 'm', instructionsSha256: '0'.repeat(64) },
    payWindowMin: 90, buyerPayout: BUYER, sellerRefund: SELLER, buyerFeeOwedAtomic: OWED.toString(), buyerFeeOwedRateBps: 5000, sellerFeeOwedAtomic: '7', sellerFeeOwedRateBps: 5000,
  };

  test('attestedFeeOwed reads both, 0 for none', () => {
    expect(attestedFeeOwed(terms)).toEqual({ buyerFeeOwedAtomic: OWED, sellerFeeOwedAtomic: 7n });
    expect(attestedFeeOwed({})).toEqual({ buyerFeeOwedAtomic: 0n, sellerFeeOwedAtomic: 0n });
  });

  test('release: the buyer at least its proceeds less the owed fee, X2F at least the 1% plus both owed fees', () => {
    const list = sweepMinimums({ kind: 'release', terms, feeWallet: FEE, payrollWallet: PAYROLL, sweptAtomic: 0n })!;
    expect(amountTo(list, BUYER)).toBe(AMOUNT - OWED);
    expect(amountTo(list, FEE) + amountTo(list, PAYROLL)).toBe(FEE_AMOUNT + OWED + 7n);
  });
});
