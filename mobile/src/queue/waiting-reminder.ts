import type { PendingChangeRecord } from '../storage/durable-db';
import { createSystemSyncClock, type SyncClock } from '../sync/types';
import type { PendingChangesEngine } from './engine';
import { MAIL_PENDING_ACTIONS, type MailDraftSendPayload } from './mail-replay-rules';

/**
 * Default ~2-hour delay for the contextual local reminder when an email is
 * queued offline (ADR-0036 / #1089).
 */
export const WAITING_MAIL_REMINDER_DELAY_MS = 2 * 60 * 60 * 1_000;
export const WAITING_MAIL_REMINDER_DELAY_SECONDS = Math.round(
  WAITING_MAIL_REMINDER_DELAY_MS / 1_000,
);

export const WAITING_MAIL_REMINDER_TITLE = 'Outpost';
export const WAITING_MAIL_REMINDER_MESSAGE =
  'Email waiting to send — open Outpost to finish sending';
export const WAITING_MAIL_REMINDER_ID_PREFIX = 'outpost-waiting-mail-send:';
export const WAITING_MAIL_REMINDER_CHANNEL_ID = 'outpost-waiting-mail-send';
export const WAITING_MAIL_REMINDER_KIND = 'waiting_mail_send';

/** Matches `expo-notifications` `IosAuthorizationStatus.PROVISIONAL`. */
const IOS_AUTHORIZATION_STATUS_PROVISIONAL = 3;
/** Matches `expo-notifications` `IosAuthorizationStatus.AUTHORIZED`. */
const IOS_AUTHORIZATION_STATUS_AUTHORIZED = 2;

export interface NotificationPermissionSnapshot {
  readonly granted: boolean;
  readonly canAskAgain?: boolean;
  readonly status?: string;
  readonly iosStatus?: number;
}

export interface ScheduleLocalNotificationRequest {
  readonly identifier: string;
  readonly title: string;
  readonly body: string;
  readonly triggerAtMs: number;
  readonly delaySeconds: number;
  readonly channelId: string;
  readonly data: Readonly<Record<string, unknown>>;
}

export interface ScheduledWaitingNotification {
  readonly identifier: string;
  readonly data?: Readonly<Record<string, unknown>>;
}

/**
 * Thin adapter over `expo-notifications` so unit tests drive scheduling,
 * permission prompts, denials, and cancellation deterministically with zero sleeps.
 */
export interface WaitingReminderNotificationsAdapter {
  getPermissionsAsync(): Promise<NotificationPermissionSnapshot>;
  requestPermissionsAsync(): Promise<NotificationPermissionSnapshot>;
  scheduleNotificationAsync(request: ScheduleLocalNotificationRequest): Promise<string>;
  cancelScheduledNotificationAsync(identifier: string): Promise<void>;
  getAllScheduledNotificationsAsync?(): Promise<readonly ScheduledWaitingNotification[]>;
  cancelAllScheduledNotificationsAsync(): Promise<void>;
  dismissAllNotificationsAsync?(): Promise<void>;
  ensureChannelAsync?(channelId: string): Promise<void>;
}

export interface ScheduleWaitingMailReminderInput {
  readonly pendingChangeId: string;
  readonly localDraftId?: string | null;
  readonly itemKey?: string | null;
  /**
   * Whether the device/Instance is currently offline when queuing the send.
   * Defaults to `true` when callers invoke this explicitly on an offline queue.
   * Passing `false` skips permission prompts and scheduling cleanly.
   */
  readonly isOffline?: boolean;
}

export type ScheduleWaitingMailReminderResult =
  | {
      readonly status: 'scheduled';
      readonly notificationId: string;
      readonly triggerAtMs: number;
    }
  | {
      readonly status: 'skipped_online';
      readonly fallbackToInAppRow: false;
    }
  | {
      readonly status: 'cancelled_before_schedule';
      readonly fallbackToInAppRow: false;
    }
  | {
      readonly status: 'permission_denied';
      readonly fallbackToInAppRow: true;
    }
  | {
      readonly status: 'unavailable';
      readonly fallbackToInAppRow: true;
      readonly error?: unknown;
    };

