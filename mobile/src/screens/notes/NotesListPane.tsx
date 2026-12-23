import { CheckCircle2, Circle, CloudOff, Pin, PinOff, Trash2 } from 'lucide-react-native';
import React, { memo, useCallback, useMemo, useState } from 'react';
import { FlatList, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { usePullToRefresh } from '@/core';
import { SwipeableRow, type SwipeableRowAction, type SwipeSide } from '@/surfaces';
import { useTheme } from '@/theme';

import {
  PINNED_NOTES_SCOPE,
  RECENT_NOTES_SCOPE,
  isFolderScope,
  noteFolderLabel,
  type NoteFolder,
  type NoteListItem,
  type NotesLayout,
} from './notes-queries';

export interface NotesListPaneProps {
  readonly notes: readonly NoteListItem[];
  readonly foldersById: ReadonlyMap<string, NoteFolder>;
  readonly scopeId: string;
  readonly activeTags: readonly string[];
  readonly layout: NotesLayout;
  readonly selectedNoteId: string | null;
  /** Non-null while multi-select is active. */
  readonly selectedIds: ReadonlySet<string> | null;
  readonly isLoading: boolean;
  readonly error: string | null;
  readonly source: 'live' | 'offline';
  readonly hasNextPage: boolean;
  readonly onEndReached: () => void;
  readonly onRefresh: () => Promise<void>;
  readonly onPressNote: (note: NoteListItem) => void;
  readonly onLongPressNote: (note: NoteListItem) => void;
  readonly onTogglePin: (note: NoteListItem) => void;
  /** Return `false` (or resolve `false`) when delete is cancelled/failed so `SwipeableRow` restores cleanly. */
  readonly onDelete: (note: NoteListItem) => void | boolean | Promise<void | boolean>;
  /** Monotonic per-note reset counters bumped on Undo so kept-mounted rows reset from collapsed height. */
  readonly rowResetVersions?: Readonly<Record<string, number>>;
  /** Bulk bar or other footer chrome pinned under the list. */
  readonly footer?: React.ReactNode;
}

function formatUpdated(iso: string, now: Date = new Date()): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return '';
  }
  const sameDay = date.toDateString() === now.toDateString();
  if (sameDay) {
    return date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  }
  const sameYear = date.getFullYear() === now.getFullYear();
  return date.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    ...(sameYear ? {} : { year: 'numeric' }),
  });
}

function emptyCopy(scopeId: string, activeTags: readonly string[]): { title: string; hint: string } {
  if (activeTags.length > 0) {
    return { title: 'No notes with these tags', hint: 'Clear tags in the drawer to see more notes.' };
  }
  if (scopeId === RECENT_NOTES_SCOPE) {
    return { title: 'No recent notes', hint: 'Notes you edit will show up here, newest first.' };
  }
  if (scopeId === PINNED_NOTES_SCOPE) {
    return { title: 'No pinned notes', hint: 'Swipe right on a note to pin it here.' };
  }
  if (isFolderScope(scopeId)) {
    return { title: 'No notes in this folder', hint: 'Tap New to write one here.' };
  }
  return { title: 'No notes yet', hint: 'Tap New to write your first note.' };
}

/**
 * Virtualized Notes list: synced density, pinned notes on top, fixed bouncy swipes
 * (right = Pin/Unpin, left = Delete), and long-press multi-select.
 */
