import type { PayrollWallet } from './staff/payrollWallet.js';
import type { EarningsWatch, IncomeSource } from './staff/earnings.js';
import fastifyCookie from '@fastify/cookie';
import { accountLienRoutes } from './disputes/lienRoutes.js';
import { accountLienGraceRoutes } from './disputes/lienGrace.js';
import Fastify, { LogController, type FastifyError, type FastifyInstance, type FastifyRequest } from 'fastify';
import type pg from 'pg';
import type { Config } from './config.js';
import { methodRoutes } from './auth/methods.js';
import { originHook } from './auth/origin.js';
import { nameCheckRoutes } from './auth/nameCheck.js';
import { pgpRoutes, type PgpSigner } from './auth/pgp.js';
import { assetLinksRoute } from './auth/assetLinks.js';
import { badgeRoutes } from './reputation/badgeRoutes.js';
import { profileRoutes } from './reputation/profile.js';
import { recordRoutes } from './reputation/record.js';
import { recoveryRoutes } from './auth/recovery.js';
import { approvalRoutes } from './auth/approval.js';
import { chatKeyRoutes } from './auth/chatKeys.js';
import { TRADER_LOGIN_KINDS, TRADER_REALM, logoutRoute, requireSession, runsWithSession, type SessionRealm } from './auth/sessions.js';
import { deviceBoundRoutes, sessionKeyHook } from './auth/deviceBound.js';
import { totpRoutes } from './auth/totp.js';
import { webauthnLoginRoutes, webauthnRoutes } from './auth/webauthn.js';
import type { TxConfirmations } from './trades/chain.js';
import { startCancelReturnWatch } from './trades/cancelReturn.js';
import { confirmationsRoute, tradeRoutes } from './trades/routes.js';
import { tradeListRoute } from './trades/list.js';
import { disputeRoutes } from './disputes/routes.js';
import { complyRoutes } from './disputes/comply.js';
import type { TxProofCheck } from './disputes/txProof.js';
import { takeRoutes } from './trades/take.js';
import type { TradePublisher } from './trades/store.js';
import { walletRoutes } from './wallets/routes.js';
import { methodListRoutes, type LiveOfferStats } from './methods/routes.js';
import { tradeViewProfile } from './methods/profiles.js';
import { offerRoutes } from './offers/routes.js';
import { awayRoutes } from './offers/away.js';
import { reviewRoutes } from './reviews/routes.js';
import { blurCheckRoutes } from './proof/blurCheck.js';
import { tradedTotalRoutes } from './traders/tradedTotal.js';
import { nudgeRoutes, type NudgeWiring } from './nudge/routes.js';
import { newsRoutes } from './news/routes.js';
import { maintenanceGate, siteRoutes } from './site/routes.js';
import { feedbackFormRoutes } from './feedback/form.js';
import { ticketTraderRoutes } from './tickets/traderRoutes.js';
import { compromisedReportRoute } from './tickets/compromisedRoutes.js';
import { feedbackRoutes } from './feedback/mood.js';
import { pastRepRoutes } from './pastrep/routes.js';
import type { MarketPrices } from './price/market.js';
import { priceRoutes } from './price/routes.js';
import { ApiError } from './errors.js';
import { LIEN_BUSY_RETRY_SECONDS, LienHoldsGrew } from './disputes/lien.js';
import { accountRoutes } from './routes/account.js';
import { traderBanRoutes } from './staff/bans.js';
import { teamRoutes } from './routes/team.js';
import { installRefusalAudit, teamAuditRoutes } from './routes/teamAudit.js';
import { accountTypeRoutes } from './routes/accountType.js';
import { deleteAccountRoutes } from './account/delete.js';
import { jabberRoutes } from './jabber/routes.js';
import type { JabberSender } from './jabber/sender.js';
import { noteRoutes } from './team/notes.js';
import { escrowSyncRoutes } from './escrowSync/routes.js';
import { tradeIdentityRoutes } from './trades/identity.js';
import { escrowBackupRoutes } from './trades/backupRoutes.js';
import { chatRoutes } from './chat/routes.js';
import { proofRoutes } from './proofs/routes.js';
import { newBudgets, type Budgets } from './limits.js';
import { addSecurityHeaders, clientErrorHandler, frameworkErrors } from './static/serve.js';
import { EventBus, type EventBusOptions } from './events/bus.js';
import { eventRoutes, type EventStreamOptions } from './events/routes.js';
import { tradeEventPublisher } from './events/tradePublisher.js';
import { pushRoutes } from './push/routes.js';
import { sendPush, webPushTransport, type PushKind, type PushOptions, type PushTransport } from './push/send.js';

