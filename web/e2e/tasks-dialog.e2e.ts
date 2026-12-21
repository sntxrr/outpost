import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { admin, expect, pickDate, post, test } from './instance';

test.use({ preSeedAdmin: true });

test('Task dialog fixed size, autosave (title restore & footer dates), stepping across Columns, x check-off, and selection retention', async ({ page, context, origin }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);

  const colsRes = await context.request.get(origin + '/api/v1/tasks/columns');
  await expect(colsRes).toBeOK();
  const cols = (await colsRes.json() as { items: { id: string; name: string; role?: string }[] }).items;
  const inboxCol = cols.find((c) => c.role === 'inbox')!;
  const todoCol = cols.find((c) => c.name === 'To Do')!;

  const longDescription = Array.from({ length: 40 }, (_, i) => `Line ${i + 1} of detailed task notes.`).join('\n\n');
  const first = (await post(context, origin, '/tasks', {
    title: 'Short inbox task',
    column_id: inboxCol.id,
  })) as { id: string; ref: string };
  const second = (await post(context, origin, '/tasks', {
    title: 'Long to-do task',
    description: longDescription,
    column_id: todoCol.id,
    priority: 'medium',
  })) as { id: string; ref: string };
  expect(first.ref).toBe('T-01');
  expect(second.ref).toBe('T-02');

  await page.goto('/tasks');
  const card1 = page.getByTestId('task-card-T-01');
  const card2 = page.getByTestId('task-card-T-02');
  await expect(card1).toBeVisible();
  await expect(card2).toBeVisible();

  // Story 36: single-click selects, double-click opens fixed-size centered dialog at /tasks/T-01.
  await card1.click();
  await expect(card1).toHaveAttribute('data-selected', 'true');
  await expect(page.getByTestId('task-dialog')).toBeHidden();
  await card1.dblclick();

  const dialog = page.getByTestId('task-dialog');
  await expect(dialog).toBeVisible();
  await expect(page).toHaveURL(/\/tasks\/T-01$/);
  await expect(dialog.getByTestId('task-dialog-title')).toHaveValue('Short inbox task');
  await expect(dialog.getByTestId('task-dialog-footer')).toContainText(/Created .+ · Updated .+/);

  const box1 = await dialog.boundingBox();
  expect(box1).not.toBeNull();
  // ~56rem (896px) x 40rem (640px), capped at 85dvh (765px).
  expect(box1!.width).toBeGreaterThanOrEqual(860);
  expect(box1!.width).toBeLessThanOrEqual(920);
  expect(box1!.height).toBeGreaterThanOrEqual(620);
  expect(box1!.height).toBeLessThanOrEqual(660);

  // Story 39: autosave title, description, priority, and due date with no Save button.
  const titleInput = dialog.getByTestId('task-dialog-title');
  await titleInput.fill('Updated inbox task');
  await titleInput.blur();
  await expect(page.getByTestId('task-card-T-01')).toContainText('Updated inbox task');

  const descEditor = dialog.getByRole('textbox', { name: 'Description' });
  await descEditor.click();
  await descEditor.pressSequentially('Notes with #plain and @alice');
  await titleInput.focus();
  await titleInput.blur();

  await dialog.getByTestId('task-dialog-priority').selectOption('high');
  await expect.poll(async () => {
    const res = await context.request.get(`${origin}/api/v1/tasks/${first.ref}`);
    const body = (await res.json()) as { title: string; description: string; priority: string };
    return `${body.title}|${body.description}|${body.priority}`;
  }).toBe('Updated inbox task|Notes with #plain and @alice|high');

  // Story 39: clearing title and closing restores previous saved title.
  await titleInput.fill('   ');
  await dialog.getByTestId('task-dialog-close').click();
  await expect(dialog).toBeHidden();
  await expect(page).toHaveURL(/\/tasks$/);
  await expect(page.getByTestId('task-card-T-01')).toContainText('Updated inbox task');
  await expect(page.getByTestId('task-card-T-01')).toHaveAttribute('data-selected', 'true');

  // Story 36: pressing Enter on selected Card reopens it.
  await page.keyboard.press('Enter');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId('task-dialog-title')).toHaveValue('Updated inbox task');

  // Story 40: stepping with `j` / `k` and header arrows moves across Columns with identical fixed size.
  await dialog.getByTestId('task-dialog-next').click();
  await expect(page).toHaveURL(/\/tasks\/T-02$/);
  await expect(dialog.getByTestId('task-dialog-title')).toHaveValue('Long to-do task');

  const box2 = await dialog.boundingBox();
  expect(box2).not.toBeNull();
  expect(Math.abs(box2!.width - box1!.width)).toBeLessThanOrEqual(1);
  expect(Math.abs(box2!.height - box1!.height)).toBeLessThanOrEqual(1);

  // Left and right columns scroll independently.
  const scrollInfo = await dialog.evaluate((el) => {
    const main = el.querySelector<HTMLElement>('[data-testid="task-dialog-main"]');
    const fields = el.querySelector<HTMLElement>('[data-testid="task-dialog-fields"]');
    return {
      mainOverflowY: main ? getComputedStyle(main).overflowY : '',
      fieldsOverflowY: fields ? getComputedStyle(fields).overflowY : '',
      mainScrollable: main ? main.scrollHeight > main.clientHeight : false,
    };
  });
  expect(scrollInfo.mainOverflowY).toBe('auto');
  expect(scrollInfo.fieldsOverflowY).toBe('auto');
  expect(scrollInfo.mainScrollable).toBe(true);

  // Move focus out of any input so keyboard stepping works.
  await dialog.getByTestId('task-dialog-footer').click();
  await page.keyboard.press('k');
  await expect(page).toHaveURL(/\/tasks\/T-01$/);
  await expect(dialog.getByTestId('task-dialog-title')).toHaveValue('Updated inbox task');

  await page.keyboard.press('j');
  await expect(page).toHaveURL(/\/tasks\/T-02$/);

  // Story 40: pressing `x` inside dialog checks off the open task without closing the dialog.
  await page.keyboard.press('x');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId('task-check-T-02')).toHaveAttribute('data-done', 'true');
  await expect(dialog.getByTestId('task-dialog-crumbs')).toContainText('Done');

  // Escape closes the dialog and leaves T-02 selected on the Board.
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(page.getByTestId('task-card-T-02')).toHaveAttribute('data-selected', 'true');
});

