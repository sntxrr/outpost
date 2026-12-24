import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { admin, expect, newTestContext, openCalendarConnection, openSubscribeToCalendar, pickDate, pickTime, post, profile, regularUser, searchIn, setPreferences, test } from './instance';
import type { components } from '../src/api/schema';
import type { Page } from '@playwright/test';

test.use({ preSeedAdmin: true });

// Workspace date & time preferences live in User Settings -> General -> Date & time.
async function openDateTimeSettings(page: Page, origin: string) {
  await page.goto(origin + '/settings/date-time');
  await expect(page).toHaveURL(/\/settings\/date-time$/);
  await expect(page.getByTestId('date-time-settings')).toBeVisible();
}

async function selectTimeZone(page: Page, query: string, optionName: RegExp) {
  const input = page.getByRole('combobox', { name: 'Time zone', exact: true });
  await expect(input).toBeEnabled();
  const saved = page.waitForResponse((response) =>
    response.url().endsWith('/api/v1/me/preferences') && response.request().method() === 'PATCH' && response.ok(),
  );
  await input.fill(query);
  await page.getByRole('option', { name: optionName }).click();
  await saved;
}

// A calendar's own actions sit in the menu on its row.
async function calendarAction(page: Page, calendar: string, action: string) {
  await page.getByRole('button', { name: 'Options for ' + calendar, exact: true }).click();
  await page.getByRole('menuitem', { name: action, exact: true }).click();
}

