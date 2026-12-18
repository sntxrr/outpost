import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { BrowserContext } from '@playwright/test';
import { admin, expect, newTestContext, pickDate, post, regularUser, setPreferences, test } from './instance';

async function seedAuditEntries(context: BrowserContext, browser: import('@playwright/test').Browser, origin: string) {
  await post(context, origin, '/auth/setup', admin);
  await post(context, origin, '/auth/step-up', { password: admin.password });
  // Two actors: the Admin, and a regular User who signs in.
  const user = await post<{ id: string }>(context, origin, '/admin/users', {
    email: regularUser.email,
    username: 'regular',
    display_name: 'Regular User',
    password: regularUser.password,
  });
  await post(context, origin, '/admin/invites', { email: 'invited@example.test' });
  const userContext = await newTestContext(browser);
  try {
    await post(userContext, origin, '/auth/login', { identifier: regularUser.email, password: regularUser.password });
  } finally {
    await userContext.close();
  }
  return user;
}

function futureCivilDate(monthsAhead: number, day: number): string {
  const now = new Date();
  const target = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + monthsAhead, day));
  return target.toISOString().slice(0, 10);
}

test.describe('Audit log at desktop size', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('reads in plain words, opens for the raw record, and filters as the filters change', async ({
    page, context, browser, origin,
  }) => {
    const user = await seedAuditEntries(context, browser, origin);
    await setPreferences(context, origin, {
      calendar_timezone: 'UTC',
      date_format: 'dmy',
      calendar_week_start: 'monday',
    });

    await page.goto('/admin/audit');
    const audit = page.getByTestId('admin-audit');
    const entries = audit.getByRole('list', { name: 'Audit log entries' });
    const entry = (label: string) => entries.getByTestId('audit-entry').filter({ hasText: label });

    // Plain words, the target by name, and no raw codes until an entry is opened.
    await expect(entry('Created a user')).toContainText(`${admin.email} → Regular User`);
    await expect(entry('Created an invite')).toContainText('Invite for invited@example.test');
    await expect(entry('Signed in')).toContainText(regularUser.email);
    await expect(entry('Set up the server')).toBeVisible();
    await expect(entries.getByText('admin.user_created')).toBeHidden();

    // The keyboard opens an entry to its raw code, target ID and address.
    const created = entry('Created a user');
    await created.locator('summary').focus();
    await page.keyboard.press('Enter');
    await expect(created.getByText('admin.user_created')).toBeVisible();
    await expect(created).toContainText(user.id);
    await expect(created).toContainText('Local connection');

    // The "Who" box filters after a pause in typing, with no Apply button.
    await expect(audit.getByRole('button', { name: /Apply/ })).toHaveCount(0);
    await audit.getByLabel('Who').fill(regularUser.email);
    await expect(entry('Created an invite')).toHaveCount(0);
    await expect(entry('Signed in')).toBeVisible();
    await audit.getByRole('button', { name: 'Clear filters' }).click();
    await expect(entry('Created an invite')).toBeVisible();
    await expect(audit.getByRole('button', { name: 'Clear filters' })).toHaveCount(0);

    // "What happened" lists plain labels and applies at once.
    await audit.getByLabel('What happened').selectOption({ label: 'Created an invite' });
    await expect(entry('Created an invite')).toBeVisible();
    await expect(entry('Created a user')).toHaveCount(0);

    // Exports keep the raw codes.
    const [jsonDownload] = await Promise.all([
      page.waitForEvent('download'),
      audit.getByRole('button', { name: 'Export JSON' }).click(),
    ]);
    expect(jsonDownload.suggestedFilename()).toBe('outpost-audit-log.json');
    await expect(audit.getByRole('status')).toContainText('as JSON');
    const exportedJSON = JSON.parse(await readFile((await jsonDownload.path())!, 'utf8')) as Array<{ action: string; actor_email?: string }>;
    expect(exportedJSON).toHaveLength(1);
    expect(exportedJSON[0]?.action).toBe('admin.invite_created');
    expect(exportedJSON[0]?.actor_email).toBe(admin.email);

    const exportCSV = audit.getByRole('button', { name: 'Export CSV' });
    await exportCSV.focus();
    const [csvDownload] = await Promise.all([page.waitForEvent('download'), page.keyboard.press('Enter')]);
    expect(csvDownload.suggestedFilename()).toBe('outpost-audit-log.csv');
    const csvLines = (await readFile((await csvDownload.path())!, 'utf8')).trim().split(/\r?\n/);
    expect(csvLines[0]).toBe('id,created_at,actor_type,actor_id,actor_email,actor_username,action,target_type,target_id,client_ip,metadata');
    expect(csvLines).toHaveLength(2);
    expect(csvLines[1]).toContain('admin.invite_created');

    // Date presets: today keeps everything; chosen dates in the future match nothing.
    await audit.getByRole('button', { name: 'Clear filters' }).click();
    const when = audit.getByLabel('When');
    // Each preset ends today, so a row dated later never matches.
    for (const preset of ['Last 30 days', 'Last 7 days', 'Today']) {
      const [request] = await Promise.all([
        page.waitForRequest((r) => r.url().includes('/api/v1/admin/audit-log?')),
        when.selectOption({ label: preset }),
      ]);
      const params = new URL(request.url()).searchParams;
      expect(params.get('to'), preset).toBeTruthy();
      expect(params.get('from')! <= params.get('to')!, preset).toBe(true);
    }
    await expect(entry('Created a user')).toBeVisible();
    await expect(entry('Signed in')).toBeVisible();
    await when.selectOption({ label: 'Choose dates…' });
    await expect(audit.locator('input[type="date"]')).toHaveCount(0);
    const fromPicker = audit.getByLabel('From', { exact: true });
    const toPicker = audit.getByLabel('To', { exact: true });
    const futureFrom = futureCivilDate(2, 5);
    const futureTo = futureCivilDate(2, 12);

    // DatePicker honors weekStart (Monday first) and date_format (DMY) preferences.
    await fromPicker.click();
    const fromPickerId = await fromPicker.getAttribute('data-date-picker-id');
    const fromPopover = page.locator(`[data-date-picker-popover="true"][data-date-picker-id=${JSON.stringify(fromPickerId)}]`);
    await expect(fromPopover.locator('thead th').first()).toHaveAttribute('aria-label', 'Monday');
    await page.keyboard.press('Escape');
    await expect(fromPopover).toBeHidden();

    await pickDate(fromPicker, futureFrom);
    await expect(fromPicker).toHaveAttribute('data-value', futureFrom);
    await expect(fromPicker).toContainText(/^5 [A-Z][a-z]{2} \d{4}$/);
    await expect(audit.getByText('Nothing matches these filters.')).toBeVisible();

    const [rangeRequest] = await Promise.all([
      page.waitForRequest((r) => r.url().includes('/api/v1/admin/audit-log?') && new URL(r.url()).searchParams.get('to') === futureTo),
      pickDate(toPicker, futureTo),
    ]);
    const rangeParams = new URL(rangeRequest.url()).searchParams;
    expect(rangeParams.get('from')).toBe(futureFrom);
    expect(rangeParams.get('to')).toBe(futureTo);
    await expect(toPicker).toHaveAttribute('data-value', futureTo);

    // Clearing From individually removes the start bound while keeping To set.
    await audit.getByRole('button', { name: 'Clear start date', exact: true }).click();
    await expect(fromPicker).toHaveAttribute('data-value', '');
    await expect(toPicker).toHaveAttribute('data-value', futureTo);
    await expect(entry('Created a user')).toBeVisible();

    await audit.getByRole('button', { name: 'Clear filters' }).click();
    await expect(audit.getByLabel('From', { exact: true })).toHaveCount(0);
    await expect(entry('Created a user')).toBeVisible();

    // A deleted User still shows, as "Deleted user", with its ID in the record.
    const removed = await context.request.delete(`${origin}/api/v1/admin/users/${user.id}`, { headers: { Origin: origin } });
    expect(removed.ok()).toBe(true);
    await page.reload();
    await expect(entry('Deleted a user')).toContainText('→ Deleted user');
    const deleted = entry('Created a user');
    await expect(deleted).toContainText('→ Deleted user');
    await deleted.locator('summary').click();
    await expect(deleted).toContainText(user.id);
  });
});

