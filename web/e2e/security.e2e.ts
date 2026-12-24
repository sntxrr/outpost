import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { admin, expect, expireStepUp, newTestContext, openUserMenu, post, test, timeStep, totp, trackCSPViolations } from './instance';

const iPhone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1';

test('Security fits on one screen, with every change in a dialog', async ({ page, browser, context, origin }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);
  // A second session, signed in from a phone.
  const phone = await newTestContext(browser, { baseURL: origin, userAgent: iPhone });
  try {
    await post(phone, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/me/app-passwords', { label: 'Laptop calendar', access: 'read_only' });

    await page.goto('/settings/security');
    // No form is open until asked for, and App passwords now lives under Connected apps.
    await expect(page.getByRole('heading', { name: 'Signing in' })).toBeVisible();
    await expect(page.getByRole('region', { name: 'App passwords' })).toHaveCount(0);
    await expect(page.getByRole('form')).toHaveCount(0);
    await expect(page.getByRole('textbox')).toHaveCount(0);
    expect(await page.evaluate(() => document.querySelector('.settings-content')!.getBoundingClientRect().height)).toBeLessThan(1300);

    // Sessions read as devices. Only the current one says "This device", and
    // it comes first; the server's own address names no place.
    const sessions = page.getByRole('region', { name: 'Signed-in devices' });
    const rows = sessions.getByTestId('session-row');
    await expect(rows).toHaveCount(2);
    await expect(rows.first().getByRole('strong')).toHaveText(process.platform === 'darwin' ? 'Chrome on Mac' : 'Chrome on Linux');
    await expect(rows.first().locator('p')).toHaveText('This device · Active now');
    await expect(rows.first().getByRole('button', { name: 'Sign out of this device' })).toBeVisible();
    await expect(rows.filter({ hasText: 'Safari on iPhone' }).locator('p')).toHaveText('Last active just now');
    await expect(rows.filter({ hasText: 'Safari on iPhone' }).getByRole('button', { name: 'Sign out', exact: true })).toBeVisible();
    await expect(sessions.getByText('This device', { exact: true })).toHaveCount(1);
    await expect(sessions).not.toContainText('This computer');
    await expect(sessions).not.toContainText('::1');
    await sessions.getByRole('button', { name: 'Sign out of other devices' }).click();
    await page.getByRole('dialog', { name: 'Sign out of other devices?' }).getByRole('button', { name: 'Sign out of other devices' }).click();
    await expect(page.getByTestId('toast').filter({ hasText: 'Signed out of other devices' })).toBeVisible();
    await expect(rows).toHaveCount(1);
    await expect(sessions.getByRole('button', { name: 'Sign out of other devices' })).toHaveCount(0);
    expect((await phone.request.get(origin + '/api/v1/me')).status()).toBe(401);

    // Password: a dialog that keeps the sign-out choice.
    const changeButton = page.getByRole('button', { name: 'Change password' });
    await changeButton.click();
    const password = page.getByRole('dialog', { name: 'Change password' });
    await expect(password.getByRole('checkbox', { name: 'Sign out of other devices' })).toBeChecked();
    await password.getByLabel('Current password').fill(admin.password);
    await password.getByLabel('New password').fill('outpost smoke admin password 2');
    await password.getByRole('button', { name: 'Change password' }).click();
    await expect(page.getByTestId('toast').filter({ hasText: 'Password changed' })).toBeVisible();
    await expect(password).toHaveCount(0);
    await expect(changeButton).toBeFocused();

    // Two-step verification: set up, then manage.
    const totpRow = page.getByTestId('totp-settings');
    await expect(totpRow).toContainText('Off');
    await totpRow.getByRole('button', { name: 'Set up' }).click();
    const twoStep = page.getByRole('dialog', { name: 'Two-step verification' });
    await twoStep.getByRole('button', { name: 'Continue' }).click();
    const secret = await twoStep.getByRole('textbox', { name: 'Authenticator setup key' }).inputValue();
    await twoStep.getByRole('textbox', { name: /code/i }).fill(totp(secret, timeStep()));
    await twoStep.getByRole('button', { name: 'Turn on' }).click();
    await expect(twoStep.getByTestId('recovery-codes')).toBeVisible();
    await twoStep.getByRole('button', { name: 'Done' }).click();
    await expect(totpRow).toContainText('On ·');
    await totpRow.getByRole('button', { name: 'Manage' }).click();
    await expect(twoStep.getByRole('button', { name: 'New recovery codes' })).toBeVisible();
    await expect(twoStep.getByRole('button', { name: 'Turn off' })).toBeVisible();
    await twoStep.getByRole('button', { name: 'Close dialog' }).click();

    // App passwords live under Connected apps: list with access and dates, create shows the password once.
    const settingsNav = page.getByRole('navigation', { name: 'User Settings sections' });
    await settingsNav.getByRole('link', { name: 'Connected apps' }).click();
    await expect(page).toHaveURL(origin + '/settings/connected-apps');
    await expect(page.getByRole('heading', { level: 1, name: 'Connected apps', exact: true })).toBeVisible();
    const passwords = page.getByRole('region', { name: 'App passwords' });
    await expect(passwords.getByTestId('app-password-row')).toContainText('Laptop calendarRead only · Created just now · Never used');
    await expect(passwords.getByRole('textbox')).toHaveCount(0);
    await passwords.getByRole('button', { name: 'Create app password' }).click();
    const create = page.getByRole('dialog', { name: 'Create app password' });
    await create.getByLabel('Device name').fill('Phone contacts');
    await create.getByRole('button', { name: 'Create', exact: true }).click();
    const shown = page.getByRole('dialog', { name: 'App password created' });
    await expect(shown.getByRole('textbox', { name: 'New App Password' })).toHaveValue(/\S{16,}/);
    await shown.getByRole('button', { name: 'Done' }).click();
    const row = passwords.getByTestId('app-password-row').filter({ hasText: 'Phone contacts' });
    await expect(row).toContainText('Read and write');
    await expect(page.getByText(/shown only once/)).toHaveCount(0);
    await page.reload();
    await expect(row).toBeVisible();
    await expect(page.getByRole('textbox', { name: 'New App Password' })).toHaveCount(0);
    await row.getByRole('button', { name: 'Rename Phone contacts' }).click();
    const rename = page.getByRole('dialog', { name: 'Rename app password' });
    await rename.getByLabel('Device name').fill('Pixel contacts');
    await rename.getByRole('button', { name: 'Save' }).click();
    await expect(rename).toHaveCount(0);
    const renamed = passwords.getByTestId('app-password-row').filter({ hasText: 'Pixel contacts' });
    await renamed.getByRole('button', { name: 'Revoke' }).click();
    await page.getByRole('dialog', { name: 'Revoke Pixel contacts?' }).getByRole('button', { name: 'Revoke' }).click();
    await expect(page.getByTestId('toast').filter({ hasText: 'Revoked Pixel contacts' })).toBeVisible();
    await expect(renamed).toHaveCount(0);

    // Recent activity on Security names what happened, and View all opens the full list.
    await settingsNav.getByRole('link', { name: 'Security' }).click();
    await expect(page).toHaveURL(origin + '/settings/security');
    const activity = page.getByRole('region', { name: 'Recent activity' });
    await expect(activity).toContainText('Revoked an app password');
    await expect(activity).toContainText('Turned on two-step verification');
    await expect(activity.getByRole('listitem')).toHaveCount(5);
    await activity.getByRole('link', { name: 'View all' }).click();
    await expect(page).toHaveURL(origin + '/settings/security/activity');
    await expect(page.getByTestId('security-activity')).toContainText('Changed password');
    await page.getByTestId('security-back').click();
    await expect(page).toHaveURL(origin + '/settings/security');
  } finally {
    await phone.close();
  }
});

