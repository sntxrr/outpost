import type { Page } from '@playwright/test';
import { addRecipient, admin, connectLocalBridgeMailAccount, connectSendingAccount, expect, hoursAgo, pickDate, pickTime, post, setPreferences, test, type FakeMailServer } from './instance';

test.use({ preSeedAdmin: true });

const subjects = ['Alder report', 'Beech notes', 'Cedar invoice'] as const;

/** Matches an active toast (excluding toasts still running their exit transition). */
function liveToast(page: Page, text: string | RegExp) {
  return page.locator('[data-testid="toast"]:not([data-ending-style])').filter({ hasText: text });
}

async function seed(fakeMail: FakeMailServer, list: readonly string[], username?: string) {
  for (const [index, subject] of list.entries()) {
    await fakeMail.deliverMessage({
      username,
      from: 'Rowan Park <rowan@grove.example>',
      to: [username ?? fakeMail.username],
      subject,
      body: `About the ${subject.toLowerCase()}.`,
      headers: { 'Message-ID': `<undo-${username ?? 'me'}-${index}@grove.example>` },
      date: hoursAgo(index + 1),
    });
  }
}

test('E then Z puts the message back in the Inbox, unread and open; Ctrl+Z and the Undo button work too', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, { mail_mark_read_delay: 'manual', mail_conversation_grouping: false });
  await seed(fakeMail, subjects);
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  const rows = listPane.locator('.mail-message-row');
  const row = (subject: string) => listPane.locator('.mail-message-row', { hasText: subject });
  const openRow = listPane.locator('.mail-message-row[aria-current="true"]');
  const toast = (text: string | RegExp) => liveToast(page, text);

  await expect(rows).toHaveCount(3);
  await row('Alder report').click();
  await expect(openRow).toContainText('Alder report');
  await expect(row('Alder report')).toHaveAttribute('data-unread', 'true');

  // E archives and opens the next message; the notice sits bottom-center.
  await page.keyboard.press('e');
  await expect(row('Alder report')).toHaveCount(0);
  await expect(openRow).toContainText('Beech notes');
  const archivedToast = toast('Archived 1 message');
  await expect(archivedToast).toBeVisible();
  await expect(archivedToast).toHaveCSS('opacity', '1');
  const viewport = page.viewportSize()!;
  const notice = (await archivedToast.boundingBox())!;
  expect(Math.abs((notice.x + notice.width / 2) - viewport.width / 2)).toBeLessThanOrEqual(2);
  expect(notice.y + notice.height).toBeLessThanOrEqual(viewport.height);
  expect(viewport.height - (notice.y + notice.height)).toBeLessThanOrEqual(32);

  // Z puts it back: in the Inbox, still unread, and open again.
  await page.keyboard.press('z');
  await expect(row('Alder report')).toHaveAttribute('data-unread', 'true');
  await expect(openRow).toContainText('Alder report');
  await expect(rows).toHaveCount(3);
  await expect(row('Alder report')).toHaveAttribute('data-unread', 'true');

  // Star Alder report, move it to Trash with #, then Ctrl+Z restores it unread and starred.
  const item = (subject: string) => listPane.locator('.mail-row-item', { hasText: subject });
  await page.keyboard.press('s');
  await expect(item('Alder report').getByLabel('Starred')).toBeVisible();
  await page.keyboard.press('#');
  await expect(row('Alder report')).toHaveCount(0);
  await expect(toast('Moved "Alder report" to Trash')).toBeVisible();
  await page.keyboard.press('Control+z');
  await expect(openRow).toContainText('Alder report');
  await expect(rows).toHaveCount(3);
  await expect(row('Alder report')).toHaveAttribute('data-unread', 'true');
  await expect(item('Alder report').getByLabel('Starred')).toBeVisible();

  // The Undo button undoes a snooze of the middle message: it is back, and
  // nothing is snoozed.
  const unified = page.getByTestId('mail-sidebar').getByRole('navigation', { name: 'Unified views' });
  await row('Beech notes').click();
  await expect(openRow).toContainText('Beech notes');
  await page.keyboard.press('b');
  await page.getByRole('menu').filter({ visible: true }).getByRole('menuitem', { name: /^Tomorrow/ }).click();
  await expect(row('Beech notes')).toHaveCount(0);
  const snoozedToast = toast(/Snoozed 1 message until/);
  await expect(snoozedToast).toBeVisible();
  await expect(unified.getByRole('button', { name: /^Snoozed/ })).toHaveAccessibleName(/^Snoozed\s*1$/);
  await snoozedToast.getByRole('button', { name: 'Undo' }).click();
  await expect(openRow).toContainText('Beech notes');
  await expect(rows).toHaveCount(3);
  await expect(unified.getByRole('button', { name: /^Snoozed/ })).toHaveAccessibleName(/^Snoozed$/);
  // Back where it was in the list, not at the top as a wake would put it.
  await expect(rows.nth(1)).toContainText('Beech notes');

  // Nothing is left in Archive or Trash.
  const accountNav = page.getByTestId('mail-sidebar').getByRole('navigation', { name: 'Mail Accounts' });
  await accountNav.getByRole('button', { name: /^Archive\b/ }).click();
  await expect(rows).toHaveCount(0);
  await accountNav.getByRole('button', { name: /^Trash\b/ }).click();
  await expect(rows).toHaveCount(0);
});

