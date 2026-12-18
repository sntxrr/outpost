import { admin, expect, newTestContext, openProviderCard, post, regularUser, test } from './instance';

test.use({ preSeedAdmin: true });

type SyncSettings = { feed_poll_minutes: number; active_poll_minutes: number; idle_poll_minutes: number; private_origins: string[] | null };

test.describe('Connected accounts at desktop size', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('sets up, edits and turns off a calendar server, and changes how often Outpost checks', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/setup', admin);

    // User Settings only points admins to Admin; the controls live there now.
    await page.goto('/settings/calendar-contacts');
    await expect(page.getByText('Instance settings')).toHaveCount(0);
    await expect(page.getByText('Provider sign-in (OAuth)')).toHaveCount(0);
    await page.getByTestId('sync-admin-link').getByRole('link', { name: 'Admin → Connected accounts' }).click();
    await expect(page).toHaveURL(origin + '/admin/connected-accounts');
    await expect(page.getByRole('heading', { level: 1, name: 'Connected accounts' })).toBeVisible();

    const section = page.getByTestId('admin-connected-accounts');
    for (const title of ['Google', 'Microsoft 365', 'Fastmail', 'Other calendar servers']) {
      await expect(section.getByRole('article', { name: title, exact: true })).toBeVisible();
    }
    // Google's instant updates wait until Google sign-in is on.
    await expect(section.getByRole('article', { name: 'Google', exact: true })
      .getByRole('switch', { name: 'Instant updates from Google Calendar' })).toHaveCount(0);

    // Microsoft's permissions are a list to copy, beside the redirect URL's own Copy.
    await section.getByRole('button', { name: 'Set up Microsoft 365' }).click();
    const microsoft = page.getByTestId('provider-setup-dialog');
    await expect(microsoft.getByRole('list', { name: 'API permissions to add' }).getByRole('listitem'))
      .toHaveText(['IMAP.AccessAsUser.All', 'SMTP.Send', 'offline_access']);
    await expect(microsoft.getByRole('button', { name: 'Copy permissions' })).toBeVisible();
    await microsoft.getByRole('button', { name: 'Close dialog' }).click();
    await expect(microsoft).toHaveCount(0);

    // Another calendar server: every field shows, since none has a default.
    const servers = await openProviderCard(page, 'Other calendar servers');
    await servers.getByRole('button', { name: 'Add a server' }).click();
    const dialog = page.getByTestId('provider-setup-dialog');
    await expect(dialog.getByRole('heading', { name: 'Set up a calendar server' })).toBeVisible();
    await dialog.getByRole('button', { name: 'Next' }).click();
    await dialog.getByLabel('Name people see').fill('Home server');
    await dialog.getByLabel('Calendar server URL').fill('https://dav.home.example/');
    await dialog.getByLabel('Authorization URL').fill('https://dav.home.example/oauth/authorize');
    await dialog.getByLabel('Token URL').fill('https://dav.home.example/oauth/token');
    await dialog.getByLabel('Client ID').fill('outpost-home');
    await dialog.getByLabel('Client secret').fill('home server secret');
    await dialog.getByRole('button', { name: 'Save and turn on' }).click();
    await expect(dialog).toHaveCount(0);
    const status = servers.getByTestId('provider-status');
    await expect(status).toContainText('Sign in with Home server is on');
    await expect(status).toContainText('https://dav.home.example/');
    await expect(status).toContainText('Client secret saved');
    await expect(page.getByText('home server secret')).toHaveCount(0);

    // Edit keeps the saved secret unless asked to change it.
    await status.getByRole('button', { name: 'Edit Home server' }).click();
    await expect(dialog.getByText('Step 2 of 2')).toBeVisible();
    await expect(dialog.getByText('Client secret · Saved')).toBeVisible();
    await dialog.getByLabel('Name people see').fill('Family server');
    await dialog.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(status).toContainText('Sign in with Family server is on');
    await expect(status).toContainText('Client secret saved');

    // People see it as a way to sign in.
    const choices = await context.request.get(`${origin}/api/v1/sync/oauth-applications`);
    expect((await choices.json()).items).toEqual([expect.objectContaining({ name: 'Family server', provider: 'generic' })]);

    await status.getByRole('button', { name: 'Turn off Family server' }).click();
    const confirm = page.getByTestId('confirm-dialog');
    await expect(confirm).toContainText('Accounts already connected this way stop syncing');
    await confirm.getByRole('button', { name: 'Turn off' }).click();
    await expect(servers.getByTestId('provider-status')).toHaveCount(0);
    await expect(servers.getByRole('button', { name: 'Add a server' })).toBeVisible();

    // Advanced: how often Outpost checks, and private servers, as rows in plain words.
    const advanced = page.getByTestId('connected-advanced');
    await advanced.getByText('Advanced', { exact: true }).click();
    const intervals = advanced.getByTestId('connected-intervals');
    await expect(intervals).toContainText('Calendar subscriptions');
    await intervals.getByRole('button', { name: 'Edit calendar subscriptions' }).click();
    const edit = page.getByTestId('connected-interval-dialog');
    await edit.getByLabel('Check every (minutes)').fill('45');
    await edit.getByRole('button', { name: 'Save' }).click();
    await expect(edit).toHaveCount(0);
    await expect(intervals).toContainText('Every 45 minutes');

    const origins = advanced.getByTestId('connected-origins');
    await expect(origins).toContainText('None');
    await origins.getByRole('button', { name: 'Edit allowed servers' }).click();
    const originsDialog = page.getByTestId('connected-origins-dialog');
    await originsDialog.getByLabel('Allowed servers').fill('https://dav.home.example:5232\n');
    await originsDialog.getByRole('button', { name: 'Save' }).click();
    await expect(originsDialog).toHaveCount(0);
    await expect(origins).toContainText('https://dav.home.example:5232');

    const saved = await (await context.request.get(`${origin}/api/v1/admin/settings/sync`)).json() as SyncSettings;
    expect(saved.feed_poll_minutes).toBe(45);
    expect(saved.private_origins).toEqual(['https://dav.home.example:5232']);
  });

  test('a user who is not an admin sees none of it', async ({ page, browser, context, origin }) => {
    await post(context, origin, '/auth/setup', admin);
    await post(context, origin, '/admin/users', regularUser);
    const userContext = await newTestContext(browser, { baseURL: origin, serviceWorkers: 'block', viewport: { width: 1440, height: 900 } });
    try {
      await post(userContext, origin, '/auth/login', { identifier: regularUser.email, password: regularUser.password });
      const userPage = await userContext.newPage();
      await userPage.goto('/settings/calendar-contacts');
      await expect(userPage.getByRole('heading', { name: 'Accounts & subscriptions' })).toBeVisible();
      await expect(userPage.getByTestId('sync-admin-link')).toHaveCount(0);
      await expect(userPage.getByText('Connected accounts')).toHaveCount(0);
      await expect(userPage.getByText('Instant updates')).toHaveCount(0);

      await userPage.goto('/admin/connected-accounts');
      await expect(userPage).toHaveURL(origin + '/mail');
      await expect(userPage.getByTestId('admin-connected-accounts')).toHaveCount(0);

      for (const path of ['/api/v1/admin/settings/sync', '/api/v1/admin/sync/oauth-applications']) {
        expect((await userContext.request.get(origin + path)).status(), path).toBe(403);
      }
    } finally {
      await userContext.close();
    }
    // The admin's own page is untouched.
    await page.goto('/admin/connected-accounts');
    await expect(page.getByTestId('admin-connected-accounts')).toBeVisible();
  });
});
