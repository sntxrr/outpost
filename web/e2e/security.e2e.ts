import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { admin, expect, newTestContext, openUserMenu, post, test, timeStep, totp, trackCSPViolations } from './instance';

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
    await expect(page.getByTestId('toast').filter({ hasText: 'Signed out 1 other device' })).toBeVisible();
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
