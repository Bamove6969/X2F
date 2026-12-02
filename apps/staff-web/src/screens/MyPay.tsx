import { useEffect, useId, useState } from 'react';
import { addPayoutAddress, codeOf, myPay, removePayoutAddress, type MyPay as MyPayView, type MyPayItem, type MyPayout, type MyPayRate, type MyShift, type PayoutAddress } from '../api.js';
import { faultText } from '../refusals.js';
import { usdText, xmrText } from '../ui/ClockOut.js';
import { FaultLine } from '../ui/FaultLine.js';
import { KeyTapDialog } from '../ui/KeyTapDialog.js';
import { Button, Notice, Sheet } from '../ui/kit.js';
import { PageTitle, useClockOut } from '../ui/StaffShell.js';
import { Table, type Column } from '../ui/Table.js';
import '../ui/staff.css';

/**
 * My pay (board StaffMyPay, docs/design-12nov/backlog.md section 4; D-041, D-045, Plan 4 Task 33):
 * one's own pay as `GET /staff/v1/pay` (perm self) answers it. The tiles "Not paid yet" and "Paid
 * in <month>", the unpaid items (a clawback in danger, with its minus), the last 50 payouts with
 * their status, the last 50 shifts and how each ended, and the payout addresses (up to 5) with
 * Remove (`DELETE /staff/v1/pay/addresses/:id`) and Add an address.
 *
 * Lead calls on the board's questions (12 Nov): adding an address is the security-key tap the API
 * already requires (`payout-address`, KeyTapDialog); no passkey path is invented, so the words say
 * "security key" where the board drew "passkey or security key". The board's "Your rate" tile shows
 * the page's `rate` (one's own rate only, `myPayRate` in apps/api/src/staff/pay.ts): since owner
 * 26 Nov 2026 pay is a share of X2F's 1% fee, so the figure is that share when set, with any flat
 * amount and the minimum per case on its note; with no share it is the dollars a case pays, in the
 * board's words. A role with no dispute pay (null) or an older API (absent) shows no rate tile.
 *
 * Words: board StaffMyPay where it gives them; the rest is draft copy. COPY-UNSIGNED (all of C)
 */
// COPY-UNSIGNED
const C = {
  title: 'My pay',
  lead: "You're paid in XMR when you clock out. Closing the app doesn't clock you out.",
  tiles: 'Your pay',
  unpaidTile: 'Not paid yet',
  cases: (n: number) => `${n} ${n === 1 ? 'case' : 'cases'}`,
  lessTaken: (n: number) => `, less ${n} taken back`,
  paidIn: (month: string) => `Paid in ${month}`,
  rateTile: 'Your rate',
  rateNotSet: 'Not set',
  rateNotSetNote: "The owner hasn't set your rate yet.",
  rateShare: (plus: string) => `of X2F's 1% fee on each case you rule${plus}`,
  ratePlus: (usd: string) => `, plus ${usd}`,
  rateMin: (usd: string) => `At least ${usd} a case.`,
  ratePerCase: 'in XMR for each case you complete',
  rateLarge: (pct: string, usd: string) => `Plus ${pct} of the fee on trades from ${usd}.`,
  xmrAbout: (usd: string) => `XMR, about ${usd}`,
  unpaidTitle: 'Not paid yet',
  unpaidLead: "Everything since your last paid clock-out. It's all paid at your next one.",
  clockOut: 'Clock out',
  unpaidCols: { code: 'Case', what: 'What', when: 'When', amount: 'Amount' },
  kinds: {
    dispute: 'Dispute completed',
    'fee-share': 'Share of the fee',
    'large-trade': "Share of a large trade's fee",
    clawback: 'Taken back: your ruling was overturned on appeal',
  } as Record<string, string>,
  clawbackNote: "A ruling overturned on appeal earns nothing, so its pay comes off here. If you leave first, it's recorded as owed.",
  unpaidEmpty: 'Nothing yet since your last paid clock-out.',
  payoutsTitle: 'Payouts',
  payoutsLead: 'The last 50.',
  payoutCols: { when: 'When', amount: 'Amount', to: 'To', status: 'Status' },
  status: { 'waiting-send': 'Waiting to send', sent: 'Sent', failed: 'Not sent' } as Record<string, string>,
  removedAddress: 'A removed address',
  payoutsEmpty: 'No payouts yet.',
  shiftsTitle: 'Shifts',
  shiftsLead: 'You clock in when you log in.',
  shiftCols: { start: 'Started', end: 'Ended', how: 'How' },
  stillOn: 'Still on shift',
  now: 'Now',
  // A clock-out that made a payout (the payout is stamped with the shift's end); one that paid nothing (nothing due, owed, no price) is plain.
  paidClockOut: 'Clocked out, paid',
  how: {
    'clock-out': 'Clocked out',
    ended: 'Logged out, not paid',
    'auto-logout': "Logged out automatically. Not a clock-out: that pay waited.",
  } as Record<string, string>,
  shiftsEmpty: 'No shifts yet.',
  addressesTitle: 'Payout addresses',
  addressesLead: 'Up to 5. Your pay only goes to one of these.',
  added: (date: string) => `Added ${date}`,
  usedLast: ' · Used last time',
  remove: 'Remove',
  confirmRemove: 'Remove this address?',
  confirmYes: 'Yes, remove',
  confirmNo: 'Keep it',
  addAddress: 'Add an address',
  addNeeds: 'Adding one needs your security key or passkey.',
  addressesEmpty: 'No payout addresses yet. Add one to be paid.',
  addTitle: 'Add a payout address',
  addLead: "Paste a Monero address you own. Your pay only ever goes to addresses you've approved.",
  addField: 'Monero address',
  approveLine: (short: string) => `Approve ${short} with your security key or passkey.`,
  approve: 'Approve and add',
  back: 'Back',
  tapBody: (short: string) => `Tap your security key or passkey to approve ${short} for your pay.`,
  // not-a-refusal: input checks on a typed address, shown beside the field.
  addressInvalid: 'That is not a Monero address X2F can pay. Check it and try again.',
  addressExists: 'That address is already one of yours.',
  addFault: 'The address was not added. Try again.',
  removeFault: 'The address was not removed. Try again.',
  loadFault: 'X2F could not load your pay just now. Reload to try again.',
} as const;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{95}$/;

