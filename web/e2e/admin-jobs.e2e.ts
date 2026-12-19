import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { BrowserContext } from '@playwright/test';
import { admin, connectLocalBridgeMailAccount, expect, post, test, type FakeMailServer } from './instance';

test.use({ preSeedAdmin: true });

async function readIOQueue(context: BrowserContext, origin: string) {
  const res = await context.request.get(`${origin}/api/v1/admin/jobs/queues`);
  if (!res.ok()) return null;
  const body = await res.json() as { queues: { queue: string; queued: number; running: number; failed: number }[] };
  return body.queues.find((q) => q.queue === 'io') ?? null;
}

async function waitForIOQueueIdle(context: BrowserContext, origin: string) {
  await expect.poll(async () => {
    const io = await readIOQueue(context, origin);
    return io ? io.queued + io.running : -1;
  }).toBe(0);
}

/**
 * Breaks the account's password at the fake server and asks for a sync, so a
 * real mail.sync job fails. Another connection (IDLE, say) can meet the new
 * password first and pause the account, which refuses the sync with 422: if
 * that already created a failed sync job, stop; otherwise reconnect with the
 * good password, wait for the reconnect sync to finish, and try again.
 */
async function failMailSync(context: BrowserContext, origin: string, fakeMail: FakeMailServer, accountID: string, badPassword: string) {
  const beforeFailed = (await readIOQueue(context, origin))?.failed ?? 0;
  await expect(async () => {
    await fakeMail.setPassword(fakeMail.username, badPassword);
    const response = await context.request.post(`${origin}/api/v1/mail/accounts/${accountID}/sync`, {
      data: {},
      headers: { Origin: origin },
    });
    if (response.status() === 422) {
      await waitForIOQueueIdle(context, origin);
      if (((await readIOQueue(context, origin))?.failed ?? 0) > beforeFailed) {
        return;
      }
      await fakeMail.setPassword(fakeMail.username, fakeMail.password);
      await post(context, origin, `/mail/accounts/${accountID}/reconnect`, { imap_password: fakeMail.password });
      await waitForIOQueueIdle(context, origin);
    }
    expect(response.status()).toBe(202);
  }).toPass();
}

