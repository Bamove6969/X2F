# Android port spec: the proof pipeline (`@x2f/proof`)

Status: reference for a native Android (Bitmap/Canvas) port. Everything below comes from the code on
`main` at the commit this file was added in. Each rule cites the line that enforces it. Where the
code leaves a platform choice open, this doc says so and names the test that decides it. It does not
guess what an Android API does.

Scope: the payment proof and dispute evidence pictures (`kind` `proof`, `evidence`, `unblurred`),
plus the video evidence path, which differs. Out of scope: OCR internals and the detector rules
(`packages/proof/src/detect.ts`). The port runs them as a black box (see section 3).

Source map:

| Layer | Web file | What it holds |
|---|---|---|
| Pure rules (shared) | `packages/proof/src/*.ts` | header walkers, cleaners, redaction, AEAD, payload schema, receive check |
| Browser glue (sender) | `apps/web/src/proof/upload.ts`, `apps/web/src/proof/browserImage.ts` | prepare / finish / send, decode and encode |
| Browser glue (receiver) | `apps/web/src/proof/receive.ts`, `apps/web/src/screens/proof/ChatProof.tsx` | fetch, decrypt, redraw |
| Server | `apps/api/src/proofs/routes.ts`, `apps/api/src/proofs/store.ts` | upload contract, caps, states |

Note: `apps/web/src/proof/reencode.ts` (JPEG 0.9, 5 MB, shrink loop) is **not** on the upload path.
Nothing imports `reencodeImage`; only a comment in `apps/web/src/proof/photoDate.ts:2` mentions it.
Do not port it.

---

## 1. Pipeline at a glance (sender)

```
picked file
  -> size gate (<= 20 MiB)                         upload.ts:127-132
  -> header walk, no decode (PNG/JPEG/WebP)        receive.ts:342 readInputHeader
  -> photo time from metadata (before any decode)  upload.ts:141, photoDate.ts:27
  -> decode upright, scale to <= 2600, onto white  browserImage.ts:18-41
  -> OCR -> detectSensitive -> padAndMerge         upload.ts:168-177
  -> editor: user removes / adds boxes             upload.ts:189 manualRegion
  -> redact a COPY of the pixels                   upload.ts:225-229, redact.ts:110
  -> encode PNG; if PNG+40 > 4 MiB, JPEG q0.85     upload.ts:230-244, browserImage.ts:8,43-47
  -> cleanImage + assertClean, cap check again     upload.ts:246-255
  -> encryptProof (XChaCha20-Poly1305)             upload.ts:314, seal.ts:102
  -> PUT ciphertext                                upload.ts:326, 277-293
  -> post key in sealed proof.attached envelope    upload.ts:327-338, chatCrypto.ts:276
```

---

## 2. Accepted input

### 2.1 Formats

`readInputHeader` (`packages/proof/src/receive.ts:342`) sniffs the magic bytes and nothing else
(`sniffImage`, `receive.ts:320`). The file name and the picker's MIME type are never trusted. The
decoder is told the sniffed type (`upload.ts:135`).

| Accepted | Magic | Walker | Notes |
|---|---|---|---|
| PNG | `89 50 4E 47 0D 0A 1A 0A` | `pngHeader`, `receive.ts:134` | every chunk CRC-checked, IHDR first, IDATs consecutive (`:175`), compression, filter and interlace fields valid (`:161`), bit depth per colour type (`:126`) |
| JPEG | `FF D8 FF` | `jpegHeader`, `receive.ts:202` | one frame only; any SOF type passes the header walk at input |
| WebP | `RIFF....WEBP` | `webpHeader`, `receive.ts:259` | simple (one `VP8 `/`VP8L`) or extended (`VP8X`) |

Refused at input (the error maps to `ProofInputError`, `upload.ts:137-138`):

