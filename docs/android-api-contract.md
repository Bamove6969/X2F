# X2F API contract for native clients (Android, Kotlin + Ktor)

What a native client needs to talk to the trader API (`/v1/*`, `buildApi` in apps/api/src/app.ts)
and the staff API (`/staff/v1/*`, `buildStaffApi` in apps/api/src/staff/app.ts). The first part is
written by hand from the code; the second part ("Generated reference") is produced by
`npm run api-contract` (tools/android-api-contract.ts), which builds both apps the way the tests do,
reads every registered route, its guard and the answers its handler can reach. CI runs
`npm run api-contract -- --check`, so a route added, removed or re-guarded without regenerating this
file fails the build.

There are no JSON schemas: every route validates its input by hand and answers `400 bad-request` for
anything else (unknown keys included, on most routes). The request and answer shapes are written in
the code comment next to each route; the generated reference quotes it as "Source note". The
TypeScript client in packages/auth-client/src/api.ts (and apps/web/src/api) has the answer types the
web app uses; they are the closest thing to a model layer to port to Kotlin data classes.

## Hosts and transport

- Two separate origins: the trader site (`X2F_ORIGINS`, its API under `/v1/`) and the staff site
  (`X2F_STAFF_ORIGIN`, its API under `/staff/v1/`). Each has its own session cookie and its own
  session rows (`sessions.app`): a trader session is refused on the staff API and the reverse, even
  under the other cookie name.
- HTTPS only. Every cookie is `__Host-` prefixed (Secure, `Path=/`, no `Domain`).
- Request bodies are JSON (`content-type: application/json`) up to 16 KiB; `text/plain` bodies are
  refused (415 `unsupported-media-type`). One exception: proof uploads
  (`PUT /v1/trades/:code/proofs/:id`) are `application/octet-stream` with an exact
  `content-length` (411 without one).
- Every `/v1/*` answer carries `cache-control: no-store`; the staff API sends it on everything.
- `GET /healthz` (both APIs) answers `{ ok: true }`. `GET /.well-known/x2f-signing-key.asc` and
  `GET /v1/pgp/signing-key` serve the official X2F PGP signing key (public armor).

## Error body

Every error is JSON: `{ "error": "<code>", ...extra }` with the HTTP status (apps/api/src/app.ts
`installErrorAnswers`, both APIs).

- `extra` is route-specific: `retryAfterSeconds` (429 `slow-down` / `locked`, 503 `busy` /
  `lien-busy`; the same number is sent as the `Retry-After` header), `version` (403
  `terms-required`), `kind` / `reasonCode` / `until` (403 `banned`), `minAtomic` (409
  `below-min-trade`), `detail` / `reason` on some key and PGP refusals, `min` on
  `methods-minimum`, `sessions` on 409 `too-many-devices`.
- Unknown route: 404 `{ error: "not-found" }`. Unsupported content type: 415
  `unsupported-media-type`. Any other framework 4xx (malformed JSON, body too large): the status with
  `bad-request`. Anything unexpected: 500 `internal` (nothing else is said).
- 503 `maintenance`: while maintenance is on, every matched `/v1/*` route except `GET /v1/site`
  (poll that to learn when it ends).
- The cross-cutting answers of the session and staff guards are in the generated table "Cross-cutting
  answers"; the per-route list adds what each handler itself can answer. A Kotlin client should map
  `error` to a sealed class and keep unknown codes (the list grows) as a generic case.

## Auth

### Trader sessions (cookie)

- A session is a 32-byte random token in the cookie `__Host-x2f_session` (HttpOnly, Secure,
  SameSite=Strict, Path=/, Max-Age 30 days for a trader). Only a SHA-256 of it is stored. There is
  **no bearer-token or `Authorization` header path**: the cookie is the only way a session is carried.
- It is issued by a successful login or sign-up `finish` route (Set-Cookie on that answer) and never
  reused: a login always mints a new token and revokes the session the request's own cookie named.
