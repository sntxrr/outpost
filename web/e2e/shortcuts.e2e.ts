import type { Locator, Page } from '@playwright/test';
import { admin, connectLocalBridgeMailAccount, expect, newTestContext, openUserMenu, post, test } from './instance';

test.use({ preSeedAdmin: true });

/** One shortcut row in User Settings, found by its group and action. */
function shortcutRow(page: Page, group: string, label: string) {
  return page.getByTestId('shortcut-settings').getByRole('table', { name: group, exact: true }).getByRole('row')
    .filter({ has: page.getByRole('rowheader', { name: new RegExp(`^${label}(\\s|$)`) }) });
}

/** The button that shows a row's keys and records new ones. */
function keysButton(page: Page, group: string, label: string) {
  return shortcutRow(page, group, label).getByRole('button').first();
}

/** The row's inline error, which says why a recorded shortcut was not saved. */
function rowError(page: Page, group: string, label: string) {
  return shortcutRow(page, group, label).getByRole('alert');
}

/**
 * Makes the browser say which computer it runs on, so key names read the same
 * wherever the test runs: Ctrl, Alt and Shift on Linux, ⌘, ⌥ and ⇧ on a Mac.
 */
async function runOn(page: Page, platform: 'Linux x86_64' | 'MacIntel') {
  await page.addInitScript((value) => {
    Object.defineProperty(Navigator.prototype, 'platform', { get: () => value });
  }, platform);
}

/**
 * Sends a key press the way a Mac reports it. Playwright's own keyboard types
 * the US letter, never what Option makes of it (Î for Option+Shift+D).
 * Resolves to true when a shortcut took the key.
 */
function macKeyPress(target: Locator, key: { key: string; code: string; altKey?: boolean; shiftKey?: boolean }) {
  return target.evaluate((element, init) => !element.dispatchEvent(
    new KeyboardEvent('keydown', { bubbles: true, cancelable: true, composed: true, ...init }),
  ), key);
}