/** "12 Nov, 10:41 UTC", as the board words a time (UTC). */
export function dayTime(iso: string): string {
  const d = new Date(iso);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}, ${d.toISOString().slice(11, 16)} UTC`;
}
/** "28 Oct 2026" (UTC). */
export function dayMonthYear(iso: string): string {
  const d = new Date(iso);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}
/** An address shortened 4…4, as the board shows it in mono. */
export const short4 = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;
/** An address shortened 6…6, as the add sheet's approve line shows it. */
const short6 = (a: string) => `${a.slice(0, 6)}…${a.slice(-6)}`;
/** The board's minus sign (U+2212) for a debt, in place of the hyphen. */
const minus = (s: string) => s.replace(/^-/, '−');

/** One item's amount: its dollar part, else its XMR part. */
export function itemAmount(i: MyPayItem): string {
  if (i.usdCents !== null) return minus(usdText(i.usdCents));
  if (i.atomic !== null) return minus(xmrText(i.atomic));
  return '—';
}

/** The "Not paid yet" tile: the dollar part (and any XMR part), and "3 cases, less 1 taken back". */
export function unpaidTile(p: MyPayView): { amount: string; note: string } {
  const usd = BigInt(p.unpaid.usdCents);
  const atomic = BigInt(p.unpaid.atomic);
  const parts = [...(usd !== 0n || atomic === 0n ? [minus(usdText(p.unpaid.usdCents))] : []), ...(atomic !== 0n ? [minus(xmrText(p.unpaid.atomic))] : [])];
  // A case is one dispute round's code+seq, however many items (dispute pay, fee share) it earned.
  const distinct = (kind: string) => new Set(p.unpaid.items.filter((i) => i.kind === kind).map((i) => `${i.code ?? ''}#${i.seq ?? ''}`)).size;
  const cases = distinct('dispute');
  const taken = distinct('clawback');
  return { amount: parts.join(' + '), note: `${C.cases(cases)}${taken > 0 ? C.lessTaken(taken) : ''}` };
}

/** "Paid in <month>": the payouts sent in `now`'s UTC month, in XMR, and the dollar part they were worked out from. */
export function paidThisMonth(payouts: readonly MyPayout[], now: Date): { month: string; atomic: string; usdCents: string } {
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth();
  let atomic = 0n;
  let usd = 0n;
  for (const p of payouts) {
    const at = new Date(p.at);
    if (p.status !== 'sent' || at.getUTCFullYear() !== y || at.getUTCMonth() !== m) continue;
    atomic += BigInt(p.amountAtomic);
    usd += BigInt(p.usdCents);
  }
  return { month: MONTH_NAMES[m]!, atomic: atomic.toString(), usdCents: usd.toString() };
}

