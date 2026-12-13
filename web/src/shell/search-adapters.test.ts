import { describe, expect, it, vi } from 'vitest';
import { APIError } from '../api/result';
import { createCalendarSearchAdapter, calendarSearchAdapter } from '../calendar/search-adapter';
import { validateCalendarSearch } from '../calendar/dates';
import { createContactsSearchAdapter, contactsSearchAdapter } from '../contacts/search-adapter';
import { validateContactSearch } from '../contacts/search-query';
import { createDriveSearchAdapter, driveSearchAdapter } from '../drive/search-adapter';
import { validateDriveSearch } from '../drive/search-query';
import { createMailSearchAdapter, mailSearchAdapter } from '../mail/search-adapter';
import { validateMailSearch } from '../mail/search-query';
import { createNotesSearchAdapter, notesSearchAdapter } from '../notes/search-adapter';
import { validateNoteSearch } from '../notes/search-query';
import { createTasksSearchAdapter, tasksSearchAdapter } from './tasks-search-adapter';
import {
  focusFirstSearchResult,
  registerSearchFocusFirstResult,
  type SearchNavigationDescriptor,
} from './search-adapter';
import {
  enabledSearchPillars,
  getPillarSearchAdapter,
  pillarResultGroupOrder,
  pillarSearchAdapters,
} from './search-adapters';

function resolveSearch<TSearch extends object>(
  descriptor: SearchNavigationDescriptor<TSearch>,
  previous: Record<string, unknown> = {},
): TSearch | undefined {
  if (typeof descriptor.search === 'function') {
    return descriptor.search(previous);
  }
  return descriptor.search;
}

describe('Pillar search adapter registry & focus-first-result', () => {
  it('exposes all six Pillars with single-source validators, Rail chip order, and Tasks last in default results', () => {
    expect(pillarSearchAdapters.map((a) => a.pillar)).toEqual([
      'mail', 'calendar', 'contacts', 'tasks', 'drive', 'notes',
    ]);
    expect(pillarResultGroupOrder).toEqual([
      'mail', 'notes', 'drive', 'contacts', 'calendar', 'tasks',
    ]);
    expect(getPillarSearchAdapter('mail').validateSearch).toBe(validateMailSearch);
    expect(getPillarSearchAdapter('drive').validateSearch).toBe(validateDriveSearch);
    expect(getPillarSearchAdapter('notes').validateSearch).toBe(validateNoteSearch);
    expect(getPillarSearchAdapter('calendar').validateSearch).toBe(validateCalendarSearch);
    expect(getPillarSearchAdapter('contacts').validateSearch).toBe(validateContactSearch);
    expect(getPillarSearchAdapter('tasks')).toBe(tasksSearchAdapter);

    expect(enabledSearchPillars(undefined)).toEqual(['tasks']);
    expect(enabledSearchPillars({ features: { calendar: false, contacts: false } })).toEqual(['tasks']);
    expect(enabledSearchPillars({ features: { drive: true, calendar: false, contacts: false } })).toEqual(['tasks', 'drive', 'notes']);
    expect(enabledSearchPillars({
      features: { mail: true, drive: true, contacts: true, calendar: true },
    })).toEqual(['mail', 'calendar', 'contacts', 'tasks', 'drive', 'notes']);
  });

  it('registers and invokes focusFirstResult callbacks with identity-guarded cleanup', () => {
    expect(focusFirstSearchResult('calendar')).toBe(false);
    expect(calendarSearchAdapter.focusFirstResult?.()).toBe(false);

    const first = vi.fn(() => true);
    const second = vi.fn(() => false);
    const disposeFirst = registerSearchFocusFirstResult('calendar', first);
    expect(calendarSearchAdapter.focusFirstResult?.()).toBe(true);
    expect(first).toHaveBeenCalledTimes(1);

    // A newer registration takes precedence, and unmounting it falls back to any earlier mounted handler.
    const disposeSecond = registerSearchFocusFirstResult('calendar', second);
    expect(calendarSearchAdapter.focusFirstResult?.()).toBe(false);
    expect(second).toHaveBeenCalledTimes(1);

    disposeSecond();
    expect(calendarSearchAdapter.focusFirstResult?.()).toBe(true);
    expect(first).toHaveBeenCalledTimes(2);

    // An older cleanup cannot clobber a newer handler (StrictMode-safe).
    const third = vi.fn(() => false);
    const disposeThird = registerSearchFocusFirstResult('calendar', third);
    disposeFirst();
    expect(calendarSearchAdapter.focusFirstResult?.()).toBe(false);
    expect(third).toHaveBeenCalledTimes(1);

    disposeThird();
    expect(focusFirstSearchResult('calendar')).toBe(false);
  });
});

