/**
 * NOT PART OF THE PRODUCT. The seed behind `npm run seed:android-staging` (seed-android-staging.ts):
 * demo traders, offers, one trade in progress, one dispute and one moderator in a local or staging
 * `@x2f/api` database, so a native client has something to show.
 *
 * Everything a trader does goes through the API's own routes (in-process, `app.inject`), as the
 * web app would: sign-up with a PGP key, a payout wallet, an authenticator app, the switch to a
 * vendor account (confirmed with the PGP key), offers, takes and the dispute. The pieces no route
 * can do without a real wallet or a hardware key go through the API's own functions instead:
 * - the escrow (setup-done and the chain events the moderation service's watcher would report) is
 *   applied with `applyEvent`, as tools/demo/seed.ts does, with a throwaway escrow address;
 * - the moderator is made as `staff/invites.ts`'s accept steps make one (`assertNewNames`,
 *   `createAccount`, `insertPgpKey`, the `staff_members` row and its `staff.joined` log entry):
 *   the real invite needs the owner's tap with an attested security key. The moderator logs in
 *   with two PGP keys, a staff login pair (staff/login.ts `holdsLoginPair`).
 *
 * Every key and secret is made at run time and is throwaway. Nothing here weakens a login: the
 * seeded people log in through the normal routes with the keys and secrets the seed hands out.
 *
 * Re-runs: a seeded account whose Trade Tag exists is skipped whole (its wallet, authenticator app
 * and vendor switch are not retried; the moderator likewise). A vendor's offer is posted only when
 * that vendor has no live offer with the same side, method and currency. The trade in progress and
 * the dispute are each opened only while their buyer and seller have no open trade together (so once
 * the API's timers close one, a re-run opens a new one). Posting or taking for an account made by an
 * earlier run needs a login: the seed logs in with the PGP key from the earlier run's logins file
 * (`saved`), and without it reports the step as not done.
 */
import { displayKeyOf } from '@x2f/accounts';
import type { StaffRole } from '@x2f/staff';
import { atomicForFiat, fiatCents, type Price } from '@x2f/trade';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import * as openpgp from 'openpgp';
import { Secret, TOTP } from 'otpauth';
import { assertNewNames, assertStaffNameUnlike, assertTermsAccepted, createAccount } from '../src/accounts.js';
import type { Deps } from '../src/app.js';
import { withTx } from '../src/auth/liveSession.js';
import { insertPgpKey } from '../src/auth/pgp.js';
import { appendLog } from '../src/log/append.js';
import { currencyExponent } from '../src/price/currencies.js';
import { PRICE_FEED_DEFAULTS, createPriceFeed } from '../src/price/feed.js';
import { createFxRates, decimalToScaled } from '../src/price/fx.js';
import { createMarketPrices, type MarketPrices } from '../src/price/market.js';
import { MoneroNetworkType, MoneroWalletKeys } from 'monero-ts';
import { parse as parseConnectionString } from 'pg-connection-string';
import type { Config } from '../src/config.js';
import { applyEvent } from '../src/trades/store.js';
import { readMinTradeAtomic } from '../src/trades/minTrade.js';

// ── the cast ────────────────────────────────────────────────────────────────

export interface SeedOffer {
  side: 'sell' | 'buy';
  methodId: string;
  currency: string;
  /** Whole currency units; raised to the owner's minimum trade size when it is below it. */
  min: number;
  max: number;
  marginBps: number;
  terms: string;
}

export interface SeedTrader {
  tradeTag: string;
  loginName: string;
  /** Only a vendor posts offers (routes/accountType.ts). */
  vendor: boolean;
  offers: SeedOffer[];
}

const HOW_TO_PAY = 'Demo trader: my payment details come in the trade chat once the escrow is secured.';
const o = (side: 'sell' | 'buy', methodId: string, currency: string, min: number, max: number, marginBps: number, terms: string): SeedOffer =>
  ({ side, methodId, currency, min, max, marginBps, terms });

