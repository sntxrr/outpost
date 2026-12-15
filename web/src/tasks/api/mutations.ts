import { useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { apiClient } from '../../api/client';
import { checkResponse, requireData } from '../../api/result';
import { idempotencyKey, invalidateTaskSurfaces } from './cache';
import { useTasksTimezone } from './counts';
import type {
  BulkTasksInput,
  BulkTasksResult,
  CompleteTaskResult,
  CreateTaskInput,
  EmptyTrashResult,
  Task,
  TaskPatch,
} from './types';

function mergeTaskSubtasks(prev: Task, updated: Task): Task {
  return { ...updated, subtasks: updated.subtasks ?? prev.subtasks };
}

export function updateDetailTask(queryClient: QueryClient, userID: string, updated: Task): void {
  queryClient.setQueriesData<Task>(
    { queryKey: ['tasks', userID, 'detail'] },
    (prev) => (prev && prev.id === updated.id ? mergeTaskSubtasks(prev, updated) : prev),
  );
}

export function syncRestoredTaskDetail(queryClient: QueryClient, userID: string, restored: Task): void {
  queryClient.setQueriesData<Task>(
    { queryKey: ['tasks', userID, 'detail'] },
    // Replace without carrying over prev.subtasks: restore/unarchive endpoints bump subtask
    // ETags on the server without returning subtasks, so stale embedded subtasks must wait
    // for the detail refetch rather than sending pre-delete ETags.
    (prev) => (prev && prev.id === restored.id ? restored : prev),
  );
  // Drop unobserved cached child subtask details so reopening one fetches its bumped ETag;
  // any mounted observer stays attached for the caller's invalidateQueries refetch.
  queryClient.removeQueries({
    queryKey: ['tasks', userID, 'detail'],
    predicate: (query) =>
      query.getObserversCount() === 0
      && (query.state.data as Task | undefined)?.parent_id === restored.id,
  });
}

function applyTaskOrSubtaskUpdate(item: Task, updated: Task): Task {
  if (item.id === updated.id) {
    return mergeTaskSubtasks(item, updated);
  }
  if (updated.parent_id && item.id === updated.parent_id && item.subtasks?.length) {
    return {
      ...item,
      subtasks: item.subtasks.map((sub) => (sub.id === updated.id ? updated : sub)),
    };
  }
  return item;
}

function applyToggleToTask(
  item: Task,
  cleanTask: Task,
  done: boolean,
  cascadedSet: ReadonlySet<string>,
  restoredSet: ReadonlySet<string>,
): Task {
  if (item.id === cleanTask.id) {
    const prevSubs = item.subtasks;
    if (!prevSubs || prevSubs.length === 0) return cleanTask;
    const nextSubs = prevSubs.map((sub) => {
      if (done && cascadedSet.has(sub.id)) {
        return { ...sub, column_id: cleanTask.column_id, completed_at: cleanTask.completed_at };
      }
      if (!done && restoredSet.has(sub.id)) {
        return { ...sub, column_id: cleanTask.column_id, completed_at: undefined };
      }
      if (sub.column_id !== cleanTask.column_id) {
        return { ...sub, column_id: cleanTask.column_id };
      }
      return sub;
    });
    return { ...cleanTask, subtasks: nextSubs };
  }
  if (cleanTask.parent_id && item.id === cleanTask.parent_id && item.subtasks?.length) {
    return {
      ...item,
      subtasks: item.subtasks.map((sub) => (sub.id === cleanTask.id ? cleanTask : sub)),
    };
  }
  return item;
}

export async function patchTaskRequest(
  idOrRef: string,
  etag: string,
  patch: TaskPatch,
  timezone?: string,
): Promise<Task> {
  return requireData(
    await apiClient.PATCH('/api/v1/tasks/{id}', {
      params: {
        path: { id: idOrRef },
        header: { 'If-Match': etag },
        ...(timezone ? { query: { timezone } } : {}),
      },
      body: patch,
    }),
  );
}

export function useCreateTask(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: CreateTaskInput) =>
      requireData(
        await apiClient.POST('/api/v1/tasks', {
          params: { header: { 'Idempotency-Key': idempotencyKey() } },
          body: input,
        }),
      ),
    onSuccess: (_created, vars) => {
      invalidateTaskSurfaces(queryClient, userID, {
        tags: true,
        followKind: vars.follow?.kind,
      });
    },
  });
}

