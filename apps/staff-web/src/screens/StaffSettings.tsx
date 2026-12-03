import type { KeyTapIntent } from '@x2f/staff';
import { useEffect, useId, useState } from 'react';
import { Link } from 'react-router';
import { putSettings, settings as fetchSettings, type RulingSettings } from '../api.js';
import { faultText, refusalOf, type StaffRefusal } from '../refusals.js';
import { Button, CantDoThat, Notice } from '../ui/kit.js';
import { KeyTapDialog } from '../ui/KeyTapDialog.js';
import { PageTitle } from '../ui/StaffShell.js';
import { AutoAssignSection } from './settings/AutoAssignSection.js';
import { MinTradeSection } from './settings/MinTradeSection.js';
import { FeeSweepSection } from './settings/FeeSweepSection.js';
import { LinksSection } from './settings/LinksSection.js';
import { StarterLimitsSection } from './settings/StarterLimitsSection.js';
import { FeeOwedRatesSection } from './settings/FeeOwedRatesSection.js';
import '../ui/staff.css';
import { FaultLine } from '../ui/FaultLine.js';

/**
 * The owner's Settings page (Plan 4 Task 17, board StaffSettings; perm settings.write).
 *
 * Rulings: the three fields with the board's help text (`PUT /staff/v1/settings`). The large-trade
 * limit and the appeal window bind the moderation gate, so a change to either takes a `settings`
 * tap of the three values after the change (Task 8); the first response deadline alone takes none.
 *
 * Staff pay: the board's three pay fields (per case, and the helper's monthly rate, Plan 4's A3)
 * were replaced by Task 33 as built (owner, 2026-10-29c and the lead's q5/q6 calls; the share of
 * the fee, owner 26 Nov 2026). Board StaffPaySetup draws them on their own page, opened from here
 * ("Staff pay"): this card links to it (screens/StaffPaySetup.tsx, /settings/pay), which holds the
 * pay rates and who is owed. COPY-UNSIGNED
 *
 * "Save settings" (the page's one primary action) saves the rulings that changed, with a tap when
 * one needs it.
 *
 * Spec 6.6 "Settings" (the rest of the owner's settings, no board draws them; DESIGNER-REVIEW):
 * below, each with its own outlined Save, are case assignment (owner 26 Nov 2026, "Pool first,
 * auto-assign if untaken": the pool time and its switch, no tap), the starter limits (tap `starter-limits`), the
 * moderator contact and community links (no tap) and the fee wallet's sweep (tap `fee-sweep`) (`settings/`).
 */

type RulingField = keyof RulingSettings;

/** The API's bounds (apps/api/src/staff/settings.ts BOUNDS). */
const RULING_BOUNDS: Readonly<Record<RulingField, readonly [number, number]>> = {
  largeTradeLimitUsd: [1, 1_000_000],
  firstResponseH: [1, 72],
  appealWindowH: [12, 168],
};

const RULING_FIELDS: ReadonlyArray<{ field: RulingField; label: string; unit: string; help: string }> = [
  // not-a-refusal: board StaffSettings' help text, explaining the two-person rule; it stops nobody.
  { field: 'largeTradeLimitUsd', label: 'Large-trade limit', unit: 'USD equivalent', help: 'A moderator can rule alone on trades below this. At or above it, a senior moderator or you must approve too.' },
  { field: 'firstResponseH', label: 'First response deadline', unit: 'hours', help: 'How soon a moderator must reply after a dispute opens. Traders see this deadline and their place in the queue.' },
  { field: 'appealWindowH', label: 'Appeal window', unit: 'hours', help: 'How long either trader has to appeal a ruling. Appeals go to a senior moderator or you, never the moderator who ruled.' },
];

/** A whole number as typed ("2,500" reads 2500); null when it is not one. */
function wholeOf(s: string): number | null {
  const t = s.replace(/,/g, '').trim();
  return /^\d+$/.test(t) ? Number(t) : null;
}

type Step = { intent: KeyTapIntent; title: string; body: string; run: (tapId: string) => Promise<void> };

