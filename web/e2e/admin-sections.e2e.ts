import type { Page } from '@playwright/test';
import { admin, expect, post, test } from './instance';

test.use({ preSeedAdmin: true });

const sections = (page: Page) => page.getByRole('navigation', { name: 'Admin sections' });

const sectionLabels = [
  'Users & invites',
  'Overview', 'Background jobs', 'Logs', 'Backups', 'Audit log',
  'General', 'Sign-in & security', 'Connected accounts', 'Storage', 'Email delivery', 'AI',
];

test.describe('Admin at desktop size', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('groups sections in a list, gives each a URL and keeps old URLs working', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/setup', admin);
    await page.goto('/admin');
    const nav = sections(page);
    for (const group of ['People', 'Server', 'Settings']) {
      await expect(nav.getByRole('heading', { name: group, exact: true })).toBeVisible();
    }
    await expect(nav.getByRole('link')).toHaveText(sectionLabels);
    // The list route shows Users & invites beside the list on desktop.
    await expect(page.getByTestId('admin-users')).toBeVisible();

    await nav.getByRole('link', { name: 'Audit log' }).click();
    await expect(page).toHaveURL(origin + '/admin/audit');
    await expect(page.getByRole('heading', { level: 1, name: 'Audit log' })).toBeVisible();
    await expect(nav.getByRole('link', { name: 'Audit log' })).toHaveAttribute('aria-current', 'page');

    // Old addresses still open the right page.
    for (const [from, to, testID] of [
      ['/admin/invites', '/admin/users', 'admin-users'],
      ['/admin/oidc', '/admin/sign-in', 'admin-oidc'],
      ['/admin/smtp', '/admin/email', 'admin-smtp'],
      ['/admin/system', '/admin/system', 'admin-system-overview'],
      ['/admin/jobs', '/admin/jobs', 'admin-jobs-list'],
      ['/admin/logs', '/admin/logs', 'admin-logs'],
      ['/admin/backups', '/admin/backups', 'admin-backups'],
      ['/admin/general', '/admin/general', 'admin-general'],
      ['/admin/storage', '/admin/storage', 'admin-storage'],
      ['/admin/connected-accounts', '/admin/connected-accounts', 'admin-connected-accounts'],
      ['/admin/ai', '/admin/ai', 'admin-ai'],
    ] as const) {
      await page.goto(from);
      await expect(page).toHaveURL(origin + to);
      await expect(page.getByTestId(testID)).toBeVisible();
    }

    // Settings pages sit in a narrow column; tables use the full width.
    const contentWidth = () => page.locator('.admin-content').evaluate((element) => element.getBoundingClientRect().width);
    expect(await contentWidth()).toBeLessThanOrEqual(720);
    await nav.getByRole('link', { name: 'Audit log' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Audit log' })).toBeVisible();
    expect(await contentWidth()).toBeGreaterThan(900);
  });
});

