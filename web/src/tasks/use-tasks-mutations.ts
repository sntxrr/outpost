import { useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';
import { APIError } from '../api/result';
import type { TimeFormat } from '../calendar/dates';
import type { SelectionController } from '../components/selection';
import { showToast } from '../components/ui/toast';
import {
  useArchiveColumnDone,
  useCreateTaskColumn,
  useDeleteTaskColumn,
  useUpdateTaskColumn,
} from './api/columns';
import { formatDueDate, formatTaskTime } from './api/format';
import { useDismissDeletedBlocker } from './api/links';
import {
  patchTaskRequest,
  useArchiveTask,
  useBulkTasks,
  useCreateTask,
  useDeleteTask,
  useEmptyTaskTrash,
  useKeepTaskAfterEventDeleted,
  useMoveTask,
  usePermanentDeleteTask,
  useRestoreTask,
  useShowTaskNow,
  useSnoozeTask,
  useToggleTaskDone,
  useUnarchiveTask,
} from './api/mutations';
import type { Task, TaskColumn, TaskWaitingOn } from './api/types';
import { announceTaskAction } from './drag';
import type { QuickAddSubmitPayload } from './quick-add';
import { useTasksFieldMutations } from './use-tasks-field-mutations';
import { useTasksLifecycleMutations } from './use-tasks-lifecycle-mutations';
import { useTasksMoveMutations } from './use-tasks-move-mutations';

export function useTasksMutations({
  userID,
  timezone,
  today,
  timeFormat,
  columns,
  tasks,
  selection,
  onColumnDeleted,
}: {
  userID: string;
  timezone: string;
  today: string;
  timeFormat: TimeFormat;
  columns: readonly TaskColumn[];
  tasks: readonly Task[];
  selection: SelectionController<Task>;
  onColumnDeleted: (columnID: string) => void;
}) {
  const queryClient = useQueryClient();
  const createTask = useCreateTask(userID);
  const toggleDone = useToggleTaskDone(userID);
  const moveTask = useMoveTask(userID);
  const deleteTask = useDeleteTask(userID);
  const archiveTask = useArchiveTask(userID);
  const unarchiveTask = useUnarchiveTask(userID);
  const restoreTask = useRestoreTask(userID);
  const permanentDeleteTask = usePermanentDeleteTask(userID);
  const emptyTaskTrash = useEmptyTaskTrash(userID);
  const archiveColumnDone = useArchiveColumnDone(userID);
  const bulkTasks = useBulkTasks(userID);
  const snoozeTask = useSnoozeTask(userID);
  const showTaskNow = useShowTaskNow(userID);
  const createColumn = useCreateTaskColumn(userID);
  const updateColumn = useUpdateTaskColumn(userID);
  const deleteColumn = useDeleteTaskColumn(userID);
  const dismissDeletedBlocker = useDismissDeletedBlocker(userID);
  const keepAfterEventDeleted = useKeepTaskAfterEventDeleted(userID);

  const fieldMutations = useTasksFieldMutations({
    today,
    selection,
    toggleDone,
    moveTask,
    bulkTasks,
  });

  const moveMutations = useTasksMoveMutations({
    userID,
    timezone,
    today,
    tasks,
    selection,
    moveTask,
    toggleDone,
  });

  const lifecycleMutations = useTasksLifecycleMutations({
    userID,
    selection,
    deleteTask,
    archiveTask,
    unarchiveTask,
    restoreTask,
    permanentDeleteTask,
    emptyTaskTrash,
    archiveColumnDone,
    bulkTasks,
  });

  const handleSnoozeTask = useCallback(
    (task: Task, dueDate: string, dueTime?: string) => {
      const prevDueDate = task.due_date ?? '';
      const prevDueTime = task.due_time ?? '';
      snoozeTask.mutate(
        { task, due_date: dueDate, due_time: dueTime },
        {
          onSuccess: (updated) => {
            const labelTime = updated.due_time ? ` ${formatTaskTime(updated.due_time, timeFormat)}` : '';
            showToast({
              id: 'tasks-snooze',
              message: `Snoozed ${task.ref} to ${formatDueDate(dueDate, today)}${labelTime}`,
              action: {
                label: 'Undo',
                run: () => {
                  if (prevDueDate) {
                    snoozeTask.mutate(
                      {
                        task: updated,
                        due_date: prevDueDate,
                        due_time: prevDueTime,
                        skipIfMatch: true,
                      },
                      {
                        onError: (err) => {
                          showToast({
                            message: 'Could not undo snooze',
                            detail: err instanceof Error ? err.message : undefined,
                            tone: 'error',
                          });
                        },
                      },
                    );
                  } else {
                    void patchTaskRequest(updated.id, updated.etag, { due_date: '', due_time: '' })
                      .then(() => queryClient.invalidateQueries({ queryKey: ['tasks', userID] }))
                      .catch((err) => {
                        showToast({
                          message: 'Could not undo snooze',
                          detail: err instanceof Error ? err.message : undefined,
                          tone: 'error',
                        });
                      });
                  }
                },
              },
            });
          },
          onError: (err) => {
            showToast({
              message: 'Could not snooze task',
              detail: err instanceof Error ? err.message : undefined,
              tone: 'error',
            });
          },
        },
      );
    },
    [queryClient, snoozeTask, timeFormat, today, userID],
  );

  const handleShowTaskNow = useCallback(
    (task: Task) => {
      const prevStartDate = task.start_date ?? '';
      const wasCompleted = Boolean(task.completed_at);
      showTaskNow.mutate(
        { task },
        {
          onSuccess: (updated) => {
            showToast({
              id: 'tasks-show-now',
              message: `Moved ${task.ref} to Board`,
              action:
                !wasCompleted && prevStartDate
                  ? {
                      label: 'Undo',
                      run: () => {
                        void patchTaskRequest(updated.id, updated.etag, { start_date: prevStartDate })
                          .then(() => queryClient.invalidateQueries({ queryKey: ['tasks', userID] }))
                          .catch((err) => {
                            showToast({
                              message: 'Could not undo Show now',
                              detail: err instanceof Error ? err.message : undefined,
                              tone: 'error',
                            });
                          });
                      },
                    }
                  : undefined,
            });
          },
          onError: (err) => {
            showToast({
              message: 'Could not show task on Board',
              detail: err instanceof Error ? err.message : undefined,
              tone: 'error',
            });
          },
        },
      );
    },
    [queryClient, showTaskNow, userID],
  );

  const handleDismissDeletedBlocker = useCallback(
    (task: Task, blocker: TaskWaitingOn) => {
      void dismissDeletedBlocker
        .mutateAsync({ task, targetID: blocker.target_id })
        .then(() => {
          showToast({ message: `Dismissed deleted blocker on ${task.ref}` });
        })
        .catch((err) => {
          showToast({
            message: 'Could not dismiss deleted blocker',
            detail: err instanceof Error ? err.message : undefined,
            tone: 'error',
          });
        });
    },
    [dismissDeletedBlocker],
  );

  const handleKeepAfterEventDeleted = useCallback(
    (task: Task) => {
      void keepAfterEventDeleted
        .mutateAsync({ task })
        .then(() => {
          showToast({ message: `Kept ${task.ref}` });
        })
        .catch((err) => {
          if (err instanceof APIError && err.status === 412) {
            void queryClient.invalidateQueries({ queryKey: ['tasks', userID] });
            void queryClient.invalidateQueries({ queryKey: ['task-event-deleted-notices', userID] });
            showToast({
              message: `${task.ref} changed elsewhere`,
              detail: 'Refreshed the latest task state.',
              tone: 'error',
            });
            return;
          }
          showToast({
            message: 'Could not keep task',
            detail: err instanceof Error ? err.message : undefined,
            tone: 'error',
          });
        });
    },
    [keepAfterEventDeleted, queryClient, userID],
  );

  const handleCreateColumn = useCallback(
    async (name: string) => {
      const trimmed = name.trim();
      if (!trimmed) return false;
      try {
        await createColumn.mutateAsync({ name: trimmed });
        return true;
      } catch (err) {
        showToast({
          message: 'Could not add stage',
          detail: err instanceof Error ? err.message : undefined,
          tone: 'error',
        });
        return false;
      }
    },
    [createColumn],
  );

  const handleRenameColumn = useCallback(
    async (column: TaskColumn, nextName: string) => {
      const trimmed = nextName.trim();
      if (!trimmed || trimmed === column.name) return true;
      try {
        await updateColumn.mutateAsync({ column, name: trimmed });
        return true;
      } catch (err) {
        showToast({
          message: 'Could not rename stage',
          detail: err instanceof Error ? err.message : undefined,
          tone: 'error',
        });
        return false;
      }
    },
    [updateColumn],
  );

  const handleReorderColumn = useCallback(
    (column: TaskColumn, direction: 'left' | 'right') => {
      const idx = columns.findIndex((c) => c.id === column.id);
      if (idx < 0) return;
      const target = direction === 'left' ? columns[idx - 1] : columns[idx + 1];
      if (!target) return;
      updateColumn.mutate(
        direction === 'left'
          ? { column, before_id: target.id }
          : { column, after_id: target.id },
        {
          onSuccess: () => {
            announceTaskAction(`Moved stage ${column.name} ${direction}`);
          },
          onError: (err) => {
            showToast({
              message: 'Could not reorder stage',
              detail: err instanceof Error ? err.message : undefined,
              tone: 'error',
            });
          },
        },
      );
    },
    [columns, updateColumn],
  );

  const handleDragReorderColumn = useCallback(
    (column: TaskColumn, neighbor: { before_id?: string; after_id?: string }) => {
      updateColumn.mutate(
        {
          column,
          ...(neighbor.before_id ? { before_id: neighbor.before_id } : {}),
          ...(neighbor.after_id ? { after_id: neighbor.after_id } : {}),
        },
        {
          onSuccess: () => {
            announceTaskAction(`Moved stage ${column.name}`);
          },
          onError: (err) => {
            showToast({
              message: 'Could not reorder stage',
              detail: err instanceof Error ? err.message : undefined,
              tone: 'error',
            });
          },
        },
      );
    },
    [updateColumn],
  );

  const handleDeleteColumn = useCallback(
    async (column: TaskColumn, transferToColumnID: string) => {
      await deleteColumn.mutateAsync({ column, transferToColumnID });
      onColumnDeleted(column.id);
    },
    [deleteColumn, onColumnDeleted],
  );

  const handleQuickAdd = useCallback(
    async (columnID: string, payload: QuickAddSubmitPayload) => {
      const trimmed = payload.title.trim();
      if (!trimmed) return false;
      try {
        const created = await createTask.mutateAsync({
          title: trimmed,
          column_id: columnID,
          ...(payload.tags.length > 0 ? { tags: payload.tags } : {}),
          ...(payload.resolvedLinks.length > 0 ? { links: payload.resolvedLinks } : {}),
          ...(payload.dueDate ? { due_date: payload.dueDate } : {}),
          ...(payload.dueTime ? { due_time: payload.dueTime } : {}),
        });
        selection.setSingle(created.id);
        return true;
      } catch (err) {
        showToast({
          message: 'Could not add task',
          detail: err instanceof Error ? err.message : undefined,
          tone: 'error',
        });
        return false;
      }
    },
    [createTask, selection],
  );

  return {
    ...fieldMutations,
    ...moveMutations,
    ...lifecycleMutations,
    handleSnoozeTask,
    handleShowTaskNow,
    handleDismissDeletedBlocker,
    handleKeepAfterEventDeleted,
    handleCreateColumn,
    handleRenameColumn,
    handleReorderColumn,
    handleDragReorderColumn,
    handleDeleteColumn,
    handleQuickAdd,
    pending: {
      toggleDone: toggleDone.isPending,
      moveTask: moveTask.isPending,
      bulkTasks: bulkTasks.isPending,
      snoozeTask: snoozeTask.isPending,
      showTaskNow: showTaskNow.isPending,
      unarchiveTask: unarchiveTask.isPending,
      restoreTask: restoreTask.isPending,
      permanentDeleteTask: permanentDeleteTask.isPending,
      emptyTaskTrash: emptyTaskTrash.isPending,
      archiveColumnDone: archiveColumnDone.isPending,
      deleteColumn: deleteColumn.isPending,
      dismissDeletedBlocker: dismissDeletedBlocker.isPending,
      keepAfterEventDeleted: keepAfterEventDeleted.isPending,
    },
  };
}
