// Settings → Security (Task 30): the login methods with the last-method guard, the new
// payout-wallet wait explanation (no opt-in toggle), no logout-timer card (retired for the session length, 2 Nov), remote device
// log-out, and the one confirm sheet for an action-bound confirm (here: making recovery codes).
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { expect, test, type CDPSession, type Page, type Route } from '@playwright/test';
import { PORT } from './playwright.config.js';
import { PHONE_VIEWPORTS, expectPhoneLayout, setPhone } from './phone.js';
import { screenStatus } from './session.js';

type Overview = Record<string, unknown>;
function overview(over: Overview = {}): Overview {
  return {
    displayName: 'nightowl',
    kind: 'trader',
    level: 'full',
    holdUntil: null,
    methods: ['password'],
    hasBackup: false,
    suggestions: [],
    termsCurrent: true,
    ...over,
  };
}

const json = (body: unknown, status = 200) => (r: Route) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

/** Default stubs so the screen mounts signed-in; a test re-routes the paths it exercises. */
async function base(page: Page, o: { methods?: unknown[]; sessions?: unknown[]; alerts?: unknown[]; me?: Overview; timer?: unknown } = {}): Promise<void> {
  await page.route('**/v1/account/me', json(overview(o.me)));
  await page.route('**/v1/account/methods', json(o.methods ?? [{ type: 'password', id: 'password', label: 'Password', createdAt: null, lastUsedAt: null }]));
  await page.route('**/v1/account/sessions', json(o.sessions ?? []));
  await page.route('**/v1/account/alerts', json(o.alerts ?? []));
}

/** Visible elements carrying data-primary (Task 15: exactly one per state). */
async function visiblePrimaries(page: Page): Promise<number> {
  return page.locator('[data-primary]').evaluateAll((els) => els.filter((e) => (e as HTMLElement).checkVisibility()).length);
}

test('the security screen shows methods, the payout-wait explanation (no 24-hour toggle), devices, the alerts on their own tab (no logout timer: session length, owner 2 Nov 2026)', async ({ page }) => {
  await base(page, { methods: [{ type: 'passkey', id: 'k1', label: 'Passkey', createdAt: null, lastUsedAt: null }] });
  await page.goto('/settings/security');

  await expect(page.locator('[data-part="method-list"] [data-method="passkey"]')).toBeVisible();
  await expect(page.locator('[data-part="payout-wait"]')).toContainText('waits 24 hours');
  // The dropped opt-in toggle must not be here.
  await expect(page.getByText('Make new payout addresses wait 24 hours')).toHaveCount(0);
  // C2-D1: Devices is its own screen; Security links to it.
  await expect(page.locator('[data-part="devices-link"] a[href="/settings/devices"]')).toHaveText('Devices and sessions');
  await expect(page.locator('[data-part="logout-timer"]')).toHaveCount(0);
  // Settings split into tabs (owner note #101): the alerts moved off Security to their own tab.
  await expect(page.locator('[data-part="alerts"]')).toHaveCount(0);
  await page.goto('/settings/alerts');
  await expect(page.locator('[data-part="alerts"]')).toBeVisible();
});

test('a wrong password in the confirm sheet keeps the sheet and the action; the right one then completes it', async ({ page }) => {
  await base(page);
  let tries = 0;
  await page.route('**/v1/confirm/password', (r) => {
    tries += 1;
    return tries === 1
      ? r.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ error: 'credentials-invalid' }) })
      : r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ confirmToken: 't1' }) });
  });
  await page.route('**/v1/account/recovery-codes', async (r) => {
    const body = JSON.parse(r.request().postData() ?? '{}') as { confirmToken?: string };
    if (body.confirmToken === undefined) {
      return r.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ error: 'confirm-required', action: 'new-recovery-codes' }) });
    }
    return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ codes: Array.from({ length: 10 }, (_, i) => `code-${i}`) }) });
  });

  await page.goto('/settings/security');
  await page.click('[data-add="recovery-codes"]');
  await page.click('[data-part="recovery-make"]');
  await page.fill('#confirm-password', 'wrong-password-1!');
  await page.click('[data-method="password"] >> text=Confirm');

  await expect(page.locator('[role="dialog"] [role="alert"]')).toBeVisible();
  await expect(page.locator('[role="dialog"]')).toHaveCount(1);
  await expect(page).toHaveURL(/\/settings\/security$/);

  await page.fill('#confirm-password', 'Correct-Horse-9!');
  await page.click('[data-method="password"] >> text=Confirm');
  await expect(page.locator('[data-part="code-list"]')).toBeVisible();
  expect((await page.locator('[data-part="code-list"]').inputValue()).split('\n\n')).toHaveLength(10);
  await expect(page.locator('[role="dialog"]')).toHaveCount(0);
});

test('a wrong authenticator code keeps the secret on screen and says so', async ({ page }) => {
  await base(page);
  await page.route('**/v1/account/totp/start', json({ challengeId: 'tc1', otpauthUri: 'otpauth://totp/X2F:nightowl?secret=JBSWY3DPEHPK3PXP&issuer=X2F', secret: 'JBSWY3DPEHPK3PXP' }));
  await page.route('**/v1/account/totp/finish', json({ error: 'code-invalid' }, 401));

  await page.goto('/settings/security');
  await page.click('[data-add="totp"]');
  await page.click('[data-part="totp-start"]');
  await expect(page.locator('[data-part="totp-secret"]')).toHaveText('JBSWY3DPEHPK3PXP');
  await page.fill('#totp-code', '000000');
  await page.click('[data-part="totp-finish"]');

  await expect(page.locator('[data-part="totp"] [role="alert"]')).toContainText('did not work');
  await expect(page.locator('[data-part="totp-secret"]')).toHaveText('JBSWY3DPEHPK3PXP');
  await expect(page).toHaveURL(/\/settings\/security$/);
});

test('with the confirm sheet open over Change your password, exactly one primary button is visible', async ({ page }) => {
  await base(page, { me: { methods: ['password', 'pgp'] } });
  await page.route('**/v1/account/password', json({ error: 'confirm-required', action: 'set-password' }, 403));
  await page.route('**/v1/confirm/pgp/start', json({ challengeId: 'pc1', encryptedMessage: '-----BEGIN PGP MESSAGE-----\nx\n-----END PGP MESSAGE-----', expiresAt: '2099-01-01T00:00:00.000Z' }));

  await page.goto('/settings/security');
  await page.click('[data-add="password"]');
  await page.fill('#new-password', 'Correct-Horse-9!');
  expect(await visiblePrimaries(page)).toBe(1);
  await page.click('[data-part="add-password"] >> text=Save');
  await expect(page.locator('[role="dialog"]')).toHaveCount(1);
  expect(await visiblePrimaries(page)).toBe(1);
  // A PGP challenge and the password form both inside the sheet: still one primary.
  await page.click('[role="dialog"] [data-method="pgp"]');
  await expect(page.locator('[data-part="pgp-message"]')).toBeVisible();
  expect(await visiblePrimaries(page)).toBe(1);
});

