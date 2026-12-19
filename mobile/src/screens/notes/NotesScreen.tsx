import { Plus } from 'lucide-react-native';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import {
  ShellHeaderPicker,
  useOptionalShell,
  useShellHeaderSlot,
  type ShellHeaderPickerOption,
  type ShellHeaderSlotConfig,
} from '@/navigation';
import { TwoPaneLayout } from '@/surfaces';
import {
  syntheticNoteFolders,
  syntheticNotes,
  type SyntheticNote,
} from '@/synthetic';
import { useTheme } from '@/theme';

import { deriveNotePreview } from './formatting';
import { NoteEditorPane } from './NoteEditorPane';
import {
  ALL_FOLDERS_ID,
  NotesListPane,
  PINNED_NOTES_ID,
  RECENT_NOTES_ID,
} from './NotesListPane';

/**
 * Prototype Notes screen on deterministic synthetic data with folder filtering,
 * local draft creation, responsive 1-pane / 2-pane layout, and the native
 * keyboard-attached Markdown formatting bar proof.
 */
export function NotesScreen() {
  const shell = useOptionalShell();
  const { theme } = useTheme();
  const { colors, radii, spacing, typography } = theme;

  const [notes, setNotes] = useState<readonly SyntheticNote[]>(() => [
    ...syntheticNotes,
  ]);
  const [activeFolderId, setActiveFolderId] = useState<string>(ALL_FOLDERS_ID);
  const [selectedNoteId, setSelectedNoteId] = useState<string | null>(
    syntheticNotes[0]?.id ?? null,
  );
  const [detailOpen, setDetailOpen] = useState(false);
  const draftCounterRef = useRef(1);

  const lastReselectRef = useRef(shell?.reselectCount ?? 0);
  useEffect(() => {
    if (
      shell &&
      shell.reselectRoute === 'notes' &&
      shell.reselectCount !== lastReselectRef.current
    ) {
      lastReselectRef.current = shell.reselectCount;
      setDetailOpen(false);
    }
  }, [shell]);

  const folderCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const folder of syntheticNoteFolders) {
      counts[folder.id] = 0;
    }
    for (const note of notes) {
      counts[note.note_folder_id] = (counts[note.note_folder_id] ?? 0) + 1;
    }
    return counts;
  }, [notes]);

  const pinnedCount = useMemo(
    () => notes.filter((n) => n.pinned).length,
    [notes],
  );

  const visibleNotes = useMemo(() => {
    if (activeFolderId === PINNED_NOTES_ID) {
      return notes.filter((n) => n.pinned);
    }
    if (activeFolderId === RECENT_NOTES_ID) {
      return [...notes].sort((a, b) =>
        b.modified_at.localeCompare(a.modified_at),
      );
    }
    const filtered =
      activeFolderId === ALL_FOLDERS_ID
        ? notes
        : notes.filter((n) => n.note_folder_id === activeFolderId);

    // Keep pinned notes at the top while preserving relative order.
    const pinned = filtered.filter((n) => n.pinned);
    const unpinned = filtered.filter((n) => !n.pinned);
    return [...pinned, ...unpinned];
  }, [notes, activeFolderId]);

  const selectedNote = useMemo(() => {
    if (selectedNoteId) {
      const exact = notes.find((n) => n.id === selectedNoteId);
      if (exact) {
        return exact;
      }
    }
    return visibleNotes[0] ?? notes[0] ?? null;
  }, [notes, selectedNoteId, visibleNotes]);

  const handleSelectFolder = useCallback(
    (folderId: string) => {
      setActiveFolderId(folderId);
      setDetailOpen(false);
      const matching =
        folderId === ALL_FOLDERS_ID || folderId === RECENT_NOTES_ID
          ? notes
          : folderId === PINNED_NOTES_ID
            ? notes.filter((n) => n.pinned)
            : notes.filter((n) => n.note_folder_id === folderId);
      if (
        matching.length > 0 &&
        !matching.some((n) => n.id === selectedNoteId)
      ) {
        setSelectedNoteId(matching[0]?.id ?? null);
      }
    },
    [notes, selectedNoteId],
  );

  const handleSelectNote = useCallback((noteId: string) => {
    setSelectedNoteId(noteId);
    setDetailOpen(true);
  }, []);

  const handleCreateNote = useCallback(() => {
    const targetFolder =
      (activeFolderId !== ALL_FOLDERS_ID
        ? syntheticNoteFolders.find((f) => f.id === activeFolderId)
        : undefined) ?? syntheticNoteFolders[0];
    if (!targetFolder) {
      return;
    }

    const draftNumber = draftCounterRef.current++;
    const title = draftNumber === 1 ? 'Untitled Note' : `Untitled Note ${draftNumber}`;
    const id = `nte_draft_${draftNumber}`;
    const newNote: SyntheticNote = {
      id,
      title,
      name: `${title}.md`,
      path: `${targetFolder.path}/${title}.md`,
      rel_path: `${targetFolder.name}/${title}.md`,
      note_folder_id: targetFolder.id,
      folder_name: targetFolder.name,
      pinned: activeFolderId === PINNED_NOTES_ID,
      tags: ['draft'],
      modified_at: new Date().toISOString(),
      display_updated: 'Just now',
      size_bytes: 0,
      preview_markdown: 'Empty note — tap to start writing.',
      content: '',
    };

    setNotes((prev) => [newNote, ...prev]);
    setSelectedNoteId(id);
    setDetailOpen(true);
  }, [activeFolderId]);

  const handleChangeTitle = useCallback((noteId: string, nextTitle: string) => {
    const nowIso = new Date().toISOString();
    setNotes((prev) =>
      prev.map((item) =>
        item.id === noteId
          ? {
              ...item,
              title: nextTitle,
              name: `${nextTitle.trim() || 'Untitled'}.md`,
              modified_at: nowIso,
              display_updated: 'Just now',
            }
          : item,
      ),
    );
  }, []);

  const handleChangeContent = useCallback(
    (noteId: string, nextContent: string) => {
      const nowIso = new Date().toISOString();
      setNotes((prev) =>
        prev.map((item) =>
          item.id === noteId
            ? {
                ...item,
                content: nextContent,
                preview_markdown: deriveNotePreview(nextContent),
                size_bytes: nextContent.length,
                modified_at: nowIso,
                display_updated: 'Just now',
              }
            : item,
        ),
      );
    },
    [],
  );

  const handleTogglePin = useCallback((noteId: string) => {
    setNotes((prev) =>
      prev.map((item) =>
        item.id === noteId ? { ...item, pinned: !item.pinned } : item,
      ),
    );
  }, []);

  const folderPickerOptions = useMemo<readonly ShellHeaderPickerOption[]>(
    () => [
      {
        id: ALL_FOLDERS_ID,
        label: 'All Notes',
        count: notes.length,
        testID: 'notes-folder-all',
      },
      {
        id: PINNED_NOTES_ID,
        label: 'Pinned',
        count: pinnedCount,
        testID: 'notes-view-pinned',
      },
      {
        id: RECENT_NOTES_ID,
        label: 'Recent',
        count: notes.length,
        testID: 'notes-view-recent',
      },
      ...syntheticNoteFolders.map((folder) => ({
        id: folder.id,
        label: folder.name,
        count: folderCounts[folder.id] ?? 0,
        testID: `notes-folder-${folder.id}`,
      })),
    ],
    [folderCounts, notes.length, pinnedCount],
  );

  const headerSlot = useMemo<ShellHeaderSlotConfig>(
    () => ({
      title: (
        <ShellHeaderPicker
          testID="notes-folder-picker"
          menuTitle="Folders"
          accessibilityPrefix="Notes folder"
          selectedId={activeFolderId}
          options={folderPickerOptions}
          showTriggerCount
          triggerCountTestID="notes-folder-picker-count"
          onSelect={handleSelectFolder}
        />
      ),
      rightActions: (
        <Pressable
          testID="notes-new-button"
          onPress={handleCreateNote}
          accessibilityRole="button"
          accessibilityLabel="New note"
          style={styles.headerNewButtonTarget}
        >
          {({ pressed }) => (
            <View
              style={[
                styles.headerNewButtonPill,
                {
                  borderRadius: radii.xs,
                  backgroundColor: pressed ? colors.accentHover : colors.accent,
                },
              ]}
            >
              <Plus size={15} color={colors.accentFg} strokeWidth={2.25} />
              <Text style={[typography.caption, { color: colors.accentFg }]}>
                New Note
              </Text>
            </View>
          )}
        </Pressable>
      ),
      hasAttachedStrip: false,
    }),
    [
      activeFolderId,
      colors.accent,
      colors.accentFg,
      colors.accentHover,
      folderPickerOptions,
      handleCreateNote,
      handleSelectFolder,
      radii.xs,
      typography.caption,
    ],
  );

  const inShellHeader = useShellHeaderSlot('notes', headerSlot);

  const listPane = (
    <NotesListPane
      notes={visibleNotes}
      allNotesCount={notes.length}
      folderCounts={folderCounts}
      folders={syntheticNoteFolders}
      activeFolderId={activeFolderId}
      selectedNoteId={selectedNote?.id ?? null}
      showFolderStrip={!inShellHeader}
      showFallbackHeaderBar={!inShellHeader}
      onSelectFolder={handleSelectFolder}
      onSelectNote={handleSelectNote}
      onCreateNote={handleCreateNote}
    />
  );

  const detailPane = selectedNote ? (
    <NoteEditorPane
      note={selectedNote}
      onChangeTitle={handleChangeTitle}
      onChangeContent={handleChangeContent}
      onTogglePin={handleTogglePin}
    />
  ) : (
    <View style={[styles.emptyDetail, { padding: spacing.xxl }]}>
      <Text style={[typography.bodyMedium, { color: colors.textSecondary }]}>
        Select a note or create a new draft to start writing.
      </Text>
    </View>
  );

  return (
    <TwoPaneLayout
      testID="notes-screen"
      listPane={listPane}
      detailPane={detailPane}
      hasSelection={Boolean(selectedNote)}
      isDetailOpen={detailOpen}
      onBack={() => setDetailOpen(false)}
      backLabel="Notes"
    />
  );
}

const styles = StyleSheet.create({
  headerNewButtonTarget: {
    minHeight: 44,
    minWidth: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerNewButtonPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 10,
    height: 32,
  },
  emptyDetail: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
