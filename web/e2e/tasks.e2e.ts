import { admin, expect, post, setPreferences, test } from './instance';

test.use({ preSeedAdmin: true });

function localISO(offsetDays = 0): string {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

test('Tasks Board renders 4 default Columns, supports quick-add (c/n/+ New), check-off synced with Done, and live SSE Rail badge', async ({ page, context, origin }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);

  // Navigate to Tasks via Alt+Shift+T from Mail, and confirm Rail badge is hidden at zero.
  await page.goto('/mail');
  const rail = page.getByTestId('navigation-rail');
  await expect(rail).toBeVisible();
  await expect(page.getByTestId('nav-tasks')).toBeVisible();
  await expect(page.getByTestId('header-new-primary')).toBeEnabled();
  await expect(rail.getByTestId('tasks-rail-dot')).toHaveCount(0);
  await expect(rail.getByTestId('tasks-rail-count')).toHaveCount(0);

  await page.keyboard.press('Alt+Shift+KeyT');
  await expect(page).toHaveURL(/\/tasks/);

  // Default 4 Columns appear in Board order: Inbox, To Do, In Progress, Done.
  const board = page.getByTestId('tasks-board');
  await expect(board.locator('.tasks-column-header h2')).toHaveText([
    'Inbox',
    'To Do',
    'In Progress',
    'Done',
  ]);

  // Sidebar holds Board, Today, Upcoming, Archive, Trash, and the bottom Tasks settings link.
  const sidebar = page.getByTestId('tasks-sidebar');
  await expect(sidebar.getByRole('button', { name: 'Board', exact: true })).toBeVisible();
  await expect(sidebar.getByRole('button', { name: 'Today', exact: true })).toBeVisible();
  await expect(sidebar.getByRole('button', { name: 'Upcoming', exact: true })).toBeVisible();
  await expect(sidebar.getByRole('button', { name: 'Archive', exact: true })).toBeVisible();
  await expect(sidebar.getByRole('button', { name: 'Trash', exact: true })).toBeVisible();
  await expect(page.getByTestId('tasks-settings-link')).toHaveAttribute('href', '/settings/tasks');

  // Story 7: pressing `c` focuses quick-add at the top of Inbox; Enter creates T-01 and stays open.
  await page.keyboard.press('c');
  const quickAdd = page.getByTestId('tasks-quick-add-input');
  await expect(quickAdd).toBeVisible();
  await expect(quickAdd).toBeFocused();
  await quickAdd.fill('Buy coffee beans');
  await quickAdd.press('Enter');

  const inboxCol = page.getByTestId('tasks-column-inbox');
  const doneCol = page.getByTestId('tasks-column-done');
  await expect(inboxCol.getByTestId('task-card-T-01')).toContainText('Buy coffee beans');
  await expect(inboxCol.getByTestId('task-card-T-01')).toContainText('T-01');
  await expect(quickAdd).toBeFocused();
  await quickAdd.press('Escape');
  await expect(quickAdd).toHaveCount(0);

  // Story 7: pressing `n` also focuses Inbox quick-add, and clicking + New does too.
  // Hold the POST until the input commits disabled so focus restoration after
  // re-enabling is exercised deterministically even on a fast machine.
  await page.keyboard.press('n');
  await expect(quickAdd).toBeFocused();
  await quickAdd.fill('Write weekly notes');
  let releaseCreate!: () => void;
  const createGate = new Promise<void>((resolve) => {
    releaseCreate = resolve;
  });
  const tasksCreateURL = (url: URL) => url.pathname === '/api/v1/tasks';
  const createRoute = async (route: Parameters<Parameters<typeof page.route>[1]>[0]) => {
    if (route.request().method() === 'POST') {
      await createGate;
    }
    await route.continue();
  };
  await page.route(tasksCreateURL, createRoute);
  try {
    await quickAdd.press('Enter');
    await expect(quickAdd).toBeDisabled();
    releaseCreate();
    await expect(inboxCol.getByTestId('task-card-T-02')).toContainText('Write weekly notes');
    await expect(quickAdd).toBeFocused();
  } finally {
    releaseCreate();
    await page.unroute(tasksCreateURL, createRoute);
  }
  await quickAdd.press('Escape');
  await expect(quickAdd).toHaveCount(0);

  await page.getByTestId('header-new-primary').click();
  await expect(quickAdd).toBeFocused();
  await quickAdd.press('Escape');
  await expect(quickAdd).toHaveCount(0);

  // Story 14 & Story 2: creating an overdue high-priority task via API updates Board and Rail badge via SSE.
  const colsRes = await context.request.get(origin + '/api/v1/tasks/columns');
  await expect(colsRes).toBeOK();
  const cols = (await colsRes.json() as { items: { id: string; name: string }[] }).items;
  const todoCol = cols.find((c) => c.name === 'To Do')!;

  const createdDue = (await post(context, origin, '/tasks', {
    title: 'Renew passport',
    description: 'Bring two photos',
    column_id: todoCol.id,
    priority: 'high',
    due_date: localISO(-1),
  })) as { ref: string };
  expect(createdDue.ref).toBe('T-03');

  const todoColEl = page.getByTestId('tasks-column-to-do');
  const passportCard = todoColEl.getByTestId('task-card-T-03');
  await expect(passportCard).toBeVisible();
  await expect(passportCard.locator('.task-due')).toHaveAttribute('data-overdue', 'true');
  await expect(passportCard.locator('.task-priority')).toHaveText('!!');
  await expect(passportCard.getByLabel('Has a description')).toBeVisible();
  await expect(rail.getByTestId('tasks-rail-dot')).toBeVisible();
  await expect(rail.getByTestId('tasks-rail-count')).toHaveCount(0);

  // Story 17: checking off T-03 moves it from To Do to Done and clears the Rail badge; unchecking restores To Do.
  await passportCard.getByTestId('task-check-T-03').click();
  await expect(doneCol.getByTestId('task-card-T-03')).toBeVisible();
  await expect(todoColEl.getByTestId('task-card-T-03')).toHaveCount(0);
  await expect(rail.getByTestId('tasks-rail-dot')).toHaveCount(0);

  await doneCol.getByTestId('task-check-T-03').click();
  await expect(todoColEl.getByTestId('task-card-T-03')).toBeVisible();
  await expect(doneCol.getByTestId('task-card-T-03')).toHaveCount(0);
  await expect(rail.getByTestId('tasks-rail-dot')).toBeVisible();

  // Layout switcher switches cleanly to List view and Today view shows overdue task.
  await page.getByRole('radio', { name: 'List' }).click();
  await expect(page.getByTestId('tasks-list')).toContainText('Renew passport');
  await sidebar.getByRole('button', { name: /Today/ }).click();
  await expect(page.getByTestId('tasks-today')).toContainText('Overdue · 1');
  await expect(page.getByTestId('tasks-today')).toContainText('Renew passport');
});

