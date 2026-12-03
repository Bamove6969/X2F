# Android staging smoke test

`npm run smoke:android-staging` checks a staging API the way the native Android client will use it.
Run it after `npm run seed:android-staging`, and before you point a device build at the box. It is
read-only, apart from logging each seeded account in and out again.

Code: `scripts/android-staging-smoke.ts` (the command line) and `scripts/androidStagingSmoke.ts`
(the checks). Tests: `tools/test/android-staging-smoke.test.ts` (the guard, the table, the cookie jar,
the stream reader, the authenticator retry and the mainnet stop, over a fake fetch) and `apps/api/test/androidStagingSmoke.test.ts` (the whole walk against a
seeded test API over real HTTP; this needs Docker, like every API test).

## Run it

```sh
# 1. Seed the staging database. Use the API's own environment (see the seed script's header).
npm run seed:android-staging -- --fixed-prices   # writes apps/api/.seed-android-staging/logins.json (0600)

# 2. Smoke it from the repo root.
export X2F_STAGING_URL=https://api.staging.example        # the trader API, an origin only
export X2F_STAGING_ORIGIN=https://staging.example         # exactly one of the API's X2F_ORIGINS
# Optional: the staff API (X2F_STAFF_ORIGIN / X2F_STAFF_PORT). Set both or neither.
export X2F_STAGING_STAFF_URL=https://staff.staging.example
export X2F_STAGING_STAFF_ORIGIN=https://staff.staging.example
npm run smoke:android-staging
```

| Flag | Meaning |
| --- | --- |
| `--logins <file>` | The seed's logins file. By default the script looks for `.seed-android-staging/logins.json`, then `apps/api/.seed-android-staging/logins.json` (where `npm run seed:android-staging` writes it). |
| `--trader-login pgp\|totp` | How traders log in. `pgp` is the default and uses `/v1/login/pgp/start\|finish`. `totp` sends the login name and the current authenticator code to `/v1/login/totp`. The API accepts each code only once, so if the code was already used, the script waits for the next 30-second code and tries once more. |
| `--heartbeat` | On `/v1/events`, wait for the 25-second `:` heartbeat or an event (up to 35 s), not just the stream's `retry:` line. |
| `--i-know` | Skip the "looks like staging" host-name check. Nothing else is skipped. |

The exit code is 0 when every check passes. It is 1 when any check fails, or when nothing passed at
all. It is 2 for a bad argument, a refused target or a missing logins file.

## What it checks

It prints one row per check (`PASS`, `FAIL` or `SKIP`), then a summary line.

- **Before any login:** `GET /healthz` and `GET /v1/site`. Then the CSRF rule, with
  `POST /v1/logout`, which changes nothing without a session. Sent without `Origin`, it must get 403
  `origin-refused`. Sent with `X2F_STAGING_ORIGIN`, it must be accepted. If that second request is
  refused, `X2F_STAGING_ORIGIN` is not in the API's `X2F_ORIGINS`.
- **Each seeded trader, one at a time:** log in. Then `GET /v1/account/me`, `/v1/trades`,
  `/v1/trades?status=open`, up to three open trades with `GET /v1/trades/:code`, and
  `GET /v1/trades/:code/dispute` for each disputed one. Then `/v1/account/offers` (a vendor must have
  at least one offer), `/v1/wallets` (at least one, and none on mainnet: see Safety),
  `/v1/account/liens`, `/v1/account/alerts` and
  `/v1/account/approvals`. Last, `POST /v1/logout`. The logout matters: a login while the account
  holds a session elsewhere waits for that device's approval, so the next run, or the phone, would
  be held.
- **On the first plain trader's session:** the market reads. These are `/v1/currencies`,
  `/v1/methods`, `/v1/price?currency=USD`, `/v1/offers?side=sell&method=ZELLE&currency=USD` (it must
  list a seeded offer) and `GET /v1/offers/:id`. Then the event stream: `GET /v1/events` must answer
  200 `text/event-stream` and deliver its `retry:` line, or the heartbeat with `--heartbeat`.
- **Across all traders:** the seeded trade in progress and the seeded dispute must both be visible.
- **Staff,** when the staff variables are set: the seeded moderator logs in with its two PGP keys
  (the second step carries the `pendingId`). Then `GET /staff/v1/me` (the role must match the seed),
  `/staff/v1/account/alerts`, `/staff/v1/disputes` and `/staff/v1/review-disputes`, and
  `POST /staff/v1/logout`. Without the staff variables, these show as one `SKIP` row.

Each request is sent the way the app will send it (`docs/android-auth.md`, option A). The script keeps
its own cookie jar for the `__Host-` cookies, one jar per account and API. It sends `Origin` on
every request and `Content-Type: application/json` on every request with a body. It follows no
redirects.

## Safety

- **Refused always:** any host with `prod`, `live` or `mainnet` in a label. Plain `http:` is
  refused anywhere except this machine (`localhost`, `127.0.0.0/8` and `::1` only; a `*.localhost`
  name is not trusted to resolve here), because the session cookies would travel in clear. A URL
  with a path, query, fragment or credentials is refused too.
- **Refused in a production shell:** `NODE_ENV=production` or `X2F_MONERO_NETWORK=mainnet` in the
  environment the script runs in. This only catches running it from a shell set up for production.
  It is not a check of the target: the script cannot see the API's own settings.
- **Stopped on a mainnet target:** the target check is made on the API's answers. When a trader's
  `GET /v1/wallets` holds a full-length Monero mainnet address (starting with `4` or `8`), the row
  `wallets are not on mainnet` fails and the run stops there, after logging that session out. The
  address is never printed.
- **Refused unless `--i-know`:** a remote host without a staging word as a whole label, not counting
  the TLD. The staging words are `staging`, `stage`, `stg`, `dev`, `test`, `sandbox` and `local`, as
  in the seed's database guard. An IP address has no such label, so it needs `--i-know`.
- **Nothing secret is printed.** A row's detail is built only from the HTTP status, the API's error
  code and counts. It also passes through a redaction filter. Tokens, cookies, keys, codes and answer
  bodies never reach the output. The logins file holds throwaway private keys: keep it `0600` and out
  of git. The script warns if other users can read it.

## When it fails

| Detail | Likely cause |
| --- | --- |
| `wallets are not on mainnet` fails | The URL points at a mainnet API, not staging. Stop and check `X2F_STAGING_URL`. |
| `GET /healthz` `unreachable: ECONNREFUSED` | Wrong `X2F_STAGING_URL`, or the API is down. |
| `403 origin-refused` on the accepted-Origin row | `X2F_STAGING_ORIGIN` is not exactly one of `X2F_ORIGINS`. |
| `start: the challenge did not decrypt` or `401 code-invalid` | The logins file is from another seed or another database. |
| `finish 401 credentials-invalid` (totp) | The seed ran with other `X2F_TOTP_KEYS`, or the clocks differ by more than 30 s. |
| `waits for approval` | Another device holds a session for that account. Log it out, then run again. |
| `403 terms-required` | `X2F_TERMS_VERSION` changed since the seed ran. Re-seed or accept the Terms. |
| `401 outside-login-hours` (staff) | The moderator's login hours were changed after seeding. |
| `marketplace lists a seeded offer` fails | No live ZELLE/USD sell offer, or the API has no USD price, so its offers are hidden. |
