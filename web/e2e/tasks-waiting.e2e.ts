import { admin, expect, post, test } from './instance';

test.use({ preSeedAdmin: true });

async function createContact(
  context: Parameters<typeof post>[0],
  origin: string,
  firstName: string,
  lastName: string,
  email: string,
): Promise<{ id: string; etag: string }> {
  const booksRes = await context.request.get(`${origin}/api/v1/address-books`);
  await expect(booksRes).toBeOK();
  const books = ((await booksRes.json()) as { items: { id: string }[] }).items;
  const bookID = books[0]!.id;
  const created = (await post(context, origin, `/address-books/${bookID}/contacts`, {
    first_name: firstName,
    last_name: lastName,
    details: [{ kind: 'EMAIL', line: -1, label: 'Work', value: email }],
  })) as { id: string; etag: string };
  return created;
}

test('Waiting On right-click picker adds Task and Contact blockers and styles sunken --waiting-surface in light and dark mode', async ({ page, context, origin }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);

  const dana = await createContact(context, origin, 'Dana', 'Rivera', 'dana@example.test');
  const blocker = (await post(context, origin, '/tasks', {
    title: 'Finalize vendor MSA',
  })) as { id: string; ref: string };
  const target = (await post(context, origin, '/tasks', {
    title: 'Kick off procurement',
  })) as { id: string; ref: string };
  const unblocked = (await post(context, origin, '/tasks', {
    title: 'Tidy workspace',
  })) as { id: string; ref: string };

  await page.goto('/tasks');
  const targetCard = page.getByTestId(`task-card-${target.ref}`);
  const blockerCard = page.getByTestId(`task-card-${blocker.ref}`);
  const unblockedCard = page.getByTestId(`task-card-${unblocked.ref}`);
  await expect(targetCard).toBeVisible();
  await expect(blockerCard).toBeVisible();
  await expect(unblockedCard).toBeVisible();

  // Story 44 & 50: right-click "Waiting on…" opens the modal picker and adds a Task blocker + Contact blocker.
  await targetCard.click({ button: 'right' });
  const menu = page.locator('.tasks-context-menu');
  await expect(menu).toBeVisible();
  await menu.getByRole('menuitem', { name: 'Waiting on…' }).click();

  const modal = page.getByTestId('tasks-waiting-dialog');
  await expect(modal).toBeVisible();
  const modalInput = modal.getByTestId('task-waiting-input');
  await expect(modalInput).toBeFocused();

  // Add Task blocker (blocker.ref)
  await modal.getByTestId('task-waiting-tab-task').click();
  await modalInput.fill(blocker.ref);
  const taskOpt = modal.getByTestId(`task-waiting-option-task-${blocker.ref}`);
  await expect(taskOpt).toBeVisible();
  await taskOpt.click();
  await expect(modal.getByTestId(`task-waiting-chip-task-${blocker.ref}`)).toBeVisible();

  // Add Contact blocker (Dana Rivera) via @ prefix
  await modal.getByTestId('task-waiting-tab-all').click();
  await modalInput.fill('@Dana');
  const contactOpt = modal.getByTestId(`task-waiting-option-contact-${dana.id}`);
  await expect(contactOpt).toBeVisible();
  await contactOpt.click();
  await expect(modal.getByTestId(`task-waiting-chip-contact-${dana.id}`)).toBeVisible();

  // Close modal via Escape
  await page.keyboard.press('Escape');
  await expect(modal).toBeHidden();

  // Story 51: blocked Card displays sunken --waiting-surface distinct from active cards and "Waiting on T-01 · Dana Rivera" line.
  await expect(targetCard).toHaveAttribute('data-blocked', 'true');
  await expect(page.getByTestId(`task-waiting-${target.ref}`)).toContainText(`Waiting on ${blocker.ref} · Dana Rivera`);

  const lightColors = await page.evaluate(([bRef, uRef]) => {
    const b = document.querySelector<HTMLElement>(`[data-testid="task-card-${bRef}"]`);
    const u = document.querySelector<HTMLElement>(`[data-testid="task-card-${uRef}"]`);
    return {
      blockedBg: b ? getComputedStyle(b).backgroundColor : '',
      activeBg: u ? getComputedStyle(u).backgroundColor : '',
      token: getComputedStyle(document.documentElement).getPropertyValue('--waiting-surface').trim(),
    };
  }, [target.ref, unblocked.ref]);
  expect(lightColors.token).not.toBe('');
  expect(lightColors.blockedBg).not.toBe(lightColors.activeBg);

  // Also verify Dark mode keeps --waiting-surface distinct from active cards.
  await page.evaluate(() => {
    document.documentElement.dataset.mode = 'dark';
  });
  const darkColors = await page.evaluate(([bRef, uRef]) => {
    const b = document.querySelector<HTMLElement>(`[data-testid="task-card-${bRef}"]`);
    const u = document.querySelector<HTMLElement>(`[data-testid="task-card-${uRef}"]`);
    return {
      blockedBg: b ? getComputedStyle(b).backgroundColor : '',
      activeBg: u ? getComputedStyle(u).backgroundColor : '',
    };
  }, [target.ref, unblocked.ref]);
  expect(darkColors.blockedBg).not.toBe(darkColors.activeBg);
  await page.evaluate(() => {
    delete document.documentElement.dataset.mode;
  });
});