test('Jobs screen shows live queue counts, retries a failed job via keyboard, offers no Cancel on recurring jobs, and fits narrow screens', async ({ page, context, origin, fakeMail }) => {
  await post(context, origin, '/auth/setup', admin);
  const account = await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Personal',
    color: '#3b82f6',
  });

  // Wait for the initial healthy mail.sync job to finish before breaking auth.
  await expect.poll(async () => {
    const res = await context.request.get(`${origin}/api/v1/admin/jobs/queues`);
    if (!res.ok()) return -1;
    const body = await res.json() as { queues: { queue: string; queued: number; running: number; failed: number }[] };
    const io = body.queues.find((q) => q.queue === 'io');
    return io ? io.queued + io.running : -1;
  }).toBe(0);

  await page.goto('/admin');
  const nav = page.getByRole('navigation', { name: 'Admin sections' });
  await nav.getByRole('link', { name: 'Background jobs', exact: true }).click();
  await expect(page).toHaveURL(origin + '/admin/jobs');

  const jobs = page.getByTestId('admin-jobs');
  await expect(jobs.getByRole('heading', { name: 'Background jobs' })).toBeVisible();
  await expect(jobs.getByText('Live updates active')).toBeVisible();
  // Queues read in plain words, with the raw name as small text, and every count is a button.
  const queues = jobs.getByTestId('admin-jobs-queues');
  await expect(queues.getByRole('heading', { name: /File work/ })).toContainText('io');
  await expect(queues.getByRole('heading', { name: /Maintenance/ })).toContainText('maintenance');
  await expect(queues.getByRole('button')).toHaveCount(6);
  await expect(page.getByText(/pillar/i)).toHaveCount(0);

  // A real mail.sync job fails permanently and arrives live over the Admin stream.
  await failMailSync(context, origin, fakeMail, account.id, 'rotated-invalid-password');

  const list = page.getByTestId('admin-jobs-list');
  const ioFailed = queues.getByRole('button', { name: /failed in File work$/ });
  await expect(ioFailed).toHaveAccessibleName('1 failed in File work');
  // The list opens on what needs attention, so the failed job is already there,
  // under a plain name with its code as small text.
  await expect(list.getByLabel('State', { exact: true })).toHaveValue('failed');
  await expect(list.getByRole('row', { name: /^Sync .* mail\.sync\S* File work failed/ })).toBeVisible();
  await expect(list.locator('tbody')).toContainText('File work');
  // Workspace address and password must never appear in the Admin Jobs screen.
  await expect(list).not.toContainText(fakeMail.username);
  await expect(list).not.toContainText('rotated-invalid-password');

  // Choosing the failed count by keyboard shows just those jobs.
  await ioFailed.focus();
  await page.keyboard.press('Enter');
  await expect(ioFailed).toHaveAttribute('aria-pressed', 'true');
  await expect(list.getByLabel('State', { exact: true })).toHaveValue('failed');
  await expect(list.getByLabel('Queue', { exact: true })).toHaveValue('io');
  await expect(list.locator('tbody tr')).toHaveCount(1);

  // Restore the fake mail server password, then retry the failed job via keyboard
  // and verify the screen updates live without reloading.
  await fakeMail.setPassword(fakeMail.username, fakeMail.password);
  const retryButton = list.getByRole('button', { name: /^Retry Sync / });
  await retryButton.focus();
  await page.keyboard.press('Enter');
  await expect(list.getByRole('status')).toContainText('Queued Sync');

  // The retried job succeeds and disappears from the failed view live.
  await expect(ioFailed).toHaveAccessibleName('0 failed in File work');
  await expect(list.getByRole('rowheader', { name: 'mail.sync' })).toHaveCount(0);

  // The queued count on Maintenance shows exactly that many jobs. They are
  // Outpost's own recurring checks (maintenance.* and webpush.* reminders),
  // which come back on their own, so none offers Cancel.
  const maintenanceQueued = queues.getByRole('button', { name: /queued in Maintenance$/ });
  await maintenanceQueued.click();
  await expect(maintenanceQueued).toHaveAttribute('aria-pressed', 'true');
  await expect(ioFailed).toHaveAttribute('aria-pressed', 'false');
  await expect(list.getByLabel('State', { exact: true })).toHaveValue('queued');
  await expect(list.getByLabel('Queue', { exact: true })).toHaveValue('maintenance');
  await expect.poll(async () => {
    const queuedCount = Number((await maintenanceQueued.textContent())?.match(/\d+/)?.[0]);
    const rowCount = await list.getByRole('rowheader').count();
    return queuedCount > 0 && rowCount === queuedCount;
  }).toBe(true);
  await expect(list.getByRole('rowheader').first()).toHaveAccessibleName(/^[A-Z][a-z].* (?:maintenance|webpush)\.\S+$/);
  await expect(list.getByRole('button', { name: /^Cancel / })).toHaveCount(0);

  // Narrow viewport (< 768px) stays free of horizontal overflow.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('html')).toHaveAttribute('data-surface', 'phone');
  await expect(jobs.getByRole('heading', { name: 'Background jobs' })).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(1);

  // Choosing the same count again shows every job.
  await maintenanceQueued.click();
  await expect(maintenanceQueued).toHaveAttribute('aria-pressed', 'false');
  await expect(list.getByLabel('State', { exact: true })).toHaveValue('all');
});

