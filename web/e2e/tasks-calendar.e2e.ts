import type { BrowserContext, Locator, Page } from '@playwright/test';
import { admin, expect, post, test } from './instance';
import type { components } from '../src/api/schema';

test.use({ preSeedAdmin: true });

type TaskResource = components['schemas']['TaskResource'];
type ColumnResource = components['schemas']['ColumnResource'];

test.use({ timezoneId: 'America/New_York' });

function zoneDateISO(offsetDays = 0): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
  const [y, m, d] = parts.split('-').map(Number) as [number, number, number];
  const utc = new Date(Date.UTC(y, m - 1, d + offsetDays));
  return utc.toISOString().slice(0, 10);
}

function dayOfWeekUTC(isoDate: string): number {
  const [y, m, d] = isoDate.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/**
 * Picks a week start and adjacent days inside the same visible week as `today`
 * so Week-view assertions work on every weekday including Sunday and Saturday.
 */
function weekAnchors() {
  const today = zoneDateISO(0);
  const yesterday = zoneDateISO(-1);
  const tomorrow = zoneDateISO(1);
  const dow = dayOfWeekUTC(today);
  // On Sunday, Monday-start keeps Sat (yesterday) and Sun (today) in one week.
  // On Mon–Sat, Sunday-start keeps yesterday and today in one week.
  const weekStart: 'sunday' | 'monday' = dow === 0 ? 'monday' : 'sunday';
  // Pick two distinct days inside the same visible week for drag-to-snooze.
  const sameWeekOtherDay = dow === 0 || dow === 6 ? yesterday : tomorrow;
  return { today, yesterday, tomorrow, weekStart, sameWeekOtherDay };
}

async function setCalendarPrefs(
  context: BrowserContext,
  origin: string,
  patch: Record<string, unknown>,
) {
  const prefs = await context.request.get(origin + '/api/v1/me/preferences');
  await expect(prefs).toBeOK();
  await expect(
    await context.request.patch(origin + '/api/v1/me/preferences', {
      headers: { Origin: origin, 'If-Match': prefs.headers().etag! },
      data: patch,
    }),
  ).toBeOK();
}

async function readTask(context: BrowserContext, origin: string, id: string): Promise<TaskResource> {
  const resp = await context.request.get(origin + '/api/v1/tasks/' + id);
  await expect(resp).toBeOK();
  return (await resp.json()) as TaskResource;
}

async function minutePixels(dayCol: Locator): Promise<number> {
  const box = await dayCol.boundingBox();
  expect(box).not.toBeNull();
  return box!.height / 1440;
}

async function dragBy(page: Page, from: { x: number; y: number }, to: { x: number; y: number }) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move((from.x + to.x) / 2, (from.y + to.y) / 2, { steps: 4 });
  await page.mouse.move(to.x, to.y, { steps: 4 });
  await page.mouse.up();
}

test('shows Tasks calendar across views at chip height, marks overdue in red, updates live, and obeys visibility toggles', async ({
  page,
  context,
  origin,
}) => {
  await page.setViewportSize({ width: 1280, height: 850 });
  await post(context, origin, '/auth/setup', admin);
  const { today, yesterday, weekStart } = weekAnchors();
  await setCalendarPrefs(context, origin, {
    calendar_timezone: 'America/New_York',
    calendar_week_start: weekStart,
  });

  // Create a 1-hour Calendar event at 11:00–12:00 today for chip-height comparison.
  const cal = await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' });
  await post(context, origin, '/calendar/events', {
    calendar_id: cal.id,
    summary: 'Design review',
    start: `${today}T11:00:00`,
    end: `${today}T12:00:00`,
    timezone: 'America/New_York',
  });

  // Seed date-only, timed, overdue, undated parent + dated subtask, and trashed tasks.
  const dateOnly = await post<TaskResource>(context, origin, '/tasks', {
    title: 'Pay rent',
    due_date: today,
  });
  const timed = await post<TaskResource>(context, origin, '/tasks', {
    title: 'Call dentist',
    due_date: today,
    due_time: '10:00',
  });
  const overdue = await post<TaskResource>(context, origin, '/tasks', {
    title: 'Renew passport',
    due_date: yesterday,
  });
  const undatedParent = await post<TaskResource>(context, origin, '/tasks', {
    title: 'Plan trip',
  });
  const datedSubtask = await post<TaskResource>(context, origin, '/tasks', {
    title: 'Book flights',
    parent_id: undatedParent.id,
    due_date: today,
  });
  const trashed = await post<TaskResource>(context, origin, '/tasks', {
    title: 'Old discarded task',
    due_date: today,
  });
  await expect(
    await context.request.delete(origin + '/api/v1/tasks/' + trashed.id, {
      headers: { Origin: origin, 'If-Match': trashed.etag },
    }),
  ).toBeOK();

  const connected = page.waitForResponse(
    (response) => response.url() === origin + '/api/v1/events' && response.ok(),
  );
  await page.goto(`/calendar?view=week&date=${today}`);
  await connected;

  // Week view: date-only task and dated subtask sit in the all-day strip; timed task sits in today's time column.
  const allDayStrip = page.getByRole('region', { name: 'All-day and multi-day events' });
  const dateOnlyChip = allDayStrip.getByTestId(`calendar-task-${dateOnly.ref}`);
  const subtaskChip = allDayStrip.getByTestId(`calendar-task-${datedSubtask.ref}`);
  const overdueChip = allDayStrip.getByTestId(`calendar-task-${overdue.ref}`);
  await expect(dateOnlyChip).toBeVisible();
  await expect(subtaskChip).toBeVisible();
  await expect(overdueChip).toBeVisible();

  const todayCol = page.locator(`.calendar-time-column[data-calendar-day="${today}"]`);
  const timedChip = todayCol.getByTestId(`calendar-task-${timed.ref}`);
  await timedChip.scrollIntoViewIfNeeded();
  await expect(timedChip).toBeVisible();
  await expect(timedChip).toContainText('Call dentist');

  // Undated parent and trashed task must never appear on the Calendar.
  await expect(page.getByTestId(`calendar-task-${undatedParent.ref}`)).toHaveCount(0);
  await expect(page.getByTestId(`calendar-task-${trashed.ref}`)).toHaveCount(0);

  // Chip height parity: timed task matches date-only chip height and stays strictly shorter than the 1-hour meeting.
  const meetingEvent = todayCol.getByRole('button', { name: 'Design review' });
  await expect(meetingEvent).toBeVisible();
  const dateOnlyBox = (await dateOnlyChip.boundingBox())!;
  const timedBox = (await timedChip.boundingBox())!;
  const meetingBox = (await meetingEvent.boundingBox())!;
  expect(Math.abs(dateOnlyBox.height - timedBox.height)).toBeLessThanOrEqual(2);
  expect(timedBox.height).toBeLessThan(meetingBox.height - 15);

  // Overdue task renders on its own due day with destructive red styling (distinct from non-overdue tasks).
  await expect(overdueChip).toHaveAttribute('data-overdue', 'true');
  await expect(dateOnlyChip).not.toHaveAttribute('data-overdue', 'true');
  const overdueColor = await overdueChip.evaluate((el) => getComputedStyle(el).color);
  const normalColor = await dateOnlyChip.evaluate((el) => getComputedStyle(el).color);
  expect(overdueColor).not.toBe(normalColor);

  // Live SSE update: creating a due task via API appears on the Calendar without reload.
  const liveTask = await post<TaskResource>(context, origin, '/tasks', {
    title: 'Send invoice',
    due_date: today,
  });
  await expect(allDayStrip.getByTestId(`calendar-task-${liveTask.ref}`)).toBeVisible();

  // Day view renders today's tasks (and keeps overdue task off today).
  await page.goto(`/calendar?view=day&date=${today}`);
  await expect(page.getByTestId(`calendar-task-${dateOnly.ref}`)).toBeVisible();
  await expect(page.getByTestId(`calendar-task-${timed.ref}`)).toBeVisible();
  await expect(page.getByTestId(`calendar-task-${overdue.ref}`)).toHaveCount(0);

  // Month view renders overdue on yesterday's cell and today's tasks on today's cell.
  await page.goto(`/calendar?view=month&date=${today}`);
  const todayCell = page.locator(`.calendar-month-day[data-calendar-day="${today}"]`);
  const yesterdayCell = page.locator(`.calendar-month-day[data-calendar-day="${yesterday}"]`);
  await expect(todayCell.getByTestId(`calendar-task-${dateOnly.ref}`)).toBeVisible();
  await expect(todayCell.getByTestId(`calendar-task-${timed.ref}`)).toBeVisible();
  await expect(yesterdayCell.getByTestId(`calendar-task-${overdue.ref}`)).toBeVisible();
  await expect(yesterdayCell.getByTestId(`calendar-task-${overdue.ref}`)).toHaveAttribute('data-overdue', 'true');

  // Agenda view shows tasks with Tasks calendar metadata (including subtask parent name).
  await page.goto(`/calendar?view=agenda&date=${yesterday}`);
  await expect(page.getByTestId(`calendar-task-${overdue.ref}`)).toBeVisible();
  await expect(page.getByTestId(`calendar-task-${dateOnly.ref}`)).toBeVisible();
  await expect(page.getByTestId(`calendar-task-${timed.ref}`)).toBeVisible();
  await expect(page.getByTestId(`calendar-task-${datedSubtask.ref}`)).toBeVisible();
  await expect(page.locator('.agenda-events').filter({ hasText: 'Book flights' })).toContainText('Plan trip');

  // Sidebar checkbox hides and restores Tasks on the grid.
  const fromApps = page.getByTestId('calendar-from-apps');
  const tasksCheckbox = fromApps.getByRole('checkbox', { name: 'Show Tasks', exact: true });
  await expect(tasksCheckbox).toBeChecked();
  await tasksCheckbox.click();
  await expect(tasksCheckbox).not.toBeChecked();
  await expect(page.getByTestId(`calendar-task-${dateOnly.ref}`)).toHaveCount(0);
  await tasksCheckbox.click();
  await expect(tasksCheckbox).toBeChecked();
  await expect(page.getByTestId(`calendar-task-${dateOnly.ref}`)).toBeVisible();

  // Turning Tasks off in Settings -> Calendar removes it from both sidebar and grid.
  await page.getByTestId('calendar-settings-link').click();
  await expect(page).toHaveURL(/\/settings\/calendar$/);
  const tasksSwitch = page.getByRole('switch', { name: 'Show Tasks calendar' });
  const savedOff = page.waitForResponse(
    (r) => r.url().endsWith('/api/v1/me/preferences') && r.request().method() === 'PATCH' && r.ok(),
  );
  await tasksSwitch.uncheck();
  await savedOff;

  await page.goto(`/calendar?view=agenda&date=${yesterday}`);
  await expect(page.getByTestId(`calendar-task-${dateOnly.ref}`)).toHaveCount(0);
  await expect(fromApps.getByRole('checkbox', { name: 'Show Tasks', exact: true })).toHaveCount(0);
});