// Interface-only stubs, filled in by the task named on each; their shapes follow the plan text.
/**
 * Task 12: Monero payout address check for the configured network. Async because monero-ts's
 * `MoneroUtils.isValidAddress` is (it runs in its WebAssembly task queue).
 */
export interface AddressValidator {
  check(address: string): Promise<'ok' | 'invalid' | 'integrated'>;
}
/**
 * Task 8: FIDO metadata snapshot and AAGUID allowlists for staff and owner keys. `kind` picks the
 * allowlist: the owner's (YubiKey 5 on firmware 5.7 or newer) or staff's (certified YubiKey 5, the
 * Yubico Security Key series, Google Titan), owner's rules of 2026-10-20.
 */
export interface AttestationPolicy {
  init(): Promise<void>;
  isAllowed(aaguid: string, fmt: string, kind: 'owner' | 'staff'): boolean;
}
/** Task 7: the official X2F PGP signing key (R7). */
export type { PgpSigner } from './auth/pgp.js';

export interface Deps {
  config: Config;
  db: pg.Pool;
  clock: () => Date;
  addresses: AddressValidator;
  attestation: AttestationPolicy;
  pgpSigner: PgpSigner;
  /** Plan 3 Task 3: market prices, XMR/USD median × exchange rate, with price health (`main.ts` starts polling). */
  prices: MarketPrices;
  /** Live-offer counts for `/v1/methods`; default Task 4's, from the `offers` table (offers/routes.ts `liveOfferStats`). */
  liveOffers?: LiveOfferStats;
  /** Task 26: shared-context check (Tasks 6, 20), SSE publish and Web Push (Task 19). */
  nudges: NudgeWiring;
  /**
   * Owner rule p5-7: X2F's Jabber sender (the XMPP account in `config.xmpp`, jabber/xmpp.ts; tests
   * pass a fake). Without it the Jabber set-up answers 503 `jabber-unavailable`.
   */
  jabberSender?: JabberSender;
  /**
   * Plan 4 Task 12 (A6): checks a seller's payment proof on X2F's own node (disputes/txProof.ts).
   * Without it a proof is answered 503 `node-unavailable`, never accepted.
   */
  txProof?: TxProofCheck;
  /**
   * Owner 26 Nov 2026: X2F's hot payroll wallet (staff/payrollWallet.ts, `X2F_PAYROLL_WALLET_RPC_URL`).
   * It pays staff at clock-out and sweeps its excess to the fee wallet. Without it payouts wait
   * `waiting-send` and a due sweep moves nothing.
   */
  payrollWallet?: PayrollWallet;
  /**
   * Plan 4 Task 9: the fee wallet seen through its view-only key (staff/feeViewWallet.ts,
   * `X2F_FEE_WALLET_VIEW_KEY`): it lists what arrived and can never spend. Without it the owner's
   * earnings show the payroll wallet and the books alone.
   */
  feeWalletView?: IncomeSource;
  /**
   * Plan 4 Task 9: the owner's earnings watch (staff/earnings.ts `startEarnings`), which reads the
   * fee and payroll wallets every 10 minutes. The staff API starts one from `feeWalletView` and
   * `payrollWallet` when none is given (tests pass their own).
   */
  earnings?: EarningsWatch;
}

