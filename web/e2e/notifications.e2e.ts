import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { BrowserContext, Page } from '@playwright/test';
import { admin, connectLocalBridgeMailAccount, expect, newTestContext, post, setPreferences, test, type PushRelayServer } from './instance';
import type { components } from '../src/api/schema';

function readPushNotificationRef(
  dataDir: string,
  resourceID: string,
): { reference: string; collapse_id: string } | null {
  const database = new DatabaseSync(join(dataDir, 'outpost.db'), { readOnly: true });
  try {
    const row = database
      .prepare(
        'SELECT reference, collapse_id FROM push_notification_refs WHERE resource_id = ? ORDER BY created_at DESC LIMIT 1',
      )
      .get(resourceID) as { reference: string; collapse_id: string } | undefined;
    return row ?? null;
  } finally {
    database.close();
  }
}

test.use({ preSeedAdmin: true });

function reminderPoll(page: Page) {
  return page.waitForResponse((response) => response.url().includes('/api/v1/calendar/reminders?') && response.ok());
}

async function advanceToReminder(page: Page, milliseconds: number) {
  await page.clock.fastForward(milliseconds);
  await page.clock.runFor(16_000);
}

test('keeps the Master Key banner inline, makes Insecure HTTP non-dismissible in the bell and permanent inside /admin/*, and fits phone viewports', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  await page.setViewportSize({ width: 1440, height: 900 });

  await page.goto('/drive');
  // Critical Admin Master Key backup notice remains inline, never hidden in the bell.
  await expect(page.getByTestId('master-key-notice')).toBeVisible();
  await expect(page.getByTestId('insecure-http-notice')).toHaveCount(0);

  const bell = page.getByTestId('notification-bell');
  await expect(bell).toBeVisible();
  await expect(bell).toHaveAccessibleName('Notifications');
  await expect(page.getByTestId('notification-bell-indicator')).toHaveCount(0);

  await bell.click();
  const popover = page.getByTestId('notifications-popover');
  await expect(popover).toBeVisible();
  await expect(popover.getByTestId('notifications-empty')).toContainText('All caught up');
  await page.keyboard.press('Escape');
  await expect(popover).toHaveCount(0);
  await expect(bell).toBeFocused();

  // Insecure-HTTP warning appears in the bell (non-dismissible) and as a permanent banner inside /admin/* only.
  await page.route(origin + '/api/v1/meta', async (route) => {
    const upstream = await route.fetch();
    const json = await upstream.json() as Record<string, unknown>;
    await route.fulfill({ response: upstream, json: { ...json, insecure_http_warning: true } });
  });

  try {
    await page.reload();
    await expect(page.getByTestId('master-key-notice')).toBeVisible();
    await expect(page.getByTestId('insecure-http-notice')).toHaveCount(0);
    await expect(page.getByTestId('notification-bell-indicator')).toBeVisible();
    await expect(bell).toHaveAccessibleName('Notifications (1 active)');

    await bell.click();
    const adminGroup = popover.getByTestId('notifications-group-admin');
    await expect(adminGroup).toBeVisible();
    const httpItem = adminGroup.getByTestId('notification-insecure-http');
    await expect(httpItem).toContainText('Insecure HTTP');
    await expect(httpItem).toContainText('next release');
    await expect(httpItem).toContainText('OUTPOST_PUBLIC_URL');
    await expect(popover.getByRole('button', { name: 'Dismiss Insecure HTTP' })).toHaveCount(0);
    await expect(popover.getByRole('button', { name: 'Dismiss all' })).toHaveCount(0);

    // Server also rejects direct PUT /api/v1/me/notifications/dismissals for admin:insecure-http.
    const rejectInsecureHTTP = await context.request.put(origin + '/api/v1/me/notifications/dismissals', {
      headers: { Origin: origin },
      data: { items: [{ item_id: 'admin:insecure-http', revision: 'insecure-http' }] },
    });
    expect(rejectInsecureHTTP.status()).toBe(422);

    await httpItem.getByRole('link').click();
    await expect(page).toHaveURL(origin + '/admin/system');
    await expect(popover).toHaveCount(0);

    // Inside /admin/*, the permanent non-dismissible Insecure HTTP banner is visible.
    const adminBanner = page.getByTestId('insecure-http-notice');
    await expect(adminBanner).toBeVisible();
    await expect(adminBanner).toContainText('Insecure HTTP');
    await expect(adminBanner.getByRole('button')).toHaveCount(0);

    // Alongside a dismissible alert, "Dismiss all" clears only dismissible items, leaving Insecure HTTP active,
    // while per-device dismissal + restore continues working for dismissible alerts across reloads.
    await page.route(origin + '/api/v1/sync/connections*', async (route) => {
      if (route.request().method() !== 'GET') return route.fallback();
      await route.fulfill({
        status: 200,
        json: {
          items: [
            {
              id: 'conn_mixed',
              kind: 'google',
              calendar_id: '',
              name: 'Google Calendar',
              origin: 'https://www.googleapis.com',
              state: 'reauthorization_required',
              detail: 'Token revoked',
              refreshable: false,
            },
          ],
        },
      });
    });

    try {
      await page.reload();
      await expect(adminBanner).toBeVisible();
      await expect(bell).toHaveAccessibleName('Notifications (2 active)');

      await bell.click();
      await expect(popover.getByTestId('notification-sync-conn_mixed')).toBeVisible();
      await expect(popover.getByTestId('notification-insecure-http')).toBeVisible();
      await expect(popover.getByRole('button', { name: 'Dismiss Insecure HTTP' })).toHaveCount(0);
      await popover.getByRole('button', { name: 'Dismiss all' }).click();

      await expect(popover.getByTestId('notification-sync-conn_mixed')).toHaveCount(0);
      await expect(popover.getByTestId('notification-insecure-http')).toBeVisible();
      await expect(popover.getByRole('button', { name: 'Dismiss all' })).toHaveCount(0);
      await expect(page.getByTestId('notification-bell-indicator')).toBeVisible();
      await expect(bell).toHaveAccessibleName('Notifications (1 active)');
      await page.keyboard.press('Escape');

      await page.reload();
      await expect(adminBanner).toBeVisible();
      await expect(bell).toHaveAccessibleName('Notifications (1 active)');

      await bell.click();
      await expect(popover.getByTestId('notification-insecure-http')).toBeVisible();
      await expect(popover.getByTestId('notification-sync-conn_mixed')).toHaveCount(0);
      await popover.getByRole('button', { name: 'Show dismissed (1)' }).click();
      await expect(popover.getByTestId('notification-sync-conn_mixed')).toBeVisible();
      await expect(popover.getByTestId('notification-insecure-http')).toBeVisible();
      await expect(bell).toHaveAccessibleName('Notifications (2 active)');
      await page.keyboard.press('Escape');
    } finally {
      await page.unroute(origin + '/api/v1/sync/connections*');
    }

    // On a 390px phone viewport, both the bell button and popover stay within bounds with no sideways overflow.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/calendar');
    await expect(page.getByTestId('insecure-http-notice')).toHaveCount(0);
    await expect(bell).toBeVisible();
    const bellBox = (await bell.boundingBox())!;
    expect(bellBox.x).toBeGreaterThanOrEqual(0);
    expect(bellBox.x + bellBox.width).toBeLessThanOrEqual(390);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);

    await bell.click();
    await expect(popover).toBeVisible();
    const popBox = (await popover.boundingBox())!;
    expect(popBox.x).toBeGreaterThanOrEqual(0);
    expect(popBox.x + popBox.width).toBeLessThanOrEqual(390);
  } finally {
    await page.unroute(origin + '/api/v1/meta');
  }
});

test('aggregates Mail reconnect errors, DAV sync errors, and storage warnings with direct navigation and escalation re-surfacing', async ({
  page,
  context,
  origin,
  dataDir,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  const mailAccount = await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Work' });

  // Configure a 1 MB threshold for Admin and write 900 KB (> 85% warning line).
  await post(context, origin, '/auth/step-up', { password: admin.password });
  const thresholdResp = await context.request.patch(origin + '/api/v1/admin/settings/storage/threshold', {
    headers: { Origin: origin },
    data: { threshold_bytes: 1_000_000 },
  });
  await expect(thresholdResp).toBeOK();
  const meResp = await context.request.get(origin + '/api/v1/me');
  const me = await meResp.json() as { username: string };
  const userRoot = join(dataDir, 'storage', 'users', me.username);
  await mkdir(join(userRoot, 'Files'), { recursive: true });
  await writeFile(join(userRoot, 'Files', 'archive.bin'), Buffer.alloc(900_000, 'a'));

  // Rotate the mail password so the real IMAP sync enters reauthorization_required.
  await fakeMail.setPassword(fakeMail.username, 'rotated-password');
  await post(context, origin, `/mail/accounts/${mailAccount.id}/sync`);

  // Expose one broken DAV/provider connection alongside one healthy and one actively syncing connection.
  await page.route(origin + '/api/v1/sync/connections*', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    await route.fulfill({
      status: 200,
      json: {
        items: [
          {
            id: 'conn_ok',
            kind: 'caldav',
            calendar_id: '',
            name: 'Healthy CalDAV',
            origin: 'https://caldav.example.test',
            state: 'ready',
            refreshable: true,
          },
          {
            id: 'conn_running',
            kind: 'caldav',
            calendar_id: '',
            name: 'Currently Syncing',
            origin: 'https://caldav.example.test',
            state: 'error',
            job_status: 'running',
            refreshable: true,
          },
          {
            id: 'conn_broken',
            kind: 'google',
            calendar_id: '',
            name: 'Google Calendar',
            origin: 'https://www.googleapis.com',
            state: 'reauthorization_required',
            detail: 'Provider revoked access',
            refreshable: false,
          },
        ],
      },
    });
  });

  await page.goto('/drive');
  const bell = page.getByTestId('notification-bell');
  const popover = page.getByTestId('notifications-popover');

  await expect(page.getByTestId('notification-bell-indicator')).toBeVisible({ timeout: 10_000 });
  await bell.click();

  // Grouped cleanly by type: Sync errors and Storage.
  const syncGroup = popover.getByTestId('notifications-group-sync');
  const storageGroup = popover.getByTestId('notifications-group-storage');
  await expect(syncGroup).toBeVisible();
  await expect(storageGroup).toBeVisible({ timeout: 10_000 });

  await expect(syncGroup.getByTestId(`notification-mail-${mailAccount.id}`)).toContainText('Work');
  await expect(syncGroup.getByTestId('notification-sync-conn_broken')).toContainText('Google Calendar');
  await expect(syncGroup.getByTestId('notification-sync-conn_broken')).toContainText('Provider revoked access');
  await expect(syncGroup).not.toContainText('Healthy CalDAV');
  await expect(syncGroup).not.toContainText('Currently Syncing');

  await expect(storageGroup.getByTestId('notification-workspace-storage')).toContainText('approaching your storage threshold');
  await expect(storageGroup.getByTestId('notification-admin-storage')).toContainText('1 approaching');

  // Direct navigation from Mail reconnect alert opens the account's reconnect form.
  await syncGroup.getByTestId(`notification-mail-${mailAccount.id}`).getByRole('link').click();
  await expect(page).toHaveURL(new RegExp(`/settings/mail/${mailAccount.id}#reconnect-${mailAccount.id}$`));
  await expect(page.getByRole('form', { name: 'Reconnect Work' })).toBeVisible();

  // Direct navigation from DAV sync alert opens that connection's details page.
  await bell.click();
  await popover.getByTestId('notification-sync-conn_broken').getByRole('link').click();
  await expect(page).toHaveURL(origin + '/settings/calendar-contacts/conn_broken');

  // Dismiss workspace storage warning, reload to confirm it stays dismissed, then escalate to exceeded -> resurfaces!
  await bell.click();
  await popover.getByRole('button', { name: 'Dismiss Approaching storage threshold' }).click();
  await expect(popover.getByTestId('notification-workspace-storage')).toHaveCount(0);
  await page.keyboard.press('Escape');

  await page.reload();
  await bell.click();
  await expect(popover.getByTestId('notification-workspace-storage')).toHaveCount(0);
  await page.keyboard.press('Escape');

  await writeFile(join(userRoot, 'Files', 'archive.bin'), Buffer.alloc(1_050_000, 'a'));
  await bell.click();
  await expect(popover.getByTestId('notification-workspace-storage')).toContainText('reached your storage threshold', { timeout: 10_000 });

  // Dismiss all clears all active alerts and removes the indicator dot.
  await popover.getByRole('button', { name: 'Dismiss all' }).click();
  await expect(popover.getByTestId('notifications-empty')).toBeVisible();
  await expect(page.getByTestId('notification-bell-indicator')).toHaveCount(0);

  await page.unroute(origin + '/api/v1/sync/connections*');
});

