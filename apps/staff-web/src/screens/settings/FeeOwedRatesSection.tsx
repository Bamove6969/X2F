import { FEE_OWED_RATE_BOUNDS, FEE_OWED_RATE_FIELDS, feeOwedRateInBounds, type FeeOwedRateField, type FeeOwedRateSettings, type KeyTapIntent } from '@x2f/staff';
import { useEffect, useState } from 'react';
import { feeOwedRates, putFeeOwedRates, type FeeOwedRatesView } from '../../api.js';
import { faultText, type StaffRefusal } from '../../refusals.js';
import { CantDoThat } from '../../ui/kit.js';
import { KeyTapDialog } from '../../ui/KeyTapDialog.js';
import { failureOf, SectionFoot, SettingField, SettingsCard } from './sectionKit.js';

/**
 * Owner (Jess, 2 Dec 2026; docs/lien-recovery.md "Owed fees"): how much of each later trade goes to
 * a fee a trader still owes after a dispute, until it is paid (`GET`/`PUT /staff/v1/fee-owed-rates`).
 * The rates are typed as percentages (up to two decimals, stored in basis points) and the step in
 * whole days. Every number is saved together with a `fee-owed-rates` tap of all of them
 * (apps/api/src/staff/feeOwedRates.ts), and each change is logged. The bounds are `@x2f/staff`'s,
 * the same the API checks. A change applies to trades taken after it. Words: COPY-UNSIGNED (all of C).
 */
const C = {
  title: 'Fees owed from disputes',
  lead: 'A trader who still owes the 1% fee after a dispute pays part of each later trade until it is paid. Trades already taken keep the share they were taken at. Every change is recorded in the activity log.',
  fields: {
    firstRateBps: { label: 'Share at first', unit: '% of each trade', help: 'The share of each trade that goes to the fee owed, while the debt is new.' },
    laterRateBps: { label: 'Share later', unit: '% of each trade', help: 'The share once the debt is older than the days below, until it is paid.' },
    stepDays: { label: 'Later share from', unit: 'days after the debt', help: 'How many days after the dispute the later share starts.' },
  } satisfies Record<FeeOwedRateField, { label: string; unit: string; help: string }>,
  rateBounds: (label: string) => `${label} (a percentage from 0.01 to 100)`,
  dayBounds: (label: string, lo: number, hi: number) => `${label} (a whole number from ${lo.toLocaleString('en-US')} to ${hi.toLocaleString('en-US')})`,
  save: 'Save fee owed shares',
  tapTitle: 'Change the fee owed shares',
  tapBody: 'These decide how much of a trader\'s later trades goes to a fee they owe. Tap your security key to save them.',
  loadFault: 'X2F could not load the fee owed shares just now. Reload to try again.',
  saveFault: 'The fee owed shares were not saved. Try again.',
} as const;

const isRate = (f: FeeOwedRateField): boolean => f !== 'stepDays';

/** Basis points as a percentage for the field ("5000" reads "50", "1" reads "0.01"). */
function shown(f: FeeOwedRateField, v: number): string {
  if (!isRate(f)) return String(v);
  const whole = Math.floor(v / 100);
  const cents = v % 100;
  return cents === 0 ? String(whole) : `${whole}.${String(cents).padStart(2, '0').replace(/0$/, '')}`;
}

/** The typed value in the stored unit (a percentage to basis points), or null when it is not one. */
function valueOf(f: FeeOwedRateField, s: string): number | null {
  const t = s.replace(/,/g, '').replace(/%$/, '').trim();
  if (!isRate(f)) return /^\d{1,6}$/.test(t) ? Number(t) : null;
  const m = /^(\d{1,3})(?:\.(\d{1,2}))?$/.exec(t);
  if (m === null) return null;
  return Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0'));
}

const empty = (): Record<FeeOwedRateField, string> => Object.fromEntries(FEE_OWED_RATE_FIELDS.map((f) => [f, ''])) as Record<FeeOwedRateField, string>;

export function FeeOwedRatesSection() {
  const [stored, setStored] = useState<FeeOwedRatesView | null>(null);
  const [draft, setDraft] = useState<Record<FeeOwedRateField, string>>(empty);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [fault, setFault] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<{ code: StaffRefusal; text: string } | null>(null);
  const [tap, setTap] = useState<FeeOwedRateSettings | null>(null);

  const show = (v: FeeOwedRatesView) => {
    setStored(v);
    setDraft(Object.fromEntries(FEE_OWED_RATE_FIELDS.map((f) => [f, shown(f, v[f])])) as Record<FeeOwedRateField, string>);
  };
  useEffect(() => {
    feeOwedRates().then(show, (e: unknown) => setFault(faultText(e, C.loadFault)));
  }, []);

  const problems: string[] = [];
  const next = {} as FeeOwedRateSettings;
  for (const f of FEE_OWED_RATE_FIELDS) {
    const v = valueOf(f, draft[f]);
    const [lo, hi] = FEE_OWED_RATE_BOUNDS[f];
    if (v === null || !feeOwedRateInBounds(f, v)) problems.push(isRate(f) ? C.rateBounds(C.fields[f].label) : C.dayBounds(C.fields[f].label, lo, hi));
    else next[f] = v;
  }
  const changed = stored !== null && FEE_OWED_RATE_FIELDS.some((f) => next[f] !== stored[f]);
  const canSave = stored !== null && problems.length === 0 && changed;

  const save = async (s: FeeOwedRateSettings, tapId: string) => {
    try {
      show(await putFeeOwedRates(s, tapId));
      setSaved(true);
    } catch (e) {
      const f = failureOf(e, C.saveFault);
      if ('refusal' in f) setRefusal(f.refusal);
      else setFault(f.fault);
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsCard label={C.title} lead={C.lead} part="fee-owed-rates">
      {FEE_OWED_RATE_FIELDS.map((f) => (
        <SettingField
          key={f}
          label={C.fields[f].label}
          unit={C.fields[f].unit}
          help={C.fields[f].help}
          value={draft[f]}
          onChange={(v) => {
            setSaved(false);
            setDraft((d) => ({ ...d, [f]: v }));
          }}
        />
      ))}
      <SectionFoot
        part="fee-owed-rates"
        problems={stored === null ? [] : problems}
        fault={fault}
        saved={saved}
        updatedAt={stored?.updatedAt ?? null}
        saveLabel={C.save}
        canSave={canSave}
        busy={busy}
        onSave={() => {
          if (!canSave) return;
          setBusy(true);
          setFault(null);
          setSaved(false);
          setTap({ ...next });
        }}
      />
      {tap !== null ? (
        <KeyTapDialog
          intent={{ kind: 'fee-owed-rates', ...tap } as KeyTapIntent}
          title={C.tapTitle}
          body={C.tapBody}
          onDone={(tapId) => {
            const s = tap;
            setTap(null);
            void save(s, tapId);
          }}
          onCancel={() => {
            setTap(null);
            setBusy(false);
          }}
        />
      ) : null}
      {refusal !== null ? <CantDoThat body={refusal.text} from={refusal.code} onClose={() => setRefusal(null)} /> : null}
    </SettingsCard>
  );
}
