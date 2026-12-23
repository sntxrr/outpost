import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Page } from '@playwright/test';
import { admin, connectLocalBridgeMailAccount, expect, pickDate, pickTime, post, test, type FakeMailServer } from './instance';

test.use({ preSeedAdmin: true });

// newEvent fills in a timed event with attendees and saves it.
async function newEvent(page: Page, title: string, attendees: string) {
  await page.getByRole('button', { name: 'New event', exact: true }).click();
  const quick = page.getByRole('dialog', { name: 'New event' });
  await quick.getByLabel('Event title').fill(title);
  await quick.getByRole('button', { name: 'More options' }).click();
  const full = page.getByRole('dialog', { name: 'Event options' });
  await pickDate(full.getByTestId('calendar-event-start-date'), '2027-03-15');
  await pickTime(full.getByTestId('calendar-event-start-time'), '10:00');
  await pickDate(full.getByTestId('calendar-event-end-date'), '2027-03-15');
  await pickTime(full.getByTestId('calendar-event-end-time'), '11:00');
  await full.getByRole('combobox', { name: 'Add attendee' }).fill(attendees);
  await full.getByRole('button', { name: 'Save event' }).click();
}

async function calendarMessages(fakeMail: FakeMailServer) {
  return (await fakeMail.smtpMessages()).map(({ from, to, data }) => ({
    from, to: [...to].sort(), method: /method=(REQUEST|CANCEL)/.exec(data)?.[1], subject: /^Subject: (.*)$/m.exec(data)?.[1],
  }));
}

test('emails attendees of a local event only when the User says to', async ({ page, context, origin, fakeMail }) => {
  await post(context, origin, '/auth/setup', admin);
  await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Personal', smtp_host: fakeMail.smtpHost, smtp_port: fakeMail.smtpPort, smtp_security: 'local_bridge',
  });
  await post(context, origin, '/calendars', { name: 'Personal' });
  await page.goto('/calendar?view=week&date=2027-03-15');

  await newEvent(page, 'Trail planning', 'bob@example.test, cy@example.test');
  const ask = page.getByRole('dialog', { name: 'Email the attendees?' });
  await expect(ask.getByText('bob@example.test, cy@example.test')).toBeVisible();
  await expect(ask.getByText(fakeMail.username)).toBeVisible();
  await ask.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(ask).toBeHidden();
  await expect.poll(() => calendarMessages(fakeMail)).toEqual([{
    from: fakeMail.username, to: ['bob@example.test', 'cy@example.test'], method: 'REQUEST', subject: 'Invitation: Trail planning',
  }]);

  // A new place, saved without emailing anyone: the event changes, no mail.
  await page.getByRole('button', { name: 'Trail planning', exact: true }).click();
  await page.getByRole('dialog', { name: 'Trail planning' }).getByRole('button', { name: 'Edit event' }).click();
  const editor = page.getByRole('dialog', { name: 'Edit event' });
  await editor.getByRole('button', { name: 'More options' }).click();
  await editor.getByLabel('Location').fill('Trailhead');
  await editor.getByRole('button', { name: 'Save event' }).click();
  await expect(ask.getByText('Update')).toBeVisible();
  await ask.getByRole('button', { name: "Don't send" }).click();
  await expect(ask).toBeHidden();
  await page.getByRole('button', { name: 'Trail planning', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Trail planning' }).getByText('Trailhead')).toBeVisible();
  await page.keyboard.press('Escape');

  // Removing Cy and deleting the event each email what changed.
  await page.getByRole('button', { name: 'Trail planning', exact: true }).click();
  await page.getByRole('dialog', { name: 'Trail planning' }).getByRole('button', { name: 'Edit event' }).click();
  await editor.getByRole('button', { name: 'More options' }).click();
  await editor.getByRole('list', { name: 'Attendees' }).getByRole('button', { name: 'Remove cy@example.test' }).click();
  await editor.getByRole('button', { name: 'Save event' }).click();
  await ask.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(ask).toBeHidden();
  await expect.poll(async () => (await calendarMessages(fakeMail)).slice(1)).toEqual(expect.arrayContaining([
    { from: fakeMail.username, to: ['bob@example.test'], method: 'REQUEST', subject: 'Updated invitation: Trail planning' },
    { from: fakeMail.username, to: ['cy@example.test'], method: 'CANCEL', subject: 'Canceled: Trail planning' },
  ]));
  expect(await calendarMessages(fakeMail)).toHaveLength(3);
});

test('keeps a Calendar message out of the draft actions when it fails', async ({ page, context, origin, fakeMail }) => {
  await post(context, origin, '/auth/setup', admin);
  await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Personal', smtp_host: fakeMail.smtpHost, smtp_port: fakeMail.smtpPort, smtp_security: 'local_bridge',
  });
  await post(context, origin, '/calendars', { name: 'Personal' });
  await page.goto('/calendar?view=week&date=2027-03-15');
  await newEvent(page, 'Site visit', 'bob@example.test');
  const ask = page.getByRole('dialog', { name: 'Email the attendees?' });
  await expect(ask.getByText(fakeMail.username)).toBeVisible();
  // The provider password changes, so the send is refused.
  await fakeMail.setPassword(fakeMail.username, 'rotated-app-password');
  await ask.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(ask).toBeHidden();

  await page.goto('/mail');
  await page.getByTestId('mail-outbox-nav').click();
  const row = page.getByTestId('mail-outbox-row').filter({ hasText: 'Invitation: Site visit' });
  await expect(row).toHaveAttribute('data-status', 'failed');
  await expect(row.getByRole('button', { name: 'Discard' })).toBeVisible();
  await expect(row.getByRole('button', { name: 'Edit as draft' })).toHaveCount(0);
});

