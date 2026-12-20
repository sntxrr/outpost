import { Archive, ArchiveRestore, RotateCcw, Trash2, WifiOff } from 'lucide-react-native';
import React, { memo, useCallback, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Modal,
  Pressable,
  SectionList,
  StyleSheet,
  Text,
  View,
  type ListRenderItemInfo,
  type RefreshControlProps,
  type SectionListRenderItemInfo,
} from 'react-native';

import type { CalendarDateTimePreferences } from '@/calendar-primitives';
import { useResponsiveLayout } from '@/layout';
import { MODAL_SUPPORTED_ORIENTATIONS, shadowTokenToStyle } from '@/surfaces';
import {
  chromeMetrics as designChromeMetrics,
  overlayScrim,
  surfaceMetrics as allSurfaceMetrics,
  useTheme,
} from '@/theme';

import {
  formatIsoTimestampDay,
  groupArchivedTasksByMonth,
  type ArchiveMonthGroup,
  type TaskResource,
} from './types';

/* -------------------------------------------------------------------------- */
/* Tasks Archive View (virtualized SectionList grouped by month)              */
/* -------------------------------------------------------------------------- */

export interface TasksArchiveViewProps {
  readonly tasks: readonly TaskResource[];
  readonly today: string;
  readonly timezone: string;
  readonly dateTimePrefs?: Partial<CalendarDateTimePreferences>;
  readonly isLoading: boolean;
  readonly hasMore?: boolean;
  readonly isLoadingMore?: boolean;
  readonly busy?: boolean;
  readonly pendingTaskIds?: ReadonlySet<string>;
  readonly errorMessage?: string | null;
  readonly refreshControl?: React.ReactElement<RefreshControlProps> | React.ReactElement;
  readonly onRetry?: () => void;
  readonly onLoadMore?: () => void;
  readonly onSelectTask?: (task: TaskResource) => void;
  readonly onUnarchive: (task: TaskResource) => void | Promise<void>;
  readonly testID?: string;
}

/**
 * Virtualized Tasks Archive view (#1121):
 * - Groups archived tasks by month finished (falling back to archive month), newest first
 * - Cursor-paginated past 50 items via `onEndReached` + explicit `"Load more"` footer
 * - `"Unarchive"` button on every row (works online or queues offline via #1117)
 * - Concrete 3 tablet Surface styles (`inset`, `hybrid`, `flat`) and `Phone look`
 */
