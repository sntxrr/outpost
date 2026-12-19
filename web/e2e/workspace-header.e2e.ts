import { admin, connectLocalBridgeMailAccount, expect, hoursAgo, newTestContext, openUserMenu, post, regularUser, setPreferences, test } from './instance';

test.use({ preSeedAdmin: true });

// The Workspace Header: one 56px bar across the top of the window, above the
// Navigation Rail, with the User menu at its right end.

test.describe('with Drive available', () => {
  test.use({ driveSeed: admin });

  test('the header spans the window above the rail and stays there while the page scrolls', async ({ page, context, origin }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await page.goto('/drive');
    const header = page.getByTestId('workspace-header');
    const rail = page.getByTestId('navigation-rail');
    await expect(header).toBeVisible();
    await expect(header).toHaveRole('banner');

    // One bar, edge to edge, with the rail starting right under it.
    const pageWidth = await page.evaluate(() => document.documentElement.clientWidth);
    expect(await header.boundingBox()).toEqual({ x: 0, y: 0, width: pageWidth, height: 56 });
    expect(await rail.boundingBox()).toMatchObject({ x: 0, y: 56 });
    const railColour = await rail.evaluate((element) => getComputedStyle(element).backgroundColor);
    await expect(header).toHaveCSS('background-color', railColour);

    // Mark on the left (bare lookout tower, no background box), search in the middle, the User menu at the right end.
    const markEl = header.locator('.brand-mark');
    await expect(markEl).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(markEl.getByTestId('outpost-mark')).toBeVisible();
    await expect(markEl.locator('[data-part="beacon"]')).toBeVisible();
    const mark = (await markEl.boundingBox())!;
    const search = (await header.getByTestId('header-search').boundingBox())!;
    const userMenu = (await header.getByRole('button', { name: 'User menu' }).boundingBox())!;
    expect(mark.x + mark.width).toBeLessThan(search.x);
    expect(search.x + search.width).toBeLessThan(userMenu.x);
    expect(Math.abs(search.x + search.width / 2 - pageWidth / 2)).toBeLessThanOrEqual(1);
    expect(pageWidth - (userMenu.x + userMenu.width)).toBeLessThanOrEqual(16);
    // + New, Workbench toggle, and notifications have their places, in that order, before the User menu,
    // with breathing room between them and a circular Notification Bell matching the avatar.
    expect(await header.locator('.workspace-header-actions > [data-testid]')
      .evaluateAll((slots) => slots.map((slot) => slot.getAttribute('data-testid'))))
      .toEqual(['header-new-slot', 'header-workbench-slot', 'header-notifications-slot', 'profile-menu']);
    const newSlot = (await header.getByTestId('header-new-slot').boundingBox())!;
    const workbenchSlot = (await header.getByTestId('header-workbench-slot').boundingBox())!;
    const bell = header.getByTestId('notification-bell');
    const bellBox = (await bell.boundingBox())!;
    const bellCircle = bell.locator('.header-notifications-circle');
    const bellCircleBox = (await bellCircle.boundingBox())!;
    const workbenchCircleBox = (await header.locator('.workbench-toggle-circle').boundingBox())!;
    const avatarBox = (await header.getByTestId('profile-menu').locator('.user-avatar').boundingBox())!;
    expect(workbenchSlot.x - (newSlot.x + newSlot.width)).toBeGreaterThanOrEqual(8);
    expect(bellBox.x - (workbenchSlot.x + workbenchSlot.width)).toBeGreaterThanOrEqual(8);
    expect(userMenu.x - (bellBox.x + bellBox.width)).toBeGreaterThanOrEqual(8);
    expect(bellBox.width).toBe(bellBox.height);
    expect(bellBox.width).toBe(userMenu.width);
    expect(bellBox.height).toBe(userMenu.height);
    expect(bellCircleBox.width).toBe(avatarBox.width);
    expect(bellCircleBox.height).toBe(avatarBox.height);
    // Search bar, + New, Workbench circle, Notification bell circle, and avatar all share the same height.
    expect(search.height).toBe(newSlot.height);
    expect(workbenchCircleBox.height).toBe(newSlot.height);
    expect(bellCircleBox.height).toBe(newSlot.height);
    expect(avatarBox.height).toBe(newSlot.height);
    const bellRadius = await bellCircle.evaluate((el) => parseFloat(getComputedStyle(el).borderTopLeftRadius));
    expect(bellRadius).toBeGreaterThanOrEqual(bellCircleBox.width / 2);

    // Search opens from the persistent header combobox.
    await header.getByRole('combobox', { name: 'Search' }).click();
    await expect(page.getByTestId('header-search-dropdown')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('header-search-dropdown')).toHaveCount(0);

    // A long page scrolls under the header; the header and the rail stay put.
    await page.goto('/settings/shortcuts');
    await expect(page.getByRole('heading', { level: 1, name: 'Keyboard shortcuts' })).toBeVisible();
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight)).toBeGreaterThan(200);
    await page.mouse.move(720, 500);
    await page.mouse.wheel(0, 600);
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(200);
    expect(await header.boundingBox()).toMatchObject({ x: 0, y: 0, height: 56 });
    expect(await rail.boundingBox()).toMatchObject({ x: 0, y: 56 });
  });

  test('the User menu holds Settings, Admin, activity, shortcuts and Sign out, and rings the avatar in Settings and Admin', async ({ page, context, browser, origin }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/admin/users', { ...regularUser, display_name: 'Samira Patel' });
    await page.goto('/drive');
    const trigger = page.getByRole('button', { name: 'User menu', exact: true });
    const avatar = trigger.locator('.user-avatar');
    await expect(trigger).toHaveAttribute('data-testid', 'profile-menu');
    await expect(trigger).not.toHaveAttribute('title');
    await expect(avatar).toHaveCSS('box-shadow', 'none');

    // Hovering and focusing the avatar shows Outpost's own tooltip, not a browser title tooltip.
    await trigger.hover();
    const userTip = page.locator('.ui-tooltip').filter({ hasText: 'User menu' });
    await expect(userTip).toBeVisible();
    await page.mouse.move(720, 500);
    await expect(userTip).toHaveCount(0);
    await page.keyboard.press('Tab');
    await trigger.focus();
    await expect(userTip).toBeVisible();

    let menu = await openUserMenu(page);
    await expect(userTip).toHaveCount(0);
    await expect(menu.getByRole('menuitem')).toHaveText([/^\s*User Settings/, /^\s*Admin/, /^\s*Activity & uploads$/, /^\s*Keyboard shortcuts/, /^\s*Sign out$/]);
    await expect(menu.getByTestId('user-menu-account')).toContainText(admin.email);
    // Each item is one line, its shortcut beside its name.
    const settingsKeys = process.platform === 'darwin' ? ['⌥', '⇧', 'S'] : ['Alt', 'Shift', 'S'];
    const adminKeys = process.platform === 'darwin' ? ['⌥', '⇧', 'A'] : ['Alt', 'Shift', 'A'];
    await expect(menu.getByRole('menuitem', { name: 'User Settings' }).locator('kbd')).toHaveText(settingsKeys);
    await expect(menu.getByTestId('admin-nav').locator('kbd')).toHaveText(adminKeys);
    expect((await menu.getByRole('menuitem', { name: 'User Settings' }).boundingBox())!.height)
      .toBe((await menu.getByRole('menuitem', { name: 'Sign out' }).boundingBox())!.height);
    // It drops down from the avatar, inside the window, and keeps its 16rem desktop width.
    const triggerBox = (await trigger.boundingBox())!;
    const popup = (await menu.boundingBox())!;
    expect(popup.width).toBeGreaterThanOrEqual(250);
    expect(popup.y).toBeGreaterThanOrEqual(triggerBox.y + triggerBox.height);
    expect(popup.x + popup.width).toBeLessThanOrEqual(1440);

    // The avatar wears a ring in User Settings and in Admin, the places the menu leads to.
    await menu.getByRole('menuitem', { name: 'User Settings' }).click();
    await expect(page).toHaveURL(/\/settings/);
    await expect(menu).toHaveCount(0);
    await expect(avatar).not.toHaveCSS('box-shadow', 'none');
    menu = await openUserMenu(page);
    await expect(menu.getByTestId('admin-nav')).toHaveText(/Admin/);
    await expect(menu.getByTestId('admin-nav').getByTestId('key-chips')).toBeVisible();
    await menu.getByTestId('admin-nav').click();
    await expect(page).toHaveURL(/\/admin/);
    await expect(avatar).not.toHaveCSS('box-shadow', 'none');
    await page.getByTestId('nav-calendar').click();
    await expect(page).toHaveURL(/\/calendar/);
    await expect(avatar).toHaveCSS('box-shadow', 'none');

    menu = await openUserMenu(page);
    await menu.getByRole('menuitem', { name: 'Keyboard shortcuts' }).click();
    await expect(page.getByRole('dialog', { name: 'Keyboard shortcuts' })).toBeVisible();
    await page.keyboard.press('Escape');

    // Someone who is not an Admin: their own initials and name, and no Admin item.
    const userContext = await newTestContext(browser, { baseURL: origin, serviceWorkers: 'block', viewport: { width: 1440, height: 900 } });
    try {
      await post(userContext, origin, '/auth/login', { identifier: regularUser.email, password: regularUser.password });
      const userPage = await userContext.newPage();
      await userPage.goto('/calendar');
      await expect(userPage.getByRole('button', { name: 'User menu', exact: true })).toHaveText('SP');
      const userMenu = await openUserMenu(userPage);
      await expect(userMenu.getByTestId('user-menu-account')).toHaveText('Samira Patel' + regularUser.email);
      await expect(userMenu.getByRole('menuitem', { name: 'User Settings' })).toBeVisible();
      await expect(userMenu.getByRole('menuitem', { name: 'Admin' })).toHaveCount(0);
      await expect(userMenu.getByTestId('admin-nav')).toHaveCount(0);
      await userMenu.getByRole('menuitem', { name: 'Sign out' }).click();
      await expect(userPage).toHaveURL(/\/login/);
    } finally {
      await userContext.close();
    }
  });
});

