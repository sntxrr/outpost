import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { admin, driveMenuItem, expect, openUserMenu, post, previewPDF, searchableMultiPagePDF, searchIn, test, trackCSPViolations } from './instance';
import type { components } from '../src/api/schema';

test.describe('Drive downloads', () => {
  test.use({ driveSeed: admin, driveArchiveMaxEntries: 3 });

  test('downloads a file, folder and selection through the browser', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await page.goto('/drive');
    const root = page.getByRole('table', { name: 'All files list' });
    await expect(root.getByRole('link', { name: 'Files', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'More', exact: true })).toBeVisible();
    await (await driveMenuItem(page, 'More', 'Select all')).click();
    const selection = page.getByRole('group', { name: 'Selection actions' });
    await selection.getByRole('button', { name: 'Download ZIP' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'The entire Workspace cannot be downloaded as one ZIP. Choose a folder or a smaller selection.' })).toBeVisible();

    await root.getByRole('link', { name: 'Files', exact: true }).click();
    const files = page.getByRole('table', { name: 'Files list', exact: true });
    const reports = page.getByRole('table', { name: 'Reports list' });
    const download = async (link: ReturnType<Page['getByRole']>, filename: string) => {
      const started = page.waitForEvent('download');
      await link.focus();
      await page.keyboard.press('Enter');
      const result = await started;
      expect(result.suggestedFilename()).toBe(filename);
      expect(new URL(result.url()).origin).toBe(origin);
      return readFile(await result.path());
    };

    await files.getByRole('row').filter({ has: page.getByRole('link', { name: 'Reports', exact: true }) }).getByRole('cell').nth(1).click();
    const selectedFolder = await download(selection.getByRole('button', { name: 'Download folder', exact: true }), 'Reports.zip');
    expect(selectedFolder.includes('Reports/Budget [draft].txt')).toBe(false);
    expect(selectedFolder.includes('Budget [draft].txt')).toBe(true);
    await files.getByRole('link', { name: 'Reports', exact: true }).click();

    await reports.getByRole('row').filter({ has: page.getByRole('link', { name: 'Budget [draft].txt', exact: true }) }).getByRole('cell').nth(1).click();
    const file = await download(selection.getByRole('button', { name: 'Download', exact: true }), 'Budget [draft].txt');
    expect(file.toString()).toBe('Existing test file');
    const folder = await download(await driveMenuItem(page, 'More', 'Download this folder'), 'Reports.zip');
    expect(folder.includes('Reports/Budget [draft].txt')).toBe(false);
    expect(folder.includes('Budget [draft].txt')).toBe(true);
    expect(folder.includes('Summary.txt')).toBe(true);
    await reports.getByRole('link', { name: 'Summary.txt', exact: true }).click({ modifiers: ['ControlOrMeta'] });
    const archive = await download(selection.getByRole('button', { name: 'Download ZIP' }), 'Drive selection.zip');
    expect(archive.includes('Budget [draft].txt')).toBe(true);
    expect(archive.includes('Summary.txt')).toBe(true);
    await post(context, origin, '/drive/items/folders', {
      parent_id: new URL(page.url()).searchParams.get('folder'), name: 'One folder too many',
    });
    await (await driveMenuItem(page, 'More', 'Download this folder')).click();
    await expect(page.getByText('The ZIP exceeds the file, folder, or byte limit. Download a smaller selection.')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Reports', exact: true })).toBeVisible();
  });
});