test('undoing a bulk archive in All Inboxes puts each message back in its own account', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, { mail_mark_read_delay: 'manual', mail_conversation_grouping: false });
  const work = { username: 'work@example.test', password: 'work-secret-pw' };
  await fakeMail.addAccount(work.username, work.password);
  await fakeMail.createMailbox('Archive', { username: work.username, specialUse: ['\\Archive'] });
  await seed(fakeMail, subjects);
  await seed(fakeMail, ['Dogwood estimate', 'Elm schedule', 'Fir budget'], work.username);
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });
  await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Work',
    email: work.username,
    username: work.username,
    password: work.password,
  });

  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  const rows = listPane.locator('.mail-message-row');
  const unified = page.getByTestId('mail-sidebar').getByRole('navigation', { name: 'Unified views' });
  await unified.getByRole('button', { name: /^All Inboxes\b/ }).click();
  await expect(rows).toHaveCount(6);

  await page.keyboard.press('ControlOrMeta+a');
  const bulkBar = page.getByTestId('mail-bulk-bar');
  await expect(bulkBar).toContainText('6 selected');
  await bulkBar.getByRole('button', { name: 'Archive', exact: true }).click();
  await expect(rows).toHaveCount(0);

  const toast = liveToast(page, 'Archived 6 messages');
  await expect(toast).toBeVisible();
  await toast.getByRole('button', { name: 'Undo' }).click();
  await expect(rows).toHaveCount(6);
  // The rows come back checked, as they were.
  await expect(bulkBar).toContainText('6 selected');
  for (const row of await rows.all()) await expect(row).toHaveAttribute('data-unread', 'true');

  // Each account's Inbox has its own three again, and Archive is empty.
  const accountNav = page.getByTestId('mail-sidebar').getByRole('navigation', { name: 'Mail Accounts' });
  const personal = accountNav.locator('.mail-account-group', { hasText: 'Personal' });
  const workNav = accountNav.locator('.mail-account-group', { hasText: 'Work' });
  for (const [nav, mine] of [[personal, subjects], [workNav, ['Dogwood estimate', 'Elm schedule', 'Fir budget']]] as const) {
    const toggle = nav.locator('> .mail-account-toggle[aria-expanded="false"]');
    if ((await toggle.count()) > 0) await toggle.click();
    await nav.getByRole('button', { name: /^Inbox\b/ }).click();
    await expect(rows).toHaveCount(3);
    for (const subject of mine) await expect(listPane.locator('.mail-message-row', { hasText: subject })).toBeVisible();
    await nav.getByRole('button', { name: /^Archive\b/ }).click();
    await expect(rows).toHaveCount(0);
  }
});

