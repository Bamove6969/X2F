# Lien recovery (owner rules, 16 Nov 2026)

Status: built on `wip/third-lien-recovery` (on the lead's dispute stack), merged onto main on
`merge/lien` (26 Nov 2026; see "Merged onto main" at the end), except where marked NEEDS_*.

**Switched on (owner, 2 Dec 2026: "Switch liens on").** Recovery needs two switches, and both are now
on: the API's `site_flags.liens_enabled` (migration 980; a database row, so a compromised API holds
it) and the moderation service's own `MOD_LIEN_RECOVERY` (on unless set to `off`; re-review N1,
below). Either can be turned off on its own: `update site_flags set liens_enabled = false` stops new
liens and new reserves; `MOD_LIEN_RECOVERY=off` stops the moderation service signing any recovery.
The NEEDS_* items below were still open when the owner switched liens on; they are known gaps, not
blockers the owner kept.

Built: `@x2f/staff` lienRecovery.ts (rate request rules); `@x2f/trade` optional `lienRecovery` in
the attested terms, `expectedRecovery`, the limits, `payoutsFor`/`sweepMinimums`, the signed
`LienStatement` and `RecoveryAddressStatement`; migration 820; the API's reserve at take (with the
buyer's accepted figure), record on settle, staff rate routes (`lien-rate` key tap),
`GET /v1/account/liens`, its preview and the creditor's recovery address route; the moderation
service checks, signs and pays it; the web quote shows it before the take, the devices verify it, and
Settings → What you owe. Provisional owner answers of 17 Nov below; Q1/OQ1 (the rate) answered by
the owner on 26 Nov 2026: 100%, default and ceiling (migration 890). The seller-debtor case answered
by the owner on 27 Nov 2026, option (a), and built on `feat/seller-lien` (migration 891, both
services; "Debtor is the seller" below). Owner decision 26 Nov 2026
(5:43, 5:51 and 5:53 PM), built on `feat/lien-grace` (migration 900): the ruling chooses how the lien
is paid, "Collect now" (with a share, default 100%) or "7 days to pay the agreed way" (see "Grace"
below), and a senior approves a lower share without a key tap.

## The owner's rules

1. Partial recovery: a trade recovers what its proceeds allow and the rest carries forward.
2. No double compensation: every amount recovered is tracked against the lien; the creditor never
   receives more than the moderator determined they were owed.
