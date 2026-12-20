import type { Page } from '@playwright/test';
import { admin, connectLocalBridgeMailAccount, expect, openUserMenu, post, setPreferences, test } from './instance';

test.use({ preSeedAdmin: true });

type RecordedNotification = EventTarget & {
  title: string;
  body: string;
  tag: string;
  onclick: ((event: Event) => void) | null;
  closed: boolean;
};

declare global {
  interface Window {
    mailNotificationTest: {
      permissionRequests: number;
      notifications: RecordedNotification[];
    };
  }
}

async function fakeDesktopNotifications(page: Page, answer: 'granted' | 'denied') {
  await page.addInitScript((result) => {
    window.mailNotificationTest = { permissionRequests: 0, notifications: [] };
    class TestNotification extends EventTarget {
      static permission = sessionStorage.getItem('outpost.test.mail.notifications.permission') ?? 'default';
      static requestPermission() {
        window.mailNotificationTest.permissionRequests++;
        this.permission = result;
        sessionStorage.setItem('outpost.test.mail.notifications.permission', result);
        return Promise.resolve(result);
      }

      title: string;
      body: string;
      tag: string;
      onclick: ((event: Event) => void) | null = null;
      closed = false;

      constructor(title: string, options?: NotificationOptions) {
        super();
        this.title = title;
        this.body = options?.body ?? '';
        this.tag = options?.tag ?? '';
        window.mailNotificationTest.notifications.push(this);
      }

      close() {
        this.closed = true;
        this.dispatchEvent(new Event('close'));
      }
    }
    Object.defineProperty(window, 'Notification', {
      value: TestNotification,
      configurable: true,
    });
  }, answer);
}