test('on a phone the header fits the screen above the page, with the Pillars along the bottom', async ({ page, context, origin }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await post(context, origin, '/auth/setup', admin);
  const header = page.getByTestId('workspace-header');
  const tabBar = page.getByRole('navigation', { name: 'Workspace navigation' });
  for (const [path, ready] of [
    ['/calendar', page.getByRole('button', { name: 'Today', exact: true })],
    ['/contacts', page.getByRole('region', { name: 'Contact list' })],
    ['/settings', page.getByRole('heading', { level: 1, name: 'User Settings' })],
  ] as const) {
    await page.goto(path);
    await expect(ready, path).toBeVisible();
    // Nothing sticks out sideways.
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), path).toBe(0);
    expect(await header.boundingBox(), path).toEqual({ x: 0, y: 0, width: 390, height: 56 });
    for (const control of [header.getByRole('button', { name: 'Search' }), header.getByRole('button', { name: 'User menu' })]) {
      const box = (await control.boundingBox())!;
      expect(box.x, path).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width, path).toBeLessThanOrEqual(390);
    }
    // The Pillars stay in the bottom row, the full width of the screen.
    const bar = (await tabBar.boundingBox())!;
    expect(bar, path).toMatchObject({ x: 0, width: 390 });
    expect(bar.y + bar.height, path).toBeLessThanOrEqual(844);
    await expect(tabBar.getByRole('link'), path).toHaveCount(6);
    await expect(page.getByTestId('rail-toggle'), path).toBeHidden();
    await expect(page.getByTestId('workbench-toggle'), path).toBeHidden();
  }

  // The menu opens inside the screen.
  const menu = await openUserMenu(page);
  const popup = (await menu.boundingBox())!;
  expect(popup.x).toBeGreaterThanOrEqual(0);
  expect(popup.x + popup.width).toBeLessThanOrEqual(390);
  const appearanceGroup = menu.getByRole('group', { name: 'Appearance' });
  await expect(appearanceGroup).toBeVisible();
  const groupBox = (await appearanceGroup.boundingBox())!;
  expect(groupBox.x).toBeGreaterThanOrEqual(popup.x);
  expect(groupBox.x + groupBox.width).toBeLessThanOrEqual(popup.x + popup.width + 1);
  await expect(menu.getByRole('menuitem', { name: 'Sign out' })).toBeVisible();
});

