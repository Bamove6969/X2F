import { useEffect, useId, useState } from 'react';
import { Link } from 'react-router';
import { paySettings as fetchPay, putPaySettings, type PaySettings } from '../api.js';
import { faultText, refusalOf, type StaffRefusal } from '../refusals.js';
import { FaultLine } from '../ui/FaultLine.js';
import { Button, CantDoThat, Notice } from '../ui/kit.js';
import { KeyTapDialog } from '../ui/KeyTapDialog.js';
import { PageTitle } from '../ui/StaffShell.js';
import { StaffPaySection, centsText } from './settings/StaffPaySection.js';
import '../ui/staff.css';

/**
 * Staff pay setup (board StaffPaySetup, docs/design-12nov/backlog.md section 4; D-041..D-045, Plan 4
 * Task 33; perm settings.write: the owner). Opened from Settings ("Staff pay") at /settings/pay; the
 * rail keeps Settings selected.
 *
 * Pay rates: the board draws four fields (per case for each role, the large-trade threshold and the
 * senior's large-trade share) and its question for the lead says it follows the API. The API has
 * since grown the owner's 26 Nov 2026 share of the 1% fee (PR #23): a share per role, a flat amount
 * per role and the per-case amounts as a minimum. So all eight of `PUT /staff/v1/pay/settings` are
 * here in the board's layout (mono field, unit in body text beside it), and Save is the board's one
 * security-key tap, "Tap key and save" (intent `pay-settings` with all eight values after the
 * change; nothing changed, no tap). The board's caution box ("No pay rates yet") shows while a paid
 * role has nothing set at all (no share, flat amount or minimum), as then its cases pay nothing.
 * The board's worked example ("10% of the fee on a $4,000 trade is $4.00") follows each share field
 * as typed.
 *
 * Who is owed: `StaffPaySection` (`GET /staff/v1/pay/staff`, earnings.read), with each person's own
 * share of the fee (tap `staff-pay`). The board's On shift / Off shift status is not in the API, so
 * the list keeps Active / Switched off. "Fee wallet and payroll settings" goes back to Settings.
 *
 * Words: board StaffPaySetup where it gives them; the rest is draft copy. COPY-UNSIGNED (all of C
 * and FIELDS)
 */

type PayField = keyof PaySettings;
type Kind = 'cents' | 'bp' | 'usd';

// COPY-UNSIGNED
const C = {
  title: 'Staff pay',
  lead: 'What staff earn for each case. Paid in XMR when they clock out.',
  rates: 'Pay rates',
  ratesLead: "Shares are of X2F's 1% fee on each case's trade. Dollar amounts are paid as XMR at the price when they clock out.",
  unsetTitle: 'No pay rates yet',
  // not-a-refusal: a caution that the owner has not set the rates yet; it stops nobody.
  unsetBody: "Staff can't be paid for their cases until you set these.",
  notSet: 'Not set',
  example: (pct: string, trade: string, earns: string) => `Example: ${pct} of the fee on a ${trade} trade is ${earns}.`,
  save: 'Tap key and save',
  saveHint: 'New rates count from the next case completed. Every change is in the activity log.',
  tapTitle: 'Change staff pay',
  tapBody: 'Tap your security key to save the new pay rates.',
  // not-a-refusal: an input check naming the fields to fix.
  invalid: (names: string) => `Check these: ${names}.`,
  saved: 'Saved. New rates count from the next case completed.',
  saveFault: 'The pay rates were not saved. Try again.',
  loadFault: 'X2F could not load staff pay just now. Reload to try again.',
  back: 'Fee wallet and payroll settings',
} as const;

