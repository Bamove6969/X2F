/**
 * NOT PART OF THE PRODUCT. The checks behind `npm run smoke:android-staging`
 * (android-staging-smoke.ts; docs/android-staging-smoke.md): a native-client-shaped walk over a
 * staging `@x2f/api` seeded with `npm run seed:android-staging`, read-only but for the logins and
 * logouts.
 *
 * It talks to the API the way the Android client will (docs/android-api-contract.md,
 * docs/android-auth.md option A): plain HTTP requests with its own cookie jar for the `__Host-`
 * cookies, `Origin` set to the web origin on every request (the server checks it on every non-GET),
 * JSON bodies, no redirects followed, and `GET /v1/events` read as a raw event stream.
 *
 * What it never does: print or log a token, a cookie, a key, a code or an answer body. A check's
 * detail is built only from the HTTP status, the error code of the API's error body
 * (`{ error: "<code>" }`) and counts, and goes through `safeDetail` on the way out.
 */
import * as openpgp from 'openpgp';
import { stepOf, totpCode } from '../tools/regtest/totp.js';

// ── the guard ────────────────────────────────────────────────────────────────

/** This machine, by name: `localhost` itself and IPv6 `::1` (bracketed as `URL.hostname` writes it). */
const LOOPBACK_HOSTS = new Set(['localhost', '::1', '[::1]']);
/** Whole words that mark a staging or development host label (as the seed's guard, androidSeed.ts). */
export const STAGING_WORDS = new Set(['staging', 'stage', 'stg', 'dev', 'test', 'sandbox', 'local']);

/**
 * Only `localhost`, `127.0.0.0/8` and `::1`. A `*.localhost` name is not counted: nothing here
 * proves it resolves to this machine (a proxy or resolver may send it anywhere).
 */
const isLoopback = (host: string): boolean =>
  LOOPBACK_HOSTS.has(host) || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);

/**
 * Why `raw` (the setting `name`) may not be smoke-tested, or null when it may. The value must be a
 * plain origin (`https://host[:port]`, a trailing slash allowed on a base URL, no path, query,
 * fragment or credentials). Always refused: a host label containing `prod`, `live` or `mainnet`,
 * and plain `http:` anywhere but this machine (the session cookies would travel in clear). Refused
 * unless `iKnow`: a remote host without a staging word as a whole label (the TLD not counted, so
 * `.dev` is not one), an IP address included.
 */
