import { admin, connectLocalBridgeMailAccount, expect, hoursAgo, post, setPreferences, test, type FakeMailServer } from './instance';
import type { Locator, Page } from '@playwright/test';

test.use({ preSeedAdmin: true });

async function seedInbox(fakeMail: FakeMailServer, subjects: string[]) {
  for (const [index, subject] of subjects.entries()) {
    await fakeMail.deliverMessage({
      from: 'Rowan Park <rowan@grove.example>',
      to: [fakeMail.username],
      subject,
      body: `About the ${subject.toLowerCase()}.`,
      headers: { 'Message-ID': `<folders-manage-${index}@grove.example>` },
      date: hoursAgo(index + 1),
    });
  }
}

function sidebar(page: Page) {
  const root = page.getByTestId('mail-sidebar');
  const unified = root.getByRole('navigation', { name: 'Unified views' });
  const nav = root.getByRole('navigation', { name: 'Mail Accounts' });
  const accountGroup = (accountName: string) =>
    nav.locator('.mail-account-group', { has: page.locator('.mail-account-label > span', { hasText: new RegExp(`^${accountName}$`) }) });
  return {
    unified,
    unifiedItem: (name: string) => unified.getByRole('button', { name: new RegExp(`^${name}\\b`) }),
    nav,
    accountFolder: (accountName: string, folderName: string) =>
      accountGroup(accountName).getByRole('button', { name: new RegExp(`^${folderName}\\b`) }),
    folder: (name: string) => nav.getByRole('button', { name: new RegExp(`^${name}\\b`) }),
    // Opens a folder's ⋯ actions menu and returns it.
    actions: async (name: string) => {
      await nav
        .getByRole('button', {
          name: `Folder actions for ${name}`,
          exact: true,
        })
        .click();
      const menu = page.getByRole('menu', {
        name: `Folder actions for ${name}`,
        exact: true,
      });
      await expect(menu).toBeVisible();
      return menu;
    },
    // Right-clicks a folder and returns its context menu.
    contextActions: async (name: string) => {
      await nav.getByRole('button', { name: new RegExp(`^${name}\\b`) }).click({ button: 'right' });
      const menu = page.getByRole('menu', {
        name: `Folder actions for ${name}`,
        exact: true,
      });
      await expect(menu).toBeVisible();
      return menu;
    },
  };
}

// Drags a message row onto a sidebar target (folder row or unified nav button)
// with the events a browser sends, sharing one DataTransfer as a real drag
// does. Playwright's own mouse drag stalls once the pointer reaches the
// sidebar, so the events are sent directly.
async function dragOnto(
  page: Page,
  source: Locator,
  target: Locator,
  options: { dropHost?: Locator; expectedDrop?: 'true' | 'invalid' | null; drop?: boolean } = {},
) {
  const dropHost = options.dropHost ?? target.locator('xpath=..');
  const expectedDrop = options.expectedDrop === undefined ? 'true' : options.expectedDrop;
  const shouldDrop = options.drop ?? expectedDrop !== null;
  const dataTransfer = await page.evaluateHandle(() => new DataTransfer());
  try {
    await source.dispatchEvent('dragstart', { dataTransfer });
    const label = target.locator('.mail-nav-label');
    await target.dispatchEvent('dragenter', { dataTransfer });
    await label.dispatchEvent('dragenter', { dataTransfer });
    await target.dispatchEvent('dragleave', { dataTransfer });
    await label.dispatchEvent('dragover', { dataTransfer });
    if (expectedDrop === null) {
      await expect(dropHost).not.toHaveAttribute('data-drop');
    } else {
      await expect(dropHost).toHaveAttribute('data-drop', expectedDrop);
    }
    if (shouldDrop) {
      await label.dispatchEvent('drop', { dataTransfer });
      await expect(dropHost).not.toHaveAttribute('data-drop');
    } else {
      await label.dispatchEvent('dragleave', { dataTransfer });
      await expect(dropHost).not.toHaveAttribute('data-drop');
      await source.dispatchEvent('dragend', { dataTransfer });
    }
  } finally {
    await dataTransfer.dispose();
  }
}