test('navigates Calendar views, lays out timed overlaps and keeps the view on a phone', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' });
  for (const [summary, times] of [
    ['First meeting', ['DTSTART:20270314T150000Z', 'DTEND:20270314T170000Z']],
    ['Overlap meeting', ['DTSTART:20270314T160000Z', 'DTEND:20270314T180000Z']],
    ['Trip', ['DTSTART;VALUE=DATE:20270313', 'DTEND;VALUE=DATE:20270316']],
    ['Overnight', ['DTSTART:20270314T040000Z', 'DTEND:20270314T090000Z']],
    ['Checkpoint', ['DTSTART:20270314T163000Z']],
  ] as const) {
    const icalendar = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Test//EN', 'BEGIN:VEVENT',
      'UID:' + summary.replaceAll(' ', '-') + '@example.test', 'DTSTAMP:20260101T000000Z', ...times,
      'SUMMARY:' + summary, 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n');
    await post(context, origin, '/calendar/events', { calendar_id: calendar.id, icalendar });
  }

  await page.setViewportSize({ width: 1280, height: 850 });
  await page.clock.setFixedTime(new Date('2027-03-14T16:00:00Z'));
  await page.goto('/calendar?date=2027-03-14');
  await expect(page.getByRole('button', { name: 'Week', exact: true })).toHaveAttribute('aria-pressed', 'true');
  const strip = page.getByRole('region', { name: 'All-day and multi-day events' });
  await expect(strip.getByRole('button', { name: 'Trip' })).toBeVisible();
  await expect(strip.getByRole('button', { name: 'Trip' })).toHaveCSS('grid-column', '2 / 4');
  await openDateTimeSettings(page, origin);
  await selectTimeZone(page, 'America/New_York', /Eastern Time — New York/);
  const savedTimeFormat = page.waitForResponse((r) => r.url().endsWith('/api/v1/me/preferences') && r.request().method() === 'PATCH' && r.ok());
  await page.getByRole('combobox', { name: 'Time format', exact: true }).selectOption('24h');
  await savedTimeFormat;
  const savedWeekStart = page.waitForResponse((r) => r.url().endsWith('/api/v1/me/preferences') && r.request().method() === 'PATCH' && r.ok());
  await page.getByRole('combobox', { name: 'Week starts on', exact: true }).selectOption('monday');
  await savedWeekStart;
  await expect(page.locator('#date-time-week-start .saved-mark-text')).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(origin + '/calendar?date=2027-03-14');
  await expect(page.getByRole('button', { name: 'Week', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('d');
  await expect(page).toHaveURL(/view=day/);
  const timed = page.getByRole('region', { name: 'Timed events' });
  const first = timed.getByRole('button', { name: 'First meeting' });
  const overlap = timed.getByRole('button', { name: 'Overlap meeting' });
  await expect(first).toContainText('11:00');
  await expect(overlap).toContainText('12:00');
  await expect(timed.getByRole('button', { name: 'Checkpoint' })).toHaveAccessibleDescription(/12:30/);
  // An event that starts an hour later nests over the first, below its title and time.
  const [left, right, firstTime] = await Promise.all([first.boundingBox(), overlap.boundingBox(),
    first.locator('.calendar-event-time').boundingBox()]);
  expect(left).not.toBeNull();
  expect(right).not.toBeNull();
  expect(right!.x).toBeGreaterThan(left!.x);
  expect(right!.y).toBeGreaterThanOrEqual(firstTime!.y + firstTime!.height);
  expect(right!.y).toBeLessThan(left!.y + left!.height);
  await expect(strip.getByRole('button', { name: 'Trip' })).toBeVisible();
  await expect(strip.getByRole('button', { name: 'Overnight' })).toBeVisible();
  await expect(timed.getByText('Current time', { exact: true })).toBeAttached();
  await first.click({ position: { x: 12, y: 8 } });
  const firstDetails = page.getByRole('dialog', { name: 'First meeting' });
  await expect(firstDetails).toBeVisible();
  await firstDetails.getByRole('button', { name: 'Close', exact: true }).click();

  await page.keyboard.press('ArrowRight');
  await expect(page).toHaveURL(/date=2027-03-15/);
  await page.keyboard.press('ArrowLeft');
  await expect(page).toHaveURL(/date=2027-03-14/);
  await page.keyboard.press('m');
  await expect(page).toHaveURL(/view=month/);
  // Trip (Sat Mar 13 .. Mon Mar 15) renders as continuous week-row spanning bars:
  // Sat-Sun in the Mar 8 week (continuing right) and Mon in the Mar 15 week (continuing left),
  // never duplicated into Tue Mar 16 or per-day cells.
  const mar8Spans = page.locator('.calendar-month-week[data-week-start="2027-03-08"] .calendar-month-spans');
  const mar15Spans = page.locator('.calendar-month-week[data-week-start="2027-03-15"] .calendar-month-spans');
  await expect(mar8Spans.locator('.calendar-month-span-slot[data-continues-end="true"]').getByRole('button', { name: 'Trip' })).toBeVisible();
  await expect(mar15Spans.locator('.calendar-month-span-slot[data-continues-start="true"]').getByRole('button', { name: 'Trip' })).toBeVisible();
  await expect(page.getByRole('group', { name: 'Tuesday, March 16, 2027' }).getByRole('button', { name: 'Trip' })).toHaveCount(0);
  const picker = page.getByRole('grid', { name: 'March 2027' });
  await picker.getByRole('button', { name: 'Monday, March 1, 2027' }).focus();
  await page.keyboard.press('ArrowUp');
  const february = page.getByRole('grid', { name: 'February 2027' });
  await expect(february.getByRole('button', { name: 'Monday, February 22, 2027' })).toBeFocused();
  await page.keyboard.press('PageDown');
  await expect(picker.getByRole('button', { name: 'Monday, March 22, 2027' })).toBeFocused();
  await page.keyboard.press('End');
  await expect(picker.getByRole('button', { name: 'Sunday, March 28, 2027' })).toBeFocused();
  await page.keyboard.press('Home');
  await expect(picker.getByRole('button', { name: 'Monday, March 22, 2027' })).toBeFocused();
  await picker.getByRole('button', { name: 'Sunday, March 14, 2027' }).focus();
  await page.keyboard.press('ArrowRight');
  await expect(picker.getByRole('button', { name: 'Monday, March 15, 2027' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/date=2027-03-15/);
  await page.keyboard.press('t');
  await expect(page).toHaveURL(/date=2027-03-14/);

  const visible = page.getByRole('checkbox', { name: 'Show Personal' });
  await visible.click();
  await expect(page.getByRole('button', { name: 'First meeting' })).toHaveCount(0);
  await page.reload();
  await expect(visible).not.toBeChecked();
  await openDateTimeSettings(page, origin);
  await expect(page.getByRole('combobox', { name: 'Week starts on', exact: true })).toHaveValue('monday');
  await expect(page.getByRole('combobox', { name: 'Time zone', exact: true })).toHaveValue('Eastern Time — New York');
  await expect(page.getByRole('combobox', { name: 'Time zone', exact: true })).toHaveAttribute('aria-description', 'America/New_York');
  await page.goBack();
  await expect(page).toHaveURL(/view=month/);
  await expect(visible).not.toBeChecked();
  await visible.click();
  await expect(page.getByRole('button', { name: 'First meeting' })).toBeVisible();

  await page.setViewportSize({ width: 390, height: 800 });
  await expect(page.getByRole('heading', { name: /, Month$/ })).toBeAttached();
  await expect(page.getByRole('button', { name: 'View: Month' })).toBeVisible();
  await expect(page.getByRole('region', { name: /^Events on / }).getByRole('button', { name: 'First meeting' })).toBeVisible();
  await expect(page).toHaveURL(/view=month/);
  await page.setViewportSize({ width: 1280, height: 850 });
  await expect(page.getByRole('button', { name: 'Month', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await visible.click();
  await expect(visible).not.toBeChecked();
  await calendarAction(page, 'Personal', 'Edit calendar');
  await page.getByLabel('Calendar name').fill('Home Calendar');
  await page.getByRole('button', { name: 'Save calendar' }).click();
  await expect(page.getByRole('checkbox', { name: 'Show Home Calendar' })).not.toBeChecked();

  await calendarAction(page, 'Home Calendar', 'Edit calendar');
  await page.getByLabel('Calendar name').fill('Draft Calendar name');
  const endpoint = origin + '/api/v1/calendars/' + calendar.id;
  const latestCalendar = await context.request.get(endpoint);
  await expect(latestCalendar).toBeOK();
  const updatedElsewhere = await context.request.patch(endpoint, {
    headers: { Origin: origin, 'If-Match': latestCalendar.headers().etag! },
    data: { name: 'Renamed elsewhere' },
  });
  await expect(updatedElsewhere).toBeOK();
  await expect(page.getByRole('button', { name: 'Save calendar' })).toBeDisabled();
  await expect(page.getByLabel('Calendar name')).toHaveValue('Draft Calendar name');
  await page.getByRole('button', { name: 'Reload Calendar' }).click();
  await expect(page.getByLabel('Calendar name')).toHaveValue('Renamed elsewhere');
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Options for Renamed elsewhere', exact: true })).toBeFocused();
  await page.keyboard.press('Alt+Shift+KeyD');
  await expect(page).toHaveURL(/\/drive$/);
});

test('gives each new Calendar its own colour and shows it everywhere', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.clock.setFixedTime(new Date('2027-03-16T08:00:00'));
  await page.goto('/calendar?view=week&date=2027-03-16');
  // The Workspace's starting Calendar already has Blue, the first palette colour.
  for (const [name, swatch] of [['Personal', 'Green'], ['Work', 'Orange'], ['Family', 'Pink']] as const) {
    await page.getByRole('button', { name: 'New calendar', exact: true }).click();
    await expect(page.getByRole('radio', { name: swatch })).toBeChecked();
    await page.getByLabel('Calendar name').fill(name);
    await page.getByRole('button', { name: 'Save calendar' }).click();
    await expect(page.getByRole('checkbox', { name: 'Show ' + name })).toBeVisible();
  }
  // The suggestion for a fourth would be Teal; picking Amber overrides it.
  await page.getByRole('button', { name: 'New calendar', exact: true }).click();
  await expect(page.getByRole('radio', { name: 'Teal' })).toBeChecked();
  await page.getByLabel('Calendar name').fill('Clubs');
  await page.getByRole('radio', { name: 'Amber' }).check();
  await page.getByRole('button', { name: 'Save calendar' }).click();
  await expect(page.getByRole('checkbox', { name: 'Show Clubs' })).toBeVisible();

  const listed = await (await context.request.get(origin + '/api/v1/calendars')).json() as { items: { id: string; name: string; color: string }[] };
  const colors = Object.fromEntries(listed.items.map(({ name, color }) => [name, color]));
  expect(colors).toEqual({ Calendar: '#3b82f6', Personal: '#16a34a', Work: '#ea580c', Family: '#db2777', Clubs: '#ca8a04' });
  for (const { id, name } of listed.items) {
    const icalendar = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Test//EN', 'BEGIN:VEVENT',
      'UID:' + name + '@example.test', 'DTSTAMP:20260101T000000Z', 'DTSTART:20270316T090000', 'DTEND:20270316T100000',
      'SUMMARY:' + name + ' plans', 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n');
    await post(context, origin, '/calendar/events', { calendar_id: id, icalendar });
  }
  const rgb = (hex: string) => `rgb(${[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(', ')})`;
  const timed = page.getByRole('region', { name: 'Timed events' });
  for (const [name, color] of Object.entries(colors)) {
    await expect(page.locator('.calendar-collection-row', { has: page.getByRole('checkbox', { name: 'Show ' + name }) })
      .locator('.calendar-swatch')).toHaveCSS('background-color', rgb(color));
    await expect(timed.getByRole('button', { name: name + ' plans' })).toHaveCSS('border-inline-start-color', rgb(color));
  }
  await page.getByRole('button', { name: 'Agenda', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Clubs plans' })).toHaveCSS('border-inline-start-color', rgb(colors.Clubs!));
  await searchIn(page, 'calendar', 'clubs');
  await expect(page.getByRole('region', { name: 'Matching events' }).getByRole('listitem').filter({ hasText: 'Clubs plans' })
    .locator('.calendar-swatch')).toHaveCSS('background-color', rgb(colors.Clubs!));
});

test('creates, renames and uses a local Calendar in Agenda', async ({ page, context, origin, dataDir }) => {
  await post(context, origin, '/auth/setup', admin);
  // A Workspace from before starting Calendars has none until its User makes
  // one. Nothing in the app deletes a Calendar, so the row is removed here.
  const database = new DatabaseSync(join(dataDir, 'outpost.db'));
  try {
    database.exec('PRAGMA busy_timeout = 5000');
    database.prepare("DELETE FROM calendars WHERE slug = 'calendar'").run();
  } finally {
    database.close();
  }
  await page.goto('/calendar?view=agenda&date=2027-03-14');
  await expect(page.getByRole('heading', { name: 'Agenda' })).toBeVisible();

  await page.getByRole('button', { name: 'Create calendar', exact: true }).click();
  await page.getByLabel('Calendar name').fill('Personal');
  await page.getByRole('button', { name: 'Save calendar' }).click();
  await calendarAction(page, 'Personal', 'Edit calendar');
  await page.getByLabel('Calendar name').fill('Home');
  await page.getByLabel('Custom color').fill('#a21caf');
  await page.getByRole('button', { name: 'Save calendar' }).click();

  await expect(page.getByRole('button', { name: 'New event', exact: true })).toBeEnabled();
  await page.keyboard.press('n');
  await page.getByLabel('Event title').fill('Garden day');
  await page.getByLabel('All day').check();
  await pickDate(page.getByTestId('calendar-event-start-date'), '2027-03-14');
  await page.getByRole('button', { name: 'Save event' }).click();
  await expect(page.getByText('All day · Home')).toBeVisible();

  await page.reload();
  await expect(page.getByRole('button', { name: 'Garden day' })).toHaveCSS('border-inline-start-color', 'rgb(162, 28, 175)');
  await page.getByRole('button', { name: 'Garden day' }).click();
  await page.getByRole('button', { name: 'Edit event' }).click();
  await page.getByLabel('Event title').fill('Plant seedlings');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByRole('button', { name: 'Plant seedlings' }).click();
  await page.getByRole('button', { name: 'Move to Trash' }).click();
  await expect(page.getByText('No events in this period.')).toBeVisible();
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  await page.getByTestId('toast').filter({ hasText: 'Moved "Plant seedlings" to Trash' }).getByRole('button', { name: 'Undo' }).click();
  await expect(page.getByRole('button', { name: 'Plant seedlings' })).toBeVisible();
  await page.getByRole('button', { name: 'Plant seedlings' }).click();
  await page.getByRole('button', { name: 'Move to Trash' }).click();
  await expect(page.getByText('No events in this period.')).toBeVisible();
});

test('opens, edits and duplicates Calendar event details with the keyboard', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const preferencesURL = origin + '/api/v1/me/preferences';
  const preferences = await context.request.get(preferencesURL);
  await expect(preferences).toBeOK();
  const preferencesETag = preferences.headers().etag;
  if (!preferencesETag) throw new Error('Calendar preferences response is missing an ETag');
  await expect(await context.request.patch(preferencesURL, {
    headers: { Origin: origin, 'If-Match': preferencesETag },
    data: { calendar_timezone: 'America/Los_Angeles' },
  })).toBeOK();
  const personal = await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' });
  const work = await post<{ id: string }>(context, origin, '/calendars', { name: 'Work' });
  const allDay = await post<{ id: string }>(context, origin, '/calendar/events', {
    calendar_id: personal.id, summary: 'Convert me', start: '2027-03-14',
  });
  await page.goto('/calendar?view=agenda&date=2027-03-14');
  const details = page.getByRole('dialog', { name: 'Planning' });
  const editor = page.getByRole('dialog', { name: 'Edit event' });
  await page.getByRole('button', { name: 'Convert me', exact: true }).press('Enter');
  await page.getByRole('dialog', { name: 'Convert me' }).getByRole('button', { name: 'Edit event' }).press('Enter');
  await editor.getByLabel('All day').uncheck();
  await editor.getByRole('button', { name: 'More options' }).press('Enter');
  const zone = editor.getByRole('combobox', { name: 'Event time zone' });
  await expect(zone).toHaveValue('Pacific Time — Los Angeles');
  await expect(zone).toHaveAttribute('aria-description', 'America/Los_Angeles');
  await editor.getByRole('button', { name: 'Save event' }).press('Enter');
  await expect(editor).toBeHidden();
  const converted = await context.request.get(origin + '/api/v1/calendar/events/' + allDay.id);
  await expect(converted).toBeOK();
  expect(await converted.json()).toMatchObject({
    wall_start: '2027-03-14T09:00:00', timezone: 'America/Los_Angeles', start: '2027-03-14T16:00:00Z',
  });
  const create = page.getByRole('button', { name: 'New event', exact: true });
  await expect(create).toBeEnabled();
  await create.press('Enter');

  const quick = page.getByRole('dialog', { name: 'New event' });
  await expect(quick.getByLabel('Event title')).toBeFocused();
  await quick.getByLabel('Event title').fill('Planning');
  await page.keyboard.press('Tab');
  const quickCalendar = quick.getByRole('combobox', { name: 'Calendar', exact: true });
  await expect(quickCalendar).toBeFocused();
  await quickCalendar.selectOption(personal.id);
  await quick.getByLabel('Location').fill('Room 3');
  await quick.getByRole('button', { name: 'More options' }).press('Enter');

  const full = page.getByRole('dialog', { name: 'Event options' });
  await expect(full.getByLabel('Event title')).toBeFocused();
  await expect(full.getByLabel('Event title')).toHaveValue('Planning');
  await expect(full.getByLabel('Location')).toHaveValue('Room 3');
  await pickDate(full.getByTestId('calendar-event-start-date'), '2027-03-14');
  await pickTime(full.getByTestId('calendar-event-start-time'), '09:00');
  const endDate = full.getByTestId('calendar-event-end-date');
  const endTime = full.getByTestId('calendar-event-end-time');
  await pickDate(endDate, '2027-03-15');
  await pickTime(endTime, '10:00');
  await full.getByLabel('All day').check();
  await expect(endDate).toHaveAttribute('data-value', '2027-03-15');
  await full.getByLabel('All day').uncheck();
  await expect(endDate).toHaveAttribute('data-value', '2027-03-15');
  await expect(endTime).toHaveAttribute('data-value', '10:00');
  await pickDate(endDate, '2027-03-14');
  await pickTime(endTime, '10:00');
  // The matching zones float over the form; the fields below stay where they were.
  const location = full.getByLabel('Location');
  const locationY = (await location.boundingBox())!.y;
  await full.getByRole('combobox', { name: 'Event time zone' }).fill('new york');
  await expect(full.getByRole('option', { name: /Eastern Time — New York/ })).toBeVisible();
  expect((await location.boundingBox())!.y).toBe(locationY);
  await full.getByRole('option', { name: /Eastern Time — New York/ }).click();
  await full.getByLabel('URL', { exact: true }).fill('https://meet.example.test/team');
  await full.getByLabel('Description').fill('Read the brief');
  await full.getByRole('combobox', { name: 'Availability' }).selectOption('free');
  await full.getByRole('combobox', { name: 'Add attendee' }).fill('alex@example.test, pat@example.test');
  await full.getByRole('button', { name: 'Save event' }).press('Enter');

  const event = page.getByRole('button', { name: 'Planning', exact: true });
  await expect(event).toBeVisible();
  await expect(create).toBeFocused();
  await event.press('Enter');
  await expect(details.getByRole('heading', { name: 'Planning' })).toBeFocused();
  await expect(details.getByRole('link', { name: 'https://meet.example.test/team' })).toHaveAttribute('href', 'https://meet.example.test/team');
  await expect(details.getByRole('link', { name: 'Join meeting' })).toHaveCount(0);
  await expect(details.getByText('Read the brief')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(event).toBeFocused();
  await event.press('Enter');
  await details.getByRole('button', { name: 'Edit event' }).press('Enter');

  await expect(editor.getByLabel('Event title')).toBeFocused();
  await editor.getByRole('button', { name: 'More options' }).press('Enter');
  await expect(editor.getByLabel('Event title')).toBeFocused();
  await expect(editor.getByRole('combobox', { name: 'Event time zone' })).toHaveValue('Eastern Time — New York');
  await expect(editor.getByTestId('calendar-event-start-date')).toHaveAttribute('data-value', '2027-03-14');
  await expect(editor.getByTestId('calendar-event-start-time')).toHaveAttribute('data-value', '09:00');
  await editor.getByRole('combobox', { name: 'Calendar', exact: true }).selectOption(work.id);
  await pickDate(editor.getByTestId('calendar-event-end-date'), '2027-03-14');
  await pickTime(editor.getByTestId('calendar-event-end-time'), '10:30');
  await editor.getByRole('button', { name: 'Save event' }).press('Enter');
  await expect(editor).toBeHidden();
  const workEntry = page.getByRole('listitem').filter({ hasText: 'Work' }).filter({ has: event });
  await workEntry.getByRole('button', { name: 'Planning' }).press('Enter');

  await details.getByRole('button', { name: 'More event actions' }).press('Enter');
  await page.getByRole('menuitem', { name: 'Duplicate event' }).press('Enter');
  const duplicate = page.getByRole('dialog', { name: 'Duplicate event' });
  await expect(duplicate.getByRole('combobox', { name: 'Calendar', exact: true })).toBeFocused();
  await duplicate.getByRole('combobox', { name: 'Calendar', exact: true }).selectOption(personal.id);
  await duplicate.getByRole('button', { name: 'Duplicate event' }).press('Enter');
  await expect(duplicate).toBeHidden();
  await expect(page.getByRole('button', { name: 'Planning', exact: true })).toHaveCount(2);

  await workEntry.getByRole('button', { name: 'Planning' }).press('Enter');
  await details.getByRole('button', { name: 'Edit event' }).press('Enter');
  const listed = await context.request.get(origin + '/api/v1/calendar/events');
  await expect(listed).toBeOK();
  const { items } = await listed.json() as { items: components['schemas']['CalendarEventResource'][] };
  const saved = items.find(item => item.calendar_id === work.id)!;
  expect(saved.end).toBe('2027-03-14T14:30:00Z');
  await expect(await context.request.patch(origin + '/api/v1/calendar/events/' + saved.id, {
    headers: { Origin: origin, 'If-Match': saved.etag },
    data: { location: 'Changed elsewhere' },
  })).toBeOK();
  await editor.getByLabel('Event title').fill('My draft title');
  await editor.getByLabel('Event title').press('Enter');
  await expect(editor.getByRole('alert')).toContainText('This item changed');
  await expect(editor.getByLabel('Event title')).toHaveValue('My draft title');
});

test('reads, edits and moves one event in a popover beside it', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const preferencesURL = origin + '/api/v1/me/preferences';
  const preferences = await context.request.get(preferencesURL);
  await expect(await context.request.patch(preferencesURL, {
    headers: { Origin: origin, 'If-Match': preferences.headers().etag! },
    data: { calendar_timezone: 'UTC' },
  })).toBeOK();
  const personal = await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' });
  const work = await post<{ id: string }>(context, origin, '/calendars', { name: 'Work' });
  const review = await post<{ id: string }>(context, origin, '/calendar/events', {
    calendar_id: personal.id, summary: 'Design review', start: '2027-03-16T10:00:00', end: '2027-03-16T11:30:00', timezone: 'UTC',
    location: 'Room 4', url: 'https://meet.example.test/review', description: 'Bring the sketches',
  });
  await post(context, origin, '/calendar/events', {
    calendar_id: personal.id, summary: 'Tokyo sync', start: '2027-03-17T09:00:00', end: '2027-03-17T10:00:00', timezone: 'Asia/Tokyo',
  });
  const readEvent = async (id: string) => {
    const response = await context.request.get(origin + '/api/v1/calendar/events/' + id);
    await expect(response).toBeOK();
    return await response.json() as components['schemas']['CalendarEventResource'];
  };
  await page.goto('/calendar?view=week&date=2027-03-15');
  const event = page.getByRole('button', { name: 'Design review', exact: true });
  const popover = page.getByTestId('calendar-event-popover');

  // The read view sits beside the event: range, calendar, place, link and notes.
  await event.click();
  await expect(popover.getByRole('heading', { name: 'Design review' })).toBeFocused();
  await expect(popover.getByText('10:00 – 11:30 AM', { exact: true })).toBeVisible();
  await expect(popover.getByText('Personal', { exact: true })).toBeVisible();
  await expect(popover.getByText('Room 4')).toBeVisible();
  await expect(popover.getByRole('link', { name: 'https://meet.example.test/review' })).toHaveAttribute('href', 'https://meet.example.test/review');
  await expect(popover.getByRole('link', { name: 'Join meeting' })).toHaveCount(0);
  await expect(popover.getByText('Bring the sketches')).toBeVisible();
  await expect(page.locator('dialog[open]')).toHaveCount(0);

  // Renaming in place keeps the 90 minutes.
  await popover.getByRole('button', { name: 'Edit event' }).click();
  await expect(popover.getByLabel('Start', { exact: true })).toHaveValue('10:00 AM');
  await expect(popover.getByLabel('End', { exact: true })).toHaveValue('11:30 AM');
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  await popover.getByLabel('Event title').fill('Design critique');
  await popover.getByLabel('Event title').press('Enter');
  const renamed = page.getByRole('button', { name: 'Design critique', exact: true });
  await expect(renamed).toBeVisible();
  expect(await readEvent(review.id)).toMatchObject({
    summary: 'Design critique', start: '2027-03-16T10:00:00Z', end: '2027-03-16T11:30:00Z',
  });

  // A double-click edits straight away; Escape steps back to reading, then closes.
  await renamed.dblclick();
  await expect(popover.getByLabel('Event title')).toBeFocused();
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(popover.getByRole('heading', { name: 'Design critique' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(popover).toBeHidden();
  await expect(renamed).toBeFocused();

  // The full editor finds a zone by city, and Enter in the notes adds a line.
  await renamed.click();
  await popover.getByRole('button', { name: 'Edit event' }).click();
  await popover.getByRole('button', { name: 'More options' }).click();
  const editor = page.getByRole('dialog', { name: 'Edit event' });
  await expect(popover).toBeHidden();
  const zone = editor.getByRole('combobox', { name: 'Event time zone' });
  await zone.fill('tok');
  await expect(editor.getByRole('option', { name: /Japan Standard Time — Tokyo/ })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(zone).toHaveValue('Coordinated Universal Time — UTC');
  const notes = editor.getByLabel('Description');
  await notes.fill('Bring the sketches');
  await notes.press('End');
  await notes.press('Enter');
  await notes.pressSequentially('and the samples');
  await expect(notes).toHaveValue('Bring the sketches\nand the samples');
  await expect(editor).toBeVisible();
  await editor.getByRole('button', { name: 'Cancel' }).click();
  await expect(editor).toBeHidden();

  // An event kept in another zone shows that zone beside its time.
  await page.getByRole('button', { name: 'Tokyo sync', exact: true }).click();
  await expect(popover.getByText('9:00 – 10:00 AM · Japan Standard Time — Tokyo')).toBeVisible();
  await page.keyboard.press('Escape');

  // Move to another calendar from the ⋯ menu.
  await renamed.click();
  await popover.getByRole('button', { name: 'More event actions' }).click();
  await page.getByRole('menuitem', { name: 'Move to Work' }).click();
  await expect.poll(async () => (await readEvent(review.id)).calendar_id).toBe(work.id);
});

const openOverlays = 'dialog[open], [role="dialog"]:not([data-testid="toast"])';

test('deletes at once with Undo that brings back the same event, and never asks for it again', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' });
  const dentist = await post<{ id: string }>(context, origin, '/calendar/events', {
    calendar_id: calendar.id, summary: 'Dentist', start: '2027-03-16T10:00:00', end: '2027-03-16T11:00:00', timezone: 'UTC',
  });
  const series = await post<{ id: string }>(context, origin, '/calendar/events', {
    calendar_id: calendar.id, summary: 'Workout', start: '2027-03-15', recurrence: { frequency: 'daily', count: 3 },
  });
  const deletes: string[] = [];
  const missing: string[] = [];
  page.on('request', (request) => { if (request.method() === 'DELETE') deletes.push(request.url()); });
  page.on('response', (response) => { if (response.status() === 404) missing.push(response.url()); });
  const eventStatus = async (id: string) => (await context.request.get(origin + '/api/v1/calendar/events/' + id)).status();
  const toast = (text: string) => page.getByTestId('toast').filter({ hasText: text });

  const original = await (await context.request.get(origin + '/api/v1/calendar/events/' + dentist.id)).json() as { etag: string; icalendar: string };
  expect(original.icalendar).toContain('UID:');
  await page.goto('/calendar?view=week&date=2027-03-15');
  const event = page.getByRole('button', { name: 'Dentist', exact: true });

  // The Delete key in the open popover moves the event to Trash at once; Undo
  // restores it from Trash with the same ID and UID.
  await event.click();
  await expect(page.getByRole('heading', { name: 'Dentist' })).toBeFocused();
  await page.keyboard.press('Delete');
  await expect(event).toHaveCount(0);
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  await toast('Moved "Dentist" to Trash').getByRole('button', { name: 'Undo' }).click();
  await expect(event).toBeVisible();
  await expect(toast('Moved "Dentist" to Trash')).toHaveCount(0);
  expect(deletes).toHaveLength(1);
  const restored = await context.request.get(origin + '/api/v1/calendar/events/' + dentist.id);
  expect(await restored.json()).toMatchObject({ id: dentist.id, icalendar: original.icalendar });

  // Backspace on the selected event moves it straight to Trash.
  await event.click();
  await page.keyboard.press('Escape');
  await expect(event).toBeFocused();
  await page.keyboard.press('Backspace');
  await expect(event).toHaveCount(0);
  await toast('Moved "Dentist" to Trash').getByRole('button', { name: 'Dismiss notice' }).click();
  await expect.poll(() => eventStatus(dentist.id)).toBe(404);
  expect(deletes).toHaveLength(2);

  // A repeating event asks how much to delete, with a red button, and Undo brings the series back.
  const workout = page.getByRole('button', { name: 'Workout', exact: true });
  await expect(workout).toHaveCount(3);
  await workout.nth(1).click();
  await page.getByRole('button', { name: 'Move to Trash' }).click();
  const confirm = page.getByRole('dialog', { name: 'Move recurring event to Trash?' });
  await confirm.getByRole('radio', { name: 'Entire series' }).check();
  const remove = confirm.getByRole('button', { name: 'Move to Trash', exact: true });
  await expect(remove).toHaveAttribute('data-tone', 'danger');
  await remove.click();
  await expect(workout).toHaveCount(0);
  await expect(toast('Moved "Workout" series to Trash')).toBeVisible();
  // The Z key is Undo too.
  await page.keyboard.press('z');
  await expect(workout).toHaveCount(3);
  await expect(toast('Moved "Workout" series to Trash')).toHaveCount(0);
  await expect.poll(() => eventStatus(series.id)).toBe(200);
  expect(deletes).toHaveLength(3);

  // Backspace deletes the occurrence that has focus, not the one opened last;
  // Cancel on its question closes everything and the keys still work.
  await workout.nth(2).click();
  await page.keyboard.press('Escape');
  await workout.nth(0).focus();
  await page.keyboard.press('Backspace');
  await expect(confirm).toBeVisible();
  await confirm.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.locator(openOverlays)).toHaveCount(0);
  await workout.nth(0).focus();
  await page.keyboard.press('Backspace');
  await confirm.locator('input[value="occurrence"]').check();
  await confirm.getByRole('button', { name: 'Move to Trash', exact: true }).click();
  await expect(workout).toHaveCount(2);
  await expect(page.locator('.calendar-event[data-occurrence^="2027-03-15"]')).toHaveCount(0);
  await expect(toast('Moved "Workout" to Trash')).toBeVisible();
  await page.keyboard.press('z');
  await expect(workout).toHaveCount(3);
  await expect(toast('Moved "Workout" to Trash')).toHaveCount(0);

  // The Delete key does nothing once the selected event is out of view.
  await workout.nth(0).click();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Next period' }).click();
  await expect(workout).toHaveCount(0);
  await page.keyboard.press('Delete');
  await expect(page.locator(openOverlays)).toHaveCount(0);
  await expect(page.getByTestId('toast')).toHaveCount(0);
  await page.getByRole('button', { name: 'Previous period' }).click();
  expect(deletes).toHaveLength(4);

  // Nothing asked for the deleted event again.
  await page.reload();
  await expect(workout).toHaveCount(3);
  expect(missing).toEqual([]);
});

test('suggests Contact addresses when adding event attendees', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' });
  const book = await post<{ id: string }>(context, origin, '/address-books', { name: 'Friends' });
  const email = (value: string) => ({ line: -1, label: '', kind: 'EMAIL', value });
  await post(context, origin, '/address-books/' + book.id + '/contacts', {
    first_name: 'Alex', last_name: 'Rivera', details: [email('alex@work.test'), email('alex.r@home.test')],
  });
  await post(context, origin, '/address-books/' + book.id + '/contacts', {
    first_name: 'Rivera', last_name: 'Phone', details: [{ line: -1, label: '', kind: 'TEL', value: '555 0100' }],
  });
  const event = await post<{ id: string }>(context, origin, '/calendar/events', {
    calendar_id: calendar.id, summary: 'Standup', start: '2027-03-14T09:00:00', end: '2027-03-14T09:30:00', timezone: 'UTC',
  });
  await page.goto('/calendar?view=agenda&date=2027-03-14');
  await page.getByRole('button', { name: 'Standup', exact: true }).press('Enter');
  await page.getByRole('dialog', { name: 'Standup' }).getByRole('button', { name: 'Edit event' }).press('Enter');
  const editor = page.getByRole('dialog', { name: 'Edit event' });
  await editor.getByRole('button', { name: 'More options' }).press('Enter');
  const input = editor.getByRole('combobox', { name: 'Add attendee' });
  const attendees = editor.getByRole('list', { name: 'Attendees' });

  await input.fill('rivera');
  const suggestions = editor.getByRole('listbox');
  await expect(suggestions.getByRole('option')).toHaveCount(2);
  await expect(suggestions.getByRole('option').first()).toContainText('Alex Rivera');
  await expect(suggestions.getByRole('option').first()).toContainText('alex@work.test');
  await expect(suggestions.getByRole('option').nth(1)).toContainText('alex.r@home.test');
  await input.press('ArrowDown');
  await input.press('Enter');
  await expect(attendees.getByRole('listitem')).toHaveText(['alex.r@home.test']);
  await expect(input).toHaveValue('');
  await expect(input).toBeFocused();
  await expect(editor).toBeVisible();

  await input.fill('alex');
  await expect(suggestions.getByRole('option')).toHaveText([/alex@work\.test/]);
  await input.fill('sam@example.test');
  await expect(suggestions.getByRole('option').first()).toContainText('sam@example.test');
  await input.press('Enter');
  await input.fill('drop@example.test');
  await input.press('Enter');
  await expect(attendees.getByRole('listitem')).toHaveText(['alex.r@home.test', 'sam@example.test', 'drop@example.test']);
  await attendees.getByRole('button', { name: 'Remove drop@example.test' }).click();
  await input.fill('lee@example.test');
  await input.press('Escape');
  await expect(editor).toBeVisible();
  await editor.getByRole('button', { name: 'Save event' }).press('Enter');
  await expect(editor).toBeHidden();

  const saved = await context.request.get(origin + '/api/v1/calendar/events/' + event.id);
  await expect(saved).toBeOK();
  expect((await saved.json()).attendees).toEqual(['alex.r@home.test', 'sam@example.test', 'lee@example.test']);
  await page.reload();
  await page.getByRole('button', { name: 'Standup', exact: true }).press('Enter');
  const details = page.getByRole('dialog', { name: 'Standup' });
  const detailAttendees = details.getByRole('list', { name: 'Attendees' });
  await expect(detailAttendees.getByRole('button', { name: 'alex.r@home.test', exact: true })).toBeVisible();
  await expect(detailAttendees.getByRole('button', { name: 'sam@example.test', exact: true })).toBeVisible();
  await expect(detailAttendees.getByRole('button', { name: 'lee@example.test', exact: true })).toBeVisible();
  await details.getByRole('button', { name: 'Edit event' }).press('Enter');
  await editor.getByRole('button', { name: 'More options' }).press('Enter');
  await expect(attendees.getByRole('listitem')).toHaveText(['alex.r@home.test', 'sam@example.test', 'lee@example.test']);
});

test('preserves imported recurrence when editing details and hides unsafe meeting links', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' });
  const icalendar = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Test//EN', 'BEGIN:VEVENT',
    'UID:weekly@example.test', 'DTSTAMP:20260101T000000Z', 'DTSTART;VALUE=DATE:20270314',
    'RRULE:FREQ=WEEKLY;WKST=SU;COUNT=2', 'SUMMARY:Weekly', 'URL:javascript:alert(1)', 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n');
  const series = await post<{ id: string }>(context, origin, '/calendar/events', { calendar_id: calendar.id, icalendar });
  await page.goto('/calendar?view=agenda&date=2027-03-21');
  const opener = page.getByRole('button', { name: 'Weekly', exact: true });
  await opener.press('Enter');
  const details = page.getByRole('dialog', { name: 'Weekly' });
  await expect(details.getByText('Advanced recurrence · weekly · 2 occurrences', { exact: true })).toBeVisible();
  await expect(details.getByRole('link', { name: 'Join meeting' })).toHaveCount(0);
  await details.getByRole('button', { name: 'More event actions' }).click();
  await expect(page.getByRole('menuitem', { name: 'Duplicate series' })).toBeEnabled();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menuitem', { name: 'Duplicate series' })).toBeHidden();
  await page.keyboard.press('Escape');
  await expect(opener).toBeFocused();

  await opener.click();
  await details.getByRole('button', { name: 'Edit event', exact: true }).click();
  const scope = page.getByRole('dialog', { name: 'Edit recurring event' });
  await scope.getByRole('radio', { name: 'Entire series' }).check();
  await scope.getByRole('button', { name: 'Continue' }).click();
  const editor = page.getByRole('dialog', { name: 'Edit series' });
  const repeat = editor.getByRole('combobox', { name: 'Repeat', exact: true });
  const seriesStart = editor.getByTestId('calendar-event-start-date');
  await expect(repeat).toHaveValue('preserve');
  await repeat.selectOption('daily');
  await pickDate(seriesStart, '2027-03-22');
  await repeat.selectOption('preserve');
  await expect(seriesStart).toHaveAttribute('data-value', '2027-03-14');
  await editor.getByLabel('Event title').fill('Renamed weekly series');
  await editor.getByRole('button', { name: 'Save series', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Renamed weekly series', exact: true })).toBeVisible();
  const saved = await context.request.get(origin + '/api/v1/calendar/events/' + series.id);
  await expect(saved).toBeOK();
  expect(await saved.json()).toMatchObject({ icalendar: icalendar.replace('SUMMARY:Weekly', 'SUMMARY:Renamed weekly series') });
});

test('Agenda shows and sorts zoned events in the browser timezone', async ({ browser, origin }) => {
  const context = await newTestContext(browser, { timezoneId: 'America/Los_Angeles' });
  try {
    await post(context, origin, '/auth/setup', admin);
    const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' });
    await post(context, origin, '/calendar/events', {
      calendar_id: calendar.id, summary: 'Floating', start: '2027-03-14T09:00',
    });
    const icalendar = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Test//EN', 'BEGIN:VEVENT',
      'UID:zoned@example.test', 'DTSTAMP:20260101T000000Z', 'DTSTART:20270314T140000Z',
      'SUMMARY:Zoned', 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n');
    await post(context, origin, '/calendar/events', { calendar_id: calendar.id, icalendar });
    const page = await context.newPage();
    await page.goto(origin + '/calendar?view=agenda&date=2027-03-14');
    const events = page.locator('.agenda-events li');
    await expect(events.first().getByRole('button', { name: 'Zoned' })).toBeVisible();
    await expect(events.first().locator('time')).toHaveText('7 AM');
    await expect(events.nth(1).getByRole('button', { name: 'Floating' })).toBeVisible();
    await events.first().getByRole('button', { name: 'Zoned' }).click();
    await page.getByRole('button', { name: 'Edit event' }).click();
    await expect(page.getByLabel('Start', { exact: true })).toHaveValue('7:00 AM');
    await page.getByLabel('Event title').fill('Zoned meeting');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(events.first().getByRole('button', { name: 'Zoned meeting' })).toBeVisible();
  } finally {
    await context.close();
  }
});

test('authors and changes a recurring Calendar series from a later occurrence', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  await post(context, origin, '/calendars', { name: 'Personal' });
  await page.goto('/calendar?view=week&date=2027-03-15');
  await expect(page.getByRole('heading', { name: 'March 2027, Week' })).toBeVisible();
  await page.getByRole('button', { name: 'New event', exact: true }).click();
  const quick = page.getByRole('dialog', { name: 'New event' });
  await quick.getByLabel('Event title').fill('Studio hours');
  await quick.getByLabel('All day').check();
  await quick.getByRole('button', { name: 'More options' }).click();
  const options = page.getByRole('dialog', { name: 'Event options' });
  await options.getByRole('combobox', { name: 'Repeat', exact: true }).selectOption('custom');
  await options.getByLabel('Repeat every').fill('1');
  await options.getByRole('combobox', { name: 'Repeat unit', exact: true }).selectOption('weekly');
  await options.getByRole('checkbox', { name: 'Monday', exact: true }).check();
  await options.getByRole('checkbox', { name: 'Wednesday', exact: true }).check();
  await options.getByRole('combobox', { name: 'Repeat ends', exact: true }).selectOption('count');
  await options.getByLabel('Occurrence count').fill('3');
  await options.getByRole('button', { name: 'Save event' }).click();
  const occurrence = page.getByRole('button', { name: 'Studio hours', exact: true });
  await expect(occurrence).toHaveCount(2);
  await occurrence.nth(1).click();
  const details = page.getByRole('dialog', { name: 'Studio hours' });
  await expect(details.locator('time').first()).toHaveAttribute('datetime', '2027-03-17');
  await details.getByRole('button', { name: 'Edit event', exact: true }).click();
  const scope = page.getByRole('dialog', { name: 'Edit recurring event' });
  await scope.getByRole('radio', { name: 'Entire series' }).check();
  await scope.getByRole('button', { name: 'Continue' }).click();
  const editor = page.getByRole('dialog', { name: 'Edit series' });
  await expect(editor.getByTestId('calendar-event-start-date')).toHaveAttribute('data-value', '2027-03-15');
  await editor.getByRole('combobox', { name: 'Repeat', exact: true }).selectOption('daily');
  await editor.getByLabel('Occurrence count').fill('4');
  await editor.getByRole('button', { name: 'Save series', exact: true }).click();
  await expect(occurrence).toHaveCount(4);

  await occurrence.nth(3).click();
  await details.getByRole('button', { name: 'Move to Trash', exact: true }).click();
  const confirm = page.getByRole('dialog', { name: 'Move recurring event to Trash?' });
  await confirm.getByRole('radio', { name: 'Entire series' }).check();
  await expect(confirm.getByText('This moves every occurrence in the series to Trash for 30 days.')).toBeVisible();
  await confirm.getByRole('button', { name: 'Move to Trash', exact: true }).click();
  await expect(occurrence).toHaveCount(0);
});

test('changes and removes single and following Calendar occurrences', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' });
  await post(context, origin, '/calendar/events', {
    calendar_id: calendar.id, summary: 'Workshop', start: '2027-03-15',
    recurrence: { frequency: 'daily', count: 6 },
  });
  await page.goto('/calendar?view=week&date=2027-03-15');
  const workshop = page.getByRole('button', { name: 'Workshop', exact: true });
  await expect(workshop).toHaveCount(6);

  await workshop.nth(1).click();
  const details = page.getByRole('dialog', { name: 'Workshop', exact: true });
  await details.getByRole('button', { name: 'Edit event' }).click();
  const scope = page.getByRole('dialog', { name: 'Edit recurring event' });
  await expect(scope.getByRole('group', { name: 'Apply to' }).getByRole('radio')).toHaveCount(3);
  await expect(scope.getByRole('radio', { name: 'This occurrence', exact: true })).toBeChecked();
  await scope.getByRole('button', { name: 'Continue' }).click();
  const editor = page.getByRole('dialog', { name: 'Edit event', exact: true });
  await expect(editor.getByTestId('calendar-event-start-date')).toHaveAttribute('data-value', '2027-03-16');
  await expect(editor.getByRole('combobox', { name: 'Repeat', exact: true })).toHaveCount(0);
  await editor.getByLabel('Event title').fill('Workshop exception');
  await editor.getByRole('button', { name: 'Save event' }).click();
  const exception = page.getByRole('button', { name: 'Workshop exception', exact: true });
  await expect(exception).toHaveCount(1);
  await expect(workshop).toHaveCount(5);

  await workshop.nth(2).click();
  await details.getByRole('button', { name: 'Edit event' }).click();
  await scope.getByRole('radio', { name: 'This and following occurrences' }).check();
  await scope.getByRole('button', { name: 'Continue' }).click();
  await expect(editor.getByTestId('calendar-event-start-date')).toHaveAttribute('data-value', '2027-03-18');
  await editor.getByLabel('Event title').fill('Future workshop');
  await editor.getByRole('button', { name: 'Save event' }).click();
  const future = page.getByRole('button', { name: 'Future workshop', exact: true });
  await expect(future).toHaveCount(3);
  await expect(workshop).toHaveCount(2);
  await expect(exception).toHaveCount(1);

  const remove = page.getByRole('dialog', { name: 'Move recurring event to Trash?' });
  await exception.click();
  await page.getByRole('dialog', { name: 'Workshop exception' }).getByRole('button', { name: 'Move to Trash' }).click();
  await expect(remove.getByRole('radio', { name: 'This occurrence', exact: true })).toBeChecked();
  await remove.getByRole('button', { name: 'Move to Trash', exact: true }).click();
  await expect(exception).toHaveCount(0);

  await future.nth(1).click();
  await page.getByRole('dialog', { name: 'Future workshop' }).getByRole('button', { name: 'Move to Trash' }).click();
  await remove.getByRole('radio', { name: 'This and following occurrences' }).check();
  await remove.getByRole('button', { name: 'Move to Trash', exact: true }).click();
  await expect(future).toHaveCount(1);
  await expect(workshop).toHaveCount(2);
});

test('manages a read-only Calendar subscription from Sync & DAV', async ({ page, context, origin, dataDir }) => {
  await post(context, origin, '/auth/setup', admin);
  // The Workspace's starting Calendar is the only one a copy can go to.
  const listed = await (await context.request.get(origin + '/api/v1/calendars')).json() as { items: { id: string }[] };
  const local = listed.items[0]!;
  const feed = await post<{ id: string }>(context, origin, '/calendars', { name: 'Published schedule' });
  const event = await post<{ id: string }>(context, origin, '/calendar/events', {
    calendar_id: feed.id, summary: 'Community concert', start: '2027-03-14',
  });
  const connection = 'syn_01ab7736-a7a2-7000-8000-000000000003';
  // The HTTP suite uses a policy-checked in-process network fixture. Seed its
  // resulting storage state for native browser interaction with the binary.
  const database = new DatabaseSync(join(dataDir, 'outpost.db'));
  try {
    database.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE');
    database.prepare(`
      INSERT INTO sync_connections (id, workspace_id, kind, state)
      SELECT ?, workspace_id, 'ical_feed', 'ready' FROM calendars WHERE id = ?
    `).run(connection, feed.id);
    database.prepare(`
      INSERT INTO calendar_subscriptions (connection_id, origin, source_cipher)
      VALUES (?, 'https://calendar.example.test', '')
    `).run(connection);
    database.prepare('UPDATE calendars SET sync_connection_id = ?, read_only = TRUE, dav_exposed = FALSE WHERE id = ?')
      .run(connection, feed.id);
    database.exec('COMMIT');
  } finally {
    database.close();
  }

  await page.goto('/calendar?view=agenda&date=2027-03-14');
  const eventButton = page.getByRole('button', { name: 'Community concert', exact: true });
  await eventButton.click();
  const details = page.getByRole('dialog', { name: 'Community concert' });
  await expect(details.getByText('Published schedule · Read only')).toBeVisible();
  await expect(details.getByRole('button', { name: 'Edit event' })).toHaveCount(0);
  await expect(details.getByRole('button', { name: 'Move to Trash' })).toHaveCount(0);
  await details.getByRole('button', { name: 'More event actions' }).click();
  await page.getByRole('menuitem', { name: 'Copy to Calendar' }).click();
  const copy = page.getByRole('dialog', { name: 'Copy to Calendar' });
  await expect(copy.getByRole('combobox', { name: 'Calendar' })).toHaveValue(local.id);
  await expect(copy.getByRole('option')).toHaveText('Calendar');
  await copy.getByRole('button', { name: 'Copy to Calendar' }).click();
  await expect(eventButton).toHaveCount(2);

  // Healthy subscription shows a read-only lock icon and no sync status, Sync now, or warning icon.
  const calendarSidebar = page.getByTestId('pillar-sidebar');
  const feedRow = calendarSidebar.locator('.calendar-collection-row').filter({ hasText: 'Published schedule' });
  await expect(feedRow.getByRole('img', { name: 'Read only', exact: true })).toBeVisible();
  await expect(calendarSidebar.getByRole('button', { name: /Sync now/ })).toHaveCount(0);
  await expect(calendarSidebar.getByText(/Up to date|Read only/)).toHaveCount(0);
  await expect(calendarSidebar.getByRole('link', { name: /Sync needs attention/ })).toHaveCount(0);
  await expect(calendarSidebar.getByRole('button', { name: 'Manage calendars' })).toHaveCount(0);

  // When a subscription fails to sync, a warning icon on Subscriptions opens that subscription's Settings page.
  const errorDB = new DatabaseSync(join(dataDir, 'outpost.db'));
  try {
    errorDB.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE');
    errorDB.prepare("UPDATE sync_connections SET state = 'error' WHERE id = ?").run(connection);
    errorDB.exec('COMMIT');
  } finally {
    errorDB.close();
  }
  await page.reload();
  const subWarning = calendarSidebar.getByRole('link', { name: 'Sync needs attention for Published schedule' });
  await expect(subWarning).toBeVisible();
  await subWarning.click();
  await expect(page).toHaveURL(new RegExp('/settings/calendar-contacts/' + connection + '$'));

  // Restore healthy state for the remaining Settings assertions.
  const readyDB = new DatabaseSync(join(dataDir, 'outpost.db'));
  try {
    readyDB.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE');
    readyDB.prepare("UPDATE sync_connections SET state = 'ready' WHERE id = ?").run(connection);
    readyDB.exec('COMMIT');
  } finally {
    readyDB.close();
  }
  await page.getByTestId('sync-back').click();
  await expect(page.getByRole('heading', { name: 'Calendar & Contacts' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'See your app passwords' })).toBeVisible();
  await expect(page.getByText('Server URL', { exact: true })).toBeVisible();
  await expect(page.getByRole('list', { name: 'Calendar subscriptions' }).getByRole('link', { name: 'Published schedule' })).toBeVisible();
  const subscribe = await openSubscribeToCalendar(page);
  await subscribe.getByLabel('iCalendar feed URL').fill(origin + '/fixture.ics');
  await subscribe.getByRole('button', { name: 'Test URL' }).click();
  await expect(subscribe.getByRole('alert')).toContainText('blocked by the Instance outbound policy');
  await subscribe.getByRole('button', { name: 'Close' }).click();

  const saved = await openCalendarConnection(page, 'Published schedule');
  await expect(saved.getByText('Up to date')).toBeVisible();
  // The seeded subscription has no readable feed URL, as after Master Key recovery.
  await expect(saved.getByRole('button', { name: 'Sync now for Published schedule' })).toHaveCount(0);
  const disconnect = saved.getByRole('button', { name: 'Disconnect', exact: true });
  await disconnect.click();
  const confirmation = page.getByRole('dialog', { name: 'Disconnect Published schedule?' });
  await expect(confirmation.getByText('1 event affected')).toBeVisible();
  await expect(confirmation.getByRole('radio', { name: 'Remove synced copies from Outpost' })).toBeChecked();
  await expect(confirmation.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(disconnect).toBeFocused();
  await disconnect.click();
  await confirmation.getByRole('button', { name: 'Cancel' }).click();
  await expect(confirmation).toHaveCount(0);
  await expect(disconnect).toBeFocused();

  await disconnect.click();
  await confirmation.getByRole('radio', { name: 'Keep as a local Calendar' }).check();
  await confirmation.getByRole('button', { name: 'Disconnect', exact: true }).click();
  await expect(saved).toHaveCount(0);
  // The page is gone, so the list comes back with a toast.
  await expect(page).toHaveURL(/\/settings\/calendar-contacts$/);
  await expect(page.getByTestId('toast').filter({ hasText: 'Disconnected Published schedule. Kept 1 event as a local Calendar.' })).toBeVisible();
  await expect(page.getByTestId('sync-empty')).toBeVisible();
  await page.goto('/calendar?view=agenda&date=2027-03-14');
  const response = await context.request.get(origin + '/api/v1/calendar/events/' + event.id);
  await expect(response).toBeOK();
  await page.getByRole('button', { name: 'Community concert', exact: true }).first().click();
  await expect(page.getByRole('dialog').getByRole('button', { name: 'Edit event' })).toBeVisible();
});

test('searches Calendar immediately, opens a moved occurrence, and restores the prior view', async ({ page, context, origin, browser, dataDir }) => {
  await post(context, origin, '/auth/setup', admin);
  await post(context, origin, '/admin/users', regularUser);
  const adminWorkspace = (await profile(page)).workspace_id;
  const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Studio' });
  const otherCalendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' });
  const userContext = await newTestContext(browser, { baseURL: origin, serviceWorkers: 'block' });
  let otherEvent: { id: string };
  let otherWorkspace: string;
  try {
    await post(userContext, origin, '/auth/login', { identifier: regularUser.email, password: regularUser.password });
    const userPage = await userContext.newPage();
    otherWorkspace = (await profile(userPage)).workspace_id;
    const privateCalendar = await post<{ id: string }>(userContext, origin, '/calendars', { name: 'Private collection' });
    otherEvent = await post(userContext, origin, '/calendar/events', {
      calendar_id: privateCalendar.id, start: '2027-03-22', summary: 'Café private entry',
    });
  } finally {
    await userContext.close();
  }

  await page.goto('/calendar?view=month&date=2027-03-15');
  await expect(page.getByRole('button', { name: 'Month', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: 'New event', exact: true }).click();
  const quick = page.getByRole('dialog', { name: 'New event' });
  await quick.getByLabel('Event title').fill('Café local session');
  await quick.getByRole('combobox', { name: 'Calendar', exact: true }).selectOption(calendar.id);
  await quick.getByRole('button', { name: 'Save event' }).click();
  await expect(quick).toHaveCount(0);
  await page.keyboard.press('/');
  const input = page.getByTestId('header-search-input');
  await expect(input).toBeFocused();
  await expect(page.getByTestId('header-search-scope')).toContainText('in:calendar');
  await input.fill('cafe');
  await input.press('Enter');
  const search = page.getByRole('region', { name: 'Matching events' });
  const live = search.getByRole('button', { name: /Café local session/ });
  await expect(live.locator('mark')).toHaveText('Café');
  await expect(search.getByRole('button', { name: /Café private entry/ })).toHaveCount(0);

  // Filters sit behind a button and show as chips once set.
  const calendarFilter = search.getByRole('combobox', { name: 'Calendar', exact: true });
  await expect(calendarFilter).toHaveCount(0);
  await search.getByRole('button', { name: 'Filter' }).click();
  await calendarFilter.selectOption(otherCalendar.id);
  await expect(search.getByText('No matching events')).toBeVisible();
  await expect(search.getByRole('button', { name: 'Remove filter: Personal' })).toBeVisible();
  await calendarFilter.selectOption(calendar.id);
  await expect(live).toBeVisible();

  const icalendar = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Outpost Test//EN',
    'BEGIN:VEVENT', 'UID:studio-search', 'DTSTAMP:20260101T000000Z', 'DTSTART;VALUE=DATE:20270314',
    'RRULE:FREQ=WEEKLY;COUNT=3', 'SUMMARY:Studio booking', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:studio-search', 'DTSTAMP:20260101T000000Z', 'RECURRENCE-ID;VALUE=DATE:20270321',
    'DTSTART;VALUE=DATE:20270322', 'SUMMARY:Moved studio booking', 'LOCATION:Print shop',
    'DESCRIPTION:🌲 <strong>Hazelnut</strong>', 'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n');
  const event = await post<{ id: string }>(context, origin, '/calendar/events', { calendar_id: calendar.id, icalendar });
  await input.fill('studio booking');
  await pickDate(search.getByTestId('calendar-search-from'), '2027-03-22');
  await pickDate(search.getByTestId('calendar-search-through'), '2027-03-22');
  await expect(search.getByRole('button', { name: 'Remove filter: Mon, Mar 22' })).toBeVisible();
  await expect(search.getByRole('list', { name: 'Matching events' }).getByRole('listitem')).toHaveCount(1);
  await search.getByRole('button', { name: 'Remove filter: Mon, Mar 22' }).click();
  await search.getByRole('button', { name: 'Remove filter: Studio' }).click();
  await expect(search.getByRole('button', { name: 'Remove filter: Studio' })).toHaveCount(0);
  await input.fill('hazelnut');
  const row = search.getByRole('listitem').filter({ hasText: 'Moved studio booking' });
  await expect(row.locator('mark')).toHaveText('Hazelnut');
  await expect(row.locator('strong')).toHaveCount(0);
  await expect(row).toContainText('<strong>Hazelnut</strong>');
  // Every result shows its weekday, date and time.
  const result = row.getByRole('button', { name: /Moved studio booking/ });
  await expect(result).toContainText(/Mon, Mar 22(, 2027)? · All day/);

  // Picking a result moves the grid to it and selects it; the results stay.
  await result.click();
  const card = page.locator('.calendar-event[data-selected]');
  await expect(card).toHaveCount(1);
  await expect(card).toContainText('Moved studio booking');
  await expect(result).toHaveAttribute('aria-current', 'true');
  await expect(result).toBeFocused();
  await expect(page).toHaveURL((url) => url.searchParams.get('date') === '2027-03-22');
  await card.click();
  const details = page.getByRole('dialog', { name: 'Moved studio booking' });
  await expect(details.getByText('Print shop')).toBeVisible();
  await expect(details.locator('time').first()).toHaveAttribute('datetime', '2027-03-22');
  await page.keyboard.press('Escape');
  await expect(details).toHaveCount(0);
  await expect(search).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(search).toHaveCount(0);
  await expect(input).toHaveValue('');
  await expect(page.getByRole('button', { name: 'Month', exact: true })).toHaveAttribute('aria-pressed', 'true');

  await page.goto('/notes');
  const dropdown = page.getByTestId('header-search-dropdown');
  const paletteInput = page.getByTestId('header-search-input');
  const openPalette = () => paletteInput.click();
  await openPalette();
  await paletteInput.fill('calendar:hazelnut');
  const paletteResult = dropdown.getByRole('option', { name: /Moved studio booking/ });
  await paletteResult.click();
  await expect(details.getByText('Print shop')).toBeVisible();
  await page.keyboard.press('Escape');
  await openPalette();
  await paletteInput.fill('calendar:hazelnut');
  await dropdown.getByRole('option', { name: 'See all in Calendar' }).click();
  await expect(input).toHaveValue('hazelnut');
  await expect(result).toBeVisible();
  await page.keyboard.press('Escape');

  // Give each event the other Workspace's FTS token. Both rows match only
  // one of the two scope checks for the current authenticated account.
  const database = new DatabaseSync(join(dataDir, 'outpost.db'));
  try {
    database.exec('PRAGMA busy_timeout=2000');
    const token = (workspace: string) => 'ws' + Buffer.from(workspace).toString('hex');
    const setToken = database.prepare('UPDATE calendar_fts SET ws_token = ? WHERE event_id = ?');
    setToken.run(token(otherWorkspace), event.id);
    setToken.run(token(adminWorkspace), otherEvent.id);
  } finally {
    database.close();
  }
  await page.reload();
  await openPalette();
  await paletteInput.fill('calendar:hazelnut');
  await expect(dropdown.getByText('No matches')).toBeVisible();
  await paletteInput.fill('calendar:cafe');
  await expect(dropdown.getByRole('option', { name: /Café local session/ })).toBeVisible();
  await expect(dropdown.getByRole('option', { name: /Café private entry/ })).toHaveCount(0);
});

test('names the period in one toolbar row, flags another time zone, and moves around by key', async ({ browser, origin }) => {
  const context = await newTestContext(browser, { timezoneId: 'America/Los_Angeles', viewport: { width: 1440, height: 900 } });
  try {
    await post(context, origin, '/auth/setup', admin);
    await post(context, origin, '/calendars', { name: 'Personal' });
    const page = await context.newPage();
    await page.clock.setFixedTime(new Date('2026-12-01T18:00:00Z'));
    await page.goto(origin + '/calendar?view=week&date=2026-12-01');
    const toolbar = page.locator('.calendar-toolbar');
    const title = toolbar.getByRole('heading', { level: 2 });

    // A week across two months names both; the title shares its row with Today.
    await expect(title).toHaveAccessibleName('Nov 29 – Dec 5, Week');
    const [titleBox, todayBox] = await Promise.all([title.boundingBox(), toolbar.getByRole('button', { name: 'Today' }).boundingBox()]);
    expect(titleBox!.y).toBeLessThan(todayBox!.y + todayBox!.height);
    expect(todayBox!.y).toBeLessThan(titleBox!.y + titleBox!.height);
    // The browser's own zone needs no badge.
    await expect(page.locator('.calendar-zone-badge')).toHaveCount(0);

    await page.keyboard.press('m');
    await expect(title).toHaveAccessibleName('December 2026, Month');
    await page.keyboard.press('ArrowRight');
    await expect(title).toHaveAccessibleName('January 2027, Month');
    await page.keyboard.press('d');
    await expect(title).toHaveAccessibleName('January 1, 2027, Day');
    await page.keyboard.press('t');
    await expect(title).toHaveAccessibleName('December 1, 2026, Day');
    await page.keyboard.press('ArrowLeft');
    await expect(title).toHaveAccessibleName('November 30, 2026, Day');
    await page.keyboard.press('w');
    await expect(title).toHaveAccessibleName('Nov 29 – Dec 5, Week');

    // N starts an event and / opens search.
    await page.keyboard.press('n');
    const create = page.getByRole('dialog', { name: 'New event' });
    await expect(create).toBeVisible();
    await create.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(create).toHaveCount(0);
    await page.keyboard.press('/');
    await expect(page.getByTestId('header-search-input')).toBeFocused();
    await expect(page.getByTestId('header-search-scope')).toContainText('in:calendar');
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('header-search-input')).not.toBeFocused();

    // Every Calendar key is in the shortcuts help.
    await page.keyboard.press('?');
    const help = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
    for (const label of ['New event', 'Today', 'Previous period', 'Next period', 'Day view', 'Week view', 'Month view', 'Agenda view', 'Move to Trash', 'Focus filter']) {
      await expect(help.getByText(label, { exact: true })).toBeVisible();
    }
    await page.keyboard.press('Escape');
    await expect(help).toHaveCount(0);

    // A Calendar zone other than the browser's shows as a small badge, and Date format updates period titles.
    await openDateTimeSettings(page, origin);
    await selectTimeZone(page, 'Asia/Tokyo', /Japan Standard Time — Tokyo/);
    await expect(page.locator('#date-time-zone .saved-mark-text')).toBeVisible();
    const savedDateFormat = page.waitForResponse((r) => r.url().endsWith('/api/v1/me/preferences') && r.request().method() === 'PATCH' && r.ok());
    await page.getByRole('combobox', { name: 'Date format', exact: true }).selectOption('dmy');
    await savedDateFormat;
    await page.goBack();
    const badge = toolbar.locator('.calendar-zone-badge');
    await expect(badge).toHaveText(/GMT\+9/);
    await expect(badge).toHaveAttribute('title', /Tokyo/);
    await expect(title).toHaveAccessibleName('29 Nov – 5 Dec, Week');
  } finally {
    await context.close();
  }
});

// Seeds a Work calendar with a standup entered once a day, a weekly series and
// a one-off match, all in UTC.
async function seedStandups(context: Parameters<typeof post>[0], origin: string) {
  await post(context, origin, '/auth/setup', admin);
  const preferencesURL = origin + '/api/v1/me/preferences';
  const preferences = await context.request.get(preferencesURL);
  await expect(await context.request.patch(preferencesURL, {
    headers: { Origin: origin, 'If-Match': preferences.headers().etag! },
    data: { calendar_timezone: 'UTC' },
  })).toBeOK();
  const work = await post<{ id: string }>(context, origin, '/calendars', { name: 'Work' });
  for (const day of ['04', '05', '06', '07', '08']) {
    await post(context, origin, '/calendar/events', {
      calendar_id: work.id, summary: 'Team standup', start: `2027-01-${day}T09:00:00`, end: `2027-01-${day}T09:15:00`, timezone: 'UTC',
    });
  }
  await post(context, origin, '/calendar/events', {
    calendar_id: work.id, summary: 'Standup retro', start: '2027-01-06T15:00:00', end: '2027-01-06T16:00:00', timezone: 'UTC',
  });
}

test('finds an event from Workspace search and keeps the results open beside the week', async ({ page, context, origin }) => {
  await seedStandups(context, origin);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/calendar?view=week&date=2026-12-06');
  await expect(page.getByRole('button', { name: 'Week', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('/');
  const input = page.getByTestId('header-search-input');
  await expect(input).toBeFocused();
  await expect(page.getByTestId('header-search-scope')).toContainText('in:calendar');
  await input.fill('standup');
  await input.press('Enter');
  const results = page.getByRole('region', { name: 'Matching events' });
  const list = results.getByRole('list', { name: 'Matching events' });

  // Five standups collapse into one row that opens to their dates.
  await expect(list.locator(':scope > li')).toHaveCount(2);
  const series = list.locator(':scope > li').filter({ hasText: 'Team standup' });
  await expect(series).toContainText(/Weekdays 9\sAM · next \w{3}, Jan \d/);
  const expand = series.getByRole('button', { name: 'Show all 5 dates' });
  await expect(expand).toBeVisible();
  // The panel floats over the grid: opening it leaves the week as wide as before.
  const grid = page.locator('.calendar-time-scroll');
  const gridBox = await grid.boundingBox();
  await page.keyboard.press('Escape');
  await expect(results).toHaveCount(0);
  await expect.poll(async () => (await grid.boundingBox())?.width).toBe(gridBox!.width);
  await searchIn(page, 'calendar', 'standup');
  await expect(results).toBeVisible();
  await expand.click();
  await expect(series.getByRole('button', { name: 'Hide dates' })).toHaveAttribute('aria-expanded', 'true');
  const dates = series.getByRole('list', { name: 'Dates of Team standup' }).getByRole('button');
  await expect(dates).toHaveCount(5);
  // Every row shows a time.
  for (const row of await dates.all()) await expect(row).toContainText(/9\sAM/);
  await expect(list.getByRole('button', { name: /Standup retro/ })).toContainText(/Wed, Jan 6, 2027 · 3\sPM/);

  // Picking one moves the week to it and selects it; the results stay open.
  const wednesday = dates.filter({ hasText: 'Jan 6' });
  await wednesday.click();
  await expect(page).toHaveURL((url) => url.searchParams.get('date') === '2027-01-06' && url.searchParams.get('view') === 'week');
  const selected = page.getByRole('region', { name: 'Timed events' }).locator('.calendar-event[data-selected]');
  await expect(selected).toHaveCount(1);
  await expect(selected).toContainText('Team standup');
  await expect(selected).toHaveAttribute('aria-description', /Wednesday|Jan 6|6 Jan/);
  await expect(results).toBeVisible();
  await expect(wednesday).toHaveAttribute('aria-current', 'true');
  await expect(wednesday).toBeFocused();
  // The selected card is in full view and not under the panel, which floats on
  // whichever side leaves it clear.
  await expect(selected).toBeInViewport({ ratio: 1 });
  // Titles wrap at spaces only, never inside a word.
  await expect(selected.locator('.calendar-event-title')).toHaveCSS('overflow-wrap', 'normal');
  await expect(selected.locator('.calendar-event-title')).toHaveCSS('word-break', 'normal');
  await expect.poll(async () => {
    const card = (await selected.boundingBox())!;
    const panel = (await results.boundingBox())!;
    return card.x + card.width <= panel.x || card.x >= panel.x + panel.width;
  }).toBe(true);

  // The next match is one key away.
  await page.keyboard.press('ArrowDown');
  const thursday = dates.filter({ hasText: 'Jan 7' });
  await expect(thursday).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(thursday).toHaveAttribute('aria-current', 'true');
  await expect(selected).toHaveCount(1);
  await expect(selected).toHaveAttribute('aria-description', /Thursday|Jan 7|7 Jan/);

  // Escape closes the results and keeps the week.
  await page.keyboard.press('Escape');
  await expect(results).toHaveCount(0);
  await expect(page).toHaveURL((url) => url.searchParams.get('date') === '2027-01-07');
  await searchIn(page, 'calendar', 'standup');
  await expect(results).toBeVisible();

  // Showing the dates leaves the panel where it is, clear of the picked event:
  // it stops above it and scrolls inside.
  const panelX = (await results.boundingBox())!.x;
  await series.getByRole('button', { name: 'Show all 5 dates' }).click();
  await expect(dates).toHaveCount(5);
  await expect.poll(async () => (await results.boundingBox())!.x).toBe(panelX);
  await expect.poll(async () => {
    const card = (await selected.boundingBox())!;
    const panel = (await results.boundingBox())!;
    return card.x + card.width <= panel.x || card.x >= panel.x + panel.width || card.y >= panel.y + panel.height;
  }).toBe(true);
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  // Touches through the DevTools protocol, so the page gets real touch and
  // pointer events: a tap, a held finger, or a sideways swipe.
  async function finger(page: Page, x: number, y: number) {
    const cdp = await page.context().newCDPSession(page);
    const point = (dx: number) => [{ x: x + dx, y, id: 1 }];
    return {
      down: () => cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: point(0) }),
      move: (dx: number) => cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: point(dx) }),
      up: () => cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }),
    };
  }

  // A point at the given time in a day's column, scrolled into view first.
  async function slot(page: Page, day: string, minutes: number) {
    const column = page.getByRole('group', { name: day });
    const height = (await column.boundingBox())!.height;
    await page.locator('.calendar-time-scroll').evaluate((element, top) => { element.scrollTop = top; }, (minutes - 60) * height / 1440);
    await expect.poll(async () => (await column.boundingBox())!.y + minutes * height / 1440).toBeLessThan(600);
    // Wait for any scroll-driven phone header transition to finish before measuring column y.
    await page.evaluate(async () => {
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      const header = document.querySelector<HTMLElement>('.workspace-header');
      if (header) {
        await Promise.all(header.getAnimations().map((animation) => animation.finished.catch(() => {})));
      }
    });
    const box = (await column.boundingBox())!;
    return { x: box.x + box.width / 2, y: box.y + minutes * box.height / 1440 + 4 };
  }

  test('fits one header row and puts every view two taps away', async ({ page, context, origin }) => {
    await seedStandups(context, origin);
    await page.goto('/calendar?date=2027-01-04');
    await expect(page.getByRole('heading', { name: /, Agenda$/ })).toBeAttached();
    await expect(page.getByTestId('sidebar-toggle')).toHaveCount(0);

    // The first event shows near the top of the screen, right below the 56px Workspace Header and toolbar.
    const first = page.locator('.calendar-agenda .calendar-event').first();
    await expect(first).toBeVisible();
    await expect(first).toContainText('Team standup');
    await expect.poll(async () => (await first.boundingBox())?.y ?? Number.POSITIVE_INFINITY).toBeLessThan(844 / 4 + 16);

    // Month, Today and the view button share one row.
    const month = page.getByRole('button', { name: /show month and calendars$/ });
    const row = await Promise.all([month, page.getByRole('button', { name: 'Today', exact: true }),
      page.getByRole('button', { name: 'View: Agenda' })]
      .map(async (control) => (await control.boundingBox())!));
    for (const box of row) {
      expect(Math.abs(box.y + box.height / 2 - (row[0]!.y + row[0]!.height / 2))).toBeLessThan(4);
      expect(box.x + box.width).toBeLessThanOrEqual(390);
    }

    for (const [name, heading, param] of [['Day', 'Day', 'day'], ['3 days', '3 days', '3day'], ['Month', 'Month', 'month'], ['Agenda', 'Agenda', 'agenda']] as const) {
      await page.getByRole('button', { name: /^View: / }).click();
      await page.getByRole('menuitemradio', { name, exact: true }).click();
      await expect(page.getByRole('heading', { name: new RegExp(', ' + heading + '$') })).toBeAttached();
      await expect(page).toHaveURL((url) => url.searchParams.get('view') === param);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    }
    await page.getByRole('button', { name: /^View: / }).click();
    await page.getByRole('menuitemradio', { name: '3 days', exact: true }).click();
    await expect(page.getByRole('group', { name: 'Wednesday, January 6, 2027' })).toBeVisible();
    await expect(page.getByRole('group', { name: 'Thursday, January 7, 2027' })).toHaveCount(0);

    // The month button opens the mini month and the calendars in a sheet.
    await month.click();
    const sheet = page.getByRole('dialog', { name: 'Calendars' });
    await expect(sheet.getByRole('checkbox', { name: 'Show Work' })).toBeChecked();
    await expect(sheet.getByRole('heading', { name: 'From apps', exact: true })).toBeVisible();
    await expect(sheet.getByRole('button', { name: 'Manage calendars' })).toHaveCount(0);
    await expect(sheet.getByTestId('calendar-settings-link')).toHaveAttribute('href', '/settings/calendar');
    await sheet.getByRole('button', { name: 'Friday, January 8, 2027' }).click();
    await expect(sheet).toHaveCount(0);
    await expect(page).toHaveURL((url) => url.searchParams.get('date') === '2027-01-08');
    await expect(month).toBeFocused();

    // Phone search runs through the Workspace Header trigger and jumps to the matching event.
    await searchIn(page, 'calendar', 'retro');
    const searchResults = page.getByRole('region', { name: 'Matching events' });
    const retro = searchResults.getByRole('button', { name: /Standup retro/ });
    await expect(retro).toContainText(/3\sPM/);
    await retro.click();
    await expect(page).toHaveURL((url) => url.searchParams.get('date') === '2027-01-06');
    await expect(page.locator('.calendar-event[data-selected]')).toContainText('Standup retro');
  });

  test('creates from the floating button and from a held time slot, never from a tap', async ({ page, context, origin }) => {
    await seedStandups(context, origin);
    await page.clock.setFixedTime(new Date('2027-01-05T10:20:00Z'));
    await page.goto('/calendar?view=day&date=2027-01-05');
    await expect(page.getByRole('heading', { name: /, Day$/ })).toBeAttached();

    // The grid fills down to the tab bar, and New event sits in the Workspace Header.
    const tabs = (await page.locator('.rail-pillars').boundingBox())!;
    const grid = (await page.locator('.calendar-time-scroll').boundingBox())!;
    expect(Math.abs(grid.y + grid.height - tabs.y)).toBeLessThan(2);
    const add = page.getByRole('button', { name: 'New event', exact: true });
    const addBox = (await add.boundingBox())!;
    expect(addBox.y).toBeGreaterThanOrEqual(0);
    expect(addBox.y + addBox.height).toBeLessThanOrEqual(grid.y);
    expect(addBox.x + addBox.width).toBeLessThanOrEqual(390);

    // It opens the short create sheet at the next round hour, one hour long.
    await add.click();
    const quick = page.getByTestId('calendar-quick-create');
    await expect(quick.getByLabel('Event title')).toBeFocused();
    const quickDate = quick.getByTestId('calendar-quick-date');
    await expect(quickDate).toHaveAttribute('data-value', '2027-01-05');
    await expect(quickDate).toContainText('Jan 5, 2027');
    const start = quick.getByRole('combobox', { name: 'Start', exact: true });
    const end = quick.getByRole('combobox', { name: 'End', exact: true });
    await expect(start).toHaveValue(/^11:00\sAM$/);
    await expect(end).toHaveValue(/^12:00\sPM$/);
    const [startBox, endBox] = [(await start.boundingBox())!, (await end.boundingBox())!];
    expect(Math.abs(startBox.y - endBox.y)).toBeLessThan(2);
    await expect(quick.locator('.calendar-quick-calendar select')).toBeVisible();
    await expect(quick.getByRole('checkbox', { name: 'All day' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(quick).toHaveCount(0);

    // A tap on an empty slot does nothing; holding a finger there creates.
    const tap = await slot(page, 'Tuesday, January 5, 2027', 13 * 60);
    const tapFinger = await finger(page, tap.x, tap.y);
    await tapFinger.down();
    await tapFinger.up();
    const hold = await slot(page, 'Tuesday, January 5, 2027', 14 * 60);
    const holdFinger = await finger(page, hold.x, hold.y);
    await holdFinger.down();
    // The same sheet opens from the held slot.
    await expect(quick).toBeVisible();
    await holdFinger.up();
    await expect(quick.getByRole('combobox', { name: 'Start' })).toHaveValue(/^2:00\sPM$/);
    await quick.getByLabel('Event title').fill('Dentist');
    const save = quick.getByRole('button', { name: 'Save', exact: true });
    const box = (await save.boundingBox())!;
    expect(box.y + box.height).toBeLessThanOrEqual(844);
    await save.click();
    await expect(quick).toHaveCount(0);
    await expect(page.locator('.calendar-time-column .calendar-event', { hasText: 'Dentist' })).toBeVisible();
    await expect(page.locator('.calendar-time-column .calendar-event')).toHaveCount(2);

    // An event opens in a bottom sheet.
    await page.locator('.calendar-time-column .calendar-event', { hasText: 'Dentist' }).click();
    const details = page.getByRole('dialog', { name: 'Dentist' });
    await expect(details.getByRole('button', { name: 'Edit event' })).toBeVisible();
    const detailsBox = (await details.boundingBox())!;
    expect(Math.round(detailsBox.y + detailsBox.height)).toBe(844);
    await details.getByRole('button', { name: 'Close' }).click();
    await expect(details).toHaveCount(0);
  });

  test('reads the agenda, a picked month day and short cards at a glance', async ({ page, context, origin }) => {
    await seedStandups(context, origin);
    await page.clock.setFixedTime(new Date('2027-01-05T08:00:00Z'));

    // Agenda: today is marked, headings drop this year, times are compact.
    await page.goto('/calendar?view=agenda&date=2027-01-04');
    const today = page.locator('.calendar-agenda h3[aria-current="date"]');
    await expect(today).toHaveText('TodayTuesday, January 5');
    await expect(page.locator('.calendar-agenda h3')).toHaveCount(5);
    await expect(page.locator('.calendar-agenda h3').first()).toHaveText('Monday, January 4');
    await expect(page.locator('.agenda-events li > time').first()).toHaveText('9–9:15 AM');
    await expect(page.getByTestId('header-search-trigger')).toBeVisible();

    // Month: tapping a day lists its events in full under the grid.
    await page.goto('/calendar?view=month&date=2027-01-05');
    await page.getByRole('button', { name: 'Wednesday, January 6, 2027' }).click();
    await expect(page).toHaveURL((url) => url.searchParams.get('date') === '2027-01-06');
    await expect(page.getByRole('button', { name: 'Wednesday, January 6, 2027' })).toHaveAttribute('aria-pressed', 'true');
    const picked = page.getByRole('region', { name: 'Events on Wednesday, January 6, 2027' });
    await expect(picked.getByRole('button', { name: 'Standup retro' })).toBeVisible();
    await expect(picked.locator('li', { hasText: 'Standup retro' }).locator('> time')).toHaveText('3–4 PM');
    // The tapped day's list comes into view, and the grid shows a bar per event, not cut-off titles.
    await expect(picked).toBeInViewport();
    await expect(page.locator('.calendar-month-grid .calendar-event')).toHaveCount(0);
    const wednesday = page.getByRole('group', { name: 'Wednesday, January 6, 2027' });
    await expect(wednesday.locator('.calendar-month-mark')).toHaveCount(2);
    await expect(page.getByRole('button', { name: 'Wednesday, January 6, 2027' })).toHaveAttribute('aria-description', '2 events');
    // A filled circle marks today, as on the Day and 3-day headings; a ring marks the picked day.
    const todayButton = page.getByRole('button', { name: 'Tuesday, January 5, 2027' });
    await expect(todayButton).toHaveAttribute('aria-current', 'date');
    const fill = (locator: typeof todayButton) => locator.evaluate((element) => getComputedStyle(element).backgroundColor);
    const todayFill = await fill(todayButton);
    expect(todayFill).not.toBe('rgba(0, 0, 0, 0)');
    expect(await fill(page.getByRole('button', { name: 'Wednesday, January 6, 2027' }))).not.toBe(todayFill);
    for (const title of await picked.locator('.calendar-event-title').all()) {
      expect(await title.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    }

    // Day: a 15-minute card shows its title on one line with nothing clipped.
    await page.goto('/calendar?view=day&date=2027-01-05');
    const standup = page.locator('.calendar-time-column .calendar-event', { hasText: 'Team standup' });
    await expect(standup).toHaveAttribute('data-short', 'true');
    const title = standup.locator('.calendar-event-title');
    await expect(title).toHaveCSS('white-space', 'nowrap');
    expect(await standup.evaluate((card) => card.scrollHeight <= card.clientHeight + 1)).toBe(true);
    await expect(page.locator('.calendar-hour-label').getByText('9 AM', { exact: true })).toHaveCount(1);
    // Scrolled to the end, the last hour sits clear of the bottom tab bar,
    // and the day runs to the right edge.
    const scroller = page.locator('.calendar-time-scroll');
    await scroller.evaluate((element) => { element.scrollTop = element.scrollHeight; });
    const lastHour = page.locator('.calendar-hour-label').last();
    await expect.poll(async () => {
      const hour = (await lastHour.boundingBox())!;
      const tabs = (await page.locator('.rail-pillars').boundingBox())!;
      return hour.y + hour.height <= tabs.y;
    }).toBe(true);
    const column = (await page.locator('.calendar-time-column').last().boundingBox())!;
    expect(Math.round(column.x + column.width)).toBeGreaterThanOrEqual(389);
  });

  test('swipes sideways to the next and previous period', async ({ page, context, origin }) => {
    await seedStandups(context, origin);
    await page.goto('/calendar?view=day&date=2027-01-05');
    await expect(page.getByRole('group', { name: 'Tuesday, January 5, 2027' })).toBeVisible();
    const grid = (await page.locator('.calendar-time-scroll').boundingBox())!;
    const y = grid.y + grid.height / 2;
    const swipe = await finger(page, 300, y);
    await swipe.down();
    await swipe.move(-100);
    await swipe.move(-200);
    await swipe.up();
    await expect(page).toHaveURL((url) => url.searchParams.get('date') === '2027-01-06');
    await expect(page.getByRole('group', { name: 'Wednesday, January 6, 2027' })).toBeVisible();
    // The finger moved, so the slot under it made no event.
    await expect(page.getByTestId('calendar-quick-create')).toHaveCount(0);

    const back = await finger(page, 90, y);
    await back.down();
    await back.move(100);
    await back.move(200);
    await back.up();
    await expect(page).toHaveURL((url) => url.searchParams.get('date') === '2027-01-05');
  });

  test('steps one day on Month agenda swipe across month boundaries, keeps MonthGrid month swipe, and snaps active view re-tap to today', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/setup', admin);
    await setPreferences(context, origin, { calendar_timezone: 'UTC' });
    const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' });
    for (const [summary, start, end] of [
      ['March Finale', '2027-03-31T10:00:00', '2027-03-31T11:00:00'],
      ['April Launch', '2027-04-01T14:00:00', '2027-04-01T15:00:00'],
    ] as const) {
      await post(context, origin, '/calendar/events', {
        calendar_id: calendar.id, summary, start, end, timezone: 'UTC',
      });
    }

    await page.clock.setFixedTime(new Date('2027-03-14T12:00:00Z'));
    await page.goto('/calendar?view=month&date=2027-03-31');

    const monthGrid = page.locator('.calendar-month-grid');
    const monthAgenda = page.locator('.calendar-month-agenda');
    await expect(monthGrid).toBeVisible();
    await expect(monthAgenda).toBeVisible();
    await expect(monthAgenda.getByRole('button', { name: 'March Finale' })).toBeVisible();

    // Split layout keeps .calendar-month-agenda below <MonthGrid>.
    let gridBox: Awaited<ReturnType<typeof monthGrid.boundingBox>> = null;
    let agendaBox: Awaited<ReturnType<typeof monthAgenda.boundingBox>> = null;
    await expect.poll(async () => {
      [gridBox, agendaBox] = await Promise.all([monthGrid.boundingBox(), monthAgenda.boundingBox()]);
      return Boolean(gridBox && agendaBox);
    }).toBe(true);
    expect(agendaBox!.y).toBeGreaterThanOrEqual(gridBox!.y + gridBox!.height - 1);

    // Horizontal swipe LEFT inside .calendar-month-agenda steps +1 day across March -> April.
    const agendaSwipeY = agendaBox!.y + Math.min(36, agendaBox!.height / 2);
    const swipeNextDay = await finger(page, 310, agendaSwipeY);
    await swipeNextDay.down();
    await swipeNextDay.move(-100);
    await swipeNextDay.move(-190);
    await swipeNextDay.up();
    await expect(page).toHaveURL((url) => url.searchParams.get('date') === '2027-04-01');
    await expect(page.getByRole('button', { name: /April 2027, show month and calendars$/ })).toBeVisible();
    await expect(monthGrid.getByRole('button', { name: 'Thursday, April 1, 2027' })).toHaveAttribute('aria-pressed', 'true');
    await expect(monthAgenda.getByRole('button', { name: 'April Launch' })).toBeVisible();

    // Horizontal swipe RIGHT inside .calendar-month-agenda steps -1 day back across April -> March.
    const swipePrevDay = await finger(page, 80, agendaSwipeY);
    await swipePrevDay.down();
    await swipePrevDay.move(100);
    await swipePrevDay.move(190);
    await swipePrevDay.up();
    await expect(page).toHaveURL((url) => url.searchParams.get('date') === '2027-03-31');
    await expect(page.getByRole('button', { name: /March 2027, show month and calendars$/ })).toBeVisible();
    await expect(monthAgenda.getByRole('button', { name: 'March Finale' })).toBeVisible();

    // Horizontal swipe LEFT on <MonthGrid> itself keeps month-level stepping (March -> April).
    const gridSwipeY = gridBox!.y + gridBox!.height / 2;
    const swipeNextMonth = await finger(page, 310, gridSwipeY);
    await swipeNextMonth.down();
    await swipeNextMonth.move(-100);
    await swipeNextMonth.move(-190);
    await swipeNextMonth.up();
    await expect(page).toHaveURL((url) => url.searchParams.get('date') === '2027-04-30');
    await expect(page.getByRole('button', { name: /April 2027, show month and calendars$/ })).toBeVisible();

    // Horizontal swipe RIGHT on <MonthGrid> steps back one full month (April -> March).
    const swipePrevMonth = await finger(page, 80, gridSwipeY);
    await swipePrevMonth.down();
    await swipePrevMonth.move(100);
    await swipePrevMonth.move(190);
    await swipePrevMonth.up();
    await expect(page).toHaveURL((url) => url.searchParams.get('date') === '2027-03-30');

    // Switching to a different view in the phone view menu preserves the browsed date (2027-03-30).
    await page.getByRole('button', { name: 'View: Month' }).click();
    await page.getByRole('menuitemradio', { name: '3 days' }).click();
    await expect(page).toHaveURL((url) => url.searchParams.get('view') === '3day' && url.searchParams.get('date') === '2027-03-30');

    // Re-tapping the currently active view (3 days) snaps back to today (2027-03-14).
    await page.getByRole('button', { name: 'View: 3 days' }).click();
    await page.getByRole('menuitemradio', { name: '3 days' }).click();
    await expect(page).toHaveURL((url) => url.searchParams.get('view') === '3day' && url.searchParams.get('date') === '2027-03-14');

    // Active Month re-tap also snaps back to today.
    await page.goto('/calendar?view=month&date=2027-05-20');
    await expect(page.getByRole('button', { name: 'View: Month' })).toBeVisible();
    await page.getByRole('button', { name: 'View: Month' }).click();
    await page.getByRole('menuitemradio', { name: 'Month' }).click();
    await expect(page).toHaveURL((url) => url.searchParams.get('view') === 'month' && url.searchParams.get('date') === '2027-03-14');
  });

  test('flattens Calendar containers on upright and landscape phones', async ({ page, context, origin }) => {
    await seedStandups(context, origin);
    await page.setViewportSize({ width: 390, height: 800 });
    await page.goto('/calendar?view=agenda&date=2027-01-04');
    await expect(page.locator('.calendar-agenda .calendar-event').first()).toBeVisible();

    // Upright phone: data-surface="phone", 16px side gutter, no card shadow/margin/radius, >=44px rows.
    const workspaceMetrics = await page.evaluate(() => {
      const ws = document.querySelector<HTMLElement>('.calendar-workspace');
      const row = document.querySelector<HTMLElement>('.agenda-events li');
      const wsStyle = ws ? getComputedStyle(ws) : null;
      return {
        surface: document.documentElement.dataset.surface,
        boxShadow: wsStyle?.boxShadow,
        borderRadius: wsStyle?.borderRadius,
        marginLeft: wsStyle?.marginLeft,
        marginRight: wsStyle?.marginRight,
        paddingLeft: wsStyle?.paddingLeft,
        paddingRight: wsStyle?.paddingRight,
        rowHeight: row?.getBoundingClientRect().height ?? 0,
      };
    });
    expect(workspaceMetrics.surface).toBe('phone');
    expect(workspaceMetrics.boxShadow).toBe('none');
    expect(workspaceMetrics.borderRadius).toBe('0px');
    expect(workspaceMetrics.marginLeft).toBe('0px');
    expect(workspaceMetrics.marginRight).toBe('0px');
    expect(workspaceMetrics.paddingLeft).toBe('16px');
    expect(workspaceMetrics.paddingRight).toBe('16px');
    expect(workspaceMetrics.rowHeight).toBeGreaterThanOrEqual(44);

    // Landscape touch phone (844x390): stays on data-surface="phone" with flat layout and zero overflow.
    await page.setViewportSize({ width: 844, height: 390 });
    await page.goto('/calendar?view=month&date=2027-01-05');
    await expect(page.locator('.calendar-month-grid')).toBeVisible();
    const landscapeMetrics = await page.evaluate(() => {
      const monthGrid = document.querySelector<HTMLElement>('.calendar-month-grid');
      const ws = document.querySelector<HTMLElement>('.calendar-workspace');
      return {
        surface: document.documentElement.dataset.surface,
        scrollWidth: document.documentElement.scrollWidth,
        monthRadius: monthGrid ? getComputedStyle(monthGrid).borderRadius : '',
        wsShadow: ws ? getComputedStyle(ws).boxShadow : '',
      };
    });
    expect(landscapeMetrics.surface).toBe('phone');
    expect(landscapeMetrics.scrollWidth).toBeLessThanOrEqual(844);
    expect(landscapeMetrics.monthRadius).toBe('0px');
    expect(landscapeMetrics.wsShadow).toBe('none');
    await expect(page.getByRole('button', { name: 'View: Month', exact: true })).toBeVisible();
  });

  test('protects typed quick-create sheet from outside tap and auto-saves More options on Back', async ({ page, context, origin }) => {
    await seedStandups(context, origin);
    await page.setViewportSize({ width: 390, height: 800 });

    // Start on /mail first so we can prove no stale overlay history entry remains after Back closes Calendar overlays.
    await page.goto('/mail');
    await expect(page).toHaveURL(/\/mail/);
    await page.goto('/calendar?view=agenda&date=2027-01-04');
    await expect(page.locator('.calendar-agenda .calendar-event').first()).toBeVisible();

    let createRequests = 0;
    page.on('request', (req) => {
      if (req.method() === 'POST' && req.url().endsWith('/api/v1/calendar/events')) {
        createRequests += 1;
      }
    });

    await page.getByRole('button', { name: 'New event', exact: true }).click();
    const quick = page.getByTestId('calendar-quick-create');
    await expect(quick).toBeVisible();
    await expect(quick).toHaveAttribute('data-phone-form', 'sheet');
    await expect(page.getByTestId('calendar-quick-create-handle')).toBeVisible();
    const quickBox = (await quick.boundingBox())!;
    expect(Math.round(quickBox.x)).toBe(0);
    expect(Math.round(quickBox.width)).toBe(390);
    expect(Math.round(quickBox.y + quickBox.height)).toBe(800);

    // Clean outside tap closes the sheet.
    await page.mouse.click(195, Math.max(20, Math.floor(quickBox.y / 2)));
    await expect(quick).toHaveCount(0);

    // Re-open, type a title, and tap outside on the dimmed backdrop -> dirty guard keeps it open.
    await page.getByRole('button', { name: 'New event', exact: true }).click();
    await expect(quick).toBeVisible();
    await quick.getByLabel('Event title').fill('Unsaved dentist');
    const dirtyQuickBox = (await quick.boundingBox())!;
    await page.mouse.click(195, Math.max(20, Math.floor(dirtyQuickBox.y / 2)));
    await expect(quick).toBeVisible();
    await expect(quick.getByLabel('Event title')).toHaveValue('Unsaved dentist');

    // Explicit Cancel closes cleanly without saving.
    await quick.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(quick).toHaveCount(0);
    expect(createRequests).toBe(0);

    // Re-open, type into it, and press browser Back -> closes without leaving /calendar or saving.
    await page.getByRole('button', { name: 'New event', exact: true }).click();
    await expect(quick).toBeVisible();
    await quick.getByLabel('Event title').fill('Discard via back');
    await page.goBack();
    await expect(quick).toHaveCount(0);
    await expect(page).toHaveURL(/\/calendar/);
    expect(createRequests).toBe(0);

    // Re-open, type a title, expand "More options", and press Back -> auto-saves the user-typed event.
    await page.getByRole('button', { name: 'New event', exact: true }).click();
    await expect(quick).toBeVisible();
    await quick.getByLabel('Event title').fill('Dentist checkup');
    await quick.getByRole('button', { name: 'More options', exact: true }).click();
    const fullCreate = page.getByRole('dialog', { name: 'Event options' });
    await expect(fullCreate).toBeVisible();
    await expect(fullCreate).toHaveAttribute('data-phone-form', 'page');

    const [createRes] = await Promise.all([
      page.waitForResponse((res) => res.request().method() === 'POST' && res.url().endsWith('/api/v1/calendar/events')),
      fullCreate.getByTestId('calendar-event-back').click(),
    ]);
    expect(createRes.ok()).toBe(true);
    await expect(fullCreate).toHaveCount(0);
    expect(createRequests).toBe(1);
    await expect(page.locator('.calendar-agenda .calendar-event', { hasText: 'Dentist checkup' }).first()).toBeVisible();

    // Confirm zero stale overlay history entries: one Back press now returns to /mail.
    await page.goBack();
    await expect(page).toHaveURL(/\/mail/);
  });

  test('auto-saves and validates the full-screen phone event editor on browser Back, top-bar Back, and Escape cancel', async ({ page, context, origin }) => {
    await seedStandups(context, origin);
    await page.setViewportSize({ width: 390, height: 800 });

    await page.goto('/mail');
    await expect(page).toHaveURL(/\/mail/);
    await page.goto('/calendar?view=agenda&date=2027-01-04');
    await expect(page.locator('.calendar-agenda .calendar-event').first()).toBeVisible();

    let patchRequests = 0;
    page.on('request', (req) => {
      if (req.method() === 'PATCH' && req.url().includes('/api/v1/calendar/events/')) {
        patchRequests += 1;
      }
    });
    const waitForPatchResponse = () =>
      page.waitForResponse((res) => res.request().method() === 'PATCH' && res.url().includes('/api/v1/calendar/events/'));

    const openFullEditorForStandup = async (titlePattern: string) => {
      await page.locator('.calendar-agenda .calendar-event', { hasText: titlePattern }).first().click();
      const detailsSheet = page.getByTestId('calendar-event-popover');
      await expect(detailsSheet).toBeVisible();
      await detailsSheet.getByRole('button', { name: 'Edit event', exact: true }).click();
      await expect(detailsSheet.getByRole('button', { name: 'More options', exact: true })).toBeVisible();
      await detailsSheet.getByRole('button', { name: 'More options', exact: true }).click();
      const editor = page.getByRole('dialog', { name: 'Edit event' });
      await expect(editor).toBeVisible();
      return editor;
    };

    // 1) Full-screen geometry and top bar, phone<->desktop resize stays visible without firing Back, then clean browser Back skips PATCH.
    const cleanEditor = await openFullEditorForStandup('Team standup');
    await expect(cleanEditor).toHaveAttribute('data-phone-form', 'page');
    await expect(cleanEditor.getByTestId('calendar-event-back')).toBeVisible();
    await expect(cleanEditor.getByTestId('calendar-event-save')).toBeVisible();
    const editorBox = (await cleanEditor.boundingBox())!;
    expect(Math.round(editorBox.x)).toBe(0);
    expect(Math.round(editorBox.y)).toBe(0);
    expect(Math.round(editorBox.width)).toBe(390);
    expect(Math.round(editorBox.height)).toBe(800);

    await page.setViewportSize({ width: 1280, height: 850 });
    await expect(cleanEditor).toBeVisible();
    await expect(cleanEditor).not.toHaveAttribute('data-phone-form', 'page');
    await page.setViewportSize({ width: 390, height: 800 });
    await expect(cleanEditor).toBeVisible();
    await expect(cleanEditor).toHaveAttribute('data-phone-form', 'page');
    expect(patchRequests).toBe(0);

    await page.goBack();
    await expect(cleanEditor).toHaveCount(0);
    await expect(page).toHaveURL(/\/calendar/);
    expect(patchRequests).toBe(0);

    // 2) Clear required title -> browser Back keeps editor open with validation feedback and re-arms Back; valid title auto-saves on next Back.
    const editPage = await openFullEditorForStandup('Team standup');
    await editPage.getByLabel('Event title').fill('');
    await page.goBack();
    await expect(editPage).toBeVisible();
    await expect(editPage.getByTestId('calendar-event-title-error')).toHaveText('Enter an event title.');
    await expect(editPage.getByLabel('Event title')).toBeFocused();
    expect(patchRequests).toBe(0);

    await editPage.getByLabel('Event title').fill('Morning standup');
    const [browserBackPatch] = await Promise.all([waitForPatchResponse(), page.goBack()]);
    expect(browserBackPatch.ok()).toBe(true);
    await expect(editPage).toHaveCount(0);
    await expect(page).toHaveURL(/\/calendar/);
    expect(patchRequests).toBe(1);
    await expect(page.locator('.calendar-agenda .calendar-event', { hasText: 'Morning standup' }).first()).toBeVisible();

    // 3) Top-bar Back arrow with invalid End before Start stays open with timing error, and auto-saves once fixed.
    const timingEditor = await openFullEditorForStandup('Morning standup');
    const endTime = timingEditor.getByTestId('calendar-event-end-time');
    await endTime.click();
    await endTime.fill('8:30 AM');
    await endTime.press('Enter');
    await timingEditor.getByTestId('calendar-event-back').click();
    await expect(timingEditor).toBeVisible();
    await expect(timingEditor.getByTestId('calendar-event-timing-error')).toHaveText('End must be after start.');
    expect(patchRequests).toBe(1);

    await endTime.click();
    await endTime.fill('9:30 AM');
    await endTime.press('Enter');
    const [topBarBackPatch] = await Promise.all([
      waitForPatchResponse(),
      timingEditor.getByTestId('calendar-event-back').click(),
    ]);
    expect(topBarBackPatch.ok()).toBe(true);
    await expect(timingEditor).toHaveCount(0);
    expect(patchRequests).toBe(2);

    // 4) Native dialog cancel path (Escape / Android Back): invalid draft stays open even on repeated Escape, valid draft auto-saves.
    const cancelEditor = await openFullEditorForStandup('Morning standup');
    await cancelEditor.getByLabel('Event title').fill('');
    await page.keyboard.press('Escape');
    await expect(cancelEditor).toBeVisible();
    await expect(cancelEditor.getByTestId('calendar-event-title-error')).toHaveText('Enter an event title.');
    await page.keyboard.press('Escape');
    await expect(cancelEditor).toBeVisible();
    expect(patchRequests).toBe(2);

    await cancelEditor.getByLabel('Event title').fill('Evening standup');
    const [escapePatch] = await Promise.all([waitForPatchResponse(), page.keyboard.press('Escape')]);
    expect(escapePatch.ok()).toBe(true);
    await expect(cancelEditor).toHaveCount(0);
    expect(patchRequests).toBe(3);
    await expect(page.locator('.calendar-agenda .calendar-event', { hasText: 'Evening standup' }).first()).toBeVisible();

    // Confirm zero stale overlay history entries: one Back press now returns to /mail.
    await page.goBack();
    await expect(page).toHaveURL(/\/mail/);
  });

  test('handles Back history and dirty guard on phone confirmation and Import sheets', async ({ page, context, origin }) => {
    await seedStandups(context, origin);
    await page.setViewportSize({ width: 390, height: 800 });

    await page.goto('/calendar?view=agenda&date=2027-01-04');
    await expect(page.locator('.calendar-agenda .calendar-event').first()).toBeVisible();

    // 1) Confirmation sheet (Duplicate event): renders as a phone bottom sheet with grab handle and closes on browser Back.
    await page.locator('.calendar-agenda .calendar-event', { hasText: 'Team standup' }).first().click();
    const detailsSheet = page.getByTestId('calendar-event-popover');
    await expect(detailsSheet).toBeVisible();
    await detailsSheet.getByRole('button', { name: 'More event actions', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Duplicate event', exact: true }).click();
    const duplicateSheet = page.getByRole('dialog', { name: 'Duplicate event' });
    await expect(duplicateSheet).toBeVisible();
    await expect(duplicateSheet).toHaveAttribute('data-phone-form', 'sheet');
    await expect(duplicateSheet.getByTestId('calendar-event-sheet-handle')).toBeVisible();

    await page.goBack();
    await expect(duplicateSheet).toHaveCount(0);
    await expect(page).toHaveURL(/\/calendar/);

    // 2) Import calendar events sheet on /settings/calendar: clean Back closes it, typed input blocks outside tap, Back still closes cleanly.
    await page.goto('/settings/calendar');
    const importTrigger = page.getByRole('button', { name: 'Import events', exact: true });
    await expect(importTrigger).toBeVisible();
    await importTrigger.click();
    const importSheet = page.getByRole('dialog', { name: 'Import calendar events' });
    await expect(importSheet).toBeVisible();
    await expect(importSheet).toHaveAttribute('data-phone-form', 'sheet');
    await expect(importSheet.getByTestId('calendar-import-dialog-handle')).toBeVisible();

    await page.goBack();
    await expect(importSheet).toHaveCount(0);
    await expect(page).toHaveURL(/\/settings\/calendar/);

    await importTrigger.click();
    await expect(importSheet).toBeVisible();
    await importSheet.getByLabel('Destination calendar').selectOption('new');
    await importSheet.getByLabel('New calendar name').fill('Imported Trips');
    const importBox = (await importSheet.boundingBox())!;
    await page.mouse.click(195, Math.max(20, Math.floor(importBox.y / 2)));
    await expect(importSheet).toBeVisible();
    await expect(importSheet.getByLabel('New calendar name')).toHaveValue('Imported Trips');

    await page.goBack();
    await expect(importSheet).toHaveCount(0);
    await expect(page).toHaveURL(/\/settings\/calendar/);

    // Zero stale overlay history entries: one Back press returns to /calendar.
    await page.goBack();
    await expect(page).toHaveURL(/\/calendar/);
  });
});

test('offers a Monday–Friday Work Week view on desktop and tablet, handles weekend Today, and keeps phones on 3-day', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const listed = await (await context.request.get(origin + '/api/v1/calendars')).json() as { items: { id: string }[] };
  const calendarID = listed.items[0]!.id;
  for (const [summary, start, end] of [
    ['Sunday brunch', '2027-03-14T10:00:00', '2027-03-14T11:00:00'],
    ['Monday kickoff', '2027-03-15T09:00:00', '2027-03-15T10:00:00'],
    ['Friday demo', '2027-03-19T14:00:00', '2027-03-19T15:00:00'],
    ['Saturday hike', '2027-03-20T09:00:00', '2027-03-20T11:00:00'],
    ['Next Monday sync', '2027-03-22T09:00:00', '2027-03-22T10:00:00'],
  ] as const) {
    await post(context, origin, '/calendar/events', { calendar_id: calendarID, summary, start, end });
  }

  // Fix clock on a Sunday so weekend Today jumps to the upcoming Mon–Fri work week.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.clock.setFixedTime(new Date('2027-03-14T12:00:00'));
  await page.goto('/calendar?view=work-week&date=2027-03-24');

  const workWeekButton = page.getByRole('button', { name: 'Work Week', exact: true });
  await expect(workWeekButton).toHaveAttribute('aria-pressed', 'true');
  const dayHeadings = page.locator('.calendar-day-headings button');
  await expect(dayHeadings).toHaveCount(5);
  await expect(dayHeadings.first()).toHaveAttribute('aria-label', 'Monday, March 22, 2027');
  await expect(dayHeadings.last()).toHaveAttribute('aria-label', 'Friday, March 26, 2027');
  await expect(page.getByRole('button', { name: 'Next Monday sync', exact: true })).toBeVisible();

  // Previous and Next step 7 days at a time across Monday–Friday weeks.
  await page.getByRole('button', { name: 'Previous period', exact: true }).click();
  await expect(page).toHaveURL(/view=work-week&date=2027-03-17/);
  await expect(dayHeadings).toHaveCount(5);
  await expect(dayHeadings.first()).toHaveAttribute('aria-label', 'Monday, March 15, 2027');
  await expect(dayHeadings.last()).toHaveAttribute('aria-label', 'Friday, March 19, 2027');
  await expect(page.getByRole('button', { name: 'Monday kickoff', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Friday demo', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Sunday brunch', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Saturday hike', exact: true })).toHaveCount(0);

  await page.getByRole('button', { name: 'Next period', exact: true }).click();
  await expect(page).toHaveURL(/view=work-week&date=2027-03-24/);

  // Clicking Today on a Sunday lands on the upcoming Monday (March 15–19).
  await page.getByRole('button', { name: 'Today', exact: true }).click();
  await expect(page).toHaveURL(/view=work-week&date=2027-03-15/);
  await expect(dayHeadings.first()).toHaveAttribute('aria-label', 'Monday, March 15, 2027');
  await expect(dayHeadings.last()).toHaveAttribute('aria-label', 'Friday, March 19, 2027');

  // Navigating to Calendar settings and pressing Back preserves the exact Work Week view and date.
  await page.getByTestId('calendar-settings-link').click();
  await expect(page).toHaveURL(origin + '/settings/calendar');
  await page.goBack();
  await expect(page).toHaveURL(/view=work-week&date=2027-03-15/);
  await expect(workWeekButton).toHaveAttribute('aria-pressed', 'true');
  await expect(dayHeadings).toHaveCount(5);

  // Narrow desktop / tablet collapses the view switcher into a compact dropdown without wrapping.
  await page.setViewportSize({ width: 900, height: 850 });
  await expect(page.locator('.calendar-view-switcher')).toBeHidden();
  const viewDropdown = page.getByRole('button', { name: 'View: Work Week', exact: true });
  await expect(viewDropdown).toBeVisible();
  const bar = page.locator('.pillar-bar-top');
  await expect.poll(async () => Math.round((await bar.boundingBox())!.height)).toBe(44);
  expect(await page.locator('.calendar-toolbar').evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await viewDropdown.click();
  await expect(page.getByRole('menu').getByRole('menuitemradio')).toHaveText(['Day', 'Work Week', 'Week', 'Month', 'Agenda']);
  await page.getByRole('menuitemradio', { name: 'Week', exact: true }).click();
  await expect(page).toHaveURL(/view=week/);
  await expect(dayHeadings).toHaveCount(7);
  await page.getByRole('button', { name: 'View: Week', exact: true }).click();
  await page.getByRole('menuitemradio', { name: 'Work Week', exact: true }).click();
  await expect(page).toHaveURL(/view=work-week/);
  await expect(dayHeadings).toHaveCount(5);

  // Phones (< 768px) fall back to 3-day view and omit 5-column Work Week from the view menu.
  await page.setViewportSize({ width: 390, height: 844 });
  const phoneViewMenu = page.getByRole('button', { name: 'View: 3 days', exact: true });
  await expect(phoneViewMenu).toBeVisible();
  await expect(dayHeadings).toHaveCount(3);
  await phoneViewMenu.click();
  await expect(page.getByRole('menu').getByRole('menuitemradio')).toHaveText(['Agenda', 'Day', '3 days', 'Month']);
  await page.keyboard.press('Escape');

  // Phone Calendars sheet also links straight to /settings/calendar.
  await page.getByRole('button', { name: /show month and calendars/ }).click();
  await expect(page.getByTestId('calendar-settings-link')).toHaveAttribute('href', '/settings/calendar');
});

test('renders clickable links and a Join meeting button in the popover and event detail', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Work' });

  const seed = async (uid: string, summary: string, start: string, end: string, extra: string[]) => {
    const icalendar = [
      'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Test//EN', 'BEGIN:VEVENT',
      `UID:${uid}`, 'DTSTAMP:20260101T000000Z',
      `DTSTART:${start}`, `DTEND:${end}`,
      `SUMMARY:${summary}`,
      ...extra,
      'END:VEVENT', 'END:VCALENDAR', '',
    ].join('\r\n');
    await post(context, origin, '/calendar/events', { calendar_id: calendar.id, icalendar });
  };

  await seed('conf-event@example.test', 'Architecture sync', '20270316T100000', '20270316T110000', [
    'LOCATION:Room 4 (https://maps.example.test/r4)',
    'URL:https://docs.example.test/agenda',
    'DESCRIPTION:Read https://wiki.example.test/brief and ignore javascript:alert(1) or tel:+15550100.',
    'CONFERENCE;VALUE=URI;FEATURE=VIDEO:https://video.selfhosted.test/arch',
  ]);
  await seed('zoom-desc@example.test', 'Customer call', '20270316T120000', '20270316T130000', [
    'DESCRIPTION:Join at https://us02web.zoom.us/j/123456789?pwd=abc and backup https://meet.jit.si/FallbackRoom.',
  ]);
  await seed('plain-url@example.test', 'Docs review', '20270316T140000', '20270316T150000', [
    'URL:https://example.test/release-notes',
    'DESCRIPTION:No video call needed.',
  ]);

  await page.setViewportSize({ width: 1280, height: 850 });
  await page.clock.setFixedTime(new Date('2027-03-16T09:00:00'));
  await page.goto('/calendar?view=day&date=2027-03-16');

  const timed = page.getByRole('region', { name: 'Timed events' });
  const popover = page.getByTestId('calendar-event-popover');

  // 1. CONFERENCE property becomes Join meeting; Location, URL, and Description http(s) links are clickable; non-http stays plain text.
  await timed.getByRole('button', { name: 'Architecture sync' }).click();
  const joinConf = popover.getByRole('link', { name: 'Join meeting', exact: true });
  await expect(joinConf).toHaveAttribute('href', 'https://video.selfhosted.test/arch');
  await expect(joinConf).toHaveAttribute('target', '_blank');
  await expect(joinConf).toHaveAttribute('rel', 'noopener noreferrer');
  await expect(joinConf).toHaveAccessibleDescription('video.selfhosted.test');
  await expect(popover.getByText('video.selfhosted.test', { exact: true })).toBeVisible();

  for (const href of [
    'https://maps.example.test/r4',
    'https://docs.example.test/agenda',
    'https://wiki.example.test/brief',
  ]) {
    const link = popover.getByRole('link', { name: href, exact: true });
    await expect(link).toHaveAttribute('href', href);
    await expect(link).toHaveAttribute('target', '_blank');
    await expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  }
  await expect(popover).toContainText('javascript:alert(1)');
  await expect(popover).toContainText('tel:+15550100');
  await expect(popover.locator('a[href^="javascript:"], a[href^="tel:"]')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(popover).toBeHidden();

  // 2. Recognized meeting link in Description gets one prominent Join meeting button and stays clickable in text.
  await timed.getByRole('button', { name: 'Customer call' }).click();
  const joinZoom = popover.getByRole('link', { name: 'Join meeting', exact: true });
  await expect(joinZoom).toHaveCount(1);
  await expect(joinZoom).toHaveAttribute('href', 'https://us02web.zoom.us/j/123456789?pwd=abc');
  await expect(popover.getByRole('link', { name: 'https://us02web.zoom.us/j/123456789?pwd=abc', exact: true })).toBeVisible();
  await expect(popover.getByRole('link', { name: 'https://meet.jit.si/FallbackRoom', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');

  // 3. Plain event URL that isn't a meeting link becomes an ordinary link with no Join meeting button.
  await timed.getByRole('button', { name: 'Docs review' }).click();
  await expect(popover.getByRole('link', { name: 'Join meeting', exact: true })).toHaveCount(0);
  const plain = popover.getByRole('link', { name: 'https://example.test/release-notes', exact: true });
  await expect(plain).toHaveAttribute('href', 'https://example.test/release-notes');
  await expect(plain).toHaveAttribute('target', '_blank');
  await expect(plain).toHaveAttribute('rel', 'noopener noreferrer');
  await page.keyboard.press('Escape');

  // 4. Mobile event detail sheet shows the same Join meeting button and clickable links.
  await page.setViewportSize({ width: 390, height: 800 });
  await timed.getByRole('button', { name: 'Architecture sync' }).click();
  const sheet = page.getByTestId('calendar-event-popover');
  await expect(sheet.getByRole('link', { name: 'Join meeting', exact: true })).toHaveAttribute('href', 'https://video.selfhosted.test/arch');
  await expect(sheet.getByRole('link', { name: 'https://maps.example.test/r4', exact: true })).toHaveAttribute('target', '_blank');
  await expect(sheet.getByRole('link', { name: 'https://docs.example.test/agenda', exact: true })).toHaveAttribute('rel', 'noopener noreferrer');
  await expect(sheet.getByRole('link', { name: 'https://wiki.example.test/brief', exact: true })).toBeVisible();
  await expect(sheet.locator('a[href^="javascript:"], a[href^="tel:"]')).toHaveCount(0);
});

test('opens the subscribe sheet pre-filled from a webcal: link without auto-submitting, clears the URL, and preserves it across sign-in', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);

  const feedPosts: string[] = [];
  page.on('request', (req) => {
    if (req.method() === 'POST' && req.url().includes('/api/v1/sync/connections/calendar-feed')) {
      feedPosts.push(req.url());
    }
  });

  // 1) Signed-in webcal: link opens the subscribe sheet pre-filled with https:// without auto-submitting.
  const webcalURI = 'webcal://calendars.example.com/team+holidays.ics?tz=UTC+2&token=abc';
  await page.goto(`/calendar/subscribe?url=${encodeURIComponent(webcalURI)}`);

  await expect(page).toHaveURL(origin + '/settings/calendar-contacts');
  const subscribe = page.getByTestId('sync-add-subscription');
  await expect(subscribe).toBeVisible();
  await expect(subscribe.getByLabel('Calendar name')).toBeFocused();
  await expect(subscribe.getByLabel('iCalendar feed URL')).toHaveValue(
    'https://calendars.example.com/team+holidays.ics?tz=UTC+2&token=abc',
  );
  // Wait for the underlying page query to settle, then confirm no subscription request fired.
  await expect(page.getByTestId('sync-empty')).toBeVisible();
  expect(feedPosts).toEqual([]);

  // Closing the pre-filled sheet and opening manually starts with an empty URL.
  await subscribe.getByRole('button', { name: 'Close' }).click();
  await expect(subscribe).toHaveCount(0);
  const manual = await openSubscribeToCalendar(page);
  await expect(manual.getByLabel('iCalendar feed URL')).toHaveValue('');
  await manual.getByRole('button', { name: 'Close' }).click();
  await expect(manual).toHaveCount(0);

  // 2) Reloading /settings/calendar-contacts does not re-open the subscribe sheet.
  await page.reload();
  await expect(page.getByTestId('sync-empty')).toBeVisible();
  await expect(subscribe).toHaveCount(0);

  // 3) Invalid and blocked links are rejected cleanly with a toast and clear the URL.
  for (const invalid of [
    'javascript:alert(1)',
    'webcal://user:pass@calendars.example.com/feed.ics',
    'webcal://127.0.0.1/secret.ics',
  ]) {
    await page.goto(`/calendar/subscribe?url=${encodeURIComponent(invalid)}`);
    await expect(page).toHaveURL(origin + '/calendar');
    await expect(subscribe).toHaveCount(0);
    const toast = page.getByTestId('toast').filter({ hasText: 'That link is not a valid calendar link.' });
    await expect(toast).toHaveCount(1);
    await toast.getByRole('button', { name: 'Dismiss notice' }).click();
    await expect(toast).toHaveCount(0);
  }

  // 4) Signed-out webcal: link preserves the URL through login and pre-fills Subscribe after sign-in.
  await context.clearCookies();
  const signedOutWebcal = 'webcals://calendars.example.com/after+login.ics?view=public';
  await page.goto(`/calendar/subscribe?url=${encodeURIComponent(signedOutWebcal)}`);
  await expect(page).toHaveURL(/\/login\?next=/u);

  await page.getByLabel('Email or username').fill(admin.email);
  await page.getByLabel('Password', { exact: true }).fill(admin.password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();

  await expect(page).toHaveURL(origin + '/settings/calendar-contacts');
  await expect(subscribe).toBeVisible();
  await expect(subscribe.getByLabel('iCalendar feed URL')).toHaveValue(
    'https://calendars.example.com/after+login.ics?view=public',
  );
  await expect(page.getByTestId('sync-empty')).toBeVisible();
  expect(feedPosts).toEqual([]);
});

test('supports right-click actions on Calendar events across views with read-only, recurring, and Join meeting rules', async ({ page, context, origin, dataDir }) => {
  await post(context, origin, '/auth/setup', admin);
  const work = await post<{ id: string }>(context, origin, '/calendars', { name: 'Work' });
  const readonly = await post<{ id: string }>(context, origin, '/calendars', { name: 'Holidays' });

  const seed = async (calendarID: string, uid: string, summary: string, start: string, end: string, extra: string[] = []) => {
    const icalendar = [
      'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Test//EN', 'BEGIN:VEVENT',
      `UID:${uid}`, 'DTSTAMP:20260101T000000Z',
      `DTSTART:${start}`, `DTEND:${end}`,
      `SUMMARY:${summary}`,
      ...extra,
      'END:VEVENT', 'END:VCALENDAR', '',
    ].join('\r\n');
    await post(context, origin, '/calendar/events', { calendar_id: calendarID, icalendar });
  };

  await seed(work.id, 'rc-meeting@example.test', 'Design review', '20270316T100000', '20270316T110000', [
    'CONFERENCE;VALUE=URI;FEATURE=VIDEO:https://video.selfhosted.test/design',
  ]);
  await seed(work.id, 'rc-plain@example.test', 'Docs cleanup', '20270316T120000', '20270316T130000', [
    'URL:https://example.test/docs',
  ]);
  await seed(work.id, 'rc-series@example.test', 'Daily sync', '20270316T150000', '20270316T153000', [
    'RRULE:FREQ=DAILY;COUNT=3',
    'DESCRIPTION:Join at https://us02web.zoom.us/j/555444333',
  ]);
  await seed(readonly.id, 'rc-ro@example.test', 'Company holiday', '20270316T090000', '20270316T094500', [
    'DESCRIPTION:Stream at https://meet.google.com/abc-defg-hij',
  ]);

  // Mark Holidays as a read-only subscribed calendar.
  const connection = 'syn_01ab7736-a7a2-7000-8000-000000000099';
  const database = new DatabaseSync(join(dataDir, 'outpost.db'));
  try {
    database.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE');
    database.prepare(`
      INSERT INTO sync_connections (id, workspace_id, kind, state)
      SELECT ?, workspace_id, 'ical_feed', 'ready' FROM calendars WHERE id = ?
    `).run(connection, readonly.id);
    database.prepare(`
      INSERT INTO calendar_subscriptions (connection_id, origin, source_cipher)
      VALUES (?, 'https://calendar.example.test', '')
    `).run(connection);
    database.prepare('UPDATE calendars SET sync_connection_id = ?, read_only = TRUE, dav_exposed = FALSE WHERE id = ?')
      .run(connection, readonly.id);
    database.exec('COMMIT');
  } finally {
    database.close();
  }

  await page.setViewportSize({ width: 1280, height: 850 });
  await page.clock.setFixedTime(new Date('2027-03-16T08:00:00'));
  await page.goto('/calendar?view=day&date=2027-03-16');

  const timed = page.getByRole('region', { name: 'Timed events' });
  const meetingCard = timed.getByRole('button', { name: 'Design review' });
  await expect(meetingCard).toBeVisible();

  // 1) Writable event with meeting link: Open, Edit, Duplicate, Join meeting, Add to Tasks, Export, Move to, Delete.
  await meetingCard.click({ button: 'right' });
  const menu = page.getByRole('menu', { name: 'Actions for Design review' });
  await expect(menu).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Open', exact: true })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Edit', exact: true })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Duplicate', exact: true })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Add to Tasks: New task', exact: true })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Add to a task…', exact: true })).toBeVisible();
  const exportItem = menu.getByRole('menuitem', { name: 'Export event', exact: true });
  await expect(exportItem).toBeVisible();
  await expect(exportItem).toHaveAttribute('href', /\/api\/v1\/calendar\/events\/[^/]+\/export$/);
  await expect(exportItem).toHaveAttribute('download', '');
  await expect(menu.getByRole('menuitem', { name: 'Move to Trash', exact: true })).toBeVisible();
  const joinItem = menu.getByRole('menuitem', { name: 'Join meeting', exact: true });
  await expect(joinItem).toBeVisible();
  await expect(joinItem).toHaveAttribute('href', 'https://video.selfhosted.test/design');
  await expect(joinItem).toHaveAttribute('target', '_blank');
  await expect(joinItem).toHaveAttribute('rel', 'noopener noreferrer');
  await expect(joinItem).toHaveAccessibleDescription('video.selfhosted.test');

  // Open opens the event details popover.
  await menu.getByRole('menuitem', { name: 'Open', exact: true }).click();
  const popover = page.getByTestId('calendar-event-popover');
  await expect(popover).toBeVisible();
  await expect(popover.getByRole('heading', { name: 'Design review' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(popover).toBeHidden();

  // Plain event without a meeting link omits Join meeting; Edit saves inline changes.
  const plainCard = timed.getByRole('button', { name: 'Docs cleanup' });
  await plainCard.click({ button: 'right' });
  const plainMenu = page.getByRole('menu', { name: 'Actions for Docs cleanup' });
  await expect(plainMenu).toBeVisible();
  await expect(plainMenu.getByRole('menuitem', { name: 'Join meeting', exact: true })).toHaveCount(0);
  await plainMenu.getByRole('menuitem', { name: 'Edit', exact: true }).click();
  await expect(popover).toBeVisible();
  await popover.getByLabel('Event title').fill('Docs polish');
  await popover.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(popover).toBeHidden();
  const polishedCard = timed.getByRole('button', { name: 'Docs polish' });
  await expect(polishedCard).toBeVisible();

  // Duplicate via right-click creates a second copy.
  await polishedCard.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Duplicate', exact: true }).click();
  const dupDialog = page.getByRole('dialog', { name: 'Duplicate event' });
  await expect(dupDialog).toBeVisible();
  await dupDialog.getByRole('button', { name: 'Duplicate event', exact: true }).click();
  await expect(dupDialog).toBeHidden();
  await expect(timed.getByRole('button', { name: 'Docs polish' })).toHaveCount(2);

  // Delete plain event immediately removes it with an Undo toast.
  await timed.getByRole('button', { name: 'Docs polish' }).first().click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Move to Trash', exact: true }).click();
  await expect(timed.getByRole('button', { name: 'Docs polish' })).toHaveCount(1);
  const undoToast = page.getByTestId('toast').filter({ hasText: 'Moved "Docs polish" to Trash' });
  await expect(undoToast).toBeVisible();
  await undoToast.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(timed.getByRole('button', { name: 'Docs polish' })).toHaveCount(2);

  // 2) Read-only calendar event hides Edit and Delete, keeps Open, Copy to Calendar, and Join meeting.
  const roCard = timed.getByRole('button', { name: 'Company holiday' });
  await roCard.click({ button: 'right' });
  const roMenu = page.getByRole('menu', { name: 'Actions for Company holiday' });
  await expect(roMenu).toBeVisible();
  await expect(roMenu.getByRole('menuitem', { name: 'Open', exact: true })).toBeVisible();
  await expect(roMenu.getByRole('menuitem', { name: 'Edit', exact: true })).toHaveCount(0);
  await expect(roMenu.getByRole('menuitem', { name: 'Move to Trash', exact: true })).toHaveCount(0);
  const roJoin = roMenu.getByRole('menuitem', { name: 'Join meeting', exact: true });
  await expect(roJoin).toBeVisible();
  await expect(roJoin).toHaveAttribute('href', 'https://meet.google.com/abc-defg-hij');
  await roMenu.getByRole('menuitem', { name: 'Copy to Calendar', exact: true }).click();
  const copyDialog = page.getByRole('dialog', { name: 'Copy to Calendar' });
  await expect(copyDialog).toBeVisible();
  await copyDialog.getByRole('button', { name: 'Copy to Calendar', exact: true }).click();
  await expect(copyDialog).toBeHidden();
  await expect(timed.getByRole('button', { name: 'Company holiday' })).toHaveCount(2);

  // 3) Recurring event right-click follows recurring rules (Duplicate series, Join meeting, Delete scope prompt).
  await page.getByRole('button', { name: 'Week', exact: true }).click();
  await expect(page).toHaveURL(/view=week/);
  const syncCards = timed.getByRole('button', { name: 'Daily sync' });
  await expect(syncCards).toHaveCount(3);
  await syncCards.first().click({ button: 'right' });
  const seriesMenu = page.getByRole('menu', { name: 'Actions for Daily sync' });
  await expect(seriesMenu).toBeVisible();
  await expect(seriesMenu.getByRole('menuitem', { name: 'Duplicate series', exact: true })).toBeVisible();
  await expect(seriesMenu.getByRole('menuitem', { name: 'Join meeting', exact: true })).toHaveAttribute(
    'href',
    'https://us02web.zoom.us/j/555444333',
  );
  await seriesMenu.getByRole('menuitem', { name: 'Move to Trash', exact: true }).click();
  const deleteScope = page.getByRole('dialog', { name: 'Move recurring event to Trash?' });
  await expect(deleteScope).toBeVisible();
  await expect(deleteScope.getByRole('radio', { name: 'This occurrence' })).toBeChecked();
  await deleteScope.getByRole('button', { name: 'Move to Trash', exact: true }).click();
  await expect(deleteScope).toBeHidden();
  await expect(syncCards).toHaveCount(2);

  // 4) Month view and Agenda view event right-click menus work identically.
  await page.getByRole('button', { name: 'Month', exact: true }).click();
  await expect(page).toHaveURL(/view=month/);
  const monthEvent = page.getByRole('group', { name: 'Tuesday, March 16, 2027' }).getByRole('button', { name: 'Design review' });
  await monthEvent.click({ button: 'right' });
  const monthMenu = page.getByRole('menu', { name: 'Actions for Design review' });
  await expect(monthMenu.getByRole('menuitem', { name: 'Open', exact: true })).toBeVisible();
  await expect(monthMenu.getByRole('menuitem', { name: 'Join meeting', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(monthMenu).toBeHidden();

  await page.getByRole('button', { name: 'Agenda', exact: true }).click();
  await expect(page).toHaveURL(/view=agenda/);
  const agendaEvent = page.getByRole('button', { name: 'Design review' });
  await agendaEvent.click({ button: 'right' });
  const agendaMenu = page.getByRole('menu', { name: 'Actions for Design review' });
  await expect(agendaMenu.getByRole('menuitem', { name: 'Open', exact: true })).toBeVisible();
  await expect(agendaMenu.getByRole('menuitem', { name: 'Edit', exact: true })).toBeVisible();
  await expect(agendaMenu.getByRole('menuitem', { name: 'Join meeting', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(agendaMenu).toBeHidden();
});

test('supports right-click on empty time slots, Month days, sidebar calendars, and Shift+right-click escape hatch', async ({ page, context, origin, dataDir }) => {
  await post(context, origin, '/auth/setup', admin);
  const work = await post<{ id: string }>(context, origin, '/calendars', { name: 'Work' });
  await post(context, origin, '/calendar/events', {
    calendar_id: work.id,
    summary: 'Morning briefing',
    start: '2027-03-16T09:00:00',
    end: '2027-03-16T10:00:00',
  });

  await page.setViewportSize({ width: 1280, height: 850 });
  await page.clock.setFixedTime(new Date('2027-03-16T08:00:00'));
  await page.goto('/calendar?view=day&date=2027-03-16');

  const timed = page.getByRole('region', { name: 'Timed events' });
  const column = timed.getByRole('group', { name: 'Tuesday, March 16, 2027' });
  await expect(column).toBeVisible();

  // 1) Right-click on an empty time slot at 14:00 offers New event without triggering drag-to-create.
  const box = await column.boundingBox();
  expect(box).not.toBeNull();
  const twoPmY = Math.round(box!.height * (14 / 24) + 4);
  await column.click({ button: 'right', position: { x: Math.round(box!.width / 2), y: twoPmY } });
  const slotMenu = page.getByRole('menu', { name: /Actions for Mar 16, 2027/ });
  await expect(slotMenu).toBeVisible();
  await expect(page.getByTestId('calendar-quick-create')).toHaveCount(0);
  await slotMenu.getByRole('menuitem', { name: 'New event', exact: true }).click();

  const quickCreate = page.getByTestId('calendar-quick-create');
  await expect(quickCreate).toBeVisible();
  await expect(quickCreate.getByLabel('Start', { exact: true })).toHaveValue('2:00 PM');
  await expect(quickCreate.getByLabel('End', { exact: true })).toHaveValue('3:00 PM');

  // Right-click inside an editable text input lets the browser's own context menu through.
  const titleInput = quickCreate.getByLabel('Event title');
  await expect(titleInput).toBeFocused();
  expect(
    await titleInput.evaluate((el) =>
      el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })),
    ),
  ).toBe(true);
  await expect(page.getByRole('menu')).toHaveCount(0);

  await titleInput.fill('Afternoon workshop');
  await quickCreate.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(quickCreate).toBeHidden();
  await expect(timed.getByRole('button', { name: 'Afternoon workshop' })).toBeVisible();

  // 2) Shift+right-click on an event, empty time slot, and sidebar calendar lets the native menu through.
  const briefing = timed.getByRole('button', { name: 'Morning briefing' });
  await briefing.click({ button: 'right', modifiers: ['Shift'] });
  await expect(page.getByRole('menu')).toHaveCount(0);
  expect(
    await briefing.evaluate((el) =>
      el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, shiftKey: true })),
    ),
  ).toBe(true);

  const fourPmY = Math.round(box!.height * (16 / 24) + 4);
  await column.click({ button: 'right', modifiers: ['Shift'], position: { x: Math.round(box!.width / 2), y: fourPmY } });
  await expect(page.getByRole('menu')).toHaveCount(0);
  await expect(page.getByTestId('calendar-quick-create')).toHaveCount(0);
  expect(
    await column.evaluate((el) =>
      el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, shiftKey: true })),
    ),
  ).toBe(true);

  // 3) Right-click on an empty day in Month view offers New event pre-filled with that date.
  await page.getByRole('button', { name: 'Month', exact: true }).click();
  await expect(page).toHaveURL(/view=month/);
  const march18 = page.getByRole('group', { name: 'Thursday, March 18, 2027' });
  await march18.click({ button: 'right' });
  const dayMenu = page.getByRole('menu', { name: /Actions for Mar 18, 2027/ });
  await expect(dayMenu).toBeVisible();
  await dayMenu.getByRole('menuitem', { name: 'New event', exact: true }).click();
  await expect(quickCreate).toBeVisible();
  await expect(quickCreate.getByTestId('calendar-quick-date')).toHaveAttribute('data-value', '2027-03-18');
  await page.keyboard.press('Escape');
  await expect(quickCreate).toBeHidden();

  // 4) Right-click on a sidebar Calendar shows the same actions as its ⋯ menu, and Shift+right-click passes through.
  const sidebar = page.getByTestId('pillar-sidebar');
  const workRow = sidebar.locator('.calendar-collection-row', { hasText: 'Work' });
  await expect(workRow).toBeVisible();

  await workRow.click({ button: 'right', modifiers: ['Shift'] });
  await expect(page.getByRole('menu')).toHaveCount(0);
  expect(
    await workRow.evaluate((el) =>
      el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, shiftKey: true })),
    ),
  ).toBe(true);

  await workRow.click({ button: 'right' });
  const calMenu = page.getByRole('menu', { name: 'Options for Work' });
  await expect(calMenu).toBeVisible();
  await expect(calMenu.getByRole('menuitem', { name: 'Edit calendar', exact: true })).toBeVisible();
  const exportLink = calMenu.getByRole('menuitem', { name: 'Export events', exact: true });
  await expect(exportLink).toHaveAttribute('href', `/api/v1/calendars/${work.id}/export`);
  await expect(calMenu.getByRole('group', { name: 'Color' })).toBeVisible();
  await calMenu.getByRole('menuitemradio', { name: 'Teal' }).click();
  await expect(calMenu).toBeHidden();

  await workRow.click({ button: 'right' });
  await expect(page.getByRole('menuitemradio', { name: 'Teal' })).toBeChecked();
  await page.getByRole('menuitem', { name: 'Edit calendar', exact: true }).click();
  const calForm = page.getByTestId('calendar-form');
  await expect(calForm).toBeVisible();
  await calForm.getByLabel('Calendar name').fill('Team');
  await calForm.getByRole('button', { name: 'Save calendar', exact: true }).click();
  await expect(calForm).toBeHidden();
  await expect(sidebar.locator('.calendar-collection-row', { hasText: 'Team' })).toBeVisible();

  // 5) With no writable calendars left, right-clicking an empty time slot does not offer New event.
  const database = new DatabaseSync(join(dataDir, 'outpost.db'));
  try {
    database.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE');
    database.prepare('UPDATE calendars SET read_only = TRUE').run();
    database.exec('COMMIT');
  } finally {
    database.close();
  }
  await page.goto('/calendar?view=day&date=2027-03-16');
  const roTimed = page.getByRole('region', { name: 'Timed events' });
  const roColumn = roTimed.getByRole('group', { name: 'Tuesday, March 16, 2027' });
  await expect(roColumn).toBeVisible();
  const roBox = await roColumn.boundingBox();
  expect(roBox).not.toBeNull();
  // Empty 16:00 slot offers no New event menu when no writable calendar exists.
  await roColumn.click({ button: 'right', position: { x: Math.round(roBox!.width / 2), y: Math.round(roBox!.height * (16 / 24) + 4) } });
  await expect(page.getByRole('menu')).toHaveCount(0);
  // Existing event with no writable calendar offers Open, Add to Tasks, and Export (no Edit, Copy/Duplicate, Move, or Delete).
  await roTimed.getByRole('button', { name: 'Afternoon workshop' }).click({ button: 'right' });
  const roOnlyMenu = page.getByRole('menu', { name: 'Actions for Afternoon workshop' });
  await expect(roOnlyMenu.getByRole('menuitem')).toHaveText([
    'Open',
    'Add to Tasks: New task',
    'Add to a task…',
    'Export event',
  ]);
});

test('auto-shifts End when editing Start and supports right-click Move to and Add to Tasks', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const work = await post<components['schemas']['CalendarResource']>(context, origin, '/calendars', { name: 'Work' });
  const personal = await post<components['schemas']['CalendarResource']>(context, origin, '/calendars', { name: 'Personal' });
  const timedEvent = await post<components['schemas']['CalendarEventDocument']>(context, origin, '/calendar/events', {
    calendar_id: work.id,
    summary: 'Design sprint',
    start: '2027-03-16T09:00:00',
    end: '2027-03-16T11:00:00',
    timezone: 'UTC',
  });
  await post(context, origin, '/calendar/events', {
    calendar_id: work.id,
    summary: 'Offsite retreat',
    start: '2027-03-16',
    end: '2027-03-19',
  });
  await setPreferences(context, origin, { calendar_timezone: 'UTC' });

  // 1) Timed event Start -> End auto-shift preserves custom 2-hour duration and recovers if End < Start.
  await page.goto(`/calendar?view=day&date=2027-03-16&event=${encodeURIComponent(timedEvent.id)}`);
  const popover = page.getByTestId('calendar-event-popover');
  await expect(popover).toBeVisible();
  await popover.getByRole('button', { name: 'Edit event', exact: true }).click();
  await popover.getByRole('button', { name: 'More options', exact: true }).click();
  const editDialog = page.getByRole('dialog', { name: 'Edit event' });
  await expect(editDialog).toBeVisible();
  const startDate = editDialog.getByTestId('calendar-event-start-date');
  const startTime = editDialog.getByTestId('calendar-event-start-time');
  const endDate = editDialog.getByTestId('calendar-event-end-date');
  const endTime = editDialog.getByTestId('calendar-event-end-time');
  await expect(startDate).toHaveAttribute('data-value', '2027-03-16');
  await expect(startTime).toHaveAttribute('data-value', '09:00');
  await expect(endDate).toHaveAttribute('data-value', '2027-03-16');
  await expect(endTime).toHaveAttribute('data-value', '11:00');

  await pickTime(startTime, '14:00');
  await expect(endDate).toHaveAttribute('data-value', '2027-03-16');
  await expect(endTime).toHaveAttribute('data-value', '16:00');

  // If End was manually placed before Start, shifting Start applies a positive 1-hour fallback.
  await pickTime(endTime, '12:00');
  await pickTime(startTime, '15:00');
  await expect(endDate).toHaveAttribute('data-value', '2027-03-16');
  await expect(endTime).toHaveAttribute('data-value', '16:00');
  await editDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(editDialog).toHaveCount(0);

  // 2) Multi-day all-day event Start -> End auto-shift preserves 3-day inclusive span.
  await page.getByRole('button', { name: 'Offsite retreat', exact: true }).click();
  await expect(popover).toBeVisible();
  await popover.getByRole('button', { name: 'Edit event', exact: true }).click();
  await expect(editDialog).toBeVisible();
  await expect(editDialog.getByTestId('calendar-event-start-date')).toHaveAttribute('data-value', '2027-03-16');
  await expect(editDialog.getByTestId('calendar-event-end-date')).toHaveAttribute('data-value', '2027-03-18');
  await pickDate(editDialog.getByTestId('calendar-event-start-date'), '2027-03-20');
  await expect(editDialog.getByTestId('calendar-event-end-date')).toHaveAttribute('data-value', '2027-03-22');
  await editDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(editDialog).toHaveCount(0);

  // 3) Right-click Move to moves the event to another writable Calendar and Add to Tasks opens quick-add.
  const sprintCard = page.getByRole('region', { name: 'Timed events' }).getByRole('button', { name: 'Design sprint' });
  await expect(sprintCard).toBeVisible();
  await sprintCard.click({ button: 'right' });
  const sprintMenu = page.getByRole('menu', { name: 'Actions for Design sprint' });
  await expect(sprintMenu).toBeVisible();
  await expect(sprintMenu.getByRole('menuitem', { name: 'Move to Personal', exact: true })).toBeVisible();
  const movedResponse = page.waitForResponse(
    (res) => res.url().endsWith(`/api/v1/calendar/events/${timedEvent.id}`) && res.request().method() === 'PATCH' && res.ok(),
  );
  await sprintMenu.getByRole('menuitem', { name: 'Move to Personal', exact: true }).click();
  await movedResponse;

  const afterMoveRes = await context.request.get(`${origin}/api/v1/calendar/events/${timedEvent.id}`);
  await expect(afterMoveRes).toBeOK();
  const afterMove = (await afterMoveRes.json()) as { calendar_id: string };
  expect(afterMove.calendar_id).toBe(personal.id);

  // Right-click "Add to Tasks: New task" opens the Workbench quick-add prefilled with the event.
  await sprintCard.click({ button: 'right' });
  await expect(sprintMenu).toBeVisible();
  await sprintMenu.getByRole('menuitem', { name: 'Add to Tasks: New task', exact: true }).click();
  await expect(page.getByTestId('workbench-quick-add')).toHaveValue('Design sprint');
});

test('pre-selects Default Calendar in quick-create and event editor while keeping an existing event calendar', async ({ page, context, origin, dataDir }) => {
  await post(context, origin, '/auth/setup', admin);
  const calendarsRes = await context.request.get(origin + '/api/v1/calendars');
  await expect(calendarsRes).toBeOK();
  const initialCalendar = ((await calendarsRes.json()) as { items: components['schemas']['CalendarResource'][] }).items[0]!;
  const work = await post<components['schemas']['CalendarResource']>(context, origin, '/calendars', { name: 'Work' });

  // Create an existing event on the initial Calendar (not Work).
  await post(context, origin, '/calendar/events', {
    calendar_id: initialCalendar.id,
    summary: 'Personal coffee',
    start: '2027-03-16T11:00:00',
    end: '2027-03-16T12:00:00',
    timezone: 'UTC',
  });

  // Set UTC timezone via User Settings -> Date & time, and Default Calendar = Work via User Settings -> Calendar.
  await openDateTimeSettings(page, origin);
  await selectTimeZone(page, 'UTC', /^Coordinated Universal Time — UTC/);

  await page.goto('/settings/calendar');
  const defaultSelect = page.getByTestId('calendar-default-select');
  await expect(defaultSelect).toBeEnabled();
  const savedDefault = page.waitForResponse((r) => r.url().endsWith('/api/v1/me/preferences') && r.request().method() === 'PATCH' && r.ok());
  await defaultSelect.selectOption(work.id);
  await savedDefault;

  await page.setViewportSize({ width: 1280, height: 850 });
  await page.goto('/calendar?view=day&date=2027-03-16');
  const timed = page.getByRole('region', { name: 'Timed events' });
  const column = timed.getByRole('group', { name: 'Tuesday, March 16, 2027' });
  await expect(column).toBeVisible();
  await expect(column).toHaveAttribute('data-can-create', 'true');

  // 1) Quick-create on the grid pre-selects Work and saves into Work.
  const box = await column.boundingBox();
  expect(box).not.toBeNull();
  await column.click({ position: { x: Math.round(box!.width / 2), y: Math.round(box!.height * (14 / 24) + 4) } });
  const quickCreate = page.getByTestId('calendar-quick-create');
  await expect(quickCreate).toBeVisible();
  await expect(quickCreate.getByRole('combobox', { name: 'Calendar' })).toHaveValue(work.id);
  await quickCreate.getByLabel('Event title').fill('Quick Work Sync');
  const savedQuick = page.waitForResponse((r) => r.url().endsWith('/api/v1/calendar/events') && r.request().method() === 'POST' && r.ok());
  await quickCreate.getByRole('button', { name: 'Save', exact: true }).click();
  const quickCreated = (await (await savedQuick).json()) as components['schemas']['CalendarEventDocument'];
  expect(quickCreated.calendar_id).toBe(work.id);
  await expect(quickCreate).toBeHidden();

  // 2) Full event editor (+ New -> More options) pre-selects Work and saves into Work.
  await page.getByRole('button', { name: 'New event', exact: true }).click();
  const quickDialog = page.getByRole('dialog', { name: 'New event' });
  await expect(quickDialog).toBeVisible();
  await expect(quickDialog.getByRole('combobox', { name: 'Calendar' })).toHaveValue(work.id);
  await quickDialog.getByLabel('Event title').fill('Full Work Review');
  await quickDialog.getByRole('button', { name: 'More options' }).click();
  const fullDialog = page.getByRole('dialog', { name: 'Event options' });
  await expect(fullDialog).toBeVisible();
  await expect(fullDialog.getByRole('combobox', { name: 'Calendar' })).toHaveValue(work.id);
  const savedFull = page.waitForResponse((r) => r.url().endsWith('/api/v1/calendar/events') && r.request().method() === 'POST' && r.ok());
  await fullDialog.getByRole('button', { name: 'Save event', exact: true }).click();
  const fullCreated = (await (await savedFull).json()) as components['schemas']['CalendarEventDocument'];
  expect(fullCreated.calendar_id).toBe(work.id);
  await expect(fullDialog).toBeHidden();

  // 3) Editing an existing event on the initial Calendar keeps that event's calendar (not Work).
  await timed.getByRole('button', { name: 'Personal coffee' }).click();
  const popover = page.getByRole('dialog', { name: 'Personal coffee' });
  await popover.getByRole('button', { name: 'Edit event' }).click();
  const quickEdit = page.getByRole('dialog', { name: 'Edit event' });
  await expect(quickEdit.getByRole('combobox', { name: 'Calendar' })).toHaveValue(initialCalendar.id);
  await quickEdit.getByRole('button', { name: 'More options' }).click();
  const fullEdit = page.getByRole('dialog', { name: 'Edit event' });
  await expect(fullEdit.getByRole('combobox', { name: 'Calendar' })).toHaveValue(initialCalendar.id);
  await fullEdit.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(fullEdit).toBeHidden();

  // 4) Removing the Default Calendar falls back quietly to the remaining writable calendar.
  const database = new DatabaseSync(join(dataDir, 'outpost.db'));
  try {
    database.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE');
    database.prepare('DELETE FROM calendars WHERE id = ?').run(work.id);
    database.exec('COMMIT');
  } finally {
    database.close();
  }
  await page.reload();
  const newEventBtn = page.getByRole('button', { name: 'New event', exact: true });
  await expect(newEventBtn).toBeEnabled();
  await newEventBtn.click();
  const fallbackDialog = page.getByRole('dialog', { name: 'New event' });
  await expect(fallbackDialog.getByRole('combobox', { name: 'Calendar' })).toHaveValue(initialCalendar.id);
});

test('creates, preserves in draft, edits, validates, and clears Video meeting link independently of URL', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const calendar = await post<components['schemas']['CalendarResource']>(context, origin, '/calendars', { name: 'Work' });

  await page.setViewportSize({ width: 1280, height: 850 });
  await page.goto('/calendar?view=day&date=2027-03-16');

  // Open full event editor and fill Video meeting link + generic URL.
  await page.getByRole('button', { name: 'New event', exact: true }).click();
  const quick = page.getByRole('dialog', { name: 'New event' });
  await quick.getByLabel('Event title').fill('Video sync');
  await quick.getByRole('combobox', { name: 'Calendar', exact: true }).selectOption(calendar.id);
  await quick.getByRole('button', { name: 'More options' }).click();

  const full = page.getByRole('dialog', { name: 'Event options' });
  await pickDate(full.getByTestId('calendar-event-start-date'), '2027-03-16');
  await pickTime(full.getByTestId('calendar-event-start-time'), '10:00');
  await pickDate(full.getByTestId('calendar-event-end-date'), '2027-03-16');
  await pickTime(full.getByTestId('calendar-event-end-time'), '11:00');
  const videoInput = full.getByLabel('Video meeting link', { exact: true });
  const urlInput = full.getByLabel('URL', { exact: true });
  await videoInput.fill('https://video.example.test/standup');
  await urlInput.fill('https://docs.example.test/agenda');

  // Layout and overflow smoke check across all 3 Surface styles in Light and Dark modes.
  for (const surface of ['inset', 'hybrid', 'flat'] as const) {
    for (const mode of ['light', 'dark'] as const) {
      await page.evaluate(({ s, m }) => {
        document.documentElement.setAttribute('data-surface', s);
        document.documentElement.setAttribute('data-mode', m);
      }, { s: surface, m: mode });
      const box = await videoInput.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.width).toBeGreaterThan(150);
      expect(box!.height).toBeGreaterThan(20);
      const overflows = await full.evaluate((el) => el.scrollWidth > el.clientWidth + 1);
      expect(overflows).toBe(false);
    }
  }
  await page.evaluate(() => {
    document.documentElement.setAttribute('data-surface', 'inset');
    document.documentElement.setAttribute('data-mode', 'light');
  });

  // Draft state persists Video meeting link & URL across Pillar navigation.
  const nav = page.getByRole('navigation', { name: 'Workspace navigation' });
  await expect(nav.getByRole('link', { name: 'Calendar, unsaved draft' })).toBeVisible();
  await nav.getByRole('link', { name: 'Contacts' }).click();
  await expect(page).toHaveURL(/\/contacts/);
  await nav.getByRole('link', { name: /^Calendar/ }).click();
  await expect(page).toHaveURL(/\/calendar/);
  const restored = page.getByRole('dialog', { name: 'Event options' });
  await expect(restored.getByLabel('Video meeting link', { exact: true })).toHaveValue('https://video.example.test/standup');
  await expect(restored.getByLabel('URL', { exact: true })).toHaveValue('https://docs.example.test/agenda');

  // Save event and verify POST payload + RFC 7986 CONFERENCE.
  const createdResPromise = page.waitForResponse(
    (res) => res.url().endsWith('/api/v1/calendar/events') && res.request().method() === 'POST' && res.ok(),
  );
  await restored.getByRole('button', { name: 'Save event', exact: true }).click();
  const created = (await (await createdResPromise).json()) as components['schemas']['CalendarEventDocument'];
  expect(created.conference_url).toBe('https://video.example.test/standup');
  expect(created.url).toBe('https://docs.example.test/agenda');
  expect(created.icalendar).toContain('CONFERENCE;VALUE=URI;FEATURE=VIDEO:https://video.example.test/standup');
  expect(created.icalendar).toContain('URL:https://docs.example.test/agenda');

  // Event details popover shows Join meeting for Video meeting link AND generic URL separately.
  const timed = page.getByRole('region', { name: 'Timed events' });
  await timed.getByRole('button', { name: 'Video sync' }).click();
  const popover = page.getByTestId('calendar-event-popover');
  const join = popover.getByRole('link', { name: 'Join meeting', exact: true });
  await expect(join).toHaveAttribute('href', 'https://video.example.test/standup');
  await expect(popover.getByText('video.example.test', { exact: true })).toBeVisible();
  await expect(popover.getByRole('link', { name: 'https://docs.example.test/agenda', exact: true })).toHaveAttribute('href', 'https://docs.example.test/agenda');

  // Edit event: reject invalid link, then update Video meeting link while preserving URL.
  await popover.getByRole('button', { name: 'Edit event' }).click();
  const quickEdit = page.getByRole('dialog', { name: 'Edit event' });
  await quickEdit.getByRole('button', { name: 'More options' }).click();
  const editor = page.getByRole('dialog', { name: 'Edit event' });
  await expect(editor.getByLabel('Video meeting link', { exact: true })).toHaveValue('https://video.example.test/standup');
  await expect(editor.getByLabel('URL', { exact: true })).toHaveValue('https://docs.example.test/agenda');

  await editor.getByLabel('Video meeting link', { exact: true }).fill('javascript:alert(1)');
  await editor.getByRole('button', { name: 'Save event', exact: true }).click();
  await expect(editor.getByRole('alert')).toContainText(/HTTP or HTTPS/i);

  const patchedResPromise = page.waitForResponse(
    (res) => res.url().endsWith(`/api/v1/calendar/events/${created.id}`) && res.request().method() === 'PATCH' && res.ok(),
  );
  await editor.getByLabel('Video meeting link', { exact: true }).fill('https://video.example.test/room-2');
  await editor.getByRole('button', { name: 'Save event', exact: true }).click();
  const patched = (await (await patchedResPromise).json()) as components['schemas']['CalendarEventDocument'];
  expect(patched.conference_url).toBe('https://video.example.test/room-2');
  expect(patched.url).toBe('https://docs.example.test/agenda');
  await expect(editor).toBeHidden();

  await timed.getByRole('button', { name: 'Video sync' }).click();
  await expect(popover.getByRole('link', { name: 'Join meeting', exact: true })).toHaveAttribute('href', 'https://video.example.test/room-2');
  await expect(popover.getByRole('link', { name: 'https://docs.example.test/agenda', exact: true })).toBeVisible();

  // Clear Video meeting link: Join meeting disappears while generic URL stays intact.
  await popover.getByRole('button', { name: 'Edit event' }).click();
  await page.getByRole('dialog', { name: 'Edit event' }).getByRole('button', { name: 'More options' }).click();
  const clearEditor = page.getByRole('dialog', { name: 'Edit event' });
  const clearedResPromise = page.waitForResponse(
    (res) => res.url().endsWith(`/api/v1/calendar/events/${created.id}`) && res.request().method() === 'PATCH' && res.ok(),
  );
  await clearEditor.getByLabel('Video meeting link', { exact: true }).fill('');
  await clearEditor.getByRole('button', { name: 'Save event', exact: true }).click();
  const cleared = (await (await clearedResPromise).json()) as components['schemas']['CalendarEventDocument'];
  expect(cleared.conference_url ?? '').toBe('');
  expect(cleared.url).toBe('https://docs.example.test/agenda');
  await expect(clearEditor).toBeHidden();

  await timed.getByRole('button', { name: 'Video sync' }).click();
  await expect(popover.getByRole('link', { name: 'Join meeting', exact: true })).toHaveCount(0);
  await expect(popover.getByRole('link', { name: 'https://docs.example.test/agenda', exact: true })).toBeVisible();
});

test('auto-loads Calendar search results on scroll, recovers from next-page failure, and resets cleanly on query or filter changes', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const work = await post<{ id: string }>(context, origin, '/calendars', { name: 'Work' });
  const personal = await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' });

  for (let i = 1; i <= 102; i++) {
    const label = String(i).padStart(3, '0');
    const day = String(1 + ((i - 1) % 28)).padStart(2, '0');
    const month = String(1 + Math.floor((i - 1) / 28)).padStart(2, '0');
    await post(context, origin, '/calendar/events', {
      calendar_id: work.id,
      summary: `Paginated summit ${label}`,
      start: `2027-${month}-${day}T09:00:00`,
      end: `2027-${month}-${day}T09:30:00`,
      timezone: 'UTC',
    });
  }
  await post(context, origin, '/calendar/events', {
    calendar_id: personal.id,
    summary: 'Personal summit alpha',
    start: '2027-05-01T10:00:00',
    end: '2027-05-01T10:30:00',
    timezone: 'UTC',
  });
  await post(context, origin, '/calendar/events', {
    calendar_id: personal.id,
    summary: 'Personal summit beta',
    start: '2027-05-02T10:00:00',
    end: '2027-05-02T10:30:00',
    timezone: 'UTC',
  });
  await post(context, origin, '/calendar/events', {
    calendar_id: personal.id,
    summary: 'Quiet lantern',
    start: '2027-05-03T11:00:00',
    end: '2027-05-03T11:30:00',
    timezone: 'UTC',
  });

  await page.setViewportSize({ width: 1280, height: 850 });
  await page.goto('/calendar?view=week&date=2027-03-15');
  await expect(page.getByRole('button', { name: 'Week', exact: true })).toHaveAttribute('aria-pressed', 'true');

  let page3Cursor: string | null = null;
  let failPage3 = true;
  let page3FailureCount = 0;

  let holdPaginatedPage2 = false;
  const deferred = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((res) => {
      resolve = res;
    });
    return { promise, resolve };
  };
  const stalePage2Started = deferred();
  const stalePage2Gate = deferred();

  await page.route(
    (url) => url.pathname === '/api/v1/calendar/search' && url.searchParams.has('cursor'),
    async (route) => {
      const url = new URL(route.request().url());
      const q = url.searchParams.get('q') ?? '';
      const cursor = url.searchParams.get('cursor');

      if (q === 'Paginated' && holdPaginatedPage2) {
        holdPaginatedPage2 = false;
        stalePage2Started.resolve();
        await stalePage2Gate.promise;
        await route.continue().catch(() => {});
        return;
      }

      if (q === 'summit') {
        if (page3Cursor === null) {
          const response = await route.fetch();
          const json = (await response.json()) as { next_cursor?: string | null };
          page3Cursor = json.next_cursor ?? null;
          await route.fulfill({ response });
          return;
        }
        if (cursor === page3Cursor && failPage3) {
          page3FailureCount += 1;
          await route.fulfill({
            status: 500,
            contentType: 'application/problem+json',
            body: '{"title":"Internal Server Error","status":500}',
          });
          return;
        }
      }
      await route.continue().catch(() => {});
    },
  );

  await searchIn(page, 'calendar', 'summit');
  const results = page.getByRole('region', { name: 'Matching events' });
  const list = results.getByRole('list', { name: 'Matching events' });
  const rows = list.locator(':scope > li');
  const listEnd = results.getByTestId('calendar-search-list-end');

  await expect(rows).toHaveCount(50);
  await expect(results.getByRole('button', { name: 'Load more matches' })).toHaveCount(0);
  await expect(listEnd).toHaveText('Loading more matches…');

  // Scrolling to the end auto-loads page 2 (50 -> 100 rows) with no manual click.
  await listEnd.scrollIntoViewIfNeeded();
  await expect(rows).toHaveCount(100);
  await expect(listEnd).toHaveText('Loading more matches…');
  expect(page3Cursor).toBeTruthy();
  expect(page3FailureCount).toBe(0);

  // Scrolling to the end of page 2 triggers page 3, which fails: loaded rows stay intact,
  // no top-level search alert replaces them, and no retry loop occurs (1 initial + 1 retry = 2).
  await listEnd.scrollIntoViewIfNeeded();
  await expect(listEnd).toContainText('More matches could not be loaded.');
  await expect(listEnd.getByRole('button', { name: 'Try again' })).toBeVisible();
  await expect(results.getByRole('alert')).toHaveCount(0);
  await expect(rows).toHaveCount(100);
  expect(page3FailureCount).toBe(2);

  // Allowing page 3 and clicking Try again loads the remaining 4 matches and shows end-of-list status.
  failPage3 = false;
  await listEnd.getByRole('button', { name: 'Try again' }).click();
  await expect(rows).toHaveCount(104);
  await expect(listEnd).toHaveText('No more matches');

  // Switching to a filter chip resets scroll cleanly and shows only that calendar's matches.
  await results.getByRole('button', { name: 'Filter' }).click();
  await results.getByRole('combobox', { name: 'Calendar', exact: true }).selectOption(personal.id);
  await expect(results.getByRole('button', { name: 'Remove filter: Personal' })).toBeVisible();
  await expect(rows).toHaveCount(2);
  await expect(results).toContainText('Personal summit alpha');
  await expect(results).toContainText('Personal summit beta');
  expect(await results.evaluate((el) => el.scrollTop)).toBe(0);

  // Removing the filter chip resets cleanly back to all calendars.
  await results.getByRole('button', { name: 'Remove filter: Personal' }).click();
  await expect(results.getByRole('button', { name: 'Remove filter: Personal' })).toHaveCount(0);
  await expect(rows).toHaveCount(104);
  expect(await results.evaluate((el) => el.scrollTop)).toBe(0);

  // Changing the search query while a next-page request is in flight never appends stale pages.
  holdPaginatedPage2 = true;
  const input = page.getByTestId('header-search-input');
  await input.fill('Paginated');
  await expect(rows).toHaveCount(50);
  await listEnd.scrollIntoViewIfNeeded();
  await stalePage2Started.promise;

  await input.fill('lantern');
  await expect(rows).toHaveCount(1);
  await expect(results).toContainText('Quiet lantern');
  expect(await results.evaluate((el) => el.scrollTop)).toBe(0);

  // Releasing the delayed stale page-2 request for 'Paginated' leaves 'lantern' results untouched.
  stalePage2Gate.resolve();
  await expect(rows).toHaveCount(1);
  await expect(results).not.toContainText('Paginated summit');
});

test('Calendar pickers honor date_format, 24h, weekStart, non-zero seconds, and layered Escape', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const calendar = await post<components['schemas']['CalendarResource']>(context, origin, '/calendars', { name: 'Work' });
  await setPreferences(context, origin, {
    calendar_timezone: 'UTC',
    date_format: 'dmy',
    calendar_time_format: '24h',
    calendar_week_start: 'monday',
  });

  // Seed an imported event with non-zero seconds and another with no explicit end.
  const secondsIcs = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Outpost Test//EN',
    'BEGIN:VEVENT', 'UID:seconds-test@example.test', 'DTSTAMP:20260101T000000Z',
    'DTSTART:20270316T093015Z', 'DTEND:20270316T104530Z',
    'SUMMARY:Precision sync', 'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n');
  const precisionEvent = await post<{ id: string }>(context, origin, '/calendar/events', {
    calendar_id: calendar.id,
    icalendar: secondsIcs,
  });

  // 1) EventDialog preserves non-zero seconds for imported events without showing seconds on empty End.
  await page.goto(`/calendar?view=day&date=2027-03-16&event=${encodeURIComponent(precisionEvent.id)}`);
  const popover = page.getByTestId('calendar-event-popover');
  await expect(popover).toBeVisible();
  await popover.getByRole('button', { name: 'Edit event', exact: true }).click();
  await popover.getByRole('button', { name: 'More options', exact: true }).click();
  const editDialog = page.getByRole('dialog', { name: 'Edit event' });
  await expect(editDialog.getByTestId('calendar-event-start-date')).toContainText('16 Mar 2027');
  await expect(editDialog.getByTestId('calendar-event-start-time')).toHaveAttribute('data-value', '09:30:15');
  await expect(editDialog.getByTestId('calendar-event-start-time')).toHaveValue('09:30:15');
  await expect(editDialog.getByTestId('calendar-event-end-time')).toHaveAttribute('data-value', '10:45:30');
  await expect(editDialog.getByTestId('calendar-event-end-time')).toHaveValue('10:45:30');
  await editDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(editDialog).toHaveCount(0);

  // 2) New event dialog seeds next whole hour (no seconds), clearing End stays seconds-free, and RecurrenceEditor Last repeat date uses DatePicker (dmy + Monday weekStart).
  await page.getByRole('button', { name: 'New event', exact: true }).click();
  const quick = page.getByRole('dialog', { name: 'New event' });
  await quick.getByLabel('Event title').fill('Weekly check-in');
  await quick.getByRole('button', { name: 'More options' }).click();
  const full = page.getByRole('dialog', { name: 'Event options' });
  await expect(full.getByTestId('calendar-event-start-date')).toContainText('16 Mar 2027');
  await expect(full.getByTestId('calendar-event-start-time')).toHaveValue(/^\d{2}:00$/);
  await expect(full.getByTestId('calendar-event-end-time')).toHaveValue(/^\d{2}:00$/);
  await full.getByRole('button', { name: 'Clear end time', exact: true }).click();
  await expect(full.getByTestId('calendar-event-end-time')).toHaveValue('');
  await full.getByRole('combobox', { name: 'Repeat', exact: true }).selectOption('weekly');
  await full.getByRole('combobox', { name: 'Repeat ends', exact: true }).selectOption('date');
  const untilPicker = full.getByTestId('calendar-recurrence-until');
  await expect(untilPicker).toContainText('16 Mar 2027');
  await untilPicker.click();
  const untilPopover = page.locator('[data-date-picker-popover="true"]').last();
  await expect(untilPopover.getByRole('columnheader').first()).toHaveAccessibleName('Monday');
  await page.keyboard.press('Escape');
  await expect(untilPopover).toBeHidden();
  await expect(full).toBeVisible();
  await pickDate(untilPicker, '2027-03-30');
  await expect(untilPicker).toHaveAttribute('data-value', '2027-03-30');
  await expect(untilPicker).toContainText('30 Mar 2027');
  // Moving Start past Last repeat date flags Last repeat date invalid and blocks Save.
  await pickDate(full.getByTestId('calendar-event-start-date'), '2027-04-02');
  await expect(untilPicker).toHaveAttribute('aria-invalid', 'true');
  await expect(full.getByTestId('calendar-recurrence-until-error')).toHaveText('Last repeat date must be on or after the start date.');
  await full.getByRole('button', { name: 'Save event' }).click();
  await expect(full).toBeVisible();
  await expect(untilPicker).toBeFocused();
  await pickDate(full.getByTestId('calendar-event-start-date'), '2027-03-16');
  await expect(untilPicker).not.toHaveAttribute('aria-invalid', 'true');
  await full.getByRole('button', { name: 'Save event' }).click();
  await expect(full).toHaveCount(0);

  // 3) QuickCreate Escape inside TimeCombobox reverts an invalid edit without closing QuickCreate.
  const timed = page.getByRole('region', { name: 'Timed events' });
  const column = timed.getByRole('group', { name: /March 16, 2027|16 March 2027/ });
  await expect(column).toHaveAttribute('data-can-create', 'true');
  const box = (await column.boundingBox())!;
  await column.click({ button: 'right', position: { x: Math.round(box.width / 2), y: Math.round(box.height * (14 / 24) + 4) } });
  await page.getByRole('menuitem', { name: 'New event', exact: true }).click();
  const quickCreate = page.getByTestId('calendar-quick-create');
  await expect(quickCreate).toBeVisible();
  const quickStart = quickCreate.getByTestId('calendar-quick-start');
  await expect(quickStart).toHaveValue('14:00');
  await quickStart.click();
  await quickStart.fill('not-a-time');
  await page.keyboard.press('Escape');
  await expect(quickCreate).toBeVisible();
  await expect(quickStart).toHaveValue('14:00');
  await page.keyboard.press('Escape');
  await expect(quickCreate).toHaveCount(0);

  // 4) CalendarSearch DatePicker Escape closes only the date picker popover, keeping search open.
  await searchIn(page, 'calendar', 'Precision');
  const search = page.locator('#calendar-search-results');
  await expect(search).toBeVisible();
  await search.getByRole('button', { name: 'Filter' }).click();
  const fromPicker = search.getByTestId('calendar-search-from');
  await fromPicker.click();
  const searchDatePopover = page.locator('[data-date-picker-popover="true"]').last();
  await expect(searchDatePopover).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(searchDatePopover).toBeHidden();
  await expect(search).toBeVisible();
});