test('Rebuild search queues a maintenance job for the chosen app, updates live, writes an audit entry, and fits narrow screens', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const calendar = await post(context, origin, '/calendars', { name: 'Reindex E2E' }) as { id: string };
  const event = await post(context, origin, '/calendar/events', {
    calendar_id: calendar.id,
    summary: 'ChromiumReindexEvent4201',
    start: '2027-06-01',
  }) as { id: string };
  const task = await post(context, origin, '/tasks', {
    title: 'ChromiumReindexTask4201',
    tags: ['e2e/reindex'],
  }) as { id: string };

  await page.goto('/admin/jobs');
  const jobs = page.getByTestId('admin-jobs');
  const reindexPanel = jobs.getByTestId('admin-jobs-reindex');
  const list = jobs.getByTestId('admin-jobs-list');

  await expect(jobs.getByRole('heading', { name: 'Background jobs' })).toBeVisible();
  await expect(jobs.getByText('Live updates active')).toBeVisible();
  await expect(reindexPanel.getByRole('heading', { name: 'Search' })).toBeVisible();

  const app = reindexPanel.getByLabel('App', { exact: true });
  await expect(app.locator('option')).toHaveText(['All apps', 'Mail', 'Calendar', 'Contacts', 'Drive', 'Notes', 'Tasks']);
  await app.selectOption({ label: 'Calendar' });
  await reindexPanel.getByRole('button', { name: 'Rebuild search' }).click();

  await expect(list.getByRole('status')).toContainText('Queued a search rebuild for Calendar.');
  const row = list.locator('tbody tr').filter({ has: page.getByRole('rowheader', { name: 'search.reindex' }) }).first();
  await expect(row).toBeVisible();
  await expect(row).toContainText('Maintenance');
  await expect(row).toContainText('succeeded');

  // Queue a Tasks-only rebuild through the pillar selector as well.
  await app.selectOption({ label: 'Tasks' });
  await reindexPanel.getByRole('button', { name: 'Rebuild search' }).click();
  await expect(list.getByRole('status')).toContainText('Queued a search rebuild for Tasks.');
  const reindexRows = list.locator('tbody tr').filter({ has: page.getByRole('rowheader', { name: 'search.reindex' }) });
  await expect(reindexRows).toHaveCount(2);
  await expect(reindexRows.first()).toContainText('succeeded');

  // Verify the audit entries were written for both queued search reindex jobs (newest first).
  const auditRes = await context.request.get(`${origin}/api/v1/admin/audit-log?action=admin.search_reindex_queued`);
  expect(auditRes.ok()).toBe(true);
  const auditPage = await auditRes.json() as {
    items: { action: string; target_type?: string; metadata?: { pillar?: string; kind?: string } }[];
  };
  expect(auditPage.items.length).toBeGreaterThanOrEqual(2);
  expect(auditPage.items[0]?.target_type).toBe('job');
  expect(auditPage.items[0]?.metadata?.pillar).toBe('tasks');
  expect(auditPage.items[0]?.metadata?.kind).toBe('search.reindex');
  expect(auditPage.items[1]?.metadata?.pillar).toBe('calendar');

  // Search still finds both the seeded Calendar event and Task after the live rebuilds.
  const searchRes = await context.request.get(`${origin}/api/v1/search?q=ChromiumReindexEvent4201`);
  expect(searchRes.ok()).toBe(true);
  const searchBody = await searchRes.json() as {
    calendar: { id: string; summary_highlight: { text: string } }[];
  };
  expect(searchBody.calendar.some((hit) => hit.id === event.id && hit.summary_highlight.text === 'ChromiumReindexEvent4201')).toBe(true);

  const taskSearchRes = await context.request.get(`${origin}/api/v1/search?q=ChromiumReindexTask4201`);
  expect(taskSearchRes.ok()).toBe(true);
  const taskSearchBody = await taskSearchRes.json() as {
    tasks: { id: string; title_highlight: { text: string } }[];
  };
  expect(taskSearchBody.tasks.some((hit) => hit.id === task.id && hit.title_highlight.text === 'ChromiumReindexTask4201')).toBe(true);

  // Verify narrow screen has no horizontal overflow with the Search controls.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('html')).toHaveAttribute('data-surface', 'phone');
  await expect(reindexPanel.getByRole('button', { name: 'Rebuild search' })).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(1);
});