test.describe('Drive', () => {
  test.use({ driveSeed: admin });

  test('uploads by picker and drop and keeps activity across pillars', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    let releaseCapabilities!: () => void;
    const capabilities = new Promise<void>((resolve) => { releaseCapabilities = resolve; });
    await page.route('**/api/v1/me/capabilities', async (route) => {
      await capabilities;
      await route.continue();
    }, { times: 1 });
    await page.goto('/drive');
    const dataTransfer = await page.evaluateHandle(() => {
      const transfer = new DataTransfer();
      transfer.items.add(new File(['hello from a drop'], 'Launch.txt', { type: 'text/plain' }));
      return transfer;
    });
    try {
      await page.getByRole('region', { name: 'All files', exact: true }).dispatchEvent('drop', { dataTransfer });
      await expect(page.getByText('Upload availability is still loading. Try again in a moment.')).toBeVisible();
    } finally {
      releaseCapabilities();
    }
    const reports = async () => {
      await page.getByRole('table', { name: 'All files list' }).getByRole('link', { name: 'Files', exact: true }).click();
      await page.getByRole('table', { name: 'Files list' }).getByRole('link', { name: 'Reports', exact: true }).click();
      await expect(page.getByRole('table', { name: 'Reports list' })).toBeVisible();
    };
    await reports();
    const tray = page.getByRole('complementary', { name: 'Activity and uploads' });
    const row = tray.getByRole('listitem').filter({ hasText: 'Launch.txt' });

    // Hold the first request before it reaches the compiled server so the
    // pending upload is observable even on a fast loopback connection.
    let releaseUpload!: () => void;
    const pending = new Promise<void>((resolve) => { releaseUpload = resolve; });
    await page.route((url) => url.pathname === '/api/v1/drive/items/upload', async (route) => {
      await pending;
      await route.continue();
    }, { times: 1 });
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Upload', exact: true }).click();
    await (await chooser).setFiles({ name: 'Launch.txt', mimeType: 'text/plain', buffer: Buffer.from('hello from the picker') });
    try {
      await expect(row.getByRole('progressbar', { name: 'Upload progress for Launch.txt' })).toBeVisible();
      await page.getByTestId('nav-notes').click();
      await expect(page.getByRole('heading', { level: 1, name: 'Notes', exact: true })).toBeVisible();
      await expect(row.getByRole('progressbar')).toBeVisible();
    } finally {
      releaseUpload();
    }
    // The Activity panel auto-closes once the upload succeeds.
    await expect(row).toHaveCount(0);

    await page.getByRole('link', { name: 'Drive', exact: true }).click();
    await reports();
    const table = page.getByRole('table', { name: 'Reports list' });
    await expect(table.getByRole('cell', { name: 'Launch.txt', exact: true })).toBeVisible();
    await page.getByRole('region', { name: 'Reports', exact: true }).dispatchEvent('drop', { dataTransfer });
    await tray.getByRole('button', { name: 'Keep both', exact: true }).click();
    await expect(table.getByRole('cell', { name: 'Launch (1).txt', exact: true })).toBeVisible();
    await expect(tray.getByRole('listitem').filter({ hasText: 'Launch (1).txt' })).toHaveCount(0);
  });

  test('drops a folder tree on a folder row and retries a blocked branch', async ({ page, context, origin, dataDir }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    const source = join(dataDir, 'source', 'Project');
    const files = join(dataDir, 'storage', 'users', 'drive-smoke', 'Files');
    const destination = join(files, 'Reports', 'Project');
    await mkdir(join(source, 'Blocked', 'Deep'), { recursive: true });
    await mkdir(join(source, 'Empty'));
    await writeFile(join(source, 'Blocked', 'Deep', 'Report.txt'), 'after retry');
    await writeFile(join(source, 'Overview.txt'), 'dropped with the folder');
    await mkdir(destination);
    await writeFile(join(destination, 'Blocked'), 'existing file');
    await page.goto('/drive');
    await page.getByRole('table', { name: 'All files list' }).getByRole('link', { name: 'Files', exact: true }).click();
    const reports = page.getByRole('table', { name: 'Files list' }).getByRole('row').filter({
      has: page.getByRole('link', { name: 'Reports', exact: true }),
    });
    await reports.scrollIntoViewIfNeeded();
    const bounds = (await reports.boundingBox())!;
    // CDP gives Chromium a real local directory, including its empty child.
    const drag = await context.newCDPSession(page);
    try {
      const x = bounds.x + bounds.width / 2;
      const y = bounds.y + bounds.height / 2;
      const data = { items: [], files: [source], dragOperationsMask: 1 };
      await drag.send('Input.dispatchDragEvent', { type: 'dragEnter', x, y, data });
      await drag.send('Input.dispatchDragEvent', { type: 'dragOver', x, y, data });
      await drag.send('Input.dispatchDragEvent', { type: 'drop', x, y, data });
    } finally {
      await drag.detach();
    }

    const tray = page.getByRole('complementary', { name: 'Activity and uploads' });
    const row = (path: string) => tray.getByRole('listitem').filter({ has: page.getByText(path, { exact: true }) });
    const blocked = row('Project/Blocked/Deep/Report.txt');
    await expect(blocked.getByText('Failed', { exact: true })).toBeVisible();
    await expect(blocked.getByText('Could not prepare Project/Blocked.', { exact: false })).toBeVisible();
    await expect(blocked.getByRole('button', { name: 'Retry Project/Blocked/Deep/Report.txt', exact: true })).toBeVisible();
    await expect(row('Project/Empty').getByText('Folder ready', { exact: true })).toBeVisible();
    await expect(row('Project/Overview.txt').getByText('Uploaded', { exact: true })).toBeVisible();
    expect(await readFile(join(destination, 'Blocked'), 'utf8')).toBe('existing file');
    expect(await readFile(join(destination, 'Overview.txt'), 'utf8')).toBe('dropped with the folder');
    expect(await readdir(join(destination, 'Empty'))).toEqual([]);
    expect(await readdir(files)).not.toContain('Project');

    const reportsHref = await reports.getByRole('link', { name: 'Reports', exact: true }).getAttribute('href');
    const parent = new URL(reportsHref!, origin).searchParams.get('folder')!;
    const listing = await page.request.get('/api/v1/drive/items', { params: { parent_id: parent } });
    await expect(listing).toBeOK();
    const { items } = await listing.json() as components['schemas']['Listing'];
    const project = items?.find((item) => item.name === 'Project');
    expect(project).toBeDefined();
    const trash = await page.request.post('/api/v1/drive/trash', {
      headers: { Origin: origin }, data: { item_ids: [project!.id] },
    });
    await expect(trash).toBeOK();
    const retry = blocked.getByRole('button', { name: 'Retry Project/Blocked/Deep/Report.txt', exact: true });
    await retry.click();
    await expect(blocked.getByText('Could not prepare Project/Blocked. Drive item not found', { exact: true })).toBeVisible();
    await retry.click();
    await expect(blocked).toHaveCount(0);
    await expect.poll(() => readFile(join(destination, 'Blocked', 'Deep', 'Report.txt'), 'utf8')).toBe('after retry');

    const transfer = await page.evaluateHandle(() => {
      const getEntry = DataTransferItem.prototype.webkitGetAsEntry;
      DataTransferItem.prototype.webkitGetAsEntry = function () {
        if (this.getAsFile()?.name !== 'Unreadable.txt') return getEntry.call(this);
        return {
          name: 'Unreadable.txt', isDirectory: false,
          file: (_success, failure) => failure?.(new DOMException('Cannot read fixture', 'NotReadableError')),
        } as FileSystemFileEntry;
      };
      const transfer = new DataTransfer();
      transfer.items.add(new File([], 'Unreadable.txt'));
      transfer.items.add(new File(['readable sibling'], 'Readable.txt'));
      return transfer;
    });
    await reports.dispatchEvent('drop', { dataTransfer: transfer });
    await expect(row('Unreadable.txt').getByText('Failed', { exact: true })).toBeVisible();
    await expect(row('Readable.txt').getByText('Uploaded', { exact: true })).toBeVisible();
  });

  test('selects a range and acts on it through the Drive context menu', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await page.goto('/drive');
    await page.getByRole('table', { name: 'All files list' }).getByRole('link', { name: 'Files', exact: true }).click();
    await page.getByRole('table', { name: 'Files list' }).getByRole('link', { name: 'Reports', exact: true }).click();
    const reports = page.getByRole('table', { name: 'Reports list' });
    const budget = reports.getByRole('link', { name: 'Budget [draft].txt', exact: true });
    const summary = reports.getByRole('link', { name: 'Summary.txt', exact: true });
    const rowOf = (name: string) => reports.getByRole('row').filter({ has: page.getByRole('link', { name, exact: true }) });
    const selectRow = (name: string) => rowOf(name).getByRole('cell').nth(1).click();
    await expect(reports.getByRole('checkbox')).toHaveCount(0);
    await selectRow('Budget [draft].txt');
    await summary.click({ modifiers: ['Shift'] });
    await expect(page.getByText('2 selected', { exact: true })).toBeVisible();
    await summary.click({ modifiers: ['ControlOrMeta'] });
    await expect(page.getByText('1 selected', { exact: true })).toBeVisible();
    await summary.click({ modifiers: ['ControlOrMeta'] });
    // Shift+right-click lets the browser's own context menu through without opening Outpost's menu or changing selection.
    await summary.click({ button: 'right', modifiers: ['Shift'] });
    const menu = page.getByRole('menu', { name: 'Drive item actions' });
    await expect(menu).toHaveCount(0);
    await expect(page.getByText('2 selected', { exact: true })).toBeVisible();
    expect(await summary.evaluate((el) => el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, shiftKey: true })))).toBe(true);

    await summary.click({ button: 'right' });
    await expect(menu.getByRole('menuitem', { name: 'Move to Trash' })).toBeEnabled();
    await expect(menu.getByRole('menuitem', { name: 'Rename' })).toBeDisabled();
    const download = page.waitForEvent('download');
    await menu.getByRole('menuitem', { name: 'Download ZIP' }).click();
    const zip = await readFile(await (await download).path());
    expect(zip.includes('Budget [draft].txt')).toBe(true);
    expect(zip.includes('Summary.txt')).toBe(true);

    await selectRow('Budget [draft].txt');
    // Shift+right-click on an unselected row also keeps selection untouched and leaves the native menu unblocked.
    await summary.click({ button: 'right', modifiers: ['Shift'] });
    await expect(menu).toHaveCount(0);
    await expect(rowOf('Budget [draft].txt')).toHaveAttribute('data-selected', 'true');
    await expect(rowOf('Summary.txt')).not.toHaveAttribute('data-selected');

    await summary.click({ button: 'right' });
    await expect(menu.getByRole('menuitem', { name: 'Star', exact: true })).toBeEnabled();
    await expect(menu.getByRole('menuitem', { name: 'Rename' })).toBeEnabled();
    await expect(menu.getByRole('menuitem', { name: 'Copy to…' })).toBeEnabled();
    await expect(menu.getByRole('menuitem', { name: 'Share' })).toBeEnabled();
    await page.keyboard.press('Escape');
    await expect(summary).toBeFocused();
    await expect(rowOf('Summary.txt')).toHaveAttribute('data-selected', 'true');
    await expect(rowOf('Budget [draft].txt')).not.toHaveAttribute('data-selected');

    // Right-clicking inside an inline text input keeps the browser's native menu instead of opening Drive's menu.
    await summary.click({ button: 'right' });
    await menu.getByRole('menuitem', { name: 'Rename' }).click();
    const renameInput = reports.getByRole('textbox', { name: 'Rename Summary.txt', exact: true });
    await expect(renameInput).toBeFocused();
    await renameInput.click({ button: 'right' });
    await expect(menu).toHaveCount(0);
    await expect(renameInput).toBeVisible();
    expect(await renameInput.evaluate((el) => el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })))).toBe(true);
    await page.keyboard.press('Escape');
    await expect(summary).toBeFocused();

    await summary.press('Enter');
    await expect(page.getByTestId('drive-lightbox').getByRole('heading', { name: 'Summary.txt', exact: true })).toBeVisible();
    await page.keyboard.press('Escape');

    await page.getByTestId('nav-drive').click();
    const notes = page.getByRole('table', { name: 'All files list' }).getByRole('link', { name: 'Notes', exact: true });
    await notes.click({ button: 'right' });
    await expect(menu.getByRole('menuitem', { name: 'Share' })).toBeEnabled();
    await expect(menu.getByRole('menuitem', { name: 'Rename' })).toBeDisabled();
    await expect(menu.getByRole('menuitem', { name: 'Move to…' })).toBeDisabled();
    await expect(menu.getByRole('menuitem', { name: 'Move to Trash' })).toBeDisabled();
  });

  test('opens names on one click, selects beside them and keeps a row menu', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/drive');
    const root = page.getByRole('table', { name: 'All files list' });
    const filesLink = root.getByRole('link', { name: 'Files', exact: true });
    // Names are real links, so they can open in a new tab.
    await expect(filesLink).toHaveAttribute('href', /\/drive\?folder=/);
    await filesLink.click();
    const files = page.getByRole('table', { name: 'Files list', exact: true });
    await files.getByRole('link', { name: 'Reports', exact: true }).click();
    const reports = page.getByRole('table', { name: 'Reports list' });
    const summary = reports.getByRole('link', { name: 'Summary.txt', exact: true });
    await expect(summary).toHaveAttribute('href', /preview=/);
    const summaryRow = reports.getByRole('row').filter({ has: page.getByRole('link', { name: 'Summary.txt', exact: true }) });
    const lightbox = page.getByTestId('drive-lightbox');

    // Ctrl-click on a name selects instead of opening.
    await summary.click({ modifiers: ['ControlOrMeta'] });
    await expect(page.getByText('1 selected', { exact: true })).toBeVisible();
    await expect(lightbox).toHaveCount(0);
    await summary.click({ modifiers: ['ControlOrMeta'] });
    await expect(page.getByText('1 selected', { exact: true })).toHaveCount(0);

    // A click on the row selects; a double-click on the row opens.
    await summaryRow.getByRole('cell').nth(1).click();
    await expect(summaryRow).toHaveAttribute('data-selected', 'true');
    await expect(lightbox).toHaveCount(0);
    await summaryRow.getByRole('cell').nth(1).dblclick();
    await expect(lightbox.getByRole('heading', { name: 'Summary.txt', exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(lightbox).toHaveCount(0);

    // One click on a file name opens its preview.
    await summary.click();
    await expect(lightbox.getByRole('heading', { name: 'Summary.txt', exact: true })).toBeVisible();
    await page.keyboard.press('Escape');

    // The row's ⋯ holds the same actions, with Move to Trash last behind a divider.
    const budgetRow = reports.getByRole('row').filter({ has: page.getByRole('link', { name: 'Budget [draft].txt', exact: true }) });
    const more = reports.getByRole('button', { name: 'Actions for Budget [draft].txt' });
    await more.click();
    const menu = page.getByRole('menu', { name: 'Actions for Budget [draft].txt' });
    const trash = menu.getByRole('menuitem', { name: 'Move to Trash' });
    await expect(trash).toBeEnabled();
    await expect(trash).toHaveClass(/drive-menu-danger/);
    expect(await trash.evaluate((node) => node.previousElementSibling?.getAttribute('role'))).toBe('separator');
    expect(await trash.evaluate((node) => node.nextElementSibling)).toBeNull();
    await expect(budgetRow).toHaveAttribute('data-selected', 'true');
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Clear selection' }).click();

    // Grid cards have no checkboxes and show their star and ⋯ over the thumbnail on hover.
    await page.getByRole('button', { name: 'View', exact: true }).click();
    await page.getByRole('group', { name: 'This folder', exact: true }).getByRole('menuitemradio', { name: 'Grid', exact: true }).click();
    const grid = page.getByRole('list', { name: 'Reports grid' });
    await expect(grid.getByRole('checkbox')).toHaveCount(0);
    const card = grid.getByRole('listitem').filter({ hasText: 'Summary.txt' });
    await page.mouse.move(0, 0);
    const actions = card.locator('.drive-card-actions');
    await expect(actions).toHaveCSS('opacity', '0');
    await card.hover();
    await expect(actions).toHaveCSS('opacity', '1');
    await expect(card.getByRole('button', { name: 'Actions for Summary.txt' })).toBeVisible();
  });

  test('browses, previews and returns to the row with only the keyboard', async ({ page, context, origin, dataDir }) => {
    await writeFile(join(dataDir, 'storage', 'users', 'drive-smoke', 'Files', 'Reports', 'tool.go'), 'package main\n\nfunc main() {}\n');
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    // The Instance indexes a file written straight to disk a moment after it lands. Wait for
    // that, so the folder opens with the file already in it.
    await expect.poll(async () => {
      const recent = await context.request.get(origin + '/api/v1/drive/items', { params: { view: 'recent' } });
      return recent.ok() ? ((await recent.json()) as { items: { name: string }[] }).items.map(({ name }) => name) : [];
    }).toContain('tool.go');
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/drive');
    // Opening a folder from the keyboard moves focus to its title, which keeps a visible ring.
    await page.getByRole('table', { name: 'All files list' }).getByRole('link', { name: 'Files', exact: true }).focus();
    await page.keyboard.press('Enter');
    const filesTitle = page.getByRole('heading', { name: 'Files', level: 2, exact: true });
    await expect(filesTitle).toBeFocused();
    expect(await filesTitle.evaluate((heading) => getComputedStyle(heading).outlineStyle)).not.toBe('none');
    await page.getByRole('table', { name: 'Files list' }).getByRole('link', { name: 'Reports', exact: true }).click();
    const reports = page.getByRole('table', { name: 'Reports list' });
    const name = (file: string) => reports.getByRole('link', { name: file, exact: true });
    const row = (file: string) => reports.getByRole('row').filter({ has: page.getByRole('link', { name: file, exact: true }) });
    const count = page.getByText(/^\d+ selected$/);
    await expect(name('tool.go')).toBeVisible();

    // Arrows move and select, Shift extends, x toggles, Ctrl+A takes everything.
    await name('Budget [draft].txt').focus();
    await page.keyboard.press('ArrowDown');
    await expect(name('Summary.txt')).toBeFocused();
    await expect(row('Summary.txt')).toHaveAttribute('data-selected', 'true');
    await expect(count).toHaveText('1 selected');
    await page.keyboard.press('Shift+ArrowDown');
    await expect(name('tool.go')).toBeFocused();
    await expect(count).toHaveText('2 selected');
    await page.keyboard.press('x');
    await expect(row('tool.go')).not.toHaveAttribute('data-selected');
    await expect(count).toHaveText('1 selected');
    await page.keyboard.press('x');
    await expect(row('tool.go')).toHaveAttribute('data-selected', 'true');
    await expect(count).toHaveText('2 selected');
    await page.keyboard.press('ArrowUp');
    await expect(name('Summary.txt')).toBeFocused();
    await expect(count).toHaveText('1 selected');
    await page.keyboard.press('ControlOrMeta+a');
    await expect(count).toHaveText('3 selected');
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('ArrowUp');
    await expect(name('Budget [draft].txt')).toBeFocused();
    await expect(count).toHaveText('1 selected');

    // Space previews in plain words: prose has no line numbers, code does.
    const lightbox = page.getByTestId('drive-lightbox');
    await page.keyboard.press('Space');
    await expect(lightbox.getByRole('heading', { level: 1, name: 'Budget [draft].txt', exact: true })).toBeVisible();
    await expect(lightbox.locator('.drive-code-line').first()).toBeVisible();
    await expect(lightbox.locator('.drive-code-gutter')).toHaveCount(0);
    await expect(lightbox.locator('.drive-lightbox-footer')).toContainText('Plain text');
    await expect(lightbox.getByRole('button', { name: 'Download', exact: true })).toBeVisible();
    await lightbox.getByRole('button', { name: 'Details', exact: true }).click();
    const details = lightbox.getByRole('complementary', { name: 'File details', exact: true });
    await expect(details.getByRole('heading', { name: 'Details', exact: true })).toBeVisible();
    await expect(details.getByText('Plain text', { exact: true })).toBeVisible();
    await details.getByRole('button', { name: 'Close details' }).click();
    await expect(lightbox).toBeVisible();
    await expect(lightbox.getByRole('button', { name: 'Details', exact: true })).toBeFocused();
    await page.keyboard.press('ArrowRight');
    await expect(lightbox.getByRole('heading', { level: 1, name: 'Summary.txt', exact: true })).toBeVisible();
    await page.keyboard.press('ArrowRight');
    await expect(lightbox.getByRole('heading', { level: 1, name: 'tool.go', exact: true })).toBeVisible();
    await expect(lightbox.locator('.drive-code-gutter')).toHaveCount(4);
    await expect(lightbox.locator('.drive-lightbox-footer')).toContainText('Code');

    // Closing returns focus to the row of the file shown last; Enter opens it again.
    await page.keyboard.press('Escape');
    await expect(lightbox).toHaveCount(0);
    await expect(name('tool.go')).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(lightbox.getByRole('heading', { level: 1, name: 'tool.go', exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(name('tool.go')).toBeFocused();

    // The shortcuts help lists the list keys.
    await page.keyboard.press('?');
    const guide = page.getByTestId('shortcut-guide');
    await expect(guide.getByText('Preview the focused file', { exact: true })).toBeVisible();
    await expect(guide.getByText('Move between files', { exact: true })).toBeVisible();
    await expect(guide.getByText('Select all', { exact: true })).toBeVisible();
  });

  test.describe('on a phone', () => {
    test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

    /** Rows wholly on screen and above the tab bar. */
    const rowsOnScreen = (page: Page, table: Locator) => table.evaluate((element) => {
      const tabs = document.querySelector('[aria-label="Workspace navigation"]')!.getBoundingClientRect().top;
      return [...element.querySelectorAll('tbody tr')].filter((row) => {
        const box = row.getBoundingClientRect();
        return box.top >= 0 && box.bottom <= tabs;
      }).length;
    });

    test('opens on the files, keeps views in a sheet and selects from the row menu or a long-press', async ({ page, context, origin, dataDir }) => {
      await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
      await page.goto('/drive');
      const root = page.getByRole('table', { name: 'All files list' });
      await expect(root).toBeVisible();
      // Enough to scroll the root, and a folder of files with one long name.
      const workspace = join(dataDir, 'storage', 'users', 'drive-smoke');
      for (let index = 1; index <= 16; index++) await mkdir(join(workspace, `Trip ${String(index).padStart(2, '0')}`));
      const reportsDir = join(workspace, 'Files', 'Reports');
      for (let index = 1; index <= 8; index++) await writeFile(join(reportsDir, `Report ${index}.txt`), 'report ' + index);
      const longName = 'Quarterly planning notes for the whole team and everyone else.txt';
      await writeFile(join(reportsDir, longName), 'long');
      await writeFile(join(reportsDir, 'Budget 2027.xlsx'), 'budget');
      await expect(root.getByRole('link', { name: 'Trip 16', exact: true })).toBeAttached();

      // Drive opens on the files: no sidebar, no page heading, at least six whole rows, nothing wider than the screen.
      await page.reload();
      await expect(root.getByRole('link', { name: 'Files', exact: true })).toBeVisible();
      await expect(page.getByRole('navigation', { name: 'Drive views' })).toHaveCount(0);
      await expect(page.getByRole('heading', { name: 'Drive', level: 1 })).toBeHidden();
      expect(await rowsOnScreen(page, root)).toBeGreaterThanOrEqual(6);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      // Folder rows carry the same second line as file rows: how many items, then the newest item's date.
      const rootRow = (name: string) => root.getByRole('row').filter({ has: page.getByRole('link', { name, exact: true }) });
      await expect(rootRow('Music').locator('.drive-row-meta')).toHaveText('Empty');
      await expect(rootRow('Videos').locator('.drive-row-meta')).toHaveText(/^1 item · (Today|Yesterday), /);
      const folderRowHeight = (await rootRow('Music').boundingBox())!.height;

      // Recent, Starred, Shared, Trash and Drive settings are in a sheet; choosing one closes it.
      await page.getByRole('button', { name: 'Drive views', exact: true }).tap();
      const views = page.getByTestId('drive-views');
      for (const name of ['All files', 'Recent', 'Starred', 'Shared', 'Trash', 'Drive settings']) {
        await expect(views.getByRole('link', { name, exact: true })).toBeVisible();
      }
      await views.getByRole('link', { name: 'Starred', exact: true }).tap();
      await expect(views).toBeHidden();
      await expect(page.getByRole('heading', { name: 'Starred', level: 2 })).toBeVisible();
      await page.getByTestId('nav-drive').tap();
      await expect(root).toBeVisible();

      // Going back restores the parent's scroll and focuses the folder just left.
      const videos = root.getByRole('link', { name: 'Videos', exact: true });
      await videos.scrollIntoViewIfNeeded();
      const scrolled = await page.evaluate(() => document.scrollingElement!.scrollTop);
      expect(scrolled).toBeGreaterThan(0);
      await videos.tap();
      await expect(page.getByRole('heading', { name: 'Videos', level: 2 })).toBeFocused();
      // The title takes focus for screen readers, but a tap leaves no ring on it and no underline on the row under the finger.
      expect(await page.getByRole('heading', { name: 'Videos', level: 2 }).evaluate((heading) => getComputedStyle(heading).outlineStyle)).toBe('none');
      const video = page.getByRole('list', { name: 'Videos grid' }).getByRole('link', { name: 'Video.txt', exact: true });
      await expect(video).toBeVisible();
      expect(await video.locator('.drive-name').evaluate((name) => getComputedStyle(name).textDecorationLine)).toBe('none');
      await page.getByRole('link', { name: 'Back to All files', exact: true }).tap();
      await expect(videos).toBeFocused();
      await expect.poll(() => page.evaluate(() => document.scrollingElement!.scrollTop)).toBe(scrolled);

      // A tap beside the name opens the row too; a folder has a back arrow to its parent.
      await page.evaluate(() => document.scrollingElement!.scrollTo(0, 0));
      const filesCell = root.getByRole('row').filter({ has: page.getByRole('link', { name: 'Files', exact: true }) }).locator('.drive-compact-cell');
      const cellBox = (await filesCell.boundingBox())!;
      await filesCell.tap({ position: { x: cellBox.width - 8, y: cellBox.height / 2 } });
      const files = page.getByRole('table', { name: 'Files list', exact: true });
      await expect(files).toBeVisible();
      await files.getByRole('link', { name: 'Reports', exact: true }).tap();
      const reports = page.getByRole('table', { name: 'Reports list', exact: true });
      await expect(reports.getByRole('link', { name: longName, exact: true })).toBeVisible();
      await expect(page.getByRole('link', { name: 'Back to Files', exact: true })).toBeVisible();
      expect(await rowsOnScreen(page, reports)).toBeGreaterThanOrEqual(6);
      // A long name stays on one line, cut short with an ellipsis, over its size and date.
      const longRow = reports.getByRole('row').filter({ has: page.getByRole('link', { name: longName, exact: true }) });
      const nameBox = (await longRow.getByRole('link').boundingBox())!;
      expect(nameBox.height).toBeLessThan(30);
      expect(nameBox.x + nameBox.width).toBeLessThanOrEqual(390);
      await expect(longRow).toContainText(/\d+ B · /);
      // It is cut in the middle, so the end of the name and its extension stay on screen.
      expect(await longRow.locator('.drive-name').evaluate((name) => {
        const head = name.querySelector('.drive-name-head')!;
        return { cut: head.scrollWidth > head.clientWidth, end: name.textContent!.slice(head.textContent!.length) };
      })).toEqual({ cut: true, end: ' else.txt' });
      // The space at the cut stays on screen, and a name that fits shows whole.
      const budgetRow = reports.getByRole('row').filter({ has: page.getByRole('link', { name: 'Budget 2027.xlsx', exact: true }) });
      // innerText puts a line break between the two parts (flex items); what shows is the rest.
      expect(await budgetRow.locator('.drive-name').evaluate((name) => (name as HTMLElement).innerText.replace('\n', ''))).toBe('Budget 2027.xlsx');
      expect(await longRow.locator('.drive-name-tail').evaluate((tail) => (tail as HTMLElement).innerText)).toBe(' else.txt');
      expect(Math.abs((await longRow.boundingBox())!.height - folderRowHeight)).toBeLessThanOrEqual(1);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

      // No row checkboxes exist; ⋯ holds the row's actions and closing it leaves nothing selected.
      await expect(reports.getByRole('checkbox')).toHaveCount(0);
      const summaryRow = reports.getByRole('row').filter({ has: page.getByRole('link', { name: 'Summary.txt', exact: true }) });
      const report1Row = reports.getByRole('row').filter({ has: page.getByRole('link', { name: 'Report 1.txt', exact: true }) });
      const report2Row = reports.getByRole('row').filter({ has: page.getByRole('link', { name: 'Report 2.txt', exact: true }) });
      await reports.getByRole('button', { name: 'Actions for Summary.txt' }).tap();
      const menu = page.getByRole('menu', { name: 'Actions for Summary.txt' });
      await expect(menu.getByRole('menuitem', { name: 'Move to Trash' })).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(menu).toBeHidden();
      await expect(page.getByRole('group', { name: 'Selection actions' })).toHaveCount(0);
      // Its Select starts touch multi-select mode with a visible "N selected · Done" bar; taps toggle rows.
      await reports.getByRole('button', { name: 'Actions for Summary.txt' }).tap();
      await menu.getByRole('menuitem', { name: 'Select', exact: true }).tap();
      await expect(page.getByText('1 selected', { exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Done', exact: true })).toBeVisible();
      await expect(summaryRow).toHaveAttribute('data-selected', 'true');
      await report1Row.locator('.drive-row-meta').tap();
      await expect(page.getByText('2 selected', { exact: true })).toBeVisible();
      await expect(report1Row).toHaveAttribute('data-selected', 'true');
      await page.getByRole('button', { name: 'Done', exact: true }).tap();
      await expect(summaryRow).not.toHaveAttribute('data-selected');
      await expect(page.getByRole('button', { name: 'Done', exact: true })).toHaveCount(0);

      // A press that drags vertically (scroll) cancels the long-press and selects nothing.
      const report2 = reports.getByRole('link', { name: 'Report 2.txt', exact: true });
      const box = (await report2.boundingBox())!;
      const cdp = await context.newCDPSession(page);
      const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: point.x, y: point.y - 40 }] });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await expect(page.getByRole('group', { name: 'Selection actions' })).toHaveCount(0);
      await expect(report2Row).not.toHaveAttribute('data-selected');

      // Wait for touch-fling scroll inertia from the vertical drag to settle before sampling Report 2's coordinates.
      await page.evaluate(
        () => new Promise<void>((resolve) => {
          let last = document.scrollingElement!.scrollTop;
          let stableFrames = 0;
          const step = () => {
            const now = document.scrollingElement!.scrollTop;
            if (Math.abs(now - last) < 0.5) {
              stableFrames += 1;
              if (stableFrames >= 3) {
                resolve();
                return;
              }
            } else {
              last = now;
              stableFrames = 0;
            }
            requestAnimationFrame(step);
          };
          requestAnimationFrame(step);
        }),
      );

      // A long-press enters multi-select mode without opening the item; tapping another row toggles it.
      const freshBox = (await report2.boundingBox())!;
      const freshPoint = { x: freshBox.x + freshBox.width / 2, y: freshBox.y + freshBox.height / 2 };
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [freshPoint] });
      await expect(page.getByText('1 selected', { exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Done', exact: true })).toBeVisible();
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await expect(report2Row).toHaveAttribute('data-selected', 'true');
      await expect(page.getByTestId('drive-lightbox')).toHaveCount(0);
      await report1Row.getByRole('link', { name: 'Report 1.txt', exact: true }).tap();
      await expect(page.getByText('2 selected', { exact: true })).toBeVisible();
      await expect(page.getByTestId('drive-lightbox')).toHaveCount(0);
      await page.getByRole('button', { name: 'Done', exact: true }).tap();
      await expect(report2Row).not.toHaveAttribute('data-selected');

      // A tap on a file's row previews it once multi-select mode ends.
      await summaryRow.locator('.drive-row-meta').tap();
      await expect(page.getByTestId('drive-lightbox').getByRole('heading', { name: 'Summary.txt', exact: true })).toBeVisible();
    });

    test('keeps search, New and the sort and view menu in the header', async ({ page, context, origin }) => {
      await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
      await page.goto('/drive');
      await page.getByRole('table', { name: 'All files list' }).getByRole('link', { name: 'Files', exact: true }).tap();
      const files = page.getByRole('table', { name: 'Files list', exact: true });
      await expect(files).toBeVisible();
      const search = page.getByTestId('header-search-input');
      await expect(search).toBeHidden();
      await searchIn(page, 'drive', 'Summary');
      const results = page.getByRole('table', { name: 'Drive search results' });
      await expect(results.getByRole('link', { name: 'Summary.txt', exact: true })).toBeVisible();
      // Results use the two-line rows: the name over the folder it is in.
      const hit = results.getByRole('row').filter({ has: page.getByRole('link', { name: 'Summary.txt', exact: true }) });
      await expect(hit.locator('.drive-row-meta')).toHaveText('All files › Files › Reports');
      await expect(hit.getByRole('link', { name: 'Go to folder All files › Files › Reports', exact: true })).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      await page.getByTestId('header-search-close').tap();
      await expect(search).toBeHidden();
      await expect(files).toBeVisible();

      await page.getByRole('button', { name: 'New', exact: true }).tap();
      for (const name of ['New folder', 'Upload files', 'Upload folder']) await expect(page.getByRole('menuitem', { name, exact: true })).toBeInViewport();
      const chooser = page.waitForEvent('filechooser');
      await page.getByRole('menuitem', { name: 'Upload files', exact: true }).tap();
      expect((await chooser).isMultiple()).toBe(true);

      // Phone rename and create folder open in a small sheet instead of inline in the row.
      await files.getByRole('link', { name: 'Reports', exact: true }).tap();
      const reports = page.getByRole('table', { name: 'Reports list' });
      await expect(reports).toBeVisible();
      await reports.getByRole('button', { name: 'Actions for Summary.txt', exact: true }).tap();
      await page.getByRole('menuitem', { name: 'Rename', exact: true }).tap();
      const sheet = page.getByTestId('drive-name');
      await expect(sheet.getByRole('heading', { name: 'Rename', exact: true })).toBeVisible();
      await expect(reports.getByRole('textbox')).toHaveCount(0);
      const nameInput = sheet.getByRole('textbox', { name: 'Name', exact: true });
      await expect(nameInput).toHaveValue('Summary');
      await nameInput.fill('Overview');
      await sheet.getByRole('button', { name: 'Rename', exact: true }).tap();
      await expect(sheet).toBeHidden();
      await expect(reports.getByRole('link', { name: 'Overview.txt', exact: true })).toBeVisible();
      await page.getByRole('button', { name: 'New', exact: true }).tap();
      await page.getByRole('menuitem', { name: 'New folder', exact: true }).tap();
      await expect(sheet.getByRole('heading', { name: 'New folder' })).toBeVisible();
      await sheet.getByRole('textbox', { name: 'Name', exact: true }).fill('Trips');
      await sheet.getByRole('button', { name: 'Create folder', exact: true }).tap();
      await expect(sheet).toBeHidden();
      await expect(reports.getByRole('link', { name: 'Trips', exact: true })).toBeVisible();

      await page.getByRole('button', { name: 'Folder options', exact: true }).tap();
      await page.getByRole('menuitemradio', { name: 'Grid', exact: true }).first().tap();
      await expect(page.getByRole('list', { name: 'Reports grid' })).toBeVisible();
      await page.getByRole('button', { name: 'Folder options', exact: true }).tap();
      await page.getByRole('menuitemradio', { name: 'Size', exact: true }).tap();
      await page.getByRole('button', { name: 'Folder options', exact: true }).tap();
      await expect(page.getByRole('menuitemradio', { name: 'Size', exact: true })).toBeChecked();
      await page.getByRole('menuitem', { name: 'Select all', exact: true }).tap();
      await expect(page.getByText(/^\d+ selected$/)).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    });

    test('renders flat list & details, bottom-sheet row menu & Move pickers that close on Back, and hairline shadowless grid tiles', async ({ page, context, origin }) => {
      await page.setViewportSize({ width: 390, height: 800 });
      await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
      await page.goto('/drive');
      await expect(page.locator('html')).toHaveAttribute('data-surface', 'phone');

      // Navigate into Files -> Reports so Back can be distinguished from leaving the folder.
      await page.getByRole('table', { name: 'All files list' }).getByRole('link', { name: 'Files', exact: true }).tap();
      const files = page.getByRole('table', { name: 'Files list', exact: true });
      await expect(files).toBeVisible();
      await files.getByRole('link', { name: 'Reports', exact: true }).tap();
      const reports = page.getByRole('table', { name: 'Reports list', exact: true });
      await expect(reports.getByRole('link', { name: 'Summary.txt', exact: true })).toBeVisible();

      const expectBottomSheet = async (locator: Locator) => {
        await expect(locator).toBeVisible();
        await expect(locator).toHaveAttribute('data-phone-form', 'sheet');
        await expect
          .poll(async () => {
            const box = await locator.boundingBox();
            if (!box) return null;
            return {
              x: Math.round(box.x),
              width: Math.round(box.width),
              bottom: Math.round(box.y + box.height),
            };
          })
          .toEqual({ x: 0, width: 390, bottom: 800 });
      };

      // Flat edge-to-edge list layout with 16px side gutter, >= 44px rows, and hairline dividers.
      const listGeometry = await page.evaluate(() => {
        const surface = document.querySelector<HTMLElement>('[data-pillar="drive"] .work-surface')!;
        const scroll = document.querySelector<HTMLElement>('.drive-table-scroll')!;
        const row = document.querySelector<HTMLElement>('.drive-table tbody tr')!;
        const cell = row.querySelector<HTMLElement>('.drive-compact-cell')!;
        const surfaceStyle = getComputedStyle(surface);
        const scrollStyle = getComputedStyle(scroll);
        const cellStyle = getComputedStyle(cell);
        return {
          surfaceLeft: Math.round(surface.getBoundingClientRect().left),
          surfaceWidth: Math.round(surface.getBoundingClientRect().width),
          surfaceRadius: surfaceStyle.borderTopLeftRadius,
          surfaceShadow: surfaceStyle.boxShadow,
          scrollLeft: Math.round(scroll.getBoundingClientRect().left),
          scrollWidth: Math.round(scroll.getBoundingClientRect().width),
          scrollRadius: scrollStyle.borderTopLeftRadius,
          scrollShadow: scrollStyle.boxShadow,
          rowHeight: Math.round(row.getBoundingClientRect().height),
          cellBorderBottom: cellStyle.borderBottomWidth,
        };
      });
      expect(listGeometry).toEqual({
        surfaceLeft: 0,
        surfaceWidth: 390,
        surfaceRadius: '0px',
        surfaceShadow: 'none',
        scrollLeft: 0,
        scrollWidth: 390,
        scrollRadius: '0px',
        scrollShadow: 'none',
        rowHeight: expect.any(Number),
        cellBorderBottom: '1px',
      });
      expect(listGeometry.rowHeight).toBeGreaterThanOrEqual(44);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

      // Row menu opens as a full-width bottom sheet and Back closes ONLY the menu.
      await reports.getByRole('button', { name: 'Actions for Summary.txt', exact: true }).tap();
      const rowMenu = page.getByRole('menu', { name: 'Actions for Summary.txt' });
      await expectBottomSheet(rowMenu);
      await expect(rowMenu.getByTestId('drive-row-menu-handle')).toBeVisible();
      await page.goBack();
      await expect(rowMenu).toHaveCount(0);
      await expect(reports).toBeVisible();
      await expect(page.getByRole('heading', { name: 'Reports', level: 2 })).toBeVisible();

      // Move to… from the row menu opens the Move picker as a full-width bottom sheet; Back closes ONLY the picker.
      await reports.getByRole('button', { name: 'Actions for Summary.txt', exact: true }).tap();
      await expectBottomSheet(rowMenu);
      await rowMenu.getByRole('menuitem', { name: 'Move to…', exact: true }).tap();
      const moveDialog = page.getByTestId('drive-destination');
      await expectBottomSheet(moveDialog);
      await expect(moveDialog.getByTestId('drive-destination-handle')).toBeVisible();
      await page.goBack();
      await expect(moveDialog).toHaveCount(0);
      await expect(reports).toBeVisible();
      await expect(page.getByRole('heading', { name: 'Reports', level: 2 })).toBeVisible();

      // Type-to-filter Move picker (`v`) also opens as a bottom sheet, filtering does not trap outside-tap dismiss, and Back closes it cleanly.
      await reports.getByRole('button', { name: 'Actions for Summary.txt', exact: true }).tap();
      await rowMenu.getByRole('menuitem', { name: 'Select', exact: true }).tap();
      await expect(page.getByText('1 selected', { exact: true })).toBeVisible();
      await page.keyboard.press('v');
      const filterPicker = page.getByTestId('drive-move-picker');
      await expectBottomSheet(filterPicker);
      await expect(filterPicker.getByTestId('drive-move-picker-handle')).toBeVisible();
      const filterInput = filterPicker.getByRole('combobox', { name: 'Filter folders' });
      await filterInput.fill('Files');
      await expect(filterInput).toHaveValue('Files');
      await page.mouse.click(195, 24);
      await expect(filterPicker).toHaveCount(0);
      await page.keyboard.press('v');
      await expectBottomSheet(filterPicker);
      await page.goBack();
      await expect(filterPicker).toHaveCount(0);
      await expect(reports).toBeVisible();
      await page.getByRole('button', { name: 'Done', exact: true }).tap();

      // Folder options menu opens as a bottom sheet and closes on Back; Details panel renders flat edge-to-edge.
      await page.getByRole('button', { name: 'Folder options', exact: true }).tap();
      const folderMenu = page.getByRole('menu', { name: 'Folder options' });
      await expectBottomSheet(folderMenu);
      await page.goBack();
      await expect(folderMenu).toHaveCount(0);
      await expect(reports).toBeVisible();

      await page.getByRole('button', { name: 'Folder options', exact: true }).tap();
      await folderMenu.getByRole('menuitem', { name: 'Details', exact: true }).tap();
      const details = page.getByRole('complementary', { name: 'Details' });
      await expect(details).toBeVisible();
      const detailsStyles = await details.evaluate((el) => {
        const cs = getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        return {
          left: Math.round(rect.left),
          width: Math.round(rect.width),
          radius: cs.borderTopLeftRadius,
          shadow: cs.boxShadow,
          borderTopWidth: cs.borderTopWidth,
          paddingLeft: cs.paddingLeft,
          paddingRight: cs.paddingRight,
        };
      });
      expect(detailsStyles).toEqual({
        left: 0,
        width: 390,
        radius: '0px',
        shadow: 'none',
        borderTopWidth: '1px',
        paddingLeft: '16px',
        paddingRight: '16px',
      });
      await details.getByRole('button', { name: 'Close Details', exact: true }).tap();
      await expect(details).toHaveCount(0);

      // Grid view tiles keep a 1px hairline border and no box shadow (#1002 exception).
      await page.getByRole('button', { name: 'Folder options', exact: true }).tap();
      await folderMenu.getByRole('menuitemradio', { name: 'Grid', exact: true }).first().tap();
      const grid = page.getByRole('list', { name: 'Reports grid' });
      await expect(grid).toBeVisible();
      const tileStyles = await grid.locator('.drive-card').first().evaluate((el) => {
        const cs = getComputedStyle(el);
        return {
          borderTopWidth: cs.borderTopWidth,
          borderRightWidth: cs.borderRightWidth,
          borderBottomWidth: cs.borderBottomWidth,
          borderLeftWidth: cs.borderLeftWidth,
          borderTopStyle: cs.borderTopStyle,
          boxShadow: cs.boxShadow,
        };
      });
      expect(tileStyles).toEqual({
        borderTopWidth: '1px',
        borderRightWidth: '1px',
        borderBottomWidth: '1px',
        borderLeftWidth: '1px',
        borderTopStyle: 'solid',
        boxShadow: 'none',
      });
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    });
  });

  test('titles the pane with its path, folds a deep path and leaves no placeholder cells', async ({ page, context, origin, dataDir }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    const files = join(dataDir, 'storage', 'users', 'drive-smoke', 'Files');
    await mkdir(join(files, 'Deep', 'A', 'B', 'C'), { recursive: true });
    await writeFile(join(files, 'Deep', 'A', 'B', 'C', 'Leaf.txt'), 'leaf');
    await page.goto('/drive');
    const sidebar = page.getByRole('navigation', { name: 'Drive views' });
    await expect(sidebar.getByRole('link', { name: 'All files', exact: true })).toHaveAttribute('aria-current', 'page');
    let parent = 'All files';
    for (const name of ['Files', 'Deep', 'A', 'B']) {
      await page.getByRole('table', { name: parent + ' list' }).getByRole('link', { name, exact: true }).press('Enter');
      parent = name;
    }
    const b = page.getByRole('table', { name: 'B list' });
    await b.getByRole('link', { name: 'C', exact: true }).press('Enter');
    const leaf = page.getByRole('table', { name: 'C list' }).getByRole('row').filter({ hasText: 'Leaf.txt' });
    await expect(leaf).toContainText('Today, ');
    // Inside a folder, All files stays marked as where you are.
    await expect(sidebar.getByRole('link', { name: 'All files', exact: true })).toHaveAttribute('aria-current', 'location');

    // The Pillar bar sits above the breadcrumbs, with the path's middle folded into a menu.
    const breadcrumbs = page.getByRole('navigation', { name: 'Drive breadcrumbs' });
    await expect(breadcrumbs.getByRole('link')).toHaveText(['All files', 'B', 'C']);
    await expect(breadcrumbs.getByRole('heading', { name: 'C', level: 2 })).toBeVisible();
    const trailBox = await breadcrumbs.boundingBox();
    const toolbarBox = await page.getByRole('group', { name: 'Drive controls' }).boundingBox();
    expect(toolbarBox!.y + toolbarBox!.height).toBeLessThanOrEqual(trailBox!.y);
    await breadcrumbs.getByRole('button', { name: 'Show 3 more folders in the path' }).click();
    await expect(page.getByRole('menuitem')).toHaveText(['Files', 'Deep', 'A']);
    await page.getByRole('menuitem', { name: 'Deep', exact: true }).click();
    await expect(page.getByRole('table', { name: 'Deep list' })).toBeVisible();
    await expect(breadcrumbs.getByRole('link')).toHaveText(['All files', 'Files', 'Deep']);

    // Folders show how many items they hold and when their newest item changed; nothing reads "—".
    await mkdir(join(files, 'Empty'));
    await breadcrumbs.getByRole('link', { name: 'Files', exact: true }).click();
    const list = page.getByRole('table', { name: 'Files list' });
    const row = (name: string) => list.getByRole('row').filter({ has: page.getByRole('link', { name, exact: true }) });
    await expect(row('Deep').getByRole('cell')).toContainText(['Deep', 'Folder', '1 item', '', '']);
    await expect(row('Reports').getByRole('cell')).toContainText(['Reports', 'Folder', '2 items', /^(Today|Yesterday), /, '']);
    await expect(row('Empty').getByRole('cell')).toContainText(['Empty', 'Folder', 'Empty', '', '']);
    await expect(list.getByRole('cell', { name: '—', exact: true })).toHaveCount(0);

    // Clicking Drive in Workspace navigation returns to All files root from folders and views.
    const driveNav = page.getByRole('navigation', { name: 'Workspace navigation' }).getByRole('link', { name: 'Drive', exact: true });
    await driveNav.click();
    await expect(page.getByRole('table', { name: 'All files list' })).toBeVisible();
    await sidebar.getByRole('link', { name: 'Starred' }).click();
    await driveNav.click();
    await expect(page.getByRole('table', { name: 'All files list' })).toBeVisible();
    await expect(breadcrumbs.getByRole('link')).toHaveText(['All files']);
    await expect(sidebar.getByRole('link', { name: 'All files', exact: true })).toHaveAttribute('aria-current', 'page');
  });

  test('shows external changes and rescans after storage becomes available', async ({ page, context, origin, dataDir }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await page.goto('/drive');
    // The sync status lives in Details; the list shows a message only when something is wrong.
    await expect(page.getByText('Watching for changes', { exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: 'Details', exact: true }).click();
    const sync = page.getByRole('region', { name: 'Storage sync' });
    await expect(sync.getByText('Watching for changes', { exact: true })).toBeVisible();
    await expect(sync.getByText(/Last checked/)).toBeVisible();
    const root = join(dataDir, 'storage', 'users', 'drive-smoke');
    const detached = join(dataDir, 'detached-drive');
    const table = page.getByRole('table', { name: 'All files list' });
    await writeFile(join(root, 'External.txt'), 'written directly to disk');
    await expect(table.getByRole('cell', { name: 'External.txt', exact: true })).toBeVisible();

    await rename(root, detached);
    await expect(sync.getByText('Polling for changes', { exact: true })).toBeVisible();
    const alert = page.locator('.drive-watch-alert');
    await expect(alert.getByText('Could not check all Drive storage.', { exact: true })).toBeVisible();
    await expect(table).toBeHidden();
    await writeFile(join(detached, 'After rescan.txt'), 'written during the interruption');
    await rename(detached, root);
    const rescan = alert.getByRole('button', { name: 'Rescan', exact: true });
    await rescan.focus();
    const request = page.waitForResponse((response) => response.url().endsWith('/api/v1/drive/rescan') && response.request().method() === 'POST');
    await page.keyboard.press('Space');
    expect((await request).status()).toBe(202);
    await expect(table.getByRole('cell', { name: 'After rescan.txt', exact: true })).toBeVisible();
    await expect(sync.getByText('Watching for changes', { exact: true })).toBeVisible();
    await expect(alert).toBeEmpty();
  });

  test('renames dotted files, folders, and extensionless files in Drive', async ({ page, context, origin, dataDir }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    const directory = join(dataDir, 'storage', 'users', 'drive-smoke', 'Files', 'Reports');
    await mkdir(join(directory, 'Project.v1'));
    for (const filename of ['report.final.PDF', 'README']) {
      await writeFile(join(directory, filename), 'Rename fixture');
    }
    // The fixtures reach the Reports list only after a Drive scan indexes
    // them, which can outlast an action timeout on a loaded machine.
    const fixtures = ['report.final.PDF', 'Project.v1', 'README'];
    const itemsURL = origin + '/api/v1/drive/items';
    const folderID = async (parent: string | undefined, name: string) => {
      const listing = await context.request.get(itemsURL, { params: parent ? { parent_id: parent } : {} });
      await expect(listing).toBeOK();
      const items = (await listing.json()).items as components['schemas']['Item'][];
      const folder = items.find((item) => item.name === name);
      expect(folder, 'Drive lists the ' + name + ' folder').toBeDefined();
      return folder!.id;
    };
    const reportsID = await folderID(await folderID(undefined, 'Files'), 'Reports');
    await post(context, origin, '/drive/rescan');
    await expect.poll(async () => {
      const listing = await context.request.get(itemsURL, { params: { parent_id: reportsID } });
      await expect(listing).toBeOK();
      return ((await listing.json()).items as components['schemas']['Item'][]).map(({ name }) => name);
    }, { message: 'Drive has indexed the rename fixtures', timeout: 20_000 }).toEqual(expect.arrayContaining(fixtures));

    await page.goto('/drive');
    await page.getByRole('table', { name: 'All files list' }).getByRole('link', { name: 'Files', exact: true }).click();
    await page.getByRole('table', { name: 'Files list' }).getByRole('link', { name: 'Reports', exact: true }).click();
    const reports = page.getByRole('table', { name: 'Reports list' });
    const rowOf = (name: string) => reports.getByRole('row').filter({ has: page.getByRole('link', { name, exact: true }) });
    await page.keyboard.press('ControlOrMeta+.');
    // Act only on the hidden-files listing, so its refetch can't redraw an open menu.
    await expect(reports.getByRole('cell', { name: '.hidden.txt', exact: true })).toBeVisible();
    for (const fixture of fixtures) await expect(rowOf(fixture)).toBeVisible();
    // The name is edited in its row, with the part before the extension
    // selected, so typing replaces it and keeps the extension.
    const selected = (field: Locator) => field.evaluate((input: HTMLInputElement) => input.value.slice(input.selectionStart!, input.selectionEnd!));
    for (const entry of [
      { original: 'report.final.PDF', editable: 'report.final', next: 'summary', saved: 'summary.PDF' },
      { original: 'Project.v1', editable: 'Project.v1', next: 'Project.v2', saved: 'Project.v2' },
      { original: 'README', editable: 'README', next: '.env', saved: '.env' },
    ]) {
      await rowOf(entry.original).getByRole('cell').nth(1).click();
      await (await driveMenuItem(page, 'More', 'Rename')).click();
      const name = reports.getByRole('textbox', { name: 'Rename ' + entry.original, exact: true });
      await expect(name).toBeFocused();
      await expect(name).toHaveValue(entry.original);
      expect(await selected(name)).toBe(entry.editable);
      await page.keyboard.type(entry.next);
      if (entry.saved.startsWith('.')) await expect(reports.getByText('This name starts with a dot and will be hidden in Drive.')).toBeVisible();
      await page.keyboard.press('Enter');
      await expect(name).toBeHidden();
      await expect(rowOf(entry.original)).toHaveCount(0);
      await expect(rowOf(entry.saved)).toBeVisible();
      await page.getByRole('button', { name: 'Clear selection', exact: true }).click();
    }
  });

  test('searches all of Drive from a folder, keeps the toolbar, and opens a result or its folder', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await page.goto('/drive');
    await page.getByRole('table', { name: 'All files list' }).getByRole('link', { name: 'Music', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Music', exact: true })).toBeVisible();
    const search = await searchIn(page, 'drive', 'Summary');

    // From inside Music, search still covers all of Drive, under its own title, with the toolbar in place.
    const results = page.getByRole('table', { name: 'Drive search results' });
    const hit = results.getByRole('rowheader', { name: 'Summary.txt' });
    await expect(hit).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Search results', exact: true })).toBeVisible();
    const controls = page.getByRole('group', { name: 'Drive controls' });
    for (const name of ['View', 'Details', 'More', 'Search filters']) await expect(controls.getByRole('button', { name, exact: true })).toBeVisible();
    for (const name of ['Upload', 'New']) await expect(page.getByRole('button', { name, exact: true })).toBeVisible();
    // View, Details, More and Search filters stay docked together.
    const moreBox = (await controls.getByRole('button', { name: 'More', exact: true }).boundingBox())!;
    const filtersBox = (await controls.getByRole('button', { name: 'Search filters', exact: true }).boundingBox())!;
    expect(filtersBox.x - (moreBox.x + moreBox.width)).toBeLessThanOrEqual(12);
    // The match is one highlight, even where the name's middle cut runs through it.
    const marks = await hit.locator('mark').evaluateAll((elements) => elements.map((mark) => mark.getBoundingClientRect()));
    expect(marks.length).toBeGreaterThan(0);
    for (let index = 1; index < marks.length; index++) expect(Math.abs(marks[index]!.left - marks[index - 1]!.right)).toBeLessThanOrEqual(0.5);
    await expect(hit.locator('mark')).toHaveText(marks.length === 1 ? ['Summary'] : ['Sum', 'mary']);
    // The Kind column says what the row says outside search.
    await expect(results.getByRole('columnheader', { name: 'Kind' })).toBeVisible();
    await expect(results.getByRole('row').filter({ has: page.getByRole('rowheader', { name: 'Summary.txt' }) }).getByRole('cell', { name: 'Plain text', exact: true })).toBeVisible();

    // One clear control (the browser's own × is hidden in CSS).
    await expect(page.getByRole('button', { name: 'Clear search' })).toHaveCount(1);

    // The filters button is labelled, and steps aside while a result is selected.
    const filters = controls.getByRole('button', { name: 'Search filters', exact: true });
    await expect(filters).toBeVisible();
    await results.getByRole('row').filter({ has: page.getByRole('rowheader', { name: 'Summary.txt' }) }).getByRole('cell').nth(1).click();
    await expect(filters).toBeHidden();
    await results.getByRole('link', { name: 'Summary.txt', exact: true }).click({ modifiers: ['ControlOrMeta'] });
    await expect(filters).toBeVisible();

    // The scope chip narrows to Music in one click, and back.
    const scope = page.getByRole('group', { name: 'Search in' });
    const everywhere = scope.getByRole('button', { name: 'All of Drive', exact: true });
    const music = scope.getByRole('button', { name: 'Music', exact: true });
    await expect(everywhere).toHaveAttribute('aria-pressed', 'true');
    // The chips are as tall as the sort control beside them.
    const sortHeight = (await page.getByRole('combobox', { name: 'Sort results' }).boundingBox())!.height;
    expect(Math.abs((await everywhere.boundingBox())!.height - sortHeight)).toBeLessThanOrEqual(1);
    await music.click();
    await expect(music).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByText('No matching items found.', { exact: true })).toBeVisible();
    await everywhere.click();
    await expect(hit).toBeVisible();

    // The name previews the file, and closing the preview returns to the same results.
    await results.getByRole('link', { name: 'Summary.txt', exact: true }).click();
    const lightbox = page.getByTestId('drive-lightbox');
    await expect(lightbox.getByRole('heading', { name: 'Summary.txt', exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(lightbox).toBeHidden();
    await expect(hit).toBeVisible();
    await expect(search).toHaveValue('Summary');

    // The path opens the file's folder with the file selected and focused.
    await expect(results.getByRole('link', { name: 'Go to folder All files › Files › Reports', exact: true })).toHaveText('All files › Files › Reports');
    await results.getByRole('link', { name: 'Go to folder All files › Files › Reports', exact: true }).click();
    const reports = page.getByRole('table', { name: 'Reports list' });
    await expect(reports).toBeVisible();
    await expect(reports.getByRole('row').filter({ has: page.getByRole('link', { name: 'Summary.txt', exact: true }) })).toHaveAttribute('data-selected', 'true');
    await expect(page.getByRole('group', { name: 'Selection actions' }).getByText('1 selected', { exact: true })).toBeVisible();
    await expect(reports.getByRole('link', { name: 'Summary.txt', exact: true })).toBeFocused();
    await expect(page).not.toHaveURL(/select=/);

    // Escape in the results clears the search and returns to the box.
    await page.getByRole('button', { name: 'Clear selection' }).click();
    await searchIn(page, 'drive', 'Budget');
    await expect(results.getByRole('rowheader', { name: 'Budget [draft].txt' })).toBeVisible();
    await page.getByRole('region', { name: 'Drive search results' }).focus();
    await page.keyboard.press('Escape');
    await expect(search).toHaveValue('');
    await expect(search).toBeFocused();
    await expect(reports).toBeVisible();
  });

  test('undoes a trash and a move from the toast and trashes with Delete only from the list', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/drive');
    await page.getByRole('table', { name: 'All files list' }).getByRole('link', { name: 'Files', exact: true }).click();
    await page.getByRole('table', { name: 'Files list' }).getByRole('link', { name: 'Reports', exact: true }).click();
    const reports = page.getByRole('table', { name: 'Reports list' });
    const summary = reports.getByRole('link', { name: 'Summary.txt', exact: true });
    const budget = reports.getByRole('link', { name: 'Budget [draft].txt', exact: true });
    const rowOf = (name: string) => reports.getByRole('row').filter({ has: page.getByRole('link', { name, exact: true }) });
    const selectRow = (name: string) => rowOf(name).getByRole('cell').nth(1).click();
    const toast = page.getByTestId('toast');
    const selection = page.getByRole('group', { name: 'Selection actions' });

    // Trash one file: the toast names it, the table stays put, and Undo brings it back.
    await selectRow('Summary.txt');
    const top = (await reports.boundingBox())!.y;
    await selection.getByRole('button', { name: 'Move to Trash', exact: true }).click();
    const trashed = toast.filter({ hasText: 'Moved "Summary.txt" to Trash' });
    await expect(trashed).toBeVisible();
    await expect(summary).toHaveCount(0);
    expect((await reports.boundingBox())!.y).toBe(top);
    await trashed.getByRole('button', { name: 'Undo' }).click();
    await expect(summary).toBeVisible();
    await expect(trashed).toHaveCount(0);
    await page.getByRole('navigation', { name: 'Drive views' }).getByRole('link', { name: 'Trash', exact: true }).click();
    await expect(page.getByText('Trash is empty.')).toBeVisible();
    await page.goBack();

    // Move two files: the toast names where they went, and Undo moves them back.
    await selectRow('Summary.txt');
    await budget.click({ modifiers: ['ControlOrMeta'] });
    await selection.getByRole('button', { name: 'Move to…', exact: true }).click();
    const picker = page.getByRole('dialog', { name: 'Move to folder' });
    await expect(picker.getByRole('heading', { name: 'Drive', exact: true })).toBeVisible();
    await picker.getByRole('button', { name: 'Music', exact: true }).click();
    await picker.getByRole('button', { name: 'Move here' }).click();
    const moved = toast.filter({ hasText: '2 items moved to Music' });
    await expect(moved).toBeVisible();
    await expect(summary).toHaveCount(0);
    await moved.getByRole('button', { name: 'Undo' }).click();
    await expect(summary).toBeVisible();
    await expect(budget).toBeVisible();

    // Delete in the search box or the rename field never trashes; in the list it does.
    await selectRow('Budget [draft].txt');
    const search = page.getByTestId('header-search-input');
    await search.click();
    await search.fill('xyz');
    await search.press('Home');
    await search.press('Delete');
    await expect(search).toHaveValue('yz');
    await search.press('Escape');
    await search.press('Escape');
    await expect(budget).toBeVisible();
    // A slow machine may have run the search, which starts a new selection.
    await selectRow('Budget [draft].txt');
    await expect(selection.getByText('1 selected', { exact: true })).toBeVisible();
    // The listing can still be settling after the search closes and redraw
    // the toolbar, which closes an open menu; open it again if so.
    await expect(async () => {
      const rename = page.getByRole('menuitem', { name: 'Rename', exact: true });
      if (!await rename.isVisible()) await page.getByRole('button', { name: 'More', exact: true }).click();
      await rename.click({ timeout: 1_000 });
    }).toPass();
    const renameField = reports.getByRole('textbox', { name: 'Rename Budget [draft].txt' });
    await renameField.press('Home');
    await renameField.press('Delete');
    await expect(renameField).toHaveValue('udget [draft].txt');
    await page.keyboard.press('Escape');
    await expect(budget).toBeFocused();
    // Delete on an unselected row or row control trashes nothing.
    await summary.focus();
    await page.keyboard.press('Delete');
    await expect(rowOf('Summary.txt')).not.toHaveAttribute('data-selected');
    await expect(budget).toBeVisible();
    await expect(toast).toHaveCount(0);
    await budget.focus();
    await page.keyboard.press('Delete');
    await expect(toast.filter({ hasText: 'Moved "Budget [draft].txt" to Trash' })).toBeVisible();
    await expect(budget).toHaveCount(0);
    // A newer trash replaces the toast, so Undo only ever reverses the newest change.
    await selectRow('Summary.txt');
    await selection.getByRole('button', { name: 'Move to Trash', exact: true }).click();
    await expect(toast.filter({ hasText: 'Moved "Summary.txt" to Trash' })).toBeVisible();
    await expect(toast).toHaveCount(1);
    // Z is the Undo shortcut for the newest toast.
    await page.keyboard.press('z');
    await expect(summary).toBeVisible();
    await expect(budget).toHaveCount(0);

    // In search, Delete on the Clear search button trashes nothing.
    await searchIn(page, 'drive', 'Summary');
    const results = page.getByRole('table', { name: 'Drive search results' });
    await results.getByRole('row').filter({ hasText: 'Summary.txt' }).getByRole('cell').nth(1).click();
    await expect(selection.getByText('1 selected', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Clear search' }).focus();
    await page.keyboard.press('Delete');
    await expect(results.getByRole('rowheader', { name: 'Summary.txt' })).toBeVisible();
    await expect(toast).toHaveCount(0);
  });

  test('trashes selected Drive items with Backspace only from list focus, ignores repeat holds, keeps Share Link warning, and no-ops in Trash and Shared', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/drive');
    await page.getByRole('table', { name: 'All files list' }).getByRole('link', { name: 'Files', exact: true }).click();
    await page.getByRole('table', { name: 'Files list' }).getByRole('link', { name: 'Reports', exact: true }).click();

    const reports = page.getByRole('table', { name: 'Reports list' });
    const summary = reports.getByRole('link', { name: 'Summary.txt', exact: true });
    const budget = reports.getByRole('link', { name: 'Budget [draft].txt', exact: true });
    const rowOf = (name: string) => reports.getByRole('row').filter({ has: page.getByRole('link', { name, exact: true }) });
    const selectRow = (name: string) => rowOf(name).getByRole('cell').nth(1).click();
    const toast = page.getByTestId('toast');
    const card = page.getByTestId('shortcut-guide');

    const trashRequests: string[] = [];
    page.on('request', (req) => {
      if (req.method() === 'POST' && /\/api\/v1\/drive\/trash(\/impact)?$/.test(new URL(req.url()).pathname)) {
        trashRequests.push(new URL(req.url()).pathname);
      }
    });

    // Repeated key-hold events (event.repeat) never trigger trash.
    await selectRow('Summary.txt');
    await expect(summary).toBeFocused();
    await summary.evaluate((el) => {
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', code: 'Backspace', repeat: true, bubbles: true, cancelable: true }));
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', code: 'Delete', repeat: true, bubbles: true, cancelable: true }));
    });

    // Backspace on an unselected row or row control trashes nothing.
    await budget.focus();
    await page.keyboard.press('Backspace');
    await rowOf('Summary.txt').getByRole('button', { name: 'Star Summary.txt', exact: true }).focus();
    await page.keyboard.press('Backspace');
    // Round-trip a positive shortcut so any stray async trash request would already have fired.
    await page.keyboard.press('?');
    await expect(card).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(card).toHaveCount(0);
    expect(trashRequests).toEqual([]);
    await expect(summary).toBeVisible();
    await expect(budget).toBeVisible();
    await expect(toast).toHaveCount(0);

    // Backspace on the selected row trashes it and Undo restores it.
    await summary.focus();
    await page.keyboard.press('Backspace');
    const trashed = toast.filter({ hasText: 'Moved "Summary.txt" to Trash' });
    await expect(trashed).toBeVisible();
    await expect(summary).toHaveCount(0);
    await trashed.getByRole('button', { name: 'Undo' }).click();
    await expect(summary).toBeVisible();
    await expect(trashed).toHaveCount(0);

    // Backspace on a shared file opens the Share Link impact confirmation dialog instead of silently trashing.
    await selectRow('Summary.txt');
    await page.getByRole('group', { name: 'Selection actions' }).getByRole('button', { name: 'Share', exact: true }).click();
    const shareDialog = page.getByTestId('drive-share-dialog');
    await expect(shareDialog).toBeVisible();
    await shareDialog.getByRole('button', { name: 'Create Share Link', exact: true }).click();
    await expect(shareDialog.getByTestId('share-link-row')).toHaveCount(1);
    await page.keyboard.press('Escape');
    await expect(shareDialog).toHaveCount(0);

    await selectRow('Summary.txt');
    await expect(summary).toBeFocused();
    await page.keyboard.press('Backspace');
    const warning = page.getByTestId('drive-trash-share-warning');
    await expect(warning).toBeVisible();
    await expect(warning).toContainText('Move to Trash and revoke Share Links?');
    await warning.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(warning).toHaveCount(0);
    await expect(summary).toBeVisible();

    // Trash Budget [draft].txt so Drive Trash has a real row to focus during the Trash-view no-op check.
    await selectRow('Budget [draft].txt');
    await expect(budget).toBeFocused();
    await page.keyboard.press('Backspace');
    const budgetTrashed = toast.filter({ hasText: 'Moved "Budget [draft].txt" to Trash' });
    await expect(budgetTrashed).toBeVisible();
    await budgetTrashed.getByRole('button', { name: 'Dismiss' }).click();
    await expect(toast).toHaveCount(0);
    trashRequests.length = 0;

    // Drive Shared view treats Delete and Backspace on a focused row control as no-ops.
    await page.getByRole('navigation', { name: 'Drive views' }).getByRole('link', { name: 'Shared', exact: true }).click();
    await expect(page.getByRole('heading', { level: 2, name: 'Shared', exact: true })).toBeVisible();
    const sharedList = page.getByRole('list', { name: 'Current Share Links' });
    const sharedCopy = sharedList.getByRole('button', { name: 'Copy link for Summary.txt', exact: true });
    await expect(sharedCopy).toBeVisible();
    await sharedCopy.focus();
    await expect(sharedCopy).toBeFocused();
    await page.keyboard.press('Delete');
    await page.keyboard.press('Backspace');
    await page.keyboard.press('?');
    await expect(card).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(card).toHaveCount(0);
    expect(trashRequests).toEqual([]);
    await expect(sharedCopy).toBeVisible();
    await expect(toast).toHaveCount(0);

    // Drive Trash view treats Delete and Backspace on a focused trashed row and scroll region as no-ops.
    await page.getByRole('navigation', { name: 'Drive views' }).getByRole('link', { name: 'Trash', exact: true }).click();
    await expect(page.getByRole('heading', { level: 2, name: 'Trash', exact: true })).toBeVisible();
    const trashTable = page.getByRole('table', { name: 'Trashed items' });
    const restoreBudget = trashTable.getByRole('row').filter({ hasText: 'Budget [draft].txt' }).getByRole('button', { name: 'Restore' });
    await expect(restoreBudget).toBeVisible();
    await page.getByRole('region', { name: 'Trashed items' }).focus();
    await page.keyboard.press('Delete');
    await page.keyboard.press('Backspace');
    await restoreBudget.focus();
    await expect(restoreBudget).toBeFocused();
    await page.keyboard.press('Delete');
    await page.keyboard.press('Backspace');
    await page.keyboard.press('?');
    await expect(card).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(card).toHaveCount(0);
    expect(trashRequests).toEqual([]);
    await expect(restoreBudget).toBeVisible();
    await expect(page.getByRole('alertdialog')).toHaveCount(0);
    await expect(toast).toHaveCount(0);
  });

  test('organizes a selection with the keyboard and a folder drop', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await page.goto('/drive');
    await expect(page.getByRole('table', { name: 'All files list' }).getByRole('link', { name: 'Files', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Upload', exact: true })).toBeEnabled();
    const create = page.getByRole('button', { name: 'New', exact: true });
    await create.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('menuitem', { name: 'Upload files', exact: true })).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowDown');
    await expect(page.getByRole('menuitem', { name: 'New folder', exact: true })).toBeFocused();
    await page.keyboard.press('Enter');
    // New folder is a draft row named in place; it exists only once saved.
    const name = page.getByRole('textbox', { name: 'New folder name', exact: true });
    await expect(name).toBeFocused();
    await name.fill('.Archive');
    await expect(page.getByText('This name starts with a dot and will be hidden in Drive.')).toBeVisible();
    await name.fill('Archive');
    await page.keyboard.press('Enter');
    await expect(name).toBeHidden();
    await expect(page.getByRole('table', { name: 'All files list' }).getByRole('link', { name: 'Archive', exact: true })).toBeFocused();

    const currentTable = (folder: string) => page.getByRole('table', { name: folder + ' list' });
    await currentTable('All files').getByRole('link', { name: 'Files', exact: true }).click();
    await currentTable('Files').getByRole('link', { name: 'Reports', exact: true }).click();
    const reports = currentTable('Reports');
    await expect(reports).toBeVisible();
    await (await driveMenuItem(page, 'New', 'New folder')).click();
    await expect(name).toBeFocused();
    await page.goBack();
    await expect(currentTable('Files')).toBeVisible();
    await page.goForward();
    await expect(reports).toBeVisible();
    await expect(name).toHaveCount(0);
    // Escape on a new folder leaves nothing behind.
    await (await driveMenuItem(page, 'New', 'New folder')).click();
    await name.fill('Never made');
    await page.keyboard.press('Escape');
    await expect(name).toHaveCount(0);
    await expect(reports.getByText('Never made')).toHaveCount(0);
    const draftLink = reports.getByRole('link', { name: 'Budget [draft].txt', exact: true });
    const draftRow = reports.getByRole('row').filter({ has: page.getByRole('link', { name: 'Budget [draft].txt', exact: true }) });
    await draftLink.focus();
    await page.keyboard.press('x');
    await expect(draftRow).toHaveAttribute('data-selected', 'true');
    // F2 renames the selected row in place; a clash keeps the editor open with the error under it.
    await page.keyboard.press('F2');
    const basename = reports.getByRole('textbox', { name: 'Rename Budget [draft].txt', exact: true });
    await expect(basename).toBeFocused();
    await page.keyboard.type('Summary');
    await expect(basename).toHaveValue('Summary.txt');
    await page.keyboard.press('Enter');
    await expect(reports.getByRole('alert')).toContainText('An item with this name already exists');
    await expect(basename).toHaveValue('Summary.txt');
    await expect(basename).toBeFocused();
    await basename.fill('Budget.txt');
    await page.keyboard.press('Enter');
    await expect(basename).toBeHidden();
    const budgetRow = reports.getByRole('row').filter({ has: page.getByRole('link', { name: 'Budget.txt', exact: true }) });
    await expect(budgetRow).toHaveAttribute('data-selected', 'true');
    await reports.getByRole('link', { name: 'Summary.txt', exact: true }).click({ modifiers: ['Shift'] });
    await expect(page.getByText('2 selected', { exact: true })).toBeVisible();

    const summaryCell = reports.getByRole('cell', { name: 'Summary.txt', exact: true });
    await summaryCell.click({ modifiers: ['ControlOrMeta'] });
    await expect(page.getByText('1 selected', { exact: true })).toBeVisible();
    await summaryCell.click({ modifiers: ['ControlOrMeta'] });
    await expect(page.getByText('2 selected', { exact: true })).toBeVisible();

    const copy = await driveMenuItem(page, 'More', 'Copy to…');
    await copy.focus();
    await page.keyboard.press('Enter');
    const picker = page.getByRole('dialog', { name: 'Copy to folder' });
    await expect(picker.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('button', { name: 'More', exact: true })).toBeFocused();
    await (await driveMenuItem(page, 'More', 'Copy to…')).click();
    // The dialog takes focus as it opens; a key pressed before that lands on Cancel.
    await expect(picker.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await picker.getByRole('button', { name: 'Archive', exact: true }).focus();
    await page.keyboard.press('Enter');
    const confirm = picker.getByRole('button', { name: 'Copy here' });
    await expect(confirm).toBeEnabled();
    await confirm.focus();
    await page.keyboard.press('Enter');
    await expect(picker).toBeHidden();

    const breadcrumbs = page.getByRole('navigation', { name: 'Drive breadcrumbs' });
    await breadcrumbs.getByRole('link', { name: 'All files', exact: true }).click();
    await currentTable('All files').getByRole('link', { name: 'Archive', exact: true }).click();
    const archive = currentTable('Archive');
    await expect(archive.getByRole('cell', { name: 'Budget.txt', exact: true })).toBeVisible();
    await expect(archive.getByRole('cell', { name: 'Summary.txt', exact: true })).toBeVisible();
    await archive.getByRole('cell', { name: 'Budget.txt', exact: true }).dragTo(breadcrumbs.getByRole('link', { name: 'All files', exact: true }));
    await expect(archive.getByRole('cell', { name: 'Budget.txt', exact: true })).toHaveCount(0);
    await breadcrumbs.getByRole('link', { name: 'All files', exact: true }).click();
    const root = currentTable('All files');
    // Drive copies on Alt or Control. On macOS, Control+click opens the
    // context menu instead of starting a drag, and Option (Alt) is the copy key.
    const copyKey = process.platform === 'darwin' ? 'Alt' : 'Control';
    await page.keyboard.down(copyKey);
    try {
      await root.getByRole('cell', { name: 'Budget.txt', exact: true }).dragTo(root.getByRole('link', { name: 'Music', exact: true }));
    } finally {
      await page.keyboard.up(copyKey);
    }
    await expect(page.getByText('Items copied.', { exact: true })).toBeVisible();
    await expect(root.getByRole('cell', { name: 'Budget.txt', exact: true })).toBeVisible();
    await root.getByRole('link', { name: 'Music', exact: true }).click();
    await expect(currentTable('Music').getByRole('cell', { name: 'Budget.txt', exact: true })).toBeVisible();
  });

  test('trashes a selection, safely restores a file, and confirms permanent deletion', async ({ page, context, origin, dataDir }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await page.goto('/drive');
    await page.getByRole('table', { name: 'All files list' }).getByRole('link', { name: 'Files', exact: true }).click();
    await page.getByRole('table', { name: 'Files list' }).getByRole('link', { name: 'Reports', exact: true }).click();
    const reports = page.getByRole('table', { name: 'Reports list' });
    const trash = page.getByRole('navigation', { name: 'Drive views' }).getByRole('link', { name: 'Trash', exact: true });

    await reports.getByRole('row').filter({ has: page.getByRole('link', { name: 'Budget [draft].txt', exact: true }) }).getByRole('cell').nth(1).click();
    await reports.getByRole('link', { name: 'Summary.txt', exact: true }).click({ modifiers: ['ControlOrMeta'] });
    await page.getByRole('group', { name: 'Selection actions' }).getByRole('button', { name: 'Move to Trash', exact: true }).click();
    await expect(page.getByTestId('toast').filter({ hasText: 'Moved 2 items to Trash' })).toBeVisible();
    await expect(reports.getByText('Budget [draft].txt', { exact: true })).toHaveCount(0);
    await expect(reports.getByText('Summary.txt', { exact: true })).toHaveCount(0);

    await trash.click();
    await expect(page.getByRole('heading', { name: 'Trash', exact: true })).toBeFocused();
    await page.reload();
    const listing = page.getByRole('table', { name: 'Trashed items' });
    const budget = listing.getByRole('row', { name: /Files\/Reports\/Budget/ });
    const summary = listing.getByRole('row', { name: /Files\/Reports\/Summary/ });
    await expect(budget.getByText('18 B', { exact: true })).toBeVisible();
    await expect(budget.getByText('30 days', { exact: true })).toBeVisible();
    await expect(summary).toBeVisible();

    await page.keyboard.press('/');
    const trashSearch = page.getByTestId('header-search-input');
    await expect(trashSearch).toBeFocused();
    await expect(page.getByTestId('header-search-scope')).toContainText('in:drive');
    await trashSearch.fill('bud');
    await trashSearch.press('Enter');
    const searchResults = page.getByRole('table', { name: 'Drive search results' });
    await expect(searchResults.getByRole('rowheader', { name: 'Budget [draft].txt' })).toBeVisible();
    await expect(trashSearch).toBeFocused();
    await page.keyboard.type('get');
    await expect(trashSearch).toHaveValue('budget');
    await page.keyboard.press('Escape');
    await expect(listing).toBeVisible();
    await expect(trashSearch).toBeFocused();
    await page.keyboard.press('Escape');

    const directory = join(dataDir, 'storage', 'users', 'drive-smoke', 'Files', 'Reports');
    await writeFile(join(directory, 'Budget [draft].txt'), 'newer bytes');
    await budget.getByRole('button', { name: 'Restore', exact: true }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Restored to Files/Reports/Budget [draft] (restored).txt.' })).toBeVisible();
    await page.getByRole('link', { name: 'Open containing folder' }).click();
    await expect(reports.getByText('Budget [draft] (restored).txt', { exact: true })).toBeVisible();
    expect(await readFile(join(directory, 'Budget [draft].txt'), 'utf8')).toBe('newer bytes');
    expect(await readFile(join(directory, 'Budget [draft] (restored).txt'), 'utf8')).toBe('Existing test file');

    await trash.click();
    await summary.getByRole('button', { name: 'Delete permanently', exact: true }).click();
    const deleteDialog = page.getByRole('dialog', { name: 'Delete permanently?' });
    await expect(deleteDialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(deleteDialog).toBeHidden();
    await expect(summary).toBeVisible();
    await summary.getByRole('button', { name: 'Delete permanently', exact: true }).click();
    await deleteDialog.getByRole('button', { name: 'Delete permanently', exact: true }).click();
    await expect(page.getByText('Trash is empty.')).toBeVisible();

    await page.goto('/drive');
    await page.getByRole('table', { name: 'All files list' }).getByRole('link', { name: 'Files', exact: true }).click();
    await page.getByRole('table', { name: 'Files list' }).getByRole('row').filter({ has: page.getByRole('link', { name: 'Reports', exact: true }) }).getByRole('cell').nth(1).click();
    await page.getByRole('group', { name: 'Selection actions' }).getByRole('button', { name: 'Move to Trash', exact: true }).click();
    await expect(page.getByTestId('toast').filter({ hasText: 'Moved "Reports" to Trash' })).toBeVisible();
    await trash.click();
    await expect(listing.getByRole('rowheader', { name: /Files\/Reports/ })).toHaveCount(1);
    await page.getByRole('button', { name: 'Empty Trash', exact: true }).click();
    const emptyDialog = page.getByRole('dialog', { name: 'Empty Trash?' });
    await expect(emptyDialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await emptyDialog.getByRole('button', { name: 'Empty Trash', exact: true }).click();
    await expect(page.getByText('Trash is empty.')).toBeVisible();
  });

  test('personalizes layouts and hidden files and inspects a starred selection', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await page.goto('/drive');
    const sidebar = page.getByRole('navigation', { name: 'Drive views' });
    const display = page.getByRole('button', { name: 'View', exact: true });
    const driveNav = page.getByTestId('nav-drive');
    const openFolder = async (name: string) => {
      await driveNav.click();
      if (name !== 'Drive') await page.getByRole('table', { name: 'All files list' }).getByRole('link', { name, exact: true }).click();
    };
    const layouts = (scope: string) => page.getByRole('group', { name: scope, exact: true });
    const chooseLayout = async (scope: string, name: string) => {
      await display.click();
      await layouts(scope).getByRole('menuitemradio', { name, exact: true }).click();
    };
    await openFolder('Photos');
    const photoGrid = page.getByRole('list', { name: 'Photos grid' });
    await photoGrid.getByRole('link', { name: 'Albums', exact: true }).click();
    await expect(page.getByRole('list', { name: 'Albums grid' })).toBeVisible();
    await openFolder('Videos');
    await expect(page.getByRole('list', { name: 'Videos grid' })).toBeVisible();
    await openFolder('Photos');
    await chooseLayout('This folder', 'List');
    await expect(page.getByRole('table', { name: 'Photos list' })).toBeVisible();

    await openFolder('Files');
    await page.getByRole('table', { name: 'Files list' }).getByRole('link', { name: 'Reports', exact: true }).click();
    const reports = page.getByRole('table', { name: 'Reports list' });
    await expect(reports.getByRole('cell', { name: 'Budget [draft].txt', exact: true })).toBeVisible();
    await expect(reports.getByRole('cell', { name: '.hidden.txt', exact: true })).toHaveCount(0);
    await page.keyboard.press('ControlOrMeta+.');
    await expect(reports.getByRole('cell', { name: '.hidden.txt', exact: true })).toBeVisible();
    await expect(reports.getByRole('cell', { name: '.DS_Store', exact: true })).toHaveCount(0);
    const hiddenFolder = reports.getByRole('link', { name: '.Project', exact: true });
    await expect(page.getByRole('button', { name: 'Upload', exact: true })).toBeVisible();
    const rejectedDrop = await page.evaluateHandle(() => {
      const transfer = new DataTransfer();
      transfer.items.add(new File(['hidden folder drop'], 'drop.txt'));
      return transfer;
    });
    await hiddenFolder.dispatchEvent('drop', { dataTransfer: rejectedDrop });
    await expect(page.getByRole('complementary', { name: 'Activity and uploads' })).toHaveCount(0);
    await (await openUserMenu(page)).getByRole('menuitem', { name: 'Activity & uploads' }).click();
    await expect(page.getByText('No upload activity.', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Activity & Uploads', exact: true }).click();
    await expect(page.getByRole('complementary', { name: 'Activity and uploads' })).toHaveCount(0);
    await hiddenFolder.click();
    await expect(page.getByRole('table', { name: '.Project list' }).getByRole('cell', { name: 'draft.txt', exact: true })).toBeVisible();
    await page.keyboard.press('ControlOrMeta+.');
    await expect(page.getByRole('heading', { name: 'Reports', exact: true })).toBeFocused();
    await expect(reports.getByRole('cell', { name: '.hidden.txt', exact: true })).toHaveCount(0);
    await page.keyboard.press('ControlOrMeta+.');
    await expect(reports.getByRole('cell', { name: '.hidden.txt', exact: true })).toBeVisible();
    await page.reload();
    await expect(reports.getByRole('cell', { name: '.hidden.txt', exact: true })).toBeVisible();
    await display.click();
    const hidden = page.getByRole('menuitemcheckbox', { name: 'Show hidden files' });
    await expect(hidden).toHaveAttribute('aria-checked', 'true');
    await hidden.click();
    await expect(reports.getByRole('cell', { name: '.hidden.txt', exact: true })).toHaveCount(0);

    const sizeHeader = reports.getByRole('columnheader', { name: 'Size' });
    await sizeHeader.getByRole('button').click();
    await expect(sizeHeader).toHaveAttribute('aria-sort', 'descending');
    await expect(reports.getByRole('row').nth(1)).toContainText('Summary.txt');
    await sizeHeader.getByRole('button').click();
    await expect(sizeHeader).toHaveAttribute('aria-sort', 'ascending');
    await expect(reports.getByRole('row').nth(1)).toContainText('Budget [draft].txt');
    await reports.getByRole('row').filter({ has: page.getByRole('link', { name: 'Budget [draft].txt', exact: true }) }).getByRole('cell').nth(1).click();
    const details = page.getByRole('complementary', { name: 'Details', exact: true });
    await expect(details).toHaveCount(0);
    await page.setViewportSize({ width: 850, height: 750 });
    await page.keyboard.press('i');
    await expect(details.getByRole('heading', { name: 'Details' })).toBeFocused();
    // Opened from the keyboard, the heading shows where focus went.
    expect(await details.getByRole('heading', { name: 'Details' }).evaluate((heading) => heading.matches(':focus-visible'))).toBe(true);
    await expect(details.getByRole('definition').filter({ hasText: /^Plain text$/ })).toBeVisible();
    await expect(details.getByText('All files › Files › Reports', { exact: true })).toBeVisible();
    await details.getByRole('button', { name: 'Close Details', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Details', exact: true })).toBeFocused();
    // Opened with the mouse, it takes focus without a focus ring.
    await page.getByRole('button', { name: 'Details', exact: true }).click();
    await expect(details.getByRole('heading', { name: 'Details' })).toBeFocused();
    expect(await details.getByRole('heading', { name: 'Details' }).evaluate((heading) => getComputedStyle(heading).outlineStyle)).toBe('none');
    await details.getByRole('button', { name: 'Close Details', exact: true }).click();
    await reports.getByRole('link', { name: 'Summary.txt', exact: true }).click({ modifiers: ['ControlOrMeta'] });
    await (await driveMenuItem(page, 'More', 'Star selection')).click();

    await sidebar.getByRole('link', { name: 'Starred', exact: true }).click();
    const starred = page.getByRole('table', { name: 'Starred list' });
    await expect(starred.getByRole('cell', { name: 'Budget [draft].txt', exact: true })).toBeVisible();
    const star = starred.getByRole('button', { name: 'Star Summary.txt', exact: true });
    await expect(star).toHaveAttribute('aria-pressed', 'true');
    await star.click();
    await expect(star).toHaveCount(0);
    await sidebar.getByRole('link', { name: 'Recent', exact: true }).click();
    const recent = page.getByRole('table', { name: 'Recent list' });
    await expect(recent.getByRole('cell', { name: 'Summary.txt', exact: true })).toBeVisible();
    await expect(recent.getByRole('cell', { name: 'Photo.txt', exact: true })).toBeVisible();

    await chooseLayout('Default for other folders', 'Grid');
    await openFolder('Drive');
    await expect(page.getByRole('list', { name: 'All files grid' })).toBeVisible();
    await page.getByRole('list', { name: 'All files grid' }).getByRole('link', { name: 'Photos', exact: true }).click();
    await page.reload();
    await expect(page.getByRole('table', { name: 'Photos list' })).toBeVisible();
    await chooseLayout('This folder', 'Default (Grid)');
    await expect(page.getByRole('list', { name: 'Photos grid' })).toBeVisible();
  });

  test('shows standard thumbnails in Drive Grid and image details', async ({ page, context, origin, dataDir }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    const cspViolations = trackCSPViolations(page);
    const photos = join(dataDir, 'storage', 'users', 'drive-smoke', 'Photos');
    await writeFile(join(photos, 'External Photo.bin'), Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAEElEQVR4nGMQb7sIQQxwFgBRgAiV5c0rZAAAAABJRU5ErkJggg==', 'base64',
    ));
    await writeFile(join(photos, 'Invalid.png'), 'This is text.');
    await post(context, origin, '/drive/rescan');

    await page.goto('/drive');
    await page.getByRole('table', { name: 'All files list' }).getByRole('link', { name: 'Photos', exact: true }).click();
    const grid = page.getByRole('list', { name: 'Photos grid' });
    const photo = grid.getByRole('link', { name: 'External Photo.bin', exact: true });
    await expect.poll(() => photo.locator('img').evaluateAll(
      (images) => (images[0] as HTMLImageElement | undefined)?.naturalWidth,
    )).toBe(3);
    await expect(grid.getByRole('link', { name: 'Invalid.png', exact: true }).locator('img')).toHaveCount(0);

    await expect(grid.getByRole('checkbox')).toHaveCount(0);
    await photo.click({ modifiers: ['ControlOrMeta'] });
    await page.getByRole('button', { name: 'Details', exact: true }).click();
    const details = page.getByRole('complementary', { name: 'Details' });
    await expect(details.getByText('3 × 2 px', { exact: true })).toBeVisible();
    await expect(details.getByText('image/png', { exact: true })).toBeVisible();
    await expect.poll(() => details.locator('img').evaluateAll(
      (images) => (images[0] as HTMLImageElement | undefined)?.naturalWidth,
    )).toBe(3);
    expect(cspViolations).toEqual([]);
  });

  test('previews images, source, tables, SVG safely, and fallback cards in the lightbox', async ({ page, context, origin, dataDir }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });

    const previewDir = join(dataDir, 'storage', 'users', 'drive-smoke', 'Files', 'Preview');
    await mkdir(previewDir, { recursive: true });

    const tinyPNG = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a50AAAAASUVORK5CYII=',
      'base64',
    );
    const unsafeSVG = '<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" width="32" height="24"><script>window.__svgExecuted = true;</script><rect width="32" height="24" fill="#2563eb"/></svg>';
    const unsafeHTML = '<!DOCTYPE html><html><body><script>window.__htmlExecuted = true;</script><h1>Raw HTML Preview</h1></body></html>';
    const csvLines = ['Name,Role'];
    for (let i = 1; i <= 1005; i += 1) {
      csvLines.push(`Member ${i},Role ${i}`);
    }

    await writeFile(join(previewDir, '01-photo.png'), tinyPNG);
    await writeFile(join(previewDir, '02-vector.svg'), unsafeSVG);
    await writeFile(join(previewDir, '03-page.html'), unsafeHTML);
    await writeFile(join(previewDir, '04-data.csv'), csvLines.join('\n') + '\n');
    await writeFile(join(previewDir, '05-binary.bin'), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]));
    await post(context, origin, '/drive/rescan');
    await expect.poll(async () => {
      const recent = await context.request.get(origin + '/api/v1/drive/items', { params: { view: 'recent' } });
      return recent.ok() ? ((await recent.json()) as { items: { name: string }[] }).items.map(({ name }) => name) : [];
    }).toEqual(expect.arrayContaining(['01-photo.png', '05-binary.bin']));

    await page.goto('/drive');
    await page.getByRole('table', { name: 'All files list' }).getByRole('link', { name: 'Files', exact: true }).click();
    await page.getByRole('table', { name: 'Files list' }).getByRole('link', { name: 'Preview', exact: true }).click();
    const table = page.getByRole('table', { name: 'Preview list' });

    const photoTrigger = table.getByRole('link', { name: '01-photo.png', exact: true });
    await photoTrigger.focus();
    await page.keyboard.press('Enter');

    const lightbox = page.getByTestId('drive-lightbox');
    await expect(lightbox).toBeVisible();
    await expect(lightbox.getByRole('heading', { level: 1, name: '01-photo.png', exact: true })).toBeVisible();
    await expect(lightbox.getByText('1 of 5', { exact: true })).toBeVisible();
    const photoImg = lightbox.getByRole('img', { name: '01-photo.png', exact: true });
    await expect.poll(() => photoImg.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(1);

    await page.keyboard.press('i');
    const metaAside = lightbox.getByRole('complementary', { name: 'File details', exact: true });
    await expect(metaAside.getByText('All files › Files › Preview', { exact: true })).toBeVisible();
    await expect(metaAside.getByText('1 × 1 px', { exact: true })).toBeVisible();
    await page.keyboard.press('i');
    await expect(metaAside).toHaveCount(0);

    await page.keyboard.press('ArrowRight');
    await expect(lightbox.getByRole('heading', { level: 1, name: '02-vector.svg', exact: true })).toBeVisible();
    const svgImg = lightbox.getByRole('img', { name: '02-vector.svg', exact: true });
    await expect.poll(() => svgImg.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(32);
    await expect(lightbox.locator('.drive-lightbox-stage svg')).toHaveCount(0);
    expect(await page.evaluate(() => Reflect.get(window, '__svgExecuted'))).toBeUndefined();
    const directSvg = await page.request.get((await svgImg.getAttribute('src'))!);
    expect(directSvg.headers()['content-disposition']).toContain('attachment');
    expect(directSvg.headers()['content-security-policy']).toBe("default-src 'none'; sandbox");

    await page.keyboard.press('ArrowRight');
    await expect(lightbox.getByRole('heading', { level: 1, name: '03-page.html', exact: true })).toBeVisible();
    await expect(lightbox.getByText('HTML source', { exact: true })).toBeVisible();
    await expect(lightbox.getByText('<h1>Raw HTML Preview</h1>')).toBeVisible();
    expect(await page.evaluate(() => Reflect.get(window, '__htmlExecuted'))).toBeUndefined();

    await page.keyboard.press('ArrowRight');
    await expect(lightbox.getByRole('heading', { level: 1, name: '04-data.csv', exact: true })).toBeVisible();
    await expect(lightbox.getByRole('status')).toContainText('1,000 rows');
    const csvTable = lightbox.getByRole('table', { name: '04-data.csv (CSV table)' });
    await expect(csvTable.getByRole('cell', { name: 'Member 1', exact: true })).toBeVisible();
    await lightbox.getByRole('button', { name: 'Raw', exact: true }).click();
    await expect(lightbox.getByRole('button', { name: 'Raw', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(lightbox.getByText('Member 1,Role 1')).toBeVisible();
    await lightbox.getByRole('button', { name: 'Table', exact: true }).click();
    await expect(csvTable).toBeVisible();

    const downloadPromise = page.waitForEvent('download');
    await lightbox.getByRole('button', { name: 'Download', exact: true }).first().click();
    expect((await downloadPromise).suggestedFilename()).toBe('04-data.csv');

    await page.keyboard.press('ArrowRight');
    await expect(lightbox.getByRole('heading', { level: 2, name: 'Preview unavailable for this file', exact: true })).toBeVisible();

    await page.keyboard.press('ArrowLeft');
    await expect(lightbox.getByRole('heading', { level: 1, name: '04-data.csv', exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(lightbox).toBeHidden();
    // Focus lands on the row of the file shown last, not the one first opened.
    await expect(table.getByRole('link', { name: '04-data.csv', exact: true })).toBeFocused();
  });

  test('uses a selective display preview and falls back for RAW files with no embedded JPEG', async ({ page, context, origin, dataDir }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    const root = join(dataDir, 'storage', 'users', 'drive-smoke', 'Files');
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAEElEQVR4nGMQb7sIQQxwFgBRgAiV5c0rZAAAAABJRU5ErkJggg==', 'base64');
    await writeFile(join(root, 'large.png'), Buffer.concat([png, Buffer.alloc(10_000_001)]));
    await writeFile(join(root, 'missing.dng'), Buffer.from([0x49, 0x49, 42, 0, 8, 0, 0, 0, 0, 0, 0, 0, 0, 0]));
    const itemsURL = origin + '/api/v1/drive/items';
    const rootListing = await context.request.get(itemsURL);
    await expect(rootListing).toBeOK();
    const rootItems = (await rootListing.json()).items as components['schemas']['Item'][];
    const folder = rootItems.find(({ name }) => name === 'Files')!;
    await post(context, origin, '/drive/rescan');
    await expect.poll(async () => {
      const listing = await context.request.get(itemsURL, { params: { parent_id: folder.id } });
      await expect(listing).toBeOK();
      const items = (await listing.json()).items as components['schemas']['Item'][];
      return items.map(({ name }) => name);
    }, { message: 'Drive has indexed the preview fixtures' }).toEqual(expect.arrayContaining(['large.png', 'missing.dng']));

    await page.goto('/drive');
    await page.getByRole('table', { name: 'All files list' }).getByRole('link', { name: 'Files', exact: true }).click();
    const files = page.getByRole('table', { name: 'Files list', exact: true });
    const lightbox = page.getByTestId('drive-lightbox');

    const large = files.getByRole('link', { name: 'large.png', exact: true });
    await expect(large).toBeVisible();
    const [preview] = await Promise.all([
      page.waitForResponse((res) => new URL(res.url()).pathname.endsWith('/preview') && res.status() === 200),
      large.click(),
    ]);
    expect(preview.headers()['content-type']).toBe('image/webp');
    expect(new URL(preview.url()).searchParams.get('version')).toBeTruthy();
    const photo = lightbox.getByRole('img', { name: 'large.png', exact: true });
    await expect(photo).toHaveAttribute('src', /^blob:/);
    await expect.poll(() => photo.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(3);
    await lightbox.getByRole('button', { name: 'Close preview' }).click();

    await files.getByRole('link', { name: 'missing.dng', exact: true }).click();
    await expect(lightbox.getByRole('heading', { name: 'Preview unavailable for this file' })).toBeVisible();
    const download = page.waitForEvent('download');
    await lightbox.getByRole('button', { name: 'Download', exact: true }).first().click();
    expect((await download).suggestedFilename()).toBe('missing.dng');
  });

  test('loads a PDF on demand, seeks native audio and video, and downloads unplayable media', async ({ page, context, origin, dataDir }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    const cspViolations = trackCSPViolations(page);
    const root = join(dataDir, 'storage', 'users', 'drive-smoke', 'Files');
    const pdf = previewPDF();
    await writeFile(join(root, 'pages.pdf'), pdf);
    for (const name of ['seek.mp3', 'seek.webm']) {
      await writeFile(join(root, name), await readFile(new URL(`../../testdata/previews/${name}`, import.meta.url)));
    }
    const videoBytes = await readFile(join(root, 'seek.webm'));
    await writeFile(join(root, 'replace.webm'), videoBytes);
    await writeFile(join(root, 'legacy.avi'), Buffer.from([82, 73, 70, 70, 4, 0, 0, 0, 65, 86, 73, 32]));

    const pdfAssets: string[] = [];
    page.on('request', (request) => {
      if (/\/assets\/pdf(?:\.|-|js)/.test(new URL(request.url()).pathname)) pdfAssets.push(request.url());
    });
    await page.goto('/drive');
    await page.getByRole('table', { name: 'All files list' }).getByRole('link', { name: 'Files', exact: true }).click();
    const files = page.getByRole('table', { name: 'Files list', exact: true });
    const lightbox = page.getByTestId('drive-lightbox');
    const openFile = (name: string) => files.getByRole('link', { name, exact: true }).click();
    const closePreview = () => lightbox.getByRole('button', { name: 'Close preview' }).click();
    expect(pdfAssets).toEqual([]);

    const pdfRangePromise = page.waitForResponse((response) =>
      response.url().includes('/content') && response.status() === 206 && response.headers()['content-type'] === 'application/pdf');
    await openFile('pages.pdf');
    const pdfRange = await pdfRangePromise;
    expect(pdfRange.request().headers()['if-match']).toBe(pdfRange.headers()['etag']);
    expect(Number(pdfRange.headers()['content-length'])).toBeLessThan(pdf.length);
    const lightboxBox = await lightbox.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      return { width: Math.round(rect.width), height: Math.round(rect.height), vw: window.innerWidth, vh: window.innerHeight };
    });
    expect(Math.abs(lightboxBox.width - lightboxBox.vw)).toBeLessThanOrEqual(1);
    expect(Math.abs(lightboxBox.height - lightboxBox.vh)).toBeLessThanOrEqual(1);
    await expect(lightbox.getByRole('button', { name: 'Next page' })).toHaveCount(0);
    await expect(lightbox.getByRole('button', { name: 'Previous page' })).toHaveCount(0);
    await expect(lightbox.getByTestId('preview-pdf-page-indicator')).toHaveText('Page 1 of 2');
    const pagePixel = (number: number) => lightbox.getByRole('img', { name: `PDF page ${number}`, exact: true })
      .evaluate((canvas: HTMLCanvasElement) => Array.from(canvas.getContext('2d')!.getImageData(4, 4, 1, 1).data));
    await expect.poll(() => pagePixel(1)).toEqual([0, 0, 255, 255]);
    await expect.poll(() => pagePixel(2)).toEqual([255, 0, 0, 255]);
    expect(pdfAssets.some((url) => url.includes('pdf.worker'))).toBe(true);
    expect(pdfAssets.some((url) => url.endsWith('/standard_fonts/FoxitSymbol.pfb'))).toBe(true);
    await closePreview();

    for (const [name, selector, contentType] of [
      ['seek.mp3', 'audio', 'audio/mpeg'],
      ['seek.webm', 'video', 'video/webm'],
    ] as const) {
      const rangePromise = page.waitForResponse((response) =>
        response.url().includes('/content') && response.status() === 206 && response.headers()['content-type'] === contentType);
      await openFile(name);
      const range = await rangePromise;
      expect(new URL(range.url()).searchParams.get('version')).toBe(range.headers()['etag']);
      const player = lightbox.locator(selector);
      await expect.poll(() => player.evaluate((el: HTMLMediaElement) => el.seekable.length)).toBe(1);
      expect(await player.evaluate(async (el: HTMLMediaElement) => {
        const sought = new Promise<void>((resolve) => el.addEventListener('seeked', () => resolve(), { once: true }));
        el.currentTime = 4;
        await sought;
        return el.currentTime;
      })).toBeCloseTo(4);
      if (selector === 'audio') {
        for (const label of ['Blue Tone', 'Outpost Test', 'Preview Samples']) {
          await expect(lightbox.getByText(label, { exact: true })).toBeVisible();
        }
        expect(await lightbox.getByRole('img', { name: 'Embedded cover art' }).evaluate((el: HTMLImageElement) => el.decode().then(() => el.naturalWidth))).toBe(32);
      }
      await closePreview();
    }

    // Replace a real file between metadata inspection and the player's first
    // read. This avoids dependence on how much Chromium has buffered. Hold
    // subsequent metadata refreshes (from Drive's item.changed watcher event
    // or video metadata polling) until Reload preview is clicked so the reload
    // card is exercised deterministically instead of racing auto-refresh.
    const metadataRoute = (url: URL) =>
      url.origin === origin && /\/api\/v1\/drive\/items\/[^/]+\/metadata$/.test(url.pathname);
    let metadataRequests = 0;
    let releaseMetadata!: () => void;
    const metadataReleased = new Promise<void>((resolve) => { releaseMetadata = resolve; });
    await page.route(metadataRoute, async (route) => {
      if (++metadataRequests > 1) {
        await metadataReleased;
        await route.continue().catch(() => {});
        return;
      }
      await route.continue();
    });
    try {
      await page.route((url) => url.origin === origin && url.pathname.endsWith('/content') && url.searchParams.has('version'), async (route) => {
        await writeFile(join(root, 'replace.webm'), Buffer.concat([videoBytes, Buffer.from([0])]));
        await route.continue();
      }, { times: 1 });
      await openFile('replace.webm');
      await expect(lightbox.getByRole('heading', { name: 'This file changed' })).toBeVisible();
      await lightbox.getByRole('button', { name: 'Reload preview' }).click();
    } finally {
      releaseMetadata();
      await page.unroute(metadataRoute);
    }
    await expect.poll(() => lightbox.locator('video').evaluate((el: HTMLVideoElement) => el.seekable.length)).toBe(1);
    await closePreview();

    await openFile('legacy.avi');
    await expect(lightbox.getByRole('heading', { name: 'Cannot play this file in the browser' })).toBeVisible();
    await expect(lightbox.getByText('video/x-msvideo', { exact: true }).first()).toBeVisible();
    const download = page.waitForEvent('download');
    await lightbox.getByRole('button', { name: 'Download', exact: true }).last().click();
    expect((await download).suggestedFilename()).toBe('legacy.avi');
    expect(cspViolations).toEqual([]);
  });

  test('renders full-screen continuous-scroll PDFs with TextLayer selection, all-page Ctrl+F search, and keyboard/wheel zoom for PDFs and images', async ({ page, context, origin, dataDir }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    const dir = join(dataDir, 'storage', 'users', 'drive-smoke', 'Files', 'PdfViewer');
    await mkdir(dir, { recursive: true });

    const pdf = searchableMultiPagePDF([
      'Page One: Outpost Continuous Scroll Alpha',
      { lines: ['Page Two: Outpost Middle budget', 'report Section Beta'] },
      'Page Three: Outpost Final Needle Gamma',
      { lines: ['Rotated Landscape Heading'], rotate: 90 },
    ]);
    const samplePNG = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAK0lEQVR4nGP8z8Dwn4EIwESMolGF1qA2Go1Go9FoNBqNRqPRaDQajUYjSgEA18ED/b6N8l0AAAAASUVORK5CYII=',
      'base64',
    );
    await writeFile(join(dir, '01-annual-review.pdf'), pdf);
    await writeFile(join(dir, '02-diagram.png'), samplePNG);
    await post(context, origin, '/drive/rescan');
    await expect.poll(async () => {
      const recent = await context.request.get(origin + '/api/v1/drive/items', { params: { view: 'recent' } });
      return recent.ok() ? ((await recent.json()) as { items: { name: string }[] }).items.map(({ name }) => name) : [];
    }).toEqual(expect.arrayContaining(['01-annual-review.pdf', '02-diagram.png']));

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/drive');
    await page.getByRole('table', { name: 'All files list' }).getByRole('link', { name: 'Files', exact: true }).click();
    await page.getByRole('table', { name: 'Files list' }).getByRole('link', { name: 'PdfViewer', exact: true }).click();
    const files = page.getByRole('table', { name: 'PdfViewer list', exact: true });

    await files.getByRole('link', { name: '01-annual-review.pdf', exact: true }).click();
    const lightbox = page.getByTestId('drive-lightbox');
    await expect(lightbox).toBeVisible();

    // Full-screen 100vw × 100dvh geometry, footer pinned at the bottom, and no heavy PDF chrome.
    const layout = await lightbox.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      const header = el.querySelector<HTMLElement>('.drive-lightbox-header')!.getBoundingClientRect();
      const body = el.querySelector<HTMLElement>('.drive-lightbox-body')!.getBoundingClientRect();
      const footer = el.querySelector<HTMLElement>('.drive-lightbox-footer')!.getBoundingClientRect();
      return {
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        vw: window.innerWidth,
        vh: window.innerHeight,
        headerBottom: Math.round(header.bottom),
        bodyTop: Math.round(body.top),
        bodyBottom: Math.round(body.bottom),
        footerTop: Math.round(footer.top),
        footerBottom: Math.round(footer.bottom),
      };
    });
    expect(Math.abs(layout.width - layout.vw)).toBeLessThanOrEqual(1);
    expect(Math.abs(layout.height - layout.vh)).toBeLessThanOrEqual(1);
    expect(layout.footerTop).toBeGreaterThanOrEqual(layout.bodyBottom - 1);
    expect(layout.footerBottom).toBeGreaterThanOrEqual(layout.vh - 2);
    expect(layout.bodyTop).toBeLessThan(layout.footerTop);
    await expect(lightbox.getByRole('button', { name: /Next page|Previous page|Rotate|Outline|Thumbnails/i })).toHaveCount(0);

    // Passive page indicator starts at Page 1 of 4 and TextLayer exposes selectable text.
    const indicator = lightbox.getByTestId('preview-pdf-page-indicator');
    await expect(indicator).toHaveText('Page 1 of 4');
    const textLayer1 = lightbox.getByTestId('pdf-text-layer-1');
    await expect(textLayer1).toContainText('Outpost Continuous Scroll Alpha');
    const selectedText = await textLayer1.evaluate((layer) => {
      const range = document.createRange();
      range.selectNodeContents(layer);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
      const text = sel?.toString() ?? '';
      sel?.removeAllRanges();
      return text;
    });
    expect(selectedText).toContain('Outpost Continuous Scroll Alpha');

    // Continuous vertical scroll updates passive Page X of N indicator.
    const scroller = lightbox.getByTestId('preview-pdf-scroller');
    await scroller.evaluate((el) => {
      const page2 = el.querySelector<HTMLElement>('[data-page-number="2"]');
      page2?.scrollIntoView({ block: 'start' });
    });
    await expect(indicator).toHaveText('Page 2 of 4');

    // Rotated (/Rotate 90) page aligns TextLayer span into the right side of the landscape page (rotated top).
    await scroller.evaluate((el) => {
      const page4 = el.querySelector<HTMLElement>('[data-page-number="4"]');
      page4?.scrollIntoView({ block: 'start' });
    });
    await expect(indicator).toHaveText('Page 4 of 4');
    const textLayer4 = lightbox.getByTestId('pdf-text-layer-4');
    await expect(textLayer4).toHaveAttribute('data-main-rotation', '90');
    await expect(textLayer4).toContainText('Rotated Landscape Heading');
    const rotatedSpanX = await textLayer4.evaluate((layer) => {
      const slotRect = layer.closest<HTMLElement>('[data-page-number="4"]')!.getBoundingClientRect();
      const span = Array.from(layer.querySelectorAll('span')).find((s) => s.textContent?.includes('Rotated Landscape Heading'));
      if (!span) return -1;
      return (span.getBoundingClientRect().left - slotRect.left) / slotRect.width;
    });
    // In a /Rotate 90 page, PDF y=700 (near top of unrotated portrait) lands on the right half (>0.65 width).
    expect(rotatedSpanX).toBeGreaterThan(0.65);

    await scroller.evaluate((el) => { el.scrollTop = 0; });
    await expect(indicator).toHaveText('Page 1 of 4');

    // In-viewer Ctrl+F searches across ALL 4 pages (even offscreen page 3), steps, scrolls, and highlights.
    await page.keyboard.press('Control+f');
    const findBar = lightbox.getByTestId('preview-pdf-find-bar');
    await expect(findBar).toBeVisible();
    const findInput = findBar.getByRole('searchbox', { name: 'Find in PDF' });
    await expect(findInput).toBeFocused();
    await findInput.fill('Outpost');
    const count = findBar.getByTestId('preview-pdf-find-count');
    await expect(count).toHaveText('1 of 3');

    // Zooming while scrolled away from an active match must keep the current page instead of snapping back to page 1.
    await scroller.evaluate((el) => {
      const page3 = el.querySelector<HTMLElement>('[data-page-number="3"]');
      page3?.scrollIntoView({ block: 'start' });
    });
    await expect(indicator).toHaveText('Page 3 of 4');
    await lightbox.getByRole('button', { name: 'Zoom in', exact: true }).click();
    await expect(lightbox.getByTestId('preview-zoom-level')).toHaveText('110%');
    await expect(indicator).toHaveText('Page 3 of 4');
    await lightbox.getByRole('button', { name: 'Fit', exact: true }).click();
    await expect(indicator).toHaveText('Page 3 of 4');

    // Phrase wrapped across a line break ("budget\nreport") is still found and highlighted.
    await findInput.fill('budget report');
    await expect(count).toHaveText('1 of 1');
    await expect(indicator).toHaveText('Page 2 of 4');
    await expect(lightbox.locator('[data-page-number="2"] mark.preview-pdf-match[data-active="true"]').first()).toBeVisible();

    // Multi-page match stepping forward and backward.
    await findInput.fill('Outpost');
    await expect(count).toHaveText('1 of 3');
    await page.keyboard.press('Enter');
    await expect(count).toHaveText('2 of 3');
    await expect(indicator).toHaveText('Page 2 of 4');
    await findBar.getByRole('button', { name: 'Next match', exact: true }).click();
    await expect(count).toHaveText('3 of 3');
    await expect(indicator).toHaveText('Page 3 of 4');
    const activeMark = lightbox.locator('[data-page-number="3"] mark.preview-pdf-match[data-active="true"]');
    await expect(activeMark).toBeVisible();
    await expect(activeMark).toHaveText('Outpost');

    await findBar.getByRole('button', { name: 'Previous match', exact: true }).click();
    await expect(count).toHaveText('2 of 3');
    await expect(indicator).toHaveText('Page 2 of 4');

    // First Escape closes only the Find bar; previewer stays open and keeps keyboard nav working.
    await page.keyboard.press('Escape');
    await expect(findBar).toHaveCount(0);
    await expect(lightbox).toBeVisible();

    // Document zoom via buttons, Ctrl+Plus/Minus/0, and Ctrl+wheel (including over header) preserves page position.
    const zoomReadout = lightbox.getByTestId('preview-zoom-level');
    const fitBtn = lightbox.getByRole('button', { name: 'Fit', exact: true });
    const page1Slot = lightbox.locator('[data-page-number="1"]');
    await expect(zoomReadout).toHaveText('100%');
    await expect(fitBtn).toHaveAttribute('aria-pressed', 'true');
    const basePdfWidth = (await page1Slot.boundingBox())!.width;

    await lightbox.getByRole('button', { name: 'Zoom in', exact: true }).click();
    await expect(zoomReadout).toHaveText('110%');
    await expect(fitBtn).toHaveAttribute('aria-pressed', 'false');
    await expect.poll(async () => (await page1Slot.boundingBox())!.width).toBeGreaterThan(basePdfWidth);
    // Zooming on page 2 keeps page 2 in view rather than dropping back to page 1.
    await expect(indicator).toHaveText('Page 2 of 4');

    await page.keyboard.press('Control+Equal');
    await expect(zoomReadout).toHaveText('125%');
    await page.keyboard.press('Control+Minus');
    await expect(zoomReadout).toHaveText('110%');

    // Ctrl + wheel over the header also zooms the PDF instead of the browser page.
    const headerWheelPrevented = await lightbox.locator('.drive-lightbox-header').evaluate((el) => {
      const ev = new WheelEvent('wheel', { deltaY: -120, ctrlKey: true, cancelable: true, bubbles: true });
      el.dispatchEvent(ev);
      return ev.defaultPrevented;
    });
    expect(headerWheelPrevented).toBe(true);
    await expect(zoomReadout).not.toHaveText('110%');

    await page.keyboard.press('Control+0');
    await expect(zoomReadout).toHaveText('100%');
    await expect(fitBtn).toHaveAttribute('aria-pressed', 'true');

    // Clicking the PDF and stepping to the next image preserves keyboard navigation both ways.
    await scroller.click();
    await page.keyboard.press('ArrowRight');
    await expect(lightbox.getByRole('heading', { level: 1, name: '02-diagram.png', exact: true })).toBeVisible();
    const img = lightbox.getByRole('img', { name: '02-diagram.png', exact: true });
    await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(32);
    const baseImgWidth = (await img.boundingBox())!.width;

    await page.keyboard.press('Control+Equal');
    await expect(zoomReadout).toHaveText('110%');
    await lightbox.getByRole('button', { name: 'Zoom in', exact: true }).click();
    await expect(zoomReadout).toHaveText('125%');
    await expect.poll(async () => (await img.boundingBox())!.width).toBeGreaterThan(baseImgWidth);

    const imgWheelPrevented = await lightbox.locator('.drive-lightbox-stage').evaluate((el) => {
      const ev = new WheelEvent('wheel', { deltaY: -120, ctrlKey: true, cancelable: true, bubbles: true });
      el.dispatchEvent(ev);
      return ev.defaultPrevented;
    });
    expect(imgWheelPrevented).toBe(true);

    await fitBtn.click();
    await expect(zoomReadout).toHaveText('100%');
    await expect(fitBtn).toHaveAttribute('aria-pressed', 'true');

    // ArrowLeft immediately steps back to the PDF (focus was not lost to <body>).
    await page.keyboard.press('ArrowLeft');
    await expect(lightbox.getByRole('heading', { level: 1, name: '01-annual-review.pdf', exact: true })).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(lightbox).toBeHidden();
  });

  test('searches Drive with slash focus, filters, sorting, safe highlights, and editor guards', async ({ page, context, origin, dataDir }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    const root = join(dataDir, 'storage', 'users', 'drive-smoke');
    await writeFile(join(root, 'Files', 'Reports', 'Café Quarterly Report.pdf'), 'pdf bytes');
    await writeFile(join(root, 'Files', 'Reports', 'Quarterly Draft.txt'), 'draft bytes');
    await writeFile(join(root, 'Files', 'Reports', '<img src=x> Memo.txt'), 'Notes on <img src=x> citrusatlas.');
    await mkdir(join(root, '.git'), { recursive: true });
    await writeFile(join(root, '.git', 'Quarterly-internal.txt'), 'tool dir');

    await page.goto('/drive');
    const searchBox = page.getByTestId('header-search-input');
    await expect(searchBox).toBeVisible();
    await expect(searchBox).not.toBeFocused();

    // Press / outside any editor to focus Workspace Header search scoped to Drive.
    await page.keyboard.press('/');
    await expect(searchBox).toBeFocused();
    await expect(page.getByTestId('header-search-scope')).toContainText('in:drive');

    // Typing / inside the search input inserts "/" instead of stealing or resetting focus.
    await page.keyboard.type('Files/Reports');
    await expect(searchBox).toHaveValue('Files/Reports');
    await expect(searchBox).toBeFocused();
    await searchBox.press('Enter');
    await expect(page.getByRole('heading', { name: 'Search results', exact: true })).toBeVisible();

    // Verify / is also ignored inside an active contenteditable editor.
    await page.evaluate(() => {
      const editor = document.createElement('div');
      editor.setAttribute('contenteditable', 'true');
      editor.setAttribute('data-testid', 'active-editor-probe');
      editor.tabIndex = 0;
      document.body.append(editor);
      editor.focus();
    });
    const probe = page.getByTestId('active-editor-probe');
    await expect(probe).toBeFocused();
    await page.keyboard.type('a/b');
    await expect(probe).toBeFocused();
    await expect(probe).toHaveText('a/b');
    await expect(searchBox).not.toBeFocused();
    await page.evaluate(() => document.querySelector('[data-testid="active-editor-probe"]')?.remove());

    // Focus search via / again and run accent-insensitive + safe highlight search (refines live).
    await page.getByRole('heading', { name: 'Search results', exact: true }).focus();
    await page.keyboard.press('/');
    await expect(searchBox).toBeFocused();
    await searchBox.fill('cafe');
    const results = page.getByRole('table', { name: 'Drive search results' });
    await expect(results.getByRole('rowheader', { name: 'Café Quarterly Report.pdf' })).toBeVisible();
    await expect(results.locator('mark').first()).toHaveText('Café');

    // Verify HTML metacharacters render strictly as safe plain text with <mark> highlights.
    await searchBox.fill('memo');
    await expect(results.getByRole('rowheader', { name: '<img src=x> Memo.txt' })).toBeVisible();
    await expect(results.locator('img')).toHaveCount(0);
    await expect(results.locator('mark').first()).toHaveText('Memo');

    await searchBox.fill('citrusatlas');
    const bodyMatch = results.getByRole('row').filter({ has: page.getByRole('link', { name: '<img src=x> Memo.txt' }) });
    await expect(bodyMatch).toContainText('Notes on <img src=x> citrusatlas.');
    await expect(bodyMatch.locator('mark')).toHaveText('citrusatlas');
    await expect(bodyMatch.locator('img')).toHaveCount(0);

    // Exclusions + sorting + filter chips + dotfile/tool-dir rules.
    await searchBox.fill('quarterly -draft');
    await expect(results.getByRole('rowheader', { name: 'Café Quarterly Report.pdf' })).toBeVisible();
    await expect(results.getByRole('rowheader', { name: 'Quarterly Draft.txt' })).toHaveCount(0);
    await expect(results.getByRole('rowheader', { name: 'Quarterly-internal.txt' })).toHaveCount(0);

    await searchBox.fill('');
    await page.getByRole('button', { name: 'Search filters', exact: true }).click();
    await page.getByRole('menuitemcheckbox', { name: 'PDF', exact: true }).click();
    await expect(results.getByRole('rowheader', { name: 'Café Quarterly Report.pdf' })).toBeVisible();
    await page.getByRole('button', { name: 'Search filters', exact: true }).click();
    await page.getByRole('menuitemcheckbox', { name: 'PDF', exact: true }).click();

    // Dotfiles excluded by default, shown with Include hidden, while .git stays omitted.
    await searchIn(page, 'drive', 'hidden');
    await expect(page.getByText('No matching items found.', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Search filters', exact: true }).click();
    await page.getByRole('menuitemcheckbox', { name: 'Include hidden', exact: true }).click();
    await expect(results.getByRole('rowheader', { name: '.hidden.txt' })).toBeVisible();
    await searchBox.fill('Quarterly-internal');
    await expect(page.getByText('No matching items found.', { exact: true })).toBeVisible();

    // Sort results by Name and navigate via a search hit link.
    await page.getByRole('button', { name: 'Search filters', exact: true }).click();
    await page.getByRole('menuitemcheckbox', { name: 'Include hidden', exact: true }).click();
    await searchBox.fill('quarterly');
    await page.getByRole('combobox', { name: 'Sort results', exact: true }).selectOption('name');
    await expect(results.getByRole('row').nth(1)).toContainText('Café Quarterly Report.pdf');
    await results.getByRole('link', { name: 'Café Quarterly Report.pdf' }).click();
    await expect(page.getByTestId('drive-lightbox').getByRole('heading', { name: 'Café Quarterly Report.pdf', exact: true })).toBeVisible();
  });

  test('uses shared click, mod+click, Shift+click selection with full-width highlight and reset rules', async ({ page, context, origin, dataDir }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    const reportsDir = join(dataDir, 'storage', 'users', 'drive-smoke', 'Files', 'Reports');
    await writeFile(join(reportsDir, '01-alpha.txt'), 'alpha');
    await writeFile(join(reportsDir, '02-beta.txt'), 'beta');
    await writeFile(join(reportsDir, '03-gamma.txt'), 'gamma');
    await writeFile(join(reportsDir, '04-delta.txt'), 'delta');
    await post(context, origin, '/drive/rescan');
    await expect.poll(async () => {
      const recent = await context.request.get(origin + '/api/v1/drive/items', { params: { view: 'recent' } });
      return recent.ok() ? ((await recent.json()) as { items: { name: string }[] }).items.map(({ name }) => name) : [];
    }).toEqual(expect.arrayContaining(['01-alpha.txt', '02-beta.txt', '03-gamma.txt', '04-delta.txt']));

    // Force small pages in Reports and gate page 2 so auto-load while a row is selected is exercised deterministically.
    const rootListing = await context.request.get(origin + '/api/v1/drive/items');
    const filesID = ((await rootListing.json()).items as components['schemas']['Item'][]).find(({ name }) => name === 'Files')!.id;
    const filesListing = await context.request.get(origin + '/api/v1/drive/items', { params: { parent_id: filesID } });
    const reportsID = ((await filesListing.json()).items as components['schemas']['Item'][]).find(({ name }) => name === 'Reports')!.id;
    let releasePage2!: () => void;
    const page2Gate = new Promise<void>((resolve) => { releasePage2 = resolve; });
    await page.route((url) => url.pathname === '/api/v1/drive/items' && url.searchParams.get('parent_id') === reportsID && url.searchParams.get('folders_only') !== 'true', async (route) => {
      const url = new URL(route.request().url());
      url.searchParams.set('limit', '2');
      if (url.searchParams.has('cursor')) {
        await page2Gate;
      }
      await route.continue({ url: url.href });
    });

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/drive?folder=' + encodeURIComponent(reportsID));
    const reports = page.getByRole('table', { name: 'Reports list' });
    const rowOf = (name: string) => reports.getByRole('row').filter({ has: page.getByRole('link', { name, exact: true }) });
    const selection = page.getByRole('group', { name: 'Selection actions' });
    await expect(rowOf('01-alpha.txt')).toBeVisible();
    await expect(rowOf('02-beta.txt')).toBeVisible();
    await expect(reports.getByRole('checkbox')).toHaveCount(0);

    // Plain click selects one item, updates Details, and paints a full-width row highlight across every cell.
    await rowOf('01-alpha.txt').getByRole('cell').nth(1).click();
    await expect(rowOf('01-alpha.txt')).toHaveAttribute('data-selected', 'true');
    await expect(selection.getByText('1 selected', { exact: true })).toBeVisible();
    await page.keyboard.press('i');
    const details = page.getByRole('complementary', { name: 'Details', exact: true });
    await expect(details.getByText('01-alpha.txt', { exact: true })).toBeVisible();

    const highlight = await rowOf('01-alpha.txt').evaluate((row) => {
      const tableRect = row.closest('table')!.getBoundingClientRect();
      const cells = [...row.querySelectorAll('th, td')];
      const first = cells[0]!.getBoundingClientRect();
      const last = cells.at(-1)!.getBoundingClientRect();
      const backgrounds = cells.map((cell) => getComputedStyle(cell).backgroundColor);
      return {
        rowLeft: Math.round(first.left),
        rowRight: Math.round(last.right),
        tableLeft: Math.round(tableRect.left),
        tableRight: Math.round(tableRect.right),
        uniqueBackgrounds: [...new Set(backgrounds)],
      };
    });
    expect(Math.abs(highlight.rowLeft - highlight.tableLeft)).toBeLessThanOrEqual(1);
    expect(Math.abs(highlight.rowRight - highlight.tableRight)).toBeLessThanOrEqual(1);
    expect(highlight.uniqueBackgrounds).toHaveLength(1);
    expect(highlight.uniqueBackgrounds[0]).not.toBe('rgba(0, 0, 0, 0)');

    // Selection is kept when more items auto-load into the same list without a Load more button.
    await expect(page.getByRole('button', { name: 'Load more', exact: true })).toHaveCount(0);
    releasePage2();
    await expect(rowOf('04-delta.txt')).toBeVisible();
    await expect(rowOf('01-alpha.txt')).toHaveAttribute('data-selected', 'true');
    await expect(selection.getByText('1 selected', { exact: true })).toBeVisible();

    // Shift+click selects contiguous range and re-anchors from the original anchor.
    await reports.getByRole('link', { name: '04-delta.txt', exact: true }).click({ modifiers: ['Shift'] });
    await expect(selection.getByText('4 selected', { exact: true })).toBeVisible();
    for (const file of ['01-alpha.txt', '02-beta.txt', '03-gamma.txt', '04-delta.txt']) {
      await expect(rowOf(file)).toHaveAttribute('data-selected', 'true');
    }
    await reports.getByRole('link', { name: '03-gamma.txt', exact: true }).click({ modifiers: ['Shift'] });
    await expect(selection.getByText('3 selected', { exact: true })).toBeVisible();
    await expect(rowOf('04-delta.txt')).not.toHaveAttribute('data-selected');

    // Ctrl/Cmd+click removes and adds individual items without opening them.
    await reports.getByRole('link', { name: '02-beta.txt', exact: true }).click({ modifiers: ['ControlOrMeta'] });
    await expect(selection.getByText('2 selected', { exact: true })).toBeVisible();
    await expect(rowOf('02-beta.txt')).not.toHaveAttribute('data-selected');
    await expect(page.getByTestId('drive-lightbox')).toHaveCount(0);

    // Toggling hidden-files filter clears the selection.
    await page.keyboard.press('ControlOrMeta+.');
    await expect(selection).toHaveCount(0);
    await expect(reports.getByRole('cell', { name: '.hidden.txt', exact: true })).toBeVisible();
    await page.keyboard.press('ControlOrMeta+.');
    await expect(rowOf('01-alpha.txt')).toBeVisible();
    await expect(rowOf('01-alpha.txt')).not.toHaveAttribute('data-selected');

    // Changing search clears the selection; search rows also highlight full-width with no checkboxes.
    await rowOf('01-alpha.txt').getByRole('cell').nth(1).click();
    await expect(selection.getByText('1 selected', { exact: true })).toBeVisible();
    const search = await searchIn(page, 'drive', '01-alpha');
    const results = page.getByRole('table', { name: 'Drive search results' });
    await expect(results.getByRole('rowheader', { name: '01-alpha.txt' })).toBeVisible();
    await expect(selection).toHaveCount(0);
    await expect(results.getByRole('checkbox')).toHaveCount(0);
    const searchRow = results.getByRole('row').filter({ has: page.getByRole('rowheader', { name: '01-alpha.txt' }) });
    await searchRow.getByRole('cell').nth(1).click();
    await expect(searchRow).toHaveAttribute('data-selected', 'true');
    const searchHighlight = await searchRow.evaluate((row) => {
      const cells = [...row.querySelectorAll('th, td')];
      return [...new Set(cells.map((cell) => getComputedStyle(cell).backgroundColor))];
    });
    expect(searchHighlight).toHaveLength(1);
    expect(searchHighlight[0]).not.toBe('rgba(0, 0, 0, 0)');

    // Updating the search query clears the search selection.
    await search.fill('02-beta');
    await expect(results.getByRole('rowheader', { name: '02-beta.txt' })).toBeVisible();
    await expect(selection).toHaveCount(0);
    await page.getByRole('button', { name: 'Clear search' }).click();

    // Changing folder clears the selection.
    await rowOf('01-alpha.txt').getByRole('cell').nth(1).click();
    await expect(selection.getByText('1 selected', { exact: true })).toBeVisible();
    await page.getByRole('navigation', { name: 'Drive breadcrumbs' }).getByRole('link', { name: 'Files', exact: true }).click();
    await expect(page.getByRole('table', { name: 'Files list' })).toBeVisible();
    await expect(selection).toHaveCount(0);
  });

  test('v opens a type-to-filter folder picker across Drive, moves with Undo, and refuses invalid destinations', async ({ page, context, origin, dataDir }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    const driveRoot = join(dataDir, 'storage', 'users', 'drive-smoke');
    await mkdir(join(driveRoot, 'Archive', '2026', 'Q4', 'DeepVault'), { recursive: true });
    await mkdir(join(driveRoot, 'Files', 'Nested', 'InnerLeaf'), { recursive: true });
    await post(context, origin, '/drive/rescan');
    await expect.poll(async () => {
      const response = await context.request.get(origin + '/api/v1/drive/search', {
        params: { type: 'folder', limit: '200' },
      });
      if (!response.ok()) return [];
      const body = (await response.json()) as { items: { name: string }[] };
      return body.items.map((item) => item.name);
    }).toEqual(expect.arrayContaining(['DeepVault', 'InnerLeaf']));

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/drive');
    const rootTable = page.getByRole('table', { name: 'All files list' });
    await expect(rootTable.getByRole('link', { name: 'Files', exact: true })).toBeVisible();

    const picker = page.getByTestId('drive-move-picker');
    const filterInput = picker.getByRole('combobox', { name: 'Filter folders' });
    const toast = page.getByTestId('toast');

    // Pressing v with no selection does nothing.
    await page.keyboard.press('v');
    await expect(picker).toHaveCount(0);

    // Navigate into Files -> Reports and select Summary.txt.
    await rootTable.getByRole('link', { name: 'Files', exact: true }).click();
    await page.getByRole('table', { name: 'Files list' }).getByRole('link', { name: 'Reports', exact: true }).click();
    const reports = page.getByRole('table', { name: 'Reports list' });
    const rowOf = (name: string) => reports.getByRole('row').filter({ has: page.getByRole('link', { name, exact: true }) });
    const summaryLink = reports.getByRole('link', { name: 'Summary.txt', exact: true });
    const budgetLink = reports.getByRole('link', { name: 'Budget [draft].txt', exact: true });
    await expect(summaryLink).toBeVisible();
    await rowOf('Summary.txt').getByRole('cell').nth(1).click();

    // Pressing v opens the type-to-filter folder picker focused on the filter input; Escape closes it.
    await page.keyboard.press('v');
    await expect(picker).toBeVisible();
    await expect(picker.getByRole('heading', { name: 'Move to folder', exact: true })).toBeVisible();
    await expect(filterInput).toBeFocused();
    await expect(picker.getByRole('option', { name: 'All files', exact: true })).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('Escape');
    await expect(picker).toHaveCount(0);

    // The contextual ? card lists Move to folder (V), and pressing v while ? is open runs it cleanly.
    await page.keyboard.press('?');
    const card = page.getByTestId('shortcut-guide');
    await expect(card).toBeVisible();
    await expect(card.getByText('Move to folder', { exact: true })).toBeVisible();
    await page.keyboard.press('v');
    await expect(card).toHaveCount(0);
    await expect(picker).toBeVisible();
    await expect(filterInput).toBeFocused();

    // Current parent folder is marked disabled and refused on both Enter and click.
    await filterInput.fill('Reports');
    const reportsOption = picker.getByRole('option').filter({ hasText: 'Reports' }).first();
    await expect(reportsOption).toBeVisible();
    await expect(reportsOption).toBeDisabled();
    await expect(reportsOption).toContainText('Current folder');
    await filterInput.press('Enter');
    await expect(picker).toBeVisible();
    await expect(picker.getByRole('status')).toContainText('already in this folder');
    await reportsOption.click({ force: true });
    await expect(picker).toBeVisible();
    await expect(toast).toHaveCount(0);

    // Typing finds deeply nested folders never expanded in the sidebar, and Enter moves with Undo.
    await filterInput.fill('DeepVault');
    const deepOption = picker.getByRole('option').filter({ hasText: 'DeepVault' });
    await expect(deepOption).toHaveCount(1);
    await expect(deepOption).toContainText('All files › Archive › 2026 › Q4');
    await expect(deepOption).toHaveAttribute('aria-selected', 'true');
    await filterInput.press('Enter');
    await expect(picker).toHaveCount(0);
    const movedDeep = toast.filter({ hasText: 'Summary.txt moved to DeepVault' });
    await expect(movedDeep).toBeVisible();
    await expect(summaryLink).toHaveCount(0);
    await movedDeep.getByRole('button', { name: 'Undo' }).click();
    await expect(summaryLink).toBeVisible();

    // Multi-selection + ArrowDown/ArrowUp + Enter moves both items to All files (root), with Undo.
    await rowOf('Summary.txt').getByRole('cell').nth(1).click();
    await budgetLink.click({ modifiers: ['ControlOrMeta'] });
    await page.keyboard.press('v');
    await expect(picker.getByRole('heading', { name: 'Move 2 items to folder', exact: true })).toBeVisible();
    const allFilesOption = picker.getByRole('option', { name: 'All files', exact: true });
    await expect(allFilesOption).toHaveAttribute('aria-selected', 'true');
    await filterInput.press('ArrowDown');
    await expect(allFilesOption).toHaveAttribute('aria-selected', 'false');
    await filterInput.press('ArrowUp');
    await expect(allFilesOption).toHaveAttribute('aria-selected', 'true');
    await filterInput.press('Enter');
    await expect(picker).toHaveCount(0);
    const movedRoot = toast.filter({ hasText: '2 items moved to All files' });
    await expect(movedRoot).toBeVisible();
    await expect(summaryLink).toHaveCount(0);
    await expect(budgetLink).toHaveCount(0);
    await movedRoot.getByRole('button', { name: 'Undo' }).click();
    await expect(summaryLink).toBeVisible();
    await expect(budgetLink).toBeVisible();

    // Clicking an enabled folder option in the picker also moves with Undo.
    await rowOf('Summary.txt').getByRole('cell').nth(1).click();
    await page.keyboard.press('v');
    await filterInput.fill('Music');
    const musicOption = picker.getByRole('option').filter({ hasText: 'Music' });
    await expect(musicOption).toHaveCount(1);
    await musicOption.click();
    await expect(picker).toHaveCount(0);
    const movedMusic = toast.filter({ hasText: 'Summary.txt moved to Music' });
    await expect(movedMusic).toBeVisible();
    await expect(summaryLink).toHaveCount(0);
    await movedMusic.getByRole('button', { name: 'Undo' }).click();
    await expect(summaryLink).toBeVisible();

    // Selecting a folder at root refuses All files (absent), itself, and its descendants.
    await page.getByRole('navigation', { name: 'Drive breadcrumbs' }).getByRole('link', { name: 'All files', exact: true }).click();
    await expect(rootTable.getByRole('link', { name: 'Files', exact: true })).toBeVisible();
    await rootTable.getByRole('row').filter({ has: page.getByRole('link', { name: 'Files', exact: true }) }).getByRole('cell').nth(1).click();
    await page.keyboard.press('v');
    await expect(picker).toBeVisible();
    await expect(picker.getByRole('option', { name: 'All files', exact: true })).toHaveCount(0);

    await filterInput.fill('Files');
    const selfOption = picker.getByRole('option').filter({ hasText: 'Selected folder' });
    await expect(selfOption).toBeVisible();
    await expect(selfOption).toHaveAttribute('aria-disabled', 'true');
    await filterInput.press('Enter');
    await expect(picker).toBeVisible();
    await expect(picker.getByRole('status')).toContainText('into itself');

    await filterInput.fill('InnerLeaf');
    const descendantOption = picker.getByRole('option').filter({ hasText: 'InnerLeaf' });
    await expect(descendantOption).toBeVisible();
    await expect(descendantOption).toHaveAttribute('aria-disabled', 'true');
    await expect(descendantOption).toContainText('Inside selection');
    await filterInput.press('Enter');
    await expect(picker).toBeVisible();
    await expect(picker.getByRole('status')).toContainText('subfolders');
    await page.keyboard.press('Escape');
    await expect(picker).toHaveCount(0);

    // Trash view does not open the folder picker on v.
    await page.getByRole('navigation', { name: 'Drive views' }).getByRole('link', { name: 'Trash', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Trash', exact: true })).toBeVisible();
    await page.keyboard.press('v');
    await expect(picker).toHaveCount(0);

    // Read-only Drive does not open the folder picker on v.
    await page.route('**/api/v1/me/capabilities', async (route) => {
      const response = await route.fetch();
      const body = (await response.json()) as {
        features: { drive_write: boolean };
        drive: { read_only: boolean; can_delete: boolean };
      };
      body.features.drive_write = false;
      body.drive.read_only = true;
      body.drive.can_delete = false;
      await route.fulfill({ response, json: body });
    });
    await page.goto('/drive');
    await expect(page.getByTestId('drive-readonly')).toBeVisible();
    await rootTable.getByRole('row').filter({ has: page.getByRole('link', { name: 'Files', exact: true }) }).getByRole('cell').nth(1).click();
    await page.keyboard.press('v');
    await expect(picker).toHaveCount(0);
  });

  test('select route pages past the first page to reveal an item without preview and handles missing targets cleanly', async ({ page, context, origin, dataDir }) => {
    const pagedDir = join(dataDir, 'storage', 'users', 'drive-smoke', 'Files', 'ManyItems');
    await mkdir(pagedDir, { recursive: true });
    for (let i = 1; i <= 55; i++) {
      await writeFile(join(pagedDir, `Doc ${String(i).padStart(2, '0')}.txt`), `Document ${i}\n`);
    }
    await writeFile(join(pagedDir, 'Zebra Summary.txt'), 'Second-page reveal target.\n');

    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');
    await page.setViewportSize({ width: 1440, height: 900 });

    // Search for the second-page file and follow its folder path link (?folder=...&select=...).
    await page.goto('/drive');
    await searchIn(page, 'drive', 'Zebra Summary');
    const results = page.getByRole('table', { name: 'Drive search results' });
    await expect(results.getByRole('link', { name: 'Zebra Summary.txt', exact: true })).toBeVisible();
    await results.getByRole('link', { name: 'Go to folder All files › Files › ManyItems', exact: true }).click();

    const table = page.getByRole('table', { name: 'ManyItems list' });
    const zebraLink = table.getByRole('link', { name: 'Zebra Summary.txt', exact: true });
    const zebraRow = table.getByRole('row').filter({ has: page.getByRole('link', { name: 'Zebra Summary.txt', exact: true }) });
    const selection = page.getByRole('group', { name: 'Selection actions' });

    await expect(zebraRow).toHaveAttribute('data-selected', 'true');
    await expect(selection.getByText('1 selected', { exact: true })).toBeVisible();
    await expect(zebraLink).toBeFocused();
    await expect(page.getByTestId('drive-lightbox')).toHaveCount(0);
    await expect(page).not.toHaveURL(/select=|preview=/);

    await expect.poll(async () => zebraRow.evaluate((el) => {
      const box = el.getBoundingClientRect();
      return box.top >= 90 && box.bottom <= window.innerHeight;
    })).toBe(true);
    expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);

    // Grab the folder ID from the clean URL, then test a missing target ID across all pages.
    const folderID = new URL(page.url()).searchParams.get('folder');
    expect(folderID).toBeTruthy();

    let listRequests = 0;
    const onRequest = (req: { url: () => string }) => {
      const url = new URL(req.url());
      if (
        url.pathname === '/api/v1/drive/items'
        && url.searchParams.get('parent_id') === folderID
        && url.searchParams.get('folders_only') !== 'true'
      ) {
        listRequests += 1;
      }
    };
    page.on('request', onRequest);
    await page.goto(`/drive?folder=${encodeURIComponent(folderID!)}&select=itm_missing_target`);

    // Pages through both pages, clears `select=` once exhausted, selects nothing, and stops fetching.
    await expect(table.getByRole('link', { name: 'Zebra Summary.txt', exact: true })).toBeVisible();
    await expect(page).not.toHaveURL(/select=/);
    await expect(page.getByRole('button', { name: 'Load more', exact: true })).toHaveCount(0);
    await expect(selection).toHaveCount(0);
    await expect(page.getByTestId('drive-lightbox')).toHaveCount(0);
    page.off('request', onRequest);
    expect(listRequests).toBe(2);
  });

  test('auto-loads Drive browser and search results on scroll, preserves multi-selection, and recovers via Try again', async ({ page, context, origin, dataDir }) => {
    const scrollDir = join(dataDir, 'storage', 'users', 'drive-smoke', 'Files', 'ScrollBatch');
    await mkdir(scrollDir, { recursive: true });
    for (let i = 1; i <= 102; i++) {
      await writeFile(join(scrollDir, `ScrollDoc ${String(i).padStart(3, '0')}.txt`), `Scroll body ${i}\n`);
    }

    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');

    const rootListing = await context.request.get(origin + '/api/v1/drive/items');
    const filesID = ((await rootListing.json()).items as components['schemas']['Item'][]).find(({ name }) => name === 'Files')!.id;
    let scrollDirID = '';
    await expect.poll(async () => {
      const filesListing = await context.request.get(origin + '/api/v1/drive/items', { params: { parent_id: filesID } });
      if (!filesListing.ok()) return '';
      scrollDirID = ((await filesListing.json()).items as components['schemas']['Item'][]).find(({ name }) => name === 'ScrollBatch')?.id ?? '';
      return scrollDirID;
    }).not.toBe('');
    await expect.poll(async () => {
      const searchRes = await context.request.get(origin + '/api/v1/drive/search', { params: { q: 'ScrollDoc' } });
      if (!searchRes.ok()) return 0;
      return ((await searchRes.json()) as { total_count: number }).total_count;
    }).toBe(102);

    let page3Cursor: string | null = null;
    let failPage3 = true;
    let page3FailureCount = 0;
    let listRequestCount = 0;

    await page.route(
      (url) => url.pathname === '/api/v1/drive/items'
        && url.searchParams.get('parent_id') === scrollDirID
        && url.searchParams.get('folders_only') !== 'true',
      async (route) => {
        const url = new URL(route.request().url());
        listRequestCount += 1;
        const cursor = url.searchParams.get('cursor');
        if (!cursor) {
          await route.continue();
          return;
        }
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

    await page.setViewportSize({ width: 1280, height: 700 });
    await page.goto('/drive?folder=' + encodeURIComponent(scrollDirID));

    const table = page.getByRole('table', { name: 'ScrollBatch list' });
    const rows = table.locator('tbody tr');
    const listEnd = page.getByTestId('drive-list-end');
    const selection = page.getByRole('group', { name: 'Selection actions' });

    // Initial page loads 50 rows without eagerly fetching page 2 or rendering a Load more button.
    await expect(rows).toHaveCount(50);
    await expect(page.getByRole('button', { name: 'Load more' })).toHaveCount(0);
    await expect(listEnd).toHaveText('Loading more files…');
    expect(listRequestCount).toBe(1);

    // Select two rows on page 1 before scrolling.
    const row001 = table.getByRole('row').filter({ has: page.getByRole('link', { name: 'ScrollDoc 001.txt', exact: true }) });
    const row002 = table.getByRole('row').filter({ has: page.getByRole('link', { name: 'ScrollDoc 002.txt', exact: true }) });
    await row001.getByRole('cell').nth(1).click();
    await row002.getByRole('cell').nth(1).click({ modifiers: ['ControlOrMeta'] });
    await expect(selection.getByText('2 selected', { exact: true })).toBeVisible();

    // Scrolling to the end auto-loads page 2 (50 -> 100 rows) while preserving active multi-selection.
    await listEnd.scrollIntoViewIfNeeded();
    await expect(rows).toHaveCount(100);
    await expect(selection.getByText('2 selected', { exact: true })).toBeVisible();
    await expect(row001).toHaveAttribute('data-selected', 'true');
    await expect(row002).toHaveAttribute('data-selected', 'true');
    expect(page3Cursor).toBeTruthy();
    expect(page3FailureCount).toBe(0);

    // Scrolling to the end of page 2 triggers page 3, which fails: loaded rows stay intact with inline Try again and no retry loop.
    await listEnd.scrollIntoViewIfNeeded();
    await expect(listEnd).toContainText('Could not load more files.');
    await expect(listEnd.getByRole('button', { name: 'Try again' })).toBeVisible();
    await expect(rows).toHaveCount(100);
    expect(page3FailureCount).toBe(2);

    // Clicking Try again after recovery loads the remaining 2 files and keeps the active selection intact.
    failPage3 = false;
    await listEnd.getByRole('button', { name: 'Try again' }).click();
    await expect(rows).toHaveCount(102);
    await expect(listEnd).toHaveText('No more files');
    await expect(selection.getByText('2 selected', { exact: true })).toBeVisible();

    // Drive search results also auto-load on scroll without a manual Load more button.
    await searchIn(page, 'drive', 'ScrollDoc');
    const searchTable = page.getByRole('table', { name: 'Drive search results' });
    const searchRows = searchTable.locator('tbody tr');
    const searchListEnd = page.getByTestId('drive-search-list-end');
    await expect(searchRows).toHaveCount(50);
    await expect(page.getByRole('button', { name: 'Load more' })).toHaveCount(0);
    await searchListEnd.scrollIntoViewIfNeeded();
    await expect(searchRows).toHaveCount(100);
    await searchListEnd.scrollIntoViewIfNeeded();
    await expect(searchRows).toHaveCount(102);
    await expect(searchListEnd).toHaveText('No more results');
  });

  test('gates initial Drive SSE catch-up on Workspace sequence without redundant quiet refetches', async ({ page, context, origin, dataDir }) => {
    const folderDir = join(dataDir, 'storage', 'users', 'drive-smoke', 'Files', 'SseGate');
    await mkdir(folderDir, { recursive: true });
    await writeFile(join(folderDir, 'Initial.txt'), 'Initial content\n');

    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');

    const rootListing = await context.request.get(origin + '/api/v1/drive/items');
    const filesID = ((await rootListing.json()).items as components['schemas']['Item'][]).find(({ name }) => name === 'Files')!.id;
    let folderID = '';
    await expect.poll(async () => {
      const filesListing = await context.request.get(origin + '/api/v1/drive/items', { params: { parent_id: filesID } });
      if (!filesListing.ok()) return '';
      folderID = ((await filesListing.json()).items as components['schemas']['Item'][]).find(({ name }) => name === 'SseGate')?.id ?? '';
      return folderID;
    }).not.toBe('');

    const isTargetListing = (rawURL: string) => {
      const url = new URL(rawURL);
      return url.pathname === '/api/v1/drive/items'
        && url.searchParams.get('parent_id') === folderID
        && url.searchParams.get('folders_only') !== 'true';
    };
    const matchEventsStream = (url: URL) => url.pathname === '/api/v1/events';

    const table = page.getByRole('table', { name: 'SseGate list' });

    // 1. Quiet initial load: when nothing changed before SSE opens, Drive must not refetch.
    // Hold /api/v1/events until both the initial listing and the first /api/v1/me/storage/usage
    // response have completed, then release SSE and wait for storage-usage's 200ms queueIfStarted
    // refetch (strictly past Drive's 120ms coalesced refresh delay).
    let quietListRequests = 0;
    let quietListSeq: string | null = null;
    let quietSSESeq: string | null = null;
    let storageUsageResponses = 0;
    let markFirstStorageDone!: () => void;
    const firstStorageDone = new Promise<void>((resolve) => { markFirstStorageDone = resolve; });
    let resolveStorageBarrier!: () => void;
    const storageBarrier = new Promise<void>((resolve) => { resolveStorageBarrier = resolve; });
    let releaseQuietSSE!: () => void;
    const quietSSEGate = new Promise<void>((resolve) => { releaseQuietSSE = resolve; });

    const onQuietRequest = (req: { url: () => string }) => {
      if (isTargetListing(req.url())) quietListRequests += 1;
    };
    const onQuietResponse = (res: { url: () => string; headers: () => Record<string, string> }) => {
      const url = new URL(res.url());
      if (isTargetListing(res.url())) {
        quietListSeq = res.headers()['x-outpost-latest-seq'] ?? null;
      } else if (url.pathname === '/api/v1/events') {
        quietSSESeq = res.headers()['x-outpost-latest-seq'] ?? null;
      } else if (url.pathname === '/api/v1/me/storage/usage') {
        storageUsageResponses += 1;
        if (storageUsageResponses >= 1) markFirstStorageDone();
        if (storageUsageResponses >= 2) resolveStorageBarrier();
      }
    };
    page.on('request', onQuietRequest);
    page.on('response', onQuietResponse);
    await page.route(matchEventsStream, async (route) => {
      await quietSSEGate;
      await route.continue().catch(() => {});
    });

    try {
      await page.goto('/drive?folder=' + encodeURIComponent(folderID));
      await expect(table.getByRole('link', { name: 'Initial.txt', exact: true })).toBeVisible();
      await firstStorageDone;
      releaseQuietSSE();
      await storageBarrier;
    } finally {
      releaseQuietSSE();
      page.off('request', onQuietRequest);
      page.off('response', onQuietResponse);
      await page.unroute(matchEventsStream);
    }

    expect(quietListSeq).toBeTruthy();
    expect(quietSSESeq).toBe(quietListSeq);
    expect(quietListRequests).toBe(1);

    // 2. Completed initial fetch + Drive mutation before SSE registers: SSE header triggers catch-up.
    let releaseSSE!: () => void;
    const sseGate = new Promise<void>((resolve) => { releaseSSE = resolve; });
    let sseHeld!: () => void;
    const sseReachedRoute = new Promise<void>((resolve) => { sseHeld = resolve; });
    let completedPhaseListRequests = 0;

    const onCompletedPhaseReq = (req: { url: () => string }) => {
      if (isTargetListing(req.url())) completedPhaseListRequests += 1;
    };
    page.on('request', onCompletedPhaseReq);
    await page.route(matchEventsStream, async (route) => {
      sseHeld();
      await sseGate;
      await route.continue().catch(() => {});
    });

    try {
      await page.goto('/drive?folder=' + encodeURIComponent(folderID));
      await expect(table.getByRole('link', { name: 'Initial.txt', exact: true })).toBeVisible();
      await sseReachedRoute;
      expect(completedPhaseListRequests).toBe(1);

      // Commit a Drive folder while /api/v1/events is still held before server registration.
      await post(context, origin, '/drive/items/folders', { parent_id: folderID, name: 'MissedBeforeSSE' });
      releaseSSE();

      await expect(table.getByRole('link', { name: 'MissedBeforeSSE', exact: true })).toBeVisible();
      expect(completedPhaseListRequests).toBe(2);
    } finally {
      releaseSSE();
      page.off('request', onCompletedPhaseReq);
      await page.unroute(matchEventsStream);
    }

    // 3. In-flight initial fetch + Drive mutation before SSE registers: hold ALL initial
    // /api/v1/drive/items responses (listing + folder tree) so no Drive query has resolved when
    // SSE opens, proving the late-response listener catches the stale in-flight snapshot.
    const matchAnyDriveListing = (url: URL) => url.pathname === '/api/v1/drive/items';
    let releaseInFlightListings!: () => void;
    const listingGate = new Promise<void>((resolve) => { releaseInFlightListings = resolve; });
    let markListingFetched!: () => void;
    const listingFetchedOnServer = new Promise<void>((resolve) => { markListingFetched = resolve; });
    let releaseInFlightSSE!: () => void;
    const inFlightSSEGate = new Promise<void>((resolve) => { releaseInFlightSSE = resolve; });
    let markSSEOpened!: () => void;
    const sseOpenedInBrowser = new Promise<void>((resolve) => { markSSEOpened = resolve; });
    let listingsReleased = false;
    let targetListingRequestsBeforeRelease = 0;

    const onInFlightResponse = (res: { url: () => string }) => {
      if (new URL(res.url()).pathname === '/api/v1/events') markSSEOpened();
    };
    page.on('response', onInFlightResponse);

    await page.route(
      matchAnyDriveListing,
      async (route) => {
        if (listingsReleased) {
          await route.continue().catch(() => {});
          return;
        }
        const isTarget = isTargetListing(route.request().url());
        if (isTarget) targetListingRequestsBeforeRelease += 1;
        const response = await route.fetch();
        if (isTarget) markListingFetched();
        await listingGate;
        await route.fulfill({ response }).catch(() => {});
      },
    );
    await page.route(matchEventsStream, async (route) => {
      await inFlightSSEGate;
      await route.continue().catch(() => {});
    });

    try {
      const gotoPromise = page.goto('/drive?folder=' + encodeURIComponent(folderID));
      await listingFetchedOnServer;

      // Commit a Drive folder AFTER the initial listing snapshot ran on the server
      // but BEFORE /api/v1/events registers on the server.
      await post(context, origin, '/drive/items/folders', { parent_id: folderID, name: 'MissedDuringInFlight' });
      releaseInFlightSSE();
      await sseOpenedInBrowser;

      // Because no Drive query had resolved when SSE opened, SSE must not have canceled
      // or retried the held listing yet.
      expect(targetListingRequestsBeforeRelease).toBe(1);

      // Now deliver the stale in-flight listing responses to the browser; the sequence
      // listener detects the stale snapshot and queues a catch-up refetch.
      listingsReleased = true;
      releaseInFlightListings();
      await gotoPromise;

      await expect(table.getByRole('link', { name: 'MissedDuringInFlight', exact: true })).toBeVisible();
    } finally {
      listingsReleased = true;
      releaseInFlightSSE();
      releaseInFlightListings();
      page.off('response', onInFlightResponse);
      await page.unroute(matchEventsStream);
      await page.unroute(matchAnyDriveListing);
    }
  });
});

test.describe('SPA shell CSP and Web Push Service Worker', () => {
  test.use({ preSeedAdmin: true, serviceWorkers: 'allow' });

  test('serves enforced and report-only CSP on / and registers /sw.js with zero CSP violations', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/setup', admin);
    const cspViolations = trackCSPViolations(page);

    const response = await page.goto('/');
    expect(response?.status()).toBe(200);
    expect(response?.headers()['content-security-policy']).toBe("frame-ancestors 'none'");
    expect(response?.headers()['content-security-policy-report-only']).toContain("default-src 'self'");
    expect(response?.headers()['x-frame-options']).toBe('DENY');
    expect(response?.headers()['referrer-policy']).toBe('same-origin');
    const html = await response?.text() ?? '';
    expect(html).toMatch(/<script src="\/assets\/appearance-bootstrap-[a-f0-9]+\.js"><\/script>/);
    expect(html).not.toMatch(/<script(?:\s[^>]*)?>\s*[^<\s]/i);

    const scope = await page.evaluate(async () => {
      const registration = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
      await navigator.serviceWorker.ready;
      return registration.scope;
    });
    expect(scope).toBe(origin + '/');
    expect(cspViolations).toEqual([]);
  });
});

test.describe('Drive tag editing UI', () => {
  test.use({ driveSeed: admin });

  async function listDriveFolder(
    context: Parameters<typeof post>[0],
    origin: string,
    parentID?: string,
  ): Promise<components['schemas']['Item'][]> {
    const res = await context.request.get(origin + '/api/v1/drive/items', {
      params: parentID ? { parent_id: parentID } : undefined,
    });
    expect(res.ok()).toBe(true);
    const body = (await res.json()) as components['schemas']['Listing'];
    return body.items ?? [];
  }

  async function findReportsFolder(
    context: Parameters<typeof post>[0],
    origin: string,
  ): Promise<{ files: components['schemas']['Item']; reports: components['schemas']['Item'] }> {
    const rootItems = await listDriveFolder(context, origin);
    const files = rootItems.find((item) => item.name === 'Files' && item.kind === 'folder');
    expect(files).toBeTruthy();
    const filesChildren = await listDriveFolder(context, origin, files!.id);
    const reports = filesChildren.find((item) => item.name === 'Reports' && item.kind === 'folder');
    expect(reports).toBeTruthy();
    return { files: files!, reports: reports! };
  }

  test('tags files and folders via Details inspector, context menus, and bulk toolbar with global autocomplete and compact badges', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    // Seed a Note with a tag so GET /api/v1/tags serves a cross-App suggestion to Drive.
    await post(context, origin, '/notes', {
      name: 'CrossAppTagSeed.md',
      content: '# Seed\n\nTracking #project/shared across workspace.\n',
    });

    const { files, reports } = await findReportsFolder(context, origin);
    const reportItems = await listDriveFolder(context, origin, reports.id);
    const budget = reportItems.find((item) => item.name === 'Budget [draft].txt');
    const summary = reportItems.find((item) => item.name === 'Summary.txt');
    expect(budget).toBeTruthy();
    expect(summary).toBeTruthy();

    await page.goto('/drive?folder=' + encodeURIComponent(reports.id));
    const table = page.getByRole('table', { name: 'Reports list' });
    const budgetRow = table.getByRole('row').filter({ has: page.getByRole('link', { name: 'Budget [draft].txt', exact: true }) });
    const summaryRow = table.getByRole('row').filter({ has: page.getByRole('link', { name: 'Summary.txt', exact: true }) });
    await expect(budgetRow).toBeVisible();

    // 1. Tag a file via Details inspector using cross-App global autocomplete.
    await budgetRow.getByRole('cell').nth(1).click();
    await page.getByRole('button', { name: 'Details', exact: true }).click();
    const details = page.getByRole('complementary', { name: 'Details' });
    const tagInput = details.getByTestId('drive-details-tag-input');
    await expect(tagInput).toBeVisible();

    await tagInput.click();
    await tagInput.fill('project/');
    const suggestions = details.getByTestId('drive-details-tag-suggestions');
    await expect(suggestions.getByRole('option', { name: /project\/shared/ })).toBeVisible();
    await suggestions.getByRole('option', { name: /project\/shared/ }).click();

    await expect(details.getByTestId('drive-details-tag-project/shared')).toBeVisible();
    const budgetTags = budgetRow.getByTestId(`drive-item-tags-${budget!.id}`);
    await expect(budgetTags).toContainText('#project/shared');

    // Add 3 more explicit tags to trigger desktop List +N overflow (max 3 visible + "+1").
    for (const nextTag of ['finance', 'urgent', 'review']) {
      await tagInput.fill(nextTag);
      await tagInput.press('Enter');
      await expect(details.getByTestId(`drive-details-tag-${nextTag}`)).toBeVisible();
    }
    await expect(budgetRow.getByTestId(`drive-item-tags-${budget!.id}-overflow`)).toHaveText('+1');

    // Remove #review via Details inspector and verify overflow clears.
    await details.getByTestId('drive-details-tag-remove-review').click();
    await expect(details.getByTestId('drive-details-tag-review')).toHaveCount(0);
    await expect(budgetRow.getByTestId(`drive-item-tags-${budget!.id}-overflow`)).toHaveCount(0);

    // 2. Switch to Grid view and verify compact Grid card badges (max 2 visible + "+1").
    await page.getByRole('button', { name: 'Details', exact: true }).click();
    await page.getByRole('button', { name: 'Clear selection', exact: true }).click();
    await page.getByRole('button', { name: 'View', exact: true }).click();
    await page.getByRole('menuitemradio', { name: 'Grid', exact: true }).first().click();
    const grid = page.getByRole('list', { name: 'Reports grid' });
    const budgetCard = grid.getByRole('listitem').filter({ has: page.getByRole('link', { name: 'Budget [draft].txt', exact: true }) });
    await expect(budgetCard.getByTestId(`drive-item-tags-${budget!.id}`)).toBeVisible();
    await expect(budgetCard.getByTestId(`drive-item-tags-${budget!.id}-overflow`)).toHaveText('+1');

    // Switch back to List view.
    await page.getByRole('button', { name: 'View', exact: true }).click();
    await page.getByRole('menuitemradio', { name: 'List', exact: true }).first().click();
    await expect(table).toBeVisible();

    // 3. Tag via right-click context menu (and verify Tab moves focus without queueing a tag).
    await summaryRow.click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Tag…', exact: true }).click();
    const dialog = page.getByTestId('drive-tag-action-dialog');
    await expect(dialog).toBeVisible();
    const dialogInput = dialog.getByTestId('drive-tag-dialog-input');
    await expect(dialogInput).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(dialog.getByTestId('drive-tag-dialog-adding')).toHaveCount(0);
    await expect(dialogInput).not.toBeFocused();
    await dialogInput.click();
    await dialogInput.fill('fin');
    await dialog.getByTestId('drive-tag-dialog-suggestions').getByRole('option', { name: /finance/ }).click();
    await dialogInput.fill('legal');
    await dialogInput.press('Enter');
    await dialog.getByTestId('drive-tag-dialog-apply').click();
    await expect(dialog).toHaveCount(0);
    await expect(summaryRow.getByTestId(`drive-item-tags-${summary!.id}`)).toContainText('#finance');
    await expect(summaryRow.getByTestId(`drive-item-tags-${summary!.id}`)).toContainText('#legal');

    // 4. Bulk Tag… via selection toolbar: add #quarterly and remove #finance in one step.
    await budgetRow.getByRole('cell').nth(1).click();
    await summaryRow.getByRole('cell').nth(1).click({ modifiers: ['ControlOrMeta'] });
    const selectionBar = page.getByRole('group', { name: 'Selection actions' });
    await selectionBar.getByTestId('drive-selection-tag').click();
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId('drive-tag-dialog-existing-finance')).toBeVisible();
    await expect(dialog.getByTestId('drive-tag-dialog-existing-legal')).toContainText('1/2');
    await dialog.getByTestId('drive-tag-dialog-remove-finance').click();
    await dialogInput.fill('quarterly');
    await dialogInput.press('Enter');
    await dialog.getByTestId('drive-tag-dialog-apply').click();
    await expect(dialog).toHaveCount(0);

    await expect(budgetRow.getByTestId(`drive-item-tags-${budget!.id}`)).toContainText('#quarterly');
    await expect(budgetRow.getByTestId(`drive-item-tags-${budget!.id}`)).not.toContainText('#finance');
    await expect(summaryRow.getByTestId(`drive-item-tags-${summary!.id}`)).toContainText('#quarterly');
    await expect(summaryRow.getByTestId(`drive-item-tags-${summary!.id}`)).not.toContainText('#finance');

    // 5. Tag a folder via sidebar folder context menu and verify in Details inspector.
    const folderTree = page.getByTestId('drive-folder-tree');
    const filesTreeLink = folderTree.getByRole('link', { name: 'Files', exact: true });
    await expect(filesTreeLink).toBeVisible();
    await filesTreeLink.click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Tag…', exact: true }).click();
    await expect(dialog).toBeVisible();
    await dialogInput.fill('client-a');
    await dialogInput.press('Enter');
    await dialog.getByTestId('drive-tag-dialog-apply').click();
    await expect(dialog).toHaveCount(0);

    await page.goto('/drive');
    const rootTable = page.getByRole('table', { name: 'All files list' });
    const filesRow = rootTable.getByRole('row').filter({ has: page.getByRole('link', { name: 'Files', exact: true }) });
    await expect(filesRow.getByTestId(`drive-item-tags-${files.id}`)).toContainText('#client-a');
    await filesRow.getByRole('cell').nth(1).click();
    await page.getByRole('button', { name: 'Details', exact: true }).click();
    await expect(details.getByTestId('drive-details-tag-client-a')).toBeVisible();

    // 6. Verify compact phone viewport (< 768px) renders compact tags + overflow cleanly without horizontal overflow.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/drive?folder=' + encodeURIComponent(reports.id));
    const phoneTable = page.getByRole('table', { name: 'Reports list' });
    const phoneBudgetRow = phoneTable.getByRole('row').filter({ has: page.getByRole('link', { name: 'Budget [draft].txt', exact: true }) });
    await expect(phoneBudgetRow.getByTestId(`drive-item-tags-${budget!.id}`)).toBeVisible();
    await expect(phoneBudgetRow.getByTestId(`drive-item-tags-${budget!.id}-overflow`)).toHaveText('+1');
    const overflowsHorizontally = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    expect(overflowsHorizontally).toBe(false);
  });

  test('distinguishes standalone Markdown content vs explicit tags without modifying bytes and disables Drive tagging on Note Folder Markdown', async ({ page, context, origin, dataDir }) => {
    const workspaceRoot = join(dataDir, 'storage', 'users', 'drive-smoke');
    const standalonePath = join(workspaceRoot, 'Files', 'Reports', 'Standalone.md');
    const originalBytes = '# Standalone Spec\n\nThis doc references #from-doc inline.\n';
    await writeFile(standalonePath, originalBytes);

    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/notes', {
      name: 'OwnedNote.md',
      content: '# Owned Note\n\nManaged in Notes.\n',
    });
    const noteAttachmentPath = join(workspaceRoot, 'Notes', 'Receipt.txt');
    await writeFile(noteAttachmentPath, 'receipt text');

    await post(context, origin, '/drive/rescan');
    const { reports } = await findReportsFolder(context, origin);
    let standaloneItem: components['schemas']['Item'] | undefined;
    await expect.poll(async () => {
      const items = await listDriveFolder(context, origin, reports.id);
      standaloneItem = items.find((item) => item.name === 'Standalone.md');
      return Boolean(standaloneItem?.tags?.includes('from-doc'));
    }).toBe(true);

    const rootItems = await listDriveFolder(context, origin);
    const notesFolder = rootItems.find((item) => item.name === 'Notes' && item.kind === 'folder');
    expect(notesFolder).toBeTruthy();
    await expect.poll(async () => {
      const items = await listDriveFolder(context, origin, notesFolder!.id);
      return items.some((item) => item.name === 'Receipt.txt') && items.some((item) => item.name === 'OwnedNote.md');
    }).toBe(true);

    await page.goto('/drive?folder=' + encodeURIComponent(reports.id));
    const table = page.getByRole('table', { name: 'Reports list' });
    const standaloneRow = table.getByRole('row').filter({ has: page.getByRole('link', { name: 'Standalone.md', exact: true }) });
    await expect(standaloneRow).toBeVisible();
    await standaloneRow.getByRole('cell').nth(1).click();
    await page.getByRole('button', { name: 'Details', exact: true }).click();

    const details = page.getByRole('complementary', { name: 'Details' });
    const contentPill = details.getByTestId('drive-details-content-tag-from-doc');
    await expect(contentPill).toBeVisible();
    await expect(contentPill).toHaveAttribute('data-source', 'content');
    await expect(contentPill).toHaveAttribute('title', 'From document text — edit Markdown to remove');
    await expect(details.getByTestId('drive-details-tag-remove-from-doc')).toHaveCount(0);

    // Add and remove an explicit DB tag on Standalone.md and confirm file bytes stay untouched.
    const tagInput = details.getByTestId('drive-details-tag-input');
    await tagInput.click();
    await tagInput.fill('db-only');
    await tagInput.press('Enter');
    await expect(details.getByTestId('drive-details-tag-db-only')).toBeVisible();
    expect(await readFile(standalonePath, 'utf8')).toBe(originalBytes);

    await details.getByTestId('drive-details-tag-remove-db-only').click();
    await expect(details.getByTestId('drive-details-tag-db-only')).toHaveCount(0);
    await expect(contentPill).toBeVisible();
    expect(await readFile(standalonePath, 'utf8')).toBe(originalBytes);

    // Verify Note Folder Markdown disables Drive tag editing while non-Markdown files inside Notes allow it.
    await page.goto('/drive?folder=' + encodeURIComponent(notesFolder!.id));
    const notesTable = page.getByRole('table', { name: 'Notes list' });
    const ownedNoteRow = notesTable.getByRole('row').filter({ has: page.getByRole('link', { name: 'OwnedNote.md', exact: true }) });
    await ownedNoteRow.getByRole('cell').nth(1).click();
    await page.getByRole('button', { name: 'Details', exact: true }).click();
    await expect(details.getByTestId('drive-details-tags-notes-owned')).toBeVisible();
    await expect(details.getByTestId('drive-details-tag-input')).toHaveCount(0);

    await ownedNoteRow.click({ button: 'right' });
    await expect(page.getByRole('menuitem', { name: 'Tag…', exact: true })).toBeDisabled();
    await page.keyboard.press('Escape');

    const receiptRow = notesTable.getByRole('row').filter({ has: page.getByRole('link', { name: 'Receipt.txt', exact: true }) });
    await receiptRow.getByRole('cell').nth(1).click();
    await expect(details.getByTestId('drive-details-tag-input')).toBeVisible();
    await details.getByTestId('drive-details-tag-input').fill('receipt');
    await details.getByTestId('drive-details-tag-input').press('Enter');
    await expect(details.getByTestId('drive-details-tag-receipt')).toBeVisible();
  });

  test('refreshes Drive tags live via SSE without resetting cursor or content in an open Drive Markdown editor', async ({ page, context, origin, dataDir }) => {
    const workspaceRoot = join(dataDir, 'storage', 'users', 'drive-smoke');
    const docPath = join(workspaceRoot, 'Files', 'Reports', 'LiveDoc.md');
    await writeFile(docPath, '# Live Doc\n\nAlpha line stays put.\nSecond line here.\n');

    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    const { reports } = await findReportsFolder(context, origin);

    let liveDoc: components['schemas']['Item'] | undefined;
    await expect.poll(async () => {
      const items = await listDriveFolder(context, origin, reports.id);
      liveDoc = items.find((item) => item.name === 'LiveDoc.md');
      return Boolean(liveDoc);
    }).toBe(true);

    // 1. Live SSE refresh on Drive list row and Details inspector.
    await page.goto('/drive?folder=' + encodeURIComponent(reports.id));
    const table = page.getByRole('table', { name: 'Reports list' });
    const docRow = table.getByRole('row').filter({ has: page.getByRole('link', { name: 'LiveDoc.md', exact: true }) });
    await expect(docRow).toBeVisible();
    await docRow.getByRole('cell').nth(1).click();
    await page.getByRole('button', { name: 'Details', exact: true }).click();
    const details = page.getByRole('complementary', { name: 'Details' });
    await expect(details).toBeVisible();

    const firstPut = await context.request.put(`${origin}/api/v1/drive/items/${liveDoc!.id}/tags`, {
      data: { tags: ['sse-live'] },
      headers: { Origin: origin },
    });
    expect(firstPut.ok()).toBe(true);

    await expect(docRow.getByTestId(`drive-item-tags-${liveDoc!.id}`)).toContainText('#sse-live');
    await expect(details.getByTestId('drive-details-tag-sse-live')).toBeVisible();

    // 2. Open LiveDoc.md in Drive's embedded Markdown editor and confirm a tag-only
    // SSE item.changed event does not reload content or reset cursor position.
    await docRow.getByRole('link', { name: 'LiveDoc.md', exact: true }).click();
    const editorContent = page.locator('.notes-editor-surface .cm-content');
    await expect(editorContent).toBeVisible();
    await expect(editorContent).toContainText('Alpha line stays put.');

    // Place cursor at the end of "Alpha line stays put." and type an unsaved edit.
    const lineLocator = editorContent.locator('.cm-line', { hasText: 'Alpha line stays put.' });
    await lineLocator.click();
    await page.keyboard.press('End');
    await page.keyboard.type(' EDITED');
    await expect(editorContent).toContainText('Alpha line stays put. EDITED');

    // Trigger a tag-only SSE item.changed event while the editor is open and wait
    // strictly for the GET /api/v1/notes/{id} refresh that runs AFTER the PUT.
    let tagPutDispatched = false;
    const noteRefreshDone = page.waitForResponse(
      (res) => tagPutDispatched && res.url().includes(`/api/v1/notes/${liveDoc!.id}`) && res.request().method() === 'GET' && res.status() === 200,
    );
    tagPutDispatched = true;
    const secondPut = await context.request.put(`${origin}/api/v1/drive/items/${liveDoc!.id}/tags`, {
      data: { tags: ['sse-live', 'sse-second'] },
      headers: { Origin: origin },
    });
    expect(secondPut.ok()).toBe(true);
    await noteRefreshDone;

    // Type one more character: if cursor position stayed intact, it lands right after "EDITED".
    await page.keyboard.type('!');
    await expect(editorContent).toContainText('Alpha line stays put. EDITED!');

    // Verify the tag-only SSE update really refreshed the Drive tag state once we go back.
    await page.getByRole('link', { name: 'Back to folder', exact: true }).click();
    await expect(docRow.getByTestId(`drive-item-tags-${liveDoc!.id}`)).toContainText('#sse-second');
  });

  test('browses Drive tags from App Drawer and phone sheet, renders /drive?tags= filtered view with parent paths and active bar, and clicks List/Grid/search pills', async ({ page, context, origin, dataDir }) => {
    const workspaceRoot = join(dataDir, 'storage', 'users', 'drive-smoke');
    const designDir = join(workspaceRoot, 'Files', 'Design');
    await mkdir(designDir, { recursive: true });
    await writeFile(join(workspaceRoot, 'Files', 'Reports', 'AlphaPlan.txt'), 'alpha plan');
    await writeFile(join(workspaceRoot, 'Files', 'Reports', 'GammaMemo.txt'), 'gamma memo');
    await writeFile(join(designDir, 'BetaMock.txt'), 'beta mock');

    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');
    const { files, reports } = await findReportsFolder(context, origin);

    let alphaPlan: components['schemas']['Item'] | undefined;
    let gammaMemo: components['schemas']['Item'] | undefined;
    let designFolder: components['schemas']['Item'] | undefined;
    let betaMock: components['schemas']['Item'] | undefined;
    await expect.poll(async () => {
      const reportItems = await listDriveFolder(context, origin, reports.id);
      alphaPlan = reportItems.find((item) => item.name === 'AlphaPlan.txt');
      gammaMemo = reportItems.find((item) => item.name === 'GammaMemo.txt');
      const fileItems = await listDriveFolder(context, origin, files.id);
      designFolder = fileItems.find((item) => item.name === 'Design' && item.kind === 'folder');
      if (designFolder) {
        const designItems = await listDriveFolder(context, origin, designFolder.id);
        betaMock = designItems.find((item) => item.name === 'BetaMock.txt');
      }
      return Boolean(alphaPlan && gammaMemo && designFolder && betaMock);
    }).toBe(true);

    const putTags = async (itemID: string, tags: string[]) => {
      const res = await context.request.put(`${origin}/api/v1/drive/items/${itemID}/tags`, {
        data: { tags },
        headers: { Origin: origin },
      });
      expect(res.ok()).toBe(true);
    };

    // Seed 12 tags total so count-sorting + top 10 + Show more / Show less are exercised:
    // popular(3), alpha(2), beta(2), plus 9 count-1 tags (z-rare sorts after top 10).
    await putTags(alphaPlan!.id, ['popular', 'alpha', 'extra-01', 'extra-02', 'extra-03']);
    await putTags(gammaMemo!.id, ['popular', 'alpha', 'extra-04', 'extra-05', 'extra-06', 'z-rare']);
    await putTags(betaMock!.id, ['popular', 'beta', 'extra-07', 'extra-08']);
    await putTags(designFolder!.id, ['beta']);

    // 1. Desktop App Drawer: collapsible Tags pill cloud, count-sorted top 10 + Show more / Show less.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/drive');

    const tagBrowser = page.getByTestId('drive-tag-browser');
    await expect(tagBrowser).toBeVisible();
    await expect(tagBrowser).not.toHaveAttribute('open', '');
    await tagBrowser.locator('summary').click();
    await expect(tagBrowser).toHaveAttribute('open', '');

    const pillGroup = tagBrowser.getByTestId('drive-tag-pills');
    const pills = pillGroup.locator('.tag-browser-pill');
    await expect(pills).toHaveCount(10);
    await expect(pills.nth(0)).toHaveAccessibleName('#popular 3');
    await expect(pills.nth(1)).toHaveAccessibleName('#alpha 2');
    await expect(pills.nth(2)).toHaveAccessibleName('#beta 2');

    await tagBrowser.getByRole('button', { name: 'Show more', exact: true }).click();
    await expect(pills).toHaveCount(12);
    await expect(pillGroup.getByTestId('drive-side-tag-z-rare')).toBeVisible();

    // Select #z-rare (below rank 10), then collapse back to top 10 and confirm active URL tag stays visible.
    await pillGroup.getByTestId('drive-side-tag-z-rare').click();
    await expect(page).toHaveURL(/\/drive\?.*tags=.*z-rare/);
    await tagBrowser.getByRole('button', { name: 'Show less', exact: true }).click();
    await expect(pillGroup.getByTestId('drive-side-tag-z-rare')).toBeVisible();
    await expect(pillGroup.getByTestId('drive-side-tag-z-rare')).toHaveAttribute('aria-pressed', 'true');
    // Untoggle #z-rare to return cleanly to Drive.
    await pillGroup.getByTestId('drive-side-tag-z-rare').click();
    await expect(page).toHaveURL(/\/drive$/);

    // 2. Plain-click OR toggle for #alpha and #beta -> whole-Drive /drive?tags=... filtered view.
    await pillGroup.getByTestId('drive-side-tag-alpha').click();
    await expect(page).toHaveURL(/\/drive\?.*tags=.*alpha/);
    await expect(page.getByRole('heading', { name: 'Tagged', exact: true })).toBeVisible();

    const activeBar = page.getByTestId('drive-active-tags');
    await expect(activeBar.getByRole('button', { name: 'Remove tag #alpha', exact: true })).toBeVisible();
    const resultsTable = page.getByRole('table', { name: 'Drive search results' });
    await expect(resultsTable.getByRole('link', { name: 'AlphaPlan.txt', exact: true })).toBeVisible();
    await expect(resultsTable.getByRole('link', { name: 'GammaMemo.txt', exact: true })).toBeVisible();
    await expect(resultsTable.getByRole('link', { name: 'BetaMock.txt', exact: true })).toHaveCount(0);

    // Parent folder path and compact .tag-pill badges appear on search result rows.
    const alphaHitRow = resultsTable.getByRole('row').filter({ has: page.getByRole('link', { name: 'AlphaPlan.txt', exact: true }) });
    await expect(alphaHitRow).toContainText('All files › Files › Reports');
    await expect(alphaHitRow.getByTestId(`drive-item-tags-${alphaPlan!.id}`)).toContainText('#alpha');

    // Plain-click #beta (no Cmd/Ctrl) adds OR tag to the filter and surfaces items from other folders + tagged folder.
    await pillGroup.getByTestId('drive-side-tag-beta').click();
    await expect(activeBar.getByRole('button', { name: 'Remove tag #alpha', exact: true })).toBeVisible();
    await expect(activeBar.getByRole('button', { name: 'Remove tag #beta', exact: true })).toBeVisible();
    await expect(resultsTable.getByRole('link', { name: 'AlphaPlan.txt', exact: true })).toBeVisible();
    await expect(resultsTable.getByRole('link', { name: 'BetaMock.txt', exact: true })).toBeVisible();
    await expect(resultsTable.getByRole('link', { name: 'Design', exact: true })).toBeVisible();

    const betaHitRow = resultsTable.getByRole('row').filter({ has: page.getByRole('link', { name: 'BetaMock.txt', exact: true }) });
    await expect(betaHitRow).toContainText('All files › Files › Design');

    // Sorting works in /drive?tags=... view.
    await page.getByLabel('Sort results').selectOption('name');
    await expect(page).toHaveURL(/sort=name/);
    await expect(resultsTable.getByRole('link', { name: 'AlphaPlan.txt', exact: true })).toBeVisible();

    // Clicking a compact .tag-pill on a search result row switches directly to /drive?tags=<tag>.
    await betaHitRow.getByTestId(`drive-item-tags-${betaMock!.id}`).getByRole('button', { name: '#beta', exact: true }).click();
    await expect(page).toHaveURL(/\/drive\?.*tags=.*beta/);
    await expect(activeBar.getByRole('button', { name: 'Remove tag #alpha', exact: true })).toHaveCount(0);
    await expect(activeBar.getByRole('button', { name: 'Remove tag #beta', exact: true })).toBeVisible();

    // Remove individual tag via × button and test Clear tags.
    await pillGroup.getByTestId('drive-side-tag-alpha').click();
    await expect(activeBar.getByRole('button', { name: 'Remove tag #alpha', exact: true })).toBeVisible();
    await activeBar.getByRole('button', { name: 'Remove tag #beta', exact: true }).click();
    await expect(activeBar.getByRole('button', { name: 'Remove tag #beta', exact: true })).toHaveCount(0);
    await expect(activeBar.getByRole('button', { name: 'Remove tag #alpha', exact: true })).toBeVisible();

    await activeBar.getByRole('button', { name: 'Clear tags', exact: true }).click();
    await expect(page).toHaveURL(/\/drive$/);

    // 3. Backward-compatible singular ?tag= URL param loads the filtered view.
    await page.goto('/drive?tag=beta');
    await expect(activeBar.getByRole('button', { name: 'Remove tag #beta', exact: true })).toBeVisible();
    await expect(resultsTable.getByRole('link', { name: 'BetaMock.txt', exact: true })).toBeVisible();

    // 4. Clickable .tag-pill on Drive List row and Grid card navigates to /drive?tags=<tag>.
    await page.goto('/drive?folder=' + encodeURIComponent(reports.id));
    const reportsTable = page.getByRole('table', { name: 'Reports list' });
    const alphaListRow = reportsTable.getByRole('row').filter({ has: page.getByRole('link', { name: 'AlphaPlan.txt', exact: true }) });
    await alphaListRow.getByTestId(`drive-item-tags-${alphaPlan!.id}`).getByRole('button', { name: '#alpha', exact: true }).click();
    await expect(page).toHaveURL(/\/drive\?.*tags=.*alpha/);
    await expect(activeBar.getByRole('button', { name: 'Remove tag #alpha', exact: true })).toBeVisible();

    await page.goto('/drive?folder=' + encodeURIComponent(reports.id));
    await page.getByRole('button', { name: 'View', exact: true }).click();
    await page.getByRole('menuitemradio', { name: 'Grid', exact: true }).first().click();
    const reportsGrid = page.getByRole('list', { name: 'Reports grid' });
    const alphaCard = reportsGrid.getByRole('listitem').filter({ has: page.getByRole('link', { name: 'AlphaPlan.txt', exact: true }) });
    await alphaCard.getByTestId(`drive-item-tags-${alphaPlan!.id}`).getByRole('button', { name: '#alpha', exact: true }).click();
    await expect(page).toHaveURL(/\/drive\?.*tags=.*alpha/);
    await expect(activeBar.getByRole('button', { name: 'Remove tag #alpha', exact: true })).toBeVisible();

    // Switch back to List view before phone check.
    await page.goto('/drive?folder=' + encodeURIComponent(reports.id));
    await page.getByRole('button', { name: 'View', exact: true }).click();
    await page.getByRole('menuitemradio', { name: 'List', exact: true }).first().click();

    // 5. Phone viewport (< 768px): collapsible Tags pill cloud inside Drive views sheet + filtered view without overflow.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/drive');
    await page.getByRole('button', { name: 'Drive views', exact: true }).click();
    const viewsSheet = page.getByTestId('drive-views');
    await expect(viewsSheet).toBeVisible();
    const phoneTagBrowser = viewsSheet.getByTestId('drive-tag-browser');
    await phoneTagBrowser.locator('summary').click();
    await phoneTagBrowser.getByTestId('drive-side-tag-beta').click();
    await expect(page).toHaveURL(/\/drive\?.*tags=.*beta/);
    await viewsSheet.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(viewsSheet).toHaveCount(0);

    await expect(page.getByTestId('drive-active-tags').getByRole('button', { name: 'Remove tag #beta', exact: true })).toBeVisible();
    const phoneResults = page.getByRole('table', { name: 'Drive search results' });
    await expect(phoneResults.getByRole('link', { name: 'BetaMock.txt', exact: true })).toBeVisible();
    await expect(phoneResults).toContainText('All files › Files › Design');
    const overflowsHorizontally = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    expect(overflowsHorizontally).toBe(false);
  });
});
