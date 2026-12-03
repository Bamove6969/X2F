# Android escrow: monero-ts to native wallet2 (monero_c) plan

Status: decision input for the tech lead. Every X2F fact below cites the code on `main` at the commit
that added this file. Facts about Monero's own C++ (`wallet2`, the Wallet2 API that monero_c wraps)
come from outside this repo. They are marked **(verify)** wherever this doc relies on a method name
or a behaviour. Phase 0 (section 6) settles each one against the exact Monero and monero_c tags the
Android build pins.

## 0. Three facts to know before reading the table

1. **The monero-ts calls are not in `runtime.ts` or `worker.ts`.** Both reach the wallet only through
   the `EscrowEngine`/`EscrowSession` interface (`packages/escrow/src/engine.ts:95-195`). The one
   implementation is `MoneroMultisigEngine`/`MoneroMultisigSession` in `packages/escrow/src/monero.ts`.
   The worker builds it with the network from config (`apps/web/src/escrow/worker.ts:250-263,333-347`).
   The state machine that decides **when** each call runs is `runParty` (`packages/escrow/src/party.ts:497`).
   A native port replaces `monero.ts` and keeps `party.ts` exactly as it behaves today.
2. **There are no `/v1/trades/:code/escrow/*` HTTP routes.** The only escrow HTTP route under a trade
   is `PUT|GET /v1/trades/:code/escrow-backup` (`apps/api/src/trades/backupRoutes.ts:67,83`). Every
   multisig message (prepare, make, kex rounds, address, ready, state export, tx set, done,
   spend.info) travels as a sealed envelope over the **relay WebSocket** `GET /v1/trade/:channel`
   (`apps/relay/src/server.ts:210`, client `packages/escrow/src/transport.ts:40,77`). The join
   challenge is signed with the trade identity (`transport.ts:93-95`, `packages/protocol/src/join.ts:16`).
   The HTTP calls the runtime makes are listed in 0.3.
3. **The daemon is reached only through X2F's node proxy** (`VITE_NODE_PROXY_URL` is `daemonUri`,
   `worker.ts:263`). The proxy forwards an allowlist of monerod paths and json_rpc methods and refuses
   everything else (`apps/node-proxy/src/server.ts:61-91`). It refuses a request whose `Origin` is
   present and differs from the web origin (`server.ts:221-222`). A native wallet2 whose refresh calls
   a path that is not on that list will fail.

### 0.3 HTTP round trips the escrow runtime makes (trader side)

| Route | Purpose | Server | Client |
|---|---|---|---|
| `POST /v1/trades/:code/identity` | register the trade identity with a signed proof | `apps/api/src/trades/identity.ts:61` | `apps/web/src/escrow/adapters.ts:163-171`, `runtime.ts:845-858` |
| `GET /v1/trades/:code/attestation` | moderation-signed participants and terms (202 until ready) | `identity.ts:170` | `adapters.ts:196-202`, `runtime.ts:866-882` |
| `GET /v1/trades/:code` | trade view (state, amount, settling kind) every tick | `apps/api/src/trades/routes.ts:128` | `adapters.ts:159-162` |
| `GET /v1/trades/:code/ruling-statement` | signed dispute ruling (204 until one exists) | `identity.ts:107` | `adapters.ts:173-179`, `runtime.ts:1986-2005` |
| `GET /v1/trades/:code/after-refund-statement` | signed after-refund ruling | `identity.ts:149` | `adapters.ts:181-187`, `runtime.ts:2042` |
| `GET /v1/trades/:code/settled-statement` | signed sweep statement (settled without this device) | `identity.ts:126` | `adapters.ts:189-195`, `runtime.ts:1961` |
| `PUT/GET /v1/trades/:code/escrow-backup` | PGP-encrypted party state backup | `backupRoutes.ts:67,83` | `apps/web/src/escrow/backup.ts:371-400` |
| `/v1/escrow-keys/*` | end-to-end encrypted escrow-key sync | (keySync routes) | `apps/web/src/escrow/keySync.ts:267-312` |
| `POST /v1/trades/:code/events` | the **page** records a user's step (mark paid, release, cancel) before it asks the worker to sign | `routes.ts:141` (types via `clientEvent`, `:41`) | page, not the worker (`runtime.ts:2172-2173`) |

