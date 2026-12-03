import { createHmac, randomBytes } from 'node:crypto';
import { actionHash, checkKeyName, defaultKeyName, sameKeyName, type AccountKind, type ConfirmAction } from '@x2f/accounts';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { staffLoginChallenge } from '@x2f/staff';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Deps } from '../app.js';
import { SIGNED_BODY_LIMIT } from '../termsSignature.js';
import { addAlert } from '../alerts.js';
import {
  assertTradeTagFree, assertNewNames, assertTraderTermsAccepted, createAccount, loginNameLookup, loginTagMatch, openNames, retagLoginName, sealNames,
} from '../accounts.js';
import { subkey } from '../config.js';
import type { Queryable } from '../db/pool.js';
import { ApiError } from '../errors.js';
import { parseConfirmAction } from './actionInput.js';
import { hasCertificateChain, isUnknownAuthenticator, withoutAttestation } from './attestation.js';
import { consumeChallenge, takeStartBudgetUnlessOpen, type ChallengeRow } from './challenges.js';
import { confirmerOf, issueConfirmToken, onlyIfNew, passedOnWindow, recheckWindowInTx, requireConfirm, staleTermsOnlyToExtend } from './confirm.js';
import { deviceHash, ensureDeviceCookie } from './device.js';
import { completeLogin, type LoginResult, type OneFactorRule } from './login.js';
import { assertMethodAllowed } from './methods.js';
import { androidOriginsFor } from './androidOrigins.js';
import { realmOf, requireSession, startSession } from './sessions.js';
import { requireLiveSessionInTx, withTx } from './liveSession.js';

export type CredentialKind = 'passkey' | 'security-key';

/** WebAuthn challenges live 5 minutes; at exactly 5:00 they are refused. */
export const WEBAUTHN_TTL_MS = 5 * 60_000;
/**
 * At most this many security keys per account (FU-A review I2), so that a login by name can always
 * list exactly this many credential IDs, real ones padded with decoys: the entry count then never
 * says whether a login name exists. The next key is refused with 409 `security-key-limit`.
 */
export const MAX_SECURITY_KEYS = 5;
/**
 * ES256, EdDSA, RS256, in that order of preference (owner 25 Nov security-key report). An
 * authenticator makes its key with the first one it supports, so ES256 first: every FIDO2 key
 * (YubiKey 5, Titan, Feitian, SoloKey, Nitrokey) and every platform does it, and Android's FIDO
 * stack and some older key firmware handle it best; EdDSA and RS256 stay accepted for keys that do
 * only those. Verification accepts all three either way.
 */
const ALGORITHMS = [-7, -8, -257];
/** base64url of a credential ID (at most 1023 bytes, WebAuthn's limit). */
const CREDENTIAL_ID = /^[A-Za-z0-9_-]{16,1364}$/;
const ZERO_AAGUID = '00000000-0000-0000-0000-000000000000';
/** Never an account ID: the credentials query a decoy runs so it costs what a real lookup costs. */
const NIL_UUID = '00000000-0000-0000-0000-000000000000';
/** WebAuthn's defined transports; anything else a client reports is dropped. */
const KNOWN_TRANSPORTS: ReadonlySet<string> = new Set(['usb', 'nfc', 'ble', 'hybrid', 'internal', 'smart-card']);

const b64url = (b: Uint8Array): string => Buffer.from(b).toString('base64url');

/**
 * The origins a ceremony for an `accountKind` account accepts in clientDataJSON: the site's web
 * origins exactly, plus that kind's configured Android app origins (auth/androidOrigins.ts; none
 * unless set, never for the owner). The RP ID is never widened.
 */
function expectedOrigins(config: Deps['config'], accountKind: AccountKind): string[] {
  return [...config.origins, ...androidOriginsFor(config, accountKind)];
}
const failed = (): ApiError => new ApiError(401, 'webauthn-failed');

/**
 * Review of lead-signup-rules-main, m1: the `detail` of a login's 401 `webauthn-failed` when the
 * assertion checked out in every way except user verification (a key without a PIN, or one asked
 * not to check it). Said only then: any other failure stays the plain refusal. COPY-UNSIGNED
 */
export const KEY_NEEDS_PIN = "Your key needs its PIN (or fingerprint) to log in. Set one in your key's settings, then try again.";
const expired = (): ApiError => new ApiError(400, 'challenge-expired');
/**
 * Owner 25 Nov security-key report: a registration refused only because the key did not verify its
 * user (no PIN set, or the key was asked not to check it) says so with `reason: 'needs-pin'`, so the
 * web can say "set a PIN on your key" instead of a bare "couldn't be checked". Sent only when the
 * very same response verifies in every other way (challenge, origin, RP ID, presence, key); the key
 * is still not added. The web words it (keyErrors.ts).
 */
const needsPin = (): ApiError => new ApiError(401, 'webauthn-failed', { reason: 'needs-pin' });

function record(body: unknown): Record<string, unknown> {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new ApiError(400, 'bad-request');
  return body as Record<string, unknown>;
}

function str(rec: Record<string, unknown>, key: string): string {
  const v = rec[key];
  if (typeof v !== 'string') throw new ApiError(400, 'bad-request');
  return v;
}

function optStr(rec: Record<string, unknown>, key: string): string | undefined {
  const v = rec[key];
  if (v === undefined) return undefined;
  if (typeof v !== 'string') throw new ApiError(400, 'bad-request');
  return v;
}

function credentialKind(v: unknown): CredentialKind {
  if (v === 'passkey' || v === 'security-key') return v;
  throw new ApiError(400, 'bad-request');
}

/**
 * A name sent with a new key, as `checkKeyName` keeps it, or null when none was sent or it does not
 * pass (security review of wip/lead-seckey-fix, item 3: one rule for every key name). A null name
 * never fails the registration: `insertCredential` gives the key its default name instead.
 */
function cleanLabel(label: string | undefined): string | null {
  if (label === undefined) return null;
  const checked = checkKeyName(label);
  return checked.ok ? checked.name : null;
}

/**
 * The name a new key is stored under: `label` unless null or already another key's name on the
 * account (`sameKeyName`), else the first free "Security key N" / "Passkey N", N from the count of
 * that kind plus one. The caller's transaction holds the account row where it can race.
 */
async function keyLabelFor(db: Queryable, accountId: string, kind: CredentialKind, label: string | null): Promise<string> {
  const { rows } = await db.query<{ label: string; kind: string }>('select label, kind from webauthn_credentials where account_id = $1', [accountId]);
  const taken = (l: string) => rows.some((r) => sameKeyName(r.label, l));
  if (label !== null && !taken(label)) return label;
  let n = rows.filter((r) => r.kind === kind).length + 1;
  while (taken(defaultKeyName(kind, n))) n++;
  return defaultKeyName(kind, n);
}

// ---------------------------------------------------------------------------------------------
// Policy

/**
 * Which credentials an account kind may log in with (R1, P2-I5). Owner: only an attested security
 * key. Staff: an attested security key, or a passkey (unattested); Task 10's `pairAllowed` says
 * which two make a login. Traders: any passkey or security key. The authenticator's
 * self-reported device type and backup flags are never trusted for this. Otherwise 403
 * `method-not-allowed`.
 */
export function assertCredentialAllowed(accountKind: AccountKind, info: { kind: string; attested: boolean }): void {
  const ok =
    accountKind === 'trader'
      ? info.kind === 'passkey' || info.kind === 'security-key'
      : (info.kind === 'security-key' && info.attested) || ((accountKind === 'staff' || accountKind === 'member') && info.kind === 'passkey');
  if (!ok) throw new ApiError(403, 'method-not-allowed');
}

