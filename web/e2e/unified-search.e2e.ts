import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { admin, connectLocalBridgeMailAccount, expect, post, setPreferences, test } from './instance';

async function seedCrossPillarBeacon(
  context: Parameters<typeof post>[0],
  origin: string,
  dataDir: string,
) {
  const root = join(dataDir, 'storage', 'users', 'drive-smoke');
  await writeFile(join(root, 'Notes', 'Beacon Guide.md'), '# Beacon Guide\nNotes entry for unified search.\n');
  await writeFile(join(root, 'Files', 'Reports', 'Beacon Spec.txt'), 'Beacon file specification in Drive.');
  await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
  await post(context, origin, '/drive/rescan');

  const books = await context.request.get(origin + '/api/v1/address-books');
  const bookItems = (await books.json()).items as { id: string }[];
  const bookID = bookItems[0]?.id ?? (await post<{ id: string }>(context, origin, '/address-books', { name: 'Personal' })).id;
  await post(context, origin, `/address-books/${bookID}/contacts`, {
    first_name: 'Beacon',
    last_name: 'Coordinator',
    details: [{ kind: 'EMAIL', line: -1, label: 'Work', value: 'beacon@example.test' }],
  });

  const calendars = await context.request.get(origin + '/api/v1/calendars');
  const calItems = (await calendars.json()).items as { id: string }[];
  const calID = calItems[0]?.id ?? (await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' })).id;
  await post(context, origin, '/calendar/events', {
    calendar_id: calID,
    summary: 'Beacon Sync',
    start: '2026-12-10T10:00:00',
    end: '2026-12-10T11:00:00',
    timezone: 'UTC',
  });

  await post(context, origin, '/tasks', {
    title: 'Beacon Task',
  });
}

test.describe('Unified Workspace Header search on desktop', () => {
  test.use({ driveSeed: admin, viewport: { width: 1440, height: 900 } });

  test('pins active pillar first, deduplicates Notes/Drive, runs > commands, persists recents, and supports Back', async ({ page, context, origin, dataDir }) => {
    await seedCrossPillarBeacon(context, origin, dataDir);
    await page.goto('/drive');
    await expect(page.getByRole('heading', { level: 1, name: 'Drive', exact: true })).toBeVisible();

    const header = page.getByTestId('workspace-header');
    const searchInput = page.getByTestId('header-search-input');
    const dropdown = page.getByTestId('header-search-dropdown');

    // Persistent combobox in Workspace Header; no modal palette or old rail button.
    await expect(header.getByRole('combobox', { name: 'Search' })).toBeVisible();
    await expect(page.getByTestId('command-trigger')).toHaveCount(0);
    await expect(page.getByTestId('command-palette')).toHaveCount(0);

    // Cmd/Ctrl+K focuses the combobox and opens the empty dropdown with quick links and zero shortcut hints.
    await page.keyboard.press('ControlOrMeta+k');
    await expect(searchInput).toBeFocused();
    await expect(searchInput).toHaveAttribute('aria-description', /to search one app/);
    await expect(searchInput).not.toHaveAttribute('aria-description', /pillar/i);
    await expect(dropdown).toBeVisible();
    await expect(dropdown.getByRole('group', { name: 'Filter by app', exact: true })).toBeVisible();
    await expect(dropdown.getByRole('group', { name: 'Quick links', exact: true })).toBeVisible();
    const initialCommandsGroup = dropdown.getByRole('group', { name: 'Commands', exact: true });
    await expect(initialCommandsGroup).toBeVisible();
    const initialCommandOptions = initialCommandsGroup.getByRole('option');
    await expect(initialCommandOptions.first()).toBeVisible();
    const initialCommandCount = await initialCommandOptions.count();
    expect(initialCommandCount).toBeGreaterThanOrEqual(2);
    for (let i = 0; i < initialCommandCount; i += 1) {
      await expect(initialCommandOptions.nth(i).locator('svg')).toHaveCount(1);
      await expect(initialCommandOptions.nth(i).locator('svg.lucide-command')).toHaveCount(0);
    }
    await expect(dropdown.locator('kbd')).toHaveCount(0);
    await expect(page.getByTestId('header-search').locator('kbd')).toHaveCount(0);
    // Current Drive view stays visible and undisturbed behind the floating dropdown while searching.
    await expect(page.locator('#workspace-main h1')).toHaveText('Drive');
    await expect(page.locator('#workspace-main h1')).toBeVisible();

    // Typing on /drive pins Drive hits first, other pillars below (with Tasks last), and deduplicates Notes from Drive.
    await searchInput.fill('beacon');
    await expect(dropdown.getByRole('group', { name: 'Drive', exact: true }).getByRole('option', { name: /Beacon Spec\.txt/ })).toBeVisible();
    await expect(dropdown.getByRole('group', { name: 'Notes', exact: true }).getByRole('option', { name: /Beacon Guide/ })).toBeVisible();
    await expect(dropdown.getByRole('group', { name: 'Contacts', exact: true }).getByRole('option', { name: /Beacon Coordinator/ })).toBeVisible();
    await expect(dropdown.getByRole('group', { name: 'Calendar', exact: true }).getByRole('option', { name: /Beacon Sync/ })).toBeVisible();
    await expect(dropdown.getByRole('group', { name: 'Tasks', exact: true }).getByRole('option', { name: /Beacon Task/ })).toBeVisible();
    await expect(dropdown.getByRole('option', { name: /Beacon Guide/ })).toHaveCount(1);

    const driveFirstOrder = await dropdown.locator('.header-search-group-label').allTextContents();
    expect(driveFirstOrder[0]).toBe('Drive');
    expect(driveFirstOrder.at(-1)).toBe('Tasks');
    expect(driveFirstOrder).toEqual(expect.arrayContaining(['Drive', 'Notes', 'Contacts', 'Calendar', 'Tasks']));

    // `>` command mode lists matching commands only, each with one leading icon and no trailing command key icon.
    await searchInput.fill('>');
    const commandModeGroup = dropdown.getByRole('group', { name: 'Commands', exact: true });
    await expect(commandModeGroup.getByRole('option', { name: 'Hide App Drawer' })).toBeVisible();
    await expect(commandModeGroup.getByRole('option', { name: 'Toggle navigation rail' })).toHaveCount(0);
    await expect(commandModeGroup.getByRole('option', { name: 'Keyboard shortcuts' })).toBeVisible();
    const commandModeOptions = commandModeGroup.getByRole('option');
    const commandModeCount = await commandModeOptions.count();
    expect(commandModeCount).toBeGreaterThanOrEqual(2);
    for (let i = 0; i < commandModeCount; i += 1) {
      await expect(commandModeOptions.nth(i).locator('svg')).toHaveCount(1);
      await expect(commandModeOptions.nth(i).locator('svg.lucide-command')).toHaveCount(0);
    }

    await searchInput.fill('>app drawer');
    const appDrawerOption = commandModeGroup.getByRole('option', { name: 'Hide App Drawer' });
    await expect(appDrawerOption).toBeVisible();
    await expect(appDrawerOption.locator('svg')).toHaveCount(1);
    await expect(appDrawerOption.locator('svg.lucide-command')).toHaveCount(0);
    await expect(dropdown.getByRole('group', { name: /^(Drive|Notes|Contacts|Calendar|Mail|Tasks)$/ })).toHaveCount(0);

    // Clicking a result from another Pillar navigates there and browser Back returns to Drive.
    await searchInput.fill('beacon');
    await dropdown.getByRole('group', { name: 'Contacts', exact: true }).getByRole('option', { name: /Beacon Coordinator/ }).click();
    await expect(page).toHaveURL(/\/contacts\?contact=/);
    await expect(page.getByRole('heading', { name: 'Beacon Coordinator' })).toBeVisible();
    await expect(dropdown).toHaveCount(0);

    await page.goBack();
    await expect(page).toHaveURL(origin + '/drive');
    await expect(page.getByRole('heading', { level: 1, name: 'Drive', exact: true })).toBeVisible();

    // Switching active Pillar to Notes pins Notes first above Drive.
    await page.goto('/notes');
    await expect(page.getByRole('heading', { level: 1, name: 'Notes', exact: true })).toBeVisible();
    await page.keyboard.press('ControlOrMeta+k');
    await searchInput.fill('beacon');
    await expect(dropdown.getByRole('group', { name: 'Notes', exact: true }).getByRole('option', { name: /Beacon Guide/ })).toBeVisible();
    await expect(dropdown.getByRole('group', { name: 'Drive', exact: true }).getByRole('option', { name: /Beacon Spec\.txt/ })).toBeVisible();
    const notesFirstOrder = await dropdown.locator('.header-search-group-label').allTextContents();
    expect(notesFirstOrder[0]).toBe('Notes');

    // Persisted recent searches survive reload, show on empty focus, and re-run on click.
    await page.reload();
    await expect(page.getByRole('heading', { level: 1, name: 'Notes', exact: true })).toBeVisible();
    await searchInput.click();
    const recentGroup = dropdown.getByRole('group', { name: 'Recent', exact: true });
    await expect(recentGroup.getByRole('option', { name: 'beacon', exact: true })).toBeVisible();
    await recentGroup.getByRole('option', { name: 'beacon', exact: true }).click();
    await expect(searchInput).toHaveValue('beacon');
    await expect(searchInput).toBeFocused();
    await expect(dropdown.getByRole('group', { name: 'Notes', exact: true }).getByRole('option', { name: /Beacon Guide/ })).toBeVisible();

    // Clearing recent searches removes the Recent group.
    await searchInput.press('Escape');
    await expect(recentGroup).toBeVisible();
    await dropdown.getByTestId('header-search-clear-recent').click();
    await expect(recentGroup).toHaveCount(0);
  });

  test('uses two-step Escape in header search without affecting form fields or note editors', async ({ page, context, origin, dataDir }) => {
    await seedCrossPillarBeacon(context, origin, dataDir);
    await page.goto('/settings/profile');
    await expect(page.getByTestId('profile-settings')).toBeVisible();

    const searchInput = page.getByTestId('header-search-input');
    const dropdown = page.getByTestId('header-search-dropdown');

    // First Escape clears the query while staying focused and open; second Escape closes and unfocuses.
    await page.keyboard.press('ControlOrMeta+k');
    await searchInput.fill('beacon');
    await expect(dropdown.getByRole('option', { name: /Beacon Guide/ })).toBeVisible();

    await searchInput.press('Escape');
    await expect(searchInput).toHaveValue('');
    await expect(searchInput).toBeFocused();
    await expect(dropdown).toBeVisible();

    await searchInput.press('Escape');
    await expect(dropdown).toHaveCount(0);
    await expect(searchInput).not.toBeFocused();

    // Non-search form inputs are never cleared by Escape.
    await page.goto('/contacts');
    await page.getByRole('button', { name: 'New contact', exact: true }).first().click();
    const firstName = page.getByLabel('First name', { exact: true });
    await firstName.fill('Ada Unsaved Name');
    await firstName.press('Escape');
    await firstName.press('Escape');
    await expect(firstName).toHaveValue('Ada Unsaved Name');
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.getByRole('alertdialog', { name: 'Discard your changes?' }).getByRole('button', { name: 'Discard changes' }).click();

    // Note editors are never cleared by Escape.
    await page.goto('/notes');
    await page.getByRole('link', { name: /Beacon Guide/ }).click();
    const editor = page.locator('.cm-content');
    await expect(editor).toContainText('Notes entry for unified search.');
    await editor.click();
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await expect(editor).toContainText('Notes entry for unified search.');
  });

  test('supports / pre-scoping, one-click scope chips, Backspace removal, default Enter See all, and live refinement', async ({ page, context, origin, dataDir }) => {
    await seedCrossPillarBeacon(context, origin, dataDir);
    const root = join(dataDir, 'storage', 'users', 'drive-smoke');
    await writeFile(join(root, 'Files', 'Reports', 'Beacon Alpha.txt'), 'Alpha beacon details.');
    await writeFile(join(root, 'Files', 'Reports', 'Beacon Beta.txt'), 'Beta beacon details.');
    await post(context, origin, '/drive/rescan');

    await page.goto('/drive');
    await expect(page.getByRole('heading', { level: 1, name: 'Drive', exact: true })).toBeVisible();

    const searchInput = page.getByTestId('header-search-input');
    const dropdown = page.getByTestId('header-search-dropdown');
    const scopeChip = page.getByTestId('header-search-scope');

    // No duplicate per-Pillar search inputs anywhere in the main surface.
    await expect(page.locator('#workspace-main input[type="search"]')).toHaveCount(0);

    // `/` focuses Workspace Header search pre-scoped to the active Pillar (`in:drive`).
    await page.keyboard.press('/');
    await expect(searchInput).toBeFocused();
    await expect(scopeChip).toContainText('in:drive');
    await expect(dropdown).toBeVisible();
    await expect(dropdown.getByTestId('header-search-scope-drive')).toHaveAttribute('aria-pressed', 'true');

    // Backspace on an empty query removes the active scope chip and shows unscoped suggestions.
    await searchInput.press('Backspace');
    await expect(scopeChip).toHaveCount(0);
    await expect(dropdown.getByTestId('header-search-scope-drive')).toHaveAttribute('aria-pressed', 'false');
    await expect(dropdown.getByRole('group', { name: 'Quick links', exact: true })).toBeVisible();

    // One-click Pillar scope chip re-scopes to Notes without blurring the input.
    await dropdown.getByTestId('header-search-scope-notes').click();
    await expect(scopeChip).toContainText('in:notes');
    await expect(searchInput).toBeFocused();
    await expect(dropdown.getByTestId('header-search-scope-notes')).toHaveAttribute('aria-pressed', 'true');

    // Switching back to Drive via one-click chip and typing shows "See all in Drive" highlighted by default.
    await dropdown.getByTestId('header-search-scope-drive').click();
    await expect(scopeChip).toContainText('in:drive');
    await searchInput.fill('beacon');
    const seeAllDrive = dropdown.getByTestId('header-search-see-all-drive');
    await expect(seeAllDrive).toBeVisible();
    await expect(seeAllDrive).toHaveText('See all in Drive');
    await expect(seeAllDrive).toHaveAttribute('data-highlighted', '');

    // Pressing Enter opens full paginated Drive results while keeping query + scope chip in the header bar.
    await searchInput.press('Enter');
    await expect(dropdown).toHaveCount(0);
    await expect(page).toHaveURL((url) => url.pathname === '/drive' && url.searchParams.get('q') === 'beacon');
    await expect(searchInput).toHaveValue('beacon');
    await expect(scopeChip).toContainText('in:drive');
    const results = page.getByRole('table', { name: 'Drive search results' });
    await expect(results.getByRole('rowheader', { name: 'Beacon Alpha.txt' })).toBeVisible();
    await expect(results.getByRole('rowheader', { name: 'Beacon Beta.txt' })).toBeVisible();

    // Subsequent edits in the header bar refine full results live without reopening the dropdown.
    await searchInput.fill('Beacon Alpha');
    await expect(dropdown).toHaveCount(0);
    await expect(page).toHaveURL((url) => url.pathname === '/drive' && url.searchParams.get('q') === 'Beacon Alpha');
    await expect(results.getByRole('rowheader', { name: 'Beacon Alpha.txt' })).toBeVisible();
    await expect(results.getByRole('rowheader', { name: 'Beacon Beta.txt' })).toHaveCount(0);

    // Two-step Escape exits full results on first press (staying focused) and clears scope + blurs on second press.
    await searchInput.press('Escape');
    await expect(searchInput).toHaveValue('');
    await expect(searchInput).toBeFocused();
    await expect(results).toHaveCount(0);
    await expect(page.getByRole('table', { name: 'All files list' })).toBeVisible();
    await searchInput.press('Escape');
    await expect(scopeChip).toHaveCount(0);
    await expect(searchInput).not.toBeFocused();

    // `/` pre-scopes cleanly across Notes, Calendar, Contacts, Tasks, and Mail too, with no local search inputs.
    for (const [path, label] of [
      ['/notes', 'in:notes'],
      ['/calendar', 'in:calendar'],
      ['/contacts', 'in:contacts'],
      ['/tasks', 'in:tasks'],
      ['/mail', 'in:mail'],
    ] as const) {
      await page.goto(path);
      await expect(page.locator('#workspace-main h1').first()).toBeVisible();
      await expect(page.locator('#workspace-main input[type="search"]')).toHaveCount(0);
      await page.keyboard.press('/');
      await expect(searchInput).toBeFocused();
      await expect(scopeChip).toContainText(label);
      await searchInput.press('Escape');
    }
  });

  test('supports typed operator autocomplete, auto-scoping, and bidirectional Pillar filter chips', async ({ page, context, origin, dataDir, fakeMail }) => {
    const root = join(dataDir, 'storage', 'users', 'drive-smoke');
    await writeFile(join(root, 'Notes', 'Beacon Tag Note.md'), '# Beacon Tag Note\nTagged #alpha for operator search.\n');
    await writeFile(join(root, 'Files', 'Reports', 'Beacon Spec.txt'), 'Beacon plain text specification.');
    await writeFile(join(root, 'Files', 'Reports', 'Beacon Report.pdf'), 'pdf bytes');
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');
    await setPreferences(context, origin, { mail_mark_read_delay: 'manual' });

    await fakeMail.deliverMessage({
      from: 'Samira Chen <samira@studio.example>',
      subject: 'Beacon invoice from Samira',
      body: 'Unread beacon invoice.',
    });
    await fakeMail.deliverMessage({
      from: 'Devon Ortiz <devon@workshop.example>',
      subject: 'Beacon schedule from Devon',
      body: 'Flagged beacon schedule.',
      flags: ['\\Seen', '\\Flagged'],
    });
    await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

    await page.goto('/drive');
    await expect(page.getByRole('heading', { level: 1, name: 'Drive', exact: true })).toBeVisible();

    const searchInput = page.getByTestId('header-search-input');
    const dropdown = page.getByTestId('header-search-dropdown');
    const scopeChip = page.getByTestId('header-search-scope');
    const headerPills = page.getByTestId('header-search-filter');

    // 1. Inline operator autocomplete + Mail auto-scoping while starting on Drive.
    await page.keyboard.press('ControlOrMeta+k');
    await expect(dropdown).toBeVisible();
    await searchInput.fill('is:un');
    const filtersGroup = dropdown.getByRole('group', { name: 'Filters', exact: true });
    await expect(filtersGroup.getByRole('option', { name: /is:unread/ })).toBeVisible();
    await filtersGroup.getByRole('option', { name: /is:unread/ }).click();

    await expect(searchInput).toHaveValue('');
    await expect(headerPills).toHaveText(['is:unread']);
    await expect(searchInput).toBeFocused();
    await expect(dropdown).toBeVisible();
    // Auto-scoped to Mail with zero noisy groups from other Pillars.
    await expect(scopeChip).toContainText('in:mail');
    await expect(dropdown.getByTestId('header-search-scope-mail')).toHaveAttribute('aria-pressed', 'true');
    await expect(dropdown.getByRole('group', { name: 'Mail', exact: true }).getByRole('option', { name: /Beacon invoice from Samira/ })).toBeVisible();
    await expect(dropdown.getByRole('group', { name: /^(Drive|Notes|Contacts|Calendar)$/ })).toHaveCount(0);
    await expect(dropdown.getByTestId('header-search-see-all-mail')).toBeVisible();

    // Dismissing an auto-scoped chip removes the exclusive operator pill and restores unscoped search.
    await scopeChip.click();
    await expect(scopeChip).toHaveCount(0);
    await expect(headerPills).toHaveCount(0);
    await expect(searchInput).toHaveValue('');

    // Typing from:samira auto-scopes to Mail and opens full Mail results on Enter.
    await searchInput.fill('from:samira');
    await expect(scopeChip).toContainText('in:mail');
    await expect(dropdown.getByTestId('header-search-see-all-mail')).toBeVisible();
    await expect(dropdown.getByRole('group', { name: /^(Drive|Notes|Contacts|Calendar)$/ })).toHaveCount(0);
    await searchInput.press('Enter');
    await expect(dropdown).toHaveCount(0);

    // 2. Mail full results: inline header filter pills + clickable quick filter chips synced bidirectionally.
    const listPane = page.getByTestId('mail-list-pane');
    const mailResults = page.getByTestId('mail-search-results');
    const mailQuickChips = page.getByTestId('mail-search-chips');

    await expect(page).toHaveURL((url) => url.pathname === '/mail' && url.searchParams.get('q') === 'from:samira');
    await expect(mailResults.getByRole('button', { name: /Beacon invoice from Samira/ })).toBeVisible();
    await expect(mailResults.getByRole('button', { name: /Beacon schedule from Devon/ })).toHaveCount(0);
    await expect(listPane.getByRole('list', { name: 'Filters in use' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Remove filter: from:samira' })).toBeVisible();

    // Clicking a quick filter chip updates URL ?q=, chip pressed state, inline header pills, and results.
    const unreadChip = mailQuickChips.getByRole('button', { name: 'Unread', exact: true });
    await expect(unreadChip).toHaveAttribute('aria-pressed', 'false');
    await unreadChip.click();
    await expect(unreadChip).toHaveAttribute('aria-pressed', 'true');
    await expect(page).toHaveURL((url) => url.searchParams.get('q') === 'from:samira is:unread');
    await expect(headerPills).toHaveText(['from:samira', 'is:unread']);
    await unreadChip.click();
    await expect(unreadChip).toHaveAttribute('aria-pressed', 'false');
    await expect(headerPills).toHaveText(['from:samira']);

    // Removing the old pill keeps focus in the header search bar; typing `from:devon` + Space live-updates the pill and results.
    await page.getByRole('button', { name: 'Remove filter: from:samira' }).click();
    await expect(mailResults).toHaveCount(0);
    await searchInput.pressSequentially('from:devon');
    await searchInput.press('Space');
    await expect(headerPills).toHaveText(['from:devon']);
    await searchInput.press('Enter');
    await expect(mailResults.getByRole('button', { name: /Beacon schedule from Devon/ })).toBeVisible();
    await expect(mailResults.getByRole('button', { name: /Beacon invoice from Samira/ })).toHaveCount(0);

    // Clicking the removable header pill clears the search back to empty and exits search.
    await page.getByRole('button', { name: 'Remove filter: from:devon' }).click();
    await expect(mailResults).toHaveCount(0);
    await expect(headerPills).toHaveCount(0);
    await expect(searchInput).toHaveValue('');

    // 3. Drive operator autocomplete (`type:p` -> `type:pdf`) + auto-scoping from Mail + bidirectional Drive chips.
    await page.keyboard.press('ControlOrMeta+k');
    await searchInput.fill('beacon type:p');
    await expect(filtersGroup.getByRole('option', { name: /type:pdf/ })).toBeVisible();
    await searchInput.press('Tab');
    await expect(headerPills).toHaveText(['type:pdf']);
    await expect(searchInput).toHaveValue('beacon');
    await expect(scopeChip).toContainText('in:drive');
    await expect(dropdown.getByRole('group', { name: 'Drive', exact: true }).getByRole('option', { name: /Beacon Report\.pdf/ })).toBeVisible();
    await expect(dropdown.getByRole('group', { name: /^(Mail|Notes|Contacts|Calendar)$/ })).toHaveCount(0);

    await searchInput.press('Enter');
    await expect(dropdown).toHaveCount(0);
    await expect(page).toHaveURL((url) => url.pathname === '/drive' && url.searchParams.get('q') === 'type:pdf beacon');

    const driveTable = page.getByRole('table', { name: 'Drive search results' });
    const driveChips = page.getByTestId('drive-search-chips');
    const pdfChip = driveChips.getByRole('button', { name: 'PDF', exact: true });
    await expect(pdfChip).toHaveAttribute('aria-pressed', 'true');
    await expect(headerPills).toHaveText(['type:pdf']);
    await expect(driveTable.getByRole('rowheader', { name: 'Beacon Report.pdf' })).toBeVisible();
    await expect(driveTable.getByRole('rowheader', { name: 'Beacon Spec.txt' })).toHaveCount(0);

    // Clicking active PDF chip removes `type:pdf` pill from header search and widens results.
    await pdfChip.click();
    await expect(pdfChip).toHaveAttribute('aria-pressed', 'false');
    await expect(headerPills).toHaveCount(0);
    await expect(searchInput).toHaveValue('beacon');
    await expect(driveTable.getByRole('rowheader', { name: 'Beacon Report.pdf' })).toBeVisible();
    await expect(driveTable.getByRole('rowheader', { name: 'Beacon Spec.txt' })).toBeVisible();

    // Clicking PDF chip again adds `type:pdf` back as an inline header pill.
    await pdfChip.click();
    await expect(pdfChip).toHaveAttribute('aria-pressed', 'true');
    await expect(headerPills).toHaveText(['type:pdf']);
    await expect(searchInput).toHaveValue('beacon');
    await expect(driveTable.getByRole('rowheader', { name: 'Beacon Spec.txt' })).toHaveCount(0);

    // Removing `type:pdf` and typing `ext:txt` + Space shows inline `ext:txt` pill in the header (no duplicate in Drive strip).
    await page.getByRole('button', { name: 'Remove filter: type:pdf' }).click();
    await expect(pdfChip).toHaveAttribute('aria-pressed', 'false');
    await searchInput.fill('beacon ext:txt');
    await searchInput.press('Space');
    const extPill = page.getByRole('button', { name: 'Remove filter: ext:txt' });
    await expect(extPill).toBeVisible();
    await expect(driveChips.getByRole('button', { name: /Remove filter:/ })).toHaveCount(0);
    await expect(driveTable.getByRole('rowheader', { name: 'Beacon Spec.txt' })).toBeVisible();
    await expect(driveTable.getByRole('rowheader', { name: 'Beacon Report.pdf' })).toHaveCount(0);

    await extPill.click();
    await expect(headerPills).toHaveCount(0);
    await expect(searchInput).toHaveValue('beacon');
    await expect(driveTable.getByRole('rowheader', { name: 'Beacon Report.pdf' })).toBeVisible();

    // 4. Shared `tag:` operator narrows to Notes + Tasks + Drive (skipping Mail/Contacts/Calendar) + `#alpha` tag pill.
    await page.keyboard.press('ControlOrMeta+k');
    await searchInput.fill('tag:alpha');
    await expect(scopeChip).toHaveCount(0);
    const tagNoteOption = dropdown.getByRole('group', { name: 'Notes', exact: true }).getByRole('option', { name: /Beacon Tag Note/ });
    await expect(tagNoteOption).toBeVisible();
    await expect(tagNoteOption.locator('.tag-pill', { hasText: '#alpha' })).toBeVisible();
    await expect(dropdown.getByRole('group', { name: /^(Mail|Contacts|Calendar)$/ })).toHaveCount(0);
    await dropdown.getByTestId('header-search-see-all-notes').click();
    await expect(page).toHaveURL((url) => url.pathname === '/notes' && url.searchParams.get('q') === 'tag:alpha');
    await expect(headerPills).toHaveText(['#alpha']);
    await expect(headerPills.first()).toHaveClass(/\btag-pill\b/);
    await expect(page.locator('#notes-search-hits .notes-search-hit .tag-pill', { hasText: '#alpha' })).toBeVisible();
    const notesTagChip = page.getByTestId('notes-search-chips').getByRole('button', { name: 'Remove filter: #alpha' });
    await expect(notesTagChip).toBeVisible();
    await notesTagChip.click();
    await expect(searchInput).toHaveValue('');

    // Two-step Escape on filter-only Mail search clears the inline pill first, then blurs cleanly without looping.
    await page.goto('/mail?q=has%3Aattachment');
    await expect(page.getByTestId('mail-search-chips')).toBeVisible();
    await expect(headerPills).toHaveText(['has:attachments']);
    await searchInput.focus();
    await expect(searchInput).toBeFocused();
    await expect(searchInput).toHaveValue('');
    await searchInput.press('Escape');
    await expect(headerPills).toHaveCount(0);
    await searchInput.press('Escape');
    await expect(searchInput).not.toBeFocused();
  });

  test('opens saved Email drafts from Unified Search and includes all Address Books on See all in Contacts', async ({ page, context, origin, fakeMail }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await connectLocalBridgeMailAccount(context, origin, fakeMail, {
      name: 'Personal',
      smtp_host: fakeMail.smtpHost,
      smtp_port: fakeMail.smtpPort,
      smtp_security: 'local_bridge',
    });

    // Save an Email draft, then click it from Unified Search while in Drive.
    await page.goto('/mail');
    await page.getByTestId('header-new-primary').click();
    const compose = page.getByTestId('compose-sheet');
    await expect(compose).toBeVisible();
    await compose.getByLabel('Subject').fill('Searchable Draft Alpha');
    await expect.poll(async () => {
      const response = await context.request.get(origin + '/api/v1/mail/drafts');
      if (!response.ok()) return [];
      return ((await response.json()) as { items: { subject: string }[] }).items.map((item) => item.subject);
    }).toContain('Searchable Draft Alpha');
    await compose.getByRole('button', { name: 'Close' }).click();
    await expect(compose).toHaveCount(0);

    await page.goto('/drive');
    const searchInput = page.getByTestId('header-search-input');
    const dropdown = page.getByTestId('header-search-dropdown');
    await page.keyboard.press('ControlOrMeta+k');
    await searchInput.fill('Searchable Draft Alpha');
    await dropdown.getByRole('group', { name: 'Mail', exact: true }).getByRole('option', { name: /Searchable Draft Alpha/ }).click();
    await expect(page).toHaveURL(/\/mail/);
    await expect(compose).toBeVisible();
    await expect(compose.getByLabel('Subject')).toHaveValue('Searchable Draft Alpha');

    // Create a second Address Book with a unique Contact; starting from Contacts' first book, "See all in Contacts" finds it.
    const secondBook = await post<{ id: string }>(context, origin, '/address-books', { name: 'Work Book' });
    await post(context, origin, `/address-books/${secondBook.id}/contacts`, {
      first_name: 'Zara',
      last_name: 'CrossBook',
      details: [{ kind: 'EMAIL', line: -1, label: 'Work', value: 'zara@work.example' }],
    });

    await page.goto('/contacts');
    await page.keyboard.press('/');
    await searchInput.fill('CrossBook');
    await expect(dropdown.getByTestId('header-search-see-all-contacts')).toBeVisible();
    await searchInput.press('Enter');
    await expect(page.getByRole('button', { name: /Zara CrossBook/ })).toBeVisible();
  });

  test('searches Tasks with active pinning, T- ref top hit, bare-number scoping, Subtask parent navigation, and Task operator filter chips', async ({ page, context, origin, dataDir }) => {
    const root = join(dataDir, 'storage', 'users', 'drive-smoke');
    await writeFile(join(root, 'Files', 'Reports', 'T-01 overview.txt'), 'Retreat T-01 overview document in Drive.');
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');
    await setPreferences(context, origin, { calendar_timezone: 'UTC' });

    const colsRes = await context.request.get(origin + '/api/v1/tasks/columns');
    await expect(colsRes).toBeOK();
    const cols = ((await colsRes.json()) as { items: { id: string; name: string; role?: string }[] }).items;
    const inboxCol = cols.find((c) => c.role === 'inbox')!;
    const todoCol = cols.find((c) => c.name === 'To Do')!;
    const inProgressCol = cols.find((c) => c.name === 'In Progress')!;
    const todayUTC = new Date().toISOString().slice(0, 10);

    const parentTask = await post<{ id: string; ref: string; etag: string }>(context, origin, '/tasks', {
      title: 'Plan winter retreat',
      column_id: inProgressCol.id,
      priority: 'high',
      due_date: todayUTC,
    });
    expect(parentTask.ref).toBe('T-01');

    const subtask = await post<{ id: string; ref: string }>(context, origin, '/tasks', {
      title: 'Order snowshoes',
      parent_id: parentTask.id,
    });
    expect(subtask.ref).toBe('T-02');

    await post(context, origin, '/tasks', {
      title: 'Review T-01 budget with T-01 notes',
      column_id: todoCol.id,
      priority: 'low',
    });

    await post(context, origin, '/tasks', {
      title: 'Buy 1 lantern',
      column_id: todoCol.id,
      priority: 'none',
    });

    const doneTask = await post<{ id: string; ref: string; etag: string }>(context, origin, '/tasks', {
      title: 'Finished retreat checklist',
      column_id: todoCol.id,
    });
    const completeRes = await context.request.post(`${origin}/api/v1/tasks/${doneTask.id}/complete`, {
      headers: { Origin: origin, 'If-Match': doneTask.etag },
    });
    await expect(completeRes).toBeOK();

    const trashedTask = await post<{ id: string; ref: string; etag: string }>(context, origin, '/tasks', {
      title: 'Trashed retreat idea',
      column_id: inboxCol.id,
    });
    const deleteRes = await context.request.delete(`${origin}/api/v1/tasks/${trashedTask.id}`, {
      headers: { Origin: origin, 'If-Match': trashedTask.etag },
    });
    await expect(deleteRes).toBeOK();

    const searchInput = page.getByTestId('header-search-input');
    const dropdown = page.getByTestId('header-search-dropdown');
    const scopeChip = page.getByTestId('header-search-scope');

    // 1. In Drive, Tasks group sits after other Pillars; in Tasks, Tasks group is pinned first.
    await page.goto('/drive');
    await expect(page.getByRole('heading', { level: 1, name: 'Drive', exact: true })).toBeVisible();
    await page.keyboard.press('ControlOrMeta+k');
    await searchInput.fill('retreat');
    await expect(dropdown.getByRole('group', { name: 'Drive', exact: true }).getByRole('option', { name: /T-01 overview\.txt/ })).toBeVisible();
    await expect(dropdown.getByRole('group', { name: 'Tasks', exact: true }).getByRole('option', { name: /Plan winter retreat/ })).toBeVisible();
    const orderFromDrive = await dropdown.locator('.header-search-group-label').allTextContents();
    expect(orderFromDrive[0]).toBe('Drive');
    expect(orderFromDrive.at(-1)).toBe('Tasks');

    await page.goto('/tasks');
    await expect(page.getByRole('heading', { level: 1, name: 'Tasks', exact: true })).toBeVisible();
    await page.keyboard.press('ControlOrMeta+k');
    await searchInput.fill('retreat');
    await expect(dropdown.getByRole('group', { name: 'Tasks', exact: true }).getByRole('option', { name: /Plan winter retreat/ })).toBeVisible();
    await expect(dropdown.getByRole('group', { name: 'Drive', exact: true }).getByRole('option', { name: /T-01 overview\.txt/ })).toBeVisible();
    const orderFromTasks = await dropdown.locator('.header-search-group-label').allTextContents();
    expect(orderFromTasks[0]).toBe('Tasks');

    // 2. Typing an exact T- ref (any case / leading zeros) anywhere pins that Task as the very top hit.
    await page.goto('/drive');
    await expect(page.getByRole('heading', { level: 1, name: 'Drive', exact: true })).toBeVisible();
    await page.keyboard.press('ControlOrMeta+k');
    await searchInput.fill('T-01');
    const tasksGroup = dropdown.getByRole('group', { name: 'Tasks', exact: true });
    await expect(tasksGroup.getByRole('option', { name: /Plan winter retreat/ })).toBeVisible();
    await expect(dropdown.getByRole('group', { name: 'Drive', exact: true }).getByRole('option', { name: /T-01 overview\.txt/ })).toBeVisible();
    const pinnedGroupOrder = await dropdown.locator('.header-search-group-label').allTextContents();
    expect(pinnedGroupOrder[0]).toBe('Tasks');
    await expect(dropdown.getByRole('option').first()).toContainText('Plan winter retreat');
    await expect(dropdown.getByRole('option').first()).toContainText('T-01');

    // Lowercase and leading-zero variants also pin T-01 as the top hit anywhere.
    await searchInput.fill('t-001');
    await expect(dropdown.getByRole('option').first()).toContainText('Plan winter retreat');
    await expect(dropdown.getByRole('option').first()).toContainText('T-01');

    // Partial zero-leading prefix T-0 promotes the Tasks group to index 0 and lists T-01..T-04.
    await searchInput.fill('T-0');
    await expect(tasksGroup.getByRole('option', { name: /^Plan winter retreat/ })).toBeVisible();
    await expect(tasksGroup.getByRole('option', { name: /^Order snowshoes/ })).toBeVisible();
    await expect(tasksGroup.getByRole('option', { name: /^Buy 1 lantern/ })).toBeVisible();
    const partialZeroOrder = await dropdown.locator('.header-search-group-label').allTextContents();
    expect(partialZeroOrder[0]).toBe('Tasks');

    // Return to T-01 and press Enter to open the pinned Task.
    await searchInput.fill('T-01');
    await expect(dropdown.getByRole('option').first()).toContainText('Plan winter retreat');
    await expect(dropdown.getByRole('option').first()).toContainText('T-01');

    await searchInput.press('Enter');
    await expect(page).toHaveURL(/\/tasks\/T-01$/);
    await expect(page.getByTestId('task-dialog-title')).toHaveValue('Plan winter retreat');
    await page.goBack();
    await expect(page).toHaveURL(origin + '/drive');

    // 3. Bare number matches by T- number ONLY when scoped to Tasks (tasks: prefix or Tasks scope chip).
    await page.keyboard.press('ControlOrMeta+k');
    await searchInput.fill('1');
    await expect(tasksGroup.getByRole('option', { name: /Buy 1 lantern/ })).toBeVisible();
    await expect(tasksGroup.getByRole('option', { name: /Plan winter retreat/ })).toHaveCount(0);

    await searchInput.fill('tasks:1');
    await expect(dropdown.getByTestId('header-search-scope-tasks')).toHaveAttribute('aria-pressed', 'true');
    await expect(tasksGroup.getByRole('option').first()).toContainText('Plan winter retreat');

    await searchInput.fill('');
    await dropdown.getByTestId('header-search-scope-tasks').click();
    await expect(scopeChip).toContainText('in:tasks');
    await searchInput.fill('1');
    await expect(tasksGroup.getByRole('option').first()).toContainText('Plan winter retreat');

    // 4. Subtask hit clearly names its parent and clicking opens the parent Card (/tasks/T-01).
    await scopeChip.click();
    await expect(scopeChip).toHaveCount(0);
    await searchInput.fill('snowshoes');
    const subtaskOption = tasksGroup.getByRole('option', { name: /Order snowshoes/ });
    await expect(subtaskOption).toBeVisible();
    await expect(subtaskOption).toContainText('Subtask of T-01 Plan winter retreat');
    await subtaskOption.click();
    await expect(page).toHaveURL(/\/tasks\/T-01$/);
    await expect(page.getByTestId('task-dialog-title')).toHaveValue('Plan winter retreat');

    // 5. Task operator autocomplete, auto-scoping, and bidirectional Task operator filter chips.
    await page.goto('/drive');
    await page.keyboard.press('ControlOrMeta+k');
    await searchInput.fill('priority:h');
    const filtersGroup = dropdown.getByRole('group', { name: 'Filters', exact: true });
    await expect(filtersGroup.getByRole('option', { name: /priority:high/ })).toBeVisible();
    await searchInput.press('Tab');
    await expect(page.getByTestId('header-search-filter')).toHaveText(['priority:high']);
    await expect(searchInput).toHaveValue('');
    await expect(scopeChip).toContainText('in:tasks');

    const taskChips = dropdown.getByTestId('header-search-task-chips');
    await expect(taskChips).toBeVisible();
    const highChip = taskChips.getByTestId('header-search-task-chip-priority-high');
    await expect(highChip).toHaveAttribute('aria-pressed', 'true');
    await expect(tasksGroup.getByRole('option', { name: /Plan winter retreat/ })).toBeVisible();
    await expect(tasksGroup.getByRole('option', { name: /Buy 1 lantern/ })).toHaveCount(0);

    // Toggle quick Task filter chips directly inside the Tasks-scoped header dropdown.
    await dropdown.getByTestId('header-search-scope-tasks').click(); // clear auto-scope
    await dropdown.getByTestId('header-search-scope-tasks').click(); // manual in:tasks scope
    await expect(scopeChip).toContainText('in:tasks');

    const dueTodayChip = taskChips.getByTestId('header-search-task-chip-due-today');
    await dueTodayChip.click();
    await expect(dueTodayChip).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('header-search-filter')).toHaveText(['due:today']);
    await expect(searchInput).toHaveValue('');
    await expect(tasksGroup.getByRole('option', { name: /Plan winter retreat/ })).toBeVisible();
    await dueTodayChip.click();
    await expect(dueTodayChip).toHaveAttribute('aria-pressed', 'false');
    await expect(page.getByTestId('header-search-filter')).toHaveCount(0);

    const doneChip = taskChips.getByTestId('header-search-task-chip-is-done');
    await doneChip.click();
    await expect(tasksGroup.getByRole('option', { name: /Finished retreat checklist/ })).toBeVisible();
    await doneChip.click();

    const trashChip = taskChips.getByTestId('header-search-task-chip-in-trash');
    await trashChip.click();
    const trashOption = tasksGroup.getByRole('option', { name: /Trashed retreat idea/ });
    await expect(trashOption).toBeVisible();
    await expect(trashOption).toContainText('Trash');
    await trashChip.click();

    // Typed column: operator + Space renders an inline lowercase pill in the header (no duplicate in taskChips).
    await searchInput.pressSequentially('column:"In Progress"');
    await searchInput.press('Space');
    const colPill = page.getByRole('button', { name: 'Remove filter: column:"in progress"' });
    await expect(colPill).toBeVisible();
    await expect(taskChips.getByRole('button', { name: /Remove filter:/ })).toHaveCount(0);
    await expect(tasksGroup.getByRole('option', { name: /^Plan winter retreat/ })).toBeVisible();
    await expect(tasksGroup.getByRole('option', { name: /^Order snowshoes/ })).toBeVisible();
    await expect(tasksGroup.getByRole('option', { name: /Buy 1 lantern/ })).toHaveCount(0);
    await colPill.click();
    await expect(page.getByTestId('header-search-filter')).toHaveCount(0);
    await expect(searchInput).toHaveValue('');
  });

  test('acts as a Spotlight app launcher on strict app-name prefixes without hijacking content searches', async ({ page, context, origin, dataDir }) => {
    await seedCrossPillarBeacon(context, origin, dataDir);
    await page.goto('/drive');
    await expect(page.getByRole('heading', { level: 1, name: 'Drive', exact: true })).toBeVisible();

    const searchInput = page.getByTestId('header-search-input');
    const dropdown = page.getByTestId('header-search-dropdown');

    // 1. Typing a 2+ char app-name prefix puts the Apps group at index 0 above "See all in Drive" and launches immediately on Enter.
    await page.keyboard.press('ControlOrMeta+k');
    await searchInput.fill('cal');
    const appsGroup = dropdown.getByRole('group', { name: 'Apps', exact: true });
    await expect(appsGroup.getByRole('option', { name: 'Calendar', exact: true })).toBeVisible();
    const calOrder = await dropdown.locator('.header-search-group-label').allTextContents();
    expect(calOrder[0]).toBe('Apps');
    await expect(dropdown.getByRole('option').first()).toHaveText('Calendar');
    await expect(dropdown.getByRole('option').first()).toHaveAttribute('data-highlighted', '');
    await searchInput.press('Enter');
    await expect(page).toHaveURL(origin + '/calendar');
    await expect(page.getByRole('heading', { level: 1, name: 'Calendar', exact: true })).toBeVisible();

    // 2. The `email` alias promotes Mail to index 0 and launches /mail on Enter.
    await page.keyboard.press('ControlOrMeta+k');
    await searchInput.fill('email');
    await expect(appsGroup.getByRole('option', { name: 'Mail', exact: true })).toBeVisible();
    await expect(dropdown.getByRole('option').first()).toHaveText('Mail');
    await searchInput.press('Enter');
    await expect(page).toHaveURL(/\/mail/);

    // 3. `settings` promotes User Settings to Apps while keeping deeper Settings: <section> in the lower Go to group without duplicating User Settings.
    await page.keyboard.press('ControlOrMeta+k');
    await searchInput.fill('settings');
    await expect(appsGroup.getByRole('option', { name: 'User Settings', exact: true })).toBeVisible();
    const goToGroup = dropdown.getByRole('group', { name: 'Go to', exact: true });
    await expect(goToGroup.getByRole('option', { name: 'Settings: Calendar', exact: true })).toBeVisible();
    await expect(goToGroup.getByRole('option', { name: 'User Settings', exact: true })).toHaveCount(0);
    await searchInput.press('Enter');
    await expect(page).toHaveURL(/\/settings/);

    // 4. `admin` promotes Admin for an admin user and launches /admin.
    await page.keyboard.press('ControlOrMeta+k');
    await searchInput.fill('admin');
    await expect(appsGroup.getByRole('option', { name: 'Admin', exact: true })).toBeVisible();
    await searchInput.press('Enter');
    await expect(page).toHaveURL(/\/admin/);

    // 5. Reverse-prefixes (`caldav`), generic keywords (`schedule`, `files`, `docs`, `people`), single-char queries, and scoped searches never promote Apps.
    await page.goto('/drive');
    await expect(page.getByRole('heading', { level: 1, name: 'Drive', exact: true })).toBeVisible();
    await page.keyboard.press('ControlOrMeta+k');
    const seeAllDrive = dropdown.getByTestId('header-search-see-all-drive');
    for (const nonLauncher of ['c', 'caldav', 'schedule', 'files', 'docs', 'people']) {
      await searchInput.fill(nonLauncher);
      await expect(seeAllDrive).toBeVisible();
      await expect(dropdown.getByRole('option').first()).toHaveText('See all in Drive');
      await expect(appsGroup).toHaveCount(0);
    }

    // Scoped search (`/`) never promotes Apps even on an app prefix.
    await searchInput.press('Escape');
    await searchInput.press('Escape');
    await page.keyboard.press('/');
    await expect(page.getByTestId('header-search-scope')).toContainText('in:drive');
    await searchInput.fill('cal');
    await expect(seeAllDrive).toHaveAttribute('data-highlighted', '');
    await expect(appsGroup).toHaveCount(0);
  });

  test('lists top-level apps first on unscoped in:, converts in:<app> to lowercase pills on Space or click, and shows scoped sub-filters', async ({ page, context, origin, dataDir, fakeMail }) => {
    await seedCrossPillarBeacon(context, origin, dataDir);
    await fakeMail.addAccount('work@example.test', 'work-pw', ['INBOX', 'Sent', 'Drafts']);
    await fakeMail.deliverMessage({
      from: 'Samira Chen <samira@studio.example>',
      subject: 'Beacon personal update',
      body: 'Personal mail.',
    });
    await fakeMail.deliverMessage({
      username: 'work@example.test',
      from: 'Ops <ops@company.example>',
      subject: 'Beacon work update',
      body: 'Work mail.',
    });
    await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });
    await connectLocalBridgeMailAccount(context, origin, fakeMail, {
      name: 'Work Mail',
      email: 'work@example.test',
      username: 'work@example.test',
      password: 'work-pw',
    });

    await page.goto('/drive');
    await expect(page.getByRole('heading', { level: 1, name: 'Drive', exact: true })).toBeVisible();

    const searchInput = page.getByTestId('header-search-input');
    const dropdown = page.getByTestId('header-search-dropdown');
    const scopeChip = page.getByTestId('header-search-scope');
    const headerPills = page.getByTestId('header-search-filter');

    // 1. Unscoped `in:` lists the 6 top-level apps first (`in:mail` is canonical).
    await page.keyboard.press('ControlOrMeta+k');
    await expect(dropdown).toBeVisible();
    await searchInput.fill('in:');
    const filtersGroup = dropdown.getByRole('group', { name: 'Filters', exact: true });
    await expect.poll(async () =>
      filtersGroup.getByRole('option').evaluateAll((els) =>
        els.slice(0, 6).map((el) => el.getAttribute('data-operator')),
      ),
    ).toEqual([
      'in:mail',
      'in:calendar',
      'in:contacts',
      'in:tasks',
      'in:drive',
      'in:notes',
    ]);

    // 2. Typing `in:contacts` and pressing Space converts immediately to lowercase pill `in:contacts`.
    await searchInput.fill('');
    await searchInput.pressSequentially('in:contacts');
    await searchInput.press('Space');
    await expect(scopeChip).toHaveText('in:contacts');
    await expect(searchInput).toHaveValue('');
    await expect(dropdown.getByTestId('header-search-scope-contacts')).toHaveAttribute('aria-pressed', 'true');
    await searchInput.fill('Beacon');
    await expect(dropdown.getByRole('group', { name: 'Contacts', exact: true }).getByRole('option', { name: /Beacon Coordinator/ })).toBeVisible();
    await expect(dropdown.getByRole('group', { name: /^(Drive|Notes|Calendar|Mail|Tasks)$/ })).toHaveCount(0);

    // 3. Picking `in:calendar` from the dropdown converts to the same lowercase pill `in:calendar`.
    await scopeChip.click();
    await searchInput.fill('in:cal');
    await filtersGroup.locator('[data-operator="in:calendar"]').click();
    await expect(scopeChip).toHaveText('in:calendar');
    await expect(searchInput).toHaveValue('');

    // 4. `in:email` alias + Space converts to `in:mail`, and typing `in:` inside Mail shows folders + connected accounts.
    await scopeChip.click();
    await searchInput.pressSequentially('in:email');
    await searchInput.press('Space');
    await expect(scopeChip).toHaveText('in:mail');
    await expect(searchInput).toHaveAttribute('placeholder', 'Search Mail…');
    await expect(searchInput).toHaveValue('');
    await searchInput.fill('in:');
    await expect(filtersGroup.locator('[data-operator="in:inbox"]')).toBeVisible();
    await expect(filtersGroup.locator('[data-operator="in:personal"]')).toBeVisible();
    await expect(filtersGroup.locator('[data-operator=\'in:"work mail"\']')).toBeVisible();
    await expect(filtersGroup.locator('[data-operator="in:calendar"]')).toHaveCount(0);

    // 5. Multiple recognized filters convert to inline lowercase pills on Space, wrap vertically when crowded,
    //    and remove one by one on single Backspace presses.
    const searchField = page.locator('.header-search-field');
    const singleLineHeight = (await searchField.boundingBox())!.height;
    await searchInput.fill('');
    for (const token of ['in:personal', 'has:attachments', 'is:unread', 'from:samira@studio.example', 'before:2026-12-31']) {
      await searchInput.pressSequentially(token);
      await searchInput.press('Space');
    }
    await expect(headerPills).toHaveText([
      'in:personal',
      'has:attachments',
      'is:unread',
      'from:samira@studio.example',
      'before:2026-12-31',
    ]);
    await expect(searchInput).toHaveValue('');
    const wrappedHeight = (await searchField.boundingBox())!.height;
    expect(wrappedHeight).toBeGreaterThan(singleLineHeight);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);

    // One-press Backspace pops pills from right to left and finally pops `in:mail`.
    await searchInput.press('Backspace');
    await expect(headerPills).toHaveText(['in:personal', 'has:attachments', 'is:unread', 'from:samira@studio.example']);
    for (let i = 0; i < 4; i++) {
      await searchInput.press('Backspace');
    }
    await expect(headerPills).toHaveCount(0);
    await expect(scopeChip).toHaveText('in:mail');
    await searchInput.press('Backspace');
    await expect(scopeChip).toHaveCount(0);

    // 6. Inside `in:drive`, typing `in:` shows Drive sub-filters (`in:trash`, `in:hidden`).
    await dropdown.getByTestId('header-search-scope-drive').click();
    await expect(scopeChip).toHaveText('in:drive');
    await searchInput.fill('in:');
    await expect(filtersGroup.locator('[data-operator="in:trash"]')).toBeVisible();
    await expect(filtersGroup.locator('[data-operator="in:hidden"]')).toBeVisible();
    await expect(filtersGroup.locator('[data-operator="in:inbox"]')).toHaveCount(0);
  });

  test('supports live # autocomplete, committed #tag/-#tag pills and tag: alias, cross-app result pills, in:drive scoping, and numeric #828 plain text', async ({ page, context, origin, dataDir }) => {
    const root = join(dataDir, 'storage', 'users', 'drive-smoke');
    await writeFile(
      join(root, 'Notes', 'Project Brief.md'),
      '# Project Brief\n#project #urgent\nReference for issue #828 inside Notes.\n',
    );
    await writeFile(join(root, 'Files', 'Reports', 'Project Plan.txt'), 'Project plan in Drive.');
    await writeFile(join(root, 'Files', 'Reports', 'Old Project.txt'), 'Archived project spec in Drive.');
    await writeFile(join(root, 'Files', 'Reports', 'Issue 828.txt'), 'Tracking plain text token #828 in Drive.');
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');

    // POST /drive/rescan queues an asynchronous scan (202); wait until both Drive files are indexed before tagging.
    let planItem: { id: string; name: string } | undefined;
    let oldItem: { id: string; name: string } | undefined;
    await expect.poll(async () => {
      const driveSearchRes = await context.request.get(`${origin}/api/v1/drive/search?q=Project`);
      if (!driveSearchRes.ok()) return false;
      const driveHits = ((await driveSearchRes.json()).items ?? []) as { id: string; name: string }[];
      planItem = driveHits.find((item) => item.name === 'Project Plan.txt');
      oldItem = driveHits.find((item) => item.name === 'Old Project.txt');
      return Boolean(planItem && oldItem);
    }).toBe(true);
    expect(planItem).toBeDefined();
    expect(oldItem).toBeDefined();

    expect((await context.request.put(`${origin}/api/v1/drive/items/${planItem!.id}/tags`, {
      data: { tags: ['project', 'specs'] },
      headers: { Origin: origin },
    })).ok()).toBe(true);
    expect((await context.request.put(`${origin}/api/v1/drive/items/${oldItem!.id}/tags`, {
      data: { tags: ['project', 'archive'] },
      headers: { Origin: origin },
    })).ok()).toBe(true);

    // Create a tagged Task and an untagged Contact sharing the word "Project".
    await post(context, origin, '/tasks', {
      title: 'Project Launch',
      tags: ['project', 'tasks-only'],
    });
    const books = await context.request.get(`${origin}/api/v1/address-books`);
    const bookItems = (await books.json()).items as { id: string }[];
    const bookID = bookItems[0]?.id ?? (await post<{ id: string }>(context, origin, '/address-books', { name: 'Personal' })).id;
    await post(context, origin, `/address-books/${bookID}/contacts`, {
      first_name: 'Project',
      last_name: 'Contact',
      details: [{ kind: 'EMAIL', line: -1, label: 'Work', value: 'project@example.test' }],
    });

    // Wait for the shared tag bank to reflect Notes + Tasks + Drive tags.
    await expect.poll(async () => {
      const res = await context.request.get(`${origin}/api/v1/tags?limit=8`);
      const items = ((await res.json()).items ?? []) as { path: string }[];
      const paths = items.map((item) => item.path);
      return ['project', 'urgent', 'specs', 'archive', 'tasks-only'].every((tag) => paths.includes(tag));
    }).toBe(true);

    await page.goto('/drive');
    await expect(page.getByRole('heading', { level: 1, name: 'Drive', exact: true })).toBeVisible();

    const searchInput = page.getByTestId('header-search-input');
    const dropdown = page.getByTestId('header-search-dropdown');
    const scopeChip = page.getByTestId('header-search-scope');
    const headerPills = page.getByTestId('header-search-filter');
    const filtersGroup = dropdown.getByRole('group', { name: 'Filters', exact: true });

    // 1. Live `#` autocomplete pulls tags from Notes, Tasks, and Drive, and picking `#project` commits a `.tag-pill` filter pill.
    await page.keyboard.press('ControlOrMeta+k');
    await expect(dropdown).toBeVisible();
    await searchInput.fill('#');
    await expect(filtersGroup.locator('[data-operator="#project"]')).toBeVisible();
    await expect(filtersGroup.locator('[data-operator="#urgent"]')).toBeVisible();
    await expect(filtersGroup.locator('[data-operator="#specs"]')).toBeVisible();
    await expect(filtersGroup.locator('[data-operator="#tasks-only"]')).toBeVisible();

    await searchInput.fill('#pro');
    const projectSuggestion = filtersGroup.locator('[data-operator="#project"]');
    await expect(projectSuggestion).toBeVisible();
    await projectSuggestion.click();

    await expect(headerPills).toHaveText(['#project']);
    await expect(headerPills.first()).toHaveClass(/\btag-pill\b/);
    await expect(searchInput).toHaveValue('');

    // 2. Unscoped `#project` returns Notes, Tasks, and Drive hits with `.tag-pill` badges (skipping Mail/Calendar/Contacts).
    const notesOption = dropdown.getByRole('group', { name: 'Notes', exact: true }).getByRole('option', { name: /Project Brief/ });
    const drivePlanOption = dropdown.getByRole('group', { name: 'Drive', exact: true }).getByRole('option', { name: /Project Plan\.txt/ });
    const driveOldOption = dropdown.getByRole('group', { name: 'Drive', exact: true }).getByRole('option', { name: /Old Project\.txt/ });
    const taskOption = dropdown.getByRole('group', { name: 'Tasks', exact: true }).getByRole('option', { name: /Project Launch/ });
    await expect(notesOption).toBeVisible();
    await expect(drivePlanOption).toBeVisible();
    await expect(driveOldOption).toBeVisible();
    await expect(taskOption).toBeVisible();
    await expect(notesOption.locator('.tag-pill', { hasText: '#project' })).toBeVisible();
    await expect(notesOption.locator('.tag-pill', { hasText: '#urgent' })).toBeVisible();
    await expect(drivePlanOption.locator('.tag-pill', { hasText: '#project' })).toBeVisible();
    await expect(drivePlanOption.locator('.tag-pill', { hasText: '#specs' })).toBeVisible();
    await expect(taskOption.locator('.tag-pill', { hasText: '#project' })).toBeVisible();
    await expect(taskOption.locator('.tag-pill', { hasText: '#tasks-only' })).toBeVisible();
    await expect(dropdown.getByRole('group', { name: /^(Mail|Contacts|Calendar)$/ })).toHaveCount(0);

    // 3. Committed `-#tag` exclusion pill and `tag:` alias commit as `.tag-pill` pills and pop right-to-left on Backspace.
    await searchInput.pressSequentially('-#archive');
    await searchInput.press('Space');
    await expect(headerPills).toHaveText(['#project', '-#archive']);
    await expect(headerPills.nth(1)).toHaveClass(/\btag-pill\b/);
    await expect(drivePlanOption).toBeVisible();
    await expect(driveOldOption).toHaveCount(0);

    await searchInput.pressSequentially('tag:specs');
    await searchInput.press('Space');
    await expect(headerPills).toHaveText(['#project', '-#archive', '#specs']);
    await expect(headerPills.nth(2)).toHaveClass(/\btag-pill\b/);

    await searchInput.press('Backspace');
    await expect(headerPills).toHaveText(['#project', '-#archive']);
    await searchInput.press('Backspace');
    await expect(headerPills).toHaveText(['#project']);
    await searchInput.press('Backspace');
    await expect(headerPills).toHaveCount(0);

    // 4. `in:drive` starter suggestions include `tag:`, and `in:drive #project` scopes strictly to Drive.
    await searchInput.pressSequentially('in:drive');
    await searchInput.press('Space');
    await expect(scopeChip).toHaveText('in:drive');
    await expect(filtersGroup.locator('[data-operator="tag:"]')).toBeVisible();

    await searchInput.pressSequentially('#project');
    await searchInput.press('Space');
    await expect(headerPills).toHaveText(['#project']);
    await expect(drivePlanOption).toBeVisible();
    await expect(driveOldOption).toBeVisible();
    await expect(dropdown.getByRole('group', { name: /^(Notes|Tasks|Mail|Contacts|Calendar)$/ })).toHaveCount(0);

    // 5. Notes per-App search results also render compact `.tag-pill` badges (TP-4).
    await page.goto('/notes?q=%23project');
    await expect(headerPills).toHaveText(['#project']);
    const notesHit = page.locator('#notes-search-hits .notes-search-hit').filter({ hasText: 'Project Brief' });
    await expect(notesHit).toBeVisible();
    await expect(notesHit.locator('.tag-pill', { hasText: '#project' })).toBeVisible();
    await expect(notesHit.locator('.tag-pill', { hasText: '#urgent' })).toBeVisible();

    // 6. Numeric `#828`, invalid `#foo!`, and quoted `"#project"` stay plain text (never commit into filter pills).
    await page.keyboard.press('ControlOrMeta+k');
    await searchInput.fill('');
    await searchInput.pressSequentially('#828');
    await searchInput.press('Space');
    await expect(headerPills).toHaveCount(0);
    await expect(searchInput).toHaveValue('#828 ');
    await expect(dropdown.getByRole('group', { name: 'Notes', exact: true }).getByRole('option', { name: /Project Brief/ })).toBeVisible();
    await expect(dropdown.getByRole('group', { name: 'Drive', exact: true }).getByRole('option', { name: /Issue 828\.txt/ })).toBeVisible();

    await searchInput.fill('');
    await searchInput.pressSequentially('#foo!');
    await searchInput.press('Space');
    await searchInput.pressSequentially('"#project"');
    await searchInput.press('Space');
    await expect(headerPills).toHaveCount(0);
  });
});

