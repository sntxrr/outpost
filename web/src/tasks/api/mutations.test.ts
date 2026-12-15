import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import { undoRestoreTask, undoUnarchiveTask } from './mutations';
import { taskDetailQuery } from './queries';
import type { Task } from './types';

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'tsk_001',
    task_number: 1,
    ref: 'T-01',
    column_id: 'col_inbox',
    title: 'Updated title before Backspace',
    description: '',
    position: 'a0',
    priority: 'none',
    has_recurrence: false,
    version: 1,
    tags: [],
    links: [],
    waiting_on: [],
    etag: 'W/"1"',
    created_at: '2026-12-14T00:00:00Z',
    updated_at: '2026-12-14T00:00:00Z',
    ...overrides,
  };
}

describe('undoRestoreTask and undoUnarchiveTask', () => {
  it('writes the restored parent ETag, clears stale embedded subtasks, and drops inactive cached subtask details', async () => {
    const queryClient = new QueryClient();
    const userID = 'usr_1';
    const staleSubtask = makeTask({
      id: 'tsk_sub',
      task_number: 2,
      ref: 'T-02',
      parent_id: 'tsk_001',
      title: 'Child',
      etag: 'W/"2"',
      deleted_at: '2026-12-14T01:00:00Z',
    });
    const staleParent = makeTask({
      etag: 'W/"2"',
      deleted_at: '2026-12-14T01:00:00Z',
      subtasks: [staleSubtask],
    });
    const otherTask = makeTask({ id: 'tsk_other', ref: 'T-99', etag: 'W/"5"' });

    const byRefKey = taskDetailQuery(userID, 'T-01', 'UTC').queryKey;
    const byIDKey = taskDetailQuery(userID, 'tsk_001', 'UTC').queryKey;
    const subKey = taskDetailQuery(userID, 'T-02', 'UTC').queryKey;
    const otherKey = taskDetailQuery(userID, 'T-99', 'UTC').queryKey;

    queryClient.setQueryData(byRefKey, staleParent);
    queryClient.setQueryData(byIDKey, staleParent);
    queryClient.setQueryData(subKey, staleSubtask);
    queryClient.setQueryData(otherKey, otherTask);

    const restored = makeTask({
      etag: 'W/"4"',
      deleted_at: undefined,
      subtasks: undefined,
    });
    const requestFn = vi.fn().mockResolvedValue(restored);

    await undoRestoreTask(queryClient, userID, 'tsk_001', { skipIfMatch: true }, requestFn);

    expect(requestFn).toHaveBeenCalledWith('tsk_001', { skipIfMatch: true });
    expect(queryClient.getQueryData<Task>(byRefKey)).toMatchObject({
      id: 'tsk_001',
      etag: 'W/"4"',
      deleted_at: undefined,
      subtasks: undefined,
    });
    expect(queryClient.getQueryData<Task>(byIDKey)).toMatchObject({
      id: 'tsk_001',
      etag: 'W/"4"',
      deleted_at: undefined,
      subtasks: undefined,
    });
    // Inactive subtask detail entry was removed so reopening it fetches the bumped ETag.
    expect(queryClient.getQueryData<Task>(subKey)).toBeUndefined();
    expect(queryClient.getQueryData<Task>(otherKey)).toEqual(otherTask);
  });

  it('updates parent detail on unarchive without detaching an actively observed subtask detail query', async () => {
    const queryClient = new QueryClient();
    const userID = 'usr_1';
    const staleSubtask = makeTask({
      id: 'tsk_sub',
      task_number: 2,
      ref: 'T-02',
      parent_id: 'tsk_001',
      etag: 'W/"2"',
      archived_at: '2026-12-14T01:00:00Z',
    });
    const staleParent = makeTask({
      etag: 'W/"2"',
      archived_at: '2026-12-14T01:00:00Z',
      subtasks: [staleSubtask],
    });
    const unarchivedParent = makeTask({
      etag: 'W/"4"',
      archived_at: undefined,
      subtasks: undefined,
    });

    const parentKey = taskDetailQuery(userID, 'T-01', 'UTC').queryKey;
    const subKey = taskDetailQuery(userID, 'T-02', 'UTC').queryKey;
    queryClient.setQueryData(parentKey, staleParent);
    queryClient.setQueryData(subKey, staleSubtask);

    const observer = new QueryObserver<Task>(queryClient, {
      queryKey: subKey,
      queryFn: () => Promise.resolve(staleSubtask),
      staleTime: Infinity,
    });
    const unsub = observer.subscribe(() => {});
    try {
      const requestFn = vi.fn().mockResolvedValue(unarchivedParent);
      await undoUnarchiveTask(queryClient, userID, 'tsk_001', { skipIfMatch: true }, requestFn);

      expect(queryClient.getQueryData<Task>(parentKey)).toMatchObject({
        etag: 'W/"4"',
        archived_at: undefined,
        subtasks: undefined,
      });
      // Active subtask detail query stays in cache so the caller's invalidateQueries can refetch it.
      expect(queryClient.getQueryCache().find({ queryKey: subKey })).toBeDefined();
    } finally {
      unsub();
    }
  });
});
