import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { updateDetailTask } from './mutations';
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

describe('updateDetailTask', () => {
  it('replaces stale pre-delete detail cache entries keyed by ref or id with the restored ETag and preserves subtasks', () => {
    const queryClient = new QueryClient();
    const userID = 'usr_1';
    const subtask = makeTask({ id: 'tsk_sub', ref: 'T-02', parent_id: 'tsk_001', title: 'Child' });
    const staleBeforeDelete = makeTask({
      etag: 'W/"2"',
      deleted_at: '2026-12-14T01:00:00Z',
      subtasks: [subtask],
    });
    const otherTask = makeTask({ id: 'tsk_other', ref: 'T-99', etag: 'W/"5"' });

    const byRefKey = taskDetailQuery(userID, 'T-01', 'UTC').queryKey;
    const byIDKey = taskDetailQuery(userID, 'tsk_001', 'UTC').queryKey;
    const otherKey = taskDetailQuery(userID, 'T-99', 'UTC').queryKey;

    queryClient.setQueryData(byRefKey, staleBeforeDelete);
    queryClient.setQueryData(byIDKey, staleBeforeDelete);
    queryClient.setQueryData(otherKey, otherTask);

    const restored = makeTask({
      etag: 'W/"4"',
      deleted_at: undefined,
      subtasks: undefined,
    });
    updateDetailTask(queryClient, userID, restored);

    expect(queryClient.getQueryData<Task>(byRefKey)).toMatchObject({
      id: 'tsk_001',
      etag: 'W/"4"',
      deleted_at: undefined,
      subtasks: [subtask],
    });
    expect(queryClient.getQueryData<Task>(byIDKey)).toMatchObject({
      id: 'tsk_001',
      etag: 'W/"4"',
      deleted_at: undefined,
      subtasks: [subtask],
    });
    expect(queryClient.getQueryData<Task>(otherKey)).toEqual(otherTask);
  });
});