- anything else (GIF, HEIC/HEIF, AVIF, BMP, TIFF): `unsupported`. **HEIC is refused today.** An
  Android port that converts HEIC first would change the rule. That needs a ruling; do not add it
  silently.
- animation: APNG `acTL`/`fcTL`/`fdAT` (`receive.ts:164`), WebP `ANIM`/`ANMF` chunk or the VP8X
  animation flag (`receive.ts:280-283`): `unsupported`.
- trailing bytes after IEND / EOI / the RIFF size, truncation, bad CRC, malformed header: `undecodable`.
- an empty file: `undecodable` (`upload.ts:127`).

At **input** a PNG with `tRNS` and a JPEG with APP14 are accepted (`received` is false,
`receive.ts:342-344`). They are flattened by the decode (2.3).

### 2.2 Byte and size limits (input)

| Limit | Value | Where |
|---|---|---|
| File bytes | `PROOF_MAX_INPUT_BYTES` = 20 MiB (20 * 1024 * 1024) | `receive.ts:80`, checked `upload.ts:128,132`, `receive.ts:343` |
| Decoded pixels | `PROOF_MAX_DECODED_PIXELS` = 40,000,000 (w * h from the header, before decode) | `receive.ts:81,85` |
| Output longest side | `PROOF_MAX_SIDE` = 2600 px | `payloads.ts:27` |
| Ciphertext | `PROOF_MAX_CIPHERTEXT` = 4 MiB (4 * 1024 * 1024) | `seal.ts:57` |
| Seal overhead | 40 bytes (24-byte nonce + 16-byte tag) | `upload.ts:212` |

Read the file **once** into memory, run the header check on those bytes, and decode those same bytes
(`upload.ts:120-150`, review M3). Zero the buffer on every exit (`upload.ts:148`).

### 2.3 Decode: upright, scaled, flattened

The browser half (`apps/web/src/proof/browserImage.ts:18-41`):

1. Decode with the picture's Exif orientation applied (`imageOrientation: 'from-image'`, `:20`).
   The output must be **upright as a photo viewer shows it**.
2. `scale = min(1, 2600 / max(w, h))`, then `width = max(1, round(w * scale))`, `height = max(1,
   round(h * scale))` (`:22-24`). Never upscale. `round` is JS `Math.round` (half rounds up).
3. Fill the canvas with opaque white, then draw the picture on top (`:28-30`). Every pixel ends with
   alpha 255, so transparency cannot hide anything.
4. Read RGBA8888 (`getImageData`, `:31`). Then clear and shrink the canvas (`:33-38`).

`prepareProof` then refuses a size outside `1..2600` on either side, or a buffer whose length is not
`w*h*4` (`upload.ts:167`). It zeroes the pixels on any failure after the decode (`upload.ts:178-180`).

Android notes (port requirements, not API claims):
- Apply all 8 Exif orientations, mirrored ones included. Check which Android decode path applies
  orientation on each supported API level, or apply it yourself with the Exif tag. Test with a
  JPEG carrying orientation 6 and one carrying orientation 2. No web test pins orientation: the
  browser half is not unit tested (`browserImage.ts:1-4`). The web test for this step,
  `apps/web/test/proofUpload.test.ts:235`, pins only that the checked bytes are decoded with the
  sniffed type. The Android test has to be new.
- Read the photo time (2.4) **before** you decode, from the same bytes.
- Use an `ARGB_8888` bitmap, `drawColor(WHITE)` first, then draw the scaled picture.
- The scaling filter does not need to match the browser's. No receiver compares pixels with the sender.

### 2.4 Photo time (the only metadata that leaves the device)

`photoTakenAt` is read from the original file before any cleaning (`apps/web/src/proof/photoDate.ts:27`,
`packages/proof/src/photoDate.ts:273-290`). It reads at most 1 MB of headers and metadata blocks
(`photoDate.ts` `MAX_READ_BYTES`). The order is: Exif DateTimeOriginal, then Exif CreateDate (each
with its own offset tag when there is one), then XMP `exif:DateTimeOriginal`, `xmp:CreateDate`,
`photoshop:DateCreated`. IFD0 DateTime is never read (`packages/proof/src/photoDate.ts:5-8`).

