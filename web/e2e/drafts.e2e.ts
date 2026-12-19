import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { BrowserContext } from '@playwright/test';
import { admin, connectLocalBridgeMailAccount, expect, newTestContext, openUserMenu, post, test } from './instance';

async function seedNoteAndSearchableDriveFile(
  context: BrowserContext,
  origin: string,
  dataDir: string,
  noteName = 'Drafts Note.md',
  noteBody = '# Drafts Note\n\nInitial body.\n',
) {
  const root = join(dataDir, 'storage', 'users', 'drive-smoke');
  const notesDir = join(root, 'Notes');
  await mkdir(notesDir, { recursive: true });
  const notePath = join(notesDir, noteName);
  await writeFile(notePath, noteBody);
  await writeFile(join(root, 'Files', 'Reports', 'Quarter Beacon.txt'), 'Search target for draft round trip.');
  await post(context, origin, '/drive/rescan');
  return notePath;
}

test.describe('Cross-Pillar draft preservation and Rail indicator dots', () => {
  test.use({ driveSeed: admin });

  test('preserves Email, Calendar, and Contacts drafts across + New, Unified Search, Notification Bell, and Navigation Rail with indicator dots', async ({ page, context, origin, dataDir, fakeMail }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });
    await seedNoteAndSearchableDriveFile(context, origin, dataDir);

    // Expose a Notification Bell alert so we can test switching Pillars via the Bell.
    await page.route(origin + '/api/v1/meta', async (route) => {
      const upstream = await route.fetch();
      const json = await upstream.json() as Record<string, unknown>;
      await route.fulfill({ response: upstream, json: { ...json, insecure_http_warning: true } });
    });

    const navMail = page.getByTestId('nav-mail');
    const navCalendar = page.getByTestId('nav-calendar');
    const navContacts = page.getByTestId('nav-contacts');
    const navDrive = page.getByTestId('nav-drive');

    // 1. Email: type an unsaved compose draft -> Rail dot appears, composer stays docked across Pillars.
    await page.goto('/mail');
    await expect(page.getByTestId('mail-list-pane')).toBeVisible();
    await expect(page.getByTestId('nav-mail-draft-dot')).toHaveCount(0);

    await page.getByTestId('header-new-primary').click();
    const compose = page.getByTestId('compose-sheet');
    await expect(compose).toBeVisible();
    await compose.getByLabel('Subject').fill('Quarterly launch note');
    await expect(page.getByTestId('nav-mail-draft-dot')).toBeVisible();
    await expect(navMail).toHaveAttribute('aria-label', /unsaved draft/);
    // Minimize the docked composer so it stays out of the way while keeping the draft and Rail dot active.
    await compose.getByRole('button', { name: 'Minimize' }).click();
    await expect(page.getByTestId('nav-mail-draft-dot')).toBeVisible();

    // 2. Jump from Mail to Calendar via Split + New -> New event.
    await page.getByTestId('header-new-chevron').click();
    await page.getByTestId('header-new-item-calendar.newEvent').click();
    await expect(page).toHaveURL(/\/calendar/);
    // Email draft stayed intact in the docked composer and kept its Rail dot.
    await expect(compose).toContainText('Quarterly launch note');
    await expect(page.getByTestId('nav-mail-draft-dot')).toBeVisible();

    // Fill out a Calendar event draft (full options) -> Calendar Rail dot appears.
    const quickEvent = page.getByRole('dialog', { name: 'New event' });
    await expect(quickEvent).toBeVisible();
    await quickEvent.getByLabel('Event title').fill('Design review');
    await expect(page.getByTestId('nav-calendar-draft-dot')).toBeVisible();
    await expect(navCalendar).toHaveAttribute('aria-label', /Calendar, unsaved draft/);
    await quickEvent.getByRole('button', { name: 'More options', exact: true }).click();
    const fullEvent = page.getByRole('dialog', { name: 'Event options' });
    await expect(fullEvent).toBeVisible();
    await fullEvent.getByLabel('Location').fill('Studio North');

    // 3. Jump from Calendar (while event editor is open!) to Contacts via Split + New -> New contact.
    await page.getByTestId('header-new-chevron').click();
    await page.getByTestId('header-new-item-contacts.newContact').click();
    await expect(page).toHaveURL(/\/contacts/);
    await expect(page.getByTestId('nav-calendar-draft-dot')).toBeVisible();

    // Fill out a new Contact draft -> Contacts Rail dot appears alongside Mail and Calendar!
    const contactForm = page.getByRole('form', { name: 'New contact' });
    await expect(contactForm).toBeVisible();
    await contactForm.getByLabel('First name').fill('Ada');
    await contactForm.getByLabel('Last name').fill('Lovelace');
    await contactForm.getByLabel('Company').fill('Analytical Engine');
    await expect(page.getByTestId('nav-contacts-draft-dot')).toBeVisible();
    await expect(navContacts).toHaveAttribute('aria-label', /Contacts, unsaved draft/);

    // 4. Jump away via Unified Search (picking a Note) -> no discard modal, all 3 dots stay visible!
    const searchInput = page.getByTestId('header-search-input');
    await searchInput.click();
    await searchInput.fill('Drafts Note');
    const dropdown = page.getByTestId('header-search-dropdown');
    await expect(dropdown.getByRole('option', { name: /Drafts Note/ })).toBeVisible();
    await dropdown.getByRole('option', { name: /Drafts Note/ }).click();
    await expect(page.getByRole('alertdialog', { name: 'Discard your changes?' })).toHaveCount(0);
    await expect(page).toHaveURL(/\/notes\//);
    await expect(page.getByTestId('nav-mail-draft-dot')).toBeVisible();
    await expect(page.getByTestId('nav-calendar-draft-dot')).toBeVisible();
    await expect(page.getByTestId('nav-contacts-draft-dot')).toBeVisible();

    // 5. Jump away via the Notification Bell -> all 3 drafts and Rail dots survive,
    // and the persistent Admin Insecure HTTP banner appears inside /admin/* without blocking navigation.
    await page.getByTestId('notification-bell').click();
    const notifications = page.getByTestId('notifications-popover');
    await expect(notifications.getByTestId('notification-insecure-http')).toBeVisible();
    await expect(notifications.getByRole('button', { name: 'Dismiss Insecure HTTP' })).toHaveCount(0);
    await notifications.getByTestId('notification-insecure-http').getByRole('link').click();
    await expect(page).toHaveURL(/\/admin\/system/);
    await expect(page.getByTestId('insecure-http-notice')).toBeVisible();
    await expect(page.getByTestId('nav-mail-draft-dot')).toBeVisible();
    await expect(page.getByTestId('nav-calendar-draft-dot')).toBeVisible();
    await expect(page.getByTestId('nav-contacts-draft-dot')).toBeVisible();

    // 6. Return to Calendar via Navigation Rail -> restored in Event options with exact values!
    await navCalendar.click();
    await expect(page).toHaveURL(/\/calendar/);
    await expect(page.getByTestId('insecure-http-notice')).toHaveCount(0);
    const restoredEvent = page.getByRole('dialog', { name: 'Event options' });
    await expect(restoredEvent).toBeVisible();
    await expect(restoredEvent.getByLabel('Event title')).toHaveValue('Design review');
    await expect(restoredEvent.getByLabel('Location')).toHaveValue('Studio North');
    // Save the Calendar event -> dot clears automatically!
    await restoredEvent.getByRole('button', { name: 'Save event', exact: true }).click();
    await expect(restoredEvent).toHaveCount(0);
    await expect(page.getByTestId('nav-calendar-draft-dot')).toHaveCount(0);
    await expect(navCalendar).toHaveAttribute('aria-label', 'Calendar');

    // 7. Return to Contacts via Navigation Rail -> restored New contact with exact values!
    await navContacts.click();
    await expect(page).toHaveURL(/\/contacts/);
    const restoredContact = page.getByRole('form', { name: 'New contact' });
    await expect(restoredContact).toBeVisible();
    await expect(restoredContact.getByLabel('First name')).toHaveValue('Ada');
    await expect(restoredContact.getByLabel('Last name')).toHaveValue('Lovelace');
    await expect(restoredContact.getByLabel('Company')).toHaveValue('Analytical Engine');
    // Save the Contact -> dot clears automatically!
    await restoredContact.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByRole('article', { name: 'Ada Lovelace' })).toBeVisible();
    await expect(page.getByTestId('nav-contacts-draft-dot')).toHaveCount(0);
    await expect(navContacts).toHaveAttribute('aria-label', 'Contacts');

    // 8. Reopen and discard the Mail compose draft -> Mail Rail dot clears automatically!
    await navDrive.click();
    await compose.getByRole('button', { name: 'Restore' }).click();
    await expect(compose.getByLabel('Subject')).toHaveValue('Quarterly launch note');
    await compose.getByRole('button', { name: 'Discard draft' }).click();
    await expect(compose).toHaveCount(0);
    await expect(page.getByTestId('nav-mail-draft-dot')).toHaveCount(0);
  });

  test('flush-saves Notes quietly on Pillar switch and only blocks when saving fails', async ({ page, context, origin, dataDir }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    const notePath = await seedNoteAndSearchableDriveFile(context, origin, dataDir);

    await page.goto('/notes');
    await page.getByRole('navigation', { name: 'Notes list' }).getByRole('link', { name: /^Drafts Note/ }).click();
    const editor = page.locator('.cm-content');
    await expect(editor).toContainText('Initial body.');

    // Type an edit and immediately switch Pillars via Navigation Rail before autosave fires.
    await editor.click();
    await page.keyboard.press('ControlOrMeta+End');
    await page.keyboard.insertText('\nFlushed quietly on switch.');
    await page.getByTestId('nav-drive').click();

    // No blocking modal appears, navigation succeeds, and disk holds the saved text.
    await expect(page.getByTestId('leave-unsaved-dialog')).toHaveCount(0);
    await expect(page).toHaveURL(/\/drive/);
    await expect(page.getByTestId('nav-notes-draft-dot')).toHaveCount(0);
    await expect.poll(() => readFile(notePath, 'utf8')).toContain('Flushed quietly on switch.');

    // Return to Notes and simulate a save failure -> flush-save fails, blocks leaving, and shows Notes Rail dot.
    await page.getByTestId('nav-notes').click();
    await expect(editor).toContainText('Flushed quietly on switch.');

    let failSave = true;
    await page.route('**/api/v1/notes/*', async (route) => {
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
    await page.keyboard.press('ControlOrMeta+End');
    await page.keyboard.insertText('\nPending failed save.');
    await page.getByTestId('nav-calendar').click();

    const leaveDialog = page.getByTestId('leave-unsaved-dialog');
    await expect(leaveDialog).toBeVisible();
    await expect(page.getByTestId('nav-notes-draft-dot')).toBeVisible();
    await expect(page.getByTestId('nav-notes')).toHaveAttribute('aria-label', /Notes, unsaved draft/);

    await leaveDialog.getByRole('button', { name: 'Stay on note' }).click();
    await expect(leaveDialog).toBeHidden();
    await expect(page).toHaveURL(/\/notes\//);
    await expect(page.getByRole('alert')).toContainText('Disk temporarily unavailable.');

    // Once storage recovers, Retry save succeeds and clears the Notes draft dot.
    failSave = false;
    await page.getByRole('button', { name: 'Retry save' }).click();
    await expect(page.getByTestId('nav-notes-draft-dot')).toHaveCount(0);
    await expect.poll(() => readFile(notePath, 'utf8')).toContain('Pending failed save.');
  });

  test('triggers browser beforeunload warning for an unsaved Calendar draft on Calendar and after switching Pillars', async ({ page, context, origin }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });

    await page.goto('/calendar');
    await expect(page.getByRole('button', { name: 'Today', exact: true })).toBeVisible();

    await page.getByTestId('header-new-primary').click();
    const quickEvent = page.getByRole('dialog', { name: 'New event' });
    await expect(quickEvent).toBeVisible();
    await quickEvent.getByLabel('Event title').fill('Offsite planning');
    await expect(page.getByTestId('nav-calendar-draft-dot')).toBeVisible();

    // Refreshing on Calendar triggers the browser unload warning; dismissing keeps the draft.
    const expectUnloadWarningOnReload = async () => {
      const dialogPromise = page.waitForEvent('dialog');
      const reloadPromise = page.evaluate(() => { window.location.reload(); });
      const dialog = await dialogPromise;
      expect(dialog.type()).toBe('beforeunload');
      await dialog.dismiss();
      await reloadPromise;
    };

    await expectUnloadWarningOnReload();
    await expect(quickEvent.getByLabel('Event title')).toHaveValue('Offsite planning');

    // Switching to Drive keeps the Calendar draft active and still warns on reload.
    await page.getByTestId('nav-drive').click();
    await expect(page).toHaveURL(/\/drive/);
    await expect(page.getByTestId('nav-calendar-draft-dot')).toBeVisible();

    await expectUnloadWarningOnReload();

    // Returning to Calendar and discarding the draft clears both the dot and the unload warning.
    await page.getByTestId('nav-calendar').click();
    const restored = page.getByRole('dialog', { name: 'New event' });
    await expect(restored.getByLabel('Event title')).toHaveValue('Offsite planning');
    await restored.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(restored).toHaveCount(0);
    await expect(page.getByTestId('nav-calendar-draft-dot')).toHaveCount(0);

    // An unsaved Contact draft also warns on reload even after switching to Drive.
    await page.getByTestId('nav-contacts').click();
    await page.getByTestId('header-new-primary').click();
    const contactForm = page.getByRole('form', { name: 'New contact' });
    await contactForm.getByLabel('First name').fill('Unsaved');
    await page.getByTestId('nav-drive').click();
    await expect(page.getByTestId('nav-contacts-draft-dot')).toBeVisible();
    await expectUnloadWarningOnReload();
    await page.getByTestId('nav-contacts').click();
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.getByRole('alertdialog', { name: 'Discard your changes?' }).getByRole('button', { name: 'Discard changes' }).click();
    await expect(page.getByTestId('nav-contacts-draft-dot')).toHaveCount(0);

    let unexpectedWarning = false;
    const onUnexpectedDialog = async (dialog: import('@playwright/test').Dialog) => {
      unexpectedWarning = true;
      await dialog.accept();
    };
    page.on('dialog', onUnexpectedDialog);
    await page.reload();
    await expect(page.getByTestId('header-new-primary')).toHaveAccessibleName('New contact');
    expect(unexpectedWarning).toBe(false);
    page.off('dialog', onUnexpectedDialog);
  });

  test('shows draft indicator dots on the phone bottom tab bar and restores drafts on return', async ({ browser, context, origin }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    const phoneContext = await newTestContext(browser, {
      viewport: { width: 1024, height: 844 },
      hasTouch: true,
      storageState: await context.storageState(),
    });
    const page = await phoneContext.newPage();
    try {
      await page.goto(origin + '/calendar');
      await expect(page.getByTestId('header-new-primary')).toBeVisible();

      // Start an unsaved Calendar event draft and switch Pillars to Drive so the draft stays active in session state.
      await page.getByTestId('header-new-primary').click();
      const newEventDialog = page.getByRole('dialog', { name: 'New event' });
      await expect(newEventDialog).toBeVisible();
      await newEventDialog.getByLabel('Event title').fill('Phone meetup');

      const calendarDot = page.getByTestId('nav-calendar-draft-dot');
      await expect(calendarDot).toBeVisible();
      await page.getByTestId('nav-drive').click();
      await expect(page).toHaveURL(/\/drive/);
      await expect(calendarDot).toBeVisible();

      // At phone size, the bottom tab bar shows the Calendar draft dot; tapping Calendar restores the draft full-screen.
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(page.locator('html')).toHaveAttribute('data-surface', 'phone');
      await expect(calendarDot).toBeVisible();
      await page.getByTestId('nav-calendar').tap();
      await expect(page).toHaveURL(/\/calendar/);
      const restoredQuick = page.getByRole('dialog', { name: 'New event' });
      await expect(restoredQuick).toBeVisible();
      await expect(restoredQuick).toHaveAttribute('data-phone-form', 'page');
      await expect(restoredQuick.getByLabel('Event title')).toHaveValue('Phone meetup');

      // Expanding to More options keeps the preserved title on the full-screen phone page, and cancelling clears the dot.
      await restoredQuick.getByRole('button', { name: 'More options', exact: true }).tap();
      const restored = page.getByRole('dialog', { name: 'Event options' });
      await expect(restored).toHaveAttribute('data-phone-form', 'page');
      await expect(restored.getByLabel('Event title')).toHaveValue('Phone meetup');
      await restored.getByRole('button', { name: 'Cancel', exact: true }).tap();
      await expect(restored).toHaveCount(0);
      await expect(calendarDot).toHaveCount(0);
    } finally {
      await phoneContext.close();
    }
  });

  test('protects Calendar grid quick-create draft across Pillar switch and Unified Search event edit', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    const calendars = await (await context.request.get(origin + '/api/v1/calendars')).json() as { items: { id: string }[] };
    const calID = calendars.items[0]!.id;
    await post(context, origin, '/calendar/events', {
      calendar_id: calID, summary: 'Existing Sync', start: '2027-03-16T14:00:00', end: '2027-03-16T15:00:00', timezone: 'UTC',
    });

    // Desktop Calendar grid quick-create preserves its unsaved draft across Navigation Rail switch without auto-saving,
    // and opening another Calendar event from Unified Search protects the draft with a confirmation dialog.
    await page.goto('/calendar?view=week&date=2027-03-16');
    const timed = page.getByRole('region', { name: 'Timed events' });
    await expect(timed).toBeVisible();
    const scrollBox = (await page.locator('.calendar-time-scroll').boundingBox())!;
    const colBox = (await timed.getByRole('group').first().boundingBox())!;
    await page.mouse.click(colBox.x + colBox.width / 2, scrollBox.y + scrollBox.height / 2);
    const quickCreate = page.getByTestId('calendar-quick-create');
    await expect(quickCreate).toBeVisible();
    await quickCreate.getByLabel('Event title').fill('Grid Quick Draft');
    await page.getByTestId('nav-drive').click();
    await expect(page).toHaveURL(/\/drive/);
    await expect(page.getByTestId('nav-calendar-draft-dot')).toBeVisible();

    // Clicking Existing Sync from Unified Search opens its details, and clicking Edit protects Grid Quick Draft.
    const searchInput = page.getByTestId('header-search-input');
    await page.keyboard.press('ControlOrMeta+k');
    await searchInput.fill('Existing Sync');
    await page.getByTestId('header-search-dropdown').getByRole('option', { name: /Existing Sync/ }).click();
    const details = page.getByRole('dialog', { name: 'Existing Sync' });
    await expect(details).toBeVisible();
    await details.getByRole('button', { name: 'Edit event', exact: true }).click();
    const replaceCalendar = page.getByTestId('discard-calendar-draft');
    await expect(replaceCalendar).toBeVisible();
    await replaceCalendar.getByRole('button', { name: 'Resume draft' }).click();
    await expect(quickCreate).toBeVisible();
    await expect(quickCreate.getByLabel('Event title')).toHaveValue('Grid Quick Draft');

    // Closing quick-create via Escape discards the draft and clears the Calendar rail dot.
    await quickCreate.getByLabel('Event title').press('Escape');
    await expect(quickCreate).toHaveCount(0);
    await expect(page.getByTestId('nav-calendar-draft-dot')).toHaveCount(0);
  });

  test('protects Contacts edit draft across Pillar switch, cross-item edit, and failed sign-out', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    const books = await (await context.request.get(origin + '/api/v1/address-books')).json() as { items: { id: string }[] };
    const bookID = books.items[0]!.id;
    await post(context, origin, `/address-books/${bookID}/contacts`, {
      first_name: 'Alice', last_name: 'Draft', details: [{ kind: 'EMAIL', line: -1, label: 'Work', value: 'alice@example.test' }],
    });
    await post(context, origin, `/address-books/${bookID}/contacts`, {
      first_name: 'Bob', last_name: 'Other', details: [{ kind: 'EMAIL', line: -1, label: 'Work', value: 'bob@example.test' }],
    });

    // Edit Alice, switch to Drive, open Bob via Unified Search, then click Edit -> confirm dialog protects Alice's draft.
    await page.goto('/contacts');
    await page.getByRole('button', { name: /Alice Draft/ }).click();
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    await page.getByLabel('First name').fill('Alice Edited');
    await page.getByTestId('nav-drive').click();
    await expect(page).toHaveURL(/\/drive/);
    await expect(page.getByTestId('nav-contacts-draft-dot')).toBeVisible();

    const searchInput = page.getByTestId('header-search-input');
    await page.keyboard.press('ControlOrMeta+k');
    await searchInput.fill('Bob Other');
    await page.getByTestId('header-search-dropdown').getByRole('option', { name: /Bob Other/ }).click();
    await expect(page.getByRole('heading', { name: 'Bob Other' })).toBeVisible();

    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    const discardPrompt = page.getByTestId('discard-contact');
    await expect(discardPrompt).toBeVisible();
    await discardPrompt.getByRole('button', { name: 'Keep editing' }).click();
    await expect(page.getByLabel('First name')).toHaveValue('Alice Edited');

    // Failed sign-out keeps Alice's preserved draft and rail dot intact.
    await page.route('**/api/v1/auth/logout', (route) => route.fulfill({ status: 500, body: '{}' }));
    const logoutFailed = page.waitForResponse((res) => res.url().includes('/api/v1/auth/logout') && res.status() === 500);
    const userMenu = await openUserMenu(page);
    await userMenu.getByRole('menuitem', { name: 'Sign out' }).click();
    await logoutFailed;
    await expect(page.getByTestId('nav-contacts-draft-dot')).toBeVisible();
    await expect(page.getByLabel('First name')).toHaveValue('Alice Edited');
    await page.unroute('**/api/v1/auth/logout');

    // Discarding Alice's draft clears the Contacts rail dot.
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.getByTestId('discard-contact').getByRole('button', { name: 'Discard changes' }).click();
    await expect(page.getByTestId('nav-contacts-draft-dot')).toHaveCount(0);
  });

  test('blocks leaving Notes when a title-only rename fails to save', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });

    // Notes title-only rename failure blocks leaving so the edited title is not lost.
    await page.goto('/notes');
    await page.getByTestId('header-new-primary').click();
    const titleInput = page.getByTestId('note-title-input');
    await expect(titleInput).toBeVisible();
    await page.route('**/api/v1/notes/*', (route) => (
      route.request().method() === 'PATCH'
        ? route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: { message: 'Rename blocked' } }) })
        : route.continue()
    ));
    await titleInput.fill('Unsaved Renamed Title');
    await page.getByTestId('nav-drive').click();
    const leaveDialog = page.getByTestId('leave-unsaved-dialog');
    await expect(leaveDialog).toBeVisible();
    await leaveDialog.getByRole('button', { name: 'Stay on note' }).click();
    await expect(titleInput).toHaveValue('Unsaved Renamed Title');
    await page.unroute('**/api/v1/notes/*');
  });

  test('restores a minimized desktop Compose session full-screen when shrinking to phone and auto-saves on Back', async ({ page, context, origin, fakeMail }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal', smtp_host: fakeMail.smtpHost, smtp_port: fakeMail.smtpPort });

    await page.goto('/mail');
    await expect(page.getByTestId('mail-list-pane')).toBeVisible();

    await page.getByTestId('header-new-primary').click();
    const compose = page.getByTestId('compose-sheet');
    await expect(compose).toBeVisible();
    await compose.getByLabel('Subject', { exact: true }).fill('Shrunk desktop draft');
    await compose.getByRole('button', { name: 'Minimize', exact: true }).click();
    await expect(compose.getByLabel('Subject', { exact: true })).toBeHidden();

    // Shrink viewport to phone: Compose restores full-screen without trapping the minimized form.
    await page.setViewportSize({ width: 390, height: 800 });
    await expect(page.locator('html')).toHaveAttribute('data-surface', 'phone');
    await expect(compose.getByLabel('Subject', { exact: true })).toBeVisible();
    await expect(compose.getByLabel('Subject', { exact: true })).toHaveValue('Shrunk desktop draft');
    await expect(compose.getByRole('button', { name: 'Minimize' })).toHaveCount(0);
    await expect(compose.getByRole('button', { name: 'Expand' })).toHaveCount(0);
    await expect(compose.getByRole('button', { name: 'Pop out' })).toHaveCount(0);
    const box = (await compose.boundingBox())!;
    expect(Math.round(box.width)).toBe(390);
    expect(Math.round(box.height)).toBe(800);

    // Back auto-saves and offers Open in the Draft saved toast.
    await page.goBack();
    await expect(compose).toHaveCount(0);
    await expect(page).toHaveURL(/\/mail/);
    const toast = page.locator('[data-testid="toast"]:not([data-ending-style])').filter({ hasText: 'Draft saved' });
    await expect(toast).toBeVisible();
    await toast.getByRole('button', { name: 'Open', exact: true }).click();
    await expect(compose).toBeVisible();
    await expect(compose.getByLabel('Subject', { exact: true })).toHaveValue('Shrunk desktop draft');
  });
});
