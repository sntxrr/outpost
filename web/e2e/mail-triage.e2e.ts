import { admin, connectLocalBridgeMailAccount, expect, hoursAgo, post, searchIn, setPreferences, test, type FakeMailServer } from './instance';

test.use({ preSeedAdmin: true });

type Context = Parameters<typeof post>[0];

// Rebinds shortcuts the way Settings does: a PUT guarded by the preferences ETag.
async function setShortcuts(context: Context, origin: string, shortcuts: Record<string, string>) {
  const current = await context.request.get(origin + '/api/v1/me/preferences');
  await expect(current).toBeOK();
  const response = await context.request.put(origin + '/api/v1/me/preferences/shortcuts', {
    data: { shortcuts },
    headers: { Origin: origin, 'If-Match': current.headers()['etag']! },
  });
  await expect(response).toBeOK();
}

// Five unread Inbox messages, newest first. Every subject has an "e" in it, so
// typing "e" in the filter keeps all of them in view.
const subjects = ['Alder report', 'Beech notes', 'Cedar invoice', 'Dogwood estimate', 'Elm schedule'] as const;

async function seedInbox(fakeMail: FakeMailServer): Promise<Record<string, number>> {
  const uids: Record<string, number> = {};
  for (const [index, subject] of subjects.entries()) {
    const { uid } = await fakeMail.deliverMessage({
      from: 'Rowan Park <rowan@grove.example>',
      to: [fakeMail.username],
      subject,
      body: `About the ${subject.toLowerCase()}.`,
      headers: { 'Message-ID': `<triage-${index}@grove.example>` },
      date: hoursAgo(index + 1),
    });
    uids[subject] = uid;
  }
  return uids;
}

test('triages with the keyboard, shared selection and the bulk bar', async ({ page, context, origin, fakeMail }) => {
  await post(context, origin, '/auth/setup', admin);
  // Archive moves to "y" instead of "e": shortcuts are customizable.
  await setPreferences(context, origin, { mail_mark_read_delay: 'manual', mail_conversation_grouping: false });
  await setShortcuts(context, origin, { 'mail.archive': 'y' });
  const uids = await seedInbox(fakeMail);
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  const readingPane = page.getByTestId('mail-reading-pane');
  const row = (subject: string) => listPane.locator('.mail-message-row', { hasText: subject });
  const item = (subject: string) => listPane.locator('.mail-row-item', { hasText: subject });
  const openRow = listPane.locator('.mail-message-row[aria-current="true"]');
  const rows = listPane.locator('.mail-message-row');

  await expect(rows).toHaveCount(5);
  await expect(listPane.getByRole('checkbox')).toHaveCount(0);
  await row('Alder report').click();
  await expect(openRow).toContainText('Alder report');
  await expect(item('Alder report')).toHaveAttribute('data-selected', 'true');

  // Shortcuts stay quiet while typing in Workspace Header search.
  const searchBox = page.getByTestId('header-search-input');
  await searchBox.click();
  await searchBox.pressSequentially('ejy');
  await expect(searchBox).toHaveValue('ejy');
  await searchBox.press('Escape');
  await searchBox.press('Escape');
  await expect(rows).toHaveCount(5);
  await expect(openRow).toContainText('Alder report');
  await row('Alder report').click();

  // J and K move between messages.
  await page.keyboard.press('j');
  await expect(openRow).toContainText('Beech notes');
  await page.keyboard.press('k');
  await expect(openRow).toContainText('Alder report');
  await expect(readingPane.getByRole('heading', { name: 'Alder report' })).toBeVisible();

  // S stars the open message, locally and on the server, switching the toolbar Star from outline to filled.
  const starBtn = readingPane.getByRole('button', { name: 'Star', exact: true });
  await expect(starBtn).toHaveAttribute('aria-pressed', 'false');
  await expect(starBtn.locator('svg')).toHaveCSS('fill', 'none');
  await page.keyboard.press('s');
  await expect(starBtn).toHaveAttribute('aria-pressed', 'true');
  await expect(starBtn.locator('svg')).not.toHaveCSS('fill', 'none');
  await expect(item('Alder report').getByLabel('Starred')).toBeVisible();
  await expect(item('Alder report').getByLabel('Starred')).not.toHaveCSS('fill', 'none');
  await expect.poll(async () => (await fakeMail.messageFlags(uids['Alder report']!)).flags).toContain('\\Flagged');

  // U marks it read.
  await expect(row('Alder report')).toHaveAttribute('data-unread', 'true');
  await page.keyboard.press('u');
  await expect(row('Alder report')).toHaveAttribute('data-unread', 'false');
  await expect.poll(async () => (await fakeMail.messageFlags(uids['Alder report']!)).flags).toContain('\\Seen');

  // E is now Y: E does nothing, Y archives and opens the next message.
  await page.keyboard.press('e');
  await expect(rows).toHaveCount(5);
  await page.keyboard.press('y');
  await expect(row('Alder report')).toHaveCount(0);
  await expect(rows).toHaveCount(4);
  await expect(openRow).toContainText('Beech notes');

  // # moves to Trash and opens the next message.
  await page.keyboard.press('#');
  await expect(row('Beech notes')).toHaveCount(0);
  await expect(openRow).toContainText('Cedar invoice');
  await expect(
    page.locator('[data-testid="toast"]:not([data-ending-style])').filter({ hasText: 'Moved "Beech notes" to Trash' }),
  ).toBeVisible();

  // Shift+Click selects the range from the open/anchored row without changing the reading pane.
  const bulkBar = page.getByTestId('mail-bulk-bar');
  await expect(bulkBar).toHaveCount(0);
  await row('Elm schedule').click({ modifiers: ['Shift'] });
  await expect(bulkBar).toContainText('3 selected');
  await expect(readingPane.getByRole('heading', { name: 'Cedar invoice' })).toBeVisible();
  for (const subject of ['Cedar invoice', 'Dogwood estimate', 'Elm schedule']) {
    await expect(item(subject)).toHaveAttribute('data-selected', 'true');
  }

  // The bulk bar acts on every selected row.
  await bulkBar.getByRole('button', { name: 'Mark read', exact: true }).click();
  for (const subject of ['Cedar invoice', 'Dogwood estimate', 'Elm schedule']) {
    await expect(row(subject)).toHaveAttribute('data-unread', 'false');
  }
  await expect.poll(async () => (await fakeMail.messageFlags(uids['Elm schedule']!)).flags).toContain('\\Seen');

  // Clear, then Ctrl/Cmd+A selects all in view, then Trash: the Inbox empties.
  await bulkBar.getByRole('button', { name: 'Clear selection' }).click();
  await expect(bulkBar).toHaveCount(0);
  await page.keyboard.press('ControlOrMeta+a');
  await expect(bulkBar).toContainText('3 selected');
  await bulkBar.getByRole('button', { name: 'Trash', exact: true }).click();
  await expect(rows).toHaveCount(0);
  await expect(
    page.locator('[data-testid="toast"]:not([data-ending-style])').filter({ hasText: 'Moved 3 messages to Trash' }),
  ).toBeVisible();

  // The trashed messages wait in Trash, where Delete permanently is offered.
  const accountNav = page.getByTestId('mail-sidebar').getByRole('navigation', { name: 'Mail Accounts' });
  await accountNav.getByRole('button', { name: /^Trash\b/ }).click();
  await expect(rows).toHaveCount(4);
  await page.keyboard.press('ControlOrMeta+a');
  await expect(bulkBar).toContainText('4 selected');
  await bulkBar.getByRole('button', { name: 'Delete permanently', exact: true }).click();
  // It can't be undone, so it asks first.
  const confirm = page.getByTestId('mail-delete-confirm');
  await expect(confirm).toContainText('These 4 messages are deleted for good');
  await confirm.getByRole('button', { name: 'Delete permanently' }).click();
  await expect(rows).toHaveCount(0);

  // The archived message is in Archive, flagged and read.
  await accountNav.getByRole('button', { name: /^Archive\b/ }).click();
  await expect(rows).toHaveCount(1);
  await expect(row('Alder report')).toHaveAttribute('data-unread', 'false');
});

test('marks spam and not spam from the reader, and offers Delete forever only in Spam and Trash', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, { mail_mark_read_delay: 'manual', mail_conversation_grouping: false });
  await fakeMail.createMailbox('Junk', { specialUse: ['\\Junk'] });
  await fakeMail.deliverMessage({
    from: 'Prize Desk <win@prizes.example>',
    to: [fakeMail.username],
    subject: 'You won a canoe',
    body: 'Claim it now.',
    headers: { 'Message-ID': '<canoe@prizes.example>' },
    date: hoursAgo(2),
  });
  await fakeMail.deliverMessage({
    from: 'Rowan Park <rowan@grove.example>',
    to: [fakeMail.username],
    subject: 'Trail map',
    body: 'Attached is the map.',
    headers: { 'Message-ID': '<map@grove.example>' },
    date: hoursAgo(3),
  });
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  const readingPane = page.getByTestId('mail-reading-pane');
  const rows = listPane.locator('.mail-message-row');
  const openRow = listPane.locator('.mail-message-row[aria-current="true"]');
  const accountNav = page.getByTestId('mail-sidebar').getByRole('navigation', { name: 'Mail Accounts' });

  await expect(rows).toHaveCount(2);
  await rows.filter({ hasText: 'You won a canoe' }).click();
  await expect(openRow).toContainText('You won a canoe');
  const actions = readingPane.getByRole('toolbar', { name: 'Message actions' });
  // Wide reader: inline actions fit in priority order, while menu-only View source stays in More actions.
  await expect(actions.getByRole('button', { name: 'Archive' })).toBeVisible();
  await expect(actions.getByRole('button', { name: 'Move to folder' })).toBeVisible();
  await expect(actions.getByRole('button', { name: 'Spam', exact: true })).toBeVisible();
  await expect(actions.getByRole('button', { name: 'Print', exact: true })).toBeVisible();
  await expect(actions.getByRole('button', { name: 'View source', exact: true })).toHaveCount(0);
  await expect(actions.getByRole('button', { name: 'Delete permanently' })).toHaveCount(0);
  await expect(actions.getByRole('button', { name: 'Not spam' })).toHaveCount(0);
  await expect(actions.getByRole('button', { name: 'Move to Inbox' })).toHaveCount(0);
  await expect(actions.getByRole('button', { name: 'More actions' })).toBeVisible();

  // Spam from the reader moves it out and opens the next message.
  await actions.getByRole('button', { name: 'Spam', exact: true }).click();
  await expect(listPane.locator('.mail-message-row', { hasText: 'You won a canoe' })).toHaveCount(0);
  await expect(openRow).toContainText('Trail map');

  await accountNav.getByRole('button', { name: /^(Junk|Spam)\b/ }).click();
  await expect(rows).toHaveCount(1);
  await rows.first().click();
  // In Spam, Not spam takes Archive's place and Delete permanently is offered inline when wide.
  await expect(actions.getByRole('button', { name: 'Archive' })).toHaveCount(0);
  await expect(actions.getByRole('button', { name: 'Delete permanently', exact: true })).toBeVisible();

  // Not spam puts it back in the Inbox.
  await actions.getByRole('button', { name: 'Not spam' }).click();
  await expect(rows).toHaveCount(0);
  await accountNav.getByRole('button', { name: /^Inbox\b/ }).click();
  await expect(rows).toHaveCount(2);

  // Trash from the reader, then delete it for good from Trash.
  await listPane.locator('.mail-message-row', { hasText: 'You won a canoe' }).click();
  await actions.getByRole('button', { name: 'Trash', exact: true }).click();
  await expect(rows).toHaveCount(1);
  await accountNav.getByRole('button', { name: /^Trash\b/ }).click();
  await expect(rows).toHaveCount(1);
  await rows.first().click();
  await actions.getByRole('button', { name: 'Delete permanently' }).click();
  // Cancel keeps it; confirming deletes it.
  const confirm = page.getByTestId('mail-delete-confirm');
  await confirm.getByRole('button', { name: 'Cancel' }).click();
  await expect(confirm).toHaveCount(0);
  await expect(rows).toHaveCount(1);
  await actions.getByRole('button', { name: 'Delete permanently' }).click();
  await confirm.getByRole('button', { name: 'Delete permanently' }).click();
  await expect(rows).toHaveCount(0);
});

