import { QueryClientContext, type QueryClient } from '@tanstack/react-query';
import * as Haptics from 'expo-haptics';
import {
  Activity,
  LogOut,
  Monitor,
  Moon,
  Settings,
  Sun,
  type LucideIcon,
} from 'lucide-react-native';
import React, {
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { Modal, Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useDeferAppIconSync } from '../../modules/outpost-app-icon/src';
import { useOptionalCoreRuntime, useOptionalMobileRuntime } from '../core';
import type { ResponsiveLayout } from '../layout';
import { isDevDiagnosticsEnabled } from '../screens/dev-diagnostics/dev-diagnostics';
import { patchAppearancePreferences } from '../screens/settings/appearance-sync';
import { syntheticUser } from '../synthetic';
import {
  chromeMetrics as designChromeMetrics,
  MODE_PREFERENCE_OPTIONS,
  useTheme,
  type ModePreference,
} from '../theme';
import { requestSettingsSection } from './settings-section-bus';
import { UserAvatar } from './UserAvatar';

const MODE_ICONS: Readonly<Record<ModePreference, LucideIcon>> = {
  light: Sun,
  dark: Moon,
  system: Monitor,
};

export interface ShellUserMenuProps {
  readonly layout: ResponsiveLayout;
  readonly settingsActive: boolean;
  readonly onSelectSettings: () => void;
  /** Optional override for tests (defaults to `isDevDiagnosticsEnabled()`). */
  readonly devDiagnosticsEnabled?: boolean;
}

/**
 * Top-right User profile avatar button and dropdown menu in `ShellHeader`:
 * - Account summary (profile photo, display name, email, Instance URL)
 * - Light / Dark / System quick appearance toggle (syncs to server & local cache)
 * - Settings
 * - Dev Diagnostics (dev builds only)
 * - Sign out (with inline confirmation when signed in; Admin stays web-only)
 */
export function ShellUserMenu({
  layout,
  settingsActive,
  onSelectSettings,
  devDiagnosticsEnabled,
}: ShellUserMenuProps) {
  const insets = useSafeAreaInsets();
  const coreRuntime = useOptionalCoreRuntime();
  const mobileRuntime = useOptionalMobileRuntime();
  const queryClient: QueryClient | undefined = useContext(QueryClientContext);
  const { theme, mode, paletteId, surface, syncWithAccount, setMode } = useTheme();
  const { colors, chromeMetrics, radii, spacing, surfaceMetrics, typography } = theme;

  const [open, setOpen] = useState(false);
  const [modalDismissing, setModalDismissing] = useState(false);
  const [confirmSignOut, setConfirmSignOut] = useState(false);
  const [signingOut, setSigningOut] = useState(false);

  const mountedRef = useRef(true);
  const syncWithAccountRef = useRef(syncWithAccount);
  const pendingModeRef = useRef<ModePreference | null>(null);
  const modePatchInFlightRef = useRef(false);
  const dismissTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (dismissTimerRef.current !== null) {
        clearTimeout(dismissTimerRef.current);
        dismissTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    syncWithAccountRef.current = syncWithAccount;
  }, [syncWithAccount]);

  // Apply iOS Home Screen icon change once after the popover finishes dismissing
  // so UIKit never rejects setAlternateIconName during the modal fade transition.
  useDeferAppIconSync(open || modalDismissing);

  const authSession = coreRuntime?.authSession;
  const authState = authSession?.state;
  const userProfile = mobileRuntime?.userProfile ?? null;
  const isLiveSignedIn =
    Boolean(mobileRuntime) ||
    authState?.status === 'signed_in' ||
    authState?.status === 'app_too_old';
  const canSignOut =
    Boolean(authSession) &&
    (authState?.status === 'signed_in' || authState?.status === 'app_too_old');

  const displayName =
    userProfile?.displayName || (isLiveSignedIn ? 'Signed in' : syntheticUser.display_name);
  const email = userProfile?.email ?? (isLiveSignedIn ? '' : syntheticUser.email);
  const instanceUrl =
    authState?.status === 'signed_in' || authState?.status === 'app_too_old'
      ? authState.instanceUrl
      : isLiveSignedIn
        ? ''
        : syntheticUser.instance_label;

  const showDevDiagnostics = devDiagnosticsEnabled ?? isDevDiagnosticsEnabled();

  const queueEngine = mobileRuntime?.queueEngine ?? null;
  const subscribeQueue = useCallback(
    (listener: () => void) => (queueEngine ? queueEngine.subscribe(listener) : () => undefined),
    [queueEngine],
  );
  const getQueueTotal = useCallback(
    () => (queueEngine ? queueEngine.getSnapshot().counts.total : 0),
    [queueEngine],
  );
  const pendingChangesCount = useSyncExternalStore(
    subscribeQueue,
    getQueueTotal,
    getQueueTotal,
  );

  const isCompactHeader = layout.isPhone || layout.isCompactLandscape;
  const headerHeight = isCompactHeader
    ? chromeMetrics.compactHeaderHeight
    : chromeMetrics.headerHeight;
  const menuTop = insets.top + headerHeight + 4;
  const menuRight = Math.max(insets.right, surfaceMetrics.contentPaddingHorizontal);

  const handleClose = useCallback(() => {
    setOpen(false);
    setConfirmSignOut(false);
    setModalDismissing(true);
    if (dismissTimerRef.current !== null) {
      clearTimeout(dismissTimerRef.current);
    }
    dismissTimerRef.current = setTimeout(() => {
      dismissTimerRef.current = null;
      if (mountedRef.current) {
        setModalDismissing(false);
      }
    }, 350);
  }, []);

  const handleOpenSettings = useCallback(() => {
    requestSettingsSection('appearance');
    handleClose();
    onSelectSettings();
  }, [handleClose, onSelectSettings]);

  const handleOpenDevDiagnostics = useCallback(() => {
    requestSettingsSection('dev-diagnostics');
    handleClose();
    onSelectSettings();
  }, [handleClose, onSelectSettings]);

  const flushModePatch = useCallback(async () => {
    const apiClient = coreRuntime?.apiClient ?? null;
    const appearanceCache = mobileRuntime?.appearanceCache ?? null;
    if (!apiClient || modePatchInFlightRef.current || !syncWithAccountRef.current) {
      return;
    }
    modePatchInFlightRef.current = true;
    try {
      while (syncWithAccountRef.current && pendingModeRef.current !== null) {
        const targetMode = pendingModeRef.current;
        pendingModeRef.current = null;
        const cachedBefore = appearanceCache
          ? await appearanceCache.read().catch(() => null)
          : null;
        if (!syncWithAccountRef.current || cachedBefore?.syncWithAccount === false) {
          break;
        }
        const result = await patchAppearancePreferences(apiClient, {
          patch: { mode: targetMode },
          ifMatch: cachedBefore?.etag ?? null,
          queryClient,
          retryOnConflict: true,
        });
        if (!syncWithAccountRef.current) {
          break;
        }
        if (result.status === 'ok' && appearanceCache) {
          const cachedAfter = await appearanceCache.read().catch(() => null);
          if (cachedAfter?.syncWithAccount === false || !syncWithAccountRef.current) {
            break;
          }
          if (pendingModeRef.current === null) {
            await appearanceCache
              .write({
                paletteId: result.appearance.paletteId,
                mode: result.appearance.mode,
                desktopSurface: result.appearance.desktopSurface,
                etag: result.etag,
                pendingSync: false,
              })
              .catch(() => undefined);
          }
        }
      }
    } finally {
      modePatchInFlightRef.current = false;
    }
  }, [coreRuntime?.apiClient, mobileRuntime?.appearanceCache, queryClient]);

  const handleSelectMode = useCallback(
    (nextMode: ModePreference) => {
      if (nextMode === mode) {
        return;
      }
      setMode(nextMode);
      void Haptics.selectionAsync().catch(() => undefined);

      const appearanceCache = mobileRuntime?.appearanceCache ?? null;
      if (!syncWithAccount) {
        pendingModeRef.current = null;
        if (appearanceCache) {
          void appearanceCache
            .read()
            .catch(() => null)
            .then((existing) =>
              appearanceCache.write({
                paletteId,
                mode: nextMode,
                desktopSurface: surface,
                etag: existing?.etag ?? null,
                syncWithAccount: false,
              }),
            )
            .catch(() => undefined);
        }
        return;
      }

      if (appearanceCache) {
        void appearanceCache
          .read()
          .catch(() => null)
          .then((existing) =>
            appearanceCache.write({
              paletteId,
              mode: nextMode,
              desktopSurface: surface,
              etag: existing?.etag ?? null,
              pendingSync: true,
            }),
          )
          .catch(() => undefined);
      }

      pendingModeRef.current = nextMode;
      void flushModePatch();
    },
    [
      flushModePatch,
      mobileRuntime?.appearanceCache,
      mode,
      paletteId,
      setMode,
      surface,
      syncWithAccount,
    ],
  );

  const handleConfirmSignOut = useCallback(async () => {
    if (!authSession || signingOut) {
      return;
    }
    setSigningOut(true);
    try {
      handleClose();
      await authSession.signOut();
    } finally {
      setSigningOut(false);
    }
  }, [authSession, handleClose, signingOut]);

  return (
    <>
      <Pressable
        testID="shell-user-menu-button"
        onPress={() => {
          setConfirmSignOut(false);
          setOpen(true);
          void mobileRuntime?.refreshUserProfile().catch(() => undefined);
        }}
        accessibilityRole="button"
        accessibilityLabel={`User menu for ${displayName}`}
        accessibilityState={{ expanded: open, selected: settingsActive }}
        style={({ pressed }) => [
          styles.triggerButton,
          {
            borderRadius: radii.pill,
            opacity: pressed ? 0.8 : 1,
          },
        ]}
      >
        <UserAvatar
          testID="shell-user-avatar"
          displayName={displayName}
          photoEtag={userProfile?.photoEtag}
          size={30}
          active={settingsActive}
        />
      </Pressable>

      <Modal
        visible={open}
        transparent
        animationType="fade"
        onRequestClose={handleClose}
      >
        <View style={styles.modalRoot}>
          <Pressable
            testID="shell-user-menu-backdrop"
            style={styles.backdrop}
            onPress={handleClose}
            accessibilityLabel="Close user menu"
          />
          <View
            testID="shell-user-menu-popover"
            style={[
              styles.menuCard,
              {
                top: menuTop,
                right: menuRight,
                backgroundColor: colors.bgElevated,
                borderColor: colors.borderStrong,
                borderRadius: radii.xs,
              },
            ]}
          >
            {/* Account summary */}
            <View
              testID="user-menu-account-header"
              style={[
                styles.accountHeader,
                {
                  borderBottomColor: colors.borderHairline,
                  paddingHorizontal: spacing.md,
                  paddingVertical: spacing.sm + 2,
                },
              ]}
            >
              <UserAvatar
                displayName={displayName}
                photoEtag={userProfile?.photoEtag}
                size={36}
              />
              <View style={styles.accountCopy}>
                <Text
                  testID="user-menu-display-name"
                  numberOfLines={1}
                  style={[typography.bodySemibold, { color: colors.textPrimary }]}
                >
                  {displayName}
                </Text>
                {email ? (
                  <Text
                    numberOfLines={1}
                    style={[typography.micro, { color: colors.textSecondary }]}
                  >
                    {email}
                  </Text>
                ) : null}
                {instanceUrl ? (
                  <Text
                    numberOfLines={1}
                    style={[typography.monoSmall, { color: colors.textMuted }]}
                  >
                    {instanceUrl}
                  </Text>
                ) : null}
              </View>
            </View>

            {/* Quick Light / Dark / System switcher */}
            <View
              style={[
                styles.modeSection,
                {
                  borderBottomColor: colors.borderHairline,
                  paddingHorizontal: spacing.sm + 4,
                  paddingVertical: spacing.sm,
                },
              ]}
            >
              <View
                style={[
                  styles.modeTrack,
                  {
                    backgroundColor: colors.bgChrome,
                    borderColor: colors.borderHairline,
                    borderRadius: radii.xs,
                  },
                ]}
              >
                {MODE_PREFERENCE_OPTIONS.map((option) => {
                  const Icon = MODE_ICONS[option.id];
                  const selected = mode === option.id;
                  return (
                    <Pressable
                      key={option.id}
                      testID={`user-menu-mode-${option.id}`}
                      onPress={() => handleSelectMode(option.id)}
                      accessibilityRole="radio"
                      accessibilityLabel={`${option.label} appearance`}
                      accessibilityState={{ selected }}
                      style={[
                        styles.modeOption,
                        {
                          borderRadius: radii.xs,
                          backgroundColor: selected ? colors.bgElevated : 'transparent',
                        },
                      ]}
                    >
                      <Icon
                        size={14}
                        color={selected ? colors.accentText : colors.textSecondary}
                        strokeWidth={selected ? 2.1 : 1.75}
                      />
                      <Text
                        style={[
                          typography.caption,
                          {
                            color: selected ? colors.accentText : colors.textSecondary,
                            fontWeight: selected ? '600' : '500',
                          },
                        ]}
                      >
                        {option.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>

            {/* Settings */}
            <Pressable
              testID="user-menu-settings"
              onPress={handleOpenSettings}
              accessibilityRole="menuitem"
              accessibilityLabel="Settings"
              style={({ pressed }) => [
                styles.menuRow,
                {
                  paddingHorizontal: spacing.md,
                  backgroundColor: pressed ? colors.bgHover : 'transparent',
                  borderBottomColor: colors.borderHairline,
                  borderBottomWidth: showDevDiagnostics || canSignOut ? 1 : 0,
                },
              ]}
            >
              <Settings size={17} color={colors.textSecondary} strokeWidth={1.85} />
              <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                Settings
              </Text>
            </Pressable>

            {/* Dev Diagnostics (dev builds only) */}
            {showDevDiagnostics ? (
              <Pressable
                testID="user-menu-dev-diagnostics"
                onPress={handleOpenDevDiagnostics}
                accessibilityRole="menuitem"
                accessibilityLabel="Dev Diagnostics"
                style={({ pressed }) => [
                  styles.menuRow,
                  {
                    paddingHorizontal: spacing.md,
                    backgroundColor: pressed ? colors.bgHover : 'transparent',
                    borderBottomColor: colors.borderHairline,
                    borderBottomWidth: canSignOut ? 1 : 0,
                  },
                ]}
              >
                <Activity size={17} color={colors.textSecondary} strokeWidth={1.85} />
                <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                  Dev Diagnostics
                </Text>
              </Pressable>
            ) : null}

            {/* Sign out */}
            {canSignOut ? (
              confirmSignOut ? (
                <View
                  testID="user-menu-signout-confirm"
                  style={[
                    styles.confirmBox,
                    {
                      paddingHorizontal: spacing.md,
                      paddingVertical: spacing.sm + 2,
                      backgroundColor: colors.bgChrome,
                    },
                  ]}
                >
                  <Text style={[typography.secondary, { color: colors.textPrimary }]}>
                    {pendingChangesCount > 0
                      ? `Sign out and erase local data? ${pendingChangesCount} ${pendingChangesCount === 1 ? 'change is' : 'changes are'} waiting to send.`
                      : 'Sign out of this device and erase local Outpost data?'}
                  </Text>
                  <View style={styles.confirmActions}>
                    <Pressable
                      testID="user-menu-signout-cancel"
                      onPress={() => setConfirmSignOut(false)}
                      accessibilityRole="button"
                      accessibilityLabel="Cancel sign out"
                      style={({ pressed }) => [
                        styles.confirmBtn,
                        {
                          borderRadius: radii.xs,
                          borderColor: colors.borderHairline,
                          backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
                        },
                      ]}
                    >
                      <Text style={[typography.caption, { color: colors.textPrimary }]}>
                        Cancel
                      </Text>
                    </Pressable>
                    <Pressable
                      testID="user-menu-signout-confirm-btn"
                      onPress={() => void handleConfirmSignOut()}
                      disabled={signingOut}
                      accessibilityRole="button"
                      accessibilityLabel="Confirm sign out"
                      style={({ pressed }) => [
                        styles.confirmBtn,
                        {
                          borderRadius: radii.xs,
                          borderColor: colors.statusErr,
                          backgroundColor: pressed ? colors.bgHover : colors.statusErr,
                        },
                      ]}
                    >
                      <Text style={[typography.caption, { color: colors.accentFg }]}>
                        {signingOut ? 'Signing out…' : 'Sign out'}
                      </Text>
                    </Pressable>
                  </View>
                </View>
              ) : (
                <Pressable
                  testID="user-menu-signout"
                  onPress={() => setConfirmSignOut(true)}
                  accessibilityRole="menuitem"
                  accessibilityLabel="Sign out"
                  style={({ pressed }) => [
                    styles.menuRow,
                    {
                      paddingHorizontal: spacing.md,
                      backgroundColor: pressed ? colors.bgHover : 'transparent',
                    },
                  ]}
                >
                  <LogOut size={17} color={colors.statusErr} strokeWidth={1.85} />
                  <Text style={[typography.bodyMedium, { color: colors.statusErr }]}>
                    Sign out
                  </Text>
                </Pressable>
              )
            ) : null}
          </View>
        </View>
      </Modal>
    </>
  );
}

const styles = StyleSheet.create({
  triggerButton: {
    width: designChromeMetrics.touchTargetMin,
    height: designChromeMetrics.touchTargetMin,
    alignItems: 'center',
    justifyContent: 'center',
  },
  modalRoot: {
    flex: 1,
  },
  backdrop: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
  },
  menuCard: {
    position: 'absolute',
    width: 276,
    maxWidth: '90%',
    borderWidth: 1,
    overflow: 'hidden',
    elevation: 6,
    shadowColor: '#000000',
    shadowOpacity: 0.16,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 6 },
  },
  accountHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    borderBottomWidth: 1,
  },
  accountCopy: {
    flex: 1,
    minWidth: 0,
    gap: 1,
  },
  modeSection: {
    borderBottomWidth: 1,
  },
  modeTrack: {
    flexDirection: 'row',
    borderWidth: 1,
    padding: 2,
    gap: 2,
  },
  modeOption: {
    flex: 1,
    minHeight: 34,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
  },
  menuRow: {
    minHeight: designChromeMetrics.touchTargetMin,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  confirmBox: {
    gap: 10,
  },
  confirmActions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 8,
  },
  confirmBtn: {
    minHeight: 34,
    paddingHorizontal: 12,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