/**
 * The registration settings for a credential kind and account kind. Passkey: resident key and user
 * verification required. Security key: no resident key, user verification required (its PIN; owner,
 * 16 Nov 2026, for every account kind), roaming authenticators only, hinted as a security key.
 * Attestation `direct` for staff and owner security keys, `none` otherwise
 * (a staff passkey cannot be attested). An owner passkey → 403 `method-not-allowed`.
 */
export function registrationOptionsFor(kind: CredentialKind, accountKind: AccountKind) {
  if (accountKind === 'owner' && kind === 'passkey') throw new ApiError(403, 'method-not-allowed');
  return {
    attestationType: accountKind !== 'trader' && kind === 'security-key' ? ('direct' as const) : ('none' as const),
    authenticatorSelection:
      kind === 'passkey'
        ? { residentKey: 'required' as const, userVerification: 'required' as const }
        : {
            residentKey: 'discouraged' as const,
            userVerification: 'required' as const,
            authenticatorAttachment: 'cross-platform' as const,
          },
    supportedAlgorithmIDs: ALGORITHMS,
    timeout: WEBAUTHN_TTL_MS,
    // hints ['security-key']: the browser goes straight to "insert or tap your key" (USB, NFC, BLE).
    ...(kind === 'security-key' ? { preferredAuthenticatorType: 'securityKey' as const } : {}),
  };
}

// ---------------------------------------------------------------------------------------------
// Storage

interface CredentialRow {
  id: string;
  account_id: string;
  credential_id: Buffer;
  public_key: Buffer;
  counter: string;
  kind: CredentialKind;
  transports: string[] | null;
  attested: boolean;
  aaguid: string | null;
  account_kind: AccountKind;
  webauthn_user_id: Buffer;
}

const CREDENTIAL_SELECT = `select c.id, c.account_id, c.credential_id, c.public_key, c.counter, c.kind, c.transports, c.attested, c.aaguid,
                                  a.kind as account_kind, a.webauthn_user_id
                             from webauthn_credentials c join accounts a on a.id = c.account_id`;

interface AccountRow {
  id: string;
  /** The public Trade Tag: the only name an authenticator ever stores or shows (never the login name). */
  trade_tag: string;
  kind: AccountKind;
  webauthn_user_id: Buffer;
}

async function accountById(db: Queryable, accountId: string): Promise<AccountRow> {
  const { rows } = await db.query<AccountRow>('select id, trade_tag, kind, webauthn_user_id from accounts where id = $1', [accountId]);
  if (!rows[0]) throw new ApiError(401, 'not-authenticated');
  return rows[0];
}

interface CredentialSummary {
  credential_id: Buffer;
  kind: CredentialKind;
  attested: boolean;
  aaguid: string | null;
}

async function credentialsOf(db: Queryable, accountId: string): Promise<CredentialSummary[]> {
  const { rows } = await db.query<CredentialSummary>(
    'select credential_id, kind, attested, aaguid from webauthn_credentials where account_id = $1 order by created_at, id',
    [accountId],
  );
  return rows;
}

interface NewCredential {
  credentialId: string;
  publicKey: Uint8Array;
  counter: number;
  kind: CredentialKind;
  transports: string[];
  backedUp: boolean;
  deviceType: string;
  attested: boolean;
  aaguid: string | null;
  /** The attestation statement format the registration carried (`none`, `packed`, ...). */
  fmt: string;
}

/** How many security keys the account holds; 409 `security-key-limit` when another would exceed `MAX_SECURITY_KEYS`. */
async function assertSecurityKeyRoom(db: Queryable, accountId: string): Promise<void> {
  const { rows } = await db.query<{ n: number }>(
    "select count(*)::int as n from webauthn_credentials where account_id = $1 and kind = 'security-key'",
    [accountId],
  );
  if (rows[0]!.n >= MAX_SECURITY_KEYS) throw new ApiError(409, 'security-key-limit');
}

/**
 * Stores a credential. A security key is counted against `MAX_SECURITY_KEYS` first; a caller that
 * must be race-proof locks the account row in its transaction (`addKeyFinish`).
 */
async function insertCredential(db: Queryable, accountId: string, c: NewCredential, name: string | null, now: Date): Promise<string> {
  if (c.kind === 'security-key') await assertSecurityKeyRoom(db, accountId);
  const label = await keyLabelFor(db, accountId, c.kind, name);
  try {
    const { rows } = await db.query<{ id: string }>(
      `insert into webauthn_credentials
         (account_id, credential_id, public_key, counter, kind, transports, backed_up, device_type, attested, aaguid, label, created_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) returning id`,
      [
        accountId, Buffer.from(c.credentialId, 'base64url'), Buffer.from(c.publicKey), c.counter, c.kind, c.transports,
        c.backedUp, c.deviceType, c.attested, c.aaguid, label, now,
      ],
    );
    return rows[0]!.id;
  } catch (e) {
    // The same authenticator credential on any account: refused without saying where.
    if ((e as { code?: string }).code === '23505') throw failed();
    throw e;
  }
}

async function storeChallenge(
  deps: Deps,
  req: FastifyRequest,
  a: { accountId: string | null; sessionId: string | null; purpose: string; method: string; challenge: string; payload: object },
): Promise<string> {
  const now = deps.clock();
  const { rows } = await deps.db.query<{ id: string }>(
    `insert into challenges (account_id, session_id, device_hash, purpose, method, webauthn_challenge, payload, created_at, expires_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning id`,
    [
      a.accountId, a.sessionId, deviceHash(req), a.purpose, a.method, a.challenge, JSON.stringify(a.payload), now,
      new Date(now.getTime() + WEBAUTHN_TTL_MS),
    ],
  );
  return rows[0]!.id;
}

// ---------------------------------------------------------------------------------------------
// Ceremonies

function challengeString(c: string | Uint8Array): string {
  return typeof c === 'string' ? c : b64url(c);
}

async function buildRegistrationOptions(
  deps: Pick<Deps, 'config'>,
  a: { kind: CredentialKind; accountKind: AccountKind; userID: Uint8Array; userName: string; exclude: Buffer[]; challenge?: Uint8Array },
): Promise<PublicKeyCredentialCreationOptionsJSON> {
  return generateRegistrationOptions({
    rpName: deps.config.siteName,
    rpID: deps.config.rpId,
    userName: a.userName,
    userID: new Uint8Array(a.userID),
    excludeCredentials: a.exclude.map((id) => ({ id: b64url(id) })),
    ...(a.challenge ? { challenge: new Uint8Array(a.challenge) } : {}),
    ...registrationOptionsFor(a.kind, a.accountKind),
  });
}

/**
 * Checks a registration response: origin, RP ID, type `webauthn.create`, user presence, the
 * challenge, and user verification (every credential, owner 16 Nov 2026); then decides `attested` (a `packed` statement
 * with a certificate chain that `MetadataService` verified against the snapshot, and an AAGUID on
 * the owner's allowlist for the owner, staff's otherwise) and applies `assertCredentialAllowed`. `kind` null (Plan 4's helper) means: attested →
 * security key, otherwise passkey. Any verification error → 401 `webauthn-failed`, except: staff,
 * owner or member with a model outside the snapshot → 403 `method-not-allowed`; a trader's response
 * whose attestation statement fails is checked again without it.
 */