test('creates, renames and deletes folders from the sidebar', async ({ page, context, origin, fakeMail }) => {
  await post(context, origin, '/auth/setup', admin);
  await fakeMail.createMailbox('Projects');
  await fakeMail.deliverMessage({
    mailbox: 'Projects',
    subject: 'Kickoff',
    body: 'Agenda.',
  });
  await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Personal',
  });

  await page.goto('/mail');
  const side = sidebar(page);
  await expect(side.folder('Projects')).toBeVisible();

  // New folder sits on one horizontal line before any lazy folder dialog CSS loads.
  const newFolderBtn = side.nav.getByRole('button', { name: 'New folder', exact: true });
  const newFolderLayout = await newFolderBtn.evaluate((btn) => {
    const icon = btn.querySelector('svg')!.getBoundingClientRect();
    const label = btn.querySelector('span')!.getBoundingClientRect();
    return {
      display: getComputedStyle(btn).display,
      iconRight: icon.right,
      labelLeft: label.left,
      centerDelta: Math.abs((icon.top + icon.height / 2) - (label.top + label.height / 2)),
    };
  });
  expect(newFolderLayout.display).toBe('flex');
  expect(newFolderLayout.labelLeft).toBeGreaterThan(newFolderLayout.iconRight);
  expect(newFolderLayout.centerDelta).toBeLessThanOrEqual(2);

  // New folder at the top level.
  await newFolderBtn.click();
  const dialog = page.getByTestId('mail-folder-dialog');
  await expect(dialog.getByRole('heading', { name: 'New folder' })).toBeVisible();
  const name = dialog.getByRole('textbox', { name: 'Folder name' });
  await expect(name).toBeFocused();
  await name.fill('Receipts');
  await dialog.getByRole('button', { name: 'Create' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(side.folder('Receipts')).toBeVisible();

  // A name in use is refused inside the dialog.
  await side.nav.getByRole('button', { name: 'New folder', exact: true }).click();
  await name.fill('Receipts');
  await name.press('Enter');
  await expect(dialog.getByRole('alert')).toHaveText('A folder with that name already exists.');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toHaveCount(0);

  // A folder inside it, from the folder's own menu.
  await (await side.actions('Receipts')).getByRole('menuitem', { name: 'New folder inside' }).click();
  await expect(dialog.getByRole('heading', { name: 'New folder in “Receipts”' })).toBeVisible();
  await expect(name).toBeFocused();
  await name.fill('2026');
  await dialog.getByRole('button', { name: 'Create' }).click();
  await expect(dialog).toHaveCount(0);
  await side.nav.getByRole('button', { name: 'Expand Receipts' }).click();
  await expect(side.folder('2026')).toBeVisible();

  // Rename keeps the folder inside it.
  await (await side.actions('Receipts')).getByRole('menuitem', { name: 'Rename' }).click();
  await expect(name).toHaveValue('Receipts');
  await expect(name).toBeFocused();
  await name.fill('Bills');
  await dialog.getByRole('button', { name: 'Rename' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(side.folder('Bills')).toBeVisible();
  await expect(side.folder('Receipts')).toHaveCount(0);
  await expect(side.folder('2026')).toBeVisible();

  // Delete refuses a folder with folders inside it, then takes the empty ones.
  await (await side.actions('Bills')).getByRole('menuitem', { name: 'Delete permanently' }).click();
  await expect(dialog).toHaveAttribute('role', 'alertdialog');
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await dialog.getByRole('button', { name: 'Delete folder permanently' }).click();
  await expect(dialog.getByRole('alert')).toHaveText('This folder has folders inside it. Delete or move those first.');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await (await side.actions('2026')).getByRole('menuitem', { name: 'Delete permanently' }).click();
  await dialog.getByRole('button', { name: 'Delete folder permanently' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(side.folder('2026')).toHaveCount(0);
  await (await side.actions('Bills')).getByRole('menuitem', { name: 'Delete permanently' }).click();
  await dialog.getByRole('button', { name: 'Delete folder permanently' }).click();
  await expect(side.folder('Bills')).toHaveCount(0);

  // A folder that holds mail explains instead of offering Delete.
  await (await side.actions('Projects')).getByRole('menuitem', { name: 'Delete permanently' }).click();
  await expect(dialog).toContainText('This folder has 1 message.');
  await expect(dialog.getByRole('button', { name: 'Delete folder permanently' })).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect(side.folder('Projects')).toBeVisible();

  // Inbox and the special-use folders can only have folders made inside them.
  for (const special of ['Inbox', 'Sent', 'Trash']) {
    const menu = await side.actions(special);
    await expect(menu.getByRole('menuitem', { name: 'New folder inside' })).toBeVisible();
    await expect(menu.getByRole('menuitem', { name: 'Rename' })).toHaveCount(0);
    await expect(menu.getByRole('menuitem', { name: 'Delete permanently' })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
  }
});

test('moves messages by dragging them onto a folder, with the V picker and from a folder menu', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, {
    mail_mark_read_delay: 'manual',
    mail_conversation_grouping: false,
  });
  await fakeMail.createMailbox('Projects');
  await fakeMail.createMailbox('Receipts');
  await seedInbox(fakeMail, ['Alder report', 'Beech notes', 'Cedar invoice', 'Dogwood estimate']);
  await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Personal',
  });

  await page.goto('/mail');
  const side = sidebar(page);
  const listPane = page.getByTestId('mail-list-pane');
  const rows = listPane.locator('.mail-message-row');
  const row = (subject: string) => listPane.locator('.mail-message-row', { hasText: subject });
  await expect(rows).toHaveCount(4);

  // Drag one message onto Projects: the folder lights up while it is over it.
  await dragOnto(page, row('Alder report'), side.folder('Projects'));
  await expect(row('Alder report')).toHaveCount(0);
  await expect(rows).toHaveCount(3);

  // Dragging a selected row carries every selected row.
  await row('Beech notes').click();
  await row('Cedar invoice').click({ modifiers: ['ControlOrMeta'] });
  await dragOnto(page, row('Beech notes'), side.folder('Receipts'));
  await expect(rows).toHaveCount(1);
  await expect(row('Dogwood estimate')).toBeVisible();

  // V opens the picker for the open message: type to filter, Enter to move.
  await row('Dogwood estimate').click();
  await page.keyboard.press('v');
  const picker = page.getByTestId('mail-move-picker');
  await expect(picker.getByRole('heading', { name: 'Move to folder' })).toBeVisible();
  const combo = picker.getByRole('combobox', { name: 'Folder' });
  await expect(combo).toBeFocused();
  // The folders on offer; New folder… is always last.
  const options = picker.getByRole('option').filter({ hasNotText: /^New folder/ });
  // The Inbox the message is in is not offered.
  await expect(options.filter({ hasText: /^Inbox$/ })).toHaveCount(0);
  await combo.fill('rec');
  await expect(options.locator('.mail-move-picker-name')).toHaveText(['Receipts']);
  await expect(options.first()).toHaveAttribute('aria-selected', 'true');
  await combo.press('Enter');
  await expect(picker).toHaveCount(0);
  await expect(rows).toHaveCount(0);

  // Each folder now holds what was moved there.
  await side.folder('Projects').click();
  await expect(row('Alder report')).toBeVisible();
  await expect(rows).toHaveCount(1);
  await side.folder('Receipts').click();
  await expect(rows).toHaveCount(3);

  // From the bulk bar, the picker moves the selected rows; arrow keys choose.
  await page.keyboard.press('ControlOrMeta+a');
  await page.getByTestId('mail-bulk-bar').getByRole('button', { name: 'Move to folder' }).click();
  await expect(picker.getByRole('heading', { name: 'Move 3 selected to folder' })).toBeVisible();
  await combo.fill('proj');
  await expect(options.locator('.mail-move-picker-name')).toHaveText(['Projects']);
  await combo.press('ArrowDown');
  await combo.press('ArrowUp');
  await combo.press('Enter');
  await expect(rows).toHaveCount(0);
  await side.folder('Projects').click();
  await expect(rows).toHaveCount(4);

  // Without a pointer, a folder's own menu takes the selected rows.
  await row('Alder report').click();
  await row('Beech notes').click({ modifiers: ['ControlOrMeta'] });
  // The folder they are in does not offer to take them back.
  await expect((await side.actions('Projects')).getByRole('menuitem', { name: /selected here/ })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await side.nav.getByRole('button', { name: 'Folder actions for Receipts', exact: true }).focus();
  await page.keyboard.press('Enter');
  const menu = page.getByRole('menu', { name: 'Folder actions for Receipts', exact: true });
  const moveHere = menu.getByRole('menuitem', { name: 'Move 2 selected here' });
  await expect(moveHere).toBeVisible();
  await moveHere.focus();
  await page.keyboard.press('Enter');
  await expect(menu).toBeHidden();
  await expect(rows).toHaveCount(2);
  await expect(row('Alder report')).toHaveCount(0);
  await side.folder('Receipts').click();
  await expect(row('Alder report')).toBeVisible();
  await expect(row('Beech notes')).toBeVisible();
});

test('the Move picker offers only real targets, puts the last folder used first, and makes a new folder to move into', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, { mail_mark_read_delay: 'manual', mail_conversation_grouping: false });
  await fakeMail.createMailbox('Projects');
  await fakeMail.createMailbox('Receipts');
  await fakeMail.deliverMessage({
    from: 'Rowan Park <rowan@grove.example>',
    to: [fakeMail.username],
    subject: 'Alder report',
    body: 'About the alder report.',
    headers: { 'Message-ID': '<picker-recent-0@grove.example>' },
    date: hoursAgo(3),
  });
  await fakeMail.deliverMessage({
    from: 'Maya Lin <maya@pine.example>',
    to: [fakeMail.username],
    subject: 'Beech notes',
    body: 'About the beech notes.',
    headers: { 'Message-ID': '<picker-recent-1@pine.example>' },
    date: hoursAgo(2),
  });
  await fakeMail.deliverMessage({
    from: 'Sora Chen <sora@birch.example>',
    to: [fakeMail.username],
    subject: 'Cedar invoice',
    body: 'About the cedar invoice.',
    headers: { 'Message-ID': '<picker-recent-2@birch.example>' },
    date: hoursAgo(1),
  });
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  await page.goto('/mail');
  const side = sidebar(page);
  const listPane = page.getByTestId('mail-list-pane');
  const rows = listPane.locator('.mail-message-row');
  const row = (subject: string) => listPane.locator('.mail-message-row', { hasText: subject });
  const picker = page.getByTestId('mail-move-picker');
  const combo = picker.getByRole('combobox', { name: 'Folder' });
  const folderOptions = picker.getByRole('option').filter({ hasNotText: /^New folder/ });
  await expect(rows).toHaveCount(3);

  // From Inbox: no Inbox, Drafts or Sent, though the account has them.
  // Folders read A to Z, then New folder….
  await expect(side.folder('Drafts')).toBeVisible();
  await expect(side.folder('Sent')).toBeVisible();
  await row('Alder report').click();
  await page.keyboard.press('v');
  await expect(combo).toBeFocused();
  await expect(folderOptions.first()).toBeVisible();
  for (const name of ['Inbox', 'Drafts', 'Sent', 'Snoozed']) {
    await expect(picker.getByRole('option', { name, exact: true })).toHaveCount(0);
  }
  const names = await folderOptions.allTextContents();
  expect(names.indexOf('Projects')).toBeLessThan(names.indexOf('Receipts'));
  await expect(picker.getByRole('option').last()).toHaveText('New folder…');
  await picker.getByRole('option', { name: 'Receipts' }).click();
  await expect(row('Alder report')).toHaveCount(0);

  // The folder used last leads the list, under Recent.
  await row('Beech notes').click();
  await page.keyboard.press('v');
  await expect(picker.getByRole('group', { name: 'Recent' }).getByRole('option')).toHaveText(['Receipts']);
  await expect(picker.getByRole('option').first()).toHaveText('Receipts');
  await expect(picker.getByRole('option').first()).toHaveAttribute('aria-selected', 'true');

  // New folder… takes the typed name, makes the folder and moves the mail in.
  await combo.fill('Taxes');
  await expect(folderOptions).toHaveCount(0);
  await expect(picker.getByRole('status')).toHaveText('No folder matches.');
  await expect(picker.getByRole('option')).toHaveText(['New folder “Taxes”…']);
  await combo.press('Enter');
  await expect(picker.getByRole('heading', { name: 'Move to a new folder' })).toBeVisible();
  const name = picker.getByRole('textbox', { name: 'Folder name' });
  await expect(name).toHaveValue('Taxes');
  await expect(name).toBeFocused();
  await picker.getByRole('button', { name: 'Create and move' }).click();
  await expect(picker).toHaveCount(0);
  await expect(row('Beech notes')).toHaveCount(0);
  await side.folder('Taxes').click();
  await expect(row('Beech notes')).toBeVisible();
  await expect(rows).toHaveCount(1);
});