test('Security activity auto-loads subsequent pages on scroll without a Load more button, recovers via Try again, and fits all Surface styles', async ({
  page,
  context,
  origin,
  dataDir,
}) => {
  // Each two-line row (with client IP) is ~68px tall, so 25 rows (~1700px) keep ListEnd well below 600px + 600px load-ahead.
  await page.setViewportSize({ width: 1280, height: 600 });
  await post(context, origin, '/auth/setup', admin);
  const meRes = await context.request.get(`${origin}/api/v1/me`);
  expect(meRes.ok()).toBe(true);
  const me = (await meRes.json()) as { id: string; workspace_id: string };

  const seeded = 55;
  let totalCount = 0;
  const database = new DatabaseSync(join(dataDir, 'outpost.db'));
  try {
    database.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE');
    const insert = database.prepare(
      `INSERT INTO audit_logs (id, workspace_id, actor_type, actor_id, action, client_ip, metadata_json, created_at)
       VALUES (?, ?, 'user', ?, 'auth.login', '203.0.113.10', '{}', ?)`,
    );
    for (let i = 1; i <= seeded; i++) {
      const id = `aud_01942228-0000-7000-8000-${String(i).padStart(12, '0')}`;
      const createdAt = new Date(Date.UTC(2026, 0, 1, 12, 0, i)).toISOString();
      insert.run(id, me.workspace_id, me.id, createdAt);
    }
    const row = database
      .prepare(
        `SELECT COUNT(*) AS count FROM audit_logs
         WHERE workspace_id = ? AND (action LIKE 'auth.%' OR action LIKE 'app_password.%' OR action LIKE 'share.%')`,
      )
      .get(me.workspace_id) as { count: number };
    totalCount = row.count;
    database.exec('COMMIT');
  } finally {
    database.close();
  }
  expect(totalCount).toBeGreaterThan(50);

  let page3Cursor: string | null = null;
  let failPage3 = true;
  let page3FailureCount = 0;

  await page.route(
    (url) => url.pathname === '/api/v1/me/security/activity' && url.searchParams.has('cursor'),
    async (route) => {
      const cursor = new URL(route.request().url()).searchParams.get('cursor');
      if (page3Cursor === null) {
        const response = await route.fetch();
        const json = (await response.json()) as { next_cursor?: string | null };
        page3Cursor = json.next_cursor ?? null;
        await route.fulfill({ response });
        return;
      }
      if (cursor === page3Cursor && failPage3) {
        page3FailureCount += 1;
        await route.fulfill({
          status: 500,
          contentType: 'application/problem+json',
          body: '{"title":"Internal Server Error","status":500}',
        });
        return;
      }
      await route.continue().catch(() => {});
    },
  );

  await page.goto('/settings/security/activity');
  const section = page.getByTestId('security-activity');
  const rows = section.locator('.security-activity-row');
  const listEnd = section.getByTestId('security-activity-list-end');

  await expect(rows).toHaveCount(25);
  await expect(section.getByRole('button', { name: /Load more/i })).toHaveCount(0);
  await expect(listEnd).toHaveText('Loading more…');

  // Scrolling to the end auto-loads page 2 (25 -> 50 rows) with no manual button click.
  await listEnd.scrollIntoViewIfNeeded();
  await expect(rows).toHaveCount(50);
  await expect(listEnd).toHaveText('Loading more…');
  expect(page3Cursor).toBeTruthy();
  expect(page3FailureCount).toBe(0);

  // Scrolling to page 3 triggers a failed fetch: loaded rows stay intact, inline error + Try again appear,
  // and no retry loop occurs (QueryClient's default retry: 1 runs 1 initial attempt + 1 retry = 2).
  await listEnd.scrollIntoViewIfNeeded();
  await expect(listEnd).toContainText('Could not load more.');
  await expect(listEnd.getByRole('button', { name: 'Try again' })).toBeVisible();
  await expect(rows).toHaveCount(50);
  await expect(section.getByRole('alert')).toHaveCount(0);
  expect(page3FailureCount).toBe(2);

  // Verify the inline error and Try again state render cleanly across all Surface styles in Light and Dark modes.
  for (const surface of ['inset', 'hybrid', 'flat'] as const) {
    for (const mode of ['light', 'dark'] as const) {
      await page.evaluate(
        ([s, m]) => {
          document.documentElement.dataset.surface = s;
          document.documentElement.dataset.mode = m;
        },
        [surface, mode] as const,
      );
      await expect(listEnd.getByRole('button', { name: 'Try again' })).toBeVisible();
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(overflow, `${surface}/${mode} overflow`).toBeLessThanOrEqual(0);
    }
  }

  // Allowing page 3 and clicking Try again loads the remaining events and clears ListEnd.
  failPage3 = false;
  await listEnd.getByRole('button', { name: 'Try again' }).click();
  await expect(rows).toHaveCount(totalCount);
  await expect(listEnd).toHaveCount(0);
  expect(page3FailureCount).toBe(2);
});