test('making recovery codes opens the confirm sheet exactly once, then shows the codes', async ({ page }) => {
  await base(page);
  await page.route('**/v1/confirm/password', json({ confirmToken: 't1' }));
  await page.route('**/v1/account/recovery-codes', async (r) => {
    const body = JSON.parse(r.request().postData() ?? '{}') as { confirmToken?: string };
    if (body.confirmToken === undefined) {
      return r.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ error: 'confirm-required', action: 'new-recovery-codes' }) });
    }
    return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ codes: Array.from({ length: 10 }, (_, i) => `code-${i}`) }) });
  });

  await page.goto('/settings/security');
  await page.click('[data-add="recovery-codes"]');
  await page.click('[data-part="recovery-make"]');

  await expect(page.locator('[role="dialog"]')).toHaveCount(1);
  await page.fill('#confirm-password', 'Correct-Horse-9!');
  await page.click('[data-method="password"] >> text=Confirm');

  await expect(page.locator('[data-part="code-list"]')).toBeVisible();
  expect((await page.locator('[data-part="code-list"]').inputValue()).split('\n\n')).toHaveLength(10);
  await expect(page.locator('[role="dialog"]')).toHaveCount(0);
});

test('removing the last method is refused with Plan 2’s message', async ({ page }) => {
  await base(page, { methods: [{ type: 'passkey', id: 'k1', label: 'Passkey', createdAt: null, lastUsedAt: null }] });
  await page.route('**/v1/account/methods/passkey/k1', json({ error: 'last-login-method' }, 409));

  await page.goto('/settings/security');
  await page.click('[data-method="passkey"] [data-part="remove"]');
  // Plan 5 Task 21: a refusal opens CantDoThat, with the feedback link for this code.
  const popup = page.locator('[role="dialog"] [data-part="cant-do-that"]');
  await expect(popup).toContainText('only way to log in');
  await expect(popup.getByRole('link', { name: 'feedback' })).toHaveAttribute('href', '/feedback?from=last-login-method');
});

test('ending another device’s session logs it out', async ({ page }) => {
  let ended = false;
  await page.route('**/v1/account/me', json(overview()));
  await page.route('**/v1/account/methods', json([{ type: 'password', id: 'password', label: 'Password', createdAt: null, lastUsedAt: null }]));
  await page.route('**/v1/account/alerts', json([]));
  await page.route('**/v1/account/sessions', (r) =>
    r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(
        ended
          ? [{ id: 's1', deviceLabel: 'Browser on Linux', level: 'full', createdAt: '2026-10-20T00:00:00.000Z', lastSeenAt: '2026-10-23T00:00:00.000Z', current: true }]
          : [
              { id: 's1', deviceLabel: 'Browser on Linux', level: 'full', createdAt: '2026-10-20T00:00:00.000Z', lastSeenAt: '2026-10-23T00:00:00.000Z', current: true },
              { id: 's2', deviceLabel: 'Browser on Android', level: 'full', createdAt: '2026-10-21T00:00:00.000Z', lastSeenAt: '2026-10-22T00:00:00.000Z', current: false },
            ],
      ),
    }),
  );
  await page.route('**/v1/account/sessions/s2', async (r) => {
    ended = true;
    await r.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });

  await page.goto('/settings/devices');
  await expect(page.locator('[data-part="device-list"] li')).toHaveCount(2);
  await page.getByRole('button', { name: 'Log out Browser on Android' }).click();
  // C2-D1 (Devices board): it asks first.
  const ask = page.getByRole('dialog', { name: 'Log out Browser on Android?' });
  await expect(ask).toBeVisible();
  expect(ended).toBe(false);
  await ask.locator('[data-part="end-confirm"]').click();
  await expect(page.locator('[data-part="device-list"] li')).toHaveCount(1);
  await expect(page.locator('[data-part="device-list"]')).not.toContainText('Browser on Android');
  await expect(screenStatus(page)).toHaveText('Browser on Android was logged out.');
});

// C2-D1 review I1 (owner, via the Devices board): "Log out all team members" asks first, then ends
// every team member's session and none of yours; "Log out all other devices" covers only yours.
test('"Log out all team members" asks first, then ends only the team members\' sessions', async ({ page }) => {
  const ended: string[] = [];
  const all = [
    { id: 's1', deviceLabel: 'Browser on Linux', level: 'full', createdAt: '2026-10-20T00:00:00.000Z', lastSeenAt: new Date().toISOString(), current: true, member: null },
    { id: 's2', deviceLabel: 'Chrome on Android', level: 'full', createdAt: '2026-10-21T00:00:00.000Z', lastSeenAt: new Date().toISOString(), current: false, member: null },
    { id: 's3', deviceLabel: 'Safari on macOS', level: 'full', createdAt: '2026-10-21T00:00:00.000Z', lastSeenAt: new Date().toISOString(), current: false, member: 'desk_ana' },
    { id: 's4', deviceLabel: 'Edge on Windows', level: 'full', createdAt: '2026-10-21T00:00:00.000Z', lastSeenAt: new Date().toISOString(), current: false, member: 'basil' },
  ];
  await base(page);
  await page.route('**/v1/account/security/devices', json({ oneDevice: false, maxDevices: 5 }));
  await page.route('**/v1/account/sessions', (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(all.filter((s) => !ended.includes(s.id))) }),
  );
  await page.route('**/v1/account/sessions/*', async (r) => {
    if (r.request().method() !== 'DELETE') return r.fallback();
    ended.push(new URL(r.request().url()).pathname.split('/').pop()!);
    await r.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });

  await page.goto('/settings/devices');
  const team = page.locator('[data-part="team-sessions"]');
  await expect(team.locator('li')).toHaveCount(2);
  await expect(team).toContainText('"Log out all other devices" covers only your own devices. Use "Log out all team members" for your team.');
  await team.getByRole('button', { name: 'Log out all team members' }).click();
  const ask = page.getByRole('dialog', { name: 'Log out all team members?' });
  await expect(ask).toBeVisible();
  expect(ended).toEqual([]);
  await ask.getByRole('button', { name: 'Log out all team members' }).click();
  await expect(screenStatus(page)).toHaveText('All team members were logged out.');
  expect(ended).toEqual(['s3', 's4']);
  await expect(page.locator('[data-part="team-sessions"]')).toHaveCount(0);
  await expect(page.locator('[data-part="device-list"] li')).toHaveCount(2);
});