test('Clear and Clear all failed update every open Admin page live, block retry, and fit narrow screens', async ({ page, context, origin, fakeMail }) => {
  await post(context, origin, '/auth/setup', admin);
  const account = await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'ClearTest',
    color: '#3b82f6',
  });
  await waitForIOQueueIdle(context, origin);

  // Open two Admin Jobs pages to verify live updates arrive on every open Admin page.
  await page.goto('/admin/jobs');
  const page2 = await context.newPage();
  await page2.goto('/admin/jobs');

  const jobs1 = page.getByTestId('admin-jobs');
  const jobs2 = page2.getByTestId('admin-jobs');
  const queues1 = jobs1.getByTestId('admin-jobs-queues');
  const queues2 = jobs2.getByTestId('admin-jobs-queues');
  const list1 = jobs1.getByTestId('admin-jobs-list');
  const list2 = jobs2.getByTestId('admin-jobs-list');

  await expect(jobs1.getByText('Live updates active')).toBeVisible();
  await expect(jobs2.getByText('Live updates active')).toBeVisible();

  const ioFailed1 = queues1.getByRole('button', { name: /failed in File work$/ });
  const ioFailed2 = queues2.getByRole('button', { name: /failed in File work$/ });

  // Trigger three real failed mail.sync jobs one after another.
  for (const [index, badPassword] of ['clear-bad-1', 'clear-bad-2', 'clear-bad-3'].entries()) {
    await failMailSync(context, origin, fakeMail, account.id, badPassword);
    const wantLabel = `${index + 1} failed in File work`;
    await expect(ioFailed1).toHaveAccessibleName(wantLabel);
    await expect(ioFailed2).toHaveAccessibleName(wantLabel);
    await waitForIOQueueIdle(context, origin);
  }

  await expect(list1.locator('tbody tr')).toHaveCount(3);
  await expect(list2.locator('tbody tr')).toHaveCount(3);
  await expect(list1.getByRole('button', { name: 'Clear all failed' })).toBeVisible();

  // Capture the first failed job ID from its Clear button label so we can verify
  // Retry refuses it after clearing.
  const firstClearBtn = list1.getByRole('button', { name: /^Clear Sync / }).first();
  const clearLabel = (await firstClearBtn.getAttribute('aria-label')) ?? '';
  const clearedJobID = clearLabel.match(/job_[0-9a-f-]+$/)?.[0];
  expect(clearedJobID).toBeTruthy();

  // 1. Clear one failed job from page 1 and verify both open Admin pages update live.
  await firstClearBtn.click();
  await expect(list1.getByRole('status')).toContainText('Cleared Sync');
  await expect(ioFailed1).toHaveAccessibleName('2 failed in File work');
  await expect(ioFailed2).toHaveAccessibleName('2 failed in File work');
  await expect(list1.locator('tbody tr')).toHaveCount(2);
  await expect(list2.locator('tbody tr')).toHaveCount(2);

  // A cleared job cannot be retried via API and shows as cleared without Retry/Clear in All states.
  const retryClearedRes = await context.request.post(`${origin}/api/v1/admin/jobs/${clearedJobID}/retry`, {
    headers: { Origin: origin },
  });
  expect(retryClearedRes.status()).toBe(409);

  await list1.getByLabel('State', { exact: true }).selectOption('all');
  const clearedRow = list1.locator('tbody tr').filter({ hasText: 'cleared' }).first();
  await expect(clearedRow).toBeVisible();
  await expect(clearedRow.getByRole('button', { name: /^Retry / })).toHaveCount(0);
  await expect(clearedRow.getByRole('button', { name: /^Clear / })).toHaveCount(0);
  await list1.getByLabel('State', { exact: true }).selectOption('failed');
  await expect(list1.locator('tbody tr')).toHaveCount(2);

  // Check narrow screen with Clear all failed + per-row Clear/Retry buttons visible.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('html')).toHaveAttribute('data-surface', 'phone');
  await expect(list1.getByRole('button', { name: 'Clear all failed' })).toBeVisible();
  const narrowOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(narrowOverflow).toBeLessThanOrEqual(1);

  // 2. Clear all remaining failed jobs from page 1 and verify both pages update live.
  await list1.getByRole('button', { name: 'Clear all failed' }).click();
  const dialog = page.getByTestId('admin-jobs-clear-all-dialog');
  await expect(dialog.getByRole('heading', { name: 'Clear all 2 failed jobs?' })).toBeVisible();
  await dialog.getByRole('button', { name: 'Clear all failed' }).click();

  await expect(list1.getByRole('status')).toContainText('Cleared 2 failed jobs.');
  await expect(ioFailed1).toHaveAccessibleName('0 failed in File work');
  await expect(ioFailed2).toHaveAccessibleName('0 failed in File work');
  await expect(list1.getByText('No jobs match the selected filters.')).toBeVisible();
  await expect(list2.getByText('No jobs match the selected filters.')).toBeVisible();
  await expect(list1.getByRole('button', { name: 'Clear all failed' })).toHaveCount(0);
  await expect(list2.getByRole('button', { name: 'Clear all failed' })).toHaveCount(0);

  await page2.close();
});

