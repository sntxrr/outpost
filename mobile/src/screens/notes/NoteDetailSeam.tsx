import type { OutpostApiClient } from '@outpost/api-client';
import { useQuery } from '@tanstack/react-query';
import { NotebookPen, Pin } from 'lucide-react-native';
import React from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';

import { NativeMarkdownView } from '@/markdown-editor';
import { getOfflineNoteText, type CacheStore } from '@/storage';
import { useTheme } from '@/theme';

import {
  NOTES_QUERY_KEYS,
  NotesRequestError,
  isLikelyNotesNetworkError,
  notesProblemMessage,
  type NoteFolder,
  type NoteListItem,
} from './notes-queries';

/**
 * What the detail side of Notes shows. The Notes list and App Drawer only decide
 * the target; the editor, `Scratchpad`, Info, Share and conflict UI plug in through
 * `NotesScreen`'s `renderDetailPane` without touching the list files.
 */
export type NotesDetailTarget =
  | { readonly kind: 'note'; readonly noteId: string; readonly note: NoteListItem | null }
  | { readonly kind: 'new'; readonly parent: NoteFolder | null }
  | { readonly kind: 'scratchpad' };

export interface NotesDetailSlotProps {
  readonly target: NotesDetailTarget;
  readonly apiClient: OutpostApiClient | null;
  readonly cacheStore: CacheStore | null;
  readonly isOffline: boolean;
  /** `true` on tablets where the list stays beside the detail. */
  readonly isTwoPane: boolean;
  /** Return to the list (phones). */
  readonly onBack: () => void;
  /** Open another Note in the detail (e.g. after creating one). */
  readonly onOpenNote: (noteId: string) => void;
}

interface NoteBody {
  readonly title: string;
  readonly content: string;
  readonly pinned: boolean;
}

async function loadNoteBody(
  noteId: string,
  apiClient: OutpostApiClient | null,
  cacheStore: CacheStore | null,
  isOffline: boolean,
  signal?: AbortSignal,
): Promise<NoteBody | null> {
  const offline = async () => {
    const record = cacheStore ? await getOfflineNoteText(cacheStore, noteId) : null;
    return record ? { title: record.title, content: record.content, pinned: record.pinned } : null;
  };
  if (isOffline || !apiClient) {
    return offline();
  }
  try {
    const result = await apiClient.GET('/api/v1/notes/{id}', { signal, params: { path: { id: noteId } } });
    if (!result.response.ok || !result.data) {
      throw new NotesRequestError(
        result.response.status,
        notesProblemMessage(result.error, 'Could not open the note.'),
      );
    }
    // The note document carries no pin; the device copy (or false) supplies it.
    const pinned = (await offline().catch(() => null))?.pinned ?? false;
    return { title: result.data.title, content: result.data.content, pinned };
  } catch (error) {
    if (isLikelyNotesNetworkError(error)) {
      return offline();
    }
    throw error;
  }
}

/**
 * Default detail: a read-only view of the Note's Markdown, from the offline text
 * store when offline. The full editor replaces it through `renderDetailPane`.
 */
export function DefaultNotesDetailPane({ target, apiClient, cacheStore, isOffline }: NotesDetailSlotProps) {
  const { theme } = useTheme();
  const { colors, spacing, typography } = theme;
  const noteId = target.kind === 'note' ? target.noteId : null;

  const query = useQuery({
    queryKey: [...NOTES_QUERY_KEYS.root, 'detail', noteId, isOffline ? 'offline' : 'live'],
    networkMode: 'always',
    enabled: noteId !== null,
    queryFn: ({ signal }) => loadNoteBody(noteId!, apiClient, cacheStore, isOffline, signal),
  });

  if (target.kind !== 'note') {
    return (
      <View testID={target.kind === 'new' ? 'notes-detail-new' : 'notes-detail-scratchpad'} style={[styles.center, { padding: spacing.xxl, gap: spacing.sm }]}>
        <NotebookPen size={22} color={colors.textMuted} strokeWidth={1.8} />
        <Text style={[typography.bodyMedium, styles.centerText, { color: colors.textPrimary }]}>
          {target.kind === 'new' ? 'New note' : 'Scratchpad'}
        </Text>
        <Text style={[typography.secondary, styles.centerText, { color: colors.textSecondary }]}>
          Writing on mobile arrives with the Notes editor.
        </Text>
      </View>
    );
  }

  const title = query.data?.title ?? target.note?.title ?? '';
  const pinned = target.note?.pinned ?? query.data?.pinned ?? false;

  return (
    <ScrollView
      testID="notes-detail-read"
      contentContainerStyle={{ padding: spacing.lg, gap: spacing.md, paddingBottom: spacing.xxl }}
    >
      <View style={styles.titleRow}>
        {pinned ? <Pin size={15} color={colors.accentText} strokeWidth={2.1} /> : null}
        <Text testID="notes-detail-title" style={[typography.title, styles.flex, { color: colors.textPrimary }]}>
          {title.trim() || 'Untitled Note'}
        </Text>
      </View>
      {query.isPending ? (
        <Text style={[typography.secondary, { color: colors.textMuted }]}>Loading…</Text>
      ) : query.isError ? (
        <Text testID="notes-detail-error" style={[typography.secondary, { color: colors.statusErr }]}>
          {query.error instanceof Error ? query.error.message : 'Could not open the note.'}
        </Text>
      ) : query.data ? (
        <NativeMarkdownView
          testID="notes-detail-markdown"
          markdown={query.data.content}
          placeholder="Empty note"
          editableCheckboxes={false}
        />
      ) : (
        <Text testID="notes-detail-unavailable" style={[typography.secondary, { color: colors.textSecondary }]}>
          This note is not saved on this device yet. Connect to open it.
        </Text>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  center: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  centerText: {
    textAlign: 'center',
  },
  titleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  flex: {
    flex: 1,
    minWidth: 0,
  },
});
