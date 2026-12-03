import type { KeyRefusal } from '@x2f/accounts';

/** Every error code the API answers with, for all plans. Plan 3 appends its codes here. */
export type ApiErrorCode =
  | 'bad-request'
  | 'not-fee-wallet'
  | 'not-found'
  | 'unsupported-media-type'
  | 'internal'
  | 'busy'
  | 'trade-tag-invalid'
  | 'trade-tag-reserved'
  | 'trade-tag-taken'
  | 'login-name-invalid'
  | 'names-unavailable'
  | 'names-same'
  | 'login-name-set'
  | KeyRefusal
  | 'key-in-use'
  | 'challenge-expired'
  | 'code-invalid'
  | 'credentials-invalid'
  | 'slow-down'
  | 'locked'
  | 'not-authenticated'
  | 'account-disabled'
  | 'wrong-account-kind'
  | 'confirm-required'
  | 'confirm-invalid'
  // S-085 device-bound sessions (auth/deviceBound.ts): the bound cookie is missing or stale, the
  // signature over the challenge failed, the session has no key to prove.
  | 'session-proof-required'
  | 'session-proof-invalid'
  | 'not-bound'
  // A new device with nothing to approve it and no passkey, security key or PGP key. No semicolon
  // inside this type: the web's cantDoThat-lint reads the union up to the first one.
  | 'approval-unavailable'
  // Notes on traders (review 2026-11-09 m4): the account's notes are at NOTES_PER_ACCOUNT.
  | 'too-many-notes'
  | 'method-not-allowed'
  | 'last-login-method'
  // Owner, 26 Nov 2026 (restated 2 Dec 2026: at least two kinds of login method, `enoughMethods`):
  // a trader may not remove one that would leave fewer (auth/methods.ts `removable`); carries `min`.
  | 'methods-minimum'
  // An account short of two kinds: ending sign-up, and every route but the ones that add a method
  // once sign-up is over (auth/setupOnly.ts).
  | 'second-method-required'
  | 'webauthn-failed'
  // Owner 25 Nov security-key report: a key name outside checkKeyName (@x2f/accounts), with its `reason`.
  | 'key-name-invalid'
  | 'security-key-limit'
  | 'origin-refused'
  | 'address-invalid'
  | 'address-integrated'
  | 'wallet-exists'
  | 'terms-not-accepted'
  | 'terms-required'
  // Owner, 8 Nov 2026: the signature given with the Terms (src/termsSignature.ts). Since owner demo
  // note #187 a trader's routes send these only for a signature that was sent; staff and team join still require one.
  | 'signature-required'
  | 'signature-invalid'
  | 'signature-too-large'
  // Plan 2 Task 16: new-device approval.
  | 'approval-ended'
  | 'too-many-devices'
  // Plan 3 (Task 3 onwards).
  | 'price-unavailable'
  // Plan 3, Task 4: posting and relisting offers.
  | 'method-unavailable'
  | 'no-wallet'
  | 'trading-hold'
  // Plan 4 Task 25 (J-06): a lien's block on trading; owner option b (16 Nov 2026): no lien blocks now.
  | 'lien'
  // Lien recovery (owner 16 Nov 2026): a lien already has a rate change request waiting.
  | 'request-pending'
  // Review of feat/lien-grace item 4: approve a lower lien share only after reading the open dispute's chat.
  | 'review-chat-first'
  // Review item 5: a lien in its 7 days to pay the agreed way takes its share with the switch to collecting.
  | 'lien-in-grace'
  // Review M2: complied (a lien repaid directly) while a trade still carries a signed recovery for it.
  | 'lien-recovery-in-flight'
  // Review B1: the take would reserve a lien recovery other than the one the buyer's quote showed.
  | 'lien-recovery-changed'
  // Owed fees (disputes/feeOwed.ts): the take (or a posting seller's wallet route) would collect an
  // owed fee other than the one the debtor's quote or accepted sheet showed.
  | 'fee-owed-changed'
  // A dispute or lien change raced takes adding recovery holds on its liens LIEN_HOLD_LOCK_ATTEMPTS
  // times (disputes/lien.ts LienHoldsGrew): 503 with retryAfterSeconds, nothing written.
  | 'lien-busy'
  // Q2/B2: a creditor's recovery address another account holds as a wallet; and (audit 28 Nov 2026)
  // a wallet add of an address that is another account's lien recovery address.
  | 'recovery-address-refused'
  | 'trading-paused'
  | 'too-many-offers'
  // Plan 3, Task 6: the trade events route and the state machine's refusals.
  | 'event-not-allowed'
  | 'wrong-state'
  | 'wrong-party'
  | 'too-early'
  | 'too-late'
  // Plan 4 Task 12 (A6): the seller's payment proof for a `seller-sends-xmr` ruling.
  | 'proof-invalid'
  | 'proof-replayed'
  | 'proof-pending'
  | 'node-unavailable'
  | 'no-extensions-left'
  | 'not-releasable'
  | 'total-changed'
  // Plan 3, Task 5: taking an offer and the poster's wallet.
  | 'own-offer'
  | 'out-of-range'
  | 'not-enough-trades'
  | 'wallet-not-ready'
  // Owner 17 Nov 2026 (note #6 Q1): a one-time wallet cannot be made the default.
  | 'wallet-one-time'
  | 'already-waiting'
  | 'ad-busy'
  | 'price-changed'
  | 'starter-limit'
  // Plan 4 Task 26: the caller's own account limit (a senior moderator approved it); carries the cap only.
  | 'account-limit'
  // Owner p11-6: the launch cap on one trade's USD value (trades/launchCap.ts), at post and take.
  | 'launch-cap'
  // Owner Jess, 2 Dec 2026: below the owner's minimum trade size (trades/minTrade.ts), at post,
  // relist and take; carries `minAtomic`.
  | 'below-min-trade'
  | 'offer-busy'
  // Plan 4, Task 5: a security-key tap that is missing, expired, used, another account's or for another intent.
  | 'tap-invalid'
  // Plan 4, Task 8: the banner's 140 characters, and the trader API during maintenance (503).
  | 'banner-too-long'
  | 'maintenance'
  // Plan 3, Task 8: participant identities and the moderation attestation.
  | 'identity-exists'
  | 'identity-conflict'
  | 'bad-proof'
  | 'attestation-refused'
  | 'trade-closed'
  // Plan 3, Task 20: the encrypted chat.
  | 'own-offer'
  | 'chat-not-ready'
  | 'stale-seq'
  // Plan 6 Task 18: an escrow-key backup over 64 KiB, or not newer than the stored one.
  | 'backup-too-large'
  | 'backup-version-stale'
  | 'wrong-channel'
  | 'wrong-sender'
  // Private moderator lanes (private-mod-chat-2026-11-27): a v3 envelope for another lane, a lane
  // never filed, a lane the moderator has not written in yet (D2), a lane whose dispute closed.
  | 'wrong-lane'
  | 'no-lane'
  | 'lane-not-open'
  | 'lane-closed'
  // Design build task 4 (chat membership keys): the signed key record.
  | 'bad-key-record'
  | 'key-exists'
  // Chat membership design task 9: the moderator's read (a re-wrap) and countersigned message, as the moderation process refuses them.
  | 'device-not-certified'
  | 'not-on-case'
  | 'not-disputed'
  | 'no-grant'
  | 'replayed'
  | 'stale-countersign'
  | 'bad-countersign'
  | 'gate-unavailable'
  // Chat membership design task 8: staff device certification.
  | 'device-exists'
  | 'device-limit'
  | 'no-key'
  | 'chat-keyed'
  // Design build task 6: the dispute grant.
  | 'grant-required'
  | 'bad-grant'
  | 'grant-not-needed'
  | 'chat-unavailable'
  // Design 2026-11-08 section 5: a chat purged under the caller (its member mark); the device erases its copy.
  | 'chat-purged'
  // Plan 3, Task 27: a second dispute on one trade.
  | 'dispute-exists'
  // Plan 3, Task 26: the nudge sender's own limits.
  | 'too-soon'
  | 'no-shared-context'
  // Plan 5, Task 3: reviews and the rate-first gate.
  | 'not-reviewable'
  // P-012/P-013 (proof/blurCheck.ts): a trade announced too many proofs; @x2f/proof BlurCheckError codes (400).
  | 'too-many-proofs'
  | 'comment-on-yes'
  | 'comment-too-long'
  | 'comment-bad-character'
  | 'review-exists'
  // Plan 5, Task 19: review disputes (reviews/routes.ts, staff/reviewDisputes.ts).
  | 'not-disputable'
  | 'review-disputed'
  | 'dispute-decided'
  // Plan 5, Task 14: proof storage (proofs/routes.ts); its 409 too-many-proofs is declared above (blur check).
  | 'proof-exists'
  | 'not-requested'
  | 'review-pending'
  // Plan 5 Task 5: @x2f/reputation's BadgeError codes (badge settings), answered as 400.
  | 'new-is-fixed'
  | 'not-earned'
  // Plan 5, Task 3: @x2f/reputation's ReviewError codes, answered as 400 (reviews/routes.ts checks
  // at compile time that every ReviewErrorCode is listed here).
  | 'bad-shape'
  | 'bad-stars'
  | 'bad-phrase'
  | 'duplicate-phrase'
  | 'bad-trade-badge'
  | 'duplicate-trade-badge'
  | 'note-too-long'
  | 'note-multiline'
  | 'note-bad-character'
  | 'note-personal-details'
  | 'neutral-with-details'
  // Plan 2, Task 18: team members.
  | 'owner-only'
  | 'forbidden'
  | 'too-many-members'
  | 'member-cannot-sign'
  // Owner question trades-release (26 Nov 2026): Release coins needs Hold trade keys (team/abilities.ts ABILITY_REQUIRES).
  | 'release-needs-trade-keys'
  // Owner 26 Nov 2026 18:41 UTC: Fund the escrow needs Hold trade keys too.
  | 'fund-needs-trade-keys'
  // Owner Jess, 2 Dec 2026: a member's trade access was taken away (or never given): an escrow-key
  // read or a member trade step (fund, release, proof upload, I've paid) without its box, refused
  // on every trade at once, including ones the member already opened (team/abilities.ts TRADE_ACCESS_BOXES).
  | 'trade-access-ended'
  // J-20 (owner p7-4, p7-11; review S-m4): a member's action on a trade or offer outside their
  // trade-size band, and a session end asked for past the member's working hours.
  | 'outside-trade-band'
  | 'past-working-hours'
  // Owner 2 Nov 2026: Trader and Vendor accounts (only a vendor posts offers or has a team; the
  // switch needs a passkey, security key or PGP key), and the ban list (a banned PGP key).
  | 'not-vendor'
  | 'vendor-needs-key'
  | 'key-unavailable'
  // Plan 4, Task 4: staff login hours (a login, or an open session, outside the window).
  | 'outside-login-hours'
  // Plan 4, Task 7: staff invites and the owner's protections.
  | 'invite-invalid'
  | 'security-key-required'
  | 'two-factors-required'
  | 'owner-protected'
  | 'owner-needs-two-keys'
  // Lead call, 2 Dec 2026 (round 3): a staff member removing the last key the moderation gate pins
  // (registered through an invite or reset link); only a security reset registers new ones.
  | 'last-ruling-key'
  // Owner G3 (7 Nov): a moderator holds a security key, a PGP key and a passkey. Not answered since
  // D-070 (owner p11-19, 9 Nov), which made the security key optional: see the next code.
  | 'all-three-methods-required'
  // D-070 (owner p11-19): a moderator or senior moderator holds a PGP key and a passkey.
  | 'moderator-methods-required'
  // Plan 4 Task 27: a trade ban refuses posting and taking (409); a site ban refuses the trader app
  // but the notice and what finishes open trades (403, with kind, reasonCode, until); a second
  // standing ban of a kind (409); D-017's term rules (409).
  | 'trade-ban'
  | 'banned'
  | 'already-banned'
  | 'lifetime-required'
  | 'lifetime-not-allowed'
  // Owner G4 (7 Nov): adding or removing an owner key needs taps by both owner keys.
  | 'both-owner-keys-required'
  // Owner G3 (review P-m1): a staff passkey that reports a security-key model is that key again.
  | 'passkey-is-security-key'
  // Plan 4, Task 6: owner first-run setup.
  | 'setup-locked'
  | 'owner-needs-pgp'
  // Plan 5 Task 10 on the staff API: the past-rep claim is no longer live (revoked, removed, rejected).
  | 'not-live'
  // Plan 5 Task 11 (P5-A23): a moderator approves only after ticking that the archive shows the full fingerprint.
  | 'confirm-fingerprint'
  // Review M2 (lead call): and that the archived page is the trader's profile on the claimed site.
  | 'confirm-profile'
  // Review M3 (lead call): a moderator never approves a claim backed by one of their own login keys.
  | 'reviewer-own-key'
  // Plan 5, Task 10: past reputation claims.
  | 'bad-site'
  | 'bad-url'
  | 'bad-signature'
  | 'wrong-text'
  | 'wrong-key'
  | 'challenge-used'
  | 'site-claimed'
  | 'fingerprint-claimed'
  // Plan 4, Task 11: the moderator's case work. `forbidden-case`: not the assignee (nor a senior
  // moderator or the owner), or involved in round 1 of an appealed case; `freeze-not-allowed`: the
  // party has not ignored the dispute or the ruling; the moderation process's own answers.
  | 'forbidden-case'
  // Plan 4 Task 12 (J-06): the ruling routes.
  | 'reason-too-short'
  | 'same-person'
  // Review p4t22 M1 (e): a second approval for a ruling the moderation gate does not refuse `needs-second`.
  | 'not-refused'
  | 'account-action-unavailable'
  | 'freeze-not-allowed'
  // Lead call Q1: a ruling while maintenance pauses the dispute.
  | 'dispute-paused'
  | 'no-chat'
  | 'no-proof'
  | 'moderation-unavailable'
  // Owner rule p5-7: secure Jabber account-change alerts.
  | 'jabber-unavailable'
  | 'jabber-address-invalid'
  // The ban list (bans.ts `jabberBanned`): a proven address on it; never said why.
  | 'jabber-address-unavailable'
  // W-021 review F1: a security notice can't be turned off (owner to rule).
  | 'jabber-event-always-on'
  // Plan 4 Task 33 (D-041): the clock-out needs a pre-approved payout address of one's own.
  | 'address-required'
  | 'address-unknown'
  | 'address-exists'
  | 'too-many-addresses'
  // Security review S2: the clock-out pays exactly the sheet's signed quote.
  | 'quote-invalid'
  | 'quote-expired'
  | 'quote-changed'
  // Plan 4 Task 19, re-review 3 m1: a training case changed after the curator opened it.
  | 'case-changed'
  // Plan 4 Task 30 (support tickets): a closed ticket takes no message (409); the account already has
  // TICKET_OPEN_AT_ONCE tickets not closed (409); another staff member has taken the ticket (409).
  | 'ticket-closed'
  | 'too-many-tickets'
  | 'ticket-taken'
  // Escrow-key sync (migration 864): an unlock method that makes no key (an authenticator code, or
  // anything but prf / pgp); a trade copy without the holder's own wrap; a wrap to a reader the
  // holder did not assign; a copy older than the stored one (409 { version }).
  | 'unlock-method-not-allowed'
  | 'holder-wrap-missing'
  | 'reader-not-assigned'
  | 'stale-version'
  // D-059 (J-14, ported): a trade one of whose accounts is locked by a compromised report takes no
  // trader or moderator event (409); a compromised report does not close while its lock holds (409).
  | 'trade-held'
  | 'account-locked'
  // Plan 7 Task 18 (owner Q7; P7-A12, lead default, Revision 2026-10-29c): Delete my account is
  // refused (409) while a trade is open, a dispute is open, a ruling's 48-hour appeal window runs,
  // the buyer's window to dispute a refund runs, or the account still has a team member (lead
  // default, fail closed: deleting a team would strand its members' own logins). An unpaid lien or
  // owed fee, either side, or a moderator's freeze answers the existing 'lien'.
  | 'trade-open'
  | 'dispute-open'
  | 'appeal-window'
  | 'refund-dispute-window'
  | 'team-not-empty';

/** An error the client may see: the handler replies `{ error: code, ...extra }` with `status`. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: ApiErrorCode;
  readonly extra: Record<string, unknown> | undefined;

  constructor(status: number, code: ApiErrorCode, extra?: Record<string, unknown>) {
    super(code);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}
