import './register-local-reminders';

export {
  computeOsBadgeCount,
  createBadgeSyncController,
  OsBadgeSyncBridge,
  useOsBadgeSync,
  type BadgeSyncController,
  type BadgeSyncControllerOptions,
  type OsBadgeSyncBridgeProps,
  type UseOsBadgeSyncOptions,
  type UseOsBadgeSyncResult,
} from './badge-sync';
export {
  DEFAULT_FOREGROUND_PUSH_BANNER_DISMISS_MS,
  DEFAULT_NOTIFICATION_TAP_TOAST_DISMISS_MS,
  ForegroundPushBanner,
  ForegroundPushBannerHost,
  NOTIFICATION_TAP_TOAST_ID,
  type ForegroundPushBannerHostProps,
  type ForegroundPushBannerProps,
} from './ForegroundPushBanner';
export {
  createExpoLocalNotificationTapSource,
  getRegisteredLocalRemindersFactory,
  LOCAL_REMINDER_ID_PREFIX,
  registerLocalRemindersFactory,
  subscribeLocalRemindersFactory,
  type LocalRemindersControllerHandle,
  type LocalRemindersFactory,
  type LocalRemindersFactoryListener,
  type LocalRemindersRefreshOptions,
  type LocalRemindersRefreshReason,
  type LocalRemindersRuntimeContext,
} from './local-reminders-seam';
export {
  createLocalRemindersController,
  DEFAULT_LOCAL_REMINDER_LOOKAHEAD_DAYS,
  DEFAULT_MAX_LOCAL_REMINDERS,
  IOS_MAX_PENDING_LOCAL_NOTIFICATIONS,
  LOCAL_REMINDER_CHANNELS,
  MAX_CALENDAR_ALARM_OFFSET_DAYS,
  NOTIFICATION_DISMISSALS_QUERY_KEY,
  WAITING_MAIL_RESERVED_SLOTS,
  type CreateLocalRemindersControllerOptions,
} from './local-reminders';
export { registerDefaultLocalReminders } from './register-local-reminders';
export {
  createDurablePushManagerPersistence,
  createPushManager,
  PUSH_MANAGER_PERSISTENCE_KEY,
  type CreatePushManagerOptions,
  type PersistedPushManagerRecord,
  type PushCheckInTrigger,
  type PushInstanceStatus,
  type PushManager,
  type PushManagerListener,
  type PushManagerPersistence,
  type PushManagerState,
  type PushOsPermissionState,
  type PushPermissionsAdapter,
  type PushRegistrationStatus,
  type RemotePushCoverage,
} from './push-manager';
export {
  createNotificationTapRouter,
  normalizeLocalNotificationTap,
  unavailableTargetToastMessage,
  type CreateNotificationTapRouterOptions,
  type LocalNotificationResponseLike,
  type LocalNotificationTapSource,
  type NavigateToAppOptions,
  type NotificationAuthStatus,
  type NotificationTapEvent,
  type NotificationTapResult,
  type NotificationTapRouter,
  type NotificationTapSource,
  type NotificationTapToast,
} from './tap-router';