/** Every seeded Trade Tag starts with `seed_`, so the rows are easy to tell from real ones. */
export const SEED_TRADERS: readonly SeedTrader[] = [
  { tradeTag: 'seed_satoshi', loginName: 'seed-satoshi-login', vendor: true, offers: [
    o('sell', 'ZELLE', 'USD', 20, 150, 200, 'Zelle only from a bank in your own name. Fast replies 9am-11pm ET.'),
    o('sell', 'CASH_APP', 'USD', 20, 120, 250, 'Cash App with the trade code as the note.'),
  ] },
  { tradeTag: 'seed_mira', loginName: 'seed-mira-login', vendor: true, offers: [
    o('buy', 'ZELLE', 'USD', 20, 150, -50, 'I pay by Zelle right after the escrow is secured.'),
    o('sell', 'VENMO', 'USD', 20, 100, 300, 'Venmo friends and family only.'),
  ] },
  { tradeTag: 'seed_lowtide', loginName: 'seed-lowtide-login', vendor: true, offers: [
    o('sell', 'SEPA_INSTANT', 'EUR', 20, 150, 180, 'SEPA Instant from an account in your own name. Include the trade code as the reference.'),
    o('buy', 'SEPA_INSTANT', 'EUR', 20, 150, -100, 'I pay by SEPA Instant within 10 minutes of the escrow being secured.'),
  ] },
  { tradeTag: 'seed_nightowl', loginName: 'seed-nightowl-login', vendor: true, offers: [
    o('sell', 'FASTER_PAYMENTS', 'GBP', 20, 120, 200, 'UK Faster Payments only, from your own account.'),
    o('buy', 'PAYPAL', 'USD', 20, 100, -200, 'PayPal friends and family.'),
  ] },
  // Two plain traders (no offers), who take offers: the trade in progress and the dispute.
  { tradeTag: 'seed_ana_buys', loginName: 'seed-ana-login', vendor: false, offers: [] },
  { tradeTag: 'seed_ben_buys', loginName: 'seed-ben-login', vendor: false, offers: [] },
];

export interface SeedStaff {
  tradeTag: string;
  loginName: string;
  role: Exclude<StaffRole, 'owner'>;
}
export const SEED_STAFF: SeedStaff = { tradeTag: 'seed_kestrel', loginName: 'seed-kestrel-staff', role: 'mod' };

/** A take of a vendor's sell offer by a plain trader, then the escrow secured; `dispute` has the seller open one. */
interface SeedTradePlan {
  name: 'in-progress trade' | 'dispute';
  buyer: string;
  seller: string;
  methodId: string;
  currency: string;
  /** Whole units, raised to the band's minimum when below it. */
  fiat: number;
  dispute?: { reason: 'other' | 'silent'; note: string };
}
export const SEED_TRADES: readonly SeedTradePlan[] = [
  { name: 'in-progress trade', buyer: 'seed-ana-login', seller: 'seed-satoshi-login', methodId: 'ZELLE', currency: 'USD', fiat: 40 },
  {
    name: 'dispute', buyer: 'seed-ben-login', seller: 'seed-lowtide-login', methodId: 'SEPA_INSTANT', currency: 'EUR', fiat: 45,
    dispute: { reason: 'other', note: 'Demo dispute: the buyer asked me to send the euros to a different name than on the account.' },
  },
];

// ── what the seed hands out ──────────────────────────────────────────────────

/** One seeded login, with the throwaway credentials it logs in with. */
export interface SeedLogin {
  kind: 'trader' | 'staff';
  tradeTag: string;
  loginName: string;
  vendor?: boolean;
  role?: string;
  /** Armored private keys (no passphrase), in the order the login uses them. */
  pgpPrivateKeys: string[];
  /** Base32 authenticator secret (traders only). */
  totpSecret?: string;
  createdAt: string;
}

/** The logins file: what `--out` holds between runs (0600, gitignored). */
export interface SeedFile {
  version: 1;
  logins: Record<string, SeedLogin>;
}

export const emptySeedFile = (): SeedFile => ({ version: 1, logins: {} });