test('updates rail badge, folder counts, badge mode and tab title live across pages while honoring All Inboxes', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await fakeDesktopNotifications(page, 'granted');

  const work = { username: 'work@example.test', password: 'work-live-pw' };
  await fakeMail.addAccount(work.username, work.password);

  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal', color: '#3b82f6' });
  const workAccount = await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Work',
    email: work.username,
    username: work.username,
    password: work.password,
    color: '#f97316',
  });

  // Open Mail first so initial sync completes and both accounts enter IDLE.
  await page.goto('/mail');
  const accountNav = page.getByTestId('mail-sidebar').getByRole('navigation', { name: 'Mail Accounts' });
  await expect(accountNav.getByText('Personal', { exact: true })).toBeVisible();
  await expect(accountNav.getByText('Work', { exact: true })).toBeVisible();
  await expect(page.getByTestId('mail-rail-dot')).toHaveCount(0);
  await expect(page.getByTestId('mail-rail-count')).toHaveCount(0);

  // Leave Mail for Drive: new mail to Personal updates the Email rail badge live (calm dot by default).
  await page.getByTestId('nav-drive').click();
  await expect(page).toHaveURL(/\/drive/);

  await fakeMail.deliverMessage({
    from: 'Samira Chen <samira@studio.example>',
    subject: 'Live arrival while on Drive',
    body: 'Arrived while browsing Drive.',
  });
  await expect(page.getByTestId('mail-rail-dot')).toBeVisible();
  await expect(page.getByTestId('mail-rail-count')).toHaveCount(0);

  // Exclude Work from All Inboxes in Settings -> Mail.
  await page.goto(`/settings/mail/${workAccount.id}`);
  const workSwitch = page.getByTestId(`mail-account-${workAccount.id}`).getByRole('switch', { name: 'Include in All Inboxes' });
  await expect(workSwitch).toBeChecked();
  const savedExclusion = page.waitForResponse((r) => r.url().endsWith(`/mail/accounts/${workAccount.id}`) && r.request().method() === 'PATCH');
  await workSwitch.uncheck();
  expect((await savedExclusion).ok()).toBe(true);

  // Deliver unread mail to Work: Work's Inbox folder stays numeric ("Inbox 1"),
  // while the Email rail badge reflects All Inboxes only.
  await page.getByTestId('nav-mail').click();
  await fakeMail.deliverMessage({
    username: work.username,
    from: 'Ops <ops@work.example>',
    subject: 'Work alert',
    body: 'Excluded from All Inboxes badge.',
  });
  const workSection = accountNav.locator('.mail-account-group', { hasText: 'Work' });
  await workSection.locator('> .mail-account-toggle').click();
  await expect(workSection.getByRole('button', { name: 'Inbox 1' })).toBeVisible();
  await expect(page.getByTestId('mail-rail-dot')).toBeVisible();

  // Settings -> Notifications: verify Workspace-wide Badges defaults (Dot), independent tab title count, and Count/Dot/Off modes.
  await page.goto('/settings/notifications');
  const badgesSection = page.getByRole('region', { name: 'Badges', exact: true });
  const emailSection = page.getByRole('region', { name: 'Mail', exact: true });
  await expect(badgesSection.getByRole('radio', { name: 'Dot' })).toBeChecked();
  await expect(emailSection.getByRole('radio')).toHaveCount(0);
  const tabTitleSwitch = emailSection.getByRole('switch', { name: 'Unread count in the tab title' });
  await expect(tabTitleSwitch).not.toBeChecked();
  await expect(emailSection.getByRole('switch', { name: 'New mail notifications' })).not.toBeChecked();

  await tabTitleSwitch.check();
  await expect(page).toHaveTitle(/^\(1\) /);
  // "Saved" shows beside the setting that saved, and nowhere else.
  await expect(emailSection.locator('.switch-row').filter({ has: page.getByRole('switch', { name: 'Unread count in the tab title' }) }).getByRole('status')).toHaveText('Saved');
  await expect(emailSection.getByText('Saved', { exact: true })).toHaveCount(1);

  // Switch badge style to Count: rail immediately shows 1 (All Inboxes only, excluding Work's unread).
  await badgesSection.getByRole('radio', { name: 'Count' }).check();
  await expect(page.getByTestId('mail-rail-count')).toHaveText('1');
  await expect(page.getByTestId('mail-rail-dot')).toHaveCount(0);

  // Deliver another message to Personal while on Settings -> Notifications:
  // both the rail badge and the browser tab title update live to 2.
  await fakeMail.deliverMessage({
    from: 'Login <codes@example.test>',
    subject: 'Second live message',
    body: 'Updates badge and title to 2.',
  });
  await expect(page.getByTestId('mail-rail-count')).toHaveText('2');
  await expect(page).toHaveTitle(/^\(2\) /);

  // Switch badge style to Dot, then Off, and turn off the tab title count.
  await badgesSection.getByRole('radio', { name: 'Dot' }).check();
  await expect(page.getByTestId('mail-rail-dot')).toBeVisible();
  await expect(page.getByTestId('mail-rail-count')).toHaveCount(0);

  await badgesSection.getByRole('radio', { name: 'Off' }).check();
  await expect(page.getByTestId('mail-rail-dot')).toHaveCount(0);
  await expect(page.getByTestId('mail-rail-count')).toHaveCount(0);

  await tabTitleSwitch.uncheck();
  await expect(page).toHaveTitle(/^User Settings \| Outpost$/);
  expect(await page.evaluate(() => window.mailNotificationTest)).toEqual({ permissionRequests: 0, notifications: [] });
});

