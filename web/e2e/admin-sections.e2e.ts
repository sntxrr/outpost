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
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test('the section list comes first and each section is one tap away', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/setup', admin);
    await page.goto('/admin');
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
});
