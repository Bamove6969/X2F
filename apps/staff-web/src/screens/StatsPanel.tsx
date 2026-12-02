import { useEffect, useState } from 'react';
import { stats, type StatsMetric, type StatsReport, type StatsRow } from '../api.js';
import { faultText } from '../refusals.js';
import { xmrText } from '../ui/ClockOut.js';
import { FaultLine } from '../ui/FaultLine.js';
import { Notice } from '../ui/kit.js';
import { PageTitle } from '../ui/StaffShell.js';
import { Table } from '../ui/Table.js';
import { GridLines, VIEW, yOf } from '../ui/WeekBars.js';
import '../ui/staff.css';

// DESIGN: needs drawing. No board draws the owner's statistics (Plan 7 Task 14: "StatsPanel shows a
// table and a hand-written SVG bar chart (Plan 4's chart style)"); the chart reuses board
// StaffPerformance's geometry and classes (ui/WeekBars.tsx), the table StaffLog's. Every sentence
// on this page is draft copy. COPY-UNSIGNED

const STATS_LOAD_FAULT = 'X2F could not load the statistics just now. Open the page again to try again.';

/** Each figure's name in the table, in the order the table lists a day's figures. */
const METRIC_TEXT: Readonly<Record<StatsMetric, string>> = {
  trades_started: 'Trades started',
  trades_completed: 'Trades completed',
  xmr_volume_atomic: 'XMR completed',
  trades_refunded_or_cancelled: 'Trades refunded or cancelled',
  disputes_opened: 'Disputes opened',
  disputes_closed: 'Disputes closed',
  offers_live: 'Offers live at midnight',
  accounts_new: 'New accounts',
};
const METRIC_ORDER = Object.keys(METRIC_TEXT) as StatsMetric[];

const DAY_MS = 86_400_000;

/** Every UTC day from `from` to `to`, inclusive. */
function daysOf(from: string, to: string): string[] {
  const out: string[] = [];
  for (let t = Date.parse(`${from}T00:00:00Z`), end = Date.parse(`${to}T00:00:00Z`); t <= end; t += DAY_MS) out.push(new Date(t).toISOString().slice(0, 10));
  return out;
}

const valueText = (r: StatsRow) => (r.metric === 'xmr_volume_atomic' ? xmrText(r.value, 12) : r.value);

/** The table's order: newest day first, then the figures in METRIC_ORDER, then currency and method. */
function tableRows(rows: readonly StatsRow[]): StatsRow[] {
  return [...rows].sort(
    (a, b) =>
      b.day.localeCompare(a.day) ||
      METRIC_ORDER.indexOf(a.metric) - METRIC_ORDER.indexOf(b.metric) ||
      (a.currency ?? '').localeCompare(b.currency ?? '') ||
      (a.method ?? '').localeCompare(b.method ?? ''),
  );
}

/** A bar from the baseline with a rounded top, as board StaffPerformance draws it. */
function barPath(x: number, w: number, y: number): string {
  const r = Math.min(2, (VIEW.bottom - y) / 2, w / 2);
  return `M${x},${VIEW.bottom} V${y + r} Q${x},${y} ${x + r},${y} H${x + w - r} Q${x + w},${y} ${x + w},${y + r} V${VIEW.bottom} Z`;
}

/**
 * Trades completed per day, every market together: one bar per day of the range (no bar on a day
 * with none or not collected). One series, so the caption names it and there is no legend; the
 * figures are in the table below and in the SVG's own label.
 */
