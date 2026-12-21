import { type Locator, type Page } from '@playwright/test';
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

async function centerOf(locator: Locator): Promise<{ x: number; y: number; box: { x: number; y: number; width: number; height: number } }> {
  const box = await locator.boundingBox();
  if (!box) throw new Error('Expected element to have a visible bounding box');
  return { x: box.x + box.width / 2, y: box.y + box.height / 2, box };
}

async function dragElementTo(page: Page, source: Locator, targetX: number, targetY: number) {
  const start = await centerOf(source);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + 6, start.y + 6, { steps: 3 });
  await page.mouse.move(targetX, targetY, { steps: 10 });
  await page.evaluate(
    ({ x, y }) => {
      const target = document.elementFromPoint(x, y);
      if (!target) return;
      target.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
    },
    { x: targetX, y: targetY },
  );
  await page.mouse.up();
}

function localISO(offsetDays = 0): string {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

test('Workbench toggle, Ctrl+] shortcut, non-modal layout, Escape close, Mini Calendar navigation, and /tasks Scratchpad-direct mode', async ({
  page,
  context,
  origin,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);

  const colsRes = await context.request.get(origin + '/api/v1/tasks/columns');
  await expect(colsRes).toBeOK();
  const cols = ((await colsRes.json()) as { items: { id: string; name: string; role?: string }[] }).items;
  const todoCol = cols.find((c) => c.name === 'To Do')!;

  await post(context, origin, '/tasks', {
    title: 'Submit expense report',
    column_id: todoCol.id,
    due_date: localISO(0),
  });
  await post(context, origin, '/tasks', {
    title: 'Renew domain',
    column_id: todoCol.id,
    due_date: localISO(-1),
  });

  await page.goto('/calendar?view=month');
  await expect(page.getByRole('button', { name: 'Today', exact: true })).toBeVisible();

  // Header toggle is visible with calm default dot badge and Ctrl+] tooltip.
  const toggle = page.getByTestId('workbench-toggle');
  await expect(toggle).toBeVisible();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByTestId('workbench-toggle-dot')).toBeVisible();
  await expect(page.getByTestId('workbench-toggle-count')).toHaveCount(0);
  await expect(toggle).toHaveAccessibleName('Workbench, tasks due today');
  await expect(page.getByTestId('workbench-drawer')).toHaveCount(0);

  await toggle.hover();
  const workbenchKeys = process.platform === 'darwin' ? ['⌃', ']'] : ['Ctrl', ']'];
  const tip = page.locator('.ui-tooltip').filter({ hasText: 'Workbench' });
  await expect(tip).toBeVisible();
  await expect(tip.locator('kbd')).toHaveText(workbenchKeys);

  // Opening Workbench overlays the right edge below WorkspaceHeader with zero layout shift.
  const mainBefore = (await page.locator('#workspace-main').boundingBox())!;
  await toggle.click();
  const drawer = page.getByTestId('workbench-drawer');
  await expect(drawer).toBeVisible();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');

  const drawerBox = (await drawer.boundingBox())!;
  const mainAfter = (await page.locator('#workspace-main').boundingBox())!;
  expect(drawerBox.y).toBe(56);
  expect(Math.round(drawerBox.x + drawerBox.width)).toBe(1440);
  expect(Math.round(drawerBox.width)).toBe(360);
  expect(mainAfter.width).toBe(mainBefore.width);
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--workbench-offset').trim())).toBe('360px');

  // Mini Calendar mounts with week numbers, today highlight, month navigation, and day click -> /calendar?date=...
  // While already on /calendar?view=month, clicking a day preserves the active Calendar view.
  const miniCal = page.getByTestId('workbench-mini-calendar');
  await expect(miniCal).toBeVisible();
  await expect(miniCal.locator('th.calendar-mini-week-head')).toHaveText('W');
  await expect(miniCal.locator('button[aria-current="date"]')).toHaveCount(1);
  const initialHeading = await miniCal.locator('.calendar-mini-heading strong').textContent();
  await miniCal.getByRole('button', { name: 'Next month in date picker' }).click();
  await expect(miniCal.locator('.calendar-mini-heading strong')).not.toHaveText(initialHeading ?? '');
  const targetDayButton = miniCal.locator('button.calendar-date-button:not([data-outside])').nth(10);
  const targetDate = await targetDayButton.getAttribute('data-date');
  expect(targetDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  await targetDayButton.click();
  await expect(page).toHaveURL(new RegExp(`/calendar\\?.*date=${targetDate}`));
  await expect(page).toHaveURL(/view=month/);

  // Compact tab switcher works on non-/tasks Pillars; /tasks hides Tasks tab and shows Scratchpad directly.
  await expect(page.getByTestId('workbench-tab-tasks')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('workbench-panel-tasks')).toBeVisible();
  await page.getByTestId('workbench-tab-scratchpad').click();
  await expect(page.getByTestId('workbench-tab-scratchpad')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('workbench-panel-scratchpad')).toBeVisible();
  await page.getByTestId('workbench-tab-tasks').click();
  await expect(page.getByTestId('workbench-tab-tasks')).toHaveAttribute('aria-selected', 'true');

  // On desktop /tasks: Workbench toggle stays visible with badge, Tasks tab is hidden, Scratchpad shows directly.
  await page.getByTestId('nav-tasks').click();
  await expect(page).toHaveURL(/\/tasks/);
  await expect(toggle).toBeVisible();
  await expect(page.getByTestId('workbench-toggle-dot')).toBeVisible();
  await expect(drawer).toBeVisible();
  await expect(page.getByTestId('workbench-tab-tasks')).toHaveCount(0);
  await expect(page.getByTestId('workbench-panel-scratchpad')).toBeVisible();

  // Navigating away from /tasks restores the user's preferred Tasks tab.
  await page.getByTestId('nav-contacts').click();
  await expect(page).toHaveURL(/\/contacts/);
  await expect(page.getByTestId('workbench-tab-tasks')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('workbench-panel-tasks')).toBeVisible();

  // Pressing Escape outside Workbench leaves it open; pressing Escape inside Workbench closes it.
  await page.locator('#workspace-main').focus();
  await page.keyboard.press('Escape');
  await expect(drawer).toBeVisible();

  await page.getByTestId('workbench-tab-tasks').focus();
  await page.keyboard.press('Escape');
  await expect(drawer).toHaveCount(0);
  await expect(toggle).toBeFocused();
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--workbench-offset').trim())).toBe('');

  // Ctrl+] toggles Workbench open and closed and restores focus when closing from inside Workbench.
  await page.keyboard.press('Control+BracketRight');
  await expect(drawer).toBeVisible();
  await page.getByTestId('workbench-tab-tasks').focus();
  await expect(page.getByTestId('workbench-tab-tasks')).toBeFocused();
  await page.keyboard.press('Control+BracketRight');
  await expect(drawer).toHaveCount(0);
  await expect(toggle).toBeFocused();

  // Workbench toggle honors Workspace-wide Count and Off badge modes as well.
  await setPreferences(context, origin, { badge_mode: 'count' });
  await page.reload();
  await expect(page.getByTestId('workbench-toggle-count')).toHaveText('2');
  await expect(page.getByTestId('workbench-toggle-dot')).toHaveCount(0);
  await expect(toggle).toHaveAccessibleName('Workbench, 2 tasks due today');

  await setPreferences(context, origin, { badge_mode: 'off' });
  await page.reload();
  await expect(page.getByTestId('workbench-toggle-count')).toHaveCount(0);
  await expect(page.getByTestId('workbench-toggle-dot')).toHaveCount(0);
  await expect(toggle).toHaveAccessibleName('Workbench');
});

test('Workbench resizes via left-edge drag and keyboard, persists across reload, and resets on double-click', async ({
  page,
  context,
  origin,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);
  await page.goto('/contacts');
  await expect(page.getByRole('heading', { level: 1, name: 'Contacts' })).toBeVisible();

  await page.getByTestId('workbench-toggle').click();
  const drawer = page.getByTestId('workbench-drawer');
  const handle = page.getByTestId('workbench-resize-handle');
  await expect(drawer).toBeVisible();
  await expect(handle).toHaveAttribute('role', 'separator');
  await expect(handle).toHaveAttribute('aria-valuenow', '360');

  // Drag left edge 100px to the left -> widens Workbench from 360px to 460px.
  const handleBox = (await handle.boundingBox())!;
  const startX = handleBox.x + handleBox.width / 2;
  const startY = handleBox.y + handleBox.height / 2;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(startX - 100, startY, { steps: 5 });
  await page.mouse.up();

  await expect.poll(async () => Math.round((await drawer.boundingBox())!.width)).toBe(460);
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--workbench-offset').trim())).toBe('460px');

  // Reload and re-open: persisted width restores from localStorage.
  await page.reload();
  await expect(page.getByRole('heading', { level: 1, name: 'Contacts' })).toBeVisible();
  await page.getByTestId('workbench-toggle').click();
  await expect(drawer).toBeVisible();
  await expect.poll(async () => Math.round((await drawer.boundingBox())!.width)).toBe(460);

  // Keyboard resize: ArrowLeft grows (+16), Home clamps to 300, End clamps to 560.
  await handle.focus();
  await page.keyboard.press('ArrowLeft');
  await expect.poll(async () => Math.round((await drawer.boundingBox())!.width)).toBe(476);
  await page.keyboard.press('Home');
  await expect.poll(async () => Math.round((await drawer.boundingBox())!.width)).toBe(300);
  await page.keyboard.press('End');
  await expect.poll(async () => Math.round((await drawer.boundingBox())!.width)).toBe(560);

  // Double-click resets back to default 360px.
  await handle.dblclick();
  await expect.poll(async () => Math.round((await drawer.boundingBox())!.width)).toBe(360);
});

test('docked and minimized Compose shift left by --workbench-offset while expanded Compose sits above Workbench', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await connectSendingAccount(context, origin, fakeMail);
  await page.goto('/mail');
  await expect(page.getByRole('button', { name: 'Compose', exact: true })).toBeVisible();

  // Open docked Mail Compose.
  await page.keyboard.press('c');
  const sheet = page.getByTestId('compose-sheet');
  await expect(sheet).toBeVisible();
  const dockedBefore = (await sheet.boundingBox())!;
  expect(Math.round(dockedBefore.x + dockedBefore.width)).toBe(1440 - 16);

  // Open Workbench: docked Compose shifts left cleanly with zero overlap.
  await page.getByTestId('workbench-toggle').click();
  const drawer = page.getByTestId('workbench-drawer');
  await expect(drawer).toBeVisible();

  const drawerBox = (await drawer.boundingBox())!;
  const dockedAfter = (await sheet.boundingBox())!;
  expect(Math.round(dockedAfter.x + dockedAfter.width)).toBe(Math.round(drawerBox.x - 16));
  expect(dockedAfter.x + dockedAfter.width).toBeLessThanOrEqual(drawerBox.x);

  // Minimized Compose also clears Workbench cleanly.
  await sheet.getByRole('button', { name: 'Minimize', exact: true }).click();
  await expect(sheet).toHaveAttribute('data-view', 'minimized');
  const minimizedBox = (await sheet.boundingBox())!;
  expect(minimizedBox.x + minimizedBox.width).toBeLessThanOrEqual(drawerBox.x);

  // Expanded Compose stays centered modal (inset: 2rem) and sits above Workbench in the top layer.
  await sheet.getByRole('button', { name: 'Restore', exact: true }).click();
  await sheet.getByRole('button', { name: 'Expand', exact: true }).click();
  await expect(sheet).toHaveAttribute('data-view', 'expanded');
  const expandedBox = (await sheet.boundingBox())!;
  expect(expandedBox.x + expandedBox.width).toBeGreaterThan(drawerBox.x);

  const topAtOverlap = await page.evaluate(
    ({ x, y }) => {
      const stack = document.elementsFromPoint(x, y);
      const composeIdx = stack.findIndex((el) => el.closest('[data-testid="compose-sheet"]'));
      const workbenchIdx = stack.findIndex((el) => el.closest('[data-testid="workbench-drawer"]'));
      return { composeIdx, workbenchIdx };
    },
    { x: Math.round(drawerBox.x + 24), y: Math.round(expandedBox.y + expandedBox.height / 2) },
  );
  expect(topAtOverlap.composeIdx).toBeGreaterThanOrEqual(0);
  if (topAtOverlap.workbenchIdx >= 0) {
    expect(topAtOverlap.composeIdx).toBeLessThan(topAtOverlap.workbenchIdx);
  }
});