Conversion (`apps/web/src/proof/photoDate.ts:14-20`): with an offset, exact UTC. Without one, the
time is read in the device's own time zone. The result is rounded **down** to the minute and written
as `YYYY-MM-DDTHH:MM:00Z` (`toUtcMinute`, `payloads.ts:133`). The value must pass `isUtcMinute`:
a real minute in years 1990..2200 (`payloads.ts:119`). If nothing is usable, send `null`. Any
parse error is `null`, never a failure.

---

## 3. Redaction ("blur") boxes

### 3.1 Box format

`Box` = `{x0, y0, x1, y1}` in **output image pixels** (after scaling to <= 2600), with `x1`/`y1`
exclusive (`detect.ts` `Box`, line 23-29). `Region` = `Box` plus `kind`, one of `name, account,
card, iban, address, phone, email, handle, manual` (`detect.ts:21`, `payloads.ts:32`).

### 3.2 Where boxes come from

- **Automatic**: OCR words, then `detectSensitive(words, keep)`, then
  `padAndMerge(regions, w, h, amountBoxes(words, keep))` (`upload.ts:175-176`). `OcrWord` is
  `{text, x0, y0, x1, y1, line, conf}` in image pixels (`packages/proof/src/ocr.ts:4-12`). `Keep` is
  `{tradeCode, fiatCents: bigint, exponent}` (`detect.ts:37-41`). The Android port must feed the same
  word boxes. A native OCR that splits lines or words differently will change what is detected, so
  run the detector's own tests (section 9) on the native OCR output.
- **OCR unavailable**: no automatic regions, `ocrOk: false`. The editor shows
  `PROOF_NO_AUTO_CHECK` (`upload.ts:64,174`).
- **Manual**: a drag between two points, normalised to min/max and clamped to the image. A drag
  under 4 px on either side is a tap, not a box (`upload.ts:186-196`). `kind: 'manual'`.

### 3.3 `padAndMerge` (automatic boxes only, before the editor)

`packages/proof/src/redact.ts:57`:
- Pad each region by `padPx = 4` on every side. Round outward (`floor` x0/y0, `ceil` x1/y1) and
  clamp to the image (`clampRegion`, `:20-26`). Drop empty ones.
