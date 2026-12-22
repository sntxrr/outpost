import { Lock } from 'lucide-react-native';
import React, { useCallback, useEffect, useSyncExternalStore } from 'react';
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useOptionalCoreRuntime } from '../core/root-providers';
import { useOptionalMobileRuntime } from '../core/mobile-runtime-context';
import { OutpostMark } from '../navigation/OutpostMark';
import { InlineNoticeBanner } from '../surfaces/InlineNoticeBanner';
import { useTheme } from '../theme';

import {
  createReactNativeAppLockAppStateSource,
  type AppLockAppStateSource,
  type AppLockController,
  type AppLockSnapshot,
} from './app-lock';
import {
  AppLockOverlayContext,
  useAppLockOverlayActive,
} from './app-lock-overlay-context';

export { useAppLockOverlayActive };

const DEFAULT_APP_STATE_SOURCE = createReactNativeAppLockAppStateSource();

const INERT_SNAPSHOT: AppLockSnapshot = {
  hydrated: true,
  enabled: false,
  timeoutSeconds: 0,
  locked: false,
  shieldVisible: false,
  authenticating: false,
  promptDismissed: false,
  lastError: null,
};

export interface AppLockGateProps {
  readonly children: React.ReactNode;
  /** Optional explicit controller override (defaults to `MobileRuntimeContext.appLock`). */
  readonly controller?: AppLockController | null;
  /** Optional explicit signed-in override (defaults to `CoreRuntime.authSession.state.status === 'signed_in'`). */
  readonly signedIn?: boolean;
  /** Injectable AppState source for deterministic tests. */
  readonly appStateSource?: AppLockAppStateSource;
}

/**
 * Root App Lock privacy shield & biometric/passcode gate (#1239):
 * - Immediately covers the app with an opaque branded shield on `AppState` `inactive`/`background`
 *   while App Lock is enabled.
 * - Requires biometric or device passcode unlock (`disableDeviceFallback: false`) on cold launch
 *   and on return past the configured timeout.
 * - Keeps underlying screens mounted without state loss while blocking touch and accessibility
 *   traversal behind the shield.
 */
