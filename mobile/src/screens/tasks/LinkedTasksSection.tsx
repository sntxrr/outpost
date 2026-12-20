import type { OutpostApiClient } from '@outpost/api-client';
import { useQueryClient } from '@tanstack/react-query';
import { Check, Hourglass, ListTodo, Repeat } from 'lucide-react-native';
import React, { Suspense, memo, useCallback, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  View,
  type ModalProps,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import {
  getDeviceTimeZone,
  type CalendarDateTimePreferences,
} from '@/calendar-primitives';
import { useOptionalCoreRuntime, useOptionalMobileRuntime } from '@/core';
import { useResponsiveLayout } from '@/layout';
import {
  getOverlayDetailRenderer,
  openInAppLink,
} from '@/navigation';
import type { PendingChangesEngine, TaskLinkKind } from '@/queue';
import type { CacheStore, DurableWave2StagingStore } from '@/storage';
import { shadowTokenToStyle } from '@/surfaces';
import {
  chromeMetrics as designChromeMetrics,
  overlayScrim,
  surfaceMetrics as allSurfaceMetrics,
  useTheme,
} from '@/theme';

import {
  executeTaskComplete,
  executeTaskUncomplete,
  partitionLinkedTasks,
  useLinkedTasksQuery,
  useLocalToday,
  useTaskStagesQuery,
} from './tasks-queries';
import {
  formatTaskDueLabel,
  isTaskBlocked,
  isTaskEffectivelyDone,
  type TaskColumnResource,
  type TaskResource,
} from './types';

const MODAL_SUPPORTED_ORIENTATIONS: NonNullable<ModalProps['supportedOrientations']> = [
  'portrait',
  'portrait-upside-down',
  'landscape',
  'landscape-left',
  'landscape-right',
];

const LazyTaskDetailPane = React.lazy(async () => {
  try {
    const mod = await import('./TaskDetailPane');
    return { default: mod.TaskDetailPane };
  } catch {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('./TaskDetailPane') as typeof import('./TaskDetailPane');
    return { default: mod.TaskDetailPane };
  }
});

export interface LinkedTaskNotice {
  readonly message: string;
  readonly detail?: string;
  readonly undo?: () => void;
}

export interface LinkedTasksSectionProps {
  readonly kind: TaskLinkKind;
  readonly targetId?: string | null;
  /** Optional list of target IDs (e.g. all message IDs in an Email thread). */
  readonly targetIds?: readonly string[];
  /** Primary/newest target ID guaranteed to be queried even in 16+ item threads. */
  readonly primaryTargetId?: string | null;
  /** Display name used for the `"Waiting on <Name>"` heading on Contacts. */
  readonly contactName?: string;
  readonly heading?: string;
  readonly headerAction?: React.ReactNode;
  readonly hideWhenEmpty?: boolean;
  readonly emptyText?: string;
  readonly compact?: boolean;
  readonly today?: string;
  readonly timezone?: string;
  readonly dateTimePrefs?: Partial<CalendarDateTimePreferences>;
  readonly stages?: readonly TaskColumnResource[];
  readonly apiClient?: OutpostApiClient | null;
  readonly cacheStore?: CacheStore | null;
  readonly queueEngine?: PendingChangesEngine | null;
  readonly stagingStore?: DurableWave2StagingStore | null;
  readonly isOffline?: boolean;
  readonly onOpenTask?: (task: TaskResource) => void;
  readonly onNotice?: (notice: LinkedTaskNotice) => void;
  readonly testID?: string;
}

interface LinkedTaskRowProps {
  readonly task: TaskResource;
  readonly today: string;
  readonly dateTimePrefs?: Partial<CalendarDateTimePreferences>;
  readonly pending: boolean;
  readonly onToggleDone: (task: TaskResource, nextDone: boolean) => void;
  readonly onOpen: (task: TaskResource) => void;
}

const LinkedTaskRow = memo(function LinkedTaskRow({
  task,
  today,
  dateTimePrefs,
  pending,
  onToggleDone,
  onOpen,
}: LinkedTaskRowProps) {
  const layout = useResponsiveLayout();
  const { theme, surface } = useTheme();
  const { colors, radii, typography } = theme;
  const effectiveSurface = layout.isPhone ? 'phone' : surface;

  const done = isTaskEffectivelyDone(task, today);
  const blocked = isTaskBlocked(task);
  const dueLabel = formatTaskDueLabel(task.due_date, task.due_time, today, dateTimePrefs);
  const isOverdue = Boolean(task.due_date && task.due_date < today && !done);

  const rowRadius =
    effectiveSurface === 'flat'
      ? radii.none
      : effectiveSurface === 'hybrid'
        ? radii.xs
        : radii.sm;

  return (
    <View
      testID={`linked-task-row-${task.ref}`}
      style={[
        styles.row,
        {
          borderRadius: rowRadius,
          backgroundColor: blocked && !done ? colors.waitingSurface : 'transparent',
          borderBottomColor: colors.borderHairline,
        },
      ]}
    >
      <Pressable
        testID={`linked-task-checkbox-${task.ref}`}
        disabled={pending}
        onPress={() => onToggleDone(task, !done)}
        hitSlop={6}
        accessibilityRole="checkbox"
        accessibilityLabel={done ? `Uncheck ${task.title}` : `Complete ${task.title}`}
        accessibilityState={{ checked: done, disabled: pending }}
        style={styles.checkboxHit}
      >
        <View
          style={[
            styles.checkboxBox,
            {
              borderRadius: radii.xs,
              borderColor: done ? colors.accent : colors.borderStrong,
              backgroundColor: done ? colors.accent : 'transparent',
              opacity: pending ? 0.5 : 1,
            },
          ]}
        >
          {done ? <Check size={12} color={colors.accentFg} strokeWidth={2.6} /> : null}
        </View>
      </Pressable>

      <Pressable
        testID={`linked-task-open-${task.ref}`}
        onPress={() => onOpen(task)}
        accessibilityRole="button"
        accessibilityLabel={`Open task ${task.ref}: ${task.title}`}
        style={({ pressed }) => [
          styles.rowOpenButton,
          {
            borderRadius: rowRadius,
            backgroundColor: pressed ? colors.bgHover : 'transparent',
          },
        ]}
      >
        <Text
          numberOfLines={1}
          style={[
            typography.micro,
            styles.refBadge,
            {
              color: colors.textMuted,
              backgroundColor: colors.bgSubtle,
              borderRadius: radii.xs,
            },
          ]}
        >
          {task.ref}
        </Text>

        <View style={styles.titleCol}>
          <Text
            numberOfLines={1}
            style={[
              typography.secondary,
              {
                color: done ? colors.textMuted : colors.textPrimary,
                textDecorationLine: done ? 'line-through' : 'none',
              },
            ]}
          >
            {task.title}
            {task.parent_title ? ` · ${task.parent_title}` : ''}
          </Text>
        </View>

        {blocked ? (
          <Hourglass
            size={12}
            color={colors.statusWarn}
            strokeWidth={1.9}
            accessibilityLabel="Blocked"
          />
        ) : null}

        {task.has_recurrence ? (
          <Repeat
            size={12}
            color={colors.textMuted}
            strokeWidth={1.9}
            accessibilityLabel="Repeats"
          />
        ) : null}

        {dueLabel ? (
          <Text
            numberOfLines={1}
            style={[
              typography.micro,
              {
                color: isOverdue ? colors.statusErr : colors.textSecondary,
                fontWeight: isOverdue ? '600' : '400',
              },
            ]}
          >
            {dueLabel}
          </Text>
        ) : null}
      </Pressable>
    </View>
  );
});

/**
 * Shared inline linked `Task`s section (#1126):
 * - Queries `GET /api/v1/tasks/linked` under `['tasks', 'linked', ...]` query keys so
 *   `sync/invalidation.ts` (`['tasks']`) refreshes automatically across Email, Contacts,
 *   and Calendar.
 * - Partitions Contact tasks into `"Waiting on <Name>"` and `"Linked tasks"`.
 * - Renders working inline checkboxes (online + offline `#1117` `Pending Changes` with
 *   recurring occurrence baseline) and one-tap opening into the full `Task` sheet.
 * - Adapts across all 3 tablet Surface styles (`inset`, `hybrid`, `flat`) and `Phone look`
 *   in Light & Dark modes.
 */
export const LinkedTasksSection = memo(function LinkedTasksSection({
  kind,
  targetId,
  targetIds,
  primaryTargetId,
  contactName,
  heading = 'Linked tasks',
  headerAction,
  hideWhenEmpty = true,
  emptyText = 'No linked tasks.',
  compact = false,
  today: explicitToday,
  timezone: explicitTimezone,
  dateTimePrefs,
  stages: explicitStages,
  apiClient: explicitApiClient,
  cacheStore: explicitCacheStore,
  queueEngine: explicitQueueEngine,
  stagingStore: explicitStagingStore,
  isOffline: explicitIsOffline,
  onOpenTask,
  onNotice,
  testID = 'linked-tasks-section',
}: LinkedTasksSectionProps) {
  const coreRuntime = useOptionalCoreRuntime();
  const mobileRuntime = useOptionalMobileRuntime();
  const queryClient = useQueryClient();
  const layout = useResponsiveLayout();
  const insets = useSafeAreaInsets();
  const { theme, surface } = useTheme();
  const { colors, colorMode, radii, shadows, spacing, typography } = theme;
  const effectiveSurface = layout.isPhone ? 'phone' : surface;
  const metrics = allSurfaceMetrics[effectiveSurface];

  const apiClient =
    explicitApiClient !== undefined ? explicitApiClient : (coreRuntime?.apiClient ?? null);
  const cacheStore =
    explicitCacheStore !== undefined
      ? explicitCacheStore
      : (mobileRuntime?.storage?.cache ?? null);
  const queueEngine =
    explicitQueueEngine !== undefined
      ? explicitQueueEngine
      : (mobileRuntime?.queueEngine ?? null);
  const stagingStore =
    explicitStagingStore !== undefined
      ? explicitStagingStore
      : (mobileRuntime?.wave2StagingStore ?? null);
  const isOffline =
    explicitIsOffline !== undefined
      ? explicitIsOffline
      : coreRuntime?.reachability.status === 'offline';

  const timezone = explicitTimezone || dateTimePrefs?.timezone || getDeviceTimeZone();
  const liveToday = useLocalToday(timezone);
  const today = explicitToday || liveToday;

  const linkedQuery = useLinkedTasksQuery(apiClient, {
    kind,
    targetId,
    targetIds,
    primaryTargetId,
    enabled: !isOffline,
  });

  const [pendingTaskIds, setPendingTaskIds] = useState<ReadonlySet<string>>(() => new Set());
  const [inlineNotice, setInlineNotice] = useState<LinkedTaskNotice | null>(null);
  const [activeSheetTask, setActiveSheetTask] = useState<TaskResource | null>(null);
  const flushDetailRef = useRef<(() => void) | null>(null);

  const stagesQuery = useTaskStagesQuery(
    apiClient,
    timezone,
    Boolean(activeSheetTask) && !explicitStages && !isOffline,
  );
  const effectiveStages = explicitStages ?? stagesQuery.data ?? EMPTY_STAGES;

  const tasks = useMemo(() => linkedQuery.data ?? EMPTY_TASKS, [linkedQuery.data]);
  const { waitingTasks, linkedTasks } = useMemo(
    () => partitionLinkedTasks(tasks, kind, targetId),
    [kind, targetId, tasks],
  );

  const emitNotice = useCallback(
    (notice: LinkedTaskNotice) => {
      if (onNotice) {
        onNotice(notice);
      } else {
        setInlineNotice(notice);
      }
    },
    [onNotice],
  );

  const handleToggleDone = useCallback(
    async (task: TaskResource, nextDone: boolean) => {
      if (pendingTaskIds.has(task.id)) {
        return;
      }
      setPendingTaskIds((prev) => {
        const next = new Set(prev);
        next.add(task.id);
        return next;
      });
      try {
        if (nextDone) {
          const outcome = await executeTaskComplete({
            apiClient,
            queueEngine,
            stagingStore,
            isOffline,
            task,
            timezone,
            queryClient,
          });
          if (outcome.status === 'error' || outcome.status === 'offline_blocked') {
            emitNotice({ message: outcome.message });
            return;
          }
          const completedTask =
            outcome.status === 'sent' && outcome.data ? outcome.data : task;
          const cascadedIds =
            outcome.status === 'sent' ? outcome.data?.cascaded_subtask_ids : undefined;
          emitNotice({
            message:
              outcome.status === 'queued'
                ? `Checked off ${task.ref} (offline)`
                : `Checked off ${task.ref}`,
            undo: () => {
              void executeTaskUncomplete({
                apiClient,
                queueEngine,
                stagingStore,
                isOffline,
                task: completedTask,
                restoreSubtaskIds: cascadedIds && cascadedIds.length > 0 ? cascadedIds : undefined,
                timezone,
                queryClient,
              }).then(() => setInlineNotice(null));
            },
          });
        } else {
          const outcome = await executeTaskUncomplete({
            apiClient,
            queueEngine,
            stagingStore,
            isOffline,
            task,
            timezone,
            queryClient,
          });
          if (outcome.status === 'error' || outcome.status === 'offline_blocked') {
            emitNotice({ message: outcome.message });
          } else {
            setInlineNotice(null);
          }
        }
      } finally {
        setPendingTaskIds((prev) => {
          const next = new Set(prev);
          next.delete(task.id);
          return next;
        });
      }
    },
    [apiClient, emitNotice, isOffline, pendingTaskIds, queryClient, queueEngine, stagingStore, timezone],
  );

  const handleOpenTask = useCallback(
    (task: TaskResource) => {
      if (onOpenTask) {
        onOpenTask(task);
        return;
      }
      if (getOverlayDetailRenderer('task')) {
        const res = openInAppLink(`/tasks/${encodeURIComponent(task.id)}`, {
          label: task.ref ? `${task.ref} · ${task.title}` : task.title,
        });
        if (res.handled) {
          return;
        }
      }
      setActiveSheetTask(task);
    },
    [onOpenTask],
  );

  const handleCloseSheet = useCallback(() => {
    flushDetailRef.current?.();
    setActiveSheetTask(null);
  }, []);

  const totalCount = waitingTasks.length + linkedTasks.length;
  if (totalCount === 0 && hideWhenEmpty && !headerAction && !inlineNotice) {
    return null;
  }

  const isInsetCard = !layout.isPhone && effectiveSurface === 'inset';
  const isHybrid = !layout.isPhone && effectiveSurface === 'hybrid';
  const containerStyle = isInsetCard
    ? {
        backgroundColor: colors.bgElevated,
        borderColor: colors.borderHairline,
        borderWidth: 1,
        borderRadius: radii.md,
        padding: compact ? spacing.sm : spacing.md,
      }
    : isHybrid
      ? {
          backgroundColor: colors.bgSubtle,
          borderColor: colors.borderHairline,
          borderWidth: StyleSheet.hairlineWidth,
          borderRadius: radii.sm,
          padding: compact ? spacing.sm : spacing.md,
        }
      : {
          backgroundColor: 'transparent',
          borderTopColor: colors.borderHairline,
          borderTopWidth: StyleSheet.hairlineWidth,
          paddingVertical: compact ? spacing.xs : spacing.sm,
        };

  const waitingHeading = contactName?.trim() ? `Waiting on ${contactName.trim()}` : 'Waiting on';

  return (
    <View
      testID={testID}
      style={[
        styles.section,
        containerStyle,
        isInsetCard ? shadowTokenToStyle(shadows.shadowSheet) : undefined,
      ]}
    >
      {kind === 'contact' && waitingTasks.length > 0 ? (
        <View testID="contact-waiting-on-tasks" style={styles.group}>
          <View style={styles.groupHeader}>
            <View style={styles.groupTitleRow}>
              <Hourglass size={13} color={colors.statusWarn} strokeWidth={1.9} />
              <Text style={[typography.caption, { color: colors.textSecondary, fontWeight: '600' }]}>
                {waitingHeading}
              </Text>
              <Text style={[typography.micro, { color: colors.textMuted }]}>
                {waitingTasks.length}
              </Text>
            </View>
          </View>
          <View style={styles.list}>
            {waitingTasks.map((task) => (
              <LinkedTaskRow
                key={task.id}
                task={task}
                today={today}
                dateTimePrefs={dateTimePrefs}
                pending={pendingTaskIds.has(task.id)}
                onToggleDone={(t, nextDone) => void handleToggleDone(t, nextDone)}
                onOpen={handleOpenTask}
              />
            ))}
          </View>
        </View>
      ) : null}

      {linkedTasks.length > 0 || !hideWhenEmpty || headerAction ? (
        <View testID="linked-tasks-group" style={styles.group}>
          <View style={styles.groupHeader}>
            <View style={styles.groupTitleRow}>
              <ListTodo size={13} color={colors.textSecondary} strokeWidth={1.9} />
              <Text style={[typography.caption, { color: colors.textSecondary, fontWeight: '600' }]}>
                {heading}
              </Text>
              {linkedTasks.length > 0 ? (
                <Text style={[typography.micro, { color: colors.textMuted }]}>
                  {linkedTasks.length}
                </Text>
              ) : null}
            </View>
            {headerAction ? <View>{headerAction}</View> : null}
          </View>

          {linkedTasks.length > 0 ? (
            <View testID="linked-tasks-list" style={styles.list}>
              {linkedTasks.map((task) => (
                <LinkedTaskRow
                  key={task.id}
                  task={task}
                  today={today}
                  dateTimePrefs={dateTimePrefs}
                  pending={pendingTaskIds.has(task.id)}
                  onToggleDone={(t, nextDone) => void handleToggleDone(t, nextDone)}
                  onOpen={handleOpenTask}
                />
              ))}
            </View>
          ) : linkedQuery.isLoading ? (
            <View style={styles.loadingRow}>
              <ActivityIndicator size="small" color={colors.textMuted} />
              <Text style={[typography.caption, { color: colors.textMuted }]}>
                Loading tasks…
              </Text>
            </View>
          ) : !hideWhenEmpty ? (
            <Text style={[typography.caption, { color: colors.textMuted }]}>{emptyText}</Text>
          ) : null}
        </View>
      ) : null}

      {inlineNotice ? (
        <View
          testID="linked-tasks-inline-notice"
          style={[
            styles.noticeBanner,
            {
              backgroundColor: colors.bgSubtle,
              borderColor: colors.borderHairline,
              borderRadius: effectiveSurface === 'flat' ? radii.none : radii.sm,
            },
          ]}
        >
          <Text
            numberOfLines={1}
            style={[typography.caption, { color: colors.textPrimary, flex: 1 }]}
          >
            {inlineNotice.message}
          </Text>
          {inlineNotice.undo ? (
            <Pressable
              testID="linked-tasks-inline-notice-undo"
              onPress={() => inlineNotice.undo?.()}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel="Undo"
            >
              <Text style={[typography.caption, { color: colors.accentText, fontWeight: '600' }]}>
                Undo
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}

      {/* Fallback Task sheet modal when no external onOpenTask / overlay renderer is registered */}
      <Modal
        visible={Boolean(activeSheetTask)}
        transparent={!layout.isPhone}
        animationType="fade"
        supportedOrientations={MODAL_SUPPORTED_ORIENTATIONS}
        onRequestClose={handleCloseSheet}
      >
        {activeSheetTask ? (
          layout.isPhone ? (
            <View
              testID="linked-task-detail-modal"
              style={[
                styles.phoneModalRoot,
                {
                  backgroundColor: colors.bgCanvas,
                  paddingTop: insets.top,
                  paddingBottom: insets.bottom,
                  paddingLeft: insets.left,
                  paddingRight: insets.right,
                },
              ]}
            >
              <Suspense
                fallback={
                  <View style={styles.loadingRow}>
                    <ActivityIndicator size="small" color={colors.accent} />
                  </View>
                }
              >
                <LazyTaskDetailPane
                  task={activeSheetTask}
                  stages={effectiveStages}
                  today={today}
                  timezone={timezone}
                  dateTimePrefs={dateTimePrefs}
                  presentation="sheet"
                  apiClient={apiClient}
                  cacheStore={cacheStore}
                  queueEngine={queueEngine}
                  stagingStore={stagingStore}
                  isOffline={isOffline}
                  onRegisterFlush={(fn) => {
                    flushDetailRef.current = fn;
                  }}
                  onClose={handleCloseSheet}
                  onTaskDeleted={handleCloseSheet}
                />
              </Suspense>
            </View>
          ) : (
            <View
              testID="linked-task-detail-modal"
              style={[styles.tabletModalBackdrop, { backgroundColor: overlayScrim[colorMode] }]}
            >
              <Pressable
                onPress={handleCloseSheet}
                accessibilityRole="button"
                accessibilityLabel="Close task sheet"
                style={StyleSheet.absoluteFill}
              />
              <View
                style={[
                  styles.tabletModalSheet,
                  {
                    backgroundColor: colors.bgCanvas,
                    borderColor: colors.borderStrong,
                    borderRadius: effectiveSurface === 'flat' ? radii.none : radii.lg,
                    paddingHorizontal: metrics.contentPaddingHorizontal > 0 ? 0 : 0,
                  },
                  effectiveSurface === 'inset'
                    ? shadowTokenToStyle(shadows.shadowOverlay)
                    : undefined,
                ]}
              >
                <Suspense
                  fallback={
                    <View style={styles.loadingRow}>
                      <ActivityIndicator size="small" color={colors.accent} />
                    </View>
                  }
                >
                  <LazyTaskDetailPane
                    task={activeSheetTask}
                    stages={effectiveStages}
                    today={today}
                    timezone={timezone}
                    dateTimePrefs={dateTimePrefs}
                    presentation="overlay"
                    apiClient={apiClient}
                    cacheStore={cacheStore}
                    queueEngine={queueEngine}
                    stagingStore={stagingStore}
                    isOffline={isOffline}
                    onRegisterFlush={(fn) => {
                      flushDetailRef.current = fn;
                    }}
                    onClose={handleCloseSheet}
                    onTaskDeleted={handleCloseSheet}
                  />
                </Suspense>
              </View>
            </View>
          )
        ) : null}
      </Modal>
    </View>
  );
});

const EMPTY_TASKS: readonly TaskResource[] = [];
const EMPTY_STAGES: readonly TaskColumnResource[] = [];

const styles = StyleSheet.create({
  section: {
    gap: 10,
  },
  group: {
    gap: 6,
  },
  groupHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  groupTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  list: {
    gap: 2,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: designChromeMetrics.touchTargetMin,
    gap: 6,
    paddingVertical: 2,
    paddingHorizontal: 2,
  },
  checkboxHit: {
    minWidth: 32,
    minHeight: 32,
    alignItems: 'center',
    justifyContent: 'center',
  },
  checkboxBox: {
    width: 18,
    height: 18,
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
  },
  rowOpenButton: {
    flex: 1,
    minWidth: 0,
    minHeight: 36,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 4,
    paddingVertical: 4,
  },
  refBadge: {
    paddingHorizontal: 5,
    paddingVertical: 2,
    overflow: 'hidden',
  },
  titleCol: {
    flex: 1,
    minWidth: 0,
  },
  loadingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingVertical: 4,
  },
  noticeBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 7,
  },
  phoneModalRoot: {
    flex: 1,
  },
  tabletModalBackdrop: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    padding: 24,
  },
  tabletModalSheet: {
    width: '100%',
    maxWidth: 620,
    height: '86%',
    borderWidth: 1,
    overflow: 'hidden',
  },
});
