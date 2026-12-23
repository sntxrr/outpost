import { admin, expect, post, test } from './instance';

test.use({ preSeedAdmin: true });

function currentMonthKeyAndLabel(): { key: string; label: string } {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const label = new Intl.DateTimeFormat(undefined, {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(Date.UTC(y, now.getMonth(), 15)));
  return { key: `${y}-${m}`, label };
}

function localTodayISO(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

test('Archive view month grouping, detail open, Unarchive with Undo, and Done "Archive all done" with Undo', async ({
  page,
  context,
  origin,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);

  const colsRes = await context.request.get(`${origin}/api/v1/tasks/columns`);
  await expect(colsRes).toBeOK();
  const cols = (await colsRes.json() as { items: Array<{ id: string; name: string; role?: string }> }).items;
  const inboxID = cols.find((c) => c.role === 'inbox')!.id;

  const doneOne = (await post(context, origin, '/tasks', {
    title: 'Ship release notes',
    column_id: inboxID,
  })) as { id: string; ref: string };
  const doneOneSub = (await post(context, origin, '/tasks', {
    title: 'Draft changelog',
    parent_id: doneOne.id,
  })) as { id: string; ref: string };
  const doneTwo = (await post(context, origin, '/tasks', {
    title: 'Verify backups',
    column_id: inboxID,
  })) as { id: string; ref: string };
  const openTask = (await post(context, origin, '/tasks', {
    title: 'Keep active in Inbox',
    column_id: inboxID,
  })) as { id: string; ref: string };

  // Complete doneOne and doneTwo into Done.
  await post(context, origin, `/tasks/${doneOne.id}/complete`, {});
  await post(context, origin, `/tasks/${doneTwo.id}/complete`, {});

  await page.goto('/tasks');
  const doneCol = page.getByTestId('tasks-column-done');
  await expect(doneCol.getByTestId(`task-card-${doneOne.ref}`)).toBeVisible();
  await expect(doneCol.getByTestId(`task-card-${doneTwo.ref}`)).toBeVisible();

  // Story 12 & 33: Done Column menu "Archive all done" archives finished tasks with Undo.
  await page.getByTestId('tasks-column-menu-done').click();
  await page.getByRole('menuitem', { name: 'Archive all done' }).click();

  await expect(doneCol.getByTestId(`task-card-${doneOne.ref}`)).toHaveCount(0);
  await expect(doneCol.getByTestId(`task-card-${doneTwo.ref}`)).toHaveCount(0);
  await expect(page.getByTestId('tasks-column-inbox').getByTestId(`task-card-${openTask.ref}`)).toBeVisible();

  // Undo restores both archived tasks back to Done.
  await page
    .locator('.toast', { hasText: 'Archived 2 tasks' })
    .getByRole('button', { name: 'Undo' })
    .click();
  await expect(doneCol.getByTestId(`task-card-${doneOne.ref}`)).toBeVisible();
  await expect(doneCol.getByTestId(`task-card-${doneTwo.ref}`)).toBeVisible();

  // Archive all done again so they live in Archive view.
  await page.getByTestId('tasks-column-menu-done').click();
  await page.getByRole('menuitem', { name: 'Archive all done' }).click();
  await expect(doneCol.getByTestId(`task-card-${doneOne.ref}`)).toHaveCount(0);

  // Switch to Archive view: grouped by month finished with Unarchive and click-to-open detail.
  await page.getByTestId('tasks-side-archive').click();
  await expect(page.getByTestId('tasks-archive')).toBeVisible();

  const { key, label } = currentMonthKeyAndLabel();
  const group = page.getByTestId(`tasks-archive-group-${key}`);
  await expect(group).toBeVisible();
  await expect(group.locator('h2')).toContainText(`${label} · 2`);
  await expect(group.getByTestId(`tasks-archive-row-${doneOne.ref}`)).toContainText('Ship release notes');
  await expect(group.getByTestId(`tasks-archive-row-${doneTwo.ref}`)).toContainText('Verify backups');

  // Clicking an archived task opens its Task dialog with the archived banner and its archived subtasks.
  await page.getByTestId(`tasks-archive-open-${doneOne.ref}`).click();
  const dialog = page.getByTestId('task-dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId('task-dialog-title')).toHaveValue('Ship release notes');
  await expect(dialog.getByTestId('task-dialog-archived-banner')).toBeVisible();
  await expect(dialog.getByTestId(`task-dialog-subtask-${doneOneSub.ref}`)).toContainText('Draft changelog');
  await dialog.getByTestId('task-dialog-close').click();
  await expect(dialog).toBeHidden();

  // Unarchive doneOne -> disappears from Archive, Undo re-archives it, Unarchive again -> back on Board.
  await page.getByTestId(`tasks-unarchive-${doneOne.ref}`).click();
  await expect(page.getByTestId(`tasks-archive-row-${doneOne.ref}`)).toHaveCount(0);
  await page
    .locator('.toast', { hasText: `Unarchived ${doneOne.ref}` })
    .getByRole('button', { name: 'Undo' })
    .click();
  await expect(page.getByTestId(`tasks-archive-row-${doneOne.ref}`)).toBeVisible();

  await page.getByTestId(`tasks-unarchive-${doneOne.ref}`).click();
  await expect(page.getByTestId(`tasks-archive-row-${doneOne.ref}`)).toHaveCount(0);
  await page.getByTestId('tasks-sidebar').getByRole('button', { name: 'Board', exact: true }).click();
  await expect(page.getByTestId('tasks-column-done').getByTestId(`task-card-${doneOne.ref}`)).toBeVisible();
});

async function createAndBulkTransitionTasks(
  context: Parameters<typeof post>[0],
  origin: string,
  count: number,
  prefix: string,
  action: 'archive' | 'delete',
): Promise<string[]> {
  const createdIDs: string[] = [];
  for (let batch = 0; batch < count; batch += 10) {
    const slice = Array.from({ length: Math.min(10, count - batch) }, (_, i) => batch + i + 1);
    const created = await Promise.all(
      slice.map((n) =>
        post(context, origin, '/tasks', { title: `${prefix} ${n}` }) as Promise<{ id: string }>,
      ),
    );
    createdIDs.push(...created.map((t) => t.id));
  }
  for (let i = 0; i < createdIDs.length; i += 100) {
    await post(context, origin, '/tasks/bulk', {
      action,
      task_ids: createdIDs.slice(i, i + 100),
    });
  }
  return createdIDs;
}

test('Archive view auto-loads pages on scroll without Load more and recovers from page errors via Try again', async ({
  page,
  context,
  origin,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);

  // Create 102 tasks and bulk-archive them so GET /api/v1/tasks?view=archive&limit=50 spans 3 pages (50 + 50 + 2).
  await createAndBulkTransitionTasks(context, origin, 102, 'Archived item', 'archive');

  await page.goto('/tasks?view=archive');
  const archiveView = page.getByTestId('tasks-archive');
  const rows = archiveView.locator('[data-testid^="tasks-archive-row-"]');
  const listEnd = archiveView.getByTestId('tasks-archive-list-end');

  await expect(archiveView).toBeVisible();
  await expect(rows).toHaveCount(50);
  await expect(archiveView.getByRole('button', { name: 'Load more' })).toHaveCount(0);
  await expect(listEnd).toHaveText('Loading more archived tasks…');

  let page3Cursor: string | null = null;
  let failPage3 = true;
  let page3FailureCount = 0;

  await page.route(
    (url) =>
      url.pathname === '/api/v1/tasks'
      && url.searchParams.get('view') === 'archive'
      && url.searchParams.has('after'),
    async (route) => {
      const after = new URL(route.request().url()).searchParams.get('after');
      if (page3Cursor === null) {
        const response = await route.fetch();
        const json = (await response.json()) as { next_cursor?: string | null };
        page3Cursor = json.next_cursor ?? null;
        await route.fulfill({ response });
        return;
      }
      if (after === page3Cursor && failPage3) {
        page3FailureCount += 1;
        await route.fulfill({
          status: 500,
          contentType: 'application/problem+json',
          body: '{"title":"Internal Server Error","status":500}',
        });
        return;
      }
      await route.continue().catch(() => {});
    },
  );

  // Scrolling to the end auto-loads page 2 (50 -> 100 rows) without cascading into page 3.
  await listEnd.scrollIntoViewIfNeeded();
  await expect(rows).toHaveCount(100);
  await expect(listEnd).toHaveText('Loading more archived tasks…');
  expect(page3Cursor).toBeTruthy();
  expect(page3FailureCount).toBe(0);

  // Scrolling to the end of page 2 triggers page 3, which fails: loaded rows stay intact and no retry loop occurs
  // (QueryClient's default retry: 1 performs 1 initial attempt + 1 retry = 2 failed requests, then stops).
  await listEnd.scrollIntoViewIfNeeded();
  await expect(listEnd).toContainText('More archived tasks could not be loaded.');
  await expect(listEnd.getByRole('button', { name: 'Try again' })).toBeVisible();
  await expect(rows).toHaveCount(100);
  expect(page3FailureCount).toBe(2);

  // Allowing page 3 and clicking Try again loads the remaining 2 archived tasks and shows end-of-list status.
  failPage3 = false;
  await listEnd.getByRole('button', { name: 'Try again' }).click();
  await expect(rows).toHaveCount(102);
  await expect(listEnd).toHaveText('No more archived tasks');

  const ids = await rows.evaluateAll((els) => els.map((el) => el.getAttribute('data-task-id')));
  expect(new Set(ids).size).toBe(102);
});

test('Trash view auto-loads pages on scroll without Load more and recovers from page errors via Try again', async ({
  page,
  context,
  origin,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);

  // Create 102 tasks and bulk-delete them so GET /api/v1/tasks?view=trash&limit=50 spans 3 pages (50 + 50 + 2).
  await createAndBulkTransitionTasks(context, origin, 102, 'Trashed item', 'delete');

  await page.goto('/tasks?view=trash');
  const trashView = page.getByTestId('tasks-trash');
  const rows = trashView.locator('[data-testid^="tasks-trash-row-"]');
  const listEnd = trashView.getByTestId('tasks-trash-list-end');

  await expect(trashView).toBeVisible();
  await expect(rows).toHaveCount(50);
  await expect(trashView.getByRole('button', { name: 'Load more' })).toHaveCount(0);
  await expect(listEnd).toHaveText('Loading more trashed tasks…');

  let page3Cursor: string | null = null;
  let failPage3 = true;
  let page3FailureCount = 0;

  await page.route(
    (url) =>
      url.pathname === '/api/v1/tasks'
      && url.searchParams.get('view') === 'trash'
      && url.searchParams.has('after'),
    async (route) => {
      const after = new URL(route.request().url()).searchParams.get('after');
      if (page3Cursor === null) {
        const response = await route.fetch();
        const json = (await response.json()) as { next_cursor?: string | null };
        page3Cursor = json.next_cursor ?? null;
        await route.fulfill({ response });
        return;
      }
      if (after === page3Cursor && failPage3) {
        page3FailureCount += 1;
        await route.fulfill({
          status: 500,
          contentType: 'application/problem+json',
          body: '{"title":"Internal Server Error","status":500}',
        });
        return;
      }
      await route.continue().catch(() => {});
    },
  );

  // Scrolling to the end auto-loads page 2 (50 -> 100 rows) without cascading into page 3.
  await listEnd.scrollIntoViewIfNeeded();
  await expect(rows).toHaveCount(100);
  await expect(listEnd).toHaveText('Loading more trashed tasks…');
  expect(page3Cursor).toBeTruthy();
  expect(page3FailureCount).toBe(0);

  // Scrolling to the end of page 2 triggers page 3, which fails: loaded rows stay intact and no retry loop occurs.
  await listEnd.scrollIntoViewIfNeeded();
  await expect(listEnd).toContainText('More trashed tasks could not be loaded.');
  await expect(listEnd.getByRole('button', { name: 'Try again' })).toBeVisible();
  await expect(rows).toHaveCount(100);
  expect(page3FailureCount).toBe(2);

  // Allowing page 3 and clicking Try again loads the remaining 2 trashed tasks and shows end-of-list status.
  failPage3 = false;
  await listEnd.getByRole('button', { name: 'Try again' }).click();
  await expect(rows).toHaveCount(102);
  await expect(listEnd).toHaveText('No more trashed tasks');

  const ids = await rows.evaluateAll((els) => els.map((el) => el.getAttribute('data-task-id')));
  expect(new Set(ids).size).toBe(102);
});

test('Trash view shows standalone Subtask parent info, Restore with Undo, Delete forever confirm, and Empty Trash confirm', async ({
  page,
  context,
  origin,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);

  const parent = (await post(context, origin, '/tasks', { title: 'Annual audit' })) as { id: string; ref: string };
  const sub = (await post(context, origin, '/tasks', {
    title: 'Collect receipts',
    parent_id: parent.id,
  })) as { id: string; ref: string };
  const taskA = (await post(context, origin, '/tasks', { title: 'Old draft task' })) as { id: string; ref: string };
  const taskB = (await post(context, origin, '/tasks', { title: 'Temporary scratch task' })) as { id: string; ref: string };

  // Trash standalone subtask + two top-level tasks.
  for (const id of [sub.id, taskA.id, taskB.id]) {
    const delRes = await context.request.delete(`${origin}/api/v1/tasks/${id}`, {
      headers: { Origin: origin },
    });
    expect(delRes.status()).toBe(204);
  }

  await page.goto('/tasks');
  await page.getByTestId('tasks-side-trash').click();
  await expect(page.getByTestId('tasks-trash')).toBeVisible();
  await expect(page.getByTestId('tasks-trash-retention-note')).toHaveText(
    'Items in Trash are permanently deleted after 30 days.',
  );

  // Verify API exposes retention_days on view=trash and omits it on non-trash views.
  const trashApiRes = await context.request.get(`${origin}/api/v1/tasks?view=trash`);
  expect(trashApiRes.status()).toBe(200);
  const trashApiJson = (await trashApiRes.json()) as { retention_days?: number };
  expect(trashApiJson.retention_days).toBe(30);

  const boardApiRes = await context.request.get(`${origin}/api/v1/tasks?view=board`);
  expect(boardApiRes.status()).toBe(200);
  const boardApiJson = (await boardApiRes.json()) as Record<string, unknown>;
  expect('retention_days' in boardApiJson).toBe(false);

  // Standalone trashed Subtask displays its parent's name.
  await expect(page.getByTestId(`tasks-trash-row-${sub.ref}`)).toContainText('Collect receipts');
  await expect(page.getByTestId(`tasks-trash-parent-${sub.ref}`)).toContainText('Annual audit');

  // Restore taskA with Undo -> Undo sends it back to Trash; Restore again -> back on Board.
  await page.getByTestId(`tasks-restore-${taskA.ref}`).click();
  await expect(page.getByTestId(`tasks-trash-row-${taskA.ref}`)).toHaveCount(0);
  await page
    .locator('.toast', { hasText: `Restored ${taskA.ref}` })
    .getByRole('button', { name: 'Undo' })
    .click();
  await expect(page.getByTestId(`tasks-trash-row-${taskA.ref}`)).toBeVisible();

  await page.getByTestId(`tasks-restore-${taskA.ref}`).click();
  await expect(page.getByTestId(`tasks-trash-row-${taskA.ref}`)).toHaveCount(0);

  // Delete forever on taskB opens confirmation dialog; Cancel keeps it, Confirm purges permanently.
  await page.getByTestId(`tasks-delete-forever-${taskB.ref}`).click();
  const deleteDialog = page.getByTestId('tasks-delete-forever-dialog');
  await expect(deleteDialog).toBeVisible();
  await deleteDialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(deleteDialog).toBeHidden();
  await expect(page.getByTestId(`tasks-trash-row-${taskB.ref}`)).toBeVisible();

  await page.getByTestId(`tasks-delete-forever-${taskB.ref}`).click();
  await expect(deleteDialog).toBeVisible();
  await deleteDialog.getByRole('button', { name: 'Delete permanently' }).click();
  await expect(deleteDialog).toBeHidden();
  await expect(page.getByTestId(`tasks-trash-row-${taskB.ref}`)).toHaveCount(0);

  const purgedRes = await context.request.get(`${origin}/api/v1/tasks/${taskB.id}`);
  expect(purgedRes.status()).toBe(404);

  // Empty Trash opens confirmation dialog and permanently clears remaining Trash items.
  await page.getByTestId('tasks-empty-trash').click();
  const emptyDialog = page.getByTestId('tasks-empty-trash-dialog');
  await expect(emptyDialog).toBeVisible();
  await emptyDialog.getByRole('button', { name: 'Empty Trash' }).click();
  await expect(emptyDialog).toBeHidden();
  await expect(page.getByTestId('tasks-trash-empty')).toBeVisible();

  // Verify restored taskA is back on the Board.
  await page.getByTestId('tasks-sidebar').getByRole('button', { name: 'Board', exact: true }).click();
  await expect(page.getByTestId(`task-card-${taskA.ref}`)).toBeVisible();
});

test('Bulk bar Archive/Delete, context & dialog menus, and e/#/Delete shortcuts with Undo', async ({
  page,
  context,
  origin,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);

  const today = localTodayISO();
  const t1 = (await post(context, origin, '/tasks', { title: 'Alpha task', due_date: today })) as { id: string; ref: string };
  const t2 = (await post(context, origin, '/tasks', { title: 'Beta task', due_date: today })) as { id: string; ref: string };
  const t3 = (await post(context, origin, '/tasks', { title: 'Gamma task' })) as { id: string; ref: string };

  await page.goto('/tasks');
  const card1 = page.getByTestId(`task-card-${t1.ref}`);
  const card2 = page.getByTestId(`task-card-${t2.ref}`);
  const card3 = page.getByTestId(`task-card-${t3.ref}`);
  await expect(card1).toBeVisible();
  await expect(card2).toBeVisible();
  await expect(card3).toBeVisible();

  // Story 43: Bulk bar Archive + Undo on two selected Cards.
  await card1.click();
  await card2.click({ modifiers: ['ControlOrMeta'] });
  const bulkBar = page.getByTestId('tasks-bulk-bar');
  await expect(bulkBar).toContainText('2 selected');
  await bulkBar.getByTestId('tasks-bulk-archive').click();
  await expect(card1).toHaveCount(0);
  await expect(card2).toHaveCount(0);
  await page
    .locator('.toast', { hasText: 'Archived 2 tasks' })
    .getByRole('button', { name: 'Undo' })
    .click();
  await expect(card1).toBeVisible();
  await expect(card2).toBeVisible();

  // Story 43: Bulk bar Delete + Undo on two selected Cards.
  await card1.click();
  await card2.click({ modifiers: ['ControlOrMeta'] });
  await bulkBar.getByTestId('tasks-bulk-delete').click();
  await expect(card1).toHaveCount(0);
  await expect(card2).toHaveCount(0);
  await page
    .locator('.toast', { hasText: 'Moved 2 tasks to Trash' })
    .getByRole('button', { name: 'Undo' })
    .click();
  await expect(card1).toBeVisible();
  await expect(card2).toBeVisible();

  // Story 44: Right-click context menu Archive + Undo.
  await card3.click({ button: 'right' });
  const ctxMenu = page.getByRole('menu', { name: `Actions for ${t3.ref}` });
  await expect(ctxMenu.getByRole('menuitem', { name: 'Archive' })).toBeVisible();
  await expect(ctxMenu.getByRole('menuitem', { name: 'Move to Trash' })).toBeVisible();
  await ctxMenu.getByRole('menuitem', { name: 'Archive' }).click();
  await expect(card3).toHaveCount(0);
  await page
    .locator('.toast', { hasText: `Archived ${t3.ref}` })
    .getByRole('button', { name: 'Undo' })
    .click();
  await expect(card3).toBeVisible();

  // Story 44: Board shortcuts `e` (Archive) and `#` (Trash) with Undo.
  await card3.click();
  await page.keyboard.press('e');
  await expect(card3).toHaveCount(0);
  await page
    .locator('.toast', { hasText: `Archived ${t3.ref}` })
    .getByRole('button', { name: 'Undo' })
    .click();
  await expect(card3).toBeVisible();

  await card3.click();
  await page.keyboard.press('#');
  await expect(card3).toHaveCount(0);
  await page
    .locator('.toast', { hasText: 'Moved "Gamma task" to Trash' })
    .getByRole('button', { name: 'Undo' })
    .click();
  await expect(card3).toBeVisible();

  // Story 44: List view `Delete` shortcut with Undo.
  await page.getByRole('radio', { name: 'List' }).click();
  const listRow3 = page.getByTestId(`tasks-row-${t3.ref}`);
  await expect(listRow3).toBeVisible();
  await listRow3.click();
  await page.keyboard.press('Delete');
  await expect(listRow3).toHaveCount(0);
  await page
    .locator('.toast', { hasText: 'Moved "Gamma task" to Trash' })
    .getByRole('button', { name: 'Undo' })
    .click();
  await expect(listRow3).toBeVisible();

  // Story 44: Today view `e` shortcut with Undo.
  await page.getByTestId('tasks-side-today').click();
  const todayRow1 = page.getByTestId(`tasks-row-${t1.ref}`);
  await expect(todayRow1).toBeVisible();
  await todayRow1.click();
  await page.keyboard.press('e');
  await expect(todayRow1).toHaveCount(0);
  await page
    .locator('.toast', { hasText: `Archived ${t1.ref}` })
    .getByRole('button', { name: 'Undo' })
    .click();
  await expect(todayRow1).toBeVisible();

  // Story 38 & 44: Dialog `⋯` menu Archive + Undo, and dialog `e` / `#` / `Delete` shortcuts + Undo.
  await page.getByTestId('tasks-sidebar').getByRole('button', { name: 'Board', exact: true }).click();
  await card3.dblclick();
  const dialog = page.getByTestId('task-dialog');
  await expect(dialog).toBeVisible();

  // Typing `e` inside the title input does not archive the open task.
  const titleInput = dialog.getByTestId('task-dialog-title');
  await titleInput.click();
  await titleInput.press('End');
  await titleInput.press('e');
  await expect(dialog).toBeVisible();
  await titleInput.press('Backspace');
  await titleInput.blur();

  // Dialog `⋯` menu Archive closes dialog and offers Undo.
  await dialog.getByTestId('task-dialog-menu').click();
  await dialog.getByRole('menu', { name: `Actions for ${t3.ref}` }).getByRole('menuitem', { name: 'Archive' }).click();
  await expect(dialog).toBeHidden();
  await expect(card3).toHaveCount(0);
  await page
    .locator('.toast', { hasText: `Archived ${t3.ref}` })
    .getByRole('button', { name: 'Undo' })
    .click();
  await expect(card3).toBeVisible();

  // Dialog `e` shortcut while not typing archives and closes with Undo.
  await card3.dblclick();
  await expect(dialog).toBeVisible();
  await dialog.getByTestId('task-dialog-ref').click();
  await page.keyboard.press('e');
  await expect(dialog).toBeHidden();
  await expect(card3).toHaveCount(0);
  await page
    .locator('.toast', { hasText: `Archived ${t3.ref}` })
    .getByRole('button', { name: 'Undo' })
    .click();
  await expect(card3).toBeVisible();

  // Dialog `#` shortcut trashes and closes with Undo.
  await card3.dblclick();
  await expect(dialog).toBeVisible();
  await dialog.getByTestId('task-dialog-ref').click();
  await page.keyboard.press('#');
  await expect(dialog).toBeHidden();
  await expect(card3).toHaveCount(0);
  await page
    .locator('.toast', { hasText: 'Moved "Gamma task" to Trash' })
    .getByRole('button', { name: 'Undo' })
    .click();
  await expect(card3).toBeVisible();

  // Dialog `Delete` shortcut trashes and closes with Undo.
  await card3.dblclick();
  await expect(dialog).toBeVisible();
  await dialog.getByTestId('task-dialog-ref').click();
  await page.keyboard.press('Delete');
  await expect(dialog).toBeHidden();
  await expect(card3).toHaveCount(0);
  await page
    .locator('.toast', { hasText: 'Moved "Gamma task" to Trash' })
    .getByRole('button', { name: 'Undo' })
    .click();
  await expect(card3).toBeVisible();
});

test('Trash view displays API retention_days and falls back to 30 days on older Instances', async ({
  page,
  context,
  origin,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);

  const task = (await post(context, origin, '/tasks', { title: 'Retention check task' })) as {
    id: string;
    ref: string;
  };
  const delRes = await context.request.delete(`${origin}/api/v1/tasks/${task.id}`, {
    headers: { Origin: origin },
  });
  expect(delRes.status()).toBe(204);

  const realRes = await context.request.get(`${origin}/api/v1/tasks?view=trash`);
  expect(realRes.status()).toBe(200);
  const realJson = (await realRes.json()) as Record<string, unknown>;
  expect(realJson.retention_days).toBe(30);

  let mode: 'custom' | 'legacy' = 'custom';
  await page.route(
    (url) => url.pathname === '/api/v1/tasks' && url.searchParams.get('view') === 'trash',
    async (route) => {
      const payload = { ...realJson };
      if (mode === 'custom') {
        payload.retention_days = 45;
      } else {
        delete payload.retention_days;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(payload),
      });
    },
  );

  await page.goto('/tasks?view=trash');
  await expect(page.getByTestId(`tasks-trash-row-${task.ref}`)).toBeVisible();
  await expect(page.getByTestId('tasks-trash-retention-note')).toHaveText(
    'Items in Trash are permanently deleted after 45 days.',
  );

  mode = 'legacy';
  await page.reload();
  await expect(page.getByTestId(`tasks-trash-row-${task.ref}`)).toBeVisible();
  await expect(page.getByTestId('tasks-trash-retention-note')).toHaveText(
    'Items in Trash are permanently deleted after 30 days.',
  );
});
