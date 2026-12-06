// @vitest-environment happy-dom
// Lien recovery (owner 16 Nov 2026, docs/lien-recovery.md): the debtor's notice and the creditor's
// recoveries (Settings → What you owe), from GET /v1/account/liens.
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LiensShapeError, parseLiens } from '../src/screens/liens/liensApi.js';
import { LIENS_COPY, pctOf } from '../src/screens/liens/liensCopy.js';
import { render } from './render.js';

const XMR = 1_000_000_000_000n;
const OWES = {
  id: 'l1', status: 'active', amountAtomic: (2n * XMR).toString(), feeAtomic: '0', recoveredAtomic: (XMR / 2n).toString(),
  remainingAtomic: ((3n * XMR) / 2n).toString(), rateBps: 10000, defaultRateBps: 10000, fromCode: 'AB12-CD34-EF56-GH78', createdAt: '2026-11-16T12:00:00.000Z',
};

const OWED_TO = {
  id: 'l2', status: 'active', amountAtomic: (2n * XMR).toString(), recoveredAtomic: (XMR / 2n).toString(), remainingAtomic: ((3n * XMR) / 2n).toString(),
  fromCode: 'AB12-CD34-EF56-GH78', recoveryAddressSet: false,
};

describe('parseLiens', () => {
  it('reads what is owed both ways; owed to me is totals only (review M4) and whether a recovery address is set (Q2)', () => {
    const r = parseLiens({ owes: [OWES], owedTo: [OWED_TO] });
    expect(r.owes[0]).toMatchObject({ amountAtomic: 2n * XMR, recoveredAtomic: XMR / 2n, remainingAtomic: (3n * XMR) / 2n, rateBps: 10000 });
    expect(r.owedTo[0]).toEqual({ id: 'l2', status: 'active', amountAtomic: 2n * XMR, recoveredAtomic: XMR / 2n, remainingAtomic: (3n * XMR) / 2n, fromCode: 'AB12-CD34-EF56-GH78', recoveryAddressSet: false });
    expect(() => parseLiens({ owes: [], owedTo: [{ ...OWED_TO, recoveryAddressSet: 'no' }] })).toThrow(LiensShapeError);
  });
  it('refuses figures that do not add up (recovered + remaining must equal owed) and malformed replies', () => {
    expect(() => parseLiens({ owes: [{ ...OWES, remainingAtomic: (2n * XMR).toString() }], owedTo: [] })).toThrow(LiensShapeError);
    expect(() => parseLiens({ owes: [{ ...OWES, rateBps: 0 }], owedTo: [] })).toThrow(LiensShapeError);
    expect(() => parseLiens({ owes: {}, owedTo: [] })).toThrow(LiensShapeError);
  });
  it('shows the rate as a percentage', () => {
    expect(pctOf(10000)).toBe('100%');
    expect(pctOf(5000)).toBe('50%');
    expect(pctOf(2550)).toBe('25.5%');
  });
  it('owner 26 Nov 2026: at the 100% default the notice says all of it goes, less the network fee; a lower approved rate names its share', () => {
    expect(LIENS_COPY.owesIntro('100%')).toContain('all of it goes to them');
    expect(LIENS_COPY.owesIntro('100%')).toContain('network fee');
    expect(LIENS_COPY.owesIntro('25.5%')).toContain('25.5% of what you receive goes to them');
  });
});

