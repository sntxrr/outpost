import type { OutpostApiClient } from '@outpost/api-client';

import {
  buildDriveResultLink,
  buildNoteResultLink,
  buildOnlineDriveQuery,
  classifyDriveMediaCategory,
  collectNoteTagChips,
  EMPTY_DRIVE_FILTERS,
  EMPTY_NOTES_FILTERS,
  filterOfflineDriveResults,
  normalizeOfflineDriveHit,
  parseOfflineDriveQuery,
  parseOfflineNotesQuery,
  pickNoteTagChips,
  sortNoteResults,
  type UnifiedNoteResultItem,
} from './notes-drive-search';
import {
  EMPTY_MAIL_FILTERS,
  fromRecentSearchScope,
  hasEffectiveSearchQuery,
  resolveDefaultSearchScope,
  searchOnlineUnified,
  toRecentSearchScope,
  UNIFIED_SEARCH_SCOPES,
  EMPTY_CALENDAR_FILTERS,
  EMPTY_CONTACTS_FILTERS,
  EMPTY_TASKS_FILTERS,
} from './search-query';
import { parseOutpostLink } from '@/navigation/link-router';

function note(id: string, title: string, modifiedAt: string, tags: string[] = []): UnifiedNoteResultItem {
  return { noteId: id, title, path: `${title}.md`, snippetText: '', tags, modifiedAt, source: 'offline' };
}

describe('Unified Search scopes cover all six Apps', () => {
  it('lists Notes and Drive scopes after Tasks and routes the Notes and Drive tabs to their own scope', () => {
    expect(UNIFIED_SEARCH_SCOPES).toEqual(['all', 'email', 'contacts', 'calendar', 'tasks', 'notes', 'drive']);
    expect(resolveDefaultSearchScope('notes')).toBe('notes');
    expect(resolveDefaultSearchScope('drive')).toBe('drive');
    expect(resolveDefaultSearchScope('settings')).toBe('all');
    expect(fromRecentSearchScope(toRecentSearchScope('notes'))).toBe('notes');
    expect(fromRecentSearchScope(toRecentSearchScope('drive'))).toBe('drive');
  });

  it('treats a Notes tag chip or a Drive type / Starred chip as a search with no typed text', () => {
    const empty = { notes: EMPTY_NOTES_FILTERS, drive: EMPTY_DRIVE_FILTERS };
    expect(hasEffectiveSearchQuery('', 'notes', EMPTY_MAIL_FILTERS, undefined, undefined, undefined, empty)).toBe(false);
    expect(
      hasEffectiveSearchQuery('', 'notes', EMPTY_MAIL_FILTERS, undefined, undefined, undefined, {
        ...empty,
        notes: { tag: 'travel', sort: 'relevance' },
      }),
    ).toBe(true);
    // A sort chip alone is ordering, not a search.
    expect(
      hasEffectiveSearchQuery('', 'notes', EMPTY_MAIL_FILTERS, undefined, undefined, undefined, {
        ...empty,
        notes: { tag: null, sort: 'newest' },
      }),
    ).toBe(false);
    expect(
      hasEffectiveSearchQuery('', 'drive', EMPTY_MAIL_FILTERS, undefined, undefined, undefined, {
        ...empty,
        drive: { type: null, starred: true },
      }),
    ).toBe(true);
    expect(
      hasEffectiveSearchQuery('', 'drive', EMPTY_MAIL_FILTERS, undefined, undefined, undefined, {
        ...empty,
        drive: { type: 'pdf', starred: false },
      }),
    ).toBe(true);
  });
});

