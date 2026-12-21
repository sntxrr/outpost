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
import React, { useCallback, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Linking,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  View,
} from 'react-native';

import { formatCapabilityGateMessage } from '@/auth/capabilities';
import { useOptionalCoreRuntime, useOptionalMobileRuntime, usePullToRefresh } from '@/core';
import {
  shadowTokenToStyle,
  SurfaceCard,
  SurfaceSection,
  WorkSurface,
} from '@/surfaces';
import { useTheme } from '@/theme';

export type OsNotificationPermission = 'granted' | 'undetermined' | 'denied';

export type MobilePushRegistrationState =
  | 'active'
  | 'pending'
  | 'needs_reregister'
  | 'unregistered';

export type InstanceMobilePushStatus =
  | 'enabled'
  | 'disabled'
  | 'revoked'
  | 'server_unsupported';

export type NotificationBadgeMode = 'dot' | 'count' | 'off';

export type NotificationCategoryKey = 'mail' | 'mailFollowup' | 'calendar' | 'tasks';

export interface NotificationCategoryPreferences {
  readonly mail: boolean;
  readonly mailFollowup: boolean;
  readonly calendar: boolean;
  readonly tasks: boolean;
}

export type NotificationDeviceKind = 'browser' | 'ios' | 'android';

export interface NotificationDeviceItem {
  readonly id: string;
  readonly kind: NotificationDeviceKind;
  readonly label: string;
  readonly current: boolean;
  readonly enabled: boolean;
  readonly registrationState?: MobilePushRegistrationState;
  readonly osNotificationsEnabled?: boolean;
  readonly createdAt: string;
  readonly lastSeenAt?: string | null;
  readonly lastPushAt?: string | null;
}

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
  /** Optional minimum Outpost server version shown when `instancePushStatus === 'server_unsupported'`. */
  readonly requiredServerVersion?: string | null;
  readonly lastPushArrivedAt: string | null;
  /** Whether local reminder alerts are active when remote mobile push is unavailable. */
  readonly localRemindersActive?: boolean;
  readonly devices: readonly NotificationDeviceItem[];
  readonly isAdmin?: boolean;
  readonly adminMobilePushUrl?: string | null;
}

