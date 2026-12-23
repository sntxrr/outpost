import type { BrowserContext, Locator, Page } from '@playwright/test';
import { expect, pickTime, post, test } from './instance';
import type { components } from '../src/api/schema';

test.use({ preSeedAdmin: true });

type EventDocument = components['schemas']['CalendarEventDocument'];

const admin = { email: 'admin@example.test', password: 'outpost smoke admin password' };

// New events take the viewer's zone. On 2027-03-10 New York is UTC-5.
test.use({ timezoneId: 'America/New_York' });

// Seeded events are floating wall times, so the grid shows them at the
// written time.
function icalendar(summary: string, start: string, end: string, extra: string[] = []) {
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Test//EN', 'BEGIN:VEVENT',
    'UID:' + summary.replaceAll(' ', '-') + '@example.test', 'DTSTAMP:20260101T000000Z',
    'DTSTART:' + start, 'DTEND:' + end, ...extra, 'SUMMARY:' + summary, 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n');
}

async function createEvent(context: BrowserContext, origin: string, calendar: string, summary: string, start: string, end: string, extra?: string[]) {
  return post<EventDocument>(context, origin, '/calendar/events', { calendar_id: calendar, icalendar: icalendar(summary, start, end, extra) });
}

// Dialogs and popovers, but not the toasts that confirm a change.
const openOverlays = 'dialog[open], [role="dialog"]:not([data-testid="toast"])';

async function readEvent(context: BrowserContext, origin: string, id: string) {
  const response = await context.request.get(origin + '/api/v1/calendar/events/' + id);
  await expect(response).toBeOK();
  return await response.json() as EventDocument;
}

async function occurrences(context: BrowserContext, origin: string, start: string, end: string) {
  const response = await context.request.get(origin + '/api/v1/calendar/occurrences', {
    params: { start, end, timezone: 'UTC' },
  });
  await expect(response).toBeOK();
  return (await response.json() as { items: components['schemas']['CalendarEventResource'][] }).items;
}

function column(page: Page, label: RegExp) {
  return page.getByRole('region', { name: 'Timed events' }).getByRole('group', { name: label });
}

// One grid minute in pixels, from the rendered 24-hour column.
async function minutePixels(day: Locator) {
  const box = await day.boundingBox();
  expect(box).not.toBeNull();
  return box!.height / 1440;
}

async function dragBy(page: Page, from: { x: number; y: number }, to: { x: number; y: number }) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  // Several steps cross the 4px drag threshold and update the preview.
  await page.mouse.move((from.x + to.x) / 2, (from.y + to.y) / 2, { steps: 4 });
  await page.mouse.move(to.x, to.y, { steps: 4 });
  await page.mouse.up();
}

async function openWeek(page: Page, date: string) {
  await page.setViewportSize({ width: 1280, height: 850 });
  // The grid opens an hour before now: at 9 AM it shows 8 AM to past 6 PM.
  await page.clock.setFixedTime(new Date(date + 'T09:00:00'));
  await page.goto('/calendar?view=week&date=' + date);
  await expect(page.getByRole('region', { name: 'Timed events' })).toBeVisible();
}