describe('mailSearchAdapter', () => {
  it('validates search params, exposes full query text, and detects filter-only results', () => {
    expect(mailSearchAdapter.label).toBe('Mail');
    expect(mailSearchAdapter.formatError(new Error('boom'))).toBe('Could not search Mail.');
    expect(mailSearchAdapter.validateSearch({
      q: 'permit is:unread',
      message: 'msg_12345678-1234-1234-1234-1234567890ab',
      view: 'message',
    })).toEqual({
      q: 'permit is:unread',
      message: 'msg_12345678-1234-1234-1234-1234567890ab',
      view: 'message',
    });
    expect(mailSearchAdapter.validateSearch({ message: 'bad', view: 'other' })).toEqual({
      q: undefined,
      message: undefined,
      view: undefined,
    });

    expect(mailSearchAdapter.extractQuery({ q: 'permit is:unread' })).toBe('permit is:unread');
    expect(mailSearchAdapter.extractQuery({ q: 'is:unread has:attachment' })).toBe('is:unread has:attachment');
    expect(mailSearchAdapter.extractQuery({ q: 'is:unread has:attachments' })).toBe('is:unread has:attachments');
    expect(mailSearchAdapter.isResultsOpen({ q: 'is:unread' })).toBe(true);
    expect(mailSearchAdapter.isResultsOpen({ q: '   ' })).toBe(false);
    expect(mailSearchAdapter.isResultsOpen({})).toBe(false);
  });

  it('passes composed header queries directly on same-Pillar, cross-Pillar, and clear navigation', () => {
    const samePlan = mailSearchAdapter.buildResultsNavigation({
      rawQuery: 'is:unread has:attachments invoice',
      samePillar: true,
      replace: true,
      currentSearch: { q: 'old is:unread', view: 'mailboxes' },
    });
    expect(samePlan.inputValue).toBe('is:unread has:attachments invoice');
    expect(samePlan.expectedUrlQuery).toBe('is:unread has:attachments invoice');
    expect(samePlan.keepPhoneOpen).toBe(true);
    expect(resolveSearch(samePlan.navigation, { q: 'old is:unread', view: 'mailboxes' })).toEqual({
      q: 'is:unread has:attachments invoice',
      message: undefined,
      view: 'mailboxes',
    });

    const emptyRefine = mailSearchAdapter.buildResultsNavigation({
      rawQuery: '   ',
      samePillar: true,
      replace: true,
      currentSearch: { q: 'old is:unread in:anywhere' },
    });
    expect(resolveSearch(emptyRefine.navigation, { q: 'old is:unread in:anywhere' })).toEqual({
      q: undefined,
      message: undefined,
      view: undefined,
    });
    expect(emptyRefine.keepPhoneOpen).toBe(false);

    const crossPlan = mailSearchAdapter.buildResultsNavigation({
      rawQuery: 'invoice',
      samePillar: false,
      replace: false,
      currentSearch: { q: 'ignored is:unread' },
    });
    expect(resolveSearch(crossPlan.navigation, { view: 'message' })).toEqual({ q: 'invoice' });

    const clearNav = mailSearchAdapter.buildClearNavigation({
      currentSearch: { q: 'invoice is:flagged in:anywhere' },
    });
    expect(resolveSearch(clearNav, { q: 'invoice is:flagged in:anywhere', view: 'mailboxes' })).toEqual({
      q: undefined,
      message: undefined,
      view: 'mailboxes',
    });
  });

  it('maps message and draft hits and invokes openDraft for drf_ hits', () => {
    const openDraft = vi.fn(() => Promise.resolve());
    const navigate = vi.fn();
    const adapter = createMailSearchAdapter({ openDraft });

    const entries = adapter.mapHits([
      {
        id: 'msg_1',
        account_id: 'acc_1',
        etag: 'e1',
        folder_id: 'fld_1',
        folder_name: 'Inbox',
        folder_role: 'inbox',
        from: { name: 'Samira Chen', address: 'samira@example.test' },
        has_attachments: false,
        has_html: false,
        is_answered: false,
        is_draft: false,
        is_flagged: false,
        is_pinned: false,
        is_read: false,
        received_at: '2026-12-01T10:00:00Z',
        size_bytes: 512,
        snippet: '',
        sort_at: '2026-12-01T10:00:00Z',
        subject: 'Beacon invoice',
        subject_highlight: { text: 'Beacon invoice', spans: [{ start: 0, end: 6 }] },
        thread_id: 'thr_1',
        to: null,
        uid: 1,
      },
      {
        id: 'drf_42',
        account_id: 'acc_1',
        etag: 'e2',
        folder_id: 'fld_2',
        folder_name: 'Drafts',
        folder_role: 'drafts',
        has_attachments: false,
        has_html: false,
        is_answered: false,
        is_draft: true,
        is_flagged: false,
        is_pinned: false,
        is_read: true,
        received_at: '2026-12-01T11:00:00Z',
        size_bytes: 256,
        snippet: '',
        sort_at: '2026-12-01T11:00:00Z',
        subject: '',
        subject_highlight: { text: '', spans: [] },
        thread_id: 'thr_2',
        to: null,
        uid: 2,
      },
    ], {
      query: 'beacon',
      limit: 5,
      browserTimezone: 'UTC',
      navigate,
    });

    expect(entries).toHaveLength(2);
    expect(entries[0]!.label).toBe('Beacon invoice');
    expect(entries[0]!.path).toBe('Samira Chen · Inbox');
    entries[0]!.run();
    expect(navigate).toHaveBeenLastCalledWith({ to: '/mail', search: { q: 'beacon', message: 'msg_1' } });

    expect(entries[1]!.label).toBe('(No subject)');
    entries[1]!.run();
    expect(navigate).toHaveBeenLastCalledWith({ to: '/mail' });
    expect(openDraft).toHaveBeenCalledWith('drf_42');
  });
});