test('keyboard isolation blocks j/k/e/#/Delete on background Mail and Tasks while focus is inside Workbench', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, { mail_conversation_grouping: false });

  await fakeMail.deliverMessage({
    from: 'Rowan Park <rowan@grove.example>',
    to: [fakeMail.username],
    subject: 'First message',
    body: 'First body.',
    headers: { 'Message-ID': '<wb-iso-1@grove.example>' },
    date: hoursAgo(1),
  });
  await fakeMail.deliverMessage({
    from: 'Rowan Park <rowan@grove.example>',
    to: [fakeMail.username],
    subject: 'Second message',
    body: 'Second body.',
    headers: { 'Message-ID': '<wb-iso-2@grove.example>' },
    date: hoursAgo(2),
  });
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  const colsRes = await context.request.get(origin + '/api/v1/tasks/columns');
  await expect(colsRes).toBeOK();
  const cols = ((await colsRes.json()) as { items: { id: string; name: string }[] }).items;
  const todoCol = cols.find((c) => c.name === 'To Do')!;
  const taskOne = (await post(context, origin, '/tasks', { title: 'Keep task alpha', column_id: todoCol.id })) as { ref: string };
  const taskTwo = (await post(context, origin, '/tasks', { title: 'Keep task beta', column_id: todoCol.id })) as { ref: string };

  // Mail isolation: focus inside Workbench blocks j/k/e/# from acting on Inbox messages.
  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  const rows = listPane.locator('.mail-message-row');
  const openRow = listPane.locator('.mail-message-row[aria-current="true"]');
  await expect(rows).toHaveCount(2);
  await rows.first().click();
  await expect(openRow).toContainText('First message');

  await page.getByTestId('workbench-toggle').click();
  await expect(page.getByTestId('workbench-drawer')).toBeVisible();
  await page.getByTestId('workbench-tab-tasks').focus();

  for (const key of ['j', 'k', 'e', '#']) {
    await page.keyboard.press(key);
  }
  await expect(rows).toHaveCount(2);
  await expect(openRow).toContainText('First message');

  // Moving focus back into Mail while Workbench stays open restores Mail shortcuts immediately.
  await rows.first().click();
  await page.keyboard.press('j');
  await expect(openRow).toContainText('Second message');
  await expect(page.getByTestId('workbench-drawer')).toBeVisible();

  // Tasks isolation: focus inside Workbench blocks j/k/e/#/Delete from acting on /tasks cards.
  await page.getByTestId('nav-tasks').click();
  const cardOne = page.getByTestId(`task-card-${taskOne.ref}`);
  const cardTwo = page.getByTestId(`task-card-${taskTwo.ref}`);
  await expect(cardOne).toBeVisible();
  await expect(cardTwo).toBeVisible();
  await cardOne.focus();

  const workbenchClose = page.getByTestId('workbench-close');
  await workbenchClose.focus();
  await expect(workbenchClose).toBeFocused();
  for (const key of ['j', 'k', 'e', '#', 'Delete']) {
    await page.keyboard.press(key);
  }
  await expect(workbenchClose).toBeFocused();
  await expect(cardOne).toBeVisible();
  await expect(cardTwo).toBeVisible();

  // Moving focus back into /tasks while Workbench stays open restores Tasks shortcuts immediately.
  await cardOne.focus();
  await page.keyboard.press('j');
  await expect(cardTwo).toBeFocused();
  await expect(page.getByTestId('workbench-drawer')).toBeVisible();
});

test('mobile (<768px) hides Workbench toggle and drawer and shows grouped list view on /tasks', async ({
  page,
  context,
  origin,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await post(context, origin, '/auth/setup', admin);

  const colsRes = await context.request.get(origin + '/api/v1/tasks/columns');
  await expect(colsRes).toBeOK();
  const cols = ((await colsRes.json()) as { items: { id: string; name: string }[] }).items;
  const todoCol = cols.find((c) => c.name === 'To Do')!;
  const task = (await post(context, origin, '/tasks', { title: 'Mobile list item', column_id: todoCol.id })) as { ref: string };

  await page.goto('/calendar');
  await expect(page.getByRole('button', { name: 'Today', exact: true })).toBeVisible();
  await expect(page.getByTestId('workbench-toggle')).toBeHidden();
  await page.keyboard.press('Control+BracketRight');
  await expect(page.getByTestId('workbench-drawer')).toHaveCount(0);

  // /tasks on mobile forces grouped list view.
  await page.goto('/tasks');
  await expect(page.getByTestId('workbench-toggle')).toBeHidden();
  await expect(page.getByTestId('tasks-list')).toBeVisible();
  await expect(page.getByTestId(`tasks-row-${task.ref}`)).toBeVisible();
  await page.keyboard.press('Control+BracketRight');
  await expect(page.getByTestId('workbench-drawer')).toHaveCount(0);
});

test('Workbench lazy-loads TaskDialogHost without opening drawer and supports baseline Inbox quick-add and task open', async ({
  page,
  context,
  origin,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, { calendar_timezone: 'UTC' });

  const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Work' });
  const icalendar = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Test//EN',
    'BEGIN:VEVENT',
    'UID:wb-lazy-dialog@example.test',
    'DTSTAMP:20261206T000000Z',
    'DTSTART:20261215T170000Z',
    'DTEND:20261215T180000Z',
    'SUMMARY:Architecture Sync',
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ].join('\r\n');
  const event = await post<{ id: string }>(context, origin, '/calendar/events', {
    calendar_id: calendar.id,
    icalendar,
  });

  const linkedTask = await post<{ id: string; ref: string }>(context, origin, '/tasks', {
    title: 'Draft ADR outline',
    links: [{ kind: 'event', target_id: event.id }],
  });

  // Fresh page load on Calendar with Workbench closed: clicking a linked task
  // lazy-loads TaskDialogHost and opens the Task dialog without forcing Workbench open.
  await page.goto('/calendar?view=agenda&date=2026-12-15');
  await expect(page.getByTestId('workbench-drawer')).toHaveCount(0);
  await expect(page.getByTestId('task-dialog')).toHaveCount(0);

  await page.getByRole('button', { name: 'Architecture Sync', exact: true }).click();
  const eventPopover = page.getByTestId('calendar-event-popover');
  await expect(eventPopover).toBeVisible();
  const eventLinked = eventPopover.getByTestId('calendar-event-linked-tasks');
  await expect(eventLinked.getByTestId(`linked-task-row-${linkedTask.ref}`)).toContainText('Draft ADR outline');

  await eventLinked.getByTestId(`linked-task-open-${linkedTask.ref}`).click();
  const dialog = page.getByTestId('task-dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId('task-dialog-title')).toHaveValue('Draft ADR outline');
  await expect(dialog.getByTestId(`task-link-event-${event.id}`)).toContainText('Architecture Sync');
  await expect(page).toHaveURL(/\/calendar/);
  await expect(page.getByTestId('workbench-drawer')).toHaveCount(0);

  await page.keyboard.press('Escape');
  await expect(dialog).not.toBeVisible();

  // Opening Workbench shows grouped Columns with inline Inbox quick-add and active tasks list.
  await page.getByTestId('workbench-toggle').click();
  await expect(page.getByTestId('workbench-drawer')).toBeVisible();
  await page.getByTestId('workbench-section-add-inbox').click();
  const quickAdd = page.getByTestId('workbench-quick-add');
  await expect(quickAdd).toBeVisible();
  await expect(quickAdd).toBeFocused();
  await quickAdd.fill('Buy stamps');
  await quickAdd.press('Enter');
  await expect(page.getByTestId('workbench-section-inbox')).toContainText('Buy stamps');
  await expect(page.locator('.toast-viewport')).toContainText(/Added to Inbox · T-\d+/);

  await page.getByTestId(`workbench-task-open-${linkedTask.ref}`).click();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId('task-dialog-title')).toHaveValue('Draft ADR outline');
  await dialog.getByTestId('task-dialog-close').click();
  await expect(dialog).not.toBeVisible();
});

test('Workbench Tasks panel: grouped Columns (Done excluded), collapsible sections, and per-section quick-add', async ({
  page,
  context,
  origin,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);

  const colsRes = await context.request.get(origin + '/api/v1/tasks/columns');
  await expect(colsRes).toBeOK();
  const cols = ((await colsRes.json()) as { items: { id: string; name: string; role?: string }[] }).items;
  const inboxCol = cols.find((c) => c.role === 'inbox')!;
  const todoCol = cols.find((c) => c.name === 'To Do')!;
  const doneCol = cols.find((c) => c.role === 'done')!;
  const customCol = await post<{ id: string; name: string }>(context, origin, '/tasks/columns', {
    name: 'Review',
    before_id: doneCol.id,
  });

  const inboxTask = await post<{ id: string; ref: string }>(context, origin, '/tasks', {
    title: 'Triage intake',
    column_id: inboxCol.id,
  });
  const todoTask = await post<{ id: string; ref: string }>(context, origin, '/tasks', {
    title: 'Write release notes',
    column_id: todoCol.id,
  });
  const customTask = await post<{ id: string; ref: string }>(context, origin, '/tasks', {
    title: 'Check PR feedback',
    column_id: customCol.id,
  });
  const doneTask = await post<{ id: string; ref: string }>(context, origin, '/tasks', {
    title: 'Shipped milestone',
    column_id: doneCol.id,
  });

  await page.goto('/contacts');
  await expect(page.getByRole('heading', { level: 1, name: 'Contacts' })).toBeVisible();

  await page.getByTestId('workbench-toggle').click();
  await expect(page.getByTestId('workbench-tasks-panel')).toBeVisible();

  // Default Columns scope lists all active non-Done columns in order and excludes Done.
  await expect(page.getByTestId('workbench-section-review')).toBeVisible();
  const sectionTestIDs = await page
    .locator('[data-testid^="workbench-section-"].workbench-task-section')
    .evaluateAll((els) => els.map((el) => el.getAttribute('data-testid')));
  expect(sectionTestIDs).toEqual([
    'workbench-section-inbox',
    'workbench-section-to-do',
    'workbench-section-in-progress',
    'workbench-section-review',
  ]);
  await expect(page.getByTestId('workbench-section-done')).toHaveCount(0);
  await expect(page.getByTestId(`workbench-task-row-${doneTask.ref}`)).toHaveCount(0);

  await expect(page.getByTestId('workbench-section-inbox')).toContainText('Triage intake');
  await expect(page.getByTestId('workbench-section-to-do')).toContainText('Write release notes');
  await expect(page.getByTestId('workbench-section-review')).toContainText('Check PR feedback');
  await expect(page.getByTestId(`workbench-task-row-${inboxTask.ref}`)).toBeVisible();
  await expect(page.getByTestId(`workbench-task-row-${customTask.ref}`)).toBeVisible();

  // Collapsible section headers toggle visibility cleanly.
  const todoToggle = page.getByTestId('workbench-section-toggle-to-do');
  await expect(todoToggle).toHaveAttribute('aria-expanded', 'true');
  await todoToggle.click();
  await expect(todoToggle).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByTestId(`workbench-task-row-${todoTask.ref}`)).toHaveCount(0);
  await todoToggle.click();
  await expect(todoToggle).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByTestId(`workbench-task-row-${todoTask.ref}`)).toBeVisible();

  // Per-section quick-add under In Progress creates directly into In Progress with #tag & natural date.
  await page.getByTestId('workbench-section-add-in-progress').click();
  const inProgressInput = page.getByTestId('workbench-quick-add-in-progress');
  await expect(inProgressInput).toBeVisible();
  await expect(inProgressInput).toBeFocused();
  await inProgressInput.fill('Deploy canary tomorrow #ops');
  await inProgressInput.press('Enter');

  const inProgressSection = page.getByTestId('workbench-section-in-progress');
  await expect(inProgressSection).toContainText('Deploy canary');
  await expect(page.getByTestId('workbench-section-count-in-progress')).toHaveText('1');

  const toast = page.getByTestId('toast').filter({ hasText: /Added to In Progress · T-\d+/ });
  await expect(toast).toBeVisible();

  // Escape inside inline quick-add closes only the quick-add and keeps Workbench open.
  await inProgressInput.press('Escape');
  await expect(inProgressInput).toHaveCount(0);
  await expect(page.getByTestId('workbench-drawer')).toBeVisible();
  await expect(page.getByTestId('workbench-section-add-in-progress')).toBeFocused();

  // Toast Open action opens the created task with its parsed tag and due date.
  await toast.getByRole('button', { name: 'Open' }).click();
  const dialog = page.getByTestId('task-dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId('task-dialog-title')).toHaveValue('Deploy canary');
  await expect(dialog).toContainText('#ops');
  await dialog.getByTestId('task-dialog-close').click();
  await expect(dialog).not.toBeVisible();
});

