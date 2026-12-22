import type { OutpostApiClient } from '@outpost/api-client';

import { MOBILE_REQUEST_PRIORITY_HEADER } from '@/core/http';
import { applyInlineNoteTags, extractNoteTagsFromMarkdown } from './note-tags';
import {
  ALL_NOTES_SCOPE,
  NOTE_FOLDER_LISTING_CONCURRENCY,
  PINNED_NOTES_SCOPE,
  RECENT_NOTES_SCOPE,
  RECENTLY_DELETED_SCOPE,
  aggregateNoteTags,
  buildNotesFolderTree,
  buildNotesListQueryParams,
  compareNotesByRecent,
  deriveNoteFoldersFromItems,
  countNoteItems,
  countNotesFromFolderList,
  fetchNoteFolderTree,
  fetchNotesPage,
  filterNoteItemsForScope,
  isFolderScope,
  isNoteTrashEntry,
  noteListPreview,
  noteMatchesAnyTag,
  orderNotesForScope,
  resolveInitialNotesScope,
  sortNoteItems,
  trashEntryFolder,
  trashEntryName,
  type NoteFolder,
  type NoteListItem,
} from './notes-queries';

function note(overrides: Partial<NoteListItem> & { id: string }): NoteListItem {
  return {
    title: overrides.id,
    name: `${overrides.id}.md`,
    path: `Notes/${overrides.id}.md`,
    relPath: `${overrides.id}.md`,
    parentId: 'itm_root',
    noteFolderId: 'itm_root',
    pinned: false,
    modifiedAt: '2026-12-01T00:00:00Z',
    preview: '',
    tags: [],
    sizeBytes: 10,
    ...overrides,
  };
}

const folders: NoteFolder[] = [
  { id: 'itm_root', name: 'Notes', path: 'Notes' },
  { id: 'itm_work', name: 'Work', path: 'Notes/Work' },
  { id: 'itm_q4', name: 'Q4', path: 'Notes/Work/Q4' },
  { id: 'itm_archive', name: 'Archive', path: 'Notes/Archive' },
];