describe('the Liens screen', () => {
  afterEach(() => vi.restoreAllMocks());
  it('the debtor sees owed, paid back so far, still to pay and the rate', async () => {
    vi.doMock('../src/session/useSession.js', () => ({ useSession: () => ({ status: 'signed-in' }) }));
    vi.doMock('../src/screens/liens/liensApi.js', async (orig) => ({
      ...(await orig<typeof import('../src/screens/liens/liensApi.js')>()),
      fetchLiens: async () => parseLiens({ owes: [OWES], owedTo: [] }),
    }));
    const { Liens } = await import('../src/screens/liens/Liens.js');
    const { host } = render(<Liens />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    const text = host.textContent ?? '';
    expect(text).toContain(LIENS_COPY.owesIntro('100%'));
    expect(text).toContain('100%');
    expect(text).toContain('2.000000 XMR');
    expect(text).toContain('0.500000 XMR');
    expect(text).toContain('1.500000 XMR');
  });
});

describe('Q2: the creditor chooses the wallet recoveries go to, signed by this device', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });
  const WALLET = { id: 'w1', app: 'feather', label: 'Main', address: '4'.padEnd(95, 'W'), addressEnd: 'WWWWWW', usable: true };
  async function screen(signed: { statement: unknown; sig: string } | null, wallet: typeof WALLET = WALLET, lists?: (typeof WALLET)[][]) {
    vi.resetModules();
    const posted: unknown[] = [];
    const sign = vi.fn(async () => signed);
    // Each read of GET /v1/wallets takes the next list (the last one repeats); by default always [wallet].
    const queue = lists ?? [[wallet]];
    let reads = 0;
    const fetchWallets = vi.fn(async () => queue[Math.min(reads++, queue.length - 1)]!.map((w) => ({ oneTime: false, isDefault: false, ...w })));
    vi.doMock('../src/session/useSession.js', () => ({ useSession: () => ({ status: 'signed-in' }) }));
    vi.doMock('../src/escrow/useEscrow.js', () => ({ escrowClient: () => ({ signRecoveryAddress: sign }) }));
    vi.doMock('../src/screens/quote/api.js', async (orig) => ({ ...(await orig<typeof import('../src/screens/quote/api.js')>()), fetchWallets }));
    vi.doMock('../src/screens/liens/liensApi.js', async (orig) => ({
      ...(await orig<typeof import('../src/screens/liens/liensApi.js')>()),
      fetchLiens: async () => parseLiens({ owes: [], owedTo: [OWED_TO] }),
      setRecoveryAddress: async (id: string, body: unknown) => void posted.push([id, body]),
    }));
    const { Liens } = await import('../src/screens/liens/Liens.js');
    const { host } = render(<Liens />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    return { host, posted, sign, fetchWallets };
  }
  const pickAndUse = async (host: HTMLElement) => {
    await act(async () => {
      (host.querySelector('input[type=radio]') as HTMLInputElement).click();
    });
    await act(async () => {
      [...host.querySelectorAll('button')].find((b) => b.textContent === LIENS_COPY.addressUse)!.click();
      await new Promise((r) => setTimeout(r, 0));
    });
  };

  it('shows totals only and asks for a wallet; the device signs it for the disputed trade and the statement is posted', async () => {
    const signed = { statement: { v: 1 }, sig: 'ab'.repeat(64) };
    const { host, posted, sign } = await screen(signed);
    expect(host.textContent).toContain(LIENS_COPY.addressNeeded);
    expect(host.textContent).not.toContain('2026-11-16T13');
    await pickAndUse(host);
    expect(sign).toHaveBeenCalledWith('AB12-CD34-EF56-GH78', WALLET.address, expect.any(String));
    expect(posted).toEqual([['l2', signed]]);
  });

  it('B1-new (re-review 17 Nov): a compromised API\'s addressEnd is never shown; the ending is cut from the address the device signs', async () => {
    const evil = { ...WALLET, address: '4'.padEnd(89, 'A') + 'EVILXX', addressEnd: 'WWWWWW' };
    const signed = { statement: { v: 1 }, sig: 'ab'.repeat(64) };
    const { host, sign } = await screen(signed, evil);
    const label = host.querySelector('[data-part="recovery-address"] label')!.textContent ?? '';
    expect(label).toContain('…EVILXX');
    expect(label).not.toContain('WWWWWW');
    await pickAndUse(host);
    expect(sign).toHaveBeenCalledWith('AB12-CD34-EF56-GH78', evil.address, expect.any(String));
  });

  describe('security 6 Dec 2026: only a wallet that matches what was typed on this device is offered or signed', () => {
    afterEach(() => {
      window.localStorage.clear();
    });
    const MINE = '4'.padEnd(89, 'M') + 'QWE789';
    const LOOKALIKE = '4'.padEnd(89, 'Z') + 'QWE789';
    // Kept in localStorage: screen() resets modules, so Liens reads the record from there, not this module's memory.
    const record = async (id: string, address: string) => {
      const { recordTypedAddress, forgetTypedAddresses } = await import('../src/screens/walletRecord.js');
      forgetTypedAddresses();
      recordTypedAddress(id, address);
    };
    const signedOk = { statement: { v: 1 }, sig: 'ab'.repeat(64) };
    const labels = (host: HTMLElement) => [...host.querySelectorAll('[data-part="recovery-address"] label')].map((l) => l.textContent ?? '');

    it('a listed wallet whose id was typed here with another address is not offered; the swap is named; nothing is signed', async () => {
      await record('w1', MINE);
      const { host, sign, posted } = await screen(signedOk, { ...WALLET, address: LOOKALIKE });
      expect(host.querySelectorAll('input[type=radio]')).toHaveLength(0);
      expect(host.textContent).toContain(LIENS_COPY.addressSwapped);
      expect(sign).not.toHaveBeenCalled();
      expect(posted).toEqual([]);
    });

    it('a look-alike of a typed address under another id is not offered; the typed one is, and is what gets signed', async () => {
      await record('w1', MINE);
      const mine = { ...WALLET, id: 'w1', label: 'Mine', address: MINE };
      const evil = { ...WALLET, id: 'w9', label: 'Mine too', address: LOOKALIKE };
      const { host, sign } = await screen(signedOk, mine, [[evil, mine]]);
      expect(labels(host)).toEqual([`Mine …QWE789`]);
      expect(host.textContent).toContain(LIENS_COPY.addressSwapped);
      await pickAndUse(host);
      expect(sign).toHaveBeenCalledWith('AB12-CD34-EF56-GH78', MINE, expect.any(String));
    });

    it('the list is read again right before signing: a wallet swapped after it was picked is not signed', async () => {
      await record('w1', MINE);
      const mine = { ...WALLET, address: MINE };
      const { host, sign, posted, fetchWallets } = await screen(signedOk, mine, [[mine], [{ ...mine, address: LOOKALIKE }]]);
      await pickAndUse(host);
      expect(fetchWallets).toHaveBeenCalledTimes(2);
      expect(sign).not.toHaveBeenCalled();
      expect(posted).toEqual([]);
      expect(host.textContent).toContain(LIENS_COPY.addressSwapped);
      expect(host.querySelectorAll('input[type=radio]')).toHaveLength(0);
    });

    it('a wallet gone from the fresh list (or renamed to another address with no record here) is not signed', async () => {
      const { host, sign, posted } = await screen(signedOk, WALLET, [[WALLET], [{ ...WALLET, address: '4'.padEnd(95, 'V') }]]);
      await pickAndUse(host);
      expect(sign).not.toHaveBeenCalled();
      expect(posted).toEqual([]);
      expect(host.textContent).toContain(LIENS_COPY.addressFailed);
    });

    it('a re-read that fails signs nothing', async () => {
      const { host, sign, posted, fetchWallets } = await screen(signedOk);
      fetchWallets.mockRejectedValueOnce(new Error('down'));
      await pickAndUse(host);
      expect(sign).not.toHaveBeenCalled();
      expect(posted).toEqual([]);
      expect(host.textContent).toContain(LIENS_COPY.addressFailed);
    });

    it('the same address under another id on the re-read signs nothing', async () => {
      const { host, sign } = await screen(signedOk, WALLET, [[WALLET], [{ ...WALLET, id: 'w7' }]]);
      await pickAndUse(host);
      expect(sign).not.toHaveBeenCalled();
    });

    it('an unusable wallet or an address with surrounding spaces is never offered', async () => {
      const { host } = await screen(signedOk, WALLET, [[{ ...WALLET, id: 'w2', usable: false }, { ...WALLET, id: 'w3', address: ` ${WALLET.address}` }]]);
      expect(host.querySelectorAll('input[type=radio]')).toHaveLength(0);
    });
  });

  it('a device without the disputed trade\'s record says which device can; nothing is posted', async () => {
    const { host, posted } = await screen(null);
    await pickAndUse(host);
    expect(host.textContent).toContain(LIENS_COPY.addressNoRecord('AB12-CD34-EF56-GH78'));
    expect(posted).toEqual([]);
  });
});

