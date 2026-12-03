# Native Android app: passkeys and sessions

Status: passkey origins are done in the API (this change). The way the app carries a session is **not decided**. Section 3 has the options and a recommendation for the tech lead. No session or CSRF behaviour was changed.

## 1. Passkeys from the Android app (Credential Manager)

When an Android app creates or uses a passkey through Credential Manager, `clientDataJSON.origin` is not a web origin. It is `android:apk-key-hash:<hash>`, where `<hash>` is the unpadded base64url SHA-256 of the app's signing certificate. The API accepts such an origin only if it **exactly** matches an entry configured for the account's kind (`apps/api/src/auth/androidOrigins.ts`, used by `expectedOrigins` in `apps/api/src/auth/webauthn.ts`).

| Variable | Default | Applies to |
| --- | --- | --- |
| `X2F_ANDROID_APK_KEY_HASHES` | empty (off) | `trader` and `member` accounts (both log in through the trader app) |
| `X2F_ANDROID_STAFF_APK_KEY_HASHES` | empty (off) | `staff` accounts only |
| *(none)* | | the `owner` never: owner login is an attested security key on the staff web only |
| `X2F_ANDROID_PACKAGE` | unset | the trader app's application ID, used for `/.well-known/assetlinks.json` |

- Each list is comma-separated. Every entry must be exactly `android:apk-key-hash:` followed by the 43-character canonical base64url of the 32-byte hash. Anything else stops the API at start-up: no wildcard, no padding, no standard base64, no hex fingerprint, no empty or duplicate entry. `X2F_ANDROID_PACKAGE` without `X2F_ANDROID_APK_KEY_HASHES` also stops start-up.
- The RP ID does not change: `X2F_RP_ID` for traders, and `X2F_STAFF_RP_ID` (or the staff host) for staff. The web origins in `X2F_ORIGINS` and `X2F_STAFF_ORIGIN` are compared exactly as before. A trader list never lets staff in, the staff list never lets a trader in, and no list ever applies to the owner.
- To get the hash from the release certificate, run `keytool -printcert -jarfile app.apk`. Take the SHA-256 fingerprint, convert it from hex to bytes, and base64url-encode it without padding: `echo <HEX_NO_COLONS> | xxd -r -p | base64 | tr '+/' '-_' | tr -d '='`. List both the upload key and the Play App Signing key if both sign builds people install.

### Digital Asset Links

Android lets the app use the RP ID only when `https://<RP ID>/.well-known/assetlinks.json` names the app. When `X2F_ANDROID_PACKAGE` is set, the trader API serves that file (`apps/api/src/auth/assetLinks.ts`). It is built from config only: `delegate_permission/common.get_login_creds` for that package, with the fingerprints of `X2F_ANDROID_APK_KEY_HASHES`. Unset, the path answers 404. It is a public route, listed in `PUBLIC_ROUTES` (`apps/api/src/auth/frontDoor.ts`).

- A reverse proxy in front of the RP ID host must pass `/.well-known/assetlinks.json` to the API, or serve an equal file itself. Android fetches it over HTTPS, without redirects, and needs `Content-Type: application/json`.
- **Staff:** the staff API serves no asset-links file. A staff Android app also needs `X2F_ANDROID_STAFF_APK_KEY_HASHES` and an asset-links file on the staff RP host. That file is not built here, and so staff Android stays off in practice.

## 2. Session handling today, from a native client's view

This is an audit of the current behaviour (trader API, `apps/api/src/app.ts`). Nothing here was changed.

