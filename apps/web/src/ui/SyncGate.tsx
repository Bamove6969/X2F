/**
 * C-021: the sync-first gate on the screens whose actions change state (`SYNC_GATED`: the trade
 * room and its dispute: release, I've paid, cancel, appeal; Post offer; the offers and their quote:
 * take; My offers). While `syncNow` runs after this tab became active again (session/syncFirst.ts),
 * the screen stays on show and readable and links still go where they go; its buttons, form
 * controls and submits (sheets included, wherever they are mounted) are held by a capture-phase
 * guard on the document (clicks, submits, presses, Enter and Space; a hold-to-release already
 * running is stopped), and `:root[data-sync-held]` marks them. "Updating…" says why. A failed or
 * timed-out sync lets go and says the page may be out of date, with Try again (never held).
 *
 * Rendered in the shell beside the other banners (App.tsx Layout), so it adds no wrapper around
 * the screen: the shell's layout rules on `main` keep matching.
 *
 * Boards BuyerPaidWaiting and BuyerPaidWaiting-Wide, `sync` tweak (design 12 Nov,
 * docs/design-12nov/backlog.md §5): "Updating…" has an 18 px spinner and shows only once a sync has
 * run SYNC_SHOW_AFTER_MS, so a quick one doesn't flash (the hold itself starts at once); the stale
 * banner has the caution tint and a triangle; both fade in (sync-gate.css).
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router';
import { SYNC_COPY, syncNow, useSyncPhase } from '../session/syncFirst.js';
import { Icon } from './icons.js';
import './sync-gate.css';

/** Design 12 Nov: no "Updating…" for a sync shorter than this, so a quick one doesn't flash. */
export const SYNC_SHOW_AFTER_MS = 400;

/** True once `on` has stayed true for `ms`; false again as soon as it goes false. */
function useShownAfter(on: boolean, ms: number): boolean {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!on) return;
    const t = setTimeout(() => setShown(true), ms);
    return () => {
      clearTimeout(t);
      setShown(false);
    };
  }, [on, ms]);
  return on && shown;
}

/** The routes the gate holds (their actions change a trade or an offer). */
export function syncGated(pathname: string): boolean {
  return /^\/(trade\/[^/]+(\/dispute)?|post|profile\/offers|(sell|buy)\/[^/]+(\/[^/]+)?)\/?$/.test(pathname);
}

/**
 * What acts when pressed: buttons and their kin. Typing in a field is never held (a space in the
 * chat composer must still type); a form's submit is held on its own.
 */
const CONTROL = 'button, input[type="button"], input[type="submit"], input[type="checkbox"], input[type="radio"], [role="button"], [role="switch"], [role="checkbox"], [role="radio"]';

/** The events that START an action (never the ends: a pointer or key let go always goes through). */
const STARTS = ['click', 'submit', 'pointerdown', 'keydown'] as const;
const ACTION_KEYS = new Set([' ', 'Enter']);

/** A synthetic pointercancel; a plain Event where the PointerEvent constructor is missing or refuses (React reads it the same). */
function pointerCancel(): Event {
  try {
    if (typeof PointerEvent === 'function') return new PointerEvent('pointercancel', { bubbles: true, pointerId: 1, isPrimary: true });
  } catch {
    // Fall through to the plain event.
  }
  return new Event('pointercancel', { bubbles: true });
}

/**
 * While `held`: on a control anywhere but the gate's own banner, a click, a submit, a press
 * (pointerdown, the hold-to-release button's start) and Enter or Space do nothing. A hold already
 * running when the sync begins (HoldButton, `data-holding`) is stopped first, so its release can
 * never land mid-sync. For assistive technology, `main` is `aria-busy` and every held control
 * (those that mount during the sync too, a sheet's) is `aria-disabled`; each goes back to what it
 * was after.
 *
 * A layout effect: it runs in the same commit that shows "Updating…", before the browser can hand
 * the page another event, whatever React does with passive effects.
 */
function useHold(held: boolean, banner: React.RefObject<HTMLElement | null>): void {
  useLayoutEffect(() => {
    if (!held) return;
    const root = document.documentElement;
    root.setAttribute('data-sync-held', '');
    for (const el of document.querySelectorAll('[data-holding="true"]')) el.dispatchEvent(pointerCancel());

    type Marked = { el: Element; name: 'aria-busy' | 'aria-disabled'; prev: string | null };
    const marked: Marked[] = [];
    const mark = (el: Element, name: Marked['name']) => {
      if (banner.current?.contains(el) || el.getAttribute(name) === 'true') return;
      marked.push({ el, name, prev: el.getAttribute(name) });
      el.setAttribute(name, 'true');
    };
    const markIn = (node: Element) => {
      if (node.matches(CONTROL)) mark(node, 'aria-disabled');
      for (const el of node.querySelectorAll(CONTROL)) mark(el, 'aria-disabled');
      if (node.matches('main')) mark(node, 'aria-busy');
      for (const el of node.querySelectorAll('main')) mark(el, 'aria-busy');
    };
    markIn(document.body);
    const later = new MutationObserver((changes) => {
      for (const c of changes) for (const n of c.addedNodes) if (n instanceof Element) markIn(n);
    });
    later.observe(document.body, { childList: true, subtree: true });

    const hold = (e: Event) => {
      if (e instanceof KeyboardEvent && !ACTION_KEYS.has(e.key)) return;
      const t = e.target;
      if (!(t instanceof Element)) return;
      if (e.type !== 'submit' && t.closest(CONTROL) === null) return;
      if (banner.current?.contains(t)) return;
      e.preventDefault();
      e.stopPropagation();
    };
    for (const type of STARTS) document.addEventListener(type, hold, true);
    return () => {
      later.disconnect();
      root.removeAttribute('data-sync-held');
      for (const type of STARTS) document.removeEventListener(type, hold, true);
      for (const { el, name, prev } of marked) {
        if (prev === null) el.removeAttribute(name);
        else el.setAttribute(name, prev);
      }
    };
  }, [held, banner]);
}

/**
 * The live region is on the page from the start, empty, and "Updating…" is put into it: a screen
 * reader announces a change to a region it already knows, not always one mounted with its text.
 * The stale message is an alert, announced when it appears.
 */
export function SyncGate({ gated }: { gated?: boolean }) {
  const { pathname } = useLocation();
  const on = gated ?? syncGated(pathname);
  const phase = useSyncPhase();
  const banner = useRef<HTMLDivElement | null>(null);
  const held = on && phase === 'syncing';
  useHold(held, banner);
  const shown = useShownAfter(held, SYNC_SHOW_AFTER_MS);
  return (
    <div ref={banner} data-part="sync">
      <div role="status" data-part="sync-live">
        {shown ? (
          <p className="x2f-sync" data-part="sync-gate">
            <svg className="x2f-sync__spinner" data-part="sync-spinner" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" aria-hidden="true" focusable="false">
              <path d="M12 3a9 9 0 109 9" />
            </svg>
            {SYNC_COPY.updating}
          </p>
        ) : null}
      </div>
      {on && phase === 'stale' ? (
        <div className="x2f-sync" role="alert" data-part="sync-stale">
          <span className="x2f-sync__icon" data-part="sync-caution-icon">
            <Icon name="alert" size={18} stroke={1.75} />
          </span>
          <p>{SYNC_COPY.stale}</p>
          <button type="button" className="x2f-sync__retry" onClick={() => void syncNow()}>
            {SYNC_COPY.retry}
          </button>
        </div>
      ) : null}
    </div>
  );
}