export function NotesListPane({
  notes,
  foldersById,
  scopeId,
  activeTags,
  layout,
  selectedNoteId,
  selectedIds,
  isLoading,
  error,
  source,
  hasNextPage,
  onEndReached,
  onRefresh,
  onPressNote,
  onLongPressNote,
  onTogglePin,
  onDelete,
  rowResetVersions,
  footer,
}: NotesListPaneProps) {
  const { theme } = useTheme();
  const { colors, spacing, surfaceMetrics, typography } = theme;
  const { refreshControl } = usePullToRefresh({ testID: 'notes-refresh-control', onRefresh });
  const [openSwipe, setOpenSwipe] = useState<{ readonly id: string; readonly side: SwipeSide } | null>(
    null,
  );

  const handleOpenSide = useCallback((id: string, side: SwipeSide | null) => {
    setOpenSwipe((prev) => (side ? { id, side } : prev?.id === id ? null : prev));
  }, []);

  const handleScrollBeginDrag = useCallback(() => {
    setOpenSwipe(null);
  }, []);

  const keyExtractor = useCallback((item: NoteListItem) => item.id, []);

  const listExtraData = useMemo(
    () => ({
      layout,
      selectedNoteId,
      selectedIds,
      openSwipe,
      rowResetVersions,
    }),
    [layout, openSwipe, rowResetVersions, selectedIds, selectedNoteId],
  );

  const renderItem = useCallback(
    ({ item, index }: { item: NoteListItem; index: number }) => (
      <NoteListRow
        note={item}
        folderLabel={noteFolderLabel(item, foldersById)}
        layout={layout}
        selected={selectedIds ? false : item.id === selectedNoteId}
        multiSelectActive={selectedIds !== null}
        multiSelected={selectedIds?.has(item.id) ?? false}
        isLast={index === notes.length - 1}
        openSide={openSwipe?.id === item.id ? openSwipe.side : null}
        resetKey={`${item.id}:${rowResetVersions?.[item.id] ?? 0}`}
        onOpenSideChange={handleOpenSide}
        onPress={onPressNote}
        onLongPress={onLongPressNote}
        onTogglePin={onTogglePin}
        onDelete={onDelete}
      />
    ),
    [
      foldersById,
      handleOpenSide,
      layout,
      notes.length,
      onDelete,
      onLongPressNote,
      onPressNote,
      onTogglePin,
      openSwipe,
      rowResetVersions,
      selectedIds,
      selectedNoteId,
    ],
  );

  const offlineBanner =
    source === 'offline' ? (
      <View
        testID="notes-offline-source"
        style={[styles.offlineBanner, { paddingHorizontal: surfaceMetrics.contentPaddingHorizontal }]}
      >
        <CloudOff size={13} color={colors.textMuted} strokeWidth={2} />
        <Text style={[typography.caption, { color: colors.textMuted }]}>
          Showing notes saved on this device
        </Text>
      </View>
    ) : null;

  const empty = useMemo(() => emptyCopy(scopeId, activeTags), [activeTags, scopeId]);

  if (notes.length === 0) {
    return (
      <View testID="notes-list-pane" style={styles.container}>
        {offlineBanner}
        <ScrollView
          testID="notes-empty-list"
          alwaysBounceVertical
          refreshControl={refreshControl}
          contentContainerStyle={[styles.emptyWrap, { padding: spacing.xxl, gap: spacing.sm }]}
          showsVerticalScrollIndicator={false}
        >
          {isLoading ? (
            <Text testID="notes-list-loading" style={[typography.secondary, { color: colors.textSecondary }]}>
              Loading notes…
            </Text>
          ) : error ? (
            <Text testID="notes-list-error" style={[typography.secondary, styles.center, { color: colors.statusErr }]}>
              {error}
            </Text>
          ) : (
            <>
              <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>{empty.title}</Text>
              <Text style={[typography.secondary, styles.center, { color: colors.textSecondary }]}>
                {empty.hint}
              </Text>
            </>
          )}
        </ScrollView>
        {footer}
      </View>
    );
  }

  return (
    <View testID="notes-list-pane" style={styles.container}>
      {offlineBanner}
      <FlatList
        testID="notes-flatlist"
        data={notes}
        keyExtractor={keyExtractor}
        removeClippedSubviews={false}
        renderItem={renderItem}
        extraData={listExtraData}
        refreshControl={refreshControl}
        onEndReached={hasNextPage ? onEndReached : undefined}
        onEndReachedThreshold={0.5}
        onScrollBeginDrag={handleScrollBeginDrag}
        initialNumToRender={20}
        maxToRenderPerBatch={20}
        windowSize={11}
        contentContainerStyle={{
          paddingTop: surfaceMetrics.itemUsesCard ? spacing.md : 0,
          paddingBottom: spacing.xxl,
        }}
        showsVerticalScrollIndicator={false}
      />
      {footer}
    </View>
  );
}

