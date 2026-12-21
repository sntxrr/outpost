import { newIdempotencyKey, type OutpostApiClient } from '@outpost/api-client';
import type { NoteDocument } from '@outpost/notes-editor-core/session';
import { FileText } from 'lucide-react-native';
import React, { useRef, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';

import { SwipeDismissSheet, SwipeDismissSheetScrollView } from '@/surfaces';
import { useTheme } from '@/theme';

import { createNoteFromTemplate } from './note-editor-controller';
import { useNoteTemplates } from './note-info';

export type NoteTemplateSheetMode =
  | { readonly kind: 'insert' }
  | { readonly kind: 'create'; readonly parentId: string | null };

export interface NoteTemplateSheetProps {
  readonly visible: boolean;
  readonly mode: NoteTemplateSheetMode;
  /** `notes_templates_folder_id`; the sheet is never offered without one. */
  readonly folderId: string | null;
  readonly apiClient: OutpostApiClient | null;
  readonly isOffline: boolean;
  /** Insert mode: the chosen template. */
  readonly onPickTemplate?: (templateId: string) => Promise<void> | void;
  /** Create mode: the new Note. */
  readonly onCreated?: (note: NoteDocument) => void;
  readonly onDismiss: () => void;
}

/**
 * Templates from the folder chosen in web Settings (`notes_templates_folder_id`):
 * "Insert template" (the `/Template` command) and "New from template". There is no
 * Daily Note and no Note Property form on mobile; frontmatter in a template is kept as text.
 */
export function NoteTemplateSheet({
  visible,
  mode,
  folderId,
  apiClient,
  isOffline,
  onPickTemplate,
  onCreated,
  onDismiss,
}: NoteTemplateSheetProps) {
  const { theme, effectiveSurface } = useTheme();
  const { colors, radii, spacing, typography } = theme;
  const templates = useNoteTemplates({ apiClient, folderId, enabled: visible && !isOffline });
  const [title, setTitle] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // One key per (title, template) attempt, so a retried create never makes two Notes.
  const attemptRef = useRef<{ key: string; title: string; templateId: string } | null>(null);
  const creating = mode.kind === 'create';

  const pick = async (templateId: string) => {
    if (busyId) return;
    setBusyId(templateId);
    setError(null);
    try {
      if (mode.kind === 'insert') {
        await onPickTemplate?.(templateId);
      } else {
        if (!apiClient) throw new Error('Connect to create notes from a template.');
        const attempt = attemptRef.current;
        if (!attempt || attempt.title !== title || attempt.templateId !== templateId) {
          attemptRef.current = { key: newIdempotencyKey(), title, templateId };
        }
        const note = await createNoteFromTemplate(apiClient, {
          templateId,
          title,
          parentId: mode.parentId,
          idempotencyKey: attemptRef.current!.key,
        });
        setTitle('');
        attemptRef.current = null;
        onCreated?.(note);
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not use this template.');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <SwipeDismissSheet
      visible={visible}
      onDismiss={onDismiss}
      backdropAccessibilityLabel="Close templates"
      testID="note-template-sheet"
    >
      <View style={[styles.header, { padding: spacing.md, gap: spacing.sm, borderBottomColor: colors.borderHairline }]}>
        <Text style={[typography.bodySemibold, { color: colors.textPrimary }]}>
          {creating ? 'New from template' : 'Insert template'}
        </Text>
        {creating ? (
          <TextInput
            testID="note-template-title-input"
            value={title}
            onChangeText={setTitle}
            placeholder="Untitled Note"
            placeholderTextColor={colors.textMuted}
            accessibilityLabel="Note title"
            autoCapitalize="sentences"
            editable={busyId === null}
            style={[
              typography.body,
              styles.titleInput,
              {
                color: colors.textPrimary,
                borderColor: colors.borderStrong,
                borderRadius: effectiveSurface === 'flat' ? radii.xs : radii.sm,
              },
            ]}
          />
        ) : null}
      </View>
      <SwipeDismissSheetScrollView contentContainerStyle={{ paddingVertical: spacing.xs }}>
        {isOffline ? (
          <Text style={[typography.secondary, styles.message, { color: colors.textSecondary }]}>
            Templates need a connection.
          </Text>
        ) : templates.isPending ? (
          <ActivityIndicator style={styles.message} color={colors.textMuted} />
        ) : templates.isError ? (
          <Text style={[typography.secondary, styles.message, { color: colors.statusErr }]}>
            {templates.error instanceof Error ? templates.error.message : 'Could not load templates.'}
          </Text>
        ) : templates.data.length === 0 ? (
          <Text testID="note-template-empty" style={[typography.secondary, styles.message, { color: colors.textSecondary }]}>
            Add a Markdown file to your templates folder in Drive.
          </Text>
        ) : (
          templates.data.map((template) => (
            <Pressable
              key={template.id}
              testID={`note-template-${template.id}`}
              disabled={busyId !== null}
              onPress={() => void pick(template.id)}
              accessibilityRole="button"
              style={({ pressed }) => [
                styles.row,
                { paddingHorizontal: spacing.md, backgroundColor: pressed ? colors.bgHover : 'transparent' },
              ]}
            >
              <FileText size={17} color={colors.textSecondary} strokeWidth={1.9} />
              <Text numberOfLines={1} style={[typography.body, styles.flex, { color: colors.textPrimary }]}>
                {template.name.replace(/\.md$/i, '')}
              </Text>
              {busyId === template.id ? <ActivityIndicator color={colors.textMuted} /> : null}
            </Pressable>
          ))
        )}
        {error ? (
          <Text accessibilityRole="alert" style={[typography.secondary, styles.message, { color: colors.statusErr }]}>
            {error}
          </Text>
        ) : null}
      </SwipeDismissSheetScrollView>
    </SwipeDismissSheet>
  );
}

const styles = StyleSheet.create({
  header: {
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  titleInput: {
    borderWidth: 1,
    paddingHorizontal: 10,
    minHeight: 44,
  },
  message: {
    padding: 16,
  },
  row: {
    minHeight: 48,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  flex: {
    flex: 1,
    minWidth: 0,
  },
});