test('Workbench Tasks filter popover: Column multi-select, Today/Upcoming scopes, #tag OR pills, Reset & account-synced persistence across reload', async ({
  page,
  context,
  origin,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);

  const colsRes = await context.request.get(origin + '/api/v1/tasks/columns');
  await expect(colsRes).toBeOK();
  const cols = ((await colsRes.json()) as { items: { id: string; name: string; role?: string }[] }).items;
  const inboxCol = cols.find((c) => c.role === 'inbox')!;
  const todoCol = cols.find((c) => c.name === 'To Do')!;
  const inProgressCol = cols.find((c) => c.name === 'In Progress')!;

  const workInbox = await post<{ id: string; ref: string }>(context, origin, '/tasks', {
    title: 'Quarterly roadmap',
    column_id: inboxCol.id,
    tags: ['work'],
    due_date: localISO(0),
  });
  const homeTodo = await post<{ id: string; ref: string }>(context, origin, '/tasks', {
    title: 'Fix porch light',
    column_id: todoCol.id,
    tags: ['home'],
    due_date: localISO(-1),
  });
  const untaggedInProgress = await post<{ id: string; ref: string }>(context, origin, '/tasks', {
    title: 'Untagged workstream',
    column_id: inProgressCol.id,
    due_date: localISO(0),
  });
  const upcomingWork = await post<{ id: string; ref: string }>(context, origin, '/tasks', {
    title: 'Prepare board deck',
    column_id: todoCol.id,
    tags: ['work'],
    start_date: localISO(2),
    due_date: localISO(4),
  });
  const upcomingUntagged = await post<{ id: string; ref: string }>(context, origin, '/tasks', {
    title: 'Water plants later',
    column_id: inboxCol.id,
    start_date: localISO(3),
  });

  await page.goto('/contacts');
  await page.getByTestId('workbench-toggle').click();
  await expect(page.getByTestId('workbench-tasks-panel')).toBeVisible();

  // Initially default state: "All tasks" header, no active-filter dot, Reset disabled.
  await expect(page.getByTestId('workbench-tasks-scope-label')).toHaveText('All tasks');
  await expect(page.getByTestId('workbench-tasks-filter-dot')).toHaveCount(0);
  await page.getByTestId('workbench-tasks-filter-trigger').click();
  const popover = page.getByTestId('workbench-tasks-filter-popover');
  await expect(popover).toBeVisible();
  await expect(popover.getByTestId('workbench-filter-scope-columns')).toHaveText('All');
  await expect(popover.locator('[data-testid="workbench-filter-columns"] legend')).toHaveText('Stages');
  await expect(popover.getByTestId('workbench-tasks-filter-reset')).toBeDisabled();

  // Uncheck In Progress and select #work + #home OR pills.
  const prefSave1 = page.waitForResponse(
    (r) => r.url().endsWith('/api/v1/me/preferences') && r.request().method() === 'PATCH' && r.ok(),
  );
  await popover.getByTestId('workbench-filter-col-in-progress').uncheck();
  await prefSave1;
  await expect(page.getByTestId('workbench-section-in-progress')).toHaveCount(0);
  await expect(page.locator('.workbench-tasks-scope-meta')).toHaveText('2 of 3 stages');

  const prefSave2 = page.waitForResponse(
    (r) => r.url().endsWith('/api/v1/me/preferences') && r.request().method() === 'PATCH' && r.ok(),
  );
  await popover.getByTestId('workbench-filter-tag-work').click();
  await prefSave2;
  await expect(page.getByTestId(`workbench-task-row-${workInbox.ref}`)).toBeVisible();
  await expect(page.getByTestId(`workbench-task-row-${homeTodo.ref}`)).toHaveCount(0);

  const prefSave3 = page.waitForResponse(
    (r) => r.url().endsWith('/api/v1/me/preferences') && r.request().method() === 'PATCH' && r.ok(),
  );
  await popover.getByTestId('workbench-filter-tag-home').click();
  await prefSave3;

  // OR semantics: both #work and #home tasks show; untagged hidden.
  await expect(page.getByTestId(`workbench-task-row-${workInbox.ref}`)).toBeVisible();
  await expect(page.getByTestId(`workbench-task-row-${homeTodo.ref}`)).toBeVisible();
  await expect(page.getByTestId(`workbench-task-row-${untaggedInProgress.ref}`)).toHaveCount(0);
  await expect(page.getByTestId('workbench-tasks-filter-dot')).toBeVisible();

  // Pressing Escape closes only the filter popover and keeps Workbench open.
  await page.keyboard.press('Escape');
  await expect(popover).toHaveCount(0);
  await expect(page.getByTestId('workbench-drawer')).toBeVisible();

  // Reload: Column and Tag selections persist via account-synced preferences.
  await page.reload();
  await expect(page.getByRole('heading', { level: 1, name: 'Contacts' })).toBeVisible();
  await page.getByTestId('workbench-toggle').click();
  await expect(page.getByTestId('workbench-tasks-filter-dot')).toBeVisible();
  await expect(page.getByTestId('workbench-section-in-progress')).toHaveCount(0);
  await expect(page.getByTestId('workbench-active-tags')).toContainText('#work');
  await expect(page.getByTestId('workbench-active-tags')).toContainText('#home');
  await expect(page.getByTestId(`workbench-task-row-${workInbox.ref}`)).toBeVisible();
  await expect(page.getByTestId(`workbench-task-row-${homeTodo.ref}`)).toBeVisible();

  // Switch to Today scope: shows Overdue (#home) and Today (#work), excludes untagged Today task.
  await page.getByTestId('workbench-tasks-filter-trigger').click();
  await expect(popover).toBeVisible();
  const prefToday = page.waitForResponse(
    (r) => r.url().endsWith('/api/v1/me/preferences') && r.request().method() === 'PATCH' && r.ok(),
  );
  await popover.getByTestId('workbench-filter-scope-today').click();
  await prefToday;
  await expect(page.getByTestId('workbench-today-overdue')).toContainText('Fix porch light');
  await expect(page.getByTestId('workbench-today-due')).toContainText('Quarterly roadmap');
  await expect(page.getByTestId(`workbench-task-row-${untaggedInProgress.ref}`)).toHaveCount(0);

  // External + New -> New task while in Today scope opens & focuses Inbox quick-add without clobbering Today scope.
  await page.keyboard.press('Escape');
  await page.getByTestId('header-new-chevron').click();
  await page.getByTestId('header-new-menu').getByRole('menuitem', { name: 'New task', exact: true }).click();
  const bannerQuickAdd = page.getByTestId('workbench-quick-add');
  await expect(bannerQuickAdd).toBeVisible();
  await expect(bannerQuickAdd).toBeFocused();
  await bannerQuickAdd.fill('Quick capture from Today');
  await bannerQuickAdd.press('Enter');
  await expect(page.locator('.toast-viewport')).toContainText(/Added to Inbox · T-\d+/);
  await bannerQuickAdd.press('Escape');
  await expect(page.getByTestId('workbench-tasks-scope-label')).toHaveText('Today');

  // Switch to Upcoming scope and verify reload persistence + tag filter.
  await page.getByTestId('workbench-tasks-filter-trigger').click();
  const prefUpcoming = page.waitForResponse(
    (r) => r.url().endsWith('/api/v1/me/preferences') && r.request().method() === 'PATCH' && r.ok(),
  );
  await popover.getByTestId('workbench-filter-scope-upcoming').click();
  await prefUpcoming;
  await expect(page.getByTestId(`workbench-task-row-${upcomingWork.ref}`)).toBeVisible();
  await expect(page.getByTestId(`workbench-task-row-${upcomingUntagged.ref}`)).toHaveCount(0);

  await page.reload();
  await page.getByTestId('workbench-toggle').click();
  await expect(page.getByTestId('workbench-tasks-scope-label')).toHaveText('Upcoming');
  await expect(page.getByTestId(`workbench-task-row-${upcomingWork.ref}`)).toBeVisible();

  // Reset restores default All tasks scope with all active columns and clears tags & indicator dot.
  await page.getByTestId('workbench-tasks-filter-trigger').click();
  const prefReset = page.waitForResponse(
    (r) => r.url().endsWith('/api/v1/me/preferences') && r.request().method() === 'PATCH' && r.ok(),
  );
  await popover.getByTestId('workbench-tasks-filter-reset').click();
  await prefReset;
  await expect(page.getByTestId('workbench-tasks-scope-label')).toHaveText('All tasks');
  await expect(page.getByTestId('workbench-tasks-filter-dot')).toHaveCount(0);
  await expect(page.getByTestId('workbench-section-inbox')).toBeVisible();
  await expect(page.getByTestId('workbench-section-to-do')).toBeVisible();
  await expect(page.getByTestId('workbench-section-in-progress')).toBeVisible();
  await expect(page.getByTestId(`workbench-task-row-${untaggedInProgress.ref}`)).toBeVisible();
});