test('checks off tasks in place with Undo, opens Task dialog over Calendar, and drags to snooze with Undo', async ({
  page,
  context,
  origin,
}) => {
  await page.setViewportSize({ width: 1280, height: 850 });
  await post(context, origin, '/auth/setup', admin);
  const { today, weekStart, sameWeekOtherDay } = weekAnchors();
  await setCalendarPrefs(context, origin, {
    calendar_timezone: 'America/New_York',
    calendar_week_start: weekStart,
  });

  // Put the timed task in a non-Inbox column so we can assert drag-to-snooze preserves its Column.
  const colsResp = await context.request.get(origin + '/api/v1/tasks/columns');
  await expect(colsResp).toBeOK();
  const cols = ((await colsResp.json()) as { items: ColumnResource[] }).items;
  const inProgress = cols.find((c) => c.name === 'In Progress') ?? cols[1]!;

  const allDayTask = await post<TaskResource>(context, origin, '/tasks', {
    title: 'Prepare agenda',
    due_date: today,
  });
  const timedTask = await post<TaskResource>(context, origin, '/tasks', {
    title: 'Client check-in',
    due_date: today,
    due_time: '10:00',
    column_id: inProgress.id,
  });

  await page.goto(`/calendar?view=week&date=${today}`);
  const allDayStrip = page.getByRole('region', { name: 'All-day and multi-day events' });
  const allDayChip = allDayStrip.getByTestId(`calendar-task-${allDayTask.ref}`);
  await expect(allDayChip).toBeVisible();

  // 1. In-place check-off crosses out the finished-today task without removing it, and Undo restores it.
  const checkBox = page.getByTestId(`calendar-task-check-${allDayTask.ref}`);
  await checkBox.click();
  await expect(checkBox).toBeChecked();
  await expect(allDayChip).toHaveAttribute('data-done', 'true');
  const titleLine = await allDayChip.locator('.calendar-event-title').evaluate((el) => getComputedStyle(el).textDecorationLine);
  expect(titleLine).toContain('line-through');
  const checkToast = page.getByTestId('toast').filter({ hasText: `Checked off ${allDayTask.ref}` });
  await expect(checkToast).toBeVisible();
  await checkToast.getByRole('button', { name: 'Undo' }).click();
  await expect(checkBox).not.toBeChecked();
  await expect(allDayChip).not.toHaveAttribute('data-done', 'true');

  // 2. Clicking a task chip opens the Task dialog over Calendar; closing returns cleanly to Calendar.
  await allDayChip.getByRole('button', { name: 'Prepare agenda' }).click();
  const dialog = page.getByTestId('task-dialog');
  await expect(dialog).toBeVisible();
  await expect(page).toHaveURL(/\/calendar/);
  const titleInput = dialog.getByTestId('task-dialog-title');
  await expect(titleInput).toHaveValue('Prepare agenda');
  await titleInput.fill('Prepare board agenda');
  await page.keyboard.press('Escape');
  await expect(dialog).not.toBeVisible();
  await expect(page).toHaveURL(/\/calendar/);
  await expect(allDayStrip.getByTestId(`calendar-task-${allDayTask.ref}`)).toContainText('Prepare board agenda');

  // 3. Drag-to-snooze timed task in Week view to another day and +90 minutes (10:00 -> 11:30).
  const sourceCol = page.locator(`.calendar-time-column[data-calendar-day="${today}"]`);
  const targetCol = page.locator(`.calendar-time-column[data-calendar-day="${sameWeekOtherDay}"]`);
  const timedChip = sourceCol.getByTestId(`calendar-task-${timedTask.ref}`);
  const minute = await minutePixels(sourceCol);
  // Scroll 08:30 to the top of the grid so both 10:00 and 11:30 sit comfortably inside the viewport.
  await page.locator('.calendar-time-scroll').evaluate((el, top) => { el.scrollTop = top; }, 8.5 * 60 * minute);
  await expect(timedChip).toBeVisible();
  await expect(timedChip).toHaveAttribute('data-draggable', 'true');

  const chipBox = (await timedChip.boundingBox())!;
  const targetBox = (await targetCol.boundingBox())!;
  const grab = { x: chipBox.x + chipBox.width * 0.65, y: chipBox.y + chipBox.height / 2 };
  await dragBy(page, grab, { x: targetBox.x + targetBox.width / 2, y: grab.y + 90 * minute });

  // Dropping snoozes without opening the Task dialog and shows an Undo toast.
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  await expect(targetCol.getByTestId(`calendar-task-${timedTask.ref}`)).toBeVisible();
  const snoozeToast = page.getByTestId('toast').filter({ hasText: `Snoozed ${timedTask.ref}` });
  await expect(snoozeToast).toBeVisible();

  await expect.poll(async () => {
    const t = await readTask(context, origin, timedTask.id);
    return `${t.due_date}|${t.due_time}|${t.scheduled_due_date}|${t.scheduled_due_time}|${t.column_id}`;
  }).toBe(`${sameWeekOtherDay}|11:30|${today}|10:00|${inProgress.id}`);

  // Clicking Undo restores the original due date and due time.
  await snoozeToast.getByRole('button', { name: 'Undo' }).click();
  await expect.poll(async () => {
    const t = await readTask(context, origin, timedTask.id);
    return `${t.due_date}|${t.due_time}`;
  }).toBe(`${today}|10:00`);
  await expect(sourceCol.getByTestId(`calendar-task-${timedTask.ref}`)).toBeVisible();

  // 4. Drag-to-snooze date-only task across days inside the Week all-day strip.
  const allDayBox = (await allDayChip.boundingBox())!;
  const stripTargetColBox = (await targetCol.boundingBox())!;
  await dragBy(
    page,
    { x: allDayBox.x + allDayBox.width * 0.65, y: allDayBox.y + allDayBox.height / 2 },
    { x: stripTargetColBox.x + stripTargetColBox.width / 2, y: allDayBox.y + allDayBox.height / 2 },
  );
  await expect.poll(async () => {
    const t = await readTask(context, origin, allDayTask.id);
    return `${t.due_date}|${t.due_time ?? ''}`;
  }).toBe(`${sameWeekOtherDay}|`);

  // 5. Drag date-only task from the all-day strip down onto a timed slot (sets due_time),
  //    then drag it back up into the all-day strip (clears due_time).
  const movedAllDayChip = allDayStrip.getByTestId(`calendar-task-${allDayTask.ref}`);
  await expect(movedAllDayChip).toBeVisible();
  const movedAllDayBox = (await movedAllDayChip.boundingBox())!;
  const freshTargetColBox = (await targetCol.boundingBox())!;
  await dragBy(
    page,
    { x: movedAllDayBox.x + movedAllDayBox.width * 0.65, y: movedAllDayBox.y + movedAllDayBox.height / 2 },
    { x: freshTargetColBox.x + freshTargetColBox.width / 2, y: freshTargetColBox.y + 11 * 60 * minute },
  );
  await expect(targetCol.getByTestId(`calendar-task-${allDayTask.ref}`)).toBeVisible();
  await expect.poll(async () => {
    const t = await readTask(context, origin, allDayTask.id);
    return `${t.due_date}|${t.due_time ?? ''}`;
  }).toBe(`${sameWeekOtherDay}|11:00`);

  const nowTimedChip = targetCol.getByTestId(`calendar-task-${allDayTask.ref}`);
  const nowTimedBox = (await nowTimedChip.boundingBox())!;
  const stripBox = (await allDayStrip.boundingBox())!;
  await dragBy(
    page,
    { x: nowTimedBox.x + nowTimedBox.width * 0.65, y: nowTimedBox.y + nowTimedBox.height / 2 },
    { x: freshTargetColBox.x + freshTargetColBox.width / 2, y: stripBox.y + stripBox.height / 2 },
  );
  await expect(allDayStrip.getByTestId(`calendar-task-${allDayTask.ref}`)).toBeVisible();
  await expect.poll(async () => {
    const t = await readTask(context, origin, allDayTask.id);
    return `${t.due_date}|${t.due_time ?? ''}`;
  }).toBe(`${sameWeekOtherDay}|`);

  // 6. Drag-to-snooze timed task between days in Month view preserves its due_time.
  await page.goto(`/calendar?view=month&date=${today}`);
  const monthSource = page.locator(`.calendar-month-day[data-calendar-day="${today}"]`);
  const monthTarget = page.locator(`.calendar-month-day[data-calendar-day="${sameWeekOtherDay}"]`);
  const monthTimedChip = monthSource.getByTestId(`calendar-task-${timedTask.ref}`);
  await expect(monthTimedChip).toBeVisible();
  const mChipBox = (await monthTimedChip.boundingBox())!;
  const mTargetBox = (await monthTarget.boundingBox())!;
  await dragBy(
    page,
    { x: mChipBox.x + mChipBox.width * 0.65, y: mChipBox.y + mChipBox.height / 2 },
    { x: mTargetBox.x + mTargetBox.width / 2, y: mTargetBox.y + mTargetBox.height / 2 },
  );
  await expect(monthTarget.getByTestId(`calendar-task-${timedTask.ref}`)).toBeVisible();
  await expect.poll(async () => {
    const t = await readTask(context, origin, timedTask.id);
    return `${t.due_date}|${t.due_time}`;
  }).toBe(`${sameWeekOtherDay}|10:00`);
});

