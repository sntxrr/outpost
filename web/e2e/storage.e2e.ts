import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { admin, blockExternalRequests, driveMenuItem, expect, newTestContext, openAdminUser, openUserMenu, post, regularUser, searchIn, test } from './instance';
import { FakeS3Fixture } from './s3-fixture';
import type { components } from '../src/api/schema';

test.describe('Workspace storage', () => {
  test.use({ driveSeed: admin, managedStorageSlug: 'drive-smoke' });

  test('an Admin attaches a directory and only its Workspace owner can browse it', async ({ page, context, browser, origin }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/admin/users', regularUser);

    const attached = await mkdtemp(join(tmpdir(), 'outpost-attachment-'));
    const userContext = await newTestContext(browser, { baseURL: origin, serviceWorkers: 'block' });
    try {
      const externalRequests = await blockExternalRequests(userContext, origin);
      await mkdir(join(attached, 'Reports'));
      await writeFile(join(attached, 'Reports', 'Private report.txt'), 'Existing file');

      await page.goto('/admin');
      const locked = await openAdminUser(page, admin.email);
      const lockedButton = locked.getByRole('button', { name: 'Storage location' });
      await lockedButton.click();
      const dialog = page.getByTestId('workspace-storage-dialog');
      await expect(dialog.getByText('Managed by config · Environment')).toBeVisible();
      await expect(dialog.getByLabel('Local directory override')).not.toBeEditable();
      await expect(dialog.getByRole('button', { name: 'Save storage location' })).toHaveCount(0);
      await page.keyboard.press('Escape');
      await expect(lockedButton).toBeFocused();

      const owner = await openAdminUser(page, regularUser.email);
      await owner.getByRole('button', { name: 'Storage location' }).click();
      const path = dialog.getByLabel('Local directory override');
      const save = dialog.getByRole('button', { name: 'Save storage location' });
      await path.fill('relative');
      await save.click();
      await expect(path).toBeFocused();
      await expect(path).toHaveAttribute('aria-invalid', 'true');
      await expect(path).toHaveAccessibleDescription(/enter an absolute path to an existing directory/i);
      await path.fill(attached);
      await save.click();
      await expect(dialog.getByRole('status')).toHaveText(/Storage location saved/);
      await expect(dialog.getByText('Private report.txt')).toHaveCount(0);
      await page.keyboard.press('Escape');
      await page.goto('/drive');
      await expect(page.getByRole('table', { name: 'All files list' }).getByRole('link', { name: 'Files', exact: true })).toBeVisible();
      await post(userContext, origin, '/auth/login', { identifier: regularUser.email, password: regularUser.password });
      const userPage = await userContext.newPage();
      await userPage.goto('/drive');
      const reports = userPage.getByRole('table', { name: 'All files list' }).getByRole('link', { name: 'Reports', exact: true });
      const folderLink = await reports.getAttribute('href');
      await reports.click();
      await expect(userPage.getByRole('cell', { name: 'Private report.txt', exact: true })).toBeVisible();
      await expect((await openUserMenu(userPage)).getByTestId('admin-nav')).toHaveCount(0);
      await userPage.keyboard.press('Escape');
      await page.goto(folderLink!);
      await expect(page.getByText('This folder is no longer available.')).toBeVisible();
      expect(externalRequests).toEqual([]);
    } finally {
      await userContext.close();
      await rm(attached, { force: true, recursive: true });
    }
  });
});