export interface SeedReport {
  /** Logins made by this run (also merged into `saved`). */
  created: SeedLogin[];
  offersPosted: number;
  trades: Array<{ name: string; code: string; state: string }>;
  /** Steps already done by an earlier run. */
  skipped: string[];
  /** Steps that could not be done (the run goes on). */
  warnings: string[];
}

export interface SeedContext {
  app: FastifyInstance;
  deps: Deps;
  /** A fresh Monero address on the API's network, its keys thrown away. */
  newAddress(): Promise<string>;
  /** The logins file of earlier runs; updated in place with this run's logins. */
  saved: SeedFile;
  log?(line: string): void;
}

// ── a browser on the API, in-process ─────────────────────────────────────────

export class SeedClient {
  private jar = new Map<string, string>();
  constructor(
    private readonly app: FastifyInstance,
    readonly origin: string,
  ) {}

  async call(method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown): Promise<LightMyRequestResponse> {
    const res = await this.app.inject({
      method, url,
      headers: { origin: this.origin, accept: 'application/json' },
      cookies: Object.fromEntries(this.jar),
      ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}),
    });
    for (const c of res.cookies) {
      if (c.maxAge === 0 || c.value === '') this.jar.delete(c.name);
      else this.jar.set(c.name, c.value);
    }
    return res;
  }

  async ok<T = unknown>(method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown): Promise<T> {
    const res = await this.call(method, url, payload);
    if (res.statusCode >= 300) throw new SeedStepError(`${method} ${url} answered ${res.statusCode} ${res.body}`);
    return (res.body === '' ? null : res.json()) as T;
  }
}

export class SeedStepError extends Error {}

// ── keys ─────────────────────────────────────────────────────────────────────

interface Pgp {
  publicKey: string;
  privateKey: string;
}

async function newPgp(name: string, now: Date): Promise<Pgp> {
  // Dated a minute before the server's clock, so the server never sees a key from its future.
  const k = await openpgp.generateKey({
    type: 'ecc', curve: 'ed25519Legacy', userIDs: [{ name: `${name} (X2F staging seed, throwaway)` }],
    date: new Date(now.getTime() - 60_000), format: 'armored',
  });
  return { publicKey: k.publicKey, privateKey: k.privateKey };
}

async function publicOf(privateArmored: string): Promise<string> {
  return (await openpgp.readPrivateKey({ armoredKey: privateArmored })).toPublic().armor();
}

/** The code in a challenge the API encrypted to `privateArmored` ("X2F login code: ..." or "X2F code: ..."). */
async function pgpCode(encryptedMessage: string, privateArmored: string): Promise<string> {
  const message = await openpgp.readMessage({ armoredMessage: encryptedMessage });
  const decryptionKeys = await openpgp.readPrivateKey({ armoredKey: privateArmored });
  const text = (await openpgp.decrypt({ message, decryptionKeys })).data as string;
  const m = /X2F (?:login )?code: (\S+)/m.exec(text);
  if (!m) throw new SeedStepError('no code in the PGP challenge');
  return m[1]!;
}

function totpNow(secret: string, at: Date): string {
  return TOTP.generate({ secret: Secret.fromBase32(secret), algorithm: 'SHA1', digits: 6, period: 30, timestamp: at.getTime() });
}

// ── the seed ─────────────────────────────────────────────────────────────────

async function accountIdByTradeTag(deps: Deps, tradeTag: string): Promise<string | null> {
  const { rows } = await deps.db.query<{ id: string }>('select id from accounts where display_key = $1', [displayKeyOf(tradeTag)]);
  return rows[0]?.id ?? null;
}

/** The smallest whole-unit band start that reaches `minAtomic` at the market plus `marginBps`, with 5% to spare. */
export function minWholeUnits(minAtomic: bigint, market: Price, marginBps: number): number {
  const exp = currencyExponent(market.currency) ?? 2;
  const unit = 10n ** BigInt(exp);
  const rate = (market.centsPerXmr * BigInt(10_000 + Math.max(0, marginBps) + 500)) / 10_000n;
  const minorUnits = fiatCents(minAtomic, { currency: market.currency, centsPerXmr: rate });
  return Number((minorUnits + unit - 1n) / unit);
}