export function useMoveTask(userID: string) {
  const queryClient = useQueryClient();
  const timezone = useTasksTimezone(userID);
  return useMutation({
    mutationFn: async ({
      task,
      column_id,
      parent_id,
      before_id,
      after_id,
      etag,
    }: {
      task: Task;
      column_id?: string;
      parent_id?: string;
      before_id?: string;
      after_id?: string;
      etag?: string;
    }): Promise<CompleteTaskResult> =>
      requireData(
        await apiClient.POST('/api/v1/tasks/{id}/move', {
          params: {
            path: { id: task.id },
            query: { timezone },
            header: {
              'If-Match': etag ?? task.etag,
              'Idempotency-Key': idempotencyKey(),
            },
          },
          body: {
            ...(column_id !== undefined ? { column_id } : {}),
            ...(parent_id !== undefined ? { parent_id } : {}),
            ...(before_id !== undefined ? { before_id } : {}),
            ...(after_id !== undefined ? { after_id } : {}),
          },
        }),
      ),
    onSuccess: (updated) => {
      const { cascaded_subtask_ids: _ignored, ...cleanTask } = updated;
      updateDetailTask(queryClient, userID, cleanTask);
      invalidateTaskSurfaces(queryClient, userID);
    },
  });
}

export function useToggleTaskDone(userID: string) {
  const queryClient = useQueryClient();
  const timezone = useTasksTimezone(userID);
  return useMutation({
    mutationFn: async ({
      task,
      done,
      restoreSubtaskIDs,
      skipIfMatch,
      etag,
    }: {
      task: Task;
      done: boolean;
      restoreSubtaskIDs?: string[];
      skipIfMatch?: boolean;
      etag?: string;
    }): Promise<CompleteTaskResult> => {
      const headers: { 'If-Match'?: string; 'Idempotency-Key': string } = {
        'Idempotency-Key': idempotencyKey(),
        ...(skipIfMatch ? {} : { 'If-Match': etag ?? task.etag }),
      };
      if (done) {
        return requireData(
          await apiClient.POST('/api/v1/tasks/{id}/complete', {
            params: { path: { id: task.id }, query: { timezone }, header: headers },
          }),
        );
      }
      return requireData(
        await apiClient.POST('/api/v1/tasks/{id}/uncomplete', {
          params: { path: { id: task.id }, query: { timezone }, header: headers },
          ...(restoreSubtaskIDs?.length ? { body: { restore_subtask_ids: restoreSubtaskIDs } } : {}),
        }),
      );
    },
    onSuccess: (updated, vars) => {
      const { cascaded_subtask_ids: cascadedIDs, ...cleanTask } = updated;
      const cascadedSet = new Set(cascadedIDs ?? []);
      const restoredSet = new Set(vars.restoreSubtaskIDs ?? []);
      queryClient.setQueriesData<Task[]>(
        { queryKey: ['tasks', userID, 'list'] },
        (prev) => prev?.map((item) => applyToggleToTask(item, cleanTask, vars.done, cascadedSet, restoredSet)),
      );
      queryClient.setQueriesData<Task>(
        { queryKey: ['tasks', userID, 'detail'] },
        (prev) => (prev ? applyToggleToTask(prev, cleanTask, vars.done, cascadedSet, restoredSet) : prev),
      );
      invalidateTaskSurfaces(queryClient, userID);
    },
  });
}

