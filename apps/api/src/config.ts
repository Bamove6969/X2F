import { createECDH, createHash, hkdfSync, timingSafeEqual } from 'node:crypto';
import { constants, readFileSync, statSync } from 'node:fs';
import { SITE_SCHEMES, clearTextAllowed, plainOrigin } from './origins.js';
import { access, stat } from 'node:fs/promises';
import { isIP } from 'node:net';
import { parsePriceRouteMaxGap, parsePriceRoutes, type PriceRouteName } from './price/chain.js';
import { parseFxSources, type FxSourceName } from './price/fx.js';
import { parsePriceSources, type PriceSourceName } from './price/sources.js';

export interface Config {
  siteName: string;
  origins: string[];
  rpId: string;
  databaseUrl: string;
  leakedListPath: string;
  serverKey: Uint8Array /* 32 bytes */;
  attestationDir: string;
  moneroNetwork: 'mainnet' | 'stagenet' | 'testnet';
  termsVersion: string;
  pgpSigningKeyPath: string;
  pgpSigningFingerprint: string;
  /** Task 19: VAPID key pair for Web Push, base64url (P-256 public point; private scalar). */
  vapidPublic: string;
  vapidPrivate: string;
  /** `PRICE_SOURCES` (spec 11.6): the price sources the feed asks, by name; default all of them. */
  priceSources: PriceSourceName[];
  /** `FX_SOURCES` (spec 11.6): the exchange-rate sources, in trust order; default Coinbase, BitPay, CoinGecko. */
  fxSources: FxSourceName[];
  /** `PRICE_ROUTES` (2026-11-02): the ways a currency is priced, tried in order; default `market,direct` (OC1 b). */
  priceRoutes: PriceRouteName[];
  /** `PRICE_ROUTE_MAX_GAP_PCT` as basis points: routes further apart leave the currency unpriced; default 300 (OC2); null (`off`) = no check. */
  priceRouteMaxGapBps: number | null;
  /** Peppers mixed into password hashes (HMAC before Argon2id); `X2F_PASSWORD_PEPPERS`. */
  passwordPeppers: Keyring;
  /** Keys of the recovery-code HMAC; `X2F_RECOVERY_CODE_KEYS`. */
  recoveryCodeKeys: Keyring;
  /** Keys that seal TOTP secrets (the file/env key store, `totpBox`); `X2F_TOTP_KEYS`. */
  totpKeys: Keyring;
  /** Keys of the login-name tag (HMAC-SHA-256, FU-D): the only form a login name is stored in; `X2F_LOGIN_NAME_KEYS`. */
  loginNameKeys: Keyring;
  /**
   * J-14 review J6 (ported): keys that seal support-ticket text at rest (`ticket_messages.body_sealed`:
   * every message of a ticket, staff replies and a compromised report's comment), `X2F_TICKET_KEYS`,
   * env or file, like the other rings (tickets/store.ts). Required: tickets are always on. Format-0
   * blobs from before migration 861 open under `subkey('ticket-body')` until `rewrap-tickets` moves them.
   */
  ticketKeys: Keyring;
  /**
   * `X2F_LEGACY_SECRETS` (`on` by default, or `off`): whether values stored before FU-C are still
   * accepted: unpeppered password hashes, SHA-256 recovery codes and format-0 TOTP blobs. Turned off
   * once their counts reach 0 (docs/dev-setup.md); with `off` each fails like a wrong credential.
   */
  legacySecrets: boolean;
  /**
   * S-085: `X2F_DEVICE_BOUND_SESSIONS` (`off` by default, or `on`): device-bound sessions
   * (auth/deviceBound.ts). Off, nothing is bound and nothing new is checked (the kill switch).
   * Optional so a config built without it reads as off.
   */
  deviceBoundSessions?: boolean;
  /**
   * Owner Jess, 28 Nov 2026 (no new passwords): `X2F_ALLOW_PASSWORD_SIGNUP` (`off` by default, or
   * `on`): whether `POST /v1/register/password` makes new trader accounts. Off, it answers 403
   * `password-signup-closed`; logging in with an existing account's password is untouched. Only
   * the demo seed, the regtest kit and the API tests turn it on, never production. Optional so a
   * config built without it reads as off.
   */
  passwordSignup?: boolean;
  /**
   * Owner rule p5-7 (Jabber account-change notices): the key ring that seals each Jabber address at
   * rest (`X2F_JABBER_KEYS`, env or file, like the other rings). Optional: without it, or without
   * `xmpp`, the Jabber set-up answers 503 `jabber-unavailable`.
   */
  jabberKeys: Keyring | null;
  /** X2F's own sending account (`X2F_XMPP_*`). GAP: the production account and server are not set up yet. */
  xmpp: XmppConfig | null;
  /**
   * Plan 4 Task 19 (review m1): the key of the training library's opaque case id (HMAC-SHA-256 of
   * the trade code and dispute seq, `trainingId`), `X2F_TRAINING_ID_KEY` (or `_FILE`): base64 of 32
   * random bytes, its own key (never shared with another secret). Unset, a fixed development key
   * (`DEV_TRAINING_ID_KEY`) on stagenet and testnet; required on mainnet.
   */
  trainingIdKey: Uint8Array;
  /**
   * Lien recovery, review B2: X2F's fee wallet address (`X2F_FEE_WALLET`, optional; the same address
   * every app and the moderation service have built in). Never accepted or reserved as a creditor's
   * recovery address. Unset: the moderation service still refuses to sign one (docs/lien-recovery.md).
   */
  feeWallet?: string | null;
  /**
   * Owner 26 Nov 2026: X2F's hot payroll wallet's address (`X2F_PAYROLL_WALLET`, optional here), paid
   * the other half of every 1%. Never a recovery address either (as the fee wallet, review B2).
   */
  payrollWallet?: string | null;
}

