import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { PagedList } from '../components/ui/list-end';
import type { Task } from './api/types';
import {
  ArchiveView,
  TrashView,
  archiveMonthKey,
  formatArchiveMonthLabel,
  groupArchivedTasksByMonth,
  partitionUndoTargets,
  runBatchedRequests,
} from './archive-trash-views';

const tasksDir = dirname(fileURLToPath(import.meta.url));

function makePagination(overrides: Partial<PagedList> = {}): PagedList {
  return {
    hasNextPage: false,
    isFetching: false,
    isFetchingNextPage: false,
    isFetchNextPageError: false,
    fetchNextPage: vi.fn(),
    ...overrides,
  };
}

function makeTask(overrides: Partial<Task> & Pick<Task, 'id' | 'ref' | 'title'>): Task {
  return {
    column_id: 'col_done',
    created_at: '2026-10-01T12:00:00Z',
    description: '',
    etag: '"1"',
    has_recurrence: false,
    position: 'a',
    priority: 'none',
    task_number: 1,
    updated_at: '2026-10-01T12:00:00Z',
    version: 1,
    ...overrides,
  };
}

describe('archiveMonthKey & groupArchivedTasksByMonth', () => {
  it('groups archived tasks by month finished in the user timezone and falls back to archive month', () => {
    const tasks: Task[] = [
      // Completed Dec 1 02:00 UTC -> Nov 30 18:00 in America/Los_Angeles -> 2026-11.
      makeTask({
        id: 'tsk_1',
        ref: 'T-01',
        title: 'Late November finish',
        completed_at: '2026-12-01T02:00:00Z',
        archived_at: '2026-12-05T15:00:00Z',
      }),
      // Never checked off (archived directly from Inbox) -> falls back to archived_at (2026-12).
      makeTask({
        id: 'tsk_2',
        ref: 'T-02',
        title: 'Archived straight from Inbox',
        archived_at: '2026-12-06T18:00:00Z',
      }),
      // Completed in October, archived in December -> groups under October (month finished).
      makeTask({
        id: 'tsk_3',
        ref: 'T-03',
        title: 'October finish',
        completed_at: '2026-10-15T12:00:00Z',
        archived_at: '2026-12-06T18:00:00Z',
      }),
      // Another December finish so we check ordering within the month is preserved.
      makeTask({
        id: 'tsk_4',
        ref: 'T-04',
        title: 'December finish',
        completed_at: '2026-12-04T20:00:00Z',
        archived_at: '2026-12-04T21:00:00Z',
      }),
    ];

    expect(archiveMonthKey(tasks[0]!, 'America/Los_Angeles')).toBe('2026-11');
    expect(archiveMonthKey(tasks[0]!, 'UTC')).toBe('2026-12');
    expect(archiveMonthKey(tasks[1]!, 'America/Los_Angeles')).toBe('2026-12');
    expect(archiveMonthKey(tasks[2]!, 'America/Los_Angeles')).toBe('2026-10');

    const groups = groupArchivedTasksByMonth(tasks, 'America/Los_Angeles');
    expect(groups.map((g) => g.key)).toEqual(['2026-12', '2026-11', '2026-10']);
    expect(groups.map((g) => g.label)).toEqual(['December 2026', 'November 2026', 'October 2026']);
    expect(groups[0]!.tasks.map((t) => t.id)).toEqual(['tsk_2', 'tsk_4']);
    expect(groups[1]!.tasks.map((t) => t.id)).toEqual(['tsk_1']);
    expect(groups[2]!.tasks.map((t) => t.id)).toEqual(['tsk_3']);
  });

  it('formats archive month keys and falls back gracefully on malformed input', () => {
    expect(formatArchiveMonthLabel('2026-01')).toBe('January 2026');
    expect(formatArchiveMonthLabel('2026-12')).toBe('December 2026');
    expect(formatArchiveMonthLabel('invalid')).toBe('invalid');
  });
});

describe('partitionUndoTargets', () => {
  it('separates top-level parents from standalone subtasks and skips subtasks whose parent is also restored', () => {
    const result = partitionUndoTargets([
      { id: 'tsk_sub_with_parent', parent_id: 'tsk_parent' },
      { id: 'tsk_parent' },
      { id: 'tsk_solo_sub', parent_id: 'tsk_other_live_parent' },
      { id: 'tsk_parent' },
      { id: 'tsk_solo_sub', parent_id: 'tsk_other_live_parent' },
    ]);

    expect(result).toEqual({
      parents: ['tsk_parent'],
      subtasks: ['tsk_solo_sub'],
    });
  });
});

