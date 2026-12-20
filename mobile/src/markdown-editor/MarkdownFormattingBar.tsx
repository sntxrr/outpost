import {
  searchEmojis,
  type EmojiDataset,
  type EmojiEntry,
} from '@outpost/notes-editor-core/emoji';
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
  Redo2,
  Smile,
  Strikethrough,
  Table2,
  Undo2,
  X,
} from 'lucide-react-native';
import React, { useMemo, useState } from 'react';
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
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

import { getMobileEmojiDataset } from './emoji-loader';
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

const QUICK_EMOJI_HEXCODES: readonly string[] = [
  '1F680', // 🚀
  '2705',  // ✅
  '1F525', // 🔥
  '1F44D', // 👍
  '2764',  // ❤️
  '1F389', // 🎉
  '1F4A1', // 💡
  '1F4C5', // 📅
  '1F4DD', // 📝
  '1F440', // 👀
  '26A0',  // ⚠️
  '1F3AF', // 🎯
  '1F64F', // 🙏
  '1F60A', // 😊
  '1F914', // 🤔
  '2B50',  // ⭐
];

export interface MarkdownFormattingBarProps {
  readonly surface?: MarkdownEditorSurface;
  readonly formatState: MarkdownFormatState;
  readonly onCommand: (command: MarkdownFormatCommand) => void;
  readonly onInsertEmoji?: (emoji: string) => void;
  readonly onOpenItemLink?: () => void;
  readonly onAttach?: () => void;
  readonly onDismissKeyboard: () => void;
  readonly openedOffset?: number;
  readonly testID?: string;
}

/**
 * Native React Native `<KeyboardStickyView>` formatting bar driving the Expo
 * `"use dom"` CodeMirror 6 editor (`MarkdownEditorDom`).
 *
 * - On `surface="task"` (Wave 2): Text Style (`Aa`), Bold, Italic, Checklist,
 *   Indent, Outdent, Link, Emoji, Undo, Redo, and Dismiss keyboard — hiding
 *   `@` Item Link, Attach, Table, and Horizontal Rule.
 * - On `surface="note" | "scratchpad"` (Wave 3): also reveals `@` Item Link,
 *   Attach, Table, and Horizontal Rule.
 */