All escrow API calls are same-origin, `redirect: 'error'`, with a 15 s timeout (`adapters.ts:133,146-153`).
Non-GET calls need an exact `Origin` (`apps/api/src/auth/origin.ts:18-21`).

---

## 1. Call map, grouped by phase

Columns: **monero-ts call**, **where** (`monero.ts` line, plus the `party.ts` call site), **what X2F
checks around it**, **native counterpart (verify)**, **behaviour differences and risks**, **wire
pairing** (relay message key from `party.ts:367-379,398-404`, or HTTP route).

Native names: `wallet2::x` is the C++ class that monero-ts's own C++ layer drives. `W2A Wallet::x`
is the Wallet2 API (`wallet2_api.h`), which monero_c exposes as C functions named
`MONERO_Wallet_x`, `MONERO_WalletManager_x`, `MONERO_PendingTransaction_x` **(verify the exact names
in the pinned `monero_libwallet2_api_c.h`)**.

### 1.1 Wallet create and restore

| monero-ts call | Where | X2F checks | Native counterpart (verify) | Differences and risks | Pairing |
|---|---|---|---|---|---|
| `MoneroWalletFull.createWallet(config)` with `networkType`, `regtest`, `password`, `server.uri` | `monero.ts:135-143,664-667`; `party.ts:1441` | password is 32 random bytes per trade, never the user's (`apps/web/src/escrow/store.ts:6-7`, `runtime.ts:839`); state saved before anything is sent (`party.ts:1443-1453`) | `wallet2::generate` / `W2A WalletManager::createWallet` + `Wallet::init(daemon)` | regtest is a **separate flag** on a mainnet-format wallet (`monero.ts:138-139`). Find the native equivalent, or regtest e2e cannot run | none (local) |
| `MoneroWalletFull.openWallet(config)` with `setKeysData`/`setCacheData` from base64 | `monero.ts:669-697`; `party.ts:1438` | `SavedSession` `{v:1, keys, cache}` (`engine.ts:89-93`); an empty cache means a backup restore: keys only, full rescan (`monero.ts:676-677`) | wallet2 load from in-memory key and cache buffers / `W2A WalletManager::openWallet(path)` | **W2A is file-based** (verify). X2F saves the wallet as bytes inside an encrypted record and must save after every nonce-changing step. Native needs either a buffer export shim or encrypted files written atomically with the party state. See invariant I2 | none |
| `wallet.getData()` -> `[keys, cache]` | `monero.ts:650-654`; `party.ts:578` (`persist`) | throws `bad-saved-session` on empty data | `wallet2` keys and cache file data / `W2A Wallet::store(path)` | same as above: the save **must** be atomic with `PartyState` (`party.ts:577-580`) | backup `PUT /v1/trades/:code/escrow-backup` after each save (`backup.ts:350`) |
| `wallet.close()` | `monero.ts:656-658` | none | `W2A WalletManager::closeWallet` | none | none |
| restore from backup (no monero-ts call) | `packages/escrow/src/restore.ts:31-45`, `apps/web/src/escrow/backup.ts:157` | any release not yet signed starts a fresh export round; seq jumps by 1,000,000 | pure X2F logic: port as is | none | relay: new `state.export` attempt |

### 1.2 Multisig prepare, make, exchange

