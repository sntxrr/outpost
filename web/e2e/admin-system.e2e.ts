import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { admin, blockExternalRequests, expect, post, regularUser, test } from './instance';

test.use({ preSeedAdmin: true });

test('System screen renders live overview, degraded backends, missing tools, a link to storage per user, and narrow layout', async ({ page, context, browser, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const createdUser = await post<{ id: string; username: string; display_name: string }>(
    context,
    origin,
    '/admin/users',
    { ...regularUser, display_name: 'Samira Patel' },
  );

  // Upload a real file for Admin so storage totals are non-zero while
  // verifying private file names never appear on the System screen.
  const filesFolder = await post<{ id: string }>(context, origin, '/drive/items/folders', { name: 'Files' });
  const uploadPayload = Buffer.alloc(2048, 'a');
  const uploadResp = await context.request.post(
    origin + `/api/v1/drive/items/upload?parent_id=${encodeURIComponent(filesFolder.id)}&name=${encodeURIComponent('private-budget-e2e.txt')}`,
    {
      headers: {
        Origin: origin,
        'Content-Type': 'application/octet-stream',
      },
      data: uploadPayload,
    },
  );
  await expect(uploadResp).toBeOK();

  const metaResp = await context.request.get(origin + '/api/v1/meta');
  await expect(metaResp).toBeOK();
  const meta = await metaResp.json() as { server_version: string };
  const expectedVersion = meta.server_version.startsWith('v') ? meta.server_version : `v${meta.server_version}`;

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/admin');
  const nav = page.getByRole('navigation', { name: 'Admin sections' });
  await nav.getByRole('link', { name: 'Overview', exact: true }).click();
  await expect(page).toHaveURL(origin + '/admin/system');

  const system = page.getByTestId('admin-system');
  await expect(system.getByRole('heading', { name: 'System overview' })).toBeVisible();
  await expect(system.getByTestId('system-health-badge')).toHaveText('Healthy');
  await expect(system.getByTestId('system-version-badge')).toHaveText(expectedVersion);

  const runtimeCard = system.getByTestId('system-runtime-card');
  await expect(runtimeCard.getByRole('heading', { name: 'Instance runtime' })).toBeVisible();
  await expect(runtimeCard).toContainText(expectedVersion);
  await expect(runtimeCard).toContainText(/\d+[smhd]/);

  const diskCard = system.getByTestId('system-disk-card');
  await expect(diskCard.getByRole('heading', { name: 'Database & local disk' })).toBeVisible();
  await expect(diskCard).toContainText('SQLite database');
  await expect(diskCard).toContainText('Backups folder');
  await expect(diskCard).toContainText(/\d+(\.\d+)?\s+[KMGT]?B\s+of\s+\d+(\.\d+)?\s+[KMGT]?B/);

  const mediaCard = system.getByTestId('system-media-card');
  await expect(mediaCard.getByRole('heading', { name: 'Media tools' })).toBeVisible();
  await expect(mediaCard.getByTestId('media-tool-ffmpeg')).toBeVisible();
  await expect(mediaCard.getByTestId('media-tool-libvips')).toBeVisible();
  await expect(mediaCard.getByTestId('media-tool-poppler')).toBeVisible();

  const backendsCard = system.getByTestId('system-backends-card');
  await expect(backendsCard.getByRole('heading', { name: 'Storage Backends' })).toBeVisible();
  const defaultBackend = backendsCard.getByTestId('storage-backend-default');
  await expect(defaultBackend).toContainText('Local default');
  await expect(defaultBackend).toContainText('Reachable');

  const charts = page.getByTestId('admin-system-charts');
  const chartIDs = ['cpu', 'memory', 'requests', 'errors', 'bandwidth-in', 'bandwidth-out', 'sync-throughput'] as const;
  await expect(charts.getByRole('img')).toHaveCount(7);
  await expect(charts).not.toContainText('Placeholder data');
  await expect(charts.getByTestId('system-charts-badge')).toContainText(/Start-up reading|\d+ readings/);
  await expect(charts.getByTestId('system-charts-notice')).toContainText('in memory only');
  await expect(charts.getByTestId('system-chart-value-cpu')).toContainText('%');
  await expect(charts.getByTestId('system-chart-value-memory')).toContainText(/[KMGT]?B/);
  await expect(charts.getByTestId('system-chart-value-requests')).toContainText('req/min');
  await expect(charts.getByTestId('system-chart-value-errors')).toContainText('5xx/min');
  await expect(charts.getByTestId('system-chart-value-bandwidth-in')).toContainText('/min');
  await expect(charts.getByTestId('system-chart-value-bandwidth-out')).toContainText('/min');
  await expect(charts.getByTestId('system-chart-value-sync-throughput')).toContainText('items/min');
  await expect(charts.locator('svg[role="img"] circle')).toHaveCount(7);
  await expect(charts.getByTestId('system-chart-yaxis-cpu').locator('span')).toHaveText(['100%', '50%', '0%']);
  for (const id of chartIDs) {
    await expect(charts.getByTestId(`system-chart-yaxis-${id}`).locator('span')).toHaveCount(3);
    const avgLine = charts.getByTestId(`system-chart-avg-${id}`);
    await expect(avgLine).toHaveCount(1);
    await expect(avgLine).toHaveAttribute('stroke-dasharray', '4 3');
  }

  // Verify the dashed average line reflects the mean across multiple readings (e.g., 20% and 60% CPU -> 40% avg).
  await page.route(origin + '/api/v1/admin/system/readings', async (route) => {
    const upstream = await route.fetch();
    const json = await upstream.json() as { readings: Record<string, unknown>[]; [key: string]: unknown };
    const sample = json.readings[0] ?? {};
    const t0 = '2026-12-05T12:00:00Z';
    const t1 = '2026-12-05T12:01:00Z';
    await route.fulfill({
      response: upstream,
      json: {
        ...json,
        latest_seq: 2,
        readings: [
          { ...sample, seq: 1, recorded_at: t0, interval_seconds: 60, cpu_percent: 20, requests_5xx: 2 },
          { ...sample, seq: 2, recorded_at: t1, interval_seconds: 60, cpu_percent: 60, requests_5xx: 4 },
        ],
      },
    });
  });
  await system.getByRole('button', { name: 'Refresh' }).click();
  await expect(charts.getByTestId('system-chart-cpu')).toContainText('Avg 40%');
  await expect(charts.getByTestId('system-chart-avg-cpu')).toHaveAttribute('y1', '56.4');
  await expect(charts.getByTestId('system-chart-errors')).toContainText('Avg 3/min');
  await page.unroute(origin + '/api/v1/admin/system/readings');

  // Verify the empty-after-restart state renders cleanly when the buffer is empty.
  await page.route(origin + '/api/v1/admin/system/readings', async (route) => {
    const upstream = await route.fetch();
    const json = await upstream.json() as Record<string, unknown>;
    await route.fulfill({
      response: upstream,
      json: { ...json, readings: [], latest_seq: 0 },
    });
  });
  await system.getByRole('button', { name: 'Refresh' }).click();
  await expect(charts.getByTestId('system-charts-badge')).toHaveText('Empty after restart');
  await expect(charts.getByTestId('system-charts-notice')).toContainText('empty after a restart');
  await expect(charts.getByTestId('system-chart-value-cpu')).toHaveText('—');
  await expect(charts.getByTestId('system-chart-avg-cpu')).toHaveCount(0);
  await page.unroute(origin + '/api/v1/admin/system/readings');
  await system.getByRole('button', { name: 'Refresh' }).click();
  await expect(charts.getByTestId('system-chart-value-cpu')).toContainText('%');
  await expect(charts.getByTestId('system-chart-avg-cpu')).toHaveCount(1);

  // Storage per User is on Users & invites; System links there instead of repeating it.
  await expect(system.getByRole('table')).toHaveCount(0);
  const storageLink = system.getByRole('link', { name: /Storage for each user/ });
  await expect(storageLink).toHaveAttribute('href', '/admin/users');
  await expect(system).not.toContainText('private-budget-e2e.txt');

  // The seven single-metric charts sit in a two-column grid on desktop.
  const chartBoxes = await charts.locator('figure').evaluateAll((figures) =>
    figures.map((figure) => figure.getBoundingClientRect()).map((box) => ({ x: Math.round(box.x), y: Math.round(box.y) })));
  expect(chartBoxes).toHaveLength(7);
  expect(new Set(chartBoxes.map((box) => box.x)).size).toBe(2);
  expect(new Set(chartBoxes.map((box) => box.y)).size).toBe(4);

  // Real unreachable Storage Backend: attach a temporary local directory override for
  // Samira, then remove it on disk and refresh the overview.
  await post(context, origin, '/auth/step-up', { password: admin.password });
  const overrideDir = await mkdtemp(join(tmpdir(), 'outpost-system-override-'));
  try {
    const attachResp = await context.request.put(origin + `/api/v1/admin/users/${createdUser.id}/storage`, {
      headers: { Origin: origin },
      data: { backend: 'local', local_root: overrideDir },
    });
    await expect(attachResp).toBeOK();

    await system.getByRole('button', { name: 'Refresh' }).click();
    const overrideRow = backendsCard.getByTestId(`storage-backend-local:${createdUser.username}`);
    await expect(overrideRow).toBeVisible();
    await expect(overrideRow).toContainText('Reachable');

    await rm(overrideDir, { recursive: true, force: true });
    await system.getByRole('button', { name: 'Refresh' }).click();
    await expect(system.getByTestId('system-health-badge')).toHaveText('Degraded');
    await expect(overrideRow).toContainText('Unreachable');

    // Reset override back to Instance default and confirm health recovers.
    const resetResp = await context.request.put(origin + `/api/v1/admin/users/${createdUser.id}/storage`, {
      headers: { Origin: origin },
      data: { backend: 'default' },
    });
    await expect(resetResp).toBeOK();
    await system.getByRole('button', { name: 'Refresh' }).click();
    await expect(system.getByTestId('system-health-badge')).toHaveText('Healthy');
  } finally {
    await rm(overrideDir, { recursive: true, force: true });
  }

  // Verify the Missing media tool state renders cleanly even on hosts where all tools are installed.
  await page.route(origin + '/api/v1/admin/system/overview', async (route) => {
    const upstream = await route.fetch();
    const json = await upstream.json() as {
      media_tools: { name: string; found: boolean; active: boolean; detail: string }[];
    };
    json.media_tools = json.media_tools.map((tool) =>
      tool.name === 'poppler'
        ? { ...tool, found: false, active: false, detail: 'Not found on PATH — PDF cover thumbnails and PDF text search unavailable' }
        : tool,
    );
    await route.fulfill({ response: upstream, json });
  });
  await system.getByRole('button', { name: 'Refresh' }).click();
  await expect(mediaCard.getByTestId('media-tool-poppler')).toContainText('Missing');
  await page.unroute(origin + '/api/v1/admin/system/overview');

  // The link opens Users & invites, where each User's storage shows.
  await storageLink.click();
  await expect(page).toHaveURL(origin + '/admin/users');
  await expect(page.getByRole('row', { name: /Samira Patel/ })).toBeVisible();
  await expect(page.getByRole('row', { name: new RegExp(admin.email) })).toContainText('2 KB');

  // Narrow viewport (< 768px) stays free of horizontal overflow.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/admin/system');
  await expect(system.getByRole('heading', { name: 'System overview' })).toBeVisible();
  await expect(charts.getByRole('img')).toHaveCount(7);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(1);

  // Non-Admin Users are redirected away from Admin routes and cannot open Admin APIs or stream.
  const userContext = await browser.newContext({ baseURL: origin, serviceWorkers: 'block' });
  try {
    await blockExternalRequests(userContext, origin);
    await post(userContext, origin, '/auth/login', { identifier: regularUser.email, password: regularUser.password });
    const streamDenied = await userContext.request.get(origin + '/api/v1/admin/events');
    expect(streamDenied.status()).toBe(403);
    const logsDenied = await userContext.request.get(origin + '/api/v1/admin/system/logs');
    expect(logsDenied.status()).toBe(403);
    const overviewDenied = await userContext.request.get(origin + '/api/v1/admin/system/overview');
    expect(overviewDenied.status()).toBe(403);
    const readingsDenied = await userContext.request.get(origin + '/api/v1/admin/system/readings');
    expect(readingsDenied.status()).toBe(403);

    const userPage = await userContext.newPage();
    await userPage.goto('/admin/system');
    await expect(userPage).toHaveURL(origin + '/mail');
  } finally {
    await userContext.close();
  }
});

test('System screen shows failed scheduled backup warning, links to Backups, and clears live when a backup succeeds', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);

  type ScheduledBackupStatus = {
    status: 'succeeded' | 'failed';
    started_at: string;
    finished_at: string;
    error?: string;
  };
  let simulatedLastBackup: ScheduledBackupStatus | undefined;

  await page.route(origin + '/api/v1/admin/system/overview', async (route) => {
    const upstream = await route.fetch();
    const json = await upstream.json() as Record<string, unknown>;
    if (simulatedLastBackup) {
      json.last_scheduled_backup = simulatedLastBackup;
    } else {
      delete json.last_scheduled_backup;
    }
    await route.fulfill({ response: upstream, json });
  });

  try {
    await page.goto('/admin/system');
    const system = page.getByTestId('admin-system');
    await expect(system.getByTestId('system-health-badge')).toHaveText('Healthy');
    await expect(system).toHaveAttribute('data-stream', 'connected');
    await expect(system.getByRole('button', { name: 'Refresh' })).toBeEnabled();

    // Nothing shows when no scheduled backup has run yet.
    const alert = system.getByTestId('system-backup-failure-alert');
    await expect(alert).toHaveCount(0);

    // Trigger a real backup job so the server emits backup.updated over the Admin SSE stream;
    // the System screen refreshes without a reload and displays the failed scheduled backup warning.
    const failedAt = '2026-12-02T03:00:04Z';
    simulatedLastBackup = {
      status: 'failed',
      started_at: '2026-12-02T03:00:00Z',
      finished_at: failedAt,
      error: 'create scheduled backup: disk full',
    };
    const triggerFailResp = await context.request.post(origin + '/api/v1/admin/backups', {
      headers: { Origin: origin, 'Idempotency-Key': randomUUID() },
    });
    expect(triggerFailResp.status()).toBe(202);

    await expect(alert).toBeVisible();
    await expect(alert).toHaveAttribute('role', 'alert');
    await expect(alert).toContainText('Last scheduled backup failed');
    await expect(alert).toContainText('create scheduled backup: disk full');
    await expect(alert.locator(`time[datetime="${failedAt}"]`)).toBeVisible();

    // Narrow viewport keeps the warning free of horizontal overflow.
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(alert).toBeVisible();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(1);
    await page.setViewportSize({ width: 1280, height: 720 });

    // Clicking the warning's link navigates to the Backups screen.
    const backupsLink = alert.getByRole('link', { name: 'View Backups' });
    await expect(backupsLink).toHaveAttribute('href', '/admin/backups');
    await backupsLink.click();
    await expect(page).toHaveURL(origin + '/admin/backups');
    await expect(page.getByTestId('admin-backups')).toBeVisible();

    // Return to System, wait for the live Admin stream and initial overview fetch to settle,
    // then trigger another real backup after switching to succeeded; the warning clears without a reload.
    await page.getByRole('navigation', { name: 'Admin sections' }).getByRole('link', { name: 'Overview', exact: true }).click();
    await expect(page).toHaveURL(origin + '/admin/system');
    await expect(alert).toBeVisible();
    await expect(system).toHaveAttribute('data-stream', 'connected');
    await expect(system.getByRole('button', { name: 'Refresh' })).toBeEnabled();

    simulatedLastBackup = {
      status: 'succeeded',
      started_at: '2026-12-03T03:00:00Z',
      finished_at: '2026-12-03T03:00:02Z',
    };
    const triggerOkResp = await context.request.post(origin + '/api/v1/admin/backups', {
      headers: { Origin: origin, 'Idempotency-Key': randomUUID() },
    });
    expect(triggerOkResp.status()).toBe(202);

    await expect(alert).toHaveCount(0);
  } finally {
    await page.unroute(origin + '/api/v1/admin/system/overview');
  }
});