/**
 * The development training id key (review m1): public, so only for stagenet and testnet. With it
 * anyone holding a trade code can compute its training id, which is all the key prevents.
 */
export const DEV_TRAINING_ID_KEY: Uint8Array = new Uint8Array(createHash('sha256').update('x2f/dev-training-id-key (public, never for mainnet)').digest());

/**
 * X2F's Jabber sending account. The connection is through a SOCKS5 proxy (Tor) only, then direct
 * TLS only (XEP-0368, default port 5223), certificate checked against `domain`; there is no direct
 * connection and no plaintext or STARTTLS path at all.
 */
export interface XmppConfig {
  /** The bare address messages come from, e.g. `x2f-alerts@xmpp.example.org`. */
  jid: string;
  /** Its password (`X2F_XMPP_PASSWORD` or `X2F_XMPP_PASSWORD_FILE`). Never logged. */
  password: string;
  /** Where to connect (default: the address's domain; a `.onion` name is fine) and its direct-TLS port (default 5223). */
  host: string;
  port: number;
  /**
   * The SOCKS5 proxy every connection goes through (`X2F_XMPP_SOCKS`, required: owner ruling p11-31,
   * Tor is mandatory), normally the local Tor daemon. An IP address, never a name; `host` is handed
   * to it unresolved.
   */
  socks: { host: string; port: number };
  /**
   * `X2F_XMPP_TLS_PIN`: the SHA-256 fingerprint of the server's own certificate (64 lower-case hex
   * digits), for X2F's server as a Tor onion service, where no public CA vouches for the name. Only
   * accepted when both the address's domain and `host` are v3 `.onion` names; then that exact
   * certificate is the only one accepted, and it must still name the domain and be in date (xmpp.ts).
   * Absent: the certificate must be valid for the domain under the system's CAs.
   */
  tlsPin?: string;
}

/**
 * A versioned set of 32-byte secrets. New values always use `current`; the others are kept only so
 * older stored values still verify or open until they are rehashed, rewrapped or regenerated.
 */
export interface Keyring {
  current: number;
  keys: ReadonlyMap<number, Uint8Array>;
}

type Env = Record<string, string | undefined>;

const NETWORKS = ['mainnet', 'stagenet', 'testnet'] as const;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

