import type { Page } from '@playwright/test';
import { admin, connectLocalBridgeMailAccount, expect, hoursAgo, post, searchIn, setPreferences, test, type FakeMailServer } from './instance';

test.use({ preSeedAdmin: true });

// Mail on a phone: one screen at a time, a bar of actions along the bottom of
// a message, and touch gestures on the list.
test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

async function seed(fakeMail: FakeMailServer, count: number) {
  for (let index = 0; index < count; index += 1) {
    const n = String(index + 1).padStart(2, '0');
    await fakeMail.deliverMessage({
      from: 'Rowan Park <rowan@grove.example>',
      to: [fakeMail.username],
      subject: `Trail note ${n}`,
      body: `Notes for stretch ${n} of the trail.`,
      headers: { 'Message-ID': `<phone-${n}@grove.example>` },
      date: hoursAgo(index + 1),
    });
  }
}

async function openMail(page: Page, context: Parameters<typeof post>[0], origin: string, fakeMail: FakeMailServer, count: number) {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, { mail_mark_read_delay: 'manual', mail_conversation_grouping: false });
  await seed(fakeMail, count);
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });
  await page.goto('/mail');
}

/** A finger on `selector`'s first match: down at its middle, then moved by `(dx, dy)`. */
async function touch(page: Page, selector: string) {
  const cdp = await page.context().newCDPSession(page);
  const target = page.locator(selector).first();
  await target.waitFor();
  const box = (await target.boundingBox())!;
  const at = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  const point = (dx: number, dy: number) => [{ x: at.x + dx, y: at.y + dy, id: 1 }];
  return {
    down: () => cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: point(0, 0) }),
    move: (dx: number, dy = 0) => cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: point(dx, dy) }),
    up: () => cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }),
  };
}

test('goes Mailboxes, list, message and back, keeping the list where it was', async ({ page, context, origin, fakeMail }) => {
  await openMail(page, context, origin, fakeMail, 30);
  const sidebar = page.getByTestId('pillar-sidebar');
  const listPane = page.getByTestId('mail-list-pane');
  const readingPane = page.getByTestId('mail-reading-pane');
  // On a phone the page scrolls, not the list.
  const scrollY = () => page.evaluate(() => window.scrollY);
  const tabBar = page.getByRole('link', { name: 'Drive' });

  // The list first, named by its folder, with no sidebar above it.
  await expect(listPane.getByRole('heading', { name: 'Inbox' })).toBeVisible();
  await expect(sidebar).toBeHidden();
  await expect(tabBar).toBeVisible();

  // Mailboxes is a screen of its own; picking a folder comes back to the list.
  await listPane.getByRole('button', { name: 'Mailboxes' }).click();
  await expect(sidebar).toBeVisible();
  await expect(listPane).toBeHidden();
  await page.goBack();
  await expect(sidebar).toBeHidden();
  await expect(listPane).toBeVisible();
  await listPane.getByRole('button', { name: 'Mailboxes' }).click();
  const accountNav = page.getByTestId('mail-sidebar').getByRole('navigation', { name: 'Mail Accounts' });
  await accountNav.getByRole('button', { name: /^Inbox\b/ }).click();
  await expect(sidebar).toBeHidden();
  await expect(listPane.getByRole('heading', { name: 'Inbox' })).toBeVisible();

  // A message far down the list fills the screen, with its actions along
  // the bottom and no tab bar.
  const far = listPane.getByRole('button', { name: /Trail note 24/ });
  await far.scrollIntoViewIfNeeded();
  const scrolled = await scrollY();
  expect(scrolled).toBeGreaterThan(0);
  await far.click();
  await expect(readingPane.getByRole('heading', { name: 'Trail note 24', exact: true })).toBeVisible();
  await expect(listPane).toBeHidden();
  await expect(tabBar).toBeHidden();
  const bar = readingPane.getByTestId('mail-thread-bar');
  for (const name of ['Archive', 'Trash', 'Snooze', 'Reply', 'More actions']) {
    await expect(bar.getByRole('button', { name, exact: true })).toBeVisible();
  }
  const barBox = (await bar.boundingBox())!;
  expect(barBox.y + barBox.height).toBeLessThanOrEqual(844);
  expect(barBox.y + barBox.height).toBeGreaterThan(844 - 8);
  const body = (await readingPane.locator('.mail-reader-body').boundingBox())!;
  expect(body.height).toBeGreaterThanOrEqual(844 * 0.6);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);

  // The browser's Back returns to the list, scrolled as it was.
  await page.goBack();
  await expect(listPane).toBeVisible();
  await expect(readingPane).toBeHidden();
  await expect(tabBar).toBeVisible();
  await expect.poll(scrollY).toBe(scrolled);

  // So does the arrow at the top of the message.
  await far.click();
  await expect(readingPane.getByRole('heading', { name: 'Trail note 24', exact: true })).toBeVisible();
  await readingPane.getByRole('button', { name: /^Back to / }).click();
  await expect(listPane).toBeVisible();
  await expect.poll(scrollY).toBe(scrolled);
});