test('triages rows in All Inboxes and in search results', async ({ page, context, origin, fakeMail }) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, { mail_mark_read_delay: 'manual', mail_conversation_grouping: false });
  const uids = await seedInbox(fakeMail);
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  const rows = listPane.locator('.mail-message-row');
  const row = (subject: string) => listPane.locator('.mail-message-row', { hasText: subject });
  const unifiedNav = page.getByTestId('mail-sidebar').getByRole('navigation', { name: 'Unified views' });

  // Switch to the All Inboxes unified view and archive two rows via bulk selection.
  await unifiedNav.getByRole('button', { name: /^All Inboxes\b/ }).click();
  await expect(rows).toHaveCount(5);
  await row('Alder report').click();
  await row('Beech notes').click({ modifiers: ['ControlOrMeta'] });
  const bulkBar = page.getByTestId('mail-bulk-bar');
  await expect(bulkBar).toContainText('2 selected');
  await bulkBar.getByRole('button', { name: 'Archive', exact: true }).click();
  await expect(row('Alder report')).toHaveCount(0);
  await expect(row('Beech notes')).toHaveCount(0);
  await expect(rows).toHaveCount(3);

  // Search for a message and star it straight from the search results context menu.
  await searchIn(page, 'mail', 'invoice');
  await expect(page.getByTestId('mail-search-results')).toBeVisible();
  await expect(row('Cedar invoice')).toBeVisible();
  await row('Cedar invoice').click({ button: 'right' });
  const menu = page.getByRole('menu').filter({ visible: true });
  await menu.getByRole('menuitem', { name: 'Star', exact: true }).click();
  await expect.poll(async () => (await fakeMail.messageFlags(uids['Cedar invoice']!)).flags).toContain('\\Flagged');
});

test('U in an open conversation marks it unread and keeps it unread', async ({ page, context, origin, fakeMail }) => {
  await post(context, origin, '/auth/setup', admin);
  // Grouped conversations, marked read as soon as they open.
  await setPreferences(context, origin, { mail_mark_read_delay: 'immediate', mail_conversation_grouping: true });
  const uids = await seedInbox(fakeMail);
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  const readingPane = page.getByTestId('mail-reading-pane');
  const row = (subject: string) => listPane.locator('.mail-message-row', { hasText: subject });

  await row('Cedar invoice').click();
  await expect(readingPane.getByRole('heading', { name: 'Cedar invoice', exact: true })).toBeVisible();
  await expect(row('Cedar invoice')).toHaveAttribute('data-unread', 'false');
  await expect.poll(async () => (await fakeMail.messageFlags(uids['Cedar invoice']!)).flags).toContain('\\Seen');
  // The reader has its own read toggle, so the action buttons leave it out.
  await expect(readingPane.getByRole('button', { name: /^Mark (read|unread)$/ })).toHaveCount(1);

  await page.keyboard.press('u');
  await expect(row('Cedar invoice')).toHaveAttribute('data-unread', 'true');
  await expect(readingPane.getByRole('button', { name: 'Mark read', exact: true })).toBeVisible();
  await expect.poll(async () => (await fakeMail.messageFlags(uids['Cedar invoice']!)).flags).not.toContain('\\Seen');

  // A later round trip to the server finds it still unread: opening it does
  // not mark it read again.
  await page.keyboard.press('s');
  await expect.poll(async () => (await fakeMail.messageFlags(uids['Cedar invoice']!)).flags).toContain('\\Flagged');
  expect((await fakeMail.messageFlags(uids['Cedar invoice']!)).flags).not.toContain('\\Seen');
  await expect(row('Cedar invoice')).toHaveAttribute('data-unread', 'true');
});

test('uses shared selection without checkboxes, fills full row width, and clears on folder/filter/search changes', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, { mail_mark_read_delay: 'manual', mail_conversation_grouping: false });
  await seedInbox(fakeMail);
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });
  await page.setViewportSize({ width: 1440, height: 900 });

  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  const readingPane = page.getByTestId('mail-reading-pane');
  const rows = listPane.locator('.mail-message-row');
  const item = (subject: string) => listPane.locator('.mail-row-item', { hasText: subject });
  const row = (subject: string) => listPane.locator('.mail-message-row', { hasText: subject });
  const bulk = page.getByTestId('mail-bulk-bar');
  await expect(rows).toHaveCount(5);

  // Story 11: no row or header checkboxes anywhere in the message list.
  await expect(listPane.getByRole('checkbox')).toHaveCount(0);

  // Story 12 & 20: single click selects one message, opens it, shows no bulk bar, and highlights edge-to-edge.
  await row('Beech notes').click();
  await expect(item('Beech notes')).toHaveAttribute('data-selected', 'true');
  await expect(readingPane.getByRole('heading', { name: 'Beech notes', exact: true })).toBeVisible();
  await expect(bulk).toHaveCount(0);

  const listBox = (await listPane.locator('.mail-message-list').boundingBox())!;
  const selectedBox = (await item('Beech notes').boundingBox())!;
  expect(Math.abs(selectedBox.x - listBox.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(selectedBox.width - listBox.width)).toBeLessThanOrEqual(1);
  const selectedBg = await item('Beech notes').evaluate((el) => getComputedStyle(el).backgroundColor);
  const unselectedBg = await item('Alder report').evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(selectedBg).not.toBe('rgba(0, 0, 0, 0)');
  expect(selectedBg).not.toBe(unselectedBg);

  // Story 13 & 15: Ctrl/Cmd+click adds a second item without opening it, showing the bulk bar at 2+.
  await row('Dogwood estimate').click({ modifiers: ['ControlOrMeta'] });
  await expect(bulk).toContainText('2 selected');
  await expect(item('Beech notes')).toHaveAttribute('data-selected', 'true');
  await expect(item('Dogwood estimate')).toHaveAttribute('data-selected', 'true');
  await expect(readingPane.getByRole('heading', { name: 'Beech notes', exact: true })).toBeVisible();

  // Ctrl/Cmd+click removes that item and hides the bulk bar when back to 1 selected.
  await row('Dogwood estimate').click({ modifiers: ['ControlOrMeta'] });
  await expect(bulk).toHaveCount(0);
  await expect(item('Dogwood estimate')).not.toHaveAttribute('data-selected', 'true');

  // Story 14: Shift+click selects the contiguous range from the last clicked item.
  await row('Beech notes').click();
  await row('Dogwood estimate').click({ modifiers: ['Shift'] });
  await expect(bulk).toContainText('3 selected');
  for (const subject of ['Beech notes', 'Cedar invoice', 'Dogwood estimate']) {
    await expect(item(subject)).toHaveAttribute('data-selected', 'true');
  }
  await expect(item('Alder report')).not.toHaveAttribute('data-selected', 'true');
  await expect(readingPane.getByRole('heading', { name: 'Beech notes', exact: true })).toBeVisible();

  // Story 18: Shift+Arrow, x, Ctrl/Cmd+A, Escape, and Enter work with the shared selection.
  await row('Dogwood estimate').focus();
  await page.keyboard.press('Shift+ArrowDown');
  await expect(bulk).toContainText('4 selected');
  await expect(item('Elm schedule')).toHaveAttribute('data-selected', 'true');
  await page.keyboard.press('x');
  await expect(bulk).toContainText('3 selected');
  await expect(item('Elm schedule')).not.toHaveAttribute('data-selected', 'true');
  await page.keyboard.press('x');
  await expect(bulk).toContainText('4 selected');
  await page.keyboard.press('ControlOrMeta+a');
  await expect(bulk).toContainText('5 selected');
  await page.keyboard.press('Escape');
  await expect(bulk).toHaveCount(0);
  await row('Alder report').focus();
  await page.keyboard.press('Enter');
  await expect(readingPane.getByRole('heading', { name: 'Alder report', exact: true })).toBeVisible();
  await expect(item('Alder report')).toHaveAttribute('data-selected', 'true');

  // Story 16: changing search, filter, or folder clears selection.
  await row('Beech notes').click({ modifiers: ['ControlOrMeta'] });
  await expect(bulk).toContainText('2 selected');
  await searchIn(page, 'mail', 'is:unread');
  await expect(page.getByTestId('mail-search-results')).toBeVisible();
  await expect(bulk).toHaveCount(0);

  await row('Alder report').click();
  await row('Beech notes').click({ modifiers: ['ControlOrMeta'] });
  await expect(bulk).toContainText('2 selected');
  await page.getByRole('button', { name: 'Remove filter: is:unread' }).click();
  await expect(bulk).toHaveCount(0);

  await row('Alder report').click();
  await row('Beech notes').click({ modifiers: ['ControlOrMeta'] });
  await expect(bulk).toContainText('2 selected');
  const unifiedNav = page.getByTestId('mail-sidebar').getByRole('navigation', { name: 'Unified views' });
  await unifiedNav.getByRole('button', { name: /^All Inboxes\b/ }).click();
  await expect(bulk).toHaveCount(0);
});

test('Up and Down arrows move selection without scrolling and wait for the normal mark-read delay', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, { mail_mark_read_delay: 'short_pause', mail_conversation_grouping: false });
  await seedInbox(fakeMail);
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  await page.clock.install();
  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  const readingPane = page.getByTestId('mail-reading-pane');
  const row = (subject: string) => listPane.locator('.mail-message-row', { hasText: subject });
  const item = (subject: string) => listPane.locator('.mail-row-item', { hasText: subject });
  await expect(listPane.getByRole('heading', { name: 'Inbox', exact: true })).toBeVisible();
  await expect(listPane.locator('.mail-message-row')).toHaveCount(5);

  const readRequests: string[] = [];
  page.on('request', (req) => {
    if (req.method() === 'PATCH' && /\/api\/v1\/mail\/messages\/msg_/.test(req.url())) {
      readRequests.push(req.url());
    }
  });

  // ArrowDown moves selection into the list and opens the first message without marking it read yet.
  await page.keyboard.press('ArrowDown');
  await expect(item('Alder report')).toHaveAttribute('data-selected', 'true');
  await expect(row('Alder report')).toBeFocused();
  await expect(readingPane.getByRole('heading', { name: 'Alder report', exact: true })).toBeVisible();
  await page.clock.fastForward(500);
  await expect(row('Alder report')).toHaveAttribute('data-unread', 'true');
  expect(readRequests).toHaveLength(0);

  // Moving on before the read delay cancels Alder report's timer so it stays unread.
  await page.keyboard.press('ArrowDown');
  await expect(item('Beech notes')).toHaveAttribute('data-selected', 'true');
  await expect(row('Beech notes')).toBeFocused();
  await expect(readingPane.getByRole('heading', { name: 'Beech notes', exact: true })).toBeVisible();
  await page.clock.fastForward(500);
  await expect(row('Beech notes')).toHaveAttribute('data-unread', 'true');
  expect(readRequests).toHaveLength(0);

  // Pausing on Cedar invoice past the normal 1.5s delay fires the mark-read request for Cedar only.
  await page.keyboard.press('ArrowDown');
  await expect(item('Cedar invoice')).toHaveAttribute('data-selected', 'true');
  await expect(readingPane.getByRole('heading', { name: 'Cedar invoice', exact: true })).toBeVisible();
  const readDone = page.waitForResponse(
    (res) => res.request().method() === 'PATCH' && /\/api\/v1\/mail\/messages\/msg_/.test(res.url()) && res.ok(),
  );
  await page.clock.fastForward(1_600);
  await readDone;
  await expect(row('Cedar invoice')).toHaveAttribute('data-unread', 'false');
  await expect(row('Alder report')).toHaveAttribute('data-unread', 'true');
  await expect(row('Beech notes')).toHaveAttribute('data-unread', 'true');
  expect(readRequests).toHaveLength(1);

  // ArrowUp moves selection back up without prematurely marking Beech notes read.
  await page.keyboard.press('ArrowUp');
  await expect(item('Beech notes')).toHaveAttribute('data-selected', 'true');
  await expect(row('Beech notes')).toBeFocused();
  await expect(row('Beech notes')).toHaveAttribute('data-unread', 'true');
});