- A full trader session lasts the length chosen at login (`PUT /v1/account/session/length`, the
  account type's choices); "Stay logged in" (`POST /v1/account/session/extend { confirmToken, hours? }`)
  rotates the token (new Set-Cookie; the old token keeps working until the old end, so in-flight
  requests are not logged out). Staff and owner sessions: 2 h idle, 12 h absolute.
- `POST /v1/logout` revokes whatever session the cookie names and clears the cookie; it never
  answers 401.
- `GET /v1/account/me` describes the session (account, kind, `setupOnly`, session end) and is the
  cheap "am I logged in" call (401 `not-authenticated` otherwise).
- Guards (what "Auth" means in the generated reference):
  - `public`: no session; listed with its reason in `PUBLIC_ROUTES` (apps/api/src/auth/frontDoor.ts).
  - `trader session (account owner only)`: `requireSession`; a team member's session gets 403
    `owner-only`.
  - `trader session; team members: <ability>`: a member's session passes only with that box ticked
    (else 403 with the box's own refusal code, e.g. `forbidden` or a trade-access code).
  - `trader session ("inside")`: the front door; any trader session, members included.
  - Every guarded route also answers 403 `terms-required { version }` until the current Terms are
    accepted (`POST /v1/account/terms`), 403 `second-method-required` while the account holds fewer
    than two kinds of login method (outside the 30-minute sign-up window; routes flagged
    `setup-only ok` still work), 403 `banned` for a site ban, 403 `account-disabled`.

### Login methods (trader)

Each login is one factor. All `start`/`finish` routes are public, spend the site-wide `start` /
`register` budgets (503 `busy` with `retryAfterSeconds` when the site is flooded) and take a
`deviceLabel` chosen by the client (never read from headers).

- **Passkey or security key (WebAuthn)**: `POST /v1/login/webauthn/start { loginName }` (or `{}`
  for a discoverable passkey) → `{ challengeId, options }` (PublicKeyCredentialRequestOptionsJSON;
  an unknown name gets decoy options, indistinguishable). `POST /v1/login/webauthn/finish
  { challengeId, response, deviceLabel }` where `response` is the AuthenticationResponseJSON.
  Failures are 401 `webauthn-failed` (with a `detail` only when user verification was the sole fault).
- **PGP**: `POST /v1/login/pgp/start` → an encrypted challenge for the account's key, bound to the
  request's `Origin` host; `POST /v1/login/pgp/finish` with the decrypted code (401 `code-invalid`).
- **Authenticator app**: `POST /v1/login/totp { loginName, code, deviceLabel }`; every miss is 401
  `credentials-invalid`; failure streaks are throttled per account and per trusted device (429
  `slow-down` / `locked` with `retryAfterSeconds`).
- **Recovery code**: `POST /v1/login/backup { loginName, kind: 'recovery-code', code, deviceLabel }`;
  the session it opens confirms every change without a token for 1 hour.
- **New device approval**: a login from a device the account has not used may answer
  `{ status: 'approve-on-device', approvalId, number }` instead of a session, and sets the approval
  cookie. The new device polls `POST /v1/login/approval/:id/poll` (same cookies) until it gets the
  session, or cancels with `.../cancel`. The logged-in device learns of it from the SSE event
  `{ type: 'login-approval', id }` (and a push), reads `GET /v1/account/approvals/:id`, and decides
  with `POST /v1/account/approvals/:id { choice, logOut? } | { block: true }` (number matching).
- **Sign-up**: `POST /v1/register/webauthn/start|finish` or `POST /v1/register/pgp/start|finish`
  (names, Terms acceptance and the first method), then a second method inside the 30-minute window
  (`/v1/account/{totp,webauthn,pgp}/start|finish`), the recovery code, and
  `POST /v1/account/onboarding/end`.

### Confirm tokens (re-proving it is you)

Sensitive changes (routes flagged `confirm token`) need `confirmToken` in the JSON body: a single-use
token bound to the session and to that exact action, valid 5 minutes. Get one with
`POST /v1/confirm/webauthn/start { action }` → `{ challengeId, options }`, then
`POST /v1/confirm/webauthn/finish { challengeId, response }` → `{ confirmToken }` (or the PGP pair
`/v1/confirm/pgp/start|finish`). Missing: 403 `confirm-required`; wrong action, used or expired: 403
`confirm-invalid`. No token is needed during the sign-up window (where the route allows it) or the
recovery-code window.

### Device-bound sessions (optional, `X2F_DEVICE_BOUND_SESSIONS=on`)

The client may send its own P-256 public key (SPKI, base64url) in `X2F-Session-Key` on login and
sign-up requests; the session is then bound to it and also needs the short-lived cookie
`__Host-x2f_bound` (10 minutes), renewed by `POST /v1/account/session/proof/challenge` →
`{ challenge, session }` and `POST /v1/account/session/proof { challenge, signature }`, where the
signature is ECDSA P-256 / SHA-256 in IEEE-P1363 form (64 raw bytes, base64url) over
`x2f-session-proof-v2\n<origin>\n<session>\n<challenge>`. Without a fresh bound cookie a bound session
answers 401 `session-proof-required`. Flag off: the proof routes answer 404 and the header is
ignored.

### Staff sessions, logins and key taps

- Cookie `__Host-x2f_staff` on the staff origin; 2 h idle, 12 h absolute, and staff working hours
  (401 `outside-login-hours`).
- Login is two factors (one on a known device for some roles):
  `POST /staff/v1/login/security-key/start|finish` (attested security keys, or a passkey by
  `start {}`) and `POST /staff/v1/login/pgp/start|finish`; the second step passes the `pendingId` the
  first answered. `GET /staff/v1/me` → `{ tradeTag, role, nav, grants, sessionEndsAt }`.
- Every staff route declares a permission (`config.perm`); the generated reference lists it with the
  roles that hold it (`(or granted)`: may be granted per person). 403 `forbidden` otherwise.
- **Key taps** (routes flagged `key tap`): a fresh WebAuthn assertion (an attested security key; a
  staff member's passkey where the intent allows it) bound to one exact action.
  `POST /staff/v1/taps/start <intent>` → `{ tapId, options }`, `POST /staff/v1/taps/:id/finish
  { response }` → `{ tapId }`, then the action route with `tapId` in its body, within 2 minutes; the
  server re-derives the intent from the action's own input, so a tap for one action is useless for
  another.

## Live updates: SSE and push

- `GET /v1/events` is the only stream: `text/event-stream`, one JSON object per `data:` line, events
  `trade`, `accepted`, `chat`, `nudge`, `login-approval`, `moderator-joined`, `proof-requested`
  (apps/api/src/events/bus.ts `LiveEvent`). It starts with `retry: 3000`, sends a `:` comment every
  25 s, and the server ends every stream after 10 minutes (or at the session's end); reconnect at
  once, and stop on 401. At most 5 streams per account (429 `busy` beyond). Events are hints with no
  history or replay: after any gap, reload state from the REST routes.
- The staff API has no stream; its pages poll.
- Web Push: `GET /v1/account/push` → `{ vapidPublic }`, `POST /v1/account/push { endpoint, keys:
  { p256dh, auth } }` (a W3C `PushSubscription`) and `DELETE /v1/account/push { endpoint }`; the staff
  API has the same three at `/staff/v1/account/push`. A push carries one of a fixed set of payloads
  per kind (apps/api/src/push/send.ts `PUSH_PAYLOADS`), never trade data.

## Pagination

Routes flagged `paged` take a cursor and answer `{ ..., next }`; pass `next` back (as `cursor` or
`before`, per route) until it is `null`. `GET /v1/trades?status&cursor&limit` (default 20, at most
100) and `GET /v1/team/log?...&before&limit` are the trader ones; the staff lists (activity log,
feedback, past reputation, training, trade status) work the same way. Everything else answers a
whole list.

## Rate limits

There is no app-wide limiter; specific routes spend in-memory budgets (per API process) listed in the
generated "Constants" table and flagged per route:

- site-wide token buckets (`start`, `register`, `suggest`, `compromised`, name-check shed) answer 503
  `busy` with `retryAfterSeconds` when empty;
- per-account / per-session buckets answer 429 `slow-down` with `retryAfterSeconds`;
- login guessing (TOTP, recovery code, name checks) is throttled in the database per account and
  per trusted device cookie: 429 `slow-down`, then `locked` (a 30 s lock from the 10th failure).

Honour `Retry-After` / `retryAfterSeconds`; do not retry 4xx answers otherwise.

## Notes for native clients

The API was built for the two browser apps; these assumptions are browser-only and are listed here,
not changed (no auth code was touched for this document). Each is something the Android client has
to emulate, or a server change to decide on before shipping.

1. **Cookie-only sessions.** The session, device, approval, bound and setup state all live in
   `__Host-` cookies (HttpOnly, Secure, SameSite=Strict, Path=/). Ktor needs a persistent,
   encrypted `CookiesStorage` that keeps `__Host-x2f_session`, `__Host-x2f_dev`,
   `__Host-x2f_approval` and `__Host-x2f_bound` per host and replaces them on every Set-Cookie (the
   session token rotates on extend). There is no `Authorization` header alternative. SameSite has no
   meaning outside a browser.
2. **CSRF by `Origin`.** Every request other than GET/HEAD must carry an `Origin` header exactly equal
   to a configured origin (trader: one of `X2F_ORIGINS`; staff: `X2F_STAFF_ORIGIN`), else 403
   `origin-refused` before the body is read. Browsers add it; a native client must set it itself
   (`defaultRequest { header("Origin", "https://<site>") }`). The same value is part of what is
   signed or checked: the PGP login challenge is bound to the Origin host, and the device-bound proof
   message includes the origin.
3. **WebAuthn origin and RP ID.** Registration and assertion responses are verified against
   `expectedOrigin = X2F_ORIGINS` (https web origins) plus, per account kind, the Android origins in
   `X2F_ANDROID_APK_KEY_HASHES` (traders and members) or `X2F_ANDROID_STAFF_APK_KEY_HASHES` (staff,
   empty by default; the owner never), each an exact `android:apk-key-hash:<43 base64url>`.
   `expectedRPID = X2F_RP_ID` is unchanged. With `X2F_ANDROID_PACKAGE` set, the trader API serves
   `/.well-known/assetlinks.json` (`get_login_creds`, trader fingerprints only); the reverse proxy
   on the RP ID host must pass it through. With these unset, app ceremonies fail with 401
   `webauthn-failed`. See `docs/android-auth.md`.
4. **Device identity is a cookie.** "Trusted device" (90 days), the login throttle key, new-device
   approval and the staff one-factor-on-a-known-device rule all key on `__Host-x2f_dev` (400-day
   cookie). Clearing the cookie jar makes the phone a new device.
5. **Device-bound sessions assume WebCrypto + IndexedDB.** The web keeps a non-extractable P-256 key
   in IndexedDB. The Android equivalent is an Android Keystore EC key; note that
   `SHA256withECDSA` produces DER, and the server wants IEEE-P1363 (raw `r || s`), so convert.
6. **Web Push only.** Push subscriptions must be W3C `PushSubscription` objects (endpoint, `p256dh`,
   `auth`, VAPID) whose endpoint host is one of the browser push services in the Constants table.
   A native FCM registration token, or a UnifiedPush endpoint on another host, is refused (400
   `bad-request`). Native push needs a server-side sender, or the app relies on SSE while open.
7. **SSE with EventSource semantics.** `GET /v1/events` expects `EventSource` behaviour: honour
   `retry:`, reconnect after the server's 10-minute cut, treat events as hints. Ktor's SSE client
   works, but the reconnect loop and the 401 stop are the client's job. Opening a stream never
   refreshes the session (it is not user activity).
8. **Browser-only headers.** CSP, COOP, HSTS, `Referrer-Policy` and the static web routes (`GET /`,
   `GET /*`, CSP hashes) are for the web apps and can be ignored.
9. **Client-side crypto lives in the web app.** Escrow (the Monero multisig wallet in a worker, the
   relay and node proxy it talks to), chat and proof encryption and the escrow-key backup are done
   in the browser; the API only stores and relays ciphertext. A native client has to reimplement them
   against the same formats; they are outside this document.
10. **Labels and agents.** The API never reads `User-Agent`; device labels are whatever the client
    sends as `deviceLabel` (60 characters, control characters removed).

<!-- BEGIN GENERATED: npm run api-contract (do not edit by hand) -->

## Generated reference

193 trader routes under `/v1/` and 154 staff routes under `/staff/v1/`, as `buildApi` and `buildStaffApi` register them. Per route:

- **Auth**: the guard read from the route itself (see "Auth" above).
- **Flags**: `confirm token` (body `confirmToken` from a confirm finish route, or the sign-up / recovery window), `key tap` (staff: body `tapId` of a finished tap for this exact action), `throttle` (database-backed failure streaks or daily caps, auth/throttle.ts; keyed by account and, once trusted, the device cookie), `budget …` (a request budget, below), `paged`, `SSE stream`, `setup-only ok` (reachable while the account still lacks a second login method).
- **Errors**: `status code` pairs reachable from the handler and its options in apps/api/src (static walk, so a superset on shared helpers; `(dynamic)` = code computed at run time, e.g. a rule error's own code). The cross-cutting answers of the guards are listed once, further down, not per route.
- **Source note**: the first code comment that names the route; it usually gives the body and the answer shape.

### Constants

| Name | Value |
| --- | --- |
| Trader session cookie | `__Host-x2f_session` |
| Staff session cookie | `__Host-x2f_staff` |
| Device cookie (trusted device, login throttle key) | `__Host-x2f_dev` |
| Device-bound session cookie (S-085) | `__Host-x2f_bound` |
| New-device approval cookie | `__Host-x2f_approval` (approval open 5 min) |
| Owner first-run setup cookie (staff API) | `__Host-x2f_setup` |
| Cookie attributes | `{"httpOnly":true,"secure":true,"sameSite":"strict","path":"/"}` |
| Device-bound public key header | `x2f-session-key` |
| Bound cookie lifetime | 10 min |
| Trader session cookie max-age | 30 d |
| Staff session idle / absolute | 2 h / 12 h |
| Sign-up (onboarding) window | 30 min |
| Recovery-code login window | 1 h |
| Confirm token lifetime | 5 min |
| Staff key tap lifetime | 2 min |
| Staff key tap starts | 20 per 10 min per account, 5 open at once |
| Web Push endpoint hosts (and subdomains) | `fcm.googleapis.com`, `android.googleapis.com`, `push.services.mozilla.com`, `push.apple.com`, `notify.windows.com` |
| Request body limit | 16384 bytes (JSON only; `text/plain` is refused) |
| SSE heartbeat | 25 s |
| SSE stream lifetime | 10 min |
| SSE streams per account / process | 5 / 2000 |
| Budget `accountLookup` | 20 burst, 4/min (per key: 429 slow-down) |
| Budget `approvalDecision` | 10 burst, 5/min (per key: 429 slow-down) |
| Budget `chatKeyCollect` | 30 burst, 10/min (per key: 429 slow-down) |
| Budget `chatKeyPost` | 30 burst, 10/min (per key: 429 slow-down) |
| Budget `chatOpen` | 20 burst, 0.333/min (per key: 429 slow-down) |
| Budget `chatPost` | 30 burst, 30/min (per key: 429 slow-down) |
| Budget `compromised` | 300 burst, 120/min (site wide: 503 busy) |
| Budget `keyLabel` | 10 burst, 0.167/min (per key: 429 slow-down) |
| Budget `nameCheckDeviceShed` | 10 burst, 2/min (per key: 429 slow-down) |
| Budget `nameCheckShed` | 30 burst, 10/min (site wide: 503 busy) |
| Budget `pastRepFinish` | 10 burst, 0.167/min (per key: 429 slow-down) |
| Budget `pastRepStart` | 10 burst, 0.167/min (per key: 429 slow-down) |
| Budget `paymentProof` | 10 burst, 1/min (per key: 429 slow-down) |
| Budget `proofPut` | 20 burst, 2/min (per key: 429 slow-down) |
| Budget `register` | 20 burst, 20/min (site wide: 503 busy) |
| Budget `sessionProof` | 20 burst, 10/min (per key: 429 slow-down) |
| Budget `start` | 120 burst, 120/min (site wide: 503 busy) |
| Budget `suggest` | 30 burst, 10/min (site wide: 503 busy) |
| Budget `teamLogExport` | 10 burst, 0.167/min (per key: 429 slow-down) |
| Budget `teamLogIntegrity` | 30 burst, 0.5/min (per key: 429 slow-down) |

### Cross-cutting answers

| Guard / hook | Answers |
| --- | --- |
| `originHook` | `403 origin-refused` |
| `sessionKeyHook` | `400 bad-request` |
| `maintenanceGate` | `503 maintenance` |
| `requireSession` | `401 not-authenticated`, `401 outside-login-hours`, `401 session-proof-required`, `403 (dynamic)`, `403 account-disabled`, `403 banned`, `403 owner-only`, `403 second-method-required`, `403 terms-required`, `403 wrong-account-kind` |
| `requireStaff` | `401 not-authenticated`, `401 outside-login-hours`, `401 session-proof-required`, `403 (dynamic)`, `403 account-disabled`, `403 banned`, `403 forbidden`, `403 owner-only`, `403 second-method-required`, `403 terms-required`, `403 wrong-account-kind` |
| `installErrorAnswers` | `503 lien-busy` |

### Trader API (`/v1/*`)

| Method | Path | Auth | Flags |
| --- | --- | --- | --- |
| GET | `/v1/account/alerts` | trader session (account owner only) |  |
| POST | `/v1/account/alerts/:id/seen` | trader session (account owner only) |  |
| GET | `/v1/account/approvals` | trader session (account owner only) | setup-only ok |
| GET | `/v1/account/approvals/:id` | trader session (account owner only) | setup-only ok |
| POST | `/v1/account/approvals/:id` | trader session (account owner only) | budget `approvalDecision`, setup-only ok |
| GET | `/v1/account/away` | trader session (account owner only) |  |
| PUT | `/v1/account/away` | trader session (account owner only) |  |
| GET | `/v1/account/badges` | trader session (account owner only) |  |
| PUT | `/v1/account/badges` | trader session (account owner only) |  |
| GET | `/v1/account/ban` | trader session; team members: any |  |
| GET | `/v1/account/blocks` | trader session (account owner only) |  |
| POST | `/v1/account/blocks` | trader session (account owner only) |  |
| DELETE | `/v1/account/blocks/:tradeTag` | trader session (account owner only) |  |
| PUT | `/v1/account/blocks/:tradeTag/note` | trader session (account owner only) |  |
| GET | `/v1/account/chat-keys` | trader session (account owner only) |  |
| POST | `/v1/account/chat-keys` | trader session (account owner only) | budget `chatKeyPost` |
| DELETE | `/v1/account/chat-keys/:id` | trader session (account owner only) | budget `chatKeyCollect` |
| GET | `/v1/account/delete` | trader session (account owner only) |  |
| POST | `/v1/account/delete` | trader session (account owner only) | confirm token |
| GET | `/v1/account/escrow-backup-key` | trader session (account owner only) |  |
| GET | `/v1/account/freeze` | trader session (account owner only) |  |
| PUT | `/v1/account/idle-reminder` | trader session; team members: any |  |
| GET | `/v1/account/jabber` | trader session (account owner only) |  |
| DELETE | `/v1/account/jabber` | trader session (account owner only) |  |
| PUT | `/v1/account/jabber/enabled` | trader session (account owner only) |  |
| GET | `/v1/account/jabber/events` | trader session (account owner only) |  |
| PUT | `/v1/account/jabber/events` | trader session (account owner only) |  |
| POST | `/v1/account/jabber/test` | trader session (account owner only) | throttle |
| POST | `/v1/account/jabber/verify` | trader session (account owner only) |  |
| GET | `/v1/account/liens` | trader session (account owner only) |  |
| POST | `/v1/account/liens/:id/paid` | trader session (account owner only) |  |
| POST | `/v1/account/liens/:id/recovery-address` | trader session (account owner only) |  |
| GET | `/v1/account/liens/preview` | trader session (account owner only) |  |
| POST | `/v1/account/login-name` | trader session (account owner only) | confirm token, budget `register` |
| GET | `/v1/account/me` | trader session; team members: any | setup-only ok |
| GET | `/v1/account/methods` | trader session (account owner only) | setup-only ok |
| DELETE | `/v1/account/methods/:type/:id` | trader session (account owner only) | confirm token |
| POST | `/v1/account/notes` | trader session; team members: notes-add |  |
| DELETE | `/v1/account/notes/:id` | trader session (account owner only) |  |
| GET | `/v1/account/notes/:tradeTag` | trader session; team members: notes-view |  |
| GET | `/v1/account/nudges` | trader session (account owner only) |  |
| PUT | `/v1/account/nudges` | trader session (account owner only) |  |
| GET | `/v1/account/offers` | trader session; team members: offers-see |  |
| POST | `/v1/account/offers/status` | trader session; team members: offers-pause |  |
| POST | `/v1/account/onboarding/end` | trader session (account owner only) | setup-only ok |
| GET | `/v1/account/past-rep` | trader session (account owner only) |  |
| DELETE | `/v1/account/past-rep/:id` | trader session (account owner only) |  |
| POST | `/v1/account/past-rep/finish` | trader session (account owner only) | budget `pastRepFinish` |
| POST | `/v1/account/past-rep/start` | trader session (account owner only) | budget `pastRepStart` |
| POST | `/v1/account/pgp/finish` | trader session (account owner only) | setup-only ok |
| POST | `/v1/account/pgp/start` | trader session (account owner only) | confirm token, setup-only ok |
| GET | `/v1/account/profile/traded-total` | trader session (account owner only) |  |
| PUT | `/v1/account/profile/traded-total` | trader session (account owner only) |  |
| GET | `/v1/account/push` | trader session (account owner only) |  |
| POST | `/v1/account/push` | trader session (account owner only) |  |
| DELETE | `/v1/account/push` | trader session (account owner only) |  |
| GET | `/v1/account/record` | trader session (account owner only) |  |
| PUT | `/v1/account/record/public` | trader session (account owner only) |  |
| POST | `/v1/account/recovery-code/reveal` | trader session (account owner only) | setup-only ok |
| POST | `/v1/account/recovery-codes` | trader session (account owner only) | confirm token, setup-only ok |
| GET | `/v1/account/security/devices` | trader session (account owner only) |  |
| PUT | `/v1/account/security/one-device` | trader session (account owner only) | confirm token |
| POST | `/v1/account/session/extend` | trader session; team members: any | confirm token, setup-only ok |
| PUT | `/v1/account/session/length` | trader session; team members: any | setup-only ok |
| POST | `/v1/account/session/proof` | trader session; team members: any | budget `sessionProof` |
| POST | `/v1/account/session/proof/challenge` | trader session; team members: any |  |
| GET | `/v1/account/sessions` | trader session (account owner only) | setup-only ok |
| DELETE | `/v1/account/sessions/:id` | trader session (account owner only) | setup-only ok |
| POST | `/v1/account/terms` | trader session; team members: any | setup-only ok |
| POST | `/v1/account/totp/finish` | trader session (account owner only) | throttle, setup-only ok |
| POST | `/v1/account/totp/start` | trader session (account owner only) | confirm token, setup-only ok |
| PUT | `/v1/account/type` | trader session (account owner only) | confirm token |
| POST | `/v1/account/webauthn/finish` | trader session (account owner only) | setup-only ok |
| PUT | `/v1/account/webauthn/label` | trader session (account owner only) | budget `keyLabel` |
| POST | `/v1/account/webauthn/start` | trader session (account owner only) | confirm token, setup-only ok |
| GET | `/v1/chats` | trader session (account owner only) |  |
| POST | `/v1/chats` | trader session (account owner only) | budget `chatOpen` |
| GET | `/v1/chats/:chat` | trader session (account owner only) |  |
| GET | `/v1/chats/:chat/attestation` | trader session (account owner only) |  |
| GET | `/v1/chats/:chat/envelopes` | trader session (account owner only) |  |
| POST | `/v1/chats/:chat/envelopes` | trader session (account owner only) | budget `chatPost` |
| POST | `/v1/chats/:chat/grant` | trader session (account owner only) |  |
| POST | `/v1/chats/:chat/identity` | trader session (account owner only) |  |
| GET | `/v1/chats/:chat/key` | trader session (account owner only) |  |
| POST | `/v1/chats/:chat/key` | trader session (account owner only) |  |
| GET | `/v1/chats/:chat/lane` | trader session (account owner only) |  |
| POST | `/v1/confirm/pgp/finish` | trader session; team members: any | setup-only ok |
| POST | `/v1/confirm/pgp/start` | trader session; team members: any | setup-only ok |
| POST | `/v1/confirm/webauthn/finish` | trader session; team members: any | setup-only ok |
| POST | `/v1/confirm/webauthn/start` | trader session; team members: any | setup-only ok |
| GET | `/v1/currencies` | trader session ("inside": any trader session, team members too) |  |
| GET | `/v1/escrow-keys/reader` | trader session; team members: trades-escrow-keys |  |
| PUT | `/v1/escrow-keys/reader` | trader session; team members: trades-escrow-keys |  |
| GET | `/v1/escrow-keys/readers` | trader session (account owner only) |  |
| GET | `/v1/escrow-keys/reseal` | trader session (account owner only) |  |
| GET | `/v1/escrow-keys/trades` | trader session; team members: trades-escrow-keys |  |
| GET | `/v1/escrow-keys/trades/:code` | trader session; team members: trades-escrow-keys |  |
| PUT | `/v1/escrow-keys/trades/:code` | trader session (account owner only) |  |
| DELETE | `/v1/escrow-keys/trades/:code` | trader session (account owner only) |  |
| GET | `/v1/escrow-keys/unlock-methods` | trader session; team members: trades-escrow-keys |  |
| GET | `/v1/events` | trader session; team members: trades-see-active or trades-see-history | SSE stream |
| POST | `/v1/feedback` | trader session (account owner only) |  |
| POST | `/v1/feedback/form` | trader session; team members: feedback-send | setup-only ok |
| POST | `/v1/login/approval/:id/cancel` | public |  |
| POST | `/v1/login/approval/:id/poll` | public |  |
| POST | `/v1/login/backup` | public | throttle, budget `start` |
| POST | `/v1/login/pgp/finish` | public | budget `start` |
| POST | `/v1/login/pgp/start` | public | budget `start` |
| POST | `/v1/login/totp` | public | throttle, budget `start` |
| POST | `/v1/login/webauthn/finish` | public | budget `start` |
| POST | `/v1/login/webauthn/start` | public | budget `start` |
| POST | `/v1/logout` | public |  |
| POST | `/v1/method-suggestions` | trader session (account owner only) | budget `suggest` |
| GET | `/v1/methods` | trader session ("inside": any trader session, team members too) |  |
| GET | `/v1/news` | trader session ("inside": any trader session, team members too) |  |
| POST | `/v1/nudges` | trader session (account owner only) |  |
| GET | `/v1/offers` | trader session ("inside": any trader session, team members too) |  |
| POST | `/v1/offers` | trader session; team members: offers-post |  |
| GET | `/v1/offers/:id` | trader session ("inside": any trader session, team members too) |  |
| PATCH | `/v1/offers/:id` | trader session; team members: offers-pause or offers-delete |  |
| POST | `/v1/offers/:id/take` | trader session; team members: trades-take or trades-accept |  |
| GET | `/v1/pgp/signing-key` | public |  |
| GET | `/v1/price` | trader session ("inside": any trader session, team members too) |  |
| POST | `/v1/register/name-check` | public | throttle, budget `nameCheckDeviceShed`, budget `nameCheckShed` |
| POST | `/v1/register/pgp/finish` | public | budget `register` |
| POST | `/v1/register/pgp/start` | public | budget `start` |
| POST | `/v1/register/webauthn/finish` | public | budget `register` |
| POST | `/v1/register/webauthn/start` | public | budget `start` |
| POST | `/v1/reviews/:id/dispute` | trader session (account owner only) |  |
| GET | `/v1/reviews/pending` | trader session (account owner only) |  |
| GET | `/v1/site` | public |  |
| GET | `/v1/team` | trader session (account owner only) |  |
| GET | `/v1/team/audit` | trader session (account owner only) | paged |
| POST | `/v1/team/invite` | public | budget `start` |
| POST | `/v1/team/invites` | trader session (account owner only) | confirm token |
| POST | `/v1/team/join/finish` | public | budget `register` |
| POST | `/v1/team/join/second/pgp/finish` | public | budget `register` |
| POST | `/v1/team/join/second/pgp/start` | public | budget `start` |
| POST | `/v1/team/join/second/webauthn/finish` | public | budget `register` |
| POST | `/v1/team/join/second/webauthn/start` | public | budget `start` |
| POST | `/v1/team/join/start` | public | budget `start` |
| GET | `/v1/team/log` | trader session (account owner only) | paged |
| GET | `/v1/team/log/export` | trader session (account owner only) | budget `teamLogExport` |
| GET | `/v1/team/log/integrity` | trader session (account owner only) | budget `teamLogIntegrity` |
| GET | `/v1/team/log/summary` | trader session (account owner only) |  |
| GET | `/v1/team/me` | trader session; team members: any |  |
| PATCH | `/v1/team/members/:id` | trader session (account owner only) | confirm token |
| DELETE | `/v1/team/members/:id` | trader session (account owner only) | confirm token |
| PUT | `/v1/team/members/:id/limits` | trader session (account owner only) | confirm token |
| GET | `/v1/team/members/:id/sessions` | trader session (account owner only) |  |
| DELETE | `/v1/team/members/:id/sessions` | trader session (account owner only) |  |
| DELETE | `/v1/team/members/:id/sessions/:sessionId` | trader session (account owner only) |  |
| GET | `/v1/team/permissions` | trader session; team members: any |  |
| GET | `/v1/terms` | public |  |
| GET | `/v1/tickets` | trader session; team members: support-see |  |
| POST | `/v1/tickets` | trader session; team members: support-open |  |
| GET | `/v1/tickets/:id` | trader session; team members: support-see |  |
| POST | `/v1/tickets/:id/close` | trader session; team members: support-open |  |
| POST | `/v1/tickets/:id/messages` | trader session; team members: support-open |  |
| POST | `/v1/tickets/compromised` | public | throttle, budget `compromised` |
| GET | `/v1/traders/:name` | trader session ("inside": any trader session, team members too) |  |
| GET | `/v1/traders/:name/record` | trader session ("inside": any trader session, team members too) |  |
| GET | `/v1/trades` | trader session; team members: trades-see-active or trades-see-history | paged |
| GET | `/v1/trades/:code` | trader session; team members: trades-see-active or trades-see-history |  |
| GET | `/v1/trades/:code/after-refund-statement` | trader session; team members: trades-see-active or trades-see-history |  |
| POST | `/v1/trades/:code/appeal` | trader session; team members: disputes-appeal |  |
| GET | `/v1/trades/:code/attestation` | trader session; team members: trades-see-active or trades-see-history |  |
| GET | `/v1/trades/:code/blur-checks` | trader session; team members: trades-see-active or trades-see-history |  |
| POST | `/v1/trades/:code/blur-checks/:proofId` | trader session; team members: trades-see-active or trades-see-history |  |
| POST | `/v1/trades/:code/chat` | trader session (account owner only) |  |
| GET | `/v1/trades/:code/confirmations` | trader session; team members: trades-see-active or trades-see-history |  |
| GET | `/v1/trades/:code/dispute` | trader session; team members: disputes-answer |  |
| POST | `/v1/trades/:code/dispute` | trader session (account owner only) |  |
| GET | `/v1/trades/:code/escrow-backup` | trader session (account owner only) |  |
| PUT | `/v1/trades/:code/escrow-backup` | trader session (account owner only) |  |
| POST | `/v1/trades/:code/events` | trader session; team members: trades-mark-paid or trades-extend or trades-cancel-no-show or trades-cancel or trades-confirm-cancel or trades-release or trades-fund or trades-see-active or trades-see-history | confirm token |
| POST | `/v1/trades/:code/identity` | trader session; team members: trades-take or trades-accept |  |
| POST | `/v1/trades/:code/payment-proof` | trader session (account owner only) | budget `paymentProof` |
| GET | `/v1/trades/:code/proofs/:id` | trader session (account owner only) |  |
| PUT | `/v1/trades/:code/proofs/:id` | trader session; team members: trades-upload-proof | budget `proofPut` |
| POST | `/v1/trades/:code/proofs/:proofId/blur-check` | trader session; team members: chat-reply |  |
| GET | `/v1/trades/:code/review` | trader session (account owner only) |  |
| POST | `/v1/trades/:code/review` | trader session (account owner only) |  |
| POST | `/v1/trades/:code/review/skip` | trader session (account owner only) |  |
| GET | `/v1/trades/:code/ruling-statement` | trader session; team members: trades-see-active or trades-see-history |  |
| GET | `/v1/trades/:code/settled-statement` | trader session; team members: trades-see-active or trades-see-history |  |
| POST | `/v1/trades/:code/wallet` | trader session; team members: trades-take or trades-accept |  |
| GET | `/v1/wallets` | trader session; team members: wallets-see |  |
| POST | `/v1/wallets` | trader session (account owner only) | confirm token, throttle |
| DELETE | `/v1/wallets/:id` | trader session (account owner only) |  |
| PUT | `/v1/wallets/:id/default` | trader session (account owner only) |  |
| PUT | `/v1/wallets/:id/label` | trader session (account owner only) | throttle |
| GET | `/v1/wallets/rule` | trader session (account owner only) | setup-only ok |

#### /v1/account

##### `GET /v1/account/alerts`

- Auth: trader session (account owner only)
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/routes/account.ts`

##### `POST /v1/account/alerts/:id/seen`

- Auth: trader session (account owner only)
- Errors: `401 not-authenticated`, `404 not-found`
- Source: `apps/api/src/routes/account.ts`

##### `GET /v1/account/approvals`

- Auth: trader session (account owner only)
- Flags: setup-only ok
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/auth/approval.ts`
- Source note: Logged-in device (full trader session): `GET /v1/account/approvals`,

##### `GET /v1/account/approvals/:id`

- Auth: trader session (account owner only)
- Flags: setup-only ok
- Errors: `404 not-found`
- Source: `apps/api/src/auth/approval.ts`
- Source note: `GET /v1/account/approvals/:id` and `POST /v1/account/approvals/:id`.

##### `POST /v1/account/approvals/:id`

- Auth: trader session (account owner only)
- Flags: budget `approvalDecision`, setup-only ok
- Errors: `400 bad-request`, `401 not-authenticated`, `404 not-found`, `409 approval-ended`, `409 too-many-devices`
- Source: `apps/api/src/auth/approval.ts`
- Source note: `POST /v1/account/approvals/:id { choice, logOut? } | { block: true }` → `{ outcome }` (throttled per session, `APPROVAL_DECISION_BUCKET`; the caller must still be live under the locks). A decided or expired approval → 409 `approval-ended`; at the device limit without a valid `logOut` → 409 `too-many-devices` `{ sessions }` and the approval stays open.

##### `GET /v1/account/away`

- Auth: trader session (account owner only)
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/offers/away.ts`
- Source note: `GET /v1/account/away` → `{ away, since }`.

##### `PUT /v1/account/away`

- Auth: trader session (account owner only)
- Errors: `400 bad-request`, `401 not-authenticated`, `401 outside-login-hours`, `403 (dynamic)`, `403 outside-trade-band`, `403 terms-required`
- Source: `apps/api/src/offers/away.ts`
- Source note: `PUT /v1/account/away { away: true }` → `{ away: true, since, paused }`: pauses every live offer of the account, marks the ones it paused (`offers.paused_by_away`) and sets `accounts.away_since` (kept when Away is already on). Pausing has no guard, as turning off never does (it works on stale Terms).

##### `GET /v1/account/badges`

- Auth: trader session (account owner only)
- Errors: `404 not-found`
- Source: `apps/api/src/reputation/badgeRoutes.ts`
- Source note: `GET /v1/account/badges` → `BadgeSettings`: every badge the account has earned with the level it shows at (Featured, On hover, Hidden), the resolved Featured and "+N" lists exactly as offer cards and the profile show them, and the next milestones ("500 trades 212 / 500").

##### `PUT /v1/account/badges`

- Auth: trader session (account owner only)
- Errors: `400 (dynamic)`, `400 bad-request`, `404 not-found`
- Source: `apps/api/src/reputation/badgeRoutes.ts`
- Source note: `PUT /v1/account/badges { id, level }` → the same, plus `notice`: the board's "<name> moved to On hover. Only 2 badges can be featured." when featuring a third bumped the oldest, else null. 400 `new-is-fixed` for any change to New, 400 `not-earned` for a badge the account has not earned (nothing is saved), 400 `bad-request` for anything else malformed.

##### `GET /v1/account/ban`

- Auth: trader session; team members: any
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/staff/bans.ts`
- Source note: Trader side: `GET /v1/account/ban` → `{ bans, unfinished, contacts }`: the bans in force (kind, the general reason code, `until` or null, `permanent`, `implementedAt`: when it was placed), under a site ban the unfinished trades (`{ code, dispute }`, newest first; review S1) and the moderator contact links from Settings (`moderator_contact_url`, `community_matrix_url`, `community_telegram_url`; null when unset). Never the rule or the note.

##### `GET /v1/account/blocks`

- Auth: trader session (account owner only)
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/nudge/routes.ts`
- Source note: `GET /v1/account/blocks` (Task 37) → `BlockedEntry[]`, newest first: only the people I blocked. Who blocked me is never answered anywhere (blocks are private, spec 2.4).

##### `POST /v1/account/blocks`

- Auth: trader session (account owner only)
- Errors: `400 bad-request`, `404 not-found`
- Source: `apps/api/src/nudge/routes.ts`
- Source note: `POST /v1/account/blocks { tradeTag }`: by public Trade Tag; blocking twice is a no-op.

##### `DELETE /v1/account/blocks/:tradeTag`

- Auth: trader session (account owner only)
- Errors: `400 bad-request`, `404 not-found`
- Source: `apps/api/src/nudge/routes.ts`
- Source note: `DELETE /v1/account/blocks/:tradeTag` (Task 37): unblocks by public Trade Tag; unblocking someone not blocked is a no-op (204), an unknown name 404 as for blocking. Everything the block stopped (offers, takes, chats, presence) comes back at once: nothing is stored but the row.

##### `PUT /v1/account/blocks/:tradeTag/note`

- Auth: trader session (account owner only)
- Errors: `400 bad-request`, `404 not-found`
- Source: `apps/api/src/nudge/routes.ts`
- Source note: `PUT /v1/account/blocks/:tradeTag/note { note }` (S-093, owner p7-6): sets, changes or clears (null, or blank text) my private note on someone I blocked → 200 `{ note }` as stored (trimmed). By the stored name key, as unblock, and only on my own block: 404 `not-found` for an unknown name and for someone I did not block (names are public, so the two need not differ). 400 `bad-request` for a missing or non-string note, over BLOCK_NOTE_MAX characters, or control or format characters other than a new line. The note is stored as plain text (as S-094's trader notes); the blocked person and staff …

##### `GET /v1/account/chat-keys`

- Auth: trader session (account owner only)
- Errors: `401 not-authenticated`
- Source: `apps/api/src/auth/chatKeys.ts`
- Source note: `GET /v1/account/chat-keys` → `{ epoch, envelopes: [{ id, recipientPublic, sealed, epoch, createdAt, expiresAt }] }`: the account's open envelopes (uncollected, unexpired), oldest first. Which device each box is for is the recipient key; a box sealed to another device is ciphertext to this one.

##### `POST /v1/account/chat-keys`

- Auth: trader session (account owner only)
- Flags: budget `chatKeyPost`
- Errors: `400 bad-request`, `401 not-authenticated`
- Source: `apps/api/src/auth/chatKeys.ts`
- Source note: `POST /v1/account/chat-keys { recipientPublic, sealed, epoch }` → 201 `{ id, expiresAt }`. `recipientPublic` is 64 lower-case hex; `sealed` is base64url of 48 to 1024 bytes; `epoch` must be the account's current `chat_key_epoch` (400 `bad-request` with the current one otherwise). An open envelope to the same recipient is superseded; at most `MAX_OPEN_CHAT_KEY_ENVELOPES` are open per account (the oldest go; both are deleted, review F4); each is open for `CHAT_KEY_ENVELOPE_TTL_MS`. Expired and collected rows of the account are deleted on the way.

##### `DELETE /v1/account/chat-keys/:id`

- Auth: trader session (account owner only)
- Flags: budget `chatKeyCollect`
- Errors: `401 not-authenticated`, `404 not-found`
- Source: `apps/api/src/auth/chatKeys.ts`
- Source note: `DELETE /v1/account/chat-keys/:id` → 204: the receiving device collects the envelope, which deletes it (review F5); an expired one is deleted by `purgeChatKeyEnvelopes` (retention); 404 `not-found` for an unknown, collected or expired id, or another account's.

##### `GET /v1/account/delete`

- Auth: trader session (account owner only)
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/account/delete.ts`
- Source note: `GET /v1/account/delete` → `{ refusal }`: what would refuse a delete right now (or null), so the screen can say so before anyone types or confirms anything. Advice only; the delete checks again under its locks.

##### `POST /v1/account/delete`

- Auth: trader session (account owner only)
- Flags: confirm token
- Errors: `401 not-authenticated`, `403 confirm-invalid`, `403 confirm-required`, `403 method-not-allowed`, `403 wrong-account-kind`, `409 (dynamic)`
- Source: `apps/api/src/account/delete.ts`
- Source note: `POST /v1/account/delete { confirmToken }` → 200 `{ deleted: true }`, the session cookie cleared. The account holder's own full session of a trader account only (a team member gets 403 `owner-only`, ability 66 `account-delete` is a hard owner-only rule; staff and owner accounts 403 `wrong-account-kind`; a recovery-code session's window, or any proof but a login key, 403 `method-not-allowed`). Nothing is ever staged (owner, 26 Nov 2026: no holds). The confirm-it's-you token for `delete-account` (403 `confirm-required` / `confirm-invalid`), any login method that may confirm a security change.

##### `GET /v1/account/escrow-backup-key`

- Auth: trader session (account owner only)
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/trades/backupRoutes.ts`
- Source note: `GET /v1/account/escrow-backup-key`: the account's usable PGP public keys to encrypt to. The device encrypts only to the key it pinned, so a key served here is a candidate, never trusted.

##### `GET /v1/account/freeze`

- Auth: trader session (account owner only)
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/disputes/routes.ts`
- Source note: What `GET /v1/account/freeze` returns (D-016): the account's active freezes, oldest first.

##### `PUT /v1/account/idle-reminder`

- Auth: trader session; team members: any
- Errors: `400 bad-request`, `401 not-authenticated`
- Source: `apps/api/src/routes/account.ts`
- Source note: `PUT /v1/account/idle-reminder { minutes }` (owner, Q75, 6 Nov 2026): the person's own idle reminder, one of IDLE_REMINDER_MINUTES, or null to turn it off (the default). A reminder only: it never logs anyone out and never moves a session's end. It is the person's: a team member's is stored on their own login account, never the account owner's. Trader sessions only (a team member's included); not a held change (it touches no login, session or security state).

##### `GET /v1/account/jabber`

- Auth: trader session (account owner only)
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/jabber/routes.ts`
- Source note: `GET /v1/account/jabber` gives the state, with the address masked only.

##### `DELETE /v1/account/jabber`

- Auth: trader session (account owner only)
- Errors: `401 not-authenticated`
- Source: `apps/api/src/jabber/routes.ts`
- Source note: (`PUT /v1/account/jabber/enabled`) and Turn off (`DELETE /v1/account/jabber`).

##### `PUT /v1/account/jabber/enabled`

- Auth: trader session (account owner only)
- Errors: `400 bad-request`, `401 not-authenticated`, `404 not-found`
- Source: `apps/api/src/jabber/routes.ts`
- Source note: (`PUT /v1/account/jabber/enabled`) and Turn off (`DELETE /v1/account/jabber`).

##### `GET /v1/account/jabber/events`

- Auth: trader session (account owner only)
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/jabber/routes.ts`
- Source note: W-021 (owner p11-27): the Jabber notifications settings page. `GET /v1/account/jabber/events`

##### `PUT /v1/account/jabber/events`

- Auth: trader session (account owner only)
- Errors: `400 bad-request`, `401 not-authenticated`, `404 not-found`, `409 jabber-event-always-on`
- Source: `apps/api/src/jabber/routes.ts`
- Source note: lists every notice kind (`NOTICE_KINDS`) with whether it is on; `PUT /v1/account/jabber/events` `{ kind, on }` turns one on or off (404 `not-found` until an address is proven). Each is on until turned off, except the security notices in `ALWAYS_ON_KINDS` (review F1: 409 `jabber-event-always-on`; listed with `canTurnOff: false`). The write has the same gate as the others, and a change of the picks is told to the address that is on (migration 336's `jabber_contact_changed`).

##### `POST /v1/account/jabber/test`

- Auth: trader session (account owner only)
- Flags: throttle
- Errors: `400 bad-request`, `400 jabber-address-invalid`, `401 not-authenticated`, `429 slow-down`, `503 jabber-unavailable`
- Source: `apps/api/src/jabber/routes.ts`
- Source note: alerts. Three steps: the address (`POST /v1/account/jabber/test` sends a six-digit code to it),

##### `POST /v1/account/jabber/verify`

- Auth: trader session (account owner only)
- Errors: `400 bad-request`, `400 code-invalid`, `401 not-authenticated`, `409 challenge-expired`, `409 jabber-address-unavailable`, `503 jabber-unavailable`
- Source: `apps/api/src/jabber/routes.ts`
- Source note: the code (`POST /v1/account/jabber/verify`), done. Then the Alerts switch

##### `GET /v1/account/liens`

- Auth: trader session (account owner only)
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/disputes/lienRoutes.ts`
- Source note: `GET /v1/account/liens`: as debtor, each active, suspended, or written-off (`uncollectible`) lien's owed, recovered, left and rate; as creditor (review M4, provisional owner answer Q4: totals only), each lien's owed, recovered and left (including repaid and written-off), its source trade (the creditor's own, to sign the address with) and whether a recovery address is set; never the debtor's purchases (no per-trade rows, no times, no rate), no account ids, no addresses. Written-off liens report `remainingAtomic: '0'` and no active grace.

##### `POST /v1/account/liens/:id/paid`

- Auth: trader session (account owner only)
- Errors: `400 bad-request`, `401 not-authenticated`, `403 member-cannot-sign`, `403 method-not-allowed`, `404 not-found`, `409 lien-recovery-in-flight`, `409 wrong-state`
- Source: `apps/api/src/disputes/lienGrace.ts`
- Source note: `POST /v1/account/liens/:id/paid`: the person owed (the creditor's own session on the account owner's device, live) signs off "I've been paid": the lien is settled off the platform in full (`repaid_off_platform_at`; status `repaid`, or `active` recovering nothing more when it carries X2F's 1%, as `complied` does: NEEDS_OWNER_LIEN_FEE_AFTER_COMPLY). Logged `lien.repaid-off-platform`. Only while not collecting.

##### `POST /v1/account/liens/:id/recovery-address`

- Auth: trader session (account owner only)
- Errors: `400 address-integrated`, `400 address-invalid`, `400 bad-request`, `401 not-authenticated`, `403 member-cannot-sign`, `404 not-found`, `409 recovery-address-refused`, `409 wrong-state`
- Source: `apps/api/src/disputes/lienRoutes.ts`
- Source note: `POST /v1/account/liens/:id/recovery-address { statement, sig }` (Q2): the creditor's device's signed "pay my recoveries to X" (@x2f/trade RecoveryAddressStatement), signed with its trade identity from the disputed trade; checked here against that identity, refused for an address another account holds as a wallet or X2F's fee wallet (review B2), and checked again by the moderation service against its own record of that identity before any recovery is signed. The owner's device only, a live session (checked in the transaction), never during a hold.

##### `GET /v1/account/liens/preview`

- Auth: trader session (account owner only)
- Errors: `400 bad-request`
- Source: `apps/api/src/disputes/lienRoutes.ts`
- Source note: `GET /v1/account/liens/preview?offerId&amountAtomic&walletId` (review B1): the recovery taking that offer for that amount to that wallet would reserve now (`pickRecovery`), for the buyer's quote to show and the buyer to accept; the take refuses any other figure. Owner 27 Nov 2026: a taker who SELLS into a buy ad gets `sellerLienRecoveryAtomic` instead, the extra they would fund for their own lien (`pickSellerRecovery`), for the seller's quote to show and the seller to accept; the take refuses any other figure (409 `lien-recovery-changed`). A buyer is never told of the seller's lien (the …

##### `POST /v1/account/login-name`

- Auth: trader session (account owner only)
- Flags: confirm token, budget `register`
- Errors: `400 login-name-invalid`, `400 names-same`, `401 not-authenticated`, `403 confirm-invalid`, `403 confirm-required`, `409 login-name-set`, `409 names-unavailable`
- Source: `apps/api/src/routes/account.ts`
- Source note: public Trade Tag until `POST /v1/account/login-name` sets a private one (review I3).

##### `GET /v1/account/me`

- Auth: trader session; team members: any
- Flags: setup-only ok
- Errors: `401 not-authenticated`
- Source: `apps/api/src/routes/account.ts`
- Source note: A full trader session's length, as `GET /v1/account/me` and the session routes return it.

##### `GET /v1/account/methods`

- Auth: trader session (account owner only)
- Flags: setup-only ok
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/auth/methods.ts`
- Source note: `GET /v1/account/methods` (any session of the account, a stale Terms

##### `DELETE /v1/account/methods/:type/:id`

- Auth: trader session (account owner only)
- Flags: confirm token
- Errors: `401 not-authenticated`, `403 confirm-invalid`, `403 confirm-required`, `404 not-found`, `409 last-login-method`, `409 methods-minimum`
- Source: `apps/api/src/auth/methods.ts`
- Source note: version included: it changes nothing) and `DELETE /v1/account/methods/:type/:id { confirmToken }` (full sessions only).

##### `POST /v1/account/notes`

- Auth: trader session; team members: notes-add
- Errors: `400 bad-request`, `401 not-authenticated`, `401 outside-login-hours`, `403 (dynamic)`, `403 outside-trade-band`, `404 not-found`, `409 too-many-notes`
- Source: `apps/api/src/team/notes.ts`
- Source note: `POST /v1/account/notes { about, text }` → 201 the note (409 `too-many-notes` `{ max }` at `NOTES_PER_ACCOUNT` for the account). The account owner, or a member with "Add notes on traders" (`notes-add`); a member's note is in the team log (`note-added`, the note's id and the trader's name, never the text).

##### `DELETE /v1/account/notes/:id`

- Auth: trader session (account owner only)
- Errors: `404 not-found`
- Source: `apps/api/src/team/notes.ts`
- Source note: `DELETE /v1/account/notes/:id` → 204. The account owner only: no member deletes a note (owner p7-8), whatever their boxes (403 `owner-only`).

##### `GET /v1/account/notes/:tradeTag`

- Auth: trader session; team members: notes-view
- Errors: `400 bad-request`, `404 not-found`
- Source: `apps/api/src/team/notes.ts`
- Source note: `GET /v1/account/notes/:tradeTag` → the account's notes about that trader, newest first: `{ id, text, by, byLead, at }[]` (`by` is the member's name, null for the lead). The account owner, or a member with "View notes on traders" (`notes-view`).

##### `GET /v1/account/nudges`

- Auth: trader session (account owner only)
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/nudge/routes.ts`

##### `PUT /v1/account/nudges`

- Auth: trader session (account owner only)
- Errors: `400 bad-request`
- Source: `apps/api/src/nudge/routes.ts`
- Source note: `PUT /v1/account/nudges { enabled, quietFrom, quietTo, tz }`: all four fields every time. Quiet hours are "HH:MM" pairs (both or neither, not equal) and need a supported IANA time zone, stored and returned by its canonical name; a start later than the end crosses midnight.

##### `GET /v1/account/offers`

- Auth: trader session; team members: offers-see
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/offers/routes.ts`
- Source note: Task 36: `GET /v1/account/offers` (`requireTrader`) → `MyOffer[]`, and

##### `POST /v1/account/offers/status`

- Auth: trader session; team members: offers-pause
- Errors: `400 bad-request`, `401 not-authenticated`, `401 outside-login-hours`, `403 (dynamic)`, `403 outside-trade-band`, `403 terms-required`
- Source: `apps/api/src/offers/routes.ts`
- Source note: `POST /v1/account/offers/status { ids: string[] | 'all', status }` → per-offer results.

##### `POST /v1/account/onboarding/end`

- Auth: trader session (account owner only)
- Flags: setup-only ok
- Errors: `409 second-method-required`
- Source: `apps/api/src/routes/account.ts`
- Source note: Review M1(a): `POST /v1/account/onboarding/end` closes the caller's own sign-up window (the web app sends it on reaching Welcome). Idempotent; any full session may call it for itself. Re-verify R1: it also uses up this session's open add ceremonies that were started on the window (`payload.window`), so none of them can finish after the window is closed. 409 `second-method-required` while a trader account holds fewer than two kinds of login method (owner, 26 Nov 2026, restated 2 Dec 2026: `enoughMethods`; auth/setupOnly.ts).

##### `GET /v1/account/past-rep`

- Auth: trader session (account owner only)
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/pastrep/routes.ts`
- Source note: `GET /v1/account/past-rep` → the caller's own claims; `DELETE /v1/account/past-rep/:id` → removed.

##### `DELETE /v1/account/past-rep/:id`

- Auth: trader session (account owner only)
- Errors: `404 not-found`, `409 wrong-state`
- Source: `apps/api/src/pastrep/routes.ts`
- Source note: `GET /v1/account/past-rep` → the caller's own claims; `DELETE /v1/account/past-rep/:id` → removed.

##### `POST /v1/account/past-rep/finish`

- Auth: trader session (account owner only)
- Flags: budget `pastRepFinish`
- Errors: `400 (dynamic)`, `400 bad-request`, `400 challenge-expired`, `401 not-authenticated`, `409 challenge-used`, `409 fingerprint-claimed`, `409 key-unavailable`, `409 site-claimed`
- Source: `apps/api/src/pastrep/routes.ts`
- Source note: `POST /v1/account/past-rep/finish { challengeId, signed }` → 201 `{ id, status: 'signed' }`. 400 `bad-signature`, `wrong-text`, `wrong-key` (each with `help`, PAST_REP_SIGNING_HELP), `challenge-expired` (also for an unknown id or another account's challenge); 409 `challenge-used`, `fingerprint-claimed` (another account's live claim on the key), `site-claimed`. 409 `key-unavailable` when the key is on the ban list or is a staff or owner login key (lead calls, Task 11 review M3 and re-review m1). The only route that creates a claim, and only after the signature verifies.

##### `POST /v1/account/past-rep/start`

- Auth: trader session (account owner only)
- Flags: budget `pastRepStart`
- Errors: `400 (dynamic)`, `400 bad-request`, `400 bad-site`, `400 bad-url`, `400 key-no-signing`, `401 not-authenticated`, `403 origin-refused`, `409 site-claimed`
- Source: `apps/api/src/pastrep/routes.ts`
- Source note: `POST /v1/account/past-rep/start { site, url, claimedTrades, publicKey }` → `{ challengeId, text, expiresAt }` (60 min). 400 `bad-site`, `bad-url`, the KeyRefusal codes of `inspectPublicKey(key, now, PAST_REP_INSPECT)` and `key-no-signing` (each with `help`, PAST_REP_SIGNING_HELP); 409 `site-claimed`. Never says whether another account claims the key: that is checked only at finish.

##### `POST /v1/account/pgp/finish`

- Auth: trader session (account owner only)
- Flags: setup-only ok
- Errors: `400 bad-request`, `400 challenge-expired`, `401 code-invalid`, `401 not-authenticated`, `403 confirm-required`, `403 method-not-allowed`, `403 origin-refused`, `409 key-in-use`, `409 key-unavailable`
- Source: `apps/api/src/auth/pgp.ts`

##### `POST /v1/account/pgp/start`

- Auth: trader session (account owner only)
- Flags: confirm token, setup-only ok
- Errors: `400 (dynamic)`, `400 bad-request`, `400 key-expired`, `401 not-authenticated`, `403 confirm-invalid`, `403 confirm-required`, `403 method-not-allowed`, `403 origin-refused`
- Source: `apps/api/src/auth/pgp.ts`

##### `GET /v1/account/profile/traded-total`

- Auth: trader session (account owner only)
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/traders/tradedTotal.ts`
- Source note: `GET /v1/account/profile/traded-total` → `{ show, tradedOverXmr, imported }`: the trader's own setting, XMR bucket and per-site imported lines (owner Q63, Q64). `PUT` the same path `{ show: boolean }` turns the public line on or off (off by default) and answers the same shape. Trader sessions only (the account's own trader, not staff).

##### `PUT /v1/account/profile/traded-total`

- Auth: trader session (account owner only)
- Errors: `400 bad-request`
- Source: `apps/api/src/traders/tradedTotal.ts`

##### `GET /v1/account/push`

- Auth: trader session (account owner only)
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/push/routes.ts`
- Source note: Task 19: `GET /v1/account/push` → `{ vapidPublic }` (what the browser subscribes with);

##### `POST /v1/account/push`

- Auth: trader session (account owner only)
- Errors: `400 bad-request`, `401 not-authenticated`
- Source: `apps/api/src/push/routes.ts`
- Source note: `POST /v1/account/push { endpoint, keys }` → 204; `DELETE /v1/account/push` with `{ endpoint }` drops that subscription of the caller's, with no body all of them → 204. A trader's "caller's" means the calling session's own (Plan 2 Task 17 review round 2 N-I2: one session must not silence the others); an owner's, the account's. At the cap (`PUSH_SUBSCRIPTION_CAP` per account) the oldest go. Traders and the owner (the owner's price-health push, spec 11.6; staff in a later plan); full sessions only. No answer ever repeats an endpoint or a key, and none is logged (the request body is redacted …

##### `DELETE /v1/account/push`

- Auth: trader session (account owner only)
- Errors: `400 bad-request`, `401 not-authenticated`
- Source: `apps/api/src/push/routes.ts`
- Source note: `POST /v1/account/push { endpoint, keys }` → 204; `DELETE /v1/account/push` with `{ endpoint }` drops that subscription of the caller's, with no body all of them → 204. A trader's "caller's" means the calling session's own (Plan 2 Task 17 review round 2 N-I2: one session must not silence the others); an owner's, the account's. At the cap (`PUSH_SUBSCRIPTION_CAP` per account) the oldest go. Traders and the owner (the owner's price-health push, spec 11.6; staff in a later plan); full sessions only. No answer ever repeats an endpoint or a key, and none is logged (the request body is redacted …

##### `GET /v1/account/record`

- Auth: trader session (account owner only)
- Errors: `404 not-found`, `429 slow-down`
- Source: `apps/api/src/reputation/record.ts`
- Source note: `GET /v1/account/record` (the account owner's trader session) → `{ text }`, at most once a minute per account (429 `slow-down` with `retryAfterSeconds`; in memory). `?pgp=1` adds the account's PGP fingerprints (P5-A35 default: only when the trader asks at export, off by default).

##### `PUT /v1/account/record/public`

- Auth: trader session (account owner only)
- Errors: `400 bad-request`
- Source: `apps/api/src/reputation/record.ts`
- Source note: `PUT /v1/account/record/public { on }` → `{ on }`: "Show on my profile" (private by default).

##### `POST /v1/account/recovery-code/reveal`

- Auth: trader session (account owner only)
- Flags: setup-only ok
- Errors: `401 not-authenticated`, `404 not-found`
- Source: `apps/api/src/auth/recovery.ts`
- Source note: `POST /v1/account/recovery-code/reveal` (a session `revealDue` allows): `{ code }`, once; the sealed copy is deleted in the same transaction. 404 when there is none for this session. The session must still be live under the account lock.

##### `POST /v1/account/recovery-codes`

- Auth: trader session (account owner only)
- Flags: confirm token, setup-only ok
- Errors: `401 not-authenticated`, `403 confirm-invalid`, `403 confirm-required`, `403 method-not-allowed`
- Source: `apps/api/src/auth/recovery.ts`
- Source note: nothing has launched). Making a new one (`POST /v1/account/recovery-codes`) cancels the old one at once.

##### `GET /v1/account/security/devices`

- Auth: trader session (account owner only)
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/routes/account.ts`

##### `PUT /v1/account/security/one-device`

- Auth: trader session (account owner only)
- Flags: confirm token
- Errors: `400 bad-request`, `401 not-authenticated`, `403 confirm-invalid`, `403 confirm-required`
- Source: `apps/api/src/routes/account.ts`
- Source note: `PUT /v1/account/security/one-device { on, confirmToken }` (Task 16): full trader sessions only, behind confirm-it's-you for exactly that change (`set-one-device`, `on: 'on' | 'off'`). It ends no session by itself: the next approved device does. Alert `one-device-set { on }`.

##### `POST /v1/account/session/extend`

- Auth: trader session; team members: any
- Flags: confirm token, setup-only ok
- Errors: `400 bad-request`, `401 not-authenticated`, `403 confirm-invalid`, `403 confirm-required`, `403 past-working-hours`
- Source: `apps/api/src/routes/account.ts`
- Source note: `POST /v1/account/session/extend { confirmToken, hours? }`: "Stay logged in?" (owner, 2 Nov 2026, board SessionExtend; Q73, 6 Nov), and a longer length chosen partway (owner G24). The person re-proves one of their own login methods on the server (a confirm token for `extend-session` from a confirm route: passkey, security key or PGP key; a team member with their own PGP key, passkey or security key), and the session lasts `hours` from now (one of the account type's choices; absent, its own length, or the shortest choice if none was chosen). That time becomes the session's length (review M4). …

##### `PUT /v1/account/session/length`

- Auth: trader session; team members: any
- Flags: setup-only ok
- Errors: `400 bad-request`, `401 not-authenticated`, `403 confirm-required`, `403 past-working-hours`
- Source: `apps/api/src/routes/account.ts`
- Source note: Session length (owner, 2 Nov 2026; boards SessionLength, Devices). `PUT /v1/account/session/length { hours }` sets the calling session's own length, this session only (owner F18): full trader sessions only, a team member's included (its own login); 400 `bad-request` unless `hours` is one of the account type's choices (owner G23). The new length starts now (owner G24): the session ends `now + hours`, never in the past (review M3).

##### `POST /v1/account/session/proof`

- Auth: trader session; team members: any
- Flags: budget `sessionProof`
- Errors: `400 bad-request`, `401 session-proof-invalid`, `403 origin-refused`, `404 not-found`
- Source: `apps/api/src/auth/deviceBound.ts`
- Source note: unbound session); `POST /v1/account/session/proof { challenge, signature }` → `{ boundUntil }` and a new bound cookie, or 401 `session-proof-invalid`. The first answer to a challenge uses it up. Both take any live session of the account, a member's, a recovery or held one, or one on stale Terms (`allowUnproven`), and touch nothing: keeping the proof fresh is not the person's activity.

##### `POST /v1/account/session/proof/challenge`

- Auth: trader session; team members: any
- Errors: `400 bad-request`, `404 not-found`, `409 not-bound`
- Source: `apps/api/src/auth/deviceBound.ts`
- Source note: `POST /v1/account/session/proof/challenge` → `{ challenge, session }` (409 `not-bound` for an

##### `GET /v1/account/sessions`

- Auth: trader session (account owner only)
- Flags: setup-only ok
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/routes/account.ts`

##### `DELETE /v1/account/sessions/:id`

- Auth: trader session (account owner only)
- Flags: setup-only ok
- Errors: `401 not-authenticated`, `404 not-found`
- Source: `apps/api/src/routes/account.ts`
- Source note: ending only takes access away, as `DELETE /v1/account/sessions/:id`. Each ending writes the team log's `session-ended` row (migration 855's trigger).

##### `POST /v1/account/terms`

- Auth: trader session; team members: any
- Flags: setup-only ok
- Errors: `400 signature-invalid`, `400 signature-required`, `400 signature-too-large`, `400 terms-not-accepted`, `401 not-authenticated`
- Source: `apps/api/src/routes/account.ts`
- Source note: `signature-too-large`). Every register finish and `POST /v1/account/terms` calls it before any hashing, challenge use or write.

##### `POST /v1/account/totp/finish`

- Auth: trader session (account owner only)
- Flags: throttle, setup-only ok
- Errors: `400 bad-request`, `400 challenge-expired`, `401 code-invalid`, `401 not-authenticated`, `403 confirm-required`, `403 method-not-allowed`, `429 locked`, `429 slow-down`
- Source: `apps/api/src/auth/totp.ts`

##### `POST /v1/account/totp/start`

- Auth: trader session (account owner only)
- Flags: confirm token, setup-only ok
- Errors: `401 not-authenticated`, `403 confirm-invalid`, `403 confirm-required`, `403 method-not-allowed`
- Source: `apps/api/src/auth/totp.ts`
- Source note: `POST /v1/account/totp/start|finish` (full session; a confirm token for `add-method:totp` outside onboarding; `assertMethodAllowed` first, so staff and the owner are refused before any token is spent, R2).

##### `PUT /v1/account/type`

- Auth: trader session (account owner only)
- Flags: confirm token
- Errors: `400 bad-request`, `401 not-authenticated`, `403 confirm-invalid`, `403 confirm-required`, `403 method-not-allowed`, `403 vendor-needs-key`
- Source: `apps/api/src/routes/accountType.ts`
- Source note: `PUT /v1/account/type { type: 'vendor', confirmToken }` → `{ accountType: 'vendor' }`. The account holder's full session only (a member gets 403 `owner-only`, a backup session 403 `recovery-session`); refused during the 24-hour hold (403 `recovery-hold`, before any token is spent). In one transaction, under the account lock, with the session re-checked:

##### `POST /v1/account/webauthn/finish`

- Auth: trader session (account owner only)
- Flags: setup-only ok
- Errors: `400 bad-request`, `400 challenge-expired`, `401 not-authenticated`, `401 webauthn-failed`, `403 confirm-required`, `403 method-not-allowed`, `409 passkey-is-security-key`, `409 security-key-limit`
- Source: `apps/api/src/auth/webauthn.ts`

##### `PUT /v1/account/webauthn/label`

- Auth: trader session (account owner only)
- Flags: budget `keyLabel`
- Errors: `400 bad-request`, `400 key-name-invalid`, `401 not-authenticated`, `404 not-found`
- Source: `apps/api/src/auth/webauthn.ts`
- Source note: `PUT /v1/account/webauthn/label { credentialId, label }` (owner 25 Nov security-key report: "it should let me name it"): names one of the caller's own passkeys or security keys, by the credential ID the browser gave for it (base64url). The name is checked by `checkKeyName` (trimmed, 1 to 32 letters, digits, spaces and a little punctuation): 400 `key-name-invalid` `{ reason }` otherwise, `reason: 'taken'` when another of the account's keys has that name (`sameKeyName`: trimmed, case and width folded). Another account's credential, or one still is 404 `not-found`. Only the `label` column …

##### `POST /v1/account/webauthn/start`

- Auth: trader session (account owner only)
- Flags: confirm token, setup-only ok
- Errors: `400 bad-request`, `401 not-authenticated`, `403 confirm-invalid`, `403 confirm-required`, `403 method-not-allowed`, `409 security-key-limit`
- Source: `apps/api/src/auth/webauthn.ts`

#### /v1/chats

##### `GET /v1/chats`

- Auth: trader session (account owner only)
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/chat/routes.ts`
- Source note: `GET /v1/chats` → `{ chats: ChatSummary[] }`, the caller's chats, newest first.

##### `POST /v1/chats`

- Auth: trader session (account owner only)
- Flags: budget `chatOpen`
- Errors: `400 bad-request`, `404 not-found`, `409 own-offer`, `503 busy`
- Source: `apps/api/src/chat/routes.ts`
- Source note: `POST /v1/chats { offerId }` → 201 `{ chat, role }` (200 with the same chat when the caller already has an open one on the offer). The code comes from `newTradeCode`; the roles are fixed by the offer side (a 'sell' offer's poster is the seller, the taker the buyer).

##### `GET /v1/chats/:chat`

- Auth: trader session (account owner only)
- Errors: `404 not-found`, `410 chat-purged`
- Source: `apps/api/src/chat/routes.ts`
- Source note: `GET /v1/chats/:chat` → `ChatView`.

##### `GET /v1/chats/:chat/attestation`

- Auth: trader session (account owner only)
- Errors: `404 not-found`, `409 attestation-refused`, `410 chat-purged`
- Source: `apps/api/src/chat/routes.ts`
- Source note: `GET /v1/chats/:chat/attestation` → 200 `{ attestation, sig }`, 202 pending, 409 refused.

##### `GET /v1/chats/:chat/envelopes`

- Auth: trader session (account owner only)
- Errors: `400 bad-request`, `404 not-found`, `410 chat-purged`
- Source: `apps/api/src/chat/routes.ts`
- Source note: `GET /v1/chats/:chat/envelopes?after=<id>` → `{ envelopes: [{ id, senderRole, to, envelope, at }], more }`: the shared envelopes (`to` null) and the caller's own private lane (`to` = its role), never the other trader's lane.

##### `POST /v1/chats/:chat/envelopes`

- Auth: trader session (account owner only)
- Flags: budget `chatPost`
- Errors: `400 (dynamic)`, `400 bad-request`, `404 not-found`, `409 chat-not-ready`, `409 lane-closed`, `409 lane-not-open`, `409 no-lane`, `409 stale-seq`, `410 chat-purged`, `413 bad-request`
- Source: `apps/api/src/chat/routes.ts`
- Source note: `POST /v1/chats/:chat/envelopes` (an `Envelope`, at most 16 KiB, 413 above) → 201 `{ id }`. `checkChatEnvelope(body, channelFor(chat, 'chat'), sessionRole)`; the stored `sender_role` is the session's role (Revision 2026-10-28). A seq not above that sender's last is 409 `stale-seq`.

##### `POST /v1/chats/:chat/grant`

- Auth: trader session (account owner only)
- Errors: `400 bad-grant`, `404 not-found`, `409 grant-not-needed`, `410 chat-purged`
- Source: `apps/api/src/chat/routes.ts`
- Source note: `POST /v1/chats/:chat/grant` (build task 6): the counterparty's fallback grant to the moderator (chat/grants.ts); the chat view lists every grant and its acceptance (`grants`).

##### `POST /v1/chats/:chat/identity`

- Auth: trader session (account owner only)
- Errors: `400 bad-proof`, `400 bad-request`, `404 not-found`, `409 identity-conflict`, `409 identity-exists`, `410 chat-purged`
- Source: `apps/api/src/chat/routes.ts`
- Source note: `POST /v1/chats/:chat/identity { signPublic, boxPublic, proof }` → 201: one per role, the role from the session, the proof over `chatIdentityProofBytes` (P3-I21).

##### `GET /v1/chats/:chat/key`

- Auth: trader session (account owner only)
- Errors: `404 no-key`, `404 not-found`, `410 chat-purged`
- Source: `apps/api/src/chat/routes.ts`
- Source note: and the device then reads the stored one. `GET /v1/chats/:chat/key` → `{ record }`, or 404 `no-key`. Once a chat has a key record it takes only envelope v2 (`checkChatEnvelopeV2`); before, only v1. One exception (decision 16, lead call 18 Nov): the side an open dispute's moderator asked for an unblurred proof may post exactly ONE v1 envelope per request (the moderator-only `proof.unblurred`, which the shared chat key cannot carry). The API cannot see a v1 envelope's type or recipients (both are sealed), so it checks what it can: an open dispute of the chat's trade whose request names the …

##### `POST /v1/chats/:chat/key`

- Auth: trader session (account owner only)
- Errors: `400 bad-key-record`, `404 not-found`, `409 chat-not-ready`, `409 key-exists`, `410 chat-purged`
- Source: `apps/api/src/chat/routes.ts`
- Source note: `POST /v1/chats/:chat/key` (the creator's signed key record, design build task 4) → 201; once the chat is attested, by either trader for their own role (`by`), verified against the registered chat identities (400 `bad-key-record`). First writer wins: a second record is 409 `key-exists`

##### `GET /v1/chats/:chat/lane`

- Auth: trader session (account owner only)
- Errors: `404 no-lane`, `404 not-found`, `410 chat-purged`
- Source: `apps/api/src/chat/routes.ts`
- Source note: Private moderator lanes (private-mod-chat-2026-11-27): `GET /v1/chats/:chat/lane` → `{ record }`, the moderator-signed lane record for the caller's own role, or 404 `no-lane`. A keyed chat also takes envelope v3 (`checkChatEnvelopeV3`) with `from` = `to` = the caller's role: 400 `wrong-lane` for another lane; 409 `no-lane` before the lane is filed, `lane-closed` when the trade's latest dispute is closed (or there is none), `lane-not-open` until the moderator has written in that lane (D2). Seq is per lane; the live event goes to the caller only, and a lane message leaves `last_message_at` …

#### /v1/confirm

##### `POST /v1/confirm/pgp/finish`

- Auth: trader session; team members: any
- Flags: setup-only ok
- Errors: `400 bad-request`, `400 challenge-expired`, `401 code-invalid`, `401 not-authenticated`, `403 origin-refused`, `403 owner-only`
- Source: `apps/api/src/auth/pgp.ts`

##### `POST /v1/confirm/pgp/start`

- Auth: trader session; team members: any
- Flags: setup-only ok
- Errors: `400 bad-request`, `400 key-expired`, `400 key-revoked`, `401 not-authenticated`, `403 method-not-allowed`, `403 origin-refused`, `403 owner-only`, `403 terms-required`
- Source: `apps/api/src/auth/pgp.ts`
- Source note: (or `POST /v1/confirm/pgp/start { action }` / `.../finish { challengeId, code }` → `{ confirmToken }`).

##### `POST /v1/confirm/webauthn/finish`

- Auth: trader session; team members: any
- Flags: setup-only ok
- Errors: `400 bad-request`, `400 challenge-expired`, `401 not-authenticated`, `401 webauthn-failed`, `403 method-not-allowed`, `403 owner-only`
- Source: `apps/api/src/auth/webauthn.ts`
- Source note: `POST /v1/confirm/webauthn/finish { challengeId, response }` → `{ confirmToken }`

##### `POST /v1/confirm/webauthn/start`

- Auth: trader session; team members: any
- Flags: setup-only ok
- Errors: `400 bad-request`, `401 not-authenticated`, `403 method-not-allowed`, `403 owner-only`, `403 terms-required`
- Source: `apps/api/src/auth/webauthn.ts`
- Source note: `POST /v1/confirm/webauthn/start { action: { kind: 'fund-trade', tradeCode } }` → `{ challengeId, options }`,

#### /v1/currencies

##### `GET /v1/currencies`

- Auth: trader session ("inside": any trader session, team members too)
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/price/routes.ts`
- Source note: `GET /v1/currencies` (behind the front door, `requireInside`, as every marketplace read: which currencies have a price now is market data) → `{ currencies: { code, flag, available }[] }` (J-16; owner Q28, O-019; Q24, O-020): every currency the price feed knows, USD, EUR, GBP, CAD, AUD, JPY first and the rest A-Z, each with its flag; `available` is whether it has a market price right now, so a currency whose rate stops is kept (marked) and is available again on the next call after its rate is back. How the web shows an unavailable one is design's pick.

#### /v1/escrow-keys

##### `GET /v1/escrow-keys/reader`

- Auth: trader session; team members: trades-escrow-keys
- Errors: `404 not-found`
- Source: `apps/api/src/escrowSync/routes.ts`
- Source note: `GET /v1/escrow-keys/reader` → the caller's own reader `{ id, publicKey, unlocks: [{ id, method, ref, salt, envelope }] }`, or 404 `not-found` before one is registered.

##### `PUT /v1/escrow-keys/reader`

- Auth: trader session; team members: trades-escrow-keys
- Errors: `400 bad-request`, `400 unlock-method-not-allowed`
- Source: `apps/api/src/escrowSync/routes.ts`
- Source note: `PUT /v1/escrow-keys/reader { publicKey, unlocks }` → `{ id }`. Registers or replaces the caller's reader key and its unlock envelopes (1 to MAX_UNLOCKS). A new public key drops every wrap sealed to the old one (they would not open).

##### `GET /v1/escrow-keys/readers`

- Auth: trader session (account owner only)
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/escrowSync/routes.ts`
- Source note: `GET /v1/escrow-keys/readers` → the holder only: `{ readers: [{ id, memberId, memberName, publicKey }] }`, the holder's own reader and each live, assigned member's: whom to seal to.

##### `GET /v1/escrow-keys/reseal`

- Auth: trader session (account owner only)
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/escrowSync/routes.ts`
- Source note: `GET /v1/escrow-keys/reseal` → `{ codes }`: the holder only. The trades whose copy still has the content key a revoked member could open (migration 970); a PUT of each clears it.

##### `GET /v1/escrow-keys/trades`

- Auth: trader session; team members: trades-escrow-keys
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/escrowSync/routes.ts`
- Source note: `GET /v1/escrow-keys/trades` → `{ trades: [{ code, version, updatedAt }] }`: the copies sealed to the caller's reader.

##### `GET /v1/escrow-keys/trades/:code`

- Auth: trader session; team members: trades-escrow-keys
- Errors: `404 not-found`
- Source: `apps/api/src/escrowSync/routes.ts`
- Source note: `GET /v1/escrow-keys/trades/:code` → `{ code, version, ciphertext, wrapped, updatedAt }` with the caller's own wrap only; 404 `not-found` when none is sealed to the caller.

##### `PUT /v1/escrow-keys/trades/:code`

- Auth: trader session (account owner only)
- Errors: `400 bad-request`, `400 holder-wrap-missing`, `400 reader-not-assigned`, `404 not-found`, `409 stale-version`
- Source: `apps/api/src/escrowSync/routes.ts`
- Source note: `PUT /v1/escrow-keys/trades/:code { version, ciphertext, wraps: [{ readerId, wrapped }] }` → `{ version }`. The holder only. `version` must be above the stored one (409 `stale-version` `{ version }`). `wraps` must include the holder's own reader (400 `holder-wrap-missing`); any other reader must be an assigned member's (400 `reader-not-assigned`). Replaces every wrap.

##### `DELETE /v1/escrow-keys/trades/:code`

- Auth: trader session (account owner only)
- Errors: `404 not-found`
- Source: `apps/api/src/escrowSync/routes.ts`
- Source note: `DELETE /v1/escrow-keys/trades/:code` → 204 (also when there was none). The holder only.

##### `GET /v1/escrow-keys/unlock-methods`

- Auth: trader session; team members: trades-escrow-keys
- Errors: `401 not-authenticated`
- Source: `apps/api/src/escrowSync/routes.ts`
- Source note: `GET /v1/escrow-keys/unlock-methods` → `{ keys: [{ kind, label, credentialId }], pgp: [{ fingerprint, label, publicKey }] }`: the caller's own passkeys and security keys (the credential id, base64url, to ask the authenticator for its PRF output) and own PGP public keys (armored, to encrypt an unlock envelope to). The person's own login methods (a member's are their own login's); never an authenticator app (TOTP), which makes no key. Whether a passkey or security key supports PRF is not stored: the browser finds out when it asks (keySync.ts `no-prf`).

#### /v1/events

##### `GET /v1/events`

- Auth: trader session; team members: trades-see-active or trades-see-history
- Flags: SSE stream
- Errors: `401 not-authenticated`, `429 busy`
- Source: `apps/api/src/events/routes.ts`
- Source note: `GET /v1/events` (Task 19): Server-Sent Events for the session's own account only (P3-M9). `requireTrader` (full session, trader, not disabled, current Terms): recovery and held sessions are refused by it. Over the caps → 429 `busy`. Nothing about a stream is logged.

#### /v1/feedback

##### `POST /v1/feedback`

- Auth: trader session (account owner only)
- Errors: `400 bad-request`
- Source: `apps/api/src/feedback/mood.ts`
- Source note: `POST /v1/feedback { mood, note? }` → 202.

##### `POST /v1/feedback/form`

- Auth: trader session; team members: feedback-send
- Flags: setup-only ok
- Errors: `400 bad-request`, `429 slow-down`
- Source: `apps/api/src/feedback/form.ts`
- Source note: links to. `POST /v1/feedback/form { kind, text, anonymous, from? }` → 202.

#### /v1/login

##### `POST /v1/login/approval/:id/cancel`

- Auth: public (log in on a new device: gives up waiting)
- Errors: `404 not-found`
- Source: `apps/api/src/auth/approval.ts`
- Source note: `POST /v1/login/approval/:id/cancel`: the new device stops waiting (the request ends as expired).

##### `POST /v1/login/approval/:id/poll`

- Auth: public (log in on a new device: waits for the approval from a logged-in device (needs the secret approval id))
- Errors: `400 bad-request`, `401 not-authenticated`, `403 account-disabled`, `403 outside-login-hours`, `404 not-found`
- Source: `apps/api/src/auth/approval.ts`
- Source note: Task 16's routes. New device (no session): `POST /v1/login/approval/:id/poll` and `.../cancel`.

##### `POST /v1/login/backup`

- Auth: public (account recovery: recovery code login)
- Flags: throttle, budget `start`
- Errors: `400 bad-request`, `401 credentials-invalid`, `401 not-authenticated`, `403 account-disabled`, `403 method-not-allowed`, `403 outside-login-hours`, `429 locked`, `429 slow-down`
- Source: `apps/api/src/auth/recovery.ts`
- Source note: `POST /v1/login/backup { loginName, kind: 'recovery-code', code, deviceLabel }`. `kind: 'totp'` is 403 `method-not-allowed` and any other `kind` 400 `bad-request`, before any lookup. Unknown login names, accounts of other kinds (R2) and accounts without recovery codes take the same path and fail the same way: 401 `credentials-invalid`. A disabled account is named only after a correct code, and its code stays unused.

##### `POST /v1/login/pgp/finish`

- Auth: public (log in)
- Flags: budget `start`
- Errors: `400 (dynamic)`, `400 bad-request`, `400 challenge-expired`, `401 code-invalid`, `401 not-authenticated`, `403 account-disabled`, `403 method-not-allowed`, `403 origin-refused`, `403 outside-login-hours`, `409 key-in-use`, `409 key-unavailable`, `429 slow-down`
- Source: `apps/api/src/auth/pgp.ts`

##### `POST /v1/login/pgp/start`

- Auth: public (log in)
- Flags: budget `start`
- Errors: `400 (dynamic)`, `400 bad-request`, `400 key-expired`, `400 key-unreadable`, `403 origin-refused`, `429 slow-down`
- Source: `apps/api/src/auth/pgp.ts`

##### `POST /v1/login/totp`

- Auth: public (log in (a trader: the private login name plus the authenticator code, owner 27 Nov 2026))
- Flags: throttle, budget `start`
- Errors: `400 bad-request`, `400 challenge-expired`, `401 credentials-invalid`, `401 not-authenticated`, `403 account-disabled`, `403 method-not-allowed`, `403 outside-login-hours`, `429 locked`, `429 slow-down`
- Source: `apps/api/src/auth/totp.ts`
- Source note: `POST /v1/login/totp { loginName, code, deviceLabel }` (owner, 27 Nov 2026): the private login name plus the authenticator app's current code. Every miss is the same 401 `credentials-invalid`, whichever was wrong: an unknown name, an account of another kind (staff, members and the owner hold no authenticator app), an account without one, or a wrong code (the same lookup and the same code check against a throwaway secret, `dummyTotpCheck`). Guessing is slowed by the account's `totp` throttle key (an unknown name by its name tag), checked before the code: 429 `slow-down` or `locked` with …

##### `POST /v1/login/webauthn/finish`

- Auth: public (log in)
- Flags: budget `start`
- Errors: `400 bad-request`, `400 challenge-expired`, `401 not-authenticated`, `401 webauthn-failed`, `403 account-disabled`, `403 method-not-allowed`, `403 outside-login-hours`, `429 slow-down`
- Source: `apps/api/src/auth/webauthn.ts`

##### `POST /v1/login/webauthn/start`

- Auth: public (log in)
- Flags: budget `start`
- Errors: `400 bad-request`, `403 method-not-allowed`
- Source: `apps/api/src/auth/webauthn.ts`

#### /v1/logout

##### `POST /v1/logout`

- Auth: public (ends whatever session the cookie names; no data back)
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/auth/sessions.ts`
- Source note: `POST /v1/logout`: revokes the session the cookie names, whatever its state (live, recovery, stale Terms, expired, disabled account), and always clears the cookie. Never 401: a browser holding a dead cookie can still get rid of it.

#### /v1/method-suggestions

##### `POST /v1/method-suggestions`

- Auth: trader session (account owner only)
- Flags: budget `suggest`
- Errors: `400 bad-request`
- Source: `apps/api/src/methods/routes.ts`
- Source note: `POST /v1/method-suggestions` (Plan 3 Task 3): rows carry no account, so one budget for everyone.

#### /v1/methods

##### `GET /v1/methods`

- Auth: trader session ("inside": any trader session, team members too)
- Errors: `400 bad-request`
- Source: `apps/api/src/methods/routes.ts`
- Source note: The signed-in trader asking (null only for callers other than `GET /v1/methods`). Offers between them and someone either of them blocked are not counted, nor their rates (Task 37 review I1).

#### /v1/news

##### `GET /v1/news`

- Auth: trader session ("inside": any trader session, team members too)
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/news/routes.ts`
- Source note: Plan 4 Task 28: `GET /v1/news` → `{ items, serverNow }`. Behind the front door (`requireInside`, owner 8 Nov 2026; it was open to logged-out visitors before), newest

#### /v1/nudges

##### `POST /v1/nudges`

- Auth: trader session (account owner only)
- Errors: `400 bad-request`, `403 no-shared-context`, `429 too-soon`
- Source: `apps/api/src/nudge/routes.ts`
- Source note: `POST /v1/nudges { to, context }`. The sender's own refusals are distinct: 403 `no-shared-context` (also for an unknown name or yourself) and 429 `too-soon`. Everything about the recipient (a block either way outside an open trade (Task 37 review M6, N1), nudges off, quiet hours, 3 already this hour, disabled) is decided after the same queries in the same order and answers the same 202 as a delivered nudge, so the sender learns nothing about the recipient's settings or blocks.

#### /v1/offers

##### `GET /v1/offers`

- Auth: trader session ("inside": any trader session, team members too)
- Errors: `400 bad-request`
- Source: `apps/api/src/offers/routes.ts`
- Source note: `GET /v1/offers?side&method&currency[&amount][&sort=best|online|trades]` (no session, P3-M9) → `OfferCard[]`.

##### `POST /v1/offers`

- Auth: trader session; team members: offers-post
- Errors: `400 bad-request`, `401 not-authenticated`, `401 outside-login-hours`, `403 (dynamic)`, `403 not-vendor`, `403 outside-trade-band`, `409 (dynamic)`, `409 below-min-trade`, `409 launch-cap`, `409 method-unavailable`, `409 price-unavailable`, `409 too-many-offers`, `409 trade-ban`
- Source: `apps/api/src/offers/routes.ts`
- Source note: `POST /v1/offers` (`requireTrader`) → 201 `{ id }`. Only a vendor account posts or turns on offers (owner 2 Nov 2026; 403 `not-vendor`, routes/accountType.ts).

##### `GET /v1/offers/:id`

- Auth: trader session ("inside": any trader session, team members too)
- Errors: `400 bad-request`, `404 not-found`
- Source: `apps/api/src/offers/routes.ts`
- Source note: `GET /v1/offers/:id[?currency][&method][&amount]` (no session) → `OfferDetail`; a paused offer only to its poster.

##### `PATCH /v1/offers/:id`

- Auth: trader session; team members: offers-pause or offers-delete
- Errors: `400 bad-request`, `401 not-authenticated`, `401 outside-login-hours`, `403 (dynamic)`, `403 not-vendor`, `403 outside-trade-band`, `403 terms-required`, `403 wrong-party`, `404 not-found`, `409 (dynamic)`, `409 below-min-trade`, `409 launch-cap`, `409 method-unavailable`, `409 price-unavailable`, `409 too-many-offers`, `409 trade-ban`
- Source: `apps/api/src/offers/routes.ts`
- Source note: `PATCH /v1/offers/:id { status }` (the poster only) → `{ id, status }`.

##### `POST /v1/offers/:id/take`

- Auth: trader session; team members: trades-take or trades-accept
- Errors: `400 bad-request`, `401 not-authenticated`, `401 outside-login-hours`, `403 (dynamic)`, `403 outside-trade-band`, `404 not-found`, `409 account-limit`, `409 ad-busy`, `409 already-waiting`, `409 below-min-trade`, `409 fee-owed-changed`, `409 launch-cap`, `409 lien`, `409 lien-recovery-changed`, `409 method-unavailable`, `409 no-wallet`, `409 not-enough-trades`, `409 offer-busy`, `409 out-of-range`, `409 own-offer`, `409 price-changed`, `409 price-unavailable`, `409 review-pending`, `409 starter-limit`, `409 trade-ban`, `409 trading-hold`, `409 trading-paused`, `409 wallet-not-ready`
- Source: `apps/api/src/trades/take.ts`
- Source note: `POST /v1/offers/:id/take { amountAtomic, walletId, centsPerXmr, fiatCents, methodId, currency }` (`requireTrader`) → `{ code, centsPerXmr, fiatCents, maxFiatCents }` (`maxFiatCents`: the trade's growth ceiling, `growthCeiling`, the band's maximum clamped to the launch cap). The amount, the rates and the totals are decimal strings, the rates and totals in `currency`. Flexible offers (J-16, from claude2's Task 34): `currency` is one of the offer's currencies and `methodId` one of its methods offered in that currency (400 otherwise; owner: the buyer picks one, locked in). The band is chosen by …

#### /v1/pgp

##### `GET /v1/pgp/signing-key`

- Auth: public (X2F's own public signing key, to check the signed sign-up and login challenges)
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/auth/pgp.ts`
- Source note: Every PGP route: `GET /v1/pgp/signing-key`, register, login (mounted at `/v1/login/pgp` for `TRADER_LOGIN_KINDS`: never staff, owner 2026-11-03), confirm, and adding a key to the account.

#### /v1/price

##### `GET /v1/price`

- Auth: trader session ("inside": any trader session, team members too)
- Errors: `400 bad-request`, `503 price-unavailable`
- Source: `apps/api/src/price/routes.ts`
- Source note: `GET /v1/price?currency=EUR` (behind the front door, `requireInside`; open before 8 Nov 2026, P3-M9) → `{ currency, centsPerXmr, exponent, at, usdCentsPerXmr }`: the market price in the currency's minor units (the XMR/USD median times the USD→X rate in use, spec 11.6) with its ISO 4217 exponent (Revision 2026-10-20), the time of the median's oldest quote, and the same XMR's US-dollar value in cents. 503 `price-unavailable` when that currency's market prices are paused (Review Focus 5). An unknown currency is 400.

#### /v1/register

##### `POST /v1/register/name-check`

- Auth: public (create an account: the live "is available" tick for the login name (rate limited per device and site wide, auth/nameCheck.ts); answers { available } only)
- Flags: throttle, budget `nameCheckDeviceShed`, budget `nameCheckShed`
- Errors: `? (dynamic)`, `400 bad-request`, `400 login-name-invalid`
- Source: `apps/api/src/auth/nameCheck.ts`
- Source note: `POST /v1/register/name-check { loginName }` → `{ available }` (design real-app review item 6, board SetupUsername: "juniper.oak is available"). The sign-up's live tick for the one private username (the login name; the public Trade Tag has its own step and is checked at register).

##### `POST /v1/register/pgp/finish`

- Auth: public (create an account (PGP))
- Flags: budget `register`
- Errors: `400 bad-request`, `400 challenge-expired`, `400 names-same`, `400 signature-invalid`, `400 signature-required`, `400 signature-too-large`, `400 terms-not-accepted`, `401 code-invalid`, `401 not-authenticated`, `403 account-disabled`, `403 origin-refused`, `403 outside-login-hours`, `409 key-in-use`, `409 key-unavailable`, `409 names-unavailable`
- Source: `apps/api/src/auth/pgp.ts`

##### `POST /v1/register/pgp/start`

- Auth: public (create an account (PGP))
- Flags: budget `start`
- Errors: `400 (dynamic)`, `400 bad-request`, `400 key-expired`, `400 login-name-invalid`, `400 names-same`, `400 trade-tag-invalid`, `400 trade-tag-reserved`, `403 origin-refused`, `409 names-unavailable`, `409 trade-tag-taken`
- Source: `apps/api/src/auth/pgp.ts`

##### `POST /v1/register/webauthn/finish`

- Auth: public (create an account (passkey or security key))
- Flags: budget `register`
- Errors: `400 bad-request`, `400 challenge-expired`, `400 names-same`, `400 signature-invalid`, `400 signature-required`, `400 signature-too-large`, `400 terms-not-accepted`, `401 not-authenticated`, `401 webauthn-failed`, `403 account-disabled`, `403 method-not-allowed`, `403 outside-login-hours`, `409 names-unavailable`, `409 passkey-is-security-key`, `409 security-key-limit`
- Source: `apps/api/src/auth/webauthn.ts`

##### `POST /v1/register/webauthn/start`

- Auth: public (create an account (passkey or security key))
- Flags: budget `start`
- Errors: `400 bad-request`, `400 login-name-invalid`, `400 names-same`, `400 trade-tag-invalid`, `400 trade-tag-reserved`, `403 method-not-allowed`, `409 names-unavailable`, `409 trade-tag-taken`
- Source: `apps/api/src/auth/webauthn.ts`

#### /v1/reviews

##### `POST /v1/reviews/:id/dispute`

- Auth: trader session (account owner only)
- Errors: `400 bad-request`, `404 not-found`, `409 not-disputable`, `409 review-disputed`
- Source: `apps/api/src/reviews/routes.ts`
- Source note: `POST /v1/reviews/:id/dispute` (Task 19) body `{ reason }` (1 to 1000 characters, required; no reason list for now, Revision 2026-10-29b) → 201 with no body. Only the review's subject; anyone else, and an unknown id, get the same 404. 409 `not-disputable` (removed, or on hold by an appeal), 409 `review-disputed` (already disputed: one dispute per review, lead default). The review shows "Under review" at once. Logged as `review.disputed` with the dispute id only, never the reason.

##### `GET /v1/reviews/pending`

- Auth: trader session (account owner only)
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/reviews/routes.ts`
- Source note: `GET /v1/reviews/pending` (trader) → `{ trades: { code, counterparty, reviewableSince }[] }`: the trades this trader must rate or skip before their next trade (the gate, gate.ts). `counterparty` is the other trader's public Trade Tag.

#### /v1/site

##### `GET /v1/site`

- Auth: public (outside the door: only whether the site is in maintenance (and its kind); the banner and trading pause need a session)
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/site/routes.ts`
- Source note: `GET /v1/site`: `{ banner, tradingPaused, maintenance, plannedMaintenance, communityLinks, minTradeAtomic }` for a session that passes `requireInside`, `{ maintenance: { kind } | null, plannedMaintenance }` for anyone else (the front door; lead default, owner p11-120: the announced plan is shown to everyone). It answers during maintenance (`MAINTENANCE_OPEN`). Never cached. The session check never touches the session (the shell polls it).

#### /v1/team

##### `GET /v1/team`

- Auth: trader session (account owner only)
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/routes/team.ts`
- Source note: `GET /v1/team` → `{ members, max }`.

##### `GET /v1/team/audit`

- Auth: trader session (account owner only)
- Flags: paged
- Errors: `400 bad-request`
- Source: `apps/api/src/routes/team.ts`
- Source note: `GET /v1/team/audit?from&to&member&trade` → the audit log, newest first (`trade`: one trade's team activity, e.g. a member's release, owner question trades-release).

##### `POST /v1/team/invite`

- Auth: public (team member sign-up: opens an invite by its secret code (shows only what that invite says))
- Flags: budget `start`
- Errors: `400 bad-request`, `404 not-found`
- Source: `apps/api/src/routes/team.ts`
- Source note: `POST /v1/team/invite { invite }` → `{ tradeTag, roles, expiresAt }` (404 for a wrong, used or expired code). It never names the team account: the vendor is named only inside the door (review 2026-11-08 F3).

##### `POST /v1/team/invites`

- Auth: trader session (account owner only)
- Flags: confirm token
- Errors: `400 bad-request`, `400 trade-tag-invalid`, `400 trade-tag-reserved`, `401 not-authenticated`, `403 confirm-invalid`, `403 confirm-required`, `403 not-vendor`, `409 too-many-members`, `409 trade-tag-taken`
- Source: `apps/api/src/routes/team.ts`
- Source note: `POST /v1/team/invites { tradeTag, abilities, confirmToken }` (confirm `team-invite-abilities`, bound to the name and the boxes) → 201 `{ id, invite, expiresAt }`: `invite` is the one-time code, shown once. The old body `{ tradeTag, roles }` (confirm `team-invite`) still works: each role ticks the boxes it allowed (`ROLE_ABILITIES`). Owner p11-21 (S-104, 9 Nov 2026): from a username-and-password session the invite still goes out (201 with the code), with no boxes; the boxes are staged as that session's draft and the answer also carries `{ status: 'staged', changeId }`: they apply 24 h after …

##### `POST /v1/team/join/finish`

- Auth: public (team member sign-up (needs the secret invite code))
- Flags: budget `register`
- Errors: `400 bad-request`, `400 challenge-expired`, `400 names-same`, `400 signature-invalid`, `400 signature-required`, `400 signature-too-large`, `400 terms-not-accepted`, `401 code-invalid`, `401 not-authenticated`, `403 origin-refused`, `404 not-found`, `409 key-in-use`, `409 key-unavailable`, `409 names-unavailable`
- Source: `apps/api/src/routes/team.ts`
- Source note: `POST /v1/team/join/finish { challengeId, code, termsSignature }` → `{ setupId, needs, setupUntil }`: the member's login exists with that key and the invite is used up; no session yet.

##### `POST /v1/team/join/second/pgp/finish`

- Auth: public (team member sign-up, second login method)
- Flags: budget `register`
- Errors: `400 bad-request`, `400 challenge-expired`, `401 code-invalid`, `401 not-authenticated`, `403 account-disabled`, `403 origin-refused`, `403 outside-login-hours`, `404 not-found`, `409 key-in-use`, `409 key-unavailable`
- Source: `apps/api/src/routes/team.ts`

##### `POST /v1/team/join/second/pgp/start`

- Auth: public (team member sign-up, second login method)
- Flags: budget `start`
- Errors: `400 (dynamic)`, `400 bad-request`, `400 challenge-expired`, `400 key-expired`, `403 origin-refused`
- Source: `apps/api/src/routes/team.ts`
- Source note: `POST /v1/team/join/second/pgp/start { setupId, publicKey }` and `.../finish { setupId, challengeId, code, deviceLabel }` → 201 `{ status: 'ok' }` and the member's first session.

##### `POST /v1/team/join/second/webauthn/finish`

- Auth: public (team member sign-up, second login method)
- Flags: budget `register`
- Errors: `400 bad-request`, `400 challenge-expired`, `401 not-authenticated`, `401 webauthn-failed`, `403 account-disabled`, `403 method-not-allowed`, `403 outside-login-hours`, `404 not-found`, `409 passkey-is-security-key`, `409 security-key-limit`
- Source: `apps/api/src/routes/team.ts`

##### `POST /v1/team/join/second/webauthn/start`

- Auth: public (team member sign-up, second login method)
- Flags: budget `start`
- Errors: `400 bad-request`, `400 challenge-expired`, `401 not-authenticated`, `403 method-not-allowed`
- Source: `apps/api/src/routes/team.ts`
- Source note: `POST /v1/team/join/second/webauthn/start { setupId, kind }` and `.../finish { setupId, challengeId, response, deviceLabel, label? }`, or

##### `POST /v1/team/join/start`

- Auth: public (team member sign-up (needs the secret invite code))
- Flags: budget `start`
- Errors: `400 (dynamic)`, `400 bad-request`, `400 key-expired`, `400 login-name-invalid`, `400 terms-not-accepted`, `403 origin-refused`, `404 not-found`, `409 names-unavailable`
- Source: `apps/api/src/routes/team.ts`
- Source note: `POST /v1/team/join/start { invite, loginName, publicKey, acceptedTerms }` → a PGP challenge to the key; 400 `terms-not-accepted` `{ version }` unless `acceptedTerms` is the current version (the member signs the Terms themselves, review 2026-11-08 F1).

##### `GET /v1/team/log`

- Auth: trader session (account owner only)
- Flags: paged
- Errors: `400 bad-request`
- Source: `apps/api/src/routes/teamAudit.ts`
- Source note: `GET /v1/team/log?from&to&member&category&action&trade&before&limit` → `{ entries, next }`, newest first. `member`, `category` and `action` take a comma-separated list. `trade` is a trade code (matched by its kept commitment, so it still finds a deleted trade's rows if the reader has the code). `before` is the previous page's `next`. Account owner only (owner's choice, 26 Nov 2026): no member reads the log, whatever boxes they hold.

##### `GET /v1/team/log/export`

- Auth: trader session (account owner only)
- Flags: budget `teamLogExport`
- Errors: `400 bad-request`
- Source: `apps/api/src/routes/teamAudit.ts`
- Source note: `GET /v1/team/log/export?format=json|csv&...filters` (account owner) → a download of every matching row, oldest first, each with the exact `line` its hash covers, and the chain check.

##### `GET /v1/team/log/integrity`

- Auth: trader session (account owner only)
- Flags: budget `teamLogIntegrity`
- Errors: `400 bad-request`
- Source: `apps/api/src/routes/teamAudit.ts`
- Source note: `GET /v1/team/log/integrity?id&hash` (account owner) → the chain check: `{ ok, entries, brokenAt, head }`, and with a kept fingerprint (`id` and `hash`) whether it still matches.

##### `GET /v1/team/log/summary`

- Auth: trader session (account owner only)
- Errors: `400 bad-request`
- Source: `apps/api/src/routes/teamAudit.ts`
- Source note: `GET /v1/team/log/summary?days` (account owner) → `{ since, members }`: per member, their work, logins, refused attempts and changes made to them in the last `days` (1..365, default 30).

##### `GET /v1/team/me`

- Auth: trader session; team members: any
- Errors: `401 not-authenticated`, `403 forbidden`
- Source: `apps/api/src/routes/team.ts`
- Source note: `GET /v1/team/me` (a member only; the account owner gets 403 `forbidden`) → the member's own access, read only: `{ name, chatLabel, lead: { tradeTag }, preset, groups, limits?, serverNow }`, `groups` the boxes they hold in the catalogue's words and `limits` their band and hours with `insideNow` and `workingUntil` (team/access.ts).

##### `PATCH /v1/team/members/:id`

- Auth: trader session (account owner only)
- Flags: confirm token
- Errors: `400 bad-request`, `401 not-authenticated`, `403 confirm-invalid`, `403 confirm-required`, `403 not-vendor`, `404 not-found`
- Source: `apps/api/src/routes/team.ts`
- Source note: `PATCH /v1/team/members/:id { abilities, confirmToken }` (confirm `team-abilities`) → the member; the old `{ roles }` (confirm `team-roles`) still works. A box the owner's hard rules keep owner-only, an always-on one or an unknown id is 400 `bad-request` (team/abilities.ts). From a username-and-password session either shape is staged as the same boxes (`team-abilities`).

##### `DELETE /v1/team/members/:id`

- Auth: trader session (account owner only)
- Flags: confirm token
- Errors: `401 not-authenticated`, `403 confirm-invalid`, `403 confirm-required`, `403 not-vendor`, `404 not-found`
- Source: `apps/api/src/routes/team.ts`
- Source note: `DELETE /v1/team/members/:id { confirmToken }` (confirm `team-remove`) → 204; the member's sessions end at once.

##### `PUT /v1/team/members/:id/limits`

- Auth: trader session (account owner only)
- Flags: confirm token
- Errors: `400 bad-request`, `401 not-authenticated`, `403 confirm-invalid`, `403 confirm-required`, `403 not-vendor`, `404 not-found`
- Source: `apps/api/src/routes/team.ts`
- Source note: `PUT /v1/team/members/:id/limits { band, hours, confirmToken }` (confirm `team-limits`, J-20) → the member: `band` null (no band) or `{ minAtomic, maxAtomic }` (XMR atomic units), `hours` "any" or `{ days, start, end, tz }` (team/limits.ts). Staged (202) from a username-and-password session, as a boxes change.

##### `GET /v1/team/members/:id/sessions`

- Auth: trader session (account owner only)
- Errors: `404 not-found`
- Source: `apps/api/src/routes/team.ts`
- Source note: `GET /v1/team/members/:id/sessions` → `{ sessions }`: the member's signed-in sessions (device,

##### `DELETE /v1/team/members/:id/sessions`

- Auth: trader session (account owner only)
- Errors: `401 not-authenticated`, `404 not-found`
- Source: `apps/api/src/routes/team.ts`
- Source note: → 204 ends one; `DELETE /v1/team/members/:id/sessions` → `{ ended }` ends every one of theirs. 404 for a member of another account or removed, and for a session not that member's (team/memberSessions.ts). No confirm: an

##### `DELETE /v1/team/members/:id/sessions/:sessionId`

- Auth: trader session (account owner only)
- Errors: `401 not-authenticated`, `404 not-found`
- Source: `apps/api/src/routes/team.ts`
- Source note: signed in at, last seen), most recently seen first. `DELETE /v1/team/members/:id/sessions/:sessionId`

##### `GET /v1/team/permissions`

- Auth: trader session; team members: any
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/routes/team.ts`
- Source note: `GET /v1/team/permissions` (the owner and every member) → the abilities catalogue: groups, each box with its risk, availability, ruling and presets, the presets, and the hard rules.

#### /v1/terms

##### `GET /v1/terms`

- Auth: public (the Terms and Privacy text and version, read before agreeing at sign-up)
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/routes/account.ts`
- Source note: `GET /staff/v1/terms` → `{ version }`: the Terms version to accept (the trader API's `GET /v1/terms`);

#### /v1/tickets

##### `GET /v1/tickets`

- Auth: trader session; team members: support-see
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/tickets/traderRoutes.ts`
- Source note: `GET /v1/tickets` → `{ items: { id, category, status, tradeCode, createdAt, updatedAt, lastFrom }[] }`, last activity first.

##### `POST /v1/tickets`

- Auth: trader session; team members: support-open
- Errors: `400 bad-request`, `401 not-authenticated`, `401 outside-login-hours`, `403 (dynamic)`, `403 outside-trade-band`, `404 not-found`, `409 too-many-tickets`, `429 slow-down`
- Source: `apps/api/src/tickets/traderRoutes.ts`
- Source note: `POST /v1/tickets { category, body, tradeCode? }` → 201 `{ id }`. `category` one of TICKET_CATEGORIES (else 400); `tradeCode` optional, one of the caller's own trades (any spelling normalizeTradeCode takes; 404 `not-found` for a code that is not theirs or does not exist).

##### `GET /v1/tickets/:id`

- Auth: trader session; team members: support-see
- Errors: `404 not-found`
- Source: `apps/api/src/tickets/traderRoutes.ts`
- Source note: `GET /v1/tickets/:id` → the thread: `{ id, category, status, tradeCode, createdAt, updatedAt, messages: { from, by, body, at }[] }`. A staff message never says which staff member wrote it; `by` is the team member who wrote a trader line (left out: the account owner, or a member since removed).

##### `POST /v1/tickets/:id/close`

- Auth: trader session; team members: support-open
- Errors: `401 not-authenticated`, `401 outside-login-hours`, `403 (dynamic)`, `403 outside-trade-band`, `404 not-found`
- Source: `apps/api/src/tickets/traderRoutes.ts`
- Source note: `POST /v1/tickets/:id/close` → the thread, `closed` (closing a closed ticket answers it as is).

##### `POST /v1/tickets/:id/messages`

- Auth: trader session; team members: support-open
- Errors: `400 bad-request`, `401 not-authenticated`, `401 outside-login-hours`, `403 (dynamic)`, `403 forbidden`, `403 outside-trade-band`, `404 not-found`, `409 ticket-closed`, `429 slow-down`
- Source: `apps/api/src/tickets/traderRoutes.ts`
- Source note: `POST /v1/tickets/:id/messages { body }` → the thread; the ticket is `open` again (waiting for staff). 409 `ticket-closed` on a closed ticket (the trader opens a new one).

##### `POST /v1/tickets/compromised`

- Auth: public ("My account has been compromised": locks the named trader account at once (FULL LOCKOUT); answers the same for every name)
- Flags: throttle, budget `compromised`
- Errors: `400 bad-request`, `404 not-found`, `409 trade-held`, `409 wrong-state`, `429 slow-down`
- Source: `apps/api/src/tickets/compromisedRoutes.ts`
- Source note: `POST /v1/tickets/compromised { loginName, methodsLeft, comment? }` → 202 `{ number, moderatorUrl }`, whatever the name matched. The login name is looked up by its keyed tags only (never stored, never logged); the report keeps the account it matched (a trader or a team member's login), or none. A matched account is locked at once: FULL LOCKOUT. `methodsLeft`: the kinds of login method the sender says are still theirs (COMPROMISED_METHODS, none at all allowed: "None of these"), never a secret. `comment` (optional, up to TICKET_BODY_MAX) is the report's first message, sealed.

#### /v1/traders

##### `GET /v1/traders/:name`

- Auth: trader session ("inside": any trader session, team members too)
- Errors: `404 not-found`
- Source: `apps/api/src/reputation/profile.ts`
- Source note: `GET /v1/traders/:name` → `TraderProfile`; 404 `not-found` for an unknown name or a block.

##### `GET /v1/traders/:name/record`

- Auth: trader session ("inside": any trader session, team members too)
- Errors: `404 not-found`
- Source: `apps/api/src/reputation/record.ts`
- Source note: `GET /v1/traders/:name/record` (behind the front door) → `{ text }` only while the record is public; an unknown name, a private record and a trader who blocked the viewer get the same 404. The public copy NEVER lists fingerprints (P5-A35).

#### /v1/trades

##### `GET /v1/trades`

- Auth: trader session; team members: trades-see-active or trades-see-history
- Flags: paged
- Errors: `400 bad-request`, `403 forbidden`
- Source: `apps/api/src/trades/list.ts`
- Source note: `GET /v1/trades?status=open|completed&cursor&limit` (lead job, register D-005: the completed-trades list the appeal button sits on). The caller's account's own trades as buyer or seller, newest taken first (ties by code), `limit` a page (default 20, at most 100). Completed is every trade that has closed (`closed_at` set: released, refunded, cancelled, a lapse with nothing sent); open is the rest, a dispute included. Without `status`, every part the session may read.

##### `GET /v1/trades/:code`

- Auth: trader session; team members: trades-see-active or trades-see-history
- Errors: `403 (dynamic)`, `404 not-found`
- Source: `apps/api/src/trades/routes.ts`
- Source note: `GET /v1/trades/:code` and `POST /v1/trades/:code/events` (Task 6). Trader sessions only, and participants only: anyone else gets the same 404 as for an unknown code.

##### `GET /v1/trades/:code/after-refund-statement`

- Auth: trader session; team members: trades-see-active or trades-see-history
- Errors: `403 (dynamic)`, `404 not-found`
- Source: `apps/api/src/trades/identity.ts`

##### `POST /v1/trades/:code/appeal`

- Auth: trader session; team members: disputes-appeal
- Errors: `400 bad-request`, `401 not-authenticated`, `401 outside-login-hours`, `403 (dynamic)`, `403 outside-trade-band`, `404 not-found`, `409 lien-recovery-in-flight`, `409 too-late`, `409 wrong-state`
- Source: `apps/api/src/disputes/routes.ts`

##### `GET /v1/trades/:code/attestation`

- Auth: trader session; team members: trades-see-active or trades-see-history
- Errors: `403 (dynamic)`, `404 not-found`, `409 attestation-refused`, `409 trade-closed`
- Source: `apps/api/src/trades/identity.ts`

##### `GET /v1/trades/:code/blur-checks`

- Auth: trader session; team members: trades-see-active or trades-see-history
- Errors: `400 bad-request`, `403 (dynamic)`, `404 not-found`
- Source: `apps/api/src/proof/blurCheck.ts`
- Source note: `GET /v1/trades/:code/blur-checks` (participant) → `{ checks: { proofId, role }[] }`, the caller's unanswered asks, role `uploader` or `receiver`.

##### `POST /v1/trades/:code/blur-checks/:proofId`

- Auth: trader session; team members: trades-see-active or trades-see-history
- Errors: `400 (dynamic)`, `400 bad-request`, `403 (dynamic)`, `404 not-found`
- Source: `apps/api/src/proof/blurCheck.ts`
- Source note: `POST /v1/trades/:code/blur-checks/:proofId { correct, comment? }` (participant) → 204; 404 when the caller has no such ask (never asked, or already answered); 400 with the @x2f/proof `BlurCheckError` code.

##### `POST /v1/trades/:code/chat`

- Auth: trader session (account owner only)
- Errors: `404 not-found`, `409 chat-unavailable`, `409 trade-closed`
- Source: `apps/api/src/chat/routes.ts`
- Source note: `POST /v1/trades/:code/chat` → `{ chat, role }`: the trade's chat for its buyer or seller. The chat a take linked, else the pair's open pre-trade chat on the offer (linked now: "a take reuses the chat"), else a new one linked to the trade. 404 for anyone else; 409 `chat-unavailable` when the trade's offer is not in the offers table; 409 `trade-closed` when a new one would be made for a trade in a terminal state (released, refunded, cancelled, lapsed: lead call 20 Nov). A chat the trade already has keeps opening after it closes.

##### `GET /v1/trades/:code/confirmations`

- Auth: trader session; team members: trades-see-active or trades-see-history
- Errors: `401 not-authenticated`, `401 outside-login-hours`, `403 (dynamic)`, `403 outside-trade-band`, `404 not-found`, `409 trade-held`, `409 wrong-state`
- Source: `apps/api/src/trades/routes.ts`
- Source note: `GET /v1/trades/:code/confirmations` (Task 24): the released screen's live confirmations of the trade's settlement tx, read from X2F's own node (spec 2.2 step 10). Task 6's rules: a trader session, participants only, and anyone else the same 404 as an unknown code. Only this trade's own `tx_hash` is ever looked up (nothing in the request names a tx). Before the trade has settled (no tx yet) → 409 `wrong-state`. The buyer of a release also gets their own payout address ending; nobody gets an address, an amount or the tx hash.

##### `GET /v1/trades/:code/dispute`

- Auth: trader session; team members: disputes-answer
- Errors: `403 (dynamic)`, `404 not-found`
- Source: `apps/api/src/disputes/routes.ts`
- Source note: What `GET /v1/trades/:code/dispute` returns. Names are public Trade Tags; no address is ever whole.

##### `POST /v1/trades/:code/dispute`

- Auth: trader session (account owner only)
- Errors: `400 bad-grant`, `400 bad-request`, `400 grant-required`, `401 not-authenticated`, `401 outside-login-hours`, `403 (dynamic)`, `403 outside-trade-band`, `404 not-found`, `409 dispute-exists`, `409 trade-held`, `409 wrong-state`
- Source: `apps/api/src/disputes/routes.ts`
- Source note: With the dispute (`POST /v1/trades/:code/dispute`, `grant`): required once the trade's chat has a key record (400 `grant-required`), refused when it has none (400 `bad-request`), stored in the same transaction as the dispute.

##### `GET /v1/trades/:code/escrow-backup`

- Auth: trader session (account owner only)
- Errors: `404 not-found`
- Source: `apps/api/src/trades/backupRoutes.ts`
- Source note: `GET /v1/trades/:code/escrow-backup`: the caller's own side's latest, 204 while there is none.

##### `PUT /v1/trades/:code/escrow-backup`

- Auth: trader session (account owner only)
- Errors: `400 bad-request`, `404 not-found`, `409 backup-version-stale`, `413 backup-too-large`
- Source: `apps/api/src/trades/backupRoutes.ts`
- Source note: `PUT /v1/trades/:code/escrow-backup { armored, version }`: participants only, the side from the session (never the body); the ciphertext at most 64 KiB (413 `backup-too-large`); `version` strictly greater than the stored one, else 409 `backup-version-stale`.

##### `POST /v1/trades/:code/events`

- Auth: trader session; team members: trades-mark-paid or trades-extend or trades-cancel-no-show or trades-cancel or trades-confirm-cancel or trades-release or trades-fund or trades-see-active or trades-see-history
- Flags: confirm token
- Errors: `400 bad-request`, `400 event-not-allowed`, `401 not-authenticated`, `401 outside-login-hours`, `403 (dynamic)`, `403 confirm-invalid`, `403 confirm-required`, `403 member-cannot-sign`, `403 method-not-allowed`, `403 outside-trade-band`, `404 not-found`, `409 (dynamic)`, `409 trade-held`, `409 wrong-state`
- Source: `apps/api/src/trades/routes.ts`
- Source note: `GET /v1/trades/:code` and `POST /v1/trades/:code/events` (Task 6). Trader sessions only, and participants only: anyone else gets the same 404 as for an unknown code.

##### `POST /v1/trades/:code/identity`

- Auth: trader session; team members: trades-take or trades-accept
- Errors: `400 bad-proof`, `400 bad-request`, `404 not-found`, `409 identity-conflict`, `409 identity-exists`
- Source: `apps/api/src/trades/identity.ts`

##### `POST /v1/trades/:code/payment-proof`

- Auth: trader session (account owner only)
- Flags: budget `paymentProof`
- Errors: `400 bad-request`, `403 wrong-party`, `404 not-found`, `409 lien-recovery-in-flight`, `409 proof-invalid`, `409 proof-pending`, `409 proof-replayed`, `409 too-late`, `409 wrong-state`, `503 node-unavailable`
- Source: `apps/api/src/disputes/comply.ts`
- Source note: `POST /v1/trades/:code/payment-proof {txHash, txKey}`: the seller of a `seller-sends-xmr` ruling proves they sent the buyer the trade's XMR. The account owner's sessions only (a backup or held one too: it only finishes an open dispute). Accepted only while that ruling is in force, the seller's payment is still owed (`compliedAt` null) and strictly before `complyBy` (submitted at or after it: 409 `too-late`; the case has gone to a senior moderator, below). The proof is checked on X2F's own node (`TxProofCheck`, disputes/txProof.ts) against the trade's own record: the destination is the trade's …

##### `GET /v1/trades/:code/proofs/:id`

- Auth: trader session (account owner only)
- Errors: `400 bad-request`, `404 not-found`
- Source: `apps/api/src/proofs/routes.ts`
- Source note: `GET /v1/trades/:code/proofs/:id`: a party reads a `proof` or `evidence` ciphertext; an `unblurred` one is 404 to every trader (it is for the moderator only). NEEDS_P4_CHAT_MEMBERSHIP: no moderator read here (lead 2026-11-08: the moderator's copy follows the key-membership design, never plaintext through the API). Owner 30 Nov 2026: the case's moderator reads an `evidence` ciphertext through the staff API instead (proofs/staffRoutes.ts), and opens it with the key from the chat; the unblurred copy still has no read.

##### `PUT /v1/trades/:code/proofs/:id`

- Auth: trader session; team members: trades-upload-proof
- Flags: budget `proofPut`
- Errors: `400 bad-request`, `401 not-authenticated`, `401 outside-login-hours`, `403 (dynamic)`, `403 outside-trade-band`, `403 owner-only`, `403 wrong-party`, `404 not-found`, `409 not-requested`, `409 proof-exists`, `409 too-many-proofs`, `409 wrong-state`, `411 bad-request`, `413 bad-request`
- Source: `apps/api/src/proofs/routes.ts`
- Source note: `PUT /v1/trades/:code/proofs/:id?kind=proof|evidence|unblurred[&media=video]`, `application/octet-stream` only (415 otherwise), 40 bytes to PROOF_MAX_CIPHERTEXT (400 / 413). Owner 30 Nov 2026: `media=video` (with `kind=evidence` only, else 400) is a video, up to EVIDENCE_VIDEO_MAX_CIPHERTEXT (50 MiB); a stated content-length over the declared media's cap is 413 before the body is read, and a body is cut at its media's cap as it is read (chunked too). Review B1: a video must state its length (411), and its uploader must be a party with a dispute open (404 / 409), before any of it is read. At …

##### `POST /v1/trades/:code/proofs/:proofId/blur-check`

- Auth: trader session; team members: chat-reply
- Errors: `400 bad-request`, `403 (dynamic)`, `404 not-found`, `409 too-many-proofs`
- Source: `apps/api/src/proof/blurCheck.ts`
- Source note: `POST /v1/trades/:code/proofs/:proofId/blur-check { blur }` (participant: the uploader of that stored proof, isStoredProof; 404 for any other id) → `{ ask }`. The first time for a proof id it takes the site's next proof number and decides (`blurCheckDue` on the owner settings); when due, both parties get an ask. Again for the same proof id it answers the same and changes nothing. At most BLUR_CHECK_MAX_PROOFS per trade (409 `too-many-proofs`), so a party cannot inflate the count or the asks.

##### `GET /v1/trades/:code/review`

- Auth: trader session (account owner only)
- Errors: `404 not-found`
- Source: `apps/api/src/reviews/routes.ts`
- Source note: `GET /v1/trades/:code/review` (participant) → `{ reviewable, mine, theirs, skipped, held }`: `theirs` as soon as the other side has submitted it (owner 2026-11-02: no blind reveal); `skipped` is true when the CALLER skipped (the other side's skip is never shown: it shows nothing to anyone). `held` (R-011): an appeal on the trade is pending, so its feedback is on hold: `theirs` is null (shown to nobody but its writer) until the appeal's result decides; `mine` stays the writer's.

##### `POST /v1/trades/:code/review`

- Auth: trader session (account owner only)
- Errors: `400 (dynamic)`, `404 not-found`, `409 not-reviewable`, `409 review-exists`
- Source: `apps/api/src/reviews/routes.ts`
- Source note: `POST /v1/trades/:code/review` (participant) body `ReviewInput` → 201 with no body.

##### `POST /v1/trades/:code/review/skip`

- Auth: trader session (account owner only)
- Errors: `404 not-found`, `409 not-reviewable`, `409 review-exists`
- Source: `apps/api/src/reviews/routes.ts`
- Source note: `POST /v1/trades/:code/review/skip` (participant) → 204 with no body: this side is done with the trade (gate, pending list) and leaves no review. Both POSTs refuse 409 `not-reviewable`, 409 `review-exists` (this side already reviewed OR skipped); the review also 400 with the @x2f/reputation `ReviewError` code.

##### `GET /v1/trades/:code/ruling-statement`

- Auth: trader session; team members: trades-see-active or trades-see-history
- Errors: `403 (dynamic)`, `404 not-found`
- Source: `apps/api/src/trades/identity.ts`

##### `GET /v1/trades/:code/settled-statement`

- Auth: trader session; team members: trades-see-active or trades-see-history
- Errors: `403 (dynamic)`, `404 not-found`
- Source: `apps/api/src/trades/identity.ts`
- Source note: for its sweep (GET /v1/trades/:code/settled-statement). A trader's device that took no part in the settlement then requires it (verified, and its tx proven on its own daemon) before it calls the trade settled; without it, escrow-failed. Set with the report, not when the statement arrives, so a slow statement never reads as "none will come". The device expects one by itself as well for a trade attested after a pinned time, so this can only add to what it expects.

##### `POST /v1/trades/:code/wallet`

- Auth: trader session; team members: trades-take or trades-accept
- Errors: `400 bad-request`, `401 not-authenticated`, `401 outside-login-hours`, `403 (dynamic)`, `403 outside-trade-band`, `404 not-found`, `409 fee-owed-changed`, `409 lien`, `409 lien-recovery-changed`, `409 no-wallet`, `409 review-pending`, `409 trading-hold`, `409 wallet-not-ready`, `409 wrong-party`, `409 wrong-state`
- Source: `apps/api/src/trades/take.ts`
- Source note: `POST /v1/trades/:code/wallet { walletId }` (the poster only, in `setup`, once) → 204: the poster's side, from the "accepted your offer" sheet (Task 19).

#### /v1/wallets

##### `GET /v1/wallets`

- Auth: trader session; team members: wallets-see
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/wallets/routes.ts`
- Source note: `GET /v1/wallets`, `GET /v1/wallets/rule`, `POST /v1/wallets` (one wallet or a batch),

##### `POST /v1/wallets`

- Auth: trader session (account owner only)
- Flags: confirm token, throttle
- Errors: `400 address-integrated`, `400 address-invalid`, `400 bad-request`, `401 not-authenticated`, `403 confirm-invalid`, `403 confirm-required`, `409 recovery-address-refused`, `409 wallet-exists`, `429 slow-down`
- Source: `apps/api/src/wallets/routes.ts`
- Source note: Tokenless first-wallet adds an account may try in a UTC day (`POST /v1/wallets` under the onboarding exemption, without a confirm token; past it 429 `slow-down`), counted outside the transaction so a refused address (`recovery-address-refused`) still spends a try. Bounds probing whether an address is another account's lien recovery address from a brand-new account.

##### `DELETE /v1/wallets/:id`

- Auth: trader session (account owner only)
- Errors: `401 not-authenticated`, `404 not-found`
- Source: `apps/api/src/wallets/routes.ts`
- Source note: `DELETE /v1/wallets/:id`. Removal cannot redirect money, so it needs no confirm; it applies at once (`applyWalletRemoval`).

##### `PUT /v1/wallets/:id/default`

- Auth: trader session (account owner only)
- Errors: `401 not-authenticated`, `404 not-found`, `409 wallet-not-ready`, `409 wallet-one-time`
- Source: `apps/api/src/wallets/routes.ts`
- Source note: `PUT /v1/wallets/:id/default` (owner, 17 Nov 2026, note #6 Q1): the account owner chooses which open saved wallet the trade screen picks first. 404 `not-found` for a wallet that is not the account's or not open (removed, used up by a trade, or a staged add, which has no wallet yet); 409 `wallet-one-time` for a one-time wallet; 409 `wallet-not-ready` for a wallet still in its wait (review 17 Nov M1: a stolen session must not silently pre-arm an address that has not yet passed the wait meant to let the user notice it; the same `usable_from <= now` rule as the take's `pickWallet`). Review of …

##### `PUT /v1/wallets/:id/label`

- Auth: trader session (account owner only)
- Flags: throttle
- Errors: `400 bad-request`, `401 not-authenticated`, `404 not-found`, `429 slow-down`
- Source: `apps/api/src/wallets/routes.ts`
- Source note: `PUT /v1/wallets/:id/label` `{ label }` (owner demo note #226, 25 Nov 2026: "an option to ... rename the wallet in settings later. Traders want to know where each wallet is going"). Renames one of the account's open wallets: the label only, by the add's rule (`cleanWalletLabel`: trimmed, 1-40 characters, no control or format characters; names need not be unique, as on the add) → 400 `bad-request` otherwise. 404 `not-found` for a wallet that is not the account's or not open (removed, used up by a trade, or a staged add, which has no wallet yet). The address, the default, `usable_from` and …

##### `GET /v1/wallets/rule`

- Auth: trader session (account owner only)
- Flags: setup-only ok
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/wallets/routes.ts`
- Source note: `GET /v1/wallets/rule`: what adding wallets will do for this account, so the Add a wallet screen can explain it before anything is entered (owner, 2026-10-24). Read from the account's own methods; it changes nothing. Owner, 26 Nov 2026: no wallet waits any more.

### Staff API (`/staff/v1/*`)

| Method | Path | Auth | Flags |
| --- | --- | --- | --- |
| GET | `/staff/v1/account/alerts` | staff `self`: owner, senior, mod, helper |  |
| POST | `/staff/v1/account/alerts/:id/seen` | staff `self`: owner, senior, mod, helper |  |
| GET | `/staff/v1/account/methods` | staff `self`: owner, senior, mod, helper |  |
| DELETE | `/staff/v1/account/methods/:type/:id` | staff `self`: owner, senior, mod, helper | key tap |
| POST | `/staff/v1/account/pgp/finish` | staff `self`: owner, senior, mod, helper |  |
| POST | `/staff/v1/account/pgp/start` | staff `self`: owner, senior, mod, helper |  |
| GET | `/staff/v1/account/push` | staff `self`: owner, senior, mod, helper |  |
| POST | `/staff/v1/account/push` | staff `self`: owner, senior, mod, helper |  |
| DELETE | `/staff/v1/account/push` | staff `self`: owner, senior, mod, helper |  |
| GET | `/staff/v1/account/sessions` | staff `self`: owner, senior, mod, helper |  |
| DELETE | `/staff/v1/account/sessions/:id` | staff `self`: owner, senior, mod, helper |  |
| GET | `/staff/v1/accounts/:id/bans` | staff `accounts.freeze`: owner, senior |  |
| POST | `/staff/v1/accounts/:id/bans` | staff `accounts.ban`: owner (or granted) | key tap |
| POST | `/staff/v1/accounts/:id/bans/:banId/lift` | staff `accounts.unban`: owner (or granted) | key tap |
| POST | `/staff/v1/accounts/:id/limit-recommendations` | staff `rulings.approve`: owner, senior |  |
| POST | `/staff/v1/accounts/:id/limit-recommendations/:recId/decide` | staff `rulings.approve`: owner, senior | key tap |
| GET | `/staff/v1/accounts/lookup` | staff `accounts.freeze`: owner, senior | budget `accountLookup` |
| GET | `/staff/v1/compromised` | staff `accounts.freeze`: owner, senior |  |
| GET | `/staff/v1/compromised/:id` | staff `accounts.freeze`: owner, senior |  |
| POST | `/staff/v1/compromised/:id/close` | staff `accounts.freeze`: owner, senior |  |
| POST | `/staff/v1/compromised/:id/unlock` | staff `accounts.freeze`: owner, senior | key tap |
| GET | `/staff/v1/devices` | staff `self`: owner, senior, mod, helper |  |
| POST | `/staff/v1/devices` | staff `self`: owner, senior, mod, helper | key tap |
| POST | `/staff/v1/devices/:id/revoke` | staff `self`: owner, senior, mod, helper | key tap |
| GET | `/staff/v1/disputes` | staff `disputes.handle`: owner, senior, mod |  |
| GET | `/staff/v1/disputes/:code` | staff `disputes.handle`: owner, senior, mod |  |
| GET | `/staff/v1/disputes/:code/appeal-reviewers` | staff `staff.manage`: owner |  |
| POST | `/staff/v1/disputes/:code/chat` | staff `disputes.handle`: owner, senior, mod |  |
| POST | `/staff/v1/disputes/:code/freeze` | staff `disputes.handle`: owner, senior, mod |  |
| POST | `/staff/v1/disputes/:code/limit-recommendations` | staff `disputes.handle`: owner, senior, mod |  |
| POST | `/staff/v1/disputes/:code/messages` | staff `disputes.handle`: owner, senior, mod |  |
| POST | `/staff/v1/disputes/:code/proof-request` | staff `disputes.handle`: owner, senior, mod |  |
| GET | `/staff/v1/disputes/:code/proofs/:id` | staff `disputes.handle`: owner, senior, mod |  |
| POST | `/staff/v1/disputes/:code/rulings` | staff `disputes.handle`: owner, senior, mod | key tap |
| POST | `/staff/v1/disputes/:code/rulings/:id/approve` | staff `rulings.approve`: owner, senior | key tap |
| POST | `/staff/v1/disputes/:code/rulings/:id/re-propose` | staff `rulings.approve`: owner, senior | key tap |
| POST | `/staff/v1/disputes/:code/rulings/:id/second-approval` | staff `rulings.approve`: owner, senior | key tap |
| POST | `/staff/v1/disputes/:code/rulings/:id/send-back` | staff `rulings.approve`: owner, senior |  |
| POST | `/staff/v1/disputes/:code/take` | staff `disputes.handle`: owner, senior, mod |  |
| POST | `/staff/v1/disputes/next` | staff `disputes.handle`: owner, senior, mod |  |
| GET | `/staff/v1/earnings` | staff `earnings.read`: owner |  |
| GET | `/staff/v1/fee-owed-rates` | staff `settings.write`: owner |  |
| PUT | `/staff/v1/fee-owed-rates` | staff `settings.write`: owner | key tap |
| GET | `/staff/v1/fee-sweep` | staff `settings.write`: owner |  |
| PUT | `/staff/v1/fee-sweep` | staff `settings.write`: owner | key tap |
| GET | `/staff/v1/feedback` | staff `feedback.read`: owner, senior (or granted) | paged |
| GET | `/staff/v1/feedback/blur-checks` | staff `feedback.read`: owner, senior (or granted) | paged |
| GET | `/staff/v1/feedback/form` | staff `feedback.read`: owner, senior (or granted) | paged |
| POST | `/staff/v1/freezes/:id/lift` | staff `disputes.handle`: owner, senior, mod |  |
| POST | `/staff/v1/invites` | staff `staff.manage`: owner | key tap |
| DELETE | `/staff/v1/invites/:id` | staff `staff.manage`: owner |  |
| GET | `/staff/v1/invites/accept/:token` | public (public-invite) | budget `start` |
| POST | `/staff/v1/invites/accept/:token/account` | public (public-invite) | budget `register` |
| POST | `/staff/v1/invites/accept/:token/finish` | public (public-invite) | budget `register` |
| POST | `/staff/v1/invites/accept/:token/key/finish` | public (public-invite) | budget `register` |
| POST | `/staff/v1/invites/accept/:token/key/start` | public (public-invite) | budget `start` |
| POST | `/staff/v1/invites/accept/:token/pgp/finish` | public (public-invite) | budget `register` |
| POST | `/staff/v1/invites/accept/:token/pgp/start` | public (public-invite) | budget `start` |
| GET | `/staff/v1/liens/:id` | staff `disputes.handle`: owner, senior, mod |  |
| POST | `/staff/v1/liens/:id/collect` | staff `disputes.handle`: owner, senior, mod | key tap |
| POST | `/staff/v1/liens/:id/escalate` | staff `disputes.handle`: owner, senior, mod |  |
| POST | `/staff/v1/liens/:id/paid-off-platform` | staff `disputes.handle`: owner, senior, mod | key tap |
| POST | `/staff/v1/liens/:id/rate` | staff `disputes.handle`: owner, senior, mod |  |
| POST | `/staff/v1/liens/:id/rate/:req/approve` | staff `rulings.approve`: owner, senior |  |
| POST | `/staff/v1/liens/:id/rate/:req/reject` | staff `rulings.approve`: owner, senior |  |
| POST | `/staff/v1/liens/:id/uncollectible` | staff `settings.write`: owner | key tap |
| GET | `/staff/v1/limit-recommendations` | staff `rulings.approve`: owner, senior |  |
| GET | `/staff/v1/log` | staff `log.read.cases`: owner, senior, mod | paged |
| GET | `/staff/v1/log/active-disputes` | staff `log.read.cases`: owner, senior, mod | paged |
| GET | `/staff/v1/log/filters` | staff `log.read.cases`: owner, senior, mod |  |
| GET | `/staff/v1/log/integrity` | staff `log.read.all`: owner |  |
| POST | `/staff/v1/log/integrity/check` | staff `log.read.all`: owner |  |
| POST | `/staff/v1/login/pgp/finish` | public (public-login) | budget `start` |
| POST | `/staff/v1/login/pgp/start` | public (public-login) | budget `start` |
| POST | `/staff/v1/login/security-key/finish` | public (public-login) | budget `start` |
| POST | `/staff/v1/login/security-key/start` | public (public-login) | budget `start` |
| POST | `/staff/v1/logout` | public (public-login) |  |
| GET | `/staff/v1/me` | staff `self`: owner, senior, mod, helper |  |
| GET | `/staff/v1/members` | staff `staff.manage`: owner |  |
| DELETE | `/staff/v1/members/:id` | staff `staff.manage`: owner | key tap |
| PUT | `/staff/v1/members/:id/grants` | staff `staff.manage`: owner | key tap |
| PUT | `/staff/v1/members/:id/hours` | staff `staff.manage`: owner |  |
| POST | `/staff/v1/members/:id/reset-security` | staff `staff.manage`: owner | key tap |
| PUT | `/staff/v1/members/:id/role` | staff `staff.manage`: owner | key tap |
| POST | `/staff/v1/members/:id/switch-off` | staff `staff.manage`: owner |  |
| POST | `/staff/v1/members/:id/switch-on` | staff `staff.manage`: owner | key tap |
| GET | `/staff/v1/news` | staff `site.control`: owner |  |
| POST | `/staff/v1/news` | staff `site.control`: owner | key tap |
| PUT | `/staff/v1/news/:id` | staff `site.control`: owner | key tap |
| DELETE | `/staff/v1/news/:id` | staff `site.control`: owner |  |
| GET | `/staff/v1/owner/alerts` | staff `self`: owner, senior, mod, helper | paged |
| POST | `/staff/v1/owner/alerts/:id/read` | staff `self`: owner, senior, mod, helper |  |
| POST | `/staff/v1/owner/alerts/read-all` | staff `self`: owner, senior, mod, helper |  |
| GET | `/staff/v1/owner/keys` | staff `self`: owner, senior, mod, helper |  |
| POST | `/staff/v1/owner/keys/finish` | staff `self`: owner, senior, mod, helper | key tap, budget `register` |
| POST | `/staff/v1/owner/keys/start` | staff `self`: owner, senior, mod, helper | budget `start` |
| GET | `/staff/v1/past-rep` | staff `reputation.review`: owner, senior, mod | paged |
| POST | `/staff/v1/past-rep/:id/approve` | staff `reputation.review`: owner, senior, mod |  |
| POST | `/staff/v1/past-rep/:id/reject` | staff `reputation.review`: owner, senior, mod |  |
| POST | `/staff/v1/past-rep/:id/revoke` | staff `reputation.revoke`: owner, senior |  |
| PUT | `/staff/v1/past-rep/:id/verified-usd` | staff `reputation.verify`: owner, senior |  |
| GET | `/staff/v1/pay` | staff `self`: owner, senior, mod, helper |  |
| POST | `/staff/v1/pay/addresses` | staff `self`: owner, senior, mod, helper | key tap |
| DELETE | `/staff/v1/pay/addresses/:id` | staff `self`: owner, senior, mod, helper |  |
| GET | `/staff/v1/pay/clock-out` | staff `self`: owner, senior, mod, helper |  |
| POST | `/staff/v1/pay/clock-out` | staff `self`: owner, senior, mod, helper |  |
| GET | `/staff/v1/pay/settings` | staff `settings.write`: owner |  |
| PUT | `/staff/v1/pay/settings` | staff `settings.write`: owner | key tap |
| GET | `/staff/v1/pay/staff` | staff `earnings.read`: owner |  |
| PUT | `/staff/v1/pay/staff/:id` | staff `settings.write`: owner | key tap |
| GET | `/staff/v1/pay/staff/:id/audit` | staff `earnings.read`: owner |  |
| GET | `/staff/v1/performance` | staff `perf.read`: owner |  |
| GET | `/staff/v1/performance/:id/weeks` | staff `perf.read`: owner |  |
| GET | `/staff/v1/price-health` | staff `stats.read`: owner |  |
| GET | `/staff/v1/revenue` | staff `earnings.read`: owner |  |
| GET | `/staff/v1/review-disputes` | staff `reputation.review`: owner, senior, mod | paged |
| POST | `/staff/v1/review-disputes/:id/decide` | staff `reputation.review`: owner, senior, mod |  |
| GET | `/staff/v1/settings` | staff `settings.write`: owner |  |
| PUT | `/staff/v1/settings` | staff `settings.write`: owner | key tap |
| POST | `/staff/v1/setup/account` | public (public-setup) |  |
| POST | `/staff/v1/setup/code` | public (public-setup) |  |
| POST | `/staff/v1/setup/finish` | public (public-setup) |  |
| POST | `/staff/v1/setup/key/finish` | public (public-setup) |  |
| POST | `/staff/v1/setup/key/start` | public (public-setup) |  |
| POST | `/staff/v1/setup/pgp/finish` | public (public-setup) |  |
| POST | `/staff/v1/setup/pgp/start` | public (public-setup) |  |
| GET | `/staff/v1/site` | staff `site.control`: owner |  |
| POST | `/staff/v1/site/auto-close/resume` | staff `site.control`: owner |  |
| PUT | `/staff/v1/site/banner` | staff `site.control`: owner | key tap |
| DELETE | `/staff/v1/site/banner` | staff `site.control`: owner |  |
| PUT | `/staff/v1/site/maintenance` | staff `site.control`: owner | key tap |
| PUT | `/staff/v1/site/maintenance/planned` | staff `site.control`: owner | key tap |
| DELETE | `/staff/v1/site/maintenance/planned` | staff `site.control`: owner |  |
| POST | `/staff/v1/site/resume` | staff `site.control`: owner | key tap |
| POST | `/staff/v1/site/stop` | staff `site.control`: owner | key tap |
| GET | `/staff/v1/starter-limits` | staff `settings.write`: owner |  |
| PUT | `/staff/v1/starter-limits` | staff `settings.write`: owner | key tap |
| GET | `/staff/v1/stats` | staff `stats.read`: owner |  |
| POST | `/staff/v1/taps/:id/finish` | staff `self`: owner, senior, mod, helper |  |
| POST | `/staff/v1/taps/start` | staff `self`: owner, senior, mod, helper |  |
| GET | `/staff/v1/terms` | public (public-invite) |  |
| GET | `/staff/v1/tickets` | staff `tickets.handle`: owner (or granted) |  |
| GET | `/staff/v1/tickets/:id` | staff `tickets.handle`: owner (or granted) |  |
| POST | `/staff/v1/tickets/:id/close` | staff `tickets.handle`: owner (or granted) |  |
| POST | `/staff/v1/tickets/:id/messages` | staff `tickets.handle`: owner (or granted) |  |
| POST | `/staff/v1/tickets/:id/release` | staff `tickets.handle`: owner (or granted) |  |
| POST | `/staff/v1/tickets/:id/take` | staff `tickets.handle`: owner (or granted) |  |
| GET | `/staff/v1/trades/status` | staff `log.read.all`: owner | paged |
| GET | `/staff/v1/training` | staff `training.read`: owner, senior, mod | paged |
| GET | `/staff/v1/training/:id` | staff `training.read`: owner, senior, mod |  |
| GET | `/staff/v1/training/review` | staff `training.curate`: owner | paged |
| GET | `/staff/v1/training/review/:id` | staff `training.curate`: owner |  |
| PUT | `/staff/v1/training/review/:id` | staff `training.curate`: owner |  |
| DELETE | `/staff/v1/training/review/:id` | staff `training.curate`: owner |  |

#### /staff/v1/account

##### `GET /staff/v1/account/alerts`

- Auth: staff `self`: owner, senior, mod, helper
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/staff/account.ts`
- Source note: `GET /staff/v1/account/alerts` and `POST /staff/v1/account/alerts/:id/seen`.

##### `POST /staff/v1/account/alerts/:id/seen`

- Auth: staff `self`: owner, senior, mod, helper
- Errors: `404 not-found`
- Source: `apps/api/src/staff/account.ts`
- Source note: `GET /staff/v1/account/alerts` and `POST /staff/v1/account/alerts/:id/seen`.

##### `GET /staff/v1/account/methods`

- Auth: staff `self`: owner, senior, mod, helper
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/staff/account.ts`
- Source note: `GET /staff/v1/account/methods` → the account's login methods (as the trader route).

##### `DELETE /staff/v1/account/methods/:type/:id`

- Auth: staff `self`: owner, senior, mod, helper
- Flags: key tap
- Errors: `400 bad-request`, `401 not-authenticated`, `403 tap-invalid`, `404 not-found`, `409 both-owner-keys-required`, `409 last-login-method`, `409 last-ruling-key`, `409 methods-minimum`, `409 owner-needs-two-keys`
- Source: `apps/api/src/staff/account.ts`
- Source note: `DELETE /staff/v1/account/methods/:type/:id { tapId, secondTapId? }` (pgp, security-key, passkey) → 204: a tap `remove-method` confirms (the owner: both owner keys, owner G4); the account's login rule must still hold afterwards (409 `last-login-method`: for staff, two usable credentials of any kinds), the owner keeps two security keys (409 `owner-needs-two-keys`), and a staff member keeps their last key the moderation gate pins (409 `last-ruling-key`: one with a `staff_key_registrations` row, from an invite or reset link); every other session ends (as on the trader site) and …

##### `POST /staff/v1/account/pgp/finish`

- Auth: staff `self`: owner, senior, mod, helper
- Errors: `400 bad-request`, `400 challenge-expired`, `401 code-invalid`, `401 not-authenticated`, `403 origin-refused`, `409 key-in-use`, `409 key-unavailable`
- Source: `apps/api/src/auth/pgp.ts`
- Source note: `POST /staff/v1/account/pgp/finish { challengeId, code, tapId }` → `{ fingerprint }`: the code proves the key, a tap `add-pgp-key` (bound to the fingerprint) by one of the person's security keys or (staff, owner Jess 2 Dec 2026) passkeys confirms it, the key is stored and `staff.method-added` logged, in one transaction. The owner sends `secondTapId` too: a tap for the same intent by his other key (owner G4; 409 `both-owner-keys-required` without it or from the same key).

##### `POST /staff/v1/account/pgp/start`

- Auth: staff `self`: owner, senior, mod, helper
- Errors: `400 (dynamic)`, `400 bad-request`, `400 key-expired`, `403 origin-refused`
- Source: `apps/api/src/auth/pgp.ts`
- Source note: `POST /staff/v1/account/pgp/start { publicKey }` → a challenge to the new key, with the key's `fingerprint` (lower-case hex: what the tap below binds);

##### `GET /staff/v1/account/push`

- Auth: staff `self`: owner, senior, mod, helper
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/push/routes.ts`

##### `POST /staff/v1/account/push`

- Auth: staff `self`: owner, senior, mod, helper
- Errors: `400 bad-request`, `401 not-authenticated`
- Source: `apps/api/src/push/routes.ts`

##### `DELETE /staff/v1/account/push`

- Auth: staff `self`: owner, senior, mod, helper
- Errors: `400 bad-request`, `401 not-authenticated`
- Source: `apps/api/src/push/routes.ts`
- Source note: `GET|POST|DELETE /staff/v1/account/push`: Web Push on the staff site (the owner's price-health alerts, a new staff login); the owner's subscriptions belong to the account, a staff member's to the session.

##### `GET /staff/v1/account/sessions`

- Auth: staff `self`: owner, senior, mod, helper
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/staff/account.ts`
- Source note: `GET /staff/v1/account/sessions` and `DELETE /staff/v1/account/sessions/:id` → the account's live sessions (both sites) and ending one (no tap: it only takes power away).

##### `DELETE /staff/v1/account/sessions/:id`

- Auth: staff `self`: owner, senior, mod, helper
- Errors: `404 not-found`
- Source: `apps/api/src/staff/account.ts`
- Source note: `GET /staff/v1/account/sessions` and `DELETE /staff/v1/account/sessions/:id` → the account's live sessions (both sites) and ending one (no tap: it only takes power away).

#### /staff/v1/accounts

##### `GET /staff/v1/accounts/:id/bans`

- Auth: staff `accounts.freeze`: owner, senior
- Errors: `404 not-found`
- Source: `apps/api/src/staff/bans.ts`
- Source note: `GET /staff/v1/accounts/:id/bans` → `{ traderSince, priorOffences, bans, rules }`: when the account was made, and every ban of the account, newest first, the staff note and who placed and lifted it (`placedBy`, `liftedBy`: staff display names) included.

##### `POST /staff/v1/accounts/:id/bans`

- Auth: staff `accounts.ban`: owner (or granted)
- Flags: key tap
- Errors: `400 bad-request`, `403 tap-invalid`, `404 not-found`, `409 (dynamic)`, `409 already-banned`
- Source: `apps/api/src/staff/bans.ts`
- Source note: `POST /staff/v1/accounts/:id/bans { banId, kind, ruleId, until, note?, tapId }` → 201 the ban. `kind` 'trade' | 'site'; `ruleId` one of BAN_RULES; `until` an exact ISO instant after now, or null for a lifetime ban; `note` staff-only (≤ 500 characters, never logged, never shown to the trader). D-017 (`checkBanTerm`, every earlier ban of the account an offence): lifetime only for a rule that allows it before the third offence (409 `lifetime-not-allowed`), and always from the third (409 `lifetime-required`). A second standing ban of the same kind: 409 `already-banned`. The tap `ban-account` …

##### `POST /staff/v1/accounts/:id/bans/:banId/lift`

- Auth: staff `accounts.unban`: owner (or granted)
- Flags: key tap
- Errors: `400 bad-request`, `403 tap-invalid`, `404 not-found`, `409 wrong-state`
- Source: `apps/api/src/staff/bans.ts`
- Source note: `POST /staff/v1/accounts/:id/bans/:banId/lift { tapId }` → 200: tap `lift-ban`; 409 `wrong-state` unless the ban still stands. Logged `account.ban-lifted` with the ban id. Lifting a lifetime site ban deletes the ban-list rows recorded as the account's or its members' own (review MF2, lead call; `identifiersRemoved` in the log). The three tiers (owner, 28 Nov 2026) are this model, no column of their own: a `trade` ban (timed or not) is the Trade ban; a timed `site` ban is the Suspension; a `site` ban with `until` null is the Lifetime ban. Only a trader account is banned (a team's members are …

##### `POST /staff/v1/accounts/:id/limit-recommendations`

- Auth: staff `rulings.approve`: owner, senior
- Errors: `400 bad-request`, `400 reason-too-short`, `404 not-found`, `409 wrong-state`
- Source: `apps/api/src/staff/limits.ts`
- Source note: `POST /staff/v1/accounts/:id/limit-recommendations { capUsd | stage, reason }` (perm `rulings.approve`: a senior moderator or the owner, review m3) → 201 `{ id }`. `capUsd` a whole number of US dollars (1 to 1,000,000); `stage` 'starter' or 'building'; exactly one. `reason` at least 40 characters once trimmed (400 `reason-too-short`), at most 2000. 404 for anything but a trader account; 409 `wrong-state` while another recommendation for the account waits (one at a time, lead default).

##### `POST /staff/v1/accounts/:id/limit-recommendations/:recId/decide`

- Auth: staff `rulings.approve`: owner, senior
- Flags: key tap
- Errors: `400 bad-request`, `403 tap-invalid`, `404 not-found`, `409 same-person`, `409 wrong-state`
- Source: `apps/api/src/staff/limits.ts`
- Source note: `POST /staff/v1/accounts/:id/limit-recommendations/:recId/decide { approve, tapId }` (perm `rulings.approve`) → 200 `{ status: 'approved' | 'declined' }`. The tap is an `account-limit` intent naming the recommendation, the account, the decision and what it sets. 409 `same-person` for the recommender; 409 `wrong-state` once decided; 404 for a recommendation of another account.

##### `GET /staff/v1/accounts/lookup`

- Auth: staff `accounts.freeze`: owner, senior
- Flags: budget `accountLookup`
- Errors: `400 bad-request`
- Source: `apps/api/src/staff/accountLookup.ts`
- Source note: `GET /staff/v1/accounts/lookup?q=<Trade Tag or trade code>` (perm `accounts.ban`: senior moderators and the owner, the roles that may act on what it finds; `accounts.freeze` has the same roles) → `{ accounts }`:

#### /staff/v1/compromised

##### `GET /staff/v1/compromised`

- Auth: staff `accounts.freeze`: owner, senior
- Errors: `400 bad-request`
- Source: `apps/api/src/tickets/compromisedRoutes.ts`
- Source note: `GET /staff/v1/compromised?status=open|closed` → `{ items }`: the reports, open ones oldest first. Metadata only, never the comment.

##### `GET /staff/v1/compromised/:id`

- Auth: staff `accounts.freeze`: owner, senior
- Errors: `404 not-found`
- Source: `apps/api/src/tickets/compromisedRoutes.ts`
- Source note: `GET /staff/v1/compromised/:id` → the report, the sender's comment and ticked methods, and the matched account (Trade Tag, kind, created, lock, its open trades' codes and states: owner, "the account's trade info helps staff identify the real owner"). Logged `account.report-viewed` (ids only) before the comment is opened.

##### `POST /staff/v1/compromised/:id/close`

- Auth: staff `accounts.freeze`: owner, senior
- Errors: `404 not-found`, `409 account-locked`
- Source: `apps/api/src/tickets/compromisedRoutes.ts`
- Source note: `POST /staff/v1/compromised/:id/close` → the report, closed; refused 409 `account-locked` while the account it names is still locked, so a lock never outlives its report unseen.

##### `POST /staff/v1/compromised/:id/unlock`

- Auth: staff `accounts.freeze`: owner, senior
- Flags: key tap
- Errors: `400 bad-request`, `403 tap-invalid`, `404 not-found`, `409 wrong-state`
- Source: `apps/api/src/tickets/compromisedRoutes.ts`
- Source note: `POST /staff/v1/compromised/:id/unlock { tapId }` (tap `unlock-account`, bound to the account and the report) → `{ status: 'unlocked' }`: the lock is lifted (`unlockAccount`), logged `account.unlocked`; trades resume on the timer loop's next pass. No active lock → 409 `wrong-state`.

#### /staff/v1/devices

##### `GET /staff/v1/devices`

- Auth: staff `self`: owner, senior, mod, helper
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/staff/devices.ts`
- Source note: `GET /staff/v1/devices` → `{ accountId, devices: [{ deviceKeyId, signPublic, boxPublic, certifiedAt, expiresAt }] }`: the caller's certifications not revoked and not expired, by the used taps, and (review N4) issued after the person's last switch-off, removal or security reset, as the gate revokes them.

##### `POST /staff/v1/devices`

- Auth: staff `self`: owner, senior, mod, helper
- Flags: key tap
- Errors: `400 bad-request`, `403 tap-invalid`, `409 device-exists`, `409 device-limit`
- Source: `apps/api/src/staff/devices.ts`
- Source note: `POST /staff/v1/devices { signPublic, boxPublic, tapId }` → 201 `{ deviceKeyId, expiresAt }`: a `certify-device` tap bound to exactly this person and these keys (id `staffDeviceKeyId`) is used, and `staff.device-certified` logged, in one transaction. 409 `device-exists` for a key id still live, 409 `device-limit` at STAFF_DEVICE_MAX live devices (the gate enforces both itself too). Re-review 2 m3 (lead default, an owner question): every certification alerts the owner (in-app and pushed, `staff-device-certified`) and the person (their own alerts, and one Jabber account-change notice when they …

##### `POST /staff/v1/devices/:id/revoke`

- Auth: staff `self`: owner, senior, mod, helper
- Flags: key tap
- Errors: `400 bad-request`, `403 tap-invalid`, `404 not-found`
- Source: `apps/api/src/staff/devices.ts`
- Source note: `POST /staff/v1/devices/:id/revoke { tapId }` → 204: a `revoke-device` tap naming that key id; the device's chat key copies marked removed (review N11 e); `staff.device-revoked` logged.

#### /staff/v1/disputes

##### `GET /staff/v1/disputes`

- Auth: staff `disputes.handle`: owner, senior, mod
- Errors: `400 bad-request`
- Source: `apps/api/src/disputes/staffRoutes.ts`

##### `GET /staff/v1/disputes/:code`

- Auth: staff `disputes.handle`: owner, senior, mod
- Errors: `403 forbidden-case`, `404 not-found`, `409 lien-recovery-in-flight`, `409 wrong-state`
- Source: `apps/api/src/disputes/staffRoutes.ts`
- Source note: Plan 4 Task 12: what `GET /staff/v1/disputes/:code` (and each ruling route's answer) shows of the current round's proposals (`ruling_drafts`, migration 401), staff-only: the proposal waiting for approval, with its reason and evidence for the approver to read, and the latest send-back with its note for the proposer.

##### `GET /staff/v1/disputes/:code/appeal-reviewers`

- Auth: staff `staff.manage`: owner
- Errors: `403 forbidden-case`, `404 not-found`
- Source: `apps/api/src/disputes/staffRoutes.ts`

##### `POST /staff/v1/disputes/:code/chat`

- Auth: staff `disputes.handle`: owner, senior, mod
- Errors: `? (dynamic)`, `400 bad-request`, `403 forbidden-case`, `404 no-chat`, `404 not-found`, `409 lien-recovery-in-flight`, `409 no-key`, `409 wrong-state`, `502 moderation-unavailable`
- Source: `apps/api/src/disputes/staffRoutes.ts`
- Source note: Design build task 9: the moderator's chat READ is `POST /staff/v1/disputes/:code/chat {deviceKeyId}`: a `chat.read` entry is committed first (the staff member as its actor), then the moderation process re-wraps the chat key to that person's certified staff device, which only it opens; this API files that copy (`chat_members`, a 'staff' row) and returns it with the chat's ciphertext, its attestation and its key record. Staff-web verifies and decrypts. Nothing here ever holds chat text or a chat key.

##### `POST /staff/v1/disputes/:code/freeze`

- Auth: staff `disputes.handle`: owner, senior, mod
- Errors: `400 bad-request`, `403 forbidden-case`, `404 not-found`, `409 freeze-not-allowed`, `409 lien-recovery-in-flight`, `409 wrong-state`
- Source: `apps/api/src/disputes/staffRoutes.ts`

##### `POST /staff/v1/disputes/:code/limit-recommendations`

- Auth: staff `disputes.handle`: owner, senior, mod
- Errors: `400 bad-request`, `400 reason-too-short`, `403 forbidden-case`, `404 not-found`, `409 wrong-state`
- Source: `apps/api/src/staff/limits.ts`
- Source note: `POST /staff/v1/disputes/:code/limit-recommendations { side, capUsd | stage, reason }` (perm `disputes.handle`): the same from a case (ModCase "Recommend limits"), naming the buyer or the seller, so a moderator never needs an account id. Whoever may work the case (its assignee, a senior moderator or the owner; never someone involved in round 1 of an appeal) → else 403 `forbidden-case`. The log entries name the case in their detail (`fromCode`), never as their trade code, so neither the recommender nor the decider becomes involved in it (review M2).

##### `POST /staff/v1/disputes/:code/messages`

- Auth: staff `disputes.handle`: owner, senior, mod
- Errors: `? (dynamic)`, `400 bad-request`, `403 forbidden-case`, `404 no-chat`, `404 not-found`, `409 lien-recovery-in-flight`, `409 no-key`, `409 no-lane`, `409 wrong-state`, `502 moderation-unavailable`
- Source: `apps/api/src/disputes/staffRoutes.ts`

##### `POST /staff/v1/disputes/:code/proof-request`

- Auth: staff `disputes.handle`: owner, senior, mod
- Errors: `400 bad-request`, `403 forbidden-case`, `404 not-found`, `409 lien-recovery-in-flight`, `409 wrong-state`
- Source: `apps/api/src/disputes/staffRoutes.ts`

##### `GET /staff/v1/disputes/:code/proofs/:id`

- Auth: staff `disputes.handle`: owner, senior, mod
- Errors: `400 bad-request`, `403 forbidden-case`, `404 not-found`, `409 wrong-state`
- Source: `apps/api/src/proofs/staffRoutes.ts`
- Source note: `GET /staff/v1/disputes/:code/proofs/:id` (disputes.handle; `:code` a trade code or incident ID): the stored ciphertext of a piece of `evidence` of that trade, as octet-stream, never cached. The caller must be allowed to work the case exactly as for the logged chat read (disputes/staffRoutes.ts `staffMayReadEvidence`: 404 / 403 forbidden-case / 409 wrong-state); an unknown id, another trade's id, a payment proof or an unblurred copy is 404.

##### `POST /staff/v1/disputes/:code/rulings`

- Auth: staff `disputes.handle`: owner, senior, mod
- Flags: key tap
- Errors: `400 bad-request`, `400 reason-too-short`, `403 forbidden-case`, `403 tap-invalid`, `404 not-found`, `409 account-action-unavailable`, `409 dispute-paused`, `409 lien-recovery-in-flight`, `409 same-person`, `409 trading-paused`, `409 wrong-state`
- Source: `apps/api/src/disputes/rulings.ts`
- Source note: `POST /staff/v1/disputes/:code/rulings {rulingId, outcome, accountAction, reason, evidence, tapId}` (perm `disputes.handle`): the assignee proposes. The security-key tap must be the caller's own, made for exactly this ruling (`ruling` intent, step `propose`: the ruling id, the trade, the round, the outcome, the account action, the trade's XMR, the SHA-256 of the reason's UTF-8 bytes and, review mod-screens M1, `evidenceSha256` of the evidence lines as stored); anything else is 403 `tap-invalid` and nothing is written (the tap stays unused). Under the large-trade limit it is published at once …

##### `POST /staff/v1/disputes/:code/rulings/:id/approve`

- Auth: staff `rulings.approve`: owner, senior
- Flags: key tap
- Errors: `400 bad-request`, `403 forbidden-case`, `403 tap-invalid`, `404 not-found`, `409 dispute-paused`, `409 lien-recovery-in-flight`, `409 same-person`, `409 trading-paused`, `409 wrong-state`
- Source: `apps/api/src/disputes/rulings.ts`

##### `POST /staff/v1/disputes/:code/rulings/:id/re-propose`

- Auth: staff `rulings.approve`: owner, senior
- Flags: key tap
- Errors: `400 bad-request`, `400 reason-too-short`, `403 forbidden-case`, `403 tap-invalid`, `404 not-found`, `409 account-action-unavailable`, `409 dispute-paused`, `409 lien-recovery-in-flight`, `409 not-refused`, `409 same-person`, `409 trading-paused`, `409 wrong-state`
- Source: `apps/api/src/disputes/rulings.ts`

##### `POST /staff/v1/disputes/:code/rulings/:id/second-approval`

- Auth: staff `rulings.approve`: owner, senior
- Flags: key tap
- Errors: `400 bad-request`, `403 forbidden-case`, `403 tap-invalid`, `404 not-found`, `409 dispute-paused`, `409 lien-recovery-in-flight`, `409 not-refused`, `409 same-person`, `409 trading-paused`, `409 wrong-state`
- Source: `apps/api/src/disputes/rulings.ts`

##### `POST /staff/v1/disputes/:code/rulings/:id/send-back`

- Auth: staff `rulings.approve`: owner, senior
- Errors: `400 bad-request`, `403 forbidden-case`, `404 not-found`, `409 dispute-paused`, `409 lien-recovery-in-flight`, `409 same-person`, `409 trading-paused`, `409 wrong-state`
- Source: `apps/api/src/disputes/rulings.ts`

##### `POST /staff/v1/disputes/:code/take`

- Auth: staff `disputes.handle`: owner, senior, mod
- Errors: `400 bad-request`, `403 forbidden-case`, `404 not-found`, `409 lien-recovery-in-flight`, `409 wrong-state`
- Source: `apps/api/src/disputes/staffRoutes.ts`

##### `POST /staff/v1/disputes/next`

- Auth: staff `disputes.handle`: owner, senior, mod
- Errors: `400 bad-request`, `403 forbidden-case`, `409 lien-recovery-in-flight`, `409 wrong-state`
- Source: `apps/api/src/disputes/staffRoutes.ts`

#### /staff/v1/earnings

##### `GET /staff/v1/earnings`

- Auth: staff `earnings.read`: owner
- Errors: `400 bad-request`
- Source: `apps/api/src/staff/earnings.ts`
- Source note: `GET /staff/v1/earnings` (perm `earnings.read`, the owner's alone) → `EarningsReport`, every UTC month. `?period=day|week|month` → `EarningsTallies`, the window `TALLY_COUNT` names. Any other query, or another period, is 400 `bad-request`. Without the earnings watch (no wallet on this server) both wallets are null and the figures carry the books alone. Read-only: the fee wallet is seen through its view-only key, nothing here needs a spend key.

#### /staff/v1/fee-owed-rates

##### `GET /staff/v1/fee-owed-rates`

- Auth: staff `settings.write`: owner
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/staff/feeOwedRates.ts`
- Source note: `GET /staff/v1/fee-owed-rates` → `{ ...FeeOwedRateSettings, updatedAt }`.

##### `PUT /staff/v1/fee-owed-rates`

- Auth: staff `settings.write`: owner
- Flags: key tap
- Errors: `400 bad-request`, `403 tap-invalid`
- Source: `apps/api/src/staff/feeOwedRates.ts`
- Source note: `PUT /staff/v1/fee-owed-rates { ...FeeOwedRateSettings, tapId }` → the same view after it. 400 `bad-request` (with `field`) for a number out of bounds, 403 `tap-invalid` without a valid tap. Perm `settings.write` (the owner).

#### /staff/v1/fee-sweep

##### `GET /staff/v1/fee-sweep`

- Auth: staff `settings.write`: owner
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/staff/feeSweep.ts`
- Source note: `GET /staff/v1/fee-sweep` → `FeeSweepView`; `PUT /staff/v1/fee-sweep` `{ thresholdAtomic, floatAtomic, coldAddress, tapId }` → the view after it (perm `settings.write`, the owner). A cold address that is not a valid standard address on this network is 400 `address-invalid`; a missing or wrong tap 403 `tap-invalid`. NEEDS_DESIGN_FEE_WALLET: the StaffSettings "Fee wallet" section (B-006 is NOT DRAWN) is Claude Design's to draw; apps/staff-web is not on this line yet.

##### `PUT /staff/v1/fee-sweep`

- Auth: staff `settings.write`: owner
- Flags: key tap
- Errors: `400 address-invalid`, `400 bad-request`, `400 not-fee-wallet`, `403 tap-invalid`
- Source: `apps/api/src/staff/feeSweep.ts`
- Source note: The owner's settings: GET and PUT /staff/v1/fee-sweep

#### /staff/v1/feedback

##### `GET /staff/v1/feedback`

- Auth: staff `feedback.read`: owner, senior (or granted)
- Flags: paged
- Errors: `400 bad-request`
- Source: `apps/api/src/staff/feedback.ts`
- Source note: `GET /staff/v1/feedback?before` → `{ items: { id, mood, note, createdOn }[], counts, next }`, the one-tap "How's X2F doing?" answers (`listFeedback`) with the 30-day Great / OK / Needs work counts (`feedbackMoodCounts`);

##### `GET /staff/v1/feedback/blur-checks`

- Auth: staff `feedback.read`: owner, senior (or granted)
- Flags: paged
- Errors: `400 bad-request`
- Source: `apps/api/src/staff/feedback.ts`
- Source note: `GET /staff/v1/feedback/blur-checks?before` → `{ items: { id, correct, comment, role, method, blur, createdOn }[], counts: { yes, no }, next }`, the "Was this proof blurred correctly?" answers (P-012/P-013, proof/blurCheck.ts), with the 30-day Yes / No counts. They name no trade and no person, so every reader gets the same rows. `before` is the `next` of the previous page.

##### `GET /staff/v1/feedback/form`

- Auth: staff `feedback.read`: owner, senior (or granted)
- Flags: paged
- Errors: `400 bad-request`
- Source: `apps/api/src/staff/feedback.ts`
- Source note: `GET /staff/v1/feedback/form?before` → `{ items: { id, kind, text, accountName, from, createdOn }[], next }`, the feedback form every "can't do that" popup links to (`listFeedbackForm`; `accountName` null for an anonymous row). The raw account id is never sent (review m1, lead 12 Nov), and the opening is logged once per staff session per FORM_OPEN_LOG_WINDOW_MS (review m2).

#### /staff/v1/freezes

##### `POST /staff/v1/freezes/:id/lift`

- Auth: staff `disputes.handle`: owner, senior, mod
- Errors: `403 forbidden-case`, `404 not-found`, `409 lien-recovery-in-flight`, `409 wrong-state`
- Source: `apps/api/src/disputes/staffRoutes.ts`
- Source note: F1 (freeze review 12 Nov; D-014 "mods lift it"): `POST /staff/v1/freezes/:id/lift` lifts one freeze by its id, so a freeze that outlived its trade (R36 whole-record delete) still has a lift. The case route's own rules: `disputes.handle`; while the case exists, `mayWork` on it (the assignee, a senior or the owner; R37 on an appeal), the log entry on the case and the person added to `seen`; once the case is gone there is no assignee, so only a senior or the owner, and the log entry carries no trade. Like the case route's lift, no maintenance gate (lifting only gives trading back). 204; 404 …

#### /staff/v1/invites

##### `POST /staff/v1/invites`

- Auth: staff `staff.manage`: owner
- Flags: key tap
- Errors: `400 bad-request`, `403 tap-invalid`
- Source: `apps/api/src/staff/invites.ts`
- Source note: `POST /staff/v1/invites { role, hours, inviteId, token, expiresAt, tapId }` → 201 `{ inviteId, link, expiresAt }`. The owner's browser makes the token (32 random bytes, base64url), the invite id and the expiry (at most 24 hours ahead), because the owner's `create-invite` tap must already be bound to the token's hash when the invite is created (`{ kind: 'create-invite', inviteId, role, tokenHash, expiresAt }`, tokenHash = hex SHA-256 of the token text). The server re-derives that intent from the request and consumes the tap in the transaction that stores the invite. The token itself is never …

##### `DELETE /staff/v1/invites/:id`

- Auth: staff `staff.manage`: owner
- Errors: `404 not-found`
- Source: `apps/api/src/staff/invites.ts`
- Source note: `DELETE /staff/v1/invites/:id` → 204 (404 when used, cancelled or unknown). If the invitee had picked their names, that half-made account (disabled, never finished) is closed for good here: its sealed Terms signature is erased (owner 9 Nov 2026, p11-13: "Erase it when the account closes"). `purgeStaffInviteLeftovers` does the same for an invite that expired instead.

##### `GET /staff/v1/invites/accept/:token`

- Auth: public (public-invite)
- Flags: budget `start`
- Errors: `404 invite-invalid`
- Source: `apps/api/src/staff/invites.ts`
- Source note: `GET /staff/v1/invites/accept/:token` → `{ role, hours, expiresAt }`;

##### `POST /staff/v1/invites/accept/:token/account`

- Auth: public (public-invite)
- Flags: budget `register`
- Errors: `400 bad-request`, `400 login-name-invalid`, `400 names-same`, `400 signature-invalid`, `400 signature-required`, `400 signature-too-large`, `400 terms-not-accepted`, `400 trade-tag-invalid`, `400 trade-tag-reserved`, `404 invite-invalid`, `409 names-unavailable`, `409 wrong-state`
- Source: `apps/api/src/staff/invites.ts`

##### `POST /staff/v1/invites/accept/:token/finish`

- Auth: public (public-invite)
- Flags: budget `register`
- Errors: `404 invite-invalid`, `409 two-factors-required`, `409 wrong-state`
- Source: `apps/api/src/staff/invites.ts`

##### `POST /staff/v1/invites/accept/:token/key/finish`

- Auth: public (public-invite)
- Flags: budget `register`
- Errors: `400 bad-request`, `401 not-authenticated`, `401 webauthn-failed`, `403 method-not-allowed`, `404 invite-invalid`, `409 passkey-is-security-key`, `409 security-key-limit`, `409 wrong-state`
- Source: `apps/api/src/staff/invites.ts`

##### `POST /staff/v1/invites/accept/:token/key/start`

- Auth: public (public-invite)
- Flags: budget `start`
- Errors: `400 bad-request`, `401 not-authenticated`, `403 method-not-allowed`, `404 invite-invalid`, `409 wrong-state`
- Source: `apps/api/src/staff/invites.ts`

##### `POST /staff/v1/invites/accept/:token/pgp/finish`

- Auth: public (public-invite)
- Flags: budget `register`
- Errors: `400 bad-request`, `400 challenge-expired`, `401 code-invalid`, `401 not-authenticated`, `403 origin-refused`, `404 invite-invalid`, `409 key-in-use`, `409 key-unavailable`, `409 wrong-state`
- Source: `apps/api/src/staff/invites.ts`

##### `POST /staff/v1/invites/accept/:token/pgp/start`

- Auth: public (public-invite)
- Flags: budget `start`
- Errors: `400 (dynamic)`, `400 bad-request`, `400 key-expired`, `403 origin-refused`, `404 invite-invalid`, `409 wrong-state`
- Source: `apps/api/src/staff/invites.ts`

#### /staff/v1/liens

##### `GET /staff/v1/liens/:id`

- Auth: staff `disputes.handle`: owner, senior, mod
- Errors: `404 not-found`
- Source: `apps/api/src/disputes/lienRoutes.ts`
- Source note: `GET /staff/v1/liens/:id` (`disputes.handle`): the lien's figures, its recoveries and rate requests.

##### `POST /staff/v1/liens/:id/collect`

- Auth: staff `disputes.handle`: owner, senior, mod
- Flags: key tap
- Errors: `400 bad-request`, `403 forbidden`, `403 tap-invalid`, `404 not-found`, `409 request-pending`, `409 wrong-state`
- Source: `apps/api/src/disputes/lienGrace.ts`
- Source note: `POST /staff/v1/liens/:id/collect { tapId, rateBps?, rateReason? }` (`disputes.handle`: the moderator who ruled, or a senior moderator / the owner): switches the lien to collecting, early or after the lapse, with a `lien-collect` key tap bound to the lien and the share entered (money starts to move). Owner addition 5:51 PM: a share under 100% (with its reason) becomes the lien's pending rate request (lien.ts `proposeLienRate`), for a senior to approve (no tap since 5:53 PM); 100% applies until then. Logged `lien.collect-started`; the person owed is alerted (`lien-collecting`).

##### `POST /staff/v1/liens/:id/escalate`

- Auth: staff `disputes.handle`: owner, senior, mod
- Errors: `400 bad-request`, `403 forbidden`, `404 not-found`, `409 wrong-state`
- Source: `apps/api/src/disputes/lienGrace.ts`
- Source note: `POST /staff/v1/liens/:id/escalate {}` (the same people, after the lapse): sends it to a senior moderator or the owner (their queue lists it, as a comply lapse; each is alerted and pushed). Logged `lien.grace-escalated`. Nobody acting for LIEN_LAPSE_ESCALATE_HOURS, or a moderator who left, escalates it by itself (`runLienGraceEscalations`).

##### `POST /staff/v1/liens/:id/paid-off-platform`

- Auth: staff `disputes.handle`: owner, senior, mod
- Flags: key tap
- Errors: `400 bad-request`, `403 forbidden`, `403 tap-invalid`, `404 not-found`, `409 lien-recovery-in-flight`, `409 wrong-state`
- Source: `apps/api/src/disputes/lienGrace.ts`
- Source note: `POST /staff/v1/liens/:id/paid-off-platform { tapId }` (the same people, `lien-paid-off-platform` tap): ends any active lien as settled off the platform (review item 3).

##### `POST /staff/v1/liens/:id/rate`

- Auth: staff `disputes.handle`: owner, senior, mod
- Errors: `400 bad-request`, `404 not-found`, `409 lien-in-grace`, `409 request-pending`, `409 wrong-state`
- Source: `apps/api/src/disputes/lienRoutes.ts`
- Source note: `POST /staff/v1/liens/:id/rate { rateBps, reason }` (`disputes.handle`): a moderator proposes a new rate; a reason is always required (owner: "if they change it at all"). Pending until decided; the current rate (default 100%, owner 26 Nov 2026) applies meanwhile. One pending request per lien (409 `request-pending`).

##### `POST /staff/v1/liens/:id/rate/:req/approve`

- Auth: staff `rulings.approve`: owner, senior
- Errors: `400 bad-request`, `403 forbidden`, `404 not-found`, `409 review-chat-first`, `409 wrong-state`
- Source: `apps/api/src/disputes/lienRoutes.ts`
- Source note: `POST /staff/v1/liens/:id/rate/:req/approve {}` (`rulings.approve`): a senior moderator or the owner, never the proposer (403 `forbidden`); sets the lien's rate. Owner change 26 Nov 2026 5:53 PM: no key tap (it was a `lien-rate` tap); the senior reviews the dispute's chat first (opening the request is logged `lien.rate-review-opened`).

##### `POST /staff/v1/liens/:id/rate/:req/reject`

- Auth: staff `rulings.approve`: owner, senior
- Errors: `400 bad-request`, `403 forbidden`, `404 not-found`, `409 wrong-state`
- Source: `apps/api/src/disputes/lienRoutes.ts`
- Source note: `POST /staff/v1/liens/:id/rate/:req/reject {}` (`rulings.approve`): never the proposer. Each is logged (`lien.rate-*`); the reason stays in `lien_rate_requests`, never in the log. The staff site shows the lien and its requests on the case (ModCase.tsx `LienPanel`).

##### `POST /staff/v1/liens/:id/uncollectible`

- Auth: staff `settings.write`: owner
- Flags: key tap
- Errors: `400 bad-request`, `403 tap-invalid`, `404 not-found`, `409 wrong-state`
- Source: `apps/api/src/disputes/lienRoutes.ts`

#### /staff/v1/limit-recommendations

##### `GET /staff/v1/limit-recommendations`

- Auth: staff `rulings.approve`: owner, senior
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/staff/limits.ts`
- Source note: `GET /staff/v1/limit-recommendations` (perm `rulings.approve`) → the waiting ones, oldest first, with the reason, for the decider.

#### /staff/v1/log

##### `GET /staff/v1/log`

- Auth: staff `log.read.cases`: owner, senior, mod
- Flags: paged
- Errors: `400 bad-request`
- Source: `apps/api/src/staff/activityLog.ts`
- Source note: `GET /staff/v1/log`: entries newest first, filtered by trade code, actor, kind and date, 50 a page (`before`). Declared `log.read.cases` (senior moderators and moderators: the staff scope of `queryLog`, disputed trades only and never staff, settings, owner, site, pay or news entries); a member who also holds `log.read.all` (the owner) reads everything.

##### `GET /staff/v1/log/active-disputes`

- Auth: staff `log.read.cases`: owner, senior, mod
- Flags: paged
- Errors: `400 bad-request`, `404 not-found`
- Source: `apps/api/src/staff/activityLog.ts`
- Source note: `GET /staff/v1/log/active-disputes`: the board's "Active disputes" list, newest opened first, 100 a page (`before`: the last code of the page before; review m7).

##### `GET /staff/v1/log/filters`

- Auth: staff `log.read.cases`: owner, senior, mod
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/staff/activityLog.ts`
- Source note: `GET /staff/v1/log/filters`: the actors and kinds the filters offer, in the reader's scope.

##### `GET /staff/v1/log/integrity`

- Auth: staff `log.read.all`: owner
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/staff/activityLog.ts`
- Source note: `GET /staff/v1/log/integrity` (`log.read.all`, the owner): what the page shows on load, the entry count, the newest entry's id and the moderation process's log alarm (`site_flags.log_alarm`). It re-hashes nothing (review m7).

##### `POST /staff/v1/log/integrity/check`

- Auth: staff `log.read.all`: owner
- Errors: `400 bad-request`
- Source: `apps/api/src/staff/activityLog.ts`
- Source note: `POST /staff/v1/log/integrity/check` (`log.read.all`): the chain check, on the owner's "Check integrity" only. It is the whole check every time (`verifyLogChain` from the first row, never from a checkpoint), so it is exactly as strong as the old check on every load: a check from a checkpoint trusts every row before it, and someone who rewrites old rows and re-chains them up to the checkpoint would pass it. The continuous watch stays the moderation process's own checkpointed check (Task 14), which raises `log_alarm`.

#### /staff/v1/login

##### `POST /staff/v1/login/pgp/finish`

- Auth: public (public-login)
- Flags: budget `start`
- Errors: `400 (dynamic)`, `400 bad-request`, `400 challenge-expired`, `401 code-invalid`, `401 not-authenticated`, `403 account-disabled`, `403 method-not-allowed`, `403 origin-refused`, `403 outside-login-hours`, `409 key-in-use`, `409 key-unavailable`, `429 slow-down`
- Source: `apps/api/src/auth/pgp.ts`

##### `POST /staff/v1/login/pgp/start`

- Auth: public (public-login)
- Flags: budget `start`
- Errors: `400 (dynamic)`, `400 bad-request`, `400 key-expired`, `400 key-unreadable`, `403 origin-refused`, `429 slow-down`
- Source: `apps/api/src/auth/pgp.ts`

##### `POST /staff/v1/login/security-key/finish`

- Auth: public (public-login)
- Flags: budget `start`
- Errors: `400 bad-request`, `400 challenge-expired`, `401 not-authenticated`, `401 webauthn-failed`, `403 account-disabled`, `403 method-not-allowed`, `403 outside-login-hours`, `429 slow-down`
- Source: `apps/api/src/auth/webauthn.ts`

##### `POST /staff/v1/login/security-key/start`

- Auth: public (public-login)
- Flags: budget `start`
- Errors: `400 bad-request`, `403 method-not-allowed`
- Source: `apps/api/src/auth/webauthn.ts`

#### /staff/v1/logout

##### `POST /staff/v1/logout`

- Auth: public (public-login)
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/auth/sessions.ts`
- Source note: `POST /staff/v1/logout` (never 401, clears the staff cookie);

#### /staff/v1/me

##### `GET /staff/v1/me`

- Auth: staff `self`: owner, senior, mod, helper
- Errors: `401 not-authenticated`
- Source: `apps/api/src/staff/login.ts`
- Source note: `GET /staff/v1/me` → `{ tradeTag, role, nav, grants, sessionEndsAt }`, where `sessionEndsAt` is the earliest of the idle limit, the absolute limit and the end of the login window.

#### /staff/v1/members

##### `GET /staff/v1/members`

- Auth: staff `staff.manage`: owner
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/staff/members.ts`
- Source note: `GET /staff/v1/members` → `{ members }`: every staff member who was not removed, the owner included, then every invite still waiting (status `waiting`, with `expiresAt`).

##### `DELETE /staff/v1/members/:id`

- Auth: staff `staff.manage`: owner
- Flags: key tap
- Errors: `400 bad-request`, `403 tap-invalid`, `404 not-found`, `409 owner-protected`
- Source: `apps/api/src/staff/members.ts`
- Source note: `DELETE /staff/v1/members/:id` → 204: removed (spec 6.6, "add, remove and switch off"): switched off for good, gone from the list, never switched on again; the row and the log stay.

##### `PUT /staff/v1/members/:id/grants`

- Auth: staff `staff.manage`: owner
- Flags: key tap
- Errors: `400 bad-request`, `403 tap-invalid`, `404 not-found`, `409 owner-protected`
- Source: `apps/api/src/staff/members.ts`

##### `PUT /staff/v1/members/:id/hours`

- Auth: staff `staff.manage`: owner
- Errors: `400 bad-request`, `404 not-found`, `409 owner-protected`
- Source: `apps/api/src/staff/members.ts`
- Source note: `PUT /staff/v1/members/:id/hours { hours }` → `{ hours }` (`validateHours`; 400 `bad-request`).

##### `POST /staff/v1/members/:id/reset-security`

- Auth: staff `staff.manage`: owner
- Flags: key tap
- Errors: `400 bad-request`, `403 forbidden`, `403 tap-invalid`, `404 not-found`, `409 owner-protected`
- Source: `apps/api/src/staff/invites.ts`
- Source note: methods." `POST /staff/v1/members/:id/reset-security { inviteId, token, expiresAt, tapId }` → 201 `{ inviteId, link, expiresAt }`: the owner's browser makes the link as for an invite, and his tap `reset-staff-security` binds the person, the link's id, the token's hash and the expiry. In one transaction: the person's security keys, passkeys, PGP keys and known devices are deleted (a found or stolen key must not work again), the account is disabled until the link is used, their open cases go back to the queue, an earlier open reset link of theirs ends, and `staff.security-reset` is logged; then …

##### `PUT /staff/v1/members/:id/role`

- Auth: staff `staff.manage`: owner
- Flags: key tap
- Errors: `400 bad-request`, `403 tap-invalid`, `404 not-found`, `409 owner-protected`, `409 two-factors-required`
- Source: `apps/api/src/staff/members.ts`
- Source note: `PUT /staff/v1/members/:id/role { role, tapId }` (tap `set-role`) → `{ role }`. A senior or mod role needs two usable credentials of any kinds (owner Jess, 2 Dec 2026; 409 `two-factors-required`). Rulings and approvals are tapped with a security key or a passkey.

##### `POST /staff/v1/members/:id/switch-off`

- Auth: staff `staff.manage`: owner
- Errors: `404 not-found`, `409 owner-protected`, `409 wrong-state`
- Source: `apps/api/src/staff/members.ts`
- Source note: `POST /staff/v1/members/:id/switch-off` → `{ status: 'switched-off' }`: at once, no tap (it only removes power): `accounts.disabled_at` and `switched_off_at` set and logged in one transaction, then every session ended (`endAllSessions` with the app's bus). Already off: 409 `wrong-state`.

##### `POST /staff/v1/members/:id/switch-on`

- Auth: staff `staff.manage`: owner
- Flags: key tap
- Errors: `400 bad-request`, `403 tap-invalid`, `404 not-found`, `409 owner-protected`, `409 two-factors-required`, `409 wrong-state`
- Source: `apps/api/src/staff/members.ts`
- Source note: `POST /staff/v1/members/:id/switch-on { tapId }` (tap `switch-on`, bound to the person and their current role) → `{ status: 'active' }`. The person must hold two usable credentials of any kinds (owner Jess, 2 Dec 2026, replacing D-070; 409 `two-factors-required`, the tap left unused).

#### /staff/v1/news

##### `GET /staff/v1/news`

- Auth: staff `site.control`: owner
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/staff/news.ts`
- Source note: `GET /staff/v1/news` → `{ items }` (Plan 4 Task 16, for the owner's NewsEditor: the staff site may reach only its own origin, so it cannot read the trader API's list).

##### `POST /staff/v1/news`

- Auth: staff `site.control`: owner
- Flags: key tap
- Errors: `400 bad-request`, `403 tap-invalid`
- Source: `apps/api/src/staff/news.ts`
- Source note: Plan 4 Task 28 on the staff API (perm `site.control`, so only the owner): `POST /staff/v1/news

##### `PUT /staff/v1/news/:id`

- Auth: staff `site.control`: owner
- Flags: key tap
- Errors: `400 bad-request`, `403 tap-invalid`, `404 not-found`
- Source: `apps/api/src/staff/news.ts`
- Source note: { title, body, tapId }` → 201 the message; `PUT /staff/v1/news/:id { title, body, tapId }` → the message (404 `not-found`); review p4t22 m2 (lead default): both are tapped (`news-publish`, bound to the message id, null for a new one, and the title and body as sent);

##### `DELETE /staff/v1/news/:id`

- Auth: staff `site.control`: owner
- Errors: `404 not-found`
- Source: `apps/api/src/staff/news.ts`
- Source note: `DELETE /staff/v1/news/:id` → 204 (404 `not-found`). Each change is appended to the activity log

#### /staff/v1/owner

##### `GET /staff/v1/owner/alerts`

- Auth: staff `self`: owner, senior, mod, helper
- Flags: paged
- Errors: `400 bad-request`
- Source: `apps/api/src/staff/ownerAlerts.ts`
- Source note: `GET /staff/v1/owner/alerts[?before=<cursor>]` → `{ items, unread, next }`: 50 at a time, newest first; each `{ id, kind, message, detail, createdAt, seenAt }` (`message` is the alert's own sentence when it has one); `unread` counts every unseen one (the shell's badge).

##### `POST /staff/v1/owner/alerts/:id/read`

- Auth: staff `self`: owner, senior, mod, helper
- Errors: `404 not-found`
- Source: `apps/api/src/staff/ownerAlerts.ts`
- Source note: `POST /staff/v1/owner/alerts/:id/read` → 204 (404 for an id that is not the owner's).

##### `POST /staff/v1/owner/alerts/read-all`

- Auth: staff `self`: owner, senior, mod, helper
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/staff/ownerAlerts.ts`
- Source note: `POST /staff/v1/owner/alerts/read-all` → 204. Marking read is logged `staff.alert-seen` when it changes anything (lead review 7 Nov M1: a stolen session cannot silence alerts unseen), with the alert's kind, or for read-all how many (review OA2).

##### `GET /staff/v1/owner/keys`

- Auth: staff `self`: owner, senior, mod, helper
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/staff/ownerKeys.ts`
- Source note: `GET /staff/v1/owner/keys` → `{ keys: [{ id, label, createdAt, lastUsedAt, keyCheckCode }] }` (the attested security keys; `id` is what DELETE takes).

##### `POST /staff/v1/owner/keys/finish`

- Auth: staff `self`: owner, senior, mod, helper
- Flags: key tap, budget `register`
- Errors: `400 bad-request`, `400 challenge-expired`, `401 not-authenticated`, `401 webauthn-failed`, `403 method-not-allowed`, `403 tap-invalid`, `409 both-owner-keys-required`, `409 passkey-is-security-key`, `409 security-key-limit`
- Source: `apps/api/src/staff/ownerKeys.ts`
- Source note: `POST /staff/v1/owner/keys/finish { challengeId, response, tapId, secondTapId, label? }` → 201 `{ id, keyCheckCode }`: the registration is verified, then, in one transaction with the owner's account row locked, the challenge is used, two taps `add-owner-key` by two different existing owner keys are consumed (owner G4: both keys; 409 `both-owner-keys-required`) (`credentialId` = the new key's base64url id, `publicKeySha256` = hex SHA-256 of its COSE public key), the key is stored and `owner.key-added` logged. A refused tap rolls all of it back, so the person can tap again.

##### `POST /staff/v1/owner/keys/start`

- Auth: staff `self`: owner, senior, mod, helper
- Flags: budget `start`
- Errors: `401 not-authenticated`, `403 method-not-allowed`
- Source: `apps/api/src/staff/ownerKeys.ts`
- Source note: `POST /staff/v1/owner/keys/start` → `{ challengeId, options }` (an attested security key on the owner's allowlist; 5 minutes).

#### /staff/v1/past-rep

##### `GET /staff/v1/past-rep`

- Auth: staff `reputation.review`: owner, senior, mod
- Flags: paged
- Errors: `400 bad-request`
- Source: `apps/api/src/staff/pastrep.ts`
- Source note: `GET /staff/v1/past-rep?status=signed|approved&cursor=&name=` (perm `reputation.review`; default `signed`) → `StaffPastRepPage`, at most PAST_REP_LIST_MAX a page. The queue (`signed`) is oldest first by filing; the approved claims, which only grow, newest first by approval (review M1), so the newest is always on the first page. `cursor` is the previous page's `next`; `name` keeps the traders whose Trade Tag starts with it (case-insensitive, wildcards taken literally). No key, signature, challenge text or user ID: the grouped fingerprint and the key id are all staff compare, with the full link …

##### `POST /staff/v1/past-rep/:id/approve`

- Auth: staff `reputation.review`: owner, senior, mod
- Errors: `400 bad-request`, `400 confirm-fingerprint`, `400 confirm-profile`, `403 reviewer-own-key`, `404 not-found`, `409 wrong-state`
- Source: `apps/api/src/staff/pastrep.ts`
- Source note: `POST /staff/v1/past-rep/:id/approve { fingerprintSeen: true, profileSeen: true, tradesSeen }` (`reputation.review`): 400 `confirm-fingerprint` unless `fingerprintSeen` is exactly true (P5-A23), 400 `confirm-profile` unless `profileSeen` is (review M2, lead call: the archived page is the trader's profile on the claimed site); 403 `reviewer-own-key` when the claim's key is one of the reviewer's own PGP login keys (review M3, lead call); `tradesSeen` a whole number from 1 to the claimed count (lead default: a moderator never verifies more than the trader claimed; owner question). A `signed` …

##### `POST /staff/v1/past-rep/:id/reject`

- Auth: staff `reputation.review`: owner, senior, mod
- Errors: `400 bad-request`, `403 reviewer-own-key`, `404 not-found`, `409 wrong-state`
- Source: `apps/api/src/staff/pastrep.ts`

##### `POST /staff/v1/past-rep/:id/revoke`

- Auth: staff `reputation.revoke`: owner, senior
- Errors: `400 bad-request`, `403 reviewer-own-key`, `404 not-found`, `409 wrong-state`
- Source: `apps/api/src/staff/pastrep.ts`

##### `PUT /staff/v1/past-rep/:id/verified-usd`

- Auth: staff `reputation.verify`: owner, senior
- Errors: `400 bad-request`, `403 forbidden`, `404 not-found`, `409 not-live`
- Source: `apps/api/src/staff/pastrep.ts`
- Source note: `PUT /staff/v1/past-rep/:id/verified-usd { usdCents }` (perm `reputation.verify`: senior moderators and the owner, owner 2026-11-02) sets a live past-reputation claim's verified dollar figure in whole US cents, at most $100,000 (owner Q58); `usdCents: null` clears it. Only through `setVerifiedPastRepUsd`, with the signed-in staff member's role from the database. The activity log gets the claim id and whether it was cleared, never the figure, in the same transaction. Answers: 200 `{ ok: true }`; 400 `bad-request` (a bad body or amount); 404 `not-found`; 409 `not-live` (revoked, removed or …

#### /staff/v1/pay

##### `GET /staff/v1/pay`

- Auth: staff `self`: owner, senior, mod, helper
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/staff/pay.ts`
- Source note: `GET /staff/v1/pay` (self): one's own pay page (unpaid items, payouts, shifts, addresses, and their own rate: `myPayRate`);

##### `POST /staff/v1/pay/addresses`

- Auth: staff `self`: owner, senior, mod, helper
- Flags: key tap
- Errors: `400 address-invalid`, `400 bad-request`, `403 tap-invalid`, `409 address-exists`, `409 too-many-addresses`
- Source: `apps/api/src/staff/pay.ts`
- Source note: `POST /staff/v1/pay/addresses` `{ address, tapId }` (self, tap `payout-address` bound to the address): 400 `address-invalid` for an address that is not a standard address on this network,

##### `DELETE /staff/v1/pay/addresses/:id`

- Auth: staff `self`: owner, senior, mod, helper
- Errors: `404 address-unknown`
- Source: `apps/api/src/staff/pay.ts`
- Source note: 409 `address-exists`, 409 `too-many-addresses`; `DELETE /staff/v1/pay/addresses/:id` (self);

##### `GET /staff/v1/pay/clock-out`

- Auth: staff `self`: owner, senior, mod, helper
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/staff/pay.ts`
- Source note: `GET /staff/v1/pay/clock-out` (self): the clock-out sheet's figures;

##### `POST /staff/v1/pay/clock-out`

- Auth: staff `self`: owner, senior, mod, helper
- Errors: `400 address-required`, `400 bad-request`, `400 quote-invalid`, `404 address-unknown`, `409 quote-changed`, `409 quote-expired`
- Source: `apps/api/src/staff/pay.ts`
- Source note: `POST /staff/v1/pay/clock-out` `{ addressId? }` (self): the correct clock-out (logs out);

##### `GET /staff/v1/pay/settings`

- Auth: staff `settings.write`: owner
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/staff/pay.ts`

##### `PUT /staff/v1/pay/settings`

- Auth: staff `settings.write`: owner
- Flags: key tap
- Errors: `400 bad-request`, `403 tap-invalid`
- Source: `apps/api/src/staff/pay.ts`
- Source note: `GET` and `PUT /staff/v1/pay/settings` (settings.write, the owner; tap `pay-settings`);

##### `GET /staff/v1/pay/staff`

- Auth: staff `earnings.read`: owner
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/staff/pay.ts`
- Source note: `GET /staff/v1/pay/staff` (earnings.read, the owner): each member's unpaid net and whether they owe (the clawback debt kept when someone leaves). Boards (docs/design-12nov/backlog.md section 4): StaffMyPay draws the clock-out sheet and the MyPay page (apps/staff-web ClockOut.tsx and screens/MyPay.tsx), StaffPaySetup the owner's pay settings and who is owed.

##### `PUT /staff/v1/pay/staff/:id`

- Auth: staff `settings.write`: owner
- Flags: key tap
- Errors: `400 bad-request`, `403 tap-invalid`, `404 not-found`
- Source: `apps/api/src/staff/pay.ts`

##### `GET /staff/v1/pay/staff/:id/audit`

- Auth: staff `earnings.read`: owner
- Errors: `400 bad-request`, `404 not-found`
- Source: `apps/api/src/staff/pay.ts`

#### /staff/v1/performance

##### `GET /staff/v1/performance`

- Auth: staff `perf.read`: owner
- Errors: `400 bad-request`
- Source: `apps/api/src/staff/performance.ts`
- Source note: `GET /staff/v1/performance?period=30d|90d|all` (default 30d) → `{ period, firstResponseH, people: [{ id, name, role, ...PersonMetrics }] }`: every staff member who can handle disputes (senior moderators, moderators, the owner), in the board's order.

##### `GET /staff/v1/performance/:id/weeks`

- Auth: staff `perf.read`: owner
- Errors: `404 not-found`
- Source: `apps/api/src/staff/performance.ts`
- Source note: `GET /staff/v1/performance/:id/weeks` → `{ id, name, role, firstResponseH, from, summary, weeks }`: the last 8 weeks (Monday UTC) for the Show chart panel, `summary` over those weeks. 404 `not-found` for anyone who is not such a staff member.

#### /staff/v1/price-health

##### `GET /staff/v1/price-health`

- Auth: staff `stats.read`: owner
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/staff/priceHealth.ts`
- Source note: `GET /staff/v1/price-health` (stats.read: the owner) → the owner dashboard's Price health data (`priceHealthBody`). It moved here from the trader API's `/v1/owner/price-health`: the owner uses only the staff site (owner Q13, 6 Nov 2026).

#### /staff/v1/revenue

##### `GET /staff/v1/revenue`

- Auth: staff `earnings.read`: owner
- Errors: `400 bad-request`
- Source: `apps/api/src/staff/revenue.ts`
- Source note: `GET /staff/v1/revenue?by=day|month&from=YYYY-MM-DD&to=YYYY-MM-DD` (UTC days, inclusive). `by` defaults to `month`; `to` to today; `from` to 30 days before `to` by day, or the first of the month eleven months before `to` by month. A range over 366 days by day or 3,660 by month, `from` after `to`, or a malformed value is 400 `bad-request`.

#### /staff/v1/review-disputes

##### `GET /staff/v1/review-disputes`

- Auth: staff `reputation.review`: owner, senior, mod
- Flags: paged
- Errors: `400 bad-request`
- Source: `apps/api/src/staff/reviewDisputes.ts`
- Source note: `GET /staff/v1/review-disputes?after` → `{ items: StaffReviewDispute[], next }`: the open disputes, oldest first, 50 a page: the review (stars, phrases, trade badges, note, method, month, the writer's side), the subject's reason and the trade code while the trade still exists. Never either trader's name.

##### `POST /staff/v1/review-disputes/:id/decide`

- Auth: staff `reputation.review`: owner, senior, mod
- Errors: `400 bad-request`, `404 not-found`, `409 dispute-decided`
- Source: `apps/api/src/staff/reviewDisputes.ts`
- Source note: `POST /staff/v1/review-disputes/:id/decide { outcome, reason, remove? }` → `{ ok: true }`: `outcome` is `stands`, `comments-removed` (with `remove: { note?, phrases?, tradeBadges? }`, which must remove something the review has; the stars stay) or `removed`; `reason` at least 20 characters (plan Task 19), kept with the dispute, never logged. 409 `dispute-decided` for a dispute already decided; 400 `bad-request` for a bad body or removal; 404 `not-found`. Logged (`review.dispute-decided`) with the dispute id and the outcome only, in the same transaction.

#### /staff/v1/settings

##### `GET /staff/v1/settings`

- Auth: staff `settings.write`: owner
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/staff/settings.ts`
- Source note: `GET /staff/v1/settings` and `PUT /staff/v1/settings` (perm `settings.write`, the owner). The PUT takes any of `largeTradeLimitUsd` (1–1,000,000), `firstResponseH` (1–72), `appealWindowH` (12–168), `moderatorContactUrl`, `communityMatrixUrl`, `communityTelegramUrl` (https or null), `autoAssignMin` (1–1440) and `autoAssignOn` (true or false; neither needs a tap: they bind no ruling), `minTradeAtomic` (the minimum trade size, owner 2 Dec 2026: XMR atomic units as a decimal string, 1 to 10^12; no tap, it binds no ruling), and `tapId` (required when the limit or the appeal window changes) → the …

##### `PUT /staff/v1/settings`

- Auth: staff `settings.write`: owner
- Flags: key tap
- Errors: `400 bad-request`, `403 tap-invalid`
- Source: `apps/api/src/staff/settings.ts`
- Source note: The `PUT /staff/v1/settings` body: some of the fields (at least one) and an optional `tapId`.

#### /staff/v1/setup

##### `POST /staff/v1/setup/account`

- Auth: public (public-setup)
- Errors: `400 bad-request`, `400 login-name-invalid`, `400 names-same`, `400 trade-tag-invalid`, `400 trade-tag-reserved`, `401 not-authenticated`, `404 setup-locked`, `409 names-unavailable`
- Source: `apps/api/src/staff/ownerSetup.ts`
- Source note: `POST /staff/v1/setup/account { tradeTag, loginName }` → 201: the pending owner account (`kind 'owner'`, disabled, so it cannot log in yet), replacing an earlier pending one;

##### `POST /staff/v1/setup/code`

- Auth: public (public-setup)
- Errors: `400 bad-request`, `401 code-invalid`, `404 setup-locked`, `429 slow-down`
- Source: `apps/api/src/staff/ownerSetup.ts`
- Source note: `POST /staff/v1/setup/code { code }` → a 30-minute setup cookie (`__Host-x2f_setup`); 10 tries an hour, globally; a wrong code is 401 `code-invalid` and the code stays valid;

##### `POST /staff/v1/setup/finish`

- Auth: public (public-setup)
- Errors: `400 bad-request`, `401 not-authenticated`, `403 account-disabled`, `403 outside-login-hours`, `404 setup-locked`, `409 owner-needs-pgp`, `409 owner-needs-two-keys`
- Source: `apps/api/src/staff/ownerSetup.ts`
- Source note: `POST /staff/v1/setup/finish { deviceLabel }` → `{ keyCheckCodes }`: in one transaction, `ownerReady`, the account enabled, its `staff_members` row (owner, hours "any"), `locked_at`, the owner's staff session, then `owner.setup-completed` last. Every route but `code` needs the setup cookie (401 `not-authenticated`).

##### `POST /staff/v1/setup/key/finish`

- Auth: public (public-setup)
- Errors: `400 bad-request`, `400 challenge-expired`, `401 not-authenticated`, `401 webauthn-failed`, `403 method-not-allowed`, `404 setup-locked`, `409 passkey-is-security-key`, `409 security-key-limit`
- Source: `apps/api/src/staff/ownerSetup.ts`

##### `POST /staff/v1/setup/key/start`

- Auth: public (public-setup)
- Errors: `400 bad-request`, `401 not-authenticated`, `403 method-not-allowed`, `404 setup-locked`
- Source: `apps/api/src/staff/ownerSetup.ts`

##### `POST /staff/v1/setup/pgp/finish`

- Auth: public (public-setup)
- Errors: `400 bad-request`, `400 challenge-expired`, `401 code-invalid`, `401 not-authenticated`, `403 origin-refused`, `404 setup-locked`, `409 key-in-use`, `409 key-unavailable`
- Source: `apps/api/src/staff/ownerSetup.ts`

##### `POST /staff/v1/setup/pgp/start`

- Auth: public (public-setup)
- Errors: `400 (dynamic)`, `400 bad-request`, `400 key-expired`, `401 not-authenticated`, `403 origin-refused`, `404 setup-locked`
- Source: `apps/api/src/staff/ownerSetup.ts`

#### /staff/v1/site

##### `GET /staff/v1/site`

- Auth: staff `site.control`: owner
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/staff/site.ts`
- Source note: `GET /staff/v1/site` → the full state with `logAlarm` (`StaffSiteState`; builder addition). Every staff site answer below is that same state.

##### `POST /staff/v1/site/auto-close/resume`

- Auth: staff `site.control`: owner
- Errors: `400 bad-request`
- Source: `apps/api/src/staff/site.ts`
- Source note: `POST /staff/v1/site/auto-close/resume {}` (security review 8 Nov M1): turns the 60-day close (accountInactivity.ts) back on after a pass that hit its cap switched it off (`auto_close_off_at`). A request that changes nothing (stop while stopped, removing no banner, resuming a close that is on) consumes its tap but writes no log entry.

##### `PUT /staff/v1/site/banner`

- Auth: staff `site.control`: owner
- Flags: key tap
- Errors: `400 bad-request`, `400 banner-too-long`, `403 tap-invalid`
- Source: `apps/api/src/staff/site.ts`
- Source note: `PUT /staff/v1/site/banner { text, kind: 'info' | 'warning', tapId }` (review p4t22 m2, lead default: tap intent `banner-publish`, bound to the kind and the text as sent): over 140

##### `DELETE /staff/v1/site/banner`

- Auth: staff `site.control`: owner
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/staff/site.ts`
- Source note: characters → 400 `banner-too-long`; `DELETE /staff/v1/site/banner` → 204 (untapped).

##### `PUT /staff/v1/site/maintenance`

- Auth: staff `site.control`: owner
- Flags: key tap
- Errors: `400 bad-request`, `403 tap-invalid`
- Source: `apps/api/src/staff/site.ts`
- Source note: `PUT /staff/v1/site/maintenance { on, message?, kind?, backBy?, tapId }` (on: review p4t22 m2, lead default, tap intent `maintenance-on`, bound to the kind, the message and backBy as sent; off: no tap): on sets `maintenance_since` (kept if already on, so the timers shift by the whole maintenance), the message, the kind and when it should be back; off clears them all. The kind is `planned` or `unplanned` and required (owner G19: no default, "emergency" is known only internally and is no kind). `backBy` (an ISO time after now, or null) is unplanned's best guess (G19: "our best guess as to when …

##### `PUT /staff/v1/site/maintenance/planned`

- Auth: staff `site.control`: owner
- Flags: key tap
- Errors: `400 bad-request`, `403 tap-invalid`
- Source: `apps/api/src/staff/site.ts`
- Source note: `PUT /staff/v1/site/maintenance/planned { startsAt, endsAt, message?, tapId }` (review p4t22 N2, lead default: tap intent `maintenance-planned`, bound to the start, end and message as sent; a planned switch-on that inherits the plan's message binds that message) (owner G19: "we will plan it and try and give 24-hour notice"): announces a planned maintenance, shown to every

##### `DELETE /staff/v1/site/maintenance/planned`

- Auth: staff `site.control`: owner
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/staff/site.ts`

##### `POST /staff/v1/site/resume`

- Auth: staff `site.control`: owner
- Flags: key tap
- Errors: `400 bad-request`, `403 tap-invalid`
- Source: `apps/api/src/staff/site.ts`
- Source note: `POST /staff/v1/site/resume { tapId }` (tap intent `resume-trading`).

##### `POST /staff/v1/site/stop`

- Auth: staff `site.control`: owner
- Flags: key tap
- Errors: `400 bad-request`, `403 tap-invalid`
- Source: `apps/api/src/staff/site.ts`
- Source note: `POST /staff/v1/site/stop { tapId }` (tap intent `emergency-stop`): `trading_paused` on and `stopped_at`. Plan 3 then refuses new offers and takes with `trading-paused`; existing trades go on.

#### /staff/v1/starter-limits

##### `GET /staff/v1/starter-limits`

- Auth: staff `settings.write`: owner
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/staff/starterLimits.ts`
- Source note: `GET /staff/v1/starter-limits` → `{ ...StarterSettings, updatedAt }` (`updatedAt`: the latest saved row's time, null while every number is the default).

##### `PUT /staff/v1/starter-limits`

- Auth: staff `settings.write`: owner
- Flags: key tap
- Errors: `400 bad-request`, `403 tap-invalid`
- Source: `apps/api/src/staff/starterLimits.ts`
- Source note: `PUT /staff/v1/starter-limits { ...StarterSettings, tapId }` → the same view after it. 400 `bad-request` (with `field`) for a number out of bounds or stages out of order (`starterLimitsProblem`), 403 `tap-invalid` without a valid tap. Perm `settings.write` (the owner).

#### /staff/v1/stats

##### `GET /staff/v1/stats`

- Auth: staff `stats.read`: owner
- Errors: `400 bad-request`
- Source: `apps/api/src/stats/routes.ts`
- Source note: Plan 7 Task 14: `GET /staff/v1/stats?from&to` (perm `stats.read`: the owner's alone by role, and not grantable) → `StatsReport`, the stored daily aggregate rows (stats/collect.ts) for the range. The staff app answers it `no-store`, like every staff route. Nothing here is public: publication (`publishable`) is the owner's later call.

#### /staff/v1/taps

##### `POST /staff/v1/taps/:id/finish`

- Auth: staff `self`: owner, senior, mod, helper
- Errors: `400 bad-request`, `401 webauthn-failed`, `403 method-not-allowed`, `403 tap-invalid`
- Source: `apps/api/src/staff/keyTap.ts`
- Source note: `{ tapId, options }`. `POST /staff/v1/taps/:id/finish` (perm `self`) `{ response }` → `{ tapId }`. The action route that needs the tap takes `tapId` and calls `consumeKeyTap` with the intent it derives from its own input, so the client cannot get a tap for one action accepted by another. Uses `app.deps` (the staff app's, with the staff origin and relying party).

##### `POST /staff/v1/taps/start`

- Auth: staff `self`: owner, senior, mod, helper
- Errors: `400 bad-request`, `401 not-authenticated`, `403 forbidden`, `403 method-not-allowed`, `429 slow-down`
- Source: `apps/api/src/staff/keyTap.ts`
- Source note: `POST /staff/v1/taps/start` (perm `self`): the body is the intent (`parseKeyTapIntent`); the member must hold the intent's own perm (`tapPermOf`, RV5 m7; else 403 `forbidden`) →

#### /staff/v1/terms

##### `GET /staff/v1/terms`

- Auth: public (public-invite)
- Errors: none beyond the cross-cutting ones
- Source: `apps/api/src/staff/invites.ts`
- Source note: `GET /staff/v1/terms` → `{ version }`: the Terms version to accept (the trader API's `GET /v1/terms`);

#### /staff/v1/tickets

##### `GET /staff/v1/tickets`

- Auth: staff `tickets.handle`: owner (or granted)
- Errors: `400 bad-request`
- Source: `apps/api/src/tickets/staffRoutes.ts`
- Source note: `GET /staff/v1/tickets?category` → `{ items: { id, category, status, createdAt, updatedAt, waiting, taken }[] }`: every ticket not closed, oldest first (`waiting`: whose turn it is, `trader` or `staff`; `taken`: `me`, `other` or null). `category` filters to one of TICKET_CATEGORIES (else 400).

##### `GET /staff/v1/tickets/:id`

- Auth: staff `tickets.handle`: owner (or granted)
- Errors: `403 forbidden-case`, `404 not-found`
- Source: `apps/api/src/tickets/staffRoutes.ts`
- Source note: `GET /staff/v1/tickets/:id` → the case: `{ id, category, status, tradeCode, createdAt, updatedAt, messages: { from, body, at, mine }[] }`.

##### `POST /staff/v1/tickets/:id/close`

- Auth: staff `tickets.handle`: owner (or granted)
- Errors: `403 forbidden-case`, `404 not-found`
- Source: `apps/api/src/tickets/staffRoutes.ts`
- Source note: `POST /staff/v1/tickets/:id/close` → the case, `closed`.

##### `POST /staff/v1/tickets/:id/messages`

- Auth: staff `tickets.handle`: owner (or granted)
- Errors: `400 bad-request`, `403 forbidden-case`, `404 not-found`, `409 ticket-closed`
- Source: `apps/api/src/tickets/staffRoutes.ts`
- Source note: `POST /staff/v1/tickets/:id/messages { body }` → the case, `answered`. 409 `ticket-closed`.

##### `POST /staff/v1/tickets/:id/release`

- Auth: staff `tickets.handle`: owner (or granted)
- Errors: `403 forbidden-case`, `404 not-found`
- Source: `apps/api/src/tickets/staffRoutes.ts`
- Source note: `POST /staff/v1/tickets/:id/release` → `{ released: true }`: back to the queue. The case routes answer 404 for an unknown id and 403 `forbidden-case` to anyone but the taker.

##### `POST /staff/v1/tickets/:id/take`

- Auth: staff `tickets.handle`: owner (or granted)
- Errors: `404 not-found`, `409 ticket-closed`, `409 ticket-taken`
- Source: `apps/api/src/tickets/staffRoutes.ts`
- Source note: `POST /staff/v1/tickets/:id/take` → the case. 409 `ticket-taken` while another staff member who can still work tickets has it (the owner may take it over); 409 `ticket-closed`.

#### /staff/v1/trades

##### `GET /staff/v1/trades/status`

- Auth: staff `log.read.all`: owner
- Flags: paged
- Errors: `400 bad-request`
- Source: `apps/api/src/staff/tradeStatus.ts`
- Source note: (`GET /staff/v1/trades/status`, log.read.all: the owner only). A trade's status, first that fits:

#### /staff/v1/training

##### `GET /staff/v1/training`

- Auth: staff `training.read`: owner, senior, mod
- Flags: paged
- Errors: `400 bad-request`, `404 not-found`
- Source: `apps/api/src/staff/training.ts`
- Source note: the route guard. Readers never reach it: every reader route (`GET /staff/v1/training`, its

##### `GET /staff/v1/training/:id`

- Auth: staff `training.read`: owner, senior, mod
- Errors: `404 not-found`
- Source: `apps/api/src/staff/training.ts`
- Source note: `before` cursor, and `GET /staff/v1/training/:id`) finds a case by the stored id on its curation row, and only while that curation still fits (`readableById`).

##### `GET /staff/v1/training/review`

- Auth: staff `training.curate`: owner
- Flags: paged
- Errors: `400 bad-request`, `403 forbidden`, `404 not-found`
- Source: `apps/api/src/staff/training.ts`

##### `GET /staff/v1/training/review/:id`

- Auth: staff `training.curate`: owner
- Errors: `403 forbidden`, `404 not-found`
- Source: `apps/api/src/staff/training.ts`

##### `PUT /staff/v1/training/review/:id`

- Auth: staff `training.curate`: owner
- Errors: `400 bad-request`, `403 forbidden`, `404 not-found`, `409 case-changed`
- Source: `apps/api/src/staff/training.ts`

##### `DELETE /staff/v1/training/review/:id`

- Auth: staff `training.curate`: owner
- Errors: `404 not-found`
- Source: `apps/api/src/staff/training.ts`

### Error code catalogue

Every literal `new ApiError(status, code)` in apps/api/src. Body: `{ "error": code, ...extra }`.

| Code | Status | Raised in |
| --- | --- | --- |
| `account-action-unavailable` | 409 | `disputes/rulings.ts` |
| `account-disabled` | 403 | `auth/sessions.ts`, `staff/guard.ts`, `staff/login.ts` |
| `account-limit` | 409 | `trades/take.ts` |
| `account-locked` | 409 | `tickets/compromisedRoutes.ts` |
| `ad-busy` | 409 | `trades/take.ts` |
| `address-exists` | 409 | `staff/pay.ts` |
| `address-integrated` | 400 | `disputes/lienRoutes.ts`, `wallets/routes.ts` |
| `address-invalid` | 400 | `disputes/lienRoutes.ts`, `staff/feeSweep.ts`, `staff/pay.ts`, `wallets/routes.ts` |
| `address-required` | 400 | `staff/pay.ts` |
| `address-unknown` | 404 | `staff/pay.ts` |
| `already-banned` | 409 | `staff/bans.ts` |
| `already-waiting` | 409 | `trades/take.ts` |
| `approval-ended` | 409 | `auth/approval.ts` |
| `attestation-refused` | 409 | `chat/routes.ts`, `trades/identity.ts` |
| `backup-too-large` | 413 | `trades/backupRoutes.ts` |
| `backup-version-stale` | 409 | `trades/backupRoutes.ts` |
| `bad-grant` | 400 | `chat/grants.ts` |
| `bad-key-record` | 400 | `chat/routes.ts` |
| `bad-proof` | 400 | `chat/routes.ts`, `trades/identity.ts` |
| `bad-request` | 400, 411, 413 | `auth/actionInput.ts`, `auth/approval.ts`, `auth/chatKeys.ts`, `auth/deviceBound.ts`, `auth/nameCheck.ts`, `auth/pgp.ts`, `auth/recovery.ts`, `auth/totp.ts`, `auth/webauthn.ts`, `bans.ts`, `chat/grants.ts`, `chat/routes.ts`, `disputes/comply.ts`, `disputes/lienGrace.ts`, `disputes/lienRoutes.ts`, `disputes/routes.ts`, `disputes/rulings.ts`, `disputes/staffRoutes.ts`, `escrowSync/routes.ts`, `feedback/form.ts`, `feedback/mood.ts`, `jabber/routes.ts`, `methods/routes.ts`, `nudge/routes.ts`, `offers/away.ts`, `offers/routes.ts`, `pastrep/routes.ts`, `price/routes.ts`, `proof/blurCheck.ts`, `proofs/routes.ts`, `proofs/staffRoutes.ts`, `push/routes.ts`, `reputation/badgeRoutes.ts`, `reputation/record.ts`, `reviews/routes.ts`, `routes/account.ts`, `routes/accountType.ts`, `routes/team.ts`, `routes/teamAudit.ts`, `staff/accountLookup.ts`, `staff/activityLog.ts`, `staff/bans.ts`, `staff/devices.ts`, `staff/earnings.ts`, `staff/feeOwedRates.ts`, `staff/feeSweep.ts`, `staff/feedback.ts`, `staff/invites.ts`, `staff/keyTap.ts`, `staff/limits.ts`, `staff/members.ts`, `staff/news.ts`, `staff/ownerAlerts.ts`, `staff/ownerSetup.ts`, `staff/pastrep.ts`, `staff/pay.ts`, `staff/performance.ts`, `staff/revenue.ts`, `staff/reviewDisputes.ts`, `staff/settings.ts`, `staff/site.ts`, `staff/starterLimits.ts`, `staff/tradeStatus.ts`, `staff/training.ts`, `stats/routes.ts`, `team/abilities.ts`, `team/limits.ts`, `team/notes.ts`, `tickets/compromisedRoutes.ts`, `tickets/staffRoutes.ts`, `tickets/store.ts`, `tickets/traderRoutes.ts`, `traders/tradedTotal.ts`, `trades/backupRoutes.ts`, `trades/identity.ts`, `trades/list.ts`, `trades/routes.ts`, `trades/take.ts`, `wallets/routes.ts` |
| `bad-site` | 400 | `pastrep/challenge.ts` |
| `bad-url` | 400 | `pastrep/challenge.ts` |
| `banned` | 403 | `auth/sessions.ts` |
| `banner-too-long` | 400 | `staff/site.ts` |
| `below-min-trade` | 409 | `trades/minTrade.ts` |
| `both-owner-keys-required` | 409 | `staff/keyTap.ts` |
| `busy` | 429, 503 | `chat/routes.ts`, `disputes/txProof.ts`, `events/routes.ts`, `limits.ts` |
| `case-changed` | 409 | `staff/training.ts` |
| `challenge-expired` | 400, 409 | `accounts.ts`, `auth/login.ts`, `auth/pgp.ts`, `auth/totp.ts`, `auth/webauthn.ts`, `jabber/routes.ts`, `pastrep/routes.ts`, `routes/team.ts`, `staff/invites.ts`, `staff/ownerKeys.ts`, `staff/ownerSetup.ts` |
| `challenge-used` | 409 | `pastrep/routes.ts` |
| `chat-not-ready` | 409 | `chat/routes.ts` |
| `chat-purged` | 410 | `chat/routes.ts` |
| `chat-unavailable` | 409 | `chat/routes.ts` |
| `code-invalid` | 400, 401 | `auth/pgp.ts`, `auth/totp.ts`, `jabber/routes.ts`, `staff/ownerSetup.ts` |
| `confirm-fingerprint` | 400 | `staff/pastrep.ts` |
| `confirm-invalid` | 403 | `auth/confirm.ts` |
| `confirm-profile` | 400 | `staff/pastrep.ts` |
| `confirm-required` | 403 | `auth/confirm.ts`, `routes/account.ts`, `trades/routes.ts`, `wallets/routes.ts` |
| `credentials-invalid` | 401 | `auth/recovery.ts`, `auth/totp.ts` |
| `device-exists` | 409 | `staff/devices.ts` |
| `device-limit` | 409 | `staff/devices.ts` |
| `dispute-decided` | 409 | `staff/reviewDisputes.ts` |
| `dispute-exists` | 409 | `disputes/routes.ts` |
| `dispute-paused` | 409 | `disputes/rulings.ts` |
| `event-not-allowed` | 400 | `team/perms.ts`, `trades/routes.ts` |
| `fee-owed-changed` | 409 | `disputes/feeOwed.ts`, `trades/take.ts` |
| `fingerprint-claimed` | 409 | `pastrep/routes.ts` |
| `forbidden` | 403 | `disputes/lienGrace.ts`, `disputes/lienRoutes.ts`, `routes/team.ts`, `staff/guard.ts`, `staff/invites.ts`, `staff/keyTap.ts`, `staff/ownerAlerts.ts`, `staff/ownerKeys.ts`, `staff/pastrep.ts`, `staff/training.ts`, `tickets/traderRoutes.ts`, `trades/list.ts` |
| `forbidden-case` | 403 | `disputes/staffRoutes.ts`, `staff/limits.ts`, `tickets/staffRoutes.ts` |
| `freeze-not-allowed` | 409 | `disputes/staffRoutes.ts` |
| `grant-not-needed` | 409 | `chat/grants.ts` |
| `grant-required` | 400 | `chat/grants.ts`, `disputes/routes.ts` |
| `holder-wrap-missing` | 400 | `escrowSync/routes.ts` |
| `identity-conflict` | 409 | `chat/routes.ts`, `trades/identity.ts` |
| `identity-exists` | 409 | `chat/routes.ts`, `trades/identity.ts` |
| `invite-invalid` | 404 | `staff/invites.ts` |
| `jabber-address-invalid` | 400 | `jabber/routes.ts` |
| `jabber-address-unavailable` | 409 | `jabber/routes.ts` |
| `jabber-event-always-on` | 409 | `jabber/routes.ts` |
| `jabber-unavailable` | 503 | `jabber/routes.ts` |
| `key-exists` | 409 | `chat/routes.ts` |
| `key-expired` | 400 | `auth/pgp.ts` |
| `key-in-use` | 409 | `auth/pgp.ts` |
| `key-name-invalid` | 400 | `auth/webauthn.ts` |
| `key-no-signing` | 400 | `pastrep/routes.ts` |
| `key-revoked` | 400 | `auth/pgp.ts` |
| `key-unavailable` | 409 | `bans.ts`, `pastrep/routes.ts` |
| `key-unreadable` | 400 | `auth/pgp.ts` |
| `lane-closed` | 409 | `chat/routes.ts` |
| `lane-not-open` | 409 | `chat/routes.ts` |
| `last-login-method` | 409 | `auth/methods.ts` |
| `last-ruling-key` | 409 | `staff/account.ts` |
| `launch-cap` | 409 | `trades/launchCap.ts` |
| `lien` | 409 | `trades/take.ts` |
| `lien-busy` | 503 | `app.ts` |
| `lien-in-grace` | 409 | `disputes/lienRoutes.ts` |
| `lien-recovery-changed` | 409 | `disputes/recovery.ts` |
| `lien-recovery-in-flight` | 409 | `disputes/lien.ts`, `disputes/lienGrace.ts` |
| `locked` | 429 | `auth/throttle.ts` |
| `login-name-invalid` | 400 | `accounts.ts`, `auth/nameCheck.ts`, `routes/account.ts`, `team/members.ts` |
| `login-name-set` | 409 | `accounts.ts`, `routes/account.ts` |
| `maintenance` | 503 | `site/routes.ts` |
| `member-cannot-sign` | 403 | `team/perms.ts` |
| `method-not-allowed` | 403 | `account/delete.ts`, `auth/login.ts`, `auth/methods.ts`, `auth/pgp.ts`, `auth/recovery.ts`, `auth/webauthn.ts`, `disputes/lienGrace.ts`, `routes/accountType.ts`, `staff/ownerSetup.ts`, `trades/routes.ts` |
| `method-unavailable` | 409 | `offers/routes.ts`, `trades/take.ts` |
| `methods-minimum` | 409 | `auth/methods.ts` |
| `moderation-unavailable` | 502 | `disputes/staffRoutes.ts` |
| `names-same` | 400 | `accounts.ts`, `routes/account.ts` |
| `names-unavailable` | 409 | `accounts.ts`, `routes/account.ts`, `team/members.ts` |
| `no-chat` | 404 | `disputes/staffRoutes.ts` |
| `no-key` | 404, 409 | `chat/routes.ts`, `disputes/staffRoutes.ts` |
| `no-lane` | 404, 409 | `chat/routes.ts`, `disputes/staffRoutes.ts` |
| `no-shared-context` | 403 | `nudge/routes.ts` |
| `no-wallet` | 409 | `trades/take.ts` |
| `node-unavailable` | 503 | `disputes/comply.ts` |
| `not-authenticated` | 401 | `auth/confirm.ts`, `auth/liveSession.ts`, `auth/methods.ts`, `auth/pgp.ts`, `auth/sessions.ts`, `auth/totp.ts`, `auth/webauthn.ts`, `events/routes.ts`, `pastrep/routes.ts`, `routes/account.ts`, `routes/team.ts`, `staff/guard.ts`, `staff/login.ts`, `staff/ownerSetup.ts`, `team/audit.ts` |
| `not-bound` | 409 | `auth/deviceBound.ts` |
| `not-disputable` | 409 | `reviews/routes.ts` |
| `not-enough-trades` | 409 | `trades/take.ts` |
| `not-fee-wallet` | 400 | `staff/feeSweep.ts` |
| `not-found` | 404 | `auth/approval.ts`, `auth/assetLinks.ts`, `auth/chatKeys.ts`, `auth/deviceBound.ts`, `auth/methods.ts`, `auth/recovery.ts`, `auth/webauthn.ts`, `bans.ts`, `chat/routes.ts`, `disputes/comply.ts`, `disputes/lienGrace.ts`, `disputes/lienRoutes.ts`, `disputes/routes.ts`, `disputes/rulings.ts`, `disputes/staffRoutes.ts`, `escrowSync/routes.ts`, `jabber/routes.ts`, `nudge/routes.ts`, `offers/routes.ts`, `pastrep/routes.ts`, `proof/blurCheck.ts`, `proofs/routes.ts`, `proofs/staffRoutes.ts`, `reputation/badgeRoutes.ts`, `reputation/profile.ts`, `reputation/record.ts`, `reviews/routes.ts`, `routes/account.ts`, `routes/team.ts`, `staff/account.ts`, `staff/activityLog.ts`, `staff/bans.ts`, `staff/devices.ts`, `staff/invites.ts`, `staff/limits.ts`, `staff/members.ts`, `staff/news.ts`, `staff/ownerAlerts.ts`, `staff/pastrep.ts`, `staff/pay.ts`, `staff/performance.ts`, `staff/reviewDisputes.ts`, `staff/training.ts`, `team/limits.ts`, `team/memberSessions.ts`, `team/members.ts`, `team/notes.ts`, `tickets/compromisedRoutes.ts`, `tickets/staffRoutes.ts`, `tickets/store.ts`, `tickets/traderRoutes.ts`, `traders/blocks.ts`, `trades/backupRoutes.ts`, `trades/identity.ts`, `trades/routes.ts`, `trades/store.ts`, `trades/take.ts`, `wallets/routes.ts` |
| `not-live` | 409 | `staff/pastrep.ts` |
| `not-refused` | 409 | `disputes/rulings.ts` |
| `not-requested` | 409 | `proofs/routes.ts` |
| `not-reviewable` | 409 | `reviews/routes.ts` |
| `not-vendor` | 403 | `routes/accountType.ts` |
| `offer-busy` | 409 | `trades/take.ts` |
| `origin-refused` | 403 | `auth/origin.ts` |
| `out-of-range` | 409 | `trades/take.ts` |
| `outside-login-hours` | 401, 403 | `auth/sessions.ts`, `routes/team.ts`, `staff/guard.ts`, `staff/login.ts`, `team/audit.ts` |
| `outside-trade-band` | 403 | `team/limits.ts` |
| `own-offer` | 409 | `chat/routes.ts`, `trades/take.ts` |
| `owner-needs-pgp` | 409 | `staff/ownerSetup.ts` |
| `owner-needs-two-keys` | 409 | `staff/account.ts`, `staff/ownerSetup.ts` |
| `owner-only` | 403 | `auth/confirm.ts`, `auth/sessions.ts`, `proofs/routes.ts` |
| `owner-protected` | 409 | `staff/members.ts` |
| `passkey-is-security-key` | 409 | `auth/webauthn.ts` |
| `past-working-hours` | 403 | `team/limits.ts` |
| `price-changed` | 409 | `trades/take.ts` |
| `price-unavailable` | 409, 503 | `price/routes.ts`, `trades/launchCap.ts`, `trades/take.ts` |
| `proof-exists` | 409 | `proofs/routes.ts` |
| `proof-invalid` | 409 | `disputes/comply.ts` |
| `proof-pending` | 409 | `disputes/comply.ts` |
| `proof-replayed` | 409 | `disputes/comply.ts` |
| `quote-changed` | 409 | `staff/pay.ts` |
| `quote-expired` | 409 | `staff/pay.ts` |
| `quote-invalid` | 400 | `staff/pay.ts` |
| `reader-not-assigned` | 400 | `escrowSync/routes.ts` |
| `reason-too-short` | 400 | `disputes/rulings.ts`, `staff/limits.ts` |
| `recovery-address-refused` | 409 | `disputes/lienRoutes.ts`, `wallets/routes.ts` |
| `request-pending` | 409 | `disputes/lienGrace.ts`, `disputes/lienRoutes.ts` |
| `review-chat-first` | 409 | `disputes/lienRoutes.ts` |
| `review-disputed` | 409 | `reviews/routes.ts` |
| `review-exists` | 409 | `reviews/routes.ts` |
| `review-pending` | 409 | `reviews/gate.ts` |
| `reviewer-own-key` | 403 | `staff/pastrep.ts` |
| `same-person` | 409 | `disputes/rulings.ts`, `staff/limits.ts` |
| `second-method-required` | 403, 409 | `auth/confirm.ts`, `auth/sessions.ts` |
| `security-key-limit` | 409 | `auth/webauthn.ts` |
| `session-proof-invalid` | 401 | `auth/deviceBound.ts` |
| `session-proof-required` | 401 | `auth/sessions.ts` |
| `setup-locked` | 404 | `staff/ownerSetup.ts` |
| `signature-invalid` | 400 | `termsSignature.ts` |
| `signature-required` | 400 | `termsSignature.ts` |
| `signature-too-large` | 400 | `termsSignature.ts` |
| `site-claimed` | 409 | `pastrep/routes.ts` |
| `slow-down` | 429 | `auth/approval.ts`, `auth/pgp.ts`, `auth/throttle.ts`, `feedback/form.ts`, `jabber/routes.ts`, `limits.ts`, `reputation/record.ts`, `staff/keyTap.ts`, `staff/ownerSetup.ts`, `tickets/traderRoutes.ts` |
| `stale-seq` | 409 | `chat/routes.ts` |
| `stale-version` | 409 | `escrowSync/routes.ts` |
| `starter-limit` | 409 | `trades/take.ts` |
| `tap-invalid` | 403 | `staff/keyTap.ts` |
| `terms-not-accepted` | 400 | `accounts.ts`, `routes/account.ts` |
| `terms-required` | 403 | `auth/confirm.ts`, `auth/sessions.ts`, `offers/routes.ts` |
| `ticket-closed` | 409 | `tickets/staffRoutes.ts`, `tickets/traderRoutes.ts` |
| `ticket-taken` | 409 | `tickets/staffRoutes.ts` |
| `too-late` | 409 | `disputes/comply.ts`, `disputes/routes.ts` |
| `too-many-addresses` | 409 | `staff/pay.ts` |
| `too-many-devices` | 409 | `auth/approval.ts` |
| `too-many-members` | 409 | `team/members.ts` |
| `too-many-notes` | 409 | `team/notes.ts` |
| `too-many-offers` | 409 | `offers/routes.ts` |
| `too-many-proofs` | 409 | `proof/blurCheck.ts`, `proofs/routes.ts` |
| `too-many-tickets` | 409 | `tickets/traderRoutes.ts` |
| `too-soon` | 429 | `nudge/routes.ts` |
| `trade-ban` | 409 | `banState.ts` |
| `trade-closed` | 409 | `chat/routes.ts`, `trades/identity.ts` |
| `trade-held` | 409 | `trades/store.ts` |
| `trade-tag-invalid` | 400 | `accounts.ts`, `team/members.ts` |
| `trade-tag-reserved` | 400 | `accounts.ts`, `team/members.ts` |
| `trade-tag-taken` | 409 | `accounts.ts`, `team/members.ts` |
| `trading-hold` | 409 | `trades/take.ts` |
| `trading-paused` | 409 | `disputes/rulings.ts`, `trades/take.ts` |
| `two-factors-required` | 409 | `staff/invites.ts`, `staff/members.ts` |
| `unlock-method-not-allowed` | 400 | `escrowSync/routes.ts` |
| `vendor-needs-key` | 403 | `routes/accountType.ts` |
| `wallet-exists` | 409 | `wallets/routes.ts` |
| `wallet-not-ready` | 409 | `trades/take.ts`, `wallets/routes.ts` |
| `wallet-one-time` | 409 | `wallets/routes.ts` |
| `webauthn-failed` | 401 | `auth/webauthn.ts`, `staff/keyTap.ts` |
| `wrong-account-kind` | 403 | `account/delete.ts`, `auth/sessions.ts` |
| `wrong-party` | 403, 409 | `disputes/comply.ts`, `offers/routes.ts`, `proofs/routes.ts`, `trades/take.ts` |
| `wrong-state` | 409 | `disputes/comply.ts`, `disputes/lienGrace.ts`, `disputes/lienRoutes.ts`, `disputes/routes.ts`, `disputes/rulings.ts`, `disputes/staffRoutes.ts`, `pastrep/routes.ts`, `proofs/routes.ts`, `staff/bans.ts`, `staff/invites.ts`, `staff/limits.ts`, `staff/members.ts`, `staff/pastrep.ts`, `tickets/compromisedRoutes.ts`, `trades/routes.ts`, `trades/store.ts`, `trades/take.ts` |

<!-- END GENERATED -->