test('Export failed jobs downloads every uncleared failed job as JSON or CSV with redacted fields, works via keyboard, and fits narrow screens', async ({ page, context, origin, fakeMail }) => {
  await post(context, origin, '/auth/setup', admin);
  const account = await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'ExportTest',
    color: '#3b82f6',
  });
  await waitForIOQueueIdle(context, origin);

  await page.goto('/admin/jobs');
  const jobs = page.getByTestId('admin-jobs');
  const queues = jobs.getByTestId('admin-jobs-queues');
  const list = jobs.getByTestId('admin-jobs-list');

  await expect(jobs.getByText('Live updates active')).toBeVisible();
  await expect(list.getByRole('button', { name: 'Export failed' })).toHaveCount(0);

  const ioFailed = queues.getByRole('button', { name: /failed in File work$/ });
  const badPasswords = ['export-secret-pw-1', 'export-secret-pw-2', 'export-secret-pw-3'];
  for (const [index, badPassword] of badPasswords.entries()) {
    await failMailSync(context, origin, fakeMail, account.id, badPassword);
    await expect(ioFailed).toHaveAccessibleName(`${index + 1} failed in File work`);
    await waitForIOQueueIdle(context, origin);
  }
  await expect(list.locator('tbody tr')).toHaveCount(3);

  // Clear one of the three failed jobs so we verify export excludes cleared jobs.
  const firstClearBtn = list.getByRole('button', { name: /^Clear Sync / }).first();
  const clearedJobID = ((await firstClearBtn.getAttribute('aria-label')) ?? '').match(/job_[0-9a-f-]+$/)?.[0];
  expect(clearedJobID).toBeTruthy();
  await firstClearBtn.click();
  await expect(ioFailed).toHaveAccessibleName('2 failed in File work');
  await expect(list.locator('tbody tr')).toHaveCount(2);

  // Query the API list to verify export matches the exact redacted job list.
  const listRes = await context.request.get(`${origin}/api/v1/admin/jobs?status=failed`);
  expect(listRes.ok()).toBe(true);
  const listedFailed = (await listRes.json() as {
    items: Array<{
      id: string;
      kind: string;
      queue: string;
      status: string;
      attempts: number;
      max_attempts: number;
      error_summary?: string;
    }>;
  }).items;
  expect(listedFailed).toHaveLength(2);

  // Filter the table to Maintenance (0 visible rows) to prove Export still exports
  // every uncleared failed job across the Instance, not just the visible page.
  await list.getByLabel('Queue', { exact: true }).selectOption('maintenance');
  await expect(list.getByText('No jobs match the selected filters.')).toBeVisible();

  const exportTrigger = list.getByRole('button', { name: 'Export failed' });
  await expect(exportTrigger).toBeVisible();

  // 1. Export as JSON via pointer click.
  await exportTrigger.click();
  const [jsonDownload] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('menuitem', { name: 'Export as JSON' }).click(),
  ]);
  expect(jsonDownload.suggestedFilename()).toBe('outpost-failed-jobs.json');
  await expect(list.getByRole('status')).toContainText('as JSON');

  const rawJSON = await readFile((await jsonDownload.path())!, 'utf8');
  for (const secret of [fakeMail.username, ...badPasswords, '"workspace_id"', '"payload"', clearedJobID!]) {
    expect(rawJSON).not.toContain(secret);
  }
  const exportedJSON = JSON.parse(rawJSON) as Array<{
    id: string;
    kind: string;
    queue: string;
    status: string;
    attempts: number;
    max_attempts: number;
    error_summary?: string;
  }>;
  expect(exportedJSON.map((j) => j.id)).toEqual(listedFailed.map((j) => j.id));
  for (let i = 0; i < listedFailed.length; i += 1) {
    expect(exportedJSON[i]?.kind).toBe(listedFailed[i]?.kind);
    expect(exportedJSON[i]?.queue).toBe(listedFailed[i]?.queue);
    expect(exportedJSON[i]?.status).toBe('failed');
    expect(exportedJSON[i]?.error_summary).toBe(listedFailed[i]?.error_summary);
  }

  // 2. Export as CSV via keyboard navigation.
  await exportTrigger.focus();
  await expect(exportTrigger).toBeFocused();
  await page.keyboard.press('Enter');
  const jsonItem = page.getByRole('menuitem', { name: 'Export as JSON' });
  const csvItem = page.getByRole('menuitem', { name: 'Export as CSV' });
  await expect(jsonItem).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(csvItem).toBeFocused();
  const [csvDownload] = await Promise.all([
    page.waitForEvent('download'),
    page.keyboard.press('Enter'),
  ]);
  expect(csvDownload.suggestedFilename()).toBe('outpost-failed-jobs.csv');
  await expect(list.getByRole('status')).toContainText('as CSV');

  const rawCSV = await readFile((await csvDownload.path())!, 'utf8');
  for (const secret of [fakeMail.username, ...badPasswords, clearedJobID!]) {
    expect(rawCSV).not.toContain(secret);
  }
  const csvLines = rawCSV.trim().split(/\r?\n/);
  expect(csvLines[0]).toBe('id,kind,queue,status,attempts,max_attempts,error_summary,run_at,created_at,updated_at');
  expect(csvLines).toHaveLength(3);
  expect(csvLines[1]).toContain(listedFailed[0]!.id);
  expect(csvLines[2]).toContain(listedFailed[1]!.id);

  // 3. Narrow screen stays free of horizontal overflow with Export failed + Clear all failed.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('html')).toHaveAttribute('data-surface', 'phone');
  await expect(exportTrigger).toBeVisible();
  await expect(list.getByRole('button', { name: 'Clear all failed' })).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(1);

  // 4. Clearing all remaining failed jobs removes Export failed once zero failed jobs remain.
  await list.getByRole('button', { name: 'Clear all failed' }).click();
  const dialog = page.getByTestId('admin-jobs-clear-all-dialog');
  await dialog.getByRole('button', { name: 'Clear all failed' }).click();
  await expect(ioFailed).toHaveAccessibleName('0 failed in File work');
  await expect(list.getByRole('button', { name: 'Export failed' })).toHaveCount(0);
});

