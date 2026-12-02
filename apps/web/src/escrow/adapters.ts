/**
 * The escrow runtime's reading of the API: the TradeView fields it reads (Task 6,
 * `apps/api/src/trades/view.ts`) and the trade, identity and attestation routes (Tasks 6 and 8).
 * The attestation, its terms check, the check words and the identity proof come from
 * `@x2f/trade` (Task 8).
 */
import { MAX_PAY_WINDOW_MIN, SETTLE_KINDS, type SettleKind, type TradeState } from '@x2f/trade';

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

// ── Task 6: TradeView ────────────────────────────────────────────────────────

const STATES: readonly TradeState[] = ['setup', 'funding', 'securing', 'secured', 'paid', 'settling', 'released', 'refunded', 'lapsed', 'cancelled', 'disputed'];

/**
 * The parts of `GET /v1/trades/:code` the escrow runtime reads (bigints arrive as decimal strings).
 * Checked against the real Task 6 TradeView. It carries no payout address on purpose: this device's
 * own address is verified through the attestation (`wrong-terms`) and in runtime.ts at the settle
 * points, never from the API view.
 */
export interface EscrowTradeView {
  role: 'buyer' | 'seller';
  state: TradeState;
  poster: 'seller' | 'buyer';
  amountAtomic: bigint;
  /** The locked rate and the offer maximum, fixed at take (OD-5, Revision 2026-10-20). */
  currency: string;
  centsPerXmr: bigint;
  maxFiatCents: bigint;
  settling: SettleKind | null;
  /** GUESS (Task 2's Trade field): who has a mutual-cancel proposal standing, if anyone. */
  cancelProposedBy: 'buyer' | 'seller' | null;
  paidAt: string | null;
  /**
   * The buyer's time to pay in minutes the view shows (owner p9-6), or null when the view has none
   * or not a whole number of minutes from 1 to MAX_PAY_WINDOW_MIN. The runtime refuses null
   * (`deal-mismatch`: the web and the API ship together, so only a lying API leaves it out), and
   * the attested `payWindowMin` must equal it (runtime.ts, `wrong-terms`).
   */
  payWindowMin: number | null;
  /** The payment method chosen at take, as the view shows it, or null when it has none; the attested `deal.methodId` must equal it (runtime.ts). */
  methodId: string | null;
  /**
   * When the trade was taken, as the view shows it (an ISO time), or null when it has none. The
   * attestation must not be older than it (review multisig-vs-RetoSwap F5, runtime.ts, `bad-time`).
   */
  takenAt: string | null;
  /**
   * The payment instructions locked at take, as the (unsigned) view shows them: null before the
   * escrow is secured, '' when the offer gave none. Never shown as such: runtime.ts passes them on
   * (`EscrowStatus.paymentInstructions`) only when they hash to the attested
   * `terms.deal.instructionsSha256` (Task 34 review I1, restored after J-16).
   */
  paymentInstructions: string | null;
  /**
   * Review M1: the view carried a `paymentInstructions` that is neither text nor null (a number, an
   * object, ...): malformed, never read as "none". The runtime counts it as a mismatch.
   */
  instructionsMalformed: boolean;
  /** Review M1: the escrow has been secured per the view (`securedAt` set); from then on the view must carry the instructions. */
  securedSeen: boolean;
  /**
   * Settled-without-device proof, phase 2: the API recorded this trade's `settled` report after the
   * settled statement shipped (`settledStatementExpected` true), so a signed statement is due for it.
   * Only ever adds the expectation: the device also expects one by itself for a trade attested after
   * SETTLED_STATEMENT_REQUIRED_FROM (runtime.ts `statementExpected`), whatever this says. False when absent.
   */
  settledStatementExpected: boolean;
}

/**
 * The most payment instructions a trade can lock (migration 490: `char_length(method_instructions) <= 1000`).
 * Postgres counts characters (code points), so the limit here is in code points, not UTF-16 units.
 */
export const MAX_INSTRUCTIONS_CHARS = 1000;

/**
 * The view's payment instructions as text, or null when they are not text or are longer than any
 * trade can lock (re-verify R2: a longer value is malformed, so a lying API cannot hand the
 * runtime megabytes to hash and keep).
 */
function instructionsText(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  if (v.length <= MAX_INSTRUCTIONS_CHARS) return v;
  if (v.length > 2 * MAX_INSTRUCTIONS_CHARS) return null;
  let n = 0;
  for (const _ of v) if (++n > MAX_INSTRUCTIONS_CHARS) return null;
  return v;
}

const big = (v: unknown): bigint | null => (typeof v === 'string' && /^(?:0|[1-9]\d{0,30})$/.test(v) ? BigInt(v) : null);

