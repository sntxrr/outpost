import {
  INLINE_IMAGE_PRESETS,
  activePresetForWidth,
  isPresetDisabled,
  targetImageDimensions,
  type InlineImageSizePreset,
} from '@outpost/mail-composer-core';
import * as Haptics from 'expo-haptics';
import {
  Bold,
  Check,
  ChevronDown,
  Code,
  Ellipsis,
  Heading,
  ImagePlus,
  Italic,
  Link2,
  List,
  ListIndentDecrease,
  ListIndentIncrease,
  ListOrdered,
  Paperclip,
  PenLine,
  Quote,
  Strikethrough,
  Trash2,
  Underline,
  X,
  type LucideIcon,
} from 'lucide-react-native';
import React, { useState } from 'react';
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

import type {
  ComposerFormatCommand,
  ComposerToolbarState,
  SelectedComposerImage,
} from './types';

export const COMPOSER_TOOLBAR_HEIGHT = 44;
export const COMPOSER_TOOLBAR_COMPACT_HEIGHT = 40;

interface FormatControlDef {
  readonly command: ComposerFormatCommand;
  readonly label: string;
  readonly icon: LucideIcon;
  readonly isActive: (state: ComposerToolbarState) => boolean;
  readonly isDisabled?: (state: ComposerToolbarState) => boolean;
}

interface HeadingChoiceDef {
  readonly level: 0 | 1 | 2 | 3 | 4;
  readonly command: ComposerFormatCommand;
  readonly label: string;
  readonly shortLabel: string;
}

const HEADING_CHOICES: readonly HeadingChoiceDef[] = [
  { level: 0, command: 'paragraph', label: 'Normal', shortLabel: 'Normal' },
  { level: 1, command: 'heading1', label: 'Heading 1', shortLabel: 'H1' },
  { level: 2, command: 'heading2', label: 'Heading 2', shortLabel: 'H2' },
  { level: 3, command: 'heading3', label: 'Heading 3', shortLabel: 'H3' },
  { level: 4, command: 'heading4', label: 'Heading 4', shortLabel: 'H4' },
] as const;

const MORE_FORMAT_CONTROLS: readonly FormatControlDef[] = [
  {
    command: 'underline',
    label: 'Underline',
    icon: Underline,
    isActive: (state) => state.underline,
  },
  {
    command: 'strike',
    label: 'Strike',
    icon: Strikethrough,
    isActive: (state) => state.strike,
  },
  {
    command: 'orderedList',
    label: 'Numbered',
    icon: ListOrdered,
    isActive: (state) => state.orderedList,
  },
  {
    command: 'indent',
    label: 'Indent',
    icon: ListIndentIncrease,
    isActive: () => false,
    isDisabled: (state) => !state.canIndent,
  },
  {
    command: 'outdent',
    label: 'Outdent',
    icon: ListIndentDecrease,
    isActive: () => false,
    isDisabled: (state) => !state.canOutdent,
  },
  {
    command: 'blockquote',
    label: 'Quote',
    icon: Quote,
    isActive: (state) => state.blockquote,
  },
  {
    command: 'code',
    label: 'Code',
    icon: Code,
    isActive: (state) => state.code,
  },
] as const;

export interface ComposerToolbarProps {
  readonly toolbarState: ComposerToolbarState;
  readonly selectedImage: SelectedComposerImage | null;
  readonly onCommand: (command: ComposerFormatCommand) => void;
  readonly onSetLink: (href: string) => void;
  readonly onInsertPhoto?: () => void;
  readonly onAttach?: () => void;
  readonly onPickSignature?: () => void;
  readonly onDismissKeyboard: () => void;
  readonly onSelectImageWidth: (width: number | null, preset: InlineImageSizePreset) => void;
  readonly onUpdateImageAlt: (alt: string) => void;
  readonly onRemoveImage: () => void;
  readonly onClearImageSelection: () => void;
  readonly openedOffset?: number;
  readonly testID?: string;
}