test('saves an event with attendees and says why nobody is emailed without a Mail Account', async ({ page, context, origin, fakeMail }) => {
  await post(context, origin, '/auth/setup', admin);
  await post(context, origin, '/calendars', { name: 'Personal' });
  await page.goto('/calendar?view=week&date=2027-03-15');
  await page.getByRole('button', { name: 'New event', exact: true }).click();
  const quick = page.getByRole('dialog', { name: 'New event' });
  await quick.getByLabel('Event title').fill('Solo hike');
  await quick.getByRole('button', { name: 'More options' }).click();
  const full = page.getByRole('dialog', { name: 'Event options' });
  await full.getByRole('combobox', { name: 'Add attendee' }).fill('bob@example.test');
  await full.getByRole('combobox', { name: 'Add attendee' }).press('Enter');
  await expect(full.getByRole('note')).toHaveText(/won't be emailed/);
  await full.getByRole('button', { name: 'Save event' }).click();
  await expect(full).toBeHidden();
  await expect(page.getByRole('dialog', { name: 'Email the attendees?' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Solo hike', exact: true })).toBeVisible();
  expect(await fakeMail.smtpMessages()).toEqual([]);
});

test('shows Calendar attendee suggestions across keystrokes without stale Enter picks', async ({
  page,
  context,
  origin,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await post(context, origin, '/calendars', { name: 'Personal' });
  const book = await post<{ id: string }>(context, origin, '/address-books', { name: 'Friends' });
  await post(context, origin, `/address-books/${book.id}/contacts`, {
    first_name: 'Daniel',
    last_name: 'Contact',
    details: [{ line: -1, kind: 'EMAIL', label: '', value: 'daniel@corp.example' }],
  });
  await post(context, origin, `/address-books/${book.id}/contacts`, {
    first_name: 'Dana',
    last_name: 'Reed',
    details: [{ line: -1, kind: 'EMAIL', label: '', value: 'dana@corp.example' }],
  });

  const gates = new Map<string, {
    markRequested: () => void;
    requested: Promise<void>;
    release: () => void;
    released: Promise<void>;
    failStatus?: number;
  }>();
  function addGate(query: string, failStatus?: number) {
    let markRequested!: () => void;
    let release!: () => void;
    const requested = new Promise<void>((resolve) => {
      markRequested = resolve;
    });
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const gate = { markRequested, requested, release, released, failStatus };
    gates.set(query, gate);
    return gate;
  }

  const danGate = addGate('dan');
  const dazGate = addGate('daz');
  const typedEmailGate = addGate('newguest@example.test');
  const errorGate = addGate('failquery', 500);

  await page.route('**/api/v1/contacts/search*', async (route) => {
    const q = new URL(route.request().url()).searchParams.get('q') ?? '';
    const gate = gates.get(q);
    if (!gate) {
      await route.continue().catch(() => {});
      return;
    }
    gate.markRequested();
    await gate.released;
    if (gate.failStatus) {
      await route.fulfill({
        status: gate.failStatus,
        contentType: 'application/json',
        body: JSON.stringify({ code: 'internal', message: 'search failed' }),
      }).catch(() => {});
      return;
    }
    await route.continue().catch(() => {});
  });

  try {
    await page.goto('/calendar?view=week&date=2027-03-15');
    await page.getByRole('button', { name: 'New event', exact: true }).click();
    const quick = page.getByRole('dialog', { name: 'New event' });
    await quick.getByLabel('Event title').fill('Lunch sync');
    await quick.getByRole('button', { name: 'More options' }).click();
    const full = page.getByRole('dialog', { name: 'Event options' });
    const input = full.getByRole('combobox', { name: 'Add attendee' });
    const list = full.getByRole('listbox');

    // 1. Matching suggestions stay visible across keystrokes while a newer
    // search is in flight (no dropdown wipe).
    await input.fill('da');
    await expect(list.getByRole('option')).toHaveCount(2);
    await input.fill('dan');
    await danGate.requested;
    await expect(list.getByRole('option')).toHaveCount(2);
    danGate.release();

    // 2. Typing non-matching characters drops stale Contacts while in flight,
    // so Enter never picks a stale Contact from the previous keystroke.
    await input.fill('daz');
    await dazGate.requested;
    await expect(list.getByRole('option')).toHaveCount(0);
    await input.press('Enter');
    await expect(full.getByRole('list', { name: 'Attendees' })).toHaveCount(0);
    dazGate.release();

    // 3. A complete typed email stays selectable ("Add <email>") even while
    // its Contacts search is still in flight.
    await input.fill('newguest@example.test');
    await typedEmailGate.requested;
    await expect(list.getByRole('option', { name: 'Add newguest@example.test' })).toBeVisible();
    await input.press('Enter');
    await expect(full.getByRole('list', { name: 'Attendees' })).toContainText('newguest@example.test');
    await expect(input).toHaveValue('');
    await expect(list.getByRole('option')).toHaveCount(0);
    typedEmailGate.release();

    // 4. Picking a Contact clears input and closes suggestions cleanly,
    // Escape closes only the list, and comma-separated addresses split cleanly.
    await input.fill('dana');
    await expect(list.getByRole('option')).toHaveCount(1);
    await expect(list.getByRole('option').first()).toContainText('dana@corp.example');
    await input.press('Enter');
    await expect(full.getByRole('list', { name: 'Attendees' })).toContainText('dana@corp.example');
    await expect(input).toHaveValue('');
    await expect(list.getByRole('option')).toHaveCount(0);

    await input.fill('daniel');
    await expect(list.getByRole('option')).toHaveCount(1);
    await input.press('Escape');
    await expect(list.getByRole('option')).toHaveCount(0);
    await expect(full).toBeVisible();

    await input.fill('one@example.test, two@example.test;');
    await expect(full.getByRole('list', { name: 'Attendees' })).toContainText('one@example.test');
    await expect(full.getByRole('list', { name: 'Attendees' })).toContainText('two@example.test');
    await expect(input).toHaveValue('');

    // 5. Error alert only shows for the current failing query and clears when
    // the input changes.
    errorGate.release();
    await input.fill('failquery');
    await errorGate.requested;
    await expect(full.getByRole('alert')).toHaveText('Could not search Contacts.');
    await input.fill('');
    await expect(full.getByRole('alert')).toHaveCount(0);
  } finally {
    for (const gate of gates.values()) {
      gate.release();
    }
    await page.unroute('**/api/v1/contacts/search*');
  }
});

test('answers a recurring email invitation for this event only or all events and shows per-occurrence attendee badges', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  const me = fakeMail.username;
  await post(context, origin, '/auth/setup', admin);
  const prefsURL = origin + '/api/v1/me/preferences';
  const curPrefs = await context.request.get(prefsURL);
  await expect(curPrefs).toBeOK();
  await expect(await context.request.patch(prefsURL, {
    headers: { Origin: origin, 'If-Match': curPrefs.headers().etag ?? '*' },
    data: { calendar_timezone: 'UTC' },
  })).toBeOK();

  const account = await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Personal',
    smtp_host: fakeMail.smtpHost,
    smtp_port: fakeMail.smtpPort,
    smtp_security: 'local_bridge',
  });

  const recurringInvite = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Test//EN', 'METHOD:REQUEST',
    'BEGIN:VEVENT',
    'UID:weekly-standup-rsvp@example.com',
    'SEQUENCE:0',
    'DTSTAMP:20270101T120000Z',
    'DTSTART:20270315T100000Z',
    'DTEND:20270315T110000Z',
    'RRULE:FREQ=WEEKLY;COUNT=3',
    'SUMMARY:Weekly standup',
    'ORGANIZER;CN=Ada Organizer:mailto:ada@example.com',
    'ATTENDEE;CN=Ada Organizer;PARTSTAT=ACCEPTED:mailto:ada@example.com',
    'ATTENDEE;CN=Bob Guest;PARTSTAT=TENTATIVE:mailto:bob@example.com',
    'ATTENDEE;CN=Cy Guest;PARTSTAT=NEEDS-ACTION:mailto:cy@example.com',
    `ATTENDEE;CN=Alice;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${me}`,
    'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n');

  const rawMail = [
    'From: Ada Organizer <ada@example.com>',
    `To: ${me}`,
    'Subject: Invitation: Weekly standup',
    'Message-ID: <weekly-standup-1@example.com>',
    'Date: Fri, 01 Jan 2027 12:00:00 +0000',
    'MIME-Version: 1.0',
    'Content-Type: multipart/alternative; boundary="alt"',
    '',
    '--alt',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'Join the weekly standup.',
    '--alt',
    'Content-Type: text/calendar; charset=utf-8; method=REQUEST',
    '',
    recurringInvite,
    '--alt--',
    '',
  ].join('\r\n');

  await fakeMail.deliverMessage({ subject: 'Invitation: Weekly standup', body: '', raw: rawMail });
  await post(context, origin, `/mail/accounts/${account.id}/sync`);
  await expect.poll(async () => {
    const resp = await context.request.get(origin + '/api/v1/mail/messages');
    const body = (await resp.json()) as { items?: { id: string; subject: string }[] };
    return body.items?.find((m) => m.subject === 'Invitation: Weekly standup')?.id ?? '';
  }).not.toBe('');

  const listResp = await context.request.get(origin + '/api/v1/mail/messages');
  const messageID = ((await listResp.json()) as { items: { id: string; subject: string }[] }).items.find(
    (m) => m.subject === 'Invitation: Weekly standup',
  )!.id;
  const calendarsResp = await context.request.get(origin + '/api/v1/calendars');
  const calendarID = ((await calendarsResp.json()) as { items: { id: string }[] }).items[0]!.id;

  // Accept the whole series once from Mail so it is saved in Calendar as an email invitation.
  await post(context, origin, `/mail/messages/${messageID}/invitation/response`, {
    status: 'accepted',
    calendar_id: calendarID,
  });
  await expect.poll(async () => (await fakeMail.smtpMessages()).length).toBe(1);

  const requestedRecurrenceIDs: string[] = [];
  const submittedResponses: unknown[] = [];
  await page.route('**/api/v1/calendar/events/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (req.method() === 'GET' && url.searchParams.has('recurrence_id')) {
      requestedRecurrenceIDs.push(url.searchParams.get('recurrence_id')!);
    }
    await route.continue();
  });
  await page.route('**/api/v1/calendar/events/*/response', async (route) => {
    submittedResponses.push(route.request().postDataJSON());
    await route.continue();
  });

  try {
    await page.goto('/calendar?view=agenda&date=2027-03-15');
    await page.getByRole('button', { name: 'Weekly standup', exact: true }).first().click();

    const details = page.getByRole('dialog', { name: 'Weekly standup' });
    const attendees = details.getByTestId('calendar-attendee-statuses');
    await expect(attendees.getByRole('listitem').filter({ hasText: 'ada@example.com' })).toContainText('Accepted');
    await expect(attendees.getByRole('listitem').filter({ hasText: 'bob@example.com' })).toContainText('Maybe');
    await expect(attendees.getByRole('listitem').filter({ hasText: 'cy@example.com' })).toContainText('Pending');
    await expect(attendees.getByRole('listitem').filter({ hasText: me })).toContainText('Accepted');
    expect(requestedRecurrenceIDs).toContain('2027-03-15T10:00:00Z');

    const answerGroup = details.getByRole('group', { name: 'Your answer' });
    await expect(answerGroup.getByRole('button', { name: 'Accept' })).toHaveAttribute('aria-pressed', 'true');

    // Decline just this occurrence: prompt offers only "This event only" and "All events".
    await answerGroup.getByRole('button', { name: 'Decline' }).click();
    const prompt = page.getByRole('dialog', { name: 'Decline recurring event' });
    await expect(prompt.getByRole('button', { name: 'This event only' })).toBeVisible();
    await expect(prompt.getByRole('button', { name: 'All events' })).toBeVisible();
    await expect(prompt.getByText(/This and following/i)).toHaveCount(0);

    await prompt.getByRole('button', { name: 'This event only' }).click();
    await expect(prompt).toBeHidden();
    await expect(details).toBeVisible();
    await expect(details.getByRole('group', { name: 'Your answer' }).getByRole('button', { name: 'Decline' }))
      .toHaveAttribute('aria-pressed', 'true');
    await expect(details.getByTestId('calendar-attendee-statuses').getByRole('listitem').filter({ hasText: me }))
      .toContainText('Declined');
    await expect(details.getByText('This series changed.')).toHaveCount(0);

    expect(submittedResponses[0]).toEqual({
      status: 'declined',
      scope: 'occurrence',
      recurrence_id: '2027-03-15T10:00:00Z',
    });

    await expect.poll(async () => (await fakeMail.smtpMessages()).length).toBe(2);
    const secondReply = (await fakeMail.smtpMessages())[1]!;
    expect(secondReply.data).toContain('METHOD:REPLY');
    expect(secondReply.data).toContain('RECURRENCE-ID');
    expect(secondReply.data).toMatch(/PARTSTAT=(3D)?DECLINED/);

    // Check occurrence 2 (next week): Alice is still Accepted there.
    await page.goto('/calendar?view=agenda&date=2027-03-22');
    await page.getByRole('button', { name: 'Weekly standup', exact: true }).first().click();
    const occ2 = page.getByRole('dialog', { name: 'Weekly standup' });
    await expect(occ2.getByRole('group', { name: 'Your answer' }).getByRole('button', { name: 'Accept' }))
      .toHaveAttribute('aria-pressed', 'true');
    await expect(occ2.getByTestId('calendar-attendee-statuses').getByRole('listitem').filter({ hasText: me }))
      .toContainText('Accepted');

    // Answer "Maybe" for "All events".
    await occ2.getByRole('group', { name: 'Your answer' }).getByRole('button', { name: 'Maybe' }).click();
    const maybePrompt = page.getByRole('dialog', { name: 'Answer Maybe to recurring event' });
    await maybePrompt.getByRole('button', { name: 'All events' }).click();
    await expect(maybePrompt).toBeHidden();
    await expect(occ2.getByRole('group', { name: 'Your answer' }).getByRole('button', { name: 'Maybe' }))
      .toHaveAttribute('aria-pressed', 'true');
    await expect(occ2.getByTestId('calendar-attendee-statuses').getByRole('listitem').filter({ hasText: me }))
      .toContainText('Maybe');

    expect(submittedResponses[1]).toEqual({
      status: 'tentative',
      scope: 'series',
    });

    // Occurrence 1 now reflects the series-wide Maybe answer as well.
    await page.goto('/calendar?view=agenda&date=2027-03-15');
    await page.getByRole('button', { name: 'Weekly standup', exact: true }).first().click();
    await expect(page.getByRole('dialog', { name: 'Weekly standup' })
      .getByTestId('calendar-attendee-statuses').getByRole('listitem').filter({ hasText: me }))
      .toContainText('Maybe');
  } finally {
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  }
});

