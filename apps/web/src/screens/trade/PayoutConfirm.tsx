/**
 * Plan 6 Task 17: "Is this your wallet ending …?" in the buyer's trade room, while this trade's
 * payout address is not pinned on this device (EscrowStatus.payoutToConfirm). The escrow worker
 * co-signs nothing that pays the buyer until the buyer confirms here (policy.ts, payoutPins.ts).
 * The ending is cut from the full address the worker holds (ui/addressEnd), and the confirm sends
 * that same full address back, so the worker pins only the address this prompt showed.
 *
 * No board has this card yet (DESIGNER-REVIEW); every sentence below is COPY-UNSIGNED.
 */
import { useState } from 'react';
import { addressEnd } from '../../ui/addressEnd.js';
import { Button } from '../../ui/Button.js';
import type { TradeEscrow } from './seams.js';

export function PayoutConfirm({ escrow }: { escrow: Pick<TradeEscrow, 'payoutToConfirm' | 'confirmPayout' | 'role'> }) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const address = escrow.payoutToConfirm ?? null;
  const confirm = escrow.confirmPayout;
  if (address === null || confirm === undefined || escrow.role === 'seller') return null;
  const yes = async () => {
    if (busy) return;
    setBusy(true);
    setFailed(false);
    try {
      await confirm(address);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="x2f-card x2f-room__payout-confirm" aria-label="Confirm your wallet" data-payout-confirm="">
      {/* COPY-UNSIGNED */}
      <p className="x2f-wait__title">Is this your wallet ending …{addressEnd(address)}?</p>
      {/* COPY-UNSIGNED */}
      <p>Check the ending in your own wallet app. This device pays this trade only to a wallet you confirm here.</p>
      {/* COPY-UNSIGNED */}
      <p>Not yours? Don't send any money. Cancel the trade, or open a dispute if you already paid.</p>
      <Button variant="secondary" disabled={busy} aria-busy={busy || undefined} onClick={() => void yes()}>
        {/* COPY-UNSIGNED */}
        Yes, it's my wallet
      </Button>
      {failed ? (
        <p className="x2f-room__error" role="alert">
          {/* COPY-UNSIGNED */}
          Not saved on this device. Try again.
        </p>
      ) : null}
    </section>
  );
}
