import type { Locator, Page } from '@playwright/test';
import {
  admin,
  connectLocalBridgeMailAccount,
  expect,
  hoursAgo,
  post,
  setPreferences,
  test,
} from './instance';

test.use({ preSeedAdmin: true });

function buildInviteRaw({
  from,
  to,
  subject,
  messageID,
  date,
}: {
  from: string;
  to: string;
  subject: string;
  messageID: string;
  date: string;
}): string {
  const boundary = 'outpost-views-invite-boundary';
  return [
    `From: ${from}`,
    `To: ${to}`,
    `Subject: ${subject}`,
    `Message-ID: ${messageID}`,
    `Date: ${new Date(date).toUTCString()}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset="utf-8"',
    '',
    'Please join our quarterly design review.',
    `--${boundary}`,
    'Content-Type: text/calendar; charset="utf-8"; method=REQUEST; name="invite.ics"',
    'Content-Disposition: attachment; filename="invite.ics"',
    '',
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Outpost E2E//EN',
    'METHOD:REQUEST',
    'BEGIN:VEVENT',
    `UID:${messageID.replace(/[<>]/g, '')}`,
    'DTSTAMP:20261215T000000Z',
    'DTSTART:20261220T170000Z',
    'DTEND:20261220T180000Z',
    `SUMMARY:${subject}`,
    'END:VEVENT',
    'END:VCALENDAR',
    `--${boundary}--`,
    '',
  ].join('\r\n');
}

function buildNewsletterWithAttachmentRaw({
  from,
  to,
  subject,
  messageID,
  date,
}: {
  from: string;
  to: string;
  subject: string;
  messageID: string;
  date: string;
}): string {
  const boundary = 'outpost-views-news-boundary';
  return [
    `From: ${from}`,
    `To: ${to}`,
    `Subject: ${subject}`,
    `Message-ID: ${messageID}`,
    `Date: ${new Date(date).toUTCString()}`,
    'List-Id: Weekly Craft <weekly.craft.example>',
    'List-Unsubscribe: <mailto:unsubscribe@craft.example>',
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset="utf-8"',
    '',
    'This week in craft: essays and a PDF issue attached.',
    `--${boundary}`,
    'Content-Type: text/plain; charset="utf-8"; name="issue-42.txt"',
    'Content-Disposition: attachment; filename="issue-42.txt"',
    '',
    'Issue 42 attachment body.',
    `--${boundary}--`,
    '',
  ].join('\r\n');
}

async function dragRowOntoView(page: Page, sourceRowItem: Locator, targetViewButton: Locator) {
  const dataTransfer = await page.evaluateHandle(() => new DataTransfer());
  try {
    await sourceRowItem.dispatchEvent('dragstart', { dataTransfer });
    await targetViewButton.dispatchEvent('dragenter', { dataTransfer });
    await targetViewButton.dispatchEvent('dragover', { dataTransfer });
    await expect(targetViewButton).toHaveAttribute('data-drop', 'true');
    await targetViewButton.dispatchEvent('drop', { dataTransfer });
    await expect(targetViewButton).not.toHaveAttribute('data-drop');
    await sourceRowItem.dispatchEvent('dragend', { dataTransfer });
  } finally {
    await dataTransfer.dispose();
  }
}

test('Views sidebar sits beneath All Mail before Accounts, persists collapse, links to settings, and shows live SSE unread indicators honoring badge_mode without inflating rail badge or tab title', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, {
    mail_mark_read_delay: 'manual',
    badge_mode: 'dot',
    mail_tab_title_count: true,
  });

  // Deliver 1 calendar invite, 1 automated notification, 1 newsletter (unread in Archive, which Mail Views
  // leave out), and 1 read human Inbox email. Later an unread newsletter lands in Inbox so we can verify
  // view unread badges do NOT inflate the rail badge or tab title.
  await fakeMail.deliverMessage({
    mailbox: 'INBOX',
    subject: 'Quarterly Design Review',
    body: '',
    flags: ['\\Seen'],
    raw: buildInviteRaw({
      from: 'Maya Organizer <maya@calendar.example>',
      to: fakeMail.username,
      subject: 'Quarterly Design Review',
      messageID: '<mv-invite-1@calendar.example>',
      date: hoursAgo(5),
    }),
    date: hoursAgo(5),
  });
  await fakeMail.deliverMessage({
    mailbox: 'INBOX',
    from: 'Security Alerts <noreply@alerts.example>',
    to: [fakeMail.username],
    subject: 'New sign-in detected',
    body: 'We noticed a new sign-in on your account.',
    flags: ['\\Seen'],
    headers: {
      'Message-ID': '<mv-notif-1@alerts.example>',
      'Auto-Submitted': 'auto-generated',
    },
    date: hoursAgo(4),
  });
  await fakeMail.deliverMessage({
    mailbox: 'Archive',
    from: 'Weekly Digest <digest@news.example>',
    to: [fakeMail.username],
    subject: 'Archived unread newsletter',
    body: 'Mail Views show Inbox mail only, so this archived newsletter stays out of Newsletters.',
    headers: {
      'Message-ID': '<mv-news-archived-unread@news.example>',
      'List-Id': 'Weekly Digest <digest.news.example>',
      'List-Unsubscribe': '<mailto:unsub@news.example>',
    },
    date: hoursAgo(3),
  });
  await fakeMail.deliverMessage({
    mailbox: 'INBOX',
    from: 'Alex Friend <alex@friend.example>',
    to: [fakeMail.username],
    subject: 'Lunch tomorrow?',
    body: 'Want to grab ramen near the park?',
    flags: ['\\Seen'],
    headers: { 'Message-ID': '<mv-human-1@friend.example>' },
    date: hoursAgo(2),
  });

  const account = await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  await page.goto('/mail');
  const sidebar = page.getByTestId('mail-sidebar');
  const viewsSection = sidebar.getByTestId('mail-views-section');
  const viewsList = viewsSection.getByTestId('mail-views-list');
  await expect(viewsSection).toBeVisible();
  await expect(viewsList).toBeVisible();

  // Order in sidebar: Unified (ending in All Mail) -> Views -> Accounts.
  const sectionOrder = await sidebar.evaluate((el) => {
    const unified = el.querySelector('nav[aria-label="Unified views"]');
    const views = el.querySelector('[data-testid="mail-views-section"]');
    const accounts = el.querySelector('nav[aria-label="Mail Accounts"]');
    if (!unified || !views || !accounts) return null;
    const uBeforeV = Boolean(unified.compareDocumentPosition(views) & Node.DOCUMENT_POSITION_FOLLOWING);
    const vBeforeA = Boolean(views.compareDocumentPosition(accounts) & Node.DOCUMENT_POSITION_FOLLOWING);
    return { uBeforeV, vBeforeA };
  });
  expect(sectionOrder).toEqual({ uBeforeV: true, vBeforeA: true });

  // Built-in views render dynamically in fixed order (VIP first).
  await expect(viewsList.locator('.mail-nav-label')).toHaveText([
    'VIP',
    'Invites',
    'Notifications',
    'Newsletters',
    'Purchases',
  ]);

  // Inbox stays 100% faithful to upstream INBOX and has zero view pills.
  const listPane = page.getByTestId('mail-list-pane');
  await expect(listPane.getByRole('heading', { name: 'Inbox' })).toBeVisible();
  await expect(listPane.locator('.mail-message-row', { hasText: 'Lunch tomorrow?' })).toBeVisible();
  await expect(listPane.locator('.mail-message-row', { hasText: 'Quarterly Design Review' })).toBeVisible();
  await expect(listPane.locator('.mail-message-row', { hasText: 'New sign-in detected' })).toBeVisible();
  await expect(listPane.locator('.mail-message-row', { hasText: 'Archived unread newsletter' })).toHaveCount(0);
  await expect(listPane.locator('[data-mail-view-pill]')).toHaveCount(0);

  // The unread newsletter is in Archive, so Newsletters has no unread badge and Inbox unread stays 0.
  await expect(viewsSection.getByTestId('mail-view-badge-dot-newsletters')).toHaveCount(0);
  await expect(viewsSection.getByTestId('mail-view-badge-dot-invites')).toHaveCount(0);
  await expect(page.getByTestId('mail-rail-dot')).toHaveCount(0);
  await expect(page.getByTestId('mail-rail-count')).toHaveCount(0);
  await expect(page).not.toHaveTitle(/^\(\d+\)/);

  // Switch badge_mode to count -> still no Newsletters badge.
  await setPreferences(context, origin, { badge_mode: 'count' });
  await page.reload();
  await expect(viewsSection.getByTestId('mail-view-badge-count-newsletters')).toHaveCount(0);
  await expect(page.getByTestId('mail-rail-count')).toHaveCount(0);

  // Live SSE update: deliver an unread newsletter into Inbox and sync -> Newsletters shows 1 live without
  // reload, and the rail badge and tab title count it once (Inbox unread), not once more for the view.
  await fakeMail.deliverMessage({
    mailbox: 'INBOX',
    from: 'Weekly Digest <digest@news.example>',
    to: [fakeMail.username],
    subject: 'Inbox unread newsletter',
    body: 'Arrived live over SSE.',
    headers: {
      'Message-ID': '<mv-news-inbox-unread@news.example>',
      'List-Id': 'Weekly Digest <digest.news.example>',
      'List-Unsubscribe': '<mailto:unsub@news.example>',
    },
    date: hoursAgo(1),
  });
  await post(context, origin, `/mail/accounts/${account.id}/sync`, {});
  await expect(viewsSection.getByTestId('mail-view-badge-count-newsletters')).toHaveText('1');
  await expect(page.getByTestId('mail-rail-count')).toHaveText('1');
  await expect(page).toHaveTitle(/^\(1\) /);

  // Newsletters lists the Inbox newsletter and leaves out the archived one.
  await viewsSection.locator('[data-mail-view="newsletters"]').click();
  await expect(listPane.getByRole('heading', { name: 'Newsletters' })).toBeVisible();
  await expect(listPane.locator('.mail-message-row', { hasText: 'Inbox unread newsletter' })).toBeVisible();
  await expect(listPane.locator('.mail-message-row', { hasText: 'Archived unread newsletter' })).toHaveCount(0);

  // Switch badge_mode to off -> indicator disappears.
  await setPreferences(context, origin, { badge_mode: 'off' });
  await page.reload();
  await expect(viewsSection.getByTestId('mail-view-badge-count-newsletters')).toHaveCount(0);
  await expect(viewsSection.getByTestId('mail-view-badge-dot-newsletters')).toHaveCount(0);

  // Collapsible Views section persists collapsed state in localStorage across reload.
  const toggle = viewsSection.getByTestId('mail-views-toggle');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(viewsSection.getByTestId('mail-views-list')).toHaveCount(0);
  await page.reload();
  await expect(viewsSection.getByTestId('mail-views-toggle')).toHaveAttribute('aria-expanded', 'false');
  await expect(viewsSection.getByTestId('mail-views-list')).toHaveCount(0);
  await viewsSection.getByTestId('mail-views-toggle').click();
  await expect(viewsSection.getByTestId('mail-views-list')).toBeVisible();

  // Gear link navigates to /settings/mail#mail-views.
  await viewsSection.getByTestId('mail-views-settings-link').click();
  await expect(page).toHaveURL(`${origin}/settings/mail#mail-views`);
  await expect(page.getByTestId('mail-views-settings')).toBeVisible();
});