export function MarkdownFormattingBar({
  surface = 'task',
  formatState,
  onCommand,
  onInsertEmoji,
  onOpenItemLink,
  onAttach,
  onDismissKeyboard,
  openedOffset = 0,
  testID = 'markdown-formatting-bar',
}: MarkdownFormattingBarProps) {
  const layout = useResponsiveLayout();
  const insets = useSafeAreaInsets();
  const keyboardVisible = useKeyboardState((state) => state.isVisible);
  const { theme } = useTheme();
  const { colors, radii, spacing, typography } = theme;

  const [textStyleOpen, setTextStyleOpen] = useState(false);
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [emojiQuery, setEmojiQuery] = useState('');
  const emojiDataset = useMemo<EmojiDataset | null>(
    () => (emojiOpen ? getMobileEmojiDataset() : null),
    [emojiOpen],
  );

  const displayedEmojis = useMemo<readonly EmojiEntry[]>(() => {
    if (!emojiDataset) return [];
    const trimmed = emojiQuery.trim();
    if (trimmed) {
      return searchEmojis(emojiDataset, trimmed, { limit: 24 });
    }
    const quick: EmojiEntry[] = [];
    for (const hex of QUICK_EMOJI_HEXCODES) {
      const found =
        emojiDataset.byHexcode.get(hex) ??
        emojiDataset.byHexcode.get(`${hex}-FE0F`);
      if (found) quick.push(found);
    }
    if (quick.length > 0) return quick;
    return emojiDataset.entries.slice(0, 24);
  }, [emojiDataset, emojiQuery]);

  const isCompact = layout.isCompactLandscape;
  const barHeight = isCompact ? MARKDOWN_BAR_COMPACT_HEIGHT : MARKDOWN_BAR_HEIGHT;
  const buttonSize = isCompact ? 34 : 36;
  const iconSize = isCompact ? 16 : 18;
  const closedBottomPadding = keyboardVisible ? 0 : insets.bottom;
  const showWave3Tools = surface !== 'task';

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
      setEmojiOpen(false);
    }
  };

  const handleToggleTextStyle = () => {
    setEmojiOpen(false);
    setTextStyleOpen((prev) => !prev);
  };

  const handleToggleEmoji = () => {
    setTextStyleOpen(false);
    setEmojiOpen((prev) => !prev);
  };

  const handlePickEmoji = (emoji: string) => {
    void Haptics.selectionAsync().catch(() => undefined);
    onInsertEmoji?.(emoji);
    setEmojiOpen(false);
    setEmojiQuery('');
  };

  return (
    <KeyboardStickyView
      testID="markdown-formatting-sticky-view"
      offset={{ closed: 0, opened: openedOffset }}
      style={styles.stickyHost}
    >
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

      {emojiOpen ? (
        <View
          testID="md-emoji-tray"
          accessibilityLabel="Emoji picker"
          style={[
            styles.tray,
            {
              backgroundColor: colors.bgElevated,
              borderTopColor: colors.borderHairline,
              paddingHorizontal: spacing.sm,
              paddingVertical: spacing.xs,
              gap: spacing.xs,
            },
          ]}
        >
          <View
            style={[
              styles.emojiSearchRow,
              {
                backgroundColor: colors.bgSubtle,
                borderColor: colors.borderHairline,
                borderRadius: radii.sm,
              },
            ]}
          >
            <TextInput
              testID="md-emoji-search-input"
              value={emojiQuery}
              onChangeText={setEmojiQuery}
              placeholder="Search emoji…"
              placeholderTextColor={colors.textMuted}
              autoCapitalize="none"
              autoCorrect={false}
              style={[
                styles.emojiSearchInput,
                { color: colors.textPrimary },
              ]}
            />
            {emojiQuery ? (
              <Pressable
                testID="md-emoji-search-clear"
                onPress={() => setEmojiQuery('')}
                accessibilityRole="button"
                accessibilityLabel="Clear emoji search"
                style={styles.emojiClearButton}
              >
                <X size={14} color={colors.textMuted} />
              </Pressable>
            ) : null}
          </View>

          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            keyboardShouldPersistTaps="always"
            contentContainerStyle={[styles.emojiStrip, { gap: spacing.xxs }]}
          >
            {displayedEmojis.map((entry) => (
              <Pressable
                key={entry.hexcode}
                testID={`md-emoji-option-${entry.hexcode}`}
                onPress={() => handlePickEmoji(entry.unicode)}
                accessibilityRole="button"
                accessibilityLabel={entry.label}
                style={({ pressed }) => [
                  styles.emojiCell,
                  {
                    borderRadius: radii.sm,
                    backgroundColor: pressed ? colors.bgHover : 'transparent',
                  },
                ]}
              >
                <Text style={styles.emojiGlyph}>{entry.unicode}</Text>
              </Pressable>
            ))}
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

            {/* Emoji */}
            <Pressable
              testID="md-tool-emoji"
              disabled={formatState.readOnly}
              onPress={handleToggleEmoji}
              accessibilityRole="button"
              accessibilityLabel="Emoji"
              accessibilityState={{ expanded: emojiOpen, disabled: formatState.readOnly }}
              style={({ pressed }) => [
                styles.actionButton,
                {
                  minWidth: buttonSize + 4,
                  minHeight: buttonSize,
                  borderRadius: radii.sm,
                  backgroundColor:
                    emojiOpen || pressed ? colors.selectionBg : 'transparent',
                },
              ]}
            >
              <Smile
                size={iconSize}
                color={emojiOpen ? colors.accentText : colors.textPrimary}
                strokeWidth={1.9}
              />
            </Pressable>

            {/* Wave 3-only surfaces (`note`, `scratchpad`): @ Item Link, Attach, Table, HR */}
            {showWave3Tools ? (
              <>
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
              </>
            ) : null}

            {/* Undo */}
            <Pressable
              testID="md-tool-undo"
              disabled={formatState.readOnly || !formatState.canUndo}
              onPress={() => runCommand('undo', !formatState.canUndo)}
              accessibilityRole="button"
              accessibilityLabel="Undo"
              accessibilityState={{
                disabled: formatState.readOnly || !formatState.canUndo,
              }}
              style={({ pressed }) => [
                styles.actionButton,
                {
                  minWidth: buttonSize + 4,
                  minHeight: buttonSize,
                  borderRadius: radii.sm,
                  opacity: formatState.canUndo && !formatState.readOnly ? 1 : 0.4,
                  backgroundColor: pressed ? colors.selectionBg : 'transparent',
                },
              ]}
            >
              <Undo2 size={iconSize} color={colors.textPrimary} strokeWidth={1.9} />
            </Pressable>

            {/* Redo */}
            <Pressable
              testID="md-tool-redo"
              disabled={formatState.readOnly || !formatState.canRedo}
              onPress={() => runCommand('redo', !formatState.canRedo)}
              accessibilityRole="button"
              accessibilityLabel="Redo"
              accessibilityState={{
                disabled: formatState.readOnly || !formatState.canRedo,
              }}
              style={({ pressed }) => [
                styles.actionButton,
                {
                  minWidth: buttonSize + 4,
                  minHeight: buttonSize,
                  borderRadius: radii.sm,
                  opacity: formatState.canRedo && !formatState.readOnly ? 1 : 0.4,
                  backgroundColor: pressed ? colors.selectionBg : 'transparent',
                },
              ]}
            >
              <Redo2 size={iconSize} color={colors.textPrimary} strokeWidth={1.9} />
            </Pressable>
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

      {keyboardVisible ? (
        <View
          testID="markdown-formatting-keyboard-skirt"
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
  emojiSearchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: 1,
    paddingHorizontal: 8,
    minHeight: 34,
  },
  emojiSearchInput: {
    flex: 1,
    fontSize: 14,
    paddingVertical: 4,
  },
  emojiClearButton: {
    padding: 4,
  },
  emojiStrip: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  emojiCell: {
    minWidth: 44,
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  emojiGlyph: {
    fontSize: 22,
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