test.skip('creates an event in place from a click on the grid', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  await post(context, origin, '/calendars', { name: 'Personal' });
  await openWeek(page, '2027-03-10');
  const tuesday = column(page, /Tuesday, March 9, 2027/);
  const minute = await minutePixels(tuesday);
  const day = (await tuesday.boundingBox())!;
  const at = (minutes: number) => ({ x: day.x + day.width / 2, y: day.y + minutes * minute + 2 });
  const quick = page.getByTestId('calendar-quick-create');
  const draft = tuesday.locator('.calendar-draft');
  // The hour labels sit outside every day, so a click there only closes the form.
  const hours = (await page.locator('.calendar-hours').boundingBox())!;
  const clickAway = () => page.mouse.click(hours.x + hours.width / 2, at(12 * 60).y);

  // A click at 11:15 drops a one-hour draft and a small form beside it,
  // with no modal dialog over the grid.
  await page.mouse.click(at(11 * 60 + 15).x, at(11 * 60 + 15).y);
  await expect(quick).toBeVisible();
  await expect(draft).toContainText('11:15 AM – 12:15 PM');
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  await expect(quick.getByLabel('Event title')).toBeFocused();
  await expect(quick.getByLabel('Start', { exact: true })).toHaveValue('11:15 AM');
  await expect(quick.getByLabel('End', { exact: true })).toHaveValue('12:15 PM');
  await expect(quick.getByRole('combobox', { name: 'Calendar' })).toHaveValue(/.+/);
  await expect(quick.getByLabel('All day')).not.toBeChecked();

  // A new end time resizes the draft before it is saved.
  await pickTime(quick.getByTestId('calendar-quick-end'), '13:00');
  await expect(draft).toContainText('11:15 AM – 1:00 PM');
  await pickTime(quick.getByTestId('calendar-quick-end'), '12:15');
  await expect(draft).toContainText('11:15 AM – 12:15 PM');

  // Enter saves. The event lands where it was clicked and stays selected.
  await quick.getByLabel('Event title').fill('Dentist');
  await quick.getByLabel('Event title').press('Enter');
  await expect(quick).toHaveCount(0);
  const dentist = tuesday.getByRole('button', { name: 'Dentist' });
  await expect(dentist).toHaveAttribute('data-selected', 'true');
  await expect(dentist).toBeFocused();
  await expect(dentist).toHaveAccessibleDescription(/11:15 AM.*12:15 PM/);
  const saved = (await occurrences(context, origin, '2027-03-09', '2027-03-10')).find(({ summary }) => summary === 'Dentist');
  expect([saved?.start, saved?.end]).toEqual(['2027-03-09T16:15:00Z', '2027-03-09T17:15:00Z']);
  await expect(page.locator('dialog[open]')).toHaveCount(0);

  // Escape drops an untitled draft, and so does a click away.
  await page.mouse.click(at(14 * 60).x, at(14 * 60).y);
  await expect(quick).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(quick).toHaveCount(0);
  await expect(draft).toHaveCount(0);
  await page.mouse.click(at(15 * 60).x, at(15 * 60).y);
  await expect(quick).toBeVisible();
  await clickAway();
  await expect(quick).toHaveCount(0);
  await expect(draft).toHaveCount(0);

  // A click away keeps a draft that has a title.
  await page.mouse.click(at(16 * 60).x, at(16 * 60).y);
  await quick.getByLabel('Event title').fill('Call Sam');
  await clickAway();
  await expect(tuesday.getByRole('button', { name: 'Call Sam' })).toBeVisible();
  const titles = (await occurrences(context, origin, '2027-03-09', '2027-03-10')).map(({ summary }) => summary).sort();
  expect(titles).toEqual(['Call Sam', 'Dentist']);

  // More options carries the draft into the full editor. Focusing Call Sam
  // scrolled the grid, so measure the day again; 1 PM is free and on screen.
  const scrolled = (await tuesday.boundingBox())!;
  await page.mouse.click(scrolled.x + scrolled.width / 2, scrolled.y + 13 * 60 * minute + 2);
  await quick.getByLabel('Event title').fill('Gym');
  await quick.getByRole('button', { name: 'More options' }).click();
  const editor = page.getByRole('dialog', { name: 'Event options' });
  await expect(editor.getByLabel('Event title')).toHaveValue('Gym');
  await expect(editor.getByTestId('calendar-event-start-date')).toHaveAttribute('data-value', '2027-03-09');
  await expect(editor.getByTestId('calendar-event-start-time')).toHaveAttribute('data-value', '13:00');
  await expect(editor.getByTestId('calendar-event-end-date')).toHaveAttribute('data-value', '2027-03-09');
  await expect(editor.getByTestId('calendar-event-end-time')).toHaveAttribute('data-value', '14:00');
  await expect(quick).toHaveCount(0);
});