test('proposes a new time for a recurring occurrence from Calendar and shows blocked reason without SMTP', async ({
  page,
  context,
  origin,
  fakeMail,
  dataDir,
}) => {
  const me = fakeMail.username;
  await post(context, origin, '/auth/setup', admin);
  const prefsURL = origin + '/api/v1/me/preferences';
  const curPrefs = await context.request.get(prefsURL);
  await expect(curPrefs).toBeOK();
  await expect(await context.request.patch(prefsURL, {
    headers: { Origin: origin, 'If-Match': curPrefs.headers().etag ?? '*' },
    data: { calendar_timezone: 'UTC' },
  })).toBeOK();

  const account = await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Personal',
    smtp_host: fakeMail.smtpHost,
    smtp_port: fakeMail.smtpPort,
    smtp_security: 'local_bridge',
  });

  const recurringInvite = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Test//EN', 'METHOD:REQUEST',
    'BEGIN:VEVENT',
    'UID:weekly-counter-cal@example.com',
    'SEQUENCE:0',
    'DTSTAMP:20270101T120000Z',
    'DTSTART:20270315T100000Z',
    'DTEND:20270315T110000Z',
    'RRULE:FREQ=WEEKLY;COUNT=2',
    'SUMMARY:Design sync',
    'ORGANIZER;CN=Ada Organizer:mailto:ada@example.com',
    'ATTENDEE;CN=Ada Organizer;PARTSTAT=ACCEPTED:mailto:ada@example.com',
    `ATTENDEE;CN=Alice;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${me}`,
    'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n');

  const rawMail = [
    'From: Ada Organizer <ada@example.com>',
    `To: ${me}`,
    'Subject: Invitation: Design sync',
    'Message-ID: <design-sync-1@example.com>',
    'Date: Fri, 01 Jan 2027 12:00:00 +0000',
    'MIME-Version: 1.0',
    'Content-Type: multipart/alternative; boundary="alt"',
    '',
    '--alt',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'Join Design sync.',
    '--alt',
    'Content-Type: text/calendar; charset=utf-8; method=REQUEST',
    '',
    recurringInvite,
    '--alt--',
    '',
  ].join('\r\n');

  await fakeMail.deliverMessage({ subject: 'Invitation: Design sync', body: '', raw: rawMail });
  await post(context, origin, `/mail/accounts/${account.id}/sync`);
  await expect.poll(async () => {
    const resp = await context.request.get(origin + '/api/v1/mail/messages');
    const body = (await resp.json()) as { items?: { id: string; subject: string }[] };
    return body.items?.find((m) => m.subject === 'Invitation: Design sync')?.id ?? '';
  }).not.toBe('');

  const listResp = await context.request.get(origin + '/api/v1/mail/messages');
  const messageID = ((await listResp.json()) as { items: { id: string; subject: string }[] }).items.find(
    (m) => m.subject === 'Invitation: Design sync',
  )!.id;
  const calendarsResp = await context.request.get(origin + '/api/v1/calendars');
  const calendarID = ((await calendarsResp.json()) as { items: { id: string }[] }).items[0]!.id;

  // Save the recurring invitation by accepting the series first.
  await post(context, origin, `/mail/messages/${messageID}/invitation/response`, {
    status: 'accepted',
    calendar_id: calendarID,
  });
  await expect.poll(async () => (await fakeMail.smtpMessages()).length).toBe(1);

  // Open occurrence 1 in Calendar and propose a new time for "This event only".
  await page.goto('/calendar?view=agenda&date=2027-03-15');
  await page.getByRole('button', { name: 'Design sync', exact: true }).first().click();
  const details = page.getByRole('dialog', { name: 'Design sync' });
  const proposeBtn = details.getByRole('button', { name: 'Propose new time', exact: true });
  await expect(proposeBtn).toBeVisible();
  await expect(proposeBtn).not.toHaveAttribute('aria-disabled', 'true');
  await proposeBtn.click();

  const form = details.getByTestId('counter-proposal-form');
  await expect(form).toBeVisible();
  await expect(form.getByRole('radio', { name: 'This event only' })).toBeChecked();
  await expect(form.getByRole('radio', { name: 'Maybe' })).toBeChecked();

  // Start change preserves 1-hour duration automatically.
  await pickDate(form.getByTestId('counter-proposal-start-date'), '2027-03-15');
  await pickTime(form.getByTestId('counter-proposal-start-time'), '14:00');
  await expect(form.getByTestId('counter-proposal-end-date')).toHaveAttribute('data-value', '2027-03-15');
  await expect(form.getByTestId('counter-proposal-end-time')).toHaveAttribute('data-value', '15:00');
  await form.getByLabel('Note (optional)').fill('Afternoon works better for this week.');
  await form.getByRole('button', { name: 'Send proposal', exact: true }).click();

  await expect(form).toHaveCount(0);
  await expect(details.getByTestId('calendar-event-counter-status')).toHaveText('Time proposal sent.');
  await expect(details.getByRole('group', { name: 'Your answer' }).getByRole('button', { name: 'Maybe' }))
    .toHaveAttribute('aria-pressed', 'true');

  await expect.poll(async () => (await fakeMail.smtpMessages()).length).toBe(2);
  const counterMail = (await fakeMail.smtpMessages())[1]!;
  expect(counterMail.to).toEqual(['ada@example.com']);
  expect(counterMail.data).toContain('METHOD:COUNTER');
  expect(counterMail.data).toContain('RECURRENCE-ID');
  expect(counterMail.data).toMatch(/PARTSTAT=(3D)?TENTATIVE/);
  expect(counterMail.data).toContain('Afternoon works better for this week.');

  // Next week's occurrence stays Accepted.
  await page.goto('/calendar?view=agenda&date=2027-03-22');
  await page.getByRole('button', { name: 'Design sync', exact: true }).first().click();
  const occ2 = page.getByRole('dialog', { name: 'Design sync' });
  await expect(occ2.getByRole('group', { name: 'Your answer' }).getByRole('button', { name: 'Accept' }))
    .toHaveAttribute('aria-pressed', 'true');

  // Remove SMTP from the Mail Account: Calendar popover shows disabled Propose new time + inline counter_blocked_reason.
  const database = new DatabaseSync(join(dataDir, 'outpost.db'));
  try {
    database.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE');
    database.prepare("UPDATE mail_accounts SET smtp_host = '' WHERE id = ?").run(account.id);
    database.exec('COMMIT');
  } finally {
    database.close();
  }

  await page.reload();
  await page.getByRole('button', { name: 'Design sync', exact: true }).first().click();
  const blockedDetails = page.getByRole('dialog', { name: 'Design sync' });
  const blockedBtn = blockedDetails.getByRole('button', { name: 'Propose new time', exact: true });
  await expect(blockedBtn).toHaveAttribute('aria-disabled', 'true');
  await expect(blockedDetails.getByTestId('calendar-event-counter-blocked'))
    .toContainText(`Set up sending for ${me} in Mail settings to propose a new time.`);
});

