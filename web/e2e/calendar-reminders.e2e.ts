import type { Page } from '@playwright/test';
import { expect, post, test } from './instance';
import type { components } from '../src/api/schema';

test.use({ preSeedAdmin: true });

const admin = { email: 'admin@example.test', password: 'outpost smoke admin password' };

type TestNotification = EventTarget & { title: string };

declare global {
  interface Window {
    reminderTest: {
      permissionRequests: number;
      notifications: TestNotification[];
    };
  }
}

async function fakeDesktopNotifications(page: Page, result: 'granted' | 'denied' | 'unsupported') {
  await page.addInitScript((answer) => {
    window.reminderTest = { permissionRequests: 0, notifications: [] };
    class TestNotification extends EventTarget {
      static permission = sessionStorage.getItem('outpost.test.notifications.permission') ?? 'default';
      static requestPermission() {
        window.reminderTest.permissionRequests++;
        this.permission = answer;
        sessionStorage.setItem('outpost.test.notifications.permission', answer);
        return Promise.resolve(answer);
      }

      constructor(public title: string) {
        super();
        window.reminderTest.notifications.push(this);
      }

      onclick: ((event: Event) => void) | null = null;
      close() {
        this.dispatchEvent(new Event('close'));
      }
    }
    Object.defineProperty(window, 'Notification', {
      value: answer === 'unsupported' ? undefined : TestNotification,
      configurable: true,
    });
  }, result);
}

function notificationCounts(page: Page) {
  return page.evaluate(() => ({
    prompts: window.reminderTest.permissionRequests,
    alerts: window.reminderTest.notifications.map(({ title }) => title),
  }));
}

function reminderPoll(page: Page) {
  return page.waitForResponse((response) => response.url().includes('/api/v1/calendar/reminders?') && response.ok());
}

async function advanceToReminder(page: Page, milliseconds: number) {
  await page.clock.fastForward(milliseconds);
  // Playwright fast-forward fires each existing timer once. Run a full poll
  // period afterward in case the query had not yet scheduled its next timer.
  await page.clock.runFor(16_000);
}