test('drags to create, move and resize Calendar events in 15-minute steps', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' });
  const standup = await createEvent(context, origin, calendar.id, 'Standup', '20270310T100000', '20270310T110000');
  await openWeek(page, '2027-03-10');

  const wednesday = column(page, /Wednesday, March 10, 2027/);
  const thursday = column(page, /Thursday, March 11, 2027/);
  const minute = await minutePixels(wednesday);
  const event = wednesday.getByRole('button', { name: 'Standup' });
  await event.scrollIntoViewIfNeeded();
  await expect(event).toHaveAttribute('data-draggable', 'true');

  // Move 90 minutes later and one day over: 10:00 becomes Thursday 11:30.
  const box = (await event.boundingBox())!;
  const target = (await thursday.boundingBox())!;
  const grab = { x: box.x + box.width / 2, y: box.y + 10 };
  await dragBy(page, grab, { x: target.x + target.width / 2, y: grab.y + 90 * minute });
  await expect(thursday.getByRole('button', { name: 'Standup' })).toBeVisible();
  await expect(page.locator(openOverlays)).toHaveCount(0);
  await expect(page.getByTestId('toast').filter({ hasText: 'Event moved' })).toBeVisible();
  let saved = await readEvent(context, origin, standup.id);
  expect([saved.start, saved.end]).toEqual(['2027-03-11T11:30:00', '2027-03-11T12:30:00']);

  // Pull the bottom edge 45 minutes down: the end becomes 13:15.
  const moved = thursday.getByRole('button', { name: 'Standup' });
  const movedBox = (await moved.boundingBox())!;
  const edge = { x: movedBox.x + movedBox.width / 2, y: movedBox.y + movedBox.height - 3 };
  await dragBy(page, edge, { x: edge.x, y: edge.y + 45 * minute });
  await expect.poll(async () => (await readEvent(context, origin, standup.id)).end).toBe('2027-03-11T13:15:00');
  saved = await readEvent(context, origin, standup.id);
  expect(saved.start).toBe('2027-03-11T11:30:00');

  // Undo takes the resize back on the same event.
  await page.getByTestId('toast').filter({ hasText: 'Event resized' }).getByRole('button', { name: 'Undo' }).click();
  await expect.poll(async () => (await readEvent(context, origin, standup.id)).end).toBe('2027-03-11T12:30:00');
  expect((await readEvent(context, origin, standup.id)).start).toBe('2027-03-11T11:30:00');
  await expect(moved).toContainText('12:30 PM');

  // A small, unsnapped nudge does not write anything (6 min stays below the 7.5-min snap half-step while clearing the 4px drag threshold).
  await expect(moved).toHaveAttribute('data-draggable', 'true');
  const writes: string[] = [];
  page.on('request', (request) => { if (request.method() === 'PATCH') writes.push(request.url()); });
  const nudge = (await moved.boundingBox())!;
  await dragBy(page, { x: nudge.x + nudge.width / 2, y: nudge.y + 10 }, { x: nudge.x + nudge.width / 2, y: nudge.y + 10 + 6 * minute });
  await expect(page.locator(openOverlays)).toHaveCount(0);
  expect(writes).toEqual([]);

  // Drag across an empty slot from 14:07 to 15:20: the editor opens with 14:00–15:30.
  await page.locator('.calendar-time-scroll').evaluate((element, top) => { element.scrollTop = top; }, 13 * 60 * minute);
  const day = (await wednesday.boundingBox())!;
  const x = day.x + day.width / 2;
  await dragBy(page, { x, y: day.y + (14 * 60 + 7) * minute }, { x, y: day.y + (15 * 60 + 20) * minute });
  const quick = page.getByTestId('calendar-quick-create');
  await expect(quick.getByLabel('Start', { exact: true })).toHaveValue('2:00 PM');
  await expect(quick.getByLabel('End', { exact: true })).toHaveValue('3:30 PM');
  await quick.getByLabel('Event title').fill('Review');
  await quick.getByRole('button', { name: 'Save' }).click();
  await expect(wednesday.getByRole('button', { name: 'Review' })).toBeVisible();
  const review = (await occurrences(context, origin, '2027-03-10', '2027-03-11')).find(({ summary }) => summary === 'Review');
  expect([review?.start, review?.end]).toEqual(['2027-03-10T19:00:00Z', '2027-03-10T20:30:00Z']);

  // The new event is zoned. Moving it 30 minutes writes 14:30 New York time.
  writes.length = 0;
  let reviewBox = (await wednesday.getByRole('button', { name: 'Review' }).boundingBox())!;
  const reviewGrab = { x: reviewBox.x + reviewBox.width / 2, y: reviewBox.y + 10 };
  await dragBy(page, reviewGrab, { x: reviewGrab.x, y: reviewGrab.y + 30 * minute });
  await expect.poll(async () => (await readEvent(context, origin, review!.id)).start).toBe('2027-03-10T19:30:00Z');
  await expect(wednesday.getByRole('button', { name: 'Review' })).toHaveAccessibleDescription(/2:30/);
  writes.length = 0;

  // Escape cancels a drag in progress without writing.
  reviewBox = (await wednesday.getByRole('button', { name: 'Review' }).boundingBox())!;
  await page.mouse.move(reviewBox.x + reviewBox.width / 2, reviewBox.y + 10);
  await page.mouse.down();
  await page.mouse.move(reviewBox.x + reviewBox.width / 2, reviewBox.y + 10 + 60 * minute, { steps: 4 });
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await expect(page.locator(openOverlays)).toHaveCount(0);
  expect(writes).toEqual([]);

  // Changing the week mid-drag removes the dragged event. Releasing later
  // must not save it to the new week.
  reviewBox = (await wednesday.getByRole('button', { name: 'Review' }).boundingBox())!;
  await page.mouse.move(reviewBox.x + reviewBox.width / 2, reviewBox.y + 10);
  await page.mouse.down();
  await page.mouse.move(reviewBox.x + reviewBox.width / 2, reviewBox.y + 10 + 60 * minute, { steps: 4 });
  await page.keyboard.press('ArrowRight');
  await expect(column(page, /Wednesday, March 17, 2027/)).toBeVisible();
  await page.mouse.up();
  await expect(page.locator(openOverlays)).toHaveCount(0);
  expect(writes).toEqual([]);
  // The next drag starts fresh: only its own 15-minute move is saved.
  await page.keyboard.press('ArrowLeft');
  reviewBox = (await wednesday.getByRole('button', { name: 'Review' }).boundingBox())!;
  const fresh = { x: reviewBox.x + reviewBox.width / 2, y: reviewBox.y + 10 };
  await dragBy(page, fresh, { x: fresh.x, y: fresh.y + 15 * minute });
  await expect.poll(async () => (await readEvent(context, origin, review!.id)).start).toBe('2027-03-10T19:45:00Z');
  expect(writes).toHaveLength(1);
});