describe('driveSearchAdapter', () => {
  it('validates Drive URL params as single source of truth and ignores file/preview overlays', () => {
    expect(validateDriveSearch({
      folder: 'fld_1',
      view: 'recent',
      select: 'itm_1',
      q: 'beacon',
      type: 'pdf',
      scope: 'folder',
      hidden: 'true',
      sort: 'newest',
    })).toEqual({
      folder: 'fld_1',
      select: 'itm_1',
      q: 'beacon',
      type: 'pdf',
      scope: 'folder',
      hidden: true,
      sort: 'newest',
    });

    // `file` short-circuits and drops search/view/hidden params.
    expect(validateDriveSearch({ folder: 'fld_1', file: 'itm_1', q: 'beacon', hidden: true })).toEqual({
      folder: 'fld_1',
      file: 'itm_1',
    });
    // `preview` keeps `folder` and `hidden`, drops `q` and `view`.
    expect(validateDriveSearch({ folder: 'fld_1', preview: 'itm_2', hidden: true, q: 'beacon' })).toEqual({
      folder: 'fld_1',
      hidden: true,
      preview: 'itm_2',
    });
    // `scope: 'trash'` is dropped when already in `view: 'trash'`; `scope: 'folder'` needs `folder`.
    expect(validateDriveSearch({ view: 'trash', scope: 'trash' })).toEqual({ view: 'trash' });
    expect(validateDriveSearch({ scope: 'folder', sort: 'invalid' })).toEqual({});

    expect(driveSearchAdapter.extractQuery({ q: 'quarterly' })).toBe('quarterly');
    expect(driveSearchAdapter.extractQuery({ q: 'quarterly', preview: 'itm_1' })).toBe('');
    expect(driveSearchAdapter.extractQuery({ q: 'quarterly', file: 'itm_1' })).toBe('');
    expect(driveSearchAdapter.isResultsOpen({ type: 'pdf' })).toBe(true);
    expect(driveSearchAdapter.isResultsOpen({ tags: ['project'] })).toBe(true);
    expect(driveSearchAdapter.isResultsOpen({ hidden: true })).toBe(true);
    expect(driveSearchAdapter.isResultsOpen({ preview: 'itm_1', hidden: true })).toBe(false);
    expect(validateDriveSearch({ tags: ['#Project', 'work/q2'], tag: 'legacy' })).toEqual({
      tags: ['project', 'work/q2', 'legacy'],
    });
  });

  it('builds same-Pillar, cross-Pillar, and clear navigation descriptors cleanly', () => {
    const samePlan = driveSearchAdapter.buildResultsNavigation({
      rawQuery: 'beacon',
      samePillar: true,
      replace: true,
      currentSearch: {},
    });
    expect(resolveSearch(samePlan.navigation, {
      folder: 'fld_1', tags: ['project'], type: 'pdf', scope: 'folder', hidden: true, sort: 'name',
    })).toEqual({
      folder: 'fld_1',
      view: undefined,
      tags: ['project'],
      type: 'pdf',
      scope: 'folder',
      hidden: true,
      sort: 'name',
      q: 'beacon',
    });
    // Hidden flag belonging to a preview overlay is not carried into search.
    expect(resolveSearch(samePlan.navigation, {
      folder: 'fld_1', preview: 'itm_1', hidden: true,
    })).toEqual({
      folder: 'fld_1',
      view: undefined,
      type: undefined,
      scope: undefined,
      hidden: undefined,
      sort: undefined,
      q: 'beacon',
    });

    const clearNav = driveSearchAdapter.buildClearNavigation({ currentSearch: {} });
    expect(resolveSearch(clearNav, {
      folder: 'fld_1', q: 'beacon', type: 'pdf', hidden: true, sort: 'name',
    })).toEqual({ folder: 'fld_1', view: undefined });
  });

  it('doubles limit with Notes, deduplicates Note IDs, detects noteFolders supplemental query, and routes hits', () => {
    const adapter = createDriveSearchAdapter();
    expect(adapter.queryLimit?.(5, ['drive', 'notes'])).toBe(10);
    expect(adapter.queryLimit?.(5, ['drive'])).toBe(5);

    const indexingErr = new APIError(503, 'drive_indexing', 'Indexing');
    expect(adapter.formatError(indexingErr)).toBe('Indexing Drive…');
    expect(adapter.refetchInterval?.(indexingErr)).toBe(1000);
    expect(adapter.formatError(new Error('boom'))).toBe('Could not search Drive.');
    expect(adapter.refetchInterval?.(new Error('boom'))).toBe(false);

    const baseHit = {
      hidden: false,
      in_trash: false,
      media_category: 'document',
      mime_type: 'text/markdown',
      modified_at: '2026-12-01T00:00:00Z',
      parent_id: 'fld_notes',
      path_highlight: { text: 'Notes/Guide.md', spans: [] },
      size_bytes: 120,
      starred: false,
    };
    const hits = [
      { ...baseHit, id: 'note_dup', kind: 'file' as const, name: 'Dup.md', path: 'Notes/Dup.md', name_highlight: { text: 'Dup.md', spans: [] } },
      { ...baseHit, id: 'md_in_notes', kind: 'file' as const, name: 'Guide.md', path: 'Notes/Guide.md', name_highlight: { text: 'Guide.md', spans: [] }, tags: ['project', 'docs'] },
      { ...baseHit, id: 'md_outside', kind: 'file' as const, name: 'Readme.md', path: 'Docs/Readme.md', parent_id: 'fld_docs', name_highlight: { text: 'Readme.md', spans: [] }, tags: [] },
      { ...baseHit, id: 'fld_sub', kind: 'folder' as const, name: 'Reports', path: 'Files/Reports', name_highlight: { text: 'Reports', spans: [] } },
      { ...baseHit, id: 'trashed_1', kind: 'file' as const, in_trash: true, name: 'Old.pdf', path: 'Old.pdf', name_highlight: { text: 'Old.pdf', spans: [] } },
      { ...baseHit, id: 'hidden_1', kind: 'file' as const, hidden: true, name: '.env', path: 'Files/.env', parent_id: 'fld_files', name_highlight: { text: '.env', spans: [] } },
    ];

    expect(adapter.supplementalQuery?.({ userID: 'usr_1', hits: [hits[3]!, hits[4]!, hits[5]!] })).toBeNull();
    expect(adapter.supplementalQuery?.({ userID: 'usr_1', hits })?.queryKey).toEqual(['notes', 'usr_1', 'folders']);

    const navigate = vi.fn();
    const entries = adapter.mapHits(hits, {
      query: 'guide',
      limit: 5,
      excludedIds: new Set(['note_dup']),
      supplemental: {
        items: [{ id: 'fld_notes', name: 'Notes', path: 'Notes' }],
        former_folders: [],
        note_counts: [],
        pinned_count: 0,
      },
      browserTimezone: 'UTC',
      navigate,
    });
    expect(entries.map((e) => e.id)).toEqual([
      'drive-md_in_notes',
      'drive-md_outside',
      'drive-fld_sub',
      'drive-trashed_1',
      'drive-hidden_1',
    ]);
    expect(entries[0]!.tags).toEqual(['project', 'docs']);
    expect(entries[1]!.tags).toBeUndefined();

    entries[0]!.run();
    expect(navigate).toHaveBeenLastCalledWith({ to: '/notes/$noteId', params: { noteId: 'md_in_notes' }, search: {} });
    entries[1]!.run();
    expect(navigate).toHaveBeenLastCalledWith({ to: '/drive', search: { folder: 'fld_docs', file: 'md_outside' } });
    entries[2]!.run();
    expect(navigate).toHaveBeenLastCalledWith({ to: '/drive', search: { folder: 'fld_sub' } });
    entries[3]!.run();
    expect(navigate).toHaveBeenLastCalledWith({ to: '/drive', search: { view: 'trash', q: 'guide' } });
    entries[4]!.run();
    expect(navigate).toHaveBeenLastCalledWith({ to: '/drive', search: { folder: 'fld_files', preview: 'hidden_1', hidden: true } });

    // Even when every raw hit was deduped into Notes, Drive keeps See all available.
    expect(adapter.hasMatchesForSeeAll?.([hits[0]!], [])).toBe(true);
    expect(adapter.hasMatchesForSeeAll?.([], [])).toBe(false);
  });
});

