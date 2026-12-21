import { ChevronLeft, ChevronRight, Ellipsis, PanelRight } from 'lucide-react-native';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
  type LayoutChangeEvent,
} from 'react-native';

import { chromeMetrics, useTheme } from '@/theme';

import { DriveGridCell, DriveListRow } from './DriveItemViews';
import type { DriveBreadcrumb, DriveItem, DriveLayout, DriveScope } from './drive-logic';

export const DRIVE_GRID_MIN_CELL_WIDTH = 140;

export interface DriveBrowserPaneProps {
  readonly scope: DriveScope;
  readonly title: string;
  readonly breadcrumbs: readonly DriveBreadcrumb[];
  /** Wide tablet (≥ 800pt): full breadcrumbs and a Details toggle. */
  readonly isWide: boolean;
  readonly layout: DriveLayout;
  readonly items: readonly DriveItem[];
  readonly isLoading: boolean;
  readonly errorMessage: string | null;
  readonly emptyMessage: string;
  readonly hasMore: boolean;
  readonly refreshing: boolean;
  /** Optional themed `RefreshControl` from `usePullToRefresh`. */
  readonly refreshControl?: React.ReactElement;
  readonly markedIds: ReadonlySet<string>;
  readonly selectionMode: boolean;
  readonly selectedIds: ReadonlySet<string>;
  readonly highlightedId: string | null;
  /** Set to scroll an item into view once (route `select`). */
  readonly scrollToItemId: string | null;
  readonly detailsOpen: boolean;
  readonly trashDisabled: boolean;
  readonly canSwipeTrash: boolean;
  /** Per-item reset counter passed to `SwipeableRow.resetKey` on Undo/failure. */
  readonly rowResetVersions?: Readonly<Record<string, number>>;
  readonly banners?: React.ReactNode;
  /** Replaces the list (Trash). */
  readonly content?: React.ReactNode;
  readonly footer?: React.ReactNode;
  readonly onLoadMore: () => void;
  readonly onRefresh: () => void;
  readonly onRetry: () => void;
  readonly onOpenItem: (item: DriveItem) => void;
  readonly onLongPressItem: (item: DriveItem) => void;
  readonly onOpenItemMenu: (item: DriveItem) => void;
  readonly onToggleAvailableOffline: (item: DriveItem) => void | boolean | Promise<void | boolean>;
  readonly onTrashItem: (item: DriveItem) => void | boolean | Promise<void | boolean>;
  readonly onSelectCrumb: (folderId: string | null) => void;
  readonly onOpenPathSheet: () => void;
  readonly onOpenFolderMenu: () => void;
  readonly onToggleDetails: () => void;
  readonly onScrolledToItem: () => void;
}

export function gridColumnsForWidth(width: number): number {
  if (width <= 0) {
    return 2;
  }
  return Math.max(2, Math.floor(width / DRIVE_GRID_MIN_CELL_WIDTH));
}

