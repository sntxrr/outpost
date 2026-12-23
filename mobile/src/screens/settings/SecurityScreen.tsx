import type { OutpostApiClient } from '@outpost/api-client';
import * as WebBrowser from 'expo-web-browser';
import {
  AlertTriangle,
  Check,
  ChevronRight,
  ExternalLink,
  Globe,
  HardDrive,
  LogOut,
  RefreshCw,
  Shield,
  Smartphone,
  Tablet,
} from 'lucide-react-native';
import React, { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import {
  ActivityIndicator,
  Linking,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  View,
} from 'react-native';

import {
  useOptionalCoreRuntime,
  useOptionalMobileRuntime,
  usePullToRefresh,
  type AuthSessionProvider,
  type MobileUserProfile,
} from '@/core';
import { formatCapabilityGateMessage, hasCapability, MOBILE_CAPABILITIES } from '@/auth/capabilities';
import { useResponsiveLayout } from '@/layout';
import {
  APP_LOCK_FILES_DISCLOSURE,
  APP_LOCK_TIMEOUT_OPTIONS,
  DEFAULT_APP_LOCK_TIMEOUT_SECONDS,
  formatAppLockTimeout,
  type AppLockController,
  type AppLockSnapshot,
  type AppLockTimeoutSeconds,
} from '@/security';
import { useExternalLookupsSetting } from '@/settings/external-lookups';
import { createDeviceSettingsStore, type DeviceSettingsStore } from '@/storage';
import {
  InlineNoticeBanner,
  SurfaceCard,
  SurfaceSection,
  SwipeDismissSheet,
  WorkSurface,
} from '@/surfaces';
import { useTheme } from '@/theme';

import {
  buildWebSecuritySettingsUrl,
  fetchSignedInDevices,
  formatDeviceAppVersion,
  formatDeviceKind,
  formatDeviceLocation,
  formatDeviceName,
  formatDevicePlatform,
  isCurrentDevice,
  isLockedDevice,
  isTabletDeviceName,
  revokeSignedInDevice,
  signOutOtherDevices,
  sortDevicesWithCurrentFirst,
  wipeLockedDriveDevice,
  type SignedInDevice,
} from './security-service';

export interface SecurityScreenProps {
  readonly authSession?: AuthSessionProvider;
  readonly apiClient?: OutpostApiClient | null;
  readonly userProfile?: MobileUserProfile | null;
  /** Optional explicit App Lock controller override for tests (defaults to live runtime `appLock`). */
  readonly appLock?: AppLockController | null;
  /** Optional explicit device settings store override for tests (defaults to live `storage.durable`). */
  readonly deviceSettings?: DeviceSettingsStore | null;
  /** Optional explicit pending changes count override for tests (defaults to live `queueEngine`). */
  readonly pendingChangesCount?: number;
  /** Injectable browser opener for tests (defaults to `expo-web-browser` with `Linking` fallback). */
  readonly openWebBrowser?: (url: string) => Promise<void>;
}

const INERT_APP_LOCK_SNAPSHOT: AppLockSnapshot = {
  hydrated: true,
  enabled: false,
  timeoutSeconds: DEFAULT_APP_LOCK_TIMEOUT_SECONDS,
  locked: false,
  shieldVisible: false,
  authenticating: false,
  promptDismissed: false,
  lastError: null,
};

async function defaultOpenWebBrowser(url: string): Promise<void> {
  try {
    await WebBrowser.openBrowserAsync(url);
  } catch {
    await Linking.openURL(url);
  }
}

function formatTimestamp(iso: string | null | undefined): string {
  if (!iso) {
    return 'Unknown';
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  return date.toLocaleString();
}

/**
 * User Settings -> Security screen (#1047, ADR-0002):
 * - Sign-in status (Instance URL, signed-in account, current session family).
 * - Unified `GET /api/v1/me/devices` list marking this device via `family_id`.
 * - Remote sign-out (`DELETE /api/v1/me/devices/{id}`) for other browsers/phones.
 * - Local Sign out (works offline / expired access token, calls best-effort revoke + full wipe).
 * - System-browser handoff to web Security settings for Step-up actions.
 */
export function SecurityScreen({
  authSession: explicitAuthSession,
  apiClient: explicitApiClient,
  userProfile: explicitUserProfile,
  appLock: explicitAppLock,
  deviceSettings: explicitDeviceSettings,
  pendingChangesCount: explicitPendingChangesCount,
  openWebBrowser = defaultOpenWebBrowser,
}: SecurityScreenProps) {
  const coreRuntime = useOptionalCoreRuntime();
  const mobileRuntime = useOptionalMobileRuntime();
  const layout = useResponsiveLayout();
  const { theme } = useTheme();
  const { colorMode, colors, radii, spacing, surfaceMetrics, typography } = theme;
  // Explicit high-contrast Switch styling across iOS & Android in both Light and Dark mode.
  const switchTrackFalse = colorMode === 'dark' ? '#4b5563' : '#94a3b8';
  const switchTrackTrue = colors.accent;
  const switchThumbColor = colorMode === 'dark' ? colors.textPrimary : '#ffffff';

  const queueEngine = mobileRuntime?.queueEngine ?? null;
  const subscribeQueue = useCallback(
    (listener: () => void) => (queueEngine ? queueEngine.subscribe(listener) : () => undefined),
    [queueEngine],
  );
  const getQueueTotal = useCallback(
    () => (queueEngine ? queueEngine.getSnapshot().counts.total : 0),
    [queueEngine],
  );
  const livePendingChangesCount = useSyncExternalStore(
    subscribeQueue,
    getQueueTotal,
    getQueueTotal,
  );
  const pendingChangesCount = explicitPendingChangesCount ?? livePendingChangesCount;
  const externalLookups = useExternalLookupsSetting(
    explicitApiClient !== undefined ? { apiClient: explicitApiClient } : {},
  );
  // ADR-0037: on a server without the setting, the switch gives way to the version it needs.
  const externalLookupsNeedsUpdate =
    !externalLookups.state.preferenceSupported && externalLookups.state.reason !== 'admin_disabled';

  const authSession = explicitAuthSession ?? coreRuntime?.authSession;
  const apiClient = explicitApiClient !== undefined ? explicitApiClient : (coreRuntime?.apiClient ?? null);
  const userProfile =
    explicitUserProfile !== undefined ? explicitUserProfile : (mobileRuntime?.userProfile ?? null);
  const appLock =
    explicitAppLock !== undefined ? explicitAppLock : (mobileRuntime?.appLock ?? null);
  const runtimeStorage = mobileRuntime?.storage ?? null;
  const deviceSettings = useMemo<DeviceSettingsStore | null>(() => {
    if (explicitDeviceSettings !== undefined) {
      return explicitDeviceSettings;
    }
    return runtimeStorage
      ? createDeviceSettingsStore({ durableStore: runtimeStorage.durable })
      : null;
  }, [explicitDeviceSettings, runtimeStorage]);

  const subscribeAppLock = useCallback(
    (listener: () => void) => (appLock ? appLock.subscribe(listener) : () => undefined),
    [appLock],
  );
  const getAppLockSnapshot = useCallback(
    () => (appLock ? appLock.getSnapshot() : INERT_APP_LOCK_SNAPSHOT),
    [appLock],
  );
  const appLockState = useSyncExternalStore(
    subscribeAppLock,
    getAppLockSnapshot,
    getAppLockSnapshot,
  );
  const [appLockBusy, setAppLockBusy] = useState(false);
  const [appLockNotice, setAppLockNotice] = useState<string | null>(null);
  const [timeoutSheetVisible, setTimeoutSheetVisible] = useState(false);

  const handleToggleAppLock = useCallback(
    async (nextEnabled: boolean) => {
      if (!appLock || appLockBusy) {
        return;
      }
      setAppLockBusy(true);
      setAppLockNotice(null);
      try {
        const result = await appLock.setEnabled(nextEnabled, deviceSettings);
        if (!result.ok) {
          setAppLockNotice(
            result.error ?? 'Could not verify your identity. App Lock was not enabled.',
          );
        }
      } catch (error) {
        setAppLockNotice(
          error instanceof Error && error.message
            ? error.message
            : 'Could not update App Lock.',
        );
      } finally {
        setAppLockBusy(false);
      }
    },
    [appLock, appLockBusy, deviceSettings],
  );

  const handleSelectTimeout = useCallback(
    async (seconds: AppLockTimeoutSeconds) => {
      if (!appLock) {
        setTimeoutSheetVisible(false);
        return;
      }
      setTimeoutSheetVisible(false);
      try {
        await appLock.setTimeoutSeconds(seconds, deviceSettings);
      } catch (error) {
        setAppLockNotice(
          error instanceof Error && error.message
            ? error.message
            : 'Could not save lock timeout.',
        );
      }
    },
    [appLock, deviceSettings],
  );

  const sessionState = authSession?.state;
  const instanceUrl =
    sessionState?.status === 'signed_in' || sessionState?.status === 'app_too_old'
      ? sessionState.instanceUrl
      : null;
  const currentFamilyId = sessionState?.status === 'signed_in' ? sessionState.familyId : null;
  const sessionCapabilities = sessionState?.status === 'signed_in' ? sessionState.capabilities : null;
  const canBulkSignOutOtherDevices = hasCapability(
    sessionCapabilities,
    MOBILE_CAPABILITIES.DRIVE_OAUTH,
  );
  const isAdmin =
    userProfile?.isAdmin ?? (sessionState?.status === 'signed_in' ? sessionState.isAdmin : false);

  const [devices, setDevices] = useState<readonly SignedInDevice[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingDevices, setLoadingDevices] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [devicesError, setDevicesError] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [wipingId, setWipingId] = useState<string | null>(null);
  const [pendingDeviceAction, setPendingDeviceAction] = useState<{
    readonly deviceId: string;
    readonly kind: 'revoke_drive' | 'wipe_locked';
  } | null>(null);
  const [confirmingSignOutOthers, setConfirmingSignOutOthers] = useState(false);
  const [signingOutOthers, setSigningOutOthers] = useState(false);
  const [confirmingSignOut, setConfirmingSignOut] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [actionMessage, setActionMessage] = useState<string | null>(null);

  const loadDevices = useCallback(
    async (options?: { readonly append?: boolean; readonly cursor?: string }) => {
      if (!apiClient) {
        setDevices([]);
        setHasMore(false);
        setNextCursor(null);
        setDevicesError(null);
        return;
      }
      const append = options?.append === true;
      if (append) {
        setLoadingMore(true);
      } else {
        setLoadingDevices(true);
        setPendingDeviceAction(null);
        setConfirmingSignOutOthers(false);
      }
      setDevicesError(null);

      const res = await fetchSignedInDevices(apiClient, {
        cursor: options?.cursor,
      });

      if (res.status === 'ok') {
        setDevices((prev) => (append ? [...prev, ...res.items] : [...res.items]));
        setHasMore(res.hasMore);
        setNextCursor(res.nextCursor);
      } else {
        setDevicesError(res.message ?? 'Could not load signed-in devices.');
      }

      setLoadingDevices(false);
      setLoadingMore(false);
    },
    [apiClient],
  );

  useEffect(() => {
    if (!apiClient) {
      return;
    }
    const controller = new AbortController();
    void fetchSignedInDevices(apiClient, { signal: controller.signal }).then((res) => {
      if (controller.signal.aborted) {
        return;
      }
      if (res.status === 'ok') {
        setDevices([...res.items]);
        setHasMore(res.hasMore);
        setNextCursor(res.nextCursor);
        setDevicesError(null);
      } else {
        setDevicesError(res.message ?? 'Could not load signed-in devices.');
      }
    });
    return () => {
      controller.abort();
    };
  }, [apiClient]);

  const sortedDevices = useMemo(
    () => sortDevicesWithCurrentFirst(devices, currentFamilyId),
    [devices, currentFamilyId],
  );
  const activeDeviceCount = useMemo(
    () => sortedDevices.filter((device) => !isLockedDevice(device)).length,
    [sortedDevices],
  );
  const lockedDeviceCount = sortedDevices.length - activeDeviceCount;
  const hasOtherActiveDevices = useMemo(
    () =>
      hasMore ||
      sortedDevices.some(
        (device) => !isCurrentDevice(device, currentFamilyId) && !isLockedDevice(device),
      ),
    [hasMore, sortedDevices, currentFamilyId],
  );
  const deviceActionBusy = Boolean(revokingId || wipingId || signingOutOthers);

  const handleRevokeDevice = useCallback(
    async (deviceId: string) => {
      if (!apiClient || deviceActionBusy) {
        return;
      }
      setPendingDeviceAction(null);
      setConfirmingSignOutOthers(false);
      setRevokingId(deviceId);
      setActionMessage(null);
      const res = await revokeSignedInDevice(apiClient, deviceId);
      setRevokingId(null);

      if (res.status === 'ok') {
        setDevices((prev) => prev.filter((item) => item.id !== deviceId));
        setActionMessage('Device signed out.');
      } else {
        if (res.statusCode === 404) {
          await loadDevices();
        }
        setActionMessage(res.message ?? 'Could not sign out that device.');
      }
    },
    [apiClient, deviceActionBusy, loadDevices],
  );

  const handleWipeLockedDevice = useCallback(
    async (deviceId: string) => {
      if (!apiClient || deviceActionBusy) {
        return;
      }
      setPendingDeviceAction(null);
      setConfirmingSignOutOthers(false);
      setWipingId(deviceId);
      setActionMessage(null);
      const res = await wipeLockedDriveDevice(apiClient, deviceId);
      setWipingId(null);

      if (res.status === 'ok') {
        setDevices((prev) => prev.filter((item) => item.id !== deviceId));
        setActionMessage('Remote wipe queued.');
      } else {
        if (res.statusCode === 404) {
          await loadDevices();
        }
        setActionMessage(res.message ?? 'Could not queue remote wipe.');
      }
    },
    [apiClient, deviceActionBusy, loadDevices],
  );

  const handleSignOutOtherDevices = useCallback(async () => {
    if (!apiClient || deviceActionBusy) {
      return;
    }
    setConfirmingSignOutOthers(false);
    setPendingDeviceAction(null);
    setSigningOutOthers(true);
    setActionMessage(null);
    const res = await signOutOtherDevices(apiClient);
    setSigningOutOthers(false);

    if (res.status === 'ok') {
      await loadDevices();
      setActionMessage('Signed out of other devices.');
    } else {
      setActionMessage(res.message ?? 'Could not sign out of other devices.');
    }
  }, [apiClient, deviceActionBusy, loadDevices]);

  const handleConfirmSignOut = useCallback(async () => {
    if (!authSession || signingOut) {
      return;
    }
    setSigningOut(true);
    setConfirmingSignOut(false);
    setActionMessage(null);
    try {
      await authSession.signOut();
    } catch (error) {
      setActionMessage(
        error instanceof Error ? error.message : 'Sign-out encountered an error.',
      );
    } finally {
      setSigningOut(false);
    }
  }, [authSession, signingOut]);

  const webSecurityUrl = buildWebSecuritySettingsUrl(instanceUrl);

  const handleOpenWebSecurity = useCallback(async () => {
    if (!webSecurityUrl) {
      return;
    }
    setActionMessage(null);
    try {
      await openWebBrowser(webSecurityUrl);
    } catch {
      setActionMessage('Could not open the system browser.');
    }
  }, [openWebBrowser, webSecurityUrl]);

  const { refreshControl } = usePullToRefresh({
    testID: 'security-refresh-control',
    onRefresh: async () => {
      await loadDevices();
    },
  });

  return (
    <WorkSurface testID="security-screen">
      <ScrollView
        testID="security-scroll"
        alwaysBounceVertical
        refreshControl={refreshControl}
        contentContainerStyle={{
          paddingTop: spacing.sm,
          paddingBottom: spacing.xxxl,
        }}
        showsVerticalScrollIndicator={false}
      >
        <SurfaceSection
          title="Sign-in status"
          description="Your active mobile sign-in on this device."
          grouped
        >
          <SurfaceCard testID="security-status-card" isLast>
            <View style={{ gap: spacing.sm }}>
              <View style={styles.statusHeader}>
                <Shield size={18} color={colors.accentText} strokeWidth={1.9} />
                <View style={styles.statusCopy}>
                  <View style={styles.nameRow}>
                    <Text style={[typography.bodySemibold, { color: colors.textPrimary }]}>
                      {userProfile?.displayName || userProfile?.email || 'Signed in'}
                    </Text>
                    {isAdmin ? (
                      <View
                        style={[
                          styles.badge,
                          {
                            borderRadius: radii.xs,
                            backgroundColor: colors.badgeBg,
                          },
                        ]}
                      >
                        <Text style={[typography.micro, { color: colors.badgeText }]}>Admin</Text>
                      </View>
                    ) : null}
                  </View>
                  {userProfile?.email ? (
                    <Text style={[typography.secondary, { color: colors.textSecondary }]}>
                      {userProfile.email}
                    </Text>
                  ) : null}
                </View>
              </View>

              <View style={[styles.metaRow, { borderTopColor: colors.borderHairline }]}>
                <Text style={[typography.caption, { color: colors.textMuted }]}>Instance</Text>
                <Text
                  testID="security-instance-url"
                  numberOfLines={1}
                  style={[typography.monoSmall, styles.metaValue, { color: colors.textPrimary }]}
                >
                  {instanceUrl ?? 'Not connected'}
                </Text>
              </View>

              {currentFamilyId ? (
                <View style={[styles.metaRow, { borderTopColor: colors.borderHairline }]}>
                  <Text style={[typography.caption, { color: colors.textMuted }]}>Device ID</Text>
                  <Text
                    testID="security-family-id"
                    numberOfLines={1}
                    style={[typography.monoSmall, styles.metaValue, { color: colors.textSecondary }]}
                  >
                    {currentFamilyId}
                  </Text>
                </View>
              ) : null}

              {!confirmingSignOut ? (
                <Pressable
                  testID="security-sign-out-button"
                  onPress={() => setConfirmingSignOut(true)}
                  disabled={!authSession || signingOut}
                  accessibilityRole="button"
                  accessibilityLabel="Sign out of this device"
                  style={({ pressed }) => [
                    styles.dangerButton,
                    {
                      borderColor: colors.statusErr,
                      backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                      opacity: !authSession || signingOut ? 0.55 : 1,
                    },
                  ]}
                >
                  {signingOut ? (
                    <ActivityIndicator size="small" color={colors.statusErr} />
                  ) : (
                    <LogOut size={15} color={colors.statusErr} strokeWidth={2} />
                  )}
                  <Text style={[typography.bodyMedium, { color: colors.statusErr }]}>
                    {signingOut ? 'Signing out…' : 'Sign out of this device'}
                  </Text>
                </Pressable>
              ) : (
                <View
                  testID="security-sign-out-confirm-card"
                  style={[
                    styles.confirmCard,
                    {
                      borderColor: pendingChangesCount > 0 ? colors.statusWarn : colors.statusErr,
                      backgroundColor: colors.bgSubtle,
                      padding: spacing.md,
                      gap: spacing.sm,
                    },
                  ]}
                >
                  <View style={styles.confirmTitleRow}>
                    <AlertTriangle
                      size={16}
                      color={pendingChangesCount > 0 ? colors.statusWarn : colors.statusErr}
                      strokeWidth={2}
                    />
                    <Text style={[typography.bodySemibold, { color: colors.textPrimary }]}>
                      Confirm sign out
                    </Text>
                  </View>
                  {pendingChangesCount > 0 ? (
                    <Text
                      testID="security-sign-out-pending-warning"
                      style={[typography.secondary, { color: colors.statusWarn }]}
                    >
                      {`You have ${pendingChangesCount} ${pendingChangesCount === 1 ? 'change' : 'changes'} waiting to send. Signing out will permanently delete ${pendingChangesCount === 1 ? 'it' : 'them'} along with all local databases and cached files on this device.`}
                    </Text>
                  ) : (
                    <Text style={[typography.secondary, { color: colors.textSecondary }]}>
                      Signing out removes all local databases, cached files, and saved credentials
                      from this device.
                    </Text>
                  )}
                  <View style={styles.confirmActions}>
                    <Pressable
                      testID="security-sign-out-cancel"
                      onPress={() => setConfirmingSignOut(false)}
                      accessibilityRole="button"
                      accessibilityLabel="Cancel sign out"
                      style={({ pressed }) => [
                        styles.confirmActionButton,
                        {
                          borderColor: colors.borderStrong,
                          backgroundColor: pressed ? colors.bgHover : colors.bgCanvas,
                        },
                      ]}
                    >
                      <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                        Cancel
                      </Text>
                    </Pressable>
                    <Pressable
                      testID="security-sign-out-confirm"
                      onPress={() => void handleConfirmSignOut()}
                      disabled={signingOut}
                      accessibilityRole="button"
                      accessibilityLabel="Confirm sign out and wipe device"
                      style={({ pressed }) => [
                        styles.confirmActionButton,
                        {
                          borderColor: colors.statusErr,
                          backgroundColor: pressed ? colors.bgHover : colors.bgCanvas,
                        },
                      ]}
                    >
                      <Text style={[typography.bodyMedium, { color: colors.statusErr }]}>
                        Sign out &amp; wipe
                      </Text>
                    </Pressable>
                  </View>
                </View>
              )}
              <Text style={[typography.caption, { color: colors.textMuted }]}>
                Signs out even while offline and wipes local databases, cached files, and saved
                credentials from this device.
              </Text>
            </View>
          </SurfaceCard>
        </SurfaceSection>

        <SurfaceSection
          title="App Lock"
          description="Require Face ID, Touch ID, biometrics, or your device passcode on this device."
          grouped
        >
          <SurfaceCard testID="security-app-lock-card" isLast={!appLockState.enabled}>
            <View style={{ gap: spacing.sm }}>
              <View style={styles.switchRow}>
                <View style={styles.switchCopy}>
                  <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                    App Lock
                  </Text>
                  <Text style={[typography.secondary, { color: colors.textSecondary }]}>
                    Lock Outpost when you leave the app and hide it in the app switcher.
                  </Text>
                </View>
                <Switch
                  testID="security-app-lock-switch"
                  value={appLockState.enabled}
                  disabled={!appLock || appLockBusy || appLockState.authenticating}
                  onValueChange={(next) => void handleToggleAppLock(next)}
                  accessibilityLabel="App Lock"
                  accessibilityState={{
                    disabled: !appLock || appLockBusy || appLockState.authenticating,
                    busy: appLockBusy || appLockState.authenticating,
                  }}
                  trackColor={{ false: switchTrackFalse, true: switchTrackTrue }}
                  ios_backgroundColor={switchTrackFalse}
                  thumbColor={switchThumbColor}
                />
              </View>

              <Text
                testID="security-app-lock-disclosure"
                style={[typography.caption, { color: colors.textSecondary }]}
              >
                {APP_LOCK_FILES_DISCLOSURE}
              </Text>

              {appLockNotice ? (
                <InlineNoticeBanner
                  testID="security-app-lock-notice"
                  tone="warning"
                  compact
                  message={appLockNotice}
                  onDismiss={() => setAppLockNotice(null)}
                />
              ) : null}
            </View>
          </SurfaceCard>

          {appLockState.enabled ? (
            <SurfaceCard testID="security-app-lock-timeout-card" isLast>
              <Pressable
                testID="security-app-lock-timeout-row"
                onPress={() => setTimeoutSheetVisible(true)}
                disabled={appLockBusy}
                accessibilityRole="button"
                accessibilityLabel={`Lock timeout: ${formatAppLockTimeout(appLockState.timeoutSeconds)}`}
                style={({ pressed }) => [
                  styles.pickerRow,
                  { opacity: pressed ? 0.72 : 1 },
                ]}
              >
                <View style={styles.switchCopy}>
                  <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                    Lock timeout
                  </Text>
                  <Text style={[typography.caption, { color: colors.textSecondary }]}>
                    Require unlock after leaving Outpost
                  </Text>
                </View>
                <View style={styles.pickerValueCluster}>
                  <Text
                    testID="security-app-lock-timeout-value"
                    style={[typography.secondary, { color: colors.textSecondary }]}
                  >
                    {formatAppLockTimeout(appLockState.timeoutSeconds)}
                  </Text>
                  <ChevronRight size={16} color={colors.textMuted} strokeWidth={2} />
                </View>
              </Pressable>
            </SurfaceCard>
          ) : null}
        </SurfaceSection>

        <SurfaceSection
          title="Signed-in devices"
          description="Browsers, mobile apps, and Outpost Drive computers signed in to your Outpost account."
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
            <Text style={[typography.caption, { color: colors.textSecondary }]}>
              {lockedDeviceCount > 0
                ? `${activeDeviceCount} active · ${lockedDeviceCount} locked`
                : activeDeviceCount === 1
                  ? '1 active device'
                  : `${activeDeviceCount} active devices`}
            </Text>
            <Pressable
              testID="security-refresh-devices"
              onPress={() => void loadDevices()}
              disabled={loadingDevices || !apiClient}
              accessibilityRole="button"
              accessibilityLabel="Refresh signed-in devices"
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
          </View>

          {actionMessage ? (
            <View
              testID="security-action-message"
              style={[
                styles.noticeBar,
                {
                  paddingHorizontal: surfaceMetrics.contentPaddingHorizontal,
                  paddingVertical: spacing.sm,
                  backgroundColor: colors.bgSubtle,
                  borderBottomColor: colors.borderHairline,
                },
              ]}
            >
              <Text style={[typography.caption, { color: colors.textSecondary }]}>
                {actionMessage}
              </Text>
            </View>
          ) : null}

          {loadingDevices && sortedDevices.length === 0 ? (
            <SurfaceCard testID="security-devices-loading" isLast>
              <View style={styles.loadingRow}>
                <ActivityIndicator size="small" color={colors.accentText} />
                <Text style={[typography.secondary, { color: colors.textSecondary }]}>
                  Loading signed-in devices…
                </Text>
              </View>
            </SurfaceCard>
          ) : devicesError ? (
            <SurfaceCard testID="security-devices-error" isLast>
              <Text style={[typography.secondary, { color: colors.statusErr }]}>
                {devicesError}
              </Text>
            </SurfaceCard>
          ) : sortedDevices.length === 0 ? (
            <SurfaceCard testID="security-devices-empty" isLast>
              <Text style={[typography.secondary, { color: colors.textSecondary }]}>
                {apiClient
                  ? 'No signed-in devices found.'
                  : 'Sign in to an Outpost Instance to view signed-in devices.'}
              </Text>
            </SurfaceCard>
          ) : (
            <>
              {sortedDevices.map((device, index) => {
                const current = isCurrentDevice(device, currentFamilyId);
                const locked = isLockedDevice(device);
                const isLast =
                  index === sortedDevices.length - 1 && !hasMore && !hasOtherActiveDevices;
                const isTabletMobile =
                  device.kind === 'mobile' &&
                  (isTabletDeviceName(device.name) || (current && layout.isTablet));
                const Icon =
                  device.kind === 'drive'
                    ? HardDrive
                    : device.kind === 'mobile'
                      ? isTabletMobile
                        ? Tablet
                        : Smartphone
                      : Globe;
                const iconTestId =
                  device.kind === 'drive'
                    ? `security-device-icon-drive-${device.id}`
                    : device.kind === 'mobile'
                      ? isTabletMobile
                        ? `security-device-icon-tablet-${device.id}`
                        : `security-device-icon-phone-${device.id}`
                      : `security-device-icon-browser-${device.id}`;
                const deviceLabel = formatDeviceName(device);
                const platform = formatDevicePlatform(device.platform);
                const appVersion = formatDeviceAppVersion(device.app_version);
                const location = formatDeviceLocation(device.client_ip);
                const subtitleParts = [
                  formatDeviceKind(device.kind),
                  platform || null,
                  appVersion || null,
                  location || null,
                ].filter(Boolean);
                const confirmingThisDevice =
                  pendingDeviceAction?.deviceId === device.id
                    ? locked
                      ? pendingDeviceAction.kind === 'wipe_locked'
                        ? 'wipe_locked'
                        : null
                      : device.kind === 'drive' && pendingDeviceAction.kind === 'revoke_drive'
                        ? 'revoke_drive'
                        : null
                    : null;

                return (
                  <SurfaceCard
                    key={device.id}
                    testID={`security-device-${device.id}`}
                    isLast={isLast}
                  >
                    <View style={{ gap: spacing.sm }}>
                      <View style={styles.deviceRow}>
                        <View testID={iconTestId} style={styles.deviceIcon}>
                          <Icon
                            size={17}
                            color={
                              locked
                                ? colors.statusWarn
                                : current
                                  ? colors.accentText
                                  : colors.textSecondary
                            }
                            strokeWidth={1.85}
                          />
                        </View>
                        <View style={styles.deviceCopy}>
                          <View style={styles.nameRow}>
                            <Text
                              numberOfLines={1}
                              style={[typography.bodyMedium, { color: colors.textPrimary }]}
                            >
                              {deviceLabel}
                            </Text>
                            {current ? (
                              <View
                                testID={`security-device-current-badge-${device.id}`}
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
                            {locked ? (
                              <View
                                testID={`security-device-locked-badge-${device.id}`}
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
                                  Locked — pending re-sign-in
                                </Text>
                              </View>
                            ) : null}
                          </View>
                          <Text style={[typography.caption, { color: colors.textSecondary }]}>
                            {subtitleParts.join(' · ')}
                          </Text>
                          <Text style={[typography.micro, { color: colors.textMuted }]}>
                            {`Last active: ${formatTimestamp(device.last_seen_at)}`}
                          </Text>
                        </View>

                        {locked ? (
                          <Pressable
                            testID={`security-device-wipe-${device.id}`}
                            onPress={() => {
                              setConfirmingSignOutOthers(false);
                              setPendingDeviceAction({
                                deviceId: device.id,
                                kind: 'wipe_locked',
                              });
                            }}
                            disabled={deviceActionBusy}
                            accessibilityRole="button"
                            accessibilityLabel={`Remote wipe ${deviceLabel}`}
                            style={({ pressed }) => [
                              styles.inlineButton,
                              {
                                borderColor: colors.statusErr,
                                backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                                opacity: deviceActionBusy ? 0.55 : 1,
                              },
                            ]}
                          >
                            <Text style={[typography.caption, { color: colors.statusErr }]}>
                              {wipingId === device.id ? 'Wiping…' : 'Remote wipe'}
                            </Text>
                          </Pressable>
                        ) : !current ? (
                          <Pressable
                            testID={`security-device-revoke-${device.id}`}
                            onPress={() => {
                              if (device.kind === 'drive') {
                                setConfirmingSignOutOthers(false);
                                setPendingDeviceAction({
                                  deviceId: device.id,
                                  kind: 'revoke_drive',
                                });
                              } else {
                                void handleRevokeDevice(device.id);
                              }
                            }}
                            disabled={deviceActionBusy}
                            accessibilityRole="button"
                            accessibilityLabel={`Sign out ${deviceLabel}`}
                            style={({ pressed }) => [
                              styles.inlineButton,
                              {
                                borderColor: colors.borderHairline,
                                backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                                opacity: deviceActionBusy ? 0.55 : 1,
                              },
                            ]}
                          >
                            <Text style={[typography.caption, { color: colors.statusErr }]}>
                              {revokingId === device.id ? 'Signing out…' : 'Sign out'}
                            </Text>
                          </Pressable>
                        ) : null}
                      </View>

                      {confirmingThisDevice ? (
                        <View
                          testID={`security-device-action-confirm-${device.id}`}
                          style={[
                            styles.confirmCard,
                            {
                              borderColor: colors.statusErr,
                              backgroundColor: colors.bgSubtle,
                              padding: spacing.md,
                              gap: spacing.sm,
                            },
                          ]}
                        >
                          <View style={styles.confirmTitleRow}>
                            <AlertTriangle size={16} color={colors.statusErr} strokeWidth={2} />
                            <Text
                              style={[
                                typography.bodySemibold,
                                styles.confirmTitleText,
                                { color: colors.textPrimary },
                              ]}
                            >
                              {confirmingThisDevice === 'wipe_locked'
                                ? `Remote wipe ${deviceLabel}?`
                                : `Sign out ${deviceLabel}?`}
                            </Text>
                          </View>
                          <Text style={[typography.secondary, { color: colors.textSecondary }]}>
                            {confirmingThisDevice === 'wipe_locked'
                              ? 'The next time this computer connects within 90 days, Outpost Drive will permanently erase its local data, including any unsent Pending Changes and unresolved conflicts. This cannot be undone.'
                              : 'The next time this computer connects (immediately if online), Outpost Drive will unmount and permanently erase its saved credentials, cached files, Available Offline copies, unsent Pending Changes, and unresolved conflicts. This cannot be undone.'}
                          </Text>
                          <View style={styles.confirmActions}>
                            <Pressable
                              testID={`security-device-action-confirm-cancel-${device.id}`}
                              onPress={() => setPendingDeviceAction(null)}
                              accessibilityRole="button"
                              accessibilityLabel="Cancel"
                              style={({ pressed }) => [
                                styles.confirmActionButton,
                                {
                                  borderColor: colors.borderStrong,
                                  backgroundColor: pressed ? colors.bgHover : colors.bgCanvas,
                                },
                              ]}
                            >
                              <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                                Cancel
                              </Text>
                            </Pressable>
                            <Pressable
                              testID={`security-device-action-confirm-submit-${device.id}`}
                              onPress={() => {
                                if (confirmingThisDevice === 'wipe_locked') {
                                  void handleWipeLockedDevice(device.id);
                                } else {
                                  void handleRevokeDevice(device.id);
                                }
                              }}
                              disabled={deviceActionBusy}
                              accessibilityRole="button"
                              accessibilityLabel={
                                confirmingThisDevice === 'wipe_locked'
                                  ? `Confirm remote wipe ${deviceLabel}`
                                  : `Confirm sign out ${deviceLabel}`
                              }
                              style={({ pressed }) => [
                                styles.confirmActionButton,
                                {
                                  borderColor: colors.statusErr,
                                  backgroundColor: pressed ? colors.bgHover : colors.bgCanvas,
                                },
                              ]}
                            >
                              <Text style={[typography.bodyMedium, { color: colors.statusErr }]}>
                                {confirmingThisDevice === 'wipe_locked'
                                  ? 'Remote wipe'
                                  : 'Sign out & wipe'}
                              </Text>
                            </Pressable>
                          </View>
                        </View>
                      ) : null}
                    </View>
                  </SurfaceCard>
                );
              })}

              {hasMore && nextCursor ? (
                <SurfaceCard isLast={!hasOtherActiveDevices}>
                  <Pressable
                    testID="security-load-more-devices"
                    onPress={() => void loadDevices({ append: true, cursor: nextCursor })}
                    disabled={loadingMore}
                    accessibilityRole="button"
                    accessibilityLabel="Load more devices"
                    style={({ pressed }) => [
                      styles.secondaryButton,
                      {
                        borderColor: colors.borderHairline,
                        backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                      },
                    ]}
                  >
                    <Text style={[typography.bodyMedium, { color: colors.accentText }]}>
                      {loadingMore ? 'Loading…' : 'Load more devices'}
                    </Text>
                  </Pressable>
                </SurfaceCard>
              ) : null}

              {hasOtherActiveDevices ? (
                <SurfaceCard isLast>
                  {!canBulkSignOutOtherDevices ? (
                    <InlineNoticeBanner
                      testID="security-sign-out-others-unsupported-note"
                      tone="info"
                      compact
                      title={formatCapabilityGateMessage(MOBILE_CAPABILITIES.DRIVE_OAUTH)}
                      message="Signing out of all other devices at once requires a newer Outpost server. You can still sign out individual devices above."
                    />
                  ) : !confirmingSignOutOthers ? (
                    <Pressable
                      testID="security-sign-out-others-button"
                      onPress={() => {
                        setPendingDeviceAction(null);
                        setConfirmingSignOutOthers(true);
                      }}
                      disabled={deviceActionBusy}
                      accessibilityRole="button"
                      accessibilityLabel="Sign out of other devices"
                      style={({ pressed }) => [
                        styles.secondaryButton,
                        {
                          borderColor: colors.borderStrong,
                          backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                          opacity: deviceActionBusy ? 0.55 : 1,
                        },
                      ]}
                    >
                      <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                        {signingOutOthers ? 'Signing out…' : 'Sign out of other devices'}
                      </Text>
                    </Pressable>
                  ) : (
                    <View
                      testID="security-sign-out-others-confirm-card"
                      style={[
                        styles.confirmCard,
                        {
                          borderColor: colors.statusWarn,
                          backgroundColor: colors.bgSubtle,
                          padding: spacing.md,
                          gap: spacing.sm,
                        },
                      ]}
                    >
                      <View style={styles.confirmTitleRow}>
                        <AlertTriangle size={16} color={colors.statusWarn} strokeWidth={2} />
                        <Text
                          style={[
                            typography.bodySemibold,
                            styles.confirmTitleText,
                            { color: colors.textPrimary },
                          ]}
                        >
                          Sign out of other devices?
                        </Text>
                      </View>
                      <Text style={[typography.secondary, { color: colors.textSecondary }]}>
                        Other browsers and mobile devices will sign out and need to sign in again.
                        Outpost Drive computers will lock while preserving Pending Changes until you
                        sign in again or remotely wipe them.
                      </Text>
                      <View style={styles.confirmActions}>
                        <Pressable
                          testID="security-sign-out-others-cancel"
                          onPress={() => setConfirmingSignOutOthers(false)}
                          accessibilityRole="button"
                          accessibilityLabel="Cancel sign out of other devices"
                          style={({ pressed }) => [
                            styles.confirmActionButton,
                            {
                              borderColor: colors.borderStrong,
                              backgroundColor: pressed ? colors.bgHover : colors.bgCanvas,
                            },
                          ]}
                        >
                          <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                            Cancel
                          </Text>
                        </Pressable>
                        <Pressable
                          testID="security-sign-out-others-confirm"
                          onPress={() => void handleSignOutOtherDevices()}
                          disabled={deviceActionBusy}
                          accessibilityRole="button"
                          accessibilityLabel="Confirm sign out of other devices"
                          style={({ pressed }) => [
                            styles.confirmActionButton,
                            {
                              borderColor: colors.statusErr,
                              backgroundColor: pressed ? colors.bgHover : colors.bgCanvas,
                            },
                          ]}
                        >
                          <Text style={[typography.bodyMedium, { color: colors.statusErr }]}>
                            Sign out others
                          </Text>
                        </Pressable>
                      </View>
                    </View>
                  )}
                </SurfaceCard>
              ) : null}
            </>
          )}
        </SurfaceSection>

        <SurfaceSection
          title="Privacy"
          description="Synced across your devices."
          grouped
        >
          <SurfaceCard testID="security-external-lookups-card" isLast>
            <View style={{ gap: spacing.xs }}>
              <View style={styles.switchRow}>
                <View style={styles.switchCopy}>
                  <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                    Allow optional external lookups
                  </Text>
                  <Text style={[typography.secondary, { color: colors.textSecondary }]}>
                    Allow optional external lookups and handoffs, such as opening Calendar event
                    locations in Maps.
                  </Text>
                </View>
{externalLookupsNeedsUpdate ? null : (
                  <Switch
                    testID="security-external-lookups-switch"
                    value={externalLookups.checked}
                    disabled={!externalLookups.canChange}
                    onValueChange={(next) => void externalLookups.setEnabled(next)}
                    accessibilityLabel="Allow optional external lookups"
                    accessibilityState={{
                      disabled: !externalLookups.canChange,
                      busy: externalLookups.saving,
                    }}
                    trackColor={{ false: switchTrackFalse, true: switchTrackTrue }}
                    ios_backgroundColor={switchTrackFalse}
                    thumbColor={switchThumbColor}
                  />
                )}
              </View>
              {externalLookups.state.reason === 'admin_disabled' ? (
                <Text
                  testID="security-external-lookups-admin-note"
                  style={[typography.caption, { color: colors.textSecondary }]}
                >
                  Turned off by your Admin for this Instance.
                </Text>
              ) : externalLookupsNeedsUpdate ? (
                <Text
                  testID="security-external-lookups-unsupported-note"
                  style={[typography.caption, { color: colors.textSecondary }]}
                >
                  {formatCapabilityGateMessage(MOBILE_CAPABILITIES.EXTERNAL_LOOKUPS_PREFERENCE)}
                </Text>
              ) : null}
              {externalLookups.error ? (
                <Text
                  testID="security-external-lookups-error"
                  style={[typography.caption, { color: colors.statusErr }]}
                >
                  {externalLookups.error}
                </Text>
              ) : null}
            </View>
          </SurfaceCard>
        </SurfaceSection>

        <SurfaceSection
          title="Password, 2FA & connected accounts"
          description="Changes that require Step-up Re-authentication open in your Instance's web Security settings."
          grouped
        >
          <SurfaceCard isLast>
            <View style={{ gap: spacing.sm }}>
              <Text style={[typography.secondary, { color: colors.textSecondary }]}>
                Manage your password, two-factor authentication, OIDC sign-in, DAV App Passwords,
                Mobile Pairing QR codes, and MCP connections in the system browser.
              </Text>
              <Pressable
                testID="security-open-web-settings"
                onPress={() => void handleOpenWebSecurity()}
                disabled={!webSecurityUrl}
                accessibilityRole="button"
                accessibilityLabel="Open web Security settings"
                style={({ pressed }) => [
                  styles.secondaryButton,
                  {
                    borderColor: colors.borderStrong,
                    backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                    opacity: webSecurityUrl ? 1 : 0.5,
                  },
                ]}
              >
                <ExternalLink size={15} color={colors.accentText} strokeWidth={2} />
                <Text style={[typography.bodyMedium, { color: colors.accentText }]}>
                  Manage security on the web
                </Text>
              </Pressable>
            </View>
          </SurfaceCard>
        </SurfaceSection>
      </ScrollView>

      <SwipeDismissSheet
        visible={timeoutSheetVisible}
        onDismiss={() => setTimeoutSheetVisible(false)}
        testID="security-app-lock-timeout-sheet"
      >
        <View style={{ paddingHorizontal: spacing.lg, paddingBottom: spacing.lg, gap: spacing.sm }}>
          <Text style={[typography.heading, { color: colors.textPrimary }]}>Lock timeout</Text>
          <Text style={[typography.secondary, { color: colors.textSecondary }]}>
            Choose how soon Outpost locks after you switch to another app.
          </Text>
          <View style={{ marginTop: spacing.xs }}>
            {APP_LOCK_TIMEOUT_OPTIONS.map((option, idx) => {
              const selected = option.seconds === appLockState.timeoutSeconds;
              const isLastOption = idx === APP_LOCK_TIMEOUT_OPTIONS.length - 1;
              return (
                <Pressable
                  key={option.seconds}
                  testID={`security-app-lock-timeout-option-${option.seconds}`}
                  onPress={() => void handleSelectTimeout(option.seconds)}
                  accessibilityRole="radio"
                  accessibilityLabel={option.label}
                  accessibilityState={{ checked: selected }}
                  style={({ pressed }) => [
                    styles.timeoutOptionRow,
                    {
                      borderBottomWidth: isLastOption ? 0 : StyleSheet.hairlineWidth,
                      borderBottomColor: colors.borderHairline,
                      backgroundColor: pressed ? colors.bgHover : 'transparent',
                    },
                  ]}
                >
                  <Text
                    style={[
                      selected ? typography.bodySemibold : typography.body,
                      { color: selected ? colors.accentText : colors.textPrimary },
                    ]}
                  >
                    {option.label}
                  </Text>
                  {selected ? (
                    <Check size={16} color={colors.accentText} strokeWidth={2.2} />
                  ) : null}
                </Pressable>
              );
            })}
          </View>
        </View>
      </SwipeDismissSheet>
    </WorkSurface>
  );
}

const styles = StyleSheet.create({
  switchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  switchCopy: {
    flex: 1,
    gap: 2,
  },
  statusHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  statusCopy: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  nameRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 8,
  },
  badge: {
    paddingHorizontal: 6,
    paddingVertical: 1,
  },
  metaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    paddingTop: 8,
    borderTopWidth: 1,
  },
  metaValue: {
    flex: 1,
    textAlign: 'right',
  },
  sectionToolbar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderBottomWidth: 1,
  },
  noticeBar: {
    borderBottomWidth: 1,
  },
  loadingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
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
  inlineButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    minHeight: 32,
    paddingHorizontal: 10,
    borderWidth: 1,
    flexShrink: 0,
  },
  dangerButton: {
    marginTop: 4,
    minHeight: 42,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingHorizontal: 14,
  },
  secondaryButton: {
    minHeight: 42,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingHorizontal: 14,
  },
  confirmCard: {
    marginTop: 4,
    borderWidth: 1,
  },
  confirmTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  confirmTitleText: {
    flex: 1,
    flexShrink: 1,
  },
  confirmActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  confirmActionButton: {
    flex: 1,
    minHeight: 40,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 10,
  },
  pickerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    minHeight: 36,
  },
  pickerValueCluster: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    flexShrink: 0,
  },
  timeoutOptionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    minHeight: 48,
    paddingHorizontal: 4,
  },
});
