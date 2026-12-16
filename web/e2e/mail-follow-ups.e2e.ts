import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { components } from '../src/api/schema';
import {
  admin,
  connectLocalBridgeMailAccount,
  connectSendingAccount,
  expect,
  hoursAgo,
  post,
  setPreferences,
  test,
} from './instance';

test.use({ preSeedAdmin: true });

/** Marks a created Follow-up Reminder due in SQLite without waiting on wall-clock time. */
function markFollowUpDueInDB(dataDir: string, followUpID: string) {
  const database = new DatabaseSync(join(dataDir, 'outpost.db'));
  try {
    database.exec('PRAGMA busy_timeout = 5000');
    const past = hoursAgo(1);
    database
      .prepare("UPDATE mail_follow_ups SET status = 'due', remind_at = ?, updated_at = ? WHERE id = ?")
      .run(past, past, followUpID);
  } finally {
    database.close();
  }
}

test('retroactive clock, presets (9:00 AM custom default), clickable pill actions, and h shortcut work on IMAP Sent, conversation threads, and POP3 Sent while ignoring non-sent mail', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, {
    mail_mark_read_delay: 'manual',
    calendar_timezone: 'America/New_York',
    calendar_time_format: '24h',
    mail_undo_send_seconds: 0,
  });

  // 1. Incoming non-sent Inbox message.
  await fakeMail.deliverMessage({
    from: 'Rowan Park <rowan@grove.example>',
    to: [fakeMail.username],
    subject: 'Vendor quote needed',
    body: 'Can you share the revised quote?',
    headers: { 'Message-ID': '<fu-inbox-1@grove.example>' },
    date: hoursAgo(4),
  });
  // 2. Standalone IMAP Sent message.
  await fakeMail.deliverMessage({
    mailbox: 'Sent',
    from: fakeMail.username,
    to: ['alex@partner.example'],
    subject: 'Proposal sent to Alex',
    body: 'Sharing our Q4 proposal for your review.',
    flags: ['\\Seen'],
    headers: { 'Message-ID': '<fu-sent-1@example.test>' },
    date: hoursAgo(3),
  });
  // 3. Multi-message conversation thread (incoming message + sent reply).
  await fakeMail.deliverMessage({
    from: 'Samira Chen <samira@studio.example>',
    to: [fakeMail.username],
    subject: 'Project kickoff',
    body: 'Are we ready to kick off next week?',
    headers: { 'Message-ID': '<fu-thread-root@studio.example>' },
    date: hoursAgo(2),
  });
  await fakeMail.deliverMessage({
    mailbox: 'Sent',
    from: fakeMail.username,
    to: ['samira@studio.example'],
    subject: 'Re: Project kickoff',
    body: 'Yes, sent the final kickoff plan — let me know if it looks good.',
    flags: ['\\Seen'],
    headers: {
      'Message-ID': '<fu-thread-reply@example.test>',
      'In-Reply-To': '<fu-thread-root@studio.example>',
      References: '<fu-thread-root@studio.example>',
    },
    date: hoursAgo(1),
  });

  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  // 4. POP3 + SMTP account with a locally saved Sent copy via real SMTP send.
  const popUser = 'pop@example.test';
  const popPass = 'pop-secret-pw';
  await fakeMail.addAccount(popUser, popPass);
  const popAccount = await post<components['schemas']['MailAccountResource']>(context, origin, '/mail/accounts', {
    name: 'Home POP',
    email: popUser,
    color: '#10b981',
    provider: 'pop3',
    imap_host: fakeMail.pop3Host,
    imap_port: fakeMail.pop3Port,
    imap_security: 'local_bridge',
    imap_username: popUser,
    imap_password: popPass,
    smtp_host: fakeMail.smtpHost,
    smtp_port: fakeMail.smtpPort,
    smtp_security: 'local_bridge',
    smtp_username: popUser,
    smtp_password: popPass,
  });
  const popDraft = await post<{ id: string; etag: string }>(context, origin, '/mail/drafts', {
    account_id: popAccount.id,
    to: [{ address: 'jordan@partner.example' }],
    subject: 'POP3 contract follow-up',
    body_text: 'Sending the POP3 contract copy.',
  });
  const popSendRes = await context.request.post(`${origin}/api/v1/mail/drafts/${popDraft.id}/send`, {
    headers: {
      Origin: origin,
      'If-Match': popDraft.etag,
      'Idempotency-Key': randomUUID(),
    },
  });
  await expect(popSendRes).toBeOK();

  await page.goto('/mail');
  const sidebar = page.getByTestId('mail-sidebar');
  const unified = sidebar.getByRole('navigation', { name: 'Unified views' });
  const listPane = page.getByTestId('mail-list-pane');
  const readingPane = page.getByTestId('mail-reading-pane');

  // Non-sent incoming message: no clock action, no pill, and `h` is a strict no-op
  // (confirmed by immediately pressing `s` so we prove keyboard input was processed while `h` did nothing).
  const incomingRow = listPane.locator('.mail-message-row', { hasText: 'Vendor quote needed' });
  await incomingRow.click();
  await expect(readingPane.getByRole('heading', { name: 'Vendor quote needed' })).toBeVisible();
  await expect(readingPane.getByTestId('mail-follow-up-trigger')).toHaveCount(0);
  await expect(readingPane.getByTestId('mail-follow-up-pill')).toHaveCount(0);
  await page.keyboard.press('h');
  await page.keyboard.press('s');
  await expect(incomingRow.getByLabel('Starred')).toBeVisible();
  await expect(page.getByTestId('mail-follow-up-menu').filter({ visible: true })).toHaveCount(0);
  await expect(page.getByTestId('mail-follow-up-dialog')).toHaveCount(0);

  // Conversation thread with incoming + sent reply: sent reply shows clock action, incoming does not.
  await listPane.locator('.mail-message-row', { hasText: 'Project kickoff' }).click();
  await expect(readingPane.getByRole('heading', { name: 'Project kickoff' })).toBeVisible();
  const sentCard = readingPane.locator('.mail-conversation-message[data-sent="true"]');
  const incomingCard = readingPane.locator('.mail-conversation-message:not([data-sent="true"])');
  await expect(sentCard.getByTestId('mail-follow-up-trigger')).toBeVisible();
  await expect(incomingCard.getByTestId('mail-follow-up-trigger')).toHaveCount(0);

  // Press `h` on the conversation (newest message is the sent reply) -> opens menu with presets.
  await page.keyboard.press('h');
  const menu = page.getByTestId('mail-follow-up-menu').filter({ visible: true });
  await expect(menu).toBeVisible();
  for (const label of ['2 days', '3 days', '1 week', 'Pick date & time…']) {
    await expect(menu.getByRole('menuitem', { name: new RegExp(`^${label}`) })).toBeVisible();
  }
  await expect(menu.getByRole('menuitem', { name: /^2 days/ })).toBeFocused();

  // Pick date & time… defaults to 9:00 AM (09:00 in 24h mode) in User's timezone.
  await menu.getByRole('menuitem', { name: /^Pick date & time/ }).click();
  const customDialog = page.getByTestId('mail-follow-up-custom-dialog').filter({ visible: true });
  await expect(customDialog).toBeVisible();
  await expect(customDialog.getByTestId('mail-follow-up-custom-time')).toHaveValue('09:00');
  await expect(customDialog).toContainText('America/New York');
  await customDialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(customDialog).toBeHidden();

  // Arm 2 days retroactively via `h` on the conversation sent reply.
  await page.keyboard.press('h');
  await page.getByTestId('mail-follow-up-menu').filter({ visible: true }).getByRole('menuitem', { name: /^2 days/ }).click();
  const threadPill = sentCard.getByTestId('mail-follow-up-pill');
  await expect(threadPill).toBeVisible();
  await expect(threadPill).toHaveAttribute('data-status', 'pending');

  // Switch to Unified Sent: verify both IMAP Sent and POP3 local Sent appear and stay in Sent.
  await unified.getByRole('button', { name: /^Sent/ }).click();
  await expect(listPane.locator('.mail-message-row', { hasText: 'Proposal sent to Alex' })).toBeVisible();
  await expect(listPane.locator('.mail-message-row', { hasText: 'POP3 contract follow-up' })).toBeVisible();

  // Arm on IMAP Sent message, then Reschedule -> Mark done -> Re-arm -> Cancel via clickable pill.
  await listPane.locator('.mail-message-row', { hasText: 'Proposal sent to Alex' }).click();
  await expect(readingPane.getByRole('heading', { name: 'Proposal sent to Alex' })).toBeVisible();
  await readingPane.getByTestId('mail-follow-up-trigger').click();
  await page.getByTestId('mail-follow-up-menu').filter({ visible: true }).getByRole('menuitem', { name: /^2 days/ }).click();
  const sentPill = readingPane.getByTestId('mail-follow-up-pill');
  await expect(sentPill).toBeVisible();
  await expect(sentPill).toHaveAttribute('data-status', 'pending');
  const initialTitle = (await sentPill.getAttribute('title')) ?? '';

  // Reschedule via clickable clock pill to 1 week.
  await sentPill.click();
  const pillMenu = page.getByTestId('mail-follow-up-menu').filter({ visible: true });
  await expect(pillMenu).toContainText('Reschedule');
  await expect(pillMenu.getByTestId('mail-follow-up-mark-done')).toBeVisible();
  await expect(pillMenu.getByTestId('mail-follow-up-cancel')).toBeVisible();
  await pillMenu.getByRole('menuitem', { name: /^1 week/ }).click();
  await expect(sentPill).not.toHaveAttribute('title', initialTitle);

  // Mark done via clickable clock pill (sent copy remains in Sent).
  await sentPill.click();
  await page.getByTestId('mail-follow-up-menu').filter({ visible: true }).getByTestId('mail-follow-up-mark-done').click();
  await expect(readingPane.getByTestId('mail-follow-up-pill')).toHaveCount(0);
  await expect(readingPane.getByTestId('mail-follow-up-trigger')).toBeVisible();
  await expect(listPane.locator('.mail-message-row', { hasText: 'Proposal sent to Alex' })).toBeVisible();

  // Re-arm and Cancel via clickable clock pill.
  await readingPane.getByTestId('mail-follow-up-trigger').click();
  await page.getByTestId('mail-follow-up-menu').filter({ visible: true }).getByRole('menuitem', { name: /^3 days/ }).click();
  await expect(sentPill).toBeVisible();
  await sentPill.click();
  await page.getByTestId('mail-follow-up-menu').filter({ visible: true }).getByTestId('mail-follow-up-cancel').click();
  await expect(readingPane.getByTestId('mail-follow-up-pill')).toHaveCount(0);
  await expect(listPane.locator('.mail-message-row', { hasText: 'Proposal sent to Alex' })).toBeVisible();

  // POP3 local Sent copy also supports retroactive follow-up arming.
  await listPane.locator('.mail-message-row', { hasText: 'POP3 contract follow-up' }).click();
  await expect(readingPane.getByRole('heading', { name: 'POP3 contract follow-up' })).toBeVisible();
  await readingPane.getByTestId('mail-follow-up-trigger').click();
  await page.getByTestId('mail-follow-up-menu').filter({ visible: true }).getByRole('menuitem', { name: /^2 days/ }).click();
  await expect(readingPane.getByTestId('mail-follow-up-pill')).toBeVisible();
  await expect(listPane.locator('.mail-message-row', { hasText: 'POP3 contract follow-up' })).toBeVisible();
});

