import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useMemo } from 'react';
import { APIError } from '../../api/result';
import { showToast } from '../../components/ui/toast';
import { formatSingleTrashToast } from '../../components/ui/trash-toast';
import {
  undoRestoreTask,
  useDeleteTask,
  useKeepTaskAfterEventDeleted,
  useMoveTask,
  useShowTaskNow,
  useStopTaskRepeating,
} from '../api/mutations';
import type { Task, TaskActionExtensions } from '../api/types';
import type { TaskDialogAutosave } from './use-task-dialog-autosave';

export function useTaskDialogActions({
  userID,
  task,
  autosave,
  onClose,
  onToggleDone,
  actionExtensions,
  focusWaitingInput,
}: {
  userID: string;
  task: Task;
  autosave: TaskDialogAutosave;
  onClose: (overrideTask?: Task | null) => void;
  onToggleDone: (task: Task, nextDone: boolean) => void;
  actionExtensions?: TaskActionExtensions;
  focusWaitingInput: () => void;
}) {
  const queryClient = useQueryClient();
  const moveTask = useMoveTask(userID);
  const deleteTask = useDeleteTask(userID);
  const keepAfterEventDeleted = useKeepTaskAfterEventDeleted(userID);
  const showTaskNow = useShowTaskNow(userID);
  const stopRepeating = useStopTaskRepeating(userID);

  const {
    latestTaskRef,
    latestEtagRef,
    deletedRef,
    markConflict,
    updateCaches,
    queueSerializedAction,
  } = autosave;

  const handleStopRepeating = useCallback(() => {
    if (!latestTaskRef.current.has_recurrence) return;
    queueSerializedAction(async () => {
      try {
        const updated = await stopRepeating.mutateAsync({
          task: latestTaskRef.current,
          etag: latestEtagRef.current,
        });
        latestEtagRef.current = updated.etag;
        updateCaches(updated);
        showToast({ message: `Stopped repeating ${updated.ref}` });
      } catch (err) {
        if (err instanceof APIError && err.status === 412) {
          markConflict();
          return;
        }
        showToast({
          message: 'Could not stop repeating',
          detail: err instanceof Error ? err.message : undefined,
          tone: 'error',
        });
      }
    });
  }, [latestEtagRef, latestTaskRef, markConflict, queueSerializedAction, stopRepeating, updateCaches]);

  const handleToggleCurrentDone = useCallback(
    (target: Task, nextDone: boolean) => {
      if (target.id !== latestTaskRef.current.id) {
        onToggleDone(target, nextDone);
        return;
      }
      queueSerializedAction(() => {
        onToggleDone({ ...latestTaskRef.current, etag: latestEtagRef.current }, nextDone);
      });
    },
    [latestEtagRef, latestTaskRef, onToggleDone, queueSerializedAction],
  );

  const handleArchiveFromDialog = useCallback(() => {
    if (latestTaskRef.current.archived_at || latestTaskRef.current.deleted_at) return;
    if (!actionExtensions?.onArchive) return;
    queueSerializedAction(async () => {
      if (latestTaskRef.current.archived_at || latestTaskRef.current.deleted_at) return;
      const snapshot = { ...latestTaskRef.current, etag: latestEtagRef.current };
      const ok = await actionExtensions.onArchive?.([snapshot]);
      if (ok !== false) {
        deletedRef.current = true;
        onClose(snapshot.parent_id ? snapshot : null);
      }
    });
  }, [actionExtensions, deletedRef, latestEtagRef, latestTaskRef, onClose, queueSerializedAction]);

  const handleUnarchiveFromDialog = useCallback(() => {
    if (!latestTaskRef.current.archived_at || latestTaskRef.current.deleted_at) return;
    if (!actionExtensions?.onUnarchive) return;
    queueSerializedAction(async () => {
      if (!latestTaskRef.current.archived_at || latestTaskRef.current.deleted_at) return;
      const snapshot = { ...latestTaskRef.current, etag: latestEtagRef.current };
      await actionExtensions.onUnarchive?.(snapshot);
    });
  }, [actionExtensions, latestEtagRef, latestTaskRef, queueSerializedAction]);

  const handleDelete = useCallback(() => {
    if (latestTaskRef.current.deleted_at) return;
    queueSerializedAction(async () => {
      if (latestTaskRef.current.deleted_at) return;
      const snapshot = { ...latestTaskRef.current, etag: latestEtagRef.current };
      deletedRef.current = true;
      if (actionExtensions?.onDelete) {
        const ok = await actionExtensions.onDelete([snapshot]);
        if (ok !== false) {
          onClose(snapshot.parent_id ? snapshot : null);
        } else {
          deletedRef.current = false;
        }
        return;
      }
      try {
        await deleteTask.mutateAsync({ task: snapshot, etag: snapshot.etag });
        showToast({
          id: 'tasks-trash',
          ...formatSingleTrashToast(snapshot.title || snapshot.ref, 'task'),
          action: {
            label: 'Undo',
            run: () => {
              void undoRestoreTask(queryClient, userID, snapshot.id, { skipIfMatch: true })
                .then(() => {
                  void queryClient.invalidateQueries({ queryKey: ['tasks', userID] });
                  void queryClient.invalidateQueries({ queryKey: ['tags', userID] });
                  if (snapshot.follow_event_deleted) {
                    void queryClient.invalidateQueries({ queryKey: ['task-event-deleted-notices', userID] });
                  }
                })
                .catch((undoErr) => {
                  showToast({
                    message: 'Could not restore task',
                    detail: undoErr instanceof Error ? undoErr.message : undefined,
                    tone: 'error',
                  });
                });
            },
          },
        });
        onClose(snapshot.parent_id ? snapshot : null);
      } catch (err) {
        deletedRef.current = false;
        showToast({
          message: 'Could not delete task',
          detail: err instanceof Error ? err.message : undefined,
          tone: 'error',
        });
      }
    });
  }, [actionExtensions, deleteTask, deletedRef, latestEtagRef, latestTaskRef, onClose, queryClient, queueSerializedAction, userID]);

  const handleKeepAfterEventDeleted = useCallback(() => {
    if (!latestTaskRef.current.follow_event_deleted || latestTaskRef.current.deleted_at) return;
    queueSerializedAction(async () => {
      if (!latestTaskRef.current.follow_event_deleted || latestTaskRef.current.deleted_at) return;
      try {
        const updated = await keepAfterEventDeleted.mutateAsync({
          task: latestTaskRef.current,
          etag: latestEtagRef.current,
        });
        latestEtagRef.current = updated.etag;
        updateCaches(updated);
        showToast({ message: `Kept ${updated.ref}` });
      } catch (err) {
        if (err instanceof APIError && err.status === 412) {
          markConflict();
          return;
        }
        showToast({
          message: 'Could not keep task',
          detail: err instanceof Error ? err.message : undefined,
          tone: 'error',
        });
      }
    });
  }, [keepAfterEventDeleted, latestEtagRef, latestTaskRef, markConflict, queueSerializedAction, updateCaches]);

  const handleColumnChange = useCallback(
    (nextColumnID: string) => {
      if (!nextColumnID || nextColumnID === task.column_id || task.parent_id) return;
      queueSerializedAction(async () => {
        try {
          const updated = await moveTask.mutateAsync({
            task: latestTaskRef.current,
            column_id: nextColumnID,
            etag: latestEtagRef.current,
          });
          latestEtagRef.current = updated.etag;
        } catch (err) {
          if (err instanceof APIError && err.status === 412) {
            markConflict();
            return;
          }
          showToast({
            message: 'Could not move task',
            detail: err instanceof Error ? err.message : undefined,
            tone: 'error',
          });
        }
      });
    },
    [latestEtagRef, latestTaskRef, markConflict, moveTask, queueSerializedAction, task.column_id, task.parent_id],
  );

  const handleMakeTask = useCallback(() => {
    if (!task.parent_id) return;
    queueSerializedAction(async () => {
      try {
        const updated = await moveTask.mutateAsync({
          task: latestTaskRef.current,
          parent_id: '',
          etag: latestEtagRef.current,
        });
        latestEtagRef.current = updated.etag;
        showToast({ message: `Promoted ${task.ref} to a task` });
      } catch (err) {
        if (err instanceof APIError && err.status === 412) {
          markConflict();
          return;
        }
        showToast({
          message: 'Could not promote subtask',
          detail: err instanceof Error ? err.message : undefined,
          tone: 'error',
        });
      }
    });
  }, [latestEtagRef, latestTaskRef, markConflict, moveTask, queueSerializedAction, task.parent_id, task.ref]);

  const handleShowNow = useCallback(() => {
    queueSerializedAction(async () => {
      try {
        const updated = await showTaskNow.mutateAsync({
          task: latestTaskRef.current,
          etag: latestEtagRef.current,
        });
        latestEtagRef.current = updated.etag;
        showToast({ message: `Moved ${task.ref} to Board` });
      } catch (err) {
        showToast({
          message: 'Could not show task on Board',
          detail: err instanceof Error ? err.message : undefined,
          tone: 'error',
        });
      }
    });
  }, [latestEtagRef, latestTaskRef, queueSerializedAction, showTaskNow, task.ref]);

  const dialogActionExtensions = useMemo<TaskActionExtensions>(() => {
    return {
      ...actionExtensions,
      onWaitingOn: () => focusWaitingInput(),
      onArchive: actionExtensions?.onArchive ? () => handleArchiveFromDialog() : undefined,
      onUnarchive: actionExtensions?.onUnarchive ? () => handleUnarchiveFromDialog() : undefined,
      onDelete: () => handleDelete(),
    };
  }, [actionExtensions, focusWaitingInput, handleArchiveFromDialog, handleDelete, handleUnarchiveFromDialog]);

  return {
    handleStopRepeating,
    handleToggleCurrentDone,
    handleArchiveFromDialog,
    handleUnarchiveFromDialog,
    handleDelete,
    handleKeepAfterEventDeleted,
    handleColumnChange,
    handleMakeTask,
    handleShowNow,
    dialogActionExtensions,
    movingTask: moveTask.isPending,
    deletingTask: deleteTask.isPending,
    keepingAfterEventDeleted: keepAfterEventDeleted.isPending,
    showingTaskNow: showTaskNow.isPending,
    stoppingRepeating: stopRepeating.isPending,
  };
}