test('right-click context menu handles single vs batch actions, folder guards, and native escape hatches', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, { mail_mark_read_delay: 'manual', mail_conversation_grouping: false });
  await fakeMail.createMailbox('Junk', { specialUse: ['\\Junk'] });
  await fakeMail.createMailbox('Projects');
  await seedInbox(fakeMail);
  await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Personal',
    smtp_host: fakeMail.smtpHost,
    smtp_port: fakeMail.smtpPort,
  });

  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  const readingPane = page.getByTestId('mail-reading-pane');
  const row = (subject: string) => listPane.locator('.mail-message-row', { hasText: subject });
  const item = (subject: string) => listPane.locator('.mail-row-item', { hasText: subject });
  const menu = () => page.getByRole('menu').filter({ visible: true });
  await expect(listPane.getByRole('heading', { name: 'Inbox', exact: true })).toBeVisible();
  await expect(listPane.locator('.mail-message-row')).toHaveCount(5);

  // Open Alder report, then right-click unselected Beech notes: selects Beech notes only while reading pane stays on Alder.
  await row('Alder report').click();
  await expect(readingPane.getByRole('heading', { name: 'Alder report', exact: true })).toBeVisible();
  await row('Beech notes').click({ button: 'right' });
  await expect(menu()).toBeVisible();
  await expect(item('Beech notes')).toHaveAttribute('data-selected', 'true');
  await expect(item('Alder report')).not.toHaveAttribute('data-selected', 'true');
  await expect(readingPane.locator('.mail-message-subject')).toHaveText('Alder report');

  for (const label of [
    'Reply',
    'Reply all',
    'Forward',
    'Archive',
    'Pin',
    'Star',
    'Mark read',
    'Snooze',
    'Move',
    'Add to Tasks: New task',
    'Add to a task…',
    'Add to calendar',
    'Print',
    'Spam',
    'Move to Trash',
  ]) {
    await expect(menu().getByRole('menuitem', { name: label, exact: true })).toBeVisible();
  }
  // View source is strictly in the reading-pane ⋯ menu, never in the message-list right-click menu.
  await expect(menu().getByRole('menuitem', { name: 'View source', exact: true })).toHaveCount(0);
  await expect(menu().getByRole('menuitem', { name: 'Move to Inbox', exact: true })).toHaveCount(0);
  await page.keyboard.press('Escape');

  // Star acts on Beech notes only, and the reading pane stays on Alder report.
  await row('Beech notes').click({ button: 'right' });
  await menu().getByRole('menuitem', { name: 'Star', exact: true }).click();
  await expect(readingPane.getByRole('heading', { name: 'Alder report', exact: true })).toBeVisible();
  await expect(item('Beech notes').getByLabel('Starred')).toBeVisible();
  await expect(item('Alder report').getByLabel('Starred')).toHaveCount(0);

  // Single-item Reply opens the composer.
  await row('Beech notes').click({ button: 'right' });
  await expect(menu().getByRole('menuitem', { name: 'Unstar', exact: true })).toBeVisible();
  await menu().getByRole('menuitem', { name: 'Reply', exact: true }).click();
  await expect(page.getByTestId('compose-body')).toBeVisible();
  await page.getByTestId('compose-sheet').getByRole('button', { name: 'Discard draft' }).click();
  await expect(page.getByTestId('compose-body')).toHaveCount(0);

  // Right-clicking an already-selected multi-selection keeps selection and hides single-only actions.
  await row('Alder report').click();
  await row('Beech notes').click({ modifiers: ['ControlOrMeta'] });
  await expect(page.getByTestId('mail-bulk-bar')).toContainText('2 selected');
  await row('Beech notes').click({ button: 'right' });
  await expect(menu()).toBeVisible();
  for (const singleOnly of ['Reply', 'Reply all', 'Forward', 'Add to Tasks: New task', 'Add to a task…', 'Add to calendar', 'Print', 'View source']) {
    await expect(menu().getByRole('menuitem', { name: singleOnly, exact: true })).toHaveCount(0);
  }
  await expect(menu().getByRole('menuitem', { name: 'Archive', exact: true })).toBeVisible();
  await expect(menu().getByRole('menuitem', { name: 'Move to Trash', exact: true })).toBeVisible();
  await menu().getByRole('menuitem', { name: 'Mark read', exact: true }).click();
  await expect(row('Alder report')).toHaveAttribute('data-unread', 'false');
  await expect(row('Beech notes')).toHaveAttribute('data-unread', 'false');

  // Snooze from context menu opens the Snooze picker and snoozes the message.
  await row('Cedar invoice').click({ button: 'right' });
  await menu().getByRole('menuitem', { name: 'Snooze', exact: true }).click();
  const snoozeDialog = page.getByTestId('mail-snooze-dialog');
  await expect(snoozeDialog).toBeVisible();
  await snoozeDialog.getByRole('button', { name: /^Tomorrow/ }).click();
  await expect(row('Cedar invoice')).toHaveCount(0);

  // Move from context menu opens the folder picker.
  await row('Dogwood estimate').click({ button: 'right' });
  await menu().getByRole('menuitem', { name: 'Move', exact: true }).click();
  const movePicker = page.getByTestId('mail-move-picker');
  await expect(movePicker).toBeVisible();
  await movePicker.getByRole('option', { name: 'Projects' }).click();
  await expect(row('Dogwood estimate')).toHaveCount(0);

  // Move to Trash moves to Trash; in Trash, Delete permanently replaces Move to Trash and Snooze is hidden.
  await row('Elm schedule').click({ button: 'right' });
  await menu().getByRole('menuitem', { name: 'Move to Trash', exact: true }).click();
  await expect(row('Elm schedule')).toHaveCount(0);

  const accountNav = page.getByTestId('mail-sidebar').getByRole('navigation', { name: 'Mail Accounts' });
  await accountNav.getByRole('button', { name: /^Trash\b/ }).click();
  await expect(row('Elm schedule')).toBeVisible();
  await row('Elm schedule').click({ button: 'right' });
  await expect(menu().getByRole('menuitem', { name: 'Move to Inbox', exact: true })).toBeVisible();
  await expect(menu().getByRole('menuitem', { name: 'Delete permanently', exact: true })).toBeVisible();
  await expect(menu().getByRole('menuitem', { name: 'Snooze', exact: true })).toHaveCount(0);
  await expect(menu().getByRole('menuitem', { name: 'View source', exact: true })).toHaveCount(0);
  await page.keyboard.press('Escape');

  // Shift+right-click and message bodies let the browser's native menu through (defaultPrevented is false).
  await accountNav.getByRole('button', { name: /^Inbox\b/ }).click();
  await row('Alder report').click();
  const shiftPrevented = await row('Alder report').evaluate((el) => {
    const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, shiftKey: true, button: 2 });
    el.dispatchEvent(ev);
    return ev.defaultPrevented;
  });
  expect(shiftPrevented).toBe(false);
  await expect(menu()).toHaveCount(0);

  const bodyPrevented = await readingPane.getByTestId('mail-message-body').evaluate((el) => {
    const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 });
    el.dispatchEvent(ev);
    return ev.defaultPrevented;
  });
  expect(bodyPrevented).toBe(false);
  await expect(menu()).toHaveCount(0);
});

