import { createOutpostClient, type OutpostApiClient } from '@outpost/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import React from 'react';
import { Dimensions, StyleSheet, TextInput } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { buildDriveFolderHref, closeAllOverlayDetails, getOverlayDetailStack } from '@/navigation';
import { createNotesQueueHarness, json, type NotesQueueHarness } from '@/queue/notes-queue-test-harness';
import { ME_CAPABILITIES_QUERY_KEY } from '@/settings/me-capabilities';
import { ThemeProvider, type SurfaceStyle } from '@/theme';

import { NoteConflictSheet } from './NoteConflictSheet';
import {
  DEFAULT_NOTES_EDITOR_PREFERENCES,
  NoteEditorPane,
  type NoteEditorPaneProps,
  type NotesEditorPreferences,
} from './NoteEditorPane';
import { ScratchpadView } from './ScratchpadView';
import type { NoteShareActions } from './note-share';
import type { NoteFolder } from './notes-queries';

// The Expo "use dom" editor is a WebView on device; here it is a plain view that
// records what the native side asks of it.
const mockDom = {
  doc: '',
  reveals: [] as number[],
  modes: [] as string[],
  focuses: [] as (string | undefined)[],
  deferDomReady: false,
  onFocusCall: null as ((position?: string) => void) | null,
  triggerDomReady: () => undefined as void,
  type: (_doc: string) => undefined as void,
};

jest.mock('@/markdown-editor/MarkdownEditorDom', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const ReactMod = require('react') as typeof import('react');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { View } = require('react-native') as typeof import('react-native');
  const MockDom = ReactMod.forwardRef(function MockDom(
    props: {
      readonly onDomReady: () => void;
      readonly onDocChange: (doc: string, localRevision: number) => void;
      readonly onSnapshot: (requestId: string, doc: string) => void;
    },
    ref: React.Ref<unknown>,
  ) {
    const revRef = ReactMod.useRef(0);
    const propsRef = ReactMod.useRef(props);
    propsRef.current = props;
    mockDom.type = (doc: string) => {
      mockDom.doc = doc;
      revRef.current += 1;
      propsRef.current.onDocChange(doc, revRef.current);
    };
    mockDom.triggerDomReady = () => {
      propsRef.current.onDomReady();
    };
    const readyRef = ReactMod.useRef(false);
    ReactMod.useEffect(() => {
      if (!readyRef.current && !mockDom.deferDomReady) {
        readyRef.current = true;
        propsRef.current.onDomReady();
      }
    }, []);
    ReactMod.useImperativeHandle(ref, () => ({
      loadDocument: (payloadJson: unknown) => {
        if (typeof payloadJson !== 'string') return;
        const parsed = JSON.parse(payloadJson) as { doc?: string };
        if (typeof parsed.doc === 'string') mockDom.doc = parsed.doc;
      },
      requestSnapshot: (requestId: unknown) => {
        if (typeof requestId === 'string') propsRef.current.onSnapshot(requestId, mockDom.doc);
      },
      setMode: (mode: unknown) => {
        if (typeof mode === 'string') mockDom.modes.push(mode);
      },
      revealSourceAt: (pos: unknown) => {
        if (typeof pos === 'number') mockDom.reveals.push(pos);
      },
      focusEditor: (pos?: unknown) => {
        const position = typeof pos === 'string' ? pos : undefined;
        mockDom.focuses.push(position);
        mockDom.onFocusCall?.(position);
      },
      blurEditor: () => undefined,
      insertText: () => undefined,
    }));
    return ReactMod.createElement(View, { testID: 'mock-markdown-editor-dom' });
  });
  return { __esModule: true, default: MockDom };
});

jest.mock('expo-clipboard', () => ({
  setStringAsync: jest.fn(async () => true),
  getStringAsync: jest.fn(async () => ''),
}));

const FOLDERS: NoteFolder[] = [
  { id: 'itm_root', name: 'Notes', path: 'Notes' },
  { id: 'itm_work', name: 'Work', path: 'Notes/Work' },
];

const PLAN_CONTENT = '---\ntags: [launch]\n---\n# Launch plan\n\nIntro\n\n```\n# not a heading\n```\n\n## **Risks**\n';