/** The Shifts table's How: a clock-out that made a payout (stamped with the shift's end) reads "Clocked out, paid". */
export function shiftHow(s: MyShift, paidAt: ReadonlySet<number>): string {
  if (s.ended === null) return C.now;
  if (s.ended === 'clock-out' && s.endedAt !== null && paidAt.has(Date.parse(s.endedAt))) return C.paidClockOut;
  return C.how[s.ended] ?? s.ended;
}

/** Basis points as a percent ("40%", "12.5%"). */
const pctText = (bp: number) => `${String(bp / 100)}%`;
/** Whole US cents as dollars ("$4.00"). */
const centsUsd = (cents: number) => usdText(String(cents));

/**
 * The "Your rate" tile: the share of the fee when set (its note adds the flat amount, then the
 * minimum per case on a line of its own), else what a case pays in dollars (the flat amount, or the
 * minimum when that is more, as the accrual pays it), else "Not set". A senior's large-trade share
 * is one more line. Null with no rate to show.
 */
export function rateTile(r: MyPayRate | null | undefined): { figure: string; note: string; more: string[] } | null {
  if (r === null || r === undefined) return null;
  const more: string[] = [];
  let figure: string;
  let note: string;
  if (r.feeBp !== null) {
    figure = pctText(r.feeBp);
    note = C.rateShare(r.flatUsdCents !== null && r.flatUsdCents > 0 ? C.ratePlus(centsUsd(r.flatUsdCents)) : '');
    if (r.minUsdCents !== null && r.minUsdCents > 0) more.push(C.rateMin(centsUsd(r.minUsdCents)));
  } else if (r.flatUsdCents !== null || r.minUsdCents !== null) {
    figure = centsUsd(Math.max(r.flatUsdCents ?? 0, r.minUsdCents ?? 0));
    note = C.ratePerCase;
  } else {
    figure = C.rateNotSet;
    note = C.rateNotSetNote;
  }
  if (r.largeTradeBp !== null && r.largeTradeBp > 0 && r.largeTradeThresholdUsd !== null) more.push(C.rateLarge(pctText(r.largeTradeBp), `$${r.largeTradeThresholdUsd.toLocaleString('en-US')}`));
  return { figure, note, more };
}

/** The XMR without its unit, for the tile's big figure ("0.144600"). */
const xmrFigure = (atomic: string) => xmrText(atomic).replace(/ XMR$/, '');

