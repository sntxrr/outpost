import { Pin } from 'lucide-react-native';
import React, {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ComponentRef,
} from 'react';
import {
  Keyboard,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  type TextInputSelectionChangeEvent,
} from 'react-native';
import { KeyboardAvoidingView } from 'react-native-keyboard-controller';

import { useResponsiveLayout } from '@/layout';
import { HairlineDivider } from '@/surfaces';
import { useTheme } from '@/theme';

import {
  applyMarkdownFormat,
  type MarkdownFormatAction,
  type TextSelection,
} from './formatting';
import {
  FORMATTING_BAR_COMPACT_HEIGHT,
  FORMATTING_BAR_HEIGHT,
  FormattingBar,
} from './FormattingBar';

type FocusedField = 'title' | 'body' | null;

/** The fields the plain-text editor pane shows and edits. */
export interface NoteEditorPaneNote {
  readonly id: string;
  readonly title: string;
  readonly content: string;
  readonly pinned: boolean;
  readonly folder_name: string;
  readonly display_updated: string;
  readonly tags: readonly string[];
}

export interface NoteEditorPaneProps {
  readonly note: NoteEditorPaneNote;
  readonly onChangeTitle: (noteId: string, title: string) => void;
  readonly onChangeContent: (noteId: string, content: string) => void;
  readonly onTogglePin: (noteId: string) => void;
}

/**
 * Editable Notes surface paired with the native keyboard-attached `FormattingBar`.
 *
 * Uses a single unified ScrollView inside `KeyboardAvoidingView` so title,
 * metadata, and multiline Markdown body shrink and scroll smoothly even on
 * 320pt-tall sideways phones while the formatting bar remains anchored flush
 * above the software keyboard.
 */