export function AppLockGate({
  children,
  controller: explicitController,
  signedIn: explicitSignedIn,
  appStateSource = DEFAULT_APP_STATE_SOURCE,
}: AppLockGateProps) {
  const coreRuntime = useOptionalCoreRuntime();
  const mobileRuntime = useOptionalMobileRuntime();
  const insets = useSafeAreaInsets();
  const { theme } = useTheme();
  const { colors, radii, spacing, typography } = theme;

  const controller =
    explicitController !== undefined ? explicitController : (mobileRuntime?.appLock ?? null);
  const signedIn =
    explicitSignedIn !== undefined
      ? explicitSignedIn
      : coreRuntime?.authSession.state.status === 'signed_in';

  const subscribe = useCallback(
    (listener: () => void) => (controller ? controller.subscribe(listener) : () => undefined),
    [controller],
  );
  const getSnapshot = useCallback(
    () => (controller ? controller.getSnapshot() : INERT_SNAPSHOT),
    [controller],
  );
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  const subscribeAppState = useCallback(
    (listener: () => void) => appStateSource.subscribe(() => listener()),
    [appStateSource],
  );
  const getAppState = useCallback(
    () => appStateSource.getCurrentState(),
    [appStateSource],
  );
  const appState = useSyncExternalStore(subscribeAppState, getAppState, getAppState);

  useEffect(() => {
    return appStateSource.subscribe((nextState) => {
      controller?.handleAppStateChange(nextState);
    });
  }, [appStateSource, controller]);

  const activeOverlay = Boolean(
    controller && signedIn && snapshot.enabled && (snapshot.shieldVisible || snapshot.locked),
  );
  const locked = Boolean(controller && signedIn && snapshot.enabled && snapshot.locked);

  // Automatically trigger biometric/passcode prompt on cold launch or return past timeout
  // once the app is active, stopping cleanly if the user cancels until they tap Unlock
  // or background and return again.
  useEffect(() => {
    if (
      !controller ||
      !locked ||
      appState !== 'active' ||
      snapshot.authenticating ||
      snapshot.promptDismissed
    ) {
      return;
    }
    void controller.unlock();
  }, [controller, locked, appState, snapshot.authenticating, snapshot.promptDismissed]);

  return (
    <View style={styles.root}>
      <View
        style={styles.content}
        pointerEvents={activeOverlay ? 'none' : 'auto'}
        accessibilityElementsHidden={activeOverlay}
        importantForAccessibility={activeOverlay ? 'no-hide-descendants' : 'auto'}
      >
        <AppLockOverlayContext.Provider value={activeOverlay}>
          {children}
        </AppLockOverlayContext.Provider>
      </View>

      {activeOverlay ? (
        <View
          testID="app-lock-privacy-shield"
          accessibilityViewIsModal
          style={[
            styles.shield,
            {
              backgroundColor: colors.bgCanvas,
              paddingTop: insets.top + spacing.xl,
              paddingBottom: insets.bottom + spacing.xl,
              paddingHorizontal: spacing.xl,
            },
          ]}
        >
          <View style={[styles.brandCluster, { gap: spacing.md }]}>
            <OutpostMark size={44} testID="app-lock-shield-mark" />
            <Text style={[typography.title, { color: colors.textPrimary, textAlign: 'center' }]}>
              Outpost
            </Text>

            {locked ? (
              <>
                <View style={[styles.lockedBadge, { gap: spacing.xs }]}>
                  <Lock size={15} color={colors.textSecondary} strokeWidth={2} />
                  <Text
                    testID="app-lock-locked-message"
                    style={[
                      typography.secondary,
                      { color: colors.textSecondary, textAlign: 'center' },
                    ]}
                  >
                    Outpost is locked
                  </Text>
                </View>

                {snapshot.lastError ? (
                  <View style={styles.noticeWrap}>
                    <InlineNoticeBanner
                      testID="app-lock-unlock-error"
                      tone="error"
                      compact
                      message={snapshot.lastError}
                    />
                  </View>
                ) : null}

                <Pressable
                  testID="app-lock-unlock-button"
                  onPress={() => {
                    void controller?.unlock();
                  }}
                  disabled={snapshot.authenticating}
                  accessibilityRole="button"
                  accessibilityLabel="Unlock Outpost"
                  accessibilityState={{
                    disabled: snapshot.authenticating,
                    busy: snapshot.authenticating,
                  }}
                  style={({ pressed }) => [
                    styles.unlockButton,
                    {
                      borderRadius: radii.sm,
                      backgroundColor: pressed ? colors.accentHover : colors.accent,
                      opacity: snapshot.authenticating ? 0.7 : 1,
                    },
                  ]}
                >
                  {snapshot.authenticating ? (
                    <ActivityIndicator size="small" color={colors.accentFg} />
                  ) : (
                    <Lock size={16} color={colors.accentFg} strokeWidth={2} />
                  )}
                  <Text style={[typography.bodySemibold, { color: colors.accentFg }]}>
                    {snapshot.authenticating ? 'Unlocking…' : 'Unlock'}
                  </Text>
                </Pressable>
              </>
            ) : null}
          </View>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  content: {
    flex: 1,
  },
  shield: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    zIndex: 9999,
    elevation: 9999,
    alignItems: 'center',
    justifyContent: 'center',
  },
  brandCluster: {
    width: '100%',
    maxWidth: 320,
    alignItems: 'center',
  },
  lockedBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
  },
  noticeWrap: {
    width: '100%',
  },
  unlockButton: {
    minHeight: 44,
    minWidth: 168,
    paddingHorizontal: 20,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    marginTop: 4,
  },
});