test('edits Calendar alarms and links recurring toasts and desktop notifications to the due occurrence', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' });
  const series = await post<components['schemas']['CalendarEventDocument']>(context, origin, '/calendar/events', {
    calendar_id: calendar.id, summary: 'Studio reminder', start: '2027-03-09T10:00:00',
    timezone: 'UTC', recurrence: { frequency: 'daily', count: 4 },
  });
  await fakeDesktopNotifications(page, 'granted');
  await page.clock.install({ time: new Date('2027-03-10T09:44:00Z') });

  await page.goto('/calendar?view=agenda&date=2027-03-09');
  await page.getByRole('button', { name: series.summary, exact: true }).first().click();
  await page.getByRole('button', { name: 'Edit event' }).click();
  const scope = page.getByRole('dialog', { name: 'Edit recurring event' });
  await scope.getByRole('radio', { name: 'Entire series' }).check();
  await scope.getByRole('button', { name: 'Continue' }).click();
  const editor = page.getByRole('dialog', { name: 'Edit series' });
  await editor.getByRole('button', { name: 'Add reminder' }).click();
  await editor.getByLabel('Before start (reminder 1)').fill('10');
  await editor.getByRole('button', { name: 'Add reminder' }).click();
  await editor.getByRole('button', { name: 'Remove reminder 1' }).click();
  await expect(editor.getByLabel('Before start (reminder 1)')).toHaveValue('15');
  await expect(editor.getByLabel('Unit (reminder 1)')).toHaveValue('minutes');
  await editor.getByRole('button', { name: 'Save series' }).click();
  await expect(editor).toBeHidden();
  const saved = await page.request.get('/api/v1/calendar/events/' + series.id);
  await expect(saved).toBeOK();
  expect(await saved.json()).toMatchObject({ alarm_offsets: [{ position: 1, minutes_before: 15 }] });

  const initialPoll = reminderPoll(page);
  await page.goto('/settings/notifications');
  await initialPoll;
  await expect(page.getByRole('switch', { name: 'Desktop notifications' })).not.toBeChecked();
  const reminderTray = page.getByRole('region', { name: 'Due Calendar reminders' });
  await expect(reminderTray).toBeHidden();
  await advanceToReminder(page, 75_000);
  await expect(reminderTray.getByRole('link', { name: series.summary })).toBeVisible();
  const desktop = page.viewportSize()!;
  const trayBox = (await reminderTray.boundingBox())!;
  expect(Math.abs((trayBox.x + trayBox.width / 2) - desktop.width / 2)).toBeLessThanOrEqual(2);
  expect(trayBox.y + trayBox.height).toBeLessThanOrEqual(desktop.height);
  expect(desktop.height - (trayBox.y + trayBox.height)).toBeLessThanOrEqual(32);
  expect(await notificationCounts(page)).toEqual({ prompts: 0, alerts: [] });
  // A pending reminder beyond the usual two-minute overlap survives reload.
  await page.clock.fastForward(180_000);
  const reloadPoll = reminderPoll(page);
  await page.reload();
  await reloadPoll;
  await expect(reminderTray.getByRole('link', { name: series.summary })).toBeVisible();
  expect(await notificationCounts(page)).toEqual({ prompts: 0, alerts: [] });
  await reminderTray.getByRole('link', { name: series.summary }).click();
  const details = page.getByRole('dialog', { name: series.summary });
  await expect(details.locator('time').first()).toHaveAttribute('datetime', '2027-03-10T10:00:00Z');
  await details.getByRole('button', { name: 'Close' }).click();
  await expect(details).toBeHidden();

  await page.goto('/settings/notifications');
  const desktopSwitch = page.getByRole('region', { name: 'Calendar', exact: true }).getByRole('switch', { name: 'Desktop notifications' });
  await desktopSwitch.click();
  await expect(desktopSwitch).toBeChecked();
  expect(await notificationCounts(page)).toEqual({ prompts: 1, alerts: [] });
  await expect(reminderTray).toBeHidden();
  await page.getByRole('navigation', { name: 'Workspace' }).getByRole('link', { name: 'Calendar', exact: true }).click();
  // Advance to the next reminder while the Workspace stays open.
  await advanceToReminder(page, 86_400_000);
  await expect(reminderTray.getByRole('link', { name: series.summary })).toBeVisible();
  expect(await notificationCounts(page)).toEqual({ prompts: 1, alerts: [series.summary] });
  const clickDesktop = () => page.evaluate(() => {
    const notification = window.reminderTest.notifications[0]!;
    (notification as Notification).onclick?.call(notification as Notification, new Event('click', { cancelable: true }));
  });
  await page.getByRole('button', { name: 'New event', exact: true }).click();
  const draft = page.getByRole('dialog', { name: 'New event' });
  await draft.getByLabel('Event title').fill('Unsaved draft');
  await clickDesktop();
  await expect(draft.getByLabel('Event title')).toHaveValue('Unsaved draft');
  await draft.getByRole('button', { name: 'Cancel' }).click();
  await expect(reminderTray.getByRole('link', { name: series.summary })).toBeVisible();
  await clickDesktop();
  await expect(details.locator('time').first()).toHaveAttribute('datetime', '2027-03-11T10:00:00Z');
  await details.getByRole('button', { name: 'Close' }).click();
  await expect(details).toBeHidden();

  const fetchedReminders = reminderPoll(page);
  await page.reload();
  await fetchedReminders;
  await expect(reminderTray).toBeHidden();
  expect(await notificationCounts(page)).toEqual({ prompts: 0, alerts: [] });
  await page.goto('/settings/notifications');
  await expect(desktopSwitch).toBeChecked();
  await desktopSwitch.click();
  await expect(desktopSwitch).not.toBeChecked();
  await expect(page.getByRole('region', { name: 'Calendar', exact: true }).getByRole('status')).toHaveText('Saved');
  await page.reload();
  await expect(desktopSwitch).not.toBeChecked();
  expect(await notificationCounts(page)).toEqual({ prompts: 0, alerts: [] });
});

