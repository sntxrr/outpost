import { admin, connectLocalBridgeMailAccount, expect, newTestContext, post, setPreferences, test } from './instance';

test.use({ preSeedAdmin: true });

// The navigation rail: fixed slim icons-only column on desktop/tablet, bottom app bar on upright phone, slim left strip on sideways phone.

test('Mail gets the width: the rail is fixed icons-only with tooltips and badges across pages and Surface styles', async ({ page, context, origin, fakeMail }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);
  await fakeMail.deliverMessage({
    from: 'Samira Chen <samira@studio.example>',
    to: ['alice@example.test'],
    subject: 'Friday cabin plan',
    body: 'We meet at 4:00 PM by the east trailhead.',
  });
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });
  await page.goto('/mail');
  const rail = page.getByTestId('navigation-rail');
  const reading = page.getByTestId('mail-reading-pane');

  // Fresh installs default to a calm dot tucked inside the collapsed Mail entry.
  const mailDot = rail.getByTestId('mail-rail-dot');
  await expect(mailDot).toBeVisible();
  await expect(rail.getByTestId('mail-rail-count')).toHaveCount(0);
  const navMailBox = (await page.getByTestId('nav-mail').boundingBox())!;
  const mailDotBox = (await mailDot.boundingBox())!;
  expect(mailDotBox.y).toBeGreaterThanOrEqual(navMailBox.y);
  expect(mailDotBox.x + mailDotBox.width).toBeLessThanOrEqual(navMailBox.x + navMailBox.width);

  // In Count mode, the unread count is a readable pill that sits clear of the envelope.
  await setPreferences(context, origin, { badge_mode: 'count' });
  await page.reload();
  const count = rail.getByTestId('mail-rail-count');
  await expect(count).toHaveText('1');
  const countBox = (await count.boundingBox())!;
  const iconBox = (await page.getByTestId('nav-mail').locator('svg').first().boundingBox())!;
  expect(countBox.height).toBeGreaterThanOrEqual(15);
  expect(countBox.x).toBeGreaterThanOrEqual(iconBox.x + iconBox.width);
  expect(countBox.x + countBox.width).toBeLessThanOrEqual((await rail.boundingBox())!.width);

  await page.getByTestId('mail-list-pane').getByRole('button', { name: /Friday cabin plan/ }).click();
  await expect(reading.getByRole('heading', { name: 'Friday cabin plan', exact: true })).toBeVisible();

  await expect(rail).not.toHaveAttribute('data-expanded');
  await expect(page.getByTestId('rail-toggle')).toHaveCount(0);
  expect(Math.round((await rail.boundingBox())!.width)).toBe(56);
  // Default Inset & Cards surface frames multi-pane Mail with an 8px inset margin + 1px border (791px at 1440px).
  expect((await reading.boundingBox())!.width).toBeGreaterThanOrEqual(790);

  // Pillars appear in Mail, Calendar, Contacts, Tasks, Drive, Notes order; Notes uses the notebook-and-pen icon; no ? or pin button on the rail.
  expect(
    await rail.locator('.rail-pillars > a[data-testid]').evaluateAll((links) => links.map((link) => link.getAttribute('data-testid'))),
  ).toEqual(['nav-mail', 'nav-calendar', 'nav-contacts', 'nav-tasks', 'nav-drive', 'nav-notes']);
  await expect(page.getByTestId('nav-notes').locator('svg')).toHaveClass(/lucide-notebook-pen\b/);
  await expect(page.getByTestId('rail-shortcuts')).toHaveCount(0);
  await expect(page.getByTestId('rail-toggle')).toHaveCount(0);
  await expect(rail.locator('.rail-label').first()).toBeHidden();

  // Every destination is one click away, named by its tooltip with its shortcut.
  await page.getByTestId('nav-drive').hover();
  const tooltip = page.locator('.ui-tooltip');
  await expect(tooltip).toContainText('Drive');
  await expect(tooltip.locator('kbd')).not.toHaveCount(0);
  await page.getByTestId('nav-drive').click();
  await expect(page).toHaveURL(/\/drive/);
  await expect(rail.locator('.rail-label').first()).toBeHidden();

  // Calendar and Contacts stay icons-only too, and pressing `\` no longer toggles the rail.
  await page.getByTestId('nav-calendar').click();
  await expect(page).toHaveURL(/\/calendar/);
  await expect(rail.getByText('Contacts', { exact: true })).toBeHidden();
  await page.keyboard.press('\\');
  await expect(rail.getByText('Contacts', { exact: true })).toBeHidden();
  expect(Math.round((await rail.boundingBox())!.width)).toBe(56);

  // Stale `railPinned: true` in outpost.shell localStorage is safely ignored across reload.
  await page.evaluate(() => {
    localStorage.setItem('outpost.shell', JSON.stringify({ state: { railPinned: true, sidebarOpen: true }, version: 0 }));
  });
  await page.reload();
  await expect(rail).not.toHaveAttribute('data-expanded');
  await expect(page.getByTestId('rail-toggle')).toHaveCount(0);
  await expect(rail.locator('.rail-label').first()).toBeHidden();
  expect(Math.round((await rail.boundingBox())!.width)).toBe(56);

  // Active accent tint, fixed slim width, and tooltips hold across all three desktop Surface styles in light and dark modes.
  await page.getByTestId('nav-mail').click();
  await expect(page).toHaveURL(/\/mail/);
  const navMail = page.getByTestId('nav-mail');
  for (const surface of ['inset', 'hybrid', 'flat'] as const) {
    for (const mode of ['light', 'dark'] as const) {
      await page.evaluate(([s, m]) => {
        document.documentElement.dataset.surface = s;
        document.documentElement.dataset.mode = m;
      }, [surface, mode] as const);
      expect(Math.round((await rail.boundingBox())!.width), `${surface}/${mode}`).toBe(56);
      await expect(navMail, `${surface}/${mode}`).toHaveAttribute('aria-current', 'page');
      const activeBg = await navMail.evaluate((el) => getComputedStyle(el).backgroundColor);
      expect(activeBg, `${surface}/${mode}`).not.toBe('rgba(0, 0, 0, 0)');
    }
  }

  // The Notes rail icon matches the notebook-and-pen icon User Settings uses for Notes.
  await page.goto('/settings/notes');
  await expect(page.getByRole('link', { name: 'Notes', exact: true }).locator('svg').first()).toHaveClass(/lucide-notebook-pen\b/);
  await expect(page.getByTestId('nav-notes').locator('svg')).toHaveClass(/lucide-notebook-pen\b/);
});