test('Column management: + Column, double-click rename, menu reorder, protected Inbox/Done, and delete with card transfer', async ({ page, context, origin }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);

  await page.goto('/tasks');
  const board = page.getByTestId('tasks-board');
  await expect(board.locator('.tasks-column-header h2')).toHaveText([
    'Inbox',
    'To Do',
    'In Progress',
    'Done',
  ]);

  // Story 10: + Column adds a new Column at the end of the Board.
  await page.getByTestId('tasks-add-column').click();
  const addColInput = page.getByTestId('tasks-add-column-input');
  await expect(addColInput).toBeFocused();
  await addColInput.fill('Review');
  await addColInput.press('Enter');
  await expect(board.locator('.tasks-column-header h2')).toHaveText([
    'Inbox',
    'To Do',
    'In Progress',
    'Done',
    'Review',
  ]);

  // Story 10 & 11: double-click Column name to rename (both custom and protected Inbox).
  await page.getByTestId('tasks-column-review').locator('h2').dblclick();
  const renameInput = page.getByTestId('tasks-column-rename-input');
  await expect(renameInput).toBeFocused();
  await renameInput.fill('QA Review');
  await renameInput.press('Enter');
  await expect(board.locator('.tasks-column-header h2')).toHaveText([
    'Inbox',
    'To Do',
    'In Progress',
    'Done',
    'QA Review',
  ]);

  await page.getByTestId('tasks-column-inbox').locator('h2').dblclick();
  await expect(renameInput).toBeFocused();
  await renameInput.fill('Triage');
  await renameInput.press('Enter');
  await expect(page.getByTestId('tasks-column-inbox').locator('h2')).toHaveText('Triage');

  // Column menu Rename keeps the inline input open and focused after the menu closes.
  await page.getByTestId('tasks-column-menu-done').click();
  await page.getByRole('menuitem', { name: 'Rename' }).click();
  await expect(renameInput).toBeFocused();
  await renameInput.fill('Completed');
  await renameInput.press('Enter');
  await expect(page.getByTestId('tasks-column-done').locator('h2')).toHaveText('Completed');

  // Story 10: reorder Column via its menu (Move left puts QA Review before Done).
  await page.getByTestId('tasks-column-menu-qa-review').click();
  await page.getByRole('menuitem', { name: 'Move left' }).click();
  await expect(board.locator('.tasks-column-header h2')).toHaveText([
    'Triage',
    'To Do',
    'In Progress',
    'QA Review',
    'Completed',
  ]);

  // Story 11 & 12: protected Inbox and Done menus have no Delete option.
  await page.getByTestId('tasks-column-menu-inbox').click();
  await expect(page.getByRole('menuitem', { name: 'Rename' })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: /Delete/ })).toHaveCount(0);
  await page.keyboard.press('Escape');

  await page.getByTestId('tasks-column-menu-done').click();
  await expect(page.getByRole('menuitem', { name: 'Rename' })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: /Delete/ })).toHaveCount(0);
  await page.keyboard.press('Escape');

  // Add a card to QA Review, then delete QA Review with default transfer to Inbox (Triage).
  const qaCol = page.getByTestId('tasks-column-qa-review');
  await qaCol.getByRole('button', { name: 'Add a task to QA Review' }).click();
  const quickAdd = page.getByTestId('tasks-quick-add-input');
  await quickAdd.fill('Verify release checklist');
  await quickAdd.press('Enter');
  await quickAdd.press('Escape');
  await expect(qaCol.getByTestId('task-card-T-01')).toBeVisible();
  await expect(qaCol.getByTestId('tasks-column-count')).toHaveText('1');

  await page.getByTestId('tasks-column-menu-qa-review').click();
  await page.getByRole('menuitem', { name: 'Delete column…' }).click();
  const deleteDialog = page.getByTestId('tasks-delete-column-dialog');
  await expect(deleteDialog).toBeVisible();
  const transferSelect = deleteDialog.getByTestId('tasks-delete-column-transfer');
  // Destination defaults to Inbox (renamed Triage).
  await expect(transferSelect.locator('option:checked')).toHaveText('Triage');
  await deleteDialog.getByRole('button', { name: 'Delete column' }).click();
  await expect(deleteDialog).toHaveCount(0);

  await expect(board.locator('.tasks-column-header h2')).toHaveText([
    'Triage',
    'To Do',
    'In Progress',
    'Completed',
  ]);
  const inboxCol = page.getByTestId('tasks-column-inbox');
  await expect(inboxCol.getByTestId('task-card-T-01')).toBeVisible();
  await expect(inboxCol.getByTestId('tasks-column-count')).toHaveText('1');
});