// Task 30 re-review (items 1, 2, 7).

test('with an authenticator app, the confirm sheet needs the code before Confirm and always sends it', async ({ page }) => {
  await base(page, { me: { methods: ['password', 'totp'] } });
  let body: Record<string, unknown> | null = null;
  await page.route('**/v1/confirm/password', (r) => {
    body = JSON.parse(r.request().postData() ?? '{}') as Record<string, unknown>;
    return json({ confirmToken: 't1' })(r);
  });
  await page.route('**/v1/account/recovery-codes', async (r) => {
    const b = JSON.parse(r.request().postData() ?? '{}') as { confirmToken?: string };
    return b.confirmToken === undefined
      ? json({ error: 'confirm-required', action: 'new-recovery-codes' }, 403)(r)
      : json({ codes: ['code-1'] })(r);
  });
  await page.goto('/settings/security');
  await page.click('[data-add="recovery-codes"]');
  await page.click('[data-part="recovery-make"]');
  await page.fill('#confirm-password', 'Correct-Horse-9!');
  const confirm = page.locator('[data-method="password"] >> text=Confirm');
  await expect(confirm).toBeDisabled();
  await page.fill('#confirm-totp', '123456');
  await expect(confirm).toBeEnabled();
  await confirm.click();
  await expect(page.locator('[data-part="code-list"]')).toHaveValue('code 1');
  expect(body).toMatchObject({ password: 'Correct-Horse-9!', totp: '123456' });
});

test('a held backup session shows a banner, and a held change says until when', async ({ page }) => {
  await base(page, { me: { level: 'recovery', holdUntil: '2099-01-02T15:00:00.000Z' } });
  await page.route('**/v1/account/recovery-codes', json({ error: 'recovery-hold', holdUntil: '2099-01-02T15:00:00.000Z' }, 403));
  await page.goto('/settings/security');
  await expect(page.locator('[data-part="hold-banner"]')).toContainText('Your account is on a 24-hour hold');
  await page.click('[data-add="recovery-codes"]');
  await page.click('[data-part="recovery-make"]');
  await expect(page.locator('[data-part="recovery-codes"] [role="alert"], [data-part="recovery-error"]').first()).toContainText('login changes wait until');
});

test('removing the only login method is refused at once, without a confirm or a request', async ({ page }) => {
  await base(page, {
    methods: [
      { type: 'passkey', id: 'k1', label: 'Passkey', createdAt: null, lastUsedAt: null },
      { type: 'recovery-codes', id: 'recovery-codes', label: '1 left', createdAt: null, lastUsedAt: null },
    ],
  });
  let deletes = 0;
  await page.route('**/v1/account/methods/passkey/k1', (r) => {
    deletes += 1;
    return json({ error: 'last-login-method' }, 409)(r);
  });
  await page.goto('/settings/security');
  await page.click('[data-method="passkey"] [data-part="remove"]');
  // Refused before any confirm: the only dialog is CantDoThat.
  await expect(page.locator('[role="dialog"] [data-part="cant-do-that"]')).toContainText('only way to log in');
  await expect(page.locator('[role="dialog"]')).toHaveCount(1);
  expect(deletes).toBe(0);
});

// Owner Jess, 28 Nov 2026: an account holding two login methods keeps two, with one line saying why.
// Owner Jess, 30 Nov 2026: with two, each shows Replace and no Remove.
test('with two login methods each shows Replace, not Remove, and one line says why', async ({ page }) => {
  await base(page, {
    methods: [
      { type: 'passkey', id: 'k1', label: 'Passkey', createdAt: null, lastUsedAt: null },
      { type: 'security-key', id: 'k2', label: 'Security key', createdAt: null, lastUsedAt: null },
      { type: 'recovery-codes', id: 'recovery-codes', label: '1 left', createdAt: null, lastUsedAt: null },
    ],
  });
  await page.goto('/settings/security');
  await expect(page.locator('[data-method="passkey"] [data-part="remove"]')).toHaveCount(0);
  await expect(page.locator('[data-method="security-key"] [data-part="remove"]')).toHaveCount(0);
  await expect(page.locator('[data-method="passkey"] [data-part="replace"]')).toBeEnabled();
  await expect(page.locator('[data-method="security-key"] [data-part="replace"]')).toBeEnabled();
  await expect(page.locator('[data-method="recovery-codes"] [data-part="remove"]')).toBeEnabled();
  await expect(page.locator('[data-method="recovery-codes"] [data-part="replace"]')).toHaveCount(0);
  await expect(page.locator('[data-part="keeps-two"]')).toHaveText('Every X2F account keeps at least two login methods. To remove one, add another first.');
  await expect(page.locator('[data-method="passkey"] [data-part="replace"]')).toHaveAccessibleDescription(/at least two login methods/);
});

// Owner Jess, 30 Nov 2026: with three or more, every login method offers Remove and Replace; the
// trader chooses. Both buttons fit beside the label at phone width.
test('with three login methods every row offers Replace and Remove, and they fit at 390 and 360 px', async ({ page }) => {
  await base(page, {
    methods: [
      { type: 'pgp', id: 'p1', label: 'ABCDEF0123456789', createdAt: null, lastUsedAt: null },
      { type: 'passkey', id: 'k1', label: 'Passkey on my long-named work laptop', createdAt: null, lastUsedAt: null },
      { type: 'security-key', id: 'k2', label: 'Security key', createdAt: null, lastUsedAt: null },
      { type: 'recovery-codes', id: 'recovery-codes', label: '1 left', createdAt: null, lastUsedAt: null },
    ],
  });
  await page.goto('/settings/security');
  for (const m of ['pgp', 'passkey', 'security-key']) {
    await expect(page.locator(`[data-method="${m}"] [data-part="replace"]`)).toBeEnabled();
    await expect(page.locator(`[data-method="${m}"] [data-part="remove"]`)).toBeEnabled();
  }
  await expect(page.locator('[data-method="recovery-codes"] [data-part="replace"]')).toHaveCount(0);
  await expect(page.locator('[data-part="keeps-two"]')).toHaveCount(0);
  for (const size of PHONE_VIEWPORTS) {
    await setPhone(page, size);
    await expectPhoneLayout(page);
    // Neither button is pushed past the row's end.
    const row = await page.locator('[data-method="passkey"]').boundingBox();
    const remove = await page.locator('[data-method="passkey"] [data-part="remove"]').boundingBox();
    expect(remove!.x + remove!.width).toBeLessThanOrEqual(row!.x + row!.width + 0.5);
  }
});