describe('notesSearchAdapter', () => {
  it('detects active text/tag/folder search, preserves open note route, and leaves Recently deleted', () => {
    expect(notesSearchAdapter.extractQuery({ q: 'zebra', in: 'fld_1' })).toBe('zebra');
    expect(notesSearchAdapter.isResultsOpen({ tag: 'alpha' })).toBe(true);
    expect(notesSearchAdapter.isResultsOpen({ tags: ['alpha', 'beta'] })).toBe(true);
    expect(notesSearchAdapter.isResultsOpen({ folder: 'fld_1' })).toBe(true);
    expect(notesSearchAdapter.isResultsOpen({ in: 'all' })).toBe(false);

    const samePlan = notesSearchAdapter.buildResultsNavigation({
      rawQuery: 'zebra',
      samePillar: true,
      replace: true,
      currentSearch: {},
      routeParams: { noteId: 'itm_9' },
    });
    expect(samePlan.navigation.to).toBe('/notes/$noteId');
    expect(samePlan.navigation.params).toEqual({ noteId: 'itm_9' });
    expect(resolveSearch(samePlan.navigation, { in: 'deleted', tag: 'alpha' })).toEqual({
      in: undefined,
      tags: ['alpha'],
      q: 'zebra',
    });
    expect(resolveSearch(samePlan.navigation, { tags: ['alpha', 'beta'] })).toEqual({
      in: undefined,
      tags: ['alpha', 'beta'],
      q: 'zebra',
    });

    const crossPlan = notesSearchAdapter.buildResultsNavigation({
      rawQuery: 'zebra',
      samePillar: false,
      replace: false,
      currentSearch: {},
      routeParams: { noteId: 'itm_9' },
    });
    expect(crossPlan.navigation.to).toBe('/notes');
    expect(crossPlan.navigation.params).toBeUndefined();
    expect(resolveSearch(crossPlan.navigation, { tag: 'alpha' })).toEqual({ q: 'zebra' });

    const clearNav = notesSearchAdapter.buildClearNavigation({
      currentSearch: {},
      routeParams: { noteId: 'itm_9' },
    });
    expect(clearNav.to).toBe('/notes/$noteId');
    expect(resolveSearch(clearNav, { q: 'zebra', tag: 'alpha', in: 'fld_1' })).toEqual({ in: 'fld_1' });
  });

  it('maps hits, formats indexing errors, and delegates focusFirstResult', () => {
    const focus = vi.fn(() => true);
    const adapter = createNotesSearchAdapter({ focusFirstResult: focus });
    const navigate = vi.fn();

    const entries = adapter.mapHits([{
      id: 'itm_note_1',
      note_folder_id: 'fld_1',
      path: 'Notes/Roadmap.md',
      path_highlight: { text: 'Notes/Roadmap.md', spans: [] },
      title: 'Roadmap',
      title_highlight: { text: 'Roadmap', spans: [{ start: 0, end: 4 }] },
      tags: ['project', 'work/q2'],
    }], { query: 'road', limit: 5, browserTimezone: 'UTC', navigate });

    expect(adapter.getHitId?.({
      id: 'itm_note_1',
      note_folder_id: 'fld_1',
      path: 'Notes/Roadmap.md',
      path_highlight: { text: 'Notes/Roadmap.md', spans: [] },
      title: 'Roadmap',
      title_highlight: { text: 'Roadmap', spans: [] },
    })).toBe('itm_note_1');
    expect(entries[0]!.id).toBe('note-itm_note_1');
    expect(entries[0]!.tags).toEqual(['project', 'work/q2']);
    entries[0]!.run();
    expect(navigate).toHaveBeenCalledWith({ to: '/notes/$noteId', params: { noteId: 'itm_note_1' }, search: {} });
    expect(adapter.formatError(new APIError(503, 'drive_indexing', 'Indexing'))).toBe('Indexing Notes…');
    expect(adapter.focusFirstResult?.()).toBe(true);
    expect(focus).toHaveBeenCalledTimes(1);
  });
});

