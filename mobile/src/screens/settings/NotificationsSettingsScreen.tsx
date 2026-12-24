import type { OutpostApiClient } from '@outpost/api-client';
import { hashKey, QueryObserver, useQueryClient } from '@tanstack/react-query';
import * as Haptics from 'expo-haptics';
import * as WebBrowser from 'expo-web-browser';
import {
  AlertTriangle,
  Bell,
  ChevronDown,
  ChevronUp,
  CircleAlert,
  CircleCheck,
  CircleX,
  Clock,
  ExternalLink,
  Globe,
  Info,
  RefreshCw,
  Smartphone,
  type LucideIcon,
} from 'lucide-react-native';
import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  ActivityIndicator,
  AppState,
  Linking,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  View,
} from 'react-native';

import {
  formatCapabilityGateMessage,
  getCapabilityMinServerVersion,
  mergeCapabilities,
  MOBILE_CAPABILITIES,
} from '@/auth/capabilities';
import {
  useOptionalCoreRuntime,
  useOptionalMobileRuntime,
  usePullToRefresh,
  type AuthSessionProvider,
} from '@/core';
import {
  PENDING_TROUBLESHOOTING_HINT_DELAY_MS,
  type LocalRemindersControllerHandle,
  type PushManager,
  type PushPermissionsAdapter,
} from '@/notifications';
import {
  createNativeOutpostPushBridge,
  type OutpostPushBridge,
  type PushTokenError,
} from '../../../modules/outpost-push/src';
import type { MeCapabilities } from '@/settings/me-capabilities';
import {
  shadowTokenToStyle,
  SurfaceCard,
  SurfaceSection,
  WorkSurface,
} from '@/surfaces';
import { useTheme } from '@/theme';

import {
  APPEARANCE_PREFERENCES_QUERY_KEY,
  type ServerPreferences,
} from './appearance-sync';
import {
  ALL_CATEGORIES_ENABLED_PATCH,
  classifyNotificationPermissionSnapshot,
  createDefaultNotificationsPermissionsAdapter,
  DEFAULT_SYNCED_NOTIFICATION_PREFERENCES,
  deriveInstancePushStatus,
  fetchBrowserPushSubscriptionsFallbackWithStatus,
  fetchNotificationCapabilities,
  fetchNotificationPreferences,
  fetchPushDevices,
  isServerSupportingMobilePushCapability,
  normalizeServerNotificationPreferences,
  openOsNotificationSettings,
  patchNotificationPreferences,
  PUSH_DEVICES_QUERY_KEY,
  removePushDevice,
  updateMobilePushDeviceEnabled,
  type InstanceMobilePushStatus,
  type MobilePushRegistrationState,
  type NotificationBadgeMode,
  type NotificationCategoryKey,
  type NotificationCategoryPreferences,
  type NotificationDeviceItem,
  type NotificationDeviceKind,
  type NotificationPreferencePatch,
  type OsNotificationPermission,
  type SyncedNotificationPreferences,
} from './notifications-settings-service';

export type {
  InstanceMobilePushStatus,
  MobilePushRegistrationState,
  NotificationBadgeMode,
  NotificationCategoryKey,
  NotificationCategoryPreferences,
  NotificationDeviceItem,
  NotificationDeviceKind,
  OsNotificationPermission,
} from './notifications-settings-service';

export type NotificationDiagnosticRowId =
  | 'os-permission'
  | 'categories'
  | 'this-device'
  | 'instance-push'
  | 'last-push';

export type NotificationDiagnosticSeverity = 'ok' | 'warn' | 'err' | 'neutral';

export type NotificationDiagnosticFixAction =
  | 'request-os-permission'
  | 'open-os-settings'
  | 'enable-all-categories'
  | 'enable-this-device'
  | 'retry-registration'
  | 'open-admin-settings'
  | 'toggle-admin-guidance';

export interface NotificationDiagnosticRow {
  readonly id: NotificationDiagnosticRowId;
  readonly title: string;
  readonly detail: string;
  readonly severity: NotificationDiagnosticSeverity;
  readonly blocking: boolean;
  readonly actionLabel?: string;
  readonly actionKind?: NotificationDiagnosticFixAction;
  readonly actionAccessibilityLabel?: string;
}

export interface NotificationsSettingsState {
  readonly osPermission: OsNotificationPermission;
  readonly categories: NotificationCategoryPreferences;
  readonly badgeMode: NotificationBadgeMode;
  readonly thisDeviceEnabled: boolean;
  readonly registrationState: MobilePushRegistrationState;
  readonly instancePushStatus: InstanceMobilePushStatus;
  /** True while the initial Instance push status / devices check is still in flight. */
  readonly instancePushLoading?: boolean;
  /** Availability of synced Workspace notification preferences (`'ready'` when omitted). */
  readonly preferencesStatus?: 'ready' | 'loading' | 'unavailable';
  /** Availability of the signed-up push devices list (`'ready'` when omitted). */
  readonly devicesStatus?: 'ready' | 'loading' | 'unavailable';
  /** Optional minimum Outpost server version shown when `instancePushStatus === 'server_unsupported'`. */
  readonly requiredServerVersion?: string | null;
  readonly lastPushArrivedAt: string | null;
  /** Whether local reminder alerts are active when remote mobile push is unavailable. */
  readonly localRemindersActive?: boolean;
  /** Structured native push token unavailability reason (permanent vs. transient). */
  readonly tokenError?: PushTokenError | null;
  /** Epoch ms when `registrationState` entered `'pending'` (used for the >20s hint). */
  readonly pendingSinceMs?: number | null;
  /** True once a manual `Retry check-in` completed while still `'pending'`. */
  readonly pendingManualRetry?: boolean;
  readonly devices: readonly NotificationDeviceItem[];
  readonly isAdmin?: boolean;
  readonly adminMobilePushUrl?: string | null;
}

export interface NotificationsSettingsScreenProps {
  /**
   * Controlled notification settings snapshot (bypasses live fetching when supplied).
   * When omitted in a signed-in runtime, the screen wires itself to live server
   * preferences, unified push devices, `pushManager`, `localReminders`, and OS permissions.
   */
  readonly state?: NotificationsSettingsState;
  /** Optional initial state overrides when running in offline/prototype preview mode. */
  readonly initialState?: Partial<NotificationsSettingsState>;
  /** Explicit API client override for live wiring tests (defaults to `coreRuntime.apiClient`). */
  readonly apiClient?: OutpostApiClient | null;
  /** Explicit auth session override for live wiring tests (defaults to `coreRuntime.authSession`). */
  readonly authSession?: AuthSessionProvider;
  /** Explicit push manager override (defaults to `mobileRuntime.pushManager`). */
  readonly pushManager?: PushManager | null;
  /** Optional native push bridge override for live event subscriptions (`onChallengeVerified`, `onPushToken`). */
  readonly pushBridge?: Pick<
    OutpostPushBridge,
    'addChallengeVerifiedListener' | 'addPushTokenListener'
  > | null;
  /** Explicit local reminders controller override (defaults to `mobileRuntime.localReminders`). */
  readonly localReminders?: LocalRemindersControllerHandle | null;
  /** Injectable OS notification permission adapter (defaults to lazy `expo-notifications`). */
  readonly permissionsAdapter?: PushPermissionsAdapter;
  /** Explicit `/api/v1/me/capabilities` override for tests. */
  readonly meCapabilities?: MeCapabilities | null;
  /** Explicit named capability list override for tests. */
  readonly capabilities?: readonly string[];
  /** Optional platform override (`'ios' | 'android'`) for previews and tests. */
  readonly platform?: 'ios' | 'android';
  /** Optional reference timestamp (ms) for deterministic relative timestamps in tests. */
  readonly nowMs?: number;
  readonly busy?: boolean;
  readonly errorMessage?: string | null;
  readonly onRequestOsPermission?: () => Promise<void> | void;
  readonly onOpenOsNotificationSettings?: () => Promise<void> | void;
  readonly onToggleCategory?: (
    key: NotificationCategoryKey,
    next: boolean,
  ) => Promise<void> | void;
  readonly onEnableAllCategories?: () => Promise<void> | void;
  readonly onToggleThisDevice?: (next: boolean) => Promise<void> | void;
  readonly onRetryRegistration?: () => Promise<void> | void;
  readonly onOpenAdminMobilePush?: () => Promise<void> | void;
  readonly onSelectBadgeMode?: (mode: NotificationBadgeMode) => Promise<void> | void;
  readonly onToggleDeviceEnabled?: (deviceId: string, next: boolean) => Promise<void> | void;
  readonly onRemoveDevice?: (deviceId: string) => Promise<void> | void;
  readonly onRefresh?: () => Promise<void>;
  /** Injectable browser opener for Admin handoff (defaults to `expo-web-browser` with `Linking` fallback). */
  readonly openWebBrowser?: (url: string) => Promise<void>;
}

/** Maximum number of non-current devices shown before the `Show all` disclosure. */
export const NOTIFICATION_DEVICES_DEFAULT_OTHER_LIMIT = 5;

const DEFAULT_MOBILE_PUSH_MIN_SERVER_VERSION =
  getCapabilityMinServerVersion(MOBILE_CAPABILITIES.MOBILE_PUSH) ?? '1.0.4';

const APPEARANCE_PREFERENCES_QUERY_HASH = hashKey(APPEARANCE_PREFERENCES_QUERY_KEY);

export function isPendingCheckInStalled(
  state: Pick<
    NotificationsSettingsState,
    'registrationState' | 'pendingSinceMs' | 'pendingManualRetry'
  >,
  nowMs: number,
): boolean {
  if (state.registrationState !== 'pending') {
    return false;
  }
  if (state.pendingManualRetry) {
    return true;
  }
  if (
    typeof state.pendingSinceMs === 'number' &&
    Number.isFinite(state.pendingSinceMs) &&
    nowMs - state.pendingSinceMs >= PENDING_TROUBLESHOOTING_HINT_DELAY_MS
  ) {
    return true;
  }
  return false;
}

export function isApnsTokenPendingStalled(
  state: Pick<
    NotificationsSettingsState,
    'tokenError' | 'pendingSinceMs' | 'pendingManualRetry'
  >,
  nowMs: number,
): boolean {
  if (state.tokenError?.reason !== 'apns_token_pending') {
    return false;
  }
  if (state.pendingManualRetry) {
    return true;
  }
  if (
    typeof state.pendingSinceMs === 'number' &&
    Number.isFinite(state.pendingSinceMs) &&
    nowMs - state.pendingSinceMs >= PENDING_TROUBLESHOOTING_HINT_DELAY_MS
  ) {
    return true;
  }
  return false;
}

function formatPermanentTokenLimitDetail(tokenError: PushTokenError): string {
  switch (tokenError.reason) {
    case 'firebase_not_configured':
      return "Remote push isn't configured in this Android build (Firebase is not set up). Local alerts still work for Calendar, Task, and Follow-up reminders.";
    case 'apns_environment_unsupported':
      return "Apple Push Notification service isn't available in this environment (such as iOS Simulator or a build without push entitlements). Local alerts still work for Calendar, Task, and Follow-up reminders.";
    case 'native_module_unavailable':
    default:
      return "Remote push isn't available in this build. Local alerts still work for Calendar, Task, and Follow-up reminders.";
  }
}

function formatTransientTokenErrorDetail(tokenError: PushTokenError): string {
  const detail = tokenError.message?.trim();
  if (tokenError.reason === 'token_fetch_failed') {
    return detail
      ? `Couldn't get a push token from Google Play Services (${detail}). Check your connection and try again.`
      : "Couldn't get a push token from Google Play Services. Check your connection and try again.";
  }
  return detail
    ? `Couldn't register with Apple Push Notification service (${detail}). Check your connection and try again.`
    : "Couldn't register with Apple Push Notification service. Check your connection and try again.";
}

function formatPendingTroubleshootingHint(platform?: 'ios' | 'android'): string {
  if (platform === 'android') {
    return "Device check-in is still pending. Check that your VPN or Tailscale connection can reach your Instance, Google Play Services is online, and battery restrictions aren't blocking Outpost.";
  }
  if (platform === 'ios') {
    return "Device check-in is still pending. Check that your VPN or Tailscale connection can reach your Instance, Apple Push Notification service (APNs) is reachable, and battery or Low Power Mode restrictions aren't blocking delivery.";
  }
  return "Device check-in is still pending. Check that your VPN or Tailscale connection can reach your Instance, Play Services / APNs connectivity is working, and battery restrictions aren't blocking Outpost.";
}

function syncedNotificationPreferencesEqual(
  a: SyncedNotificationPreferences,
  b: SyncedNotificationPreferences,
): boolean {
  return (
    a.badgeMode === b.badgeMode &&
    a.etag === b.etag &&
    a.categories.mail === b.categories.mail &&
    a.categories.mailFollowup === b.categories.mailFollowup &&
    a.categories.calendar === b.categories.calendar &&
    a.categories.tasks === b.categories.tasks
  );
}

/**
 * Formats platform-accurate Badge style help copy (ADR-0026):
 * distinguishes iPhone, iPad, and Android launcher badge behavior.
 */
export function formatBadgeStyleHelpText(
  platform: 'ios' | 'android',
  isPad: boolean = false,
): string {
  if (platform === 'android') {
    return 'On Android, launcher badges reflect active notifications. Inside Outpost, Dot and Count both work.';
  }
  const deviceName = isPad ? 'iPad' : 'iPhone';
  return `On ${deviceName}, Dot hides the home screen badge and Count shows unread Inbox mail plus due tasks. Inside Outpost, Dot and Count both work.`;
}

/**
 * Formats the enabled local-reminder categories (`Calendar`, `Task`, `Follow-up`)
 * as a natural English list, or returns `null` when all three are off.
 */
export function formatLocalReminderCategoriesSummary(
  categories: NotificationCategoryPreferences,
): string | null {
  const enabled: string[] = [];
  if (categories.calendar) {
    enabled.push('Calendar');
  }
  if (categories.tasks) {
    enabled.push('Task');
  }
  if (categories.mailFollowup) {
    enabled.push('Follow-up');
  }
  if (enabled.length === 0) {
    return null;
  }
  if (enabled.length === 1) {
    return enabled[0]!;
  }
  if (enabled.length === 2) {
    return `${enabled[0]} and ${enabled[1]}`;
  }
  return `${enabled[0]}, ${enabled[1]}, and ${enabled[2]}`;
}

function useOptionalQueryClient() {
  try {
    return useQueryClient();
  } catch {
    return null;
  }
}

export const NOTIFICATION_BADGE_MODE_OPTIONS: readonly {
  readonly value: NotificationBadgeMode;
  readonly label: string;
}[] = [
  { value: 'dot', label: 'Dot' },
  { value: 'count', label: 'Count' },
  { value: 'off', label: 'Off' },
];

export const NOTIFICATION_CATEGORY_ITEMS: readonly {
  readonly key: NotificationCategoryKey;
  readonly testIdSuffix: string;
  readonly label: string;
  readonly enabledDescription: string;
  readonly noMobilePushDescription?: string;
}[] = [
  {
    key: 'mail',
    testIdSuffix: 'mail',
    label: 'New mail',
    enabledDescription: 'Alert when new mail arrives in All Inboxes.',
    noMobilePushDescription:
      'Requires mobile push on your Instance. Outpost never polls mail in the background.',
  },
  {
    key: 'mailFollowup',
    testIdSuffix: 'mail-followup',
    label: 'Follow-up reminders',
    enabledDescription: 'Alert when a Mail follow-up reminder becomes due.',
  },
  {
    key: 'calendar',
    testIdSuffix: 'calendar',
    label: 'Calendar reminders',
    enabledDescription: 'Alert before upcoming Calendar events.',
  },
  {
    key: 'tasks',
    testIdSuffix: 'tasks',
    label: 'Task reminders',
    enabledDescription: 'Alert when a Task reminder is due.',
  },
];