test('Workbench Tasks drag-and-drop moves tasks across Columns (including collapsed headers) and reorders within a section', async ({
  page,
  context,
  origin,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);

  const colsRes = await context.request.get(origin + '/api/v1/tasks/columns');
  await expect(colsRes).toBeOK();
  const cols = ((await colsRes.json()) as { items: { id: string; name: string; role?: string }[] }).items;
  const inboxCol = cols.find((c) => c.role === 'inbox')!;
  const todoCol = cols.find((c) => c.name === 'To Do')!;

  // New tasks prepend to the top of their Column.
  const inboxBottom = await post<{ id: string; ref: string }>(context, origin, '/tasks', {
    title: 'Inbox second',
    column_id: inboxCol.id,
  });
  const inboxTop = await post<{ id: string; ref: string }>(context, origin, '/tasks', {
    title: 'Inbox first',
    column_id: inboxCol.id,
  });
  const todoExisting = await post<{ id: string; ref: string }>(context, origin, '/tasks', {
    title: 'Todo anchor',
    column_id: todoCol.id,
  });

  await page.goto('/contacts');
  await page.getByTestId('workbench-toggle').click();

  const inboxSection = page.getByTestId('workbench-section-inbox');
  const todoSection = page.getByTestId('workbench-section-to-do');
  const inProgressToggle = page.getByTestId('workbench-section-toggle-in-progress');

  await expect(inboxSection.locator('.workbench-task-row')).toHaveCount(2);
  await expect(todoSection.locator('.workbench-task-row')).toHaveCount(1);

  // 1. Reorder within Inbox: drag top task below bottom task.
  const topRow = inboxSection.getByTestId(`workbench-task-row-${inboxTop.ref}`);
  const bottomRow = inboxSection.getByTestId(`workbench-task-row-${inboxBottom.ref}`);
  const bottomBox = (await centerOf(bottomRow)).box;
  const reorderResp = page.waitForResponse(
    (r) => r.url().includes(`/api/v1/tasks/${inboxTop.id}/move`) && r.request().method() === 'POST' && r.ok(),
  );
  await dragElementTo(page, topRow, bottomBox.x + bottomBox.width / 2, bottomBox.y + bottomBox.height - 2);
  await reorderResp;

  await expect(inboxSection.locator('.workbench-task-row')).toHaveCount(2);
  await expect
    .poll(async () =>
      inboxSection
        .locator('.workbench-task-row')
        .evaluateAll((els) => els.map((el) => el.getAttribute('data-task-ref'))),
    )
    .toEqual([inboxBottom.ref, inboxTop.ref]);

  // 2. Drag across sections from Inbox into To Do (above Todo anchor).
  const todoRow = todoSection.getByTestId(`workbench-task-row-${todoExisting.ref}`);
  const todoBox = (await centerOf(todoRow)).box;
  const crossColResp = page.waitForResponse(
    (r) => r.url().includes(`/api/v1/tasks/${inboxBottom.id}/move`) && r.request().method() === 'POST' && r.ok(),
  );
  await dragElementTo(
    page,
    inboxSection.getByTestId(`workbench-task-row-${inboxBottom.ref}`),
    todoBox.x + todoBox.width / 2,
    todoBox.y + 4,
  );
  await crossColResp;

  await expect(inboxSection.locator('.workbench-task-row')).toHaveCount(1);
  await expect
    .poll(async () =>
      todoSection
        .locator('.workbench-task-row')
        .evaluateAll((els) => els.map((el) => el.getAttribute('data-task-ref'))),
    )
    .toEqual([inboxBottom.ref, todoExisting.ref]);

  // 3. Drag onto a collapsed section header (In Progress) to move Columns.
  await inProgressToggle.click();
  await expect(inProgressToggle).toHaveAttribute('aria-expanded', 'false');
  const inProgressHeaderCenter = await centerOf(inProgressToggle);
  const collapsedMoveResp = page.waitForResponse(
    (r) => r.url().includes(`/api/v1/tasks/${inboxTop.id}/move`) && r.request().method() === 'POST' && r.ok(),
  );
  await dragElementTo(
    page,
    inboxSection.getByTestId(`workbench-task-row-${inboxTop.ref}`),
    inProgressHeaderCenter.x,
    inProgressHeaderCenter.y,
  );
  await collapsedMoveResp;

  await expect(page.getByTestId('workbench-section-count-in-progress')).toHaveText('1');
  await inProgressToggle.click();
  await expect(page.getByTestId('workbench-section-in-progress')).toContainText('Inbox first');

  // Verify persisted order & columns after reload.
  await page.reload();
  await page.getByTestId('workbench-toggle').click();
  await expect(page.getByTestId('workbench-section-in-progress')).toContainText('Inbox first');
  await expect(page.getByTestId('workbench-section-inbox').locator('.workbench-task-row')).toHaveCount(0);
  await expect
    .poll(async () =>
      page
        .getByTestId('workbench-section-to-do')
        .locator('.workbench-task-row')
        .evaluateAll((els) => els.map((el) => el.getAttribute('data-task-ref'))),
    )
    .toEqual([inboxBottom.ref, todoExisting.ref]);
});

test.describe('Workbench cross-pillar Task hosts on phones (< 768px)', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test('handles phone header quick-add capture and lazy-loaded full-viewport TaskDialogHost from Calendar', async ({
    page,
    context,
    origin,
  }) => {
    await post(context, origin, '/auth/setup', admin);
    await setPreferences(context, origin, { calendar_timezone: 'UTC' });

    const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Work' });
    const icalendar = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Test//EN',
      'BEGIN:VEVENT',
      'UID:wb-phone-dialog-layout@example.test',
      'DTSTAMP:20261206T000000Z',
      'DTSTART:20261215T170000Z',
      'DTEND:20261215T180000Z',
      'SUMMARY:Mobile Kickoff',
      'END:VEVENT',
      'END:VCALENDAR',
      '',
    ].join('\r\n');
    const event = await post<{ id: string }>(context, origin, '/calendar/events', {
      calendar_id: calendar.id,
      icalendar,
    });

    const linkedTask = await post<{ id: string; ref: string }>(context, origin, '/tasks', {
      title: 'Confirm launch checklist',
      links: [{ kind: 'event', target_id: event.id }],
    });

    await page.goto('/calendar?view=agenda&date=2026-12-15');
    await expect(page.getByTestId('workbench-drawer')).toHaveCount(0);
    await expect(page.getByTestId('task-dialog')).toHaveCount(0);

    await page.getByRole('button', { name: 'Mobile Kickoff', exact: true }).click();
    const eventLinked = page.getByTestId('calendar-event-linked-tasks');
    await expect(eventLinked.getByTestId(`linked-task-row-${linkedTask.ref}`)).toContainText('Confirm launch checklist');

    await eventLinked.getByTestId(`linked-task-open-${linkedTask.ref}`).click();
    const dialog = page.getByTestId('task-dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId('task-dialog-title')).toHaveValue('Confirm launch checklist');
    await expect(page).toHaveURL(/\/calendar/);

    await expect
      .poll(async () => {
        const dialogBox = await dialog.boundingBox();
        const mainBox = await dialog.locator('.task-dialog-main').boundingBox();
        const fieldsBox = await dialog.locator('.task-dialog-fields').boundingBox();
        if (!dialogBox || !mainBox || !fieldsBox) return null;
        const docScrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
        const dialogFitsWidth = await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1);
        return {
          x: Math.round(dialogBox.x),
          y: Math.round(dialogBox.y),
          width: Math.round(dialogBox.width),
          height: Math.round(dialogBox.height),
          stacked: fieldsBox.y >= mainBox.y + mainBox.height - 1,
          aligned: Math.abs(fieldsBox.x - mainBox.x) <= 2,
          docFitsViewport: docScrollWidth <= 390,
          dialogFitsWidth,
        };
      })
      .toEqual({
        x: 0,
        y: 0,
        width: 390,
        height: 844,
        stacked: true,
        aligned: true,
        docFitsViewport: true,
        dialogFitsWidth: true,
      });

    await dialog.getByTestId('task-dialog-close').click();
    await expect(dialog).not.toBeVisible();
    await expect(page).toHaveURL(/\/calendar/);

    // Quick-add capture also works from the header + menu over Calendar.
    await expect(page.getByTestId('workbench-toggle')).toBeHidden();
    await page.getByTestId('header-new-chevron').tap();
    await page.getByTestId('header-new-menu').getByRole('menuitem', { name: 'New task', exact: true }).click();
    const phoneQuickAdd = page.getByTestId('task-phone-quick-add');
    await expect(phoneQuickAdd).toBeVisible();
    await page.getByTestId('task-phone-quick-add-input').fill('Pick up groceries tomorrow');
    await page.getByTestId('task-phone-quick-add-submit').click();
    await expect(phoneQuickAdd).not.toBeVisible();
    await expect(page.locator('.toast-viewport')).toContainText(/Added to Inbox · T-02/);
    const tasksRes = await context.request.get(origin + '/api/v1/tasks?view=board');
    await expect(tasksRes).toBeOK();
    const tasksData = (await tasksRes.json()) as { items: { title: string; due_date?: string }[] };
    const utcTomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    expect(tasksData.items).toEqual(
      expect.arrayContaining([expect.objectContaining({ title: 'Pick up groceries', due_date: utcTomorrow })]),
    );
  });
});

test.describe('Workbench landscape touch phone guard (844×390)', () => {
  test.use({ viewport: { width: 844, height: 390 }, hasTouch: true });

  test('never renders Workbench toggle or drawer on landscape touch phones and routes quick-add to phone capture', async ({
    page,
    context,
    origin,
  }) => {
    await post(context, origin, '/auth/setup', admin);
    const meRes = await context.request.get(origin + '/api/v1/me');
    await expect(meRes).toBeOK();
    const me = (await meRes.json()) as { id: string };

    // Pre-seed pinned-open Workbench storage as if the user had Workbench docked on desktop.
    await page.addInitScript((userID: string) => {
      localStorage.setItem(`outpost:workbench-pinned:${userID}`, '1');
      localStorage.setItem(`outpost:workbench-pinned-open:${userID}`, '1');
    }, me.id);

    await page.goto('/calendar');
    await expect(page.getByRole('button', { name: 'Today', exact: true })).toBeVisible();
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.surface)).toBe('phone');

    // Workbench toggle is hidden and drawer never renders, even with persisted pinned-open state.
    await expect(page.getByTestId('workbench-toggle')).toBeHidden();
    await expect(page.getByTestId('workbench-drawer')).toHaveCount(0);
    expect(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--workbench-offset').trim())).toBe('');
    expect(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--workbench-docked-offset').trim())).toBe('');

    // Keyboard toggle shortcut is a no-op on landscape touch phones.
    await page.keyboard.press('Control+BracketRight');
    await expect(page.getByTestId('workbench-drawer')).toHaveCount(0);

    // + New -> New task routes to phone quick-add instead of desktop Workbench drawer.
    await page.getByTestId('header-new-chevron').tap();
    const createMenu = page.getByTestId('header-new-menu');
    await expect(createMenu).toBeVisible();
    await expect(createMenu).toHaveAttribute('data-phone-form', 'sheet');
    await createMenu.getByRole('menuitem', { name: 'New task', exact: true }).tap();
    const phoneQuickAdd = page.getByTestId('task-phone-quick-add');
    await expect(phoneQuickAdd).toBeVisible();
    await expect(page.getByTestId('workbench-drawer')).toHaveCount(0);
    await phoneQuickAdd.getByRole('button', { name: 'Close', exact: true }).tap();
    await expect(phoneQuickAdd).not.toBeVisible();
  });
});