for (const permission of ['denied', 'unsupported'] as const) {
  test('keeps Calendar toasts available with desktop notifications ' + permission, async ({ page, context, origin }) => {
    await post(context, origin, '/auth/setup', admin);
    const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' });
    await post(context, origin, '/calendar/events', {
      calendar_id: calendar.id, summary: 'Water the plants', start: '2027-03-10T10:00:00', timezone: 'UTC',
      alarm_offsets: [{ minutes_before: 15 }],
    });
    await fakeDesktopNotifications(page, permission);
    await page.clock.install({ time: new Date('2027-03-10T09:44:00Z') });
    const initialPoll = reminderPoll(page);
    await page.goto('/settings/notifications');
    await initialPoll;
    const enable = page.getByRole('switch', { name: 'Desktop notifications' });
    if (permission === 'denied') {
      await enable.click();
      await expect(enable).toHaveAccessibleDescription(/Blocked by the browser\. To allow it/);
    } else {
      await expect(enable).toHaveAccessibleDescription(/can’t show desktop notifications/);
    }
    await expect(enable).toBeDisabled();
    await expect(enable).not.toBeChecked();
    await advanceToReminder(page, 75_000);
    const tray = page.getByRole('region', { name: 'Due Calendar reminders' });
    await expect(tray.getByRole('link', { name: 'Water the plants' })).toBeVisible();
    expect(await notificationCounts(page)).toEqual({ prompts: permission === 'denied' ? 1 : 0, alerts: [] });
    await tray.getByRole('button', { name: 'Dismiss reminder for Water the plants' }).click();
    await expect(tray).toBeHidden();
  });
}