async function defaultOpenWebBrowser(url: string): Promise<void> {
  try {
    await WebBrowser.openBrowserAsync(url);
  } catch {
    await Linking.openURL(url);
  }
}

/**
 * Builds the canonical HTTPS URL for Admin -> General where mobile push enrollment lives.
 * Returns `null` for missing or non-HTTPS URLs.
 */
export function buildWebAdminMobilePushUrl(
  instanceUrl: string | null | undefined,
): string | null {
  const trimmed = instanceUrl?.trim();
  if (!trimmed) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    return null;
  }
  return `${parsed.origin}/admin/general#mobile-push`;
}

function parseTimestampMs(iso: string | null | undefined): number {
  if (!iso) {
    return 0;
  }
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? 0 : ms;
}

/**
 * Formats an ISO timestamp as concise relative time (e.g. `"4m ago"`, `"2h ago"`, `"3d ago"`).
 */
export function formatNotificationRelativeTime(
  iso: string | null | undefined,
  nowMs: number = Date.now(),
): string {
  if (!iso) {
    return 'Never';
  }
  const ts = parseTimestampMs(iso);
  if (ts === 0) {
    return iso;
  }
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 60) {
    return 'Just now';
  }
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) {
    return `${diffMin}m ago`;
  }
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) {
    return `${diffHours}h ago`;
  }
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 30) {
    return `${diffDays}d ago`;
  }
  const diffMonths = Math.floor(diffDays / 30);
  if (diffMonths < 12) {
    return `${diffMonths}mo ago`;
  }
  return new Date(ts).toLocaleDateString();
}

export type NotificationDeviceAttentionPillKind =
  | 'pending'
  | 'needs_reregister'
  | 'system_alerts_off'
  | 'paused';

export type NotificationDeviceAttentionPillTone = 'warn' | 'err' | 'muted';

export interface NotificationDeviceAttentionPill {
  readonly kind: NotificationDeviceAttentionPillKind;
  readonly label: string;
  readonly tone: NotificationDeviceAttentionPillTone;
}

/**
 * Returns every independent attention pill for a mobile device (1:1 parity with Web)
 * so `Paused` never masks `Pending`, `Needs re-register`, or `System alerts off`.
 */
export function getNotificationDeviceAttentionPills(
  device: Pick<
    NotificationDeviceItem,
    'kind' | 'enabled' | 'registrationState' | 'osNotificationsEnabled'
  >,
): readonly NotificationDeviceAttentionPill[] {
  if (device.kind === 'browser') {
    return [];
  }
  const pills: NotificationDeviceAttentionPill[] = [];
  if (device.registrationState === 'pending') {
    pills.push({ kind: 'pending', label: 'Pending', tone: 'warn' });
  }
  if (device.registrationState === 'needs_reregister') {
    pills.push({ kind: 'needs_reregister', label: 'Needs re-register', tone: 'err' });
  }
  if (device.osNotificationsEnabled === false) {
    pills.push({ kind: 'system_alerts_off', label: 'System alerts off', tone: 'warn' });
  }
  if (!device.enabled) {
    pills.push({ kind: 'paused', label: 'Paused', tone: 'muted' });
  }
  return pills;
}

export function formatNotificationDeviceKind(kind: NotificationDeviceKind): string {
  switch (kind) {
    case 'ios':
      return 'iOS';
    case 'android':
      return 'Android';
    case 'browser':
    default:
      return 'Browser';
  }
}

/**
 * Sorts unified notification devices with `This device` pinned first and all other
 * devices ordered by most recent activity (`lastPushAt ?? lastSeenAt ?? createdAt`).
 */
export function sortNotificationDevices(
  devices: readonly NotificationDeviceItem[],
): readonly NotificationDeviceItem[] {
  return [...devices].sort((a, b) => {
    if (a.current !== b.current) {
      return a.current ? -1 : 1;
    }
    const aActivity = parseTimestampMs(a.lastPushAt ?? a.lastSeenAt ?? a.createdAt);
    const bActivity = parseTimestampMs(b.lastPushAt ?? b.lastSeenAt ?? b.createdAt);
    if (aActivity !== bActivity) {
      return bActivity - aActivity;
    }
    const aCreated = parseTimestampMs(a.createdAt);
    const bCreated = parseTimestampMs(b.createdAt);
    if (aCreated !== bCreated) {
      return bCreated - aCreated;
    }
    return a.id.localeCompare(b.id);
  });
}

export interface PartitionedNotificationDevices {
  readonly visible: readonly NotificationDeviceItem[];
  readonly hiddenCount: number;
  readonly totalCount: number;
}

/**
 * Pins `This device` first, shows up to `otherLimit` (default 5) most recently active
 * other devices, and reports how many additional devices remain behind `Show all`.
 */
export function partitionNotificationDevices(
  devices: readonly NotificationDeviceItem[],
  showAll: boolean,
  otherLimit: number = NOTIFICATION_DEVICES_DEFAULT_OTHER_LIMIT,
): PartitionedNotificationDevices {
  const sorted = sortNotificationDevices(devices);
  if (showAll) {
    return {
      visible: sorted,
      hiddenCount: 0,
      totalCount: sorted.length,
    };
  }
  const currentDevices = sorted.filter((device) => device.current);
  const otherDevices = sorted.filter((device) => !device.current);
  const visibleOthers = otherDevices.slice(0, otherLimit);
  const hiddenCount = Math.max(0, otherDevices.length - visibleOthers.length);
  return {
    visible: [...currentDevices, ...visibleOthers],
    hiddenCount,
    totalCount: sorted.length,
  };
}

export function areAllCategoriesOff(categories: NotificationCategoryPreferences): boolean {
  return (
    !categories.mail &&
    !categories.mailFollowup &&
    !categories.calendar &&
    !categories.tasks
  );
}

/**
 * Builds the ordered 5-step diagnostic status checklist:
 * 1. OS permission
 * 2. Workspace category switches
 * 3. This device's push switch & registration state
 * 4. Instance mobile push status (with Admin guidance)
 * 5. Last push arrived
 */
export function buildNotificationDiagnosticRows(
  state: NotificationsSettingsState,
  options?: { readonly nowMs?: number; readonly platform?: 'ios' | 'android' },
): readonly NotificationDiagnosticRow[] {
  const nowMs = options?.nowMs ?? Date.now();
  const rows: NotificationDiagnosticRow[] = [];

  // 1. OS permission
  if (state.osPermission === 'granted') {
    rows.push({
      id: 'os-permission',
      title: 'Device notifications',
      detail: 'Allowed in system settings.',
      severity: 'ok',
      blocking: false,
    });
  } else if (state.osPermission === 'undetermined') {
    rows.push({
      id: 'os-permission',
      title: 'Device notifications',
      detail: 'Not enabled yet. Allow notifications so Outpost can alert you.',
      severity: 'warn',
      blocking: true,
      actionLabel: 'Allow notifications',
      actionKind: 'request-os-permission',
      actionAccessibilityLabel: 'Allow notifications on this device',
    });
  } else {
    rows.push({
      id: 'os-permission',
      title: 'Device notifications',
      detail: 'Blocked in system settings. Turn notifications back on for Outpost to receive alerts.',
      severity: 'err',
      blocking: true,
      actionLabel: 'Open settings',
      actionKind: 'open-os-settings',
      actionAccessibilityLabel: 'Open device notification settings',
    });
  }

  // 2. Workspace category switches
  if (state.preferencesStatus === 'loading') {
    rows.push({
      id: 'categories',
      title: 'Workspace categories',
      detail: 'Checking Workspace notification categories…',
      severity: 'neutral',
      blocking: false,
    });
  } else if (state.preferencesStatus === 'unavailable') {
    rows.push({
      id: 'categories',
      title: 'Workspace categories',
      detail: "Unavailable while offline. Couldn't load your Workspace notification categories.",
      severity: 'neutral',
      blocking: false,
    });
  } else {
    const enabledCategoryLabels = NOTIFICATION_CATEGORY_ITEMS.filter(
      (item) => state.categories[item.key],
    ).map((item) => item.label);
    if (enabledCategoryLabels.length === 0) {
      rows.push({
        id: 'categories',
        title: 'Workspace categories',
        detail: 'All four notification categories are turned off for your Workspace.',
        severity: 'warn',
        blocking: true,
        actionLabel: 'Turn all on',
        actionKind: 'enable-all-categories',
        actionAccessibilityLabel: 'Turn on all notification categories',
      });
    } else {
      const summary =
        enabledCategoryLabels.length === NOTIFICATION_CATEGORY_ITEMS.length
          ? 'All 4 categories are on.'
          : `${enabledCategoryLabels.length} of ${NOTIFICATION_CATEGORY_ITEMS.length} on · ${enabledCategoryLabels.join(', ')}.`;
      rows.push({
        id: 'categories',
        title: 'Workspace categories',
        detail: summary,
        severity: 'ok',
        blocking: false,
      });
    }
  }

  // 3. This device's push switch & registration state
  if (!state.thisDeviceEnabled) {
    rows.push({
      id: 'this-device',
      title: 'This device',
      detail: 'Notifications are turned off on this device.',
      severity: 'warn',
      blocking: true,
      actionLabel: 'Turn on',
      actionKind: 'enable-this-device',
      actionAccessibilityLabel: 'Turn on notifications on this device',
    });
  } else if (state.instancePushLoading) {
    rows.push({
      id: 'this-device',
      title: 'This device',
      detail: 'Checking notification registration for this device…',
      severity: 'neutral',
      blocking: false,
    });
  } else if (state.instancePushStatus === 'unavailable') {
    rows.push({
      id: 'this-device',
      title: 'This device',
      detail: 'Unavailable while offline. Could not check push registration for this device.',
      severity: 'neutral',
      blocking: false,
    });
  } else if (state.instancePushStatus !== 'enabled') {
    if (state.localRemindersActive !== false) {
      if (state.osPermission !== 'granted') {
        rows.push({
          id: 'this-device',
          title: 'This device',
          detail: 'Allow device notifications to use local reminder alerts.',
          severity: 'warn',
          blocking: false,
        });
      } else if (state.preferencesStatus === 'unavailable') {
        rows.push({
          id: 'this-device',
          title: 'This device',
          detail: 'On for this device · Local alerts cover enabled reminder categories.',
          severity: 'ok',
          blocking: false,
        });
      } else {
        const localCategorySummary = formatLocalReminderCategoriesSummary(state.categories);
        rows.push({
          id: 'this-device',
          title: 'This device',
          detail: localCategorySummary
            ? `On for this device · Local alerts cover ${localCategorySummary} reminders.`
            : 'On for this device · No local reminder categories are turned on.',
          severity: 'ok',
          blocking: false,
        });
      }
    } else {
      rows.push({
        id: 'this-device',
        title: 'This device',
        detail: 'Local reminder alerts are not scheduled on this device yet.',
        severity: 'warn',
        blocking: true,
        actionLabel: 'Sync reminders',
        actionKind: 'retry-registration',
        actionAccessibilityLabel: 'Sync local reminder alerts',
      });
    }
  } else if (state.registrationState === 'active') {
    rows.push({
      id: 'this-device',
      title: 'This device',
      detail: 'On and registered for instant zero-content push.',
      severity: 'ok',
      blocking: false,
    });
  } else if (state.tokenError?.permanent) {
    rows.push({
      id: 'this-device',
      title: 'This device',
      detail: formatPermanentTokenLimitDetail(state.tokenError),
      severity: 'neutral',
      blocking: false,
    });
  } else if (state.tokenError?.reason === 'apns_token_pending') {
    if (isApnsTokenPendingStalled(state, nowMs)) {
      rows.push({
        id: 'this-device',
        title: 'This device',
        detail:
          'Still waiting for Apple Push Notification service token. Check your network connection and try again.',
        severity: 'warn',
        blocking: true,
        actionLabel: 'Retry',
        actionKind: 'retry-registration',
        actionAccessibilityLabel: 'Retry Apple Push Notification service registration',
      });
    } else {
      rows.push({
        id: 'this-device',
        title: 'This device',
        detail: 'Waiting for Apple Push Notification service token…',
        severity: 'neutral',
        blocking: false,
      });
    }
  } else if (state.tokenError) {
    rows.push({
      id: 'this-device',
      title: 'This device',
      detail: formatTransientTokenErrorDetail(state.tokenError),
      severity: 'err',
      blocking: true,
      actionLabel: 'Retry',
      actionKind: 'retry-registration',
      actionAccessibilityLabel: 'Retry push token registration',
    });
  } else if (state.registrationState === 'pending') {
    if (isPendingCheckInStalled(state, nowMs)) {
      rows.push({
        id: 'this-device',
        title: 'This device',
        detail: formatPendingTroubleshootingHint(options?.platform),
        severity: 'warn',
        blocking: true,
        actionLabel: 'Retry check-in',
        actionKind: 'retry-registration',
        actionAccessibilityLabel: 'Retry device push check-in',
      });
    } else {
      rows.push({
        id: 'this-device',
        title: 'This device',
        detail: 'Finishing secure device check-in with your Instance…',
        severity: 'neutral',
        blocking: false,
      });
    }
  } else if (state.registrationState === 'needs_reregister') {
    rows.push({
      id: 'this-device',
      title: 'This device',
      detail: 'This device needs to re-register to resume push alerts.',
      severity: 'err',
      blocking: true,
      actionLabel: 'Re-register',
      actionKind: 'retry-registration',
      actionAccessibilityLabel: 'Re-register this device for push notifications',
    });
  } else {
    rows.push({
      id: 'this-device',
      title: 'This device',
      detail: 'Not registered for mobile push yet.',
      severity: 'warn',
      blocking: true,
      actionLabel: 'Register device',
      actionKind: 'retry-registration',
      actionAccessibilityLabel: 'Register this device for push notifications',
    });
  }

  // 4. Instance mobile push status (with Admin guidance)
  const canOpenAdminSettings = Boolean(state.isAdmin && state.adminMobilePushUrl);
  if (state.instancePushLoading) {
    rows.push({
      id: 'instance-push',
      title: 'Instance mobile push',
      detail: 'Checking Instance mobile push status…',
      severity: 'neutral',
      blocking: false,
    });
  } else if (state.instancePushStatus === 'unavailable') {
    rows.push({
      id: 'instance-push',
      title: 'Instance mobile push',
      detail: 'Unavailable while offline. Could not check Instance mobile push status.',
      severity: 'neutral',
      blocking: false,
    });
  } else if (state.instancePushStatus === 'enabled') {
    rows.push({
      id: 'instance-push',
      title: 'Instance mobile push',
      detail: 'Enabled on this Instance. New mail and reminders arrive even when Outpost is closed.',
      severity: 'ok',
      blocking: false,
    });
  } else if (state.instancePushStatus === 'disabled') {
    rows.push({
      id: 'instance-push',
      title: 'Instance mobile push',
      detail:
        'Off on this Instance. Local alerts still cover Calendar, Task, and Follow-up reminders, but new-mail alerts require an Admin to turn on mobile push in Admin → General.',
      severity: 'warn',
      blocking: true,
      actionLabel: canOpenAdminSettings ? 'Open Admin settings' : 'How to enable',
      actionKind: canOpenAdminSettings ? 'open-admin-settings' : 'toggle-admin-guidance',
      actionAccessibilityLabel: canOpenAdminSettings
        ? 'Open Admin General settings to enable mobile push'
        : 'View Admin instructions for enabling mobile push',
    });
  } else if (state.instancePushStatus === 'revoked') {
    rows.push({
      id: 'instance-push',
      title: 'Instance mobile push',
      detail:
        'Mobile push was revoked for this Instance. Local reminders still work, while new-mail alerts stay paused until an Admin checks Admin → General.',
      severity: 'err',
      blocking: true,
      actionLabel: canOpenAdminSettings ? 'Open Admin settings' : 'How to resolve',
      actionKind: canOpenAdminSettings ? 'open-admin-settings' : 'toggle-admin-guidance',
      actionAccessibilityLabel: canOpenAdminSettings
        ? 'Open Admin General settings to resolve mobile push revocation'
        : 'View Admin instructions for resolving mobile push revocation',
    });
  } else {
    const gateCopy = formatCapabilityGateMessage(
      MOBILE_CAPABILITIES.MOBILE_PUSH,
      state.requiredServerVersion,
    );
    rows.push({
      id: 'instance-push',
      title: 'Instance mobile push',
      detail: `${gateCopy} for remote mobile push. Local reminder alerts remain available on this device.`,
      severity: 'warn',
      blocking: true,
      actionLabel: 'How to upgrade',
      actionKind: 'toggle-admin-guidance',
      actionAccessibilityLabel: 'View details about upgrading your Outpost server for mobile push',
    });
  }

  // 5. Last push arrived
  if (state.lastPushArrivedAt) {
    rows.push({
      id: 'last-push',
      title: 'Last push arrived',
      detail: `${formatNotificationRelativeTime(state.lastPushArrivedAt, nowMs)}`,
      severity: 'ok',
      blocking: false,
    });
  } else {
    rows.push({
      id: 'last-push',
      title: 'Last push arrived',
      detail:
        state.instancePushStatus === 'unavailable'
          ? 'Unavailable while offline.'
          : state.instancePushStatus === 'enabled'
            ? 'No push received on this device yet.'
            : 'Remote push is not active on this Instance.',
      severity: 'neutral',
      blocking: false,
    });
  }

  return rows;
}