test('Subtasks inside Task dialog: + Add subtask, in-place breadcrumb, sibling stepping, and Esc returning to parent first', async ({ page, context, origin }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);

  const parent = (await post(context, origin, '/tasks', { title: 'Plan trip' })) as { id: string; ref: string };
  expect(parent.ref).toBe('T-01');

  // Story 36: deep link /tasks/T-01 opens dialog directly over the Board.
  await page.goto('/tasks/T-01');
  const dialog = page.getByTestId('task-dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId('task-dialog-title')).toHaveValue('Plan trip');

  // Story 37: add two subtasks from inside the dialog.
  const subInput = dialog.getByTestId('task-dialog-add-subtask-input');
  await subInput.fill('Book flights');
  await subInput.press('Enter');
  await expect(dialog.getByTestId('task-dialog-subtask-T-02')).toHaveText('Book flights');

  await subInput.fill('Reserve hotel');
  await subInput.press('Enter');
  await expect(dialog.getByTestId('task-dialog-subtask-T-03')).toHaveText('Reserve hotel');

  // Story 41: clicking a Subtask opens it in-place with a parent breadcrumb.
  await dialog.getByTestId('task-dialog-subtask-T-02').click();
  await expect(page).toHaveURL(/\/tasks\/T-02$/);
  await expect(dialog.getByTestId('task-dialog-title')).toHaveValue('Book flights');
  await expect(dialog.getByTestId('task-dialog-parent-crumb')).toHaveText('T-01 Plan trip');
  await expect(dialog.getByTestId('task-dialog-ref')).toContainText('T-02');
  await expect(dialog.getByTestId('task-dialog-column')).toBeDisabled();

  // Story 40: stepping inside a Subtask steps among its sibling Subtasks.
  await dialog.getByTestId('task-dialog-next').click();
  await expect(page).toHaveURL(/\/tasks\/T-03$/);
  await expect(dialog.getByTestId('task-dialog-title')).toHaveValue('Reserve hotel');
  await expect(dialog.getByTestId('task-dialog-parent-crumb')).toHaveText('T-01 Plan trip');

  // Story 41: Esc returns to the parent task first, then a second Esc closes the dialog leaving the parent Card selected.
  await page.keyboard.press('Escape');
  await expect(dialog).toBeVisible();
  await expect(page).toHaveURL(/\/tasks\/T-01$/);
  await expect(dialog.getByTestId('task-dialog-title')).toHaveValue('Plan trip');

  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(page).toHaveURL(/\/tasks$/);
  await expect(page.getByTestId('task-card-T-01')).toHaveAttribute('data-selected', 'true');
});

test.describe('Description [[ wikilinks with Notes & Tasks', () => {
  test.use({ driveSeed: admin });

  test('[[ in task description autocompletes Notes (including alias) and Tasks as clickable links while keeping # and @ plain text', async ({ page, context, origin, dataDir }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const notesDir = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes');
    await mkdir(notesDir, { recursive: true });
    await writeFile(
      join(notesDir, 'Lisbon.md'),
      '---\naliases: [Portugal]\n---\n\n# Lisbon\n\nPasteis de nata.\n',
    );
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');

    const t1 = (await post(context, origin, '/tasks', { title: 'Prepare itinerary' })) as { ref: string };
    const t2 = (await post(context, origin, '/tasks', { title: 'Pack adapter' })) as { ref: string };
    expect(t1.ref).toBe('T-01');
    expect(t2.ref).toBe('T-02');

    await page.goto('/tasks/T-01');
    const dialog = page.getByTestId('task-dialog');
    await expect(dialog).toBeVisible();

    const editor = dialog.getByRole('textbox', { name: 'Description' });
    await editor.click();

    // Story 22: # and @ stay plain text with no autocomplete menu.
    await editor.pressSequentially('Tag #travel and @dana. See ');
    await expect(page.locator('.cm-tooltip-autocomplete')).toHaveCount(0);

    // Story 75: [[T- autocompletes Tasks and inserts [[T-02]].
    await editor.pressSequentially('[[T-2');
    const taskOption = page.getByRole('option', { name: /T-02/ });
    await expect(taskOption).toBeVisible();
    await editor.press('Enter');

    await editor.pressSequentially(' and ');

    // Story 75: [[ autocompletes Notes by alias (reusing Notes' autocomplete).
    await editor.pressSequentially('[[Port');
    const noteOption = page.getByRole('option', { name: /Portugal/ });
    await expect(noteOption).toBeVisible();
    await editor.press('Enter');

    await editor.pressSequentially(' done.');
    // Blur editor to flush autosave and render idle wikilink widgets.
    await dialog.getByTestId('task-dialog-title').focus();
    await dialog.getByTestId('task-dialog-title').blur();

    await expect.poll(async () => {
      const res = await context.request.get(`${origin}/api/v1/tasks/T-01`);
      return ((await res.json()) as { description: string }).description;
    }).toBe('Tag #travel and @dana. See [[T-02]] and [[Lisbon|Portugal]] done.');

    // Both rendered wikilinks are clickable links: clicking T-02 opens T-02 in-place.
    const taskLink = editor.getByRole('link', { name: 'T-02' });
    await expect(taskLink).toBeVisible();
    const noteLink = editor.getByRole('link', { name: 'Portugal' });
    await expect(noteLink).toBeVisible();

    await taskLink.click();
    await expect(page).toHaveURL(/\/tasks\/T-02$/);
    await expect(dialog.getByTestId('task-dialog-title')).toHaveValue('Pack adapter');

    // Navigate back to T-01 (T-02 was created after T-01 so it sits at the top of Inbox above T-01)
    // and click the Note wikilink to open Lisbon.md in Notes.
    await dialog.getByTestId('task-dialog-next').click();
    await expect(page).toHaveURL(/\/tasks\/T-01$/);
    const noteLinkAgain = dialog.getByRole('textbox', { name: 'Description' }).getByRole('link', { name: 'Portugal' });
    await expect(noteLinkAgain).toBeVisible();
    await noteLinkAgain.click();
    await expect(page).toHaveURL(/\/notes\//);
    await expect(page.getByTestId('note-title-input')).toHaveValue('Lisbon');

    // Story 75: Note .md files never suggest [[T- task links so Obsidian round-tripping stays intact.
    const noteEditor = page.getByRole('textbox', { name: 'Note editor' });
    await noteEditor.click();
    await noteEditor.press('ControlOrMeta+End');
    await noteEditor.pressSequentially(' [[T-02');
    await expect(page.getByRole('option', { name: /T-02/ })).toHaveCount(0);
  });
});

test('Phone viewport (<768px) shows List view only and opens Task dialog full screen', async ({ page, context, origin }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await post(context, origin, '/auth/setup', admin);
  await post(context, origin, '/tasks', { title: 'Mobile checklist item' });

  await page.goto('/tasks');
  // Story 89: phone shows List view only (no Board, no Columns/List switch).
  await expect(page.getByTestId('tasks-list')).toBeVisible();
  await expect(page.getByTestId('tasks-board')).toHaveCount(0);
  await expect(page.getByRole('radiogroup', { name: 'Layout' })).toHaveCount(0);

  // Tapping the row opens the Task dialog full screen.
  await page.getByTestId('tasks-row-T-01').click();
  const dialog = page.getByTestId('task-dialog');
  await expect(dialog).toBeVisible();
  await expect(page).toHaveURL(/\/tasks\/T-01$/);

  const box = await dialog.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.x).toBeLessThanOrEqual(1);
  expect(box!.y).toBeLessThanOrEqual(1);
  expect(box!.width).toBeGreaterThanOrEqual(388);
  expect(box!.height).toBeGreaterThanOrEqual(840);

  // Story 39: opening a new-task draft on phone and closing without text drops it without saving.
  await dialog.getByTestId('task-dialog-close').click();
  await expect(dialog).toBeHidden();
  await page.getByTestId('header-new-primary').click();
  await expect(dialog).toBeVisible();
  await dialog.getByTestId('task-dialog-close').click();
  await expect(dialog).toBeHidden();

  const tasksRes = await context.request.get(origin + '/api/v1/tasks?view=board');
  await expect(tasksRes).toBeOK();
  const list = (await tasksRes.json() as { items: { ref: string }[] }).items;
  expect(list.map((t) => t.ref)).toEqual(['T-01']);
});