export interface CancelWaitingMailReminderTarget {
  readonly pendingChangeId?: string | null;
  readonly localDraftId?: string | null;
  readonly itemKey?: string | null;
}

export interface AttachWaitingReminderToEngineOptions {
  /**
   * Returns `true` when the Instance is currently offline so newly enqueued
   * `mail.draft.send` rows request permission in context and schedule a ~2h reminder.
   */
  readonly isOffline: () => boolean;
}

export interface WaitingMailReminderController {
  /**
   * Requests OS notification permission ONLY in context (never on launch or sign-in)
   * when an email is queued offline, and schedules a local ~2-hour reminder.
   * Degrades gracefully to the in-app "Waiting to send" row on denial or errors.
   */
  scheduleForQueuedEmail(
    input: ScheduleWaitingMailReminderInput,
  ): Promise<ScheduleWaitingMailReminderResult>;
  /**
   * Immediately cancels any scheduled local reminder for the given queued email
   * (by `pendingChangeId`, `localDraftId`, or `itemKey`).
   */
  cancelForQueuedEmail(target: CancelWaitingMailReminderTarget): Promise<void>;
  /**
   * Cancels all scheduled and presented local notifications (used on sign-out /
   * terminal device wipe).
   */
  cancelAll(): Promise<void>;
  /**
   * Subscribes to a `PendingChangesEngine` so newly queued offline `mail.draft.send`
   * items automatically schedule a ~2h reminder and any sent/cancelled/edited
   * `mail.draft.send` item immediately cancels its reminder.
   *
   * Existing items already present in `durable.db` when attached (e.g. cold boot or
   * sign-in) NEVER trigger a notification permission prompt.
   */
  attachToEngine(
    engine: PendingChangesEngine,
    options: AttachWaitingReminderToEngineOptions,
  ): () => void;
}

export interface CreateWaitingMailReminderControllerOptions {
  readonly adapter?: WaitingReminderNotificationsAdapter;
  readonly clock?: SyncClock;
  readonly delayMs?: number;
  readonly title?: string;
  readonly body?: string;
  readonly channelId?: string;
}

interface TrackedReminderMeta {
  readonly pendingChangeId: string;
  readonly notificationId: string;
  readonly localDraftId: string | null;
  readonly itemKey: string | null;
}

export function buildWaitingMailReminderId(pendingChangeId: string): string {
  return `${WAITING_MAIL_REMINDER_ID_PREFIX}${pendingChangeId.trim()}`;
}

function isPermissionAllowed(snapshot: NotificationPermissionSnapshot | null | undefined): boolean {
  if (!snapshot) {
    return false;
  }
  if (snapshot.granted) {
    return true;
  }
  if (
    snapshot.iosStatus === IOS_AUTHORIZATION_STATUS_AUTHORIZED ||
    snapshot.iosStatus === IOS_AUTHORIZATION_STATUS_PROVISIONAL
  ) {
    return true;
  }
  return false;
}

function extractLocalDraftIdFromSendRecord(record: PendingChangeRecord): string | null {
  if (!record.payload || typeof record.payload !== 'object') {
    return null;
  }
  const payload = record.payload as Partial<MailDraftSendPayload>;
  return typeof payload.localDraftId === 'string' && payload.localDraftId.trim()
    ? payload.localDraftId.trim()
    : null;
}

/**
 * Lazy adapter backed by `expo-notifications`. Importing this module never eagerly
 * loads `expo-notifications` so Node integration tests stay React Native-free.
 */