export interface NotificationsSettingsScreenProps {
  /**
   * Controlled notification settings snapshot supplied by live wiring (#1184).
   * When omitted, the screen runs with interactive placeholder state for preview.
   */
  readonly state?: NotificationsSettingsState;
  /** Optional initial state overrides when running in uncontrolled/prototype mode. */
  readonly initialState?: Partial<NotificationsSettingsState>;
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

const DEFAULT_MOBILE_PUSH_MIN_SERVER_VERSION = '1.1.0';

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
  return `${parsed.origin}/admin/general`;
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
  options?: { readonly nowMs?: number },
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
  } else if (state.instancePushStatus !== 'enabled') {
    if (state.localRemindersActive !== false) {
      rows.push({
        id: 'this-device',
        title: 'This device',
        detail:
          'On for this device · Local alerts cover Calendar, Task, and Follow-up reminders.',
        severity: 'ok',
        blocking: false,
      });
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
  } else if (state.registrationState === 'pending') {
    rows.push({
      id: 'this-device',
      title: 'This device',
      detail: 'Finishing secure device check-in with your Instance.',
      severity: 'warn',
      blocking: true,
      actionLabel: 'Retry check-in',
      actionKind: 'retry-registration',
      actionAccessibilityLabel: 'Retry device push check-in',
    });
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
  if (state.instancePushStatus === 'enabled') {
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
      'mobile_push',
      state.requiredServerVersion ?? DEFAULT_MOBILE_PUSH_MIN_SERVER_VERSION,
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
        state.instancePushStatus === 'enabled'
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

/**
 * User Settings -> Notifications screen (#1167, Spec #1161):
 * - Ordered 5-step diagnostic status checklist at the top with one direct fix action
 *   button on every blocking row.
 * - Badge style (`Dot` / `Count` / `Off`) with short iPhone-specific help text.
 * - Shared four Workspace category switches (`New mail`, `Follow-up reminders`,
 *   `Calendar reminders`, `Task reminders`).
 * - Per-device push toggle for this device.
 * - Unified "Devices signed up for notifications" list (`This device` pinned +
 *   5 most recently active + `Show all`, with Remove).
 *
 * Accepts controlled `state` + callbacks so #1184 can wire live push, local reminder
 * alerts, and server capabilities cleanly without changing screen layout or semantics.
 */
export function NotificationsSettingsScreen({
  state: controlledState,
  initialState,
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
  const { theme } = useTheme();
  const { colors, radii, shadows, spacing, surfaceMetrics, typography } = theme;

  const platform: 'ios' | 'android' =
    explicitPlatform ?? (Platform.OS === 'android' ? 'android' : 'ios');

  const authState = coreRuntime?.authSession.state;
  const userProfile = mobileRuntime?.userProfile;
  const derivedIsAdmin =
    userProfile?.isAdmin ??
    (authState?.status === 'signed_in' ? Boolean(authState.isAdmin) : false);
  const derivedInstanceUrl =
    authState?.status === 'signed_in' || authState?.status === 'app_too_old'
      ? authState.instanceUrl
      : null;
  const derivedAdminUrl = buildWebAdminMobilePushUrl(derivedInstanceUrl);

  const [mountNowMs, setMountNowMs] = useState<number>(() => Date.now());
  const referenceNowMs = nowMs ?? mountNowMs;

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

  const activeState = controlledState ?? internalState;
  const isControlled = controlledState !== undefined;

  const [showAllDevices, setShowAllDevices] = useState(false);
  const [showAdminGuidance, setShowAdminGuidance] = useState(false);
  const [removingDeviceId, setRemovingDeviceId] = useState<string | null>(null);
  const [statusFeedback, setStatusFeedback] = useState<string | null>(null);

  const diagnosticRows = useMemo(
    () => buildNotificationDiagnosticRows(activeState, { nowMs: referenceNowMs }),
    [activeState, referenceNowMs],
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

  const handleRequestOsPermission = useCallback(async () => {
    triggerSelectionHaptic();
    setStatusFeedback(null);
    if (onRequestOsPermission) {
      await onRequestOsPermission();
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
  }, [isControlled, onRequestOsPermission, triggerSelectionHaptic]);

  const handleOpenOsSettings = useCallback(async () => {
    triggerSelectionHaptic();
    setStatusFeedback(null);
    if (onOpenOsNotificationSettings) {
      await onOpenOsNotificationSettings();
      return;
    }
    try {
      await Linking.openSettings();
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
  }, [isControlled, onEnableAllCategories, triggerSelectionHaptic]);

  const handleToggleCategory = useCallback(
    async (key: NotificationCategoryKey, next: boolean) => {
      triggerSelectionHaptic();
      setStatusFeedback(null);
      if (onToggleCategory) {
        await onToggleCategory(key, next);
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
    [isControlled, onToggleCategory, triggerSelectionHaptic],
  );

  const handleToggleThisDevice = useCallback(
    async (next: boolean) => {
      triggerSelectionHaptic();
      setStatusFeedback(null);
      if (onToggleThisDevice) {
        await onToggleThisDevice(next);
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
    [isControlled, onToggleThisDevice, triggerSelectionHaptic],
  );

  const handleRetryRegistration = useCallback(async () => {
    triggerSelectionHaptic();
    setStatusFeedback(null);
    if (onRetryRegistration) {
      await onRetryRegistration();
      return;
    }
    if (!isControlled) {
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
    isControlled,
    onRetryRegistration,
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
      if (!isControlled) {
        setInternalState((prev) => ({
          ...prev,
          badgeMode: nextMode,
        }));
      }
    },
    [isControlled, onSelectBadgeMode, triggerSelectionHaptic],
  );

  const handleToggleDeviceEnabled = useCallback(
    async (deviceId: string, next: boolean) => {
      triggerSelectionHaptic();
      setStatusFeedback(null);
      if (onToggleDeviceEnabled) {
        await onToggleDeviceEnabled(deviceId, next);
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
    [isControlled, onToggleDeviceEnabled, triggerSelectionHaptic],
  );

  const handleRemoveDevice = useCallback(
    async (device: NotificationDeviceItem) => {
      if (removingDeviceId) {
        return;
      }
      triggerSelectionHaptic();
      setRemovingDeviceId(device.id);
      setStatusFeedback(null);
      try {
        if (onRemoveDevice) {
          await onRemoveDevice(device.id);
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
        setRemovingDeviceId(null);
      }
    },
    [isControlled, onRemoveDevice, removingDeviceId, triggerSelectionHaptic],
  );

  const { refreshControl } = usePullToRefresh({
    testID: 'notifications-refresh-control',
    onRefresh: async () => {
      setMountNowMs(Date.now());
      if (onRefresh) {
        await onRefresh();
      }
    },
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

  const thisDeviceDescription = !activeState.thisDeviceEnabled
    ? 'Notifications are paused on this device only.'
    : activeState.instancePushStatus !== 'enabled'
      ? 'Using local alerts on this device for synced Calendar, Task, and Follow-up reminders.'
      : activeState.registrationState === 'pending'
        ? 'Waiting for secure device check-in to complete.'
        : activeState.registrationState === 'needs_reregister'
          ? 'Re-register this device above to resume push alerts.'
          : activeState.registrationState === 'unregistered'
            ? 'Register this device above to receive push alerts.'
            : 'Receiving instant zero-content push alerts on this device.';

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
        refreshControl={onRefresh ? refreshControl : undefined}
        contentContainerStyle={{
          paddingTop: spacing.sm,
          paddingBottom: spacing.xxxl,
        }}
        showsVerticalScrollIndicator={false}
      >
        {errorMessage ? (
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
              {errorMessage}
            </Text>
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
                            disabled={busy}
                            accessibilityRole="button"
                            accessibilityLabel={row.actionAccessibilityLabel ?? row.actionLabel}
                            accessibilityState={{ disabled: busy }}
                            style={({ pressed }) => [
                              styles.fixButton,
                              {
                                borderRadius: radii.sm,
                                borderColor:
                                  row.severity === 'err'
                                    ? colors.statusErr
                                    : colors.borderStrong,
                                backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                                opacity: busy ? 0.55 : 1,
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
                  borderColor: colors.borderHairline,
                  backgroundColor: colors.bgHover,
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
                    disabled={busy}
                    accessibilityRole="radio"
                    accessibilityLabel={`${option.label} badge style`}
                    accessibilityState={{ selected, disabled: busy }}
                    style={({ pressed }) => [
                      styles.segmentedItem,
                      {
                        borderRadius: radii.sm,
                        backgroundColor: selected
                          ? colors.bgElevated
                          : pressed
                            ? colors.bgSubtle
                            : 'transparent',
                        opacity: busy ? 0.6 : 1,
                      },
                      selected ? shadowTokenToStyle(shadows.shadowSheet) : null,
                    ]}
                  >
                    <Text
                      numberOfLines={1}
                      style={[
                        typography.bodyMedium,
                        {
                          color: selected ? colors.textPrimary : colors.textSecondary,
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
              On iPhone, Dot hides the home screen badge and Count shows unread Inbox mail plus due
              tasks. Inside Outpost, Dot and Count both work.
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
                <View style={styles.switchRow}>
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
                    disabled={busy}
                    onValueChange={(next) => void handleToggleCategory(item.key, next)}
                    accessibilityLabel={item.label}
                    trackColor={{ false: colors.borderHairline, true: colors.accent }}
                    thumbColor={colors.bgElevated}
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
            <View style={styles.switchRow}>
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
                disabled={busy}
                onValueChange={(next) => void handleToggleThisDevice(next)}
                accessibilityLabel="Receive notifications on this device"
                trackColor={{ false: colors.borderHairline, true: colors.accent }}
                thumbColor={colors.bgElevated}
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
                {partitionedDevices.totalCount === 1
                  ? '1 signed-up device'
                  : `${partitionedDevices.totalCount} signed-up devices`}
              </Text>
            </View>
            {onRefresh ? (
              <Pressable
                testID="notifications-refresh-devices"
                onPress={() => void onRefresh()}
                disabled={busy}
                accessibilityRole="button"
                accessibilityLabel="Refresh notification devices"
                style={({ pressed }) => [
                  styles.inlineButton,
                  {
                    borderColor: colors.borderHairline,
                    backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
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
                No browsers or mobile devices are signed up for push notifications yet.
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
                            {device.kind !== 'browser' && !device.enabled ? (
                              <View
                                style={[
                                  styles.badge,
                                  {
                                    borderRadius: radii.xs,
                                    backgroundColor: colors.bgSubtle,
                                    borderWidth: 1,
                                    borderColor: colors.borderHairline,
                                  },
                                ]}
                              >
                                <Text style={[typography.micro, { color: colors.textMuted }]}>
                                  Paused
                                </Text>
                              </View>
                            ) : null}
                            {device.kind !== 'browser' &&
                            device.registrationState === 'needs_reregister' ? (
                              <View
                                style={[
                                  styles.badge,
                                  {
                                    borderRadius: radii.xs,
                                    backgroundColor: colors.bgSubtle,
                                    borderWidth: 1,
                                    borderColor: colors.statusErr,
                                  },
                                ]}
                              >
                                <Text style={[typography.micro, { color: colors.statusErr }]}>
                                  Needs re-register
                                </Text>
                              </View>
                            ) : null}
                            {device.kind !== 'browser' &&
                            device.registrationState === 'pending' ? (
                              <View
                                style={[
                                  styles.badge,
                                  {
                                    borderRadius: radii.xs,
                                    backgroundColor: colors.bgSubtle,
                                    borderWidth: 1,
                                    borderColor: colors.statusWarn,
                                  },
                                ]}
                              >
                                <Text style={[typography.micro, { color: colors.statusWarn }]}>
                                  Pending
                                </Text>
                              </View>
                            ) : null}
                          </View>

                          <Text style={[typography.caption, { color: colors.textSecondary }]}>
                            {metaParts.join(' · ')}
                          </Text>
                        </View>

                        <Pressable
                          testID={`notifications-device-remove-${device.id}`}
                          onPress={() => void handleRemoveDevice(device)}
                          disabled={busy || isRemoving}
                          accessibilityRole="button"
                          accessibilityLabel={`Remove ${device.label}`}
                          accessibilityState={{ disabled: busy || isRemoving, busy: isRemoving }}
                          style={({ pressed }) => [
                            styles.inlineButton,
                            {
                              borderColor: colors.borderHairline,
                              backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                              opacity: busy || isRemoving ? 0.55 : 1,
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
                            disabled={busy}
                            onValueChange={(next) =>
                              void handleToggleDeviceEnabled(device.id, next)
                            }
                            accessibilityLabel={`Push alerts on ${device.label}`}
                            trackColor={{ false: colors.borderHairline, true: colors.accent }}
                            thumbColor={colors.bgElevated}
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