test('search opens in the Workspace Header and stays as it was after reading a result', async ({ page, context, origin, fakeMail }) => {
  await openMail(page, context, origin, fakeMail, 4);
  const listPane = page.getByTestId('mail-list-pane');
  const readingPane = page.getByTestId('mail-reading-pane');
  const search = page.getByTestId('header-search-input');

  await expect(search).toBeHidden();
  // Workspace Header search trigger is visible on Mail's phone list screen.
  await expect(page.getByTestId('header-search-trigger')).toBeVisible();
  await searchIn(page, 'mail', 'note 03');
  const hits = page.getByTestId('mail-search-results').locator('.mail-message-row');
  await expect(hits).toHaveCount(1);

  await hits.first().click();
  await expect(readingPane.getByRole('heading', { name: 'Trail note 03', exact: true })).toBeVisible();
  await page.goBack();
  await expect(search).toHaveValue('note 03');
  await expect(hits).toHaveCount(1);

  // Unread lives in Filter, and shows as a removable inline lowercase pill in the header search bar.
  await listPane.getByRole('button', { name: 'Filter', exact: true }).click();
  const filters = page.getByTestId('mail-filter');
  await filters.getByRole('checkbox', { name: 'Unread' }).check();
  await page.keyboard.press('Escape');
  await expect(search).toHaveValue('note 03');
  await expect(listPane.getByRole('list', { name: 'Filters in use' })).toHaveCount(0);
  await expect(page.getByTestId('header-search-filter')).toHaveText(['is:unread']);
  await page.getByRole('button', { name: 'Remove filter: is:unread' }).click();
  await expect(search).toHaveValue('note 03');

  // Close search clears the search and dismisses the phone search bar.
  await page.getByTestId('header-search-close').click();
  await expect(search).toBeHidden();
  await expect(listPane.locator('.mail-message-row')).toHaveCount(4);
});