export function useDeleteTask(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: Task | { task: Task; etag?: string; skipIfMatch?: boolean }) => {
      const target = 'task' in input ? input.task : input;
      const skipIfMatch = 'task' in input ? Boolean(input.skipIfMatch) : false;
      const ifMatch = 'task' in input ? (input.etag ?? target.etag) : target.etag;
      checkResponse(
        await apiClient.DELETE('/api/v1/tasks/{id}', {
          params: {
            path: { id: target.id },
            ...(skipIfMatch ? {} : { header: { 'If-Match': ifMatch } }),
          },
        }),
      );
    },
    onSuccess: (_result, vars) => {
      const target = 'task' in vars ? vars.task : vars;
      queryClient.setQueriesData<Task[]>(
        { queryKey: ['task-event-deleted-notices', userID] },
        (prev) => prev?.filter((item) => item.id !== target.id),
      );
      invalidateTaskSurfaces(queryClient, userID, {
        tags: true,
        followKind: target.follow?.kind,
      });
    },
  });
}

export function useArchiveTask(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      task,
      etag,
      skipIfMatch,
    }: {
      task: Task;
      etag?: string;
      skipIfMatch?: boolean;
    }): Promise<Task> =>
      requireData(
        await apiClient.POST('/api/v1/tasks/{id}/archive', {
          params: {
            path: { id: task.id },
            header: {
              'Idempotency-Key': idempotencyKey(),
              ...(skipIfMatch ? {} : { 'If-Match': etag ?? task.etag }),
            },
          },
        }),
      ),
    onSuccess: (updated) => {
      updateDetailTask(queryClient, userID, updated);
      queryClient.setQueriesData<Task[]>(
        { queryKey: ['task-event-deleted-notices', userID] },
        (prev) => prev?.filter((item) => item.id !== updated.id),
      );
      invalidateTaskSurfaces(queryClient, userID, { tags: true });
    },
  });
}

export async function unarchiveTaskRequest(
  taskID: string,
  options?: { etag?: string; skipIfMatch?: boolean },
): Promise<Task> {
  return requireData(
    await apiClient.POST('/api/v1/tasks/{id}/unarchive', {
      params: {
        path: { id: taskID },
        header: {
          'Idempotency-Key': idempotencyKey(),
          ...(!options?.skipIfMatch && options?.etag ? { 'If-Match': options.etag } : {}),
        },
      },
    }),
  );
}

export async function restoreTaskRequest(
  taskID: string,
  options?: { etag?: string; skipIfMatch?: boolean },
): Promise<Task> {
  return requireData(
    await apiClient.POST('/api/v1/tasks/{id}/restore', {
      params: {
        path: { id: taskID },
        header: {
          'Idempotency-Key': idempotencyKey(),
          ...(!options?.skipIfMatch && options?.etag ? { 'If-Match': options.etag } : {}),
        },
      },
    }),
  );
}

export async function undoUnarchiveTask(
  queryClient: QueryClient,
  userID: string,
  taskID: string,
  options?: { etag?: string; skipIfMatch?: boolean },
  requestFn: typeof unarchiveTaskRequest = unarchiveTaskRequest,
): Promise<Task> {
  const restored = await requestFn(taskID, options);
  syncRestoredTaskDetail(queryClient, userID, restored);
  return restored;
}

export async function undoRestoreTask(
  queryClient: QueryClient,
  userID: string,
  taskID: string,
  options?: { etag?: string; skipIfMatch?: boolean },
  requestFn: typeof restoreTaskRequest = restoreTaskRequest,
): Promise<Task> {
  const restored = await requestFn(taskID, options);
  syncRestoredTaskDetail(queryClient, userID, restored);
  return restored;
}

export function useUnarchiveTask(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      taskID,
      etag,
      skipIfMatch,
    }: {
      taskID: string;
      etag?: string;
      skipIfMatch?: boolean;
    }): Promise<Task> => unarchiveTaskRequest(taskID, { etag, skipIfMatch }),
    onSuccess: (updated) => {
      syncRestoredTaskDetail(queryClient, userID, updated);
      invalidateTaskSurfaces(queryClient, userID, {
        tags: true,
        eventDeletedNotices: Boolean(updated.follow_event_deleted),
      });
    },
  });
}