test('a 409 methods-minimum (the server counted fewer than the list shows) opens CantDoThat', async ({ page }) => {
  await base(page, {
    methods: [
      { type: 'pgp', id: 'p1', label: 'ABCDEF0123456789', createdAt: null, lastUsedAt: null },
      { type: 'passkey', id: 'k1', label: 'Passkey', createdAt: null, lastUsedAt: null },
      { type: 'security-key', id: 'k2', label: 'Security key', createdAt: null, lastUsedAt: null },
    ],
  });
  // Three in the list, but the server counts two (a PGP key it can no longer use, say).
  await page.route('**/v1/account/methods/passkey/k1', json({ error: 'methods-minimum', min: 2 }, 409));
  await page.goto('/settings/security');
  await expect(page.locator('[data-part="keeps-two"]')).toHaveCount(0);
  await page.click('[data-method="passkey"] [data-part="remove"]');
  const popup = page.locator('[role="dialog"] [data-part="cant-do-that"]');
  await expect(popup).toContainText('Every X2F account keeps at least two login methods. Add another one before removing this.');
  await expect(popup.getByRole('link', { name: 'feedback' })).toHaveAttribute('href', '/feedback?from=methods-minimum');
});

// Owner Jess, 28 Nov 2026 ("there has to be a way to replace them"): Replace on a row kept for the
// two-method rule adds the new method through the confirm sheet, then removes the old one at once,
// confirming again (a token is good for one action only), and shows one result. A stub API holds
// the list; a CDP virtual authenticator makes the new passkey (on localhost, a valid RP ID).
type Row = { type: string; id: string; label: string; createdAt: null; lastUsedAt: null };
const row = (type: string, id: string, label: string): Row => ({ type, id, label, createdAt: null, lastUsedAt: null });

async function replaceApi(page: Page, start: Row[], o: { removeFails?: boolean; confirmKeyId?: string; backup?: boolean } = {}) {
  const s = { methods: [...start], deletes: [] as (string | undefined)[], confirms: [] as { kind: string; id?: string }[] };
  await page.route('**/v1/account/methods', (r) => json(s.methods)(r));
  await page.route('**/v1/account/webauthn/start', (r) => {
    const b = r.request().postDataJSON() as { kind: string; confirmToken?: string };
    // A backup (recovery-code) login adds without a confirm (requireConfirm's `recovery: true`).
    if (b.confirmToken === undefined && !o.backup) return json({ error: 'confirm-required', action: 'add-method' }, 403)(r);
    return json({
      challengeId: 'w1',
      options: {
        challenge: 'cmVwbGFjZWNoYWxsZW5nZQ',
        rp: { name: 'X2F', id: 'localhost' },
        user: { id: 'bmlnaHRvd2w', name: 'nightowl', displayName: 'nightowl' },
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
        timeout: 60_000,
        attestation: 'none',
        excludeCredentials: [],
        authenticatorSelection: { authenticatorAttachment: 'platform', residentKey: 'required', userVerification: 'preferred' },
      },
    })(r);
  });
  await page.route('**/v1/account/webauthn/finish', (r) => {
    const n = s.methods.filter((m) => m.type === 'passkey').length + 1;
    s.methods.push(row('passkey', 'k-new', `Passkey ${n}`));
    return json({ ok: true }, 201)(r);
  });
  // Confirm with a PGP key: a message, then its code.
  await page.route('**/v1/confirm/pgp/start', (r) => {
    s.confirms.push((r.request().postDataJSON() as { action: { kind: string; id?: string } }).action);
    return json({ challengeId: `c${s.confirms.length}`, encryptedMessage: '-----BEGIN PGP MESSAGE-----\nhF4D\n-----END PGP MESSAGE-----', expiresAt: '2099-01-01T00:00:00.000Z' })(r);
  });
  await page.route('**/v1/confirm/pgp/finish', (r) => json({ confirmToken: `t${s.confirms.length}` })(r));
  // Confirm with a security key held by the virtual authenticator (`confirmKeyId`, base64url).
  await page.route('**/v1/confirm/webauthn/start', (r) => {
    s.confirms.push((r.request().postDataJSON() as { action: { kind: string; id?: string } }).action);
    return json({
      challengeId: `cw${s.confirms.length}`,
      options: { challenge: 'Y29uZmlybWNoYWxsZW5nZQ', rpId: 'localhost', timeout: 60_000, userVerification: 'preferred', allowCredentials: [{ id: o.confirmKeyId ?? '', type: 'public-key' }] },
    })(r);
  });
  await page.route('**/v1/confirm/webauthn/finish', (r) => json({ confirmToken: `t${s.confirms.length}` })(r));
  await page.route('**/v1/account/methods/*/*', (r) => {
    const token = (r.request().postDataJSON() as { confirmToken?: string } | null)?.confirmToken;
    s.deletes.push(token);
    if (o.backup) return json({ error: 'recovery-session' }, 403)(r);
    if (token === undefined) return json({ error: 'confirm-required', action: 'remove-method' }, 403)(r);
    if (o.removeFails) return json({ error: 'internal' }, 500)(r);
    const [type, id] = new URL(r.request().url()).pathname.split('/').slice(-2);
    s.methods = s.methods.filter((m) => !(m.type === type && m.id === id));
    return json({ ok: true })(r);
  });
  return s;
}

async function passkeyMaker(page: Page): Promise<CDPSession> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  return cdp;
}

async function confirmWithPgp(page: Page): Promise<void> {
  const sheet = page.locator('[role="dialog"]');
  await sheet.locator('[data-method="pgp"]').click();
  await sheet.getByLabel('Login code').fill('ABCD-EFGH');
  await sheet.getByRole('button', { name: 'Confirm' }).click();
}