test('Waiting On w shortcut opens picker on selected Card and reports dependency cycle error', async ({ page, context, origin }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);

  const blocker = (await post(context, origin, '/tasks', {
    title: 'Finalize vendor MSA',
  })) as { id: string; ref: string };
  const target = (await post(context, origin, '/tasks', {
    title: 'Kick off procurement',
    waiting_on: [{ kind: 'task', target_id: blocker.id }],
  })) as { id: string; ref: string };

  await page.goto('/tasks');
  const blockerCard = page.getByTestId(`task-card-${blocker.ref}`);
  await expect(blockerCard).toBeVisible();

  // Story 44 & 52: pressing `w` on a selected Card opens the Waiting On picker and shows cycle error feedback.
  await blockerCard.click();
  await expect(blockerCard).toHaveAttribute('data-selected', 'true');
  await page.keyboard.press('w');

  const modal = page.getByTestId('tasks-waiting-dialog');
  await expect(modal).toBeVisible();
  const modalInput = modal.getByTestId('task-waiting-input');
  await expect(modalInput).toBeFocused();

  await modal.getByTestId('task-waiting-tab-task').click();
  await modalInput.fill(target.ref);
  const cycleOpt = modal.getByTestId(`task-waiting-option-task-${target.ref}`);
  await expect(cycleOpt).toBeVisible();
  await cycleOpt.click();
  await expect(modal.getByTestId('task-waiting-error')).toContainText('dependency cycle');
  await page.keyboard.press('Escape');
  await expect(modal).toBeHidden();
});

test('Waiting On inline Task dialog editor keeps picker open across saves for Tag and Text blockers and shows +2 overflow', async ({ page, context, origin }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);

  const dana = await createContact(context, origin, 'Dana', 'Rivera', 'dana@example.test');
  const blocker = (await post(context, origin, '/tasks', {
    title: 'Finalize vendor MSA',
  })) as { id: string; ref: string };
  const target = (await post(context, origin, '/tasks', {
    title: 'Kick off procurement',
    waiting_on: [
      { kind: 'task', target_id: blocker.id },
      { kind: 'contact', target_id: dana.id },
    ],
  })) as { id: string; ref: string };

  await page.goto('/tasks');
  const targetCard = page.getByTestId(`task-card-${target.ref}`);
  await expect(targetCard).toBeVisible();

  // Open target in Task dialog and add Tag + free-text blockers (all 4 kinds + `+2` overflow on Card!).
  await targetCard.dblclick();
  const dialog = page.getByTestId('task-dialog');
  await expect(dialog).toBeVisible();

  const dialogWaitingInput = dialog.getByTestId('task-waiting-input');
  await dialogWaitingInput.click();
  await dialogWaitingInput.fill('#finance');
  const tagOpt = dialog.getByTestId('task-waiting-option-tag-finance');
  await expect(tagOpt).toBeVisible();

  // Hold the first PATCH with an event-driven gate so we deterministically verify
  // the inline picker stays focused and open while a save is in flight (no blur/unmount).
  let releasePatch!: () => void;
  const patchGate = new Promise<void>((done) => {
    releasePatch = done;
  });
  let notifyPatchStarted!: () => void;
  const patchStarted = new Promise<void>((resolve) => {
    notifyPatchStarted = resolve;
  });
  let notifyPatchResumed!: () => void;
  const patchResumed = new Promise<void>((resolve) => {
    notifyPatchResumed = resolve;
  });
  let intercepted = false;
  const patchURL = `**/api/v1/tasks/${target.id}*`;
  await page.route(patchURL, async (route) => {
    if (intercepted || route.request().method() !== 'PATCH') {
      await route.continue();
      return;
    }
    intercepted = true;
    notifyPatchStarted();
    await patchGate;
    await route.continue();
    notifyPatchResumed();
  });

  try {
    await tagOpt.click();
    await patchStarted;
    // Wait until React commits `saving = true` (existing remove buttons disable while saving).
    await expect(dialog.getByTestId(`task-waiting-remove-task-${blocker.ref}`)).toBeDisabled();
    await expect(dialogWaitingInput).not.toBeDisabled();
    await expect(dialogWaitingInput).toHaveAttribute('aria-busy', 'true');
    await expect(dialogWaitingInput).toBeFocused();
    await expect(dialog.getByTestId('task-waiting-tab-text')).toBeVisible();
  } finally {
    releasePatch();
    if (intercepted) {
      await patchResumed;
    }
    await page.unroute(patchURL);
  }
  await expect(dialog.getByTestId('task-waiting-chip-tag-finance')).toBeVisible();

  // The inline picker stays open across saves so kind tabs remain immediately clickable.
  await dialog.getByTestId('task-waiting-tab-text').click();
  await dialogWaitingInput.fill('Signed purchase order');
  await dialogWaitingInput.press('Enter');
  await expect(dialog.getByTestId('task-waiting-chip-text-Signed purchase order')).toBeVisible();

  // Close dialog and check Card bottom line shows "+2" overflow for 4 blockers.
  await dialog.getByTestId('task-dialog-close').click();
  await expect(dialog).toBeHidden();
  await expect(page.getByTestId(`task-waiting-${target.ref}`)).toContainText('+2');

  // Pressing `/` right after closing the dialog must keep focus in header search
  // rather than letting the dialog's queued task-card focus-return steal it back.
  await page.keyboard.press('/');
  await expect(page.getByRole('combobox', { name: /search/i })).toBeFocused();
  await page.keyboard.press('Escape');
});