export function CompletedBars({ days, completed }: { days: readonly string[]; completed: ReadonlyMap<string, number> }) {
  const [hover, setHover] = useState<number | null>(null);
  const top = Math.max(0, ...days.map((d) => completed.get(d) ?? 0));
  const max = Math.max(4, Math.ceil(top / 2) * 2);
  const grid = [0, max / 2, max].map((v) => ({ v: yOf(v, max), label: String(v) }));
  const slot = (VIEW.right - VIEW.left) / Math.max(1, days.length);
  const gap = Math.min(4, slot / 4);
  const tickEvery = Math.max(1, Math.ceil(days.length / 8));
  const h = hover === null ? null : days[hover];
  return (
    <figure className="x2f-perf-chart" data-part="completed-chart">
      <figcaption className="x2f-perf-chart__caption">Trades completed per day</figcaption>
      <svg
        viewBox={`0 0 ${VIEW.w} ${VIEW.h}`}
        role="img"
        aria-label={`Trades completed per day from ${days[0] ?? ''} to ${days[days.length - 1] ?? ''}: ${days.map((d) => completed.get(d) ?? 0).join(', ')}`}
      >
        <GridLines lines={grid} />
        {days.map((d, i) => {
          const n = completed.get(d) ?? 0;
          const x = VIEW.left + i * slot + gap / 2;
          const w = slot - gap;
          return (
            <g key={d} data-part="day-bar" onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)}>
              <rect className="x2f-perf-chart__hit" x={VIEW.left + i * slot} y={VIEW.top} width={slot} height={VIEW.bottom - VIEW.top} />
              {n > 0 ? <path className="x2f-perf-chart__bar" data-on={hover === i ? 'true' : undefined} d={barPath(x, w, yOf(n, max))} /> : null}
              {i % tickEvery === 0 ? (
                <text className="x2f-perf-chart__tick" x={x + w / 2} y={190} textAnchor="middle">
                  {d.slice(8)}
                </text>
              ) : null}
            </g>
          );
        })}
      </svg>
      <span className="x2f-perf-chart__readout" data-part="completed-readout">
        {h ? `${h}: ${completed.get(h) ?? 0} ${(completed.get(h) ?? 0) === 1 ? 'trade' : 'trades'} completed` : 'Point at a bar to see that day.'}
      </span>
    </figure>
  );
}

/**
 * The owner's statistics (Plan 7 Task 14; owner: "collect now, publish later"), from
 * `GET /staff/v1/stats` (perm `stats.read`, the owner's alone), under the owner's Overview. The API's
 * default range: the 30 UTC days up to yesterday. Read once on opening.
 */
export function StatsPanel() {
  const [report, setReport] = useState<StatsReport | null>(null);
  const [fault, setFault] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    stats().then(
      (r) => {
        if (live) setReport(r);
      },
      (e: unknown) => {
        if (live) setFault(faultText(e, STATS_LOAD_FAULT));
      },
    );
    return () => {
      live = false;
    };
  }, []);

  const completed = new Map<string, number>();
  for (const r of report?.rows ?? []) if (r.metric === 'trades_completed') completed.set(r.day, (completed.get(r.day) ?? 0) + Number(r.value));

  return (
    <section data-screen="stats">
      <PageTitle title="Statistics" />
      <p className="x2f-staff-page__lead">
        Daily totals by currency and payment method, counted each night after midnight UTC. Only you can see them. None of them names a person or a trade, and they are kept
        after the trades are deleted.
      </p>
      {fault !== null ? (
        <Notice tone="danger" data-part="stats-fault">
          <FaultLine text={fault} reload={fault === STATS_LOAD_FAULT} />
        </Notice>
      ) : null}
      {report !== null ? (
        <>
          <p className="x2f-staff-page__lead" data-part="stats-range">{`${report.from} to ${report.to} (UTC)`}</p>
          <CompletedBars days={daysOf(report.from, report.to)} completed={completed} />
          <div className="x2f-staff-scroll">
            <Table<StatsRow>
              label="Daily statistics"
              rows={tableRows(report.rows)}
              rowKey={(r) => `${r.day} ${r.metric} ${r.currency ?? ''} ${r.method ?? ''}`}
              empty="No statistics for these days yet."
              columns={[
                { title: 'Day (UTC)', cell: (r) => r.day, mono: true },
                { title: 'Figure', cell: (r) => METRIC_TEXT[r.metric] ?? r.metric },
                { title: 'Currency', cell: (r) => r.currency ?? 'All', mono: true },
                { title: 'Payment method', cell: (r) => r.method ?? 'All', mono: true },
                { title: 'Value', cell: valueText, mono: true },
              ]}
            />
          </div>
        </>
      ) : null}
    </section>
  );
}