test('asks which occurrences a recurring drag changes', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' });
  await createEvent(context, origin, calendar.id, 'Planning', '20270303T100000', '20270303T110000', ['RRULE:FREQ=WEEKLY;COUNT=3']);
  const starts = async () => (await occurrences(context, origin, '2027-03-01', '2027-03-22'))
    .filter(({ summary }) => summary === 'Planning').map(({ start }) => start);
  await openWeek(page, '2027-03-10');
  const wednesday = column(page, /Wednesday, March 10, 2027/);
  const minute = await minutePixels(wednesday);
  const scope = page.getByRole('dialog', { name: 'Edit recurring event' });

  async function dragPlanning(day: Locator, minutes: number) {
    const event = day.getByRole('button', { name: 'Planning' });
    await event.scrollIntoViewIfNeeded();
    const box = (await event.boundingBox())!;
    const grab = { x: box.x + box.width / 2, y: box.y + 10 };
    await dragBy(page, grab, { x: grab.x, y: grab.y + minutes * minute });
    await expect(scope).toBeVisible();
  }

  // Cancelling the scope prompt leaves the series alone.
  await dragPlanning(wednesday, 60);
  await expect(scope.getByText(/New start/)).toContainText('11:00');
  await expect(scope.getByRole('radio', { name: 'This occurrence' })).toBeChecked();
  await scope.getByRole('button', { name: 'Cancel' }).click();
  await expect(scope).toHaveCount(0);
  expect(await starts()).toEqual(['2027-03-03T10:00:00', '2027-03-10T10:00:00', '2027-03-17T10:00:00']);

  // A plain weekly rule can move as a whole series.
  await dragPlanning(wednesday, 60);
  await scope.getByRole('radio', { name: 'Entire series' }).check();
  await scope.getByRole('button', { name: 'Save changes' }).click();
  await expect(scope).toHaveCount(0);
  await expect.poll(starts).toEqual(['2027-03-03T11:00:00', '2027-03-10T11:00:00', '2027-03-17T11:00:00']);

  // One occurrence moves on its own.
  await dragPlanning(wednesday, 60);
  await scope.getByRole('button', { name: 'Save changes' }).click();
  await expect(scope).toHaveCount(0);
  await expect.poll(starts).toEqual(['2027-03-03T11:00:00', '2027-03-10T12:00:00', '2027-03-17T11:00:00']);

  // With an exception in place, the series can only change from the editor.
  await page.getByRole('button', { name: 'Next period', exact: true }).click();
  const next = column(page, /Wednesday, March 17, 2027/);
  await dragPlanning(next, 30);
  await expect(scope.getByRole('radio', { name: 'Entire series' })).toBeDisabled();
  await scope.getByRole('radio', { name: 'This and following occurrences' }).check();
  await scope.getByRole('button', { name: 'Save changes' }).click();
  await expect(scope).toHaveCount(0);
  await expect.poll(starts).toEqual(['2027-03-03T11:00:00', '2027-03-10T12:00:00', '2027-03-17T11:30:00']);
});