// Errors name the variable only, never its value (DATABASE_URL, X2F_SERVER_KEY and the key rings are secrets).
function missing(name: string): Error {
  return new Error(`config: ${name} is missing`);
}
function malformed(name: string, why: string): Error {
  return new Error(`config: ${name} is malformed (${why})`);
}

function required(env: Env, name: string): string {
  const v = env[name];
  if (v === undefined || v === '') throw missing(name);
  return v;
}

function parseOrigins(raw: string, allowInsecure: boolean): string[] {
  const list = raw.split(',').map((s) => s.trim());
  // Review m-4: the same plain-origin check as the OCR worker CSP (origins.ts).
  for (const o of list) {
    if (plainOrigin(o, SITE_SCHEMES) === null) throw malformed('X2F_ORIGINS', 'each entry must be an exact origin such as https://example.org');
    if (!clearTextAllowed(o, allowInsecure)) {
      throw malformed('X2F_ORIGINS', 'http only for 127.0.0.1, [::1], localhost or a .onion host, unless X2F_ALLOW_INSECURE_ORIGINS=1');
    }
  }
  return list;
}

/** True when `publicKey` is the P-256 public point of `privateKey` (both base64url). */
function vapidPairMatches(publicKey: string, privateKey: string): boolean {
  try {
    const ecdh = createECDH('prime256v1');
    ecdh.setPrivateKey(Buffer.from(privateKey, 'base64url'));
    return ecdh.getPublicKey().toString('base64url') === publicKey;
  } catch {
    return false;
  }
}

/** Key ids are stored in `smallint` columns and in the sealed-blob header: 1..32767. */
const KEY_ID = /^[1-9][0-9]{0,4}$/;
const KEY_ID_MAX = 32_767;

/**
 * A key ring's text: `<NAME>` from the environment, or the contents of the file `<NAME>_FILE`
 * (a regular file readable only by the API user, chmod 600), never both.
 */
function ringSource(env: Env, name: string): string {
  const direct = env[name];
  const path = env[`${name}_FILE`];
  const hasDirect = direct !== undefined && direct !== '';
  const hasPath = path !== undefined && path !== '';
  if (hasDirect && hasPath) throw malformed(name, `set ${name} or ${name}_FILE, not both`);
  if (!hasPath) {
    if (!hasDirect) throw missing(name);
    return direct;
  }
  const refuse = (why: string) => new Error(`config: ${name}_FILE ${why}`);
  let text: string;
  try {
    const info = statSync(path);
    if (!info.isFile()) throw refuse('is not a regular file');
    if ((info.mode & 0o077) !== 0) throw refuse('must be readable only by the API user (chmod 600)');
    // Skipped where the platform has no user ids (Windows).
    if (typeof process.getuid === 'function' && info.uid !== process.getuid()) throw refuse('must be owned by the API user');
    text = readFileSync(path, 'utf8');
  } catch (e) {
    if (e instanceof Error && e.message.startsWith(`config: ${name}_FILE`)) throw e;
    throw refuse('is not a readable file');
  }
  return text;
}

/**
 * `<id>:<base64 of 32 random bytes>[,<id>:<base64>...]`; the first entry is the current key. Ids
 * are 1..32767 and unique. Errors name the variable only, never a key.
 */
function parseKeyring(name: string, raw: string): Keyring {
  const shape = 'comma list of <id>:<base64 of 32 random bytes>, id 1-32767, newest first';
  const keys = new Map<number, Uint8Array>();
  let current: number | undefined;
  for (const entry of raw.trim().split(',')) {
    const at = entry.indexOf(':');
    const idText = entry.slice(0, at).trim();
    const keyText = entry.slice(at + 1).trim();
    if (at < 0 || !KEY_ID.test(idText) || !BASE64.test(keyText)) throw malformed(name, shape);
    const id = Number(idText);
    const key = new Uint8Array(Buffer.from(keyText, 'base64'));
    if (id > KEY_ID_MAX || key.length !== 32) throw malformed(name, shape);
    if (keys.has(id)) throw malformed(name, 'each id once');
    for (const other of keys.values()) if (timingSafeEqual(other, key)) throw malformed(name, 'each key once');
    keys.set(id, key);
    current ??= id;
  }
  if (current === undefined) throw malformed(name, shape);
  return { current, keys };
}