test('Workspace badge mode governs Tasks rail and Workbench toggle across Dot (default), Count, and Off, and skips counts fetches when Off', async ({
  page,
  context,
  origin,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, { calendar_timezone: 'UTC' });

  const rail = page.getByTestId('navigation-rail');
  const navTasks = page.getByTestId('nav-tasks');
  const workbenchToggle = page.getByTestId('workbench-toggle');

  // With zero tasks due today, both badges stay hidden.
  await page.goto('/drive');
  await expect(navTasks).toBeVisible();
  await expect(workbenchToggle).toBeVisible();
  await expect(rail.getByTestId('tasks-rail-count')).toHaveCount(0);
  await expect(rail.getByTestId('tasks-rail-dot')).toHaveCount(0);
  await expect(page.getByTestId('workbench-toggle-count')).toHaveCount(0);
  await expect(page.getByTestId('workbench-toggle-dot')).toHaveCount(0);
  await expect(navTasks).toHaveAccessibleName('Tasks');
  await expect(workbenchToggle).toHaveAccessibleName('Workbench');

  // Create two tasks due today (UTC) and verify default Dot mode shows subtle dots on Tasks rail and Workbench toggle.
  const todayUTC = new Date().toISOString().slice(0, 10);
  await post(context, origin, '/tasks', { title: 'First due task', due_date: todayUTC });
  await post(context, origin, '/tasks', { title: 'Second due task', due_date: todayUTC });

  await page.reload();
  const tasksDot = rail.getByTestId('tasks-rail-dot');
  await expect(tasksDot).toBeVisible();
  const navTasksBox = (await navTasks.boundingBox())!;
  const tasksDotBox = (await tasksDot.boundingBox())!;
  expect(tasksDotBox.y).toBeGreaterThanOrEqual(navTasksBox.y);
  expect(tasksDotBox.x + tasksDotBox.width).toBeLessThanOrEqual(navTasksBox.x + navTasksBox.width);
  await expect(rail.getByTestId('tasks-rail-count')).toHaveCount(0);
  await expect(navTasks).toHaveAccessibleName('Tasks, tasks due today');

  await expect(page.getByTestId('workbench-toggle-dot')).toBeVisible();
  await expect(page.getByTestId('workbench-toggle-count')).toHaveCount(0);
  await expect(workbenchToggle).toHaveAccessibleName('Workbench, tasks due today');

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(rail.getByTestId('tasks-rail-dot')).toBeVisible();

  // Count mode shows "2" on both Tasks rail and Workbench toggle.
  await setPreferences(context, origin, { badge_mode: 'count' });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.reload();
  await expect(rail.getByTestId('tasks-rail-count')).toHaveText('2');
  await expect(rail.getByTestId('tasks-rail-dot')).toHaveCount(0);
  await expect(navTasks).toHaveAccessibleName('Tasks, 2 due today');
  await expect(page.getByTestId('workbench-toggle-count')).toHaveText('2');
  await expect(page.getByTestId('workbench-toggle-dot')).toHaveCount(0);
  await expect(workbenchToggle).toHaveAccessibleName('Workbench, 2 tasks due today');

  // Off mode hides both badges completely and avoids querying /api/v1/tasks/counts on desktop and phone.
  await setPreferences(context, origin, { badge_mode: 'off' });
  let countsRequests = 0;
  page.on('request', (req) => {
    if (req.url().includes('/api/v1/tasks/counts')) countsRequests++;
  });

  const prefsLoaded = page.waitForResponse((response) =>
    response.url().endsWith('/api/v1/me/preferences') && response.request().method() === 'GET' && response.ok(),
  );
  await page.goto('/drive');
  await prefsLoaded;
  await expect(navTasks).toBeVisible();
  // Navigate to a second non-Tasks pillar so React has committed the loaded preferences before checking request count.
  await page.getByTestId('nav-notes').click();
  await expect(page).toHaveURL(/\/notes/);
  await expect(rail.getByTestId('tasks-rail-count')).toHaveCount(0);
  await expect(rail.getByTestId('tasks-rail-dot')).toHaveCount(0);
  await expect(page.getByTestId('workbench-toggle-count')).toHaveCount(0);
  await expect(page.getByTestId('workbench-toggle-dot')).toHaveCount(0);
  await expect(navTasks).toHaveAccessibleName('Tasks');
  await expect(workbenchToggle).toHaveAccessibleName('Workbench');
  expect(countsRequests).toBe(0);

  await page.setViewportSize({ width: 390, height: 844 });
  const phonePrefsLoaded = page.waitForResponse((response) =>
    response.url().endsWith('/api/v1/me/preferences') && response.request().method() === 'GET' && response.ok(),
  );
  await page.goto('/drive');
  await phonePrefsLoaded;
  await page.getByTestId('nav-notes').click();
  await expect(page).toHaveURL(/\/notes/);
  await expect(rail.getByTestId('tasks-rail-count')).toHaveCount(0);
  await expect(rail.getByTestId('tasks-rail-dot')).toHaveCount(0);
  await expect(navTasks).toHaveAccessibleName('Tasks');
  expect(countsRequests).toBe(0);

  // Turning badge mode back to Count resumes fetching /api/v1/tasks/counts and shows both count badges again.
  await setPreferences(context, origin, { badge_mode: 'count' });
  await page.setViewportSize({ width: 1440, height: 900 });
  const countsResumed = page.waitForResponse((response) =>
    response.url().includes('/api/v1/tasks/counts') && response.ok(),
  );
  await page.reload();
  await countsResumed;
  await expect(rail.getByTestId('tasks-rail-count')).toHaveText('2');
  await expect(page.getByTestId('workbench-toggle-count')).toHaveText('2');
  expect(countsRequests).toBeGreaterThan(0);
});