test('places folder chevrons on the left aligned with the account chevron and toggles branches on double-click', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, { mail_conversation_grouping: false });
  await fakeMail.createMailbox('INBOX/VIP');
  await fakeMail.createMailbox('Projects');
  await fakeMail.createMailbox('Projects/2026');
  await fakeMail.createMailbox('Projects/2026/Q1');
  await fakeMail.deliverMessage({ mailbox: 'INBOX', subject: 'Welcome inbox', body: 'Hello.' });
  await fakeMail.deliverMessage({ mailbox: 'Projects', subject: 'Project overview', body: 'Overview.' });
  await fakeMail.deliverMessage({ mailbox: 'Projects/2026', subject: 'Annual roadmap', body: 'Plan.' });
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  await page.goto('/mail');
  const side = sidebar(page);
  const listPane = page.getByTestId('mail-list-pane');
  const accountToggle = side.nav.locator('.mail-account-toggle');
  const inboxBtn = side.folder('Inbox');
  const sentBtn = side.folder('Sent');
  const projectsBtn = side.folder('Projects');
  const expandInbox = side.nav.getByRole('button', { name: 'Expand Inbox', exact: true });
  const expandProjects = side.nav.getByRole('button', { name: 'Expand Projects', exact: true });

  await expect(expandInbox).toBeVisible();
  await expect(expandProjects).toBeVisible();
  // Folders without subfolders show no chevron button.
  await expect(side.nav.getByRole('button', { name: /^(Expand|Collapse) Sent$/ })).toHaveCount(0);
  await expect(side.nav.getByRole('button', { name: /^(Expand|Collapse) Trash$/ })).toHaveCount(0);

  // Inbox and top-level folder chevrons sit on the left of their rows, aligned with the account chevron.
  const accountChevronBox = await accountToggle.locator('svg').first().boundingBox();
  const inboxChevronBox = await expandInbox.locator('svg').boundingBox();
  const projectsChevronBox = await expandProjects.locator('svg').boundingBox();
  const inboxBtnBox = await inboxBtn.boundingBox();
  const sentBtnBox = await sentBtn.boundingBox();
  const projectsBtnBox = await projectsBtn.boundingBox();
  expect(accountChevronBox).not.toBeNull();
  expect(inboxChevronBox).not.toBeNull();
  expect(projectsChevronBox).not.toBeNull();
  expect(inboxBtnBox).not.toBeNull();
  expect(sentBtnBox).not.toBeNull();
  expect(projectsBtnBox).not.toBeNull();

  expect(inboxChevronBox!.x).toBeLessThan(inboxBtnBox!.x);
  expect(projectsChevronBox!.x).toBeLessThan(projectsBtnBox!.x);
  expect(Math.abs(inboxChevronBox!.x - accountChevronBox!.x)).toBeLessThanOrEqual(2);
  expect(Math.abs(projectsChevronBox!.x - accountChevronBox!.x)).toBeLessThanOrEqual(2);
  // Leaf folders keep a matching spacer so folder buttons stay aligned.
  expect(Math.abs(sentBtnBox!.x - inboxBtnBox!.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(projectsBtnBox!.x - inboxBtnBox!.x)).toBeLessThanOrEqual(1);

  // Single-clicking Projects opens it without expanding its subfolders.
  await projectsBtn.click();
  await expect(listPane.getByRole('button', { name: /Project overview/ })).toBeVisible();
  await expect(expandProjects).toHaveAttribute('aria-expanded', 'false');
  await expect(side.folder('2026')).toBeHidden();

  // Double-clicking Projects expands it while keeping it open.
  await projectsBtn.dblclick();
  const collapseProjects = side.nav.getByRole('button', { name: 'Collapse Projects', exact: true });
  await expect(collapseProjects).toHaveAttribute('aria-expanded', 'true');
  const child2026 = side.folder('2026');
  await expect(child2026).toBeVisible();
  await expect(listPane.getByRole('button', { name: /Project overview/ })).toBeVisible();

  // Nested subfolder chevron is also on the left of its row and indented beneath its parent.
  const expand2026 = side.nav.getByRole('button', { name: 'Expand 2026', exact: true });
  await expect(expand2026).toBeVisible();
  const childChevronBox = await expand2026.locator('svg').boundingBox();
  const childBtnBox = await child2026.boundingBox();
  expect(childChevronBox).not.toBeNull();
  expect(childBtnBox).not.toBeNull();
  expect(childChevronBox!.x).toBeLessThan(childBtnBox!.x);
  expect(childChevronBox!.x).toBeGreaterThan(projectsChevronBox!.x);

  // Modifier + double-click does not toggle the branch.
  await projectsBtn.dblclick({ modifiers: ['Shift'] });
  await expect(collapseProjects).toHaveAttribute('aria-expanded', 'true');
  await expect(child2026).toBeVisible();

  // Clicking into a child folder then double-clicking its expanded parent collapses the parent cleanly.
  await child2026.click();
  await expect(listPane.getByRole('button', { name: /Annual roadmap/ })).toBeVisible();
  await projectsBtn.dblclick();
  await expect(expandProjects).toHaveAttribute('aria-expanded', 'false');
  await expect(child2026).toBeHidden();
  await expect(listPane.getByRole('button', { name: /Project overview/ })).toBeVisible();

  // Double-clicking Inbox expands and collapses its subfolder too.
  await inboxBtn.dblclick();
  await expect(side.nav.getByRole('button', { name: 'Collapse Inbox', exact: true })).toHaveAttribute('aria-expanded', 'true');
  await expect(side.folder('VIP')).toBeVisible();
  await inboxBtn.dblclick();
  await expect(expandInbox).toHaveAttribute('aria-expanded', 'false');
  await expect(side.folder('VIP')).toBeHidden();
});