test('on a phone the header and inline notice hide on downward scroll and reveal on upward scroll while the app bar stays pinned', async ({ browser, origin, fakeMail }) => {
  const phoneContext = await newTestContext(browser, {
    baseURL: origin,
    serviceWorkers: 'block',
    viewport: { width: 390, height: 800 },
    hasTouch: true,
  });
  try {
    await post(phoneContext, origin, '/auth/setup', admin);
    await setPreferences(phoneContext, origin, { mail_conversation_grouping: false });
    for (let i = 0; i < 24; i += 1) {
      const n = String(i + 1).padStart(2, '0');
      await fakeMail.deliverMessage({
        from: 'Rowan Park <rowan@grove.example>',
        to: [fakeMail.username],
        subject: `Scroll check ${n}`,
        body: `Message body ${n}.`,
        headers: { 'Message-ID': `<header-scroll-${n}@grove.example>` },
        date: hoursAgo(i + 1),
      });
    }
    await connectLocalBridgeMailAccount(phoneContext, origin, fakeMail, { name: 'Personal' });

    const page = await phoneContext.newPage();
    await page.goto('/mail');

    const header = page.getByTestId('workspace-header');
    const notice = page.getByTestId('master-key-notice');
    const pillarBar = page.locator('.mail-list-header');
    const tabBar = page.getByRole('navigation', { name: 'Workspace navigation' });

    await expect(page.locator('html')).toHaveAttribute('data-surface', 'phone');
    await expect(header).toBeVisible();
    await expect(notice).toBeVisible();
    await expect(pillarBar).toBeVisible();
    await expect(tabBar).toBeVisible();
    await expect(page.getByTestId('mail-list-pane').locator('.mail-message-row')).toHaveCount(24);

    // At the top: header at y=0, sticky-top = 56px, inline notice below header, bottom bar anchored at bottom.
    const stickyTopPx = () => page.evaluate(() => {
      const probe = document.createElement('div');
      probe.style.cssText = 'position:fixed;top:var(--workspace-sticky-top);visibility:hidden;';
      document.body.append(probe);
      const top = parseFloat(getComputedStyle(probe).top);
      probe.remove();
      return Math.round(top);
    });
    expect(await stickyTopPx()).toBe(56);
    expect((await header.boundingBox())!).toMatchObject({ x: 0, y: 0, width: 390, height: 56 });
    const initialTabBox = (await tabBar.boundingBox())!;
    expect(Math.round(initialTabBox.y + initialTabBox.height)).toBe(800);

    // Scroll down past header + notice: header hides, notice scrolls away, sticky-top drops to 0, PillarBar pins at y=0.
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight)).toBeGreaterThan(300);
    await page.evaluate(() => window.scrollTo(0, 420));
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(220);
    await expect(header).toHaveAttribute('data-phone-hidden', 'true');
    await expect.poll(stickyTopPx).toBe(0);
    await expect.poll(async () => {
      const box = await header.boundingBox();
      return box ? Math.round(box.y + box.height) : 999;
    }).toBeLessThanOrEqual(0);
    const noticeHiddenBox = (await notice.boundingBox())!;
    expect(noticeHiddenBox.y + noticeHiddenBox.height).toBeLessThanOrEqual(0);
    await expect.poll(async () => {
      const box = await pillarBar.boundingBox();
      return box ? Math.round(box.y) : 999;
    }).toBe(0);
    const scrolledTabBox = (await tabBar.boundingBox())!;
    expect(Math.round(scrolledTabBox.y + scrolledTabBox.height)).toBe(800);

    // Scroll back up partway down the list: header reveals at y=0, sticky-top returns to 56px,
    // PillarBar shifts under the header, and the inline notice stays scrolled away.
    await page.evaluate(() => window.scrollBy(0, -140));
    await expect(header).not.toHaveAttribute('data-phone-hidden', 'true');
    await expect.poll(stickyTopPx).toBe(56);
    await expect.poll(async () => {
      const box = await header.boundingBox();
      return box ? Math.round(box.y) : 999;
    }).toBe(0);
    await expect.poll(async () => {
      const box = await pillarBar.boundingBox();
      return box ? Math.round(box.y) : 999;
    }).toBe(56);
    const noticeAfterReveal = (await notice.boundingBox())!;
    expect(noticeAfterReveal.y + noticeAfterReveal.height).toBeLessThanOrEqual(0);

    // Opening a header menu locks the header open so scrolling does not hide it.
    const menu = await openUserMenu(page);
    await expect(menu).toBeVisible();
    await page.evaluate(() => window.scrollBy(0, 120));
    await expect(header).not.toHaveAttribute('data-phone-hidden', 'true');
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
    await expect(header.getByRole('button', { name: 'User menu', exact: true })).toHaveAttribute('aria-expanded', 'false');

    // Reduced motion disables slide transitions while preserving instant hide/reveal and usable pinned PillarBar.
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect(header).toHaveCSS('transition-duration', '0s');
    await expect(pillarBar).toHaveCSS('transition-duration', '0s');
    await page.evaluate(() => {
      (document.activeElement as HTMLElement | null)?.blur();
      window.scrollBy(0, 160);
    });
    await expect(header).toHaveAttribute('data-phone-hidden', 'true');
    await expect.poll(async () => Math.round((await pillarBar.boundingBox())!.y)).toBe(0);

    // The pinned PillarBar stays clickable while the header is hidden.
    await pillarBar.getByRole('button', { name: 'Mailboxes' }).click();
    await expect(page.getByTestId('pillar-sidebar')).toBeVisible();
  } finally {
    await phoneContext.close();
  }
});

