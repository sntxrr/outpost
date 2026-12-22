import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiClient } from '../api/client';
import type { SelectionController } from '../components/selection';
import { TooltipProvider } from '../components/ui/icon-button';
import {
  buildNotesListQuery,
  compareNotesByRecent,
  isNotesListQueryEnabled,
  isPinnedNotesListQueryKey,
  NOTES_RECENT_VIEW_CAPABILITY,
  notesListInfiniteQueryOptions,
  orderNotesForView,
  serverSupportsNotesRecentView,
  type ListedNote,
  type NoteList,
} from './api';
import { NotesFolderPane } from './folder-pane';
import { NoteRows, type FolderNavigation } from './navigation';
import { NotesViewMenu, type useNotesPreferences } from './preferences';

vi.mock('../components/ui/relative-time', () => ({
  RelativeTime: ({ value, className }: { value: string; className?: string }) => (
    <time dateTime={value} className={className} data-testid="relative-time">{value}</time>
  ),
}));

vi.mock('../components/ui/menu', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../components/ui/menu')>();
  return {
    ...actual,
    Menu: ({ trigger, children }: { trigger: ReactNode; children: ReactNode }) => (
      <div>
        {trigger}
        <div role="menu">{children}</div>
      </div>
    ),
    MenuRadioGroup: ({ children, 'aria-label': ariaLabel }: { children: ReactNode; 'aria-label'?: string }) => (
      <div role="group" aria-label={ariaLabel}>{children}</div>
    ),
    MenuRadioItem: ({ children, value }: { children: ReactNode; value: string }) => (
      <div role="menuitemradio" data-value={value}>{children}</div>
    ),
    MenuRadioIndicator: ({ children }: { children: ReactNode }) => <span>{children}</span>,
    MenuTrigger: ({ render }: { render: ReactNode }) => <>{render}</>,
  };
});

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    children,
    className,
    params,
    search,
    activeProps: _activeProps,
    ...rest
  }: {
    children?: ReactNode;
    className?: string;
    params?: { noteId?: string };
    search?: { in?: string };
    activeProps?: Record<string, unknown>;
  }) => (
    <a
      href={`/notes/${params?.noteId ?? ''}${search?.in ? `?in=${search.in}` : ''}`}
      className={className}
      {...rest}
    >
      {children}
    </a>
  ),
}));