test('the bottom bar archives the open message, and More holds View source and the rest', async ({ page, context, origin, fakeMail }) => {
  await openMail(page, context, origin, fakeMail, 3);
  const listPane = page.getByTestId('mail-list-pane');
  const readingPane = page.getByTestId('mail-reading-pane');
  const rows = listPane.locator('.mail-message-row');
  await expect(rows).toHaveCount(3);

  await rows.filter({ hasText: 'Trail note 02' }).click();
  const bar = readingPane.getByTestId('mail-thread-bar');
  await expect(bar.getByRole('button', { name: 'View source', exact: true })).toHaveCount(0);
  await expect(bar.getByRole('button', { name: 'Move to Inbox', exact: true })).toHaveCount(0);
  await bar.getByRole('button', { name: 'More actions' }).click();
  const menu = page.getByRole('menu').filter({ visible: true });
  for (const name of ['Reply all', 'Forward', 'Move to folder', 'Star', 'Mark read', 'Spam', 'View source', 'Print']) {
    await expect(menu.getByRole('menuitem', { name, exact: true })).toBeVisible();
  }
  await expect(menu.getByRole('menuitem', { name: 'Move to Inbox', exact: true })).toHaveCount(0);
  const starItem = menu.getByRole('menuitem', { name: 'Star', exact: true });
  await expect(starItem.locator('svg')).toHaveCSS('fill', 'none');
  await starItem.click();
  await bar.getByRole('button', { name: 'More actions' }).click();
  const unstarItem = menu.getByRole('menuitem', { name: 'Unstar', exact: true });
  await expect(unstarItem).toBeVisible();
  await expect(unstarItem.locator('svg')).not.toHaveCSS('fill', 'none');
  await menu.getByRole('menuitem', { name: 'View source', exact: true }).click();
  const sourceDialog = page.getByTestId('mail-source-dialog');
  await expect(sourceDialog).toBeVisible();
  await expect(sourceDialog).toContainText('Trail note 02');
  await sourceDialog.getByRole('button', { name: 'Close original message', exact: true }).click();
  await expect(sourceDialog).toBeHidden();

  await bar.getByRole('button', { name: 'Archive', exact: true }).click();
  await expect(page.getByTestId('toast').filter({ hasText: 'Archived 1 message' })).toBeVisible();
  await expect(rows).toHaveCount(2);
  await expect(rows.filter({ hasText: 'Trail note 02' })).toHaveCount(0);

  // In Archive on a phone, Move to Inbox replaces Archive on the bottom bar and supports Undo.
  await listPane.getByRole('button', { name: 'Mailboxes' }).click();
  const accountNav = page.getByTestId('mail-sidebar').getByRole('navigation', { name: 'Mail Accounts' });
  await accountNav.getByRole('button', { name: /^Archive\b/ }).click();
  await expect(rows.filter({ hasText: 'Trail note 02' })).toBeVisible();
  await rows.filter({ hasText: 'Trail note 02' }).click();
  await expect(bar.getByRole('button', { name: 'Move to Inbox', exact: true })).toBeVisible();
  await bar.getByRole('button', { name: 'Move to Inbox', exact: true }).click();
  const movedToast = page.locator('[data-testid="toast"]:not([data-ending-style])').filter({ hasText: 'Moved 1 message to Inbox' });
  await expect(movedToast).toBeVisible();
  await expect(rows.filter({ hasText: 'Trail note 02' })).toHaveCount(0);
  await movedToast.getByRole('button', { name: 'Undo' }).click();
  await expect(rows.filter({ hasText: 'Trail note 02' })).toBeVisible();
});

test('swiping a row left archives it; a short swipe springs back', async ({ page, context, origin, fakeMail }) => {
  await openMail(page, context, origin, fakeMail, 3);
  const listPane = page.getByTestId('mail-list-pane');
  const rows = listPane.locator('.mail-message-row');
  const item = (subject: string) => `li.mail-row-item:has-text("${subject}")`;
  await expect(rows).toHaveCount(3);

  // Not far enough: the row stays, and nothing opens.
  const short = await touch(page, item('Trail note 01'));
  await short.down();
  await short.move(-30);
  await short.move(-60);
  await expect(page.locator(item('Trail note 01'))).toHaveAttribute('data-swipe', 'moving');
  await short.up();
  await expect(page.locator(item('Trail note 01'))).not.toHaveAttribute('data-swipe', /.*/);
  await expect(rows).toHaveCount(3);
  await expect(page.getByTestId('mail-reading-pane')).toBeHidden();

  // Past a third of the row: it goes to Archive.
  const long = await touch(page, item('Trail note 01'));
  await long.down();
  await long.move(-30);
  await long.move(-220);
  await expect(page.locator(item('Trail note 01'))).toHaveAttribute('data-swipe', 'armed');
  await long.up();
  await expect(rows).toHaveCount(2);
  await expect(page.getByTestId('toast').filter({ hasText: 'Archived 1 message' })).toBeVisible();
  await expect(page.getByTestId('mail-reading-pane')).toBeHidden();
});

