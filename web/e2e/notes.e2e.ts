import { mkdir, readFile, readdir, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { admin, expect, newTestContext, openUserMenu, post, regularUser, searchIn, test } from './instance';
import type { components } from '../src/api/schema';

test.describe('Notes and standalone Drive Markdown', () => {
  test.use({ driveSeed: admin });

  test('shows the protected Notes tree and persists nested navigation, pins, and view preferences', async ({ page, context, origin, dataDir }) => {
    const workspaceRoot = join(dataDir, 'storage', 'users', 'drive-smoke');
    const vault = join(workspaceRoot, 'Notes', 'Projects');
    await mkdir(join(vault, 'Ideas'), { recursive: true });
    await mkdir(join(vault, 'Ideas', '.obsidian'), { recursive: true });
    await writeFile(join(vault, 'Ideas', 'Alpha.md'), '# Alpha\n');
    const zuluContent = '---\nprivate: frontmatter\n---\n# Zulu\n\nAn **ordinary** note preview.\n';
    await writeFile(join(vault, 'Ideas', 'Zulu.md'), zuluContent);
    await writeFile(join(vault, 'Ideas', '.obsidian', 'Ignored.md'), '# Ignore me\n');
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');

    await page.goto('/notes');
    const tree = page.getByRole('navigation', { name: 'Note Folders' });
    const list = page.getByRole('navigation', { name: 'Notes list' });
    const heading = page.getByTestId('notes-list-pane').getByRole('heading', { level: 2 });
    // Resuming the newest note in Notes/Projects/Ideas reveals Projects and Ideas.
    await expect(page.getByTestId('note-editor-pane')).toBeVisible();
    await tree.getByRole('button', { name: 'Projects', exact: true }).click();
    await tree.getByRole('button', { name: 'Ideas', exact: true }).click();
    await expect(heading).toHaveText('Ideas');
    await expect(list.getByRole('link', { name: /^Alpha/ })).toBeVisible();
    await expect(tree.getByRole('button', { name: 'Ideas', exact: true }).locator('.notes-count')).toHaveText('2');
    await expect(page.getByText('Ignored')).toHaveCount(0);
    // Folders hold folders only; notes are in the list.
    await expect(tree.getByRole('link')).toHaveCount(0);

    await page.getByRole('button', { name: 'View options' }).click();
    await page.getByRole('menuitemradio', { name: 'Title' }).click();
    await list.getByRole('button', { name: 'Pin Zulu', exact: true }).click();
    await expect(list.locator('.notes-list-title')).toHaveText(['Zulu', 'Alpha']);
    await page.getByRole('button', { name: 'View options' }).click();
    await page.getByRole('menuitemradio', { name: 'Comfortable' }).click();
    await expect(page.getByTestId('notes-list')).toHaveAttribute('data-layout', 'comfortable');
    await page.reload();
    await expect(heading).toHaveText('Ideas');
    await page.getByRole('button', { name: 'View options' }).click();
    await expect(page.getByRole('menuitemradio', { name: 'Comfortable' })).toBeChecked();
    await expect(page.getByRole('menuitemradio', { name: 'Title' })).toBeChecked();
    await page.keyboard.press('Escape');
    await expect(list.getByRole('button', { name: 'Unpin Zulu', exact: true })).toBeVisible();
    await expect(list.getByText('An ordinary note preview.')).toBeVisible();
    await expect(list.getByText('private: frontmatter')).toHaveCount(0);
    await list.getByRole('link', { name: /^Zulu/ }).click();
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Projects/Ideas/Zulu.md');

    await page.getByRole('button', { name: /^Move note/ }).click();
    const move = page.getByRole('dialog', { name: 'Move note' });
    await move.getByRole('radiogroup').getByText('Projects', { exact: true }).click();
    await move.getByRole('button', { name: 'Move', exact: true }).click();
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Projects/Zulu.md');
    const notePath = new URL(page.url()).pathname;
    expect(await readFile(join(vault, 'Zulu.md'), 'utf8')).toBe(zuluContent);

    // New folder is named in place, in the selected folder, and opens.
    await page.getByRole('button', { name: 'New folder', exact: true }).click();
    await page.getByRole('textbox', { name: 'New folder name in Ideas' }).fill('Drafts');
    await page.keyboard.press('Enter');
    const drafts = tree.getByRole('button', { name: 'Drafts', exact: true });
    await expect(drafts).toHaveAttribute('aria-current', 'true');
    await expect(heading).toHaveText('Drafts');
    await tree.getByRole('button', { name: 'Ideas', exact: true }).click();
    await list.getByRole('link', { name: /^Alpha/ }).dragTo(drafts);
    await drafts.click();
    await expect(list.getByRole('link', { name: /^Alpha/ })).toBeVisible();
    expect(await readFile(join(vault, 'Ideas', 'Drafts', 'Alpha.md'), 'utf8')).toBe('# Alpha\n');

    await page.goto('/drive');
    await page.getByRole('table', { name: 'All files list' }).getByRole('link', { name: 'Notes', exact: true }).click();
    await page.getByRole('table', { name: 'Notes list' }).getByRole('link', { name: 'Projects', exact: true }).click();
    await page.getByRole('table', { name: 'Projects list' }).getByRole('link', { name: 'Zulu.md', exact: true }).click();
    await expect.poll(() => new URL(page.url()).pathname).toBe(notePath);
    // Opened from Drive, the list shows the note's own folder.
    await expect(heading).toHaveText('Projects');
  });

  test('shows three panes with dated previews, keeps the folder on reload and Back, and folds the folders pane when narrow', async ({ page, context, origin, dataDir }) => {
    const root = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes');
    await mkdir(join(root, 'Work'), { recursive: true });
    await writeFile(join(root, 'Work', 'Plan.md'), '# Plan\n\nShip the onboarding by Friday.\n');
    const edited = new Date('2026-01-15T12:00:00Z');
    await utimes(join(root, 'Work', 'Plan.md'), edited, edited);
    await writeFile(join(root, 'Work', 'Budget.md'), 'Numbers for next year.\n');
    const budgetEdited = new Date('2026-01-16T12:00:00Z');
    await utimes(join(root, 'Work', 'Budget.md'), budgetEdited, budgetEdited);
    await writeFile(join(root, 'Loose.md'), 'A note at the top.\n');
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/notes');
    const tree = page.getByRole('navigation', { name: 'Note Folders' });
    const list = page.getByRole('navigation', { name: 'Notes list' });
    const heading = page.getByTestId('notes-list-pane').getByRole('heading', { level: 2 });
    await expect(heading).toHaveText('Notes');
    await tree.getByRole('button', { name: 'All notes' }).click();
    await expect(heading).toHaveText('All notes');
    await expect(list.locator('.notes-list-title')).toHaveCount(3);
    await tree.getByRole('button', { name: 'Work', exact: true }).click();
    await expect(heading).toHaveText('Work');
    const plan = list.getByRole('listitem').filter({ hasText: 'Plan' });
    await expect(plan.getByTestId('relative-time')).toHaveAttribute('datetime', edited.toISOString());
    await expect(plan.getByTestId('relative-time')).not.toBeEmpty();
    await expect(plan.locator('.notes-preview')).toHaveText('Ship the onboarding by Friday.');
    await plan.getByRole('link').click();
    await expect(page.getByTestId('note-editor-pane')).toBeVisible();
    const sizes = await page.evaluate(() => ({
      scroll: document.documentElement.scrollWidth,
      client: document.documentElement.clientWidth,
      editor: document.querySelector('[data-testid="note-editor-pane"]')!.getBoundingClientRect().width,
    }));
    expect(sizes.scroll).toBe(sizes.client);
    expect(sizes.editor).toBeGreaterThanOrEqual(640);
    await expect(page.getByTestId('pillar-sidebar')).toBeVisible();
    await expect(page.getByTestId('notes-list-pane').getByRole('searchbox')).toHaveCount(0);

    await page.reload();
    await expect(heading).toHaveText('Work');
    await expect(list.getByRole('link', { name: /^Plan/ })).toHaveAttribute('aria-current', 'page');
    await tree.getByRole('button', { name: 'All notes' }).click();
    await expect(heading).toHaveText('All notes');
    await page.goBack();
    await expect(heading).toHaveText('Work');
    await expect(page.getByTestId('note-editor-pane')).toBeVisible();

    await page.setViewportSize({ width: 1024, height: 768 });
    await expect(page.getByTestId('pillar-sidebar')).toHaveCount(0);
    await page.getByRole('button', { name: 'Folders: Work' }).click();
    const picker = page.getByTestId('notes-folder-picker');
    await picker.getByRole('button', { name: 'Notes', exact: true }).click();
    await expect(picker).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Folders: Notes' })).toBeVisible();
    await expect(list.getByRole('link', { name: /^Loose/ })).toBeVisible();
  });

  test('pins a note under a Pinned header with one click and keeps keyboard focus on it', async ({ page, context, origin, dataDir }) => {
    const folder = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes', 'Pins');
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'Alpha.md'), '# Alpha\n');
    await writeFile(join(folder, 'Bravo.md'), '# Bravo\n');
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');

    await page.goto('/notes');
    await page.getByRole('navigation', { name: 'Note Folders' }).getByRole('button', { name: 'Pins', exact: true }).click();
    const list = page.getByRole('navigation', { name: 'Notes list' });
    await expect(list.getByRole('link', { name: /^Bravo/ })).toBeVisible();
    // Nothing pinned: no Pinned header, and the pin waits for hover or focus.
    await expect(list.getByRole('heading', { name: 'Pinned' })).toHaveCount(0);
    const pinBravo = list.getByRole('button', { name: 'Pin Bravo', exact: true });
    await page.mouse.move(0, 0);
    await expect(pinBravo).toHaveCSS('opacity', '0');
    await list.getByRole('link', { name: /^Bravo/ }).hover();
    await expect(pinBravo).toHaveCSS('opacity', '1');

    await pinBravo.focus();
    await page.keyboard.press('Enter');
    const pinnedGroup = list.getByRole('region', { name: 'Pinned' });
    await expect(pinnedGroup.getByRole('link')).toHaveCount(1);
    await expect(pinnedGroup.getByRole('link', { name: /^Bravo/ })).toBeVisible();
    await expect(list.getByRole('region', { name: 'Notes' }).getByRole('link', { name: /^Alpha/ })).toBeVisible();
    const unpinBravo = pinnedGroup.getByRole('button', { name: 'Unpin Bravo', exact: true });
    await expect(unpinBravo).toBeFocused();
    // A pinned note's pin stays visible without hover.
    await page.mouse.move(0, 0);
    await page.getByRole('navigation', { name: 'Note Folders' }).getByRole('button', { name: 'Pins', exact: true }).focus();
    await expect(unpinBravo).toHaveCSS('opacity', '1');
    // At rest the pin keeps the row's end, so the text runs up to it with no gap for a hidden ⋯.
    const bravoRow = pinnedGroup.locator('.notes-list-row');
    const [rowBox, pinBox] = [await bravoRow.boundingBox(), await unpinBravo.boundingBox()];
    expect(rowBox!.x + rowBox!.width - (pinBox!.x + pinBox!.width)).toBeLessThanOrEqual(8);

    await unpinBravo.focus();
    await page.keyboard.press('Enter');
    await expect(list.getByRole('heading', { name: 'Pinned' })).toHaveCount(0);
    await expect(list.getByRole('button', { name: 'Pin Bravo', exact: true })).toBeFocused();
  });

  test('deletes a note from the toolbar or the Delete key, brings it back with Undo, and offers the same actions on right-click', async ({ page, context, origin, dataDir }) => {
    const folder = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes', 'Trashy');
    await mkdir(folder, { recursive: true });
    for (const title of ['Alpha', 'Bravo', 'Charlie']) await writeFile(join(folder, `${title}.md`), `Body of ${title}\n`);
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');
    await page.setViewportSize({ width: 1440, height: 900 });

    await page.goto('/notes');
    await page.getByRole('navigation', { name: 'Note Folders' }).getByRole('button', { name: 'Trashy', exact: true }).click();
    const list = page.getByRole('navigation', { name: 'Notes list' });
    const titles = () => list.locator('[data-note-id] .notes-list-title').allTextContents();
    await expect(list.getByRole('link')).toHaveCount(3);

    // The ⋯ menu works from the keyboard: it opens on Enter, arrows move, Escape returns to its button.
    const bravoMenu = list.getByRole('button', { name: 'Actions for Bravo', exact: true });
    await bravoMenu.focus();
    await page.keyboard.press('Enter');
    const menu = page.getByRole('menu', { name: 'Actions for Bravo' });
    await expect(menu.getByRole('menuitem')).toHaveText(['Pin', 'Rename', 'Duplicate', 'Move…', 'Share', 'Show in Drive', 'Add to Tasks: New task', 'Add to a task…', 'Move to Trash']);
    // The menu names its note, and the note's row stays marked while it is open.
    await expect(menu.locator('.notes-menu-heading')).toHaveText('Bravo');
    // CSS locators: an open menu hides the rest of the page from role queries.
    const outline = (title: string) => page.locator('.notes-list-row', { has: page.locator('.notes-list-title', { hasText: new RegExp(`^${title}$`) }) })
      .locator('.notes-list-link').evaluate((link) => getComputedStyle(link).outlineStyle);
    await expect.poll(() => outline('Bravo')).toBe('solid');
    await expect.poll(() => outline('Alpha')).toBe('none');
    // It opens below the row, leaving the row's outline in view.
    const bravoRowBox = await page.locator('.notes-list-row', { has: page.locator('.notes-list-title', { hasText: /^Bravo$/ }) }).boundingBox();
    const menuBox = await menu.boundingBox();
    expect(menuBox!.y).toBeGreaterThanOrEqual(bravoRowBox!.y + bravoRowBox!.height + 3);
    await page.keyboard.press('ArrowDown');
    await expect(menu.getByRole('menuitem', { name: 'Rename' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    await expect(bravoMenu).toBeFocused();
    await bravoMenu.click();
    await menu.getByRole('menuitem', { name: 'Pin' }).click();
    await expect(list.getByRole('region', { name: 'Pinned' }).getByRole('link', { name: /^Bravo/ })).toBeVisible();

    // Deleting the open note is one click; the next note in the list opens.
    await list.getByRole('link', { name: /^Bravo/ }).click();
    const pane = page.getByTestId('note-editor-pane');
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Trashy/Bravo.md');
    const order = await titles();
    const afterBravo = order[order.indexOf('Bravo') + 1];
    await pane.getByRole('button', { name: 'Move to Trash' }).click();
    const toast = page.getByTestId('toast').filter({ hasText: 'Moved "Bravo" to Trash' });
    await expect(toast).toBeVisible();
    await expect(list.getByRole('link', { name: /^Bravo/ })).toHaveCount(0);
    await expect(page.getByTestId('note-path')).toHaveText(`Notes/Trashy/${afterBravo}.md`);
    await expect.poll(() => readdir(folder)).not.toContain('Bravo.md');

    // Undo puts it back in the same folder, still pinned, and opens it again.
    await toast.getByRole('button', { name: 'Undo' }).click();
    await expect(list.getByRole('region', { name: 'Pinned' }).getByRole('link', { name: /^Bravo/ })).toBeFocused();
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Trashy/Bravo.md');
    expect(await readFile(join(folder, 'Bravo.md'), 'utf8')).toBe('Body of Bravo\n');

    // Delete on a focused row moves focus to the next row; Ctrl+Z brings the note back.
    const rows = await titles();
    const victim = rows.find((title) => title !== 'Bravo' && rows.indexOf(title) < rows.length - 1)!;
    const next = rows[rows.indexOf(victim) + 1];
    await list.getByRole('link', { name: new RegExp(`^${victim}`) }).focus();
    await page.keyboard.press('Delete');
    await expect(list.getByRole('link', { name: new RegExp(`^${victim}`) })).toHaveCount(0);
    await expect(list.getByRole('link', { name: new RegExp(`^${next}`) })).toBeFocused();
    await expect(page.getByTestId('toast').filter({ hasText: `Moved "${victim}" to Trash` })).toBeVisible();
    await page.keyboard.press('ControlOrMeta+z');
    await expect(list.getByRole('link', { name: new RegExp(`^${victim}`) })).toBeFocused();
    await expect.poll(() => readdir(folder)).toContain(`${victim}.md`);

    // Delete inside the editor edits text and never deletes the note.
    const editor = page.getByRole('textbox', { name: 'Note editor' });
    await editor.click();
    await page.keyboard.press('Control+Home');
    await page.keyboard.press('Delete');
    await expect(list.getByRole('link')).toHaveCount(3);
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Trashy/Bravo.md');

    // Delete from a row's ⋯ menu also moves focus to the next row.
    const menuRows = await titles();
    const menuVictim = menuRows[menuRows.length - 2];
    await list.getByRole('button', { name: `Actions for ${menuVictim}`, exact: true }).click();
    await page.getByRole('menu', { name: `Actions for ${menuVictim}` }).getByRole('menuitem', { name: 'Move to Trash' }).click();
    await expect(list.getByRole('link', { name: new RegExp(`^${menuRows.at(-1)}`) })).toBeFocused();
    await page.keyboard.press('ControlOrMeta+z');
    await expect(list.getByRole('link', { name: new RegExp(`^${menuVictim}`) })).toBeFocused();

    // Shift+right-click on a note row lets the browser's native menu through without opening Outpost's menu.
    const charlieLink = list.getByRole('link', { name: /^Charlie/ });
    await charlieLink.click({ button: 'right', modifiers: ['Shift'] });
    const contextMenu = page.getByRole('menu', { name: 'Actions for Charlie' });
    await expect(contextMenu).toHaveCount(0);
    await expect(list.locator('li', { hasText: 'Charlie' })).not.toHaveAttribute('data-menu-target');
    expect(await charlieLink.evaluate((el) => el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, shiftKey: true })))).toBe(true);

    // Right-click inside the note editor body lets the browser's native menu through.
    await editor.click({ button: 'right' });
    await expect(page.getByRole('menu')).toHaveCount(0);
    expect(await editor.evaluate((el) => el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })))).toBe(true);

    // Right-click on a row offers the same actions; Duplicate opens the copy.
    await charlieLink.click({ button: 'right' });
    await expect(contextMenu.getByRole('menuitem')).toHaveText(['Pin', 'Rename', 'Duplicate', 'Move…', 'Share', 'Show in Drive', 'Add to Tasks: New task', 'Add to a task…', 'Move to Trash']);
    await expect(contextMenu.locator('.notes-menu-heading')).toHaveText('Charlie');
    await expect.poll(() => outline('Charlie')).toBe('solid');
    await contextMenu.getByRole('menuitem', { name: 'Duplicate' }).click();
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Trashy/Charlie copy.md');
    await expect(list.getByRole('link')).toHaveCount(4);
    expect(await readFile(join(folder, 'Charlie copy.md'), 'utf8')).toBe('Body of Charlie\n');

    // Rename from a row's menu opens that note with its title selected; right-clicking the title field keeps the native menu.
    await list.getByRole('button', { name: 'Actions for Alpha', exact: true }).click();
    await page.getByRole('menu', { name: 'Actions for Alpha' }).getByRole('menuitem', { name: 'Rename' }).click();
    const titleInput = page.getByTestId('note-title-input');
    await expect(titleInput).toBeFocused();
    expect(await titleInput.evaluate((el) => el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })))).toBe(true);
    await expect(page.getByRole('menu')).toHaveCount(0);
    await page.keyboard.type('Apple');
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Trashy/Apple.md');

    // When the title is the body's heading, Rename selects the heading's text.
    await mkdir(join(folder, '..', 'Titled'), { recursive: true });
    await writeFile(join(folder, '..', 'Titled', 'Delta.md'), '  # Delta #\n\nBody\n');
    await post(context, origin, '/drive/rescan');
    await page.getByRole('navigation', { name: 'Note Folders' }).getByRole('button', { name: 'Titled', exact: true }).click();
    await list.getByRole('link', { name: /^Delta/ }).click();
    await expect(titleInput).toBeHidden();
    await pane.getByRole('button', { name: 'Actions for Delta', exact: true }).click();
    await page.getByRole('menu', { name: 'Actions for Delta' }).getByRole('menuitem', { name: 'Rename' }).click();
    await expect(editor).toBeFocused();
    await expect.poll(() => page.evaluate(() => getSelection()?.toString())).toBe('Delta');
    await page.keyboard.type('Echo');
    await list.getByRole('link', { name: /^Delta/ }).focus();
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Titled/Echo.md');
  });

  test('lists notes deleted from Notes under Recently deleted, restores one to its folder, and deletes one for good', async ({ page, browser, context, origin, dataDir }) => {
    const home = join(dataDir, 'storage', 'users', 'drive-smoke');
    await mkdir(join(home, 'Notes', 'Work'), { recursive: true });
    await writeFile(join(home, 'Notes', 'Work', 'Gone.md'), 'Gone body\n');
    await writeFile(join(home, 'Notes', 'Old.md'), 'Old body\n');
    await writeFile(join(home, 'Notes', 'Keep.md'), 'Keep body\n');
    await writeFile(join(home, 'Outside.md'), 'Not a note\n');
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');

    type Listing = components['schemas']['Listing'];
    async function itemAt(path: string) {
      let parent: string | undefined;
      let id = '';
      for (const name of path.split('/')) {
        const response = await context.request.get(`${origin}/api/v1/drive/items${parent ? `?parent_id=${parent}` : ''}`);
        await expect(response).toBeOK();
        const listing = await response.json() as Listing;
        id = listing.items!.find((item) => item.name === name)!.id;
        parent = id;
      }
      return id;
    }
    const ids = await Promise.all(['Notes/Work/Gone.md', 'Notes/Old.md', 'Outside.md'].map(itemAt));
    await expect(await context.request.post(`${origin}/api/v1/drive/trash`, { data: { item_ids: ids }, headers: { Origin: origin } })).toBeOK();

    // Desktop: the row below the folders and tags opens the list.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/notes?in=all');
    await page.getByRole('navigation', { name: 'Notes list' }).getByRole('link', { name: /^Keep/ }).click();
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Keep.md');
    const keepPath = new URL(page.url()).pathname;
    const opener = page.getByTestId('notes-folders-pane').getByRole('button', { name: 'Trash', exact: true });
    await opener.click();
    await expect(page).toHaveURL(/\/notes\?in=deleted$/);
    // The open note closes, so nothing live sits beside the deleted notes.
    await expect(page.getByTestId('note-editor-pane')).toHaveCount(0);
    await expect(page.locator('.notes-empty-surface').getByText('No note open')).toBeVisible();
    await expect(opener).toHaveAttribute('aria-current', 'true');
    // So does a link that names a note inside Recently deleted.
    await page.goto(`${keepPath}?in=deleted`);
    await expect(page).toHaveURL(/\/notes\?in=deleted$/);
    await expect(page.locator('.notes-empty-surface').getByText('No note open')).toBeVisible();
    await expect(page.getByTestId('note-editor-pane')).toHaveCount(0);
    // New folder stays in reach; view options don't apply here.
    await expect(page.getByTestId('notes-folders-pane').getByRole('button', { name: /^New folder/ })).toBeVisible();
    await expect(page.getByRole('button', { name: 'View options' })).toHaveCount(0);
    const deleted = page.getByTestId('notes-deleted-list');
    // Both went in one go, so their order is not fixed.
    await expect(deleted.locator('.notes-list-title')).toHaveCount(2);
    await expect(deleted.locator('.notes-list-title').filter({ hasText: 'Old' })).toBeVisible();
    await expect(deleted.locator('.notes-list-title').filter({ hasText: 'Gone' })).toBeVisible();
    await expect(deleted).not.toContainText('Outside');
    await expect(deleted.getByText('from Work')).toBeVisible();
    await expect(deleted.getByText(/^\d+ days left$/).first()).toBeVisible();
    await expect(page.getByText(/Deleted notes stay here for \d+ days/)).toBeVisible();

    // Phone: delete a note in Notes, find it through the folders screen, and restore it to its folder.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/notes');
    const list = page.getByRole('navigation', { name: 'Notes list' });
    await list.getByRole('link', { name: /^Keep/ }).focus();
    await page.keyboard.press('Delete');
    await expect(page.getByTestId('toast').filter({ hasText: 'Moved "Keep" to Trash' })).toBeVisible();
    await page.getByRole('button', { name: 'Folders', exact: true }).click();
    await page.getByTestId('notes-folders-pane').getByRole('button', { name: 'Trash', exact: true }).click();
    await expect(deleted.locator('.notes-list-title')).toHaveCount(3);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    // On coarse touch pointers, Restore and Delete permanently are full-size 44px targets apart from each other.
    const touchContext = await newTestContext(browser, {
      baseURL: origin,
      serviceWorkers: 'block',
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
    });
    try {
      await post(touchContext, origin, '/auth/login', { identifier: admin.email, password: admin.password });
      const touchPage = await touchContext.newPage();
      await touchPage.goto('/notes?in=deleted');
      const touchDeleted = touchPage.getByTestId('notes-deleted-list');
      const restoreBox = (await touchDeleted.getByRole('button', { name: 'Restore Keep' }).boundingBox())!;
      const purgeBox = (await touchDeleted.getByRole('button', { name: 'Delete Keep permanently' }).boundingBox())!;
      for (const box of [restoreBox, purgeBox]) expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
      expect(purgeBox.x - (restoreBox.x + restoreBox.width)).toBeGreaterThanOrEqual(12);
    } finally {
      await touchContext.close();
    }
    await deleted.getByRole('button', { name: 'Restore Keep' }).click();
    await expect(page.getByTestId('toast').filter({ hasText: 'Restored “Keep” to Notes' })).toBeVisible();
    await expect(deleted.locator('.notes-list-title')).toHaveCount(2);
    expect(await readFile(join(home, 'Notes', 'Keep.md'), 'utf8')).toBe('Keep body\n');

    // Desktop again: Restore puts it back in its own folder and offers to open it.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/notes?in=deleted');
    await deleted.getByRole('button', { name: 'Restore Gone' }).click();
    const toast = page.getByTestId('toast').filter({ hasText: 'Restored “Gone” to Work' });
    await expect(toast).toBeVisible();
    await expect(deleted.locator('.notes-list-title')).toHaveText(['Old']);
    expect(await readFile(join(home, 'Notes', 'Work', 'Gone.md'), 'utf8')).toBe('Gone body\n');
    await toast.getByRole('button', { name: 'Open' }).click();
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Work/Gone.md');

    // Delete permanently asks first.
    await page.goto('/notes?in=deleted');
    await page.getByRole('button', { name: 'Delete Old permanently' }).click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toContainText('Delete “Old” permanently?');
    await dialog.getByRole('button', { name: 'Delete permanently' }).click();
    await expect(page.getByText('Trash is empty.')).toBeVisible();
    const trash = await context.request.get(`${origin}/api/v1/drive/trash`);
    const left = (await trash.json() as components['schemas']['TrashListing']).items ?? [];
    expect(left.map((item) => item.original_path)).toEqual(['Outside.md']);
  });

  test('picks up where you left off, makes new notes in the selected folder, drops an empty one, and works from the keyboard', async ({ page, context, origin, dataDir }) => {
    const notes = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes');
    const work = join(notes, 'Work');
    await mkdir(work, { recursive: true });
    const files: [string, string, number][] = [[join(work, 'Alpha.md'), 'Alpha body\n', 3], [join(work, 'Beta.md'), 'Beta body\n', 2], [join(notes, 'Recent.md'), 'Recent body\n', 0]];
    for (const [path, body, hours] of files) {
      await writeFile(path, body);
      const time = new Date(Date.now() - hours * 3600_000);
      await utimes(path, time, time);
    }
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');
    await page.setViewportSize({ width: 1440, height: 900 });

    // First visit: the most recently edited note opens.
    await page.goto('/notes');
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Recent.md');

    // Reloading returns to the same folder and note.
    const folders = page.getByRole('navigation', { name: 'Note Folders' });
    await folders.getByRole('button', { name: 'Work', exact: true }).click();
    const list = page.getByRole('navigation', { name: 'Notes list' });
    await list.getByRole('link', { name: /^Alpha/ }).click();
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Work/Alpha.md');
    await page.goto('/notes');
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Work/Alpha.md');
    await expect(folders.getByRole('button', { name: 'Work', exact: true })).toHaveAttribute('aria-current', 'true');

    // The list works from the keyboard: arrows move, Enter opens.
    // Newest first: Beta, then Alpha.
    await list.getByRole('link', { name: /^Beta/ }).focus();
    await page.keyboard.press('ArrowDown');
    await expect(list.getByRole('link', { name: /^Alpha/ })).toBeFocused();
    await page.keyboard.press('ArrowUp');
    await expect(list.getByRole('link', { name: /^Beta/ })).toBeFocused();
    await page.keyboard.press('End');
    await expect(list.getByRole('link', { name: /^Alpha/ })).toBeFocused();
    await page.keyboard.press('Home');
    await expect(list.getByRole('link', { name: /^Beta/ })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Work/Beta.md');

    // New note goes into the selected folder; left empty, it goes to Trash.
    await page.getByRole('button', { name: 'New note', exact: true }).click();
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Work/Untitled.md');
    await expect.poll(() => readdir(work)).toContain('Untitled.md');
    await list.getByRole('link', { name: /^Alpha/ }).click();
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Work/Alpha.md');
    await expect.poll(() => readdir(work)).toEqual(['Alpha.md', 'Beta.md']);
    await expect.poll(async () => {
      const trash = await context.request.get(`${origin}/api/v1/drive/trash`);
      return ((await trash.json() as components['schemas']['TrashListing']).items ?? []).map((item) => item.original_path);
    }).toEqual(['Notes/Work/Untitled.md']);

    // N makes a note from the list too, and one with writing in it stays.
    await list.getByRole('link', { name: /^Alpha/ }).focus();
    await page.keyboard.press('n');
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Work/Untitled.md');
    const editor = page.getByRole('textbox', { name: 'Note editor' });
    await editor.click();
    await page.keyboard.type('Keep me');
    // Leaving at once still saves the text first, so the note is kept.
    await list.getByRole('link', { name: /^Beta/ }).click();
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Work/Beta.md');
    await expect(list.getByRole('link', { name: /^Untitled/ })).toBeVisible();
    await expect.poll(() => readFile(join(work, 'Untitled.md'), 'utf8').catch(() => '')).toContain('Keep me');

    // The shortcut is listed with the others.
    await page.goto('/settings/shortcuts');
    await expect(page.getByText('New note', { exact: true })).toBeVisible();
  });

  test('offers New note when there are no notes, and renames and deletes a folder from its ⋯ menu with Undo', async ({ page, context, origin, dataDir }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/notes');
    const editorPane = page.locator('.notes-empty-surface');
    await expect(editorPane.getByText('No notes yet')).toBeVisible();
    await editorPane.getByRole('button', { name: 'New note' }).click();
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Untitled.md');

    const notes = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes');
    await mkdir(join(notes, 'Old name'), { recursive: true });
    await writeFile(join(notes, 'Old name', 'Inside.md'), 'Inside body\n');
    await post(context, origin, '/drive/rescan');
    await page.goto('/notes?in=all');
    const folders = page.getByRole('navigation', { name: 'Note Folders' });
    // The top Notes folder has non-destructive actions only; folders inside it also allow Rename, Move, and Delete.
    await folders.getByRole('button', { name: 'Actions for folder Notes', exact: true }).click();
    const notesMenu = page.getByRole('menu', { name: 'Actions for folder Notes' });
    await expect(notesMenu.getByRole('menuitem')).toHaveText(['New note', 'New subfolder', 'Show in Drive']);
    await page.keyboard.press('Escape');
    await expect(notesMenu).toBeHidden();

    await folders.getByRole('button', { name: 'Actions for folder Old name' }).click();
    await page.getByRole('menuitem', { name: 'Rename' }).click();
    const field = folders.getByRole('textbox', { name: 'Rename folder Old name' });
    await expect(field).toBeFocused();
    await field.fill('New name');
    await field.press('Enter');
    await expect(folders.getByRole('button', { name: 'New name', exact: true })).toBeVisible();
    await expect.poll(() => readdir(notes)).toContain('New name');

    // A note open from the folder closes with it, even while the list shows All notes.
    await folders.getByRole('button', { name: 'New name', exact: true }).click();
    await page.getByRole('navigation', { name: 'Notes list' }).getByRole('link', { name: /^Inside/ }).click();
    await expect(page.getByTestId('note-path')).toHaveText('Notes/New name/Inside.md');
    await page.getByTestId('notes-folders-pane').getByRole('button', { name: /^All notes/ }).click();
    await expect(page.getByTestId('note-path')).toHaveText('Notes/New name/Inside.md');
    await folders.getByRole('button', { name: 'Actions for folder New name' }).click();
    await page.getByRole('menuitem', { name: 'Move to Trash' }).click();
    const toast = page.getByTestId('toast').filter({ hasText: 'Moved "New name" to Trash' });
    await expect(toast).toBeVisible();
    await expect(folders.getByRole('button', { name: 'New name', exact: true })).toHaveCount(0);
    await expect.poll(() => readdir(notes)).not.toContain('New name');
    await expect(page.getByTestId('note-path')).toHaveCount(0);
    await toast.getByRole('button', { name: 'Undo' }).click();
    await expect(folders.getByRole('button', { name: 'New name', exact: true })).toBeVisible();
    expect(await readFile(join(notes, 'New name', 'Inside.md'), 'utf8')).toBe('Inside body\n');

    // On a phone the folder list and its menus fit the screen.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/notes?in=all');
    await expect(page.getByRole('navigation', { name: 'Notes list' })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  });

  test('on a phone, goes folders → list → full-screen note and Back returns to the same place', async ({ page, context, origin, dataDir }) => {
    const work = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes', 'Work');
    await mkdir(work, { recursive: true });
    for (let i = 0; i < 30; i++) {
      const path = join(work, `Note ${String(i).padStart(2, '0')}.md`);
      await writeFile(path, `Body of note ${i}.\n`);
      const time = new Date(Date.now() - i * 3600_000);
      await utimes(path, time, time);
    }
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');
    await page.setViewportSize({ width: 390, height: 844 });
    const fits = () => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    const tabBar = page.getByRole('navigation', { name: 'Workspace navigation' });
    // Nothing sits on top of the tab bar's Notes tab.
    const tabBarClear = () => tabBar.getByRole('link', { name: 'Notes' }).evaluate((tab) => {
      const box = tab.getBoundingClientRect();
      return tab.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
    });

    await page.goto('/notes');
    await page.getByRole('button', { name: 'Folders', exact: true }).click();
    const folders = page.getByRole('navigation', { name: 'Note Folders' });
    await expect(folders).toBeVisible();
    await expect(page.getByRole('navigation', { name: 'Notes list' })).toHaveCount(0);
    expect(await fits()).toBe(0);
    expect(await tabBarClear()).toBe(true);
    await folders.getByRole('button', { name: 'Work', exact: true }).click();

    // The list, scrolled down; one tap opens a note over the whole screen.
    const list = page.getByRole('navigation', { name: 'Notes list' });
    const row = list.getByRole('link', { name: /^Note 20/ });
    await row.scrollIntoViewIfNeeded();
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
    const listY = await page.evaluate(() => window.scrollY);
    expect(await fits()).toBe(0);
    expect(await tabBarClear()).toBe(true);
    await row.click();
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Work/Note 20.md');
    await expect(list).toBeHidden();
    await expect(tabBar).toBeHidden();
    expect(await fits()).toBe(0);

    // Back, by the button and by the browser, returns to the list where it was, then to the folders.
    await page.getByRole('button', { name: 'Back to Work' }).click();
    await expect(row).toBeVisible();
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(listY);
    await row.click();
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Work/Note 20.md');
    await page.goBack();
    await expect(row).toBeVisible();
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(listY);
    // Folders steps back to the folders screen this list was opened from.
    await page.getByRole('button', { name: 'Folders', exact: true }).click();
    await expect(folders.getByRole('button', { name: 'Work', exact: true })).toBeVisible();
    await page.goForward();
    await expect(row).toBeVisible();

    // A search survives a trip into a note and back.
    const search = await searchIn(page, 'notes', 'note 7');
    const hits = page.getByRole('region', { name: 'Notes search results' });
    await hits.getByRole('link', { name: /Note 07/ }).click();
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Work/Note 07.md');
    await page.getByRole('button', { name: 'Back to Search' }).click();
    await expect(search).toHaveValue('note 7');
    await expect(hits.getByRole('link', { name: /Note 07/ })).toBeVisible();

    // With the keyboard up (a shorter screen), the header and the line being typed stay in view.
    await hits.getByRole('link', { name: /Note 07/ }).click();
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Work/Note 07.md');
    await page.setViewportSize({ width: 390, height: 420 });
    await page.locator('.cm-line', { hasText: 'Body of note 7.' }).click();
    await page.keyboard.press('End');
    for (let i = 0; i < 25; i++) await page.keyboard.press('Enter');
    await page.keyboard.type('Last line');
    const inView = (box: { y: number; height: number } | null) => box !== null && box.y >= 0 && box.y + box.height <= 420;
    await expect.poll(async () => inView(await page.locator('.cm-line', { hasText: 'Last line' }).boundingBox())).toBe(true);
    expect(inView(await page.getByRole('button', { name: 'Back to Search' }).boundingBox())).toBe(true);
    expect(inView(await page.getByRole('toolbar', { name: 'Formatting', exact: true }).boundingBox())).toBe(true);
    expect(await fits()).toBe(0);
  });

  test('on a phone, shows row and folder menus without hover, pins from a row menu, and keeps no folder marked', async ({ page, browser, context, origin, dataDir }) => {
    const notes = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes');
    await mkdir(join(notes, 'Trip'), { recursive: true });
    await mkdir(join(notes, 'Empty'), { recursive: true });
    for (const title of ['Alpha', 'Bravo']) await writeFile(join(notes, 'Trip', `${title}.md`), `Body of ${title}\n`);
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');

    // Desktop: an empty folder shows no count, in the header or the folders pane.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/notes?in=all');
    const folders = page.getByRole('navigation', { name: 'Note Folders' });
    const emptyFolder = folders.getByRole('button', { name: 'Empty', exact: true });
    await emptyFolder.click();
    await expect(page.locator('#notes-list-heading')).toHaveText('Empty');
    await expect(page.getByText('No notes in this folder')).toBeVisible();
    await expect(page.locator('.notes-list-count')).toHaveCount(0);
    await expect(emptyFolder.locator('.notes-count')).toHaveCount(0);

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/notes?in=all');
    await page.getByRole('button', { name: 'Folders', exact: true }).click();
    await expect(folders).toBeVisible();
    // The folders screen is a list of places to go; none shows as chosen.
    await expect(page.getByTestId('notes-folders-pane').locator('[aria-current]')).toHaveCount(0);
    // A folder's ⋯ shows without hover.
    await page.mouse.move(0, 0);
    await expect(folders.getByRole('button', { name: 'Actions for folder Trip' })).toHaveCSS('opacity', '1');
    await folders.getByRole('button', { name: 'Trip', exact: true }).click();

    // A row's ⋯ shows without hover, and Pin is in its menu.
    const list = page.getByRole('navigation', { name: 'Notes list' });
    const alphaMenu = list.getByRole('button', { name: 'Actions for Alpha', exact: true });
    await expect(alphaMenu).toHaveCSS('opacity', '1');
    await alphaMenu.click();
    await page.getByRole('menu', { name: 'Actions for Alpha' }).getByRole('menuitem', { name: 'Pin' }).click();
    await expect(list.getByRole('region', { name: 'Pinned' }).getByRole('link', { name: /^Alpha/ })).toBeVisible();

    // Touch devices (coarse pointer) keep 44px header targets on a phone note.
    const touchContext = await newTestContext(browser, {
      baseURL: origin,
      serviceWorkers: 'block',
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
    });
    try {
      await post(touchContext, origin, '/auth/login', { identifier: admin.email, password: admin.password });
      const touchPage = await touchContext.newPage();
      await touchPage.goto('/notes?in=all');
      await touchPage.getByRole('navigation', { name: 'Notes list' }).getByRole('link', { name: /^Bravo/ }).tap();
      await expect(touchPage.getByTestId('note-path')).toHaveText('Notes/Trip/Bravo.md');
      await expect(touchPage.getByRole('toolbar', { name: 'Formatting', exact: true })).toBeVisible();
      const sizes = await touchPage.locator('.notes-editor-header .ui-icon-button').evaluateAll((buttons) => buttons
        .filter((button) => button.checkVisibility())
        .map((button) => { const box = button.getBoundingClientRect(); return Math.min(box.width, box.height); }));
      expect(sizes.length).toBeGreaterThan(3);
      for (const size of sizes) expect(size).toBeGreaterThanOrEqual(44);
    } finally {
      await touchContext.close();
    }
  });

  test('moves a note in two clicks from the Notes folders, undoes it, and makes a folder inside the dialog', async ({ page, context, origin, dataDir }) => {
    const root = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes');
    await mkdir(join(root, 'Work', 'Old'), { recursive: true });
    await mkdir(join(root, 'Home'), { recursive: true });
    await writeFile(join(root, 'Work', 'Plan.md'), '# Plan\n\nShip it.\n');
    await writeFile(join(root, 'Home', 'Groceries.md'), '# Groceries\n');
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/notes');
    await page.getByRole('navigation', { name: 'Note Folders' }).getByRole('button', { name: 'Work', exact: true }).click();
    await page.getByRole('navigation', { name: 'Notes list' }).getByRole('link', { name: /^Plan/ }).click();
    const path = page.getByTestId('note-path');
    await expect(path).toHaveText('Notes/Work/Plan.md');
    const noteURL = page.url();
    const toasts = page.getByTestId('toast');

    // The dialog opens on the Notes folders, with the note's folder marked.
    await page.getByRole('button', { name: /^Move note/ }).click();
    const move = page.getByRole('dialog', { name: 'Move note' });
    const folders = move.getByRole('radiogroup', { name: 'Note folders' });
    await expect(folders.getByRole('radio', { name: /^Work/ })).toBeDisabled();
    await expect(folders.getByRole('radio', { name: 'Old', exact: true })).toBeEnabled();
    await expect(move.getByRole('button', { name: 'Move', exact: true })).toBeDisabled();
    // Nothing is picked yet, so Enter on a folder picks it and the second Enter moves.
    await expect(folders.getByRole('radio', { checked: true })).toHaveCount(0);
    await folders.getByRole('radio', { name: 'Old', exact: true }).focus();
    await page.keyboard.press('Enter');
    await expect(folders.getByRole('radio', { name: 'Old', exact: true })).toBeChecked();
    await expect(move).toBeVisible();
    await expect(path).toHaveText('Notes/Work/Plan.md');
    // Two clicks: the folder, then Move.
    await folders.getByText('Home', { exact: true }).click();
    await move.getByRole('button', { name: 'Move', exact: true }).click();
    await expect(move).toBeHidden();
    await expect(path).toHaveText('Notes/Home/Plan.md');
    await expect(toasts).toHaveCount(1);
    await expect(toasts).toContainText('Moved “Plan” to Home');
    await expect.poll(() => readFile(join(root, 'Home', 'Plan.md'), 'utf8')).toBe('# Plan\n\nShip it.\n');
    expect(page.url()).toBe(noteURL);
    await expect(page.getByTestId('note-title-input')).toHaveValue('Plan');

    // Undo puts it back, and the note stays open.
    await toasts.getByRole('button', { name: 'Undo' }).click();
    await expect(path).toHaveText('Notes/Work/Plan.md');
    await expect(toasts).toContainText('Moved “Plan” back');
    await expect.poll(() => readdir(join(root, 'Work'))).toContain('Plan.md');
    expect(page.url()).toBe(noteURL);

    // A double-click moves at once.
    await page.getByRole('button', { name: /^Move note/ }).click();
    await folders.getByText('Old', { exact: true }).dblclick();
    await expect(path).toHaveText('Notes/Work/Old/Plan.md');

    // A new folder is made in the dialog, selected, and Enter moves the note there.
    await page.getByRole('button', { name: /^Move note/ }).click();
    await expect(folders.getByRole('radio', { name: /^Old/ })).toBeDisabled();
    await folders.getByText('Home', { exact: true }).click();
    await move.getByRole('button', { name: 'New folder in Home' }).click();
    await move.getByRole('textbox', { name: 'New folder name in Home' }).fill('Later');
    await page.keyboard.press('Enter');
    const later = folders.getByRole('radio', { name: 'Later', exact: true });
    await expect(later).toBeChecked();
    await expect(later).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(move).toBeHidden();
    await expect(path).toHaveText('Notes/Home/Later/Plan.md');
    await expect(toasts.filter({ hasText: 'Moved “Plan” to Later' })).toBeVisible();

    // A note that is not open moves the same way from its row menu; the open note stays open.
    await page.getByRole('navigation', { name: 'Note Folders' }).getByRole('button', { name: 'Home', exact: true }).click();
    await page.getByRole('navigation', { name: 'Notes list' }).getByRole('button', { name: 'Actions for Groceries' }).click();
    await page.getByRole('menuitem', { name: 'Move…' }).click();
    await expect(folders.getByRole('radio', { name: /^Home/ })).toBeDisabled();
    await folders.getByText('Work', { exact: true }).click();
    await move.getByRole('button', { name: 'Move', exact: true }).click();
    await expect(toasts.filter({ hasText: 'Moved “Groceries” to Work' })).toBeVisible();
    await expect.poll(() => readdir(join(root, 'Work'))).toContain('Groceries.md');
    await expect(path).toHaveText('Notes/Home/Later/Plan.md');

    // The rest of Drive is one step away, and only there.
    await page.getByRole('button', { name: /^Move note/ }).click();
    await move.getByRole('button', { name: 'Other location in Drive…' }).click();
    const drive = page.getByRole('dialog', { name: 'Move to a Drive folder' });
    await expect(drive.getByRole('button', { name: 'Move here' })).toBeVisible();
    await drive.getByRole('button', { name: 'Cancel' }).click();
    await expect(drive).toBeHidden();
    await expect(path).toHaveText('Notes/Home/Later/Plan.md');
  });

  test('shows one title, writes in a proportional reading column, and keeps a heading title byte-identical', async ({ page, context, origin, dataDir }) => {
    const root = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes');
    const sameSource = '# Same name\n\nFirst paragraph of the note.\n\n- [x] Packed the bag\n- [ ] Book the train\n';
    const samePath = join(root, 'Same name.md');
    await writeFile(samePath, sameSource);
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');
    await page.setViewportSize({ width: 1440, height: 900 });

    // A new note: typing a title replaces the empty "Untitled", and it shows once.
    await page.goto('/notes');
    await page.getByTestId('header-new-primary').click();
    const titleInput = page.getByTestId('note-title-input');
    const editor = page.getByRole('textbox', { name: 'Note editor' });
    await expect(titleInput).toBeFocused();
    await expect(editor).toBeVisible();
    await page.keyboard.type('Groceries');
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Groceries.md');
    await expect(titleInput).toHaveValue('Groceries');
    await expect(editor).toBeFocused();
    await page.keyboard.type('- milk');
    await expect(page.getByTestId('note-save-status')).toHaveText('Saved');
    await expect(page.getByTestId('note-editor-pane').getByText('Groceries', { exact: true })).toHaveCount(0);
    await expect(editor.locator('.cm-styled-h1')).toHaveCount(0);

    // Nothing between the title and the body; Properties and Outline wait in Note info.
    await expect(page.getByText(/^Properties/)).toHaveCount(0);
    await expect(page.getByText('Outline & links', { exact: true })).toHaveCount(0);
    const gap = await page.evaluate(() => {
      const title = document.querySelector('.notes-title-form')!.getBoundingClientRect();
      const body = document.querySelector('.cm-content')!.getBoundingClientRect();
      return body.top - title.bottom;
    });
    expect(gap).toBeLessThan(32);

    // Styled text is proportional and no wider than about 75 characters.
    const metrics = await editor.evaluate((content) => {
      const line = content.querySelector('.cm-line')!;
      const probe = document.createElement('span');
      probe.textContent = '0'.repeat(10);
      line.append(probe);
      const ch = probe.getBoundingClientRect().width / 10;
      probe.remove();
      return { font: getComputedStyle(line).fontFamily, chars: content.getBoundingClientRect().width / ch };
    });
    expect(metrics.font).not.toMatch(/mono/i);
    expect(metrics.chars).toBeLessThanOrEqual(75);

    // An existing note that opens with `# Same name` shows that heading as its only title.
    await page.getByRole('navigation', { name: 'Notes list' }).getByRole('link', { name: /^Same name/ }).click();
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Same name.md');
    await expect(titleInput).toBeHidden();
    await expect(editor.locator('.cm-styled-h1')).toHaveText('Same name');
    await expect(page.getByTestId('note-editor-pane').getByText('Same name', { exact: true })).toHaveCount(1);
    // A done item's strike covers its text, not the checkbox or the gap before it.
    await expect(editor.locator('.cm-styled-task-done')).toHaveText('Packed the bag');
    await expect(editor.locator('.cm-line', { hasText: 'Packed the bag' })).toHaveCSS('text-decoration-line', 'none');
    await expect(editor.locator('.cm-styled-task-done .cm-styled-task')).toHaveCount(0);
    await editor.locator('.cm-line', { hasText: 'First paragraph' }).click();
    await page.keyboard.press('End');
    await page.keyboard.type('!');
    await expect(page.getByTestId('note-save-status')).toHaveText('Saved');
    await page.keyboard.press('Backspace');
    await expect.poll(() => readFile(samePath, 'utf8')).toBe(sameSource);

    // Editing that heading renames the file and keeps the Markdown line.
    await editor.locator('.cm-styled-h1').click();
    await page.keyboard.press('End');
    await page.keyboard.type(' again');
    await page.getByRole('navigation', { name: 'Notes list' }).click({ position: { x: 5, y: 5 } });
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Same name again.md');
    await expect.poll(() => readFile(join(root, 'Same name again.md'), 'utf8')).toBe(sameSource.replace('# Same name', '# Same name again'));
  });

  test('searches registered Notes, filters by a tag, and reopens a matched note', async ({ page, context, origin, dataDir }) => {
    const root = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes');
    await writeFile(join(root, 'Map.md'), '---\ntitle: Café Map\n---\n# Ravines\n\nNeedleleaf near `<img src=x>`. #field/wood\n');
    await writeFile(join(root, 'Meadow.md'), 'More needleleaf. #field/meadow\n');
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');

    await page.goto('/notes');
    const search = page.getByTestId('header-search-input');
    await expect(search).toBeVisible();
    await page.keyboard.press('/');
    await expect(search).toBeFocused();
    await expect(page.getByTestId('header-search-scope')).toContainText('in:notes');
    await search.fill('needle');
    await search.press('Enter');

    const results = page.getByRole('region', { name: 'Notes search results' });
    const map = results.getByRole('listitem').filter({ has: page.getByRole('link', { name: 'Café Map', exact: true }) });
    await expect(map).toContainText('Needleleaf near <img src=x>.');
    await expect(map.locator('mark')).toHaveText('Needleleaf');
    await expect(results.locator('img')).toHaveCount(0);
    await expect(results.getByRole('status')).toHaveText('2 results');

    await page.getByText('Tags', { exact: true }).click();
    await page.getByRole('button', { name: '#field/wood 1', exact: true }).click();
    await expect(results.getByRole('status')).toHaveText('1 result');
    await expect(results.getByRole('link', { name: 'Meadow', exact: true })).toHaveCount(0);
    await results.getByRole('combobox', { name: 'Sort results', exact: true }).selectOption('newest');
    await expect(page).toHaveURL(/sort=newest/);
    await map.getByRole('link').click();
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Map.md');
    // The results stay in the list pane beside the opened note.
    await expect(map).toBeVisible();
    await page.getByRole('button', { name: 'Remove tag #field/wood' }).click();
    await expect(results.getByRole('status')).toHaveText('2 results');
  });

  test('searches as you type in the list pane, keeps the open note, and returns to the same list on Escape', async ({ page, context, origin, dataDir }) => {
    const root = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes');
    await mkdir(join(root, 'Many'), { recursive: true });
    await mkdir(join(root, 'Other'), { recursive: true });
    for (let index = 1; index <= 30; index++) {
      await writeFile(join(root, 'Many', `Note ${String(index).padStart(2, '0')}.md`), `Plain note number ${index}.\n`);
    }
    await writeFile(join(root, 'Other', 'Target.md'), 'A zebrafish swims here. Zebras do not.\n');
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');

    await page.goto('/notes');
    const tree = page.getByRole('navigation', { name: 'Note Folders' });
    const list = page.getByRole('navigation', { name: 'Notes list' });
    await tree.getByRole('button', { name: 'Many', exact: true }).click();
    await list.getByRole('link', { name: /^Note 01/ }).click();
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Many/Note 01.md');
    const noteURL = page.url().split('?')[0];
    await list.evaluate((element) => { element.scrollTop = 240; });
    await expect.poll(() => list.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
    const scrolled = await list.evaluate((element) => element.scrollTop);

    // Pressing / + Enter opens full Notes search results in the list pane while keeping the open note.
    const search = await searchIn(page, 'notes', 'zebra');
    const results = page.getByRole('region', { name: 'Notes search results' });
    await expect(results.getByRole('link', { name: 'Target', exact: true })).toBeVisible();
    await expect(page.locator('#notes-list-heading')).toHaveText('Search');
    await expect(list).toBeHidden();
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Many/Note 01.md');
    expect(page.url().split('?')[0]).toBe(noteURL);
    await expect(tree.getByRole('button', { name: 'Many', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Clear search' })).toHaveCount(1);

    // The scope switch narrows the search to the folder the list shows.
    const scope = page.getByRole('group', { name: 'Search in' });
    await expect(scope.getByRole('button', { name: 'All notes' })).toHaveAttribute('aria-pressed', 'true');
    await scope.getByRole('button', { name: 'This folder' }).click();
    await expect(results.getByRole('status')).toHaveText('No matching notes.');
    await scope.getByRole('button', { name: 'All notes' }).click();
    await expect(results.getByRole('status')).toHaveText('1 result');

    // The arrow keys move into the results and Enter opens one; nothing opens while typing.
    await search.focus();
    await page.keyboard.press('ArrowDown');
    await expect(results.getByRole('link', { name: 'Target', exact: true })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Other/Target.md');
    await expect(page.locator('.cm-search-term')).toHaveText(['zebra', 'Zebra']);
    await expect(results.getByRole('link', { name: 'Target', exact: true })).toHaveAttribute('aria-current', 'page');

    // Escape clears the search and returns to the list as it was.
    await search.focus();
    await page.keyboard.press('Escape');
    await expect(search).toHaveValue('');
    await expect(results).toHaveCount(0);
    await expect(list.getByRole('link', { name: /^Note 30/ })).toBeAttached();
    await expect.poll(() => list.evaluate((element) => element.scrollTop)).toBe(scrolled);
    await expect(page.locator('.cm-search-term')).toHaveCount(0);
    await expect(search).toBeFocused();
  });

  test('keeps Command Palette search scoped when switching Workspaces', async ({ page, context, origin, dataDir }) => {
    const root = join(dataDir, 'storage', 'users', 'drive-smoke');
    await writeFile(join(root, 'Files', 'Reports', 'Private Observatory.txt'), 'Same term in both Workspaces');
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/admin/users', regularUser);
    await post(context, origin, '/notes', { name: 'Private Observatory.md', content: 'Admin note body' });
    await post(context, origin, '/drive/rescan');
    await page.goto('/settings');
    await expect(page.getByTestId('workspace-shell')).toBeVisible();

    const dropdown = page.getByTestId('header-search-dropdown');
    const input = page.getByTestId('header-search-input');
    const openSearch = async (q: string) => {
      await page.keyboard.press('ControlOrMeta+k');
      await expect(input).toBeFocused();
      await input.fill(q);
    };
    await openSearch('observatory');
    await expect(dropdown.getByRole('option', { name: /Private Observatory\.txt/ })).toBeVisible();
    await expect(dropdown.getByRole('group', { name: 'Notes', exact: true })
      .getByRole('option', { name: /Private Observatory/ })).toBeVisible();
    await input.press('Escape');
    await input.press('Escape');

    await (await openUserMenu(page)).getByRole('menuitem', { name: 'Sign out' }).click();
    await expect(page).toHaveURL(/\/login/);
    await page.getByLabel('Email or username', { exact: true }).fill(regularUser.email);
    await page.getByLabel('Password', { exact: true }).fill(regularUser.password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(page.getByTestId('workspace-shell')).toBeVisible();
    await post(context, origin, '/notes', { name: 'Public-facing log.md', content: 'An observatory is visible from here.' });

    await openSearch('observatory');
    await expect(dropdown.getByRole('option', { name: /Public-facing log/ })).toBeVisible();
    await expect(dropdown.getByRole('option', { name: /Private Observatory/ })).toHaveCount(0);
    await input.fill('notes: observatory');
    await expect(dropdown.getByRole('group', { name: 'Drive', exact: true })).toHaveCount(0);
    await dropdown.getByRole('option', { name: 'See all in Notes' }).click();
    await expect(input).toHaveValue('observatory');
    await expect(page.getByTestId('header-search-scope')).toContainText('in:notes');
    await expect(page.getByRole('region', { name: 'Notes search results' })
      .getByRole('link', { name: 'Public-facing log' })).toBeVisible();

    await openSearch('> keyboard');
    await expect(dropdown.getByRole('option')).toHaveCount(1);
    await input.press('Enter');
    await expect(page.getByRole('dialog', { name: 'Keyboard shortcuts' })).toBeVisible();
  });

  test('edits Properties without changing unrelated bytes and navigates by tag and heading', async ({ page, context, origin, dataDir }) => {
    const workspaceRoot = join(dataDir, 'storage', 'users', 'drive-smoke');
    const notePath = join(workspaceRoot, 'Notes', 'Field Notes.md');
    const source = '\uFEFF---\r\ntitle: "Original" # keep title comment\r\n' +
      "tags: ['garden/trees', 'garden/herbs'] # keep tag comment\r\n" +
      'aliases:\r\n  - \u0027Old name\u0027 # keep alias comment\r\n' +
      'untouched: {nested: true}\r\nfeature: true\r\nvisits: 2\r\n---\r\n' +
      '# Start\r\n\r\nText with #garden/trees.\n\r\n' +
      'Second Section\r\n--------------\r\n\r\n```md\r\n# Not a heading\r\n```\r\n';
    await writeFile(notePath, source);
    await writeFile(join(workspaceRoot, 'Notes', 'Other.md'), '# Other\n');
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');

    await page.goto('/notes');
    await page.getByText('Tags', { exact: true }).click();
    await page.getByRole('button', { name: '#garden 1', exact: true }).click();
    const results = page.getByRole('region', { name: 'Notes search results' });
    await expect(results.getByRole('link', { name: 'Other' })).toHaveCount(0);
    await results.getByRole('link', { name: 'Original', exact: true }).click();

    const editor = page.getByRole('textbox', { name: 'Note editor' });
    await editor.focus();
    // The note opens below its `# Start` title; Backspace at the body's first character keeps the hidden properties.
    await editor.press('ArrowUp');
    await editor.press('Home');
    await editor.press('Backspace');

    await page.getByRole('button', { name: 'Note info' }).click();

    await page.getByText('Properties (6)', { exact: true }).click();
    await page.getByLabel('title', { exact: true }).fill('Revised: field notes');
    await page.getByLabel('tags item 2', { exact: true }).fill('garden/flowers');
    await page.getByLabel('aliases item 1', { exact: true }).fill("Today's name");
    await page.getByRole('button', { name: 'Apply properties' }).click();

    const expected = source.replace('"Original"', '"Revised: field notes"')
      .replace("'garden/herbs'", "'garden/flowers'").replace("'Old name'", "'Today''s name'");
    await expect.poll(() => readFile(notePath, 'utf8')).toBe(expected);
    await expect(page.getByRole('button', { name: '#garden/flowers 1' })).toBeVisible();
    await expect(page.getByRole('button', { name: '#garden/herbs 1' })).toHaveCount(0);
    await page.getByText('Outline & links', { exact: true }).click();
    await expect(page.getByRole('button', { name: 'Not a heading' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Second Section', exact: true }).click();
    await expect(editor).toBeFocused();
    const selectedLine = await editor.evaluate((element) => {
      const selection = element.ownerDocument.getSelection();
      return selection?.anchorNode?.parentElement?.closest('.cm-line')?.textContent;
    });
    expect(selectedLine?.trim()).toBe('Second Section');

    await page.getByRole('button', { name: 'Edit raw YAML' }).click();
    await expect(page.getByRole('button', { name: 'Raw', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(editor).toBeFocused();
  });

  test('suggests existing property spelling and searches frontmatter', async ({ page, context, origin, dataDir }) => {
    const root = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes');
    const source = '---\nnested: {keep: true} # preserve\n---\nBody stays.\n';
    const target = join(root, 'Target.md');
    await writeFile(target, source);
    await writeFile(join(root, 'Template.md'), '---\nReviewStatus: published\ntags: [work, draft]\n---\n');
    await writeFile(join(root, 'Decoy.md'), 'reviewstatus = draft\n');
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');

    await page.goto('/notes');
    await page.getByRole('link', { name: /^Target/ }).click();
    await page.getByRole('button', { name: 'Note info' }).click();
    await page.getByText('Properties (1)', { exact: true }).click();
    const name = page.getByLabel('Property name');
    const value = page.getByLabel('Property value');
    await name.fill('reviewstatus');
    await expect.poll(() => name.evaluate((input: HTMLInputElement) =>
      Array.from(input.list?.options ?? [], (option) => option.value))).toEqual(['ReviewStatus']);
    await value.fill('draft');
    await page.getByRole('button', { name: 'Apply properties' }).click();
    const expected = source.replace('---\nBody', 'ReviewStatus: draft\n---\nBody');
    await expect.poll(() => readFile(target, 'utf8')).toBe(expected);

    await name.fill('CustomField');
    await value.fill('frontmatteronly');
    await page.getByRole('button', { name: 'Apply properties' }).click();
    await expect.poll(() => readFile(target, 'utf8')).toBe(expected.replace('---\nBody', 'CustomField: frontmatteronly\n---\nBody'));

    await page.goto('/notes');
    const results = page.getByRole('region', { name: 'Notes search results' });
    for (const [query, title] of [
      ['customfield', 'Target'], ['frontmatteronly', 'Target'],
      ['reviewstatus = draft', 'Target'], ['tags = draft', 'Template'],
    ] as const) {
      await searchIn(page, 'notes', query);
      await expect(results.getByRole('link')).toHaveText([title]);
    }
  });

  test('captures Untitled notes, edits Styled/Raw with shortcuts safe, handles 412 conflict, and routes Drive Markdown', async ({ page, context, origin, dataDir }) => {
    const workspaceRoot = join(dataDir, 'storage', 'users', 'drive-smoke');
    await mkdir(join(workspaceRoot, 'Notes', '.obsidian', 'plugins'), { recursive: true });
    await writeFile(join(workspaceRoot, 'Notes', '.obsidian', 'plugins', 'ignored.md'), '# Hidden Obsidian Plugin\n');
    await writeFile(join(workspaceRoot, 'Notes', '.hidden.md'), '# Hidden Dotfile\n');
    await writeFile(
      join(workspaceRoot, 'Notes', 'Fixture.md'),
      '---\r\ntitle: "Seed" # keep comment\r\n---\r\n\r\n# Seed Heading\r\n\r\n' +
        Array.from({ length: 70 }, (_, i) => `Line ${i + 1} with _underscore_ and *asterisk*`).join('\r\n') +
        '\r\n',
    );
    await writeFile(join(workspaceRoot, 'Files', 'README.md'), '# Standalone Drive Doc\n\nUntouched *line*.\n');

    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    // Trigger a Drive rescan so the files written after bootstrap are indexed immediately.
    await post(context, origin, '/drive/rescan');

    // 1. Notes view applies discovery exclusions and immediately captures numbered Untitled notes.
    await page.goto('/notes');
    const notesList = page.getByTestId('notes-list');
    await expect(notesList.getByRole('link', { name: 'Fixture' })).toBeVisible();
    await expect(notesList.getByText('ignored')).toHaveCount(0);
    await expect(notesList.getByText('.hidden')).toHaveCount(0);

    await page.getByTestId('header-new-primary').click();
    const titleInput = page.getByTestId('note-title-input');
    // A new note's title is empty, so typing replaces the "Untitled" placeholder.
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Untitled.md');
    await expect(titleInput).toHaveValue('');
    await expect(titleInput).toHaveAttribute('placeholder', 'Untitled');
    await expect(titleInput).toBeFocused();
    await expect(page).toHaveURL(/\/notes\/itm_/);

    // Inline rename updates filename without rewriting body bytes, and next New note creates Untitled 2.
    await titleInput.fill('Quick Capture');
    await titleInput.press('Enter');
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Quick Capture.md');
    await expect(notesList.getByRole('link', { name: 'Quick Capture' })).toBeVisible();

    await page.getByTestId('header-new-primary').click();
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Untitled.md');
    await expect(titleInput).toHaveValue('');
    await page.getByTestId('header-new-primary').click();
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Untitled 2.md');
    await expect(titleInput).toHaveValue('');

    // 2. Global single-key shortcuts stay out of CodeMirror input while editing.
    const editorContent = page.locator('.cm-content');
    await editorContent.click();
    await page.keyboard.type('? [ \\ / i g d');
    await expect(page.getByTestId('shortcut-guide')).toHaveCount(0);
    await expect(page.getByTestId('pillar-sidebar')).toBeVisible();
    await expect(page).toHaveURL(/\/notes\/itm_/);
    await expect(page.getByTestId('note-save-status')).toHaveText('Saved', { timeout: 5_000 });
    expect(await readFile(join(workspaceRoot, 'Notes', 'Untitled 2.md'), 'utf8')).toBe('? [ \\ / i g d');

    // 3. Styled/Raw switching preserves cursor, selection, scroll, undo, and untouched CRLF bytes.
    await notesList.getByRole('link', { name: 'Fixture' }).click();
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Fixture.md');
    await expect(editorContent).toContainText('Seed Heading');

    await editorContent.click();
    await page.keyboard.press('End');
    await page.keyboard.type(' EDIT');
    for (let i = 0; i < 4; i++) {
      await page.keyboard.press('Shift+ArrowLeft');
    }
    expect(await page.evaluate(() => window.getSelection()?.toString() ?? '')).toBe('EDIT');

    const scroller = page.locator('.cm-scroller');
    await scroller.evaluate((el) => { el.scrollTop = 260; });
    const scrollBefore = await scroller.evaluate((el) => el.scrollTop);
    expect(scrollBefore).toBeGreaterThan(100);

    const rawButton = page.getByRole('button', { name: 'Raw', exact: true });
    const styledButton = page.getByRole('button', { name: 'Styled', exact: true });
    await rawButton.click();
    await expect(rawButton).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('markdown-editor')).toHaveAttribute('data-mode', 'raw');
    expect(await page.evaluate(() => window.getSelection()?.toString() ?? '')).toBe('EDIT');
    const scrollInRaw = await scroller.evaluate((el) => el.scrollTop);
    expect(scrollInRaw).toBeGreaterThan(150);
    expect(Math.abs(scrollInRaw - scrollBefore)).toBeLessThanOrEqual(48);

    // Undo after switching from Styled -> Raw reverts the edit cleanly and preserves untouched CRLF bytes.
    await editorContent.focus();
    await page.keyboard.press('ControlOrMeta+z');
    await expect(editorContent).not.toContainText('EDIT');
    await styledButton.click();
    await expect(styledButton).toHaveAttribute('aria-pressed', 'true');
    await expect(editorContent).not.toContainText('EDIT');
    const scrollBackInStyled = await scroller.evaluate((el) => el.scrollTop);
    expect(scrollBackInStyled).toBeGreaterThan(150);

    // 4. Real external-edit 412 conflict pauses autosave, preserves external bytes, supports Copy + Reload latest.
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
    const fixtureDiskPath = join(workspaceRoot, 'Notes', 'Fixture.md');
    const externalText = '---\r\ntitle: "External Edit" # keep comment\r\n---\r\n\r\nExternal disk version wins.\r\n';
    // Hold the browser write until the external edit is in place, then let the
    // compiled server evaluate the original If-Match.
    await page.route('**/api/v1/notes/itm_*', async (route) => {
      if (route.request().method() === 'PUT') await writeFile(fixtureDiskPath, externalText);
      await route.continue();
    });
    const staleSave = page.waitForResponse((response) => response.request().method() === 'PUT' &&
      response.url().includes('/api/v1/notes/') && response.status() === 412);
    await editorContent.click();
    await page.keyboard.type('Unsaved browser text');
    const conflictBanner = page.getByTestId('note-conflict-banner');
    await expect(conflictBanner).toBeVisible({ timeout: 5_000 });
    await staleSave;
    await page.unroute('**/api/v1/notes/itm_*');
    await expect(page.getByTestId('note-save-status')).toHaveText('Autosave paused');
    expect(await readFile(fixtureDiskPath, 'utf8')).toBe(externalText);
    await conflictBanner.getByText('Compare changes', { exact: true }).click();
    await expect(conflictBanner.getByText(/External disk version wins/)).toBeVisible();
    await expect(conflictBanner.getByText(/Unsaved browser text/)).toBeVisible();

    await conflictBanner.getByRole('button', { name: 'Copy unsaved text' }).click();
    await expect(conflictBanner.getByRole('status')).toHaveText(/Copied/);
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    expect(copied).toContain('Unsaved browser text');

    await conflictBanner.getByRole('button', { name: 'Reload latest' }).click();
    const confirmDialog = page.getByTestId('reload-latest-dialog');
    await expect(confirmDialog).toBeVisible();
    await expect(confirmDialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await confirmDialog.getByRole('button', { name: 'Discard and reload' }).click();
    await expect(conflictBanner).toHaveCount(0);
    await expect(editorContent).toContainText('External disk version wins.');

    // 5. Drive routes Notes/ Markdown to /notes/<id> and standalone Files/README.md in-place in Drive.
    await page.goto('/drive');
    const allFiles = page.getByRole('table', { name: 'All files list' });
    await allFiles.getByRole('link', { name: 'Notes', exact: true }).click();
    const notesTable = page.getByRole('table', { name: 'Notes list' });
    const fixtureLink = notesTable.getByRole('link', { name: 'Fixture.md', exact: true });
    const fixtureHref = await fixtureLink.getAttribute('href');
    expect(fixtureHref).toMatch(/^\/notes\/itm_/);
    await fixtureLink.click();
    await expect.poll(() => new URL(page.url()).pathname).toBe(fixtureHref);
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Fixture.md');

    await page.goto('/drive');
    await page.getByRole('table', { name: 'All files list' }).getByRole('link', { name: 'Files', exact: true }).click();
    const filesTable = page.getByRole('table', { name: 'Files list' });
    await filesTable.getByRole('link', { name: 'README.md', exact: true }).click();
    await expect(page).toHaveURL(/\/drive\?.*file=itm_/);
    await expect(page.getByTestId('note-path')).toHaveText('Files/README.md');
    await expect(editorContent).toContainText('Standalone Drive Doc');
    await editorContent.click();
    await page.keyboard.press('End');
    await page.keyboard.type('/');
    await expect(editorContent).toBeFocused();
    await expect(editorContent).toContainText('/');
    await expect(page.getByTestId('note-save-status')).toHaveText('Saved', { timeout: 5_000 });
    await page.getByRole('link', { name: 'Back to folder' }).click();
    await page.getByRole('heading', { name: 'Files', exact: true }).focus();
    await page.keyboard.press('/');
    await expect(page.getByTestId('header-search-input')).toBeFocused();
    await expect(page.getByTestId('header-search-scope')).toContainText('in:drive');
  });

  test('follows an external Markdown move and recovers a disconnected draft', async ({ page, context, origin, dataDir }) => {
    const root = join(dataDir, 'storage', 'users', 'drive-smoke');
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    const note = await post<components['schemas']['NoteDocument']>(context, origin, '/notes', {
      name: 'Recovery.md', content: '\uFEFFfirst\r\n[[Keep|alias]]',
    });
    await page.goto('/notes/' + note.id);
    const editor = page.getByRole('textbox', { name: 'Note editor' });
    await expect(editor).toContainText('first');
    await page.getByRole('button', { name: 'Raw', exact: true }).click();
    await editor.focus();

    const original = join(root, 'Notes', 'Recovery.md');
    const external = '\uFEFFexternal\r\n[[Keep|alias]]';
    await writeFile(original, external);
    await post(context, origin, '/drive/rescan');
    await expect(editor).toContainText('external');
    await expect(editor).toBeFocused();
    await expect(page.getByRole('button', { name: 'Raw', exact: true })).toHaveAttribute('aria-pressed', 'true');

    const moved = join(root, 'Files', 'Moved.md');
    await rename(original, moved);
    await post(context, origin, '/drive/rescan');
    await expect(page.getByTestId('note-path')).toHaveText('Files/Moved.md');
    await expect(page).toHaveURL(new RegExp('/drive\\?.*file=' + note.id));
    await expect(page.getByTestId('note-title-input')).toHaveValue('Moved');
    const originalURL = page.url();

    // Fail only the browser's API transport. The compiled Instance stays live
    // so an external tool can continue writing.
    const disconnect = (route: import('@playwright/test').Route) => route.abort('internetdisconnected');
    await page.route('**/api/v1/notes/itm_*', disconnect);
    await page.getByRole('button', { name: 'Raw', exact: true }).click();
    await editor.press('ControlOrMeta+End');
    await page.keyboard.insertText(' DRAFT');
    await expect(page.getByTestId('note-save-status')).toHaveText(/saved locally/i);
    expect(await readFile(moved, 'utf8')).toBe(external);
    await writeFile(moved, 'a newer external version\r\n');
    await page.unroute('**/api/v1/notes/itm_*', disconnect);
    await page.reload();
    await expect(editor).toContainText('DRAFT');
    const conflict = page.getByTestId('note-conflict-banner');
    await expect(conflict).toBeVisible();
    await conflict.getByRole('button', { name: 'Save as Conflict Copy', exact: true }).click();
    await expect(conflict).toHaveCount(0);
    const names = await readdir(join(root, 'Files'));
    const copied = names.find((name) => /^Moved \(conflict .+\)\.md$/.test(name));
    expect(copied).toBeDefined();
    expect(await readFile(join(root, 'Files', copied!), 'utf8')).toBe(external + ' DRAFT');
    expect(await readFile(moved, 'utf8')).toBe('a newer external version\r\n');
    await page.goto(originalURL);
    await expect(editor).toContainText('a newer external version');
    await expect(conflict).toHaveCount(0);

    // A disconnect with no intervening write resumes against the live ETag.
    await page.route('**/api/v1/notes/itm_*', disconnect);
    await editor.press('ControlOrMeta+End');
    await page.keyboard.insertText('Resume automatically');
    await expect(page.getByTestId('note-save-status')).toHaveText(/saved locally/i);
    await page.unroute('**/api/v1/notes/itm_*', disconnect);
    await expect.poll(() => readFile(moved, 'utf8')).toBe('a newer external version\r\nResume automatically');
    await expect(conflict).toHaveCount(0);
    await expect(page.getByTestId('note-save-status')).toHaveText('Saved');
    await writeFile(moved, 'external write after the draft saved\r\n');
    await page.reload();
    await expect(editor).toContainText('external write after the draft saved');
    await expect(conflict).toHaveCount(0);

    // The server can commit the first save while the browser loses its response.
    // Keep a later edit from the same buffer across revalidation.
    let rejectedResponse = false;
    let responseLost!: () => void;
    const lost = new Promise<void>((resolve) => { responseLost = resolve; });
    const lostResponse = async (route: import('@playwright/test').Route) => {
      if (route.request().method() !== 'PUT') return route.continue();
      if (!rejectedResponse) {
        rejectedResponse = true;
        await expect(await route.fetch()).toBeOK();
      }
      await route.abort('connectionreset');
      responseLost();
    };
    await page.route('**/api/v1/notes/' + note.id, lostResponse);
    await editor.press('ControlOrMeta+End');
    await page.keyboard.insertText('Committed');
    // "Saved locally" shows only until the page sees the server already has
    // the save, which can be too brief to observe; wait on the lost response.
    await lost;
    await expect.poll(() => readFile(moved, 'utf8')).toContain('Committed');
    await page.keyboard.insertText(' then edited again');
    await page.unroute('**/api/v1/notes/' + note.id, lostResponse);
    await expect.poll(() => readFile(moved, 'utf8')).toBe('external write after the draft saved\r\nCommitted then edited again');
    await expect(conflict).toHaveCount(0);
  });

  test('requires approval of the current overwrite version and recovers a deleted Note safely', async ({ page, context, origin, dataDir }) => {
    const root = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes');
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    const note = await post<components['schemas']['NoteDocument']>(context, origin, '/notes', {
      name: 'Overwrite.md', content: 'initial\n',
    });
    const disk = join(root, 'Overwrite.md');
    await page.goto('/notes/' + note.id);
    const editor = page.getByRole('textbox', { name: 'Note editor' });
    await expect(editor).toContainText('initial');

    const editBeforeSave = async (route: import('@playwright/test').Route) => {
      if (route.request().method() === 'PUT') await writeFile(disk, 'second version\n');
      await route.continue();
    };
    const noteEndpoint = '**/api/v1/notes/' + note.id;
    await page.route(noteEndpoint, editBeforeSave);
    await editor.press('ControlOrMeta+End');
    await page.keyboard.insertText('unsaved draft');
    const banner = page.getByTestId('note-conflict-banner');
    const overwrite = banner.getByRole('button', { name: 'Overwrite', exact: true });
    await expect(overwrite).toBeEnabled();
    await page.unroute(noteEndpoint, editBeforeSave);
    await overwrite.click();
    const confirmation = page.getByRole('alertdialog', { name: 'Overwrite the version in storage?' });
    await expect(confirmation.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await writeFile(disk, 'third version\n');
    const staleOverwrite = page.waitForResponse((response) => response.url().endsWith('/notes/' + note.id) &&
      response.request().method() === 'PUT' && response.status() === 412);
    await confirmation.getByRole('button', { name: 'Overwrite version in storage' }).click();
    await staleOverwrite;
    await expect(overwrite).toBeEnabled();
    expect(await readFile(disk, 'utf8')).toBe('third version\n');
    await overwrite.click();
    await confirmation.getByRole('button', { name: 'Overwrite version in storage' }).click();
    await expect(banner).toHaveCount(0);
    await expect.poll(() => readFile(disk, 'utf8')).toBe('initial\nunsaved draft');

    const deleteBeforeSave = async (route: import('@playwright/test').Route) => {
      if (route.request().method() === 'PUT') await rm(disk);
      await route.continue();
    };
    await page.route(noteEndpoint, deleteBeforeSave);
    await editor.press('ControlOrMeta+End');
    await page.keyboard.insertText(' after deletion');
    const deleted = page.getByTestId('note-deleted-banner');
    await expect(deleted).toBeVisible();
    await page.unroute(noteEndpoint, deleteBeforeSave);
    await deleted.getByRole('button', { name: 'Recreate file' }).click();
    await expect(deleted).toHaveCount(0);
    await expect(page).not.toHaveURL(origin + '/notes/' + note.id);
    expect(await readFile(disk, 'utf8')).toBe('initial\nunsaved draft after deletion');
  });

  test('silently auto-merges non-overlapping concurrent edits and surfaces conflict banner on overlapping edits in Notes and Scratchpad', async ({ page, context, origin, dataDir }) => {
    const root = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes');
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });

    const baseNote = 'Top section\n\nMiddle anchor\n\nBottom section\n';
    const note = await post<components['schemas']['NoteDocument']>(context, origin, '/notes', {
      name: 'ThreeWayMerge.md',
      content: baseNote,
    });
    const disk = join(root, 'ThreeWayMerge.md');
    const noteEndpoint = '**/api/v1/notes/' + note.id;

    await page.goto('/notes/' + note.id);
    const editor = page.getByRole('textbox', { name: 'Note editor' });
    await expect(editor).toContainText('Top section');
    await expect(editor).toContainText('Bottom section');
    await page.getByRole('button', { name: 'Raw', exact: true }).click();

    // 1. Non-overlapping concurrent edit on Note -> silent 3-way auto-merge with zero conflict banner.
    // Remote edits a line ABOVE the user's cursor (line 1) while the user edits line 5;
    // verify cursor stays anchored on line 5 for continued typing and undo history survives.
    let injectedNoteClean = false;
    const noteCleanRoute = async (route: import('@playwright/test').Route) => {
      if (!injectedNoteClean && route.request().method() === 'PUT') {
        injectedNoteClean = true;
        await writeFile(disk, 'Top section (long external prefix edit)\n\nMiddle anchor\n\nBottom section\n');
      }
      await route.continue();
    };
    await page.route(noteEndpoint, noteCleanRoute);
    const noteStalePut = page.waitForResponse((res) =>
      res.url().endsWith('/notes/' + note.id) && res.request().method() === 'PUT' && res.status() === 412,
    );
    const noteMergedPut = page.waitForResponse((res) =>
      res.url().endsWith('/notes/' + note.id) && res.request().method() === 'PUT' && res.status() === 200,
    );

    await editor.locator('.cm-line').nth(4).click();
    await page.keyboard.press('End');
    await page.keyboard.insertText(' (browser)');

    await noteStalePut;
    await noteMergedPut;
    await page.unroute(noteEndpoint, noteCleanRoute);

    const noteConflictBanner = page.getByTestId('note-conflict-banner');
    await expect(noteConflictBanner).toHaveCount(0);
    await expect(page.getByTestId('note-save-status')).toHaveText('Saved');
    await expect(editor).toContainText('Top section (long external prefix edit)');
    await expect(editor).toContainText('Bottom section (browser)');
    expect(await readFile(disk, 'utf8')).toBe('Top section (long external prefix edit)\n\nMiddle anchor\n\nBottom section (browser)\n');

    // Continued typing without re-clicking must land at the end of line 5 (not shifted by the edit above),
    // and Undo must still revert only the local typing without wiping the merged remote line.
    const followUpPut = page.waitForResponse((res) =>
      res.url().endsWith('/notes/' + note.id) && res.request().method() === 'PUT' && res.status() === 200,
    );
    await page.keyboard.insertText(' continued');
    await followUpPut;
    expect(await readFile(disk, 'utf8')).toBe('Top section (long external prefix edit)\n\nMiddle anchor\n\nBottom section (browser) continued\n');

    const undoPut = page.waitForResponse((res) =>
      res.url().endsWith('/notes/' + note.id) && res.request().method() === 'PUT' && res.status() === 200,
    );
    await page.keyboard.press('ControlOrMeta+z');
    await undoPut;
    expect(await readFile(disk, 'utf8')).toBe('Top section (long external prefix edit)\n\nMiddle anchor\n\nBottom section (browser)\n');

    // 2. Overlapping same-line concurrent edit on Note -> surfaces conflict banner with diff compare.
    let injectedNoteOverlap = false;
    const noteOverlapRoute = async (route: import('@playwright/test').Route) => {
      if (!injectedNoteOverlap && route.request().method() === 'PUT') {
        injectedNoteOverlap = true;
        await writeFile(disk, 'Top section (disk conflict)\n\nMiddle anchor\n\nBottom section (browser)\n');
      }
      await route.continue();
    };
    await page.route(noteEndpoint, noteOverlapRoute);
    const noteConflictPut = page.waitForResponse((res) =>
      res.url().endsWith('/notes/' + note.id) && res.request().method() === 'PUT' && res.status() === 412,
    );

    await editor.locator('.cm-line').first().click();
    await page.keyboard.press('End');
    await page.keyboard.insertText(' conflict');

    await noteConflictPut;
    await page.unroute(noteEndpoint, noteOverlapRoute);

    await expect(noteConflictBanner).toBeVisible();
    await expect(page.getByTestId('note-save-status')).toHaveText('Autosave paused');
    await noteConflictBanner.getByText('Compare changes', { exact: true }).click();
    await expect(noteConflictBanner.getByText(/Top section \(disk conflict\)/)).toBeVisible();
    await expect(noteConflictBanner.getByText(/Top section \(long external prefix edit\) conflict/)).toBeVisible();
    expect(await readFile(disk, 'utf8')).toBe('Top section (disk conflict)\n\nMiddle anchor\n\nBottom section (browser)\n');

    // Clear dirty state before navigating to Scratchpad.
    await noteConflictBanner.getByRole('button', { name: 'Reload latest' }).click();
    await page.getByTestId('reload-latest-dialog').getByRole('button', { name: 'Discard and reload' }).click();
    await expect(noteConflictBanner).toHaveCount(0);

    // 3. Seed Scratchpad via API, then verify non-overlapping auto-merge and same-line conflict.
    const scratchpadURL = origin + '/api/v1/notes/scratchpad';
    const initialSpRes = await context.request.get(scratchpadURL);
    await expect(initialSpRes).toBeOK();
    const initialSp = (await initialSpRes.json()) as components['schemas']['ScratchpadDocument'];
    const seedSpRes = await context.request.put(scratchpadURL, {
      data: { content: 'First item\n\nKeep line\n\nSecond item\n' },
      headers: { Origin: origin, 'If-Match': initialSp.etag },
    });
    await expect(seedSpRes).toBeOK();
    const seededSp = (await seedSpRes.json()) as components['schemas']['ScratchpadDocument'];

    await page.goto('/notes?view=scratchpad');
    const scratchEditor = page.getByTestId('notes-scratchpad-editor').locator('.cm-content');
    await expect(scratchEditor).toContainText('First item');
    await expect(scratchEditor).toContainText('Second item');

    let injectedSpClean = false;
    const spCleanRoute = async (route: import('@playwright/test').Route) => {
      if (!injectedSpClean && route.request().method() === 'PUT') {
        injectedSpClean = true;
        const remoteRes = await context.request.put(scratchpadURL, {
          data: { content: 'First item\n\nKeep line\n\nSecond item (other device)\n' },
          headers: { Origin: origin, 'If-Match': seededSp.etag },
        });
        await expect(remoteRes).toBeOK();
      }
      await route.continue();
    };
    const spEndpoint = '**/api/v1/notes/scratchpad';
    await page.route(spEndpoint, spCleanRoute);
    const spStalePut = page.waitForResponse((res) =>
      res.url().endsWith('/notes/scratchpad') && res.request().method() === 'PUT' && res.status() === 412,
    );
    const spMergedPut = page.waitForResponse((res) =>
      res.url().endsWith('/notes/scratchpad') && res.request().method() === 'PUT' && res.status() === 200,
    );

    await scratchEditor.locator('.cm-line').first().click();
    await page.keyboard.press('End');
    await page.keyboard.insertText(' (browser)');

    await spStalePut;
    const mergedSpResponse = await spMergedPut;
    await page.unroute(spEndpoint, spCleanRoute);
    const mergedSp = (await mergedSpResponse.json()) as components['schemas']['ScratchpadDocument'];

    const spConflictBanner = page.getByTestId('notes-scratchpad-conflict-banner');
    await expect(spConflictBanner).toHaveCount(0);
    await expect(page.getByTestId('notes-scratchpad-status')).toHaveText('Saved');
    await expect(scratchEditor).toContainText('First item (browser)');
    await expect(scratchEditor).toContainText('Second item (other device)');
    expect(mergedSp.content).toBe('First item (browser)\n\nKeep line\n\nSecond item (other device)\n');

    // 4. Overlapping same-line edit on Scratchpad -> surfaces conflict banner.
    let injectedSpOverlap = false;
    const spOverlapRoute = async (route: import('@playwright/test').Route) => {
      if (!injectedSpOverlap && route.request().method() === 'PUT') {
        injectedSpOverlap = true;
        const remoteRes = await context.request.put(scratchpadURL, {
          data: { content: 'First item (other device conflict)\n\nKeep line\n\nSecond item (other device)\n' },
          headers: { Origin: origin, 'If-Match': mergedSp.etag },
        });
        await expect(remoteRes).toBeOK();
      }
      await route.continue();
    };
    await page.route(spEndpoint, spOverlapRoute);
    const spConflictPut = page.waitForResponse((res) =>
      res.url().endsWith('/notes/scratchpad') && res.request().method() === 'PUT' && res.status() === 412,
    );

    await scratchEditor.locator('.cm-line').first().click();
    await page.keyboard.press('End');
    await page.keyboard.insertText(' conflict');

    await spConflictPut;
    await page.unroute(spEndpoint, spOverlapRoute);

    await expect(spConflictBanner).toBeVisible();
    await expect(page.getByTestId('notes-scratchpad-status')).toHaveText('Autosave paused');
    await spConflictBanner.getByText('Compare changes', { exact: true }).click();
    await expect(spConflictBanner.getByText(/First item \(other device conflict\)/)).toBeVisible();
    await expect(spConflictBanner.getByText(/First item \(browser\) conflict/)).toBeVisible();
  });

  test('keeps recovery drafts independent when a tab is copied and clears them on sign-out', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    const note = await post<components['schemas']['NoteDocument']>(context, origin, '/notes', {
      name: 'Private draft.md', content: 'Version in storage\n',
    });
    const path = '/notes/' + note.id;
    const endpoint = '**/api/v1/notes/' + note.id;
    const disconnect = (route: import('@playwright/test').Route) => route.abort('internetdisconnected');
    await page.goto(path);
    const editor = page.getByRole('textbox', { name: 'Note editor' });
    await expect(editor).toContainText('Version in storage');
    await page.route(endpoint, disconnect);
    await editor.press('ControlOrMeta+End');
    await page.keyboard.insertText('Private text from first tab');
    await expect(page.getByTestId('note-save-status')).toHaveText(/saved locally/i);

    // A popup with an opener clones the first tab's sessionStorage.
    await page.evaluate(() => sessionStorage.setItem('duplicate-tab-fixture', 'copied'));
    const opening = page.waitForEvent('popup');
    await page.evaluate((url) => { window.open(url, '_blank'); }, path);
    const second = await opening;
    const secondEditor = second.getByRole('textbox', { name: 'Note editor' });
    await expect(secondEditor).toHaveText('Version in storage');
    expect(await second.evaluate(() => sessionStorage.getItem('duplicate-tab-fixture'))).toBe('copied');
    await second.route(endpoint, disconnect);
    await secondEditor.press('ControlOrMeta+End');
    await second.keyboard.insertText('Independent text in second tab');
    await expect(second.getByTestId('note-save-status')).toHaveText(/saved locally/i);
    await expect(editor).toContainText('Private text from first tab');

    await (await openUserMenu(page)).getByRole('menuitem', { name: 'Sign out' }).click();
    await expect(page).toHaveURL(/\/login/);
    await expect(second).toHaveURL(/\/login/);
    await page.unroute(endpoint, disconnect);
    await second.unroute(endpoint, disconnect);
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await page.goto(path);
    await expect(editor).toHaveText('Version in storage');
    await second.goto(path);
    await expect(secondEditor).toHaveText('Version in storage');
  });

  test('resizes the list-to-editor split pane with drag and keyboard and persists width per Pillar', async ({ page, context, origin, dataDir }) => {
    const root = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes');
    await mkdir(join(root, 'Split'), { recursive: true });
    await writeFile(join(root, 'Split', 'Layout.md'), '# Layout\n\nResizable pane test.\n');
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/notes');
    await page.getByRole('navigation', { name: 'Note Folders' }).getByRole('button', { name: 'Split', exact: true }).click();
    await page.getByRole('navigation', { name: 'Notes list' }).getByRole('link', { name: /^Layout/ }).click();
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Split/Layout.md');

    const split = page.getByTestId('notes-split');
    const listPane = page.getByTestId('notes-list-pane');
    const editorPane = page.getByTestId('note-editor-pane');
    const separator = split.getByRole('separator', { name: 'Resize notes list' });
    const box = async (locator: typeof listPane) => (await locator.boundingBox())!;

    await expect(separator).toBeVisible();
    await expect(separator).toHaveAttribute('aria-orientation', 'vertical');

    const defaultWidth = Math.round((await box(listPane)).width);
    expect(defaultWidth).toBe(320);

    // Drag the divider right with the pointer.
    const handle = await box(separator);
    await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
    await page.mouse.down();
    await page.mouse.move(handle.x + 100, handle.y + handle.height / 2, { steps: 5 });
    await page.mouse.up();
    await expect.poll(async () => Math.round((await box(listPane)).width)).toBe(defaultWidth + 100);

    // Resize with keyboard arrows and verify Home/End clamping.
    await separator.focus();
    await page.keyboard.press('Shift+ArrowRight');
    await expect.poll(async () => Math.round((await box(listPane)).width)).toBe(defaultWidth + 164);
    await page.keyboard.press('ArrowLeft');
    await expect.poll(async () => Math.round((await box(listPane)).width)).toBe(defaultWidth + 148);

    await page.keyboard.press('Home');
    await expect.poll(async () => Math.round((await box(listPane)).width)).toBe(240);

    await page.keyboard.press('End');
    await expect.poll(async () => Math.round((await box(editorPane)).width)).toBeGreaterThanOrEqual(352);

    // Choose a distinctive width (240 + 3 * 64 = 432 px) and confirm bars remain aligned.
    await page.keyboard.press('Home');
    await page.keyboard.press('Shift+ArrowRight');
    await page.keyboard.press('Shift+ArrowRight');
    await page.keyboard.press('Shift+ArrowRight');
    await expect.poll(async () => Math.round((await box(listPane)).width)).toBe(432);

    const listBar = await box(page.locator('.notes-list-header'));
    const editorBar = await box(page.locator('.notes-editor-header'));
    expect(Math.abs(editorBar.y - listBar.y)).toBeLessThanOrEqual(1);

    // Width persists across a full reload.
    await page.reload();
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Split/Layout.md');
    await expect.poll(async () => Math.round((await box(listPane)).width)).toBe(432);

    // Switching to Contacts uses Contacts' own independent width, and changing it does not disturb Notes.
    await page.getByTestId('nav-contacts').click();
    const contactsSplit = page.getByTestId('contacts-split');
    const contactsList = contactsSplit.locator('.contacts-list');
    const contactsSeparator = contactsSplit.getByRole('separator', { name: 'Resize contact list' });
    await expect(contactsSeparator).toBeVisible();
    await expect.poll(async () => Math.round((await box(contactsList)).width)).toBe(352);

    await contactsSeparator.focus();
    await page.keyboard.press('Home');
    await page.keyboard.press('Shift+ArrowRight');
    await expect.poll(async () => Math.round((await box(contactsList)).width)).toBe(288);

    await page.getByTestId('nav-notes').click();
    await expect(separator).toBeVisible();
    await expect.poll(async () => Math.round((await box(listPane)).width)).toBe(432);

    // Enter resets Notes back to its default width.
    await separator.focus();
    await page.keyboard.press('Enter');
    await expect.poll(async () => Math.round((await box(listPane)).width)).toBe(defaultWidth);

    // Contacts still keeps its own persisted width after Notes reset.
    await page.getByTestId('nav-contacts').click();
    await expect.poll(async () => Math.round((await box(contactsList)).width)).toBe(288);

    // Phone viewport hides the separator.
    await page.getByTestId('nav-notes').click();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(separator).toBeHidden();
  });

  test('supports shared multi-selection, bulk actions, keyboard keys, and batch right-click in Notes', async ({ page, context, origin, dataDir }) => {
    const notesRoot = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes');
    const batchDir = join(notesRoot, 'Batch');
    const archiveDir = join(notesRoot, 'Archive');
    await mkdir(batchDir, { recursive: true });
    await mkdir(archiveDir, { recursive: true });
    const files: [string, number][] = [
      ['Delta.md', 4],
      ['Charlie.md', 3],
      ['Bravo.md', 2],
      ['Alpha.md', 1],
    ];
    for (const [name, hours] of files) {
      const fullPath = join(batchDir, name);
      await writeFile(fullPath, `Body of ${name}\n`);
      const when = new Date(Date.now() - hours * 3600_000);
      await utimes(fullPath, when, when);
    }
    await writeFile(join(archiveDir, 'Stored.md'), 'Already archived\n');
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');
    await page.setViewportSize({ width: 1440, height: 900 });

    await page.goto('/notes');
    const tree = page.getByRole('navigation', { name: 'Note Folders' });
    const list = page.getByRole('navigation', { name: 'Notes list' });
    await tree.getByRole('button', { name: 'Batch', exact: true }).click();
    await expect(list.getByRole('link')).toHaveCount(4);
    await expect(list.getByRole('checkbox')).toHaveCount(0);

    const rowOf = (title: string) => list.getByRole('listitem').filter({
      has: page.locator('.notes-list-title', { hasText: new RegExp(`^${title}$`) }),
    });
    const linkOf = (title: string) => rowOf(title).getByRole('link');
    const bulkBar = page.getByTestId('notes-bulk-bar');

    // Single click opens the note and selects only that row; no bulk bar for 1 item.
    await linkOf('Alpha').click();
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Batch/Alpha.md');
    await expect(rowOf('Alpha')).toHaveAttribute('data-selected', 'true');
    await expect(bulkBar).toHaveCount(0);

    // Ctrl/Cmd+click adds a second note without changing the open note; bulk bar appears at 2+.
    await linkOf('Charlie').click({ modifiers: ['ControlOrMeta'] });
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Batch/Alpha.md');
    await expect(rowOf('Alpha')).toHaveAttribute('data-selected', 'true');
    await expect(rowOf('Charlie')).toHaveAttribute('data-selected', 'true');
    await expect(bulkBar).toBeVisible();
    await expect(bulkBar.getByRole('status')).toHaveText('2 selected');

    // Right-clicking a selected row preserves the selection and offers batch actions only.
    await linkOf('Charlie').click({ button: 'right' });
    const batchMenu = page.getByRole('menu', { name: 'Actions for 2 notes' });
    await expect(batchMenu).toBeVisible();
    await expect(batchMenu.locator('.notes-menu-heading')).toHaveText('2 notes');
    await expect(batchMenu.getByRole('menuitem')).toHaveText(['Pin', 'Move…', 'Move to Trash']);
    await batchMenu.getByRole('menuitem', { name: 'Pin' }).click();
    await expect(list.getByRole('region', { name: 'Pinned' }).getByRole('link')).toHaveCount(2);

    // Right-clicking an unselected row selects only that row and offers single-note actions.
    await linkOf('Bravo').click({ button: 'right' });
    const bravoMenu = page.getByRole('menu', { name: 'Actions for Bravo' });
    await expect(bravoMenu.getByRole('menuitem')).toHaveText(['Pin', 'Rename', 'Duplicate', 'Move…', 'Share', 'Show in Drive', 'Add to Tasks: New task', 'Add to a task…', 'Move to Trash']);
    await page.keyboard.press('Escape');
    await expect(bravoMenu).toBeHidden();
    await expect(rowOf('Bravo')).toHaveAttribute('data-selected', 'true');
    await expect(bulkBar).toHaveCount(0);

    // Unpin Alpha and Charlie via Shift+click range + bulk bar Unpin.
    await linkOf('Alpha').click();
    await linkOf('Charlie').click({ modifiers: ['Shift'] });
    await expect(bulkBar.getByRole('status')).toHaveText('2 selected');
    await bulkBar.getByRole('button', { name: 'Unpin', exact: true }).click();
    await expect(list.getByRole('region', { name: 'Pinned' })).toHaveCount(0);

    // Shift+click selects a 3-note range without navigating; editor stays on Alpha.
    await linkOf('Alpha').click();
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Batch/Alpha.md');
    await linkOf('Charlie').click({ modifiers: ['Shift'] });
    await expect(bulkBar.getByRole('status')).toHaveText('3 selected');
    await expect(rowOf('Alpha')).toHaveAttribute('data-selected', 'true');
    await expect(rowOf('Bravo')).toHaveAttribute('data-selected', 'true');
    await expect(rowOf('Charlie')).toHaveAttribute('data-selected', 'true');
    await expect(rowOf('Delta')).not.toHaveAttribute('data-selected');
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Batch/Alpha.md');

    // Keyboard: Escape clears selection; Ctrl/Cmd+A selects all 4; x toggles one off.
    await linkOf('Alpha').focus();
    await page.keyboard.press('Escape');
    await expect(bulkBar).toHaveCount(0);
    await page.keyboard.press('ControlOrMeta+a');
    await expect(bulkBar.getByRole('status')).toHaveText('4 selected');
    await linkOf('Delta').focus();
    await page.keyboard.press('x');
    await expect(bulkBar.getByRole('status')).toHaveText('3 selected');
    await expect(rowOf('Delta')).not.toHaveAttribute('data-selected');

    // Switching folders clears selection.
    await tree.getByRole('button', { name: 'Archive', exact: true }).click();
    await expect(bulkBar).toHaveCount(0);
    await tree.getByRole('button', { name: 'Batch', exact: true }).click();
    await expect(list.getByRole('link')).toHaveCount(4);

    // Batch Move via bulk bar moves selected notes with Undo.
    await linkOf('Bravo').click({ modifiers: ['ControlOrMeta'] });
    await linkOf('Charlie').click({ modifiers: ['ControlOrMeta'] });
    await expect(bulkBar.getByRole('status')).toHaveText('2 selected');
    await bulkBar.getByRole('button', { name: 'Move…', exact: true }).click();
    const moveDialog = page.getByTestId('note-move-dialog');
    await expect(moveDialog).toBeVisible();
    await moveDialog.getByRole('radiogroup', { name: 'Note folders' }).getByText('Archive', { exact: true }).click();
    await moveDialog.getByRole('button', { name: 'Move', exact: true }).click();
    const moveToast = page.getByTestId('toast').filter({ hasText: 'Moved 2 notes to Archive' });
    await expect(moveToast).toBeVisible();
    await expect(list.getByRole('link')).toHaveCount(2);
    await moveToast.getByRole('button', { name: 'Undo' }).click();
    await expect(list.getByRole('link')).toHaveCount(4);

    // Batch Delete via bulk bar trashes selected notes (including open note) with Undo.
    await linkOf('Alpha').click();
    await linkOf('Bravo').click({ modifiers: ['ControlOrMeta'] });
    await expect(bulkBar.getByRole('status')).toHaveText('2 selected');
    await bulkBar.getByRole('button', { name: 'Move to Trash', exact: true }).click();
    const deleteToast = page.getByTestId('toast').filter({ hasText: 'Moved 2 notes to Trash' });
    await expect(deleteToast).toBeVisible();
    await expect(list.getByRole('link')).toHaveCount(2);
    await deleteToast.getByRole('button', { name: 'Undo' }).click();
    await expect(list.getByRole('link')).toHaveCount(4);
  });

  test('drags the open note, several selected notes, and folders onto folders with Undo while refusing the Notes root', async ({ page, context, origin, dataDir }) => {
    const notesRoot = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes');
    const inboxDir = join(notesRoot, 'Inbox');
    const targetDir = join(notesRoot, 'Target');
    const subDir = join(inboxDir, 'Sub');
    await mkdir(subDir, { recursive: true });
    await mkdir(targetDir, { recursive: true });
    await writeFile(join(subDir, 'Child.md'), '# Child\n\nInside sub.\n');
    const older = new Date(Date.now() - 3600_000);
    await utimes(join(subDir, 'Child.md'), older, older);
    await writeFile(join(inboxDir, 'OpenNote.md'), '# OpenNote\n\nInitial line.\n');
    await writeFile(join(inboxDir, 'Second.md'), '# Second\n\nSecond body.\n');
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');
    await page.setViewportSize({ width: 1440, height: 900 });

    await page.goto('/notes');
    const tree = page.getByRole('navigation', { name: 'Note Folders' });
    const list = page.getByRole('navigation', { name: 'Notes list' });
    const notesRootBtn = tree.getByRole('button', { name: 'Notes', exact: true });
    const inboxBtn = tree.getByRole('button', { name: 'Inbox', exact: true });
    const targetBtn = tree.getByRole('button', { name: 'Target', exact: true });
    await inboxBtn.click();
    await expect(list.getByRole('link')).toHaveCount(2);

    const rowOf = (title: string) => list.getByRole('listitem').filter({
      has: page.locator('.notes-list-title', { hasText: new RegExp(`^${title}$`) }),
    });
    const linkOf = (title: string) => rowOf(title).getByRole('link');

    // 1. Dragging the open note onto another folder flushes unsaved edits, moves it, and supports Undo.
    await linkOf('OpenNote').click();
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Inbox/OpenNote.md');
    const editor = page.getByRole('textbox', { name: 'Note editor' });
    await editor.click();
    await page.keyboard.press('End');
    await page.keyboard.type(' Saved before drag.');
    await linkOf('OpenNote').dragTo(targetBtn);
    const openMoveToast = page.getByTestId('toast').filter({ hasText: 'Moved “OpenNote” to Target' });
    await expect(openMoveToast).toBeVisible();
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Target/OpenNote.md');
    await expect(list.getByRole('link')).toHaveCount(1);
    expect(await readFile(join(targetDir, 'OpenNote.md'), 'utf8')).toContain('Saved before drag.');
    await openMoveToast.getByRole('button', { name: 'Undo' }).click();
    await expect(page.getByTestId('toast').filter({ hasText: 'Moved “OpenNote” back' })).toBeVisible();
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Inbox/OpenNote.md');
    await expect(list.getByRole('link')).toHaveCount(2);

    // 2. Dragging several selected notes moves all of them together with Undo.
    await linkOf('OpenNote').click();
    await linkOf('Second').click({ modifiers: ['ControlOrMeta'] });
    await expect(page.getByTestId('notes-bulk-bar').getByRole('status')).toHaveText('2 selected');
    await linkOf('Second').dragTo(targetBtn);
    const batchMoveToast = page.getByTestId('toast').filter({ hasText: 'Moved 2 notes to Target' });
    await expect(batchMoveToast).toBeVisible();
    await expect(list.getByRole('link')).toHaveCount(0);
    await expect(page.getByTestId('notes-bulk-bar')).toHaveCount(0);
    await expect.poll(() => readdir(targetDir)).toEqual(expect.arrayContaining(['OpenNote.md', 'Second.md']));
    await batchMoveToast.getByRole('button', { name: 'Undo' }).click();
    await expect(page.getByTestId('toast').filter({ hasText: 'Moved 2 notes back' })).toBeVisible();
    await expect(list.getByRole('link')).toHaveCount(2);

    // 3. Dragging a folder onto another folder moves it with Undo; dropping onto its own descendant is refused.
    await expect(notesRootBtn).toHaveAttribute('draggable', 'false');
    await expect(inboxBtn).toHaveAttribute('draggable', 'true');
    await inboxBtn.dblclick();
    const subBtn = tree.getByRole('button', { name: 'Sub', exact: true });
    await expect(subBtn).toBeVisible();
    // Dropping Inbox onto its own descendant Sub is refused.
    await inboxBtn.dragTo(subBtn);
    await expect(page.getByTestId('toast').filter({ hasText: 'Moved “Inbox”' })).toHaveCount(0);
    expect(await readdir(inboxDir)).toContain('Sub');

    // Dragging Sub onto Target moves it into Target/Sub, and Undo puts it back under Inbox.
    await subBtn.dragTo(targetBtn);
    const folderMoveToast = page.getByTestId('toast').filter({ hasText: 'Moved “Sub” to Target' });
    await expect(folderMoveToast).toBeVisible();
    await expect.poll(() => readdir(targetDir)).toContain('Sub');
    await expect.poll(() => readdir(inboxDir)).not.toContain('Sub');
    await folderMoveToast.getByRole('button', { name: 'Undo' }).click();
    await expect(page.getByTestId('toast').filter({ hasText: 'Moved “Sub” back' })).toBeVisible();
    await expect.poll(() => readdir(inboxDir)).toContain('Sub');
    await expect.poll(() => readdir(targetDir)).not.toContain('Sub');

    // 4. Attempting to drag the Notes root folder onto Target is refused.
    await notesRootBtn.dragTo(targetBtn);
    await expect(page.getByTestId('toast').filter({ hasText: 'Moved “Notes”' })).toHaveCount(0);
    await expect.poll(() => readdir(targetDir)).not.toContain('Notes');
  });

  test('hides chevrons on leaf and hidden-only folders, toggles on double-click, and supports folder right-click menus', async ({ page, context, origin, dataDir }) => {
    const notesRoot = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes');
    await mkdir(join(notesRoot, 'Leaf'), { recursive: true });
    await mkdir(join(notesRoot, 'HiddenOnly', '.secret'), { recursive: true });
    await mkdir(join(notesRoot, 'Parent', 'Child'), { recursive: true });
    await writeFile(join(notesRoot, 'Parent', 'Child', 'Nested.md'), '# Nested\n');
    const older = new Date(Date.now() - 3600_000);
    await utimes(join(notesRoot, 'Parent', 'Child', 'Nested.md'), older, older);
    await writeFile(join(notesRoot, 'HiddenOnly', 'Visible.md'), '# Visible\n');
    await writeFile(join(notesRoot, 'Leaf', 'OnlyNote.md'), '# OnlyNote\n');
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');
    await page.setViewportSize({ width: 1440, height: 900 });

    await page.goto('/notes');
    const tree = page.getByRole('navigation', { name: 'Note Folders' });
    const heading = page.getByTestId('notes-list-pane').getByRole('heading', { level: 2 });

    // Leaf (notes only) and HiddenOnly (only a dot-folder inside) show no expand chevron before ever opening.
    const leafBtn = tree.getByRole('button', { name: 'Leaf', exact: true });
    const hiddenOnlyBtn = tree.getByRole('button', { name: 'HiddenOnly', exact: true });
    const parentBtn = tree.getByRole('button', { name: 'Parent', exact: true });
    await expect(leafBtn).toBeVisible();
    await expect(hiddenOnlyBtn).toBeVisible();
    await expect(parentBtn).toBeVisible();
    await expect(tree.getByRole('button', { name: /^(Expand|Collapse) Leaf$/ })).toHaveCount(0);
    await expect(tree.getByRole('button', { name: /^(Expand|Collapse) HiddenOnly$/ })).toHaveCount(0);
    await expect(tree.getByRole('button', { name: 'Expand Parent', exact: true })).toBeVisible();

    // Single click on Parent opens it without expanding; double-click expands and collapses it.
    await parentBtn.click();
    await expect(heading).toHaveText('Parent');
    await expect(tree.getByRole('button', { name: 'Child', exact: true })).toHaveCount(0);
    await parentBtn.dblclick();
    const childBtn = tree.getByRole('button', { name: 'Child', exact: true });
    await expect(childBtn).toBeVisible();
    await expect(tree.getByRole('button', { name: 'Collapse Parent', exact: true })).toBeVisible();
    await expect(tree.getByRole('button', { name: /^(Expand|Collapse) Child$/ })).toHaveCount(0);
    await parentBtn.dblclick();
    await expect(childBtn).toHaveCount(0);
    await expect(tree.getByRole('button', { name: 'Expand Parent', exact: true })).toBeVisible();

    // Creating a first subfolder in Leaf makes Leaf's chevron appear live; deleting it via right-click removes the chevron.
    await leafBtn.click();
    await expect(heading).toHaveText('Leaf');
    await page.getByRole('button', { name: 'New folder', exact: true }).click();
    await page.getByRole('textbox', { name: 'New folder name in Leaf' }).fill('FirstSub');
    await page.keyboard.press('Enter');
    await expect(tree.getByRole('button', { name: 'Collapse Leaf', exact: true })).toBeVisible();
    const firstSubBtn = tree.getByRole('button', { name: 'FirstSub', exact: true });
    await expect(firstSubBtn).toBeVisible();

    // Shift+right-click on a folder lets the browser's native menu through.
    await firstSubBtn.click({ button: 'right', modifiers: ['Shift'] });
    await expect(page.getByRole('menu', { name: 'Actions for folder FirstSub' })).toHaveCount(0);
    expect(await firstSubBtn.evaluate((el) => el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, shiftKey: true })))).toBe(true);

    // Right-click on the Notes root folder offers non-destructive actions only.
    const notesRootBtn = tree.getByRole('button', { name: 'Notes', exact: true });
    await notesRootBtn.click({ button: 'right' });
    const rootMenu = page.getByRole('menu', { name: 'Actions for folder Notes' });
    await expect(rootMenu.getByRole('menuitem')).toHaveText(['New note', 'New subfolder', 'Show in Drive']);
    await page.keyboard.press('Escape');
    await expect(rootMenu).toBeHidden();

    // Right-click on a subfolder offers full folder actions; Rename works inline and Delete removes the folder & parent's chevron.
    await firstSubBtn.click({ button: 'right' });
    const subMenu = page.getByRole('menu', { name: 'Actions for folder FirstSub' });
    await expect(subMenu.getByRole('menuitem')).toHaveText(['New note', 'New subfolder', 'Rename', 'Move…', 'Show in Drive', 'Move to Trash']);
    await subMenu.getByRole('menuitem', { name: 'Rename' }).click();
    const renameInput = tree.getByRole('textbox', { name: 'Rename folder FirstSub' });
    await expect(renameInput).toBeFocused();
    await renameInput.fill('RenamedSub');
    await page.keyboard.press('Enter');
    const renamedBtn = tree.getByRole('button', { name: 'RenamedSub', exact: true });
    await expect(renamedBtn).toBeVisible();

    await renamedBtn.click({ button: 'right' });
    const renamedMenu = page.getByRole('menu', { name: 'Actions for folder RenamedSub' });
    await renamedMenu.getByRole('menuitem', { name: 'Move to Trash' }).click();
    await expect(page.getByTestId('toast').filter({ hasText: 'Moved "RenamedSub" to Trash' })).toBeVisible();
    await expect(renamedBtn).toHaveCount(0);
    await expect(tree.getByRole('button', { name: /^(Expand|Collapse) Leaf$/ })).toHaveCount(0);
  });

  test('Show in Drive opens the note folder with the file selected and scrolled into view without preview, even past the first page', async ({ page, context, origin, dataDir }) => {
    const notesRoot = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes');
    const smallDir = join(notesRoot, 'RevealSmall');
    const pagedDir = join(notesRoot, 'RevealPaged');
    await mkdir(smallDir, { recursive: true });
    await mkdir(pagedDir, { recursive: true });

    for (const title of ['Alpha', 'Bravo', 'Charlie']) {
      await writeFile(join(smallDir, `${title}.md`), `# ${title}\n\nBody of ${title}.\n`);
    }

    // 57 items alphabetically before Zulu Target so Zulu Target lands on page 2 of Drive (page size 50),
    // with older mtimes so Zulu Target sits at the top of Notes' list.
    const older = new Date(Date.now() - 24 * 3600_000);
    for (let i = 1; i <= 57; i++) {
      const file = join(pagedDir, `Item ${String(i).padStart(2, '0')}.md`);
      await writeFile(file, `# Item ${i}\n`);
      await utimes(file, older, older);
    }
    await writeFile(join(pagedDir, 'Zulu Target.md'), '# Zulu Target\n\nOn the second Drive page.\n');

    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');
    await page.setViewportSize({ width: 1440, height: 900 });

    // 1. Row ⋯ menu -> Show in Drive selects the file in Drive without opening a preview.
    await page.goto('/notes');
    const tree = page.getByRole('navigation', { name: 'Note Folders' });
    const list = page.getByRole('navigation', { name: 'Notes list' });
    await tree.getByRole('button', { name: 'RevealSmall', exact: true }).click();
    await expect(list.getByRole('link')).toHaveCount(3);

    await list.getByRole('button', { name: 'Actions for Bravo', exact: true }).click();
    await page.getByRole('menu', { name: 'Actions for Bravo' }).getByRole('menuitem', { name: 'Show in Drive' }).click();

    const smallTable = page.getByRole('table', { name: 'RevealSmall list' });
    const bravoLink = smallTable.getByRole('link', { name: 'Bravo.md', exact: true });
    const bravoRow = smallTable.getByRole('row').filter({ has: page.getByRole('link', { name: 'Bravo.md', exact: true }) });
    const selectionBar = page.getByRole('group', { name: 'Selection actions' });

    await expect(bravoRow).toHaveAttribute('data-selected', 'true');
    await expect(selectionBar.getByText('1 selected', { exact: true })).toBeVisible();
    await expect(bravoLink).toBeFocused();
    await expect(page.getByTestId('drive-lightbox')).toHaveCount(0);
    await expect(page.getByTestId('note-editor-pane')).toHaveCount(0);
    await expect(page).not.toHaveURL(/select=|preview=|file=/);

    // One-shot reveal stays consumed: clicking another row selects it cleanly without snapping back.
    const alphaRow = smallTable.getByRole('row').filter({ has: page.getByRole('link', { name: 'Alpha.md', exact: true }) });
    await alphaRow.getByRole('cell').nth(1).click();
    await expect(alphaRow).toHaveAttribute('data-selected', 'true');
    await expect(bravoRow).not.toHaveAttribute('data-selected');

    // 2. Editor header ⋯ menu -> Show in Drive also selects without opening a preview.
    await page.goto('/notes');
    await tree.getByRole('button', { name: 'RevealSmall', exact: true }).click();
    await list.getByRole('link', { name: /^Charlie/ }).click();
    await expect(page.getByTestId('note-path')).toHaveText('Notes/RevealSmall/Charlie.md');
    await page.getByTestId('note-editor-pane').getByRole('button', { name: 'Actions for Charlie', exact: true }).click();
    await page.getByRole('menu', { name: 'Actions for Charlie' }).getByRole('menuitem', { name: 'Show in Drive' }).click();

    const charlieLink = smallTable.getByRole('link', { name: 'Charlie.md', exact: true });
    await expect(smallTable.getByRole('row').filter({ has: page.getByRole('link', { name: 'Charlie.md', exact: true }) })).toHaveAttribute('data-selected', 'true');
    await expect(charlieLink).toBeFocused();
    await expect(page.getByTestId('drive-lightbox')).toHaveCount(0);
    await expect(page.getByTestId('note-editor-pane')).toHaveCount(0);
    await expect(page).not.toHaveURL(/select=|preview=|file=/);

    // 3. Past the first Drive page: right-click Show in Drive auto-pages until found, selects, and scrolls into view.
    await page.goto('/notes');
    await tree.getByRole('button', { name: 'RevealPaged', exact: true }).click();
    const zuluNoteLink = list.getByRole('link', { name: /^Zulu Target/ });
    await expect(zuluNoteLink).toBeVisible();
    await zuluNoteLink.click({ button: 'right' });
    await page.getByRole('menu', { name: 'Actions for Zulu Target' }).getByRole('menuitem', { name: 'Show in Drive' }).click();

    const pagedTable = page.getByRole('table', { name: 'RevealPaged list' });
    const zuluDriveLink = pagedTable.getByRole('link', { name: 'Zulu Target.md', exact: true });
    const zuluDriveRow = pagedTable.getByRole('row').filter({ has: page.getByRole('link', { name: 'Zulu Target.md', exact: true }) });

    await expect(zuluDriveRow).toHaveAttribute('data-selected', 'true');
    await expect(selectionBar.getByText('1 selected', { exact: true })).toBeVisible();
    await expect(zuluDriveLink).toBeFocused();
    await expect(page.getByTestId('drive-lightbox')).toHaveCount(0);
    await expect(page.getByTestId('note-editor-pane')).toHaveCount(0);
    await expect(page).not.toHaveURL(/select=|preview=|file=/);

    // The row on page 2 is actually scrolled into the visible viewport below the sticky header/bar.
    await expect.poll(async () => zuluDriveRow.evaluate((el) => {
      const box = el.getBoundingClientRect();
      return {
        scrollY: window.scrollY,
        inView: box.top >= 90 && box.bottom <= window.innerHeight,
      };
    })).toEqual({ scrollY: expect.any(Number), inView: true });
    expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);

    // Selecting a neighboring row after paging does not snap back.
    const item57Row = pagedTable.getByRole('row').filter({ has: page.getByRole('link', { name: 'Item 57.md', exact: true }) });
    await item57Row.getByRole('cell').nth(1).click();
    await expect(item57Row).toHaveAttribute('data-selected', 'true');
    await expect(zuluDriveRow).not.toHaveAttribute('data-selected');
  });

  test('OIDC logout with an unsaved Note triggers no browser leave prompt while reload and in-app navigation stay guarded', async ({ page, context, origin, dataDir }) => {
    const notesRoot = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes');
    await mkdir(notesRoot, { recursive: true });
    await writeFile(join(notesRoot, 'Unsaved.md'), '# Unsaved\n\nOriginal text.\n');
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');

    // Present the Instance as OIDC-enabled so sign-out uses the browser form navigation path.
    await page.route('**/api/v1/meta', async (route) => {
      const response = await route.fetch();
      const body = await response.json() as components['schemas']['MetaResponseBody'];
      await route.fulfill({
        response,
        json: { ...body, oidc: { ...body.oidc, available: true, button_label: 'Example ID' } },
      });
    });

    // Reject note PUT saves so the edited Note deterministically remains dirty.
    await page.route('**/api/v1/notes/*', async (route) => {
      if (route.request().method() === 'PUT') {
        await route.fulfill({
          status: 500,
          contentType: 'application/problem+json',
          body: JSON.stringify({ title: 'Storage unavailable', detail: 'Disk temporarily unavailable.' }),
        });
        return;
      }
      await route.continue();
    });

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/notes');
    await page.getByRole('navigation', { name: 'Notes list' }).getByRole('link', { name: /^Unsaved/ }).click();
    const editor = page.locator('.cm-content');
    await expect(editor).toContainText('Original text.');

    // Make an edit and wait for the dirty indicator.
    await editor.click();
    await page.keyboard.press('ControlOrMeta+End');
    await page.keyboard.insertText('\nUnsaved OIDC logout check.');
    await expect(page.getByTestId('nav-notes-draft-dot')).toBeVisible();

    // 1. Browser reload IS blocked by the Shell unload-guard registry while the Note is dirty.
    const reloadDialogPromise = page.waitForEvent('dialog');
    const reloadPromise = page.evaluate(() => { window.location.reload(); });
    const reloadDialog = await reloadDialogPromise;
    expect(reloadDialog.type()).toBe('beforeunload');
    await reloadDialog.dismiss();
    await reloadPromise;

    // 2. In-app TanStack Router navigation STILL blocks with the unsaved-changes dialog.
    await page.getByTestId('nav-drive').click();
    const leaveDialog = page.getByTestId('leave-unsaved-dialog');
    await expect(leaveDialog).toBeVisible();
    await leaveDialog.getByRole('button', { name: 'Stay on note' }).click();
    await expect(leaveDialog).toBeHidden();
    await expect(page).toHaveURL(/\/notes\//);

    // 3. OIDC sign-out form navigation suppresses the unload guard: no browser prompt appears.
    await page.route('**/api/v1/auth/logout', async (route) => {
      if (route.request().method() === 'POST') {
        await route.fetch();
        await route.fulfill({
          status: 303,
          headers: { location: origin + '/login?oidc_logout=1' },
        });
        return;
      }
      await route.continue();
    });

    let sawUnexpectedDialog = false;
    const onDialog = async (dialog: import('@playwright/test').Dialog) => {
      sawUnexpectedDialog = true;
      await dialog.accept();
    };
    page.on('dialog', onDialog);
    try {
      const userMenu = await openUserMenu(page);
      await userMenu.getByRole('menuitem', { name: 'Sign out' }).click();
      await expect(page).toHaveURL(/\/login\?oidc_logout=1/);
      expect(sawUnexpectedDialog).toBe(false);
    } finally {
      page.off('dialog', onDialog);
    }
  });

  test('autocompletes # tags in the Notes editor from merged Notes and Tasks tags while keeping the Notes sidebar Notes-only', async ({
    page,
    context,
    origin,
    dataDir,
  }) => {
    const root = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes');
    await mkdir(root, { recursive: true });
    await writeFile(join(root, 'Field Notes.md'), '# Field Notes\n\nTagged #note-only.\n');
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');

    // Seed a Task with a nested tag that does not exist in any Note yet.
    await post(context, origin, '/tasks', {
      title: 'Deploy shared tags',
      tags: ['project/outpost'],
    });

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/notes');
    await page.getByRole('navigation', { name: 'Notes list' }).getByRole('link', { name: /^Field Notes/ }).click();
    const editor = page.locator('.cm-content');
    await expect(editor).toContainText('Tagged #note-only.');

    // Notes sidebar Tags tree stays strictly Notes-only (no task-only tag #project/outpost).
    const tagBrowser = page.locator('.notes-tag-browser');
    await tagBrowser.locator('summary').click();
    await expect(tagBrowser).toContainText('#note-only');
    await expect(tagBrowser).not.toContainText('#project/outpost');

    // Typing '#out' in the Notes editor suggests '#project/outpost' via GET /api/v1/tags (nested-segment match).
    await editor.click();
    await page.keyboard.press('ControlOrMeta+End');
    await page.keyboard.type('\nShared tag #out');
    const completionPopup = page.locator('.cm-tooltip-autocomplete');
    await expect(completionPopup).toBeVisible();
    await expect(completionPopup).toContainText('#project/outpost');
    await completionPopup.getByRole('option', { name: /#project\/outpost/ }).click();
    await expect(editor).toContainText('Shared tag #project/outpost');

    // Typing a new tag prefix offers 'Create #brandnew'.
    await page.keyboard.type(' #brandnew');
    await expect(completionPopup).toBeVisible();
    await expect(completionPopup).toContainText('Create #brandnew');
    await page.keyboard.press('Escape');
    await expect(completionPopup).toHaveCount(0);
  });

  test('expands root Notes and subfolder context menus with New note, New subfolder, Move… (with Undo), Show in Drive, and narrow picker coordination', async ({
    page,
    context,
    origin,
    dataDir,
  }) => {
    const notes = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes');
    await mkdir(join(notes, 'Work', 'Deep'), { recursive: true });
    await mkdir(join(notes, 'Archive'), { recursive: true });
    await writeFile(join(notes, 'Work', 'Spec.md'), '# Spec\n\nBody.\n');
    await writeFile(join(notes, 'Work', 'Deep', 'Nested.md'), '# Nested\n\nInside deep.\n');
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/notes');
    const tree = page.getByRole('navigation', { name: 'Note Folders' });
    const heading = page.getByTestId('notes-list-pane').getByRole('heading', { level: 2 });
    const rootBtn = tree.getByRole('button', { name: 'Notes', exact: true });
    const workBtn = tree.getByRole('button', { name: 'Work', exact: true });
    const archiveBtn = tree.getByRole('button', { name: 'Archive', exact: true });
    await expect(rootBtn).toBeVisible();
    await expect(workBtn).toBeVisible();
    await expect(archiveBtn).toBeVisible();

    // Hovering root Notes reveals its ⋯ menu button with non-destructive actions only.
    const rootMore = tree.getByRole('button', { name: 'Actions for folder Notes', exact: true });
    await page.mouse.move(0, 0);
    await expect(rootMore).toHaveCSS('opacity', '0');
    await rootBtn.hover();
    await expect(rootMore).toHaveCSS('opacity', '1');
    await rootMore.click();
    const rootMenu = page.getByRole('menu', { name: 'Actions for folder Notes' });
    await expect(rootMenu.getByRole('menuitem')).toHaveText(['New note', 'New subfolder', 'Show in Drive']);
    await page.keyboard.press('Escape');
    await expect(rootMenu).toBeHidden();

    // Right-clicking root Notes -> New subfolder creates a subfolder inside Notes.
    await rootBtn.click({ button: 'right' });
    await expect(rootMenu.getByRole('menuitem')).toHaveText(['New note', 'New subfolder', 'Show in Drive']);
    await rootMenu.getByRole('menuitem', { name: 'New subfolder' }).click();
    const newFolderDialog = page.getByTestId('notes-new-folder-dialog');
    await expect(newFolderDialog).toBeVisible();
    await expect(newFolderDialog.getByLabel('Name')).toBeFocused();
    await newFolderDialog.getByLabel('Name').fill('Scratch');
    await newFolderDialog.getByRole('button', { name: 'Create folder' }).click();
    await expect(newFolderDialog).toHaveCount(0);
    await expect(tree.getByRole('button', { name: 'Scratch', exact: true })).toBeVisible();
    await expect(heading).toHaveText('Scratch');
    await expect.poll(() => readdir(notes)).toContain('Scratch');

    // Right-clicking root Notes -> New note creates a note in Notes and focuses its title.
    await rootBtn.click({ button: 'right' });
    await rootMenu.getByRole('menuitem', { name: 'New note' }).click();
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Untitled.md');
    await expect(heading).toHaveText('Notes');
    const titleInput = page.getByTestId('note-title-input');
    await expect(titleInput).toBeFocused();
    await page.keyboard.type('RootNote');
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('note-path')).toHaveText('Notes/RootNote.md');

    // Right-clicking a subfolder offers all 6 actions with Delete marked danger.
    await workBtn.click({ button: 'right' });
    const workMenu = page.getByRole('menu', { name: 'Actions for folder Work' });
    await expect(workMenu.getByRole('menuitem')).toHaveText(['New note', 'New subfolder', 'Rename', 'Move…', 'Show in Drive', 'Move to Trash']);
    await expect(workMenu.getByRole('menuitem', { name: 'Move to Trash' })).toHaveAttribute('data-tone', 'danger');

    // Subfolder Move… opens NoteMoveDialog, disables current parent, self, and descendants, and moves with Undo.
    await workMenu.getByRole('menuitem', { name: 'Move…' }).click();
    const moveDialog = page.getByRole('dialog', { name: 'Move folder' });
    await expect(moveDialog).toBeVisible();
    const radioGroup = moveDialog.getByRole('radiogroup', { name: 'Note folders' });
    await expect(radioGroup.getByRole('radio', { name: /^Notes/ })).toBeDisabled();
    await expect(radioGroup.getByRole('radio', { name: 'Work', exact: true })).toBeDisabled();
    // Expanding Work inside the Move dialog keeps its descendant Deep disabled too.
    await moveDialog.getByRole('button', { name: 'Expand Work', exact: true }).click();
    await expect(radioGroup.getByRole('radio', { name: 'Deep', exact: true })).toBeDisabled();
    await expect(radioGroup.getByRole('radio', { name: 'Archive', exact: true })).toBeEnabled();
    await radioGroup.getByText('Archive', { exact: true }).click();
    await moveDialog.getByRole('button', { name: 'Move', exact: true }).click();
    await expect(moveDialog).toHaveCount(0);
    const moveToast = page.getByTestId('toast').filter({ hasText: 'Moved “Work” to Archive' });
    await expect(moveToast).toBeVisible();
    await expect.poll(() => readdir(join(notes, 'Archive'))).toContain('Work');

    // Undo restores Work back under Notes.
    await moveToast.getByRole('button', { name: 'Undo' }).click();
    await expect(page.getByTestId('toast').filter({ hasText: 'Moved “Work” back' })).toBeVisible();
    await expect.poll(() => readdir(notes)).toContain('Work');

    // Show in Drive from root Notes opens Notes directly in Drive.
    await rootBtn.click({ button: 'right' });
    await rootMenu.getByRole('menuitem', { name: 'Show in Drive' }).click();
    await expect(page).toHaveURL(/\/drive\?folder=/);
    await expect(page.getByRole('table', { name: 'Notes list' })).toBeVisible();

    // Narrow (<1100px) viewport: actions inside <Popover className="notes-folder-picker"> close the popover cleanly
    // before opening dialogs or focusing inputs.
    await page.setViewportSize({ width: 1024, height: 768 });
    await page.goto('/notes');
    const pickerButton = page.locator('.notes-list-picker');
    const picker = page.getByTestId('notes-folder-picker');

    // 1. New subfolder from narrow picker closes popover and focuses Name input in dialog.
    await pickerButton.click();
    await expect(picker).toBeVisible();
    await picker.getByRole('button', { name: 'Archive', exact: true }).click({ button: 'right' });
    await page.getByRole('menu', { name: 'Actions for folder Archive' }).getByRole('menuitem', { name: 'New subfolder' }).click();
    await expect(picker).toHaveCount(0);
    await expect(newFolderDialog).toBeVisible();
    await expect(newFolderDialog.getByLabel('Name')).toBeFocused();
    await newFolderDialog.getByLabel('Name').fill('Q1');
    await newFolderDialog.getByRole('button', { name: 'Create folder' }).click();
    await expect(newFolderDialog).toHaveCount(0);
    await expect(pickerButton).toContainText('Q1');
    await expect.poll(() => readdir(join(notes, 'Archive'))).toContain('Q1');

    // 2. Rename from narrow picker closes popover and opens Rename folder dialog with focus.
    await pickerButton.click();
    await expect(picker).toBeVisible();
    await picker.getByRole('button', { name: 'Actions for folder Q1', exact: true }).click();
    await page.getByRole('menu', { name: 'Actions for folder Q1' }).getByRole('menuitem', { name: 'Rename' }).click();
    await expect(picker).toHaveCount(0);
    const renameDialog = page.getByTestId('notes-rename-folder-dialog');
    await expect(renameDialog).toBeVisible();
    await expect(renameDialog.getByLabel('Name')).toBeFocused();
    await renameDialog.getByLabel('Name').fill('Q1 Archive');
    await renameDialog.getByRole('button', { name: 'Rename', exact: true }).click();
    await expect(renameDialog).toHaveCount(0);
    await expect(pickerButton).toContainText('Q1 Archive');
    await expect.poll(() => readdir(join(notes, 'Archive'))).toContain('Q1 Archive');

    // 3. Move… from narrow picker closes popover and opens Move folder dialog cleanly.
    await pickerButton.click();
    await expect(picker).toBeVisible();
    await picker.getByRole('button', { name: 'Q1 Archive', exact: true }).click({ button: 'right' });
    await page.getByRole('menu', { name: 'Actions for folder Q1 Archive' }).getByRole('menuitem', { name: 'Move…' }).click();
    await expect(picker).toHaveCount(0);
    await expect(moveDialog).toBeVisible();
    // Moving nested folder Q1 Archive up to root Notes is enabled; current parent Archive is disabled.
    await expect(radioGroup.getByRole('radio', { name: 'Notes', exact: true })).toBeEnabled();
    await expect(radioGroup.getByRole('radio', { name: /^Archive/ })).toBeDisabled();
    await radioGroup.getByText('Notes', { exact: true }).click();
    await moveDialog.getByRole('button', { name: 'Move', exact: true }).click();
    await expect(moveDialog).toHaveCount(0);
    await expect.poll(() => readdir(notes)).toContain('Q1 Archive');

    // 4. New note from narrow picker closes popover, creates note in folder, and focuses title.
    await pickerButton.click();
    await expect(picker).toBeVisible();
    await picker.getByRole('button', { name: 'Work', exact: true }).click({ button: 'right' });
    await page.getByRole('menu', { name: 'Actions for folder Work' }).getByRole('menuitem', { name: 'New note' }).click();
    await expect(picker).toHaveCount(0);
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Work/Untitled.md');
    await expect(page.getByTestId('note-title-input')).toBeFocused();

    // 5. Show in Drive from narrow picker closes popover and opens the subfolder in Drive.
    await pickerButton.click();
    await expect(picker).toBeVisible();
    await picker.getByRole('button', { name: 'Work', exact: true }).click({ button: 'right' });
    await page.getByRole('menu', { name: 'Actions for folder Work' }).getByRole('menuitem', { name: 'Show in Drive' }).click();
    await expect(picker).toHaveCount(0);
    await expect(page).toHaveURL(/\/drive\?folder=/);
    await expect(page.getByRole('table', { name: 'Work list' })).toBeVisible();
  });

  test('renders wrapped tag pills sorted by count with Show more/less, multi-select OR filtering, removable chips, Clear tags, and legacy tag URL', async ({
    page,
    context,
    origin,
    dataDir,
  }) => {
    const notes = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes');
    await mkdir(notes, { recursive: true });
    // Seed 5 notes producing 55 distinct tags so page 1 (50 items) has has_more=true:
    // popular(3), personal(2), work(2), extra01..extra50(1), work/alpha(1), work/beta(1).
    await writeFile(join(notes, 'Work Alpha.md'), '# Work Alpha\n\n#popular #work/alpha\n');
    await writeFile(join(notes, 'Work Beta.md'), '# Work Beta\n\n#popular #work/beta\n');
    await writeFile(join(notes, 'Personal One.md'), '# Personal One\n\n#popular #personal\n');
    await writeFile(join(notes, 'Personal Two.md'), '# Personal Two\n\n#personal\n');
    const extraTags = Array.from({ length: 50 }, (_, i) => `#extra${String(i + 1).padStart(2, '0')}`).join(' ');
    await writeFile(join(notes, 'Extra Tags.md'), `# Extra Tags\n\n${extraTags}\n`);
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/notes');

    const tagBrowser = page.locator('.notes-tag-browser');
    await tagBrowser.locator('summary').click();

    const pillGroup = tagBrowser.getByTestId('notes-tag-pills');
    const pills = pillGroup.locator('.tag-browser-pill');
    // Shows top 10 most-used tags first (count DESC, path ASC) as flat wrapped pills, not a nested tree.
    await expect(pills).toHaveCount(10);
    await expect(tagBrowser.locator('.notes-tag-tree')).toHaveCount(0);
    await expect(pills.nth(0)).toHaveAccessibleName('#popular 3');
    await expect(pills.nth(1)).toHaveAccessibleName('#personal 2');
    await expect(pills.nth(2)).toHaveAccessibleName('#work 2');

    // First "Show more" expands to page 1's 50 loaded tags while keeping "Show more" for page 2.
    await expect(tagBrowser.getByRole('button', { name: 'Show more', exact: true })).toBeVisible();
    await tagBrowser.getByRole('button', { name: 'Show more', exact: true }).click();
    await expect(pills).toHaveCount(50);
    await expect(tagBrowser.getByRole('button', { name: 'Show less', exact: true })).toBeVisible();
    await expect(tagBrowser.getByRole('button', { name: 'Show more', exact: true })).toBeVisible();

    // Second "Show more" fetches the next page (composite count+path cursor) revealing #work/alpha and #work/beta as flat pills.
    await tagBrowser.getByRole('button', { name: 'Show more', exact: true }).click();
    await expect(pills).toHaveCount(55);
    await expect(pillGroup.getByRole('button', { name: '#work/alpha 1', exact: true })).toBeVisible();
    await expect(pillGroup.getByRole('button', { name: '#work/beta 1', exact: true })).toBeVisible();
    await expect(tagBrowser.getByRole('button', { name: 'Show more', exact: true })).toHaveCount(0);
    await expect(tagBrowser.getByRole('button', { name: 'Show less', exact: true })).toBeVisible();

    // "Show less" collapses back to the top 10 pills.
    await tagBrowser.getByRole('button', { name: 'Show less', exact: true }).click();
    await expect(pills).toHaveCount(10);
    await expect(tagBrowser.getByRole('button', { name: 'Show more', exact: true })).toBeVisible();

    // Plain click toggles #work (ancestor match returns Work Alpha and Work Beta).
    const workPill = pillGroup.getByRole('button', { name: '#work 2', exact: true });
    const personalPill = pillGroup.getByRole('button', { name: '#personal 2', exact: true });
    await workPill.click();
    await expect(workPill).toHaveAttribute('aria-pressed', 'true');

    const results = page.getByRole('region', { name: 'Notes search results' });
    await expect(results.getByRole('status')).toHaveText('2 results');
    await expect(results.getByRole('link', { name: 'Work Alpha', exact: true })).toBeVisible();
    await expect(results.getByRole('link', { name: 'Work Beta', exact: true })).toBeVisible();
    await expect(results.getByRole('link', { name: 'Personal One', exact: true })).toHaveCount(0);

    // Plain click on a second tag pill adds it with OR semantics (2 + 2 = 4 results).
    await personalPill.click();
    await expect(workPill).toHaveAttribute('aria-pressed', 'true');
    await expect(personalPill).toHaveAttribute('aria-pressed', 'true');
    await expect(results.getByRole('status')).toHaveText('4 results');
    await expect(results.getByRole('link', { name: 'Personal One', exact: true })).toBeVisible();
    await expect(results.getByRole('link', { name: 'Personal Two', exact: true })).toBeVisible();

    // Active tag chips are shown and individually removable.
    const chips = results.getByTestId('notes-search-chips');
    await expect(chips.getByRole('button', { name: 'Remove tag #work', exact: true })).toBeVisible();
    await expect(chips.getByRole('button', { name: 'Remove tag #personal', exact: true })).toBeVisible();
    await chips.getByRole('button', { name: 'Remove tag #work', exact: true }).click();
    await expect(workPill).toHaveAttribute('aria-pressed', 'false');
    await expect(personalPill).toHaveAttribute('aria-pressed', 'true');
    await expect(results.getByRole('status')).toHaveText('2 results');
    await expect(results.getByRole('link', { name: 'Work Alpha', exact: true })).toHaveCount(0);

    // Clear tags clears all active tag filters and returns to the normal note list.
    await chips.getByRole('button', { name: 'Clear tags', exact: true }).click();
    await expect(results).toHaveCount(0);
    await expect(personalPill).toHaveAttribute('aria-pressed', 'false');
    await expect(page.getByRole('navigation', { name: 'Notes list' })).toBeVisible();

    // Legacy singular ?tag= URL param remains backward-compatible and keeps a below-top-10 / unloaded tag visible and pressed.
    await page.goto('/notes?tag=work/alpha');
    await expect(results.getByRole('status')).toHaveText('1 result');
    await expect(results.getByRole('button', { name: 'Remove tag #work/alpha', exact: true })).toBeVisible();
    await tagBrowser.locator('summary').click();
    const rarePill = pillGroup.getByRole('button', { name: '#work/alpha', exact: true });
    await expect(rarePill).toBeVisible();
    await expect(rarePill).toHaveAttribute('aria-pressed', 'true');
  });

  test('trashes focused and multi-selected notes with Backspace and Meta+Backspace while guarding Ctrl+Backspace, repeat holds, ? card, Recently deleted, and Scratchpad', async ({ page, context, origin, dataDir }) => {
    const folder = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes', 'TrashKeys');
    await mkdir(folder, { recursive: true });
    for (const title of ['Alpha', 'Bravo', 'Charlie']) {
      await writeFile(join(folder, `${title}.md`), `Body of ${title}\n`);
    }
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');
    await page.setViewportSize({ width: 1440, height: 900 });

    await page.goto('/notes');
    const tree = page.getByRole('navigation', { name: 'Note Folders' });
    await tree.getByRole('button', { name: 'TrashKeys', exact: true }).click();
    const list = page.getByRole('navigation', { name: 'Notes list' });
    await expect(list.getByRole('link')).toHaveCount(3);
    const linkOf = (title: string) => list.getByRole('link', { name: new RegExp(`^${title}`) });
    const toast = page.getByTestId('toast');

    // Open Charlie so an editor pane is visible beside the list while testing list-scoped shortcuts.
    await linkOf('Charlie').click();
    await expect(page.getByTestId('note-path')).toHaveText('Notes/TrashKeys/Charlie.md');

    // Repeated key-hold events (event.repeat) and Ctrl+Backspace never trash a focused note.
    await linkOf('Alpha').focus();
    await linkOf('Alpha').evaluate((el) => {
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', code: 'Delete', repeat: true, bubbles: true, cancelable: true }));
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', code: 'Backspace', repeat: true, bubbles: true, cancelable: true }));
    });
    await page.keyboard.press('Control+Backspace');
    await expect(list.getByRole('link')).toHaveCount(3);
    await expect(toast).toHaveCount(0);

    // Row control (Pin button) and folder tree focus do not trigger notes.trash.
    await list.getByRole('button', { name: 'Pin Alpha', exact: true }).focus();
    await page.keyboard.press('Backspace');
    await tree.getByRole('button', { name: 'TrashKeys', exact: true }).focus();
    await page.keyboard.press('Delete');
    await expect(list.getByRole('link')).toHaveCount(3);
    await expect(toast).toHaveCount(0);

    // Plain Backspace on a focused row trashes the note with Undo and moves focus to the next row.
    await linkOf('Alpha').focus();
    await page.keyboard.press('Backspace');
    const alphaToast = toast.filter({ hasText: 'Moved "Alpha" to Trash' });
    await expect(alphaToast).toBeVisible();
    await expect(linkOf('Alpha')).toHaveCount(0);
    await alphaToast.getByRole('button', { name: 'Undo' }).click();
    await expect(linkOf('Alpha')).toBeVisible();
    await expect(alphaToast).toHaveCount(0);

    // macOS Meta+Backspace (⌘⌫) on a focused row trashes the note with Undo.
    await linkOf('Alpha').focus();
    await page.keyboard.press('Meta+Backspace');
    await expect(alphaToast).toBeVisible();
    await expect(linkOf('Alpha')).toHaveCount(0);
    await alphaToast.getByRole('button', { name: 'Undo' }).click();
    await expect(linkOf('Alpha')).toBeVisible();
    await expect(alphaToast).toHaveCount(0);

    // Multi-selection Backspace trashes all selected notes together with Undo.
    await linkOf('Alpha').click();
    await linkOf('Bravo').click({ modifiers: ['ControlOrMeta'] });
    await expect(page.getByTestId('notes-bulk-bar').getByRole('status')).toHaveText('2 selected');
    await linkOf('Alpha').focus();
    await page.keyboard.press('Backspace');
    const batchToast = toast.filter({ hasText: 'Moved 2 notes to Trash' });
    await expect(batchToast).toBeVisible();
    await expect(list.getByRole('link')).toHaveCount(1);
    await batchToast.getByRole('button', { name: 'Undo' }).click();
    await expect(list.getByRole('link')).toHaveCount(3);
    await expect(batchToast).toHaveCount(0);

    // While the ? shortcut card is open, Move to Trash shows once with Delete and Delete/Backspace/Meta+Backspace are blocked.
    await linkOf('Alpha').focus();
    await page.keyboard.press('?');
    const card = page.getByTestId('shortcut-guide');
    await expect(card).toBeVisible();
    const trashRows = card.locator('.shortcut-card-row', { hasText: 'Move to Trash' });
    await expect(trashRows).toHaveCount(1);
    await expect(trashRows.locator('kbd')).toHaveText(['Delete']);
    await page.keyboard.press('Delete');
    await page.keyboard.press('Backspace');
    await page.keyboard.press('Meta+Backspace');
    await expect(card).toBeVisible();
    await expect(list.getByRole('link')).toHaveCount(3);
    await expect(toast).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(card).toHaveCount(0);

    // Inside the note title input and CodeMirror editor, Backspace/Delete/Meta+Backspace edit text and never trash.
    await linkOf('Charlie').click();
    const titleInput = page.getByTestId('note-title-input');
    await titleInput.click();
    await page.keyboard.press('End');
    await page.keyboard.press('Backspace');
    await expect(titleInput).toHaveValue('Charli');
    await titleInput.fill('Charlie');
    await page.keyboard.press('Enter');
    const editor = page.getByRole('textbox', { name: 'Note editor' });
    await editor.click();
    await page.keyboard.press('Backspace');
    await page.keyboard.press('Meta+Backspace');
    await expect(list.getByRole('link')).toHaveCount(3);
    await expect(toast).toHaveCount(0);

    // Scratchpad view (including after Escape blurs CodeMirror) never trashes notes.
    const trashRequests: string[] = [];
    page.on('request', (req) => {
      if (req.method() === 'POST' && new URL(req.url()).pathname === '/api/v1/drive/trash') {
        trashRequests.push(req.url());
      }
    });

    await page.goto('/notes?view=scratchpad');
    const scratchPane = page.getByTestId('notes-scratchpad-pane');
    const scratchContent = page.getByTestId('notes-scratchpad-editor').locator('.cm-content');
    await expect(scratchContent).toBeVisible();
    await scratchContent.click();
    await page.keyboard.press('Escape');
    await expect(scratchPane).toBeFocused();
    await page.keyboard.press('Backspace');
    await page.keyboard.press('Delete');
    await page.keyboard.press('Meta+Backspace');
    await page.keyboard.press('?');
    await expect(card).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(card).toHaveCount(0);
    expect(trashRequests).toEqual([]);
    await expect(toast).toHaveCount(0);

    // Move Alpha to Trash so Recently deleted has a real row to focus during the no-op check.
    await tree.getByRole('button', { name: 'TrashKeys', exact: true }).click();
    await expect(linkOf('Alpha')).toBeVisible();
    await linkOf('Alpha').focus();
    await page.keyboard.press('Backspace');
    await expect(alphaToast).toBeVisible();
    await alphaToast.getByRole('button', { name: 'Dismiss' }).click();
    await expect(toast).toHaveCount(0);
    trashRequests.length = 0;

    // Recently deleted view treats Delete, Backspace, and Meta+Backspace on a focused deleted row as no-ops.
    await page.getByTestId('notes-folders-pane').getByRole('button', { name: 'Trash', exact: true }).click();
    const deletedList = page.getByTestId('notes-deleted-list');
    const restoreAlpha = deletedList.getByRole('button', { name: 'Restore Alpha', exact: true });
    await expect(restoreAlpha).toBeVisible();
    await restoreAlpha.focus();
    await expect(restoreAlpha).toBeFocused();
    await page.keyboard.press('Delete');
    await page.keyboard.press('Backspace');
    await page.keyboard.press('Meta+Backspace');
    await page.keyboard.press('?');
    await expect(card).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(card).toHaveCount(0);
    expect(trashRequests).toEqual([]);
    await expect(restoreAlpha).toBeVisible();
    await expect(page.getByRole('alertdialog')).toHaveCount(0);
    await expect(toast).toHaveCount(0);
  });

  test('phone look renders flat edge-to-edge folders, list, and editor, preserves Compact/Comfortable density, and keeps embedded objects hairline-bordered without shadows', async ({ browser, context, origin, dataDir }) => {
    const field = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes', 'Field');
    await mkdir(field, { recursive: true });
    await writeFile(join(field, 'packing-list.txt'), 'Tent, sleeping bag, stove.\n');
    await writeFile(
      join(field, 'Trail Guide.md'),
      [
        '# Trail Guide',
        '',
        'A long enough preview paragraph covering trailhead logistics, water filters, ridge camp timing, and summit route checkpoints.',
        '',
        'Checklist: [packing-list.txt](packing-list.txt) and [Trail prep](outpost-item://task/T-01).',
        '',
      ].join('\n'),
    );
    await writeFile(join(field, 'Gear Notes.md'), '# Gear Notes\n\nStove fuel and headlamp batteries.\n');
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');

    const phoneContext = await newTestContext(browser, {
      baseURL: origin,
      serviceWorkers: 'block',
      viewport: { width: 390, height: 800 },
      hasTouch: true,
      isMobile: true,
    });
    try {
      await post(phoneContext, origin, '/auth/login', { identifier: admin.email, password: admin.password });
      const phonePage = await phoneContext.newPage();
      await phonePage.goto('/notes');
      await expect.poll(() => phonePage.evaluate(() => document.documentElement.dataset.surface)).toBe('phone');

      // 1. Folders screen runs edge to edge with 16px side gutter, >= 44px rows, hairline dividers, and no overflow.
      await phonePage.getByRole('button', { name: 'Folders', exact: true }).click();
      const foldersNav = phonePage.getByRole('navigation', { name: 'Note Folders' });
      const allNotesRow = foldersNav.locator('.notes-tree-row', { hasText: 'All notes' }).first();
      await expect(allNotesRow).toBeVisible();
      const folderMetrics = await allNotesRow.evaluate((el) => {
        const cs = getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        return {
          left: Math.round(rect.left),
          width: Math.round(rect.width),
          height: rect.height,
          paddingLeft: cs.paddingLeft,
          paddingRight: cs.paddingRight,
          borderRadius: cs.borderTopLeftRadius,
          borderBottomWidth: cs.borderBottomWidth,
          boxShadow: cs.boxShadow,
        };
      });
      expect(folderMetrics.left).toBe(0);
      expect(folderMetrics.width).toBe(390);
      expect(folderMetrics.height).toBeGreaterThanOrEqual(44);
      expect(folderMetrics.paddingLeft).toBe('16px');
      expect(folderMetrics.paddingRight).toBe('16px');
      expect(folderMetrics.borderRadius).toBe('0px');
      expect(folderMetrics.borderBottomWidth).toBe('1px');
      expect(folderMetrics.boxShadow).toBe('none');
      // Nested folders also span full width (edge-to-edge hairlines) with inner indentation.
      const fieldRow = foldersNav.locator('.notes-tree-row', { hasText: 'Field' }).first();
      const nestedMetrics = await fieldRow.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        return { left: Math.round(rect.left), width: Math.round(rect.width), height: rect.height };
      });
      expect(nestedMetrics.left).toBe(0);
      expect(nestedMetrics.width).toBe(390);
      expect(nestedMetrics.height).toBeGreaterThanOrEqual(44);
      expect(await phonePage.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

      // 2. Note list runs edge to edge in Compact density and preserves Comfortable density via the bottom-sheet View options menu.
      await foldersNav.getByRole('button', { name: 'Field', exact: true }).click();
      const list = phonePage.getByTestId('notes-list');
      await expect(list).toHaveAttribute('data-layout', 'compact');
      const trailRow = list.locator('.notes-list-row', { hasText: 'Trail Guide' });
      const trailLink = trailRow.locator('.notes-list-link');
      await expect(trailLink).toBeVisible();

      const compactMetrics = await trailRow.evaluate((row) => {
        const link = row.querySelector('.notes-list-link')!;
        const rowCS = getComputedStyle(row);
        const linkCS = getComputedStyle(link);
        const rect = row.getBoundingClientRect();
        return {
          left: Math.round(rect.left),
          width: Math.round(rect.width),
          height: rect.height,
          rowRadius: rowCS.borderTopLeftRadius,
          rowShadow: rowCS.boxShadow,
          rowBorderBottom: rowCS.borderBottomWidth,
          linkPaddingLeft: linkCS.paddingLeft,
          linkPaddingRight: linkCS.paddingRight,
          linkRadius: linkCS.borderTopLeftRadius,
        };
      });
      expect(compactMetrics.left).toBe(0);
      expect(compactMetrics.width).toBe(390);
      expect(compactMetrics.height).toBeGreaterThanOrEqual(44);
      expect(compactMetrics.rowRadius).toBe('0px');
      expect(compactMetrics.rowShadow).toBe('none');
      expect(compactMetrics.rowBorderBottom).toBe('1px');
      expect(compactMetrics.linkPaddingLeft).toBe('16px');
      expect(compactMetrics.linkPaddingRight).toBe('16px');
      expect(compactMetrics.linkRadius).toBe('0px');

      await phonePage.getByTestId('notes-view-menu').click();
      const viewMenu = phonePage.getByRole('menu', { name: 'View options' });
      await expect(viewMenu).toBeVisible();
      await expect(viewMenu).toHaveAttribute('data-phone-form', 'sheet');
      await expect(viewMenu.locator('.phone-sheet-handle')).toBeVisible();
      await expect.poll(async () => {
        const box = await viewMenu.boundingBox();
        return box ? { x: Math.round(box.x), width: Math.round(box.width), bottom: Math.round(box.y + box.height) } : null;
      }).toEqual({ x: 0, width: 390, bottom: 800 });

      await viewMenu.getByRole('menuitemradio', { name: 'Comfortable' }).click();
      await expect(list).toHaveAttribute('data-layout', 'comfortable');
      await expect.poll(async () => (await trailRow.boundingBox())!.height).toBeGreaterThan(compactMetrics.height);

      // Density preference persists across reload on phone.
      await phonePage.reload();
      await expect(phonePage.getByTestId('notes-list')).toHaveAttribute('data-layout', 'comfortable');
      expect(await phonePage.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

      // 3. Editor pane runs edge to edge with 16px side gutter, and embedded objects keep a 1px hairline border with no shadow.
      await phonePage.getByTestId('notes-list').getByRole('link', { name: /^Trail Guide/ }).click();
      const editorPane = phonePage.getByTestId('note-editor-pane');
      await expect(editorPane).toBeVisible();
      await expect(editorPane.locator('.cm-styled-item-link-trigger')).toBeVisible();
      await expect(editorPane.locator('.cm-note-attachment a', { hasText: 'packing-list.txt' })).toBeVisible();

      const editorMetrics = await editorPane.evaluate((pane) => {
        const paneCS = getComputedStyle(pane);
        const rect = pane.getBoundingClientRect();
        const col = pane.querySelector('.notes-editor-column')!;
        const colCS = getComputedStyle(col);
        return {
          left: Math.round(rect.left),
          width: Math.round(rect.width),
          marginLeft: paneCS.marginLeft,
          borderRadius: paneCS.borderTopLeftRadius,
          boxShadow: paneCS.boxShadow,
          colPaddingLeft: colCS.paddingLeft,
          colPaddingRight: colCS.paddingRight,
        };
      });
      expect(editorMetrics.left).toBe(0);
      expect(editorMetrics.width).toBe(390);
      expect(editorMetrics.marginLeft).toBe('0px');
      expect(editorMetrics.borderRadius).toBe('0px');
      expect(editorMetrics.boxShadow).toBe('none');
      expect(editorMetrics.colPaddingLeft).toBe('16px');
      expect(editorMetrics.colPaddingRight).toBe('16px');

      for (const selector of ['.cm-note-attachment', '.cm-styled-item-link-trigger']) {
        const chipStyles = await editorPane.locator(selector).first().evaluate((el) => {
          const cs = getComputedStyle(el);
          return { borderTopWidth: cs.borderTopWidth, boxShadow: cs.boxShadow };
        });
        expect(chipStyles.borderTopWidth).toBe('1px');
        expect(chipStyles.boxShadow).toBe('none');
      }
      expect(await phonePage.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    } finally {
      await phoneContext.close();
    }
  });

  test('on a phone, Notes menus and Move picker open as bottom sheets and close cleanly on Back without interfering with editor dirty blockers', async ({ browser, context, origin, dataDir }) => {
    const notesRoot = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes');
    await mkdir(join(notesRoot, 'Alpha'), { recursive: true });
    await mkdir(join(notesRoot, 'Beta'), { recursive: true });
    await writeFile(join(notesRoot, 'Alpha', 'Field Notes.md'), '# Field Notes\n\nInitial body.\n');
    await writeFile(join(notesRoot, 'Beta', 'Archive.md'), '# Archive\n');
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');

    const phoneContext = await newTestContext(browser, {
      baseURL: origin,
      serviceWorkers: 'block',
      viewport: { width: 390, height: 800 },
      hasTouch: true,
      isMobile: true,
    });
    try {
      await post(phoneContext, origin, '/auth/login', { identifier: admin.email, password: admin.password });
      const phonePage = await phoneContext.newPage();

      async function expectBottomSheet(locator: ReturnType<typeof phonePage.locator>) {
        await expect(locator).toBeVisible();
        await expect(locator).toHaveAttribute('data-phone-form', 'sheet');
        await expect.poll(async () => {
          const box = await locator.boundingBox();
          return box ? { x: Math.round(box.x), width: Math.round(box.width), bottom: Math.round(box.y + box.height) } : null;
        }).toEqual({ x: 0, width: 390, bottom: 800 });
      }

      await phonePage.goto('/notes?in=all');
      await expect.poll(() => phonePage.evaluate(() => document.documentElement.dataset.surface)).toBe('phone');

      // List row ⋯ menu opens as a bottom sheet and Back closes only the menu.
      const list = phonePage.getByRole('navigation', { name: 'Notes list' });
      await list.getByRole('button', { name: 'Actions for Field Notes', exact: true }).click();
      const rowMenu = phonePage.getByRole('menu', { name: 'Actions for Field Notes' });
      await expectBottomSheet(rowMenu);
      await expect(rowMenu.locator('.phone-sheet-handle')).toBeVisible();
      await phonePage.goBack();
      await expect(rowMenu).toHaveCount(0);
      await expect(list).toBeVisible();

      // Open the note and simulate a failing save so the editor's useBlocker dirty guard is armed.
      await list.getByRole('link', { name: /^Field Notes/ }).click();
      const editorPane = phonePage.getByTestId('note-editor-pane');
      const editor = editorPane.locator('.cm-content');
      await expect(editor).toContainText('Initial body.');
      const noteURL = phonePage.url();

      let failSave = true;
      await phonePage.route('**/api/v1/notes/*', async (route) => {
        if (failSave && route.request().method() === 'PUT') {
          await route.fulfill({
            status: 500,
            contentType: 'application/problem+json',
            body: JSON.stringify({ title: 'Storage unavailable', detail: 'Disk temporarily unavailable.' }),
          });
          return;
        }
        await route.continue();
      });

      await editor.click();
      await phonePage.keyboard.press('ControlOrMeta+End');
      await phonePage.keyboard.insertText('\nUnsaved phone note edit.');
      await expect(editorPane.getByRole('button', { name: 'Retry save' })).toBeVisible();

      // 1. Editor ⋯ menu opens as a bottom sheet; Back closes ONLY the menu without triggering leave-unsaved-dialog.
      await editorPane.getByRole('button', { name: 'Actions for Field Notes', exact: true }).click();
      const editorMenu = phonePage.getByRole('menu', { name: 'Actions for Field Notes' });
      await expectBottomSheet(editorMenu);
      await expect(editorMenu.locator('.phone-sheet-handle')).toBeVisible();
      await phonePage.goBack();
      await expect(editorMenu).toHaveCount(0);
      await expect(phonePage.getByTestId('leave-unsaved-dialog')).toHaveCount(0);
      expect(phonePage.url()).toBe(noteURL);
      await expect(editor).toContainText('Unsaved phone note edit.');

      // 2. Move picker opened from editor ⋯ menu renders as a bottom sheet; Back closes ONLY Move without triggering leave-unsaved-dialog.
      await editorPane.getByRole('button', { name: 'Actions for Field Notes', exact: true }).click();
      await phonePage.getByRole('menu', { name: 'Actions for Field Notes' }).getByRole('menuitem', { name: 'Move…' }).click();
      const moveSheet = phonePage.getByTestId('note-move-dialog');
      await expectBottomSheet(moveSheet);
      await expect(moveSheet.getByTestId('note-move-dialog-handle')).toBeVisible();
      await phonePage.goBack();
      await expect(moveSheet).toHaveCount(0);
      await expect(phonePage.getByTestId('leave-unsaved-dialog')).toHaveCount(0);
      expect(phonePage.url()).toBe(noteURL);
      await expect(editor).toContainText('Unsaved phone note edit.');

      // 3. Note info popover renders as a bottom sheet; Back closes ONLY Note info without triggering leave-unsaved-dialog.
      await editorPane.getByRole('button', { name: 'Note info' }).click();
      const infoSheet = phonePage.getByTestId('note-info');
      await expectBottomSheet(infoSheet);
      await expect(infoSheet.getByTestId('note-info-handle')).toBeVisible();
      await phonePage.goBack();
      await expect(infoSheet).toHaveCount(0);
      await expect(phonePage.getByTestId('leave-unsaved-dialog')).toHaveCount(0);
      expect(phonePage.url()).toBe(noteURL);
      await expect(editor).toContainText('Unsaved phone note edit.');

      // 4. Next Back attempts to leave the dirty note -> useBlocker fires and shows leave-unsaved-dialog as a bottom sheet.
      await phonePage.goBack();
      const leaveDialog = phonePage.getByTestId('leave-unsaved-dialog');
      await expectBottomSheet(leaveDialog);
      await expect(leaveDialog.getByTestId('leave-unsaved-dialog-handle')).toBeVisible();
      await leaveDialog.getByRole('button', { name: 'Stay on note' }).click();
      await expect(leaveDialog).toHaveCount(0);
      expect(phonePage.url()).toBe(noteURL);
      await expect(editor).toContainText('Unsaved phone note edit.');

      // 5. Once storage recovers, Retry save succeeds and Back returns cleanly to the Notes list.
      failSave = false;
      await editorPane.getByRole('button', { name: 'Retry save' }).click();
      await expect(editorPane.getByRole('button', { name: 'Retry save' })).toHaveCount(0);
      await phonePage.goBack();
      await expect(list).toBeVisible();
      await expect(editorPane).toBeHidden();
    } finally {
      await phoneContext.close();
    }
  });
});