test('updates storage warnings and shows private folder usage only to its owner', async ({ page, context, browser, origin, dataDir }) => {
  await post(context, origin, '/auth/setup', admin);
  const user = await post<{ username: string }>(context, origin, '/admin/users', regularUser);
  await page.goto('/admin/storage');
  // Sizes are typed in MB or GB, never bytes.
  await page.getByRole('button', { name: 'Edit default storage warning' }).click();
  const defaults = page.getByTestId('default-threshold-dialog');
  await defaults.getByRole('checkbox', { name: 'No limit' }).setChecked(false);
  await defaults.getByLabel('Amount').fill('2');
  await defaults.getByLabel('Unit').selectOption('MB');
  await expect(defaults).toContainText('Warnings begin at 1.7 MB.');
  await defaults.getByRole('button', { name: 'Save' }).click();
  await expect(defaults).toHaveCount(0);
  await expect(page.getByTestId('default-storage-threshold')).toContainText('2 MB');

  await page.goto('/admin');
  const owner = await openAdminUser(page, regularUser.email);
  await owner.getByRole('button', { name: 'Space used', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: /Space used by/ });
  await dialog.getByRole('checkbox', { name: 'Use the server default' }).uncheck();
  // The size starts from the server default in effect.
  await expect(dialog.getByLabel('Amount')).toHaveValue('2');
  await dialog.getByLabel('Amount').fill('1');
  await dialog.getByLabel('Unit').selectOption('MB');
  await dialog.getByRole('button', { name: 'Save threshold' }).click();
  await expect(dialog.getByText('Threshold saved.')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(owner).toHaveCount(0);

  const userContext = await newTestContext(browser, { baseURL: origin, serviceWorkers: 'block' });
  try {
    await blockExternalRequests(userContext, origin);
    await post(userContext, origin, '/auth/login', { identifier: regularUser.email, password: regularUser.password });
    const userPage = await userContext.newPage();
    await userPage.goto('/drive');
    await expect(userPage.getByRole('table', { name: 'All files list' })).toBeVisible();
    await expect(userPage.getByTestId('drive-storage-usage')).toHaveCount(0);

    const privateFolder = 'Private Ledger';
    const hiddenFolder = '.Hidden Ledger';
    const root = join(dataDir, 'storage', 'users', user.username);
    const source = join(root, privateFolder);
    await mkdir(source);
    await mkdir(join(root, hiddenFolder));
    // 0.9 MB of a 1 MB threshold is past the 85% warning line.
    await writeFile(join(source, 'budget.txt'), Buffer.alloc(900_000, 'a'));
    await writeFile(join(root, hiddenFolder, 'hidden.txt'), 'x');
    // Admin's instance usage query polls every 5s (matching the local 5s default timeout);
    // keep CI on playwright.config.ts's own expect timeout so it is never capped.
    const storageTimeout = process.env.CI ? undefined : { timeout: 15_000 };
    // Storage warnings live in the Workspace Header Notification Bell instead of inline banners.
    await expect(userPage.getByTestId('workspace-storage-notice')).toHaveCount(0);
    await expect(page.getByTestId('admin-storage-notice')).toHaveCount(0);
    await expect(userPage.getByTestId('notification-bell-indicator')).toBeVisible(storageTimeout);
    await userPage.getByTestId('notification-bell').click();
    await expect(userPage.getByTestId('notification-workspace-storage')).toContainText('approaching your storage threshold');
    await userPage.keyboard.press('Escape');
    await expect(page.getByTestId('notification-bell-indicator')).toBeVisible(storageTimeout);
    await page.getByTestId('notification-bell').click();
    await expect(page.getByTestId('notification-admin-storage')).toContainText('1 approaching', storageTimeout);
    await page.keyboard.press('Escape');
    await userPage.getByTestId('drive-settings-link').click();
    await expect(userPage).toHaveURL(origin + '/settings/storage');
    const storage = userPage.getByTestId('storage-settings');
    await expect(storage.getByTestId('storage-total')).toContainText('of 1 MB');
    await expect(storage.getByText(privateFolder, { exact: true })).toBeVisible();
    await expect(storage.getByText(hiddenFolder, { exact: true })).toHaveCount(0);
    await expect(storage.getByText('Other folders', { exact: true })).toBeVisible();
    await userPage.goto('/drive');
    await expect(userPage.getByRole('table', { name: 'All files list' })).toBeVisible();
    await userPage.keyboard.press('ControlOrMeta+.');
    await expect(userPage.getByRole('table', { name: 'All files list' }).getByRole('link', { name: hiddenFolder, exact: true })).toBeVisible();
    await userPage.getByTestId('drive-settings-link').click();
    await expect(userPage).toHaveURL(origin + '/settings/storage');
    await expect(storage.getByText(privateFolder, { exact: true })).toBeVisible();
    await expect(storage.getByText(hiddenFolder, { exact: true })).toBeVisible();

    await writeFile(join(source, 'budget.txt'), Buffer.alloc(1_000_000, 'a'));
    await userPage.getByTestId('notification-bell').click();
    await expect(userPage.getByTestId('notification-workspace-storage')).toContainText('reached your storage threshold', storageTimeout);
    await userPage.keyboard.press('Escape');
    await page.getByTestId('notification-bell').click();
    await expect(page.getByTestId('notification-admin-storage')).toContainText('1 reached', storageTimeout);
    await page.keyboard.press('Escape');
    const reopenedOwner = await openAdminUser(page, regularUser.email);
    await reopenedOwner.getByRole('button', { name: 'Space used', exact: true }).click();
    await expect(dialog.getByText('Other folders', { exact: true })).toBeVisible();
    await expect(dialog.getByText(privateFolder, { exact: true })).toHaveCount(0);
    await expect(dialog.getByText(hiddenFolder, { exact: true })).toHaveCount(0);
  } finally {
    await userContext.close();
  }
});

test.describe('S3-compatible storage', () => {
  test.use({ driveSeed: admin });

  test('browses, uploads, and completes a durable S3 folder move through Outpost', async ({ page, context, browser, origin }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/admin/users', regularUser);

    const s3 = new FakeS3Fixture();
    await s3.start();
    s3.put('ws/Reports/Quarterly.txt', 'Q1 S3 report bytes');
    s3.put('ws/Reports/Readme.md', '# S3 Markdown');
    s3.put('ws/EmptyDir/', '');
    s3.put('ws/Reports/.hidden.txt', 'Hidden S3 file');

    const userContext = await newTestContext(browser, { baseURL: origin, serviceWorkers: 'block' });
    try {
      const externalRequests = await blockExternalRequests(userContext, origin);

      // Verify Admin Storage settings page renders.
      await page.goto('/admin/storage');
      await expect(page.getByTestId('admin-storage')).toBeVisible();
      await expect(page.getByTestId('storage-backend-row')).toContainText('Local directory');
      await page.getByRole('button', { name: 'Edit storage location' }).click();
      const location = page.getByTestId('storage-settings-dialog');
      await expect(location.getByRole('radio', { name: 'Local directory' })).toBeChecked();
      await expect(location.getByRole('radio', { name: 'S3-compatible storage' })).toBeVisible();
      await location.getByRole('button', { name: 'Cancel' }).click();

      // Attach regularUser to the in-process S3 bucket via Admin UI.
      await page.goto('/admin');
      const owner = await openAdminUser(page, regularUser.email);
      await owner.getByRole('button', { name: 'Storage location' }).click();
      const dialog = page.getByTestId('workspace-storage-dialog');
      await dialog.getByRole('radio', { name: 'S3-compatible storage' }).check();
      await dialog.getByLabel('Endpoint URL').fill(s3.endpoint);
      await dialog.getByLabel('Region').fill(s3.region);
      await dialog.getByLabel('Bucket', { exact: true }).fill(s3.bucket);
      await dialog.getByLabel('Prefix (optional)').fill('ws');
      await expect(dialog.getByText(`${s3.bucket}/ws`, { exact: true })).toBeVisible();
      const write = dialog.getByRole('checkbox', { name: 'Write', exact: true });
      const remove = dialog.getByRole('checkbox', { name: 'Delete', exact: true });
      await expect(remove).toBeDisabled();
      await write.check();
      await remove.check();
      await write.uncheck();
      await expect(remove).not.toBeChecked();
      await expect(remove).toBeDisabled();
      await dialog.getByRole('checkbox', { name: 'Use path-style bucket URLs' }).check();
      await dialog.getByLabel('Access key ID').fill(s3.accessKey);
      await dialog.getByLabel('Secret access key').fill(s3.secretKey);
      const saveStorage = dialog.getByRole('button', { name: 'Save storage location' });
      await saveStorage.click();
      await expect(dialog.getByRole('status')).toHaveText(/Storage location saved/);
      await expect(write).not.toBeChecked();
      await write.check();
      await saveStorage.click();
      await expect(dialog.getByRole('status')).toHaveText(/Storage location saved/);
      await expect(remove).not.toBeChecked();
      await remove.check();
      await saveStorage.click();
      await expect(dialog.getByRole('status')).toHaveText(/Storage location saved/);

      await post(userContext, origin, '/auth/login', { identifier: regularUser.email, password: regularUser.password });
      const userPage = await userContext.newPage();
      await userPage.goto('/drive');

      const driveControls = userPage.getByRole('group', { name: 'Drive controls' });
      await expect(userPage.getByRole('button', { name: 'Upload', exact: true })).toBeVisible();
      await expect(userPage.getByRole('button', { name: 'New', exact: true })).toBeVisible();
      await driveControls.getByRole('button', { name: 'Details', exact: true }).click();
      const storageSync = userPage.getByRole('region', { name: 'Storage sync' });
      await expect(storageSync.getByText('Polling for changes', { exact: true })).toBeVisible();
      await driveControls.getByRole('button', { name: 'Details', exact: true }).click();
      await expect(storageSync).toHaveCount(0);

      const rootTable = userPage.getByRole('table', { name: 'All files list' });
      await expect(rootTable.getByRole('link', { name: 'EmptyDir', exact: true })).toBeVisible();
      await rootTable.getByRole('link', { name: 'Reports', exact: true }).click();
      const reports = userPage.getByRole('table', { name: 'Reports list' });
      await expect(reports.getByRole('cell', { name: 'Quarterly.txt', exact: true })).toBeVisible();
      await expect(reports.getByRole('cell', { name: '.hidden.txt', exact: true })).toHaveCount(0);

      const search = await searchIn(userPage, 'drive', 'Quarterly');
      await expect(userPage.getByRole('table', { name: 'Drive search results' })
        .getByRole('link', { name: 'Quarterly.txt', exact: true })).toBeVisible();
      await search.press('Escape');

      await reports.getByRole('row').filter({ has: userPage.getByRole('link', { name: 'Quarterly.txt', exact: true }) }).getByRole('cell').nth(1).click();
      const selection = userPage.getByRole('group', { name: 'Selection actions' });
      // Stream file download strictly through Outpost origin (never direct S3).
      const downloadPromise = userPage.waitForEvent('download');
      await selection.getByRole('button', { name: 'Download', exact: true }).click();
      const dl = await downloadPromise;
      expect(dl.suggestedFilename()).toBe('Quarterly.txt');
      expect(new URL(dl.url()).origin).toBe(origin);
      expect((await readFile(await dl.path())).toString()).toBe('Q1 S3 report bytes');

      // SQLite-only metadata (starring) still works on S3.
      await (await driveMenuItem(userPage, 'More', 'Star selection')).click();
      await userPage.getByRole('navigation', { name: 'Drive views' }).getByRole('link', { name: 'Starred', exact: true }).click();
      await expect(userPage.getByRole('table', { name: 'Starred list' }).getByRole('cell', { name: 'Quarterly.txt', exact: true })).toBeVisible();

      // External addition in S3 appears after manual Rescan.
      s3.put('ws/Reports/ExternalAdded.txt', 'added in s3');
      await userPage.getByTestId('nav-drive').click();
      await userPage.getByRole('table', { name: 'All files list' }).getByRole('link', { name: 'Reports', exact: true }).click();
      await driveControls.getByRole('button', { name: 'Details', exact: true }).click();
      await storageSync.getByRole('button', { name: 'Rescan', exact: true }).click();
      await expect(reports.getByRole('cell', { name: 'ExternalAdded.txt', exact: true })).toBeVisible();

      await expect(reports.getByRole('link', { name: 'Readme.md', exact: true })).toBeVisible();
      await userPage.getByLabel('Files to upload').setInputFiles({
        name: 'Attachment.bin', mimeType: 'application/octet-stream', buffer: Buffer.from([0, 9, 255, 128]),
      });
      await expect(reports.getByRole('link', { name: 'Attachment.bin', exact: true })).toBeVisible();
      const tray = userPage.getByRole('complementary', { name: 'Activity and uploads' });
      expect(s3.get('ws/Reports/Attachment.bin')).toEqual(Buffer.from([0, 9, 255, 128]));

      await userPage.getByTestId('nav-drive').click();
      await rootTable.getByRole('row').filter({ has: userPage.getByRole('link', { name: 'Reports', exact: true }) }).getByRole('cell').nth(1).click();
      await userPage.getByRole('group', { name: 'Selection actions' }).getByRole('button', { name: 'Move to…', exact: true }).click();
      const picker = userPage.getByRole('dialog', { name: 'Move to folder' });
      await picker.getByRole('button', { name: 'EmptyDir', exact: true }).click();
      await picker.getByRole('button', { name: 'Move here', exact: true }).click();
      await expect(rootTable.getByRole('link', { name: 'Reports', exact: true })).toHaveCount(0);
      // The Activity panel auto-closes once the storage job succeeds; reopen it once settled to check Clear finished.
      const jobs = tray.getByRole('list', { name: 'Storage jobs' });
      await expect(async () => {
        if (!await jobs.isVisible()) {
          await (await openUserMenu(userPage)).getByRole('menuitem', { name: 'Activity & uploads' }).click();
        }
        await expect(jobs.getByText('Move items', { exact: true })).toBeVisible({ timeout: 1_000 });
        await expect(jobs.getByText('Complete', { exact: true })).toBeVisible({ timeout: 1_000 });
      }).toPass();
      await tray.getByRole('button', { name: 'Clear finished', exact: true }).click();
      await expect(tray.getByRole('list', { name: 'Uploads' })).toHaveCount(0);
      await expect(tray.getByRole('button', { name: 'Activity & Uploads', exact: true })).toHaveAttribute('aria-expanded', 'true');
      await expect(jobs.getByText('Complete', { exact: true })).toBeVisible();
      await rootTable.getByRole('link', { name: 'EmptyDir', exact: true }).click();
      await expect(userPage.getByRole('table', { name: 'EmptyDir list' }).getByRole('link', { name: 'Reports', exact: true })).toBeVisible();
      expect(s3.get('ws/EmptyDir/Reports/Attachment.bin')).toEqual(Buffer.from([0, 9, 255, 128]));
      expect(s3.get('ws/Reports/Attachment.bin')).toBeUndefined();

      expect(externalRequests, 'Browser must stream through Outpost, never directly from S3').toEqual([]);
    } finally {
      await userContext.close();
      await s3.close();
    }
  });
});

test.describe('Storage settings', () => {
  test.use({ driveSeed: admin });

  test('lists usage biggest first, hides empty rows and opens Trash', async ({ page, context, origin, dataDir }) => {
    const root = join(dataDir, 'storage', 'users', 'drive-smoke');
    await writeFile(join(root, 'Photos', 'Big photo.bin'), Buffer.alloc(60_000, 'p'));
    await writeFile(join(root, 'Files', 'Medium file.bin'), Buffer.alloc(30_000, 'f'));
    await writeFile(join(root, 'Loose.bin'), Buffer.alloc(10_000, 'r'));
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });

    const top = await page.request.get('/api/v1/drive/items');
    await expect(top).toBeOK();
    const videos = (await top.json() as components['schemas']['Listing']).items?.find((item) => item.name === 'Videos');
    const inside = await page.request.get('/api/v1/drive/items', { params: { parent_id: videos!.id } });
    const video = (await inside.json() as components['schemas']['Listing']).items?.find((item) => item.name === 'Video.txt');
    await expect(await page.request.post('/api/v1/drive/trash', { headers: { Origin: origin }, data: { item_ids: [video!.id] } })).toBeOK();

    await page.goto('/settings/storage');
    const storage = page.getByTestId('storage-settings');
    const names = storage.locator('.storage-categories dt');
    await expect(names).toHaveText(['Photos', 'Files', 'Files outside folders', 'Trash']);
    // With no limit set the total says so, and the bar and list fill the card.
    await expect(storage.getByTestId('storage-total')).toHaveText(/^[\d.]+ (B|KB|MB) used · Unlimited$/);
    const cardWidth = (await storage.boundingBox())!.width;
    for (const part of [storage.getByRole('img'), storage.locator('.storage-categories')]) {
      expect((await part.boundingBox())!.width).toBeGreaterThan(cardWidth * 0.8);
    }
    await expect(storage.getByText('At the Workspace root')).toHaveCount(0);
    await expect(storage.getByRole('img')).toHaveAccessibleName(/^Photos .*, Files .*, Files outside folders .*, Trash /);

    // Empty categories such as Music and the emptied Videos wait behind "Show all".
    await storage.getByRole('button', { name: /^Show all \(\d+ empty\)$/ }).click();
    await expect(storage.getByRole('button', { name: 'Hide empty' })).toHaveAttribute('aria-expanded', 'true');
    await expect(names.nth(4)).toBeVisible();
    await expect(names.filter({ hasText: /^Music$/ })).toHaveCount(1);
    await expect(names.filter({ hasText: /^Videos$/ })).toHaveCount(1);
    await storage.getByRole('button', { name: 'Hide empty' }).click();
    await expect(names).toHaveCount(4);

    await storage.getByRole('link', { name: 'Open Trash' }).click();
    await expect(page).toHaveURL(/\/drive\?view=trash$/);
    await expect(page.getByRole('rowheader', { name: /Videos\/Video.txt$/ })).toBeVisible();
  });
});