async function verifyRegistration(
  deps: Deps,
  a: { accountKind: AccountKind; kind: CredentialKind | null; response: unknown; expectedChallenge: string },
): Promise<NewCredential> {
  const verify = (response: RegistrationResponseJSON, requireUserVerification = true) =>
    verifyRegistrationResponse({
      response,
      expectedChallenge: a.expectedChallenge,
      expectedOrigin: expectedOrigins(deps.config, a.accountKind),
      expectedRPID: deps.config.rpId,
      expectedType: 'webauthn.create',
      requireUserPresence: true,
      // Owner, 16 Nov 2026: user verification on every registration, passkey and security key alike.
      requireUserVerification,
      supportedAlgorithmIDs: ALGORITHMS,
    });
  /** The refusal for a response that did not verify: `needs-pin` when only user verification was missing. */
  const refusal = async (response: RegistrationResponseJSON | null): Promise<ApiError> => {
    if (response === null) return failed();
    try {
      const r = await verify(response, false);
      return r.verified && !r.registrationInfo.userVerified ? needsPin() : failed();
    } catch {
      return failed();
    }
  };
  let result;
  try {
    result = await verify(a.response as RegistrationResponseJSON);
  } catch (e) {
    // Strict metadata: an attested authenticator outside the snapshot is not allowed for staff or the owner.
    if (a.accountKind !== 'trader' && isUnknownAuthenticator(e)) throw new ApiError(403, 'method-not-allowed');
    // A trader's key of any model is a login method (owner demo 13 Nov): checked as unattested.
    // Any failure of the statement counts (review M1: a model outside the snapshot, a chain from
    // another root, an expired leaf, an alg the statement does not list): a trader's `attested`
    // carries no weight, and the retry still checks challenge, origin, RP ID, type, flags and key.
    const plain = a.accountKind === 'trader' ? withoutAttestation(a.response as RegistrationResponseJSON) : null;
    if (plain === null) throw await refusal(a.accountKind === 'trader' ? null : (a.response as RegistrationResponseJSON));
    try {
      result = await verify(plain);
    } catch {
      throw await refusal(plain);
    }
  }
  if (!result.verified) throw failed();
  const info = result.registrationInfo;
  // The owner's keys are checked against the owner's allowlist; staff (and a trader's key) against staff's.
  const list = a.accountKind === 'owner' ? 'owner' : 'staff';
  const attested =
    info.fmt === 'packed' && hasCertificateChain(info.attestationObject) && deps.attestation.isAllowed(info.aaguid, info.fmt, list);
  const kind = a.kind ?? (attested ? 'security-key' : 'passkey');
  if (!info.userVerified) throw failed();
  assertCredentialAllowed(a.accountKind, { kind, attested });
  // Owner G3 (review P-m1): a moderator's passkey must be another device than their security key,
  // or the key-plus-passkey pair is one key and its PIN. A staff passkey is registered without
  // attestation, so the AAGUID is the client's word: one on the staff security-key allowlist (a
  // YubiKey registered a second time as a resident passkey, the common case) is refused. A client
  // that zeroes or forges the AAGUID is not caught; the same credential twice is refused by
  // `insertCredential` (credential IDs are unique).
  if (a.accountKind === 'staff' && kind === 'passkey' && info.aaguid !== ZERO_AAGUID && deps.attestation.isAllowed(info.aaguid, 'packed', 'staff')) {
    throw new ApiError(409, 'passkey-is-security-key');
  }
  return {
    credentialId: info.credential.id,
    publicKey: info.credential.publicKey,
    counter: info.credential.counter,
    kind,
    transports: [...new Set((info.credential.transports ?? []).filter((t) => KNOWN_TRANSPORTS.has(t)))],
    backedUp: info.credentialBackedUp,
    deviceType: info.credentialDeviceType,
    attested,
    aaguid: info.aaguid === ZERO_AAGUID ? null : info.aaguid,
    fmt: info.fmt,
  };
}

async function buildAssertionOptions(
  deps: Pick<Deps, 'config'>,
  creds: Array<{ credential_id: Buffer; kind: CredentialKind }>,
  challenge?: Uint8Array,
): Promise<PublicKeyCredentialRequestOptionsJSON> {
  return generateAuthenticationOptions({
    rpID: deps.config.rpId,
    allowCredentials: creds.map((c) => ({ id: b64url(c.credential_id) })),
    userVerification: 'required',
    timeout: WEBAUTHN_TTL_MS,
    ...(challenge ? { challenge: new Uint8Array(challenge) } : {}),
  });
}

/**
 * Checks an assertion against the stored credential it names: origin, RP ID, type `webauthn.get`,
 * user presence, the challenge, the signature, user verification (every credential, owner 16 Nov
 * 2026), and the counter (a
 * non-zero counter that does not increase is refused). `accountId` null accepts any account's
 * credential (discoverable login); otherwise the credential must belong to that account. Stores
 * the new counter and `last_used_at`. Any failure → 401 `webauthn-failed`. With `uvDetail` (the
 * login routes), an assertion whose only fault is missing user verification gets that `detail`:
 * the same response is checked again without the UV requirement, so the hint is given only for a
 * genuine answer of this very credential to this challenge, and it still logs no one in.
 */
async function verifyAssertion(
  deps: Deps,
  a: { accountId: string | null; response: unknown; expectedChallenge: string; uvDetail?: string },
): Promise<CredentialRow> {
  const id = a.response !== null && typeof a.response === 'object' ? (a.response as { id?: unknown }).id : undefined;
  if (typeof id !== 'string' || !CREDENTIAL_ID.test(id)) throw failed();
  const { rows } = await deps.db.query<CredentialRow>(`${CREDENTIAL_SELECT} where c.credential_id = $1`, [Buffer.from(id, 'base64url')]);
  const row = rows[0];
  if (!row || (a.accountId !== null && row.account_id !== a.accountId)) throw failed();
  const check = (requireUserVerification: boolean) =>
    verifyAuthenticationResponse({
      response: a.response as AuthenticationResponseJSON,
      expectedChallenge: a.expectedChallenge,
      // The credential's own account kind, read before anything is verified.
      expectedOrigin: expectedOrigins(deps.config, row.account_kind),
      expectedRPID: deps.config.rpId,
      expectedType: 'webauthn.get',
      credential: {
        id,
        publicKey: new Uint8Array(row.public_key),
        counter: Number(row.counter),
        ...(row.transports ? { transports: row.transports } : {}),
      },
      requireUserVerification,
    });
  let result;
  try {
    // Owner, 16 Nov 2026: user verification on every login, passkey and security key alike.
    result = await check(true);
  } catch {
    if (a.uvDetail !== undefined && (await uvOnlyFault(() => check(false)))) throw new ApiError(401, 'webauthn-failed', { detail: a.uvDetail });
    throw failed();
  }
  if (!result.verified) throw failed();
  const next = result.authenticationInfo.newCounter;
  const updated = await deps.db.query(
    'update webauthn_credentials set counter = $2, last_used_at = $3 where id = $1 and (counter < $2 or (counter = 0 and $2 = 0))',
    [row.id, next, deps.clock()],
  );
  if ((updated.rowCount ?? 0) === 0) throw failed(); // a parallel assertion moved the counter first
  return row;
}