test('Inline Card Subtasks (+N more, 2/7 done toggle, no internal scroll), parent cascade with Undo, and Subtask Rail badge', async ({ page, context, origin }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, { badge_mode: 'count' });

  // Seed one parent task (no due date) with 7 subtasks (2 due today/overdue).
  const parent = (await post(context, origin, '/tasks', {
    title: 'Launch beta',
  })) as { id: string; ref: string };
  expect(parent.ref).toBe('T-01');

  const subTitles = [
    { title: 'Subtask one', due_date: localISO(-1) },
    { title: 'Subtask two', due_date: localISO(0) },
    { title: 'Subtask three' },
    { title: 'Subtask four' },
    { title: 'Subtask five' },
    { title: 'Subtask six' },
    { title: 'Subtask seven' },
  ];
  for (const sub of subTitles) {
    await post(context, origin, '/tasks', {
      title: sub.title,
      parent_id: parent.id,
      ...(sub.due_date ? { due_date: sub.due_date } : {}),
    });
  }

  await page.goto('/tasks');
  const rail = page.getByTestId('navigation-rail');
  // Story 19: Subtask due dates count toward Rail badge independently of parent.
  await expect(rail.getByTestId('tasks-rail-count')).toHaveText('2');

  const inboxCol = page.getByTestId('tasks-column-inbox');
  const doneCol = page.getByTestId('tasks-column-done');
  const parentCard = inboxCol.getByTestId('task-card-T-01');
  await expect(parentCard).toBeVisible();

  // Story 15: shows first 5 open subtasks + "+2 more" and has no internal card scroll.
  await expect(parentCard.locator('.task-subtask')).toHaveCount(5);
  const moreBtn = parentCard.getByTestId('task-subtasks-more-T-01');
  await expect(moreBtn).toHaveText('+2 more');
  await moreBtn.click();
  await expect(parentCard.locator('.task-subtask')).toHaveCount(7);
  await expect(moreBtn).toHaveCount(0);

  const cardOverflow = await parentCard.evaluate((el) => {
    const cs = getComputedStyle(el);
    return { overflowY: cs.overflowY, scrollDiff: el.scrollHeight - el.clientHeight };
  });
  expect(cardOverflow.overflowY).not.toBe('auto');
  expect(cardOverflow.overflowY).not.toBe('scroll');
  expect(cardOverflow.scrollDiff).toBeLessThanOrEqual(1);

  // Leaving the Board resets "+N more" expansion when returning.
  await page.getByTestId('tasks-sidebar').getByRole('button', { name: /Today/ }).click();
  await expect(page.getByTestId('tasks-today')).toContainText('Subtask one');
  await expect(page.getByTestId('tasks-today')).toContainText('Launch beta');
  await page.getByTestId('tasks-sidebar').getByRole('button', { name: 'Board', exact: true }).click();
  await expect(inboxCol.getByTestId('task-card-T-01').locator('.task-subtask')).toHaveCount(5);
  await expect(inboxCol.getByTestId('task-subtasks-more-T-01')).toHaveText('+2 more');

  // Check off 2 open subtasks (T-04 and T-05, no due dates) directly on the Card -> "2/7 done" toggle.
  await inboxCol.getByTestId('task-check-T-04').click();
  await inboxCol.getByTestId('task-check-T-05').click();
  const doneToggle = inboxCol.getByTestId('task-subtasks-done-T-01');
  await expect(doneToggle).toHaveText('2/7 done');
  await expect(inboxCol.getByTestId('task-card-T-01').locator('.task-subtask')).toHaveCount(5);
  await doneToggle.click();
  await expect(doneToggle).toHaveAttribute('aria-expanded', 'true');
  await expect(inboxCol.getByTestId('task-card-T-01').locator('.task-subtask')).toHaveCount(7);
  await doneToggle.click();
  await expect(doneToggle).toHaveAttribute('aria-expanded', 'false');

  // Story 18: checking off parent cascades to the 5 remaining open subtasks, clears Rail badge,
  // and clicking Undo restores parent + those 5 subtasks while keeping the 2 previously-done subtasks done!
  await inboxCol.getByTestId('task-check-T-01').click();
  await expect(doneCol.getByTestId('task-card-T-01')).toBeVisible();
  await expect(doneCol.getByTestId('task-subtasks-done-T-01')).toHaveText('7/7 done');
  await expect(rail.getByTestId('tasks-rail-count')).toHaveCount(0);

  const toast = page.getByTestId('toast').filter({ hasText: 'Also checked off 5 subtasks' });
  await expect(toast).toBeVisible();
  await toast.getByRole('button', { name: 'Undo' }).click();

  await expect(inboxCol.getByTestId('task-card-T-01')).toBeVisible();
  await expect(inboxCol.getByTestId('task-subtasks-done-T-01')).toHaveText('2/7 done');
  await expect(rail.getByTestId('tasks-rail-count')).toHaveText('2');
});