/** Toolbar + virtualized List or Grid for the current Drive view. */
export function DriveBrowserPane(props: DriveBrowserPaneProps) {
  const {
    scope,
    title,
    breadcrumbs,
    isWide,
    layout,
    items,
    isLoading,
    errorMessage,
    emptyMessage,
    hasMore,
    refreshing,
    refreshControl,
    markedIds,
    selectionMode,
    selectedIds,
    highlightedId,
    scrollToItemId,
    detailsOpen,
    trashDisabled,
    canSwipeTrash,
    rowResetVersions,
    banners,
    content,
    footer,
    onLoadMore,
    onRefresh,
    onRetry,
    onOpenItem,
    onLongPressItem,
    onOpenItemMenu,
    onToggleAvailableOffline,
    onTrashItem,
    onSelectCrumb,
    onOpenPathSheet,
    onOpenFolderMenu,
    onToggleDetails,
    onScrolledToItem,
  } = props;
  const { theme } = useTheme();
  const { colors, radii, spacing, typography } = theme;
  const [width, setWidth] = useState(0);
  const listRef = useRef<FlatList<DriveItem> | null>(null);
  const columns = layout === 'grid' ? gridColumnsForWidth(width - spacing.sm * 2) : 1;
  const cellWidth = layout === 'grid' && width > 0 ? Math.floor((width - spacing.sm * 2) / columns) : DRIVE_GRID_MIN_CELL_WIDTH;
  const inFolder = scope.kind === 'folder' && scope.folderId !== null;

  const handleLayout = useCallback((event: LayoutChangeEvent) => {
    setWidth(event.nativeEvent.layout.width);
  }, []);

  // Route `select`: scroll the item into view once it is loaded.
  useEffect(() => {
    if (!scrollToItemId) {
      return;
    }
    const index = items.findIndex((item) => item.id === scrollToItemId);
    if (index < 0) {
      return;
    }
    try {
      listRef.current?.scrollToIndex({ index: Math.floor(index / columns), viewPosition: 0.4, animated: false });
    } catch {
      // Not measured yet; the highlight still shows the item.
    }
    onScrolledToItem();
  }, [columns, items, onScrolledToItem, scrollToItemId]);

  const iconButton = (testID: string, label: string, onPress: () => void, icon: React.ReactNode, selected = false) => (
    <Pressable
      testID={testID}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected }}
      style={({ pressed }) => [
        styles.iconButton,
        { borderRadius: radii.sm, backgroundColor: selected ? colors.selectionBg : pressed ? colors.bgHover : 'transparent' },
      ]}
    >
      {icon}
    </Pressable>
  );

  const parentId = breadcrumbs.length >= 2 ? breadcrumbs[breadcrumbs.length - 2]!.id : null;

  const toolbar = (
    <View style={[styles.toolbar, { paddingHorizontal: spacing.sm, borderBottomColor: colors.borderHairline }]}>
      {isWide ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          style={styles.flex}
          contentContainerStyle={styles.crumbRow}
          testID="drive-breadcrumbs"
        >
          {scope.kind === 'folder' ? (
            [{ id: null as string | null, name: 'All files' }, ...breadcrumbs.map((crumb) => ({ id: crumb.id as string | null, name: crumb.name }))].map(
              (crumb, index, all) => {
                const last = index === all.length - 1;
                return (
                  <View key={crumb.id ?? 'root'} style={styles.crumbRow}>
                    <Pressable
                      testID={`drive-crumb-${crumb.id ?? 'root'}`}
                      onPress={() => onSelectCrumb(crumb.id)}
                      disabled={last}
                      accessibilityRole="button"
                      accessibilityLabel={crumb.name}
                      style={({ pressed }) => [styles.crumb, { borderRadius: radii.sm }, pressed && { backgroundColor: colors.bgHover }]}
                    >
                      <Text
                        numberOfLines={1}
                        style={[last ? typography.bodySemibold : typography.bodyMedium, { color: last ? colors.textPrimary : colors.accentText }]}
                      >
                        {crumb.name}
                      </Text>
                    </Pressable>
                    {!last ? <ChevronRight size={14} color={colors.textMuted} /> : null}
                  </View>
                );
              },
            )
          ) : (
            <Text style={[typography.bodySemibold, { color: colors.textPrimary }]}>{title}</Text>
          )}
        </ScrollView>
      ) : inFolder ? (
        <>
          {iconButton(
            'drive-back',
            parentId ? `Back to ${breadcrumbs[breadcrumbs.length - 2]!.name}` : 'Back to All files',
            () => onSelectCrumb(parentId),
            <ChevronLeft size={22} color={colors.accentText} />,
          )}
          <Pressable
            testID="drive-path-button"
            onPress={onOpenPathSheet}
            accessibilityRole="button"
            accessibilityLabel={`${title}. Show path`}
            style={({ pressed }) => [styles.pathButton, { borderRadius: radii.sm }, pressed && { backgroundColor: colors.bgHover }]}
          >
            <Text numberOfLines={1} style={[typography.bodySemibold, { color: colors.textPrimary }]}>
              {title}
            </Text>
          </Pressable>
        </>
      ) : (
        <Text testID="drive-view-title" numberOfLines={1} style={[typography.bodySemibold, styles.flex, styles.titlePad, { color: colors.textPrimary }]}>
          {title}
        </Text>
      )}
      {scope.kind !== 'trash'
        ? iconButton('drive-folder-menu-button', `${title} options`, onOpenFolderMenu, <Ellipsis size={20} color={colors.textSecondary} />)
        : null}
      {isWide
        ? iconButton(
            'drive-details-toggle',
            detailsOpen ? 'Hide details' : 'Show details',
            onToggleDetails,
            <PanelRight size={19} color={detailsOpen ? colors.accentText : colors.textSecondary} />,
            detailsOpen,
          )
        : null}
    </View>
  );

  const renderEmpty = () => {
    if (isLoading) {
      return <ActivityIndicator testID="drive-loading" style={{ margin: spacing.xl }} color={colors.textMuted} />;
    }
    if (errorMessage) {
      return (
        <View style={[styles.empty, { padding: spacing.xl, gap: spacing.sm }]}>
          <Text testID="drive-error" style={[typography.secondary, styles.center, { color: colors.textSecondary }]}>
            {errorMessage}
          </Text>
          <Pressable testID="drive-retry" onPress={onRetry} accessibilityRole="button" hitSlop={8}>
            <Text style={[typography.caption, { color: colors.accentText }]}>Try again</Text>
          </Pressable>
        </View>
      );
    }
    return (
      <View style={[styles.empty, { padding: spacing.xl }]}>
        <Text testID="drive-empty" style={[typography.secondary, styles.center, { color: colors.textMuted }]}>
          {emptyMessage}
        </Text>
      </View>
    );
  };

  return (
    <View testID="drive-browser" style={styles.flex} onLayout={handleLayout}>
      {toolbar}
      {banners}
      {content ?? (
        <FlatList<DriveItem>
          // Re-mount when the column count changes (FlatList cannot change numColumns live).
          key={`${layout}:${columns}`}
          ref={listRef}
          testID={layout === 'grid' ? 'drive-grid' : 'drive-list'}
          data={items}
          keyExtractor={(item) => item.id}
          numColumns={columns}
          removeClippedSubviews={false}
          contentContainerStyle={layout === 'grid' ? { padding: spacing.sm } : undefined}
          onEndReached={hasMore ? onLoadMore : undefined}
          onEndReachedThreshold={0.5}
          onScrollToIndexFailed={() => undefined}
          refreshControl={
            refreshControl ?? (
              <RefreshControl
                refreshing={refreshing}
                onRefresh={onRefresh}
                tintColor={colors.accent}
                colors={[colors.accent]}
                progressBackgroundColor={colors.bgElevated}
              />
            )
          }
          ListEmptyComponent={renderEmpty}
          ListFooterComponent={hasMore && items.length > 0 ? <ActivityIndicator style={{ margin: spacing.md }} color={colors.textMuted} /> : undefined}
          extraData={{
            markedIds,
            selectedIds,
            selectionMode,
            highlightedId,
            trashDisabled,
            cellWidth,
            rowResetVersions,
          }}
          renderItem={({ item }) => {
            const common = {
              item,
              isAvailableOffline: markedIds.has(item.id),
              selectionMode,
              selected: selectedIds.has(item.id),
              highlighted: highlightedId === item.id,
              onPress: onOpenItem,
              onLongPress: onLongPressItem,
              onOpenMenu: onOpenItemMenu,
            };
            return layout === 'grid' ? (
              <DriveGridCell {...common} width={cellWidth} />
            ) : (
              <DriveListRow
                {...common}
                onToggleAvailableOffline={onToggleAvailableOffline}
                onTrash={canSwipeTrash ? onTrashItem : undefined}
                trashDisabled={trashDisabled}
                removeOnUnmarkOffline={scope.kind === 'offline'}
                resetKey={`${item.id}:${rowResetVersions?.[item.id] ?? 0}`}
              />
            );
          }}
        />
      )}
      {footer}
    </View>
  );
}

const styles = StyleSheet.create({
  flex: {
    flex: 1,
    minWidth: 0,
    minHeight: 0,
  },
  center: {
    textAlign: 'center',
  },
  toolbar: {
    minHeight: 48,
    borderBottomWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
  },
  titlePad: {
    paddingHorizontal: 8,
  },
  crumbRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
  },
  crumb: {
    minHeight: 36,
    paddingHorizontal: 6,
    justifyContent: 'center',
    maxWidth: 220,
  },
  pathButton: {
    flex: 1,
    minWidth: 0,
    minHeight: chromeMetrics.touchTargetMin,
    justifyContent: 'center',
    paddingHorizontal: 4,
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