test('Workbench Scratchpad uses private on-disk storage, exposes rich-text toolbar, flushes on close, and syncs same-tab and cross-tab with Notes -> Scratchpad without 412 conflicts', async ({
  page,
  context,
  origin,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);

  const conflicts: string[] = [];
  page.on('response', (res) => {
    if (res.url().includes('/api/v1/notes/') && res.status() === 412) {
      conflicts.push(`${res.request().method()} ${res.url()}`);
    }
  });

  // On desktop /tasks, opening Workbench opens Scratchpad directly (Tasks tab hidden)
  // via GET /api/v1/notes/scratchpad without creating any Drive file in Notes/.
  await page.goto('/tasks');
  await expect(page.getByTestId('workbench-toggle')).toBeVisible();

  const openScratchpadResp = page.waitForResponse(
    (r) => r.url().endsWith('/api/v1/notes/scratchpad') && r.request().method() === 'GET' && r.ok(),
  );
  await page.getByTestId('workbench-toggle').click();
  await openScratchpadResp;

  await expect(page.getByTestId('workbench-tab-tasks')).toHaveCount(0);
  await expect(page.getByTestId('workbench-panel-scratchpad')).toBeVisible();
  const wbPanel = page.getByTestId('workbench-scratchpad');
  const wbEditor = page.getByTestId('workbench-scratchpad-editor').locator('.cm-content');
  await expect(wbEditor).toBeVisible();

  // Full Notes rich-text formatting toolbar (Aa, Bold, Italic, Checklist, Link) is present and works.
  const wbFormatBar = wbPanel.getByTestId('notes-format-bar');
  await expect(wbFormatBar).toBeVisible();
  await expect(wbFormatBar.getByRole('button', { name: 'Text style' })).toBeVisible();
  await expect(wbFormatBar.getByRole('button', { name: 'Bold' })).toBeVisible();
  await expect(wbFormatBar.getByRole('button', { name: 'Italic' })).toBeVisible();
  await expect(wbFormatBar.getByRole('button', { name: 'Checklist' })).toBeVisible();
  await expect(wbFormatBar.getByRole('button', { name: 'Link' })).toBeVisible();

  // Type, apply Checklist formatting via toolbar, and immediately close Workbench before the
  // 450ms autosave debounce fires: unmount flushes pending edits cleanly.
  let putsBeforeClose = 0;
  let closedClicked = false;
  page.on('request', (req) => {
    if (req.url().endsWith('/api/v1/notes/scratchpad') && req.method() === 'PUT' && !closedClicked) {
      putsBeforeClose += 1;
    }
  });
  await wbEditor.click();
  await page.keyboard.insertText('Flushed on close');
  await wbFormatBar.getByRole('button', { name: 'Checklist' }).click();
  const closeFlushResp = page.waitForResponse(
    (r) => r.url().endsWith('/api/v1/notes/scratchpad') && r.request().method() === 'PUT' && r.ok(),
  );
  closedClicked = true;
  await page.getByTestId('workbench-close').click();
  const flushedDoc = (await (await closeFlushResp).json()) as { content: string };
  expect(flushedDoc.content).toBe('- [ ] Flushed on close');
  expect(putsBeforeClose).toBe(0);
  await expect(page.getByTestId('workbench-drawer')).toHaveCount(0);

  // Scratchpad does NOT appear in Notes listing or Drive Notes/.
  const notesListRes = await context.request.get(`${origin}/api/v1/notes`);
  await expect(notesListRes).toBeOK();
  const notesList = (await notesListRes.json()) as { items: { title: string }[] };
  expect(notesList.items).toEqual([]);

  // Navigate to Notes: Scratchpad is a dedicated top-level item in the Notes App Drawer
  // right under All notes (above Folders).
  await page.getByTestId('nav-notes').click();
  await expect(page).toHaveURL(/\/notes/);
  const notesDrawerNav = page.getByRole('navigation', { name: 'Note Folders' });
  const scratchpadNavBtn = notesDrawerNav.getByTestId('notes-nav-scratchpad');
  await expect(scratchpadNavBtn).toBeVisible();
  await expect(notesDrawerNav.locator('> ul.notes-tree > li .notes-folder-top')).toHaveText([
    'All notes',
    'Recent',
    'Pinned',
    'Scratchpad',
  ]);

  await scratchpadNavBtn.click();
  await expect(page).toHaveURL(/\/notes\?.*view=scratchpad/);
  await expect(scratchpadNavBtn).toHaveAttribute('aria-current', 'page');

  const scratchpadPane = page.getByTestId('notes-scratchpad-pane');
  await expect(scratchpadPane).toBeVisible();
  await expect(scratchpadPane.getByTestId('notes-format-bar')).toBeVisible();
  const notesEditor = scratchpadPane.getByTestId('notes-scratchpad-editor').locator('.cm-content');
  await expect(notesEditor).toContainText('Flushed on close');

  // Open Workbench Scratchpad beside Notes -> Scratchpad (same tab, shared session).
  await page.getByTestId('workbench-toggle').click();
  await page.getByTestId('workbench-tab-scratchpad').click();
  await expect(wbEditor).toContainText('Flushed on close');

  // Same-tab sync: Workbench -> Notes (live while typing, single PUT, zero 412).
  const saveFromWb = page.waitForResponse(
    (r) => r.url().endsWith('/api/v1/notes/scratchpad') && r.request().method() === 'PUT' && r.ok(),
  );
  await wbEditor.click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Edited in Workbench');
  await expect(notesEditor).toContainText('Edited in Workbench');
  await saveFromWb;

  // Same-tab sync: Notes -> Workbench (live while typing, single PUT, zero 412).
  const saveFromNotes = page.waitForResponse(
    (r) => r.url().endsWith('/api/v1/notes/scratchpad') && r.request().method() === 'PUT' && r.ok(),
  );
  await notesEditor.click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Edited in Notes');
  await expect(wbEditor).toContainText('Edited in Notes');
  await saveFromNotes;

  expect(conflicts).toEqual([]);

  // Cross-tab sync: second browser tab viewing /notes?view=scratchpad syncs in both directions via SSE.
  const secondPage = await context.newPage();
  await secondPage.setViewportSize({ width: 1440, height: 900 });
  await secondPage.goto(`${origin}/notes?view=scratchpad`);
  const secondNotesEditor = secondPage.getByTestId('notes-scratchpad-pane').getByTestId('notes-scratchpad-editor').locator('.cm-content');
  await expect(secondNotesEditor).toContainText('Edited in Notes');

  // Tab 1 (Workbench) -> Tab 2 (Notes -> Scratchpad).
  const saveCrossTab1 = page.waitForResponse(
    (r) => r.url().endsWith('/api/v1/notes/scratchpad') && r.request().method() === 'PUT' && r.ok(),
  );
  await wbEditor.click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Cross-tab from Workbench');
  await saveCrossTab1;
  await expect(secondNotesEditor).toContainText('Cross-tab from Workbench');

  // Tab 2 (Notes -> Scratchpad) -> Tab 1 (Workbench & Notes -> Scratchpad).
  const saveCrossTab2 = secondPage.waitForResponse(
    (r) => r.url().endsWith('/api/v1/notes/scratchpad') && r.request().method() === 'PUT' && r.ok(),
  );
  await secondNotesEditor.click();
  await secondPage.keyboard.press('ControlOrMeta+End');
  await secondPage.keyboard.press('Enter');
  await secondPage.keyboard.type('Cross-tab from Tab 2');
  await saveCrossTab2;
  await expect(wbEditor).toContainText('Cross-tab from Tab 2');
  await expect(notesEditor).toContainText('Cross-tab from Tab 2');

  expect(conflicts).toEqual([]);
  await secondPage.close();

  // Clicking "Open Scratchpad in Notes" from another pillar deep-links straight to /notes?view=scratchpad.
  await page.getByTestId('nav-contacts').click();
  await expect(page).toHaveURL(/\/contacts/);
  await page.getByTestId('workbench-scratchpad-open-notes').click();
  await expect(page).toHaveURL(/\/notes\?.*view=scratchpad/);
  await expect(page.getByTestId('notes-scratchpad-pane')).toBeVisible();
});

test('Workbench Scratchpad Save as Note flushes first, sends Idempotency-Key, preserves text on failure, clears only after 201 Created, and opens note from toast', async ({
  page,
  context,
  origin,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);

  await page.goto('/calendar?view=month');
  await expect(page.getByRole('button', { name: 'Today', exact: true })).toBeVisible();

  const openResp = page.waitForResponse(
    (r) => r.url().endsWith('/api/v1/notes/scratchpad') && r.request().method() === 'GET' && r.ok(),
  );
  await page.getByTestId('workbench-toggle').click();
  await page.getByTestId('workbench-tab-scratchpad').click();
  await openResp;

  const wbEditor = page.getByTestId('workbench-scratchpad-editor').locator('.cm-content');
  const saveAsNoteBtn = page.getByTestId('workbench-scratchpad-save-as-note');
  await expect(wbEditor).toBeVisible();
  await expect(saveAsNoteBtn).toBeDisabled();

  // Type content and immediately click Save as Note without waiting for autosave debounce.
  // Track request ordering to verify Scratchpad PUT flush happens BEFORE POST /api/v1/notes,
  // and Scratchpad clear PUT happens ONLY AFTER 201 Created succeeds.
  const requestOrder: string[] = [];
  page.on('request', (req) => {
    const pathname = new URL(req.url()).pathname;
    if (pathname === '/api/v1/notes/scratchpad' && req.method() === 'PUT') {
      const body = req.postDataJSON() as { content?: string } | null;
      requestOrder.push(body?.content === '' ? 'put-clear' : 'put-flush');
    } else if (pathname === '/api/v1/notes' && req.method() === 'POST') {
      requestOrder.push('post-create');
    }
  });

  await wbEditor.click();
  await page.keyboard.insertText('# Sprint Retro\n\n- Keep pairing');
  await expect(saveAsNoteBtn).toBeEnabled();

  // Simulate a dropped response after the server creates the Note: browser sees 503 so
  // Scratchpad must NOT be cleared, and retry with the same Idempotency-Key must replay
  // the exact same created Note ID (zero duplicates).
  let firstIdempotencyKey: string | null = null;
  let serverCreatedID: string | null = null;
  await page.route('**/api/v1/notes', async (route) => {
    if (route.request().method() !== 'POST') {
      await route.continue();
      return;
    }
    firstIdempotencyKey = route.request().headers()['idempotency-key'] ?? null;
    const realResp = await route.fetch();
    expect(realResp.status()).toBe(201);
    const createdPayload = (await realResp.json()) as { id: string };
    serverCreatedID = createdPayload.id;
    await route.fulfill({
      status: 503,
      contentType: 'application/problem+json',
      body: JSON.stringify({ status: 503, code: 'unavailable', title: 'Service Unavailable', detail: 'Temporary storage error.' }),
    });
  });

  await saveAsNoteBtn.click();
  await expect(page.getByTestId('workbench-scratchpad-error')).toContainText('Temporary storage error.');
  await expect(wbEditor).toContainText('Sprint Retro');
  await expect(wbEditor).toContainText('Keep pairing');
  expect(firstIdempotencyKey).toMatch(/^[0-9a-f-]{36}$/i);
  expect(serverCreatedID).toBeTruthy();
  expect(requestOrder).toEqual(['put-flush', 'post-create']);

  // Retry succeeds with 201 Created, reuses the exact same Idempotency-Key, and receives
  // the replayed server note ID (zero duplicates), then clears Scratchpad.
  await page.unroute('**/api/v1/notes');
  let retryIdempotencyKey: string | null = null;
  const createRespPromise = page.waitForResponse((r) => {
    const url = new URL(r.url());
    if (url.pathname !== '/api/v1/notes' || r.request().method() !== 'POST') return false;
    retryIdempotencyKey = r.request().headers()['idempotency-key'] ?? null;
    return true;
  });
  const clearPutPromise = page.waitForResponse(
    (r) => r.url().endsWith('/api/v1/notes/scratchpad') && r.request().method() === 'PUT' && r.ok(),
  );

  await saveAsNoteBtn.click();
  const createResp = await createRespPromise;
  expect(createResp.status()).toBe(201);
  expect(retryIdempotencyKey).toBe(firstIdempotencyKey);
  const created = (await createResp.json()) as { id: string; title: string };
  expect(created.id).toBe(serverCreatedID);
  expect(created.title).toBe('Sprint Retro');

  await clearPutPromise;
  expect(requestOrder).toEqual(['put-flush', 'post-create', 'post-create', 'put-clear']);
  await expect(wbEditor).not.toContainText('Sprint Retro');
  await expect(wbEditor.locator('.cm-placeholder')).toHaveText('Jot down quick notes…');
  await expect(saveAsNoteBtn).toBeDisabled();

  // Toast shows "Saved as Sprint Retro" with direct "Open note" action.
  const toast = page.getByTestId('toast').filter({ hasText: 'Saved as Sprint Retro' });
  await expect(toast).toBeVisible();
  await toast.getByRole('button', { name: 'Open note', exact: true }).click();

  await expect(page).toHaveURL(new RegExp(`/notes/${created.id}`));
  const notePane = page.getByTestId('note-editor-pane');
  await expect(notePane.getByTestId('markdown-editor').locator('.cm-content')).toContainText('Sprint Retro');
  await expect(notePane.getByTestId('markdown-editor').locator('.cm-content')).toContainText('Keep pairing');

  // Verify Scratchpad is persisted empty on the server.
  const scratchRes = await context.request.get(`${origin}/api/v1/notes/scratchpad`);
  await expect(scratchRes).toBeOK();
  const scratchAfter = (await scratchRes.json()) as { content: string };
  expect(scratchAfter.content).toBe('');
});