describe('Notes & Drive search helpers', () => {
  it('classifies cached Drive items into the same categories the server returns', () => {
    expect(classifyDriveMediaCategory('folder', '', '')).toBe('folder');
    expect(classifyDriveMediaCategory('file', 'PDF', '')).toBe('pdf');
    expect(classifyDriveMediaCategory('file', 'heic', '')).toBe('image');
    expect(classifyDriveMediaCategory('file', '', 'video/mp4')).toBe('video');
    expect(classifyDriveMediaCategory('file', 'm4a', '')).toBe('audio');
    expect(classifyDriveMediaCategory('file', 'docx', '')).toBe('document');
    expect(classifyDriveMediaCategory('file', 'xlsx', '')).toBe('spreadsheet');
    expect(classifyDriveMediaCategory('file', 'key', '')).toBe('presentation');
    expect(classifyDriveMediaCategory('file', 'md', 'text/markdown')).toBe('markdown');
    expect(classifyDriveMediaCategory('file', 'bin', '')).toBe('other');
  });

  it('filters offline Drive hits by Starred and file type together', () => {
    const base = {
      parentId: null,
      path: '',
      etag: null,
      rank: 0,
      hidden: false,
      tags: [],
      modifiedAt: '2026-12-01T00:00:00Z',
      sizeBytes: 10,
      mediaType: '',
    };
    const items = [
      normalizeOfflineDriveHit({ ...base, itemId: 'itm_a', kind: 'file', name: 'a.pdf', extension: 'pdf', starred: true }),
      normalizeOfflineDriveHit({ ...base, itemId: 'itm_b', kind: 'file', name: 'b.pdf', extension: 'pdf', starred: false }),
      normalizeOfflineDriveHit({ ...base, itemId: 'itm_c', kind: 'file', name: 'c.png', extension: 'png', starred: true }),
    ];
    expect(filterOfflineDriveResults(items, { type: 'pdf', starred: true }).map((i) => i.itemId)).toEqual(['itm_a']);
    expect(filterOfflineDriveResults(items, { type: null, starred: true }).map((i) => i.itemId)).toEqual(['itm_a', 'itm_c']);
    expect(filterOfflineDriveResults(items, EMPTY_DRIVE_FILTERS)).toHaveLength(3);
  });

  it('adds is:starred to the Drive query once, and keeps a typed is:starred as is', () => {
    expect(buildOnlineDriveQuery('  budget ', { type: null, starred: true })).toBe('budget is:starred');
    expect(buildOnlineDriveQuery('', { type: null, starred: true })).toBe('is:starred');
    expect(buildOnlineDriveQuery('is:starred budget', { type: null, starred: true })).toBe('is:starred budget');
    expect(buildOnlineDriveQuery('budget', EMPTY_DRIVE_FILTERS)).toBe('budget');
  });

  it('offers the active tag first, then the most common result tags', () => {
    const items = [
      note('n1', 'A', '2026-01-01', ['travel', 'japan']),
      note('n2', 'B', '2026-01-02', ['#Travel', 'food']),
      note('n3', 'C', '2026-01-03', ['food']),
    ];
    expect(collectNoteTagChips(items, null)).toEqual(['food', 'travel', 'japan']);
    expect(collectNoteTagChips(items, 'work')).toEqual(['work', 'food', 'travel', 'japan']);
    expect(collectNoteTagChips(items, null, 2)).toEqual(['food', 'travel']);
  });

  it('orders offline Notes hits for the Newest, Oldest and Name chips', () => {
    const items = [note('n1', 'beta', '2026-02-01'), note('n2', 'Alpha', '2026-03-01'), note('n3', 'gamma', '2026-01-01')];
    expect(sortNoteResults(items, 'relevance').map((i) => i.noteId)).toEqual(['n1', 'n2', 'n3']);
    expect(sortNoteResults(items, 'newest').map((i) => i.noteId)).toEqual(['n2', 'n1', 'n3']);
    expect(sortNoteResults(items, 'oldest').map((i) => i.noteId)).toEqual(['n3', 'n1', 'n2']);
    expect(sortNoteResults(items, 'name').map((i) => i.noteId)).toEqual(['n2', 'n1', 'n3']);
  });

  it('builds item links the link router opens as Note, Drive file and Drive folder overlays', () => {
    const noteLink = parseOutpostLink(buildNoteResultLink({ noteId: 'itm_note1' }));
    expect(noteLink).toMatchObject({ type: 'workspace-item', built: true, target: { kind: 'note', appId: 'notes', id: 'itm_note1' } });
    const fileLink = parseOutpostLink(
      buildDriveResultLink({ itemId: 'itm_file1', kind: 'file', parentId: 'itm_dir1' }),
    );
    expect(fileLink).toMatchObject({
      type: 'workspace-item',
      built: true,
      target: { kind: 'drive-file', appId: 'drive', id: 'itm_file1', parentId: 'itm_dir1' },
    });
    const folderLink = parseOutpostLink(buildDriveResultLink({ itemId: 'itm_dir1', kind: 'folder', parentId: null }));
    expect(folderLink).toMatchObject({ type: 'workspace-item', built: true, target: { kind: 'drive-file', id: 'itm_dir1', isFolder: true } });
  });
});

describe('Notes tag chips and typed operators offline', () => {
  it('offers the Workspace tags before anything is typed, active tag first, and result tags once there are results', () => {
    expect(pickNoteTagChips([], ['travel', 'Work', 'travel', '#home'], null)).toEqual(['travel', 'work', 'home']);
    expect(pickNoteTagChips([], ['travel', 'work'], 'work')).toEqual(['work', 'travel']);
    const withTags = { tags: ['ferry'] } as unknown as UnifiedNoteResultItem;
    expect(pickNoteTagChips([withTags], ['travel'], null)).toEqual(['ferry']);
  });

  it.each([
    ['harbor #travel', { text: 'harbor', tag: 'travel' }],
    ['#Travel/Boats', { text: '', tag: 'travel/boats' }],
    ['ferry times', { text: 'ferry times', tag: null }],
    ['issue#12 notes', { text: 'issue#12 notes', tag: null }],
  ])('reads %j as text plus tag', (raw, expected) => {
    expect(parseOfflineNotesQuery(raw)).toEqual(expected);
  });

  it.each([
    ['invoice is:starred', { text: 'invoice', starred: true }],
    ['IS:STARRED', { text: '', starred: true }],
    ['is:starredish plans', { text: 'is:starredish plans', starred: false }],
  ])('reads %j for Drive', (raw, expected) => {
    expect(parseOfflineDriveQuery(raw)).toEqual(expected);
  });
});

