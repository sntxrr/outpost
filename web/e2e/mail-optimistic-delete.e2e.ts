import type { Page } from '@playwright/test';
import {
  admin,
  connectLocalBridgeMailAccount,
  expect,
  hoursAgo,
  post,
  setPreferences,
  test,
  type FakeMailServer,
} from './instance';

test.use({ preSeedAdmin: true });

function liveToast(page: Page, text: string | RegExp) {
  return page.locator('[data-testid="toast"]:not([data-ending-style])').filter({ hasText: text });
}

async function seedMessages(fakeMail: FakeMailServer, subjects: readonly string[]) {
  for (const [index, subject] of subjects.entries()) {
    await fakeMail.deliverMessage({
      from: 'Rowan Park <rowan@grove.example>',
      to: [fakeMail.username],
      subject,
      body: `Body for ${subject}.`,
      headers: { 'Message-ID': `<opt-del-${index}@grove.example>` },
      date: hoursAgo(index + 1),
    });
  }
}

test('rapid Delete across 10 slow-loading messages lands all 10 in Trash in FIFO order without dropping or reappearing', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, {
    mail_mark_read_delay: 'manual',
    mail_conversation_grouping: false,
  });

  const subjects = Array.from({ length: 12 }, (_, i) => `Rapid message ${String(i + 1).padStart(2, '0')}`);
  await seedMessages(fakeMail, subjects);
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  const rows = listPane.locator('.mail-message-row');
  const openRow = listPane.locator('.mail-message-row[aria-current="true"]');
  await expect(rows).toHaveCount(12);

  // Capture the ordered message IDs before starting rapid deletes.
  const orderedIDs = await rows.evaluateAll((els) =>
    els.map((el) => el.getAttribute('data-message-id') ?? ''),
  );
  expect(orderedIDs).toHaveLength(12);
  const expectedTrashedIDs = orderedIDs.slice(0, 10);

  // Open the first message before enabling slow message-body responses.
  await rows.first().click();
  await expect(openRow).toContainText('Rapid message 01');

  // Make subsequent message-detail fetches slow and serialize/delay action POSTs
  // so deletes queue behind one another while message bodies are still loading.
  let slowBodiesActive = true;
  const pendingBodyReleases = new Set<() => void>();
  const slowBodyHandler = async (route: Parameters<Parameters<Page['route']>[1]>[0]) => {
    if (slowBodiesActive && route.request().method() === 'GET') {
      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          pendingBodyReleases.delete(finish);
          resolve();
        };
        const timer = setTimeout(finish, 600);
        pendingBodyReleases.add(finish);
      });
    }
    try {
      await route.continue();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (
        msg.includes('Route is already handled') ||
        msg.includes('Target page, context or browser has been closed')
      ) {
        return;
      }
      throw error;
    }
  };
  await page.route('**/api/v1/mail/messages/msg_*', slowBodyHandler);

  let inFlight = 0;
  let maxInFlight = 0;
  const postedIDs: string[] = [];
  let completedPosts = 0;

  await page.route('**/api/v1/mail/messages/actions', async (route) => {
    if (route.request().method() !== 'POST') {
      await route.continue();
      return;
    }
    const body = route.request().postDataJSON() as { action?: string; message_ids?: string[] };
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    if (body.action === 'trash' && Array.isArray(body.message_ids)) {
      postedIDs.push(...body.message_ids);
    }
    await new Promise((resolve) => setTimeout(resolve, 80));
    try {
      const response = await route.fetch();
      await route.fulfill({ response });
    } finally {
      inFlight -= 1;
      completedPosts += 1;
    }
  });

  // Press Delete 10 times quickly without waiting for bodies or POSTs to settle.
  for (let i = 0; i < 10; i++) {
    await page.keyboard.press('Delete');
  }

  // Visual update is immediate: all 10 deleted messages leave the list and selection moves to message 11.
  await expect(rows).toHaveCount(2);
  await expect(openRow).toContainText('Rapid message 11');

  // Poll until all 10 queued server requests finish, asserting none of the 10
  // deleted rows ever reappears in Inbox while the queue drains.
  await expect
    .poll(async () => {
      const visibleCount = await rows.count();
      expect(visibleCount).toBe(2);
      return completedPosts;
    })
    .toBe(10);

  expect(maxInFlight).toBe(1);
  expect(postedIDs).toEqual(expectedTrashedIDs);

  // After post-drain invalidation settles, Inbox still shows only the 2 untouched messages.
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText('Rapid message 11');
  await expect(rows.nth(1)).toContainText('Rapid message 12');

  // Remove the slow-body route before inspecting Trash so assertions are snappy.
  slowBodiesActive = false;
  for (const release of [...pendingBodyReleases]) release();
  await page.unroute('**/api/v1/mail/messages/msg_*', slowBodyHandler);
  await page.unroute('**/api/v1/mail/messages/actions');

  const accountNav = page.getByTestId('mail-sidebar').getByRole('navigation', { name: 'Mail Accounts' });
  await accountNav.getByRole('button', { name: /^Trash\b/ }).click();
  await expect(rows).toHaveCount(10);
  for (const subject of subjects.slice(0, 10)) {
    await expect(listPane.locator('.mail-message-row', { hasText: subject })).toBeVisible();
  }
});

