import { CheckSquare, Columns3, List, Undo2, X } from 'lucide-react-native';
import React, { useCallback, useMemo, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { usePullToRefresh } from '@/core';
import { useResponsiveLayout } from '@/layout';
import {
  AppDrawer,
  AppDrawerTitleTrigger,
  resolveAppDrawerMode,
  useIsShellRouteActive,
  useShellHeaderSlot,
  useShellRouteReselect,
  type ShellHeaderSlotConfig,
} from '@/navigation';
import { SurfaceSection, TwoPaneLayout } from '@/surfaces';
import {
  syntheticTaskColumns,
  syntheticTaskLists,
  syntheticTasks,
  type SyntheticTask,
  type SyntheticTaskColumnId,
} from '@/synthetic';
import { useTheme } from '@/theme';

import { TaskDetailPane } from './TaskDetailPane';
import { TaskListRow } from './TaskListRow';
import { TasksBoardView } from './TasksBoardView';
import { TasksDrawerContent, type TasksTagCount } from './TasksDrawerContent';
import { TasksToolbar } from './TasksToolbar';
import {
  filterTasks,
  getTaskListCounts,
  type TasksStatusFilter,
  type TasksViewMode,
} from './types';

export interface TasksScreenProps {
  readonly initialTasks?: readonly SyntheticTask[];
}

/**
 * Outpost Mobile Wave 0 Tasks prototype screen:
 * - List view on every size (phone upright, phone sideways, and tablet) with interactive completion,
 *   list/status filters, subtask progress, and 2-pane inspector on wide tablets (>= 800pt)
 * - Segmented `List | Board` switch strictly on tablets >= 768pt (`layout.canShowTasksBoard`),
 *   falling back cleanly to List if the window narrows below 768pt
 */
interface CompletedUndoState {
  readonly taskId: string;
  readonly title: string;
  readonly previousColumn: SyntheticTaskColumnId;
}

export function TasksScreen({ initialTasks = syntheticTasks }: TasksScreenProps) {
  const layout = useResponsiveLayout();
  const { theme, effectiveSurface } = useTheme();
  const { colors, radii, spacing, typography } = theme;
  const drawerMode = resolveAppDrawerMode(layout.windowWidth, layout.isPhone);

  const [tasks, setTasks] = useState<readonly SyntheticTask[]>(initialTasks);
  const [previousColumnById, setPreviousColumnById] = useState<
    Readonly<Record<string, SyntheticTaskColumnId>>
  >({});
  const [listFilter, setListFilter] = useState<string>('all');
  const [statusFilter, setStatusFilter] = useState<TasksStatusFilter>('all');
  const [activeTags, setActiveTags] = useState<readonly string[]>([]);
  const [drawerOpen, setDrawerOpen] = useState<boolean>(
    () => drawerMode === 'persistent',
  );
  const [requestedViewMode, setRequestedViewMode] = useState<TasksViewMode>('list');
  const [selectedTaskId, setSelectedTaskId] = useState<string>(initialTasks[0]?.id ?? '');
  const [detailOpen, setDetailOpen] = useState(false);
  const [undoBanner, setUndoBanner] = useState<CompletedUndoState | null>(null);

  const isRouteActive = useIsShellRouteActive('tasks');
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
  useShellRouteReselect('tasks', handleReselect);

  // Enforce ADR-0035: Board is strictly a tablet >= 768pt view.
  const activeViewMode: TasksViewMode = layout.canShowTasksBoard
    ? requestedViewMode
    : 'list';

  const listCounts = useMemo(
    () => getTaskListCounts(tasks, syntheticTaskLists),
    [tasks],
  );

  const visibleTasks = useMemo(() => {
    const base = filterTasks(tasks, listFilter, statusFilter);
    if (activeTags.length === 0) {
      return base;
    }
    return base.filter((task) =>
      activeTags.every((tag) => task.tags.includes(tag)),
    );
  }, [tasks, listFilter, statusFilter, activeTags]);

  const tagCounts = useMemo<readonly TasksTagCount[]>(() => {
    const map = new Map<string, number>();
    for (const task of tasks) {
      for (const tag of task.tags) {
        map.set(tag, (map.get(tag) ?? 0) + 1);
      }
    }
    return [...map.entries()]
      .map(([tag, count]) => ({ tag, count }))
      .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
  }, [tasks]);

  const selectedTask = useMemo(() => {
    const exact = visibleTasks.find((t) => t.id === selectedTaskId);
    if (exact) {
      return exact;
    }
    return visibleTasks[0] ?? null;
  }, [visibleTasks, selectedTaskId]);

  const handleToggleComplete = useCallback(
    (taskId: string) => {
      const target = tasks.find((t) => t.id === taskId);
      if (!target) {
        return;
      }

      if (target.column_id === 'done') {
        const restoreCol = previousColumnById[taskId] ?? 'todo';
        setTasks((prev) =>
          prev.map((task) =>
            task.id === taskId
              ? { ...task, column_id: restoreCol, completed_at: null }
              : task,
          ),
        );
        if (undoBanner?.taskId === taskId) {
          setUndoBanner(null);
        }
      } else {
        setPreviousColumnById((prev) => ({ ...prev, [taskId]: target.column_id }));
        setTasks((prev) =>
          prev.map((task) =>
            task.id === taskId
              ? {
                  ...task,
                  column_id: 'done',
                  completed_at: '2026-12-18T18:00:00Z',
                }
              : task,
          ),
        );
        setUndoBanner({
          taskId: target.id,
          title: target.title,
          previousColumn: target.column_id,
        });
      }
    },
    [previousColumnById, tasks, undoBanner],
  );

  const handleUndoComplete = useCallback(() => {
    if (!undoBanner) {
      return;
    }
    const { taskId, previousColumn } = undoBanner;
    setTasks((prev) =>
      prev.map((task) =>
        task.id === taskId
          ? { ...task, column_id: previousColumn, completed_at: null }
          : task,
      ),
    );
    setUndoBanner(null);
  }, [undoBanner]);

  const handleMoveToColumn = useCallback(
    (taskId: string, nextColumnId: SyntheticTaskColumnId) => {
      const target = tasks.find((t) => t.id === taskId);
      if (!target) {
        return;
      }
      if (target.column_id !== 'done' && nextColumnId === 'done') {
        setPreviousColumnById((map) => ({ ...map, [taskId]: target.column_id }));
        setUndoBanner({
          taskId: target.id,
          title: target.title,
          previousColumn: target.column_id,
        });
      } else if (undoBanner?.taskId === taskId && nextColumnId !== 'done') {
        setUndoBanner(null);
      }
      setTasks((prev) =>
        prev.map((task) =>
          task.id === taskId
            ? {
                ...task,
                column_id: nextColumnId,
                completed_at: nextColumnId === 'done' ? '2026-12-18T18:00:00Z' : null,
              }
            : task,
        ),
      );
    },
    [tasks, undoBanner],
  );

  const handleToggleSubtask = useCallback((taskId: string, subtaskId: string) => {
    setTasks((prev) =>
      prev.map((task) =>
        task.id === taskId
          ? {
              ...task,
              subtasks: task.subtasks.map((sub) =>
                sub.id === subtaskId ? { ...sub, completed: !sub.completed } : sub,
              ),
            }
          : task,
      ),
    );
  }, []);

  const activeCount = useMemo(
    () => tasks.filter((task) => task.column_id !== 'done').length,
    [tasks],
  );
  const highCount = useMemo(
    () =>
      tasks.filter((task) => task.priority === 'high' && task.column_id !== 'done')
        .length,
    [tasks],
  );
  const doneCount = useMemo(
    () => tasks.filter((task) => task.column_id === 'done').length,
    [tasks],
  );

  const selectedViewOptionId = useMemo(() => {
    if (listFilter !== 'all') {
      return `list:${listFilter}`;
    }
    return `view:${statusFilter}`;
  }, [listFilter, statusFilter]);

  const activeScopeTitle = useMemo(() => {
    if (listFilter !== 'all') {
      return syntheticTaskLists.find((l) => l.id === listFilter)?.name ?? 'Tasks';
    }
    switch (statusFilter) {
      case 'active':
        return 'Active';
      case 'high':
        return 'High Priority';
      case 'done':
        return 'Completed';
      default:
        return 'All Tasks';
    }
  }, [listFilter, statusFilter]);

  const handleSelectHeaderOption = useCallback(
    (optionId: string) => {
      if (optionId.startsWith('view:')) {
        const nextStatus = optionId.slice('view:'.length) as TasksStatusFilter;
        setListFilter('all');
        setStatusFilter(nextStatus);
      } else if (optionId.startsWith('list:')) {
        const nextListId = optionId.slice('list:'.length);
        setListFilter(nextListId);
        setStatusFilter('all');
      }
      setDetailOpen(false);
      if (drawerMode === 'overlay') {
        setDrawerOpen(false);
      }
    },
    [drawerMode],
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

  const headerSlot = useMemo<ShellHeaderSlotConfig>(
    () => ({
      title: (
        <AppDrawerTitleTrigger
          testID="tasks-list-picker"
          title={activeScopeTitle}
          open={drawerOpen}
          onPress={handleToggleDrawer}
          accessibilityLabel={`Tasks: ${activeScopeTitle}`}
        />
      ),
      rightActions: layout.canShowTasksBoard ? (
        <View
          testID="tasks-view-switcher"
          style={[
            styles.headerViewSwitch,
            {
              borderRadius: radii.xs,
              borderColor: colors.borderHairline,
              backgroundColor: colors.bgHover,
            },
          ]}
        >
          <Pressable
            testID="tasks-switch-list"
            onPress={() => setRequestedViewMode('list')}
            hitSlop={{ top: 8, bottom: 8, left: 4, right: 4 }}
            accessibilityRole="button"
            accessibilityLabel="List view"
            accessibilityState={{ selected: activeViewMode === 'list' }}
            style={[
              styles.headerViewSwitchBtn,
              {
                borderRadius: radii.xs,
                backgroundColor:
                  activeViewMode === 'list' ? colors.bgElevated : 'transparent',
              },
            ]}
          >
            <List
              size={14}
              color={
                activeViewMode === 'list' ? colors.accentText : colors.textSecondary
              }
              strokeWidth={2}
            />
            <Text
              style={[
                typography.caption,
                {
                  color:
                    activeViewMode === 'list' ? colors.accentText : colors.textSecondary,
                },
              ]}
            >
              List
            </Text>
          </Pressable>
          <Pressable
            testID="tasks-switch-board"
            onPress={() => setRequestedViewMode('board')}
            hitSlop={{ top: 8, bottom: 8, left: 4, right: 4 }}
            accessibilityRole="button"
            accessibilityLabel="Board view"
            accessibilityState={{ selected: activeViewMode === 'board' }}
            style={[
              styles.headerViewSwitchBtn,
              {
                borderRadius: radii.xs,
                backgroundColor:
                  activeViewMode === 'board' ? colors.bgElevated : 'transparent',
              },
            ]}
          >
            <Columns3
              size={14}
              color={
                activeViewMode === 'board' ? colors.accentText : colors.textSecondary
              }
              strokeWidth={2}
            />
            <Text
              style={[
                typography.caption,
                {
                  color:
                    activeViewMode === 'board' ? colors.accentText : colors.textSecondary,
                },
              ]}
            >
              Board
            </Text>
          </Pressable>
        </View>
      ) : undefined,
      hasAttachedStrip: false,
    }),
    [
      activeScopeTitle,
      activeViewMode,
      colors.accentText,
      colors.bgElevated,
      colors.bgHover,
      colors.borderHairline,
      colors.textSecondary,
      drawerOpen,
      handleToggleDrawer,
      layout.canShowTasksBoard,
      radii.xs,
      typography.caption,
    ],
  );

  const inShellHeader = useShellHeaderSlot('tasks', headerSlot);

  const handleSelectTask = useCallback((taskId: string) => {
    setSelectedTaskId(taskId);
    setDetailOpen(true);
  }, []);

  const { refreshControl, refreshing, onRefresh } = usePullToRefresh({
    testID: 'tasks-refresh-control',
  });

  const listPane =
    visibleTasks.length === 0 ? (
      <ScrollView
        testID="tasks-empty-state"
        alwaysBounceVertical
        refreshControl={refreshControl}
        contentContainerStyle={[styles.emptyState, { padding: spacing.xxl }]}
        showsVerticalScrollIndicator={false}
      >
        <CheckSquare size={26} color={colors.textMuted} strokeWidth={1.6} />
        <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
          No matching tasks
        </Text>
        <Text style={[typography.secondary, styles.emptyCopy, { color: colors.textSecondary }]}>
          Try clearing the list or status filter.
        </Text>
        <Pressable
          testID="tasks-empty-reset-button"
          onPress={() => {
            setListFilter('all');
            setStatusFilter('all');
          }}
          accessibilityRole="button"
          accessibilityLabel="Reset task filters"
          style={({ pressed }) => [
            styles.resetButton,
            {
              borderRadius: effectiveSurface === 'flat' ? radii.xs : radii.md,
              borderColor: colors.borderHairline,
              backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
            },
          ]}
        >
          <Text style={[typography.caption, { color: colors.accentText }]}>
            Show all tasks
          </Text>
        </Pressable>
      </ScrollView>
    ) : (
      <ScrollView
        testID="tasks-list-view"
        alwaysBounceVertical
        refreshControl={refreshControl}
        contentContainerStyle={{ paddingBottom: spacing.xxl }}
        showsVerticalScrollIndicator={false}
      >
        {syntheticTaskColumns.map((column) => {
          const items = visibleTasks.filter((t) => t.column_id === column.id);
          if (items.length === 0) {
            return null;
          }
          return (
            <SurfaceSection
              key={column.id}
              testID={`tasks-list-section-${column.id}`}
              title={`${column.title} (${items.length})`}
            >
              {items.map((task, idx) => (
                <TaskListRow
                  key={task.id}
                  task={task}
                  selected={selectedTask?.id === task.id}
                  isLast={idx === items.length - 1}
                  onSelect={handleSelectTask}
                  onToggleComplete={handleToggleComplete}
                />
              ))}
            </SurfaceSection>
          );
        })}
      </ScrollView>
    );

  const emptyDetail = (
    <View testID="tasks-empty-detail" style={[styles.emptyState, { padding: spacing.xxl }]}>
      <CheckSquare size={26} color={colors.textMuted} strokeWidth={1.6} />
      <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
        Select a task
      </Text>
      <Text style={[typography.secondary, styles.emptyCopy, { color: colors.textSecondary }]}>
        Choose a task from the list to view notes, status, and subtasks.
      </Text>
    </View>
  );

  const detailPane = selectedTask ? (
    <TaskDetailPane
      task={selectedTask}
      columns={syntheticTaskColumns}
      onToggleComplete={handleToggleComplete}
      onMoveToColumn={handleMoveToColumn}
      onToggleSubtask={handleToggleSubtask}
    />
  ) : (
    emptyDetail
  );

  const drawerContent = useMemo(
    () => (
      <TasksDrawerContent
        selectedScopeId={selectedViewOptionId}
        totalCount={listCounts.all ?? 0}
        activeCount={activeCount}
        highCount={highCount}
        doneCount={doneCount}
        lists={syntheticTaskLists}
        listCounts={listCounts}
        tags={tagCounts}
        activeTags={activeTags}
        onSelectScope={handleSelectHeaderOption}
        onToggleTag={handleToggleTag}
        onClearTags={handleClearTags}
      />
    ),
    [
      activeCount,
      activeTags,
      doneCount,
      handleClearTags,
      handleSelectHeaderOption,
      handleToggleTag,
      highCount,
      listCounts,
      selectedViewOptionId,
      tagCounts,
    ],
  );

  return (
    <View
      testID="tasks-screen"
      style={[styles.root, { backgroundColor: colors.bgChrome }]}
    >
      {!inShellHeader ? (
        <TasksToolbar
          lists={syntheticTaskLists}
          listFilter={listFilter}
          listCounts={listCounts}
          statusFilter={statusFilter}
          viewMode={activeViewMode}
          canShowBoard={layout.canShowTasksBoard}
          onSelectListFilter={(nextListId) => {
            setListFilter(nextListId);
            setDetailOpen(false);
          }}
          onSelectStatusFilter={setStatusFilter}
          onSelectViewMode={setRequestedViewMode}
        />
      ) : null}

      <AppDrawer
        testID="tasks-app-drawer"
        title="Tasks"
        open={drawerOpen}
        onOpenChange={setDrawerOpen}
        drawerContent={drawerContent}
      >
        <View style={styles.body}>
          {activeViewMode === 'board' ? (
            <TasksBoardView
              columns={syntheticTaskColumns}
              tasks={visibleTasks}
              onToggleComplete={handleToggleComplete}
              onMoveToColumn={handleMoveToColumn}
              onToggleSubtask={handleToggleSubtask}
              refreshing={refreshing}
              onRefresh={onRefresh}
            />
          ) : (
            <TwoPaneLayout
              testID="tasks-list-layout"
              listPane={listPane}
              detailPane={detailPane}
              emptyDetail={emptyDetail}
              hasSelection={Boolean(selectedTask)}
              isDetailOpen={detailOpen}
              onBack={() => setDetailOpen(false)}
              backLabel="Back to tasks"
            />
          )}

          {undoBanner ? (
            <View
              testID="tasks-undo-banner"
              accessibilityRole="alert"
              style={[
                styles.undoBanner,
                {
                  backgroundColor: colors.bgElevated,
                  borderColor: colors.borderStrong,
                  borderRadius: effectiveSurface === 'flat' ? radii.xs : radii.md,
                  margin: spacing.md,
                },
              ]}
            >
              <Text
                numberOfLines={1}
                style={[typography.secondary, styles.undoLabel, { color: colors.textPrimary }]}
              >
                {`Completed · ${undoBanner.title}`}
              </Text>
              <Pressable
                testID="tasks-undo-button"
                onPress={handleUndoComplete}
                accessibilityRole="button"
                accessibilityLabel="Undo complete task"
                style={({ pressed }) => [
                  styles.undoAction,
                  {
                    borderRadius: radii.xs,
                    backgroundColor: pressed ? colors.bgHover : colors.selectionBg,
                  },
                ]}
              >
                <Undo2 size={13} color={colors.accentText} strokeWidth={2} />
                <Text style={[typography.caption, { color: colors.accentText }]}>Undo</Text>
              </Pressable>
              <Pressable
                testID="tasks-undo-dismiss"
                onPress={() => setUndoBanner(null)}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel="Dismiss notice"
              >
                <X size={15} color={colors.textMuted} strokeWidth={1.8} />
              </Pressable>
            </View>
          ) : null}
        </View>
      </AppDrawer>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    minHeight: 0,
    minWidth: 0,
  },
  headerViewSwitch: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: 1,
    padding: 2,
    gap: 2,
  },
  headerViewSwitchBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    minHeight: 28,
  },
  body: {
    flex: 1,
    minHeight: 0,
    minWidth: 0,
    position: 'relative',
  },
  undoBanner: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderWidth: 1,
    zIndex: 15,
  },
  undoLabel: {
    flex: 1,
    minWidth: 0,
  },
  undoAction: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 9,
    paddingVertical: 5,
  },
  emptyState: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  emptyCopy: {
    textAlign: 'center',
  },
  resetButton: {
    marginTop: 6,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderWidth: 1,
  },
});
