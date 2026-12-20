import { Maximize2, PenLine, X } from 'lucide-react-native';
import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { useTheme } from '../../../theme';
import type { ComposerSaveStatus } from './types';

export interface ComposerMinimizeBarProps {
  readonly subject: string;
  readonly recipientsSummary: string;
  readonly saveStatus: ComposerSaveStatus;
  readonly isOffline: boolean;
  readonly onRestore: () => void;
  readonly onDiscard: () => void;
}

/**
 * Slim bottom draft bar rendered inside `AppShell`'s persistent minimize slot
 * via `useShellMinimizeBar` (#1085) directly above the tab bar while the warm
 * Tiptap DOM editor host stays mounted in the background.
 */
export function ComposerMinimizeBar({
  subject,
  recipientsSummary,
  saveStatus,
  isOffline,
  onRestore,
  onDiscard,
}: ComposerMinimizeBarProps) {
  const { theme } = useTheme();
  const { colors, radii, typography } = theme;
  const title = subject.trim() || 'Untitled draft';
  const statusLabel = isOffline
    ? 'Offline draft'
    : saveStatus === 'saving'
      ? 'Saving…'
      : saveStatus === 'saved'
        ? 'Saved'
        : 'Draft';

  return (
    <View
      testID="composer-minimize-bar"
      style={[
        styles.bar,
        {
          backgroundColor: colors.bgElevated,
          borderTopColor: colors.borderStrong,
        },
      ]}
    >
      <Pressable
        testID="composer-minimize-bar-restore"
        onPress={onRestore}
        accessibilityRole="button"
        accessibilityLabel={`Resume draft: ${title}`}
        style={({ pressed }) => [
          styles.restoreArea,
          pressed && { backgroundColor: colors.bgHover },
        ]}
      >
        <View
          style={[
            styles.iconPill,
            { backgroundColor: colors.selectionBg, borderRadius: radii.sm },
          ]}
        >
          <PenLine size={15} color={colors.accentText} strokeWidth={2} />
        </View>
        <View style={styles.textCol}>
          <Text
            testID="composer-minimize-bar-title"
            numberOfLines={1}
            style={[typography.bodyMedium, { color: colors.textPrimary }]}
          >
            {title}
          </Text>
          <Text
            numberOfLines={1}
            style={[typography.caption, { color: colors.textMuted }]}
          >
            {statusLabel}
            {recipientsSummary ? ` · ${recipientsSummary}` : ''}
          </Text>
        </View>
        <Maximize2 size={15} color={colors.textSecondary} strokeWidth={2} />
      </Pressable>

      <Pressable
        testID="composer-minimize-bar-close"
        onPress={onDiscard}
        accessibilityRole="button"
        accessibilityLabel="Close minimized draft"
        style={({ pressed }) => [
          styles.closeButton,
          { borderLeftColor: colors.borderHairline },
          pressed && { backgroundColor: colors.bgHover },
        ]}
      >
        <X size={16} color={colors.textSecondary} strokeWidth={2} />
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 48,
    borderTopWidth: 1,
  },
  restoreArea: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 8,
    gap: 10,
    minWidth: 0,
  },
  iconPill: {
    width: 28,
    height: 28,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  textCol: {
    flex: 1,
    minWidth: 0,
  },
  closeButton: {
    minWidth: 44,
    minHeight: 48,
    alignItems: 'center',
    justifyContent: 'center',
    borderLeftWidth: StyleSheet.hairlineWidth,
  },
});