test('Replace: a passkey replaced with a passkey, each step confirmed in the sheet, one result (390 px)', async ({ page }) => {
  const ORIGIN = `http://localhost:${PORT}`;
  await base(page, { me: { methods: ['passkey', 'pgp'] } });
  const s = await replaceApi(page, [row('passkey', 'k1', 'Passkey 1'), row('pgp', 'p1', 'ABCDEF0123456789')]);
  await passkeyMaker(page);
  await page.goto(`${ORIGIN}/settings/security`);
  await expect(page.locator('[data-method="passkey"] [data-part="replace"]')).toBeVisible();
  await expect(page.locator('[data-method="pgp"] [data-part="replace"]')).toBeVisible();
  await setPhone(page, '390x844');
  await expectPhoneLayout(page);

  await page.click('[data-method="passkey"] [data-part="replace"]');
  const chooser = page.locator('[data-part="replace-chooser"]');
  await expect(chooser).toContainText('Replace Passkey 1');
  await expect(chooser.locator('[data-replace-with]').first()).toHaveAttribute('data-replace-with', 'passkey');
  await expectPhoneLayout(page);
  await chooser.locator('[data-replace-with="passkey"]').click();
  await confirmWithPgp(page); // the add
  await expect.poll(() => s.deletes.length).toBe(1);
  await confirmWithPgp(page); // the removal: a new token
  await expect(page.locator('[data-part="replace-result"]')).toHaveText('Replaced Passkey 1 with Passkey 2.');
  expect(s.confirms).toEqual([{ kind: 'add-method', method: 'passkey' }, { kind: 'remove-method', method: 'passkey', id: 'k1' }]);
  expect(s.deletes).toStrictEqual([undefined, 't2']);
  await expect(page.locator('[data-part="method-list"] .x2f-list__label')).toHaveText(['ABCDEF0123456789', 'Passkey 2']);
  await expect(page.locator('[data-part="key-just-added"]')).toHaveCount(0);
  await expectPhoneLayout(page);
  // The small Android phone too: the row's Replace and Remove, and the chooser, fit at 360 px.
  await setPhone(page, '360x800');
  await expectPhoneLayout(page);
  await page.click('[data-method="passkey"] [data-part="replace"]');
  await expect(page.locator('[data-part="replace-chooser"]')).toBeVisible();
  await expectPhoneLayout(page);
});

test('Replace in a backup (recovery-code) login: honest words, the add only, no removal tried', async ({ page }) => {
  const ORIGIN = `http://localhost:${PORT}`;
  await base(page, { me: { level: 'recovery', holdUntil: null, methods: ['passkey', 'pgp'] } });
  const s = await replaceApi(page, [row('passkey', 'k1', 'Lost phone'), row('pgp', 'p1', 'ABCDEF0123456789')], { backup: true });
  await passkeyMaker(page);
  await page.goto(`${ORIGIN}/settings/security`);
  await page.click('[data-method="passkey"] [data-part="replace"]');
  await expect(page.locator('[data-part="replace-how"]')).toHaveText("You're logged in with a recovery code: add the new login method now. Lost phone stays until you log in with the new one; then remove Lost phone here.");
  await page.locator('[data-replace-with="passkey"]').click();
  await expect(page.locator('[data-part="replace-result"]')).toHaveText('Passkey 2 was added. Lost phone stays for now: log in with Passkey 2, then remove Lost phone here.');
  expect(s.confirms).toEqual([]);
  // toHaveLength: toEqual would pass [undefined] (a DELETE without a token) as [].
  expect(s.deletes).toHaveLength(0);
  await expect(page.locator('[role="dialog"]')).toHaveCount(0);
  await expect(page.locator('[data-part="method-list"] .x2f-list__label')).toHaveText(['Lost phone', 'ABCDEF0123456789', 'Passkey 2']);
});

test('Replace: the old passkey is lost; another method (a security key) confirms both steps, never the old one', async ({ page }) => {
  const ORIGIN = `http://localhost:${PORT}`;
  await base(page, { me: { methods: ['passkey', 'security-key'] } });
  const cdp = await passkeyMaker(page);
  // The security key the trader still has, on its own roaming authenticator; the lost passkey is on none.
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport: 'usb', hasResidentKey: false, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  const keyId = randomBytes(16);
  const privateKey = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'der', type: 'pkcs8' });
  await cdp.send('WebAuthn.addCredential', {
    authenticatorId,
    credential: { credentialId: keyId.toString('base64'), isResidentCredential: false, rpId: 'localhost', privateKey: privateKey.toString('base64'), signCount: 0 },
  });
  const s = await replaceApi(page, [row('passkey', 'k1', 'Lost phone'), row('security-key', 's1', 'Security key 1')], { confirmKeyId: keyId.toString('base64url') });
  const finishes: unknown[] = [];
  page.on('request', (r) => {
    if (r.url().endsWith('/v1/confirm/webauthn/finish')) finishes.push((r.postDataJSON() as { response: { id: string } }).response.id);
  });
  await page.goto(`${ORIGIN}/settings/security`);
  await page.click('[data-method="passkey"] [data-part="replace"]');
  await page.locator('[data-replace-with="passkey"]').click();
  const sheet = page.locator('[role="dialog"]');
  await sheet.locator('[data-method="security-key"]').click();
  // The add is done once the removal's first try (no token yet) has asked to confirm.
  await expect.poll(() => s.deletes.length).toBe(1);
  await sheet.locator('[data-method="security-key"]').click();
  await expect(page.locator('[data-part="replace-result"]')).toHaveText('Replaced Lost phone with Passkey 2.');
  expect(s.confirms).toEqual([{ kind: 'add-method', method: 'passkey' }, { kind: 'remove-method', method: 'passkey', id: 'k1' }]);
  // Both proofs came from the security key.
  expect(finishes).toEqual([keyId.toString('base64url'), keyId.toString('base64url')]);
  await expect(page.locator('[data-part="method-list"] .x2f-list__label')).toHaveText(['Security key 1', 'Passkey 2']);
});

test('Replace: the add works but the removal fails; both stay and the result says so', async ({ page }) => {
  const ORIGIN = `http://localhost:${PORT}`;
  await base(page, { me: { methods: ['passkey', 'pgp'] } });
  const s = await replaceApi(page, [row('passkey', 'k1', 'Passkey 1'), row('pgp', 'p1', 'ABCDEF0123456789')], { removeFails: true });
  await passkeyMaker(page);
  await page.goto(`${ORIGIN}/settings/security`);
  await page.click('[data-method="passkey"] [data-part="replace"]');
  await page.locator('[data-replace-with="passkey"]').click();
  await confirmWithPgp(page);
  await expect.poll(() => s.deletes.length).toBe(1);
  await confirmWithPgp(page);
  const result = page.locator('[data-part="replace-result"]');
  await expect(result).toHaveText('Passkey 2 was added, but Passkey 1 was not removed. Both are on your account now. Remove Passkey 1 below when you are ready.');
  await expect(result).toHaveAttribute('data-tone', 'caution');
  expect(s.deletes).toStrictEqual([undefined, 't2']);
  await expect(page.locator('[data-part="method-list"] .x2f-list__label')).toHaveText(['Passkey 1', 'ABCDEF0123456789', 'Passkey 2']);
  // Three now: the old one can be removed by hand, and every row offers both (owner Jess, 30 Nov 2026).
  await expect(page.locator('[data-method="passkey"]').first().locator('[data-part="remove"]')).toBeEnabled();
  await expect(page.locator('[data-part="method-list"] [data-part="replace"]')).toHaveCount(3);
  await expect(page.locator('[data-part="method-list"] [data-part="remove"]')).toHaveCount(3);
});