test('moving to Spam or Trash marks read and clears flags locally and on the server, and Undo restores both', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, { mail_mark_read_delay: 'manual', mail_conversation_grouping: false });
  await fakeMail.createMailbox('Junk', { specialUse: ['\\Junk'] });
  await fakeMail.deliverMessage({
    from: 'Prize Desk <win@prizes.example>',
    to: [fakeMail.username],
    subject: 'Prize canoe offer',
    body: 'Claim your prize.',
    flags: ['\\Flagged'],
    headers: { 'Message-ID': '<spam-unread@prizes.example>' },
    date: hoursAgo(1),
  });
  await fakeMail.deliverMessage({
    from: 'Newsletter <news@prizes.example>',
    to: [fakeMail.username],
    subject: 'Old coupon digest',
    body: 'Already read offer.',
    flags: ['\\Seen'],
    headers: { 'Message-ID': '<spam-read@prizes.example>' },
    date: hoursAgo(2),
  });
  await fakeMail.deliverMessage({
    from: 'Rowan Park <rowan@grove.example>',
    to: [fakeMail.username],
    subject: 'Legit update',
    body: 'Staying in inbox.',
    flags: ['\\Flagged'],
    headers: { 'Message-ID': '<legit@grove.example>' },
    date: hoursAgo(3),
  });
  const account = await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  // Helper to read the settled server UID (> 0) for a subject in a folder.
  async function folderByRole(role: string): Promise<{ id: string; unread_count: number; total_count: number }> {
    const res = await context.request.get(`${origin}/api/v1/mail/folders?account_id=${account.id}`);
    await expect(res).toBeOK();
    const body = await res.json() as { items: { id: string; role: string; unread_count: number; total_count: number }[] };
    const found = body.items.find((f) => f.role === role);
    if (!found) throw new Error(`folder with role ${role} not found`);
    return found;
  }
  async function settledUID(folderID: string, subject: string): Promise<number> {
    const res = await context.request.get(`${origin}/api/v1/mail/messages?folder_id=${folderID}`);
    await expect(res).toBeOK();
    const body = await res.json() as { items: { subject: string; uid: number }[] };
    return body.items.find((m) => m.subject === subject)?.uid ?? 0;
  }

  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  const readingPane = page.getByTestId('mail-reading-pane');
  const rows = listPane.locator('.mail-message-row');
  const row = (subject: string) => listPane.locator('.mail-message-row', { hasText: subject });
  const item = (subject: string) => listPane.locator('.mail-row-item', { hasText: subject });
  const accountNav = page.getByTestId('mail-sidebar').getByRole('navigation', { name: 'Mail Accounts' });
  const actions = readingPane.getByRole('toolbar', { name: 'Message actions' });

  await expect(rows).toHaveCount(3);
  await expect(row('Prize canoe offer')).toHaveAttribute('data-unread', 'true');
  await expect(item('Prize canoe offer').getByLabel('Starred')).toBeVisible();
  await expect(row('Old coupon digest')).toHaveAttribute('data-unread', 'false');
  await expect(accountNav.getByRole('button', { name: /^Inbox\b/ })).toHaveAccessibleName(/^Inbox\s*2$/);

  // Mark the unread flagged message as spam: moves to Spam, marks read, and clears flag locally and on the server.
  await row('Prize canoe offer').click();
  await actions.getByRole('button', { name: 'Spam', exact: true }).click();
  await expect(row('Prize canoe offer')).toHaveCount(0);
  await expect(accountNav.getByRole('button', { name: /^Inbox\b/ })).toHaveAccessibleName(/^Inbox\s*1$/);
  await expect(accountNav.getByRole('button', { name: /^(Junk|Spam)\b/ })).toHaveAccessibleName(/^(Junk|Spam)$/);

  // Hovering the toast pauses its auto-dismiss timer while we verify server state.
  const spamToast = () => page.locator('[data-testid="toast"]:not([data-ending-style])').filter({ hasText: 'Moved 1 message to Spam' });
  const toast = spamToast();
  await expect(toast).toBeVisible();
  await toast.hover();

  const spamFolder = await folderByRole('spam');
  expect(spamFolder.total_count).toBe(1);
  expect(spamFolder.unread_count).toBe(0);

  let spamUID = 0;
  await expect.poll(async () => {
    spamUID = await settledUID(spamFolder.id, 'Prize canoe offer');
    return spamUID;
  }).toBeGreaterThan(0);
  await expect.poll(async () => {
    const { flags } = await fakeMail.messageFlags(spamUID, { mailbox: 'Junk' });
    return flags.includes('\\Seen') && !flags.includes('\\Flagged');
  }).toBe(true);

  // Undo restores it to Inbox as unread AND flagged locally and on the server.
  await toast.getByRole('button', { name: 'Undo' }).click();
  await expect(rows).toHaveCount(3);
  await expect(row('Prize canoe offer')).toHaveAttribute('data-unread', 'true');
  await expect(item('Prize canoe offer').getByLabel('Starred')).toBeVisible();
  await expect(accountNav.getByRole('button', { name: /^Inbox\b/ })).toHaveAccessibleName(/^Inbox\s*2$/);

  const inboxFolder = await folderByRole('inbox');
  let restoredUID = 0;
  await expect.poll(async () => {
    restoredUID = await settledUID(inboxFolder.id, 'Prize canoe offer');
    return restoredUID;
  }).toBeGreaterThan(0);
  await expect.poll(async () => {
    const { flags } = await fakeMail.messageFlags(restoredUID, { mailbox: 'INBOX' });
    return !flags.includes('\\Seen') && flags.includes('\\Flagged');
  }).toBe(true);

  // Marking an already-read unflagged message as spam and undoing keeps it read and unflagged.
  const initialReadUID = await settledUID(inboxFolder.id, 'Old coupon digest');
  expect(initialReadUID).toBeGreaterThan(0);
  await row('Old coupon digest').click();
  await actions.getByRole('button', { name: 'Spam', exact: true }).click();
  await expect(row('Old coupon digest')).toHaveCount(0);
  const readToast = spamToast();
  await expect(readToast).toBeVisible();
  await readToast.getByRole('button', { name: 'Undo' }).click();
  await expect(rows).toHaveCount(3);
  await expect(row('Old coupon digest')).toHaveAttribute('data-unread', 'false');
  await expect(item('Old coupon digest').getByLabel('Starred')).toHaveCount(0);
  let readUID = 0;
  await expect.poll(async () => {
    readUID = await settledUID(inboxFolder.id, 'Old coupon digest');
    return readUID;
  }).toBeGreaterThan(initialReadUID);
  await expect.poll(async () => {
    const { flags } = await fakeMail.messageFlags(readUID, { mailbox: 'INBOX' });
    return flags.includes('\\Seen') && !flags.includes('\\Flagged');
  }).toBe(true);

  // Moving an unread flagged message to Trash marks it read and clears flag locally and on the server, and Undo restores both.
  await row('Legit update').click();
  await actions.getByRole('button', { name: 'Trash', exact: true }).click();
  await expect(row('Legit update')).toHaveCount(0);
  await expect(accountNav.getByRole('button', { name: /^Trash\b/ })).toHaveAccessibleName(/^Trash$/);
  const trashToast = page.locator('[data-testid="toast"]:not([data-ending-style])').filter({ hasText: 'Moved "Legit update" to Trash' });
  await expect(trashToast).toBeVisible();
  await trashToast.hover();

  const trashFolder = await folderByRole('trash');
  expect(trashFolder.total_count).toBe(1);
  expect(trashFolder.unread_count).toBe(0);
  let trashUID = 0;
  await expect.poll(async () => {
    trashUID = await settledUID(trashFolder.id, 'Legit update');
    return trashUID;
  }).toBeGreaterThan(0);
  await expect.poll(async () => {
    const { flags } = await fakeMail.messageFlags(trashUID, { mailbox: 'Trash' });
    return flags.includes('\\Seen') && !flags.includes('\\Flagged');
  }).toBe(true);

  await trashToast.getByRole('button', { name: 'Undo' }).click();
  await expect(rows).toHaveCount(3);
  await expect(row('Legit update')).toHaveAttribute('data-unread', 'true');
  await expect(item('Legit update').getByLabel('Starred')).toBeVisible();

  // Opening Spam and Trash after moving unread flagged messages shows them read and unflagged in the list.
  await row('Prize canoe offer').click();
  await actions.getByRole('button', { name: 'Spam', exact: true }).click();
  await expect(row('Prize canoe offer')).toHaveCount(0);
  await row('Legit update').click();
  await actions.getByRole('button', { name: 'Trash', exact: true }).click();
  await expect(row('Legit update')).toHaveCount(0);

  await accountNav.getByRole('button', { name: /^(Junk|Spam)\b/ }).click();
  await expect(row('Prize canoe offer')).toHaveAttribute('data-unread', 'false');
  await expect(item('Prize canoe offer').getByLabel('Starred')).toHaveCount(0);

  await accountNav.getByRole('button', { name: /^Trash\b/ }).click();
  await expect(row('Legit update')).toHaveAttribute('data-unread', 'false');
  await expect(item('Legit update').getByLabel('Starred')).toHaveCount(0);
});

test('pins and unpins via toolbar, bulk bar and right-click menu, sorts pinned first in Inbox and All Inboxes, and unpins on move', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, { mail_mark_read_delay: 'manual', mail_conversation_grouping: false });

  const work = { username: 'work@example.test', password: 'work-pin-pw' };
  await fakeMail.addAccount(work.username, work.password);

  // Chronological order (newest first):
  //   Personal: Alder (1h), Beech (3h), Cedar (5h)
  //   Work:     Birch (2h), Cypress (4h)
  const personalUIDs: Record<string, number> = {};
  for (const [subject, hrs] of [['Alder report', 1], ['Beech notes', 3], ['Cedar invoice', 5]] as const) {
    const { uid } = await fakeMail.deliverMessage({
      from: 'Rowan Park <rowan@grove.example>',
      to: [fakeMail.username],
      subject,
      body: `Body for ${subject}.`,
      headers: { 'Message-ID': `<pin-p-${hrs}@grove.example>` },
      date: hoursAgo(hrs),
    });
    personalUIDs[subject] = uid;
  }
  for (const [subject, hrs] of [['Birch memo', 2], ['Cypress plan', 4]] as const) {
    await fakeMail.deliverMessage({
      username: work.username,
      from: 'Samira Chen <samira@studio.example>',
      to: [work.username],
      subject,
      body: `Body for ${subject}.`,
      headers: { 'Message-ID': `<pin-w-${hrs}@studio.example>` },
      date: hoursAgo(hrs),
    });
  }
  // Two Archive messages on Personal to verify non-Inbox shows pin without moving to top.
  for (const [subject, hrs] of [['Archive newer', 1], ['Archive older', 6]] as const) {
    await fakeMail.deliverMessage({
      mailbox: 'Archive',
      from: 'Rowan Park <rowan@grove.example>',
      to: [fakeMail.username],
      subject,
      body: `Body for ${subject}.`,
      headers: { 'Message-ID': `<pin-arch-${hrs}@grove.example>` },
      date: hoursAgo(hrs),
    });
  }

  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });
  await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Work',
    email: work.username,
    username: work.username,
    password: work.password,
  });

  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  const readingPane = page.getByTestId('mail-reading-pane');
  const rows = listPane.locator('.mail-message-row');
  const row = (subject: string) => listPane.locator('.mail-message-row', { hasText: subject });
  const rowSubjects = () => listPane.locator('.mail-row-subject').allTextContents();
  const bulkBar = page.getByTestId('mail-bulk-bar');
  const actions = readingPane.getByRole('toolbar', { name: 'Message actions' });
  const accountNav = page.getByTestId('mail-sidebar').getByRole('navigation', { name: 'Mail Accounts' });

  await expect(rows).toHaveCount(5);
  expect(await rowSubjects()).toEqual([
    'Alder report',
    'Birch memo',
    'Beech notes',
    'Cypress plan',
    'Cedar invoice',
  ]);

  // 1. Pin oldest message (Cedar invoice) via the message toolbar.
  await row('Cedar invoice').click();
  const pinBtn = actions.getByRole('button', { name: 'Pin', exact: true });
  await expect(pinBtn).toHaveAttribute('aria-pressed', 'false');
  await pinBtn.click();
  await expect(pinBtn).toHaveAttribute('aria-pressed', 'true');
  await expect(row('Cedar invoice')).toHaveAttribute('data-pinned', 'true');
  await expect(row('Cedar invoice').locator('.mail-pin-icon')).toBeVisible();

  // Pin icon uses theme accent colour (--accent-text), and Pin never sets IMAP flags.
  const pinColorMatches = await row('Cedar invoice').locator('.mail-pin-icon').evaluate((el) => {
    const probe = document.createElement('span');
    probe.style.color = 'var(--accent-text)';
    el.parentElement?.appendChild(probe);
    const want = getComputedStyle(probe).color;
    probe.remove();
    return getComputedStyle(el).color === want;
  });
  expect(pinColorMatches).toBe(true);
  expect((await fakeMail.messageFlags(personalUIDs['Cedar invoice']!)).flags).not.toContain('\\Flagged');

  // Cedar invoice moved to the top of All Inboxes.
  await expect.poll(rowSubjects).toEqual([
    'Cedar invoice',
    'Alder report',
    'Birch memo',
    'Beech notes',
    'Cypress plan',
  ]);

  // 2. Pin Cypress plan (Work account) via the right-click context menu -> newest pin sorts FIRST.
  await row('Cypress plan').click({ button: 'right' });
  const menu = page.getByRole('menu');
  await expect(menu.getByRole('menuitem', { name: 'Pin', exact: true })).toBeVisible();
  await menu.getByRole('menuitem', { name: 'Pin', exact: true }).click();
  await expect.poll(rowSubjects).toEqual([
    'Cypress plan',
    'Cedar invoice',
    'Alder report',
    'Birch memo',
    'Beech notes',
  ]);

  // Right-click a pinned row shows Unpin.
  await row('Cypress plan').click({ button: 'right' });
  await expect(menu.getByRole('menuitem', { name: 'Unpin', exact: true })).toBeVisible();
  await menu.getByRole('menuitem', { name: 'Unpin', exact: true }).click();
  await expect.poll(rowSubjects).toEqual([
    'Cedar invoice',
    'Alder report',
    'Birch memo',
    'Beech notes',
    'Cypress plan',
  ]);

  // 3. Bulk bar Pin and Unpin on a multi-selection.
  await row('Beech notes').click();
  await row('Birch memo').click({ modifiers: ['ControlOrMeta'] });
  await expect(bulkBar).toContainText('2 selected');
  const bulkPin = bulkBar.getByRole('button', { name: 'Pin', exact: true });
  await expect(bulkPin).toHaveAttribute('aria-pressed', 'false');
  await bulkPin.click();
  await expect(row('Beech notes')).toHaveAttribute('data-pinned', 'true');
  await expect(row('Birch memo')).toHaveAttribute('data-pinned', 'true');
  await expect(bulkPin).toHaveAttribute('aria-pressed', 'true');
  // Unpin both from the bulk bar.
  await bulkPin.click();
  await expect(row('Beech notes')).not.toHaveAttribute('data-pinned', 'true');
  await expect(row('Birch memo')).not.toHaveAttribute('data-pinned', 'true');
  await bulkBar.getByRole('button', { name: 'Clear selection' }).click();

  // 4. Account Inbox sorts its pinned message first.
  const personalGroup = accountNav.locator('.mail-account-group').filter({ hasText: 'Personal' });
  await personalGroup.locator('> .mail-account-toggle').click();
  await personalGroup.getByRole('button', { name: /^Inbox\b/ }).click();
  await expect.poll(rowSubjects).toEqual(['Cedar invoice', 'Alder report', 'Beech notes']);

  // 5. Archiving a pinned message unpins it.
  await row('Cedar invoice').click();
  await actions.getByRole('button', { name: 'Archive', exact: true }).click();
  await expect(row('Cedar invoice')).toHaveCount(0);

  // 6. Archive shows Cedar invoice unpinned, and pinning Archive older shows its icon WITHOUT moving it to the top.
  await personalGroup.getByRole('button', { name: /^Archive\b/ }).click();
  await expect(rows).toHaveCount(3);
  await expect(row('Cedar invoice')).not.toHaveAttribute('data-pinned', 'true');
  expect(await rowSubjects()).toEqual(['Archive newer', 'Cedar invoice', 'Archive older']);

  await row('Archive older').click();
  await actions.getByRole('button', { name: 'Pin', exact: true }).click();
  await expect(row('Archive older')).toHaveAttribute('data-pinned', 'true');
  await expect(row('Archive older').locator('.mail-pin-icon')).toBeVisible();
  expect(await rowSubjects()).toEqual(['Archive newer', 'Cedar invoice', 'Archive older']);
});

