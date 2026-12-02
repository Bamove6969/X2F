/**
 * Recovery code (Task 30, spec §6.2; singular per owner demo note #28, 12 Nov 2026): making a new
 * code needs confirm-it's-you, and the code is shown once and never again. Making a new code
 * replaces any old one. Owner proposal, 2 Dec 2026: the code is 16 words, shown numbered, and the
 * same two-question word check as sign-up follows "I've written it down" (`WordCheck`).
 */
import { useState } from 'react';
import { withConfirm, type ConfirmAction } from '@x2f/auth-client';
import { Button } from '../../ui/Button.js';
import { isConfirmAbort, usePrimaryVariant } from '../auth/ConfirmSheet.js';
import { authApi } from '../auth/authApi.js';
import { refusalText } from '../auth/refusals.js';
import { WordCheck } from './RecoveryWords.js';

export function RecoveryCodes({ prove, onDone }: { prove: (a: ConfirmAction) => Promise<string>; onDone: () => void }) {
  const primary = usePrimaryVariant();
  const [code, setCode] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const make = async () => {
    setBusy(true);
    setError(null);
    try {
      const result = await withConfirm({ kind: 'new-recovery-codes' }, (t) => authApi.newRecoveryCodes(t !== undefined ? { confirmToken: t } : {}), prove);
      setCode(result.codes[0]!);
    } catch (e) {
      // COPY-UNSIGNED (singular: owner demo note #28, 12 Nov 2026)
      if (!isConfirmAbort(e)) setError(refusalText(e, 'Could not make your recovery code. Try again.'));
    } finally {
      setBusy(false);
    }
  };

  if (code !== null) {
    return (
      <div className="x2f-field" data-part="recovery-codes">
        <WordCheck
          phrase={code}
          primary={primary}
          part="code-list"
          onDone={onDone}
          intro={
            // COPY-UNSIGNED (singular: owner demo note #28, 12 Nov 2026; 16 words, 2 Dec 2026)
            <p className="x2f-note" data-part="recovery-save">
              Write these 16 words down now, in order. They work once, and you will not see them again.
            </p>
          }
        />
      </div>
    );
  }

  return (
    <div className="x2f-field" data-part="recovery-codes">
      {error !== null ? (
        <p className="x2f-error" role="alert">
          {error}
        </p>
      ) : null}
      {/* COPY-UNSIGNED (owner, 26 Nov 2026: one active code; a new one cancels the old one) */}
      <p className="x2f-note" data-part="recovery-replaces">
        You have one recovery code at a time. Making a new one cancels your old code at once.
      </p>
      <Button variant={primary} disabled={busy} onClick={() => void make()} data-part="recovery-make">
        Show my recovery code
      </Button>
    </div>
  );
}
