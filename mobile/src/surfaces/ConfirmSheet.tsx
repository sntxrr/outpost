import { AlertTriangle } from 'lucide-react-native';
import React from 'react';
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';

import { chromeMetrics, useTheme } from '../theme';
import { SwipeDismissSheet } from './SwipeDismissSheet';

export type ConfirmSheetTone = 'default' | 'danger';

export interface ConfirmSheetProps {
  readonly visible: boolean;
  readonly title: string;
  readonly message?: string | null;
  readonly confirmLabel?: string;
  readonly cancelLabel?: string;
  readonly tone?: ConfirmSheetTone;
  /** Convenience alias for `tone: 'danger'`. */
  readonly destructive?: boolean;
  /** Disables buttons and sheet dismissal while an async confirm action is running. */
  readonly busy?: boolean;
  /** Disables the confirm button independently of `busy`. */
  readonly confirmDisabled?: boolean;
  /** Optional inline error surfaced above the action buttons. */
  readonly error?: string | null;
  readonly onConfirm: () => void | Promise<void>;
  /** Optional explicit cancel callback (defaults to `onDismiss`). */
  readonly onCancel?: () => void;
  readonly onDismiss: () => void;
  /** Optional supplementary body content (e.g. impact summary or warning items). */
  readonly children?: React.ReactNode;
  readonly tabletMaxWidth?: number;
  readonly useModal?: boolean;
  readonly backdropAccessibilityLabel?: string;
  readonly testID?: string;
  readonly sheetTestID?: string;
}

/**
 * Shared mobile confirmation sheet built on `SwipeDismissSheet` (ADR-0038).
 * Replaces ad-hoc `Alert.alert` and bespoke native `<Modal>` confirm dialogs
 * with one swipe-dismissible, accessible confirmation flow.
 */
export function ConfirmSheet({
  visible,
  title,
  message,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  tone = 'default',
  destructive = false,
  busy = false,
  confirmDisabled = false,
  error,
  onConfirm,
  onCancel,
  onDismiss,
  children,
  tabletMaxWidth = 380,
  useModal = true,
  backdropAccessibilityLabel = 'Close confirmation',
  testID = 'confirm-sheet',
  sheetTestID,
}: ConfirmSheetProps) {
  const { theme, effectiveSurface } = useTheme();
  const { colors, radii, spacing, typography } = theme;

  const isDanger = tone === 'danger' || destructive;
  const isConfirmDisabled = busy || confirmDisabled;
  const buttonRadius = effectiveSurface === 'flat' ? radii.xs : radii.sm;
  const confirmBg = isDanger ? colors.statusErr : colors.accent;

  const handleCancel = () => {
    if (busy) {
      return;
    }
    if (onCancel) {
      onCancel();
      return;
    }
    onDismiss();
  };

  return (
    <SwipeDismissSheet
      visible={visible}
      onDismiss={onDismiss}
      confirmDismiss={() => !busy}
      swipeEnabled={!busy}
      dismissOnBackdropPress={!busy}
      tabletMaxWidth={tabletMaxWidth}
      useModal={useModal}
      backdropAccessibilityLabel={backdropAccessibilityLabel}
      testID={testID}
      sheetTestID={sheetTestID}
    >
      <View
        style={[
          styles.body,
          {
            paddingHorizontal: spacing.lg,
            paddingTop: spacing.xs,
            paddingBottom: spacing.md,
            gap: spacing.sm,
          },
        ]}
      >
        <View style={[styles.titleRow, { gap: spacing.sm }]}>
          {isDanger ? (
            <AlertTriangle
              size={18}
              color={colors.statusErr}
              strokeWidth={2}
            />
          ) : null}
          <Text
            accessibilityRole="header"
            style={[typography.heading, styles.titleText, { color: colors.textPrimary }]}
          >
            {title}
          </Text>
        </View>

        {message ? (
          <Text style={[typography.secondary, { color: colors.textSecondary }]}>
            {message}
          </Text>
        ) : null}

        {children}

        {error ? (
          <Text
            testID={`${testID}-error`}
            accessibilityRole="alert"
            style={[typography.caption, { color: colors.statusErr }]}
          >
            {error}
          </Text>
        ) : null}

        <View style={[styles.actions, { marginTop: spacing.sm, gap: spacing.sm }]}>
          <Pressable
            testID={`${testID}-cancel`}
            disabled={busy}
            onPress={handleCancel}
            accessibilityRole="button"
            accessibilityLabel={cancelLabel}
            accessibilityState={{ disabled: busy }}
            style={({ pressed }) => [
              styles.button,
              {
                borderRadius: buttonRadius,
                borderColor: colors.borderStrong,
                borderWidth: 1,
                backgroundColor: pressed && !busy ? colors.bgHover : colors.bgSubtle,
                opacity: busy ? 0.5 : 1,
              },
            ]}
          >
            <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
              {cancelLabel}
            </Text>
          </Pressable>

          <Pressable
            testID={`${testID}-confirm`}
            disabled={isConfirmDisabled}
            onPress={() => {
              if (isConfirmDisabled) {
                return;
              }
              void onConfirm();
            }}
            accessibilityRole="button"
            accessibilityLabel={confirmLabel}
            accessibilityState={{ disabled: isConfirmDisabled, busy }}
            style={({ pressed }) => [
              styles.button,
              {
                borderRadius: buttonRadius,
                backgroundColor: confirmBg,
                opacity: isConfirmDisabled ? 0.55 : pressed ? 0.85 : 1,
              },
            ]}
          >
            {busy ? (
              <ActivityIndicator size="small" color={colors.accentFg} />
            ) : null}
            <Text style={[typography.bodySemibold, { color: colors.accentFg }]}>
              {confirmLabel}
            </Text>
          </Pressable>
        </View>
      </View>
    </SwipeDismissSheet>
  );
}

const styles = StyleSheet.create({
  body: {
    width: '100%',
  },
  titleRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  titleText: {
    flex: 1,
  },
  actions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    alignItems: 'center',
  },
  button: {
    minHeight: chromeMetrics.touchTargetMin,
    paddingHorizontal: 16,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
});
