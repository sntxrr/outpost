import {
  AlertTriangle,
  CheckCircle2,
  CircleAlert,
  Info,
  WifiOff,
  X,
} from 'lucide-react-native';
import React from 'react';
import {
  Pressable,
  StyleSheet,
  Text,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';

import { useTheme } from '../theme';
import type { ActionSheetIconComponent } from './ActionSheet';

export type InlineNoticeTone = 'info' | 'warning' | 'error' | 'success' | 'offline';

export interface InlineNoticeAction {
  readonly label: string;
  readonly onPress: () => void | Promise<void>;
  readonly disabled?: boolean;
  readonly accessibilityLabel?: string;
  readonly testID?: string;
}

export interface InlineNoticeBannerProps {
  readonly tone?: InlineNoticeTone;
  readonly title?: string | null;
  readonly message: string;
  /** Optional custom icon overriding the default tone icon; pass `null` to omit icon. */
  readonly icon?: ActionSheetIconComponent | React.ReactElement | null;
  readonly action?: InlineNoticeAction;
  readonly onDismiss?: () => void;
  readonly dismissAccessibilityLabel?: string;
  readonly compact?: boolean;
  readonly style?: StyleProp<ViewStyle>;
  readonly testID?: string;
}

const DEFAULT_TONE_ICONS: Record<InlineNoticeTone, ActionSheetIconComponent> = {
  info: Info,
  warning: AlertTriangle,
  error: CircleAlert,
  success: CheckCircle2,
  offline: WifiOff,
};

/**
 * Shared inline notice banner for persistent in-surface offline, warning,
 * error, success, and informational callouts (distinct from transient global
 * `ToastHost` toasts; ADR-0038).
 */
export function InlineNoticeBanner({
  tone = 'info',
  title,
  message,
  icon,
  action,
  onDismiss,
  dismissAccessibilityLabel = 'Dismiss notice',
  compact = false,
  style,
  testID = 'inline-notice-banner',
}: InlineNoticeBannerProps) {
  const { theme, effectiveSurface } = useTheme();
  const { colors, radii, spacing, typography } = theme;

  const accentColor =
    tone === 'error'
      ? colors.statusErr
      : tone === 'warning'
        ? colors.statusWarn
        : tone === 'success'
          ? colors.statusOk
          : tone === 'offline'
            ? colors.textSecondary
            : colors.accentText;

  const borderColor =
    tone === 'error'
      ? colors.statusErr
      : tone === 'warning'
        ? colors.statusWarn
        : colors.borderHairline;

  const containerRadius = effectiveSurface === 'flat' ? radii.xs : radii.sm;
  const isAlert = tone === 'error' || tone === 'warning';

  let renderedIcon: React.ReactNode = null;
  if (icon !== null) {
    if (React.isValidElement(icon)) {
      renderedIcon = icon;
    } else {
      const IconComponent = icon ?? DEFAULT_TONE_ICONS[tone];
      renderedIcon = <IconComponent size={16} color={accentColor} strokeWidth={2} />;
    }
  }

  return (
    <View
      testID={testID}
      accessibilityRole={isAlert ? 'alert' : undefined}
      accessibilityLiveRegion={isAlert ? 'assertive' : 'polite'}
      style={[
        styles.container,
        {
          backgroundColor: colors.bgSubtle,
          borderColor,
          borderRadius: containerRadius,
          paddingHorizontal: compact ? spacing.sm + 2 : spacing.md,
          paddingVertical: compact ? spacing.xs + 2 : spacing.sm + 2,
          gap: spacing.sm,
        },
        style,
      ]}
    >
      {renderedIcon ? <View style={styles.iconSlot}>{renderedIcon}</View> : null}

      <View style={styles.textColumn}>
        {title ? (
          <Text
            style={[
              typography.secondary,
              styles.titleText,
              { color: colors.textPrimary },
            ]}
          >
            {title}
          </Text>
        ) : null}
        <Text
          style={[
            compact ? typography.caption : typography.secondary,
            { color: title ? colors.textSecondary : colors.textPrimary },
          ]}
        >
          {message}
        </Text>
      </View>

      {action ? (
        <Pressable
          testID={action.testID ?? `${testID}-action`}
          disabled={action.disabled}
          onPress={() => {
            if (!action.disabled) {
              void action.onPress();
            }
          }}
          accessibilityRole="button"
          accessibilityLabel={action.accessibilityLabel ?? action.label}
          accessibilityState={{ disabled: Boolean(action.disabled) }}
          style={({ pressed }) => [
            styles.actionButton,
            {
              borderRadius: radii.xs,
              backgroundColor: pressed ? colors.bgHover : 'transparent',
              opacity: action.disabled ? 0.45 : 1,
            },
          ]}
        >
          <Text
            numberOfLines={1}
            style={[
              typography.caption,
              styles.actionLabel,
              { color: tone === 'error' ? colors.statusErr : colors.accentText },
            ]}
          >
            {action.label}
          </Text>
        </Pressable>
      ) : null}

      {onDismiss ? (
        <Pressable
          testID={`${testID}-dismiss`}
          onPress={onDismiss}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel={dismissAccessibilityLabel}
          style={({ pressed }) => [
            styles.dismissButton,
            {
              borderRadius: radii.xs,
              backgroundColor: pressed ? colors.bgHover : 'transparent',
            },
          ]}
        >
          <X size={15} color={colors.textMuted} strokeWidth={2} />
        </Pressable>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: 1,
  },
  iconSlot: {
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
  },
  textColumn: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  titleText: {
    fontWeight: '600',
  },
  actionButton: {
    minHeight: 32,
    paddingHorizontal: 8,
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
