/**
 * "The escrow records on this device changed": a trade's record was added or deleted (store.ts
 * `onChange`, in the escrow worker). The worker posts `{ t: 'escrow-changed' }` to its page
 * (useEscrow.ts workerClient), which announces it here: a window event for this page and a
 * BroadcastChannel message for the app's other tabs, whose own workers never see this one's store
 * writes. Only the trade code crosses; no record or secret does.
 *
 * Wallets.tsx re-reads its open escrow keys on either (and still on focus and visibility).
 */

/** The window event this page fires (and the e2e fires by hand). */
export const ESCROW_CHANGED_EVENT = 'x2f:escrow-changed';
/** The BroadcastChannel the app's tabs share for it. */
export const ESCROW_CHANGED_CHANNEL = 'x2f-escrow-changed';

let channel: BroadcastChannel | null | undefined;
function sharedChannel(): BroadcastChannel | null {
  if (channel === undefined) {
    try {
      channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(ESCROW_CHANGED_CHANNEL);
    } catch {
      channel = null;
    }
  }
  return channel;
}

/** Tells this page (window event) and the other tabs (BroadcastChannel) that `code`'s record changed. */
export function announceEscrowChanged(code: string): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(ESCROW_CHANGED_EVENT, { detail: { code } }));
  try {
    sharedChannel()?.postMessage({ t: 'escrow-changed', code });
  } catch {
    // A closed channel: this page was told; the other tabs re-read on focus.
  }
}

/** Calls `cb` on this page's event and on another tab's message; returns the unsubscribe. */
export function onEscrowChanged(cb: () => void): () => void {
  const onWindow = (): void => cb();
  if (typeof window !== 'undefined') window.addEventListener(ESCROW_CHANGED_EVENT, onWindow);
  let tabs: BroadcastChannel | null = null;
  try {
    // A channel of its own: a BroadcastChannel never hears its own posts, so this one hears every
    // tab's, this page's shared sender included (a harmless second re-read).
    tabs = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(ESCROW_CHANGED_CHANNEL);
  } catch {
    tabs = null;
  }
  const onTab = (e: MessageEvent): void => {
    const m = e.data as { t?: unknown } | null;
    if (m !== null && typeof m === 'object' && m.t === 'escrow-changed') cb();
  };
  tabs?.addEventListener('message', onTab);
  return () => {
    if (typeof window !== 'undefined') window.removeEventListener(ESCROW_CHANGED_EVENT, onWindow);
    tabs?.removeEventListener('message', onTab);
    tabs?.close();
  };
}