/**
 * `X2F_TRAINING_ID_KEY` (or `X2F_TRAINING_ID_KEY_FILE`, as for the key rings): base64 of 32 random
 * bytes. Unset: the development key, except on mainnet, where it is required and may not be the
 * development key.
 */
function parseTrainingIdKey(env: Env, network: Config['moneroNetwork']): Uint8Array {
  const name = 'X2F_TRAINING_ID_KEY';
  if (!env[name] && !env[`${name}_FILE`]) {
    if (network === 'mainnet') throw missing(name);
    return DEV_TRAINING_ID_KEY;
  }
  const raw = ringSource(env, name).trim();
  if (!BASE64.test(raw)) throw malformed(name, 'base64 of 32 random bytes');
  const key = new Uint8Array(Buffer.from(raw, 'base64'));
  if (key.length !== 32) throw malformed(name, 'base64 of 32 random bytes');
  // Re-review m4: a copied stagenet setting must not put the public key on mainnet.
  if (network === 'mainnet' && timingSafeEqual(key, DEV_TRAINING_ID_KEY)) throw malformed(name, 'the public development key is refused on mainnet');
  return key;
}

/** The key rings and `serverKey` must not share a key: each secret protects one thing only. */
function assertSeparate(serverKey: Uint8Array, rings: Array<[string, Keyring]>): void {
  const seen: Uint8Array[] = [serverKey];
  for (const [name, ring] of rings) {
    for (const key of ring.keys.values()) {
      if (seen.some((k) => timingSafeEqual(k, key))) {
        throw malformed(name, 'its keys must be separate from X2F_SERVER_KEY and from the other key rings');
      }
    }
    seen.push(...ring.keys.values());
  }
}

