import { admin, expect, post, test } from './instance';

/** Asks for a page that does not exist, which writes one log line, and returns its request ID. */
async function logProbe(context: import('@playwright/test').BrowserContext, origin: string, name: string) {
  const response = await context.request.get(`${origin}/api/v1/${name}`);
  expect(response.status()).toBe(404);
  const requestID = response.headers()['x-request-id'] ?? '';
  expect(requestID).toMatch(/^req_/);
  return requestID;
}

test('Logs streams new lines while open, filters, pauses, copies and fits a phone', async ({ page, context, origin }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);

  // Logs is its own section under Server; Overview no longer shows log lines.
  await page.goto('/admin/system');
  const system = page.getByTestId('admin-system');
  await expect(system).toHaveAttribute('data-stream', 'connected');
  const unseenID = await logProbe(context, origin, 'logs-probe-on-overview');
  await expect(system.getByRole('heading', { name: 'System overview' })).toBeVisible();
  await expect(page.getByText(unseenID)).toHaveCount(0);

  const nav = page.getByRole('navigation', { name: 'Admin sections' });
  await nav.getByRole('link', { name: 'Logs', exact: true }).click();
  await expect(page).toHaveURL(origin + '/admin/logs');

  const logs = page.getByTestId('admin-logs');
  const viewport = logs.getByTestId('logs-viewport');
  const badge = logs.getByTestId('logs-stream-badge');
  await expect(logs.getByRole('heading', { name: 'Logs' })).toBeVisible();
  await expect(badge).toHaveText('Live');
  // Recent lines load when the page opens, including the one written on Overview.
  await expect(viewport).toContainText(unseenID);

  // A new line arrives live. The log never shows a raw request path, so each probe is found by its request ID.
  const liveID = await logProbe(context, origin, 'logs-probe-live-01');
  await expect(viewport).toContainText(liveID);
  await expect(viewport).not.toContainText('logs-probe-live-01');

  // Filter by part of Outpost and by level.
  await logs.getByLabel('Part of Outpost').selectOption('http');
  await expect(viewport).toContainText(liveID);
  await logs.getByLabel('Level').selectOption({ label: 'Errors' });
  await expect(viewport).not.toContainText(liveID);
  await logs.getByLabel('Level').selectOption('all');
  await logs.getByLabel('Part of Outpost').selectOption('all');
  await expect(viewport).toContainText(liveID);

  // Keyboard: pause holds new lines until resumed.
  await logs.getByRole('button', { name: 'Pause' }).focus();
  await page.keyboard.press('Enter');
  await expect(logs.getByRole('button', { name: 'Resume' })).toHaveAttribute('aria-pressed', 'true');
  await expect(logs.getByRole('status')).toHaveText('Log paused.');
  const pausedID = await logProbe(context, origin, 'logs-probe-paused-02');
  await expect(badge).toContainText(/Paused · \d+ new/);
  await expect(viewport).not.toContainText(pausedID);

  await logs.getByRole('button', { name: 'Resume' }).focus();
  await page.keyboard.press('Enter');
  await expect(badge).toHaveText('Live');
  await expect(viewport).toContainText(pausedID);

  // Keyboard: copy lines announces the result.
  await logs.getByRole('button', { name: 'Copy lines' }).focus();
  await page.keyboard.press('Enter');
  await expect(logs.getByRole('status')).toContainText(/Copied \d+ log line|Could not copy/);

  // Phone size: no horizontal scroll.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(logs.getByRole('heading', { name: 'Logs' })).toBeVisible();
  await expect(viewport).toContainText(pausedID);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(1);

});