export async function seedAndroidStaging(ctx: SeedContext): Promise<SeedReport> {
  const { app, deps } = ctx;
  const log = ctx.log ?? (() => undefined);
  const origin = deps.config.origins[0];
  if (origin === undefined) throw new Error('seed: the API config has no origin');
  const report: SeedReport = { created: [], offersPosted: 0, trades: [], skipped: [], warnings: [] };
  const clients = new Map<string, SeedClient>();
  const ids = new Map<string, string>();
  const warn = (w: string) => {
    report.warnings.push(w);
    log(`seed: not done: ${w}`);
  };

  /** A logged-in client for a seeded trader: this run's sign-up session, else a PGP login with the saved key. */
  async function clientFor(loginName: string): Promise<SeedClient | null> {
    const have = clients.get(loginName);
    if (have) return have;
    const saved = ctx.saved.logins[loginName];
    const key = saved?.pgpPrivateKeys[0];
    if (saved?.kind !== 'trader' || key === undefined) return null;
    const c = new SeedClient(app, origin!);
    const s = await c.ok<{ challengeId: string; encryptedMessage: string }>('POST', '/v1/login/pgp/start', { key: await publicOf(key), loginName });
    const fin = await c.ok<{ status?: string }>('POST', '/v1/login/pgp/finish', { challengeId: s.challengeId, code: await pgpCode(s.encryptedMessage, key), deviceLabel: 'Staging seed' });
    // Logged in elsewhere (a phone holds the session): the login waits for that device's approval.
    if (fin?.status !== undefined && fin.status !== 'ok') throw new SeedStepError(`${loginName} is logged in elsewhere; the login waits for approval (log it out and run again)`);
    clients.set(loginName, c);
    return c;
  }

  // ── traders ──
  for (const t of SEED_TRADERS) {
    const existing = await accountIdByTradeTag(deps, t.tradeTag);
    if (existing !== null) {
      ids.set(t.loginName, existing);
      report.skipped.push(`trader ${t.tradeTag} exists`);
      continue;
    }
    try {
      const c = new SeedClient(app, origin);
      const key = await newPgp(t.tradeTag, deps.clock());
      const s = await c.ok<{ challengeId: string; encryptedMessage: string }>('POST', '/v1/register/pgp/start', {
        tradeTag: t.tradeTag, loginName: t.loginName, publicKey: key.publicKey,
      });
      await c.ok('POST', '/v1/register/pgp/finish', {
        challengeId: s.challengeId, code: await pgpCode(s.encryptedMessage, key.privateKey), deviceLabel: 'Staging seed', acceptedTerms: deps.config.termsVersion,
      });
      const login: SeedLogin = { kind: 'trader', tradeTag: t.tradeTag, loginName: t.loginName, vendor: t.vendor, pgpPrivateKeys: [key.privateKey], createdAt: deps.clock().toISOString() };
      // Saved at once: whatever fails next, this run's keys are not lost.
      ctx.saved.logins[t.loginName] = login;
      report.created.push(login);
      clients.set(t.loginName, c);
      // The first wallet and the authenticator app need no confirm inside sign-up's window.
      await c.ok('POST', '/v1/wallets', { app: 'cake', label: 'Staging wallet', address: await ctx.newAddress() });
      const totp = await c.ok<{ challengeId: string; secret: string }>('POST', '/v1/account/totp/start', {});
      await c.ok('POST', '/v1/account/totp/finish', { challengeId: totp.challengeId, code: totpNow(totp.secret, deps.clock()) });
      login.totpSecret = totp.secret;
      if (t.vendor) {
        // The real switch: a confirm with the PGP key, then PUT /v1/account/type.
        const cs = await c.ok<{ challengeId: string; encryptedMessage: string }>('POST', '/v1/confirm/pgp/start', { action: { kind: 'become-vendor' } });
        const { confirmToken } = await c.ok<{ confirmToken: string }>('POST', '/v1/confirm/pgp/finish', { challengeId: cs.challengeId, code: await pgpCode(cs.encryptedMessage, key.privateKey) });
        await c.ok('PUT', '/v1/account/type', { type: 'vendor', confirmToken });
      }
      ids.set(t.loginName, (await accountIdByTradeTag(deps, t.tradeTag))!);
      log(`seed: trader ${t.tradeTag}${t.vendor ? ' (vendor)' : ''}`);
    } catch (e) {
      warn(`trader ${t.tradeTag}: ${(e as Error).message}`);
    }
  }

  // ── offers ──
  const minAtomic = await readMinTradeAtomic(deps.db);
  // Fresh prices for the minimum-size check (polls never throw; a source that fails leaves its currency unpriced).
  await deps.prices.poll();
  for (const t of SEED_TRADERS.filter((x) => x.vendor && x.offers.length > 0)) {
    const accountId = ids.get(t.loginName);
    if (accountId === undefined) continue;
    const { rows } = await deps.db.query<{ side: string; method_id: string; currency: string }>(
      `select o.side, m.method_id, c.currency from offers o
         join offer_methods m on m.offer_id = o.id join offer_currencies c on c.offer_id = o.id
        where o.account_id = $1 and o.status = 'live'`,
      [accountId],
    );
    const have = new Set(rows.map((r) => `${r.side} ${r.method_id} ${r.currency}`));
    for (const offer of t.offers) {
      const label = `${t.tradeTag} ${offer.side} ${offer.methodId} ${offer.currency}`;
      if (have.has(`${offer.side} ${offer.methodId} ${offer.currency}`)) {
        report.skipped.push(`offer ${label} exists`);
        continue;
      }
      const market = deps.prices.current(offer.currency);
      if (market === null) {
        warn(`offer ${label}: no market price for ${offer.currency} now (the API's price sources), so the minimum trade size cannot be checked`);
        continue;
      }
      const min = Math.max(offer.min, minWholeUnits(minAtomic, market, offer.marginBps));
      const max = Math.max(offer.max, min * 3);
      try {
        const c = await clientFor(t.loginName);
        if (c === null) {
          warn(`offer ${label}: ${t.tradeTag} was made by an earlier run whose logins file was not given (--out)`);
          continue;
        }
        await c.ok('POST', '/v1/offers', {
          side: offer.side,
          currencies: [{ currency: offer.currency, bands: [{ min: String(min), max: String(max), marginBps: offer.marginBps, minTrades: null }] }],
          methods: [{ methodId: offer.methodId, adjustBps: 0, instructions: HOW_TO_PAY }],
          terms: offer.terms,
        });
        report.offersPosted++;
        log(`seed: offer ${label} (${min}-${max} ${offer.currency})`);
      } catch (e) {
        warn(`offer ${label}: ${(e as Error).message}`);
      }
    }
  }

  // ── the trade in progress and the dispute ──
  const tradeDeps = { db: deps.db, clock: deps.clock, publish: app.tradePublish };
  for (const p of SEED_TRADES) {
    const buyerId = ids.get(p.buyer);
    const sellerId = ids.get(p.seller);
    if (buyerId === undefined || sellerId === undefined) {
      warn(`${p.name}: a trader is missing`);
      continue;
    }
    const open = await deps.db.query<{ code: string }>(
      'select code from trades where buyer_account_id = $1 and seller_account_id = $2 and closed_at is null',
      [buyerId, sellerId],
    );
    if (open.rows.length > 0) {
      report.skipped.push(`${p.name} exists (${open.rows[0]!.code})`);
      continue;
    }
    try {
      const { rows: offers } = await deps.db.query<{ id: string }>(
        `select o.id from offers o join offer_methods m on m.offer_id = o.id join offer_currencies c on c.offer_id = o.id
          where o.account_id = $1 and o.side = 'sell' and o.status = 'live' and m.method_id = $2 and c.currency = $3
          order by o.created_at limit 1`,
        [sellerId, p.methodId, p.currency],
      );
      const offerId = offers[0]?.id;
      if (offerId === undefined) throw new SeedStepError(`no live ${p.methodId} ${p.currency} sell offer`);
      const buyer = await clientFor(p.buyer);
      const seller = await clientFor(p.seller);
      if (buyer === null || seller === null) throw new SeedStepError('a trader was made by an earlier run whose logins file was not given (--out)');
      const wallets = await buyer.ok<Array<{ id: string }>>('GET', '/v1/wallets');
      const walletId = wallets[0]?.id;
      if (walletId === undefined) throw new SeedStepError('the buyer has no wallet');
      let res: LightMyRequestResponse | null = null;
      for (let i = 0; i < 3; i++) {
        const d = await buyer.ok<{ rate: string | null; minFiatCents?: string | null }>('GET', `/v1/offers/${offerId}?method=${p.methodId}&currency=${p.currency}`);
        if (d.rate === null) throw new SeedStepError(`no rate for ${p.currency} now`);
        const rate: Price = { currency: p.currency, centsPerXmr: BigInt(d.rate) };
        const unit = 10n ** BigInt(currencyExponent(p.currency) ?? 2);
        let cents = BigInt(p.fiat) * unit;
        // At least the minimum trade size and the band's start, whichever is larger.
        const floor = fiatCents(minAtomic, rate) + unit;
        if (cents < floor) cents = floor;
        if (d.minFiatCents && BigInt(d.minFiatCents) > cents) cents = BigInt(d.minFiatCents);
        const amountAtomic = atomicForFiat(cents, rate);
        res = await buyer.call('POST', `/v1/offers/${offerId}/take`, {
          amountAtomic: amountAtomic.toString(), walletId, centsPerXmr: d.rate, fiatCents: fiatCents(amountAtomic, rate).toString(), methodId: p.methodId, currency: p.currency,
        });
        if (!(res.statusCode === 409 && (res.json() as { error?: string }).error === 'price-changed')) break;
      }
      if (res === null || res.statusCode >= 300) throw new SeedStepError(`take answered ${res?.statusCode} ${res?.body}`);
      const code = (res.json() as { code: string }).code;
      // The poster's side: the seller's refund wallet, from the "accepted your offer" sheet.
      const sellerWallets = await seller.ok<Array<{ id: string }>>('GET', '/v1/wallets');
      await seller.ok('POST', `/v1/trades/${code}/wallet`, { walletId: sellerWallets[0]!.id });
      // The escrow: set up and funded, as the moderation service's watcher would report it. The
      // address is throwaway and nobody watches it; no XMR moves.
      const t0 = await applyEvent(tradeDeps, code, { type: 'setup-done', escrowAddress: await ctx.newAddress() }, 'system');
      const funds = t0.sellerFundsAtomic;
      await applyEvent(tradeDeps, code, { type: 'chain', receivedAtomic: funds, unlockedAtomic: 0n, confirmations: 1 }, 'system');
      let state = (await applyEvent(tradeDeps, code, { type: 'chain', receivedAtomic: funds, unlockedAtomic: funds, confirmations: 10 }, 'system')).state as string;
      if (p.dispute) {
        await seller.ok('POST', `/v1/trades/${code}/dispute`, p.dispute);
        state = (await deps.db.query<{ state: string }>('select state from trades where code = $1', [code])).rows[0]!.state;
      }
      report.trades.push({ name: p.name, code, state });
      log(`seed: ${p.name} ${code} (${state})`);
    } catch (e) {
      warn(`${p.name}: ${(e as Error).message}`);
    }
  }

  // ── the moderator ──
  const staffExisting = await accountIdByTradeTag(deps, SEED_STAFF.tradeTag);
  if (staffExisting !== null) {
    report.skipped.push(`staff ${SEED_STAFF.tradeTag} exists`);
  } else {
    try {
      const login = await seedStaff(deps, SEED_STAFF);
      ctx.saved.logins[login.loginName] = login;
      report.created.push(login);
      log(`seed: staff ${SEED_STAFF.tradeTag} (${SEED_STAFF.role})`);
    } catch (e) {
      warn(`staff ${SEED_STAFF.tradeTag}: ${(e as Error).message}`);
    }
  }

  // Logged out: a login while the account holds a session elsewhere waits for that device's
  // approval, and nobody holds the seed's sessions.
  for (const c of clients.values()) await c.call('POST', '/v1/logout');
  return report;
}