test('restores a failed queued delete in place with a named Retry toast, and supports Undo while queued or done', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, {
    mail_mark_read_delay: 'manual',
    mail_conversation_grouping: false,
  });

  const subjects = ['Alpha memo', 'Beta report', 'Gamma invoice', 'Delta notes'] as const;
  await seedMessages(fakeMail, subjects);
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  const rows = listPane.locator('.mail-message-row');
  const row = (subject: string) => listPane.locator('.mail-message-row', { hasText: subject });
  await expect(rows).toHaveCount(4);

  const idBySubject = new Map<string, string>();
  for (const subject of subjects) {
    const id = await row(subject).getAttribute('data-message-id');
    expect(id).toBeTruthy();
    idBySubject.set(subject, id!);
  }

  // Part 1: Fail Beta report once while Alpha memo succeeds.
  let failBetaOnce = true;
  let holdGamma = false;
  let releaseGamma!: () => void;
  const gammaReleased = new Promise<void>((resolve) => {
    releaseGamma = resolve;
  });
  let gammaInFlight!: () => void;
  const gammaStarted = new Promise<void>((resolve) => {
    gammaInFlight = resolve;
  });
  const serverTrashedIDs: string[] = [];

  await page.route('**/api/v1/mail/messages/actions', async (route) => {
    if (route.request().method() !== 'POST') {
      await route.continue();
      return;
    }
    const body = route.request().postDataJSON() as { action?: string; message_ids?: string[] };
    const targetID = body.message_ids?.[0];
    if (body.action === 'trash' && targetID === idBySubject.get('Beta report') && failBetaOnce) {
      failBetaOnce = false;
      await new Promise((resolve) => setTimeout(resolve, 80));
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: { code: 'internal', message: 'Temporary server error' } }),
      });
      return;
    }
    if (body.action === 'trash' && targetID === idBySubject.get('Gamma invoice') && holdGamma) {
      holdGamma = false;
      gammaInFlight();
      await gammaReleased;
    }
    if (body.action === 'trash' && Array.isArray(body.message_ids)) {
      serverTrashedIDs.push(...body.message_ids);
    }
    const response = await route.fetch();
    await route.fulfill({ response });
  });

  await row('Alpha memo').click();
  await page.keyboard.press('Delete');
  await page.keyboard.press('Delete');

  // Alpha succeeds; Beta fails, reappears in place, and shows the named error toast with Retry.
  const retryToast = liveToast(page, 'Couldn’t move "Beta report" to Trash');
  await expect(retryToast).toBeVisible();
  await expect(row('Beta report')).toBeVisible();
  await expect(row('Alpha memo')).toHaveCount(0);

  // Clicking Retry re-enqueues Beta report and lands it in Trash.
  await retryToast.locator('.toast-action', { hasText: 'Retry' }).click();
  await expect(row('Beta report')).toHaveCount(0);
  await expect(liveToast(page, 'Moved "Beta report" to Trash')).toBeVisible();
  await expect(rows).toHaveCount(2);

  // Part 2: Hold Gamma's POST so Delta stays strictly queued, Undo Delta while queued
  // (never hits server), then release Gamma and Undo Gamma after it completes.
  holdGamma = true;
  await row('Gamma invoice').click();
  await page.keyboard.press('Delete');
  await page.keyboard.press('Delete');

  await expect(rows).toHaveCount(0);
  const gammaToast = liveToast(page, 'Moved "Gamma invoice" to Trash');
  const deltaToast = liveToast(page, 'Moved "Delta notes" to Trash');
  await expect(gammaToast).toBeVisible();
  await expect(deltaToast).toBeVisible();

  await gammaStarted;
  // Undo Delta while it is still queued behind Gamma.
  await deltaToast.getByRole('button', { name: 'Undo' }).click();
  await expect(row('Delta notes')).toBeVisible();
  await expect(rows).toHaveCount(1);

  // Release Gamma so its POST finishes, then Undo Gamma after completion.
  releaseGamma();
  await expect.poll(() => serverTrashedIDs.includes(idBySubject.get('Gamma invoice')!)).toBe(true);
  // Delta was cancelled while queued so it must never have been sent to the server.
  expect(serverTrashedIDs).not.toContain(idBySubject.get('Delta notes')!);

  await gammaToast.getByRole('button', { name: 'Undo' }).click();
  await expect(row('Gamma invoice')).toBeVisible();
  await expect(row('Delta notes')).toBeVisible();
  await expect(rows).toHaveCount(2);

  await page.unroute('**/api/v1/mail/messages/actions');

  const accountNav = page.getByTestId('mail-sidebar').getByRole('navigation', { name: 'Mail Accounts' });
  await accountNav.getByRole('button', { name: /^Trash\b/ }).click();
  await expect(rows).toHaveCount(2);
  await expect(row('Alpha memo')).toBeVisible();
  await expect(row('Beta report')).toBeVisible();
});