declare module 'fastify' {
  interface FastifyInstance {
    /** Per-app request budgets on `deps.clock` (P2-I8). */
    budgets: Budgets;
    /** The app's dependencies, for hooks that receive only the request (`requireSession`, the origin check). */
    deps: Deps;
    /** Task 19: live events to each account's own open streams (`publish`, `delivered`). */
    events: EventBus;
    /** Task 19: the generic Web Push (`send(accountId, kind)`; true when a push service answered 201). */
    push: { send(accountId: string, kind: PushKind, opts?: PushOptions): Promise<boolean> };
    /** Task 19's trade event delivery, for system events applied outside the trade routes (hold model v3: held trades paused and resumed). */
    tradePublish: TradePublisher;
    /**
     * Every route other than GET (and HEAD) that runs behind `requireSession`, as `METHOD /path`
     * (Tasks 16-17 review round 5 M1: the tripwire that each is classified, `LIVE_SESSION_ROUTES` or
     * `LIVE_SESSION_EXEMPT`, reads it).
     */
    sessionWriteRoutes: readonly string[];
    /** Plan 4 Task 4: which app's sessions this instance reads and writes (its cookie name and `sessions.app`). */
    sessionRealm: SessionRealm;
  }
}

export interface BuildOptions {
  /** Where log lines go (default stdout); tests capture them. */
  logStream?: { write(line: string): void };
  /** Task 19: stream caps, heartbeat and stream lifetime (defaults in events/). */
  events?: EventBusOptions & EventStreamOptions;
  /** Task 19: where pushes go (default web-push); tests pass a fake push service. */
  pushTransport?: PushTransport;
  /** Trade event delivery after commit; default Task 19's `tradeEventPublisher` (SSE, Web Push, final alert). */
  tradePublish?: TradePublisher;
  /** Plan 3 Task 24: confirmations from X2F's own node; without it the released screen's count is unknown. */
  txConfirmations?: TxConfirmations;
}

export const BODY_LIMIT = 16 * 1024;

/** Spread into `app.listen()`: the default "Server listening at http://host:port" names the bind address. */
export const LISTEN_OPTIONS = { listenTextResolver: () => 'listening' };

/** R5: a request in a log line is its method and route pattern, nothing else. */
function logRequest(req: FastifyRequest): { method?: string; route?: string } {
  const out: { method?: string; route?: string } = {};
  if (typeof req.method === 'string') out.method = req.method;
  const route = req.routeOptions?.url;
  if (typeof route === 'string') out.route = route;
  return out;
}

/**
 * An error in a log line is its class name and code only. Its message, stack and fields such as
 * Postgres' `detail` ("Key (col)=(value)") or fastify's "already sent ... in /url" can quote row
 * values, URLs and trade codes.
 */
function logError(e: unknown): { type: string; code?: string } {
  const out: { type: string; code?: string } = { type: e instanceof Error ? e.name : 'Error' };
  const code = (e as { code?: unknown } | null)?.code;
  if (typeof code === 'string') out.code = code;
  return out;
}

export const WITHHELD_MESSAGE = 'message withheld (may contain a URL)';

/**
 * pino hook run on every log call. A string argument with '/' or '?' (a URL, a path, a query) is
 * replaced; and a call with an error but no message gets a fixed one, because pino would otherwise
 * copy `err.message` into `msg`.
 */
function logMethod(this: unknown, args: unknown[], method: (...a: unknown[]) => void): void {
  const out = args.map((a) => (typeof a === 'string' && /[/?]/.test(a) ? WITHHELD_MESSAGE : a));
  const first = out[0];
  if (first !== null && typeof first === 'object' && typeof out[1] !== 'string' && (first instanceof Error || 'err' in first)) {
    out.splice(1, 0, 'error');
  }
  method.apply(this, out);
}

/**
 * The Fastify instance both APIs start from (the trader API and Plan 4's staff API): R5 logging,
 * the body limit and the framework error answers.
 */