export function StaffSettings() {
  const [stored, setStored] = useState<RulingSettings | null>(null);
  const [ruling, setRuling] = useState<Record<RulingField, string>>({ largeTradeLimitUsd: '', firstResponseH: '', appealWindowH: '' });
  const [fault, setFault] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<{ code: StaffRefusal; text: string } | null>(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [step, setStep] = useState<Step | null>(null);
  const ids = useId();

  const showRuling = (s: RulingSettings) => {
    setStored(s);
    setRuling({ largeTradeLimitUsd: String(s.largeTradeLimitUsd), firstResponseH: String(s.firstResponseH), appealWindowH: String(s.appealWindowH) });
  };

  useEffect(() => {
    fetchSettings().then(
      (s) => showRuling({ largeTradeLimitUsd: s.largeTradeLimitUsd, firstResponseH: s.firstResponseH, appealWindowH: s.appealWindowH }),
      (e: unknown) => setFault(faultText(e, 'X2F could not load the settings just now. Reload to try again.')),
    );
  }, []);

  // What the fields say, read; and which fields do not read as an allowed value.
  const invalid: string[] = [];
  const nextRuling = {} as RulingSettings;
  for (const f of RULING_FIELDS) {
    const v = wholeOf(ruling[f.field]);
    const [lo, hi] = RULING_BOUNDS[f.field];
    if (v === null || v < lo || v > hi) invalid.push(`${f.label} (${lo.toLocaleString('en-US')} to ${hi.toLocaleString('en-US')} ${f.unit === 'hours' ? 'hours' : 'USD'})`);
    else nextRuling[f.field] = v;
  }
  const ok = invalid.length === 0 && stored !== null;
  const rulingChange: Partial<RulingSettings> = {};
  if (ok) for (const f of RULING_FIELDS) if (nextRuling[f.field] !== stored[f.field]) rulingChange[f.field] = nextRuling[f.field];
  const changed = Object.keys(rulingChange).length > 0;

  const fail = (e: unknown) => {
    const r = refusalOf(e);
    if (r !== null) setRefusal(r);
    else setFault(faultText(e, 'The settings were not saved. Try again.'));
  };

  const saveRuling = async (tapId: string | undefined) => {
    try {
      const s = await putSettings(rulingChange, tapId);
      showRuling({ largeTradeLimitUsd: s.largeTradeLimitUsd, firstResponseH: s.firstResponseH, appealWindowH: s.appealWindowH });
      setSaved(true);
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };

  const save = () => {
    if (!ok || !changed) return;
    setBusy(true);
    setFault(null);
    setSaved(false);
    if (rulingChange.largeTradeLimitUsd !== undefined || rulingChange.appealWindowH !== undefined) {
      setStep({
        intent: { kind: 'settings', largeTradeLimitUsd: nextRuling.largeTradeLimitUsd, firstResponseH: nextRuling.firstResponseH, appealWindowH: nextRuling.appealWindowH },
        title: 'Change the ruling settings',
        body: 'The large-trade limit and the appeal window bind every ruling. Tap your security key to save them.',
        run: saveRuling,
      });
      return;
    }
    void saveRuling(undefined);
  };

  const input = (id: string, value: string, onChange: (v: string) => void, placeholder?: string) => (
    <input id={id} type="text" inputMode="decimal" className="x2f-input x2f-staff-number" value={value} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} />
  );

  return (
    <section data-screen="staff-settings" className="x2f-staff-narrow">
      <PageTitle title="Settings">
        <p className="x2f-staff-page__lead">Only the owner can change these. Every change is recorded in the activity log.</p>
      </PageTitle>
      {fault !== null ? (
        <Notice tone="danger" data-part="settings-fault">
          {/* DESIGN: owner 17 Nov black+orange rule: the load fault's retry is the orange text button. */}
          <FaultLine text={fault} />
        </Notice>
      ) : null}
      <section aria-label="Rulings" className="x2f-staff-card x2f-stack">
        <h2 className="x2f-h2">Rulings</h2>
        {RULING_FIELDS.map((f) => (
          <div key={f.field} className="x2f-staff-setting">
            <label htmlFor={`${ids}-${f.field}`} className="x2f-staff-setting__label">
              {f.label}
            </label>
            <span className="x2f-staff-setting__value">
              {input(`${ids}-${f.field}`, ruling[f.field], (v) => setRuling((r) => ({ ...r, [f.field]: v })))}
              <span className="x2f-staff-hint">{f.unit}</span>
            </span>
            <span className="x2f-staff-hint">{f.help}</span>
          </div>
        ))}
      </section>
      <section aria-label="Staff pay" className="x2f-staff-card x2f-stack" data-part="staff-pay-link">
        <div className="x2f-stack">
          <h2 className="x2f-h2">Staff pay</h2>
          {/* COPY-UNSIGNED: board StaffPaySetup's page is opened from here. */}
          <span className="x2f-staff-hint">What staff earn for each case, and who is owed. Paid in XMR when they clock out.</span>
        </div>
        <p>
          {/* COPY-UNSIGNED */}
          <Link to="/settings/pay">Set staff pay</Link>
        </p>
      </section>
      {invalid.length > 0 && stored !== null ? (
        // not-a-refusal: an input check naming the fields to fix.
        <Notice tone="danger" data-part="settings-invalid">{`Check these: ${invalid.join('; ')}.`}</Notice>
      ) : null}
      {saved ? (
        <Notice tone="plain" data-part="settings-saved">
          Saved.
        </Notice>
      ) : null}
      <div>
        <Button variant="primary" disabled={busy || !ok || !changed} onClick={save}>
          Save settings
        </Button>
      </div>
      {/* Spec 6.6 "Settings": each section below loads and saves on its own (no board draws them). */}
      <AutoAssignSection />
      <MinTradeSection />
      <StarterLimitsSection />
      <FeeOwedRatesSection />
      <LinksSection />
      <FeeSweepSection />
      {step !== null ? (
        <KeyTapDialog
          intent={step.intent}
          title={step.title}
          body={step.body}
          onDone={(tapId) => {
            const s = step;
            setStep(null);
            void s.run(tapId);
          }}
          onCancel={() => {
            setStep(null);
            setBusy(false);
          }}
        />
      ) : null}
      {refusal !== null ? <CantDoThat body={refusal.text} from={refusal.code} onClose={() => setRefusal(null)} /> : null}
    </section>
  );
}
