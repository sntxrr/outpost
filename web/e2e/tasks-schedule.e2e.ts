import { admin, expect, pickDate, pickTime, post, test } from './instance';

test.use({ preSeedAdmin: true });

function localISO(offsetDays = 0): string {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

test('Today and Upcoming views, sidebar counts, finished-today crossed out, and Show now', async ({
  page,
  context,
  origin,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);

  const colsRes = await context.request.get(`${origin}/api/v1/tasks/columns`);
  const colsBody = (await colsRes.json()) as { items: Array<{ id: string; name: string; role?: string }> };
  const todoID = colsBody.items.find((c) => c.name === 'To Do')!.id;

  const yesterday = localISO(-1);
  const today = localISO(0);
  const in3Days = localISO(3);
  const in5Days = localISO(5);

  // Seed overdue, due-today timed (17:00), undated parent + due-today subtask, and future Start-date task.
  await post(context, origin, '/tasks', {
    title: 'Overdue tax filing',
    due_date: yesterday,
  });
  await post(context, origin, '/tasks', {
    title: 'Call dentist',
    due_date: today,
    due_time: '17:00',
  });
  const parent = (await post(context, origin, '/tasks', { title: 'Plan trip' })) as { id: string };
  await post(context, origin, '/tasks', {
    title: 'Book flights',
    parent_id: parent.id,
    due_date: today,
  });
  await post(context, origin, '/tasks', {
    title: 'Prepare board deck',
    column_id: todoID,
    start_date: in3Days,
    due_date: in5Days,
  });

  await page.goto('/tasks');
  await expect(page.getByTestId('tasks-board')).toBeVisible();

  // Story 28: sidebar shows live Today (3) and Upcoming (1) counts.
  await expect(page.getByTestId('tasks-side-today-count')).toHaveText('3');
  await expect(page.getByTestId('tasks-side-upcoming-count')).toHaveText('1');

  // Story 46: future Start-date task is hidden from the Board.
  await expect(page.getByTestId('task-card-T-05')).toHaveCount(0);
  // Story 45: timed task shows floating clock time formatted in 12h mode by default.
  await expect(page.getByTestId('task-card-T-02')).toContainText('5:00 PM');

  // Story 31: Today view groups Overdue and Today, shows Subtask parent name, and keeps finished-today crossed out.
  await page.getByTestId('tasks-side-today').click();
  const todayView = page.getByTestId('tasks-today');
  await expect(todayView).toBeVisible();
  await expect(page.getByTestId('tasks-today-overdue')).toContainText('Overdue · 1');
  await expect(page.getByTestId('tasks-today-overdue')).toContainText('Overdue tax filing');
  await expect(page.getByTestId('tasks-today-due')).toContainText('Today · 2');
  await expect(page.getByTestId('tasks-today-due')).toContainText('Call dentist');
  await expect(page.getByTestId('tasks-today-due')).toContainText('Book flights');
  await expect(page.getByTestId('tasks-today-due')).toContainText('Plan trip');

  // Check off Call dentist: stays visible in Today crossed out, while sidebar Today count drops from 3 to 2.
  await page.getByTestId('task-check-T-02').click();
  await expect(page.getByTestId('tasks-row-T-02')).toHaveAttribute('data-done', 'true');
  await expect(page.getByTestId('tasks-side-today-count')).toHaveText('2');

  // Story 32: Upcoming view groups by show date, shows due date beside task, and Show now brings it to Board.
  await page.getByTestId('tasks-side-upcoming').click();
  const upcomingView = page.getByTestId('tasks-upcoming');
  await expect(upcomingView).toBeVisible();
  await expect(page.getByTestId(`tasks-upcoming-group-${in3Days}`)).toContainText('Prepare board deck');
  await expect(page.getByTestId('tasks-row-T-05')).toBeVisible();

  await page.getByTestId('tasks-show-now-T-05').click();
  await expect(page.getByTestId('tasks-upcoming-empty')).toBeVisible();
  await expect(page.getByTestId('tasks-side-upcoming-count')).toHaveCount(0);

  // Switch back to Board: Prepare board deck is now visible at the top of To Do.
  await page.getByTestId('tasks-sidebar').getByRole('button', { name: 'Board', exact: true }).click();
  const todoCol = page.getByTestId('tasks-column-to-do');
  await expect(todoCol.getByTestId('task-card-T-05')).toBeVisible();
});

test('Task dialog MiniMonth & quick time pickers, Start date, and Snooze via menu and b shortcut with Undo', async ({
  page,
  context,
  origin,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);

  const today = localISO(0);
  const tomorrow = localISO(1);
  const in3Days = localISO(3);

  await post(context, origin, '/tasks', {
    title: 'Review contract',
    due_date: today,
    due_time: '14:00',
  });
  await post(context, origin, '/tasks', {
    title: 'Undated brainstorm',
  });

  await page.goto('/tasks');
  await expect(page.getByTestId('task-card-T-01')).toBeVisible();

  // Story 44 & 49: Right-click Snooze submenu preserves scheduled date and supports Undo.
  await page.getByTestId('task-card-T-01').click({ button: 'right' });
  const snoozeTrigger = page.getByTestId('tasks-snooze-submenu-trigger');
  await expect(snoozeTrigger).toBeVisible();
  await snoozeTrigger.hover();
  const snoozeSubmenu = page.getByTestId('tasks-snooze-submenu');
  await expect(snoozeSubmenu).toBeVisible();
  // Timed task shows Later today + all 5 date presets + Pick a date.
  await expect(snoozeSubmenu.getByTestId('tasks-snooze-preset-later_today')).toBeVisible();
  await expect(snoozeSubmenu.getByTestId('tasks-snooze-preset-tomorrow')).toBeVisible();
  await expect(snoozeSubmenu.getByTestId('tasks-snooze-preset-in_3_days')).toBeVisible();
  await expect(snoozeSubmenu.getByTestId('tasks-snooze-preset-next_week')).toBeVisible();
  await expect(snoozeSubmenu.getByTestId('tasks-snooze-preset-in_2_weeks')).toBeVisible();
  await expect(snoozeSubmenu.getByTestId('tasks-snooze-preset-next_month')).toBeVisible();
  await expect(snoozeSubmenu.getByTestId('tasks-snooze-pick-date')).toBeVisible();

  await snoozeSubmenu.getByTestId('tasks-snooze-preset-in_3_days').click();
  await expect.poll(async () => {
    const res = await context.request.get(`${origin}/api/v1/tasks/T-01`);
    const body = (await res.json()) as { due_date?: string; scheduled_due_date?: string; due_time?: string };
    return `${body.due_date ?? ''}|${body.scheduled_due_date ?? ''}|${body.due_time ?? ''}`;
  }).toBe(`${in3Days}|${today}|14:00`);

  // Undo restores original due_date while keeping scheduled_due_date intact.
  const undoBtn = page.getByRole('button', { name: 'Undo' });
  await expect(undoBtn).toBeVisible();
  await undoBtn.click();
  await expect.poll(async () => {
    const res = await context.request.get(`${origin}/api/v1/tasks/T-01`);
    const body = (await res.json()) as { due_date?: string; scheduled_due_date?: string };
    return `${body.due_date ?? ''}|${body.scheduled_due_date ?? ''}`;
  }).toBe(`${today}|${today}`);

  // Story 44 & 49: Pressing `b` on an undated task gives it a due date and Undo clears it back.
  await page.getByTestId('task-card-T-02').click();
  await expect(page.getByTestId('task-card-T-02')).toHaveAttribute('data-selected', 'true');
  await page.keyboard.press('b');
  const snoozeDialog = page.getByTestId('task-snooze-dialog');
  await expect(snoozeDialog).toBeVisible();
  // Undated task does NOT offer Later today.
  await expect(snoozeDialog.getByTestId('task-snooze-dialog-later_today')).toHaveCount(0);
  await snoozeDialog.getByTestId('task-snooze-dialog-tomorrow').click();
  await expect(snoozeDialog).toBeHidden();

  await expect.poll(async () => {
    const res = await context.request.get(`${origin}/api/v1/tasks/T-02`);
    const body = (await res.json()) as { due_date?: string };
    return body.due_date ?? '';
  }).toBe(tomorrow);

  await page.getByRole('button', { name: 'Undo' }).click();
  await expect.poll(async () => {
    const res = await context.request.get(`${origin}/api/v1/tasks/T-02`);
    const body = (await res.json()) as { due_date?: string };
    return body.due_date ?? '';
  }).toBe('');

  // Story 37, 45, 46: Open Task dialog for T-02 -> shared DatePicker due date, TimeCombobox ("17:00"), Show on Board from.
  await page.getByTestId('task-card-T-02').dblclick();
  const dialog = page.getByTestId('task-dialog');
  await expect(dialog).toBeVisible();

  // Opening DatePicker via keyboard focuses the active day on first open, and Escape closes only the popover while returning focus to the trigger.
  const dueDateTrigger = dialog.getByTestId('task-dialog-due-date');
  await dueDateTrigger.focus();
  await page.keyboard.press('Enter');
  const dueDatePopover = dialog.getByTestId('task-dialog-due-date-popover');
  await expect(dueDatePopover).toBeVisible();
  await expect(dueDatePopover.locator(`button[data-date="${today}"]`)).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dueDatePopover).toBeHidden();
  await expect(dialog).toBeVisible();
  await expect(dueDateTrigger).toBeFocused();

  await pickDate(dueDateTrigger, today);
  await expect(dueDateTrigger).toHaveAttribute('data-value', today);

  const timeInput = dialog.getByTestId('task-dialog-due-time');
  await expect(timeInput).toBeEnabled();
  await pickTime(timeInput, '17:00');
  await expect(timeInput).toHaveValue('5:00 PM');

  await expect.poll(async () => {
    const res = await context.request.get(`${origin}/api/v1/tasks/T-02`);
    const body = (await res.json()) as { due_date?: string; due_time?: string };
    return `${body.due_date ?? ''}|${body.due_time ?? ''}`;
  }).toBe(`${today}|17:00`);

  // Set "Show on Board from" to Tomorrow via DatePicker quick preset -> moves to Upcoming.
  await dialog.getByTestId('task-dialog-start-date').click();
  const startPopover = page.getByTestId('task-dialog-start-date-popover');
  await expect(startPopover).toBeVisible();
  await startPopover.getByRole('button', { name: 'Tomorrow' }).click();
  await expect(startPopover).toBeHidden();
  await expect(dialog.getByTestId('task-dialog-upcoming-hint')).toContainText('In Upcoming until Tomorrow');

  // Snooze from inside the Task dialog using Pick a date... with MiniMonth + TimeCombobox.
  await dialog.getByTestId('task-dialog-menu').click();
  const dialogSnoozeTrigger = dialog.getByTestId('tasks-snooze-submenu-trigger');
  await expect(dialogSnoozeTrigger).toBeVisible();
  await dialogSnoozeTrigger.hover();
  await dialog.getByTestId('tasks-snooze-pick-date').click();

  const pickDialog = page.getByTestId('task-snooze-dialog');
  await expect(pickDialog).toBeVisible();
  await pickDate(pickDialog, in3Days);
  const snoozeTime = pickDialog.getByTestId('task-snooze-custom-time');
  // Pressing Escape while the TimeCombobox popup is open closes only the popup and keeps Snooze open.
  await snoozeTime.click();
  await expect(page.getByTestId('task-snooze-custom-time-popup')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('task-snooze-custom-time-popup')).toBeHidden();
  await expect(pickDialog).toBeVisible();
  await pickTime(snoozeTime, '09:30');
  await expect(snoozeTime).toHaveValue('9:30 AM');
  await pickDialog.getByTestId('task-snooze-custom-submit').click();
  await expect(pickDialog).toBeHidden();

  await expect.poll(async () => {
    const res = await context.request.get(`${origin}/api/v1/tasks/T-02`);
    const body = (await res.json()) as { due_date?: string; due_time?: string; scheduled_due_date?: string };
    return `${body.due_date ?? ''}|${body.due_time ?? ''}|${body.scheduled_due_date ?? ''}`;
  }).toBe(`${in3Days}|09:30|${today}`);
  await expect(dialog.getByTestId('task-dialog-scheduled-hint')).toContainText('Scheduled Today');
});