async function editElsewhere(context: BrowserContext, origin: string, event: EventDocument, fields: object) {
  const response = await context.request.patch(origin + '/api/v1/calendar/events/' + event.id, {
    data: fields, headers: { Origin: origin, 'If-Match': event.etag },
    params: event.recurring ? { scope: 'series' } : undefined,
  });
  await expect(response).toBeOK();
}

test('refuses a drag against an event that changed elsewhere', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' });
  const sync = await createEvent(context, origin, calendar.id, 'Sync', '20270310T100000', '20270310T110000');
  // Hold back live updates so the grid keeps showing the old version.
  await page.route((url) => url.pathname === '/api/v1/events', (route) => route.abort());
  await openWeek(page, '2027-03-10');
  const wednesday = column(page, /Wednesday, March 10, 2027/);
  const minute = await minutePixels(wednesday);
  const writes: string[] = [];
  page.on('request', (request) => { if (request.method() === 'PATCH') writes.push(request.url()); });

  async function dragSync(minutes: number) {
    const event = wednesday.getByRole('button', { name: 'Sync' });
    // Centre it, so the drag target below it is inside the grid too.
    await event.evaluate((element) => element.scrollIntoView({ block: 'center' }));
    const box = (await event.boundingBox())!;
    const grab = { x: box.x + box.width / 2, y: box.y + 10 };
    await dragBy(page, grab, { x: grab.x, y: grab.y + minutes * minute });
  }

  // Another session moves the event after the page loaded it.
  await editElsewhere(context, origin, sync, { start: '2027-03-10T13:00:00', end: '2027-03-10T14:00:00' });
  await dragSync(60);
  await expect(page.getByRole('alert')).toContainText('This event changed');
  expect(writes).toEqual([]);
  // The grid reloads the event at its new time.
  await expect(wednesday.getByRole('button', { name: 'Sync' })).toHaveAccessibleDescription(/1:00/);

  // A change that lands between the page's read and its write gets a 412.
  const latest = await readEvent(context, origin, sync.id);
  await page.route('**/api/v1/calendar/events/*', async (route) => {
    if (route.request().method() === 'PATCH') {
      await editElsewhere(context, origin, latest, { summary: 'Sync (moved room)' });
    }
    await route.continue();
  });
  await dragSync(60);
  await expect(page.getByRole('alert')).toBeVisible();
  await expect(wednesday.getByRole('button', { name: 'Sync (moved room)' })).toBeVisible();
  const final = await readEvent(context, origin, sync.id);
  expect([final.summary, final.start]).toEqual(['Sync (moved room)', '2027-03-10T13:00:00']);
});