describe("the buyer's confirmed recovery travels to the escrow (ConfirmedTrade.lienRecoveryAtomic)", () => {
  const base = { role: 'buyer' as const, ownAddress: '4Buyer', deal: { poster: 'seller' as const, takeAmountAtomic: XMR, currency: 'USD', centsPerXmr: 33_000n, maxFiatCents: 100_000n } };
  it('is kept through the tab store; a seller record carrying one is dropped', async () => {
    const { readConfirmed, storeConfirmed } = await import('../src/screens/quote/confirmed.js');
    storeConfirmed('AB12-CD34-EF56-GH78', { ...base, lienRecoveryAtomic: XMR / 2n });
    expect(readConfirmed('AB12-CD34-EF56-GH78')).toEqual({ ...base, lienRecoveryAtomic: XMR / 2n });
    storeConfirmed('AB12-CD34-EF56-GH79', { ...base, role: 'seller', lienRecoveryAtomic: XMR / 2n });
    expect(readConfirmed('AB12-CD34-EF56-GH79')).toBeNull();
  });
  it("the poster-buyer's sheet reads it from their own view; malformed is refused", async () => {
    const { posterRecovery } = await import('../src/screens/AcceptedSheet.js');
    const v = { role: 'buyer' as const, poster: 'buyer' as const, amountAtomic: '1', grown: null, lockedRate: { currency: 'USD', centsPerXmr: '1' }, maxFiatCents: '1' };
    expect(posterRecovery(v)).toBeUndefined();
    expect(posterRecovery({ ...v, lienRecoveryAtomic: '500' })).toBe(500n);
    expect(posterRecovery({ ...v, lienRecoveryAtomic: '0' })).toBeNull();
  });
});