- `keepClear` (the trade amount's boxes) is **required**. Pass `[]` when there is no amount
  (`:60`). An automatic region is cut around each keep box, into up to 4 pieces (`:69`, `cut`
  `:33-43`). A `manual` region is never cut.
- Merge overlapping boxes into their bounding box, unless the joint box would newly cover a keep box
  (`:79`). The merged kind is the first in `name, card, iban, account, address, phone, email,
  handle, manual` (`:9`, `:89`).
- Sort by `y0`, then `x0` (`:94`).

### 3.4 How a box is applied (`redact`, irreversible)

`packages/proof/src/redact.ts:110-137`, run on a **copy** of the pixels (`upload.ts:225`):

For each region, rounded outward and clamped:
1. `mean[c] = round(sum[c] / n)` over all pixels in the box, for each of R, G, B, A.
2. Every pixel in the box becomes `R = mean.R + t`, `G = mean.G + t`, `B = mean.B + t`,
   `A = mean.A`, with `t = texture(x, y)` in `-12..12`. Each value is clamped to `0..255`
   (the web buffer is a `Uint8ClampedArray`).

```
texture(x, y):                          // redact.ts:98-103, 32-bit integer maths
  n = imul(x, 0x27d4eb2d) XOR imul(y, 0x165667b1)
  n = imul(n XOR (n >>> 15), 0x85ebca6b)
  n = n XOR (n >>> 13)
  return (unsigned(n) mod 25) - 12
```

Kotlin port traps:
- `imul` is a wrapping 32-bit multiply, which is Kotlin `Int * Int`. Write `0x85ebca6b` as
  `0x85ebca6b.toInt()`.
- `>>>` is `ushr`. `(n >>> 0) % 25` is an **unsigned** modulo: `(n.toUInt() % 25u).toInt() - 12`.
- JS `Math.round` rounds .5 up. Kotlin `kotlin.math.round` rounds half to even. Use
  `floor(x + 0.5)` or `java.lang.Math.round`.
- Clamp after adding `t`. Without the clamp, a byte cast wraps.

It is not blur and not pixelation: a box keeps only its mean colour (`redact.ts:1-5`). Two images
that differ only inside a box and share its mean give byte-identical output (pinned by
`packages/proof/test/redact.test.ts:31`).

### 3.5 `hidden` and the blur kind

- `hidden` = the set of kinds of the final regions, each kind at most once (`upload.ts:260`,
  `payloads.ts:143-151`).
- Blur kind for the blur-check survey: `none` (no regions), `manual` (no automatic box kept),
  `auto` (exactly the tool's boxes), `both` (otherwise) (`upload.ts:202-209`). It is sent through
  `POST /v1/trades/:code/proofs/:proofId/blur-check` (`apps/api/src/proof/blurCheck.ts:109`). A failure
  there never fails the send (`upload.ts:341-347`).

### 3.6 Poster-side prompts (before Send)

`uploadPrompts(words, expected, manual, takenAt)` (`apps/web/src/proof/uploaderChecks.ts:61`):
a date outside the trade blocks the send (`POSTER_BLOCKED_WHEN_OUT_OF_RANGE = true`, `:27`). No
amount found asks first. If the poster's own manual box covers the amount or the trade code, the app
warns. A covered trade code also makes the app send a chat notice. Port these as they are. The
seller's card trusts none of it and runs its own check.

---

## 4. Re-encode and metadata stripping

### 4.1 Encode (`finishProof`, `upload.ts:220-262`)

1. Encode the redacted RGBA as **PNG** (`:230`). The web uses `convertToBlob({type:'image/png'})`
   (`browserImage.ts:46`).
2. If `png.length + 40 > 4 MiB`, encode again as **JPEG at quality 0.85** (`upload.ts:231-244`,
   `browserImage.ts:8`). Zero the dropped PNG.
3. There is no further shrink loop. If the cleaned JPEG still exceeds `4 MiB - 40`, the result is
   `ProofInputError('too-large')` (`upload.ts:255`), shown as "This image can't be used"
   (`upload.ts:67`). Pinned by `apps/web/test/proofUpload.test.ts:317`.

Android: `Bitmap.compress(PNG, ...)`, then `Bitmap.compress(JPEG, 85, ...)`. Whatever the encoder
writes, step 4.2 decides what survives.

### 4.2 Cleaning (allowlist, never a blocklist)

`cleanImage` then `assertClean` on the encoder's output (`upload.ts:246,254`). Never send uncleaned
bytes. On any failure, zero everything and throw (`upload.ts:245-259`).

`packages/proof/src/clean.ts`:
- **PNG** keeps only `IHDR, PLTE, IDAT, IEND` (`:25`). Every CRC is checked. An unknown
  *critical* chunk throws `unsupported` (`:82-119`). Bytes after IEND are dropped.
- **JPEG** keeps only `SOI, DQT, DHT, SOF0/SOF1/SOF2, DRI, SOS + its entropy data, EOI` (`:130-131`).
  Every `APPn` and `COM` is dropped (`:206`). Body shapes are checked exactly. SOF must have 1 or 3
  components (`:167`). Arithmetic, lossless, CMYK and YCCK JPEGs, and a second frame, throw `unsupported`.
- At most 4096 separate kept byte ranges (`:48`).
- `assertClean` throws `metadata` if anything would still be dropped or trailing bytes remain
  (`:266`).

This is why the Android encoder's own extra chunks (an sRGB/ICC/text chunk in a PNG, the JFIF APP0
in a JPEG) are harmless: they are removed. It is also why the **Android JPEG encoder must produce
baseline, extended or progressive Huffman JPEG with 1 or 3 components**. Anything else is refused.
Verify with an instrumented test that runs a port of `cleanImage` + `assertClean` over
`Bitmap.compress` output for both formats.

### 4.3 What the payload says about the image

`mime` is `image/png` or `image/jpeg` only (`payloads.ts:29-30`). A picture is never sent as WebP,
even when the input was WebP. `width`/`height` are the output size (`1..2600`, `payloads.ts:104`).

---

## 5. Encryption envelope

### 5.1 Proof id

16 random bytes, written as 26 upper-case Crockford base32 characters (`0-9A-HJKMNP-TV-Z`),
big-endian. The last character carries 3 data bits and 2 zero bits, so it is one of `048CGMRW`
(`seal.ts:53,65-82`). A fresh id for every upload. The server refuses any id ever stored before, even
after a purge (`routes.ts:246`).

### 5.2 AEAD

`encryptProof` (`packages/proof/src/seal.ts:102-116`):
- Algorithm: **XChaCha20-Poly1305 IETF** (libsodium `crypto_aead_xchacha20poly1305_ietf_encrypt`, `:111`).
- Key: 32 fresh random bytes per image (`:46,109`). There is no key derivation: the key is random
  and travels inside the sealed chat envelope.
- Nonce: 24 fresh random bytes (`:47,110`).
- Associated data (UTF-8) (`seal.ts:84-91`):
  `"x2f/proof/v1\0" + normalizeTradeCode(code) + "\0" + proofId + "\0" + kind`
  - `normalizeTradeCode` (`packages/core/src/tradeCode.ts:56-75`): ASCII only, upper-cased,
    spaces and `-` removed, `O`->`0`, `I`/`L`->`1`, exactly 16 Crockford characters, written as
    `XXXX-XXXX-XXXX-XXXX`.
  - `kind` is `proof`, `evidence` or `unblurred`.
- Framing: `ciphertext = nonce(24) || AEAD output (plaintext || tag(16))` (`seal.ts:112-114`).
- `sha256` = lower-case hex SHA-256 of the **cleaned plaintext** (`seal.ts:115`).

Any library that produces byte-identical output is acceptable (libsodium through a JNI binding, or
another XChaCha20-Poly1305 implementation). Required proof: port the layout test at
`packages/proof/test/seal.test.ts:136` ("pins the layout and AAD") and make it pass.

### 5.3 Key payload (`proof.attached`)

`parseProofPayload` checks the exact key set (`payloads.ts:95,179-195`):

```json
{ "proofId": "<26 chars>", "kind": "proof" | "evidence",
  "key": "<base64>", "sha256": "<64 lower hex>",
  "width": 1..2600, "height": 1..2600, "mime": "image/png" | "image/jpeg",
  "hidden": ["name", ...], "photoTakenAt": "YYYY-MM-DDTHH:MM:00Z" | null }
```

- `key`: **standard, padded** base64 of exactly 32 bytes (libsodium `ORIGINAL` variant, not
  URL-safe). Pattern `^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$` (`payloads.ts:100,236-240`).
- An extra or missing field is `bad-payload`. A file name is refused (`seal.test.ts:374`).
- `proof.unblurred` has keys `proofId, key, sha256, width, height, mime` (`payloads.ts:98`).

Recipients are fixed by type (`payloads.ts:198-201`): `proof.attached` goes to buyer, seller and mod.
`proof.unblurred` goes to the **mod only**.

Sealing in a keyed chat (`apps/web/src/chat/chatCrypto.ts:276-292`): `proof.attached` is a v2
envelope under the chat key (`sealChat`, `packages/protocol/src/chatV2.ts:218`). Only the buyer may
send `kind: 'proof'` (`chatCrypto.ts:277-279`). `proof.unblurred` is always a v1 envelope sealed to
the mod alone (`chatCrypto.ts:310-319`). Both are capped by `CHAT_BODY_MAX_BYTES`
(`chatCrypto.ts:289,317`). They are posted through the chat engine (`apps/web/src/chat/engine.ts:1141,1153`)
to `POST /v1/trades/:code/chat` (`apps/api/src/chat/routes.ts:246`). The chat envelope format is
the chat protocol's job, not this pipeline's. Port it from `packages/protocol`.

Order (`upload.ts:306-349`): encrypt, zero the plaintext and the key, `PUT` the ciphertext, then post
the envelope. A failed `PUT` posts no envelope (`proofUpload.test.ts:480`). For `unblurred`, a failed
post after a successful `PUT` is retried after 1 s, 3 s and 9 s, then `UnblurredPostFailed`, whose
retry posts again and never uploads again (`upload.ts:381-419`).

---

## 6. Upload contract

`PUT /v1/trades/:code/proofs/:id?kind=proof|evidence|unblurred` (`apps/web/src/proof/upload.ts:265-293`,
`apps/api/src/proofs/routes.ts:194-264`).

| Item | Rule | Where |
|---|---|---|
| Body | the ciphertext alone | `upload.ts:282` |
| `Content-Type` | `application/octet-stream`; anything else is 415 (no other parser in this scope) | `upload.ts:281`, `routes.ts:190-192` |
| `Content-Length` | if stated it must be digits and `<=` the media cap, else 413 before the body is read. The body read must equal it exactly, else 400 | `routes.ts:126,169-171` |
| Size | 40 bytes (`PROOF_MIN_CIPHERTEXT`) to 4 MiB for a picture | `routes.ts:203-204`, `store.ts:25` |
| Query | exactly `kind`, or `kind=evidence&media=video`. Anything else is 400 | `routes.ts:97-104` |
| Path `:id` | must match the proof id pattern, else 400 | `routes.ts:183` |
| `Origin` | non-GET requests need `Origin` exactly equal to a configured origin, else 403 `origin-refused` | `apps/api/src/auth/origin.ts:18-21`, `apps/api/src/app.ts:314` |
| Session | trader session cookie `__Host-x2f_session`; checked before the body is read | `routes.ts:80,194`, `apps/api/src/auth/sessions.ts:20` |
| Rate | per-account bucket: capacity 20, 2 per minute; 429 `slow-down` | `routes.ts:84`, `apps/api/src/limits.ts:187` |
| Success | 204, no body | `routes.ts:263` |

Android: the native HTTP client must send an `Origin` header the API's `config.origins` lists. Today
that list holds the web origin. A native client needs either that exact value or a new entry added
by the API owners. Do not work around the check.

Error codes the client must handle (`{ "error": code }`, thrown as `ApiCallError(status, code)` by
`upload.ts:284-292`):

| Status | Code | Meaning |
|---|---|---|
| 400 | `bad-request` | bad query, bad id, body under 40 bytes or short of its stated length |
| 401 | (session) | no live session |
| 403 | `wrong-party` | `kind=proof` from the seller |
| 403 | `owner-only` / `forbidden` | team member rules (`routes.ts:197-201`) |
| 404 | `not-found` | not a party, unknown trade |
| 409 | `wrong-state` | `proof` outside `secured, paid, refund_requested, disputed` (`routes.ts:70,225`); `evidence` with no open dispute (`:228`) |
| 409 | `not-requested` | `unblurred` the moderator did not ask this side for (`:239`) |
| 409 | `too-many-proofs` | over 5 payment proofs or 5 evidence pieces per side (`store.ts:15,17`, `routes.ts:243`); over 2 videos (`:245`) |
| 409 | `proof-exists` | id used before (`:246`) |
| 411 | `bad-request` | video without a stated length, or chunked (`:128`) |
| 413 | `bad-request` | over the media cap. **Note: 413's code is `bad-request`, not `too-large`** (`routes.ts:90`) |
| 415 | (Fastify) | wrong content type |
| 429 | `slow-down` | budget |

`too-large` exists only as a **client-side** code (`ProofInputError`, `ProofReceiveError`). The
server says 413.

Reading back: `GET /v1/trades/:code/proofs/:id` returns the ciphertext as `application/octet-stream`
with `cache-control: no-store` (`routes.ts:267-283`). An `unblurred` copy is 404 to every trader.

---

## 7. Receive-side checks (what the other party runs on Android's output)

The receiver fetches the ciphertext (`ChatProof.tsx:76-90`), reads at most
`proofCiphertextCap(kind, video)` bytes (`ChatProof.tsx:84`, `seal.ts` `proofCiphertextCap`), decodes the
key (`proofKeyFromBase64`), and calls `decryptProof` (`seal.ts:135-168`). That call refuses with
`bad-ciphertext` when:
- the key is not 32 bytes, the ciphertext is under 40 bytes or over the cap (`:147`);
- AEAD fails, which covers a different trade code, proof id or kind (AAD);
- the SHA-256 of the plaintext differs from the payload's `sha256` (`:163`).

Then `receiveProof(bytes, {mime, width, height}, deps)` (`packages/proof/src/receive.ts:471-518`):

1. `mime` must be one of the receive MIMEs (PNG, JPEG, WebP), else `unsupported` (`:474`). The
   payload schema already limits pictures to PNG and JPEG (`payloads.ts:30`).
2. Bytes `<=` 4 MiB, else `too-large` (`:475`).
3. The sniffed type must equal the declared `mime`, else `unsupported` (`:476`).
4. Header walk with `received = true`:
   - **PNG with `tRNS` is `unsupported`** (`:167`). **JPEG with any APP14 is `unsupported`** (`:223`).
     The sender's cleaner already removes both, so cleaned Android output never carries them.
   - Animation is `unsupported`. Trailing bytes, bad CRC or truncation are `undecodable`.
   - A side over 2600 is `too-large` (`:478`).
5. The header's width and height must equal the envelope's, else `undecodable` (`:479`).
6. Strip metadata again (`pictureOnly`, `:419`): PNG and JPEG go back through the **sender's**
   `cleanImage`. So a JPEG the sender's cleaner would refuse (arithmetic, lossless, CMYK, 2 or 4
   components) is `undecodable` here.