/** The API's bounds (apps/api/src/staff/pay.ts PAY_BOUNDS), each field typed in dollars, a percent or whole dollars. COPY-UNSIGNED */
export const FIELDS: ReadonlyArray<{ field: PayField; label: string; unit: string; help: string; kind: Kind; min: number; max: number }> = [
  { field: 'modFeeBp', label: 'Moderator, share of the fee', unit: '% of the 1% X2F fee', help: "Of X2F's 1% fee on each trade whose dispute they rule. You can set a different share for one person below.", kind: 'bp', min: 0, max: 10_000 },
  { field: 'seniorFeeBp', label: 'Senior moderator, share of the fee', unit: '% of the 1% X2F fee', help: "Of X2F's 1% fee on each trade whose dispute or appeal they rule. You can set a different share for one person below.", kind: 'bp', min: 0, max: 10_000 },
  { field: 'modFlatUsdCents', label: 'Moderator, flat amount per case', unit: 'USD in XMR', help: 'Paid for each dispute they rule, on top of the share. Leave it empty for none.', kind: 'cents', min: 0, max: 10_000_000 },
  { field: 'seniorFlatUsdCents', label: 'Senior moderator, flat amount per case', unit: 'USD in XMR', help: 'Paid for each dispute or appeal they rule, on top of the share. Leave it empty for none.', kind: 'cents', min: 0, max: 10_000_000 },
  { field: 'modDisputeUsdCents', label: 'Moderator, per case (minimum)', unit: 'USD in XMR', help: 'The least a case they rule pays, whatever the share and flat amount come to (a full refund means X2F takes no fee). A ruling overturned on appeal is taken back from future pay, and can leave them owing X2F.', kind: 'cents', min: 0, max: 10_000_000 },
  { field: 'seniorDisputeUsdCents', label: 'Senior moderator, per case (minimum)', unit: 'USD in XMR', help: 'The least a case or appeal they rule pays, whatever the share and flat amount come to. A ruling overturned on appeal is taken back from future pay, and can leave them owing X2F.', kind: 'cents', min: 0, max: 10_000_000 },
  { field: 'largeTradeThresholdUsd', label: 'Large trade from', unit: 'USD', help: "The trade's value when the dispute opened.", kind: 'usd', min: 1, max: 10_000_000 },
  { field: 'seniorLargeTradeBp', label: "Senior moderator's share of a large trade's fee", unit: '% of the 1% X2F fee', help: 'For the senior moderator who decided or co-approved it.', kind: 'bp', min: 0, max: 10_000 },
];

/** A pay field as typed, in the API's unit: '' is not set (null); undefined when it cannot be read. */
export function payOf(s: string, kind: Kind): number | null | undefined {
  const t = s.replace(/,/g, '').trim();
  if (t === '') return null;
  if (kind === 'usd') return /^\d+$/.test(t) ? Number(t) : undefined;
  const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(t);
  if (!m) return undefined;
  return Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0'));
}

/** The API's value as the field shows it ("25.00" dollars, "2.5" percent, "5000"); '' when not set. */
export function payText(v: number | null, kind: Kind): string {
  if (v === null) return '';
  if (kind === 'usd') return String(v);
  if (kind === 'cents') return (v / 100).toFixed(2);
  return String(v / 100);
}

/** True while a paid role has no share, flat amount or minimum: its cases would pay nothing. */
export function ratesUnset(p: PaySettings): boolean {
  const none = (...v: (number | null)[]) => v.every((x) => x === null);
  return none(p.modFeeBp, p.modFlatUsdCents, p.modDisputeUsdCents) || none(p.seniorFeeBp, p.seniorFlatUsdCents, p.seniorDisputeUsdCents);
}

/** The board's worked example: what `bp` of X2F's 1% fee is on a `tradeUsd` trade ("$4.00"). */
export function shareExample(bp: number, tradeUsd: number): string {
  // usd * 100 cents * 1% * bp / 10000 = usd * bp / 10000 cents, rounded down as the accrual rounds.
  const cents = (BigInt(tradeUsd) * BigInt(bp)) / 10_000n;
  return C.example(`${String(bp / 100)}%`, `$${tradeUsd.toLocaleString('en-US')}`, centsText(cents.toString()));
}

/** The trade the example under a share field is worked on: $1,000, or the large-trade threshold for the large-trade share. */
const EXAMPLE_TRADE_USD = 1000;

const EMPTY: Record<PayField, string> = { modDisputeUsdCents: '', seniorDisputeUsdCents: '', seniorLargeTradeBp: '', largeTradeThresholdUsd: '', modFeeBp: '', seniorFeeBp: '', modFlatUsdCents: '', seniorFlatUsdCents: '' };