// Owner decision 26 Nov 2026 (5:43 PM): 7 days to pay the agreed way.
describe('grace: 7 days to pay the agreed way', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });
  const GRACE = { mode: 'grace', method: 'New PayPal payment of $120', graceUntil: '2026-12-03T12:00:00.000Z', lapsed: false, paidOffPlatform: false };

  it('reads the grace strictly; once paid off the platform nothing is left (remaining 0 adds up)', () => {
    const r = parseLiens({ owes: [{ ...OWES, grace: GRACE }], owedTo: [{ ...OWED_TO, grace: GRACE }] });
    expect(r.owes[0]!.grace).toEqual(GRACE);
    expect(r.owedTo[0]!.grace).toEqual(GRACE);
    expect(parseLiens({ owes: [OWES], owedTo: [] }).owes[0]!.grace).toBeUndefined();
    const paid = { ...OWED_TO, status: 'repaid', remainingAtomic: '0', grace: { ...GRACE, paidOffPlatform: true } };
    expect(parseLiens({ owes: [], owedTo: [paid] }).owedTo[0]!.remainingAtomic).toBe(0n);
    // Without the confirmation, remaining 0 does not add up.
    expect(() => parseLiens({ owes: [], owedTo: [{ ...paid, grace: GRACE }] })).toThrow(LiensShapeError);
    // Review item 3: staff may end any lien as paid off the platform (no grace needed).
    const staffEnded = { ...OWED_TO, status: 'repaid', remainingAtomic: '0', paidOffPlatform: true };
    expect(parseLiens({ owes: [], owedTo: [staffEnded] }).owedTo[0]).toMatchObject({ paidOffPlatform: true, remainingAtomic: 0n });
    expect(() => parseLiens({ owes: [], owedTo: [{ ...staffEnded, paidOffPlatform: false }] })).toThrow(LiensShapeError);
    for (const bad of [null, {}, { ...GRACE, mode: 'later' }, { ...GRACE, graceUntil: 'soon' }, { ...GRACE, lapsed: 'no' }, { ...GRACE, method: 3 }]) {
      expect(() => parseLiens({ owes: [{ ...OWES, grace: bad }], owedTo: [] })).toThrow(LiensShapeError);
    }
  });

  async function screen(raw: unknown) {
    vi.resetModules();
    const paid: string[] = [];
    vi.doMock('../src/session/useSession.js', () => ({ useSession: () => ({ status: 'signed-in' }) }));
    vi.doMock('../src/screens/liens/liensApi.js', async (orig) => ({
      ...(await orig<typeof import('../src/screens/liens/liensApi.js')>()),
      fetchLiens: async () => parseLiens(raw),
      confirmPaid: async (id: string) => void paid.push(id),
    }));
    const { Liens } = await import('../src/screens/liens/Liens.js');
    const { host } = render(<Liens />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    return { host, paid };
  }
  const press = async (host: HTMLElement, label: string) => {
    await act(async () => {
      [...host.querySelectorAll('button')].find((b) => b.textContent === label)!.click();
      await new Promise((r) => setTimeout(r, 0));
    });
  };

  it('the debtor sees the deadline, the method and that the person owed confirms; not the collecting notice', async () => {
    const { host } = await screen({ owes: [{ ...OWES, grace: GRACE }], owedTo: [] });
    const text = host.querySelector('[data-part="grace"]')!.textContent ?? '';
    expect(text).toContain('New PayPal payment of $120');
    expect(text).toContain('must confirm');
    expect(host.textContent).not.toContain(LIENS_COPY.owesIntro('100%'));
  });

  it('the person owed confirms "I\'ve been paid" after a check; no recovery wallet is asked for meanwhile', async () => {
    const { host, paid } = await screen({ owes: [], owedTo: [{ ...OWED_TO, grace: GRACE }] });
    expect(host.textContent).not.toContain(LIENS_COPY.addressNeeded);
    await press(host, LIENS_COPY.graceConfirm);
    expect(paid).toEqual([]);
    expect(host.textContent).toContain(LIENS_COPY.graceConfirmCheck);
    await press(host, LIENS_COPY.graceConfirmYes);
    expect(paid).toEqual(['l2']);
  });

  it('review item 9: once switched to collecting, the person owed is told why and asked for the wallet', async () => {
    const { host } = await screen({ owes: [], owedTo: [{ ...OWED_TO, grace: { ...GRACE, mode: 'collect', lapsed: true } }] });
    expect(host.querySelector('[data-part="grace-collecting"]')?.textContent).toBe(LIENS_COPY.graceCollecting);
    expect(host.textContent).toContain(LIENS_COPY.addressNeeded);
    expect(host.textContent).not.toContain(LIENS_COPY.graceConfirm);
  });
});

