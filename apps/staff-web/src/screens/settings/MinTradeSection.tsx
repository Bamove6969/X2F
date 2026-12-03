import { MIN_TRADE_HIGHEST_ATOMIC, MIN_TRADE_LOWEST_ATOMIC, formatXmrExact } from '@x2f/trade';
import { useEffect, useState } from 'react';
import { putMinTrade, settings as fetchSettings, type MinTradeSettings } from '../../api.js';
import { faultText, type StaffRefusal } from '../../refusals.js';
import { CantDoThat } from '../../ui/kit.js';
import { failureOf, SectionFoot, SettingField, SettingsCard } from './sectionKit.js';

/**
 * Owner decision (Jess, 2 Dec 2026): a minimum trade size, the owner's to set because the number is
 * still to be decided. Each half of the 1% fee pays its share of the Monero network fee, so a trade
 * under about 0.004 XMR can never be released or paid out on a buyer-wins ruling. `PUT
 * /staff/v1/settings { minTradeAtomic }` (atomic units, 1 to 10^12, apps/api/src/staff/settings.ts);
 * no tap, since it binds no ruling. The API logs each change with its old and new value, and refuses
 * offers and trades below it (apps/api/src/trades/minTrade.ts). No board draws it (DESIGNER-REVIEW).
 * Words: COPY-UNSIGNED (all of C).
 */
const C = {
  title: 'Minimum trade size',
  // not-a-refusal: the setting's explanation for the owner, who sets the rule
  lead: "The smallest trade X2F takes. Each half of the 1% fee pays its share of the Monero network fee, so a smaller trade could not be released or paid out if a dispute goes to the buyer. Offers that start below it can't be posted or turned on, and trades below it can't start. Existing offers are not changed.",
  amount: {
    label: 'Smallest trade',
    unit: 'XMR',
    help: 'For example 0.004 (about 67 network fees on mainnet). From 0.000000000001 to 1 XMR, up to 12 decimals.',
    problem: 'Smallest trade (an XMR amount from 0.000000000001 to 1, up to 12 decimals)',
  },
  save: 'Save minimum trade size',
  loadFault: 'X2F could not load the minimum trade size just now. Reload to try again.',
  saveFault: 'The minimum trade size was not saved. Try again.',
} as const;

/** XMR as typed ("0.004") to atomic units as a decimal string; null when it is not an allowed amount (the API's bounds). */
export function minTradeAtomicOf(typed: string): string | null {
  const t = typed.replace(/,/g, '').trim();
  const m = /^(\d{1,13})(?:\.(\d{1,12}))?$/.exec(t);
  if (!m) return null;
  const v = BigInt(m[1]!) * 1_000_000_000_000n + BigInt((m[2] ?? '').padEnd(12, '0'));
  return v >= MIN_TRADE_LOWEST_ATOMIC && v <= MIN_TRADE_HIGHEST_ATOMIC ? v.toString() : null;
}

/** Atomic units as the box shows them: "0.004", "1". */
export const minTradeText = (atomic: string): string => formatXmrExact(BigInt(atomic)).replace(/\.?0+$/, '');

export function MinTradeSection() {
  const [stored, setStored] = useState<string | null>(null);
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [fault, setFault] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<{ code: StaffRefusal; text: string } | null>(null);

  const show = (s: MinTradeSettings) => {
    setStored(s.minTradeAtomic);
    setTyped(minTradeText(s.minTradeAtomic));
  };
  useEffect(() => {
    fetchSettings().then(
      (s) => {
        if (typeof s.minTradeAtomic === 'string' && /^\d+$/.test(s.minTradeAtomic)) show({ minTradeAtomic: s.minTradeAtomic });
        else setFault(C.loadFault);
      },
      (e: unknown) => setFault(faultText(e, C.loadFault)),
    );
  }, []);

  const atomic = minTradeAtomicOf(typed);
  const problems = atomic === null ? [C.amount.problem] : [];
  const canSave = stored !== null && atomic !== null && atomic !== stored;

  const save = async () => {
    if (!canSave) return;
    setBusy(true);
    setFault(null);
    setSaved(false);
    try {
      show(await putMinTrade({ minTradeAtomic: atomic }));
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
    <SettingsCard label={C.title} lead={C.lead} part="min-trade">
      <SettingField
        label={C.amount.label}
        unit={C.amount.unit}
        help={C.amount.help}
        value={typed}
        invalid={stored !== null && atomic === null}
        onChange={(v) => {
          setSaved(false);
          setTyped(v);
        }}
      />
      <SectionFoot part="min-trade" problems={stored === null ? [] : problems} fault={fault} saved={saved} saveLabel={C.save} canSave={canSave} busy={busy} onSave={() => void save()} />
      {refusal !== null ? <CantDoThat body={refusal.text} from={refusal.code} onClose={() => setRefusal(null)} /> : null}
    </SettingsCard>
  );
}