test('opens the shared folder actions on right-click with protected guards and Shift+right-click escape hatch', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, {
    mail_mark_read_delay: 'manual',
    mail_conversation_grouping: false,
  });
  await fakeMail.createMailbox('Projects');
  await fakeMail.createMailbox('Receipts');
  await seedInbox(fakeMail, ['Oak memo', 'Pine memo']);
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  await page.goto('/mail');
  const side = sidebar(page);
  const listPane = page.getByTestId('mail-list-pane');
  const rows = listPane.locator('.mail-message-row');
  await expect(rows).toHaveCount(2);

  const projectsBtn = side.folder('Projects');
  const projectsRow = page.getByTestId('mail-sidebar').locator('.mail-folder-row', { hasText: 'Projects' });
  await expect(projectsBtn).toBeVisible();

  // Shift+right-click lets the browser's native context menu through without opening Outpost's menu.
  await projectsBtn.click({ button: 'right', modifiers: ['Shift'] });
  await expect(page.getByRole('menu', { name: 'Folder actions for Projects', exact: true })).toHaveCount(0);
  expect(
    await projectsBtn.evaluate((el) =>
      el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, shiftKey: true })),
    ),
  ).toBe(true);

  // Right-clicking a custom folder shows the exact same actions as its ⋯ menu, marks the row, and restores focus on Escape.
  const dotMenu = await side.actions('Projects');
  const dotLabels = await dotMenu.getByRole('menuitem').allTextContents();
  await page.keyboard.press('Escape');
  await expect(dotMenu).toBeHidden();

  const ctxMenu = await side.contextActions('Projects');
  await expect(projectsRow).toHaveAttribute('data-menu-target', '');
  expect(await ctxMenu.getByRole('menuitem').allTextContents()).toEqual(dotLabels);
  expect(dotLabels).toEqual(['New folder inside', 'Rename', 'Delete permanently']);
  await page.keyboard.press('Escape');
  await expect(ctxMenu).toBeHidden();
  await expect(projectsRow).not.toHaveAttribute('data-menu-target');
  await expect(projectsBtn).toBeFocused();

  // Protected folders offer only New folder inside via right-click (matching ⋯);
  // empty Trash also shows Empty Trash disabled.
  for (const special of ['Inbox', 'Sent']) {
    const menu = await side.contextActions(special);
    await expect(menu.getByRole('menuitem')).toHaveText(['New folder inside']);
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
  }
  const emptyTrashCtx = await side.contextActions('Trash');
  await expect(emptyTrashCtx.getByRole('menuitem')).toHaveText(['New folder inside', 'Empty Trash']);
  await expect(emptyTrashCtx.getByRole('menuitem', { name: 'Empty Trash' })).toHaveAttribute('aria-disabled', 'true');
  await page.keyboard.press('Escape');
  await expect(emptyTrashCtx).toBeHidden();

  // Creating a subfolder and renaming a folder work directly from the right-click menu.
  const dialog = page.getByTestId('mail-folder-dialog');
  const name = dialog.getByRole('textbox', { name: 'Folder name' });

  await (await side.contextActions('Projects')).getByRole('menuitem', { name: 'New folder inside' }).click();
  await expect(dialog.getByRole('heading', { name: 'New folder in “Projects”' })).toBeVisible();
  await expect(name).toBeFocused();
  await name.fill('Specs');
  await dialog.getByRole('button', { name: 'Create' }).click();
  await expect(dialog).toHaveCount(0);
  await projectsBtn.dblclick();
  await expect(side.folder('Specs')).toBeVisible();

  await (await side.contextActions('Specs')).getByRole('menuitem', { name: 'Rename' }).click();
  await expect(name).toHaveValue('Specs');
  await expect(name).toBeFocused();
  await name.fill('Designs');
  await dialog.getByRole('button', { name: 'Rename' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(side.folder('Designs')).toBeVisible();
  await expect(side.folder('Specs')).toHaveCount(0);

  // Right-clicking another folder while messages are selected offers Move N selected here.
  await side.folder('Inbox').click();
  await expect(rows).toHaveCount(2);
  await listPane.locator('.mail-message-row', { hasText: 'Oak memo' }).click();
  await listPane.locator('.mail-message-row', { hasText: 'Pine memo' }).click({ modifiers: ['ControlOrMeta'] });
  const receiptsMenu = await side.contextActions('Receipts');
  await receiptsMenu.getByRole('menuitem', { name: 'Move 2 selected here' }).click();
  await expect(receiptsMenu).toBeHidden();
  await expect(rows).toHaveCount(0);
  await side.folder('Receipts').click();
  await expect(rows).toHaveCount(2);
});