/**
 * A moderator, as an invite's accept steps make one (staff/invites.ts): the names checked both
 * ways against traders, the account (kind staff, the Terms signed by typed name), two PGP keys
 * (a staff login pair, staff/login.ts `holdsLoginPair`), the staff row and `staff.joined`.
 */
async function seedStaff(deps: Deps, s: SeedStaff): Promise<SeedLogin> {
  const now = deps.clock();
  const names = await assertNewNames(deps.db, s.tradeTag, s.loginName);
  await assertStaffNameUnlike(deps.db, names.displayKey);
  const terms = assertTermsAccepted(deps, deps.config.termsVersion, { kind: 'typed', name: s.tradeTag });
  const keys = [await newPgp(s.tradeTag, now), await newPgp(`${s.tradeTag} second`, now)];
  await withTx(deps.db, async (c) => {
    const accountId = await createAccount(c, deps.config, { ...names, kind: 'staff', termsVersion: terms.version, termsSignature: terms.signature, now });
    for (const k of keys) {
      const fingerprint = (await openpgp.readKey({ armoredKey: k.publicKey })).getFingerprint();
      await insertPgpKey(c, deps.config, { accountId, fingerprint, armored: k.publicKey, now });
    }
    await c.query(
      `insert into staff_members (account_id, role, hours, grants, has_security_key, switched_off_at, joined_at)
       values ($1, $2, $3, '{}', false, null, $4)`,
      [accountId, s.role, JSON.stringify('any'), now],
    );
    await appendLog(c, { at: now, actor: { kind: 'staff', id: accountId, role: s.role }, tradeCode: null, action: 'staff.joined', detail: { staffId: accountId, role: s.role } });
  });
  return { kind: 'staff', tradeTag: s.tradeTag, loginName: s.loginName, role: s.role, pgpPrivateKeys: keys.map((k) => k.privateKey), createdAt: now.toISOString() };
}