/**
 * Deterministic placeholder state for screen-first mobile review (#1167).
 * Includes `This device` + 7 other devices so the `5 most recently active + Show all`
 * list behavior can be inspected directly on phone and tablet layouts.
 */
export function createPlaceholderNotificationsState(options?: {
  readonly platform?: 'ios' | 'android';
  readonly isAdmin?: boolean;
  readonly adminMobilePushUrl?: string | null;
  readonly nowMs?: number;
}): NotificationsSettingsState {
  const platform = options?.platform ?? (Platform.OS === 'android' ? 'android' : 'ios');
  const nowMs = options?.nowMs ?? Date.now();
  const minutesAgo = (minutes: number) => new Date(nowMs - minutes * 60_000).toISOString();
  const hoursAgo = (hours: number) => new Date(nowMs - hours * 3_600_000).toISOString();
  const daysAgo = (days: number) => new Date(nowMs - days * 86_400_000).toISOString();

  const currentLabel = platform === 'android' ? 'Pixel 9 Pro' : 'iPhone 16 Pro';

  return {
    osPermission: 'granted',
    categories: {
      mail: true,
      mailFollowup: true,
      calendar: true,
      tasks: true,
    },
    badgeMode: 'dot',
    thisDeviceEnabled: true,
    registrationState: 'active',
    instancePushStatus: 'enabled',
    requiredServerVersion: DEFAULT_MOBILE_PUSH_MIN_SERVER_VERSION,
    lastPushArrivedAt: minutesAgo(4),
    localRemindersActive: false,
    isAdmin: options?.isAdmin ?? false,
    adminMobilePushUrl: options?.adminMobilePushUrl ?? null,
    devices: [
      {
        id: 'mpd_current',
        kind: platform,
        label: currentLabel,
        current: true,
        enabled: true,
        registrationState: 'active',
        osNotificationsEnabled: true,
        createdAt: daysAgo(14),
        lastSeenAt: minutesAgo(1),
        lastPushAt: minutesAgo(4),
      },
      {
        id: 'mpd_ipad_air',
        kind: 'ios',
        label: 'iPad Air',
        current: false,
        enabled: true,
        registrationState: 'active',
        osNotificationsEnabled: true,
        createdAt: daysAgo(28),
        lastSeenAt: minutesAgo(18),
        lastPushAt: minutesAgo(22),
      },
      {
        id: 'wps_chrome_mac',
        kind: 'browser',
        label: 'Chrome on Mac',
        current: false,
        enabled: true,
        createdAt: daysAgo(40),
        lastSeenAt: hoursAgo(1),
        lastPushAt: hoursAgo(2),
      },
      {
        id: 'mpd_pixel_work',
        kind: 'android',
        label: 'Galaxy S24',
        current: false,
        enabled: true,
        registrationState: 'active',
        osNotificationsEnabled: true,
        createdAt: daysAgo(35),
        lastSeenAt: hoursAgo(5),
        lastPushAt: hoursAgo(6),
      },
      {
        id: 'wps_firefox_linux',
        kind: 'browser',
        label: 'Firefox on Linux',
        current: false,
        enabled: true,
        createdAt: daysAgo(52),
        lastSeenAt: daysAgo(1),
        lastPushAt: daysAgo(1),
      },
      {
        id: 'wps_safari_macbook',
        kind: 'browser',
        label: 'Safari on MacBook Pro',
        current: false,
        enabled: true,
        createdAt: daysAgo(60),
        lastSeenAt: daysAgo(3),
        lastPushAt: daysAgo(4),
      },
      {
        id: 'wps_brave_windows',
        kind: 'browser',
        label: 'Brave on Windows',
        current: false,
        enabled: true,
        createdAt: daysAgo(68),
        lastSeenAt: daysAgo(9),
        lastPushAt: daysAgo(11),
      },
      {
        id: 'mpd_ipad_mini',
        kind: 'ios',
        label: 'iPad mini',
        current: false,
        enabled: false,
        registrationState: 'active',
        osNotificationsEnabled: true,
        createdAt: daysAgo(74),
        lastSeenAt: daysAgo(18),
        lastPushAt: daysAgo(21),
      },
    ],
  };
}

function pickNewestIsoTimestamp(
  a: string | null | undefined,
  b: string | null | undefined,
): string | null {
  const aMs = parseTimestampMs(a);
  const bMs = parseTimestampMs(b);
  if (aMs === 0 && bMs === 0) {
    return a?.trim() || b?.trim() || null;
  }
  return aMs >= bMs ? (a ?? null) : (b ?? null);
}

/**
 * User Settings -> Notifications screen (#1167, #1184, Spec #1161):
 * - Ordered 5-step diagnostic status checklist at the top with one direct fix action
 *   button on every blocking row.
 * - Badge style (`Dot` / `Count` / `Off`) synced via `PATCH /api/v1/me/preferences`
 *   (`If-Match`) with short iPhone-specific help text.
 * - Shared four Workspace category switches (`New mail`, `Follow-up reminders`,
 *   `Calendar reminders`, `Task reminders`) with automatic first-enable all-four flip.
 * - Per-device push toggle for this device (`PATCH /api/v1/push/mobile/devices/{id}` +
 *   `pushManager.setDeviceEnabled`) and local reminder alert fallback.
 * - Unified "Devices signed up for notifications" list (`GET /api/v1/push/devices`,
 *   `This device` pinned + 5 most recently active + `Show all`, with Remove).
 * - Contextual-only OS permission prompting and ADR-0037 capability gating.
 */