/** Reads the API's settings; throws naming the first missing or malformed variable. */
export function loadConfig(env: Env): Config {
  const siteName = env.X2F_SITE_NAME || 'X2F';
  const origins = parseOrigins(required(env, 'X2F_ORIGINS'), env.X2F_ALLOW_INSECURE_ORIGINS === '1');

  const rpId = required(env, 'X2F_RP_ID');
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(rpId)) {
    throw malformed('X2F_RP_ID', 'a lower-case host name');
  }

  const databaseUrl = required(env, 'DATABASE_URL');
  if (!/^postgres(ql)?:\/\//.test(databaseUrl)) throw malformed('DATABASE_URL', 'a postgres:// URL');

  const leakedListPath = required(env, 'X2F_LEAKED_LIST_PATH');

  const rawKey = required(env, 'X2F_SERVER_KEY');
  if (!BASE64.test(rawKey)) throw malformed('X2F_SERVER_KEY', 'base64 of 32 random bytes');
  const serverKey = new Uint8Array(Buffer.from(rawKey, 'base64'));
  if (serverKey.length !== 32) throw malformed('X2F_SERVER_KEY', 'base64 of 32 random bytes');

  const attestationDir = env.X2F_ATTESTATION_DIR || 'apps/api/data/fido-mds';

  const network = required(env, 'X2F_MONERO_NETWORK');
  const moneroNetwork = NETWORKS.find((n) => n === network);
  if (!moneroNetwork) throw malformed('X2F_MONERO_NETWORK', 'mainnet, stagenet or testnet');

  const termsVersion = required(env, 'X2F_TERMS_VERSION');
  if (termsVersion.length > 32) throw malformed('X2F_TERMS_VERSION', 'at most 32 characters');

  const pgpSigningKeyPath = required(env, 'X2F_PGP_SIGNING_KEY_PATH');

  const pgpSigningFingerprint = required(env, 'X2F_PGP_SIGNING_FINGERPRINT');
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(pgpSigningFingerprint)) {
    throw malformed('X2F_PGP_SIGNING_FINGERPRINT', 'lower-case hex, 40 or 64 characters');
  }

  const priceSources = parsePriceSources(env.PRICE_SOURCES);
  const fxSources = parseFxSources(env.FX_SOURCES);
  const priceRoutes = parsePriceRoutes(env.PRICE_ROUTES);
  const priceRouteMaxGapBps = parsePriceRouteMaxGap(env.PRICE_ROUTE_MAX_GAP_PCT);
  const passwordPeppers = parseKeyring('X2F_PASSWORD_PEPPERS', ringSource(env, 'X2F_PASSWORD_PEPPERS'));
  const recoveryCodeKeys = parseKeyring('X2F_RECOVERY_CODE_KEYS', ringSource(env, 'X2F_RECOVERY_CODE_KEYS'));
  const totpKeys = parseKeyring('X2F_TOTP_KEYS', ringSource(env, 'X2F_TOTP_KEYS'));
  const loginNameKeys = parseKeyring('X2F_LOGIN_NAME_KEYS', ringSource(env, 'X2F_LOGIN_NAME_KEYS'));
  const ticketKeys = parseKeyring('X2F_TICKET_KEYS', ringSource(env, 'X2F_TICKET_KEYS'));
  const legacy = env.X2F_LEGACY_SECRETS || 'on';
  if (legacy !== 'on' && legacy !== 'off') throw malformed('X2F_LEGACY_SECRETS', 'on or off');
  const legacySecrets = legacy === 'on';
  const bound = env.X2F_DEVICE_BOUND_SESSIONS || 'off';
  if (bound !== 'on' && bound !== 'off') throw malformed('X2F_DEVICE_BOUND_SESSIONS', 'on or off');
  const deviceBoundSessions = bound === 'on';
  const signup = env.X2F_ALLOW_PASSWORD_SIGNUP || 'off';
  if (signup !== 'on' && signup !== 'off') throw malformed('X2F_ALLOW_PASSWORD_SIGNUP', 'on or off');
  const passwordSignup = signup === 'on';
  const hasRing = (name: string) => Boolean(env[name] || env[`${name}_FILE`]);
  const jabberKeys = hasRing('X2F_JABBER_KEYS') ? parseKeyring('X2F_JABBER_KEYS', ringSource(env, 'X2F_JABBER_KEYS')) : null;
  const xmpp = parseXmpp(env);
  if (xmpp !== null && jabberKeys === null) throw missing('X2F_JABBER_KEYS');
  const trainingIdKey = parseTrainingIdKey(env, moneroNetwork);
  assertSeparate(serverKey, [
    ['X2F_TRAINING_ID_KEY', { current: 1, keys: new Map([[1, trainingIdKey]]) }],
    ['X2F_PASSWORD_PEPPERS', passwordPeppers], ['X2F_RECOVERY_CODE_KEYS', recoveryCodeKeys], ['X2F_TOTP_KEYS', totpKeys],
    ['X2F_LOGIN_NAME_KEYS', loginNameKeys], ['X2F_TICKET_KEYS', ticketKeys], ...(jabberKeys ? [['X2F_JABBER_KEYS', jabberKeys] as [string, Keyring]] : []),
  ]);

  // Task 19: Web Push needs a VAPID key pair (docs/dev-setup.md says how to make one).
  const vapidPublic = required(env, 'X2F_VAPID_PUBLIC');
  const pub = /^[A-Za-z0-9_-]{87}$/.test(vapidPublic) ? Buffer.from(vapidPublic, 'base64url') : null;
  if (!pub || pub.length !== 65 || pub[0] !== 0x04) {
    throw malformed('X2F_VAPID_PUBLIC', 'base64url of an uncompressed P-256 public key (65 bytes)');
  }
  const vapidPrivate = required(env, 'X2F_VAPID_PRIVATE');
  if (!/^[A-Za-z0-9_-]{43}$/.test(vapidPrivate) || Buffer.from(vapidPrivate, 'base64url').length !== 32) {
    throw malformed('X2F_VAPID_PRIVATE', 'base64url of a P-256 private key (32 bytes)');
  }
  if (!vapidPairMatches(vapidPublic, vapidPrivate)) throw malformed('X2F_VAPID_PUBLIC', 'not the public half of X2F_VAPID_PRIVATE');

  const feeWallet = env.X2F_FEE_WALLET ? env.X2F_FEE_WALLET.trim() : null;
  if (feeWallet !== null && !/^[1-9A-HJ-NP-Za-km-z]{95,106}$/.test(feeWallet)) throw malformed('X2F_FEE_WALLET', 'a Monero address');
  const payrollWallet = env.X2F_PAYROLL_WALLET ? env.X2F_PAYROLL_WALLET.trim() : null;
  if (payrollWallet !== null && !/^[1-9A-HJ-NP-Za-km-z]{95,106}$/.test(payrollWallet)) throw malformed('X2F_PAYROLL_WALLET', 'a Monero address');
  if (payrollWallet !== null && payrollWallet === feeWallet) throw malformed('X2F_PAYROLL_WALLET', 'not X2F_FEE_WALLET');

  return {
    siteName, origins, rpId, databaseUrl, leakedListPath, serverKey, attestationDir,
    moneroNetwork, termsVersion, pgpSigningKeyPath, pgpSigningFingerprint, passwordPeppers, recoveryCodeKeys, totpKeys,
    loginNameKeys, ticketKeys, legacySecrets, deviceBoundSessions, passwordSignup, vapidPublic, vapidPrivate, priceSources, fxSources, priceRoutes, priceRouteMaxGapBps,
    jabberKeys, xmpp, trainingIdKey, feeWallet, payrollWallet,
  };
}