| Mechanism | Where | What it means for a Ktor client |
| --- | --- | --- |
| Session = cookie `__Host-x2f_session`: HttpOnly, Secure, SameSite=Strict, Path=/ | `auth/sessions.ts`, `auth/device.ts:8` | Needs a cookie jar. SameSite and HttpOnly only matter in a browser. Secure means HTTPS only. |
| Device cookie `__Host-x2f_dev` (400 days) | `auth/device.ts` | Login challenges are bound to it (`challenges.device_hash`, `auth/challenges.ts:60`). A `start`/`finish` pair without the same cookie gets `challenge-expired`. It also identifies "a known device" for the new-device approval. |
| Approval cookie `__Host-x2f_approval` | `auth/approval.ts` | A login on an unknown device waits for approval from a logged-in device (`/v1/login/approval/:id/poll`). It needs the same jar. |
| Token rotation on "Stay logged in" | `rotateSessionToken`, `auth/sessions.ts` | A new `Set-Cookie` arrives. The old token is honoured only until the old end. The client must store the new value. |
| **Origin check on every non-GET/HEAD** | `originHook`, `auth/origin.ts` | `Origin` must equal one `X2F_ORIGINS` entry exactly, or the answer is 403 `origin-refused`. Ktor sends no `Origin` by default, so **every POST/PUT/PATCH/DELETE is refused** unless the app sets it. |
| `requestOrigin(req)` | PGP login (`auth/pgp.ts:337,350,487`), session proof (`auth/deviceBound.ts:209`), past-rep (`pastrep/routes.ts:136`) | These sign or compare the host from `Origin`, so the value is also part of signed login messages. It must be the web origin (for example `https://x2f.example`). |
| JSON-only bodies | `removeContentTypeParser('text/plain')` | `Content-Type: application/json`, or the answer is 415. |
| Device-bound sessions (`X2F_DEVICE_BOUND_SESSIONS`, off by default) | `auth/deviceBound.ts` | When on: `X2F-Session-Key` (P-256 SPKI) at login, then `__Host-x2f_bound` renewed by a signed proof every 10 minutes (`x2f-session-proof-v2\n<origin>\n<session>\n<challenge>`). Otherwise 401 `session-proof-required`. An Android Keystore key can do this. |
| `Sec-Fetch-*`, `User-Agent`, CORS | none | Not checked. There is no CORS configuration: a browser on another site cannot read the answers. A native client is not subject to CORS. |
| `cache-control: no-store` on `/v1/*` | `app.ts` | Harmless. |

**What a Ktor client must send today:** HTTPS; the `HttpCookies` plugin with **persistent, encrypted storage** (the default `AcceptAllCookiesStorage` is in-memory, so the session and device cookie would be lost when the app restarts); `Origin: <the web origin from X2F_ORIGINS>` on every unsafe request; and `Content-Type: application/json`.

**What would block it:** a missing or different `Origin` (403); losing the device cookie between `start` and `finish` (challenge refused); not saving rotated cookies (logged out at the old end); plain HTTP in development (`__Host-`/Secure cookies are not sent back); with device-bound sessions on, no key or no proof renewal.

## 3. Options for the tech lead

**A. Cookie jar plus a fixed `Origin` (no server change).** The app keeps an encrypted persistent cookie jar and sends the web origin on unsafe requests.
- For: no API change and no new attack surface. One session model for web and app, so rotation, device cookie, approvals, staff timeouts and revocation all work as they are. Signed PGP login messages keep naming the real site.
- Against: the app "claims" a web origin. That is harmless, because CSRF is a browser-only threat and any non-browser client can already set `Origin`, but it is semantically odd and should be written down. Cookie storage is the app's job: use Keystore-backed encryption and exclude it from backup. Without device-bound sessions, a stolen cookie file works elsewhere.

**B. Bearer token for native clients.** A separate path: `Authorization: Bearer <session token>`, returned in the login body, with the Origin check skipped only when no session cookie is present.
- For: explicit and conventional. Not ambient, so CSRF does not apply.
- Against: a second auth path through `requireSession`, `originHook`, rotation, the device cookie, approvals and logout. Each one needs a bearer twin and an audit. The token sits in app memory and logs instead of an HttpOnly jar. `requestOrigin` still needs an origin for signed messages. The new exemption must never be reachable by a browser. That is a large, security-sensitive diff.

**C. Add `android:apk-key-hash:` values to the request-`Origin` allowlist.** Rejected. It loosens the CSRF check, and `requestOrigin` builds a `URL` and signs `host` from it, so it would break PGP login messages and session proofs.

**Recommendation: A**, together with device-bound sessions turned on for the app (Keystore P-256 key, `X2F-Session-Key` at login, proof renewal). A copied cookie jar then dies within 10 minutes. Revisit B only if a non-browser client that cannot keep cookies appears. Whichever option is chosen, a follow-up should add an API test that drives a full native-style login (cookie jar, `Origin` header, Android `clientDataJSON` origin) end to end.

## 4. Checking a staging API

`npm run smoke:android-staging` logs the seeded accounts in the way option A describes, with a cookie jar and a fixed `Origin`. It runs the app's read endpoints and the event stream, then prints a pass/fail table. See `docs/android-staging-smoke.md`.
