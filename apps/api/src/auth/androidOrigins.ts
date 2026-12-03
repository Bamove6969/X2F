import type { AccountKind } from '@x2f/accounts';

/**
 * Native Android passkeys (Credential Manager). A passkey made or used by an Android app reports
 * no web origin in its clientDataJSON but `android:apk-key-hash:<hash>`, the hash being the
 * base64url (no padding) SHA-256 of the app's signing certificate. The RP ID stays the site's own
 * (`X2F_RP_ID` / `X2F_STAFF_RP_ID`): Android lets the app use it only when the RP ID's host serves
 * a Digital Asset Links file naming the app (`assetLinksFor` below, served by `assetLinksRoutes`).
 *
 * Off unless configured; with the variables unset nothing changes. Each list is exact strings: no
 * prefix, wildcard or case games, compared with `Array.includes` by @simplewebauthn/server.
 *
 * - `X2F_ANDROID_APK_KEY_HASHES`: the trader app's origins. Applies to `trader` and `member`
 *   accounts (both log in through the trader app).
 * - `X2F_ANDROID_STAFF_APK_KEY_HASHES`: staff accounts only, separately, and empty unless set.
 * - The owner never: the owner logs in with an attested security key on the staff web only.
 *
 * docs/android-auth.md says how to set them and what a native client must still send.
 */

export const ANDROID_ORIGIN_PREFIX = 'android:apk-key-hash:';
/** The prefix, then exactly 43 base64url characters (32 bytes, unpadded). */
const ANDROID_ORIGIN = /^android:apk-key-hash:[A-Za-z0-9_-]{43}$/;
/** A Java/Android application ID: two or more dot-separated segments, each starting with a letter. */
const ANDROID_PACKAGE = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/;

export interface AndroidConfig {
  /** Trader app origins (`X2F_ANDROID_APK_KEY_HASHES`); for trader and member accounts. */
  androidTraderOrigins?: readonly string[];
  /** Staff app origins (`X2F_ANDROID_STAFF_APK_KEY_HASHES`); for staff accounts. Never the owner. */
  androidStaffOrigins?: readonly string[];
  /** `X2F_ANDROID_PACKAGE`: the trader app's application ID, for `/.well-known/assetlinks.json`. */
  androidPackage?: string | null;
}

const malformed = (name: string, why: string) => new Error(`config: ${name} is malformed (${why})`);

/**
 * Parses one comma-separated list of Android origins. Unset or empty → []. Every entry must be
 * exactly `android:apk-key-hash:` and the canonical base64url of 32 bytes; a blank entry, a
 * duplicate, padding, standard base64, a hex fingerprint or anything else fails start-up.
 */
export function parseAndroidOrigins(name: string, raw: string | undefined): string[] {
  if (raw === undefined || raw === '') return [];
  const list = raw.split(',').map((s) => s.trim());
  const why = `each entry must be ${ANDROID_ORIGIN_PREFIX} followed by the 43-character base64url SHA-256 of the app signing certificate`;
  for (const o of list) {
    if (!ANDROID_ORIGIN.test(o)) throw malformed(name, why);
    const hash = o.slice(ANDROID_ORIGIN_PREFIX.length);
    // Canonical only: the last character must carry no stray bits, so one hash has one spelling.
    if (Buffer.from(hash, 'base64url').toString('base64url') !== hash) throw malformed(name, why);
  }
  if (new Set(list).size !== list.length) throw malformed(name, 'an entry is listed twice');
  return list;
}

/** Reads the Android settings from the environment; throws naming the first malformed variable. */
export function loadAndroidConfig(env: Record<string, string | undefined>): Required<AndroidConfig> {
  const androidTraderOrigins = parseAndroidOrigins('X2F_ANDROID_APK_KEY_HASHES', env.X2F_ANDROID_APK_KEY_HASHES);
  const androidStaffOrigins = parseAndroidOrigins('X2F_ANDROID_STAFF_APK_KEY_HASHES', env.X2F_ANDROID_STAFF_APK_KEY_HASHES);
  const pkg = env.X2F_ANDROID_PACKAGE;
  let androidPackage: string | null = null;
  if (pkg !== undefined && pkg !== '') {
    if (!ANDROID_PACKAGE.test(pkg) || pkg.length > 255) throw malformed('X2F_ANDROID_PACKAGE', 'an Android application ID such as org.example.app');
    // A package with no certificate would publish an asset-links file that vouches for nothing.
    if (androidTraderOrigins.length === 0) throw malformed('X2F_ANDROID_PACKAGE', 'set only together with X2F_ANDROID_APK_KEY_HASHES');
    androidPackage = pkg;
  }
  return { androidTraderOrigins, androidStaffOrigins, androidPackage };
}

/**
 * The Android origins a WebAuthn ceremony for an account of `kind` also accepts, beside the web
 * origins. Trader and member: the trader list. Staff: the staff list. Owner (and anything else): none.
 */
export function androidOriginsFor(config: AndroidConfig, kind: AccountKind): readonly string[] {
  switch (kind) {
    case 'trader':
    case 'member':
      return config.androidTraderOrigins ?? [];
    case 'staff':
      return config.androidStaffOrigins ?? [];
    default:
      return [];
  }
}

/** `android:apk-key-hash:<b64url>` → `AB:CD:...`, the SHA-256 fingerprint form asset links use. */
export function certFingerprint(origin: string): string {
  const hex = Buffer.from(origin.slice(ANDROID_ORIGIN_PREFIX.length), 'base64url').toString('hex').toUpperCase();
  return hex.match(/../g)!.join(':');
}

/**
 * The Digital Asset Links statement list for the trader app, or null when `X2F_ANDROID_PACKAGE` is
 * unset. Only `get_login_creds` (passkeys and saved logins); no `handle_all_urls` (app links are not
 * part of this change).
 */
export function assetLinksFor(config: AndroidConfig): object[] | null {
  if (!config.androidPackage || !config.androidTraderOrigins?.length) return null;
  return [
    {
      relation: ['delegate_permission/common.get_login_creds'],
      target: {
        namespace: 'android_app',
        package_name: config.androidPackage,
        sha256_cert_fingerprints: config.androidTraderOrigins.map(certFingerprint),
      },
    },
  ];
}