const ATTENDEE_SQUARE_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

test('Calendar attendee search renders Contact photos with initials and photo-error fallback', async ({
  page,
  context,
  origin,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);

  const booksRes = await context.request.get(`${origin}/api/v1/address-books`);
  await expect(booksRes).toBeOK();
  const bookID = ((await booksRes.json()) as { items: { id: string }[] }).items[0]!.id;

  const dana = await post<{ id: string }>(context, origin, `/address-books/${bookID}/contacts`, {
    first_name: 'Dana',
    last_name: 'Rivera',
    photo: ATTENDEE_SQUARE_PNG,
    details: [{ kind: 'EMAIL', line: -1, label: 'Work', value: 'dana@example.test' }],
  });
  const sam = await post<{ id: string }>(context, origin, `/address-books/${bookID}/contacts`, {
    first_name: 'Sam',
    last_name: 'Patel',
    photo: ATTENDEE_SQUARE_PNG,
    details: [{ kind: 'EMAIL', line: -1, label: 'Work', value: 'sam@example.test' }],
  });
  await post(context, origin, `/address-books/${bookID}/contacts`, {
    first_name: 'Alex',
    last_name: 'Morgan',
    details: [{ kind: 'EMAIL', line: -1, label: 'Work', value: 'alex@example.test' }],
  });

  await page.route((url) => url.pathname === `/api/v1/contacts/${sam.id}/photo`, (route) =>
    route.fulfill({ status: 404, body: '' }),
  );

  const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' });
  await post(context, origin, '/calendar/events', {
    calendar_id: calendar.id,
    summary: 'Vendor kickoff',
    start: '2027-03-14T09:00:00',
    end: '2027-03-14T09:30:00',
    timezone: 'UTC',
  });

  await page.goto('/calendar?view=agenda&date=2027-03-14');
  await page.getByRole('button', { name: 'Vendor kickoff', exact: true }).press('Enter');
  await page.getByRole('dialog', { name: 'Vendor kickoff' }).getByRole('button', { name: 'Edit event' }).press('Enter');
  const editor = page.getByRole('dialog', { name: 'Edit event' });
  await editor.getByRole('button', { name: 'More options' }).press('Enter');
  const attendeeInput = editor.getByRole('combobox', { name: 'Add attendee' });
  const attendeeList = editor.getByRole('listbox');

  await attendeeInput.fill('Dana');
  const danaOpt = attendeeList.getByRole('option').filter({ hasText: 'Dana Rivera' });
  await expect(danaOpt).toBeVisible();
  const danaImg = danaOpt.locator('img');
  await expect(danaImg).toHaveAttribute('src', `/api/v1/contacts/${dana.id}/photo?v=1`);
  await expect.poll(() => danaImg.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0)).toBe(true);

  await attendeeInput.fill('Sam');
  const samOpt = attendeeList.getByRole('option').filter({ hasText: 'Sam Patel' });
  await expect(samOpt).toBeVisible();
  await expect(samOpt.locator('[data-avatar-source="initials"]')).toHaveText('SP');
  await expect(samOpt.locator('img')).toHaveCount(0);

  await attendeeInput.fill('Alex');
  const alexOpt = attendeeList.getByRole('option').filter({ hasText: 'Alex Morgan' });
  await expect(alexOpt).toBeVisible();
  await expect(alexOpt.locator('[data-avatar-source="initials"]')).toHaveText('AM');
});