export function createExpoNotificationsAdapter(): WaitingReminderNotificationsAdapter {
  let modPromise: Promise<typeof import('expo-notifications') | null> | null = null;
  let channelConfigured = false;

  const loadModule = () => {
    if (!modPromise) {
      modPromise = import('expo-notifications').catch(() => null);
    }
    return modPromise;
  };

  const toSnapshot = (
    raw: {
      readonly granted?: boolean;
      readonly canAskAgain?: boolean;
      readonly status?: string;
      readonly ios?: { readonly status?: number };
    } | null,
  ): NotificationPermissionSnapshot => ({
    granted: Boolean(raw?.granted),
    canAskAgain: raw?.canAskAgain,
    status: raw?.status,
    iosStatus: raw?.ios?.status,
  });

  return {
    async getPermissionsAsync(): Promise<NotificationPermissionSnapshot> {
      const Notifications = await loadModule();
      if (!Notifications || typeof Notifications.getPermissionsAsync !== 'function') {
        return { granted: false, canAskAgain: false, status: 'unavailable' };
      }
      const raw = await Notifications.getPermissionsAsync();
      return toSnapshot(raw);
    },

    async requestPermissionsAsync(): Promise<NotificationPermissionSnapshot> {
      const Notifications = await loadModule();
      if (!Notifications || typeof Notifications.requestPermissionsAsync !== 'function') {
        return { granted: false, canAskAgain: false, status: 'unavailable' };
      }
      const raw = await Notifications.requestPermissionsAsync({
        ios: {
          allowAlert: true,
          allowBadge: false,
          allowSound: true,
        },
      });
      return toSnapshot(raw);
    },

    async ensureChannelAsync(channelId: string): Promise<void> {
      if (channelConfigured) {
        return;
      }
      const Notifications = await loadModule();
      if (!Notifications || typeof Notifications.setNotificationChannelAsync !== 'function') {
        return;
      }
      try {
        await Notifications.setNotificationChannelAsync(channelId, {
          name: 'Waiting to send',
          importance: Notifications.AndroidImportance?.DEFAULT ?? 3,
          vibrationPattern: [0, 200],
          enableVibrate: true,
        });
        channelConfigured = true;
      } catch {
        // Ignore on iOS or unsupported environments.
      }
    },

    async scheduleNotificationAsync(request: ScheduleLocalNotificationRequest): Promise<string> {
      const Notifications = await loadModule();
      if (!Notifications || typeof Notifications.scheduleNotificationAsync !== 'function') {
        throw new Error('expo-notifications is unavailable');
      }
      return Notifications.scheduleNotificationAsync({
        identifier: request.identifier,
        content: {
          title: request.title,
          body: request.body,
          sound: 'default',
          data: { ...request.data },
        },
        trigger: {
          type: Notifications.SchedulableTriggerInputTypes.DATE,
          date: new Date(request.triggerAtMs),
          channelId: request.channelId,
          delivery: 'bestEffort',
        },
      });
    },

    async cancelScheduledNotificationAsync(identifier: string): Promise<void> {
      const Notifications = await loadModule();
      if (!Notifications || typeof Notifications.cancelScheduledNotificationAsync !== 'function') {
        return;
      }
      await Notifications.cancelScheduledNotificationAsync(identifier);
    },

    async getAllScheduledNotificationsAsync(): Promise<readonly ScheduledWaitingNotification[]> {
      const Notifications = await loadModule();
      if (
        !Notifications ||
        typeof Notifications.getAllScheduledNotificationsAsync !== 'function'
      ) {
        return [];
      }
      const scheduled = await Notifications.getAllScheduledNotificationsAsync();
      return scheduled.map((item) => ({
        identifier: item.identifier,
        data:
          item.content?.data && typeof item.content.data === 'object'
            ? (item.content.data as Record<string, unknown>)
            : undefined,
      }));
    },

    async cancelAllScheduledNotificationsAsync(): Promise<void> {
      const Notifications = await loadModule();
      if (
        !Notifications ||
        typeof Notifications.cancelAllScheduledNotificationsAsync !== 'function'
      ) {
        return;
      }
      await Notifications.cancelAllScheduledNotificationsAsync();
    },

    async dismissAllNotificationsAsync(): Promise<void> {
      const Notifications = await loadModule();
      if (!Notifications || typeof Notifications.dismissAllNotificationsAsync !== 'function') {
        return;
      }
      await Notifications.dismissAllNotificationsAsync();
    },
  };
}

/**
 * Standalone helper to immediately cancel any scheduled waiting-mail local reminder
 * matching `target` (safe to call from headless background tasks where no in-memory
 * `WaitingMailReminderController` exists).
 */