describe("owner 27 Nov 2026: the seller's accepted extra travels to the escrow (ConfirmedTrade.sellerLienRecoveryAtomic)", () => {
  const base = { role: 'seller' as const, ownAddress: '4Seller', deal: { poster: 'buyer' as const, takeAmountAtomic: XMR, currency: 'USD', centsPerXmr: 33_000n, maxFiatCents: 100_000n } };
  it('is kept through the tab store; a buyer record carrying one is dropped', async () => {
    const { readConfirmed, storeConfirmed } = await import('../src/screens/quote/confirmed.js');
    storeConfirmed('AB12-CD34-EF56-GH70', { ...base, sellerLienRecoveryAtomic: XMR / 4n });
    expect(readConfirmed('AB12-CD34-EF56-GH70')).toEqual({ ...base, sellerLienRecoveryAtomic: XMR / 4n });
    storeConfirmed('AB12-CD34-EF56-GH71', { ...base, role: 'buyer', sellerLienRecoveryAtomic: XMR / 4n });
    expect(readConfirmed('AB12-CD34-EF56-GH71')).toBeNull();
  });
  it("the poster-seller's sheet reads it from their own view; malformed is refused", async () => {
    const { posterSellerRecovery } = await import('../src/screens/AcceptedSheet.js');
    const v = { role: 'seller' as const, poster: 'seller' as const, amountAtomic: '1', grown: null, lockedRate: { currency: 'USD', centsPerXmr: '1' }, maxFiatCents: '1' };
    expect(posterSellerRecovery(v)).toBeUndefined();
    expect(posterSellerRecovery({ ...v, sellerLienRecoveryAtomic: '500' })).toBe(500n);
    expect(posterSellerRecovery({ ...v, sellerLienRecoveryAtomic: '0' })).toBeNull();
  });
  it('the debtor is told that selling pays it back too, with extra they get back on a refund', () => {
    expect(LIENS_COPY.sellNote('100%')).toContain('as much again as you sell');
    expect(LIENS_COPY.sellNote('25%')).toContain('25% of what you sell');
    expect(LIENS_COPY.sellNote('25%')).toContain('You get it back if the trade is refunded.');
  });
});

