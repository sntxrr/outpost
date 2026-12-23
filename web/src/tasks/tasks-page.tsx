import { Outlet, useParams } from '@tanstack/react-router';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { MenuItem, MenuSeparator } from '../components/ui/menu';
import { SidebarSettingsLink } from '../components/ui/sidebar-settings-link';
import { useOverlayHistory } from '../lib/overlay-history';
import { useIsPhone } from '../lib/phone';
import { pillars } from '../shell/pillars';
import { PillarLayout } from '../shell/pillar-frame';
import { useTaskColumns } from './api/columns';
import { useTaskCounts } from './api/counts';
import {
  useLocalToday,
  usePagedTasksList,
  useTasksCalendarPrefs,
  useTasksList,
  useTaskTags,
} from './api/queries';
import type {
  Task,
  TaskActionExtensions,
  TaskCardSlots,
  TaskColumn,
  TaskDialogSectionSlot,
  TaskDialogSlots,
  TaskMenuItemSlot,
} from './api/types';
import { groupArchivedTasksByMonth } from './archive-trash-views';
import { TasksBulkBar } from './bulk-bar';
import {
  captureQuickAddReturnTarget,
  resolveQuickAddReturnTarget,
  type QuickAddReturnTarget,
} from './keys';
import { validateTasksSearch, type TasksSearch, type TasksView } from './search-params';
import { TaskSnoozeSubmenu } from './snooze-menu';
import { TaskDialogHost } from './task-dialog';
import { TasksPageDialogs } from './tasks-dialogs';
import { TasksSidebar } from './tasks-sidebar';
import { TasksSurface, TasksToolbar } from './tasks-surface';
import { useTasksMutations } from './use-tasks-mutations';
import { useTasksSelection } from './use-tasks-selection';
import { useTasksShortcuts } from './use-tasks-shortcuts';
import './tasks.css';

export { validateTasksSearch, type TasksSearch };

export interface TasksPageExtensionSlots {
  cardSlots?: TaskCardSlots;
  toolbarSlot?: ReactNode;
  sidebarTagsSlot?: ReactNode;
  columnMenuExtra?: (column: TaskColumn) => ReactNode;
  dialogSlots?: TaskDialogSlots;
  dialogSections?: readonly TaskDialogSectionSlot[];
  menuItems?: readonly TaskMenuItemSlot[];
  actionExtensions?: TaskActionExtensions;
}

const tasksPillar = () => pillars.find((p) => p.path === '/tasks')!;

