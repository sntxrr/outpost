import type { OutpostApiClient } from '@outpost/api-client';
import { useQuery } from '@tanstack/react-query';
import { Check, ChevronLeft, ChevronRight, Search, X } from 'lucide-react-native';
import React, { useMemo, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';

import { useOptionalCoreRuntime, useOptionalMobileRuntime } from '@/core';
import { searchDriveOffline, type CacheStore } from '@/storage';
import { SingleLineSearchInput, SwipeDismissSheet, SwipeDismissSheetFlatList } from '@/surfaces';
import { chromeMetrics, useTheme } from '@/theme';

import { DriveItemIcon } from './DriveItemViews';
import {
  describeDriveItem,
  driveItemExtension,
  formatDriveSize,
  pluralize,
  type DriveItem,
} from './drive-logic';
import { flattenDrivePages, useDriveListingQuery } from './drive-queries';

export interface DriveFilePickerSheetProps {
  readonly visible: boolean;
  readonly title?: string;
  readonly confirmLabel?: string;
  readonly apiClient?: OutpostApiClient | null;
  readonly cacheStore?: CacheStore | null;
  readonly isOffline?: boolean;
  readonly showHidden?: boolean;
  readonly initialFolderId?: string | null;
  readonly multiple?: boolean;
  readonly maxSelection?: number;
  /** Optional byte limit per file (e.g. Mail composer attachment budget). */
  readonly maxFileBytes?: number;
  /** Optional lowercase extension whitelist without leading dot (e.g. `['png', 'jpg']`). */
  readonly allowedExtensions?: readonly string[];
  readonly busy?: boolean;
  readonly errorMessage?: string | null;
  readonly onConfirm: (files: readonly DriveItem[]) => void;
  readonly onDismiss: () => void;
  readonly testID?: string;
}

/**
 * Reusable Drive file picker (`SwipeDismissSheet`) exported for Mail composer
 * "Attach from Drive" and Markdown Editor "Attach" (T24).
 */
export function DriveFilePickerSheet(props: DriveFilePickerSheetProps) {
  return (
    <SwipeDismissSheet
      visible={props.visible}
      onDismiss={props.onDismiss}
      testID={props.testID ?? 'drive-file-picker'}
      detents={['max']}
      tabletMaxWidth={520}
    >
      {props.visible ? <DriveFilePickerBody {...props} /> : null}
    </SwipeDismissSheet>
  );
}

function DriveFilePickerBody({
  title = 'Attach from Drive',
  confirmLabel = 'Attach',
  apiClient: apiClientProp,
  cacheStore: cacheStoreProp,
  isOffline: isOfflineProp,
  showHidden = false,
  initialFolderId = null,
  multiple = true,
  maxSelection,
  maxFileBytes,
  allowedExtensions,
  busy = false,
  errorMessage,
  onConfirm,
  testID = 'drive-file-picker',
}: DriveFilePickerSheetProps) {
  const { theme } = useTheme();
  const { colors, radii, spacing, typography } = theme;
  const coreRuntime = useOptionalCoreRuntime();
  const mobileRuntime = useOptionalMobileRuntime();

  const apiClient = apiClientProp !== undefined ? apiClientProp : (coreRuntime?.apiClient ?? null);
  const cacheStore = cacheStoreProp !== undefined ? cacheStoreProp : (mobileRuntime?.storage?.cache ?? null);
  const isOffline =
    isOfflineProp !== undefined ? isOfflineProp : coreRuntime?.reachability.status === 'offline';

  const [trail, setTrail] = useState<readonly { id: string; name: string }[]>(() =>
    initialFolderId ? [{ id: initialFolderId, name: 'Folder' }] : [],
  );
  const [searchText, setSearchText] = useState('');
  const [selectedById, setSelectedById] = useState<ReadonlyMap<string, DriveItem>>(() => new Map());

  const current = trail.at(-1) ?? null;
  const listingQuery = useDriveListingQuery({
    apiClient,
    view: 'folder',
    folderId: current?.id ?? null,
    sort: 'name',
    order: 'asc',
    showHidden,
    cacheStore,
    enabled: !isOffline && apiClient !== null,
  });

  // Local SQLite fallback when offline (always sets networkMode: 'always').
  const offlineQuery = useQuery<DriveItem[]>({
    queryKey: ['drive-file-picker-offline', current?.id ?? 'root', searchText.trim(), showHidden],
    enabled: (isOffline || apiClient === null) && cacheStore !== null,
    networkMode: 'always',
    staleTime: 5_000,
    queryFn: async () => {
      if (!cacheStore) {
        return [];
      }
      const trimmed = searchText.trim();
      if (trimmed.length > 0) {
        const hits = await searchDriveOffline(cacheStore, trimmed, {
          limit: 100,
          includeHidden: showHidden,
        });
        return hits.map((hit): DriveItem => ({
          id: hit.itemId,
          kind: hit.kind,
          name: hit.name,
          path: hit.path,
          hidden: hit.hidden,
          starred: hit.starred,
          size_bytes: hit.sizeBytes,
          tags: [...hit.tags],
          ...(hit.parentId ? { parent_id: hit.parentId } : {}),
          ...(hit.modifiedAt ? { modified_at: hit.modifiedAt } : {}),
        }));
      }
      const rows = await cacheStore.withDatabase((db) =>
        db.getAll<{
          item_id: string;
          parent_id: string | null;
          kind: 'file' | 'folder';
          name: string;
          path: string;
          size_bytes: number;
          starred: number;
          hidden: number;
          tags_json: string;
          modified_at: string;
        }>(
          `SELECT item_id, parent_id, kind, name, path, size_bytes, starred, hidden, tags_json, modified_at
           FROM drive_search_items
           WHERE (${showHidden ? '1 = 1' : 'hidden = 0'})
             AND (${current?.id ? 'parent_id = ?' : "(parent_id IS NULL OR parent_id = '')"})
           ORDER BY CASE WHEN kind = 'folder' THEN 0 ELSE 1 END, name COLLATE NOCASE ASC
           LIMIT 200`,
          current?.id ? [current.id] : [],
        ),
      );
      return rows.map((row): DriveItem => {
        let tags: string[] = [];
        try {
          const parsed: unknown = JSON.parse(row.tags_json);
          if (Array.isArray(parsed)) {
            tags = parsed.filter((t): t is string => typeof t === 'string');
          }
        } catch {
          tags = [];
        }
        return {
          id: row.item_id,
          kind: row.kind,
          name: row.name,
          path: row.path,
          hidden: Number(row.hidden) === 1,
          starred: Number(row.starred) === 1,
          size_bytes: Number(row.size_bytes),
          tags,
          ...(row.parent_id ? { parent_id: row.parent_id } : {}),
          ...(row.modified_at ? { modified_at: row.modified_at } : {}),
        };
      });
    },
  });

  const allowedExtSet = useMemo(
    () =>
      allowedExtensions && allowedExtensions.length > 0
        ? new Set(allowedExtensions.map((ext) => ext.trim().toLowerCase().replace(/^\./, '')))
        : null,
    [allowedExtensions],
  );

  const rawItems = useMemo<readonly DriveItem[]>(() => {
    if (isOffline || apiClient === null) {
      return offlineQuery.data ?? [];
    }
    return flattenDrivePages(listingQuery.data) as readonly DriveItem[];
  }, [apiClient, isOffline, listingQuery.data, offlineQuery.data]);

  const visibleItems = useMemo(() => {
    const query = searchText.trim().toLowerCase();
    return rawItems.filter((item) => {
      if (query && !item.name.toLowerCase().includes(query) && !item.path.toLowerCase().includes(query)) {
        return false;
      }
      return true;
    });
  }, [rawItems, searchText]);

  const selectedFiles = useMemo(() => [...selectedById.values()], [selectedById]);

  const toggleFile = (item: DriveItem) => {
    setSelectedById((prev) => {
      const next = new Map(prev);
      if (next.has(item.id)) {
        next.delete(item.id);
        return next;
      }
      if (!multiple) {
        return new Map([[item.id, item]]);
      }
      if (maxSelection && next.size >= maxSelection) {
        return prev;
      }
      next.set(item.id, item);
      return next;
    });
  };

  const isLoading = isOffline || apiClient === null ? offlineQuery.isLoading : listingQuery.isLoading;
  const confirmText =
    selectedFiles.length > 0
      ? `${confirmLabel} (${selectedFiles.length})`
      : confirmLabel;

  return (
    <View style={styles.root}>
      <View style={[styles.header, { paddingHorizontal: spacing.md, borderBottomColor: colors.borderHairline }]}>
        {current ? (
          <Pressable
            testID={`${testID}-up`}
            onPress={() => setTrail((prev) => prev.slice(0, -1))}
            accessibilityRole="button"
            accessibilityLabel="Up one folder"
            style={({ pressed }) => [
              styles.iconButton,
              { borderRadius: radii.sm },
              pressed && { backgroundColor: colors.bgHover },
            ]}
          >
            <ChevronLeft size={20} color={colors.accentText} />
          </Pressable>
        ) : null}
        <View style={styles.flex}>
          <Text style={[typography.caption, { color: colors.textMuted }]}>{title}</Text>
          <Text testID={`${testID}-current`} numberOfLines={1} style={[typography.bodySemibold, { color: colors.textPrimary }]}>
            {current?.name ?? 'All files'}
          </Text>
        </View>
      </View>

      <View style={[styles.searchRow, { paddingHorizontal: spacing.md, paddingVertical: spacing.xs, borderBottomColor: colors.borderHairline }]}>
        <Search size={15} color={colors.textMuted} />
        <SingleLineSearchInput
          testID={`${testID}-search`}
          value={searchText}
          onChangeText={setSearchText}
          placeholder="Filter files"
          placeholderTextColor={colors.textMuted}
          autoCapitalize="none"
          autoCorrect={false}
          returnKeyType="search"
          accessibilityLabel="Filter files"
          style={[typography.secondary, { color: colors.textPrimary }]}
        />
        {searchText.length > 0 ? (
          <Pressable
            testID={`${testID}-clear-search`}
            onPress={() => setSearchText('')}
            accessibilityRole="button"
            accessibilityLabel="Clear filter"
            hitSlop={8}
          >
            <X size={14} color={colors.textMuted} />
          </Pressable>
        ) : null}
      </View>

      <SwipeDismissSheetFlatList<DriveItem>
        data={visibleItems}
        keyExtractor={(item) => item.id}
        removeClippedSubviews={false}
        style={styles.flex}
        ListEmptyComponent={
          isLoading ? (
            <ActivityIndicator style={{ margin: spacing.lg }} color={colors.textMuted} />
          ) : (
            <Text style={[typography.caption, { color: colors.textMuted, padding: spacing.lg }]}>
              {isOffline ? 'No cached Drive files match.' : 'No files here.'}
            </Text>
          )
        }
        renderItem={({ item }) => {
          const isFolder = item.kind === 'folder';
          const tooLarge = !isFolder && maxFileBytes !== undefined && item.size_bytes > maxFileBytes;
          const wrongType =
            !isFolder && allowedExtSet !== null && !allowedExtSet.has(driveItemExtension(item));
          const disabled = !isFolder && (tooLarge || wrongType);
          const selected = selectedById.has(item.id);
          const subtitle = tooLarge
            ? `${formatDriveSize(item.size_bytes)} · Too large`
            : wrongType
              ? 'Unsupported file type'
              : describeDriveItem(item);

          return (
            <Pressable
              testID={`${testID}-item-${item.id}`}
              disabled={disabled}
              onPress={() => {
                if (isFolder) {
                  setTrail((prev) => [...prev, { id: item.id, name: item.name }]);
                } else {
                  toggleFile(item);
                }
              }}
              accessibilityRole={isFolder ? 'button' : 'checkbox'}
              accessibilityState={isFolder ? undefined : { checked: selected, disabled }}
              accessibilityLabel={item.name}
              style={({ pressed }) => [
                styles.row,
                { paddingHorizontal: spacing.lg },
                selected && { backgroundColor: colors.selectionBg },
                pressed && !disabled && { backgroundColor: colors.bgHover },
                disabled && { opacity: 0.5 },
              ]}
            >
              <DriveItemIcon item={item} size={18} />
              <View style={styles.flex}>
                <Text numberOfLines={1} style={[typography.body, { color: colors.textPrimary }]}>
                  {item.name}
                </Text>
                <Text numberOfLines={1} style={[typography.caption, { color: tooLarge ? colors.statusErr : colors.textMuted }]}>
                  {subtitle}
                </Text>
              </View>
              {isFolder ? (
                <ChevronRight size={16} color={colors.textMuted} />
              ) : (
                <View
                  style={[
                    styles.checkCircle,
                    {
                      borderColor: selected ? colors.accent : colors.borderStrong,
                      backgroundColor: selected ? colors.accent : 'transparent',
                    },
                  ]}
                >
                  {selected ? <Check size={12} color={colors.accentFg} strokeWidth={2.6} /> : null}
                </View>
              )}
            </Pressable>
          );
        }}
      />

      <View style={{ padding: spacing.md, gap: spacing.sm, borderTopWidth: 1, borderTopColor: colors.borderHairline }}>
        {errorMessage ? (
          <Text testID={`${testID}-error`} style={[typography.caption, { color: colors.statusErr }]}>
            {errorMessage}
          </Text>
        ) : null}
        {selectedFiles.length > 0 ? (
          <Text style={[typography.caption, { color: colors.textMuted }]}>
            {`${pluralize(selectedFiles.length, 'file', 'files')} selected`}
          </Text>
        ) : null}
        <Pressable
          testID={`${testID}-confirm`}
          onPress={() => onConfirm(selectedFiles)}
          disabled={busy || selectedFiles.length === 0}
          accessibilityRole="button"
          accessibilityLabel={confirmText}
          style={({ pressed }) => [
            styles.primaryButton,
            {
              borderRadius: radii.sm,
              backgroundColor: pressed ? colors.accentHover : colors.accent,
              opacity: busy || selectedFiles.length === 0 ? 0.5 : 1,
            },
          ]}
        >
          {busy ? <ActivityIndicator color={colors.accentFg} /> : null}
          <Text style={[typography.bodySemibold, { color: colors.accentFg }]}>{confirmText}</Text>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    minHeight: 380,
  },
  flex: {
    flex: 1,
    minWidth: 0,
  },
  header: {
    minHeight: 56,
    borderBottomWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  iconButton: {
    width: chromeMetrics.touchTargetMin,
    height: chromeMetrics.touchTargetMin,
    alignItems: 'center',
    justifyContent: 'center',
  },
  searchRow: {
    minHeight: 42,
    borderBottomWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  row: {
    minHeight: chromeMetrics.touchTargetMin + 6,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingVertical: 8,
  },
  checkCircle: {
    width: 20,
    height: 20,
    borderRadius: 10,
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
  },
  primaryButton: {
    minHeight: chromeMetrics.touchTargetMin,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingHorizontal: 16,
  },
});