export function NoteEditorPane({
  note,
  onChangeTitle,
  onChangeContent,
  onTogglePin,
}: NoteEditorPaneProps) {
  const layout = useResponsiveLayout();
  const { theme } = useTheme();
  const { colors, radii, spacing, surfaceMetrics, typography } = theme;

  const titleInputRef = useRef<ComponentRef<typeof TextInput>>(null);
  const bodyInputRef = useRef<ComponentRef<typeof TextInput>>(null);
  const selectionRef = useRef<TextSelection>({
    start: note.content.length,
    end: note.content.length,
  });
  const pendingSelectionRef = useRef<{
    readonly expectedContent: string;
    readonly selection: TextSelection;
  } | null>(null);

  const [focusedField, setFocusedField] = useState<FocusedField>(null);

  // Reset tracked selection when switching to a different note so stale
  // offsets from the previous note never leak into the newly opened note.
  useEffect(() => {
    selectionRef.current = {
      start: note.content.length,
      end: note.content.length,
    };
    pendingSelectionRef.current = null;
  }, [note.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // Apply post-format native selection after React commits the updated value
  // so native TextInput does not clamp or overwrite it with the old length.
  useEffect(() => {
    const pending = pendingSelectionRef.current;
    if (!pending || pending.expectedContent !== note.content) {
      return;
    }
    pendingSelectionRef.current = null;
    const input = bodyInputRef.current as
      | (ComponentRef<typeof TextInput> & {
          setSelection?: (start: number, end: number) => void;
        })
      | null;
    input?.setSelection?.(pending.selection.start, pending.selection.end);
  }, [note.content]);

  // On Android, dismissing the software keyboard with the system Back button
  // leaves TextInput focused; hide the formatting bar when the keyboard hides.
  useEffect(() => {
    const subscription = Keyboard.addListener('keyboardDidHide', () => {
      titleInputRef.current?.blur();
      bodyInputRef.current?.blur();
      setFocusedField(null);
    });
    return () => {
      subscription.remove();
    };
  }, []);

  const isEditing = focusedField !== null;
  const isCompact = layout.isCompactLandscape;
  const barHeight = isCompact
    ? FORMATTING_BAR_COMPACT_HEIGHT
    : FORMATTING_BAR_HEIGHT;

  const handleBodySelectionChange = useCallback(
    (event: TextInputSelectionChangeEvent) => {
      selectionRef.current = event.nativeEvent.selection;
    },
    [],
  );

  const handleApplyFormat = useCallback(
    (action: MarkdownFormatAction) => {
      const result = applyMarkdownFormat(
        note.content,
        selectionRef.current,
        action,
      );
      selectionRef.current = result.selection;
      pendingSelectionRef.current = {
        expectedContent: result.text,
        selection: result.selection,
      };
      onChangeContent(note.id, result.text);

      // Focus the Markdown body when formatting was triggered from the title field.
      if (focusedField === 'title') {
        bodyInputRef.current?.focus();
      }
    },
    [focusedField, note.content, note.id, onChangeContent],
  );

  const handleDismissKeyboard = useCallback(() => {
    titleInputRef.current?.blur();
    bodyInputRef.current?.blur();
    setFocusedField(null);
    Keyboard.dismiss();
  }, []);

  const horizontalPadding = surfaceMetrics.contentPaddingHorizontal;

  return (
    <View testID="note-editor-pane" style={styles.container}>
      <KeyboardAvoidingView
        behavior="padding"
        automaticOffset
        keyboardVerticalOffset={isEditing ? barHeight : 0}
        style={styles.container}
      >
        <ScrollView
          testID="note-editor-scroll"
          keyboardShouldPersistTaps="always"
          keyboardDismissMode="interactive"
          showsVerticalScrollIndicator={false}
          contentContainerStyle={[
            styles.scrollContent,
            {
              paddingHorizontal: horizontalPadding,
              paddingTop: isCompact ? spacing.sm : spacing.md,
              paddingBottom: isEditing ? barHeight + spacing.xl : spacing.xxxl,
              gap: isCompact ? spacing.xs : spacing.sm,
            },
          ]}
        >
          <View style={styles.metaHeader}>
            <View style={styles.metaLeft}>
              <View
                style={[
                  styles.folderPill,
                  {
                    backgroundColor: colors.badgeBg,
                    borderRadius: radii.xs,
                  },
                ]}
              >
                <Text
                  numberOfLines={1}
                  style={[typography.micro, { color: colors.badgeText }]}
                >
                  {note.folder_name}
                </Text>
              </View>
              <Text
                numberOfLines={1}
                style={[
                  typography.monoSmall,
                  styles.metaPath,
                  { color: colors.textMuted },
                ]}
              >
                {note.display_updated}
              </Text>
            </View>

            <Pressable
              testID="note-pin-toggle"
              onPress={() => onTogglePin(note.id)}
              accessibilityRole="button"
              accessibilityLabel={note.pinned ? 'Unpin note' : 'Pin note'}
              accessibilityState={{ selected: note.pinned }}
              style={({ pressed }) => [
                styles.pinButton,
                {
                  borderRadius: radii.sm,
                  borderColor: note.pinned
                    ? colors.selectionBorder
                    : colors.borderHairline,
                  backgroundColor: note.pinned
                    ? colors.selectionBg
                    : pressed
                      ? colors.bgHover
                      : 'transparent',
                },
              ]}
            >
              <Pin
                size={13}
                color={note.pinned ? colors.accentText : colors.textSecondary}
                strokeWidth={2}
              />
              <Text
                style={[
                  typography.micro,
                  { color: note.pinned ? colors.accentText : colors.textSecondary },
                ]}
              >
                {note.pinned ? 'Pinned' : 'Pin'}
              </Text>
            </Pressable>
          </View>

          {!isCompact && note.tags.length > 0 ? (
            <View style={styles.tagsRow}>
              {note.tags.map((tag) => (
                <View
                  key={tag}
                  style={[
                    styles.tagPill,
                    {
                      borderRadius: radii.pill,
                      backgroundColor: colors.bgSubtle,
                      borderColor: colors.borderHairline,
                    },
                  ]}
                >
                  <Text style={[typography.monoSmall, { color: colors.textSecondary }]}>
                    {`#${tag}`}
                  </Text>
                </View>
              ))}
            </View>
          ) : null}

          <TextInput
            ref={titleInputRef}
            testID="note-title-input"
            value={note.title}
            onChangeText={(nextTitle) => onChangeTitle(note.id, nextTitle)}
            onFocus={() => setFocusedField('title')}
            onBlur={() =>
              setFocusedField((current) => (current === 'title' ? null : current))
            }
            onSubmitEditing={() => bodyInputRef.current?.focus()}
            returnKeyType="next"
            submitBehavior="submit"
            placeholder="Note title"
            placeholderTextColor={colors.textMuted}
            accessibilityLabel="Note title"
            selectionColor={colors.accent}
            style={[
              isCompact ? typography.title : typography.display,
              styles.titleInput,
              { color: colors.textPrimary },
            ]}
          />

          <HairlineDivider />

          <TextInput
            ref={bodyInputRef}
            testID="note-body-input"
            value={note.content}
            onChangeText={(nextContent) => onChangeContent(note.id, nextContent)}
            onSelectionChange={handleBodySelectionChange}
            onFocus={() => setFocusedField('body')}
            onBlur={() =>
              setFocusedField((current) => (current === 'body' ? null : current))
            }
            multiline
            scrollEnabled={false}
            textAlignVertical="top"
            placeholder="Write in Markdown..."
            placeholderTextColor={colors.textMuted}
            accessibilityLabel="Note body"
            selectionColor={colors.accent}
            style={[
              typography.body,
              styles.bodyInput,
              {
                color: colors.textPrimary,
                minHeight: isCompact ? 120 : 280,
              },
            ]}
          />

          {!isEditing ? (
            <Text
              testID="note-editor-hint"
              style={[
                typography.micro,
                styles.editorHint,
                { color: colors.textMuted },
              ]}
            >
              Tap into the note to edit with the keyboard-attached Markdown formatting bar.
            </Text>
          ) : null}
        </ScrollView>
      </KeyboardAvoidingView>

      {isEditing ? (
        <FormattingBar
          onApplyFormat={handleApplyFormat}
          onDismissKeyboard={handleDismissKeyboard}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    minHeight: 0,
    position: 'relative',
  },
  scrollContent: {
    flexGrow: 1,
  },
  metaHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  metaLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flex: 1,
    minWidth: 0,
  },
  metaPath: {
    flexShrink: 1,
  },
  folderPill: {
    paddingHorizontal: 7,
    paddingVertical: 2,
  },
  pinButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    borderWidth: 1,
    paddingHorizontal: 8,
    paddingVertical: 4,
    minHeight: 28,
  },
  tagsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  tagPill: {
    borderWidth: 1,
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  titleInput: {
    paddingVertical: 4,
    paddingHorizontal: 0,
  },
  bodyInput: {
    paddingTop: 4,
    paddingBottom: 12,
    paddingHorizontal: 0,
  },
  editorHint: {
    marginTop: 8,
  },
});
