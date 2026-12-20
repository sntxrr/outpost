import React, { useCallback, useMemo, useRef, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { useResponsiveLayout } from '@/layout';
import {
  AppDrawer,
  AppDrawerTitleTrigger,
  ShellHeaderNewButton,
  resolveAppDrawerMode,
  useIsShellRouteActive,
  useShellHeaderSlot,
  useShellRouteReselect,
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
  NotesDrawerContent,
  RECENTLY_DELETED_NOTES_ID,
  SCRATCHPAD_NOTES_ID,
  type NotesTagCount,
} from './NotesDrawerContent';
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
  const layout = useResponsiveLayout();
  const { theme } = useTheme();
  const { colors, spacing, typography } = theme;
  const drawerMode = resolveAppDrawerMode(layout.windowWidth, layout.isPhone);

  const [notes, setNotes] = useState<readonly SyntheticNote[]>(() => [
    ...syntheticNotes,
  ]);
  const [activeFolderId, setActiveFolderId] = useState<string>(ALL_FOLDERS_ID);
  const [activeTags, setActiveTags] = useState<readonly string[]>([]);
  const [drawerOpen, setDrawerOpen] = useState<boolean>(
    () => drawerMode === 'persistent',
  );
  const [selectedNoteId, setSelectedNoteId] = useState<string | null>(
    syntheticNotes[0]?.id ?? null,
  );
  const [detailOpen, setDetailOpen] = useState(false);
  const draftCounterRef = useRef(1);

  const isRouteActive = useIsShellRouteActive('notes');
  const [prevRouteActive, setPrevRouteActive] = useState(isRouteActive);
  if (prevRouteActive !== isRouteActive) {
    setPrevRouteActive(isRouteActive);
    if (!isRouteActive && drawerMode === 'overlay') {
      setDrawerOpen(false);
    }
  }

  const handleReselect = useCallback(() => {
    setDetailOpen(false);
  }, []);
  useShellRouteReselect('notes', handleReselect);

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

  const tagCounts = useMemo<readonly NotesTagCount[]>(() => {
    const map = new Map<string, number>();
    for (const note of notes) {
      for (const tag of note.tags) {
        map.set(tag, (map.get(tag) ?? 0) + 1);
      }
    }
    return [...map.entries()]
      .map(([tag, count]) => ({ tag, count }))
      .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
  }, [notes]);

  const visibleNotes = useMemo(() => {
    if (activeFolderId === RECENTLY_DELETED_NOTES_ID) {
      return [];
    }
    let base: readonly SyntheticNote[];
    if (activeFolderId === PINNED_NOTES_ID) {
      base = notes.filter((n) => n.pinned);
    } else if (activeFolderId === RECENT_NOTES_ID) {
      base = [...notes].sort((a, b) =>
        b.modified_at.localeCompare(a.modified_at),
      );
    } else if (activeFolderId === SCRATCHPAD_NOTES_ID) {
      base = notes.slice(0, 1);
    } else {
      const filtered =
        activeFolderId === ALL_FOLDERS_ID
          ? notes
          : notes.filter((n) => n.note_folder_id === activeFolderId);

      // Keep pinned notes at the top while preserving relative order.
      const pinned = filtered.filter((n) => n.pinned);
      const unpinned = filtered.filter((n) => !n.pinned);
      base = [...pinned, ...unpinned];
    }

    if (activeTags.length === 0) {
      return base;
    }
    return base.filter((note) =>
      activeTags.every((tag) => note.tags.includes(tag)),
    );
  }, [notes, activeFolderId, activeTags]);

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
      if (drawerMode === 'overlay') {
        setDrawerOpen(false);
      }
      const matching =
        folderId === ALL_FOLDERS_ID || folderId === RECENT_NOTES_ID
          ? notes
          : folderId === PINNED_NOTES_ID
            ? notes.filter((n) => n.pinned)
            : folderId === RECENTLY_DELETED_NOTES_ID
              ? []
              : folderId === SCRATCHPAD_NOTES_ID
                ? notes.slice(0, 1)
                : notes.filter((n) => n.note_folder_id === folderId);
      if (
        matching.length > 0 &&
        !matching.some((n) => n.id === selectedNoteId)
      ) {
        setSelectedNoteId(matching[0]?.id ?? null);
      }
    },
    [drawerMode, notes, selectedNoteId],
  );

  const handleToggleTag = useCallback((tag: string) => {
    setActiveTags((prev) =>
      prev.includes(tag) ? prev.filter((item) => item !== tag) : [...prev, tag],
    );
    setDetailOpen(false);
  }, []);

  const handleClearTags = useCallback(() => {
    setActiveTags([]);
  }, []);

  const handleToggleDrawer = useCallback(() => {
    setDrawerOpen((prev) => !prev);
  }, []);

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

  const activeScopeTitle = useMemo(() => {
    if (activeFolderId === ALL_FOLDERS_ID) {
      return 'All Notes';
    }
    if (activeFolderId === PINNED_NOTES_ID) {
      return 'Pinned';
    }
    if (activeFolderId === RECENT_NOTES_ID) {
      return 'Recent';
    }
    if (activeFolderId === SCRATCHPAD_NOTES_ID) {
      return 'Scratchpad';
    }
    if (activeFolderId === RECENTLY_DELETED_NOTES_ID) {
      return 'Recently deleted';
    }
    return (
      syntheticNoteFolders.find((folder) => folder.id === activeFolderId)?.name ??
      'Notes'
    );
  }, [activeFolderId]);

  const headerSlot = useMemo<ShellHeaderSlotConfig>(
    () => ({
      title: (
        <AppDrawerTitleTrigger
          testID="notes-folder-picker"
          title={activeScopeTitle}
          open={drawerOpen}
          onPress={handleToggleDrawer}
          accessibilityLabel={`Notes: ${activeScopeTitle}`}
        />
      ),
      rightActions: (
        <ShellHeaderNewButton
          testID="notes-new-button"
          accessibilityLabel="New note"
          onPress={handleCreateNote}
        />
      ),
      hasAttachedStrip: false,
    }),
    [activeScopeTitle, drawerOpen, handleCreateNote, handleToggleDrawer],
  );

  const inShellHeader = useShellHeaderSlot('notes', headerSlot);

  const drawerContent = useMemo(
    () => (
      <NotesDrawerContent
        folders={syntheticNoteFolders}
        folderCounts={folderCounts}
        totalCount={notes.length}
        pinnedCount={pinnedCount}
        activeScopeId={activeFolderId}
        tags={tagCounts}
        activeTags={activeTags}
        onSelectScope={handleSelectFolder}
        onToggleTag={handleToggleTag}
        onClearTags={handleClearTags}
      />
    ),
    [
      activeFolderId,
      activeTags,
      folderCounts,
      handleClearTags,
      handleSelectFolder,
      handleToggleTag,
      notes.length,
      pinnedCount,
      tagCounts,
    ],
  );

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
    <AppDrawer
      testID="notes-app-drawer"
      title="Notes"
      open={drawerOpen}
      onOpenChange={setDrawerOpen}
      drawerContent={drawerContent}
    >
      <TwoPaneLayout
        testID="notes-screen"
        listPane={listPane}
        detailPane={detailPane}
        hasSelection={Boolean(selectedNote)}
        isDetailOpen={detailOpen}
        onBack={() => setDetailOpen(false)}
        backLabel="Notes"
      />
    </AppDrawer>
  );
}

const styles = StyleSheet.create({
  emptyDetail: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
