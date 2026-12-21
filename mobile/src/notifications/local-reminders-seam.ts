import type { OutpostApiClient } from '@outpost/api-client';
import type { QueryClient } from '@tanstack/react-query';

import type { PushEventSubscription } from '../../modules/outpost-push/src/types';
import type { ForegroundLifecycleSource } from '../core/contracts';
import type { WaitingReminderNotificationsAdapter } from '../queue/waiting-reminder';
import type { MobileStorage } from '../storage';
import type { InstanceReachabilityTracker, SyncChangeItem } from '../sync';
import type { PushManager } from './push-manager';
import {
  normalizeLocalNotificationTap,
  type LocalNotificationResponseLike,
  type LocalNotificationTapSource,
  type NotificationTapEvent,
} from './tap-router';

/**
 * Shared identifier prefix for Wave 4 local reminder OS notifications (#1183).
 * Local reminder scheduling MUST cancel/reschedule strictly by this prefix so
 * Wave 1's `outpost-waiting-mail-send:` alerts stay untouched outside terminal wipe.
 */
export const LOCAL_REMINDER_ID_PREFIX = 'outpost-local-reminder:';

export type LocalRemindersRefreshReason =
  | 'launch'
  | 'sync'
  | 'foreground'
  | 'background_refresh'
  | 'push_state_change'
  | 'manual';

export interface LocalRemindersRefreshOptions {
  readonly signal?: AbortSignal;
  readonly reason?: LocalRemindersRefreshReason;
}

/**
 * Runtime dependencies handed by `RootProviders` to the registered local-reminders
 * controller (#1183) so local reminders can read synced caches, observe `pushManager`
 * coverage transitions, refresh on sync/foreground/background refresh, and cancel
 * cleanly on handoff or sign-out without editing `root-providers.tsx`.
 *
 * Integration contract for #1183 (`local-reminders.ts` + `register-local-reminders.ts`):
 * - Wait until `pushManager.getSnapshot().remotePushCoverage` settles before scheduling:
 *   schedule ONLY when `remotePushCoverage === 'inactive' && deviceEnabled && osNotificationsEnabled`
 *   (never schedule on `'unknown'` or when `deviceEnabled === false`).
 * - Immediately cancel all `outpost-local-reminder:` notifications whenever
 *   `remotePushCoverage` transitions to `'active'`.
 * - Activate automatically at startup by adding `import './register-local-reminders';` in
 *   `mobile/src/notifications/index.ts` (which `root-providers.tsx` already imports).
 */
export interface LocalRemindersRuntimeContext {
  readonly instanceUrl: string;
  readonly userId: string;
  readonly queryClient: QueryClient;
  readonly storage: MobileStorage;
  /** Always returns the current signed-in API client (preferred over a one-time snapshot). */
  readonly getApiClient: () => OutpostApiClient | null;
  readonly apiClient: OutpostApiClient | null;
  readonly pushManager: PushManager;
  readonly notificationsAdapter: WaitingReminderNotificationsAdapter;
  readonly foregroundLifecycle: ForegroundLifecycleSource;
  readonly reachability: InstanceReachabilityTracker;
  readonly subscribeSyncChanges: (
    listener: (changes: readonly SyncChangeItem[]) => void,
  ) => () => void;
}

export interface LocalRemindersControllerHandle {
  /** Reconciles scheduled `outpost-local-reminder:` alerts from synced local caches. */
  refresh(options?: LocalRemindersRefreshOptions): Promise<void>;
  /** Cancels only `outpost-local-reminder:` notifications (never Wave 1 waiting-mail alerts). */
  cancelAllLocalReminders(): Promise<void>;
  /** Optional status indicator for `NotificationsSettingsScreen` (#1184). */
  isActive?(): boolean;
  /** Cleans up subscriptions and timers on session teardown or sign-out. */
  dispose(): void;
}

export type LocalRemindersFactory = (
  context: LocalRemindersRuntimeContext,
) => LocalRemindersControllerHandle;

export type LocalRemindersFactoryListener = (factory: LocalRemindersFactory | null) => void;

let registeredLocalRemindersFactory: LocalRemindersFactory | null = null;
const factoryListeners = new Set<LocalRemindersFactoryListener>();

function notifyFactoryListeners(): void {
  for (const listener of [...factoryListeners]) {
    if (factoryListeners.has(listener)) {
      listener(registeredLocalRemindersFactory);
    }
  }
}

/**
 * Registers the Wave 4 local-reminders factory (#1183) into `RootProviders`'s
 * runtime lifecycle and Wave 3's `setActiveBackgroundRefreshProvider` hook.
 * Returns an unregister function that detaches the factory if it is still current.
 */
export function registerLocalRemindersFactory(
  factory: LocalRemindersFactory | null,
): () => void {
  registeredLocalRemindersFactory = factory;
  notifyFactoryListeners();
  return () => {
    if (registeredLocalRemindersFactory === factory) {
      registeredLocalRemindersFactory = null;
      notifyFactoryListeners();
    }
  };
}

export function getRegisteredLocalRemindersFactory(): LocalRemindersFactory | null {
  return registeredLocalRemindersFactory;
}

export function subscribeLocalRemindersFactory(
  listener: LocalRemindersFactoryListener,
): () => void {
  factoryListeners.add(listener);
  return () => {
    factoryListeners.delete(listener);
  };
}

/**
 * Lazy `expo-notifications` tap source bridging Wave 1 `outpost-waiting-mail-send:`
 * and Wave 4 `outpost-local-reminder:` notification taps into `NotificationTapRouter`.
 */
export function createExpoLocalNotificationTapSource(): LocalNotificationTapSource {
  let modPromise: Promise<typeof import('expo-notifications') | null> | null = null;

  const loadModule = () => {
    if (!modPromise) {
      modPromise = import('expo-notifications').catch(() => null);
    }
    return modPromise;
  };

  return {
    async getLastNotificationTap(): Promise<NotificationTapEvent | null> {
      const Notifications = await loadModule();
      if (!Notifications || typeof Notifications.getLastNotificationResponseAsync !== 'function') {
        return null;
      }
      try {
        const response = await Notifications.getLastNotificationResponseAsync();
        return normalizeLocalNotificationTap(
          response as unknown as LocalNotificationResponseLike,
          'cold_launch',
        );
      } catch {
        return null;
      }
    },

    addNotificationTapListener(
      listener: (event: NotificationTapEvent) => void,
    ): PushEventSubscription {
      let removed = false;
      let subscription: { remove(): void } | null = null;

      void loadModule().then((Notifications) => {
        if (
          removed ||
          !Notifications ||
          typeof Notifications.addNotificationResponseReceivedListener !== 'function'
        ) {
          return;
        }
        subscription = Notifications.addNotificationResponseReceivedListener((response) => {
          const normalized = normalizeLocalNotificationTap(
            response as unknown as LocalNotificationResponseLike,
            'warm_tap',
          );
          if (normalized) {
            listener(normalized);
          }
        });
      });

      return {
        remove() {
          removed = true;
          subscription?.remove();
          subscription = null;
        },
      };
    },
  };
}