test('Follow-ups groups Due (Reply, Reschedule, Done) and Waiting, patches live on SSE, honors badge_mode without inflating rail/title, lifts Outbox beneath All Mail, and jumps via Cmd/Ctrl+K', async ({
  page,
  context,
  origin,
  dataDir,
  fakeMail,
}) => {
  // 1 unread Inbox message so All Inboxes count is strictly 1.
  await fakeMail.deliverMessage({
    from: 'Rowan Park <rowan@grove.example>',
    to: [fakeMail.username],
    subject: 'Unread inbox note',
    body: 'Inbox unread message.',
    headers: { 'Message-ID': '<fu-rail-inbox@grove.example>' },
    date: hoursAgo(4),
  });
  // Three sent messages: two seeded Due (one completed out-of-band to prove live SSE), one Waiting.
  await fakeMail.deliverMessage({
    mailbox: 'Sent',
    from: fakeMail.username,
    to: ['alex@partner.example'],
    subject: 'Contract review',
    body: 'Following up on the signed contract.',
    flags: ['\\Seen'],
    headers: { 'Message-ID': '<fu-due-sent-1@example.test>' },
    date: hoursAgo(3),
  });
  await fakeMail.deliverMessage({
    mailbox: 'Sent',
    from: fakeMail.username,
    to: ['jordan@partner.example'],
    subject: 'Invoice confirmation',
    body: 'Checking whether the invoice arrived.',
    flags: ['\\Seen'],
    headers: { 'Message-ID': '<fu-due-sent-2@example.test>' },
    date: hoursAgo(2),
  });
  await fakeMail.deliverMessage({
    mailbox: 'Sent',
    from: fakeMail.username,
    to: ['samira@studio.example'],
    subject: 'Design signoff',
    body: 'Waiting for design signoff next week.',
    flags: ['\\Seen'],
    headers: { 'Message-ID': '<fu-wait-sent@example.test>' },
    date: hoursAgo(1),
  });

  const account = await connectSendingAccount(context, origin, fakeMail, { undoSendSeconds: 0 });
  await post(context, origin, `/mail/accounts/${account.id}/sync`);
  await setPreferences(context, origin, {
    badge_mode: 'dot',
    mail_tab_title_count: true,
    mail_mark_read_delay: 'manual',
    mail_undo_send_seconds: 0,
  });

  // Fetch synced Sent message IDs from the API.
  let sentItems: components['schemas']['MailMessageSummary'][] = [];
  await expect
    .poll(async () => {
      const res = await context.request.get(`${origin}/api/v1/mail/messages?view=sent`);
      if (!res.ok()) return 0;
      const body = (await res.json()) as { items?: components['schemas']['MailMessageSummary'][] };
      sentItems = body.items ?? [];
      return sentItems.length;
    })
    .toBe(3);

  const contractMsg = sentItems.find((m) => m.subject === 'Contract review')!;
  const invoiceMsg = sentItems.find((m) => m.subject === 'Invoice confirmation')!;
  const designMsg = sentItems.find((m) => m.subject === 'Design signoff')!;

  // Arm Waiting reminder (far in future) first.
  await post(context, origin, '/mail/follow-ups', {
    message_id: designMsg.id,
    remind_at: new Date(Date.now() + 72 * 3_600_000).toISOString(),
  });

  // Seed one permanently failed Outbox entry so conditional Outbox renders cleanly.
  await fakeMail.setPassword(fakeMail.username, 'rotated-pw-for-outbox');
  const outboxDraft = await post<{ id: string; etag: string }>(context, origin, '/mail/drafts', {
    account_id: account.id,
    to: [{ address: 'alex@partner.example' }],
    subject: 'Stuck outbox item',
    body_text: 'Waiting in outbox.',
  });
  const outboxSendRes = await context.request.post(`${origin}/api/v1/mail/drafts/${outboxDraft.id}/send`, {
    headers: {
      Origin: origin,
      'If-Match': outboxDraft.etag,
      'Idempotency-Key': randomUUID(),
    },
  });
  await expect(outboxSendRes).toBeOK();

  await page.goto('/mail');
  const sidebar = page.getByTestId('mail-sidebar');
  const unified = sidebar.getByRole('navigation', { name: 'Unified views' });

  // 1. Verify exact App Drawer order: Follow-ups between Snoozed and Scheduled,
  // and conditional Outbox lifted directly beneath All Mail (before Accounts).
  await expect(page.getByTestId('mail-outbox-nav')).toBeVisible();
  const unifiedOrder = await unified.locator('button[data-unified-view]').evaluateAll((els) =>
    els.map((el) => el.getAttribute('data-unified-view')),
  );
  expect(unifiedOrder).toEqual([
    'all_inboxes',
    'flagged',
    'snoozed',
    'follow_ups',
    'scheduled',
    'drafts',
    'sent',
    'all_mail',
  ]);
  const sidebarNavOrder = await sidebar.locator('nav').evaluateAll((els) =>
    els.map((el) => el.getAttribute('aria-label')),
  );
  expect(sidebarNavOrder).toEqual(['Unified views', 'Outbox', 'Mail views', 'Mail Accounts']);

  // 2. With only a Waiting reminder (due_count = 0), Follow-ups shows NO badge or dot.
  await expect(page.getByTestId('mail-follow-ups-badge-dot')).toHaveCount(0);
  await expect(page.getByTestId('mail-follow-ups-badge-count')).toHaveCount(0);

  // 3. Create two follow-ups and mark both Due deterministically in SQLite (no wall-clock waits).
  const contractFU = await post<{ id: string }>(context, origin, '/mail/follow-ups', {
    message_id: contractMsg.id,
    remind_at: new Date(Date.now() + 48 * 3_600_000).toISOString(),
  });
  const invoiceFU = await post<{ id: string }>(context, origin, '/mail/follow-ups', {
    message_id: invoiceMsg.id,
    remind_at: new Date(Date.now() + 48 * 3_600_000).toISOString(),
  });
  markFollowUpDueInDB(dataDir, contractFU.id);
  markFollowUpDueInDB(dataDir, invoiceFU.id);

  // In default badge_mode: 'dot', Follow-ups shows a dot (no count pill).
  await page.reload();
  await expect(page.getByTestId('mail-follow-ups-badge-dot')).toBeVisible();
  await expect(page.getByTestId('mail-follow-ups-badge-count')).toHaveCount(0);

  // Switch badge_mode to 'count' -> shows '2' on Follow-ups, while Navigation Rail & tab title stay strictly All Inboxes (1).
  await setPreferences(context, origin, { badge_mode: 'count' });
  await page.reload();
  await expect(page.getByTestId('mail-follow-ups-badge-count')).toHaveText('2');
  await expect(page.getByTestId('mail-rail-count')).toHaveText('1');
  await expect(page).toHaveTitle(/^\(1\) /);

  // Out-of-band API completion emits live SSE mail.counts_updated.follow_ups + item.changed (mail_follow_up),
  // decrementing the badge from 2 -> 1 without reload or cancelling the active Inbox message list.
  await post(context, origin, `/mail/follow-ups/${invoiceFU.id}/done`);
  await expect(page.getByTestId('mail-follow-ups-badge-count')).toHaveText('1');
  await expect(page.getByTestId('mail-list-pane').locator('.mail-message-row', { hasText: 'Unread inbox note' })).toBeVisible();

  // Switch badge_mode to 'off' -> Follow-ups indicator hides completely.
  await setPreferences(context, origin, { badge_mode: 'off' });
  await page.reload();
  await expect(page.getByTestId('mail-follow-ups-badge-dot')).toHaveCount(0);
  await expect(page.getByTestId('mail-follow-ups-badge-count')).toHaveCount(0);

  // Restore badge_mode to 'count' so we can verify live decrement after acting in Follow-ups.
  await setPreferences(context, origin, { badge_mode: 'count' });

  // 4. Jump to Follow-ups via Cmd/Ctrl+K Command Palette from another pillar (/calendar).
  await page.goto('/calendar');
  await expect(page.getByTestId('mail-rail-count')).toHaveText('1');
  const searchInput = page.getByTestId('header-search-input');
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k');
  await expect(searchInput).toBeFocused();
  await searchInput.fill('Follow-ups');
  const paletteOption = page.getByRole('option', { name: /Follow-ups/ }).first();
  await expect(paletteOption).toBeVisible();
  await paletteOption.click();

  await expect(page).toHaveURL((url) => url.pathname === '/mail' && url.searchParams.get('view') === 'follow_ups');
  const followUpsView = page.getByTestId('mail-follow-ups-view');
  await expect(followUpsView).toBeVisible();
  await expect(page.getByTestId('mail-follow-ups-badge-count')).toHaveText('1');

  // 5. Verify Due & Waiting groups.
  const dueSection = followUpsView.getByTestId('mail-follow-ups-due');
  const waitingSection = followUpsView.getByTestId('mail-follow-ups-waiting');
  await expect(dueSection.getByTestId('mail-follow-ups-due-count')).toHaveText('1');
  await expect(waitingSection.getByTestId('mail-follow-ups-waiting-count')).toHaveText('1');
  const dueRow = dueSection.getByTestId('mail-follow-up-row').filter({ hasText: 'Contract review' });
  const waitingRow = waitingSection.getByTestId('mail-follow-up-row').filter({ hasText: 'Design signoff' });
  await expect(dueRow).toBeVisible();
  await expect(waitingRow).toBeVisible();

  // Clicking the Due row opens the sent message in the reading pane with its clickable Due pill,
  // and pressing `h` opens the follow-up menu right from the reader.
  await dueRow.locator('.follow-up-row-open').click();
  const readingPane = page.getByTestId('mail-reading-pane');
  await expect(readingPane.getByRole('heading', { name: 'Contract review' })).toBeVisible();
  await expect(readingPane.getByTestId('mail-follow-up-pill')).toHaveAttribute('data-status', 'due');
  await page.keyboard.press('h');
  const readerDueMenu = page.getByTestId('mail-follow-up-menu').filter({ visible: true });
  await expect(readerDueMenu).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(readerDueMenu).toBeHidden();

  // One-click Reply on the Due row opens docked Compose with the original recipient pre-filled.
  await dueRow.getByTestId('mail-follow-up-reply').click();
  const compose = page.getByTestId('compose-sheet');
  await expect(compose).toBeVisible();
  await expect(compose).toContainText('alex@partner.example');
  await compose.getByRole('button', { name: 'Close' }).click();
  await expect(compose).toBeHidden();

  // One-click Reschedule on the Due row moves it into Waiting and clears the Due badge live.
  await dueRow.getByTestId('mail-follow-up-reschedule').click();
  await page.getByTestId('mail-follow-up-menu').filter({ visible: true }).getByRole('menuitem', { name: /^3 days/ }).click();
  await expect(followUpsView.getByTestId('mail-follow-ups-due')).toHaveCount(0);
  await expect(waitingSection.getByTestId('mail-follow-ups-waiting-count')).toHaveText('2');
  await expect(page.getByTestId('mail-follow-ups-badge-count')).toHaveCount(0);

  // One-click Done removes the reminder from Waiting.
  const movedContractRow = waitingSection.getByTestId('mail-follow-up-row').filter({ hasText: 'Contract review' });
  await movedContractRow.getByTestId('mail-follow-up-done').click();
  await expect(movedContractRow).toHaveCount(0);
  await expect(waitingSection.getByTestId('mail-follow-ups-waiting-count')).toHaveText('1');
});