test('Mail Views support All Mail filter chips, density, account color bars, and full triage (Archive, Trash and Spam take mail out of the view; Undo brings it back)', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, { mail_mark_read_delay: 'manual' });

  const work = { username: 'work@example.test', password: 'work-secret-pw' };
  await fakeMail.addAccount(work.username, work.password);
  await fakeMail.createMailbox('Junk', { specialUse: ['\\Junk'] });
  await fakeMail.createMailbox('Archive', { username: work.username, specialUse: ['\\Archive'] });
  await fakeMail.createMailbox('Trash', { username: work.username, specialUse: ['\\Trash'] });
  await fakeMail.createMailbox('Junk', { username: work.username, specialUse: ['\\Junk'] });

  // Personal: unread starred newsletter with attachment in INBOX.
  await fakeMail.deliverMessage({
    mailbox: 'INBOX',
    subject: 'Craft Weekly Issue 42',
    body: '',
    flags: ['\\Flagged'],
    raw: buildNewsletterWithAttachmentRaw({
      from: 'Craft Weekly <editor@craft.example>',
      to: fakeMail.username,
      subject: 'Craft Weekly Issue 42',
      messageID: '<mv-news-attach@craft.example>',
      date: hoursAgo(4),
    }),
    date: hoursAgo(4),
  });
  // Work: read unstarred newsletter without attachment in INBOX.
  await fakeMail.deliverMessage({
    username: work.username,
    mailbox: 'INBOX',
    from: 'Product Notes <digest@product.example>',
    to: [work.username],
    subject: 'Product Notes Issue 10',
    body: 'Read newsletter from work account.',
    flags: ['\\Seen'],
    headers: {
      'Message-ID': '<mv-news-work@product.example>',
      'List-Id': 'Product Notes <notes.product.example>',
      'List-Unsubscribe': '<mailto:unsub@product.example>',
    },
    date: hoursAgo(3),
  });
  // Personal: notification to test Spam removal.
  await fakeMail.deliverMessage({
    mailbox: 'INBOX',
    from: 'Alerts <noreply@alerts.example>',
    to: [fakeMail.username],
    subject: 'Suspicious promo alert',
    body: 'Automated notification message.',
    headers: {
      'Message-ID': '<mv-notif-spam@alerts.example>',
      'Auto-Submitted': 'auto-generated',
    },
    date: hoursAgo(2),
  });

  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal', color: '#3b82f6' });
  await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Work',
    email: work.username,
    username: work.username,
    password: work.password,
    color: '#f97316',
  });

  await page.goto('/mail');
  const sidebar = page.getByTestId('mail-sidebar');
  const listPane = page.getByTestId('mail-list-pane');
  const viewsSection = sidebar.getByTestId('mail-views-section');

  await viewsSection.locator('[data-mail-view="newsletters"]').click();
  await expect(listPane.getByRole('heading', { name: 'Newsletters' })).toBeVisible();

  const craftRow = listPane.locator('.mail-message-row', { hasText: 'Craft Weekly Issue 42' });
  const workRow = listPane.locator('.mail-message-row', { hasText: 'Product Notes Issue 10' });
  await expect(craftRow).toBeVisible();
  await expect(workRow).toBeVisible();

  // Multi-account color bars render in Mail Views just like All Mail.
  await expect(craftRow.locator('.mail-account-tag[title="Personal"]')).toBeVisible();
  await expect(workRow.locator('.mail-account-tag[title="Work"]')).toBeVisible();

  // All Mail filter chips (Unread, Starred, Has attachment) filter natively inside the Mail View.
  const chips = listPane.getByTestId('mail-view-filter-chips');
  await expect(chips.getByRole('button', { name: 'Unread', exact: true })).toBeVisible();
  await expect(chips.getByRole('button', { name: 'Starred', exact: true })).toBeVisible();
  await expect(chips.getByRole('button', { name: 'Has attachment', exact: true })).toBeVisible();

  await chips.getByRole('button', { name: 'Unread', exact: true }).click();
  await expect(craftRow).toBeVisible();
  await expect(workRow).toHaveCount(0);

  await chips.getByRole('button', { name: 'Has attachment', exact: true }).click();
  await expect(craftRow).toBeVisible();
  await expect(workRow).toHaveCount(0);

  await chips.getByRole('button', { name: 'Starred', exact: true }).click();
  await expect(craftRow).toBeVisible();

  // Clear filter chips -> both rows return.
  await chips.getByRole('button', { name: 'Unread', exact: true }).click();
  await chips.getByRole('button', { name: 'Has attachment', exact: true }).click();
  await chips.getByRole('button', { name: 'Starred', exact: true }).click();
  await expect(workRow).toBeVisible();

  // Density toggle works cleanly inside Mail Views.
  await listPane.getByRole('button', { name: 'Row density' }).click();
  await page.getByRole('menuitemradio', { name: /Comfortable/ }).click();
  await expect(listPane.locator('.mail-message-list')).toHaveAttribute('data-density', 'comfortable');

  // Mail Views show Inbox mail only: Archive takes the message out of Newsletters, and Undo (which moves
  // it back to Inbox) brings it back.
  await craftRow.click();
  const readerBar = page.getByTestId('mail-reading-pane').getByTestId('mail-thread-bar');
  await readerBar.getByRole('button', { name: 'Archive', exact: true }).click();
  const archivedToast = page.getByTestId('toast').filter({ hasText: /Archived 1/ });
  await expect(archivedToast).toBeVisible();
  await expect(craftRow).toHaveCount(0);
  await archivedToast.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(craftRow).toBeVisible();

  // Archive it again: it stays out of Newsletters after a fresh load, and out of All Inboxes.
  await craftRow.click();
  await Promise.all([
    page.waitForResponse(
      (res) =>
        res.request().method() === 'POST'
        && new URL(res.url()).pathname === '/api/v1/mail/messages/actions'
        && res.ok(),
    ),
    readerBar.getByRole('button', { name: 'Archive', exact: true }).click(),
  ]);
  await expect(craftRow).toHaveCount(0);
  await page.reload();
  await viewsSection.locator('[data-mail-view="newsletters"]').click();
  await expect(listPane.getByRole('heading', { name: 'Newsletters' })).toBeVisible();
  await expect(workRow).toBeVisible();
  await expect(craftRow).toHaveCount(0);
  await sidebar.getByRole('navigation', { name: 'Unified views' }).getByRole('button', { name: /^All Inboxes/ }).click();
  await expect(listPane.locator('.mail-message-row', { hasText: 'Craft Weekly Issue 42' })).toHaveCount(0);
  await viewsSection.locator('[data-mail-view="newsletters"]').click();
  await expect(workRow).toBeVisible();

  // Trash removes the item from Newsletters view.
  await workRow.click();
  await readerBar.getByRole('button', { name: 'Trash', exact: true }).click();
  await expect(workRow).toHaveCount(0);

  // Spam removes the item from Notifications view.
  await viewsSection.locator('[data-mail-view="notifications"]').click();
  const notifRow = listPane.locator('.mail-message-row', { hasText: 'Suspicious promo alert' });
  await expect(notifRow).toBeVisible();
  await notifRow.click({ button: 'right' });
  const notifCtxMenu = page.locator('.mail-context-menu');
  await expect(notifCtxMenu).toBeVisible();
  await notifCtxMenu.getByRole('menuitem', { name: 'Spam', exact: true }).click();
  await expect(notifRow).toHaveCount(0);
});