export async function cancelWaitingMailReminder(
  target: CancelWaitingMailReminderTarget,
  adapter: WaitingReminderNotificationsAdapter = createExpoNotificationsAdapter(),
): Promise<void> {
  const pendingChangeId = target.pendingChangeId?.trim() || null;
  const localDraftId = target.localDraftId?.trim() || null;
  const itemKey = target.itemKey?.trim() || null;

  if (!pendingChangeId && !localDraftId && !itemKey) {
    return;
  }

  const identifiersToCancel = new Set<string>();
  if (pendingChangeId) {
    identifiersToCancel.add(buildWaitingMailReminderId(pendingChangeId));
  }

  if (adapter.getAllScheduledNotificationsAsync) {
    try {
      const scheduled = await adapter.getAllScheduledNotificationsAsync();
      for (const item of scheduled) {
        const data = item.data;
        if (!data || data.kind !== WAITING_MAIL_REMINDER_KIND) {
          continue;
        }
        const matchesPending =
          pendingChangeId !== null && data.pendingChangeId === pendingChangeId;
        const matchesDraft = localDraftId !== null && data.localDraftId === localDraftId;
        const matchesItemKey = itemKey !== null && data.itemKey === itemKey;
        if (matchesPending || matchesDraft || matchesItemKey) {
          identifiersToCancel.add(item.identifier);
        }
      }
    } catch {
      // Best-effort lookup; deterministic identifier cancellation still runs below.
    }
  }

  await Promise.allSettled(
    [...identifiersToCancel].map((id) => adapter.cancelScheduledNotificationAsync(id)),
  );
}

/**
 * Wipes all scheduled and presented local notifications on sign-out / terminal
 * device wipe (ADR-0036 / #1089).
 */
export async function cancelAllWaitingMailReminders(
  adapter: WaitingReminderNotificationsAdapter = createExpoNotificationsAdapter(),
): Promise<void> {
  const ops: Promise<unknown>[] = [adapter.cancelAllScheduledNotificationsAsync()];
  if (adapter.dismissAllNotificationsAsync) {
    ops.push(adapter.dismissAllNotificationsAsync());
  }
  await Promise.allSettled(ops);
}

/**
 * Creates a contextual ~2-hour waiting-mail local reminder controller.
 *
 * Construction NEVER checks or requests notification permissions. Permissions are
 * requested strictly in context the first time a User queues an email while offline.
 */