test('empties Trash and Spam from the folder view button, ⋯ menu, and right-click menu with confirmation counts', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, {
    mail_mark_read_delay: 'manual',
    mail_conversation_grouping: false,
  });
  await fakeMail.createMailbox('Junk', { specialUse: ['\\Junk'] });
  await fakeMail.deliverMessage({ mailbox: 'INBOX', subject: 'Keep inbox mail', body: 'Inbox stays.' });
  await fakeMail.deliverMessage({ mailbox: 'Trash', subject: 'Trashed memo 1', body: 'Trash 1.' });
  await fakeMail.deliverMessage({ mailbox: 'Trash', subject: 'Trashed memo 2', body: 'Trash 2.' });
  await fakeMail.deliverMessage({ mailbox: 'Junk', subject: 'Spam pitch 1', body: 'Spam 1.' });
  await fakeMail.deliverMessage({ mailbox: 'Junk', subject: 'Spam pitch 2', body: 'Spam 2.' });
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  await page.goto('/mail');
  const side = sidebar(page);
  const listPane = page.getByTestId('mail-list-pane');
  const rows = listPane.locator('.mail-message-row');
  const dialog = page.getByTestId('mail-folder-dialog');
  const emptyBar = page.getByTestId('mail-empty-folder-bar');

  // Inbox has no Empty button or menu entry.
  await expect(rows).toHaveCount(1);
  await expect(emptyBar).toHaveCount(0);
  const inboxMenu = await side.actions('Inbox');
  await expect(inboxMenu.getByRole('menuitem', { name: /Empty/ })).toHaveCount(0);
  await page.keyboard.press('Escape');

  // 1. Open Spam view: the Empty Spam button appears with the message count.
  //    Canceling leaves Spam intact; confirming deletes Spam permanently without moving to Trash.
  await side.folder('Spam').click();
  await expect(rows).toHaveCount(2);
  await expect(emptyBar).toBeVisible();
  await expect(emptyBar).toContainText('2 messages in Spam');
  await emptyBar.getByRole('button', { name: 'Empty Spam' }).click();
  await expect(dialog).toHaveAttribute('role', 'alertdialog');
  await expect(dialog.getByRole('heading', { name: 'Empty Spam?' })).toBeVisible();
  await expect(dialog).toContainText('Permanently delete all 2 messages in Spam?');
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(rows).toHaveCount(2);

  // Confirm via the view button; once the in-view button unmounts, focus lands on the Spam sidebar item rather than body.
  await emptyBar.getByRole('button', { name: 'Empty Spam' }).click();
  await dialog.getByRole('button', { name: 'Empty Spam' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(rows).toHaveCount(0);
  await expect(emptyBar).toHaveCount(0);
  await expect(side.folder('Spam')).toBeFocused();

  // Empty Spam is now disabled in both ⋯ and right-click menus.
  const spamDot = await side.actions('Spam');
  await expect(spamDot.getByRole('menuitem', { name: 'Empty Spam' })).toHaveAttribute('aria-disabled', 'true');
  await page.keyboard.press('Escape');
  const spamCtx = await side.contextActions('Spam');
  await expect(spamCtx.getByRole('menuitem', { name: 'Empty Spam' })).toHaveAttribute('aria-disabled', 'true');
  await page.keyboard.press('Escape');

  // Trash still holds only its original 2 messages (Empty Spam never moved Spam to Trash).
  await side.folder('Trash').click();
  await expect(rows).toHaveCount(2);
  await expect(emptyBar).toContainText('2 messages in Trash');

  // 2. Empty Trash from its right-click context menu.
  const trashCtx = await side.contextActions('Trash');
  await expect(trashCtx.getByRole('menuitem', { name: 'Empty Trash' })).not.toHaveAttribute('aria-disabled', 'true');
  await trashCtx.getByRole('menuitem', { name: 'Empty Trash' }).click();
  await expect(dialog.getByRole('heading', { name: 'Empty Trash?' })).toBeVisible();
  await expect(dialog).toContainText('Permanently delete all 2 messages in Trash?');
  await dialog.getByRole('button', { name: 'Empty Trash' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(rows).toHaveCount(0);
  await expect(emptyBar).toHaveCount(0);

  // 3. Deliver 1 new message to Trash, sync, and empty it via the ⋯ menu.
  await fakeMail.deliverMessage({ mailbox: 'Trash', subject: 'Late arrival', body: 'Arrived after empty.' });
  await listPane.getByRole('button', { name: 'Sync now' }).click();
  await expect(rows).toHaveCount(1);
  await expect(listPane.getByRole('button', { name: /Late arrival/ })).toBeVisible();
  await expect(emptyBar).toContainText('1 message in Trash');

  const trashDot = await side.actions('Trash');
  await trashDot.getByRole('menuitem', { name: 'Empty Trash' }).click();
  await expect(dialog).toContainText('Permanently delete 1 message in Trash?');
  await dialog.getByRole('button', { name: 'Empty Trash' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(rows).toHaveCount(0);
  await expect(emptyBar).toHaveCount(0);

  // Inbox remained untouched throughout.
  await side.folder('Inbox').click();
  await expect(rows).toHaveCount(1);
  await expect(listPane.getByRole('button', { name: /Keep inbox mail/ })).toBeVisible();
});

test('drags mail onto Starred, Spam, Trash, and folders across accounts with mixed-account folder refusal', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, {
    mail_mark_read_delay: 'manual',
    mail_conversation_grouping: false,
  });

  const workUser = 'work@example.test';
  const workPass = 'work-drag-pw';
  await fakeMail.addAccount(workUser, workPass);
  await fakeMail.createMailbox('Junk', { specialUse: ['\\Junk'] });
  await fakeMail.createMailbox('Projects');
  await fakeMail.createMailbox('Junk', { username: workUser, specialUse: ['\\Junk'] });
  await fakeMail.createMailbox('Trash', { username: workUser, specialUse: ['\\Trash'] });
  await fakeMail.createMailbox('Clients', { username: workUser });

  const personalSubjects = ['Personal report', 'Personal spam', 'Personal trash', 'Personal keep'];
  for (const [index, subject] of personalSubjects.entries()) {
    await fakeMail.deliverMessage({
      from: 'Rowan Park <rowan@grove.example>',
      to: [fakeMail.username],
      subject,
      body: `Personal body for ${subject}.`,
      headers: { 'Message-ID': `<drag-personal-${index}@grove.example>` },
      date: hoursAgo(index + 1),
    });
  }

  const workSubjects = ['Work brief', 'Work spam', 'Work trash'];
  for (const [index, subject] of workSubjects.entries()) {
    await fakeMail.deliverMessage({
      username: workUser,
      from: 'Morgan Lee <morgan@acme.example>',
      to: [workUser],
      subject,
      body: `Work body for ${subject}.`,
      headers: { 'Message-ID': `<drag-work-${index}@acme.example>` },
      date: hoursAgo(index + 10),
    });
  }

  await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Personal',
    color: '#3b82f6',
  });
  await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Work',
    email: workUser,
    username: workUser,
    password: workPass,
    color: '#10b981',
  });

  await page.goto('/mail');
  const side = sidebar(page);
  const listPane = page.getByTestId('mail-list-pane');
  const rows = listPane.locator('.mail-message-row');
  const row = (subject: string) => listPane.locator('.mail-message-row', { hasText: subject });
  const flaggedNav = side.unifiedItem('Starred');
  const personalProjects = side.accountFolder('Personal', 'Projects');
  const personalSpam = side.accountFolder('Personal', 'Spam');
  const personalTrash = side.accountFolder('Personal', 'Trash');
  const personalSent = side.accountFolder('Personal', 'Sent');
  const personalDrafts = side.accountFolder('Personal', 'Drafts');
  const workSpam = side.accountFolder('Work', 'Spam');
  const workTrash = side.accountFolder('Work', 'Trash');

  // With two accounts connected, Mail opens in All Inboxes showing all 7 messages;
  // expand both accounts so their folders are drop targets.
  await expect(rows).toHaveCount(7);
  await side.nav.locator('.mail-account-group', { hasText: 'Personal' }).locator('> .mail-account-toggle').click();
  await side.nav.locator('.mail-account-group', { hasText: 'Work' }).locator('> .mail-account-toggle').click();
  await expect(personalProjects).toBeVisible();
  await expect(personalSpam).toBeVisible();
  await expect(workSpam).toBeVisible();

  // 1. Drag a mixed-account selection onto Starred: stars both without moving them.
  await row('Personal report').click();
  await row('Work brief').click({ modifiers: ['ControlOrMeta'] });
  await dragOnto(page, row('Personal report'), flaggedNav, { dropHost: flaggedNav });
  await expect(rows).toHaveCount(7);
  await expect(row('Personal report').getByLabel('Starred')).toBeVisible();
  await expect(row('Work brief').getByLabel('Starred')).toBeVisible();
  await flaggedNav.click();
  await expect(rows).toHaveCount(2);
  await expect(row('Personal report')).toBeVisible();
  await expect(row('Work brief')).toBeVisible();
  // Already in Starred: hovering Starred is a no-op.
  await dragOnto(page, row('Personal report'), flaggedNav, { dropHost: flaggedNav, expectedDrop: null });

  // Return to All Inboxes.
  await side.unifiedItem('All Inboxes').click();
  await expect(rows).toHaveCount(7);

  // 2. Mixed-account selection dropped on a regular folder is refused as a whole with an invalid cue and toast.
  await row('Personal report').click();
  await row('Work brief').click({ modifiers: ['ControlOrMeta'] });
  await dragOnto(page, row('Personal report'), personalProjects, { expectedDrop: 'invalid', drop: true });
  const mixedToast = page.getByTestId('toast').filter({ hasText: 'Can’t move to Projects' });
  await expect(mixedToast).toContainText('These messages are from different accounts. Projects only takes mail from Personal.');
  // Unrelated multi-line error/detail toasts keep normal wrapping rather than single-line truncation.
  await expect(mixedToast).not.toHaveAttribute('data-structured-title');
  await expect(mixedToast.locator('.toast-title')).not.toHaveAttribute('data-truncated');
  await expect(mixedToast.locator('.toast-detail')).toHaveCSS('white-space', 'normal');
  await mixedToast.locator('.toast-close').click();
  await expect(mixedToast).toHaveCount(0);
  await expect(rows).toHaveCount(7);

  // 3. Dragging an unselected single message from another account onto Personal's Projects is also refused.
  await dragOnto(page, row('Work spam'), personalProjects, { expectedDrop: 'invalid', drop: true });
  const crossToast = page.getByTestId('toast').filter({ hasText: 'Mail can’t move between accounts.' });
  await expect(crossToast).toContainText('Projects only takes mail from Personal.');
  await crossToast.locator('.toast-close').click();
  await expect(crossToast).toHaveCount(0);
  await expect(rows).toHaveCount(7);

  // 4. Dragging an unselected row from Personal onto Personal's Projects moves only that row,
  //    even while a mixed selection is active.
  await dragOnto(page, row('Personal keep'), personalProjects);
  await expect(row('Personal keep')).toHaveCount(0);
  await expect(rows).toHaveCount(6);
  await personalProjects.click();
  await expect(rows).toHaveCount(1);
  await expect(row('Personal keep')).toBeVisible();

  // Unsupported move targets (Drafts, Sent) stay no-ops.
  await side.unifiedItem('All Inboxes').click();
  await expect(rows).toHaveCount(6);
  await dragOnto(page, row('Personal report'), personalDrafts, { expectedDrop: null });
  await dragOnto(page, row('Personal report'), personalSent, { expectedDrop: null });

  // 5. Drag a mixed-account selection onto Spam: each message goes to its own account's Spam,
  //    is marked read, unpinned, and offers Undo.
  await row('Personal spam').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Pin', exact: true }).click();
  await expect(row('Personal spam')).toHaveAttribute('data-pinned', 'true');
  await row('Personal spam').click();
  await row('Work spam').click({ modifiers: ['ControlOrMeta'] });
  await dragOnto(page, row('Personal spam'), personalSpam);
  await expect(row('Personal spam')).toHaveCount(0);
  await expect(row('Work spam')).toHaveCount(0);
  await expect(rows).toHaveCount(4);
  const spamToast = page.getByTestId('toast').filter({ hasText: 'Moved 2 messages to Spam' });
  await expect(spamToast).toBeVisible();
  await expect(spamToast.getByRole('button', { name: 'Undo' })).toBeVisible();

  await personalSpam.click();
  await expect(rows).toHaveCount(1);
  await expect(row('Personal spam')).toBeVisible();
  await expect(row('Personal spam')).toHaveAttribute('data-unread', 'false');
  await expect(row('Personal spam')).not.toHaveAttribute('data-pinned');
  await expect(row('Work spam')).toHaveCount(0);

  await workSpam.click();
  await expect(rows).toHaveCount(1);
  await expect(row('Work spam')).toBeVisible();
  await expect(row('Work spam')).toHaveAttribute('data-unread', 'false');
  await expect(row('Personal spam')).toHaveCount(0);

  // 6. Drag a mixed-account selection onto Trash: each message goes to its own account's Trash with Undo.
  await side.unifiedItem('All Inboxes').click();
  await expect(rows).toHaveCount(4);
  await row('Personal trash').click();
  await row('Work trash').click({ modifiers: ['ControlOrMeta'] });
  await dragOnto(page, row('Work trash'), workTrash);
  await expect(row('Personal trash')).toHaveCount(0);
  await expect(row('Work trash')).toHaveCount(0);
  await expect(rows).toHaveCount(2);
  const trashToast = page.getByTestId('toast').filter({ hasText: 'Moved 2 messages to Trash' });
  await expect(trashToast).toBeVisible();
  await expect(trashToast.getByRole('button', { name: 'Undo' })).toBeVisible();

  await personalTrash.click();
  await expect(rows).toHaveCount(1);
  await expect(row('Personal trash')).toBeVisible();
  await expect(row('Work trash')).toHaveCount(0);
  // Already in Trash: hovering Trash on either account is a no-op.
  await dragOnto(page, row('Personal trash'), personalTrash, { expectedDrop: null });
  await dragOnto(page, row('Personal trash'), workTrash, { expectedDrop: null });

  await workTrash.click();
  await expect(rows).toHaveCount(1);
  await expect(row('Work trash')).toBeVisible();
  await expect(row('Personal trash')).toHaveCount(0);

  // 7. Dragging a single message onto Trash names the moved subject and offers Undo.
  await side.unifiedItem('All Inboxes').click();
  await expect(rows).toHaveCount(2);
  await dragOnto(page, row('Personal report'), personalTrash);
  await expect(row('Personal report')).toHaveCount(0);
  const singleTrashToast = page.locator('[data-testid="toast"]:not([data-ending-style])').filter({ hasText: 'Moved "Personal report" to Trash' });
  await expect(singleTrashToast).toBeVisible();
  await singleTrashToast.getByRole('button', { name: 'Undo' }).click();
  await expect(row('Personal report')).toBeVisible();
});