function createNoteServer(options: { readonly outgoing?: readonly unknown[] } = {}) {
  const requests: { method: string; path: string; body: unknown }[] = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(request.url);
    const method = request.method.toUpperCase();
    const text = await request.clone().text();
    requests.push({ method, path: url.pathname, body: text ? (JSON.parse(text) as unknown) : undefined });
    if (method === 'GET' && url.pathname === '/api/v1/notes/nte_plan') {
      return json(
        {
          id: 'nte_plan',
          title: 'Launch plan',
          name: 'Launch plan.md',
          path: 'Notes/Work/Launch plan.md',
          rel_path: 'Work/Launch plan.md',
          parent_id: 'itm_work',
          note_folder_id: 'itm_root',
          in_note_folder: true,
          content: PLAN_CONTENT,
          etag: '"v1"',
          modified_at: '2026-12-10T10:00:00Z',
          size_bytes: PLAN_CONTENT.length,
        },
        200,
        { ETag: '"v1"' },
      );
    }
    if (method === 'GET' && url.pathname === '/api/v1/notes/nte_plan/related') {
      return json({
        backlinks: [
          {
            note: { id: 'nte_roadmap', name: 'Roadmap.md', path: 'Notes/Roadmap.md' },
            target: null,
            label: '',
            destination: 'Launch plan',
            embed: false,
            excerpt: 'See [[Launch plan]]',
            line: 3,
          },
        ],
        outgoing: options.outgoing ?? [],
        backlinks_truncated: false,
        outgoing_truncated: false,
      });
    }
    if (method === 'GET' && url.pathname === '/api/v1/tasks/linked') {
      return json({ items: [] });
    }
    if (method === 'GET' && url.pathname === '/api/v1/tags') {
      return json({
        items: [
          { path: 'launch', count: 2, note_count: 2, drive_count: 0, task_count: 0 },
          { path: 'work', count: 5, note_count: 5, drive_count: 0, task_count: 0 },
        ],
      });
    }
    if (method === 'PUT' && url.pathname === '/api/v1/notes/nte_plan') {
      const updated = JSON.parse(text) as { content?: string };
      const nextContent = updated.content ?? PLAN_CONTENT;
      return json(
        {
          id: 'nte_plan',
          title: 'Launch plan',
          name: 'Launch plan.md',
          path: 'Notes/Work/Launch plan.md',
          rel_path: 'Work/Launch plan.md',
          parent_id: 'itm_work',
          note_folder_id: 'itm_root',
          in_note_folder: true,
          etag: '"v2"',
          modified_at: '2026-12-10T10:02:00Z',
          size_bytes: nextContent.length,
        },
        200,
        { ETag: '"v2"' },
      );
    }
    if (method === 'POST' && url.pathname === '/api/v1/notes') {
      const created = JSON.parse(text) as { name?: string; content?: string; parent_id?: string };
      const title = (created.name ?? 'Launch plan copy.md').replace(/\.md$/i, '');
      return json(
        {
          id: 'nte_plan_copy',
          title,
          name: `${title}.md`,
          path: `Notes/Work/${title}.md`,
          rel_path: `Work/${title}.md`,
          parent_id: created.parent_id ?? 'itm_work',
          note_folder_id: 'itm_root',
          in_note_folder: true,
          content: created.content ?? '',
          etag: '"v1"',
          modified_at: '2026-12-10T10:05:00Z',
          size_bytes: (created.content ?? '').length,
        },
        201,
        { ETag: '"v1"' },
      );
    }
    return json({ title: `Unhandled ${method} ${url.pathname}`, status: 404 }, 404);
  };
  const apiClient = createOutpostClient({
    baseUrl: 'https://outpost.example.test',
    fetch: fakeFetch,
    auth: { mode: 'bearer', getAccessToken: async () => 'test-token' },
  });
  return { apiClient, requests };
}

interface Viewport {
  readonly width: number;
  readonly height: number;
  readonly surface?: SurfaceStyle;
  readonly mode?: 'light' | 'dark';
}