function makeListedNote(overrides: Partial<ListedNote> & Pick<ListedNote, 'id' | 'title' | 'modified_at'>): ListedNote {
  return {
    name: `${overrides.title}.md`,
    path: `Notes/${overrides.title}.md`,
    parent_id: 'itm_notes_root',
    pinned: false,
    size_bytes: 64,
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('serverSupportsNotesRecentView (ADR-0037 capability gate)', () => {
  it('returns true only when capabilities advertises notes_recent_view', () => {
    expect(NOTES_RECENT_VIEW_CAPABILITY).toBe('notes_recent_view');
    expect(serverSupportsNotesRecentView(undefined)).toBe(false);
    expect(serverSupportsNotesRecentView({})).toBe(false);
    expect(serverSupportsNotesRecentView({ capabilities: ['drive_folder_summary', 'mobile_push'] })).toBe(false);
    expect(serverSupportsNotesRecentView({ capabilities: ['drive_folder_summary', 'notes_recent_view'] })).toBe(true);
  });

  it('defers only Recent list queries while capabilities are pending, and unblocks once settled', () => {
    expect(
      isNotesListQueryEnabled({ hasRoot: true, deletedView: false, viewKind: 'recent', capabilitiesPending: true }),
    ).toBe(false);
    expect(
      isNotesListQueryEnabled({ hasRoot: true, deletedView: false, viewKind: 'recent', capabilitiesPending: false }),
    ).toBe(true);
    expect(
      isNotesListQueryEnabled({ hasRoot: true, deletedView: false, viewKind: 'all', capabilitiesPending: true }),
    ).toBe(true);
    expect(
      isNotesListQueryEnabled({ hasRoot: true, deletedView: false, viewKind: 'pinned', capabilitiesPending: true }),
    ).toBe(true);
    expect(
      isNotesListQueryEnabled({ hasRoot: true, deletedView: false, viewKind: 'folder', capabilitiesPending: true }),
    ).toBe(true);
    expect(
      isNotesListQueryEnabled({ hasRoot: false, deletedView: false, viewKind: 'recent', capabilitiesPending: false }),
    ).toBe(false);
    expect(
      isNotesListQueryEnabled({ hasRoot: true, deletedView: true, viewKind: 'recent', capabilitiesPending: false }),
    ).toBe(false);
  });
});

describe('buildNotesListQuery', () => {
  it('sends view=recent without folder, direct, pinned, or non-modified sort params when server supports it', () => {
    expect(
      buildNotesListQuery(
        {
          view: 'recent',
          sort: 'name',
          parentID: 'itm_folder_1',
          direct: true,
          preview: true,
          pinned: true,
          serverRecent: true,
        },
        'cur_page_2',
      ),
    ).toEqual({
      view: 'recent',
      preview: true,
      cursor: 'cur_page_2',
    });
  });

  it('omits view=recent and falls back to sort=modified when connected to an older server', () => {
    const query = buildNotesListQuery(
      {
        view: 'recent',
        sort: 'name',
        parentID: 'itm_folder_1',
        direct: true,
        preview: true,
        pinned: true,
        serverRecent: false,
      },
      undefined,
    );
    expect(query).toEqual({
      sort: 'modified',
      direct: false,
      preview: true,
      cursor: undefined,
    });
    expect('view' in query).toBe(false);
    expect('parent_id' in query).toBe(false);
    expect('pinned' in query).toBe(false);
  });

  it('preserves standard folder and pinned query parameters for default view', () => {
    expect(
      buildNotesListQuery(
        {
          view: 'all',
          sort: 'created',
          parentID: 'itm_folder_work',
          direct: true,
          preview: true,
          pinned: false,
          serverRecent: true,
        },
        undefined,
      ),
    ).toEqual({
      parent_id: 'itm_folder_work',
      sort: 'created',
      direct: true,
      preview: true,
      cursor: undefined,
    });

    expect(
      buildNotesListQuery(
        {
          view: 'all',
          sort: 'modified',
          parentID: undefined,
          direct: false,
          preview: true,
          pinned: true,
          serverRecent: true,
        },
        'cur_1',
      ),
    ).toEqual({
      parent_id: undefined,
      sort: 'modified',
      direct: false,
      preview: true,
      pinned: true,
      cursor: 'cur_1',
    });
  });
});

describe('notesListInfiniteQueryOptions pagination and capability fallback', () => {
  it('pages GET /api/v1/notes?view=recent across cursors when server advertises notes_recent_view', async () => {
    const page1: NoteList = {
      items: [
        makeListedNote({ id: 'n_newest', title: 'Newest Unpinned', modified_at: '2026-06-01T14:00:00Z', pinned: false }),
        makeListedNote({ id: 'n_pinned_mid', title: 'Pinned Mid', modified_at: '2026-06-01T13:00:00Z', pinned: true }),
      ],
      has_more: true,
      next_cursor: 'cursor_p2',
    };
    const page2: NoteList = {
      items: [
        makeListedNote({ id: 'n_older_pinned', title: 'Older Pinned', modified_at: '2026-06-01T12:00:00Z', pinned: true }),
        makeListedNote({ id: 'n_oldest', title: 'Oldest Unpinned', modified_at: '2026-06-01T11:00:00Z', pinned: false }),
      ],
      has_more: false,
      next_cursor: null,
    };

    const getSpy = vi
      .spyOn(apiClient, 'GET')
      .mockResolvedValueOnce({ data: page1, response: new Response(null, { status: 200 }) } as never)
      .mockResolvedValueOnce({ data: page2, response: new Response(null, { status: 200 }) } as never);

    const options = notesListInfiniteQueryOptions('usr_1', {
      view: 'recent',
      sort: 'name',
      preview: true,
      serverRecent: true,
    });
    expect(isPinnedNotesListQueryKey(options.queryKey)).toBe(false);

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const result = await client.fetchInfiniteQuery({
      ...options,
      pages: 2,
    });

    expect(getSpy).toHaveBeenCalledTimes(2);
    expect(getSpy).toHaveBeenNthCalledWith(
      1,
      '/api/v1/notes',
      expect.objectContaining({
        params: { query: { view: 'recent', preview: true, cursor: undefined } },
      }),
    );
    expect(getSpy).toHaveBeenNthCalledWith(
      2,
      '/api/v1/notes',
      expect.objectContaining({
        params: { query: { view: 'recent', preview: true, cursor: 'cursor_p2' } },
      }),
    );
    expect(result.pages.flatMap((page) => page.items ?? []).map((note) => note.id)).toEqual([
      'n_newest',
      'n_pinned_mid',
      'n_older_pinned',
      'n_oldest',
    ]);
  });

  it('never sends view=recent on older servers lacking notes_recent_view and paginates cleanly', async () => {
    const page1: NoteList = {
      items: [
        makeListedNote({ id: 'n_old_pinned', title: 'Old Pinned', modified_at: '2026-06-01T10:00:00Z', pinned: true }),
      ],
      has_more: true,
      next_cursor: 'legacy_cur_2',
    };
    const page2: NoteList = {
      items: [
        makeListedNote({ id: 'n_new_unpinned', title: 'New Unpinned', modified_at: '2026-06-01T15:00:00Z', pinned: false }),
      ],
      has_more: false,
      next_cursor: null,
    };

    const getSpy = vi
      .spyOn(apiClient, 'GET')
      .mockResolvedValueOnce({ data: page1, response: new Response(null, { status: 200 }) } as never)
      .mockResolvedValueOnce({ data: page2, response: new Response(null, { status: 200 }) } as never);

    const options = notesListInfiniteQueryOptions('usr_1', {
      view: 'recent',
      sort: 'name',
      preview: true,
      serverRecent: false,
    });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const result = await client.fetchInfiniteQuery({
      ...options,
      pages: 2,
    });

    expect(getSpy).toHaveBeenCalledTimes(2);
    for (const call of getSpy.mock.calls) {
      const sentQuery = (call[1] as { params?: { query?: Record<string, unknown> } })?.params?.query;
      expect(sentQuery).not.toHaveProperty('view');
      expect(sentQuery?.sort).toBe('modified');
    }
    const flat = result.pages.flatMap((page) => page.items ?? []);
    const ordered = orderNotesForView(flat, 'recent', false);
    expect(ordered.ordered.map((note) => note.id)).toEqual(['n_new_unpinned', 'n_old_pinned']);
    expect(ordered.pinned).toEqual([]);
  });
});

describe('orderNotesForView and compareNotesByRecent', () => {
  it('orders >25 pinned notes and newer unpinned notes strictly by recency in fallback mode without pin boost', () => {
    const pinnedNotes: ListedNote[] = Array.from({ length: 28 }, (_, idx) => {
      const minute = String(idx + 1).padStart(2, '0');
      return makeListedNote({
        id: `itm_pin_${minute}`,
        title: `Pinned ${minute}`,
        modified_at: `2026-06-01T12:${minute}:00Z`,
        pinned: true,
      });
    });
    const newestUnpinned = makeListedNote({
      id: 'itm_newest',
      title: 'Newest Unpinned',
      modified_at: '2026-06-01T14:00:00Z',
      pinned: false,
    });
    const midUnpinned = makeListedNote({
      id: 'itm_mid',
      title: 'Mid Unpinned',
      modified_at: '2026-06-01T12:15:30Z',
      pinned: false,
    });
    // Exact timestamp tie: unpinned "AlphaTie" must sort before pinned "BetaTie" (lower(title) ASC).
    const betaTiePinned = makeListedNote({
      id: 'itm_tie_b',
      title: 'BetaTie',
      modified_at: '2026-06-01T12:20:30Z',
      pinned: true,
    });
    const alphaTieUnpinned = makeListedNote({
      id: 'itm_tie_a',
      title: 'AlphaTie',
      modified_at: '2026-06-01T12:20:30Z',
      pinned: false,
    });

    // Simulate legacy server returning all pinned notes before unpinned notes.
    const legacyServerPayload = [
      ...pinnedNotes.slice().reverse(),
      betaTiePinned,
      newestUnpinned,
      alphaTieUnpinned,
      midUnpinned,
    ];

    const fallbackResult = orderNotesForView(legacyServerPayload, 'recent', false);
    expect(fallbackResult.pinned).toEqual([]);
    expect(fallbackResult.ordered[0]?.id).toBe('itm_newest');
    const alphaIdx = fallbackResult.ordered.findIndex((n) => n.id === 'itm_tie_a');
    const betaIdx = fallbackResult.ordered.findIndex((n) => n.id === 'itm_tie_b');
    expect(alphaIdx).toBeGreaterThan(0);
    expect(betaIdx).toBe(alphaIdx + 1);
    const midIdx = fallbackResult.ordered.findIndex((n) => n.id === 'itm_mid');
    const pin16Idx = fallbackResult.ordered.findIndex((n) => n.id === 'itm_pin_16');
    const pin15Idx = fallbackResult.ordered.findIndex((n) => n.id === 'itm_pin_15');
    expect(midIdx).toBeGreaterThan(pin16Idx);
    expect(midIdx).toBeLessThan(pin15Idx);
    expect(fallbackResult.ordered.at(-1)?.id).toBe('itm_pin_01');

    // In default All notes / folder views, pinned notes still float ahead of unpinned notes.
    const allViewResult = orderNotesForView([newestUnpinned, pinnedNotes[0]!], 'all', true);
    expect(allViewResult.pinned.map((n) => n.id)).toEqual(['itm_pin_01']);
    expect(allViewResult.others.map((n) => n.id)).toEqual(['itm_newest']);
    expect(allViewResult.ordered.map((n) => n.id)).toEqual(['itm_pin_01', 'itm_newest']);
  });

  it('preserves server order verbatim when serverRecent=true without re-bucketing pinned notes', () => {
    const serverOrdered = [
      makeListedNote({ id: 'n1', title: 'Newest Unpinned', modified_at: '2026-06-01T14:00:00Z', pinned: false }),
      makeListedNote({ id: 'n2', title: 'Pinned Note', modified_at: '2026-06-01T13:00:00Z', pinned: true }),
      makeListedNote({ id: 'n3', title: 'Older Unpinned', modified_at: '2026-06-01T12:00:00Z', pinned: false }),
    ];

    const result = orderNotesForView(serverOrdered, 'recent', true);
    expect(result.ordered.map((n) => n.id)).toEqual(['n1', 'n2', 'n3']);
    expect(result.pinned).toEqual([]);
  });

  it('breaks identical timestamp and title ties by id ASC matching SQLite', () => {
    const a = makeListedNote({ id: 'itm_01', title: 'Same', modified_at: '2026-06-01T12:00:00Z', pinned: false });
    const b = makeListedNote({ id: 'itm_02', title: 'Same', modified_at: '2026-06-01T12:00:00Z', pinned: true });
    expect(compareNotesByRecent(a, b)).toBeLessThan(0);
    expect(compareNotesByRecent(b, a)).toBeGreaterThan(0);
  });
});

function makeStubSelection(): SelectionController<ListedNote> {
  return {
    selectedIds: new Set(),
    selectedItems: [],
    selectedMeta: new Map(),
    count: 0,
    hasSelection: false,
    bulkActive: false,
    touchMode: false,
    anchor: undefined,
    isSelected: () => false,
    setSingle: vi.fn(),
    select: vi.fn(),
    deselect: vi.fn(),
    selectAll: vi.fn(),
    clear: vi.fn(),
    enterTouchMode: vi.fn(),
    exitTouchMode: vi.fn(),
    getItemProps: () => ({
      'data-selection-item': '',
      onMouseDown: vi.fn(),
      onClickCapture: vi.fn(),
      onDoubleClick: vi.fn(),
    }),
  };
}

function makeStubFolderNav(): FolderNavigation {
  return {
    userID: 'usr_1',
    ancestors: new Set(),
    open: {},
    counts: new Map(),
    select: vi.fn(),
    toggle: vi.fn(),
    dragOver: vi.fn(),
    drop: vi.fn(),
  };
}

describe('NotesFolderPane Recent navigation item', () => {
  it('places Recent with Clock icon directly under All notes and above Pinned and Scratchpad', () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <TooltipProvider>
          <NotesFolderPane
            folders={[]}
            nav={makeStubFolderNav()}
            allSelected={false}
            totalCount={12}
            onAll={vi.fn()}
            recentSelected
            onRecent={vi.fn()}
            pinnedSelected={false}
            pinnedCount={3}
            onPinned={vi.fn()}
            scratchpadSelected={false}
            onScratchpad={vi.fn()}
            deletedSelected={false}
            onFolderCreated={vi.fn()}
            tags={null}
            status={null}
          />
        </TooltipProvider>
      </QueryClientProvider>,
    );

    const allIdx = html.indexOf('<span>All notes</span>');
    const recentIdx = html.indexOf('<span>Recent</span>');
    const pinnedIdx = html.indexOf('<span>Pinned</span>');
    const scratchpadIdx = html.indexOf('<span>Scratchpad</span>');
    expect(allIdx).toBeGreaterThan(-1);
    expect(recentIdx).toBeGreaterThan(allIdx);
    expect(pinnedIdx).toBeGreaterThan(recentIdx);
    expect(scratchpadIdx).toBeGreaterThan(pinnedIdx);

    expect(html).toContain('data-testid="notes-nav-recent"');
    expect(html).toContain('lucide-clock');
    expect(html).toMatch(/data-testid="notes-nav-recent"[^>]*aria-current="true"/);
  });
});