describe('Notes list helpers', () => {
  it('floats pinned notes first, then honors modified / name / created sort', () => {
    const items = [
      note({ id: 'b', title: 'beta', modifiedAt: '2026-12-03T00:00:00Z' }),
      note({ id: 'a', title: 'Alpha 10', modifiedAt: '2026-12-01T00:00:00Z' }),
      note({ id: 'c', title: 'Alpha 9', modifiedAt: '2026-12-02T00:00:00Z' }),
      note({ id: 'p', title: 'zeta', pinned: true, modifiedAt: '2026-11-01T00:00:00Z' }),
    ];
    expect(sortNoteItems(items, 'modified').map((n) => n.id)).toEqual(['p', 'b', 'c', 'a']);
    // Natural, case-insensitive name order ("Alpha 9" before "Alpha 10").
    expect(sortNoteItems(items, 'name').map((n) => n.id)).toEqual(['p', 'c', 'a', 'b']);
    // Offline has no creation time: created falls back to most recently modified.
    expect(sortNoteItems(items, 'created').map((n) => n.id)).toEqual(['p', 'b', 'c', 'a']);
  });

  it('orders modified times by instant, not by text, across offsets and fractions', () => {
    const items = [
      // 09:30Z: earlier than 10:00Z, though its text sorts after it.
      note({ id: 'offset', modifiedAt: '2026-12-01T11:30:00+02:00' }),
      note({ id: 'utc', modifiedAt: '2026-12-01T10:00:00Z' }),
      note({ id: 'fraction', modifiedAt: '2026-12-01T10:00:00.5Z' }),
    ];
    expect(sortNoteItems(items, 'modified').map((n) => n.id)).toEqual(['fraction', 'utc', 'offset']);
  });

  it('matches #tags with OR semantics, nested descendants, and no case sensitivity', () => {
    expect(noteMatchesAnyTag(['Work/Q4'], ['work'])).toBe(true);
    expect(noteMatchesAnyTag(['home'], ['work', '#Home'])).toBe(true);
    expect(noteMatchesAnyTag(['workshop'], ['work'])).toBe(false);
    expect(noteMatchesAnyTag([], ['work'])).toBe(false);
    expect(noteMatchesAnyTag([], [])).toBe(true);
  });

  it('filters offline rows by scope (direct folder children only) and tags', () => {
    const items = [
      note({ id: 'root', parentId: 'itm_root', tags: ['home'] }),
      note({ id: 'work', parentId: 'itm_work', pinned: true, tags: ['work'] }),
      note({ id: 'q4', parentId: 'itm_q4', tags: ['work/q4'] }),
    ];
    expect(filterNoteItemsForScope(items, ALL_NOTES_SCOPE, []).map((n) => n.id)).toEqual([
      'root',
      'work',
      'q4',
    ]);
    expect(filterNoteItemsForScope(items, PINNED_NOTES_SCOPE, []).map((n) => n.id)).toEqual(['work']);
    expect(filterNoteItemsForScope(items, 'itm_work', []).map((n) => n.id)).toEqual(['work']);
    expect(filterNoteItemsForScope(items, ALL_NOTES_SCOPE, ['work']).map((n) => n.id)).toEqual([
      'work',
      'q4',
    ]);
    expect(
      filterNoteItemsForScope(items, ALL_NOTES_SCOPE, ['home', 'work/q4']).map((n) => n.id),
    ).toEqual(['root', 'q4']);
  });

  it('counts notes from the server folder list and from offline rows', () => {
    expect(
      countNotesFromFolderList({
        items: folders,
        note_counts: [
          { folder_id: 'itm_root', count: 2 },
          { folder_id: 'itm_work', count: 3 },
        ],
        pinned_count: 4,
      }),
    ).toEqual({ total: 5, pinned: 4, byFolder: { itm_root: 2, itm_work: 3 } });
    expect(
      countNoteItems([
        note({ id: 'a', parentId: 'itm_work', pinned: true }),
        note({ id: 'b', parentId: 'itm_work' }),
        note({ id: 'c', parentId: 'itm_root' }),
      ]),
    ).toEqual({ total: 3, pinned: 1, byFolder: { itm_work: 2, itm_root: 1 } });
  });

  it('aggregates offline tags with parent paths counted once per note', () => {
    expect(
      aggregateNoteTags([
        note({ id: 'a', tags: ['work/q4', 'work'] }),
        note({ id: 'b', tags: ['work/q1'] }),
        note({ id: 'c', tags: ['home'] }),
      ]),
    ).toEqual([
      { tag: 'work', count: 2 },
      { tag: 'home', count: 1 },
      { tag: 'work/q1', count: 1 },
      { tag: 'work/q4', count: 1 },
    ]);
  });

  it('builds the drawer folder tree from folders inside the Notes folder', () => {
    const tree = buildNotesFolderTree(folders);
    expect(tree.map((node) => node.folder.name)).toEqual(['Archive', 'Work']);
    expect(tree[1]!.children.map((node) => [node.folder.name, node.depth])).toEqual([['Q4', 1]]);
    expect(buildNotesFolderTree([])).toEqual([]);
  });

  it('rebuilds the Notes folder and note-holding folders from offline paths', () => {
    expect(
      deriveNoteFoldersFromItems([
        note({ id: 'a', path: 'Notes/a.md', relPath: 'a.md', parentId: 'itm_root' }),
        note({ id: 'b', path: 'Notes/Work/Q4/b.md', relPath: 'Work/Q4/b.md', parentId: 'itm_q4' }),
        note({ id: 'c', path: 'Notes/Work/Q4/c.md', relPath: 'Work/Q4/c.md', parentId: 'itm_q4' }),
      ]),
    ).toEqual([
      { id: 'itm_root', name: 'Notes', path: 'Notes' },
      { id: 'itm_q4', name: 'Q4', path: 'Notes/Work/Q4' },
    ]);
    expect(deriveNoteFoldersFromItems([])).toEqual([]);
  });

  it('opens on the remembered list, or All notes when it is unknown or its folder is gone', () => {
    expect(resolveInitialNotesScope(null, folders)).toBe(ALL_NOTES_SCOPE);
    expect(resolveInitialNotesScope(PINNED_NOTES_SCOPE, null)).toBe(PINNED_NOTES_SCOPE);
    expect(resolveInitialNotesScope(RECENTLY_DELETED_SCOPE, folders)).toBe(RECENTLY_DELETED_SCOPE);
    expect(resolveInitialNotesScope('itm_work', folders)).toBe('itm_work');
    expect(resolveInitialNotesScope('itm_gone', folders)).toBe(ALL_NOTES_SCOPE);
    // The Notes folder itself is not a list of its own; All notes covers it.
    expect(resolveInitialNotesScope('itm_root', folders)).toBe(ALL_NOTES_SCOPE);
    // Folders not loaded yet: keep the remembered folder.
    expect(resolveInitialNotesScope('itm_gone', null)).toBe('itm_gone');
  });

  it('builds a calm preview line without frontmatter or Markdown marks', () => {
    expect(noteListPreview('---\ntags: [a]\n---\n# Title\nSome **bold** text')).toBe('Some bold text');
    expect(noteListPreview('')).toBe('');
    expect(noteListPreview(undefined)).toBe('');
  });
});

