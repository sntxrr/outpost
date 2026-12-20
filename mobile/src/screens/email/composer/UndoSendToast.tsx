import { Undo2, X } from 'lucide-react-native';
import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { shadowTokenToStyle } from '../../../surfaces';
import { useTheme } from '../../../theme';
import type { UndoSendToastState } from './types';

export interface UndoSendToastProps {
  readonly toast: UndoSendToastState | null;
  readonly onUndo: () => void;
  readonly onDismiss: () => void;
}

/**
 * Bottom-center Undo Send toast surfaced immediately after an online send when
 * `mail_undo_send_seconds > 0` (5 / 10 / 30 s).
 */
export function UndoSendToast({ toast, onUndo, onDismiss }: UndoSendToastProps) {
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const { colors, radii, shadows, typography } = theme;

  if (!toast) return null;

  return (
    <View
      pointerEvents="box-none"
      style={[styles.host, { bottom: Math.max(20, insets.bottom + 64) }]}
    >
      <View
        testID="composer-undo-send-toast"
        accessibilityRole="alert"
        style={[
          styles.toast,
          {
            backgroundColor: colors.bgElevated,
            borderColor: colors.borderStrong,
            borderRadius: radii.pill,
          },
          shadowTokenToStyle(shadows.shadowOverlay),
        ]}
      >
        <Text
          numberOfLines={1}
          style={[typography.secondary, styles.label, { color: colors.textPrimary }]}
        >
          {toast.scheduledDeliverAt
            ? `Scheduled (${toast.secondsRemaining}s)`
            : `Message sent · ${toast.secondsRemaining}s`}
        </Text>

        <Pressable
          testID="composer-undo-send-button"
          onPress={onUndo}
          accessibilityRole="button"
          accessibilityLabel="Undo send"
          style={({ pressed }) => [
            styles.undoBtn,
            {
              backgroundColor: pressed ? colors.bgHover : colors.selectionBg,
              borderRadius: radii.pill,
            },
          ]}
        >
          <Undo2 size={14} color={colors.accentText} strokeWidth={2.2} />
          <Text style={[typography.caption, { color: colors.accentText, fontWeight: '700' }]}>
            Undo
          </Text>
        </Pressable>

        <Pressable
          testID="composer-undo-send-dismiss"
          onPress={onDismiss}
          accessibilityRole="button"
          accessibilityLabel="Dismiss toast"
          hitSlop={8}
          style={styles.dismissBtn}
        >
          <X size={14} color={colors.textMuted} strokeWidth={2} />
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  host: {
    position: 'absolute',
    left: 16,
    right: 16,
    alignItems: 'center',
    zIndex: 60,
  },
  toast: {
    flexDirection: 'row',
    alignItems: 'center',
    maxWidth: 420,
    paddingLeft: 16,
    paddingRight: 8,
    paddingVertical: 8,
    borderWidth: 1,
    gap: 10,
  },
  label: {
    flexShrink: 1,
  },
  undoBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 10,
    paddingVertical: 6,
    gap: 4,
  },
  dismissBtn: {
    minWidth: 28,
    minHeight: 28,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