describe('NoteRows in Recent view', () => {
  it('renders a flat chronological list with folder chips and no Pinned/Notes group sub-headers', () => {
    const notes = [
      makeListedNote({
        id: 'n_newest',
        title: 'Newest Unpinned',
        path: 'Notes/Projects/Newest Unpinned.md',
        modified_at: '2026-06-01T14:00:00Z',
        pinned: false,
      }),
      makeListedNote({
        id: 'n_pinned',
        title: 'Pinned Mid',
        path: 'Notes/Pinned Mid.md',
        modified_at: '2026-06-01T13:00:00Z',
        pinned: true,
      }),
    ];

    const html = renderToStaticMarkup(
      <TooltipProvider>
        <NoteRows
          notes={notes}
          pinned={[]}
          others={notes}
          isPending={false}
          isError={false}
          error={null}
          hasData
          list={{
            hasNextPage: false,
            isFetching: false,
            isFetchingNextPage: false,
            isFetchNextPageError: false,
            fetchNextPage: vi.fn(),
          }}
          pageCount={1}
          refetch={vi.fn()}
          selection={makeStubSelection()}
          view={{ kind: 'recent' }}
          comfortable={false}
          canDrag={false}
          linkIn="recent"
          pin={vi.fn()}
          pinPending={false}
          startDrag={vi.fn()}
          endDrag={vi.fn()}
          actions={() => ({ pinned: false, pin: vi.fn() })}
          batchActions={() => ({ pinned: false, pin: vi.fn() })}
          onFocused={vi.fn()}
        />
      </TooltipProvider>,
    );

    expect(html).not.toContain('notes-group-pinned');
    expect(html).not.toContain('notes-group-others');
    expect(html.indexOf('Newest Unpinned')).toBeLessThan(html.indexOf('Pinned Mid'));
    expect(html).toContain('href="/notes/n_newest?in=recent"');
    expect(html).toContain('class="notes-list-folder"');
    expect(html).toContain('<bdi>Projects</bdi>');
  });

  it('shows a dedicated empty state when Recent has no notes', () => {
    const html = renderToStaticMarkup(
      <TooltipProvider>
        <NoteRows
          notes={[]}
          pinned={[]}
          others={[]}
          isPending={false}
          isError={false}
          error={null}
          hasData
          list={{
            hasNextPage: false,
            isFetching: false,
            isFetchingNextPage: false,
            isFetchNextPageError: false,
            fetchNextPage: vi.fn(),
          }}
          pageCount={1}
          refetch={vi.fn()}
          selection={makeStubSelection()}
          view={{ kind: 'recent' }}
          comfortable={false}
          canDrag={false}
          linkIn="recent"
          pin={vi.fn()}
          pinPending={false}
          startDrag={vi.fn()}
          endDrag={vi.fn()}
          actions={() => ({ pinned: false, pin: vi.fn() })}
          batchActions={() => ({ pinned: false, pin: vi.fn() })}
          onFocused={vi.fn()}
        />
      </TooltipProvider>,
    );

    expect(html).toContain('data-testid="notes-recent-empty"');
    expect(html).toContain('No recent notes yet.');
  });
});