test('rapid toolbar Trash clicks and Archive shortcuts queue optimistically without disabling buttons', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, {
    mail_mark_read_delay: 'manual',
    mail_conversation_grouping: false,
  });

  const subjects = ['Click 1', 'Click 2', 'Click 3', 'Archive 1', 'Archive 2', 'Keep me'] as const;
  await seedMessages(fakeMail, subjects);
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  const readingPane = page.getByTestId('mail-reading-pane');
  const rows = listPane.locator('.mail-message-row');
  await expect(rows).toHaveCount(6);

  let completedActions = 0;
  await page.route('**/api/v1/mail/messages/actions', async (route) => {
    if (route.request().method() !== 'POST') {
      await route.continue();
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 120));
    const response = await route.fetch();
    await route.fulfill({ response });
    completedActions += 1;
  });

  // Click Trash in the reading-pane toolbar 3 times rapidly while each POST is still in flight.
  await rows.first().click();
  const trashBtn = readingPane.getByRole('button', { name: 'Trash', exact: true });
  await expect(trashBtn).toBeVisible();
  await trashBtn.click();
  await trashBtn.click();
  await trashBtn.click();

  await expect(rows).toHaveCount(3);
  await expect(rows.first()).toContainText('Archive 1');

  // Press Archive ('e') twice rapidly.
  await page.keyboard.press('e');
  await page.keyboard.press('e');

  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('Keep me');

  await expect.poll(() => completedActions).toBe(5);
  await page.unroute('**/api/v1/mail/messages/actions');

  const accountNav = page.getByTestId('mail-sidebar').getByRole('navigation', { name: 'Mail Accounts' });
  await accountNav.getByRole('button', { name: /^Trash\b/ }).click();
  await expect(rows).toHaveCount(3);
  for (const subject of ['Click 1', 'Click 2', 'Click 3']) {
    await expect(listPane.locator('.mail-message-row', { hasText: subject })).toBeVisible();
  }

  await accountNav.getByRole('button', { name: /^Archive\b/ }).click();
  await expect(rows).toHaveCount(2);
  for (const subject of ['Archive 1', 'Archive 2']) {
    await expect(listPane.locator('.mail-message-row', { hasText: subject })).toBeVisible();
  }
});