test('Scratchpad remains editable on read-only Drive Workspaces while Save as Note is disabled', async ({
  page,
  context,
  origin,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);

  await page.route('**/api/v1/me/capabilities', async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as {
      drive: { read_only: boolean; can_delete: boolean };
      features: { drive_write: boolean };
    };
    body.drive.read_only = true;
    body.drive.can_delete = false;
    body.features.drive_write = false;
    await route.fulfill({ response, json: body });
  });

  await page.goto('/contacts');
  await expect(page.getByRole('heading', { level: 1, name: 'Contacts' })).toBeVisible();
  await page.getByTestId('workbench-toggle').click();
  await page.getByTestId('workbench-tab-scratchpad').click();

  const wbEditor = page.getByTestId('workbench-scratchpad-editor').locator('.cm-content');
  await expect(wbEditor).toBeVisible();
  await expect(wbEditor).toHaveAttribute('contenteditable', 'true');

  const saveResp = page.waitForResponse(
    (r) => r.url().endsWith('/api/v1/notes/scratchpad') && r.request().method() === 'PUT' && r.ok(),
  );
  await wbEditor.click();
  await page.keyboard.insertText('Works on read-only Drive');
  await saveResp;
  await expect(page.getByTestId('workbench-scratchpad-save-as-note')).toBeDisabled();

  // Opening Scratchpad in Notes also stays editable with Save as Note disabled.
  await page.getByTestId('workbench-scratchpad-open-notes').click();
  await expect(page).toHaveURL(/\/notes\?.*view=scratchpad/);
  const notesPane = page.getByTestId('notes-scratchpad-pane');
  await expect(notesPane.getByTestId('notes-scratchpad-editor').locator('.cm-content')).toContainText('Works on read-only Drive');
  await expect(notesPane.getByTestId('notes-scratchpad-save-as-note')).toBeDisabled();
});

test('Workbench pin-to-dock pushes #workspace-main, resizes live, persists across reload, and unpins without remounting', async ({
  page,
  context,
  origin,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);
  await page.goto('/contacts');
  await expect(page.getByRole('heading', { level: 1, name: 'Contacts' })).toBeVisible();

  const headerBefore = (await page.locator('.workspace-header').boundingBox())!;
  const mainBefore = (await page.locator('#workspace-main').boundingBox())!;

  await page.getByTestId('workbench-toggle').click();
  const drawer = page.getByTestId('workbench-drawer');
  const pinBtn = page.getByTestId('workbench-pin');
  await expect(drawer).toBeVisible();
  await expect(pinBtn).toBeVisible();
  await expect(pinBtn).toHaveAttribute('aria-label', 'Pin Workbench');
  await expect(pinBtn).toHaveAttribute('aria-pressed', 'false');
  await expect(drawer).not.toHaveAttribute('data-docked', 'true');

  // Pin Workbench: docks beside the work sheet, pushes #workspace-main left by 360px, keeps header full width.
  await pinBtn.click();
  await expect(pinBtn).toHaveAttribute('aria-pressed', 'true');
  await expect(drawer).toHaveAttribute('data-docked', 'true');
  expect(
    await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--workbench-docked-offset').trim()),
  ).toBe('360px');

  await expect
    .poll(async () => Math.round((await page.locator('#workspace-main').boundingBox())!.width))
    .toBe(Math.round(mainBefore.width - 360));
  const headerDocked = (await page.locator('.workspace-header').boundingBox())!;
  expect(Math.round(headerDocked.width)).toBe(Math.round(headerBefore.width));
  const dockedStyle = await drawer.evaluate((el) => {
    const cs = getComputedStyle(el);
    return {
      borderLeftWidth: cs.borderLeftWidth,
      borderTopLeftRadius: cs.borderTopLeftRadius,
      boxShadow: cs.boxShadow,
      zIndex: cs.zIndex,
    };
  });
  expect(dockedStyle.borderLeftWidth).toBe('0px');
  expect(dockedStyle.borderTopLeftRadius).toBe('10px');
  expect(dockedStyle.boxShadow).not.toBe('none');
  expect(dockedStyle.zIndex).toBe('5');

  // Dragging left-edge resize handle updates both offsets and #workspace-main width live in lockstep.
  const handle = page.getByTestId('workbench-resize-handle');
  const handleBox = (await handle.boundingBox())!;
  const startX = handleBox.x + handleBox.width / 2;
  const startY = handleBox.y + handleBox.height / 2;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(startX - 80, startY, { steps: 5 });
  await page.mouse.up();

  await expect.poll(async () => Math.round(1440 - (await drawer.boundingBox())!.x)).toBe(440);
  await expect.poll(async () => Math.round((await drawer.boundingBox())!.width)).toBe(440 - 12);
  await expect
    .poll(async () => Math.round((await page.locator('#workspace-main').boundingBox())!.width))
    .toBe(Math.round(mainBefore.width - 440));
  expect(
    await page.evaluate(() => ({
      offset: getComputedStyle(document.documentElement).getPropertyValue('--workbench-offset').trim(),
      dockedOffset: getComputedStyle(document.documentElement).getPropertyValue('--workbench-docked-offset').trim(),
    })),
  ).toEqual({ offset: '440px', dockedOffset: '440px' });

  // Reload persistence: stays open and docked at persisted width.
  await page.reload();
  await expect(page.getByRole('heading', { level: 1, name: 'Contacts' })).toBeVisible();
  await expect(drawer).toBeVisible();
  await expect(drawer).toHaveAttribute('data-docked', 'true');
  await expect(pinBtn).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(async () => Math.round(1440 - (await drawer.boundingBox())!.x)).toBe(440);
  await expect.poll(async () => Math.round((await drawer.boundingBox())!.width)).toBe(440 - 12);
  await expect
    .poll(async () => Math.round((await page.locator('#workspace-main').boundingBox())!.width))
    .toBe(Math.round(mainBefore.width - 440));

  // Closing via X stays closed across reload while preserving pin preference; reopening restores docked mode.
  await page.getByTestId('workbench-close').click();
  await expect(drawer).toHaveCount(0);
  await expect
    .poll(async () => Math.round((await page.locator('#workspace-main').boundingBox())!.width))
    .toBe(Math.round(mainBefore.width));

  await page.reload();
  await expect(page.getByRole('heading', { level: 1, name: 'Contacts' })).toBeVisible();
  await expect(drawer).toHaveCount(0);

  await page.getByTestId('workbench-toggle').click();
  await expect(drawer).toBeVisible();
  await expect(drawer).toHaveAttribute('data-docked', 'true');
  await expect(pinBtn).toHaveAttribute('aria-pressed', 'true');

  // Closing via Ctrl+] also persists closed while keeping pin preference.
  await page.keyboard.press('Control+BracketRight');
  await expect(drawer).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole('heading', { level: 1, name: 'Contacts' })).toBeVisible();
  await expect(drawer).toHaveCount(0);

  await page.keyboard.press('Control+BracketRight');
  await expect(drawer).toBeVisible();
  await expect(drawer).toHaveAttribute('data-docked', 'true');

  // Unpinning while open transitions smoothly to floating with zero remounting (same DOM node & Scratchpad draft preserved).
  await page.getByTestId('workbench-tab-scratchpad').click();
  const editor = page.getByTestId('workbench-scratchpad-editor').locator('.cm-content');
  await expect(editor).toBeVisible();
  await editor.click();
  await page.keyboard.insertText('Keep this unsaved scratchpad draft');
  await expect(editor).toContainText('Keep this unsaved scratchpad draft');

  await page.evaluate(() => {
    const win = window as unknown as { __wbDrawerNode?: Element | null; __wbEditorNode?: Element | null };
    win.__wbDrawerNode = document.querySelector('[data-testid="workbench-drawer"]');
    win.__wbEditorNode = document.querySelector('[data-testid="workbench-scratchpad-editor"]');
  });

  await pinBtn.click();
  await expect(pinBtn).toHaveAttribute('aria-pressed', 'false');
  await expect(drawer).not.toHaveAttribute('data-docked', 'true');
  await expect(editor).toContainText('Keep this unsaved scratchpad draft');
  expect(
    await page.evaluate(() => {
      const win = window as unknown as { __wbDrawerNode?: Element | null; __wbEditorNode?: Element | null };
      return {
        sameDrawer: win.__wbDrawerNode === document.querySelector('[data-testid="workbench-drawer"]'),
        sameEditor: win.__wbEditorNode === document.querySelector('[data-testid="workbench-scratchpad-editor"]'),
      };
    }),
  ).toEqual({ sameDrawer: true, sameEditor: true });
  expect(
    await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--workbench-docked-offset').trim()),
  ).toBe('');
  await expect
    .poll(async () => Math.round((await page.locator('#workspace-main').boundingBox())!.width))
    .toBe(Math.round(mainBefore.width));

  // Verify docked and floating drawer styling across all three Surface styles in both Light and Dark modes.
  await pinBtn.click();
  await expect(drawer).toHaveAttribute('data-docked', 'true');

  const resolveTokens = () =>
    page.evaluate(() => {
      const probe = (css: string, read: (cs: CSSStyleDeclaration) => string) => {
        const el = document.createElement('span');
        el.style.cssText = css;
        document.body.append(el);
        const value = read(getComputedStyle(el));
        el.remove();
        return value;
      };
      return {
        hairline: probe('border: 1px solid var(--border-hairline)', (cs) => cs.borderTopColor),
        strong: probe('border: 1px solid var(--border-strong)', (cs) => cs.borderTopColor),
        shadowSheet: probe('box-shadow: var(--shadow-sheet)', (cs) => cs.boxShadow),
        shadowOverlay: probe('box-shadow: var(--shadow-overlay)', (cs) => cs.boxShadow),
        bgCanvas: probe('background: var(--bg-canvas)', (cs) => cs.backgroundColor),
        bgChrome: probe('background: var(--bg-chrome)', (cs) => cs.backgroundColor),
        bgElevated: probe('background: var(--bg-elevated)', (cs) => cs.backgroundColor),
        bgSidebar: probe('background: var(--bg-sidebar)', (cs) => cs.backgroundColor),
      };
    });

  const readDrawerSurface = () =>
    drawer.evaluate((el) => {
      const cs = getComputedStyle(el);
      const headerCs = getComputedStyle(el.querySelector('.workbench-header')!);
      const rect = el.getBoundingClientRect();
      return {
        top: cs.top,
        right: cs.right,
        bottom: cs.bottom,
        radius: [
          cs.borderTopLeftRadius,
          cs.borderTopRightRadius,
          cs.borderBottomRightRadius,
          cs.borderBottomLeftRadius,
        ],
        borderLeftWidth: cs.borderLeftWidth,
        borderLeftStyle: cs.borderLeftStyle,
        borderLeftColor: cs.borderLeftColor,
        boxShadow: cs.boxShadow,
        backgroundColor: cs.backgroundColor,
        headerBackgroundColor: headerCs.backgroundColor,
        zIndex: cs.zIndex,
        x: Math.round(rect.x),
        width: Math.round(rect.width),
      };
    });

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.addStyleTag({ content: '*, *::before, *::after { transition: none !important; animation: none !important; }' });

  for (const mode of ['light', 'dark'] as const) {
    for (const surface of ['inset', 'hybrid', 'flat'] as const) {
      await page.evaluate(
        ([m, s]) => {
          document.documentElement.dataset.mode = m;
          document.documentElement.dataset.surface = s;
        },
        [mode, surface] as const,
      );
      await expect(page.locator('html')).toHaveAttribute('data-mode', mode);
      await expect(page.locator('html')).toHaveAttribute('data-surface', surface);
      await expect(drawer).toBeVisible();
      await expect(drawer).toHaveAttribute('data-docked', 'true');

      const tokens = await resolveTokens();
      expect(tokens.shadowOverlay, `${mode}/${surface} overlay vs sheet shadow`).not.toBe(tokens.shadowSheet);
      expect(tokens.strong, `${mode}/${surface} strong vs hairline border`).not.toBe(tokens.hairline);

      const docked = await readDrawerSurface();
      if (surface === 'flat') {
        expect(docked, `docked ${mode}/${surface}`).toEqual({
          top: '56px',
          right: '0px',
          bottom: '0px',
          radius: ['0px', '0px', '0px', '0px'],
          borderLeftWidth: '1px',
          borderLeftStyle: 'solid',
          borderLeftColor: tokens.hairline,
          boxShadow: 'none',
          backgroundColor: tokens.bgCanvas,
          headerBackgroundColor: tokens.bgChrome,
          zIndex: '5',
          x: 1000,
          width: 440,
        });
      } else {
        expect(docked, `docked ${mode}/${surface}`).toMatchObject({
          top: '68px',
          right: '12px',
          bottom: '12px',
          radius: ['10px', '10px', '10px', '10px'],
          borderLeftWidth: '0px',
          borderLeftStyle: 'none',
          boxShadow: tokens.shadowSheet,
          backgroundColor: tokens.bgCanvas,
          headerBackgroundColor: tokens.bgSidebar,
          zIndex: '5',
          x: 1000,
          width: 428,
        });
      }
      await expect
        .poll(async () => Math.round((await page.locator('#workspace-main').boundingBox())!.width))
        .toBe(Math.round(mainBefore.width - 440));

      // Unpin to verify floating Workbench follows the shared overlay treatment (soft in inset/hybrid, tight in flat).
      await pinBtn.click();
      await expect(drawer).not.toHaveAttribute('data-docked', 'true');
      const floating = await readDrawerSurface();
      if (surface === 'flat') {
        expect(floating, `floating ${mode}/${surface}`).toEqual({
          top: '56px',
          right: '0px',
          bottom: '0px',
          radius: ['4px', '0px', '0px', '4px'],
          borderLeftWidth: '1px',
          borderLeftStyle: 'solid',
          borderLeftColor: tokens.strong,
          boxShadow: tokens.shadowSheet,
          backgroundColor: tokens.bgElevated,
          headerBackgroundColor: tokens.bgChrome,
          zIndex: '20',
          x: 1000,
          width: 440,
        });
      } else {
        expect(floating, `floating ${mode}/${surface}`).toEqual({
          top: '56px',
          right: '0px',
          bottom: '0px',
          radius: ['12px', '0px', '0px', '12px'],
          borderLeftWidth: '1px',
          borderLeftStyle: 'solid',
          borderLeftColor: tokens.hairline,
          boxShadow: tokens.shadowOverlay,
          backgroundColor: tokens.bgElevated,
          headerBackgroundColor: tokens.bgChrome,
          zIndex: '20',
          x: 1000,
          width: 440,
        });
      }

      await pinBtn.click();
      await expect(drawer).toHaveAttribute('data-docked', 'true');
    }
  }
});