describe('runBatchedRequests', () => {
  it('caps in-flight concurrency and reports partial failures without short-circuiting', async () => {
    let active = 0;
    let peak = 0;
    const seen: string[] = [];

    const outcome = await runBatchedRequests(
      ['a', 'b', 'c', 'd', 'e', 'f', 'g'],
      async (id) => {
        active += 1;
        peak = Math.max(peak, active);
        seen.push(id);
        await Promise.resolve();
        active -= 1;
        if (id === 'c' || id === 'f') {
          throw new Error(`failed ${id}`);
        }
      },
      3,
    );

    expect(peak).toBeLessThanOrEqual(3);
    expect(seen).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'g']);
    expect(outcome.succeeded).toBe(5);
    expect(outcome.failed).toBe(2);
    expect(outcome.firstError).toBeInstanceOf(Error);
    expect((outcome.firstError as Error).message).toBe('failed c');
  });
});

describe('ArchiveView & TrashView ListEnd pagination states', () => {
  const archivedTask = makeTask({
    id: 'tsk_arch_1',
    ref: 'T-01',
    title: 'Archived item',
    completed_at: '2026-12-04T20:00:00Z',
    archived_at: '2026-12-04T21:00:00Z',
  });
  const trashedTask = makeTask({
    id: 'tsk_trash_1',
    ref: 'T-02',
    title: 'Trashed item',
    deleted_at: '2026-12-04T21:00:00Z',
  });

  it('renders ListEnd without a manual Load more button in ArchiveView and keeps loaded rows on next-page errors', () => {
    const baseProps = {
      tasks: [archivedTask],
      pageCount: 1,
      today: '2026-12-05',
      timezone: 'UTC',
      loading: false,
      error: null as Error | null,
      pagination: makePagination({ hasNextPage: true }),
      pendingUnarchive: false,
      onRetry: vi.fn(),
      onOpen: vi.fn(),
      onUnarchive: vi.fn(),
    };

    const moreHtml = renderToStaticMarkup(createElement(ArchiveView, baseProps));
    expect(moreHtml).toContain('data-testid="tasks-archive-list-end"');
    expect(moreHtml).toContain('Loading more archived tasks…');
    expect(moreHtml).not.toContain('Load more');
    expect(moreHtml).not.toContain('tasks-archive-load-more');

    // A next-page failure preserves the loaded rows and renders inline Try again in ListEnd.
    const nextPageErrHtml = renderToStaticMarkup(
      createElement(ArchiveView, {
        ...baseProps,
        error: new Error('page 2 failed'),
        pagination: makePagination({ hasNextPage: true, isFetchNextPageError: true }),
      }),
    );
    expect(nextPageErrHtml).toContain('Archived item');
    expect(nextPageErrHtml).toContain('More archived tasks could not be loaded.');
    expect(nextPageErrHtml).toContain('>Try again</button>');
    expect(nextPageErrHtml).not.toContain('Could not load Archive.');

    // A background refresh failure (error with loaded pages, not a next-page error)
    // keeps loaded rows visible and surfaces an inline refresh error with Try again.
    const refreshErrHtml = renderToStaticMarkup(
      createElement(ArchiveView, {
        ...baseProps,
        error: new Error('refresh failed'),
        pagination: makePagination({ hasNextPage: false, isFetchNextPageError: false }),
      }),
    );
    expect(refreshErrHtml).toContain('Archived item');
    expect(refreshErrHtml).toContain('data-testid="tasks-archive-refresh-error"');
    expect(refreshErrHtml).toContain('Could not refresh Archive.');
    expect(refreshErrHtml).toContain('>Try again</button>');

    // An initial-page error (pageCount === 0) still shows the full-view error with Try again.
    const initialErrHtml = renderToStaticMarkup(
      createElement(ArchiveView, {
        ...baseProps,
        tasks: [],
        pageCount: 0,
        error: new Error('initial failed'),
        pagination: makePagination(),
      }),
    );
    expect(initialErrHtml).toContain('Could not load Archive.');
    expect(initialErrHtml).toContain('>Try again</button>');

    // End-of-list status renders only when more than one page was loaded.
    const singlePageDoneHtml = renderToStaticMarkup(
      createElement(ArchiveView, { ...baseProps, pageCount: 1, pagination: makePagination() }),
    );
    expect(singlePageDoneHtml).not.toContain('No more archived tasks');

    const multiPageDoneHtml = renderToStaticMarkup(
      createElement(ArchiveView, { ...baseProps, pageCount: 2, pagination: makePagination() }),
    );
    expect(multiPageDoneHtml).toContain('No more archived tasks');
  });

  it('renders ListEnd without a manual Load more button in TrashView and keeps loaded rows on next-page errors', () => {
    const baseProps = {
      tasks: [trashedTask],
      pageCount: 1,
      today: '2026-12-05',
      timezone: 'UTC',
      loading: false,
      error: null as Error | null,
      pagination: makePagination({ hasNextPage: true }),
      pendingRestore: false,
      pendingPermanentDelete: false,
      pendingEmptyTrash: false,
      onRetry: vi.fn(),
      onRestore: vi.fn(),
      onPermanentDelete: vi.fn(async () => {}),
      onEmptyTrash: vi.fn(async () => {}),
    };

    const moreHtml = renderToStaticMarkup(createElement(TrashView, baseProps));
    expect(moreHtml).toContain('data-testid="tasks-trash-list-end"');
    expect(moreHtml).toContain('Loading more trashed tasks…');
    expect(moreHtml).not.toContain('Load more');
    expect(moreHtml).not.toContain('tasks-trash-load-more');

    // A next-page failure preserves the loaded rows and renders inline Try again in ListEnd.
    const nextPageErrHtml = renderToStaticMarkup(
      createElement(TrashView, {
        ...baseProps,
        error: new Error('page 2 failed'),
        pagination: makePagination({ hasNextPage: true, isFetchNextPageError: true }),
      }),
    );
    expect(nextPageErrHtml).toContain('Trashed item');
    expect(nextPageErrHtml).toContain('More trashed tasks could not be loaded.');
    expect(nextPageErrHtml).toContain('>Try again</button>');
    expect(nextPageErrHtml).not.toContain('Could not load Trash.');

    // A background refresh failure (error with loaded pages, not a next-page error)
    // keeps loaded rows visible and surfaces an inline refresh error with Try again.
    const refreshErrHtml = renderToStaticMarkup(
      createElement(TrashView, {
        ...baseProps,
        error: new Error('refresh failed'),
        pagination: makePagination({ hasNextPage: false, isFetchNextPageError: false }),
      }),
    );
    expect(refreshErrHtml).toContain('Trashed item');
    expect(refreshErrHtml).toContain('data-testid="tasks-trash-refresh-error"');
    expect(refreshErrHtml).toContain('Could not refresh Trash.');
    expect(refreshErrHtml).toContain('>Try again</button>');

    // An initial-page error (pageCount === 0) still shows the full-view error with Try again.
    const initialErrHtml = renderToStaticMarkup(
      createElement(TrashView, {
        ...baseProps,
        tasks: [],
        pageCount: 0,
        error: new Error('initial failed'),
        pagination: makePagination(),
      }),
    );
    expect(initialErrHtml).toContain('Could not load Trash.');
    expect(initialErrHtml).toContain('>Try again</button>');

    // End-of-list status renders only when more than one page was loaded.
    const singlePageDoneHtml = renderToStaticMarkup(
      createElement(TrashView, { ...baseProps, pageCount: 1, pagination: makePagination() }),
    );
    expect(singlePageDoneHtml).not.toContain('No more trashed tasks');

    const multiPageDoneHtml = renderToStaticMarkup(
      createElement(TrashView, { ...baseProps, pageCount: 2, pagination: makePagination() }),
    );
    expect(multiPageDoneHtml).toContain('No more trashed tasks');
  });

  it('displays API retention_days in TrashView and falls back to 30 days for older Instances', () => {
    const baseProps = {
      tasks: [trashedTask],
      pageCount: 1,
      today: '2026-12-05',
      timezone: 'UTC',
      loading: false,
      error: null as Error | null,
      pagination: makePagination(),
      pendingRestore: false,
      pendingPermanentDelete: false,
      pendingEmptyTrash: false,
      onRetry: vi.fn(),
      onRestore: vi.fn(),
      onPermanentDelete: vi.fn(async () => {}),
      onEmptyTrash: vi.fn(async () => {}),
    };

    const customHtml = renderToStaticMarkup(
      createElement(TrashView, { ...baseProps, retentionDays: 45 }),
    );
    expect(customHtml).toContain('Items in Trash are permanently deleted after 45 days.');

    const singularHtml = renderToStaticMarkup(
      createElement(TrashView, { ...baseProps, retentionDays: 1 }),
    );
    expect(singularHtml).toContain('Items in Trash are permanently deleted after 1 day.');

    const fallbackUndefinedHtml = renderToStaticMarkup(createElement(TrashView, baseProps));
    expect(fallbackUndefinedHtml).toContain('Items in Trash are permanently deleted after 30 days.');

    const fallbackZeroHtml = renderToStaticMarkup(
      createElement(TrashView, { ...baseProps, retentionDays: 0 }),
    );
    expect(fallbackZeroHtml).toContain('Items in Trash are permanently deleted after 30 days.');
  });
});