test('still fires new-mail desktop notifications when pinned mail fills the first page of All Inboxes', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, {
    badge_mode: 'count',
    mail_mark_read_delay: 'manual',
    mail_desktop_notifications: true,
    mail_conversation_grouping: false,
  });

  await page.addInitScript(() => {
    const win = window as unknown as {
      mailPinNotificationTest: { title: string; body: string }[];
    };
    win.mailPinNotificationTest = [];
    class FakeNotification extends EventTarget {
      static permission = 'granted';
      static requestPermission() {
        return Promise.resolve('granted' as NotificationPermission);
      }
      constructor(title: string, options?: NotificationOptions) {
        super();
        win.mailPinNotificationTest.push({ title, body: options?.body ?? '' });
      }
      close() {}
    }
    Object.defineProperty(window, 'Notification', {
      value: FakeNotification,
      configurable: true,
    });
  });

  // Deliver 21 older messages (more than live-mail's 20-message window).
  for (let i = 1; i <= 21; i++) {
    await fakeMail.deliverMessage({
      from: 'Rowan Park <rowan@grove.example>',
      to: [fakeMail.username],
      subject: `Pinned backlog ${i}`,
      body: `Backlog item ${i}`,
      headers: { 'Message-ID': `<pin-backlog-${i}@grove.example>` },
      date: hoursAgo(30 + i),
    });
  }
  const acct = await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });
  await post(context, origin, `/mail/accounts/${acct.id}/sync`, {});

  // Wait for initial sync, then pin all 21 messages so pinned mail completely fills the default first page (limit=20).
  let syncedIDs: string[] = [];
  await expect
    .poll(async () => {
      const listRes = await context.request.get(`${origin}/api/v1/mail/messages?view=all_inboxes&limit=50`);
      if (!listRes.ok()) return 0;
      const listBody = (await listRes.json()) as { items: { id: string }[] };
      syncedIDs = listBody.items.map((m) => m.id);
      return syncedIDs.length;
    })
    .toBe(21);
  await post(context, origin, '/mail/messages/actions', {
    action: 'pin',
    message_ids: syncedIDs,
  });

  // Load Mail so MailLiveHost initializes its baseline and SSE/IDLE is active, then leave for Drive.
  await page.goto('/mail');
  await expect(page.getByTestId('mail-rail-count')).toHaveText('21');
  await page.getByTestId('nav-drive').click();
  await expect(page).toHaveURL(/\/drive/);

  // Deliver a brand-new unread message while 21 pinned messages occupy the top of All Inboxes.
  await fakeMail.deliverMessage({
    from: 'Samira Chen <samira@studio.example>',
    to: [fakeMail.username],
    subject: 'Fresh arrival past pins',
    body: 'Must still fire a desktop notification.',
    headers: { 'Message-ID': '<fresh-past-pins@studio.example>' },
    date: hoursAgo(0),
  });

  await expect(page.getByTestId('mail-rail-count')).toHaveText('22');
  await expect
    .poll(() =>
      page.evaluate(() => (window as unknown as { mailPinNotificationTest: { title: string; body: string }[] }).mailPinNotificationTest),
    )
    .toEqual([{ title: 'Samira Chen', body: 'Fresh arrival past pins' }]);
});

test('groups Inbox by collapsible Pinned and date headers, keeps collapsed rows safe from selection and keyboard triage, and mixes pins inline under sort=newest', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, {
    mail_mark_read_delay: 'manual',
    mail_conversation_grouping: false,
    calendar_timezone: 'UTC',
    calendar_week_start: 'sunday',
  });

  // Anchor dates to UTC calendar days so the test never flakes near midnight.
  const now = new Date();
  const utcMidnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const olderDate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 2, 15, 12, 0, 0));
  const olderMonthLabel = new Intl.DateTimeFormat('en-US', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(olderDate);
  const olderMonthKey = `month:${olderDate.getUTCFullYear()}-${String(olderDate.getUTCMonth() + 1).padStart(2, '0')}`;

  const seeded = [
    { subject: 'Today alpha', date: new Date(utcMidnight + 2 * 60_000).toISOString() },
    { subject: 'Today beta', date: new Date(utcMidnight + 1 * 60_000).toISOString() },
    { subject: 'Yesterday gamma', date: new Date(utcMidnight - 10 * 3_600_000).toISOString() },
    { subject: 'Yesterday delta', date: new Date(utcMidnight - 12 * 3_600_000).toISOString() },
    { subject: 'Older archive-pin', date: olderDate.toISOString() },
  ];
  for (const [index, msg] of seeded.entries()) {
    await fakeMail.deliverMessage({
      from: 'Rowan Park <rowan@grove.example>',
      to: [fakeMail.username],
      subject: msg.subject,
      body: `Body for ${msg.subject}.`,
      headers: { 'Message-ID': `<group-${index}@grove.example>` },
      date: msg.date,
    });
  }
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  const readingPane = page.getByTestId('mail-reading-pane');
  const rows = listPane.locator('.mail-message-row');
  const row = (subject: string) => listPane.locator('.mail-message-row', { hasText: subject });
  const item = (subject: string) => listPane.locator('.mail-row-item', { hasText: subject });
  const openRow = listPane.locator('.mail-message-row[aria-current="true"]');
  const bulkBar = page.getByTestId('mail-bulk-bar');
  const headerLabels = () => listPane.locator('.mail-group-label').allTextContents();

  // 1. Chronological date headers appear with no Pinned section and no loaded-only counts.
  await expect(rows).toHaveCount(5);
  expect(await headerLabels()).toEqual(['Today', 'Yesterday', olderMonthLabel]);
  await expect(listPane.getByTestId('mail-group-toggle-pinned')).toHaveCount(0);
  await expect(listPane.getByTestId('mail-group-toggle-today')).toHaveAttribute('aria-expanded', 'true');
  await expect(listPane.getByTestId('mail-group-toggle-today')).toHaveText('Today');
  await expect(listPane.getByTestId('mail-group-toggle-yesterday')).toHaveText('Yesterday');

  // 2. Pinning the older-month message creates a top Pinned section and drops the now-empty older-month header.
  await row('Older archive-pin').click();
  await readingPane.getByRole('toolbar', { name: 'Message actions' }).getByRole('button', { name: 'Pin', exact: true }).click();
  await expect(listPane.getByTestId('mail-group-toggle-pinned')).toBeVisible();
  await expect(listPane.getByTestId('mail-group-toggle-pinned')).toHaveAttribute('aria-expanded', 'true');
  await expect.poll(headerLabels).toEqual(['Pinned', 'Today', 'Yesterday']);
  await expect(listPane.getByTestId(`mail-group-toggle-${olderMonthKey}`)).toHaveCount(0);

  // Pinning an open message while Pinned is collapsed expands Pinned so the reader stays open;
  // unpinning it while Today is collapsed expands Today so the reader stays open too.
  await listPane.getByTestId('mail-group-toggle-pinned').click();
  await expect(listPane.getByTestId('mail-group-toggle-pinned')).toHaveAttribute('aria-expanded', 'false');
  await row('Today alpha').click();
  await expect(readingPane.getByRole('heading', { name: 'Today alpha', exact: true })).toBeVisible();
  await readingPane.getByRole('toolbar', { name: 'Message actions' }).getByRole('button', { name: 'Pin', exact: true }).click();
  await expect(listPane.getByTestId('mail-group-toggle-pinned')).toHaveAttribute('aria-expanded', 'true');
  await expect(row('Today alpha')).toHaveAttribute('data-pinned', 'true');
  await expect(readingPane.getByRole('heading', { name: 'Today alpha', exact: true })).toBeVisible();

  await listPane.getByTestId('mail-group-toggle-today').click();
  await expect(listPane.getByTestId('mail-group-toggle-today')).toHaveAttribute('aria-expanded', 'false');
  await readingPane.getByRole('toolbar', { name: 'Message actions' }).getByRole('button', { name: 'Pin', exact: true }).click();
  await expect(listPane.getByTestId('mail-group-toggle-today')).toHaveAttribute('aria-expanded', 'true');
  await expect(row('Today alpha')).not.toHaveAttribute('data-pinned', 'true');
  await expect(readingPane.getByRole('heading', { name: 'Today alpha', exact: true })).toBeVisible();

  // 3. Under sort=newest, Pinned header disappears and the pinned row stays inline in its chronological date section.
  await page.goto('/mail?sort=newest');
  await expect(rows).toHaveCount(5);
  await expect.poll(headerLabels).toEqual(['Today', 'Yesterday', olderMonthLabel]);
  await expect(listPane.getByTestId('mail-group-toggle-pinned')).toHaveCount(0);
  await expect(row('Older archive-pin')).toHaveAttribute('data-pinned', 'true');
  await expect(rows.last()).toContainText('Older archive-pin');

  // Return to default sort for collapse, selection, and keyboard-safety checks.
  await page.goto('/mail');
  await expect(rows).toHaveCount(5);
  await expect.poll(headerLabels).toEqual(['Pinned', 'Today', 'Yesterday']);

  // 4. Selecting a row in Today and collapsing Today deselects it so re-expanding never resurrects selection.
  await row('Today alpha').click();
  await row('Today beta').click({ modifiers: ['ControlOrMeta'] });
  await expect(bulkBar).toContainText('2 selected');
  const todayToggle = listPane.getByTestId('mail-group-toggle-today');
  await todayToggle.click();
  await expect(todayToggle).toHaveAttribute('aria-expanded', 'false');
  await expect(rows).toHaveCount(3);
  await expect(row('Today alpha')).toHaveCount(0);
  await expect(row('Today beta')).toHaveCount(0);
  await expect(bulkBar).toHaveCount(0);

  // Re-expanding Today leaves its rows unselected.
  await todayToggle.click();
  await expect(todayToggle).toHaveAttribute('aria-expanded', 'true');
  await expect(rows).toHaveCount(5);
  await expect(item('Today alpha')).not.toHaveAttribute('data-selected', 'true');
  await expect(item('Today beta')).not.toHaveAttribute('data-selected', 'true');

  // 5. With Today collapsed, j/k and ArrowDown/ArrowUp skip collapsed rows cleanly.
  await todayToggle.click();
  await expect(rows).toHaveCount(3);
  await row('Older archive-pin').click();
  await expect(openRow).toContainText('Older archive-pin');
  await page.keyboard.press('j');
  await expect(openRow).toContainText('Yesterday gamma');
  await page.keyboard.press('k');
  await expect(openRow).toContainText('Older archive-pin');

  await row('Older archive-pin').focus();
  await page.keyboard.press('ArrowDown');
  await expect(openRow).toContainText('Yesterday gamma');
  await page.keyboard.press('ArrowUp');
  await expect(openRow).toContainText('Older archive-pin');

  // 6. Shift+Click across the collapsed Today section selects only visible rows (Pinned + Yesterday gamma = 2, not 4).
  await row('Older archive-pin').click();
  await row('Yesterday gamma').click({ modifiers: ['Shift'] });
  await expect(bulkBar).toContainText('2 selected');
  await expect(item('Older archive-pin')).toHaveAttribute('data-selected', 'true');
  await expect(item('Yesterday gamma')).toHaveAttribute('data-selected', 'true');
  await bulkBar.getByRole('button', { name: 'Clear selection' }).click();

  // 7. Archiving the pinned row (leaveRows) advances to Yesterday gamma, never opening hidden Today rows.
  await row('Older archive-pin').click();
  await page.keyboard.press('e');
  await expect(row('Older archive-pin')).toHaveCount(0);
  await expect(openRow).toContainText('Yesterday gamma');

  // 8. Ctrl/Cmd+A -> Trash acts ONLY on the 2 visible Yesterday rows; collapsed Today rows survive untouched.
  await page.keyboard.press('ControlOrMeta+a');
  await expect(bulkBar).toContainText('2 selected');
  await bulkBar.getByRole('button', { name: 'Trash', exact: true }).click();
  await expect(rows).toHaveCount(0);
  await expect(
    page.locator('[data-testid="toast"]:not([data-ending-style])').filter({ hasText: 'Moved 2 messages to Trash' }),
  ).toBeVisible();

  // Collapsing the only remaining section (Today is still collapsed) keeps its toggle and MailListEnd reachable
  // instead of showing the empty-folder fallback.
  await expect(todayToggle).toBeVisible();
  await expect(todayToggle).toHaveAttribute('aria-expanded', 'false');
  await expect(listPane.locator('.mail-list-empty')).toHaveCount(0);
  await expect(listPane.locator('.mail-list-end')).toBeAttached();

  // Switching views resets collapse state on selectionScopeKey change, and returning
  // to Inbox keeps sections expanded (never restoring stale collapsed keys).
  const unifiedNav = page.getByTestId('mail-sidebar').getByRole('navigation', { name: 'Unified views' });
  const accountNav = page.getByTestId('mail-sidebar').getByRole('navigation', { name: 'Mail Accounts' });
  await unifiedNav.getByRole('button', { name: 'All Mail', exact: true }).click();
  await expect(listPane.getByTestId('mail-group-toggle-today')).toHaveAttribute('aria-expanded', 'true');
  await expect(row('Today alpha')).toBeVisible();
  await expect(row('Today beta')).toBeVisible();
  const collapsedToggle = accountNav.locator('.mail-account-toggle[aria-expanded="false"]').first();
  if ((await collapsedToggle.count()) > 0) await collapsedToggle.click();
  await accountNav.getByRole('button', { name: /^Inbox\b/ }).click();
  await expect(listPane.getByTestId('mail-group-toggle-today')).toHaveAttribute('aria-expanded', 'true');
  await expect(row('Today alpha')).toBeVisible();
  await expect(row('Today beta')).toBeVisible();

  // 9. Search results omit date headers and unread dots, and use bold theme-aware unread styling.
  await searchIn(page, 'mail', 'Today');
  const searchResults = page.getByTestId('mail-search-results');
  await expect(searchResults).toBeVisible();
  await expect(searchResults.locator('.mail-group-toggle')).toHaveCount(0);
  await expect(searchResults.locator('.mail-unread-dot')).toHaveCount(0);
  const searchRow = searchResults.locator('.mail-message-row', { hasText: 'Today alpha' });
  await expect(searchRow).toHaveAttribute('data-unread', 'true');
  const searchUnread = await searchRow.evaluate((el) => {
    const probe = document.createElement('span');
    probe.style.color = 'var(--accent-text)';
    el.appendChild(probe);
    const accentText = getComputedStyle(probe).color;
    probe.remove();
    const sender = getComputedStyle(el.querySelector('.mail-row-sender')!);
    const subject = getComputedStyle(el.querySelector('.mail-row-subject')!);
    return {
      accentText,
      senderWeight: sender.fontWeight,
      senderColor: sender.color,
      subjectWeight: subject.fontWeight,
      subjectColor: subject.color,
      subjectIndent: subject.paddingInlineStart,
    };
  });
  expect(Number(searchUnread.senderWeight)).toBeGreaterThanOrEqual(650);
  expect(Number(searchUnread.subjectWeight)).toBeGreaterThanOrEqual(650);
  expect(searchUnread.senderColor).toBe(searchUnread.accentText);
  expect(searchUnread.subjectColor).toBe(searchUnread.accentText);
  expect(searchUnread.subjectIndent).toBe('0px');
});