test.describe('Admin Logs viewport bounds', () => {
  test.use({ preSeedAdmin: true });

  test('keeps .admin-logs-viewport as the sole vertical scroll container on desktop (with or without docked Workbench) and phone across all Surface styles and modes', async ({ page, context, origin }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await post(context, origin, '/auth/setup', admin);

    // Seed enough log lines so .admin-logs-viewport overflows internally at every tested height.
    await Promise.all(
      Array.from({ length: 40 }, (_, index) => context.request.get(`${origin}/api/v1/logs-bounds-probe-${index}`)),
    );

    await page.goto('/admin/logs');
    const logs = page.getByTestId('admin-logs');
    const viewport = logs.getByTestId('logs-viewport');
    await expect(logs.getByTestId('logs-stream-badge')).toHaveText('Live');
    await expect.poll(async () => viewport.locator('.admin-logs-entry').count()).toBeGreaterThanOrEqual(40);

    async function expectSingleScrollBounds(label: string, options?: { checkBottomNav?: boolean }) {
      const metrics = await page.evaluate((checkBottomNav) => {
        const doc = document.documentElement;
        const logViewport = document.querySelector<HTMLElement>('[data-testid="logs-viewport"]');
        const logPanel = document.querySelector<HTMLElement>('.admin-logs-panel');
        if (!logViewport || !logPanel) return null;

        const viewportRect = logViewport.getBoundingClientRect();
        const panelRect = logPanel.getBoundingClientRect();
        const overflowingAncestors: string[] = [];
        let cursor = logViewport.parentElement;
        while (cursor && cursor !== doc) {
          const style = getComputedStyle(cursor);
          const scrollsY = style.overflowY === 'auto' || style.overflowY === 'scroll';
          if (scrollsY && cursor.scrollHeight > cursor.clientHeight + 1) {
            overflowingAncestors.push(cursor.className || cursor.tagName);
          }
          cursor = cursor.parentElement;
        }

        const bottomNav = checkBottomNav ? document.querySelector<HTMLElement>('.rail-pillars') : null;
        const bottomLimit = bottomNav ? bottomNav.getBoundingClientRect().top : window.innerHeight;

        return {
          docOverflowY: doc.scrollHeight - doc.clientHeight,
          docOverflowX: doc.scrollWidth - doc.clientWidth,
          viewportHeight: viewportRect.height,
          viewportBottom: viewportRect.bottom,
          panelBottom: panelRect.bottom,
          bottomLimit,
          innerScrollOverflowY: logViewport.scrollHeight - logViewport.clientHeight,
          overflowingAncestors,
        };
      }, Boolean(options?.checkBottomNav));

      expect(metrics, `${label}: logs viewport should be mounted`).not.toBeNull();
      expect(metrics!.docOverflowY, `${label}: document must not vertically overflow`).toBeLessThanOrEqual(1);
      expect(metrics!.docOverflowX, `${label}: document must not horizontally overflow`).toBeLessThanOrEqual(1);
      expect(metrics!.viewportHeight, `${label}: logs viewport should stay usable`).toBeGreaterThan(120);
      expect(metrics!.innerScrollOverflowY, `${label}: logs viewport itself should scroll`).toBeGreaterThan(0);
      expect(metrics!.viewportBottom, `${label}: logs viewport must not clip past bottom bound`).toBeLessThanOrEqual(metrics!.bottomLimit + 1);
      expect(metrics!.panelBottom, `${label}: logs panel must not clip past bottom bound`).toBeLessThanOrEqual(metrics!.bottomLimit + 1);
      expect(metrics!.overflowingAncestors, `${label}: no ancestor should double-scroll`).toEqual([]);
    }

    // Desktop 1440x900 across all 3 Surface styles in Light and Dark mode.
    for (const surface of ['inset', 'hybrid', 'flat'] as const) {
      for (const mode of ['light', 'dark'] as const) {
        await page.evaluate(({ s, m }) => {
          document.documentElement.dataset.surface = s;
          document.documentElement.dataset.mode = m;
        }, { s: surface, m: mode });
        await expectSingleScrollBounds(`desktop 1440x900 ${surface}/${mode}`);
      }
    }

    // Desktop 1440x900 with docked Workbench.
    await page.getByTestId('workbench-toggle').click();
    const drawer = page.getByTestId('workbench-drawer');
    await expect(drawer).toBeVisible();
    await page.getByTestId('workbench-pin').click();
    await expect(drawer).toHaveAttribute('data-docked', 'true');
    await expectSingleScrollBounds('desktop 1440x900 docked workbench');
    await page.getByTestId('workbench-close').click();
    await expect(drawer).toBeHidden();

    // Desktop 1280x800.
    await page.setViewportSize({ width: 1280, height: 800 });
    await expectSingleScrollBounds('desktop 1280x800');

    // Phone 390x844 across all 3 Surface styles in Light and Dark mode.
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(logs.getByRole('heading', { name: 'Logs' })).toBeVisible();
    for (const surface of ['inset', 'hybrid', 'flat'] as const) {
      for (const mode of ['light', 'dark'] as const) {
        await page.evaluate(({ s, m }) => {
          document.documentElement.dataset.surface = s;
          document.documentElement.dataset.mode = m;
        }, { s: surface, m: mode });
        await expectSingleScrollBounds(`phone 390x844 ${surface}/${mode}`, { checkBottomNav: true });
      }
    }
  });
});
