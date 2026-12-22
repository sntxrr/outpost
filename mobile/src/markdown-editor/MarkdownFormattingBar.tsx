import { markdownFormatBarCapabilities } from '@outpost/notes-editor-core';
import * as Haptics from 'expo-haptics';
import {
  AtSign,
  Bold,
  ChevronDown,
  Code,
  Highlighter,
  Italic,
  Link2,
  ListIndentDecrease,
  ListIndentIncrease,
  ListTodo,
  Minus,
  Paperclip,
  Strikethrough,
  Table2,
} from 'lucide-react-native';
import React, { useState } from 'react';
import {
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import {
  KeyboardStickyView,
  useKeyboardState,
} from 'react-native-keyboard-controller';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useResponsiveLayout } from '@/layout';
import { HairlineDivider } from '@/surfaces';
import { useTheme } from '@/theme';

import type {
  MarkdownEditorSurface,
  MarkdownFormatCommand,
  MarkdownFormatState,
} from './types';

export const MARKDOWN_BAR_HEIGHT = 44;
export const MARKDOWN_BAR_COMPACT_HEIGHT = 40;

interface TextStyleChoice {
  readonly command: MarkdownFormatCommand;
  readonly label: string;
  readonly active: (state: MarkdownFormatState) => boolean;
}

const TEXT_STYLE_CHOICES: readonly TextStyleChoice[] = [
  { command: 'title', label: 'Title', active: (s) => s.block === 'title' },
  { command: 'heading', label: 'Heading', active: (s) => s.block === 'heading' },
  { command: 'subheading', label: 'Subheading', active: (s) => s.block === 'subheading' },
  { command: 'body', label: 'Body', active: (s) => s.block === 'body' },
  { command: 'bullets', label: 'Bullets', active: (s) => s.block === 'bullets' },
  { command: 'numbers', label: 'Numbered', active: (s) => s.block === 'numbers' },
  { command: 'quote', label: 'Quote', active: (s) => s.block === 'quote' },
  { command: 'codeBlock', label: 'Code block', active: (s) => s.block === 'code' },
] as const;

export interface MarkdownFormattingBarProps {
  readonly surface?: MarkdownEditorSurface;
  readonly formatState: MarkdownFormatState;
  readonly onCommand: (command: MarkdownFormatCommand) => void;
  readonly onOpenItemLink?: () => void;
  readonly onAttach?: () => void;
  readonly onDismissKeyboard: () => void;
  readonly openedOffset?: number;
  /**
   * Whether to pad the bottom of the resting bar with `insets.bottom` when the
   * keyboard is closed. Set `false` when an ancestor (such as `BottomTabBar`,
   * `OverlayDetailHost`, or `SafeAreaView`) already accounts for the bottom
   * safe area so the bar does not render double-height.
   */
  readonly applyBottomSafeArea?: boolean;
  /** Optional banner or notice rendered directly above the formatting bar inside `<KeyboardStickyView>`. */
  readonly topSlot?: React.ReactNode;
  readonly testID?: string;
}

/**
 * Native React Native `<KeyboardStickyView>` formatting bar driving the Expo
 * `"use dom"` CodeMirror 6 editor (`MarkdownEditorDom`).
 *
 * Driven by `@outpost/notes-editor-core`'s `markdownFormatBarCapabilities(surface)`:
 * - Every surface (`note`, `drive`, `scratchpad`, `workbench`, `task`) exposes
 *   Text Style (`Aa`), Bold, Italic, Checklist, Indent, Outdent, Link, Table,
 *   Horizontal Rule, and Dismiss keyboard.
 * - `@` Item Link is enabled on Notes, Drive `.md`, Scratchpad, and Workbench,
 *   and omitted on `task` (which keeps ADR-0030's Contacts-only `@`).
 * - Paperclip Attach is restricted strictly to file-backed `note` and `drive`
 *   surfaces (when the screen supplies `onAttach`).
 *
 * There are no Undo, Redo or Emoji buttons: the keyboard's own undo (shake or
 * three-finger swipe on iOS) covers undo, and `:emoji:` shortcodes still work
 * from any keyboard.
 */