test('Tasks Board bounds viewport height so only Columns scroll on desktop (with or without docked Workbench) while List keeps document scroll', async ({ page, context, origin }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);

  const colsRes = await context.request.get(origin + '/api/v1/tasks/columns');
  await expect(colsRes).toBeOK();
  const cols = (await colsRes.json() as { items: { id: string; name: string; role?: string }[] }).items;
  const inboxCol = cols.find((c) => c.role === 'inbox')!;
  const todoCol = cols.find((c) => c.name === 'To Do')!;

  // Seed enough cards in two columns to overflow vertically at both 1440x900 and 1280x800.
  for (let i = 1; i <= 16; i++) {
    await post(context, origin, '/tasks', { title: `Inbox item ${i}`, column_id: inboxCol.id });
    await post(context, origin, '/tasks', { title: `To Do item ${i}`, column_id: todoCol.id });
  }

  await page.goto('/tasks');
  const inboxCards = page.getByTestId('tasks-column-inbox').locator('.tasks-column-cards');
  const todoCards = page.getByTestId('tasks-column-to-do').locator('.tasks-column-cards');
  await expect(inboxCards.locator('.task-card')).toHaveCount(16);
  await expect(todoCards.locator('.task-card')).toHaveCount(16);

  async function expectBoardSingleScroll(label: string, expectedFlat: boolean) {
    const metrics = await page.evaluate(() => {
      const doc = document.documentElement;
      const surface = document.querySelector<HTMLElement>('[data-testid="tasks-surface"]');
      const inbox = document.querySelector<HTMLElement>('[data-testid="tasks-column-inbox"] .tasks-column-cards');
      const todo = document.querySelector<HTMLElement>('[data-testid="tasks-column-to-do"] .tasks-column-cards');
      const pillarBar = document.querySelector<HTMLElement>('.pillar-bar-top');
      if (!surface || !inbox || !todo || !pillarBar) return null;

      const surfaceStyle = getComputedStyle(surface);
      const inboxColRect = inbox.closest<HTMLElement>('.tasks-column')?.getBoundingClientRect();
      const surfaceRect = surface.getBoundingClientRect();
      return {
        docOverflowY: doc.scrollHeight - doc.clientHeight,
        surfaceOverflowY: surface.scrollHeight - surface.clientHeight,
        inboxOverflowY: inbox.scrollHeight - inbox.clientHeight,
        todoOverflowY: todo.scrollHeight - todo.clientHeight,
        inboxOverflowStyle: getComputedStyle(inbox).overflowY,
        inboxColBottom: inboxColRect?.bottom ?? 0,
        surfaceBottom: surfaceRect.bottom,
        viewportHeight: window.innerHeight,
        surfaceMarginTop: parseFloat(surfaceStyle.marginTop),
        surfaceMarginBottom: parseFloat(surfaceStyle.marginBottom),
        pillarBarTop: pillarBar.getBoundingClientRect().top,
      };
    });

    expect(metrics, `${label}: board elements should be mounted`).not.toBeNull();
    expect(metrics!.docOverflowY, `${label}: document must not vertically overflow`).toBeLessThanOrEqual(1);
    expect(metrics!.surfaceOverflowY, `${label}: .tasks-surface must not vertically overflow`).toBeLessThanOrEqual(1);
    expect(metrics!.inboxOverflowStyle, `${label}: column cards should own vertical scroll`).toBe('auto');
    expect(metrics!.inboxOverflowY, `${label}: Inbox column cards should scroll internally`).toBeGreaterThan(50);
    expect(metrics!.todoOverflowY, `${label}: To Do column cards should scroll internally`).toBeGreaterThan(50);
    expect(metrics!.inboxColBottom, `${label}: column must stay within viewport`).toBeLessThanOrEqual(metrics!.viewportHeight + 1);
    expect(metrics!.surfaceBottom, `${label}: surface must stay within viewport`).toBeLessThanOrEqual(metrics!.viewportHeight + 1);
    expect(metrics!.pillarBarTop, `${label}: pillar bar must stay visible below header`).toBeGreaterThanOrEqual(40);
    if (expectedFlat) {
      expect(metrics!.surfaceMarginTop, `${label}: flat surface has zero top margin`).toBe(0);
      expect(metrics!.surfaceMarginBottom, `${label}: flat surface has zero bottom margin`).toBe(0);
    } else {
      expect(metrics!.surfaceMarginTop, `${label}: inset/hybrid surface keeps visible margin`).toBeGreaterThan(0);
      expect(metrics!.surfaceMarginBottom, `${label}: inset/hybrid surface keeps visible margin`).toBeGreaterThan(0);
    }
  }

  // Desktop 1440x900 across all 3 Surface styles in Light and Dark mode.
  for (const surface of ['inset', 'hybrid', 'flat'] as const) {
    for (const mode of ['light', 'dark'] as const) {
      await page.evaluate(({ s, m }) => {
        document.documentElement.dataset.surface = s;
        document.documentElement.dataset.mode = m;
      }, { s: surface, m: mode });
      await expectBoardSingleScroll(`1440x900 ${surface}/${mode}`, surface === 'flat');
    }
  }

  // Scrolling a column moves only .tasks-column-cards and never scrolls documentElement.
  await inboxCards.evaluate((el) => { el.scrollTop = 240; });
  const scrollCheck = await page.evaluate(() => ({
    docScrollTop: document.documentElement.scrollTop,
    inboxScrollTop: document.querySelector<HTMLElement>('[data-testid="tasks-column-inbox"] .tasks-column-cards')?.scrollTop ?? 0,
  }));
  expect(scrollCheck.inboxScrollTop).toBeGreaterThan(100);
  expect(scrollCheck.docScrollTop).toBe(0);

  // Desktop 1440x900 and 1280x800 with docked Workbench.
  await page.evaluate(() => {
    document.documentElement.dataset.surface = 'inset';
    document.documentElement.dataset.mode = 'light';
  });
  // Opening quick-add inside a tall scrolling column must not introduce outer scrollbars.
  await page.keyboard.press('c');
  await expect(page.getByTestId('tasks-quick-add-input')).toBeFocused();
  await expectBoardSingleScroll('1440x900 quick-add open', false);
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('tasks-quick-add-input')).toHaveCount(0);

  await page.getByTestId('workbench-toggle').click();
  const drawer = page.getByTestId('workbench-drawer');
  await expect(drawer).toBeVisible();
  await page.getByTestId('workbench-pin').click();
  await expect(drawer).toHaveAttribute('data-docked', 'true');
  await expectBoardSingleScroll('1440x900 docked workbench', false);

  await page.setViewportSize({ width: 1280, height: 800 });
  await expect.poll(async () => page.evaluate(() => document.documentElement.clientHeight)).toBe(800);
  await expectBoardSingleScroll('1280x800 docked workbench', false);

  await page.getByTestId('workbench-close').click();
  await expect(drawer).toBeHidden();
  await expectBoardSingleScroll('1280x800 undocked', false);

  // Switching to List view restores single document scrolling with no nested surface scroll.
  await page.getByRole('radio', { name: 'List' }).click();
  const list = page.getByTestId('tasks-list');
  await expect(list).toBeVisible();
  await expect(list.locator('.tasks-row')).toHaveCount(32);
  const listMetrics = await page.evaluate(() => {
    const doc = document.documentElement;
    const s = document.querySelector<HTMLElement>('[data-testid="tasks-surface"]')!;
    return {
      docOverflowY: doc.scrollHeight - doc.clientHeight,
      surfaceOverflowY: s.scrollHeight - s.clientHeight,
    };
  });
  expect(listMetrics.docOverflowY).toBeGreaterThan(100);
  expect(listMetrics.surfaceOverflowY).toBeLessThanOrEqual(1);
});