export function useRestoreTask(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      taskID,
      etag,
      skipIfMatch,
    }: {
      taskID: string;
      etag?: string;
      skipIfMatch?: boolean;
    }): Promise<Task> => restoreTaskRequest(taskID, { etag, skipIfMatch }),
    onSuccess: (updated) => {
      syncRestoredTaskDetail(queryClient, userID, updated);
      invalidateTaskSurfaces(queryClient, userID, {
        tags: true,
        eventDeletedNotices: Boolean(updated.follow_event_deleted),
      });
    },
  });
}

export function usePermanentDeleteTask(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      task,
      etag,
      skipIfMatch,
    }: {
      task: Task;
      etag?: string;
      skipIfMatch?: boolean;
    }) => {
      checkResponse(
        await apiClient.DELETE('/api/v1/tasks/{id}/permanent', {
          params: {
            path: { id: task.id },
            ...(skipIfMatch ? {} : { header: { 'If-Match': etag ?? task.etag } }),
          },
        }),
      );
    },
    onSuccess: () => {
      invalidateTaskSurfaces(queryClient, userID);
    },
  });
}

export function useEmptyTaskTrash(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (): Promise<EmptyTrashResult> =>
      requireData(
        await apiClient.POST('/api/v1/tasks/trash/empty', {
          params: { header: { 'Idempotency-Key': idempotencyKey() } },
        }),
      ),
    onSuccess: () => {
      invalidateTaskSurfaces(queryClient, userID);
    },
  });
}

export function useBulkTasks(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (body: BulkTasksInput): Promise<BulkTasksResult> =>
      requireData(
        await apiClient.POST('/api/v1/tasks/bulk', {
          params: { header: { 'Idempotency-Key': idempotencyKey() } },
          body,
        }),
      ),
    onSuccess: (result) => {
      const updatedByID = new Map((result.tasks ?? []).map((t) => [t.id, t]));
      if (updatedByID.size > 0) {
        if (result.action === 'archive' || result.action === 'delete') {
          queryClient.setQueriesData<Task[]>(
            { queryKey: ['tasks', userID, 'list'] },
            (prev) => prev?.filter((item) => !updatedByID.has(item.id)),
          );
          queryClient.setQueriesData<Task[]>(
            { queryKey: ['task-event-deleted-notices', userID] },
            (prev) => prev?.filter((item) => !updatedByID.has(item.id)),
          );
        } else {
          queryClient.setQueriesData<Task[]>(
            { queryKey: ['tasks', userID, 'list'] },
            (prev) => prev?.map((item) => {
              const next = updatedByID.get(item.id);
              return next ? mergeTaskSubtasks(item, next) : item;
            }),
          );
        }
        queryClient.setQueriesData<Task>(
          { queryKey: ['tasks', userID, 'detail'] },
          (prev) => {
            if (!prev) return prev;
            const next = updatedByID.get(prev.id);
            return next ? mergeTaskSubtasks(prev, next) : prev;
          },
        );
      }
      invalidateTaskSurfaces(queryClient, userID, { tags: true });
    },
  });
}

export function useSnoozeTask(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      task,
      due_date,
      due_time,
      skipIfMatch,
      etag,
    }: {
      task: Task;
      due_date: string;
      due_time?: string;
      skipIfMatch?: boolean;
      etag?: string;
    }): Promise<Task> =>
      requireData(
        await apiClient.POST('/api/v1/tasks/{id}/snooze', {
          params: {
            path: { id: task.id },
            header: {
              'Idempotency-Key': idempotencyKey(),
              ...(skipIfMatch ? {} : { 'If-Match': etag ?? task.etag }),
            },
          },
          body: {
            due_date,
            ...(due_time !== undefined ? { due_time } : {}),
          },
        }),
      ),
    onSuccess: (updated) => {
      queryClient.setQueriesData<Task[]>(
        { queryKey: ['tasks', userID, 'list'] },
        (prev) => prev?.map((item) => applyTaskOrSubtaskUpdate(item, updated)),
      );
      queryClient.setQueriesData<Task>(
        { queryKey: ['tasks', userID, 'detail'] },
        (prev) => (prev ? applyTaskOrSubtaskUpdate(prev, updated) : prev),
      );
      invalidateTaskSurfaces(queryClient, userID);
    },
  });
}