export function MarkdownFormattingBar({
  surface = 'task',
  formatState,
  onCommand,
  onOpenItemLink,
  onAttach,
  onDismissKeyboard,
  openedOffset = 0,
  applyBottomSafeArea = true,
  topSlot,
  testID = 'markdown-formatting-bar',
}: MarkdownFormattingBarProps) {
  const layout = useResponsiveLayout();
  const insets = useSafeAreaInsets();
  const keyboardVisible = useKeyboardState((state) => state.isVisible);
  const keyboardHeight = useKeyboardState((state) => state.height);
  const { theme } = useTheme();
  const { colors, radii, spacing, typography } = theme;

  const [textStyleOpen, setTextStyleOpen] = useState(false);
  const isCompact = layout.isCompactLandscape;
  const barHeight = isCompact ? MARKDOWN_BAR_COMPACT_HEIGHT : MARKDOWN_BAR_HEIGHT;
  const buttonSize = isCompact ? 34 : 36;
  const iconSize = isCompact ? 16 : 18;
  const closedBottomPadding = keyboardVisible || !applyBottomSafeArea ? 0 : insets.bottom;
  const effectiveOpenedOffset =
    keyboardVisible && keyboardHeight > 0
      ? Math.min(openedOffset, keyboardHeight)
      : openedOffset;
  // Seals the bottom seam behind the software keyboard whenever the bar is
  // riding on top of a keyboard taller than the bottom chrome: 40pt on iOS
  // tucks behind iOS 26's rounded top corners, and 8dp on Android prevents
  // sub-pixel text slivers from peeking between the bar and the keyboard.
  const showKeyboardSkirt =
    keyboardVisible && (keyboardHeight === 0 || keyboardHeight > openedOffset);
  const keyboardSkirtHeight = Platform.OS === 'ios' ? 40 : 8;
  const capabilities = markdownFormatBarCapabilities(surface);
  const showAttach = capabilities.attach && Boolean(onAttach);

  const runCommand = (
    command: MarkdownFormatCommand,
    disabled = false,
    closeTrays = false,
  ) => {
    if (disabled || formatState.readOnly) return;
    void Haptics.selectionAsync().catch(() => undefined);
    onCommand(command);
    if (closeTrays) {
      setTextStyleOpen(false);
    }
  };

  const handleToggleTextStyle = () => {
    setTextStyleOpen((prev) => !prev);
  };

  return (
    <KeyboardStickyView
      testID="markdown-formatting-sticky-view"
      offset={{ closed: 0, opened: effectiveOpenedOffset }}
      style={styles.stickyHost}
    >
      {topSlot}
      {textStyleOpen ? (
        <View
          testID="md-text-style-tray"
          accessibilityRole="menu"
          accessibilityLabel="Text styles"
          style={[
            styles.tray,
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
            {TEXT_STYLE_CHOICES.map((choice) => {
              const active = choice.active(formatState);
              return (
                <Pressable
                  key={choice.command}
                  testID={`md-style-${choice.command}`}
                  onPress={() => runCommand(choice.command, false, true)}
                  accessibilityRole="button"
                  accessibilityLabel={choice.label}
                  accessibilityState={{ selected: active }}
                  style={({ pressed }) => [
                    styles.styleChip,
                    {
                      borderRadius: radii.sm,
                      backgroundColor:
                        active || pressed ? colors.selectionBg : colors.bgSubtle,
                      borderColor: active ? colors.selectionBorder : colors.borderHairline,
                    },
                  ]}
                >
                  <Text
                    style={[
                      typography.caption,
                      {
                        color: active ? colors.accentText : colors.textPrimary,
                        fontWeight: active ? '600' : '500',
                      },
                    ]}
                  >
                    {choice.label}
                  </Text>
                </Pressable>
              );
            })}

            <HairlineDivider orientation="vertical" style={styles.trayDivider} />

            <Pressable
              testID="md-style-strike"
              onPress={() => runCommand('strike', false, true)}
              accessibilityRole="button"
              accessibilityLabel="Strikethrough"
              accessibilityState={{ selected: formatState.strike }}
              style={({ pressed }) => [
                styles.iconChip,
                {
                  borderRadius: radii.sm,
                  backgroundColor:
                    formatState.strike || pressed ? colors.selectionBg : 'transparent',
                },
              ]}
            >
              <Strikethrough
                size={iconSize}
                color={formatState.strike ? colors.accentText : colors.textPrimary}
                strokeWidth={1.9}
              />
            </Pressable>

            <Pressable
              testID="md-style-highlight"
              onPress={() => runCommand('highlight', false, true)}
              accessibilityRole="button"
              accessibilityLabel="Highlight"
              accessibilityState={{ selected: formatState.highlight }}
              style={({ pressed }) => [
                styles.iconChip,
                {
                  borderRadius: radii.sm,
                  backgroundColor:
                    formatState.highlight || pressed ? colors.selectionBg : 'transparent',
                },
              ]}
            >
              <Highlighter
                size={iconSize}
                color={formatState.highlight ? colors.accentText : colors.textPrimary}
                strokeWidth={1.9}
              />
            </Pressable>

            <Pressable
              testID="md-style-inlineCode"
              onPress={() => runCommand('inlineCode', false, true)}
              accessibilityRole="button"
              accessibilityLabel="Inline code"
              accessibilityState={{ selected: formatState.code }}
              style={({ pressed }) => [
                styles.iconChip,
                {
                  borderRadius: radii.sm,
                  backgroundColor:
                    formatState.code || pressed ? colors.selectionBg : 'transparent',
                },
              ]}
            >
              <Code
                size={iconSize}
                color={formatState.code ? colors.accentText : colors.textPrimary}
                strokeWidth={1.9}
              />
            </Pressable>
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
            testID="markdown-formatting-scroll"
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
            {/* Text Style (Aa) */}
            <Pressable
              testID="md-tool-textStyle"
              disabled={formatState.readOnly}
              onPress={handleToggleTextStyle}
              accessibilityRole="button"
              accessibilityLabel="Text style"
              accessibilityState={{ expanded: textStyleOpen, disabled: formatState.readOnly }}
              style={({ pressed }) => [
                styles.actionButton,
                {
                  minWidth: buttonSize + 6,
                  minHeight: buttonSize,
                  borderRadius: radii.sm,
                  backgroundColor:
                    textStyleOpen || formatState.block !== 'body' || pressed
                      ? colors.selectionBg
                      : 'transparent',
                },
              ]}
            >
              <Text
                style={[
                  styles.textStyleGlyph,
                  {
                    color:
                      textStyleOpen || formatState.block !== 'body'
                        ? colors.accentText
                        : colors.textPrimary,
                  },
                ]}
              >
                Aa
              </Text>
            </Pressable>

            {/* Bold */}
            <Pressable
              testID="md-tool-bold"
              disabled={formatState.readOnly}
              onPress={() => runCommand('bold')}
              accessibilityRole="button"
              accessibilityLabel="Bold"
              accessibilityState={{ selected: formatState.bold, disabled: formatState.readOnly }}
              style={({ pressed }) => [
                styles.actionButton,
                {
                  minWidth: buttonSize + 4,
                  minHeight: buttonSize,
                  borderRadius: radii.sm,
                  backgroundColor:
                    formatState.bold || pressed ? colors.selectionBg : 'transparent',
                },
              ]}
            >
              <Bold
                size={iconSize}
                color={formatState.bold ? colors.accentText : colors.textPrimary}
                strokeWidth={2.1}
              />
            </Pressable>

            {/* Italic */}
            <Pressable
              testID="md-tool-italic"
              disabled={formatState.readOnly}
              onPress={() => runCommand('italic')}
              accessibilityRole="button"
              accessibilityLabel="Italic"
              accessibilityState={{ selected: formatState.italic, disabled: formatState.readOnly }}
              style={({ pressed }) => [
                styles.actionButton,
                {
                  minWidth: buttonSize + 4,
                  minHeight: buttonSize,
                  borderRadius: radii.sm,
                  backgroundColor:
                    formatState.italic || pressed ? colors.selectionBg : 'transparent',
                },
              ]}
            >
              <Italic
                size={iconSize}
                color={formatState.italic ? colors.accentText : colors.textPrimary}
                strokeWidth={2}
              />
            </Pressable>

            {/* Checklist */}
            <Pressable
              testID="md-tool-checklist"
              disabled={formatState.readOnly}
              onPress={() => runCommand('checklist')}
              accessibilityRole="button"
              accessibilityLabel="Checklist"
              accessibilityState={{
                selected: formatState.block === 'checklist',
                disabled: formatState.readOnly,
              }}
              style={({ pressed }) => [
                styles.actionButton,
                {
                  minWidth: buttonSize + 4,
                  minHeight: buttonSize,
                  borderRadius: radii.sm,
                  backgroundColor:
                    formatState.block === 'checklist' || pressed
                      ? colors.selectionBg
                      : 'transparent',
                },
              ]}
            >
              <ListTodo
                size={iconSize}
                color={
                  formatState.block === 'checklist'
                    ? colors.accentText
                    : colors.textPrimary
                }
                strokeWidth={1.9}
              />
            </Pressable>

            {/* Indent */}
            <Pressable
              testID="md-tool-indent"
              disabled={formatState.readOnly || !formatState.canIndent}
              onPress={() => runCommand('indent', !formatState.canIndent)}
              accessibilityRole="button"
              accessibilityLabel="Indent"
              accessibilityState={{
                disabled: formatState.readOnly || !formatState.canIndent,
              }}
              style={({ pressed }) => [
                styles.actionButton,
                {
                  minWidth: buttonSize + 4,
                  minHeight: buttonSize,
                  borderRadius: radii.sm,
                  opacity: formatState.canIndent && !formatState.readOnly ? 1 : 0.4,
                  backgroundColor: pressed ? colors.selectionBg : 'transparent',
                },
              ]}
            >
              <ListIndentIncrease
                size={iconSize}
                color={colors.textPrimary}
                strokeWidth={1.9}
              />
            </Pressable>

            {/* Outdent */}
            <Pressable
              testID="md-tool-outdent"
              disabled={formatState.readOnly || !formatState.canOutdent}
              onPress={() => runCommand('outdent', !formatState.canOutdent)}
              accessibilityRole="button"
              accessibilityLabel="Outdent"
              accessibilityState={{
                disabled: formatState.readOnly || !formatState.canOutdent,
              }}
              style={({ pressed }) => [
                styles.actionButton,
                {
                  minWidth: buttonSize + 4,
                  minHeight: buttonSize,
                  borderRadius: radii.sm,
                  opacity: formatState.canOutdent && !formatState.readOnly ? 1 : 0.4,
                  backgroundColor: pressed ? colors.selectionBg : 'transparent',
                },
              ]}
            >
              <ListIndentDecrease
                size={iconSize}
                color={colors.textPrimary}
                strokeWidth={1.9}
              />
            </Pressable>

            {/* Link */}
            <Pressable
              testID="md-tool-link"
              disabled={formatState.readOnly}
              onPress={() => runCommand('link')}
              accessibilityRole="button"
              accessibilityLabel="Link"
              accessibilityState={{ disabled: formatState.readOnly }}
              style={({ pressed }) => [
                styles.actionButton,
                {
                  minWidth: buttonSize + 4,
                  minHeight: buttonSize,
                  borderRadius: radii.sm,
                  backgroundColor: pressed ? colors.selectionBg : 'transparent',
                },
              ]}
            >
              <Link2 size={iconSize} color={colors.textPrimary} strokeWidth={1.9} />
            </Pressable>

            {/* @ Item Link (Notes, Drive .md, Scratchpad, Workbench; off on Task per ADR-0030) */}
            {capabilities.insertItemLink ? (
              <Pressable
                testID="md-tool-itemLink"
                disabled={formatState.readOnly}
                onPress={() => {
                  void Haptics.selectionAsync().catch(() => undefined);
                  onOpenItemLink?.();
                }}
                accessibilityRole="button"
                accessibilityLabel="Item link"
                style={({ pressed }) => [
                  styles.actionButton,
                  {
                    minWidth: buttonSize + 4,
                    minHeight: buttonSize,
                    borderRadius: radii.sm,
                    backgroundColor: pressed ? colors.selectionBg : 'transparent',
                  },
                ]}
              >
                <AtSign size={iconSize} color={colors.textPrimary} strokeWidth={1.9} />
              </Pressable>
            ) : null}

            {/* Attach (file-backed Notes and Drive .md only) */}
            {showAttach ? (
              <Pressable
                testID="md-tool-attach"
                disabled={formatState.readOnly}
                onPress={() => {
                  void Haptics.selectionAsync().catch(() => undefined);
                  onAttach?.();
                }}
                accessibilityRole="button"
                accessibilityLabel="Attach file"
                style={({ pressed }) => [
                  styles.actionButton,
                  {
                    minWidth: buttonSize + 4,
                    minHeight: buttonSize,
                    borderRadius: radii.sm,
                    backgroundColor: pressed ? colors.selectionBg : 'transparent',
                  },
                ]}
              >
                <Paperclip size={iconSize} color={colors.textPrimary} strokeWidth={1.9} />
              </Pressable>
            ) : null}

            {/* Table (all Markdown surfaces) */}
            {capabilities.insertTable ? (
              <Pressable
                testID="md-tool-table"
                disabled={formatState.readOnly}
                onPress={() => runCommand('table')}
                accessibilityRole="button"
                accessibilityLabel="Insert table"
                style={({ pressed }) => [
                  styles.actionButton,
                  {
                    minWidth: buttonSize + 4,
                    minHeight: buttonSize,
                    borderRadius: radii.sm,
                    backgroundColor: pressed ? colors.selectionBg : 'transparent',
                  },
                ]}
              >
                <Table2 size={iconSize} color={colors.textPrimary} strokeWidth={1.9} />
              </Pressable>
            ) : null}

            {/* Horizontal rule (all Markdown surfaces) */}
            {capabilities.insertHorizontalRule ? (
              <Pressable
                testID="md-tool-horizontalRule"
                disabled={formatState.readOnly}
                onPress={() => runCommand('horizontalRule')}
                accessibilityRole="button"
                accessibilityLabel="Horizontal rule"
                style={({ pressed }) => [
                  styles.actionButton,
                  {
                    minWidth: buttonSize + 4,
                    minHeight: buttonSize,
                    borderRadius: radii.sm,
                    backgroundColor: pressed ? colors.selectionBg : 'transparent',
                  },
                ]}
              >
                <Minus size={iconSize} color={colors.textPrimary} strokeWidth={1.9} />
              </Pressable>
            ) : null}

          </ScrollView>

          <HairlineDivider orientation="vertical" style={styles.dismissDivider} />

          <View style={[styles.pinnedRightSlot, { paddingHorizontal: spacing.xs }]}>
            <Pressable
              testID="md-tool-dismiss-keyboard"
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

      {showKeyboardSkirt ? (
        <View
          testID="markdown-formatting-keyboard-skirt"
          pointerEvents="none"
          style={[
            styles.keyboardSkirt,
            { backgroundColor: colors.bgElevated, height: keyboardSkirtHeight },
          ]}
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
  tray: {
    borderTopWidth: 1,
    paddingVertical: 6,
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
  textStyleGlyph: {
    fontSize: 15,
    fontWeight: '600',
    letterSpacing: -0.3,
  },
  styleChip: {
    borderWidth: 1,
    minHeight: 34,
    paddingHorizontal: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  iconChip: {
    minWidth: 36,
    minHeight: 34,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 6,
  },
  trayDivider: {
    marginVertical: 4,
    height: 22,
  },
  dismissDivider: {
    marginVertical: 8,
  },
  pinnedRightSlot: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  keyboardSkirt: {
    position: 'absolute',
    left: 0,
    right: 0,
    top: '100%',
    height: 40,
  },
});