test('Tasks search / supports is:blocked and full-text matching Waiting On text', async ({ page, context, origin }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);

  const blocked = (await post(context, origin, '/tasks', {
    title: 'Kick off procurement',
    waiting_on: [{ kind: 'text', target_id: 'Signed purchase order', label: 'Signed purchase order' }],
  })) as { id: string; ref: string };
  const unblocked = (await post(context, origin, '/tasks', {
    title: 'Tidy workspace',
  })) as { id: string; ref: string };

  await page.goto('/tasks');
  await expect(page.getByTestId(`task-card-${blocked.ref}`)).toBeVisible();
  await expect(page.getByTestId(`task-card-${unblocked.ref}`)).toBeVisible();

  // Story 77 & 79: Tasks search `/` supports `is:blocked` and full-text matching Waiting On text.
  await page.keyboard.press('/');
  const searchInput = page.getByRole('combobox', { name: /search/i });
  await expect(searchInput).toBeFocused();
  await searchInput.fill('is:blocked');
  const resultsListbox = page.getByRole('listbox');
  await expect(resultsListbox).toContainText('Kick off procurement');
  await expect(resultsListbox).not.toContainText('Tidy workspace');

  // Full-text matches Waiting On plain text ("purchase").
  await searchInput.fill('purchase');
  await expect(resultsListbox).toContainText('Kick off procurement');
  await page.keyboard.press('Escape');
});