/** True when the assertion verifies without the UV requirement and its flags say UV was not done. */
async function uvOnlyFault(checkWithoutUv: () => ReturnType<typeof verifyAuthenticationResponse>): Promise<boolean> {
  try {
    const r = await checkWithoutUv();
    return r.verified && !r.authenticationInfo.userVerified;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------------------------
// Exported for Plan 4 (staff and owner setup and login on the staff app)

/**
 * Registration options for an existing account: its `webauthn_user_id`, its credentials excluded,
 * the settings of `registrationOptionsFor` (default kind `security-key`). The caller keeps the
 * challenge (`options.challenge`, or the bytes it passed).
 */
export async function webauthnRegistrationOptions(
  deps: Pick<Deps, 'db' | 'config'>,
  accountId: string,
  o: { kind?: CredentialKind; challenge?: Uint8Array } = {},
): Promise<PublicKeyCredentialCreationOptionsJSON> {
  const account = await accountById(deps.db, accountId);
  const exclude = (await credentialsOf(deps.db, accountId)).map((c) => c.credential_id);
  return buildRegistrationOptions(deps, {
    kind: o.kind ?? 'security-key',
    accountKind: account.kind,
    userID: account.webauthn_user_id,
    userName: account.trade_tag,
    exclude,
    ...(o.challenge ? { challenge: o.challenge } : {}),
  });
}

/**
 * Verifies a registration for an existing account, applies `assertCredentialAllowed` and stores the
 * credential. Without `o.kind` the credential counts as a security key only when attested (an
 * unattested credential can only ever be a passkey, R1).
 */
export async function verifyWebAuthnRegistration(
  deps: Deps,
  accountId: string,
  response: unknown,
  expectedChallenge: string | Uint8Array,
  o: { kind?: CredentialKind; label?: string } = {},
): Promise<{ credentialId: string; kind: CredentialKind; attested: boolean; aaguid: string | null }> {
  const v = await verifyWebAuthnRegistrationOnly(deps, accountId, response, expectedChallenge, o);
  await v.store(deps.db);
  return { credentialId: v.credentialId, kind: v.kind, attested: v.attested, aaguid: v.aaguid };
}

/**
 * `verifyWebAuthnRegistration` without the write: verifies, and returns `store(q)`, which inserts
 * the credential through `q` (a transaction), so a caller can store it only once it has won its
 * own race (Plan 2 Task 18 review M9(e): a team member's sign-up stores the key in the same
 * transaction that uses up the setup and marks the member joined).
 */
export async function verifyWebAuthnRegistrationOnly(
  deps: Deps,
  accountId: string,
  response: unknown,
  expectedChallenge: string | Uint8Array,
  o: { kind?: CredentialKind; label?: string } = {},
): Promise<{
  credentialId: string;
  kind: CredentialKind;
  attested: boolean;
  aaguid: string | null;
  /** The attestation statement format (`none`, `packed`, ...): what the moderation gate pins by. */
  fmt: string;
  /** The verified COSE public key (Plan 4: `keyCheckCode`, the `add-owner-key` tap's hash). */
  publicKey: Uint8Array;
  /** Inserts the credential through `q`; returns its row id. */
  store(q: Queryable): Promise<string>;
}> {
  const account = await accountById(deps.db, accountId);
  const cred = await verifyRegistration(deps, {
    accountKind: account.kind, kind: o.kind ?? null, response, expectedChallenge: challengeString(expectedChallenge),
  });
  const label = cleanLabel(o.label);
  return {
    credentialId: cred.credentialId, kind: cred.kind, attested: cred.attested, aaguid: cred.aaguid, fmt: cred.fmt, publicKey: cred.publicKey,
    store: (q) => insertCredential(q, accountId, cred, label, deps.clock()),
  };
}

/**
 * Assertion options listing the account's credentials that its kind may use (`assertCredentialAllowed`)
 * and, when given, that `o.only` also accepts (Plan 4 Task 5: a key tap offers attested security
 * keys only). No credential left → 403 `method-not-allowed` when `o.only` is given.
 */
export async function webauthnAssertionOptions(
  deps: Pick<Deps, 'db' | 'config'>,
  accountId: string,
  challenge: Uint8Array,
  o: { only?: (c: { kind: CredentialKind; attested: boolean; aaguid: string | null; accountKind: AccountKind }) => boolean } = {},
): Promise<PublicKeyCredentialRequestOptionsJSON> {
  const account = await accountById(deps.db, accountId);
  const only = o.only;
  const creds = (await credentialsOf(deps.db, accountId)).filter(
    (c) => allowed(account.kind, c) && (!only || only({ kind: c.kind, attested: c.attested, aaguid: c.aaguid, accountKind: account.kind })),
  );
  if (only && creds.length === 0) throw new ApiError(403, 'method-not-allowed');
  return buildAssertionOptions(deps, creds, challenge);
}

/** Verifies an assertion by one of the account's own credentials, then `assertCredentialAllowed`. */
export async function verifyWebAuthnAssertion(
  deps: Deps,
  accountId: string,
  response: unknown,
  expectedChallenge: string | Uint8Array,
): Promise<{ credentialId: string; kind: CredentialKind; attested: boolean }> {
  const row = await verifyAssertion(deps, { accountId, response, expectedChallenge: challengeString(expectedChallenge) });
  assertCredentialAllowed(row.account_kind, { kind: row.kind, attested: row.attested });
  return { credentialId: b64url(row.credential_id), kind: row.kind, attested: row.attested };
}

/**
 * Plan 4 M1 (coordination.md; RV5 m5): false for a staff or owner security key whose stored AAGUID
 * is not on the current allowlist for the account kind (the owner's list for the owner, staff's
 * otherwise), true for anything else. The lists are applied when a key is registered; this applies
 * a later change (a snapshot refresh that withdraws an AAGUID, or new list rules) at login too, with
 * no data migration. An attested key with no stored AAGUID is never on a list.
 */
export function stillAllowlisted(
  deps: Pick<Deps, 'attestation'>,
  accountKind: AccountKind,
  c: { kind: CredentialKind; aaguid: string | null },
): boolean {
  if (c.kind !== 'security-key' || (accountKind !== 'staff' && accountKind !== 'owner')) return true;
  return c.aaguid !== null && deps.attestation.isAllowed(c.aaguid, 'packed', accountKind === 'owner' ? 'owner' : 'staff');
}

function allowed(accountKind: AccountKind, c: { kind: string; attested: boolean }): boolean {
  try {
    assertCredentialAllowed(accountKind, c);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------------------------
// Login routes

/** How many stored security-key credential IDs have each byte length: the distribution the decoys draw from. */
export interface IdLengths {
  len: number;
  n: number;
}

/** Grouped, so the result is a handful of rows however many keys there are. Runs on every name-based start (parity). */
async function securityKeyIdLengths(db: Queryable): Promise<IdLengths[]> {
  const { rows } = await db.query<{ len: number; n: string }>(
    "select length(credential_id) as len, count(*) as n from webauthn_credentials where kind = 'security-key' group by len order by len",
  );
  return rows.map((r) => ({ len: r.len, n: Number(r.n) }));
}

/**
 * `count` decoy credential IDs for a login name (P2-I7, review I2): deterministic under
 * `subkey('decoy')` for the name's tag (`loginNameLookup`), so repeated starts for one name are
 * identical and different names differ. Each decoy's byte length is drawn, by HMAC, from the
 * lengths of the security keys actually stored (`lengths`, weighted by count), so a stranger's name
 * lists IDs of the same lengths as registered accounts do; with nothing stored yet, 64 bytes (a
 * YubiKey's non-discoverable credential ID). The bytes come from HMAC-SHA-512 in counter mode.
 *
 * `realm` (lead review I-1, 6 Nov): the staff app shares `serverKey`, so without it both sites made
 * the same decoys for a name, and comparing one name's lists on the two sites showed which IDs were
 * real (a staff member's n keys on the staff site, a trader's on the trader site). The staff realm
 * puts `staff/` in front of the label; the trader realm keeps the label it always had, so traders'
 * decoys do not change.
 */
export function decoyCredentialIds(
  deps: Pick<Deps, 'config'>,
  nameTag: string,
  count: number,
  lengths: readonly IdLengths[],
  realm: LoginRealm = 'trader',
): Buffer[] {
  const key = subkey(deps.config, 'decoy');
  const prefix = realm === 'staff' ? 'staff/' : '';
  const mac = (label: string, i: number, j: number) =>
    createHmac('sha512', key).update(Buffer.concat([Buffer.from(`${prefix}${label}/${nameTag}/`, 'utf8'), Buffer.from([i, j])])).digest();
  const total = lengths.reduce((sum, l) => sum + l.n, 0);
  // A uniform draw in [0, 1) per decoy, mapped through the cumulative distribution of the stored
  // lengths, so a shift in the stored mix moves only the few draws near a boundary (the modulo
  // alternative would re-pick nearly every decoy on every registration site-wide).
  const lengthFor = (i: number): number => {
    if (total === 0) return 64;
    const u = mac('len', i, 0).readUInt32BE(0) / 2 ** 32;
    let seen = 0;
    for (const l of lengths) {
      seen += l.n;
      if (u < seen / total) return l.len;
    }
    return lengths[lengths.length - 1]!.len;
  };
  return Array.from({ length: count }, (_, i) => {
    const len = lengthFor(i);
    const blocks: Buffer[] = [];
    for (let j = 0; blocks.length * 64 < len; j++) blocks.push(mac('id', i, j));
    return Buffer.concat(blocks).subarray(0, len);
  });
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A pending login's first factor as the second step's start reads it. */
interface PendingFirst {
  method: 'pgp' | 'security-key' | 'passkey';
  /** The WebAuthn credential (base64url) the first factor proved; null after PGP. */
  credentialId: string | null;
}

function pendingFirstOf(row: { m: string; c: string | null } | undefined): PendingFirst | null {
  if (row === undefined || (row.m !== 'pgp' && row.m !== 'security-key' && row.m !== 'passkey')) return null;
  return { method: row.m, credentialId: row.m === 'pgp' ? null : row.c };
}

/**
 * The first factor of this account's open pending login (purpose `second-factor`) that `pendingId`
 * names, started from this device on this site; null otherwise. Read without consuming it:
 * `completeLogin` consumes it when the second factor finishes.
 */
async function pendingFirstMethod(deps: Deps, req: FastifyRequest, accountId: string, pendingId: string | undefined): Promise<PendingFirst | null> {
  const device = deviceHash(req);
  if (pendingId === undefined || !UUID.test(pendingId) || device === null) return null;
  const { rows } = await deps.db.query<{ m: string; c: string | null }>(
    `select payload->'first'->>'method' as m, payload->'first'->>'credentialId' as c from challenges
      where id = $1 and account_id = $2 and device_hash = $3 and purpose = 'second-factor' and method = 'pair'
        and used_at is null and expires_at > $4 and payload->'first'->>'method' in ('pgp', 'security-key', 'passkey') and payload->>'app' = $5`,
    [pendingId, accountId, device, deps.clock(), realmOf(req).app],
  );
  return pendingFirstOf(rows[0]);
}

/**
 * The account and first factor of the open pending login `pendingId` names, when it was started
 * from this device on this site (review I3: the second step needs no login name, so a pre-009
 * staff or owner account can finish it; owner Jess, 2 Dec 2026: after any first factor, since a
 * staff member's second key may follow a security key or a passkey). Null for anything else.
 */
async function pendingAccount(deps: Deps, req: FastifyRequest, pendingId: string): Promise<{ id: string; kind: AccountKind; first: PendingFirst } | null> {
  const device = deviceHash(req);
  if (!UUID.test(pendingId) || device === null) return null;
  const { rows } = await deps.db.query<{ id: string; kind: AccountKind; m: string; c: string | null }>(
    `select a.id, a.kind, c.payload->'first'->>'method' as m, c.payload->'first'->>'credentialId' as c
       from challenges c join accounts a on a.id = c.account_id
      where c.id = $1 and c.device_hash = $2 and c.purpose = 'second-factor' and c.method = 'pair'
        and c.used_at is null and c.expires_at > $3 and c.payload->'first'->>'method' in ('pgp', 'security-key', 'passkey') and c.payload->>'app' = $4`,
    [pendingId, device, deps.clock(), realmOf(req).app],
  );
  const row = rows[0];
  const first = pendingFirstOf(row);
  return row !== undefined && first !== null ? { id: row.id, kind: row.kind, first } : null;
}

/** The decoy tag of a nameless second step: HMAC of the pendingId under the name subkey (deterministic, never the id itself). */
function pendingTag(deps: Pick<Deps, 'config'>, pendingId: string): string {
  return createHmac('sha256', subkey(deps.config, 'name')).update(`pending/${pendingId}`).digest('hex');
}

/** Which site a login runs on: decoys differ per site (lead review I-1). */
export type LoginRealm = 'trader' | 'staff';

interface LoginRouteOptions {
  kinds: AccountKind[];
  /** Owner G3: one factor is enough on a known device for this account (the staff app decides). */
  oneFactorOnKnownDevice?: OneFactorRule;
  /**
   * Owner Jess, 2 Dec 2026 (the staff app): a staff member's passkey may be the first factor, by a
   * discoverable request (`start {}`; no login name, so no credential list to give a name away).
   * Only staff accounts answer it; the second step then lists their keys and passkeys.
   */
  staffPasskeyFirst?: boolean;
  /** The site these routes serve; 'trader' when absent. The staff app passes 'staff'. */
  realm?: LoginRealm;
  afterAuthenticate?: (accountId: string) => Promise<void>;
  /** Route `config` for both routes (Plan 4's staff app marks them `{ perm: 'public-login' }`). */
  routeConfig?: Record<string, unknown>;
  /**
   * Plan 4 M1 (the staff app): a staff or owner security key no longer on its allowlist
   * (`stillAllowlisted`) is not offered by `start` and is refused by `finish` with 403
   * `method-not-allowed`, after the assertion verifies and before `afterAuthenticate`.
   */
  recheckAllowlist?: boolean;
}

/**
 * `discoverable`: which account kind may log in with a passkey by a discoverable request (`start {}`):
 * traders on the trader site, staff on the staff site (`staffPasskeyFirst`); false for none.
 */
function loginRoutes(app: FastifyInstance, opts: LoginRouteOptions & { discoverable: 'trader' | 'staff' | false }): void {
  const config = opts.routeConfig ?? {};
  app.post('/start', { config }, async (req: FastifyRequest, reply: FastifyReply) => {
    const deps = req.server.deps;
    ensureDeviceCookie(req, reply);
    req.server.budgets.start.take();
    const body = record(req.body);

    if (body.loginName === undefined && body.pendingId === undefined && opts.discoverable !== false) {
      // Discoverable passkey login (traders; staff on the staff site): no name, the authenticator
      // picks the credential. On the staff site the challenge is still the nonce's (X2, below).
      const nonce = opts.realm === 'staff' ? randomBytes(32).toString('hex') : undefined;
      const options = await generateAuthenticationOptions({
        rpID: deps.config.rpId, allowCredentials: [], userVerification: 'required', timeout: WEBAUTHN_TTL_MS,
        ...(nonce !== undefined ? { challenge: new Uint8Array(staffLoginChallenge(nonce)) } : {}),
      });
      const challengeId = await storeChallenge(deps, req, {
        accountId: null, sessionId: null, purpose: 'login', method: 'passkey', challenge: options.challenge,
        payload: { mode: 'discoverable', ...(nonce !== undefined ? { loginNonce: nonce } : {}) },
      });
      return nonce !== undefined ? { challengeId, options, loginNonce: nonce } : { challengeId, options };
    }

    const pendingId = optStr(body, 'pendingId');
    let found: { id: string; kind: AccountKind; login_tag_key_id: number | null } | null;
    // The pending login's first factor, when this start is a second step.
    let first: PendingFirst | null = null;
    let tag: string;
    // FU-D: a row under an older login-name key moves to the current key once a login by name succeeds.
    let retag: { from: number; tag: string } | undefined;
    if (body.loginName === undefined && pendingId !== undefined) {
      // The second step of a staff or owner login, no name (review I3): the pending login from this
      // device names the account. Anything else gets a decoy under the pendingId's tag.
      const pending = await pendingAccount(deps, req, pendingId);
      found = pending !== null && opts.kinds.includes(pending.kind) ? { id: pending.id, kind: pending.kind, login_tag_key_id: null } : null;
      first = found !== null ? pending!.first : null;
      tag = pendingTag(deps, pendingId);
    } else {
      // The private login name (owner, 2026-10-23), never the public Trade Tag.
      const loginName = str(body, 'loginName');
      const name = loginNameLookup(deps.config, loginName);
      tag = name.tag;
      // The same queries for a real account, an unknown name and a malformed one (review M3): an
      // account lookup under every key of the ring (FU-D; a malformed name's tags match nothing) and
      // a credentials lookup (NIL_UUID matches none).
      const { rows } = await deps.db.query<{ id: string; kind: AccountKind; login_tag_key_id: number }>(
        `select a.id, a.kind, a.login_tag_key_id from accounts a where ${loginTagMatch('a', 1)}`,
        [name.candidates.ids, name.candidates.tags],
      );
      found = rows[0] && opts.kinds.includes(rows[0].kind) ? rows[0] : null;
      if (found !== null && found.login_tag_key_id !== deps.config.loginNameKeys.current) {
        retag = { from: found.login_tag_key_id!, tag: name.candidates.current.toString('base64url') };
      }
      // The pending-step lookup runs whenever a pendingId is given, whatever the account, so the
      // query count does not reveal a staff login name (second review).
      first = pendingId !== undefined ? await pendingFirstMethod(deps, req, found?.id ?? NIL_UUID, pendingId) : null;
    }
    // A staff member's second step lists their passkeys after any first factor (owner Jess, 2 Dec
    // 2026: any two of PGP, security keys and passkeys, two of one kind included). A team member
    // logs in by the member rule (Plan 2 Task 18): PGP + a passkey is a pair for them too.
    const withPasskeys = first !== null && (found?.kind === 'staff' || (found?.kind === 'member' && first.method === 'pgp'));
    // The credential the first factor proved is never offered again (the same credential twice is no pair).
    const firstCredential = first?.credentialId ?? null;
    let creds = (await credentialsOf(deps.db, found?.id ?? NIL_UUID)).filter(
      (c) =>
        found !== null &&
        (c.kind === 'security-key' || (withPasskeys && c.kind === 'passkey')) &&
        b64url(c.credential_id) !== firstCredential &&
        allowed(found.kind, c) &&
        (opts.recheckAllowlist !== true || stillAllowlisted(deps, found.kind, c)),
    );
    let account: { id: string; kind: AccountKind } | null = null;
    // Passkeys are in `creds` only in a staff member's (or after PGP, a member's) second step; they
    // may then be the only credentials listed.
    if (found !== null && creds.length > 0) account = found;
    else creds = [];
    // Always exactly MAX_SECURITY_KEYS entries (review I2): real IDs padded with decoys whose lengths
    // follow the stored keys, ordered by their bytes so real and decoy entries interleave. Only a
    // staff (or member) second step (passkeys listed too) can exceed that, and it already named the
    // account.
    const lengths = await securityKeyIdLengths(deps.db);
    const decoys = decoyCredentialIds(deps, tag, Math.max(0, MAX_SECURITY_KEYS - creds.length), lengths, opts.realm ?? 'trader');
    creds = [...creds, ...decoys.map((id) => ({ credential_id: id, kind: 'security-key' as const, attested: false, aaguid: null }))].sort((x, y) =>
      Buffer.compare(x.credential_id, y.credential_id),
    );
    // Re-verify round 3, X2 (lead call): on the staff site the challenge is never the server's
    // choice. It is sha256("x2f-staff-login-v1\n" + a random nonce), which the staff site derives
    // itself, so a login assertion can never be a tap's (`x2f-keytap-v1`).
    const loginNonce = opts.realm === 'staff' ? randomBytes(32).toString('hex') : undefined;
    const options = await buildAssertionOptions(deps, creds, loginNonce !== undefined ? staffLoginChallenge(loginNonce) : undefined);
    const challengeId = await storeChallenge(deps, req, {
      accountId: account?.id ?? null, sessionId: null, purpose: 'login', method: 'security-key', challenge: options.challenge,
      // The pendingId this start was given (any, even one that matched nothing): `finish` uses it and
      // refuses a different one, so a second step is bound to the pending login it was started for.
      payload: {
        mode: 'login-name', listed: creds.map((c) => b64url(c.credential_id)), ...(pendingId !== undefined ? { pendingId } : {}),
        ...(account !== null && retag !== undefined ? { retag } : {}),
        ...(loginNonce !== undefined ? { loginNonce } : {}),
      },
    });
    return loginNonce !== undefined ? { challengeId, options, loginNonce } : { challengeId, options };
  });

  app.post('/finish', { config }, async (req: FastifyRequest, reply: FastifyReply): Promise<LoginResult> => {
    const deps = req.server.deps;
    ensureDeviceCookie(req, reply);
    const body = record(req.body);
    await takeStartBudgetUnlessOpen(req, body.challengeId, { purpose: 'login', methods: ['passkey', 'security-key'] });
    const challengeId = str(body, 'challengeId');
    const deviceLabel = str(body, 'deviceLabel');
    const pendingId = optStr(body, 'pendingId');
    const ch = await consumeChallenge(deps.db, challengeId, deps.clock());
    if (!ch || ch.purpose !== 'login' || (ch.method !== 'passkey' && ch.method !== 'security-key') || ch.webauthn_challenge === null) {
      throw expired();
    }
    // X2: a staff login's stored challenge must be the derivation of its own nonce, or nothing.
    if (opts.realm === 'staff') {
      const n = ch.payload.loginNonce;
      if (typeof n !== 'string' || !/^[0-9a-f]{64}$/.test(n) || ch.webauthn_challenge !== b64url(staffLoginChallenge(n))) throw expired();
    }
    // The second step of a staff or owner login is bound to the pendingId its start was given.
    const boundPending = typeof ch.payload.pendingId === 'string' ? ch.payload.pendingId : undefined;
    if (pendingId !== undefined && pendingId !== boundPending) throw expired();
    let row: CredentialRow;
    if (ch.payload.mode === 'discoverable') {
      if (opts.discoverable === false) throw expired();
      row = await verifyAssertion(deps, { accountId: null, response: body.response, expectedChallenge: ch.webauthn_challenge, uvDetail: KEY_NEEDS_PIN });
      const handle = (body.response as { response?: { userHandle?: unknown } }).response?.userHandle;
      if (row.kind !== 'passkey' || handle !== b64url(row.webauthn_user_id)) throw failed();
      if (row.account_kind !== opts.discoverable || !opts.kinds.includes(row.account_kind)) throw failed();
    } else {
      // A decoy challenge has no account: nothing can match it.
      if (ch.account_id === null) throw failed();
      row = await verifyAssertion(deps, { accountId: ch.account_id, response: body.response, expectedChallenge: ch.webauthn_challenge, uvDetail: KEY_NEEDS_PIN });
      if (!opts.kinds.includes(row.account_kind)) throw failed();
    }
    assertCredentialAllowed(row.account_kind, { kind: row.kind, attested: row.attested });
    if (ch.payload.mode !== 'discoverable') assertListed(ch, row);
    // A key withdrawn from its allowlist between start and finish (start no longer lists it).
    if (opts.recheckAllowlist === true && !stillAllowlisted(deps, row.account_kind, row)) throw new ApiError(403, 'method-not-allowed');
    const result = await completeLogin(deps, req, reply, {
      account: { id: row.account_id, kind: row.account_kind },
      factor: { method: row.kind, credentialId: b64url(row.credential_id), attested: row.attested },
      ...(boundPending !== undefined ? { pendingId: boundPending } : {}),
      deviceLabel,
      ...(opts.afterAuthenticate ? { afterAuthenticate: opts.afterAuthenticate } : {}),
      ...(opts.oneFactorOnKnownDevice ? { oneFactorOnKnownDevice: opts.oneFactorOnKnownDevice } : {}),
    });
    const retag = ch.payload.retag as { from?: unknown; tag?: unknown } | undefined;
    if (ch.payload.mode === 'login-name' && typeof retag?.from === 'number' && typeof retag.tag === 'string') {
      await retagLoginName(deps, { id: row.account_id, login_tag_key_id: retag.from }, Buffer.from(retag.tag, 'base64url'));
    }
    return result;
  });
}

/**
 * The login-name-based WebAuthn login (`POST <prefix>/start { loginName, pendingId? }`, or
 * `{ pendingId }` alone for the second step of a staff or owner login, and
 * `POST <prefix>/finish { challengeId, response, deviceLabel, pendingId? }`), registered as a
 * fastify plugin. An account whose kind is not in `kinds` gets decoy options; `afterAuthenticate`
 * runs in `completeLogin` after the credential check passes. Plan 4 mounts it on the staff app.
 */
export async function securityKeyLoginRoutes(app: FastifyInstance, opts: LoginRouteOptions): Promise<void> {
  loginRoutes(app, { ...opts, discoverable: opts.staffPasskeyFirst === true ? 'staff' : false });
}

/** `buildApi`'s mount at `/v1/login/webauthn`: the login-name-based routes plus discoverable passkey login (`start {}`). */
export async function webauthnLoginRoutes(app: FastifyInstance, opts: LoginRouteOptions): Promise<void> {
  loginRoutes(app, { kinds: opts.kinds, ...(opts.afterAuthenticate ? { afterAuthenticate: opts.afterAuthenticate } : {}), discoverable: 'trader' });
  // (The trader site never passes oneFactorOnKnownDevice: traders have their own login rules.)
}

// ---------------------------------------------------------------------------------------------
// Sign-up, confirm and add-key routes

/**
 * The credential must be one the challenge offered (`payload.listed`, review M2): a staff passkey
 * cannot answer a security-key-only challenge. Checked after `assertCredentialAllowed`, so a kind
 * the account may never use still reads `method-not-allowed`.
 */
function assertListed(ch: ChallengeRow, row: CredentialRow): void {
  const listed = ch.payload.listed;
  if (!Array.isArray(listed) || !listed.includes(b64url(row.credential_id))) throw failed();
}

function sameSession(ch: ChallengeRow, req: FastifyRequest, purpose: string): boolean {
  return ch.purpose === purpose && ch.account_id === req.auth.accountId && ch.session_id === req.auth.sessionId && ch.webauthn_challenge !== null;
}

async function registerStart(req: FastifyRequest, reply: FastifyReply) {
  const deps = req.server.deps;
  ensureDeviceCookie(req, reply);
  req.server.budgets.start.take();
  const body = record(req.body);
  const names = await assertNewNames(deps.db, body.tradeTag, body.loginName);
  const kind = credentialKind(body.kind);
  await assertTradeTagFree(deps.db, names, deps.config);
  // The account does not exist yet: its WebAuthn user handle is chosen now and kept with the challenge.
  const userID = randomBytes(32);
  const options = await buildRegistrationOptions(deps, { kind, accountKind: 'trader', userID, userName: names.tradeTag, exclude: [] });
  const challengeId = await storeChallenge(deps, req, {
    accountId: null, sessionId: null, purpose: 'register', method: kind, challenge: options.challenge,
    payload: { names: sealNames(deps.config, names), userId: b64url(userID) },
  });
  return { challengeId, options };
}

async function registerFinish(req: FastifyRequest, reply: FastifyReply) {
  const deps = req.server.deps;
  ensureDeviceCookie(req, reply);
  req.server.budgets.register.take();
  const body = record(req.body);
  const terms = assertTraderTermsAccepted(deps, body.acceptedTerms, body.termsSignature);
  const challengeId = str(body, 'challengeId');
  const deviceLabel = str(body, 'deviceLabel');
  const label = optStr(body, 'label');
  const ch = await consumeChallenge(deps.db, challengeId, deps.clock());
  if (!ch || ch.purpose !== 'register' || ch.account_id !== null || ch.webauthn_challenge === null) throw expired();
  const kind = credentialKind(ch.method);
  const names = openNames(deps.config, ch.payload.names);
  const { userId } = ch.payload as { userId: string };
  const cred = await verifyRegistration(deps, { accountKind: 'trader', kind, response: body.response, expectedChallenge: ch.webauthn_challenge });

  const now = deps.clock();
  const client = await deps.db.connect();
  let accountId: string;
  try {
    await client.query('begin');
    try {
      // Owner Jess, 28 Nov 2026: a passwordless account is held to two login methods (auth/setupOnly.ts).
      accountId = await createAccount(client, deps.config, { ...names, kind: 'trader', termsVersion: terms.version, termsSignature: terms.signature, now, secondMethodOwed: true });
      await client.query('update accounts set webauthn_user_id = $2 where id = $1', [accountId, Buffer.from(userId, 'base64url')]);
      await insertCredential(client, accountId, cred, cleanLabel(label), now);
      await client.query('commit');
    } catch (e) {
      await client.query('rollback');
      throw e;
    }
  } finally {
    client.release();
  }
  await startSession(deps, req, reply, { accountId, level: 'full', deviceLabel, method: kind, firstSession: true });
  return reply.code(201).send({ tradeTag: names.tradeTag });
}

async function confirmStart(req: FastifyRequest) {
  const deps = req.server.deps;
  const body = record(req.body);
  const action = parseConfirmAction(body.action);
  // A team member proves it's them with their own credentials, and only for MEMBER_CONFIRM_ACTIONS (Q73).
  const confirmer = await confirmerOf(deps.db, req.auth, action);
  const creds = (await credentialsOf(deps.db, confirmer.accountId)).filter((c) => allowed(confirmer.kind ?? req.auth.kind, c));
  if (creds.length === 0) throw new ApiError(403, 'method-not-allowed');
  const options = await buildAssertionOptions(deps, creds);
  const challengeId = await storeChallenge(deps, req, {
    accountId: req.auth.accountId, sessionId: req.auth.sessionId, purpose: 'confirm', method: 'webauthn', challenge: options.challenge,
    payload: { action, actionHash: await actionHash(action), listed: creds.map((c) => b64url(c.credential_id)) },
  });
  return { challengeId, options };
}

async function confirmFinish(req: FastifyRequest) {
  const deps = req.server.deps;
  const body = record(req.body);
  const ch = await consumeChallenge(deps.db, str(body, 'challengeId'), deps.clock());
  if (!ch || ch.method !== 'webauthn' || !sameSession(ch, req, 'confirm')) throw expired();
  const action: ConfirmAction = parseConfirmAction(ch.payload.action);
  if ((await actionHash(action)) !== ch.payload.actionHash) throw expired();
  const confirmer = await confirmerOf(deps.db, req.auth, action);
  const row = await verifyAssertion(deps, { accountId: confirmer.accountId, response: body.response, expectedChallenge: ch.webauthn_challenge! });
  assertCredentialAllowed(row.account_kind, { kind: row.kind, attested: row.attested });
  assertListed(ch, row);
  // Review L1 (owner demo note #94): the key test is this check alone; no token is issued for it.
  if (action.kind === 'key-test') return { tested: true as const };
  // The method is the kind of the stored credential that just verified, never anything the client sent.
  const confirmToken = await issueConfirmToken(deps, {
    sessionId: req.auth.sessionId, accountId: req.auth.accountId, action, method: row.kind,
  });
  return { confirmToken };
}

/**
 * The add-method action of `/v1/account/webauthn/start`; a kind the account may not hold (an owner
 * passkey) is refused by `assertMethodAllowed` before any token is spent.
 */
function addKeyAction(req: FastifyRequest): ConfirmAction {
  const kind = credentialKind(record(req.body).kind);
  assertMethodAllowed(req.auth.kind, kind);
  return { kind: 'add-method', method: kind };
}

async function addKeyStart(req: FastifyRequest) {
  const deps = req.server.deps;
  const kind = credentialKind(record(req.body).kind);
  const account = await accountById(deps.db, req.auth.accountId);
  if (kind === 'security-key') await assertSecurityKeyRoom(deps.db, account.id);
  const exclude = (await credentialsOf(deps.db, account.id)).map((c) => c.credential_id);
  const options = await buildRegistrationOptions(deps, {
    kind, accountKind: account.kind, userID: account.webauthn_user_id, userName: account.trade_tag, exclude,
  });
  const challengeId = await storeChallenge(deps, req, {
    accountId: account.id, sessionId: req.auth.sessionId, purpose: 'add-key', method: kind, challenge: options.challenge,
    payload: { window: passedOnWindow(req) },
  });
  return { challengeId, options };
}

async function addKeyFinish(req: FastifyRequest, reply: FastifyReply) {
  const deps = req.server.deps;
  const body = record(req.body);
  const label = optStr(body, 'label');
  const ch = await consumeChallenge(deps.db, str(body, 'challengeId'), deps.clock());
  if (!ch || !sameSession(ch, req, 'add-key')) throw expired();
  const kind = credentialKind(ch.method);
  assertMethodAllowed(req.auth.kind, kind);
  const cred = await verifyRegistration(deps, { accountKind: req.auth.kind, kind, response: body.response, expectedChallenge: ch.webauthn_challenge! });
  const stored = storedCredential(cred);
  const clean = cleanLabel(label);
  const now = deps.clock();
  const client = await deps.db.connect();
  try {
    await client.query('begin');
    try {
      // The session must still be live, under the account lock (which also keeps two parallel
      // finishes from both passing the security-key count).
      await requireLiveSessionInTx(client, req.auth, now);
      // Re-verify R1: a start let through on the window may add the first of its kind only.
      if (ch.payload?.window === true) await recheckWindowInTx(client, req, kind, 'add-method');
      await applyCredential(client, req.auth.accountId, stored, clean, now);
      await client.query('commit');
    } catch (e) {
      await client.query('rollback');
      throw e;
    }
  } finally {
    client.release();
  }
  return reply.code(201).send({ ok: true });
}

/**
 * `PUT /v1/account/webauthn/label { credentialId, label }` (owner 25 Nov security-key report: "it
 * should let me name it"): names one of the caller's own passkeys or security keys, by the
 * credential ID the browser gave for it (base64url). The name is checked by `checkKeyName`
 * (trimmed, 1 to 32 letters, digits, spaces and a little punctuation): 400 `key-name-invalid`
 * `{ reason }` otherwise, `reason: 'taken'` when another of the account's keys has that name
 * (`sameKeyName`: trimmed, case and width folded). Another account's credential, or one still
 * is 404 `not-found`. Only the `label` column
 * changes: no key material, flags or session state.
 *
 * Security review of wip/lead-seckey-fix:
 * - Trader accounts only (`kinds: ['trader']`): a staff or owner key is renamed, if ever, on the
 *   staff API under its own rules; a team member's session is refused as for every owner-only route.
 * - Under the account lock, the calling session must still be live (`requireLiveSessionInTx`,
 *   401).
 * - Each rename queues a Jabber notice (jabber/changePaths.ts lists `label`, which is wanted
 *   against a malicious rename), so renames are budgeted per account: `budgets.keyLabel`
 *   (KEY_LABEL_BUCKET, 10 an hour), 429 `slow-down` past it, taken before any work.
 */
async function setKeyLabel(req: FastifyRequest) {
  const deps = req.server.deps;
  const body = record(req.body);
  const credentialId = str(body, 'credentialId');
  if (!CREDENTIAL_ID.test(credentialId)) throw new ApiError(400, 'bad-request');
  const checked = checkKeyName(str(body, 'label'));
  if (!checked.ok) throw new ApiError(400, 'key-name-invalid', { reason: checked.problem });
  req.server.budgets.keyLabel.take(req.auth.accountId);
  const id = Buffer.from(credentialId, 'base64url');
  return withTx(deps.db, async (db) => {
    const now = deps.clock();
    await requireLiveSessionInTx(db, req.auth, now);
    const { rows } = await db.query<{ credential_id: Buffer; label: string }>('select credential_id, label from webauthn_credentials where account_id = $1', [
      req.auth.accountId,
    ]);
    if (!rows.some((r) => r.credential_id.equals(id))) throw new ApiError(404, 'not-found');
    if (rows.some((r) => !r.credential_id.equals(id) && sameKeyName(r.label, checked.name))) throw new ApiError(400, 'key-name-invalid', { reason: 'taken' });
    await db.query('update webauthn_credentials set label = $3 where account_id = $1 and credential_id = $2', [req.auth.accountId, id, checked.name]);
    return { label: checked.name };
  });
}

/** A verified credential in the form a pending change keeps it (JSON: the public key as base64url). */
export type StoredCredential = Omit<NewCredential, 'publicKey'> & { publicKey: string };

const storedCredential = (c: NewCredential): StoredCredential => ({ ...c, publicKey: Buffer.from(c.publicKey).toString('base64url') });

/**
 * The write of an added passkey or security key (the route's, or a pending one when the hold ends
 * by time), with the account row locked by the caller: the security-key limit, the insert, alert
 * `login-method-added`.
 */
export async function applyCredential(db: Queryable, accountId: string, c: StoredCredential, label: string | null, now: Date): Promise<void> {
  await db.query('select 1 from accounts where id = $1 for no key update', [accountId]);
  await insertCredential(db, accountId, { ...c, publicKey: Buffer.from(c.publicKey, 'base64url') }, label, now);
  await addAlert(db, accountId, 'login-method-added', { method: c.kind }, now);
}

/**
 * Passkey and security-key sign-up (`/v1/register/webauthn/start|finish`, traders), confirm
 * (`/v1/confirm/webauthn/start|finish`, full session, token bound to the session and the action)
 * and adding a credential (`/v1/account/webauthn/start|finish`, behind `requireConfirm` with the
 * onboarding and recovery exemptions). Both add routes leave out `allowHeld`, so `requireSession`
 * refuses a recovery session still inside its 24-hour hold (403 `recovery-hold`).
 */
export function webauthnRoutes(app: FastifyInstance): void {
  app.post('/v1/register/webauthn/start', registerStart);
  // The Terms signature rides on the finish (owner, 8 Nov 2026): the default limit plus its room.
  app.post('/v1/register/webauthn/finish', { bodyLimit: SIGNED_BODY_LIMIT }, registerFinish);
  // Members reach these only for MEMBER_CONFIRM_ACTIONS ("Stay logged in", owner Q73): `confirmerOf`.
  // Review M5: on old Terms only "Stay logged in" (`staleTermsOnlyToExtend`).
  app.post('/v1/confirm/webauthn/start', { preHandler: [requireSession({ member: 'any', allowStaleTerms: true }), staleTermsOnlyToExtend] }, confirmStart);
  app.post('/v1/confirm/webauthn/finish', { preHandler: requireSession({ member: 'any', allowStaleTerms: true }) }, confirmFinish);
  app.post(
    '/v1/account/webauthn/start',
    {
      preHandler: [
        requireSession(),
        requireConfirm(addKeyAction, { onboarding: onlyIfNew((req) => credentialKind(record(req.body).kind)) }),
      ],
    },
    addKeyStart,
  );
  app.post('/v1/account/webauthn/finish', { preHandler: [requireSession()] }, addKeyFinish);
  // Owner 25 Nov security-key report: naming a key just saved (or any of my own keys).
  // Traders only: staff and owner keys are managed on the staff API (an owner key change takes both owner keys).
  app.put('/v1/account/webauthn/label', { preHandler: [requireSession({ kinds: ['trader'] })] }, setKeyLabel);
}
