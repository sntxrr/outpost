import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { components } from '../src/api/schema';
import { admin, expect, post, setPreferences, test } from './instance';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jPioAAAAASUVORK5CYII=', 'base64');

type Listing = components['schemas']['Listing'];
type NoteFolderList = components['schemas']['NoteFolderList'];

async function waitForListingItems(
  context: Parameters<typeof post>[0],
  origin: string,
  params: Record<string, string>,
  minCount: number,
): Promise<NonNullable<Listing['items']>> {
  let items: NonNullable<Listing['items']> = [];
  await expect.poll(async () => {
    const response = await context.request.get(`${origin}/api/v1/drive/items`, { params });
    if (!response.ok()) return 0;
    items = ((await response.json()) as Listing).items ?? [];
    return items.length;
  }).toBeGreaterThanOrEqual(minCount);
  return items;
}

async function getNotesRootID(context: Parameters<typeof post>[0], origin: string): Promise<string> {
  let rootID = '';
  await expect.poll(async () => {
    const response = await context.request.get(`${origin}/api/v1/notes/folders`);
    if (!response.ok()) return '';
    const data = (await response.json()) as NoteFolderList;
    const items = data.items ?? [];
    rootID = (items.find((folder) => folder.path === 'Notes') ?? items[0])?.id ?? '';
    return rootID;
  }).toBeTruthy();
  return rootID;
}

