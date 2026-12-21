import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { OutpostApiClient } from '@outpost/api-client';

import {
  openCacheDatabase,
  searchCalendarOffline,
  searchTasksOffline,
  upsertCalendarSearchItems,
  upsertTaskSearchItems,
} from '@/storage';
import { createNodeSqliteDriver } from '@/storage/node-sqlite-adapter';

import {
  ALL_SCOPE_PREVIEW_LIMIT,
  EMPTY_CALENDAR_FILTERS,
  EMPTY_MAIL_FILTERS,
  EMPTY_TASKS_FILTERS,
  UNIFIED_SEARCH_SCOPES,
  buildCalendarEventOverlayTarget,
  buildOnlineMailQuery,
  buildOnlineTasksQuery,
  buildTaskOverlayTarget,
  formatRemoteSearchSummary,
  fromRecentSearchScope,
  hasEffectiveSearchQuery,
  hydrateOnlineSearchHitsIntoCache,
  listCachedSearchCalendars,
  normalizeOnlineTaskHit,
  parseOfflineMailQuery,
  parseOfflineTasksQuery,
  resolveCalendarDateRange,
  resolveDefaultSearchScope,
  searchOnlineUnified,
  splitHighlightedText,
  toRecentSearchScope,
  toggleTasksFilter,
  type MailRemoteSearchResult,
} from './search-query';

