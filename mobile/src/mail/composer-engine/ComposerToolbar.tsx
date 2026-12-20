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
  ImagePlus,
  Italic,
  Link2,
  ListIndentDecrease,
  ListIndentIncrease,
  Paperclip,
  PenLine,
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

interface TextStyleChoiceDef {
  readonly key: string;
  readonly command: ComposerFormatCommand;
  readonly label: string;
  readonly active: (state: ComposerToolbarState) => boolean;
}

interface InlineStyleChoiceDef {
  readonly key: string;
  readonly command: ComposerFormatCommand;
  readonly label: string;
  readonly icon: LucideIcon;
  readonly active: (state: ComposerToolbarState) => boolean;
}

function isBodyBlockState(state: ComposerToolbarState): boolean {
  return (
    state.headingLevel === 0 &&
    !state.bulletList &&
    !state.orderedList &&
    !state.blockquote &&
    !state.codeBlock
  );
}

const TEXT_STYLE_CHOICES: readonly TextStyleChoiceDef[] = [
  { key: 'title', command: 'heading1', label: 'Title', active: (s) => s.headingLevel === 1 },
  { key: 'heading', command: 'heading2', label: 'Heading', active: (s) => s.headingLevel === 2 },
  {
    key: 'subheading',
    command: 'heading3',
    label: 'Subheading',
    active: (s) => s.headingLevel === 3,
  },
  { key: 'body', command: 'paragraph', label: 'Body', active: isBodyBlockState },
  { key: 'bullets', command: 'bulletList', label: 'Bullets', active: (s) => s.bulletList },
  { key: 'numbered', command: 'orderedList', label: 'Numbered', active: (s) => s.orderedList },
  { key: 'quote', command: 'blockquote', label: 'Quote', active: (s) => s.blockquote },
] as const;