3. Option b: an active lien no longer blocks trading (owner 26 Nov 2026: a vendor at fault may still
   accept new trades). The debtor is told their proceeds are deducted at a rate until the lien is
   paid: by default 100% (owner 26 Nov 2026: "100% of their earnings are pulled until they pay back
   in full"), less only what the buyer's payout must keep to work (Q1 below). A moderator may propose
   a lower rate with a required reason; a senior moderator approves or rejects it; until approved
   the current rate applies.
4. Evidence before enforcement: a payment marked as sent is not proof money arrived.

## What a lien owes the creditor

A lien carries `amount_atomic` (owed to the creditor, the trade's XMR) and `fee_atomic` (the unpaid
1% owed to X2F, D-063). Recovery pays the creditor only, so:

- `remaining = amount_atomic − sum(lien_recoveries.amount_atomic)`, never negative (rule 2).
- The lien becomes `repaid` exactly when `remaining` reaches 0 **and** `fee_atomic = 0`. A lien that
  also carries X2F's 1% stops recovering at 0 but stays `active` (it no longer blocks trading):
  NEEDS_OWNER_LIEN_FEE_AFTER_COMPLY (review L2 option a: move the 1% into `fees_owed`, collected as
  "Owed fees" below). Tripwire in the API tests.

## Data (migration 820)

- `lien_recoveries` (add-only ledger): `lien_id`, `trade_code`, `amount_atomic > 0`, `at`; one row per
  lien and trade. A trigger refuses update, delete and truncate, and refuses an insert that would make
  the sum exceed the lien's `amount_atomic` (locks the lien row first).
- `lien_recovery_holds`: the amount a trade in progress has reserved at take (its signed terms carry
  it), with the lien's rate and the creditor's signed address statement as they were then (what the
  buyer accepted: a rate approved or an address signed after the take changes nothing this trade
  carries). `open` → `recovered` (the trade completed, a ledger row is written in the same transaction) or
  `released` (cancelled or refunded: nothing was recovered). Holds keep two concurrent trades from
  reserving the same remainder: at take `free = remaining − open holds` under the lien's row lock.
- `liens.creditor_address` with `creditor_address_statement` and `_sig` (Q2): the address the
  creditor's own device signed for its recoveries (null until it does; SQL keeps the three together).
- `lien_statements` (review B1): the moderation service's latest signed LienStatement per lien.
- `liens.recovery_rate_bps` (default 10000, 1..10000 in SQL since migration 890, Q1) and `lien_rate_requests`: `proposed_bps`,
  `reason` (required, 1..500 chars), `proposed_by`, `status` (`pending` → `approved` | `rejected`),
  `decided_by` (never the proposer), timestamps. Approving sets the lien's rate in the same transaction.
  One pending request per lien.

## Where proceeds come from (debtor is the buyer)

At take (or the poster-buyer's set-up), if the buyer has an active lien with something left, the
creditor has signed a recovery address (Q2) that is none of the trade's own addresses and not X2F's fee
wallet (`X2F_FEE_WALLET`) (review B2; another account's wallet is refused when the creditor signs the
address and when anyone else adds it as a wallet, never read at take: audit 28 Nov 2026, see Q2), the
API reserves exactly

    recovery = expectedRecovery(proceeds, rate, left)
             = min(floor(proceeds × rate / 10000), left, lienRecoveryCap(proceeds)), or 0 when under 0.01 XMR

(@x2f/trade `expectedRecovery`), where `proceeds` is what the release pays the buyer (amount, or
amount − fee on a buyer's ad), `rate` the lien's (default 100%, at most 100%: Q1), `left` the lien's
amount less what is recovered and less the holds of other trades that still count, and
`lienRecoveryCap` all of the proceeds except `LIEN_BUYER_KEEPS_ATOMIC` = `MAX_NETWORK_FEE` + 1 atomic
unit, which the buyer's output keeps so the payout works (Q1, review B3). A figure under 0.01 XMR is
not reserved: the remainder carries forward (Q5).

**The buyer sees and accepts it before the take (review B1).** The quote reads
`GET /v1/account/liens/preview` for the amount and wallet and shows "Paid to the person you owe" and
what the buyer receives; Trade waits until it is read. The take sends the figure
(`lienRecoveryAtomic`); the API refuses any other reserve with 409 `lien-recovery-changed` and keeps
nothing, and the quote reads the figure again. The device keeps the accepted figure
(`ConfirmedTrade.lienRecoveryAtomic`), accepts only signed terms that carry exactly it
(`verifyAttestation`), and its co-sign policy refuses any set whose signed recovery differs
(`cosignPolicy`). A poster who buys sees it on the accepted sheet and accepts it with the wallet.

**Signed terms.** `AttestedTerms` gains an optional `lienRecovery: { address, amountAtomic }` (absent
when nothing is recovered, so every existing trade's terms and bytes are unchanged). The moderation
service signs it only as below (Security); `payoutsFor` for `release` and `dispute-buyer` takes it
from the terms and pays `[buyer: proceeds − recovery, fee, creditor: recovery, seller: surplus]`. The
seller's device, the buyer's device and the moderation gate each build the set from the attested
terms through the shared `recoveryOf`, which refuses a recovery above `lienRecoveryCap`, under
0.01 XMR or to one of the trade's own addresses, so a forged set is refused by every co-signer. A
refund or full reversal never pays a recovery.

**Recorded only on evidence (rule 4).** The ledger row is written when the trade reaches `released`
through the chain-observed `settled` event, never on "I've paid" or a claim. A refund seen on chain, or
a close before any escrow was set up, releases the hold. A trade that closed with an escrow keeps its
hold (review M2): late coins can still be escalated and ruled for the buyer, and that payout pays the
signed recovery. The hold stops counting once the trade has been closed without a coin for
`WATCH_CLOSED_DAYS` (30), as the moderation service's own count does, and is then released
(re-review N3: the retention job `releaseStaleRecoveryHolds`, and `complied` itself first; logged
`lien.recovery-released`). A recovery paid after that (late coins ruled for the buyer) is still
recorded when the trade's attested terms carry exactly that hold's figure; past what is still owed it
records only what was owed, logs `lien.over-recovered`, and raises the `lien-over-recovered` owner
alert (detail: the lien's own case as `trade`, the paying trade as `paidBy`, the excess as
`amountAtomic`, and a message; the staff site links it to the lien's case).
`complied` refuses (409 `lien-recovery-in-flight`) while the lien has an open hold that still counts. The same rule for the lien code: `complied` (which repays a restitution lien) is
a system event only (tested), and its future route (NEEDS_TASK_12_TX_PROOF) must emit it only after
the tx proof is checked on chain: the seller's "sent" claim and uploaded evidence are not receipt.

**Network fee (review M5; built 27 Nov 2026 with the seller case).** Under the owner's rule "each
receiver pays its own payout network-fee share", every creditor output (the buyer's recovery and the
seller's extra) is marked `bearsNetworkFee: true` in both release lists (`payoutsFor`,
`sweepMinimums`), after X2F's fee outputs, so the buyer never pays the creditor's share. It is safe
to mark: Q5 never reserves less than 0.01 XMR (= `MAX_NETWORK_FEE`, the most any share can be), so
wallet2 never sees a bearer not larger than its share. The buyer's output still keeps at least
`MAX_NETWORK_FEE` + 1 atomic unit (`LIEN_BUYER_KEEPS_ATOMIC`, Q1). The ledger keeps recording the
gross recovery (what the debtor gave up); the creditor receives that less its share, never more
(rule 2). `feeWalletNetworkFee(kind, fee, fee1pct, recoveryOutputs)` takes the real bearer list
(buyer, X2F's outputs, 0-2 recovery outputs; the seller's surplus bears nothing and does not change
X2F's shares, tested), and the API books it with the number of recoveries the attested terms carry.
At most six outputs (buyer, fee, payroll, two creditors, surplus), the most `feeSplitLayout` takes;
tested for every fee share in packages/trade sellerLien.test.ts.

## Debtor is the seller (owner 27 Nov 2026, option (a))

The owner (Jess, 27 Nov 2026): "Extra XMR on each sale: they keep selling, but each sale's escrow
must also hold the lien payment, which goes to the person owed until it's paid off." A selling
debtor receives fiat off-platform, so nothing can be withheld from them; instead they fund extra.

**The figure.** At take (before the trade row is written: the extra is part of the funding plan),
if the seller has an active lien with something left and a creditor address as for the buyer case
(Q2, review B2; also not the buyer's wallet and never the address the buyer's own recovery uses: one
output per address), the API reserves

    sellerRecovery = expectedSellerRecovery(take, rate, left)
                   = min(floor(take × rate / 10000), left, sellerLienRecoveryCap(take)), or 0 when under 0.01 XMR

(@x2f/trade `expectedSellerRecovery`), where `take` is the trade amount at take, `rate` the lien's
(100% by default: the seller then funds the sale twice over until the lien is paid), and `left` as
for the buyer (`free = remaining − open holds`, under the lien's row lock). `sellerLienRecoveryCap`
is 100% of the take: there is no proceeds output to keep alive. Under 0.01 XMR nothing is reserved
and the remainder carries forward (Q5). A lien whose creditor is this trade's buyer is skipped (the
buyer cannot be paid twice in one set).

**Where it lives.**
- `lien_recovery_holds.debtor_side` (`'buyer'` | `'seller'`, migration 891; every earlier hold is
  `'buyer'`): one hold per trade and side (unique `(trade_code, debtor_side)`), the side fixed like
  the lien, trade and amount (the guard trigger). Holds and the ledger (`lien_recoveries`) are shared:
  a trader who both buys and sells reserves against one remainder. Both parties of one trade may owe
  liens; each is recovered on its own.
- `trades.seller_lien_recovery_atomic` (0: none), written once at take and never changed (trigger
  `trades_seller_lien_fixed`), so the funding plan stays what the seller accepted even if the hold is
  later released. The machine's `Trade.sellerLienRecoveryAtomic` carries it.
- `escrowPlan({ amountAtomic, poster, sellerLienRecoveryAtomic })`: `sellerFundsAtomic = amount (+ fee
  on a seller's ad) + extra`. Every funding check reads it from there: the API's funding view and
  monero: link, "funded"/underfunded/lapse in the machine, the web funding screen
  (`expectedFundsAtomic`, `integrityFailed`, `verifiedFunding`, TradeFund `planOf`), the policy and the
  gate. Growth never counts it: `grow` and the device's `deviceAmount` work out the size from the
  balance less the extra.
- Signed terms: an optional `sellerLienRecovery: { address, amountAtomic }`, separate from the
  buyer's `lienRecovery` and absent when none (existing terms bytes unchanged). `ConfirmedDeal` gains
  `sellerLienRecoveryAtomic`; `verifyAttestation` checks the limits and that the address is none of
  the trade's and not `lienRecovery.address`, and on the seller's device that the figure is exactly
  the one it accepted (none accepted: none).

**Payouts.** `release` and `dispute-buyer` pay `[buyer, fee, payroll, buyer's recovery?, seller's
recovery?, seller surplus]`: the buyer receives exactly what they would without the seller's lien,
and the creditor gets the extra as its own output (bearing its own network-fee share, like the
buyer's recovery output; see Network fee). Every refund (`mutual-cancel`, `buyer-cancel`, `auto-refund`,
`lapse-refund`) and `dispute-seller` pays the whole balance, extra included, back to the seller.
`sweepMinimums` counts the output on a release. The ledger records it only on the chain-observed
settled release, per side (`settleRecovery` loops over both sides), as for the buyer.

**The seller sees and accepts it first (B1 pattern).** A taker who sells into a buy ad: the quote
reads `GET /v1/account/liens/preview` (for a buy ad it answers `sellerLienRecoveryAtomic`) and shows
"Extra for what you owe" with the note "Extra for what you owe: X XMR. It goes to the person you owe
when the trade completes; you get it back if the trade is refunded." Trade waits until it is read;
the take sends `sellerLienRecoveryAtomic` and the API refuses any other figure with 409
`lien-recovery-changed`. A poster who sells sees it on the accepted sheet and sends it with the
wallet (`POST /v1/trades/:code/wallet { walletId, sellerLienRecoveryAtomic }`, 409 on any other
figure; a buyer poster sending a non-zero one gets 400; a poster wallet equal to the seller hold's
address gets 409 `wallet-not-ready`). The device keeps it (`ConfirmedTrade.sellerLienRecoveryAtomic`,
seller only), shows it on the funding screen ("Includes extra for what you owe"), and its co-sign
policy refuses signed terms with any other extra. The seller's TradeView alone carries
`sellerLienRecoveryAtomic`; the buyer is never shown it (the buyer's preview only leaves out the
address the seller's recovery uses). Settings → What you owe now says selling pays it back too.
COPY-UNSIGNED; NEEDS_DESIGN_SELLER_LIEN (placed as a quote row and a note until design draws it).

**Moderation.** The work item carries `sellerLienSource` (the keys of `lienSource`, with
`sellerAccount` in place of `buyerAccount`); `checkLienRecoveries` checks each side the same way
(the lien's debtor must be `sellerAccount`; cap `sellerLienRecoveryCap(take)`; basis the take; the
address not the buyer recovery's) and `recordLienRecovery` keeps one `mod_lien_recoveries` row per
trade and side (`debtor_side`, moderation migration 891). `MOD_LIEN_RECOVERY` still governs: off, a
work item carrying either recovery is refused. The gate, the desk and the shadow build every set with
the extra.

**Review of `feat/seller-lien` (27 Nov 2026).**
- *An unfunded sale never blocks recovery.* A seller's hold stops counting as soon as its trade
  closes without a coin (`HOLD_COUNTS_SQL`), and `settleRecovery` releases it at once (logged
  `lien.recovery-released`), instead of waiting out `WATCH_CLOSED_DAYS` as a buyer's hold does: a
  selling debtor cannot hold the lien's remainder for 30 days by opening a sale and never funding it.
  Late coins on that escrow, ruled for the buyer, still pay the signed extra, and the late-payout path
  records it from the attested terms (`sellerLienRecovery`, tested). The moderation service mirrors
  it: its watcher frees a seller-side `mod_lien_recoveries` row once the API reports the trade closed
  and its own watch has seen no coin, and counts it again as soon as it sees a coin before a sweep.
- *A lien voided or written off before a sale is signed* releases the seller hold (as for the buyer)
  while `trades.seller_lien_recovery_atomic` stays fixed, so the sale could never start. The API's
  timer loop (`stalledSellerLienSales`) closes such a sale, still in `setup`, with the machine's
  no-fault `system-cancel` (logged `trade.system-cancel`; no strike against the seller, nothing was
  funded). A signed sale is untouched and pays what its terms carry (Q6).
- *The buyer never reads the extra:* the buyer's TradeView `receivedAtomic` leaves it out (what the
  buyer would see without the lien, never below 0), so the cancel sheet and every buyer screen show
  no trace of it. The seller's own figures include it: the buy-ad quote's headline (all that goes into
  escrow; the extra keeps its row) and a refund ruling's "goes to you" figure.
- *API and moderation disagreeing is a liveness edge, not a money one.* The API reserves the figure
  from its holds and ledger; the moderation service recomputes it from its own signed, not-freed
  recoveries (`recordLienRecovery`) and signs any figure up to its own, never more
  (fix-lien-reserve-order, audit 28 Nov 2026). The API's holds include those of trades not signed
  yet, so a trade B taken while trade A was still unsigned reserves only what A left; the moderation
  service, which has not signed A, would expect more. It signs B's lower figure whether A is signed
  first, later or never (A cancelled), and the total stays within the lien because every figure is at
  most what it computes as left. A lower figure only under-collects on that trade (the rest carries
  forward); a compromised API could already reserve nothing (grace is its word). Whenever the API's
  figure is higher than the moderation service's (a hold the API released that the
  moderation service still counts, such as a seller hold freed by the API at close before the
  watcher's next pass, or a late recovery one side has recorded and the other not yet), the work
  item is refused (`lien-refused-*`) and the trade waits unsigned until they agree or the trade
  times out; nothing is ever paid that the moderation service did not check. Lock order: a take
  locks the seller's liens first, then the buyer's (`chooseSellerRecovery`, then `reserveRecovery`,
  each under the lien rows' lock). Two concurrent takes whose debtors are swapped (A sells to B
  while B sells to A, both owing) lock the same liens in opposite orders and can deadlock: Postgres
  aborts one, that take fails and the person taps Trade again. Rare (both parties owe liens, two
  trades at once) and safe; NEEDS_LEAD_LIEN_LOCK_ORDER if it should lock both sets in one sorted pass.
- *`sellerAccount` is the API's word,* like `buyerAccount` (owner question 4): a compromised API can
  point a real lien (one a verified ruling placed, with the creditor's own signed address) at a
  seller who does not owe it. That seller's quote or accepted sheet still shows the extra and the
  seller must accept it (their device refuses any other figure), and the money only ever goes to
  that lien's real creditor's signed address, within the lien's remainder and at a verified rate.

**Known edges.** NEEDS_PRIVACY_LIEN_DISCLOSURE now covers both ways: the buyer's device holds the
seller's lien extra and creditor address in the attested terms (it co-signs the release), as the
seller's device holds the buyer's.

## Owed fees (Revision 2026-10-29c; built 2 Dec 2026, migration 996; owner's rate 2 Dec 2026)

A party who lost a dispute with no money in the escrow still owes the 1% (`fees_owed`, written by
`disputes/lien.ts` `fee-owed` steps: the debtor is always the disputed trade's poster). It is
collected from their later trades, on the lien pattern above. Trades stay allowed while a debt is
open.

**The owner's rule (Jess, 2 Dec 2026).** Each later trade pays a share of itself until the debt is
repaid, and the share escalates with the debt's age: **50%** during the first 7 days after the debt
arises (`fees_owed.created_at`), **75%** from day 8 on. All three numbers are owner settings
(`owner_settings` rows `fee_owed_first_rate_bps` 5000, `fee_owed_later_rate_bps` 7500,
`fee_owed_step_days` 7, written by migration 996; rates 1..10000 basis points, days 0..3650; a missing
or out-of-range row means the default, @x2f/staff `FEE_OWED_RATE_DEFAULTS` / `FEE_OWED_RATE_BOUNDS`).
The owner changes them in Settings ("Fees owed from disputes"; `GET`/`PUT /staff/v1/fee-owed-rates`,
perm `settings.write`, a `fee-owed-rates` key tap bound to all three, each change logged
`settings.changed` with from and to).

- **The rate a trade uses** is chosen at take from the age of the debtor's oldest debt with anything
  left (the one the trade collects first): the first rate while that debt is younger than
  `stepDays` whole days, the later rate from then on (@x2f/trade `feeOwedRateFor`; a debt exactly
  7 × 24 h old is on day 8). It is **pinned at take**: written on each hold
  (`fee_owed_holds.rate_bps`, never changed) and carried in the signed terms
  (`buyerFeeOwedRateBps` / `sellerFeeOwedRateBps`, present exactly when their figure is). A later
  change of the owner's settings changes new quotes only; a quote shown before the change is
  refused at take (409 `fee-owed-changed`) and the debtor sees and accepts the new figure.
- **Liens first.** A lien recovery takes its room before the owed fee. The order is one switch,
  `FEE_OWED_BEFORE_LIENS` (@x2f/trade `feeOwed.ts`, false); the caps hold either way:
  `lienRecovery + buyerFeeOwed ≤ lienRecoveryCap(proceeds)` (what the buyer's payout keeps) and
  `sellerLienRecovery + sellerFeeOwed ≤ take` (`checkFeeOwed`, run by the API, the moderation service
  and every co-signer). With the switch on, the lien's basis is what the fee leaves
  (`lienBasisAfterFeeOwed`). A lien at 100% leaves no room, so the owed fee waits until the lien is
  repaid.
- **Buyer side:** `min(floor(proceeds × rate), remaining debt, room left after the lien)`
  (`expectedBuyerFeeOwed`), where the room is `lienRecoveryCap(proceeds)` less the lien recovery. It
  comes out of the buyer's proceeds.
- **Seller side:** `min(floor(take × rate), remaining debt)`, and with a seller lien recovery never
  more than the amount, no floor (`expectedSellerFeeOwed`; the same shape as seller lien recovery's
  `min(amount × rate, left)`), funded on top of amount + fee + any lien extra (`escrowPlan`
  `sellerFeeOwedAtomic`). Every refund, and `dispute-seller`, returns it with the balance.
- **The rate check every signer makes:** each figure is at most its pinned rate's share of the
  take-time proceeds (buyer) or amount at take (seller) (`checkFeeOwedRates`): the moderation service
  before it signs (`fee-owed-refused-over-rate`), each device in `verifyAttestation`. The exact
  figure also depends on the remaining debt, which only the API knows: the debtor's device checks it
  is the one it accepted, the moderation service that it is within its own record of the debt.
- **Paid like the 1%:** a completed trade adds both figures to X2F's fee outputs
  (`feeSplit(fee + buyerOwed + sellerOwed)`); nothing goes to an address anyone names.
- **Accepted before take:** the quote (`GET /v1/account/liens/preview` `feeOwedAtomic`) and the
  poster's accept sheet show each side its own figure only; the take (`buyerFeeOwedAtomic` /
  `sellerFeeOwedAtomic`) and a posting seller's wallet route send it back, and any other figure is
  409 `fee-owed-changed`. The device signs only signed terms whose own figure is exactly the one it
  accepted (`verifyAttestation`, `cosignPolicy`). The other party is never told of it (the buyer's
  received figure leaves the seller's out).
- **Collected only on `release` and `dispute-buyer`:** on the chain-observed settled payout into
  `released` (rule 4), as lien recoveries.

**Where it lives (API, migration 996).** `fee_owed_holds` (one per debt, trade and side; `open` →
`collected` | `released`, only closes, once, never deleted) reserve the figure at take; a debt's
`free = amount − collected − holds that still count` (`HOLD_COUNTS_SQL`, as lien holds), oldest debt
first. `trades.seller_fee_owed_atomic` fixes the seller's figure at take (never changes); the
buyer's is the sum of its open holds (the trade row is written before the buyer's recovery). Lock
order: the liens' rows first (`pickRecovery` / `pickSellerRecovery`), then `fees_owed` `for update`.
On the settled release each open hold is `collected`: `fees_owed.collected_atomic` rises (settled at
the amount), the revenue ledger books it (`bookOwedFeeCollected`) and the log says
`fee.owed-collected` (`fee.owed-over-collected` for anything past what was owed). Refunds, and a
close with no escrow (a seller's with no coin), release them (`fee.owed-released`); the retention
job `releaseStaleFeeOwedHolds` releases holds that stopped counting, and a late payout under terms
that carry exactly the released figure still collects it.

**Moderation (migration 996).** The work item names each debt a figure collects
(`feeOwedSource {buyerAccount, parts}`, `sellerFeeOwedSource {sellerAccount, parts}`). The service
signs it only when: the source trade is one it attested; the debtor's side there is its poster and
the gate-verified rulings can leave the poster owing (@x2f/staff `feeOwedByPosterOf`); the debt is
at most that trade's 1% and matches the pin it took on first sight (`mod_fees_owed`); the parts add
up to the figure; and, under a lock per debt, every unfreed part it signed plus this one is at most
the debt (`mod_fee_owed_collections`, freed and unfreed with the lien rows). Security review B1: it
pins at most one debt per source trade and side (`mod_fees_owed_one_per_source`; a new debt id or
dispute number for the same source is refused), and under a lock per source every unfreed part for
that source plus this one is at most the source's 1%, as `recordLienRecovery`'s per-source guard.
Review B2: a round-1 `refund-to-seller` that ran and was overturned on appeal leaves the poster owing
(`overturnedLien` writes that `fee-owed` step) only when this service's own watcher recorded the
source escrow settling as a `dispute-seller` refund (`mod_settled_statements` / `mod_settled_pending`:
no fee output, so no double charge). A refusal is logged
`fee-owed-refused-<reason>` and the work skipped, never final. There is no separate on/off switch
(MOD_LIEN_RECOVERY governs liens only).
A signed attestation the API does not take (any answer but 201) stays unposted, and its owed-fee
parts stop counting while it does (`freeFeeOwedUnposted`): otherwise a trade that never goes ahead
would hold the debt for good, since the watcher only watches posted trades. Before the same
attestation is posted again its freed parts count again, each only if it still fits
(`reclaimFeeOwed`, the same locks and limits as `recordFeeOwed`); if another trade took the room
meanwhile, it is refused `fee-owed-refused-over-owed` and not posted. Safe on the API's word: no
escrow exists without this service's own party, which starts only after a 201 and the reclaim.
(Lien recoveries recorded with such an attestation are not freed this way: unchanged, a known gap,
NEEDS_LEAD_LIEN_UNPOSTED.)

**Known edges.**
- Which of the owner's rates applies (the settings and the debt's age at take) is the API's word: the
  moderation service and the devices check only that the figure is within the rate the terms carry
  (at most 100%) and the caps. A compromised API could pin 75% (or 100%) on a debt still in its first
  7 days; the debtor's device shows and accepts the figure before anything is signed, and the money
  still goes only to X2F and never past what the debt and the source's 1% allow. Before the owner's
  rule the API could take the whole remaining debt, so this adds no exposure.
- Rounding: every share is rounded down to the atomic unit (`floor`), so a debt is never collected
  faster than the rate; on a trade of 1 atomic unit a seller's 50% is 0.
- Small trades: a buyer's figure is also capped by the room after what the payout keeps for its
  network fee (`LIEN_BUYER_KEEPS_ATOMIC`), so on a trade whose proceeds are near that amount the room,
  not 50%, decides, and at or below it nothing is collected (the debt waits for a bigger trade). The
  seller's figure has no such floor (it is funded on top, not an output of its own).
- One rate per trade side: a trade that collects from two debts of different ages (the oldest nearly
  paid) uses the oldest one's rate for the whole figure.
- The debtor's account ids are the API's word (as a lien's). A compromised API can pin a genuine debt
  to the wrong account the first time this service sees it (any account it names, whose later trade
  then pays it); the pin then holds that account. The money still goes only to X2F and never past
  the source's 1% (security review N4).
- `feeOwedByPosterOf` answers from the rulings (and, for an overturned refund, this service's record
  of that refund), so it can say yes for a ruling whose 1% sits on a lien instead (`fee_atomic`,
  NEEDS_OWNER_LIEN_FEE_AFTER_COMPLY, unchanged); the one-debt-per-source pin and the 1% cap still
  bound it.
- Late payout after release (review N1): a hold released as stale frees its part, so another trade
  can reserve it; if the first trade then pays late under its signed terms, both payouts carry it.
  The API records only what was still owed (`fees_owed.collected_atomic` never passes the amount) and
  logs the excess `fee.owed-over-collected`; the debtor has then paid that part twice to X2F, to be
  refunded by staff. The moderation side frees and unfrees its parts with the watch, so it signs the
  second only while the first is freed.

## Staff flow

- `GET /v1/staff/liens/:id` (`disputes.handle`): the lien, recoveries, remaining, rate, requests.
- `POST /v1/staff/liens/:id/rate` (`disputes.handle`): `{ rateBps, reason }` (1..10000); every
  request needs a reason, so any rate other than the 10000 default does, and so does going back to
  it; creates a pending request (logged `lien.rate-proposed`).
- `POST /v1/staff/liens/:id/rate/:req/approve|reject` (`rulings.approve`, a senior or the owner,
  never the proposer): logged `lien.rate-approved` / `lien.rate-rejected`. Owner change 26 Nov 2026
  (5:53 PM): approve takes **no key tap** any more (body `{}`; a `tapId` is refused as a bad
  request). The senior reads the dispute's chat first: `GET /staff/v1/liens/:id` returns the source
  trade's code and whether its dispute is still open, the senior opens the case chat with the
  existing `POST /staff/v1/disputes/:code/chat` (seniors and the owner may join any disputed case;
  logged as every staff chat read is, `chat.read`), and opening a pending request they may decide is
  logged on the source trade once per request and person (`lien.rate-review-opened { lienId,
  requestId }`, under an advisory lock on that pair). Enforced (review of feat/lien-grace item 4):
  while the dispute is open and the trade's chat is keyed, approve needs a `chat.read` by that
  decider on the source trade since the request was made, otherwise 409 `review-chat-first`. The
  moderation service refuses a chat read once the dispute is closed (OWNER p12-1), so a request on a
  closed dispute is decided from the case alone (lead answer: fine). The moderation service accepts
  an approved request as the API records it (`lienRateRequestApprovals`, read through
  `x2f_mod_reader`, migration 900's grant): rate 1..10000, decided by the owner or a senior
  moderator in its own gate registry (joined, not switched off, not removed), never by the proposer;
  refusals log `gate.refused.lien-rate-self` / `gate.refused.lien-rate-role`. Each request counts
  once for the lien (`req:<lienId>:<id>`, spent in `mod_lien_rate_taps` like a tap). An approval
  goes dead if its senior leaves: the moderation service checks the decider against its registry
  each time, so once that senior is switched off or removed (before the rate was first applied) the
  API keeps naming the rate and the service refuses it (`lien-refused-rate-unverified`, the trades
  wait unsigned) until another senior approves a new request. A `lien-rate` tap stored before this
  change is still verified as before. The rate just replaced stays good for `LIEN_RATE_GRACE_HOURS`
  (24), for a trade whose buyer accepted the figure before the change. A lien it pinned before
  migration 890 keeps the 50% it applied (see Q1). See Security for what this costs.
- `POST .../rate` is refused while the lien waits in its 7 days to pay the agreed way (409
  `lien-in-grace`; the share is set with the switch to collecting) or once it was paid off the
  platform. A pending request expires (`expired`, decided by nobody) when its lien ends (repaid, void,
  uncollectible) or is paid off the platform, and the deciders' alerts for it are marked seen
  (migration 900's trigger `liens_expire_rate_requests`).
- Who is told (owner via the coordinator, 26 Nov 2026: seniors are "requested and needed to just go
  in and approve"): every new rate request, from `POST .../rate`, a ruling's share or a switch to
  collecting, alerts each senior moderator and the owner who may decide it (switched on, not
  removed, never the proposer): `lien-rate-requested { trade, lienId, requestId }`, in-app in the
  request's own transaction, so once per request (`alertRateDeciders`), then one phone push after
  the commit (`pushRateDeciders`, claimed by `lien_rate_requests.deciders_pushed_at`; from the route,
  and from the dispute timers for a request placed with a ruling). The staff site links the alert to
  the case and its lien panel (My security for seniors, Notifications for the owner).
- Staff site (built, replaces NEEDS_STAFF_WEB_LIEN_RATE): the case page's lien panel
  (apps/staff-web `LienPlan.tsx`) shows each lien's grace, a pending lower share with "Review the
  request" (loads the lien, links the case chat), then "Approve the lower share" / "Turn down the
  request", with no tap.

## Grace: 7 days to pay the agreed way (owner decision 26 Nov 2026, 5:43 PM)

When a moderator rules a case that may place a lien (`rulingMayPlaceLien`, @x2f/staff), the ruling
form asks how it is paid:

- **Collect now** (today's behaviour): later trades of the person at fault pay it. With a share,
  1..100%, default 100% (owner 5:51 PM). A share under 100% needs a reason and is **not** applied by
  the ruling. It becomes a pending rate request proposed by the ruling moderator, with the reason
  they keep or edit (the form pre-fills `LIEN_RATE_REASON_PREFILL`), for a senior to approve (above). Until
  then 100% applies. The moderation service cannot verify a share chosen inside a ruling without a
  senior, so this keeps one rule for every rate below 100%.
- **7 days to pay the agreed way**: the moderator writes how the two traders agreed it is paid (1..500
  characters, e.g. "New PayPal payment of $120"). `grace_until` is the ruling time plus
  `LIEN_GRACE_DAYS` (7). Nothing is reserved meanwhile, from the debtor's buys or (since #43) their sales:
  recovery.ts `pickFor`, which both `pickRecovery` and `pickSellerRecovery` use, skips a lien unless
  `LIEN_COLLECTING_SQL` holds (never in grace, or switched to collecting, and never paid off the
  platform).

The plan rides with the proposal (`lienPlan` on `POST .../rulings` and re-propose; stored on the
`ruling_drafts` row: `lien_grace_method`, `lien_rate_bps`, `lien_rate_reason`). It is not part of the
ruling's signed intent, because the gate verifies that intent as it stands. The approver sees it, and
the lien step reads it from the approved ruling's draft when it places the lien (`liens.ruled_by`,
`grace_method`, `grace_until`; logged `lien.grace-started { lienId, graceUntil }`).

- **The person owed signs off.** `POST /v1/account/liens/:id/paid` (the creditor's own trader
  session, the owner device, a live session checked in the transaction, never during a hold; anyone
  else gets 404). Allowed while the lien is active and waits in grace, before or after the deadline,
  until it is switched to collecting; refused while an appeal holds it (`suspended`, lead default,
  owner question 7g). It sets `repaid_off_platform_at`, ends the lien as repaid (when it carries
  no fee, see NEEDS_OWNER_LIEN_FEE_AFTER_COMPLY) and logs `lien.repaid-off-platform`. The account
  view then shows nothing left (`paidOffPlatform: true`).
- **Staff end it as paid off the platform** (review item 3): `POST /staff/v1/liens/:id/paid-off-platform
  { tapId }`, by the moderator who ruled, or a senior / the owner, with a `lien-paid-off-platform` key
  tap bound to the lien, on any active lien (in grace or collecting). Holds that stopped counting are
  released first; one that still counts refuses it (409 `lien-recovery-in-flight`, as complied). Same
  end as the sign-off, logged `lien.repaid-off-platform` with the staff actor. The staff site's lien
  panel has "Mark as paid outside X2F".
- **The debtor's view** (`GET /v1/account/liens`, `grace { mode, method, graceUntil, lapsed,
  paidOffPlatform }`, present only on a lien given grace): the deadline in their own time zone, the
  agreed way, and that the person owed must confirm. The creditor sees the same, with "I've been
  paid" behind a confirm step (apps/web `GraceOwedTo`, COPY-UNSIGNED).
- **The lapse.** The dispute timers (`runLienGraceLapses`, after the comply lapses) mark a lien whose
  7 days passed without a sign-off once (`grace_lapsed_at`, logged `lien.grace-lapsed`). They alert
  and push the moderator who ruled it (`lien-grace-lapsed`), and the case shows in their queue ("7
  days to pay passed"). Nothing is collected yet: `LIEN_LAPSE_STARTS_COLLECTING` is `false` (the
  lead's reading of the decision; one switch in @x2f/staff turns a lapse into collecting at 100%).
  The moderator (or a senior / the owner) then either:
  - switches it to Collect now: `POST /staff/v1/liens/:id/collect { tapId, rateBps?, rateReason? }`,
    a `lien-collect` key tap bound to the lien and the share (`disputes.handle`), logged
    `lien.collect-started { lienId, lapsed }`; a share under 100% becomes a pending request as above
    (409 `request-pending` if one is already pending, and nothing changes). This is allowed before
    the 7 days are up too. The person owed is told (`lien-collecting`, in-app and pushed), and their
    lien screen says why and asks for the wallet recoveries go to if none is set (review item 9).
  - or sends it to a senior moderator: `POST /staff/v1/liens/:id/escalate {}` (only after the lapse),
    logged `lien.grace-escalated { auto: false }`. Each senior and the owner is alerted
    (`lien-grace-escalated`, never the one who sent it) and pushed, and the case shows in the
    seniors' queue.
  - Nobody acts (review item 2): `LIEN_LAPSE_ESCALATE_HOURS` (48, lead default) after the lapse, or
    at once when the moderator who ruled is no longer active staff (unknown, switched off, removed,
    disabled), the timers escalate it themselves (`runLienGraceEscalations`; by nobody, logged
    `lien.grace-escalated { auto: true }`), with the same alerts and pushes, once.
- Migration 900's checks: a method and a deadline come together, an escalation needs a lapse, a
  switch names its tap when it names its staff member. Paid off the platform needs no grace and may
  follow a switch to collecting (staff may end a collecting lien so). The timers skip during maintenance, but the deadline does not move.

## Trader view

`GET /v1/account/liens`: as debtor, each active lien's owed, recovered, remaining and current rate;
as creditor, totals only (owed, received, still to come; review M4, Q4), the source trade and whether
a recovery address is set; never the debtor's purchases (no per-trade rows, no times, no rate), no
account ids or addresses. The web shows it at `/settings/liens` (COPY-UNSIGNED, DESIGN: not drawn).
The creditor picks a wallet there (the ending shown is cut from the full address the device signs,
never the API's `addressEnd`: re-review B1-new); the escrow worker signs "pay my recoveries to this wallet" with the
device's own identity from the disputed trade (`signRecoveryAddress`) and the page posts it to
`POST /v1/account/liens/:id/recovery-address` (the owner's device, a live session checked in the
transaction, never during a hold; refused for another account's wallet or X2F's fee wallet). A device without that trade's record (another
device, or past the 30-day keep) cannot sign and says so (NEEDS_OWNER_RECOVERY_ADDRESS_DEVICE: no
other way to set it, see Q2 below). The buyer's quote and the poster-buyer's accepted sheet show each
purchase's recovery before the take (NEEDS_DESIGN_LIEN_NOTICE: placed as a quote row and a note until
design draws it; the Lien-Notice boards in docs/design-boards draw only the debtor's "Trading paused"
notice, superseded now that liens no longer pause trading; a link to the screen from Settings is
still missing).

## Owner questions

1. ~~Seller-debtor case.~~ Answered by the owner, 27 Nov 2026: option (a), extra on each sale
   (built, "Debtor is the seller" above).
2. A lien that carries X2F's 1%: once the creditor is paid, move the 1% into `fees_owed` and end the
   lien?
3. Q2 to Q6 of the review: answered provisionally below, not yet confirmed. Q1 answered by the owner
   (26 Nov 2026).
4. Debtor binding: a compromised API can still name a real lien against a buyer who does not owe it
   (account ids are its word). See Security.
5. ~~OQ1 (re-review 17 Nov): the highest rate.~~ Answered by the owner, 26 Nov 2026: 100%, as the
   default and the ceiling (Q1 below; migration 890).
6. ~~Moderation switch (re-review OQ3).~~ Owner, 2 Dec 2026: "Switch liens on" (migration 980,
   `MOD_LIEN_RECOVERY` on by default). Copy and design items stay open as NEEDS_*.
7. Grace (26 Nov 2026, as built on the lead's reading; see "Grace"): (a) a lapse alone does not
   start collecting (`LIEN_LAPSE_STARTS_COLLECTING`); (b) the plan is not in the ruling's signed
   intent, only in the tapped request; (c) the person owed may sign off after the lapse but not once
   collecting started; (d) a lien carrying a fee stays active at nothing left after a sign-off
   (NEEDS_OWNER_LIEN_FEE_AFTER_COMPLY); (e) the deadline does not move for maintenance; (f) a senior
   reviewing a rate request on a closed dispute cannot read its chat (OWNER p12-1); (g) the person
   owed cannot sign off while an appeal holds the lien (suspended). Lead answers 27 Nov: (b), (c), (e)
   and (f) as built.

## Owner answers

The review's owner questions. Q1 is the owner's answer (26 Nov 2026); Q2 to Q6 are still the
provisional answers of 17 Nov (the strict choices until the owner rules), not yet confirmed. Each is
one constant or one rule, so a different answer changes one place (plus its tests).

- **Q1, the rate (owner, 26 Nov 2026, answering OQ1):** "When a lien is decided as the outcome of the
  dispute that status gets applied to the trader that it was decided at fault. If they are a vendor
  they are allowed to accept new trades. 100% of their earnings are pulled until they pay back in
  full." So the default and the ceiling are both 100%: `LIEN_DEFAULT_RATE_BPS` =
  `LIEN_RECOVERY_MAX_BPS` = 10000 in @x2f/trade (the one constant for the cap: the API passes it to
  @x2f/staff `rateRequestRefusal` and the `lien-rate` tap check, the devices, the gate and the
  moderation service read it), @x2f/staff `DEFAULT_RECOVERY_RATE_BPS` = 10000, and the SQL checks
  `between 1 and 10000` (API and moderation migrations 890, replacing 820's and 023's 1..9000;
  apps/moderation lienCap.test.ts keeps them equal to the constant). A moderator may still propose a
  lower rate, with a reason, for a senior's `lien-rate` key tap (verified by the moderation service).
  - **What the buyer keeps:** `lienRecoveryCap` takes all of the buyer's proceeds except
    `LIEN_BUYER_KEEPS_ATOMIC` = `MAX_NETWORK_FEE` (0.01 XMR) + `LIEN_BUYER_MARGIN_ATOMIC` (now 1 atomic
    unit; it was 0.01 XMR). The old 0.01 XMR margin only kept the buyer 0.01 XMR net, a policy the
    owner's 100% replaces, so it is gone. `MAX_NETWORK_FEE` itself stays because the payout set needs
    it: the buyer's output is index 0 and the first network-fee bearer, so it must stay in the set
    (an output of 0 is dropped, and then X2F's outputs would bear the whole fee and
    `feeWalletNetworkFee` would book the wrong share); wallet2 cannot take a fee share off an output
    not larger than it (a share is at most `MAX_NETWORK_FEE`); and the key proofs need every payout
    to receive more than 0. The buyer therefore receives at most 0.01 XMR + 1 atomic unit less its
    share of the network fee. A recovery is reduced to fit, or skipped when nothing fits.
  - **Existing liens (migration 890):** an active or suspended lien whose rate is the old 5000 default
    moves to 10000, unless a senior approved a rate request for it (its rate was chosen) or the
    moderation service already signed a lien statement for it (it pinned 5000 in `mod_liens`, and
    would refuse 10000 without a tap: `lien-refused-rate-unverified`). Those keep their stored rate and
    reach 100% only through a rate request and a senior's tap. Open holds keep the rate their buyer
    accepted. Over liens never change. Known edge, theoretical while `MOD_LIEN_RECOVERY` has never
    been on: a hold reserved at 5000 for a lien the moderation service never pinned is now refused
    (`rate-unverified`) once the switch is on; the trade waits unsigned, as any refusal.
- **Q2, where recoveries go:** only to an address the CREDITOR's device signed for this purpose
  (@x2f/trade `RecoveryAddressStatement`, signed with its trade identity from the disputed trade),
  verified by the API and again by the moderation service against that identity as it attested it;
  never "newest wallet", never an address another account holds as a wallet (review B2). Audit 28 Nov
  2026: that is decided when the creditor signs (a listed wallet of another account refuses it, 409
  `recovery-address-refused`; a removed one does not, nor, when the creditor signs the address already
  in force again, one saved after it was signed) and when a wallet is added (another account's signed
  address, or one an open hold pays, is refused with the same code once the add's confirm is redeemed,
  so it is no free oracle; tokenless first-wallet adds under the onboarding exemption are
  daily-capped per account (`FIRST_WALLET_TRIES_PER_DAY`) outside the transaction; the creditor may
  save its own). A one-time wallet a trade has used up (`used_by_trade` set, covering any trade
  still in setup that may give it back) still refuses the signature until removed or purged, and
  never comes back as another account's recovery address if that trade ends in setup. The add and
  the signature take one lock per address, so neither passes on a stale read.
  The signed address must be a plain address on this network (`address-integrated`, `address-invalid`).
  It is never read at take: any account can save any address as a wallet, so a debtor who saw the
  address in a trade's signed terms could otherwise stop every recovery. Until the
  creditor signs one nothing is reserved: the lien stays, recovery waits, and the creditor's screen
  asks for a wallet. A newer signed statement replaces it; trades already reserved keep theirs.
- **Q3, the seller:** not shown the lien or the creditor's address in the UI (the seller's TradeView
  never carries `lienRecoveryAtomic`; no seller screen reads `lienRecovery`). Review M3: the seller's
  device still holds both in the attested terms (one attestation for both parties, the co-signer needs
  the payout set to verify the release), so a seller who reads their own device's data learns that
  the buyer owes a lien, this recovery and the creditor's address. NEEDS_PRIVACY_LIEN_DISCLOSURE: say so
  in the privacy notes (public crypto spec, section 3.2) before liens are switched on. The same holds
  the other way for a seller's lien extra (`sellerLienRecovery`, 27 Nov 2026): the buyer is never shown
  it, but the buyer's device holds it in the attested terms.
- **Q4, what the creditor sees:** totals only (received, still to come), never the debtor's
  individual purchases (`GET /v1/account/liens`, review M4).
- **Q5, small remainders:** a recovery under `LIEN_RECOVERY_MIN_ATOMIC` (0.01 XMR) is never reserved,
  signed or co-signed; the remainder carries forward to a trade that can pay at least that much. A
  lien whose remainder stays under it is never paid off by recoveries. Forgiving it needs a senior with
  a key tap: no forgive path exists, none is built (NEEDS_OWNER_LIEN_FORGIVE).
- **Q6, a lien voided or overturned while a recovery is reserved:** `applyLienVoid` releases the holds
  of the debtor's trades whose terms are not signed yet (they pay nothing); a trade already attested
  pays what its signed terms carry (nothing can change them), and when that payout is seen on chain
  the ledger records it and logs `lien.recovered-after-end` for staff (also for a suspended lien). No
  automatic clawback. Known edge: a buyer who accepted a figure on the quote while the lien was voided
  before the attestation gets terms without it and its device refuses them; that trade does not start.

## Security (review B1, 16-17 Nov 2026)

Threat model of the review: the API and its database compromised; gate.bin, the MOD_* secrets and
honest staff keys not. What now holds:

- **The moderation service has its own switch** (re-review N1): `MOD_LIEN_RECOVERY` (apps/moderation
  `lienRecoveryFromEnv`, docs/dev-setup.md). `off`: every work item whose terms carry a
  `lienRecovery` is refused (`lien-refused-off`, the trade waits unsigned, as any refusal) and no lien
  statement is signed. Unset, empty or `on` (the default since the owner's 2 Dec 2026 "Switch liens
  on"): the checks below. Any other value refuses the start. The API's `site_flags.liens_enabled` alone can no longer turn recovery on.
  Off is not an emergency stop: it stops new recoveries from being signed, but a trade already
  attested with a `lienRecovery` keeps its signed terms and pays it at release. Every start logs
  `lien-recovery-on` or `lien-recovery-off`.

- **The moderation service is the authority on what is signed** (apps/moderation `lienRecovery.ts`).
  A work item with a `lienRecovery` must name its source and lien (`lienSource { fromCode, creditor,
  lienId, debtorAccount, creditorAccount, buyerAccount, rateBps, address }`). The service signs it only
  if: it attested `fromCode`; the rulings of that trade's dispute, each verified by its gate with the
  staff key taps (`gateCheck` with `verifyOnly`), make `creditor` a lien creditor (`lienCreditorsOf`),
  and none is a round-2 ruling the gate has seen but the API left out (re-review N2);
  the address is the one the creditor's device signed (`recoveryAddressValid` against that side's
  identity in its own attestation of `fromCode`) and none of this trade's or the fee wallet; the lien's
  debtor is this trade's buyer, and the lien's source, side, parties and amount are those it pinned
  the first time (`mod_liens`); the rate is the one it last applied to the lien (the default until
  then), or one a senior's tap approved (gate-verified, at most 100%) that it has not applied before
  (applying spends every new tap for the lien, `mod_lien_rate_taps`; the rate just replaced stays
  good for 24 hours); and the amount is at most `expectedRecovery` on what is left after every recovery it
  signed for the lien and has not seen end without paying (and at least 0.01 XMR), never more in total than the source
  trade's XMR (`mod_lien_recoveries`, moderation migration 023, under an advisory lock). Otherwise it
  logs `lien-refused-<reason>` and skips the work (never a final refusal). It then signs a
  `LienStatement` ({ lienId, fromCode, creditorSide, debtor, creditor, amountAtomic, rateBps }), keeps
  it and posts it to the API (`lien-statement`, stored in `lien_statements` only when signed by it and
  naming the lien's own source, parties and amount).
- **It frees a signed recovery only on what its watcher sees:** a sweep counted for a refund kind, or
  a watch that ended with no coin ever received. A sweep counted later for a kind that pays it (late
  coins on a refunded trade, ruled for the buyer) makes it count again (review M2).
- **Every device and the gate** refuse signed terms whose recovery is above `lienRecoveryCap`, under
  0.01 XMR or to one of the trade's own addresses (`verifyAttestation`, `payoutsFor`, `sweepMinimums`),
  and the buyer's device refuses any figure it did not accept before the take (`verifyAttestation`,
  `cosignPolicy`). Tested as a compromised API (apps/moderation attest.test.ts, packages/trade
  attestation.test.ts, apps/web policy.test.ts): an injected recovery, an inflated one by one atomic
  unit, one to an address the creditor did not sign, at an unverified rate or for a buyer who is not the
  debtor is refused by moderation, and a buyer who accepted none or another figure refuses it too.

- **The rate is now the API's word** (owner change 26 Nov 2026, 5:53 PM). A senior approves a lower
  share without a key tap, so the moderation service trusts the API's record of an approved request
  (it still checks the range, that a senior or the owner in its own registry decided it, and never
  the proposer). A compromised API can therefore write an "approved" request of its own. A lower rate
  only slows the creditor's recovery, and a fabricated request can at most put a lowered rate back to
  100%. It can never raise the rate above 100% (`LIEN_RECOVERY_MAX_BPS`, checked by the moderation
  service and every device), never redirect the money (the address is the one the creditor's device
  signed), and never take more than the lien's remaining amount.
- **Grace is the API's word too.** The moderation service does not know a lien is in grace; it
  simply sees no recovery reserved. A compromised API could collect during the 7 days, or treat a
  lien as paid off the platform. The debtor still sees and accepts each deduction on the quote before
  the take, as for any recovery.

What a compromised API can still do: delay a rate change a senior approved (by withholding the
request or naming the rate it replaced within the 24 hours) or set any rate from 1% to 100% (above);
and name a real lien (one a verified ruling placed, with the
creditor's own signed address) against a buyer who does not owe it, since account ids are its word
(pinned on first sight only). The money then goes to an address signed by the device of a side
that a gate-verified ruling made a creditor, within that side's total and at a verified rate, and
only if the buyer accepts the shown deduction on the quote. That is not always the lien's real
creditor (re-review N2): the API can hide an appeal and present round 1 alone, so round 1's creditor
is named after the appeal changed it. Partly closed: the moderation service refuses when its gate
has seen a round-2 ruling for the source trade that the API did not present
(`lienRulingVerifier`). The gate sees a round-2 ruling only through an earlier lien check that the
API chose to present it to, so an API that hides the appeal from the start is not caught at all
(re-review 17 Nov b, M1); the residual is the same as before this check. The per-source total is per
(source, side), so across both sides at most twice the source trade's XMR. Staging a dispute between
two accounts of one person needs that person's own device to sign the address. A long-term buyer key the moderation service can bind a lien to would close
it (owner question 4). The SQL guards (add-only ledger, sum ≤ owed) stop code bugs, not a compromised
API role (as 015, M4).

## Merged onto main (26 Nov 2026, `merge/lien`)

What changed in the merge, and what main's later work means for recovery. None of it changes
anything while the two switches are off.

- **Migrations renumbered** so they apply after everything main already has, on fresh and existing
  databases: the API's 650 is now `820_lien_recovery.sql`, moderation's 009 is now
  `023_lien_recoveries.sql`.
- **Option b on main's new guards:** main's ban checks (Plan 4 Task 27) stay next to the lien
  checks, which read `LIEN_BLOCKS_SQL` / `lienBlocksTrading` (never) as before.
- **Moderation trade shred (Plan 7 Task 2):** `mod_lien_recoveries` and `mod_lien_rate_taps` no
  longer reference `signed_terms`. The shred keeps their rows and blanks the trade code
  (`TRADE_SHRED_KEPT`), so a signed recovery keeps counting against its lien (rule 2) and a spent
  rate tap stays spent. `mod_lien_recoveries` has its own id. One row per trade still holds while
  the code is kept (a partial unique index). Tested in tradeShred.test.ts.
- **API trade purge:** a hold whose trade the purge deleted no longer counts (`HOLD_COUNTS_SQL`
  requires the trade row), and `releaseStaleHolds` releases it, so `complied` is never blocked by a
  purged trade.
- **Comply route (Plan 4 Task 12, on main):** `complied` now comes from the seller's accepted tx
  proof (disputes/comply.ts). While the debtor has an open hold that still counts, `applyLienRules`
  refuses `repaid` (409 `lien-recovery-in-flight`, review M2), and that rolls back the proof's
  acceptance. On the timer (`runPendingProofs`) the proof stays waiting and is tried again next pass.
  On `POST /v1/trades/:code/payment-proof` with enough confirmations, the seller gets the 409, and
  the web has no wording for it. NEEDS_LIEN_COMPLY_IN_FLIGHT, a lead call before liens are switched
  on: either accept the proof and leave the in-flight recovery to `lien.over-recovered`, or keep the
  proof waiting (202) until the hold ends. Until that is decided, the comply deadline could lapse for
  a seller who has paid.
- **Retention (NEEDS_RETENTION_LIEN_SOURCE, owner and lead):** main's trade purge deletes a disputed
  trade 90 days after its last dispute closed (its dispute rulings too). The moderation shred then
  deletes its `signed_terms` and the gate forgets its rulings. From then on the moderation service
  can no longer verify the lien's source (`attested fromCode`, `lienRulingVerifier`, the creditor's
  identity for the recovery address), so every later recovery for that lien is refused
  (`lien-refused-*`). The lien stays, and recovery stops. Closing this means pinning, at first sight in
  `mod_liens`, what the checks need: the creditor side's identity and the gate-verified creditor
  sides. Or keeping a lien's source trade while the lien is active, which touches the owner's
  30/90-day purge statements. The API's `lien_recoveries` and `lien_recovery_holds` keep the trade
  code of every recovering trade after the purge, as `liens.from_code` and the activity log do.
  NEEDS_PRIVACY_LIEN_DISCLOSURE should say so.