describe('written-off (uncollectible) liens', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  const WRITTEN_OFF_OWES = { ...OWES, id: 'l-wo-1', status: 'uncollectible', remainingAtomic: '0' };
  const WRITTEN_OFF_OWED_TO = { ...OWED_TO, id: 'l-wo-2', status: 'uncollectible', remainingAtomic: '0' };
  const GRACE = { mode: 'grace', method: 'Bank transfer', graceUntil: '2026-12-03T12:00:00.000Z', lapsed: false, paidOffPlatform: false };

  it('parseLiens accepts uncollectible liens with remainingAtomic 0 and refuses non-zero remainder', () => {
    const r = parseLiens({ owes: [WRITTEN_OFF_OWES], owedTo: [WRITTEN_OFF_OWED_TO] });
    expect(r.owes[0]).toMatchObject({ id: 'l-wo-1', status: 'uncollectible', remainingAtomic: 0n, recoveredAtomic: XMR / 2n });
    expect(r.owedTo[0]).toMatchObject({ id: 'l-wo-2', status: 'uncollectible', remainingAtomic: 0n, recoveredAtomic: XMR / 2n });
    expect(() => parseLiens({ owes: [{ ...WRITTEN_OFF_OWES, remainingAtomic: ((3n * XMR) / 2n).toString() }], owedTo: [] })).toThrow(LiensShapeError);
    expect(() => parseLiens({ owes: [], owedTo: [{ ...WRITTEN_OFF_OWED_TO, remainingAtomic: '1' }] })).toThrow(LiensShapeError);
  });

  async function screen(raw: unknown) {
    vi.resetModules();
    vi.doMock('../src/session/useSession.js', () => ({ useSession: () => ({ status: 'signed-in' }) }));
    vi.doMock('../src/screens/liens/liensApi.js', async (orig) => ({
      ...(await orig<typeof import('../src/screens/liens/liensApi.js')>()),
      fetchLiens: async () => parseLiens(raw),
    }));
    const { Liens } = await import('../src/screens/liens/Liens.js');
    const { host } = render(<Liens />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    return host;
  }

  it('the debtor sees "Written off" with 0 remaining and no active repayment instructions, rate, or grace countdown', async () => {
    const host = await screen({ owes: [{ ...WRITTEN_OFF_OWES, grace: GRACE }], owedTo: [] });
    const text = host.textContent ?? '';
    expect(host.querySelector('[data-part="status"]')?.textContent).toBe('Written off');
    expect(text).toContain('2.000000 XMR');
    expect(text).toContain('0.500000 XMR');
    expect(text).toContain('0.000000 XMR');
    expect(text).toContain('AB12-CD34-EF56-GH78');
    expect(text).not.toContain(LIENS_COPY.owesIntro('100%'));
    expect(text).not.toContain(LIENS_COPY.sellNote('100%'));
    expect(text).not.toContain(LIENS_COPY.rate);
    expect(text).not.toContain('Bank transfer');
    expect(host.querySelectorAll('button')).toHaveLength(0);
  });

  it('the creditor sees "Written off" with 0 remaining and no recovery wallet picker or "I\'ve been paid" action', async () => {
    const host = await screen({ owes: [], owedTo: [{ ...WRITTEN_OFF_OWED_TO, grace: GRACE }] });
    const text = host.textContent ?? '';
    expect(host.querySelector('[data-part="status"]')?.textContent).toBe('Written off');
    expect(text).toContain('2.000000 XMR');
    expect(text).toContain('0.500000 XMR');
    expect(text).toContain('0.000000 XMR');
    expect(text).not.toContain(LIENS_COPY.owedToIntro);
    expect(text).not.toContain(LIENS_COPY.addressNeeded);
    expect(text).not.toContain(LIENS_COPY.addressSet);
    expect(text).not.toContain(LIENS_COPY.graceConfirm);
    expect(text).not.toContain('Bank transfer');
    expect(host.querySelectorAll('button')).toHaveLength(0);
  });
});