describe('calendarSearchAdapter', () => {
  it('validates search params, preserves view/date/event on clear, and projects event dates in timezone', () => {
    expect(calendarSearchAdapter.extractQuery({ q: 'standup', view: 'week' })).toBe('standup');
    expect(calendarSearchAdapter.isResultsOpen({ q: 'standup' })).toBe(true);
    expect(calendarSearchAdapter.isResultsOpen({ view: 'week' })).toBe(false);

    const clearNav = calendarSearchAdapter.buildClearNavigation({ currentSearch: {} });
    expect(resolveSearch(clearNav, {
      q: 'standup',
      view: 'week',
      date: '2026-12-10',
      event: 'evt_1',
      occurrence: '20261210T100000Z',
      occurrenceDate: '2026-12-10',
    })).toEqual({
      view: 'week',
      date: '2026-12-10',
      event: 'evt_1',
      occurrence: '20261210T100000Z',
      occurrenceDate: '2026-12-10',
    });

    const navigate = vi.fn();
    const adapter = createCalendarSearchAdapter();
    const entries = adapter.mapHits([{
      id: 'evt_1',
      calendar_id: 'cal_1',
      calendar: 'Work',
      start: '2026-12-10T02:00:00Z',
      recurrence_id: '20261210T020000Z',
      summary_highlight: { text: '', spans: [] },
    }], {
      query: 'sync',
      limit: 5,
      calendarTimezone: 'America/Los_Angeles',
      browserTimezone: 'UTC',
      navigate,
    });

    expect(entries[0]!.id).toBe('calendar-evt_1/20261210T020000Z');
    expect(entries[0]!.label).toBe('Untitled event');
    expect(entries[0]!.highlight).toBeUndefined();
    entries[0]!.run();
    // 2026-12-10T02:00:00Z projects to 2026-12-09 in America/Los_Angeles.
    expect(navigate).toHaveBeenCalledWith({
      to: '/calendar',
      search: {
        view: 'agenda',
        date: '2026-12-09',
        event: 'evt_1',
        occurrence: '20261210T020000Z',
        occurrenceDate: '2026-12-10',
      },
    });
  });
});