test('positions Calendar reminder tray bottom-center across desktop, Workbench, and phone viewports', async ({
  page,
  context,
  origin,
}) => {
  await post(context, origin, '/auth/setup', admin);
  const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' });
  await post(context, origin, '/calendar/events', {
    calendar_id: calendar.id,
    summary: 'Center aligned alarm',
    start: '2027-03-10T10:00:00',
    timezone: 'UTC',
    alarm_offsets: [{ minutes_before: 15 }],
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.clock.install({ time: new Date('2027-03-10T09:44:00Z') });
  const initialPoll = reminderPoll(page);
  await page.goto('/drive');
  await initialPoll;

  const tray = page.getByRole('region', { name: 'Due Calendar reminders' });
  await advanceToReminder(page, 75_000);
  await expect(tray.getByRole('link', { name: 'Center aligned alarm' })).toBeVisible();

  const desktopBox = (await tray.boundingBox())!;
  expect(Math.abs((desktopBox.x + desktopBox.width / 2) - 720)).toBeLessThanOrEqual(2);
  expect(desktopBox.y + desktopBox.height).toBeLessThanOrEqual(900);
  expect(900 - (desktopBox.y + desktopBox.height)).toBeLessThanOrEqual(32);

  // Opening Workbench shifts the tray left so it stays centered in the remaining space.
  await page.getByTestId('workbench-toggle').click();
  await expect.poll(async () => {
    const offset = await page.evaluate(() => Number.parseFloat(
      getComputedStyle(document.documentElement).getPropertyValue('--workbench-offset') || '0',
    ));
    const box = await tray.boundingBox();
    if (!box || offset <= 0) return false;
    const expectedCenter = (1440 - offset) / 2;
    return Math.abs((box.x + box.width / 2) - expectedCenter) <= 2 && box.x + box.width <= 1440 - offset;
  }).toBe(true);
  await page.getByTestId('workbench-toggle').click();

  // On phone the tray stays centered and clears the bottom tab bar.
  const phone = { width: 390, height: 844 };
  await page.setViewportSize(phone);
  const tabBar = page.getByRole('navigation', { name: 'Workspace navigation' });
  await expect(tabBar).toBeVisible();
  await expect.poll(async () => {
    const [tabBox, box] = await Promise.all([tabBar.boundingBox(), tray.boundingBox()]);
    if (!tabBox || !box) return false;
    return (
      Math.abs((box.x + box.width / 2) - phone.width / 2) <= 2
      && box.x >= 0
      && box.x + box.width <= phone.width
      && box.y + box.height <= tabBox.y
    );
  }).toBe(true);
});

async function installFakePushManagerAndTabSpy(page: Page, endpoint: string) {
  await page.addInitScript(({ subEndpoint }) => {
    const decodeB64URL = (s: string) => {
      const pad = '='.repeat((4 - (s.length % 4)) % 4);
      const raw = atob((s + pad).replace(/-/g, '+').replace(/_/g, '/'));
      const out = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
      return out.buffer;
    };
    const p256dhBuf = decodeB64URL('BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4');
    const authBuf = decodeB64URL('BTBZMqHH6r4Tts7J_aSIgg');

    const permKey = '__outpost_cal_push_perm';
    const win = window as unknown as {
      __tabNotifications: Array<{ title: string; body: string; tag: string }>;
      __swTargetChecks: number;
      __closedSWTags: string[];
    };
    win.__tabNotifications = [];
    win.__swTargetChecks = 0;
    win.__closedSWTags = [];

    if (typeof ServiceWorkerRegistration !== 'undefined') {
      const origGetNotifications = ServiceWorkerRegistration.prototype.getNotifications;
      ServiceWorkerRegistration.prototype.getNotifications = async function (filter?: GetNotificationOptions) {
        const native = await origGetNotifications.call(this, filter).catch(() => [] as Notification[]);
        if (native.length > 0) {
          for (const item of native) {
            const origClose = item.close.bind(item);
            item.close = () => {
              if (item.tag) win.__closedSWTags.push(item.tag);
              origClose();
            };
          }
          return native;
        }
        if (filter?.tag) {
          const tag = filter.tag;
          return [{
            tag,
            close() {
              win.__closedSWTags.push(tag);
            },
          } as unknown as Notification];
        }
        return [];
      };
    }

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
        onclose: null,
        close() {},
      };
    } as unknown as typeof Notification;
    Object.defineProperty(Wrapped, 'permission', {
      configurable: true,
      get: () => (sessionStorage.getItem(permKey) as NotificationPermission | null) ?? 'default',
    });
    Wrapped.requestPermission = async () => {
      sessionStorage.setItem(permKey, 'granted');
      return 'granted';
    };
    Object.defineProperty(window, 'Notification', {
      configurable: true,
      writable: true,
      value: Wrapped,
    });

    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.addEventListener('message', (event) => {
        const data = event.data as { type?: string } | null;
        if (data?.type === 'outpost:check-open-target') {
          win.__swTargetChecks++;
        }
      });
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

test.describe('Calendar reminder Web Push', () => {
  test.use({ serviceWorkers: 'allow' });

  test('suppresses duplicate desktop and push notifications alongside visible toasts or open events, opens event on click, and falls back when Web Push is off', async ({
    page,
    context,
    origin,
  }) => {
    await post(context, origin, '/auth/setup', admin);
    await context.grantPermissions(['notifications'], { origin });
    await installFakePushManagerAndTabSpy(page, 'https://nonexistent-e2e.push.services.mozilla.com/wpush/v2/e2e-cal-push');

    const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' });
    const series = await post<components['schemas']['CalendarEventDocument']>(context, origin, '/calendar/events', {
      calendar_id: calendar.id,
      summary: 'Weekly Design Sync',
      start: '2027-03-10T10:00:00',
      timezone: 'UTC',
      recurrence: { frequency: 'daily', count: 3 },
      alarm_offsets: [{ minutes_before: 15 }],
    });

    await page.clock.install({ time: new Date('2027-03-10T09:44:00Z') });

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
    const initialPoll = reminderPoll(page);
    await page.goto('/settings/notifications');
    await initialPoll;

    const calSwitch = page.locator('#calendar-reminders').getByRole('switch', { name: 'Desktop notifications' });
    await calSwitch.click();
    await expect(calSwitch).toBeChecked();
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
    });

    const getSWNotifications = () => sw.evaluate(() => {
      const swGlobal = self as unknown as {
        __shownNotifications: Array<{ title: string; body: string; tag: string; data: unknown }>;
      };
      return swGlobal.__shownNotifications.map(({ title, body, tag, data }) => ({ title, body, tag, data }));
    });
    const getTabNotifications = () => page.evaluate(() => {
      return (window as unknown as { __tabNotifications: Array<{ title: string; body: string; tag: string }> }).__tabNotifications;
    });
    const getSWTargetChecks = () => page.evaluate(() => {
      return (window as unknown as { __swTargetChecks: number }).__swTargetChecks;
    });
    const getClosedSWTags = () => page.evaluate(() => {
      return (window as unknown as { __closedSWTags: string[] }).__closedSWTags;
    });

    // 1. Push arrives BEFORE the tab's 15s poll: SW displays the notification,
    //    then when the focused tab's poll renders the live toast for the same
    //    occurrence, zero in-tab `new Notification(...)` popups fire AND the
    //    tab closes the matching SW notification tag so both never stay stacked;
    //    a subsequent push while the toast is visible is skipped by /sw.js.
    await page.bringToFront();
    const expectedTagDay1 = `outpost-calendar-${series.id}-2027-03-10T10:00:00Z`;
    await cdp.send('ServiceWorker.deliverPushMessage', {
      origin,
      registrationId,
      data: JSON.stringify({
        type: 'calendar_reminder',
        id: series.id,
        occurrence: '2027-03-10T10:00:00Z',
      }),
    });
    await expect.poll(getSWNotifications).toEqual([
      expect.objectContaining({
        title: 'Weekly Design Sync',
        tag: expectedTagDay1,
      }),
    ]);

    const tray = page.getByRole('region', { name: 'Due Calendar reminders' });
    await advanceToReminder(page, 75_000);
    await expect(tray.getByRole('link', { name: series.summary })).toBeVisible();
    expect(await getTabNotifications()).toEqual([]);
    await expect.poll(getClosedSWTags).toContain(expectedTagDay1);

    // Clear SW spy store to verify the next push while the toast is visible is skipped.
    await sw.evaluate(() => {
      const swGlobal = self as unknown as { __shownNotifications: Array<{ close: () => void }> };
      for (const n of [...swGlobal.__shownNotifications]) n.close();
    });

    const checksBeforeToastPush = await getSWTargetChecks();
    await cdp.send('ServiceWorker.deliverPushMessage', {
      origin,
      registrationId,
      data: JSON.stringify({
        type: 'calendar_reminder',
        id: series.id,
        occurrence: '2027-03-10T10:00:00Z',
      }),
    });
    await expect.poll(getSWTargetChecks).toBeGreaterThan(checksBeforeToastPush);
    expect(await getSWNotifications()).toEqual([]);

    // 2. Dismiss the in-tab toast and navigate to /drive -> delivering the push
    //    NOW shows the system notification, and clicking it opens the exact
    //    recurring occurrence in Calendar.
    await tray.getByRole('button', { name: 'Dismiss reminder for Weekly Design Sync' }).click();
    await expect(tray).toBeHidden();
    await page.goto('/drive');

    await cdp.send('ServiceWorker.deliverPushMessage', {
      origin,
      registrationId,
      data: JSON.stringify({
        type: 'calendar_reminder',
        id: series.id,
        occurrence: '2027-03-10T10:00:00Z',
      }),
    });
    await expect.poll(getSWNotifications).toEqual([
      expect.objectContaining({
        title: 'Weekly Design Sync',
        body: 'Calendar reminder',
        tag: `outpost-calendar-${series.id}-2027-03-10T10:00:00Z`,
        data: expect.objectContaining({
          type: 'calendar_reminder',
          target_id: series.id,
        }),
      }),
    ]);

    await sw.evaluate(async () => {
      const swGlobal = self as unknown as EventTarget & {
        __shownNotifications: Array<{ title: string; body: string; tag: string; data: unknown; close: () => void }>;
      };
      const [record] = swGlobal.__shownNotifications;
      if (!record) throw new Error('expected an active calendar notification to click');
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

    await expect(page).toHaveURL(new RegExp(`/calendar\\?.*event=${series.id}`));
    const details = page.getByRole('dialog', { name: series.summary });
    await expect(details).toBeVisible();
    await expect(details.locator('time').first()).toHaveAttribute('datetime', '2027-03-10T10:00:00Z');
    await expect.poll(async () => (await getSWNotifications()).length).toBe(0);

    // 3. Close the URL-linked dialog and click the March 10 event directly on the
    //    Calendar view (no ?event= in URL): pushing March 10 is skipped by /sw.js
    //    via EventDialog's open-target registration, while pushing March 11 shows!
    await details.getByRole('button', { name: 'Close' }).click();
    await expect(details).toBeHidden();
    await expect(page).not.toHaveURL(/event=/);

    await page.getByRole('button', { name: series.summary, exact: true }).first().click();
    await expect(details).toBeVisible();
    await page.bringToFront();

    const checksBeforeDialogPush = await getSWTargetChecks();
    await cdp.send('ServiceWorker.deliverPushMessage', {
      origin,
      registrationId,
      data: JSON.stringify({
        type: 'calendar_reminder',
        id: series.id,
        occurrence: '2027-03-10T10:00:00Z',
      }),
    });
    await expect.poll(getSWTargetChecks).toBeGreaterThan(checksBeforeDialogPush);
    expect(await getSWNotifications()).toEqual([]);

    await cdp.send('ServiceWorker.deliverPushMessage', {
      origin,
      registrationId,
      data: JSON.stringify({
        type: 'calendar_reminder',
        id: series.id,
        occurrence: '2027-03-11T10:00:00Z',
      }),
    });
    await expect.poll(getSWNotifications).toEqual([
      expect.objectContaining({
        title: 'Weekly Design Sync',
        body: 'Calendar reminder',
        tag: `outpost-calendar-${series.id}-2027-03-11T10:00:00Z`,
      }),
    ]);
    await details.getByRole('button', { name: 'Close' }).click();
    expect(await getTabNotifications()).toEqual([]);

    // 4. Admin turns Web Push off -> reloading restores in-tab desktop
    //    Notification fallback when the next occurrence's reminder becomes due.
    await post(context, origin, '/auth/step-up', { password: admin.password });
    const disableResp = await context.request.patch(origin + '/api/v1/admin/settings', {
      headers: { Origin: origin },
      data: { web_push_enabled: false },
    });
    await expect(disableResp).toBeOK();

    const fallbackPoll = reminderPoll(page);
    await page.goto('/drive');
    await fallbackPoll;
    await advanceToReminder(page, 86_400_000);
    await expect(tray.getByRole('link', { name: series.summary })).toBeVisible();
    await expect.poll(getTabNotifications).toEqual([
      expect.objectContaining({
        title: series.summary,
        body: 'Calendar reminder',
      }),
    ]);
  });
});

test('authors Calendar reminders in minutes, hours, days, and weeks with per-unit caps and cleanest-unit reload', async ({
  page,
  context,
  origin,
}) => {
  await post(context, origin, '/auth/setup', admin);
  const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' });
  const event = await post<components['schemas']['CalendarEventDocument']>(context, origin, '/calendar/events', {
    calendar_id: calendar.id,
    summary: 'Quarterly summit',
    start: '2027-03-20T10:00:00',
    end: '2027-03-20T11:00:00',
    timezone: 'UTC',
    alarm_offsets: [
      { minutes_before: 43200 },
      { minutes_before: 10080 },
      { minutes_before: 1440 },
      { minutes_before: 60 },
    ],
  });

  await page.goto('/calendar?view=agenda&date=2027-03-20');
  await page.getByRole('button', { name: event.summary, exact: true }).click();
  const details = page.getByRole('dialog', { name: event.summary });
  await expect(details).toContainText('30 days before start, 1 week before start, 1 day before start, 1 hour before start');

  // Open full editor: cleanest units and exact per-unit max caps load automatically.
  await details.getByRole('button', { name: 'Edit event' }).click();
  const editor = page.getByRole('dialog', { name: 'Edit event' });
  await editor.getByRole('button', { name: 'More options' }).click();

  await expect(editor.getByLabel('Before start (reminder 1)')).toHaveValue('30');
  await expect(editor.getByLabel('Before start (reminder 1)')).toHaveAttribute('max', '30');
  await expect(editor.getByLabel('Unit (reminder 1)')).toHaveValue('days');

  await expect(editor.getByLabel('Before start (reminder 2)')).toHaveValue('1');
  await expect(editor.getByLabel('Before start (reminder 2)')).toHaveAttribute('max', '4');
  await expect(editor.getByLabel('Unit (reminder 2)')).toHaveValue('weeks');

  await expect(editor.getByLabel('Before start (reminder 3)')).toHaveValue('1');
  await expect(editor.getByLabel('Before start (reminder 3)')).toHaveAttribute('max', '30');
  await expect(editor.getByLabel('Unit (reminder 3)')).toHaveValue('days');

  await expect(editor.getByLabel('Before start (reminder 4)')).toHaveValue('1');
  await expect(editor.getByLabel('Before start (reminder 4)')).toHaveAttribute('max', '720');
  await expect(editor.getByLabel('Unit (reminder 4)')).toHaveValue('hours');

  // Adding a 5th reminder defaults to 15 minutes (max 43200); switching to weeks clamps 15 -> 4 (max 4).
  await editor.getByRole('button', { name: 'Add reminder' }).click();
  const amount5 = editor.getByLabel('Before start (reminder 5)');
  const unit5 = editor.getByLabel('Unit (reminder 5)');
  await expect(amount5).toHaveValue('15');
  await expect(amount5).toHaveAttribute('max', '43200');
  await expect(unit5).toHaveValue('minutes');

  await unit5.selectOption('weeks');
  await expect(amount5).toHaveValue('4');
  await expect(amount5).toHaveAttribute('max', '4');

  // Entering 5 weeks exceeds the 4-week cap and blocks form submission.
  await amount5.fill('5');
  await editor.getByRole('button', { name: 'Save event' }).click();
  await expect(editor).toBeVisible();
  expect(await amount5.evaluate((el: HTMLInputElement) => el.validity.rangeOverflow)).toBe(true);

  // Set valid 2 weeks (20160m) and save.
  await amount5.fill('2');
  await editor.getByRole('button', { name: 'Save event' }).click();
  await expect(editor).toBeHidden();

  const saved = await context.request.get(`${origin}/api/v1/calendar/events/${event.id}`);
  await expect(saved).toBeOK();
  expect(await saved.json()).toMatchObject({
    alarm_offsets: [
      { position: 1, minutes_before: 43200 },
      { position: 2, minutes_before: 10080 },
      { position: 3, minutes_before: 1440 },
      { position: 4, minutes_before: 60 },
      { position: 5, minutes_before: 20160 },
    ],
  });

  // Verify the upgraded reminder editor stays usable and overflow-free across desktop Surface styles (light/dark) and phone look.
  await page.getByRole('button', { name: event.summary, exact: true }).click();
  await details.getByRole('button', { name: 'Edit event' }).click();
  await editor.getByRole('button', { name: 'More options' }).click();
  const fieldset = editor.locator('.calendar-alarm-fields');
  await expect(fieldset).toBeVisible();
  for (const surface of ['inset', 'hybrid', 'flat'] as const) {
    for (const theme of ['light', 'dark'] as const) {
      await page.evaluate(({ s, t }) => {
        document.documentElement.dataset.surface = s;
        document.documentElement.dataset.theme = t;
      }, { s: surface, t: theme });
      const overflow = await fieldset.evaluate((el) => el.scrollWidth > el.clientWidth + 1);
      expect(overflow, `desktop ${surface}/${theme} alarm fieldset overflow`).toBe(false);
    }
  }
  await editor.getByRole('button', { name: 'Cancel' }).click();
  await expect(editor).toBeHidden();

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: event.summary, exact: true }).click();
  await details.getByRole('button', { name: 'Edit event' }).click();
  await page.getByRole('dialog', { name: 'Edit event' }).getByRole('button', { name: 'More options' }).click();
  const phoneEditor = page.getByRole('dialog', { name: 'Edit event' });
  await expect(phoneEditor.getByLabel('Before start (reminder 1)')).toHaveValue('30');
  await expect(phoneEditor.getByLabel('Unit (reminder 1)')).toHaveValue('days');
  const phoneOverflow = await phoneEditor.locator('.calendar-alarm-fields').evaluate((el) => el.scrollWidth > el.clientWidth + 1);
  expect(phoneOverflow).toBe(false);
});
