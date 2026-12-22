import { admin, expect, pickDate, pickTime, post, setPreferences, test } from './instance';

test.use({ preSeedAdmin: true });

function wallMinuteParts(instant: Date, timeZone: string): { day: string; hour: number; minute: number } {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
  const parts = Object.fromEntries(formatter.formatToParts(instant).map(({ type, value }) => [type, value]));
  return {
    day: `${parts.year!.padStart(4, '0')}-${parts.month}-${parts.day}`,
    hour: Number(parts.hour),
    minute: Number(parts.minute),
  };
}

function assertNextWholeHourSeed(
  startDate: string,
  startTime: string,
  endDate: string,
  endTime: string,
  before: Date,
  after: Date,
  timeZone: string,
) {
  expect(startTime).toMatch(/^\d{2}:00$/);
  expect(endTime).toMatch(/^\d{2}:00$/);
  const startMs = Date.parse(`${startDate}T${startTime}:00Z`);
  const endMs = Date.parse(`${endDate}T${endTime}:00Z`);
  // 1-hour wall duration (or 2h on a spring-forward transition hour, 0h on fall-back).
  expect(endMs - startMs).toBeGreaterThanOrEqual(0);
  expect(endMs - startMs).toBeLessThanOrEqual(2 * 3_600_000);
  if (startDate === endDate) {
    expect(Number(endTime.slice(0, 2)) - Number(startTime.slice(0, 2))).toBe(1);
  } else {
    expect(startTime).toBe('23:00');
    expect(endTime).toBe('00:00');
  }
  const allowedStarts = [before, after].map((at) => {
    const p = wallMinuteParts(at, timeZone);
    const nextHour = (p.hour + 1) % 24;
    return `${String(nextHour).padStart(2, '0')}:00`;
  });
  expect(allowedStarts).toContain(startTime);
}

