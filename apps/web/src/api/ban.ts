/**
 * Plan 4 Task 27: `GET /v1/account/ban`, the ban notice's read (apps/api staff/bans.ts). Owner, 28 Nov
 * 2026: three ban tiers, read from the ban's kind and end (no field of their own):
 *
 * - `trade`: a Trade ban (kind `trade`, timed or not): no new trades; trades already started finish;
 *   the rest of the account works.
 * - `suspension`: a Suspension (kind `site` with an end): no normal login until it is lifted
 *   automatically at `until`; what is already under way can still be finished.
 * - `lifetime`: a Lifetime ban (kind `site`, no end): a permanent site ban.
 *
 * Review follow-up: the reader never drops a ban for a field it cannot read, since an empty notice
 * sends the person home, where the API's 403 `banned` sends them back (client.ts), a redirect loop.
 * An unknown `kind` (a newer API) is read as a site ban, the safe reading because a notice is then
 * shown; an `until` that is not null but cannot be read is an end not known here (`until` null,
 * `permanent` false): the notice shows no end date and never says permanent. A `bans` entry that is
 * not an object at all (null, a string) is a generic site ban whose end is not known here (no
 * reason code, `until` null, `permanent` false), for the same reason.
 */
import { BAN_REASON_TEXT, type BanReasonCode } from '../ui/cantDoCodes.js';
import { api } from './client.js';

export type BanTier = 'trade' | 'suspension' | 'lifetime';

export interface BanInForce {
  kind: 'trade' | 'site';
  /** The general reason; null when this app does not know the code (the notice says a generic line). */
  reasonCode: BanReasonCode | null;
  /** The end; null when there is none (`permanent`) or it could not be read (not `permanent`). */
  until: string | null;
  permanent: boolean;
  /** When the ban was placed (its `created_at`); absent from an older API. */
  implementedAt?: string;
}

export interface BanNotice {
  bans: BanInForce[];
  /** Review S1: under a site ban, the trades still to finish (newest first); absent from an older API. */
  unfinished?: Array<{ code: string; dispute: boolean }>;
  contacts: { moderatorUrl: string | null; matrixUrl: string | null; telegramUrl: string | null };
}

/** The tier a ban in force is (owner, 28 Nov 2026); a site ban with an end not known here is a suspension. */
export function banTier(b: Pick<BanInForce, 'kind' | 'until'> & Partial<Pick<BanInForce, 'permanent'>>): BanTier {
  if (b.kind === 'trade') return 'trade';
  return b.until === null && b.permanent !== false ? 'lifetime' : 'suspension';
}

const rec = (v: unknown): Record<string, unknown> | null => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const isoTime = (v: unknown): string | null => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(v) && !Number.isNaN(Date.parse(v)) ? v : null);
const link = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

/** A `bans` entry with nothing readable: a generic site ban, no reason, its end not known here. */
const UNREADABLE_BAN: BanInForce = { kind: 'site', reasonCode: null, until: null, permanent: false };

function parseBan(raw: unknown): BanInForce {
  const b = rec(raw);
  // Nothing unreadable drops the ban (see the top): dropping it could leave an empty notice.
  if (b === null) return { ...UNREADABLE_BAN };
  // An unknown kind is a site ban; an unknown reason is null (a generic line).
  const kind = b.kind === 'trade' ? 'trade' : 'site';
  const reasonCode = typeof b.reasonCode === 'string' && Object.hasOwn(BAN_REASON_TEXT, b.reasonCode) ? (b.reasonCode as BanReasonCode) : null;
  // Only an explicit null is "no end"; anything else unreadable is an end not known here.
  const permanent = b.until === null;
  const until = permanent ? null : isoTime(b.until);
  const implementedAt = isoTime(b.implementedAt);
  return {
    kind,
    reasonCode,
    until,
    permanent,
    ...(implementedAt !== null ? { implementedAt } : {}),
  };
}

/** The notice as the API sent it: every `bans` entry kept, read as above (an unreadable `implementedAt` is dropped). */
export function parseBanNotice(raw: unknown): BanNotice {
  const r = rec(raw) ?? {};
  const bans = (Array.isArray(r.bans) ? r.bans : []).map(parseBan);
  const c = rec(r.contacts);
  const unfinished = Array.isArray(r.unfinished)
    ? r.unfinished.flatMap((u) => {
        const x = rec(u);
        return x && typeof x.code === 'string' ? [{ code: x.code, dispute: x.dispute === true }] : [];
      })
    : undefined;
  return {
    bans,
    ...(unfinished !== undefined ? { unfinished } : {}),
    contacts: { moderatorUrl: link(c?.moderatorUrl), matrixUrl: link(c?.matrixUrl), telegramUrl: link(c?.telegramUrl) },
  };
}

export async function fetchBanNotice(): Promise<BanNotice> {
  return parseBanNotice(await api<unknown>('/v1/account/ban'));
}