describe('applyInlineNoteTags', () => {
  it('appends new tags on one trailing line and skips tags the note already has', () => {
    expect(applyInlineNoteTags('Body text', ['work', '#home'], [])).toBe('Body text\n\n#work #home\n');
    expect(applyInlineNoteTags('Body #work', ['Work', 'home'], [], ['work'])).toBe('Body #work\n\n#home\n');
    expect(applyInlineNoteTags('', ['a'], [])).toBe('#a\n');
    // Stale or missing device tags: a tag already written inline is not added twice,
    // but one only inside a code fence still is.
    expect(applyInlineNoteTags('Body #work', ['work'], [], [])).toBe('Body #work');
    expect(applyInlineNoteTags('```\n#work\n```', ['work'], [], [])).toBe('```\n#work\n```\n\n#work\n');
  });

  it('removes whole inline tags and YAML frontmatter tags while preserving inline/fenced code and other keys', () => {
    const source = [
      '---',
      'title: Plan',
      'tags: [work, keep]',
      '---',
      'Plan #work, (#work), [#work], `#work`, and #workshop.',
      '```',
      '#work stays in code',
      '```',
      '',
      '#work',
    ].join('\n');
    expect(applyInlineNoteTags(source, [], ['work'])).toBe(
      [
        '---',
        'title: Plan',
        'tags: [keep]',
        '---',
        'Plan , , , `#work`, and #workshop.',
        '```',
        '#work stays in code',
        '```',
        '',
      ].join('\n'),
    );

    const blockFm = [
      '---',
      'title: Block',
      'tags:',
      '  - launch',
      '---',
      'Body text',
    ].join('\n');
    expect(applyInlineNoteTags(blockFm, [], ['launch'])).toBe(
      ['---', 'title: Block', '---', 'Body text'].join('\n'),
    );
  });

  it('returns the content unchanged when there is nothing to add or remove', () => {
    expect(applyInlineNoteTags('Same #a', [], [])).toBe('Same #a');
    expect(applyInlineNoteTags('Same #a', ['a'], [], ['a'])).toBe('Same #a');
  });
});

describe('Recently deleted entries', () => {
  it('keeps notes and folders, drops attachments, and names them like web', () => {
    const md = { id: 't1', kind: 'file' as const, original_path: 'Notes/Work/Plan.md', expires_at: '', size_bytes: 1 };
    const img = { ...md, id: 't2', original_path: 'Notes/Work/photo.png' };
    const dir = { ...md, id: 't3', kind: 'folder' as const, original_path: 'Notes/Old' };
    expect([md, img, dir].filter(isNoteTrashEntry).map((item) => item.id)).toEqual(['t1', 't3']);
    expect(trashEntryName(md)).toBe('Plan');
    expect(trashEntryFolder(md)).toBe('Work');
    expect(trashEntryName(dir)).toBe('Old');
  });
});