| monero-ts call | Where | X2F checks | Native counterpart (verify) | Differences and risks | Pairing |
|---|---|---|---|---|---|
| `prepareMultisig()` | `monero.ts:194-196`; `party.ts:1450` | the message must start with `MultisigxV2R1` and decode to 128 bytes; signer key = bytes 32..64 (`kexSignerKey`, `monero.ts:116-133`) | `wallet2::get_multisig_first_kex_msg` / `W2A Wallet::getMultisigInfo()` | X2F parses the message format. A Monero version that changes the round-1 layout breaks `kexSignerKey` | relay `msig.prepare:0` to both peers |
| `makeMultisig(peers, 2, password)` | `monero.ts:204-214`; `party.ts:685` | exactly 2 peers; both are round-1 messages; three distinct signer keys including this wallet's own (`monero.ts:205-212`); refusal is `PartyError('bad-state')` before any address is sent (`party.ts:665-672`); each step echoes digests of the previous step from both peers (`party.ts:644-663`) | `wallet2::make_multisig(password, info, threshold)` / `W2A Wallet::makeMultisig(info, threshold)` | the W2A call may not take the password (verify). The kex messages must be **byte-compatible with the peers' monero-ts 0.11.22** and the moderation service (Node, same monero-ts, `packages/escrow/package.json:14`). Pin the same Monero release | relay `msig.make:1` |
| `exchangeMultisigKeys(peers, password)` + `getMultisigInfo().getIsReady()` | `monero.ts:216-220`; `party.ts:687` | at most 12 rounds (`party.ts:396,697`); echo check each round | `wallet2::exchange_multisig_keys` + `wallet2::get_multisig_status` / `W2A Wallet::exchangeMultisigKeys(info, force)` + `Wallet::multisig()` | same version-match risk | relay `msig.kex:N` |
| `getMultisigInfo()` + `getPrimaryAddress()` | `monero.ts:226-233`; `party.ts:689` | address only from a **ready, 2-of-3** wallet, else `bad-multisig` and the address is never read (`monero.ts:228-231`); all three parties must report the same address (`party.ts:707-730`); check words from participants + address shown to the user (`runtime.ts:1019`) | `wallet2::get_multisig_status` + `get_account().get_public_address_str` / `W2A Wallet::multisig()` (`isMultisig`, `isReady`, `threshold`, `total`) + `Wallet::mainAddress()` | none known | relay `msig.addr:0`, then `msig.ready:0` |

### 1.3 Sync and balance

| monero-ts call | Where | X2F checks | Native counterpart (verify) | Differences and risks | Pairing |
|---|---|---|---|---|---|
| `setDaemonConnection({uri, timeoutMs})` + `sync()` | `monero.ts:235-247`; via `party.ts:530` (`bounded`) | 15 s timeout (`engine.ts:40`) plus a party backstop of 20 s (`party.ts:509-528`); a timeout is `daemon-unavailable`, retried on the next tick, never fatal | `wallet2::refresh` / `W2A Wallet::init` + `Wallet::refresh()` | **monero-ts can abandon a slow call** (`monero.ts:37-50` races it). A blocking JNI call cannot be abandoned. Run wallet calls on one dedicated thread and never re-issue a nonce-related call while one is in flight (`party.ts:509-513`) | node proxy only (`server.ts:61-91`) |
| `getBalance()`, `getUnlockedBalance()` | `monero.ts:246,443-447` | funds ready = `balance > 0 && balance == unlocked && sum(payouts) == balance` (`party.ts:775-778`); a release is always a full sweep (`monero.ts:442-447`) | `wallet2::balance(0)` / `unlocked_balance(0)`; `W2A Wallet::balance(0)`, `unlockedBalance(0)` | none | none |
| `getTransfers({isIncoming:true, accountIndex:0})` | `monero.ts:249-266`; `party.ts:1566` (`funds()`) | grouped by tx; `confirmations`, `unlocked = isLocked === false`, `height` only when confirmed | `wallet2::get_payments` + pool / `W2A Wallet::history()` -> `TransactionInfo` | W2A has no direct "locked" flag per transfer (verify). Derive it from unlock time and height, and test it against monero-ts output on the same chain | none |
| `getHeight()` | `monero.ts:268-270`; `party.ts:1568` | none | `wallet2::get_blockchain_current_height` / `W2A Wallet::blockChainHeight()` | none | none |
| `getTxs({isOutgoing:true})` | `monero.ts:272-287`; `party.ts:958,1569` | `spentAtomic = outgoing + fee` | `wallet2::get_payments_out` / `W2A history()` filtered by direction | none | none |
| `getTxs({hashes, isOutgoing, isConfirmed})` (`spentBy`) | `monero.ts:640-648`; via `party.ts:533` | true only for this wallet's own confirmed outgoing tx with that exact hash | as above, filtered by hash and confirmation | none | none |
| plain `fetch POST /get_transactions` (`txStatus`, `txHeight`, `txFee`) | `monero.ts:331-363,601-634`; via `party.ts:531-532` | `txStatusOf`: `block`, `pool` or `none`; `none` **only** when the daemon lists the hash in `missed_tx`; any other answer is `daemon-unavailable` (`monero.ts:164-184`); `redirect:'error'`, `credentials:'omit'`, `cache:'no-store'` (`monero.ts:621-624`) | not wallet2: a plain HTTPS call from Kotlin | port `txPlaceOf` verbatim. Keep the same fetch hygiene | node proxy `/get_transactions` |

