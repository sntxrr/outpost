import { admin, blockExternalRequests, expect, openUserMenu, post, profile, regularUser, test, timeStep, totp } from './instance';

test('first-run setup and TOTP sign-in through the embedded SPA', async ({ page, context, origin }) => {
  await page.goto('/setup');
  await expect(page.getByTestId('standalone-shell')).toBeVisible();
  await expect(page.getByTestId('workspace-shell')).toHaveCount(0);
  await page.getByLabel('Email', { exact: true }).fill(admin.email);
  await page.getByLabel('Password', { exact: true }).fill(admin.password);
  await page.getByRole('button', { name: 'Create admin', exact: true }).click();
  await expect(page.getByTestId('workspace-shell')).toBeVisible();
  expect(await profile(page)).toMatchObject({ email: admin.email, is_admin: true });

  const enrollment = await post<{ secret: string }>(context, origin, '/me/security/totp/enroll');
  const enrollmentStep = timeStep();
  await post(context, origin, '/me/security/totp/confirm', {
    code: totp(enrollment.secret, enrollmentStep),
  });

  await context.clearCookies();
  await page.goto('/notes');
  await expect(page).toHaveURL((url) => url.pathname === '/login' && url.searchParams.get('next') === '/notes');
  await expect(page.getByTestId('standalone-shell')).toBeVisible();
  await page.getByLabel('Email or username', { exact: true }).fill(admin.email);
  await page.getByLabel('Password', { exact: true }).fill(admin.password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  const codeField = page.getByLabel('Authenticator code', { exact: true });
  await expect(codeField).toBeVisible();
  expect((await page.request.get('/api/v1/me')).status()).toBe(401);
  const loginStep = Math.max(timeStep(), enrollmentStep + 1);
  await codeField.fill(totp(enrollment.secret, loginStep));
  await page.getByRole('button', { name: 'Verify code', exact: true }).click();
  await expect(page).toHaveURL(origin + '/notes');
  await expect(page.getByRole('heading', { level: 1, name: 'Notes', exact: true })).toBeVisible();
  expect(await profile(page)).toMatchObject({ email: admin.email, totp_enabled: true });
});

test('isolated Workspaces and shell behavior on deep-link reload', async ({ page, context, browser, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  await post(context, origin, '/admin/users', regularUser);

  // Give the second User a separate cookie jar and localStorage.
  const userContext = await browser.newContext({ baseURL: origin, serviceWorkers: 'block' });
  try {
    const externalRequests = await blockExternalRequests(userContext, origin);
    await post(userContext, origin, '/auth/login', { identifier: regularUser.email, password: regularUser.password });

    await page.goto('/settings');
    await expect(page.getByTestId('master-key-notice')).toBeVisible();
    const adminMenu = await openUserMenu(page);
    await expect(adminMenu.getByTestId('admin-nav')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(adminMenu).toHaveCount(0);
    const appearance = { theme: 'cobalt', mode: 'dark', surface: 'flat' };
    for (const [key, value] of Object.entries(appearance)) {
      await page.getByTestId('appearance-' + key).locator(`input[value="${value}"]`).check();
      await expect(page.locator('html')).toHaveAttribute('data-' + key, value);
    }

    const adminProfile = await profile(page);
    const userPage = await userContext.newPage();
    await userPage.goto('/settings');
    await expect(userPage.getByTestId('appearance-theme').getByRole('radio', { name: 'Graphite' })).toBeChecked();
    const userMenu = await openUserMenu(userPage);
    await expect(userMenu.getByTestId('admin-nav')).toHaveCount(0);
    await userPage.keyboard.press('Escape');
    await expect(userMenu).toHaveCount(0);
    const otherUser = await profile(userPage);
    expect(adminProfile).toMatchObject({ email: admin.email, is_admin: true });
    expect(otherUser).toMatchObject({ email: regularUser.email, is_admin: false });
    expect(otherUser.workspace_id).not.toBe(adminProfile.workspace_id);

    const path = '/api/v1/me/app-passwords';
    const label = 'Private User App Password';
    const credential = await post<{ id: string }>(userContext, origin, '/me/app-passwords', { label });

    const adminList = await page.request.get(path);
    await expect(adminList).toBeOK();
    expect((await adminList.json()).items).toEqual([]);
    const crossWorkspace = await page.request.delete(path + '/' + credential.id, {
      headers: { Origin: origin },
    });
    expect(crossWorkspace.status()).toBe(404);
    const userAppPasswords = await userContext.request.get(path);
    await expect(userAppPasswords).toBeOK();
    expect((await userAppPasswords.json()).items).toEqual([expect.objectContaining({ id: credential.id, label })]);

    const preferences = await userContext.request.get('/api/v1/me/preferences');
    await expect(preferences).toBeOK();
    expect(await preferences.json()).toMatchObject({ theme: 'graphite', mode: 'system', surface: 'inset' });

    await page.goto('/notes');
    await expect(page.getByRole('heading', { level: 1, name: 'Notes', exact: true })).toBeVisible();
    await page.keyboard.press('ControlOrMeta+k');
    await expect(page.getByTestId('header-search-dropdown')).toBeVisible();
    await expect(page.getByTestId('header-search-input')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('header-search-dropdown')).toHaveCount(0);

    await page.addInitScript(() => {
      document.addEventListener('DOMContentLoaded', () => {
        const { theme, mode, surface } = document.documentElement.dataset;
        Reflect.set(window, 'appearanceAtDOMContentLoaded', { theme, mode, surface });
      }, { once: true });
    });
    const documentResponse = await page.reload({ waitUntil: 'domcontentloaded' });
    expect(documentResponse?.status()).toBe(200);
    expect(documentResponse?.headers()['content-type']).toContain('text/html');
    expect(await page.evaluate(() => Reflect.get(window, 'appearanceAtDOMContentLoaded'))).toEqual(appearance);
    await expect(page).toHaveURL(origin + '/notes');
    await expect(page.getByRole('heading', { level: 1, name: 'Notes', exact: true })).toBeVisible();
    const adminPreferences = await page.request.get('/api/v1/me/preferences');
    await expect(adminPreferences).toBeOK();
    expect(await adminPreferences.json()).toMatchObject(appearance);
    expect(externalRequests, 'Second User browser requests must stay on the Outpost origin').toEqual([]);
  } finally {
    await userContext.close();
  }
});

test('DAV settings provide copyable credentials for live discovery', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const credential = await post<{ password: string }>(context, origin, '/me/app-passwords', { label: 'Calendar client' });

  await page.goto('/settings/calendar-contacts');
  const settings = page.getByRole('region', { name: 'Use on other devices' });
  const urlField = settings.getByRole('textbox', { name: 'Server URL' });
  const usernameField = settings.getByRole('textbox', { name: 'Username' });
  await expect(urlField).toHaveValue(/^http:\/\/127\.0\.0\.1\/dav\/admin-[a-f0-9]{12}\/$/);
  const serverURL = new URL(await urlField.inputValue());
  const username = await usernameField.inputValue();
  expect(serverURL.pathname).toBe('/dav/' + username + '/');

  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await urlField.locator('..').getByRole('button', { name: 'Copy' }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(serverURL.href);
  await usernameField.locator('..').getByRole('button', { name: 'Copy' }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(username);

  // The fixture's configured public URL has no port. Use the ephemeral
  // listener for the HTTP request while checking the advertised principal.
  const response = await context.request.fetch(origin + serverURL.pathname, {
    method: 'PROPFIND',
    headers: {
      Authorization: 'Basic ' + Buffer.from(username + ':' + credential.password).toString('base64'),
      Depth: '0',
    },
  });
  expect(response.status()).toBe(207);
  expect(await response.text()).toContain(serverURL.pathname + 'calendars/');
});

test('/login requests no Workspace or Pillar chunks', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  await context.clearCookies();

  const assetRequests: string[] = [];
  page.on('request', (req) => {
    const pathname = new URL(req.url()).pathname;
    if (pathname.startsWith('/assets/')) assetRequests.push(pathname);
  });

  await page.goto('/login');
  await expect(page.getByTestId('standalone-shell')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();

  expect(assetRequests.some((path) => /^\/assets\/index-[^/]+\.js$/.test(path))).toBe(true);
  expect(assetRequests.some((path) => /^\/assets\/auth-[^/]+\.js$/.test(path))).toBe(true);
  expect(
    assetRequests.filter((path) =>
      /^\/assets\/(workspace|mail-page|mail|agenda|calendar|contacts-page|tasks-page|task-dialog|workbench-drawer|tasks|notes-page|notes|browser|drive|markdown-editor|compose|compose-sheet|compose-window|pdf|layout|users|general|system|jobs|logs|audit|backups|smtp|oidc|connected-accounts|sync-dav|security|shortcuts|notifications|storage|kit)-[^/]+\.(js|css)$/.test(path),
    ),
    'Unauthenticated /login must not fetch Workspace, Pillar, Settings, Admin, or heavy vendor chunks',
  ).toEqual([]);
  expect(
    assetRequests.filter((path) => path.endsWith('.css') && !/^\/assets\/(index|controls|icon-button|key-chips)-[^/]+\.css$/.test(path)),
    'Unauthenticated /login must not fetch Pillar, Settings, or Admin stylesheets',
  ).toEqual([]);

  // Production binary must not serve Vite build manifests.
  for (const path of ['/.vite/manifest.json', '/.vite/bundle-modules.json']) {
    const response = await context.request.get(origin + path);
    const contentType = response.headers()['content-type'] ?? '';
    const body = await response.text();
    expect(contentType, `${path} must not be served as JSON`).not.toContain('json');
    expect([200, 404]).toContain(response.status());
    if (response.status() === 200) {
      expect(contentType, `${path} fallback must be SPA HTML`).toContain('text/html');
      expect(body.toLowerCase()).toContain('<!doctype html>');
    }
    expect(body).not.toContain('"index.html"');
    expect(body).not.toContain('"moduleIds"');
    expect(body).not.toContain('"isEntry"');
  }
});

test('forgot password link follows SMTP state and completes emailed password reset', async ({ page, context, origin, fakeMail }) => {
  await post(context, origin, '/auth/setup', admin);
  await post(context, origin, '/admin/users', regularUser);

  // 1. SMTP off -> "Forgot password?" link is hidden on /login.
  await context.clearCookies();
  await page.goto('/login');
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Forgot password?', exact: true })).toHaveCount(0);

  // 2. Sign in as Admin and configure outbound SMTP pointing at fakeMail.
  await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
  const smtpResponse = await context.request.patch(origin + '/api/v1/admin/settings/smtp', {
    headers: { Origin: origin },
    data: {
      host: fakeMail.smtpHost,
      port: fakeMail.smtpPort,
      security: 'local_bridge',
      from_address: 'outpost@example.test',
      username: fakeMail.username,
      password: fakeMail.password,
    },
  });
  await expect(smtpResponse).toBeOK();

  // 3. Signed out on /login -> "Forgot password?" is visible and opens /forgot-password.
  await context.clearCookies();
  await page.goto('/login');
  const forgotLink = page.getByRole('link', { name: 'Forgot password?', exact: true });
  await expect(forgotLink).toBeVisible();
  await forgotLink.click();
  await expect(page).toHaveURL((url) => url.pathname === '/forgot-password');

  // 4. Submit regularUser's email -> uniform confirmation view and "Back to sign in" link.
  await page.getByLabel('Email', { exact: true }).fill(regularUser.email);
  await page.getByRole('button', { name: 'Send reset link', exact: true }).click();
  await expect(page.getByTestId('forgot-password-confirmation')).toHaveText(
    'If an active account with a local password matches that address, we sent a password reset link.',
  );
  await expect(page.getByRole('link', { name: 'Back to sign in', exact: true })).toBeVisible();

  // 5. Capture the delivered email from fakeMail and open the #token= reset link.
  await expect.poll(async () => (await fakeMail.smtpMessages()).length).toBe(1);
  const [sent] = await fakeMail.smtpMessages();
  expect(sent?.to).toEqual([regularUser.email]);
  const decoded = (sent?.data ?? '')
    .replace(/=\r?\n/g, '')
    .replace(/=([0-9A-Fa-f]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  const match = decoded.match(/\/reset\/password#token=([A-Za-z0-9_-]+)/);
  expect(match, 'password reset email must contain a /reset/password#token=... link').not.toBeNull();

  // 6. Complete the reset on /reset/password and sign in with the new password.
  const newPassword = 'new self-service reset password';
  await page.goto(origin + match![0]);
  await expect(page.getByTestId('password-reset-form')).toBeVisible();
  await page.getByLabel('New password', { exact: true }).fill(newPassword);
  await page.getByRole('button', { name: 'Set new password', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Your password has been reset.');

  await page.getByRole('link', { name: 'Sign in', exact: true }).click();
  await expect(page).toHaveURL((url) => url.pathname === '/login');
  await page.getByLabel('Email or username', { exact: true }).fill(regularUser.email);
  await page.getByLabel('Password', { exact: true }).fill(newPassword);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByTestId('workspace-shell')).toBeVisible();
  expect(await profile(page)).toMatchObject({ email: regularUser.email, is_admin: false });
});

test('a loading screen is one centred row with no panel, and the page after it keeps its panel', async ({ page }) => {
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/api/v1/public/shares/held-token', async (route) => {
    await held;
    await route.continue();
  });

  await page.goto('/s/held-token');
  const loading = page.getByTestId('standalone-loading');
  await expect(loading).toBeVisible();
  await expect(loading).toHaveRole('status');
  await expect(loading).toHaveText('Opening Share Link…');
  await expect(page.locator('.standalone-panel')).toHaveCount(0);

  const layout = await loading.evaluate((row) => {
    const style = getComputedStyle(row);
    const mark = row.querySelector('svg')!.getBoundingClientRect();
    const text = row.querySelector('h1')!.getBoundingClientRect();
    const box = row.getBoundingClientRect();
    return {
      background: style.backgroundColor,
      shadow: style.boxShadow,
      border: style.borderTopWidth,
      markBeforeText: mark.right <= text.left,
      sameLine: Math.abs((mark.top + mark.bottom) / 2 - (text.top + text.bottom) / 2) < 2,
      centredX: Math.abs((box.left + box.right) / 2 - innerWidth / 2) < 2,
      centredY: Math.abs((box.top + box.bottom) / 2 - innerHeight / 2) < 2,
    };
  });
  expect(layout).toEqual({
    background: 'rgba(0, 0, 0, 0)',
    shadow: 'none',
    border: '0px',
    markBeforeText: true,
    sameLine: true,
    centredX: true,
    centredY: true,
  });

  release();
  await expect(page.getByRole('heading', { level: 1, name: 'This link is no longer available', exact: true })).toBeVisible();
  await expect(loading).toHaveCount(0);
  await expect(page.locator('.standalone-panel')).toBeVisible();
});