test('User menu switches Light, Dark, and System appearance with keyboard nav, pre-load fallback, reload persistence, and cross-tab sync', async ({ page, context, origin }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);
  const seedResp = await context.request.patch(origin + '/api/v1/me/preferences', {
    headers: { Origin: origin },
    data: { theme: 'nordic', mode: 'system', surface: 'flat' },
  });
  expect(seedResp.ok()).toBe(true);

  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto('/calendar');
  const html = page.locator('html');
  await expect(html).toHaveAttribute('data-theme', 'nordic');
  await expect(html).toHaveAttribute('data-surface', 'flat');
  await expect(html).toHaveAttribute('data-mode', 'light');
  // The lookout tower beacon and boxed tab favicon reflect the active palette and light/dark mode.
  const beaconColor = () => page.getByTestId('workspace-header').locator('[data-part="beacon"]').evaluate((el) => getComputedStyle(el).fill);
  const faviconHref = () => page.locator('link[rel="icon"]').evaluate((el) => (el as HTMLLinkElement).href);
  const lightNordicBeacon = await beaconColor();
  await expect.poll(faviconHref).toContain('data:image/svg+xml,');
  expect(decodeURIComponent(await faviconHref())).toContain(lightNordicBeacon);

  const waitPrefPatch = () =>
    page.waitForResponse((response) =>
      response.url().endsWith('/api/v1/me/preferences')
      && response.request().method() === 'PATCH'
      && response.ok(),
    );

  // Switcher renders Light, Dark, System with Sun, Moon, Monitor icons and stays open on selection.
  const menu = await openUserMenu(page);
  const group = menu.getByRole('group', { name: 'Appearance' });
  await expect(group).toBeVisible();
  const lightOption = group.getByRole('menuitemradio', { name: 'Light', exact: true });
  const darkOption = group.getByRole('menuitemradio', { name: 'Dark', exact: true });
  const systemOption = group.getByRole('menuitemradio', { name: 'System', exact: true });
  await expect(group.getByRole('menuitemradio')).toHaveText(['Light', 'Dark', 'System']);
  await expect(lightOption.locator('svg')).toHaveClass(/lucide-sun\b/);
  await expect(darkOption.locator('svg')).toHaveClass(/lucide-moon\b/);
  await expect(systemOption.locator('svg')).toHaveClass(/lucide-monitor\b/);
  await expect(systemOption).toHaveAttribute('aria-checked', 'true');

  const patchDark = waitPrefPatch();
  await darkOption.click();
  await expect(menu).toBeVisible();
  await expect(darkOption).toHaveAttribute('aria-checked', 'true');
  await expect(html).toHaveAttribute('data-mode', 'dark');
  await expect(html).toHaveAttribute('data-theme', 'nordic');
  await expect(html).toHaveAttribute('data-surface', 'flat');
  await patchDark;
  const darkNordicBeacon = await beaconColor();
  expect(darkNordicBeacon).not.toBe(lightNordicBeacon);
  await expect.poll(async () => decodeURIComponent(await faviconHref())).toContain(darkNordicBeacon);

  // Keyboard navigation steps through the radio items and activates with Enter, then Escape closes.
  await darkOption.focus();
  await page.keyboard.press('ArrowUp');
  await expect(lightOption).toBeFocused();
  const patchLight = waitPrefPatch();
  await page.keyboard.press('Enter');
  await expect(menu).toBeVisible();
  await expect(lightOption).toHaveAttribute('aria-checked', 'true');
  await expect(html).toHaveAttribute('data-mode', 'light');
  await patchLight;

  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await expect(systemOption).toBeFocused();
  const patchSystem = waitPrefPatch();
  await page.keyboard.press('Space');
  await expect(systemOption).toHaveAttribute('aria-checked', 'true');
  await patchSystem;
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(html).toHaveAttribute('data-mode', 'dark');
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(html).toHaveAttribute('data-mode', 'light');

  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'User menu', exact: true })).toBeFocused();

  // Cross-tab sync: switching mode in tab 1 updates tab 2 and survives reload.
  const tab2 = await context.newPage();
  try {
    await tab2.setViewportSize({ width: 1440, height: 900 });
    await tab2.emulateMedia({ colorScheme: 'light' });
    await tab2.goto('/contacts');
    await expect(tab2.getByRole('button', { name: 'User menu', exact: true })).toBeVisible();
    await expect(tab2.locator('html')).toHaveAttribute('data-mode', 'light');

    const menu1 = await openUserMenu(page);
    const patchTabDark = waitPrefPatch();
    await menu1.getByRole('menuitemradio', { name: 'Dark', exact: true }).click();
    await patchTabDark;

    await expect(tab2.locator('html')).toHaveAttribute('data-mode', 'dark');
    const menu2 = await openUserMenu(tab2);
    await expect(menu2.getByRole('menuitemradio', { name: 'Dark', exact: true })).toHaveAttribute('aria-checked', 'true');
  } finally {
    await tab2.close();
  }

  await page.reload();
  await expect(html).toHaveAttribute('data-mode', 'dark');
  await expect(html).toHaveAttribute('data-theme', 'nordic');
  await expect(html).toHaveAttribute('data-surface', 'flat');

  // Pre-load fallback: User menu works cleanly even before GET /api/v1/me/preferences finishes.
  let releaseGet!: () => void;
  const getBlocked = new Promise<void>((resolve) => { releaseGet = resolve; });
  let sawBlockedGet!: () => void;
  const waitedForGet = new Promise<void>((resolve) => { sawBlockedGet = resolve; });
  let blockedOnce = false;
  await page.route('**/api/v1/me/preferences', async (route) => {
    if (route.request().method() === 'GET' && !blockedOnce) {
      blockedOnce = true;
      sawBlockedGet();
      await getBlocked;
    }
    await route.continue().catch(() => undefined);
  });

  try {
    await page.goto('/calendar');
    await waitedForGet;

    const preLoadMenu = await openUserMenu(page);
    await expect(preLoadMenu.getByRole('menuitemradio', { name: 'Dark', exact: true })).toHaveAttribute('aria-checked', 'true');
    const patchPreLoad = waitPrefPatch();
    await preLoadMenu.getByRole('menuitemradio', { name: 'Light', exact: true }).click();
    await expect(html).toHaveAttribute('data-mode', 'light');
    await expect(preLoadMenu.getByRole('menuitemradio', { name: 'Light', exact: true })).toHaveAttribute('aria-checked', 'true');
    await patchPreLoad;
  } finally {
    releaseGet();
    await page.unroute('**/api/v1/me/preferences');
  }

  await page.reload();
  await expect(html).toHaveAttribute('data-mode', 'light');
  await expect(html).toHaveAttribute('data-theme', 'nordic');
  await expect(html).toHaveAttribute('data-surface', 'flat');
});

