/**
 * Board MemberApproval, lead side (owner p11-27, S-107, 9 Nov 2026; build spec j33b §1): no
 * approval any more. When a member logs in for the first time the account owner is told, and the
 * Team screen opens this notice: "<member> logged in for the first time", what they start with,
 * the device and time when the alert carries them, "Review what they can do", OK, and "Didn't
 * expect this? Switch them off in Team." After OK, "Show the notice again" reopens it.
 *
 * The source is the account's alert list (`GET /v1/account/alerts`): an unseen
 * `team-member-joined` (the join's own first session; detail `{ member }`) or
 * `team-member-first-login` (a first login that was not the join's; detail `{ member, method,
 * deviceLabel }`), one notice per member, newest first. OK marks the shown alerts seen
 * (`POST /v1/account/alerts/:id/seen`), so the notice comes once; the Alerts screen lists them too.
 */
import { useEffect, useState } from 'react';
import type { AlertEntry, TeamMember } from '@x2f/auth-client';
import { Button } from '../../ui/Button.js';
import { formatUtcTime } from '../../ui/dates.js';
import { Facts } from '../../ui/Facts.js';
import { Sheet } from '../../ui/Sheet.js';
import { authApi } from '../auth/authApi.js';
import { startsWith, type Catalogue } from './teamApi.js';
import { FIRST_LOGIN_COPY as C, setText } from './teamCopy.js';

/** The alert kinds that tell the owner a member is in for the first time. */
export const FIRST_LOGIN_KINDS: readonly string[] = ['team-member-joined', 'team-member-first-login'];

/** One notice: the member, the alerts it stands for, and the device and time when an alert says them. */
export interface FirstLogin {
  member: string;
  alertIds: string[];
  at: string;
  deviceLabel: string | null;
}

const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v : null);

/** The unseen first-login notices in `alerts`, one per member, newest first. */
export function firstLogins(alerts: readonly AlertEntry[]): FirstLogin[] {
  const byMember = new Map<string, FirstLogin>();
  const newest = [...alerts].filter((a) => a.seenAt === null && FIRST_LOGIN_KINDS.includes(a.kind)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  for (const a of newest) {
    const d = (a.detail ?? {}) as Record<string, unknown>;
    const member = text(d.member);
    if (member === null) continue;
    const seen = byMember.get(member);
    if (seen !== undefined) {
      seen.alertIds.push(a.id);
      seen.deviceLabel ??= text(d.deviceLabel);
      continue;
    }
    byMember.set(member, { member, alertIds: [a.id], at: a.createdAt, deviceLabel: text(d.deviceLabel) });
  }
  return [...byMember.values()];
}

export function FirstLoginNotice({
  members,
  catalogue,
  onReview,
}: {
  members: readonly TeamMember[];
  catalogue: Catalogue | null;
  /** Opens the member's boxes on the Team screen (the board's "Review what they can do"). */
  onReview: (memberId: string) => void;
}) {
  const [queue, setQueue] = useState<FirstLogin[]>([]);
  const [last, setLast] = useState<FirstLogin | null>(null);
  const [again, setAgain] = useState(false);

  useEffect(() => {
    let live = true;
    authApi.listAlerts().then(
      (list) => live && setQueue(firstLogins(list)),
      // No alerts, no notice: the Team screen goes on as before.
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, []);

  const shown = again ? last : (queue[0] ?? null);
  const close = () => {
    if (shown === null) return;
    if (!again) {
      for (const id of shown.alertIds) void authApi.markAlertSeen(id).catch(() => undefined);
      setQueue((q) => q.slice(1));
    }
    setLast(shown);
    setAgain(false);
  };

  const m = shown === null ? undefined : members.find((x) => x.displayName === shown.member);
  const start = m !== undefined && catalogue !== null && m.abilities !== undefined ? startsWith(catalogue, m.abilities) : null;
  const rows = shown === null ? [] : [
    { key: 'member', label: C.memberTag, value: <span data-username="">{shown.member}</span> },
    ...(start !== null ? [{ key: 'starts', label: C.startsWith, value: setText(start.preset?.id ?? null, start.preset?.label ?? null, start.held, start.of) }] : []),
    ...(shown.deviceLabel !== null ? [{ key: 'device', label: C.device, value: `${shown.deviceLabel} · ${formatUtcTime(shown.at)}` }] : []),
  ];

  return (
    <>
      {shown !== null ? (
        <Sheet open title={C.title(shown.member)} onClose={close} wide="dialog">
          <div className="x2f-stack" data-part="first-login-notice" data-member={shown.member}>
            <p className="x2f-sheet__body">{C.body}</p>
            <Facts layout="raised" part="first-login-facts" rows={rows} />
            {m !== undefined ? (
              <Button
                variant="secondary"
                onClick={() => {
                  close();
                  onReview(m.id);
                }}
                data-part="first-login-review"
              >
                {C.review}
              </Button>
            ) : null}
            <Button variant="primary" onClick={close} data-part="first-login-ok">
              {C.ok}
            </Button>
            <p className="x2f-note">{C.notExpected}</p>
          </div>
        </Sheet>
      ) : null}
      {shown === null && last !== null ? (
        <Button variant="secondary" onClick={() => setAgain(true)} data-part="first-login-again">
          {C.showAgain}
        </Button>
      ) : null}
    </>
  );
}