export function createWaitingMailReminderController(
  options: CreateWaitingMailReminderControllerOptions = {},
): WaitingMailReminderController {
  const adapter = options.adapter ?? createExpoNotificationsAdapter();
  const clock = options.clock ?? createSystemSyncClock();
  const delayMs = Math.max(1_000, Math.floor(options.delayMs ?? WAITING_MAIL_REMINDER_DELAY_MS));
  const title = options.title ?? WAITING_MAIL_REMINDER_TITLE;
  const body = options.body ?? WAITING_MAIL_REMINDER_MESSAGE;
  const channelId = options.channelId ?? WAITING_MAIL_REMINDER_CHANNEL_ID;

  let permissionPromptAttempted = false;
  let inFlightPermissionPromise: Promise<
    { readonly allowed: true } | { readonly allowed: false; readonly unavailable?: unknown }
  > | null = null;
  let globalWipeEpoch = 0;
  const trackedByPendingId = new Map<string, TrackedReminderMeta>();
  const inFlightScheduleByPendingId = new Map<string, Promise<ScheduleWaitingMailReminderResult>>();
  const cancelEpochByPendingId = new Map<string, number>();

  function getCancelEpoch(pendingChangeId: string): number {
    return cancelEpochByPendingId.get(pendingChangeId) ?? 0;
  }

  function bumpCancelEpoch(pendingChangeId: string): void {
    cancelEpochByPendingId.set(pendingChangeId, getCancelEpoch(pendingChangeId) + 1);
  }

  async function ensurePermissionInContext(): Promise<
    { readonly allowed: true } | { readonly allowed: false; readonly unavailable?: unknown }
  > {
    if (inFlightPermissionPromise) {
      return inFlightPermissionPromise;
    }

    const run = (async (): Promise<
      { readonly allowed: true } | { readonly allowed: false; readonly unavailable?: unknown }
    > => {
      let current: NotificationPermissionSnapshot;
      try {
        current = await adapter.getPermissionsAsync();
      } catch (error) {
        return { allowed: false, unavailable: error };
      }

      if (isPermissionAllowed(current)) {
        return { allowed: true };
      }

      if (permissionPromptAttempted || current.canAskAgain === false) {
        return { allowed: false };
      }

      permissionPromptAttempted = true;
      try {
        const requested = await adapter.requestPermissionsAsync();
        return { allowed: isPermissionAllowed(requested) };
      } catch (error) {
        return { allowed: false, unavailable: error };
      }
    })();

    inFlightPermissionPromise = run;
    try {
      return await run;
    } finally {
      if (inFlightPermissionPromise === run) {
        inFlightPermissionPromise = null;
      }
    }
  }

  async function scheduleForQueuedEmail(
    input: ScheduleWaitingMailReminderInput,
  ): Promise<ScheduleWaitingMailReminderResult> {
    if (input.isOffline === false) {
      return { status: 'skipped_online', fallbackToInAppRow: false };
    }

    const pendingChangeId = input.pendingChangeId.trim();
    if (!pendingChangeId) {
      return { status: 'unavailable', fallbackToInAppRow: true };
    }

    const existingTracked = trackedByPendingId.get(pendingChangeId);
    if (existingTracked) {
      return {
        status: 'scheduled',
        notificationId: existingTracked.notificationId,
        triggerAtMs: clock.now() + delayMs,
      };
    }

    const existingInFlight = inFlightScheduleByPendingId.get(pendingChangeId);
    if (existingInFlight) {
      return existingInFlight;
    }

    const run = (async (): Promise<ScheduleWaitingMailReminderResult> => {
      const localDraftId = input.localDraftId?.trim() || null;
      const itemKey = input.itemKey?.trim() || null;
      const startWipeEpoch = globalWipeEpoch;
      const startCancelEpoch = getCancelEpoch(pendingChangeId);

      const permission = await ensurePermissionInContext();
      if (
        startWipeEpoch !== globalWipeEpoch ||
        startCancelEpoch !== getCancelEpoch(pendingChangeId)
      ) {
        return { status: 'cancelled_before_schedule', fallbackToInAppRow: false };
      }

      if (!permission.allowed) {
        if (permission.unavailable !== undefined) {
          return {
            status: 'unavailable',
            fallbackToInAppRow: true,
            error: permission.unavailable,
          };
        }
        return { status: 'permission_denied', fallbackToInAppRow: true };
      }

      if (adapter.ensureChannelAsync) {
        try {
          await adapter.ensureChannelAsync(channelId);
        } catch {
          // Non-fatal on platforms without notification channels.
        }
      }

      const identifier = buildWaitingMailReminderId(pendingChangeId);
      const triggerAtMs = clock.now() + delayMs;
      const delaySeconds = Math.max(1, Math.round(delayMs / 1_000));

      try {
        const notificationId = await adapter.scheduleNotificationAsync({
          identifier,
          title,
          body,
          triggerAtMs,
          delaySeconds,
          channelId,
          data: {
            kind: WAITING_MAIL_REMINDER_KIND,
            pendingChangeId,
            ...(localDraftId ? { localDraftId } : {}),
            ...(itemKey ? { itemKey } : {}),
          },
        });

        if (
          startWipeEpoch !== globalWipeEpoch ||
          startCancelEpoch !== getCancelEpoch(pendingChangeId)
        ) {
          await adapter.cancelScheduledNotificationAsync(notificationId).catch(() => undefined);
          return { status: 'cancelled_before_schedule', fallbackToInAppRow: false };
        }

        trackedByPendingId.set(pendingChangeId, {
          pendingChangeId,
          notificationId,
          localDraftId,
          itemKey,
        });

        return {
          status: 'scheduled',
          notificationId,
          triggerAtMs,
        };
      } catch (error) {
        return {
          status: 'unavailable',
          fallbackToInAppRow: true,
          error,
        };
      }
    })();

    inFlightScheduleByPendingId.set(pendingChangeId, run);
    try {
      return await run;
    } finally {
      if (inFlightScheduleByPendingId.get(pendingChangeId) === run) {
        inFlightScheduleByPendingId.delete(pendingChangeId);
      }
    }
  }

  async function cancelForQueuedEmail(target: CancelWaitingMailReminderTarget): Promise<void> {
    const pendingChangeId = target.pendingChangeId?.trim() || null;
    const localDraftId = target.localDraftId?.trim() || null;
    const itemKey = target.itemKey?.trim() || null;

    const trackedIdsToCancel = new Set<string>();
    if (pendingChangeId) {
      bumpCancelEpoch(pendingChangeId);
      const tracked = trackedByPendingId.get(pendingChangeId);
      if (tracked) {
        trackedIdsToCancel.add(tracked.notificationId);
        trackedByPendingId.delete(pendingChangeId);
      }
    }

    for (const [id, meta] of [...trackedByPendingId.entries()]) {
      const matchesDraft = localDraftId !== null && meta.localDraftId === localDraftId;
      const matchesItemKey = itemKey !== null && meta.itemKey === itemKey;
      if (matchesDraft || matchesItemKey) {
        bumpCancelEpoch(id);
        trackedIdsToCancel.add(meta.notificationId);
        trackedByPendingId.delete(id);
      }
    }

    const cancelOps: Promise<unknown>[] = [
      cancelWaitingMailReminder({ pendingChangeId, localDraftId, itemKey }, adapter),
    ];
    for (const id of trackedIdsToCancel) {
      cancelOps.push(adapter.cancelScheduledNotificationAsync(id));
    }
    await Promise.allSettled(cancelOps);
  }

  async function cancelAll(): Promise<void> {
    globalWipeEpoch += 1;
    for (const pendingChangeId of trackedByPendingId.keys()) {
      bumpCancelEpoch(pendingChangeId);
    }
    trackedByPendingId.clear();
    await cancelAllWaitingMailReminders(adapter);
  }

  function attachToEngine(
    engine: PendingChangesEngine,
    attachOptions: AttachWaitingReminderToEngineOptions,
  ): () => void {
    // Seed known queued mail.draft.send records from the initial snapshot WITHOUT
    // prompting for notification permissions on app launch or sign-in.
    const knownSends = new Map<
      string,
      { readonly localDraftId: string | null; readonly itemKey: string }
    >();
    const seedFromItems = (items: readonly PendingChangeRecord[]) => {
      for (const item of items) {
        if (item.action === MAIL_PENDING_ACTIONS.DRAFT_SEND) {
          knownSends.set(item.id, {
            localDraftId: extractLocalDraftIdFromSendRecord(item),
            itemKey: item.itemKey,
          });
        }
      }
    };
    seedFromItems(engine.getSnapshot().items);

    return engine.subscribe((snapshot) => {
      const currentSendIds = new Set<string>();

      for (const item of snapshot.items) {
        if (item.action !== MAIL_PENDING_ACTIONS.DRAFT_SEND) {
          continue;
        }
        currentSendIds.add(item.id);
        if (!knownSends.has(item.id)) {
          const localDraftId = extractLocalDraftIdFromSendRecord(item);
          knownSends.set(item.id, { localDraftId, itemKey: item.itemKey });
          if (item.status === 'pending' && attachOptions.isOffline()) {
            void scheduleForQueuedEmail({
              pendingChangeId: item.id,
              localDraftId,
              itemKey: item.itemKey,
              isOffline: true,
            });
          }
        }
      }

      // Immediately cancel reminders for any queued send that finished sending
      // (foreground/background) or was cancelled/edited via discardItem.
      for (const [id, meta] of [...knownSends.entries()]) {
        if (!currentSendIds.has(id)) {
          knownSends.delete(id);
          void cancelForQueuedEmail({
            pendingChangeId: id,
            localDraftId: meta.localDraftId,
            itemKey: meta.itemKey,
          });
        }
      }
    });
  }

  return {
    scheduleForQueuedEmail,
    cancelForQueuedEmail,
    cancelAll,
    attachToEngine,
  };
}