test('renders continuous multi-day Month bars across week rows with continuation edges, +N overflow, and Surface/mode parity', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' });
  await setPreferences(context, origin, { calendar_timezone: 'UTC', calendar_week_start: 'monday' });

  for (const [summary, times] of [
    // Crosses week boundary: Sat Mar 13 .. Tue Mar 16
    ['Retreat', ['DTSTART;VALUE=DATE:20270313', 'DTEND;VALUE=DATE:20270317']],
    // Multi-day starting Mon Mar 15 .. Thu Mar 18 (sits cleanly in lane 1 below continuing Retreat)
    ['Conference', ['DTSTART;VALUE=DATE:20270315', 'DTEND;VALUE=DATE:20270319']],
    // Single-day event on Wed Mar 17 (sits below Conference with zero vertical overlap)
    ['Demo review', ['DTSTART:20270317T100000Z', 'DTEND:20270317T110000Z']],
    // Five single-day events on Fri Mar 19 to trigger "+1 more" overflow
    ['Slot 1', ['DTSTART:20270319T080000Z', 'DTEND:20270319T083000Z']],
    ['Slot 2', ['DTSTART:20270319T090000Z', 'DTEND:20270319T093000Z']],
    ['Slot 3', ['DTSTART:20270319T100000Z', 'DTEND:20270319T103000Z']],
    ['Slot 4', ['DTSTART:20270319T110000Z', 'DTEND:20270319T113000Z']],
    ['Slot 5', ['DTSTART:20270319T120000Z', 'DTEND:20270319T123000Z']],
  ] as const) {
    const icalendar = [
      'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Test//EN', 'BEGIN:VEVENT',
      'UID:' + summary.replaceAll(' ', '-') + '@example.test', 'DTSTAMP:20260101T000000Z', ...times,
      'SUMMARY:' + summary, 'END:VEVENT', 'END:VCALENDAR', '',
    ].join('\r\n');
    await post(context, origin, '/calendar/events', { calendar_id: calendar.id, icalendar });
  }

  await page.setViewportSize({ width: 1280, height: 900 });
  await page.clock.setFixedTime(new Date('2027-03-15T09:00:00Z'));
  await page.goto('/calendar?view=month&date=2027-03-15');

  const weekMar8 = page.locator('.calendar-month-week[data-week-start="2027-03-08"]');
  const weekMar15 = page.locator('.calendar-month-week[data-week-start="2027-03-15"]');

  // Retreat renders as 2 continuous segments (Sat-Sun in week Mar 8, Mon-Tue in week Mar 15) with continuation edges.
  const retreatPart1 = weekMar8.locator('.calendar-month-span-slot', { hasText: 'Retreat' });
  const retreatPart2 = weekMar15.locator('.calendar-month-span-slot', { hasText: 'Retreat' });
  const conferenceBar = weekMar15.locator('.calendar-month-span-slot', { hasText: 'Conference' });
  await expect(retreatPart1).toHaveAttribute('data-continues-end', 'true');
  await expect(retreatPart2).toHaveAttribute('data-continues-start', 'true');
  await expect(conferenceBar).toBeVisible();
  await expect(page.locator('.calendar-month-grid').getByRole('button', { name: 'Conference' })).toHaveCount(1);

  // Spanning bar width spans across multiple day columns; Demo review on Wed Mar 17 sits cleanly below Conference.
  const [monBox, confBox, retreat2Box, demoBox] = await Promise.all([
    page.locator('.calendar-month-day[data-calendar-day="2027-03-15"]').boundingBox(),
    conferenceBar.boundingBox(),
    retreatPart2.boundingBox(),
    page.locator('.calendar-month-day[data-calendar-day="2027-03-17"]').getByRole('button', { name: 'Demo review' }).boundingBox(),
  ]);
  expect(monBox).not.toBeNull();
  expect(confBox).not.toBeNull();
  expect(retreat2Box).not.toBeNull();
  expect(demoBox).not.toBeNull();
  expect(confBox!.width).toBeGreaterThan(monBox!.width * 3.5);
  // Continuing Retreat stays in lane 0 above Conference in lane 1.
  expect(retreat2Box!.y + retreat2Box!.height).toBeLessThanOrEqual(confBox!.y + 1);
  // Single-day Demo review sits cleanly below Conference with zero vertical overlap.
  expect(demoBox!.y).toBeGreaterThanOrEqual(confBox!.y + confBox!.height - 1);

  // Busy Friday (5 events) shows graceful "+1 more" button; clicking opens the overflow popover with Slot 5.
  const moreBtn = page.getByTestId('calendar-month-more-2027-03-19');
  await expect(moreBtn).toHaveText('+1 more');
  await moreBtn.click();
  const overflowPopover = page.getByTestId('calendar-month-overflow-2027-03-19');
  await expect(overflowPopover).toBeVisible();
  await overflowPopover.getByRole('button', { name: 'Slot 5' }).click();
  await expect(page.getByRole('dialog', { name: 'Slot 5' })).toBeVisible();
  await page.keyboard.press('Escape');

  // Verify desktop Month view renders cleanly with zero horizontal overflow.
  await expect(conferenceBar).toBeVisible();
  const desktopOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(desktopOverflow, 'Month desktop overflow').toBeLessThanOrEqual(1);

  // Phone look: no spanning overlay bars; compact marks appear and zero overflow.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('html')).toHaveAttribute('data-surface', 'phone');
  await expect(page.locator('.calendar-month-spans')).toHaveCount(0);
  await expect(page.locator('.calendar-month-day[data-calendar-day="2027-03-19"] .calendar-month-more')).toHaveText('+3');
  const phoneOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(phoneOverflow, 'Month phone overflow').toBeLessThanOrEqual(1);
});