async function renderWithProviders(ui: React.ReactElement, viewport: Viewport, queryClient = newQueryClient()) {
  jest
    .spyOn(Dimensions, 'get')
    .mockReturnValue({ width: viewport.width, height: viewport.height, scale: 2, fontScale: 1 });
  return await render(
    <SafeAreaProvider
      initialMetrics={{
        frame: { x: 0, y: 0, width: viewport.width, height: viewport.height },
        insets: { top: 20, right: 0, bottom: 20, left: 0 },
      }}
    >
      <QueryClientProvider client={queryClient}>
        <ThemeProvider
          initialPaletteId="graphite"
          initialMode={viewport.mode ?? 'light'}
        >
          {ui}
        </ThemeProvider>
      </QueryClientProvider>
    </SafeAreaProvider>,
  );
}

function newQueryClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
}

function fakeShareActions(): NoteShareActions & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    shareText: async (title, markdown) => {
      calls.push(`text:${title}:${markdown.length}`);
    },
    shareMarkdownFile: async (fileName) => {
      calls.push(`file:${fileName}`);
    },
    copyText: async (text) => {
      calls.push(`copy:${text}`);
    },
  };
}

function editorProps(
  apiClient: OutpostApiClient,
  overrides: Partial<NoteEditorPaneProps> = {},
  preferences: NotesEditorPreferences = DEFAULT_NOTES_EDITOR_PREFERENCES,
): NoteEditorPaneProps {
  return {
    target: { kind: 'note', noteId: 'nte_plan', note: null },
    apiClient,
    cacheStore: null,
    queueEngine: null,
    notesStagingStore: null,
    isOffline: false,
    preferences,
    folders: FOLDERS,
    onOpenNote: jest.fn(),
    onTogglePin: jest.fn(),
    onDelete: jest.fn(),
    onMove: jest.fn(),
    notify: jest.fn(),
    shareActions: fakeShareActions(),
    navigateToHref: jest.fn(),
    ...overrides,
  };
}

async function openLoadedNote(props: NoteEditorPaneProps, viewport: Viewport, queryClient?: QueryClient) {
  const view = await renderWithProviders(<NoteEditorPane {...props} />, viewport, queryClient);
  await waitFor(() => expect(screen.getByTestId('note-title-input').props.value).toBe('Launch plan'));
  await waitFor(() => expect(screen.getByTestId('note-markdown-editor')).toBeTruthy());
  return view;
}

function testIdOrder(pattern: RegExp): string[] {
  return screen.getAllByTestId(pattern).map((node) => String(node.props.testID));
}