/** A bare Jabber address: `local@domain`, lower-case ASCII, no resource. Also used for users' addresses (jabber/address.ts). */
export const BARE_JID = /^[a-z0-9._%+!#$*=?^`{|}~-]{1,64}@(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** A v3 Tor onion service name: 56 base32 characters, the last one the version (`d`), then `.onion`. */
export const ONION_V3 = /^[a-z2-7]{55}d\.onion$/;

/**
 * `X2F_XMPP_SOCKS`: `[socks5h://]<IPv4>:<port>` or `[socks5h://][<IPv6>]:<port>`. Only an IP
 * address, so the proxy is reached with no DNS lookup; `socks5h` because the proxy resolves the
 * server's name (a plain `socks5://` would mean resolving it here, which is never done).
 */
function parseSocks(raw: string): { host: string; port: number } | null {
  const m = /^(?:socks5h:\/\/)?(?:([0-9.]+)|\[([0-9a-fA-F:.]+)\]):([1-9][0-9]{0,4})$/.exec(raw);
  if (!m) return null;
  const host = m[1] ?? m[2]!;
  const port = Number(m[3]);
  if (port > 65_535 || isIP(host) !== (m[1] !== undefined ? 4 : 6)) return null;
  return { host, port };
}

/**
 * `X2F_XMPP_JID` turns sending on; then `X2F_XMPP_PASSWORD` (or `_FILE`) and `X2F_XMPP_SOCKS` (the
 * Tor SOCKS5 proxy; owner ruling p11-31) are required and `X2F_XMPP_HOST` / `X2F_XMPP_PORT` are
 * optional. `X2F_XMPP_TLS_PIN` is optional and only for a `.onion` domain and host (X2F's own
 * onion server, tools/jabber-onion). Without a proxy the API refuses to start. GAP (owner p5-7
 * build): X2F's production Jabber account and server are not set up; nothing here has a default
 * account or credential.
 */
function parseXmpp(env: Env): XmppConfig | null {
  const jid = env.X2F_XMPP_JID;
  if (jid === undefined || jid === '') {
    for (const n of ['X2F_XMPP_PASSWORD', 'X2F_XMPP_PASSWORD_FILE', 'X2F_XMPP_HOST', 'X2F_XMPP_PORT', 'X2F_XMPP_SOCKS', 'X2F_XMPP_TLS_PIN']) {
      if (env[n]) throw malformed(n, 'set X2F_XMPP_JID too, or none of the X2F_XMPP_ settings');
    }
    return null;
  }
  if (!BARE_JID.test(jid)) throw malformed('X2F_XMPP_JID', 'a lower-case bare address such as x2f-alerts@xmpp.example.org');
  const password = ringSource(env, 'X2F_XMPP_PASSWORD').replace(/\r?\n$/, '');
  if (password === '' || password.length > 1024) throw malformed('X2F_XMPP_PASSWORD', '1 to 1024 characters');
  const host = env.X2F_XMPP_HOST || jid.slice(jid.indexOf('@') + 1);
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(host)) throw malformed('X2F_XMPP_HOST', 'a lower-case host name');
  const rawPort = env.X2F_XMPP_PORT || '5223';
  const port = Number(rawPort);
  if (!/^[1-9][0-9]{0,4}$/.test(rawPort) || port > 65_535) throw malformed('X2F_XMPP_PORT', '1-65535');
  if (!env.X2F_XMPP_SOCKS) throw missing('X2F_XMPP_SOCKS');
  const socks = parseSocks(env.X2F_XMPP_SOCKS);
  if (socks === null) throw malformed('X2F_XMPP_SOCKS', 'the Tor SOCKS5 proxy as an IP address and port, e.g. 127.0.0.1:9050');
  if (!env.X2F_XMPP_TLS_PIN) return { jid, password, host, port, socks };
  // A pinned certificate only for X2F's own onion server, never in place of a CA for a public name.
  if (!ONION_V3.test(jid.slice(jid.indexOf('@') + 1)) || !ONION_V3.test(host)) {
    throw malformed('X2F_XMPP_TLS_PIN', 'only for a .onion X2F_XMPP_JID domain and X2F_XMPP_HOST');
  }
  const pin = /^(?:sha256:)?([0-9a-fA-F]{2}(?::?[0-9a-fA-F]{2}){31})$/.exec(env.X2F_XMPP_TLS_PIN.trim());
  if (!pin) throw malformed('X2F_XMPP_TLS_PIN', 'the SHA-256 fingerprint of the server certificate (64 hex digits, colons allowed)');
  return { jid, password, host, port, socks, tlsPin: pin[1]!.replace(/:/g, '').toLowerCase() };
}