export function urlRefusal(name: string, raw: string | undefined, iKnow: boolean): string | null {
  const value = (raw ?? '').trim();
  if (value === '') return `${name} is not set`;
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    return `${name} is not a URL`;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return `${name} is not an http(s) URL`;
  if (u.username !== '' || u.password !== '') return `${name} carries credentials`;
  if (u.pathname !== '/' || u.search !== '' || u.hash !== '' || /[?#]/.test(value)) return `${name} must be an origin, with no path, query or fragment`;
  const host = u.hostname.toLowerCase();
  const labels = host.replace(/^\[|\]$/g, '').split('.');
  if (labels.some((l) => l.includes('prod') || l.includes('live') || l.includes('mainnet'))) return `${name} host ${host} looks like production (--i-know does not override this)`;
  if (isLoopback(host)) return null;
  if (u.protocol !== 'https:') return `${name} is plain http on a remote host (--i-know does not override this)`;
  if (iKnow) return null;
  if (labels.slice(0, -1).some((l) => STAGING_WORDS.has(l))) return null;
  return `${name} host ${host} does not look like staging (no staging word as a whole label)`;
}

/** The settings the smoke test runs with, read from the environment by `smokeRefusal`. */
export interface SmokeTarget {
  /** The trader API base, an origin (`X2F_STAGING_URL`). */
  baseUrl: string;
  /** The exact `Origin` the trader API accepts (`X2F_STAGING_ORIGIN`, one of its `X2F_ORIGINS`). */
  origin: string;
  /** The staff API and its origin (`X2F_STAGING_STAFF_URL`, `X2F_STAGING_STAFF_ORIGIN`), when both are set. */
  staff: { baseUrl: string; origin: string } | null;
}

/** An origin setting must be exactly what a browser sends: scheme, host and port, no trailing slash. */
function originRefusal(name: string, raw: string | undefined, iKnow: boolean): string | null {
  const r = urlRefusal(name, raw, iKnow);
  if (r !== null) return r;
  const value = raw!.trim();
  return new URL(value).origin === value ? null : `${name} must be written exactly as an Origin header (scheme://host[:port], lower case, no trailing slash)`;
}

/** A base URL `urlRefusal` accepted, as its origin (scheme, lower-case host, port; no trailing slash). */
const originOf = (s: string): string => new URL(s.trim()).origin;

/**
 * Why the smoke test refuses this environment (a reason), or the target it runs against.
 * `NODE_ENV=production` and `X2F_MONERO_NETWORK=mainnet` in the script's own environment always
 * refuse (a production shell, not a fact about the target; `runSmoke` checks the target's wallets);
 * `iKnow` only waives the "looks like staging" host check of `urlRefusal`.
 */
export function smokeRefusal(env: Record<string, string | undefined>, iKnow: boolean): { refused: string } | { target: SmokeTarget } {
  if ((env.NODE_ENV ?? '').trim().toLowerCase() === 'production') return { refused: 'NODE_ENV is production (--i-know does not override this)' };
  if ((env.X2F_MONERO_NETWORK ?? '').trim().toLowerCase() === 'mainnet') return { refused: 'X2F_MONERO_NETWORK is mainnet (--i-know does not override this)' };
  const r = urlRefusal('X2F_STAGING_URL', env.X2F_STAGING_URL, iKnow) ?? originRefusal('X2F_STAGING_ORIGIN', env.X2F_STAGING_ORIGIN, iKnow);
  if (r !== null) return { refused: r };
  const staffUrl = (env.X2F_STAGING_STAFF_URL ?? '').trim();
  const staffOrigin = (env.X2F_STAGING_STAFF_ORIGIN ?? '').trim();
  let staff: SmokeTarget['staff'] = null;
  if (staffUrl !== '' || staffOrigin !== '') {
    const s = urlRefusal('X2F_STAGING_STAFF_URL', staffUrl, iKnow) ?? originRefusal('X2F_STAGING_STAFF_ORIGIN', staffOrigin, iKnow);
    if (s !== null) return { refused: s };
    staff = { baseUrl: originOf(staffUrl), origin: staffOrigin };
  }
  return { target: { baseUrl: originOf(env.X2F_STAGING_URL!), origin: env.X2F_STAGING_ORIGIN!.trim(), staff } };
}

// ── results ──────────────────────────────────────────────────────────────────

export type Outcome = 'PASS' | 'FAIL' | 'SKIP';

export interface CheckResult {
  /** Whose session ran it: a seeded Trade Tag, `staff:<tag>`, or `-` for checks without one. */
  who: string;
  check: string;
  outcome: Outcome;
  detail: string;
}

/**
 * A detail fit to print: one line of printable ASCII, at most 80 characters, with anything that
 * looks like a cookie or secret (`session=...`, `token: ...`), an armored block or a long token-like
 * run (24+ base64url, hex or base64 characters, other than an all-capitals setting name) replaced by
 * `[redacted]`. Details are built from statuses and error codes
 * already; this is the belt to that braces.
 */
export function safeDetail(s: string): string {
  const one = s
    .replace(/-----BEGIN[\s\S]*?(-----END[^-]*-----|$)/g, '[redacted]')
    .replace(/[^\x20-\x7e]+/g, ' ')
    .replace(/\b[\w-]*(?:session|cookie|token|secret|__Host-)[\w-]*\s*[=:]\s*\S+/gi, '[redacted]')
    // Token-like runs; an all-capitals name such as X2F_STAGING_STAFF_ORIGIN is left alone.
    .replace(/[A-Za-z0-9+/_=-]{24,}/g, (run) => (/^[A-Z0-9_]+$/.test(run) ? run : '[redacted]'))
    .replace(/\s+/g, ' ')
    .trim();
  return one.length > 80 ? `${one.slice(0, 77)}...` : one;
}

/** The pass/fail table, with a summary line. Column widths fit the rows; details go through `safeDetail`. */
export function formatTable(results: readonly CheckResult[]): string {
  const rows = results.map((r) => [r.outcome, r.who, r.check, safeDetail(r.detail)] as const);
  const head = ['RESULT', 'WHO', 'CHECK', 'DETAIL'] as const;
  const width = (i: number) => Math.max(head[i]!.length, ...rows.map((r) => r[i]!.length));
  const w = [width(0), width(1), width(2)];
  const line = (r: readonly string[]) => `${r[0]!.padEnd(w[0]!)}  ${r[1]!.padEnd(w[1]!)}  ${r[2]!.padEnd(w[2]!)}  ${r[3]}`.trimEnd();
  const count = (o: Outcome) => results.filter((r) => r.outcome === o).length;
  return [
    line(head),
    line(w.map((n) => '-'.repeat(n)).concat('-'.repeat(6))),
    ...rows.map(line),
    '',
    `${count('PASS')} passed, ${count('FAIL')} failed, ${count('SKIP')} skipped`,
  ].join('\n');
}

/** 1 when any check failed, or when nothing passed at all (an empty run proves nothing); else 0. */
export function exitCodeFor(results: readonly CheckResult[]): number {
  if (results.some((r) => r.outcome === 'FAIL')) return 1;
  return results.some((r) => r.outcome === 'PASS') ? 0 : 1;
}

// ── a native client's cookie jar ─────────────────────────────────────────────

/**
 * The cookies one client holds, by name, replaced on every `Set-Cookie` and dropped on an empty
 * value, `Max-Age<=0` or an `Expires` in the past. One host per jar (the trader and staff APIs are
 * separate origins with separate cookies), so `Domain` and `Path` (always `/` for `__Host-`) are
 * not tracked. Values never leave the jar except in the `Cookie` header.
 */
export class CookieJar {
  private readonly jar = new Map<string, string>();

  store(setCookies: readonly string[], now: Date = new Date()): void {
    for (const sc of setCookies) {
      const [pair = '', ...attrs] = sc.split(';');
      const eq = pair.indexOf('=');
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      let gone = value === '';
      for (const a of attrs) {
        const [k = '', v = ''] = a.split('=').map((x) => x.trim());
        if (k.toLowerCase() === 'max-age' && Number(v) <= 0) gone = true;
        if (k.toLowerCase() === 'expires' && !Number.isNaN(Date.parse(v)) && Date.parse(v) <= now.getTime()) gone = true;
      }
      if (gone) this.jar.delete(name);
      else this.jar.set(name, value);
    }
  }

  has(name: string): boolean {
    return this.jar.has(name);
  }

  header(): string | undefined {
    return this.jar.size === 0 ? undefined : [...this.jar].map(([k, v]) => `${k}=${v}`).join('; ');
  }
}

// ── the event stream ─────────────────────────────────────────────────────────

export type SseSignal = 'retry' | 'heartbeat' | 'event';

/**
 * What a chunk of `text/event-stream` text carries, by line: `retry:` (the stream's preamble), a
 * `:` comment (the 25-second heartbeat) or a `data:` line (an event), in order; other lines are skipped.
 */
export function sseSignals(text: string): SseSignal[] {
  const out: SseSignal[] = [];
  for (const line of text.split(/\r\n|\r|\n/)) {
    if (line.startsWith('retry:')) out.push('retry');
    else if (line.startsWith(':')) out.push('heartbeat');
    else if (line.startsWith('data:')) out.push('event');
  }
  return out;
}

// ── the client ───────────────────────────────────────────────────────────────

export interface Answer {
  status: number;
  /** The parsed JSON body (null when empty or not JSON). Never printed. */
  json: unknown;
  /** The API's error code (`{ error }`), when it is a plain code. */
  error: string | null;
}

/** `401 not-authenticated`, or the bare status: the only shape an answer is ever described in. */
export const describeAnswer = (a: Answer): string => (a.error !== null ? `${a.status} ${a.error}` : String(a.status));

const REQUEST_TIMEOUT_MS = 20_000;

/** One device: a cookie jar, a base URL and the Origin it sends on every request, as the Android client's `defaultRequest`. */
export class SmokeClient {
  readonly jar = new CookieJar();
  constructor(
    readonly baseUrl: string,
    readonly origin: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async call(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown, opts: { origin?: boolean } = {}): Promise<Answer> {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (opts.origin !== false) headers.origin = this.origin;
    const cookie = this.jar.header();
    if (cookie !== undefined) headers.cookie = cookie;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method, headers, redirect: 'manual', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    this.jar.store(res.headers.getSetCookie());
    const text = await res.text();
    let json: unknown = null;
    try {
      json = text === '' ? null : JSON.parse(text);
    } catch {
      json = null;
    }
    const code = (json as { error?: unknown } | null)?.error;
    return { status: res.status, json, error: typeof code === 'string' && /^[a-z0-9-]{1,48}$/.test(code) ? code : null };
  }

  /**
   * Opens `path` as an event stream and reads until a signal in `want` arrives or `timeoutMs`
   * passes; the stream is then closed. Answers the status, the content type and what arrived.
   */
  async stream(path: string, want: readonly SseSignal[], timeoutMs: number): Promise<{ status: number; error: string | null; contentType: string; got: SseSignal | null }> {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const headers: Record<string, string> = { accept: 'text/event-stream', origin: this.origin };
      const cookie = this.jar.header();
      if (cookie !== undefined) headers.cookie = cookie;
      const res = await this.fetchImpl(`${this.baseUrl}${path}`, { headers, redirect: 'manual', signal: ac.signal });
      const contentType = res.headers.get('content-type') ?? '';
      if (res.status !== 200 || res.body === null) {
        const text = await res.text().catch(() => '');
        let error: string | null = null;
        try {
          const e = (JSON.parse(text) as { error?: unknown }).error;
          if (typeof e === 'string' && /^[a-z0-9-]{1,48}$/.test(e)) error = e;
        } catch {
          /* not JSON */
        }
        return { status: res.status, error, contentType, got: null };
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffered = '';
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffered += decoder.decode(value, { stream: true });
          const cut = Math.max(buffered.lastIndexOf('\n'), buffered.lastIndexOf('\r'));
          if (cut < 0) continue;
          const hit = sseSignals(buffered.slice(0, cut + 1)).find((s) => want.includes(s));
          buffered = buffered.slice(cut + 1);
          if (hit !== undefined) return { status: 200, error: null, contentType, got: hit };
        }
      } catch (e) {
        if (!ac.signal.aborted) throw e;
      } finally {
        ac.abort();
        await reader.cancel().catch(() => undefined);
      }
      return { status: 200, error: null, contentType, got: null };
    } catch (e) {
      if (ac.signal.aborted) return { status: 0, error: 'timed-out', contentType: '', got: null };
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }
}

// ── the seeded logins ────────────────────────────────────────────────────────

/** One login of the seed's logins file (apps/api/scripts/androidSeed.ts `SeedLogin`); only what the smoke test reads. */
export interface SmokeLogin {
  kind: 'trader' | 'staff';
  tradeTag: string;
  loginName: string;
  vendor?: boolean;
  role?: string;
  pgpPrivateKeys: string[];
  totpSecret?: string;
}

/** The seed's logins file, checked for shape; throws on anything else (the message names no secret). */
export function parseLoginsFile(text: string): SmokeLogin[] {
  let f: unknown;
  try {
    f = JSON.parse(text);
  } catch {
    throw new Error('the logins file is not JSON');
  }
  const file = f as { version?: unknown; logins?: unknown };
  if (file.version !== 1 || typeof file.logins !== 'object' || file.logins === null) throw new Error('the logins file is not a seed:android-staging logins file');
  const out: SmokeLogin[] = [];
  for (const l of Object.values(file.logins as Record<string, Partial<SmokeLogin>>)) {
    if ((l.kind !== 'trader' && l.kind !== 'staff') || typeof l.tradeTag !== 'string' || typeof l.loginName !== 'string' || !Array.isArray(l.pgpPrivateKeys)) {
      throw new Error('the logins file has an entry of the wrong shape');
    }
    out.push(l as SmokeLogin);
  }
  return out;
}

// ── logins ───────────────────────────────────────────────────────────────────

const DEVICE_LABEL = 'Android staging smoke';

async function pgpCode(encryptedMessage: string, privateArmored: string): Promise<string> {
  const message = await openpgp.readMessage({ armoredMessage: encryptedMessage });
  const decryptionKeys = await openpgp.readPrivateKey({ armoredKey: privateArmored });
  const text = (await openpgp.decrypt({ message, decryptionKeys })).data as string;
  const m = /X2F (?:login )?code: (\S+)/m.exec(text);
  if (!m) throw new Error('no code in the PGP challenge');
  return m[1]!;
}

async function publicOf(privateArmored: string): Promise<string> {
  return (await openpgp.readPrivateKey({ armoredKey: privateArmored })).toPublic().armor();
}

/** A login's outcome: ok, or the reason as a status and error code (never a body). */
type LoginOutcome = { ok: true; via: string } | { ok: false; detail: string };

/** One PGP challenge round (`start` then `finish`) under `prefix`; answers the finish. */
async function pgpRound(c: SmokeClient, prefix: string, key: string, extra: Record<string, unknown>): Promise<Answer | { failed: string }> {
  const s = await c.call('POST', `${prefix}/start`, { key: await publicOf(key), ...extra });
  const sj = s.json as { challengeId?: unknown; encryptedMessage?: unknown } | null;
  if (s.status !== 200 || typeof sj?.challengeId !== 'string' || typeof sj.encryptedMessage !== 'string') return { failed: `start ${describeAnswer(s)}` };
  let code: string;
  try {
    code = await pgpCode(sj.encryptedMessage, key);
  } catch {
    return { failed: 'start: the challenge did not decrypt with the saved key (seeded with other keys?)' };
  }
  const pendingId = extra.pendingId;
  return c.call('POST', `${prefix}/finish`, { challengeId: sj.challengeId, code, deviceLabel: DEVICE_LABEL, ...(pendingId !== undefined ? { pendingId } : {}) });
}

const SESSION_COOKIE = '__Host-x2f_session';
const STAFF_SESSION_COOKIE = '__Host-x2f_staff';

function loginStatus(a: Answer, c: SmokeClient, cookie: string): LoginOutcome {
  const status = (a.json as { status?: unknown } | null)?.status;
  if (a.status !== 200) return { ok: false, detail: `finish ${describeAnswer(a)}` };
  if (status === 'approve-on-device') return { ok: false, detail: 'waits for approval: the account holds a session on another device (log it out)' };
  if (status !== 'ok') return { ok: false, detail: `finish answered status ${typeof status === 'string' ? status : '(none)'}` };
  return c.jar.has(cookie) ? { ok: true, via: '' } : { ok: false, detail: `finish answered ok but set no ${cookie} cookie` };
}

export type TraderLoginMethod = 'pgp' | 'totp';

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** How long until the next 30-second authenticator step starts, plus a little. */
export const msToNextStep = (at: Date): number => 30_000 - (at.getTime() % 30_000) + 500;

/**
 * A trader login as the app does it: PGP (`/v1/login/pgp/start|finish`) or login name plus
 * authenticator code (`/v1/login/totp`). The API takes each code once per account (`last_step`), so
 * a code refused as `credentials-invalid` is tried once more in the next 30-second step: the seed
 * or an earlier run may have spent the current one.
 */
export async function traderLogin(
  c: SmokeClient, l: SmokeLogin, method: TraderLoginMethod, now: () => Date = () => new Date(), sleep: (ms: number) => Promise<void> = realSleep,
): Promise<LoginOutcome> {
  if (method === 'totp') {
    const secret = l.totpSecret;
    if (secret === undefined) return { ok: false, detail: 'no authenticator secret in the logins file' };
    const attempt = () => c.call('POST', '/v1/login/totp', { loginName: l.loginName, code: totpCode(secret, stepOf(now().getTime())), deviceLabel: DEVICE_LABEL });
    let a = await attempt();
    let via = 'authenticator code';
    if (a.status === 401 && a.error === 'credentials-invalid') {
      await sleep(msToNextStep(now()));
      a = await attempt();
      via = 'authenticator code (next step)';
    }
    const r = loginStatus(a, c, SESSION_COOKIE);
    return r.ok ? { ok: true, via } : r;
  }
  const key = l.pgpPrivateKeys[0];
  if (key === undefined) return { ok: false, detail: 'no PGP key in the logins file' };
  const a = await pgpRound(c, '/v1/login/pgp', key, { loginName: l.loginName });
  if ('failed' in a) return { ok: false, detail: a.failed };
  const r = loginStatus(a, c, SESSION_COOKIE);
  return r.ok ? { ok: true, via: 'PGP key' } : r;
}

/** A staff login with the seeded moderator's two PGP keys, one after the other (`pendingId`). */
export async function staffLogin(c: SmokeClient, l: SmokeLogin): Promise<LoginOutcome> {
  const [first, second] = l.pgpPrivateKeys;
  if (first === undefined || second === undefined) return { ok: false, detail: 'the logins file does not hold two PGP keys' };
  const a = await pgpRound(c, '/staff/v1/login/pgp', first, {});
  if ('failed' in a) return { ok: false, detail: `first key: ${a.failed}` };
  const aj = a.json as { status?: unknown; pendingId?: unknown } | null;
  // A known device may let one factor in (owner G3); then there is no second step.
  if (a.status === 200 && aj?.status === 'ok') {
    const r = loginStatus(a, c, STAFF_SESSION_COOKIE);
    return r.ok ? { ok: true, via: 'one PGP key (known device)' } : r;
  }
  if (a.status !== 200 || aj?.status !== 'second-factor' || typeof aj.pendingId !== 'string') return { ok: false, detail: `first key: finish ${describeAnswer(a)}` };
  const b = await pgpRound(c, '/staff/v1/login/pgp', second, { pendingId: aj.pendingId });
  if ('failed' in b) return { ok: false, detail: `second key: ${b.failed}` };
  const r = loginStatus(b, c, STAFF_SESSION_COOKIE);
  return r.ok ? { ok: true, via: 'two PGP keys' } : { ok: false, detail: `second key: ${r.detail}` };
}

// ── the run ──────────────────────────────────────────────────────────────────

export interface SmokeOptions {
  target: SmokeTarget;
  logins: readonly SmokeLogin[];
  traderLogin?: TraderLoginMethod;
  /** Wait for the 25-second heartbeat (or an event) on `/v1/events`, not just the stream's `retry:` preamble. */
  waitHeartbeat?: boolean;
  sseTimeoutMs?: number;
  fetch?: typeof fetch;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  /** Called with each result as it lands (progress); the table is printed from the return value. */
  onResult?(r: CheckResult): void;
}

/** A thrown request error as a short reason: the system error code (ECONNREFUSED, ...) or the error's name. */
export function failure(e: unknown): string {
  const cause = (e as { cause?: { code?: unknown } } | null)?.cause?.code;
  if (typeof cause === 'string' && /^[A-Z_]{2,32}$/.test(cause)) return cause;
  return e instanceof Error ? e.name : 'error';
}

/**
 * A full-length Monero mainnet address: base58, starting with 4 (standard, 95 characters; integrated,
 * 106) or 8 (subaddress, 95). Stagenet starts with 5 or 7 and testnet with 9, A or B.
 */
const MAINNET_ADDRESS = /^(?:[48][1-9A-HJ-NP-Za-km-z]{94}|4[1-9A-HJ-NP-Za-km-z]{105})$/;
export const isMainnetAddress = (a: unknown): boolean => typeof a === 'string' && MAINNET_ADDRESS.test(a.trim());

const isArray = (x: unknown): x is unknown[] => Array.isArray(x);
const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

/** The whole walk; never throws for a failed check (a thrown network error becomes a FAIL row). */
export async function runSmoke(o: SmokeOptions): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  const add = (who: string, check: string, outcome: Outcome, detail = '') => {
    const r: CheckResult = { who, check, outcome, detail: safeDetail(detail) };
    results.push(r);
    o.onResult?.(r);
  };
  const fetchImpl = o.fetch ?? fetch;
  const { target } = o;
  const method = o.traderLogin ?? 'pgp';

  /** Runs one GET and records it: PASS when the status is 200 and `shape` (if any) accepts the body. */
  async function read(c: SmokeClient, who: string, path: string, shape?: (j: unknown) => string | null, label = `GET ${path}`): Promise<Answer | null> {
    try {
      const a = await c.call('GET', path);
      if (a.status !== 200) {
        add(who, label, 'FAIL', describeAnswer(a));
        return null;
      }
      const why = shape?.(a.json) ?? null;
      add(who, label, why === null ? 'PASS' : 'FAIL', why ?? '200');
      return a;
    } catch (e) {
      add(who, label, 'FAIL', `request failed: ${failure(e)}`);
      return null;
    }
  }
  const list = (what: string) => (j: unknown) => (isArray(j) ? null : `200 but not a ${what} list`);
  const object = (what: string) => (j: unknown) => (isObject(j) ? null : `200 but not a ${what} object`);

  // ── reachability and the Origin rule, before any login ──
  const anon = new SmokeClient(target.baseUrl, target.origin, fetchImpl);
  try {
    const h = await anon.call('GET', '/healthz');
    add('-', 'GET /healthz', h.status === 200 && (h.json as { ok?: unknown } | null)?.ok === true ? 'PASS' : 'FAIL', describeAnswer(h));
  } catch (e) {
    add('-', 'GET /healthz', 'FAIL', `unreachable: ${failure(e)}`);
    return results;
  }
  await read(anon, '-', '/v1/site', object('site'));
  try {
    // POST /v1/logout never answers 401 and changes nothing without a session: a safe probe of the Origin check.
    const no = await anon.call('POST', '/v1/logout', {}, { origin: false });
    add('-', 'POST without Origin is refused', no.status === 403 && no.error === 'origin-refused' ? 'PASS' : 'FAIL', describeAnswer(no));
    const yes = await anon.call('POST', '/v1/logout', {});
    add('-', 'POST with X2F_STAGING_ORIGIN is accepted', yes.status < 300 ? 'PASS' : 'FAIL', yes.status === 403 && yes.error === 'origin-refused' ? '403 origin-refused: X2F_STAGING_ORIGIN is not in the API X2F_ORIGINS' : describeAnswer(yes));
  } catch (e) {
    add('-', 'Origin check', 'FAIL', `request failed: ${failure(e)}`);
  }

  // ── traders ──
  const traders = o.logins.filter((l) => l.kind === 'trader');
  if (traders.length === 0) add('-', 'seeded traders in the logins file', 'FAIL', 'none (run npm run seed:android-staging first)');
  // Market reads and the event stream run on the first plain trader's session (else the first trader's).
  const marketTag = (traders.find((t) => !t.vendor) ?? traders[0])?.tradeTag;
  let openTrades = 0;
  let disputes = 0;
  for (const t of traders) {
    const who = t.tradeTag;
    const c = new SmokeClient(target.baseUrl, target.origin, fetchImpl);
    let login: LoginOutcome;
    try {
      login = await traderLogin(c, t, method, o.now, o.sleep);
    } catch (e) {
      login = { ok: false, detail: `request failed: ${failure(e)}` };
    }
    add(who, `login (${method})`, login.ok ? 'PASS' : 'FAIL', login.ok ? login.via : login.detail);
    if (!login.ok) continue;
    try {
      await read(c, who, '/v1/account/me', object('session'));
      await read(c, who, '/v1/trades', (j) => (isObject(j) && isArray(j.trades) ? null : '200 but no trades list'));
      const open = await read(c, who, '/v1/trades?status=open', (j) => (isObject(j) && isArray(j.trades) ? null : '200 but no trades list'), 'GET /v1/trades?status=open');
      const trades = ((open?.json as { trades?: Array<{ code?: unknown; state?: unknown }> } | null)?.trades ?? []).filter((x) => typeof x.code === 'string');
      openTrades += trades.length;
      for (const tr of trades.slice(0, 3)) {
        const code = encodeURIComponent(tr.code as string);
        await read(c, who, `/v1/trades/${code}`, object('trade'), 'GET /v1/trades/:code');
        if (tr.state === 'disputed') {
          disputes++;
          await read(c, who, `/v1/trades/${code}/dispute`, object('dispute'), 'GET /v1/trades/:code/dispute');
        }
      }
      const offers = await read(c, who, '/v1/account/offers', list('offer'));
      if (t.vendor && offers !== null) {
        const n = (offers.json as unknown[]).length;
        add(who, 'vendor has seeded offers', n > 0 ? 'PASS' : 'FAIL', `${n} offers`);
      }
      const wallets = await read(c, who, '/v1/wallets', list('wallet'));
      if (wallets !== null) {
        const ws = wallets.json as Array<{ address?: unknown } | null>;
        // The target check the environment cannot make: a staging API holds stagenet addresses only.
        // The address itself is never printed.
        const onMainnet = ws.filter((w) => isMainnetAddress(w?.address)).length;
        add(who, 'wallets are not on mainnet', onMainnet === 0 ? 'PASS' : 'FAIL', onMainnet === 0 ? `${ws.length} wallets` : `${onMainnet} mainnet addresses: not a staging API, run stopped`);
        // Stop here: the finally below still logs this session out, then nothing else runs.
        if (onMainnet > 0) return results;
        add(who, 'has a seeded wallet', ws.length > 0 ? 'PASS' : 'FAIL', `${ws.length} wallets`);
      }
      await read(c, who, '/v1/account/liens', (j) => (isObject(j) || isArray(j) ? null : '200 but not JSON'));
      await read(c, who, '/v1/account/alerts', list('alert'));
      await read(c, who, '/v1/account/approvals', (j) => (isObject(j) || isArray(j) ? null : '200 but not JSON'));

      if (who === marketTag) {
        await read(c, who, '/v1/currencies', (j) => (isObject(j) && isArray(j.currencies) ? null : '200 but no currencies list'));
        await read(c, who, '/v1/methods?side=sell&currency=USD', (j) => (isObject(j) || isArray(j) ? null : '200 but not JSON'), 'GET /v1/methods?side=sell&currency=USD');
        await read(c, who, '/v1/price?currency=USD', object('price'), 'GET /v1/price?currency=USD');
        const cards = await read(c, who, '/v1/offers?side=sell&method=ZELLE&currency=USD', list('offer'), 'GET /v1/offers (sell ZELLE USD)');
        const first = (cards?.json as Array<{ id?: unknown }> | null)?.find((x) => typeof x.id === 'string');
        if (cards !== null) add(who, 'marketplace lists a seeded offer', first !== undefined ? 'PASS' : 'FAIL', `${(cards.json as unknown[]).length} cards`);
        if (first !== undefined) await read(c, who, `/v1/offers/${encodeURIComponent(first.id as string)}?method=ZELLE&currency=USD`, object('offer'), 'GET /v1/offers/:id');

        const want: SseSignal[] = o.waitHeartbeat ? ['heartbeat', 'event'] : ['retry', 'heartbeat', 'event'];
        const timeout = o.sseTimeoutMs ?? (o.waitHeartbeat ? 35_000 : 15_000);
        try {
          const s = await c.stream('/v1/events', want, timeout);
          const ok = s.status === 200 && s.contentType.startsWith('text/event-stream') && s.got !== null;
          add(who, 'SSE GET /v1/events', ok ? 'PASS' : 'FAIL',
            s.status !== 200 ? (s.error !== null ? `${s.status} ${s.error}` : String(s.status))
              : !s.contentType.startsWith('text/event-stream') ? `200 but content type ${s.contentType.split(';')[0]}`
                : s.got === null ? `no ${want.join('/')} within ${Math.round(timeout / 1000)} s` : `${s.got} received`);
        } catch (e) {
          add(who, 'SSE GET /v1/events', 'FAIL', `stream failed: ${failure(e)}`);
        }
      }
    } finally {
      // Logged out, so the next login (the app, or the next smoke run) is not held for approval.
      try {
        const out = await c.call('POST', '/v1/logout', {});
        add(who, 'POST /v1/logout', out.status < 300 && !c.jar.has(SESSION_COOKIE) ? 'PASS' : 'FAIL', describeAnswer(out));
      } catch (e) {
        add(who, 'POST /v1/logout', 'FAIL', `request failed: ${failure(e)}`);
      }
    }
  }
  if (traders.length > 0) {
    add('-', 'seeded open trade visible', openTrades > 0 ? 'PASS' : 'FAIL', `${openTrades} open trades seen (each from both sides)`);
    add('-', 'seeded dispute visible', disputes > 0 ? 'PASS' : 'FAIL', `${disputes} disputed trades seen`);
  }

  // ── staff ──
  const staff = o.logins.filter((l) => l.kind === 'staff');
  if (target.staff === null) {
    add('-', 'staff API', 'SKIP', 'X2F_STAGING_STAFF_URL / X2F_STAGING_STAFF_ORIGIN not set');
  } else if (staff.length === 0) {
    add('-', 'staff API', 'FAIL', 'no staff login in the logins file');
  } else {
    for (const s of staff) {
      const who = `staff:${s.tradeTag}`;
      const c = new SmokeClient(target.staff.baseUrl, target.staff.origin, fetchImpl);
      let login: LoginOutcome;
      try {
        login = await staffLogin(c, s);
      } catch (e) {
        login = { ok: false, detail: `request failed: ${failure(e)}` };
      }
      add(who, 'login (pgp + pgp)', login.ok ? 'PASS' : 'FAIL', login.ok ? login.via : login.detail);
      if (!login.ok) continue;
      try {
        const me = await read(c, who, '/staff/v1/me', object('staff session'));
        const role = (me?.json as { role?: unknown } | null)?.role;
        if (me !== null && s.role !== undefined) add(who, 'role matches the seed', role === s.role ? 'PASS' : 'FAIL', typeof role === 'string' ? role : '(none)');
        await read(c, who, '/staff/v1/account/alerts', (j) => (isObject(j) || isArray(j) ? null : '200 but not JSON'));
        if (role === 'mod' || role === 'senior' || role === 'owner') {
          await read(c, who, '/staff/v1/disputes', (j) => (isObject(j) || isArray(j) ? null : '200 but not JSON'));
          await read(c, who, '/staff/v1/review-disputes', (j) => (isObject(j) || isArray(j) ? null : '200 but not JSON'));
        }
      } finally {
        try {
          const out = await c.call('POST', '/staff/v1/logout', {});
          add(who, 'POST /staff/v1/logout', out.status < 300 && !c.jar.has(STAFF_SESSION_COOKIE) ? 'PASS' : 'FAIL', describeAnswer(out));
        } catch (e) {
          add(who, 'POST /staff/v1/logout', 'FAIL', `request failed: ${failure(e)}`);
        }
      }
    }
  }
  return results;
}