describe('fetchNoteFolderTree BFS throttling', () => {
  it('bounds concurrent subfolder BFS requests to <= 2 and marks them background priority', async () => {
    expect(NOTE_FOLDER_LISTING_CONCURRENCY).toBeLessThanOrEqual(2);

    let inFlightSubfolders = 0;
    let peakSubfolders = 0;
    const seenSubfolderPriorities: (string | undefined)[] = [];
    const gates: (() => void)[] = [];

    const apiClient = {
      GET: jest.fn(async (route: string, init?: { params?: { query?: Record<string, unknown> }; headers?: Record<string, string> }) => {
        if (route === '/api/v1/notes/folders') {
          return {
            response: new Response(null, { status: 200 }),
            data: {
              items: [
                { id: 'root', name: 'Notes', path: 'Notes' },
                { id: 'r1', name: 'R1', path: 'Notes/R1' },
                { id: 'r2', name: 'R2', path: 'Notes/R2' },
                { id: 'r3', name: 'R3', path: 'Notes/R3' },
                { id: 'r4', name: 'R4', path: 'Notes/R4' },
              ],
              note_counts: [],
              pinned_count: 0,
            },
          };
        }
        if (route === '/api/v1/drive/items') {
          inFlightSubfolders += 1;
          peakSubfolders = Math.max(peakSubfolders, inFlightSubfolders);
          seenSubfolderPriorities.push(init?.headers?.[MOBILE_REQUEST_PRIORITY_HEADER]);
          const parentId = String(init?.params?.query?.parent_id ?? '');
          await new Promise<void>((resolve) => {
            gates.push(resolve);
          });
          inFlightSubfolders -= 1;
          return {
            response: new Response(null, { status: 200 }),
            data: {
              items:
                parentId === 'root'
                  ? [
                      {
                        id: 'child_1',
                        kind: 'folder',
                        name: 'Child 1',
                        path: 'Notes/Child 1',
                        has_subfolders: false,
                      },
                    ]
                  : [],
              next_cursor: null,
            },
          };
        }
        throw new Error(`Unexpected GET ${route}`);
      }),
    } as unknown as OutpostApiClient;

    const treePromise = fetchNoteFolderTree(apiClient);
    for (let step = 0; step < 10; step += 1) {
      await Promise.resolve();
      while (gates.length > 0) {
        const release = gates.shift()!;
        release();
      }
      await Promise.resolve();
    }

    const result = await treePromise;
    expect(peakSubfolders).toBeLessThanOrEqual(2);
    expect(seenSubfolderPriorities.length).toBeGreaterThanOrEqual(5);
    expect(seenSubfolderPriorities.every((p) => p === 'background')).toBe(true);
    expect((result.items ?? []).map((f) => f.id)).toContain('child_1');
  });
});

