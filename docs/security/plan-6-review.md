# Plan 6 security review record

This file records Plan 6's measured security properties and accepted residuals. Each task adds its own section; Task 26 completes the review.

## Task 13: SRI, import-map integrity, CSP hashes and the noscript notice (`feat-sri-csp`)

### What the build does

- `apps/web/build/sri.ts` runs last in the web build (`writeBundle`, so it hashes the exact bytes on disk). Every `<script src>`, `<link rel="modulepreload">` and `<link rel="stylesheet">` in `index.html` gets `integrity="sha384-…"` and `crossorigin`. Before the first module script it inserts `<script type="importmap">{"integrity":{…}}</script>`, which names every JS file under `assets/` with its sha384: the lazily loaded chunks, and the escrow worker too.
- A tag that names a file outside `assets/`, a path on another origin, an inline script, or a page with no module script fails the build.
- The import map is the page's only inline script. Its sha256 goes to `dist/csp-hashes.json` (`{"scriptHashes":[…]}`). `apps/api/src/static/serve.ts` reads that file, and `cspFor(o, scriptHashes)` adds the hash to the page's `script-src`. `serveWeb` refuses to start when a root with `index.html` has no `csp-hashes.json`, or has one that holds anything other than `sha256-<base64>` values.
- `build.cssCodeSplit` is off. Otherwise a lazy chunk's CSS (the tour's `FirstTradeStage`) is a separate file that Vite's preload helper adds later as a `<link>` with no integrity. Now there is one stylesheet, linked with SRI from `index.html`.
- Every response (API and web) now has `cross-origin-resource-policy: same-origin` (`SECURITY_HEADERS`).
- `index.html` has a `<noscript>` notice: "X2F needs JavaScript. In Tor Browser, choose the Safer security level, not Safest." (COPY-UNSIGNED, Review Focus 5).
- The build-output check is in the existing CI build step, `apps/web/test/bundle.test.ts`, which also runs `node --check` on each chunk. It checks that every tag and every import-map entry carries the sha384 of the built file, that the import map comes before the first module script, that there is one stylesheet, that the only inline script is the import map and its hash equals `csp-hashes.json`, and that the noscript notice is present.

### The escrow worker: checked before it starts, but not started from a blob

SRI does not apply to `new Worker(url)`, and a worker does not use the page's import map. The plan's first option was to load the worker with `fetch(url, { integrity })` and start it from a `blob:` URL. **This was not done.** A `blob:` worker takes the CSP of the page that created it, not its own response's CSP. The escrow worker would then lose `escrowWorkerCspFor` (no script loads at all, `connect-src` only `<site>/v1/`, the relay and the node proxy, and `worker-src` only monero-ts's worker). It would run under the page's looser policy instead (`script-src 'self'`, `connect-src 'self'`, `worker-src 'self'`). Relative URLs such as `/v1/…` and `/monero/monero.worker.js` also do not resolve against a `blob:` base.

What was built instead, in `apps/web/src/escrow/checkedWorker.ts`:

- The page reads the worker's sha384 from its own integrity import map. The map is in `index.html`, the same root of trust as every other SRI value.
- The page then fetches the worker's URL with `fetch(url, { integrity })`. Only if the response matches does it start `new Worker(url, { type: 'module' })` from the same URL. The worker keeps its own response CSP.
- If the check fails (no hash, a different file, a network error), the worker is never started. Every message the page sends is answered as the worker answers when its runtime cannot be made: each trade gets `RUNTIME_FAILED`, and the trade screen shows "The escrow can't be set up on this device." Actions are refused, and chat requests fail as `unavailable`.
- If starting the worker throws after a good check, that counts as a failed check too.
- Only a dev page (`import.meta.env.DEV`) that has no import map at all, which is what Vite's dev server serves, starts the worker unchecked. A development-mode build has the import map and is checked; a production page without one fails closed.
- `serveWeb` reads `csp-hashes.json` once, at start-up. A new build swapped into `X2F_WEB_ROOT` needs an API restart, or the old hash refuses the new import map.
- The worker is one self-contained file. It imports no chunk, and its CSP has no `'self'` in `script-src`, so it could not load one.