test('Tasks quick-add Escape restores focus to the focused Card or Column + button (falling back to Column + when disconnected)', async ({ page, context, origin }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);

  const colsRes = await context.request.get(origin + '/api/v1/tasks/columns');
  await expect(colsRes).toBeOK();
  const cols = (await colsRes.json() as { items: { id: string; name: string; role?: string }[] }).items;
  const inboxCol = cols.find((c) => c.role === 'inbox')!;
  const todoCol = cols.find((c) => c.name === 'To Do')!;

  const t1 = (await post(context, origin, '/tasks', { title: 'Inbox keep', column_id: inboxCol.id })) as { id: string; ref: string };
  const t2 = (await post(context, origin, '/tasks', { title: 'Inbox remove me', column_id: inboxCol.id })) as { id: string; ref: string };
  const t3 = (await post(context, origin, '/tasks', { title: 'To Do anchor', column_id: todoCol.id })) as { id: string; ref: string };

  await page.goto('/tasks');
  const card1 = page.getByTestId(`task-card-${t1.ref}`);
  const card2 = page.getByTestId(`task-card-${t2.ref}`);
  const card3 = page.getByTestId(`task-card-${t3.ref}`);
  await expect(card1).toBeVisible();
  await expect(card2).toBeVisible();
  await expect(card3).toBeVisible();

  // 1. Focused Task Card -> `c` -> type -> Escape restores focus to that exact Card.
  await card3.click();
  await expect(card3).toBeFocused();
  await page.keyboard.press('c');
  const quickAdd = page.getByTestId('tasks-quick-add-input');
  await expect(quickAdd).toBeVisible();
  await expect(quickAdd).toBeFocused();
  await quickAdd.fill('temp draft');
  await quickAdd.press('Escape');
  await expect(quickAdd).toHaveCount(0);
  await expect(card3).toBeFocused();

  // Card-relative keyboard navigation works immediately without re-clicking.
  await page.keyboard.press('ArrowLeft');
  await expect(card2).toBeFocused();

  // 2. Column `+` button -> Escape restores focus to that Column's `+` button.
  const todoAddBtn = page.getByTestId('tasks-column-to-do').getByRole('button', { name: 'Add a task to To Do' });
  await todoAddBtn.click();
  await expect(quickAdd).toBeFocused();
  await quickAdd.fill('column draft');
  await quickAdd.press('Escape');
  await expect(quickAdd).toHaveCount(0);
  await expect(todoAddBtn).toBeFocused();

  // 3. Focused Card removed while quick-add is open -> Escape falls back to Inbox Column `+` button.
  await card2.click();
  await expect(card2).toBeFocused();
  await page.keyboard.press('c');
  await expect(quickAdd).toBeFocused();

  const delRes = await context.request.delete(`${origin}/api/v1/tasks/${t2.id}`, {
    headers: { Origin: origin },
  });
  await expect(delRes).toBeOK();
  await expect(card2).toHaveCount(0);

  await quickAdd.press('Escape');
  await expect(quickAdd).toHaveCount(0);
  const inboxAddBtn = page.getByTestId('tasks-column-inbox').getByRole('button', { name: 'Add a task to Inbox' });
  await expect(inboxAddBtn).toBeFocused();
});