export function newFastify(logStream?: { write(line: string): void }): FastifyInstance {
  const app = Fastify({
    // R5: no request logging, no proxy trust (so no forwarded addresses), and a request
    // serializer that keeps only the method and the route pattern: never the URL (it can carry
    // trade codes), the caller's address or port, or the Host header.
    // (`logController` is fastify 5.12's replacement for the deprecated top-level `disableRequestLogging`.)
    logController: new LogController({ disableRequestLogging: true }),
    bodyLimit: BODY_LIMIT,
    // Malformed URLs are refused before onRequest runs; this keeps the headers and hides the path (P3-I15).
    frameworkErrors,
    // HTTP that cannot be parsed at all (bad request line, oversized headers) gets the headers too.
    clientErrorHandler,
    logger: {
      level: 'info',
      base: null, // drops pino's default pid and machine hostname
      serializers: {
        req: logRequest,
        res: (res) => ({ statusCode: res.statusCode }),
        // Typed by fastify as returning message and stack; leaving them out is the point.
        err: logError as unknown as (e: FastifyError) => { type: string; message: string; stack: string },
        error: logError,
      },
      hooks: { logMethod },
      redact: { paths: ['req.body', 'req.headers.cookie', 'res.headers["set-cookie"]'], censor: '[redacted]' },
      ...(logStream ? { stream: logStream } : {}),
    },
  });
  return app;
}

/** JSON 404s, `ApiError` answers and fixed answers for everything else (both APIs). */
export function installErrorAnswers(app: FastifyInstance): void {
  app.setNotFoundHandler((_req, reply) => {
    void reply.code(404).send({ error: 'not-found' });
  });

  app.setErrorHandler((thrown: FastifyError | ApiError | LienHoldsGrew, req, reply) => {
    // A dispute or lien change whose recovery holds kept growing under it (retryLienHolds gave up):
    // nothing was written, and the same request goes through once the takes settle. 503 to try again.
    if (thrown instanceof LienHoldsGrew) req.log.warn({ tradeCodes: thrown.codes }, 'lien busy: recovery holds kept growing');
    const err = thrown instanceof LienHoldsGrew ? new ApiError(503, 'lien-busy', { retryAfterSeconds: LIEN_BUSY_RETRY_SECONDS }) : thrown;
    if (err instanceof ApiError) {
      req.apiErrorCode = err.code;
      const retry = err.extra?.retryAfterSeconds;
      if (typeof retry === 'number') void reply.header('retry-after', String(retry));
      return reply.code(err.status).send({ ...err.extra, error: err.code });
    }
    const status = typeof err.statusCode === 'number' ? err.statusCode : 500;
    if (status === 415) return reply.code(415).send({ error: 'unsupported-media-type' });
    if (status >= 400 && status < 500) return reply.code(status).send({ error: 'bad-request' });
    req.log.error({ req, err }, 'request failed');
    return reply.code(500).send({ error: 'internal' });
  });
}