test('keeps live Calendar reminder toasts active while syncing unacknowledged reminders in the Notification Bell', async ({
  page,
  context,
  origin,
}) => {
  await post(context, origin, '/auth/setup', admin);
  const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' });
  const first = await post<components['schemas']['CalendarEventDocument']>(context, origin, '/calendar/events', {
    calendar_id: calendar.id,
    summary: 'Design review',
    start: '2027-03-10T10:00:00',
    timezone: 'UTC',
    alarm_offsets: [{ minutes_before: 15 }],
  });
  await post<components['schemas']['CalendarEventDocument']>(context, origin, '/calendar/events', {
    calendar_id: calendar.id,
    summary: 'Dentist appointment',
    start: '2027-03-10T11:00:00',
    timezone: 'UTC',
    alarm_offsets: [{ minutes_before: 15 }],
  });

  await page.clock.install({ time: new Date('2027-03-10T09:44:00Z') });
  const initialPoll = reminderPoll(page);
  await page.goto('/settings/notifications');
  await initialPoll;

  const tray = page.getByRole('region', { name: 'Due Calendar reminders' });
  const bell = page.getByTestId('notification-bell');
  const popover = page.getByTestId('notifications-popover');

  await expect(tray).toBeHidden();
  await expect(page.getByTestId('notification-bell-indicator')).toHaveCount(0);

  // First reminder fires: appears in BOTH live toast and Notification Bell.
  await advanceToReminder(page, 75_000);
  await expect(tray.getByRole('link', { name: first.summary })).toBeVisible();
  await expect(page.getByTestId('notification-bell-indicator')).toBeVisible();

  await bell.click();
  const calGroup = popover.getByTestId('notifications-group-calendar');
  await expect(calGroup).toBeVisible();
  const calItem = calGroup.getByTestId(`notification-calendar-${first.id}`);
  await expect(calItem).toContainText(first.summary);

  // Clicking the reminder in the bell opens the event in Calendar and acknowledges both bell and live toast.
  await calItem.getByRole('link').click();
  await expect(page).toHaveURL(/\/calendar/);
  const details = page.getByRole('dialog', { name: first.summary });
  await expect(details).toBeVisible();
  await expect(tray).toBeHidden();
  await expect(page.getByTestId('notification-bell-indicator')).toHaveCount(0);
  await details.getByRole('button', { name: 'Close' }).click();

  // Second reminder fires one hour later: dismissing from the bell clears BOTH bell and live toast across reload.
  await advanceToReminder(page, 3_600_000);
  await expect(tray.getByRole('link', { name: 'Dentist appointment' })).toBeVisible();
  await expect(page.getByTestId('notification-bell-indicator')).toBeVisible();

  await bell.click();
  await popover.getByRole('button', { name: 'Dismiss Dentist appointment' }).click();
  await expect(popover.getByTestId('notifications-empty')).toBeVisible();
  await expect(tray).toBeHidden();
  await expect(page.getByTestId('notification-bell-indicator')).toHaveCount(0);
  await page.keyboard.press('Escape');

  const reloadPoll = reminderPoll(page);
  await page.reload();
  await reloadPoll;
  await expect(tray).toBeHidden();
  await expect(page.getByTestId('notification-bell-indicator')).toHaveCount(0);
});