test('Navigation Rail and Workspace Header stay mounted while a delayed Pillar chunk loads', async ({ page, context, origin }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);
  await page.goto('/mail');

  const rail = page.getByTestId('navigation-rail');
  const header = page.getByTestId('workspace-header');
  await expect(rail).toBeVisible();
  await expect(header).toBeVisible();
  await expect(page.getByRole('heading', { level: 1, name: 'Mail', exact: true })).toBeVisible();

  await page.evaluate(() => {
    const railEl = document.querySelector('[data-testid="navigation-rail"]');
    const headerEl = document.querySelector('[data-testid="workspace-header"]');
    const tracker = { unmounted: false, sawOpeningOutpost: false, stop: () => {} };
    const check = () => {
      if (!railEl?.isConnected || !headerEl?.isConnected) tracker.unmounted = true;
      if (document.body.textContent?.includes('Opening Outpost…')) tracker.sawOpeningOutpost = true;
    };
    const observer = new MutationObserver(check);
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    tracker.stop = () => observer.disconnect();
    Reflect.set(window, '__shellContinuity', tracker);
  });

  let releaseChunk!: () => void;
  const released = new Promise<void>((resolve) => { releaseChunk = resolve; });
  let onChunkRequested!: () => void;
  const chunkRequested = new Promise<void>((resolve) => { onChunkRequested = resolve; });

  await page.route(/\/assets\/agenda-[^/]+\.js$/, async (route) => {
    onChunkRequested();
    await released;
    await route.continue();
  });

  try {
    await page.getByTestId('nav-calendar').click();
    await chunkRequested;

    await expect(page.getByTestId('workspace-pending')).toBeVisible();
    await expect(rail).toBeVisible();
    await expect(header).toBeVisible();
    await expect(page.getByText('Opening Outpost…')).toHaveCount(0);

    const duringPending = await page.evaluate(() => {
      const tracker = Reflect.get(window, '__shellContinuity') as { unmounted: boolean; sawOpeningOutpost: boolean };
      return { unmounted: tracker.unmounted, sawOpeningOutpost: tracker.sawOpeningOutpost };
    });
    expect(duringPending).toEqual({ unmounted: false, sawOpeningOutpost: false });

    releaseChunk();
    await expect(page).toHaveURL(/\/calendar/);
    await expect(page.getByRole('button', { name: 'Today', exact: true })).toBeVisible();
    await expect(page.getByTestId('workspace-pending')).toHaveCount(0);

    const afterLoad = await page.evaluate(() => {
      const tracker = Reflect.get(window, '__shellContinuity') as {
        unmounted: boolean;
        sawOpeningOutpost: boolean;
        stop: () => void;
      };
      tracker.stop();
      return { unmounted: tracker.unmounted, sawOpeningOutpost: tracker.sawOpeningOutpost };
    });
    expect(afterLoad).toEqual({ unmounted: false, sawOpeningOutpost: false });
  } finally {
    releaseChunk();
    await page.unroute(/\/assets\/agenda-[^/]+\.js$/);
  }
});