### 1.4 Release: export and import state

| monero-ts call | Where | X2F checks | Native counterpart (verify) | Differences and risks | Pairing |
|---|---|---|---|---|---|
| `exportMultisigHex()` | `monero.ts:434-436`; `party.ts:1000` (release), `:1189` (spend.info) | the export's nonces are **saved with the wallet before they are sent** (`party.ts:1000-1003`); spend.info is exported only after this party's release is done (`party.ts:1155-1158`) | `wallet2::export_multisig` / `W2A Wallet::exportMultisigImages(string&)` | none | relay `state.export:<tag>.<attempt>` to the counterpart; `spend.info:0` to mod |
| `importMultisigHex([peer])` | `monero.ts:438-440`; `party.ts:886` (release), `:1224` (spend.info, mod) | garbage becomes a refused attempt (`payout-mismatch`), not a crash (`party.ts:884-890`); import every peer in **one** call (`engine.ts:147`) | `wallet2::import_multisig` / `W2A Wallet::importMultisigImages(vector)` | W2A returns a count, not a throw (verify); map failure to the same refused-attempt path | relay `state.export:*` from the counterpart |

### 1.5 Tx build (builder)

| monero-ts call | Where | X2F checks | Native counterpart (verify) | Differences and risks | Pairing |
|---|---|---|---|---|---|
| `createTxs({accountIndex:0, destinations in feeSplitLayout order, subtractFeeFrom, relay:false})` | `monero.ts:449-487`; `party.ts:1012` | `checkPayouts` (non-empty, positive, distinct addresses) (`verify.ts:136-145`); full sweep (`monero.ts:452`); exactly 1 tx (`:473`); the builder checks its own set with `describeMultisigTxSet` + `checkTxSet` (`:476-477`); a set that can never be built (`UNBUILDABLE`, `engine.ts:37`) gives up at once (`party.ts:1023-1034`); the set is saved before it leaves and never rebuilt (`party.ts:1013-1022`) | `wallet2::create_transactions_2(dsts, mixin, 0, priority, extra, 0, {}, subtract_fee_from_outputs)` / `W2A Wallet::createTransactionMultDest(...)` then `PendingTransaction::multisigSignData()` | **Two gaps to check first.** (a) `subtractFeeFrom`: the fee comes off specific outputs (owner 16 Nov rule, `engine.ts:1-12`). The W2A call may not take that argument (verify); if it does not, a C++ shim over wallet2 is needed. (b) The builder keeps the tx **secret key** from the build (`txs[0].getKey()`, `monero.ts:478,484`) and the fee (`:480,485`). W2A's `PendingTransaction` may not expose the key (verify) | relay `release.txset:<tag>.<attempt>` |
| `getTxSet().getMultisigTxHex()` | `monero.ts:474-475` | non-empty or `build-failed` | `PendingTransaction::multisigSignData()` | none | carried in `release.txset` |
| `getOutputs({accountIndex:0})` (count only) | `monero.ts:508` (co-signer's fee bound) | inputs = max(1, number of escrow outputs) | `wallet2::get_transfers` / W2A coins list (verify that it exists in the pinned tag) | a wrong count only loosens the bound by weight, which is capped (`verify.ts:113-119`) | none |

### 1.6 Describe and verify the tx set (co-signer; the builder runs it too)

| monero-ts call | Where | X2F checks | Native counterpart (verify) | Differences and risks | Pairing |
|---|---|---|---|---|---|
| `describeMultisigTxSet(hex)` -> per tx: `fee, unlockTime, changeAmount, inputSum, outputSum, destinations[{address, amount}]` | `monero.ts:145-155,476,501`; `party.ts:1088` | `checkTxSet` (`verify.ts:168-195`): exactly 1 tx; fee > 0, at most `MAX_NETWORK_FEE` (0.01 XMR) and at most `feeCeiling`; **no change output**; **unlock time 0**; payouts sum to the balance; `inputSum == balance`; same count and addresses; every amount exact except fee bearers, each short by exactly its `networkFeeShares` share; outputs + fee = inputs. `feeCeiling` = 4 x normal per-byte fee x estimated weight, rounded by a mask capped at 1e8, floor 0.0002 XMR (`verify.ts:23-119`). A failure before signing starts a new attempt (`party.ts:1089-1094`). The commitment and the fee bound are saved before signing (`party.ts:1095-1099`) | wallet2 multisig tx set load + per-ptx `tx_construction_data` (sources, splitted destinations, change, unlock time) / **W2A `Wallet::restoreMultisigTransaction(signData)` returns a `PendingTransaction` that, as far as this doc knows, does not list destinations, change or input sum (verify)** | **The riskiest part of the port.** The co-signer must read these six fields from the *decoded set*, never from the builder's word. If the pinned W2A cannot give them, a C++ shim over wallet2 is required. Port `checkTxSet`, `feeCeiling`, `estimateTxWeight` and `parseFeeEstimate` verbatim as pure Kotlin and run their tests | relay `release.txset` received |
| plain `fetch POST /json_rpc get_fee_estimate {grace_blocks:10}` | `monero.ts:521-542` | `fees[1]` (normal), else 4 x `fee`; anything else is `daemon-unavailable`, never "no bound" (`verify.ts:93-103`) | not wallet2: plain HTTPS | none | node proxy json_rpc `get_fee_estimate` |

### 1.7 Sign and submit

| monero-ts call | Where | X2F checks | Native counterpart (verify) | Differences and risks | Pairing |
|---|---|---|---|---|---|
| `signMultisigTxHex(hex)` | `monero.ts:544-562`; `party.ts:1104` | `checkRelease` runs again first, offline, with the saved fee bound (`monero.ts:546`); signs **exactly** the hex that was checked, never re-fetched (`:547-549`); a refusal to sign is a refused attempt (`:553-557`); exactly 1 tx hash (`:560`); signed hex and hash saved before submit (`party.ts:1105-1108`) | `wallet2::sign_multisig_tx` / `W2A restoreMultisigTransaction` -> `PendingTransaction::signMultisigTx()` -> `txid()` | none beyond 1.6 | none until submit |
| `submitMultisigTxHex(signedHex)` | `monero.ts:564-568`; `party.ts:1119` | exactly 1 hash; `cosign` checks the broadcast hash equals the signed one (`monero.ts:570-575`); on a failed submit the daemon decides: `pool` waits, `none` + empty balance becomes `superseded` (`party.ts:1120-1132`); resubmitting the same signed tx is harmless (`party.ts:509-513`) | `wallet2::commit_tx` / `PendingTransaction::commit()` | W2A commit may need the full signed set loaded in the pending object (verify) | node proxy `/sendrawtransaction`; relay `release.done:<tag>.0` to the builder |
| (builder) DONE handling: `sync` + `spentBy` + `txSeen` + tx-key proof | `party.ts:1042-1063` | never takes the co-signer's word: this wallet must show its outputs spent by that tx in a block, the daemon must have it in a block, and the builder's saved tx key must prove the payouts (`keyAllows`, `party.ts:938-941`) | as 1.3 and 1.8 | none | relay `release.done` received |

### 1.8 Tx-key proofs

| monero-ts call | Where | X2F checks | Native counterpart (verify) | Differences and risks | Pairing |
|---|---|---|---|---|---|
| `getTxKey(txHash)` | `monero.ts:289-297`; `party.ts:1188,1722` | must match `TX_KEY` (1 to 17 x 64 hex, `monero.ts:68`); "none stored" is `null` | `wallet2::get_tx_key` / `W2A Wallet::getTxKey(txid)` | none | sent in `spend.info:0` (`txKey` field) |
| `checkTxKey(txHash, txKey, address)` (`txKeyPays`) | `monero.ts:299-324`; `party.ts:919-934,1700-1702` | every 32-byte chunk must be a reduced, non-zero scalar **before** the call (`isTxKey`, `monero.ts:52-75`: a bad scalar aborted the WASM); every payout must receive > 0; each fee bearer short by at most its share; fee at most `MAX_NETWORK_FEE`; out of the pool; "failed to get transaction from daemon" is `unavailable`, never "bad key" (`monero.ts:312-314`) | `wallet2::check_tx_key` / `W2A Wallet::checkTxKey(txid, key, address, received, in_pool, confirmations)` | native code may assert on a bad scalar too: keep the pre-check | node proxy `/gettransactions` (allowed again for this, `server.ts:54-59`) |
| `MoneroDaemonRpc.getTx` + `checkTxKey` + `getOutputs` key images (`proveTx`) | `monero.ts:365-432` | **moderator only** (`apps/moderation/src/watcher.ts:497`); not used by a trader device | not needed on Android | none | none |
| settled-without-device check | `apps/web/src/escrow/settled.ts:151-190`, `runtime.ts:1961` | `verifySettledStatement` against the pinned key, then `txHeight` + `keyPays` on this device's own daemon (`packages/trade/src/settledStatement.ts:130`) | uses 1.3 and the `checkTxKey` row above | none | `GET /v1/trades/:code/settled-statement` |

### 1.9 Refunds and cancels

There is no separate wallet call. Every refund, cancel and ruling is the same build (1.5), check
(1.6), sign and submit (1.7) path with another `Outcome`. Who builds and who co-signs is fixed per
kind in `ROUTE` (`apps/web/src/escrow/policy.ts:146-152`):

| Kind | Builder | Co-signer | Gate in `cosignPolicy` |
|---|---|---|---|
| `release` | seller | buyer | buyer: payout pinned (`policy.ts:248-249`); seller: state `secured`, `paid` or `settling` |
| `lapse-refund` | seller | buyer | `lapsed` and underfunded (buyer) |
| `auto-refund` | seller | mod | `settling` as `auto-refund`, never after "I've paid"; mod side: `packages/escrow/src/autoRefund.ts:24` |
| `buyer-cancel` | buyer | mod | open states, never after paid; mod side: `autoRefund.ts:61` |
| `mutual-cancel` | buyer | seller | `settling` as `mutual-cancel`, never after paid |
| `dispute-buyer` / `dispute-seller` | mod | either trader | only against a verified ruling statement (`policy.ts:275-279`) |

The fee comes off payout 0 when no payout is marked (every refund), else off the marked ones
(`verify.ts:151-154`). A later release after late funds is mod-built only (`party.ts:17-31`).

### 1.10 Web-only plumbing with no native counterpart

`LibraryUtils` worker loader (`packages/escrow/src/moneroWorker.ts`, `apps/web/src/escrow/moneroWorker.ts`,
hash pinned in `tools/monero-worker.sha256`) and the in-process fetch shim for regtest
(`packages/escrow/src/inProcessHttp.ts`). Drop both. The regtest worker problem they solve
(`monero.ts:681-689`) does not exist natively.

---

## 2. Security invariants a native port must keep

Each one is enforced today in the code cited. A port that skips any of them is not equivalent.

| # | Invariant | Enforced at |
|---|---|---|
| I1 | **One runner per trade.** Two parties signing from the same saved nonces leak the key share (R26). Web: an exclusive Web Lock per trade, `unsupported-browser` without one | `runtime.ts:8-12,464-466,2349` |
| I2 | **Save before acting, never rebuild or re-sign.** Wallet and party state are saved after every step that makes or uses nonces, before the message leaves. The same export, set or signed tx is resent after a restart, never a new one. Never resume a save older than the last cosign | `party.ts:577-580,1000-1003,1013-1022,1095-1099,1105-1108`; `engine.ts:188-193` |
| I3 | **Restore means a fresh round.** A restored party never builds or signs from backed-up nonces | `restore.ts:1-45`; `backup.ts:157` |
| I4 | **Wallet password and secrets.** 32 random bytes per trade, never a user password, stored apart, wrapped by a non-extractable AES-256-GCM key with the store name and trade code bound in as additional data. Secrets never leave the worker | `store.ts:1-12`; `runtime.ts:839`; `worker.ts:1-6` |
| I5 | **Attested participants or nothing.** Register the identity with a signed proof, then verify the attestation against the pinned moderation key, this trade, role, own keys, deal, own address, pay window, method and time. Any failure means no party runs | `runtime.ts:845-858,864-937`; `packages/trade/src/attestation.ts:449` |
| I6 | **Setup integrity.** Echoed digests catch equivocation; three distinct signer keys; address only from a ready 2-of-3; all three addresses equal; nobody funds before both peers confirm | `party.ts:644-663,707-730`; `monero.ts:204-233` |
| I7 | **Check words.** Shown from participants + escrow address so users can compare out of band | `runtime.ts:1019`; `packages/trade/src/checkWords.ts:17` |
| I8 | **`cosignPolicy` is the only gate before `settle`.** Payouts must equal exactly the set this device works out from its own balance (only when balance == unlocked) and the signed terms; the API view must agree with the stored deal; lien and owed-fee figures must be exactly the ones accepted | `runtime.ts:1387-1397`; `policy.ts:203-269,282-288` |
| I9 | **Payout pin.** A buyer co-signs nothing that pays its payout unless that address is pinned on this device (added here, or confirmed with the `confirm-payout` tap). The pins are encrypted with the address as additional data | `policy.ts:248`; `runtime.ts:1330-1336,2211-2215,2253`; `apps/web/src/escrow/payoutPins.ts:1-18` |
| I10 | **Consent taps.** Only `release, build-refund, buyer-cancel, propose-cancel-sign, paid, signal, confirm-payout` are accepted. A tap must fit the fresh trade view. It changes the record only once its save succeeds. "I've paid" fixes the amount | `worker.ts:80`; `runtime.ts:2155-2300` |
| I11 | **Rulings only from a verified statement.** Signed by the pinned key, for this trade and the escrow address this device's own party derived, rounds 1 or 2, naming the winner, paying exactly the set this device computes. The API's unsigned "disputed" is never enough | `runtime.ts:1986-2005`; `policy.ts:1-30,275-279`; `packages/trade/src/rulingStatement.ts:94,123` |
| I12 | **The co-signer's tx-set check** (1.6): no change, no unlock time, exact payouts, bounded fee; sign the exact checked hex | `verify.ts:168-195`; `monero.ts:498-562` |
| I13 | **Never take a peer's word for "done".** Chain proof from this wallet and daemon, plus the tx key | `party.ts:938-963,1042-1063` |
| I14 | **Daemon hygiene.** Only the configured node proxy, no redirects, no credentials, no cache; bounded timeouts; `none` only on `missed_tx` | `monero.ts:164-184,521-542,612-634`; `party.ts:509-535` |
| I15 | **Serialised wallet calls.** All session calls and state changes go through one queue | `party.ts:562-573` |

Android mapping notes (requirements, not API claims): I1 needs a process-wide lock per trade and a
single process that owns the wallet. I4 maps to an Android Keystore non-extractable AES-GCM key with
the same additional-data binding. I15 means one wallet thread; JNI calls block, so the timeout
behaviour in I14 becomes "stop waiting, keep the thread", never "start the call again".

---

## 3. Option A: native port (wallet2 through monero_c and JNI)

What gets written in Kotlin: `party.ts`, `runtime.ts` (the parts that run trades), `policy.ts`,
`verify.ts`, `settled.ts`, `restore.ts`, the transport, and the protocol and trade packages they use
(seal/open, attestation, rulings, check words). What gets bound by JNI: the rows of section 1.

Pros: real background execution under Android's lifecycle rules, Keystore-backed secrets, no WebView
memory ceiling, native speed for sync.

Cons: a **second implementation of the signing path**. Every invariant in section 2 has to be
re-proven, and the parity risks in 1.2 (kex format), 1.5 (fee subtraction, tx key) and 1.6 (describe)
need C++ work if the W2A surface is short. The moderation service and web peers stay on monero-ts
0.11.22, so the native Monero version must stay in step with them.

## 4. Option B: host the existing escrow worker in a WebView or JS engine

Run `apps/web/src/escrow/worker.ts` unchanged, with monero-ts's WASM, inside the app.

Pros:
- The audited code runs **byte for byte**: every invariant in section 2, every test, and the same
  monero-ts build as the peers and the moderation service. No parity risk in 1.2, 1.5 or 1.6.
- One code path to fix and review for web and Android.

Cons and requirements, each tied to the code:
- The runtime needs Web Locks (`runtime.ts:464-466`), IndexedDB with non-extractable WebCrypto keys
  (`store.ts:8-10`, `payoutPins.ts:16-18`), a module Web Worker plus monero-ts's own worker
  (`worker.ts:299`), `fetch` and `WebSocket`. A full WebView provides these. A bare JS engine needs
  shims for all of them (verify per engine). An engine with no WebAssembly cannot run monero-ts at all.
- **Origin**: the API refuses non-GET calls without an exact configured `Origin` (`origin.ts:18-21`).
  The node proxy refuses a present, different `Origin` (`node-proxy/src/server.ts:221-222`). A WebView
  must load the worker from the web origin itself, or the API and proxy owners must add an app origin.
- **Session**: the cookie is `__Host-x2f_session` (`apps/api/src/auth/sessions.ts:20`). The WebView's
  cookie jar must hold it.
- **Lifecycle**: the party's timers and resends (`party.ts:604-641,1460`, every 3 s, backing off to 60 s) stop when
  the system suspends the WebView. Settlement then waits for the next foreground, as it does in a
  closed browser tab today. A foreground service can keep it running (verify policy limits).
- **Secrets at rest** live in the WebView's IndexedDB under WebCrypto keys, not in the Android Keystore.
- **Memory**: the repo documents a WASM heap that never shrinks for libsodium
  (`packages/proof/src/video.ts:23-33`). monero-ts's heap has not been measured here. Measure it in
  the target WebView before choosing this option.

## 5. Recommendation input (for the lead's choice)

- Option B gives escrow parity on day one, with the WebView's lifecycle and storage limits.
- Option A gives a fully native app, at the cost of a second signing implementation with the
  section 1 gaps.
- A hybrid is possible: native UI and API, with the escrow worker alone in a headless WebView
  (Option B for sections 1 and 2 only).

The phased plan below is for Option A. Phase 0 is worth doing under either option, because it
measures the gaps.

## 6. Phased plan for Option A (riskiest first)

| Phase | Work | Exit test |
|---|---|---|
| 0. Surface audit | Pin Monero and monero_c tags. For every **(verify)** in section 1 confirm the call exists and returns what X2F needs. Decide the C++ shim list: describe-set fields (1.6), `subtract_fee_from_outputs` (1.5), builder tx key (1.5), in-memory key and cache save (1.1), regtest flag (1.1) | written list, each item with the header line it came from |
| 1. Describe and verify parity | Native describe of a tx set built by monero-ts; Kotlin `checkTxSet`, `feeCeiling`, `estimateTxWeight`, `parseFeeEstimate` | the same hostile sets the TS tests use (change output, unlock time, extra output, fee over the bound) are refused identically; port `packages/escrow` engine tests that build hostile sets through `MoneroMultisigSession.wallet` (`monero.ts:188-189`) |
| 2. Mixed-fleet multisig | Native party completes prepare, make and kex with two monero-ts peers (web + moderation) on regtest; same escrow address | regtest e2e: all three addresses equal, check words equal |
| 3. Nonce safety (I1 to I3) | Atomic save of wallet + party state; one runner per trade; restore = fresh round | kill the process after each of export, build, cosigning and signed; on restart the same bytes are resent and nothing is re-signed |
| 4. Build, sign, submit, both directions | Android as builder with a web co-signer and the reverse; fee bearers per `feeBearers` | release, mutual cancel, buyer cancel (mod co-signs) and a ruling, each landed and proven by tx key |
| 5. Policy and runtime | Kotlin `cosignPolicy`, attestation and ruling verification, payout pins, consent taps (I5 to I11) | port `apps/web/test` escrow runtime and policy tests as JVM tests |
| 6. Proofs and settled-without-device | `txKeyPays` path, `verifySettledStatement` | a trade settled by the other two parties is proven on the Android device's own daemon |
| 7. Node proxy | Run native wallet2 refresh through `apps/node-proxy` | no refused call; if one is refused, raise it with the proxy owners, never widen the list from the client side |