test('toggles collapse/expand all date sections without collapsing Pinned, clears hidden selection, and hides when ineligible', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, {
    mail_mark_read_delay: 'manual',
    mail_conversation_grouping: false,
    calendar_timezone: 'UTC',
    calendar_week_start: 'sunday',
  });

  // Anchor dates to UTC calendar days, keeping Today rows in the past except in the first 2 minutes after UTC midnight.
  const now = new Date();
  const utcMidnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const olderDate1 = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 2, 16, 12, 0, 0));
  const olderDate2 = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 2, 15, 12, 0, 0));

  const inboxMessages = [
    { subject: 'Today alpha', date: new Date(Math.max(utcMidnight + 2 * 60_000, now.getTime() - 60_000)).toISOString() },
    { subject: 'Today beta', date: new Date(Math.max(utcMidnight + 1 * 60_000, now.getTime() - 120_000)).toISOString() },
    { subject: 'Yesterday gamma', date: new Date(utcMidnight - 10 * 3_600_000).toISOString() },
    { subject: 'Pinned older one', date: olderDate1.toISOString() },
    { subject: 'Pinned older two', date: olderDate2.toISOString() },
  ];
  for (const [index, msg] of inboxMessages.entries()) {
    await fakeMail.deliverMessage({
      from: 'Rowan Park <rowan@grove.example>',
      to: [fakeMail.username],
      subject: msg.subject,
      body: `Body for ${msg.subject}.`,
      headers: { 'Message-ID': `<collapse-all-${index}@grove.example>` },
      date: msg.date,
    });
  }
  // Sent has only 1 date section so the toggle button must be hidden there.
  await fakeMail.deliverMessage({
    mailbox: 'Sent',
    from: fakeMail.username,
    to: ['rowan@grove.example'],
    subject: 'Single date sent note',
    body: 'Only today.',
    headers: { 'Message-ID': '<collapse-all-sent@grove.example>' },
    date: new Date(Math.max(utcMidnight + 3 * 60_000, now.getTime() - 30_000)).toISOString(),
  });
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  const readingPane = page.getByTestId('mail-reading-pane');
  const rows = listPane.locator('.mail-message-row');
  const row = (subject: string) => listPane.locator('.mail-message-row', { hasText: subject });
  const item = (subject: string) => listPane.locator('.mail-row-item', { hasText: subject });
  const openRow = listPane.locator('.mail-message-row[aria-current="true"]');
  const bulkBar = page.getByTestId('mail-bulk-bar');
  const toggleAll = listPane.getByTestId('mail-toggle-all-date-sections');

  await expect(rows).toHaveCount(5);
  await expect(toggleAll).toBeVisible();
  await expect(toggleAll).toHaveAccessibleName('Collapse all date sections');

  // Verify the header toggle aligns cleanly on the same row as the other list header buttons.
  const headingBox = (await listPane.getByRole('heading', { name: 'Inbox', exact: true }).boundingBox())!;
  const toggleBox = (await toggleAll.boundingBox())!;
  expect(Math.abs(Math.round(toggleBox.y + toggleBox.height / 2) - Math.round(headingBox.y + headingBox.height / 2))).toBeLessThanOrEqual(2);

  // Pin both older messages so Inbox has Pinned + 2 date sections (Today, Yesterday).
  const actions = readingPane.getByRole('toolbar', { name: 'Message actions' });
  await row('Pinned older one').click();
  await actions.getByRole('button', { name: 'Pin', exact: true }).click();
  await row('Pinned older two').click();
  await actions.getByRole('button', { name: 'Pin', exact: true }).click();
  await expect(listPane.getByTestId('mail-group-toggle-pinned')).toHaveAttribute('aria-expanded', 'true');
  await expect(listPane.getByTestId('mail-group-toggle-today')).toHaveAttribute('aria-expanded', 'true');
  await expect(listPane.getByTestId('mail-group-toggle-yesterday')).toHaveAttribute('aria-expanded', 'true');

  // Select a row inside Today, then click Collapse all date sections.
  await row('Today alpha').click();
  await expect(item('Today alpha')).toHaveAttribute('data-selected', 'true');

  await toggleAll.click();
  await expect(toggleAll).toHaveAccessibleName('Expand all date sections');
  await expect(listPane.getByTestId('mail-group-toggle-today')).toHaveAttribute('aria-expanded', 'false');
  await expect(listPane.getByTestId('mail-group-toggle-yesterday')).toHaveAttribute('aria-expanded', 'false');
  // Pinned stays open, hidden date rows are gone, and hidden selection is cleared.
  await expect(listPane.getByTestId('mail-group-toggle-pinned')).toHaveAttribute('aria-expanded', 'true');
  await expect(rows).toHaveCount(2);
  await expect(row('Pinned older one')).toBeVisible();
  await expect(row('Pinned older two')).toBeVisible();
  await expect(bulkBar).toHaveCount(0);

  // j/k, Shift-range select, and Ctrl/Cmd+A operate strictly on visible Pinned rows, never hidden date rows.
  await row('Pinned older two').click();
  await expect(openRow).toContainText('Pinned older two');
  await page.keyboard.press('j');
  await expect(openRow).toContainText('Pinned older one');
  await page.keyboard.press('j');
  await expect(openRow).toContainText('Pinned older one');
  await page.keyboard.press('k');
  await expect(openRow).toContainText('Pinned older two');
  await row('Pinned older one').click({ modifiers: ['Shift'] });
  await expect(bulkBar).toContainText('2 selected');
  await bulkBar.getByRole('button', { name: 'Clear selection' }).click();
  await page.keyboard.press('ControlOrMeta+a');
  await expect(bulkBar).toContainText('2 selected');
  await bulkBar.getByRole('button', { name: 'Clear selection' }).click();

  // Expand all date sections restores Today & Yesterday without resurrecting cleared selection.
  await toggleAll.click();
  await expect(toggleAll).toHaveAccessibleName('Collapse all date sections');
  await expect(listPane.getByTestId('mail-group-toggle-today')).toHaveAttribute('aria-expanded', 'true');
  await expect(listPane.getByTestId('mail-group-toggle-yesterday')).toHaveAttribute('aria-expanded', 'true');
  await expect(rows).toHaveCount(5);
  await expect(item('Today alpha')).not.toHaveAttribute('data-selected', 'true');
  await expect(item('Yesterday gamma')).not.toHaveAttribute('data-selected', 'true');

  // Partially collapsing one date section keeps the button as "Collapse all date sections" until all are collapsed.
  await listPane.getByTestId('mail-group-toggle-today').click();
  await expect(toggleAll).toHaveAccessibleName('Collapse all date sections');
  await toggleAll.click();
  await expect(toggleAll).toHaveAccessibleName('Expand all date sections');
  await expect(listPane.getByTestId('mail-group-toggle-yesterday')).toHaveAttribute('aria-expanded', 'false');

  // Hidden in Search, single-date views (Sent), Drafts, and Scheduled.
  await searchIn(page, 'mail', 'Today');
  await expect(page.getByTestId('mail-search-results')).toBeVisible();
  await expect(toggleAll).toHaveCount(0);

  const sidebar = page.getByTestId('mail-sidebar');
  const accountNav = sidebar.getByRole('navigation', { name: 'Mail Accounts' });
  const unifiedNav = sidebar.getByRole('navigation', { name: 'Unified views' });

  await accountNav.getByRole('button', { name: /^Sent\b/ }).click();
  await expect(listPane.getByRole('button', { name: /Single date sent note/ })).toBeVisible();
  await expect(toggleAll).toHaveCount(0);

  await unifiedNav.getByRole('button', { name: /^Drafts\b/ }).click();
  await expect(page.getByTestId('mail-toggle-all-date-sections')).toHaveCount(0);

  await unifiedNav.getByRole('button', { name: /^Scheduled\b/ }).click();
  await expect(page.getByTestId('mail-toggle-all-date-sections')).toHaveCount(0);
});