beforeEach(() => {
  mockDom.doc = '';
  mockDom.reveals = [];
  mockDom.modes = [];
  mockDom.focuses = [];
  mockDom.deferDomReady = false;
  mockDom.onFocusCall = null;
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('NoteEditorPane Info', () => {
  it('opens as a sheet on phones: Outline → Links → Linked Tasks, and an Outline heading moves the editor there', async () => {
    const server = createNoteServer();
    await openLoadedNote(editorProps(server.apiClient), { width: 390, height: 844 });

    await fireEvent.press(screen.getByTestId('note-editor-info'));
    const sheet = await screen.findByTestId('note-info-sheet');
    // Multi-detent sheet on phones (detents={[420, 'max']}).
    expect(screen.getByTestId('note-info-sheet-grab-handle')).toBeTruthy();
    const sheetSurface = screen.getByTestId('note-info-sheet-sheet');
    expect(StyleSheet.flatten(sheetSurface.props.style).height).toBe(420);
    expect(testIdOrder(/^note-info-(outline|links|linked-tasks)$/)).toEqual([
      'note-info-outline',
      'note-info-links',
      'note-info-linked-tasks',
    ]);
    // Frontmatter and fenced code never count as headings; inline marks are dropped.
    const outline = within(screen.getByTestId('note-info-outline'));
    expect(outline.getByText('Launch plan')).toBeTruthy();
    expect(outline.getByText('Risks')).toBeTruthy();
    expect(outline.queryByText('not a heading')).toBeNull();
    // Backlinks come from the server's related links.
    await waitFor(() => expect(within(sheet).getByText('Roadmap')).toBeTruthy());

    await fireEvent.press(outline.getByLabelText('Go to Risks'));
    expect(mockDom.reveals).toEqual([PLAN_CONTENT.indexOf('## **Risks**')]);
    expect(screen.queryByTestId('note-info-sheet')).toBeNull();
  });

  it('opens an outgoing link to a non-Note Drive file (a PDF) in the Drive overlay', async () => {
    closeAllOverlayDetails();
    const server = createNoteServer({
      outgoing: [
        {
          note: { id: 'nte_plan', name: 'Launch plan.md', path: 'Notes/Work/Launch plan.md' },
          target: {
            id: 'itm_budget_pdf',
            name: 'Budget.pdf',
            path: 'Projects/Budget.pdf',
            in_note_folder: false,
          },
          label: '',
          destination: 'Budget.pdf',
          embed: false,
          excerpt: '',
          line: 4,
        },
      ],
    });
    await openLoadedNote(editorProps(server.apiClient), { width: 390, height: 844 });

    await fireEvent.press(screen.getByTestId('note-editor-info'));
    const row = await screen.findByTestId('note-info-outgoing-itm_budget_pdf');
    expect(row.props.accessibilityRole).toBe('link');
    await fireEvent.press(row);

    expect(getOverlayDetailStack()).toHaveLength(1);
    expect(getOverlayDetailStack()[0]?.target).toMatchObject({ kind: 'drive-file', id: 'itm_budget_pdf' });
    // The Info sheet closes before the overlay opens.
    expect(screen.queryByTestId('note-info-sheet')).toBeNull();
    closeAllOverlayDetails();
  });

  it.each<[SurfaceStyle, 'light' | 'dark']>([
    ['inset', 'light'],
    ['hybrid', 'dark'],
    ['flat', 'light'],
  ])('opens as a Flat right-hand panel on tablets with %s saved (%s)', async (surface, mode) => {
    const server = createNoteServer();
    await openLoadedNote(editorProps(server.apiClient), { width: 1024, height: 768, surface, mode });

    await fireEvent.press(screen.getByTestId('note-editor-info'));
    const panel = await screen.findByTestId('note-info-panel');
    expect(screen.queryByTestId('note-info-sheet')).toBeNull();
    const style = StyleSheet.flatten(panel.props.style);
    // Mobile tablets always render Flat Architectural: a hairline rule, never a card.
    expect(style.borderLeftWidth).toBeGreaterThan(0);
    expect(style.borderWidth ?? 0).toBe(0);
    expect(style.shadowOpacity ?? 0).toBe(0);
    expect(testIdOrder(/^note-info-(outline|links|linked-tasks)$/)).toEqual([
      'note-info-outline',
      'note-info-links',
      'note-info-linked-tasks',
    ]);
    await fireEvent.press(screen.getByTestId('note-info-panel-close'));
    expect(screen.queryByTestId('note-info-panel')).toBeNull();
  });
});

describe('NoteEditorPane ⋯ menu', () => {
  it('offers Share Link, Share as text and Share .md file, and Show in Drive opens the Note’s folder', async () => {
    const server = createNoteServer();
    const props = editorProps(server.apiClient);
    await openLoadedNote(props, { width: 390, height: 844 });

    await fireEvent.press(screen.getByTestId('note-editor-menu'));
    expect(testIdOrder(/^note-actions-sheet-(?!backdrop$|sheet$|grab-handle$|pan$)[a-z-]+$/)).toEqual([
      'note-actions-sheet-share',
      'note-actions-sheet-add-to-tasks',
      'note-actions-sheet-pin',
      'note-actions-sheet-tag',
      'note-actions-sheet-move',
      'note-actions-sheet-duplicate',
      'note-actions-sheet-show-in-drive',
      'note-actions-sheet-delete',
    ]);
    // Templates are hidden without a synced Templates folder.
    expect(screen.queryByTestId('note-actions-sheet-insert-template')).toBeNull();

    await fireEvent.press(screen.getByTestId('note-actions-sheet-share'));
    expect(testIdOrder(/^note-share-sheet-share-[a-z]+$/)).toEqual([
      'note-share-sheet-share-link',
      'note-share-sheet-share-text',
      'note-share-sheet-share-md',
    ]);
    await fireEvent.press(screen.getByTestId('note-share-sheet-share-md'));
    const shares = props.shareActions as ReturnType<typeof fakeShareActions>;
    await waitFor(() => expect(shares.calls).toEqual(['file:Launch plan.md']));

    await fireEvent.press(screen.getByTestId('note-editor-menu'));
    await fireEvent.press(screen.getByTestId('note-actions-sheet-show-in-drive'));
    // The Note saves first, then Drive opens.
    await waitFor(() =>
      expect(props.navigateToHref).toHaveBeenCalledWith(
        buildDriveFolderHref({ folderId: 'itm_work', selectItemId: 'nte_plan' }),
      ),
    );
  });

  it('leaves out Share Link when the Admin turned Share Links off, and shows Insert template with a Templates folder', async () => {
    const server = createNoteServer();
    const queryClient = newQueryClient();
    queryClient.setQueryData(ME_CAPABILITIES_QUERY_KEY, { features: { share_links: false } });
    const props = editorProps(server.apiClient, {}, { ...DEFAULT_NOTES_EDITOR_PREFERENCES, templatesFolderId: 'itm_tpl' });
    await openLoadedNote(props, { width: 390, height: 844 }, queryClient);

    await fireEvent.press(screen.getByTestId('note-editor-menu'));
    expect(screen.getByTestId('note-actions-sheet-insert-template')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('note-actions-sheet-share'));
    expect(testIdOrder(/^note-share-sheet-share-[a-z]+$/)).toEqual([
      'note-share-sheet-share-text',
      'note-share-sheet-share-md',
    ]);
  });

  it('supports Tag… and Duplicate directly from the Note ⋯ menu', async () => {
    const server = createNoteServer();
    const onOpenNote = jest.fn();
    const onListsChanged = jest.fn();
    const notify = jest.fn();
    const props = editorProps(server.apiClient, {
      target: {
        kind: 'note',
        noteId: 'nte_plan',
        note: {
          id: 'nte_plan',
          title: 'Launch plan',
          name: 'Launch plan.md',
          path: 'Notes/Work/Launch plan.md',
          relPath: 'Work/Launch plan.md',
          parentId: 'itm_work',
          noteFolderId: 'itm_root',
          pinned: false,
          modifiedAt: '2026-12-10T10:00:00Z',
          preview: '',
          tags: ['launch'],
          sizeBytes: PLAN_CONTENT.length,
        },
      },
      onOpenNote,
      onListsChanged,
      notify,
    });
    await openLoadedNote(props, { width: 390, height: 844 });

    // Tag… opens TagPicker, removes a frontmatter tag (even when it is the last tag, never
    // falling back to stale listItem.tags), and appends inline #work into the live note draft.
    await fireEvent.press(screen.getByTestId('note-editor-menu'));
    await fireEvent.press(screen.getByTestId('note-actions-sheet-tag'));
    await fireEvent.press(await screen.findByTestId('note-editor-tag-picker-option-launch'));
    await waitFor(() => expect(mockDom.doc).not.toContain('tags: [launch]'));
    await fireEvent.press(screen.getByTestId('note-editor-tag-picker-option-work'));
    await waitFor(() => expect(mockDom.doc).toContain('#work'));
    await fireEvent.press(screen.getByTestId('note-editor-tag-picker-backdrop'));

    // Reopening Tag… after removing the last tag reflects 0 stale tags from listItem.
    await fireEvent.press(screen.getByTestId('note-editor-menu'));
    await fireEvent.press(screen.getByTestId('note-actions-sheet-tag'));
    await fireEvent.press(await screen.findByTestId('note-editor-tag-picker-option-work'));
    await waitFor(() => expect(mockDom.doc).not.toContain('#work'));
    await fireEvent.press(screen.getByTestId('note-editor-tag-picker-backdrop'));
    await fireEvent.press(screen.getByTestId('note-editor-menu'));
    await fireEvent.press(screen.getByTestId('note-actions-sheet-tag'));
    expect(
      (await screen.findByTestId('note-editor-tag-picker-option-launch')).props.accessibilityState,
    ).toEqual(expect.objectContaining({ checked: false }));
    expect(
      screen.getByTestId('note-editor-tag-picker-option-work').props.accessibilityState,
    ).toEqual(expect.objectContaining({ checked: false }));
    await fireEvent.press(screen.getByTestId('note-editor-tag-picker-backdrop'));

    // Duplicate flushes, copies the note with auto_number, refreshes lists, and opens the copy.
    await fireEvent.press(screen.getByTestId('note-editor-menu'));
    await fireEvent.press(screen.getByTestId('note-actions-sheet-duplicate'));
    await waitFor(() => expect(onOpenNote).toHaveBeenCalledWith('nte_plan_copy'));
    const dupPost = server.requests.find((r) => r.method === 'POST' && r.path === '/api/v1/notes')!;
    expect(dupPost.body).toEqual(
      expect.objectContaining({
        parent_id: 'itm_work',
        name: 'Launch plan copy.md',
        auto_number: true,
      }),
    );
    expect(onListsChanged).toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith('Duplicated “Launch plan”');
  });
});

describe('NoteEditorPane Styled / Raw', () => {
  it('defaults to Styled and remembers Raw for that Note when it reopens', async () => {
    const server = createNoteServer();
    const props = editorProps(server.apiClient, { target: { kind: 'note', noteId: 'nte_plan', note: null } });
    const first = await openLoadedNote(props, { width: 390, height: 844 });
    const toggle = screen.getByTestId('note-editor-mode-toggle');
    expect(toggle.props.accessibilityLabel).toBe('Switch to Raw Markdown');

    await fireEvent.press(toggle);
    expect(mockDom.modes.at(-1)).toBe('raw');
    expect(screen.getByTestId('note-editor-mode-toggle').props.accessibilityLabel).toBe('Switch to Styled');
    await first.unmount();

    await openLoadedNote(props, { width: 390, height: 844 });
    expect(screen.getByTestId('note-editor-mode-toggle').props.accessibilityLabel).toBe('Switch to Styled');
  });
});

describe('NoteEditorPane New Note title single-press Return focus', () => {
  it('uses default returnKeyType and blurs the native title TextInput strictly before focusing the WebView body', async () => {
    const server = createNoteServer();
    const events: string[] = [];
    const blurSpy = jest.spyOn(TextInput.prototype, 'blur').mockImplementation(() => {
      events.push('title:blur');
    });
    mockDom.onFocusCall = (pos) => {
      events.push(`dom:focus:${pos ?? ''}`);
    };

    try {
      await renderWithProviders(
        <NoteEditorPane
          {...editorProps(server.apiClient, {
            target: { kind: 'new', parent: FOLDERS[0]! },
          })}
        />,
        { width: 390, height: 844 },
      );

      await waitFor(() => expect(screen.getByTestId('note-markdown-editor')).toBeTruthy());
      const titleInput = screen.getByTestId('note-title-input');
      expect(titleInput.props.returnKeyType).toBe('default');
      expect(titleInput.props.submitBehavior).toBe('blurAndSubmit');

      await fireEvent(titleInput, 'submitEditing');
      expect(events).toEqual(['title:blur', 'dom:focus:end']);
    } finally {
      blurSpy.mockRestore();
    }
  });

  it('queues body focus when Return is pressed on a New Note before DOM_READY so a single press jumps into the body', async () => {
    mockDom.deferDomReady = true;
    const server = createNoteServer();
    const events: string[] = [];
    const blurSpy = jest.spyOn(TextInput.prototype, 'blur').mockImplementation(() => {
      events.push('title:blur');
    });
    mockDom.onFocusCall = (pos) => {
      events.push(`dom:focus:${pos ?? ''}`);
    };

    try {
      await renderWithProviders(
        <NoteEditorPane
          {...editorProps(server.apiClient, {
            target: { kind: 'new', parent: FOLDERS[0]! },
          })}
        />,
        { width: 390, height: 844 },
      );

      await waitFor(() => expect(screen.getByTestId('note-markdown-editor')).toBeTruthy());
      const titleInput = screen.getByTestId('note-title-input');

      // Single Return press before DOM_READY: blurs title immediately and queues WebView focus.
      await fireEvent(titleInput, 'submitEditing');
      expect(events).toEqual(['title:blur']);
      expect(mockDom.focuses).toEqual([]);

      // When WebView finishes booting and fires DOM_READY, queued focus jumps straight into the body.
      await act(async () => {
        mockDom.triggerDomReady();
      });
      expect(events).toEqual(['title:blur', 'dom:focus:end']);
      expect(mockDom.focuses).toEqual(['end']);
    } finally {
      blurSpy.mockRestore();
    }
  });
});

describe('NoteConflictSheet', () => {
  const handlers = {
    onReloadLatest: jest.fn(),
    onSaveCopy: jest.fn(),
    onOverwrite: jest.fn(),
    onCopyUnsaved: jest.fn(),
    onDismiss: jest.fn(),
  };

  it.each<[string, number, 'column' | 'row']>([
    ['stacks the two versions on phones', 390, 'column'],
    ['puts the two versions side by side on tablets', 1024, 'row'],
  ])('%s', async (_name, width, direction) => {
    await renderWithProviders(
      <NoteConflictSheet visible latest="Theirs" draft="Mine" kind="note" busy={false} error={null} {...handlers} />,
      { width, height: 800 },
    );
    const versions = screen.getByTestId('note-conflict-sheet-versions');
    expect(StyleSheet.flatten(versions.props.style).flexDirection).toBe(direction);
    expect(within(screen.getByTestId('note-conflict-sheet-remote')).getByText('Latest in storage')).toBeTruthy();
    expect(within(screen.getByTestId('note-conflict-sheet-local')).getByText('Your draft')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('note-conflict-sheet-overwrite'));
    await fireEvent.press(screen.getByTestId('note-conflict-sheet-copy-unsaved'));
    expect(handlers.onOverwrite).toHaveBeenCalled();
    expect(handlers.onCopyUnsaved).toHaveBeenCalled();
  });

  it('cannot overwrite before the latest version has loaded', async () => {
    const onOverwrite = jest.fn();
    await renderWithProviders(
      <NoteConflictSheet
        visible
        latest={null}
        draft="Mine"
        kind="note"
        busy={false}
        error={null}
        {...handlers}
        onOverwrite={onOverwrite}
      />,
      { width: 390, height: 844 },
    );
    expect(screen.getByTestId('note-conflict-sheet-remote-loading')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('note-conflict-sheet-overwrite'));
    expect(onOverwrite).not.toHaveBeenCalled();
  });
});

describe('ScratchpadView', () => {
  let harness: NotesQueueHarness;

  beforeEach(async () => {
    harness = await createNotesQueueHarness();
    let content = 'Trip ideas\n\nLisbon in spring';
    harness.setFetchHandler((pathname, method) => {
      if (pathname === '/api/v1/notes/scratchpad') {
        if (method !== 'GET') {
          content = (harness.requests.at(-1)!.body as { content: string }).content;
        }
        return json({ content, etag: '"s1"' }, 200, { ETag: '"s1"' });
      }
      if (pathname === '/api/v1/notes' && method === 'POST') {
        return json({ id: 'nte_trip', etag: '"n1"', title: 'Trip ideas' }, 201);
      }
      return json({ title: 'unexpected', status: 500 }, 500);
    });
  });

  afterEach(async () => {
    await harness.cleanup();
  });

  it('saves the Scratchpad as a Note and offers "Saved · Open"', async () => {
    const scratchpadClient = createOutpostClient({
      baseUrl: 'https://outpost.example.test',
      fetch: async () => json({ content: 'Trip ideas\n\nLisbon in spring', etag: '"s1"' }, 200, { ETag: '"s1"' }),
      auth: { mode: 'bearer', getAccessToken: async () => 'test-token' },
    });
    const notify = jest.fn();
    const onOpenNote = jest.fn();
    await renderWithProviders(
      <ScratchpadView
        apiClient={scratchpadClient}
        queueEngine={harness.engine}
        notesStagingStore={harness.notesStagingStore}
        isOffline={false}
        onOpenNote={onOpenNote}
        notify={notify}
      />,
      { width: 390, height: 844 },
    );

    await waitFor(() => expect(screen.getByTestId('scratchpad-save-as-note')).toBeEnabled());
    // Unified formatting bar on Scratchpad includes @ Item Link, Table, HR, but omits Attach (non-file-backed).
    expect(screen.getByTestId('md-tool-itemLink')).toBeTruthy();
    expect(screen.getByTestId('md-tool-table')).toBeTruthy();
    expect(screen.getByTestId('md-tool-horizontalRule')).toBeTruthy();
    expect(screen.queryByTestId('md-tool-attach')).toBeNull();

    await fireEvent.press(screen.getByTestId('scratchpad-save-as-note'));
    await waitFor(() => expect(notify).toHaveBeenCalled());
    const [message, isError, action] = notify.mock.calls.at(-1)! as [string, boolean, { label: string; onPress: () => void }];
    expect(message).toBe('Saved');
    expect(isError).toBe(false);
    expect(action.label).toBe('Open');
    await act(async () => action.onPress());
    expect(onOpenNote).toHaveBeenCalledWith(expect.stringMatching(/^local_note_/));
  });
});