test('on a <768px phone, Mailboxes renders Follow-ups between Snoozed and Scheduled with lifted Outbox beneath All Mail and opens Follow-ups cleanly', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await fakeMail.deliverMessage({
    mailbox: 'Sent',
    from: fakeMail.username,
    to: ['alex@partner.example'],
    subject: 'Mobile follow-up check',
    body: 'Checking phone layout.',
    flags: ['\\Seen'],
    headers: { 'Message-ID': '<fu-phone-sent@example.test>' },
    date: hoursAgo(1),
  });

  const account = await connectSendingAccount(context, origin, fakeMail, { undoSendSeconds: 0 });
  await post(context, origin, `/mail/accounts/${account.id}/sync`);
  let sentMsgID = '';
  await expect
    .poll(async () => {
      const res = await context.request.get(`${origin}/api/v1/mail/messages?view=sent`);
      if (!res.ok()) return '';
      const body = (await res.json()) as { items?: components['schemas']['MailMessageSummary'][] };
      sentMsgID = body.items?.[0]?.id ?? '';
      return sentMsgID;
    })
    .not.toBe('');

  await post(context, origin, '/mail/follow-ups', {
    message_id: sentMsgID,
    remind_at: new Date(Date.now() + 48 * 3_600_000).toISOString(),
  });

  // Seed one failed Outbox entry so Outbox is shown on phone Mailboxes.
  await fakeMail.setPassword(fakeMail.username, 'rotated-phone-pw');
  const draft = await post<{ id: string; etag: string }>(context, origin, '/mail/drafts', {
    account_id: account.id,
    to: [{ address: 'alex@partner.example' }],
    subject: 'Phone outbox check',
    body_text: 'Outbox item.',
  });
  await expect(
    await context.request.post(`${origin}/api/v1/mail/drafts/${draft.id}/send`, {
      headers: { Origin: origin, 'If-Match': draft.etag, 'Idempotency-Key': randomUUID() },
    }),
  ).toBeOK();

  await page.goto('/mail');
  await page.getByTestId('mail-list-pane').getByRole('button', { name: 'Mailboxes' }).click();

  const sidebar = page.getByTestId('mail-sidebar');
  const unified = sidebar.getByRole('navigation', { name: 'Unified views' });
  await expect(sidebar).toBeVisible();
  await expect(page.getByTestId('mail-outbox-nav')).toBeVisible();

  const unifiedOrder = await unified.locator('button[data-unified-view]').evaluateAll((els) =>
    els.map((el) => el.getAttribute('data-unified-view')),
  );
  expect(unifiedOrder).toEqual([
    'all_inboxes',
    'flagged',
    'snoozed',
    'follow_ups',
    'scheduled',
    'drafts',
    'sent',
    'all_mail',
  ]);
  const sidebarNavOrder = await sidebar.locator('nav').evaluateAll((els) =>
    els.map((el) => el.getAttribute('aria-label')),
  );
  expect(sidebarNavOrder).toEqual(['Unified views', 'Outbox', 'Mail views', 'Mail Accounts']);

  await unified.getByRole('button', { name: /^Follow-ups/ }).click();
  const followUpsView = page.getByTestId('mail-follow-ups-view');
  await expect(followUpsView).toBeVisible();
  await expect(followUpsView.getByTestId('mail-follow-up-row').filter({ hasText: 'Mobile follow-up check' })).toBeVisible();

  // Zero horizontal overflow on phone.
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBe(0);
});