test('pressing and holding a row enters touch multi-select with Done; scroll cancels long-press', async ({ page, context, origin, fakeMail }) => {
  await page.clock.install();
  await openMail(page, context, origin, fakeMail, 3);
  const listPane = page.getByTestId('mail-list-pane');
  const bulkBar = page.getByTestId('mail-bulk-bar');
  await expect(listPane.locator('.mail-message-row')).toHaveCount(3);
  await expect(listPane.getByRole('checkbox')).toHaveCount(0);

  // Moving vertically (scrolling) beyond slop cancels the pending long-press.
  const scrollCancel = await touch(page, 'li.mail-row-item:has-text("Trail note 01")');
  await scrollCancel.down();
  await scrollCancel.move(0, -24);
  await page.clock.fastForward(600);
  await scrollCancel.up();
  await expect(bulkBar).toHaveCount(0);
  await expect(page.getByTestId('mail-reading-pane')).toBeHidden();

  // Holding still enters touch multi-select mode with a visible "N selected · Done" bar.
  const hold = await touch(page, 'li.mail-row-item:has-text("Trail note 01")');
  await hold.down();
  await page.clock.fastForward(550);
  await expect(bulkBar).toContainText('1 selected');
  const doneButton = bulkBar.getByRole('button', { name: 'Done', exact: true });
  await expect(doneButton).toBeVisible();
  await hold.up();
  await expect(page.getByTestId('mail-reading-pane')).toBeHidden();

  // While in touch multi-select mode, taps toggle rows instead of opening them.
  await listPane.locator('.mail-message-row', { hasText: 'Trail note 02' }).tap();
  await expect(bulkBar).toContainText('2 selected');
  await expect(page.getByTestId('mail-reading-pane')).toBeHidden();

  await listPane.locator('.mail-message-row', { hasText: 'Trail note 02' }).tap();
  await expect(bulkBar).toContainText('1 selected');

  // Done exits touch multi-select mode cleanly.
  await doneButton.click();
  await expect(bulkBar).toHaveCount(0);

  // Re-enter via long-press, add a second row, and archive both from the bulk bar.
  const holdAgain = await touch(page, 'li.mail-row-item:has-text("Trail note 01")');
  await holdAgain.down();
  await page.clock.fastForward(550);
  await expect(bulkBar).toContainText('1 selected');
  await holdAgain.up();
  await listPane.locator('.mail-message-row', { hasText: 'Trail note 02' }).tap();
  await expect(bulkBar).toContainText('2 selected');

  await bulkBar.getByRole('button', { name: 'Archive', exact: true }).click();
  await expect(listPane.locator('.mail-message-row')).toHaveCount(1);
});

test('a message header keeps a long address on one line, and Back names the list', async ({ page, context, origin, fakeMail }) => {
  await post(context, origin, '/auth/setup', admin);
  const address = 'devon.ortiz.workshop-bench-orders@workshop-collective.example';
  await fakeMail.deliverMessage({
    from: `Devon Ortiz <${address}>`,
    to: ['Alice <alice@example.test>'],
    subject: 'Workshop bench',
    body: 'The bench is 180 cm long.',
  });
  await setPreferences(context, origin, { mail_conversation_grouping: false });
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  await expect(listPane.getByRole('heading', { name: 'Inbox', exact: true })).toBeVisible();
  await listPane.getByRole('button', { name: /Workshop bench/ }).click();
  const reading = page.getByTestId('mail-reading-pane');
  await expect(reading.getByRole('heading', { name: 'Workshop bench', exact: true })).toBeVisible();

  // The address sits on the name's line, cut short rather than wrapped, and
  // its tooltip holds all of it.
  const sender = reading.locator('.mail-header-sender');
  const name = sender.getByRole('button', { name: 'Devon Ortiz', exact: true });
  const shown = sender.locator('.mail-sender-address');
  await expect(shown).toHaveAttribute('title', address);
  const nameBox = (await name.boundingBox())!;
  const addressBox = (await shown.boundingBox())!;
  expect(addressBox.height).toBeLessThan(nameBox.height * 1.5);
  expect(Math.abs(addressBox.y + addressBox.height / 2 - (nameBox.y + nameBox.height / 2))).toBeLessThanOrEqual(4);
  // Cut short, it loses the end of the name before the @, so the domain
  // still starts in view.
  const local = shown.locator('.mail-sender-local');
  const domain = shown.locator('.mail-sender-domain');
  await expect(domain).toHaveText('@workshop-collective.example');
  expect(await local.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
  const domainBox = (await domain.boundingBox())!;
  expect(domainBox.width).toBeGreaterThan(30);
  expect(domainBox.x + 8).toBeLessThanOrEqual(addressBox.x + addressBox.width);

  // "to me" sits right under the sender.
  const recipients = reading.getByRole('button', { name: 'to me', exact: true });
  const toBox = (await recipients.boundingBox())!;
  expect(toBox.y).toBeGreaterThanOrEqual(nameBox.y + nameBox.height - 2);
  expect(toBox.y - (nameBox.y + nameBox.height)).toBeLessThanOrEqual(12);

  // Reply lives in the bottom bar, and Reply all and Forward under More, so
  // the message has no reply row of its own.
  await expect(reading.getByRole('group', { name: 'Reply' })).toBeHidden();
  await page.getByRole('button', { name: 'More actions' }).click();
  await expect(page.getByRole('menuitem', { name: 'Reply all' })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'Forward' })).toBeVisible();
  await page.keyboard.press('Escape');

  // Back names the list it returns to.
  await reading.getByRole('button', { name: 'Back to Inbox', exact: true }).click();
  await expect(listPane).toBeVisible();
});

