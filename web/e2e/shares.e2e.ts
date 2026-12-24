import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { BrowserContext, Page } from '@playwright/test';
import { admin, blockExternalRequests, expect, newTestContext, openAdminUser, pickDate, pickTime, post, previewPDF, regularUser, searchableMultiPagePDF, setPreferences, test, trackCSPViolations } from './instance';
import { surfaceStyles, type SurfaceStyle } from './surface-manifest';
import type { components } from '../src/api/schema';

async function listDriveItemsWhenReady(
  context: BrowserContext,
  origin: string,
  parent?: string,
): Promise<components['schemas']['Item'][]> {
  let items: components['schemas']['Item'][] | undefined;
  await expect.poll(async () => {
    const res = await context.request.get(origin + '/api/v1/drive/items' + (parent ? '?parent_id=' + parent : ''));
    if (res.status() === 503) {
      const problem = await res.json().catch(() => null) as { code?: string } | null;
      if (problem?.code === 'drive_indexing') return false;
    }
    await expect(res).toBeOK();
    items = (await res.json()).items;
    return true;
  }).toBe(true);
  return items!;
}

test.describe('Read-only Share Links', () => {
  test.use({ driveSeed: admin });

  test('Admin caps and revokes another User’s Share Links without viewing their files', async ({ page, context, browser, origin }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/admin/users', regularUser);
    await page.goto('/admin/general');
    await page.getByRole('button', { name: 'Edit share link expiry' }).click();
    const lifetime = page.getByTestId('share-lifetime-dialog');
    await lifetime.getByRole('radio', { name: 'Custom' }).check();
    await lifetime.getByLabel('Amount').fill('2');
    await lifetime.getByLabel('Unit').selectOption('hours');
    await lifetime.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByTestId('share-lifetime-row')).toContainText('2 hours');

    const ownerContext = await newTestContext(browser, { baseURL: origin, serviceWorkers: 'block' });
    try {
      await post(ownerContext, origin, '/auth/login', { identifier: regularUser.email, password: regularUser.password });
      const owner = await ownerContext.newPage();
      await owner.goto('/drive');
      await owner.getByLabel('Files to upload').setInputFiles({
        name: 'Private governance note.md',
        mimeType: 'text/markdown',
        buffer: Buffer.from('# Private governance title\n\nPrivate governance contents'),
      });
      const list = owner.getByRole('table', { name: 'All files list' });
      await list.getByRole('row').filter({ has: owner.getByRole('link', { name: 'Private governance note.md', exact: true }) }).getByRole('cell').nth(1).click();
      await owner.getByRole('button', { name: 'Share', exact: true }).click();
      const shareDialog = owner.getByTestId('drive-share-dialog');
      await expect(shareDialog.getByLabel('Expiration')).toHaveValue('never');
      await expect(shareDialog.getByRole('option', { name: 'Instance maximum (2 hours)' })).toBeAttached();
      await shareDialog.getByLabel('Link name (optional)').fill('Owner-only link label');
      await shareDialog.getByRole('button', { name: 'Create Share Link', exact: true }).click();
      const shareRow = shareDialog.getByTestId('share-link-row').filter({ hasText: 'Owner-only link label' });
      await expect(shareRow).toContainText('Expires');
      const url = new URL((await shareRow.locator('code').textContent())!.trim());
      const download = '/api/v1/public/shares/' + url.pathname.slice(3) + '/download';
      expect((await page.request.get(download)).status()).toBe(200);

      await page.goto('/admin');
      const user = await openAdminUser(page, regularUser.email);
      await user.getByRole('button', { name: 'Revoke all Share Links', exact: true }).click();
      const confirmation = page.getByRole('alertdialog', { name: /^Revoke all Share Links for / });
      await expect(confirmation.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();
      await confirmation.getByRole('button', { name: 'Revoke all Share Links', exact: true }).click();
      await expect(page.getByText('Share Links revoked')).toBeVisible();
      expect((await page.request.get(download)).status()).toBe(404);
      await expect(shareRow).toContainText('Revoked');
      await expect(page.locator('main')).not.toContainText(/Private governance|Owner-only link label/);
      await expect(page.locator('main')).not.toContainText(url.pathname);
    } finally {
      await ownerContext.close();
    }
  });

  test('recipients read an isolated Note and preview shared PDF and video over byte ranges', async ({ context, browser, origin, dataDir }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    const root = join(dataDir, 'storage', 'users', 'drive-smoke');
    const note = [
      '# Field notes',
      '',
      'Shared **read-only** text.',
      '',
      '[Other note](Sibling.md) and [[Sibling|Related note]].',
      '',
      '![Private picture](private-card.png)',
      '',
      '![[private-card.png]]',
      '',
      '![External picture](https://example.test/remote.png)',
      '',
      '<script>document.body.dataset.rawMarkdown = "executed"</script>',
      '',
      '<img src="private-card.png" alt="Raw HTML image">',
    ].join('\n');
    await writeFile(join(root, 'Notes', 'Shared.md'), note);
    const pdf = previewPDF();
    await writeFile(join(root, 'Notes', 'Shared.pdf'), pdf);
    await writeFile(join(root, 'Notes', 'Shared.webm'), await readFile(new URL('../../testdata/previews/seek.webm', import.meta.url)));
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAEElEQVR4nGMQb7sIQQxwFgBRgAiV5c0rZAAAAABJRU5ErkJggg==', 'base64');
    await writeFile(join(root, 'Notes', 'Shared.png'), Buffer.concat([png, Buffer.alloc(10_000_001)]));

    const driveItems = (parent?: string) => listDriveItemsWhenReady(context, origin, parent);
    const folder = (await driveItems()).find((item) => item.name === 'Notes')!;
    await expect.poll(async () => (await driveItems(folder.id)).map(({ name }) => name)).toEqual(expect.arrayContaining(['Shared.md', 'Shared.pdf', 'Shared.webm', 'Shared.png']));
    const items = await driveItems(folder.id);
    const password = 'private note passphrase';
    const shareNote = await post<components['schemas']['ShareLink']>(context, origin, '/shares', {
      item_id: items.find((item) => item.name === 'Shared.md')!.id, password,
    });
    const sharePDF = await post<components['schemas']['ShareLink']>(context, origin, '/shares', {
      item_id: items.find((item) => item.name === 'Shared.pdf')!.id,
    });

    const shareVideo = await post<components['schemas']['ShareLink']>(context, origin, '/shares', {
      item_id: items.find((item) => item.name === 'Shared.webm')!.id,
    });

    const sharePhoto = await post<components['schemas']['ShareLink']>(context, origin, '/shares', {
      item_id: items.find((item) => item.name === 'Shared.png')!.id,
    });

    const anon = await newTestContext(browser, { baseURL: origin, serviceWorkers: 'block' });
    try {
      const externalRequests = await blockExternalRequests(anon, origin);
      const recipient = await anon.newPage();
      const cspViolations = trackCSPViolations(recipient);
      const requests: string[] = [];
      recipient.on('request', (req) => requests.push(new URL(req.url()).pathname));
      const notePage = new URL(shareNote.url!).pathname;
      const noteAPI = '/api/v1/public/shares/' + notePage.slice(3);
      const shell = await recipient.goto(notePage);
      expect(shell?.headers()['content-security-policy']).toBe("frame-ancestors 'none'");
      expect(shell?.headers()['content-security-policy-report-only']).toContain("default-src 'self'");
      expect(shell?.headers()['x-frame-options']).toBe('DENY');
      expect(shell?.headers()['referrer-policy']).toBe('no-referrer');
      const shellHTML = await shell?.text() ?? '';
      expect(shellHTML).not.toContain('Field notes');
      expect(shellHTML).toMatch(/<script src="\/assets\/appearance-bootstrap-[a-f0-9]+\.js"><\/script>/);
      expect(shellHTML).not.toMatch(/<script(?:\s[^>]*)?>\s*[^<\s]/i);
      await expect(recipient.getByRole('heading', { name: 'Unlock Share Link' })).toBeVisible();
      expect(requests.filter((path) => path.startsWith(noteAPI + '/'))).toEqual([]);
      await recipient.getByLabel('Password', { exact: true }).fill(password);
      await recipient.getByRole('button', { name: 'Unlock' }).click();
      const rendered = recipient.getByRole('article', { name: 'Shared Markdown' });
      await expect(rendered.getByRole('heading', { name: 'Field notes', exact: true })).toBeVisible();
      await expect(rendered.locator('strong')).toHaveText('read-only');
      await expect(rendered.getByText('Other note', { exact: true })).toBeVisible();
      await expect(rendered.getByText('Related note', { exact: true })).toBeVisible();
      await expect(rendered.getByText(/Attachment unavailable/)).toHaveCount(3);
      await expect(rendered.locator('a[href], img, script, iframe, [contenteditable]')).toHaveCount(0);
      await expect(recipient.locator('body')).not.toHaveAttribute('data-raw-markdown');
      expect(requests.filter((path) => /private-card|Sibling|\/api\/v1\/drive/.test(path))).toEqual([]);
      expect(externalRequests).toEqual([]);

      const revoked = await context.request.delete(origin + '/api/v1/shares/' + shareNote.id, { headers: { Origin: origin } });
      expect(revoked.status()).toBe(204);
      expect((await anon.request.get(noteAPI + '/content')).status()).toBe(404);
      await recipient.reload();
      await expect(recipient.getByRole('heading', { name: 'This link is no longer available' })).toBeVisible();
      await expect(rendered).toHaveCount(0);

      const pdfPage = new URL(sharePDF.url!).pathname;
      const range = recipient.waitForResponse((res) => res.url().includes('/public/shares/' + pdfPage.slice(3) + '/content') && res.status() === 206);
      await recipient.goto(pdfPage);
      expect(Number((await range).headers()['content-length'])).toBeLessThan(pdf.length);
      const pdfView = recipient.getByTestId('public-share-view');
      await expect(pdfView).toBeVisible();
      await expect(pdfView.getByRole('button', { name: 'Close preview' })).toHaveCount(0);
      await expect(pdfView.getByRole('button', { name: 'Next page' })).toHaveCount(0);
      await expect(pdfView.getByTestId('preview-pdf-page-indicator')).toHaveText('Page 1 of 2');
      await expect(pdfView.getByRole('img', { name: 'PDF page 1', exact: true })).toBeVisible();
      await expect(pdfView.getByRole('img', { name: 'PDF page 2', exact: true })).toBeAttached();
      await pdfView.getByRole('button', { name: 'Zoom in', exact: true }).click();
      await expect(pdfView.getByTestId('preview-zoom-level')).toHaveText('110%');
      await pdfView.getByRole('button', { name: 'Fit', exact: true }).click();
      await expect(pdfView.getByTestId('preview-zoom-level')).toHaveText('100%');

      const videoPage = new URL(shareVideo.url!).pathname;
      const videoRange = recipient.waitForResponse((res) => res.url().includes('/public/shares/' + videoPage.slice(3) + '/content') && res.status() === 206);
      await recipient.goto(videoPage);
      const videoBytes = await videoRange;
      expect(new URL(videoBytes.url()).searchParams.get('version')).toBe(videoBytes.headers()['etag']);
      const player = recipient.getByLabel('Video player for Shared.webm');
      await expect.poll(() => player.evaluate((el: HTMLMediaElement) => el.seekable.length)).toBe(1);
      expect(await player.evaluate(async (el: HTMLMediaElement) => {
        const sought = new Promise<void>((resolve) => el.addEventListener('seeked', () => resolve(), { once: true }));
        el.currentTime = 4;
        await sought;
        return el.currentTime;
      })).toBeCloseTo(4);

      const photoPage = new URL(sharePhoto.url!).pathname;
      const display = recipient.waitForResponse((res) => res.url().includes('/public/shares/' + photoPage.slice(3) + '/preview') && res.status() === 200);
      await recipient.goto(photoPage);
      expect((await display).headers()['content-type']).toBe('image/webp');
      const image = recipient.getByRole('img', { name: 'Shared.png', exact: true });
      await expect(image).toHaveAttribute('src', /^blob:/);
      await expect.poll(() => image.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(3);
      expect(externalRequests).toEqual([]);
      expect(cspViolations).toEqual([]);
    } finally {
      await anon.close();
    }
  });

  test('recipient browses a protected folder and resolves only scoped Note assets', async ({ page, context, browser, origin, dataDir }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    const root = join(dataDir, 'storage', 'users', 'drive-smoke');
    await mkdir(join(root, 'Notes', 'Field trip'));
    await mkdir(join(root, 'Notes', 'Attachments'));
    await writeFile(join(root, 'Notes', 'Field trip', 'Journal.md'), [
      '# A shared journal',
      '![Permit](../Attachments/permit.png)',
      '![[PERMIT.PNG|Permit wiki embed]]',
      '[Travel plan](../Plan.md)',
      '[[Plan|Wiki itinerary]]',
      '[[Meeting 2024.01.05]]',
      '[Missing](../missing.md)',
      '![Outside image](../../Files/private.png)',
      '![Hidden image](../.hidden.png)',
      '![Remote](https://example.test/remote.png)',
    ].join('\n\n'));
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aU/8AAAAASUVORK5CYII=', 'base64');
    await writeFile(join(root, 'Notes', 'Attachments', 'permit.png'), png);
    const largePhoto = 'Large & bright.png';
    const photo = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAEElEQVR4nGMQb7sIQQxwFgBRgAiV5c0rZAAAAABJRU5ErkJggg==', 'base64');
    await writeFile(join(root, 'Notes', largePhoto), Buffer.concat([photo, Buffer.alloc(10_000_001)]));
    await writeFile(join(root, 'Notes', '.hidden.png'), png);
    await writeFile(join(root, 'Files', 'private.png'), png);
    await writeFile(join(root, 'Notes', 'Plan.md'), '# Route plan');
    await writeFile(join(root, 'Notes', 'Meeting 2024.01.05.md'), '# Meeting');
    await writeFile(join(root, 'Notes', 'Supplies.txt'), 'Pack water');
    await writeFile(join(root, 'Notes', 'Équipement Straße.txt'), 'Pack water');

    await page.goto('/drive');
    await page.getByRole('table', { name: 'All files list' }).getByRole('row').filter({ has: page.getByRole('link', { name: 'Notes', exact: true }) }).getByRole('cell').nth(1).click();
    await page.getByRole('button', { name: 'Share', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Share Notes' });
    await dialog.getByLabel('Password (optional)', { exact: true }).fill('folder recipient password');
    await dialog.getByRole('button', { name: 'Create Share Link', exact: true }).click();
    const link = dialog.getByTestId('share-link-row').locator('code');
    await expect(link).toHaveText(/\/s\/[A-Za-z0-9_-]{22}$/);

    const anon = await newTestContext(browser, { baseURL: origin, serviceWorkers: 'block', acceptDownloads: true });
    try {
      const externalRequests = await blockExternalRequests(anon, origin);
      const listingRequests: URL[] = [];
      let releaseNextPages!: () => void;
      const nextPagesGate = new Promise<void>((resolve) => { releaseNextPages = resolve; });
      let failNextPageOnce = true;
      await anon.route(/\/entries(?:\?|$)/, async (route) => {
        const url = new URL(route.request().url());
        listingRequests.push(new URL(route.request().url()));
        url.searchParams.set('limit', '2');
        if (url.searchParams.has('cursor')) {
          await nextPagesGate;
          if (failNextPageOnce) {
            failNextPageOnce = false;
            await route.fulfill({
              status: 500,
              contentType: 'application/problem+json',
              body: '{"title":"Internal Server Error","status":500}',
            });
            return;
          }
        }
        await route.continue({ url: url.href });
      });
      const recipient = await anon.newPage();
      await recipient.goto(new URL((await link.textContent())!.trim()).pathname);
      await recipient.getByLabel('Password', { exact: true }).fill('folder recipient password');
      await recipient.getByRole('button', { name: 'Unlock' }).click();

      const filter = recipient.getByLabel('Filter by filename');
      const listEnd = recipient.getByTestId('public-share-list-end');
      await expect(listEnd).toBeVisible();
      await expect(recipient.getByRole('button', { name: 'Load more' })).toHaveCount(0);
      await filter.fill('e\u0301QUIPEMENT STRASSE');
      await expect(recipient.getByText('No filenames match in loaded entries yet.')).toBeVisible();
      await expect(recipient.getByText(/Load more/)).toHaveCount(0);

      // Releasing the gated cursor request fails once, showing inline Try again without infinite retries.
      releaseNextPages();
      await expect(listEnd).toContainText('Could not load more entries.');
      await expect(listEnd.getByRole('button', { name: 'Try again' })).toBeVisible();
      await expect(recipient.getByText('No filenames match in loaded entries.')).toBeVisible();

      // Clicking Try again resumes auto-loading remaining pages until the filtered entry appears.
      await listEnd.getByRole('button', { name: 'Try again' }).click();
      const match = recipient.getByRole('link', { name: 'Équipement Straße.txt', exact: true });
      await expect(match).toBeVisible();
      await expect(listEnd).toHaveText('No more entries');
      await expect(recipient.getByRole('link', { name: 'Plan.md', exact: true })).toHaveCount(0);
      const pagedRequests = listingRequests.length;
      await filter.clear();
      await expect(recipient.getByRole('link', { name: 'Supplies.txt', exact: true })).toBeVisible();
      expect(listingRequests).toHaveLength(pagedRequests);
      expect(listingRequests.every((url) => !url.searchParams.has('filter'))).toBe(true);
      await anon.unroute(/\/entries(?:\?|$)/);
      await recipient.getByRole('link', { name: 'Field trip', exact: true }).click();
      await recipient.getByRole('link', { name: 'Journal.md', exact: true }).click();
      const lightbox = recipient.getByTestId('public-share-lightbox');
      await expect(lightbox).toBeVisible();
      const rendered = lightbox.getByRole('article', { name: 'Shared Markdown' });
      await expect(rendered.getByRole('heading', { name: 'A shared journal' })).toBeVisible();
      await expect(rendered.getByRole('img', { name: 'Permit', exact: true })).toBeVisible();
      await expect(rendered.getByRole('img', { name: 'Permit wiki embed', exact: true })).toBeVisible();
      await expect.poll(() => rendered.getByRole('img', { name: 'Permit', exact: true }).evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(1);
      await expect(rendered.getByRole('link', { name: 'Wiki itinerary' })).toBeVisible();
      await expect(rendered.getByRole('link', { name: 'Meeting 2024.01.05' })).toBeVisible();
      await expect(rendered.getByText('Missing', { exact: true })).toBeVisible();
      await expect(rendered.getByRole('link', { name: 'Missing' })).toHaveCount(0);
      await expect(rendered.getByText(/Attachment unavailable/)).toHaveCount(3);
      expect(externalRequests).toEqual([]);

      await rendered.getByRole('link', { name: 'Travel plan' }).click();
      await expect(lightbox).toBeVisible();
      await expect(lightbox.getByRole('heading', { name: 'Route plan' })).toBeVisible();
      const fileDownload = recipient.waitForEvent('download');
      await lightbox.getByRole('link', { name: 'Download', exact: true }).click();
      const downloaded = await fileDownload;
      expect(downloaded.suggestedFilename()).toBe('Plan.md');
      expect(await readFile((await downloaded.path())!, 'utf8')).toBe('# Route plan');
      await lightbox.getByRole('navigation', { name: 'Shared folder path' }).getByRole('link', { name: 'Notes', exact: true }).click();
      await expect(lightbox).toBeHidden();
      const zip = recipient.waitForEvent('download');
      await recipient.getByRole('button', { name: 'Download ZIP' }).click();
      expect((await zip).suggestedFilename()).toBe('Notes.zip');

      const display = recipient.waitForResponse((response) => {
        const url = new URL(response.url());
        return url.pathname.endsWith('/preview') && url.searchParams.get('path') === largePhoto && response.status() === 200;
      });
      await recipient.getByRole('link', { name: largePhoto, exact: true }).click();
      await expect(lightbox).toBeVisible();
      const derived = await display;
      expect(new URL(derived.url()).searchParams.get('version')).toBeTruthy();
      expect(derived.headers()['content-type']).toBe('image/webp');
      await expect(lightbox.getByRole('img', { name: largePhoto, exact: true })).toHaveAttribute('src', /^blob:/);
      await recipient.keyboard.press('Escape');
      await expect(lightbox).toBeHidden();
      await expect(recipient.getByTestId('public-share-folder-view')).toBeVisible();
      expect(externalRequests).toEqual([]);
    } finally {
      await anon.close();
    }
  });

  test('unnamed Share Links follow renames and expire into the read-only Archive', async ({ page, context, browser, origin }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await page.goto('/drive');
    await page.getByRole('table', { name: 'All files list' }).getByRole('link', { name: 'Files', exact: true }).click();
    await page.getByLabel('Files to upload').setInputFiles({
      name: 'Original.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('Archive fixture'),
    });
    await page.getByRole('table', { name: 'Files list' }).getByRole('row').filter({ has: page.getByRole('link', { name: 'Original.txt', exact: true }) }).getByRole('cell').nth(1).click();
    await page.getByRole('button', { name: 'Share', exact: true }).click();
    const dialog = page.getByTestId('drive-share-dialog');
    await dialog.getByRole('button', { name: 'Create Share Link', exact: true }).click();
    const row = dialog.getByTestId('share-link-row');
    await row.getByRole('button', { name: 'Edit Original.txt', exact: true }).click();
    const form = dialog.getByRole('form', { name: 'Edit Original.txt', exact: true });
    await expect(form.getByLabel('Link name', { exact: true })).toHaveValue('');
    await form.getByLabel('Expiration', { exact: true }).selectOption('1h');
    await form.getByRole('button', { name: 'Save changes', exact: true }).click();
    await expect(row).toContainText('Expires');
    await page.keyboard.press('Escape');

    const response = await context.request.get(origin + '/api/v1/shares?lifecycle=current');
    await expect(response).toBeOK();
    const { items: [link] } = await response.json() as { items: components['schemas']['ShareLink'][] };
    if (!link?.url) throw new Error('Expected a current Share Link with a URL');
    const ownerURL = origin + '/api/v1/shares/' + link.id;
    const headers = { Origin: origin };
    await expect(await context.request.patch(origin + '/api/v1/drive/items/' + link.item_id, {
      headers, data: { name: 'Renamed.txt' },
    })).toBeOK();
    await page.getByRole('link', { name: 'Shared', exact: true }).click();
    const current = page.getByRole('list', { name: 'Current Share Links' });
    await expect(current.getByRole('button', { name: 'Copy link for Renamed.txt' })).toBeVisible();

    const recipientPath = new URL(link.url).pathname;
    const recipient = await newTestContext(browser, { baseURL: origin });
    try {
      expect((await recipient.request.get(recipientPath)).status()).toBe(200);
      const deadline = new Date(Math.ceil(Date.now() / 1000) * 1000 + 6_000).toISOString().replace('.000Z', 'Z');
      await expect(await context.request.patch(ownerURL, { headers, data: { expires_at: deadline } })).toBeOK();

      const archive = page.getByRole('region', { name: 'Archive', exact: true });
      const expired = archive.getByTestId('share-link-row');
      await expect(expired).toContainText('Renamed.txt', { timeout: 15_000 });
      await expect(expired).toContainText('Expired');
      await expect(expired.locator('time').first()).toHaveAttribute('datetime', deadline);
      await expect(expired.getByRole('button')).toHaveCount(0);
      await expect(current.getByTestId('share-link-row')).toHaveCount(0);
      expect((await recipient.request.get(recipientPath)).status()).toBe(404);
      const revive = await context.request.patch(ownerURL, { headers, data: { clear_expiration: true } });
      expect(revive.status()).toBe(409);
      expect((await recipient.request.get(recipientPath)).status()).toBe(404);

      // A later revocation records both events and preserves the original expiry date.
      expect((await context.request.delete(ownerURL, { headers })).status()).toBe(204);
      await expect(expired.locator('time')).toHaveCount(2, { timeout: 10_000 });
      await expect(expired.locator('time').first()).toHaveAttribute('datetime', deadline);
      await expect(expired).toContainText(/Expired .* · Revoked /);
    } finally {
      await recipient.close();
    }
  });

  test('owner manages Share Links, recipient unlocks and downloads, and policy and Trash gate access', async ({ page, context, browser, origin, dataDir }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });

    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
    await page.goto('/drive');
    const filesTable = page.getByRole('table', { name: 'All files list' });
    await filesTable.getByRole('link', { name: 'Files', exact: true }).click();
    await page.getByLabel('Files to upload').setInputFiles({
      name: 'Release notes.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('Share Link v1 payload'),
    });
    const list = page.getByRole('table', { name: 'Files list' });
    await expect(list.getByRole('cell', { name: 'Release notes.txt', exact: true })).toBeVisible();
    const trayToggle = page.getByRole('button', { name: 'Activity & Uploads' });
    if (await trayToggle.getAttribute('aria-expanded') === 'true') {
      await trayToggle.click();
    }

    // Select the file and create the first named link via the Share dialog.
    await list.getByRole('row').filter({ has: page.getByRole('link', { name: 'Release notes.txt', exact: true }) }).getByRole('cell').nth(1).click();
    await page.getByRole('button', { name: 'Share', exact: true }).click();
    const shareDialog = page.getByTestId('drive-share-dialog');
    await expect(shareDialog).toBeVisible();
    await shareDialog.getByLabel('Link name (optional)').fill('Partner link');
    const passwordInput = shareDialog.getByLabel('Password (optional)', { exact: true });
    await shareDialog.getByRole('button', { name: 'Generate password', exact: true }).click();
    await expect(passwordInput).toHaveValue(/^[0-9a-f]{32}$/);
    const generated = await passwordInput.inputValue();
    await shareDialog.getByRole('button', { name: 'Create Share Link', exact: true }).click();
    const firstRow = shareDialog.getByTestId('share-link-row').filter({ hasText: 'Partner link' });
    await expect(firstRow).toBeVisible();
    const firstURL = (await firstRow.locator('code').textContent())?.trim() ?? '';
    expect(firstURL).toMatch(/\/s\/[A-Za-z0-9_-]{22}$/);

    const created = shareDialog.getByRole('group', { name: 'New Share Link' });
    await created.getByRole('button', { name: 'Copy link for Partner link' }).click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(firstURL);
    await created.getByRole('button', { name: 'Copy password for Partner link' }).click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(generated);
    await created.getByRole('button', { name: 'Done' }).click();
    await firstRow.getByRole('button', { name: 'Copy link for Partner link' }).click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(firstURL);
    await firstRow.getByRole('button', { name: 'Reveal password', exact: true }).click();
    await expect(firstRow.locator('code').filter({ hasText: generated })).toBeVisible();
    await firstRow.getByRole('button', { name: 'Copy password for Partner link' }).click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(generated);

    // Age the session while the password is still revealed.
    const database = new DatabaseSync(join(dataDir, 'outpost.db'));
    try {
      database.exec('PRAGMA busy_timeout = 5000');
      database.prepare('UPDATE sessions SET step_up_at = ?').run(new Date(Date.now() - 16 * 60_000).toISOString());
    } finally {
      database.close();
    }
    await firstRow.getByRole('button', { name: 'Copy link for Partner link' }).click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(firstURL);
    await firstRow.getByRole('button', { name: 'Copy password for Partner link' }).click();
    const verification = page.getByTestId('step-up-dialog');
    await expect(verification).toBeVisible();
    await expect(firstRow.getByText(generated, { exact: true })).toHaveCount(0);
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(firstURL);
    await verification.getByLabel('Current password').fill(admin.password);
    await verification.getByRole('button', { name: 'Verify and continue' }).click();
    await expect(firstRow.getByText(generated, { exact: true })).toBeVisible();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(generated);
    await firstRow.getByRole('button', { name: 'Hide password', exact: true }).click();
    await expect(firstRow.getByText(generated, { exact: true })).toHaveCount(0);

    // Edit the first link in place without rotating its URL.
    await firstRow.getByRole('button', { name: 'Edit Partner link' }).click();
    await shareDialog.getByLabel('Link name', { exact: true }).fill('Partner review');
    await shareDialog.getByLabel('Password protection').selectOption('change');
    await shareDialog.getByLabel('New password', { exact: true }).fill('partner access password');
    await shareDialog.getByRole('button', { name: 'Save changes', exact: true }).click();
    const editedRow = shareDialog.getByTestId('share-link-row').filter({ hasText: 'Partner review' });
    await expect(editedRow).toBeVisible();
    await expect(editedRow.locator('code')).toHaveText(firstURL);
    await page.keyboard.press('Escape');

    // Create a second independent link directly from the Details inspector.
    await page.getByRole('button', { name: 'Details', exact: true }).click();
    const details = page.getByRole('complementary', { name: 'Details', exact: true });
    await details.getByRole('button', { name: 'Create Share Link', exact: true }).click();
    const secondRow = details.getByTestId('share-link-row').filter({ has: page.getByRole('button', { name: 'Copy link for Release notes.txt' }) });
    await expect(secondRow).toBeVisible();
    const secondURL = (await secondRow.locator('code').textContent())?.trim() ?? '';
    expect(secondURL).not.toBe(firstURL);

    // Anonymous recipient opens the first Share Link without an account and downloads bytes.
    const anonContext = await newTestContext(browser, { baseURL: origin, serviceWorkers: 'block' });
    try {
      const externalRequests = await blockExternalRequests(anonContext, origin);
      const recipientPage = await anonContext.newPage();
      const firstPath = new URL(firstURL).pathname;
      const secondPath = new URL(secondURL).pathname;

      const response = await recipientPage.goto(firstPath);
      expect(response?.status()).toBe(200);
      await expect(recipientPage.getByRole('heading', { name: 'Unlock Share Link' })).toBeVisible();
      await recipientPage.getByLabel('Password', { exact: true }).fill('wrong password');
      await recipientPage.getByRole('button', { name: 'Unlock' }).click();
      await expect(recipientPage.getByRole('alert')).toHaveText('Enter the correct password to unlock this Share Link');
      await recipientPage.getByLabel('Password', { exact: true }).fill('partner access password');
      await recipientPage.getByRole('button', { name: 'Unlock' }).click();
      await expect(recipientPage.getByRole('heading', { name: 'Release notes.txt', exact: true })).toBeVisible();
      await recipientPage.reload();
      await expect(recipientPage.getByRole('heading', { name: 'Release notes.txt', exact: true })).toBeVisible();
      await recipientPage.evaluate(() => {
        window.dispatchEvent(new Event('visibilitychange'));
        window.dispatchEvent(new Event('offline'));
        window.dispatchEvent(new Event('online'));
      });
      const downloadPromise = recipientPage.waitForEvent('download');
      await recipientPage.getByRole('link', { name: 'Download', exact: true }).click();
      const download = await downloadPromise;
      expect(download.suggestedFilename()).toBe('Release notes.txt');
      const dlResponse = await anonContext.request.get(origin + '/api/v1/public/shares/' + firstPath.slice(3) + '/download');
      expect(dlResponse.status()).toBe(200);
      expect(await dlResponse.text()).toBe('Share Link v1 payload');

      // Revoke only the first link; second link continues working.
      await details.getByRole('button', { name: 'Revoke Partner review' }).click();
      const currentLinks = details.getByRole('list', { name: 'Current Share Links' });
      await expect(currentLinks.getByTestId('share-link-row').filter({ hasText: 'Partner review' })).toHaveCount(0);
      const detailsArchive = details.getByRole('region', { name: 'Archive', exact: true });
      await expect(detailsArchive.getByTestId('share-link-row').filter({ hasText: 'Partner review' })).toContainText('Revoked');
      await page.getByRole('link', { name: 'Shared', exact: true }).click();
      const revokedRow = page.getByRole('region', { name: 'Archive', exact: true }).getByTestId('share-link-row').filter({ hasText: 'Partner review' });
      await expect(revokedRow).toContainText('Revoked');
      await expect(revokedRow.locator('time').first()).toHaveAttribute('datetime', /T.*Z$/);
      await expect(revokedRow.getByRole('button')).toHaveCount(0);
      await expect(revokedRow).toContainText('2 views · 2 downloads', { timeout: 12_000 });
      await expect(revokedRow).toContainText('Last access');
      const revokedResponse = await recipientPage.goto(firstPath);
      expect(revokedResponse?.status()).toBe(404);
      await expect(recipientPage.getByRole('heading', { name: 'This link is no longer available' })).toBeVisible();
      const stillActive = await recipientPage.goto(secondPath);
      expect(stillActive?.status()).toBe(200);

      // Admin pauses sharing Instance-wide via General settings; recipient sees generic 404.
      await page.goto('/admin/general');
      const sharing = page.getByRole('switch', { name: 'Share links' });
      await sharing.click();
      await page.getByRole('alertdialog', { name: 'Pause all share links?' }).getByRole('button', { name: 'Pause share links' }).click();
      await expect(sharing).not.toBeChecked();
      const pausedResponse = await recipientPage.goto(secondPath);
      expect(pausedResponse?.status()).toBe(404);
      await expect(recipientPage.getByRole('heading', { name: 'This link is no longer available' })).toBeVisible();

      // Admin resumes sharing; second link serves again.
      await sharing.click();
      await expect(sharing).toBeChecked();
      const resumedResponse = await recipientPage.goto(secondPath);
      expect(resumedResponse?.status()).toBe(200);

      // Owner moves file to Trash -> sees Share Link revocation warning -> confirms -> link revoked permanently.
      await page.goto('/drive');
      await page.getByRole('table', { name: 'All files list' }).getByRole('link', { name: 'Files', exact: true }).click();
      await list.getByRole('row').filter({ has: page.getByRole('link', { name: 'Release notes.txt', exact: true }) }).getByRole('cell').nth(1).click();
      await page.getByRole('group', { name: 'Selection actions' }).getByRole('button', { name: 'Move to Trash', exact: true }).click();
      const warning = page.getByTestId('drive-trash-share-warning');
      await expect(warning).toBeVisible();
      await expect(warning).toContainText(/permanently revoke 1 active Share Link/i);
      await expect(warning.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();
      await warning.getByRole('button', { name: 'Move to Trash', exact: true }).click();
      await expect(warning).toHaveCount(0);
      await expect(list.getByRole('cell', { name: 'Release notes.txt', exact: true })).toHaveCount(0);

      // The unnamed archived link falls back when its target is in Trash.
      await page.getByRole('link', { name: 'Shared', exact: true }).click();
      const archive = page.getByRole('region', { name: 'Archive', exact: true });
      await expect(archive.getByText('Unavailable item', { exact: true })).toBeVisible();

      // Restore from Trash: file returns private and old link stays unavailable.
      await page.getByRole('link', { name: 'Trash', exact: true }).click();
      await page.getByRole('button', { name: 'Restore', exact: true }).click();
      await expect(page.getByText(/Restored to/i)).toBeVisible();
      const afterRestore = await recipientPage.goto(secondPath);
      expect(afterRestore?.status()).toBe(404);
      await expect(recipientPage.getByRole('heading', { name: 'This link is no longer available' })).toBeVisible();
      expect(externalRequests).toEqual([]);
    } finally {
      await anonContext.close();
    }
  });

  test('creates and edits Share Links with custom expiration DatePicker and TimeCombobox honoring user preferences', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await setPreferences(context, origin, {
      calendar_timezone: 'UTC',
      calendar_time_format: '24h',
      date_format: 'dmy',
      calendar_week_start: 'monday',
    });

    const now = new Date();
    const futureDate1 = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 2, 10)).toISOString().slice(0, 10);
    const futureDate2 = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 2, 18)).toISOString().slice(0, 10);

    await page.goto('/drive');
    const list = page.getByRole('table', { name: 'All files list' });
    await list.getByRole('row').filter({ has: page.getByRole('link', { name: 'Notes', exact: true }) }).getByRole('cell').nth(1).click();
    await page.getByRole('button', { name: 'Share', exact: true }).click();
    const shareDialog = page.getByTestId('drive-share-dialog');
    await expect(shareDialog).toBeVisible();

    await shareDialog.getByLabel('Link name (optional)').fill('Timed review');
    await shareDialog.getByLabel('Expiration', { exact: true }).selectOption('custom');
    await expect(shareDialog.locator('input[type="datetime-local"]')).toHaveCount(0);

    const createDate = shareDialog.getByTestId('share-expiry-date');
    const createTime = shareDialog.getByTestId('share-expiry-time');

    // Empty submission shows validation error and focuses the date control.
    await shareDialog.getByRole('button', { name: 'Create Share Link', exact: true }).click();
    await expect(shareDialog.getByRole('alert')).toHaveText('Choose an expiration date and time.');
    await expect(createDate).toHaveAttribute('aria-invalid', 'true');
    await expect(createDate).toBeFocused();

    // Opening DatePicker honors weekStart (Monday) and Escape closes only the popover.
    await createDate.click();
    const createDateId = await createDate.getAttribute('data-date-picker-id');
    const createDatePopover = page.locator(`[data-date-picker-popover="true"][data-date-picker-id=${JSON.stringify(createDateId)}]`);
    await expect(createDatePopover).toBeVisible();
    await expect(createDatePopover.locator('thead th').first()).toHaveAttribute('aria-label', 'Monday');
    await page.keyboard.press('Escape');
    await expect(createDatePopover).toBeHidden();
    await expect(shareDialog).toBeVisible();

    await pickDate(createDate, futureDate1);
    await pickTime(createTime, '14:30');
    await expect(createDate).toContainText(/^10 [A-Z][a-z]{2} \d{4}$/);
    await expect(createTime).toHaveValue('14:30');

    // Invalid typed time blocks submission instead of silently sending the stale 14:30 value.
    let invalidCreatePosts = 0;
    const countSharePosts = (req: import('@playwright/test').Request) => {
      if (req.method() === 'POST' && new URL(req.url()).pathname === '/api/v1/shares') {
        invalidCreatePosts += 1;
      }
    };
    page.on('request', countSharePosts);
    try {
      await createTime.fill('not-a-time');
      await createTime.press('Enter');
      await expect(createTime).toHaveAttribute('aria-invalid', 'true');
      await expect(shareDialog.getByTestId('share-expiry-time-error')).toBeVisible();
      await shareDialog.getByRole('button', { name: 'Create Share Link', exact: true }).click();
      await expect(createTime).toBeFocused();
      const blockedCheck = await context.request.get(origin + '/api/v1/shares?lifecycle=current');
      await expect(blockedCheck).toBeOK();
      expect(((await blockedCheck.json()) as { items: components['schemas']['ShareLink'][] }).items).toHaveLength(0);
      expect(invalidCreatePosts).toBe(0);
    } finally {
      page.off('request', countSharePosts);
    }

    // Escape reverts the invalid time draft and keeps DriveShareDialog open.
    await createTime.press('Escape');
    await expect(createTime).toHaveValue('14:30');
    await expect(shareDialog).toBeVisible();

    await shareDialog.getByRole('button', { name: 'Create Share Link', exact: true }).click();
    const row = shareDialog.getByTestId('share-link-row').filter({ hasText: 'Timed review' });
    await expect(row).toBeVisible();

    const afterCreate = await context.request.get(origin + '/api/v1/shares?lifecycle=current');
    await expect(afterCreate).toBeOK();
    const createdLinks = (await afterCreate.json() as { items: components['schemas']['ShareLink'][] }).items;
    expect(createdLinks[0]?.expires_at).toBe(`${futureDate1}T14:30:00Z`);

    // Edit form pre-populates the existing custom expiry and updates via pickDate + off-interval pickTime.
    await row.getByRole('button', { name: 'Edit Timed review', exact: true }).click();
    const editForm = shareDialog.getByRole('form', { name: 'Edit Timed review', exact: true });
    await editForm.getByLabel('Expiration', { exact: true }).selectOption('custom');
    await expect(editForm.locator('input[type="datetime-local"]')).toHaveCount(0);

    const editDate = editForm.getByTestId('share-edit-expiry-date');
    const editTime = editForm.getByTestId('share-edit-expiry-time');
    await expect(editDate).toHaveAttribute('data-value', futureDate1);
    await expect(editTime).toHaveAttribute('data-value', '14:30');
    await expect(editTime).toHaveValue('14:30');

    await pickDate(editDate, futureDate2);
    await pickTime(editTime, '16:15');
    await editForm.getByRole('button', { name: 'Save changes', exact: true }).click();
    await expect(editForm).toHaveCount(0);

    const afterEdit = await context.request.get(origin + '/api/v1/shares?lifecycle=current');
    await expect(afterEdit).toBeOK();
    const editedLinks = (await afterEdit.json() as { items: components['schemas']['ShareLink'][] }).items;
    expect(editedLinks[0]?.expires_at).toBe(`${futureDate2}T16:15:00Z`);
  });

  test('/s/:token requests no Workspace, Drive, Tasks, Pillar chunks, or eager PDF bundles, and lazy-loads PDF only on PDF open', async ({ context, browser, origin, dataDir }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    const root = join(dataDir, 'storage', 'users', 'drive-smoke');
    await writeFile(join(root, 'Notes', 'ChunkCheck.txt'), 'Public share chunk isolation check');
    await writeFile(
      join(root, 'Notes', 'LazyCheck.pdf'),
      searchableMultiPagePDF(['Lazy PDF Page One', 'Lazy PDF Page Two']),
    );

    const driveItems = (parent?: string) => listDriveItemsWhenReady(context, origin, parent);
    const folder = (await driveItems()).find((item) => item.name === 'Notes')!;
    await expect.poll(async () => (await driveItems(folder.id)).map(({ name }) => name)).toEqual(
      expect.arrayContaining(['ChunkCheck.txt', 'LazyCheck.pdf']),
    );
    const noteItems = await driveItems(folder.id);
    const txtShare = await post<components['schemas']['ShareLink']>(context, origin, '/shares', {
      item_id: noteItems.find((item) => item.name === 'ChunkCheck.txt')!.id,
    });
    const pdfShare = await post<components['schemas']['ShareLink']>(context, origin, '/shares', {
      item_id: noteItems.find((item) => item.name === 'LazyCheck.pdf')!.id,
    });

    const anon = await newTestContext(browser, { baseURL: origin, serviceWorkers: 'block' });
    try {
      const recipient = await anon.newPage();
      const cspViolations = trackCSPViolations(recipient);
      const assetRequests: string[] = [];
      recipient.on('request', (req) => {
        const pathname = new URL(req.url()).pathname;
        if (pathname.startsWith('/assets/')) assetRequests.push(pathname);
      });

      await recipient.goto(new URL(txtShare.url!).pathname);
      await expect(recipient.getByRole('heading', { name: 'ChunkCheck.txt', exact: true })).toBeVisible();
      await expect(recipient.getByText('Public share chunk isolation check')).toBeVisible();

      expect(assetRequests.some((path) => /^\/assets\/public-[^/]+\.js$/.test(path))).toBe(true);
      expect(assetRequests.some((path) => /^\/assets\/file-previewer-[^/]+\.js$/.test(path))).toBe(true);
      expect(
        assetRequests.filter((path) =>
          /^\/assets\/(workspace|mail-page|mail|agenda|calendar|contacts-page|tasks-page|task-dialog|workbench-drawer|tasks|notes-page|notes|browser|drive|drive-previewer|markdown-editor|compose|compose-sheet|compose-window|pdf|pdf\.worker|layout|users|general|system|jobs|logs|audit|backups|smtp|oidc|connected-accounts|sync-dav|security|shortcuts|notifications|storage|kit)-[^/]+\.(js|css|mjs)$/.test(path),
        ),
        'Non-PDF public share page must not fetch Workspace, Drive, Tasks, Pillar, Settings, Admin, or PDF chunks',
      ).toEqual([]);
      expect(
        assetRequests.filter((path) => path.endsWith('.css') && !/^\/assets\/(index|controls|file-previewer|https-refusal|icon-button|key-chips|list-end|public|shares)-[^/]+\.css$/.test(path)),
        'Public share page must not fetch drive.css or other Pillar/Settings/Admin stylesheets',
      ).toEqual([]);

      // Opening a shared PDF lazily fetches pdfjs-dist & worker while still excluding Workspace/Drive/Tasks.
      assetRequests.length = 0;
      await recipient.goto(new URL(pdfShare.url!).pathname);
      await expect(recipient.getByTestId('preview-pdf-page-indicator')).toHaveText('Page 1 of 2');
      await expect(recipient.getByRole('img', { name: 'PDF page 1', exact: true })).toBeVisible();
      expect(assetRequests.some((path) => /pdf\.worker/.test(path))).toBe(true);
      expect(
        assetRequests.filter((path) =>
          /^\/assets\/(workspace|mail-page|mail|agenda|calendar|contacts-page|tasks-page|task-dialog|workbench-drawer|tasks|notes-page|notes|browser|drive|drive-previewer|markdown-editor|compose|compose-sheet|compose-window|layout|users|general|system|jobs|logs|audit|backups|smtp|oidc|connected-accounts|sync-dav|security|shortcuts|notifications|storage|kit)-[^/]+\.(js|css)$/.test(path),
        ),
        'PDF public share page must still exclude Workspace, Drive, Tasks, and Pillar chunks',
      ).toEqual([]);
      expect(cspViolations).toEqual([]);
    } finally {
      await anon.close();
    }
  });

  test('folder Share Link lightbox supports code highlighting, CSV Table/Raw toggle, SVG <img> isolation, continuous-scroll PDF search/zoom, and Prev/Next sibling stepping', async ({ context, browser, origin, dataDir }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    const root = join(dataDir, 'storage', 'users', 'drive-smoke');
    const showcaseDir = join(root, 'Files', 'SharePreviewShowcase');
    await mkdir(showcaseDir, { recursive: true });
    await writeFile(
      join(showcaseDir, '01-code.ts'),
      'export function greet(name: string): string {\n  const count = 42;\n  return `Hello, ${name} (${count})`;\n}\n',
    );
    await writeFile(
      join(showcaseDir, '02-metrics.csv'),
      'Quarter,Revenue,Notes\nQ1,1200,Launch\nQ2,1850,Growth\n',
    );
    await writeFile(
      join(showcaseDir, '03-vector.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="40"><script>document.body.dataset.svgRan="1"</script><rect width="80" height="40" fill="#2563eb"/></svg>',
    );
    await writeFile(
      join(showcaseDir, '04-report.pdf'),
      searchableMultiPagePDF([
        'Public Share Report Page One Alpha',
        'Public Share Report Page Two OutpostNeedle',
        'Public Share Report Page Three OutpostNeedle',
      ]),
    );
    await post(context, origin, '/drive/rescan');

    const driveItems = (parent?: string) => listDriveItemsWhenReady(context, origin, parent);
    const filesFolder = (await driveItems()).find((item) => item.name === 'Files')!;
    await expect.poll(async () => (await driveItems(filesFolder.id)).map(({ name }) => name)).toContain('SharePreviewShowcase');
    const showcaseFolder = (await driveItems(filesFolder.id)).find((item) => item.name === 'SharePreviewShowcase')!;
    const folderShare = await post<components['schemas']['ShareLink']>(context, origin, '/shares', { item_id: showcaseFolder.id });

    const anon = await newTestContext(browser, { baseURL: origin, serviceWorkers: 'block', viewport: { width: 1280, height: 800 } });
    try {
      const recipient = await anon.newPage();
      const cspViolations = trackCSPViolations(recipient);
      await recipient.goto(new URL(folderShare.url!).pathname);
      await expect(recipient.getByTestId('public-share-folder-view')).toBeVisible();

      // Open the first file in the full-screen modal lightbox over the folder list.
      await recipient.getByRole('link', { name: '01-code.ts', exact: true }).click();
      const lightbox = recipient.getByTestId('public-share-lightbox');
      await expect(lightbox).toBeVisible();
      await expect(lightbox.getByRole('heading', { level: 1, name: '01-code.ts', exact: true })).toBeVisible();
      await expect(lightbox.locator('.drive-lightbox-position')).toHaveText('1 of 4');
      await expect(lightbox.locator('.drive-code-text [data-token="keyword"]').first()).toBeVisible();
      await expect(lightbox.locator('.drive-code-gutter').first()).toHaveText('1');

      // Step Next to CSV and verify Table/Raw toggle.
      await lightbox.getByRole('button', { name: 'Next file', exact: true }).click();
      await expect(lightbox.getByRole('heading', { level: 1, name: '02-metrics.csv', exact: true })).toBeVisible();
      await expect(lightbox.locator('.drive-lightbox-position')).toHaveText('2 of 4');
      const tableBtn = lightbox.getByRole('button', { name: 'Table', exact: true });
      const rawBtn = lightbox.getByRole('button', { name: 'Raw', exact: true });
      await expect(tableBtn).toHaveAttribute('aria-pressed', 'true');
      await expect(lightbox.locator('table.drive-preview-table')).toBeVisible();
      await expect(lightbox.locator('table.drive-preview-table')).toContainText('1850');
      await rawBtn.click();
      await expect(rawBtn).toHaveAttribute('aria-pressed', 'true');
      await expect(lightbox.locator('table.drive-preview-table')).toHaveCount(0);
      await expect(lightbox.locator('pre.drive-preview-code')).toContainText('Quarter,Revenue,Notes');
      await tableBtn.click();
      await expect(lightbox.locator('table.drive-preview-table')).toBeVisible();

      // Step Next via ArrowRight to SVG and verify <img> isolation.
      await recipient.keyboard.press('ArrowRight');
      await expect(lightbox.getByRole('heading', { level: 1, name: '03-vector.svg', exact: true })).toBeVisible();
      await expect(lightbox.locator('img.drive-lightbox-svg')).toBeVisible();
      await expect(lightbox.getByText('Rendered safely as a static image with scripts disabled.')).toBeVisible();
      await expect(recipient.locator('body')).not.toHaveAttribute('data-svg-ran');

      // Step Next to PDF and verify continuous-scroll pages, Ctrl+F all-page search, and zoom.
      await recipient.keyboard.press('ArrowRight');
      await expect(lightbox.getByRole('heading', { level: 1, name: '04-report.pdf', exact: true })).toBeVisible();
      const pageIndicator = lightbox.getByTestId('preview-pdf-page-indicator');
      await expect(pageIndicator).toHaveText('Page 1 of 3');
      await expect(lightbox.getByRole('img', { name: 'PDF page 1', exact: true })).toBeVisible();

      await recipient.keyboard.press('Control+f');
      const findBar = lightbox.getByTestId('preview-pdf-find-bar');
      await expect(findBar).toBeVisible();
      await findBar.getByLabel('Find in PDF').fill('OutpostNeedle');
      await expect(findBar.getByTestId('preview-pdf-find-count')).toHaveText('1 of 2');
      await expect(pageIndicator).toHaveText('Page 2 of 3');
      await findBar.getByRole('button', { name: 'Next match', exact: true }).click();
      await expect(findBar.getByTestId('preview-pdf-find-count')).toHaveText('2 of 2');
      await expect(pageIndicator).toHaveText('Page 3 of 3');

      // First Esc closes only Find bar; zoom works; ArrowLeft steps back; × closes back to folder list.
      await recipient.keyboard.press('Escape');
      await expect(findBar).toHaveCount(0);
      await expect(lightbox).toBeVisible();

      await lightbox.getByRole('button', { name: 'Zoom in', exact: true }).click();
      await expect(lightbox.getByTestId('preview-zoom-level')).toHaveText('110%');
      await lightbox.getByRole('button', { name: 'Fit', exact: true }).click();
      await expect(lightbox.getByTestId('preview-zoom-level')).toHaveText('100%');

      await lightbox.getByRole('button', { name: 'Previous file', exact: true }).click();
      await expect(lightbox.getByRole('heading', { level: 1, name: '03-vector.svg', exact: true })).toBeVisible();

      await lightbox.getByRole('button', { name: 'Close preview', exact: true }).click();
      await expect(lightbox).toBeHidden();
      await expect(recipient.getByTestId('public-share-folder-view')).toBeVisible();
      await expect(recipient.getByRole('link', { name: '03-vector.svg', exact: true })).toBeFocused();
      expect(cspViolations).toEqual([]);
    } finally {
      await anon.close();
    }
  });

  test('single-file and folder Share Links render distinctly across inset, hybrid, and flat Surface styles in Light and Dark modes and use the edge-to-edge phone look', async ({ context, browser, origin, dataDir }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    const root = join(dataDir, 'storage', 'users', 'drive-smoke');
    const surfaceDir = join(root, 'Notes', 'SurfaceShare');
    await mkdir(surfaceDir, { recursive: true });
    await writeFile(
      join(surfaceDir, 'SurfaceDoc.pdf'),
      searchableMultiPagePDF(['Surface Share Page One', 'Surface Share Page Two']),
    );
    await writeFile(
      join(surfaceDir, 'PhoneShare.md'),
      '# Shared on phone\n\nA public read-only note with a long identifier `outpost_public_share_phone_layout_check_without_breaks`.',
    );
    await post(context, origin, '/drive/rescan');

    const driveItems = (parent?: string) => listDriveItemsWhenReady(context, origin, parent);
    const notesFolder = (await driveItems()).find((item) => item.name === 'Notes')!;
    await expect.poll(async () => (await driveItems(notesFolder.id)).map(({ name }) => name)).toContain('SurfaceShare');
    const surfaceFolder = (await driveItems(notesFolder.id)).find((item) => item.name === 'SurfaceShare')!;
    await expect.poll(async () => (await driveItems(surfaceFolder.id)).map(({ name }) => name)).toEqual(
      expect.arrayContaining(['SurfaceDoc.pdf', 'PhoneShare.md']),
    );
    const folderEntries = await driveItems(surfaceFolder.id);
    const singleFileShare = await post<components['schemas']['ShareLink']>(context, origin, '/shares', {
      item_id: folderEntries.find((item) => item.name === 'SurfaceDoc.pdf')!.id,
    });
    const singleMdShare = await post<components['schemas']['ShareLink']>(context, origin, '/shares', {
      item_id: folderEntries.find((item) => item.name === 'PhoneShare.md')!.id,
    });
    const folderShare = await post<components['schemas']['ShareLink']>(context, origin, '/shares', {
      item_id: surfaceFolder.id,
    });

    const singleFilePath = new URL(singleFileShare.url!).pathname;
    const singleMdPath = new URL(singleMdShare.url!).pathname;
    const folderSharePath = new URL(folderShare.url!).pathname;

    // 1. Desktop Surface style matrix (inset, hybrid, flat) in Light and Dark modes for single-file Share Link.
    const desktopAnon = await newTestContext(browser, {
      baseURL: origin,
      serviceWorkers: 'block',
      viewport: { width: 1440, height: 900 },
    });
    try {
      const page = await desktopAnon.newPage();
      await page.goto(singleFilePath);
      const viewer = page.getByTestId('public-share-view');
      await expect(viewer).toBeVisible();
      await expect(viewer.getByRole('button', { name: 'Close preview' })).toHaveCount(0);
      await expect(viewer.getByTestId('preview-pdf-page-indicator')).toHaveText('Page 1 of 2');
      await page.keyboard.press('Control+f');
      await expect(viewer.getByTestId('preview-pdf-find-bar')).toBeVisible();

      const readPreviewMetrics = (testID: string) =>
        page.evaluate((id) => {
          const rootEl = document.querySelector<HTMLElement>(`[data-testid="${id}"]`)!;
          const header = rootEl.querySelector<HTMLElement>('.drive-lightbox-header')!;
          const body = rootEl.querySelector<HTMLElement>('.drive-lightbox-body')!;
          const footer = rootEl.querySelector<HTMLElement>('.drive-lightbox-footer')!;
          const stage = rootEl.querySelector<HTMLElement>('.drive-lightbox-stage')!;
          const zoomControls = rootEl.querySelector<HTMLElement>('.preview-zoom-controls')!;
          const findBar = rootEl.querySelector<HTMLElement>('.preview-pdf-find');
          const rect = rootEl.getBoundingClientRect();
          const bodyRect = body.getBoundingClientRect();
          const footerRect = footer.getBoundingClientRect();
          const h = getComputedStyle(header);
          const s = getComputedStyle(stage);
          const f = getComputedStyle(footer);
          const z = getComputedStyle(zoomControls);
          return {
            width: Math.round(rect.width),
            height: Math.round(rect.height),
            vw: window.innerWidth,
            vh: window.innerHeight,
            bodyBottom: Math.round(bodyRect.bottom),
            footerTop: Math.round(footerRect.top),
            overflowX: document.documentElement.scrollWidth - window.innerWidth,
            headerBg: h.backgroundColor,
            headerBorderBottom: `${h.borderBottomWidth} ${h.borderBottomColor}`,
            footerBg: f.backgroundColor,
            stageMargin: s.margin,
            stageRadius: s.borderTopLeftRadius,
            stageShadow: s.boxShadow,
            stageBg: s.backgroundColor,
            zoomRadius: z.borderTopLeftRadius,
            findRadius: findBar ? getComputedStyle(findBar).borderTopLeftRadius : '',
          };
        }, testID);

      for (const mode of ['light', 'dark'] as const) {
        const bySurface: Record<SurfaceStyle, Awaited<ReturnType<typeof readPreviewMetrics>>> = {} as never;
        for (const surface of surfaceStyles) {
          await page.evaluate(
            ([s, m]) => {
              document.documentElement.dataset.surface = s;
              document.documentElement.dataset.mode = m;
            },
            [surface, mode] as const,
          );
          const m = await readPreviewMetrics('public-share-view');
          expect(Math.abs(m.width - m.vw), `single-file ${surface}/${mode} full-width`).toBeLessThanOrEqual(1);
          expect(Math.abs(m.height - m.vh), `single-file ${surface}/${mode} full-height`).toBeLessThanOrEqual(1);
          expect(m.footerTop, `single-file ${surface}/${mode} footer below body`).toBeGreaterThanOrEqual(m.bodyBottom - 1);
          expect(m.overflowX, `single-file ${surface}/${mode} overflow`).toBeLessThanOrEqual(1);
          bySurface[surface] = m;
        }
        expect(bySurface.inset.headerBg, `single-file ${mode}: inset vs hybrid headerBg`).not.toBe(bySurface.hybrid.headerBg);
        expect(bySurface.inset.footerBg, `single-file ${mode}: inset vs hybrid footerBg`).not.toBe(bySurface.hybrid.footerBg);
        expect(bySurface.hybrid.stageMargin, `single-file ${mode}: hybrid vs flat stageMargin`).not.toBe(bySurface.flat.stageMargin);
        expect(bySurface.hybrid.stageRadius, `single-file ${mode}: hybrid vs flat stageRadius`).not.toBe(bySurface.flat.stageRadius);
        expect(bySurface.hybrid.stageShadow, `single-file ${mode}: hybrid vs flat stageShadow`).not.toBe(bySurface.flat.stageShadow);
        expect(bySurface.hybrid.zoomRadius, `single-file ${mode}: hybrid vs flat zoomRadius`).not.toBe(bySurface.flat.zoomRadius);
        expect(bySurface.hybrid.findRadius, `single-file ${mode}: hybrid vs flat findRadius`).not.toBe(bySurface.flat.findRadius);
        expect(bySurface.flat.stageMargin).toBe('0px');
        expect(bySurface.flat.stageRadius).toBe('0px');
        expect(bySurface.flat.stageShadow).toBe('none');
      }

      // Light vs Dark background contrast check on single-file Share Link.
      await page.evaluate(() => {
        document.documentElement.dataset.surface = 'flat';
        document.documentElement.dataset.mode = 'light';
      });
      const singleLightBg = (await readPreviewMetrics('public-share-view')).stageBg;
      await page.evaluate(() => { document.documentElement.dataset.mode = 'dark'; });
      const singleDarkBg = (await readPreviewMetrics('public-share-view')).stageBg;
      expect(singleLightBg).not.toBe(singleDarkBg);

      // 2. Desktop Surface style matrix (inset, hybrid, flat) in Light and Dark modes for folder Share Link (listing + modal lightbox).
      await page.goto(folderSharePath);
      await expect(page.getByTestId('public-share-folder-view')).toBeVisible();

      const readFolderPanelMetrics = () =>
        page.evaluate(() => {
          const shell = document.querySelector<HTMLElement>('.standalone')!;
          const panel = document.querySelector<HTMLElement>('.standalone-panel')!;
          const ss = getComputedStyle(shell);
          const ps = getComputedStyle(panel);
          return {
            shellBg: ss.backgroundColor,
            panelBg: ps.backgroundColor,
            panelRadius: ps.borderTopLeftRadius,
            panelShadow: ps.boxShadow,
            panelBorder: `${ps.borderTopWidth} ${ps.borderTopColor}`,
            overflowX: document.documentElement.scrollWidth - window.innerWidth,
          };
        });

      for (const mode of ['light', 'dark'] as const) {
        const panelBySurface: Record<SurfaceStyle, Awaited<ReturnType<typeof readFolderPanelMetrics>>> = {} as never;
        for (const surface of surfaceStyles) {
          await page.evaluate(
            ([s, m]) => {
              document.documentElement.dataset.surface = s;
              document.documentElement.dataset.mode = m;
            },
            [surface, mode] as const,
          );
          const m = await readFolderPanelMetrics();
          expect(m.overflowX, `folder listing ${surface}/${mode} overflow`).toBeLessThanOrEqual(1);
          panelBySurface[surface] = m;
        }
        expect(panelBySurface.inset.panelShadow, `folder listing ${mode}: inset vs hybrid shadow`).not.toBe(panelBySurface.hybrid.panelShadow);
        expect(panelBySurface.hybrid.panelRadius, `folder listing ${mode}: hybrid vs flat radius`).not.toBe(panelBySurface.flat.panelRadius);
        expect(panelBySurface.hybrid.panelBorder, `folder listing ${mode}: hybrid vs flat border`).not.toBe(panelBySurface.flat.panelBorder);
        expect(panelBySurface.flat.panelShadow).toBe('none');
      }

      // Open the PDF inside the folder share modal lightbox and check inset / hybrid / flat in Light & Dark modes.
      await page.getByRole('link', { name: 'SurfaceDoc.pdf', exact: true }).click();
      const lightbox = page.getByTestId('public-share-lightbox');
      await expect(lightbox).toBeVisible();
      await expect(lightbox.getByTestId('preview-pdf-page-indicator')).toHaveText('Page 1 of 2');
      await expect(lightbox.getByRole('button', { name: 'Close preview', exact: true })).toBeVisible();

      for (const mode of ['light', 'dark'] as const) {
        const bySurface: Record<SurfaceStyle, Awaited<ReturnType<typeof readPreviewMetrics>>> = {} as never;
        for (const surface of surfaceStyles) {
          await page.evaluate(
            ([s, m]) => {
              document.documentElement.dataset.surface = s;
              document.documentElement.dataset.mode = m;
            },
            [surface, mode] as const,
          );
          const m = await readPreviewMetrics('public-share-lightbox');
          expect(Math.abs(m.width - m.vw), `folder lightbox ${surface}/${mode} full-width`).toBeLessThanOrEqual(1);
          expect(Math.abs(m.height - m.vh), `folder lightbox ${surface}/${mode} full-height`).toBeLessThanOrEqual(1);
          expect(m.overflowX, `folder lightbox ${surface}/${mode} overflow`).toBeLessThanOrEqual(1);
          bySurface[surface] = m;
        }
        expect(bySurface.inset.headerBg, `folder lightbox ${mode}: inset vs hybrid headerBg`).not.toBe(bySurface.hybrid.headerBg);
        expect(bySurface.hybrid.stageMargin, `folder lightbox ${mode}: hybrid vs flat stageMargin`).not.toBe(bySurface.flat.stageMargin);
        expect(bySurface.hybrid.stageRadius, `folder lightbox ${mode}: hybrid vs flat stageRadius`).not.toBe(bySurface.flat.stageRadius);
        expect(bySurface.flat.stageMargin).toBe('0px');
        expect(bySurface.flat.stageRadius).toBe('0px');
        expect(bySurface.flat.stageShadow).toBe('none');
      }
      await page.keyboard.press('Escape');
      await expect(lightbox).toBeHidden();
    } finally {
      await desktopAnon.close();
    }

    // 3. Phone look (upright 390×800 and sideways 844×390) on both single-file and folder Share Links.
    const phoneViewports = [
      { viewport: { width: 390, height: 800 }, hasTouch: true },
      { viewport: { width: 844, height: 390 }, hasTouch: true },
    ];

    for (const options of phoneViewports) {
      const anon = await newTestContext(browser, { baseURL: origin, serviceWorkers: 'block', ...options });
      try {
        const recipient = await anon.newPage();
        await recipient.goto(singleMdPath);
        await expect(recipient.getByTestId('public-share-view')).toBeVisible();
        await expect(recipient.getByRole('heading', { name: 'Shared on phone', exact: true })).toBeVisible();
        await expect(recipient.locator('html')).toHaveAttribute('data-surface', 'phone');

        const singlePhone = await recipient.evaluate(() => {
          const viewer = document.querySelector<HTMLElement>('[data-testid="public-share-view"]')!;
          const header = viewer.querySelector<HTMLElement>('.drive-lightbox-header')!;
          const stage = viewer.querySelector<HTMLElement>('.drive-lightbox-stage')!;
          const rect = viewer.getBoundingClientRect();
          const hs = getComputedStyle(header);
          const ss = getComputedStyle(stage);
          return {
            innerWidth: window.innerWidth,
            innerHeight: window.innerHeight,
            scrollWidth: document.documentElement.scrollWidth,
            width: Math.round(rect.width),
            height: Math.round(rect.height),
            headerPaddingLeft: hs.paddingLeft,
            headerPaddingRight: hs.paddingRight,
            stageMargin: ss.margin,
            stageRadius: ss.borderTopLeftRadius,
            stageShadow: ss.boxShadow,
          };
        });
        expect(singlePhone.scrollWidth).toBeLessThanOrEqual(singlePhone.innerWidth);
        expect(Math.abs(singlePhone.width - singlePhone.innerWidth)).toBeLessThanOrEqual(1);
        expect(Math.abs(singlePhone.height - singlePhone.innerHeight)).toBeLessThanOrEqual(1);
        expect(singlePhone.headerPaddingLeft).toBe('16px');
        expect(singlePhone.headerPaddingRight).toBe('16px');
        expect(singlePhone.stageMargin).toBe('0px');
        expect(singlePhone.stageRadius).toBe('0px');
        expect(singlePhone.stageShadow).toBe('none');

        await recipient.goto(folderSharePath);
        await expect(recipient.getByTestId('public-share-folder-view')).toBeVisible();
        await expect(recipient.locator('html')).toHaveAttribute('data-surface', 'phone');
        const folderPhone = await recipient.evaluate(() => {
          const shell = document.querySelector<HTMLElement>('.standalone')!;
          const panel = document.querySelector<HTMLElement>('.standalone-panel')!;
          const shellStyle = getComputedStyle(shell);
          const panelStyle = getComputedStyle(panel);
          const panelBox = panel.getBoundingClientRect();
          return {
            innerWidth: window.innerWidth,
            scrollWidth: document.documentElement.scrollWidth,
            shellPadding: [shellStyle.paddingTop, shellStyle.paddingRight, shellStyle.paddingBottom, shellStyle.paddingLeft],
            shellBg: shellStyle.backgroundColor,
            panelBg: panelStyle.backgroundColor,
            panelShadow: panelStyle.boxShadow,
            panelRadius: panelStyle.borderRadius,
            panelPaddingLeft: panelStyle.paddingLeft,
            panelPaddingRight: panelStyle.paddingRight,
            panelWidth: panelBox.width,
          };
        });
        expect(folderPhone.scrollWidth).toBeLessThanOrEqual(folderPhone.innerWidth);
        expect(folderPhone.shellPadding).toEqual(['0px', '0px', '0px', '0px']);
        expect(folderPhone.shellBg).toBe(folderPhone.panelBg);
        expect(folderPhone.panelShadow).toBe('none');
        expect(folderPhone.panelRadius).toBe('0px');
        expect(folderPhone.panelPaddingLeft).toBe('16px');
        expect(folderPhone.panelPaddingRight).toBe('16px');
        expect(Math.abs(folderPhone.panelWidth - folderPhone.innerWidth)).toBeLessThanOrEqual(1);

        // Phone deep-link (?file=): closing with × strips ?file= from the base entry
        // so pressing Back afterward leaves the share instead of reopening the file.
        await recipient.goto(folderSharePath + '?file=' + encodeURIComponent('PhoneShare.md'));
        const phoneLightbox = recipient.getByTestId('public-share-lightbox');
        await expect(phoneLightbox).toBeVisible();
        await expect(phoneLightbox.getByRole('heading', { name: 'Shared on phone', exact: true })).toBeVisible();
        await phoneLightbox.getByRole('button', { name: 'Close preview', exact: true }).click();
        await expect(phoneLightbox).toBeHidden();
        await expect.poll(() => new URL(recipient.url()).searchParams.has('file')).toBe(false);
        await recipient.goBack();
        await expect(phoneLightbox).toHaveCount(0);
        expect(new URL(recipient.url()).searchParams.has('file')).toBe(false);
      } finally {
        await anon.close();
      }
    }
  });
});

