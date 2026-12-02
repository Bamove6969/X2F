import { useMemo } from 'react';
import type { ApiErrorCode } from '@x2f/auth-client';
import { deviceBoundOn, needsProof, renewProof } from '../session/deviceKey.js';

export type { ApiErrorCode };

/**
 * A refused API call, shaped like `AuthApiError` (@x2f/auth-client): the HTTP status, the API's
 * error code (the shared `ApiErrorCode`) and any extra fields the API sent with it (`version`,
 * `retryAfterSeconds`, `missing`, ...). Kept a class of its own rather than an `AuthApiError`:
 * screens tell the raw client's refusals from the typed client's with `instanceof`, and
 * `AuthApiError` rounds and clamps `retryAfterSeconds` where this one keeps it as sent.
 */
export class ApiCallError extends Error {
  readonly status: number;
  readonly code: ApiErrorCode;
  readonly detail?: string;
  readonly retryAfterSeconds?: number;
  readonly missing?: string[];
  readonly holdUntil?: string;
  readonly version?: string;
  readonly extra: Record<string, unknown>;

  constructor(status: number, code: ApiErrorCode, extra: Record<string, unknown> = {}) {
    super(code);
    this.name = 'ApiCallError';
    this.status = status;
    this.code = code;
    this.extra = extra;
    if (typeof extra.detail === 'string') this.detail = extra.detail;
    if (typeof extra.retryAfterSeconds === 'number') this.retryAfterSeconds = extra.retryAfterSeconds;
    if (Array.isArray(extra.missing)) this.missing = extra.missing.filter((m): m is string => typeof m === 'string');
    if (typeof extra.holdUntil === 'string') this.holdUntil = extra.holdUntil;
    if (typeof extra.version === 'string') this.version = extra.version;
  }
}

export interface ApiInit {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** Sent as JSON; bigints go as decimal strings. */
  body?: unknown;
  signal?: AbortSignal;
}

type Where = { pathname: string; search: string };
type Go = (to: string) => void;

const browserWhere = (): Where => ({ pathname: window.location.pathname, search: window.location.search });
const browserGo: Go = (to) => window.location.assign(to);

let go: Go = browserGo;
let where: () => Where = browserWhere;

/** The app shell hands in the router's navigate (no full reload); `null` restores the defaults. */
export function setNavigator(navigate: Go | null, current?: () => Where): void {
  go = navigate ?? browserGo;
  where = current ?? browserWhere;
}

export const DEFAULT_RETURN = '/sell';

/** The longest `returnTo` followed, before and after normalising. */
export const MAX_RETURN_TO = 2048;
const RETURN_BASE = 'https://x.invalid';

/**
 * A `returnTo` value that can only lead back into this app: a path starting with exactly one '/',
 * with no '\\' and no control characters (browsers drop tabs and newlines, so "/\\t/evil.com"
 * would become "//evil.com"), and no path with one of those percent-encoded ('%2f', '%5c', '%00'-'%1f',
 * '%7f', any case), so a later sink that decodes the value once cannot turn it into "//evil.com"
 * (the query and fragment may keep them: they cannot change the origin, and a nested `returnTo`
 * such as "/wallets?add=1&returnTo=%2Fsell" needs them); at most MAX_RETURN_TO characters. It is resolved as a URL and must
 * stay on this origin with a normalised path that does not start with '//' ("/..//evil.com"
 * normalises to "//evil.com"); the normalised path, query and fragment are returned. Anything
 * else, including another origin or a `javascript:` or `data:` URL, becomes DEFAULT_RETURN. Use it
 * both when building and when following a `returnTo`.
 */