test('Manual add/remove overrides work via right-click, bulk bar, reading-pane overflow, copy drag-and-drop, l shortcut, Undo toast, and dynamic Cmd/Ctrl+K jumps', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, { mail_mark_read_delay: 'manual', mail_conversation_grouping: true });

  // 1. Regular Inbox message for right-click + overflow + Undo.
  await fakeMail.deliverMessage({
    from: 'Sam Writer <sam@studio.example>',
    to: [fakeMail.username],
    subject: 'Hand-picked dispatch',
    body: 'Ordinary personal email for manual override verification.',
    headers: { 'Message-ID': '<mv-ov-1@studio.example>' },
    date: hoursAgo(6),
  });
  // 2. Regular Inbox message for `l` shortcut toggle.
  await fakeMail.deliverMessage({
    from: 'Taylor Host <taylor@events.example>',
    to: [fakeMail.username],
    subject: 'Dinner at 7pm',
    body: 'Informal dinner invite without an .ics file.',
    headers: { 'Message-ID': '<mv-ov-2@events.example>' },
    date: hoursAgo(5),
  });
  // 3. Regular Inbox message for copy drag-and-drop onto Notifications.
  await fakeMail.deliverMessage({
    from: 'Ops Bot <ops@tools.example>',
    to: [fakeMail.username],
    subject: 'Build pipeline note',
    body: 'Drag me onto Notifications.',
    headers: { 'Message-ID': '<mv-ov-3@tools.example>' },
    date: hoursAgo(4),
  });
  // 4. Two-message conversation thread in Notifications for thread-safe grouped bulk removal + Undo.
  await fakeMail.deliverMessage({
    from: 'Deploy Bot <noreply@deploy.example>',
    to: [fakeMail.username],
    subject: 'Deploy #88 started',
    body: 'First alert in thread.',
    headers: {
      'Message-ID': '<mv-thr-1@deploy.example>',
      'Auto-Submitted': 'auto-generated',
    },
    date: hoursAgo(3),
  });
  await fakeMail.deliverMessage({
    from: 'Deploy Bot <noreply@deploy.example>',
    to: [fakeMail.username],
    subject: 'Re: Deploy #88 started',
    body: 'Second alert in the same thread.',
    headers: {
      'Message-ID': '<mv-thr-2@deploy.example>',
      'In-Reply-To': '<mv-thr-1@deploy.example>',
      References: '<mv-thr-1@deploy.example>',
      'Auto-Submitted': 'auto-generated',
    },
    date: hoursAgo(2),
  });
  // 5. Second single notification for bulk selection bar.
  await fakeMail.deliverMessage({
    from: 'Billing Bot <noreply@billing.example>',
    to: [fakeMail.username],
    subject: 'Card expiring soon',
    body: 'Update your card on file.',
    headers: {
      'Message-ID': '<mv-notif-single@billing.example>',
      'Auto-Submitted': 'auto-generated',
    },
    date: hoursAgo(1),
  });

  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  await page.goto('/mail');
  const sidebar = page.getByTestId('mail-sidebar');
  const viewsSection = sidebar.getByTestId('mail-views-section');
  const listPane = page.getByTestId('mail-list-pane');
  const readingPane = page.getByTestId('mail-reading-pane');

  // 1) Message right-click context menu -> Mail views… -> add to Newsletters.
  const dispatchRow = listPane.locator('.mail-message-row', { hasText: 'Hand-picked dispatch' });
  await expect(dispatchRow).toBeVisible();
  await dispatchRow.click({ button: 'right' });
  const ctxMenu = page.locator('.mail-context-menu');
  await expect(ctxMenu).toBeVisible();
  await ctxMenu.getByRole('menuitem', { name: 'Mail views…', exact: true }).click();
  const picker = page.getByTestId('mail-views-picker');
  await expect(picker).toBeVisible();
  const newslettersOpt = picker.locator('[data-mail-view-option="newsletters"]');
  await expect(newslettersOpt).toHaveAttribute('data-member-state', 'none');
  await newslettersOpt.click();
  await expect(picker).toBeHidden();
  await expect(page.getByText('Added to Newsletters')).toBeVisible();

  // 2) Dynamic Cmd/Ctrl+K jump to Newsletters view.
  await page.keyboard.press('Control+k');
  const searchInput = page.getByTestId('header-search-input');
  const dropdown = page.getByTestId('header-search-dropdown');
  await searchInput.fill('Newsletters');
  await dropdown.getByRole('option', { name: /Newsletters.*Email · Views/ }).click();
  await expect(listPane.getByRole('heading', { name: 'Newsletters' })).toBeVisible();
  await expect(listPane.locator('.mail-message-row', { hasText: 'Hand-picked dispatch' })).toBeVisible();

  // 3) Reading-pane ⋯ overflow menu -> Remove from Newsletters + Undo toast restores it.
  await listPane.locator('.mail-message-row', { hasText: 'Hand-picked dispatch' }).click();
  await expect(readingPane.getByRole('heading', { name: 'Hand-picked dispatch' })).toBeVisible();
  const readerBar = readingPane.getByTestId('mail-thread-bar');
  await readerBar.getByRole('button', { name: 'More actions', exact: true }).click();
  await expect(page.getByRole('menuitem', { name: 'Mail views…', exact: true })).toBeVisible();
  await page.getByRole('menuitem', { name: 'Remove from Newsletters', exact: true }).click();
  await expect(listPane.locator('.mail-message-row', { hasText: 'Hand-picked dispatch' })).toHaveCount(0);

  const removeToast = page.locator('[data-testid="toast"]', { hasText: 'Removed from Newsletters' });
  await expect(removeToast).toBeVisible();
  await removeToast.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(listPane.locator('.mail-message-row', { hasText: 'Hand-picked dispatch' })).toBeVisible();

  // 4) Return to Inbox -> `l` shortcut opens Mail Views picker, filters, adds to Invites, then removes on second `l`.
  const accountsNav4 = sidebar.getByRole('navigation', { name: 'Mail Accounts' });
  const collapsed4 = accountsNav4.locator('.mail-account-toggle[aria-expanded="false"]').first();
  if ((await collapsed4.count()) > 0) await collapsed4.click();
  await accountsNav4.getByRole('button', { name: /^Inbox\b/ }).click();
  const dinnerRow = listPane.locator('.mail-message-row', { hasText: 'Dinner at 7pm' });
  await dinnerRow.click();
  await expect(readingPane.getByRole('heading', { name: 'Dinner at 7pm' })).toBeVisible();

  await page.keyboard.press('l');
  await expect(picker).toBeVisible();
  await picker.getByRole('combobox', { name: 'Filter mail views' }).fill('inv');
  await expect(picker.locator('[data-mail-view-option="invites"]')).toHaveAttribute('data-member-state', 'none');
  await page.keyboard.press('Enter');
  await expect(picker).toBeHidden();
  await expect(page.getByText('Added to Invites')).toBeVisible();

  await viewsSection.locator('[data-mail-view="invites"]').click();
  await expect(listPane.locator('.mail-message-row', { hasText: 'Dinner at 7pm' })).toBeVisible();
  await listPane.locator('.mail-message-row', { hasText: 'Dinner at 7pm' }).click();
  await page.keyboard.press('l');
  await expect(picker.locator('[data-mail-view-option="invites"]')).toHaveAttribute('data-member-state', 'all');
  await picker.locator('[data-mail-view-option="invites"]').click();
  await expect(listPane.locator('.mail-message-row', { hasText: 'Dinner at 7pm' })).toHaveCount(0);

  // 5) Copy drag-and-drop from Inbox onto Notifications view.
  await sidebar.getByRole('navigation', { name: 'Mail Accounts' }).getByRole('button', { name: /^Inbox\b/ }).click();
  const dragItem = listPane.locator('li.mail-row-item', { hasText: 'Build pipeline note' });
  const notifViewBtn = viewsSection.locator('[data-mail-view="notifications"]');
  await expect(dragItem).toBeVisible();
  await dragRowOntoView(page, dragItem, notifViewBtn);
  await expect(page.getByText('Added to Notifications')).toBeVisible();

  // 6) Bulk selection bar + thread-safe grouped removal + Undo toast.
  await notifViewBtn.click();
  const deployRow = listPane.locator('.mail-message-row', { hasText: 'Deploy #88 started' });
  const billingRow = listPane.locator('.mail-message-row', { hasText: 'Card expiring soon' });
  const buildRow = listPane.locator('.mail-message-row', { hasText: 'Build pipeline note' });
  await expect(deployRow).toBeVisible();
  await expect(billingRow).toBeVisible();
  await expect(buildRow).toBeVisible();

  await deployRow.click();
  await billingRow.click({ modifiers: ['ControlOrMeta'] });
  const bulkBar = page.getByTestId('mail-bulk-bar');
  await expect(bulkBar).toBeVisible();
  await bulkBar.getByTestId('mail-bar-views').click();
  await expect(picker).toBeVisible();
  await expect(picker.locator('[data-mail-view-option="notifications"]')).toHaveAttribute('data-member-state', 'all');
  await picker.locator('[data-mail-view-option="notifications"]').click();
  await expect(picker).toBeHidden();

  // Entire 2-message conversation thread and second selected row both leave Notifications cleanly.
  await expect(deployRow).toHaveCount(0);
  await expect(billingRow).toHaveCount(0);
  await expect(buildRow).toBeVisible();

  const bulkUndoToast = page.locator('[data-testid="toast"]', { hasText: /Removed 2 conversations from Notifications/ });
  await expect(bulkUndoToast).toBeVisible();
  await bulkUndoToast.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(deployRow).toBeVisible();
  await expect(billingRow).toBeVisible();

  // Cross-pillar Cmd/Ctrl+K jump (from /calendar directly into Notifications view).
  await page.goto('/calendar');
  await page.keyboard.press('Control+k');
  await searchInput.fill('Notifications');
  await dropdown.getByRole('option', { name: /Notifications.*Email · Views/ }).click();
  await expect(listPane.getByRole('heading', { name: 'Notifications' })).toBeVisible();
  await expect(deployRow).toBeVisible();

  // Hiding a built-in view removes it from both Views sidebar and Cmd/Ctrl+K dynamically.
  await setPreferences(context, origin, { mail_hidden_views: ['newsletters'] });
  await page.reload();
  await expect(viewsSection.locator('[data-mail-view="newsletters"]')).toHaveCount(0);
  await page.keyboard.press('Control+k');
  await searchInput.fill('Newsletters');
  await expect(dropdown.getByRole('option', { name: /Email · Views/ })).toHaveCount(0);
});

