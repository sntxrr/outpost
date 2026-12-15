import { useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';
import type { SelectionController } from '../components/selection';
import { showToast } from '../components/ui/toast';
import type { useArchiveColumnDone } from './api/columns';
import {
  restoreTaskRequest,
  unarchiveTaskRequest,
  updateDetailTask,
  type useArchiveTask,
  type useBulkTasks,
  type useDeleteTask,
  type useEmptyTaskTrash,
  type usePermanentDeleteTask,
  type useRestoreTask,
  type useUnarchiveTask,
} from './api/mutations';
import type { Task, TaskColumn } from './api/types';
import { partitionUndoTargets, runBatchedRequests } from './archive-trash-views';

export function useTasksLifecycleMutations({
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
}: {
  userID: string;
  selection: SelectionController<Task>;
  deleteTask: ReturnType<typeof useDeleteTask>;
  archiveTask: ReturnType<typeof useArchiveTask>;
  unarchiveTask: ReturnType<typeof useUnarchiveTask>;
  restoreTask: ReturnType<typeof useRestoreTask>;
  permanentDeleteTask: ReturnType<typeof usePermanentDeleteTask>;
  emptyTaskTrash: ReturnType<typeof useEmptyTaskTrash>;
  archiveColumnDone: ReturnType<typeof useArchiveColumnDone>;
  bulkTasks: ReturnType<typeof useBulkTasks>;
}) {
  const queryClient = useQueryClient();

  const undoArchiveTargets = useCallback(
    async (targets: readonly Pick<Task, 'id' | 'parent_id'>[]) => {
      const { parents, subtasks } = partitionUndoTargets(targets);
      const total = parents.length + subtasks.length;
      if (total === 0) return;
      const parentRes = await runBatchedRequests(
        parents,
        async (taskID) => {
          const restored = await unarchiveTaskRequest(taskID, { skipIfMatch: true });
          updateDetailTask(queryClient, userID, restored);
        },
      );
      const subRes = await runBatchedRequests(
        subtasks,
        async (taskID) => {
          const restored = await unarchiveTaskRequest(taskID, { skipIfMatch: true });
          updateDetailTask(queryClient, userID, restored);
        },
      );
      void queryClient.invalidateQueries({ queryKey: ['tasks', userID] });
      const failed = parentRes.failed + subRes.failed;
      if (failed > 0) {
        const firstErr = parentRes.firstError ?? subRes.firstError;
        showToast({
          message:
            total === 1
              ? 'Could not undo archive'
              : `Could not undo archive for ${failed} of ${total} tasks`,
          detail: firstErr instanceof Error ? firstErr.message : undefined,
          tone: 'error',
        });
      }
    },
    [queryClient, userID],
  );

  const undoTrashTargets = useCallback(
    async (targets: readonly Pick<Task, 'id' | 'parent_id' | 'follow_event_deleted'>[]) => {
      const { parents, subtasks } = partitionUndoTargets(targets);
      const total = parents.length + subtasks.length;
      if (total === 0) return;
      const parentRes = await runBatchedRequests(
        parents,
        async (taskID) => {
          const restored = await restoreTaskRequest(taskID, { skipIfMatch: true });
          updateDetailTask(queryClient, userID, restored);
        },
      );
      const subRes = await runBatchedRequests(
        subtasks,
        async (taskID) => {
          const restored = await restoreTaskRequest(taskID, { skipIfMatch: true });
          updateDetailTask(queryClient, userID, restored);
        },
      );
      void queryClient.invalidateQueries({ queryKey: ['tasks', userID] });
      if (targets.some((t) => t.follow_event_deleted)) {
        void queryClient.invalidateQueries({ queryKey: ['task-event-deleted-notices', userID] });
      }
      const failed = parentRes.failed + subRes.failed;
      if (failed > 0) {
        const firstErr = parentRes.firstError ?? subRes.firstError;
        showToast({
          message:
            total === 1
              ? 'Could not restore from Trash'
              : `Could not restore ${failed} of ${total} tasks from Trash`,
          detail: firstErr instanceof Error ? firstErr.message : undefined,
          tone: 'error',
        });
      }
    },
    [queryClient, userID],
  );

  const handleArchiveTasks = useCallback(
    async (targets: readonly Task[]): Promise<boolean> => {
      const eligible = targets.filter((t) => !t.archived_at && !t.deleted_at);
      if (eligible.length === 0) return false;
      if (eligible.length > 100) {
        showToast({ message: 'Select up to 100 tasks to archive', tone: 'error' });
        return false;
      }
      if (eligible.length === 1) {
        const target = eligible[0]!;
        try {
          const archived = await archiveTask.mutateAsync({ task: target });
          selection.deselect(target.id);
          showToast({
            id: 'tasks-archive',
            message: `Archived ${target.ref}`,
            action: {
              label: 'Undo',
              run: () => {
                void undoArchiveTargets([archived]);
              },
            },
          });
          return true;
        } catch (err) {
          showToast({
            message: 'Could not archive task',
            detail: err instanceof Error ? err.message : undefined,
            tone: 'error',
          });
          return false;
        }
      }

      try {
        const result = await bulkTasks.mutateAsync({
          action: 'archive',
          task_ids: eligible.map((t) => t.id),
        });
        selection.clear();
        const count = result.updated_count;
        if (count === 0) return true;
        const archivedItems = result.tasks ?? eligible;
        showToast({
          id: 'tasks-bulk-archive',
          message: `Archived ${count} ${count === 1 ? 'task' : 'tasks'}`,
          action: {
            label: 'Undo',
            run: () => {
              void undoArchiveTargets(archivedItems);
            },
          },
        });
        return true;
      } catch (err) {
        showToast({
          message: 'Could not archive tasks',
          detail: err instanceof Error ? err.message : undefined,
          tone: 'error',
        });
        return false;
      }
    },
    [archiveTask, bulkTasks, selection, undoArchiveTargets],
  );

  const handleUnarchiveTask = useCallback(
    async (task: Task): Promise<boolean> => {
      try {
        const unarchived = await unarchiveTask.mutateAsync({
          taskID: task.id,
          etag: task.etag,
        });
        showToast({
          id: 'tasks-unarchive',
          message: `Unarchived ${task.ref}`,
          action: {
            label: 'Undo',
            run: () => {
              archiveTask.mutate(
                { task: unarchived, skipIfMatch: true },
                {
                  onError: (err) => {
                    showToast({
                      message: 'Could not undo unarchive',
                      detail: err instanceof Error ? err.message : undefined,
                      tone: 'error',
                    });
                  },
                },
              );
            },
          },
        });
        return true;
      } catch (err) {
        showToast({
          message: 'Could not unarchive task',
          detail: err instanceof Error ? err.message : undefined,
          tone: 'error',
        });
        return false;
      }
    },
    [archiveTask, unarchiveTask],
  );

  const handleDeleteTasks = useCallback(
    async (targets: readonly Task[]): Promise<boolean> => {
      const eligible = targets.filter((t) => !t.deleted_at);
      if (eligible.length === 0) return false;
      if (eligible.length > 100) {
        showToast({ message: 'Select up to 100 tasks to delete', tone: 'error' });
        return false;
      }
      if (eligible.length === 1) {
        const target = eligible[0]!;
        try {
          await deleteTask.mutateAsync({ task: target });
          selection.deselect(target.id);
          showToast({
            id: 'tasks-trash',
            message: `Moved ${target.ref} to Trash`,
            action: {
              label: 'Undo',
              run: () => {
                void undoTrashTargets([target]);
              },
            },
          });
          return true;
        } catch (err) {
          showToast({
            message: 'Could not delete task',
            detail: err instanceof Error ? err.message : undefined,
            tone: 'error',
          });
          return false;
        }
      }

      try {
        const result = await bulkTasks.mutateAsync({
          action: 'delete',
          task_ids: eligible.map((t) => t.id),
        });
        selection.clear();
        const count = result.updated_count;
        if (count === 0) return true;
        const deletedItems = result.tasks ?? eligible;
        showToast({
          id: 'tasks-bulk-trash',
          message: `Moved ${count} ${count === 1 ? 'task' : 'tasks'} to Trash`,
          action: {
            label: 'Undo',
            run: () => {
              void undoTrashTargets(deletedItems);
            },
          },
        });
        return true;
      } catch (err) {
        showToast({
          message: 'Could not delete tasks',
          detail: err instanceof Error ? err.message : undefined,
          tone: 'error',
        });
        return false;
      }
    },
    [bulkTasks, deleteTask, selection, undoTrashTargets],
  );

  const handleDeleteTask = useCallback(
    (task: Task) => {
      void handleDeleteTasks([task]);
    },
    [handleDeleteTasks],
  );

  const handleRestoreTask = useCallback(
    (task: Task) => {
      restoreTask.mutate(
        { taskID: task.id, etag: task.etag },
        {
          onSuccess: (restored) => {
            const promoted = Boolean(task.parent_id && !restored.parent_id);
            showToast({
              id: 'tasks-restore',
              message: promoted ? `Restored ${task.ref} to Inbox` : `Restored ${task.ref}`,
              action: {
                label: 'Undo',
                run: () => {
                  deleteTask.mutate(
                    { task: restored, skipIfMatch: true },
                    {
                      onError: (err) => {
                        showToast({
                          message: 'Could not undo restore',
                          detail: err instanceof Error ? err.message : undefined,
                          tone: 'error',
                        });
                      },
                    },
                  );
                },
              },
            });
          },
          onError: (err) => {
            showToast({
              message: 'Could not restore task',
              detail: err instanceof Error ? err.message : undefined,
              tone: 'error',
            });
          },
        },
      );
    },
    [deleteTask, restoreTask],
  );

  const handlePermanentDeleteTask = useCallback(
    async (task: Task) => {
      await permanentDeleteTask.mutateAsync({ task });
      showToast({ message: `Deleted ${task.ref} forever` });
    },
    [permanentDeleteTask],
  );

  const handleEmptyTrash = useCallback(async () => {
    const result = await emptyTaskTrash.mutateAsync();
    const count = result.deleted_count;
    showToast({
      message:
        count > 0
          ? `Emptied Trash (${count} ${count === 1 ? 'task' : 'tasks'} deleted)`
          : 'Trash emptied',
    });
  }, [emptyTaskTrash]);

  const handleArchiveAllDone = useCallback(
    (column: TaskColumn) => {
      archiveColumnDone.mutate(column.id, {
        onSuccess: (result) => {
          const ids = result.archived_task_ids ?? [];
          const count = result.archived_count;
          if (count === 0 || ids.length === 0) {
            showToast({ message: 'No finished tasks to archive' });
            return;
          }
          if (ids.some((id) => selection.isSelected(id))) {
            selection.clear();
          }
          showToast({
            id: 'tasks-archive-done',
            message: `Archived ${count} ${count === 1 ? 'task' : 'tasks'}`,
            action: {
              label: 'Undo',
              run: () => {
                void undoArchiveTargets(ids.map((id) => ({ id })));
              },
            },
          });
        },
        onError: (err) => {
          showToast({
            message: 'Could not archive finished tasks',
            detail: err instanceof Error ? err.message : undefined,
            tone: 'error',
          });
        },
      });
    },
    [archiveColumnDone, selection, undoArchiveTargets],
  );

  return {
    handleArchiveTasks,
    handleUnarchiveTask,
    handleDeleteTasks,
    handleDeleteTask,
    handleRestoreTask,
    handlePermanentDeleteTask,
    handleEmptyTrash,
    handleArchiveAllDone,
  };
}
