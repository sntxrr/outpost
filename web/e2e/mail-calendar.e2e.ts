import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  addRecipient,
  admin,
  connectLocalBridgeMailAccount,
  connectSendingAccount,
  expect,
  hoursAgo,
  newTestContext,
  pickDate,
  pickTime,
  post,
  setPreferences,
  test,
} from './instance';

test.use({ preSeedAdmin: true });

function wallClockInZone(instant: Date, timeZone: string): string {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    calendar: 'iso8601',
    numberingSystem: 'latn',
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const parts = Object.fromEntries(formatter.formatToParts(instant).map(({ type, value }) => [type, value]));
  return `${parts.year!.padStart(4, '0')}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}`;
}

function addOneDay(day: string): string {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  const date = new Date(Date.UTC(y, m - 1, d + 1));
  return date.toISOString().slice(0, 10);
}

function expectedNextWholeHour(instant: Date, timeZone: string): { start: string; end: string } {
  const wall = wallClockInZone(instant, timeZone);
  const minutes = Number(wall.slice(14, 16));
  const seconds = Number(wall.slice(17, 19));
  const msToNextHour = (60 - minutes) * 60_000 - seconds * 1_000 - instant.getUTCMilliseconds();
  let startMs = instant.getTime() + (msToNextHour > 0 ? msToNextHour : 3_600_000);
  let startWall = wallClockInZone(new Date(startMs), timeZone);
  const startMinutes = Number(startWall.slice(14, 16));
  if (startMinutes !== 0) {
    startMs += (60 - startMinutes) * 60_000;
    startWall = wallClockInZone(new Date(startMs), timeZone);
  }
  const endWall = wallClockInZone(new Date(startMs + 3_600_000), timeZone);
  return {
    start: startWall.slice(0, 16),
    end: endWall.slice(0, 16),
  };
}