test('creates event- and birthday-following tasks with Shows lead-time chip, edits lead time, and confirms before detaching', async ({
  page,
  context,
  origin,
}) => {
  await page.setViewportSize({ width: 1280, height: 850 });
  await post(context, origin, '/auth/setup', admin);
  const today = zoneDateISO(0);
  const tomorrow = zoneDateISO(1);
  const eventDay = zoneDateISO(5);
  const [, bMonth, bDay] = eventDay.split('-');
  await setCalendarPrefs(context, origin, {
    calendar_timezone: 'America/New_York',
  });

  const cal = await post<{ id: string }>(context, origin, '/calendars', { name: 'Work' });
  const event = await post<{ id: string; etag: string }>(context, origin, '/calendar/events', {
    calendar_id: cal.id,
    summary: 'Quarterly Review',
    start: `${eventDay}T14:00:00`,
    end: `${eventDay}T15:00:00`,
    timezone: 'America/New_York',
  });

  const booksResp = await context.request.get(origin + '/api/v1/address-books');
  await expect(booksResp).toBeOK();
  const books = ((await booksResp.json()) as { items: { id: string }[] }).items;
  const bookID = books[0]!.id;
  const contact = await post<{ id: string }>(context, origin, `/address-books/${bookID}/contacts`, {
    first_name: 'Dana',
    last_name: 'Whitfield',
    details: [{ kind: 'BDAY', line: -1, label: '', value: `--${bMonth}${bDay}` }],
  });

  const existingTask = await post<TaskResource>(context, origin, '/tasks', {
    title: 'Existing agenda',
    due_date: today,
  });

  await page.goto(`/calendar?view=agenda&date=${eventDay}`);

  // 1. Event -> Add to Tasks -> New task shows prefilled due chip, event link, and Shows lead-time selector.
  await page.getByRole('button', { name: 'Quarterly Review', exact: true }).click();
  const eventPopover = page.getByTestId('calendar-event-popover');
  await expect(eventPopover).toBeVisible();
  await eventPopover.getByTestId('calendar-event-add-to-tasks').click();
  await page.getByTestId('add-to-tasks-new').click();

  const floatInput = page.getByTestId('workbench-quick-add');
  await expect(floatInput).toBeVisible();
  await expect(floatInput).toHaveValue('Quarterly Review');
  await expect(page.getByTestId(`tasks-quick-add-link-event-${event.id}`)).toBeVisible();
  await expect(page.getByTestId('tasks-quick-add-prefilled-due')).toBeVisible();

  const showsSelect = page.getByTestId('tasks-quick-add-extra-shows-select');
  await expect(showsSelect).toBeVisible();
  await expect(showsSelect).toHaveValue('1');
  await expect(showsSelect.locator('option')).toHaveText([
    'Shows 1 day before',
    'Shows 3 days before',
    'Shows 1 week before',
    'Shows 2 weeks before',
  ]);
  await showsSelect.selectOption('3');
  await floatInput.fill('Prep quarterly deck');
  const createdEventTaskResp = page.waitForResponse(
    (r) => r.url().endsWith('/api/v1/tasks') && r.request().method() === 'POST' && r.ok(),
  );
  await floatInput.press('Enter');
  const createdEventTask = (await (await createdEventTaskResp).json()) as TaskResource;
  expect(createdEventTask.follow?.kind).toBe('event');
  expect(createdEventTask.follow?.event_id).toBe(event.id);
  expect(createdEventTask.follow?.show_days_before).toBe(3);

  // 2. Removing the Shows chip strips follow while keeping the link.
  await page.getByRole('button', { name: 'Quarterly Review', exact: true }).click();
  await expect(eventPopover).toBeVisible();
  await eventPopover.getByTestId('calendar-event-add-to-tasks').click();
  await page.getByTestId('add-to-tasks-new').click();
  await expect(page.getByTestId('tasks-quick-add-extra-shows')).toBeVisible();
  await page.getByTestId('tasks-quick-add-extra-shows-remove').click();
  await expect(page.getByTestId('tasks-quick-add-extra-shows')).toHaveCount(0);
  await floatInput.fill('Unfollowed linked note');
  const unfollowedResp = page.waitForResponse(
    (r) => r.url().endsWith('/api/v1/tasks') && r.request().method() === 'POST' && r.ok(),
  );
  await floatInput.press('Enter');
  const unfollowedTask = (await (await unfollowedResp).json()) as TaskResource;
  expect(unfollowedTask.follow).toBeUndefined();
  expect(unfollowedTask.links?.some((l) => l.kind === 'event' && l.target_id === event.id)).toBe(true);

  // 2b. Removing the prefilled due chip also strips follow while keeping the link.
  await page.getByRole('button', { name: 'Quarterly Review', exact: true }).click();
  await expect(eventPopover).toBeVisible();
  await eventPopover.getByTestId('calendar-event-add-to-tasks').click();
  await page.getByTestId('add-to-tasks-new').click();
  await expect(page.getByTestId('tasks-quick-add-extra-shows')).toBeVisible();
  await page.getByTestId('tasks-quick-add-prefilled-due').getByRole('button', { name: 'Remove due date' }).click();
  await expect(page.getByTestId('tasks-quick-add-extra-shows')).toHaveCount(0);
  await floatInput.fill('No-date linked note');
  const noDateResp = page.waitForResponse(
    (r) => r.url().endsWith('/api/v1/tasks') && r.request().method() === 'POST' && r.ok(),
  );
  await floatInput.press('Enter');
  const noDateTask = (await (await noDateResp).json()) as TaskResource;
  expect(noDateTask.follow).toBeUndefined();
  expect(noDateTask.due_date).toBeUndefined();
  expect(noDateTask.links?.some((l) => l.kind === 'event' && l.target_id === event.id)).toBe(true);

  // 2c. Typing an explicit due date in quick-add hides the Shows chip and uses the typed date without following.
  await page.getByRole('button', { name: 'Quarterly Review', exact: true }).click();
  await expect(eventPopover).toBeVisible();
  await eventPopover.getByTestId('calendar-event-add-to-tasks').click();
  await page.getByTestId('add-to-tasks-new').click();
  await expect(page.getByTestId('tasks-quick-add-extra-shows')).toBeVisible();
  await floatInput.fill('Custom date note tomorrow');
  await expect(page.getByTestId('tasks-quick-add-extra-shows')).toHaveCount(0);
  const customDateResp = page.waitForResponse(
    (r) => r.url().endsWith('/api/v1/tasks') && r.request().method() === 'POST' && r.ok(),
  );
  await floatInput.press('Enter');
  const customDateTask = (await (await customDateResp).json()) as TaskResource;
  expect(customDateTask.follow).toBeUndefined();
  expect(customDateTask.due_date).toBe(tomorrow);

  // 3. Add to a task… only adds a link without making the existing task follow the event (Story 73).
  await page.getByRole('button', { name: 'Quarterly Review', exact: true }).click();
  await expect(eventPopover).toBeVisible();
  await eventPopover.getByTestId('calendar-event-add-to-tasks').click();
  await page.getByTestId('add-to-tasks-existing').click();
  const pickerDialog = page.getByTestId('add-to-task-dialog');
  await expect(pickerDialog).toBeVisible();
  await pickerDialog.getByTestId(`add-to-task-option-${existingTask.ref}`).click();
  await expect(pickerDialog).not.toBeVisible();
  await expect.poll(async () => {
    const t = await readTask(context, origin, existingTask.id);
    return `${t.due_date}|${t.follow ? t.follow.kind : 'none'}|${t.links?.some((l) => l.kind === 'event' && l.target_id === event.id)}`;
  }).toBe(`${today}|none|true`);

  // 4. Birthday -> Add to Tasks -> New task creates a birthday-following task with Shows lead-time chip.
  const birthdayBtn = page.getByRole('button', { name: /Dana Whitfield.*birthday/ });
  await expect(birthdayBtn).toBeVisible();
  await birthdayBtn.click();
  const birthdayPopover = page.getByTestId('calendar-birthday-popover');
  await expect(birthdayPopover).toBeVisible();
  await birthdayPopover.getByTestId('calendar-birthday-add-to-tasks').click();
  await page.getByTestId('add-to-tasks-new').click();
  await expect(page.getByTestId(`tasks-quick-add-link-contact-${contact.id}`)).toBeVisible();
  await expect(showsSelect).toHaveValue('7');
  await showsSelect.selectOption('14');
  await floatInput.fill('Buy birthday gift for Dana');
  const createdBdayResp = page.waitForResponse(
    (r) => r.url().endsWith('/api/v1/tasks') && r.request().method() === 'POST' && r.ok(),
  );
  await floatInput.press('Enter');
  const createdBdayTask = (await (await createdBdayResp).json()) as TaskResource;
  expect(createdBdayTask.follow?.kind).toBe('birthday');
  expect(createdBdayTask.follow?.contact_id).toBe(contact.id);
  expect(createdBdayTask.follow?.show_days_before).toBe(14);

  // 5. Task dialog displays "With <Event/Birthday> · <lead>", edits lead time, and confirms detach on date edit.
  await page.goto(`/tasks/${createdEventTask.ref}`);
  const taskDialog = page.getByTestId('task-dialog');
  await expect(taskDialog).toBeVisible();
  await expect(taskDialog.getByTestId('task-dialog-follow-summary')).toHaveText(
    'With Quarterly Review · 3 days before',
  );
  const leadSelect = taskDialog.getByTestId('task-dialog-follow-lead');
  await expect(leadSelect).toHaveValue('3');
  await leadSelect.selectOption('7');
  await expect(taskDialog.getByTestId('task-dialog-follow-summary')).toHaveText(
    'With Quarterly Review · 1 week before',
  );
  await expect.poll(async () => (await readTask(context, origin, createdEventTask.id)).follow?.show_days_before).toBe(7);

  // Trying to manually change due time prompts before detaching; Cancel keeps following intact.
  await taskDialog.getByTestId('task-dialog-due-time-clear').click();
  const detachDialog = page.getByTestId('task-follow-detach-dialog');
  await expect(detachDialog).toBeVisible();
  await expect(detachDialog).toContainText('Stop following the event and set your own date?');
  await detachDialog.getByTestId('task-follow-detach-cancel').click();
  await expect(detachDialog).not.toBeVisible();
  await expect(taskDialog.getByTestId('task-dialog-follow-summary')).toBeVisible();
  expect((await readTask(context, origin, createdEventTask.id)).due_time).toBe('14:00');

  // Trying to manually change due date prompts before detaching; Cancel keeps following intact.
  await taskDialog.getByTestId('task-dialog-due-date').click();
  const duePopover = taskDialog.getByTestId('task-dialog-due-date-popover');
  await expect(duePopover).toBeVisible();
  await duePopover.getByRole('button', { name: 'Today' }).click();
  await expect(detachDialog).toBeVisible();
  await expect(detachDialog).toContainText('Stop following the event and set your own date?');
  await detachDialog.getByTestId('task-follow-detach-cancel').click();
  await expect(detachDialog).not.toBeVisible();
  await expect(taskDialog.getByTestId('task-dialog-follow-summary')).toBeVisible();
  expect((await readTask(context, origin, createdEventTask.id)).due_date).toBe(eventDay);

  // Trying again and clicking Proceed detaches and updates the task's date without moving the event.
  await taskDialog.getByTestId('task-dialog-due-date').click();
  await expect(duePopover).toBeVisible();
  await duePopover.getByRole('button', { name: 'Today' }).click();
  await expect(detachDialog).toBeVisible();
  await detachDialog.getByTestId('task-follow-detach-proceed').click();
  await expect(detachDialog).not.toBeVisible();
  await expect(taskDialog.getByTestId('task-dialog-follow-summary')).toHaveCount(0);
  await expect.poll(async () => {
    const t = await readTask(context, origin, createdEventTask.id);
    return `${t.due_date}|${t.follow ? t.follow.kind : 'none'}`;
  }).toBe(`${today}|none`);

  // Original Calendar event was never modified.
  const evtCheck = await context.request.get(origin + '/api/v1/calendar/events/' + event.id);
  await expect(evtCheck).toBeOK();
  const evtDoc = (await evtCheck.json()) as { start: string };
  expect(evtDoc.start.slice(0, 10)).toBe(eventDay);

  // 6. Birthday-following task dialog shows birthday summary, yearly repeat note, and birthday detach prompt.
  await page.goto(`/tasks/${createdBdayTask.ref}`);
  await expect(taskDialog).toBeVisible();
  await expect(taskDialog.getByTestId('task-dialog-follow-summary')).toContainText('2 weeks before');
  await expect(taskDialog.getByTestId('task-dialog-follow-repeat-note')).toHaveText('Repeats yearly with birthday');
  await taskDialog.getByTestId('task-recurrence-frequency').selectOption('weekly');
  await expect(detachDialog).toBeVisible();
  await expect(detachDialog).toContainText('Stop following the birthday and set your own date?');
  await detachDialog.getByTestId('task-follow-detach-cancel').click();
  await expect(detachDialog).not.toBeVisible();
  await expect(taskDialog.getByTestId('task-dialog-follow-summary')).toBeVisible();
});

