import * as Haptics from 'expo-haptics';
import {
  Bold,
  ChevronDown,
  Code,
  Ellipsis,
  FileCode2,
  Heading2,
  Italic,
  Link2,
  List,
  ListOrdered,
  ListTodo,
  Minus,
  Quote,
  Strikethrough,
  type LucideIcon,
} from 'lucide-react-native';
import React, { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, View } from 'react-native';
import {
  KeyboardStickyView,
  useKeyboardState,
} from 'react-native-keyboard-controller';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useResponsiveLayout } from '@/layout';
import { HairlineDivider } from '@/surfaces';
import { useTheme } from '@/theme';

import {
  computeFormattingBarOpenedOffset,
  type MarkdownFormatAction,
} from './formatting';

export interface FormattingControlDefinition {
  readonly action: MarkdownFormatAction;
  readonly label: string;
  readonly hint: string;
  readonly icon: LucideIcon;
}

export const FORMATTING_CONTROLS: readonly FormattingControlDefinition[] = [
  {
    action: 'bold',
    label: 'Bold',
    hint: 'Wraps selected text in bold Markdown markers',
    icon: Bold,
  },
  {
    action: 'italic',
    label: 'Italic',
    hint: 'Wraps selected text in italic Markdown markers',
    icon: Italic,
  },
  {
    action: 'heading',
    label: 'Heading',
    hint: 'Toggles a level-two Markdown heading on the current line',
    icon: Heading2,
  },
  {
    action: 'bulletList',
    label: 'Bullet list',
    hint: 'Toggles a bulleted list prefix on selected lines',
    icon: List,
  },
  {
    action: 'checklist',
    label: 'Checklist',
    hint: 'Toggles a Markdown checklist item on selected lines',
    icon: ListTodo,
  },
  {
    action: 'code',
    label: 'Code',
    hint: 'Wraps selected text in inline code backticks',
    icon: Code,
  },
  {
    action: 'quote',
    label: 'Quote',
    hint: 'Toggles a Markdown block quote prefix on selected lines',
    icon: Quote,
  },
  {
    action: 'link',
    label: 'Link',
    hint: 'Inserts a Markdown link around selected text or at the cursor',
    icon: Link2,
  },
] as const;

export const MORE_FORMATTING_CONTROLS: readonly FormattingControlDefinition[] = [
  {
    action: 'numberedList',
    label: 'Numbered',
    hint: 'Toggles a numbered list prefix on selected lines',
    icon: ListOrdered,
  },
  {
    action: 'strikethrough',
    label: 'Strike',
    hint: 'Wraps selected text in strikethrough Markdown markers',
    icon: Strikethrough,
  },
  {
    action: 'codeBlock',
    label: 'Code block',
    hint: 'Wraps selected text in a fenced code block',
    icon: FileCode2,
  },
  {
    action: 'divider',
    label: 'Divider',
    hint: 'Inserts a Markdown horizontal rule',
    icon: Minus,
  },
] as const;

export const FORMATTING_BAR_HEIGHT = 44;
export const FORMATTING_BAR_COMPACT_HEIGHT = 40;

export interface FormattingBarProps {
  readonly onApplyFormat: (action: MarkdownFormatAction) => void;
  readonly onDismissKeyboard: () => void;
  readonly testID?: string;
}

/**
 * Native keyboard-attached Markdown formatting accessory bar built on
 * `KeyboardStickyView` from `react-native-keyboard-controller`.
 *
 * Tracks the software keyboard frame-by-frame on both iOS and Android across
 * upright phones (compensating for the bottom tab bar), sideways phones
 * (down to 320pt tall), and tablets (compensating for inset sheet margins).
 */