test('Recurrence editor, completion history footer, Done Back indicator, Undo, Show now, and Stop repeating', async ({
  page,
  context,
  origin,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);

  const colsRes = await context.request.get(`${origin}/api/v1/tasks/columns`);
  const colsBody = (await colsRes.json()) as { items: Array<{ id: string; name: string; role?: string }> };
  const todoID = colsBody.items.find((c) => c.name === 'To Do')!.id;

  const today = localISO(0);

  await post(context, origin, '/tasks', {
    title: 'Pay rent',
    column_id: todoID,
    due_date: today,
  });
  await post(context, origin, '/tasks', {
    title: 'Undated note task',
    column_id: todoID,
  });

  await page.goto('/tasks');
  await expect(page.getByTestId('task-card-T-01')).toBeVisible();

  // Undated task cannot repeat until a due date is set.
  await page.getByTestId('task-card-T-02').dblclick();
  const undatedDialog = page.getByTestId('task-dialog');
  await expect(undatedDialog).toBeVisible();
  await expect(undatedDialog.getByTestId('task-recurrence-frequency')).toBeDisabled();
  await expect(undatedDialog.getByTestId('task-recurrence-due-hint')).toContainText('Set a due date to repeat');
  await undatedDialog.getByTestId('task-dialog-close').click();
  await expect(undatedDialog).toBeHidden();

  // Story 47 & 48: Configure weekly + weekdays, then switch to monthly + "Show 5 days before due".
  await page.getByTestId('task-card-T-01').dblclick();
  const dialog = page.getByTestId('task-dialog');
  await expect(dialog).toBeVisible();

  await dialog.getByTestId('task-recurrence-frequency').selectOption('weekly');
  await expect(dialog.getByTestId('task-recurrence-weekdays')).toBeVisible();
  await dialog.getByTestId('task-recurrence-day-MO').click();
  await dialog.getByTestId('task-recurrence-day-FR').click();

  await expect.poll(async () => {
    const res = await context.request.get(`${origin}/api/v1/tasks/T-01`);
    const body = (await res.json()) as {
      has_recurrence?: boolean;
      recurrence?: { frequency: string; interval: number; weekdays?: string[] };
    };
    return `${body.has_recurrence}|${body.recurrence?.frequency}|${(body.recurrence?.weekdays ?? []).join(',')}`;
  }).toBe('true|weekly|MO,FR');

  // Switch to Monthly and pick "Show 5 days before due".
  await dialog.getByTestId('task-recurrence-frequency').selectOption('monthly');
  await dialog.getByTestId('task-recurrence-show-mode').selectOption('days');
  const showDaysInput = dialog.getByTestId('task-recurrence-show-days');
  await showDaysInput.fill('5');
  await showDaysInput.press('Enter');

  await expect.poll(async () => {
    const res = await context.request.get(`${origin}/api/v1/tasks/T-01`);
    const body = (await res.json()) as {
      recurrence?: { frequency: string; interval: number; show_days_before_due?: number };
    };
    return `${body.recurrence?.frequency}|${body.recurrence?.show_days_before_due}`;
  }).toBe('monthly|5');

  // Footer starts at "Done 0 times".
  await expect(dialog.getByTestId('task-dialog-recurrence-history')).toHaveText('Done 0 times');
  await dialog.getByTestId('task-dialog-close').click();
  await expect(dialog).toBeHidden();

  // Card displays repeat icon in To Do.
  const todoCol = page.getByTestId('tasks-column-to-do');
  await expect(todoCol.getByTestId('task-repeat-T-01')).toBeVisible();

  // Check off T-01 -> moves to Done with "Back <date>", advances due date, and records history.
  await todoCol.getByTestId('task-check-T-01').click();
  const doneCol = page.getByTestId('tasks-column-done');
  await expect(doneCol.getByTestId('task-card-T-01')).toBeVisible();
  await expect(doneCol.getByTestId('task-back-T-01')).toContainText('Back ');

  // Undo check-off -> returns unchecked to To Do and removes completion history entry cleanly!
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(todoCol.getByTestId('task-card-T-01')).toBeVisible();
  await expect.poll(async () => {
    const res = await context.request.get(`${origin}/api/v1/tasks/T-01`);
    const body = (await res.json()) as { completion_count?: number; due_date?: string; return_date?: string };
    return `${body.completion_count ?? 0}|${body.due_date ?? ''}|${body.return_date ?? ''}`;
  }).toBe(`0|${today}|`);

  // Check off again -> opens dialog from Done and verifies "Done 1 time · last on ..." footer + Upcoming Show now.
  await todoCol.getByTestId('task-check-T-01').click();
  await expect(doneCol.getByTestId('task-card-T-01')).toBeVisible();
  await expect(doneCol.getByTestId('task-back-T-01')).toContainText('Back ');
  await expect(page.getByTestId('tasks-side-upcoming-count')).toHaveText('1');

  await doneCol.getByTestId('task-card-T-01').dblclick();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId('task-dialog-recurrence-history')).toContainText('Done 1 time · last on ');
  await expect(dialog.getByTestId('task-dialog-upcoming-hint')).toContainText('Back ');

  // Click Show now inside dialog -> returns unchecked to To Do while keeping history count = 1.
  await dialog.getByTestId('task-dialog-show-now').click();
  await expect(dialog.getByTestId('task-dialog-upcoming-hint')).toHaveCount(0);
  await expect(dialog.getByTestId('task-dialog-recurrence-history')).toContainText('Done 1 time · last on ');

  // Click Stop repeating -> ends series and leaves an ordinary task.
  await dialog.getByTestId('task-recurrence-stop').click();
  await expect(dialog.getByTestId('task-recurrence-frequency')).toHaveValue('none');
  await expect(dialog.getByTestId('task-dialog-recurrence-history')).toHaveCount(0);
  await dialog.getByTestId('task-dialog-close').click();

  await expect(todoCol.getByTestId('task-card-T-01')).toBeVisible();
  await expect(todoCol.getByTestId('task-repeat-T-01')).toHaveCount(0);
});