test('Subtask deep link followed immediately by Esc stays open on parent, and 412 conflict warns instead of overwriting', async ({ page, context, origin }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);

  const parent = (await post(context, origin, '/tasks', {
    title: 'Parent project',
    description: 'Initial notes',
  })) as { id: string; ref: string; etag: string };
  const sub = (await post(context, origin, '/tasks', {
    title: 'Deep-linked subtask',
    parent_id: parent.id,
  })) as { id: string; ref: string };

  // Deep link straight to the Subtask and press Esc with zero prior clicks or typing.
  await page.goto(`/tasks/${sub.ref}`);
  const dialog = page.getByTestId('task-dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId('task-dialog-parent-crumb')).toHaveText(`${parent.ref} Parent project`);

  await page.keyboard.press('Escape');
  await expect(page).toHaveURL(new RegExp(`/tasks/${parent.ref}$`));
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId('task-dialog-title')).toHaveValue('Parent project');

  // Intercept/simulate a concurrent save from another device so the next PATCH returns 412.
  const latestRes = await context.request.get(`${origin}/api/v1/tasks/${parent.ref}`);
  const latest = (await latestRes.json()) as { etag: string };
  const otherPatch = await context.request.patch(`${origin}/api/v1/tasks/${parent.ref}`, {
    headers: { Origin: origin, 'If-Match': latest.etag },
    data: { description: 'Edited on another device' },
  });
  await expect(otherPatch).toBeOK();

  // Pause SSE/refetch isn't needed if we intercept the PATCH to guarantee a 412 race even if SSE raced ahead.
  const patchRoutePattern = `**/api/v1/tasks/${parent.id}*`;
  await page.route(patchRoutePattern, async (route) => {
    if (route.request().method() === 'PATCH') {
      await route.fulfill({
        status: 412,
        contentType: 'application/problem+json',
        body: JSON.stringify({ title: 'Precondition Failed', status: 412, detail: 'Task version mismatch' }),
      });
      return;
    }
    await route.continue();
  });

  const titleInput = dialog.getByTestId('task-dialog-title');
  await titleInput.fill('Local conflicting edit');
  await titleInput.blur();

  // Conflict banner appears, and the other device's description was NOT overwritten.
  await expect(dialog.getByTestId('task-dialog-conflict')).toBeVisible();
  const afterConflict = await (await context.request.get(`${origin}/api/v1/tasks/${parent.ref}`)).json() as {
    title: string;
    description: string;
  };
  expect(afterConflict.description).toBe('Edited on another device');
  expect(afterConflict.title).toBe('Parent project');

  // Clicking "Reload latest" clears the conflict banner and loads the server's version.
  await page.unroute(patchRoutePattern);
  await dialog.getByTestId('task-dialog-reload').click();
  await expect(dialog.getByTestId('task-dialog-conflict')).toHaveCount(0);
  await expect(dialog.getByTestId('task-dialog-title')).toHaveValue('Parent project');
  await expect(dialog.getByRole('textbox', { name: 'Description' })).toContainText('Edited on another device');
});