test('offers plain action buttons on local event and contact deletes with following tasks', async ({
  page,
  context,
  origin,
}) => {
  await page.setViewportSize({ width: 1280, height: 850 });
  await post(context, origin, '/auth/setup', admin);
  const eventDay = zoneDateISO(2);
  const nextWeekDay = zoneDateISO(9);
  const [, bMonth, bDay] = eventDay.split('-');
  await setCalendarPrefs(context, origin, { calendar_timezone: 'America/New_York' });

  const cal = await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' });

  // Event A: 1 following task -> "Delete event and task" -> test Cancel then "Delete event only".
  const evtSingle = await post<{ id: string }>(context, origin, '/calendar/events', {
    calendar_id: cal.id,
    summary: 'Dentist appointment',
    start: `${eventDay}T10:00:00`,
    end: `${eventDay}T11:00:00`,
    timezone: 'America/New_York',
  });
  const singleTask = await post<TaskResource>(context, origin, '/tasks', {
    title: 'Bring insurance card',
    follow: { kind: 'event', event_id: evtSingle.id, show_days_before: 1 },
  });

  // Event B: 2 following tasks + 1 merely-linked task -> "Delete event and 2 tasks" -> deletes only following tasks.
  const evtMulti = await post<{ id: string }>(context, origin, '/calendar/events', {
    calendar_id: cal.id,
    summary: 'Board offsite',
    start: `${eventDay}T13:00:00`,
    end: `${eventDay}T14:00:00`,
    timezone: 'America/New_York',
  });
  const multiTask1 = await post<TaskResource>(context, origin, '/tasks', {
    title: 'Print offsite handouts',
    follow: { kind: 'event', event_id: evtMulti.id, show_days_before: 1 },
  });
  const multiTask2 = await post<TaskResource>(context, origin, '/tasks', {
    title: 'Order catering',
    follow: { kind: 'event', event_id: evtMulti.id, show_days_before: 3 },
  });
  const linkedOnlyTask = await post<TaskResource>(context, origin, '/tasks', {
    title: 'Share summary later',
    links: [{ kind: 'event', target_id: evtMulti.id }],
  });

  // Event C: recurring event with 1 following task -> single occurrence delete skips without prompting.
  const evtRecurring = await post<{ id: string }>(context, origin, '/calendar/events', {
    calendar_id: cal.id,
    summary: 'Weekly standup',
    start: `${eventDay}T09:00:00`,
    end: `${eventDay}T09:30:00`,
    timezone: 'America/New_York',
    recurrence: { frequency: 'weekly', interval: 1 },
  });
  const recurringTask = await post<TaskResource>(context, origin, '/tasks', {
    title: 'Update standup notes',
    follow: { kind: 'event', event_id: evtRecurring.id, show_days_before: 1 },
  });

  // Contact with 1 birthday-following task for local Contact delete choices.
  const booksResp = await context.request.get(origin + '/api/v1/address-books');
  await expect(booksResp).toBeOK();
  const bookID = ((await booksResp.json()) as { items: { id: string }[] }).items[0]!.id;
  const contact = await post<{ id: string }>(context, origin, `/address-books/${bookID}/contacts`, {
    first_name: 'Alex',
    last_name: 'Rivera',
    details: [{ kind: 'BDAY', line: -1, label: '', value: `--${bMonth}${bDay}` }],
  });
  const birthdayTask = await post<TaskResource>(context, origin, '/tasks', {
    title: 'Send birthday card to Alex',
    follow: { kind: 'birthday', contact_id: contact.id, show_days_before: 7 },
  });
  const contactKeep = await post<{ id: string }>(context, origin, `/address-books/${bookID}/contacts`, {
    first_name: 'Sam',
    last_name: 'Patel',
    details: [{ kind: 'BDAY', line: -1, label: '', value: `--${bMonth}${bDay}` }],
  });
  const birthdayKeepTask = await post<TaskResource>(context, origin, '/tasks', {
    title: 'Bake birthday cake for Sam',
    follow: { kind: 'birthday', contact_id: contactKeep.id, show_days_before: 7 },
  });

  await page.goto(`/calendar?view=agenda&date=${eventDay}`);

  // 1. Single following task: Cancel keeps everything, "Move only the event to Trash" keeps the task cleanly.
  await page.getByRole('button', { name: 'Dentist appointment', exact: true }).click();
  await page.getByRole('button', { name: 'Move to Trash' }).click();
  const deleteDialog = page.locator('dialog[open]');
  await expect(deleteDialog).toBeVisible();
  await expect(deleteDialog.getByRole('button', { name: 'Cancel', exact: true })).toBeVisible();
  await expect(deleteDialog.getByTestId('calendar-delete-event-only')).toHaveText('Move only the event to Trash');
  await expect(deleteDialog.getByTestId('calendar-delete-event-and-tasks')).toHaveText('Move event and task to Trash');

  await deleteDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(deleteDialog).toHaveCount(0);
  await page.getByRole('button', { name: 'Move to Trash' }).click();
  await expect(deleteDialog).toBeVisible();
  await deleteDialog.getByTestId('calendar-delete-event-only').click();
  const singleToast = page.getByTestId('toast').filter({ hasText: 'Moved "Dentist appointment" to Trash' });
  await singleToast.getByRole('button', { name: 'Dismiss notice' }).click();
  await expect(singleToast).toHaveCount(0);

  await expect.poll(async () => (await context.request.get(origin + '/api/v1/calendar/events/' + evtSingle.id)).status()).toBe(404);
  const keptSingle = await readTask(context, origin, singleTask.id);
  expect(keptSingle.deleted_at).toBeUndefined();
  expect(keptSingle.follow).toBeUndefined();
  expect(keptSingle.follow_event_deleted).toBeFalsy();

  // 2. Multiple following tasks + 1 merely-linked task: shows "...and 2 tasks" and trashes only following tasks.
  await page.getByRole('button', { name: 'Board offsite', exact: true }).click();
  await page.getByRole('button', { name: 'Move to Trash' }).click();
  await expect(deleteDialog).toBeVisible();
  await expect(deleteDialog.getByTestId('calendar-delete-event-only')).toHaveText('Move only the event to Trash');
  await expect(deleteDialog.getByTestId('calendar-delete-event-and-tasks')).toHaveText('Move event and 2 tasks to Trash');
  await deleteDialog.getByTestId('calendar-delete-event-and-tasks').click();
  const multiToast = page.getByTestId('toast').filter({ hasText: 'Moved "Board offsite" to Trash' });
  await multiToast.getByRole('button', { name: 'Dismiss notice' }).click();
  await expect(multiToast).toHaveCount(0);

  await expect.poll(async () => (await context.request.get(origin + '/api/v1/calendar/events/' + evtMulti.id)).status()).toBe(404);
  await expect.poll(async () => Boolean((await readTask(context, origin, multiTask1.id)).deleted_at)).toBe(true);
  await expect.poll(async () => Boolean((await readTask(context, origin, multiTask2.id)).deleted_at)).toBe(true);
  const survivingLinked = await readTask(context, origin, linkedOnlyTask.id);
  expect(survivingLinked.deleted_at).toBeUndefined();
  expect(survivingLinked.links?.[0]?.status).toBe('deleted');

  // 3. Recurring event: "This occurrence" does NOT prompt about following tasks; "Entire series" shows the 3 buttons.
  await page.getByRole('button', { name: 'Weekly standup', exact: true }).first().click();
  await page.getByRole('button', { name: 'Move to Trash' }).click();
  await expect(deleteDialog).toBeVisible();
  await expect(deleteDialog.getByTestId('calendar-delete-event-only')).toHaveCount(0);
  await expect(deleteDialog.getByRole('button', { name: 'Move to Trash', exact: true })).toBeVisible();
  await deleteDialog.getByLabel('Entire series').check();
  await expect(deleteDialog.getByTestId('calendar-delete-event-only')).toHaveText('Move only the event to Trash');
  await expect(deleteDialog.getByTestId('calendar-delete-event-and-tasks')).toHaveText('Move event and task to Trash');
  await deleteDialog.getByLabel('This occurrence').check();
  await expect(deleteDialog.getByTestId('calendar-delete-event-only')).toHaveCount(0);
  await deleteDialog.getByRole('button', { name: 'Move to Trash', exact: true }).click();
  const recurringToast = page.getByTestId('toast').filter({ hasText: 'Moved "Weekly standup" to Trash' });
  await recurringToast.getByRole('button', { name: 'Dismiss notice' }).click();
  await expect(recurringToast).toHaveCount(0);
  await expect.poll(async () => {
    const t = await readTask(context, origin, recurringTask.id);
    return `${t.due_date}|${t.deleted_at ?? ''}|${t.follow?.kind ?? ''}|${Boolean(t.follow_event_deleted)}`;
  }).toBe(`${nextWeekDay}||event|false`);

  // 4. Local Contact delete with birthday-following task: test Cancel, "Move only the contact to Trash", and "Move contact and task to Trash".
  await page.goto(`/contacts?contact=${contactKeep.id}`);
  await page.getByRole('button', { name: 'Actions for this contact' }).click();
  await page.getByRole('menuitem', { name: 'Move to Trash', exact: true }).click();
  const contactDeleteDialog = page.getByTestId('contact-delete-following-dialog');
  await expect(contactDeleteDialog).toBeVisible();
  await expect(contactDeleteDialog.getByTestId('contact-delete-only')).toHaveText('Move only the contact to Trash');
  await expect(contactDeleteDialog.getByTestId('contact-delete-with-tasks')).toHaveText('Move contact and task to Trash');
  // Cancel keeps contact and task intact.
  await contactDeleteDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(contactDeleteDialog).toHaveCount(0);
  expect((await readTask(context, origin, birthdayKeepTask.id)).follow?.kind).toBe('birthday');

  // "Move only the contact to Trash" trashes the contact while keeping the task detached with no deleted-event flag.
  await page.getByRole('button', { name: 'Actions for this contact' }).click();
  await page.getByRole('menuitem', { name: 'Move to Trash', exact: true }).click();
  await expect(contactDeleteDialog).toBeVisible();
  await contactDeleteDialog.getByTestId('contact-delete-only').click();
  const keepContactToast = page.getByTestId('toast').filter({ hasText: 'Moved "Sam Patel" to Trash' });
  await keepContactToast.getByRole('button', { name: 'Dismiss notice' }).click();
  await expect(keepContactToast).toHaveCount(0);
  await expect.poll(async () => (await context.request.get(origin + '/api/v1/contacts/' + contactKeep.id)).status()).toBe(404);
  const keptBirthdayTask = await readTask(context, origin, birthdayKeepTask.id);
  expect(keptBirthdayTask.deleted_at).toBeUndefined();
  expect(keptBirthdayTask.follow).toBeUndefined();
  expect(keptBirthdayTask.follow_event_deleted).toBeFalsy();

  // "Move contact and task to Trash" trashes the contact and moves the birthday-following task to Trash.
  await page.goto(`/contacts?contact=${contact.id}`);
  await page.getByRole('button', { name: 'Actions for this contact' }).click();
  await page.getByRole('menuitem', { name: 'Move to Trash', exact: true }).click();
  await expect(contactDeleteDialog).toBeVisible();
  await contactDeleteDialog.getByTestId('contact-delete-with-tasks').click();
  const delContactToast = page.getByTestId('toast').filter({ hasText: 'Moved "Alex Rivera" to Trash' });
  await delContactToast.getByRole('button', { name: 'Dismiss notice' }).click();
  await expect(delContactToast).toHaveCount(0);
  await expect.poll(async () => Boolean((await readTask(context, origin, birthdayTask.id)).deleted_at)).toBe(true);
});

