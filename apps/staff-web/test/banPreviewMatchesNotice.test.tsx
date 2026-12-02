// @vitest-environment happy-dom
// Backlog 12 Nov §6 (StaffBan): the staff ban form's "What <name> will see" says exactly what the
// trader's ban notice (apps/web AccountBanned) shows for the same ban: rendered side by side here.
import { describe, expect, it } from 'vitest';
import { MemoryRouter } from 'react-router';
import { AccountBanned } from '../../web/src/screens/account/AccountBanned.js';
import { banPreview } from '../src/screens/AccountActions.js';
import { cleanup, render } from './helpers.js';

const CONTACTS = { moderatorUrl: null, matrixUrl: null, telegramUrl: null };
const CASES = [
  { kind: 'trade', until: '2026-12-03T12:00:00.000Z', reasonCode: 'abuse' },
  { kind: 'trade', until: null, reasonCode: 'terms' },
  { kind: 'site', until: '2026-12-10T08:15:00.000Z', reasonCode: 'account-security' },
  { kind: 'site', until: null, reasonCode: 'trade-problems' },
] as const;

describe('the ban preview matches the trader notice', () => {
  for (const c of CASES) {
    it(`${c.kind} ban, ${c.until === null ? 'no end' : 'timed'}`, () => {
      const host = render(
        <MemoryRouter>
          <AccountBanned notice={{ bans: [{ kind: c.kind, reasonCode: c.reasonCode, until: c.until, permanent: c.until === null }], contacts: CONTACTS }} />
        </MemoryRouter>,
      );
      const p = banPreview(c.kind, c.until, c.reasonCode);
      expect(host.querySelector('h1')?.textContent).toBe(p.title);
      expect(host.querySelector('.x2f-frozen__page')?.textContent).toBe(p.page);
      expect(host.querySelector('[data-part="ban-reason"]')?.textContent).toBe(p.reason);
      expect(host.querySelector('[data-part="ban-reason"]')?.previousElementSibling?.textContent).toBe(p.reasonLabel);
      expect(host.querySelector('[data-part="ban-end"]')?.textContent).toBe(p.end);
      expect(host.querySelector('[data-part="ban-end"]')?.previousElementSibling?.textContent).toBe(p.endLabel);
      expect(host.textContent).toContain(p.lead);
      expect(host.querySelector('[data-part="ban-means"]')?.textContent).toBe(p.means);
      cleanup();
    });
  }
});