test('Multi-selection (click, Cmd/Ctrl-click, Shift-click) and bulk bar Move, Priority, and Due date with Undo', async ({ page, context, origin }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);

  const colsRes = await context.request.get(origin + '/api/v1/tasks/columns');
  await expect(colsRes).toBeOK();
  const cols = (await colsRes.json() as { items: { id: string; name: string; role?: string }[] }).items;
  const inboxCol = cols.find((c) => c.role === 'inbox')!;

  // Create 3 tasks in Inbox (newest created lands at top: T-03, T-02, T-01).
  await post(context, origin, '/tasks', { title: 'First bulk task', column_id: inboxCol.id });
  await post(context, origin, '/tasks', { title: 'Second bulk task', column_id: inboxCol.id });
  await post(context, origin, '/tasks', { title: 'Third bulk task', column_id: inboxCol.id });

  await page.goto('/tasks');
  const card1 = page.getByTestId('task-card-T-01');
  const card2 = page.getByTestId('task-card-T-02');
  const card3 = page.getByTestId('task-card-T-03');
  await expect(card1).toBeVisible();
  await expect(card2).toBeVisible();
  await expect(card3).toBeVisible();

  // Clicking the round check-off circle checks off a task without opening multi-selection.
  await page.getByTestId('task-check-T-01').click();
  await expect(page.getByTestId('tasks-column-done').getByTestId('task-card-T-01')).toBeVisible();
  await expect(page.getByTestId('tasks-bulk-bar')).toHaveCount(0);
  // Undo check-off so all 3 are back in Inbox for range selection.
  await page
    .locator('.toast', { hasText: 'Checked off T-01' })
    .getByRole('button', { name: 'Undo' })
    .click();
  await expect(page.getByTestId('tasks-column-inbox').getByTestId('task-card-T-01')).toBeVisible();

  // Single-click selects T-03; Shift-click T-01 selects the whole range (T-03, T-02, T-01) and replaces toolbar with bulk bar.
  await card3.click();
  await expect(card3).toHaveAttribute('data-selected', 'true');
  await expect(page.getByTestId('tasks-bulk-bar')).toHaveCount(0);

  await card1.click({ modifiers: ['Shift'] });
  await expect(card3).toHaveAttribute('data-selected', 'true');
  await expect(card2).toHaveAttribute('data-selected', 'true');
  await expect(card1).toHaveAttribute('data-selected', 'true');
  const bulkBar = page.getByTestId('tasks-bulk-bar');
  await expect(bulkBar).toBeVisible();
  await expect(bulkBar).toContainText('3 selected');
  await expect(page.getByRole('radiogroup', { name: 'Layout' })).toHaveCount(0);

  // Cmd/Ctrl-click toggles T-02 out of selection (leaving 2 selected).
  await card2.click({ modifiers: ['ControlOrMeta'] });
  await expect(card2).not.toHaveAttribute('data-selected', 'true');
  await expect(bulkBar).toContainText('2 selected');

  // Bulk Priority -> High on T-03 and T-01.
  await bulkBar.getByTestId('tasks-bulk-priority').click();
  await page.getByRole('menuitem', { name: 'High' }).click();
  await expect(card3.getByLabel('high priority')).toBeVisible();
  await expect(card1.getByLabel('high priority')).toBeVisible();
  await expect(card2.getByLabel('high priority')).toHaveCount(0);

  // Bulk Due date -> custom date 2027-01-15 via shared DatePicker on T-03 and T-01.
  await pickDate(bulkBar.getByTestId('tasks-bulk-due'), '2027-01-15');
  await expect.poll(async () => {
    const [r1, r2, r3] = await Promise.all([
      context.request.get(`${origin}/api/v1/tasks/T-01`).then((r) => r.json() as Promise<{ due_date?: string }>),
      context.request.get(`${origin}/api/v1/tasks/T-02`).then((r) => r.json() as Promise<{ due_date?: string }>),
      context.request.get(`${origin}/api/v1/tasks/T-03`).then((r) => r.json() as Promise<{ due_date?: string }>),
    ]);
    return `${r1.due_date ?? ''}|${r2.due_date ?? ''}|${r3.due_date ?? ''}`;
  }).toBe('2027-01-15||2027-01-15');

  // Bulk Move -> To Do on T-03 and T-01, with Undo toast restoring them to Inbox.
  await bulkBar.getByTestId('tasks-bulk-move').click();
  await page.getByRole('menuitem', { name: 'To Do' }).click();
  const todoColEl = page.getByTestId('tasks-column-to-do');
  await expect(todoColEl.getByTestId('task-card-T-03')).toBeVisible();
  await expect(todoColEl.getByTestId('task-card-T-01')).toBeVisible();

  await page
    .locator('.toast', { hasText: 'Moved 2 tasks to To Do' })
    .getByRole('button', { name: 'Undo' })
    .click();
  const inboxColEl = page.getByTestId('tasks-column-inbox');
  await expect(inboxColEl.getByTestId('task-card-T-03')).toBeVisible();
  await expect(inboxColEl.getByTestId('task-card-T-01')).toBeVisible();

  // Escape clears multi-selection and restores the normal toolbar.
  await page.keyboard.press('Escape');
  await expect(bulkBar).toHaveCount(0);
  await expect(page.getByRole('radiogroup', { name: 'Layout' })).toBeVisible();

  // List view also supports multi-selection and bulk bar.
  await page.getByRole('radio', { name: 'List' }).click();
  await expect(page.getByTestId('tasks-list')).toBeVisible();
  await page.getByTestId('tasks-row-T-03').click();
  await page.getByTestId('tasks-row-T-01').click({ modifiers: ['ControlOrMeta'] });
  await expect(page.getByTestId('tasks-bulk-bar')).toContainText('2 selected');
});