test.describe('Share Link HTTPS refusal', () => {
  const shareHTTPSRequiredTest = test.extend({});
  shareHTTPSRequiredTest.describe('https_required', () => {
    shareHTTPSRequiredTest.use({
      httpsProxy: false,
      extraEnv: {
        OUTPOST_PUBLIC_URL: 'https://outpost.example.test',
        OUTPOST_HTTPS_ENFORCEMENT: 'enforce',
      },
    });

    shareHTTPSRequiredTest('refuses /s/{token} over plain HTTP before password input with zero share metadata API calls', async ({ page }) => {
      const shareToken = 'AbCdEfGhIjKlMnOpQrStUv';
      const shareAPIRequests: string[] = [];
      page.on('request', (req) => {
        const pathname = new URL(req.url()).pathname;
        if (pathname.startsWith('/api/v1/public/shares/')) {
          shareAPIRequests.push(pathname);
        }
      });

      const response = await page.goto(`/s/${shareToken}`);
      expect(response?.status()).toBe(403);
      const html = await response?.text() ?? '';
      expect(html).not.toContain('og:title');
      expect(html).toContain('no-referrer');

      const refusal = page.getByTestId('https-refusal');
      await expect(refusal).toBeVisible();
      await expect(refusal).toHaveAttribute('data-reason', 'https_required');
      await expect(page.getByRole('heading', { name: 'This Share Link requires HTTPS' })).toBeVisible();
      await expect(page.locator('input[type="password"]')).toHaveCount(0);
      await expect(page.locator('form')).toHaveCount(0);

      const cta = refusal.getByTestId('https-refusal-cta');
      await expect(cta).toHaveAttribute('href', `https://outpost.example.test/s/${shareToken}`);
      await expect(cta).toHaveAttribute('referrerpolicy', 'no-referrer');
      await expect(refusal.getByTestId('https-refusal-url')).toContainText('https://outpost.example.test');
      await expect(refusal.getByTestId('https-refusal-url')).not.toContainText(shareToken);
      expect(shareAPIRequests).toEqual([]);
    });
  });

  const shareUntrustedProxyTest = test.extend({});
  shareUntrustedProxyTest.describe('untrusted_proxy', () => {
    shareUntrustedProxyTest.use({
      httpsProxy: true,
      ignoreHTTPSErrors: true,
      extraEnv: {
        OUTPOST_TRUSTED_PROXIES: '',
        OUTPOST_HTTPS_ENFORCEMENT: 'enforce',
      },
    });

    shareUntrustedProxyTest('refuses /s/{token} through an untrusted proxy naming OUTPOST_TRUSTED_PROXIES with no https:// loop or share metadata fetch', async ({ page }) => {
      const shareToken = 'ZyXwVuTsRqPoNmLkJiHgFe';
      const shareAPIRequests: string[] = [];
      page.on('request', (req) => {
        const pathname = new URL(req.url()).pathname;
        if (pathname.startsWith('/api/v1/public/shares/')) {
          shareAPIRequests.push(pathname);
        }
      });

      const response = await page.goto(`/s/${shareToken}`);
      expect(response?.status()).toBe(403);

      const refusal = page.getByTestId('https-refusal');
      await expect(refusal).toBeVisible();
      await expect(refusal).toHaveAttribute('data-reason', 'untrusted_proxy');
      await expect(refusal).toContainText('OUTPOST_TRUSTED_PROXIES');
      await expect(page.locator('input[type="password"]')).toHaveCount(0);
      await expect(page.locator('a[href^="https://"]')).toHaveCount(0);
      expect(shareAPIRequests).toEqual([]);
    });
  });
});