test('a reply on a phone fits the screen: one scrolling format row and Plain text in full', async ({ page, context, origin, fakeMail }) => {
  await post(context, origin, '/auth/setup', admin);
  await fakeMail.deliverMessage({
    from: 'Devon Ortiz <devon.ortiz.workshop-bench-orders@workshop-collective.example>',
    to: [fakeMail.username],
    subject: 'Workshop bench',
    body: 'The bench is 180 cm long.',
  });
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal', smtp_host: fakeMail.smtpHost, smtp_port: fakeMail.smtpPort });

  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  await listPane.getByRole('button', { name: /Workshop bench/ }).click();
  const reading = page.getByTestId('mail-reading-pane');
  await expect(reading.getByRole('heading', { name: 'Workshop bench', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Reply', exact: true }).last().click();
  await expect(page.getByTestId('compose-body')).toBeVisible();

  // A long address in To never pushes the page sideways.
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  const sheet = page.getByTestId('compose-sheet').or(reading.locator('.compose-sheet')).first();
  const sheetBox = (await sheet.boundingBox())!;

  // The Send shortcut hint is for keyboards, so it is gone here.
  await expect(sheet.locator('.compose-kbd')).toBeHidden();

  // The formatting buttons stay on one row, which scrolls.
  const toolbar = sheet.getByRole('toolbar', { name: 'Formatting' });
  const tops = await toolbar.getByRole('button').evaluateAll((buttons) => buttons.map((b) => Math.round(b.getBoundingClientRect().top)));
  expect(new Set(tops).size).toBe(1);

  // Plain text shows in full inside the reply.
  const plain = sheet.locator('.compose-plain-switch');
  await expect(plain).toHaveText('Plain text');
  const plainBox = (await plain.boundingBox())!;
  expect(plainBox.x + plainBox.width).toBeLessThanOrEqual(sheetBox.x + sheetBox.width);
  expect(await plain.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
});

test('flat reader runs edge to edge with 16px gutter, keeps embedded cards hairline-bordered without shadows, and preserves list density', async ({ page, context, origin, fakeMail }) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, { mail_mark_read_delay: 'manual', mail_conversation_grouping: true });

  const ics = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Test//EN', 'METHOD:REQUEST',
    'BEGIN:VEVENT',
    'UID:phone-reader-invite@example.com',
    'SEQUENCE:0',
    'DTSTAMP:20291201T120000Z',
    'DTSTART:20291210T160000Z',
    'DTEND:20291210T170000Z',
    'SUMMARY:Trailhead sync',
    'LOCATION:North Ridge',
    'ORGANIZER;CN=Ada Organizer:mailto:ada@example.com',
    'ATTENDEE;CN=Ada Organizer;PARTSTAT=ACCEPTED:mailto:ada@example.com',
    `ATTENDEE;CN=Alice;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${fakeMail.username}`,
    'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n');

  await fakeMail.deliverMessage({
    from: 'Ada Organizer <ada@example.com>',
    to: [fakeMail.username],
    subject: 'Trailhead sync',
    body: 'Opening thread message before the invite.',
    headers: { 'Message-ID': '<phone-thread-1@example.com>' },
    date: hoursAgo(3),
  });

  const rawReplyWithInviteAndAttachment = [
    'From: Ada Organizer <ada@example.com>',
    `To: ${fakeMail.username}`,
    'Subject: Re: Trailhead sync',
    'Message-ID: <phone-thread-2@example.com>',
    'In-Reply-To: <phone-thread-1@example.com>',
    'References: <phone-thread-1@example.com>',
    'Date: Sat, 01 Dec 2029 13:00:00 +0000',
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="mix"',
    '',
    '--mix',
    'Content-Type: multipart/alternative; boundary="alt"',
    '',
    '--alt',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'See attached route map and calendar invite.',
    '--alt',
    'Content-Type: text/calendar; charset=utf-8; method=REQUEST',
    '',
    ics,
    '--alt--',
    '--mix',
    'Content-Type: text/plain; charset=utf-8; name="route.txt"',
    'Content-Disposition: attachment; filename="route.txt"',
    '',
    'North Ridge to Summit loop.',
    '--mix--',
    '',
  ].join('\r\n');

  await fakeMail.deliverMessage({
    subject: 'Re: Trailhead sync',
    body: '',
    raw: rawReplyWithInviteAndAttachment,
  });

  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });
  await page.goto('/mail');

  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.surface)).toBe('phone');

  const listPane = page.getByTestId('mail-list-pane');
  const firstRow = listPane.locator('.mail-message-row').first();
  await expect(firstRow).toBeVisible();

  // Compact list rows run edge-to-edge with 16px side gutter and >= 44px height.
  const compactMetrics = await firstRow.evaluate((el) => {
    const cs = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return {
      left: Math.round(rect.left),
      width: Math.round(rect.width),
      height: rect.height,
      paddingLeft: cs.paddingLeft,
      paddingRight: cs.paddingRight,
    };
  });
  expect(compactMetrics.left).toBe(0);
  expect(compactMetrics.width).toBe(390);
  expect(compactMetrics.height).toBeGreaterThanOrEqual(44);
  expect(compactMetrics.paddingLeft).toBe('16px');
  expect(compactMetrics.paddingRight).toBe('16px');
  await expect(firstRow.locator('.mail-row-avatar')).toHaveCount(0);

  // Switching to Comfortable density via the bottom-sheet menu works on phone.
  await listPane.getByTestId('mail-density-menu').click();
  const densityMenu = page.getByRole('menu', { name: 'Row density' });
  await expect(densityMenu).toBeVisible();
  await expect(densityMenu).toHaveAttribute('data-phone-form', 'sheet');
  await densityMenu.getByRole('menuitemradio', { name: 'Comfortable' }).click();
  await expect(listPane.locator('.mail-message-list')).toHaveAttribute('data-density', 'comfortable');
  await expect(firstRow.locator('.mail-row-avatar')).toBeVisible();

  // Open the conversation and verify flat edge-to-edge message layout.
  await firstRow.click();
  const reading = page.getByTestId('mail-reading-pane');
  const firstMessage = reading.locator('.mail-conversation-message').first();
  await expect(firstMessage).toBeVisible();
  await expect(reading.locator('.mail-invite-card')).toBeVisible();
  await expect(reading.locator('.mail-attachment-row')).toBeVisible();

  const messageStyles = await firstMessage.evaluate((el) => {
    const cs = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    const summary = el.querySelector(':scope > summary')!;
    const summaryCS = getComputedStyle(summary);
    const content = el.querySelector('.mail-conversation-content')!;
    const contentCS = getComputedStyle(content);
    return {
      left: Math.round(rect.left),
      width: Math.round(rect.width),
      marginLeft: cs.marginLeft,
      marginRight: cs.marginRight,
      borderRadius: cs.borderTopLeftRadius,
      boxShadow: cs.boxShadow,
      borderBottomWidth: cs.borderBottomWidth,
      summaryPaddingLeft: summaryCS.paddingLeft,
      summaryPaddingRight: summaryCS.paddingRight,
      contentPaddingLeft: contentCS.paddingLeft,
      contentPaddingRight: contentCS.paddingRight,
    };
  });
  expect(messageStyles.left).toBe(0);
  expect(messageStyles.width).toBe(390);
  expect(messageStyles.marginLeft).toBe('0px');
  expect(messageStyles.marginRight).toBe('0px');
  expect(messageStyles.borderRadius).toBe('0px');
  expect(messageStyles.boxShadow).toBe('none');
  expect(messageStyles.borderBottomWidth).toBe('1px');
  expect(messageStyles.summaryPaddingLeft).toBe('16px');
  expect(messageStyles.summaryPaddingRight).toBe('16px');
  expect(messageStyles.contentPaddingLeft).toBe('16px');
  expect(messageStyles.contentPaddingRight).toBe('16px');

  // Embedded objects keep a crisp 1px hairline border and zero shadow.
  for (const selector of ['.mail-invite-card', '.mail-attachment-row']) {
    const cardStyles = await reading.locator(selector).first().evaluate((el) => {
      const cs = getComputedStyle(el);
      return {
        borderTopWidth: cs.borderTopWidth,
        boxShadow: cs.boxShadow,
      };
    });
    expect(cardStyles.borderTopWidth).toBe('1px');
    expect(cardStyles.boxShadow).toBe('none');
  }

  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('More actions, Move to folder, and Snooze open as phone bottom sheets and Back closes each sheet before leaving the message', async ({ page, context, origin, fakeMail }) => {
  await openMail(page, context, origin, fakeMail, 3);
  const listPane = page.getByTestId('mail-list-pane');
  const reading = page.getByTestId('mail-reading-pane');

  await listPane.locator('.mail-message-row', { hasText: 'Trail note 02' }).click();
  const heading = reading.getByRole('heading', { name: 'Trail note 02', exact: true });
  await expect(heading).toBeVisible();
  const bar = reading.getByTestId('mail-thread-bar');

  async function expectBottomSheet(locator: ReturnType<Page['locator']>) {
    await expect(locator).toBeVisible();
    await expect(locator).toHaveAttribute('data-phone-form', 'sheet');
    await expect
      .poll(async () => {
        const box = await locator.boundingBox();
        if (!box) return null;
        return {
          x: Math.round(box.x),
          width: Math.round(box.width),
          bottom: Math.round(box.y + box.height),
        };
      })
      .toEqual({ x: 0, width: 390, bottom: 844 });
  }

  // 1) More actions opens as a bottom sheet; Back closes ONLY the menu, staying on the message.
  await bar.getByRole('button', { name: 'More actions' }).click();
  const moreMenu = page.getByRole('menu').filter({ visible: true });
  await expectBottomSheet(moreMenu);
  await expect(moreMenu.locator('.phone-sheet-handle')).toBeVisible();
  await page.goBack();
  await expect(moreMenu).toHaveCount(0);
  await expect(heading).toBeVisible();

  // 2) Move to folder opens as a bottom sheet; Back closes ONLY the picker, staying on the message.
  await bar.getByRole('button', { name: 'More actions' }).click();
  await page.getByRole('menu').filter({ visible: true }).getByRole('menuitem', { name: 'Move to folder', exact: true }).click();
  const movePicker = page.getByTestId('mail-move-picker');
  await expectBottomSheet(movePicker);
  await expect(movePicker.getByTestId('mail-move-picker-handle')).toBeVisible();
  await page.goBack();
  await expect(movePicker).toHaveCount(0);
  await expect(heading).toBeVisible();

  // 3) Snooze opens as a bottom sheet; Back closes ONLY Snooze, staying on the message.
  await bar.getByTestId('mail-snooze-toolbar').click();
  const snoozeSheet = page.getByTestId('mail-snooze-sheet');
  await expectBottomSheet(snoozeSheet);
  await expect(snoozeSheet.getByTestId('mail-snooze-sheet-handle')).toBeVisible();
  await expect(snoozeSheet.getByRole('menuitem', { name: /^Tomorrow/ })).toBeVisible();
  await page.goBack();
  await expect(snoozeSheet).toBeHidden();
  await expect(heading).toBeVisible();

  // 4) Next Back leaves the message and returns to the list.
  await page.goBack();
  await expect(listPane).toBeVisible();
  await expect(reading).toBeHidden();
});