export function TasksPage({
  userID,
  search,
  extensions,
}: {
  userID: string;
  search: TasksSearch;
  extensions?: TasksPageExtensionSlots;
}) {
  const { taskRef: routeTaskRef } = useParams({ strict: false });
  const isPhone = useIsPhone();
  const [phoneNavOpen, setPhoneNavOpen] = useState(false);
  const phoneScrollYRef = useRef<number | null>(null);
  const view: TasksView = search.view ?? 'board';
  const effectiveView: TasksView = isPhone && view === 'board' ? 'list' : view;
  const { timezone, weekStart, timeFormat } = useTasksCalendarPrefs(userID);
  const today = useLocalToday(userID, timezone);

  useEffect(() => {
    if (!isPhone) {
      phoneScrollYRef.current = null;
      setPhoneNavOpen(false);
    }
  }, [isPhone]);

  useLayoutEffect(() => {
    if (!isPhone) return;
    if (phoneNavOpen) {
      window.scrollTo({ top: 0, behavior: 'instant' });
      return;
    }
    if (phoneScrollYRef.current !== null) {
      const targetY = phoneScrollYRef.current;
      phoneScrollYRef.current = null;
      window.scrollTo({ top: targetY, behavior: 'instant' });
    }
  }, [isPhone, phoneNavOpen]);

  const handleOpenPhoneNav = useCallback(() => {
    phoneScrollYRef.current = window.scrollY;
    setPhoneNavOpen(true);
  }, []);

  useOverlayHistory({
    open: isPhone && phoneNavOpen,
    onClose: () => setPhoneNavOpen(false),
    phoneOnly: true,
  });

  const isArchiveOrTrash = effectiveView === 'archive' || effectiveView === 'trash';
  const activeTags = useMemo(
    () => (effectiveView === 'board' || effectiveView === 'list' ? (search.tags ?? []) : []),
    [effectiveView, search.tags],
  );

  const { data: columns = [], isLoading: columnsLoading } = useTaskColumns(userID);
  const taskTagsQuery = useTaskTags(userID);
  const { data: tasks = [], isLoading: tasksLoading } = useTasksList(userID, effectiveView, {
    enabled: !isArchiveOrTrash,
    tags: activeTags,
  });
  const archiveQuery = usePagedTasksList(userID, 'archive', {
    enabled: effectiveView === 'archive',
  });
  const trashQuery = usePagedTasksList(userID, 'trash', {
    enabled: effectiveView === 'trash',
  });
  const archivePageCount = archiveQuery.data?.pages.length ?? 0;
  const archiveTasks = useMemo(
    () => archiveQuery.data?.pages.flatMap((page) => page.items ?? []) ?? [],
    [archiveQuery.data],
  );
  const orderedArchiveTasks = useMemo(
    () => groupArchivedTasksByMonth(archiveTasks, timezone).flatMap((g) => g.tasks),
    [archiveTasks, timezone],
  );
  const trashPageCount = trashQuery.data?.pages.length ?? 0;
  const trashTasks = useMemo(
    () => trashQuery.data?.pages.flatMap((page) => page.items ?? []) ?? [],
    [trashQuery.data],
  );
  const trashRetentionDays = useMemo(() => {
    const apiDays = trashQuery.data?.pages.find(
      (page) => typeof page.retention_days === 'number' && page.retention_days > 0,
    )?.retention_days;
    return apiDays ?? 30;
  }, [trashQuery.data]);
  const { data: counts } = useTaskCounts(userID);

  const [addingColumnID, setAddingColumnID] = useState<string | null>(null);
  const [quickAddSeed, setQuickAddSeed] = useState('');
  const [deletingColumn, setDeletingColumn] = useState<{ column: TaskColumn; cardCount: number } | null>(null);
  const [snoozeDialog, setSnoozeDialog] = useState<{ task: Task; mode: 'presets' | 'custom' } | null>(null);
  const [tagDialog, setTagDialog] = useState<{ targets: readonly Task[] } | null>(null);
  const [nestDialogTask, setNestDialogTask] = useState<Task | null>(null);
  const [waitingDialogTask, setWaitingDialogTask] = useState<Task | null>(null);
  const [draftColumnID, setDraftColumnID] = useState<string | null>(null);
  const [contextMenuOpen, setContextMenuOpen] = useState(false);
  const quickAddInputRef = useRef<HTMLInputElement>(null);
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const addingColumnIDRef = useRef<string | null>(null);
  addingColumnIDRef.current = addingColumnID;
  const quickAddReturnFocusRef = useRef<QuickAddReturnTarget | null>(null);
  const pendingQuickAddFocusReturnRef = useRef<QuickAddReturnTarget | null>(null);

  const dialogOpen = Boolean(routeTaskRef) || Boolean(draftColumnID);

  const clearDraftColumn = useCallback(() => setDraftColumnID(null), []);
  const handleColumnDeleted = useCallback((columnID: string) => {
    setDeletingColumn(null);
    if (addingColumnIDRef.current === columnID) {
      quickAddReturnFocusRef.current = null;
      pendingQuickAddFocusReturnRef.current = null;
    }
    setAddingColumnID((cur) => (cur === columnID ? null : cur));
  }, []);

  const openQuickAdd = useCallback(
    (columnID: string, options?: { seed?: string; trigger?: HTMLElement | null }) => {
      pendingQuickAddFocusReturnRef.current = null;
      if (addingColumnIDRef.current !== columnID || !quickAddReturnFocusRef.current) {
        const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        const captured = captureQuickAddReturnTarget(active, options?.trigger ?? null);
        quickAddReturnFocusRef.current = { element: captured, columnID };
      }
      if (options?.seed !== undefined) {
        setQuickAddSeed(options.seed);
      }
      setAddingColumnID(columnID);
    },
    [],
  );

  const toggleQuickAdd = useCallback(
    (columnID: string, trigger?: HTMLElement | null) => {
      setQuickAddSeed('');
      if (addingColumnIDRef.current === columnID) {
        quickAddReturnFocusRef.current = null;
        pendingQuickAddFocusReturnRef.current = null;
        setAddingColumnID(null);
        return;
      }
      openQuickAdd(columnID, { trigger });
    },
    [openQuickAdd],
  );

  const closeQuickAdd = useCallback(() => {
    const saved = quickAddReturnFocusRef.current;
    quickAddReturnFocusRef.current = null;
    const columnID = saved?.columnID ?? addingColumnIDRef.current;
    if (columnID) {
      pendingQuickAddFocusReturnRef.current = {
        element: saved?.element ?? null,
        columnID,
      };
    }
    setQuickAddSeed('');
    setAddingColumnID(null);
  }, []);

  const {
    listDoneOpen,
    setListDoneOpen,
    listPrefs,
    handleChangeListPrefs,
    inboxColumn,
    listGroups,
    keyGroups,
    go,
    handleToggleSidebarTag,
    handleRemoveTagFilter,
    openTask,
    selection,
    activeID,
    activeTask,
    closeDialog,
  } = useTasksSelection({
    userID,
    search,
    view,
    effectiveView,
    isPhone,
    isArchiveOrTrash,
    routeTaskRef,
    today,
    columns,
    tasks,
    onClearDraftColumn: clearDraftColumn,
  });

  const mutations = useTasksMutations({
    userID,
    timezone,
    today,
    timeFormat,
    columns,
    tasks,
    selection,
    onColumnDeleted: handleColumnDeleted,
  });

  const actionExtensions = useMemo<TaskActionExtensions>(
    () => ({
      onWaitingOn: (task) => setWaitingDialogTask(task),
      renderSnoozeSubmenu: ({ task, portalContainer }) => (
        <TaskSnoozeSubmenu
          task={task}
          today={today}
          timezone={timezone}
          timeFormat={timeFormat}
          portalContainer={portalContainer}
          onSnooze={(dueDate, dueTime) => mutations.handleSnoozeTask(task, dueDate, dueTime)}
          onPickDate={() => setSnoozeDialog({ task, mode: 'custom' })}
        />
      ),
      onSnooze: (task) => setSnoozeDialog({ task, mode: 'presets' }),
      onAddTag: (targets) => setTagDialog({ targets }),
      onMakeSubtaskOf: (task) => setNestDialogTask(task),
      onArchive: mutations.handleArchiveTasks,
      onUnarchive: mutations.handleUnarchiveTask,
      onDelete: mutations.handleDeleteTasks,
      ...extensions?.actionExtensions,
    }),
    [
      extensions?.actionExtensions,
      mutations.handleArchiveTasks,
      mutations.handleDeleteTasks,
      mutations.handleSnoozeTask,
      mutations.handleUnarchiveTask,
      timeFormat,
      timezone,
      today,
    ],
  );

  const overlayPaused =
    dialogOpen ||
    phoneNavOpen ||
    Boolean(deletingColumn) ||
    Boolean(snoozeDialog) ||
    Boolean(tagDialog) ||
    Boolean(nestDialogTask) ||
    Boolean(waitingDialogTask) ||
    contextMenuOpen;

  useTasksShortcuts({
    isPhone,
    view,
    effectiveView,
    isArchiveOrTrash,
    listPrefs,
    columns,
    tasks,
    inboxColumn,
    keyGroups,
    selection,
    activeID,
    activeTask,
    overlayPaused,
    moveInFlightRef: mutations.moveInFlightRef,
    movePending: mutations.pending.moveTask,
    surfaceRef,
    quickAddInputRef,
    actionExtensions,
    onSetDraftColumnID: setDraftColumnID,
    onOpenQuickAdd: openQuickAdd,
    onOpenTask: openTask,
    onDropMoveTask: mutations.handleDropMoveTask,
    onMoveTasks: mutations.handleMoveTasks,
    onToggleDone: mutations.handleToggleDone,
  });

  const mergedDialogSlots = useMemo<TaskDialogSlots | undefined>(() => {
    const base = extensions?.dialogSlots;
    const sections = extensions?.dialogSections ?? base?.sections;
    const menuItems = extensions?.menuItems ?? base?.menuItems;
    if (!base && !sections && !menuItems) return undefined;
    return {
      ...base,
      sections,
      menuItems,
    };
  }, [extensions?.dialogSections, extensions?.dialogSlots, extensions?.menuItems]);

  const mergedColumnMenuExtra = useCallback(
    (column: TaskColumn) => {
      const extra = extensions?.columnMenuExtra?.(column);
      if (column.role !== 'done') return extra;
      const archivableCount = tasks.filter(
        (t) =>
          !t.parent_id &&
          !t.deleted_at &&
          !t.archived_at &&
          t.column_id === column.id &&
          Boolean(t.completed_at) &&
          !t.has_recurrence &&
          !t.return_date,
      ).length;
      return (
        <>
          <MenuSeparator className="menu-separator" />
          <MenuItem
            className="menu-item"
            data-testid="tasks-column-archive-done"
            disabled={mutations.pending.archiveColumnDone || archivableCount === 0}
            onClick={() => mutations.handleArchiveAllDone(column)}
          >
            Archive all done
          </MenuItem>
          {extra}
        </>
      );
    },
    [extensions, mutations.handleArchiveAllDone, mutations.pending.archiveColumnDone, tasks],
  );

  const handleNavigateView = useCallback(
    (patch: TasksSearch) => {
      go(patch);
      if (isPhone) {
        phoneScrollYRef.current = 0;
        setPhoneNavOpen(false);
      }
    },
    [go, isPhone],
  );

  const handleSidebarToggleTag = useCallback(
    (tagPath: string) => {
      handleToggleSidebarTag(tagPath);
      if (isPhone) {
        phoneScrollYRef.current = 0;
        setPhoneNavOpen(false);
      }
    },
    [handleToggleSidebarTag, isPhone],
  );

  const sidebar = (
    <TasksSidebar
      view={view}
      counts={counts}
      taskTags={taskTagsQuery.data}
      taskTagsLoading={taskTagsQuery.isPending}
      taskTagsError={taskTagsQuery.isError}
      onRetryTaskTags={() => void taskTagsQuery.refetch()}
      activeTags={activeTags}
      defaultTagsOpen={isPhone}
      sidebarTagsSlot={extensions?.sidebarTagsSlot}
      onNavigateView={handleNavigateView}
      onToggleTag={handleSidebarToggleTag}
    />
  );

  const settingsFooter = (
    <SidebarSettingsLink to="/settings/tasks" label="Tasks settings" testID="tasks-settings-link" />
  );

  const bar = (
    <TasksToolbar
      view={view}
      isPhone={isPhone}
      activeTags={activeTags}
      toolbarSlot={extensions?.toolbarSlot}
      onRemoveTagFilter={handleRemoveTagFilter}
      onNavigateView={go}
    />
  );

  const selectionBar = !isPhone && selection.bulkActive ? (
    <TasksBulkBar
      columns={columns}
      today={today}
      selectedTasks={selection.selectedItems}
      busy={mutations.pending.bulkTasks}
      onMove={(col) => mutations.handleMoveTasks(selection.selectedItems, col)}
      onSetPriority={(priority) => mutations.handleSetPriority(selection.selectedItems, priority)}
      onSetDueDate={(dueDate) => mutations.handleSetDueDate(selection.selectedItems, dueDate)}
      onClear={selection.clear}
      actionExtensions={actionExtensions}
    />
  ) : null;

  const effectiveAddingColumnID =
    addingColumnID === 'inbox' ? (inboxColumn?.id ?? null) : addingColumnID;
  const effectiveDraftColumnID =
    draftColumnID === 'inbox' ? (inboxColumn?.id ?? null) : draftColumnID;

  useLayoutEffect(() => {
    if (effectiveAddingColumnID !== null) return;
    const pending = pendingQuickAddFocusReturnRef.current;
    if (!pending) return;
    pendingQuickAddFocusReturnRef.current = null;
    const resolvedColumnID = pending.columnID === 'inbox' ? (inboxColumn?.id ?? 'inbox') : pending.columnID;
    const target = resolveQuickAddReturnTarget(
      { element: pending.element, columnID: resolvedColumnID },
      surfaceRef.current,
    );
    target?.focus({ preventScroll: true });
  }, [effectiveAddingColumnID, inboxColumn?.id]);
  const pendingToggle =
    mutations.pending.toggleDone ||
    mutations.pending.dismissDeletedBlocker ||
    mutations.pending.keepAfterEventDeleted;

  return (
    <PillarLayout
      pillar={tasksPillar()}
      sidebar={isPhone ? undefined : sidebar}
      sidebarFooter={isPhone ? undefined : settingsFooter}
      bar={bar}
      selectionBar={selectionBar}
      hideTopBar={isPhone}
    >
      <TasksSurface
        userID={userID}
        surfaceRef={surfaceRef}
        view={view}
        effectiveView={effectiveView}
        isPhone={isPhone}
        phoneNavOpen={isPhone && phoneNavOpen}
        phoneNavContent={isPhone ? sidebar : undefined}
        phoneNavFooter={isPhone ? settingsFooter : undefined}
        activeTags={activeTags}
        toolbarSlot={extensions?.toolbarSlot}
        onOpenPhoneNav={handleOpenPhoneNav}
        onClosePhoneNav={() => setPhoneNavOpen(false)}
        onRemoveTagFilter={handleRemoveTagFilter}
        dialogOpen={dialogOpen}
        columns={columns}
        columnsLoading={columnsLoading}
        tasks={tasks}
        tasksLoading={tasksLoading}
        archiveTasks={archiveTasks}
        archivePageCount={archivePageCount}
        archiveLoading={archiveQuery.isLoading}
        archiveError={archiveQuery.error}
        archivePagination={archiveQuery}
        trashTasks={trashTasks}
        trashPageCount={trashPageCount}
        trashRetentionDays={trashRetentionDays}
        trashLoading={trashQuery.isLoading}
        trashError={trashQuery.error}
        trashPagination={trashQuery}
        today={today}
        timezone={timezone}
        timeFormat={timeFormat}
        activeID={activeID}
        selection={selection}
        listGroups={listGroups}
        listPrefs={listPrefs}
        listDoneOpen={listDoneOpen}
        addingColumnID={effectiveAddingColumnID}
        quickAddSeed={quickAddSeed}
        quickAddInputRef={quickAddInputRef}
        pendingToggle={pendingToggle}
        pendingShowNow={mutations.pending.showTaskNow}
        pendingUnarchive={mutations.pending.unarchiveTask}
        pendingRestore={mutations.pending.restoreTask}
        pendingPermanentDelete={mutations.pending.permanentDeleteTask}
        pendingEmptyTrash={mutations.pending.emptyTaskTrash}
        cardSlots={extensions?.cardSlots}
        columnMenuExtra={mergedColumnMenuExtra}
        menuItems={mergedDialogSlots?.menuItems}
        actionExtensions={actionExtensions}
        onContextMenuOpenChange={setContextMenuOpen}
        onChangeListPrefs={handleChangeListPrefs}
        onToggleListDoneOpen={() => setListDoneOpen((open) => !open)}
        onOpenTask={openTask}
        onToggleAdd={toggleQuickAdd}
        onCloseAdd={closeQuickAdd}
        onSubmitAdd={mutations.handleQuickAdd}
        onToggleDone={(task, nextDone) => mutations.handleToggleDone(task, nextDone)}
        onMoveTasks={mutations.handleMoveTasks}
        onSetPriority={mutations.handleSetPriority}
        onSetDueDate={mutations.handleSetDueDate}
        onMakeTask={mutations.handleMakeTask}
        onDropMoveTask={mutations.handleDropMoveTask}
        onMakeSubtask={mutations.handleMakeSubtask}
        onPromoteSubtask={mutations.handlePromoteSubtask}
        onCreateColumn={mutations.handleCreateColumn}
        onRenameColumn={mutations.handleRenameColumn}
        onReorderColumn={mutations.handleReorderColumn}
        onDragReorderColumn={mutations.handleDragReorderColumn}
        onRequestDeleteColumn={(column, cardCount) => setDeletingColumn({ column, cardCount })}
        onDismissDeletedBlocker={mutations.handleDismissDeletedBlocker}
        onKeepAfterEventDeleted={mutations.handleKeepAfterEventDeleted}
        onDeleteTask={mutations.handleDeleteTask}
        onShowTaskNow={mutations.handleShowTaskNow}
        onRetryArchive={() => void archiveQuery.refetch()}
        onUnarchiveTask={(task) => void mutations.handleUnarchiveTask(task)}
        onRetryTrash={() => void trashQuery.refetch()}
        onRestoreTask={mutations.handleRestoreTask}
        onPermanentDeleteTask={mutations.handlePermanentDeleteTask}
        onEmptyTrash={mutations.handleEmptyTrash}
      />
      <TaskDialogHost
        userID={userID}
        taskRef={routeTaskRef ?? null}
        draftColumnID={effectiveDraftColumnID}
        routeBacked={Boolean(routeTaskRef)}
        view={effectiveView}
        listDoneOpen={listDoneOpen}
        today={today}
        columns={columns}
        contextTasks={
          effectiveView === 'archive'
            ? orderedArchiveTasks
            : effectiveView === 'trash'
              ? trashTasks
              : tasks
        }
        pendingToggle={mutations.pending.toggleDone}
        paused={Boolean(snoozeDialog) || Boolean(tagDialog) || Boolean(nestDialogTask) || Boolean(waitingDialogTask)}
        onNavigateTask={openTask}
        onClose={closeDialog}
        onToggleDone={(task, nextDone) => mutations.handleToggleDone(task, nextDone)}
        slots={mergedDialogSlots}
        actionExtensions={actionExtensions}
      />
      <Outlet />
      <TasksPageDialogs
        userID={userID}
        today={today}
        timezone={timezone}
        weekStart={weekStart}
        timeFormat={timeFormat}
        tasks={tasks}
        columns={columns}
        defaultDeleteTargetID={inboxColumn?.id ?? ''}
        waitingDialogTask={waitingDialogTask}
        nestDialogTask={nestDialogTask}
        tagDialog={tagDialog}
        snoozeDialog={snoozeDialog}
        deletingColumn={deletingColumn}
        movePending={mutations.pending.moveTask}
        bulkPending={mutations.pending.bulkTasks}
        snoozePending={mutations.pending.snoozeTask}
        deleteColumnPending={mutations.pending.deleteColumn}
        onCloseWaiting={() => setWaitingDialogTask(null)}
        onCloseNest={() => setNestDialogTask(null)}
        onMakeSubtask={mutations.handleMakeSubtask}
        onCloseTag={() => setTagDialog(null)}
        onApplyTags={mutations.handleApplyTags}
        onCloseSnooze={() => setSnoozeDialog(null)}
        onSnoozeTask={mutations.handleSnoozeTask}
        onCloseDeleteColumn={() => setDeletingColumn(null)}
        onConfirmDeleteColumn={mutations.handleDeleteColumn}
      />
    </PillarLayout>
  );
}