test('controls mark-as-read when filing for Trash, Archive, and Move to folder, and Undo restores unread state', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, { mail_mark_read_delay: 'manual', mail_conversation_grouping: false });
  await fakeMail.createMailbox('Projects');

  for (const [index, subject, flags] of [
    [1, 'Archive default msg', ['\\Flagged']],
    [2, 'Move default msg', []],
    [3, 'Trash keep-unread msg', []],
    [4, 'Archive keep-unread msg', []],
    [5, 'Move mark-read msg', []],
  ] as const) {
    await fakeMail.deliverMessage({
      from: 'Rowan Park <rowan@grove.example>',
      to: [fakeMail.username],
      subject,
      body: `Body for ${subject}.`,
      flags: [...flags],
      headers: { 'Message-ID': `<filing-pref-${index}@grove.example>` },
      date: hoursAgo(index),
    });
  }
  const account = await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  async function folderByName(name: string): Promise<{ id: string; unread_count: number; total_count: number }> {
    const res = await context.request.get(`${origin}/api/v1/mail/folders?account_id=${account.id}`);
    await expect(res).toBeOK();
    const body = await res.json() as {
      items: { id: string; imap_name: string; display_name: string; unread_count: number; total_count: number }[];
    };
    const found = body.items.find((f) => f.imap_name === name || f.display_name === name);
    if (!found) throw new Error(`folder ${name} not found`);
    return found;
  }
  async function settledUID(folderID: string, subject: string): Promise<number> {
    const res = await context.request.get(`${origin}/api/v1/mail/messages?folder_id=${folderID}`);
    await expect(res).toBeOK();
    const body = await res.json() as { items: { subject: string; uid: number }[] };
    return body.items.find((m) => m.subject === subject)?.uid ?? 0;
  }

  // 1. Verify Ctrl+K discovery and defaults in User Settings -> Mail -> Reading & sending.
  await page.goto('/settings/profile');
  await expect(page.getByTestId('profile-settings')).toBeVisible();
  await page.keyboard.press('Control+k');
  await page.getByTestId('header-search-input').fill('mark as read when filing');
  await page.getByTestId('header-search-dropdown').getByRole('option', { name: /Mark as read when filing/ }).click();
  await expect(page).toHaveURL(origin + '/settings/mail#mark-read-on-filing');

  const filingGroup = page.getByRole('group', { name: 'Mark as read when filing' });
  await expect(filingGroup).toBeVisible();
  const trashBox = filingGroup.getByRole('checkbox', { name: 'Trash', exact: true });
  const archiveBox = filingGroup.getByRole('checkbox', { name: 'Archive', exact: true });
  const moveBox = filingGroup.getByRole('checkbox', { name: 'Move to folder', exact: true });
  await expect(trashBox).toBeChecked();
  await expect(archiveBox).toBeChecked();
  await expect(moveBox).not.toBeChecked();

  // 2. Default behavior: Archive marks read (preserving Star) and Undo restores unread; Move keeps unread.
  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  const readingPane = page.getByTestId('mail-reading-pane');
  const row = (subject: string) => listPane.locator('.mail-message-row', { hasText: subject });
  const item = (subject: string) => listPane.locator('.mail-row-item', { hasText: subject });
  const actions = readingPane.getByRole('toolbar', { name: 'Message actions' });
  const accountNav = page.getByTestId('mail-sidebar').getByRole('navigation', { name: 'Mail Accounts' });

  await expect(row('Archive default msg')).toHaveAttribute('data-unread', 'true');
  await row('Archive default msg').click();
  await actions.getByRole('button', { name: 'Archive', exact: true }).click();
  await expect(row('Archive default msg')).toHaveCount(0);

  const archToast = page.locator('[data-testid="toast"]:not([data-ending-style])').filter({ hasText: 'Archived 1 message' });
  await expect(archToast).toBeVisible();
  await archToast.hover();

  const archiveFolder = await folderByName('Archive');
  expect(archiveFolder.total_count).toBe(1);
  expect(archiveFolder.unread_count).toBe(0);
  let archUID = 0;
  await expect.poll(async () => {
    archUID = await settledUID(archiveFolder.id, 'Archive default msg');
    return archUID;
  }).toBeGreaterThan(0);
  await expect.poll(async () => {
    const { flags } = await fakeMail.messageFlags(archUID, { mailbox: 'Archive' });
    return flags.includes('\\Seen') && flags.includes('\\Flagged');
  }).toBe(true);

  // Undo restores unread + starred locally and on the server.
  await archToast.getByRole('button', { name: 'Undo' }).click();
  await expect(row('Archive default msg')).toHaveAttribute('data-unread', 'true');
  await expect(item('Archive default msg').getByLabel('Starred')).toBeVisible();
  const inboxFolder = await folderByName('INBOX');
  let restoredArchUID = 0;
  await expect.poll(async () => {
    restoredArchUID = await settledUID(inboxFolder.id, 'Archive default msg');
    return restoredArchUID;
  }).toBeGreaterThan(0);
  await expect.poll(async () => {
    const { flags } = await fakeMail.messageFlags(restoredArchUID, { mailbox: 'INBOX' });
    return !flags.includes('\\Seen') && flags.includes('\\Flagged');
  }).toBe(true);

  // Move to custom folder under defaults keeps the message unread.
  await row('Move default msg').click();
  await actions.getByRole('button', { name: 'Move to folder' }).click();
  await page.getByTestId('mail-move-picker').getByRole('option', { name: /Projects/ }).click();
  await expect(row('Move default msg')).toHaveCount(0);
  const projectsFolder = await folderByName('Projects');
  await expect.poll(async () => (await folderByName('Projects')).unread_count).toBe(1);
  let projDefaultUID = 0;
  await expect.poll(async () => {
    projDefaultUID = await settledUID(projectsFolder.id, 'Move default msg');
    return projDefaultUID;
  }).toBeGreaterThan(0);
  await expect.poll(async () => {
    const { flags } = await fakeMail.messageFlags(projDefaultUID, { mailbox: 'Projects' });
    return !flags.includes('\\Seen');
  }).toBe(true);

  // 3. Flip all three preferences in Settings -> Mail and verify reload persistence.
  await page.goto('/settings/mail');
  await expect(trashBox).toBeChecked();
  await trashBox.uncheck();
  await expect(trashBox).not.toBeChecked();
  await expect(archiveBox).toBeEnabled();
  await archiveBox.uncheck();
  await expect(archiveBox).not.toBeChecked();
  await expect(moveBox).toBeEnabled();
  await moveBox.check();
  await expect(moveBox).toBeChecked();

  await page.reload();
  await expect(trashBox).not.toBeChecked();
  await expect(archiveBox).not.toBeChecked();
  await expect(moveBox).toBeChecked();

  // 4. Verify inverted behavior in /mail.
  await page.goto('/mail');

  // Trash keeps unread when mail_mark_read_on_trash is false.
  await row('Trash keep-unread msg').click();
  await actions.getByRole('button', { name: 'Trash', exact: true }).click();
  await expect(row('Trash keep-unread msg')).toHaveCount(0);
  const trashFolder = await folderByName('Trash');
  await expect.poll(async () => (await folderByName('Trash')).unread_count).toBe(1);
  let trashUID = 0;
  await expect.poll(async () => {
    trashUID = await settledUID(trashFolder.id, 'Trash keep-unread msg');
    return trashUID;
  }).toBeGreaterThan(0);
  await expect.poll(async () => {
    const { flags } = await fakeMail.messageFlags(trashUID, { mailbox: 'Trash' });
    return !flags.includes('\\Seen');
  }).toBe(true);

  // Archive keeps unread when mail_mark_read_on_archive is false.
  await row('Archive keep-unread msg').click();
  await actions.getByRole('button', { name: 'Archive', exact: true }).click();
  await expect(row('Archive keep-unread msg')).toHaveCount(0);
  const archiveAfter = await folderByName('Archive');
  await expect.poll(async () => (await folderByName('Archive')).unread_count).toBe(1);
  let archKeepUID = 0;
  await expect.poll(async () => {
    archKeepUID = await settledUID(archiveAfter.id, 'Archive keep-unread msg');
    return archKeepUID;
  }).toBeGreaterThan(0);
  await expect.poll(async () => {
    const { flags } = await fakeMail.messageFlags(archKeepUID, { mailbox: 'Archive' });
    return !flags.includes('\\Seen');
  }).toBe(true);

  // Move to folder marks read when mail_mark_read_on_move is true, and Undo restores unread.
  await row('Move mark-read msg').click();
  await actions.getByRole('button', { name: 'Move to folder' }).click();
  await page.getByTestId('mail-move-picker').getByRole('option', { name: /Projects/ }).click();
  await expect(row('Move mark-read msg')).toHaveCount(0);
  const moveToast = page.locator('[data-testid="toast"]:not([data-ending-style])').filter({ hasText: 'Moved 1 message to Projects' });
  await expect(moveToast).toBeVisible();
  await moveToast.hover();

  let movedReadUID = 0;
  await expect.poll(async () => {
    movedReadUID = await settledUID(projectsFolder.id, 'Move mark-read msg');
    return movedReadUID;
  }).toBeGreaterThan(0);
  await expect.poll(async () => {
    const { flags } = await fakeMail.messageFlags(movedReadUID, { mailbox: 'Projects' });
    return flags.includes('\\Seen');
  }).toBe(true);

  // Undo restores it back to Inbox as unread locally and on the server.
  await moveToast.getByRole('button', { name: 'Undo' }).click();
  await expect(row('Move mark-read msg')).toHaveAttribute('data-unread', 'true');
  let restoredMoveUID = 0;
  await expect.poll(async () => {
    restoredMoveUID = await settledUID(inboxFolder.id, 'Move mark-read msg');
    return restoredMoveUID;
  }).toBeGreaterThan(0);
  await expect.poll(async () => {
    const { flags } = await fakeMail.messageFlags(restoredMoveUID, { mailbox: 'INBOX' });
    return !flags.includes('\\Seen');
  }).toBe(true);

  // Verify Trash and Archive rows visually show unread in the list.
  await accountNav.getByRole('button', { name: /^Trash\b/ }).click();
  await expect(row('Trash keep-unread msg')).toHaveAttribute('data-unread', 'true');
  await accountNav.getByRole('button', { name: /^Archive\b/ }).click();
  await expect(row('Archive keep-unread msg')).toHaveAttribute('data-unread', 'true');
});

