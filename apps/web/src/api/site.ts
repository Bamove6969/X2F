import { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { api, setMaintenanceListener } from './client.js';

/**
 * Plan 4 Task 8: `GET /v1/site`, the banner, the trading stop, maintenance and an announced plan. It
 * answers anyone, but outside the front door (owner, 8 Nov 2026) only whether the site is in
 * maintenance and its kind, plus the announced plan (lead default, owner p11-120: a planned
 * maintenance is shown to everyone, inside and outside the door): the banner and the trading pause
 * come with a signed-in, set-up session (App.tsx reads it again on login and logout). Only
 * well-formed parts are kept; anything else reads as "off".
 */
export interface SiteBannerInfo {
  text: string;
  kind: 'info' | 'warning';
}
/**
 * Owner G19 (7 Nov): maintenance is planned or unplanned; "emergency" is known only internally and
 * never reaches a trader.
 */
export type MaintenanceKind = 'planned' | 'unplanned';
export interface SiteMaintenance {
  message: string | null;
  kind: MaintenanceKind;
  /** ISO times: when it began, and when it should be back (unplanned: the best guess; planned: the plan's end). */
  since: string | null;
  backBy: string | null;
}
/** A planned maintenance announced ahead (owner G19: "try and give 24-hour notice"), ISO times. */
export interface PlannedMaintenanceInfo {
  startsAt: string;
  endsAt: string;
  message: string | null;
}
/**
 * Plan 4 Task 29: the owner's community links (Task 8 settings), for the emergency-stop message on the
 * offer lists. Only https links are kept; a missing one is left out of the message.
 */
export interface CommunityLinks {
  matrix: string | null;
  telegram: string | null;
}
export interface SiteInfo {
  banner: SiteBannerInfo | null;
  tradingPaused: boolean;
  maintenance: SiteMaintenance | null;
  plannedMaintenance: PlannedMaintenanceInfo | null;
  communityLinks: CommunityLinks;
  /**
   * Owner Jess, 2 Dec 2026: the smallest trade X2F takes, XMR atomic units (the owner's setting);
   * null until the site state has loaded, or outside the door. The offer form and the quote say it
   * and stop below it; the API's own check is the one that counts.
   */
  minTradeAtomic: bigint | null;
}

export const SITE_OFF: SiteInfo = { banner: null, tradingPaused: false, maintenance: null, plannedMaintenance: null, communityLinks: { matrix: null, telegram: null }, minTradeAtomic: null };

/**
 * Plan 4 Task 29: the site state for the screens under the shell (App.tsx provides `useSite`'s), so
 * the offer lists, the quote and Post offer show the emergency stop. Outside a provider: all off.
 */
export const SiteContext = createContext<SiteInfo>(SITE_OFF);
export const useSiteInfo = (): SiteInfo => useContext(SiteContext);
/** How often the shell re-reads the site state (and, during maintenance, checks whether it is over). */
export const SITE_POLL_MS = 60_000;

const rec = (v: unknown): Record<string, unknown> | null => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

const text = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const httpsUrl = (v: unknown): string | null => (typeof v === 'string' && /^https:\/\/[^\s]{1,190}$/.test(v) ? v : null);
const isoTime = (v: unknown): string | null => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(v) && !Number.isNaN(Date.parse(v)) ? v : null);

export function parseSite(raw: unknown): SiteInfo {
  const r = rec(raw) ?? {};
  const b = rec(r.banner);
  const m = rec(r.maintenance);
  const p = rec(r.plannedMaintenance);
  const c = rec(r.communityLinks);
  const startsAt = p ? isoTime(p.startsAt) : null;
  const endsAt = p ? isoTime(p.endsAt) : null;
  return {
    banner: b && typeof b.text === 'string' && b.text !== '' && (b.kind === 'info' || b.kind === 'warning') ? { text: b.text, kind: b.kind } : null,
    tradingPaused: r.tradingPaused === true,
    // An unknown or missing kind is unplanned: nobody announced it (owner G19: never "emergency").
    maintenance: m ? { message: text(m.message), kind: m.kind === 'planned' ? 'planned' : 'unplanned', since: isoTime(m.since), backBy: isoTime(m.backBy) } : null,
    plannedMaintenance: p && startsAt !== null && endsAt !== null ? { startsAt, endsAt, message: text(p.message) } : null,
    communityLinks: { matrix: httpsUrl(c?.matrix), telegram: httpsUrl(c?.telegram) },
    // At most 1 XMR (the API's bounds); anything else reads as not known.
    minTradeAtomic: typeof r.minTradeAtomic === 'string' && /^[1-9]\d{0,12}$/.test(r.minTradeAtomic) && BigInt(r.minTradeAtomic) <= 1_000_000_000_000n ? BigInt(r.minTradeAtomic) : null,
  };
}

export async function fetchSite(signal?: AbortSignal): Promise<SiteInfo> {
  return parseSite(await api<unknown>('/v1/site', signal ? { signal } : {}));
}

/**
 * The site state for the app shell: read at start, every `SITE_POLL_MS`, and at once when any API
 * call answers 503 `maintenance`. A failed read keeps the last state (a network fault is not maintenance).
 */
export function useSite(): { site: SiteInfo; refresh: () => void; sync: () => Promise<void> } {
  const [site, setSite] = useState<SiteInfo>(SITE_OFF);
  const [tick, setTick] = useState(0);
  const refresh = useCallback(() => setTick((n) => n + 1), []);
  /** C-021: one read now that resolves once the state is in (rejects when the read fails). */
  const sync = useCallback(async () => {
    setSite(await fetchSite());
  }, []);
  useEffect(() => {
    const ctl = new AbortController();
    fetchSite(ctl.signal).then(setSite, () => undefined);
    return () => ctl.abort();
  }, [tick]);
  useEffect(() => {
    const id = setInterval(refresh, SITE_POLL_MS);
    setMaintenanceListener(refresh);
    return () => {
      clearInterval(id);
      setMaintenanceListener(null);
    };
  }, [refresh]);
  return { site, refresh, sync };
}