export function safeReturnTo(raw: string | null | undefined): string {
  if (typeof raw !== 'string' || raw.length > MAX_RETURN_TO) return DEFAULT_RETURN;
  if (!raw.startsWith('/') || raw.startsWith('//')) return DEFAULT_RETURN;
  if (raw.includes('\\') || /[\u0000-\u001f\u007f]/.test(raw)) return DEFAULT_RETURN;
  if (/%(2f|5c|[01][0-9a-f]|7f)/i.test(raw.split(/[?#]/, 1)[0]!)) return DEFAULT_RETURN;
  let url: URL;
  try {
    url = new URL(raw, RETURN_BASE);
  } catch {
    return DEFAULT_RETURN;
  }
  if (url.origin !== RETURN_BASE || url.pathname.startsWith('//')) return DEFAULT_RETURN;
  const path = url.pathname + url.search + url.hash;
  return path.length > MAX_RETURN_TO ? DEFAULT_RETURN : path;
}

/** The `returnTo` to follow from a query string such as `location.search`, always through safeReturnTo. */
export function returnToFrom(search: string): string {
  return safeReturnTo(new URLSearchParams(search).get('returnTo'));
}

/** Sends the page to `pathname` (with `returnTo` = here), unless it is already there. */
function redirect(pathname: string, query: string): void {
  const here = where();
  if (here.pathname === pathname) return;
  const returnTo = encodeURIComponent(safeReturnTo(here.pathname + here.search));
  go(`${pathname}?${query}${query ? '&' : ''}returnTo=${returnTo}`);
}

/**
 * Sends the page to `/login` with `returnTo` = here (Task 30): an expired session anywhere routes
 * to the login screen, which returns to this screen once the person logs back in. A no-op on
 * `/login` itself, so a login call that is refused never loops.
 */
export function goLogin(): void {
  redirect('/login', '');
}

const json = (body: unknown) => JSON.stringify(body, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));

/**
 * Calls the X2F API on this origin. A 403 `terms-required` from any call goes to the Terms screen
 * (Plan 2 R10) and a 409 `no-wallet` to Add a wallet (spec 6.4), each with `returnTo`; the call
 * still throws, so the caller stops.
 */
let maintenanceListener: (() => void) | null = null;

let sessionGoneListener: (() => void) | null = null;

/**
 * The front door: called when a call other than `GET /v1/account/me` answers 401
 * `not-authenticated` (the session ended or expired), so the shared session answer becomes
 * signed-out and the screens behind the door send the page to the Landing board (session/frontDoor.tsx).
 */
export function setSessionGoneListener(fn: (() => void) | null): void {
  sessionGoneListener = fn;
}

/** Plan 4 Task 8: called when any API call answers 503 `maintenance` (the site shell listens). */
export function setMaintenanceListener(fn: (() => void) | null): void {
  maintenanceListener = fn;
}

export async function api<T = unknown>(path: string, init: ApiInit = {}): Promise<T> {
  const headers: Record<string, string> = { accept: 'application/json' };
  const req: RequestInit = { method: init.method ?? 'GET', credentials: 'same-origin', headers };
  if (init.body !== undefined) {
    headers['content-type'] = 'application/json';
    req.body = json(init.body);
  }
  if (init.signal) req.signal = init.signal;

  let res = await fetch(path, req);
  // S-085: a bound session's short-lived cookie ran out: renew it with the device key and retry once.
  if (deviceBoundOn() && (await needsProof(res))) {
    const gone = () => {
      if (path !== '/v1/account/me') sessionGoneListener?.();
    };
    const r = await renewProof();
    // Review MF2: the network, a 5xx or a 429 says nothing about the session: a network error, not a logout.
    if (r === 'retry-later') throw new TypeError('x2f: the session proof could not be renewed now; try again');
    if (r === 'gone') gone();
    else {
      // Review MF1: retried after a refused renewal too (another tab may have renewed the shared
      // cookie); only a second session-proof-required ends the session.
      res = await fetch(path, req);
      if (await needsProof(res)) gone();
    }
  }
  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (res.ok) return data as T;

  const body = data !== null && typeof data === 'object' ? (data as Record<string, unknown>) : {};
  const { error, ...extra } = body;
  // As in AuthApiError: a body without a code (a proxy's error page) reads as `internal`.
  const err = new ApiCallError(res.status, typeof error === 'string' ? (error as ApiErrorCode) : 'internal', extra);
  if (err.status === 403 && err.code === 'terms-required') redirect('/terms', '');
  // Plan 4 Task 27: a site ban answers every other trader route 403 `banned`; show the notice.
  if (err.status === 403 && err.code === 'banned') redirect('/account/banned', '');
  if (err.status === 409 && err.code === 'no-wallet') redirect('/wallets', 'add=1');
  // Plan 4 Task 8: the site went into maintenance; the shell re-reads GET /v1/site and shows it.
  if (err.status === 503 && err.code === 'maintenance') maintenanceListener?.();
  if (err.status === 401 && err.code === 'not-authenticated' && path !== '/v1/account/me') sessionGoneListener?.();
  throw err;
}

/**
 * A clock that follows the server: `serverNow` is the server's time as it sent a response, and
 * the returned function adds the device time elapsed since. Deadlines and what buttons allow use
 * this, never the device clock alone.
 */
export function serverClock(serverNow: string | Date, deviceNow: () => number = Date.now): () => Date {
  const server = serverNow instanceof Date ? serverNow.getTime() : Date.parse(serverNow);
  if (!Number.isFinite(server)) throw new Error('serverClock: unreadable server time');
  const offset = server - deviceNow();
  return () => new Date(deviceNow() + offset);
}

/** `serverClock` for a component; a new `serverNow` re-anchors it. */
export function useServerClock(serverNow: string | Date): () => Date {
  const key = serverNow instanceof Date ? serverNow.toISOString() : serverNow;
  return useMemo(() => serverClock(key), [key]);
}