test('syncs Bell and reminder dismissals live across devices, keeps Restore dismissed from resurrecting reminders, and resurfaces escalated storage warnings', async ({
  browser,
  page,
  context,
  origin,
  dataDir,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, { calendar_timezone: 'UTC' });

  // Seed a workspace storage warning (900 KB / 1 MB) and a Calendar event with a 15-minute alarm.
  await post(context, origin, '/auth/step-up', { password: admin.password });
  const thresholdResp = await context.request.patch(origin + '/api/v1/admin/settings/storage/threshold', {
    headers: { Origin: origin },
    data: { threshold_bytes: 1_000_000 },
  });
  await expect(thresholdResp).toBeOK();
  const meResp = await context.request.get(origin + '/api/v1/me');
  const me = await meResp.json() as { username: string };
  const userRoot = join(dataDir, 'storage', 'users', me.username);
  await mkdir(join(userRoot, 'Files'), { recursive: true });
  await writeFile(join(userRoot, 'Files', 'archive.bin'), Buffer.alloc(900_000, 'a'));

  const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' });
  const event = await post<components['schemas']['CalendarEventDocument']>(context, origin, '/calendar/events', {
    calendar_id: calendar.id,
    summary: 'Cross-device sync check',
    start: '2027-03-10T10:00:00',
    timezone: 'UTC',
    alarm_offsets: [{ minutes_before: 15 }],
  });

  // Open a completely separate browser context (Device 2) signed in as the same User.
  const device2Context = await newTestContext(browser, { baseURL: origin });
  try {
    await post(device2Context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    const device2 = await device2Context.newPage();

    await page.clock.install({ time: new Date('2027-03-10T09:44:00Z') });
    await device2.clock.install({ time: new Date('2027-03-10T09:44:00Z') });

    const initPoll1 = reminderPoll(page);
    const initPoll2 = reminderPoll(device2);
    await Promise.all([page.goto('/drive'), device2.goto('/drive')]);
    await Promise.all([initPoll1, initPoll2]);

    // Trigger the Calendar reminder on both open devices.
    await Promise.all([
      advanceToReminder(page, 75_000),
      advanceToReminder(device2, 75_000),
    ]);

    const tray1 = page.getByRole('region', { name: 'Due Calendar reminders' });
    const tray2 = device2.getByRole('region', { name: 'Due Calendar reminders' });
    await expect(tray1.getByRole('link', { name: event.summary })).toBeVisible();
    await expect(tray2.getByRole('link', { name: event.summary })).toBeVisible();

    const bell1 = page.getByTestId('notification-bell');
    const bell2 = device2.getByTestId('notification-bell');
    const pop1 = page.getByTestId('notifications-popover');
    const pop2 = device2.getByTestId('notifications-popover');

    // Open Bell on Device 2 and confirm both the Calendar reminder and storage warning are active.
    await bell2.click();
    await expect(pop2.getByTestId(`notification-calendar-${event.id}`)).toBeVisible();
    await expect(pop2.getByTestId('notification-workspace-storage')).toBeVisible({ timeout: 10_000 });

    // Dismiss the Calendar reminder on Device 1 -> Device 2 clears both live toast and Bell entry live via SSE.
    await tray1.getByRole('button', { name: `Dismiss reminder for ${event.summary}` }).click();
    await expect(tray1).toBeHidden();
    await expect(tray2).toBeHidden({ timeout: 10_000 });
    await expect(pop2.getByTestId(`notification-calendar-${event.id}`)).toHaveCount(0);

    // Dismiss storage warning on Device 1 -> Device 2 clears it live via SSE and shows Show dismissed (1) only.
    await bell1.click();
    await expect(pop1.getByTestId('notification-workspace-storage')).toBeVisible({ timeout: 10_000 });
    await pop1.getByRole('button', { name: 'Dismiss Approaching storage threshold' }).click();
    await expect(pop1.getByTestId('notification-workspace-storage')).toHaveCount(0);
    await expect(pop2.getByTestId('notification-workspace-storage')).toHaveCount(0, { timeout: 10_000 });

    // Restore dismissed on Device 2 restores ONLY the Bell storage notice and never resurrects the Calendar reminder.
    const restoreBtn2 = pop2.getByRole('button', { name: 'Show dismissed (1)' });
    await expect(restoreBtn2).toBeVisible();
    await restoreBtn2.click();
    await expect(pop2.getByTestId('notification-workspace-storage')).toBeVisible();
    await expect(pop1.getByTestId('notification-workspace-storage')).toBeVisible({ timeout: 10_000 });
    await expect(tray2).toBeHidden();
    await expect(pop2.getByTestId(`notification-calendar-${event.id}`)).toHaveCount(0);

    // Dismiss storage warning again on Device 1, clear storage back to normal (pruning the stale dismissal),
    // then return to warning -> resurfaces automatically; then escalate to exceeded -> also resurfaces!
    await pop1.getByRole('button', { name: 'Dismiss Approaching storage threshold' }).click();
    await expect(pop2.getByTestId('notification-workspace-storage')).toHaveCount(0, { timeout: 10_000 });

    await writeFile(join(userRoot, 'Files', 'archive.bin'), Buffer.alloc(100_000, 'a'));
    await device2.reload();
    await expect.poll(async () => {
      const resp = await context.request.get(origin + '/api/v1/me/notifications/dismissals');
      const body = await resp.json() as { items: Array<{ item_id: string }> };
      return body.items.some((item) => item.item_id === 'storage:workspace');
    }).toBe(false);

    await writeFile(join(userRoot, 'Files', 'archive.bin'), Buffer.alloc(900_000, 'a'));
    await device2.reload();
    await bell2.click();
    await expect(pop2.getByTestId('notification-workspace-storage')).toContainText('approaching your storage threshold', { timeout: 10_000 });
    await pop2.getByRole('button', { name: 'Dismiss Approaching storage threshold' }).click();
    await expect(pop2.getByTestId('notification-workspace-storage')).toHaveCount(0);

    await writeFile(join(userRoot, 'Files', 'archive.bin'), Buffer.alloc(1_050_000, 'a'));
    await device2.reload();
    await bell2.click();
    await expect(pop2.getByTestId('notification-workspace-storage')).toContainText('reached your storage threshold', { timeout: 10_000 });
  } finally {
    await device2Context.close();
  }
});

test('configures Workspace-wide Badge style and Tasks desktop notifications with persistence', async ({
  page,
  context,
  origin,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, { calendar_timezone: 'UTC' });

  // Mirror a normal browser whose Notification permission starts in 'default' and grants when toggled.
  await page.addInitScript(() => {
    const permKey = '__outpost_test_tasks_notif_perm';
    const NativeNotification = window.Notification;
    if (NativeNotification) {
      Object.defineProperty(NativeNotification, 'permission', {
        configurable: true,
        get: () => (sessionStorage.getItem(permKey) as NotificationPermission | null) ?? 'default',
      });
      NativeNotification.requestPermission = async () => {
        sessionStorage.setItem(permKey, 'granted');
        return 'granted';
      };
    }
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/settings/notifications');

  // Top-level Badges section appears above Calendar, Mail, and Tasks with Dot first (checked by default).
  const badgesSection = page.locator('#badge-settings');
  const calendarSection = page.locator('#calendar-reminders');
  const tasksSection = page.locator('#tasks-notifications');
  await expect(badgesSection.getByRole('heading', { name: 'Badges', exact: true })).toBeVisible();
  await expect(tasksSection.getByRole('heading', { name: 'Tasks', exact: true })).toBeVisible();

  const sectionOrder = await page.locator('section.settings-group[id]').evaluateAll((els) => els.map((el) => el.id));
  expect(sectionOrder.indexOf('badge-settings')).toBe(0);
  expect(sectionOrder.indexOf('calendar-reminders')).toBeGreaterThan(0);
  expect(sectionOrder.indexOf('tasks-notifications')).toBeGreaterThan(sectionOrder.indexOf('calendar-reminders'));

  const badgeRadios = badgesSection.getByRole('radio');
  await expect(badgeRadios).toHaveCount(3);
  expect(await badgesSection.locator('.badge-style-choice > span').allTextContents()).toEqual(['Dot', 'Count', 'Off']);
  await expect(badgesSection).toContainText('Applies to Mail and Tasks in the navigation rail, Mail Views and Follow-ups, and the Workbench button.');

  // No duplicate per-app badge radio groups in Mail or Tasks sections.
  await expect(tasksSection.getByRole('radio')).toHaveCount(0);
  const mailSection = page.locator('#mail-notifications');
  if ((await mailSection.count()) > 0) {
    await expect(mailSection.getByRole('radio')).toHaveCount(0);
  }

  const desktopSwitch = tasksSection.getByRole('switch', { name: 'Task reminder notifications' });
  const dotRadio = badgesSection.getByRole('radio', { name: 'Dot', exact: true });
  const countRadio = badgesSection.getByRole('radio', { name: 'Count', exact: true });
  const offRadio = badgesSection.getByRole('radio', { name: 'Off', exact: true });

  await expect(desktopSwitch).not.toBeChecked();
  await expect(dotRadio).toBeChecked();

  const waitPrefPatch = () => page.waitForResponse((response) =>
    response.url().endsWith('/api/v1/me/preferences') && response.request().method() === 'PATCH' && response.ok(),
  );

  // Turning on Task reminder notifications saves and persists across reload.
  let patch = waitPrefPatch();
  await desktopSwitch.click();
  await patch;
  await expect(desktopSwitch).toBeChecked();

  await page.reload();
  await expect(desktopSwitch).toBeChecked();

  // Workspace-wide Badge style radio changes save and persist across reload.
  patch = waitPrefPatch();
  await countRadio.check();
  await patch;
  await expect(countRadio).toBeChecked();

  await page.reload();
  await expect(countRadio).toBeChecked();

  patch = waitPrefPatch();
  await offRadio.check();
  await patch;
  await expect(offRadio).toBeChecked();

  await page.reload();
  await expect(offRadio).toBeChecked();

  patch = waitPrefPatch();
  await dotRadio.check();
  await patch;
  await expect(dotRadio).toBeChecked();

  patch = waitPrefPatch();
  await countRadio.check();
  await patch;
  await expect(countRadio).toBeChecked();

  // Turning off Task reminder notifications persists false and badge_mode syncs legacy aliases.
  patch = waitPrefPatch();
  await desktopSwitch.click();
  await patch;
  await expect(desktopSwitch).not.toBeChecked();
  const prefs = await (await page.request.get('/api/v1/me/preferences')).json() as {
    tasks_desktop_notifications: boolean;
    badge_mode: string;
    mail_badge_mode: string;
    tasks_badge_mode: string;
  };
  expect(prefs.tasks_desktop_notifications).toBe(false);
  expect(prefs.badge_mode).toBe('count');
  expect(prefs.mail_badge_mode).toBe('count');
  expect(prefs.tasks_badge_mode).toBe('count');
});

/**
 * Installs a deterministic PushManager stub so headless Chromium never contacts
 * Google FCM during tests while still exercising the real /sw.js registration,
 * VAPID fetch, subscription API, and Settings UI.
 */
async function installFakePushManager(page: Page, endpoint: string) {
  await page.addInitScript(({ subEndpoint }) => {
    const decodeB64URL = (s: string) => {
      const pad = '='.repeat((4 - (s.length % 4)) % 4);
      const raw = atob((s + pad).replace(/-/g, '+').replace(/_/g, '/'));
      const out = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
      return out.buffer;
    };
    // Valid uncompressed P-256 point + 16-byte auth secret (RFC 8291 Appendix A).
    const p256dhBuf = decodeB64URL('BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4');
    const authBuf = decodeB64URL('BTBZMqHH6r4Tts7J_aSIgg');

    // In chromium-headless-shell on macOS, Notification.permission defaults to
    // 'denied' even when Playwright grants permissions. Mirror a normal browser
    // starting in 'default' and granting when the User flips the switch.
    const permKey = '__outpost_test_notif_perm';
    const NativeNotification = window.Notification;
    if (NativeNotification) {
      Object.defineProperty(NativeNotification, 'permission', {
        configurable: true,
        get: () => (sessionStorage.getItem(permKey) as NotificationPermission | null) ?? 'default',
      });
      NativeNotification.requestPermission = async () => {
        sessionStorage.setItem(permKey, 'granted');
        return 'granted';
      };
    }

    let activeSub: unknown = null;
    if (typeof PushManager !== 'undefined') {
      PushManager.prototype.getSubscription = async function () {
        return activeSub as PushSubscription | null;
      };
      PushManager.prototype.subscribe = async function (options?: PushSubscriptionOptionsInit) {
        const appKey = options?.applicationServerKey ?? null;
        const appKeyBuf = appKey instanceof ArrayBuffer
          ? appKey
          : ArrayBuffer.isView(appKey)
            ? appKey.buffer.slice(appKey.byteOffset, appKey.byteOffset + appKey.byteLength)
            : null;
        activeSub = {
          endpoint: subEndpoint,
          expirationTime: null,
          options: {
            userVisibleOnly: true,
            applicationServerKey: appKeyBuf,
          },
          getKey(name: PushEncryptionKeyName) {
            if (name === 'p256dh') return p256dhBuf.slice(0);
            if (name === 'auth') return authBuf.slice(0);
            return null;
          },
          unsubscribe: async () => {
            activeSub = null;
            return true;
          },
          toJSON() {
            return { endpoint: subEndpoint };
          },
        };
        return activeSub as PushSubscription;
      };
    }
  }, { subEndpoint: endpoint });
}

test.describe('Web Push', () => {
  test.use({ serviceWorkers: 'allow' });

  test('signs up a browser for Web Push from Settings, lists and removes it, cleans up on sign-out, and respects the Admin off-switch', async ({
  page,
  context,
  origin,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await context.grantPermissions(['notifications'], { origin });
  await installFakePushManager(page, 'https://fcm.googleapis.com/fcm/send/e2e-settings-browser');

  await page.goto('/settings/notifications');
  const devicesSection = page.getByTestId('push-devices-section');
  const currentDeviceRow = devicesSection.locator('[data-testid="push-device-row"][data-current="true"]');
  await expect(devicesSection).toBeVisible();
  await expect(currentDeviceRow).toHaveCount(0);

  // Turning on Calendar desktop notifications signs this browser up with no extra steps.
  const calSection = page.locator('#calendar-reminders');
  const calSwitch = calSection.getByRole('switch', { name: 'Desktop notifications' });
  await calSwitch.click();
  await expect(calSwitch).toBeChecked();

  await expect(currentDeviceRow).toHaveCount(1);
  await expect(currentDeviceRow.first()).toContainText('This device');

  // Persists across reload.
  await page.reload();
  await expect(currentDeviceRow).toHaveCount(1);

  // Removing the browser deletes the sign-up.
  await currentDeviceRow.getByRole('button', { name: /^Remove / }).click();
  await expect(currentDeviceRow).toHaveCount(0);

  // Re-sign up this browser, then sign out -> sign-out removes this browser's sign-up.
  await devicesSection.getByRole('button', { name: 'Sign up this browser' }).click();
  await expect(currentDeviceRow).toHaveCount(1);

  await page.getByRole('button', { name: 'User menu' }).click();
  await page.getByRole('menuitem', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(/\/login/);

  await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
  await page.goto('/settings/notifications');
  await expect(currentDeviceRow).toHaveCount(0);

  // Admin turns Web Push off -> Settings -> Notifications explains why and falls back to tab-open mode.
  await post(context, origin, '/auth/step-up', { password: admin.password });
  await page.goto('/admin/general');
  const adminWebPushSwitch = page.getByTestId('web-push-switch');
  await expect(adminWebPushSwitch).toBeChecked();
  await adminWebPushSwitch.click();
  await expect(adminWebPushSwitch).not.toBeChecked();
  await expect(page.getByTestId('web-push-enabled-row')).toContainText('Off. Desktop notifications work only while an Outpost tab is open.');

  await page.goto('/settings/notifications');
  await expect(page.getByTestId('web-push-disabled-notice')).toBeVisible();
  await expect(page.getByTestId('web-push-disabled-notice')).toContainText('turned off by your administrator');
});

test('delivers Web Push via CDP ServiceWorker.deliverPushMessage, opens target on click, skips duplicates on focused tab, and falls back when session expires', async ({
  page,
  context,
  origin,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await context.grantPermissions(['notifications'], { origin });
  await installFakePushManager(page, 'https://fcm.googleapis.com/fcm/send/e2e-cdp-browser');

  const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' });
  const firstEvent = await post<components['schemas']['CalendarEventDocument']>(context, origin, '/calendar/events', {
    calendar_id: calendar.id,
    summary: 'Quarterly planning',
    start: '2027-06-15T10:00:00',
    timezone: 'UTC',
  });
  const secondEvent = await post<components['schemas']['CalendarEventDocument']>(context, origin, '/calendar/events', {
    calendar_id: calendar.id,
    summary: 'Follow-up sync',
    start: '2027-06-15T14:00:00',
    timezone: 'UTC',
  });

  // Start CDP ServiceWorker domain before registering so we capture the active registrationId deterministically.
  const cdp = await context.newCDPSession(page);
  await cdp.send('ServiceWorker.enable');
  let registrationId = '';
  const wantScope = origin + '/';
  const registrationReady = new Promise<string>((resolve) => {
    cdp.on('ServiceWorker.workerRegistrationUpdated', (params) => {
      for (const reg of params.registrations) {
        if (!reg.isDeleted && reg.scopeURL === wantScope) {
          registrationId = reg.registrationId;
          resolve(reg.registrationId);
        }
      }
    });
  });

  const swPromise = context.waitForEvent('serviceworker');
  await page.goto('/settings/notifications');
  await page.locator('#calendar-reminders').getByRole('switch', { name: 'Desktop notifications' }).click();
  await expect(page.locator('[data-testid="push-device-row"][data-current="true"]')).toHaveCount(1);

  const sw = await swPromise;
  registrationId = registrationId || await registrationReady;
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });

  // In chromium-headless-shell, the OS notification center is absent so
  // registration.showNotification() may reject or drop notifications from
  // getNotifications(). Instrument the real SW registration to observe every
  // showNotification() call our /sw.js makes (while still calling through when
  // supported) and let us invoke the real notificationclick listener.
  await sw.evaluate(() => {
    type CapturedNotification = { title: string; body: string; icon: string; tag: string; data: unknown; closed: boolean; close: () => void };
    const swGlobal = self as unknown as {
      registration: ServiceWorkerRegistration;
      clients: { matchAll: (options?: unknown) => Promise<unknown[]> };
      __shownNotifications: CapturedNotification[];
      __checkedClientsCount: number;
    };
    swGlobal.__shownNotifications = [];
    swGlobal.__checkedClientsCount = 0;
    const origMatchAll = swGlobal.clients.matchAll.bind(swGlobal.clients);
    swGlobal.clients.matchAll = async (options?: unknown) => {
      const result = await origMatchAll(options);
      swGlobal.__checkedClientsCount++;
      return result;
    };
    const origShow = swGlobal.registration.showNotification.bind(swGlobal.registration);
    swGlobal.registration.showNotification = async (title: string, options?: NotificationOptions) => {
      const record: CapturedNotification = {
        title,
        body: options?.body ?? '',
        icon: options?.icon ?? '',
        tag: options?.tag ?? '',
        data: options?.data ?? null,
        closed: false,
        close() {
          record.closed = true;
          swGlobal.__shownNotifications = swGlobal.__shownNotifications.filter((n) => n !== record);
        },
      };
      if (record.tag) {
        swGlobal.__shownNotifications = swGlobal.__shownNotifications.filter((n) => n.tag !== record.tag);
      }
      swGlobal.__shownNotifications.push(record);
      try {
        await origShow(title, options);
      } catch {
        // Expected in headless shell without a native notification daemon.
      }
    };
  });

  const getNotifications = () => sw.evaluate(() => {
    const swGlobal = self as unknown as {
      __shownNotifications: Array<{ title: string; body: string; icon: string; tag: string; data: unknown }>;
    };
    return swGlobal.__shownNotifications.map(({ title, body, icon, tag, data }) => ({ title, body, icon, tag, data }));
  });

  // Static notification icon is served cleanly so desktop notifications display Outpost's mark.
  const iconResp = await context.request.get(origin + '/icon-192.png');
  expect(iconResp.status()).toBe(200);
  expect(iconResp.headers()['content-type']).toContain('image/png');

  // Navigate away from the event so the push displays a notification.
  await page.goto('/drive');
  await cdp.send('ServiceWorker.deliverPushMessage', {
    origin,
    registrationId,
    data: JSON.stringify({ type: 'calendar_reminder', id: firstEvent.id }),
  });

  await expect.poll(getNotifications).toEqual([
    expect.objectContaining({
      title: 'Quarterly planning',
      body: 'Calendar reminder',
      icon: '/icon-192.png',
      data: expect.objectContaining({
        type: 'calendar_reminder',
        target_id: firstEvent.id,
      }),
    }),
  ]);

  // Clicking the notification invokes /sw.js's notificationclick handler and opens the event.
  await sw.evaluate(async () => {
    const swGlobal = self as unknown as EventTarget & {
      __shownNotifications: Array<{ title: string; body: string; tag: string; data: unknown; close: () => void }>;
    };
    const [record] = swGlobal.__shownNotifications;
    if (!record) throw new Error('expected an active notification to click');
    const waitPromises: Promise<unknown>[] = [];
    const clickEvent = Object.assign(new Event('notificationclick'), {
      notification: record,
      action: '',
      waitUntil(p: Promise<unknown>) {
        waitPromises.push(Promise.resolve(p));
      },
    });
    swGlobal.dispatchEvent(clickEvent);
    await Promise.all(waitPromises);
  });

  await expect(page).toHaveURL(new RegExp(`/calendar\\?.*event=${firstEvent.id}`));
  await expect(page.getByRole('dialog', { name: 'Quarterly planning' })).toBeVisible();
  await expect.poll(async () => (await getNotifications()).length).toBe(0);

  // No duplicate when the focused Outpost tab is already showing firstEvent:
  // deliver a push for firstEvent and wait deterministically until /sw.js
  // finishes checking focused clients, confirming zero notifications were shown,
  // then deliver secondEvent and verify it DOES show.
  await page.bringToFront();
  const checksBefore = await sw.evaluate(() => (self as unknown as { __checkedClientsCount: number }).__checkedClientsCount);
  await cdp.send('ServiceWorker.deliverPushMessage', {
    origin,
    registrationId,
    data: JSON.stringify({ type: 'calendar_reminder', id: firstEvent.id }),
  });
  await expect.poll(() => sw.evaluate(() => (self as unknown as { __checkedClientsCount: number }).__checkedClientsCount))
    .toBeGreaterThan(checksBefore);
  expect(await getNotifications()).toEqual([]);

  await cdp.send('ServiceWorker.deliverPushMessage', {
    origin,
    registrationId,
    data: JSON.stringify({ type: 'calendar_reminder', id: secondEvent.id }),
  });

  await expect.poll(getNotifications).toEqual([
    expect.objectContaining({
      title: 'Follow-up sync',
      body: 'Calendar reminder',
      data: expect.objectContaining({
        target_id: secondEvent.id,
      }),
    }),
  ]);

  // Clear active notifications, expire the browser's session, and verify generic fallback -> /login.
  await sw.evaluate(() => {
    const swGlobal = self as unknown as {
      __shownNotifications: Array<{ close: () => void }>;
    };
    for (const n of [...swGlobal.__shownNotifications]) n.close();
  });
  await expect.poll(async () => (await getNotifications()).length).toBe(0);

  // Clear cookies to simulate an expired session on this browser while the service worker stays active.
  await context.clearCookies();
  await cdp.send('ServiceWorker.deliverPushMessage', {
    origin,
    registrationId,
    data: JSON.stringify({ type: 'calendar_reminder', id: firstEvent.id }),
  });

  await expect.poll(getNotifications).toEqual([
    expect.objectContaining({
      title: 'Calendar reminder',
      body: 'Sign in to view.',
      data: expect.objectContaining({
        url: '/login',
        expired: true,
      }),
    }),
  ]);
  });

  test('delivers new-mail Web Push without duplicate in-tab popups, skips focused open thread, opens message on click, and falls back to tab notifications when Web Push is off', async ({
    page,
    context,
    origin,
    dataDir,
    fakeMail,
  }) => {
    await post(context, origin, '/auth/setup', admin);
    await setPreferences(context, origin, { badge_mode: 'count' });
    await context.grantPermissions(['notifications'], { origin });
    // Use an unresolvable subdomain on an allowlisted push suffix so real
    // background webpush.deliver jobs triggered by new mail never reach an
    // external push service or receive a 404/410 that deletes the sign-up.
    await installFakePushManager(page, 'https://nonexistent-e2e.push.services.mozilla.com/wpush/v2/e2e-mail-push');

    // Record in-tab `new Notification(...)` calls so we can prove live-mail.tsx
    // stays quiet while Web Push is active and resumes when Web Push is off.
    await page.addInitScript(() => {
      const win = window as unknown as {
        __tabNotifications: Array<{ title: string; body: string; tag: string }>;
        __swTargetChecks: number;
      };
      win.__tabNotifications = [];
      win.__swTargetChecks = 0;
      const BaseNotification = window.Notification;
      if (BaseNotification) {
        const Wrapped = function (this: unknown, title: string, options?: NotificationOptions) {
          win.__tabNotifications.push({
            title,
            body: options?.body ?? '',
            tag: options?.tag ?? '',
          });
          return {
            title,
            body: options?.body ?? '',
            tag: options?.tag ?? '',
            onclick: null,
            close() {},
          };
        } as unknown as typeof Notification;
        Object.defineProperty(Wrapped, 'permission', {
          configurable: true,
          get: () => BaseNotification.permission,
        });
        Wrapped.requestPermission = (...args) => BaseNotification.requestPermission(...args);
        Object.defineProperty(window, 'Notification', {
          configurable: true,
          writable: true,
          value: Wrapped,
        });
      }
      if ('serviceWorker' in navigator) {
        navigator.serviceWorker.addEventListener('message', (event) => {
          const data = event.data as { type?: string } | null;
          if (data?.type === 'outpost:check-open-target') {
            win.__swTargetChecks++;
          }
        });
      }
    });

    const mailAccount = await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });
    await fakeMail.deliverMessage({
      from: 'Samira <samira@studio.example>',
      subject: 'Initial inbox email',
      body: 'Already in inbox before notifications turn on.',
      headers: { 'Message-ID': '<e2e-mail-init@studio.example>' },
    });
    await post(context, origin, `/mail/accounts/${mailAccount.id}/sync`);

    const listAllInboxes = async () => {
      const resp = await context.request.get(origin + '/api/v1/mail/messages?view=all_inboxes&limit=20&sort=newest');
      await expect(resp).toBeOK();
      const body = await resp.json() as { items: Array<{ id: string; thread_id?: string; subject: string }> };
      return body.items ?? [];
    };
    await expect.poll(async () => (await listAllInboxes()).some((m) => m.subject === 'Initial inbox email')).toBe(true);

    // Start CDP ServiceWorker domain before signing up from Mail notifications settings.
    const cdp = await context.newCDPSession(page);
    await cdp.send('ServiceWorker.enable');
    let registrationId = '';
    const wantScope = origin + '/';
    const registrationReady = new Promise<string>((resolve) => {
      cdp.on('ServiceWorker.workerRegistrationUpdated', (params) => {
        for (const reg of params.registrations) {
          if (!reg.isDeleted && reg.scopeURL === wantScope) {
            registrationId = reg.registrationId;
            resolve(reg.registrationId);
          }
        }
      });
    });

    const swPromise = context.waitForEvent('serviceworker');
    await page.goto('/settings/notifications');
    const mailSwitch = page.locator('#mail-notifications').getByRole('switch', { name: 'New mail notifications' });
    await mailSwitch.click();
    await expect(mailSwitch).toBeChecked();
    await expect(page.locator('[data-testid="push-device-row"][data-current="true"]')).toHaveCount(1);

    const sw = await swPromise;
    registrationId = registrationId || await registrationReady;
    await page.evaluate(async () => {
      await navigator.serviceWorker.ready;
    });

    await sw.evaluate(() => {
      type CapturedNotification = { title: string; body: string; tag: string; data: unknown; closed: boolean; close: () => void };
      const swGlobal = self as unknown as {
        registration: ServiceWorkerRegistration;
        __shownNotifications: CapturedNotification[];
        __shownHistory: Array<{ title: string; body: string; tag: string }>;
      };
      swGlobal.__shownNotifications = [];
      swGlobal.__shownHistory = [];
      const origShow = swGlobal.registration.showNotification.bind(swGlobal.registration);
      swGlobal.registration.showNotification = async (title: string, options?: NotificationOptions) => {
        const record: CapturedNotification = {
          title,
          body: options?.body ?? '',
          tag: options?.tag ?? '',
          data: options?.data ?? null,
          closed: false,
          close() {
            record.closed = true;
            swGlobal.__shownNotifications = swGlobal.__shownNotifications.filter((n) => n !== record);
          },
        };
        if (record.tag) {
          swGlobal.__shownNotifications = swGlobal.__shownNotifications.filter((n) => n.tag !== record.tag);
        }
        swGlobal.__shownNotifications.push(record);
        swGlobal.__shownHistory.push({ title: record.title, body: record.body, tag: record.tag });
        try {
          await origShow(title, options);
        } catch {
          // Expected in headless shell without a native notification daemon.
        }
      };
    });

    const getSWNotifications = () => sw.evaluate(() => {
      const swGlobal = self as unknown as {
        __shownNotifications: Array<{ title: string; body: string; tag: string; data: unknown }>;
      };
      return swGlobal.__shownNotifications.map(({ title, body, tag, data }) => ({ title, body, tag, data }));
    });
    const getSWHistory = () => sw.evaluate(() => {
      return (self as unknown as { __shownHistory: Array<{ title: string; body: string; tag: string }> }).__shownHistory;
    });
    const getTabNotifications = () => page.evaluate(() => {
      return (window as unknown as { __tabNotifications: Array<{ title: string; body: string; tag: string }> }).__tabNotifications;
    });

    // Navigate to Drive while Web Push is active and deliver a new email.
    await page.goto('/drive');
    await fakeMail.deliverMessage({
      from: 'Ada Lovelace <ada@external.example>',
      subject: 'Design review notes',
      body: 'Here are the updated notes for our review.',
      headers: { 'Message-ID': '<e2e-mail-push-1@external.example>' },
    });
    await post(context, origin, `/mail/accounts/${mailAccount.id}/sync`);

    let firstMsg: { id: string; thread_id?: string; subject: string } | undefined;
    await expect.poll(async () => {
      firstMsg = (await listAllInboxes()).find((m) => m.subject === 'Design review notes');
      return Boolean(firstMsg);
    }).toBe(true);

    // Wait for the Mail rail badge to reflect the newly arrived unread message
    // (2 unread total), proving SSE + folder refresh settled without firing an
    // in-tab Notification popup while Web Push owns mail notifications.
    await expect(page.getByRole('link', { name: /Mail/ })).toContainText('2');
    expect(await getTabNotifications()).toEqual([]);

    // Wait for the server to allocate a random prf_.../op_... reference for firstMsg,
    // then deliver that zero-content random-reference Web Push payload via CDP.
    let firstRef: { reference: string; collapse_id: string } | null = null;
    await expect.poll(() => {
      firstRef = readPushNotificationRef(dataDir, firstMsg!.id);
      return Boolean(firstRef);
    }).toBe(true);
    expect(firstRef!.reference).toMatch(/^prf_[A-Za-z0-9_-]{24}$/);
    expect(firstRef!.collapse_id).toMatch(/^op_[A-Za-z0-9_-]{24}$/);

    await cdp.send('ServiceWorker.deliverPushMessage', {
      origin,
      registrationId,
      data: JSON.stringify({
        type: 'mail',
        reference: firstRef!.reference,
        collapse_id: firstRef!.collapse_id,
      }),
    });
    await expect.poll(getSWNotifications).toEqual([
      expect.objectContaining({
        title: 'Ada Lovelace',
        body: 'Design review notes',
        tag: `outpost-mail-${firstMsg!.id}`,
        data: expect.objectContaining({
          type: 'mail',
          target_id: firstMsg!.thread_id || firstMsg!.id,
          reference: firstRef!.reference,
          collapse_id: firstRef!.collapse_id,
        }),
      }),
    ]);

    // Clicking the notification navigates Outpost to /mail and opens the message.
    await sw.evaluate(async () => {
      const swGlobal = self as unknown as EventTarget & {
        __shownNotifications: Array<{ title: string; body: string; tag: string; data: unknown; close: () => void }>;
      };
      const [record] = swGlobal.__shownNotifications;
      if (!record) throw new Error('expected an active mail notification to click');
      const waitPromises: Promise<unknown>[] = [];
      const clickEvent = Object.assign(new Event('notificationclick'), {
        notification: record,
        action: '',
        waitUntil(p: Promise<unknown>) {
          waitPromises.push(Promise.resolve(p));
        },
      });
      swGlobal.dispatchEvent(clickEvent);
      await Promise.all(waitPromises);
    });

    await expect(page).toHaveURL(origin + '/mail');
    await expect(page.getByRole('heading', { name: 'Design review notes' })).toBeVisible();
    await expect.poll(async () => (await getSWNotifications()).length).toBe(0);

    // The focused /mail tab is now viewing firstMsg (even after ?message= was
    // stripped from the URL): pushing firstRef again must be skipped after the
    // SW checks the focused tab, while pushing a different message MUST show.
    await page.bringToFront();
    const checksBefore = await page.evaluate(() => (window as unknown as { __swTargetChecks: number }).__swTargetChecks);
    await cdp.send('ServiceWorker.deliverPushMessage', {
      origin,
      registrationId,
      data: JSON.stringify({
        type: 'mail',
        reference: firstRef!.reference,
        collapse_id: firstRef!.collapse_id,
      }),
    });
    await expect.poll(() => page.evaluate(() => (window as unknown as { __swTargetChecks: number }).__swTargetChecks))
      .toBeGreaterThan(checksBefore);
    expect(await getSWNotifications()).toEqual([]);

    await fakeMail.deliverMessage({
      from: 'Grace Hopper <grace@external.example>',
      subject: 'Release checklist',
      body: 'Ready to ship.',
      headers: { 'Message-ID': '<e2e-mail-push-2@external.example>' },
    });
    await post(context, origin, `/mail/accounts/${mailAccount.id}/sync`);

    let secondMsg: { id: string; thread_id?: string; subject: string } | undefined;
    await expect.poll(async () => {
      secondMsg = (await listAllInboxes()).find((m) => m.subject === 'Release checklist');
      return Boolean(secondMsg);
    }).toBe(true);

    let secondRef: { reference: string; collapse_id: string } | null = null;
    await expect.poll(() => {
      secondRef = readPushNotificationRef(dataDir, secondMsg!.id);
      return Boolean(secondRef);
    }).toBe(true);

    await cdp.send('ServiceWorker.deliverPushMessage', {
      origin,
      registrationId,
      data: JSON.stringify({
        type: 'mail',
        reference: secondRef!.reference,
        collapse_id: secondRef!.collapse_id,
      }),
    });
    await expect.poll(getSWNotifications).toEqual([
      expect.objectContaining({
        title: 'Grace Hopper',
        body: 'Release checklist',
        tag: `outpost-mail-${secondMsg!.id}`,
      }),
    ]);
    // Confirm firstMsg was only shown once (before click) and NEVER re-shown while focused.
    expect(await getSWHistory()).toEqual([
      { title: 'Ada Lovelace', body: 'Design review notes', tag: `outpost-mail-${firstMsg!.id}` },
      { title: 'Grace Hopper', body: 'Release checklist', tag: `outpost-mail-${secondMsg!.id}` },
    ]);
    expect(await getTabNotifications()).toEqual([]);

    // Admin turns Web Push off -> reloading restores in-tab new-mail notifications cleanly.
    await post(context, origin, '/auth/step-up', { password: admin.password });
    const disableResp = await context.request.patch(origin + '/api/v1/admin/settings', {
      headers: { Origin: origin },
      data: { web_push_enabled: false },
    });
    await expect(disableResp).toBeOK();

    const baselineRead = page.waitForResponse((response) =>
      response.url().includes('/api/v1/mail/messages') && response.url().includes('view=all_inboxes') && response.ok(),
    );
    await page.goto('/drive');
    await baselineRead;

    await fakeMail.deliverMessage({
      from: 'Linus <linus@external.example>',
      subject: 'Fallback tab alert',
      body: 'Arrived while Web Push is turned off.',
      headers: { 'Message-ID': '<e2e-mail-fallback-3@external.example>' },
    });
    await post(context, origin, `/mail/accounts/${mailAccount.id}/sync`);

    await expect.poll(getTabNotifications).toEqual([
      expect.objectContaining({
        title: 'Linus',
        body: 'Fallback tab alert',
      }),
    ]);
  });

  test('closes matching OS notifications live across devices by tag and sweeps stale OS notifications on next app open', async ({
    page,
    context,
    origin,
    fakeMail,
  }) => {
    await post(context, origin, '/auth/setup', admin);
    await context.grantPermissions(['notifications'], { origin });
    await installFakePushManager(page, 'https://nonexistent-e2e.push.services.mozilla.com/wpush/v2/e2e-os-close');

    // Bridge registration.getNotifications() in the page with a controlled fake
    // active notification registry so headless Chromium (which has no OS daemon)
    // still exercises real closeServiceWorkerNotifications + next-open sweep.
    await page.addInitScript(() => {
      type FakeOSNotif = { tag: string; closed: boolean; close: () => void };
      const storeKey = '__outpost_fake_sw_notifs';
      const readTags = (): string[] => {
        try {
          const parsed = JSON.parse(sessionStorage.getItem(storeKey) ?? '[]');
          return Array.isArray(parsed) ? parsed.filter((t): t is string => typeof t === 'string') : [];
        } catch {
          return [];
        }
      };
      const writeTags = (tags: string[]) => {
        sessionStorage.setItem(storeKey, JSON.stringify([...new Set(tags)]));
      };
      const win = window as unknown as {
        __seedFakeSWNotificationTags: (tags: string[]) => void;
        __activeFakeSWNotificationTags: () => string[];
      };
      win.__seedFakeSWNotificationTags = (tags: string[]) => writeTags(tags);
      win.__activeFakeSWNotificationTags = () => readTags();

      if (typeof ServiceWorkerRegistration !== 'undefined') {
        ServiceWorkerRegistration.prototype.getNotifications = async function (filter?: GetNotificationOptions) {
          const tags = readTags().filter((t) => !filter?.tag || t === filter.tag);
          return tags.map((tag): FakeOSNotif => ({
            tag,
            closed: false,
            close() {
              writeTags(readTags().filter((existing) => existing !== tag));
            },
          })) as unknown as Notification[];
        };
      }
    });

    const mailAccount = await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });
    await fakeMail.deliverMessage({
      from: 'Samira <samira@studio.example>',
      subject: 'Read me on device one',
      body: 'Unread initially.',
      headers: { 'Message-ID': '<e2e-os-close-1@studio.example>' },
    });
    await fakeMail.deliverMessage({
      from: 'Grace <grace@studio.example>',
      subject: 'Still unread email',
      body: 'Should remain open after next-open sweep.',
      headers: { 'Message-ID': '<e2e-os-close-2@studio.example>' },
    });
    await post(context, origin, `/mail/accounts/${mailAccount.id}/sync`);

    let readMsgID = '';
    let unreadMsgID = '';
    await expect.poll(async () => {
      const resp = await context.request.get(origin + '/api/v1/mail/messages?view=all_inboxes&limit=20&sort=newest');
      const body = await resp.json() as { items?: Array<{ id: string; subject: string }> };
      readMsgID = body.items?.find((m) => m.subject === 'Read me on device one')?.id ?? '';
      unreadMsgID = body.items?.find((m) => m.subject === 'Still unread email')?.id ?? '';
      return Boolean(readMsgID && unreadMsgID);
    }).toBe(true);

    const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' });
    const event = await post<components['schemas']['CalendarEventDocument']>(context, origin, '/calendar/events', {
      calendar_id: calendar.id,
      summary: 'Standup reminder',
      start: '2027-06-15T10:00:00',
      timezone: 'UTC',
      alarm_offsets: [{ minutes_before: 15 }],
    });
    const task = await post<{ id: string; ref: string }>(context, origin, '/tasks', {
      title: 'Finish quarterly checklist',
      due_date: '2027-06-15',
      due_time: '10:00',
      reminder: { kind: 'minutes_before', offset_minutes: 15 },
    });

    const mailReadTag = `outpost-mail-${readMsgID}`;
    const mailUnreadTag = `outpost-mail-${unreadMsgID}`;
    const calTag = `outpost-calendar-${event.id}`;
    const taskTag = `outpost-task-${task.id}`;

    // Register the real /sw.js so navigator.serviceWorker.getRegistration('/') resolves.
    await page.goto('/settings/notifications');
    await page.locator('#calendar-reminders').getByRole('switch', { name: 'Desktop notifications' }).click();
    await expect(page.locator('[data-testid="push-device-row"][data-current="true"]')).toHaveCount(1);
    await page.evaluate(async () => {
      await navigator.serviceWorker.ready;
    });

    const getActiveTags = () => page.evaluate(() => (window as unknown as { __activeFakeSWNotificationTags: () => string[] }).__activeFakeSWNotificationTags());

    // 1. Live cross-device closing while tab is open on /drive:
    await page.goto('/drive');
    await page.evaluate((tags) => {
      (window as unknown as { __seedFakeSWNotificationTags: (t: string[]) => void }).__seedFakeSWNotificationTags(tags);
    }, [mailReadTag, mailUnreadTag, calTag, taskTag]);
    expect(await getActiveTags()).toEqual([mailReadTag, mailUnreadTag, calTag, taskTag]);

    // Device 1 marks readMsg read -> SSE mail signal closes outpost-mail-<readMsg> live on Device 2.
    const markReadResp = await context.request.patch(origin + `/api/v1/mail/messages/${readMsgID}`, {
      headers: { Origin: origin },
      data: { is_read: true },
    });
    await expect(markReadResp).toBeOK();
    await expect.poll(getActiveTags).toEqual([mailUnreadTag, calTag, taskTag]);

    // Device 1 dismisses Calendar reminder -> SSE notifications signal closes outpost-calendar-<evt> live on Device 2.
    const dismissResp = await context.request.put(origin + '/api/v1/me/notifications/dismissals', {
      headers: { Origin: origin },
      data: {
        items: [{
          item_id: `calendar:${JSON.stringify([event.id, '', '2027-06-15T09:45:00Z'])}`,
          revision: String(Date.parse('2027-06-15T09:45:00Z')),
          notification_tag: calTag,
        }],
      },
    });
    await expect(dismissResp).toBeOK();
    await expect.poll(getActiveTags).toEqual([mailUnreadTag, taskTag]);

    // 2. Next-open sweep when Device 2 had NO open tab:
    // Leave Outpost, complete the task via API, then reopen Outpost -> taskTag is swept while unread mailUnreadTag remains.
    await page.goto('about:blank');
    await post(context, origin, `/tasks/${task.id}/complete`);

    await page.goto('/drive');
    await expect.poll(getActiveTags).toEqual([mailUnreadTag]);
  });

  test('runs next-push sweep via /api/v1/push/notifications/status and uses collapse_id for 404 fallback tags', async ({
    page,
    context,
    origin,
    dataDir,
    fakeMail,
  }) => {
    await post(context, origin, '/auth/setup', admin);
    await context.grantPermissions(['notifications'], { origin });
    await installFakePushManager(page, 'https://nonexistent-e2e.push.services.mozilla.com/wpush/v2/e2e-next-push-sweep');

    const mailAccount = await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });
    await post(context, origin, `/mail/accounts/${mailAccount.id}/sync`);

    const cdp = await context.newCDPSession(page);
    await cdp.send('ServiceWorker.enable');
    let registrationId = '';
    const wantScope = origin + '/';
    const registrationReady = new Promise<string>((resolve) => {
      cdp.on('ServiceWorker.workerRegistrationUpdated', (params) => {
        for (const reg of params.registrations) {
          if (!reg.isDeleted && reg.scopeURL === wantScope) {
            registrationId = reg.registrationId;
            resolve(reg.registrationId);
          }
        }
      });
    });

    const swPromise = context.waitForEvent('serviceworker');
    await page.goto('/settings/notifications');
    const mailSwitch = page.locator('#mail-notifications').getByRole('switch', { name: 'New mail notifications' });
    await mailSwitch.click();
    await expect(mailSwitch).toBeChecked();
    await expect(page.locator('[data-testid="push-device-row"][data-current="true"]')).toHaveCount(1);

    const sw = await swPromise;
    registrationId = registrationId || await registrationReady;
    await page.evaluate(async () => {
      await navigator.serviceWorker.ready;
    });

    // Instrument both showNotification and getNotifications in the SW so
    // /sw.js's real next-push sweep sees active notifications and closes resolved ones.
    await sw.evaluate(() => {
      type CapturedNotification = { title: string; body: string; tag: string; data: unknown; closed: boolean; close: () => void };
      const swGlobal = self as unknown as {
        registration: ServiceWorkerRegistration;
        __shownNotifications: CapturedNotification[];
      };
      swGlobal.__shownNotifications = [];
      const origShow = swGlobal.registration.showNotification.bind(swGlobal.registration);
      swGlobal.registration.showNotification = async (title: string, options?: NotificationOptions) => {
        const record: CapturedNotification = {
          title,
          body: options?.body ?? '',
          tag: options?.tag ?? '',
          data: options?.data ?? null,
          closed: false,
          close() {
            record.closed = true;
            swGlobal.__shownNotifications = swGlobal.__shownNotifications.filter((n) => n !== record);
          },
        };
        if (record.tag) {
          swGlobal.__shownNotifications = swGlobal.__shownNotifications.filter((n) => n.tag !== record.tag);
        }
        swGlobal.__shownNotifications.push(record);
        try {
          await origShow(title, options);
        } catch {
          // Expected in headless shell without a native notification daemon.
        }
      };
      swGlobal.registration.getNotifications = async (filter?: GetNotificationOptions) => {
        return swGlobal.__shownNotifications.filter(
          (n) => !n.closed && (!filter?.tag || n.tag === filter.tag),
        ) as unknown as Notification[];
      };
    });

    const getSWNotifications = () => sw.evaluate(() => {
      const swGlobal = self as unknown as {
        __shownNotifications: Array<{ title: string; body: string; tag: string; data: unknown }>;
      };
      return swGlobal.__shownNotifications.map(({ title, body, tag, data }) => ({ title, body, tag, data }));
    });

    const findMessageBySubject = async (subject: string) => {
      const resp = await context.request.get(origin + '/api/v1/mail/messages?view=all_inboxes&limit=20&sort=newest');
      await expect(resp).toBeOK();
      const body = await resp.json() as { items?: Array<{ id: string; subject: string }> };
      return body.items?.find((m) => m.subject === subject);
    };

    // Deliver two unread emails so the server allocates random push references for both.
    await page.goto('/drive');
    await fakeMail.deliverMessage({
      from: 'Samira <samira@external.example>',
      subject: 'Will be read before next push',
      body: 'Read on another device.',
      headers: { 'Message-ID': '<e2e-sweep-1@external.example>' },
    });
    await fakeMail.deliverMessage({
      from: 'Grace <grace@external.example>',
      subject: 'Stays unread across sweep',
      body: 'Remains unread.',
      headers: { 'Message-ID': '<e2e-sweep-2@external.example>' },
    });
    await post(context, origin, `/mail/accounts/${mailAccount.id}/sync`);

    let readMsg: { id: string; subject: string } | undefined;
    let unreadMsg: { id: string; subject: string } | undefined;
    await expect.poll(async () => {
      readMsg = await findMessageBySubject('Will be read before next push');
      unreadMsg = await findMessageBySubject('Stays unread across sweep');
      return Boolean(readMsg && unreadMsg);
    }).toBe(true);

    let ref1: { reference: string; collapse_id: string } | null = null;
    let ref2: { reference: string; collapse_id: string } | null = null;
    await expect.poll(() => {
      ref1 = readPushNotificationRef(dataDir, readMsg!.id);
      ref2 = readPushNotificationRef(dataDir, unreadMsg!.id);
      return Boolean(ref1 && ref2);
    }).toBe(true);

    await cdp.send('ServiceWorker.deliverPushMessage', {
      origin,
      registrationId,
      data: JSON.stringify({ type: 'mail', reference: ref1!.reference, collapse_id: ref1!.collapse_id }),
    });
    await cdp.send('ServiceWorker.deliverPushMessage', {
      origin,
      registrationId,
      data: JSON.stringify({ type: 'mail', reference: ref2!.reference, collapse_id: ref2!.collapse_id }),
    });
    await expect.poll(async () => (await getSWNotifications()).map((n) => n.body).sort()).toEqual([
      'Stays unread across sweep',
      'Will be read before next push',
    ]);

    // Close the Outpost tab, mark the first email read on another device, and trigger a third push.
    await page.goto('about:blank');
    const markReadResp = await context.request.patch(origin + `/api/v1/mail/messages/${readMsg!.id}`, {
      headers: { Origin: origin },
      data: { is_read: true },
    });
    await expect(markReadResp).toBeOK();

    await fakeMail.deliverMessage({
      from: 'Ada <ada@external.example>',
      subject: 'Triggers next-push sweep',
      body: 'Sweeps resolved notifications.',
      headers: { 'Message-ID': '<e2e-sweep-3@external.example>' },
    });
    await post(context, origin, `/mail/accounts/${mailAccount.id}/sync`);

    let thirdMsg: { id: string; subject: string } | undefined;
    await expect.poll(async () => {
      thirdMsg = await findMessageBySubject('Triggers next-push sweep');
      return Boolean(thirdMsg);
    }).toBe(true);

    let ref3: { reference: string; collapse_id: string } | null = null;
    await expect.poll(() => {
      ref3 = readPushNotificationRef(dataDir, thirdMsg!.id);
      return Boolean(ref3);
    }).toBe(true);

    await cdp.send('ServiceWorker.deliverPushMessage', {
      origin,
      registrationId,
      data: JSON.stringify({ type: 'mail', reference: ref3!.reference, collapse_id: ref3!.collapse_id }),
    });

    // Next-push sweep closes ref1 (marked read) while retaining ref2 (unread) and ref3 (new).
    await expect.poll(async () => (await getSWNotifications()).map((n) => n.body).sort()).toEqual([
      'Stays unread across sweep',
      'Triggers next-push sweep',
    ]);

    // Unknown prf_... (404) shows "Open Outpost to view." under outpost-fallback-<collapse_id>, never "Sign in to view.".
    const unknownRef = 'prf_AAAAAAAAAAAAAAAAAAAAAAAA';
    const fallbackCollapseID = 'op_BBBBBBBBBBBBBBBBBBBBBBBB';
    await cdp.send('ServiceWorker.deliverPushMessage', {
      origin,
      registrationId,
      data: JSON.stringify({ type: 'mail', reference: unknownRef, collapse_id: fallbackCollapseID }),
    });
    await expect.poll(getSWNotifications).toContainEqual(
      expect.objectContaining({
        title: 'New mail',
        body: 'Open Outpost to view.',
        tag: `outpost-fallback-${fallbackCollapseID}`,
        data: expect.objectContaining({
          url: '/mail',
          reference: unknownRef,
          collapse_id: fallbackCollapseID,
        }),
      }),
    );
  });
});