test.describe('Admin at phone size', () => {
  test.use({ viewport: { width: 390, height: 800 }, hasTouch: true });

  test('the section list comes first and each section is one tap away', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/setup', admin);
    await page.goto('/admin');
    await expect(page.locator('html')).toHaveAttribute('data-surface', 'phone');
    const nav = sections(page);
    await expect(nav.getByRole('link', { name: 'Users & invites' })).toBeInViewport();
    await expect(page.getByTestId('admin-users')).toBeHidden();

    for (const label of sectionLabels) {
      await nav.getByRole('link', { name: label, exact: true }).tap();
      await expect(page.getByRole('heading', { level: 1, name: label, exact: true })).toBeVisible();
      await expect(nav).toBeHidden();
      const width = await page.evaluate(() => document.documentElement.scrollWidth);
      expect(width, label).toBeLessThanOrEqual(390);
      const back = page.getByTestId('section-back');
      await expect(back).toHaveText('Admin');
      await back.tap();
      await expect(page).toHaveURL(origin + '/admin');
    }
  });

  test('renders flat full-width sections with zero nested cards or overflow across Admin including Overview', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/setup', admin);

    const assertFlatNoCard = async (selector: string, label: string) => {
      await expect(page.locator(selector).first(), `${label} (${selector}) should be visible`).toBeVisible();
      const results = await page.locator(selector).evaluateAll((els) =>
        els.map((el) => {
          const style = getComputedStyle(el);
          return {
            boxShadow: style.boxShadow,
            borderRadius: style.borderRadius,
            borderLeftWidth: style.borderLeftWidth,
            borderRightWidth: style.borderRightWidth,
          };
        }),
      );
      expect(results.length, `${label} (${selector}) should be present`).toBeGreaterThan(0);
      for (const item of results) {
        expect(item.boxShadow, `${label} ${selector} shadow`).toBe('none');
        expect(item.borderRadius, `${label} ${selector} radius`).toBe('0px');
        expect(item.borderLeftWidth, `${label} ${selector} left border`).toBe('0px');
        expect(item.borderRightWidth, `${label} ${selector} right border`).toBe('0px');
      }
    };

    // Admin -> Overview: zero nested cards across panels, health tiles, charts, and users link.
    await page.goto('/admin/system');
    await expect(page.locator('html')).toHaveAttribute('data-surface', 'phone');
    await expect(page.getByTestId('system-runtime-card')).toBeVisible();
    await expect(page.getByTestId('system-user-storage-link')).toBeVisible();

    await assertFlatNoCard('.admin-system-panel', 'Overview panels');
    await assertFlatNoCard('.admin-system-card', 'Overview health sections');
    await assertFlatNoCard('.admin-system-chart-card', 'Overview charts');
    await assertFlatNoCard('.admin-system-users-link', 'Overview users link');

    const metricHeights = await page.locator('.admin-system-metrics > div').evaluateAll((els) =>
      els.map((el) => el.getBoundingClientRect().height),
    );
    expect(metricHeights.length).toBeGreaterThan(0);
    for (const h of metricHeights) {
      expect(h, 'Overview metric row touch height').toBeGreaterThanOrEqual(43.5);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

    // Check remaining Admin screens for flat wrappers/cards and zero horizontal overflow.
    const checks: Array<{ path: string; readyTestID: string; flatSelectors: string[] }> = [
      { path: '/admin/users', readyTestID: 'admin-users', flatSelectors: ['.admin-users-table-wrap'] },
      { path: '/admin/jobs', readyTestID: 'admin-jobs-list', flatSelectors: ['.admin-jobs-panel', '.admin-jobs-queue-card', '.admin-jobs-table-wrap'] },
      { path: '/admin/logs', readyTestID: 'admin-logs', flatSelectors: ['.admin-logs-panel', '.admin-logs-viewport'] },
      { path: '/admin/backups', readyTestID: 'admin-backups', flatSelectors: ['.admin-backups-panel', '.admin-backups-table-wrap'] },
      { path: '/admin/audit', readyTestID: 'admin-audit', flatSelectors: ['.admin-audit-panel'] },
      { path: '/admin/general', readyTestID: 'admin-general', flatSelectors: ['.admin-setting-rows'] },
      { path: '/admin/sign-in', readyTestID: 'admin-oidc', flatSelectors: ['.admin-setup-intro'] },
      { path: '/admin/connected-accounts', readyTestID: 'admin-connected-accounts', flatSelectors: ['.admin-connected-provider'] },
      { path: '/admin/storage', readyTestID: 'admin-storage', flatSelectors: ['.admin-setting-rows'] },
      { path: '/admin/email', readyTestID: 'admin-smtp', flatSelectors: ['.admin-setup-intro'] },
      { path: '/admin/ai', readyTestID: 'admin-ai', flatSelectors: ['.admin-ai-card', '.admin-ai-status', '.admin-ai-mode-option'] },
    ];

    for (const { path, readyTestID, flatSelectors } of checks) {
      await page.goto(path);
      await expect(page.getByTestId(readyTestID)).toBeVisible();
      for (const selector of flatSelectors) {
        await assertFlatNoCard(selector, path);
      }
      const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
      expect(scrollWidth, `${path} horizontal overflow`).toBeLessThanOrEqual(390);
    }
  });

  test('opens Admin dialogs as phone bottom sheets, protects dirty input, and closes cleanly on Back', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/setup', admin);
    await page.goto('/admin/general');
    await expect(page.locator('html')).toHaveAttribute('data-surface', 'phone');
    await expect(page.getByTestId('admin-general')).toBeVisible();

    // Open Server name edit dialog -> renders as a bottom-anchored full-width sheet with handle.
    await page.getByRole('button', { name: 'Edit name' }).tap();
    const nameDialog = page.getByTestId('instance-name-dialog');
    await expect(nameDialog).toBeVisible();
    await expect(nameDialog).toHaveAttribute('data-phone-form', 'sheet');
    await expect(page.getByTestId('instance-name-dialog-handle')).toBeVisible();

    const box = await nameDialog.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.width).toBeGreaterThanOrEqual(389);
    expect(Math.abs(box!.y + box!.height - 800)).toBeLessThanOrEqual(2);

    // Back closes the bottom sheet without leaving /admin/general.
    await page.goBack();
    await expect(nameDialog).toHaveCount(0);
    await expect(page).toHaveURL(origin + '/admin/general');

    // Reopen, type into the field (dirty guard), verify tapping the dimmed backdrop does not dismiss it.
    await page.getByRole('button', { name: 'Edit name' }).tap();
    await expect(nameDialog).toBeVisible();
    const input = nameDialog.getByRole('textbox');
    await input.fill('Renamed Outpost');
    await page.mouse.click(195, 24);
    await expect(nameDialog).toBeVisible();

    // Explicit Cancel still closes the dirty sheet.
    await nameDialog.getByRole('button', { name: 'Cancel' }).tap();
    await expect(nameDialog).toHaveCount(0);
    await expect(page).toHaveURL(origin + '/admin/general');

    // On Users & invites, Add user opens as a phone bottom sheet and closes on Back,
    // and tapping a user row opens full-screen UserSheet whose Back returns to /admin/users in one press.
    await page.goto('/admin/users');
    await expect(page.getByTestId('admin-users')).toBeVisible();
    await page.getByRole('button', { name: 'Add user' }).tap();
    const addUserDialog = page.getByTestId('add-user-dialog');
    await expect(addUserDialog).toBeVisible();
    await expect(addUserDialog).toHaveAttribute('data-phone-form', 'sheet');
    await expect(page.getByTestId('add-user-dialog-handle')).toBeVisible();
    await page.goBack();
    await expect(addUserDialog).toHaveCount(0);
    await expect(page).toHaveURL(origin + '/admin/users');

    await page.getByTestId('admin-user-row').first().getByRole('link').tap();
    await expect(page.getByTestId('admin-user-sheet')).toBeVisible();
    await expect(page).toHaveURL(/\/admin\/users\/usr_/);
    await page.goBack();
    await expect(page.getByTestId('admin-user-sheet')).toHaveCount(0);
    await expect(page).toHaveURL(origin + '/admin/users');
  });
});

test.describe('Admin on sideways touch phone', () => {
  test.use({ viewport: { width: 844, height: 390 }, hasTouch: true });

  test('applies phone flat layout with zero horizontal overflow on Overview and General', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/setup', admin);
    await page.goto('/admin/system');
    await expect(page.locator('html')).toHaveAttribute('data-surface', 'phone');
    await expect(page.getByTestId('system-runtime-card')).toBeVisible();

    const cardStyles = await page.locator('.admin-system-card').evaluateAll((els) =>
      els.map((el) => {
        const s = getComputedStyle(el);
        return { boxShadow: s.boxShadow, borderRadius: s.borderRadius, borderLeftWidth: s.borderLeftWidth };
      }),
    );
    expect(cardStyles.length).toBeGreaterThan(0);
    for (const style of cardStyles) {
      expect(style.boxShadow).toBe('none');
      expect(style.borderRadius).toBe('0px');
      expect(style.borderLeftWidth).toBe('0px');
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(844);

    await page.goto('/admin/general');
    await expect(page.getByTestId('admin-general')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(844);
  });
});