export function StaffPaySetup() {
  const [pay, setPay] = useState<PaySettings | null>(null);
  const [draft, setDraft] = useState<Record<PayField, string>>(EMPTY);
  const [fault, setFault] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<{ code: StaffRefusal; text: string } | null>(null);
  const [saved, setSaved] = useState(false);
  const [tapping, setTapping] = useState(false);
  /** The PUT is in flight: Save stays disabled until it answers (no double submit). */
  const [busy, setBusy] = useState(false);
  const ids = useId();

  const show = (p: PaySettings) => {
    setPay(p);
    setDraft(Object.fromEntries(FIELDS.map((f) => [f.field, payText(p[f.field], f.kind)])) as Record<PayField, string>);
  };
  useEffect(() => {
    fetchPay().then(show, (e: unknown) => setFault(faultText(e, C.loadFault)));
  }, []);

  const invalid: string[] = [];
  const next = {} as PaySettings;
  for (const f of FIELDS) {
    const v = payOf(draft[f.field], f.kind);
    if (v === undefined || (v !== null && (v < f.min || v > f.max))) invalid.push(f.label);
    else next[f.field] = v;
  }
  const ok = invalid.length === 0 && pay !== null;
  const changed = ok && FIELDS.some((f) => next[f.field] !== pay[f.field]);

  const save = async (tapId: string) => {
    setTapping(false);
    setBusy(true);
    try {
      show(await putPaySettings(next, tapId));
      setSaved(true);
    } catch (e) {
      const r = refusalOf(e);
      if (r !== null) setRefusal(r);
      else setFault(faultText(e, C.saveFault));
    } finally {
      setBusy(false);
    }
  };

  const example = (f: (typeof FIELDS)[number]): string | null => {
    if (f.kind !== 'bp') return null;
    const bp = next[f.field];
    if (invalid.includes(f.label) || bp === null || bp === undefined) return null;
    const trade = f.field === 'seniorLargeTradeBp' ? next.largeTradeThresholdUsd : EXAMPLE_TRADE_USD;
    return trade === null || trade === undefined ? null : shareExample(bp, trade);
  };

  return (
    <section data-screen="staff-pay-setup" className="x2f-staff-narrow x2f-stack">
      <PageTitle title={C.title}>
        <p className="x2f-staff-page__lead">{C.lead}</p>
      </PageTitle>
      {fault !== null ? (
        <Notice tone="danger" data-part="pay-setup-fault">
          <FaultLine text={fault} />
        </Notice>
      ) : null}
      {pay !== null ? (
        <section aria-label={C.rates} className="x2f-staff-card x2f-stack" data-part="pay-rates">
          <div className="x2f-stack">
            <h2 className="x2f-h2">{C.rates}</h2>
            <span className="x2f-staff-hint">{C.ratesLead}</span>
          </div>
          {ratesUnset(pay) ? (
            <Notice tone="caution" title={C.unsetTitle} live="off" data-part="rates-unset">
              {C.unsetBody}
            </Notice>
          ) : null}
          {FIELDS.map((f) => {
            const ex = example(f);
            return (
              <div key={f.field} className="x2f-staff-setting" data-field={f.field}>
                <label htmlFor={`${ids}-${f.field}`} className="x2f-staff-setting__label">
                  {f.label}
                </label>
                <span className="x2f-staff-setting__value">
                  <input
                    id={`${ids}-${f.field}`}
                    type="text"
                    inputMode="decimal"
                    spellCheck={false}
                    autoComplete="off"
                    className="x2f-input x2f-staff-number"
                    value={draft[f.field]}
                    placeholder={C.notSet}
                    aria-invalid={invalid.includes(f.label) ? true : undefined}
                    onChange={(e) => {
                      const v = e.target.value;
                      setSaved(false);
                      setDraft((d) => ({ ...d, [f.field]: v }));
                    }}
                  />
                  <span className="x2f-staff-hint">{f.unit}</span>
                </span>
                <span className="x2f-staff-hint">{f.help}</span>
                {ex !== null ? <span className="x2f-staff-hint" data-part="share-example">{ex}</span> : null}
              </div>
            );
          })}
          {invalid.length > 0 ? (
            <Notice tone="danger" data-part="pay-setup-invalid">{C.invalid(invalid.join('; '))}</Notice>
          ) : null}
          {saved ? (
            <Notice tone="plain" data-part="pay-setup-saved">
              {C.saved}
            </Notice>
          ) : null}
          <div className="x2f-stack">
            <div>
              <Button variant="primary" data-part="pay-setup-save" disabled={!ok || !changed || tapping || busy} onClick={() => setTapping(true)}>
                {C.save}
              </Button>
            </div>
            <span className="x2f-staff-hint">{C.saveHint}</span>
          </div>
        </section>
      ) : null}
      <StaffPaySection />
      <p>
        <Link to="/settings" data-part="pay-setup-back">
          {C.back}
        </Link>
      </p>
      {tapping && ok ? (
        <KeyTapDialog
          intent={{ kind: 'pay-settings', ...next }}
          title={C.tapTitle}
          body={C.tapBody}
          onDone={(tapId) => void save(tapId)}
          onCancel={() => setTapping(false)}
        />
      ) : null}
      {refusal !== null ? <CantDoThat body={refusal.text} from={refusal.code} onClose={() => setRefusal(null)} /> : null}
    </section>
  );
}