test('keeps new-mail desktop notifications off by default with no prompt and opens the conversation on click', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, { badge_mode: 'count' });
  await fakeDesktopNotifications(page, 'granted');

  // Seed the first message of a conversation before connecting.
  await fakeMail.deliverMessage({
    from: 'Samira Chen <samira@studio.example>',
    subject: 'Launch review',
    body: 'Initial launch checklist for Friday.',
    headers: { 'Message-ID': '<launch-thread-1@studio.example>' },
    date: '2026-11-30T09:00:00Z',
  });
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  // Visiting Mail, Drive and Settings -> Notifications must never prompt for permission.
  await page.goto('/mail');
  await expect(page.getByTestId('mail-rail-count')).toHaveText('1');
  await page.getByTestId('nav-drive').click();
  await page.goto('/settings/notifications');
  const emailSection = page.getByRole('region', { name: 'Mail', exact: true });
  await expect(emailSection.getByRole('switch', { name: 'New mail notifications' })).not.toBeChecked();

  // Delivering mail while notifications are off updates the badge but fires no desktop notification.
  await fakeMail.deliverMessage({
    from: 'Quiet <quiet@example.test>',
    subject: 'Silent delivery',
    body: 'Should not trigger a desktop notification while off.',
    date: '2026-11-30T10:00:00Z',
  });
  await expect(page.getByTestId('mail-rail-count')).toHaveText('2');
  expect(await page.evaluate(() => ({
    prompts: window.mailNotificationTest.permissionRequests,
    count: window.mailNotificationTest.notifications.length,
  }))).toEqual({ prompts: 0, count: 0 });

  // Opt in from Settings -> Notifications and wait for both the preference save
  // and the initial newest-messages baseline before delivering new mail.
  const notifSwitch = emailSection.getByRole('switch', { name: 'New mail notifications' });
  const notifRow = emailSection.locator('.switch-row').filter({ has: page.getByRole('switch', { name: 'New mail notifications' }) });
  const baselineLoaded = page.waitForResponse(
    (r) =>
      r.request().method() === 'GET' &&
      r.url().includes('/api/v1/mail/messages') &&
      r.url().includes('sort=newest') &&
      r.ok(),
  );
  await notifSwitch.click();
  await expect(notifSwitch).toBeChecked();
  await expect(notifRow.getByRole('status')).toHaveText('Saved');
  await baselineLoaded;
  expect(await page.evaluate(() => window.mailNotificationTest.permissionRequests)).toBe(1);

  // Move to Drive, then deliver a reply in the existing Launch review conversation.
  await page.getByTestId('nav-drive').click();
  await expect(page).toHaveURL(/\/drive/);

  await fakeMail.deliverMessage({
    from: 'Samira Chen <samira@studio.example>',
    subject: 'Re: Launch review',
    body: 'Ready to ship this afternoon.',
    headers: {
      'Message-ID': '<launch-thread-2@studio.example>',
      'In-Reply-To': '<launch-thread-1@studio.example>',
      References: '<launch-thread-1@studio.example>',
    },
    date: '2026-11-30T11:00:00Z',
  });

  await expect(page.getByTestId('mail-rail-count')).toHaveText('3');
  await expect.poll(() =>
    page.evaluate(() => window.mailNotificationTest.notifications.map(({ title, body }) => ({ title, body }))),
  ).toEqual([{ title: 'Samira Chen', body: 'Re: Launch review' }]);

  // Clicking the desktop notification opens the conversation in Mail.
  await page.evaluate(() => {
    const n = window.mailNotificationTest.notifications[0]!;
    n.onclick?.(new Event('click', { cancelable: true }));
  });
  await expect(page).toHaveURL(/\/mail/);
  const reader = page.getByTestId('mail-reading-pane');
  await expect(reader.getByRole('heading', { name: 'Launch review' })).toBeVisible();
  await expect(reader).toContainText('Ready to ship this afternoon.');
  await expect(reader).toContainText('Initial launch checklist for Friday.');
  // Reading the opened conversation marks both of its unread messages read after the default short pause.
  await expect(page.getByTestId('mail-rail-count')).toHaveText('1');

  // Turn off notifications: later arrivals update the badge without showing another notification.
  // Navigate inside the app so the recorded notifications survive.
  await (await openUserMenu(page)).getByRole('menuitem', { name: 'User Settings' }).click();
  await page.getByRole('link', { name: 'Notifications', exact: true }).click();
  await expect(page).toHaveURL(/\/settings\/notifications/);
  await notifSwitch.click();
  await expect(notifSwitch).not.toBeChecked();
  await expect(notifRow.getByRole('status')).toHaveText('Saved');

  await fakeMail.deliverMessage({
    from: 'After Off <after@example.test>',
    subject: 'Quiet again',
    body: 'No desktop notification after turning off.',
    date: '2026-11-30T12:00:00Z',
  });
  await expect(page.getByTestId('mail-rail-count')).toHaveText('2');
  expect(await page.evaluate(() => window.mailNotificationTest.notifications.length)).toBe(1);
});