7. Decode the picture alone. The decoded size must match, else `undecodable` (`:488-493`).
8. Redraw onto a fresh canvas and export **PNG** (`apps/web/src/proof/receive.ts:57-64`). The copy
   must be a sound PNG of the same size, `<=` 28 MiB, cleaned again (`receive.ts:48,501-509`).
   Otherwise `render-failed`.

Only the redrawn PNG is ever shown. Error codes: `unsupported | too-large | undecodable |
render-failed` (`receive.ts:59`).

**What Android's sender output must therefore be:** a cleaned PNG (colour types 0/2/3/4/6 with
valid depths, non-interlaced or Adam7, IDATs consecutive, no tRNS) or a cleaned Huffman JPEG (one
frame, 1 or 3 components, no APP segments), with header size equal to the envelope's `width`/`height`,
at most 2600 per side, ciphertext at most 4 MiB. Running `cleanImage` + `assertClean` (4.2) gives
exactly that.

**What Android must run as a receiver:** the same steps 1 to 8, with `BitmapFactory`/`ImageDecoder`
as `decode` and `Bitmap.compress(PNG)` as `render`. The decoder must get the stripped bytes from
step 6, never the received ones. The redrawn bitmap is what is shown.

---

## 8. Video evidence (differs from pictures)

`packages/proof/src/video.ts`, `apps/web/src/proof/video.ts`:
- Evidence only (`kind: 'evidence'`), never a payment proof or an unblurred copy (`seal.ts`
  `proofCiphertextCap`; `payloads.ts:157-168`).