test('every Pillar has the same rail pin, and the sidebar toggle names itself on hover and on focus', async ({ page, context, origin }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);
  await page.goto('/mail');
  const rail = page.getByTestId('navigation-rail');
  const pin = page.getByTestId('rail-toggle');
  const tooltip = page.locator('.ui-tooltip');
  // One tooltip can still be fading out as the next one opens, so find each by what it says.
  const tip = (text: string) => tooltip.filter({ hasText: text });

  // Icons only everywhere, with one pin: same name, same 18px icon.
  for (const pillar of ['mail', 'drive', 'notes', 'calendar', 'contacts']) {
    await page.getByTestId('nav-' + pillar).click();
    await expect(page, pillar).toHaveURL(new RegExp('/' + pillar));
    await expect(rail, pillar).toHaveAttribute('data-expanded', 'false');
    await expect(pin, pillar).toHaveAccessibleName('Pin navigation rail open (show labels)');
    await expect(pin, pillar).toHaveAttribute('aria-expanded', 'false');
    await expect(pin.locator('svg'), pillar).toHaveClass(/lucide-pin\b/);
    await expect(pin.locator('svg'), pillar).toHaveAttribute('width', '18');
  }

  // Pinned open in Contacts, it is open in every Pillar, and unpins from any of them.
  await pin.hover();
  await expect(tip('Pin navigation rail open (show labels)')).toBeVisible();
  await pin.click();
  await expect(rail).toHaveAttribute('data-expanded', 'true');
  await expect(pin).toHaveAccessibleName('Unpin navigation rail (icons only)');
  await expect(pin.locator('svg')).toHaveClass(/lucide-pin-off\b/);
  await expect(rail.getByText('Calendar', { exact: true })).toBeVisible();
  for (const pillar of ['calendar', 'mail']) {
    await page.getByTestId('nav-' + pillar).click();
    await expect(page, pillar).toHaveURL(new RegExp('/' + pillar));
    await expect(rail, pillar).toHaveAttribute('data-expanded', 'true');
    await expect(pin, pillar).toHaveAccessibleName('Unpin navigation rail (icons only)');
  }
  await page.getByTestId('nav-calendar').click();
  await pin.click();
  await expect(rail).toHaveAttribute('data-expanded', 'false');
  await page.getByTestId('nav-contacts').click();
  await expect(page.getByRole('heading', { level: 1, name: 'Contacts' })).toBeVisible();
  await expect(rail).toHaveAttribute('data-expanded', 'false');

  // The sidebar toggle says what it does, with its shortcut: on hover...
  const sidebarKeys = process.platform === 'darwin' ? ['⌃', '['] : ['Ctrl', '['];
  const sidebarToggle = page.getByTestId('sidebar-toggle');
  await sidebarToggle.hover();
  await expect(tip('Hide sidebar')).toBeVisible();
  await expect(tip('Hide sidebar').locator('kbd')).toHaveText(sidebarKeys);
  await sidebarToggle.click();
  await expect(page.getByTestId('pillar-sidebar')).toBeHidden();
  await page.mouse.move(720, 600);
  await expect(tooltip).toHaveCount(0);
  // ...and when the keyboard lands on it.
  await page.getByTestId('nav-calendar').click();
  await expect(page.getByRole('button', { name: 'Today', exact: true })).toBeVisible();
  await page.keyboard.press('Tab');
  await sidebarToggle.focus();
  await expect(sidebarToggle).toBeFocused();
  await expect(tip('Show sidebar')).toBeVisible();
  await expect(tip('Show sidebar').locator('kbd')).toHaveText(sidebarKeys);
});

