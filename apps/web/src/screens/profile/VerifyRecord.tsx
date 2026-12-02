/**
 * Plan 5 Task 12: `/verify`, checking a pasted portable reputation record against X2F's key pinned
 * in the build (`VITE_X2F_PGP_FINGERPRINT`). No board: kit parts only, every line COPY-UNSIGNED
 * (profileCopy.ts VERIFY_COPY). The checks themselves are in verifyRecord.ts.
 *
 * Fail closed: with no pinned fingerprint the screen says checking is unavailable and offers no
 * check at all; a key the API serves that does not match the pin, a fault fetching it, or any text
 * that does not pass is never shown as "Signed by X2F".
 *
 * Behind the front door like every other screen (owner, 8 Nov 2026: no free tours for outsiders),
 * although the plan listed it as "no session"; anyone outside X2F checks a record in a PGP app.
 */
import { useId, useState } from 'react';
import { Button } from '../../ui/Button.js';
import { Facts } from '../../ui/Facts.js';
import { Notice } from '../../ui/Notice.js';
import { fetchSigningKey } from './api.js';
import { VERIFY_COPY as C } from './profileCopy.js';
import { checkRecord, pinnedFingerprint, type RecordCheck } from './verifyRecord.js';
import '../screens.css';
import './profile.css';

type Outcome = { for: string; check: RecordCheck } | { for: string; failed: true };

export function VerifyRecord({ pinned = pinnedFingerprint() }: { pinned?: string | null }) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const field = useId();

  if (pinned === null) {
    return (
      <main className="x2f-screen" data-screen="verify-record">
        <h1 className="x2f-screen__title">{C.title}</h1>
        <Notice tone="caution" live="off" data-part="verify-unavailable">
          {C.unavailable}
        </Notice>
      </main>
    );
  }

  const check = async () => {
    const pasted = text;
    setBusy(true);
    try {
      const key = await fetchSigningKey();
      setOutcome({ for: pasted, check: await checkRecord(pasted, key, pinned) });
    } catch {
      setOutcome({ for: pasted, failed: true });
    } finally {
      setBusy(false);
    }
  };

  // An answer stands only for the text it was given: editing the box clears it.
  const shown = outcome !== null && outcome.for === text ? outcome : null;

  return (
    <main className="x2f-screen" data-screen="verify-record">
      <h1 className="x2f-screen__title">{C.title}</h1>
      <section className="x2f-card x2f-stack">
        <p>{C.intro}</p>
        <div className="x2f-field">
          <label className="x2f-label" htmlFor={field}>
            {C.label}
          </label>
          <textarea
            className="x2f-input x2f-textarea"
            id={field}
            rows={10}
            autoComplete="off"
            spellCheck={false}
            value={text}
            onChange={(e) => setText(e.target.value)}
            data-part="verify-input"
          />
        </div>
        <Button variant="primary" disabled={busy || text.trim() === ''} onClick={() => void check()} data-part="verify-check">
          {C.check}
        </Button>
      </section>
      {shown !== null && 'failed' in shown ? (
        <Notice tone="danger" data-part="verify-failed">
          {C.failed}
        </Notice>
      ) : null}
      {shown !== null && 'check' in shown && !shown.check.ok ? (
        <Notice tone="danger" data-part="verify-bad">
          {C.bad}
        </Notice>
      ) : null}
      {shown !== null && 'check' in shown && shown.check.ok ? (
        <section className="x2f-card x2f-stack" data-part="verify-ok">
          <Notice tone="plain" icon={false} title={C.signed}>
            <Facts layout="rows" part="verify-fields" rows={shown.check.fields.map((f, i) => ({ key: `${i}`, label: f.key, value: f.value }))} />
          </Notice>
          <p className="x2f-note">{C.signedText}</p>
          <pre className="x2f-pre x2f-record__text" data-part="verify-text">
            {shown.check.text}
          </pre>
        </section>
      ) : null}
    </main>
  );
}