**Why this is equivalent for the threat SRI addresses:**

- The check and the start are two requests. A server could, in principle, answer the second with different bytes. But the file is served with `cache-control: no-cache` and an ETag, so the second load normally revalidates and reuses the checked bytes.
- More importantly, a server that answers each request differently controls the server, and so it controls `index.html` and every hash in it. SRI cannot defend against that (G10). Only the native apps and the outside monitor (Task 14) help there.
- Against what SRI does cover, the check catches the change and the worker never starts. That means a changed file at rest, or a stale or poisoned cache of one hashed file while `index.html` is intact.
- Tested in `apps/web/e2e/integrity.spec.ts`: one byte flipped in the worker file means no worker starts and the trade screen shows the error.

### Not covered at run time (recorded, unchanged)

- **WebAssembly.** The build emits no `.wasm` files. libsodium's and monero-ts's WebAssembly is inline in the JS that SRI and the import map cover, so no `fetch(url, { integrity })` for `.wasm` was needed.
- **monero-ts's wallet worker (`/monero/monero.worker.js`).** The escrow worker starts it with `new Worker(url)`, so SRI does not apply. The build checks it byte for byte against `tools/monero-worker.sha256` (unchanged here), and it runs under its own narrow CSP (the node proxy only). A run-time check would mean the escrow worker fetching it first, and its `connect-src` would have to allow that path. Follow-up, owner call.
- **The OCR worker and its files (`/ocr/`).** tesseract.js starts it with `new Worker('/ocr/worker.min.js')`. These files are pinned at build time (`tools/ocr-assets.sha256`) and run under the OCR worker's own CSP.
- **The service worker (`/sw.js`).** Service workers have no SRI. It shows notifications only, and its CSP is `default-src 'none'`.
- **Fonts.** SRI does not apply to fonts loaded by CSS. The checked stylesheet names them by hashed file name, and fonts cannot run script.

### Browser support for import-map `integrity`

A browser without it ignores the map's `integrity` silently. Lazily loaded chunks are then unchecked there, and the escrow worker is still checked, by the page's own `fetch(url, { integrity })`. The tags in `index.html` are checked everywhere (SRI on `<script>` and `<link>` is much older). The versions below come from MDN browser-compat-data (`html.elements.script.type.importmap.integrity`), read 2 Dec 2026:

| Browser | Import-map `integrity` from |
|---|---|
| Chrome, Edge, Chrome for Android | 127 |
| Firefox, Firefox for Android | 138 |
| Safari, Safari on iOS | 18 |
| Tor Browser | 15.0 and later (Firefox ESR 140 base). 14.x (ESR 128) ignores it. Check the current Tor Browser on staging. |

### Trusted Types (Step 5)

`require-trusted-types-for 'script'; trusted-types 'none'` was **not** added. The app starts workers from string URLs: the escrow worker in `checkedWorker.ts`/`useEscrow.ts`, tesseract.js's OCR worker in `src/proof/ocr.ts` through the patched `spawnWorker`, and monero-ts's worker inside the escrow worker. `new Worker(string)` is a Trusted Types `TrustedScriptURL` sink, so under `trusted-types 'none'` each of these throws. Run on 2 Dec 2026 with the directive added: `integrity.spec.ts` (the escrow worker) and five `proof-ocr.spec.ts` tests (the OCR worker) failed with "Failed to construct 'Worker': This document requires 'TrustedScriptURL' assignment", so the directive was taken out again. Adding Trusted Types later needs a named policy that allows exactly those worker URLs.

### Not in this task

- `apps/staff-web`: Task 13 names only `apps/web`. The staff app is served by the staff API with `STAFF_CSP` and has no SRI yet. Follow-up.