test('re-clicking the active Calendar view tab snaps back to todayForView while switching views preserves the browsing date', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, { calendar_timezone: 'UTC' });

  await page.setViewportSize({ width: 1280, height: 850 });
  // Fixed Sunday (2027-03-14) so Work Week todayForView lands on upcoming Monday (2027-03-15).
  await page.clock.setFixedTime(new Date('2027-03-14T12:00:00Z'));
  await page.goto('/calendar?view=month&date=2027-05-20');
  await expect(page.getByRole('button', { name: 'Month', exact: true })).toHaveAttribute('aria-pressed', 'true');

  // Switching to a different view preserves the current browsing date (2027-05-20).
  await page.getByRole('button', { name: 'Week', exact: true }).click();
  await expect(page).toHaveURL((url) => url.searchParams.get('view') === 'week' && url.searchParams.get('date') === '2027-05-20');

  // Re-clicking the active Week view tab snaps back to today (2027-03-14).
  await page.getByRole('button', { name: 'Week', exact: true }).click();
  await expect(page).toHaveURL((url) => url.searchParams.get('view') === 'week' && url.searchParams.get('date') === '2027-03-14');

  // Re-clicking active Work Week on a Sunday snaps to upcoming Monday (2027-03-15).
  await page.goto('/calendar?view=work-week&date=2027-05-20');
  await expect(page.getByRole('button', { name: 'Work Week', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: 'Work Week', exact: true }).click();
  await expect(page).toHaveURL((url) => url.searchParams.get('view') === 'work-week' && url.searchParams.get('date') === '2027-03-15');

  // Re-clicking active Day, Month, and Agenda tabs each snap back to today (2027-03-14).
  for (const [view, label] of [
    ['day', 'Day'],
    ['month', 'Month'],
    ['agenda', 'Agenda'],
  ] as const) {
    await page.goto(`/calendar?view=${view}&date=2027-05-20`);
    const tab = page.getByRole('button', { name: label, exact: true });
    await expect(tab).toHaveAttribute('aria-pressed', 'true');
    await tab.click();
    await expect(page).toHaveURL((url) => url.searchParams.get('view') === view && url.searchParams.get('date') === '2027-03-14');
  }
});