/**
 * A purpose-bound key: HKDF-SHA-256 of `serverKey`, info `x2f/<label>`, 32 bytes. `totp` only
 * opens format-0 (pre-FU-C) sealed TOTP secrets until `rewrapTotpSecrets` has moved them.
 * `login-seal` seals the login name of a sign-up waiting in its challenge (FU-D, `sealNames`).
 * `terms-signature` seals the signature kept with an account (`sealTermsSignature`).
 * `pay-quote` signs a staff clock-out sheet's quote (Plan 4 Task 33, security review S2).
 * `ticket-body` opened support-ticket messages sealed before migration 861 (format 0; new ones are under X2F_TICKET_KEYS, tickets/store.ts).
 */
export function subkey(
  config: Config,
  label: 'totp' | 'decoy' | 'device' | 'pgp-key' | 'pgp-start' | 'name' | 'login-seal' | 'owner-setup' | 'terms-signature' | 'pay-quote' | 'ticket-body' | 'session-proof',
): Uint8Array {
  return new Uint8Array(hkdfSync('sha256', config.serverKey, new Uint8Array(0), `x2f/${label}`, 32));
}

/**
 * Startup check (R7): the official signing key must be a regular file this process can read and
 * no one else can (no group or other permission bits). Task 7's `loadPgpSigner` then checks the
 * key itself and its fingerprint.
 */
export async function assertSigningKeyFile(path: string): Promise<void> {
  const refuse = (why: string) => new Error(`config: X2F_PGP_SIGNING_KEY_PATH ${why}`);
  let info;
  try {
    info = await stat(path);
    await access(path, constants.R_OK);
  } catch {
    throw refuse('is not a readable file');
  }
  if (!info.isFile()) throw refuse('is not a regular file');
  if ((info.mode & 0o077) !== 0) throw refuse('must be readable only by the API user (chmod 600)');
}
