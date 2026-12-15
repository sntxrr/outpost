import { autoScrollForElements } from '@atlaskit/pragmatic-drag-and-drop-auto-scroll/element';
import { useNavigate } from '@tanstack/react-router';
import { useCallback, useContext, useEffect, useMemo } from 'react';
import type { SelectionController } from '../components/selection';
import { registerCreateHandlers, useCreateRegistry, type CreateActionSeed } from '../shell/create-actions';
import { ShellShortcuts } from '../shell/shortcut-actions';
import { useShortcuts } from '../shortcuts/use-shortcuts';
import type { Task, TaskActionExtensions, TaskColumn } from './api/types';
import {
  cleanupTaskLiveRegion,
  computeHorizontalColumnMove,
  computeVerticalReorder,
  isTaskColumnDrag,
  isTaskItemDrag,
} from './drag';
import { focusTaskElement, isTaskKeyBlockedTarget, isTaskKeyOverlayOpen, stepVertical, useTaskKeys } from './keys';
import type { ListPrefs } from './list-view';
import type { TasksView } from './search-params';

export function useTasksShortcuts({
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
  moveInFlightRef,
  movePending,
  surfaceRef,
  quickAddInputRef,
  actionExtensions,
  onSetDraftColumnID,
  onOpenQuickAdd,
  onOpenTask,
  onDropMoveTask,
  onMoveTasks,
  onToggleDone,
}: {
  isPhone: boolean;
  view: TasksView;
  effectiveView: TasksView;
  isArchiveOrTrash: boolean;
  listPrefs: ListPrefs;
  columns: readonly TaskColumn[];
  tasks: readonly Task[];
  inboxColumn: TaskColumn | undefined;
  keyGroups: readonly (readonly Task[])[];
  selection: SelectionController<Task>;
  activeID: string | null;
  activeTask: Task | undefined;
  overlayPaused: boolean;
  moveInFlightRef: React.RefObject<boolean>;
  movePending: boolean;
  surfaceRef: React.RefObject<HTMLDivElement | null>;
  quickAddInputRef: React.RefObject<HTMLInputElement | null>;
  actionExtensions: TaskActionExtensions;
  onSetDraftColumnID: (columnID: string | null) => void;
  onOpenQuickAdd: (columnID: string, options?: { seed?: string }) => void;
  onOpenTask: (task: Task) => void;
  onDropMoveTask: (
    task: Task,
    destColumn: TaskColumn,
    neighbor: { before_id?: string; after_id?: string },
    options?: { keepFocus?: boolean; announcement?: string },
  ) => void;
  onMoveTasks: (targets: readonly Task[], column: TaskColumn) => void;
  onToggleDone: (task: Task, nextDone: boolean, options?: { keepFocus?: boolean }) => void;
}) {
  const navigate = useNavigate();

  useEffect(() => () => cleanupTaskLiveRegion(), []);

  useEffect(() => {
    const el = surfaceRef.current;
    if (!el || isPhone) return;
    return autoScrollForElements({
      element: el,
      canScroll: ({ source }) => isTaskItemDrag(source.data) || isTaskColumnDrag(source.data),
    });
  }, [isPhone, surfaceRef]);

  const clearPendingCreate = useCreateRegistry((s) => s.clearPendingCreate);

  const focusInboxQuickAdd = useCallback(
    (seed?: CreateActionSeed) => {
      const pending = useCreateRegistry.getState().pendingRequest;
      if (pending?.action === 'tasks.newTask') {
        clearPendingCreate(pending.id);
      }
      if (isPhone) {
        onSetDraftColumnID(inboxColumn?.id ?? 'inbox');
        return;
      }
      if (view !== 'board') {
        void navigate({ to: '/tasks', search: { view: 'board' }, replace: true });
      }
      const targetID = inboxColumn?.id ?? 'inbox';
      onOpenQuickAdd(targetID, seed?.title ? { seed: seed.title } : undefined);
      requestAnimationFrame(() => {
        quickAddInputRef.current?.focus();
      });
    },
    [clearPendingCreate, inboxColumn?.id, isPhone, navigate, onOpenQuickAdd, onSetDraftColumnID, quickAddInputRef, view],
  );

  // Story 7: `+ New` and global `c` inside Tasks focus quick-add at the top of Inbox.
  useEffect(() => registerCreateHandlers({ 'tasks.newTask': focusInboxQuickAdd }), [focusInboxQuickAdd]);

  // Consume queued create requests triggered before LazyTasksPage mounted
  // (e.g. clicking `+ New task` on `/tasks` while the lazy chunk is still loading).
  const pendingCreate = useCreateRegistry((s) => s.pendingRequest);
  useEffect(() => {
    if (pendingCreate?.action !== 'tasks.newTask') return;
    if (!inboxColumn) return;
    const req = pendingCreate;
    clearPendingCreate(req.id);
    focusInboxQuickAdd(req.seed);
  }, [clearPendingCreate, focusInboxQuickAdd, inboxColumn, pendingCreate]);

  const canKeyboardReorderVertical =
    !isPhone &&
    selection.count <= 1 &&
    (effectiveView === 'board' ||
      (effectiveView === 'list' && listPrefs.groupBy === 'column' && listPrefs.sortBy === 'manual'));

  const canKeyboardMoveColumn =
    !isPhone &&
    selection.count <= 1 &&
    (effectiveView === 'board' || (effectiveView === 'list' && listPrefs.groupBy === 'column'));

  const handleKeyboardReorderVertical = useCallback(
    (direction: 'up' | 'down') => {
      if (moveInFlightRef.current || movePending || !activeTask || activeTask.parent_id) return;
      const col = columns.find((c) => c.id === activeTask.column_id);
      if (!col) return;
      const colCards = tasks.filter(
        (t) => !t.parent_id && !t.deleted_at && !t.archived_at && t.column_id === col.id,
      );
      const next = computeVerticalReorder(colCards, activeTask.id, direction);
      if (!next) return;
      onDropMoveTask(
        activeTask,
        col,
        {
          ...(next.before_id ? { before_id: next.before_id } : {}),
          ...(next.after_id ? { after_id: next.after_id } : {}),
        },
        {
          keepFocus: true,
          announcement: `Moved ${activeTask.ref} ${direction} to position ${next.newIndex + 1} of ${next.total} in ${col.name}`,
        },
      );
    },
    [activeTask, columns, moveInFlightRef, movePending, onDropMoveTask, tasks],
  );

  const handleKeyboardMoveColumn = useCallback(
    (direction: 'left' | 'right') => {
      if (moveInFlightRef.current || movePending || !activeTask || activeTask.parent_id) return;
      const destCol = computeHorizontalColumnMove(columns, activeTask.column_id, direction);
      if (!destCol) return;
      onDropMoveTask(activeTask, destCol, {}, { keepFocus: true });
    },
    [activeTask, columns, moveInFlightRef, movePending, onDropMoveTask],
  );

  // Page-load arrow navigation, Enter to open, Escape to clear multi-selection,
  // and Shift+Arrow keyboard reordering/moving (Stories 27, 42).
  useTaskKeys({
    groups: keyGroups,
    activeID,
    activeTask,
    enableHorizontal: effectiveView === 'board',
    canClearSelection: selection.bulkActive,
    canReorderVertical: canKeyboardReorderVertical,
    canMoveColumn: canKeyboardMoveColumn,
    paused: overlayPaused || isArchiveOrTrash,
    onSelect: selection.setSingle,
    onOpen: onOpenTask,
    onClearSelection: selection.clear,
    onReorderVertical: handleKeyboardReorderVertical,
    onMoveColumn: handleKeyboardMoveColumn,
  });

  // Customizable Tasks shortcuts from User Settings (Stories 4, 7, 42, 44).
  const allShortcuts = useContext(ShellShortcuts);
  const taskShortcuts = useMemo(
    () => allShortcuts.filter((s) => s.scope === 'Tasks'),
    [allShortcuts],
  );

  useShortcuts(
    useCallback(
      (action) => {
        if (isTaskKeyOverlayOpen() || isTaskKeyBlockedTarget(document.activeElement)) return;
        switch (action) {
          case 'tasks.new':
            focusInboxQuickAdd();
            return;
          case 'tasks.next': {
            if (isArchiveOrTrash) return;
            const next = stepVertical(keyGroups, activeID, 'next');
            if (next) {
              selection.setSingle(next.id);
              focusTaskElement(next.id);
            }
            return;
          }
          case 'tasks.previous': {
            if (isArchiveOrTrash) return;
            const prev = stepVertical(keyGroups, activeID, 'previous');
            if (prev) {
              selection.setSingle(prev.id);
              focusTaskElement(prev.id);
            }
            return;
          }
          case 'tasks.complete': {
            if (isArchiveOrTrash) return;
            if (selection.count > 1) {
              const doneCol = columns.find((c) => c.role === 'done');
              const openSelected = selection.selectedItems.filter((t) => !t.parent_id && !t.completed_at);
              if (doneCol && openSelected.length > 0) {
                onMoveTasks(openSelected, doneCol);
              }
              return;
            }
            if (!activeTask) return;
            onToggleDone(activeTask, !Boolean(activeTask.completed_at), { keepFocus: true });
            return;
          }
          case 'tasks.trash': {
            if (isArchiveOrTrash) return;
            if (actionExtensions?.onDelete && selection.selectedItems.length > 0) {
              void actionExtensions.onDelete(selection.selectedItems);
            }
            return;
          }
          case 'tasks.archive': {
            if (isArchiveOrTrash) return;
            if (actionExtensions?.onArchive && selection.selectedItems.length > 0) {
              void actionExtensions.onArchive(selection.selectedItems);
            }
            return;
          }
          case 'tasks.snooze': {
            if (isArchiveOrTrash) return;
            if (actionExtensions?.onSnooze && activeTask) {
              actionExtensions.onSnooze(activeTask);
            }
            return;
          }
          case 'tasks.waitingOn': {
            if (isArchiveOrTrash) return;
            if (actionExtensions?.onWaitingOn && activeTask) {
              actionExtensions.onWaitingOn(activeTask);
            }
            return;
          }
        }
      },
      [
        actionExtensions,
        activeID,
        activeTask,
        columns,
        focusInboxQuickAdd,
        isArchiveOrTrash,
        keyGroups,
        onMoveTasks,
        onToggleDone,
        selection,
      ],
    ),
    overlayPaused,
    taskShortcuts,
    'Tasks',
  );
}