describe('Unified Search pure query & highlight engine', () => {
  it('exposes all six App scopes and maps every App route to its own scope', () => {
    expect(UNIFIED_SEARCH_SCOPES).toEqual(['all', 'email', 'contacts', 'calendar', 'tasks', 'notes', 'drive']);
    expect(ALL_SCOPE_PREVIEW_LIMIT).toBe(5);

    expect(resolveDefaultSearchScope('email')).toBe('email');
    expect(resolveDefaultSearchScope('contacts')).toBe('contacts');
    expect(resolveDefaultSearchScope('calendar')).toBe('calendar');
    expect(resolveDefaultSearchScope('tasks')).toBe('tasks');
    expect(resolveDefaultSearchScope('drive')).toBe('drive');
    expect(resolveDefaultSearchScope('notes')).toBe('notes');
    expect(resolveDefaultSearchScope('settings')).toBe('all');

    expect(toRecentSearchScope('email')).toBe('mail');
    expect(toRecentSearchScope('contacts')).toBe('contacts');
    expect(toRecentSearchScope('calendar')).toBe('calendar');
    expect(toRecentSearchScope('tasks')).toBe('tasks');
    expect(toRecentSearchScope('all')).toBe('all');

    expect(fromRecentSearchScope('mail')).toBe('email');
    expect(fromRecentSearchScope('contacts')).toBe('contacts');
    expect(fromRecentSearchScope('calendar')).toBe('calendar');
    expect(fromRecentSearchScope('tasks')).toBe('tasks');
    expect(fromRecentSearchScope('all')).toBe('all');
    expect(fromRecentSearchScope('notes')).toBe('notes');
    expect(fromRecentSearchScope('drive')).toBe('drive');
  });

  it('composes online Email queries with typed operators and filter chips without duplicating operators', () => {
    expect(
      buildOnlineMailQuery('invoice from:alice@example.com', {
        unread: true,
        starred: true,
        hasAttachment: true,
      }),
    ).toBe('invoice from:alice@example.com is:unread is:flagged has:attachments');

    // Deduplicates operators already typed by the user (including has:attachment alias)
    expect(
      buildOnlineMailQuery('from:alice is:unread has:attachment quarterly', {
        unread: true,
        starred: false,
        hasAttachment: true,
      }),
    ).toBe('from:alice is:unread has:attachment quarterly');

    // Allows filter-only Email queries with no free text
    expect(
      buildOnlineMailQuery('   ', {
        unread: true,
        starred: false,
        hasAttachment: false,
      }),
    ).toBe('is:unread');
  });

  it('parses offline Email typed operators cleanly alongside filter chip flags', () => {
    const parsed = parseOfflineMailQuery('from:alice@example.com is:unread is:flagged has:attachment budget', {
      unread: false,
      starred: false,
      hasAttachment: false,
    });
    expect(parsed).toEqual({
      textQuery: 'alice@example.com budget',
      unreadOnly: true,
      starredOnly: true,
      hasAttachmentsOnly: true,
      fromFilter: 'alice@example.com',
    });

    const chipOnly = parseOfflineMailQuery('receipt', {
      unread: true,
      starred: true,
      hasAttachment: true,
    });
    expect(chipOnly).toEqual({
      textQuery: 'receipt',
      unreadOnly: true,
      starredOnly: true,
      hasAttachmentsOnly: true,
      fromFilter: null,
    });
  });

  it('resolves all Calendar date range presets (Any time, Today, This week, Next 30 days, Past 30 days, Custom) with 93-day validation', () => {
    // 2026-12-17 is a Thursday
    const today = '2026-12-17';

    expect(resolveCalendarDateRange(EMPTY_CALENDAR_FILTERS, today)).toEqual({
      range: null,
      error: null,
    });

    expect(
      resolveCalendarDateRange({ ...EMPTY_CALENDAR_FILTERS, dateRange: 'today' }, today),
    ).toEqual({
      range: { start: '2026-12-17', end: '2026-12-18' },
      error: null,
    });

    // ISO week containing Thursday 2026-12-17: Mon 2026-12-14 through Sun 2026-12-20 (exclusive end Mon 2026-12-21)
    expect(
      resolveCalendarDateRange({ ...EMPTY_CALENDAR_FILTERS, dateRange: 'this_week' }, today),
    ).toEqual({
      range: { start: '2026-12-14', end: '2026-12-21' },
      error: null,
    });

    expect(
      resolveCalendarDateRange({ ...EMPTY_CALENDAR_FILTERS, dateRange: 'next_30_days' }, today),
    ).toEqual({
      range: { start: '2026-12-17', end: '2027-01-16' },
      error: null,
    });

    expect(
      resolveCalendarDateRange({ ...EMPTY_CALENDAR_FILTERS, dateRange: 'past_30_days' }, today),
    ).toEqual({
      range: { start: '2026-11-18', end: '2026-12-18' },
      error: null,
    });

    // Custom valid range (inclusive customEnd -> exclusive end + 1 day)
    expect(
      resolveCalendarDateRange(
        {
          ...EMPTY_CALENDAR_FILTERS,
          dateRange: 'custom',
          customStart: '2026-12-01',
          customEnd: '2026-12-31',
        },
        today,
      ),
    ).toEqual({
      range: { start: '2026-12-01', end: '2027-01-01' },
      error: null,
    });

    // Custom exact 93-day window succeeds
    expect(
      resolveCalendarDateRange(
        {
          ...EMPTY_CALENDAR_FILTERS,
          dateRange: 'custom',
          customStart: '2026-01-01',
          customEnd: '2026-04-03',
        },
        today,
      ),
    ).toEqual({
      range: { start: '2026-01-01', end: '2026-04-04' },
      error: null,
    });

    // Custom > 93 days rejected
    expect(
      resolveCalendarDateRange(
        {
          ...EMPTY_CALENDAR_FILTERS,
          dateRange: 'custom',
          customStart: '2026-01-01',
          customEnd: '2026-04-05',
        },
        today,
      ).error,
    ).toMatch(/93 days/i);

    // Custom inverted range rejected
    expect(
      resolveCalendarDateRange(
        {
          ...EMPTY_CALENDAR_FILTERS,
          dateRange: 'custom',
          customStart: '2026-12-20',
          customEnd: '2026-12-10',
        },
        today,
      ).error,
    ).toMatch(/on or after/i);

    // Custom partial range rejected
    expect(
      resolveCalendarDateRange(
        {
          ...EMPTY_CALENDAR_FILTERS,
          dateRange: 'custom',
          customStart: '2026-12-01',
          customEnd: '',
        },
        today,
      ).error,
    ).toMatch(/both/i);
  });

  it('composes online Tasks queries across all 9 filter chips, enforces Open/Done and Due today/Overdue exclusivity, and preserves #tag', () => {
    const toggledOpen = toggleTasksFilter(EMPTY_TASKS_FILTERS, 'open');
    expect(toggledOpen.open).toBe(true);
    const toggledDone = toggleTasksFilter(toggledOpen, 'done');
    expect(toggledDone.done).toBe(true);
    expect(toggledDone.open).toBe(false);

    const toggledDueToday = toggleTasksFilter(EMPTY_TASKS_FILTERS, 'dueToday');
    const toggledOverdue = toggleTasksFilter(toggledDueToday, 'overdue');
    expect(toggledOverdue.overdue).toBe(true);
    expect(toggledOverdue.dueToday).toBe(false);

    // Archive and Trash can coexist (server ORs them)
    const archiveAndTrash = toggleTasksFilter(
      toggleTasksFilter(EMPTY_TASKS_FILTERS, 'archive'),
      'trash',
    );
    expect(archiveAndTrash.archive).toBe(true);
    expect(archiveAndTrash.trash).toBe(true);

    expect(
      buildOnlineTasksQuery('#release launch', {
        ...EMPTY_TASKS_FILTERS,
        dueToday: true,
        highPriority: true,
        open: true,
        blocked: true,
        recurring: true,
      }),
    ).toBe('#release launch due:today priority:high is:open is:blocked is:recurring');

    expect(
      buildOnlineTasksQuery('   ', {
        ...EMPTY_TASKS_FILTERS,
        overdue: true,
        done: true,
        archive: true,
        trash: true,
      }),
    ).toBe('due:overdue is:done in:archive in:trash');

    // Deduplicates typed operators
    expect(
      buildOnlineTasksQuery('due:today priority:high ship', {
        ...EMPTY_TASKS_FILTERS,
        dueToday: true,
        highPriority: true,
        blocked: true,
      }),
    ).toBe('due:today priority:high ship is:blocked');
  });

  it('parses offline Tasks queries including all operators, #tag shorthand, and chip state', () => {
    const parsed = parseOfflineTasksQuery(
      '#work/q2 tag:urgent due:overdue priority:high is:blocked is:recurring in:archive invoice',
      EMPTY_TASKS_FILTERS,
    );
    expect(parsed).toEqual({
      textQuery: 'invoice',
      dueToday: false,
      overdue: true,
      highPriority: true,
      priority: 'high',
      openOnly: false,
      doneOnly: false,
      blockedOnly: true,
      recurringOnly: true,
      inArchive: true,
      inTrash: false,
      tags: ['work/q2', 'urgent'],
    });

    const chipOnly = parseOfflineTasksQuery('  ', {
      ...EMPTY_TASKS_FILTERS,
      dueToday: true,
      open: true,
      trash: true,
    });
    expect(chipOnly).toEqual({
      textQuery: '',
      dueToday: true,
      overdue: false,
      highPriority: false,
      priority: undefined,
      openOnly: true,
      doneOnly: false,
      blockedOnly: false,
      recurringOnly: false,
      inArchive: false,
      inTrash: true,
      tags: [],
    });
  });

  it('determines whether an effective search query is active per scope (including Calendar and Tasks chip-only searches)', () => {
    const today = '2026-12-17';

    expect(
      hasEffectiveSearchQuery('   ', 'all', EMPTY_MAIL_FILTERS, EMPTY_CALENDAR_FILTERS, EMPTY_TASKS_FILTERS, today),
    ).toBe(false);
    expect(
      hasEffectiveSearchQuery(
        '   ',
        'email',
        { unread: true, starred: false, hasAttachment: false },
        EMPTY_CALENDAR_FILTERS,
        EMPTY_TASKS_FILTERS,
        today,
      ),
    ).toBe(true);
    expect(
      hasEffectiveSearchQuery(
        '   ',
        'calendar',
        EMPTY_MAIL_FILTERS,
        { ...EMPTY_CALENDAR_FILTERS, calendarId: 'cal_work' },
        EMPTY_TASKS_FILTERS,
        today,
      ),
    ).toBe(true);
    expect(
      hasEffectiveSearchQuery(
        '   ',
        'calendar',
        EMPTY_MAIL_FILTERS,
        { ...EMPTY_CALENDAR_FILTERS, dateRange: 'next_30_days' },
        EMPTY_TASKS_FILTERS,
        today,
      ),
    ).toBe(true);
    // Partial/invalid custom date range with empty text is NOT an active query
    expect(
      hasEffectiveSearchQuery(
        '   ',
        'calendar',
        EMPTY_MAIL_FILTERS,
        { ...EMPTY_CALENDAR_FILTERS, dateRange: 'custom', customStart: '2026-12-01', customEnd: '' },
        EMPTY_TASKS_FILTERS,
        today,
      ),
    ).toBe(false);
    expect(
      hasEffectiveSearchQuery(
        '   ',
        'tasks',
        EMPTY_MAIL_FILTERS,
        EMPTY_CALENDAR_FILTERS,
        { ...EMPTY_TASKS_FILTERS, overdue: true },
        today,
      ),
    ).toBe(true);
    expect(
      hasEffectiveSearchQuery(
        'maya',
        'contacts',
        EMPTY_MAIL_FILTERS,
        EMPTY_CALENDAR_FILTERS,
        EMPTY_TASKS_FILTERS,
        today,
      ),
    ).toBe(true);
  });

  it('runs parallel online unified search via Promise.allSettled, survives per-App errors resiliently, and passes #tag cleanly', async () => {
    const calledUrls: string[] = [];
    const apiClient = {
      GET: jest.fn(async (url: string, opts?: { params?: { query?: Record<string, unknown> } }) => {
        calledUrls.push(url);
        if (url === '/api/v1/mail/search') {
          return {
            data: {
              items: [
                {
                  id: 'msg_1',
                  thread_id: 'thr_1',
                  account_id: 'acc_1',
                  folder_id: 'mfl_1',
                  folder_name: 'Inbox',
                  folder_role: 'inbox',
                  subject: 'Release notes',
                  from: { name: 'Maya', address: 'maya@example.test' },
                  snippet: 'Tag #release',
                  sort_at: '2026-12-19T10:00:00Z',
                  is_read: true,
                  is_flagged: false,
                  has_attachments: false,
                },
              ],
              has_more: false,
              next_cursor: null,
              total_count: 1,
            },
            response: new Response(null, { status: 200 }),
          };
        }
        if (url === '/api/v1/contacts/search') {
          throw new Error('Contacts backend timeout');
        }
        if (url === '/api/v1/calendar/search') {
          expect(opts?.params?.query?.q).toBe('#release');
          return {
            data: {
              items: [
                {
                  id: 'evt_1',
                  calendar_id: 'cal_work',
                  calendar: 'Work',
                  start: '2026-12-20T15:00:00Z',
                  summary_highlight: { text: 'Release Kickoff #release', spans: [{ start: 16, end: 24 }] },
                },
              ],
              has_more: false,
              next_cursor: null,
              incomplete: false,
            },
            response: new Response(null, { status: 200 }),
          };
        }
        if (url === '/api/v1/tasks/search') {
          expect(String(opts?.params?.query?.q ?? '')).toContain('#release');
          return {
            data: {
              items: [
                {
                  id: 'tsk_1',
                  task_number: 12,
                  ref: 'T-12',
                  column_id: 'col_inbox',
                  column_name: 'Inbox',
                  title: 'Ship mobile search',
                  title_highlight: { text: 'Ship mobile search', spans: [] },
                  start_date: '2026-12-19',
                  priority: 'high',
                  has_recurrence: false,
                  is_done: false,
                  tags: ['release'],
                },
              ],
              has_more: false,
              next_cursor: null,
              total_count: 1,
            },
            response: new Response(null, { status: 200 }),
          };
        }
        return { data: { items: [] }, response: new Response(null, { status: 200 }) };
      }),
    } as unknown as OutpostApiClient;

    const result = await searchOnlineUnified(apiClient, {
      scope: 'all',
      rawQuery: '#release',
      timezone: 'America/Los_Angeles',
      today: '2026-12-17',
      mailFilters: EMPTY_MAIL_FILTERS,
      contactsFilters: { addressBookId: null, groupId: null },
      calendarFilters: EMPTY_CALENDAR_FILTERS,
      tasksFilters: EMPTY_TASKS_FILTERS,
    });

    expect(calledUrls.sort()).toEqual([
      '/api/v1/calendar/search',
      '/api/v1/contacts/search',
      '/api/v1/drive/search',
      '/api/v1/mail/search',
      '/api/v1/notes/search',
      '/api/v1/tasks/search',
    ]);
    expect(result.mail.items).toHaveLength(1);
    expect(result.calendar.items).toHaveLength(1);
    expect(result.tasks.items).toHaveLength(1);
    expect(result.contacts.items).toEqual([]);
    expect(result.errors.contacts).toBeTruthy();
    expect(result.errors.email).toBeUndefined();
    expect(result.errors.calendar).toBeUndefined();
    expect(result.errors.tasks).toBeUndefined();
    expect(result.tasks.items[0]?.taskNumber).toBe(12);
    expect(result.tasks.items[0]?.startDate).toBe('2026-12-19');

    // SF2 + N13: When `is:blocked` is active (chip or typed operator), online task hits preserve
    // server `task_number`, `start_date`, and set `isBlocked: true` without fabricating description.
    const directNormalized = normalizeOnlineTaskHit(
      {
        id: 'tsk_99',
        task_number: 99,
        ref: 'T-99',
        column_id: 'col_inbox',
        column_name: 'Inbox',
        title: 'Waiting on vendor',
        title_highlight: { text: 'Waiting on vendor', spans: [] },
        excerpt: { text: 'Snippet text must never become description', spans: [] },
        start_date: '2026-12-20',
        priority: 'high',
        has_recurrence: false,
        is_done: false,
        tags: ['vendor'],
      },
      { impliedBlocked: true },
    );
    expect(directNormalized.taskNumber).toBe(99);
    expect(directNormalized.startDate).toBe('2026-12-20');
    expect(directNormalized.isBlocked).toBe(true);
    expect(directNormalized.description).toBeUndefined();

    const blockedSearch = await searchOnlineUnified(apiClient, {
      scope: 'tasks',
      rawQuery: '#release',
      timezone: 'America/Los_Angeles',
      today: '2026-12-17',
      mailFilters: EMPTY_MAIL_FILTERS,
      contactsFilters: { addressBookId: null, groupId: null },
      calendarFilters: EMPTY_CALENDAR_FILTERS,
      tasksFilters: { ...EMPTY_TASKS_FILTERS, blocked: true },
    });
    expect(blockedSearch.tasks.items[0]?.isBlocked).toBe(true);
  });

  it('atomically hydrates online Calendar & Tasks hits into cache.db FTS5 without clobbering richer cached items or writing search excerpts into description', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-search-hydrate-'));
    const opened = await openCacheDatabase({
      driver: createNodeSqliteDriver(),
      dbPath: path.join(tempDir, 'cache.db'),
    });

    try {
      // Seed one rich existing Calendar event and one rich existing Task
      await upsertCalendarSearchItems(opened.store, [
        {
          eventId: 'evt_existing',
          calendarId: 'cal_work',
          calendarName: 'Work',
          summary: 'Design Sync',
          location: 'Room 404',
          description: 'Bring prototypes',
          start: '2026-12-20T10:00:00Z',
        },
      ]);
      await upsertTaskSearchItems(opened.store, [
        {
          taskId: 'tsk_existing',
          taskNumber: 10,
          ref: 'T-10',
          columnId: 'col_inbox',
          columnName: 'Inbox',
          title: 'Audit icons',
          description: 'Full markdown notes that must survive hydration',
          priority: 'high',
          isBlocked: true,
          waitingOn: ['Design team'],
          tags: ['design'],
        },
      ]);

      // Hydrate mixed existing + new online hits
      await hydrateOnlineSearchHitsIntoCache(opened.store, {
        calendarHits: [
          {
            eventId: 'evt_existing',
            recurrenceId: '',
            calendarId: 'cal_work',
            calendarName: 'Work',
            summary: 'Design Sync',
            start: '2026-12-20T10:00:00Z',
            recurring: false,
            trashed: false,
            source: 'online',
          },
          {
            eventId: 'evt_new',
            recurrenceId: '',
            calendarId: 'cal_personal',
            calendarName: 'Personal',
            summary: 'Quarterly Summit',
            start: '2026-12-22T15:00:00Z',
            recurring: false,
            trashed: false,
            source: 'online',
          },
        ],
        taskHits: [
          {
            taskId: 'tsk_existing',
            taskNumber: 10,
            ref: 'T-10',
            columnId: 'col_inbox',
            columnName: 'Inbox',
            title: 'Audit icons',
            priority: 'high',
            hasRecurrence: false,
            isDone: false,
            isBlocked: false,
            tags: ['design'],
            source: 'online',
          },
          {
            taskId: 'tsk_new',
            taskNumber: 42,
            ref: 'T-42',
            columnId: 'col_inbox',
            columnName: 'Inbox',
            title: 'Hydrated Sprint Task',
            excerptHighlight: { text: 'Transient snippet must not be stored as description', spans: [] },
            startDate: '2026-12-18',
            priority: 'medium',
            hasRecurrence: true,
            isDone: false,
            isBlocked: true,
            tags: ['sprint'],
            source: 'online',
          },
        ],
      });

      // Existing rich rows kept their location/description/isBlocked
      const existingCal = await searchCalendarOffline(opened.store, 'Room 404');
      expect(existingCal).toHaveLength(1);
      expect(existingCal[0]?.eventId).toBe('evt_existing');

      const existingRichTask = await searchTasksOffline(opened.store, 'survive hydration', {
        blockedOnly: true,
      });
      expect(existingRichTask).toHaveLength(1);
      expect(existingRichTask[0]?.taskId).toBe('tsk_existing');

      // New hits are now searchable offline in FTS5, preserve startDate & isBlocked, and keep description empty (never excerpt)!
      const newCal = await searchCalendarOffline(opened.store, 'Quarterly Summit');
      expect(newCal).toHaveLength(1);
      expect(newCal[0]?.eventId).toBe('evt_new');

      const newTask = await searchTasksOffline(opened.store, 'Hydrated Sprint', {
        recurringOnly: true,
        blockedOnly: true,
      });
      expect(newTask).toHaveLength(1);
      expect(newTask[0]?.taskId).toBe('tsk_new');
      expect(newTask[0]?.description).toBe('');
      expect(newTask[0]?.startDate).toBe('2026-12-18');
      expect(newTask[0]?.isBlocked).toBe(true);

      // N7: listCachedSearchCalendars reads distinct cached calendars from cache.db for offline picker
      const cachedCalendars = await listCachedSearchCalendars(opened.store);
      expect(cachedCalendars.map((c) => `${c.id}:${c.name}`)).toEqual([
        'cal_personal:Personal',
        'cal_work:Work',
      ]);
    } finally {
      await opened.store.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('builds phone overlay link targets for Calendar events and Tasks with id, uid, recurrenceId, date, and ref', () => {
    const calTarget = buildCalendarEventOverlayTarget({
      eventId: 'evt_9',
      calendarId: 'cal_work',
      summary: 'Weekly Sync',
      recurrenceId: '2026-12-20T09:00:00Z',
      start: '2026-12-20T09:00:00Z',
      uid: 'sync-9@example.test',
    });
    expect(calTarget).toEqual({
      kind: 'calendar-event',
      appId: 'calendar',
      id: 'evt_9',
      label: 'Weekly Sync',
      calendarId: 'cal_work',
      uid: 'sync-9@example.test',
      occurrence: '2026-12-20T09:00:00Z',
      date: '2026-12-20',
      canonicalPath:
        '/calendar/events/evt_9?uid=sync-9%40example.test&occ=2026-12-20T09%3A00%3A00Z&date=2026-12-20',
    });

    const taskTarget = buildTaskOverlayTarget({
      taskId: 'tsk_42',
      ref: 'T-42',
      title: 'Ship Wave 2',
      archivedAt: '2026-12-10T00:00:00Z',
    });
    expect(taskTarget).toEqual({
      kind: 'task',
      appId: 'tasks',
      id: 'T-42',
      label: 'Ship Wave 2',
      view: 'archive',
      canonicalPath: '/tasks/T-42',
    });
  });

  it('splits HighlightedText by Unicode code points safely (including emojis and empty/out-of-bounds spans)', () => {
    expect(splitHighlightedText(null)).toEqual([]);
    expect(
      splitHighlightedText({ text: 'Semantic match with no spans', spans: [] }),
    ).toEqual([{ text: 'Semantic match with no spans', highlighted: false }]);

    // Emoji "🎉" is 2 UTF-16 code units but 1 Unicode code point (offset 0..1)
    expect(
      splitHighlightedText({
        text: '🎉 Invoice Q4',
        spans: [
          { start: 2, end: 9 },
          { start: 10, end: 99 },
        ],
      }),
    ).toEqual([
      { text: '🎉 ', highlighted: false },
      { text: 'Invoice', highlighted: true },
      { text: ' ', highlighted: false },
      { text: 'Q4', highlighted: true },
    ]);
  });

  it('formats POST /api/v1/mail/search/remote summaries and per-account problem messages', () => {
    const emptyResult: MailRemoteSearchResult = {
      accounts: [{ account_id: 'acc_1', account_name: 'Work', matched: 0, hydrated: 0, status: 'searched' }],
      matched: 0,
      hydrated: 0,
      already_local: 0,
      limit: 50,
      limited: false,
    };
    expect(formatRemoteSearchSummary(emptyResult)).toEqual({
      summary: 'Nothing else on the server matches this search.',
      problems: [],
    });

    const limitedHydrated: MailRemoteSearchResult = {
      accounts: [
        { account_id: 'acc_1', account_name: 'Work', matched: 62, hydrated: 50, status: 'searched' },
        { account_id: 'acc_2', account_name: 'Personal', matched: 0, hydrated: 0, status: 'auth_failed' },
        { account_id: 'acc_3', account_name: 'Legacy', matched: 0, hydrated: 0, status: 'charset_unsupported' },
      ],
      matched: 62,
      hydrated: 50,
      already_local: 0,
      limit: 50,
      limited: true,
    };
    const formatted = formatRemoteSearchSummary(limitedHydrated);
    expect(formatted.summary).toContain('The server found 62 matches.');
    expect(formatted.summary).toContain('Downloaded 50 older messages into Outpost.');
    expect(formatted.summary).toContain('at most 50');
    expect(formatted.problems).toEqual([
      {
        id: 'acc_2',
        text: 'Personal: sign-in failed. Reconnect the account in Settings.',
      },
      {
        id: 'acc_3',
        text: 'Legacy: this server can only search English letters and numbers.',
      },
    ]);
  });
});