test('keeps read-only Calendar events out of drag and edit actions', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const personal = await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' });
  const holidays = await post<{ id: string }>(context, origin, '/calendars', { name: 'Holidays' });
  const party = await createEvent(context, origin, holidays.id, 'Holiday party', '20270310T100000', '20270310T110000');
  await createEvent(context, origin, personal.id, 'Lunch', '20270310T120000', '20270310T130000');
  // Fixture: subscriptions are not built yet, so the Calendar list marks one
  // Calendar read-only the way a feed will.
  const readOnly = new Set([holidays.id]);
  let everyCalendarReadOnly = false;
  await page.route((url) => url.pathname === '/api/v1/calendars', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const response = await route.fetch();
    const page = await response.json() as { items: components['schemas']['CalendarResource'][] };
    for (const item of page.items) item.read_only = everyCalendarReadOnly || readOnly.has(item.id);
    await route.fulfill({ response, json: page });
  });
  const writes: string[] = [];
  page.on('request', (request) => { if (['PATCH', 'POST', 'DELETE'].includes(request.method())) writes.push(request.url()); });
  await openWeek(page, '2027-03-10');
  const wednesday = column(page, /Wednesday, March 10, 2027/);
  const minute = await minutePixels(wednesday);
  const event = wednesday.getByRole('button', { name: 'Holiday party' });
  await event.scrollIntoViewIfNeeded();
  await expect(event).not.toHaveAttribute('data-draggable');
  await expect(event).toHaveAccessibleDescription(/Read only/);
  await expect(wednesday.getByRole('button', { name: 'Lunch' })).toHaveAttribute('data-draggable', 'true');

  // Dragging the event or its bottom edge changes nothing.
  const box = (await event.boundingBox())!;
  const x = box.x + box.width / 2;
  await dragBy(page, { x, y: box.y + 10 }, { x, y: box.y + 10 + 120 * minute });
  await dragBy(page, { x, y: box.y + box.height - 3 }, { x, y: box.y + box.height - 3 + 60 * minute });
  await expect(page.getByRole('dialog', { name: 'Edit recurring event' })).toHaveCount(0);
  expect(writes).toEqual([]);
  expect((await readEvent(context, origin, party.id)).start).toBe('2027-03-10T10:00:00');

  // Details stay readable but offer no edit, duplicate or delete.
  await event.click();
  const details = page.getByRole('dialog', { name: 'Holiday party' });
  await expect(details).toBeVisible();
  await expect(details.getByRole('button', { name: 'Edit event' })).toHaveCount(0);
  await expect(details.getByRole('button', { name: 'Move to Trash' })).toHaveCount(0);
  await details.getByRole('button', { name: 'More event actions' }).click();
  await expect(page.getByRole('menuitem', { name: 'Copy to Calendar' })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: /^Move to/ })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await details.getByRole('button', { name: 'Close', exact: true }).click();

  // The keyboard shortcut still creates events, only in writable Calendars.
  await page.keyboard.press('n');
  const quick = page.getByRole('dialog', { name: 'New event' });
  await expect(quick).toBeVisible();
  await expect(quick.getByRole('combobox', { name: 'Calendar' }).locator('option')).toHaveText(['Calendar', 'Personal']);
  await quick.getByRole('button', { name: 'Cancel' }).click();
  await expect(quick).toHaveCount(0);

  // With every Calendar read-only, empty slots no longer start an event.
  // The Workspace's starting Calendar counts too.
  everyCalendarReadOnly = true;
  await page.reload();
  await expect(page.getByRole('button', { name: 'New event', exact: true })).toBeDisabled();
  const lunch = wednesday.getByRole('button', { name: 'Lunch' });
  await expect(lunch).not.toHaveAttribute('data-draggable');
  const day = (await wednesday.boundingBox())!;
  await dragBy(page, { x: day.x + day.width / 2, y: day.y + 15 * 60 * minute }, { x: day.x + day.width / 2, y: day.y + 16 * 60 * minute });
  await page.mouse.click(day.x + day.width / 2, day.y + 17 * 60 * minute);
  await page.keyboard.press('n');
  await expect(page.locator(openOverlays)).toHaveCount(0);
  expect(writes).toEqual([]);
});