test('sideways touch phone moves Navigation Rail to a slim icon-only left strip with no bottom app bar', async ({ browser, origin }) => {
  const landscapeContext = await newTestContext(browser, {
    baseURL: origin,
    serviceWorkers: 'block',
    viewport: { width: 844, height: 390 },
    hasTouch: true,
  });
  try {
    await post(landscapeContext, origin, '/auth/setup', admin);
    const page = await landscapeContext.newPage();
    await page.goto('/calendar');
    await expect(page.getByRole('button', { name: 'Today', exact: true })).toBeVisible();

    const html = page.locator('html');
    const rail = page.getByTestId('navigation-rail');
    const nav = page.getByRole('navigation', { name: 'Workspace navigation' });

    const assertSidewaysLeftStrip = async (viewportHeight: number) => {
      await expect(html).toHaveAttribute('data-surface', 'phone');
      await expect(rail).not.toHaveAttribute('data-expanded');
      await expect(page.getByTestId('rail-toggle')).toHaveCount(0);
      await expect(nav.getByRole('link')).toHaveCount(6);
      await expect(nav.locator('.rail-label').first()).toBeHidden();

      const railBox = (await rail.boundingBox())!;
      const navBox = (await nav.boundingBox())!;
      const mainBox = (await page.locator('#workspace-main').boundingBox())!;

      // Slim strip anchored at the left edge, beside main, NOT a bottom bar.
      expect(railBox.x).toBe(0);
      expect(railBox.width).toBeGreaterThanOrEqual(44);
      expect(railBox.width).toBeLessThanOrEqual(60);
      expect(navBox.x).toBeLessThan(60);
      expect(navBox.width).toBeLessThanOrEqual(60);
      expect(mainBox.x).toBeGreaterThanOrEqual(Math.floor(railBox.width));
      expect(mainBox.y + mainBox.height).toBeGreaterThanOrEqual(viewportHeight - 2);

      // Links stack vertically down the left strip (ascending y, same x).
      const linkBoxes = await nav.getByRole('link').evaluateAll((links) =>
        links.map((el) => {
          const rect = el.getBoundingClientRect();
          return { x: Math.round(rect.x), y: Math.round(rect.y), height: Math.round(rect.height) };
        }),
      );
      expect(linkBoxes).toHaveLength(6);
      for (let i = 1; i < linkBoxes.length; i += 1) {
        expect(linkBoxes[i]!.x).toBe(linkBoxes[0]!.x);
        expect(linkBoxes[i]!.y).toBeGreaterThan(linkBoxes[i - 1]!.y);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
    };

    // 844x390 landscape touch phone.
    await assertSidewaysLeftStrip(390);

    // Navigation works directly from the slim left strip.
    await page.getByTestId('nav-contacts').click();
    await expect(page).toHaveURL(/\/contacts/);
    await expect(page.getByRole('region', { name: 'Contact list' })).toBeVisible();

    // 667x375 narrow landscape phone uses the exact same slim left strip.
    await page.setViewportSize({ width: 667, height: 375 });
    await assertSidewaysLeftStrip(375);

    // Rotating back to upright phone restores the bottom app bar with visible labels.
    await page.setViewportSize({ width: 390, height: 800 });
    await expect(html).toHaveAttribute('data-surface', 'phone');
    await expect(nav.locator('.rail-label').first()).toBeVisible();
    const bottomBarBox = (await nav.boundingBox())!;
    expect(bottomBarBox.x).toBe(0);
    expect(bottomBarBox.width).toBe(390);
    expect(Math.round(bottomBarBox.y + bottomBarBox.height)).toBe(800);
  } finally {
    await landscapeContext.close();
  }
});