const INLINE_TEXT_STYLE_CHOICES: readonly InlineStyleChoiceDef[] = [
  {
    key: 'underline',
    command: 'underline',
    label: 'Underline',
    icon: Underline,
    active: (s) => s.underline,
  },
  {
    key: 'strike',
    command: 'strike',
    label: 'Strikethrough',
    icon: Strikethrough,
    active: (s) => s.strike,
  },
  {
    key: 'code',
    command: 'code',
    label: 'Code',
    icon: Code,
    active: (s) => s.code,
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
 * - Mirrors `MarkdownFormattingBar`'s single-stage layout with a unified `Aa`
 *   Text Style popup (Title, Heading, Subheading, Body, Bullets, Numbered,
 *   Quote, Underline, Strike, Code) and pinned Dismiss keyboard control.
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

  const [textStyleOpen, setTextStyleOpen] = useState(false);
  const [linkOpen, setLinkOpen] = useState(false);
  const [linkDraft, setLinkDraft] = useState('');
  const [altOpenForSrc, setAltOpenForSrc] = useState<string | null>(null);
  const [altDraft, setAltDraft] = useState('');

  const altOpen = Boolean(selectedImage && altOpenForSrc === selectedImage.src);

  const isCompact = layout.isCompactLandscape;
  const barHeight = isCompact ? COMPOSER_TOOLBAR_COMPACT_HEIGHT : COMPOSER_TOOLBAR_HEIGHT;
  const buttonSize = isCompact ? 34 : 36;
  const iconSize = isCompact ? 16 : 18;
  const closedBottomPadding = keyboardVisible ? 0 : insets.bottom;

  const hasActiveTextStyle =
    !isBodyBlockState(toolbarState) ||
    toolbarState.underline ||
    toolbarState.strike ||
    toolbarState.code;

  const handleCommandPress = (
    command: ComposerFormatCommand,
    disabled = false,
    closePopups = false,
  ) => {
    if (disabled) return;
    void Haptics.selectionAsync().catch(() => undefined);
    onCommand(command);
    if (closePopups) {
      setTextStyleOpen(false);
      setLinkOpen(false);
    }
  };

  const handleToggleTextStyle = () => {
    void Haptics.selectionAsync().catch(() => undefined);
    setLinkOpen(false);
    setTextStyleOpen((prev) => !prev);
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

  const handleDismiss = () => {
    setTextStyleOpen(false);
    setLinkOpen(false);
    onDismissKeyboard();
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

      {!selectedImage && textStyleOpen ? (
        <View
          testID="composer-text-style-tray"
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
              const active = choice.active(toolbarState);
              return (
                <Pressable
                  key={choice.key}
                  testID={`composer-style-${choice.key}`}
                  onPress={() => handleCommandPress(choice.command, false, true)}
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

            {INLINE_TEXT_STYLE_CHOICES.map((choice) => {
              const Icon = choice.icon;
              const active = choice.active(toolbarState);
              return (
                <Pressable
                  key={choice.key}
                  testID={`composer-style-${choice.key}`}
                  onPress={() => handleCommandPress(choice.command, false, true)}
                  accessibilityRole="button"
                  accessibilityLabel={choice.label}
                  accessibilityState={{ selected: active }}
                  style={({ pressed }) => [
                    styles.iconChip,
                    {
                      borderRadius: radii.sm,
                      backgroundColor:
                        active || pressed ? colors.selectionBg : 'transparent',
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
              {/* Text Style (Aa) */}
              <Pressable
                testID="composer-tool-textStyle"
                onPress={handleToggleTextStyle}
                accessibilityRole="button"
                accessibilityLabel="Text style"
                accessibilityState={{
                  expanded: textStyleOpen,
                  selected: hasActiveTextStyle,
                }}
                style={({ pressed }) => [
                  styles.actionButton,
                  {
                    minWidth: buttonSize + 6,
                    minHeight: buttonSize,
                    borderRadius: radii.sm,
                    backgroundColor:
                      textStyleOpen || hasActiveTextStyle || pressed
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
                        textStyleOpen || hasActiveTextStyle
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
                testID="composer-tool-bold"
                onPress={() => handleCommandPress('bold')}
                accessibilityRole="button"
                accessibilityLabel="Bold"
                accessibilityState={{ selected: toolbarState.bold }}
                style={({ pressed }) => [
                  styles.actionButton,
                  {
                    minWidth: buttonSize + 4,
                    minHeight: buttonSize,
                    borderRadius: radii.sm,
                    backgroundColor:
                      toolbarState.bold || pressed ? colors.selectionBg : 'transparent',
                  },
                ]}
              >
                <Bold
                  size={iconSize}
                  color={toolbarState.bold ? colors.accentText : colors.textPrimary}
                  strokeWidth={2.1}
                />
              </Pressable>

              {/* Italic */}
              <Pressable
                testID="composer-tool-italic"
                onPress={() => handleCommandPress('italic')}
                accessibilityRole="button"
                accessibilityLabel="Italic"
                accessibilityState={{ selected: toolbarState.italic }}
                style={({ pressed }) => [
                  styles.actionButton,
                  {
                    minWidth: buttonSize + 4,
                    minHeight: buttonSize,
                    borderRadius: radii.sm,
                    backgroundColor:
                      toolbarState.italic || pressed ? colors.selectionBg : 'transparent',
                  },
                ]}
              >
                <Italic
                  size={iconSize}
                  color={toolbarState.italic ? colors.accentText : colors.textPrimary}
                  strokeWidth={2}
                />
              </Pressable>

              {/* Indent */}
              <Pressable
                testID="composer-tool-indent"
                disabled={!toolbarState.canIndent}
                onPress={() => handleCommandPress('indent', !toolbarState.canIndent)}
                accessibilityRole="button"
                accessibilityLabel="Indent"
                accessibilityState={{ disabled: !toolbarState.canIndent }}
                style={({ pressed }) => [
                  styles.actionButton,
                  {
                    minWidth: buttonSize + 4,
                    minHeight: buttonSize,
                    borderRadius: radii.sm,
                    opacity: toolbarState.canIndent ? 1 : 0.4,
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
                testID="composer-tool-outdent"
                disabled={!toolbarState.canOutdent}
                onPress={() => handleCommandPress('outdent', !toolbarState.canOutdent)}
                accessibilityRole="button"
                accessibilityLabel="Outdent"
                accessibilityState={{ disabled: !toolbarState.canOutdent }}
                style={({ pressed }) => [
                  styles.actionButton,
                  {
                    minWidth: buttonSize + 4,
                    minHeight: buttonSize,
                    borderRadius: radii.sm,
                    opacity: toolbarState.canOutdent ? 1 : 0.4,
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
                testID="composer-tool-link"
                onPress={() => {
                  void Haptics.selectionAsync().catch(() => undefined);
                  if (toolbarState.link) {
                    setTextStyleOpen(false);
                    setLinkOpen(false);
                    onCommand('unsetLink');
                  } else {
                    setTextStyleOpen(false);
                    setLinkOpen((prev) => !prev);
                  }
                }}
                accessibilityRole="button"
                accessibilityLabel="Link"
                accessibilityState={{ selected: toolbarState.link, expanded: linkOpen }}
                style={({ pressed }) => [
                  styles.actionButton,
                  {
                    minWidth: buttonSize + 4,
                    minHeight: buttonSize,
                    borderRadius: radii.sm,
                    backgroundColor:
                      toolbarState.link || linkOpen || pressed
                        ? colors.selectionBg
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
                    setTextStyleOpen(false);
                    setLinkOpen(false);
                    onInsertPhoto();
                  }}
                  accessibilityRole="button"
                  accessibilityLabel="Insert inline photo"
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
                  <ImagePlus size={iconSize} color={colors.textPrimary} strokeWidth={1.9} />
                </Pressable>
              ) : null}

              {/* Attach file */}
              {onAttach ? (
                <Pressable
                  testID="composer-tool-attach"
                  onPress={() => {
                    void Haptics.selectionAsync().catch(() => undefined);
                    setTextStyleOpen(false);
                    setLinkOpen(false);
                    onAttach();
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

              {/* Signature */}
              {onPickSignature ? (
                <Pressable
                  testID="composer-tool-signature"
                  onPress={() => {
                    void Haptics.selectionAsync().catch(() => undefined);
                    setTextStyleOpen(false);
                    setLinkOpen(false);
                    onPickSignature();
                  }}
                  accessibilityRole="button"
                  accessibilityLabel="Signature"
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
                  <PenLine size={iconSize} color={colors.textPrimary} strokeWidth={1.9} />
                </Pressable>
              ) : null}
            </ScrollView>

            <HairlineDivider orientation="vertical" style={styles.dismissDivider} />

            <View style={[styles.pinnedRightSlot, { paddingHorizontal: spacing.xs }]}>
              <Pressable
                testID="composer-tool-dismiss-keyboard"
                onPress={handleDismiss}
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
  tray: {
    borderTopWidth: 1,
    paddingVertical: 6,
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
  },
});