test.describe('Unified Workspace Header search on phone', () => {
  test.use({ driveSeed: admin, viewport: { width: 390, height: 844 }, hasTouch: true });

  test('collapses to a Search icon button that opens a full-width search bar with zero overflow', async ({ page, context, origin, dataDir }) => {
    await seedCrossPillarBeacon(context, origin, dataDir);
    await page.goto('/drive');
    await expect(page.getByRole('heading', { name: 'All files', exact: true })).toBeVisible();

    const trigger = page.getByTestId('header-search-trigger');
    const searchInput = page.getByTestId('header-search-input');
    const dropdown = page.getByTestId('header-search-dropdown');

    await expect(trigger).toBeVisible();
    await expect(searchInput).toBeHidden();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);

    // Tapping Search opens the full-width search bar cleanly with zero horizontal overflow.
    await trigger.tap();
    await expect(searchInput).toBeVisible();
    await expect(searchInput).toBeFocused();
    await expect(dropdown).toBeVisible();
    const barBox = (await page.getByTestId('header-search').boundingBox())!;
    expect(barBox.x).toBe(0);
    expect(barBox.width).toBe(390);
    const popupBox = (await dropdown.boundingBox())!;
    expect(popupBox.x).toBeGreaterThanOrEqual(0);
    expect(popupBox.x + popupBox.width).toBeLessThanOrEqual(390);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);

    // Two-step Escape clears first, then closes the full-width bar.
    await searchInput.fill('beacon');
    await expect(dropdown.getByRole('option', { name: /Beacon Guide/ })).toBeVisible();
    await searchInput.press('Escape');
    await expect(searchInput).toHaveValue('');
    await expect(searchInput).toBeFocused();
    await searchInput.press('Escape');
    await expect(dropdown).toHaveCount(0);
    await expect(searchInput).toBeHidden();
    await expect(trigger).toBeVisible();

    // Selecting a cross-Pillar result navigates and Back returns to Drive.
    await trigger.tap();
    await searchInput.fill('beacon');
    await dropdown.getByRole('group', { name: 'Notes', exact: true }).getByRole('option', { name: /Beacon Guide/ }).click();
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Beacon Guide.md');
    await page.goBack();
    await expect(page).toHaveURL(origin + '/drive');

    // Close button dismisses the full-width search bar.
    await trigger.tap();
    await expect(searchInput).toBeVisible();
    await searchInput.pressSequentially('#mobile-tag');
    await searchInput.press('Space');
    await expect(page.getByTestId('header-search-filter')).toHaveText(['#mobile-tag']);
    await expect(page.getByTestId('header-search-filter').first()).toHaveClass(/\btag-pill\b/);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
    await page.getByTestId('header-search-close').tap();
    await expect(searchInput).toBeHidden();
    await expect(trigger).toBeVisible();
  });
});