export function FormattingBar({
  onApplyFormat,
  onDismissKeyboard,
  testID = 'notes-formatting-bar',
}: FormattingBarProps) {
  const layout = useResponsiveLayout();
  const insets = useSafeAreaInsets();
  const keyboardVisible = useKeyboardState((state) => state.isVisible);
  const { theme } = useTheme();
  const { colors, radii, spacing, surfaceMetrics } = theme;
  const [moreOpen, setMoreOpen] = useState(false);

  const isCompact = layout.isCompactLandscape;
  const barHeight = isCompact
    ? FORMATTING_BAR_COMPACT_HEIGHT
    : FORMATTING_BAR_HEIGHT;
  const buttonSize = isCompact ? 34 : 36;
  const iconSize = isCompact ? 16 : 18;

  const openedOffset = computeFormattingBarOpenedOffset({
    navigationMode: layout.navigationMode,
    bottomSafeAreaInset: insets.bottom,
    workSurfaceMargin: surfaceMetrics.workSurfaceMargin,
  });

  // When closed (e.g. hardware keyboard attached) on sideways phone/tablet,
  // clear the home indicator; when the software keyboard is open, sit flush.
  const closedBottomPadding =
    keyboardVisible || layout.navigationMode === 'bottom-tabs'
      ? 0
      : insets.bottom;

  const handleFormatPress = (action: MarkdownFormatAction, closeMore = false) => {
    void Haptics.selectionAsync().catch(() => undefined);
    onApplyFormat(action);
    if (closeMore) {
      setMoreOpen(false);
    }
  };

  return (
    <KeyboardStickyView
      testID="notes-formatting-sticky-view"
      offset={{ closed: 0, opened: openedOffset }}
      style={styles.stickyHost}
    >
      {moreOpen ? (
        <View
          testID="notes-formatting-more-menu"
          accessibilityRole="menu"
          accessibilityLabel="More Markdown formatting controls"
          style={[
            styles.moreTray,
            {
              backgroundColor: colors.bgElevated,
              borderTopColor: colors.borderHairline,
            },
          ]}
        >
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            keyboardShouldPersistTaps="always"
            contentContainerStyle={[
              styles.actionsTrack,
              { paddingHorizontal: spacing.sm, gap: spacing.xs },
            ]}
          >
            {MORE_FORMATTING_CONTROLS.map((control) => {
              const Icon = control.icon;
              return (
                <Pressable
                  key={control.action}
                  testID={`format-btn-${control.action}`}
                  onPress={() => handleFormatPress(control.action, true)}
                  accessibilityRole="button"
                  accessibilityLabel={control.label}
                  accessibilityHint={control.hint}
                  style={({ pressed }) => [
                    styles.moreChip,
                    {
                      borderRadius: radii.sm,
                      backgroundColor: pressed ? colors.bgHover : 'transparent',
                    },
                  ]}
                >
                  <Icon size={iconSize} color={colors.textPrimary} strokeWidth={1.9} />
                </Pressable>
              );
            })}
          </ScrollView>
        </View>
      ) : null}

      <View
        testID={testID}
        accessibilityRole="toolbar"
        accessibilityLabel="Markdown formatting controls"
        style={[
          styles.bar,
          {
            backgroundColor: colors.bgElevated,
            borderTopColor: colors.borderHairline,
            paddingBottom: closedBottomPadding,
          },
        ]}
      >
        <View style={[styles.row, { minHeight: barHeight }]}>
          <ScrollView
            testID="notes-formatting-scroll"
            horizontal
            showsHorizontalScrollIndicator={false}
            keyboardShouldPersistTaps="always"
            contentContainerStyle={[
              styles.actionsTrack,
              {
                paddingHorizontal: spacing.sm,
                gap: isCompact ? spacing.xxs : spacing.xs,
              },
            ]}
          >
            {FORMATTING_CONTROLS.map((control) => {
              const Icon = control.icon;
              return (
                <Pressable
                  key={control.action}
                  testID={`format-btn-${control.action}`}
                  onPress={() => handleFormatPress(control.action)}
                  accessibilityRole="button"
                  accessibilityLabel={control.label}
                  accessibilityHint={control.hint}
                  style={({ pressed }) => [
                    styles.actionButton,
                    {
                      minWidth: buttonSize + 4,
                      minHeight: buttonSize,
                      borderRadius: radii.sm,
                      backgroundColor: pressed
                        ? colors.selectionBg
                        : 'transparent',
                    },
                  ]}
                >
                  {({ pressed }) => (
                    <Icon
                      size={iconSize}
                      color={pressed ? colors.accentText : colors.textPrimary}
                      strokeWidth={1.9}
                    />
                  )}
                </Pressable>
              );
            })}
          </ScrollView>

          <HairlineDivider orientation="vertical" style={styles.dismissDivider} />

          <View style={[styles.pinnedRightSlot, { paddingHorizontal: spacing.xs }]}>
            <Pressable
              testID="format-btn-more"
              onPress={() => setMoreOpen((prev) => !prev)}
              accessibilityRole="button"
              accessibilityLabel="More formatting tools"
              accessibilityState={{ expanded: moreOpen }}
              style={({ pressed }) => [
                styles.actionButton,
                {
                  minWidth: buttonSize + 2,
                  minHeight: buttonSize,
                  borderRadius: radii.sm,
                  backgroundColor:
                    moreOpen || pressed ? colors.selectionBg : 'transparent',
                },
              ]}
            >
              <Ellipsis
                size={iconSize}
                color={moreOpen ? colors.accentText : colors.textPrimary}
                strokeWidth={1.9}
              />
            </Pressable>

            <Pressable
              testID="format-btn-dismiss-keyboard"
              onPress={onDismissKeyboard}
              accessibilityRole="button"
              accessibilityLabel="Dismiss keyboard"
              accessibilityHint="Hides the keyboard and formatting bar"
              style={({ pressed }) => [
                styles.actionButton,
                {
                  minWidth: buttonSize + 2,
                  minHeight: buttonSize,
                  borderRadius: radii.sm,
                  backgroundColor: pressed ? colors.bgHover : 'transparent',
                },
              ]}
            >
              <ChevronDown
                size={iconSize + 2}
                color={colors.textSecondary}
                strokeWidth={2}
              />
            </Pressable>
          </View>
        </View>
      </View>

      {keyboardVisible ? (
        <View
          testID="notes-formatting-keyboard-skirt"
          pointerEvents="none"
          style={[styles.keyboardSkirt, { backgroundColor: colors.bgElevated }]}
        />
      ) : null}
    </KeyboardStickyView>
  );
}

const styles = StyleSheet.create({
  stickyHost: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    zIndex: 10,
  },
  bar: {
    borderTopWidth: 1,
  },
  moreTray: {
    borderTopWidth: 1,
    paddingVertical: 4,
  },
  moreChip: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    minWidth: 38,
    minHeight: 36,
    paddingHorizontal: 8,
    paddingVertical: 6,
  },
  keyboardSkirt: {
    position: 'absolute',
    left: 0,
    right: 0,
    top: '100%',
    height: 40,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  actionsTrack: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 3,
  },
  actionButton: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 6,
  },
  dismissDivider: {
    marginVertical: 8,
  },
  pinnedRightSlot: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
  },
});
