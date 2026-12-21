import { CloudOff, FileText, Folder, RotateCcw, Trash2 } from 'lucide-react-native';
import React, { useCallback, useState } from 'react';
import { FlatList, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { usePullToRefresh } from '@/core';
import { useTheme } from '@/theme';

import {
  NEEDS_CONNECTION_LABEL,
  trashEntryFolder,
  trashEntryName,
  type NoteTrashItem,
} from './notes-queries';

export interface NotesTrashViewProps {
  readonly items: readonly NoteTrashItem[];
  readonly retentionDays: number;
  readonly isLoading: boolean;
  readonly isOffline: boolean;
  readonly error: string | null;
  readonly busyId?: string | null;
  readonly onRefresh: () => Promise<void>;
  readonly onRestore: (item: NoteTrashItem) => void | Promise<unknown>;
  readonly onDeleteForever: (item: NoteTrashItem) => void | Promise<unknown>;
}

function daysLeft(expiresAt: string, now: number = Date.now()): number | null {
  const ms = Date.parse(expiresAt);
  if (Number.isNaN(ms)) {
    return null;
  }
  return Math.max(0, Math.ceil((ms - now) / 86_400_000));
}

/**
 * Notes Recently deleted (online only, like web): Restore and Delete forever per
 * entry, with a two-step confirm for Delete forever and `"Needs connection"` offline.
 */
export function NotesTrashView({
  items,
  retentionDays,
  isLoading,
  isOffline,
  error,
  busyId = null,
  onRefresh,
  onRestore,
  onDeleteForever,
}: NotesTrashViewProps) {
  const { theme } = useTheme();
  const { colors, radii, spacing, surfaceMetrics, typography } = theme;
  const { refreshControl } = usePullToRefresh({ testID: 'notes-trash-refresh', onRefresh });
  const [confirmingId, setConfirmingId] = useState<string | null>(null);

  const renderItem = useCallback(
    ({ item, index }: { item: NoteTrashItem; index: number }) => {
      const name = trashEntryName(item);
      const from = trashEntryFolder(item);
      const left = daysLeft(item.expires_at);
      const busy = busyId === item.id;
      const confirming = confirmingId === item.id;
      const Icon = item.kind === 'folder' ? Folder : FileText;
      return (
        <View
          testID={`notes-trash-row-${item.id}`}
          style={[
            styles.row,
            surfaceMetrics.itemUsesCard
              ? {
                  marginHorizontal: spacing.md,
                  marginBottom: index === items.length - 1 ? 0 : surfaceMetrics.itemGap,
                  borderRadius: surfaceMetrics.itemRadius,
                  borderWidth: 1,
                  borderColor: colors.borderHairline,
                  backgroundColor: colors.bgElevated,
                  paddingHorizontal: spacing.lg,
                }
              : {
                  borderBottomWidth: index === items.length - 1 ? 0 : 1,
                  borderBottomColor: colors.borderHairline,
                  backgroundColor: colors.bgCanvas,
                  paddingHorizontal: surfaceMetrics.contentPaddingHorizontal,
                },
          ]}
        >
          <Icon size={16} color={colors.textSecondary} strokeWidth={1.9} />
          <View style={styles.text}>
            <Text numberOfLines={1} style={[typography.bodySemibold, { color: colors.textPrimary }]}>
              {name}
            </Text>
            <Text numberOfLines={1} style={[typography.caption, { color: colors.textMuted }]}>
              {[from ? `From ${from}` : null, left !== null ? `${left} ${left === 1 ? 'day' : 'days'} left` : null]
                .filter(Boolean)
                .join(' · ')}
            </Text>
          </View>
          {confirming ? (
            <View style={styles.actions}>
              <Pressable
                testID={`notes-trash-cancel-${item.id}`}
                onPress={() => setConfirmingId(null)}
                accessibilityRole="button"
                accessibilityLabel="Cancel"
                style={({ pressed }) => [
                  styles.textButton,
                  { borderRadius: radii.sm, borderColor: colors.borderHairline, backgroundColor: pressed ? colors.bgHover : colors.bgSubtle },
                ]}
              >
                <Text style={[typography.caption, { color: colors.textSecondary }]}>Cancel</Text>
              </Pressable>
              <Pressable
                testID={`notes-trash-delete-confirm-${item.id}`}
                disabled={busy || isOffline}
                onPress={() => {
                  setConfirmingId(null);
                  void onDeleteForever(item);
                }}
                accessibilityRole="button"
                accessibilityLabel={`Delete ${name} forever`}
                style={({ pressed }) => [
                  styles.textButton,
                  { borderRadius: radii.sm, borderColor: colors.statusErr, backgroundColor: colors.statusErr, opacity: pressed ? 0.85 : 1 },
                ]}
              >
                <Text style={[typography.caption, { color: colors.accentFg, fontWeight: '600' }]}>
                  Delete forever
                </Text>
              </Pressable>
            </View>
          ) : (
            <View style={styles.actions}>
              <Pressable
                testID={`notes-trash-restore-${item.id}`}
                disabled={busy || isOffline}
                onPress={() => void onRestore(item)}
                accessibilityRole="button"
                accessibilityLabel={`Restore ${name}`}
                accessibilityState={{ disabled: busy || isOffline }}
                style={({ pressed }) => [
                  styles.iconButton,
                  { borderRadius: radii.sm, borderColor: colors.borderHairline, backgroundColor: pressed ? colors.bgHover : colors.bgSubtle, opacity: isOffline ? 0.45 : 1 },
                ]}
              >
                <RotateCcw size={15} color={colors.textPrimary} strokeWidth={2} />
              </Pressable>
              <Pressable
                testID={`notes-trash-delete-${item.id}`}
                disabled={busy || isOffline}
                onPress={() => setConfirmingId(item.id)}
                accessibilityRole="button"
                accessibilityLabel={`Delete ${name} forever`}
                accessibilityState={{ disabled: busy || isOffline }}
                style={({ pressed }) => [
                  styles.iconButton,
                  { borderRadius: radii.sm, borderColor: colors.borderHairline, backgroundColor: pressed ? colors.bgHover : colors.bgSubtle, opacity: isOffline ? 0.45 : 1 },
                ]}
              >
                <Trash2 size={15} color={colors.statusErr} strokeWidth={2} />
              </Pressable>
            </View>
          )}
        </View>
      );
    },
    [busyId, colors, confirmingId, isOffline, items.length, onDeleteForever, onRestore, radii, spacing, surfaceMetrics, typography],
  );

  if (isOffline) {
    return (
      <View testID="notes-trash-view" style={[styles.center, { padding: spacing.xxl, gap: spacing.sm }]}>
        <CloudOff size={22} color={colors.textMuted} strokeWidth={1.8} />
        <Text testID="notes-trash-offline" style={[typography.bodyMedium, { color: colors.textPrimary }]}>
          {NEEDS_CONNECTION_LABEL}
        </Text>
        <Text style={[typography.secondary, styles.centerText, { color: colors.textSecondary }]}>
          Recently deleted notes show when you are back online.
        </Text>
      </View>
    );
  }

  const header = (
    <Text
      style={[
        typography.caption,
        { color: colors.textMuted, paddingHorizontal: surfaceMetrics.contentPaddingHorizontal, paddingVertical: spacing.sm },
      ]}
    >
      {`Deleted notes stay here for ${retentionDays} days.`}
    </Text>
  );

  if (items.length === 0) {
    return (
      <View testID="notes-trash-view" style={styles.fill}>
        {header}
        <ScrollView
          refreshControl={refreshControl}
          contentContainerStyle={[styles.center, { padding: spacing.xxl }]}
        >
          <Text
            testID={error ? 'notes-trash-error' : 'notes-trash-empty'}
            style={[typography.secondary, styles.centerText, { color: error ? colors.statusErr : colors.textSecondary }]}
          >
            {isLoading ? 'Loading…' : error ?? 'Nothing recently deleted'}
          </Text>
        </ScrollView>
      </View>
    );
  }

  return (
    <View testID="notes-trash-view" style={styles.fill}>
      {header}
      <FlatList
        testID="notes-trash-list"
        data={items}
        keyExtractor={(item) => item.id}
        removeClippedSubviews={false}
        renderItem={renderItem}
        // renderItem changes whenever any state a row draws changes.
        extraData={renderItem}
        refreshControl={refreshControl}
        contentContainerStyle={{ paddingBottom: spacing.xxl }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  fill: {
    flex: 1,
    minHeight: 0,
  },
  center: {
    flexGrow: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  centerText: {
    textAlign: 'center',
  },
  row: {
    minHeight: 56,
    paddingVertical: 10,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  text: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  actions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  iconButton: {
    width: 40,
    height: 40,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  textButton: {
    minHeight: 36,
    paddingHorizontal: 10,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
