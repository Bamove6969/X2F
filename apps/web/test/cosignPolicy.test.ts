// Plan 6 Task 17: cosignPolicy co-signs a buyer's own payout only from a device-pinned address
// (`own.payout`, set by the runtime only for a pinned address), and never makes a refund depend on it.
import type { Outcome, Payout } from '@x2f/escrow';
import { escrowPlan, payoutsFor, rulingStatementBytes, type RulingKind, type RulingStatement, type SettleKind, type TradeState } from '@x2f/trade';
import sodium from 'libsodium-wrappers';
import { beforeAll, describe, expect, it } from 'vitest';
import { cosignPolicy, outcomeFor, rulingOutcomeFor, type PolicyContext } from '../src/escrow/policy.js';

const BUYER = '4BuyerPayoutAddress';
const SELLER = '4SellerRefundAddress';
const FEE = '4FeeWalletAddress';
const PAYROLL = '4PayrollWalletAddress';
const AMOUNT = 1_250_000_000_000n;
const CODE = 'AB12-CD34-EF56-GH78';
const ESCROW = '5EscrowMultisigAddress';

let mod: { publicKey: Uint8Array; privateKey: Uint8Array };
beforeAll(async () => {
  await sodium.ready;
  mod = sodium.crypto_sign_keypair();
});

function expected(kind: SettleKind | RulingKind, c: PolicyContext): Payout[] {
  const plan = escrowPlan({ amountAtomic: c.deal.amountAtomic, poster: c.deal.poster });
  return payoutsFor({
    kind, amountAtomic: c.deal.amountAtomic, feeAtomic: plan.feeAtomic, poster: c.deal.poster, sellerFundsAtomic: plan.sellerFundsAtomic,
    balanceAtomic: c.balance, buyerPayout: c.signedTerms.payout, sellerRefund: c.signedTerms.refund, feeWallet: FEE, payrollWallet: PAYROLL,
  });
}

function statement(c: PolicyContext, winner: 'buyer' | 'seller'): NonNullable<PolicyContext['ruling']> {
  const to = expected(winner === 'buyer' ? 'dispute-buyer' : 'dispute-seller', c);
  const s: RulingStatement = {
    v: 1, trade: CODE, escrowAddress: ESCROW, round: 1, rulingId: '7f0c1f9e-0000-4000-8000-000000000001',
    outcome: winner === 'buyer' ? 'release-to-buyer' : 'refund-to-seller', winner,
    payouts: to.map((p) => ({ address: p.address, amountAtomic: p.amountAtomic.toString() })), issuedAt: '2026-11-12T10:00:00.000Z',
  };
  const sig = sodium.to_hex(sodium.crypto_sign_detached(rulingStatementBytes(s), mod.privateKey));
  return { code: CODE, escrowAddress: ESCROW, modSigningPublic: sodium.to_hex(mod.publicKey), statement: s, sig };
}

/** A buyer context; `payout` is what the runtime passes as own.payout (absent: not pinned on this device). */
function buyer(o: { payout?: string; state?: TradeState; balance?: bigint; paidAt?: string | null; settling?: string | null; winner?: 'buyer' | 'seller' } = {}): PolicyContext {
  const { sellerFundsAtomic } = escrowPlan({ amountAtomic: AMOUNT, poster: 'seller' });
  const c: PolicyContext = {
    role: 'buyer',
    own: o.payout === undefined ? {} : { payout: o.payout },
    balance: o.balance ?? sellerFundsAtomic,
    trade: { state: o.state ?? 'secured', poster: 'seller', amountAtomic: AMOUNT, feeWallet: FEE, payrollWallet: PAYROLL, paidAt: o.paidAt ?? null, settling: o.settling ?? null },
    deal: { poster: 'seller', amountAtomic: AMOUNT },
    signedTerms: { payout: BUYER, refund: SELLER },
  };
  return o.winner ? { ...c, ruling: statement(c, o.winner) } : c;
}

const out = (to: Payout[], builder: Outcome['builder'], cosigner: Outcome['cosigner']): Outcome => ({ kind: 'release', to, builder, cosigner });