test('Audit log auto-loads subsequent pages on scroll without a Show more button and recovers via Try again', async ({
  page,
  context,
  origin,
  dataDir,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await post(context, origin, '/auth/setup', admin);

  const seeded = 105;
  let totalCount = 0;
  const database = new DatabaseSync(join(dataDir, 'outpost.db'));
  try {
    database.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE');
    const insert = database.prepare(
      `INSERT INTO audit_logs (id, actor_type, actor_id, action, target_type, target_id, client_ip, metadata_json, created_at)
       VALUES (?, 'system', 'system', 'admin.invite_created', 'instance', 'inst', '127.0.0.1', '{}', ?)`,
    );
    for (let i = 1; i <= seeded; i++) {
      const id = `aud_01942228-0000-7000-8000-${String(i).padStart(12, '0')}`;
      const ts = new Date(Date.UTC(2026, 0, 1, 12, 0, i)).toISOString();
      insert.run(id, ts);
    }
    const row = database.prepare('SELECT COUNT(*) AS count FROM audit_logs').get() as { count: number };
    totalCount = row.count;
    database.exec('COMMIT');
  } finally {
    database.close();
  }
  expect(totalCount).toBeGreaterThan(100);

  let page3Cursor: string | null = null;
  let failPage3 = true;
  let page3FailureCount = 0;

  await page.route(
    (url) => url.pathname === '/api/v1/admin/audit-log' && url.searchParams.has('cursor'),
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

  await page.goto('/admin/audit');
  const audit = page.getByTestId('admin-audit');
  const rows = audit.getByTestId('audit-entry');
  const listEnd = audit.getByTestId('admin-audit-list-end');

  await expect(rows).toHaveCount(50);
  await expect(audit.getByRole('button', { name: /Show more|Load more/i })).toHaveCount(0);
  await expect(listEnd).toHaveText('Loading more entries…');

  // Scrolling to the end auto-loads page 2 (50 -> 100 entries) with no manual click.
  await listEnd.scrollIntoViewIfNeeded();
  await expect(rows).toHaveCount(100);
  await expect(audit).toContainText('Showing 100 entries');
  await expect(listEnd).toHaveText('Loading more entries…');
  expect(page3Cursor).toBeTruthy();
  expect(page3FailureCount).toBe(0);

  // Scrolling to page 3 fails: loaded rows stay intact, inline error + Try again appear, and no retry loop occurs.
  await listEnd.scrollIntoViewIfNeeded();
  await expect(listEnd).toContainText('Could not load more entries.');
  await expect(listEnd.getByRole('button', { name: 'Try again' })).toBeVisible();
  await expect(rows).toHaveCount(100);
  await expect(audit.getByRole('alert')).toHaveCount(0);
  expect(page3FailureCount).toBe(2);

  // Allowing page 3 and clicking Try again loads the remaining entries and clears ListEnd.
  failPage3 = false;
  await listEnd.getByRole('button', { name: 'Try again' }).click();
  await expect(rows).toHaveCount(totalCount);
  await expect(audit).toContainText(`Showing ${totalCount} entries`);
  await expect(listEnd).toBeEmpty();
  expect(page3FailureCount).toBe(2);
});