test('Delete and Backspace move selected Tasks to Trash on Board and List with Undo, stay no-ops in Tasks Trash, and respect ? card and text-entry guards', async ({ page, context, origin }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);

  const colsRes = await context.request.get(origin + '/api/v1/tasks/columns');
  await expect(colsRes).toBeOK();
  const cols = (await colsRes.json() as { items: { id: string; name: string; role?: string }[] }).items;
  const inboxCol = cols.find((c) => c.role === 'inbox')!;

  const t1 = (await post(context, origin, '/tasks', { title: 'Board Delete target', column_id: inboxCol.id })) as { id: string; ref: string };
  const t2 = (await post(context, origin, '/tasks', { title: 'Board Backspace target', column_id: inboxCol.id })) as { id: string; ref: string };
  const t3 = (await post(context, origin, '/tasks', { title: 'List Backspace target', column_id: inboxCol.id })) as { id: string; ref: string };

  await page.goto('/tasks');
  const card1 = page.getByTestId(`task-card-${t1.ref}`);
  const card2 = page.getByTestId(`task-card-${t2.ref}`);
  const card3 = page.getByTestId(`task-card-${t3.ref}`);
  await expect(card1).toBeVisible();
  await expect(card2).toBeVisible();
  await expect(card3).toBeVisible();

  // 1. ? shortcut card blocks Delete and Backspace on a selected Task and shows `#` as the primary binding.
  await card1.click();
  await expect(card1).toHaveAttribute('data-selected', 'true');
  await page.keyboard.press('?');
  const card = page.getByTestId('shortcut-guide');
  await expect(card).toBeVisible();
  const tasksTrashRow = card.locator('.shortcut-card-row', { hasText: 'Move to Trash' });
  await expect(tasksTrashRow.locator('kbd')).toHaveText(['#']);
  await page.keyboard.press('Delete');
  await page.keyboard.press('Backspace');
  await expect(card).toBeVisible();
  await expect(card1).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(card).toHaveCount(0);

  // 2. Typing Delete / Backspace inside quick-add edits text normally and never trashes a Task.
  await page.keyboard.press('c');
  const quickAdd = page.getByTestId('tasks-quick-add-input');
  await expect(quickAdd).toBeFocused();
  await quickAdd.fill('draft');
  await page.keyboard.press('Backspace');
  await expect(quickAdd).toHaveValue('draf');
  await quickAdd.press('Escape');
  await expect(quickAdd).toHaveCount(0);
  await expect(card1).toBeVisible();

  // 3. On Board, Delete moves selected Task to Trash with Undo, and Undo restores it.
  await card1.click();
  await page.keyboard.press('Delete');
  await expect(card1).toHaveCount(0);
  const deleteToast = page.locator('[data-testid="toast"]:not([data-ending-style])').filter({ hasText: /Moved .* to Trash/ });
  await expect(deleteToast).toBeVisible();
  await deleteToast.getByRole('button', { name: 'Undo' }).click();
  await expect(card1).toBeVisible();

  // 4. On Board, Backspace moves selected Task to Trash (and leave it in Trash to test Trash no-ops).
  await card2.click();
  await page.keyboard.press('Backspace');
  await expect(card2).toHaveCount(0);
  await expect(page.locator('[data-testid="toast"]:not([data-ending-style])').filter({ hasText: /Moved .* to Trash/ })).toBeVisible();

  // 5. On List view, Backspace moves selected Task to Trash with Undo.
  await page.getByRole('radio', { name: 'List' }).click();
  const listRow3 = page.getByTestId(`tasks-row-${t3.ref}`);
  await expect(listRow3).toBeVisible();
  await listRow3.click();
  await page.keyboard.press('Backspace');
  await expect(listRow3).toHaveCount(0);
  const listToast = page.locator('[data-testid="toast"]:not([data-ending-style])').filter({ hasText: /Moved .* to Trash/ });
  await expect(listToast).toBeVisible();
  await listToast.getByRole('button', { name: 'Undo' }).click();
  await expect(listRow3).toBeVisible();

  // 6. In Tasks Trash view, Delete, Backspace, and # are no-ops even with a Trash row clicked/focused.
  await page.getByTestId('tasks-sidebar').getByRole('button', { name: 'Trash', exact: true }).click();
  const trashView = page.getByTestId('tasks-trash');
  const trashedRow = trashView.getByTestId(`tasks-trash-row-${t2.ref}`);
  await expect(trashedRow).toBeVisible();
  await expect(trashedRow).toContainText('Board Backspace target');
  let deleteCalls = 0;
  page.on('request', (req) => {
    if (req.method() === 'DELETE' && req.url().includes('/api/v1/tasks/')) {
      deleteCalls += 1;
    }
  });
  await trashedRow.click();
  const restoreBtn = trashView.getByTestId(`tasks-restore-${t2.ref}`);
  await restoreBtn.focus();
  await expect(restoreBtn).toBeFocused();
  await page.keyboard.press('Delete');
  await page.keyboard.press('Backspace');
  await page.keyboard.press('#');
  await expect(trashedRow).toBeVisible();
  await expect(page.getByTestId('confirm-dialog')).toHaveCount(0);
  expect(deleteCalls).toBe(0);
});