export function MyPay() {
  const [data, setData] = useState<MyPayView | null>(null);
  const [fault, setFault] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const openClockOut = useClockOut();

  const load = () =>
    myPay().then(
      (p) => {
        setData(p);
        setFault(null);
      },
      (e: unknown) => setFault(faultText(e, C.loadFault)),
    );
  useEffect(() => {
    void load();
  }, []);

  const remove = async (a: PayoutAddress) => {
    setConfirming(null);
    setBusy(a.id);
    try {
      await removePayoutAddress(a.id);
      await load();
    } catch (e) {
      // Already gone (another tab removed it): show the list as it now is.
      if (codeOf(e) === 'address-unknown') await load();
      else setFault(faultText(e, C.removeFault));
    } finally {
      setBusy(null);
    }
  };

  const tile = data ? unpaidTile(data) : null;
  const paid = data ? paidThisMonth(data.payouts, new Date()) : null;
  const rate = rateTile(data?.rate);
  // The newest payout that was actually sent (payouts come newest first).
  const lastUsed = data?.payouts.find((p) => p.status === 'sent')?.addressId ?? null;
  const addressOf = new Map((data?.addresses ?? []).map((a) => [a.id, a.address]));
  const paidAt = new Set((data?.payouts ?? []).map((p) => Date.parse(p.at)));

  const unpaidColumns: readonly Column<MyPayItem>[] = [
    { title: C.unpaidCols.code, cell: (i) => i.code ?? '', mono: true },
    { title: C.unpaidCols.what, cell: (i) => <span data-kind={i.kind}>{C.kinds[i.kind] ?? i.kind}</span> },
    { title: C.unpaidCols.when, cell: (i) => dayTime(i.earnedAt), mono: true },
    {
      title: C.unpaidCols.amount,
      cell: (i) => (
        <span className="x2f-staff-count" data-tone={i.kind === 'clawback' ? 'danger' : undefined} data-part="item-amount">
          {itemAmount(i)}
        </span>
      ),
      mono: true,
    },
  ];
  const payoutColumns: readonly Column<MyPayout>[] = [
    { title: C.payoutCols.when, cell: (p) => dayTime(p.at), mono: true },
    { title: C.payoutCols.amount, cell: (p) => `${xmrText(p.amountAtomic)}${p.usdCents !== '0' && p.atomic === '0' ? ` (${usdText(p.usdCents)})` : ''}`, mono: true },
    { title: C.payoutCols.to, cell: (p) => (addressOf.has(p.addressId) ? short4(addressOf.get(p.addressId)!) : C.removedAddress), mono: true },
    {
      title: C.payoutCols.status,
      cell: (p) => (
        <span className="x2f-staff-status" data-status={p.status} data-part="payout-status">
          {C.status[p.status] ?? p.status}
        </span>
      ),
    },
  ];
  const shiftColumns: readonly Column<MyShift>[] = [
    { title: C.shiftCols.start, cell: (s) => dayTime(s.clockedInAt), mono: true },
    { title: C.shiftCols.end, cell: (s) => (s.endedAt === null ? C.stillOn : dayTime(s.endedAt)), mono: true },
    { title: C.shiftCols.how, cell: (s) => <span data-part="shift-how">{shiftHow(s, paidAt)}</span> },
  ];

  return (
    <div className="x2f-stack x2f-mypay" data-screen="my-pay">
      <PageTitle title={C.title}>
        <p className="x2f-staff-hint">{C.lead}</p>
      </PageTitle>
      {fault !== null ? (
        <Notice tone="danger" data-part="my-pay-fault">
          <FaultLine text={fault} />
        </Notice>
      ) : null}
      {data && tile && paid ? (
        <>
          <ul className="x2f-staff-earnings" aria-label={C.tiles} data-part="pay-tiles">
            <li className="x2f-staff-earn" data-part="tile-unpaid">
              <span className="x2f-staff-hint">{C.unpaidTile}</span>
              <span className="x2f-staff-earn__xmr">{tile.amount}</span>
              <span className="x2f-staff-hint">{tile.note}</span>
            </li>
            <li className="x2f-staff-earn" data-part="tile-paid">
              <span className="x2f-staff-hint">{C.paidIn(paid.month)}</span>
              <span className="x2f-staff-earn__xmr">{xmrFigure(paid.atomic)}</span>
              <span className="x2f-staff-hint">{paid.usdCents !== '0' ? C.xmrAbout(usdText(paid.usdCents)) : 'XMR'}</span>
            </li>
            {rate !== null ? (
              <li className="x2f-staff-earn" data-part="tile-rate">
                <span className="x2f-staff-hint">{C.rateTile}</span>
                <span className="x2f-staff-earn__xmr" data-part="rate-figure">{rate.figure}</span>
                <span className="x2f-staff-hint" data-part="rate-note">{rate.note}</span>
                {rate.more.map((line) => (
                  <span key={line} className="x2f-staff-hint" data-part="rate-more">{line}</span>
                ))}
              </li>
            ) : null}
          </ul>

          <section className="x2f-staff-card x2f-stack" aria-label={C.unpaidTitle} data-part="unpaid">
            <div className="x2f-mypay__head">
              <div className="x2f-stack">
                <h2 className="x2f-h2">{C.unpaidTitle}</h2>
                <p className="x2f-staff-hint">{C.unpaidLead}</p>
              </div>
              {openClockOut !== null ? (
                <Button variant="primary" data-part="my-pay-clock-out" onClick={openClockOut}>
                  {C.clockOut}
                </Button>
              ) : null}
            </div>
            <div className="x2f-staff-scroll">
              <Table label={C.unpaidTitle} columns={unpaidColumns} rows={data.unpaid.items} rowKey={(i) => `${i.kind}-${i.code}-${i.seq}-${i.earnedAt}`} empty={C.unpaidEmpty} />
            </div>
            {data.unpaid.items.some((i) => i.kind === 'clawback') ? <p className="x2f-staff-hint" data-part="clawback-note">{C.clawbackNote}</p> : null}
          </section>

          <section className="x2f-staff-card x2f-stack" aria-label={C.payoutsTitle} data-part="payouts">
            <h2 className="x2f-h2">{C.payoutsTitle}</h2>
            <p className="x2f-staff-hint">{C.payoutsLead}</p>
            <div className="x2f-staff-scroll">
              <Table label={C.payoutsTitle} columns={payoutColumns} rows={data.payouts} rowKey={(p) => p.id} empty={C.payoutsEmpty} />
            </div>
          </section>

          <section className="x2f-staff-card x2f-stack" aria-label={C.shiftsTitle} data-part="shifts">
            <h2 className="x2f-h2">{C.shiftsTitle}</h2>
            <p className="x2f-staff-hint">{C.shiftsLead}</p>
            <div className="x2f-staff-scroll">
              <Table label={C.shiftsTitle} columns={shiftColumns} rows={data.shifts} rowKey={(s) => `${s.clockedInAt}-${s.endedAt ?? ''}`} empty={C.shiftsEmpty} />
            </div>
          </section>

          <section className="x2f-staff-card x2f-stack" aria-label={C.addressesTitle} data-part="addresses">
            <h2 className="x2f-h2">{C.addressesTitle}</h2>
            <p className="x2f-staff-hint">{C.addressesLead}</p>
            {data.addresses.length === 0 ? <p data-part="addresses-empty">{C.addressesEmpty}</p> : null}
            <ul className="x2f-mypay__addresses">
              {[...data.addresses].reverse().map((a) => (
                <li key={a.id} className="x2f-mypay__address" data-part="address">
                  <span className="x2f-stack">
                    <span className="x2f-staff-mono" title={a.address}>
                      {short4(a.address)}
                    </span>
                    <span className="x2f-staff-hint">
                      {C.added(dayMonthYear(a.addedAt))}
                      {a.id === lastUsed ? C.usedLast : ''}
                    </span>
                  </span>
                  {confirming === a.id ? (
                    <span className="x2f-staff-actions" data-part="confirm-remove">
                      <span>{C.confirmRemove}</span>
                      <Button variant="secondary" disabled={busy !== null} aria-label={`${C.confirmYes} ${short4(a.address)}`} onClick={() => void remove(a)}>
                        {C.confirmYes}
                      </Button>
                      <Button variant="quiet" onClick={() => setConfirming(null)}>
                        {C.confirmNo}
                      </Button>
                    </span>
                  ) : (
                    <Button variant="quiet" disabled={busy !== null} aria-label={`${C.remove} ${short4(a.address)}`} onClick={() => setConfirming(a.id)}>
                      {C.remove}
                    </Button>
                  )}
                </li>
              ))}
            </ul>
            {data.addresses.length < 5 ? (
              <>
                <Button variant="secondary" data-part="add-address" onClick={() => setAdding(true)}>
                  {C.addAddress}
                </Button>
                <p className="x2f-staff-hint">{C.addNeeds}</p>
              </>
            ) : null}
          </section>
        </>
      ) : null}
      {adding ? (
        <AddAddress
          onCancel={() => setAdding(false)}
          onAdded={() => {
            setAdding(false);
            void load();
          }}
        />
      ) : null}
    </div>
  );
}

