import { CircleAlert, X } from 'lucide-react-native';
import React, {
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
} from 'react';
import {
  AccessibilityInfo,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import Animated, {
  ReduceMotion,
  cancelAnimation,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
} from 'react-native-reanimated';
import { SafeAreaInsetsContext } from 'react-native-safe-area-context';
import { scheduleOnRN } from 'react-native-worklets';

import {
  resolveBottomChromeClearance,
  useBottomChromeInset,
  useRegisteredBottomChromeInset,
} from '../layout';
import { useTheme } from '../theme';
import { shadowTokenToStyle } from './shadows';
import {
  closeToast,
  finalizeToastExit,
  getToastStoreSnapshot,
  pauseToastTimer,
  registerToastHost,
  resumeToastTimer,
  subscribeToasts,
  triggerToastAction,
  type ToastEntry,
} from './toast-store';

/** Vertical breathing room (in pt/dp) between bottom chrome and the toast stack. */
export const TOAST_BOTTOM_GAP = 12;

/** Critically damped enter spring (Fluid Interfaces, honoring system Reduce Motion). */
export const TOAST_ENTER_SPRING_CONFIG = {
  damping: 26,
  stiffness: 340,
  mass: 0.85,
  overshootClamping: true,
  reduceMotion: ReduceMotion.System,
} as const;

/** Critically damped exit spring (Fluid Interfaces, honoring system Reduce Motion). */
export const TOAST_EXIT_SPRING_CONFIG = {
  damping: 30,
  stiffness: 420,
  mass: 0.8,
  overshootClamping: true,
  reduceMotion: ReduceMotion.System,
} as const;

export interface ToastHostProps {
  /** Optional explicit Reduced Motion override; defaults to `ReduceMotion.System`. */
  readonly reduceMotion?: boolean;
  /** Gap above bottom chrome / safe area in pt/dp (default `12`). */
  readonly bottomGap?: number;
  /**
   * Internal flag used by native `<Modal>` sheet hosts (`SwipeDismissSheet`) so
   * toasts temporarily render inside the topmost open modal window instead of
   * behind it.
   */
  readonly modalOverlay?: boolean;
  /** Root container testID (default `'toast-host'`). */
  readonly testID?: string;
}

interface ToastCardProps {
  readonly toast: ToastEntry;
  readonly reduceMotionMode: ReduceMotion;
}

function ToastCard({ toast, reduceMotionMode }: ToastCardProps) {
  const { theme } = useTheme();
  const { colors, radii, spacing, typography, shadows } = theme;
  const { id, closing, revision } = toast;

  const progress = useSharedValue(0);
  const lastAnnouncedRevisionRef = useRef(0);

  useEffect(() => {
    if (closing) {
      return;
    }
    if (Platform.OS !== 'ios' || lastAnnouncedRevisionRef.current === revision) {
      return;
    }
    lastAnnouncedRevisionRef.current = revision;
    const announcement = [toast.message, toast.detail ?? null]
      .filter(Boolean)
      .join('. ');
    if (typeof AccessibilityInfo.announceForAccessibility === 'function') {
      AccessibilityInfo.announceForAccessibility(announcement);
    }
  }, [closing, toast.detail, toast.message, revision]);

  // Depend strictly on primitive lifecycle fields so adding/closing a sibling
  // toast never cancels or restarts this card's spring animation.
  useEffect(() => {
    if (!closing) {
      progress.value = withSpring(1, {
        ...TOAST_ENTER_SPRING_CONFIG,
        reduceMotion: reduceMotionMode,
      });
      return () => {
        cancelAnimation(progress);
      };
    }

    progress.value = withSpring(
      0,
      {
        ...TOAST_EXIT_SPRING_CONFIG,
        reduceMotion: reduceMotionMode,
      },
      (finished) => {
        if (finished) {
          scheduleOnRN(finalizeToastExit, id, revision);
        }
      },
    );
    return () => {
      cancelAnimation(progress);
    };
  }, [progress, reduceMotionMode, id, closing, revision]);

  const animatedStyle = useAnimatedStyle(() => ({
    opacity: progress.value,
    transform: [
      { translateY: (1 - progress.value) * 14 },
      { scale: 0.96 + progress.value * 0.04 },
    ],
  }));

  const elevationStyle = shadowTokenToStyle(shadows.shadowOverlay);
  const titleParts = toast.titleParts;

  return (
    <Animated.View
      testID="toast-item"
      accessibilityLiveRegion={toast.priority === 'high' ? 'assertive' : 'polite'}
      onTouchStart={() => pauseToastTimer(id)}
      onTouchEnd={() => resumeToastTimer(id)}
      onTouchCancel={() => resumeToastTimer(id)}
      style={[
        styles.card,
        elevationStyle,
        {
          backgroundColor: colors.bgElevated,
          borderColor: colors.borderStrong,
          borderRadius: radii.lg,
          paddingVertical: spacing.sm,
          paddingLeft: spacing.md,
          paddingRight: spacing.xs + 2,
          gap: spacing.sm,
        },
        animatedStyle,
      ]}
    >
      {toast.tone === 'error' ? (
        <CircleAlert
          testID="toast-error-icon"
          size={17}
          color={colors.statusErr}
          strokeWidth={2}
        />
      ) : null}

      <View style={styles.textColumn}>
        {titleParts ? (
          <View
            accessible
            accessibilityLabel={toast.message}
            testID="toast-message"
            style={styles.structuredTitleRow}
          >
            <Text
              numberOfLines={1}
              style={[
                typography.secondary,
                styles.titleAffix,
                { color: colors.textPrimary },
              ]}
            >
              {titleParts.prefix}
            </Text>
            <Text
              numberOfLines={1}
              ellipsizeMode="tail"
              style={[
                typography.secondary,
                styles.titleTruncate,
                { color: colors.textPrimary },
              ]}
            >
              {titleParts.truncate}
            </Text>
            <Text
              numberOfLines={1}
              style={[
                typography.secondary,
                styles.titleAffix,
                { color: colors.textPrimary },
              ]}
            >
              {titleParts.suffix}
            </Text>
          </View>
        ) : (
          <Text
            testID="toast-message"
            numberOfLines={3}
            style={[
              typography.secondary,
              styles.messageText,
              { color: colors.textPrimary },
            ]}
          >
            {toast.message}
          </Text>
        )}

        {toast.detail ? (
          <Text
            testID="toast-detail"
            numberOfLines={2}
            style={[
              typography.caption,
              styles.detailText,
              { color: colors.textSecondary },
            ]}
          >
            {toast.detail}
          </Text>
        ) : null}
      </View>

      {toast.action ? (
        <Pressable
          testID="toast-action"
          accessibilityRole="button"
          accessibilityLabel={toast.action.label}
          onPress={() => triggerToastAction(id)}
          style={({ pressed }) => [
            styles.actionButton,
            {
              borderRadius: radii.sm,
              backgroundColor: pressed ? colors.bgHover : 'transparent',
            },
          ]}
        >
          <Text
            numberOfLines={1}
            style={[
              typography.secondary,
              styles.actionLabel,
              { color: colors.accentText },
            ]}
          >
            {toast.action.label}
          </Text>
        </Pressable>
      ) : null}

      <Pressable
        testID="toast-dismiss"
        accessibilityRole="button"
        accessibilityLabel="Dismiss notice"
        hitSlop={8}
        onPress={() => closeToast(id)}
        style={({ pressed }) => [
          styles.dismissButton,
          {
            borderRadius: radii.sm,
            backgroundColor: pressed ? colors.bgHover : 'transparent',
          },
        ]}
      >
        <X size={15} color={colors.textMuted} strokeWidth={2} />
      </Pressable>
    </Animated.View>
  );
}

/**
 * Single global toast host for mobile (ADR-0038).
 *
 * Mounted once in `RootProviders`, renders imperative `showToast()` notices with
 * critically damped springs (respecting Reduced Motion), automatically clears
 * `BottomTabBar`, minimized composer bar, and `BulkActionBar` via
 * `BottomChromeInsetProvider`, and coordinates with `SwipeDismissSheet`'s modal
 * overlay host so toasts remain visible above native `<Modal>` sheets.
 */
export function ToastHost({
  reduceMotion,
  bottomGap = TOAST_BOTTOM_GAP,
  modalOverlay = false,
  testID = 'toast-host',
}: ToastHostProps) {
  const hostId = useId();
  const { theme } = useTheme();
  const insets = useContext(SafeAreaInsetsContext);
  const ancestorInset = useBottomChromeInset();
  const registeredInset = useRegisteredBottomChromeInset();
  const { toasts, activeHostId } = useSyncExternalStore(
    subscribeToasts,
    getToastStoreSnapshot,
    getToastStoreSnapshot,
  );

  useLayoutEffect(
    () => registerToastHost(hostId, { modalOverlay }),
    [hostId, modalOverlay],
  );

  if (toasts.length === 0 || activeHostId !== hostId) {
    return null;
  }

  // Inside a native <Modal> window, underlying shell tab/bulk bars are covered by
  // the modal backdrop, so clear only the modal window's own safe area + gap.
  const safeAreaBottom = insets?.bottom ?? 0;
  const bottomOffset = modalOverlay
    ? Math.max(0, safeAreaBottom) + Math.max(0, bottomGap)
    : resolveBottomChromeClearance({
        ancestorInset,
        registeredInset,
        safeAreaBottom,
        gap: bottomGap,
      });

  const reduceMotionMode = reduceMotion ? ReduceMotion.Always : ReduceMotion.System;

  return (
    <View
      testID={testID}
      pointerEvents="box-none"
      style={[
        styles.host,
        {
          bottom: bottomOffset,
          paddingHorizontal: theme.spacing.md,
          gap: theme.spacing.sm,
        },
      ]}
    >
      {toasts.map((toast) => (
        <ToastCard
          key={toast.id}
          toast={toast}
          reduceMotionMode={reduceMotionMode}
        />
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  host: {
    position: 'absolute',
    left: 0,
    right: 0,
    zIndex: 990,
    flexDirection: 'column-reverse',
    alignItems: 'center',
  },
  card: {
    width: '100%',
    maxWidth: 420,
    minHeight: 44,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
  },
  textColumn: {
    flex: 1,
    minWidth: 0,
  },
  structuredTitleRow: {
    flexDirection: 'row',
    alignItems: 'baseline',
    minWidth: 0,
  },
  titleAffix: {
    flexShrink: 0,
    fontWeight: '500',
  },
  titleTruncate: {
    flexShrink: 1,
    minWidth: 0,
    fontWeight: '500',
  },
  messageText: {
    fontWeight: '500',
  },
  detailText: {
    marginTop: 2,
  },
  actionButton: {
    minHeight: 32,
    paddingHorizontal: 10,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  actionLabel: {
    fontWeight: '600',
  },
  dismissButton: {
    width: 28,
    height: 28,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
});