describe('contactsSearchAdapter', () => {
  it('widens to all Address Books on non-replace or cross-Pillar navigation and filters held deletes', () => {
    expect(contactsSearchAdapter.extractQuery({ q: 'ada' })).toBe('ada');
    expect(contactsSearchAdapter.isResultsOpen({ q: 'ada' })).toBe(true);
    expect(contactsSearchAdapter.isResultsOpen({})).toBe(false);

    const enterPlan = contactsSearchAdapter.buildResultsNavigation({
      rawQuery: 'ada',
      samePillar: true,
      replace: false,
      currentSearch: {},
    });
    expect(resolveSearch(enterPlan.navigation, {
      contact: 'cnt_12345678-1234-1234-1234-1234567890ab',
    })).toEqual({
      contact: 'cnt_12345678-1234-1234-1234-1234567890ab',
      q: 'ada',
      books: 'all',
    });

    const livePlan = contactsSearchAdapter.buildResultsNavigation({
      rawQuery: 'ada l',
      samePillar: true,
      replace: true,
      currentSearch: {},
    });
    expect(resolveSearch(livePlan.navigation, {
      contact: 'cnt_12345678-1234-1234-1234-1234567890ab',
      reveal: '1',
    })).toEqual({
      contact: 'cnt_12345678-1234-1234-1234-1234567890ab',
      q: 'ada l',
      books: undefined,
    });
    expect(validateContactSearch({ contact: 'cnt_12345678-1234-1234-1234-1234567890ab', reveal: '1' }).reveal).toBe('1');
    expect(validateContactSearch({ reveal: 'yes' }).reveal).toBeUndefined();

    const clearNav = contactsSearchAdapter.buildClearNavigation({ currentSearch: {} });
    expect(resolveSearch(clearNav, {
      contact: 'cnt_12345678-1234-1234-1234-1234567890ab',
      q: 'ada',
      books: 'all',
    })).toEqual({
      contact: 'cnt_12345678-1234-1234-1234-1234567890ab',
    });

    const navigate = vi.fn();
    const adapter = createContactsSearchAdapter({
      getHeldDeletes: () => new Set(['cnt_held']),
    });
    const entries = adapter.mapHits([
      {
        id: 'cnt_held',
        address_book_id: 'ab_1',
        address_book: 'Personal',
        emails: ['gone@example.test'],
        name_highlight: { text: 'Deleted Person', spans: [] },
        organization: '',
      },
      {
        id: 'cnt_live',
        address_book_id: 'ab_2',
        address_book: 'Work',
        emails: ['ada@example.test'],
        name_highlight: { text: 'Ada Lovelace', spans: [{ start: 0, end: 3 }] },
        organization: 'Analytical Engines',
      },
    ], {
      query: 'ada',
      limit: 5,
      browserTimezone: 'UTC',
      navigate,
    });

    expect(entries).toHaveLength(1);
    expect(entries[0]!.id).toBe('contact-cnt_live');
    expect(entries[0]!.path).toBe('Work');
    entries[0]!.run();
    expect(navigate).toHaveBeenCalledWith({ to: '/contacts', search: { contact: 'cnt_live', reveal: '1' } });
  });
});