test('Undo Send on a Mail-first meeting invite restores invite fields with zero orphan Calendar events and removing clears the invite', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await connectSendingAccount(context, origin, fakeMail, { undoSendSeconds: 30 });
  await setPreferences(context, origin, { calendar_timezone: 'America/New_York' });

  await page.goto('/mail');
  await page.getByRole('button', { name: 'Compose', exact: true }).click();
  const sheet = page.getByTestId('compose-sheet');
  await expect(sheet).toBeVisible();

  await sheet.getByTestId('compose-invite-toggle').click();
  const strip = sheet.getByTestId('compose-invite-strip');
  await expect(strip).toBeVisible();

  await addRecipient(sheet, 'samira@studio.example', 'To');
  await sheet.getByLabel('Subject', { exact: true }).fill('Undoable sync');
  await pickDate(strip.getByTestId('compose-invite-start-date'), '2027-04-12');
  await pickTime(strip.getByTestId('compose-invite-start-time'), '10:00');
  await pickDate(strip.getByTestId('compose-invite-end-date'), '2027-04-12');
  await pickTime(strip.getByTestId('compose-invite-end-time'), '11:00');
  await strip.getByLabel('Location', { exact: true }).fill('Studio B');
  await strip.getByLabel('Video meeting link', { exact: true }).fill('https://meet.google.com/xyz-abcd-efg');
  await strip.getByRole('combobox', { name: 'Repeat', exact: true }).selectOption('daily');

  await sheet.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(sheet).toHaveCount(0);

  const notice = page.getByTestId('compose-notice');
  await expect(notice.getByTestId('send-undo')).toBeVisible();
  await notice.getByTestId('send-undo').click();

  // Composer reopens with every invite field restored.
  await expect(sheet).toBeVisible();
  await expect(strip).toBeVisible();
  await expect(sheet.getByLabel('Subject', { exact: true })).toHaveValue('Undoable sync');
  await expect(strip.getByTestId('compose-invite-start-date')).toHaveAttribute('data-value', '2027-04-12');
  await expect(strip.getByTestId('compose-invite-start-time')).toHaveAttribute('data-value', '10:00');
  await expect(strip.getByTestId('compose-invite-end-date')).toHaveAttribute('data-value', '2027-04-12');
  await expect(strip.getByTestId('compose-invite-end-time')).toHaveAttribute('data-value', '11:00');
  await expect(strip.getByLabel('Location', { exact: true })).toHaveValue('Studio B');
  await expect(strip.getByLabel('Video meeting link', { exact: true })).toHaveValue('https://meet.google.com/xyz-abcd-efg');
  await expect(strip.getByRole('combobox', { name: 'Repeat', exact: true })).toHaveValue('daily');

  // Zero emails sent and zero orphan Calendar events created.
  expect(await fakeMail.smtpMessages()).toHaveLength(0);
  const occRes = await context.request.get(
    `${origin}/api/v1/calendar/occurrences?start=2027-04-11&end=2027-04-14&timezone=America/New_York`,
  );
  await expect(occRes).toBeOK();
  const occBody = (await occRes.json()) as { items: { summary: string }[] };
  expect(occBody.items.find((item) => item.summary === 'Undoable sync')).toBeUndefined();

  // Removing the invite sends explicit calendar_invite: null on save so reloading keeps it cleared.
  await strip.getByTestId('compose-invite-remove').click();
  const removeWarning = sheet.getByTestId('compose-invite-remove-warning');
  await expect(removeWarning).toBeVisible();
  await removeWarning.getByRole('button', { name: 'Remove invite', exact: true }).click();
  await expect(strip).toHaveCount(0);
  await sheet.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(sheet).toHaveCount(0);

  await page.reload();
  const unified = page.getByTestId('mail-sidebar').getByRole('navigation', { name: 'Unified views' });
  await unified.getByRole('button', { name: /^Drafts/u }).click();
  await page.getByTestId('mail-drafts-view').getByRole('button', { name: /Undoable sync/ }).click();
  await expect(sheet).toBeVisible();
  await expect(sheet.getByTestId('compose-invite-strip')).toHaveCount(0);
  await expect(sheet.getByTestId('compose-invite-toggle')).toHaveAttribute('aria-pressed', 'false');
});

