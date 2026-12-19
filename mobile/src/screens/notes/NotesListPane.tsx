import { Pin, Plus } from 'lucide-react-native';
import React from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { usePullToRefresh } from '@/core';
import { HairlineDivider, SurfaceRow } from '@/surfaces';
import type { SyntheticNote, SyntheticNoteFolder } from '@/synthetic';
import { useTheme } from '@/theme';

export const ALL_FOLDERS_ID = 'all';
export const PINNED_NOTES_ID = 'pinned';
export const RECENT_NOTES_ID = 'recent';

export interface NotesListPaneProps {
  readonly notes: readonly SyntheticNote[];
  readonly allNotesCount: number;
  readonly folderCounts: Readonly<Record<string, number>>;
  readonly folders: readonly SyntheticNoteFolder[];
  readonly activeFolderId: string;
  readonly selectedNoteId: string | null;
  /** When true, renders the horizontal folder filter strip (standalone fallback outside AppShell). */
  readonly showFolderStrip?: boolean;
  /** When true, the folder strip sits directly below ShellHeader on bgChrome as one unified band. */
  readonly isAttachedToHeader?: boolean;
  /** Fallback sub-header used only when rendered standalone outside AppShell. */
  readonly showFallbackHeaderBar?: boolean;
  readonly onSelectFolder: (folderId: string) => void;
  readonly onSelectNote: (noteId: string) => void;
  readonly onCreateNote?: () => void;
}

/**
 * Notes list pane with unified folder filter strip and hairline rows.
 * "+ New Note" lives in ShellHeader's right action slot inside AppShell.
 */