test('adds an email to Calendar with a private Linked Email (not in Description/VEVENT), navigates back to Mail, and hides for drafts', async ({
  page,
  context,
  origin,
  dataDir,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  const workCalendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Work' });
  await setPreferences(context, origin, {
    calendar_default_id: workCalendar.id,
    calendar_timezone: 'America/New_York',
    mail_mark_read_delay: 'manual',
    mail_conversation_grouping: true,
  });

  await fakeMail.deliverMessage({
    from: 'Alice Mercer <alice@grove.example>',
    to: [fakeMail.username],
    subject: '  Quarterly design review  ',
    body: 'CONFIDENTIAL-ALICE-BODY-42 https://internal.example/secret',
    flags: ['\\Seen'],
    headers: { 'Message-ID': '<review-root@grove.example>' },
    date: hoursAgo(3),
  });
  await fakeMail.deliverMessage({
    from: 'Bob Sato <bob@grove.example>',
    to: [fakeMail.username],
    subject: 'Re: Quarterly design review',
    body: 'CONFIDENTIAL-BOB-BODY-99 should never appear in calendar',
    headers: {
      'Message-ID': '<review-reply@grove.example>',
      'In-Reply-To': '<review-root@grove.example>',
      References: '<review-root@grove.example>',
    },
    date: hoursAgo(2),
  });
  await fakeMail.deliverMessage({
    from: 'dana@grove.example',
    to: [fakeMail.username],
    subject: '',
    body: 'SECRET-EMPTY-SUBJECT-BODY',
    headers: { 'Message-ID': '<no-subject@grove.example>' },
    date: hoursAgo(1),
  });
  await fakeMail.deliverMessage({
    mailbox: 'Drafts',
    from: fakeMail.username,
    to: ['Alice Mercer <alice@grove.example>'],
    subject: 'Re: Quarterly design review',
    body: 'Remote draft reply text',
    flags: ['\\Draft', '\\Seen'],
    headers: {
      'Message-ID': '<review-draft@grove.example>',
      'In-Reply-To': '<review-root@grove.example>',
      References: '<review-root@grove.example>',
    },
    date: hoursAgo(0.5),
  });
  await fakeMail.deliverMessage({
    from: 'Rowan Park <rowan@grove.example>',
    to: [fakeMail.username],
    subject: 'Unfinished draft note',
    body: 'Draft body text',
    flags: ['\\Draft'],
    headers: { 'Message-ID': '<draft-msg@grove.example>' },
    date: hoursAgo(4),
  });

  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  const readingPane = page.getByTestId('mail-reading-pane');

  // 1. Open the conversation and click desktop toolbar "Add to calendar".
  await listPane.locator('.mail-message-row', { hasText: 'Quarterly design review' }).click();
  await expect(readingPane.getByRole('heading', { name: 'Quarterly design review' })).toBeVisible();

  const beforeClick = new Date();
  const toolbarAddToCalendar = readingPane.getByTestId('mail-add-to-calendar');
  await expect(toolbarAddToCalendar).toBeVisible();
  await toolbarAddToCalendar.click();

  await expect(page).toHaveURL(/\/calendar/);
  const dialog = page.getByRole('dialog', { name: 'Event options' });
  await expect(dialog).toBeVisible();
  const afterOpen = new Date();

  await expect(dialog.getByLabel('Event title')).toHaveValue('Re: Quarterly design review');
  await expect(dialog.getByLabel('Calendar')).toHaveValue(workCalendar.id);
  await expect(dialog.getByLabel('Event time zone')).toHaveAttribute('aria-description', 'America/New_York');

  const descValue = await dialog.getByLabel('Description').inputValue();
  expect(descValue).toBe('');
  expect(descValue).not.toContain('Bob Sato');
  expect(descValue).not.toContain('CONFIDENTIAL');
  expect(descValue).not.toContain('/mail');
  expect(descValue).not.toContain('http');

  const formLinkedEmail = dialog.getByTestId('calendar-form-linked-email');
  await expect(formLinkedEmail).toBeVisible();
  await expect(formLinkedEmail).toContainText('Re: Quarterly design review');
  await expect(formLinkedEmail).toContainText('Bob Sato');

  const startDate = await dialog.getByTestId('calendar-event-start-date').getAttribute('data-value');
  const startTime = await dialog.getByTestId('calendar-event-start-time').getAttribute('data-value');
  const endDate = await dialog.getByTestId('calendar-event-end-date').getAttribute('data-value');
  const endTime = await dialog.getByTestId('calendar-event-end-time').getAttribute('data-value');
  const startValue = `${startDate}T${startTime}`;
  const endValue = `${endDate}T${endTime}`;
  const validRanges = [
    expectedNextWholeHour(beforeClick, 'America/New_York'),
    expectedNextWholeHour(afterOpen, 'America/New_York'),
  ];
  expect(validRanges).toContainEqual({ start: startValue.slice(0, 16), end: endValue.slice(0, 16) });

  // Attendees start empty so saving never sends accidental invitations.
  await expect(dialog.getByRole('combobox', { name: 'Add attendee' })).toHaveValue('');

  // Save directly: no invitation prompt appears, Description stays empty, and Linked Email is saved privately.
  await dialog.getByRole('button', { name: 'Save event', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Email the attendees?' })).toHaveCount(0);
  await expect(dialog).toHaveCount(0);

  const rangeStartDay = startValue.slice(0, 10);
  const rangeEndDay = addOneDay(endValue.slice(0, 10));
  const occRes = await context.request.get(
    `${origin}/api/v1/calendar/occurrences?start=${rangeStartDay}&end=${rangeEndDay}&timezone=America/New_York`,
  );
  await expect(occRes).toBeOK();
  const occBody = (await occRes.json()) as { items: { id: string; summary: string; calendar_id: string }[] };
  const created = occBody.items.find((item) => item.summary === 'Re: Quarterly design review');
  expect(created).toBeDefined();
  expect(created!.calendar_id).toBe(workCalendar.id);

  const detailRes = await context.request.get(`${origin}/api/v1/calendar/events/${created!.id}`);
  await expect(detailRes).toBeOK();
  const detail = (await detailRes.json()) as {
    summary: string;
    description?: string;
    attendees?: string[] | null;
    timezone?: string;
    icalendar: string;
    linked_email?: {
      message_id: string;
      status: string;
      subject: string;
      sender?: string;
    };
  };
  expect(detail.summary).toBe('Re: Quarterly design review');
  expect(detail.description ?? '').toBe('');
  expect(detail.attendees ?? []).toEqual([]);
  expect(detail.timezone).toBe('America/New_York');
  expect(detail.linked_email?.status).toBe('live');
  expect(detail.linked_email?.subject).toBe('Re: Quarterly design review');
  expect(detail.linked_email?.sender).toBe('Bob Sato');
  const linkedMessageID = detail.linked_email!.message_id;

  // Exported VEVENT and stored iCalendar must have zero trace of the private Linked Email.
  const exportRes = await context.request.get(`${origin}/api/v1/calendar/events/${created!.id}/export`);
  await expect(exportRes).toBeOK();
  const exportedICal = await exportRes.text();
  for (const raw of [detail.icalendar, exportedICal]) {
    expect(raw).not.toContain(linkedMessageID);
    expect(raw).not.toContain('review-reply@grove.example');
    expect(raw).not.toContain('bob@grove.example');
    expect(raw).not.toContain('Bob Sato');
  }

  // Opening the saved event popover shows the clickable Linked Email chip and opens it directly in /mail.
  await page.goto(`/calendar?event=${encodeURIComponent(created!.id)}`);
  const popover = page.getByTestId('calendar-event-popover');
  await expect(popover).toBeVisible();
  const popoverLinkedEmail = popover.getByTestId('calendar-event-linked-email');
  await expect(popoverLinkedEmail).toBeVisible();
  const emailLink = popoverLinkedEmail.getByRole('link', { name: /Re: Quarterly design review/ });
  await expect(emailLink).toBeVisible();
  await expect(emailLink).toHaveAttribute('href', new RegExp(`/mail\\?.*message=${linkedMessageID}`));
  await emailLink.click();
  await expect(page).toHaveURL(/\/mail/);
  await expect(readingPane.getByText('CONFIDENTIAL-BOB-BODY-99')).toBeVisible();

  // Moving the linked email to Trash surfaces "In Trash" on the Calendar event chip; deleting it shows "Deleted".
  const dbConn = new DatabaseSync(join(dataDir, 'outpost.db'));
  try {
    dbConn.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE');
    const trashFolder = dbConn
      .prepare(`SELECT id FROM mail_folders WHERE role = 'trash' LIMIT 1`)
      .get() as { id?: string } | undefined;
    expect(trashFolder?.id).toBeTruthy();
    dbConn.prepare(`UPDATE mail_messages SET folder_id = ? WHERE id = ?`).run(trashFolder!.id!, linkedMessageID);
    dbConn.exec('COMMIT');
  } finally {
    dbConn.close();
  }

  await page.goto(`/calendar?event=${encodeURIComponent(created!.id)}`);
  await expect(popover).toBeVisible();
  await expect(popover.getByTestId('calendar-event-linked-email')).toContainText('In Trash');

  const dbConn2 = new DatabaseSync(join(dataDir, 'outpost.db'));
  try {
    dbConn2.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE');
    dbConn2.prepare(`DELETE FROM mail_messages WHERE id = ?`).run(linkedMessageID);
    dbConn2.exec('COMMIT');
  } finally {
    dbConn2.close();
  }

  await page.goto(`/calendar?event=${encodeURIComponent(created!.id)}`);
  await expect(popover).toBeVisible();
  await expect(popover.getByTestId('calendar-event-linked-email')).toContainText('Deleted');
  await expect(popover.getByTestId('calendar-event-linked-email').getByRole('link')).toHaveCount(0);

  // Removing the Linked Email chip in the editor clears the link cleanly on Save.
  await popover.getByRole('button', { name: 'Edit event', exact: true }).click();
  await popover.getByRole('button', { name: 'More options', exact: true }).click();
  const editDialog = page.getByRole('dialog', { name: 'Edit event' });
  await expect(editDialog).toBeVisible();
  await expect(editDialog.getByTestId('calendar-form-linked-email')).toBeVisible();
  await editDialog.getByRole('button', { name: 'Remove linked email', exact: true }).click();
  await expect(editDialog.getByTestId('calendar-form-linked-email')).toHaveCount(0);
  await editDialog.getByRole('button', { name: 'Save event', exact: true }).click();
  await expect(editDialog).toHaveCount(0);

  const afterClearRes = await context.request.get(`${origin}/api/v1/calendar/events/${created!.id}`);
  await expect(afterClearRes).toBeOK();
  const afterClear = (await afterClearRes.json()) as { linked_email?: unknown };
  expect(afterClear.linked_email).toBeUndefined();

  // 2. Per-message header action inside ConversationMessageBody for an older message in the thread.
  await page.goto('/mail');
  await listPane.locator('.mail-message-row', { hasText: 'Quarterly design review' }).click();
  const aliceCard = readingPane.locator('.mail-conversation-message', { hasText: 'Alice Mercer' });
  await expect(aliceCard).toBeVisible();
  const perMessageAddToCalendar = aliceCard.getByRole('button', { name: 'Add to calendar', exact: true });
  await expect(perMessageAddToCalendar).toBeVisible();
  await perMessageAddToCalendar.click();

  await expect(page).toHaveURL(/\/calendar/);
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel('Event title')).toHaveValue('Quarterly design review');
  await expect(dialog.getByLabel('Description')).toHaveValue('');
  await expect(dialog.getByTestId('calendar-form-linked-email')).toContainText('Alice Mercer');
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(dialog).toHaveCount(0);

  // 3. Blank subject falls back to "(No subject)".
  await page.goto('/mail');
  await listPane.locator('.mail-message-row', { hasText: '(No subject)' }).click();
  await expect(readingPane.getByTestId('mail-add-to-calendar')).toBeVisible();
  await readingPane.getByTestId('mail-add-to-calendar').click();
  await expect(page).toHaveURL(/\/calendar/);
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel('Event title')).toHaveValue('(No subject)');
  await expect(dialog.getByLabel('Description')).toHaveValue('');
  await expect(dialog.getByTestId('calendar-form-linked-email')).toContainText('dana@grove.example');
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(dialog).toHaveCount(0);

  // 4. Hidden for draft cards in grouped conversations and for draft messages in ungrouped single-message reading mode.
  await page.goto('/mail');
  await listPane.locator('.mail-message-row', { hasText: 'Quarterly design review' }).click();
  const threadDraftCard = readingPane.getByTestId('mail-thread-draft-card');
  await expect(threadDraftCard).toBeVisible();
  await expect(threadDraftCard).toContainText('Remote draft reply text');
  await expect(threadDraftCard.getByRole('button', { name: 'Add to calendar', exact: true })).toHaveCount(0);

  // Also hidden for drafts in ungrouped single-message reading mode.
  await setPreferences(context, origin, { mail_conversation_grouping: false });
  await page.goto('/mail');
  await listPane.locator('.mail-message-row', { hasText: 'Unfinished draft note' }).click();
  await expect(readingPane.getByRole('heading', { name: 'Unfinished draft note' })).toBeVisible();
  await expect(readingPane.getByTestId('mail-add-to-calendar')).toHaveCount(0);
  await expect(readingPane.getByRole('button', { name: 'Add to calendar', exact: true })).toHaveCount(0);
});

test('preserves dirty Calendar drafts, works from phone More menu, and reports when zero writable calendars exist', async ({
  browser,
  page,
  context,
  origin,
  dataDir,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, { mail_mark_read_delay: 'manual', mail_conversation_grouping: true });

  await fakeMail.deliverMessage({
    from: 'Cara Lin <cara@grove.example>',
    to: [fakeMail.username],
    subject: 'Project kickoff',
    body: 'PRIVATE-KICKOFF-NOTES-DO-NOT-SYNC',
    headers: { 'Message-ID': '<kickoff@grove.example>' },
    date: hoursAgo(1),
  });
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  await page.setViewportSize({ width: 1440, height: 900 });

  // 1. Existing dirty Calendar draft triggers confirmation instead of silently overwriting.
  await page.goto('/calendar');
  await page.getByTestId('header-new-primary').click();
  const quickDialog = page.getByRole('dialog', { name: 'New event' });
  await expect(quickDialog).toBeVisible();
  await quickDialog.getByLabel('Event title').fill('Unsaved offsite');
  await expect(page.getByTestId('nav-calendar-draft-dot')).toBeVisible();

  await page.getByTestId('nav-mail').click();
  await expect(page).toHaveURL(/\/mail/);
  const listPane = page.getByTestId('mail-list-pane');
  const readingPane = page.getByTestId('mail-reading-pane');
  await listPane.locator('.mail-message-row', { hasText: 'Project kickoff' }).click();
  await readingPane.getByTestId('mail-add-to-calendar').click();

  await expect(page).toHaveURL(/\/calendar/);
  const replaceConfirm = page.getByTestId('discard-calendar-draft');
  await expect(replaceConfirm).toBeVisible();

  // Choosing "Resume draft" keeps the unsaved draft intact.
  await replaceConfirm.getByRole('button', { name: 'Resume draft', exact: true }).click();
  await expect(replaceConfirm).toHaveCount(0);
  await expect(quickDialog).toBeVisible();
  await expect(quickDialog.getByLabel('Event title')).toHaveValue('Unsaved offsite');

  // Repeating and choosing "Discard draft" opens the pre-filled email event cleanly.
  await page.getByTestId('nav-mail').click();
  await listPane.locator('.mail-message-row', { hasText: 'Project kickoff' }).click();
  await readingPane.getByTestId('mail-add-to-calendar').click();

  await expect(page).toHaveURL(/\/calendar/);
  await expect(replaceConfirm).toBeVisible();
  await replaceConfirm.getByRole('button', { name: 'Discard draft', exact: true }).click();
  await expect(replaceConfirm).toHaveCount(0);

  const eventOptions = page.getByRole('dialog', { name: 'Event options' });
  await expect(eventOptions).toBeVisible();
  await expect(eventOptions.getByLabel('Event title')).toHaveValue('Project kickoff');
  await expect(eventOptions.getByLabel('Description')).toHaveValue('');
  await expect(eventOptions.getByTestId('calendar-form-linked-email')).toContainText('Cara Lin');
  await eventOptions.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(eventOptions).toHaveCount(0);

  // 2. Desktop toolbar overflow `⋯` menu exposes "Add to calendar" when space is tight.
  await page.setViewportSize({ width: 780, height: 900 });
  await page.goto('/mail');
  await listPane.locator('.mail-message-row', { hasText: 'Project kickoff' }).click();
  const desktopBar = readingPane.getByTestId('mail-thread-bar');
  await expect(desktopBar).toBeVisible();
  await expect(desktopBar.getByTestId('mail-add-to-calendar')).toHaveCount(0);
  await desktopBar.getByRole('button', { name: 'More actions', exact: true }).click();
  const overflowItem = page.getByRole('menuitem', { name: 'Add to calendar', exact: true });
  await expect(overflowItem).toBeVisible();
  await overflowItem.click();
  await expect(page).toHaveURL(/\/calendar/);
  await expect(eventOptions).toBeVisible();
  await expect(eventOptions.getByLabel('Event title')).toHaveValue('Project kickoff');
  await expect(eventOptions.getByLabel('Description')).toHaveValue('');
  await expect(eventOptions.getByTestId('calendar-form-linked-email')).toContainText('Cara Lin');
  await eventOptions.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(eventOptions).toHaveCount(0);
  await page.setViewportSize({ width: 1440, height: 900 });

  // 3. Phone MailPhoneBar More menu offers "Add to calendar", and pressing Back without editing sends zero POSTs.
  const phoneContext = await newTestContext(browser, {
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    storageState: await context.storageState(),
  });
  const phonePage = await phoneContext.newPage();
  try {
    let phoneCreatePosts = 0;
    phonePage.on('request', (req) => {
      if (req.method() === 'POST' && req.url().endsWith('/api/v1/calendar/events')) {
        phoneCreatePosts += 1;
      }
    });

    const openSeededOnPhone = async () => {
      await phonePage.goto(origin + '/mail');
      await phonePage.getByTestId('mail-list-pane').locator('.mail-message-row', { hasText: 'Project kickoff' }).click();
      const phoneBar = phonePage.getByTestId('mail-thread-bar');
      await expect(phoneBar).toBeVisible();
      await phoneBar.getByRole('button', { name: 'More actions', exact: true }).click();
      const phoneMenuItem = phonePage.getByRole('menuitem', { name: 'Add to calendar', exact: true });
      await expect(phoneMenuItem).toBeVisible();
      await phoneMenuItem.click();

      await expect(phonePage).toHaveURL(/\/calendar/);
      const phoneEventDialog = phonePage.getByRole('dialog', { name: 'Event options' });
      await expect(phoneEventDialog).toBeVisible();
      await expect(phoneEventDialog).toHaveAttribute('data-phone-form', 'page');
      await expect(phoneEventDialog.getByLabel('Event title')).toHaveValue('Project kickoff');
      await expect(phoneEventDialog.getByLabel('Description')).toHaveValue('');
      await expect(phoneEventDialog.getByTestId('calendar-form-linked-email')).toContainText('Cara Lin');
      return phoneEventDialog;
    };

    // Top-bar Back on an untouched Mail-seeded event closes cleanly without creating an event.
    const firstPhoneDialog = await openSeededOnPhone();
    await firstPhoneDialog.getByTestId('calendar-event-back').click();
    await expect(firstPhoneDialog).toHaveCount(0);
    await expect(phonePage).toHaveURL(/\/calendar/);
    expect(phoneCreatePosts).toBe(0);

    // Browser Back on an untouched Mail-seeded event also closes cleanly without creating an event.
    const secondPhoneDialog = await openSeededOnPhone();
    await phonePage.goBack();
    await expect(secondPhoneDialog).toHaveCount(0);
    await expect(phonePage).toHaveURL(/\/calendar/);
    expect(phoneCreatePosts).toBe(0);
  } finally {
    await phoneContext.close();
  }

  // 3. Zero writable calendars shows clear feedback notice without failing on submit.
  const database = new DatabaseSync(join(dataDir, 'outpost.db'));
  try {
    database.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE');
    database.prepare('UPDATE calendars SET read_only = TRUE').run();
    database.exec('COMMIT');
  } finally {
    database.close();
  }

  await page.goto('/mail');
  await listPane.locator('.mail-message-row', { hasText: 'Project kickoff' }).click();
  await readingPane.getByTestId('mail-add-to-calendar').click();
  await expect(page).toHaveURL(/\/calendar/);
  await expect(page.getByTestId('toast').filter({ hasText: 'No writable calendar available' })).toBeVisible();
  await expect(page.getByRole('dialog', { name: 'Event options' })).toHaveCount(0);
});

test('composes a Mail-first meeting invite with autosave across reload, pop-out, validation, Surface styles, SMTP invite.ics, and Calendar Join meeting', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await connectSendingAccount(context, origin, fakeMail);
  const workCalendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Work' });
  await setPreferences(context, origin, {
    calendar_default_id: workCalendar.id,
    calendar_timezone: 'America/New_York',
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/mail');

  // Open Compose and toggle "Add invite" on.
  await page.getByRole('button', { name: 'Compose', exact: true }).click();
  const sheet = page.getByTestId('compose-sheet');
  await expect(sheet).toBeVisible();

  const inviteToggle = sheet.getByTestId('compose-invite-toggle');
  await expect(inviteToggle).toHaveAttribute('aria-pressed', 'false');
  await inviteToggle.click();
  await expect(inviteToggle).toHaveAttribute('aria-pressed', 'true');

  const strip = sheet.getByTestId('compose-invite-strip');
  await expect(strip).toBeVisible();
  // Preselected to calendar_default_id (Work).
  await expect(strip.getByLabel('Calendar', { exact: true })).toHaveValue(workCalendar.id);
  await expect(strip.getByLabel('Time zone', { exact: true })).toHaveAttribute('aria-description', 'America/New_York');

  // Start -> End duration auto-shift (set a 90-minute slot, then shift Start), type-then-Tab validation, and non-zero seconds preservation.
  await expect(strip.locator('input[type="datetime-local"]')).toHaveCount(0);
  await pickDate(strip.getByTestId('compose-invite-start-date'), '2027-02-10');
  await pickTime(strip.getByTestId('compose-invite-start-time'), '10:00');
  await pickDate(strip.getByTestId('compose-invite-end-date'), '2027-02-10');
  // Typing an End time before Start and tabbing away shows the inline ordering error; fixing it and tabbing away clears it.
  const endTimeInput = strip.getByTestId('compose-invite-end-time');
  await endTimeInput.click();
  await endTimeInput.fill('9:00 AM');
  await endTimeInput.press('Tab');
  await expect(strip.getByRole('alert')).toContainText('The end time must be after the start time.');
  await expect(endTimeInput).toHaveAttribute('aria-invalid', 'true');
  await endTimeInput.click();
  await endTimeInput.fill('11:30 AM');
  await endTimeInput.press('Tab');
  await expect(strip.getByRole('alert')).toHaveCount(0);
  await expect(endTimeInput).toHaveAttribute('data-value', '11:30');
  await pickTime(strip.getByTestId('compose-invite-start-time'), '14:00:15');
  await expect(strip.getByTestId('compose-invite-start-time')).toHaveAttribute('data-value', '14:00:15');
  await expect(strip.getByTestId('compose-invite-end-time')).toHaveAttribute('data-value', '15:30:15');
  await pickTime(strip.getByTestId('compose-invite-start-time'), '14:00');
  await expect(strip.getByTestId('compose-invite-end-date')).toHaveAttribute('data-value', '2027-02-10');
  await expect(strip.getByTestId('compose-invite-end-time')).toHaveAttribute('data-value', '15:30');

  // Fill Location, Video meeting link, and Repeat.
  await strip.getByLabel('Location', { exact: true }).fill('Room 4B');
  await strip.getByLabel('Video meeting link', { exact: true }).fill('https://meet.google.com/abc-defg-hij');
  await strip.getByRole('combobox', { name: 'Repeat', exact: true }).selectOption('weekly');

  // Removing filled invite details prompts for confirmation; Keep invite preserves details.
  await inviteToggle.click();
  const removeWarning = sheet.getByTestId('compose-invite-remove-warning');
  await expect(removeWarning).toBeVisible();
  await removeWarning.getByRole('button', { name: 'Keep invite', exact: true }).click();
  await expect(removeWarning).toHaveCount(0);
  await expect(strip.getByLabel('Location', { exact: true })).toHaveValue('Room 4B');

  // Collapse and expand the strip cleanly.
  const collapseBtn = strip.getByTestId('compose-invite-collapse');
  await collapseBtn.click();
  await expect(collapseBtn).toHaveAttribute('aria-expanded', 'false');
  await expect(strip.getByLabel('Location', { exact: true })).toBeHidden();
  await collapseBtn.click();
  await expect(collapseBtn).toHaveAttribute('aria-expanded', 'true');
  await expect(strip.getByLabel('Location', { exact: true })).toBeVisible();

  // Fill recipients (To = required, Cc = optional, Bcc = private), Subject, and Body.
  await sheet.getByRole('button', { name: 'Bcc', exact: true }).click();
  await addRecipient(sheet, 'secret@studio.example', 'Bcc');
  await sheet.getByLabel('Subject', { exact: true }).fill('Design kickoff');
  await sheet.getByTestId('compose-body').click();
  await page.keyboard.type('Agenda: review prototypes.');

  // Validation: Bcc-only cannot send a meeting invite (needs at least one To or Cc).
  await sheet.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(sheet.locator('.compose-status')).toContainText('To or Cc');

  // Add To and Cc recipients, and observe the autosave that persists the final subject + recipients.
  await addRecipient(sheet, 'Samira Chen <samira@studio.example>', 'To');
  await sheet.getByRole('button', { name: 'Cc', exact: true }).click();
  const draftSaved = page.waitForResponse(async (res) => {
    if (!/\/api\/v1\/mail\/drafts(?:\/[^/]+)?$/u.test(new URL(res.url()).pathname)) return false;
    if (res.request().method() !== 'POST' && res.request().method() !== 'PUT') return false;
    if (!res.ok()) return false;
    const body = (await res.json().catch(() => null)) as { subject?: string; cc?: unknown[] } | null;
    return body?.subject === 'Design kickoff' && Array.isArray(body.cc) && body.cc.length === 1;
  });
  await addRecipient(sheet, 'Rowan Park <rowan@studio.example>', 'Cc');

  // Verify clean, visually distinct rendering across all 3 Surface styles in Light and Dark modes.
  const originalAppearance = await page.evaluate(() => ({
    surface: document.documentElement.dataset.surface ?? '',
    mode: document.documentElement.dataset.mode ?? '',
  }));
  const seenStripStyles: Record<string, { marginLeft: number; borderRadius: number; background: string }> = {};
  for (const surface of ['inset', 'hybrid', 'flat'] as const) {
    for (const mode of ['light', 'dark'] as const) {
      await page.evaluate(({ s, m }) => {
        document.documentElement.dataset.surface = s;
        document.documentElement.dataset.mode = m;
      }, { s: surface, m: mode });
      const stripBox = await strip.boundingBox();
      const sheetBox = await sheet.boundingBox();
      expect(stripBox).not.toBeNull();
      expect(sheetBox).not.toBeNull();
      expect(stripBox!.height).toBeGreaterThan(80);
      expect(stripBox!.x + stripBox!.width).toBeLessThanOrEqual(sheetBox!.x + sheetBox!.width + 1);
      seenStripStyles[`${surface}:${mode}`] = await strip.evaluate((el) => {
        const cs = getComputedStyle(el);
        return {
          marginLeft: parseFloat(cs.marginLeft),
          borderRadius: parseFloat(cs.borderTopLeftRadius),
          background: cs.backgroundColor,
        };
      });
    }
  }
  expect(seenStripStyles['inset:light']!.marginLeft).toBeGreaterThan(0);
  expect(seenStripStyles['inset:light']!.borderRadius).toBeGreaterThan(0);
  expect(seenStripStyles['flat:light']!.marginLeft).toBe(0);
  expect(seenStripStyles['flat:light']!.borderRadius).toBe(0);
  expect(seenStripStyles['inset:light']!.background).not.toBe(seenStripStyles['inset:dark']!.background);
  await page.evaluate(({ surface, mode }) => {
    if (surface) document.documentElement.dataset.surface = surface;
    else delete document.documentElement.dataset.surface;
    if (mode) document.documentElement.dataset.mode = mode;
    else delete document.documentElement.dataset.mode;
  }, originalAppearance);

  // Wait for autosave, reload the page, and reopen the draft from Drafts view.
  await draftSaved;
  await expect(sheet.locator('.compose-status')).toHaveText('Saved');
  await page.reload();
  const unifiedNav = page.getByTestId('mail-sidebar').getByRole('navigation', { name: 'Unified views' });
  await unifiedNav.getByRole('button', { name: /^Drafts/u }).click();
  await page.getByTestId('mail-drafts-view').getByRole('button', { name: /Design kickoff/ }).click();

  await expect(sheet).toBeVisible();
  await expect(strip).toBeVisible();
  await expect(strip.getByLabel('Calendar', { exact: true })).toHaveValue(workCalendar.id);
  await expect(strip.getByTestId('compose-invite-start-date')).toHaveAttribute('data-value', '2027-02-10');
  await expect(strip.getByTestId('compose-invite-start-time')).toHaveAttribute('data-value', '14:00');
  await expect(strip.getByTestId('compose-invite-end-date')).toHaveAttribute('data-value', '2027-02-10');
  await expect(strip.getByTestId('compose-invite-end-time')).toHaveAttribute('data-value', '15:30');
  await expect(strip.getByLabel('Location', { exact: true })).toHaveValue('Room 4B');
  await expect(strip.getByLabel('Video meeting link', { exact: true })).toHaveValue('https://meet.google.com/abc-defg-hij');
  await expect(strip.getByRole('combobox', { name: 'Repeat', exact: true })).toHaveValue('weekly');

  // Pop out the draft and verify the invite strip restores in the popped-out window too, then send from there.
  const popupPromise = context.waitForEvent('page');
  await sheet.getByRole('button', { name: 'Pop out', exact: true }).click();
  const popup = await popupPromise;
  await expect(sheet).toHaveCount(0);
  await expect(popup).toHaveURL(/\/compose\/drf_/u);
  const popupSheet = popup.getByTestId('compose-sheet');
  const popupStrip = popupSheet.getByTestId('compose-invite-strip');
  await expect(popupStrip).toBeVisible();
  await expect(popupStrip.getByLabel('Location', { exact: true })).toHaveValue('Room 4B');
  await expect(popupStrip.getByLabel('Video meeting link', { exact: true })).toHaveValue('https://meet.google.com/abc-defg-hij');

  await popupSheet.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByTestId('compose-notice')).toContainText('Message sent and added to your Calendar');

  // Verify SMTP payload: text/calendar + invite.ics, To=REQ-PARTICIPANT, Cc=OPT-PARTICIPANT, Bcc private.
  await expect.poll(async () => (await fakeMail.smtpMessages()).length).toBe(1);
  const [sent] = await fakeMail.smtpMessages();
  expect(sent!.to.sort()).toEqual(['rowan@studio.example', 'samira@studio.example', 'secret@studio.example']);
  expect(sent!.data).toContain('text/calendar');
  expect(sent!.data).toContain('invite.ics');
  expect(sent!.data).toContain('REQ-PARTICIPANT');
  expect(sent!.data).toContain('samira@studio.example');
  expect(sent!.data).toContain('OPT-PARTICIPANT');
  expect(sent!.data).toContain('rowan@studio.example');
  expect(sent!.data).not.toContain('secret@studio.example');

  // Verify local Calendar event was created on Work calendar with Join meeting button.
  const occRes = await context.request.get(
    `${origin}/api/v1/calendar/occurrences?start=2027-02-09&end=2027-02-12&timezone=America/New_York`,
  );
  await expect(occRes).toBeOK();
  const occBody = (await occRes.json()) as { items: { id: string; summary: string; calendar_id: string }[] };
  const created = occBody.items.find((item) => item.summary === 'Design kickoff');
  expect(created).toBeDefined();
  expect(created!.calendar_id).toBe(workCalendar.id);

  await page.goto(`/calendar?event=${encodeURIComponent(created!.id)}`);
  const popover = page.getByTestId('calendar-event-popover');
  await expect(popover).toBeVisible();
  const joinLink = popover.getByRole('link', { name: /Join meeting/i });
  await expect(joinLink).toBeVisible();
  await expect(joinLink).toHaveAttribute('href', 'https://meet.google.com/abc-defg-hij');
});

test('shows inline notice when no local writable calendar exists and surfaces skipped-event notice in SendToast', async ({
  page,
  context,
  origin,
  dataDir,
  fakeMail,
}) => {
  await connectSendingAccount(context, origin, fakeMail, { undoSendSeconds: 30 });
  await setPreferences(context, origin, { calendar_timezone: 'America/New_York' });

  await page.goto('/mail');
  await page.getByRole('button', { name: 'Compose', exact: true }).click();
  const sheet = page.getByTestId('compose-sheet');
  await sheet.getByTestId('compose-invite-toggle').click();
  const strip = sheet.getByTestId('compose-invite-strip');
  await expect(strip).toBeVisible();
  await addRecipient(sheet, 'samira@studio.example', 'To');
  await sheet.getByLabel('Subject', { exact: true }).fill('Orphaned calendar invite');
  await pickDate(strip.getByTestId('compose-invite-start-date'), '2027-03-01');
  await pickTime(strip.getByTestId('compose-invite-start-time'), '10:00');
  await pickDate(strip.getByTestId('compose-invite-end-date'), '2027-03-01');
  await pickTime(strip.getByTestId('compose-invite-end-time'), '11:00');

  // Queue the send (held in Undo Send window).
  await sheet.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(sheet).toHaveCount(0);
  const notice = page.getByTestId('compose-notice');
  await expect(notice.getByTestId('send-now')).toBeVisible();

  // Make every local calendar read-only before delivery executes, then click Send now.
  const db = new DatabaseSync(join(dataDir, 'outpost.db'));
  try {
    db.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE');
    db.prepare('UPDATE calendars SET read_only = TRUE').run();
    db.exec('COMMIT');
  } finally {
    db.close();
  }

  await notice.getByTestId('send-now').click();
  await expect(notice).toContainText('no calendar event was saved');
  await expect(notice.locator('[data-calendar-event-state="skipped"]')).toBeVisible();
  await expect.poll(async () => (await fakeMail.smtpMessages()).length).toBe(1);

  // Opening Compose -> Add invite now also displays the inline no-local-writable-calendar notice.
  await page.reload();
  await page.getByRole('button', { name: 'Compose', exact: true }).click();
  await sheet.getByTestId('compose-invite-toggle').click();
  await expect(sheet.getByTestId('compose-invite-no-calendar')).toBeVisible();
});

test('preserves calendar_invite across inline-to-docked and docked-to-inline reply transitions', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await fakeMail.deliverMessage({
    from: 'Samira Chen <samira@studio.example>',
    to: [fakeMail.username],
    subject: 'Architecture sync',
    body: 'Can we find a time next week?',
    headers: { 'Message-ID': '<arch-sync@studio.example>' },
    date: hoursAgo(1),
  });
  await connectSendingAccount(context, origin, fakeMail);
  await setPreferences(context, origin, { calendar_timezone: 'America/New_York' });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/mail');

  const listPane = page.getByTestId('mail-list-pane');
  await listPane.locator('.mail-message-row', { hasText: 'Architecture sync' }).click();
  await expect(page.getByTestId('mail-reading-pane').getByRole('heading', { name: 'Architecture sync' })).toBeVisible();

  await page.keyboard.press('r');
  const sheet = page.getByTestId('compose-sheet');
  await expect(sheet).toBeVisible();
  await expect(sheet).toHaveAttribute('data-view', 'inline');

  await sheet.getByTestId('compose-invite-toggle').click();
  const strip = sheet.getByTestId('compose-invite-strip');
  await expect(strip).toBeVisible();
  await strip.getByLabel('Location', { exact: true }).fill('Atrium');
  await strip.getByLabel('Video meeting link', { exact: true }).fill('https://meet.google.com/inl-dock-ed1');

  // Leave the conversation (inline -> docked) and verify invite details survive.
  await page.getByTestId('nav-calendar').click();
  await expect(page).toHaveURL(/\/calendar/);
  await expect(sheet).toHaveAttribute('data-view', 'docked');
  await expect(strip.getByLabel('Location', { exact: true })).toHaveValue('Atrium');
  await expect(strip.getByLabel('Video meeting link', { exact: true })).toHaveValue('https://meet.google.com/inl-dock-ed1');

  // Return to the conversation (docked -> inline) and verify invite details survive.
  await page.getByTestId('nav-mail').click();
  await expect(page).toHaveURL(/\/mail/);
  await listPane.locator('.mail-message-row', { hasText: 'Architecture sync' }).click();
  await expect(sheet).toHaveAttribute('data-view', 'inline');
  await expect(strip.getByLabel('Location', { exact: true })).toHaveValue('Atrium');
  await expect(strip.getByLabel('Video meeting link', { exact: true })).toHaveValue('https://meet.google.com/inl-dock-ed1');

  await sheet.getByRole('button', { name: 'Discard draft', exact: true }).click();
  await expect(sheet).toHaveCount(0);
});