interface NoteListRowProps {
  readonly note: NoteListItem;
  readonly folderLabel: string;
  readonly layout: NotesLayout;
  readonly selected: boolean;
  readonly multiSelectActive: boolean;
  readonly multiSelected: boolean;
  readonly isLast: boolean;
  readonly openSide: SwipeSide | null;
  readonly resetKey: string;
  readonly onOpenSideChange: (id: string, side: SwipeSide | null) => void;
  readonly onPress: (note: NoteListItem) => void;
  readonly onLongPress: (note: NoteListItem) => void;
  readonly onTogglePin: (note: NoteListItem) => void;
  readonly onDelete: (note: NoteListItem) => void | boolean | Promise<void | boolean>;
}

const NoteListRow = memo(function NoteListRow({
  note,
  folderLabel,
  layout,
  selected,
  multiSelectActive,
  multiSelected,
  isLast,
  openSide,
  resetKey,
  onOpenSideChange,
  onPress,
  onLongPress,
  onTogglePin,
  onDelete,
}: NoteListRowProps) {
  const { theme } = useTheme();
  const { colors, radii, spacing, surfaceMetrics, typography } = theme;
  const isCard = surfaceMetrics.itemUsesCard;
  const compact = layout === 'compact';
  const title = note.title.trim() || 'Untitled Note';
  const highlighted = selected || multiSelected;

  const handleRowOpenSideChange = useCallback(
    (side: SwipeSide | null) => {
      onOpenSideChange(note.id, side);
    },
    [note.id, onOpenSideChange],
  );

  const handleRowPress = useCallback(() => {
    onPress(note);
  }, [note, onPress]);

  const handleRowLongPress = useCallback(() => {
    onLongPress(note);
  }, [note, onLongPress]);

  const rightActions = useMemo<readonly SwipeableRowAction[]>(
    () => [
      {
        key: 'pin',
        label: note.pinned ? 'Unpin' : 'Pin',
        tone: 'accent',
        kind: 'in-place',
        testID: `note-swipe-pin-${note.id}`,
        commitTestID: `note-swipe-pin-commit-${note.id}`,
        accessibilityLabel: note.pinned ? `Unpin ${title}` : `Pin ${title}`,
        icon: (fg) =>
          note.pinned ? (
            <PinOff size={18} color={fg} strokeWidth={2.1} />
          ) : (
            <Pin size={18} color={fg} strokeWidth={2.1} />
          ),
        onPress: () => onTogglePin(note),
      },
    ],
    [note, onTogglePin, title],
  );

  const leftActions = useMemo<readonly SwipeableRowAction[]>(
    () => [
      {
        key: 'delete',
        label: 'Move to Trash',
        shortLabel: 'Trash',
        tone: 'danger',
        kind: 'removing',
        testID: `note-swipe-delete-${note.id}`,
        commitTestID: `note-swipe-delete-commit-${note.id}`,
        accessibilityLabel: `Move ${title} to Trash`,
        icon: (fg) => <Trash2 size={18} color={fg} strokeWidth={2.1} />,
        onPress: () => onDelete(note),
      },
    ],
    [note, onDelete, title],
  );

  const foregroundStyle = useMemo(
    () => ({ backgroundColor: isCard ? colors.bgElevated : colors.bgCanvas }),
    [colors.bgCanvas, colors.bgElevated, isCard],
  );

  const updated = formatUpdated(note.modifiedAt);

  const content = (
    <Pressable
      testID={`note-row-${note.id}`}
      onPress={handleRowPress}
      onLongPress={handleRowLongPress}
      delayLongPress={350}
      accessibilityRole="button"
      accessibilityLabel={`${note.pinned ? 'Pinned, ' : ''}${title}${folderLabel ? `, ${folderLabel}` : ''}${updated ? `, updated ${updated}` : ''}`}
      accessibilityState={{ selected: highlighted }}
      style={({ pressed }) => [
        styles.rowBase,
        isCard
          ? {
              borderRadius: surfaceMetrics.itemRadius,
              borderWidth: 1,
              borderColor: highlighted ? colors.selectionBorder : colors.borderHairline,
              backgroundColor: highlighted ? colors.selectionBg : pressed ? colors.bgHover : colors.bgElevated,
              paddingHorizontal: spacing.lg,
              paddingVertical: compact ? spacing.sm : spacing.md,
            }
          : {
              borderBottomWidth: isLast ? 0 : 1,
              borderBottomColor: colors.borderHairline,
              backgroundColor: highlighted ? colors.selectionBg : pressed ? colors.bgHover : colors.bgCanvas,
              paddingHorizontal: surfaceMetrics.contentPaddingHorizontal,
              paddingVertical: compact ? spacing.sm : spacing.md,
            },
      ]}
    >
      {highlighted && !isCard ? (
        <View pointerEvents="none" style={[styles.activeEdge, { backgroundColor: colors.accentText }]} />
      ) : null}
      <View style={styles.rowLayout}>
        {multiSelectActive ? (
          <View testID={`note-select-${note.id}`}>
            {multiSelected ? (
              <CheckCircle2 size={20} color={colors.accentText} strokeWidth={2} />
            ) : (
              <Circle size={20} color={colors.textMuted} strokeWidth={1.8} />
            )}
          </View>
        ) : null}
        <View style={styles.rowText}>
          <View style={styles.titleLine}>
            {note.pinned ? (
              <View testID={`note-pin-indicator-${note.id}`}>
                <Pin size={13} color={colors.accentText} strokeWidth={2.1} />
              </View>
            ) : null}
            <Text
              numberOfLines={1}
              style={[typography.bodySemibold, styles.flexText, { color: colors.textPrimary }]}
            >
              {title}
            </Text>
            <Text numberOfLines={1} style={[typography.micro, { color: colors.textMuted }]}>
              {updated}
            </Text>
          </View>
          {!compact && note.preview ? (
            <Text
              testID={`note-preview-${note.id}`}
              numberOfLines={2}
              style={[typography.secondary, { color: colors.textSecondary }]}
            >
              {note.preview}
            </Text>
          ) : null}
          {!compact ? (
            <View style={styles.metaLine}>
              {folderLabel ? (
                <View style={[styles.folderBadge, { backgroundColor: colors.badgeBg, borderRadius: radii.xs }]}>
                  <Text numberOfLines={1} style={[typography.micro, { color: colors.badgeText }]}>
                    {folderLabel}
                  </Text>
                </View>
              ) : null}
              {note.tags.slice(0, 3).map((tag) => (
                <Text key={tag} numberOfLines={1} style={[typography.monoSmall, { color: colors.textMuted }]}>
                  {`#${tag}`}
                </Text>
              ))}
            </View>
          ) : null}
        </View>
      </View>
    </Pressable>
  );

  return (
    <SwipeableRow
      testID={`note-swipe-row-${note.id}`}
      panTestID={`note-row-pan-${note.id}`}
      trayTestID={`note-row-tray-${note.id}`}
      rightActions={rightActions}
      leftActions={leftActions}
      enableFullSwipeRight
      enableFullSwipeLeft
      enabled={!multiSelectActive}
      openSide={openSide}
      resetKey={resetKey}
      onOpenSideChange={handleRowOpenSideChange}
      foregroundStyle={foregroundStyle}
      containerStyle={
        isCard
          ? {
              marginHorizontal: spacing.md,
              marginBottom: isLast ? 0 : surfaceMetrics.itemGap,
              borderRadius: surfaceMetrics.itemRadius,
              overflow: 'hidden',
            }
          : undefined
      }
    >
      {content}
    </SwipeableRow>
  );
});

const styles = StyleSheet.create({
  container: {
    flex: 1,
    minHeight: 0,
  },
  offlineBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingVertical: 6,
  },
  emptyWrap: {
    flexGrow: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  center: {
    textAlign: 'center',
  },
  rowBase: {
    position: 'relative',
    minHeight: 44,
  },
  activeEdge: {
    position: 'absolute',
    left: 0,
    top: 6,
    bottom: 6,
    width: 2.5,
    borderRadius: 1,
  },
  rowLayout: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  rowText: {
    flex: 1,
    minWidth: 0,
    gap: 4,
  },
  titleLine: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  flexText: {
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
});