describe('cosignPolicy: the buyer is paid only at an address pinned on this device (Plan 6 Task 17)', () => {
  it('co-signs the seller-built release when own.payout is the signed payout (pinned)', () => {
    const c = buyer({ payout: BUYER });
    expect(cosignPolicy(c, out(expected('release', c), 'seller', 'buyer'))).toBe(true);
    expect(outcomeFor('release', c)).not.toBeNull();
  });

  it.each([
    ['no own.payout (the address is not pinned)', undefined],
    ['an empty own.payout', ''],
    ['another pinned address than the signed payout', '4MyRealWallet'],
  ])('refuses the release with %s', (_n, payout) => {
    const c = buyer(payout === undefined ? {} : { payout });
    expect(cosignPolicy(c, out(expected('release', c), 'seller', 'buyer'))).toBe(false);
    expect(outcomeFor('release', c)).toBeNull();
  });

  it('refuses the release in every release state while not pinned', () => {
    for (const state of ['secured', 'paid', 'settling'] as const) {
      const c = buyer({ state });
      expect(cosignPolicy(c, out(expected('release', c), 'seller', 'buyer')), state).toBe(false);
      expect(cosignPolicy(buyer({ state, payout: BUYER }), out(expected('release', c), 'seller', 'buyer')), state).toBe(true);
    }
  });

  it('a ruling for the buyer is co-signed only when pinned', () => {
    const pinned = buyer({ state: 'disputed', payout: BUYER, winner: 'buyer' });
    expect(cosignPolicy(pinned, out(expected('dispute-buyer', pinned), 'mod', 'buyer'))).toBe(true);
    expect(rulingOutcomeFor(pinned, 'buyer')).not.toBeNull();
    for (const payout of [undefined, '4MyRealWallet']) {
      const c = buyer({ state: 'disputed', winner: 'buyer', ...(payout ? { payout } : {}) });
      expect(cosignPolicy(c, out(expected('dispute-buyer', c), 'mod', 'buyer'))).toBe(false);
      expect(rulingOutcomeFor(c, 'buyer')).toBeNull();
    }
  });

  describe('never blocks a refund to the seller', () => {
    it('the lapse refund on a lapsed, underfunded escrow', () => {
      const c = buyer({ state: 'lapsed', balance: 400_000_000_000n });
      expect(cosignPolicy(c, out(expected('lapse-refund', c), 'seller', 'buyer'))).toBe(true);
    });

    it('the buyer-cancel the buyer builds (mod co-signs)', () => {
      const c = buyer({ state: 'secured' });
      expect(cosignPolicy(c, out(expected('buyer-cancel', c), 'buyer', 'mod'))).toBe(true);
      expect(outcomeFor('buyer-cancel', c)).not.toBeNull();
    });

    it('the mutual cancel the buyer builds (seller co-signs), once the trade settles as one (gap 3)', () => {
      const c = buyer({ state: 'settling', settling: 'mutual-cancel' });
      expect(cosignPolicy(c, out(expected('mutual-cancel', c), 'buyer', 'seller'))).toBe(true);
    });

    it("a ruling for the seller (the losing buyer's app co-signs the full reversal)", () => {
      const c = buyer({ state: 'disputed', winner: 'seller' });
      expect(cosignPolicy(c, out(expected('dispute-seller', c), 'mod', 'buyer'))).toBe(true);
      expect(rulingOutcomeFor(c, 'seller')).not.toBeNull();
    });

    it("the seller's own outcomes never read the buyer's pin", () => {
      const { sellerFundsAtomic } = escrowPlan({ amountAtomic: AMOUNT, poster: 'seller' });
      const c: PolicyContext = {
        role: 'seller',
        own: { refund: SELLER },
        balance: sellerFundsAtomic,
        trade: { state: 'paid', poster: 'seller', amountAtomic: AMOUNT, feeWallet: FEE, payrollWallet: PAYROLL, paidAt: '2026-10-23T12:30:00.000Z', settling: null },
        deal: { poster: 'seller', amountAtomic: AMOUNT },
        signedTerms: { payout: BUYER, refund: SELLER },
      };
      expect(cosignPolicy(c, out(expected('release', c), 'seller', 'buyer'))).toBe(true);
      expect(cosignPolicy({ ...c, trade: { ...c.trade, state: 'lapsed', paidAt: null } }, out(expected('lapse-refund', c), 'seller', 'buyer'))).toBe(true);
    });
  });
});
