# Build vs boards: shared kit (`apps/web/src/ui/`)

Reviewed against `docs/design-kit-handoff.md` §3 (`docs/design-kit-handoff.md:262-278`).

## Gaps

### P4 — wording drift (intentional: kit follows `@x2f/reputation`)

`apps/web/src/ui/Badges.tsx:23-49` (`BADGE_SET`) intentionally takes every badge name and meaning from `@x2f/reputation` (`packages/reputation/src/badges.ts` `BADGES`, adding only a trailing full stop on the meaning) rather than the draft table in `docs/design-kit-handoff.md:271-277`. The browse cards (`screens/browse/OfferCard.tsx`, see `browse.md:114-119`) and the API badge catalogue use the same package source, so keeping the kit wired to `@x2f/reputation` prevents the kit, offer cards, and API from drifting apart.

- P4 · Kit Badges (`hw`) → `ui/Badges.tsx:41` (`packages/reputation/src/badges.ts:79`) · COPY: handoff (`design-kit-handoff.md:275`) says name `"Security key"`, build says `"Security key verified"` (follows `@x2f/reputation` on purpose).
- P4 · Kit Badges (`clean`) → `ui/Badges.tsx:34` (`packages/reputation/src/badges.ts:77`) · COPY: handoff (`design-kit-handoff.md:271`) says `"No lost disputes in 100 trades."`, build says `"100 trades with no lost disputes."` (follows `@x2f/reputation` on purpose).
- P4 · Kit Badges (`veteran`) → `ui/Badges.tsx:36-38` (`packages/reputation/src/badges.ts:69-72`) · COPY: handoff (`design-kit-handoff.md:272`) says `"Trading on X2F for over a year."`, build says `"Trading on X2F for 1+ year."` and adds `Veteran · 3 years` (`"Trading on X2F for 3+ years."`) and `Veteran · 5 years` (`"Trading on X2F for 5+ years."`) (follows `@x2f/reputation` P5-A12 on purpose).
- P4 · Kit Badges (`fast`) → `ui/Badges.tsx:39` (`packages/reputation/src/badges.ts:75`) · COPY: handoff (`design-kit-handoff.md:273`) says `"Usually pays or releases within 10 min."`, build says `"Paid in under half the time allowed, 30+ times."` (follows `@x2f/reputation` R-042 on purpose).
- P4 · Kit Badges (`pgp`) → `ui/Badges.tsx:40` (`packages/reputation/src/badges.ts:78`) · COPY: handoff (`design-kit-handoff.md:274`) says `"Logs in with a verified PGP key."`, build says `"Signs in with a verified PGP key."` (follows `@x2f/reputation` on purpose).
- P4 · Kit Badges (`new`) → `ui/Badges.tsx:48` (`packages/reputation/src/badges.ts:67`) · COPY: handoff (`design-kit-handoff.md:277`) says `"Joined in the last 30 days."`, build says `"New to X2F, still on starter limits."` (follows `@x2f/reputation` on purpose).