test('Notification Bell surfaces pending_approval Outbox items and deep-links to /mail?view=outbox', async ({ page, context, origin }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);

  const mockAccount = {
    id: 'acc_header_bell_e2e',
    name: 'Work',
    email: 'maya@example.test',
    color: '#2563eb',
    provider: 'custom',
    auth_kind: 'password',
    imap_host: '127.0.0.1',
    imap_port: 993,
    imap_security: 'tls',
    imap_username: 'maya@example.test',
    has_smtp: true,
    state: 'ready',
    include_in_all_inboxes: true,
    created_at: '2026-12-13T00:00:00Z',
    updated_at: '2026-12-13T00:00:00Z',
  };

  await page.route(origin + '/api/v1/mail/accounts*', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    await route.fulfill({ status: 200, json: { items: [mockAccount], next_cursor: null } });
  });
  await page.route(origin + '/api/v1/mail/folders*', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    await route.fulfill({ status: 200, json: { items: [] } });
  });
  await page.route(origin + '/api/v1/mail/outbox', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    await route.fulfill({
      status: 200,
      json: {
        items: [
          {
            id: 'obx_bell_1',
            account_id: mockAccount.id,
            draft_id: '',
            message_id: 'msg-bell-1@example.test',
            subject: 'Q4 Partner Proposal',
            from: { name: 'Maya Lin', address: 'maya@example.test' },
            to: [{ name: 'Jordan Lee', address: 'jordan@partner.test' }],
            recipients: ['jordan@partner.test'],
            body_text: 'Hi Jordan, sharing the proposal.',
            first_time_recipients: ['jordan@partner.test'],
            has_first_time_recipients: true,
            mcp_source_kind: 'connection',
            mcp_source_label: 'Claude Desktop',
            mcp_source_revoked: true,
            status: 'pending_approval',
            attempts: 0,
            sent_copy: 'pending',
            calendar_event_state: 'none',
            deliver_at: '2026-12-14T00:00:00Z',
            created_at: '2026-12-13T23:50:00Z',
            updated_at: '2026-12-13T23:50:00Z',
            etag: '"obx_bell_1-1"',
          },
        ],
      },
    });
  });

  try {
    await page.goto('/calendar');
    const bell = page.getByTestId('notification-bell');
    const indicator = page.getByTestId('notification-bell-indicator');
    await expect(indicator).toBeVisible();
    await expect(indicator).toHaveAttribute('data-tone', 'warn');

    await bell.click();
    const popover = page.getByTestId('notifications-popover');
    await expect(popover).toBeVisible();
    const mailGroup = popover.getByTestId('notifications-group-mail');
    await expect(mailGroup).toBeVisible();
    await expect(mailGroup.getByRole('heading', { name: 'Mail', exact: true })).toBeVisible();
    const approvalItem = mailGroup.getByTestId('notification-mail-approval-obx_bell_1');
    await expect(approvalItem).toContainText('Q4 Partner Proposal');
    await expect(approvalItem).toContainText('Queued by Claude Desktop (revoked)');
    await expect(approvalItem).toContainText('First-time recipient');

    await approvalItem.getByRole('link').click();
    await expect(page).toHaveURL(origin + '/mail?view=outbox');
    await expect(popover).toHaveCount(0);
    await expect(page.getByTestId('mail-outbox')).toBeVisible();
  } finally {
    await page.unroute(origin + '/api/v1/mail/accounts*');
    await page.unroute(origin + '/api/v1/mail/folders*');
    await page.unroute(origin + '/api/v1/mail/outbox');
  }
});
