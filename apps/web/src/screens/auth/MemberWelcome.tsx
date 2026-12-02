/**
 * Board MemberApproval, member side, state `in` (owner p11-27, S-107: no first-login approval): the
 * page the join ends on once the second step started the member's first session. "Signed", "You're
 * in", the team lead's name (`GET /v1/team/me`, readable now that the member is inside; the invite
 * itself never names the team, review 2026-11-08 F3), the set they start with when it is the start
 * set (the catalogue, `GET /v1/team/permissions`), and Continue to the app.
 *
 * Display only: the join's steps and calls are MemberInvite.tsx's, unchanged. Not drawn here: the
 * board's "Save your own recovery code" row (p11-28), since a member session cannot make recovery
 * codes yet (`POST /v1/account/recovery-codes` lets no member through).
 */
import { useEffect, useState } from 'react';
import type { MyTeamAccess } from '@x2f/auth-client';
import { Button } from '../../ui/Button.js';
import { Facts } from '../../ui/Facts.js';
import { Hero, ResultHeadline } from '../../ui/Hero.js';
import { StatusChip } from '../../ui/StatusChip.js';
import { fetchCatalogue, startsWith } from '../settings/teamApi.js';
import { MEMBER_IN_COPY as C, memberSetText } from '../settings/teamCopy.js';
import { authApi } from './authApi.js';
import '../screens.css';

export function MemberWelcome({ onContinue }: { onContinue: () => void }) {
  const [view, setView] = useState<MyTeamAccess | null>(null);
  const [start, setStart] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    const ctl = new AbortController();
    authApi.myTeamAccess().then(
      (v) => {
        if (!live) return;
        setView(v);
        const ids = v.groups.flatMap((g) => g.boxes).filter((b) => !b.always).map((b) => b.id);
        // The count needs the catalogue; without it the start set is still named, with no numbers.
        fetchCatalogue(ctl.signal).then(
          (cat) => {
            if (!live) return;
            const s = startsWith(cat, ids);
            setStart(memberSetText(v.preset, s.held, s.of));
          },
          () => live && setStart(memberSetText(v.preset, ids.length, null)),
        );
      },
      // Nothing to name: the page still says they are in.
      () => undefined,
    );
    return () => {
      live = false;
      ctl.abort();
    };
  }, []);

  return (
    <main className="x2f-screen" data-screen="team-join-in">
      <Hero tone="escrow" kind="result" labelledBy="team-join-in-title" part="member-in" chip={<StatusChip tone="escrow" look="tint" icon="check" label={C.chip} />}>
        <ResultHeadline id="team-join-in-title" title={C.title} lead={view === null ? C.bodyNoName : C.body(view.lead.displayName, start)} />
      </Hero>
      {view !== null ? (
        <Facts
          layout="raised"
          part="member-in-who"
          rows={[
            { key: 'vendor', label: C.vendor, value: <span data-username="">{view.lead.displayName}</span> },
            { key: 'member', label: C.member, value: <span data-username="">{view.name}</span> },
          ]}
        />
      ) : null}
      <Button variant="primary" onClick={onContinue} data-part="member-in-continue">
        {C.continue}
      </Button>
    </main>
  );
}
