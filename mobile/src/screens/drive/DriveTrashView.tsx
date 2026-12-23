import { File, Folder, RotateCcw, Trash2, WifiOff } from 'lucide-react-native';
import React from 'react';
import { ActivityIndicator, FlatList, Pressable, StyleSheet, Text, View } from 'react-native';

import { chromeMetrics, useTheme } from '@/theme';

import { formatDriveDate, formatDriveSize, NEEDS_CONNECTION, pluralize, type DriveTrashItem } from './drive-logic';

export interface DriveTrashViewProps {
  readonly items: readonly DriveTrashItem[];
  readonly retentionDays: number | null;
  readonly isLoading: boolean;
  readonly errorMessage: string | null;
  readonly isOffline: boolean;
  readonly busyId: string | null;
  readonly hasMore: boolean;
  readonly refreshControl?: React.ReactElement;
  readonly onLoadMore: () => void;
  readonly onRestore: (item: DriveTrashItem) => void;
  readonly onDeleteForever: (item: DriveTrashItem) => void;
  readonly onEmptyTrash: () => void;
  readonly onRetry: () => void;
}

function trashItemName(item: DriveTrashItem): string {
  const parts = item.original_path.split('/').filter(Boolean);
  return parts.at(-1) ?? item.original_path;
}

/** Drive Trash: Restore, Delete forever and Empty Trash, all online only. */
export function DriveTrashView({
  items,
  retentionDays,
  isLoading,
  errorMessage,
  isOffline,
  busyId,
  hasMore,
  refreshControl,
  onLoadMore,
  onRestore,
  onDeleteForever,
  onEmptyTrash,
  onRetry,
}: DriveTrashViewProps) {
  const { theme } = useTheme();
  const { colors, radii, spacing, typography } = theme;
  const actionsDisabled = isOffline || busyId !== null;

  const header = (
    <View style={[styles.header, { padding: spacing.md, gap: spacing.sm, borderBottomColor: colors.borderHairline }]}>
      {retentionDays !== null ? (
        <Text style={[typography.caption, { color: colors.textMuted }]}>
          {`Items in Trash are deleted permanently after ${pluralize(retentionDays, 'day', 'days')}.`}
        </Text>
      ) : null}
      {isOffline ? (
        <View testID="drive-trash-offline-hint" style={styles.hintRow}>
          <WifiOff size={14} color={colors.statusWarn} />
          <Text style={[typography.caption, { color: colors.statusWarn }]}>
            {`${NEEDS_CONNECTION}: restoring and deleting need the server.`}
          </Text>
        </View>
      ) : null}
      {items.length > 0 ? (
        <Pressable
          testID="drive-trash-empty"
          onPress={onEmptyTrash}
          disabled={actionsDisabled}
          accessibilityRole="button"
          accessibilityLabel="Empty Trash"
          accessibilityState={{ disabled: actionsDisabled }}
          style={({ pressed }) => [
            styles.emptyButton,
            {
              borderRadius: radii.sm,
              borderColor: actionsDisabled ? colors.borderHairline : colors.statusErr,
              backgroundColor: pressed && !actionsDisabled ? colors.bgHover : 'transparent',
            },
          ]}
        >
          <Trash2 size={14} color={actionsDisabled ? colors.textMuted : colors.statusErr} />
          <Text style={[typography.caption, { color: actionsDisabled ? colors.textMuted : colors.statusErr, fontWeight: '600' }]}>
            Empty Trash
          </Text>
        </Pressable>
      ) : null}
    </View>
  );

  return (
    <FlatList<DriveTrashItem>
      testID="drive-trash-list"
      data={items}
      keyExtractor={(item) => item.id}
      removeClippedSubviews={false}
      refreshControl={refreshControl}
      ListHeaderComponent={header}
      onEndReached={hasMore ? onLoadMore : undefined}
      onEndReachedThreshold={0.5}
      ListEmptyComponent={
        isLoading ? (
          <ActivityIndicator style={{ margin: spacing.xl }} color={colors.textMuted} />
        ) : errorMessage ? (
          <View style={[styles.empty, { padding: spacing.xl, gap: spacing.sm }]}>
            <Text style={[typography.secondary, { color: colors.textSecondary }]}>{errorMessage}</Text>
            <Pressable testID="drive-trash-retry" onPress={onRetry} accessibilityRole="button">
              <Text style={[typography.caption, { color: colors.accentText }]}>Try again</Text>
            </Pressable>
          </View>
        ) : (
          <View style={[styles.empty, { padding: spacing.xl }]}>
            <Text testID="drive-trash-empty-state" style={[typography.secondary, { color: colors.textMuted }]}>
              Trash is empty.
            </Text>
          </View>
        )
      }
      renderItem={({ item }) => {
        const Icon = item.kind === 'folder' ? Folder : File;
        const busy = busyId === item.id;
        return (
          <View
            testID={`drive-trash-row-${item.id}`}
            style={[styles.row, { paddingHorizontal: spacing.md, borderBottomColor: colors.borderHairline }]}
          >
            <Icon size={18} color={colors.textMuted} />
            <View style={styles.flex}>
              <Text numberOfLines={1} style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                {trashItemName(item)}
              </Text>
              <Text numberOfLines={1} style={[typography.caption, { color: colors.textMuted }]}>
                {`${item.original_path} · ${formatDriveSize(item.size_bytes)} · Deletes ${formatDriveDate(item.expires_at)}`}
              </Text>
            </View>
            {busy ? <ActivityIndicator color={colors.textMuted} /> : null}
            <Pressable
              testID={`drive-trash-row-${item.id}-restore`}
              onPress={() => onRestore(item)}
              disabled={actionsDisabled}
              accessibilityRole="button"
              accessibilityLabel={`Restore ${trashItemName(item)}`}
              accessibilityState={{ disabled: actionsDisabled }}
              style={({ pressed }) => [styles.iconButton, { borderRadius: radii.sm }, pressed && { backgroundColor: colors.bgHover }]}
            >
              <RotateCcw size={17} color={actionsDisabled ? colors.textMuted : colors.accentText} />
            </Pressable>
            <Pressable
              testID={`drive-trash-row-${item.id}-delete`}
              onPress={() => onDeleteForever(item)}
              disabled={actionsDisabled}
              accessibilityRole="button"
              accessibilityLabel={`Delete ${trashItemName(item)} permanently`}
              accessibilityState={{ disabled: actionsDisabled }}
              style={({ pressed }) => [styles.iconButton, { borderRadius: radii.sm }, pressed && { backgroundColor: colors.bgHover }]}
            >
              <Trash2 size={17} color={actionsDisabled ? colors.textMuted : colors.statusErr} />
            </Pressable>
          </View>
        );
      }}
    />
  );
}

const styles = StyleSheet.create({
  flex: {
    flex: 1,
    minWidth: 0,
  },
  header: {
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  hintRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  emptyButton: {
    alignSelf: 'flex-start',
    minHeight: 36,
    borderWidth: 1,
    paddingHorizontal: 12,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  row: {
    minHeight: 60,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  iconButton: {
    width: chromeMetrics.touchTargetMin,
    height: chromeMetrics.touchTargetMin,
    alignItems: 'center',
    justifyContent: 'center',
  },
  empty: {
    alignItems: 'center',
  },
});