test('Right-click context menu on Cards (single & multi-selection) and shared Task dialog menu', async ({ page, context, origin }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);

  const colsRes = await context.request.get(origin + '/api/v1/tasks/columns');
  await expect(colsRes).toBeOK();
  const cols = (await colsRes.json() as { items: { id: string; name: string; role?: string }[] }).items;
  const inboxCol = cols.find((c) => c.role === 'inbox')!;

  await post(context, origin, '/tasks', { title: 'Context Alpha', column_id: inboxCol.id });
  await post(context, origin, '/tasks', { title: 'Context Beta', column_id: inboxCol.id });

  await page.goto('/tasks');
  const card1 = page.getByTestId('task-card-T-01');
  const card2 = page.getByTestId('task-card-T-02');
  await expect(card1).toBeVisible();
  await expect(card2).toBeVisible();

  // Right-clicking an unselected Card selects it and opens the context menu with Open, Check off, Move to, Priority, Copy, Delete.
  await card1.click({ button: 'right' });
  const menu = page.getByRole('menu', { name: 'Actions for T-01' });
  await expect(menu).toBeVisible();
  await expect(card1).toHaveAttribute('data-selected', 'true');
  await expect(menu.getByRole('menuitem', { name: 'Open' })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Check off' })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Move to' })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Due date' })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Priority' })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Copy link' })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Copy T-01' })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Delete' })).toBeVisible();

  // Move to -> To Do via context submenu.
  await menu.getByRole('menuitem', { name: 'Move to' }).hover();
  const moveSubmenu = page.getByRole('menu', { name: 'Move to stage' });
  await expect(moveSubmenu).toBeVisible();
  await moveSubmenu.getByRole('menuitem', { name: 'To Do' }).click();
  await expect(page.getByTestId('tasks-column-to-do').getByTestId('task-card-T-01')).toBeVisible();

  // Multi-select both Cards, then right-click T-02 -> preserves selection ("2 selected") and sets Medium priority on both.
  await card2.click();
  await page.getByTestId('task-card-T-01').click({ modifiers: ['ControlOrMeta'] });
  await expect(page.getByTestId('tasks-bulk-bar')).toContainText('2 selected');
  await card2.click({ button: 'right' });
  const multiMenu = page.getByRole('menu', { name: 'Actions for 2 selected tasks' });
  await expect(multiMenu).toBeVisible();
  await expect(multiMenu.getByTestId('tasks-context-menu-count')).toHaveText('2 selected');
  await expect(multiMenu.getByRole('menuitem', { name: 'Open' })).toHaveCount(0);
  await multiMenu.getByRole('menuitem', { name: 'Priority' }).hover();
  const prioSubmenu = page.getByRole('menu', { name: 'Set priority' });
  await expect(prioSubmenu).toBeVisible();
  await prioSubmenu.getByRole('menuitem', { name: 'Medium' }).click();
  await expect(card1.getByLabel('medium priority')).toBeVisible();
  await expect(card2.getByLabel('medium priority')).toBeVisible();

  // Shared dialog menu omits "Open" and exposes Priority / Move to submenus inside the modal top layer.
  await page.keyboard.press('Escape');
  await card2.dblclick();
  const dialog = page.getByTestId('task-dialog');
  await expect(dialog).toBeVisible();
  await dialog.getByTestId('task-dialog-menu').click();
  const dialogMenu = dialog.getByRole('menu', { name: 'Actions for T-02' });
  await expect(dialogMenu).toBeVisible();
  await expect(dialogMenu.getByRole('menuitem', { name: 'Open' })).toHaveCount(0);
  await dialogMenu.getByRole('menuitem', { name: 'Priority' }).hover();
  const dialogPrioSub = dialog.getByRole('menu', { name: 'Set priority' });
  await expect(dialogPrioSub).toBeVisible();
  await dialogPrioSub.getByRole('menuitem', { name: 'High' }).click();
  await expect(dialog.getByTestId('task-dialog-priority')).toHaveValue('high');
  await dialog.getByTestId('task-dialog-close').click();
  await expect(dialog).toBeHidden();

  // Right-click Delete moves T-02 to Trash.
  await card2.click({ button: 'right' });
  await page.getByRole('menu', { name: 'Actions for T-02' }).getByRole('menuitem', { name: 'Delete' }).click();
  await expect(page.getByTestId('task-card-T-02')).toHaveCount(0);
});

test('Page-load keyboard navigation across Columns, x check-off keeping selection, and customizable Tasks shortcuts', async ({ page, context, origin }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);

  const colsRes = await context.request.get(origin + '/api/v1/tasks/columns');
  await expect(colsRes).toBeOK();
  const cols = (await colsRes.json() as { items: { id: string; name: string; role?: string }[] }).items;
  const inboxCol = cols.find((c) => c.role === 'inbox')!;
  const doingCol = cols.find((c) => c.name === 'In Progress')!;

  // Leave To Do empty so horizontal navigation verifies skipping empty Columns.
  await post(context, origin, '/tasks', { title: 'Inbox bottom', column_id: inboxCol.id });
  await post(context, origin, '/tasks', { title: 'Inbox top', column_id: inboxCol.id });
  await post(context, origin, '/tasks', { title: 'Doing card', column_id: doingCol.id });

  await page.goto('/tasks');
  await expect(page.getByTestId('task-card-T-02')).toBeVisible();
  await expect(page.getByTestId('task-card-T-03')).toBeVisible();

  // Story 42: first keypress on fresh page load (without clicking!) selects the first Card (T-02 at top of Inbox).
  await page.keyboard.press('j');
  await expect(page.getByTestId('task-card-T-02')).toHaveAttribute('data-selected', 'true');

  // ArrowDown walks to second card in Inbox (T-01), then carries into In Progress (T-03).
  await page.keyboard.press('ArrowDown');
  await expect(page.getByTestId('task-card-T-01')).toHaveAttribute('data-selected', 'true');
  await page.keyboard.press('ArrowDown');
  await expect(page.getByTestId('task-card-T-03')).toHaveAttribute('data-selected', 'true');

  // ArrowLeft jumps across empty To Do back to Inbox (T-02).
  await page.keyboard.press('ArrowLeft');
  await expect(page.getByTestId('task-card-T-02')).toHaveAttribute('data-selected', 'true');

  // ArrowRight skips empty To Do and lands back on In Progress (T-03).
  await page.keyboard.press('ArrowRight');
  await expect(page.getByTestId('task-card-T-03')).toHaveAttribute('data-selected', 'true');

  // Story 42: `x` checks off T-03 and keeps it selected as it moves into Done.
  await page.keyboard.press('x');
  const doneCard = page.getByTestId('tasks-column-done').getByTestId('task-card-T-03');
  await expect(doneCard).toBeVisible();
  await expect(doneCard).toHaveAttribute('data-selected', 'true');
  await expect(doneCard).toHaveAttribute('data-done', 'true');

  // ArrowLeft from Done jumps back to Inbox (T-02) cleanly because selection was preserved.
  await page.keyboard.press('ArrowLeft');
  await expect(page.getByTestId('task-card-T-02')).toHaveAttribute('data-selected', 'true');

  // Story 4: `?` card lists the Tasks shortcuts group, and customizing tasks.complete in Preferences takes effect.
  await page.keyboard.press('?');
  const cheatSheet = page.getByTestId('shortcut-guide');
  await expect(cheatSheet).toBeVisible();
  await expect(cheatSheet).toContainText('Check off');
  await expect(cheatSheet).toContainText('Next task');
  await page.keyboard.press('Escape');
  await expect(cheatSheet).toBeHidden();

  const prefsRes = await context.request.get(origin + '/api/v1/me/preferences');
  await expect(prefsRes).toBeOK();
  const prefsEtag = prefsRes.headers()['etag']!;
  const putShortcuts = await context.request.put(origin + '/api/v1/me/preferences/shortcuts', {
    headers: { Origin: origin, 'If-Match': prefsEtag },
    data: { shortcuts: { 'tasks.complete': 'd' } },
  });
  await expect(putShortcuts).toBeOK();

  await page.reload();
  await expect(page.getByTestId('task-card-T-02')).toBeVisible();
  await page.keyboard.press('j');
  await expect(page.getByTestId('task-card-T-02')).toHaveAttribute('data-selected', 'true');
  // Old default `x` no longer checks off; customized `d` checks off T-02.
  await page.keyboard.press('x');
  await expect(page.getByTestId('tasks-column-inbox').getByTestId('task-card-T-02')).toBeVisible();
  await page.keyboard.press('d');
  await expect(page.getByTestId('tasks-column-done').getByTestId('task-card-T-02')).toBeVisible();
});