test('shows external deleted-event banner on Board card and dialog with Keep/Delete and Notification Bell Tasks entry', async ({
  page,
  context,
  origin,
}) => {
  await page.setViewportSize({ width: 1280, height: 850 });
  await post(context, origin, '/auth/setup', admin);
  const today = zoneDateISO(0);
  const [, bMonth, bDay] = today.split('-');
  await setCalendarPrefs(context, origin, { calendar_timezone: 'America/New_York' });

  const davRespSetup = await context.request.get(origin + '/api/v1/me/dav');
  await expect(davRespSetup).toBeOK();
  const davSetup = (await davRespSetup.json()) as { username: string; contacts_home_url: string };
  const externalCal = await post<{ id: string; slug: string; etag: string }>(context, origin, '/calendars', {
    name: 'External Team',
  });
  const booksResp = await context.request.get(origin + '/api/v1/address-books');
  await expect(booksResp).toBeOK();
  const book = ((await booksResp.json()) as { items: { id: string; slug: string }[] }).items[0]!;
  const appPassword = await post<{ password: string }>(context, origin, '/me/app-passwords', {
    label: 'CalDAV test',
    access: 'read_write',
  });
  const davAuth = 'Basic ' + Buffer.from(`${davSetup.username}:${appPassword.password}`).toString('base64');

  // Create a birthday Contact via CardDAV so we can delete it via CardDAV to trigger external birthday delete.
  const bdayCardURL = `${origin}${new URL(davSetup.contacts_home_url).pathname}${book.slug}/ext-bday.vcf`;
  const bdayPutResp = await context.request.put(bdayCardURL, {
    headers: {
      Authorization: davAuth,
      'Content-Type': 'text/vcard; charset=utf-8',
      'If-None-Match': '*',
    },
    data: [
      'BEGIN:VCARD',
      'VERSION:3.0',
      'N:Morgan;Casey;;;',
      'FN:Casey Morgan',
      `BDAY:--${bMonth}${bDay}`,
      'UID:ext-bday-casey-morgan',
      'END:VCARD',
      '',
    ].join('\r\n'),
  });
  expect(bdayPutResp.status()).toBe(201);
  const bdayCardETag = bdayPutResp.headers()['etag'] ?? '';
  const contactsListResp = await context.request.get(`${origin}/api/v1/address-books/${book.id}/contacts`);
  await expect(contactsListResp).toBeOK();
  const extContact = ((await contactsListResp.json()) as { items: { id: string }[] }).items[0]!;

  const evt1 = await post<{ id: string; etag: string }>(context, origin, '/calendar/events', {
    calendar_id: externalCal.id,
    summary: 'Vendor kickoff',
    start: `${today}T15:00:00`,
    end: `${today}T16:00:00`,
    timezone: 'America/New_York',
  });
  const evt2 = await post<{ id: string; etag: string }>(context, origin, '/calendar/events', {
    calendar_id: externalCal.id,
    summary: 'Launch sync',
    start: `${today}T16:30:00`,
    end: `${today}T17:00:00`,
    timezone: 'America/New_York',
  });

  const taskKeepInDialog = await post<TaskResource>(context, origin, '/tasks', {
    title: 'Review vendor SOW',
    follow: { kind: 'event', event_id: evt1.id, show_days_before: 1 },
  });
  const taskDeleteOnCard = await post<TaskResource>(context, origin, '/tasks', {
    title: 'Send launch checklist',
    follow: { kind: 'event', event_id: evt2.id, show_days_before: 1 },
  });
  const taskKeepBirthdayOnCard = await post<TaskResource>(context, origin, '/tasks', {
    title: 'Wish Casey happy birthday',
    follow: { kind: 'birthday', contact_id: extContact.id, show_days_before: 1 },
  });

  const connected = page.waitForResponse(
    (response) => response.url() === origin + '/api/v1/events' && response.ok(),
  );
  await page.goto('/tasks');
  await connected;

  // Trigger external CalDAV & CardDAV deletes (Story 72): flags follow_event_deleted = true and emits SSE.
  for (const evt of [evt1, evt2]) {
    const davResp = await context.request.delete(
      `${origin}/dav/${davSetup.username}/calendars/${externalCal.slug}/${evt.id}.ics`,
      { headers: { Authorization: davAuth, 'If-Match': evt.etag } },
    );
    expect(davResp.status()).toBe(204);
  }
  const cardDelResp = await context.request.delete(bdayCardURL, {
    headers: { Authorization: davAuth, 'If-Match': bdayCardETag },
  });
  expect(cardDelResp.status()).toBe(204);

  // 1. All 3 cards show the banner live via SSE ("Its event was deleted" / "Its birthday was deleted").
  const card1Banner = page.getByTestId(`task-event-deleted-banner-${taskKeepInDialog.ref}`);
  const card2Banner = page.getByTestId(`task-event-deleted-banner-${taskDeleteOnCard.ref}`);
  const cardBdayBanner = page.getByTestId(`task-event-deleted-banner-${taskKeepBirthdayOnCard.ref}`);
  await expect(card1Banner).toBeVisible();
  await expect(card1Banner).toContainText('Its event was deleted');
  await expect(card2Banner).toBeVisible();
  await expect(card2Banner).toContainText('Its event was deleted');
  await expect(cardBdayBanner).toBeVisible();
  await expect(cardBdayBanner).toContainText('Its birthday was deleted');

  // List view and Today view also display the banner on affected rows.
  await page.getByRole('radio', { name: 'List' }).click();
  await expect(page.getByTestId(`task-event-deleted-banner-${taskKeepBirthdayOnCard.ref}`)).toContainText(
    'Its birthday was deleted',
  );
  await page.getByRole('button', { name: /^Today/ }).click();
  await expect(page.getByTestId(`task-event-deleted-banner-${taskKeepInDialog.ref}`)).toContainText(
    'Its event was deleted',
  );
  await page.getByRole('button', { name: 'Board', exact: true }).click();
  await expect(cardBdayBanner).toBeVisible();

  // 2. Notification Bell Tasks group lists all 3 flagged tasks (including birthday text) with "Open task".
  const bell = page.getByTestId('notification-bell');
  await expect(bell).toHaveAttribute('data-count', '3');
  await bell.click();
  const tasksGroup = page.getByTestId('notifications-group-tasks');
  await expect(tasksGroup).toBeVisible();
  const bellItemBday = tasksGroup.getByTestId(`notification-task-event-deleted-${taskKeepBirthdayOnCard.ref}`);
  await expect(bellItemBday).toContainText('Wish Casey happy birthday');
  await expect(bellItemBday).toContainText('Its birthday was deleted');
  const bellItem1 = tasksGroup.getByTestId(`notification-task-event-deleted-${taskKeepInDialog.ref}`);
  await expect(bellItem1).toContainText('Review vendor SOW');
  await expect(bellItem1).toContainText('Its event was deleted');
  await expect(bellItem1).toContainText('Open task');

  // Clicking "Open task" opens the task dialog showing the banner with Keep and Delete.
  await bellItem1.getByRole('link').click();
  const taskDialog = page.getByTestId('task-dialog');
  await expect(taskDialog).toBeVisible();
  const dialogBanner = taskDialog.getByTestId('task-dialog-event-deleted-banner');
  await expect(dialogBanner).toBeVisible();
  await expect(dialogBanner).toContainText('Its event was deleted');

  // Clicking Keep in the dialog clears the banner, keeps the last due date, and clears the Bell entry.
  await dialogBanner.getByTestId('task-dialog-event-deleted-keep').click();
  await expect(dialogBanner).toHaveCount(0);
  await expect.poll(async () => {
    const t = await readTask(context, origin, taskKeepInDialog.id);
    return `${t.due_date}|${Boolean(t.follow_event_deleted)}`;
  }).toBe(`${today}|false`);
  await expect(bell).toHaveAttribute('data-count', '2');

  await taskDialog.getByTestId('task-dialog-close').click();
  await expect(taskDialog).not.toBeVisible();
  await expect(card1Banner).toHaveCount(0);

  // 3. Clicking Keep directly on the birthday Board card clears its banner and decrements the Bell.
  await cardBdayBanner.getByTestId(`task-event-deleted-keep-${taskKeepBirthdayOnCard.ref}`).click();
  await expect(cardBdayBanner).toHaveCount(0);
  await expect.poll(async () => {
    const t = await readTask(context, origin, taskKeepBirthdayOnCard.id);
    return `${t.due_date}|${Boolean(t.follow_event_deleted)}`;
  }).toBe(`${today}|false`);
  await expect(bell).toHaveAttribute('data-count', '1');

  // 4. Clicking Delete on the Board card banner moves the task to Trash with an Undo toast and clears Bell.
  await card2Banner.getByTestId(`task-event-deleted-delete-${taskDeleteOnCard.ref}`).click();
  await expect(page.getByTestId(`task-card-${taskDeleteOnCard.ref}`)).toHaveCount(0);
  const trashToast = page.getByTestId('toast').filter({ hasText: 'Moved "Send launch checklist" to Trash' });
  await expect(trashToast).toBeVisible();
  await expect(bell).toHaveAttribute('data-count', '0');

  // Undo restores the task and its Bell notice, then Delete inside the Task dialog trashes it cleanly.
  await trashToast.getByRole('button', { name: 'Undo' }).click();
  await expect(page.getByTestId(`task-card-${taskDeleteOnCard.ref}`)).toBeVisible();
  await expect(bell).toHaveAttribute('data-count', '1');
  await page.getByTestId(`task-card-${taskDeleteOnCard.ref}`).getByText('Send launch checklist').dblclick();
  await expect(taskDialog).toBeVisible();
  await taskDialog.getByTestId('task-dialog-event-deleted-delete').click();
  await expect(taskDialog).not.toBeVisible();
  await expect(page.getByTestId(`task-card-${taskDeleteOnCard.ref}`)).toHaveCount(0);
  await expect(bell).toHaveAttribute('data-count', '0');
});