// Plan 2 Task 16: the device limit, "One device at a time" (confirm-it's-you) and the approval
// sheet a logged-in device shows when a new device asks to log in.
test('Devices shows the count against the limit; One device at a time needs confirm-it’s-you', async ({ page }) => {
  await base(page, {
    sessions: [{ id: 's1', deviceLabel: 'Browser on Linux', level: 'full', createdAt: '2026-10-20T00:00:00.000Z', lastSeenAt: '2026-10-23T00:00:00.000Z', current: true }],
  });
  await page.route('**/v1/account/security/devices', json({ oneDevice: false, maxDevices: 3 }));
  await page.route('**/v1/confirm/password', json({ confirmToken: 't1' }));
  let sent: unknown = null;
  await page.route('**/v1/account/security/one-device', async (r) => {
    const body = JSON.parse(r.request().postData() ?? '{}') as { on?: boolean; confirmToken?: string };
    if (body.confirmToken === undefined) return json({ error: 'confirm-required', action: 'set-one-device' }, 403)(r);
    sent = body;
    return json({ oneDevice: true, maxDevices: 3 })(r);
  });

  await page.goto('/settings/devices');
  await expect(page.locator('[data-part="devices-count"]')).toHaveText('1 of 3 devices logged in');
  const sw = page.getByRole('switch', { name: 'One device at a time' });
  await expect(sw).toHaveAttribute('aria-checked', 'false');
  await sw.click();
  await expect(page.locator('[role="dialog"]')).toHaveCount(1);
  await page.fill('#confirm-password', 'Correct-Horse-9!');
  await page.click('[data-method="password"] >> text=Confirm');
  await expect(sw).toHaveAttribute('aria-checked', 'true');
  expect(sent).toEqual({ on: true, confirmToken: 't1' });
});

test('a logged-in device asked "Is this you?" taps the number and lets the new device in', async ({ page }) => {
  await base(page);
  const id = '22222222-2222-4222-8222-222222222222';
  await page.route('**/v1/account/approvals', json([
    { id, deviceLabel: 'Chrome on Windows', choices: [31, 47, 86], createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 120_000).toISOString(), atLimit: false, oneDevice: false, keysOffered: false },
  ]));
  let decision: unknown = null;
  await page.route(`**/v1/account/approvals/${id}`, async (r) => {
    decision = JSON.parse(r.request().postData() ?? '{}');
    return json({ outcome: 'approved' })(r);
  });
  await page.goto('/settings/security');
  const sheet = page.locator('[role="dialog"]');
  await expect(sheet).toContainText('Someone is logging in on Chrome on Windows. Is this you?');
  await sheet.locator('[data-part="approve-choice"]', { hasText: '47' }).click();
  await sheet.locator('[data-part="approve-yes"]').click();
  await expect(sheet.locator('h2')).toHaveText('Chrome on Windows is logged in');
  await expect(sheet.locator('[data-part="approve-done"]')).toBeVisible();
  expect(decision).toEqual({ choice: 47 });
  await sheet.locator('[data-part="approve-ok"]').click();
  await expect(page.locator('[role="dialog"]')).toHaveCount(0);
});

// Hold model v3 (lead hold v3 review item 3): a change from a username-and-password login answers
// 202 staged; the drafts are reviewed and submitted together, then wait 24 hours with Cancel.
const DUE = '2099-01-02T15:00:00.000Z';
const D1 = '11111111-1111-4111-8111-111111111111';
const holdView = (o: { drafts?: unknown[]; items?: unknown[] } = {}) => ({
  accountHold: null,
  changes: { count: (o.items ?? []).length, takesEffectAt: (o.items ?? []).length > 0 ? DUE : null, items: o.items ?? [] },
  drafts: o.drafts ?? [],
  changesWait: true,
});

test('a staged change is a draft: it keeps the old value, then is reviewed and submitted from Security', async ({ page }) => {
  // The logout timer that used to be this test's change is retired (session length, owner 2 Nov
  // 2026): One device at a time on Devices is the staged change now.
  await base(page);
  let view = holdView();
  await page.route('**/v1/account/hold', (r) => json(view)(r));
  await page.route('**/v1/account/security/devices', json({ oneDevice: false, maxDevices: 3 }));
  await page.route('**/v1/account/security/one-device', async (r) => {
    view = holdView({ drafts: [{ id: D1, kind: 'one-device', on: true, createdAt: DUE }] });
    return json({ status: 'staged', changeId: D1 }, 202)(r);
  });
  let submitted: unknown = null;
  await page.route('**/v1/account/hold/changes/submit', async (r) => {
    submitted = JSON.parse(r.request().postData() ?? '{}');
    view = holdView({ items: [{ id: D1, kind: 'one-device', on: true, createdAt: DUE, submittedAt: DUE, by: 'Browser on Linux', mine: true }] });
    return json({ status: 'queued', count: 1, takesEffectAt: DUE })(r);
  });
  await page.goto('/settings/devices');
  await page.locator('[data-part="one-device-toggle"]').click();
  await expect(page.locator('[data-part="staged-note"]')).toContainText('Saved as a draft. Nothing changes until you submit it.');
  await expect(page.locator('[data-part="one-device-toggle"]')).toHaveAttribute('aria-checked', 'false');

  await page.goto('/settings/security');
  const drafts = page.locator('[data-part="change-drafts"]');
  await expect(drafts.locator('[data-part="change"]')).toContainText('One device at a time');
  await expect(drafts.locator('[data-part="drafts-wait"]')).toContainText('Every change, removals included, applies after 24 h');
  await expect(drafts.locator('[data-part="drafts-stronger"]')).toContainText('Add a passkey, a security key or a PGP key');
  await drafts.locator('[data-part="drafts-submit"]').click();
  await expect(page.locator('[data-part="changes-status"]')).toHaveText('Submitted. Your changes take effect on 2 Jan 2099, 15:00 UTC.');
  expect(submitted).toEqual({ ids: [D1] });
  await expect(page.locator('[data-part="changes-waiting"] [data-part="change"]')).toContainText('Applies 2 Jan 2099, 15:00 UTC');
});