test('shows persistent non-dismissible Insecure HTTP banner across /admin/* for Admins only and renders cleanly across Surfaces and modes', async ({ page, context, browser, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  await post(context, origin, '/admin/users', { ...regularUser, display_name: 'Samira Patel' });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/admin/system');
  await expect(page.getByTestId('admin-system')).toBeVisible();

  // Loopback HTTP reports insecure_http_warning: false -> neither banner nor Bell alert appears.
  await expect(page.getByTestId('insecure-http-notice')).toHaveCount(0);
  await expect(page.getByTestId('notification-bell-indicator')).toHaveCount(0);

  // When GET /api/v1/meta reports insecure_http_warning: true, Admins see the permanent banner across /admin/*.
  await page.route(origin + '/api/v1/meta', async (route) => {
    const upstream = await route.fetch();
    const json = await upstream.json() as Record<string, unknown>;
    await route.fulfill({ response: upstream, json: { ...json, insecure_http_warning: true } });
  });

  try {
    await page.reload();
    const banner = page.getByTestId('insecure-http-notice');
    await expect(banner).toBeVisible();
    await expect(banner).toContainText('Insecure HTTP');
    await expect(banner).toContainText('Configure an HTTPS public URL');
    await expect(banner.getByRole('button')).toHaveCount(0);

    // Persists across other /admin/* routes.
    await page.getByRole('navigation', { name: 'Admin sections' }).getByRole('link', { name: 'Users & invites' }).click();
    await expect(page).toHaveURL(origin + '/admin/users');
    await expect(banner).toBeVisible();

    // Renders cleanly across all 3 Surface styles and both Light/Dark modes without overlap or sideways overflow.
    await page.goto('/admin/system');
    await expect(banner).toBeVisible();
    const borderWidths: Record<string, string> = {};
    for (const surface of ['inset', 'hybrid', 'flat'] as const) {
      for (const mode of ['light', 'dark'] as const) {
        const metrics = await page.evaluate(({ nextSurface, nextMode }) => {
          document.documentElement.dataset.surface = nextSurface;
          document.documentElement.dataset.mode = nextMode;
          const header = document.querySelector<HTMLElement>('header.workspace-heading')!;
          const notice = document.querySelector<HTMLElement>('[data-testid="insecure-http-notice"]')!;
          const layout = document.querySelector<HTMLElement>('[data-testid="admin-layout"]')!;
          const headerBox = header.getBoundingClientRect();
          const noticeBox = notice.getBoundingClientRect();
          const layoutBox = layout.getBoundingClientRect();
          const style = getComputedStyle(notice);
          return {
            height: noticeBox.height,
            belowHeader: noticeBox.top >= headerBox.bottom - 1,
            aboveLayout: noticeBox.bottom <= layoutBox.top + 1,
            overflow: document.documentElement.scrollWidth - window.innerWidth,
            borderInlineStartWidth: style.borderInlineStartWidth,
          };
        }, { nextSurface: surface, nextMode: mode });
        expect(metrics.height, `${surface}/${mode} banner height`).toBeGreaterThan(20);
        expect(metrics.belowHeader, `${surface}/${mode} banner sits below Admin header`).toBe(true);
        expect(metrics.aboveLayout, `${surface}/${mode} banner sits above Admin section layout`).toBe(true);
        expect(metrics.overflow, `${surface}/${mode} horizontal overflow`).toBeLessThanOrEqual(1);
        borderWidths[surface] = metrics.borderInlineStartWidth;
      }
    }
    expect(borderWidths.inset).toBe('3px');
    expect(borderWidths.flat).toBe('2px');

    // Phone viewport (390px): banner remains visible on both /admin list view and /admin/system with zero overflow.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/admin');
    await expect(banner).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
    await page.goto('/admin/system');
    await expect(banner).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);

    // Outside /admin/*, the inline banner does not appear.
    await page.goto('/drive');
    await expect(banner).toHaveCount(0);
  } finally {
    await page.unroute(origin + '/api/v1/meta');
  }

  // Non-Admin Users never see the /admin/* banner or the Notification Bell alert, even when insecure_http_warning is true.
  const userContext = await browser.newContext({ baseURL: origin, serviceWorkers: 'block' });
  try {
    await blockExternalRequests(userContext, origin);
    await post(userContext, origin, '/auth/login', { identifier: regularUser.email, password: regularUser.password });
    const userPage = await userContext.newPage();
    await userPage.route(origin + '/api/v1/meta', async (route) => {
      const upstream = await route.fetch();
      const json = await upstream.json() as Record<string, unknown>;
      await route.fulfill({ response: upstream, json: { ...json, insecure_http_warning: true } });
    });

    await userPage.goto('/mail');
    await expect(userPage.getByTestId('notification-bell')).toBeVisible();
    await expect(userPage.getByTestId('insecure-http-notice')).toHaveCount(0);
    await expect(userPage.getByTestId('notification-bell-indicator')).toHaveCount(0);
    await userPage.getByTestId('notification-bell').click();
    await expect(userPage.getByTestId('notifications-empty')).toContainText('All caught up');
    await expect(userPage.getByTestId('notification-insecure-http')).toHaveCount(0);

    await userPage.goto('/admin/system');
    await expect(userPage).toHaveURL(origin + '/mail');
    await expect(userPage.getByTestId('insecure-http-notice')).toHaveCount(0);
    await expect(userPage.getByTestId('notification-bell-indicator')).toHaveCount(0);
  } finally {
    await userContext.close();
  }
});
