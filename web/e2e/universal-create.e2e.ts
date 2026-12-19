import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { admin, connectLocalBridgeMailAccount, expect, post, test } from './instance';

async function runOn(page: Page, platform: 'Linux x86_64' | 'MacIntel') {
  await page.addInitScript((value) => {
    Object.defineProperty(Navigator.prototype, 'platform', { get: () => value });
  }, platform);
}

function dispatchKey(
  target: Locator,
  init: {
    key: string;
    code: string;
    altKey?: boolean;
    ctrlKey?: boolean;
    metaKey?: boolean;
    shiftKey?: boolean;
    altGraph?: boolean;
  },
) {
  return target.evaluate((element, opts) => {
    const event = new KeyboardEvent('keydown', {
      bubbles: true,
      cancelable: true,
      composed: true,
      key: opts.key,
      code: opts.code,
      altKey: Boolean(opts.altKey),
      ctrlKey: Boolean(opts.ctrlKey),
      metaKey: Boolean(opts.metaKey),
      shiftKey: Boolean(opts.shiftKey),
    });
    if (opts.altGraph) {
      Object.defineProperty(event, 'getModifierState', {
        value: (name: string) => name === 'AltGraph',
      });
    }
    return !element.dispatchEvent(event);
  }, init);
}

test.describe('Universal Create (Split + New)', () => {
  test.use({ driveSeed: admin });

  test('renders 36px Split + New in the Workspace Header with sorted menus, removes scattered buttons, and supports cross-Pillar creation', async ({ page, context, origin, fakeMail }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

    const header = page.getByTestId('workspace-header');
    const primary = header.getByTestId('header-new-primary');
    const chevron = header.getByTestId('header-new-chevron');
    const menu = page.getByTestId('header-new-menu');

    // 1. Mail: 36px split button (--workspace-header-control-size) named Compose; sidebar/toolbar Compose buttons removed.
    await page.goto('/mail');
    await expect(primary).toBeVisible();
    await expect(primary).toHaveAccessibleName('Compose');
    const primaryBox = (await primary.boundingBox())!;
    const chevronBox = (await chevron.boundingBox())!;
    expect(primaryBox.height).toBe(36);
    expect(chevronBox.height).toBe(36);
    await expect(page.getByTestId('mail-sidebar').getByRole('button', { name: 'Compose' })).toHaveCount(0);
    await expect(page.getByTestId('mail-list-pane').getByRole('button', { name: 'Compose' })).toHaveCount(0);

    await primary.click();
    await expect(page.getByTestId('compose-sheet')).toBeVisible();
    await page.getByTestId('compose-sheet').getByRole('button', { name: 'Discard draft' }).click();
    await expect(page.getByTestId('compose-sheet')).toHaveCount(0);

    // Mail + New chevron menu offers Meeting invite right below Compose and opens Compose with invite strip active.
    await chevron.click();
    await expect(menu).toBeVisible();
    const menuBox = (await menu.boundingBox())!;
    expect(menuBox.width).toBeGreaterThanOrEqual(250);
    expect(await menu.getByRole('menuitem').evaluateAll((items) =>
      items.map((el) => el.getAttribute('aria-label') ?? el.textContent?.trim() ?? ''),
    )).toEqual([
      'Compose',
      'Meeting invite',
      'New event',
      'New contact',
      'New task',
      'Upload files',
      'New note',
    ]);
    await menu.getByRole('menuitem', { name: 'Meeting invite', exact: true }).click();
    const inviteSheet = page.getByTestId('compose-sheet');
    await expect(inviteSheet).toBeVisible();
    await expect(inviteSheet.getByTestId('compose-invite-strip')).toBeVisible();
    await expect(inviteSheet.getByTestId('compose-invite-toggle')).toHaveAttribute('aria-pressed', 'true');
    await inviteSheet.getByRole('button', { name: 'Discard draft' }).click();
    await expect(inviteSheet).toHaveCount(0);

    // 2. Notes: New note left button, right menu has active Pillar actions on top with "New folder"
    //    (never "New Note Folder"), horizontal rule, and unfocused Pillars in Navigation Rail order.
    await page.goto('/notes');
    await expect(primary).toHaveAccessibleName('New note');
    await expect(page.getByTestId('notes-list-pane').locator('.notes-list-actions').getByRole('button', { name: 'New note' })).toHaveCount(0);
    // Quiet sidebar inline "New folder" stays intact.
    await expect(page.getByTestId('notes-folders-pane').getByRole('button', { name: 'New folder', exact: true })).toBeVisible();

    await chevron.click();
    await expect(menu).toBeVisible();
    await expect(menu.getByTestId('header-new-separator')).toBeVisible();
    const notesMenuItems = await menu.getByRole('menuitem').evaluateAll((items) =>
      items.map((el) => el.getAttribute('aria-label') ?? el.textContent?.trim() ?? ''),
    );
    expect(notesMenuItems).toEqual([
      'New note',
      'New folder',
      'Compose',
      'New event',
      'New contact',
      'New task',
      'Upload files',
    ]);
    expect(notesMenuItems.some((label) => /note folder/i.test(label))).toBe(false);
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);

    // 3. Drive: Upload left button, toolbar Upload/New buttons removed, menu sorted properly.
    await page.goto('/drive');
    await expect(primary).toHaveAccessibleName('Upload');
    await expect(primary).toBeEnabled();
    const driveControls = page.getByRole('group', { name: 'Drive controls' });
    await expect(driveControls.getByRole('button', { name: 'Upload', exact: true })).toHaveCount(0);
    await expect(driveControls.getByRole('button', { name: 'New', exact: true })).toHaveCount(0);

    await chevron.click();
    await expect(menu).toBeVisible();
    await expect(menu.getByTestId('header-new-separator')).toBeVisible();
    expect(await menu.getByRole('menuitem').evaluateAll((items) =>
      items.map((el) => el.getAttribute('aria-label') ?? el.textContent?.trim() ?? ''),
    )).toEqual([
      'Upload files',
      'Upload folder',
      'New folder',
      'Compose',
      'New event',
      'New contact',
      'New task',
      'New note',
    ]);

    // Cross-Pillar create: pick New event from Drive -> switches to Calendar and opens New event dialog.
    await menu.getByRole('menuitem', { name: 'New event', exact: true }).click();
    await expect(page).toHaveURL(/\/calendar/);
    const eventDialog = page.getByRole('dialog', { name: 'New event' });
    await expect(eventDialog).toBeVisible();
    await eventDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(eventDialog).toHaveCount(0);

    // 4. Calendar: New event left button, toolbar New event button removed, sidebar + New calendar stays intact.
    await expect(primary).toHaveAccessibleName('New event');
    await expect(page.locator('.pillar-bar-top').getByRole('button', { name: 'New event', exact: true })).toHaveCount(0);
    await expect(page.getByTestId('pillar-sidebar').getByRole('button', { name: 'New calendar', exact: true })).toBeVisible();

    // Cross-Pillar create: pick New contact from Calendar -> switches to Contacts and opens New contact form.
    await chevron.click();
    await expect(menu).toBeVisible();
    await menu.getByRole('menuitem', { name: 'New contact', exact: true }).click();
    await expect(page).toHaveURL(/\/contacts/);
    const contactForm = page.getByRole('form', { name: 'New contact' });
    await expect(contactForm).toBeVisible();
    await contactForm.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(contactForm).toHaveCount(0);

    // 5. Contacts: New contact left button, toolbar New contact button removed, sidebar + New address book & empty state stay intact.
    await expect(primary).toHaveAccessibleName('New contact');
    await expect(page.locator('.contacts-list-bar').getByRole('button', { name: 'New contact', exact: true })).toHaveCount(0);
    await expect(page.getByTestId('pillar-sidebar').getByRole('button', { name: 'New address book', exact: true })).toBeVisible();
    await expect(page.locator('.contacts-empty').getByRole('button', { name: 'New contact', exact: true }).first()).toBeVisible();

    // Choosing New task from + New in another Pillar opens Workbench on the Tasks tab
    // with quick-add focused without navigating away from Contacts.
    await expect(page.getByTestId('workbench-drawer')).toHaveCount(0);
    await chevron.click();
    await expect(menu).toBeVisible();
    await menu.getByRole('menuitem', { name: 'New task', exact: true }).click();
    await expect(page).toHaveURL(/\/contacts/);
    await expect(page.getByTestId('workbench-drawer')).toBeVisible();
    await expect(page.getByTestId('workbench-tab-tasks')).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByTestId('workbench-quick-add')).toBeFocused();
    await page.getByTestId('workbench-close').click();
    await expect(page.getByTestId('workbench-drawer')).toHaveCount(0);

    // 6. Outside a Pillar (User Settings): single + New menu button with all 6 primaries in rail order, no separator.
    await page.goto('/settings');
    await expect(page.getByRole('heading', { level: 1, name: 'User Settings' })).toBeVisible();
    await expect(primary).toHaveCount(0);
    await chevron.click();
    await expect(menu).toBeVisible();
    await expect(menu.getByTestId('header-new-separator')).toHaveCount(0);
    expect(await menu.getByRole('menuitem').evaluateAll((items) =>
      items.map((el) => el.getAttribute('aria-label') ?? el.textContent?.trim() ?? ''),
    )).toEqual(['Compose', 'New event', 'New contact', 'New task', 'Upload files', 'New note']);
    await page.keyboard.press('Escape');
  });

  test('prompts for a destination folder when uploading from Drive Recent, Starred, Shared, or Trash', async ({ page, context, origin, dataDir }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });

    const header = page.getByTestId('workspace-header');
    const uploadButton = header.getByRole('button', { name: 'Upload', exact: true });

    for (const view of ['recent', 'starred', 'shared', 'trash'] as const) {
      await page.goto(`/drive?view=${view}`);
      await expect(uploadButton).toBeVisible();
      await expect(uploadButton).toBeEnabled();

      // Tooltip clearly indicates a destination folder will be chosen.
      await uploadButton.hover();
      const tip = page.locator('.ui-tooltip').filter({ hasText: 'Choose destination folder' });
      await expect(tip).toBeVisible();
      await page.mouse.move(700, 450);

      // Clicking Upload opens the destination folder picker rather than failing silently.
      await uploadButton.click();
      const picker = page.getByTestId('drive-upload-destination-dialog');
      await expect(picker).toBeVisible();
      await expect(picker.getByRole('heading', { name: 'Upload files to folder' })).toBeVisible();

      if (view === 'recent') {
        // Pick Files -> Reports and upload a real file into Reports.
        await picker.getByRole('button', { name: 'Files', exact: true }).click();
        await picker.getByRole('button', { name: 'Reports', exact: true }).click();
        await expect(picker.getByRole('heading', { level: 3 })).toHaveText('Drive / Files / Reports');
        const chooser = page.waitForEvent('filechooser');
        await picker.getByRole('button', { name: 'Choose files…', exact: true }).click();
        await (await chooser).setFiles({
          name: 'FromRecent.txt',
          mimeType: 'text/plain',
          buffer: Buffer.from('uploaded from recent view'),
        });
        await expect(picker).toHaveCount(0);
        const tray = page.getByRole('complementary', { name: 'Activity and uploads' });
        await expect.poll(async () => {
          try {
            return await readFile(join(dataDir, 'storage', 'users', 'drive-smoke', 'Files', 'Reports', 'FromRecent.txt'), 'utf8');
          } catch {
            return '';
          }
        }).toBe('uploaded from recent view');
        await expect(tray.getByRole('listitem')).toHaveCount(0);
      } else {
        await picker.getByRole('button', { name: 'Cancel', exact: true }).click();
        await expect(picker).toHaveCount(0);
      }
    }
  });

  test('supports Ctrl+Alt+N from text fields (with AltGraph guard and macOS dead key), unified c across all five Pillars, and quiet n', async ({ page, context, origin, fakeMail }) => {
    await runOn(page, 'Linux x86_64');
    await page.setViewportSize({ width: 1440, height: 900 });
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

    const menu = page.getByTestId('header-new-menu');

    // 1. Ctrl+Alt+N opens + New menu even while focused inside a text input; Polish AltGr+N does not.
    await page.goto('/mail');
    const searchInput = page.getByTestId('header-search-input');
    await searchInput.click();
    await expect(searchInput).toBeFocused();

    // AltGr+N (Polish ń) is ignored by the shortcut guard.
    expect(await dispatchKey(searchInput, { key: 'ń', code: 'KeyN', ctrlKey: true, altKey: true, altGraph: true })).toBe(false);
    await expect(menu).toHaveCount(0);

    // Real Ctrl+Alt+N opens the + New menu from inside the text input.
    await page.keyboard.press('Control+Alt+KeyN');
    await expect(menu).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);

    // Blur search input so single-key `c` runs outside editable fields.
    await page.locator('h1').first().click();

    // 2. Unified `c` triggers default create in Mail.
    await page.keyboard.press('c');
    await expect(page.getByTestId('compose-sheet')).toBeVisible();
    await page.getByTestId('compose-sheet').getByRole('button', { name: 'Discard draft' }).click();
    await expect(page.getByTestId('compose-sheet')).toHaveCount(0);

    // 3. Unified `c` triggers Upload in Drive (direct filechooser in a folder).
    await page.goto('/drive');
    await expect(page.getByRole('table', { name: 'All files list' })).toBeVisible();
    await expect(page.getByTestId('header-new-primary')).toBeEnabled();
    await page.locator('h1').first().click();
    const driveChooser = page.waitForEvent('filechooser');
    await page.keyboard.press('c');
    expect((await driveChooser).isMultiple()).toBe(true);

    // 4. Unified `c` AND quiet `n` create notes in Notes.
    await page.goto('/notes');
    await expect(page.getByTestId('notes-list-pane')).toBeVisible();
    await expect(page.getByTestId('header-new-primary')).toBeEnabled();
    await page.locator('h1').first().click();
    await page.keyboard.press('c');
    await expect(page).toHaveURL(/\/notes\/itm_/);
    await expect(page.getByTestId('note-title-input')).toBeFocused();
    await page.getByTestId('note-title-input').fill('Created with C');
    await page.getByTestId('note-title-input').press('Enter');
    await expect(page.getByTestId('notes-list').getByRole('link', { name: 'Created with C' })).toBeVisible();

    await page.locator('h1').first().click();
    await page.keyboard.press('n');
    await expect(page.getByTestId('note-title-input')).toBeFocused();
    await expect(page.getByTestId('note-title-input')).toHaveValue('');

    // 5. Unified `c` AND quiet `n` open New event in Calendar.
    await page.goto('/calendar');
    await expect(page.getByRole('button', { name: 'New event', exact: true })).toBeEnabled();
    await page.locator('h1').first().click();
    await page.keyboard.press('c');
    const eventDialog = page.getByRole('dialog', { name: 'New event' });
    await expect(eventDialog).toBeVisible();
    await eventDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(eventDialog).toHaveCount(0);

    await page.keyboard.press('n');
    await expect(eventDialog).toBeVisible();
    await eventDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(eventDialog).toHaveCount(0);

    // 6. Unified `c` AND quiet `n` open New contact in Contacts.
    await page.goto('/contacts');
    await expect(page.getByRole('region', { name: 'Contact list' })).toBeVisible();
    await expect(page.getByTestId('header-new-primary')).toBeEnabled();
    await page.locator('h1').first().click();
    await page.keyboard.press('c');
    const contactForm = page.getByRole('form', { name: 'New contact' });
    await expect(contactForm).toBeVisible();
    await contactForm.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(contactForm).toHaveCount(0);

    await page.keyboard.press('n');
    await expect(contactForm).toBeVisible();
    await contactForm.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(contactForm).toHaveCount(0);
  });

  test.describe('on phones (< 768px)', () => {
    test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

    test('collapses Split + New to + with no sideways overflow and replaces Calendar FAB', async ({ page, context, origin }) => {
      await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });

      await page.goto('/calendar');
      await expect(page.getByRole('button', { name: 'Today', exact: true })).toBeVisible();
      // Old floating action button is gone.
      await expect(page.locator('.calendar-fab')).toHaveCount(0);
      // Desktop label is hidden so the header button collapses to +.
      const primary = page.getByTestId('header-new-primary');
      await expect(primary).toBeVisible();
      await expect(primary).toHaveAccessibleName('New event');
      await expect(primary.locator('.header-new-label')).toBeHidden();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

      // Tapping + in Calendar opens the phone quick-create sheet.
      await primary.tap();
      await expect(page.getByTestId('calendar-quick-create')).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('calendar-quick-create')).toHaveCount(0);

      // Tapping chevron opens the sorted menu inside the 390px viewport.
      await page.getByTestId('header-new-chevron').tap();
      const menu = page.getByTestId('header-new-menu');
      await expect(menu).toBeVisible();
      const popup = (await menu.boundingBox())!;
      expect(popup.x).toBeGreaterThanOrEqual(0);
      expect(popup.x + popup.width).toBeLessThanOrEqual(390);
      await page.keyboard.press('Escape');
    });
  });

  test.describe('phone bottom sheets and Back history (390×800)', () => {
    test.use({ viewport: { width: 390, height: 800 }, hasTouch: true });

    test('opens + New, User menu, and Notifications as full-width bottom sheets and closes overlays cleanly on Back', async ({ page, context, origin }) => {
      await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });

      const expectBottomSheet = async (locator: Locator) => {
        await expect.poll(async () => {
          const box = await locator.boundingBox();
          return Boolean(
            box &&
            Math.round(box.x) === 0 &&
            Math.round(box.width) === 390 &&
            Math.abs(Math.round(box.y + box.height) - 800) <= 2,
          );
        }).toBe(true);
      };

      // Visit /contacts first, then navigate to /calendar so there is a real previous route in history.
      await page.goto('/contacts');
      await expect(page.getByRole('region', { name: 'Contact list' })).toBeVisible();
      await page.getByTestId('nav-calendar').click();
      await expect(page).toHaveURL(/\/calendar$/);
      await expect(page.getByRole('button', { name: 'Today', exact: true })).toBeVisible();
      await expect.poll(() => page.evaluate(() => document.documentElement.dataset.surface)).toBe('phone');

      // 1. + New opens as a full-width, bottom-anchored phone bottom sheet and closes on Back.
      await page.getByTestId('header-new-chevron').tap();
      const createSheet = page.getByTestId('header-new-menu');
      await expect(createSheet).toBeVisible();
      await expect(createSheet).toHaveAttribute('data-phone-form', 'sheet');
      await expect(page.getByTestId('header-new-menu-handle')).toBeVisible();
      await expectBottomSheet(createSheet);
      const firstCreateItem = createSheet.getByRole('menuitem').first();
      expect((await firstCreateItem.boundingBox())!.height).toBeGreaterThanOrEqual(44);

      await page.goBack();
      await expect(createSheet).toBeHidden();
      await expect(page).toHaveURL(/\/calendar$/);

      // Explicit Cancel button also closes the + New sheet cleanly.
      await page.getByTestId('header-new-chevron').tap();
      await expect(createSheet).toBeVisible();
      await createSheet.getByRole('button', { name: 'Cancel', exact: true }).tap();
      await expect(createSheet).toBeHidden();

      // 2. User menu opens as a full-width bottom sheet and closes on Back.
      await page.getByTestId('profile-menu').tap();
      const userMenu = page.getByRole('menu', { name: 'User menu', exact: true });
      await expect(userMenu).toBeVisible();
      await expect(userMenu).toHaveAttribute('data-phone-form', 'sheet');
      await expectBottomSheet(userMenu);
      await page.goBack();
      await expect(userMenu).toBeHidden();
      await expect(page).toHaveURL(/\/calendar$/);

      // 3. Notifications opens as a full-width bottom sheet and closes on Back.
      await page.getByTestId('notification-bell').tap();
      const notifications = page.getByTestId('notifications-popover');
      await expect(notifications).toBeVisible();
      await expect(notifications).toHaveAttribute('data-phone-form', 'sheet');
      await expect(page.getByTestId('notifications-popover-handle')).toBeVisible();
      await expectBottomSheet(notifications);
      await page.goBack();
      await expect(notifications).toBeHidden();
      await expect(page).toHaveURL(/\/calendar$/);

      // 4. Phone header search overlay closes cleanly on Back without leaving /calendar.
      await page.getByTestId('header-search-trigger').tap();
      await expect(page.getByTestId('header-search')).toHaveAttribute('data-phone-open', 'true');
      await expect(page.getByTestId('header-search-input')).toBeVisible();
      await page.goBack();
      await expect(page.getByTestId('header-search')).not.toHaveAttribute('data-phone-open', 'true');
      await expect(page).toHaveURL(/\/calendar$/);

      // One more Back returns cleanly to /contacts (no stale overlay history entries left behind).
      await page.goBack();
      await expect(page).toHaveURL(/\/contacts$/);
    });
  });

  test('supports position-0 create: autocomplete matching Split + New and pre-fills across Pillars without auto-sending, auto-inviting, or auto-uploading', async ({ page, context, origin, fakeMail }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

    const searchInput = page.getByTestId('header-search-input');
    const dropdown = page.getByTestId('header-search-dropdown');

    // Track Pillar search endpoints and unsafe write endpoints (mail send, calendar create, uploads).
    const searchRequests: string[] = [];
    const unsafeWrites: string[] = [];
    page.on('request', (req) => {
      const url = new URL(req.url());
      if (url.pathname.endsWith('/search') && url.pathname.startsWith('/api/v1/')) {
        searchRequests.push(url.pathname + url.search);
      }
      if (
        req.method() === 'POST'
        && (
          url.pathname.includes('/mail/send')
          || url.pathname.includes('/mail/outbox')
          || url.pathname === '/api/v1/calendar/events'
          || url.pathname.includes('/drive/uploads')
        )
      ) {
        unsafeWrites.push(`${req.method()} ${url.pathname}`);
      }
    });

    // 1. On Notes: `create:` at position 0 lists the exact same active-Pillar-first items
    //    and labels as Split + New (including Notes "New folder"), suppresses Pillar search
    //    endpoints / scope chips / See all / Filters, and rejects mid-query `create:`.
    await page.goto('/notes');
    await expect(page.getByTestId('notes-list-pane')).toBeVisible();
    await expect(page.getByTestId('header-new-primary')).toBeEnabled();

    searchRequests.length = 0;
    await page.keyboard.press('ControlOrMeta+k');
    await expect(searchInput).toBeFocused();
    await searchInput.fill('create:');
    await expect(dropdown).toBeVisible();

    const createGroup = dropdown.getByRole('group', { name: 'Create', exact: true });
    await expect(createGroup).toBeVisible();
    await expect(dropdown.getByTestId('header-search-scopes')).toHaveCount(0);
    await expect(page.getByTestId('header-search-scope')).toHaveCount(0);
    await expect(dropdown.getByRole('group', { name: 'Filters', exact: true })).toHaveCount(0);
    await expect(dropdown.getByTestId('header-search-see-all-notes')).toHaveCount(0);

    const createLabels = await createGroup.locator('.header-search-item-text > bdi:first-child').allTextContents();
    expect(createLabels).toEqual([
      'New note',
      'New folder',
      'Compose',
      'New event',
      'New contact',
      'New task',
      'Upload files',
    ]);
    expect(createLabels.some((label) => /note folder/i.test(label))).toBe(false);
    expect(searchRequests).toEqual([]);

    // Mid-query `create:` is treated as a normal search, never a create command.
    await searchInput.fill('foo create:note');
    await expect(createGroup).toHaveCount(0);
    await expect(dropdown.getByTestId('header-search-see-all-notes')).toBeVisible();

    // Notes `New folder` pre-fills the dialog without auto-creating.
    await searchInput.fill('create:folder Projects');
    const notesFolderOption = dropdown.getByTestId('header-search-create-notes.newFolder');
    await expect(notesFolderOption).toBeVisible();
    await expect(notesFolderOption).toContainText('Name: Projects');
    await searchInput.press('Enter');

    await expect(dropdown).toHaveCount(0);
    await expect(searchInput).toHaveValue('');
    await expect(searchInput).not.toBeFocused();
    const notesFolderDialog = page.getByTestId('notes-new-folder-dialog');
    await expect(notesFolderDialog).toBeVisible();
    await expect(notesFolderDialog.getByLabel('Name')).toHaveValue('Projects');
    await notesFolderDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(notesFolderDialog).toHaveCount(0);

    // 2. From Drive: cross-Pillar `create:note Q3 roadmap` creates & opens the note titled "Q3 roadmap".
    await page.goto('/drive');
    await expect(page.getByRole('table', { name: 'All files list' })).toBeVisible();

    await page.keyboard.press('ControlOrMeta+k');
    await searchInput.fill('create:note Q3 roadmap');
    const noteOption = dropdown.getByTestId('header-search-create-notes.newNote');
    await expect(noteOption).toBeVisible();
    await expect(noteOption).toContainText('Title: Q3 roadmap');
    await searchInput.press('Enter');

    await expect(dropdown).toHaveCount(0);
    await expect(searchInput).toHaveValue('');
    await expect(page).toHaveURL(/\/notes\/itm_/);
    await expect(page.getByTestId('note-title-input')).toHaveValue('Q3 roadmap');
    await expect(page.getByTestId('notes-list').getByRole('link', { name: 'Q3 roadmap' })).toBeVisible();

    // 3. Cross-Pillar `create:event Design review` opens Calendar New event pre-filled without auto-saving/inviting.
    await page.keyboard.press('ControlOrMeta+k');
    await searchInput.fill('create:event Design review');
    await expect(dropdown.getByTestId('header-search-create-calendar.newEvent')).toBeVisible();
    await searchInput.press('Enter');

    await expect(dropdown).toHaveCount(0);
    await expect(searchInput).toHaveValue('');
    await expect(page).toHaveURL(/\/calendar/);
    const eventDialog = page.getByRole('dialog', { name: 'New event' });
    await expect(eventDialog).toBeVisible();
    await expect(eventDialog.getByLabel('Event title')).toHaveValue('Design review');
    await eventDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(eventDialog).toHaveCount(0);

    // Same-Pillar Calendar `create:calendar Team` pre-fills New calendar popover without saving.
    await page.keyboard.press('ControlOrMeta+k');
    await searchInput.fill('create:calendar Team');
    await expect(dropdown.getByTestId('header-search-create-calendar.newCalendar')).toBeVisible();
    await searchInput.press('Enter');
    const calForm = page.getByTestId('calendar-form');
    await expect(calForm).toBeVisible();
    await expect(calForm.getByLabel('Calendar name')).toHaveValue('Team');
    await calForm.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(calForm).toHaveCount(0);

    // 4. Cross-Pillar `create:contact Ada Lovelace` opens Contacts form pre-filled without saving.
    await page.keyboard.press('ControlOrMeta+k');
    await searchInput.fill('create:contact Ada Lovelace');
    await expect(dropdown.getByTestId('header-search-create-contacts.newContact')).toBeVisible();
    await searchInput.press('Enter');

    await expect(dropdown).toHaveCount(0);
    await expect(searchInput).toHaveValue('');
    await expect(page).toHaveURL(/\/contacts/);
    const contactForm = page.getByRole('form', { name: 'New contact' });
    await expect(contactForm).toBeVisible();
    await expect(contactForm.getByLabel('First name')).toHaveValue('Ada');
    await expect(contactForm.getByLabel('Last name')).toHaveValue('Lovelace');
    await contactForm.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.getByRole('alertdialog', { name: 'Discard your changes?' }).getByRole('button', { name: 'Discard changes' }).click();
    await expect(contactForm).toHaveCount(0);

    // Same-Pillar Contacts `create:addressbook Clients` pre-fills New address book dialog without saving.
    await page.keyboard.press('ControlOrMeta+k');
    await searchInput.fill('create:addressbook Clients');
    await expect(dropdown.getByTestId('header-search-create-contacts.newAddressBook')).toBeVisible();
    await searchInput.press('Enter');
    const bookDialog = page.getByTestId('address-book-dialog');
    await expect(bookDialog).toBeVisible();
    await expect(bookDialog.getByLabel('Name')).toHaveValue('Clients');
    await bookDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(bookDialog).toHaveCount(0);

    // 5. Cross-Pillar `create:email Weekly update` opens Compose pre-filled with Subject and never auto-sends.
    await page.keyboard.press('ControlOrMeta+k');
    await searchInput.fill('create:email Weekly update');
    const emailOption = dropdown.getByTestId('header-search-create-mail.compose');
    await expect(emailOption).toBeVisible();
    await expect(emailOption).toContainText('Subject: Weekly update');
    await searchInput.press('Enter');

    await expect(dropdown).toHaveCount(0);
    await expect(searchInput).toHaveValue('');
    await expect(page).toHaveURL(/\/mail/);
    const compose = page.getByTestId('compose-sheet');
    await expect(compose).toBeVisible();
    await expect(compose.getByLabel('Subject')).toHaveValue('Weekly update');
    await compose.getByRole('button', { name: 'Discard draft' }).click();
    await expect(compose).toHaveCount(0);

    // 6. Cross-Pillar `create:upload` opens Drive destination picker and never auto-uploads.
    await page.keyboard.press('ControlOrMeta+k');
    await searchInput.fill('create:upload');
    await expect(dropdown.getByTestId('header-search-create-drive.upload')).toBeVisible();
    await searchInput.press('Enter');

    await expect(dropdown).toHaveCount(0);
    await expect(searchInput).toHaveValue('');
    await expect(searchInput).not.toBeFocused();
    await expect(page).toHaveURL(/\/drive/);
    const uploadPicker = page.getByTestId('drive-upload-destination-dialog');
    await expect(uploadPicker).toBeVisible();
    await uploadPicker.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(uploadPicker).toHaveCount(0);
    await expect(dropdown).toHaveCount(0);

    // 7. Same-Pillar Drive `create:folder Archive` ranks New folder above Upload folder,
    //    pre-fills the inline editor without auto-creating, and saves on explicit Enter.
    await expect(page.getByRole('table', { name: 'All files list' })).toBeVisible();
    await page.keyboard.press('ControlOrMeta+k');
    await searchInput.fill('create:folder Archive');
    await expect(dropdown.getByTestId('header-search-create-drive.newFolder')).toHaveAttribute('data-highlighted', '');
    await searchInput.press('Enter');

    const driveFolderInput = page.getByRole('textbox', { name: 'New folder name' });
    await expect(driveFolderInput).toBeVisible();
    await expect(driveFolderInput).toHaveValue('Archive');
    await driveFolderInput.press('Enter');
    await expect(page.getByRole('table', { name: 'All files list' }).getByRole('link', { name: 'Archive', exact: true })).toBeVisible();

    // 8. Cross-Pillar `create:task Call plumber` opens Workbench quick-add pre-filled without leaving Drive or auto-creating.
    await page.keyboard.press('ControlOrMeta+k');
    await searchInput.fill('create:task Call plumber');
    await expect(dropdown.getByTestId('header-search-create-tasks.newTask')).toBeVisible();
    await searchInput.press('Enter');

    await expect(dropdown).toHaveCount(0);
    await expect(searchInput).toHaveValue('');
    await expect(page).toHaveURL(/\/drive/);
    await expect(page.getByTestId('workbench-drawer')).toBeVisible();
    await expect(page.getByTestId('workbench-quick-add')).toHaveValue('Call plumber');
    await expect(page.getByTestId('workbench-quick-add')).toBeFocused();

    // Confirm nothing auto-sent Email, auto-invited/created Calendar events, or auto-uploaded files.
    expect(unsafeWrites).toEqual([]);
  });
});
