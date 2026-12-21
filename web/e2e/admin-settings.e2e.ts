import type { BrowserContext } from '@playwright/test';
import { admin, expect, post, test } from './instance';

async function setting(context: BrowserContext, origin: string, key: string) {
  const response = await context.request.get(origin + '/api/v1/admin/settings');
  const body = (await response.json()) as { settings?: { key: string; value: unknown }[] };
  return body.settings?.find((item) => item.key === key)?.value;
}

test.describe('Admin settings at desktop size', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('General is rows in plain words, with dialogs and instant switches instead of one big form', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/setup', admin);
    await page.goto('/admin/general');
    const general = page.getByTestId('admin-general');
    await expect(general.getByRole('heading', { name: 'Server' })).toBeVisible();
    await expect(general.getByRole('button', { name: /Save general settings/ })).toHaveCount(0);
    await expect(general.getByText('Local storage directory')).toHaveCount(0);
    await expect(general).toContainText('Password');
    // The address comes from the server's environment, so it is read-only here.
    const address = page.getByTestId('public-url-row');
    await expect(address).toContainText('Managed by config');
    await expect(address.getByRole('button')).toHaveCount(0);
    // The whole page stays compact (includes the Mobile push enrollment section and verbatim privacy disclosure).
    const box = await general.boundingBox();
    expect(box!.y + box!.height).toBeLessThanOrEqual(2260);

    await general.getByRole('button', { name: 'Edit name' }).click();
    const nameDialog = page.getByTestId('instance-name-dialog');
    await nameDialog.getByLabel('Name').fill('Rivera Family Server');
    await nameDialog.getByRole('button', { name: 'Save' }).click();
    await expect(nameDialog).toHaveCount(0);
    await expect(general).toContainText('Rivera Family Server');

    await general.getByRole('button', { name: 'Edit share link expiry' }).click();
    const lifetime = page.getByTestId('share-lifetime-dialog');
    await lifetime.getByRole('radio', { name: '7 days' }).check();
    await lifetime.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByTestId('share-lifetime-row')).toContainText('7 days');
    expect(await setting(context, origin, 'shares.max_lifetime_hours')).toBe(168);

    // Pausing share links asks first; Cancel leaves them on.
    const sharing = general.getByRole('switch', { name: 'Share links' });
    await expect(sharing).toBeChecked();
    await sharing.click();
    const pause = page.getByRole('alertdialog', { name: 'Pause all share links?' });
    await expect(pause).toContainText('stops opening');
    await pause.getByRole('button', { name: 'Cancel' }).click();
    await expect(sharing).toBeChecked();
    expect(await setting(context, origin, 'shares.enabled')).toBe(true);
    await sharing.click();
    await pause.getByRole('button', { name: 'Pause share links' }).click();
    await expect(sharing).not.toBeChecked();
    await expect(page.getByText('Share links paused')).toBeVisible();
    await page.getByRole('button', { name: 'Undo' }).click();
    await expect(sharing).toBeChecked();

    // A pick-one setting saves as soon as it changes.
    await general.getByTestId('mail_remote_image_proxy').selectOption('direct');
    await expect(page.getByText('Picture loading updated')).toBeVisible();
    await expect.poll(() => setting(context, origin, 'mail.remote_image_proxy')).toBe(false);

    // DKIM sender checks switch saves immediately too.
    const dkimSwitch = general.getByTestId('mail-dkim-dns-switch');
    await expect(dkimSwitch).toBeChecked();
    await dkimSwitch.click();
    await expect(page.getByText('DKIM sender checks are off')).toBeVisible();
    await expect.poll(() => setting(context, origin, 'mail.dkim_dns_verification')).toBe(false);
    await dkimSwitch.click();
    await expect(page.getByText('DKIM sender checks are on')).toBeVisible();
    await expect.poll(() => setting(context, origin, 'mail.dkim_dns_verification')).toBe(true);
  });

  test('Sign-in & security holds sign-up and session lifetime above single sign-on', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/setup', admin);
    await page.goto('/admin/sign-in');
    const rows = page.getByTestId('admin-sign-in-settings');
    await expect(page.getByTestId('admin-oidc')).toBeVisible();

    await rows.getByTestId('registration_mode').selectOption('open');
    await expect(page.getByText('Sign-up setting updated')).toBeVisible();
    await expect.poll(() => setting(context, origin, 'auth.registration_mode')).toBe('open');

    const sessions = page.getByTestId('session-lifetime-row');
    await expect(sessions).toContainText(/Sign out after \d+ days idle/);
    await sessions.getByRole('button', { name: 'Edit sign-in lifetime' }).click();
    const dialog = page.getByTestId('session-lifetime-dialog');
    // App sign-in lifetimes stay out of the way until asked for.
    await expect(dialog.getByLabel('Apps sign out after this many days idle')).toBeHidden();
    await dialog.getByText('Advanced: phone and desktop apps').click();
    await expect(dialog.getByLabel('Apps sign out after this many days idle')).toBeVisible();
    await dialog.getByLabel('Sign out after this many days idle', { exact: true }).fill('14');
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(sessions).toContainText('Sign out after 14 days idle');
  });

  test('Storage shows where files go and confirms a switch before saving', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/setup', admin);
    await page.goto('/admin/storage');
    await expect(page.getByTestId('admin-storage-usage')).toBeVisible();
    const backend = page.getByTestId('storage-backend-row');
    await expect(backend).toContainText('Local directory');
    await expect(backend).toContainText('Applies after restart');

    await backend.getByRole('button', { name: 'Edit storage location' }).click();
    const dialog = page.getByTestId('storage-settings-dialog');
    await dialog.getByRole('radio', { name: 'S3-compatible storage' }).check();
    await dialog.getByLabel('Endpoint URL').fill('https://s3.example.test');
    await dialog.getByLabel('Bucket', { exact: true }).fill('family-files');
    await dialog.getByLabel('Access key ID').fill('example-key');
    await dialog.getByLabel('Secret access key').fill('example-secret');
    await dialog.getByRole('button', { name: 'Save' }).click();
    const confirm = page.getByRole('alertdialog', { name: 'Store new files in S3?' });
    await expect(confirm).toContainText('not moved');
    await confirm.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(backend).toContainText('Local directory');

    // Sizes are typed with a unit, and the warning line is spelled out.
    await page.getByRole('button', { name: 'Edit default storage warning' }).click();
    const threshold = page.getByTestId('default-threshold-dialog');
    await threshold.getByRole('checkbox', { name: 'No limit' }).setChecked(false);
    await threshold.getByLabel('Amount').fill('50');
    await threshold.getByLabel('Unit').selectOption('GB');
    await expect(threshold).toContainText('Warnings begin at 42.5 GB.');
    await threshold.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByTestId('default-storage-threshold')).toContainText('50 GB');
  });
});