test('stacks action toasts cleanly above bottom-center Undo send on desktop and phone', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await seed(fakeMail, ['Alder report', 'Beech notes']);
  await connectSendingAccount(context, origin, fakeMail, { undoSendSeconds: 30 });
  await setPreferences(context, origin, {
    mail_mark_read_delay: 'manual',
    mail_conversation_grouping: false,
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  const row = (subject: string) => listPane.locator('.mail-message-row', { hasText: subject });
  await expect(row('Alder report')).toBeVisible();

  await page.getByRole('button', { name: 'Compose', exact: true }).click();
  const sheet = page.getByTestId('compose-sheet');
  await expect(sheet).toBeVisible();
  await addRecipient(sheet, 'rowan@grove.example');
  await sheet.getByLabel('Subject', { exact: true }).fill('Bottom center notice');
  await sheet.getByTestId('compose-body').click();
  await page.keyboard.type('Checking toast stacking.');
  await sheet.getByRole('button', { name: /^Send/ }).click();
  await expect(sheet).toHaveCount(0);

  const sendNotice = page.getByTestId('compose-notice');
  await expect(sendNotice).toContainText(/Sending in \d+s/u);

  await row('Alder report').click();
  await page.keyboard.press('e');
  const archivedToast = liveToast(page, 'Archived 1 message');
  await expect(archivedToast).toBeVisible();
  await expect(archivedToast).toHaveCSS('opacity', '1');

  const desktop = page.viewportSize()!;
  const sendBox = (await sendNotice.boundingBox())!;
  const toastBox = (await archivedToast.boundingBox())!;
  expect(Math.abs((sendBox.x + sendBox.width / 2) - desktop.width / 2)).toBeLessThanOrEqual(2);
  expect(Math.abs((toastBox.x + toastBox.width / 2) - desktop.width / 2)).toBeLessThanOrEqual(2);
  expect(toastBox.y + toastBox.height).toBeLessThanOrEqual(sendBox.y);

  // On phone both clear the bottom tab bar and remain centered and stacked.
  const phone = { width: 390, height: 844 };
  await page.setViewportSize(phone);
  await page.locator('.mail-back-button').click();
  const tabBar = page.getByRole('navigation', { name: 'Workspace navigation' });
  await expect(tabBar).toBeVisible();
  await expect.poll(async () => {
    const [tabBox, sBox, tBox] = await Promise.all([
      tabBar.boundingBox(),
      sendNotice.boundingBox(),
      archivedToast.boundingBox(),
    ]);
    if (!tabBox || !sBox || !tBox) return false;
    return (
      Math.abs((sBox.x + sBox.width / 2) - phone.width / 2) <= 2
      && Math.abs((tBox.x + tBox.width / 2) - phone.width / 2) <= 2
      && sBox.y + sBox.height <= tabBox.y
      && tBox.y + tBox.height <= sBox.y
    );
  }).toBe(true);
});

test('names single Trash toasts with fixed-width subject ellipsis, subjectless fallback, bulk Undo, and rapid stacking', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  const longSubject =
    'Quarterly budget review and multi-region infrastructure capacity planning update for fiscal year 2027';
  const seeded = [
    { subject: 'Short note', body: 'Brief note.' },
    { subject: longSubject, body: 'Detailed capacity review.' },
    { subject: '', body: 'Message with no subject line.' },
    { subject: 'Rapid alpha', body: 'First rapid delete.' },
    { subject: 'Rapid beta', body: 'Second rapid delete.' },
  ] as const;

  for (const [index, item] of seeded.entries()) {
    await fakeMail.deliverMessage({
      from: 'Rowan Park <rowan@grove.example>',
      to: [fakeMail.username],
      subject: item.subject,
      body: item.body,
      headers: { 'Message-ID': `<trash-toast-${index}@grove.example>` },
      date: hoursAgo(index + 1),
    });
  }
  await connectSendingAccount(context, origin, fakeMail, { undoSendSeconds: 30 });
  await setPreferences(context, origin, {
    mail_mark_read_delay: 'manual',
    mail_conversation_grouping: false,
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  const rows = listPane.locator('.mail-message-row');
  const row = (text: string) => listPane.locator('.mail-message-row', { hasText: text });
  const toastViewport = page.getByTestId('toast-viewport');
  await expect(rows).toHaveCount(5);

  async function expectSingleLineTruncatedToast(toastLoc: ReturnType<typeof liveToast>, expectedWidth?: number) {
    const [tBox, vpBox, prefixBox, subjectBox, suffixBox, undoBox] = await Promise.all([
      toastLoc.boundingBox(),
      toastViewport.boundingBox(),
      toastLoc.locator('.toast-title-affix').first().boundingBox(),
      toastLoc.locator('.toast-title-truncate').boundingBox(),
      toastLoc.locator('.toast-title-affix').last().boundingBox(),
      toastLoc.getByRole('button', { name: 'Undo' }).boundingBox(),
    ]);
    if (!tBox || !vpBox || !prefixBox || !subjectBox || !suffixBox || !undoBox) return false;
    const widthMatchesViewport = Math.abs(tBox.width - vpBox.width) <= 1;
    const widthMatchesExpected = expectedWidth === undefined || Math.abs(tBox.width - expectedWidth) <= 1;
    const suffixInsideToast = suffixBox.x + suffixBox.width <= tBox.x + tBox.width + 1;
    const undoInsideToast = undoBox.x + undoBox.width <= tBox.x + tBox.width + 1;
    const onOneLine =
      Math.abs(prefixBox.y - suffixBox.y) <= 2
      && Math.abs(subjectBox.y - suffixBox.y) <= 2
      && Math.abs((prefixBox.y + prefixBox.height / 2) - (undoBox.y + undoBox.height / 2)) <= 6;
    const truncationMetrics = await toastLoc.evaluate((el) => {
      const subj = el.querySelector('.toast-title-truncate') as HTMLElement | null;
      const affixes = Array.from(el.querySelectorAll('.toast-title-affix')) as HTMLElement[];
      if (!subj || affixes.length !== 2) return null;
      const style = getComputedStyle(subj);
      return {
        truncated: subj.scrollWidth > subj.clientWidth,
        ellipsis: style.textOverflow === 'ellipsis' && style.overflow === 'hidden' && style.whiteSpace === 'nowrap' && style.minWidth === '0px',
        affixesUnclipped: affixes.every((a) => a.scrollWidth <= a.clientWidth + 1),
      };
    });
    return Boolean(
      widthMatchesViewport
      && widthMatchesExpected
      && suffixInsideToast
      && undoInsideToast
      && onOneLine
      && truncationMetrics?.truncated
      && truncationMetrics?.ellipsis
      && truncationMetrics?.affixesUnclipped,
    );
  }

  // 1. Short named subject locks to the fixed toast-viewport width.
  await row('Short note').click();
  await page.keyboard.press('#');
  await expect(row('Short note')).toHaveCount(0);
  const shortToast = liveToast(page, 'Moved "Short note" to Trash');
  await expect(shortToast).toBeVisible();
  await expect(shortToast).toHaveCSS('opacity', '1');
  await expect(shortToast).toHaveAccessibleName('Moved "Short note" to Trash');
  const shortBox = (await shortToast.boundingBox())!;
  const initialVpBox = (await toastViewport.boundingBox())!;
  expect(Math.abs(shortBox.width - initialVpBox.width)).toBeLessThanOrEqual(1);
  await shortToast.getByRole('button', { name: 'Undo' }).click();
  await expect(row('Short note')).toBeVisible();

  // 2. Very long subject stays the exact same fixed width and single-line height,
  //    truncating only the subject span while keeping 'Moved "', '" to Trash', and Undo visible.
  await row(longSubject).click();
  await page.keyboard.press('#');
  await expect(row(longSubject)).toHaveCount(0);
  const longToast = liveToast(page, `Moved "${longSubject}" to Trash`);
  await expect(longToast).toBeVisible();
  await expect(longToast).toHaveCSS('opacity', '1');
  await expect(longToast).toHaveAccessibleName(`Moved "${longSubject}" to Trash`);
  await longToast.hover();
  await expect.poll(() => expectSingleLineTruncatedToast(longToast, shortBox.width)).toBe(true);
  const longBox = (await longToast.boundingBox())!;
  expect(Math.abs(longBox.height - shortBox.height)).toBeLessThanOrEqual(2);

  // Adapts cleanly beside a docked Compose sheet.
  await page.getByRole('button', { name: 'Compose', exact: true }).click();
  const composeSheet = page.getByTestId('compose-sheet');
  await expect(composeSheet).toBeVisible();
  await longToast.hover();
  await expect.poll(async () => {
    const [ok, tBox, cBox] = await Promise.all([
      expectSingleLineTruncatedToast(longToast),
      longToast.boundingBox(),
      composeSheet.boundingBox(),
    ]);
    return Boolean(ok && tBox && cBox && tBox.x + tBox.width <= cBox.x + 1);
  }).toBe(true);
  await composeSheet.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(composeSheet).toHaveCount(0);

  // Adapts cleanly beside an open/docked Workbench drawer.
  await page.getByTestId('workbench-toggle').click();
  const workbench = page.getByTestId('workbench-drawer');
  await expect(workbench).toBeVisible();
  await longToast.hover();
  await expect.poll(async () => {
    const [ok, tBox, wbBox] = await Promise.all([
      expectSingleLineTruncatedToast(longToast),
      longToast.boundingBox(),
      workbench.boundingBox(),
    ]);
    return Boolean(ok && tBox && wbBox && tBox.x + tBox.width <= wbBox.x + 1);
  }).toBe(true);
  await page.getByTestId('workbench-toggle').click();
  await expect(workbench).toHaveCount(0);

  // Adapts cleanly on narrow phone screens without horizontal overflow.
  await page.setViewportSize({ width: 390, height: 844 });
  await longToast.hover();
  await expect.poll(async () => {
    const [ok, tBox, overflow] = await Promise.all([
      expectSingleLineTruncatedToast(longToast),
      longToast.boundingBox(),
      page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth),
    ]);
    return Boolean(ok && tBox && tBox.width <= 390 - 30 && !overflow);
  }).toBe(true);
  await page.setViewportSize({ width: 1440, height: 900 });

  await longToast.getByRole('button', { name: 'Undo' }).click();
  await expect(row(longSubject)).toBeVisible();

  // 3. Subjectless single message falls back to "Moved 1 message to Trash" with Undo.
  await row('(No subject)').click();
  await page.keyboard.press('#');
  await expect(row('(No subject)')).toHaveCount(0);
  const subjectlessToast = liveToast(page, 'Moved 1 message to Trash');
  await expect(subjectlessToast).toBeVisible();
  await expect(subjectlessToast).not.toHaveAttribute('data-structured-title');
  await subjectlessToast.getByRole('button', { name: 'Undo' }).click();
  await expect(row('(No subject)')).toBeVisible();

  // 4. Rapid sequential deletes stack so each keeps its own Undo button.
  await row('Rapid alpha').click();
  await page.keyboard.press('#');
  const alphaToast = liveToast(page, 'Moved "Rapid alpha" to Trash');
  await expect(alphaToast).toBeVisible();
  await row('Rapid beta').click();
  await page.keyboard.press('#');
  const betaToast = liveToast(page, 'Moved "Rapid beta" to Trash');
  await expect(betaToast).toBeVisible();
  await expect(alphaToast).toBeVisible();
  await expect(alphaToast.getByRole('button', { name: 'Undo' })).toBeVisible();
  await expect(betaToast.getByRole('button', { name: 'Undo' })).toBeVisible();
  await alphaToast.getByRole('button', { name: 'Undo' }).click();
  await expect(page.locator('[data-testid="toast"]', { hasText: 'Undoing…' })).toHaveCount(0);
  await expect(row('Rapid alpha')).toBeVisible();
  // Wait for alphaToast's exit transition to finish unmounting so betaToast's
  // vertical position in the bottom-up stack has settled before clicking Undo.
  await expect(page.locator('[data-testid="toast"]', { hasText: 'Rapid alpha' })).toHaveCount(0);
  await betaToast.getByRole('button', { name: 'Undo' }).click();
  await expect(page.locator('[data-testid="toast"]', { hasText: 'Undoing…' })).toHaveCount(0);
  await expect(row('Rapid beta')).toBeVisible();

  // 5. Bulk Trash uses "Moved <N> messages to Trash" with Undo restoring every item.
  await row('Rapid alpha').click();
  await row('Rapid beta').click({ modifiers: ['ControlOrMeta'] });
  const bulkBar = page.getByTestId('mail-bulk-bar');
  await expect(bulkBar).toContainText('2 selected');
  await bulkBar.getByRole('button', { name: 'Trash', exact: true }).click();
  await expect(row('Rapid alpha')).toHaveCount(0);
  await expect(row('Rapid beta')).toHaveCount(0);
  const bulkToast = liveToast(page, 'Moved 2 messages to Trash');
  await expect(bulkToast).toBeVisible();
  await bulkToast.getByRole('button', { name: 'Undo' }).click();
  await expect(row('Rapid alpha')).toBeVisible();
  await expect(row('Rapid beta')).toBeVisible();

  // 6. Conversation grouping mode names single conversations, falls back to "1 conversation", and uses "conversations" for bulk.
  await setPreferences(context, origin, { mail_conversation_grouping: true });
  await page.reload();
  await expect(rows).toHaveCount(5);

  await row('Short note').click();
  await page.keyboard.press('#');
  const convNamedToast = liveToast(page, 'Moved "Short note" to Trash');
  await expect(convNamedToast).toBeVisible();
  await convNamedToast.getByRole('button', { name: 'Undo' }).click();
  await expect(row('Short note')).toBeVisible();

  await row('(No subject)').click();
  await page.keyboard.press('#');
  const convSubjectlessToast = liveToast(page, 'Moved 1 conversation to Trash');
  await expect(convSubjectlessToast).toBeVisible();
  await convSubjectlessToast.getByRole('button', { name: 'Undo' }).click();
  await expect(row('(No subject)')).toBeVisible();

  await row('Rapid alpha').click();
  await row('Rapid beta').click({ modifiers: ['ControlOrMeta'] });
  await bulkBar.getByRole('button', { name: 'Trash', exact: true }).click();
  const convBulkToast = liveToast(page, 'Moved 2 conversations to Trash');
  await expect(convBulkToast).toBeVisible();
  await convBulkToast.getByRole('button', { name: 'Undo' }).click();
  await expect(row('Rapid alpha')).toBeVisible();
  await expect(row('Rapid beta')).toBeVisible();
});

test('Delete and Backspace move Inbox mail to Trash with Undo, stay no-ops in Trash and Spam, and respect text-entry and repeat guards', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await fakeMail.createMailbox('Junk', { specialUse: ['\\Junk'] });
  await seed(fakeMail, ['Alder report', 'Beech notes']);
  await fakeMail.deliverMessage({
    mailbox: 'Trash',
    from: 'Rowan Park <rowan@grove.example>',
    to: [fakeMail.username],
    subject: 'Already trashed item',
    body: 'Must stay in Trash.',
    headers: { 'Message-ID': '<already-trashed@grove.example>' },
    date: hoursAgo(4),
  });
  await fakeMail.deliverMessage({
    mailbox: 'Junk',
    from: 'Promo <promo@spam.example>',
    to: [fakeMail.username],
    subject: 'Spam offer item',
    body: 'Must stay in Spam.',
    headers: { 'Message-ID': '<already-spam@grove.example>' },
    date: hoursAgo(5),
  });
  await connectSendingAccount(context, origin, fakeMail);
  await setPreferences(context, origin, { mail_mark_read_delay: 'manual', mail_conversation_grouping: false });

  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  const rows = listPane.locator('.mail-message-row');
  const row = (subject: string) => listPane.locator('.mail-message-row', { hasText: subject });
  const accountNav = page.getByTestId('mail-sidebar').getByRole('navigation', { name: 'Mail Accounts' });

  await expect(rows).toHaveCount(2);
  await row('Alder report').click();
  await expect(row('Alder report')).toHaveAttribute('aria-current', 'true');

  // Repeated key-hold Delete / Backspace events are ignored.
  await page.evaluate(() => {
    for (const key of ['Delete', 'Backspace']) {
      window.dispatchEvent(new KeyboardEvent('keydown', { key, code: key, repeat: true, bubbles: true, cancelable: true }));
    }
  });
  await expect(row('Alder report')).toBeVisible();
  await expect(page.getByTestId('toast')).toHaveCount(0);

  // Typing Delete / Backspace in a text input edits text normally and never trashes mail behind it.
  const searchInput = page.getByTestId('header-search-input');
  await searchInput.click();
  await searchInput.fill('abc');
  await page.keyboard.press('Backspace');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('Delete');
  await expect(searchInput).toHaveValue('a');
  await searchInput.fill('');
  await page.keyboard.press('Escape');
  await expect(row('Alder report')).toBeVisible();

  // Pressing Backspace/Delete while focus is on a composer control (or dropped to body while composing)
  // never trashes the open message behind the composer.
  await page.getByRole('button', { name: 'Compose', exact: true }).click();
  const composeSheet = page.getByTestId('compose-sheet');
  await expect(composeSheet).toBeVisible();
  const closeComposeBtn = composeSheet.getByRole('button', { name: 'Close', exact: true });
  await closeComposeBtn.focus();
  await expect(closeComposeBtn).toBeFocused();
  await page.keyboard.press('Backspace');
  await page.keyboard.press('Delete');
  await expect(row('Alder report')).toBeVisible();
  await closeComposeBtn.evaluate((el: HTMLElement) => el.blur());
  await page.keyboard.press('Backspace');
  await page.keyboard.press('Delete');
  await expect(row('Alder report')).toBeVisible();
  await closeComposeBtn.click();
  await expect(composeSheet).toHaveCount(0);

  // Plain Delete moves the open message to Trash with Undo, and Undo puts it back.
  await row('Alder report').click();
  await page.keyboard.press('Delete');
  await expect(row('Alder report')).toHaveCount(0);
  const deleteToast = liveToast(page, 'Moved "Alder report" to Trash');
  await expect(deleteToast).toBeVisible();
  await deleteToast.getByRole('button', { name: 'Undo' }).click();
  await expect(row('Alder report')).toBeVisible();

  // Plain Backspace moves the open message to Trash with Undo, and Undo puts it back.
  await row('Beech notes').click();
  await page.keyboard.press('Backspace');
  await expect(row('Beech notes')).toHaveCount(0);
  const backspaceToast = liveToast(page, 'Moved "Beech notes" to Trash');
  await expect(backspaceToast).toBeVisible();
  await backspaceToast.getByRole('button', { name: 'Undo' }).click();
  await expect(row('Beech notes')).toBeVisible();

  // Track triage action requests while checking Trash and Spam no-ops.
  let actionRequests = 0;
  page.on('request', (req) => {
    if (req.method() === 'POST' && req.url().includes('/api/v1/mail/messages/actions')) {
      actionRequests += 1;
    }
  });

  // Mail Trash folder: Delete, Backspace, and # are strict no-ops (never permanently delete or confirm).
  await accountNav.getByRole('button', { name: /^Trash\b/ }).click();
  await expect(row('Already trashed item')).toBeVisible();
  await row('Already trashed item').click();
  await page.keyboard.press('Delete');
  await page.keyboard.press('Backspace');
  await page.keyboard.press('#');
  await expect(row('Already trashed item')).toBeVisible();
  await expect(page.getByTestId('confirm-dialog')).toHaveCount(0);

  // Mail Spam folder: Delete, Backspace, and # are strict no-ops (never move to Trash or permanently delete).
  await accountNav.getByRole('button', { name: /^(Junk|Spam)\b/ }).click();
  await expect(row('Spam offer item')).toBeVisible();
  await row('Spam offer item').click();
  await page.keyboard.press('Delete');
  await page.keyboard.press('Backspace');
  await page.keyboard.press('#');
  await expect(row('Spam offer item')).toBeVisible();
  await expect(page.getByTestId('confirm-dialog')).toHaveCount(0);

  expect(actionRequests).toBe(0);
});