test('QuickCreate preserves late-night duration, rejects 24:00 Start, labels midnight (+1 day), clamps popover, validates ordering, and keeps 24rem event popover width', async ({
  page,
  context,
  origin,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await post(context, origin, '/calendars', { name: 'Personal' });
  await setPreferences(context, origin, { calendar_timezone: 'UTC', calendar_time_format: '12h' });

  await page.setViewportSize({ width: 1280, height: 760 });
  await page.goto('/calendar?view=day&date=2027-03-16');

  // Open QuickCreate on the 10:00 PM slot via right-click -> New event.
  const timed = page.getByRole('region', { name: 'Timed events' });
  const column = timed.getByRole('group', { name: /March 16, 2027|16 March 2027/ });
  await expect(column).toHaveAttribute('data-can-create', 'true');
  const colBox = (await column.boundingBox())!;
  await column.click({
    button: 'right',
    position: { x: Math.round(colBox.width / 2), y: Math.round(colBox.height * (22 / 24) + 4) },
  });
  await page.getByRole('menuitem', { name: 'New event', exact: true }).click();

  const quick = page.getByTestId('calendar-quick-create');
  await expect(quick).toBeVisible();
  const startInput = quick.getByTestId('calendar-quick-start');
  const endInput = quick.getByTestId('calendar-quick-end');
  await expect(startInput).toHaveAttribute('data-value', '22:00');
  await expect(endInput).toHaveAttribute('data-value', '23:00');

  // 1) Move Start 10:00 PM -> 11:30 PM -> 11:45 PM -> 8:00 PM:
  // midnight End is labeled `12:00 AM (+1 day)`, actions stay inside viewport, and 1 hr restores at 8:00 PM.
  await pickTime(startInput, '23:30');
  await expect(endInput).toHaveAttribute('data-value', '24:00');
  await expect(endInput).toHaveValue('12:00 AM (+1 day)');
  await expect(page.locator('.calendar-draft')).toContainText('12:00 AM (+1 day)');

  for (const label of ['More options', 'Save'] as const) {
    const btnBox = (await quick.getByRole('button', { name: label, exact: true }).boundingBox())!;
    expect(btnBox.y).toBeGreaterThanOrEqual(0);
    expect(btnBox.y + btnBox.height).toBeLessThanOrEqual(760);
  }

  await pickTime(startInput, '23:45');
  await expect(endInput).toHaveAttribute('data-value', '24:00');
  await expect(endInput).toHaveValue('12:00 AM (+1 day)');
  for (const label of ['More options', 'Save'] as const) {
    const btnBox = (await quick.getByRole('button', { name: label, exact: true }).boundingBox())!;
    expect(btnBox.y).toBeGreaterThanOrEqual(0);
    expect(btnBox.y + btnBox.height).toBeLessThanOrEqual(760);
  }

  await pickTime(startInput, '20:00');
  await expect(startInput).toHaveAttribute('data-value', '20:00');
  await expect(endInput).toHaveAttribute('data-value', '21:00');
  await expect(endInput).toHaveValue('9:00 PM');

  // 2) Reject 24:00 as Start time with a visible validation error (never silently clamping to 11:45 PM).
  await startInput.click();
  await startInput.fill('24:00');
  await startInput.press('Enter');
  await expect(startInput).toHaveAttribute('aria-invalid', 'true');
  const startError = quick.getByTestId('calendar-quick-start-error');
  await expect(startError).toBeVisible();
  await expect(startError).toContainText('24:00 is not allowed');
  await expect(startInput).toHaveAttribute('data-value', '20:00');
  // Escape reverts the invalid edit without closing QuickCreate.
  await page.keyboard.press('Escape');
  await expect(quick).toBeVisible();
  await expect(startInput).not.toHaveAttribute('aria-invalid', 'true');
  await expect(startInput).toHaveValue('8:00 PM');

  // 3) Client-side Start/End ordering validation blocks submit (no POST), sets aria-invalid, focuses End, and styles alert in --status-err.
  let postCount = 0;
  page.on('request', (req) => {
    if (req.method() === 'POST' && req.url().includes('/api/v1/calendar/events')) postCount += 1;
  });
  await quick.getByLabel('Event title').fill('Late sync');
  await endInput.click();
  await endInput.fill('7:00 PM');
  await endInput.press('Enter');
  await expect(endInput).toHaveAttribute('data-value', '19:00');

  await quick.getByRole('button', { name: 'Save', exact: true }).click();
  const timingAlert = quick.getByTestId('calendar-quick-timing-error');
  await expect(timingAlert).toBeVisible();
  await expect(timingAlert).toHaveAttribute('role', 'alert');
  await expect(endInput).toHaveAttribute('aria-invalid', 'true');
  await expect(endInput).toBeFocused();
  expect(postCount).toBe(0);

  // Clicking outside QuickCreate (in the Calendar toolbar) while End <= Start keeps the popover open instead of auto-saving invalid times.
  await page.locator('#calendar-view-heading').click();
  await expect(quick).toBeVisible();
  await expect(timingAlert).toBeVisible();
  expect(postCount).toBe(0);

  const alertColorMatchesToken = await timingAlert.evaluate((el) => {
    const probe = document.createElement('span');
    probe.style.color = 'var(--status-err)';
    el.parentElement?.appendChild(probe);
    const expected = getComputedStyle(probe).color;
    probe.remove();
    return getComputedStyle(el).color === expected;
  });
  expect(alertColorMatchesToken).toBe(true);

  // Fix End to 9:00 PM, save, and verify `.calendar-event-popover` keeps its full 24rem (384px) width.
  await pickTime(endInput, '21:00');
  await expect(timingAlert).toHaveCount(0);
  await quick.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(quick).toHaveCount(0);

  const savedCard = timed.getByRole('button', { name: 'Late sync' });
  await expect(savedCard).toBeVisible();
  await savedCard.click();
  const eventPopover = page.getByTestId('calendar-event-popover');
  await expect(eventPopover).toBeVisible();
  const popoverBox = (await eventPopover.boundingBox())!;
  expect(popoverBox.width).toBeGreaterThanOrEqual(380);
  await page.keyboard.press('Escape');
  await expect(eventPopover).toHaveCount(0);

  // 4) Switch to 24h mode and verify midnight End labels as `00:00 (+1 day)`.
  await setPreferences(context, origin, { calendar_timezone: 'UTC', calendar_time_format: '24h' });
  await page.goto('/calendar?view=day&date=2027-03-16');
  const timed24 = page.getByRole('region', { name: 'Timed events' });
  const column24 = timed24.getByRole('group', { name: /March 16, 2027|16 March 2027/ });
  await expect(column24).toHaveAttribute('data-can-create', 'true');
  await expect(timed24.getByText('00:00', { exact: true })).toBeVisible();
  const box24 = (await column24.boundingBox())!;
  await column24.click({
    button: 'right',
    position: { x: Math.round(box24.width / 2), y: Math.round(box24.height * (23.5 / 24) + 2) },
  });
  await page.getByRole('menuitem', { name: 'New event', exact: true }).click();
  const quick24 = page.getByTestId('calendar-quick-create');
  await expect(quick24.getByTestId('calendar-quick-end')).toHaveValue('00:00 (+1 day)');
  await expect(page.locator('.calendar-draft')).toContainText('00:00 (+1 day)');
});

test('EventDialog uses inclusive all-day End dates, preserves toggleAllDay clock times safely, and validates ordering client-side', async ({
  page,
  context,
  origin,
}) => {
  await post(context, origin, '/auth/setup', admin);
  const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' });
  await setPreferences(context, origin, { calendar_timezone: 'UTC', calendar_time_format: '24h' });

  // Single-day all-day event stored in API with exclusive end 2027-03-17.
  const allDayEvent = await post<{ id: string }>(context, origin, '/calendar/events', {
    calendar_id: calendar.id,
    summary: 'Board day',
    start: '2027-03-16',
    end: '2027-03-17',
  });
  // Timed event 14:00 - 15:30 for toggleAllDay round-trip memory & validation.
  const timedEvent = await post<{ id: string }>(context, origin, '/calendar/events', {
    calendar_id: calendar.id,
    summary: 'Afternoon workshop',
    start: '2027-03-16T14:00:00',
    end: '2027-03-16T15:30:00',
    timezone: 'UTC',
  });

  // 1) Open single-day all-day event: End displays inclusively as Mar 16 (not Mar 17) with no exclusive-end footnote.
  await page.goto(`/calendar?view=day&date=2027-03-16&event=${encodeURIComponent(allDayEvent.id)}`);
  const popover = page.getByTestId('calendar-event-popover');
  await expect(popover).toBeVisible();
  await popover.getByRole('button', { name: 'Edit event', exact: true }).click();
  await popover.getByRole('button', { name: 'More options', exact: true }).click();

  const editDialog = page.getByRole('dialog', { name: 'Edit event' });
  await expect(editDialog).toBeVisible();
  const startDate = editDialog.getByTestId('calendar-event-start-date');
  const endDate = editDialog.getByTestId('calendar-event-end-date');
  await expect(startDate).toHaveAttribute('data-value', '2027-03-16');
  await expect(endDate).toHaveAttribute('data-value', '2027-03-16');
  await expect(editDialog.getByText('The end date is the first day after the event.')).toHaveCount(0);

  // Track PATCH requests to verify client-side validation blocks invalid submit before any network call.
  let patchCount = 0;
  page.on('request', (req) => {
    if (req.method() === 'PATCH' && req.url().includes('/api/v1/calendar/events/')) patchCount += 1;
  });

  // Setting inclusive End before Start (Mar 15 < Mar 16) blocks submit client-side.
  await pickDate(endDate, '2027-03-15');
  await editDialog.getByRole('button', { name: 'Save event', exact: true }).click();
  const allDayAlert = editDialog.getByTestId('calendar-event-timing-error');
  await expect(allDayAlert).toBeVisible();
  await expect(allDayAlert).toHaveAttribute('role', 'alert');
  await expect(endDate).toHaveAttribute('aria-invalid', 'true');
  await expect(endDate).toBeFocused();
  expect(patchCount).toBe(0);

  // Unchecking All day while End < Start never produces End < Start.
  await editDialog.getByLabel('All day').uncheck();
  await expect(editDialog.getByTestId('calendar-event-start-date')).toHaveAttribute('data-value', '2027-03-16');
  await expect(editDialog.getByTestId('calendar-event-end-date')).toHaveAttribute('data-value', '2027-03-16');
  await expect(editDialog.getByTestId('calendar-event-start-time')).toHaveAttribute('data-value', '09:00');
  await expect(editDialog.getByTestId('calendar-event-end-time')).toHaveAttribute('data-value', '10:00');

  // Re-check All day, set two-day inclusive range Mar 16 - Mar 17, save, and verify API stores exclusive end Mar 18.
  await editDialog.getByLabel('All day').check();
  await pickDate(editDialog.getByTestId('calendar-event-end-date'), '2027-03-17');
  await editDialog.getByRole('button', { name: 'Save event', exact: true }).click();
  await expect(editDialog).toHaveCount(0);

  const savedRes = await context.request.get(`${origin}/api/v1/calendar/events/${allDayEvent.id}`);
  await expect(savedRes).toBeOK();
  const savedJson = (await savedRes.json()) as { wall_start: string; wall_end: string };
  expect(savedJson.wall_start).toBe('2027-03-16');
  expect(savedJson.wall_end).toBe('2027-03-18');

  // Reloading that two-day event displays inclusive End date Mar 17.
  await page.goto(`/calendar?view=day&date=2027-03-16&event=${encodeURIComponent(allDayEvent.id)}`);
  await expect(popover).toBeVisible();
  await popover.getByRole('button', { name: 'Edit event', exact: true }).click();
  await expect(editDialog).toBeVisible();
  await expect(editDialog.getByTestId('calendar-event-start-date')).toHaveAttribute('data-value', '2027-03-16');
  await expect(editDialog.getByTestId('calendar-event-end-date')).toHaveAttribute('data-value', '2027-03-17');
  await editDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(editDialog).toHaveCount(0);

  // 2) toggleAllDay preserves prior timed Start/End clock times (14:00 - 15:30) and timed End <= Start blocks submit client-side.
  await page.goto(`/calendar?view=day&date=2027-03-16&event=${encodeURIComponent(timedEvent.id)}`);
  await expect(popover).toBeVisible();
  await popover.getByRole('button', { name: 'Edit event', exact: true }).click();
  await popover.getByRole('button', { name: 'More options', exact: true }).click();
  await expect(editDialog).toBeVisible();

  await expect(editDialog.getByTestId('calendar-event-start-time')).toHaveAttribute('data-value', '14:00');
  await expect(editDialog.getByTestId('calendar-event-end-time')).toHaveAttribute('data-value', '15:30');
  await editDialog.getByLabel('All day').check();
  await expect(editDialog.getByTestId('calendar-event-end-date')).toHaveAttribute('data-value', '2027-03-16');
  await editDialog.getByLabel('All day').uncheck();
  await expect(editDialog.getByTestId('calendar-event-start-time')).toHaveAttribute('data-value', '14:00');
  await expect(editDialog.getByTestId('calendar-event-end-time')).toHaveAttribute('data-value', '15:30');

  const patchBeforeInvalid = patchCount;
  const endTime = editDialog.getByTestId('calendar-event-end-time');
  await endTime.click();
  await endTime.fill('13:00');
  await endTime.press('Enter');
  await expect(endTime).toHaveAttribute('data-value', '13:00');
  await editDialog.getByRole('button', { name: 'Save event', exact: true }).click();
  const timedAlert = editDialog.getByTestId('calendar-event-timing-error');
  await expect(timedAlert).toBeVisible();
  await expect(timedAlert).toHaveAttribute('role', 'alert');
  await expect(endTime).toHaveAttribute('aria-invalid', 'true');
  await expect(endTime).toBeFocused();
  expect(patchCount).toBe(patchBeforeInvalid);

  const timedAlertUsesStatusErr = await timedAlert.evaluate((el) => {
    const probe = document.createElement('span');
    probe.style.color = 'var(--status-err)';
    el.parentElement?.appendChild(probe);
    const expected = getComputedStyle(probe).color;
    probe.remove();
    return getComputedStyle(el).color === expected;
  });
  expect(timedAlertUsesStatusErr).toBe(true);

  // Invalid Start time (24:00) also blocks submit, marks Start invalid, and focuses Start time.
  const startTime = editDialog.getByTestId('calendar-event-start-time');
  await pickTime(endTime, '16:00');
  await startTime.click();
  await startTime.fill('24:00');
  await startTime.press('Enter');
  await expect(startTime).toHaveAttribute('aria-invalid', 'true');
  await editDialog.getByRole('button', { name: 'Save event', exact: true }).click();
  await expect(editDialog).toBeVisible();
  await expect(startTime).toBeFocused();
  expect(patchCount).toBe(patchBeforeInvalid);
});

test('desktop + New event and c seed nextWholeHourRange, and EventDialog TimeZoneField opens top-layer options immediately on desktop and phone without changing Settings defaults', async ({
  page,
  context,
  origin,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await post(context, origin, '/calendars', { name: 'Personal' });
  await setPreferences(context, origin, { calendar_timezone: 'America/Los_Angeles', calendar_time_format: '24h' });

  await page.setViewportSize({ width: 1280, height: 820 });
  await page.goto('/calendar');
  // Wait for CalendarPage to finish mounting (past workspace-pending), calendars to load,
  // and user preferences (America/Los_Angeles + 24h) to settle before clicking header `+ New event`.
  const timed = page.getByRole('region', { name: 'Timed events' });
  await expect(timed.locator('[data-can-create="true"]').first()).toBeVisible();
  await expect(timed.getByText('00:00', { exact: true })).toBeVisible();
  const newEventButton = page.getByRole('button', { name: 'New event', exact: true });
  await expect(newEventButton).toBeEnabled();

  // 1) Desktop `+ New event` seeds both Start and End with nextWholeHourRange.
  const beforeBtn = new Date();
  await newEventButton.click();
  const quickDialog = page.getByRole('dialog', { name: 'New event' });
  await expect(quickDialog).toBeVisible();
  const afterBtn = new Date();
  assertNextWholeHourSeed(
    (await quickDialog.getByTestId('calendar-event-start-date').getAttribute('data-value'))!,
    (await quickDialog.getByTestId('calendar-event-start-time').getAttribute('data-value'))!,
    (await quickDialog.getByTestId('calendar-event-end-date').getAttribute('data-value'))!,
    (await quickDialog.getByTestId('calendar-event-end-time').getAttribute('data-value'))!,
    beforeBtn,
    afterBtn,
    'America/Los_Angeles',
  );
  await quickDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(quickDialog).toHaveCount(0);

  // 2) Desktop `c` shortcut also seeds both Start and End with nextWholeHourRange.
  const beforeKey = new Date();
  await page.keyboard.press('c');
  await expect(quickDialog).toBeVisible();
  const afterKey = new Date();
  assertNextWholeHourSeed(
    (await quickDialog.getByTestId('calendar-event-start-date').getAttribute('data-value'))!,
    (await quickDialog.getByTestId('calendar-event-start-time').getAttribute('data-value'))!,
    (await quickDialog.getByTestId('calendar-event-end-date').getAttribute('data-value'))!,
    (await quickDialog.getByTestId('calendar-event-end-time').getAttribute('data-value'))!,
    beforeKey,
    afterKey,
    'America/Los_Angeles',
  );

  // 3) EventDialog TimeZoneField shows immediate top-layer options on click without typing first.
  await quickDialog.getByRole('button', { name: 'More options', exact: true }).click();
  const fullDialog = page.getByRole('dialog', { name: 'Event options' });
  await expect(fullDialog).toBeVisible();
  const locationBoxBefore = (await fullDialog.getByLabel('Location').boundingBox())!;
  const tzInput = fullDialog.getByRole('combobox', { name: 'Event time zone' });
  await tzInput.click();

  const tzPopover = fullDialog.locator('.calendar-zone-popover:popover-open');
  await expect(tzPopover).toBeVisible();
  await expect(tzPopover.getByRole('option', { name: /Pacific Time — Los Angeles/ })).toBeVisible();
  await expect(tzPopover.getByRole('option', { name: /Japan Standard Time — Tokyo/ })).toBeVisible();
  // Layout below stays stable (top-layer overlay does not push Location down) and stays within viewport.
  expect((await fullDialog.getByLabel('Location').boundingBox())!.y).toBe(locationBoxBefore.y);
  const desktopPopBox = (await tzPopover.boundingBox())!;
  expect(desktopPopBox.y).toBeGreaterThanOrEqual(0);
  expect(desktopPopBox.y + desktopPopBox.height).toBeLessThanOrEqual(820);

  // Picking directly from the immediate list selects the zone and closes the popover.
  await tzPopover.getByRole('option', { name: /Japan Standard Time — Tokyo/ }).click();
  await expect(tzInput).toHaveValue('Japan Standard Time — Tokyo');
  await expect(tzPopover).toHaveCount(0);

  // Re-opening and pressing Enter on the already-selected zone closes the popover cleanly.
  await tzInput.click();
  await expect(tzPopover).toBeVisible();
  await tzInput.press('Enter');
  await expect(tzPopover).toHaveCount(0);
  await expect(fullDialog).toBeVisible();

  // Re-opening and pressing Escape closes only the zone popover, keeping EventDialog open.
  await tzInput.click();
  await expect(tzPopover).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(tzPopover).toHaveCount(0);
  await expect(fullDialog).toBeVisible();

  // Re-opening and clicking outside the field closes the popover cleanly.
  await tzInput.click();
  await expect(tzPopover).toBeVisible();
  await fullDialog.getByLabel('Location').click();
  await expect(tzPopover).toHaveCount(0);

  // 4) Phone viewport (390x844): TimeZoneField opens in top layer inside viewport without clipping.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(fullDialog.getByRole('button', { name: 'Back' })).toBeVisible();
  await tzInput.scrollIntoViewIfNeeded();
  await tzInput.click();
  await expect(tzPopover).toBeVisible();
  const phonePopBox = (await tzPopover.boundingBox())!;
  expect(phonePopBox.x).toBeGreaterThanOrEqual(0);
  expect(phonePopBox.x + phonePopBox.width).toBeLessThanOrEqual(390);
  expect(phonePopBox.y).toBeGreaterThanOrEqual(0);
  expect(phonePopBox.y + phonePopBox.height).toBeLessThanOrEqual(844);
  await page.keyboard.press('Escape');
  await fullDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(fullDialog).toHaveCount(0);

  // 5) Viewing a future date (today not in view) anchors `+ New event` to the viewed date with next-whole-hour + 1 hr.
  await page.setViewportSize({ width: 1280, height: 820 });
  await page.goto('/calendar?view=day&date=2027-04-05');
  const viewedTimed = page.getByRole('region', { name: 'Timed events' });
  await expect(viewedTimed.locator('[data-calendar-day="2027-04-05"]')).toHaveAttribute('data-can-create', 'true');
  await expect(viewedTimed.getByText('00:00', { exact: true })).toBeVisible();
  await expect(newEventButton).toBeEnabled();
  const beforeViewed = new Date();
  await newEventButton.click();
  await expect(quickDialog).toBeVisible();
  const afterViewed = new Date();
  const viewedStartDate = (await quickDialog.getByTestId('calendar-event-start-date').getAttribute('data-value'))!;
  expect(viewedStartDate).toBe('2027-04-05');
  assertNextWholeHourSeed(
    viewedStartDate,
    (await quickDialog.getByTestId('calendar-event-start-time').getAttribute('data-value'))!,
    (await quickDialog.getByTestId('calendar-event-end-date').getAttribute('data-value'))!,
    (await quickDialog.getByTestId('calendar-event-end-time').getAttribute('data-value'))!,
    beforeViewed,
    afterViewed,
    'America/Los_Angeles',
  );
  await quickDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(quickDialog).toHaveCount(0);

  // 6) Settings TimeZoneField keeps its default behavior (no popoverList / no immediate list on click).
  await page.setViewportSize({ width: 1280, height: 820 });
  await page.goto('/settings/date-time');
  const settingsTz = page.getByTestId('date-time-zone-input');
  await expect(settingsTz).toBeVisible();
  await settingsTz.click();
  await expect(page.locator('.calendar-zone-popover:popover-open')).toHaveCount(0);
  await expect(page.locator('.date-time-zone .calendar-zone-suggestions [role="option"]')).toHaveCount(0);
});