test('waiting changes (g65) are listed with their date and a countdown; untick one to cancel it, or cancel all', async ({ page }) => {
  await base(page, { me: { pendingChanges: { count: 2, takesEffectAt: DUE } } });
  const W2 = '22222222-2222-4222-8222-222222222222';
  let view = holdView({
    items: [
      { id: D1, kind: 'wallets', wallets: 1, addressEnds: ['k3Fzab'], createdAt: DUE, submittedAt: DUE, by: 'Chrome on Windows', mine: false },
      { id: W2, kind: 'password', createdAt: DUE, submittedAt: DUE, by: 'Browser on Linux', mine: true },
    ],
  });
  await page.route('**/v1/account/hold', (r) => json(view)(r));
  const deleted: string[] = [];
  await page.route('**/v1/account/hold/changes**', async (r) => {
    if (r.request().method() !== 'DELETE') return r.fallback();
    deleted.push(new URL(r.request().url()).pathname);
    view = holdView();
    return r.fulfill({ status: 204 });
  });
  // The banner on any other screen leads here.
  await page.route('**/v1/offers**', json({ offers: [] }));
  await page.goto('/settings/changes');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Account changes');
  const waiting = page.locator('[data-part="changes-waiting"]');
  await expect(waiting.locator('[data-part="waiting-when"]')).toHaveText('2 changes waiting. The next takes effect on 2 Jan 2099, 15:00 UTC');
  await expect(waiting.locator('[data-part="change"]').first()).toContainText('1 new wallet added: …k3Fzab');
  await expect(waiting.locator('[data-part="change"]').first()).toContainText('From Chrome on Windows');
  await expect(waiting.locator('[data-part="waiting-countdown"] [role="timer"]')).toBeVisible();
  await expect(waiting.locator('[data-part="waiting-approve"]')).toHaveCount(0);
  await waiting.getByRole('checkbox', { name: 'Keep the change: Payout wallets' }).uncheck();
  await waiting.locator('[data-part="waiting-cancel-unticked"]').click();
  await expect.poll(() => deleted).toEqual([`/v1/account/hold/changes/${D1}`]);

  view = holdView({ items: [{ id: W2, kind: 'password', createdAt: DUE, submittedAt: DUE, by: 'Browser on Linux', mine: true }] });
  await page.reload();
  await page.locator('[data-part="waiting-cancel-all"]').click();
  const sheet = page.locator('[role="dialog"]');
  await expect(sheet).toContainText('Cancel this change?');
  await sheet.locator('[data-part="cancel-yes"]').click();
  await expect(page.locator('[data-part="changes-status"]')).toHaveText('Cancelled. Nothing on your account changed.');
  expect(deleted.at(-1)).toBe('/v1/account/hold/changes');
});

test('G58: a strong login during the wait sees the changes and can approve them now', async ({ page }) => {
  await base(page, { me: { pendingChanges: { count: 1, takesEffectAt: DUE }, changesWait: false } });
  let view = { ...holdView({ items: [{ id: D1, kind: 'password', createdAt: DUE, submittedAt: DUE, by: 'Browser on Linux', mine: false }] }), changesWait: false };
  await page.route('**/v1/account/hold', (r) => json(view)(r));
  let approved: unknown = null;
  await page.route('**/v1/account/hold/changes/approve', async (r) => {
    approved = JSON.parse(r.request().postData() ?? '{}');
    view = { ...holdView(), changesWait: false };
    return json({ status: 'applied' })(r);
  });
  await page.goto('/settings/changes');
  const waiting = page.locator('[data-part="changes-waiting"]');
  await expect(waiting.locator('[data-part="waiting-strong"]')).toContainText('you can approve these changes now');
  await expect(waiting.locator('[data-part="change"]')).toContainText('After A new password');
  await expect(waiting.locator('[data-part="waiting-make-changes"]')).toHaveText('Make changes');
  await waiting.locator('[data-part="waiting-approve"]').click();
  await expect(page.locator('[data-part="changes-status"]')).toHaveText('Approved. Your changes have been applied.');
  expect(approved).toEqual({ ids: [D1] });
});

test('the banner shows waiting changes on other screens; a team member sees none of it, only the hold view their rights allow (owner p4-8)', async ({ page }) => {
  await base(page, { me: { pendingChanges: { count: 1, takesEffectAt: DUE } } });
  await page.goto('/settings/devices');
  const banner = page.locator('[data-part="changes-banner-pending"]');
  await expect(banner).toHaveText('1 change takes effect on 2 Jan 2099, 15:00 UTC Review changes');
  await banner.getByRole('link', { name: 'Review changes' }).click();
  await expect(page).toHaveURL(/\/settings\/changes$/);

  await page.unroute('**/v1/account/me');
  await page.route('**/v1/account/me', json(overview({ member: { name: 'Aurora', roles: ['trades'] }, pendingChanges: null })));
  await page.goto('/settings/changes');
  await expect(page.locator('[data-screen="account-changes"]')).toBeVisible();
  await expect(page.locator('[data-owner-only]')).toHaveCount(0);
  await expect(page.locator('[data-part="changes-banner"]')).toHaveCount(0);
});

test('a new recovery code is shown once, after the reminder, and must be written down', async ({ page }) => {
  await base(page, { me: { recoveryCodeToShow: true } });
  let reveals = 0;
  await page.route('**/v1/account/recovery-code/reveal', (r) => {
    reveals += 1;
    return json({ code: 'K7QM4XD2VT9BHP3A' })(r);
  });
  await page.goto('/settings/devices');
  await page.locator('[data-part="changes-banner-code"]').getByRole('link', { name: 'Go to Security' }).click();
  const card = page.locator('[data-part="new-recovery-code"]');
  await expect(card).toContainText('only an emergency way back in');
  await card.locator('[data-part="new-code-show"]').click();
  await expect(card.locator('[data-part="new-code"]')).toHaveValue('K7QM 4XD2\nVT9B HP3A');
  await expect(card).toContainText('You will not see it again.');
  await expect(card.locator('[data-part="new-code-done"]')).toBeDisabled();
  await card.locator('input[type="checkbox"]').check();
  await card.locator('[data-part="new-code-done"]').click();
  await expect(card).toHaveCount(0);
  expect(reveals).toBe(1);
});