export function NotificationsSettingsScreen({
  state: controlledState,
  initialState,
  apiClient: explicitApiClient,
  authSession: explicitAuthSession,
  pushManager: explicitPushManager,
  pushBridge: explicitPushBridge,
  localReminders: explicitLocalReminders,
  permissionsAdapter: explicitPermissionsAdapter,
  meCapabilities: explicitMeCapabilities,
  capabilities: explicitCapabilities,
  platform: explicitPlatform,
  nowMs,
  busy = false,
  errorMessage = null,
  onRequestOsPermission,
  onOpenOsNotificationSettings,
  onToggleCategory,
  onEnableAllCategories,
  onToggleThisDevice,
  onRetryRegistration,
  onOpenAdminMobilePush,
  onSelectBadgeMode,
  onToggleDeviceEnabled,
  onRemoveDevice,
  onRefresh,
  openWebBrowser = defaultOpenWebBrowser,
}: NotificationsSettingsScreenProps = {}) {
  const coreRuntime = useOptionalCoreRuntime();
  const mobileRuntime = useOptionalMobileRuntime();
  const queryClient = useOptionalQueryClient();
  const { theme } = useTheme();
  const { colorMode, colors, radii, shadows, spacing, surfaceMetrics, typography } = theme;

  const platform: 'ios' | 'android' =
    explicitPlatform ?? (Platform.OS === 'android' ? 'android' : 'ios');
  const isIosPad =
    platform === 'ios' && Boolean((Platform as { isPad?: boolean }).isPad);

  const resolvedAuthSession = explicitAuthSession ?? coreRuntime?.authSession;
  const resolvedApiClient =
    explicitApiClient !== undefined ? explicitApiClient : (coreRuntime?.apiClient ?? null);
  const resolvedPushManager =
    explicitPushManager !== undefined ? explicitPushManager : (mobileRuntime?.pushManager ?? null);
  const resolvedLocalReminders =
    explicitLocalReminders !== undefined
      ? explicitLocalReminders
      : (mobileRuntime?.localReminders ?? null);
  const resolvedPermissionsAdapter = useMemo(
    () => explicitPermissionsAdapter ?? createDefaultNotificationsPermissionsAdapter(),
    [explicitPermissionsAdapter],
  );

  const authState = resolvedAuthSession?.state;
  const userProfile = mobileRuntime?.userProfile;
  const derivedIsAdmin =
    userProfile?.isAdmin ??
    (authState?.status === 'signed_in' ? Boolean(authState.isAdmin) : false);
  const derivedInstanceUrl =
    authState?.status === 'signed_in' || authState?.status === 'app_too_old'
      ? authState.instanceUrl
      : null;
  const derivedAdminUrl = buildWebAdminMobilePushUrl(derivedInstanceUrl);
  const authCapabilities = useMemo(
    () => (authState?.status === 'signed_in' ? authState.capabilities : undefined),
    [authState],
  );

  const isControlled = controlledState !== undefined;
  const isLiveMode = !isControlled && (resolvedApiClient !== null || resolvedPushManager !== null);

  const [mountNowMs, setMountNowMs] = useState<number>(() => Date.now());
  const referenceNowMs = nowMs ?? mountNowMs;

  // Subscribe to PushManager snapshot when in live mode.
  const subscribePushManager = useCallback(
    (listener: () => void) =>
      resolvedPushManager ? resolvedPushManager.subscribe(listener) : () => undefined,
    [resolvedPushManager],
  );
  const getPushManagerSnapshot = useCallback(
    () => (resolvedPushManager ? resolvedPushManager.getSnapshot() : null),
    [resolvedPushManager],
  );
  const pushSnapshot = useSyncExternalStore(
    subscribePushManager,
    getPushManagerSnapshot,
    getPushManagerSnapshot,
  );

  // Live state backing Preferences, Capabilities, Unified Devices, OS Permissions & Local Reminders.
  const readCachedNotificationPrefs = useCallback((): SyncedNotificationPreferences | null => {
    if (!queryClient) {
      return null;
    }
    const cached = queryClient.getQueryData<Partial<ServerPreferences>>(
      APPEARANCE_PREFERENCES_QUERY_KEY,
    );
    if (!cached || typeof cached !== 'object') {
      return null;
    }
    return normalizeServerNotificationPreferences(cached);
  }, [queryClient]);

  const initialCachedPrefs = isLiveMode ? readCachedNotificationPrefs() : null;

  const [syncedPrefs, setSyncedPrefs] = useState<SyncedNotificationPreferences>(
    () => initialCachedPrefs ?? DEFAULT_SYNCED_NOTIFICATION_PREFERENCES,
  );
  const [hasConfirmedPrefsForClient, setHasConfirmedPrefsForClient] =
    useState<OutpostApiClient | null>(() =>
      initialCachedPrefs && resolvedApiClient ? resolvedApiClient : null,
    );
  const [prefsFetchState, setPrefsFetchState] = useState<{
    readonly status: 'loading' | 'ready' | 'error';
    readonly errorMessage: string | null;
    readonly forClient: OutpostApiClient | null;
    readonly forToken: number;
  }>({
    status: 'loading',
    errorMessage: null,
    forClient: null,
    forToken: 0,
  });
  const [loadedMeCapabilities, setLoadedMeCapabilities] = useState<MeCapabilities | null>(null);
  const [liveDevices, setLiveDevices] = useState<readonly NotificationDeviceItem[]>([]);
  const [hasConfirmedDevicesForClient, setHasConfirmedDevicesForClient] =
    useState<OutpostApiClient | null>(null);
  const [devicesFetchState, setDevicesFetchState] = useState<{
    readonly status: 'ok' | 'unsupported' | 'error';
    readonly errorMessage: string | null;
    readonly forClient: OutpostApiClient | null;
    readonly forToken: number;
  } | null>(null);
  const [devicesMeta, setDevicesMeta] = useState<{
    readonly mobilePushEnabled: boolean;
    readonly mobilePushRevoked: boolean;
    readonly webPushEnabled: boolean;
  }>({
    mobilePushEnabled: false,
    mobilePushRevoked: false,
    webPushEnabled: false,
  });
  const [liveOsPermission, setLiveOsPermission] = useState<OsNotificationPermission | null>(null);
  const [localRemindersRevision, setLocalRemindersRevision] = useState(0);
  const [localThisDeviceEnabledOverride, setLocalThisDeviceEnabledOverride] = useState<
    boolean | null
  >(null);
  const [liveActionBusy, setLiveActionBusy] = useState(false);
  const [liveError, setLiveError] = useState<string | null>(null);
  const [liveReloadToken, setLiveReloadToken] = useState(0);
  const [fallbackPendingSinceMs, setFallbackPendingSinceMs] = useState<number | null>(null);
  const [fallbackPendingManualRetry, setFallbackPendingManualRetry] = useState(false);

  const prefsLoadState: 'idle' | 'loading' | 'ready' | 'error' =
    !isLiveMode || !resolvedApiClient
      ? 'idle'
      : prefsFetchState.forClient === resolvedApiClient &&
          prefsFetchState.forToken === liveReloadToken
        ? prefsFetchState.status
        : 'loading';

  const prefsError = prefsLoadState === 'error' ? prefsFetchState.errorMessage : null;
  const hasConfirmedPrefs =
    resolvedApiClient !== null && hasConfirmedPrefsForClient === resolvedApiClient;

  const devicesFetchStatus: 'idle' | 'loading' | 'ok' | 'unsupported' | 'error' =
    !isLiveMode || !resolvedApiClient
      ? 'idle'
      : devicesFetchState &&
          devicesFetchState.forClient === resolvedApiClient &&
          devicesFetchState.forToken === liveReloadToken
        ? devicesFetchState.status
        : 'loading';

  const devicesError =
    devicesFetchStatus === 'error' ? (devicesFetchState?.errorMessage ?? null) : null;
  const hasConfirmedDevices =
    resolvedApiClient !== null && hasConfirmedDevicesForClient === resolvedApiClient;

  const mountedRef = useRef(true);
  const prefsReadyRef = useRef(Boolean(initialCachedPrefs));
  const prefsLoadedForClientRef = useRef<OutpostApiClient | null>(
    initialCachedPrefs && resolvedApiClient ? resolvedApiClient : null,
  );
  const etagRef = useRef<string | null>(initialCachedPrefs?.etag ?? null);
  const syncedPrefsRef = useRef<SyncedNotificationPreferences>(
    initialCachedPrefs ?? DEFAULT_SYNCED_NOTIFICATION_PREFERENCES,
  );
  const confirmedPrefsRef = useRef<SyncedNotificationPreferences>(
    initialCachedPrefs ?? DEFAULT_SYNCED_NOTIFICATION_PREFERENCES,
  );
  const mutationSeqRef = useRef(0);
  const devicesLoadSeqRef = useRef(0);
  const liveDevicesRef = useRef<readonly NotificationDeviceItem[]>(liveDevices);
  const pendingMutationCountRef = useRef(0);
  const conflictEpochRef = useRef(0);
  const mutationChainRef = useRef<Promise<void>>(Promise.resolve());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const syncLocalRemindersActiveIndicator = useCallback(() => {
    setLocalRemindersRevision((prev) => prev + 1);
  }, []);

  const readOsPermissionSilently = useCallback(async (): Promise<OsNotificationPermission | null> => {
    try {
      const snapshot = await resolvedPermissionsAdapter.getPermissionsAsync();
      const classified = classifyNotificationPermissionSnapshot(snapshot);
      if (mountedRef.current && classified) {
        setLiveOsPermission(classified);
      }
      return classified;
    } catch {
      return null;
    }
  }, [resolvedPermissionsAdapter]);

  const effectiveMeCapabilities =
    explicitMeCapabilities !== undefined ? explicitMeCapabilities : loadedMeCapabilities;

  const effectiveCapabilities = useMemo(() => {
    if (explicitCapabilities !== undefined) {
      return explicitCapabilities;
    }
    return mergeCapabilities(authCapabilities, effectiveMeCapabilities?.capabilities);
  }, [authCapabilities, effectiveMeCapabilities?.capabilities, explicitCapabilities]);

  // Keep latest capability snapshots in refs so `loadLiveDevices` and the initial load
  // effect have stable identities and never re-trigger when capabilities JSON is fetched.
  const effectiveCapabilitiesRef = useRef(effectiveCapabilities);
  const effectiveMeCapabilitiesRef = useRef(effectiveMeCapabilities);
  const authCapabilitiesRef = useRef(authCapabilities);
  const explicitCapabilitiesRef = useRef(explicitCapabilities);
  const explicitMeCapabilitiesRef = useRef(explicitMeCapabilities);
  const liveReloadTokenRef = useRef(liveReloadToken);
  const resolvedPermissionsAdapterRef = useRef(resolvedPermissionsAdapter);

  useEffect(() => {
    effectiveCapabilitiesRef.current = effectiveCapabilities;
    effectiveMeCapabilitiesRef.current = effectiveMeCapabilities;
    authCapabilitiesRef.current = authCapabilities;
    explicitCapabilitiesRef.current = explicitCapabilities;
    explicitMeCapabilitiesRef.current = explicitMeCapabilities;
    liveReloadTokenRef.current = liveReloadToken;
    resolvedPermissionsAdapterRef.current = resolvedPermissionsAdapter;
    liveDevicesRef.current = liveDevices;
  });

  const loadLiveDevices = useCallback(
    async (options?: {
      readonly signal?: AbortSignal;
      readonly meCapabilities?: MeCapabilities | null;
      readonly capabilities?: readonly string[];
      readonly token?: number;
    }) => {
      if (!resolvedApiClient) {
        return;
      }
      const seq = ++devicesLoadSeqRef.current;
      const token = options?.token ?? liveReloadTokenRef.current;
      const capsToCheck = options?.capabilities ?? effectiveCapabilitiesRef.current;
      const meCapsToCheck =
        options?.meCapabilities !== undefined
          ? options.meCapabilities
          : effectiveMeCapabilitiesRef.current;
      const supported = isServerSupportingMobilePushCapability(capsToCheck, meCapsToCheck);

      if (supported === false) {
        const fallback = await fetchBrowserPushSubscriptionsFallbackWithStatus(resolvedApiClient, {
          signal: options?.signal,
        });
        if (
          mountedRef.current &&
          !options?.signal?.aborted &&
          seq === devicesLoadSeqRef.current
        ) {
          setHasConfirmedDevicesForClient(resolvedApiClient);
          setDevicesFetchState({
            status: 'unsupported',
            errorMessage: null,
            forClient: resolvedApiClient,
            forToken: token,
          });
          setLiveDevices(fallback.devices);
        }
        return;
      }

      const res = await fetchPushDevices(resolvedApiClient, { signal: options?.signal });
      if (!mountedRef.current || options?.signal?.aborted || seq !== devicesLoadSeqRef.current) {
        return;
      }
      if (res.status === 'ok') {
        setHasConfirmedDevicesForClient(resolvedApiClient);
        setLiveDevices(res.devices);
        const currentDevice = res.devices.find(
          (device) => device.current && device.kind !== 'browser',
        );
        if (currentDevice?.registrationState === 'pending') {
          setFallbackPendingSinceMs((prev) => prev ?? Date.now());
        } else {
          setFallbackPendingSinceMs(null);
          setFallbackPendingManualRetry(false);
        }
        queryClient?.setQueryData(PUSH_DEVICES_QUERY_KEY, res.devices);
        setDevicesMeta({
          mobilePushEnabled: res.mobilePushEnabled,
          mobilePushRevoked: res.mobilePushRevoked,
          webPushEnabled: res.webPushEnabled,
        });
        setDevicesFetchState({
          status: 'ok',
          errorMessage: null,
          forClient: resolvedApiClient,
          forToken: token,
        });
        return;
      }
      if (res.status === 'unsupported') {
        const fallback = await fetchBrowserPushSubscriptionsFallbackWithStatus(resolvedApiClient, {
          signal: options?.signal,
        });
        if (
          mountedRef.current &&
          !options?.signal?.aborted &&
          seq === devicesLoadSeqRef.current
        ) {
          if (fallback.ok) {
            setHasConfirmedDevicesForClient(resolvedApiClient);
            setDevicesFetchState({
              status: 'unsupported',
              errorMessage: null,
              forClient: resolvedApiClient,
              forToken: token,
            });
            setLiveDevices(fallback.devices);
          } else {
            // Proxy/upstream 404 when neither capabilities nor /api/v1/push/subscriptions
            // confirmed a pre-Wave-4 Outpost server: treat as unreachable/error.
            setDevicesFetchState({
              status: 'error',
              errorMessage: 'Could not reach Instance to load notification devices.',
              forClient: resolvedApiClient,
              forToken: token,
            });
          }
        }
        return;
      }
      setDevicesFetchState({
        status: 'error',
        errorMessage: res.message,
        forClient: resolvedApiClient,
        forToken: token,
      });
    },
    [queryClient, resolvedApiClient],
  );

  // Initial & reloaded live fetch (NEVER prompts for OS permission).
  // Strictly keyed on `[isLiveMode, resolvedApiClient, liveReloadToken, queryClient, loadLiveDevices]`
  // so fresh JSON responses from `/api/v1/me/capabilities` never trigger a re-fetch loop.
  useEffect(() => {
    if (!isLiveMode) {
      prefsReadyRef.current = false;
      prefsLoadedForClientRef.current = null;
      etagRef.current = null;
      return;
    }

    const controller = new AbortController();
    const token = liveReloadToken;
    const startSeq = mutationSeqRef.current;

    void resolvedPermissionsAdapterRef.current
      .getPermissionsAsync()
      .then((snapshot) => {
        if (!mountedRef.current || controller.signal.aborted) {
          return;
        }
        const classified = classifyNotificationPermissionSnapshot(snapshot);
        if (classified) {
          setLiveOsPermission(classified);
        }
      })
      .catch(() => undefined);

    if (!resolvedApiClient) {
      prefsReadyRef.current = false;
      prefsLoadedForClientRef.current = null;
      return () => {
        controller.abort();
      };
    }

    if (prefsLoadedForClientRef.current !== resolvedApiClient) {
      prefsReadyRef.current = false;
    }

    const prefsPromise = fetchNotificationPreferences(resolvedApiClient, {
      signal: controller.signal,
      queryClient: queryClient ?? undefined,
    }).then((prefsRes) => {
      if (!mountedRef.current || controller.signal.aborted) {
        return;
      }
      if (prefsRes.status === 'ok') {
        if (mutationSeqRef.current === startSeq) {
          etagRef.current = prefsRes.etag;
          syncedPrefsRef.current = prefsRes.notifications;
          confirmedPrefsRef.current = prefsRes.notifications;
          setSyncedPrefs(prefsRes.notifications);
        }
        prefsReadyRef.current = true;
        prefsLoadedForClientRef.current = resolvedApiClient;
        setHasConfirmedPrefsForClient(resolvedApiClient);
        setPrefsFetchState({
          status: 'ready',
          errorMessage: null,
          forClient: resolvedApiClient,
          forToken: token,
        });
      } else {
        if (prefsLoadedForClientRef.current !== resolvedApiClient) {
          prefsReadyRef.current = false;
          etagRef.current = null;
        }
        setPrefsFetchState({
          status: 'error',
          errorMessage: prefsRes.message,
          forClient: resolvedApiClient,
          forToken: token,
        });
      }
    });

    const capsAndDevicesPromise = (async () => {
      let resolvedMeCaps = explicitMeCapabilitiesRef.current ?? null;
      if (explicitMeCapabilitiesRef.current === undefined) {
        resolvedMeCaps = await fetchNotificationCapabilities(resolvedApiClient, {
          signal: controller.signal,
          queryClient: queryClient ?? undefined,
        });
        if (!mountedRef.current || controller.signal.aborted) {
          return;
        }
        setLoadedMeCapabilities(resolvedMeCaps);
      }

      const mergedCaps =
        explicitCapabilitiesRef.current !== undefined
          ? explicitCapabilitiesRef.current
          : mergeCapabilities(authCapabilitiesRef.current, resolvedMeCaps?.capabilities);

      await loadLiveDevices({
        signal: controller.signal,
        meCapabilities: resolvedMeCaps,
        capabilities: mergedCaps,
        token,
      });
    })();

    void Promise.all([prefsPromise, capsAndDevicesPromise]);

    return () => {
      controller.abort();
    };
  }, [isLiveMode, liveReloadToken, loadLiveDevices, queryClient, resolvedApiClient]);

  // Subscribe to the shared React Query `['me', 'preferences']` cache so Badge style
  // and category switches stay in sync with `useShellBadgeCounts`, cold-launch cache
  // hydration, and cross-device SSE/delta updates while respecting in-flight mutations.
  useEffect(() => {
    if (!isLiveMode || !queryClient) {
      return;
    }

    const applyExternalCacheData = (raw: unknown) => {
      if (!mountedRef.current || pendingMutationCountRef.current > 0) {
        return;
      }
      if (!raw || typeof raw !== 'object') {
        return;
      }
      const normalized = normalizeServerNotificationPreferences(
        raw as Partial<ServerPreferences>,
      );
      const nextWithEtag: SyncedNotificationPreferences = {
        ...normalized,
        etag: normalized.etag ?? etagRef.current,
      };
      etagRef.current = nextWithEtag.etag;
      confirmedPrefsRef.current = nextWithEtag;
      if (!syncedNotificationPreferencesEqual(syncedPrefsRef.current, nextWithEtag)) {
        syncedPrefsRef.current = nextWithEtag;
        setSyncedPrefs(nextWithEtag);
      }
      if (resolvedApiClient) {
        prefsReadyRef.current = true;
        prefsLoadedForClientRef.current = resolvedApiClient;
        setHasConfirmedPrefsForClient(resolvedApiClient);
        setPrefsFetchState((prev) =>
          prev.forClient === resolvedApiClient && prev.status === 'ready'
            ? prev
            : {
                status: 'ready',
                errorMessage: null,
                forClient: resolvedApiClient,
                forToken: liveReloadTokenRef.current,
              },
        );
      }
    };

    return queryClient.getQueryCache().subscribe((event) => {
      if (event.query.queryHash !== APPEARANCE_PREFERENCES_QUERY_HASH) {
        return;
      }
      if (event.type === 'updated' && event.action.type === 'success') {
        applyExternalCacheData(event.query.state.data);
        return;
      }
      if (
        event.type === 'updated' &&
        event.action.type === 'invalidate' &&
        pendingMutationCountRef.current === 0 &&
        resolvedApiClient &&
        event.query.state.fetchStatus !== 'fetching'
      ) {
        void fetchNotificationPreferences(resolvedApiClient, { queryClient });
      }
    });
  }, [isLiveMode, queryClient, resolvedApiClient]);

  // Active TanStack Query observer for `['push', 'devices']` so every SSE `push_device`
  // invalidation reliably refetches the unified device list — including back-to-back
  // invalidations during an in-flight reload or after a failed reload (#1328).
  useEffect(() => {
    if (!isLiveMode || !queryClient || !resolvedApiClient) {
      return;
    }
    const observer = new QueryObserver<readonly NotificationDeviceItem[]>(queryClient, {
      queryKey: PUSH_DEVICES_QUERY_KEY,
      queryFn: async ({ signal }) => {
        await loadLiveDevices({ signal });
        return liveDevicesRef.current;
      },
      staleTime: Infinity,
      refetchOnMount: false,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      retry: false,
      initialData: () => liveDevicesRef.current,
      initialDataUpdatedAt: () => Date.now(),
    });
    const unsubscribe = observer.subscribe(() => undefined);
    return () => {
      unsubscribe();
      observer.destroy();
    };
  }, [isLiveMode, loadLiveDevices, queryClient, resolvedApiClient]);

  // Reload unified push devices live when native challenge verification or token arrival
  // fires (using explicit bridge when supplied, or native bridge fallback when mounted
  // without a live PushManager; when PushManager is present it already owns the native
  // listeners and drives `prevPushSnapshotStateRef` below).
  useEffect(() => {
    if (!isLiveMode) {
      return;
    }
    const bridge =
      explicitPushBridge !== undefined
        ? explicitPushBridge
        : !resolvedPushManager
          ? createNativeOutpostPushBridge()
          : null;
    if (!bridge) {
      return;
    }
    const handleNativePushUpdate = () => {
      if (!mountedRef.current) {
        return;
      }
      if (resolvedPushManager) {
        void resolvedPushManager.refreshStatus().catch(() => undefined);
      }
      if (resolvedApiClient) {
        void loadLiveDevices();
      }
    };
    const unsubVerified = bridge.addChallengeVerifiedListener(handleNativePushUpdate);
    const unsubToken = bridge.addPushTokenListener(handleNativePushUpdate);
    return () => {
      unsubVerified.remove();
      unsubToken.remove();
    };
  }, [explicitPushBridge, isLiveMode, loadLiveDevices, resolvedApiClient, resolvedPushManager]);

  const prevPushSnapshotStateRef = useRef<{
    readonly registrationState: MobilePushRegistrationState;
    readonly deviceId: string | null;
  } | null>(null);
  useEffect(() => {
    if (!isLiveMode || !pushSnapshot) {
      prevPushSnapshotStateRef.current = null;
      return;
    }
    const prev = prevPushSnapshotStateRef.current;
    prevPushSnapshotStateRef.current = {
      registrationState: pushSnapshot.registrationState,
      deviceId: pushSnapshot.deviceId,
    };
    if (
      prev !== null &&
      resolvedApiClient &&
      (prev.registrationState !== pushSnapshot.registrationState ||
        prev.deviceId !== pushSnapshot.deviceId)
    ) {
      void loadLiveDevices();
    }
  }, [isLiveMode, loadLiveDevices, pushSnapshot, resolvedApiClient]);

  // Refresh OS permission, preferences & devices when returning from system Settings
  // or background (contextual-only: never prompts).
  useEffect(() => {
    if (!isLiveMode) {
      return;
    }
    const handleReturnToForeground = () => {
      setMountNowMs(Date.now());
      void readOsPermissionSilently();
      syncLocalRemindersActiveIndicator();
      if (resolvedApiClient) {
        void loadLiveDevices();
        if (pendingMutationCountRef.current === 0) {
          const startSeq = mutationSeqRef.current;
          void fetchNotificationPreferences(resolvedApiClient, {
            queryClient: queryClient ?? undefined,
          }).then((prefsRes) => {
            if (!mountedRef.current || prefsRes.status !== 'ok') {
              return;
            }
            if (mutationSeqRef.current === startSeq) {
              etagRef.current = prefsRes.etag;
              syncedPrefsRef.current = prefsRes.notifications;
              confirmedPrefsRef.current = prefsRes.notifications;
              setSyncedPrefs(prefsRes.notifications);
            }
            prefsReadyRef.current = true;
            prefsLoadedForClientRef.current = resolvedApiClient;
            setHasConfirmedPrefsForClient(resolvedApiClient);
            setPrefsFetchState({
              status: 'ready',
              errorMessage: null,
              forClient: resolvedApiClient,
              forToken: liveReloadTokenRef.current,
            });
          });
        }
      }
    };

    if (coreRuntime?.foregroundLifecycle) {
      return coreRuntime.foregroundLifecycle.subscribe((next) => {
        if (next === 'foreground') {
          handleReturnToForeground();
        }
      });
    }

    const sub = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') {
        handleReturnToForeground();
      }
    });
    return () => {
      sub.remove();
    };
  }, [
    coreRuntime?.foregroundLifecycle,
    isLiveMode,
    loadLiveDevices,
    queryClient,
    readOsPermissionSilently,
    resolvedApiClient,
    syncLocalRemindersActiveIndicator,
  ]);

  const [internalState, setInternalState] = useState<NotificationsSettingsState>(() => {
    const defaults = createPlaceholderNotificationsState({
      platform,
      isAdmin: derivedIsAdmin,
      adminMobilePushUrl: derivedAdminUrl,
      nowMs: referenceNowMs,
    });
    if (!initialState) {
      return defaults;
    }
    return {
      ...defaults,
      ...initialState,
      categories: {
        ...defaults.categories,
        ...initialState.categories,
      },
      devices: initialState.devices ?? defaults.devices,
    };
  });

  const liveInstancePushStatus = useMemo(
    () =>
      deriveInstancePushStatus({
        capabilities: effectiveCapabilities,
        meCapabilities: effectiveMeCapabilities,
        devicesStatus: devicesFetchStatus,
        mobilePushEnabled: devicesMeta.mobilePushEnabled,
        mobilePushRevoked: devicesMeta.mobilePushRevoked,
        pushManagerStatus: pushSnapshot?.instancePushStatus,
      }),
    [
      devicesFetchStatus,
      devicesMeta.mobilePushEnabled,
      devicesMeta.mobilePushRevoked,
      effectiveCapabilities,
      effectiveMeCapabilities,
      pushSnapshot?.instancePushStatus,
    ],
  );

  const currentMobileDevice = useMemo(
    () => liveDevices.find((device) => device.current && device.kind !== 'browser') ?? null,
    [liveDevices],
  );

  const liveInstancePushLoading =
    isLiveMode &&
    devicesFetchStatus === 'loading' &&
    (pushSnapshot === null || pushSnapshot.instancePushStatus === 'unknown') &&
    isServerSupportingMobilePushCapability(effectiveCapabilities, effectiveMeCapabilities) !==
      false &&
    !(effectiveMeCapabilities && typeof effectiveMeCapabilities.features?.mobile_push === 'boolean');

  const liveRegistrationStateForTimer: MobilePushRegistrationState =
    pushSnapshot !== null
      ? pushSnapshot.registrationState
      : currentMobileDevice?.registrationState ?? 'unregistered';

  const liveState = useMemo<NotificationsSettingsState>(() => {
    const resolvedOsPermission: OsNotificationPermission =
      liveOsPermission ??
      (pushSnapshot && pushSnapshot.osPermission !== 'unknown'
        ? pushSnapshot.osPermission
        : 'undetermined');

    const resolvedThisDeviceEnabled =
      localThisDeviceEnabledOverride !== null
        ? localThisDeviceEnabledOverride
        : pushSnapshot !== null
          ? pushSnapshot.deviceEnabled
          : currentMobileDevice !== null
            ? currentMobileDevice.enabled
            : true;

    const resolvedRegistrationState: MobilePushRegistrationState = liveRegistrationStateForTimer;

    const resolvedLastPush = pickNewestIsoTimestamp(
      pushSnapshot?.lastPushAt,
      currentMobileDevice?.lastPushAt,
    );

    const syncedDevices = liveDevices.map((device) =>
      device.current && device.kind !== 'browser'
        ? {
            ...device,
            enabled: resolvedThisDeviceEnabled,
            registrationState: resolvedRegistrationState,
            osNotificationsEnabled: resolvedOsPermission === 'granted',
          }
        : device,
    );

    const resolvedLocalRemindersActive =
      localRemindersRevision >= 0 &&
      resolvedLocalReminders &&
      typeof resolvedLocalReminders.isActive === 'function'
        ? resolvedLocalReminders.isActive()
        : undefined;

    const livePreferencesStatus: 'ready' | 'loading' | 'unavailable' =
      !resolvedApiClient || hasConfirmedPrefs
        ? 'ready'
        : prefsLoadState === 'error'
          ? 'unavailable'
          : 'loading';

    const liveDevicesStatus: 'ready' | 'loading' | 'unavailable' =
      !resolvedApiClient || hasConfirmedDevices
        ? 'ready'
        : devicesFetchStatus === 'error'
          ? 'unavailable'
          : 'loading';

    const isWaitingForPendingOrApnsToken =
      resolvedRegistrationState === 'pending' ||
      pushSnapshot?.tokenError?.reason === 'apns_token_pending';
    const resolvedPendingSinceMs = isWaitingForPendingOrApnsToken
      ? (pushSnapshot?.pendingSinceMs ?? fallbackPendingSinceMs)
      : null;
    const resolvedPendingManualRetry = isWaitingForPendingOrApnsToken
      ? Boolean(pushSnapshot?.pendingManualRetry || fallbackPendingManualRetry)
      : false;

    return {
      osPermission: resolvedOsPermission,
      categories: syncedPrefs.categories,
      badgeMode: syncedPrefs.badgeMode,
      thisDeviceEnabled: resolvedThisDeviceEnabled,
      registrationState: resolvedRegistrationState,
      instancePushStatus: liveInstancePushStatus,
      instancePushLoading: liveInstancePushLoading,
      preferencesStatus: livePreferencesStatus,
      devicesStatus: liveDevicesStatus,
      requiredServerVersion: null,
      lastPushArrivedAt: resolvedLastPush,
      localRemindersActive: resolvedLocalRemindersActive,
      tokenError: pushSnapshot?.tokenError ?? null,
      pendingSinceMs: resolvedPendingSinceMs,
      pendingManualRetry: resolvedPendingManualRetry,
      devices: syncedDevices,
      isAdmin: derivedIsAdmin,
      adminMobilePushUrl: derivedAdminUrl,
    };
  }, [
    currentMobileDevice,
    derivedAdminUrl,
    derivedIsAdmin,
    devicesFetchStatus,
    fallbackPendingManualRetry,
    fallbackPendingSinceMs,
    hasConfirmedDevices,
    hasConfirmedPrefs,
    liveDevices,
    liveInstancePushLoading,
    liveInstancePushStatus,
    liveOsPermission,
    liveRegistrationStateForTimer,
    localRemindersRevision,
    localThisDeviceEnabledOverride,
    prefsLoadState,
    pushSnapshot,
    resolvedApiClient,
    resolvedLocalReminders,
    syncedPrefs.badgeMode,
    syncedPrefs.categories,
  ]);

  const activeState = controlledState ?? (isLiveMode ? liveState : internalState);

  // Automatically reveal the >20s Pending / APNs-token-pending troubleshooting hint
  // if the user stays on this screen while check-in stalls (skipped when `nowMs` is pinned by a test).
  useEffect(() => {
    if (nowMs !== undefined) {
      return;
    }
    const waitingOnPending =
      activeState.registrationState === 'pending' &&
      !isPendingCheckInStalled(activeState, referenceNowMs);
    const waitingOnApnsToken =
      activeState.tokenError?.reason === 'apns_token_pending' &&
      !isApnsTokenPendingStalled(activeState, referenceNowMs);
    if (
      activeState.instancePushStatus !== 'enabled' ||
      (!waitingOnPending && !waitingOnApnsToken)
    ) {
      return;
    }
    const since = activeState.pendingSinceMs;
    if (typeof since !== 'number' || !Number.isFinite(since)) {
      return;
    }
    const remainingMs = Math.max(0, since + PENDING_TROUBLESHOOTING_HINT_DELAY_MS - Date.now());
    const timer = setTimeout(() => {
      if (mountedRef.current) {
        setMountNowMs(Date.now());
      }
    }, remainingMs);
    return () => {
      clearTimeout(timer);
    };
  }, [
    activeState,
    nowMs,
    referenceNowMs,
  ]);

  const [showAllDevices, setShowAllDevices] = useState(false);
  const [showAdminGuidance, setShowAdminGuidance] = useState(false);
  const [removingDeviceId, setRemovingDeviceId] = useState<string | null>(null);
  const [statusFeedback, setStatusFeedback] = useState<string | null>(null);

  const enqueuePreferencePatch = useCallback(
    (
      optimisticUpdate: (prev: SyncedNotificationPreferences) => SyncedNotificationPreferences,
      patch: NotificationPreferencePatch,
    ) => {
      if (!resolvedApiClient || !prefsReadyRef.current) {
        return Promise.resolve();
      }
      const thisMutationSeq = ++mutationSeqRef.current;
      pendingMutationCountRef.current += 1;
      const batchEpoch = conflictEpochRef.current;
      const previous = syncedPrefsRef.current;
      const nextOptimistic = optimisticUpdate(previous);
      syncedPrefsRef.current = nextOptimistic;
      setSyncedPrefs(nextOptimistic);
      setLiveError(null);

      const nextPromise = mutationChainRef.current.then(async () => {
        try {
          if (!mountedRef.current || batchEpoch !== conflictEpochRef.current) {
            return;
          }
          const result = await patchNotificationPreferences(resolvedApiClient, {
            patch,
            ifMatch: etagRef.current,
            queryClient: queryClient ?? undefined,
            retryOnConflict: true,
          });
          if (!mountedRef.current || batchEpoch !== conflictEpochRef.current) {
            return;
          }
          if (result.status === 'ok') {
            etagRef.current = result.etag;
            confirmedPrefsRef.current = result.notifications;
            if (mutationSeqRef.current === thisMutationSeq) {
              syncedPrefsRef.current = result.notifications;
              setSyncedPrefs(result.notifications);
            } else {
              syncedPrefsRef.current = {
                ...syncedPrefsRef.current,
                etag: result.etag,
              };
            }
            setLiveError(null);
            if (
              liveInstancePushStatus !== 'enabled' &&
              liveInstancePushStatus !== 'unavailable' &&
              resolvedLocalReminders
            ) {
              await resolvedLocalReminders.refresh({ reason: 'manual' }).catch(() => undefined);
              if (mountedRef.current) {
                syncLocalRemindersActiveIndicator();
              }
            }
            return;
          }
          if (result.status === 'conflict') {
            conflictEpochRef.current += 1;
            etagRef.current = result.etag;
            const rollback = result.latest ?? confirmedPrefsRef.current;
            syncedPrefsRef.current = rollback;
            if (result.latest) {
              confirmedPrefsRef.current = result.latest;
            }
            setSyncedPrefs(rollback);
            setLiveError(result.message);
            return;
          }
          if (mutationSeqRef.current === thisMutationSeq) {
            syncedPrefsRef.current = confirmedPrefsRef.current;
            setSyncedPrefs(confirmedPrefsRef.current);
          }
          setLiveError(result.message);
        } finally {
          pendingMutationCountRef.current = Math.max(0, pendingMutationCountRef.current - 1);
        }
      });

      mutationChainRef.current = nextPromise;
      return nextPromise;
    },
    [
      liveInstancePushStatus,
      queryClient,
      resolvedApiClient,
      resolvedLocalReminders,
      syncLocalRemindersActiveIndicator,
    ],
  );

  const diagnosticRows = useMemo(
    () => buildNotificationDiagnosticRows(activeState, { nowMs: referenceNowMs, platform }),
    [activeState, platform, referenceNowMs],
  );

  const blockingCount = useMemo(
    () => diagnosticRows.filter((row) => row.blocking).length,
    [diagnosticRows],
  );

  const partitionedDevices = useMemo(
    () => partitionNotificationDevices(activeState.devices, showAllDevices),
    [activeState.devices, showAllDevices],
  );

  const triggerSelectionHaptic = useCallback(() => {
    void Haptics.selectionAsync().catch(() => undefined);
  }, []);

  const requestOsPermissionContextually = useCallback(async (): Promise<OsNotificationPermission> => {
    if (resolvedPushManager) {
      const next = await resolvedPushManager.requestOsPermission();
      const normalized: OsNotificationPermission =
        next === 'granted' ? 'granted' : next === 'denied' ? 'denied' : 'undetermined';
      if (mountedRef.current) {
        setLiveOsPermission(normalized);
      }
      return normalized;
    }
    const snapshot = await resolvedPermissionsAdapter.requestPermissionsAsync();
    const classified = classifyNotificationPermissionSnapshot(snapshot) ?? 'undetermined';
    if (mountedRef.current) {
      setLiveOsPermission(classified);
    }
    return classified;
  }, [resolvedPermissionsAdapter, resolvedPushManager]);

  const handleRequestOsPermission = useCallback(async () => {
    triggerSelectionHaptic();
    setStatusFeedback(null);
    setLiveError(null);
    if (onRequestOsPermission) {
      await onRequestOsPermission();
      return;
    }
    if (isLiveMode) {
      setLiveActionBusy(true);
      try {
        const nextPermission = await requestOsPermissionContextually();
        if (!mountedRef.current) {
          return;
        }
        if (nextPermission === 'granted') {
          if (
            activeState.thisDeviceEnabled &&
            areAllCategoriesOff(syncedPrefsRef.current.categories) &&
            resolvedApiClient &&
            prefsReadyRef.current
          ) {
            await enqueuePreferencePatch(
              (prev) => ({
                ...prev,
                categories: {
                  mail: true,
                  mailFollowup: true,
                  calendar: true,
                  tasks: true,
                },
              }),
              ALL_CATEGORIES_ENABLED_PATCH,
            );
          }
          if (resolvedApiClient && liveInstancePushStatus !== 'server_unsupported') {
            await loadLiveDevices();
          }
          if (liveInstancePushStatus !== 'enabled' && resolvedLocalReminders) {
            await resolvedLocalReminders.refresh({ reason: 'manual' }).catch(() => undefined);
            if (mountedRef.current) {
              syncLocalRemindersActiveIndicator();
            }
          }
          if (mountedRef.current) {
            setStatusFeedback('Notifications enabled for Outpost on this device.');
          }
        } else if (nextPermission === 'denied') {
          setStatusFeedback(
            'Notifications are turned off in system settings. Tap Open settings to enable them.',
          );
        }
      } finally {
        if (mountedRef.current) {
          setLiveActionBusy(false);
        }
      }
      return;
    }
    if (!isControlled) {
      setInternalState((prev) => {
        const shouldFlipCategoriesOn = areAllCategoriesOff(prev.categories);
        return {
          ...prev,
          osPermission: 'granted',
          categories: shouldFlipCategoriesOn
            ? { mail: true, mailFollowup: true, calendar: true, tasks: true }
            : prev.categories,
          devices: prev.devices.map((device) =>
            device.current ? { ...device, osNotificationsEnabled: true } : device,
          ),
        };
      });
      setStatusFeedback('Notifications enabled for Outpost on this device.');
    }
  }, [
    activeState.thisDeviceEnabled,
    enqueuePreferencePatch,
    isControlled,
    isLiveMode,
    liveInstancePushStatus,
    loadLiveDevices,
    onRequestOsPermission,
    requestOsPermissionContextually,
    resolvedApiClient,
    resolvedLocalReminders,
    syncLocalRemindersActiveIndicator,
    triggerSelectionHaptic,
  ]);

  const handleOpenOsSettings = useCallback(async () => {
    triggerSelectionHaptic();
    setStatusFeedback(null);
    if (onOpenOsNotificationSettings) {
      await onOpenOsNotificationSettings();
      return;
    }
    try {
      await openOsNotificationSettings();
    } catch {
      setStatusFeedback('Open your device Settings app and allow notifications for Outpost.');
    }
  }, [onOpenOsNotificationSettings, triggerSelectionHaptic]);

  const handleEnableAllCategories = useCallback(async () => {
    triggerSelectionHaptic();
    setStatusFeedback(null);
    if (onEnableAllCategories) {
      await onEnableAllCategories();
      return;
    }
    if (isLiveMode) {
      await enqueuePreferencePatch(
        (prev) => ({
          ...prev,
          categories: {
            mail: true,
            mailFollowup: true,
            calendar: true,
            tasks: true,
          },
        }),
        ALL_CATEGORIES_ENABLED_PATCH,
      );
      return;
    }
    if (!isControlled) {
      setInternalState((prev) => ({
        ...prev,
        categories: {
          mail: true,
          mailFollowup: true,
          calendar: true,
          tasks: true,
        },
      }));
    }
  }, [enqueuePreferencePatch, isControlled, isLiveMode, onEnableAllCategories, triggerSelectionHaptic]);

  const handleToggleCategory = useCallback(
    async (key: NotificationCategoryKey, next: boolean) => {
      triggerSelectionHaptic();
      setStatusFeedback(null);
      if (onToggleCategory) {
        await onToggleCategory(key, next);
        return;
      }
      if (isLiveMode) {
        const patch: NotificationPreferencePatch =
          key === 'mail'
            ? { mail: next }
            : key === 'mailFollowup'
              ? { mailFollowup: next }
              : key === 'calendar'
                ? { calendar: next }
                : { tasks: next };
        await enqueuePreferencePatch(
          (prev) => ({
            ...prev,
            categories: {
              ...prev.categories,
              [key]: next,
            },
          }),
          patch,
        );
        return;
      }
      if (!isControlled) {
        setInternalState((prev) => ({
          ...prev,
          categories: {
            ...prev.categories,
            [key]: next,
          },
        }));
      }
    },
    [enqueuePreferencePatch, isControlled, isLiveMode, onToggleCategory, triggerSelectionHaptic],
  );

  const handleToggleThisDevice = useCallback(
    async (next: boolean) => {
      triggerSelectionHaptic();
      setStatusFeedback(null);
      setLiveError(null);
      if (onToggleThisDevice) {
        await onToggleThisDevice(next);
        return;
      }
      if (isLiveMode) {
        setLiveActionBusy(true);
        try {
          if (next) {
            setLocalThisDeviceEnabledOverride(true);

            // Contextual OS permission prompt only when the user turns notifications on
            // while permission has not been requested yet.
            if (activeState.osPermission === 'undetermined') {
              await requestOsPermissionContextually();
              if (!mountedRef.current) {
                return;
              }
            }

            // First-enable rule: if all four shared Workspace categories are currently off,
            // flip all four to true; leave them untouched if any is already true.
            if (
              areAllCategoriesOff(syncedPrefsRef.current.categories) &&
              resolvedApiClient &&
              prefsReadyRef.current
            ) {
              await enqueuePreferencePatch(
                (prev) => ({
                  ...prev,
                  categories: {
                    mail: true,
                    mailFollowup: true,
                    calendar: true,
                    tasks: true,
                  },
                }),
                ALL_CATEGORIES_ENABLED_PATCH,
              );
            }

            if (resolvedPushManager) {
              const updated = await resolvedPushManager.setDeviceEnabled(true);
              if (mountedRef.current) {
                setLocalThisDeviceEnabledOverride(null);
                if (updated.lastError) {
                  setLiveError(updated.lastError);
                }
              }
            } else if (resolvedApiClient && currentMobileDevice) {
              const res = await updateMobilePushDeviceEnabled(
                resolvedApiClient,
                currentMobileDevice.id,
                true,
              );
              if (mountedRef.current) {
                setLocalThisDeviceEnabledOverride(null);
                if (res.status === 'ok') {
                  setLiveDevices((prev) =>
                    prev.map((d) => (d.id === res.device.id ? res.device : d)),
                  );
                } else {
                  setLiveError(res.message);
                }
              }
            } else if (liveInstancePushStatus === 'enabled') {
              // No push manager and no registered device row to persist against.
              if (mountedRef.current) {
                setLocalThisDeviceEnabledOverride(null);
                setLiveError('Could not update notification settings for this device.');
              }
            }

            if (liveInstancePushStatus !== 'enabled' && resolvedLocalReminders) {
              await resolvedLocalReminders.refresh({ reason: 'manual' }).catch(() => undefined);
              if (mountedRef.current) {
                syncLocalRemindersActiveIndicator();
              }
            }

            if (resolvedApiClient && liveInstancePushStatus !== 'server_unsupported') {
              await loadLiveDevices();
            }
          } else {
            setLocalThisDeviceEnabledOverride(false);
            if (resolvedPushManager) {
              const updated = await resolvedPushManager.setDeviceEnabled(false);
              if (mountedRef.current) {
                setLocalThisDeviceEnabledOverride(null);
                if (updated.lastError) {
                  setLiveError(updated.lastError);
                }
              }
            } else if (resolvedApiClient && currentMobileDevice) {
              const res = await updateMobilePushDeviceEnabled(
                resolvedApiClient,
                currentMobileDevice.id,
                false,
              );
              if (mountedRef.current) {
                setLocalThisDeviceEnabledOverride(null);
                if (res.status === 'ok') {
                  setLiveDevices((prev) =>
                    prev.map((d) => (d.id === res.device.id ? res.device : d)),
                  );
                } else {
                  setLiveError(res.message);
                }
              }
            } else if (liveInstancePushStatus === 'enabled') {
              if (mountedRef.current) {
                setLocalThisDeviceEnabledOverride(null);
                setLiveError('Could not update notification settings for this device.');
              }
            }

            if (liveInstancePushStatus !== 'enabled' && resolvedLocalReminders) {
              await resolvedLocalReminders.cancelAllLocalReminders().catch(() => undefined);
              if (mountedRef.current) {
                syncLocalRemindersActiveIndicator();
              }
            }
          }
        } finally {
          if (mountedRef.current) {
            setLiveActionBusy(false);
          }
        }
        return;
      }
      if (!isControlled) {
        setInternalState((prev) => {
          const shouldFlipCategoriesOn = next && areAllCategoriesOff(prev.categories);
          return {
            ...prev,
            thisDeviceEnabled: next,
            categories: shouldFlipCategoriesOn
              ? { mail: true, mailFollowup: true, calendar: true, tasks: true }
              : prev.categories,
            devices: prev.devices.map((device) =>
              device.current ? { ...device, enabled: next } : device,
            ),
          };
        });
      }
    },
    [
      activeState.osPermission,
      currentMobileDevice,
      enqueuePreferencePatch,
      isControlled,
      isLiveMode,
      liveInstancePushStatus,
      loadLiveDevices,
      onToggleThisDevice,
      requestOsPermissionContextually,
      resolvedApiClient,
      resolvedLocalReminders,
      resolvedPushManager,
      syncLocalRemindersActiveIndicator,
      triggerSelectionHaptic,
    ],
  );

  const handleRetryRegistration = useCallback(async () => {
    triggerSelectionHaptic();
    setStatusFeedback(null);
    setLiveError(null);
    if (onRetryRegistration) {
      await onRetryRegistration();
      return;
    }
    if (isLiveMode) {
      setLiveActionBusy(true);
      try {
        if (activeState.instancePushStatus !== 'enabled') {
          if (activeState.osPermission === 'undetermined') {
            const perm = await requestOsPermissionContextually();
            if (perm !== 'granted') {
              if (mountedRef.current && perm === 'denied') {
                setStatusFeedback(
                  'Allow notifications in system settings before syncing reminders.',
                );
              }
              return;
            }
          } else if (activeState.osPermission === 'denied') {
            setStatusFeedback(
              'Allow notifications in system settings before syncing reminders.',
            );
            return;
          }

          if (resolvedLocalReminders) {
            try {
              await resolvedLocalReminders.refresh({ reason: 'manual' });
              if (mountedRef.current) {
                syncLocalRemindersActiveIndicator();
                setStatusFeedback('Local reminder alerts synced on this device.');
              }
            } catch (error) {
              if (mountedRef.current) {
                syncLocalRemindersActiveIndicator();
                setLiveError(
                  error instanceof Error && error.message
                    ? error.message
                    : 'Could not sync local reminder alerts on this device.',
                );
              }
            }
          }
          return;
        }

        if (activeState.osPermission === 'undetermined') {
          const perm = await requestOsPermissionContextually();
          if (perm !== 'granted') {
            return;
          }
        } else if (activeState.osPermission === 'denied') {
          setStatusFeedback('Allow notifications in system settings before registering this device.');
          return;
        }

        if (resolvedPushManager) {
          const wasAlreadyPending = activeState.registrationState === 'pending';
          const updated = await resolvedPushManager.registerOrRetry();
          if (!mountedRef.current) {
            return;
          }
          if (updated.lastError) {
            setLiveError(updated.lastError);
          } else if (updated.registrationState === 'active') {
            setStatusFeedback('This device is registered for mobile push.');
          } else if (updated.registrationState === 'pending') {
            if (wasAlreadyPending) {
              setFallbackPendingManualRetry(true);
            }
            setStatusFeedback(null);
          }
        }
        if (resolvedApiClient) {
          await loadLiveDevices();
        }
      } finally {
        if (mountedRef.current) {
          setLiveActionBusy(false);
        }
      }
      return;
    }
    if (!isControlled) {
      if (activeState.instancePushStatus !== 'enabled' && activeState.osPermission !== 'granted') {
        setStatusFeedback(
          'Allow notifications in system settings before syncing reminders.',
        );
        return;
      }
      setInternalState((prev) => ({
        ...prev,
        registrationState: 'active',
        localRemindersActive: prev.instancePushStatus !== 'enabled' ? true : prev.localRemindersActive,
        devices: prev.devices.map((device) =>
          device.current ? { ...device, registrationState: 'active' } : device,
        ),
      }));
      setStatusFeedback(
        activeState.instancePushStatus === 'enabled'
          ? 'This device is registered for mobile push.'
          : 'Local reminder alerts synced on this device.',
      );
    }
  }, [
    activeState.instancePushStatus,
    activeState.osPermission,
    activeState.registrationState,
    isControlled,
    isLiveMode,
    loadLiveDevices,
    onRetryRegistration,
    requestOsPermissionContextually,
    resolvedApiClient,
    resolvedLocalReminders,
    resolvedPushManager,
    syncLocalRemindersActiveIndicator,
    triggerSelectionHaptic,
  ]);

  const handleOpenAdminSettings = useCallback(async () => {
    triggerSelectionHaptic();
    setStatusFeedback(null);
    if (onOpenAdminMobilePush) {
      await onOpenAdminMobilePush();
      return;
    }
    const url = activeState.adminMobilePushUrl ?? derivedAdminUrl;
    if (!url) {
      setShowAdminGuidance((prev) => !prev);
      return;
    }
    try {
      await openWebBrowser(url);
    } catch {
      setStatusFeedback('Could not open the system browser.');
    }
  }, [
    activeState.adminMobilePushUrl,
    derivedAdminUrl,
    onOpenAdminMobilePush,
    openWebBrowser,
    triggerSelectionHaptic,
  ]);

  const handleDiagnosticFixAction = useCallback(
    async (actionKind: NotificationDiagnosticFixAction) => {
      switch (actionKind) {
        case 'request-os-permission':
          await handleRequestOsPermission();
          return;
        case 'open-os-settings':
          await handleOpenOsSettings();
          return;
        case 'enable-all-categories':
          await handleEnableAllCategories();
          return;
        case 'enable-this-device':
          await handleToggleThisDevice(true);
          return;
        case 'retry-registration':
          await handleRetryRegistration();
          return;
        case 'open-admin-settings':
          await handleOpenAdminSettings();
          return;
        case 'toggle-admin-guidance':
          triggerSelectionHaptic();
          setShowAdminGuidance((prev) => !prev);
          return;
      }
    },
    [
      handleEnableAllCategories,
      handleOpenAdminSettings,
      handleOpenOsSettings,
      handleRequestOsPermission,
      handleRetryRegistration,
      handleToggleThisDevice,
      triggerSelectionHaptic,
    ],
  );

  const handleSelectBadgeMode = useCallback(
    async (nextMode: NotificationBadgeMode) => {
      triggerSelectionHaptic();
      setStatusFeedback(null);
      if (onSelectBadgeMode) {
        await onSelectBadgeMode(nextMode);
        return;
      }
      if (isLiveMode) {
        await enqueuePreferencePatch(
          (prev) => ({
            ...prev,
            badgeMode: nextMode,
          }),
          { badgeMode: nextMode },
        );
        return;
      }
      if (!isControlled) {
        setInternalState((prev) => ({
          ...prev,
          badgeMode: nextMode,
        }));
      }
    },
    [enqueuePreferencePatch, isControlled, isLiveMode, onSelectBadgeMode, triggerSelectionHaptic],
  );

  const handleToggleDeviceEnabled = useCallback(
    async (deviceId: string, next: boolean) => {
      triggerSelectionHaptic();
      setStatusFeedback(null);
      setLiveError(null);
      if (onToggleDeviceEnabled) {
        await onToggleDeviceEnabled(deviceId, next);
        return;
      }
      if (isLiveMode) {
        const target = liveDevices.find((device) => device.id === deviceId);
        if (target?.current) {
          await handleToggleThisDevice(next);
          return;
        }
        if (!resolvedApiClient) {
          return;
        }
        setLiveDevices((prev) =>
          prev.map((device) => (device.id === deviceId ? { ...device, enabled: next } : device)),
        );
        const res = await updateMobilePushDeviceEnabled(resolvedApiClient, deviceId, next);
        if (!mountedRef.current) {
          return;
        }
        if (res.status === 'ok') {
          setLiveDevices((prev) =>
            prev.map((device) => (device.id === deviceId ? res.device : device)),
          );
          return;
        }
        if (res.status === 'not_found') {
          setLiveDevices((prev) => prev.filter((device) => device.id !== deviceId));
          setLiveError(res.message);
          return;
        }
        setLiveDevices((prev) =>
          prev.map((device) => (device.id === deviceId ? { ...device, enabled: !next } : device)),
        );
        setLiveError(res.message);
        return;
      }
      if (!isControlled) {
        setInternalState((prev) => ({
          ...prev,
          devices: prev.devices.map((device) =>
            device.id === deviceId ? { ...device, enabled: next } : device,
          ),
        }));
      }
    },
    [
      handleToggleThisDevice,
      isControlled,
      isLiveMode,
      liveDevices,
      onToggleDeviceEnabled,
      resolvedApiClient,
      triggerSelectionHaptic,
    ],
  );

  const handleRemoveDevice = useCallback(
    async (device: NotificationDeviceItem) => {
      if (removingDeviceId) {
        return;
      }
      triggerSelectionHaptic();
      setRemovingDeviceId(device.id);
      setStatusFeedback(null);
      setLiveError(null);
      try {
        if (onRemoveDevice) {
          await onRemoveDevice(device.id);
        } else if (isLiveMode && resolvedApiClient) {
          const res = await removePushDevice(resolvedApiClient, device);
          if (!mountedRef.current) {
            return;
          }
          if (res.status === 'ok') {
            setLiveDevices((prev) => prev.filter((item) => item.id !== device.id));
            setStatusFeedback(`Removed ${device.label}.`);
          } else {
            setLiveError(res.message);
          }
        } else if (!isControlled) {
          setInternalState((prev) => ({
            ...prev,
            thisDeviceEnabled: device.current ? false : prev.thisDeviceEnabled,
            registrationState: device.current ? 'unregistered' : prev.registrationState,
            devices: prev.devices.filter((item) => item.id !== device.id),
          }));
          setStatusFeedback(`Removed ${device.label}.`);
        }
      } finally {
        if (mountedRef.current) {
          setRemovingDeviceId(null);
        }
      }
    },
    [isControlled, isLiveMode, onRemoveDevice, removingDeviceId, resolvedApiClient, triggerSelectionHaptic],
  );

  const handleLiveRefresh = useCallback(async () => {
    setMountNowMs(Date.now());
    if (onRefresh) {
      await onRefresh();
      return;
    }
    if (!isLiveMode) {
      return;
    }
    setLiveActionBusy(true);
    try {
      await readOsPermissionSilently();
      if (resolvedPushManager) {
        await resolvedPushManager.refreshStatus().catch(() => undefined);
      }
      if (resolvedApiClient) {
        const startSeq = mutationSeqRef.current;
        const [prefsRes, capsRes] = await Promise.all([
          fetchNotificationPreferences(resolvedApiClient, {
            queryClient: queryClient ?? undefined,
          }),
          explicitMeCapabilitiesRef.current === undefined
            ? fetchNotificationCapabilities(resolvedApiClient, {
                queryClient: queryClient ?? undefined,
              })
            : Promise.resolve(explicitMeCapabilitiesRef.current),
        ]);
        if (!mountedRef.current) {
          return;
        }
        if (prefsRes.status === 'ok') {
          if (mutationSeqRef.current === startSeq) {
            etagRef.current = prefsRes.etag;
            syncedPrefsRef.current = prefsRes.notifications;
            confirmedPrefsRef.current = prefsRes.notifications;
            setSyncedPrefs(prefsRes.notifications);
          }
          prefsReadyRef.current = true;
          prefsLoadedForClientRef.current = resolvedApiClient;
          setHasConfirmedPrefsForClient(resolvedApiClient);
          setPrefsFetchState({
            status: 'ready',
            errorMessage: null,
            forClient: resolvedApiClient,
            forToken: liveReloadTokenRef.current,
          });
        } else {
          setPrefsFetchState({
            status: 'error',
            errorMessage: prefsRes.message,
            forClient: resolvedApiClient,
            forToken: liveReloadTokenRef.current,
          });
        }
        if (explicitMeCapabilitiesRef.current === undefined) {
          setLoadedMeCapabilities(capsRes);
        }
        const mergedCaps =
          explicitCapabilitiesRef.current !== undefined
            ? explicitCapabilitiesRef.current
            : mergeCapabilities(authCapabilitiesRef.current, capsRes?.capabilities);
        await loadLiveDevices({
          meCapabilities: capsRes,
          capabilities: mergedCaps,
          token: liveReloadTokenRef.current,
        });
      }
      if (liveInstancePushStatus !== 'enabled' && resolvedLocalReminders) {
        await resolvedLocalReminders.refresh({ reason: 'manual' }).catch(() => undefined);
      }
      if (mountedRef.current) {
        syncLocalRemindersActiveIndicator();
      }
    } finally {
      if (mountedRef.current) {
        setLiveActionBusy(false);
      }
    }
  }, [
    isLiveMode,
    liveInstancePushStatus,
    loadLiveDevices,
    onRefresh,
    queryClient,
    readOsPermissionSilently,
    resolvedApiClient,
    resolvedLocalReminders,
    resolvedPushManager,
    syncLocalRemindersActiveIndicator,
  ]);

  const canRefresh = Boolean(onRefresh || isLiveMode);
  const effectiveBusy = busy || liveActionBusy || Boolean(pushSnapshot?.busy);
  const preferencesDisabled =
    effectiveBusy || (isLiveMode && resolvedApiClient !== null && prefsLoadState !== 'ready');
  const effectiveErrorMessage =
    errorMessage ?? liveError ?? prefsError ?? devicesError ?? pushSnapshot?.lastError ?? null;

  const { refreshControl } = usePullToRefresh({
    testID: 'notifications-refresh-control',
    onRefresh: handleLiveRefresh,
  });

  const horizontalPadding = surfaceMetrics.itemUsesCard
    ? spacing.md
    : surfaceMetrics.contentPaddingHorizontal;

  const diagnosticSummary =
    blockingCount === 0
      ? 'Everything is set up for alerts on this device.'
      : blockingCount === 1
        ? '1 item needs attention before all alerts work.'
        : `${blockingCount} items need attention before all alerts work.`;

  const renderDiagnosticIcon = (severity: NotificationDiagnosticSeverity): React.ReactNode => {
    switch (severity) {
      case 'ok':
        return <CircleCheck size={17} color={colors.statusOk} strokeWidth={2} />;
      case 'err':
        return <CircleX size={17} color={colors.statusErr} strokeWidth={2} />;
      case 'warn':
        return <CircleAlert size={17} color={colors.statusWarn} strokeWidth={2} />;
      case 'neutral':
      default:
        return <Clock size={17} color={colors.textMuted} strokeWidth={1.9} />;
    }
  };

  const localReminderSummary = formatLocalReminderCategoriesSummary(activeState.categories);
  const thisDeviceDescription = !activeState.thisDeviceEnabled
    ? 'Notifications are paused on this device only.'
    : activeState.instancePushStatus === 'unavailable'
      ? 'Unavailable while offline. Could not check push registration for this device.'
      : activeState.instancePushStatus !== 'enabled'
        ? activeState.osPermission !== 'granted'
          ? 'Allow device notifications to use local reminder alerts.'
          : activeState.preferencesStatus === 'unavailable'
            ? 'Using local alerts on this device for enabled reminder categories.'
            : localReminderSummary
              ? `Using local alerts on this device for synced ${localReminderSummary} reminders.`
              : 'No local reminder categories are turned on.'
        : activeState.registrationState === 'pending'
          ? 'Waiting for secure device check-in to complete.'
          : activeState.tokenError?.permanent
            ? "Remote push isn't available in this build. Local alerts still work for Calendar, Task, and Follow-up reminders."
            : activeState.tokenError?.reason === 'apns_token_pending'
              ? 'Waiting for Apple Push Notification service token.'
              : activeState.tokenError
                ? "Couldn't obtain a push token yet. Retry above once connected."
                : activeState.registrationState === 'needs_reregister'
                  ? 'Re-register this device above to resume push alerts.'
                  : activeState.registrationState === 'unregistered'
                    ? 'Register this device above to receive push alerts.'
                    : 'Receiving instant zero-content push alerts on this device.';

  // Explicit high-contrast Switch styling across iOS & Android in both Light and Dark mode.
  const switchTrackFalse = colorMode === 'dark' ? '#4b5563' : '#94a3b8';
  const switchTrackTrue = colors.accent;
  const switchThumbColor = colorMode === 'dark' ? colors.textPrimary : '#ffffff';
  const badgeStyleHelpText = formatBadgeStyleHelpText(platform, isIosPad);

  const adminGuidanceCopy =
    activeState.instancePushStatus === 'revoked'
      ? 'An Admin needs to review Admin → General and the Admin Notification Bell to inspect why mobile push was revoked for this Instance. Until resolved, Calendar, Task, and Follow-up reminders continue alerting locally on this device.'
      : activeState.instancePushStatus === 'server_unsupported'
        ? `Updating your Outpost server to ${activeState.requiredServerVersion ?? DEFAULT_MOBILE_PUSH_MIN_SERVER_VERSION} or later adds instant zero-content push for new mail and cross-device dismissals. Calendar, Task, and Follow-up reminders already alert locally on this device.`
        : 'Ask an Admin to open Admin → General and enable Mobile push notifications. Outpost keeps mobile push off by default until an Admin opts in, and never polls mail in the background.';

  return (
    <WorkSurface testID="notifications-settings-screen">
      <ScrollView
        testID="notifications-scroll"
        alwaysBounceVertical
        refreshControl={canRefresh ? refreshControl : undefined}
        contentContainerStyle={{
          paddingTop: spacing.sm,
          paddingBottom: spacing.xxxl,
        }}
        showsVerticalScrollIndicator={false}
      >
        {effectiveErrorMessage ? (
          <View
            testID="notifications-error-banner"
            accessibilityRole="alert"
            style={[
              styles.noticeBar,
              {
                paddingHorizontal: horizontalPadding,
                paddingVertical: spacing.sm,
                backgroundColor: colors.bgSubtle,
                borderBottomColor: colors.borderHairline,
              },
            ]}
          >
            <AlertTriangle size={15} color={colors.statusErr} strokeWidth={2} />
            <Text style={[typography.caption, styles.noticeText, { color: colors.statusErr }]}>
              {effectiveErrorMessage}
            </Text>
            {isLiveMode && (prefsLoadState === 'error' || devicesFetchStatus === 'error') ? (
              <Pressable
                testID="notifications-error-retry"
                onPress={() => setLiveReloadToken((n) => n + 1)}
                accessibilityRole="button"
                accessibilityLabel="Retry loading notification settings"
                style={styles.inlineRetryButton}
              >
                <Text style={[typography.caption, { color: colors.accentText, fontWeight: '600' }]}>
                  Try again
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}

        {statusFeedback ? (
          <View
            testID="notifications-status-feedback"
            accessibilityRole="text"
            style={[
              styles.noticeBar,
              {
                paddingHorizontal: horizontalPadding,
                paddingVertical: spacing.sm,
                backgroundColor: colors.bgSubtle,
                borderBottomColor: colors.borderHairline,
              },
            ]}
          >
            <Info size={14} color={colors.accentText} strokeWidth={2} />
            <Text style={[typography.caption, styles.noticeText, { color: colors.textSecondary }]}>
              {statusFeedback}
            </Text>
          </View>
        ) : null}

        <SurfaceSection
          testID="notifications-status-checklist"
          title="Notification status"
          description={diagnosticSummary}
          grouped
        >
          {diagnosticRows.map((row, index) => {
            const isLastRow =
              index === diagnosticRows.length - 1 &&
              !(showAdminGuidance && row.id === 'instance-push');
            const isExternalAction = row.actionKind === 'open-admin-settings';
            const rowActionDisabled =
              row.actionKind === 'enable-all-categories'
                ? preferencesDisabled
                : row.actionKind === 'request-os-permission' ||
                    row.actionKind === 'open-os-settings'
                  ? busy || liveActionBusy
                  : effectiveBusy;

            return (
              <React.Fragment key={row.id}>
                <SurfaceCard
                  testID={`notifications-check-${row.id}`}
                  isLast={isLastRow && !(row.id === 'instance-push' && showAdminGuidance)}
                >
                  <View style={styles.checklistRow}>
                    <View style={styles.checklistIcon}>{renderDiagnosticIcon(row.severity)}</View>
                    <View style={styles.checklistBody}>
                      <View style={styles.checklistHeaderLine}>
                        <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                          {row.title}
                        </Text>
                        {row.blocking ? (
                          <View
                            style={[
                              styles.statusPill,
                              {
                                borderRadius: radii.xs,
                                backgroundColor: colors.bgSubtle,
                                borderColor:
                                  row.severity === 'err'
                                    ? colors.statusErr
                                    : colors.statusWarn,
                              },
                            ]}
                          >
                            <Text
                              style={[
                                typography.micro,
                                {
                                  color:
                                    row.severity === 'err'
                                      ? colors.statusErr
                                      : colors.statusWarn,
                                },
                              ]}
                            >
                              Action needed
                            </Text>
                          </View>
                        ) : null}
                      </View>

                      <Text style={[typography.secondary, { color: colors.textSecondary }]}>
                        {row.detail}
                      </Text>

                      {row.blocking && row.actionLabel && row.actionKind ? (
                        <View style={styles.fixButtonWrap}>
                          <Pressable
                            testID={`notifications-fix-${row.id}`}
                            onPress={() => void handleDiagnosticFixAction(row.actionKind!)}
                            disabled={rowActionDisabled}
                            accessibilityRole="button"
                            accessibilityLabel={row.actionAccessibilityLabel ?? row.actionLabel}
                            accessibilityState={{
                              disabled: rowActionDisabled,
                            }}
                            style={({ pressed }) => [
                              styles.fixButton,
                              {
                                borderRadius: radii.sm,
                                borderColor:
                                  row.severity === 'err'
                                    ? colors.statusErr
                                    : colors.borderStrong,
                                backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                                opacity: rowActionDisabled ? 0.55 : 1,
                              },
                            ]}
                          >
                            {isExternalAction ? (
                              <ExternalLink
                                size={13}
                                color={
                                  row.severity === 'err' ? colors.statusErr : colors.accentText
                                }
                                strokeWidth={2}
                              />
                            ) : null}
                            <Text
                              style={[
                                typography.caption,
                                {
                                  color:
                                    row.severity === 'err'
                                      ? colors.statusErr
                                      : colors.accentText,
                                },
                              ]}
                            >
                              {row.actionLabel}
                            </Text>
                          </Pressable>
                        </View>
                      ) : null}

                      {row.id === 'instance-push' &&
                      showAdminGuidance &&
                      activeState.instancePushStatus !== 'enabled' ? (
                        <View
                          testID="notifications-admin-guidance"
                          style={[
                            styles.guidanceBox,
                            {
                              borderRadius: radii.sm,
                              borderColor: colors.borderHairline,
                              backgroundColor: colors.bgSubtle,
                              padding: spacing.sm,
                            },
                          ]}
                        >
                          <Text style={[typography.caption, { color: colors.textSecondary }]}>
                            {adminGuidanceCopy}
                          </Text>
                        </View>
                      ) : null}
                    </View>
                  </View>
                </SurfaceCard>
              </React.Fragment>
            );
          })}
        </SurfaceSection>

        <SurfaceSection
          testID="notifications-badge-section"
          title="Badge style"
          description="Applies to Mail and Tasks inside Outpost and the home screen app icon."
        >
          <View style={{ paddingHorizontal: horizontalPadding, gap: spacing.xs }}>
            <View
              testID="notifications-badge-mode-control"
              accessibilityRole="radiogroup"
              accessibilityLabel="Badge style"
              style={[
                styles.segmentedTrack,
                {
                  borderRadius: radii.md,
                  borderColor: colors.borderStrong,
                  backgroundColor: colors.bgChrome,
                  padding: 3,
                },
              ]}
            >
              {NOTIFICATION_BADGE_MODE_OPTIONS.map((option) => {
                const selected = activeState.badgeMode === option.value;
                return (
                  <Pressable
                    key={option.value}
                    testID={`notifications-badge-mode-${option.value}`}
                    onPress={() => void handleSelectBadgeMode(option.value)}
                    disabled={preferencesDisabled}
                    accessibilityRole="radio"
                    accessibilityLabel={`${option.label} badge style`}
                    accessibilityState={{ selected, disabled: preferencesDisabled }}
                    style={({ pressed }) => [
                      styles.segmentedItem,
                      {
                        borderRadius: radii.sm,
                        borderWidth: 1,
                        borderColor: selected
                          ? colorMode === 'dark'
                            ? colors.selectionBorder
                            : colors.borderStrong
                          : 'transparent',
                        backgroundColor: selected
                          ? colorMode === 'dark'
                            ? colors.accentSoft
                            : colors.bgElevated
                          : pressed
                            ? colors.bgHover
                            : 'transparent',
                        opacity: preferencesDisabled ? 0.6 : 1,
                      },
                      selected && colorMode === 'light'
                        ? shadowTokenToStyle(shadows.shadowSheet)
                        : null,
                    ]}
                  >
                    <Text
                      numberOfLines={1}
                      style={[
                        typography.bodyMedium,
                        {
                          color: selected
                            ? colorMode === 'dark'
                              ? colors.accentText
                              : colors.textPrimary
                            : colors.textSecondary,
                          ...(selected ? { fontWeight: '600' as const } : null),
                        },
                      ]}
                    >
                      {option.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
            <Text
              testID="notifications-badge-iphone-help"
              style={[typography.caption, { color: colors.textSecondary }]}
            >
              {badgeStyleHelpText}
            </Text>
          </View>
        </SurfaceSection>

        <SurfaceSection
          testID="notifications-categories-section"
          title="Notification categories"
          description="Shared across all your browsers, phones, and tablets."
          grouped
        >
          {NOTIFICATION_CATEGORY_ITEMS.map((item, index) => {
            const value = activeState.categories[item.key];
            const description =
              item.noMobilePushDescription && activeState.instancePushStatus !== 'enabled'
                ? item.noMobilePushDescription
                : item.enabledDescription;

            return (
              <SurfaceCard
                key={item.key}
                testID={`notifications-category-${item.testIdSuffix}`}
                isLast={index === NOTIFICATION_CATEGORY_ITEMS.length - 1}
              >
                <View
                  style={[styles.switchRow, { opacity: preferencesDisabled ? 0.55 : 1 }]}
                >
                  <View style={styles.switchCopy}>
                    <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                      {item.label}
                    </Text>
                    <Text style={[typography.secondary, { color: colors.textSecondary }]}>
                      {description}
                    </Text>
                  </View>
                  <Switch
                    testID={`notifications-category-switch-${item.testIdSuffix}`}
                    value={value}
                    disabled={preferencesDisabled}
                    onValueChange={(next) => void handleToggleCategory(item.key, next)}
                    accessibilityLabel={item.label}
                    accessibilityState={{ disabled: preferencesDisabled }}
                    trackColor={{ false: switchTrackFalse, true: switchTrackTrue }}
                    ios_backgroundColor={switchTrackFalse}
                    thumbColor={switchThumbColor}
                  />
                </View>
              </SurfaceCard>
            );
          })}
        </SurfaceSection>

        <SurfaceSection
          testID="notifications-this-device-section"
          title="This device"
          description="Turn alerts on or off for this phone or tablet without changing your other devices."
          grouped
        >
          <SurfaceCard isLast>
            <View style={[styles.switchRow, { opacity: effectiveBusy ? 0.55 : 1 }]}>
              <View style={styles.switchCopy}>
                <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                  Receive notifications on this device
                </Text>
                <Text style={[typography.secondary, { color: colors.textSecondary }]}>
                  {thisDeviceDescription}
                </Text>
              </View>
              <Switch
                testID="notifications-this-device-switch"
                value={activeState.thisDeviceEnabled}
                disabled={effectiveBusy}
                onValueChange={(next) => void handleToggleThisDevice(next)}
                accessibilityLabel="Receive notifications on this device"
                accessibilityState={{ disabled: effectiveBusy }}
                trackColor={{ false: switchTrackFalse, true: switchTrackTrue }}
                ios_backgroundColor={switchTrackFalse}
                thumbColor={switchThumbColor}
              />
            </View>
          </SurfaceCard>
        </SurfaceSection>

        <SurfaceSection
          testID="notifications-devices-section"
          title="Devices signed up for notifications"
          description="Browsers, phones, and tablets registered for alerts. Inactive devices are removed automatically after 90 days."
          grouped
        >
          <View
            style={[
              styles.sectionToolbar,
              {
                paddingHorizontal: surfaceMetrics.contentPaddingHorizontal,
                paddingVertical: spacing.xs,
                borderBottomColor: colors.borderHairline,
              },
            ]}
          >
            <View style={styles.toolbarTitle}>
              <Bell size={14} color={colors.accentText} strokeWidth={1.9} />
              <Text
                testID="notifications-devices-count"
                style={[typography.caption, { color: colors.textSecondary }]}
              >
                {activeState.devicesStatus === 'unavailable'
                  ? 'Unavailable while offline'
                  : activeState.devicesStatus === 'loading'
                    ? 'Checking signed-up devices…'
                    : partitionedDevices.totalCount === 1
                      ? '1 signed-up device'
                      : `${partitionedDevices.totalCount} signed-up devices`}
              </Text>
            </View>
            {canRefresh ? (
              <Pressable
                testID="notifications-refresh-devices"
                onPress={() => void handleLiveRefresh()}
                disabled={effectiveBusy}
                accessibilityRole="button"
                accessibilityLabel="Refresh notification devices"
                accessibilityState={{ disabled: effectiveBusy }}
                style={({ pressed }) => [
                  styles.inlineButton,
                  {
                    borderColor: colors.borderHairline,
                    backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                    opacity: effectiveBusy ? 0.55 : 1,
                  },
                ]}
              >
                <RefreshCw size={13} color={colors.accentText} strokeWidth={2} />
                <Text style={[typography.caption, { color: colors.accentText }]}>Refresh</Text>
              </Pressable>
            ) : null}
          </View>

          {partitionedDevices.visible.length === 0 ? (
            <SurfaceCard testID="notifications-devices-empty" isLast>
              <Text style={[typography.secondary, { color: colors.textSecondary }]}>
                {activeState.devicesStatus === 'unavailable'
                  ? 'Could not load signed-up devices while offline. Tap Try again or Refresh once connected.'
                  : activeState.devicesStatus === 'loading'
                    ? 'Loading signed-up devices…'
                    : 'No browsers or mobile devices are signed up for push notifications yet.'}
              </Text>
            </SurfaceCard>
          ) : (
            <>
              {partitionedDevices.visible.map((device, index) => {
                const Icon: LucideIcon = device.kind === 'browser' ? Globe : Smartphone;
                const isRemoving = removingDeviceId === device.id;
                const showExpandRow = partitionedDevices.hiddenCount > 0 || showAllDevices;
                const isLast =
                  index === partitionedDevices.visible.length - 1 && !showExpandRow;
                const metaParts = [
                  formatNotificationDeviceKind(device.kind),
                  `Added ${formatNotificationRelativeTime(device.createdAt, referenceNowMs)}`,
                  device.lastPushAt
                    ? `Last push ${formatNotificationRelativeTime(device.lastPushAt, referenceNowMs)}`
                    : null,
                ].filter(Boolean);
                const attentionPills = getNotificationDeviceAttentionPills(device);

                return (
                  <SurfaceCard
                    key={device.id}
                    testID={`notifications-device-${device.id}`}
                    isLast={isLast}
                  >
                    <View style={styles.deviceCardBody}>
                      <View style={styles.deviceRow}>
                        <Icon
                          size={17}
                          color={device.current ? colors.accentText : colors.textSecondary}
                          strokeWidth={1.85}
                          style={styles.deviceIcon}
                        />
                        <View style={styles.deviceCopy}>
                          <View style={styles.nameRow}>
                            <Text
                              numberOfLines={1}
                              style={[typography.bodyMedium, { color: colors.textPrimary }]}
                            >
                              {device.label}
                            </Text>
                            {device.current ? (
                              <View
                                testID={`notifications-device-current-badge-${device.id}`}
                                style={[
                                  styles.badge,
                                  {
                                    borderRadius: radii.xs,
                                    backgroundColor: colors.selectionBg,
                                    borderWidth: 1,
                                    borderColor: colors.selectionBorder,
                                  },
                                ]}
                              >
                                <Text style={[typography.micro, { color: colors.accentText }]}>
                                  This device
                                </Text>
                              </View>
                            ) : null}
                            {attentionPills.map((pill) => {
                              const pillBorderColor =
                                pill.tone === 'err'
                                  ? colors.statusErr
                                  : pill.tone === 'warn'
                                    ? colors.statusWarn
                                    : colors.borderHairline;
                              const pillTextColor =
                                pill.tone === 'err'
                                  ? colors.statusErr
                                  : pill.tone === 'warn'
                                    ? colors.statusWarn
                                    : colors.textMuted;
                              return (
                                <View
                                  key={pill.kind}
                                  testID={`notifications-device-pill-${pill.kind}-${device.id}`}
                                  style={[
                                    styles.badge,
                                    {
                                      borderRadius: radii.xs,
                                      backgroundColor: colors.bgSubtle,
                                      borderWidth: 1,
                                      borderColor: pillBorderColor,
                                    },
                                  ]}
                                >
                                  <Text style={[typography.micro, { color: pillTextColor }]}>
                                    {pill.label}
                                  </Text>
                                </View>
                              );
                            })}
                          </View>

                          <Text style={[typography.caption, { color: colors.textSecondary }]}>
                            {metaParts.join(' · ')}
                          </Text>
                        </View>

                        {/* This device is controlled by the dedicated "This device" switch above (or removed on sign-out)
                            so foreground check-ins never silently re-register a removed current device. */}
                        {!device.current ? (
                          <Pressable
                            testID={`notifications-device-remove-${device.id}`}
                            onPress={() => void handleRemoveDevice(device)}
                            disabled={effectiveBusy || isRemoving}
                            accessibilityRole="button"
                            accessibilityLabel={`Remove ${device.label}`}
                            accessibilityState={{
                              disabled: effectiveBusy || isRemoving,
                              busy: isRemoving,
                            }}
                            style={({ pressed }) => [
                              styles.inlineButton,
                              {
                                borderColor: colors.borderHairline,
                                backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                                opacity: effectiveBusy || isRemoving ? 0.55 : 1,
                              },
                            ]}
                          >
                            {isRemoving ? (
                              <ActivityIndicator size="small" color={colors.statusErr} />
                            ) : (
                              <Text style={[typography.caption, { color: colors.statusErr }]}>
                                Remove
                              </Text>
                            )}
                          </Pressable>
                        ) : null}
                      </View>

                      {device.kind !== 'browser' && !device.current ? (
                        <View
                          style={[
                            styles.deviceToggleRow,
                            { borderTopColor: colors.borderHairline },
                          ]}
                        >
                          <Text style={[typography.caption, { color: colors.textSecondary }]}>
                            Push alerts on this device
                          </Text>
                          <Switch
                            testID={`notifications-device-toggle-${device.id}`}
                            value={device.enabled}
                            disabled={effectiveBusy}
                            onValueChange={(next) =>
                              void handleToggleDeviceEnabled(device.id, next)
                            }
                            accessibilityLabel={`Push alerts on ${device.label}`}
                            accessibilityState={{ disabled: effectiveBusy }}
                            trackColor={{ false: switchTrackFalse, true: switchTrackTrue }}
                            ios_backgroundColor={switchTrackFalse}
                            thumbColor={switchThumbColor}
                          />
                        </View>
                      ) : null}
                    </View>
                  </SurfaceCard>
                );
              })}

              {partitionedDevices.hiddenCount > 0 || showAllDevices ? (
                <SurfaceCard isLast>
                  <Pressable
                    testID="notifications-devices-show-all"
                    onPress={() => {
                      triggerSelectionHaptic();
                      setShowAllDevices((prev) => !prev);
                    }}
                    accessibilityRole="button"
                    accessibilityLabel={
                      showAllDevices
                        ? 'Show fewer devices'
                        : `Show all ${partitionedDevices.totalCount} devices`
                    }
                    style={({ pressed }) => [
                      styles.secondaryButton,
                      {
                        borderRadius: radii.sm,
                        borderColor: colors.borderHairline,
                        backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                      },
                    ]}
                  >
                    {showAllDevices ? (
                      <ChevronUp size={15} color={colors.accentText} strokeWidth={2} />
                    ) : (
                      <ChevronDown size={15} color={colors.accentText} strokeWidth={2} />
                    )}
                    <Text style={[typography.bodyMedium, { color: colors.accentText }]}>
                      {showAllDevices
                        ? 'Show fewer'
                        : `Show all (${partitionedDevices.hiddenCount} more)`}
                    </Text>
                  </Pressable>
                </SurfaceCard>
              ) : null}
            </>
          )}
        </SurfaceSection>
      </ScrollView>
    </WorkSurface>
  );
}

const styles = StyleSheet.create({
  noticeBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderBottomWidth: 1,
    marginBottom: 4,
  },
  noticeText: {
    flex: 1,
  },
  inlineRetryButton: {
    minHeight: 28,
    justifyContent: 'center',
    paddingHorizontal: 4,
  },
  checklistRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
  },
  checklistIcon: {
    marginTop: 2,
    flexShrink: 0,
  },
  checklistBody: {
    flex: 1,
    minWidth: 0,
    gap: 4,
  },
  checklistHeaderLine: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 8,
  },
  statusPill: {
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderWidth: 1,
  },
  fixButtonWrap: {
    marginTop: 4,
    flexDirection: 'row',
  },
  fixButton: {
    minHeight: 34,
    paddingHorizontal: 12,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
  },
  guidanceBox: {
    marginTop: 4,
    borderWidth: 1,
  },
  segmentedTrack: {
    flexDirection: 'row',
    borderWidth: 1,
    gap: 3,
  },
  segmentedItem: {
    flex: 1,
    minHeight: 40,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 8,
  },
  switchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  switchCopy: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  sectionToolbar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderBottomWidth: 1,
  },
  toolbarTitle: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  inlineButton: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
    minHeight: 32,
    paddingHorizontal: 10,
    borderWidth: 1,
    flexShrink: 0,
  },
  deviceCardBody: {
    gap: 8,
  },
  deviceRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
  },
  deviceIcon: {
    marginTop: 2,
    flexShrink: 0,
  },
  deviceCopy: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  nameRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 6,
  },
  badge: {
    paddingHorizontal: 6,
    paddingVertical: 1,
  },
  deviceToggleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    paddingTop: 8,
    marginLeft: 27,
    borderTopWidth: 1,
  },
  secondaryButton: {
    minHeight: 40,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingHorizontal: 14,
  },
});
