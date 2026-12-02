// Seams for the parts of the dispute screens that other tasks build (Plan 3 Task 27). Each default
// below stands in until that task lands; apps/web/test/dispute-tripwires.test.ts fails when it does,
// so the real part gets wired in here and the stand-in deleted.
//
// - Chat (Task 20): DisputeRoom's message list and composer are Task 20's TradeChatPanel (wired
//   2026-10-30), under the server's own system cards (dispute opened, moderator joined) drawn here.
// - Proof pipeline (Plan 5 Tasks 13-15): "Add more evidence" on DisputeOpen and the unblurred-proof
//   request on DisputeRoom. Spec 4.2: metadata is stripped and private details blurred on the device,
//   and the unblurred copy goes to the moderator only. The request is wired (UnblurredRequest ->
//   screens/proof/SendUnblurred.tsx, behind VITE_X2F_PROOF_UPLOAD). NEEDS_PLAN_5 evidence: no file
//   can be picked for evidence yet (no file input), so nothing unprocessed can ever be sent.
// - Proofs already in the trade (the paid card's proof slot, Plan 5 Task 14, wired): the "Zelle
//   screenshot · Already in this trade, blurred" card (the second line only when the blur hid
//   something) and the "Your Zelle screenshot" evidence chip, read from this side's own
//   `proof.attached` lines in the trade's chat (useTradeProofs).
import { useEffect, useState, type ReactNode } from 'react';
import { chatPaymentDetailsSource, latestChatSnapshot } from '../../chat/payDetailsFeed.js';
import type { ChatSnapshot } from '../../chat/engine.js';
import { proofUploadOn } from '../../proof/flag.js';
import { SendUnblurred, UNBLURRED_SENT_CARD } from '../proof/SendUnblurred.js';
import type { DisputeTrade, DisputeView } from './api.js';
import { clockTime, reasonLabel } from './rules.js';

/** What a chat slot is given: the system cards come from server records only. */
export interface ChatSlotProps {
  trade: DisputeTrade;
  dispute: DisputeView;
  systemCards: { at: string; text: string }[];
}

/** The server's own system cards of the dispute, above the chat (from server records only). */
export function DisputeSystemCards({ systemCards }: ChatSlotProps): ReactNode {
  return (
    <div role="log" aria-label="Dispute events" className="dispute-log">
      {systemCards.map((c) => (
        <div key={`${c.at}${c.text}`} className="dispute-system-card">
          {clockTime(new Date(c.at))} · {c.text}
        </div>
      ))}
    </div>
  );
}

/** The server-recorded events of the dispute, as the board's system cards, for this side. */
export function systemCardsFor(trade: DisputeTrade, d: DisputeView, unblurredSent = false): { at: string; text: string }[] {
  const cards: { at: string; text: string }[] = [];
  cards.push({
    at: d.openedAt,
    // The board's line for the opener; the other side sees who opened it (COPY-UNSIGNED).
    text:
      d.openedBy === 'system' || d.reason === 'escalated'
        ? 'This trade went to a moderator automatically.' // COPY-UNSIGNED
        : d.openedBy === trade.role
          ? `You opened a dispute: ${reasonLabel(d.openedBy, d.reason)}`
          : `${trade.counterparty} opened a dispute`,
  });
  if (d.moderator !== null) cards.push({ at: d.moderator.joinedAt, text: `Moderator ${d.moderator.name} joined this dispute` });
  // Plan 5 Task 15: the board's line, from the server's record of the copy (proofRequest.sentAt),
  // which only the side that was asked ever gets. Review I2: and only once the copy's key reached the
  // moderator (`unblurredSent`, SendUnblurred's useUnblurredStatus): `sentAt` alone is the upload.
  const sentAt = d.proofRequest?.sentAt ?? null;
  if (sentAt !== null && unblurredSent) cards.push({ at: sentAt, text: UNBLURRED_SENT_CARD });
  return cards;
}

/** A proof already attached to this trade, as DisputeOpen and DisputeRoom list it. */
export interface TradeProof {
  /** The proof's id (the list key: a trader may send more than one). */
  id: string;
  /** "Zelle screenshot", then "Zelle screenshot 2", "Zelle screenshot 3" for more than one. */
  label: string;
  /** The blur hid something (the payload's `hidden` is not empty): only then does the card say it was blurred. */
  blurred: boolean;
}

/**
 * This side's payment proofs in the trade's chat, oldest first, one per proof id: its own
 * `proof.attached` lines of kind 'proof' (the paid card's slot, always a picture that went through
 * the blur check). Evidence (a dispute's video), the other side's lines and lines the server no longer
 * serves never count. COPY-UNSIGNED: "<method> screenshot" (the board's "Zelle screenshot").
 */