describe('searchOnlineUnified with Notes & Drive', () => {
  function createClient() {
    const calls: { url: string; query: Record<string, unknown> }[] = [];
    const client = {
      GET: jest.fn(async (url: string, opts?: { params?: { query?: Record<string, unknown> } }) => {
        calls.push({ url, query: opts?.params?.query ?? {} });
        if (url === '/api/v1/notes/search') {
          return {
            data: {
              items: [
                {
                  id: 'itm_note1',
                  note_folder_id: 'itm_notes',
                  title: 'Kyoto trip',
                  path: 'Notes/Kyoto trip.md',
                  title_highlight: { text: 'Kyoto trip', spans: [] },
                  path_highlight: { text: 'Notes/Kyoto trip.md', spans: [] },
                  snippet: { text: 'Pack the boat shoes', spans: [{ start: 9, end: 13 }] },
                  tags: ['travel'],
                  modified_at: '2026-12-10T00:00:00Z',
                },
              ],
              has_more: false,
              next_cursor: null,
              total_count: 1,
            },
            response: new Response(null, { status: 200 }),
          };
        }
        if (url === '/api/v1/drive/search') {
          throw new Error('Drive search failed');
        }
        return {
          data: { items: [], has_more: false, next_cursor: null, total_count: 0 },
          response: new Response(null, { status: 200 }),
        };
      }),
    } as unknown as OutpostApiClient;
    return { client, calls };
  }

  it('passes Notes tag/sort and Drive type/Starred chips to their endpoints and keeps Notes when Drive fails', async () => {
    const { client, calls } = createClient();
    const result = await searchOnlineUnified(client, {
      scope: 'notes',
      rawQuery: 'boat',
      timezone: 'UTC',
      today: '2026-12-17',
      mailFilters: EMPTY_MAIL_FILTERS,
      contactsFilters: EMPTY_CONTACTS_FILTERS,
      calendarFilters: EMPTY_CALENDAR_FILTERS,
      tasksFilters: EMPTY_TASKS_FILTERS,
      notesFilters: { tag: 'travel', sort: 'newest' },
      driveFilters: EMPTY_DRIVE_FILTERS,
    });
    expect(calls.map((c) => c.url)).toEqual(['/api/v1/notes/search']);
    expect(calls[0]!.query).toMatchObject({ q: 'boat', tag: ['travel'], sort: 'newest', limit: 25 });
    expect(result.notes.items.map((n) => n.noteId)).toEqual(['itm_note1']);
    expect(result.notes.items[0]!.snippetText).toBe('Pack the boat shoes');

    calls.length = 0;
    const all = await searchOnlineUnified(client, {
      scope: 'all',
      rawQuery: 'boat',
      timezone: 'UTC',
      today: '2026-12-17',
      mailFilters: EMPTY_MAIL_FILTERS,
      contactsFilters: EMPTY_CONTACTS_FILTERS,
      calendarFilters: EMPTY_CALENDAR_FILTERS,
      tasksFilters: EMPTY_TASKS_FILTERS,
      // Chips belong to their own scope: All never applies the Notes tag or Drive Starred chip.
      notesFilters: { tag: 'travel', sort: 'newest' },
      driveFilters: { type: 'pdf', starred: true },
    });
    const notesCall = calls.find((c) => c.url === '/api/v1/notes/search');
    const driveCall = calls.find((c) => c.url === '/api/v1/drive/search');
    expect(notesCall?.query).toEqual({ q: 'boat', limit: 5 });
    expect(driveCall?.query).toEqual({ q: 'boat', limit: 5 });
    expect(all.notes.items).toHaveLength(1);
    expect(all.drive.items).toHaveLength(0);
    expect(all.errors.drive).toBe('Drive search failed');

    calls.length = 0;
    await searchOnlineUnified(client, {
      scope: 'drive',
      rawQuery: '',
      timezone: 'UTC',
      today: '2026-12-17',
      mailFilters: EMPTY_MAIL_FILTERS,
      contactsFilters: EMPTY_CONTACTS_FILTERS,
      calendarFilters: EMPTY_CALENDAR_FILTERS,
      tasksFilters: EMPTY_TASKS_FILTERS,
      notesFilters: EMPTY_NOTES_FILTERS,
      driveFilters: { type: 'pdf', starred: true },
    });
    expect(calls).toEqual([
      { url: '/api/v1/drive/search', query: { q: 'is:starred', type: 'pdf', limit: 25 } },
    ]);
  });
});