test('treats solo events with self ATTENDEE as Events, promotes/reverts cleanly preserving stored self RSVP, and keeps 1-on-1 received invitations interactive', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  const me = fakeMail.username;
  await post(context, origin, '/auth/setup', admin);
  const prefsURL = origin + '/api/v1/me/preferences';
  const curPrefs = await context.request.get(prefsURL);
  await expect(curPrefs).toBeOK();
  await expect(await context.request.patch(prefsURL, {
    headers: { Origin: origin, 'If-Match': curPrefs.headers().etag ?? '*' },
    data: { calendar_timezone: 'UTC' },
  })).toBeOK();

  const account = await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Personal',
    smtp_host: fakeMail.smtpHost,
    smtp_port: fakeMail.smtpPort,
    smtp_security: 'local_bridge',
  });
  const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' });

  // 1. Seed a solo event whose stored iCal lists self as an accepted ATTENDEE (like Google Calendar).
  const selfMixedCase = me.replace(/^./, (ch) => ch.toUpperCase());
  const soloIcal = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Test//EN',
    'BEGIN:VEVENT',
    'UID:solo-self-attendee@example.test',
    'DTSTAMP:20270301T090000Z',
    'DTSTART:20270316T100000Z',
    'DTEND:20270316T110000Z',
    'SUMMARY:Solo focus block',
    `ORGANIZER;CN=Alice:mailto:${me}`,
    `ATTENDEE;CN=Alice;PARTSTAT=ACCEPTED:mailto:${selfMixedCase}`,
    'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n');
  const solo = await post<{ id: string }>(context, origin, '/calendar/events', {
    calendar_id: calendar.id,
    icalendar: soloIcal,
  });

  await page.goto('/calendar?view=week&date=2027-03-15');
  await page.getByRole('button', { name: 'Solo focus block', exact: true }).click();
  const details = page.getByRole('dialog', { name: 'Solo focus block' });
  await expect(details).toBeVisible();
  // Solo Event hides self in read-only guest list.
  await expect(details.getByTestId('calendar-attendee-statuses')).toHaveCount(0);
  await expect(details.getByRole('list', { name: 'Attendees' })).toHaveCount(0);

  // Editing location on a solo Event never prompts to email attendees and preserves self ATTENDEE.
  await details.getByRole('button', { name: 'Edit event' }).click();
  const editor = page.getByRole('dialog', { name: 'Edit event' });
  await editor.getByRole('button', { name: 'More options' }).click();
  await expect(editor.getByRole('list', { name: 'Attendees' })).toHaveCount(0);
  await editor.getByLabel('Location').fill('Quiet room');
  await editor.getByRole('button', { name: 'Save event' }).click();
  await expect(editor).toBeHidden();
  await expect(page.getByRole('dialog', { name: 'Email the attendees?' })).toHaveCount(0);
  expect(await fakeMail.smtpMessages()).toEqual([]);

  // Promote Event -> Sent Invitation by adding Bob: prompts ONLY for Bob and preserves hidden self RSVP.
  await page.getByRole('button', { name: 'Solo focus block', exact: true }).click();
  await details.getByRole('button', { name: 'Edit event' }).click();
  await editor.getByRole('button', { name: 'More options' }).click();
  await editor.getByRole('combobox', { name: 'Add attendee' }).fill('bob@example.test');
  await editor.getByRole('button', { name: 'Save event' }).click();
  const ask = page.getByRole('dialog', { name: 'Email the attendees?' });
  await expect(ask).toBeVisible();
  const recipients = ask.locator('.calendar-invitation-recipients');
  await expect(recipients).toContainText('bob@example.test');
  await expect(recipients).not.toContainText(selfMixedCase);
  await expect(recipients).not.toContainText(me);
  await ask.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(ask).toBeHidden();
  await expect.poll(() => calendarMessages(fakeMail)).toEqual([{
    from: me, to: ['bob@example.test'], method: 'REQUEST', subject: 'Invitation: Solo focus block',
  }]);

  const promotedDoc = await (await context.request.get(`${origin}/api/v1/calendar/events/${solo.id}`)).json() as {
    has_guests?: boolean;
    icalendar: string;
  };
  expect(promotedDoc.has_guests).toBe(true);
  expect(promotedDoc.icalendar).toContain(`ATTENDEE;CN=Alice;PARTSTAT=ACCEPTED:mailto:${selfMixedCase}`);

  // Read-only details on Sent Invitation show Bob and hide self.
  await page.getByRole('button', { name: 'Solo focus block', exact: true }).click();
  const sentStatuses = details.getByTestId('calendar-attendee-statuses');
  await expect(sentStatuses.getByRole('listitem')).toHaveCount(1);
  await expect(sentStatuses).toContainText('bob@example.test');
  await expect(sentStatuses).not.toContainText(me);

  // Revert Sent Invitation -> solo Event by removing Bob: cancels ONLY Bob and preserves hidden self RSVP.
  await details.getByRole('button', { name: 'Edit event' }).click();
  await editor.getByRole('button', { name: 'More options' }).click();
  await editor.getByRole('list', { name: 'Attendees' }).getByRole('button', { name: 'Remove bob@example.test' }).click();
  await editor.getByRole('button', { name: 'Save event' }).click();
  await expect(ask).toBeVisible();
  await expect(ask.getByText('Cancellation')).toBeVisible();
  await expect(ask.getByText('bob@example.test')).toBeVisible();
  await ask.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(ask).toBeHidden();
  await expect.poll(async () => (await calendarMessages(fakeMail)).length).toBe(2);
  expect((await calendarMessages(fakeMail))[1]).toEqual({
    from: me, to: ['bob@example.test'], method: 'CANCEL', subject: 'Canceled: Solo focus block',
  });

  const revertedDoc = await (await context.request.get(`${origin}/api/v1/calendar/events/${solo.id}`)).json() as {
    has_guests?: boolean;
    icalendar: string;
  };
  expect(revertedDoc.has_guests).toBe(false);
  expect(revertedDoc.icalendar).toContain(`ATTENDEE;CN=Alice;PARTSTAT=ACCEPTED:mailto:${selfMixedCase}`);

  // Deleting the reverted solo Event deletes straight to Trash with Undo — no confirmation or email prompt.
  await page.getByRole('button', { name: 'Solo focus block', exact: true }).click();
  await expect(details.getByTestId('calendar-attendee-statuses')).toHaveCount(0);
  await details.getByRole('button', { name: 'Move to Trash' }).click();
  await expect(page.getByRole('dialog', { name: 'Move event to Trash?' })).toHaveCount(0);
  await expect(page.getByRole('dialog', { name: 'Email the attendees?' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Solo focus block', exact: true })).toHaveCount(0);
  await expect(page.getByText('Moved "Solo focus block" to Trash')).toBeVisible();
  expect(await calendarMessages(fakeMail)).toHaveLength(2);

  // 2. 1-on-1 received invitation whose organizer is NOT listed as an ATTENDEE:
  //    has_guests is false while participation is non-empty -> still shows RSVP and confirms before delete.
  const oneOnOneInvite = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Test//EN', 'METHOD:REQUEST',
    'BEGIN:VEVENT',
    'UID:one-on-one-received@example.com',
    'SEQUENCE:0',
    'DTSTAMP:20270101T120000Z',
    'DTSTART:20270317T140000Z',
    'DTEND:20270317T150000Z',
    'SUMMARY:One-on-one check-in',
    'ORGANIZER;CN=Ada Organizer:mailto:ada@example.com',
    `ATTENDEE;CN=Alice;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${me}`,
    'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n');
  const rawInviteMail = [
    'From: Ada Organizer <ada@example.com>',
    `To: ${me}`,
    'Subject: Invitation: One-on-one check-in',
    'Message-ID: <one-on-one-1@example.com>',
    'Date: Fri, 01 Jan 2027 12:00:00 +0000',
    'MIME-Version: 1.0',
    'Content-Type: multipart/alternative; boundary="alt"',
    '',
    '--alt',
    'Content-Type: text/plain; charset=utf-8',
    '',
    '1-on-1 sync.',
    '--alt',
    'Content-Type: text/calendar; charset=utf-8; method=REQUEST',
    '',
    oneOnOneInvite,
    '--alt--',
    '',
  ].join('\r\n');

  await fakeMail.deliverMessage({ subject: 'Invitation: One-on-one check-in', body: '', raw: rawInviteMail });
  await post(context, origin, `/mail/accounts/${account.id}/sync`);
  let inviteMsgID = '';
  await expect.poll(async () => {
    const resp = await context.request.get(origin + '/api/v1/mail/messages');
    const body = (await resp.json()) as { items?: { id: string; subject: string }[] };
    inviteMsgID = body.items?.find((m) => m.subject === 'Invitation: One-on-one check-in')?.id ?? '';
    return inviteMsgID;
  }).not.toBe('');

  await post(context, origin, `/mail/messages/${inviteMsgID}/invitation/response`, {
    status: 'accepted',
    calendar_id: calendar.id,
  });

  await page.goto('/calendar?view=week&date=2027-03-15');
  await page.getByRole('button', { name: 'One-on-one check-in', exact: true }).click();
  const receivedDetails = page.getByRole('dialog', { name: 'One-on-one check-in' });
  await expect(receivedDetails.getByRole('group', { name: 'Your answer' }).getByRole('button', { name: 'Accept' }))
    .toHaveAttribute('aria-pressed', 'true');
  await expect(receivedDetails.getByTestId('calendar-attendee-statuses')).toContainText(me);

  // Deleting a 1-on-1 received invitation opens confirmation instead of deleting silently.
  await receivedDetails.getByRole('button', { name: 'Move to Trash' }).click();
  const confirmDelete = page.getByRole('dialog', { name: 'Move event to Trash?' });
  await expect(confirmDelete).toBeVisible();
  await confirmDelete.getByRole('button', { name: 'Cancel' }).click();
});