/** Reads a TradeView, or null if it lacks what the runtime needs. */
export function parseTradeView(v: unknown): EscrowTradeView | null {
  if (!isRecord(v)) return null;
  const lockedRate = isRecord(v.lockedRate) ? v.lockedRate : null;
  const amountAtomic = big(v.amountAtomic);
  const centsPerXmr = big(lockedRate?.centsPerXmr);
  const maxFiatCents = big(v.maxFiatCents);
  if (v.role !== 'buyer' && v.role !== 'seller') return null;
  if (v.poster !== 'buyer' && v.poster !== 'seller') return null;
  if (typeof v.state !== 'string' || !STATES.includes(v.state as TradeState)) return null;
  if (amountAtomic === null || amountAtomic <= 0n || centsPerXmr === null || maxFiatCents === null) return null;
  if (typeof lockedRate?.currency !== 'string') return null;
  const settling = typeof v.settling === 'string' && (SETTLE_KINDS as readonly string[]).includes(v.settling) ? (v.settling as SettleKind) : null;
  return {
    role: v.role,
    state: v.state as TradeState,
    poster: v.poster,
    amountAtomic,
    currency: lockedRate.currency,
    centsPerXmr,
    maxFiatCents,
    settling,
    cancelProposedBy: v.cancelProposedBy === 'buyer' || v.cancelProposedBy === 'seller' ? v.cancelProposedBy : null,
    paidAt: typeof v.paidAt === 'string' ? v.paidAt : null,
    payWindowMin:
      typeof v.payWindowMin === 'number' && Number.isSafeInteger(v.payWindowMin) && v.payWindowMin >= 1 && v.payWindowMin <= MAX_PAY_WINDOW_MIN ? v.payWindowMin : null,
    methodId: typeof v.methodId === 'string' && v.methodId.length > 0 ? v.methodId : null,
    takenAt: typeof v.takenAt === 'string' ? v.takenAt : null,
    paymentInstructions: instructionsText(v.paymentInstructions),
    instructionsMalformed: v.paymentInstructions !== undefined && v.paymentInstructions !== null && instructionsText(v.paymentInstructions) === null,
    securedSeen: typeof v.securedAt === 'string',
    settledStatementExpected: v.settledStatementExpected === true,
  };
}

// ── Tasks 6 and 8: the routes the runtime calls ─────────────────────────────

/** The longest one escrow API call may take (headers and body) before it fails and is retried. */
export const ESCROW_API_TIMEOUT_MS = 15_000;

/**
 * The escrow runtime's API calls over a same-origin fetch (the worker's own; no redirects, the
 * page's api() handles Terms and wallet redirects). The Task 8 routes' answers: identity 201
 * (409 `identity-exists` counts as registered; 409 `identity-conflict`, the other slot holds this
 * key, is thrown with that code and is final), attestation 200 `{ attestation, sig }`, 202 while it
 * is not ready, or 409 `attestation-refused` or `trade-closed` (thrown, final).
 */
export function httpEscrowApi(f: typeof fetch = (u, i) => fetch(u, i), timeoutMs = ESCROW_API_TIMEOUT_MS) {
  const path = (code: string, rest = ''): string => `/v1/trades/${encodeURIComponent(code)}${rest}`;
  // Bounded (the escrow loop's tick waits on getTrade): an API that never answers is a failed call,
  // read again on the next tick, never a tick that waits for good.
  const call = async (url: string, init: RequestInit = {}): Promise<Response> =>
    f(url, {
      ...init,
      credentials: 'same-origin',
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { accept: 'application/json', ...(init.body ? { 'content-type': 'application/json' } : {}) },
    });
  const fail = async (res: Response): Promise<never> => {
    const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
    throw Object.assign(new Error(`api ${res.status}`), { status: res.status, code: typeof body?.error === 'string' ? body.error : 'internal' });
  };
  return {
    async getTrade(code: string): Promise<unknown> {
      const res = await call(path(code));
      return res.ok ? res.json() : fail(res);
    },
    async registerIdentity(code: string, body: { signPublic: string; boxPublic: string; proof: string }): Promise<void> {
      const res = await call(path(code, '/identity'), { method: 'POST', body: JSON.stringify(body) });
      if (res.ok) return;
      if (res.status === 409) {
        const b = (await res.clone().json().catch(() => null)) as { error?: unknown } | null;
        if (b?.error === 'identity-exists') return;
      }
      await fail(res);
    },
    /** Haveno review finding 2: GET /v1/trades/:code/ruling-statement; null while it answers 204. */
    async getRulingStatement(code: string): Promise<{ statement: unknown; sig: unknown } | null> {
      const res = await call(path(code, '/ruling-statement'));
      if (res.status === 204) return null;
      if (!res.ok) return fail(res);
      const b = (await res.json()) as { statement?: unknown; sig?: unknown } | null;
      return { statement: b?.statement, sig: b?.sig };
    },
    /** Review p4t22 M2: GET /v1/trades/:code/after-refund-statement; null while it answers 204. */
    async getAfterRefundStatement(code: string): Promise<{ statement: unknown; sig: unknown } | null> {
      const res = await call(path(code, '/after-refund-statement'));
      if (res.status === 204) return null;
      if (!res.ok) return fail(res);
      const b = (await res.json()) as { statement?: unknown; sig?: unknown } | null;
      return { statement: b?.statement, sig: b?.sig };
    },
    /** Settled-without-device proof, phase 2: GET /v1/trades/:code/settled-statement; null while it answers 204. */
    async getSettledStatement(code: string): Promise<{ statement: unknown; sig: unknown } | null> {
      const res = await call(path(code, '/settled-statement'));
      if (res.status === 204) return null;
      if (!res.ok) return fail(res);
      const b = (await res.json()) as { statement?: unknown; sig?: unknown } | null;
      return { statement: b?.statement, sig: b?.sig };
    },
    async getAttestation(code: string): Promise<{ attestation: unknown; sig: unknown } | null> {
      const res = await call(path(code, '/attestation'));
      if (res.status === 202) return null;
      if (!res.ok) return fail(res);
      const b = (await res.json()) as { attestation?: unknown; sig?: unknown } | null;
      return { attestation: b?.attestation, sig: b?.sig };
    },
  };
}