export function tradeProofsOfSnapshot(snap: ChatSnapshot | null, methodName: string): TradeProof[] {
  if (snap === null) return [];
  // Sorted by line id first, so a proof posted twice is kept at its earliest line whatever the snapshot's order.
  const lines = snap.lines
    .filter((l) => l.mine && l.missing !== true && l.proof?.kind === 'proof')
    .map((l) => ({ line: BigInt(l.id), proof: l.proof! }))
    .sort((a, b) => (a.line < b.line ? -1 : a.line > b.line ? 1 : 0));
  const seen = new Set<string>();
  const out: { id: string; blurred: boolean }[] = [];
  for (const { proof } of lines) {
    if (seen.has(proof.proofId)) continue;
    seen.add(proof.proofId);
    out.push({ id: proof.proofId, blurred: proof.hidden.length > 0 });
  }
  // COPY-UNSIGNED: the number after the second and later screenshots (lead, 2 Dec 2026).
  return out.map((p, i) => ({ id: p.id, label: i === 0 ? `${methodName} screenshot` : `${methodName} screenshot ${i + 1}`, blurred: p.blurred }));
}

/** Calls `on` with the trade's newest chat snapshot now and on every change; returns the unsubscribe. */
export type TradeChatSource = (code: string, on: (snap: ChatSnapshot | null) => void) => () => void;

/** The chat's: the pay-details feed syncs the trade's chat (or follows an open panel) and keeps its newest snapshot. */
const chatSnapshotSource: TradeChatSource = (code, on) => {
  const check = (): void => on(latestChatSnapshot(code));
  const off = chatPaymentDetailsSource(code, check);
  check();
  return off;
};

let snapshotSource: TradeChatSource = chatSnapshotSource;

/** Tests install their own source; null puts the chat's back. */
export function setTradeProofSource(s: TradeChatSource | null): void {
  snapshotSource = s ?? chatSnapshotSource;
}

/**
 * The proofs already in this trade (tradeProofsOfSnapshot), behind the proof-upload flag like the rest
 * of the pipeline: none while it is off, since no proof can have been sent.
 */
export function useTradeProofs(trade: Pick<DisputeTrade, 'code'>, methodName: string): TradeProof[] {
  const [proofs, setProofs] = useState<TradeProof[]>([]);
  const on = proofUploadOn();
  useEffect(() => {
    // A new trade (or the flag going off) never keeps the last trade's proofs on screen.
    setProofs([]);
    if (!on) return;
    let live = true;
    let last: string | null = null;
    const off = snapshotSource(trade.code, (snap) => {
      const next = tradeProofsOfSnapshot(snap, methodName);
      const key = next.map((p) => p.id).join(',');
      if (!live || key === last) return;
      last = key;
      setProofs(next);
    });
    return () => {
      live = false;
      off();
    };
  }, [trade.code, methodName, on]);
  return proofs;
}

/**
 * NEEDS_PLAN_5: "Add more evidence" goes through Plan 5's on-device pipeline (strip metadata,
 * blur, the trader checks the blur, then encrypt). Until it exists the row is shown disabled and
 * has no file input.
 */
export function EvidenceUpload(): ReactNode {
  return (
    <div className="dispute-add-evidence" aria-disabled="true">
      <UploadIcon />
      <span className="dispute-stack">
        <span className="dispute-strong">Add more evidence</span>
        <span className="dispute-muted-sm">
          Bank statement, receipt or messages. Private details are blurred for you to check. Location and device info are removed.
        </span>
      </span>
    </div>
  );
}

/**
 * Plan 5 Task 15: SendUnblurred once the open dispute's moderator asked THIS trader (the dispute
 * view's `proofRequest`, which the other side never gets), behind the proof-upload flag like the
 * rest of the pipeline. The dispute screen's poll (and the live hint) brings the server's `sentAt`.
 */
export function UnblurredRequest({ trade, dispute }: { trade: DisputeTrade; dispute: DisputeView }): ReactNode {
  const request = dispute.proofRequest ?? null;
  if (!proofUploadOn() || request === null || dispute.status === 'closed') return null;
  return <SendUnblurred code={trade.code} request={request} counterparty={trade.counterparty} />;
}

function UploadIcon() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true" focusable="false">
      <path d="M12 16V4" />
      <path d="M7 9l5-5 5 5" />
      <path d="M4 16v3a1 1 0 001 1h14a1 1 0 001-1v-3" />
    </svg>
  );
}