export function NotesListPane({
  notes,
  allNotesCount,
  folderCounts,
  folders,
  activeFolderId,
  selectedNoteId,
  showFolderStrip = true,
  isAttachedToHeader = false,
  showFallbackHeaderBar = false,
  onSelectFolder,
  onSelectNote,
  onCreateNote,
}: NotesListPaneProps) {
  const { theme } = useTheme();
  const { colors, radii, spacing, surfaceMetrics, typography } = theme;
  const { refreshControl } = usePullToRefresh({ testID: 'notes-refresh-control' });

  const horizontalPadding = surfaceMetrics.itemUsesCard
    ? spacing.md
    : surfaceMetrics.contentPaddingHorizontal;

  return (
    <View testID="notes-list-pane" style={styles.container}>
      {showFallbackHeaderBar && onCreateNote ? (
        <View
          testID="notes-list-header-bar"
          style={[
            styles.headerBar,
            {
              paddingHorizontal: horizontalPadding,
              paddingVertical: spacing.sm,
              borderBottomColor: colors.borderHairline,
            },
          ]}
        >
          <View style={styles.headerMeta}>
            <Text style={[typography.bodySemibold, { color: colors.textPrimary }]}>
              {activeFolderId === ALL_FOLDERS_ID
                ? 'All Notes'
                : (folders.find((f) => f.id === activeFolderId)?.name ?? 'Notes')}
            </Text>
            <Text style={[typography.monoSmall, { color: colors.textMuted }]}>
              {notes.length}
            </Text>
          </View>

          <Pressable
            testID="notes-new-button"
            onPress={onCreateNote}
            accessibilityRole="button"
            accessibilityLabel="New note"
            style={({ pressed }) => [
              styles.newButton,
              {
                borderRadius: radii.md,
                backgroundColor: pressed ? colors.accentHover : colors.accent,
              },
            ]}
          >
            <Plus size={15} color={colors.accentFg} strokeWidth={2.25} />
            <Text style={[typography.caption, { color: colors.accentFg }]}>
              New Note
            </Text>
          </Pressable>
        </View>
      ) : null}

      {showFolderStrip ? (
        <View
          testID="notes-folder-strip-bar"
          style={[
            styles.folderStripWrap,
            {
              borderBottomColor: colors.borderHairline,
              backgroundColor: isAttachedToHeader ? colors.bgChrome : colors.bgSidebar,
            },
          ]}
        >
          <ScrollView
            testID="notes-folder-strip"
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={[
              styles.folderStrip,
              {
                paddingHorizontal: horizontalPadding,
                paddingTop: isAttachedToHeader ? 2 : 6,
                paddingBottom: 6,
                gap: spacing.xs,
              },
            ]}
          >
            <FolderChip
              id={ALL_FOLDERS_ID}
              label="All Notes"
              count={allNotesCount}
              selected={activeFolderId === ALL_FOLDERS_ID}
              isOnChrome={isAttachedToHeader}
              onPress={() => onSelectFolder(ALL_FOLDERS_ID)}
            />
            {folders.map((folder) => (
              <FolderChip
                key={folder.id}
                id={folder.id}
                label={folder.name}
                count={folderCounts[folder.id] ?? 0}
                selected={activeFolderId === folder.id}
                isOnChrome={isAttachedToHeader}
                onPress={() => onSelectFolder(folder.id)}
              />
            ))}
          </ScrollView>
        </View>
      ) : null}

      {notes.length === 0 ? (
        <ScrollView
          testID="notes-empty-list"
          alwaysBounceVertical
          refreshControl={refreshControl}
          contentContainerStyle={[styles.emptyWrap, { padding: spacing.xxl, gap: spacing.sm }]}
          showsVerticalScrollIndicator={false}
        >
          <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
            {activeFolderId === 'pinned'
              ? 'No pinned notes yet'
              : activeFolderId === 'all' || activeFolderId === 'recent'
                ? 'No notes yet'
                : 'No notes in this folder yet'}
          </Text>
          <Text
            style={[
              typography.secondary,
              styles.emptyHint,
              { color: colors.textSecondary },
            ]}
          >
            {activeFolderId === 'pinned'
              ? 'Pin a note or tap New Note above to add one here.'
              : 'Tap New Note above to create a local synthetic draft.'}
          </Text>
        </ScrollView>
      ) : (
        <ScrollView
          testID="notes-list-scroll"
          alwaysBounceVertical
          refreshControl={refreshControl}
          contentContainerStyle={{
            paddingVertical: surfaceMetrics.itemUsesCard ? spacing.md : 0,
            paddingBottom: spacing.xxl,
          }}
          showsVerticalScrollIndicator={false}
        >
          {notes.map((note, idx) => {
            const isSelected = note.id === selectedNoteId;
            return (
              <SurfaceRow
                key={note.id}
                testID={`note-row-${note.id}`}
                selected={isSelected}
                isLast={idx === notes.length - 1}
                accessibilityLabel={`${note.title}, ${note.folder_name}, updated ${note.display_updated}`}
                onPress={() => onSelectNote(note.id)}
              >
                <View style={styles.rowContent}>
                  <View style={styles.titleLine}>
                    {note.pinned ? (
                      <View
                        testID={`note-pin-indicator-${note.id}`}
                        accessibilityLabel="Pinned"
                      >
                        <Pin
                          size={13}
                          color={colors.accentText}
                          strokeWidth={2.1}
                        />
                      </View>
                    ) : null}
                    <Text
                      numberOfLines={1}
                      style={[
                        typography.bodySemibold,
                        styles.noteTitle,
                        { color: colors.textPrimary },
                      ]}
                    >
                      {note.title.trim().length > 0 ? note.title : 'Untitled note'}
                    </Text>
                    <Text
                      numberOfLines={1}
                      style={[typography.micro, { color: colors.textMuted }]}
                    >
                      {note.display_updated}
                    </Text>
                  </View>

                  <Text
                    numberOfLines={2}
                    style={[typography.secondary, { color: colors.textSecondary }]}
                  >
                    {note.preview_markdown}
                  </Text>

                  <View style={styles.metaLine}>
                    <View
                      style={[
                        styles.folderBadge,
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
                    {note.tags.slice(0, 2).map((tag) => (
                      <Text
                        key={tag}
                        numberOfLines={1}
                        style={[typography.monoSmall, { color: colors.textMuted }]}
                      >
                        {`#${tag}`}
                      </Text>
                    ))}
                  </View>
                </View>
              </SurfaceRow>
            );
          })}
          {!surfaceMetrics.itemUsesCard ? <HairlineDivider /> : null}
        </ScrollView>
      )}
    </View>
  );
}

interface FolderChipProps {
  readonly id: string;
  readonly label: string;
  readonly count: number;
  readonly selected: boolean;
  readonly isOnChrome: boolean;
  readonly onPress: () => void;
}

function FolderChip({
  id,
  label,
  count,
  selected,
  isOnChrome,
  onPress,
}: FolderChipProps) {
  const { theme, effectiveSurface } = useTheme();
  const { colors, radii, typography } = theme;
  const chipRadius = effectiveSurface === 'flat' ? radii.xs : radii.pill;

  return (
    <Pressable
      testID={`notes-folder-${id}`}
      onPress={onPress}
      accessibilityRole="tab"
      accessibilityLabel={`${label} (${count})`}
      accessibilityState={{ selected }}
      style={({ pressed }) => [
        styles.folderChip,
        {
          borderRadius: chipRadius,
          borderColor: selected ? colors.selectionBorder : colors.borderHairline,
          backgroundColor: selected
            ? colors.selectionBg
            : pressed
              ? colors.bgHover
              : isOnChrome
                ? 'transparent'
                : colors.bgSubtle,
        },
      ]}
    >
      <Text
        numberOfLines={1}
        style={[
          typography.caption,
          { color: selected ? colors.accentText : colors.textSecondary },
        ]}
      >
        {label}
      </Text>
      <Text
        style={[
          typography.monoSmall,
          styles.tabular,
          { color: selected ? colors.accentText : colors.textMuted },
        ]}
      >
        {count}
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    minHeight: 0,
  },
  headerBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderBottomWidth: 1,
    minHeight: 48,
    gap: 8,
  },
  headerMeta: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flex: 1,
    minWidth: 0,
  },
  newButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 7,
    minHeight: 34,
  },
  folderStripWrap: {
    borderBottomWidth: 1,
  },
  folderStrip: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  folderChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 5,
    minHeight: 32,
  },
  tabular: {
    fontVariant: ['tabular-nums'],
  },
  rowContent: {
    gap: 4,
  },
  titleLine: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  noteTitle: {
    flex: 1,
    minWidth: 0,
  },
  metaLine: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 8,
    marginTop: 2,
  },
  folderBadge: {
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  emptyWrap: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  emptyHint: {
    textAlign: 'center',
  },
});