test('infers date/time, conferencing and fallback links, and labeled location on Add to calendar while keeping description empty', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, {
    calendar_timezone: 'America/Los_Angeles',
    mail_mark_read_delay: 'manual',
    mail_conversation_grouping: false,
  });

  await fakeMail.deliverMessage({
    from: 'Priya Nair <priya@grove.example>',
    to: [fakeMail.username],
    subject: 'Architecture sync',
    body: [
      'CONFIDENTIAL-SYNC-NOTES-NEVER-IN-DESCRIPTION',
      'Let us meet on December 15, 2026 from 10:00am - 11:30am EST.',
      'Location: Building 2, Room 305',
      'Agenda: https://docs.example.com/q4-architecture',
      'Join Zoom: https://us02web.zoom.us/j/81234567890',
    ].join('\n'),
    headers: { 'Message-ID': '<arch-sync@grove.example>' },
    date: hoursAgo(3),
  });

  await fakeMail.deliverMessage({
    from: 'Marco Diaz <marco@grove.example>',
    to: [fakeMail.username],
    subject: 'Summit keynote',
    body: [
      'PRIVATE-KEYNOTE-MEMO',
      'Save the date: 2026-12-20',
      'Location: https://events.example.com/2026-summit',
      'More info: https://events.example.com/2026-summit',
      '-- ',
      'Unsubscribe: https://events.example.com/unsubscribe',
    ].join('\n'),
    headers: { 'Message-ID': '<summit-keynote@grove.example>' },
    date: hoursAgo(2),
  });

  await fakeMail.deliverMessage({
    from: 'Tess Cho <tess@grove.example>',
    to: [fakeMail.username],
    subject: 'Catch up soon',
    body: 'SECRET-PLAIN-NOTE Let us catch up sometime!',
    headers: { 'Message-ID': '<catch-up@grove.example>' },
    date: hoursAgo(1),
  });

  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  const readingPane = page.getByTestId('mail-reading-pane');

  // 1. Timed range with timezone conversion, conferencing link priority, and labeled location.
  await listPane.locator('.mail-message-row', { hasText: 'Architecture sync' }).click();
  await expect(readingPane.getByRole('heading', { name: 'Architecture sync' })).toBeVisible();
  await readingPane.getByTestId('mail-add-to-calendar').click();

  await expect(page).toHaveURL(/\/calendar/);
  const dialog = page.getByRole('dialog', { name: 'Event options' });
  await expect(dialog).toBeVisible();

  const hint = dialog.getByTestId('calendar-inferred-hint');
  await expect(hint).toBeVisible();
  await expect(hint).toContainText('Suggested from email');

  await expect(dialog.getByLabel('Event title')).toHaveValue('Architecture sync');
  await expect(dialog.getByLabel('All day')).not.toBeChecked();
  await expect(dialog.getByTestId('calendar-event-start-date')).toHaveAttribute('data-value', '2026-12-15');
  await expect(dialog.getByTestId('calendar-event-start-time')).toHaveAttribute('data-value', '07:00');
  await expect(dialog.getByTestId('calendar-event-end-date')).toHaveAttribute('data-value', '2026-12-15');
  await expect(dialog.getByTestId('calendar-event-end-time')).toHaveAttribute('data-value', '08:30');
  await expect(dialog.getByLabel('Event time zone')).toHaveAttribute('aria-description', 'America/Los_Angeles');
  await expect(dialog.getByLabel('URL', { exact: true })).toHaveValue('https://us02web.zoom.us/j/81234567890');
  await expect(dialog.getByLabel('Location')).toHaveValue('Building 2, Room 305');
  await expect(dialog.getByLabel('Description')).toHaveValue('');
  await expect(dialog.getByRole('combobox', { name: 'Add attendee' })).toHaveValue('');

  // Verify the hint renders visibly with distinct themed foreground/background colors
  // across all 3 Surface styles in both light and dark modes.
  const hintColorsByMode: Record<'light' | 'dark', Set<string>> = { light: new Set(), dark: new Set() };
  for (const mode of ['light', 'dark'] as const) {
    for (const surface of ['inset', 'hybrid', 'flat'] as const) {
      await page.evaluate(
        ([m, s]) => {
          document.documentElement.dataset.mode = m;
          document.documentElement.dataset.surface = s;
        },
        [mode, surface] as const,
      );
      await expect(hint).toBeVisible();
      const box = await hint.boundingBox();
      expect(box && box.width > 50 && box.height > 10 && box.height < 40).toBeTruthy();
      const colors = await hint.evaluate((el) => {
        const dialogEl = el.closest('dialog');
        return {
          text: getComputedStyle(el).color,
          bg: dialogEl ? getComputedStyle(dialogEl).backgroundColor : '',
        };
      });
      expect(colors.text).toBeTruthy();
      expect(colors.bg).toBeTruthy();
      expect(colors.text).not.toBe(colors.bg);
      hintColorsByMode[mode].add(colors.text);
    }
  }
  expect([...hintColorsByMode.light]).not.toEqual([...hintColorsByMode.dark]);

  // Save and confirm persisted Calendar event fields and empty description/attendees.
  await dialog.getByRole('button', { name: 'Save event', exact: true }).click();
  await expect(dialog).toHaveCount(0);

  const occRes = await context.request.get(
    `${origin}/api/v1/calendar/occurrences?start=2026-12-15&end=2026-12-16&timezone=America/Los_Angeles`,
  );
  await expect(occRes).toBeOK();
  const occBody = (await occRes.json()) as { items: { id: string; summary: string }[] };
  const created = occBody.items.find((item) => item.summary === 'Architecture sync');
  expect(created).toBeDefined();

  const detailRes = await context.request.get(`${origin}/api/v1/calendar/events/${created!.id}`);
  await expect(detailRes).toBeOK();
  const detail = (await detailRes.json()) as {
    summary: string;
    wall_start: string;
    wall_end?: string;
    timezone?: string;
    url?: string;
    location?: string;
    description?: string;
    attendees?: string[] | null;
    linked_email?: { subject: string; status: string };
  };
  expect(detail.summary).toBe('Architecture sync');
  expect(detail.wall_start).toBe('2026-12-15T07:00:00');
  expect(detail.wall_end).toBe('2026-12-15T08:30:00');
  expect(detail.timezone).toBe('America/Los_Angeles');
  expect(detail.url).toBe('https://us02web.zoom.us/j/81234567890');
  expect(detail.location).toBe('Building 2, Room 305');
  expect(detail.description ?? '').toBe('');
  expect(detail.attendees ?? []).toEqual([]);
  expect(detail.linked_email?.status).toBe('live');

  // 2. Date-only all-day inference + fallback clean body link + Location repeating URL skipped.
  await page.goto('/mail');
  await listPane.locator('.mail-message-row', { hasText: 'Summit keynote' }).click();
  await expect(readingPane.getByRole('heading', { name: 'Summit keynote' })).toBeVisible();
  await readingPane.getByTestId('mail-add-to-calendar').click();

  await expect(page).toHaveURL(/\/calendar/);
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId('calendar-inferred-hint')).toBeVisible();
  await expect(dialog.getByLabel('All day')).toBeChecked();
  await expect(dialog.getByTestId('calendar-event-start-date')).toHaveAttribute('data-value', '2026-12-20');
  await expect(dialog.getByTestId('calendar-event-end-date')).toHaveAttribute('data-value', '2026-12-20');
  await expect(dialog.getByLabel('URL', { exact: true })).toHaveValue('https://events.example.com/2026-summit');
  await expect(dialog.getByLabel('Location')).toHaveValue('');
  await expect(dialog.getByLabel('Description')).toHaveValue('');
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(dialog).toHaveCount(0);

  // 3. Plain email without inferable fields falls back to next whole hour and hides hint.
  await page.goto('/mail');
  await listPane.locator('.mail-message-row', { hasText: 'Catch up soon' }).click();
  await expect(readingPane.getByRole('heading', { name: 'Catch up soon' })).toBeVisible();
  const beforePlain = new Date();
  await readingPane.getByTestId('mail-add-to-calendar').click();

  await expect(page).toHaveURL(/\/calendar/);
  await expect(dialog).toBeVisible();
  const afterPlain = new Date();
  await expect(dialog.getByTestId('calendar-inferred-hint')).toHaveCount(0);
  await expect(dialog.getByLabel('All day')).not.toBeChecked();
  await expect(dialog.getByLabel('URL', { exact: true })).toHaveValue('');
  await expect(dialog.getByLabel('Location')).toHaveValue('');
  await expect(dialog.getByLabel('Description')).toHaveValue('');
  const plainStart = `${await dialog.getByTestId('calendar-event-start-date').getAttribute('data-value')}T${await dialog.getByTestId('calendar-event-start-time').getAttribute('data-value')}`;
  const plainEnd = `${await dialog.getByTestId('calendar-event-end-date').getAttribute('data-value')}T${await dialog.getByTestId('calendar-event-end-time').getAttribute('data-value')}`;
  expect([
    expectedNextWholeHour(beforePlain, 'America/Los_Angeles'),
    expectedNextWholeHour(afterPlain, 'America/Los_Angeles'),
  ]).toContainEqual({ start: plainStart.slice(0, 16), end: plainEnd.slice(0, 16) });
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(dialog).toHaveCount(0);
});
