import type { Browser, Locator, Page } from '@playwright/test';
import { admin, expect, newTestContext, post, test } from './instance';
import type { components } from '../src/api/schema';

type Settings = components['schemas']['OIDCSettingsView'];

const issuer = 'https://id.example.test';

/**
 * A stand-in for the server and the identity provider: the settings and test
 * endpoints answer from memory, and "signing in" returns straight to the
 * address Outpost asked for. The server's own rules (no button before a
 * passing test, no single sign-on only without one) are covered by the Go
 * OIDC tests and by the real-provider scenario below.
 */
async function fakeProvider(page: Page, origin: string) {
  const state = {
    linked: false,
    patches: [] as Record<string, unknown>[],
    settings: {
      login_mode: 'built_in', issuer: '', client_id: '', client_secret_set: false, display_name: '',
      auto_link_email: false, jit_provisioning: false, allowed_groups: [], admin_groups: [], sync_admin_groups: false,
      rp_initiated_logout: false, managed_fields: [], redirect_uri: origin + '/api/v1/auth/oidc/callback', awaiting_test: false,
    } as Settings,
  };
  await page.route('**/api/v1/admin/settings/oidc', async (route) => {
    if (route.request().method() === 'PATCH') {
      const patch = route.request().postDataJSON() as Record<string, unknown>;
      state.patches.push(patch);
      const { client_secret: secret, ...rest } = patch;
      const providerChanged = ['issuer', 'client_id', 'client_secret'].some((key) => key in patch);
      state.settings = {
        ...state.settings, ...rest, client_secret_set: secret === undefined ? state.settings.client_secret_set : secret !== '',
        awaiting_test: state.settings.awaiting_test || providerChanged,
      };
    }
    await route.fulfill({ json: state.settings });
  });
  await page.route('**/api/v1/me/oidc', (route) =>
    route.fulfill({ json: { items: state.linked ? [{ issuer, subject: 'admin-at-provider' }] : [] } }));
  // A passing test links the admin and turns single sign-on on.
  await page.route('**/api/v1/admin/settings/oidc/test?*', async (route) => {
    const next = new URL(route.request().url()).searchParams.get('next')!;
    state.linked = true;
    state.settings = { ...state.settings, awaiting_test: false,
      login_mode: state.settings.login_mode === 'built_in' ? 'hybrid' : state.settings.login_mode };
    await route.fulfill({ json: { authorization_url: origin + next } });
  });
  return state;
}

/** Copy sits at the end of the callback URL field, and the field shows the whole address. */
async function expectCopyBesideWholeURL(dialog: Locator) {
  const field = dialog.getByLabel('Callback URL');
  const [fieldBox, copyBox] = await Promise.all([field.boundingBox(), dialog.getByRole('button', { name: 'Copy' }).boundingBox()]);
  expect(copyBox!.x).toBeGreaterThanOrEqual(fieldBox!.x + fieldBox!.width - 2);
  expect(copyBox!.y).toBeLessThan(fieldBox!.y + fieldBox!.height);
  expect(await field.evaluate((element) => element.scrollWidth <= element.clientWidth && element.scrollHeight <= element.clientHeight)).toBe(true);
}