test('Workbench pin-to-dock falls back to floating below 1440px, moves Pin focus to close, and never auto-opens when loaded narrow', async ({
  page,
  context,
  origin,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);
  await page.goto('/contacts');
  await expect(page.getByRole('heading', { level: 1, name: 'Contacts' })).toBeVisible();

  await page.getByTestId('workbench-toggle').click();
  const drawer = page.getByTestId('workbench-drawer');
  const pinBtn = page.getByTestId('workbench-pin');
  const closeBtn = page.getByTestId('workbench-close');
  await pinBtn.click();
  await expect(drawer).toHaveAttribute('data-docked', 'true');

  // Focus the Pin button, then shrink below 1440px: Pin button hides, focus moves to close, and drawer floats.
  await pinBtn.focus();
  await expect(pinBtn).toBeFocused();

  await page.setViewportSize({ width: 1200, height: 900 });
  await expect(pinBtn).toHaveCount(0);
  await expect(closeBtn).toBeFocused();
  await expect(drawer).not.toHaveAttribute('data-docked', 'true');
  expect(
    await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--workbench-docked-offset').trim()),
  ).toBe('');
  const railWidthNarrow = Math.round((await page.locator('.rail').boundingBox())!.width);
  await expect
    .poll(async () => Math.round((await page.locator('#workspace-main').boundingBox())!.width))
    .toBe(1200 - railWidthNarrow);

  // Widening back to 1440px while open re-docks automatically.
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(pinBtn).toBeVisible();
  await expect(pinBtn).toHaveAttribute('aria-pressed', 'true');
  await expect(drawer).toHaveAttribute('data-docked', 'true');
  const railWidthWide = Math.round((await page.locator('.rail').boundingBox())!.width);
  await expect
    .poll(async () => Math.round((await page.locator('#workspace-main').boundingBox())!.width))
    .toBe(1440 - railWidthWide - 360);

  // Loading narrow while pinned=1 & pinnedOpen=1 stays closed and does not pop open on widen.
  await page.setViewportSize({ width: 1200, height: 900 });
  await page.reload();
  await expect(page.getByRole('heading', { level: 1, name: 'Contacts' })).toBeVisible();
  await expect(drawer).toHaveCount(0);

  await page.setViewportSize({ width: 1440, height: 900 });
  // Wait for the widened layout to settle before confirming Workbench stayed closed.
  await expect
    .poll(async () => Math.round((await page.locator('#workspace-main').boundingBox())!.width))
    .toBe(1440 - railWidthWide);
  await expect(drawer).toHaveCount(0);
  expect(
    await page.evaluate(() => ({
      offset: getComputedStyle(document.documentElement).getPropertyValue('--workbench-offset').trim(),
      dockedOffset: getComputedStyle(document.documentElement).getPropertyValue('--workbench-docked-offset').trim(),
    })),
  ).toEqual({ offset: '', dockedOffset: '' });

  // Reopening manually restores docked mode, then shrinking to 1200px + pressing Escape closes and persists pinnedOpen='0'.
  await page.getByTestId('workbench-toggle').click();
  await expect(drawer).toBeVisible();
  await expect(drawer).toHaveAttribute('data-docked', 'true');

  await page.setViewportSize({ width: 1200, height: 900 });
  await expect(drawer).not.toHaveAttribute('data-docked', 'true');
  await page.getByTestId('workbench-tab-tasks').focus();
  await page.keyboard.press('Escape');
  await expect(drawer).toHaveCount(0);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.reload();
  await expect(page.getByRole('heading', { level: 1, name: 'Contacts' })).toBeVisible();
  await expect(drawer).toHaveCount(0);

  // Opening again restores docked mode (pin preference was preserved).
  await page.getByTestId('workbench-toggle').click();
  await expect(drawer).toBeVisible();
  await expect(drawer).toHaveAttribute('data-docked', 'true');
  await expect(pinBtn).toHaveAttribute('aria-pressed', 'true');
});

test('docked Workbench isolates Escape from Calendar search and frames Calendar event-draft backdrop', async ({
  page,
  context,
  origin,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, { calendar_timezone: 'UTC' });

  const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Work' });
  const icalendar = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Test//EN',
    'BEGIN:VEVENT',
    'UID:wb-docked-cal@example.test',
    'DTSTAMP:20261206T000000Z',
    'DTSTART:20261215T170000Z',
    'DTEND:20261215T180000Z',
    'SUMMARY:Roadmap Review',
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ].join('\r\n');
  await post(context, origin, '/calendar/events', {
    calendar_id: calendar.id,
    icalendar,
  });

  await page.goto('/calendar?view=agenda&date=2026-12-15&q=Roadmap');
  const searchResults = page.locator('#calendar-search-results');
  await expect(searchResults).toBeVisible();
  await expect(searchResults).toContainText('Roadmap Review');

  await page.getByTestId('workbench-toggle').click();
  const drawer = page.getByTestId('workbench-drawer');
  const pinBtn = page.getByTestId('workbench-pin');
  await pinBtn.click();
  await expect(drawer).toHaveAttribute('data-docked', 'true');

  // Unhandled Escape inside docked Workbench stays swallowed: neither Workbench nor Calendar search closes.
  await page.getByTestId('workbench-tab-tasks').focus();
  await page.keyboard.press('Escape');
  await expect(drawer).toBeVisible();
  await expect(searchResults).toBeVisible();
  await expect(page).toHaveURL(/q=Roadmap/);

  // Hovering/focusing a docked Workbench header button with a tooltip lets Escape dismiss the tooltip
  // while keeping both Workbench and Calendar search open.
  const closeBtn = page.getByTestId('workbench-close');
  await closeBtn.hover();
  const closeTooltip = page.locator('.ui-tooltip').filter({ hasText: 'Close Workbench' });
  await expect(closeTooltip).toBeVisible();
  await closeBtn.focus();
  await page.keyboard.press('Escape');
  await expect(closeTooltip).toHaveCount(0);
  await expect(drawer).toBeVisible();
  await expect(searchResults).toBeVisible();
  await expect(page).toHaveURL(/q=Roadmap/);

  // Opening Workbench's Filter popover and pressing Escape closes only the popover;
  // Workbench and Calendar search both stay open.
  await page.getByTestId('workbench-tasks-filter-trigger').click();
  const filterPopover = page.getByTestId('workbench-tasks-filter-popover');
  await expect(filterPopover).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(filterPopover).toHaveCount(0);
  await expect(drawer).toBeVisible();
  await expect(searchResults).toBeVisible();
  await expect(page).toHaveURL(/q=Roadmap/);

  // Calendar event-draft backdrop stops cleanly at docked Workbench's left edge (1440 - 360 = 1080).
  await page.getByRole('button', { name: 'New event', exact: true }).click();
  const quickDialog = page.getByRole('dialog', { name: 'New event' });
  await expect(quickDialog).toBeVisible();
  await quickDialog.getByRole('button', { name: 'More options' }).click();

  const backdrop = page.locator('.calendar-event-dialog-backdrop');
  await expect(backdrop).toBeVisible();
  const drawerBox = (await drawer.boundingBox())!;
  await expect
    .poll(async () => {
      const box = await backdrop.boundingBox();
      return box ? Math.round(box.x + box.width) : 0;
    })
    .toBe(Math.round(drawerBox.x));
  expect(Math.round(drawerBox.x)).toBe(1080);

  // Unpinning Workbench lets the draft backdrop span back to the full viewport width.
  await pinBtn.click();
  await expect(drawer).not.toHaveAttribute('data-docked', 'true');
  await expect
    .poll(async () => {
      const box = await backdrop.boundingBox();
      return box ? Math.round(box.x + box.width) : 0;
    })
    .toBe(1440);
});