export async function buildApi(deps: Deps, options: BuildOptions = {}): Promise<FastifyInstance> {
  const app = newFastify(options.logStream);

  app.decorate('budgets', newBudgets(deps.clock));
  app.decorate('deps', deps);
  const events = new EventBus(options.events);
  app.decorate('events', events);
  const transport = options.pushTransport ?? webPushTransport;
  app.decorate('push', {
    send: (accountId: string, kind: PushKind, opts?: PushOptions) => sendPush({ db: deps.db, clock: deps.clock, config: deps.config, transport, log: app.log }, accountId, kind, opts),
  });
  // Plan 3, Task 6/19: one trade event publisher for every route that applies trade events.
  const tradePublish = options.tradePublish ?? tradeEventPublisher({ events, push: app.push });
  app.decorate('tradePublish', tradePublish);
  app.decorate('sessionRealm', TRADER_REALM);
  app.decorateRequest('auth', null as never);
  app.decorateRequest('confirmedAction', null);
  await app.register(fastifyCookie);

  // Referrer-Policy, COOP, HSTS and nosniff on every response, errors and 404s included (P3-I15).
  app.addHook('onRequest', addSecurityHeaders);

  // API answers carry secrets (confirm tokens, recovery codes, TOTP secrets, login challenges) and
  // private account data: never stored by a browser cache or a proxy.
  app.addHook('onRequest', (req, reply, done) => {
    // The raw URL can spell /v1 with percent-escapes (/%761/...); the router decodes them, so the
    // matched route pattern and the decoded path count too.
    let decoded = req.url;
    try {
      decoded = decodeURIComponent(req.url);
    } catch {
      // Undecodable: the framework error path answers it.
    }
    if (req.url.startsWith('/v1/') || decoded.startsWith('/v1/') || req.routeOptions.url?.startsWith('/v1/')) {
      void reply.header('cache-control', 'no-store');
    }
    done();
  });

  // CSRF: before any body is parsed, unsafe methods need an exact configured Origin (Task 4).
  app.addHook('onRequest', originHook);
  // S-085 review S5: a malformed X2F-Session-Key is refused before any login factor is checked.
  app.addHook('onRequest', sessionKeyHook);

  // Plan 4, Task 8: while maintenance is on, every /v1/* route but GET /v1/site answers 503 `maintenance`.
  app.addHook('onRequest', maintenanceGate);

  // Only JSON bodies: the built-in text/plain parser would let a cross-site form post a JSON body.
  app.removeContentTypeParser('text/plain');

  installErrorAnswers(app);
  // Team audit v2: a member's refused request goes in the team log (after the answer).
  installRefusalAudit(app);

  // Review round 5 M1: records each route that writes with a session (registered below).
  const sessionWriteRoutes: string[] = [];
  app.decorate('sessionWriteRoutes', sessionWriteRoutes);
  app.addHook('onRoute', (r) => {
    if (!runsWithSession(r.preHandler)) return;
    for (const m of [r.method].flat()) if (m !== 'GET' && m !== 'HEAD') sessionWriteRoutes.push(`${m} ${r.url}`);
  });

  app.get('/healthz', async () => ({ ok: true }));
  // Native Android passkeys: the Digital Asset Links file (404 unless X2F_ANDROID_PACKAGE is set).
  assetLinksRoute(app);
  // Plan 4, Task 8: the banner, the emergency stop and maintenance. Only an inside session (requireInside)
  // sees them in full; anyone else gets only whether maintenance is on, and its kind (front door, 8 Nov 2026).
  siteRoutes(app);
  logoutRoute(app);
  // The sign-up's live "is available" tick for the private username (limits in nameCheck.ts).
  nameCheckRoutes(app);
  await pgpRoutes(app);
  totpRoutes(app);
  recoveryRoutes(app);
  methodRoutes(app);
  // Task 11: account overview, sessions, alerts and Terms.
  accountRoutes(app);
  // Plan 4 Task 27: the trader's own ban notice (staff/bans.ts).
  traderBanRoutes(app);
  // Owner 2 Nov 2026: Trader and Vendor accounts.
  accountTypeRoutes(app);
  // Plan 7 Task 18: Delete my account.
  deleteAccountRoutes(app);
  // Plan 2 Task 16: new-device approval (the new device's poll and the logged-in device's decision).
  approvalRoutes(app);
  // J-23 groundwork: the chat-key courier between a person's own strong devices (ciphertext only).
  chatKeyRoutes(app);
  // S-085: the bound-cookie renewal (off unless X2F_DEVICE_BOUND_SESSIONS=on). Any live session of
  // the account, a member's, a recovery or held one, or one on stale Terms; touches nothing.
  deviceBoundRoutes(app);
  // Task 8: WebAuthn sign-up, confirm, add-key, and the login mount (by login name + discoverable).
  // Staff accounts log in only on the staff API (owner 2026-11-03): see `TRADER_LOGIN_KINDS`.
  webauthnRoutes(app);
  await app.register(webauthnLoginRoutes, { prefix: '/v1/login/webauthn', kinds: [...TRADER_LOGIN_KINDS] });
  // Task 12: payout wallets and the 24-hour wait (traders only).
  walletRoutes(app);
  // Plan 3 Task 3: method lists, suggestions and the price; the owner's price health. Browsing (the methods,
  // the offers and the price) is behind the front door: requireInside (owner, 8 Nov 2026).
  methodListRoutes(app);
  offerRoutes(app);
  // Owner 26 Nov 2026: the Away switch (pauses my live offers, then turns back on the ones it paused).
  awayRoutes(app);
  priceRoutes(app);
  // Plan 3 Task 19: live events (SSE) and generic Web Push subscriptions.
  eventRoutes(app, events, options.events);
  pushRoutes(app);
  // Plan 3, Task 6: the trade view and the participants' events route; Task 19 delivers its events;
  // Task 3's method profile in the view (`tradeViewProfile`: method-level copy only).
  tradeRoutes(app, { publish: tradePublish, profile: tradeViewProfile, ...(options.txConfirmations ? { txConfirmations: options.txConfirmations } : {}) });
  // GET /v1/trades: the account's own trades list (register D-005).
  tradeListRoute(app);
  // Plan 3, Task 27: opening a dispute, its status and the appeal (Plan 4 adds the staff side); same publisher.
  disputeRoutes(app, { publish: tradePublish });
  complyRoutes(app);
  // Plan 3, Task 5: taking an offer, and the poster's wallet for the new trade.
  takeRoutes(app);
  // Lien recovery (owner 16 Nov 2026): what this account owes and is owed.
  accountLienRoutes(app);
  // Owner 26 Nov 2026: the person owed confirms they were paid the agreed way (a grace lien).
  accountLienGraceRoutes(app);
  // Plan 3 Task 8: a trade's participant identities and the moderation attestation (traders only).
  tradeIdentityRoutes(app);
  // Plan 6 Task 18: the trader's escrow-key backup, encrypted on the device to their own PGP key.
  escrowBackupRoutes(app);
  chatRoutes(app);
  // Plan 5 Task 14: proof ciphertexts (proofs/routes.ts).
  proofRoutes(app);
  // Plan 3, Task 26: nudges, nudge settings and blocks.
  nudgeRoutes(app);
  // Plan 3, Task 24: the released screen's live confirmations from X2F's own node.
  confirmationsRoute(app, options.txConfirmations, tradePublish);
  // Plan 4, Task 28: the News inbox, behind the front door (requireInside, owner 8 Nov 2026).
  newsRoutes(app);
  // Plan 3 Task 39 (owner 2026-10-29): records when a buyer's cancel refund is fully confirmed, so
  // the seller's Confirm cancel is available and the 48-hour auto-close starts (cancelReturn.ts).
  if (options.txConfirmations) {
    const stopWatch = startCancelReturnWatch({ db: deps.db, clock: deps.clock, publish: tradePublish }, options.txConfirmations, (err) =>
      app.log.error({ err }, 'cancel return watch failed'),
    );
    app.addHook('onClose', async () => {
      await stopWatch();
    });
  }
  // Plan 5, Task 21: the feedback form every "can't do that" popup links to.
  feedbackFormRoutes(app);
  // Plan 5, Task 3: reviews with blind reveal (the gate is wired into the take and wallet routes).
  reviewRoutes(app);
  blurCheckRoutes(app);
  // C12b: the opt-in "traded to date" line's setting.
  tradedTotalRoutes(app);
  // Plan 5, Task 10: past reputation claims proven by a PGP signature.
  pastRepRoutes(app);
  // Plan 5, Task 5: public profiles and badge settings; Task 12: the signed reputation record.
  profileRoutes(app);
  badgeRoutes(app);
  recordRoutes(app);
  // Plan 2, Task 18: team members (invites, the member's sign-up, roles, the owner's audit log).
  teamRoutes(app);
  // Team audit v2 (migration 855): the team log's reading, integrity and export routes.
  teamAuditRoutes(app);
  // Owner rule p5-7: secure Jabber account-change alerts (boards JabberSetup, Alerts).
  jabberRoutes(app);
  // Job 1c (J-10, S-094): notes on traders.
  noteRoutes(app);
  // Plan 3 Task 42, first part (owner 26 Nov 2026, migration 864): the end-to-end encrypted escrow-key copies.
  escrowSyncRoutes(app);
  // Plan 5, Task 4: platform feedback, the one-tap "How's X2F doing?" prompt.
  feedbackRoutes(app);
  // Plan 4, Task 30: a trader's support tickets to X2F staff (the staff side is staffTicketRoutes).
  ticketTraderRoutes(app);
  // D-059: "My account has been compromised", the no-login report and the full lockout it starts.
  compromisedReportRoute(app, { publish: tradePublish });

  return app;
}