test.describe('Mail Views on <768px phone Mailboxes', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test('renders Views beneath All Mail in phone Mailboxes, supports view filter chips and reading-pane More menu overrides', async ({
    page,
    context,
    origin,
    fakeMail,
  }) => {
    await post(context, origin, '/auth/setup', admin);
    await setPreferences(context, origin, { mail_mark_read_delay: 'manual' });

    await fakeMail.deliverMessage({
      mailbox: 'INBOX',
      from: 'Phone Digest <digest@phone-news.example>',
      to: [fakeMail.username],
      subject: 'Mobile craft digest',
      body: 'Newsletter readable on phone.',
      headers: {
        'Message-ID': '<mv-phone-news@phone-news.example>',
        'List-Id': 'Phone Digest <digest.phone-news.example>',
        'List-Unsubscribe': '<mailto:unsub@phone-news.example>',
      },
      date: hoursAgo(2),
    });

    await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

    await page.goto('/mail');
    const listPane = page.getByTestId('mail-list-pane');
    const sidebar = page.getByTestId('pillar-sidebar');
    const readingPane = page.getByTestId('mail-reading-pane');

    await listPane.getByRole('button', { name: 'Mailboxes' }).click();
    await expect(sidebar).toBeVisible();

    const viewsSection = sidebar.getByTestId('mail-views-section');
    await expect(viewsSection).toBeVisible();
    await expect(viewsSection.getByTestId('mail-views-settings-link')).toBeVisible();
    await expect(viewsSection.getByTestId('mail-views-list').locator('.mail-nav-label')).toHaveText([
      'VIP',
      'Invites',
      'Notifications',
      'Newsletters',
      'Purchases',
    ]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);

    await viewsSection.locator('[data-mail-view="newsletters"]').click();
    await expect(sidebar).toBeHidden();
    await expect(listPane.getByRole('heading', { name: 'Newsletters' })).toBeVisible();
    await expect(listPane.getByTestId('mail-view-filter-chips')).toBeVisible();
    const newsRow = listPane.locator('.mail-message-row', { hasText: 'Mobile craft digest' });
    await expect(newsRow).toBeVisible();

    // Open message on phone and remove via More menu -> Undo restores it.
    await newsRow.click();
    await expect(readingPane.getByRole('heading', { name: 'Mobile craft digest' })).toBeVisible();
    await readingPane.getByTestId('mail-thread-bar').getByRole('button', { name: 'More actions', exact: true }).click();
    await expect(page.getByRole('menuitem', { name: 'Mail views…', exact: true })).toBeVisible();
    await page.getByRole('menuitem', { name: 'Remove from Newsletters', exact: true }).click();

    await expect(listPane).toBeVisible();
    await expect(newsRow).toHaveCount(0);
    const toast = page.locator('[data-testid="toast"]', { hasText: 'Removed from Newsletters' });
    await expect(toast).toBeVisible();
    await toast.getByRole('button', { name: 'Undo', exact: true }).click();
    await expect(newsRow).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
  });
});