// ── prices and addresses ─────────────────────────────────────────────────────

/**
 * `--fixed-prices`: market prices from fixed numbers instead of the API's price sources (an offline
 * staging box, and the test): XMR at $330.00, and USD to EUR, GBP and CAD at round rates. Two
 * identical sources, as the feed needs two that agree. Only the seed's own minimum-size check and
 * the seeded trades' locked rates use them; the running API keeps its own sources.
 */
export const FIXED_USD_CENTS_PER_XMR = 33_000n;
const FIXED_FX: Readonly<Record<string, string>> = { EUR: '0.92', GBP: '0.79', CAD: '1.37' };

export function fixedMarketPrices(clock: () => Date): MarketPrices {
  const xmr = (name: string) => ({ name, fetchQuotes: async () => [{ currency: 'USD', centsPerXmr: FIXED_USD_CENTS_PER_XMR }] });
  const fx = (name: string) => ({ name, fetchRates: async () => new Map(Object.entries(FIXED_FX).map(([c, r]) => [c, decimalToScaled(r)!])) });
  return createMarketPrices({
    xmr: createPriceFeed([xmr('fixed-a'), xmr('fixed-b')], { ...PRICE_FEED_DEFAULTS, clock }),
    fx: createFxRates([fx('fixed-a'), fx('fixed-b')], { clock }),
    clock,
  });
}