test.describe('Mobile Pairing QR and unified Signed-in devices', () => {
  test.use({ preSeedAdmin: true });

  test('Connect mobile app enforces Step-up, renders & regenerates QR, honors SQLite expiry, and manages phones in Signed-in devices', async ({
    page,
    context,
    origin,
    dataDir,
  }) => {
    await page.setViewportSize({ width: 1280, height: 860 });
    await post(context, origin, '/auth/setup', admin);
    expireStepUp(dataDir);

    await page.goto('/settings/security');
    const connectButton = page.getByRole('button', { name: 'Connect mobile app' });
    await expect(connectButton).toBeVisible();

    // 1. Expired Step-up prompts for password verification before showing the QR code.
    await connectButton.click();
    const stepUpDialog = page.getByTestId('step-up-dialog');
    await expect(stepUpDialog).toBeVisible();

    const firstPairingPromise = page.waitForResponse(
      (res) => res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/v1/me/security/mobile-pairing' && res.status() === 201,
    );
    await stepUpDialog.getByLabel('Current password').fill(admin.password);
    await stepUpDialog.getByRole('button', { name: 'Verify and continue' }).click();

    const firstPairing = (await (await firstPairingPromise).json()) as {
      version: number;
      instance_url: string;
      code: string;
      expires_at: string;
    };
    expect(firstPairing.version).toBe(1);
    expect(firstPairing.code).toBeTruthy();

    const dialog = page.getByTestId('mobile-pairing-dialog');
    await expect(dialog).toBeVisible();
    const qrSvg = dialog.getByTestId('mobile-pairing-qr');
    await expect(qrSvg).toBeVisible();
    const firstPath = await qrSvg.locator('path').getAttribute('d');
    expect(firstPath).toBeTruthy();
    await expect(dialog.getByTestId('mobile-pairing-countdown')).toContainText(/Expires in [12]:\d{2}/);
    await expect(dialog.getByTestId('mobile-pairing-instance')).toContainText(firstPairing.instance_url);

    // Direct App Store and Google Play download links sit beside the pairing QR code.
    const appStoreLink = dialog.getByTestId('mobile-pairing-app-store');
    const googlePlayLink = dialog.getByTestId('mobile-pairing-google-play');
    await expect(appStoreLink).toBeVisible();
    await expect(appStoreLink).toHaveText('App Store');
    await expect(appStoreLink).toHaveAttribute('href', 'https://apps.apple.com/app/id6850414235');
    await expect(appStoreLink).toHaveAttribute('target', '_blank');
    await expect(appStoreLink).toHaveAttribute('rel', 'noopener noreferrer');
    await expect(googlePlayLink).toBeVisible();
    await expect(googlePlayLink).toHaveText('Google Play');
    await expect(googlePlayLink).toHaveAttribute('href', 'https://play.google.com/store/apps/details?id=com.tumbleweedlabs.outpost');
    await expect(googlePlayLink).toHaveAttribute('target', '_blank');
    await expect(googlePlayLink).toHaveAttribute('rel', 'noopener noreferrer');

    // Verify all 3 Surface styles are visually distinct in Light & Dark modes on desktop,
    // while keeping the QR frame pure white in Dark mode.
    const desktopStageRadii = new Set<string>();
    const desktopStoreRadii = new Set<string>();
    for (const surface of ['inset', 'hybrid', 'flat'] as const) {
      for (const mode of ['light', 'dark'] as const) {
        await page.evaluate(([s, m]) => {
          document.documentElement.dataset.surface = s;
          document.documentElement.dataset.mode = m;
        }, [surface, mode] as const);
        await expect(qrSvg).toBeVisible();
        await expect(appStoreLink).toBeVisible();
        await expect(googlePlayLink).toBeVisible();
        const qrBg = await dialog.locator('.mobile-pairing-qr-frame').evaluate((el) => getComputedStyle(el).backgroundColor);
        expect(qrBg, `${surface}/${mode} QR frame stays white`).toBe('rgb(255, 255, 255)');
        if (mode === 'light') {
          const radius = await dialog.locator('.mobile-pairing-stage').evaluate((el) => getComputedStyle(el).borderRadius);
          desktopStageRadii.add(radius);
          desktopStoreRadii.add(await appStoreLink.evaluate((el) => getComputedStyle(el).borderRadius));
        }
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        expect(overflow, `${surface}/${mode} pairing dialog overflow`).toBeLessThanOrEqual(0);
      }
    }
    expect(desktopStageRadii.size, 'inset, hybrid, and flat pairing stage styles are visually distinct').toBe(3);
    expect(desktopStoreRadii.size, 'inset, hybrid, and flat store link styles are visually distinct').toBe(3);

    // Verify single phone look on narrow viewport: data-surface="phone" and hairline dividers (no card) identical across all 3 saved Surface styles.
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator('html')).toHaveAttribute('data-surface', 'phone');
    for (const surface of ['inset', 'hybrid', 'flat'] as const) {
      await page.evaluate((s) => {
        localStorage.setItem('outpost.appearance', JSON.stringify({ theme: 'graphite', mode: 'light', surface: s }));
        window.dispatchEvent(new StorageEvent('storage', { key: 'outpost.appearance' }));
      }, surface);
      await expect(page.locator('html')).toHaveAttribute('data-surface', 'phone');
      await expect(qrSvg).toBeVisible();
      await expect(appStoreLink).toBeVisible();
      await expect(googlePlayLink).toBeVisible();
      const stageStyle = await dialog.locator('.mobile-pairing-stage').evaluate((el) => {
        const cs = getComputedStyle(el);
        return { radius: cs.borderRadius, bg: cs.backgroundColor, borderLeft: cs.borderLeftWidth };
      });
      expect(stageStyle, `phone look ignores saved surface=${surface}`).toEqual({
        radius: '0px',
        bg: 'rgba(0, 0, 0, 0)',
        borderLeft: '0px',
      });
      expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
    }
    await page.setViewportSize({ width: 1280, height: 860 });
    await expect(page.locator('html')).not.toHaveAttribute('data-surface', 'phone');

    // 2. Regenerate replaces the QR code and invalidates the previous unused code server-side.
    const secondPairingPromise = page.waitForResponse(
      (res) => res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/v1/me/security/mobile-pairing' && res.status() === 201,
    );
    await dialog.getByTestId('mobile-pairing-regenerate').click();
    const secondPairing = (await (await secondPairingPromise).json()) as typeof firstPairing;
    expect(secondPairing.code).not.toBe(firstPairing.code);
    await expect.poll(() => qrSvg.locator('path').getAttribute('d')).not.toBe(firstPath);

    const staleExchange = await context.request.post(`${origin}/api/v1/auth/mobile-pairing/exchange`, {
      data: {
        code: firstPairing.code,
        device_name: 'Stale Phone',
        device_platform: 'ios',
        mobile_protocol_revision: 1,
      },
    });
    expect(staleExchange.ok()).toBe(false);

    // 3. Backdate mobile_pairing_codes.expires_at in SQLite (zero sleeps) and prove server rejects expired code.
    const db = new DatabaseSync(join(dataDir, 'outpost.db'));
    try {
      db.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE');
      const changed = db.prepare(`UPDATE mobile_pairing_codes SET expires_at = '2020-01-01T00:00:00Z'`).run().changes;
      expect(Number(changed)).toBeGreaterThanOrEqual(1);
      db.exec('COMMIT');
    } finally {
      db.close();
    }
    const expiredExchange = await context.request.post(`${origin}/api/v1/auth/mobile-pairing/exchange`, {
      data: {
        code: secondPairing.code,
        device_name: 'Expired Phone',
        device_platform: 'ios',
        mobile_protocol_revision: 1,
      },
    });
    expect(expiredExchange.ok()).toBe(false);

    // 4. Verify the dialog's expired UI state cleanly without any sleep.
    let expireOnce = true;
    await page.route('**/api/v1/me/security/mobile-pairing', async (route) => {
      if (expireOnce && route.request().method() === 'POST') {
        expireOnce = false;
        const response = await route.fetch();
        const body = (await response.json()) as typeof firstPairing;
        await route.fulfill({
          response,
          json: { ...body, expires_at: '2020-01-01T00:00:00Z' },
        });
        return;
      }
      await route.continue();
    });
    await dialog.getByTestId('mobile-pairing-regenerate').click();
    await expect(dialog.getByTestId('mobile-pairing-expired')).toBeVisible();
    await expect(dialog.getByTestId('mobile-pairing-qr')).toHaveCount(0);
    await page.unroute('**/api/v1/me/security/mobile-pairing');

    // 5. Regenerate a fresh code, redeem it as a phone, close dialog, and verify unified Signed-in devices.
    const thirdPairingPromise = page.waitForResponse(
      (res) => res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/v1/me/security/mobile-pairing' && res.status() === 201,
    );
    await dialog.getByTestId('mobile-pairing-regenerate').click();
    const thirdPairing = (await (await thirdPairingPromise).json()) as typeof firstPairing;
    await expect(dialog.getByTestId('mobile-pairing-qr')).toBeVisible();

    const exchangeRes = await context.request.post(`${origin}/api/v1/auth/mobile-pairing/exchange`, {
      data: {
        code: thirdPairing.code,
        device_name: "Maya's iPhone 16",
        device_platform: 'ios',
        app_version: '0.2.0',
        mobile_protocol_revision: 1,
      },
    });
    expect(exchangeRes.ok(), `pairing exchange failed: ${exchangeRes.status()} ${await exchangeRes.text()}`).toBe(true);
    const mobileTokens = (await exchangeRes.json()) as { access_token: string; refresh_token: string; family_id: string };
    expect(mobileTokens.access_token).toBeTruthy();
    expect(mobileTokens.family_id).toBeTruthy();

    // Seed a non-loopback last_client_ip on the mobile family so the IP column/detail is also proven end-to-end.
    const ipDb = new DatabaseSync(join(dataDir, 'outpost.db'));
    try {
      ipDb.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE');
      const updated = ipDb.prepare(`UPDATE oauth_families SET last_client_ip = '203.0.113.42' WHERE id = ?`).run(mobileTokens.family_id).changes;
      expect(Number(updated)).toBe(1);
      ipDb.exec('COMMIT');
    } finally {
      ipDb.close();
    }

    await dialog.getByRole('button', { name: 'Done' }).click();
    await expect(dialog).toHaveCount(0);

    const sessions = page.getByRole('region', { name: 'Signed-in devices' });
    const rows = sessions.getByTestId('session-row');
    await expect(rows).toHaveCount(2);

    const browserRow = rows.first();
    await expect(browserRow).toHaveAttribute('data-kind', 'browser');
    await expect(browserRow).toHaveAttribute('data-current', 'true');
    await expect(browserRow.getByTestId('device-kind')).toHaveText('Browser');

    const mobileRow = rows.filter({ hasText: "Maya's iPhone 16" });
    await expect(mobileRow).toHaveAttribute('data-kind', 'mobile');
    await expect(mobileRow.getByTestId('device-kind')).toHaveText('Mobile app');
    await expect(mobileRow.locator('p')).toContainText('iOS · Last active just now · 203.0.113.42');

    // Remote sign-out of the mobile device revokes its token immediately.
    await mobileRow.getByRole('button', { name: 'Sign out', exact: true }).click();
    await page.getByRole('dialog', { name: "Sign out Maya's iPhone 16?" }).getByRole('button', { name: 'Sign out' }).click();
    await expect(rows).toHaveCount(1);
    const revokedMe = await context.request.get(`${origin}/api/v1/me`, {
      headers: { Authorization: `Bearer ${mobileTokens.access_token}` },
    });
    expect(revokedMe.status()).toBe(401);

    // 6. "Sign out of other devices" revokes paired mobile phones as well as browsers.
    const pairMobile = async (name: string, platform: string) => {
      const createRes = await context.request.post(`${origin}/api/v1/me/security/mobile-pairing`, {
        headers: { Origin: origin },
      });
      expect(createRes.status()).toBe(201);
      const created = (await createRes.json()) as typeof firstPairing;
      const exRes = await context.request.post(`${origin}/api/v1/auth/mobile-pairing/exchange`, {
        data: { code: created.code, device_name: name, device_platform: platform, mobile_protocol_revision: 1 },
      });
      expect(exRes.ok()).toBe(true);
      return (await exRes.json()) as { access_token: string };
    };

    const bulkSignOutPhone = await pairMobile('iPad Bulk Signout', 'ios');
    await page.reload();
    await expect(rows.filter({ hasText: 'iPad Bulk Signout' })).toBeVisible();
    await sessions.getByRole('button', { name: 'Sign out of other devices' }).click();
    await page.getByRole('dialog', { name: 'Sign out of other devices?' }).getByRole('button', { name: 'Sign out of other devices' }).click();
    await expect(page.getByTestId('toast').filter({ hasText: 'Signed out of other devices' })).toBeVisible();
    await expect(rows).toHaveCount(1);
    expect((await context.request.get(`${origin}/api/v1/me`, {
      headers: { Authorization: `Bearer ${bulkSignOutPhone.access_token}` },
    })).status()).toBe(401);

    // 7. Password change: unticked keeps mobile signed in; ticked revokes mobile device too.
    const keptPhone = await pairMobile('Pixel 9 Keep', 'android');
    await page.reload();
    await expect(rows.filter({ hasText: 'Pixel 9 Keep' })).toBeVisible();
    await expect(rows.filter({ hasText: 'Pixel 9 Keep' }).locator('p')).toContainText('Android · Last active');

    // Change password with "Sign out of other devices" unticked -> phone stays signed in.
    await page.getByRole('button', { name: 'Change password' }).click();
    const pwDialog = page.getByRole('dialog', { name: 'Change password' });
    await pwDialog.getByLabel('Current password').fill(admin.password);
    await pwDialog.getByLabel('New password').fill('outpost mobile pw change 2');
    await pwDialog.getByRole('checkbox', { name: 'Sign out of other devices' }).uncheck();
    await pwDialog.getByRole('button', { name: 'Change password' }).click();
    await expect(page.getByTestId('toast').filter({ hasText: 'Password changed' })).toBeVisible();
    await expect(rows.filter({ hasText: 'Pixel 9 Keep' })).toBeVisible();
    expect((await context.request.get(`${origin}/api/v1/me`, {
      headers: { Authorization: `Bearer ${keptPhone.access_token}` },
    })).status()).toBe(200);

    // Change password with "Sign out of other devices" ticked -> phone is revoked and removed.
    await page.getByRole('button', { name: 'Change password' }).click();
    await pwDialog.getByLabel('Current password').fill('outpost mobile pw change 2');
    await pwDialog.getByLabel('New password').fill('outpost mobile pw change 3');
    await expect(pwDialog.getByRole('checkbox', { name: 'Sign out of other devices' })).toBeChecked();
    await pwDialog.getByRole('button', { name: 'Change password' }).click();
    await expect(rows).toHaveCount(1);
    expect((await context.request.get(`${origin}/api/v1/me`, {
      headers: { Authorization: `Bearer ${keptPhone.access_token}` },
    })).status()).toBe(401);
  });

  test('Mobile pairing dialog transitions live from active QR to expired state and announces expiry when clock advances', async ({
    page,
    context,
    origin,
  }) => {
    await post(context, origin, '/auth/setup', admin);
    await page.clock.install();
    await page.goto('/settings/security');

    await page.getByRole('button', { name: 'Connect mobile app' }).click();
    const dialog = page.getByTestId('mobile-pairing-dialog');
    await expect(dialog.getByTestId('mobile-pairing-qr')).toBeVisible();
    await expect(dialog.getByTestId('mobile-pairing-countdown')).toContainText(/Expires in [12]:\d{2}/);

    // Fast-forward the browser clock past the 2-minute pairing TTL (zero real sleeps).
    await page.clock.fastForward('02:01');
    await expect(dialog.getByTestId('mobile-pairing-expired')).toBeVisible();
    await expect(dialog.getByTestId('mobile-pairing-qr')).toHaveCount(0);
    await expect(dialog.getByRole('status')).toHaveText('Mobile pairing code expired. Generate a new code to try again.');

    // Regenerate announces a distinct generation message and restores the active QR code.
    await dialog.getByTestId('mobile-pairing-regenerate').click();
    await expect(dialog.getByTestId('mobile-pairing-qr')).toBeVisible();
    await expect(dialog.getByRole('status')).toContainText('New mobile pairing code generated (code 2).');
  });

  test('Outpost Drive devices show Drive metadata, single-device remote wipe, bulk lock sign-out, locked Remote wipe, and distinct Surface styles', async ({
    page,
    browser,
    context,
    origin,
    dataDir,
  }) => {
    await page.setViewportSize({ width: 1280, height: 860 });
    await post(context, origin, '/auth/setup', admin);

    const authorizeDriveDevice = async (
      deviceName: string,
      devicePlatform: string,
      appVersion: string,
      port: number,
    ) => {
      const verifier = `outpost-drive-e2e-verifier-${port}-0123456789abcdef`;
      const challenge = createHash('sha256').update(verifier).digest('base64url');
      const redirectURI = `http://127.0.0.1:${port}/oauth/callback`;
      const authParams = new URLSearchParams({
        client_id: 'outpost-drive',
        response_type: 'code',
        redirect_uri: redirectURI,
        state: `drive-state-${port}`,
        code_challenge_method: 'S256',
        code_challenge: challenge,
        drive_protocol_revision: '1',
        scope: 'drive:read drive:write offline_access',
        device_name: deviceName,
        device_platform: devicePlatform,
        app_version: appVersion,
      });
      const authResp = await context.request.get(`${origin}/api/v1/oauth/authorize?${authParams.toString()}`, {
        maxRedirects: 0,
      });
      expect(authResp.status()).toBe(302);
      const location = authResp.headers()['location'];
      expect(location).toBeTruthy();
      const approval = new URL(location!, origin).searchParams.get('approval');
      expect(approval).toBeTruthy();

      const approveResp = await context.request.post(`${origin}/api/v1/oauth/consent/${approval}`, {
        headers: { Origin: origin },
        data: { decision: 'allow' },
      });
      expect(approveResp.status()).toBe(200);
      const approved = (await approveResp.json()) as { redirect_to: string };
      const code = new URL(approved.redirect_to).searchParams.get('code');
      expect(code).toBeTruthy();

      const tokenResp = await context.request.post(`${origin}/api/v1/oauth/token`, {
        headers: { 'X-Outpost-Drive-Protocol': '1' },
        form: {
          grant_type: 'authorization_code',
          client_id: 'outpost-drive',
          redirect_uri: redirectURI,
          code: code!,
          code_verifier: verifier,
        },
      });
      expect(tokenResp.status()).toBe(200);
      return (await tokenResp.json()) as {
        access_token: string;
        refresh_token: string;
        family_id: string;
      };
    };

    const linuxDrive = await authorizeDriveDevice('Arch ThinkPad', 'linux', '0.1.0', 43101);
    const macDrive = await authorizeDriveDevice('Studio MacBook', 'macos', '0.1.2', 43102);

    // Seed a public client IP on Arch ThinkPad to verify IP display end-to-end.
    const db = new DatabaseSync(join(dataDir, 'outpost.db'));
    try {
      db.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE');
      const changed = db.prepare(`UPDATE oauth_families SET last_client_ip = '203.0.113.55' WHERE id = ?`).run(linuxDrive.family_id).changes;
      expect(Number(changed)).toBe(1);
      db.exec('COMMIT');
    } finally {
      db.close();
    }

    // Add a second browser session to verify bulk sign-out revokes browsers while locking Drive computers.
    const otherBrowser = await newTestContext(browser, { baseURL: origin, userAgent: iPhone });
    try {
      await post(otherBrowser, origin, '/auth/login', { identifier: admin.email, password: admin.password });

      await page.goto('/settings/security');
      const sessions = page.getByRole('region', { name: 'Signed-in devices' });
      const rows = sessions.getByTestId('session-row');
      await expect(rows).toHaveCount(4);

      const linuxRow = rows.filter({ hasText: 'Arch ThinkPad' });
      await expect(linuxRow).toHaveAttribute('data-kind', 'drive');
      await expect(linuxRow).toHaveAttribute('data-status', 'active');
      await expect(linuxRow.getByTestId('device-kind')).toHaveText('Outpost Drive');
      await expect(linuxRow.locator('p')).toContainText('Linux · v0.1.0 · Last active just now · 203.0.113.55');

      const macRow = rows.filter({ hasText: 'Studio MacBook' });
      await expect(macRow).toHaveAttribute('data-kind', 'drive');
      await expect(macRow).toHaveAttribute('data-status', 'active');
      await expect(macRow.getByTestId('device-kind')).toHaveText('Outpost Drive');
      await expect(macRow.locator('p')).toContainText('macOS · v0.1.2 · Last active just now');

      // Verify active Drive row across all 3 desktop Surface styles in BOTH Light and Dark modes.
      for (const mode of ['light', 'dark'] as const) {
        const activeIconStyles = new Set<string>();
        const activeKindRadii = new Set<string>();
        for (const surface of ['inset', 'hybrid', 'flat'] as const) {
          await page.evaluate(([s, m]) => {
            document.documentElement.dataset.surface = s;
            document.documentElement.dataset.mode = m;
          }, [surface, mode] as const);
          await expect(linuxRow.getByTestId('device-kind')).toBeVisible();
          activeIconStyles.add(
            await linuxRow.locator('.security-device-icon').evaluate((el) => {
              const cs = getComputedStyle(el);
              return `${cs.borderRadius}|${cs.backgroundColor}`;
            }),
          );
          activeKindRadii.add(
            await linuxRow.getByTestId('device-kind').evaluate((el) => getComputedStyle(el).borderRadius),
          );
          const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
          expect(overflow, `${surface}/${mode} active Drive row overflow`).toBeLessThanOrEqual(0);
        }
        expect(activeIconStyles.size, `active Drive icon styles distinct in ${mode}`).toBe(3);
        expect(activeKindRadii.size, `active Drive kind badge radii distinct in ${mode}`).toBe(3);
      }

      // 1. Single-device Sign out on an active Outpost Drive computer explains remote wipe and triggers DELETE.
      await macRow.getByRole('button', { name: 'Sign out', exact: true }).click();
      const singleWipeDialog = page.getByRole('dialog', { name: 'Sign out Studio MacBook?' });
      await expect(singleWipeDialog).toContainText('Outpost Drive will unmount');
      await expect(singleWipeDialog).toContainText('Pending Changes');
      await expect(singleWipeDialog).toContainText('unresolved conflicts');
      await singleWipeDialog.getByRole('button', { name: 'Sign out', exact: true }).click();
      await expect(macRow).toHaveCount(0);

      // Dead refresh token on Studio MacBook returns revocation_action: "wipe".
      const macRefresh = await context.request.post(`${origin}/api/v1/oauth/token`, {
        headers: { 'X-Outpost-Drive-Protocol': '1' },
        form: {
          grant_type: 'refresh_token',
          client_id: 'outpost-drive',
          refresh_token: macDrive.refresh_token,
          attempt_id: 'e2e-mac-after-single-wipe',
        },
      });
      expect(macRefresh.status()).toBe(400);
      expect(await macRefresh.json()).toMatchObject({ error: 'invalid_grant', revocation_action: 'wipe' });

      // 2. Bulk "Sign out of other devices" calls POST /api/v1/me/devices/sign-out-others,
      // explains lock-while-preserving-unsent-edits, revokes other browser, and transitions Arch ThinkPad to locked.
      const bulkRequestPromise = page.waitForRequest(
        (req) => req.method() === 'POST' && new URL(req.url()).pathname === '/api/v1/me/devices/sign-out-others',
      );
      await sessions.getByRole('button', { name: 'Sign out of other devices' }).click();
      const bulkDialog = page.getByRole('dialog', { name: 'Sign out of other devices?' });
      await expect(bulkDialog).toContainText('Other browsers and mobile devices will sign out');
      await expect(bulkDialog).toContainText('Outpost Drive computers will lock while preserving Pending Changes');
      await bulkDialog.getByRole('button', { name: 'Sign out of other devices' }).click();
      await bulkRequestPromise;

      await expect(page.getByTestId('toast').filter({ hasText: 'Signed out of other devices' })).toBeVisible();
      expect((await otherBrowser.request.get(origin + '/api/v1/me')).status()).toBe(401);

      // Arch ThinkPad stays visible as locked with "Locked — pending re-sign-in" and "Remote wipe",
      // while "Sign out of other devices" hides because no other active devices remain.
      await expect(rows).toHaveCount(2);
      await expect(sessions.getByRole('button', { name: 'Sign out of other devices' })).toHaveCount(0);
      const lockedRow = rows.filter({ hasText: 'Arch ThinkPad' });
      await expect(lockedRow).toHaveAttribute('data-kind', 'drive');
      await expect(lockedRow).toHaveAttribute('data-status', 'locked');
      await expect(lockedRow.getByTestId('device-status')).toHaveText('Locked — pending re-sign-in');
      await expect(lockedRow.getByRole('button', { name: 'Remote wipe', exact: true })).toBeVisible();

      // 3. Verify locked Drive row across all 3 desktop Surface styles in BOTH Light & Dark modes
      // (distinct styles + zero overflow), plus >= 4.5:1 WCAG contrast on the locked badge in tight Light themes.
      for (const mode of ['light', 'dark'] as const) {
        const iconStyles = new Set<string>();
        const statusRadii = new Set<string>();
        for (const surface of ['inset', 'hybrid', 'flat'] as const) {
          await page.evaluate(([s, m]) => {
            document.documentElement.dataset.surface = s;
            document.documentElement.dataset.mode = m;
          }, [surface, mode] as const);
          await expect(lockedRow.getByTestId('device-status')).toBeVisible();
          await expect(lockedRow.getByRole('button', { name: 'Remote wipe', exact: true })).toBeVisible();
          iconStyles.add(
            await lockedRow.locator('.security-device-icon').evaluate((el) => {
              const cs = getComputedStyle(el);
              return `${cs.borderRadius}|${cs.backgroundColor}`;
            }),
          );
          statusRadii.add(
            await lockedRow.getByTestId('device-status').evaluate((el) => getComputedStyle(el).borderRadius),
          );
          const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
          expect(overflow, `${surface}/${mode} locked Drive row overflow`).toBeLessThanOrEqual(0);
        }
        expect(iconStyles.size, `locked Drive icon styles distinct in ${mode}`).toBe(3);
        expect(statusRadii.size, `locked Drive status badge radii distinct in ${mode}`).toBe(3);
      }

      // Measure WCAG 2.1 contrast of the locked status badge across tight Light themes on all 3 Surface styles.
      const savedTheme = await page.evaluate(() => document.documentElement.dataset.theme ?? 'graphite');
      for (const theme of ['ethereal', 'retro-82', 'catppuccin', 'jade-horse', 'hackerman'] as const) {
        for (const surface of ['inset', 'hybrid', 'flat'] as const) {
          const ratio = await page.evaluate(([t, s]) => {
            document.documentElement.dataset.theme = t;
            document.documentElement.dataset.mode = 'light';
            document.documentElement.dataset.surface = s;
            const badge = document.querySelector<HTMLElement>('[data-testid="device-status"]')!;
            const cs = getComputedStyle(badge);
            const canvas = document.createElement('canvas');
            canvas.width = 2;
            canvas.height = 1;
            const ctx = canvas.getContext('2d')!;
            const sample = (cssColor: string): [number, number, number] => {
              ctx.clearRect(0, 0, 2, 1);
              ctx.fillStyle = '#ffffff';
              ctx.fillRect(0, 0, 1, 1);
              ctx.fillStyle = cssColor;
              ctx.fillRect(0, 0, 1, 1);
              const d = ctx.getImageData(0, 0, 1, 1).data;
              return [d[0]!, d[1]!, d[2]!];
            };
            const relLum = ([r, g, b]: [number, number, number]) => {
              const lin = [r, g, b].map((c) => {
                const v = c / 255;
                return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
              });
              return 0.2126 * lin[0]! + 0.7152 * lin[1]! + 0.0722 * lin[2]!;
            };
            const l1 = relLum(sample(cs.color));
            const l2 = relLum(sample(cs.backgroundColor));
            return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
          }, [theme, surface] as const);
          expect(ratio, `${theme}/${surface}/light locked badge contrast`).toBeGreaterThanOrEqual(4.5);
        }
      }
      await page.evaluate((t) => {
        document.documentElement.dataset.theme = t;
        document.documentElement.dataset.surface = 'inset';
        document.documentElement.dataset.mode = 'light';
      }, savedTheme);

      // Phone look (<768px) stays overflow-free with data-surface="phone".
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(page.locator('html')).toHaveAttribute('data-surface', 'phone');
      await expect(lockedRow.getByTestId('device-status')).toBeVisible();
      await expect(lockedRow.getByRole('button', { name: 'Remote wipe', exact: true })).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
      await page.setViewportSize({ width: 1280, height: 860 });
      await expect(page.locator('html')).not.toHaveAttribute('data-surface', 'phone');

      // 4. Remote wipe on locked Arch ThinkPad calls POST /api/v1/me/devices/{id}/wipe,
      // removes the row, records human-readable Recent activity, and upgrades offline refresh to "wipe".
      const wipeRequestPromise = page.waitForRequest(
        (req) =>
          req.method() === 'POST'
          && new URL(req.url()).pathname === `/api/v1/me/devices/${linuxDrive.family_id}/wipe`,
      );
      await lockedRow.getByRole('button', { name: 'Remote wipe', exact: true }).click();
      const wipeDialog = page.getByRole('dialog', { name: 'Remote wipe Arch ThinkPad?' });
      await expect(wipeDialog).toContainText('Outpost Drive will permanently erase its local data');
      await expect(wipeDialog).toContainText('Pending Changes');
      await wipeDialog.getByRole('button', { name: 'Remote wipe', exact: true }).click();
      await wipeRequestPromise;

      await expect(page.getByTestId('toast').filter({ hasText: 'Remote wipe queued for Arch ThinkPad' })).toBeVisible();
      await expect(lockedRow).toHaveCount(0);
      await expect(rows).toHaveCount(1);

      // Recent activity shows the explicit human-readable label for auth.drive_device_wipe_queued.
      const activity = page.getByRole('region', { name: 'Recent activity' });
      await expect(activity).toContainText('Queued a remote wipe for an Outpost Drive device');

      const linuxRefresh = await context.request.post(`${origin}/api/v1/oauth/token`, {
        headers: { 'X-Outpost-Drive-Protocol': '1' },
        form: {
          grant_type: 'refresh_token',
          client_id: 'outpost-drive',
          refresh_token: linuxDrive.refresh_token,
          attempt_id: 'e2e-linux-after-remote-wipe',
        },
      });
      expect(linuxRefresh.status()).toBe(400);
      expect(await linuxRefresh.json()).toMatchObject({ error: 'invalid_grant', revocation_action: 'wipe' });
    } finally {
      await otherBrowser.close();
    }
  });
});