test.describe('keyboard shortcuts', () => {
  test.use({ driveSeed: admin });

  test('on a phone, says recording a shortcut needs a keyboard', async ({ page, context, origin }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await page.goto('/settings/shortcuts');
    const settings = page.getByTestId('shortcut-settings');
    await expect(settings.getByTestId('shortcut-keyboard-note')).toHaveText(/^Changing a shortcut needs a keyboard\./);
    await expect(keysButton(page, 'Calendar', 'Today')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  });

  test('records a shortcut with one click, warns about conflicts within an app, and fires it only in that app', async ({ page, context, origin }) => {
    await runOn(page, 'Linux x86_64');
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/calendars', { name: 'Personal' });

    await page.goto('/settings/shortcuts');
    const settings = page.getByTestId('shortcut-settings');
    await expect(settings).toBeVisible();
    await expect(settings).not.toContainText(/pillar/i);
    await expect(settings.getByRole('button', { name: /save/i })).toHaveCount(0);
    await expect(settings.getByRole('button', { name: 'Reset all' })).toHaveCount(0);

    // One combined General section plus six individual per-app sections.
    const sections = settings.locator('section.shortcut-group');
    await expect(sections).toHaveCount(7);
    await expect(sections.locator('.shortcut-group-title')).toHaveText([
      'General', 'Mail', 'Calendar', 'Contacts', 'Tasks', 'Drive', 'Notes',
    ]);
    const generalSection = settings.getByRole('region', { name: 'General', exact: true });
    await expect(generalSection.getByRole('table')).toHaveCount(3);
    await expect(generalSection.locator('table > caption')).toHaveText(['Everywhere', 'Layout', 'Go to']);
    for (const app of ['Mail', 'Calendar', 'Contacts', 'Tasks', 'Drive', 'Notes']) {
      const appSection = settings.getByRole('region', { name: app, exact: true });
      await expect(appSection.locator('.shortcut-group-header > svg')).toHaveCount(1);
      await expect(appSection.getByRole('table', { name: app, exact: true })).toHaveCount(1);
      await expect(appSection.locator('table > caption')).toHaveClass(/\bsr-only\b/);
    }

    const driveDetails = keysButton(page, 'Drive', 'Toggle Details');
    const driveTrash = keysButton(page, 'Drive', 'Move to Trash');
    const notesTrash = keysButton(page, 'Notes', 'Move to Trash');
    const calendarNewEvent = keysButton(page, 'Calendar', 'New event');
    const calendarToday = keysButton(page, 'Calendar', 'Today');
    const shellSidebar = keysButton(page, 'Layout', 'Toggle App Drawer');
    const shellWorkbench = keysButton(page, 'Layout', 'Toggle Workbench');
    await expect(driveDetails).toHaveAccessibleName(/, now I$/);
    await expect(driveTrash).toHaveAccessibleName(/, now Delete$/);
    await expect(notesTrash).toHaveAccessibleName(/, now Delete$/);
    await expect(settings.getByTestId('shortcut-drive.trash')).toBeVisible();
    await expect(settings.getByTestId('shortcut-notes.trash')).toBeVisible();
    await expect(calendarNewEvent).toHaveAccessibleName(/, now N$/);
    await expect(shellSidebar).toHaveAccessibleName(/, now Ctrl \[$/);
    await expect(shellWorkbench).toHaveAccessibleName(/, now Ctrl \]$/);
    await expect(keysButton(page, 'Go to', 'Go to Mail')).toHaveAccessibleName(/, now Alt Shift M$/);
    const goToNotes = keysButton(page, 'Go to', 'Go to Notes');
    await expect(goToNotes).toHaveAccessibleName(/, now Alt Shift N$/);
    await expect(keysButton(page, 'Go to', 'Go to User Settings')).toHaveAccessibleName(/, now Alt Shift S$/);
    await expect(keysButton(page, 'Go to', 'Go to Admin')).toHaveAccessibleName(/, now Alt Shift A$/);

    // Live filtering hides empty sections and tables.
    const filterInput = settings.getByRole('searchbox', { name: 'Filter shortcuts' });
    await filterInput.fill('details');
    await expect(sections).toHaveCount(1);
    await expect(sections.locator('.shortcut-group-title')).toHaveText(['Drive']);
    await expect(settings.getByRole('table')).toHaveCount(1);
    await expect(driveDetails).toBeVisible();

    await filterInput.fill('layout');
    await expect(sections).toHaveCount(1);
    await expect(sections.locator('.shortcut-group-title')).toHaveText(['General']);
    await expect(generalSection.getByRole('table')).toHaveCount(1);
    await expect(generalSection.getByRole('table', { name: 'Layout', exact: true })).toBeVisible();

    await filterInput.fill('zzznomatch');
    await expect(sections).toHaveCount(0);
    await expect(settings.getByRole('table')).toHaveCount(0);
    await expect(settings.getByRole('status')).toHaveText('No shortcuts match “zzznomatch”.');

    await filterInput.fill('');
    await expect(sections).toHaveCount(7);
    await expect(settings.getByRole('table')).toHaveCount(9);

    // Esc cancels recording and keeps the old keys.
    await calendarToday.click();
    await expect(calendarToday).toHaveAccessibleName(/^Recording a shortcut for Today/);
    await expect(calendarToday).toHaveText('Press keys · Esc to cancel');
    await expect(settings.getByTestId('shortcut-keyboard-note')).toBeHidden();
    await page.keyboard.press('Escape');
    await expect(calendarToday).toHaveAccessibleName(/, now T$/);
    await expect(calendarToday).toBeFocused();

    // Tab is never captured: it moves focus on and stops recording.
    await calendarToday.click();
    await page.keyboard.press('Tab');
    await expect(calendarToday).not.toBeFocused();
    await expect(calendarToday).toHaveAccessibleName(/, now T$/);

    // A conflict in the same app is refused, with the reason on the row.
    await calendarToday.click();
    await page.keyboard.press('n');
    await page.keyboard.press('Enter');
    await expect(rowError(page, 'Calendar', 'Today')).toHaveText(/Conflicts with “New event”/);
    await expect(calendarToday).toHaveAccessibleName(/, now T$/);

    // Shortcuts that work everywhere still conflict with an app's shortcuts.
    await shellSidebar.click();
    await page.keyboard.press('n');
    await page.keyboard.press('Enter');
    await expect(rowError(page, 'Layout', 'Toggle App Drawer')).toHaveText(/Conflicts with “New event”/);

    await driveDetails.click();
    await page.keyboard.press('/');
    await page.keyboard.press('Enter');
    await expect(rowError(page, 'Drive', 'Toggle Details')).toHaveText(/Conflicts with “Focus filter”/);

    // A Go to shortcut is taken in every app, and a key with Alt saves or fails at once.
    await driveDetails.click();
    await page.keyboard.press('Alt+Shift+KeyD');
    await expect(rowError(page, 'Drive', 'Toggle Details')).toHaveText('Alt Shift D: Conflicts with “Go to Drive”.');
    await expect(driveDetails).toHaveAccessibleName(/, now I$/);

    // Two apps can share a key. A single key saves on its own after a moment.
    await driveDetails.click();
    await page.keyboard.press('n');
    await expect(driveDetails).toHaveAccessibleName(/, now N$/);
    await expect(rowError(page, 'Drive', 'Toggle Details')).toHaveCount(0);
    await expect(page.getByTestId('toast').filter({ hasText: 'Toggle Details: N' })).toBeVisible();

    // A two-key sequence records both keys, and its first key is then taken.
    await goToNotes.click();
    await page.keyboard.press('g');
    await page.keyboard.press('o');
    await expect(goToNotes).toHaveAccessibleName(/, now G then O$/);
    await driveDetails.click();
    await page.keyboard.press('g');
    await page.keyboard.press('Enter');
    await expect(rowError(page, 'Drive', 'Toggle Details')).toHaveText('G: Conflicts with “Go to Notes”.');

    // Another Go to shortcut moves to new keys with Alt and Shift, and goes back to its default.
    const goToContacts = keysButton(page, 'Go to', 'Go to Contacts');
    await goToContacts.click();
    await page.keyboard.press('Alt+Shift+KeyP');
    await expect(goToContacts).toHaveAccessibleName(/, now Alt Shift P$/);
    await settings.getByRole('button', { name: 'Reset Go to Contacts to Alt Shift K' }).click();
    await expect(goToContacts).toHaveAccessibleName(/, now Alt Shift K$/);

    // A key with Ctrl saves at once, and each changed row can go back to its default.
    await calendarToday.click();
    await page.keyboard.press('Control+Shift+Y');
    await expect(calendarToday).toHaveAccessibleName(/, now Ctrl Shift Y$/);
    await settings.getByRole('button', { name: 'Reset Today to T' }).click();
    await expect(calendarToday).toHaveAccessibleName(/, now T$/);
    await expect(calendarToday).toBeFocused();
    await expect(settings.getByRole('button', { name: 'Reset Today to T' })).toHaveCount(0);

    await page.reload();
    await expect(driveDetails).toHaveAccessibleName(/, now N$/);
    await expect(goToNotes).toHaveAccessibleName(/, now G then O$/);

    // In Drive, pressing `n` triggers Drive's Toggle Details (not Calendar's New event),
    // existing Drive shortcuts keep working, and the Go to shortcuts work from Drive.
    await page.goto('/drive');
    await page.getByRole('table', { name: 'All files list' }).getByRole('link', { name: 'Files', exact: true }).click();
    await page.getByRole('table', { name: 'Files list' }).getByRole('link', { name: 'Reports', exact: true }).click();
    const reports = page.getByRole('table', { name: 'Reports list' });
    await expect(reports.getByRole('cell', { name: 'Budget [draft].txt', exact: true })).toBeVisible();
    await reports.getByRole('row').filter({ has: page.getByRole('link', { name: 'Budget [draft].txt', exact: true }) }).getByRole('cell').nth(1).click();

    const details = page.getByRole('complementary', { name: 'Details', exact: true });
    await expect(details).toHaveCount(0);
    await page.keyboard.press('n');
    await expect(details.getByRole('heading', { name: 'Details' })).toBeVisible();
    await expect(details.getByText('All files › Files › Reports', { exact: true })).toBeVisible();
    await expect(page.getByRole('dialog', { name: 'New event' })).toHaveCount(0);
    await page.keyboard.press('n');
    await expect(details).toHaveCount(0);

    await expect(reports.getByRole('cell', { name: '.hidden.txt', exact: true })).toHaveCount(0);
    await page.keyboard.press('ControlOrMeta+.');
    await expect(reports.getByRole('cell', { name: '.hidden.txt', exact: true })).toBeVisible();

    // The recorded sequence works at once.
    await page.keyboard.press('g');
    await page.keyboard.press('o');
    await expect(page).toHaveURL(/\/notes/);

    await page.keyboard.press('Alt+Shift+KeyC');
    await expect(page).toHaveURL(/\/calendar/);

    // In Calendar, pressing `n` opens New event and existing view shortcuts keep working.
    await expect(page.getByRole('button', { name: 'Today', exact: true })).toBeVisible();
    await expect(page.getByRole('checkbox', { name: 'Show Personal', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'New event', exact: true })).toBeEnabled();
    await page.keyboard.press('n');
    const newEventDialog = page.getByRole('dialog', { name: 'New event' });
    await expect(newEventDialog).toBeVisible();
    await newEventDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(newEventDialog).toHaveCount(0);

    await page.keyboard.press('a');
    await expect(page).toHaveURL(/view=agenda/);
    await page.keyboard.press('d');
    await expect(page).toHaveURL(/view=day/);

    // In Mail, Calendar and Drive shortcuts (`n`, `a`) do not fire,
    // while Global and Navigation shortcuts keep working.
    await page.keyboard.press('Alt+Shift+KeyM');
    await expect(page).toHaveURL(/\/mail$/);
    await page.keyboard.press('n');
    await page.keyboard.press('a');
    await expect(page).toHaveURL(/\/mail$/);
    await expect(page.getByRole('dialog', { name: 'New event' })).toHaveCount(0);
    await expect(details).toHaveCount(0);

    await page.keyboard.press('?');
    const guide = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
    await expect(guide).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(guide).toHaveCount(0);

    // The old G sequences are gone: G then D does nothing, Alt+Shift+D opens Drive.
    await page.keyboard.press('g');
    await page.keyboard.press('d');
    await page.keyboard.press('Alt+Shift+KeyK');
    await expect(page).toHaveURL(/\/contacts$/);
    await page.keyboard.press('Alt+Shift+KeyT');
    await expect(page).toHaveURL(/\/tasks$/);
    await page.keyboard.press('Alt+Shift+KeyD');
    await expect(page).toHaveURL(/\/drive$/);
    await page.keyboard.press('Alt+Shift+KeyO');
    await expect(page).toHaveURL(/\/tasks$/);
    await page.keyboard.press('Alt+Shift+KeyS');
    await expect(page).toHaveURL(/\/settings$/);

    // Reset all puts every shortcut back.
    await page.goto('/settings/shortcuts');
    await settings.getByRole('button', { name: 'Reset all' }).click();
    await page.getByTestId('confirm-dialog').getByRole('button', { name: 'Reset all' }).click();
    await expect(driveDetails).toHaveAccessibleName(/, now I$/);
    await expect(goToNotes).toHaveAccessibleName(/, now Alt Shift N$/);
    await expect(settings.getByRole('button', { name: 'Reset all' })).toHaveCount(0);
  });

  test('on a Mac, Option+Shift and a letter opens a Pillar although it types an accented character', async ({ page, context, origin }) => {
    await runOn(page, 'MacIntel');
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await page.goto('/settings/shortcuts');
    const settings = page.getByTestId('shortcut-settings');
    const goToDrive = keysButton(page, 'Go to', 'Go to Drive');
    const goToNotes = keysButton(page, 'Go to', 'Go to Notes');
    const goToContacts = keysButton(page, 'Go to', 'Go to Contacts');
    await expect(goToDrive).toHaveAccessibleName(/, now ⌥ ⇧ D$/);
    await expect(goToDrive.locator('kbd')).toHaveText(['⌥', '⇧', 'D']);

    // In a text field an unbound Option+Shift key (Option+Shift+E -> ´) is not taken by shortcuts.
    const filter = settings.getByRole('searchbox', { name: 'Filter shortcuts' });
    await filter.focus();
    expect(await macKeyPress(filter, { key: '´', code: 'KeyE', altKey: true, shiftKey: true })).toBe(false);
    await filter.blur();

    // Recording Option+Shift+D saves the key itself, so it is seen to be Drive's.
    await goToContacts.click();
    expect(await macKeyPress(goToContacts, { key: 'Î', code: 'KeyD', altKey: true, shiftKey: true })).toBe(true);
    await expect(rowError(page, 'Go to', 'Go to Contacts')).toHaveText('⌥ ⇧ D: Conflicts with “Go to Drive”.');
    await expect(goToContacts).toHaveAccessibleName(/, now ⌥ ⇧ K$/);

    // Option+N starts an accent on a Mac (a "dead" key). It records as ⌥ N.
    await goToNotes.click();
    expect(await macKeyPress(goToNotes, { key: 'Dead', code: 'KeyN', altKey: true })).toBe(true);
    await expect(goToNotes).toHaveAccessibleName(/, now ⌥ N$/);
    await expect(page.getByTestId('toast').filter({ hasText: 'Go to Notes: ⌥ N' })).toBeVisible();

    // Option+Shift+M opens Mail even while focused in a text field.
    await filter.focus();
    expect(await macKeyPress(filter, { key: 'Â', code: 'KeyM', altKey: true, shiftKey: true })).toBe(true);
    await expect(page).toHaveURL(/\/mail$/);

    // Outside a text field the same keys open the Pillars.
    const body = page.locator('body');
    expect(await macKeyPress(body, { key: 'Dead', code: 'KeyN', altKey: true })).toBe(true);
    await expect(page).toHaveURL(/\/notes$/);
    expect(await macKeyPress(body, { key: 'Î', code: 'KeyD', altKey: true, shiftKey: true })).toBe(true);
    await expect(page).toHaveURL(/\/drive$/);
    expect(await macKeyPress(body, { key: 'Â', code: 'KeyM', altKey: true, shiftKey: true })).toBe(true);
    await expect(page).toHaveURL(/\/mail$/);
    expect(await macKeyPress(body, { key: 'Ç', code: 'KeyC', altKey: true, shiftKey: true })).toBe(true);
    await expect(page).toHaveURL(/\/calendar$/);
    await expect(page.getByRole('button', { name: 'Today', exact: true })).toBeVisible();
    expect(await macKeyPress(body, { key: '\uf8ff', code: 'KeyK', altKey: true, shiftKey: true })).toBe(true);
    await expect(page).toHaveURL(/\/contacts$/);
    expect(await macKeyPress(body, { key: 'Í', code: 'KeyS', altKey: true, shiftKey: true })).toBe(true);
    await expect(page).toHaveURL(/\/settings$/);
  });

  test('Alt+Shift+M opens Mail; Alt+Shift+<key>, Ctrl+[, and Ctrl+] work inside Notes editor, text inputs, and <select> dropdowns while typing [ and ] in Notes works normally', async ({ page, context, origin }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/notes', { name: 'ShortcutNote.md', content: '# ShortcutNote\n\nBody ' });

    await page.goto('/notes');
    const list = page.getByRole('navigation', { name: 'Notes list' });
    await list.getByRole('link', { name: /ShortcutNote/ }).click();
    const editor = page.locator('.cm-content[aria-label="Note editor"]');
    await expect(editor).toBeVisible();

    // Place caret at the end of the body line and type bare `[` and `]` normally.
    await editor.click();
    await page.keyboard.press('End');
    await page.keyboard.type('[]');
    await expect(editor).toContainText('Body []');

    // Ctrl+[ toggles the Notes App Drawer while focus stays inside CodeMirror.
    const sidebar = page.getByTestId('pillar-sidebar');
    await expect(sidebar).toBeVisible();
    await page.keyboard.press('Control+BracketLeft');
    await expect(sidebar).toBeHidden();
    await page.keyboard.press('Control+BracketLeft');
    await expect(sidebar).toBeVisible();

    // Ctrl+] toggles Workbench from inside CodeMirror.
    const workbench = page.getByTestId('workbench-drawer');
    await expect(workbench).toHaveCount(0);
    await editor.click();
    await page.keyboard.press('Control+BracketRight');
    await expect(workbench).toBeVisible();
    await editor.click();
    await page.keyboard.press('Control+BracketRight');
    await expect(workbench).toHaveCount(0);

    // Alt+Shift+M switches to Mail directly from inside the Notes editor (and Alt+Shift+E does not).
    await editor.click();
    await page.keyboard.press('Alt+Shift+KeyE');
    await expect(page).toHaveURL(/\/notes/);
    await page.keyboard.press('Alt+Shift+KeyM');
    await expect(page).toHaveURL(/\/mail$/);

    // Inside a text input (header search), Ctrl+[, Ctrl+], and Alt+Shift+<key> all fire.
    await page.goto('/contacts');
    const searchInput = page.getByTestId('header-search-input');
    const contactsSidebar = page.getByTestId('pillar-sidebar');
    await expect(contactsSidebar).toBeVisible();
    await searchInput.click();
    await page.keyboard.press('Control+BracketLeft');
    await expect(contactsSidebar).toBeHidden();
    await page.keyboard.press('Control+BracketLeft');
    await expect(contactsSidebar).toBeVisible();
    await page.keyboard.press('Control+BracketRight');
    await expect(workbench).toBeVisible();
    await page.keyboard.press('Control+BracketRight');
    await expect(workbench).toHaveCount(0);
    await searchInput.click();
    await page.keyboard.press('Alt+Shift+KeyM');
    await expect(page).toHaveURL(/\/mail$/);

    // Inside a `<select>` dropdown, Ctrl+[, Ctrl+], and Alt+Shift+<key> pass through without blocking.
    await page.goto('/contacts');
    const sortSelect = page.getByRole('combobox', { name: 'Sort contacts' });
    await expect(sortSelect).toBeVisible();
    await sortSelect.focus();
    await expect(sortSelect).toBeFocused();
    await page.keyboard.press('Control+BracketLeft');
    await expect(contactsSidebar).toBeHidden();
    await page.keyboard.press('Control+BracketLeft');
    await expect(contactsSidebar).toBeVisible();
    await sortSelect.focus();
    await page.keyboard.press('Control+BracketRight');
    await expect(workbench).toBeVisible();
    await page.keyboard.press('Control+BracketRight');
    await expect(workbench).toHaveCount(0);
    await sortSelect.focus();
    await page.keyboard.press('Alt+Shift+KeyM');
    await expect(page).toHaveURL(/\/mail$/);

    // User-rebound plain-letter chord (`g m` for Go to Mail) never hijacks typing in inputs,
    // while still working outside text inputs.
    await page.goto('/settings/shortcuts');
    const goToMail = keysButton(page, 'Go to', 'Go to Mail');
    await goToMail.click();
    await page.keyboard.press('g');
    await page.keyboard.press('m');
    await expect(goToMail).toHaveAccessibleName(/, now G then M$/);

    const filter = page.getByTestId('shortcut-settings').getByRole('searchbox', { name: 'Filter shortcuts' });
    await filter.focus();
    await page.keyboard.type('gm');
    await expect(filter).toHaveValue('gm');
    await expect(page).toHaveURL(/\/settings\/shortcuts$/);

    await filter.blur();
    await page.keyboard.press('g');
    await page.keyboard.press('m');
    await expect(page).toHaveURL(/\/mail$/);
  });
});

test.describe('contextual ? shortcuts card', () => {
  test('no rail ? button; User menu and ? open the top-right contextual card with live safe shortcuts and blocked # / e mutations', async ({ page, context, origin, fakeMail }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await post(context, origin, '/auth/setup', admin);
    await fakeMail.deliverMessage({
      from: 'Samira Chen <samira@studio.example>',
      to: ['alice@example.test'],
      subject: 'Shortcut safety check',
      body: 'This message should stay in Inbox when e or # is pressed with ? open.',
    });
    await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

    await page.goto('/mail');
    const listPane = page.getByTestId('mail-list-pane');
    const reading = page.getByTestId('mail-reading-pane');
    await listPane.getByRole('button', { name: /Shortcut safety check/ }).click();
    await expect(reading.getByRole('heading', { name: 'Shortcut safety check', exact: true })).toBeVisible();

    // The ? trigger is gone from the Navigation Rail.
    await expect(page.getByTestId('rail-shortcuts')).toHaveCount(0);

    // Opening from the User menu anchors the non-modal card top-right under the User menu.
    const menu = await openUserMenu(page);
    await menu.getByRole('menuitem', { name: /Keyboard shortcuts/ }).click();
    const card = page.getByTestId('shortcut-guide');
    await expect(card).toBeVisible();
    await expect(card).toBeFocused();
    await expect(card).toHaveAttribute('role', 'dialog');
    await expect(card).toHaveAttribute('aria-modal', 'false');
    await expect(page.locator('.dialog-backdrop')).toHaveCount(0);

    const headerBox = (await page.getByTestId('workspace-header').boundingBox())!;
    const userMenuBox = (await page.getByTestId('profile-menu').boundingBox())!;
    const cardBox = (await card.boundingBox())!;
    expect(cardBox.y).toBeGreaterThanOrEqual(headerBox.y + headerBox.height);
    expect(cardBox.y).toBeLessThanOrEqual(headerBox.y + headerBox.height + 16);
    expect(1440 - (cardBox.x + cardBox.width)).toBeLessThanOrEqual(16);
    expect(cardBox.x + cardBox.width).toBeGreaterThanOrEqual(userMenuBox.x);

    await expect(card.getByRole('heading', { level: 3 })).toHaveText(['Mail', 'Global', 'Navigation']);
    await expect(card.getByText('Archive', { exact: true })).toBeVisible();
    await expect(card.getByText('Move to Trash', { exact: true })).toBeVisible();
    // ? card stays focused on the primary `#` binding without cluttering chips with fallback keys.
    const mailTrashRow = card.locator('.shortcut-card-row', { hasText: 'Move to Trash' });
    await expect(mailTrashRow.locator('kbd')).toHaveText(['#']);
    await expect(card.getByText('Day view', { exact: true })).toHaveCount(0);
    await expect(card.getByText('Toggle Details', { exact: true })).toHaveCount(0);

    // Destructive single-key actions (e, #, Delete, and Backspace) do not fire while the card is open.
    await page.keyboard.press('e');
    await page.keyboard.press('#');
    await page.keyboard.press('Delete');
    await page.keyboard.press('Backspace');
    await expect(card).toBeVisible();
    await expect(listPane.getByRole('button', { name: /Shortcut safety check/ })).toBeVisible();
    await expect(reading.getByRole('heading', { name: 'Shortcut safety check', exact: true })).toBeVisible();

    // Pressing ? dismisses the card without side effects.
    await page.keyboard.press('?');
    await expect(card).toHaveCount(0);
    await expect(listPane.getByRole('button', { name: /Shortcut safety check/ })).toBeVisible();

    // Pressing a safe navigation shortcut while the card is open runs it immediately and closes the card.
    await page.keyboard.press('?');
    await expect(card).toBeVisible();
    await page.keyboard.press('Alt+Shift+KeyC');
    await expect(page).toHaveURL(/\/calendar/);
    await expect(card).toHaveCount(0);

    // On Calendar, the card shows only Calendar + Global/Navigation; safe view switching fires and closes it.
    await expect(page.getByRole('group', { name: 'Calendar period' }).getByRole('button', { name: 'Today', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'New event', exact: true })).toBeEnabled();
    await page.keyboard.press('?');
    await expect(card).toBeVisible();
    await expect(card.getByRole('heading', { level: 3 })).toHaveText(['Calendar', 'Global', 'Navigation']);
    await expect(card.getByText('Archive', { exact: true })).toHaveCount(0);
    await page.keyboard.press('d');
    await expect(page).toHaveURL(/view=day/);
    await expect(card).toHaveCount(0);

    // Escape dismisses without side effects.
    await page.keyboard.press('?');
    await expect(card).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(card).toHaveCount(0);
    await expect(page).toHaveURL(/view=day/);

    // On Notes, the card shows Notes + Global/Navigation and links to User Settings → Keyboard shortcuts.
    await page.keyboard.press('Alt+Shift+KeyN');
    await expect(page).toHaveURL(/\/notes/);
    await page.keyboard.press('?');
    await expect(card).toBeVisible();
    await expect(card.getByRole('heading', { level: 3 })).toHaveText(['Notes', 'Global', 'Navigation']);
    await card.getByTestId('shortcut-card-settings-link').click();
    await expect(page).toHaveURL(/\/settings\/shortcuts$/);
    await expect(card).toHaveCount(0);
    await expect(page.getByTestId('shortcut-settings')).toBeVisible();

    // Outside any Pillar (User Settings), the card shows Global and Navigation only.
    await page.keyboard.press('?');
    await expect(card).toBeVisible();
    await expect(card.getByRole('heading', { level: 3 })).toHaveText(['Global', 'Navigation']);
    await page.keyboard.press('Escape');
    await expect(card).toHaveCount(0);
  });

  test('Unified Search lists Pillars in rail order and integrates cleanly with the top-right ? card', async ({ page, context, origin }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await post(context, origin, '/auth/setup', admin);

    await page.goto('/calendar');
    await expect(page.getByRole('button', { name: 'Today', exact: true })).toBeVisible();

    const searchInput = page.getByTestId('header-search-input');
    const dropdown = page.getByTestId('header-search-dropdown');
    const card = page.getByTestId('shortcut-guide');

    // Quick links in Unified Search follow the Mail, Calendar, Contacts, Tasks, Drive, Notes order.
    await page.keyboard.press('ControlOrMeta+k');
    await expect(dropdown).toBeVisible();
    const quickLinks = dropdown.getByRole('group', { name: 'Quick links', exact: true });
    await expect(quickLinks.getByRole('option')).toHaveText([
      'Mail',
      'Calendar',
      'Contacts',
      'Tasks',
      'Drive',
      'Notes',
      'User Settings',
      'Admin',
    ]);
    await expect(quickLinks.getByRole('option', { name: 'Notes', exact: true }).locator('svg').first()).toHaveClass(/lucide-notebook-pen\b/);

    // Running > Keyboard shortcuts from Unified Search closes search and opens the card top-right.
    await searchInput.fill('>shortcuts');
    await dropdown.getByRole('group', { name: 'Commands', exact: true }).getByRole('option', { name: 'Keyboard shortcuts' }).click();
    await expect(dropdown).toHaveCount(0);
    await expect(card).toBeVisible();
    await expect(card.getByRole('heading', { level: 3 })).toHaveText(['Calendar', 'Global', 'Navigation']);
    const headerBox = (await page.getByTestId('workspace-header').boundingBox())!;
    const cardBox = (await card.boundingBox())!;
    expect(cardBox.y).toBeGreaterThanOrEqual(headerBox.y + headerBox.height);
    expect(cardBox.y).toBeLessThanOrEqual(headerBox.y + headerBox.height + 16);
    expect(1440 - (cardBox.x + cardBox.width)).toBeLessThanOrEqual(16);

    // Pressing Ctrl/Cmd+K while the ? card is open closes the card and focuses Unified Search.
    await page.keyboard.press('ControlOrMeta+k');
    await expect(card).toHaveCount(0);
    await expect(dropdown).toBeVisible();
    await expect(searchInput).toBeFocused();

    // Pressing ? while a non-input control in Unified Search has focus opens the card above the dropdown.
    const mailChip = dropdown.getByTestId('header-search-scope-mail');
    await mailChip.focus();
    await expect(mailChip).toBeFocused();
    await page.keyboard.press('?');
    await expect(card).toBeVisible();
    const cardZ = await card.evaluate((el) => Number(getComputedStyle(el).zIndex));
    const searchZ = await dropdown.locator('..').evaluate((el) => Number(getComputedStyle(el).zIndex));
    expect(cardZ).toBeGreaterThan(searchZ);

    // Escape dismisses the ? card first, then closes Unified Search cleanly.
    await page.keyboard.press('Escape');
    await expect(card).toHaveCount(0);
    await searchInput.focus();
    await searchInput.press('Escape');
    await expect(dropdown).toHaveCount(0);

    // Pressing / while the ? card is open closes the card and opens pre-scoped Unified Search.
    await page.keyboard.press('?');
    await expect(card).toBeVisible();
    await page.keyboard.press('/');
    await expect(card).toHaveCount(0);
    await expect(dropdown).toBeVisible();
    await expect(searchInput).toBeFocused();
    await expect(page.getByTestId('header-search-scope')).toContainText('in:calendar');
  });

  test.describe('in Drive', () => {
    test.use({ driveSeed: admin });

    test('blocks Delete on a selected file while open and executes safe Drive shortcuts directly', async ({ page, context, origin }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });

      await page.goto('/drive');
      await page.getByRole('table', { name: 'All files list' }).getByRole('link', { name: 'Files', exact: true }).click();
      await page.getByRole('table', { name: 'Files list' }).getByRole('link', { name: 'Reports', exact: true }).click();
      const reports = page.getByRole('table', { name: 'Reports list' });
      const fileCell = reports.getByRole('cell', { name: 'Budget [draft].txt', exact: true });
      await expect(fileCell).toBeVisible();
      await reports.getByRole('row').filter({ has: page.getByRole('link', { name: 'Budget [draft].txt', exact: true }) }).getByRole('cell').nth(1).click();

      // Open the ? card and press Delete/Backspace: Move to Trash appears once with Delete, and the selected file is not trashed.
      await page.keyboard.press('?');
      const card = page.getByTestId('shortcut-guide');
      await expect(card).toBeVisible();
      await expect(card.getByRole('heading', { level: 3 })).toHaveText(['Drive', 'Global', 'Navigation']);
      await expect(card.getByText('New event', { exact: true })).toHaveCount(0);
      const driveTrashRows = card.locator('.shortcut-card-row', { hasText: 'Move to Trash' });
      await expect(driveTrashRows).toHaveCount(1);
      await expect(driveTrashRows.locator('kbd')).toHaveText(['Delete']);

      await page.keyboard.press('Delete');
      await page.keyboard.press('Backspace');
      await expect(card).toBeVisible();
      await expect(fileCell).toBeVisible();
      await expect(page.getByTestId('toast')).toHaveCount(0);

      // Pressing a safe Drive shortcut (i -> Toggle Details) executes immediately and closes the card.
      const details = page.getByRole('complementary', { name: 'Details', exact: true });
      await expect(details).toHaveCount(0);
      await page.keyboard.press('i');
      await expect(card).toHaveCount(0);
      await expect(details.getByRole('heading', { name: 'Details' })).toBeVisible();
      await page.keyboard.press('i');
      await expect(details).toHaveCount(0);

      // Fixed Drive keys work through the ? card instead of falling through to the browser,
      // and focus returns to the row when the card closes.
      const budgetLink = reports.getByRole('link', { name: 'Budget [draft].txt', exact: true });
      await budgetLink.focus();
      await expect(budgetLink).toBeFocused();
      await page.keyboard.press('?');
      await expect(card).toBeVisible();
      await expect(card).toBeFocused();

      // Escape dismisses the card and returns focus to the Drive row without clearing selection.
      await page.keyboard.press('Escape');
      await expect(card).toHaveCount(0);
      await expect(budgetLink).toBeFocused();

      // Ctrl/Cmd+A while ? is open selects all items in Drive (not page text), closes the card, and restores focus.
      await page.keyboard.press('?');
      await expect(card).toBeVisible();
      await page.keyboard.press('ControlOrMeta+a');
      await expect(card).toHaveCount(0);
      await expect(budgetLink).toBeFocused();
      await expect(page.getByRole('status').filter({ hasText: '2 selected' })).toBeVisible();
      const pageSelectedText = await page.evaluate(() => window.getSelection()?.toString() ?? '');
      expect(pageSelectedText).toBe('');

      // ArrowDown through ? moves focus and selection to the next Drive item and closes the card.
      const firstRowLink = reports.locator('[data-drive-item] .drive-item-name').first();
      await firstRowLink.focus();
      await page.keyboard.press('?');
      await expect(card).toBeVisible();
      await page.keyboard.press('ArrowDown');
      await expect(card).toHaveCount(0);
      await expect(firstRowLink).not.toBeFocused();
      await expect(reports.locator('[data-drive-item] .drive-item-name').nth(1)).toBeFocused();

      // Space through ? opens preview for the focused file and closes the card.
      await budgetLink.focus();
      await page.keyboard.press('?');
      await expect(card).toBeVisible();
      await page.keyboard.press('Space');
      await expect(card).toHaveCount(0);
      const preview = page.getByRole('dialog', { name: 'Budget [draft].txt' });
      await expect(preview).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(preview).toHaveCount(0);

      // F2 through ? starts inline rename for the single selected item and closes the card.
      await reports.getByRole('row').filter({ has: page.getByRole('link', { name: 'Budget [draft].txt', exact: true }) }).getByRole('cell').nth(1).click();
      await budgetLink.focus();
      await page.keyboard.press('?');
      await expect(card).toBeVisible();
      await page.keyboard.press('F2');
      await expect(card).toHaveCount(0);
      const renameField = reports.getByRole('textbox', { name: 'Rename Budget [draft].txt' });
      await expect(renameField).toBeVisible();
      await expect(renameField).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(renameField).toHaveCount(0);
    });

    test('customizing drive.trash replaces default fallbacks and stays blocked by the ? card', async ({ page, context, origin }) => {
      await runOn(page, 'Linux x86_64');
      await page.setViewportSize({ width: 1440, height: 900 });
      await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });

      await page.goto('/settings/shortcuts');
      const settings = page.getByTestId('shortcut-settings');
      await expect(settings).toBeVisible();

      const driveTrashBtn = keysButton(page, 'Drive', 'Move to Trash');
      await expect(driveTrashBtn).toHaveAccessibleName(/, now Delete$/);

      // Rebind drive.trash to `#`.
      await driveTrashBtn.click();
      await page.keyboard.press('#');
      await page.keyboard.press('Enter');
      await expect(driveTrashBtn).toHaveAccessibleName(/, now #$/);

      // In Drive, default Delete/Backspace no longer trash, custom `#` is blocked by ?, and `#` trashes when ? is closed.
      let trashRequests = 0;
      page.on('request', (req) => {
        if (req.method() === 'POST' && new URL(req.url()).pathname === '/api/v1/drive/trash') trashRequests++;
      });

      await page.goto('/drive');
      await page.getByRole('table', { name: 'All files list' }).getByRole('link', { name: 'Files', exact: true }).click();
      await page.getByRole('table', { name: 'Files list' }).getByRole('link', { name: 'Reports', exact: true }).click();
      const reports = page.getByRole('table', { name: 'Reports list' });
      const budgetLink = reports.getByRole('link', { name: 'Budget [draft].txt', exact: true });
      await expect(budgetLink).toBeVisible();
      await reports.getByRole('row').filter({ has: page.getByRole('link', { name: 'Budget [draft].txt', exact: true }) }).getByRole('cell').nth(1).click();
      await budgetLink.focus();

      // Confirm custom shortcut preferences loaded before testing default fallbacks.
      const card = page.getByTestId('shortcut-guide');
      await page.keyboard.press('?');
      await expect(card).toBeVisible();
      await expect(card.locator('.shortcut-card-row', { hasText: 'Move to Trash' }).locator('kbd')).toHaveText(['#']);
      await page.keyboard.press('Escape');
      await expect(card).toHaveCount(0);

      await budgetLink.focus();
      await expect(budgetLink).toBeFocused();
      await page.keyboard.press('Delete');
      await page.keyboard.press('Backspace');
      await expect(budgetLink).toBeVisible();
      await expect(page.getByTestId('toast')).toHaveCount(0);

      await page.keyboard.press('?');
      await expect(card).toBeVisible();
      await expect(card.locator('.shortcut-card-row', { hasText: 'Move to Trash' }).locator('kbd')).toHaveText(['#']);
      await page.keyboard.press('#');
      await expect(card).toBeVisible();
      await expect(budgetLink).toBeVisible();
      await expect(page.getByTestId('toast')).toHaveCount(0);
      await page.keyboard.press('Escape');
      await expect(card).toHaveCount(0);
      expect(trashRequests).toBe(0);

      await budgetLink.focus();
      await expect(budgetLink).toBeFocused();
      await page.keyboard.press('#');
      const driveToast = page.getByTestId('toast').filter({ hasText: 'Moved "Budget [draft].txt" to Trash' });
      await expect(driveToast).toBeVisible();
      await expect(budgetLink).toHaveCount(0);
      expect(trashRequests).toBe(1);
      await driveToast.getByRole('button', { name: 'Undo' }).click();
      await expect(budgetLink).toBeVisible();
    });
  });

  test('customizing notes.trash replaces default fallbacks and stays blocked by the ? card', async ({ page, context, origin }) => {
    await runOn(page, 'Linux x86_64');
    await page.setViewportSize({ width: 1440, height: 900 });
    await post(context, origin, '/auth/setup', admin);

    await page.goto('/settings/shortcuts');
    const settings = page.getByTestId('shortcut-settings');
    await expect(settings).toBeVisible();

    const notesTrashBtn = keysButton(page, 'Notes', 'Move to Trash');
    await expect(notesTrashBtn).toHaveAccessibleName(/, now Delete$/);

    // Rebind notes.trash to `#`.
    await notesTrashBtn.click();
    await page.keyboard.press('#');
    await page.keyboard.press('Enter');
    await expect(notesTrashBtn).toHaveAccessibleName(/, now #$/);

    let trashRequests = 0;
    page.on('request', (req) => {
      if (req.method() === 'POST' && new URL(req.url()).pathname === '/api/v1/drive/trash') trashRequests++;
    });

    // Wait for NotesPage itself (not the shell header's + New note button) to finish loading
    // folders and write capabilities before pressing `n`.
    await page.goto('/notes');
    const list = page.getByRole('navigation', { name: 'Notes list' });
    await expect(list).toBeVisible();
    const emptyNewNoteButton = page.getByRole('main').getByRole('button', { name: 'New note', exact: true });
    await expect(emptyNewNoteButton).toBeEnabled();
    await page.keyboard.press('n');
    const titleInput = page.getByTestId('note-title-input');
    await expect(titleInput).toBeVisible();
    await titleInput.fill('Custom Trash Note');
    await titleInput.press('Enter');
    const noteLink = list.getByRole('link', { name: /^Custom Trash Note/ });
    await expect(noteLink).toBeVisible();
    await noteLink.focus();

    // Confirm custom shortcut preferences loaded before testing default fallbacks.
    const card = page.getByTestId('shortcut-guide');
    await page.keyboard.press('?');
    await expect(card).toBeVisible();
    await expect(card.locator('.shortcut-card-row', { hasText: 'Move to Trash' })).toHaveCount(1);
    await expect(card.locator('.shortcut-card-row', { hasText: 'Move to Trash' }).locator('kbd')).toHaveText(['#']);
    await page.keyboard.press('Escape');
    await expect(card).toHaveCount(0);

    await noteLink.focus();
    await expect(noteLink).toBeFocused();
    await page.keyboard.press('Delete');
    await page.keyboard.press('Backspace');
    await page.keyboard.press('Meta+Backspace');
    await expect(noteLink).toBeVisible();
    await expect(page.getByTestId('toast')).toHaveCount(0);

    await page.keyboard.press('?');
    await expect(card).toBeVisible();
    await expect(card.locator('.shortcut-card-row', { hasText: 'Move to Trash' })).toHaveCount(1);
    await expect(card.locator('.shortcut-card-row', { hasText: 'Move to Trash' }).locator('kbd')).toHaveText(['#']);
    await page.keyboard.press('#');
    await expect(card).toBeVisible();
    await expect(noteLink).toBeVisible();
    await expect(page.getByTestId('toast')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(card).toHaveCount(0);
    expect(trashRequests).toBe(0);

    await noteLink.focus();
    await expect(noteLink).toBeFocused();
    await page.keyboard.press('#');
    await expect(page.getByTestId('toast').filter({ hasText: 'Moved "Custom Trash Note" to Trash' })).toBeVisible();
    await expect(noteLink).toHaveCount(0);
    expect(trashRequests).toBe(1);
  });

  test('on phones (< 768px), Keyboard shortcuts opens cleanly from the User menu', async ({ page, context, origin }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await post(context, origin, '/auth/setup', admin);

    await page.goto('/contacts');
    await expect(page.getByRole('region', { name: 'Contact list' })).toBeVisible();

    // No rail ? button exists.
    await expect(page.getByTestId('rail-shortcuts')).toHaveCount(0);

    // Keyboard shortcuts remains accessible from the User menu and opens the contextual card cleanly.
    const menu = await openUserMenu(page);
    await menu.getByRole('menuitem', { name: /Keyboard shortcuts/ }).click();
    const card = page.getByTestId('shortcut-guide');
    await expect(card).toBeVisible();
    await expect(card.getByRole('heading', { level: 3 })).toHaveText(['Contacts', 'Global', 'Navigation']);
    await expect(card.getByTestId('shortcut-card-settings-link')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

    await card.getByRole('button', { name: 'Close keyboard shortcuts' }).click();
    await expect(card).toHaveCount(0);
  });

  test('Alt+Shift+A opens Admin for Admin users (including from text inputs) and stays hidden/inactive for regular users', async ({ page, context, browser, origin }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await post(context, origin, '/auth/setup', admin);
    await post(context, origin, '/admin/users', {
      email: 'regular-shortcut@outpost.test',
      display_name: 'Regular User',
      password: 'regular-password-123',
    });

    await page.goto('/calendar');
    await expect(page.getByRole('heading', { level: 1, name: 'Calendar', exact: true })).toBeVisible();

    // Even when focused inside a text input (header search), Alt+Shift+A navigates to /admin.
    const searchInput = page.getByTestId('header-search-input');
    await searchInput.click();
    await expect(searchInput).toBeFocused();
    await page.keyboard.press('Alt+Shift+KeyA');
    await expect(page).toHaveURL(/\/admin/);

    // Non-admin users do not see Go to Admin in Settings -> Shortcuts and Alt+Shift+A does not navigate.
    const userContext = await newTestContext(browser, { baseURL: origin, serviceWorkers: 'block', viewport: { width: 1440, height: 900 } });
    try {
      await post(userContext, origin, '/auth/login', { identifier: 'regular-shortcut@outpost.test', password: 'regular-password-123' });
      const userPage = await userContext.newPage();
      await userPage.goto('/settings/shortcuts');
      await expect(userPage.getByTestId('shortcut-settings')).toBeVisible();
      await expect(userPage.getByTestId('shortcut-nav.settings')).toBeVisible();
      await expect(userPage.getByTestId('shortcut-nav.admin')).toHaveCount(0);
      await userPage.goto('/calendar');
      await expect(userPage.getByRole('heading', { level: 1, name: 'Calendar', exact: true })).toBeVisible();
      await userPage.keyboard.press('Alt+Shift+KeyA');
      await expect(userPage).toHaveURL(/\/calendar/);
    } finally {
      await userContext.close();
    }
  });
});