/**
 * The add sheet (board StaffMyPay, sheet tweak "add"): paste the address, then "Approve and add"
 * opens the one key-tap dialog, which shows the whole address the key signs (re-verify X1/X3).
 */
function AddAddress({ onCancel, onAdded }: { onCancel: () => void; onAdded: () => void }) {
  const fieldId = useId();
  const leadId = useId();
  const [typed, setTyped] = useState('');
  const [tapping, setTapping] = useState(false);
  const [fault, setFault] = useState<string | null>(null);
  const valid = ADDRESS.test(typed);

  const added = async (tapId: string) => {
    setTapping(false);
    try {
      await addPayoutAddress(typed, tapId);
      onAdded();
    } catch (e) {
      const c = codeOf(e);
      if (c === 'address-invalid') setFault(C.addressInvalid);
      else if (c === 'address-exists') setFault(C.addressExists);
      else setFault(faultText(e, C.addFault));
    }
  };

  if (tapping) {
    return (
      <KeyTapDialog
        intent={{ kind: 'payout-address', address: typed }}
        title={C.addTitle}
        body={C.tapBody(short6(typed))}
        onDone={(tapId) => void added(tapId)}
        onCancel={() => setTapping(false)}
      />
    );
  }
  return (
    <Sheet open title={C.addTitle} describedBy={leadId} wide="dialog" onClose={onCancel}>
      <div className="x2f-stack" data-part="add-address-sheet">
        <p id={leadId}>{C.addLead}</p>
        <label className="x2f-field" htmlFor={fieldId}>
          {C.addField}
        </label>
        <input
          id={fieldId}
          className="x2f-input x2f-staff-mono"
          value={typed}
          onChange={(e) => {
            setTyped(e.currentTarget.value.trim());
            setFault(null);
          }}
          spellCheck={false}
          autoComplete="off"
        />
        {valid ? <p className="x2f-staff-hint" data-part="approve-line">{C.approveLine(short6(typed))}</p> : null}
        {fault !== null ? (
          <Notice tone="danger" data-part="add-address-fault">
            {fault}
          </Notice>
        ) : null}
        <Button variant="primary" disabled={!valid} onClick={() => setTapping(true)}>
          {C.approve}
        </Button>
        <Button variant="quiet" onClick={onCancel}>
          {C.back}
        </Button>
      </div>
    </Sheet>
  );
}
