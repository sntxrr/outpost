import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useMemo, useState } from 'react';
import { showToast } from '../components/ui/toast';
import { formatSingleTrashToast } from '../components/ui/trash-toast';
import { invalidateTaskSurfaces } from '../tasks/api/cache';
import { formatDueDate } from '../tasks/api/format';
import {
  patchTaskRequest,
  undoRestoreTask,
  undoUnarchiveTask,
  updateDetailTask,
  useArchiveTask,
  useBulkTasks,
  useDeleteTask,
  useSnoozeTask,
  useToggleTaskDone,
  useUnarchiveTask,
} from '../tasks/api/mutations';
import { useTasksCalendarPrefs } from '../tasks/api/queries';
import type { Task, TaskActionExtensions } from '../tasks/api/types';
import { TaskSnoozeSubmenu } from '../tasks/snooze-menu';

export function useWorkbenchTaskActions(userID: string, today: string) {
  const toggleDone = useToggleTaskDone(userID);
  const archiveTask = useArchiveTask(userID);
  const unarchiveTask = useUnarchiveTask(userID);
  const deleteTask = useDeleteTask(userID);
  const snoozeTask = useSnoozeTask(userID);
  const bulkTasks = useBulkTasks(userID);
  const queryClient = useQueryClient();

  const [snoozeDialog, setSnoozeDialog] = useState<{ task: Task; mode: 'presets' | 'custom' } | null>(null);
  const [tagDialog, setTagDialog] = useState<{ targets: readonly Task[] } | null>(null);

  const handleToggleDone = useCallback(
    (task: Task, nextDone: boolean) => {
      toggleDone.mutate(
        { task, done: nextDone },
        {
          onSuccess: (result) => {
            if (!nextDone) return;
            const cascaded = result.cascaded_subtask_ids ?? [];
            const details: string[] = [];
            if (result.return_date) {
              details.push(`Back ${formatDueDate(result.return_date, today)}`);
            }
            if (cascaded.length > 0) {
              details.push(
                `Also checked off ${cascaded.length} ${cascaded.length === 1 ? 'subtask' : 'subtasks'}`,
              );
            }
            showToast({
              id: 'tasks-check-off',
              message: `Checked off ${task.ref}`,
              detail: details.length > 0 ? details.join(' · ') : undefined,
              action: {
                label: 'Undo',
                run: () => {
                  toggleDone.mutate(
                    {
                      task: result,
                      done: false,
                      restoreSubtaskIDs: cascaded.length > 0 ? cascaded : undefined,
                      skipIfMatch: true,
                    },
                    {
                      onError: (err) => {
                        showToast({
                          message: 'Could not undo check-off',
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
              message: nextDone ? 'Could not check off task' : 'Could not uncheck task',
              detail: err instanceof Error ? err.message : undefined,
              tone: 'error',
            });
          },
        },
      );
    },
    [today, toggleDone],
  );

  const handleArchiveTasks = useCallback(
    async (targets: readonly Task[]): Promise<boolean> => {
      const target = targets[0];
      if (!target) return false;
      try {
        const archived = await archiveTask.mutateAsync({ task: target, skipIfMatch: true });
        showToast({
          id: 'tasks-archive',
          message: `Archived ${target.ref}`,
          action: {
            label: 'Undo',
            run: () => {
              void undoUnarchiveTask(queryClient, userID, archived.id, { skipIfMatch: true })
                .then(() => {
                  invalidateTaskSurfaces(queryClient, userID, {
                    tags: true,
                    eventDeletedNotices: Boolean(target.follow_event_deleted),
                  });
                })
                .catch((err) => {
                  showToast({
                    message: 'Could not undo archive',
                    detail: err instanceof Error ? err.message : undefined,
                    tone: 'error',
                  });
                });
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
    },
    [archiveTask, queryClient, userID],
  );

  const handleUnarchiveTask = useCallback(
    async (task: Task): Promise<boolean> => {
      try {
        await unarchiveTask.mutateAsync({ taskID: task.id, etag: task.etag });
        showToast({ message: `Unarchived ${task.ref}` });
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
    [unarchiveTask],
  );

  const handleDeleteTasks = useCallback(
    async (targets: readonly Task[]): Promise<boolean> => {
      const target = targets[0];
      if (!target) return false;
      try {
        await deleteTask.mutateAsync({ task: target, skipIfMatch: true });
        showToast({
          id: 'tasks-delete',
          ...formatSingleTrashToast(target.title || target.ref, 'task'),
          action: {
            label: 'Undo',
            run: () => {
              void undoRestoreTask(queryClient, userID, target.id, { skipIfMatch: true })
                .then(() => {
                  invalidateTaskSurfaces(queryClient, userID, {
                    tags: true,
                    eventDeletedNotices: Boolean(target.follow_event_deleted),
                  });
                })
                .catch((err) => {
                  showToast({
                    message: 'Could not restore task',
                    detail: err instanceof Error ? err.message : undefined,
                    tone: 'error',
                  });
                });
            },
          },
        });
        return true;
      } catch (err) {
        showToast({
          message: 'Could not move task to Trash',
          detail: err instanceof Error ? err.message : undefined,
          tone: 'error',
        });
        return false;
      }
    },
    [deleteTask, queryClient, userID],
  );

  const handleSnoozeTask = useCallback(
    async (task: Task, dueDate: string, dueTime?: string): Promise<boolean> => {
      const prevDueDate = task.due_date ?? '';
      const prevDueTime = task.due_time ?? '';
      try {
        const updated = await snoozeTask.mutateAsync({
          task,
          due_date: dueDate,
          due_time: dueTime,
        });
        showToast({
          id: 'tasks-snooze',
          message: `Snoozed ${task.ref} to ${formatDueDate(dueDate, today)}`,
          action: {
            label: 'Undo',
            run: () => {
              void patchTaskRequest(updated.id, updated.etag, {
                due_date: prevDueDate,
                due_time: prevDueTime,
              })
                .then((restored) => {
                  updateDetailTask(queryClient, userID, restored);
                  void queryClient.invalidateQueries({ queryKey: ['tasks', userID] });
                })
                .catch((err) => {
                  showToast({
                    message: 'Could not undo snooze',
                    detail: err instanceof Error ? err.message : undefined,
                    tone: 'error',
                  });
                });
            },
          },
        });
        return true;
      } catch (err) {
        showToast({
          message: 'Could not snooze task',
          detail: err instanceof Error ? err.message : undefined,
          tone: 'error',
        });
        return false;
      }
    },
    [queryClient, snoozeTask, today, userID],
  );

  const handleApplyTags = useCallback(
    async (targets: readonly Task[], addTags: string[], removeTags: string[]) => {
      if (targets.length === 0 || (addTags.length === 0 && removeTags.length === 0)) return;
      const targetIDs = targets.map((t) => t.id);
      try {
        await bulkTasks.mutateAsync({
          action: 'tag',
          task_ids: targetIDs,
          ...(addTags.length > 0 ? { add_tags: addTags } : {}),
          ...(removeTags.length > 0 ? { remove_tags: removeTags } : {}),
        });
      } catch (err) {
        showToast({
          message: 'Could not update tags',
          detail: err instanceof Error ? err.message : undefined,
          tone: 'error',
        });
      }
    },
    [bulkTasks],
  );

  const { timezone, weekStart, timeFormat } = useTasksCalendarPrefs(userID);

  const actionExtensions = useMemo<TaskActionExtensions>(
    () => ({
      renderSnoozeSubmenu: ({ task, portalContainer }) => (
        <TaskSnoozeSubmenu
          task={task}
          today={today}
          timezone={timezone}
          timeFormat={timeFormat}
          portalContainer={portalContainer}
          onSnooze={(dueDate, dueTime) => handleSnoozeTask(task, dueDate, dueTime)}
          onPickDate={() => setSnoozeDialog({ task, mode: 'custom' })}
        />
      ),
      onSnooze: (task) => setSnoozeDialog({ task, mode: 'presets' }),
      onAddTag: (targets) => setTagDialog({ targets }),
      onArchive: handleArchiveTasks,
      onUnarchive: handleUnarchiveTask,
      onDelete: handleDeleteTasks,
    }),
    [
      handleArchiveTasks,
      handleDeleteTasks,
      handleSnoozeTask,
      handleUnarchiveTask,
      timeFormat,
      timezone,
      today,
    ],
  );

  return {
    toggleDone,
    snoozeTask,
    bulkTasks,
    handleToggleDone,
    handleSnoozeTask,
    handleApplyTags,
    snoozeDialog,
    setSnoozeDialog,
    tagDialog,
    setTagDialog,
    actionExtensions,
    timezone,
    weekStart,
    timeFormat,
  };
}