test('docked Workbench folds Notes folder sidebar via #workspace-main container width and restores it on unpin', async ({
  page,
  context,
  origin,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);
  await page.goto('/notes');

  const foldersPane = page.getByTestId('notes-folders-pane');
  const folderPickerTrigger = page.getByRole('button', { name: /^Folders:/ });
  await expect(foldersPane).toBeVisible();
  await expect(folderPickerTrigger).toHaveCount(0);

  // Create a note so "open the last note" has a note it would resume on wide screens.
  await page.getByTestId('header-new-primary').click();
  await expect(page).toHaveURL(/\/notes\/[^/?]+/);
  const noteEditor = page.getByTestId('note-editor-pane').getByTestId('markdown-editor').locator('.cm-content');
  await expect(noteEditor).toBeVisible();
  await noteEditor.click();
  await page.keyboard.insertText('# Resume guard\n\nBody text');
  await expect(page.getByTestId('notes-list')).toContainText('Resume guard');

  // Docking Workbench shrinks #workspace-main to 1024px (<1044px), folding the folder sidebar into the picker.
  await page.getByTestId('workbench-toggle').click();
  const drawer = page.getByTestId('workbench-drawer');
  const pinBtn = page.getByTestId('workbench-pin');
  await pinBtn.click();
  await expect(drawer).toHaveAttribute('data-docked', 'true');
  await expect(foldersPane).toHaveCount(0);
  await expect(folderPickerTrigger).toBeVisible();

  // Cold-loading /notes at 1440px while Workbench is already docked starts narrow and does not auto-open the last note.
  await page.goto('/notes');
  await expect(drawer).toBeVisible();
  await expect(drawer).toHaveAttribute('data-docked', 'true');
  await expect(folderPickerTrigger).toBeVisible();
  await expect(foldersPane).toHaveCount(0);
  await expect(page.getByTestId('notes-list')).toContainText('Resume guard');
  await expect(page).toHaveURL(/\/notes\/?$/);

  // Unpinning restores #workspace-main to 1384px (>=1044px), bringing the folder sidebar back.
  await pinBtn.click();
  await expect(drawer).not.toHaveAttribute('data-docked', 'true');
  await expect(foldersPane).toBeVisible();
  await expect(folderPickerTrigger).toHaveCount(0);
});

test('Workbench Escape closes immediately from toggle and floating Scratchpad, blurs docked Scratchpad, and restores focus from TaskDialogHost', async ({
  page,
  context,
  origin,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);

  const colsRes = await context.request.get(`${origin}/api/v1/tasks/columns`);
  await expect(colsRes).toBeOK();
  const cols = ((await colsRes.json()) as { items: Array<{ id: string; role?: string }> }).items;
  const inboxID = cols.find((c) => c.role === 'inbox')!.id;
  const task = (await post(context, origin, '/tasks', {
    title: 'Workbench Escape Task',
    column_id: inboxID,
  })) as { id: string; ref: string };

  await page.goto('/calendar');
  const toggle = page.getByTestId('workbench-toggle');
  const drawer = page.getByTestId('workbench-drawer');
  const shortcutGuide = page.getByTestId('shortcut-guide');
  await expect(toggle).toBeVisible();

  // 1. Clicking workbench-toggle and immediately pressing Escape closes floating Workbench and keeps toggle focused.
  await toggle.click();
  await expect(drawer).toBeVisible();
  await expect(toggle).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(drawer).toHaveCount(0);
  await expect(toggle).toBeFocused();

  // 2. Floating Workbench Scratchpad: inner emoji popup consumes Escape first; plain Escape closes floating drawer in one press.
  await toggle.click();
  await expect(drawer).toBeVisible();
  await page.getByTestId('workbench-tab-scratchpad').click();
  const scratchPanel = page.getByTestId('workbench-scratchpad');
  const scratchEditor = page.getByTestId('workbench-scratchpad-editor').locator('.cm-content');
  await expect(scratchEditor).toBeVisible();
  await scratchEditor.click();
  await page.keyboard.type(':rocket');
  const emojiMenu = page.getByTestId('emoji-shortcode-menu');
  await expect(emojiMenu).toBeVisible();

  await page.keyboard.press('Escape');
  await expect(emojiMenu).toHaveCount(0);
  await expect(drawer).toBeVisible();
  await expect(scratchEditor).toBeFocused();

  await page.keyboard.type(' floating note');
  await page.keyboard.press('Escape');
  await expect(drawer).toHaveCount(0);
  await expect(toggle).toBeFocused();

  // Closing via the close button also restores focus to workbench-toggle.
  await toggle.click();
  await expect(drawer).toBeVisible();
  await page.getByTestId('workbench-close').click();
  await expect(drawer).toHaveCount(0);
  await expect(toggle).toBeFocused();

  // 3. Docked Workbench Scratchpad: Escape blurs CodeMirror without closing Workbench so ? works, and further Escape stays swallowed.
  await toggle.click();
  await expect(drawer).toBeVisible();
  await page.getByTestId('workbench-pin').click();
  await expect(drawer).toHaveAttribute('data-docked', 'true');
  await expect(scratchEditor).toBeVisible();
  await scratchEditor.click();
  await page.keyboard.type(' docked');
  await page.keyboard.press('Escape');
  await expect(drawer).toBeVisible();
  await expect(scratchEditor).not.toBeFocused();
  await expect(scratchPanel).toBeFocused();

  await page.keyboard.press('?');
  await expect(shortcutGuide).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(shortcutGuide).toHaveCount(0);

  await scratchPanel.focus();
  await page.keyboard.press('Escape');
  await expect(drawer).toBeVisible();

  // 4. Opening TaskDialogHost from Workbench: single Escape from description closes dialog and restores focus to the Workbench row.
  await page.getByTestId('workbench-pin').click();
  await expect(drawer).not.toHaveAttribute('data-docked', 'true');
  await page.getByTestId('workbench-tab-tasks').click();
  const rowBtn = page.getByTestId(`workbench-task-open-${task.ref}`);
  await expect(rowBtn).toBeVisible();
  await rowBtn.click();

  const taskDialog = page.getByTestId('task-dialog');
  await expect(taskDialog).toBeVisible();
  const taskDesc = taskDialog.getByTestId('task-dialog-description').getByRole('textbox', { name: 'Description' });
  await taskDesc.click();
  await page.keyboard.type(' description from workbench');
  await page.keyboard.press('Escape');
  await expect(taskDialog).toHaveCount(0);
  await expect(drawer).toBeVisible();
  await expect(rowBtn).toBeFocused();

  // One more Escape closes floating Workbench and returns focus to workbench-toggle.
  await page.keyboard.press('Escape');
  await expect(drawer).toHaveCount(0);
  await expect(toggle).toBeFocused();
});

test('renders inline #tag pills in Workbench Scratchpad, unifies Workbench filter tag pills, and keeps Task descriptions literal', async ({
  page,
  context,
  origin,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);
  const task = (await post(context, origin, '/tasks', {
    title: 'Tagged workbench task',
    tags: ['work/q2'],
  })) as { ref: string };

  await page.goto('/contacts');
  await expect(page.getByRole('heading', { level: 1, name: 'Contacts' })).toBeVisible();

  await page.getByTestId('workbench-toggle').click();
  const drawer = page.getByTestId('workbench-drawer');
  await expect(drawer).toBeVisible();

  // 1. Workbench Tasks filter tag pills use the shared .tag-pill style across default and pressed states.
  await page.getByTestId('workbench-tasks-filter-trigger').click();
  const filterPill = page.getByTestId('workbench-filter-tag-work/q2');
  await expect(filterPill).toBeVisible();
  await expect(filterPill).toHaveClass(/\btag-pill\b/);
  await filterPill.click();
  await expect(filterPill).toHaveAttribute('aria-pressed', 'true');
  await filterPill.click();
  await expect(filterPill).toHaveAttribute('aria-pressed', 'false');
  await page.keyboard.press('Escape');

  // 2. Workbench Scratchpad decorates valid inline #tags as pills and unfolds on cursor entry.
  await page.getByTestId('workbench-tab-scratchpad').click();
  const scratchEditor = page.getByTestId('workbench-scratchpad-editor').locator('.cm-content');
  await expect(scratchEditor).toBeVisible();
  await scratchEditor.click();
  await page.keyboard.type('Jot #work/q2 alongside `#code` and #123');
  await page.keyboard.press('Enter');
  const scratchPill = scratchEditor.locator('.cm-styled-tag.tag-pill[data-tag="work/q2"]');
  await expect(scratchPill).toHaveText('#work/q2');
  await expect(scratchEditor.locator('.cm-styled-tag[data-tag="code"]')).toHaveCount(0);
  await expect(scratchEditor.locator('.cm-styled-tag[data-tag="123"]')).toHaveCount(0);
  await scratchPill.click();
  await expect(scratchPill).toHaveCount(0);
  await scratchEditor.press('ControlOrMeta+End');
  await expect(scratchPill).toHaveText('#work/q2');

  // 3. Task dialog descriptions (surface="task") keep #tags as plain literal text with zero pills.
  await page.getByTestId('workbench-tab-tasks').click();
  await page.getByTestId(`workbench-task-open-${task.ref}`).click();
  const taskDialog = page.getByTestId('task-dialog');
  await expect(taskDialog).toBeVisible();
  const taskDesc = taskDialog.getByTestId('task-dialog-description').getByRole('textbox', { name: 'Description' });
  await taskDesc.click();
  await page.keyboard.type('Literal #work/q2 text');
  await page.keyboard.press('Enter');
  await expect(taskDesc).toContainText('Literal #work/q2 text');
  await expect(taskDialog.getByTestId('task-dialog-description').locator('.cm-styled-tag')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(taskDialog).toHaveCount(0);

  // 4. Cmd/Ctrl+Click on a styled #tag pill in Workbench Scratchpad filters Notes by that Tag.
  await page.getByTestId('workbench-tab-scratchpad').click();
  const modKey = process.platform === 'darwin' ? 'Meta' : 'Control';
  await expect(scratchPill).toHaveText('#work/q2');
  await scratchPill.click({ modifiers: [modKey] });
  await expect(page).toHaveURL(/\/notes\?.*tags=.*work%2Fq2/);
  await expect(page.getByRole('button', { name: 'Remove tag #work/q2' })).toBeVisible();
});