type FakePushRecordedChallenge = {
  device_token?: string;
  body?: {
    challenge_nonce?: string;
    instance_id_hash?: string;
    message?: {
      data?: {
        challenge_nonce?: string;
        instance_id_hash?: string;
      };
    };
  };
};

async function registerVerifiedMobilePushDevice(
  context: BrowserContext,
  origin: string,
  pushRelay: PushRelayServer,
  input: {
    platform: 'ios' | 'android';
    deviceLabel: string;
    deviceToken: string;
    osNotificationsEnabled?: boolean;
  },
): Promise<{ id: string }> {
  const pairingResp = await context.request.post(origin + '/api/v1/me/security/mobile-pairing', {
    headers: { Origin: origin },
  });
  await expect(pairingResp).toBeOK();
  const pairing = (await pairingResp.json()) as { code: string };

  const exchangeResp = await context.request.post(origin + '/api/v1/auth/mobile-pairing/exchange', {
    data: {
      code: pairing.code,
      device_name: input.deviceLabel,
      device_platform: input.platform,
      app_version: '1.0.0',
      mobile_protocol_revision: 1,
    },
  });
  await expect(exchangeResp).toBeOK();
  const tokens = (await exchangeResp.json()) as { access_token: string };

  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const pubKeyB64URL = (publicKey.export({ type: 'spki', format: 'der' }) as Buffer).toString('base64url');
  const appID = 'com.tumbleweedlabs.outpost';
  const tokenHash = createHash('sha256').update(input.deviceToken).digest('hex');
  const regPayload = Buffer.from(`outpost-push-register-v1\n${input.platform}\n${tokenHash}\n${appID}\n1`);
  const regSig = sign('sha256', regPayload, privateKey).toString('base64url');

  const regResp = await context.request.post(origin + '/api/v1/push/mobile/devices', {
    headers: { Authorization: `Bearer ${tokens.access_token}` },
    data: {
      platform: input.platform,
      device_token: input.deviceToken,
      app_id: appID,
      ...(input.platform === 'ios' ? { apns_environment: 'production' } : {}),
      device_label: input.deviceLabel,
      device_public_key_alg: 'ES256',
      device_public_key: pubKeyB64URL,
      key_counter: 1,
      device_signature: regSig,
      ...(input.osNotificationsEnabled === undefined ? {} : { os_notifications_enabled: input.osNotificationsEnabled }),
      timezone: 'UTC',
    },
  });
  await expect(regResp).toBeOK();
  const registered = (await regResp.json()) as { device: { id: string } };

  const service = input.platform === 'ios' ? 'apns' : 'fcm';
  let nonce = '';
  let instanceIDHash = '';
  await expect.poll(async () => {
    const reqs = (await pushRelay.fakePushRequests(service)) as FakePushRecordedChallenge[];
    const match = [...reqs].reverse().find((r) => r.device_token === input.deviceToken);
    nonce = match?.body?.challenge_nonce ?? match?.body?.message?.data?.challenge_nonce ?? '';
    instanceIDHash = match?.body?.instance_id_hash ?? match?.body?.message?.data?.instance_id_hash ?? '';
    return Boolean(nonce && instanceIDHash);
  }).toBe(true);

  const verifyPayload = Buffer.from(`outpost-push-challenge-v1\n${nonce}\n${tokenHash}\n${instanceIDHash}`);
  const verifySig = sign('sha256', verifyPayload, privateKey).toString('base64url');
  const verifyResp = await context.request.post(origin + `/api/v1/push/mobile/devices/${registered.device.id}/verify`, {
    headers: { Authorization: `Bearer ${tokens.access_token}` },
    data: {
      challenge_nonce: nonce,
      device_public_key_alg: 'ES256',
      device_public_key: pubKeyB64URL,
      device_signature: verifySig,
    },
  });
  await expect(verifyResp).toBeOK();
  return { id: registered.device.id };
}

