import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { resetDateTimePreferencesForTests, setDateTimePreferences } from '../lib/date-time';
import type { Task, TaskColumn } from './api/types';
import { resolveBulkSharedDueDate, TasksBulkBar } from './bulk-bar';

afterEach(() => {
  resetDateTimePreferencesForTests();
});

function makeTask(id: string, dueDate?: string): Task {
  return {
    id,
    ref: `T-${id}`,
    title: `Task ${id}`,
    description: '',
    column_id: 'c1',
    position: id,
    priority: 'none',
    task_number: Number(id),
    version: 1,
    etag: `"${id}:1"`,
    has_recurrence: false,
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
    ...(dueDate ? { due_date: dueDate } : {}),
  };
}

const columns: TaskColumn[] = [
  {
    id: 'c1',
    name: 'Inbox',
    role: 'inbox',
    position: 'a',
    task_count: 2,
    etag: '"c1"',
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
  },
];

describe('resolveBulkSharedDueDate', () => {
  it('returns the shared due date only when every selected task has the same due date', () => {
    expect(resolveBulkSharedDueDate([])).toBe('');
    expect(resolveBulkSharedDueDate([makeTask('1'), makeTask('2')])).toBe('');
    expect(resolveBulkSharedDueDate([makeTask('1', '2027-01-15'), makeTask('2')])).toBe('');
    expect(resolveBulkSharedDueDate([makeTask('1', '2027-01-15'), makeTask('2', '2027-01-16')])).toBe('');
    expect(resolveBulkSharedDueDate([makeTask('1', '2027-01-15'), makeTask('2', '2027-01-15')])).toBe('2027-01-15');
  });
});

describe('TasksBulkBar', () => {
  it('renders a DatePicker-backed Due date trigger with data-date-picker-id', () => {
    setDateTimePreferences({ dateFormat: 'ymd', weekStart: 'monday' });
    const html = renderToStaticMarkup(
      <TasksBulkBar
        columns={columns}
        today="2026-12-09"
        selectedTasks={[makeTask('1'), makeTask('2')]}
        busy={false}
        onMove={() => {}}
        onSetPriority={() => {}}
        onSetDueDate={() => {}}
        onClear={() => {}}
      />,
    );
    expect(html).toContain('data-testid="tasks-bulk-due"');
    expect(html).toContain('data-date-picker-id="');
  });
});