const NETWORK_TYPES: Record<Config['moneroNetwork'], MoneroNetworkType> = {
  mainnet: MoneroNetworkType.MAINNET,
  stagenet: MoneroNetworkType.STAGENET,
  testnet: MoneroNetworkType.TESTNET,
};

/** A fresh primary address on `network` whose keys are thrown away: nobody can spend what reaches it. */
export function throwawayAddresses(network: Config['moneroNetwork']): () => Promise<string> {
  return async () => {
    const w = await MoneroWalletKeys.createWallet({ networkType: NETWORK_TYPES[network] });
    const a = await w.getPrimaryAddress();
    await w.close();
    return a;
  };
}

// ── the guard ────────────────────────────────────────────────────────────────

/** This machine, by name or address. */
const LOOPBACK_HOSTS = new Set(['localhost', '::1', 'host.docker.internal']);
/** Docker Compose service names: they say nothing about which deployment, so the database name must. */
const SERVICE_HOSTS = new Set(['db', 'postgres', 'postgresql']);
/** Whole words that mark a staging or development host label or database name. */
const STAGING_WORDS = new Set(['staging', 'stage', 'stg', 'dev', 'test', 'sandbox', 'local']);
/** Connection-string query parameters that pg (pg-connection-string) lets override the URL's host, port or database. */
const OVERRIDING_PARAMS = new Set(['host', 'hostaddr', 'port', 'dbname', 'options']);