test('Single Escape inside task-dialog-description closes dialog (stepping Subtask to parent first) and returns focus to Card or Workbench row', async ({ page, context, origin }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);

  const parent = (await post(context, origin, '/tasks', {
    title: 'Parent task',
    description: 'Initial notes',
  })) as { id: string; ref: string };
  const child = (await post(context, origin, '/tasks', {
    title: 'Child subtask',
    parent_id: parent.id,
  })) as { id: string; ref: string };
  const lookup = (await post(context, origin, '/tasks', {
    title: 'Lookup target',
  })) as { id: string; ref: string };

  await page.goto('/tasks');
  const parentCard = page.getByTestId(`task-card-${parent.ref}`);
  await expect(parentCard).toBeVisible();

  // 1. Open top-level Task, type in description (no autocomplete popup), and press Escape ONCE.
  await parentCard.dblclick();
  const dialog = page.getByTestId('task-dialog');
  await expect(dialog).toBeVisible();
  const descContent = dialog.locator('[data-testid="task-dialog-description"] .cm-content');
  await descContent.click();
  await page.keyboard.press('End');
  await page.keyboard.type(' extra desc');
  await expect(dialog.locator('.cm-tooltip-autocomplete')).toHaveCount(0);

  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(page).toHaveURL(/\/tasks$/);
  await expect(parentCard).toBeFocused();
  await expect(parentCard).toHaveAttribute('data-selected', 'true');

  // Verify the typed description flushed cleanly on close.
  await expect.poll(async () => {
    const res = await context.request.get(`${origin}/api/v1/tasks/${parent.ref}`);
    const body = (await res.json()) as { description: string };
    return body.description;
  }).toContain('extra desc');

  // 2. Open Subtask from parent dialog, type in Subtask description -> 1st Escape steps back to parent, 2nd closes and returns focus to parent Card.
  await page.keyboard.press('Enter');
  await expect(dialog).toBeVisible();
  await dialog.getByTestId(`task-dialog-subtask-${child.ref}`).click();
  await expect(page).toHaveURL(new RegExp(`/tasks/${child.ref}$`));
  await expect(dialog.getByTestId('task-dialog-title')).toHaveValue('Child subtask');

  const subDesc = dialog.locator('[data-testid="task-dialog-description"] .cm-content');
  await subDesc.click();
  await page.keyboard.type('subtask detail');
  await expect(dialog.locator('.cm-tooltip-autocomplete')).toHaveCount(0);

  await page.keyboard.press('Escape');
  await expect(dialog).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/tasks/${parent.ref}$`));
  await expect(dialog.getByTestId('task-dialog-title')).toHaveValue('Parent task');

  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(page).toHaveURL(/\/tasks$/);
  await expect(parentCard).toBeFocused();

  // 3. When [[ autocomplete popup IS open, 1st Escape dismisses popup only and 2nd Escape closes dialog.
  await page.keyboard.press('Enter');
  await expect(dialog).toBeVisible();
  await descContent.click();
  await page.keyboard.press('End');
  await page.keyboard.type(` [[${lookup.ref}`);
  await expect(page.locator('.cm-tooltip-autocomplete')).toBeVisible();

  await page.keyboard.press('Escape');
  await expect(page.locator('.cm-tooltip-autocomplete')).toHaveCount(0);
  await expect(dialog).toBeVisible();

  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(parentCard).toBeFocused();

  // 4. Opened from Workbench: single Escape from description closes Task dialog and returns focus to the triggering Workbench row.
  await page.goto('/calendar');
  await page.getByTestId('workbench-toggle').click();
  const drawer = page.getByTestId('workbench-drawer');
  await expect(drawer).toBeVisible();
  const wbRow = page.getByTestId(`workbench-task-open-${parent.ref}`);
  await expect(wbRow).toBeVisible();
  await wbRow.click();

  await expect(dialog).toBeVisible();
  await descContent.click();
  await page.keyboard.press('End');
  await page.keyboard.type(' via workbench');
  await expect(page.locator('.cm-tooltip-autocomplete')).toHaveCount(0);

  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(drawer).toBeVisible();
  await expect(wbRow).toBeFocused();
});

test('Task dialog keeps Task intact on Enter in title followed by Backspace, while # and Delete still move it to Trash', async ({ page, context, origin }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);

  const colsRes = await context.request.get(origin + '/api/v1/tasks/columns');
  await expect(colsRes).toBeOK();
  const cols = (await colsRes.json() as { items: { id: string; name: string; role?: string }[] }).items;
  const inboxCol = cols.find((c) => c.role === 'inbox')!;

  const task = (await post(context, origin, '/tasks', {
    title: 'Keep me safe on Backspace',
    column_id: inboxCol.id,
  })) as { id: string; ref: string };

  await page.goto('/tasks');
  const card = page.getByTestId(`task-card-${task.ref}`);
  await expect(card).toBeVisible();

  await card.dblclick();
  const dialog = page.getByTestId('task-dialog');
  await expect(dialog).toBeVisible();

  // Edit title, press Enter (which settles title and blurs the input), then press Backspace:
  // the dialog must remain open and the Task must NOT be deleted.
  const titleInput = dialog.getByTestId('task-dialog-title');
  await titleInput.click();
  await titleInput.fill('Updated title before Backspace');
  await titleInput.press('Enter');
  await expect(titleInput).not.toBeFocused();

  await page.keyboard.press('Backspace');
  await expect(dialog).toBeVisible();
  await expect(titleInput).toHaveValue('Updated title before Backspace');
  await expect(page.locator('[data-testid="toast"]:not([data-ending-style])').filter({ hasText: /Trash/ })).toHaveCount(0);

  // Verify backend still has the Task active (not deleted).
  const checkRes = await context.request.get(`${origin}/api/v1/tasks/${task.ref}`);
  await expect(checkRes).toBeOK();
  const checkBody = (await checkRes.json()) as { title: string; deleted_at?: string | null };
  expect(checkBody.title).toBe('Updated title before Backspace');
  expect(checkBody.deleted_at ?? null).toBeNull();

  // Plain Delete inside the Task dialog (when not typing) still moves the Task to Trash with Undo.
  await page.keyboard.press('Delete');
  await expect(dialog).toBeHidden();
  await expect(card).toHaveCount(0);
  const deleteToast = page.locator('[data-testid="toast"]:not([data-ending-style])').filter({ hasText: /Moved .* to Trash/ });
  await expect(deleteToast).toBeVisible();
  await deleteToast.getByRole('button', { name: 'Undo' }).click();
  await expect(card).toBeVisible();

  // `#` inside the Task dialog (when not typing) still moves the Task to Trash.
  await card.dblclick();
  await expect(dialog).toBeVisible();
  await dialog.click({ position: { x: 12, y: 12 } });
  await page.keyboard.press('#');
  await expect(dialog).toBeHidden();
  await expect(card).toHaveCount(0);
});

test('Task dialog and New task dialog expose shared Styled Markdown formatting bar with full toolset minus Attach and @ item link', async ({ page, context, origin }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);

  const task = (await post(context, origin, '/tasks', {
    title: 'Format bar task',
  })) as { id: string; ref: string };

  await page.goto(`/tasks/${task.ref}`);
  const dialog = page.getByTestId('task-dialog');
  await expect(dialog).toBeVisible();

  const bar = dialog.getByTestId('notes-format-bar');
  await expect(bar).toBeVisible();
  await expect(bar).toHaveAttribute('data-format-surface', 'task');
  await expect(bar).toHaveAttribute('data-overflow', 'expanded');

  // Exposes Notes' formatting tools minus Attach and @ Link Outpost item (per ADR-0012 / ADR-0030 / ADR-0038).
  await expect(bar.getByRole('button', { name: 'Text style' })).toBeVisible();
  await expect(bar.getByRole('button', { name: 'Bold' })).toBeVisible();
  await expect(bar.getByRole('button', { name: 'Italic' })).toBeVisible();
  await expect(bar.getByRole('button', { name: 'Checklist' })).toBeVisible();
  await expect(bar.getByRole('button', { name: 'Link' })).toBeVisible();
  await expect(bar.getByRole('button', { name: 'Insert emoji' })).toBeVisible();
  await expect(bar.getByRole('button', { name: 'Table' })).toBeVisible();
  await expect(bar.getByRole('button', { name: 'Horizontal rule' })).toBeVisible();
  await expect(bar.getByRole('button', { name: 'Link Outpost item' })).toHaveCount(0);
  await expect(bar.getByRole('button', { name: /Attach/i })).toHaveCount(0);

  const editor = dialog.getByRole('textbox', { name: 'Description' });
  await editor.click();

  // Opening Text style (Aa) menu: pressing x does not trigger task check-off, and Escape closes only the menu.
  await bar.getByRole('button', { name: 'Text style' }).click();
  const styleMenu = page.getByRole('menu', { name: 'Text style' });
  await expect(styleMenu).toBeVisible();
  await page.keyboard.press('x');
  await expect(dialog.getByTestId(`task-check-${task.ref}`)).not.toHaveAttribute('data-done', 'true');
  await page.keyboard.press('Escape');
  await expect(styleMenu).toHaveCount(0);
  await expect(dialog).toBeVisible();

  // Apply Heading via Text style menu, then Checklist + Bold inline formatting.
  await bar.getByRole('button', { name: 'Text style' }).click();
  await page.getByRole('menuitemradio', { name: 'Heading', exact: true }).click();
  await editor.pressSequentially('Plan');
  await editor.press('Enter');

  const checklistBtn = bar.getByRole('button', { name: 'Checklist' });
  await checklistBtn.click();
  await expect(checklistBtn).toHaveAttribute('aria-pressed', 'true');
  await editor.pressSequentially('Ship ');

  const boldBtn = bar.getByRole('button', { name: 'Bold' });
  await boldBtn.click();
  await expect(boldBtn).toHaveAttribute('aria-pressed', 'true');
  await editor.pressSequentially('toolbar');
  await boldBtn.click();
  await expect(boldBtn).toHaveAttribute('aria-pressed', 'false');

  // Emoji picker opens inside the modal top layer; Escape closes only the picker; selecting inserts UTF-8 emoji.
  await bar.getByRole('button', { name: 'Insert emoji' }).click();
  const emojiPicker = page.getByTestId('emoji-picker');
  await expect(emojiPicker).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(emojiPicker).toHaveCount(0);
  await expect(dialog).toBeVisible();

  await bar.getByRole('button', { name: 'Insert emoji' }).click();
  await expect(emojiPicker).toBeVisible();
  const emojiSearch = emojiPicker.getByRole('searchbox', { name: 'Search emojis' });
  await emojiSearch.fill('rocket');
  const rocketCell = emojiPicker.locator('button[data-emoji="🚀"]').first();
  await expect(rocketCell).toBeVisible();
  await rocketCell.click();
  await expect(emojiPicker).toHaveCount(0);

  // Insert Table and Horizontal rule from the shared formatting bar.
  await editor.press('Enter');
  await editor.press('Enter');
  await bar.getByRole('button', { name: 'Table' }).click();
  await editor.press('ControlOrMeta+End');
  await bar.getByRole('button', { name: 'Horizontal rule' }).click();

  // Blur editor to flush autosave and render idle TableWidget preview.
  await dialog.getByTestId('task-dialog-title').focus();
  await dialog.getByTestId('task-dialog-title').blur();

  await expect.poll(async () => {
    const res = await context.request.get(`${origin}/api/v1/tasks/${task.ref}`);
    return ((await res.json()) as { description: string }).description;
  }).toContain('## Plan');

  const saved = (await (await context.request.get(`${origin}/api/v1/tasks/${task.ref}`)).json()) as { description: string };
  expect(saved.description).toContain('- [ ] Ship **toolbar**🚀');
  expect(saved.description).toContain('| Column A | Column B |');
  expect(saved.description).toContain('---');
  await expect(dialog.locator('[data-testid="task-dialog-description"] table')).toBeVisible();
});