test('moves mail to Inbox from Trash, Archive, custom folders, and All Mail/Search with Undo while keeping Spam on Not spam', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, {
    mail_mark_read_delay: 'manual',
    mail_conversation_grouping: false,
    mail_mark_read_on_archive: false,
    mail_mark_read_on_trash: false,
  });
  await fakeMail.createMailbox('Junk', { specialUse: ['\\Junk'] });
  await fakeMail.createMailbox('Projects');
  await fakeMail.deliverMessage({
    from: 'Rowan Park <rowan@grove.example>',
    to: [fakeMail.username],
    subject: 'Stay in inbox',
    body: 'Already in Inbox.',
    headers: { 'Message-ID': '<m2i-inbox@grove.example>' },
    date: hoursAgo(1),
  });
  await fakeMail.deliverMessage({
    mailbox: 'Archive',
    from: 'Rowan Park <rowan@grove.example>',
    to: [fakeMail.username],
    subject: 'Archived brief',
    body: 'Unread archived message.',
    flags: ['\\Flagged'],
    headers: { 'Message-ID': '<m2i-archive@grove.example>' },
    date: hoursAgo(2),
  });
  await fakeMail.deliverMessage({
    mailbox: 'Trash',
    from: 'Rowan Park <rowan@grove.example>',
    to: [fakeMail.username],
    subject: 'Trashed memo',
    body: 'Unread trashed message.',
    headers: { 'Message-ID': '<m2i-trash@grove.example>' },
    date: hoursAgo(3),
  });
  await fakeMail.deliverMessage({
    mailbox: 'Projects',
    from: 'Rowan Park <rowan@grove.example>',
    to: [fakeMail.username],
    subject: 'Project note A',
    body: 'First custom folder message.',
    headers: { 'Message-ID': '<m2i-proj-a@grove.example>' },
    date: hoursAgo(4),
  });
  await fakeMail.deliverMessage({
    mailbox: 'Projects',
    from: 'Rowan Park <rowan@grove.example>',
    to: [fakeMail.username],
    subject: 'Project note B',
    body: 'Second custom folder message.',
    headers: { 'Message-ID': '<m2i-proj-b@grove.example>' },
    date: hoursAgo(5),
  });
  await fakeMail.deliverMessage({
    mailbox: 'Junk',
    from: 'Promo <promo@spam.example>',
    to: [fakeMail.username],
    subject: 'Spam offer',
    body: 'Stays on Not spam.',
    headers: { 'Message-ID': '<m2i-spam@spam.example>' },
    date: hoursAgo(6),
  });
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  const readingPane = page.getByTestId('mail-reading-pane');
  const row = (subject: string) => listPane.locator('.mail-message-row', { hasText: subject });
  const item = (subject: string) => listPane.locator('.mail-row-item', { hasText: subject });
  const menu = () => page.getByRole('menu').filter({ visible: true });
  const accountNav = page.getByTestId('mail-sidebar').getByRole('navigation', { name: 'Mail Accounts' });
  const unifiedNav = page.getByTestId('mail-sidebar').getByRole('navigation', { name: 'Unified views' });
  const toolbar = readingPane.getByRole('toolbar', { name: 'Message actions' });
  const bulkBar = page.getByTestId('mail-bulk-bar');
  const movedToast = (text: string) =>
    page.locator('[data-testid="toast"]:not([data-ending-style])').filter({ hasText: text });

  // 1. Inbox excludes Move to Inbox in toolbar and right-click menu.
  await row('Stay in inbox').click();
  await expect(toolbar.getByRole('button', { name: 'Move to Inbox', exact: true })).toHaveCount(0);
  await row('Stay in inbox').click({ button: 'right' });
  await expect(menu().getByRole('menuitem', { name: 'Move to Inbox', exact: true })).toHaveCount(0);
  await page.keyboard.press('Escape');

  // 2. Spam keeps Not spam and excludes Move to Inbox.
  await accountNav.getByRole('button', { name: /^(Junk|Spam)\b/ }).click();
  await row('Spam offer').click();
  await expect(toolbar.getByRole('button', { name: 'Not spam', exact: true })).toBeVisible();
  await expect(toolbar.getByRole('button', { name: 'Move to Inbox', exact: true })).toHaveCount(0);
  await row('Spam offer').click({ button: 'right' });
  await expect(menu().getByRole('menuitem', { name: 'Not spam', exact: true })).toBeVisible();
  await expect(menu().getByRole('menuitem', { name: 'Move to Inbox', exact: true })).toHaveCount(0);
  await page.keyboard.press('Escape');

  // 3. Trash: right-click Move to Inbox -> Undo restores to Trash -> Move to Inbox again lands in Inbox.
  await accountNav.getByRole('button', { name: /^Trash\b/ }).click();
  await expect(row('Trashed memo')).toBeVisible();
  await row('Trashed memo').click({ button: 'right' });
  await menu().getByRole('menuitem', { name: 'Move to Inbox', exact: true }).click();
  await expect(row('Trashed memo')).toHaveCount(0);
  const trashToast = movedToast('Moved 1 message to Inbox');
  await expect(trashToast).toBeVisible();
  await trashToast.hover();
  await trashToast.getByRole('button', { name: 'Undo' }).click();
  await expect(row('Trashed memo')).toBeVisible();
  await expect(row('Trashed memo')).toHaveAttribute('data-unread', 'true');

  // Move it to Inbox from the Trash reading toolbar, then dismiss its toast before Archive.
  await row('Trashed memo').click();
  await expect(toolbar.getByRole('button', { name: 'Move to Inbox', exact: true })).toBeVisible();
  await toolbar.getByRole('button', { name: 'Move to Inbox', exact: true }).click();
  await expect(row('Trashed memo')).toHaveCount(0);
  const trashSecondToast = movedToast('Moved 1 message to Inbox');
  await expect(trashSecondToast).toBeVisible();
  await trashSecondToast.getByRole('button', { name: 'Dismiss notice' }).click();
  await expect(trashSecondToast).toHaveCount(0);

  // 4. Archive: reading toolbar replaces Archive with Move to Inbox; Undo restores to Archive; moving to Inbox preserves unread & star.
  await accountNav.getByRole('button', { name: /^Archive\b/ }).click();
  await row('Archived brief').click();
  await expect(toolbar.getByRole('button', { name: 'Move to Inbox', exact: true })).toBeVisible();
  await expect(toolbar.getByRole('button', { name: 'Archive', exact: true })).toHaveCount(0);
  await toolbar.getByRole('button', { name: 'Move to Inbox', exact: true }).click();
  await expect(row('Archived brief')).toHaveCount(0);
  const archToast = movedToast('Moved 1 message to Inbox');
  await expect(archToast).toBeVisible();
  await archToast.hover();
  await archToast.getByRole('button', { name: 'Undo' }).click();
  await expect(row('Archived brief')).toBeVisible();
  await row('Archived brief').click();
  await toolbar.getByRole('button', { name: 'Move to Inbox', exact: true }).click();
  await expect(row('Archived brief')).toHaveCount(0);

  // 5. Custom folder (Projects): bulk Move to Inbox -> Undo restores both to Projects.
  await accountNav.getByRole('button', { name: /^Projects\b/ }).click();
  await expect(row('Project note A')).toBeVisible();
  await expect(row('Project note B')).toBeVisible();
  await row('Project note A').click();
  await row('Project note B').click({ modifiers: ['ControlOrMeta'] });
  await expect(bulkBar).toContainText('2 selected');
  await bulkBar.getByRole('button', { name: 'Move to Inbox', exact: true }).click();
  await expect(row('Project note A')).toHaveCount(0);
  await expect(row('Project note B')).toHaveCount(0);
  const bulkToast = movedToast('Moved 2 messages to Inbox');
  await expect(bulkToast).toBeVisible();
  await bulkToast.hover();
  await bulkToast.getByRole('button', { name: 'Undo' }).click();
  await expect(row('Project note A')).toBeVisible();
  await expect(row('Project note B')).toBeVisible();

  // 6. All Mail & Search: non-Inbox custom-folder item shows Move to Inbox; Inbox item hides it.
  await unifiedNav.getByRole('button', { name: 'All Mail', exact: true }).click();
  await row('Project note A').click();
  await expect(toolbar.getByRole('button', { name: 'Move to Inbox', exact: true })).toBeVisible();
  await row('Stay in inbox').click();
  await expect(toolbar.getByRole('button', { name: 'Move to Inbox', exact: true })).toHaveCount(0);

  await searchIn(page, 'mail', 'Stay in inbox');
  await expect(row('Stay in inbox')).toBeVisible();
  await row('Stay in inbox').click({ button: 'right' });
  await expect(menu().getByRole('menuitem', { name: 'Move to Inbox', exact: true })).toHaveCount(0);
  await page.keyboard.press('Escape');

  await searchIn(page, 'mail', 'Project note A');
  await expect(row('Project note A')).toBeVisible();
  await row('Project note A').click({ button: 'right' });
  await expect(menu().getByRole('menuitem', { name: 'Move to Inbox', exact: true })).toBeVisible();
  await menu().getByRole('menuitem', { name: 'Move to Inbox', exact: true }).click();

  // 7. Inbox now holds all moved messages, with Archived brief still unread and starred.
  const collapsedAcct = accountNav.locator('.mail-account-toggle[aria-expanded="false"]').first();
  if ((await collapsedAcct.count()) > 0) await collapsedAcct.click();
  await accountNav.getByRole('button', { name: /^Inbox\b/ }).click();
  await expect(row('Stay in inbox')).toBeVisible();
  await expect(row('Trashed memo')).toHaveAttribute('data-unread', 'true');
  await expect(row('Archived brief')).toHaveAttribute('data-unread', 'true');
  await expect(item('Archived brief').getByLabel('Starred')).toBeVisible();
  await expect(row('Project note A')).toHaveAttribute('data-unread', 'true');

  // 8. With conversation grouping on, All Mail and Starred expose Move to Inbox only on non-Inbox conversations.
  await setPreferences(context, origin, { mail_conversation_grouping: true });
  await page.reload();
  await unifiedNav.getByRole('button', { name: 'All Mail', exact: true }).click();
  await expect(row('Stay in inbox')).toBeVisible();
  await expect(row('Project note B')).toBeVisible();

  // Inbox-only conversation hides Move to Inbox in both right-click menu and reading toolbar.
  await row('Stay in inbox').click();
  const convToolbar = readingPane.getByRole('toolbar', { name: 'Conversation actions' });
  await expect(convToolbar.getByRole('button', { name: 'Move to Inbox', exact: true })).toHaveCount(0);
  await row('Stay in inbox').click({ button: 'right' });
  await expect(menu().getByRole('menuitem', { name: 'Move to Inbox', exact: true })).toHaveCount(0);
  await page.keyboard.press('Escape');

  // Custom-folder conversation exposes Move to Inbox in right-click menu and reading toolbar, and moves cleanly with Undo.
  await row('Project note B').click({ button: 'right' });
  await expect(menu().getByRole('menuitem', { name: 'Move to Inbox', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await row('Project note B').click();
  await expect(convToolbar.getByRole('button', { name: 'Move to Inbox', exact: true })).toBeVisible();
  await convToolbar.getByRole('button', { name: 'Move to Inbox', exact: true }).click();
  const convToast = movedToast('Moved 1 conversation to Inbox');
  await expect(convToast).toBeVisible();
  await expect(convToolbar.getByRole('button', { name: 'Move to Inbox', exact: true })).toHaveCount(0);
});
