import { mkdir, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { components } from '../src/api/schema';
import { admin, expect, post, setPreferences, test } from './instance';

test.describe('Pinned Notes view', () => {
  test.use({ driveSeed: admin });

  test('shows Pinned in the App Drawer with live count badge, empty state, unpinning, and floating pins in folders', async ({ page, context, origin, dataDir }) => {
    const notesRoot = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes');
    await mkdir(join(notesRoot, 'Work'), { recursive: true });
    await writeFile(join(notesRoot, 'Top.md'), '# Top\n\nRoot note body.\n');
    await writeFile(join(notesRoot, 'Work', 'Alpha.md'), '# Alpha\n\nAlpha note preview.\n');
    await writeFile(join(notesRoot, 'Work', 'Zulu.md'), '# Zulu\n\nZulu note preview.\n');
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/notes');

    const tree = page.getByRole('navigation', { name: 'Note Folders' });
    const list = page.getByRole('navigation', { name: 'Notes list' });
    const heading = page.getByTestId('notes-list-pane').getByRole('heading', { level: 2 });

    // Recent sits right under All notes, followed by Pinned and Scratchpad; Today is gone.
    const topNavButtons = tree.locator('> ul.notes-tree > li button.notes-folder-button > span:not(.notes-count)');
    await expect(topNavButtons).toHaveText(['All notes', 'Recent', 'Pinned', 'Scratchpad']);
    await expect(tree.getByRole('button', { name: /^Today/ })).toHaveCount(0);

    // Initially no notes are pinned: badge is hidden and Pinned view shows an empty state.
    const pinnedNav = page.getByTestId('notes-nav-pinned');
    await expect(pinnedNav.locator('.notes-count')).toHaveCount(0);
    await pinnedNav.click();
    await expect(heading).toHaveText('Pinned');
    await expect(pinnedNav).toHaveAttribute('aria-current', 'true');
    await expect(tree.locator('[data-folder-id] .notes-folder-button[aria-current="true"]')).toHaveCount(0);
    await expect.poll(() => new URL(page.url()).searchParams.get('in')).toBe('pinned');
    await expect(page.getByTestId('notes-pinned-empty')).toBeVisible();
    await expect(page.getByTestId('notes-pinned-empty')).toContainText('No pinned notes');

    // Pin two notes across different folders: count badge updates immediately without reload.
    await tree.getByRole('button', { name: 'Work', exact: true }).click();
    await expect(heading).toHaveText('Work');
    await page.getByRole('button', { name: 'View options' }).click();
    await page.getByRole('menuitemradio', { name: 'Title' }).click();

    await list.getByRole('button', { name: 'Pin Zulu', exact: true }).click();
    await expect(pinnedNav.locator('.notes-count')).toHaveText('1');
    // Inside a folder view, pinned notes still float under the "Pinned" group sub-header.
    await expect(list.locator('#notes-group-pinned')).toHaveText('Pinned');
    await expect(list.locator('.notes-list-title')).toHaveText(['Zulu', 'Alpha']);

    await tree.getByRole('button', { name: 'All notes' }).click();
    await expect(heading).toHaveText('All notes');
    await expect(list.locator('#notes-group-pinned')).toHaveText('Pinned');
    await list.getByRole('button', { name: 'Pin Top', exact: true }).click();
    await expect(pinnedNav.locator('.notes-count')).toHaveText('2');

    // Open Pinned view: shows both pinned notes with folder chips, omits redundant "Pinned" sub-header.
    await pinnedNav.click();
    await expect(heading).toHaveText('Pinned');
    await expect(page.getByTestId('notes-list-pane').locator('.notes-list-count')).toHaveText('2');
    await expect(list.locator('#notes-group-pinned')).toHaveCount(0);
    await expect(list.locator('.notes-list-title')).toHaveText(['Top', 'Zulu']);
    await expect(list.getByRole('listitem').filter({ hasText: 'Zulu' }).locator('.notes-list-folder')).toHaveText('Work');

    // Opening a note from Pinned keeps in=pinned across reload and highlights no folder row.
    await list.getByRole('link', { name: /^Zulu/ }).click();
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Work/Zulu.md');
    await expect.poll(() => new URL(page.url()).searchParams.get('in')).toBe('pinned');
    await page.reload();
    await expect(heading).toHaveText('Pinned');
    await expect(pinnedNav).toHaveAttribute('aria-current', 'true');
    await expect(tree.locator('[data-folder-id] .notes-folder-button[aria-current="true"]')).toHaveCount(0);

    // Creating a new note while in Pinned creates it in the root Notes folder (never parent_id=pinned).
    await page.getByRole('button', { name: 'New note', exact: true }).click();
    await expect(page.getByTestId('note-path')).toHaveText(/^Notes\/Untitled.*\.md$/);

    // Return to Pinned and verify all three Surface styles render cleanly.
    await pinnedNav.click();
    for (const surface of ['inset', 'hybrid', 'flat'] as const) {
      await setPreferences(context, origin, { surface });
      await page.reload();
      await expect(page.locator('html')).toHaveAttribute('data-surface', surface);
      await expect(heading).toHaveText('Pinned');
      await expect(pinnedNav).toHaveAttribute('aria-current', 'true');
      await expect(pinnedNav.locator('.notes-count')).toHaveText('2');
      await expect(list.locator('#notes-group-pinned')).toHaveCount(0);
    }

    // Unpinning inside Pinned via keyboard immediately removes the note, moves focus to the next row, and updates the count badge.
    const unpinTop = list.getByRole('button', { name: 'Unpin Top', exact: true });
    await unpinTop.focus();
    await page.keyboard.press('Enter');
    await expect(list.locator('.notes-list-title')).toHaveText(['Zulu']);
    await expect(pinnedNav.locator('.notes-count')).toHaveText('1');
    await expect(list.getByRole('link', { name: /^Zulu/ })).toBeFocused();

    await list.getByRole('button', { name: 'Unpin Zulu', exact: true }).click();
    await expect(list.locator('.notes-list-title')).toHaveCount(0);
    await expect(pinnedNav.locator('.notes-count')).toHaveCount(0);
    await expect(page.getByTestId('notes-pinned-empty')).toBeVisible();
  });
});

interface SeededRecentNote {
  title: string;
  relPath: string;
  mtimeMs: number;
  pinned: boolean;
}

async function seedRecentNotesFixture(
  context: Parameters<typeof post>[0],
  origin: string,
  dataDir: string,
): Promise<{ expectedOrder: string[] }> {
  const notesRoot = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes');
  await mkdir(join(notesRoot, 'Projects'), { recursive: true });

  const baseMs = Date.UTC(2026, 5, 1, 12, 0, 0);
  const seeded: SeededRecentNote[] = [];

  // 30 pinned notes (>25) across Notes/ and Notes/Projects/.
  for (let i = 1; i <= 30; i += 1) {
    const label = String(i).padStart(2, '0');
    const title = `Pinned ${label}`;
    const relPath = i % 3 === 0 ? `Projects/${title}.md` : `${title}.md`;
    seeded.push({ title, relPath, mtimeMs: baseMs + i * 60_000, pinned: true });
  }
  // 2 unpinned notes strictly newer than every pinned note.
  seeded.push(
    { title: 'Newest Unpinned', relPath: 'Newest Unpinned.md', mtimeMs: baseMs + 120 * 60_000, pinned: false },
    { title: 'Second Newest Unpinned', relPath: 'Projects/Second Newest Unpinned.md', mtimeMs: baseMs + 110 * 60_000, pinned: false },
  );
  // 20 unpinned notes interleaved between pinned notes.
  for (let i = 1; i <= 20; i += 1) {
    const label = String(i).padStart(2, '0');
    const title = `Interleaved ${label}`;
    seeded.push({ title, relPath: `${title}.md`, mtimeMs: baseMs + i * 60_000 + 30_000, pinned: false });
  }
  // 2 oldest unpinned notes (land on page 2 alongside Pinned 01 and Pinned 02).
  seeded.push(
    { title: 'Older Unpinned 01', relPath: 'Older Unpinned 01.md', mtimeMs: baseMs - 60_000, pinned: false },
    { title: 'Older Unpinned 02', relPath: 'Older Unpinned 02.md', mtimeMs: baseMs - 120_000, pinned: false },
  );

  await Promise.all(
    seeded.map(async (note) => {
      const full = join(notesRoot, note.relPath);
      await writeFile(full, `# ${note.title}\n\nBody for ${note.title}.\n`);
      const stamp = new Date(note.mtimeMs);
      await utimes(full, stamp, stamp);
    }),
  );

  await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
  await post(context, origin, '/drive/rescan');

  let allItems: components['schemas']['ListedNote'][] = [];
  await expect.poll(async () => {
    const res = await context.request.get(`${origin}/api/v1/notes`, { params: { limit: '200' } });
    if (!res.ok()) return 0;
    const body = (await res.json()) as components['schemas']['NoteList'];
    allItems = body.items ?? [];
    return allItems.length;
  }).toBe(seeded.length);

  const pinnedTargets = allItems.filter((item) => item.title.startsWith('Pinned '));
  expect(pinnedTargets).toHaveLength(30);
  await Promise.all(
    pinnedTargets.map(async (item) => {
      const res = await context.request.put(`${origin}/api/v1/notes/${item.id}/pin`, {
        data: { pinned: true },
        headers: { Origin: origin },
      });
      await expect(res).toBeOK();
    }),
  );

  const expectedOrder = [...seeded]
    .sort((a, b) => b.mtimeMs - a.mtimeMs || a.title.toLowerCase().localeCompare(b.title.toLowerCase()))
    .map((note) => note.title);
  return { expectedOrder };
}

test.describe('Recent Notes view', () => {
  test.use({ driveSeed: admin });

  test('pages strictly by modified_at DESC across pages with >25 pinned notes, hides Sort by, and preserves Recent on pin, reload, and New note', async ({
    page,
    context,
    origin,
    dataDir,
  }) => {
    const { expectedOrder } = await seedRecentNotesFixture(context, origin, dataDir);

    // Choose non-modified sort preference so Recent proves it ignores Title sort without 422.
    await setPreferences(context, origin, { notes_sort: 'name' });

    const recentRequests: URL[] = [];
    await page.route(
      (url) => url.pathname === '/api/v1/notes',
      async (route) => {
        const url = new URL(route.request().url());
        if (url.searchParams.get('view') === 'recent') recentRequests.push(url);
        await route.continue();
      },
    );

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/notes');

    const tree = page.getByRole('navigation', { name: 'Note Folders' });
    const list = page.getByRole('navigation', { name: 'Notes list' });
    const heading = page.getByTestId('notes-list-pane').getByRole('heading', { level: 2 });
    const recentNav = page.getByTestId('notes-nav-recent');
    const pinnedNav = page.getByTestId('notes-nav-pinned');

    // Recent sits directly under All notes with Clock icon, above Pinned and Scratchpad.
    await expect(tree.locator('> ul.notes-tree > li button.notes-folder-button > span:not(.notes-count)')).toHaveText([
      'All notes',
      'Recent',
      'Pinned',
      'Scratchpad',
    ]);
    await expect(recentNav.locator('svg.lucide-clock')).toHaveCount(1);
    await expect(pinnedNav.locator('.notes-count')).toHaveText('30');

    // All notes still floats pinned notes first.
    await tree.getByRole('button', { name: /^All notes/ }).click();
    await expect(heading).toHaveText('All notes');
    await expect(list.locator('#notes-group-pinned')).toHaveText('Pinned');

    // Open Recent: queries GET /api/v1/notes?view=recent with no sort/parent_id/pinned override.
    await recentNav.click();
    await expect(heading).toHaveText('Recent');
    await expect(recentNav).toHaveAttribute('aria-current', 'true');
    await expect(tree.locator('[data-folder-id] .notes-folder-button[aria-current="true"]')).toHaveCount(0);
    await expect.poll(() => new URL(page.url()).searchParams.get('in')).toBe('recent');
    await expect(page.getByTestId('notes-list-pane').locator('.notes-list-count')).toHaveText('54');
    await expect(list.locator('#notes-group-pinned')).toHaveCount(0);
    await expect(list.locator('#notes-group-others')).toHaveCount(0);

    // Page 1 returns 50 notes starting with the newest unpinned notes, not pinned notes.
    await expect(list.locator('.notes-list-title')).toHaveCount(50);
    await expect(list.locator('.notes-list-title').nth(0)).toHaveText('Newest Unpinned');
    await expect(list.locator('.notes-list-title').nth(1)).toHaveText('Second Newest Unpinned');
    await expect(list.locator('.notes-list-title').nth(2)).toHaveText('Pinned 30');
    await expect(
      list.getByRole('listitem').filter({ hasText: 'Second Newest Unpinned' }).locator('.notes-list-folder'),
    ).toHaveText('Projects');

    await expect.poll(() => recentRequests.length).toBeGreaterThanOrEqual(1);
    const firstRecentReq = recentRequests[0]!;
    expect(firstRecentReq.searchParams.get('view')).toBe('recent');
    expect(firstRecentReq.searchParams.get('sort')).toBeNull();
    expect(firstRecentReq.searchParams.get('parent_id')).toBeNull();
    expect(firstRecentReq.searchParams.get('pinned')).toBeNull();

    // View options omits Sort by while keeping Layout and Editor width.
    await page.getByTestId('notes-view-menu').click();
    const viewMenu = page.getByRole('menu', { name: 'View options' });
    await expect(viewMenu.getByRole('menuitemradio', { name: 'Title' })).toHaveCount(0);
    await expect(viewMenu.getByRole('menuitemradio', { name: 'Date edited' })).toHaveCount(0);
    await expect(viewMenu.getByRole('menuitemradio', { name: 'Comfortable' })).toBeVisible();
    await expect(viewMenu.getByRole('menuitemradio', { name: 'Standard' })).toBeVisible();
    await page.keyboard.press('Escape');

    // Infinite scroll loads page 2 cleanly and orders all 54 notes strictly by modified_at DESC across pages.
    await list.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    await expect(list.locator('.notes-list-title')).toHaveCount(54);
    await expect(page.getByTestId('notes-list-end')).toContainText('No more notes');
    await expect(list.locator('.notes-list-title')).toHaveText(expectedOrder);
    expect(recentRequests.some((url) => Boolean(url.searchParams.get('cursor')))).toBe(true);

    // Pinning/unpinning inside Recent updates pin state in place without introducing Pinned groups.
    await list.evaluate((el) => {
      el.scrollTop = 0;
    });
    await list.getByRole('button', { name: 'Pin Newest Unpinned', exact: true }).click();
    await expect(pinnedNav.locator('.notes-count')).toHaveText('31');
    await expect(list.locator('#notes-group-pinned')).toHaveCount(0);
    await expect(list.locator('.notes-list-title').nth(0)).toHaveText('Newest Unpinned');
    await list.getByRole('button', { name: 'Unpin Newest Unpinned', exact: true }).click();
    await expect(pinnedNav.locator('.notes-count')).toHaveText('30');

    // Opening a note from Recent preserves in=recent across reload, and New note targets root Notes/.
    await list.getByRole('link', { name: /^Second Newest Unpinned/ }).click();
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Projects/Second Newest Unpinned.md');
    await expect.poll(() => new URL(page.url()).searchParams.get('in')).toBe('recent');
    await page.reload();
    await expect(heading).toHaveText('Recent');
    await expect(recentNav).toHaveAttribute('aria-current', 'true');

    await page.getByRole('button', { name: 'New note', exact: true }).click();
    await expect(page.getByTestId('note-path')).toHaveText(/^Notes\/Untitled.*\.md$/);
    await expect.poll(() => new URL(page.url()).searchParams.get('in')).toBe('recent');
    // Return to Second Newest Unpinned so the untouched blank note discards cleanly.
    await list.getByRole('link', { name: /^Second Newest Unpinned/ }).click();
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Projects/Second Newest Unpinned.md');
    await expect(page.getByTestId('notes-list-pane').locator('.notes-list-count')).toHaveText('54');
  });

  test('navigates Folders -> Recent -> Note -> Back cleanly in the phone look', async ({
    page,
    context,
    origin,
    dataDir,
  }) => {
    const notesRoot = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes');
    await mkdir(join(notesRoot, 'Projects'), { recursive: true });
    const baseMs = Date.UTC(2026, 5, 1, 12, 0, 0);
    await writeFile(join(notesRoot, 'Older Pinned.md'), '# Older Pinned\n\nPinned body.\n');
    await utimes(join(notesRoot, 'Older Pinned.md'), new Date(baseMs), new Date(baseMs));
    await writeFile(join(notesRoot, 'Projects', 'Newest Unpinned.md'), '# Newest Unpinned\n\nRecent body.\n');
    await utimes(join(notesRoot, 'Projects', 'Newest Unpinned.md'), new Date(baseMs + 60_000), new Date(baseMs + 60_000));

    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');
    let olderID = '';
    await expect.poll(async () => {
      const res = await context.request.get(`${origin}/api/v1/notes`, { params: { limit: '50' } });
      if (!res.ok()) return '';
      const body = (await res.json()) as components['schemas']['NoteList'];
      olderID = (body.items ?? []).find((item) => item.title === 'Older Pinned')?.id ?? '';
      return olderID;
    }).toBeTruthy();
    const pinRes = await context.request.put(`${origin}/api/v1/notes/${olderID}/pin`, {
      data: { pinned: true },
      headers: { Origin: origin },
    });
    await expect(pinRes).toBeOK();

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/notes?in=recent');
    const heading = page.getByTestId('notes-list-pane').getByRole('heading', { level: 2 });
    const list = page.getByRole('navigation', { name: 'Notes list' });

    await expect(page.locator('html')).toHaveAttribute('data-surface', 'phone');
    await expect(heading).toHaveText('Recent');
    await expect(list.locator('.notes-list-title')).toHaveText(['Newest Unpinned', 'Older Pinned']);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);

    await page.getByRole('button', { name: 'Folders', exact: true }).click();
    const phoneFolders = page.getByRole('navigation', { name: 'Note Folders' });
    await expect(phoneFolders.locator('> ul.notes-tree > li button.notes-folder-button > span:not(.notes-count)')).toHaveText([
      'All notes',
      'Recent',
      'Pinned',
      'Scratchpad',
    ]);
    await phoneFolders.getByTestId('notes-nav-recent').click();
    await expect(heading).toHaveText('Recent');
    await list.getByRole('link', { name: /^Newest Unpinned/ }).click();
    await expect(page.getByRole('button', { name: 'Back to Recent', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Back to Recent', exact: true }).click();
    await expect(heading).toHaveText('Recent');
  });

  test('falls back gracefully without sending view=recent on older servers lacking notes_recent_view', async ({
    page,
    context,
    origin,
    dataDir,
  }) => {
    const { expectedOrder } = await seedRecentNotesFixture(context, origin, dataDir);

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.route('**/api/v1/me/capabilities', async (route) => {
      const response = await route.fetch();
      const body = (await response.json()) as components['schemas']['CapabilityOutputBody'];
      body.capabilities = (body.capabilities ?? []).filter((cap) => cap !== 'notes_recent_view');
      await route.fulfill({ response, json: body });
    });
    const fallbackNoteURLs: URL[] = [];
    await page.route(
      (url) => url.pathname === '/api/v1/notes',
      async (route) => {
        fallbackNoteURLs.push(new URL(route.request().url()));
        await route.continue();
      },
    );

    await page.goto('/notes?in=recent');
    const heading = page.getByTestId('notes-list-pane').getByRole('heading', { level: 2 });
    const list = page.getByRole('navigation', { name: 'Notes list' });

    await expect(heading).toHaveText('Recent');
    await expect(list.locator('.notes-list-title')).toHaveCount(50);
    await expect(list.locator('#notes-group-pinned')).toHaveCount(0);
    await expect(page.locator('.drive-error')).toHaveCount(0);

    // Scroll to load page 2 on fallback path; once loaded, all 54 notes sort strictly by modified_at DESC.
    await list.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    await expect(list.locator('.notes-list-title')).toHaveCount(54);
    await expect(list.locator('.notes-list-title')).toHaveText(expectedOrder);

    expect(fallbackNoteURLs.length).toBeGreaterThanOrEqual(2);
    for (const url of fallbackNoteURLs) {
      expect(url.searchParams.get('view')).toBeNull();
      expect(url.searchParams.get('sort')).toBe('modified');
    }
  });
});