test.describe('Single sign-on at desktop size', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('is set up in steps, tested, and only then offered without passwords', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/setup', admin);
    const provider = await fakeProvider(page, origin);
    await page.goto('/admin/sign-in');

    // Off: an explanation and Set up, with no empty fields.
    const sso = page.getByTestId('admin-oidc');
    await expect(sso.getByTestId('admin-oidc-off')).toBeVisible();
    await expect(sso.getByRole('textbox')).toHaveCount(0);
    await sso.getByRole('button', { name: 'Set up' }).click();

    // Step 1: the callback address comes first, ready to copy.
    const dialog = page.getByTestId('sso-setup-dialog');
    await expect(dialog).toContainText('Step 1 of 4');
    await expect(dialog.getByLabel('Callback URL')).toHaveValue(origin + '/api/v1/auth/oidc/callback');
    await expect(dialog.getByRole('button', { name: 'Copy' })).toBeVisible();
    await expectCopyBesideWholeURL(dialog);
    await dialog.getByRole('button', { name: 'Next' }).click();

    // Step 2: provider details; group rules wait under a disclosure.
    await expect(dialog.getByLabel('Only these groups can sign in')).toBeHidden();
    await dialog.getByLabel('Name on the sign-in button').fill('Example ID');
    await dialog.getByLabel('Issuer URL').fill(issuer);
    await dialog.getByLabel('Client ID').fill('outpost');
    await dialog.getByLabel('Client secret').fill('example-client-secret');
    await dialog.getByText('Who can sign in').click();
    await dialog.getByLabel('Only these groups can sign in').fill('family\nfriends');
    await expect(dialog).toContainText('Saving doesn’t change the sign-in page.');
    await dialog.getByRole('button', { name: 'Save and continue' }).click();
    await expect(dialog).toContainText('Step 3 of 4');
    // Saving names the provider and nothing more: single sign-on stays off.
    expect(provider.patches.at(-1)).toEqual({
      issuer, client_id: 'outpost', client_secret: 'example-client-secret',
      display_name: 'Example ID', allowed_groups: ['family', 'friends'],
    });
    // Untested, there is no way past this step.
    await expect(dialog.getByRole('button', { name: 'Go on without testing' })).toHaveCount(0);

    // Step 3: the test sign-in leaves for the provider and comes back to the last step.
    await dialog.getByRole('button', { name: 'Test sign-in' }).click();
    await expect(page).toHaveURL(origin + '/admin/sign-in');
    await expect(dialog).toContainText('Step 4 of 4');
    await expect(dialog.getByRole('status')).toHaveText('Test sign-in worked. People now see “Sign in with Example ID” on the sign-in page.');

    // Step 4: passwords can go only now, with a warning about getting locked out.
    const only = dialog.getByRole('radio', { name: 'Single sign-on only' });
    await expect(only).toBeEnabled();
    await expect(dialog.getByTestId('sso-lockout-warning')).toHaveCount(0);
    await only.check();
    await expect(dialog.getByTestId('sso-lockout-warning')).toContainText('outpost admin enable-hybrid');
    await dialog.getByRole('button', { name: 'Finish' }).click();
    await expect(dialog).toHaveCount(0);
    expect(provider.patches.at(-1)).toEqual({ login_mode: 'oidc_only' });

    // On: a status card in plain words.
    const status = sso.getByTestId('admin-oidc-status');
    await expect(status).toContainText('Signing in with Example ID');
    await expect(status).toContainText('Single sign-on only');
    await expect(status).toContainText('2 groups allowed');
    await expect(status).toContainText('Tested. Your account is linked.');
    await expect(status.getByRole('button', { name: 'Edit' })).toBeVisible();
    await expect(status.getByRole('button', { name: 'Test sign-in' })).toBeVisible();

    await status.getByRole('button', { name: 'Turn off' }).click();
    await page.getByRole('alertdialog', { name: 'Turn off single sign-on?' }).getByRole('button', { name: 'Turn off' }).click();
    await expect(sso.getByTestId('admin-oidc-off')).toBeVisible();
    expect(provider.patches.at(-1)).toEqual({ login_mode: 'built_in' });
  });

  test('passwords cannot be turned off without a test sign-in', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/setup', admin);
    const provider = await fakeProvider(page, origin);
    provider.settings = { ...provider.settings, login_mode: 'hybrid', issuer, client_id: 'outpost', display_name: 'Example ID', awaiting_test: true };
    // Arriving at the last step with the provider changed since its last test.
    await page.goto('/admin/sign-in?sso=setup');
    const dialog = page.getByTestId('sso-setup-dialog');
    await expect(dialog).toContainText('Step 4 of 4');
    await expect(dialog).toContainText('Do a test sign-in to offer single sign-on only.');
    await expect(dialog.getByRole('radio', { name: 'Single sign-on only' })).toBeDisabled();
    await expect(dialog.getByRole('radio', { name: 'Password or single sign-on' })).toBeChecked();
    await dialog.getByRole('button', { name: 'Close dialog' }).click();
    await expect(page.getByTestId('admin-oidc-status')).toContainText(
      'Not tested since the last change. The sign-in button stays hidden until a test sign-in works.');
  });

  test('an unfinished setup says so, and a failed test explains why', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/setup', admin);
    const provider = await fakeProvider(page, origin);
    // Details saved, dialog closed before the test: still off.
    provider.settings = { ...provider.settings, issuer, client_id: 'outpost', display_name: 'Example ID', awaiting_test: true };
    await page.goto('/admin/sign-in?sso=setup&sso_error=denied');
    const dialog = page.getByTestId('sso-setup-dialog');
    await expect(dialog).toContainText('Step 3 of 4');
    await expect(dialog.getByTestId('sso-test-failed')).toContainText('isn’t in a group that’s allowed to sign in');
    await expect(page).toHaveURL(origin + '/admin/sign-in');
    await dialog.getByRole('button', { name: 'Close dialog' }).click();

    const sso = page.getByTestId('admin-oidc');
    await expect(sso.getByTestId('admin-oidc-unfinished')).toContainText('Nobody sees a single sign-on button until your test sign-in works.');
    await sso.getByRole('button', { name: 'Continue setup' }).click();
    await expect(dialog).toContainText('Step 3 of 4');
    await expect(dialog.getByTestId('sso-test-failed')).toHaveCount(0);
  });

  test('a provider turned off on purpose reads as off, not unfinished', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/setup', admin);
    const provider = await fakeProvider(page, origin);
    provider.settings = { ...provider.settings, issuer, client_id: 'outpost', display_name: 'Example ID', awaiting_test: false };
    await page.goto('/admin/sign-in');
    const sso = page.getByTestId('admin-oidc');
    await expect(sso.getByTestId('admin-oidc-turned-off')).toContainText('Single sign-on is turned off.');
    await expect(sso.getByTestId('admin-oidc-unfinished')).toHaveCount(0);
    await sso.getByRole('button', { name: 'Turn on' }).click();
    await expect(page.getByTestId('sso-setup-dialog')).toContainText('Step 3 of 4');
  });
});