test.describe('HTTPS session cookie', () => {
  test.use({ httpsProxy: true, ignoreHTTPSErrors: true });

  test('issues __Host-outpost_session, transparently upgrades legacy outpost_session, and clears both on sign out', async ({
    page,
    context,
    origin,
  }) => {
    // 1. Setup over HTTPS issues __Host-outpost_session with strict attributes and no Domain=.
    const setupResp = await context.request.post(origin + '/api/v1/auth/setup', {
      data: admin,
      headers: { Origin: origin },
    });
    await expect(setupResp).toBeOK();
    const setCookies = setupResp
      .headersArray()
      .filter((h) => h.name.toLowerCase() === 'set-cookie')
      .map((h) => h.value);
    const hostHeader = setCookies.find((h) => h.startsWith('__Host-outpost_session='));
    expect(hostHeader, `expected __Host-outpost_session Set-Cookie, got ${JSON.stringify(setCookies)}`).toBeTruthy();
    expect(hostHeader!.toLowerCase()).not.toContain('domain=');
    expect(setCookies.some((h) => h.startsWith('outpost_session='))).toBe(false);

    const cookiesAfterSetup = await context.cookies(origin);
    const hostCookie = cookiesAfterSetup.find((c) => c.name === '__Host-outpost_session');
    expect(hostCookie).toBeTruthy();
    expect(hostCookie!.secure).toBe(true);
    expect(hostCookie!.httpOnly).toBe(true);
    expect(hostCookie!.sameSite).toBe('Lax');
    expect(hostCookie!.path).toBe('/');
    expect(cookiesAfterSetup.some((c) => c.name === 'outpost_session')).toBe(false);

    // Chromium sends __Host-outpost_session and stays signed in; loading `/` and `/settings/security`
    // produces zero Content-Security-Policy violation console errors.
    const cspViolations = trackCSPViolations(page);
    await page.goto('/');
    await expect(page.getByTestId('notification-bell')).toBeVisible();
    await page.goto('/settings/security');
    await expect(page.getByRole('heading', { name: 'Signing in' })).toBeVisible();
    expect(cspViolations, `unexpected CSP violations on / and /settings/security: ${cspViolations.join('; ')}`).toEqual([]);

    // 2. Replace __Host-outpost_session with legacy outpost_session holding the same token.
    // Reloading authenticates via legacy fallback, transparently reissues __Host-outpost_session,
    // and clears outpost_session without signing the User out.
    const token = hostCookie!.value;
    await context.clearCookies();
    await context.addCookies([{
      name: 'outpost_session',
      value: token,
      url: origin,
      httpOnly: true,
      secure: true,
      sameSite: 'Lax',
    }]);

    await page.reload();
    await expect(page.getByRole('heading', { name: 'Signing in' })).toBeVisible();

    const cookiesAfterUpgrade = await context.cookies(origin);
    const upgradedHost = cookiesAfterUpgrade.find((c) => c.name === '__Host-outpost_session');
    expect(upgradedHost, 'expected transparent upgrade to __Host-outpost_session').toBeTruthy();
    expect(upgradedHost!.value).toBe(token);
    expect(upgradedHost!.secure).toBe(true);
    expect(upgradedHost!.httpOnly).toBe(true);
    expect(upgradedHost!.sameSite).toBe('Lax');
    expect(upgradedHost!.path).toBe('/');
    expect(cookiesAfterUpgrade.some((c) => c.name === 'outpost_session')).toBe(false);

    // 3. Sign out clears both __Host-outpost_session and any lingering legacy outpost_session.
    await context.addCookies([{
      name: 'outpost_session',
      value: 'stale-legacy-value',
      url: origin,
      httpOnly: true,
      secure: true,
      sameSite: 'Lax',
    }]);
    await (await openUserMenu(page)).getByRole('menuitem', { name: 'Sign out' }).click();
    await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible();
    expect(new URL(page.url()).pathname).toBe('/login');

    const cookiesAfterLogout = await context.cookies(origin);
    expect(cookiesAfterLogout.some((c) => c.name === '__Host-outpost_session')).toBe(false);
    expect(cookiesAfterLogout.some((c) => c.name === 'outpost_session')).toBe(false);
  });
});