describe('tasksSearchAdapter', () => {
  it('routes bare numbers through unscoped search when unscoped and /tasks/search when scoped', async () => {
    const searchScoped = vi.fn(async () => ({ items: [] }));
    const searchUnscoped = vi.fn(async () => ({ items: [] }));
    const adapter = createTasksSearchAdapter({
      searchScoped,
      searchUnscoped,
    });
    const signal = new AbortController().signal;

    // Unscoped bare number -> uses unscoped search so bare numbers never match by T- ref.
    await adapter.search({ query: '12', limit: 5, timezone: 'UTC', scoped: false }, signal);
    expect(searchUnscoped).toHaveBeenCalledTimes(1);
    expect(searchScoped).not.toHaveBeenCalled();

    // Scoped bare number -> uses /tasks/search so bare 12 matches T-12.
    await adapter.search({ query: '12', limit: 5, timezone: 'UTC', scoped: true }, signal);
    expect(searchScoped).toHaveBeenCalledTimes(1);

    // Explicit T- ref unscoped -> uses /tasks/search (identical pinning behavior).
    await adapter.search({ query: 'T-12', limit: 5, timezone: 'UTC', scoped: false }, signal);
    expect(searchScoped).toHaveBeenCalledTimes(2);
    expect(searchUnscoped).toHaveBeenCalledTimes(1);
  });

  it('maps top-level, pinned, Subtask, Archive, and Trash hits and opens parent Card for Subtasks', () => {
    const navigate = vi.fn();
    const adapter = createTasksSearchAdapter();

    const entries = adapter.mapHits([
      {
        id: 'tsk_parent',
        task_number: 12,
        ref: 'T-12',
        column_id: 'col_todo',
        column_name: 'To Do',
        title: 'Plan trip',
        priority: 'high',
        has_recurrence: false,
        is_done: false,
        pinned: true,
        tags: ['project', 'urgent'],
        title_highlight: { text: 'Plan trip', spans: [{ start: 0, end: 4 }] },
      },
      {
        id: 'tsk_sub',
        task_number: 15,
        ref: 'T-15',
        parent_id: 'tsk_parent',
        parent_ref: 'T-12',
        parent_title: 'Plan trip',
        column_id: 'col_todo',
        column_name: 'To Do',
        title: 'Book flights',
        priority: 'none',
        has_recurrence: false,
        is_done: false,
        title_highlight: { text: 'Book flights', spans: [{ start: 5, end: 12 }] },
      },
      {
        id: 'tsk_arch',
        task_number: 16,
        ref: 'T-16',
        column_id: 'col_done',
        column_name: 'Done',
        column_role: 'done',
        title: 'Old receipt',
        priority: 'none',
        has_recurrence: false,
        is_done: true,
        archived_at: '2026-12-01T10:00:00Z',
        title_highlight: { text: 'Old receipt', spans: [] },
      },
      {
        id: 'tsk_trash',
        task_number: 17,
        ref: 'T-17',
        column_id: 'col_inbox',
        column_name: 'Inbox',
        column_role: 'inbox',
        title: 'Trashed draft',
        priority: 'none',
        has_recurrence: false,
        is_done: false,
        deleted_at: '2026-12-02T10:00:00Z',
        title_highlight: { text: 'Trashed draft', spans: [] },
      },
    ], {
      query: 'trip',
      limit: 5,
      browserTimezone: 'UTC',
      navigate,
    });

    expect(entries).toHaveLength(4);
    expect(entries[0]).toMatchObject({
      id: 'task-tsk_parent',
      label: 'Plan trip',
      pillar: 'tasks',
      pinned: true,
      path: 'T-12 · To Do',
      tags: ['project', 'urgent'],
    });
    expect(entries[1]!.tags).toBeUndefined();
    entries[0]!.run();
    expect(navigate).toHaveBeenLastCalledWith({
      to: '/tasks/$taskRef',
      params: { taskRef: 'T-12' },
      search: {},
    });

    // Subtask hit names its parent and opens the parent Card (/tasks/T-12).
    expect(entries[1]).toMatchObject({
      id: 'task-tsk_sub',
      label: 'Book flights',
      pillar: 'tasks',
      pinned: false,
      path: 'T-15 · Subtask of T-12 Plan trip · To Do',
    });
    entries[1]!.run();
    expect(navigate).toHaveBeenLastCalledWith({
      to: '/tasks/$taskRef',
      params: { taskRef: 'T-12' },
      search: {},
    });

    // Archive and Trash hits preserve their view context.
    expect(entries[2]!.path).toBe('T-16 · Archive');
    entries[2]!.run();
    expect(navigate).toHaveBeenLastCalledWith({
      to: '/tasks/$taskRef',
      params: { taskRef: 'T-16' },
      search: { view: 'archive' },
    });

    expect(entries[3]!.path).toBe('T-17 · Trash');
    entries[3]!.run();
    expect(navigate).toHaveBeenLastCalledWith({
      to: '/tasks/$taskRef',
      params: { taskRef: 'T-17' },
      search: { view: 'trash' },
    });
  });

  it('formats due date and time in search hits using dateFormat and timeFormat preferences', async () => {
    const { resetDateTimePreferencesForTests, setDateTimePreferences } = await import('../lib/date-time');
    try {
      const navigate = vi.fn();
      const adapter = createTasksSearchAdapter();
      const hit = {
        id: 'tsk_due',
        task_number: 20,
        ref: 'T-20',
        column_id: 'col_todo',
        column_name: 'To Do',
        title: 'File taxes',
        priority: 'none' as const,
        has_recurrence: false,
        is_done: false,
        due_date: '2026-12-18',
        due_time: '14:30',
        title_highlight: { text: 'File taxes', spans: [] },
      };

      setDateTimePreferences({ dateFormat: 'dmy', timeFormat: '24h' });
      const dmyEntries = adapter.mapHits([hit], { query: 'taxes', limit: 5, browserTimezone: 'UTC', navigate });
      expect(dmyEntries[0]!.path).toBe('T-20 · To Do · Due 18 Dec 14:30');

      setDateTimePreferences({ dateFormat: 'ymd', timeFormat: '12h' });
      const ymdEntries = adapter.mapHits([hit], { query: 'taxes', limit: 5, browserTimezone: 'UTC', navigate });
      expect(ymdEntries[0]!.path).toBe('T-20 · To Do · Due 2026-12-18 2:30 PM');
    } finally {
      resetDateTimePreferencesForTests();
    }
  });
});
