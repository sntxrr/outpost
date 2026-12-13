import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { admin, blockExternalRequests, expect, openAdminUser, post, regularUser, test } from './instance';
import { FakeS3Fixture } from './s3-fixture';

test.use({ preSeedAdmin: true });

const second = { email: 'second@example.test', password: 'outpost second user password', display_name: 'Second Person' };

function invitePath(url: string) {
  const parsed = new URL(url);
  return parsed.pathname + parsed.hash;
}

function expireStepUp(dataDir: string) {
  const database = new DatabaseSync(join(dataDir, 'outpost.db'));
  try {
    database.exec('PRAGMA busy_timeout = 5000');
    database.prepare('UPDATE sessions SET step_up_at = ?').run(new Date(Date.now() - 16 * 60_000).toISOString());
  } finally {
    database.close();
  }
}

function decodeQuotedPrintable(raw: string) {
  const split = raw.indexOf('\r\n\r\n');
  const body = split >= 0 ? raw.slice(split + 4) : raw;
  return body
    .replace(/=\r?\n/g, '')
    .replace(/=([0-9A-Fa-f]{2})/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
}

test.describe('Users & invites at desktop size', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('one table of users and invites, Add user dialog, and a details sheet', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/setup', admin);
    await post(context, origin, '/admin/users', regularUser);
    await page.goto('/admin/users');

    const rows = page.getByTestId('admin-user-row');
    await expect(rows).toHaveCount(2);
    // No more than one row of controls per user: user rows carry none at all.
    await expect(rows.getByRole('button')).toHaveCount(0);

    // Search filters as you type.
    const search = page.getByRole('searchbox', { name: 'Find by name or email' });
    await search.fill('user@');
    await expect(rows).toHaveCount(1);
    await expect(rows).toContainText(regularUser.email);
    await search.fill('');
    await expect(rows).toHaveCount(2);

    // Add user → invite link ends on a copyable link with Email delivery off note.
    await page.getByRole('button', { name: 'Add user' }).click();
    const add = page.getByTestId('add-user-dialog');
    await expect(add.getByRole('radio', { name: /Create invite link/ })).toBeChecked();
    await expect(add.getByRole('checkbox', { name: 'Email invite link to user' })).toHaveCount(0);
    await expect(add.getByTestId('invite-email-off-note')).toContainText('Email delivery');
    await expect(add.getByTestId('add-user-storage-details')).not.toHaveAttribute('open', '');
    await add.getByLabel('Their email').fill('invitee@example.test');
    await add.getByRole('button', { name: 'Create invite link' }).click();
    const result = page.getByTestId('invite-link-result');
    await expect(result).toContainText('Outpost doesn’t email it yet');
    await expect(result.getByLabel('Copy invite link')).toHaveValue(/\/invite#/);
    const firstLink = await result.getByLabel('Copy invite link').inputValue();
    await expect(result.getByRole('button', { name: 'Copy' })).toBeVisible();
    await result.getByRole('button', { name: 'Done' }).click();
    const invite = page.getByTestId('admin-invite-row').filter({ hasText: 'invitee@example.test' });
    await expect(invite).toContainText('Pending');
    await expect(invite).toContainText('Instance default');

    // A lost link is renewed atomically through /renew, replacing the old invite.
    const renewResponse = page.waitForResponse(
      (res) => res.request().method() === 'POST' && /\/api\/v1\/admin\/invites\/[^/]+\/renew$/.test(new URL(res.url()).pathname),
    );
    await invite.getByRole('button', { name: 'New link' }).click();
    expect((await renewResponse).status()).toBe(201);
    await expect(page.getByTestId('invite-link-result').getByLabel('Copy invite link')).toHaveValue(/\/invite#/);
    const renewedLink = await page.getByTestId('invite-link-result').getByLabel('Copy invite link').inputValue();
    expect(renewedLink).not.toBe(firstLink);
    await page.getByTestId('invite-link-result').getByRole('button', { name: 'Done' }).click();
    await expect(page.getByTestId('admin-invite-row')).toHaveCount(1);

    await invite.getByRole('button', { name: 'Revoke' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Revoke invite' }).click();
    await expect(page.getByTestId('admin-invite-row')).toHaveCount(0);

    // Add user → with a password.
    await page.getByRole('button', { name: 'Add user' }).click();
    await add.getByRole('radio', { name: /Create with a password/ }).check();
    const form = add.getByTestId('create-user-form');
    await form.getByLabel('Email').fill(second.email);
    await form.getByLabel('Display name (optional)').fill(second.display_name);
    await form.getByLabel('Password').fill(second.password);
    await form.getByRole('button', { name: 'Create user' }).click();
    await expect(add).toHaveCount(0);
    await expect(rows).toHaveCount(3);

    // The details sheet has its own URL and groups the actions.
    const sheet = await openAdminUser(page, second.email);
    await expect(page).toHaveURL(/\/admin\/users\/usr_/);
    for (const group of ['Storage', 'Access', 'Sharing', 'Danger zone']) {
      await expect(sheet.getByRole('heading', { name: group, exact: true })).toBeVisible();
    }
    await expect(sheet.getByRole('checkbox', { name: `Email link to ${second.email}` })).toHaveCount(0);
    await expect(sheet.getByTestId('reset-email-off-note')).toContainText('Email delivery');
    await sheet.getByRole('button', { name: 'Password reset link' }).click();
    await expect(page.getByTestId('reset-link-result').getByLabel('Copy reset link')).toHaveValue(/\/reset\/password#/);
    await page.getByTestId('reset-link-result').getByRole('button', { name: 'Done' }).click();

    await sheet.getByRole('button', { name: 'Suspend' }).click();
    const suspend = page.getByRole('alertdialog', { name: 'Suspend Second Person?' });
    await suspend.getByRole('button', { name: 'Suspend' }).click();
    await expect(sheet).toContainText('Suspended');
    await expect(rows.filter({ hasText: second.email })).toContainText('Suspended');

    // Delete is confirmed by typing the email.
    await sheet.getByRole('button', { name: 'Delete' }).click();
    const remove = page.getByRole('alertdialog', { name: 'Delete Second Person?' });
    const confirm = remove.getByRole('button', { name: 'Delete user' });
    await expect(confirm).toBeDisabled();
    await remove.getByLabel(/Type .* to confirm/).fill(second.email);
    await confirm.click();
    await expect(page).toHaveURL(origin + '/admin/users');
    await expect(rows).toHaveCount(2);
  });

  test('you cannot suspend, delete or demote yourself or the last admin', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/setup', admin);
    await post(context, origin, '/admin/users', regularUser);
    await page.goto('/admin/users');

    const self = await openAdminUser(page, admin.email);
    await expect(self.getByRole('button', { name: 'Suspend' })).toBeDisabled();
    await expect(self.getByRole('button', { name: 'Delete' })).toBeDisabled();
    await expect(self.getByRole('button', { name: 'Revoke admin' })).toBeDisabled();
    await expect(self.getByTestId('admin-user-danger-locked')).toHaveText(/your account/);

    // Another user can be made an admin, and then demoted again.
    const other = await openAdminUser(page, regularUser.email);
    await expect(other.getByRole('button', { name: 'Suspend' })).toBeEnabled();
    await other.getByRole('button', { name: 'Make admin' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Make admin' }).click();
    await expect(other.getByRole('button', { name: 'Revoke admin' })).toBeEnabled();
  });

  test('assigns Local and S3 storage on invites, handles step-up, renews without losing storage, and redeems onto pre-populated files', async ({ page, context, browser, origin, dataDir }) => {
    await post(context, origin, '/auth/setup', admin);
    const localDir = await mkdtemp(join(tmpdir(), 'outpost-invite-local-'));
    const s3 = new FakeS3Fixture();
    await s3.start();
    const localUserContext = await browser.newContext({ baseURL: origin, serviceWorkers: 'block' });
    const s3UserContext = await browser.newContext({ baseURL: origin, serviceWorkers: 'block' });
    try {
      await blockExternalRequests(localUserContext, origin);
      await blockExternalRequests(s3UserContext, origin);
      await mkdir(join(localDir, 'Reports'));
      await writeFile(join(localDir, 'Reports', 'LocalWelcome.txt'), 'Pre-populated local invite file');
      s3.put('invited/Notes/S3Welcome.txt', 'Pre-populated S3 invite object');

      await page.goto('/admin/users');

      // 1. Default-storage invites and renewals stay step-up-free even when step-up has expired.
      expireStepUp(dataDir);
      await page.getByRole('button', { name: 'Add user' }).click();
      const add = page.getByTestId('add-user-dialog');
      await expect(add.getByTestId('add-user-storage-details')).not.toHaveAttribute('open', '');
      await add.getByLabel('Their email').fill('plain-invitee@example.test');
      await add.getByRole('button', { name: 'Create invite link' }).click();
      await expect(page.getByTestId('step-up-dialog')).toHaveCount(0);
      await expect(page.getByTestId('invite-link-result')).toBeVisible();
      await page.getByTestId('invite-link-result').getByRole('button', { name: 'Done' }).click();
      const plainRow = page.getByTestId('admin-invite-row').filter({ hasText: 'plain-invitee@example.test' });
      await expect(plainRow).toContainText('Instance default');

      const plainRenew = page.waitForResponse(
        (res) => res.request().method() === 'POST' && /\/api\/v1\/admin\/invites\/[^/]+\/renew$/.test(new URL(res.url()).pathname),
      );
      await plainRow.getByRole('button', { name: 'New link' }).click();
      expect((await plainRenew).status()).toBe(201);
      await expect(page.getByTestId('step-up-dialog')).toHaveCount(0);
      await page.getByTestId('invite-link-result').getByRole('button', { name: 'Done' }).click();

      // 2. Local directory invite prompts for step-up when aged, surfaces validation & overlap errors, renews with step-up, and redeems onto files.
      await page.getByRole('button', { name: 'Add user' }).click();
      await add.getByLabel('Their email').fill('local-invitee@example.test');
      const details = add.getByTestId('add-user-storage-details');
      await details.locator('summary').click();
      await expect(details.getByRole('radio', { name: 'Instance default' })).toBeChecked();
      await details.getByRole('radio', { name: 'Local directory' }).check();
      const pathInput = details.getByLabel('Local directory override');
      await pathInput.fill('relative-path');
      await add.getByRole('button', { name: 'Create invite link' }).click();

      // Step-up prompts seamlessly before the custom-storage invite request runs.
      const stepUp = page.getByTestId('step-up-dialog');
      await expect(stepUp).toBeVisible();
      await stepUp.getByLabel('Current password').fill(admin.password);
      await stepUp.getByRole('button', { name: 'Verify and continue' }).click();
      await expect(stepUp).toHaveCount(0);

      // Invalid relative path surfaces inline (422) and focuses the path field.
      await expect(pathInput).toBeFocused();
      await expect(pathInput).toHaveAttribute('aria-invalid', 'true');
      await expect(add.getByRole('alert')).toContainText(/absolute path/i);

      // Valid local directory succeeds.
      await pathInput.fill(localDir);
      await add.getByRole('button', { name: 'Create invite link' }).click();
      const result = page.getByTestId('invite-link-result');
      const firstLocalLink = await result.getByLabel('Copy invite link').inputValue();
      expect(firstLocalLink).toMatch(/\/invite#/);
      await result.getByRole('button', { name: 'Done' }).click();

      const localRow = page.getByTestId('admin-invite-row').filter({ hasText: 'local-invitee@example.test' });
      await expect(localRow).toContainText(`Local: ${localDir}`);

      // Overlapping local directory surfaces 409 inline in the dialog.
      await page.getByRole('button', { name: 'Add user' }).click();
      await add.getByLabel('Their email').fill('overlap-invitee@example.test');
      await add.getByTestId('add-user-storage-details').locator('summary').click();
      await add.getByRole('radio', { name: 'Local directory' }).check();
      const overlapPathInput = add.getByLabel('Local directory override');
      await overlapPathInput.fill(localDir);
      const overlapResp = page.waitForResponse(
        (res) => res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/v1/admin/invites',
      );
      await add.getByRole('button', { name: 'Create invite link' }).click();
      expect((await overlapResp).status()).toBe(409);
      await expect(overlapPathInput).toBeFocused();
      await expect(overlapPathInput).toHaveAttribute('aria-invalid', 'true');
      await expect(overlapPathInput).toHaveAccessibleDescription(/overlap/i);
      await expect(add.getByRole('alert')).toContainText(/overlap/i);
      await page.keyboard.press('Escape');
      await expect(add).toHaveCount(0);

      // Renewing a custom-storage invite prompts for step-up when aged and preserves the assigned storage.
      expireStepUp(dataDir);
      await localRow.getByRole('button', { name: 'New link' }).click();
      await expect(stepUp).toBeVisible();
      await stepUp.getByLabel('Current password').fill(admin.password);
      const localRenew = page.waitForResponse(
        (res) => res.request().method() === 'POST' && /\/api\/v1\/admin\/invites\/[^/]+\/renew$/.test(new URL(res.url()).pathname),
      );
      await stepUp.getByRole('button', { name: 'Verify and continue' }).click();
      expect((await localRenew).status()).toBe(201);
      const renewedLocalLink = await result.getByLabel('Copy invite link').inputValue();
      expect(renewedLocalLink).toMatch(/\/invite#/);
      expect(renewedLocalLink).not.toBe(firstLocalLink);
      await result.getByRole('button', { name: 'Done' }).click();
      await expect(localRow).toContainText(`Local: ${localDir}`);

      // Redeem the renewed local invite and verify pre-populated files are browsable in Drive.
      const localUserPage = await localUserContext.newPage();
      await localUserPage.goto(invitePath(renewedLocalLink));
      const inviteForm = localUserPage.getByTestId('invite-form');
      await inviteForm.getByLabel('Password').fill('local invitee password');
      await inviteForm.getByRole('button', { name: 'Accept invitation' }).click();
      await expect(localUserPage.getByRole('status')).toContainText('Your account is ready.');
      await post(localUserContext, origin, '/auth/login', { identifier: 'local-invitee@example.test', password: 'local invitee password' });
      await localUserPage.goto('/drive');
      await localUserPage.getByRole('table', { name: 'All files list' }).getByRole('link', { name: 'Reports', exact: true }).click();
      await expect(localUserPage.getByRole('cell', { name: 'LocalWelcome.txt', exact: true })).toBeVisible();

      // 3. S3 invite verifies live preview, ADR-0021 permissions, 502 error handling, Storage column summary, renewal, and redemption.
      await page.getByRole('button', { name: 'Add user' }).click();
      await add.getByLabel('Their email').fill('s3-invitee@example.test');
      await add.getByTestId('add-user-storage-details').locator('summary').click();
      await add.getByRole('radio', { name: 'S3-compatible storage' }).check();
      await add.getByLabel('Endpoint URL').fill(s3.endpoint);
      await add.getByLabel('Region').fill(s3.region);
      await add.getByLabel('Bucket', { exact: true }).fill(s3.bucket);
      await expect(add.getByText(`${s3.bucket}/ (bucket root)`, { exact: true })).toBeVisible();
      await add.getByLabel('Prefix (optional)').fill('invited');
      await expect(add.getByText(`${s3.bucket}/invited`, { exact: true })).toBeVisible();
      const write = add.getByRole('checkbox', { name: 'Write', exact: true });
      const remove = add.getByRole('checkbox', { name: 'Delete', exact: true });
      await expect(remove).toBeDisabled();
      await write.check();
      await remove.check();
      await write.uncheck();
      await expect(remove).not.toBeChecked();
      await expect(remove).toBeDisabled();
      await write.check();
      await add.getByRole('checkbox', { name: 'Use path-style bucket URLs' }).check();

      // Invalid S3 credentials surface 502 verification error inline without falsely flagging Endpoint URL.
      await add.getByLabel('Access key ID').fill('INVALIDKEY');
      await add.getByLabel('Secret access key').fill('invalid-secret');
      const badS3Resp = page.waitForResponse(
        (res) => res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/v1/admin/invites',
      );
      await add.getByRole('button', { name: 'Create invite link' }).click();
      expect((await badS3Resp).status()).toBe(502);
      await expect(add.getByRole('alert')).toContainText(/S3|connect|read|permission|denied/i);
      await expect(add.getByLabel('Endpoint URL')).not.toHaveAttribute('aria-invalid', 'true');

      // Valid S3 credentials create the invite.
      await add.getByLabel('Access key ID').fill(s3.accessKey);
      await add.getByLabel('Secret access key').fill(s3.secretKey);
      await add.getByRole('button', { name: 'Create invite link' }).click();
      const firstS3Link = await result.getByLabel('Copy invite link').inputValue();
      expect(firstS3Link).toMatch(/\/invite#/);
      await result.getByRole('button', { name: 'Done' }).click();

      const s3Row = page.getByTestId('admin-invite-row').filter({ hasText: 's3-invitee@example.test' });
      await expect(s3Row).toContainText(`S3: ${s3.bucket}/invited`);

      // Renew S3 invite without losing its storage assignment.
      const s3Renew = page.waitForResponse(
        (res) => res.request().method() === 'POST' && /\/api\/v1\/admin\/invites\/[^/]+\/renew$/.test(new URL(res.url()).pathname),
      );
      await s3Row.getByRole('button', { name: 'New link' }).click();
      expect((await s3Renew).status()).toBe(201);
      const renewedS3Link = await result.getByLabel('Copy invite link').inputValue();
      expect(renewedS3Link).toMatch(/\/invite#/);
      expect(renewedS3Link).not.toBe(firstS3Link);
      await result.getByRole('button', { name: 'Done' }).click();
      await expect(s3Row).toContainText(`S3: ${s3.bucket}/invited`);

      // Redeem S3 invite and verify pre-populated objects are browsable in Drive.
      const s3UserPage = await s3UserContext.newPage();
      await s3UserPage.goto(invitePath(renewedS3Link));
      const s3InviteForm = s3UserPage.getByTestId('invite-form');
      await s3InviteForm.getByLabel('Password').fill('s3 invitee password');
      await s3InviteForm.getByRole('button', { name: 'Accept invitation' }).click();
      await expect(s3UserPage.getByRole('status')).toContainText('Your account is ready.');
      await post(s3UserContext, origin, '/auth/login', { identifier: 's3-invitee@example.test', password: 's3 invitee password' });
      await s3UserPage.goto('/drive');
      await s3UserPage.getByRole('table', { name: 'All files list' }).getByRole('link', { name: 'Notes', exact: true }).click();
      await expect(s3UserPage.getByRole('cell', { name: 'S3Welcome.txt', exact: true })).toBeVisible();

      // Empty-prefix S3 invite renders cleanly as "S3: <bucket>" (without a trailing slash).
      const rootS3 = new FakeS3Fixture();
      await rootS3.start();
      try {
        await page.getByRole('button', { name: 'Add user' }).click();
        await add.getByLabel('Their email').fill('s3-root-invitee@example.test');
        await add.getByTestId('add-user-storage-details').locator('summary').click();
        await add.getByRole('radio', { name: 'S3-compatible storage' }).check();
        await add.getByLabel('Endpoint URL').fill(rootS3.endpoint);
        await add.getByLabel('Region').fill(rootS3.region);
        await add.getByLabel('Bucket', { exact: true }).fill(rootS3.bucket);
        await add.getByRole('checkbox', { name: 'Use path-style bucket URLs' }).check();
        await add.getByLabel('Access key ID').fill(rootS3.accessKey);
        await add.getByLabel('Secret access key').fill(rootS3.secretKey);
        await add.getByRole('button', { name: 'Create invite link' }).click();
        await expect(result.getByLabel('Copy invite link')).toHaveValue(/\/invite#/);
        await result.getByRole('button', { name: 'Done' }).click();
        const rootS3Row = page.getByTestId('admin-invite-row').filter({ hasText: 's3-root-invitee@example.test' });
        await expect(rootS3Row.locator('.admin-users-storage')).toHaveText(`S3: ${rootS3.bucket}`);
      } finally {
        await rootS3.close();
      }
    } finally {
      await localUserContext.close();
      await s3UserContext.close();
      await s3.close();
      await rm(localDir, { force: true, recursive: true });
    }
  });

  test('creates a direct user with a custom local storage location and verifies immediate Drive access', async ({ page, context, browser, origin }) => {
    await post(context, origin, '/auth/setup', admin);
    const directDir = await mkdtemp(join(tmpdir(), 'outpost-direct-local-'));
    const userContext = await browser.newContext({ baseURL: origin, serviceWorkers: 'block' });
    try {
      await blockExternalRequests(userContext, origin);
      await mkdir(join(directDir, 'Projects'));
      await writeFile(join(directDir, 'Projects', 'DirectPlan.txt'), 'Pre-populated direct user file');

      await page.goto('/admin/users');
      await page.getByRole('button', { name: 'Add user' }).click();
      const add = page.getByTestId('add-user-dialog');
      await add.getByRole('radio', { name: /Create with a password/ }).check();
      const form = add.getByTestId('create-user-form');
      await form.getByLabel('Email').fill('direct-storage@example.test');
      await form.getByLabel('Display name (optional)').fill('Direct Storage User');
      await form.getByLabel('Password').fill('direct storage password');

      const details = form.getByTestId('add-user-storage-details');
      await expect(details).not.toHaveAttribute('open', '');
      await details.locator('summary').click();
      await expect(details.getByRole('radio', { name: 'Instance default' })).toBeChecked();
      await details.getByRole('radio', { name: 'Local directory' }).check();
      await details.getByLabel('Local directory override').fill(directDir);
      await form.getByRole('button', { name: 'Create user' }).click();
      await expect(add).toHaveCount(0);
      await expect(page.getByTestId('admin-user-row').filter({ hasText: 'direct-storage@example.test' })).toBeVisible();

      // Verify Add user storage disclosure renders cleanly across all three Surface styles in light and dark mode.
      await page.getByRole('button', { name: 'Add user' }).click();
      const surfaceDetails = add.getByTestId('add-user-storage-details');
      await surfaceDetails.locator('summary').click();
      await surfaceDetails.getByRole('radio', { name: 'S3-compatible storage' }).check();
      const modeBackgrounds = new Map<string, string>();
      for (const surface of ['inset', 'hybrid', 'flat'] as const) {
        for (const colorMode of ['light', 'dark'] as const) {
          await page.evaluate(({ s, m }) => {
            document.documentElement.dataset.surface = s;
            document.documentElement.dataset.mode = m;
          }, { s: surface, m: colorMode });
          await expect(surfaceDetails).toBeVisible();
          const metrics = await surfaceDetails.evaluate((el) => {
            const style = getComputedStyle(el);
            const summaryStyle = getComputedStyle(el.querySelector('summary')!);
            return {
              overflow: el.scrollWidth > el.clientWidth + 1,
              background: style.backgroundColor,
              color: summaryStyle.color,
            };
          });
          expect(metrics.overflow, `${surface}/${colorMode} should not overflow horizontally`).toBe(false);
          expect(metrics.color, `${surface}/${colorMode} summary text should differ from background`).not.toBe(metrics.background);
          modeBackgrounds.set(`${surface}:${colorMode}`, metrics.background);
        }
        expect(modeBackgrounds.get(`${surface}:light`), `${surface} light and dark backgrounds should differ`).not.toBe(modeBackgrounds.get(`${surface}:dark`));
      }
      await page.keyboard.press('Escape');
      await expect(add).toHaveCount(0);

      // New user immediately sees pre-populated files in Drive.
      await post(userContext, origin, '/auth/login', { identifier: 'direct-storage@example.test', password: 'direct storage password' });
      const userPage = await userContext.newPage();
      await userPage.goto('/drive');
      await userPage.getByRole('table', { name: 'All files list' }).getByRole('link', { name: 'Projects', exact: true }).click();
      await expect(userPage.getByRole('cell', { name: 'DirectPlan.txt', exact: true })).toBeVisible();
    } finally {
      await userContext.close();
      await rm(directDir, { force: true, recursive: true });
    }
  });

  test('restores keyboard focus on Escape and close across Add user, UserSheet, deep links, delete fallbacks, and menu-opened dialogs', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/setup', admin);
    await post(context, origin, '/admin/users', regularUser);
    await post(context, origin, '/admin/invites', { email: 'pending@example.test' });
    await page.goto('/admin/users');

    const addUserBtn = page.getByRole('button', { name: 'Add user' });
    await expect(addUserBtn).toBeVisible();

    // 1. Add user dialog (with autoFocus email field) returns focus to Add user on Escape.
    await addUserBtn.focus();
    await addUserBtn.click();
    const addDialog = page.getByTestId('add-user-dialog');
    await expect(addDialog).toBeVisible();
    await expect(addDialog.getByLabel('Their email')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(addDialog).toHaveCount(0);
    await expect(addUserBtn).toBeFocused();

    // 2. UserSheet opened from a row link returns focus to that exact row link on Escape,
    //    and nested Dialog / ConfirmDialog closures keep focus inside the sheet.
    const userRow = page.getByTestId('admin-user-row').filter({ hasText: regularUser.email });
    const userLink = userRow.getByRole('link');
    await userLink.focus();
    await userLink.click();
    const sheet = page.getByTestId('admin-user-sheet');
    await expect(sheet).toBeVisible();
    await expect(page).toHaveURL(/\/admin\/users\/usr_/);
    const deepLinkURL = page.url();

    const spaceUsedBtn = sheet.getByRole('button', { name: 'Space used', exact: true });
    await spaceUsedBtn.click();
    const usageDialog = page.getByTestId('user-storage-usage-dialog');
    await expect(usageDialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(usageDialog).toHaveCount(0);
    await expect(spaceUsedBtn).toBeFocused();

    const suspendBtn = sheet.getByRole('button', { name: 'Suspend', exact: true });
    await suspendBtn.click();
    const suspendDialog = page.getByRole('alertdialog', { name: /^Suspend / });
    await expect(suspendDialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(suspendDialog).toHaveCount(0);
    await expect(suspendBtn).toBeFocused();

    await page.keyboard.press('Escape');
    await expect(sheet).toHaveCount(0);
    await expect(page).toHaveURL(origin + '/admin/users');
    await expect(userLink).toBeFocused();

    // 3. Deep-linked /admin/users/$userId visits return focus cleanly on Escape (never document.body).
    await page.goto(deepLinkURL);
    await expect(sheet).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(sheet).toHaveCount(0);
    await expect(page).toHaveURL(origin + '/admin/users');
    await expect(userLink).toBeFocused();

    // 4. Delete confirmation fallbacks: cancelling returns to the button; deleting the row falls back cleanly.
    const inviteRow = page.getByTestId('admin-invite-row').filter({ hasText: 'pending@example.test' });
    const revokeBtn = inviteRow.getByRole('button', { name: 'Revoke', exact: true });
    await revokeBtn.click();
    const revokeDialog = page.getByRole('alertdialog', { name: /Revoke the invite/ });
    await expect(revokeDialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(revokeDialog).toHaveCount(0);
    await expect(revokeBtn).toBeFocused();

    await revokeBtn.click();
    await revokeDialog.getByRole('button', { name: 'Revoke invite', exact: true }).click();
    await expect(inviteRow).toHaveCount(0);
    await expect(addUserBtn).toBeFocused();

    // Deleting a user from UserSheet unmounts both ConfirmDialog and UserSheet and falls back to Add user.
    await userLink.click();
    await expect(sheet).toBeVisible();
    const deleteBtn = sheet.getByRole('button', { name: 'Delete', exact: true });
    await deleteBtn.click();
    const deleteDialog = page.getByRole('alertdialog', { name: /^Delete / });
    await expect(deleteDialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(deleteDialog).toHaveCount(0);
    await expect(deleteBtn).toBeFocused();

    await deleteBtn.click();
    await deleteDialog.getByLabel(/Type .* to confirm/).fill(regularUser.email);
    await deleteDialog.getByRole('button', { name: 'Delete user', exact: true }).click();
    await expect(sheet).toHaveCount(0);
    await expect(page).toHaveURL(origin + '/admin/users');
    await expect(userRow).toHaveCount(0);
    await expect(addUserBtn).toBeFocused();

    // 5. Menu-opened Dialog and ConfirmDialog (whose triggering menu item unmounts as the menu closes) return focus to the menu trigger.
    await page.goto('/contacts');
    const bookMenuBtn = page.getByRole('button', { name: 'More actions for Contacts', exact: true });
    await expect(bookMenuBtn).toBeVisible();
    await bookMenuBtn.click();
    await page.getByRole('menuitem', { name: 'Rename…', exact: true }).click();
    const renameDialog = page.getByTestId('address-book-dialog');
    await expect(renameDialog).toBeVisible();
    await expect(renameDialog.getByLabel('Name')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(renameDialog).toHaveCount(0);
    await expect(bookMenuBtn).toBeFocused();

    await bookMenuBtn.click();
    await page.getByRole('menuitem', { name: 'Delete…', exact: true }).click();
    const deleteBookDialog = page.getByTestId('delete-address-book');
    await expect(deleteBookDialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(deleteBookDialog).toHaveCount(0);
    await expect(bookMenuBtn).toBeFocused();
  });
});

test.describe('Users & invites email delivery when SMTP is configured', () => {
  test.use({ fakeMailSMTPAllowNoAuth: true, viewport: { width: 1440, height: 900 } });

  test('emails invites, renewals, and password/2FA reset links while keeping copyable fallback', async ({ page, context, origin, fakeMail }) => {
    await post(context, origin, '/auth/setup', admin);
    await post(context, origin, '/admin/users', regularUser);
    const smtpRes = await context.request.patch(origin + '/api/v1/admin/settings/smtp', {
      headers: { Origin: origin },
      data: {
        host: fakeMail.smtpHost,
        port: fakeMail.smtpPort,
        security: 'local_bridge',
        from_address: 'outpost@example.test',
      },
    });
    await expect(smtpRes).toBeOK();

    await page.goto('/admin/users');

    // 1. Creating an invite emails the link by default when SMTP is on.
    await page.getByRole('button', { name: 'Add user' }).click();
    const add = page.getByTestId('add-user-dialog');
    const emailInviteCheck = add.getByRole('checkbox', { name: 'Email invite link to user' });
    await expect(emailInviteCheck).toBeVisible();
    await expect(emailInviteCheck).toBeChecked();
    await expect(add.getByTestId('invite-email-off-note')).toHaveCount(0);
    await add.getByLabel('Their email').fill('emailed@example.test');
    await add.getByRole('button', { name: 'Create invite link' }).click();

    const inviteResult = page.getByTestId('invite-link-result');
    await expect(inviteResult).toContainText('Invite created — email queued for emailed@example.test.');
    await expect(inviteResult).toContainText('Admin → Background jobs');
    const firstInviteInput = inviteResult.getByLabel('Copy invite link');
    await expect(firstInviteInput).toHaveValue(/\/invite#/);
    const firstInviteURL = await firstInviteInput.inputValue();
    await expect(inviteResult.getByRole('button', { name: 'Copy' })).toBeVisible();
    await inviteResult.getByRole('button', { name: 'Done' }).click();

    await expect.poll(async () => (await fakeMail.smtpMessages()).length).toBe(1);
    const afterFirstInvite = await fakeMail.smtpMessages();
    expect(afterFirstInvite[0]?.from).toBe('outpost@example.test');
    expect(afterFirstInvite[0]?.to).toEqual(['emailed@example.test']);
    expect(decodeQuotedPrintable(afterFirstInvite[0]!.data)).toContain(firstInviteURL);

    // 2. Unchecking "Email invite link to user" skips emailing.
    await page.getByRole('button', { name: 'Add user' }).click();
    await expect(emailInviteCheck).toBeChecked();
    await emailInviteCheck.uncheck();
    await add.getByLabel('Their email').fill('manual@example.test');
    const skippedInviteResp = page.waitForResponse(
      (res) => res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/v1/admin/invites',
    );
    await add.getByRole('button', { name: 'Create invite link' }).click();
    const skippedInviteBody = await (await skippedInviteResp).json() as { email_delivery: { status: string } };
    expect(skippedInviteBody.email_delivery.status).toBe('skipped');
    await expect(inviteResult).toContainText('No email was sent');
    await expect(inviteResult).not.toContainText('email queued');
    await expect(inviteResult.getByLabel('Copy invite link')).toHaveValue(/\/invite#/);
    await inviteResult.getByRole('button', { name: 'Done' }).click();

    // 3. "New link" calls /renew and emails a fresh link.
    const emailedRow = page.getByTestId('admin-invite-row').filter({ hasText: 'emailed@example.test' });
    const renewResp = page.waitForResponse(
      (res) => res.request().method() === 'POST' && /\/api\/v1\/admin\/invites\/[^/]+\/renew$/.test(new URL(res.url()).pathname),
    );
    await emailedRow.getByRole('button', { name: 'New link' }).click();
    expect((await renewResp).status()).toBe(201);
    await expect(inviteResult).toContainText('Invite created — email queued for emailed@example.test.');
    await expect(inviteResult).toContainText('Admin → Background jobs');
    const renewedInviteURL = await inviteResult.getByLabel('Copy invite link').inputValue();
    expect(renewedInviteURL).toMatch(/\/invite#/);
    expect(renewedInviteURL).not.toBe(firstInviteURL);
    await inviteResult.getByRole('button', { name: 'Done' }).click();

    await expect.poll(async () => (await fakeMail.smtpMessages()).length).toBe(2);
    const afterRenew = await fakeMail.smtpMessages();
    expect(afterRenew[1]?.to).toEqual(['emailed@example.test']);
    expect(decodeQuotedPrintable(afterRenew[1]!.data)).toContain(renewedInviteURL);
    // Confirm the skipped invite never sent an email.
    expect(afterRenew.some((msg) => msg.to.includes('manual@example.test'))).toBe(false);

    // 4. Admin password & 2FA reset links email the User while keeping the copyable fallback link.
    const sheet = await openAdminUser(page, regularUser.email);
    const emailResetCheck = sheet.getByRole('checkbox', { name: `Email link to ${regularUser.email}` });
    await expect(emailResetCheck).toBeVisible();
    await expect(emailResetCheck).toBeChecked();
    await expect(sheet.getByTestId('reset-email-off-note')).toHaveCount(0);

    await sheet.getByRole('button', { name: 'Password reset link' }).click();
    const resetResult = page.getByTestId('reset-link-result');
    await expect(resetResult).toContainText(`Password reset link created — email queued for ${regularUser.email}.`);
    await expect(resetResult).toContainText('Admin → Background jobs');
    const pwResetURL = await resetResult.getByLabel('Copy reset link').inputValue();
    expect(pwResetURL).toMatch(/\/reset\/password#/);
    await expect(resetResult.getByRole('button', { name: 'Copy' })).toBeVisible();
    await resetResult.getByRole('button', { name: 'Done' }).click();

    await expect.poll(async () => (await fakeMail.smtpMessages()).length).toBe(3);
    const afterPasswordReset = await fakeMail.smtpMessages();
    expect(afterPasswordReset[2]?.to).toEqual([regularUser.email]);
    expect(decodeQuotedPrintable(afterPasswordReset[2]!.data)).toContain(pwResetURL);

    await sheet.getByRole('button', { name: '2FA reset link' }).click();
    await expect(resetResult).toContainText(`2FA reset link created — email queued for ${regularUser.email}.`);
    await expect(resetResult).toContainText('Admin → Background jobs');
    const totpResetURL = await resetResult.getByLabel('Copy reset link').inputValue();
    expect(totpResetURL).toMatch(/\/reset\/totp#/);
    await resetResult.getByRole('button', { name: 'Done' }).click();

    await expect.poll(async () => (await fakeMail.smtpMessages()).length).toBe(4);
    const afterTOTPReset = await fakeMail.smtpMessages();
    expect(afterTOTPReset[3]?.to).toEqual([regularUser.email]);
    expect(decodeQuotedPrintable(afterTOTPReset[3]!.data)).toContain(totpResetURL);

    // Unchecking "Email link to {email}" skips emailing on reset links too.
    await emailResetCheck.uncheck();
    const skippedResetResp = page.waitForResponse(
      (res) => res.request().method() === 'POST' && /\/api\/v1\/admin\/users\/[^/]+\/reset-links$/.test(new URL(res.url()).pathname),
    );
    await sheet.getByRole('button', { name: 'Password reset link' }).click();
    const skippedResetBody = await (await skippedResetResp).json() as { email_delivery: { status: string } };
    expect(skippedResetBody.email_delivery.status).toBe('skipped');
    await expect(resetResult).toContainText('No email was sent');
    await expect(resetResult).not.toContainText('email queued');
    const skippedResetURL = await resetResult.getByLabel('Copy reset link').inputValue();
    expect(skippedResetURL).toMatch(/\/reset\/password#/);
    await resetResult.getByRole('button', { name: 'Done' }).click();

    const finalMessages = await fakeMail.smtpMessages();
    expect(finalMessages).toHaveLength(4);
    expect(finalMessages.some((msg) => decodeQuotedPrintable(msg.data).includes(skippedResetURL))).toBe(false);
  });
});

test.describe('Users & invites at phone size', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test('two-line rows and a full-page user with its own URL', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/setup', admin);
    await post(context, origin, '/admin/users', regularUser);
    await post(context, origin, '/admin/invites', { email: 'invitee@example.test' });
    await page.goto('/admin/users');

    const row = page.getByTestId('admin-user-row').filter({ hasText: regularUser.email });
    await expect(row).toBeVisible();
    await expect(row.getByText('Active')).toBeVisible();
    const box = await row.boundingBox();
    expect(box!.height).toBeLessThan(80);
    const invite = page.getByTestId('admin-invite-row');
    await expect(invite.getByRole('button', { name: 'New link' })).toBeVisible();
    const renewResp = page.waitForResponse(
      (res) => res.request().method() === 'POST' && /\/api\/v1\/admin\/invites\/[^/]+\/renew$/.test(new URL(res.url()).pathname),
    );
    await invite.getByRole('button', { name: 'New link' }).tap();
    expect((await renewResp).status()).toBe(201);
    const result = page.getByTestId('invite-link-result');
    await expect(result.getByLabel('Copy invite link')).toHaveValue(/\/invite#/);
    await result.getByRole('button', { name: 'Done' }).tap();
    await expect(result).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

    await row.getByRole('link').tap();
    const sheet = page.getByTestId('admin-user-sheet');
    await expect(sheet.getByRole('heading', { name: 'Danger zone' })).toBeVisible();
    const sheetBox = await sheet.boundingBox();
    expect(sheetBox!.width).toBeGreaterThanOrEqual(389);
    const url = page.url();
    await page.reload();
    await expect(page).toHaveURL(url);
    await expect(page.getByTestId('admin-user-sheet')).toContainText(regularUser.email);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  });
});