function setMobileDeviceLastPushAt(dataDir: string, deviceID: string, timestamp: string) {
  const database = new DatabaseSync(join(dataDir, 'outpost.db'));
  try {
    database.exec('PRAGMA busy_timeout = 5000');
    database
      .prepare('UPDATE mobile_push_devices SET created_at = ?, last_push_at = ?, last_seen_at = ? WHERE id = ?')
      .run('2026-12-01T10:00:00Z', timestamp, timestamp, deviceID);
  } finally {
    database.close();
  }
}

function setMobileDeviceRegistrationState(
  dataDir: string,
  deviceID: string,
  state: 'pending' | 'active' | 'needs_reregister',
) {
  const database = new DatabaseSync(join(dataDir, 'outpost.db'));
  try {
    database.exec('PRAGMA busy_timeout = 5000');
    database
      .prepare('UPDATE mobile_push_devices SET registration_state = ? WHERE id = ?')
      .run(state, deviceID);
  } finally {
    database.close();
  }
}

test.describe('Unified push devices', () => {
  test.use({ preSeedAdmin: true, pushRelayEnabled: true, serviceWorkers: 'allow' });

  test('lists browsers and mobile devices live with clutter control (>5 + Show all), per-device toggle, removal, updated cross-device copy, and Surface styles/Phone look', async ({
    page,
    context,
    origin,
    dataDir,
    pushRelay,
  }) => {
    await post(context, origin, '/auth/setup', admin);
    await context.grantPermissions(['notifications'], { origin });
    await installFakePushManager(page, 'https://fcm.googleapis.com/fcm/send/e2e-unified-current-browser');

    // Enroll mobile push against the real loopback Push Relay.
    await post(context, origin, '/auth/step-up', { password: admin.password });
    const enrollResp = await context.request.post(origin + '/api/v1/admin/mobile-push/enroll', {
      headers: { Origin: origin },
      data: { contact_email: '' },
    });
    await expect(enrollResp).toBeOK();

    // Register 6 real verified mobile devices across iPhone, iPad, and Android with distinct recency timestamps.
    const mobileSpecs: Array<{
      platform: 'ios' | 'android';
      deviceLabel: string;
      deviceToken: string;
      lastPushAt: string;
      osNotificationsEnabled?: boolean;
    }> = [
      {
        platform: 'ios',
        deviceLabel: 'Work iPhone 16',
        deviceToken: 'apns-e2e-unified-01',
        lastPushAt: '2026-12-20T18:00:00Z',
      },
      {
        platform: 'android',
        deviceLabel: 'Pixel 9 Pro',
        deviceToken: 'fcm-e2e-unified-02',
        lastPushAt: '2026-12-20T17:00:00Z',
      },
      {
        platform: 'ios',
        deviceLabel: 'Studio iPad Air',
        deviceToken: 'apns-e2e-unified-03',
        lastPushAt: '2026-12-20T16:00:00Z',
      },
      {
        platform: 'android',
        deviceLabel: 'Galaxy S24',
        deviceToken: 'fcm-e2e-unified-04',
        lastPushAt: '2026-12-20T15:00:00Z',
        osNotificationsEnabled: false,
      },
      {
        platform: 'ios',
        deviceLabel: 'Backup iPhone',
        deviceToken: 'apns-e2e-unified-05',
        lastPushAt: '2026-12-20T14:00:00Z',
      },
      {
        platform: 'android',
        deviceLabel: 'Oldest Travel Android',
        deviceToken: 'fcm-e2e-unified-06',
        lastPushAt: '2026-12-10T09:00:00Z',
      },
    ];

    const registeredIDs = new Map<string, string>();
    for (const spec of mobileSpecs) {
      const created = await registerVerifiedMobilePushDevice(context, origin, pushRelay!, spec);
      setMobileDeviceLastPushAt(dataDir, created.id, spec.lastPushAt);
      registeredIDs.set(spec.deviceLabel, created.id);
    }
    setMobileDeviceRegistrationState(dataDir, registeredIDs.get('Pixel 9 Pro')!, 'pending');
    setMobileDeviceRegistrationState(dataDir, registeredIDs.get('Studio iPad Air')!, 'needs_reregister');

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/settings/notifications');

    const section = page.getByTestId('push-devices-section');
    await expect(section).toBeVisible();
    await expect(section.getByTestId('push-devices-prototype-preview')).toHaveCount(0);

    // Sign up this browser so "This device" is pinned first alongside the 6 mobile devices (7 total).
    await section.getByRole('button', { name: 'Sign up this browser' }).click();
    const rows = section.getByTestId('push-device-row');
    await expect(rows).toHaveCount(6); // This device + 5 most recently active others

    // Verify updated cross-device copy on all 4 Workspace category switches (no stale desktop-only wording).
    await expect(page.locator('#calendar-reminders')).toContainText('signed-up browsers, phones, and tablets');
    await expect(page.locator('#mail-notifications')).toContainText('signed-up browsers, phones, and tablets when new mail reaches All Inboxes');
    await expect(page.locator('#mail-followup-notifications')).toContainText('signed-up browsers, phones, and tablets when a Mail follow-up reminder becomes due');
    await expect(page.locator('#tasks-notifications')).toContainText('signed-up browsers, phones, and tablets');

    // Pinning + recency order: This device first, then Work iPhone 16 .. Backup iPhone; Oldest Travel Android hidden.
    await expect(rows.nth(0)).toHaveAttribute('data-current', 'true');
    await expect(rows.nth(0)).toContainText('This device');
    await expect(rows.nth(0).getByTestId('push-device-mobile-switch')).toHaveCount(0);
    await expect(rows.nth(0).getByTestId('push-device-pill')).toHaveCount(0);
    await expect(rows.nth(1)).toContainText('Work iPhone 16');
    await expect(rows.nth(1).getByTestId('push-device-kind')).toHaveText('iPhone');
    await expect(rows.nth(1).getByTestId('push-device-pill')).toHaveCount(0);
    await expect(rows.nth(2)).toContainText('Pixel 9 Pro');
    await expect(rows.nth(2).getByTestId('push-device-kind')).toHaveText('Android');
    await expect(rows.nth(2).locator('[data-testid="push-device-pill"][data-pill="pending"][data-tone="warn"]')).toHaveText('Pending');
    await expect(rows.nth(2).getByTestId('push-device-status')).toHaveText('Finishing push setup…');
    await expect(rows.nth(3)).toContainText('Studio iPad Air');
    await expect(rows.nth(3).getByTestId('push-device-kind')).toHaveText('iPad');
    await expect(rows.nth(3).locator('[data-testid="push-device-pill"][data-pill="needs_reregister"][data-tone="err"]')).toHaveText('Needs re-register');
    await expect(rows.nth(3).getByTestId('push-device-status')).toHaveText('Reconnects next time app opens');
    await expect(rows.nth(4)).toContainText('Galaxy S24');
    await expect(rows.nth(4).locator('[data-testid="push-device-pill"][data-pill="system_alerts_off"][data-tone="warn"]')).toHaveText('System alerts off');
    await expect(rows.nth(4).getByTestId('push-device-status')).toContainText('System notifications turned off on device');
    await expect(section).not.toContainText('Oldest Travel Android');

    // Clutter control: Show all (7) reveals the hidden 6th mobile device, and Show fewer collapses back.
    const showAllBtn = section.getByTestId('push-devices-show-all');
    await expect(showAllBtn).toHaveText('Show all (7)');
    await expect(showAllBtn).toHaveAttribute('aria-expanded', 'false');

    await showAllBtn.click();
    await expect(rows).toHaveCount(7);
    await expect(showAllBtn).toHaveText('Show fewer');
    await expect(showAllBtn).toHaveAttribute('aria-expanded', 'true');
    await expect(rows.nth(6)).toContainText('Oldest Travel Android');

    // Single Phone look (<768px): data-surface="phone", zero horizontal overflow, >=44px touch targets.
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator('html')).toHaveAttribute('data-surface', 'phone');
    const phoneMetrics = await page.evaluate(() => {
      const removeBtn = document.querySelector('[data-testid="push-device-remove-button"]');
      const toggleBtn = document.querySelector('[data-testid="push-devices-show-all"]');
      return {
        overflow: document.documentElement.scrollWidth - window.innerWidth,
        removeHeight: removeBtn ? removeBtn.getBoundingClientRect().height : 0,
        toggleHeight: toggleBtn ? toggleBtn.getBoundingClientRect().height : 0,
      };
    });
    expect(phoneMetrics.overflow, 'phone overflow').toBeLessThanOrEqual(1);
    expect(phoneMetrics.removeHeight).toBeGreaterThanOrEqual(44);
    expect(phoneMetrics.toggleHeight).toBeGreaterThanOrEqual(44);

    await page.setViewportSize({ width: 1440, height: 900 });
    await showAllBtn.click();
    await expect(rows).toHaveCount(6);

    // Per-device mobile push toggle persists via PATCH /api/v1/push/mobile/devices/{id}.
    const iphoneRow = section.locator(`[data-device-id="${registeredIDs.get('Work iPhone 16')}"]`);
    const iphoneSwitch = iphoneRow.getByTestId('push-device-mobile-switch');
    await expect(iphoneSwitch).toBeChecked();

    const patchOff = page.waitForResponse(
      (res) => res.url().includes(`/api/v1/push/mobile/devices/${registeredIDs.get('Work iPhone 16')}`) && res.request().method() === 'PATCH' && res.ok(),
    );
    await iphoneSwitch.click();
    await patchOff;
    await expect(iphoneSwitch).not.toBeChecked();
    await expect(iphoneRow).toHaveAttribute('data-paused', 'true');
    await expect(iphoneRow.locator('[data-testid="push-device-pill"][data-pill="paused"][data-tone="muted"]')).toHaveText('Paused');
    await expect(iphoneRow.getByTestId('push-device-status')).toHaveText('Notifications paused');

    // Pausing a device with System alerts off renders BOTH pills independently without Paused masking the warning.
    const galaxyRow = section.locator(`[data-device-id="${registeredIDs.get('Galaxy S24')}"]`);
    const patchGalaxyOff = page.waitForResponse(
      (res) => res.url().includes(`/api/v1/push/mobile/devices/${registeredIDs.get('Galaxy S24')}`) && res.request().method() === 'PATCH' && res.ok(),
    );
    await galaxyRow.getByTestId('push-device-mobile-switch').click();
    await patchGalaxyOff;
    await expect(galaxyRow.locator('[data-testid="push-device-pill"][data-pill="system_alerts_off"][data-tone="warn"]')).toHaveText('System alerts off');
    await expect(galaxyRow.locator('[data-testid="push-device-pill"][data-pill="paused"][data-tone="muted"]')).toHaveText('Paused');
    await expect(galaxyRow.getByTestId('push-device-status')).toContainText('System notifications turned off on device');

    await page.reload();
    await expect(iphoneRow.getByTestId('push-device-mobile-switch')).not.toBeChecked();
    await expect(iphoneRow.locator('[data-testid="push-device-pill"][data-pill="paused"][data-tone="muted"]')).toHaveText('Paused');
    await expect(iphoneRow.getByTestId('push-device-status')).toHaveText('Notifications paused');
    await expect(galaxyRow.locator('[data-testid="push-device-pill"][data-pill="system_alerts_off"][data-tone="warn"]')).toHaveText('System alerts off');
    await expect(galaxyRow.locator('[data-testid="push-device-pill"][data-pill="paused"][data-tone="muted"]')).toHaveText('Paused');

    const patchGalaxyOn = page.waitForResponse(
      (res) => res.url().includes(`/api/v1/push/mobile/devices/${registeredIDs.get('Galaxy S24')}`) && res.request().method() === 'PATCH' && res.ok(),
    );
    await galaxyRow.getByTestId('push-device-mobile-switch').click();
    await patchGalaxyOn;
    await expect(galaxyRow.locator('[data-testid="push-device-pill"][data-pill="paused"]')).toHaveCount(0);
    await expect(galaxyRow.locator('[data-testid="push-device-pill"][data-pill="system_alerts_off"][data-tone="warn"]')).toHaveText('System alerts off');

    const patchOn = page.waitForResponse(
      (res) => res.url().includes(`/api/v1/push/mobile/devices/${registeredIDs.get('Work iPhone 16')}`) && res.request().method() === 'PATCH' && res.ok(),
    );
    await iphoneRow.getByTestId('push-device-mobile-switch').click();
    await patchOn;
    await expect(iphoneRow.getByTestId('push-device-mobile-switch')).toBeChecked();
    await expect(iphoneRow.getByTestId('push-device-pill')).toHaveCount(0);
    await expect(iphoneRow.getByTestId('push-device-status')).toHaveCount(0);

    // Removing one mobile device drops non-current count from 6 to 5 -> Show all disappears cleanly and persists across reload.
    await showAllBtn.click();
    await expect(rows).toHaveCount(7);
    const oldestID = registeredIDs.get('Oldest Travel Android')!;
    const deleteMobile = page.waitForResponse(
      (res) => res.url().includes(`/api/v1/push/mobile/devices/${oldestID}`) && res.request().method() === 'DELETE' && res.status() === 204,
    );
    await section.getByRole('button', { name: 'Remove Oldest Travel Android' }).click();
    await deleteMobile;
    await expect(rows).toHaveCount(6);
    await expect(section.getByTestId('push-devices-show-all')).toHaveCount(0);
    await expect(section).not.toContainText('Oldest Travel Android');

    // Removing This device (browser) calls DELETE /api/v1/push/subscriptions/{id} and persists across reload.
    const deleteBrowser = page.waitForResponse(
      (res) => res.url().includes('/api/v1/push/subscriptions/') && res.request().method() === 'DELETE' && res.status() === 204,
    );
    await section.locator('[data-testid="push-device-row"][data-current="true"]').getByTestId('push-device-remove-button').click();
    await deleteBrowser;
    await expect(section.locator('[data-testid="push-device-row"][data-current="true"]')).toHaveCount(0);
    await expect(rows).toHaveCount(5);

    await page.reload();
    await expect(rows).toHaveCount(5);
    await expect(section).not.toContainText('Oldest Travel Android');
    await expect(section.locator('[data-testid="push-device-row"][data-current="true"]')).toHaveCount(0);

    // Even when this browser blocks notifications, shared Workspace category switches stay enabled and save for phones & tablets.
    await page.evaluate(() => {
      sessionStorage.setItem('__outpost_test_notif_perm', 'denied');
    });
    await page.reload();
    const calSwitch = page.locator('#calendar-reminders').getByRole('switch', { name: 'Desktop notifications' });
    await expect(calSwitch).toBeEnabled();
    await expect(calSwitch).not.toBeChecked();
    await expect(calSwitch).toHaveAccessibleDescription(/Phones and tablets still follow this setting/);
    const prefPatch = page.waitForResponse(
      (res) => res.url().endsWith('/api/v1/me/preferences') && res.request().method() === 'PATCH' && res.ok(),
    );
    await calSwitch.click();
    await prefPatch;
    await expect(calSwitch).toBeChecked();
  });
});