test.describe('HTTPS enforcement pre-form refusal pages', () => {
  const httpsRequiredTest = test.extend({});
  httpsRequiredTest.describe('https_required', () => {
    httpsRequiredTest.use({
      httpsProxy: false,
      extraEnv: {
        OUTPOST_PUBLIC_URL: 'https://outpost.example.test',
        OUTPOST_HTTPS_ENFORCEMENT: 'enforce',
      },
    });

    httpsRequiredTest('renders https_required refusal with safe https_url CTA before any password input across all account routes', async ({ page, context, origin }) => {
      const metaResp = await context.request.get(origin + '/api/v1/meta');
      await expect(metaResp).toBeOK();
      const meta = await metaResp.json() as {
        sign_in_refused_reason?: string;
        https_url?: string;
        insecure_http_warning: boolean;
      };
      expect(meta.sign_in_refused_reason).toBe('https_required');
      expect(meta.https_url).toBe('https://outpost.example.test');
      expect(meta.insecure_http_warning).toBe(false);

      // Record any transient <input type="password"> or <form> inserted from initial load through refusal.
      await page.addInitScript(() => {
        const state = { passwordInputs: 0, forms: 0 };
        (window as unknown as { __refusalAudit: typeof state }).__refusalAudit = state;
        const scan = (root: ParentNode) => {
          state.passwordInputs += root.querySelectorAll('input[type="password"]').length;
          state.forms += root.querySelectorAll('form').length;
        };
        const observer = new MutationObserver(() => {
          if (document.documentElement) scan(document.documentElement);
        });
        observer.observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['type'] });
      });

      // Hold /api/v1/meta on /login until the app shell mounts so any pre-meta password form flash is caught.
      let releaseMeta!: () => void;
      const metaGate = new Promise<void>((resolve) => {
        releaseMeta = resolve;
      });
      let metaIntercepted!: () => void;
      const metaSeen = new Promise<void>((resolve) => {
        metaIntercepted = resolve;
      });
      await page.route('**/api/v1/meta', async (route) => {
        metaIntercepted();
        await metaGate;
        await route.continue();
      });
      const navPromise = page.goto('/login?next=%2Fmail');
      await metaSeen;
      await expect(page.locator('#root')).toBeAttached();
      const midLoadAudit = await page.evaluate(() => (window as unknown as { __refusalAudit: { passwordInputs: number; forms: number } }).__refusalAudit);
      expect(midLoadAudit).toEqual({ passwordInputs: 0, forms: 0 });
      releaseMeta();
      await navPromise;
      await page.unroute('**/api/v1/meta');

      const routes: Array<{ path: string; expectedHref: string }> = [
        { path: '/setup', expectedHref: 'https://outpost.example.test/setup?next=%2F' },
        { path: '/login?next=%2Fmail', expectedHref: 'https://outpost.example.test/login?next=%2Fmail' },
        { path: '/register', expectedHref: 'https://outpost.example.test/register?next=%2F' },
        { path: '/invite#token=invTok123', expectedHref: 'https://outpost.example.test/invite#token=invTok123' },
        { path: '/forgot-password', expectedHref: 'https://outpost.example.test/forgot-password?next=%2F' },
        { path: '/reset/password#token=rstTok456', expectedHref: 'https://outpost.example.test/reset/password#token=rstTok456' },
        { path: '/reset/totp#token=totpTok789', expectedHref: 'https://outpost.example.test/reset/totp#token=totpTok789' },
      ];

      await page.setViewportSize({ width: 1280, height: 800 });
      for (const { path, expectedHref } of routes) {
        await page.goto(path);
        const refusal = page.getByTestId('https-refusal');
        await expect(refusal, `refusal visible on ${path}`).toBeVisible();
        await expect(refusal).toHaveAttribute('data-reason', 'https_required');
        await expect(page.locator('input[type="password"]')).toHaveCount(0);
        await expect(page.locator('form')).toHaveCount(0);
        const audit = await page.evaluate(() => (window as unknown as { __refusalAudit: { passwordInputs: number; forms: number } }).__refusalAudit);
        expect(audit, `no transient password/form DOM insertion on ${path}`).toEqual({ passwordInputs: 0, forms: 0 });
        const cta = refusal.getByTestId('https-refusal-cta');
        await expect(cta).toHaveAttribute('href', expectedHref);
        await expect(cta).toHaveAttribute('referrerpolicy', 'no-referrer');
        const urlBox = refusal.getByTestId('https-refusal-url');
        await expect(urlBox).toContainText('https://outpost.example.test');
        await expect(urlBox).not.toContainText('invTok123');
        await expect(urlBox).not.toContainText('rstTok456');
        await expect(urlBox).not.toContainText('totpTok789');
      }

      // Phone viewport stays free of horizontal overflow.
      await page.goto('/login');
      const refusal = page.getByTestId('https-refusal');
      await expect(refusal).toBeVisible();
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(refusal.getByTestId('https-refusal-cta')).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
    });
  });

  const untrustedProxyTest = test.extend({});
  untrustedProxyTest.describe('untrusted_proxy', () => {
    untrustedProxyTest.use({
      httpsProxy: true,
      ignoreHTTPSErrors: true,
      extraEnv: {
        OUTPOST_TRUSTED_PROXIES: '',
        OUTPOST_HTTPS_ENFORCEMENT: 'enforce',
      },
    });

    untrustedProxyTest('renders untrusted_proxy refusal naming OUTPOST_TRUSTED_PROXIES with no https:// loop or password input', async ({ page, context, origin }) => {
      const metaResp = await context.request.get(origin + '/api/v1/meta');
      await expect(metaResp).toBeOK();
      const meta = await metaResp.json() as {
        sign_in_refused_reason?: string;
        https_url?: string;
        insecure_http_warning: boolean;
      };
      expect(meta.sign_in_refused_reason).toBe('untrusted_proxy');
      expect(meta.https_url).toBeUndefined();
      expect(meta.insecure_http_warning).toBe(false);

      for (const path of ['/setup', '/login', '/register', '/invite', '/forgot-password', '/reset/password', '/reset/totp']) {
        await page.goto(path);
        const refusal = page.getByTestId('https-refusal');
        await expect(refusal, `untrusted_proxy refusal visible on ${path}`).toBeVisible();
        await expect(refusal).toHaveAttribute('data-reason', 'untrusted_proxy');
        await expect(refusal).toContainText('OUTPOST_TRUSTED_PROXIES');
        await expect(page.locator('input[type="password"]')).toHaveCount(0);
        await expect(page.locator('a[href^="https://"]')).toHaveCount(0);
        await expect(refusal.getByTestId('https-refusal-cta')).toHaveCount(0);
      }
    });
  });

  const publicURLNotHTTPSTest = test.extend({});
  publicURLNotHTTPSTest.describe('public_url_not_https', () => {
    publicURLNotHTTPSTest.use({
      httpsProxy: false,
      extraEnv: {
        OUTPOST_PUBLIC_URL: 'http://outpost.example.test',
        OUTPOST_HTTPS_ENFORCEMENT: 'enforce',
      },
    });

    publicURLNotHTTPSTest('renders public_url_not_https refusal naming OUTPOST_PUBLIC_URL and suppresses insecure_http_warning', async ({ page, context, origin }) => {
      const metaResp = await context.request.get(origin + '/api/v1/meta');
      await expect(metaResp).toBeOK();
      const meta = await metaResp.json() as {
        sign_in_refused_reason?: string;
        https_url?: string;
        insecure_http_warning: boolean;
      };
      expect(meta.sign_in_refused_reason).toBe('public_url_not_https');
      expect(meta.https_url).toBeUndefined();
      expect(meta.insecure_http_warning).toBe(false);

      for (const path of ['/setup', '/login', '/register', '/forgot-password', '/reset/password']) {
        await page.goto(path);
        const refusal = page.getByTestId('https-refusal');
        await expect(refusal, `public_url_not_https refusal visible on ${path}`).toBeVisible();
        await expect(refusal).toHaveAttribute('data-reason', 'public_url_not_https');
        await expect(refusal).toContainText('OUTPOST_PUBLIC_URL');
        await expect(page.locator('input[type="password"]')).toHaveCount(0);
        await expect(page.locator('a[href^="https://"]')).toHaveCount(0);
      }
    });
  });

  const warnModeTest = test.extend({});
  warnModeTest.describe('Warn mode vs Enforce suppression', () => {
    warnModeTest.use({
      httpsProxy: false,
      extraEnv: {
        OUTPOST_PUBLIC_URL: 'http://outpost.example.test',
      },
    });

    warnModeTest('allows sign-in in Warn mode and displays the reworded next-release banner and notification', async ({ page, context, origin }) => {
      const metaResp = await context.request.get(origin + '/api/v1/meta');
      await expect(metaResp).toBeOK();
      const meta = await metaResp.json() as { sign_in_refused_reason?: string; insecure_http_warning: boolean };
      expect(meta.sign_in_refused_reason).toBeUndefined();
      expect(meta.insecure_http_warning).toBe(true);

      await post(context, origin, '/auth/setup', admin);
      await page.goto('/admin/general');

      const banner = page.getByTestId('insecure-http-notice');
      await expect(banner).toBeVisible();
      await expect(banner).toContainText('next release');
      await expect(banner).toContainText('OUTPOST_PUBLIC_URL');
      await expect(banner).toContainText('OUTPOST_TRUSTED_PROXIES');
      await expect(banner).toContainText('OUTPOST_HTTPS_ENFORCEMENT=enforce');

      await page.getByTestId('notification-bell').click();
      const notif = page.getByTestId('notification-insecure-http');
      await expect(notif).toBeVisible();
      await expect(notif).toContainText('next release');
      await expect(notif).toContainText('OUTPOST_PUBLIC_URL');
    });
  });

  const enforceHTTPSAdminTest = test.extend({});
  enforceHTTPSAdminTest.describe('Enforce mode on HTTPS suppresses Warn UI', () => {
    enforceHTTPSAdminTest.use({
      httpsProxy: true,
      ignoreHTTPSErrors: true,
      extraEnv: {
        OUTPOST_HTTPS_ENFORCEMENT: 'enforce',
      },
    });

    enforceHTTPSAdminTest('suppresses the Warn banner and notification when Enforce mode is active', async ({ page, context, origin }) => {
      await post(context, origin, '/auth/setup', admin);
      await page.goto('/admin/general');
      await expect(page.getByTestId('admin-general')).toBeVisible();
      await expect(page.getByTestId('insecure-http-notice')).toHaveCount(0);
      await expect(page.getByTestId('admin-https-proxy-warning')).toHaveCount(0);
      await expect(page.getByTestId('notification-bell-indicator')).toHaveCount(0);
    });
  });
});