test('VIP Mail View: Manage VIPs autocomplete, live Contact expansion/trash/restore, subtle Inbox indicator, and one-click toggles from all four surfaces', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, {
    mail_mark_read_delay: 'manual',
    badge_mode: 'count',
  });

  // Create a Contact with two email addresses to verify live multi-email expansion and trash/restore.
  const book = await post<{ id: string }>(context, origin, '/address-books', { name: 'Team' });
  const ada = await post<{ id: string; etag: string }>(context, origin, `/address-books/${book.id}/contacts`, {
    first_name: 'Ada',
    last_name: 'Lovelace',
    organization: 'Analytical Engines',
    details: [
      { line: -1, kind: 'EMAIL', label: 'Work', value: 'ada@work.example' },
      { line: -1, kind: 'EMAIL', label: 'Personal', value: 'ada@home.example' },
    ],
  });

  await fakeMail.deliverMessage({
    mailbox: 'INBOX',
    from: 'Ada Lovelace <ada@work.example>',
    to: [fakeMail.username],
    subject: 'Board deck review',
    body: 'Please review the Q4 board deck before Friday.',
    headers: { 'Message-ID': '<vip-ada-work@work.example>' },
    date: hoursAgo(5),
  });
  await fakeMail.deliverMessage({
    mailbox: 'INBOX',
    from: 'Ada Personal <ada@home.example>',
    to: [fakeMail.username],
    subject: 'Weekend mountain hike',
    body: 'Trailhead at 8am sharp!',
    headers: { 'Message-ID': '<vip-ada-home@home.example>' },
    date: hoursAgo(4),
  });
  await fakeMail.deliverMessage({
    mailbox: 'INBOX',
    from: 'Sam Writer <sam@studio.example>',
    to: [fakeMail.username],
    subject: 'Draft chapter notes',
    body: 'Sharing notes for chapter three.',
    flags: ['\\Seen'],
    headers: { 'Message-ID': '<vip-sam@studio.example>' },
    date: hoursAgo(3),
  });
  await fakeMail.deliverMessage({
    mailbox: 'INBOX',
    from: 'Taylor Host <taylor@events.example>',
    to: [fakeMail.username],
    subject: 'Friday dinner plans',
    body: 'Table for four at 7:30pm.',
    flags: ['\\Seen'],
    headers: { 'Message-ID': '<vip-taylor@events.example>' },
    date: hoursAgo(2),
  });

  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  await page.goto('/mail');
  const sidebar = page.getByTestId('mail-sidebar');
  const viewsSection = sidebar.getByTestId('mail-views-section');
  const listPane = page.getByTestId('mail-list-pane');
  const readingPane = page.getByTestId('mail-reading-pane');

  // 1) VIP appears first in Views and Cmd/Ctrl+K; empty state offers Manage VIPs button.
  await expect(viewsSection.getByTestId('mail-views-list').locator('.mail-nav-label')).toHaveText([
    'VIP',
    'Invites',
    'Notifications',
    'Newsletters',
    'Purchases',
  ]);
  await page.keyboard.press('Control+k');
  const searchInput = page.getByTestId('header-search-input');
  const dropdown = page.getByTestId('header-search-dropdown');
  await searchInput.fill('VIP');
  await dropdown.getByRole('option', { name: /VIP.*Email · Views/ }).click();
  await expect(listPane.getByRole('heading', { name: 'VIP', exact: true })).toBeVisible();
  await expect(listPane.getByTestId('mail-vip-empty')).toBeVisible();
  await expect(listPane.getByTestId('mail-vip-header-manage')).toBeVisible();

  // 2) Open Manage VIPs from empty state, pick Ada Lovelace Contact via autocomplete.
  await listPane.getByTestId('mail-vip-empty-manage').click();
  const dialog = page.getByTestId('mail-vips-dialog');
  await expect(dialog).toBeVisible();
  await dialog.getByTestId('mail-vips-input').fill('Ada');
  const adaOption = dialog.getByTestId('mail-vip-suggestion').filter({ hasText: 'Ada Lovelace' }).first();
  await expect(adaOption).toBeVisible();
  await adaOption.click();
  await expect(dialog.getByTestId('mail-vip-row')).toHaveCount(1);
  await expect(dialog.getByTestId('mail-vip-row')).toContainText('Ada Lovelace');

  // Verify dialog renders cleanly across desktop (all 3 Surface styles) and phone (single phone look), in Light/Dark modes.
  const checkVipDialogLayout = async (label: string) => {
    await expect(dialog).toBeVisible();
    const metrics = await dialog.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      return {
        left: rect.left,
        right: rect.right,
        viewportWidth: window.innerWidth,
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
        docOverflow: document.documentElement.scrollWidth - window.innerWidth,
      };
    });
    expect(metrics.left, `vip-dialog ${label} left`).toBeGreaterThanOrEqual(-0.5);
    expect(metrics.right, `vip-dialog ${label} right`).toBeLessThanOrEqual(metrics.viewportWidth + 0.5);
    expect(metrics.scrollWidth - metrics.clientWidth, `vip-dialog ${label} internal overflow`).toBeLessThanOrEqual(1);
    expect(metrics.docOverflow, `vip-dialog ${label} doc overflow`).toBeLessThanOrEqual(1);
  };

  await page.setViewportSize({ width: 1440, height: 900 });
  for (const surface of ['inset', 'hybrid', 'flat'] as const) {
    for (const mode of ['light', 'dark'] as const) {
      await page.evaluate(
        ([s, m]) => {
          document.documentElement.dataset.surface = s;
          document.documentElement.dataset.mode = m;
        },
        [surface, mode] as const,
      );
      await checkVipDialogLayout(`1440px ${surface}/${mode}`);
    }
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('html')).toHaveAttribute('data-surface', 'phone');
  for (const mode of ['light', 'dark'] as const) {
    await page.evaluate((m) => {
      document.documentElement.dataset.mode = m;
    }, mode);
    await expect(page.locator('html')).toHaveAttribute('data-surface', 'phone');
    await checkVipDialogLayout(`390px phone/${mode}`);
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.evaluate(() => {
    document.documentElement.dataset.surface = 'inset';
    document.documentElement.dataset.mode = 'light';
  });
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(dialog).toBeHidden();

  // Both of Ada's email addresses resolve immediately in VIP view + unread badge = 2.
  const boardRow = listPane.locator('.mail-message-row', { hasText: 'Board deck review' });
  const hikeRow = listPane.locator('.mail-message-row', { hasText: 'Weekend mountain hike' });
  await expect(boardRow).toBeVisible();
  await expect(hikeRow).toBeVisible();
  await expect(viewsSection.getByTestId('mail-view-badge-count-vip')).toHaveText('2');

  // 3) Trashing Ada's Contact stops VIP matching live; restoring resumes it immediately.
  const trashResp = await context.request.delete(`${origin}/api/v1/contacts/${ada.id}`, {
    headers: { Origin: origin, 'If-Match': ada.etag },
  });
  expect(trashResp.status()).toBe(204);
  await expect(listPane.getByTestId('mail-vip-empty')).toBeVisible();
  await expect(viewsSection.getByTestId('mail-view-badge-count-vip')).toHaveCount(0);

  const restoreResp = await context.request.post(`${origin}/api/v1/contacts/trash/${ada.id}/restore`, {
    headers: { Origin: origin },
  });
  expect(restoreResp.status()).toBe(200);
  await expect(boardRow).toBeVisible();
  await expect(hikeRow).toBeVisible();
  await expect(viewsSection.getByTestId('mail-view-badge-count-vip')).toHaveText('2');

  // 4) Switch to Inbox -> subtle VIP indicator appears ONLY beside VIP senders (zero view pills).
  const accountsNavVip = sidebar.getByRole('navigation', { name: 'Mail Accounts' });
  const collapsedVip = accountsNavVip.locator('.mail-account-toggle[aria-expanded="false"]').first();
  if ((await collapsedVip.count()) > 0) await collapsedVip.click();
  await accountsNavVip.getByRole('button', { name: /^Inbox\b/ }).click();
  await expect(listPane.locator('[data-mail-view-pill]')).toHaveCount(0);
  const inboxBoardRow = listPane.locator('.mail-message-row', { hasText: 'Board deck review' });
  const inboxSamRow = listPane.locator('.mail-message-row', { hasText: 'Draft chapter notes' });
  const inboxTaylorRow = listPane.locator('.mail-message-row', { hasText: 'Friday dinner plans' });
  await expect(inboxBoardRow.getByTestId('mail-vip-indicator')).toBeVisible();
  await expect(inboxSamRow.getByTestId('mail-vip-indicator')).toHaveCount(0);
  await expect(inboxTaylorRow.getByTestId('mail-vip-indicator')).toHaveCount(0);

  // 5a) Sender popover one-click Mark as VIP / Remove from VIP.
  await inboxSamRow.click();
  await expect(readingPane.getByRole('heading', { name: 'Draft chapter notes' })).toBeVisible();
  await readingPane.getByRole('button', { name: /^to me/ }).click();
  await page.getByTestId('mail-message-details').getByRole('button', { name: 'Sam Writer <sam@studio.example>', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Mark as VIP', exact: true }).click();
  await expect(inboxSamRow.getByTestId('mail-vip-indicator')).toBeVisible();
  await page.getByTestId('mail-message-details').getByRole('button', { name: 'Sam Writer <sam@studio.example>', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Remove from VIP', exact: true }).click();
  await expect(inboxSamRow.getByTestId('mail-vip-indicator')).toHaveCount(0);
  await page.keyboard.press('Escape');

  // 5b) Message right-click menu one-click Mark as VIP / Remove from VIP.
  await inboxSamRow.click({ button: 'right' });
  const ctxMenu = page.locator('.mail-context-menu');
  await expect(ctxMenu).toBeVisible();
  await ctxMenu.getByRole('menuitem', { name: 'Mark as VIP', exact: true }).click();
  await expect(inboxSamRow.getByTestId('mail-vip-indicator')).toBeVisible();
  await inboxSamRow.click({ button: 'right' });
  await ctxMenu.getByRole('menuitem', { name: 'Remove from VIP', exact: true }).click();
  await expect(inboxSamRow.getByTestId('mail-vip-indicator')).toHaveCount(0);

  // 5c) Bulk selection bar one-click Mark as VIP / Remove from VIP.
  await inboxSamRow.click();
  await inboxTaylorRow.click({ modifiers: ['ControlOrMeta'] });
  const bulkBar = page.getByTestId('mail-bulk-bar');
  await expect(bulkBar).toBeVisible();
  await bulkBar.getByRole('button', { name: 'Mark as VIP', exact: true }).click();
  await expect(inboxSamRow.getByTestId('mail-vip-indicator')).toBeVisible();
  await expect(inboxTaylorRow.getByTestId('mail-vip-indicator')).toBeVisible();
  await inboxSamRow.click();
  await inboxTaylorRow.click({ modifiers: ['ControlOrMeta'] });
  await expect(bulkBar).toBeVisible();
  await bulkBar.getByRole('button', { name: 'Remove from VIP', exact: true }).click();
  await expect(inboxSamRow.getByTestId('mail-vip-indicator')).toHaveCount(0);
  await expect(inboxTaylorRow.getByTestId('mail-vip-indicator')).toHaveCount(0);

  // 5d) Reading-pane ⋯ overflow menu one-click Mark as VIP / Remove from VIP.
  await inboxTaylorRow.click();
  await expect(readingPane.getByRole('heading', { name: 'Friday dinner plans' })).toBeVisible();
  const readerBar = readingPane.getByTestId('mail-thread-bar');
  await readerBar.getByRole('button', { name: 'More actions', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Mark as VIP', exact: true }).click();
  await expect(inboxTaylorRow.getByTestId('mail-vip-indicator')).toBeVisible();
  await readerBar.getByRole('button', { name: 'More actions', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Remove from VIP', exact: true }).click();
  await expect(inboxTaylorRow.getByTestId('mail-vip-indicator')).toHaveCount(0);
});

function buildHTMLRaw({
  from,
  to,
  subject,
  messageID,
  date,
  html,
  extraHeaders = [],
}: {
  from: string;
  to: string;
  subject: string;
  messageID: string;
  date: string;
  html: string;
  extraHeaders?: string[];
}): string {
  return [
    `From: ${from}`,
    `To: ${to}`,
    `Subject: ${subject}`,
    `Message-ID: ${messageID}`,
    `Date: ${new Date(date).toUTCString()}`,
    ...extraHeaders,
    'MIME-Version: 1.0',
    'Content-Type: text/html; charset="utf-8"',
    '',
    html,
    '',
  ].join('\r\n');
}

test('Purchases Mail View: two-track classifier, Notifications suppression, shipping opt-out, exact-sender learning & Undo, and Reset Purchases learning', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, {
    mail_mark_read_delay: 'manual',
    badge_mode: 'count',
  });

  // 1) Auto-matched receipt with schema.org Order from noreply@ (must be in Purchases and suppressed from Notifications).
  await fakeMail.deliverMessage({
    mailbox: 'INBOX',
    subject: 'Your order #1042 is confirmed',
    body: '',
    date: hoursAgo(6),
    raw: buildHTMLRaw({
      from: 'Acme Store <noreply@acmestore.example>',
      to: fakeMail.username,
      subject: 'Your order #1042 is confirmed',
      messageID: '<purch-order-1@acmestore.example>',
      date: hoursAgo(6),
      html: `<html><head><script type="application/ld+json">{"@context":"http://schema.org","@type":"Order","orderNumber":"1042","price":"89.50","priceCurrency":"USD"}</script></head><body><p>Thanks for your purchase of $89.50.</p></body></html>`,
    }),
  });

  // 2) Auto-matched pure shipping update with schema.org ParcelDelivery (in Purchases by default; moves to Notifications when shipping toggle is turned off).
  await fakeMail.deliverMessage({
    mailbox: 'INBOX',
    subject: 'Your package is out for delivery',
    body: '',
    date: hoursAgo(5),
    raw: buildHTMLRaw({
      from: 'FastShip <shipping@fastship.example>',
      to: fakeMail.username,
      subject: 'Your package is out for delivery',
      messageID: '<purch-ship-1@fastship.example>',
      date: hoursAgo(5),
      html: `<html><head><script type="application/ld+json">{"@context":"http://schema.org","@type":"ParcelDelivery","trackingNumber":"1Z999AA10123456784"}</script></head><body><p>Tracking number 1Z999AA10123456784 is on a delivery truck.</p></body></html>`,
    }),
  });

  // 3) Promo email with Gmail PromotionCard (must NOT match Purchases).
  await fakeMail.deliverMessage({
    mailbox: 'INBOX',
    subject: 'Flash sale: 40% off your cart today!',
    body: '',
    date: hoursAgo(4),
    raw: buildHTMLRaw({
      from: 'Deals <deals@promo.example>',
      to: fakeMail.username,
      subject: 'Flash sale: 40% off your cart today!',
      messageID: '<purch-promo-1@promo.example>',
      date: hoursAgo(4),
      html: `<html><head><script type="application/ld+json">{"@context":"http://schema.org","@type":"PromotionCard","headline":"40% Off Everything"}</script></head><body><p>Hurry, limited time offer!</p></body></html>`,
    }),
  });

  // 4 & 5) Two borderline messages (score ~45: billing/orders sender +25, soft receipt/summary cue +20)
  // from the same merchant so manual add teaches +1 (+25 -> 70 >= 60) and pulls in sibling #2 automatically.
  await fakeMail.deliverMessage({
    mailbox: 'INBOX',
    from: 'Craft Shop <orders@craftshop.example>',
    to: [fakeMail.username],
    subject: 'Craft Shop statement #1',
    body: 'Thanks for visiting our workshop. Reference #A1.',
    headers: { 'Message-ID': '<purch-craft-1@craftshop.example>' },
    date: hoursAgo(3),
  });
  await fakeMail.deliverMessage({
    mailbox: 'INBOX',
    from: 'Craft Shop <orders@craftshop.example>',
    to: [fakeMail.username],
    subject: 'Craft Shop statement #2',
    body: 'Thanks for visiting our workshop. Reference #A2.',
    headers: { 'Message-ID': '<purch-craft-2@craftshop.example>' },
    date: hoursAgo(2),
  });

  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  await page.goto('/mail');
  const sidebar = page.getByTestId('mail-sidebar');
  const viewsSection = sidebar.getByTestId('mail-views-section');
  const listPane = page.getByTestId('mail-list-pane');

  // Verify fixed order includes Purchases 5th, with unread count 2 (Order + Shipping).
  await expect(viewsSection.getByTestId('mail-views-list').locator('.mail-nav-label')).toHaveText([
    'VIP',
    'Invites',
    'Notifications',
    'Newsletters',
    'Purchases',
  ]);
  await expect(viewsSection.getByTestId('mail-view-badge-count-purchases')).toHaveText('2');

  // Open Purchases: contains Order + Shipping, excludes Promo and borderline Craft Shop statements.
  await viewsSection.locator('[data-mail-view="purchases"]').click();
  await expect(listPane.getByRole('heading', { name: 'Purchases', exact: true })).toBeVisible();
  await expect(listPane.locator('.mail-message-row', { hasText: 'Your order #1042 is confirmed' })).toBeVisible();
  await expect(listPane.locator('.mail-message-row', { hasText: 'Your package is out for delivery' })).toBeVisible();
  await expect(listPane.locator('.mail-message-row', { hasText: 'Flash sale: 40% off' })).toHaveCount(0);
  await expect(listPane.locator('.mail-message-row', { hasText: 'Craft Shop statement #1' })).toHaveCount(0);

  // Notifications must NOT contain the auto-matched noreply@ Order or the active Shipping message.
  await viewsSection.locator('[data-mail-view="notifications"]').click();
  await expect(listPane.getByRole('heading', { name: 'Notifications', exact: true })).toBeVisible();
  await expect(listPane.locator('.mail-message-row', { hasText: 'Your order #1042 is confirmed' })).toHaveCount(0);
  await expect(listPane.locator('.mail-message-row', { hasText: 'Your package is out for delivery' })).toHaveCount(0);

  // Exact-sender learning + Undo: in Inbox, open Craft Shop statement #1, press `l` -> add to Purchases.
  const accountsNavPurchases = sidebar.getByRole('navigation', { name: 'Mail Accounts' });
  const collapsedPurchases = accountsNavPurchases.locator('.mail-account-toggle[aria-expanded="false"]').first();
  if ((await collapsedPurchases.count()) > 0) await collapsedPurchases.click();
  await accountsNavPurchases.getByRole('button', { name: /^Inbox\b/ }).click();
  await expect(listPane.getByRole('heading', { name: 'Inbox', exact: true })).toBeVisible();
  await listPane.locator('.mail-message-row', { hasText: 'Craft Shop statement #1' }).click();
  await page.keyboard.press('l');
  const picker = page.getByTestId('mail-views-picker');
  await expect(picker).toBeVisible();
  const purchasesOpt = picker.locator('[data-mail-view-option="purchases"]');
  await expect(purchasesOpt).toHaveAttribute('data-member-state', 'none');
  await purchasesOpt.click();

  // Both Craft Shop statements now belong to Purchases (count becomes 4)!
  await expect(viewsSection.getByTestId('mail-view-badge-count-purchases')).toHaveText('4');

  // Click Undo on the toast -> restores BOTH prior sender bias (0) AND membership (count returns to 2)!
  const undoToast = page.locator('[data-testid="toast"]', { hasText: 'Purchases' });
  await expect(undoToast).toBeVisible();
  await undoToast.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(viewsSection.getByTestId('mail-view-badge-count-purchases')).toHaveText('2');

  // Re-add Craft Shop statement #1 so manual_add + learned bias are active before testing Settings controls.
  await listPane.locator('.mail-message-row', { hasText: 'Craft Shop statement #1' }).click();
  await page.keyboard.press('l');
  await expect(picker).toBeVisible();
  await expect(purchasesOpt).toHaveAttribute('data-member-state', 'none');
  await purchasesOpt.click();
  await expect(viewsSection.getByTestId('mail-view-badge-count-purchases')).toHaveText('4');

  // Open User Settings -> Mail -> Mail views via gear icon.
  await viewsSection.getByTestId('mail-views-settings-link').click();
  await expect(page.getByTestId('mail-views-settings')).toBeVisible();
  const shippingSetting = page.getByTestId('mail-purchases-shipping-setting');
  const resetSetting = page.getByTestId('mail-purchases-reset-setting');
  await expect(shippingSetting).toBeVisible();
  await expect(resetSetting).toBeVisible();

  // Check Settings controls fit cleanly across desktop (all 3 Surface styles) and phone (single phone look), in Light/Dark modes.
  await page.setViewportSize({ width: 1440, height: 900 });
  for (const surface of ['inset', 'hybrid', 'flat'] as const) {
    for (const mode of ['light', 'dark'] as const) {
      await page.evaluate(
        ([s, m]) => {
          document.documentElement.dataset.surface = s;
          document.documentElement.dataset.mode = m;
        },
        [surface, mode] as const,
      );
      await expect(shippingSetting).toBeVisible();
      await expect(resetSetting).toBeVisible();
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
        `purchases-settings 1440px ${surface}/${mode} overflow`,
      ).toBeLessThanOrEqual(1);
    }
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('html')).toHaveAttribute('data-surface', 'phone');
  for (const mode of ['light', 'dark'] as const) {
    await page.evaluate((m) => {
      document.documentElement.dataset.mode = m;
    }, mode);
    await expect(shippingSetting).toBeVisible();
    await expect(resetSetting).toBeVisible();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
      `purchases-settings 390px phone/${mode} overflow`,
    ).toBeLessThanOrEqual(1);
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.evaluate(() => {
    document.documentElement.dataset.surface = 'inset';
    document.documentElement.dataset.mode = 'light';
  });

  // Toggle "Include shipping & delivery updates in Purchases" OFF.
  const shippingSwitch = shippingSetting.getByRole('switch');
  await expect(shippingSwitch).toBeChecked();
  await shippingSwitch.click();
  await expect(shippingSwitch).not.toBeChecked();

  // Click "Reset Purchases learning" -> confirm in dialog.
  await page.getByTestId('settings-reset-purchases-learning-button').click();
  const confirmDialog = page.getByTestId('reset-purchases-learning-dialog');
  await expect(confirmDialog).toBeVisible();
  await confirmDialog.getByRole('button', { name: 'Reset learning', exact: true }).click();
  await expect(confirmDialog).toHaveCount(0);
  await expect(page.getByTestId('mail-purchases-reset-status')).toBeVisible();

  // Return to /mail:
  // - Purchases now has 2 unread: Order #1042 (receipt) + Craft Shop statement #1 (preserved manual_add)!
  // - Craft Shop statement #2 (auto-boosted by learning) was removed by Reset Purchases learning!
  // - FastShip shipping update moved from Purchases to Notifications!
  await page.goto('/mail');
  await expect(viewsSection.getByTestId('mail-view-badge-count-purchases')).toHaveText('2');
  await expect(viewsSection.getByTestId('mail-view-badge-count-notifications')).toHaveText('1');

  await viewsSection.locator('[data-mail-view="purchases"]').click();
  await expect(listPane.locator('.mail-message-row', { hasText: 'Your order #1042 is confirmed' })).toBeVisible();
  await expect(listPane.locator('.mail-message-row', { hasText: 'Craft Shop statement #1' })).toBeVisible();
  await expect(listPane.locator('.mail-message-row', { hasText: 'Craft Shop statement #2' })).toHaveCount(0);
  await expect(listPane.locator('.mail-message-row', { hasText: 'Your package is out for delivery' })).toHaveCount(0);

  await viewsSection.locator('[data-mail-view="notifications"]').click();
  await expect(listPane.locator('.mail-message-row', { hasText: 'Your package is out for delivery' })).toBeVisible();
});