test('ranks Suggested custom folders with reason tags, syncs Recent across reloads, reverts Undo, and keeps V -> Enter safe when async suggestions arrive late', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, {
    mail_mark_read_delay: 'manual',
    mail_conversation_grouping: false,
  });

  await fakeMail.createMailbox('Billing');
  await fakeMail.createMailbox('Engineering');
  await fakeMail.createMailbox('Roadmap');
  await fakeMail.createMailbox('Vendors');

  // Seed existing custom-folder contents for zero cold-start suggestions.
  await fakeMail.deliverMessage({
    mailbox: 'Roadmap',
    from: 'Alex Rivera <alex@roadmap.example>',
    to: [fakeMail.username],
    subject: 'Q4 Launch Plan',
    body: 'Initial roadmap draft.',
    headers: { 'Message-ID': '<sugg-seed-roadmap@roadmap.example>' },
    date: hoursAgo(20),
  });
  await fakeMail.deliverMessage({
    mailbox: 'Engineering',
    from: 'Digest Bot <digest@lists.example>',
    to: [fakeMail.username],
    subject: 'Weekly changelog',
    body: 'Engineering notes.',
    headers: {
      'Message-ID': '<sugg-seed-list@lists.example>',
      'List-Id': 'Engineering Digest <eng-digest.lists.example>',
    },
    date: hoursAgo(18),
  });

  // Inbox mail covering Same subject, Mailing list, Sender, Undo, and late-arrival safety.
  await fakeMail.deliverMessage({
    from: 'Priya Shah <priya@acme.example>',
    to: [fakeMail.username],
    subject: 'Re: Q4 Launch Plan',
    body: 'Updated milestones.',
    headers: {
      'Message-ID': '<sugg-inbox-multi@acme.example>',
      'List-Id': 'Engineering Digest <eng-digest.lists.example>',
    },
    date: hoursAgo(5),
  });
  await fakeMail.deliverMessage({
    from: 'Jordan Wu <jordan@billing.example>',
    to: [fakeMail.username],
    subject: 'October statement',
    body: 'Statement ready.',
    headers: { 'Message-ID': '<sugg-inbox-bill-1@billing.example>' },
    date: hoursAgo(4),
  });
  await fakeMail.deliverMessage({
    from: 'Jordan Wu <jordan@billing.example>',
    to: [fakeMail.username],
    subject: 'November statement',
    body: 'Statement ready.',
    headers: { 'Message-ID': '<sugg-inbox-bill-2@billing.example>' },
    date: hoursAgo(4),
  });
  await fakeMail.deliverMessage({
    from: 'Jordan Wu <jordan@billing.example>',
    to: [fakeMail.username],
    subject: 'December statement',
    body: 'Fresh statement never opened in picker yet.',
    headers: { 'Message-ID': '<sugg-inbox-bill-3@billing.example>' },
    date: hoursAgo(3),
  });
  await fakeMail.deliverMessage({
    from: 'Taylor Kim <taylor@unrelated.example>',
    to: [fakeMail.username],
    subject: 'Unrelated hello',
    body: 'Checking in.',
    headers: { 'Message-ID': '<sugg-inbox-plain@unrelated.example>' },
    date: hoursAgo(2),
  });
  await fakeMail.deliverMessage({
    from: 'Casey Patel <casey@undo.example>',
    to: [fakeMail.username],
    subject: 'Undo test email',
    body: 'Testing undo cleanup.',
    headers: { 'Message-ID': '<sugg-inbox-undo@undo.example>' },
    date: hoursAgo(1),
  });

  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  await page.goto('/mail');
  const side = sidebar(page);
  const listPane = page.getByTestId('mail-list-pane');
  const row = (subject: string) => listPane.locator('.mail-message-row', { hasText: subject });
  const picker = page.getByTestId('mail-move-picker');
  const combo = picker.getByRole('combobox', { name: 'Folder' });

  await expect(row('Re: Q4 Launch Plan')).toBeVisible();

  // 1. Zero cold-start Suggested section ranks Same subject before Mailing list and auto-highlights index 0 for V -> Enter.
  await row('Re: Q4 Launch Plan').click();
  await page.keyboard.press('v');
  const suggestedGroup = picker.getByRole('group', { name: 'Suggested' });
  await expect(suggestedGroup.getByRole('option')).toHaveCount(2);
  await expect(suggestedGroup.locator('.mail-move-picker-name')).toHaveText(['Roadmap', 'Engineering']);
  await expect(suggestedGroup.locator('.mail-move-picker-reason')).toHaveText(['Same subject', 'Mailing list']);
  await expect(picker.getByRole('option').first()).toHaveAttribute('aria-selected', 'true');
  await expect(picker.getByRole('option').first().locator('.mail-move-picker-name')).toHaveText('Roadmap');
  await combo.press('Enter');
  await expect(picker).toHaveCount(0);
  await expect(row('Re: Q4 Launch Plan')).toHaveCount(0);

  // 2. Manual move to Billing records SQLite history; reloading with cleared localStorage still shows Billing & Roadmap under cross-device Recent.
  await row('October statement').click();
  await page.keyboard.press('v');
  await picker.getByRole('option', { name: 'Billing' }).click();
  await expect(row('October statement')).toHaveCount(0);

  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await expect(row('Unrelated hello')).toBeVisible();

  // For an unrelated sender, cross-device Recent comes straight from SQLite (Billing newest, then Roadmap).
  await row('Unrelated hello').click();
  await page.keyboard.press('v');
  const recentGroup = picker.getByRole('group', { name: 'Recent' });
  await expect(recentGroup.locator('.mail-move-picker-name')).toHaveText(['Billing', 'Roadmap']);
  await page.keyboard.press('Escape');
  await expect(picker).toHaveCount(0);

  // For another message from Jordan Wu, Billing is Suggested (Sender) and deduplicated out of Recent (only Roadmap stays in Recent).
  await row('November statement').click();
  await page.keyboard.press('v');
  await expect(suggestedGroup.locator('.mail-move-picker-name')).toHaveText(['Billing']);
  await expect(suggestedGroup.locator('.mail-move-picker-reason')).toHaveText(['Sender']);
  await expect(recentGroup.locator('.mail-move-picker-name')).toHaveText(['Roadmap']);
  await page.keyboard.press('Escape');
  await expect(picker).toHaveCount(0);

  // 3. Late-arriving suggestions on a fresh uncached row must open immediately with cached Recent
  //    and NOT hijack highlight when the User pressed ArrowDown before suggestions resolved.
  let releaseSuggestions: (() => void) | null = null;
  let markSuggestionsRequested: (() => void) | null = null;
  const suggestionsRequested = new Promise<void>((resolve) => {
    markSuggestionsRequested = resolve;
  });
  const suggestionsGate = new Promise<void>((resolve) => {
    releaseSuggestions = resolve;
  });
  await page.route('**/api/v1/mail/folders/suggestions', async (route) => {
    markSuggestionsRequested?.();
    await suggestionsGate;
    await route.continue();
  });

  await row('December statement').click();
  await page.keyboard.press('v');
  await expect(combo).toBeFocused();
  await suggestionsRequested;
  // Before suggestions arrive: Suggested does not exist yet, while cached Recent is already visible.
  await expect(suggestedGroup).toHaveCount(0);
  await expect(recentGroup.locator('.mail-move-picker-name')).toHaveText(['Billing', 'Roadmap']);
  // Press ArrowDown off index 0 (Billing) onto Roadmap before suggestions resolve.
  await combo.press('ArrowDown');
  await expect(picker.locator('[role="option"][aria-selected="true"] .mail-move-picker-name')).toHaveText('Roadmap');

  // Release suggestions: Billing moves into Suggested at index 0, but highlight stays pinned on Roadmap!
  releaseSuggestions!();
  await expect(suggestedGroup.locator('.mail-move-picker-name')).toHaveText(['Billing']);
  await expect(picker.locator('[role="option"][aria-selected="true"] .mail-move-picker-name')).toHaveText('Roadmap');
  await page.unroute('**/api/v1/mail/folders/suggestions');
  await page.keyboard.press('Escape');
  await expect(picker).toHaveCount(0);

  // 4. Undo after a manual move to Vendors reverts the move and removes Vendors from Recent.
  await row('Undo test email').click();
  await page.keyboard.press('v');
  await picker.getByRole('option', { name: 'Vendors' }).click();
  await expect(row('Undo test email')).toHaveCount(0);
  const movedToast = page.locator('[data-testid="toast"]:not([data-ending-style])').filter({ hasText: 'Moved 1 message to Vendors' });
  await expect(movedToast).toBeVisible();
  await movedToast.getByRole('button', { name: 'Undo' }).click();
  await expect(row('Undo test email')).toBeVisible();

  await row('Unrelated hello').click();
  await page.keyboard.press('v');
  await expect(recentGroup.locator('.mail-move-picker-name')).toHaveText(['Billing', 'Roadmap']);
  await expect(recentGroup.getByRole('option', { name: 'Vendors' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await side.folder('Vendors').click();
  await expect(listPane.locator('.mail-message-row')).toHaveCount(0);
});