test('Task dialog formatting bar adapts to compact Insert menu on phone look and renders cleanly across Surface styles', async ({ page, context, origin }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);
  const task = (await post(context, origin, '/tasks', {
    title: 'Surface formatting check',
    description: 'Check toolbar styling',
  })) as { id: string; ref: string };

  await page.goto(`/tasks/${task.ref}`);
  const dialog = page.getByTestId('task-dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId('notes-format-bar')).toBeVisible();

  // Verify visual framing across all three desktop Surface styles (inset, hybrid, flat) in light and dark modes.
  const readings: Record<string, { radius: string; barVisible: boolean; overflowX: boolean }> = {};
  for (const mode of ['light', 'dark'] as const) {
    for (const surface of ['inset', 'hybrid', 'flat'] as const) {
      await page.evaluate(({ nextSurface, nextMode }) => {
        document.documentElement.dataset.surface = nextSurface;
        document.documentElement.dataset.mode = nextMode;
      }, { nextSurface: surface, nextMode: mode });

      const metrics = await dialog.evaluate((el) => {
        const desc = el.querySelector<HTMLElement>('.task-dialog-description');
        const bar = el.querySelector<HTMLElement>('[data-testid="notes-format-bar"]');
        const slot = el.querySelector<HTMLElement>('.notes-standalone-format-slot');
        const descRect = desc?.getBoundingClientRect();
        const barRect = bar?.getBoundingClientRect();
        return {
          radius: desc ? getComputedStyle(desc).borderRadius : '',
          barVisible: Boolean(barRect && barRect.width > 0 && barRect.height >= 32),
          overflowX: Boolean(slot && descRect && barRect && barRect.right > descRect.right + 1),
        };
      });
      readings[`${surface}-${mode}`] = metrics;
      expect(metrics.barVisible, `${surface} ${mode} bar visible`).toBe(true);
      expect(metrics.overflowX, `${surface} ${mode} bar fits container`).toBe(false);
    }
  }
  // Flat Architectural tightens the description box radius relative to Inset & Cards / Inset & Flat.
  expect(readings['flat-light']!.radius).not.toBe(readings['inset-light']!.radius);
  expect(readings['flat-dark']!.radius).not.toBe(readings['inset-dark']!.radius);

  // Switch to phone look: formatting bar collapses Table & Horizontal rule into the compact Insert (+) menu with edge-to-edge hairline framing.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await expect(dialog).toBeVisible();

  const phoneBar = dialog.getByTestId('notes-format-bar');
  await expect(phoneBar).toBeVisible();
  await expect(phoneBar).toHaveAttribute('data-format-surface', 'task');
  await expect(phoneBar).toHaveAttribute('data-overflow', 'compact');

  const insertTrigger = phoneBar.getByTestId('notes-format-insert-trigger');
  await expect(insertTrigger).toBeVisible();
  await expect(phoneBar.getByRole('button', { name: 'Table' })).toHaveCount(0);
  await expect(phoneBar.getByRole('button', { name: 'Horizontal rule' })).toHaveCount(0);

  const phoneLayout = await dialog.evaluate((el) => {
    const desc = el.querySelector<HTMLElement>('.task-dialog-description');
    const main = el.querySelector<HTMLElement>('[data-testid="task-dialog-main"]');
    const fields = el.querySelector<HTMLElement>('[data-testid="task-dialog-fields"]');
    const descRect = desc?.getBoundingClientRect();
    const fieldsRect = fields?.getBoundingClientRect();
    return {
      descRadius: desc ? getComputedStyle(desc).borderRadius : '',
      mainOverflowX: main ? main.scrollWidth > main.clientWidth + 1 : true,
      descOverlapsFields: Boolean(descRect && fieldsRect && descRect.bottom > fieldsRect.top + 1),
    };
  });
  expect(phoneLayout.descRadius).toBe('0px');
  expect(phoneLayout.mainOverflowX).toBe(false);
  expect(phoneLayout.descOverlapsFields).toBe(false);

  // Open compact Insert menu on phone and insert a Horizontal rule.
  await dialog.getByRole('textbox', { name: 'Description' }).click();
  await insertTrigger.click();
  const insertMenu = page.getByTestId('notes-format-insert-menu');
  await expect(insertMenu).toBeVisible();
  await expect(insertMenu.getByRole('menuitem', { name: 'Table' })).toBeVisible();
  await insertMenu.getByRole('menuitem', { name: 'Horizontal rule' }).click();
  await expect(insertMenu).toHaveCount(0);
  await expect(dialog).toBeVisible();

  await dialog.getByTestId('task-dialog-title').focus();
  await dialog.getByTestId('task-dialog-title').blur();
  await expect.poll(async () => {
    const res = await context.request.get(`${origin}/api/v1/tasks/${task.ref}`);
    return ((await res.json()) as { description: string }).description;
  }).toContain('---');

  // Verify New task dialog (NewTaskDialogBody) also renders the shared formatting bar and saves formatted drafts.
  await dialog.getByTestId('task-dialog-close').click();
  await expect(dialog).toBeHidden();

  await page.getByTestId('header-new-primary').click();
  await expect(dialog).toBeVisible();
  const draftBar = dialog.getByTestId('notes-format-bar');
  await expect(draftBar).toBeVisible();
  await expect(draftBar).toHaveAttribute('data-format-surface', 'task');
  await expect(draftBar).toHaveAttribute('data-overflow', 'compact');

  await dialog.getByTestId('task-dialog-title').fill('Draft formatted task');
  const draftEditor = dialog.getByRole('textbox', { name: 'Description' });
  await draftEditor.click();
  await draftBar.getByRole('button', { name: 'Italic' }).click();
  await draftEditor.pressSequentially('Draft note');
  await draftBar.getByRole('button', { name: 'Italic' }).click();
  await dialog.getByTestId('task-dialog-save').click();
  await expect(dialog).toBeHidden();

  await expect.poll(async () => {
    const res = await context.request.get(`${origin}/api/v1/tasks/T-02`);
    if (!res.ok()) return '';
    const body = (await res.json()) as { title: string; description: string };
    return `${body.title}|${body.description}`;
  }).toBe('Draft formatted task|*Draft note*');
});