test('Compose Send split-button arming, reload persistence, Scheduled Send conflict prompt, Undo Send restore, and local Suggested Follow-Up chip', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await connectSendingAccount(context, origin, fakeMail, { undoSendSeconds: 10 });
  await setPreferences(context, origin, {
    calendar_timezone: 'America/New_York',
    calendar_time_format: '24h',
    mail_suggest_follow_up: true,
  });

  await page.goto('/mail');
  await expect(page.getByTestId('mail-list-pane')).toBeVisible();

  // 1. Open Compose: plain "?" question must NOT trigger the suggestion chip,
  //    while an explicit reply ask triggers the quiet chip after ~800ms debounce.
  await page.getByRole('button', { name: 'Compose' }).click();
  const sheet = page.getByTestId('compose-sheet');
  await expect(sheet).toBeVisible();

  await sheet.getByRole('combobox', { name: 'To' }).fill('alex@partner.example');
  await sheet.getByRole('combobox', { name: 'To' }).press('Enter');
  await sheet.getByLabel('Subject').fill('Q4 timeline check');
  const editor = sheet.getByRole('textbox', { name: 'Message' });
  await editor.click();
  await editor.fill('How are you doing this week?');

  // Explicitly type a reply ask and confirm the chip appears, then verify Set + Remove.
  await expect(sheet.getByTestId('compose-follow-up-suggestion')).toHaveCount(0);
  await editor.fill('Please confirm if this schedule works for you.');
  const suggestion = sheet.getByTestId('compose-follow-up-suggestion');
  await expect(suggestion).toBeVisible();
  await expect(suggestion).toContainText(/Follow up .+ if no reply\?/);

  // Clicking Set arms the removable clock pill and hides the suggestion chip.
  await suggestion.getByTestId('compose-follow-up-suggestion-set').click();
  await expect(suggestion).toHaveCount(0);
  await expect(sheet.getByTestId('compose-follow-up-pill')).toBeVisible();

  // Removing the pill clears it; dismissing the suggestion chip hides it for this session.
  await sheet.getByTestId('compose-follow-up-remove').click();
  await expect(sheet.getByTestId('compose-follow-up-pill')).toHaveCount(0);
  await expect(suggestion).toBeVisible();
  await suggestion.getByTestId('compose-follow-up-suggestion-dismiss').click();
  await expect(suggestion).toHaveCount(0);

  // 2. Open Send split-button menu -> verify Follow up presets & 9:00 AM custom default.
  await sheet.getByTestId('compose-schedule-send').click();
  const splitMenu = page.getByRole('menu', { name: 'Schedule send' });
  await expect(splitMenu).toBeVisible();
  await expect(splitMenu.getByTestId('compose-follow-up-preset-2d')).toBeVisible();
  await expect(splitMenu.getByTestId('compose-follow-up-preset-3d')).toBeVisible();
  await expect(splitMenu.getByTestId('compose-follow-up-preset-1w')).toBeVisible();
  await splitMenu.getByTestId('compose-follow-up-custom').click();

  const fuDialog = page.getByTestId('compose-follow-up-dialog');
  await expect(fuDialog).toBeVisible();
  await expect(fuDialog.getByTestId('compose-follow-up-custom-time')).toHaveValue('09:00');
  await fuDialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(fuDialog).toBeHidden();

  // Arm "2 days" preset, close Compose (saves draft), reload page, and reopen from Drafts.
  await sheet.getByTestId('compose-schedule-send').click();
  await splitMenu.getByTestId('compose-follow-up-preset-2d').click();
  await expect(sheet.getByTestId('compose-follow-up-pill')).toContainText('Follow up in 2 days if no reply');

  await sheet.getByRole('button', { name: 'Close' }).click();
  await expect(sheet).toBeHidden();

  await page.reload();
  await page.getByRole('navigation', { name: 'Unified views' }).getByRole('button', { name: /^Drafts/ }).click();
  await page.getByTestId('mail-drafts-view').getByRole('button', { name: /Q4 timeline check/ }).click();
  await expect(sheet).toBeVisible();
  await expect(sheet.getByTestId('compose-follow-up-pill')).toContainText('Follow up in 2 days if no reply');

  // 3. Undo Send cancels the pending send and restores the armed pill on the reopened draft.
  await sheet.getByRole('button', { name: 'Send', exact: true }).click();
  const toast = page.getByTestId('compose-notice');
  await expect(toast.getByTestId('send-undo')).toBeVisible();
  await toast.getByTestId('send-undo').click();
  await expect(sheet).toBeVisible();
  await expect(sheet.getByTestId('compose-follow-up-pill')).toContainText('Follow up in 2 days if no reply');

  // 4. Fixed follow-up date earlier than Scheduled Send deliver_at prompts for a later date.
  await sheet.getByTestId('compose-schedule-send').click();
  await splitMenu.getByTestId('compose-follow-up-custom').click();
  await expect(fuDialog).toBeVisible();
  // Default is tomorrow 09:00, which is strictly earlier than "Next week".
  await fuDialog.getByTestId('compose-follow-up-submit').click();
  await expect(fuDialog).toBeHidden();
  await expect(sheet.getByTestId('compose-follow-up-pill')).toContainText('09:00');

  await sheet.getByTestId('compose-schedule-send').click();
  await splitMenu.getByRole('menuitem', { name: /^Next week/ }).click();
  await expect(fuDialog).toBeVisible();
  await expect(fuDialog.getByTestId('compose-follow-up-dialog-reason')).toContainText('before the scheduled send time');

  // Accept the updated post-deliver_at follow-up time -> schedules cleanly.
  await fuDialog.getByTestId('compose-follow-up-submit').click();
  await expect(fuDialog).toBeHidden();
  await expect(toast).toContainText('Message scheduled for');

  // Undo Scheduled Send restores the reopened draft with the updated armed pill.
  await toast.getByTestId('send-undo').click();
  await expect(sheet).toBeVisible();
  await expect(sheet.getByTestId('compose-follow-up-pill')).toBeVisible();
});