/**
 * Native React Native `<KeyboardStickyView>` formatting & inline-image resize
 * toolbar driving Tiptap inside `ComposeEditorDom` via `useDOMImperativeHandle`.
 *
 * - Keeps WebView focus steady via non-TextInput `<Pressable>` buttons and
 *   `keyboardShouldPersistTaps="always"`.
 * - Swaps smoothly into a contextual inline-image resize bar whenever a user
 *   taps an inline `cid:` image (`NodeSelection`), disabling presets wider than
 *   the image's natural width so Compose never upscales.
 */
export function ComposerToolbar({
  toolbarState,
  selectedImage,
  onCommand,
  onSetLink,
  onInsertPhoto,
  onAttach,
  onPickSignature,
  onDismissKeyboard,
  onSelectImageWidth,
  onUpdateImageAlt,
  onRemoveImage,
  onClearImageSelection,
  openedOffset = 0,
  testID = 'composer-formatting-toolbar',
}: ComposerToolbarProps) {
  const layout = useResponsiveLayout();
  const insets = useSafeAreaInsets();
  const keyboardVisible = useKeyboardState((state) => state.isVisible);
  const { theme } = useTheme();
  const { colors, radii, spacing, typography } = theme;

  const [linkOpen, setLinkOpen] = useState(false);
  const [linkDraft, setLinkDraft] = useState('');
  const [headingOpen, setHeadingOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [altOpenForSrc, setAltOpenForSrc] = useState<string | null>(null);
  const [altDraft, setAltDraft] = useState('');

  const altOpen = Boolean(selectedImage && altOpenForSrc === selectedImage.src);

  const isCompact = layout.isCompactLandscape;
  const barHeight = isCompact ? COMPOSER_TOOLBAR_COMPACT_HEIGHT : COMPOSER_TOOLBAR_HEIGHT;
  const buttonSize = isCompact ? 34 : 36;
  const iconSize = isCompact ? 16 : 18;
  const closedBottomPadding = keyboardVisible ? 0 : insets.bottom;
  const inList = toolbarState.bulletList || toolbarState.orderedList;

  const handleCommandPress = (
    command: ComposerFormatCommand,
    disabled: boolean,
    closePopups = false,
  ) => {
    if (disabled) return;
    void Haptics.selectionAsync().catch(() => undefined);
    onCommand(command);
    if (closePopups) {
      setHeadingOpen(false);
      setMoreOpen(false);
    }
  };

  const handleApplyLink = () => {
    const trimmed = linkDraft.trim();
    if (trimmed) {
      onSetLink(trimmed);
    }
    setLinkDraft('');
    setLinkOpen(false);
  };

  const handleSaveAlt = () => {
    onUpdateImageAlt(altDraft.trim());
    setAltOpenForSrc(null);
  };

  const activeImagePreset = selectedImage ? activePresetForWidth(selectedImage.width) : null;
  const imageDims = selectedImage
    ? targetImageDimensions(
        selectedImage.width,
        selectedImage.naturalWidth,
        selectedImage.naturalHeight,
      )
    : null;

  return (
    <KeyboardStickyView
      testID="composer-formatting-sticky-view"
      offset={{ closed: 0, opened: openedOffset }}
      style={styles.stickyHost}
    >
      {selectedImage && altOpen ? (
        <View
          testID="composer-image-alt-tray"
          style={[
            styles.inputTray,
            {
              backgroundColor: colors.bgElevated,
              borderTopColor: colors.borderHairline,
              paddingHorizontal: spacing.sm,
              gap: spacing.xs,
            },
          ]}
        >
          <TextInput
            testID="composer-image-alt-input"
            value={altDraft}
            onChangeText={setAltDraft}
            placeholder="Describe this image (alt text)"
            placeholderTextColor={colors.textMuted}
            returnKeyType="done"
            onSubmitEditing={handleSaveAlt}
            style={[
              styles.trayInput,
              typography.secondary,
              {
                color: colors.textPrimary,
                backgroundColor: colors.bgSubtle,
                borderColor: colors.borderHairline,
                borderRadius: radii.sm,
              },
            ]}
          />
          <Pressable
            testID="composer-image-alt-save"
            onPress={handleSaveAlt}
            accessibilityRole="button"
            accessibilityLabel="Save alt text"
            style={[
              styles.trayApplyButton,
              { backgroundColor: colors.accent, borderRadius: radii.sm },
            ]}
          >
            <Check size={16} color="#FFFFFF" strokeWidth={2.2} />
          </Pressable>
          <Pressable
            testID="composer-image-alt-cancel"
            onPress={() => setAltOpenForSrc(null)}
            accessibilityRole="button"
            accessibilityLabel="Cancel alt edit"
            style={[styles.actionButton, { minWidth: 32, minHeight: 32 }]}
          >
            <X size={16} color={colors.textSecondary} strokeWidth={2} />
          </Pressable>
        </View>
      ) : null}

      {!selectedImage && headingOpen ? (
        <View
          testID="composer-heading-picker"
          accessibilityRole="menu"
          accessibilityLabel="Heading level picker"
          style={[
            styles.popupTray,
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
            {HEADING_CHOICES.map((choice) => {
              const selected = toolbarState.headingLevel === choice.level;
              return (
                <Pressable
                  key={choice.command}
                  testID={`composer-tool-${choice.command}`}
                  onPress={() => handleCommandPress(choice.command, false, true)}
                  accessibilityRole="button"
                  accessibilityLabel={choice.label}
                  accessibilityState={{ selected }}
                  style={({ pressed }) => [
                    styles.trayItem,
                    {
                      borderRadius: radii.sm,
                      backgroundColor: selected
                        ? colors.selectionBg
                        : pressed
                          ? colors.bgHover
                          : 'transparent',
                    },
                  ]}
                >
                  <Text
                    style={[
                      typography.secondary,
                      {
                        color: selected ? colors.accentText : colors.textPrimary,
                        fontWeight: choice.level > 0 || selected ? '700' : '500',
                      },
                    ]}
                  >
                    {choice.shortLabel}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>
        </View>
      ) : null}

      {!selectedImage && moreOpen ? (
        <View
          testID="composer-more-menu"
          accessibilityRole="menu"
          accessibilityLabel="More formatting tools"
          style={[
            styles.popupTray,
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
            {MORE_FORMAT_CONTROLS.map((control) => {
              const Icon = control.icon;
              const active = control.isActive(toolbarState);
              const disabled = control.isDisabled ? control.isDisabled(toolbarState) : false;
              return (
                <Pressable
                  key={control.command}
                  testID={`composer-tool-${control.command}`}
                  disabled={disabled}
                  onPress={() => handleCommandPress(control.command, disabled, true)}
                  accessibilityRole="button"
                  accessibilityLabel={control.label}
                  accessibilityState={{ selected: active, disabled }}
                  style={({ pressed }) => [
                    styles.trayItem,
                    {
                      borderRadius: radii.sm,
                      backgroundColor: active
                        ? colors.selectionBg
                        : pressed
                          ? colors.bgHover
                          : 'transparent',
                      opacity: disabled ? 0.35 : 1,
                    },
                  ]}
                >
                  <Icon
                    size={iconSize}
                    color={active ? colors.accentText : colors.textPrimary}
                    strokeWidth={1.9}
                  />
                </Pressable>
              );
            })}

            {onAttach ? (
              <Pressable
                testID="composer-tool-attach"
                onPress={() => {
                  void Haptics.selectionAsync().catch(() => undefined);
                  setMoreOpen(false);
                  onAttach();
                }}
                accessibilityRole="button"
                accessibilityLabel="Attach file"
                style={({ pressed }) => [
                  styles.trayItem,
                  {
                    borderRadius: radii.sm,
                    backgroundColor: pressed ? colors.bgHover : 'transparent',
                  },
                ]}
              >
                <Paperclip size={iconSize} color={colors.textPrimary} strokeWidth={1.9} />
              </Pressable>
            ) : null}
          </ScrollView>
        </View>
      ) : null}

      {!selectedImage && linkOpen ? (
        <View
          testID="composer-link-tray"
          style={[
            styles.inputTray,
            {
              backgroundColor: colors.bgElevated,
              borderTopColor: colors.borderHairline,
              paddingHorizontal: spacing.sm,
              gap: spacing.xs,
            },
          ]}
        >
          <TextInput
            testID="composer-link-input"
            value={linkDraft}
            onChangeText={setLinkDraft}
            placeholder="https://example.com"
            placeholderTextColor={colors.textMuted}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
            returnKeyType="done"
            onSubmitEditing={handleApplyLink}
            style={[
              styles.trayInput,
              typography.secondary,
              {
                color: colors.textPrimary,
                backgroundColor: colors.bgSubtle,
                borderColor: colors.borderHairline,
                borderRadius: radii.sm,
              },
            ]}
          />
          <Pressable
            testID="composer-link-apply"
            onPress={handleApplyLink}
            accessibilityRole="button"
            accessibilityLabel="Apply link"
            style={[
              styles.trayApplyButton,
              { backgroundColor: colors.accent, borderRadius: radii.sm },
            ]}
          >
            <Text style={[typography.caption, styles.applyText]}>Add</Text>
          </Pressable>
          <Pressable
            testID="composer-link-cancel"
            onPress={() => setLinkOpen(false)}
            accessibilityRole="button"
            accessibilityLabel="Close link input"
            style={[styles.actionButton, { minWidth: 32, minHeight: 32 }]}
          >
            <X size={16} color={colors.textSecondary} strokeWidth={2} />
          </Pressable>
        </View>
      ) : null}

      {selectedImage ? (
        <View
          testID="composer-image-resize-bar"
          accessibilityRole="toolbar"
          accessibilityLabel="Inline image size controls"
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
              horizontal
              showsHorizontalScrollIndicator={false}
              keyboardShouldPersistTaps="always"
              contentContainerStyle={[
                styles.actionsTrack,
                { paddingHorizontal: spacing.sm, gap: spacing.xs },
              ]}
            >
              {INLINE_IMAGE_PRESETS.map((option) => {
                const disabled = isPresetDisabled(option.key, selectedImage.naturalWidth);
                const selected = activeImagePreset === option.key;
                const labelText =
                  option.width !== null ? `${option.label} ${option.width}` : option.label;
                return (
                  <Pressable
                    key={option.key}
                    testID={`composer-image-preset-${option.key}`}
                    disabled={disabled}
                    onPress={() => {
                      if (disabled) return;
                      void Haptics.selectionAsync().catch(() => undefined);
                      onSelectImageWidth(option.width, option.key);
                    }}
                    accessibilityRole="button"
                    accessibilityLabel={`${option.label}${option.width ? ` ${option.width} pixels` : ''}`}
                    accessibilityState={{ selected, disabled }}
                    style={({ pressed }) => [
                      styles.presetPill,
                      {
                        borderRadius: radii.sm,
                        borderColor: selected ? colors.accent : colors.borderHairline,
                        backgroundColor: selected
                          ? colors.selectionBg
                          : pressed
                            ? colors.bgHover
                            : colors.bgSubtle,
                        opacity: disabled ? 0.38 : 1,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        typography.caption,
                        {
                          color: selected ? colors.accentText : colors.textPrimary,
                          fontWeight: selected ? '600' : '500',
                        },
                      ]}
                    >
                      {labelText}
                    </Text>
                  </Pressable>
                );
              })}

              {imageDims ? (
                <Text
                  testID="composer-image-dimensions"
                  style={[
                    typography.caption,
                    styles.dimReadout,
                    { color: colors.textSecondary },
                  ]}
                >
                  {imageDims.height !== null
                    ? `${imageDims.width}×${imageDims.height}`
                    : `${imageDims.width}px`}
                </Text>
              ) : null}

              <Pressable
                testID="composer-image-alt-toggle"
                onPress={() => {
                  if (altOpen) {
                    setAltOpenForSrc(null);
                  } else if (selectedImage) {
                    setAltDraft(selectedImage.alt);
                    setAltOpenForSrc(selectedImage.src);
                  }
                }}
                accessibilityRole="button"
                accessibilityLabel="Edit image alt text"
                accessibilityState={{ expanded: altOpen }}
                style={[
                  styles.presetPill,
                  {
                    borderRadius: radii.sm,
                    borderColor: altOpen ? colors.accent : colors.borderHairline,
                    backgroundColor: altOpen ? colors.selectionBg : colors.bgSubtle,
                  },
                ]}
              >
                <Text
                  style={[
                    typography.caption,
                    { color: altOpen ? colors.accentText : colors.textPrimary },
                  ]}
                >
                  Alt
                </Text>
              </Pressable>

              <Pressable
                testID="composer-image-remove"
                onPress={() => {
                  void Haptics.selectionAsync().catch(() => undefined);
                  onRemoveImage();
                }}
                accessibilityRole="button"
                accessibilityLabel="Remove inline image"
                style={[
                  styles.actionButton,
                  { minWidth: buttonSize, minHeight: buttonSize, borderRadius: radii.sm },
                ]}
              >
                <Trash2 size={iconSize} color={colors.statusErr} strokeWidth={1.9} />
              </Pressable>
            </ScrollView>

            <HairlineDivider orientation="vertical" style={styles.dismissDivider} />

            <View style={[styles.pinnedRightSlot, { paddingHorizontal: spacing.xs }]}>
              <Pressable
                testID="composer-image-done"
                onPress={onClearImageSelection}
                accessibilityRole="button"
                accessibilityLabel="Done resizing image"
                style={[
                  styles.presetPill,
                  {
                    borderRadius: radii.sm,
                    borderColor: colors.borderHairline,
                    backgroundColor: colors.bgSubtle,
                  },
                ]}
              >
                <Text style={[typography.caption, { color: colors.textPrimary, fontWeight: '600' }]}>
                  Done
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      ) : (
        <View
          testID={testID}
          accessibilityRole="toolbar"
          accessibilityLabel="Mail formatting controls"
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
              testID="composer-formatting-scroll"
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
              {/* Bold */}
              <Pressable
                testID="composer-tool-bold"
                onPress={() => handleCommandPress('bold', false)}
                accessibilityRole="button"
                accessibilityLabel="Bold"
                accessibilityState={{ selected: toolbarState.bold }}
                style={({ pressed }) => [
                  styles.actionButton,
                  {
                    minWidth: buttonSize + 2,
                    minHeight: buttonSize,
                    borderRadius: radii.sm,
                    backgroundColor: toolbarState.bold
                      ? colors.selectionBg
                      : pressed
                        ? colors.bgHover
                        : 'transparent',
                  },
                ]}
              >
                <Bold
                  size={iconSize}
                  color={toolbarState.bold ? colors.accentText : colors.textPrimary}
                  strokeWidth={1.9}
                />
              </Pressable>

              {/* Italic */}
              <Pressable
                testID="composer-tool-italic"
                onPress={() => handleCommandPress('italic', false)}
                accessibilityRole="button"
                accessibilityLabel="Italic"
                accessibilityState={{ selected: toolbarState.italic }}
                style={({ pressed }) => [
                  styles.actionButton,
                  {
                    minWidth: buttonSize + 2,
                    minHeight: buttonSize,
                    borderRadius: radii.sm,
                    backgroundColor: toolbarState.italic
                      ? colors.selectionBg
                      : pressed
                        ? colors.bgHover
                        : 'transparent',
                  },
                ]}
              >
                <Italic
                  size={iconSize}
                  color={toolbarState.italic ? colors.accentText : colors.textPrimary}
                  strokeWidth={1.9}
                />
              </Pressable>

              {/* Heading picker trigger (H -> H1, H2, H3, H4, Normal) */}
              <Pressable
                testID="composer-tool-heading"
                onPress={() => {
                  void Haptics.selectionAsync().catch(() => undefined);
                  setMoreOpen(false);
                  setLinkOpen(false);
                  setHeadingOpen((prev) => !prev);
                }}
                accessibilityRole="button"
                accessibilityLabel="Heading"
                accessibilityState={{
                  selected: toolbarState.headingLevel > 0,
                  expanded: headingOpen,
                }}
                style={({ pressed }) => [
                  styles.actionButton,
                  {
                    minWidth: buttonSize + 2,
                    minHeight: buttonSize,
                    borderRadius: radii.sm,
                    backgroundColor:
                      headingOpen || toolbarState.headingLevel > 0
                        ? colors.selectionBg
                        : pressed
                          ? colors.bgHover
                          : 'transparent',
                  },
                ]}
              >
                {toolbarState.headingLevel > 0 ? (
                  <Text
                    style={[
                      typography.caption,
                      {
                        color: colors.accentText,
                        fontWeight: '700',
                        fontSize: 13,
                      },
                    ]}
                  >
                    {`H${toolbarState.headingLevel}`}
                  </Text>
                ) : (
                  <Heading
                    size={iconSize}
                    color={headingOpen ? colors.accentText : colors.textPrimary}
                    strokeWidth={1.9}
                  />
                )}
              </Pressable>

              {/* Bulleted list */}
              <Pressable
                testID="composer-tool-bulletList"
                onPress={() => handleCommandPress('bulletList', false)}
                accessibilityRole="button"
                accessibilityLabel="Bulleted list"
                accessibilityState={{ selected: toolbarState.bulletList }}
                style={({ pressed }) => [
                  styles.actionButton,
                  {
                    minWidth: buttonSize + 2,
                    minHeight: buttonSize,
                    borderRadius: radii.sm,
                    backgroundColor: toolbarState.bulletList
                      ? colors.selectionBg
                      : pressed
                        ? colors.bgHover
                        : 'transparent',
                  },
                ]}
              >
                <List
                  size={iconSize}
                  color={toolbarState.bulletList ? colors.accentText : colors.textPrimary}
                  strokeWidth={1.9}
                />
              </Pressable>

              {/* Contextual quick Indent / Outdent right beside list when editing a list */}
              {inList ? (
                <>
                  <Pressable
                    testID="composer-tool-quick-indent"
                    disabled={!toolbarState.canIndent}
                    onPress={() => handleCommandPress('indent', !toolbarState.canIndent)}
                    accessibilityRole="button"
                    accessibilityLabel="Indent list item"
                    accessibilityState={{ disabled: !toolbarState.canIndent }}
                    style={({ pressed }) => [
                      styles.actionButton,
                      {
                        minWidth: buttonSize + 2,
                        minHeight: buttonSize,
                        borderRadius: radii.sm,
                        backgroundColor: pressed ? colors.bgHover : 'transparent',
                        opacity: toolbarState.canIndent ? 1 : 0.35,
                      },
                    ]}
                  >
                    <ListIndentIncrease size={iconSize} color={colors.textPrimary} strokeWidth={1.9} />
                  </Pressable>
                  <Pressable
                    testID="composer-tool-quick-outdent"
                    disabled={!toolbarState.canOutdent}
                    onPress={() => handleCommandPress('outdent', !toolbarState.canOutdent)}
                    accessibilityRole="button"
                    accessibilityLabel="Outdent list item"
                    accessibilityState={{ disabled: !toolbarState.canOutdent }}
                    style={({ pressed }) => [
                      styles.actionButton,
                      {
                        minWidth: buttonSize + 2,
                        minHeight: buttonSize,
                        borderRadius: radii.sm,
                        backgroundColor: pressed ? colors.bgHover : 'transparent',
                        opacity: toolbarState.canOutdent ? 1 : 0.35,
                      },
                    ]}
                  >
                    <ListIndentDecrease size={iconSize} color={colors.textPrimary} strokeWidth={1.9} />
                  </Pressable>
                </>
              ) : null}

              {/* Link */}
              <Pressable
                testID="composer-tool-link"
                onPress={() => {
                  void Haptics.selectionAsync().catch(() => undefined);
                  if (toolbarState.link) {
                    onCommand('unsetLink');
                  } else {
                    setHeadingOpen(false);
                    setMoreOpen(false);
                    setLinkOpen((prev) => !prev);
                  }
                }}
                accessibilityRole="button"
                accessibilityLabel="Link"
                accessibilityState={{ selected: toolbarState.link, expanded: linkOpen }}
                style={({ pressed }) => [
                  styles.actionButton,
                  {
                    minWidth: buttonSize + 2,
                    minHeight: buttonSize,
                    borderRadius: radii.sm,
                    backgroundColor:
                      toolbarState.link || linkOpen
                        ? colors.selectionBg
                        : pressed
                          ? colors.bgHover
                          : 'transparent',
                  },
                ]}
              >
                <Link2
                  size={iconSize}
                  color={toolbarState.link || linkOpen ? colors.accentText : colors.textPrimary}
                  strokeWidth={1.9}
                />
              </Pressable>

              {/* Inline photo */}
              {onInsertPhoto ? (
                <Pressable
                  testID="composer-tool-photo"
                  onPress={() => {
                    void Haptics.selectionAsync().catch(() => undefined);
                    setHeadingOpen(false);
                    setMoreOpen(false);
                    setLinkOpen(false);
                    onInsertPhoto();
                  }}
                  accessibilityRole="button"
                  accessibilityLabel="Insert inline photo"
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
                  <ImagePlus size={iconSize} color={colors.textPrimary} strokeWidth={1.9} />
                </Pressable>
              ) : null}

              {/* Signature moved directly into the main formatting bar */}
              {onPickSignature ? (
                <Pressable
                  testID="composer-tool-signature"
                  onPress={() => {
                    void Haptics.selectionAsync().catch(() => undefined);
                    setHeadingOpen(false);
                    setMoreOpen(false);
                    setLinkOpen(false);
                    onPickSignature();
                  }}
                  accessibilityRole="button"
                  accessibilityLabel="Signature"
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
                  <PenLine size={iconSize} color={colors.textPrimary} strokeWidth={1.9} />
                </Pressable>
              ) : null}
            </ScrollView>

            <HairlineDivider orientation="vertical" style={styles.dismissDivider} />

            <View style={[styles.pinnedRightSlot, { paddingHorizontal: spacing.xs }]}>
              <Pressable
                testID="composer-tool-more"
                onPress={() => {
                  void Haptics.selectionAsync().catch(() => undefined);
                  setHeadingOpen(false);
                  setLinkOpen(false);
                  setMoreOpen((prev) => !prev);
                }}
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
                testID="composer-tool-dismiss-keyboard"
                onPress={onDismissKeyboard}
                accessibilityRole="button"
                accessibilityLabel="Dismiss keyboard"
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
                <ChevronDown size={iconSize + 2} color={colors.textSecondary} strokeWidth={2} />
              </Pressable>
            </View>
          </View>
        </View>
      )}

      {keyboardVisible ? (
        <View
          testID="composer-toolbar-keyboard-skirt"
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
    zIndex: 20,
  },
  bar: {
    borderTopWidth: 1,
  },
  popupTray: {
    borderTopWidth: 1,
    paddingVertical: 4,
  },
  trayItem: {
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
  inputTray: {
    flexDirection: 'row',
    alignItems: 'center',
    borderTopWidth: 1,
    paddingVertical: 6,
  },
  trayInput: {
    flex: 1,
    minHeight: 34,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderWidth: 1,
  },
  trayApplyButton: {
    minHeight: 34,
    paddingHorizontal: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  applyText: {
    color: '#FFFFFF',
    fontWeight: '600',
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
  presetPill: {
    minHeight: 30,
    paddingHorizontal: 9,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  dimReadout: {
    paddingHorizontal: 4,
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