test('Admin jobs auto-load subsequent pages on scroll without a Load more button, recover via Try again, and fit all Surface styles', async ({
  page,
  context,
  origin,
  dataDir,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await post(context, origin, '/auth/setup', admin);

  const totalJobs = 105;
  const database = new DatabaseSync(join(dataDir, 'outpost.db'));
  try {
    database.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE');
    const insert = database.prepare(
      `INSERT INTO jobs (id, pool, kind, payload_json, status, attempts, max_attempts, run_at, last_error, created_at, updated_at)
       VALUES (?, 'io', 'mail.sync', '{}', 'failed', 5, 5, ?, 'connection timed out', ?, ?)`,
    );
    for (let i = 1; i <= totalJobs; i++) {
      const id = `job_01942228-0000-7000-8000-${String(i).padStart(12, '0')}`;
      const ts = new Date(Date.UTC(2026, 0, 1, 12, 0, i)).toISOString();
      insert.run(id, ts, ts, ts);
    }
    database.exec('COMMIT');
  } finally {
    database.close();
  }

  let page3Cursor: string | null = null;
  let failPage3 = true;
  let page3FailureCount = 0;

  await page.route(
    (url) => url.pathname === '/api/v1/admin/jobs' && url.searchParams.has('cursor'),
    async (route) => {
      const cursor = new URL(route.request().url()).searchParams.get('cursor');
      if (page3Cursor === null) {
        const response = await route.fetch();
        const json = (await response.json()) as { next_cursor?: string | null };
        page3Cursor = json.next_cursor ?? null;
        await route.fulfill({ response });
        return;
      }
      if (cursor === page3Cursor && failPage3) {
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

  await page.goto('/admin/jobs');
  const list = page.getByTestId('admin-jobs-list');
  const rows = list.locator('tbody tr');
  const listEnd = list.getByTestId('admin-jobs-list-end');

  await expect(rows).toHaveCount(50);
  await expect(list.getByRole('button', { name: /Load more/i })).toHaveCount(0);
  await expect(listEnd).toHaveText('Loading more jobs…');

  // Scrolling to the end auto-loads page 2 (50 -> 100 rows) with no manual click.
  await listEnd.scrollIntoViewIfNeeded();
  await expect(rows).toHaveCount(100);
  await expect(list).toContainText('Showing 100 jobs');
  await expect(listEnd).toHaveText('Loading more jobs…');
  expect(page3Cursor).toBeTruthy();
  expect(page3FailureCount).toBe(0);

  // Scrolling to page 3 fails: loaded rows stay intact, inline error + Try again appear, and no retry loop occurs.
  await listEnd.scrollIntoViewIfNeeded();
  await expect(listEnd).toContainText('Could not load more jobs.');
  await expect(listEnd.getByRole('button', { name: 'Try again' })).toBeVisible();
  await expect(rows).toHaveCount(100);
  await expect(list.getByRole('alert')).toHaveCount(0);
  expect(page3FailureCount).toBe(2);

  // Verify the inline error and Try again state render cleanly across all Surface styles in Light and Dark modes.
  for (const surface of ['inset', 'hybrid', 'flat'] as const) {
    for (const mode of ['light', 'dark'] as const) {
      await page.evaluate(
        ([s, m]) => {
          document.documentElement.dataset.surface = s;
          document.documentElement.dataset.mode = m;
        },
        [surface, mode] as const,
      );
      await expect(listEnd.getByRole('button', { name: 'Try again' })).toBeVisible();
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(overflow, `${surface}/${mode} overflow`).toBeLessThanOrEqual(0);
    }
  }

  // Allowing page 3 and clicking Try again loads the remaining 5 jobs and clears ListEnd.
  failPage3 = false;
  await listEnd.getByRole('button', { name: 'Try again' }).click();
  await expect(rows).toHaveCount(totalJobs);
  await expect(list).toContainText(`Showing ${totalJobs} jobs`);
  await expect(listEnd).toBeEmpty();
  expect(page3FailureCount).toBe(2);
});