test('due follow-ups surface in the Mail Notification Bell (dismissing leaves thread in Due) and Settings + Ctrl+K wire both follow-up toggles', async ({
  page,
  context,
  origin,
  dataDir,
  fakeMail,
}) => {
  await connectSendingAccount(context, origin, fakeMail, { undoSendSeconds: 0 });
  await setPreferences(context, origin, {
    calendar_timezone: 'America/New_York',
    calendar_time_format: '24h',
    mail_suggest_follow_up: true,
  });

  // Send a message with a 2-day follow-up armed via Compose so it creates a real mail_follow_ups row.
  await page.goto('/mail');
  await page.getByRole('button', { name: 'Compose' }).click();
  const sheet = page.getByTestId('compose-sheet');
  await expect(sheet).toBeVisible();
  await sheet.getByRole('combobox', { name: 'To' }).fill('samira@studio.example');
  await sheet.getByRole('combobox', { name: 'To' }).press('Enter');
  await sheet.getByLabel('Subject').fill('Bell follow-up alert');
  await sheet.getByRole('textbox', { name: 'Message' }).click();
  await sheet.getByRole('textbox', { name: 'Message' }).fill('Checking in on the revised scope.');
  await sheet.getByTestId('compose-schedule-send').click();
  await page.getByRole('menu', { name: 'Schedule send' }).getByTestId('compose-follow-up-preset-2d').click();
  await expect(sheet.getByTestId('compose-follow-up-pill')).toContainText('2 days');
  await sheet.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(sheet).toBeHidden();

  // Wait for the sent follow-up row to exist, then mark it due in SQLite.
  let followUpID = '';
  await expect
    .poll(async () => {
      const res = await context.request.get(`${origin}/api/v1/mail/follow-ups`);
      if (!res.ok()) return '';
      const list = (await res.json()) as components['schemas']['MailFollowUpListResponse'];
      const match = [...list.due, ...list.waiting].find((item) => item.subject === 'Bell follow-up alert');
      followUpID = match?.id ?? '';
      return followUpID;
    })
    .not.toBe('');

  markFollowUpDueInDB(dataDir, followUpID);
  await page.goto('/drive');

  // 1. Due follow-up appears in the Workspace Header Notification Bell under 'Mail'.
  const bell = page.getByTestId('notification-bell');
  await expect(bell).toHaveAttribute('data-count', '1');
  await bell.click();

  const mailGroup = page.getByTestId('notifications-group-mail');
  await expect(mailGroup).toBeVisible();
  const bellItem = mailGroup.getByTestId(`notification-mail-follow-up-${followUpID}`);
  await expect(bellItem).toBeVisible();
  await expect(bellItem).toContainText('Bell follow-up alert');

  // Clicking the Bell item deep-links to Follow-ups.
  await bellItem.locator('a').click();
  await expect(page).toHaveURL(/\/mail\?.*view=follow_ups/);
  const dueSection = page.getByTestId('mail-follow-ups-due');
  await expect(dueSection.getByTestId('mail-follow-up-row').filter({ hasText: 'Bell follow-up alert' })).toBeVisible();

  // Dismissing the Bell entry clears it from the Bell while leaving the thread in Due.
  await bell.click();
  await expect(bellItem).toBeVisible();
  await bellItem.getByRole('button', { name: 'Dismiss Bell follow-up alert' }).click();
  await expect(bellItem).toHaveCount(0);
  await expect(bell).toHaveAttribute('data-count', '0');
  await expect(dueSection.getByTestId('mail-follow-up-row').filter({ hasText: 'Bell follow-up alert' })).toBeVisible();

  // 2. User Settings -> Mail -> Reading & sending (#mail-suggest-follow-up) controls the Compose chip.
  await page.goto('/settings/mail#mail-suggest-follow-up');
  const suggestSetting = page.getByTestId('mail-suggest-follow-up-setting');
  await expect(suggestSetting).toBeVisible();
  const suggestSwitch = suggestSetting.getByRole('switch', { name: 'Suggest follow-up reminders' });
  await expect(suggestSwitch).toBeChecked();
  await suggestSwitch.click();
  await expect(suggestSwitch).not.toBeChecked();

  // 3. User Settings -> Notifications (#badge-settings copy + #mail-followup-notifications toggle).
  await page.goto('/settings/notifications#mail-followup-notifications');
  await expect(page.getByTestId('badge-settings')).toContainText('Mail Views and Follow-ups');
  const followUpNotifSetting = page.getByTestId('mail-followup-notifications-setting');
  await expect(followUpNotifSetting).toBeVisible();
  await expect(followUpNotifSetting.getByRole('switch', { name: 'Follow-up reminders' })).toBeVisible();

  // 4. Ctrl+K finds both new Settings anchors.
  const searchBox = page.getByRole('combobox', { name: /search/i });
  await searchBox.click();
  await searchBox.fill('Suggest follow-up');
  await expect(page.getByRole('option', { name: /Suggest follow-up reminders/i }).first()).toBeVisible();
  await searchBox.fill('Follow-up reminders');
  await expect(page.getByRole('option', { name: /Follow-up reminders/i }).first()).toBeVisible();
});