// C2-D1: the LoginApprove and Devices boards at phone sizes: no sideways scroll, every control
// tappable, and the board's 44 px targets (number tiles, device cards, switch, row buttons, back).
async function expectAtLeast44(page: Page, selector: string): Promise<void> {
  const boxes = await page.locator(selector).evaluateAll((els) =>
    els.filter((e) => (e as HTMLElement).checkVisibility()).map((e) => ({ s: e.outerHTML.slice(0, 80), ...e.getBoundingClientRect().toJSON() as { width: number; height: number } })),
  );
  expect(boxes.length, selector).toBeGreaterThan(0);
  for (const b of boxes) expect(Math.min(b.width, b.height), b.s).toBeGreaterThanOrEqual(44);
}

for (const viewport of PHONE_VIEWPORTS) {
  test(`Devices and sessions at ${viewport}: phone layout, 44 px targets, the switch and named Log out buttons`, async ({ page }) => {
    await base(page, {
      sessions: [
        { id: 's1', deviceLabel: 'Browser on Linux', level: 'full', createdAt: '2026-10-20T00:00:00.000Z', lastSeenAt: new Date().toISOString(), current: true, member: null },
        { id: 's2', deviceLabel: 'Chrome on Android', level: 'full', createdAt: '2026-10-21T00:00:00.000Z', lastSeenAt: new Date(Date.now() - 7_200_000).toISOString(), current: false, member: null },
        { id: 's3', deviceLabel: 'Safari on macOS', level: 'full', createdAt: '2026-10-21T00:00:00.000Z', lastSeenAt: new Date(Date.now() - 1_500_000).toISOString(), current: false, member: 'desk_ana' },
      ],
    });
    await page.route('**/v1/account/security/devices', json({ oneDevice: false, maxDevices: 3 }));
    await setPhone(page, viewport);
    await page.goto('/settings/devices');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Devices and sessions');
    await expect(page.locator('[data-part="devices-count"]')).toHaveText('3 of 3 devices logged in');
    await expect(page.getByRole('button', { name: 'Log out Chrome on Android' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Log out desk_ana on Safari on macOS' })).toBeVisible();
    await expectPhoneLayout(page);
    await expectAtLeast44(page, '[aria-label="Back to settings"], [role="switch"], [data-part="end-session"], [data-part="end-others"], [data-part="end-team"]');
    // The two "Log out all" buttons span their panel (Devices board), whatever other screens' panels do.
    for (const part of ['end-others', 'end-team']) {
      const gap = await page.locator(`[data-part="${part}"]`).evaluate((b) => {
        const p = b.parentElement!;
        const cs = getComputedStyle(p);
        const inner = p.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
        return Math.abs(inner - b.getBoundingClientRect().width);
      });
      expect(gap, part).toBeLessThan(1);
    }
    // The back control is the first thing a keyboard reaches.
    await page.keyboard.press('Tab');
    await expect(page.locator(':focus')).toHaveAttribute('aria-label', 'Back to settings');
  });

  test(`the "Is this you?" sheet at ${viewport}: phone layout, 44 px tiles and cards, arrow keys pick a number`, async ({ page }) => {
    await base(page);
    const id = '22222222-2222-4222-8222-222222222222';
    await page.route('**/v1/account/approvals', json([
      { id, deviceLabel: 'Chrome on Windows', choices: [31, 47, 86], createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 120_000).toISOString(), atLimit: true, oneDevice: false, keysOffered: false },
    ]));
    await page.route('**/v1/account/security/devices', json({ oneDevice: false, maxDevices: 3 }));
    await page.route(`**/v1/account/approvals/${id}`, json({
      error: 'too-many-devices',
      sessions: [
        { id: 's1', deviceLabel: 'Browser on Linux', lastSeenAt: new Date().toISOString(), current: true },
        { id: 's2', deviceLabel: 'Chrome on Android', lastSeenAt: new Date(Date.now() - 3 * 86_400_000).toISOString(), current: false },
      ],
    }, 409));
    await setPhone(page, viewport);
    await page.goto('/settings/security');
    const sheet = page.getByRole('dialog', { name: 'Someone is logging in on Chrome on Windows. Is this you?' });
    await expect(sheet).toBeVisible();
    await expect(sheet.getByRole('button', { name: 'Close' })).toHaveCount(0);
    await expectPhoneLayout(page);
    await expectAtLeast44(page, '[role="dialog"] .x2f-choice, [role="dialog"] [data-part="approve-yes"], [role="dialog"] [data-part="approve-block"]');
    const group = sheet.getByRole('radiogroup', { name: "If it's you, tap the number shown on the new device" });
    await group.getByRole('radio', { name: '31' }).check();
    await page.keyboard.press('ArrowRight');
    await expect(group.getByRole('radio', { name: '47' })).toBeChecked();
    await sheet.locator('[data-part="approve-yes"]').click();
    const choose = page.getByRole('dialog', { name: 'Choose a device to log out' });
    await expect(choose).toBeVisible();
    await expect(page.locator('[data-part="cant-do-that"]')).toHaveCount(0);
    await expect(choose.getByRole('radiogroup', { name: 'Device to log out' }).getByRole('radio')).toHaveCount(2);
    await expectAtLeast44(page, '[role="dialog"] .x2f-choice');
    await expectPhoneLayout(page);
  });
}

test('owner Jess, 28 Nov 2026: after "Finish on another device", a login with one passkey lands on Security to add the second login method', async ({ page }) => {
  // The API answers this login's session as setup-only (an account made without a password, one
  // login method; apps/api auth/setupOnly.ts), and every other route 403 second-method-required.
  await page.route('**/v1/**', json({ error: 'second-method-required' }, 403));
  await base(page, {
    me: { methods: ['passkey'], setupOnly: true },
    methods: [{ type: 'passkey', id: 'k1', label: 'Passkey 1', createdAt: null, lastUsedAt: null }],
  });
  await page.route('**/v1/account/hold', json({ level: 'none', count: 0, changes: [] }));
  await page.route('**/v1/wallets/rule', json({ firstWallet: true, strongMethods: [], password: 'immediate', waitHours: 24 }));
  await page.goto('/post');
  await expect(page).toHaveURL(/\/settings\/security$/);
  const note = page.locator('[data-part="setup-only"]');
  await expect(note).toContainText('Add a second way to log in');
  await expect(note).toContainText('Every X2F account sets up at least two login methods.');
  await expect(note).not.toContainText('password');
  await expect(page.locator('[data-add="passkey"]')).toBeVisible();
  await expect(page.locator('[data-add="security-key"]')).toBeVisible();
  await expect(page.locator('[data-part="devices-link"]')).toHaveCount(0);
});