test('treats a synced Google/CalDAV solo event with participation=accepted as a solo Event (hides self & RSVP, deletes directly)', async ({
  page,
  context,
  origin,
  dataDir,
}) => {
  await post(context, origin, '/auth/setup', admin);
  const prefsURL = origin + '/api/v1/me/preferences';
  const curPrefs = await context.request.get(prefsURL);
  await expect(curPrefs).toBeOK();
  await expect(await context.request.patch(prefsURL, {
    headers: { Origin: origin, 'If-Match': curPrefs.headers().etag ?? '*' },
    data: { calendar_timezone: 'UTC' },
  })).toBeOK();

  const syncedCal = await post<{ id: string }>(context, origin, '/calendars', { name: 'Google Primary' });
  const syncedAccountEmail = 'alice.google@gmail.test';

  // Link the calendar to a real Google sync_connection so the backend sets
  // participation="accepted", is_self=true, and has_guests=false on solo events.
  const database = new DatabaseSync(join(dataDir, 'outpost.db'));
  try {
    const row = database.prepare('SELECT workspace_id FROM calendars WHERE id = ?').get(syncedCal.id) as { workspace_id: string };
    const connID = 'scn_e2e_solo_google';
    const colID = 'scl_e2e_solo_google';
    database.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE');
    database.prepare('INSERT INTO sync_connections (id, workspace_id, kind) VALUES (?, ?, ?)').run(connID, row.workspace_id, 'google');
    database.prepare(
      'INSERT INTO dav_connections (connection_id, provider, account_label, server_url, origin, auth_kind, oauth_application_id, credential_cipher, calendar_home_url, grant_read_only) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, 0)',
    ).run(connID, 'google', syncedAccountEmail, 'https://www.googleapis.com/calendar/v3', 'https://www.googleapis.com', 'oauth', 'sealed', '');
    database.prepare('UPDATE calendars SET sync_connection_id = ?, read_only = 0, dav_exposed = 0 WHERE workspace_id = ? AND id = ?')
      .run(connID, row.workspace_id, syncedCal.id);
    database.prepare(
      'INSERT INTO dav_collections (id, connection_id, workspace_id, pillar, href, remote_name, remote_color, remote_writable, calendar_id) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)',
    ).run(colID, connID, row.workspace_id, 'calendar', 'https://www.googleapis.com/calendar/v3/calendars/primary', 'Primary', '#2563eb', syncedCal.id);
    database.exec('COMMIT');
  } finally {
    database.close();
  }

  const syncedSoloIcal = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Test//EN',
    'BEGIN:VEVENT',
    'UID:synced-solo-google@example.test',
    'DTSTAMP:20270301T090000Z',
    'DTSTART:20270318T100000Z',
    'DTEND:20270318T110000Z',
    'SUMMARY:Synced solo dentist',
    `ORGANIZER;CN=Alice:mailto:${syncedAccountEmail}`,
    `ATTENDEE;CN=Alice;PARTSTAT=ACCEPTED:mailto:${syncedAccountEmail}`,
    'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n');
  const syncedSolo = await post<{ id: string }>(context, origin, '/calendar/events', {
    calendar_id: syncedCal.id,
    icalendar: syncedSoloIcal,
  });

  // Verify the real server response carries participation="accepted" + has_guests=false + is_self=true.
  const serverDoc = await (await context.request.get(`${origin}/api/v1/calendar/events/${syncedSolo.id}`)).json() as {
    participation?: string;
    has_guests?: boolean;
    organizer?: string;
    attendee_statuses?: { email: string; is_self?: boolean }[];
  };
  expect(serverDoc.participation).toBe('accepted');
  expect(serverDoc.has_guests).toBe(false);
  expect(serverDoc.organizer).toBe(syncedAccountEmail);
  expect(serverDoc.attendee_statuses?.[0]?.is_self).toBe(true);

  await page.goto('/calendar?view=week&date=2027-03-15');
  await page.getByRole('button', { name: 'Synced solo dentist', exact: true }).click();
  const details = page.getByRole('dialog', { name: 'Synced solo dentist' });
  await expect(details).toBeVisible();
  // Hides self in read-only guest list AND hides RSVP controls on the User's own synced solo event.
  await expect(details.getByTestId('calendar-attendee-statuses')).toHaveCount(0);
  await expect(details.getByRole('group', { name: 'Your answer' })).toHaveCount(0);

  // Deletes straight to Trash with Undo — no confirmation dialog.
  await details.getByRole('button', { name: 'Move to Trash' }).click();
  await expect(page.getByRole('dialog', { name: 'Move event to Trash?' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Synced solo dentist', exact: true })).toHaveCount(0);
  await expect(page.getByText('Moved "Synced solo dentist" to Trash')).toBeVisible();
});
