import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { admin, expect, post, test } from './instance';

const isMac = process.platform === 'darwin';
const modKey = isMac ? 'Meta' : 'Control';

test.describe('Tasks shared # tags, quick-add parsing & filtering', () => {
  test.use({ driveSeed: admin });

  test('quick-add parses #tags and natural dates with live autocomplete, rejects token-only input, filters via nested sidebar tags, supports dialog/menu/bulk tagging, and spans Unified Search tag:', async ({
    page,
    context,
    origin,
    dataDir,
  }) => {
    const notesRoot = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes');
    await mkdir(notesRoot, { recursive: true });
    await writeFile(
      join(notesRoot, 'Launch Plan.md'),
      '# Launch Plan\n\nCross-pillar brief tagged #work/q2 and #project/outpost.\n',
    );
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');

    // Seed one task with #home so multi-tag OR filtering and MRU have data.
    await post(context, origin, '/tasks', {
      title: 'Fix porch light',
      tags: ['home'],
    });

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/tasks');
    const board = page.getByTestId('tasks-board');
    await expect(board).toBeVisible();

    const inboxCol = page.getByTestId('tasks-column-inbox');
    await expect(inboxCol.getByTestId('task-card-T-01')).toContainText('Fix porch light');
    await expect(inboxCol.getByTestId('task-tags-T-01')).toContainText('#home');

    // 1. Open quick-add, test token-only rejection (#home and tomorrow alone add nothing).
    await page.keyboard.press('c');
    const quickAdd = page.getByTestId('tasks-quick-add-input');
    await expect(quickAdd).toBeVisible();
    await expect(quickAdd).toBeFocused();

    await quickAdd.fill('#home');
    await quickAdd.press('Escape'); // dismiss autocomplete if open
    await quickAdd.press('Enter');
    await expect(page.getByTestId('tasks-quick-add-token-only')).toBeVisible();
    await expect(quickAdd).toHaveValue('#home');
    await expect(inboxCol.locator('.task-card')).toHaveCount(1);

    await quickAdd.fill('tomorrow');
    await quickAdd.press('Enter');
    await expect(page.getByTestId('tasks-quick-add-token-only')).toBeVisible();
    await expect(quickAdd).toHaveValue('tomorrow');
    await expect(inboxCol.locator('.task-card')).toHaveCount(1);

    // 2. Live # autocomplete backed by GET /api/v1/tags suggests the Note's #project/outpost on nested prefix #out.
    await quickAdd.fill('Ship sync #out');
    const suggestList = page.getByTestId('tasks-quick-add-tag-suggestions');
    await expect(suggestList).toBeVisible();
    await expect(suggestList).toContainText('project/outpost');
    await suggestList.getByRole('option', { name: /project\/outpost/ }).click();
    await expect(quickAdd).toHaveValue('Ship sync #project/outpost ');

    // Add two more tags + natural date/time and verify live preview chips (and removing one chip).
    await quickAdd.fill('Ship sync #project/outpost #work/q2 #urgent #dropme tomorrow 5pm');
    const previewChips = page.getByTestId('tasks-quick-add-chips');
    await expect(previewChips).toBeVisible();
    await expect(previewChips).toContainText('#project/outpost');
    await expect(previewChips).toContainText('#work/q2');
    await expect(previewChips).toContainText('#urgent');
    await expect(previewChips).toContainText('#dropme');
    await expect(previewChips).toContainText(/Tomorrow 5:00\s*PM/i);

    // Remove #dropme via its preview chip '×'.
    await previewChips.getByRole('button', { name: 'Remove #dropme' }).click();
    await expect(previewChips).not.toContainText('#dropme');

    // Submit with Enter: saved title has tokens stripped, card displays 2 tags + '+1', and due date/time is set.
    await quickAdd.press('Enter');
    const shipCard = inboxCol.getByTestId('task-card-T-02');
    await expect(shipCard).toBeVisible();
    await expect(shipCard.locator('.task-card-title')).toHaveText('Ship sync');
    await expect(shipCard.locator('.task-due')).toContainText(/Tomorrow 5:00\s*PM/i);
    await expect(shipCard.getByTestId('task-tags-T-02')).toContainText('#project/outpost');
    await expect(shipCard.getByTestId('task-tags-T-02')).toContainText('#urgent');
    await expect(shipCard.getByTestId('task-tags-T-02').locator('.task-tag-more')).toHaveText('+1');
    await quickAdd.press('Escape');

    // 3. Collapsible shared Tags pill cloud: plain-click toggles pills on/off with OR filtering (no Cmd/Ctrl required).
    const tagBrowser = page.getByTestId('tasks-tag-browser');
    await expect(tagBrowser).toBeVisible();
    await expect(tagBrowser).not.toHaveAttribute('open', '');
    await tagBrowser.locator('summary').click();
    await expect(tagBrowser).toHaveAttribute('open', '');
    await expect(tagBrowser.locator('.tasks-tag-tree')).toHaveCount(0);

    const sidebarTags = tagBrowser.getByTestId('tasks-tag-pills');
    const workPill = sidebarTags.getByTestId('tasks-side-tag-work');
    const workQ2Pill = sidebarTags.getByTestId('tasks-side-tag-work/q2');
    const homePill = sidebarTags.getByTestId('tasks-side-tag-home');
    await expect(workPill).toBeVisible();
    await expect(workQ2Pill).toBeVisible();
    await expect(homePill).toBeVisible();

    await workPill.click();
    await expect(workPill).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('tasks-tag-chip-work')).toBeVisible();
    await expect(inboxCol.getByTestId('task-card-T-02')).toBeVisible();
    await expect(inboxCol.getByTestId('task-card-T-01')).toHaveCount(0);

    // Plain-click #home adds it with OR semantics so tasks matching #work OR #home both appear.
    await homePill.click();
    await expect(workPill).toHaveAttribute('aria-pressed', 'true');
    await expect(homePill).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('tasks-tag-chip-work')).toBeVisible();
    await expect(page.getByTestId('tasks-tag-chip-home')).toBeVisible();
    await expect(inboxCol.getByTestId('task-card-T-01')).toBeVisible();
    await expect(inboxCol.getByTestId('task-card-T-02')).toBeVisible();

    // Plain-click #work again toggles it off while keeping #home active.
    await workPill.click();
    await expect(workPill).toHaveAttribute('aria-pressed', 'false');
    await expect(homePill).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('tasks-tag-chip-work')).toHaveCount(0);
    await expect(inboxCol.getByTestId('task-card-T-01')).toBeVisible();
    await expect(inboxCol.getByTestId('task-card-T-02')).toHaveCount(0);

    // Re-add #work, then remove both toolbar chips to clear filter.
    await workPill.click();
    await expect(page.getByTestId('tasks-tag-chip-work')).toBeVisible();
    await page.getByTestId('tasks-tag-chip-remove-work').click();
    await expect(page.getByTestId('tasks-tag-chip-work')).toHaveCount(0);
    await expect(inboxCol.getByTestId('task-card-T-01')).toBeVisible();
    await expect(inboxCol.getByTestId('task-card-T-02')).toHaveCount(0);
    await page.getByTestId('tasks-tag-chip-remove-home').click();
    await expect(page.getByTestId('tasks-tag-filter-chips')).toHaveCount(0);
    await expect(inboxCol.locator('.task-card')).toHaveCount(2);

    // 4. Task dialog Tags editor + '#' stays plain text inside Task description.
    await shipCard.dblclick();
    const dialog = page.getByTestId('task-dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId('task-dialog-tag-work/q2')).toBeVisible();
    await expect(dialog.getByTestId('task-dialog-tag-urgent')).toBeVisible();

    // Add a brand-new tag via Create #ops in dialog tag editor.
    const dialogTagInput = dialog.getByTestId('task-dialog-tag-input');
    await dialogTagInput.fill('ops');
    const dialogSuggestions = dialog.getByTestId('task-dialog-tag-suggestions');
    await expect(dialogSuggestions).toContainText('Create #ops');
    await dialogSuggestions.getByRole('option', { name: 'Create #ops' }).click();
    await expect(dialog.getByTestId('task-dialog-tag-ops')).toBeVisible();

    // Remove #urgent via chip '×'.
    await dialog.getByTestId('task-dialog-tag-remove-urgent').click();
    await expect(dialog.getByTestId('task-dialog-tag-urgent')).toHaveCount(0);

    // Verify typing '#' in Task description does NOT open a tag autocomplete popup (Story 22).
    const descEditor = dialog.getByTestId('task-dialog-description').locator('.cm-content');
    await descEditor.click();
    await page.keyboard.type('Plain #work note');
    await expect(page.locator('.cm-tooltip-autocomplete')).toHaveCount(0);

    await dialog.getByTestId('task-dialog-close').click();
    await expect(dialog).toBeHidden();

    // 5. Right-click context menu 'Add tag…' and multi-selection bulk bar 'Tag'.
    const porchCard = inboxCol.getByTestId('task-card-T-01');
    await porchCard.click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Add tag…' }).click();
    const tagDialog = page.getByTestId('tasks-tag-action-dialog');
    await expect(tagDialog).toBeVisible();
    await tagDialog.getByTestId('tasks-tag-dialog-input').fill('errand');
    await tagDialog.getByTestId('tasks-tag-dialog-apply').click();
    await expect(tagDialog).toHaveCount(0);
    await expect(porchCard.getByTestId('task-tags-T-01')).toContainText('#errand');

    // Multi-select T-01 and T-02 and apply bulk Tag '#sprint'.
    await porchCard.click();
    await shipCard.click({ modifiers: [modKey] });
    const bulkBar = page.getByTestId('tasks-bulk-bar');
    await expect(bulkBar).toBeVisible();
    await bulkBar.getByTestId('tasks-bulk-tag').click();
    await expect(tagDialog).toBeVisible();
    await tagDialog.getByTestId('tasks-tag-dialog-input').fill('sprint');
    await tagDialog.getByTestId('tasks-tag-dialog-apply').click();
    await expect(tagDialog).toHaveCount(0);
    await expect(sidebarTags.getByTestId('tasks-side-tag-sprint')).toHaveAccessibleName('#sprint 2');
    // Count-sorted pill cloud places #sprint (count 2) first ahead of count-1 tags.
    await expect(sidebarTags.locator('.tag-browser-pill').first()).toHaveAccessibleName('#sprint 2');

    // 6. Cross-Pillar Unified Search: `tag:work` spans both Notes and Tasks (Story 79).
    await page.keyboard.press('ControlOrMeta+k');
    const headerSearch = page.getByTestId('header-search-input');
    const searchDropdown = page.getByTestId('header-search-dropdown');
    await expect(headerSearch).toBeFocused();
    await headerSearch.fill('tag:work');
    await expect(searchDropdown.getByRole('group', { name: 'Notes', exact: true })).toContainText('Launch Plan');
    await expect(searchDropdown.getByRole('group', { name: 'Tasks', exact: true })).toContainText('Ship sync');
  });
});