/** What a signed-out visitor sees on the sign-in page. */
async function signInPage(browser: Browser, origin: string) {
  const visitor = await newTestContext(browser, { baseURL: origin });
  const page = await visitor.newPage();
  await page.goto('/login');
  await expect(page.getByLabel('Email or username')).toBeVisible();
  return { page, close: () => visitor.close() };
}

test.describe('Single sign-on with a real provider', () => {
  test.use({ viewport: { width: 1440, height: 900 }, oidcProvider: true });
  // Go on macOS verifies certificates with the system keychain and ignores
  // SSL_CERT_FILE, so the Instance cannot trust the fake provider there.
  test.skip(process.platform === 'darwin', 'needs SSL_CERT_FILE, which Go ignores on macOS');

  test('the sign-in button appears only after the admin’s test sign-in works', async ({ page, context, origin, idp, browser }) => {
    await post(context, origin, '/auth/setup', admin);
    // The browser never visits the provider: its sign-in is answered here, and
    // Outpost checks the result with the provider server to server.
    await page.route('**/api/v1/admin/settings/oidc/test?*', async (route) => {
      const response = await route.fetch();
      const asked = (await response.json()).authorization_url as string;
      const back = idp!.authorize(asked, origin, { sub: 'admin-at-provider', email: admin.email });
      await route.fulfill({ response, json: { authorization_url: back } });
    });
    await page.goto('/admin/sign-in');
    await page.getByTestId('admin-oidc').getByRole('button', { name: 'Set up' }).click();
    const dialog = page.getByTestId('sso-setup-dialog');
    await dialog.getByRole('button', { name: 'Next' }).click();
    await dialog.getByLabel('Name on the sign-in button').fill('Example ID');
    await dialog.getByLabel('Issuer URL').fill(idp!.issuer);
    await dialog.getByLabel('Client ID').fill(idp!.clientID);
    await dialog.getByLabel('Client secret').fill(idp!.clientSecret);
    await dialog.getByRole('button', { name: 'Save and continue' }).click();
    await expect(dialog).toContainText('Step 3 of 4');

    // Saved but untested: nobody sees the button, even after the admin walks away.
    const visitor = await signInPage(browser, origin);
    await expect(visitor.page.getByTestId('oidc-login')).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Close dialog' }).click();
    await expect(page.getByTestId('admin-oidc-unfinished')).toBeVisible();
    await visitor.page.reload();
    await expect(visitor.page.getByLabel('Email or username')).toBeVisible();
    await expect(visitor.page.getByTestId('oidc-login')).toHaveCount(0);

    // The admin's test sign-in works: now everyone sees it.
    await page.getByRole('button', { name: 'Continue setup' }).click();
    await dialog.getByRole('button', { name: 'Test sign-in' }).click();
    await expect(dialog).toContainText('Step 4 of 4');
    await expect(dialog.getByRole('status')).toContainText('Test sign-in worked.');
    await dialog.getByRole('button', { name: 'Finish' }).click();
    await expect(page.getByTestId('admin-oidc-status')).toContainText('Tested. Your account is linked.');
    await visitor.page.reload();
    await expect(visitor.page.getByTestId('oidc-login')).toHaveText('Sign in with Example ID');
    await expect(visitor.page.getByLabel('Email or username')).toBeVisible();
    await visitor.close();
  });
});