export const TasksArchiveView = memo(function TasksArchiveView({
  tasks,
  today,
  timezone,
  dateTimePrefs,
  isLoading,
  hasMore = false,
  isLoadingMore = false,
  busy = false,
  pendingTaskIds,
  errorMessage = null,
  refreshControl,
  onRetry,
  onLoadMore,
  onSelectTask,
  onUnarchive,
  testID = 'tasks-archive-view',
}: TasksArchiveViewProps) {
  const layout = useResponsiveLayout();
  const { theme, surface } = useTheme();
  const { colors, radii, spacing, typography } = theme;
  const effectiveSurface = layout.isPhone ? 'phone' : surface;
  const metrics = allSurfaceMetrics[effectiveSurface];
  const isCardSurface = metrics.itemUsesCard;

  const sections = useMemo<readonly ArchiveMonthGroup[]>(
    () => groupArchivedTasksByMonth(tasks, timezone),
    [tasks, timezone],
  );

  const renderSectionHeader = useCallback(
    ({ section }: { readonly section: ArchiveMonthGroup }) => (
      <View
        testID={`tasks-archive-group-${section.key}`}
        style={[
          styles.sectionHeader,
          {
            backgroundColor: isCardSurface ? colors.bgChrome : colors.bgSubtle,
            borderBottomColor: colors.borderHairline,
            paddingHorizontal: metrics.contentPaddingHorizontal,
          },
        ]}
      >
        <Text
          style={[
            typography.caption,
            styles.sectionHeaderTitle,
            { color: colors.textSecondary },
          ]}
        >
          {`${section.label} · ${section.data.length}`}
        </Text>
      </View>
    ),
    [
      colors.bgChrome,
      colors.bgSubtle,
      colors.borderHairline,
      colors.textSecondary,
      isCardSurface,
      metrics.contentPaddingHorizontal,
      typography.caption,
    ],
  );

  const renderItem = useCallback(
    ({ item, index, section }: SectionListRenderItemInfo<TaskResource, ArchiveMonthGroup>) => {
      const isLast = index === section.data.length - 1;
      const doneLabel = formatIsoTimestampDay(
        item.completed_at,
        today,
        timezone,
        dateTimePrefs,
      );
      const archivedLabel = formatIsoTimestampDay(
        item.archived_at,
        today,
        timezone,
        dateTimePrefs,
      );
      const subCount = item.subtasks?.length ?? 0;

      return (
        <View
          testID={`tasks-archive-row-${item.id}`}
          style={[
            styles.row,
            isCardSurface
              ? {
                  marginHorizontal: spacing.md,
                  marginBottom: isLast ? spacing.sm : metrics.itemGap,
                  borderRadius: metrics.itemRadius,
                  borderWidth: 1,
                  borderColor: colors.borderHairline,
                  backgroundColor: colors.bgElevated,
                  paddingHorizontal: spacing.lg,
                  paddingVertical: spacing.md,
                }
              : {
                  borderBottomWidth: 1,
                  borderBottomColor: colors.borderHairline,
                  backgroundColor: colors.bgCanvas,
                  paddingHorizontal: metrics.contentPaddingHorizontal,
                  paddingVertical: spacing.md,
                },
          ]}
        >
          <Pressable
            testID={`tasks-archive-open-${item.id}`}
            onPress={onSelectTask ? () => onSelectTask(item) : undefined}
            accessibilityRole="button"
            accessibilityLabel={item.title}
            style={styles.rowMain}
          >
            <View style={styles.titleRow}>
              <Text
                numberOfLines={2}
                style={[typography.bodyMedium, styles.rowTitle, { color: colors.textPrimary }]}
              >
                {item.title}
              </Text>
              <Text style={[typography.monoSmall, styles.tabular, { color: colors.textMuted }]}>
                {item.ref}
              </Text>
            </View>
            <View style={styles.metaRow}>
              {subCount > 0 ? (
                <Text style={[typography.caption, { color: colors.textSecondary }]}>
                  {`${subCount} ${subCount === 1 ? 'subtask' : 'subtasks'}`}
                </Text>
              ) : null}
              {doneLabel ? (
                <Text style={[typography.caption, { color: colors.textMuted }]}>
                  {`Done ${doneLabel}`}
                </Text>
              ) : archivedLabel ? (
                <Text style={[typography.caption, { color: colors.textMuted }]}>
                  {`Archived ${archivedLabel}`}
                </Text>
              ) : null}
            </View>
          </Pressable>

          <Pressable
            testID={`tasks-unarchive-${item.id}`}
            disabled={busy || Boolean(pendingTaskIds?.has(item.id))}
            onPress={() => void onUnarchive(item)}
            accessibilityRole="button"
            accessibilityLabel={`Unarchive ${item.title}`}
            accessibilityState={{ disabled: busy || Boolean(pendingTaskIds?.has(item.id)) }}
            style={({ pressed }) => [
              styles.actionButton,
              {
                borderRadius: effectiveSurface === 'flat' ? radii.xs : radii.sm,
                borderColor: colors.borderHairline,
                backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                opacity: busy || pendingTaskIds?.has(item.id) ? 0.5 : 1,
              },
            ]}
          >
            <ArchiveRestore size={14} color={colors.accentText} strokeWidth={2} />
            <Text style={[typography.caption, { color: colors.accentText }]}>Unarchive</Text>
          </Pressable>
        </View>
      );
    },
    [
      busy,
      colors.accentText,
      colors.bgCanvas,
      colors.bgElevated,
      colors.bgHover,
      colors.bgSubtle,
      colors.borderHairline,
      colors.textMuted,
      colors.textPrimary,
      colors.textSecondary,
      dateTimePrefs,
      effectiveSurface,
      isCardSurface,
      metrics.contentPaddingHorizontal,
      metrics.itemGap,
      metrics.itemRadius,
      onSelectTask,
      onUnarchive,
      pendingTaskIds,
      radii.sm,
      radii.xs,
      spacing.lg,
      spacing.md,
      spacing.sm,
      timezone,
      today,
      typography.bodyMedium,
      typography.caption,
      typography.monoSmall,
    ],
  );

  if (isLoading && tasks.length === 0) {
    return (
      <View testID={`${testID}-loading`} style={styles.centerState}>
        <ActivityIndicator color={colors.accent} />
        <Text style={[typography.secondary, { color: colors.textSecondary }]}>
          Loading Archive…
        </Text>
      </View>
    );
  }

  if (errorMessage && tasks.length === 0) {
    return (
      <View testID={`${testID}-error`} style={styles.centerState}>
        <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
          Could not load Archive
        </Text>
        <Text style={[typography.secondary, styles.centerCopy, { color: colors.textSecondary }]}>
          {errorMessage}
        </Text>
        {onRetry ? (
          <Pressable
            testID="tasks-archive-retry"
            onPress={onRetry}
            accessibilityRole="button"
            accessibilityLabel="Retry loading Archive"
            style={[
              styles.retryButton,
              {
                borderRadius: effectiveSurface === 'flat' ? radii.xs : radii.sm,
                borderColor: colors.borderHairline,
                backgroundColor: colors.bgElevated,
              },
            ]}
          >
            <Text style={[typography.caption, { color: colors.accentText }]}>Try again</Text>
          </Pressable>
        ) : null}
      </View>
    );
  }

  if (sections.length === 0 && !hasMore) {
    return (
      <View testID="tasks-archive-empty" style={styles.centerState}>
        <Archive size={26} color={colors.textMuted} strokeWidth={1.6} />
        <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
          No archived tasks yet
        </Text>
        <Text style={[typography.secondary, styles.centerCopy, { color: colors.textSecondary }]}>
          Completed tasks you archive appear here grouped by month.
        </Text>
      </View>
    );
  }

  return (
    <SectionList<TaskResource, ArchiveMonthGroup>
      testID={testID}
      sections={sections}
      keyExtractor={(item) => item.id}
      renderSectionHeader={renderSectionHeader}
      renderItem={renderItem}
      stickySectionHeadersEnabled={false}
      refreshControl={refreshControl as React.ReactElement<RefreshControlProps> | undefined}
      onEndReached={hasMore && !isLoadingMore && onLoadMore ? onLoadMore : undefined}
      onEndReachedThreshold={0.4}
      removeClippedSubviews={false}
      contentContainerStyle={{ paddingBottom: spacing.xxl }}
      ListFooterComponent={
        hasMore ? (
          <View style={styles.footer}>
            {isLoadingMore ? (
              <ActivityIndicator color={colors.accent} />
            ) : onLoadMore ? (
              <Pressable
                testID="tasks-archive-load-more"
                onPress={onLoadMore}
                accessibilityRole="button"
                accessibilityLabel="Load more archived tasks"
                style={[
                  styles.loadMoreButton,
                  {
                    borderRadius: effectiveSurface === 'flat' ? radii.xs : radii.sm,
                    borderColor: colors.borderHairline,
                    backgroundColor: colors.bgElevated,
                  },
                ]}
              >
                <Text style={[typography.caption, { color: colors.accentText }]}>
                  Load more
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : undefined
      }
    />
  );
});

/* -------------------------------------------------------------------------- */
/* Tasks Trash View (virtualized FlatList with Restore, Delete, Empty Trash)  */
/* -------------------------------------------------------------------------- */

export interface TasksTrashViewProps {
  readonly tasks: readonly TaskResource[];
  readonly today: string;
  readonly timezone: string;
  readonly dateTimePrefs?: Partial<CalendarDateTimePreferences>;
  readonly isLoading: boolean;
  readonly hasMore?: boolean;
  readonly isLoadingMore?: boolean;
  readonly isOffline?: boolean;
  readonly busy?: boolean;
  readonly pendingTaskIds?: ReadonlySet<string>;
  readonly errorMessage?: string | null;
  readonly refreshControl?: React.ReactElement<RefreshControlProps> | React.ReactElement;
  readonly onRetry?: () => void;
  readonly onLoadMore?: () => void;
  readonly onRestore: (task: TaskResource) => void | Promise<void>;
  readonly onPermanentDelete: (task: TaskResource) => void | Promise<void>;
  readonly onEmptyTrash: () => void | Promise<void>;
  readonly testID?: string;
}

type TrashConfirmState =
  | { readonly kind: 'item'; readonly task: TaskResource }
  | { readonly kind: 'all' };

/**
 * Virtualized Tasks Trash view (#1121):
 * - 30-day retention note + `"Empty Trash"` button with confirmation modal
 * - Per-row `"Restore"` and `"Delete permanently"` (with confirmation modal)
 * - Cursor pagination past 50 items
 * - Clear offline guard for online-only Trash actions
 * - Concrete 3 tablet Surface styles (`inset`, `hybrid`, `flat`) and `Phone look`
 */
export const TasksTrashView = memo(function TasksTrashView({
  tasks,
  today,
  timezone,
  dateTimePrefs,
  isLoading,
  hasMore = false,
  isLoadingMore = false,
  isOffline = false,
  busy = false,
  pendingTaskIds,
  errorMessage = null,
  refreshControl,
  onRetry,
  onLoadMore,
  onRestore,
  onPermanentDelete,
  onEmptyTrash,
  testID = 'tasks-trash-view',
}: TasksTrashViewProps) {
  const layout = useResponsiveLayout();
  const { theme, surface } = useTheme();
  const { colors, colorMode, radii, shadows, spacing, typography } = theme;
  const effectiveSurface = layout.isPhone ? 'phone' : surface;
  const metrics = allSurfaceMetrics[effectiveSurface];
  const isCardSurface = metrics.itemUsesCard;
  const actionsDisabled = isOffline || busy;

  const [confirmState, setConfirmState] = useState<TrashConfirmState | null>(null);

  const handleConfirmAccept = useCallback(async () => {
    if (!confirmState) {
      return;
    }
    const target = confirmState;
    setConfirmState(null);
    if (target.kind === 'item') {
      await onPermanentDelete(target.task);
    } else {
      await onEmptyTrash();
    }
  }, [confirmState, onEmptyTrash, onPermanentDelete]);

  const renderItem = useCallback(
    ({ item, index }: ListRenderItemInfo<TaskResource>) => {
      const isLast = index === tasks.length - 1;
      const deletedLabel = formatIsoTimestampDay(
        item.deleted_at,
        today,
        timezone,
        dateTimePrefs,
      );
      const subCount = item.subtasks?.length ?? 0;
      const rowActionsDisabled = actionsDisabled || Boolean(pendingTaskIds?.has(item.id));

      return (
        <View
          testID={`tasks-trash-row-${item.id}`}
          style={[
            styles.trashRow,
            isCardSurface
              ? {
                  marginHorizontal: spacing.md,
                  marginBottom: isLast ? 0 : metrics.itemGap,
                  borderRadius: metrics.itemRadius,
                  borderWidth: 1,
                  borderColor: colors.borderHairline,
                  backgroundColor: colors.bgElevated,
                  paddingHorizontal: spacing.lg,
                  paddingVertical: spacing.md,
                }
              : {
                  borderBottomWidth: 1,
                  borderBottomColor: colors.borderHairline,
                  backgroundColor: colors.bgCanvas,
                  paddingHorizontal: metrics.contentPaddingHorizontal,
                  paddingVertical: spacing.md,
                },
          ]}
        >
          <View style={styles.titleRow}>
            <Text
              numberOfLines={2}
              style={[typography.bodyMedium, styles.rowTitle, { color: colors.textPrimary }]}
            >
              {item.title}
              {item.parent_id ? (
                <Text style={{ color: colors.textMuted }}>
                  {item.parent_title ? ` · Subtask of ${item.parent_title}` : ' · Subtask'}
                </Text>
              ) : null}
            </Text>
            <Text style={[typography.monoSmall, styles.tabular, { color: colors.textMuted }]}>
              {item.ref}
            </Text>
          </View>

          <View style={styles.metaRow}>
            {subCount > 0 ? (
              <Text style={[typography.caption, { color: colors.textSecondary }]}>
                {`${subCount} ${subCount === 1 ? 'subtask' : 'subtasks'}`}
              </Text>
            ) : null}
            {deletedLabel ? (
              <Text style={[typography.caption, { color: colors.textMuted }]}>
                {`Deleted ${deletedLabel}`}
              </Text>
            ) : null}
          </View>

          <View style={styles.trashActionsRow}>
            <Pressable
              testID={`tasks-trash-restore-${item.id}`}
              disabled={rowActionsDisabled}
              onPress={() => void onRestore(item)}
              accessibilityRole="button"
              accessibilityLabel={`Restore ${item.title}`}
              accessibilityState={{ disabled: rowActionsDisabled }}
              style={({ pressed }) => [
                styles.actionButton,
                {
                  borderRadius: effectiveSurface === 'flat' ? radii.xs : radii.sm,
                  borderColor: colors.borderHairline,
                  backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                  opacity: rowActionsDisabled ? 0.45 : 1,
                },
              ]}
            >
              <RotateCcw size={13} color={colors.accentText} strokeWidth={2} />
              <Text style={[typography.caption, { color: colors.accentText }]}>Restore</Text>
            </Pressable>

            <Pressable
              testID={`tasks-trash-delete-forever-${item.id}`}
              disabled={rowActionsDisabled}
              onPress={() => setConfirmState({ kind: 'item', task: item })}
              accessibilityRole="button"
              accessibilityLabel={`Delete ${item.title} permanently`}
              accessibilityState={{ disabled: rowActionsDisabled }}
              style={({ pressed }) => [
                styles.actionButton,
                {
                  borderRadius: effectiveSurface === 'flat' ? radii.xs : radii.sm,
                  borderColor: colors.statusErr,
                  backgroundColor: pressed ? colors.bgHover : 'transparent',
                  opacity: rowActionsDisabled ? 0.45 : 1,
                },
              ]}
            >
              <Trash2 size={13} color={colors.statusErr} strokeWidth={2} />
              <Text style={[typography.caption, { color: colors.statusErr }]}>
                Delete permanently
              </Text>
            </Pressable>
          </View>
        </View>
      );
    },
    [
      actionsDisabled,
      colors.accentText,
      colors.bgCanvas,
      colors.bgElevated,
      colors.bgHover,
      colors.bgSubtle,
      colors.borderHairline,
      colors.statusErr,
      colors.textMuted,
      colors.textPrimary,
      colors.textSecondary,
      dateTimePrefs,
      effectiveSurface,
      isCardSurface,
      metrics.contentPaddingHorizontal,
      metrics.itemGap,
      metrics.itemRadius,
      onRestore,
      pendingTaskIds,
      radii.sm,
      radii.xs,
      spacing.lg,
      spacing.md,
      tasks.length,
      timezone,
      today,
      typography.bodyMedium,
      typography.caption,
      typography.monoSmall,
    ],
  );

  if (isLoading && tasks.length === 0) {
    return (
      <View testID={`${testID}-loading`} style={styles.centerState}>
        <ActivityIndicator color={colors.accent} />
        <Text style={[typography.secondary, { color: colors.textSecondary }]}>
          Loading Trash…
        </Text>
      </View>
    );
  }

  if (errorMessage && tasks.length === 0) {
    return (
      <View testID={`${testID}-error`} style={styles.centerState}>
        <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
          Could not load Trash
        </Text>
        <Text style={[typography.secondary, styles.centerCopy, { color: colors.textSecondary }]}>
          {errorMessage}
        </Text>
        {onRetry ? (
          <Pressable
            testID="tasks-trash-retry"
            onPress={onRetry}
            accessibilityRole="button"
            accessibilityLabel="Retry loading Trash"
            style={[
              styles.retryButton,
              {
                borderRadius: effectiveSurface === 'flat' ? radii.xs : radii.sm,
                borderColor: colors.borderHairline,
                backgroundColor: colors.bgElevated,
              },
            ]}
          >
            <Text style={[typography.caption, { color: colors.accentText }]}>Try again</Text>
          </Pressable>
        ) : null}
      </View>
    );
  }

  if (tasks.length === 0 && !hasMore) {
    return (
      <View testID="tasks-trash-empty" style={styles.centerState}>
        <Trash2 size={26} color={colors.textMuted} strokeWidth={1.6} />
        <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
          Trash is empty
        </Text>
        <Text style={[typography.secondary, styles.centerCopy, { color: colors.textSecondary }]}>
          Deleted tasks stay in Trash for 30 days before permanent removal.
        </Text>
      </View>
    );
  }

  const dialogShadow =
    effectiveSurface === 'inset' || effectiveSurface === 'hybrid'
      ? shadowTokenToStyle(shadows.shadowOverlay)
      : undefined;

  return (
    <View style={styles.flex}>
      {isOffline ? (
        <View
          testID="tasks-trash-offline-banner"
          style={[
            styles.offlineBanner,
            {
              backgroundColor: colors.waitingSurface,
              borderBottomColor: colors.borderHairline,
              paddingHorizontal: metrics.contentPaddingHorizontal,
            },
          ]}
        >
          <WifiOff size={14} color={colors.statusWarn} strokeWidth={2} />
          <Text style={[typography.caption, { color: colors.textSecondary }]}>
            Offline — Restore, Delete permanently, and Empty Trash require a connection.
          </Text>
        </View>
      ) : null}

      <FlatList<TaskResource>
        testID={testID}
        data={tasks}
        keyExtractor={(item) => item.id}
        renderItem={renderItem}
        refreshControl={refreshControl as React.ReactElement<RefreshControlProps> | undefined}
        onEndReached={hasMore && !isLoadingMore && onLoadMore ? onLoadMore : undefined}
        onEndReachedThreshold={0.4}
        removeClippedSubviews={false}
        contentContainerStyle={{ paddingBottom: spacing.xxl }}
        ListHeaderComponent={
          <View
            style={[
              styles.trashHeader,
              {
                borderBottomColor: colors.borderHairline,
                paddingHorizontal: metrics.contentPaddingHorizontal,
                marginBottom: isCardSurface ? spacing.sm : 0,
              },
            ]}
          >
            <Text
              style={[
                typography.caption,
                styles.trashNote,
                { color: colors.textSecondary },
              ]}
            >
              Items in Trash are permanently deleted after 30 days.
            </Text>
            <Pressable
              testID="tasks-trash-empty-button"
              disabled={actionsDisabled}
              onPress={() => setConfirmState({ kind: 'all' })}
              accessibilityRole="button"
              accessibilityLabel="Empty Trash"
              accessibilityState={{ disabled: actionsDisabled }}
              style={({ pressed }) => [
                styles.actionButton,
                {
                  borderRadius: effectiveSurface === 'flat' ? radii.xs : radii.sm,
                  borderColor: colors.statusErr,
                  backgroundColor: pressed ? colors.bgHover : 'transparent',
                  opacity: actionsDisabled ? 0.45 : 1,
                },
              ]}
            >
              <Trash2 size={13} color={colors.statusErr} strokeWidth={2} />
              <Text style={[typography.caption, { color: colors.statusErr }]}>
                Empty Trash
              </Text>
            </Pressable>
          </View>
        }
        ListFooterComponent={
          hasMore ? (
            <View style={styles.footer}>
              {isLoadingMore ? (
                <ActivityIndicator color={colors.accent} />
              ) : onLoadMore ? (
                <Pressable
                  testID="tasks-trash-load-more"
                  onPress={onLoadMore}
                  accessibilityRole="button"
                  accessibilityLabel="Load more trashed tasks"
                  style={[
                    styles.loadMoreButton,
                    {
                      borderRadius: effectiveSurface === 'flat' ? radii.xs : radii.sm,
                      borderColor: colors.borderHairline,
                      backgroundColor: colors.bgElevated,
                    },
                  ]}
                >
                  <Text style={[typography.caption, { color: colors.accentText }]}>
                    Load more
                  </Text>
                </Pressable>
              ) : null}
            </View>
          ) : undefined
        }
      />

      <Modal
        visible={confirmState !== null}
        transparent
        animationType="fade"
        supportedOrientations={MODAL_SUPPORTED_ORIENTATIONS}
        onRequestClose={() => setConfirmState(null)}
      >
        <Pressable
          onPress={() => setConfirmState(null)}
          style={[
            styles.modalBackdrop,
            { backgroundColor: overlayScrim[colorMode] },
          ]}
        >
          <Pressable
            testID="tasks-trash-confirm-dialog"
            onPress={(e) => e.stopPropagation()}
            style={[
              styles.confirmCard,
              {
                backgroundColor: colors.bgElevated,
                borderColor: colors.borderStrong,
                borderRadius: effectiveSurface === 'flat' ? radii.sm : radii.sheet,
              },
              dialogShadow,
            ]}
          >
            <Text style={[typography.bodySemibold, { color: colors.textPrimary }]}>
              {confirmState?.kind === 'all' ? 'Empty Trash?' : 'Delete permanently?'}
            </Text>
            <Text style={[typography.secondary, { color: colors.textSecondary }]}>
              {confirmState?.kind === 'all'
                ? 'Permanently delete everything in Trash? This cannot be undone.'
                : confirmState?.task.subtasks && confirmState.task.subtasks.length > 0
                  ? `Permanently delete “${confirmState.task.title}” and its ${confirmState.task.subtasks.length} ${confirmState.task.subtasks.length === 1 ? 'subtask' : 'subtasks'}? This cannot be undone.`
                  : `Permanently delete “${confirmState?.task.title ?? ''}”? This cannot be undone.`}
            </Text>
            <View style={styles.confirmActions}>
              <Pressable
                testID="tasks-trash-confirm-cancel"
                onPress={() => setConfirmState(null)}
                accessibilityRole="button"
                accessibilityLabel="Cancel"
                style={[
                  styles.confirmBtn,
                  {
                    borderRadius: effectiveSurface === 'flat' ? radii.xs : radii.sm,
                    borderColor: colors.borderHairline,
                    backgroundColor: colors.bgSubtle,
                  },
                ]}
              >
                <Text style={[typography.caption, { color: colors.textPrimary }]}>Cancel</Text>
              </Pressable>
              <Pressable
                testID="tasks-trash-confirm-accept"
                onPress={() => void handleConfirmAccept()}
                accessibilityRole="button"
                accessibilityLabel={
                  confirmState?.kind === 'all' ? 'Empty Trash' : 'Delete permanently'
                }
                style={[
                  styles.confirmBtn,
                  {
                    borderRadius: effectiveSurface === 'flat' ? radii.xs : radii.sm,
                    borderColor: colors.statusErr,
                    backgroundColor: colors.statusErr,
                  },
                ]}
              >
                <Text style={[typography.caption, { color: colors.accentFg }]}>
                  {confirmState?.kind === 'all' ? 'Empty Trash' : 'Delete permanently'}
                </Text>
              </Pressable>
            </View>
          </Pressable>
        </Pressable>
      </Modal>
    </View>
  );
});

const styles = StyleSheet.create({
  flex: {
    flex: 1,
    minHeight: 0,
  },
  sectionHeader: {
    paddingVertical: 8,
    borderBottomWidth: 1,
  },
  sectionHeaderTitle: {
    fontWeight: '600',
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  rowMain: {
    flex: 1,
    minWidth: 0,
    gap: 4,
  },
  trashRow: {
    gap: 6,
  },
  titleRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 8,
  },
  rowTitle: {
    flex: 1,
  },
  tabular: {
    fontVariant: ['tabular-nums'],
  },
  metaRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 10,
  },
  trashHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    paddingVertical: 10,
    borderBottomWidth: 1,
  },
  trashNote: {
    flex: 1,
  },
  trashActionsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginTop: 4,
  },
  actionButton: {
    minHeight: 34,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  offlineBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 8,
    borderBottomWidth: 1,
  },
  centerState: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
    gap: 8,
  },
  centerCopy: {
    textAlign: 'center',
  },
  retryButton: {
    marginTop: 6,
    minHeight: designChromeMetrics.touchTargetMin,
    paddingHorizontal: 14,
    justifyContent: 'center',
    borderWidth: 1,
  },
  footer: {
    paddingVertical: 16,
    alignItems: 'center',
  },
  loadMoreButton: {
    minHeight: 38,
    paddingHorizontal: 16,
    justifyContent: 'center',
    borderWidth: 1,
  },
  modalBackdrop: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    padding: 24,
  },
  confirmCard: {
    width: '100%',
    maxWidth: 360,
    padding: 18,
    borderWidth: 1,
    gap: 12,
  },
  confirmActions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 8,
    marginTop: 4,
  },
  confirmBtn: {
    minHeight: 38,
    paddingHorizontal: 14,
    justifyContent: 'center',
    borderWidth: 1,
  },
});