test.describe('Notes scroll auto-load', () => {
  test.use({ driveSeed: admin });

  test('auto-loads Notes list, folder tree, and search results on scroll, keeps selection and open note intact, recovers from errors, and renders cleanly across surfaces', async ({
    page,
    context,
    origin,
    dataDir,
  }) => {
    const notesRoot = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes');
    await Promise.all([
      ...Array.from({ length: 75 }, (_, index) => {
        const label = String(index + 1).padStart(2, '0');
        return writeFile(join(notesRoot, `Note-${label}.md`), `# Note-${label}\n\nScrollTarget body ${label}.\n`);
      }),
      ...Array.from({ length: 50 }, (_, index) => {
        const label = String(index + 1).padStart(2, '0');
        return mkdir(join(notesRoot, `Folder-${label}`), { recursive: true });
      }),
    ]);
    await mkdir(join(notesRoot, 'Folder-01', 'Nested'), { recursive: true });

    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');
    await setPreferences(context, origin, { notes_sort: 'name' });

    const notesRootID = await getNotesRootID(context, origin);
    const rootFolders = await waitForListingItems(
      context,
      origin,
      { parent_id: notesRootID, folders_only: 'true', limit: '200' },
      50,
    );
    await waitForListingItems(context, origin, { parent_id: notesRootID, limit: '200' }, 125);
    const folder01ID = rootFolders.find((item) => item.name === 'Folder-01')!.id;

    // Track whether the collapsed Folder-01 subtree is ever eagerly requested.
    let unexpandedFolderRequests = 0;
    await page.route(
      (url) => url.pathname === '/api/v1/drive/items' && url.searchParams.get('folders_only') === 'true',
      async (route) => {
        const url = new URL(route.request().url());
        if (url.searchParams.get('parent_id') === folder01ID) {
          unexpandedFolderRequests += 1;
        }
        if (url.searchParams.get('parent_id') === notesRootID) {
          url.searchParams.set('limit', '40');
          await route.continue({ url: url.href });
          return;
        }
        await route.continue();
      },
    );

    // Notes list: 35 per page (page 1 = 35, page 2 = 35, page 3 = 5), with page 3 failing once.
    let notesPage3Cursor: string | null = null;
    let failNotesPage3 = true;
    let notesPage3Failures = 0;
    await page.route(
      (url) => url.pathname === '/api/v1/notes',
      async (route) => {
        const url = new URL(route.request().url());
        const cursor = url.searchParams.get('cursor');
        url.searchParams.set('limit', '35');
        if (cursor && notesPage3Cursor === null) {
          const response = await route.fetch({ url: url.href });
          const json = (await response.json()) as { next_cursor?: string | null };
          notesPage3Cursor = json.next_cursor ?? null;
          await route.fulfill({ response });
          return;
        }
        if (cursor && cursor === notesPage3Cursor && failNotesPage3) {
          notesPage3Failures += 1;
          await route.fulfill({
            status: 500,
            contentType: 'application/problem+json',
            body: '{"title":"Internal Server Error","status":500}',
          });
          return;
        }
        await route.continue({ url: url.href });
      },
    );

    // Search results: 30 per page (page 1 = 30, page 2 = 30, page 3 = 15), with page 3 failing once.
    let searchPage3Cursor: string | null = null;
    let failSearchPage3 = true;
    let searchPage3Failures = 0;
    await page.route(
      (url) => url.pathname === '/api/v1/notes/search',
      async (route) => {
        const url = new URL(route.request().url());
        const cursor = url.searchParams.get('cursor');
        url.searchParams.set('limit', '30');
        if (cursor && searchPage3Cursor === null) {
          const response = await route.fetch({ url: url.href });
          const json = (await response.json()) as { next_cursor?: string | null };
          searchPage3Cursor = json.next_cursor ?? null;
          await route.fulfill({ response });
          return;
        }
        if (cursor && cursor === searchPage3Cursor && failSearchPage3) {
          searchPage3Failures += 1;
          await route.fulfill({
            status: 500,
            contentType: 'application/problem+json',
            body: '{"title":"Internal Server Error","status":500}',
          });
          return;
        }
        await route.continue({ url: url.href });
      },
    );

    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto('/notes?in=all');

    const tree = page.getByRole('navigation', { name: 'Note Folders' });
    const listNav = page.getByRole('navigation', { name: 'Notes list' });
    const noteRows = listNav.locator('.notes-list-row');
    const listEnd = listNav.getByTestId('notes-list-end');
    const treeEnd = tree.getByTestId(`notes-folder-tree-end-${notesRootID}`);

    // Initial load: page 1 of notes (35) and page 1 of folders (40), no manual Load more buttons.
    await expect(noteRows).toHaveCount(35);
    await expect(listNav.getByRole('button', { name: /Load more/i })).toHaveCount(0);
    await expect(tree.getByRole('button', { name: /Load more/i })).toHaveCount(0);
    await expect(listEnd).toHaveText('Loading more notes…');
    await expect(tree.getByRole('button', { name: 'Folder-01', exact: true })).toBeVisible();
    await expect(tree.getByRole('button', { name: 'Folder-50', exact: true })).toHaveCount(0);
    expect(unexpandedFolderRequests).toBe(0);

    // Open Note-01 and multi-select Note-01 + Note-02 so we verify both stay intact during scroll auto-load.
    await listNav.getByRole('link', { name: /^Note-01/ }).click();
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Note-01.md');
    await listNav.getByRole('link', { name: /^Note-02/ }).click({ modifiers: ['ControlOrMeta'] });
    const bulkBar = page.getByTestId('notes-bulk-bar');
    await expect(bulkBar.getByRole('status')).toHaveText('2 selected');

    // Scroll folder tree to bottom: page 2 of folders auto-loads without eagerly loading collapsed Folder-01.
    await treeEnd.scrollIntoViewIfNeeded();
    await expect(tree.getByRole('button', { name: 'Folder-50', exact: true })).toBeVisible();
    await expect(treeEnd).toHaveCount(0);
    expect(unexpandedFolderRequests).toBe(0);

    // Scroll Notes list to bottom: page 2 auto-loads (35 -> 70), keeping selection and open note intact.
    await listEnd.scrollIntoViewIfNeeded();
    await expect(noteRows).toHaveCount(70);
    await expect(listEnd).toHaveText('Loading more notes…');
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Note-01.md');
    await expect(bulkBar.getByRole('status')).toHaveText('2 selected');
    expect(notesPage3Cursor).toBeTruthy();
    expect(notesPage3Failures).toBe(0);

    // Scroll to bottom again: page 3 fails, loaded 70 rows + selection + open note stay intact, no retry loop (retry: 1 => 2 attempts).
    await listEnd.scrollIntoViewIfNeeded();
    await expect(listEnd).toContainText('Could not load more notes.');
    await expect(listEnd.getByRole('button', { name: 'Try again' })).toBeVisible();
    await expect(noteRows).toHaveCount(70);
    expect(notesPage3Failures).toBe(2);
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Note-01.md');
    await expect(bulkBar.getByRole('status')).toHaveText('2 selected');

    // Retry page 3 via Try again: remaining 5 notes load and end-of-list status appears.
    failNotesPage3 = false;
    await listEnd.getByRole('button', { name: 'Try again' }).click();
    await expect(noteRows).toHaveCount(75);
    await expect(listEnd).toHaveText('No more notes');
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Note-01.md');
    await expect(bulkBar.getByRole('status')).toHaveText('2 selected');

    // Search results: auto-load on scroll, inline error recovery without retry loops, open note stays open.
    const searchInput = page.getByTestId('header-search-input');
    await searchInput.fill('ScrollTarget');
    await searchInput.press('Enter');

    const searchRegion = page.getByRole('region', { name: 'Notes search results' });
    const searchHits = searchRegion.locator('.notes-search-hit');
    const searchEnd = searchRegion.getByTestId('notes-search-list-end');

    await expect(searchHits).toHaveCount(30);
    await expect(searchRegion.getByRole('button', { name: /Load more/i })).toHaveCount(0);
    await expect(searchEnd).toHaveText('Loading more results…');

    await searchEnd.scrollIntoViewIfNeeded();
    await expect(searchHits).toHaveCount(60);
    await expect(searchEnd).toHaveText('Loading more results…');
    expect(searchPage3Cursor).toBeTruthy();
    expect(searchPage3Failures).toBe(0);

    await searchEnd.scrollIntoViewIfNeeded();
    await expect(searchEnd).toContainText('Could not load more results.');
    await expect(searchEnd.getByRole('button', { name: 'Try again' })).toBeVisible();
    await expect(searchHits).toHaveCount(60);
    expect(searchPage3Failures).toBe(2);

    failSearchPage3 = false;
    await searchEnd.getByRole('button', { name: 'Try again' }).click();
    await expect(searchHits).toHaveCount(75);
    await expect(searchEnd).toHaveText('No more results');
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Note-01.md');

    // Verify Inset, Hybrid, and Flat Surface styles in Light and Dark modes render ListEnd cleanly.
    for (const mode of ['light', 'dark'] as const) {
      for (const surface of ['inset', 'hybrid', 'flat'] as const) {
        await setPreferences(context, origin, { mode, surface });
        await page.evaluate(
          ({ nextMode, nextSurface }) => {
            document.documentElement.dataset.mode = nextMode;
            document.documentElement.dataset.surface = nextSurface;
          },
          { nextMode: mode, nextSurface: surface },
        );
        await expect(searchEnd).toBeVisible();
        const box = await searchEnd.boundingBox();
        expect(box && box.height > 0 && box.width > 0).toBe(true);
      }
    }
  });

  test('auto-loads Trash past the initial cap and Move dialog destination folders on scroll with inline retry', async ({
    page,
    context,
    origin,
    dataDir,
  }) => {
    const notesRoot = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes');
    const destParent = join(notesRoot, 'DestParent');
    await Promise.all([
      writeFile(join(notesRoot, 'MoveMe.md'), '# MoveMe\n\nActive note.\n'),
      ...Array.from({ length: 36 }, (_, index) => {
        const label = String(index + 1).padStart(2, '0');
        return writeFile(join(notesRoot, `Trash-${label}.md`), `# Trash-${label}\n`);
      }),
      ...Array.from({ length: 36 }, (_, index) => {
        const label = String(index + 1).padStart(2, '0');
        return mkdir(join(destParent, `Dest-${label}`), { recursive: true });
      }),
    ]);
    await mkdir(join(destParent, 'Dest-01', 'Sub'), { recursive: true });

    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');

    const notesRootID = await getNotesRootID(context, origin);

    // Move the 36 Trash-*.md files into Drive Trash in one request.
    const listingItems = await waitForListingItems(context, origin, { parent_id: notesRootID, limit: '200' }, 38);
    const trashIDs = listingItems.filter((item) => item.name.startsWith('Trash-')).map((item) => item.id);
    expect(trashIDs).toHaveLength(36);
    const destParentID = listingItems.find((item) => item.name === 'DestParent')!.id;
    const destItems = await waitForListingItems(context, origin, { parent_id: destParentID, limit: '200' }, 36);
    const dest01ID = destItems.find((item) => item.name === 'Dest-01')!.id;

    const trashResp = await context.request.post(`${origin}/api/v1/drive/trash`, {
      data: { item_ids: trashIDs },
      headers: { Origin: origin },
    });
    await expect(trashResp).toBeOK();

    // Recently Deleted: autoPages=10 fetches pages 1..10 (30 items at limit=3).
    // Page 11 (3 items) auto-loads on scroll; page 12 (3 items) fails once then recovers via Try again.
    let trashPage12Cursor: string | null = null;
    let trashPagesServed = 0;
    let failTrashPage12 = true;
    let trashPage12Failures = 0;
    await page.route(
      (url) => url.pathname === '/api/v1/drive/trash',
      async (route) => {
        const url = new URL(route.request().url());
        const cursor = url.searchParams.get('cursor');
        url.searchParams.set('limit', '3');
        if (cursor && cursor === trashPage12Cursor && failTrashPage12) {
          trashPage12Failures += 1;
          await route.fulfill({
            status: 500,
            contentType: 'application/problem+json',
            body: '{"title":"Internal Server Error","status":500}',
          });
          return;
        }
        const response = await route.fetch({ url: url.href });
        trashPagesServed += 1;
        if (trashPagesServed === 11 && trashPage12Cursor === null) {
          const json = (await response.json()) as { next_cursor?: string | null };
          trashPage12Cursor = json.next_cursor ?? null;
        }
        await route.fulfill({ response });
      },
    );

    // Move dialog: limit=20 on DestParent subfolders (kept collapsed in the sidebar so only the
    // Move dialog's ListEnd queries it), failing page 2 once, verifying collapsed Dest-01 is never requested.
    let collapsedMoveRequests = 0;
    let failMovePage2 = true;
    let movePage2Failures = 0;
    let interceptMoveDialog = false;
    await page.route(
      (url) => url.pathname === '/api/v1/drive/items' && url.searchParams.get('folders_only') === 'true',
      async (route) => {
        const url = new URL(route.request().url());
        if (url.searchParams.get('parent_id') === dest01ID) {
          collapsedMoveRequests += 1;
        }
        if (interceptMoveDialog && url.searchParams.get('parent_id') === destParentID) {
          const cursor = url.searchParams.get('cursor');
          url.searchParams.set('limit', '20');
          if (cursor && failMovePage2) {
            movePage2Failures += 1;
            await route.fulfill({
              status: 500,
              contentType: 'application/problem+json',
              body: '{"title":"Internal Server Error","status":500}',
            });
            return;
          }
          await route.continue({ url: url.href });
          return;
        }
        await route.continue();
      },
    );

    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto('/notes?in=deleted');

    const deletedPane = page.getByTestId('notes-deleted-pane');
    const deletedRows = deletedPane.locator('.notes-deleted-row');
    const deletedEnd = deletedPane.getByTestId('notes-deleted-list-end');

    // Initial 10 autoPages load 30 items, then stop for scroll with no manual Load more button.
    await expect(deletedRows).toHaveCount(30);
    await expect(deletedPane.getByRole('button', { name: /Load more/i })).toHaveCount(0);
    await expect(deletedEnd).toHaveText('Loading more deleted notes…');

    // Scroll to bottom: page 11 auto-loads (30 -> 33).
    await deletedEnd.scrollIntoViewIfNeeded();
    await expect(deletedRows).toHaveCount(33);
    await expect(deletedEnd).toHaveText('Loading more deleted notes…');
    expect(trashPage12Cursor).toBeTruthy();
    expect(trashPage12Failures).toBe(0);

    // Scroll again: page 12 fails, loaded rows stay visible, no retry loop (2 attempts total).
    await deletedEnd.scrollIntoViewIfNeeded();
    await expect(deletedEnd).toContainText('Could not load more deleted notes.');
    await expect(deletedEnd.getByRole('button', { name: 'Try again' })).toBeVisible();
    await expect(deletedRows).toHaveCount(33);
    expect(trashPage12Failures).toBe(2);

    // Clicking Try again loads page 12 and displays end-of-list status.
    failTrashPage12 = false;
    await deletedEnd.getByRole('button', { name: 'Try again' }).click();
    await expect(deletedRows).toHaveCount(36);
    await expect(deletedEnd).toHaveText('No more deleted notes');

    // Move dialog: switch to All notes, clear cached Drive folder query by reloading with move-dialog limit active.
    interceptMoveDialog = true;
    await page.goto('/notes?in=all');
    const listNav = page.getByRole('navigation', { name: 'Notes list' });
    await listNav.getByRole('link', { name: /^MoveMe/ }).click();
    await expect(page.getByTestId('note-path')).toHaveText('Notes/MoveMe.md');

    await page.getByTestId('note-editor-pane').getByRole('button', { name: 'Actions for MoveMe', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Move…', exact: true }).click();

    const moveDialog = page.getByTestId('note-move-dialog');
    await expect(moveDialog).toBeVisible();
    const moveTree = moveDialog.getByRole('radiogroup', { name: 'Note folders' });
    await moveTree.getByRole('button', { name: 'Expand DestParent', exact: true }).click();
    const moveEnd = moveDialog.getByTestId(`notes-move-tree-end-${destParentID}`);

    // Initial page loads 20 folders, no manual Load more button, collapsed Dest-01 never fetched.
    await expect(moveTree.getByText('Dest-01', { exact: true })).toBeVisible();
    await expect(moveTree.getByText('Dest-36', { exact: true })).toHaveCount(0);
    await expect(moveDialog.getByRole('button', { name: /Load more/i })).toHaveCount(0);
    expect(collapsedMoveRequests).toBe(0);

    // Pick Dest-02 before scrolling so we verify selection persists across scroll-load and retry.
    const dest02Radio = moveTree.locator('label', { hasText: 'Dest-02' }).locator('input[type="radio"]');
    await moveTree.getByText('Dest-02', { exact: true }).click();
    await expect(dest02Radio).toBeChecked();

    // Scroll to bottom: page 2 fails -> inline error + Try again without retry loop.
    await moveEnd.scrollIntoViewIfNeeded();
    await expect(moveEnd).toContainText('Could not load more folders.');
    await expect(moveEnd.getByRole('button', { name: 'Try again' })).toBeVisible();
    await expect(dest02Radio).toBeChecked();
    expect(movePage2Failures).toBe(2);

    // Retry loads the remaining 16 folders while preserving the selected destination.
    failMovePage2 = false;
    await moveEnd.getByRole('button', { name: 'Try again' }).click();
    await expect(moveTree.getByText('Dest-36', { exact: true })).toBeVisible();
    await expect(moveEnd).toHaveCount(0);
    await expect(dest02Radio).toBeChecked();
    expect(collapsedMoveRequests).toBe(0);
  });

  test('auto-loads Templates and Embed Drive image picker pages with inline error recovery', async ({
    page,
    context,
    origin,
    dataDir,
  }) => {
    const notesRoot = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes');
    await mkdir(join(notesRoot, 'Templates'), { recursive: true });
    await mkdir(join(notesRoot, 'Photos'), { recursive: true });
    const mainPath = join(notesRoot, 'Main.md');
    await Promise.all([
      writeFile(mainPath, '# Main\n\n'),
      ...Array.from({ length: 6 }, (_, index) => {
        const label = String(index + 1).padStart(2, '0');
        return writeFile(join(notesRoot, 'Templates', `Template-${label}.md`), `# Template ${label}\n`);
      }),
      ...Array.from({ length: 28 }, (_, index) => {
        const label = String(index + 1).padStart(2, '0');
        return writeFile(join(notesRoot, 'Photos', `Photo-${label}.png`), png);
      }),
    ]);

    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');

    const notesRootID = await getNotesRootID(context, origin);
    const rootFolders = await waitForListingItems(
      context,
      origin,
      { parent_id: notesRootID, folders_only: 'true', limit: '200' },
      2,
    );
    const templatesFolderID = rootFolders.find((item) => item.name === 'Templates')!.id;
    const photosFolderID = rootFolders.find((item) => item.name === 'Photos')!.id;
    await waitForListingItems(context, origin, { parent_id: templatesFolderID, limit: '200' }, 6);
    await waitForListingItems(context, origin, { parent_id: photosFolderID, limit: '200' }, 28);
    await setPreferences(context, origin, { notes_templates_folder_id: templatesFolderID });

    // Templates listing: limit=3, fail page 2 once to verify inline retry and zero retry loops.
    let failTemplatesPage2 = true;
    let templatesPage2Failures = 0;
    await page.route(
      (url) => url.pathname === '/api/v1/drive/items' && url.searchParams.get('parent_id') === templatesFolderID && url.searchParams.get('folders_only') === 'false',
      async (route) => {
        const url = new URL(route.request().url());
        const cursor = url.searchParams.get('cursor');
        url.searchParams.set('limit', '3');
        if (cursor && failTemplatesPage2) {
          templatesPage2Failures += 1;
          await route.fulfill({
            status: 500,
            contentType: 'application/problem+json',
            body: '{"title":"Internal Server Error","status":500}',
          });
          return;
        }
        await route.continue({ url: url.href });
      },
    );

    // Attachment image picker: limit=18, fail page 2 once to verify scroll auto-load and inline retry.
    // Reset the page-2 failure counter if a background note auto-save / SSE drive invalidation refetches page 1.
    let failImagesPage2 = true;
    let imagesPage2Failures = 0;
    await page.route(
      (url) => url.pathname === '/api/v1/drive/search' && url.searchParams.get('type') === 'image',
      async (route) => {
        const url = new URL(route.request().url());
        const cursor = url.searchParams.get('cursor');
        url.searchParams.set('limit', '18');
        if (!cursor) {
          imagesPage2Failures = 0;
          await route.continue({ url: url.href });
          return;
        }
        if (failImagesPage2) {
          imagesPage2Failures += 1;
          await route.fulfill({
            status: 500,
            contentType: 'application/problem+json',
            body: '{"title":"Internal Server Error","status":500}',
          });
          return;
        }
        await route.continue({ url: url.href });
      },
    );

    await page.setViewportSize({ width: 1280, height: 600 });
    await page.goto('/notes?in=all');

    // Open New from Template dialog: page 1 loads and ListEnd auto-requests page 2 (no Load more templates button).
    await page.getByRole('button', { name: 'New from template', exact: true }).click();
    const templateDialog = page.getByTestId('note-template-dialog');
    await expect(templateDialog).toBeVisible();
    const templateSelect = templateDialog.getByRole('combobox', { name: 'Template', exact: true });
    const templateEnd = templateDialog.getByTestId('notes-templates-list-end');

    await expect(templateDialog.getByRole('button', { name: /Load more/i })).toHaveCount(0);
    await expect(templateEnd).toContainText('Could not load more templates.');
    await expect(templateEnd.getByRole('button', { name: 'Try again' })).toBeVisible();
    // Page 1 options remain available while page 2 is in error, and no retry loop occurs (retry: 1 => 2 attempts).
    await expect(templateSelect.locator('option')).toHaveCount(4); // empty option + 3 templates
    expect(templatesPage2Failures).toBe(2);

    failTemplatesPage2 = false;
    await templateEnd.getByRole('button', { name: 'Try again' }).click();
    await expect(templateSelect.locator('option')).toHaveCount(7); // empty option + 6 templates
    await expect(templateEnd).toHaveCount(0);
    await templateSelect.selectOption({ label: 'Template-06.md' });
    await templateDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(templateDialog).toHaveCount(0);

    // Open Main.md and launch the Embed Drive image picker.
    await page.getByRole('navigation', { name: 'Notes list' }).getByRole('link', { name: /^Main/ }).click();
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Main.md');
    const editor = page.getByRole('textbox', { name: 'Note editor' });
    await editor.press('ControlOrMeta+End');
    await page.keyboard.type('/embed');
    await page.getByRole('option', { name: 'Embed Drive image' }).click();

    const imagePicker = page.getByTestId('notes-image-picker');
    await expect(imagePicker).toBeVisible();
    const imageButtons = imagePicker.getByRole('list', { name: 'Drive images' }).getByRole('button');
    const imageEnd = imagePicker.getByTestId('notes-image-picker-list-end');

    await expect(imageButtons).toHaveCount(18);
    await expect(imagePicker.getByRole('button', { name: /Load more/i })).toHaveCount(0);
    await expect(imageEnd).toHaveText('Loading more images…');
    expect(imagesPage2Failures).toBe(0);

    // Scroll to end of picker: page 2 fails, 18 loaded images stay visible, no retry loop (QueryClient default retry: 1 => 2 attempts).
    await imageEnd.scrollIntoViewIfNeeded();
    await expect(imageEnd).toContainText('Could not load more images.');
    await expect(imageEnd.getByRole('button', { name: 'Try again' })).toBeVisible();
    await expect(imageButtons).toHaveCount(18);
    expect(imagesPage2Failures).toBe(2);

    // Retry loads remaining 10 images and embeds Photo-28.png cleanly.
    failImagesPage2 = false;
    await imageEnd.getByRole('button', { name: 'Try again' }).click();
    await expect(imageButtons).toHaveCount(28);
    await expect(imageEnd).toHaveText('No more images');
    await imagePicker.getByRole('button', { name: 'Notes/Photos/Photo-28.png' }).click();
    await expect(imagePicker).toHaveCount(0);
    await expect.poll(() => readFile(mainPath, 'utf8')).toContain('![[Photo-28.png]]');
  });
});