/** Whether `name` (a database name) has a staging word as one of its `_`, `-` or `.` separated parts. */
const nameLooksStaging = (name: string | null | undefined): boolean =>
  typeof name === 'string' && name.toLowerCase().split(/[_.-]/).some((w) => STAGING_WORDS.has(w));

/**
 * Why the seed refuses this environment, or null when it may run. NODE_ENV=production and a mainnet
 * API always refuse; `iKnow` (`--i-know`) overrides only the database-URL check, which reads the URL
 * exactly as pg does (pg-connection-string) and lets through only:
 * - this machine: localhost, 127.0.0.0/8, ::1, host.docker.internal, *.localhost;
 * - a Compose service name (db, postgres, postgresql) or a Unix socket, when the database name has a
 *   staging word (staging, stage, stg, dev, test, sandbox, local) as a whole part;
 * - a host with a staging word as a whole label, not counting the last (the TLD, so `.dev` is not one).
 * It refuses any host with a label containing `prod` or `live`, a URL carrying `host`, `hostaddr`,
 * `port`, `dbname` or `options` parameters (they override the URL's own host and database), and more
 * than one host.
 */
export function seedRefusal(env: Record<string, string | undefined>, network: string, iKnow: boolean): string | null {
  if ((env.NODE_ENV ?? '').trim().toLowerCase() === 'production') return 'NODE_ENV is production (--i-know does not override this)';
  if (network.trim().toLowerCase() === 'mainnet') return 'X2F_MONERO_NETWORK is mainnet (--i-know does not override this)';
  if (iKnow) return null;
  return databaseUrlRefusal(env.DATABASE_URL ?? '');
}

function databaseUrlRefusal(raw: string): string | null {
  if (!/^postgres(?:ql)?:\/\//i.test(raw)) return 'DATABASE_URL is missing or not a postgres:// URL';
  let parsed: ReturnType<typeof parseConnectionString>;
  let params: URLSearchParams;
  try {
    parsed = parseConnectionString(raw);
    params = new URL(raw).searchParams;
  } catch {
    return 'DATABASE_URL is malformed';
  }
  for (const k of params.keys()) {
    if (OVERRIDING_PARAMS.has(k.toLowerCase())) return `DATABASE_URL carries a ${k} parameter, which overrides its host or database`;
  }
  const host = (parsed.host ?? '').trim().toLowerCase();
  const database = parsed.database ?? null;
  if (host === '') return 'DATABASE_URL names no host';
  if (host.includes(',')) return 'DATABASE_URL names more than one host';
  if (host.startsWith('/')) {
    return nameLooksStaging(database) ? null : `the database ${database ?? '(none)'} on a Unix socket does not look local or staging`;
  }
  const labels = host.replace(/^\[|\]$/g, '').split('.');
  if (labels.some((l) => l.includes('prod') || l.includes('live'))) return `the database host ${host} looks like production`;
  if (LOOPBACK_HOSTS.has(host) || host === '[::1]' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) || host.endsWith('.localhost')) return null;
  if (SERVICE_HOSTS.has(host)) {
    return nameLooksStaging(database) ? null : `the database host ${host} is a service name and the database ${database ?? '(none)'} does not look staging`;
  }
  // A staging word as a whole label, the TLD left out; a database name never vouches for a remote host.
  if (labels.slice(0, -1).some((l) => STAGING_WORDS.has(l))) return null;
  return `the database host ${host} does not look local or staging`;
}