- **No** redaction, re-encode or metadata stripping. The trader's file goes as it is, after a warning
  that the privacy tools work on pictures only (`video.ts` module comment, lines 1-18).
- The type comes from the bytes: ISO-BMFF `ftyp` major brand (MP4 or QuickTime) or a WebM EBML
  DocType of exactly `webm` (`sniffVideo`, `video.ts:115`). HEIC, AVIF, 3GP and M4A brands are refused.
- Caps: ciphertext 50 MiB (`video.ts:34`), file `50 MiB - 40` (`:41`), at most 2 videos per side
  (`:39`).
- Upload: `PUT ...?kind=evidence&media=video` (`upload.ts:273-275`). It **must** state
  `Content-Length` and must not be chunked (411) (`routes.ts:128`).
- Payload: `width: null, height: null, hidden: [], photoTakenAt: null` (`payloads.ts:64-75`).
- Receiver: `receiveVideo` checks the declared type, the size and that the magic matches
  (`receive.ts:542-548`). The bytes then play as they are.

---

## 9. Tests whose fixtures and vectors Android should reuse

Port these as JVM unit tests over the Kotlin code, using the same inputs and expected results:

| Test file | What to reuse |
|---|---|
| `packages/proof/test/fixtures.ts` + `packages/proof/test/fixtures/{clean,metadata}.{png,jpg}`, `animated.webp` | deterministic image builders (stored zlib blocks, so the bytes never depend on a zlib version). Copy the five checked-in files as Android test resources |
| `packages/proof/test/clean.test.ts` | the PNG/JPEG allowlist cases: drops, refusals, byte-identical clean files (`:73-243`), M9 range cap, M10 component count (`:245-280`) |
| `packages/proof/test/receive.test.ts` | the full receive matrix: refusals before decode (`:553-694`), tRNS/APP14 refusal (`:460-519`), WebP cutter (`:405-458`), render cap (`:731`), fuzz and polyglot (`:755-875`, including the `png-meta` case at `:785`) |
| `packages/proof/test/inputHeader.test.ts` | input caps: 20 MiB, 40 MP, the 12,000 x 12,000 header with a tiny body (`:29-48`) |
| `packages/proof/test/redact.test.ts` | texture and mean behaviour (`:30-90`); `padAndMerge` keep-clear and merge rules |
| `packages/proof/test/seal.test.ts` | AEAD round trip, AAD binding, byte flips, **layout and AAD pin** (`:136`), 4 MiB cap (`:147`), base64 key (`:206-232`), proof id format (`:234-256`), `parseProofPayload` matrix (`:309-427`) |
| `packages/proof/test/video.test.ts` | `sniffVideo` brands and WebM DocType |
| `packages/proof/test/photoDate.test.ts` | Exif/XMP time order and offsets |
| `packages/proof/test/detect.test.ts`, `detect-labels.test.ts`, `codeBoxes.test.ts`, `amounts.test.ts` | the OCR-word vectors that decide automatic boxes and the amount keep-clear. Run them over the native OCR's word shape |
| `apps/web/test/proofUpload.test.ts` | the sender's privacy rules: copy-only redaction (`:357`), PNG then JPEG fallback (`:387`), too-large (`:317`), zeroing (`:504`, `:646-670`), unblurred path (`:518-640`) |
| `apps/api/test/proofUploadWire.test.ts` | the end-to-end wire contract against the real route (`:125-200`). Use it as the reference when you test Android against a dev API |

Cross-platform acceptance: an Android-sent proof must pass the **web** `showableProof`
(`apps/web/src/proof/receive.ts:88`). A web-sent proof must pass the Android receiver. Add one
fixture of each direction to both suites.