describe('Recent notes scope & ADR-0037 capability fallback', () => {
  it('treats recent as a virtual scope remembered across launches', () => {
    expect(RECENT_NOTES_SCOPE).toBe('recent');
    expect(isFolderScope(RECENT_NOTES_SCOPE)).toBe(false);
    expect(resolveInitialNotesScope(RECENT_NOTES_SCOPE, folders)).toBe(RECENT_NOTES_SCOPE);
  });

  it('builds view=recent query without folder, direct, pinned, tag, or sort when server supports it', async () => {
    const seenQueries: Record<string, unknown>[] = [];
    const apiClient = {
      GET: jest.fn(async (_route: string, init?: { params?: { query?: Record<string, unknown> } }) => {
        seenQueries.push(init?.params?.query ?? {});
        return {
          response: new Response(null, { status: 200 }),
          data: { items: [], has_more: false, next_cursor: null },
        };
      }),
    } as unknown as OutpostApiClient;

    const queryWithCap = buildNotesListQueryParams(
      { scopeId: RECENT_NOTES_SCOPE, tags: ['work'], sort: 'name', serverRecent: true },
      'cur_2',
    );
    expect(queryWithCap).toEqual({
      view: 'recent',
      preview: true,
      limit: 100,
      cursor: 'cur_2',
    });

    await fetchNotesPage(
      apiClient,
      { scopeId: RECENT_NOTES_SCOPE, tags: [], sort: 'name', serverRecent: true },
      undefined,
    );
    expect(seenQueries[0]).toEqual({
      view: 'recent',
      preview: true,
      limit: 100,
    });
  });

  it('omits view=recent and falls back to sort=modified on older servers lacking notes_recent_view', () => {
    const fallbackQuery = buildNotesListQueryParams(
      { scopeId: RECENT_NOTES_SCOPE, tags: [], sort: 'name', serverRecent: false },
      'cur_old',
    );
    expect(fallbackQuery).toEqual({
      sort: 'modified',
      preview: true,
      limit: 100,
      cursor: 'cur_old',
    });
    expect(fallbackQuery).not.toHaveProperty('view');
  });

  it('sorts Recent strictly by modified_at DESC without pinned-first boost (matching server tie-breakers)', () => {
    const items = [
      note({ id: 'pinned_old', title: 'Pinned Old', pinned: true, modifiedAt: '2026-12-01T10:00:00Z' }),
      note({ id: 'unpinned_new', title: 'Newest', pinned: false, modifiedAt: '2026-12-20T10:00:00Z' }),
      note({ id: 'tie_b', title: 'Bravo', pinned: false, modifiedAt: '2026-12-15T10:00:00Z' }),
      note({ id: 'tie_a', title: 'alpha', pinned: false, modifiedAt: '2026-12-15T10:00:00Z' }),
    ];
    expect([...items].sort(compareNotesByRecent).map((n) => n.id)).toEqual([
      'unpinned_new',
      'tie_a',
      'tie_b',
      'pinned_old',
    ]);
    // Older-server fallback re-sorts client-side without pin boost.
    expect(orderNotesForScope(items, RECENT_NOTES_SCOPE, false).map((n) => n.id)).toEqual([
      'unpinned_new',
      'tie_a',
      'tie_b',
      'pinned_old',
    ]);
    // Capable server order is preserved verbatim (no pinned-first boost applied!).
    const serverOrdered = [items[1]!, items[3]!, items[2]!, items[0]!];
    expect(orderNotesForScope(serverOrdered, RECENT_NOTES_SCOPE, true).map((n) => n.id)).toEqual([
      'unpinned_new',
      'tie_a',
      'tie_b',
      'pinned_old',
    ]);
    // All notes still floats pinned notes first.
    expect(orderNotesForScope(serverOrdered, ALL_NOTES_SCOPE, false).map((n) => n.id)).toEqual([
      'pinned_old',
      'unpinned_new',
      'tie_a',
      'tie_b',
    ]);
  });

  it('extracts canonical Unicode inline and frontmatter tags while rejecting #123, -#tag, inline code, URLs, and wikilinks', () => {
    const md = [
      '---',
      'tags:',
      '  - project/alpha',
      '  - "#Planning"',
      '  - "123"',
      '---',
      'Body with #work, #café, (#work/q4), -#not-a-tag, #123, `#inline-code`, ``#multi-code``.',
      'See https://example.com/#url-anchor and [[Other#heading-anchor]].',
      '```',
      '#ignored-in-code',
      '```',
      'Inline #home, and duplicate #WORK.',
    ].join('\n');
    expect(extractNoteTagsFromMarkdown(md)).toEqual([
      'project/alpha',
      'Planning',
      'work',
      'café',
      'work/q4',
      'home',
    ]);
  });
});