export function useShowTaskNow(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      task,
      skipIfMatch,
      etag,
    }: {
      task: Task;
      skipIfMatch?: boolean;
      etag?: string;
    }): Promise<Task> =>
      requireData(
        await apiClient.POST('/api/v1/tasks/{id}/show-now', {
          params: {
            path: { id: task.id },
            header: {
              'Idempotency-Key': idempotencyKey(),
              ...(skipIfMatch ? {} : { 'If-Match': etag ?? task.etag }),
            },
          },
        }),
      ),
    onSuccess: (updated) => {
      updateDetailTask(queryClient, userID, updated);
      invalidateTaskSurfaces(queryClient, userID);
    },
  });
}

export async function keepTaskAfterEventDeletedRequest(
  idOrRef: string,
  options?: { etag?: string; skipIfMatch?: boolean; timezone?: string },
): Promise<Task> {
  return requireData(
    await apiClient.POST('/api/v1/tasks/{id}/keep-after-event-deleted', {
      params: {
        path: { id: idOrRef },
        ...(options?.timezone ? { query: { timezone: options.timezone } } : {}),
        header: {
          'Idempotency-Key': idempotencyKey(),
          ...(!options?.skipIfMatch && options?.etag ? { 'If-Match': options.etag } : {}),
        },
      },
    }),
  );
}

export function useKeepTaskAfterEventDeleted(userID: string) {
  const queryClient = useQueryClient();
  const timezone = useTasksTimezone(userID);
  return useMutation({
    mutationFn: async ({
      task,
      etag,
      skipIfMatch,
    }: {
      task: Pick<Task, 'id' | 'ref' | 'etag'>;
      etag?: string;
      skipIfMatch?: boolean;
    }): Promise<Task> =>
      keepTaskAfterEventDeletedRequest(task.id, {
        etag: etag ?? task.etag,
        skipIfMatch,
        timezone,
      }),
    onSuccess: (updated) => {
      queryClient.setQueriesData<Task[]>(
        { queryKey: ['tasks', userID, 'list'] },
        (prev) => prev?.map((item) => (item.id === updated.id ? mergeTaskSubtasks(item, updated) : item)),
      );
      updateDetailTask(queryClient, userID, updated);
      queryClient.setQueriesData<Task[]>(
        { queryKey: ['task-event-deleted-notices', userID] },
        (prev) => prev?.map((item) => (item.id === updated.id ? mergeTaskSubtasks(item, updated) : item)),
      );
      invalidateTaskSurfaces(queryClient, userID);
    },
  });
}

export function useStopTaskRepeating(userID: string) {
  const queryClient = useQueryClient();
  const timezone = useTasksTimezone(userID);
  return useMutation({
    mutationFn: async ({
      task,
      skipIfMatch,
      etag,
    }: {
      task: Task;
      skipIfMatch?: boolean;
      etag?: string;
    }): Promise<Task> =>
      requireData(
        await apiClient.POST('/api/v1/tasks/{id}/stop-repeating', {
          params: {
            path: { id: task.id },
            query: { timezone },
            header: {
              'Idempotency-Key': idempotencyKey(),
              ...(skipIfMatch ? {} : { 'If-Match': etag ?? task.etag }),
            },
          },
        }),
      ),
    onSuccess: (updated) => {
      queryClient.setQueriesData<Task[]>(
        { queryKey: ['tasks', userID, 'list'] },
        (prev) => prev?.map((item) => (item.id === updated.id ? mergeTaskSubtasks(item, updated) : item)),
      );
      updateDetailTask(queryClient, userID, updated);
      invalidateTaskSurfaces(queryClient, userID);
    },
  });
}