test('guards recurring drags that the series cannot take', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' });
  const series = await createEvent(context, origin, calendar.id, 'Class', '20270303T100000', '20270303T110000',
    ['RRULE:FREQ=WEEKLY;BYDAY=WE;COUNT=3']);
  await page.route((url) => url.pathname === '/api/v1/events', (route) => route.abort());
  await openWeek(page, '2027-03-10');
  const wednesday = column(page, /Wednesday, March 10, 2027/);
  const thursday = column(page, /Thursday, March 11, 2027/);
  const minute = await minutePixels(wednesday);
  const scope = page.getByRole('dialog', { name: 'Edit recurring event' });
  const event = wednesday.getByRole('button', { name: 'Class' });
  await event.scrollIntoViewIfNeeded();

  // A Wednesday-only rule cannot move as a whole to Thursday from the grid.
  let box = (await event.boundingBox())!;
  const target = (await thursday.boundingBox())!;
  await dragBy(page, { x: box.x + box.width / 2, y: box.y + 10 }, { x: target.x + target.width / 2, y: box.y + 10 });
  await expect(scope.getByRole('radio', { name: 'Entire series' })).toBeDisabled();
  await expect(scope.getByText('To change the entire series, use the event editor.')).toBeVisible();
  await scope.getByRole('button', { name: 'Cancel' }).click();

  // Same-day moves can still change the whole series, unless it changed elsewhere.
  await editElsewhere(context, origin, series, { summary: 'Class', location: 'Room 4' });
  box = (await event.boundingBox())!;
  await dragBy(page, { x: box.x + box.width / 2, y: box.y + 10 }, { x: box.x + box.width / 2, y: box.y + 10 + 60 * minute });
  await expect(scope.getByText('This series changed. Close this dialog and try again.')).toBeVisible();
  await expect(scope.getByRole('button', { name: 'Save changes' })).toBeDisabled();
  await scope.getByRole('button', { name: 'Cancel' }).click();
  const starts = (await occurrences(context, origin, '2027-03-01', '2027-03-22')).map(({ start }) => start);
  expect(starts).toEqual(['2027-03-03T10:00:00', '2027-03-10T10:00:00', '2027-03-17T10:00:00']);
});

test('preserves Month .calendar-month-day drag targets even when a continuous multi-day bar spans the target day', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' });
  await post(context, origin, '/calendar/events', {
    calendar_id: calendar.id,
    summary: 'Company offsite',
    start: '2027-03-16',
    end: '2027-03-19',
  });
  const task = await post<{ id: string; ref: string }>(context, origin, '/tasks', {
    title: 'Pack badge',
    due_date: '2027-03-15',
    due_time: '09:00',
  });

  await page.setViewportSize({ width: 1280, height: 850 });
  await page.clock.setFixedTime(new Date('2027-03-15T08:00:00'));
  await page.goto('/calendar?view=month&date=2027-03-15');

  const sourceCell = page.locator('.calendar-month-day[data-calendar-day="2027-03-15"]');
  const targetCell = page.locator('.calendar-month-day[data-calendar-day="2027-03-17"]');
  const spanBar = page.locator('.calendar-month-spans').getByRole('button', { name: 'Company offsite' });
  const taskChip = sourceCell.getByTestId(`calendar-task-${task.ref}`);

  await expect(spanBar).toBeVisible();
  await expect(taskChip).toBeVisible();

  // Drop directly onto the multi-day spanning bar vertically over Wednesday Mar 17:
  // drag resolution must look through the spanning overlay to .calendar-month-day[data-calendar-day="2027-03-17"].
  const [chipBox, targetBox, spanBox] = await Promise.all([
    taskChip.boundingBox(),
    targetCell.boundingBox(),
    spanBar.boundingBox(),
  ]);
  expect(chipBox).not.toBeNull();
  expect(targetBox).not.toBeNull();
  expect(spanBox).not.toBeNull();

  await dragBy(
    page,
    { x: chipBox!.x + chipBox!.width * 0.65, y: chipBox!.y + chipBox!.height / 2 },
    { x: targetBox!.x + targetBox!.width / 2, y: spanBox!.y + spanBox!.height / 2 },
  );

  await expect(targetCell.getByTestId(`calendar-task-${task.ref}`)).toBeVisible();
  await expect.poll(async () => {
    const res = await context.request.get(`${origin}/api/v1/tasks/${task.id}`);
    await expect(res).toBeOK();
    const body = (await res.json()) as { due_date: string; due_time?: string };
    return `${body.due_date}|${body.due_time ?? ''}`;
  }).toBe('2027-03-17|09:00');
});