test.describe('Tasks sidebar TagBrowser sorting, Show more/less, and active URL tags', () => {
  test.use({ preSeedAdmin: true });

  test('sorts pills by count descending, collapses after 10 with Show more/less, and keeps below-top-10 URL tags visible', async ({
    page,
    context,
    origin,
  }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });

    // Seed 14 distinct tags: popular(3), work(2), alpha(2), zeta01..zeta10(1), rare/deep(1).
    await post(context, origin, '/tasks', { title: 'Task A', tags: ['popular', 'work', 'alpha'] });
    await post(context, origin, '/tasks', { title: 'Task B', tags: ['popular', 'work', 'alpha'] });
    await post(context, origin, '/tasks', {
      title: 'Task C',
      tags: [
        'popular',
        'zeta01',
        'zeta02',
        'zeta03',
        'zeta04',
        'zeta05',
        'zeta06',
        'zeta07',
        'zeta08',
        'zeta09',
        'zeta10',
        'rare/deep',
      ],
    });

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/tasks');
    await expect(page.getByTestId('tasks-board')).toBeVisible();

    const tagBrowser = page.getByTestId('tasks-tag-browser');
    await tagBrowser.locator('summary').click();

    const pillGroup = tagBrowser.getByTestId('tasks-tag-pills');
    const pills = pillGroup.locator('.tag-browser-pill');
    // Top 10 shown first: popular(3), alpha(2), work(2), then 7 count-1 tags alphabetically.
    await expect(pills).toHaveCount(10);
    await expect(pills.nth(0)).toHaveAccessibleName('#popular 3');
    await expect(pills.nth(1)).toHaveAccessibleName('#alpha 2');
    await expect(pills.nth(2)).toHaveAccessibleName('#work 2');

    // Show more reveals all 15 tags (14 explicit + ancestor "rare"), Show less returns to 10.
    await tagBrowser.getByRole('button', { name: 'Show more', exact: true }).click();
    await expect(pills).toHaveCount(15);
    await expect(pillGroup.getByRole('button', { name: '#rare/deep 1', exact: true })).toBeVisible();
    await expect(tagBrowser.getByRole('button', { name: 'Show more', exact: true })).toHaveCount(0);
    await tagBrowser.getByRole('button', { name: 'Show less', exact: true }).click();
    await expect(pills).toHaveCount(10);

    // Direct URL with a below-top-10 tag keeps it visible and pressed even while collapsed to top 10.
    await page.goto('/tasks?view=board&tags=rare%2Fdeep');
    await expect(page.getByTestId('tasks-tag-chip-rare/deep')).toBeVisible();
    await tagBrowser.locator('summary').click();
    const rarePill = pillGroup.getByRole('button', { name: '#rare/deep 1', exact: true });
    await expect(rarePill).toBeVisible();
    await expect(rarePill).toHaveAttribute('aria-pressed', 'true');
  });
});
