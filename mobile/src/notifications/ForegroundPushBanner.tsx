import {
  Bell,
  CalendarDays,
  Clock,
  Info,
  Mail,
  SquareCheckBig,
  X,
  type LucideIcon,
} from 'lucide-react-native';
import React, { useCallback, useContext, useEffect, useState } from 'react';
import { AccessibilityInfo, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { SafeAreaInsetsContext } from 'react-native-safe-area-context';

import type {
  ForegroundPushAlertEvent,
  OutpostPushBridge,
  PushEventType,
} from '../../modules/outpost-push/src/types';
import { shadowTokenToStyle } from '../surfaces';
import { useTheme } from '../theme';
import type { PushManager } from './push-manager';
import type { NotificationTapRouter, NotificationTapToast } from './tap-router';

export const DEFAULT_FOREGROUND_PUSH_BANNER_DISMISS_MS = 6_000;
export const DEFAULT_NOTIFICATION_TAP_TOAST_DISMISS_MS = 4_000;

interface BannerCategoryDisplay {
  readonly kicker: string;
  readonly fallbackTitle: string;
  readonly icon: LucideIcon;
}

function getCategoryDisplay(eventType: PushEventType | null | undefined): BannerCategoryDisplay {
  switch (eventType) {
    case 'mail':
      return {
        kicker: 'New mail',
        fallbackTitle: 'New mail',
        icon: Mail,
      };
    case 'mail_followup':
      return {
        kicker: 'Follow-up reminder',
        fallbackTitle: 'Follow-up reminder',
        icon: Clock,
      };
    case 'calendar_reminder':
      return {
        kicker: 'Calendar reminder',
        fallbackTitle: 'Calendar reminder',
        icon: CalendarDays,
      };
    case 'task_reminder':
      return {
        kicker: 'Task reminder',
        fallbackTitle: 'Task reminder',
        icon: SquareCheckBig,
      };
    default:
      return {
        kicker: 'Notification',
        fallbackTitle: 'New notification',
        icon: Bell,
      };
  }
}

export interface ForegroundPushBannerProps {
  readonly event: ForegroundPushAlertEvent | null;
  readonly onPress: (event: ForegroundPushAlertEvent) => void;
  readonly onDismiss: () => void;
  /** Auto-dismiss delay in milliseconds; pass `0` to disable auto-dismiss. */
  readonly autoDismissMs?: number;
}

/**
 * Non-blocking interactive in-app alert banner rendered when a remote push
 * arrives while Outpost is open (suppressing redundant OS banners).
 * Styled strictly with `@outpost/design-tokens` for light and dark themes.
 */
export function ForegroundPushBanner({
  event,
  onPress,
  onDismiss,
  autoDismissMs = DEFAULT_FOREGROUND_PUSH_BANNER_DISMISS_MS,
}: ForegroundPushBannerProps) {
  const { theme } = useTheme();
  const insets = useContext(SafeAreaInsetsContext);
  const topInset = insets?.top ?? 0;

  useEffect(() => {
    if (!event || Platform.OS !== 'ios') {
      return;
    }
    const categoryInfo = getCategoryDisplay(event.eventType);
    const titleText = event.title?.trim() || categoryInfo.fallbackTitle;
    const bodyText = event.body?.trim() || '';
    const announcement = [
      titleText.toLowerCase() !== categoryInfo.kicker.toLowerCase() ? categoryInfo.kicker : null,
      titleText,
      bodyText || null,
    ]
      .filter(Boolean)
      .join('. ');
    if (typeof AccessibilityInfo.announceForAccessibility === 'function') {
      AccessibilityInfo.announceForAccessibility(announcement);
    }
  }, [event]);

  useEffect(() => {
    if (!event || autoDismissMs <= 0) {
      return;
    }
    const timer = setTimeout(() => {
      onDismiss();
    }, autoDismissMs);
    return () => {
      clearTimeout(timer);
    };
  }, [autoDismissMs, event, onDismiss]);

  if (!event) {
    return null;
  }

  const category = getCategoryDisplay(event.eventType);
  const CategoryIcon = category.icon;
  const rawTitle = event.title?.trim() || '';
  const title = rawTitle.length > 0 ? rawTitle : category.fallbackTitle;
  const body = event.body?.trim() || '';
  const showKicker = title.toLowerCase() !== category.kicker.toLowerCase();
  const accessibilityLabel = [
    category.kicker,
    showKicker ? title : null,
    body || null,
    'Tap to open',
  ]
    .filter(Boolean)
    .join('. ');

  const { colors, radii, spacing, typography, shadows } = theme;
  const elevationStyle = shadowTokenToStyle(shadows.shadowOverlay);

  return (
    <View
      testID="foreground-push-banner-overlay"
      pointerEvents="box-none"
      style={[
        styles.overlay,
        {
          top: topInset + spacing.sm,
          paddingHorizontal: spacing.md,
        },
      ]}
    >
      <View
        testID="foreground-push-banner"
        accessibilityLiveRegion="polite"
        style={[
          styles.card,
          elevationStyle,
          {
            backgroundColor: colors.bgElevated,
            borderColor: colors.borderStrong,
            borderRadius: radii.lg,
          },
        ]}
      >
        <Pressable
          testID="foreground-push-banner-pressable"
          accessibilityRole="button"
          accessibilityLabel={accessibilityLabel}
          onPress={() => onPress(event)}
          style={({ pressed }) => [
            styles.contentPressable,
            {
              paddingVertical: spacing.sm + 2,
              paddingLeft: spacing.md,
              paddingRight: spacing.xs,
              gap: spacing.sm + 2,
              backgroundColor: pressed ? colors.bgHover : 'transparent',
              borderTopLeftRadius: radii.lg,
              borderBottomLeftRadius: radii.lg,
            },
          ]}
        >
          <View
            style={[
              styles.iconBadge,
              {
                backgroundColor: colors.accentSoft,
                borderRadius: radii.md,
              },
            ]}
          >
            <CategoryIcon size={18} color={colors.accent} strokeWidth={1.9} />
          </View>
          <View style={styles.textColumn}>
            {showKicker ? (
              <Text
                testID="foreground-push-banner-kicker"
                numberOfLines={1}
                style={[
                  typography.caption,
                  { color: colors.accent, fontWeight: '600' },
                ]}
              >
                {category.kicker}
              </Text>
            ) : null}
            <Text
              testID="foreground-push-banner-title"
              numberOfLines={1}
              style={[
                typography.bodyMedium,
                { color: colors.textPrimary },
              ]}
            >
              {title}
            </Text>
            {body ? (
              <Text
                testID="foreground-push-banner-body"
                numberOfLines={2}
                style={[
                  typography.secondary,
                  { color: colors.textSecondary, marginTop: 1 },
                ]}
              >
                {body}
              </Text>
            ) : null}
          </View>
        </Pressable>

        <Pressable
          testID="foreground-push-banner-dismiss"
          accessibilityRole="button"
          accessibilityLabel="Dismiss notification"
          hitSlop={8}
          onPress={onDismiss}
          style={({ pressed }) => [
            styles.dismissButton,
            {
              marginRight: spacing.xs,
              borderRadius: radii.md,
              backgroundColor: pressed ? colors.bgHover : 'transparent',
            },
          ]}
        >
          <X size={16} color={colors.textMuted} strokeWidth={2} />
        </Pressable>
      </View>
    </View>
  );
}

export interface ForegroundPushBannerHostProps {
  readonly pushBridge?: Pick<OutpostPushBridge, 'addForegroundPushAlertListener'> | null;
  readonly tapRouter?: Pick<NotificationTapRouter, 'handleTap'> | null;
  readonly pushManager?: Pick<PushManager, 'recordPushArrived'> | null;
  readonly enabled?: boolean;
  readonly autoDismissMs?: number;
  readonly toast?: NotificationTapToast | null;
  readonly onDismissToast?: () => void;
  readonly toastAutoDismissMs?: number;
}

/**
 * Subscribes to native foreground push alerts (which also signals iOS/Android
 * native push modules to suppress redundant OS banners while Outpost is open),
 * renders `ForegroundPushBanner`, and forwards taps to `NotificationTapRouter`.
 */
export function ForegroundPushBannerHost({
  pushBridge = null,
  tapRouter = null,
  pushManager = null,
  enabled = true,
  autoDismissMs = DEFAULT_FOREGROUND_PUSH_BANNER_DISMISS_MS,
  toast = null,
  onDismissToast,
  toastAutoDismissMs = DEFAULT_NOTIFICATION_TAP_TOAST_DISMISS_MS,
}: ForegroundPushBannerHostProps) {
  const { theme } = useTheme();
  const insets = useContext(SafeAreaInsetsContext);
  const [activeEvent, setActiveEvent] = useState<ForegroundPushAlertEvent | null>(null);

  useEffect(() => {
    if (!enabled || !pushBridge) {
      return;
    }
    const sub = pushBridge.addForegroundPushAlertListener((event) => {
      pushManager?.recordPushArrived(event.receivedAt);
      setActiveEvent(event);
    });
    return () => {
      sub.remove();
      setActiveEvent(null);
    };
  }, [enabled, pushBridge, pushManager]);

  useEffect(() => {
    if (!toast || !onDismissToast || toastAutoDismissMs <= 0) {
      return;
    }
    const timer = setTimeout(() => {
      onDismissToast();
    }, toastAutoDismissMs);
    return () => {
      clearTimeout(timer);
    };
  }, [onDismissToast, toast, toastAutoDismissMs]);

  const handleDismiss = useCallback(() => {
    setActiveEvent(null);
  }, []);

  const handlePress = useCallback(
    (event: ForegroundPushAlertEvent) => {
      setActiveEvent(null);
      if (!tapRouter) {
        return;
      }
      void tapRouter
        .handleTap({
          ...event,
          source: 'foreground_banner',
          launchMode: 'warm_tap',
          tappedAt: new Date().toISOString(),
        })
        .catch(() => undefined);
    },
    [tapRouter],
  );

  const bottomInset = insets?.bottom ?? 0;
  const { colors, radii, spacing, typography, shadows } = theme;

  return (
    <>
      <ForegroundPushBanner
        event={enabled ? activeEvent : null}
        onPress={handlePress}
        onDismiss={handleDismiss}
        autoDismissMs={autoDismissMs}
      />
      {toast ? (
        <View
          testID="notification-tap-toast-overlay"
          pointerEvents="box-none"
          style={[
            styles.toastOverlay,
            {
              bottom: bottomInset + spacing.lg,
              paddingHorizontal: spacing.md,
            },
          ]}
        >
          <View
            testID="notification-tap-toast"
            accessibilityLiveRegion="polite"
            style={[
              styles.toastCard,
              shadowTokenToStyle(shadows.shadowSheet),
              {
                backgroundColor: colors.bgElevated,
                borderColor: colors.borderStrong,
                borderRadius: radii.md,
                paddingHorizontal: spacing.md,
                paddingVertical: spacing.sm + 2,
                gap: spacing.sm,
              },
            ]}
          >
            <Info size={16} color={colors.textSecondary} strokeWidth={1.85} />
            <Text
              testID="notification-tap-toast-message"
              style={[typography.secondary, { color: colors.textPrimary, flex: 1 }]}
            >
              {toast.message}
            </Text>
            {onDismissToast ? (
              <Pressable
                testID="notification-tap-toast-dismiss"
                accessibilityRole="button"
                accessibilityLabel="Dismiss notice"
                hitSlop={8}
                onPress={onDismissToast}
              >
                <X size={15} color={colors.textMuted} strokeWidth={2} />
              </Pressable>
            ) : null}
          </View>
        </View>
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  overlay: {
    position: 'absolute',
    left: 0,
    right: 0,
    zIndex: 1000,
    alignItems: 'center',
  },
  card: {
    width: '100%',
    maxWidth: 460,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    overflow: 'hidden',
  },
  contentPressable: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
  },
  iconBadge: {
    width: 34,
    height: 34,
    alignItems: 'center',
    justifyContent: 'center',
  },
  textColumn: {
    flex: 1,
    minWidth: 0,
  },
  dismissButton: {
    width: 36,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
  },
  toastOverlay: {
    position: 'absolute',
    left: 0,
    right: 0,
    zIndex: 999,
    alignItems: 'center',
  },
  toastCard: {
    width: '100%',
    maxWidth: 420,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
  },
});