describe('NotesViewMenu showSort option', () => {
  it('omits the Sort by radio group when showSort=false while preserving Layout and Editor width', () => {
    const prefs = {
      layout: 'compact',
      sort: 'name',
      editorWidth: 'standard',
      attachmentDestination: { location: 'note_folder' },
      attachmentSyntax: 'wiki',
      autoUpdateLinks: true,
      attachmentPending: false,
      setAttachmentDestination: vi.fn(),
      setAttachmentSyntax: vi.fn(),
      templatesFolderID: undefined,
      disabled: false,
      error: null,
      setLayout: vi.fn(),
      setSort: vi.fn(),
      setEditorWidth: vi.fn(),
      save: vi.fn(),
      savedAt: 0,
      savedFor: () => 0,
      loaded: true,
    } as unknown as ReturnType<typeof useNotesPreferences>;

    const recentHtml = renderToStaticMarkup(
      <TooltipProvider>
        <NotesViewMenu prefs={prefs} showSort={false} />
      </TooltipProvider>,
    );
    expect(recentHtml).toContain('data-testid="notes-view-menu"');
    expect(recentHtml).not.toContain('Sort by');
    expect(recentHtml).not.toContain('Date edited');
    expect(recentHtml).toContain('Layout');
    expect(recentHtml).toContain('Comfortable');
    expect(recentHtml).toContain('Editor width');

    const defaultHtml = renderToStaticMarkup(
      <TooltipProvider>
        <NotesViewMenu prefs={prefs} />
      </TooltipProvider>,
    );
    expect(defaultHtml).toContain('Sort by');
    expect(defaultHtml).toContain('Date edited');
    expect(defaultHtml).toContain('Title');
  });
});