test('Waiting On lifecycle: normal & recurring blocker auto-clear, Trash/restore/Dismiss/purge, and greyed deleted Contact chip', async ({ page, context, origin }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);

  const contact = await createContact(context, origin, 'Priya', 'Patel', 'priya@example.test');
  const normalBlocker = (await post(context, origin, '/tasks', {
    title: 'Approve spec',
  })) as { id: string; ref: string };
  const recurringBlocker = (await post(context, origin, '/tasks', {
    title: 'Weekly deploy window',
    due_date: '2026-12-06',
    recurrence: { frequency: 'weekly', interval: 1 },
  })) as { id: string; ref: string };
  const trashBlocker = (await post(context, origin, '/tasks', {
    title: 'Temporary audit task',
  })) as { id: string; ref: string };

  const waiter = (await post(context, origin, '/tasks', {
    title: 'Publish release notes',
    waiting_on: [
      { kind: 'task', target_id: normalBlocker.id },
      { kind: 'task', target_id: recurringBlocker.id },
    ],
  })) as { id: string; ref: string };

  const trashWaiter = (await post(context, origin, '/tasks', {
    title: 'Close audit ticket',
    waiting_on: [
      { kind: 'task', target_id: trashBlocker.id },
    ],
  })) as { id: string; ref: string };

  const contactWaiter = (await post(context, origin, '/tasks', {
    title: 'Follow up with vendor',
    waiting_on: [
      { kind: 'contact', target_id: contact.id },
    ],
  })) as { id: string; ref: string };

  await page.goto('/tasks');
  const waiterCard = page.getByTestId(`task-card-${waiter.ref}`);
  const trashWaiterCard = page.getByTestId(`task-card-${trashWaiter.ref}`);
  const contactWaiterCard = page.getByTestId(`task-card-${contactWaiter.ref}`);
  await expect(waiterCard).toHaveAttribute('data-blocked', 'true');
  await expect(trashWaiterCard).toHaveAttribute('data-blocked', 'true');
  await expect(contactWaiterCard).toHaveAttribute('data-blocked', 'true');

  // 1. Check off normalBlocker -> auto-clears from waiter, still waiting on recurringBlocker.
  await page.getByTestId(`task-check-${normalBlocker.ref}`).click();
  await expect(page.getByTestId(`task-waiting-${waiter.ref}`)).toContainText(recurringBlocker.ref);
  await expect(page.getByTestId(`task-waiting-${waiter.ref}`)).not.toContainText(normalBlocker.ref);

  // 2. Check off one occurrence of recurringBlocker -> auto-clears and unblocks waiter completely (Story 52)!
  await page.getByTestId(`task-check-${recurringBlocker.ref}`).click();
  await expect(waiterCard).not.toHaveAttribute('data-blocked', 'true');
  await expect(page.getByTestId(`task-waiting-${waiter.ref}`)).toBeHidden();

  // 3. Trash trashBlocker -> trashWaiter shows "Blocker deleted" chip + Dismiss button (Story 53).
  const delRes = await context.request.delete(`${origin}/api/v1/tasks/${trashBlocker.id}`, {
    headers: { Origin: origin },
  });
  await expect(delRes).toBeOK();
  await expect(page.getByTestId(`task-waiting-deleted-blocker-${trashWaiter.ref}`)).toContainText('Blocker deleted');

  // Restore trashBlocker -> dependency heals back to live ref!
  const restoreRes = await context.request.post(`${origin}/api/v1/tasks/${trashBlocker.id}/restore`, {
    headers: { Origin: origin },
  });
  await expect(restoreRes).toBeOK();
  await expect(page.getByTestId(`task-waiting-${trashWaiter.ref}`)).toContainText(trashBlocker.ref);
  await expect(page.getByTestId(`task-waiting-deleted-blocker-${trashWaiter.ref}`)).toBeHidden();

  // Trash again and click Dismiss directly on the Card -> unblocks trashWaiter!
  const delAgainRes = await context.request.delete(`${origin}/api/v1/tasks/${trashBlocker.id}`, {
    headers: { Origin: origin },
  });
  await expect(delAgainRes).toBeOK();
  const dismissBtn = page.getByTestId(`task-waiting-dismiss-btn-${trashWaiter.ref}`);
  await expect(dismissBtn).toBeVisible();
  await dismissBtn.click();
  await expect(trashWaiterCard).not.toHaveAttribute('data-blocked', 'true');
  await expect(page.getByTestId(`task-waiting-${trashWaiter.ref}`)).toBeHidden();

  // 4. Delete Contact -> greyed deleted Contact chip updates live via SSE and keeps "Priya Patel" until removed via × in dialog (Story 76).
  const delContactRes = await context.request.delete(`${origin}/api/v1/contacts/${contact.id}`, {
    headers: { Origin: origin, 'If-Match': contact.etag },
  });
  await expect(delContactRes).toBeOK();
  const deletedContactInline = page.getByTestId(`task-waiting-deleted-contact-${contactWaiter.ref}`);
  await expect(deletedContactInline).toBeVisible();
  await expect(deletedContactInline).toContainText('Priya Patel');

  // Open contactWaiter in dialog -> chip has data-deleted="true" and × removes it!
  await contactWaiterCard.dblclick();
  const dialog = page.getByTestId('task-dialog');
  await expect(dialog).toBeVisible();
  const deletedChip = dialog.getByTestId(`task-waiting-chip-contact-${contact.id}`);
  await expect(deletedChip).toHaveAttribute('data-deleted', 'true');
  await expect(deletedChip).toContainText('Priya Patel');
  await dialog.getByTestId(`task-waiting-remove-contact-${contact.id}`).click();
  await expect(deletedChip).toBeHidden();
  await dialog.getByTestId('task-dialog-close').click();
  await expect(contactWaiterCard).not.toHaveAttribute('data-blocked', 'true');
});