test('controls Tasks CalDAV exposure under Show Tasks calendar and preserves state across parent toggles', async ({
  page,
  context,
  origin,
}) => {
  await post(context, origin, '/auth/setup', admin);
  const today = zoneDateISO(0);
  await setCalendarPrefs(context, origin, { calendar_timezone: 'America/New_York' });
  const task = await post<TaskResource>(context, origin, '/tasks', {
    title: 'Submit quarterly report',
    due_date: today,
  });

  await page.goto('/settings/calendar');
  const tasksSwitch = page.getByRole('switch', { name: 'Show Tasks calendar', exact: true });
  const tasksDavSwitch = page.getByRole('switch', { name: 'Show on other devices: Tasks', exact: true });
  await expect(tasksSwitch).toBeEnabled();
  await expect(tasksSwitch).toBeChecked();
  await expect(tasksDavSwitch).toBeEnabled();
  await expect(tasksDavSwitch).toBeChecked();

  const waitPatch = () =>
    page.waitForResponse((r) => r.url().endsWith('/api/v1/me/preferences') && r.request().method() === 'PATCH' && r.ok());

  // Turning off Tasks CalDAV persists and removes the Tasks DAV URL while keeping Tasks visible on the web Calendar.
  let patch = waitPatch();
  await tasksDavSwitch.uncheck();
  await patch;
  await expect(page.locator('#calendar-tasks-dav .saved-mark-text')).toBeVisible();
  await page.reload();
  await expect(tasksSwitch).toBeEnabled();
  await expect(tasksSwitch).toBeChecked();
  await expect(tasksDavSwitch).toBeEnabled();
  await expect(tasksDavSwitch).not.toBeChecked();

  await page.goto(`/calendar?view=agenda&date=${today}`);
  await expect(page.getByTestId(`calendar-task-${task.ref}`)).toBeVisible();

  await page.goto('/settings/calendar-contacts');
  const devices = page.getByRole('region', { name: 'Use on other devices' });
  await devices.getByText('Collection URLs for clients that ask for one').click();
  await expect(devices.getByRole('textbox', { name: 'Calendar URL for Tasks' })).toHaveCount(0);
  await expect(devices.getByRole('textbox', { name: 'Calendar URL for Birthdays' })).toBeVisible();

  // Turning off Show Tasks calendar disables the nested switch; turning it back on restores its remembered off state.
  await page.goto('/settings/calendar');
  await expect(tasksSwitch).toBeEnabled();
  await expect(tasksDavSwitch).not.toBeChecked();
  patch = waitPatch();
  await tasksSwitch.uncheck();
  await patch;
  await expect(tasksDavSwitch).toBeVisible();
  await expect(tasksDavSwitch).toBeDisabled();

  patch = waitPatch();
  await tasksSwitch.check();
  await patch;
  await expect(tasksDavSwitch).toBeEnabled();
  await expect(tasksDavSwitch).not.toBeChecked();

  patch = waitPatch();
  await tasksDavSwitch.check();
  await patch;
  await page.goto('/settings/calendar-contacts');
  await devices.getByText('Collection URLs for clients that ask for one').click();
  await expect(devices.getByRole('textbox', { name: 'Calendar URL for Tasks' })).toBeVisible();
});
