import {
  createWaitingMailReminderController,
  type WaitingReminderNotificationsAdapter,
} from './waiting-reminder';

describe('waiting-reminder deduplication and permission prompt sharing (Spec #27)', () => {
  it('shares a single in-flight permission prompt and schedules only once for concurrent calls', async () => {
    const promptHolder: { resolve: (() => void) | null } = { resolve: null };
    const requestPermissionsAsync = jest.fn(
      () =>
        new Promise<{ readonly granted: boolean; readonly canAskAgain: boolean }>((resolve) => {
          promptHolder.resolve = () => resolve({ granted: true, canAskAgain: true });
        }),
    );
    const scheduleNotificationAsync = jest.fn(async ({ identifier }: { identifier: string }) => identifier);

    const adapter: WaitingReminderNotificationsAdapter = {
      getPermissionsAsync: jest.fn(async () => ({ granted: false, canAskAgain: true })),
      requestPermissionsAsync,
      scheduleNotificationAsync,
      cancelScheduledNotificationAsync: jest.fn(async () => undefined),
      cancelAllScheduledNotificationsAsync: jest.fn(async () => undefined),
    };

    const controller = createWaitingMailReminderController({ adapter });

    // Fire two concurrent calls for the same queued send (e.g. attachToEngine + direct enqueue)
    // plus a third call for a second queued send while permission prompt is still open.
    const p1 = controller.scheduleForQueuedEmail({
      pendingChangeId: 'chg_1',
      localDraftId: 'drf_1',
      isOffline: true,
    });
    const p2 = controller.scheduleForQueuedEmail({
      pendingChangeId: 'chg_1',
      localDraftId: 'drf_1',
      isOffline: true,
    });
    const p3 = controller.scheduleForQueuedEmail({
      pendingChangeId: 'chg_2',
      localDraftId: 'drf_2',
      isOffline: true,
    });

    // Wait a microtask so getPermissionsAsync resolves and requestPermissionsAsync is entered.
    await Promise.resolve();
    await Promise.resolve();
    promptHolder.resolve?.();

    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(r1.status).toBe('scheduled');
    expect(r2.status).toBe('scheduled');
    expect(r3.status).toBe('scheduled');

    expect(requestPermissionsAsync).toHaveBeenCalledTimes(1);
    expect(scheduleNotificationAsync).toHaveBeenCalledTimes(2);
  });
});
