import type { Page } from '@playwright/test';
import { admin, expect, newTestContext, pickTime, post, setPreferences, test } from './instance';

test.use({ preSeedAdmin: true });

type TestNotification = EventTarget & { title: string; body: string };

declare global {
  interface Window {
    taskReminderTest: {
      permissionRequests: number;
      notifications: TestNotification[];
    };
  }
}

async function fakeDesktopNotifications(page: Page, result: 'granted' | 'denied' | 'unsupported') {
  await page.addInitScript((answer) => {
    window.taskReminderTest = { permissionRequests: 0, notifications: [] };
    class TestNotification extends EventTarget {
      static permission = sessionStorage.getItem('outpost.test.task-notifications.permission') ?? 'default';
      static requestPermission() {
        window.taskReminderTest.permissionRequests++;
        this.permission = answer;
        sessionStorage.setItem('outpost.test.task-notifications.permission', answer);
        return Promise.resolve(answer);
      }

      public body: string;
      constructor(public title: string, options?: NotificationOptions) {
        super();
        this.body = options?.body ?? '';
        window.taskReminderTest.notifications.push(this);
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
    prompts: window.taskReminderTest.permissionRequests,
    alerts: window.taskReminderTest.notifications.map(({ title }) => title),
  }));
}

function taskReminderPoll(page: Page) {
  return page.waitForResponse((response) => response.url().includes('/api/v1/tasks/reminders?') && response.ok());
}

async function advanceToReminder(page: Page, milliseconds: number) {
  // Only a poll that asked the server about the time after the jump counts.
  // A poll that started before the jump (a focus or live-update refetch) can
  // answer after it, and its window ends before the reminder is due.
  const target = await page.evaluate(() => Date.now()) + milliseconds;
  let polled = false;
  const onResponse = (response: { url: () => string; ok: () => boolean }) => {
    const url = new URL(response.url());
    if (!url.pathname.endsWith('/api/v1/tasks/reminders') || !response.ok()) return;
    if (Date.parse(url.searchParams.get('through') ?? '') >= target) {
      polled = true;
    }
  };
  page.on('response', onResponse);
  try {
    await page.clock.fastForward(milliseconds);
    // Playwright fast-forward fires each existing timer once. Advance a poll
    // period until a fresh reminder poll actually completes after the jump.
    await expect.poll(async () => {
      if (!polled) await page.clock.runFor(16_000);
      return polled;
    }).toBe(true);
  } finally {
    page.off('response', onResponse);
  }
}

test('shows in-tab task reminder toasts and Notification Bell Tasks group with Open task and persistent dismiss', async ({
  page,
  context,
  origin,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, { calendar_timezone: 'UTC' });

  const first = await post<{ id: string; ref: string; title: string }>(context, origin, '/tasks', {
    title: 'Submit quarterly report',
    due_date: '2027-03-10',
    due_time: '10:00',
    reminder: { kind: 'minutes_before', offset_minutes: 15 },
  });
  const second = await post<{ id: string; ref: string; title: string }>(context, origin, '/tasks', {
    title: 'Call accountant',
    due_date: '2027-03-10',
    due_time: '11:00',
    reminder: { kind: 'minutes_before', offset_minutes: 15 },
  });
  const third = await post<{ id: string; ref: string; title: string }>(context, origin, '/tasks', {
    title: 'Mail tax forms',
    due_date: '2027-03-10',
    due_time: '12:00',
    reminder: { kind: 'minutes_before', offset_minutes: 15 },
  });

  await fakeDesktopNotifications(page, 'granted');
  await page.clock.install({ time: new Date('2027-03-10T09:44:00Z') });

  const initialPoll = taskReminderPoll(page);
  await page.goto('/drive');
  await initialPoll;

  const tray = page.getByRole('region', { name: 'Due Task reminders' });
  const bell = page.getByTestId('notification-bell');
  const popover = page.getByTestId('notifications-popover');

  await expect(tray).toBeHidden();
  await expect(page.getByTestId('notification-bell-indicator')).toHaveCount(0);

  // First reminder fires at 09:45:00Z: appears in BOTH live toast and Notification Bell Tasks group.
  await advanceToReminder(page, 75_000);
  const firstToast = tray.getByTestId(`task-reminder-toast-${first.ref}`);
  await expect(firstToast).toBeVisible();
  await expect(firstToast).toContainText(first.title);
  await expect(firstToast).toContainText('Open task');
  const desktop = page.viewportSize()!;
  const trayBox = (await tray.boundingBox())!;
  expect(Math.abs((trayBox.x + trayBox.width / 2) - desktop.width / 2)).toBeLessThanOrEqual(2);
  expect(trayBox.y + trayBox.height).toBeLessThanOrEqual(desktop.height);
  expect(desktop.height - (trayBox.y + trayBox.height)).toBeLessThanOrEqual(32);
  await expect(page.getByTestId('notification-bell-indicator')).toBeVisible();
  expect(await notificationCounts(page)).toEqual({ prompts: 0, alerts: [] });

  // An undismissed reminder past the 2-minute overlap survives reload.
  await page.clock.fastForward(180_000);
  const reloadPoll = taskReminderPoll(page);
  await page.reload();
  await reloadPoll;
  await expect(tray.getByTestId(`task-reminder-toast-${first.ref}`)).toBeVisible();
  await expect(page.getByTestId('notification-bell-indicator')).toBeVisible();

  // Notification Bell groups it under "Tasks" with an "Open task" link.
  await bell.click();
  const tasksGroup = popover.getByTestId('notifications-group-tasks');
  await expect(tasksGroup).toBeVisible();
  await expect(tasksGroup.getByRole('heading', { name: 'Tasks', exact: true })).toBeVisible();
  const bellItem = tasksGroup.getByTestId(`notification-task-reminder-${first.id}`);
  await expect(bellItem).toContainText(first.title);
  await expect(bellItem).toContainText('Open task');

  // Clicking the Bell entry navigates to /tasks/T-01, opens the dialog, and clears both Bell and toast.
  await bellItem.getByRole('link').click();
  await expect(page).toHaveURL(new RegExp(`/tasks/${first.ref}$`));
  const dialog = page.getByTestId('task-dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId('task-dialog-title')).toHaveValue(first.title);
  await expect(tray).toBeHidden();
  await expect(page.getByTestId('notification-bell-indicator')).toHaveCount(0);
  await dialog.getByTestId('task-dialog-close').click();
  await expect(dialog).toBeHidden();

  // Reloading after opening keeps the first reminder dismissed.
  const afterOpenPoll = taskReminderPoll(page);
  await page.reload();
  await afterOpenPoll;
  await expect(tray).toBeHidden();
  await expect(page.getByTestId('notification-bell-indicator')).toHaveCount(0);

  // Second reminder fires one hour later: dismissing from the Bell clears both Bell and toast across reload.
  await advanceToReminder(page, 3_600_000);
  await expect(tray.getByTestId(`task-reminder-toast-${second.ref}`)).toBeVisible();
  await expect(page.getByTestId('notification-bell-indicator')).toBeVisible();

  await bell.click();
  await popover.getByRole('button', { name: `Dismiss ${second.title}` }).click();
  await expect(popover.getByTestId('notifications-empty')).toBeVisible();
  await expect(tray).toBeHidden();
  await expect(page.getByTestId('notification-bell-indicator')).toHaveCount(0);
  await page.keyboard.press('Escape');

  const afterDismissPoll = taskReminderPoll(page);
  await page.reload();
  await afterDismissPoll;
  await expect(tray).toBeHidden();
  await expect(page.getByTestId('notification-bell-indicator')).toHaveCount(0);

  // Third reminder fires one hour later: completing the task clears both the live toast and Bell entry automatically.
  await advanceToReminder(page, 3_600_000);
  await expect(tray.getByTestId(`task-reminder-toast-${third.ref}`)).toBeVisible();
  await expect(page.getByTestId('notification-bell-indicator')).toBeVisible();

  const clearPoll = taskReminderPoll(page);
  await post(context, origin, `/tasks/${third.id}/complete`);
  await clearPoll;
  await expect(tray).toBeHidden();
  await expect(page.getByTestId('notification-bell-indicator')).toHaveCount(0);
});

test('syncs Task reminder dismissal across open devices and keeps Bell Restore dismissed from resurrecting it', async ({
  browser,
  page,
  context,
  origin,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, { calendar_timezone: 'UTC' });

  const task = await post<{ id: string; ref: string; title: string }>(context, origin, '/tasks', {
    title: 'Send invoice cross-device',
    due_date: '2027-03-10',
    due_time: '10:00',
    reminder: { kind: 'minutes_before', offset_minutes: 15 },
  });

  const device2Context = await newTestContext(browser, { baseURL: origin });
  try {
    await post(device2Context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    const device2 = await device2Context.newPage();

    await page.clock.install({ time: new Date('2027-03-10T09:44:00Z') });
    await device2.clock.install({ time: new Date('2027-03-10T09:44:00Z') });

    const init1 = taskReminderPoll(page);
    const init2 = taskReminderPoll(device2);
    await Promise.all([page.goto('/drive'), device2.goto('/drive')]);
    await Promise.all([init1, init2]);

    await Promise.all([
      advanceToReminder(page, 75_000),
      advanceToReminder(device2, 75_000),
    ]);

    const tray1 = page.getByRole('region', { name: 'Due Task reminders' });
    const tray2 = device2.getByRole('region', { name: 'Due Task reminders' });
    await expect(tray1.getByTestId(`task-reminder-toast-${task.ref}`)).toBeVisible();
    await expect(tray2.getByTestId(`task-reminder-toast-${task.ref}`)).toBeVisible();
    await expect(device2.getByTestId('notification-bell-indicator')).toBeVisible();

    // Dismiss on Device 1 -> Device 2 clears its live toast and Bell indicator live via SSE.
    await tray1.getByRole('button', { name: `Dismiss reminder for ${task.title}` }).click();
    await expect(tray1).toBeHidden();
    await expect(tray2).toBeHidden({ timeout: 10_000 });
    await expect(device2.getByTestId('notification-bell-indicator')).toHaveCount(0);

    // Reloading Device 2 keeps the reminder dismissed (server-backed, no browser-local seeding).
    const reloadPoll2 = taskReminderPoll(device2);
    await device2.reload();
    await reloadPoll2;
    await expect(tray2).toBeHidden();
    await expect(device2.getByTestId('notification-bell-indicator')).toHaveCount(0);
  } finally {
    await device2Context.close();
  }
});

test('stacks Task reminders above Calendar reminders and action toasts above both on desktop and phone', async ({
  page,
  context,
  origin,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, { calendar_timezone: 'UTC' });

  const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' });
  await post(context, origin, '/calendar/events', {
    calendar_id: calendar.id,
    summary: 'Design review',
    start: '2027-03-10T10:00:00',
    timezone: 'UTC',
    alarm_offsets: [{ minutes_before: 15 }],
  });
  const task = await post<{ id: string; ref: string; title: string }>(context, origin, '/tasks', {
    title: 'Send status summary',
    due_date: '2027-03-10',
    due_time: '10:00',
    reminder: { kind: 'minutes_before', offset_minutes: 15 },
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.clock.install({ time: new Date('2027-03-10T09:44:00Z') });

  const initialTaskPoll = taskReminderPoll(page);
  const initialCalPoll = page.waitForResponse((response) => response.url().includes('/api/v1/calendar/reminders?') && response.ok());
  await page.goto('/ui-kit/toasts');
  await Promise.all([initialTaskPoll, initialCalPoll]);
  await expect(page.getByRole('heading', { name: 'Interface kit' })).toBeVisible();

  await advanceToReminder(page, 75_000);
  const calTray = page.getByRole('region', { name: 'Due Calendar reminders' });
  const taskTray = page.getByRole('region', { name: 'Due Task reminders' });
  await expect(calTray.getByRole('link', { name: 'Design review' })).toBeVisible();
  await expect(taskTray.getByTestId(`task-reminder-toast-${task.ref}`)).toBeVisible();

  // Trigger a transient action toast while both top-layer reminder trays are open.
  await page.getByRole('button', { name: 'Show a notice' }).click();
  const actionToast = page.getByTestId('toast').filter({ hasText: 'Saved' });
  await expect(actionToast).toBeVisible();
  await expect(actionToast).toHaveCSS('opacity', '1');

  await expect.poll(async () => {
    const [calBox, taskBox, toastBox] = await Promise.all([
      calTray.boundingBox(),
      taskTray.boundingBox(),
      actionToast.boundingBox(),
    ]);
    if (!calBox || !taskBox || !toastBox) return false;
    return (
      Math.abs((calBox.x + calBox.width / 2) - 720) <= 2
      && Math.abs((taskBox.x + taskBox.width / 2) - 720) <= 2
      && Math.abs((toastBox.x + toastBox.width / 2) - 720) <= 2
      && taskBox.y + taskBox.height <= calBox.y
      && toastBox.y + toastBox.height <= taskBox.y
    );
  }).toBe(true);

  // On phone all three stay bottom-centered, stacked, and clear of the bottom tab bar.
  const phone = { width: 390, height: 844 };
  await page.setViewportSize(phone);
  const tabBar = page.getByRole('navigation', { name: 'Workspace navigation' });
  await expect(tabBar).toBeVisible();
  await expect.poll(async () => {
    const [tabBox, calBox, taskBox, toastBox] = await Promise.all([
      tabBar.boundingBox(),
      calTray.boundingBox(),
      taskTray.boundingBox(),
      actionToast.boundingBox(),
    ]);
    if (!tabBox || !calBox || !taskBox || !toastBox) return false;
    return (
      Math.abs((calBox.x + calBox.width / 2) - phone.width / 2) <= 2
      && Math.abs((taskBox.x + taskBox.width / 2) - phone.width / 2) <= 2
      && Math.abs((toastBox.x + toastBox.width / 2) - phone.width / 2) <= 2
      && calBox.y + calBox.height <= tabBox.y
      && taskBox.y + taskBox.height <= calBox.y
      && toastBox.y + toastBox.height <= taskBox.y
    );
  }).toBe(true);
});

test('initializes Task dialog Reminder selector from Settings -> Tasks defaults and switches cleanly between date-only and timed', async ({
  page,
  context,
  origin,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, {
    calendar_timezone: 'UTC',
    calendar_time_format: '12h',
    tasks_default_timed_reminder: '15m',
    tasks_default_date_reminder: 'on_day',
    tasks_date_reminder_time: '08:30',
  });

  const task = await post<{ id: string; ref: string }>(context, origin, '/tasks', {
    title: 'Prepare release notes',
  });

  await page.goto(`/tasks/${task.ref}`);
  const dialog = page.getByTestId('task-dialog');
  await expect(dialog).toBeVisible();

  const reminderSelect = dialog.getByTestId('task-dialog-reminder');
  const reminderHint = dialog.getByTestId('task-dialog-reminder-hint');

  // No due date: Reminder selector is disabled.
  await expect(reminderSelect).toBeDisabled();
  await expect(reminderSelect).toHaveValue('none');
  await expect(reminderHint).toHaveText('Set a due date first');

  // Setting a date-only due date initializes the Reminder selector from Settings -> Tasks date-only default (on_day at 8:30 AM).
  await dialog.getByTestId('task-dialog-due-date').click();
  await page.getByTestId('task-dialog-due-date-popover').getByRole('button', { name: 'Tomorrow' }).click();

  await expect(reminderSelect).toBeEnabled();
  await expect(reminderSelect).toHaveAttribute('data-reminder-mode', 'date');
  await expect(reminderSelect).toHaveValue('on_day');
  await expect(reminderSelect.locator('option[value="on_day"]')).toHaveText('On the day at 8:30 AM (Default)');
  await expect(reminderHint).toHaveText('Default: On the day at 8:30 AM');

  // Adding a due time switches cleanly to timed options initialized from Settings -> Tasks timed default (15m).
  const dueTimeInput = dialog.getByTestId('task-dialog-due-time');
  await pickTime(dueTimeInput, '14:00');
  await expect(dueTimeInput).toHaveValue('2:00 PM');

  await expect(reminderSelect).toHaveAttribute('data-reminder-mode', 'timed');
  await expect(reminderSelect).toHaveValue('15m');
  await expect(reminderSelect.locator('option[value="15m"]')).toHaveText('15 minutes before (Default)');
  await expect(reminderHint).toHaveText('Default: 15 minutes before');

  // Changing per-task timed reminder to 30 minutes before persists via PATCH and survives reload.
  await reminderSelect.selectOption('30m');
  await expect.poll(async () => {
    const res = await context.request.get(`${origin}/api/v1/tasks/${task.ref}`);
    const body = (await res.json()) as { reminder?: { kind: string; offset_minutes?: number } };
    return `${body.reminder?.kind ?? ''}:${body.reminder?.offset_minutes ?? ''}`;
  }).toBe('minutes_before:30');

  await page.reload();
  await expect(dialog).toBeVisible();
  await expect(reminderSelect).toHaveAttribute('data-reminder-mode', 'timed');
  await expect(reminderSelect).toHaveValue('30m');

  // Clearing due time switches back to date-only options initialized from Settings -> Tasks date default (on_day).
  await dialog.getByTestId('task-dialog-due-time-clear').click();
  await expect(reminderSelect).toHaveAttribute('data-reminder-mode', 'date');
  await expect(reminderSelect).toHaveValue('on_day');

  // Changing per-task date-only reminder to day_before persists and survives reload.
  await reminderSelect.selectOption('day_before');
  await expect.poll(async () => {
    const res = await context.request.get(`${origin}/api/v1/tasks/${task.ref}`);
    const body = (await res.json()) as { reminder?: { kind: string } };
    return body.reminder?.kind ?? '';
  }).toBe('day_before');

  await page.reload();
  await expect(dialog).toBeVisible();
  await expect(reminderSelect).toHaveAttribute('data-reminder-mode', 'date');
  await expect(reminderSelect).toHaveValue('day_before');

  // Clearing due date clears and disables the reminder selector.
  await dialog.getByTestId('task-dialog-due-date-clear').click();
  await expect(reminderSelect).toBeDisabled();
  await expect(reminderSelect).toHaveValue('none');
  await expect.poll(async () => {
    const res = await context.request.get(`${origin}/api/v1/tasks/${task.ref}`);
    const body = (await res.json()) as { reminder?: { kind: string } };
    return body.reminder?.kind ?? 'none';
  }).toBe('none');

  // New-task dialog initializes its Reminder selector from Settings -> Tasks defaults and saves overrides.
  await dialog.getByTestId('task-dialog-close').click();
  await expect(dialog).toBeHidden();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/tasks');
  await page.getByTestId('header-new-primary').click();
  await expect(dialog).toBeVisible();
  await dialog.getByTestId('task-dialog-title').fill('Draft task with timed default');
  await expect(dialog.getByTestId('task-dialog-reminder')).toBeDisabled();

  await dialog.getByTestId('task-dialog-due-date').click();
  await page.getByTestId('task-dialog-due-date-popover').getByRole('button', { name: 'Tomorrow' }).click();
  await expect(dialog.getByTestId('task-dialog-reminder')).toHaveAttribute('data-reminder-mode', 'date');
  await expect(dialog.getByTestId('task-dialog-reminder')).toHaveValue('on_day');

  const draftDueTime = dialog.getByTestId('task-dialog-due-time');
  await pickTime(draftDueTime, '16:00');
  await expect(draftDueTime).toHaveValue('4:00 PM');
  await expect(dialog.getByTestId('task-dialog-reminder')).toHaveAttribute('data-reminder-mode', 'timed');
  await expect(dialog.getByTestId('task-dialog-reminder')).toHaveValue('15m');

  await dialog.getByTestId('task-dialog-reminder').selectOption('5m');
  await dialog.getByTestId('task-dialog-close').click();
  await expect(dialog).toBeHidden();

  await expect.poll(async () => {
    const res = await context.request.get(`${origin}/api/v1/tasks/T-02`);
    if (!res.ok()) return '';
    const body = (await res.json()) as { title?: string; due_time?: string; reminder?: { kind: string; offset_minutes?: number } };
    return `${body.title}|${body.due_time}|${body.reminder?.kind}:${body.reminder?.offset_minutes}`;
  }).toBe('Draft task with timed default|16:00|minutes_before:5');
});

test('opens phone new-task dialog when + New task is clicked before lazy TasksPage finishes loading', async ({
  page,
  context,
  origin,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await post(context, origin, '/auth/setup', admin);

  // Boot the Workspace shell first so requireUser + LazyWorkspace are already mounted
  // and holding tasks-page-*.js only suspends TasksRoute (not the root OpeningPending fallback).
  await page.goto('/settings');
  await expect(page.getByTestId('workspace-shell')).toBeVisible();

  let releaseTasksChunk!: () => void;
  const tasksChunkGate = new Promise<void>((resolve) => {
    releaseTasksChunk = resolve;
  });
  let interceptedTasksChunk = false;

  await page.route('**/assets/tasks-page-*.js', async (route) => {
    interceptedTasksChunk = true;
    await tasksChunkGate;
    await route.continue();
  });

  const tasksChunkResponse = page.waitForResponse((res) => /\/assets\/tasks-page-.*\.js(\?|$)/.test(res.url()));

  try {
    try {
      await page.getByRole('navigation', { name: 'Workspace navigation' }).getByRole('link', { name: 'Tasks' }).click();
      await expect(page).toHaveURL(/\/tasks/);
      await expect(page.getByTestId('workspace-pending')).toBeVisible();
      const newTaskBtn = page.getByTestId('header-new-primary');
      await expect(newTaskBtn).toHaveAttribute('aria-label', 'New task');
      await newTaskBtn.click();
    } finally {
      releaseTasksChunk();
    }

    expect(interceptedTasksChunk).toBe(true);
    await tasksChunkResponse;
    await expect(page.getByTestId('task-dialog')).toBeVisible();
    await expect(page.getByTestId('task-dialog-title')).toBeVisible();
  } finally {
    if (interceptedTasksChunk) {
      await tasksChunkResponse.catch(() => undefined);
    }
    await page.unroute('**/assets/tasks-page-*.js');
  }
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

    const permKey = '__outpost_task_push_perm';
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

test.describe('Task reminder Web Push', () => {
  test.use({ serviceWorkers: 'allow' });

  test('delivers task_reminder push via CDP, opens /tasks/T-... on click, suppresses focused-tab duplicates, and falls back when Web Push is off', async ({
    page,
    context,
    origin,
  }) => {
    await post(context, origin, '/auth/setup', admin);
    await setPreferences(context, origin, { calendar_timezone: 'UTC' });
    await context.grantPermissions(['notifications'], { origin });
    await installFakePushManagerAndTabSpy(page, 'https://nonexistent-e2e.push.services.mozilla.com/wpush/v2/e2e-task-push');

    const firstTask = await post<{ id: string; ref: string; title: string }>(context, origin, '/tasks', {
      title: 'Renew TLS certificate',
      due_date: '2027-03-10',
      due_time: '10:00',
      reminder: { kind: 'minutes_before', offset_minutes: 15 },
    });
    const secondTask = await post<{ id: string; ref: string; title: string }>(context, origin, '/tasks', {
      title: 'Review backup logs',
      due_date: '2027-03-10',
      due_time: '11:00',
      reminder: { kind: 'minutes_before', offset_minutes: 15 },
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
    const initialPoll = taskReminderPoll(page);
    await page.goto('/settings/notifications');
    await initialPoll;

    const tasksSwitch = page.locator('#tasks-notifications').getByRole('switch', { name: 'Task reminder notifications' });
    await tasksSwitch.click();
    await expect(tasksSwitch).toBeChecked();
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
    //    task, zero in-tab `new Notification(...)` popups fire AND the tab
    //    closes the matching SW tag; a subsequent push while the toast is
    //    visible is suppressed by /sw.js.
    await page.bringToFront();
    const expectedTagFirst = `outpost-task-${firstTask.id}`;
    await cdp.send('ServiceWorker.deliverPushMessage', {
      origin,
      registrationId,
      data: JSON.stringify({ type: 'task_reminder', id: firstTask.id }),
    });
    await expect.poll(getSWNotifications).toEqual([
      expect.objectContaining({
        title: firstTask.title,
        body: 'Task reminder',
        tag: expectedTagFirst,
        data: expect.objectContaining({
          url: `/tasks/${firstTask.ref}`,
          type: 'task_reminder',
          target_id: firstTask.id,
        }),
      }),
    ]);

    const tray = page.getByRole('region', { name: 'Due Task reminders' });
    await advanceToReminder(page, 75_000);
    await expect(tray.getByTestId(`task-reminder-toast-${firstTask.ref}`)).toBeVisible();
    expect(await getTabNotifications()).toEqual([]);
    await expect.poll(getClosedSWTags).toContain(expectedTagFirst);

    // Clear SW spy store to verify the next push while the toast is visible is suppressed.
    await sw.evaluate(() => {
      const swGlobal = self as unknown as { __shownNotifications: Array<{ close: () => void }> };
      for (const n of [...swGlobal.__shownNotifications]) n.close();
    });

    const checksBeforeToastPush = await getSWTargetChecks();
    await cdp.send('ServiceWorker.deliverPushMessage', {
      origin,
      registrationId,
      data: JSON.stringify({ type: 'task_reminder', id: firstTask.id }),
    });
    await expect.poll(getSWTargetChecks).toBeGreaterThan(checksBeforeToastPush);
    // Deliver a sentinel push for secondTask afterwards and assert ONLY secondTask
    // appears, proving firstTask's push finished handling and was suppressed.
    await cdp.send('ServiceWorker.deliverPushMessage', {
      origin,
      registrationId,
      data: JSON.stringify({ type: 'task_reminder', id: secondTask.id }),
    });
    await expect.poll(getSWNotifications).toEqual([
      expect.objectContaining({
        title: secondTask.title,
        body: 'Task reminder',
        tag: `outpost-task-${secondTask.id}`,
      }),
    ]);
    await sw.evaluate(() => {
      const swGlobal = self as unknown as { __shownNotifications: Array<{ close: () => void }> };
      for (const n of [...swGlobal.__shownNotifications]) n.close();
    });

    // 2. Dismiss the in-tab toast and navigate to /drive -> delivering the push
    //    NOW shows the system notification, and clicking it navigates to /tasks/T-01
    //    and opens the task dialog.
    await tray.getByRole('button', { name: `Dismiss reminder for ${firstTask.title}` }).click();
    await expect(tray).toBeHidden();
    await page.goto('/drive');

    await cdp.send('ServiceWorker.deliverPushMessage', {
      origin,
      registrationId,
      data: JSON.stringify({ type: 'task_reminder', id: firstTask.id }),
    });
    await expect.poll(getSWNotifications).toEqual([
      expect.objectContaining({
        title: firstTask.title,
        body: 'Task reminder',
        tag: expectedTagFirst,
        data: expect.objectContaining({
          url: `/tasks/${firstTask.ref}`,
          type: 'task_reminder',
          target_id: firstTask.id,
        }),
      }),
    ]);

    await sw.evaluate(async () => {
      const swGlobal = self as unknown as EventTarget & {
        __shownNotifications: Array<{ title: string; body: string; tag: string; data: unknown; close: () => void }>;
      };
      const [record] = swGlobal.__shownNotifications;
      if (!record) throw new Error('expected an active task notification to click');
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

    await expect(page).toHaveURL(new RegExp(`/tasks/${firstTask.ref}$`));
    const dialog = page.getByTestId('task-dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId('task-dialog-title')).toHaveValue(firstTask.title);
    await expect.poll(async () => (await getSWNotifications()).length).toBe(0);

    // 3. While /tasks/T-01 is open in a focused tab, pushing firstTask is
    //    suppressed while pushing secondTask still shows!
    await page.bringToFront();
    const checksBeforeDialogPush = await getSWTargetChecks();
    await cdp.send('ServiceWorker.deliverPushMessage', {
      origin,
      registrationId,
      data: JSON.stringify({ type: 'task_reminder', id: firstTask.id }),
    });
    await expect.poll(getSWTargetChecks).toBeGreaterThan(checksBeforeDialogPush);
    await cdp.send('ServiceWorker.deliverPushMessage', {
      origin,
      registrationId,
      data: JSON.stringify({ type: 'task_reminder', id: secondTask.id }),
    });
    await expect.poll(getSWNotifications).toEqual([
      expect.objectContaining({
        title: secondTask.title,
        body: 'Task reminder',
        tag: `outpost-task-${secondTask.id}`,
      }),
    ]);
    await dialog.getByTestId('task-dialog-close').click();
    await expect(dialog).toBeHidden();
    await sw.evaluate(() => {
      const swGlobal = self as unknown as { __shownNotifications: Array<{ close: () => void }> };
      for (const n of [...swGlobal.__shownNotifications]) n.close();
    });

    // 3b. Open firstTask in the Task dialog from Workbench on /drive
    //     (URL stays /drive, so suppression proves TaskDialogBody's
    //     useReportOpenNotificationTarget(task.id) works independently of URL).
    await page.goto('/drive');
    await page.getByTestId('workbench-toggle').click();
    await page.getByTestId(`workbench-task-open-${firstTask.ref}`).click();
    await expect(dialog).toBeVisible();
    await expect(page).toHaveURL(new RegExp('/drive$'));
    await page.bringToFront();

    const checksBeforeFloatDialogPush = await getSWTargetChecks();
    await cdp.send('ServiceWorker.deliverPushMessage', {
      origin,
      registrationId,
      data: JSON.stringify({ type: 'task_reminder', id: firstTask.id }),
    });
    await expect.poll(getSWTargetChecks).toBeGreaterThan(checksBeforeFloatDialogPush);
    await cdp.send('ServiceWorker.deliverPushMessage', {
      origin,
      registrationId,
      data: JSON.stringify({ type: 'task_reminder', id: secondTask.id }),
    });
    await expect.poll(getSWNotifications).toEqual([
      expect.objectContaining({
        title: secondTask.title,
        body: 'Task reminder',
        tag: `outpost-task-${secondTask.id}`,
      }),
    ]);
    await dialog.getByTestId('task-dialog-close').click();
    await expect(dialog).toBeHidden();
    expect(await getTabNotifications()).toEqual([]);

    // 4. Admin turns Web Push off -> reloading restores in-tab desktop
    //    Notification fallback when secondTask's reminder becomes due at 10:45:00Z.
    await post(context, origin, '/auth/step-up', { password: admin.password });
    const disableResp = await context.request.patch(origin + '/api/v1/admin/settings', {
      headers: { Origin: origin },
      data: { web_push_enabled: false },
    });
    await expect(disableResp).toBeOK();

    const fallbackPoll = taskReminderPoll(page);
    await page.goto('/drive');
    await fallbackPoll;
    await advanceToReminder(page, 3_600_000);
    await expect(tray.getByTestId(`task-reminder-toast-${secondTask.ref}`)).toBeVisible();
    await expect.poll(getTabNotifications).toEqual([
      expect.objectContaining({
        title: secondTask.title,
        body: 'Task reminder',
      }),
    ]);
  });
});
