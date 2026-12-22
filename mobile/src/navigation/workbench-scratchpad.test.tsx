import type { OutpostApiClient } from '@outpost/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { Dimensions, View } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { getSharedScratchpadSession, createApiScratchpadTransport } from '@/notes/scratchpad-session';
import { createNotesQueueHarness, type NotesQueueHarness } from '@/queue/notes-queue-test-harness';
import { ScratchpadView } from '@/screens/notes/ScratchpadView';
import { ToastHost, resetToastStore } from '@/surfaces';
import { ThemeProvider } from '@/theme';

import { WorkbenchDrawer, type WorkbenchTab } from './WorkbenchDrawer';

// The Expo "use dom" editor is a WebView on device. Here each warm host is a plain view,
// registered by surface, whose typing the test drives and whose loaded document it reads.
interface MockDomHandle {
  readonly type: (doc: string) => void;
  readonly doc: () => string;
}
const mockDoms = new Map<string, MockDomHandle>();
// Each time an editor is asked to take focus, either directly or on its first document load.
const mockFocusLog: string[] = [];

jest.mock('@/markdown-editor/MarkdownEditorDom', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const ReactMod = require('react') as typeof import('react');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { View: RNView } = require('react-native') as typeof import('react-native');
  const MockDom = ReactMod.forwardRef(function MockDom(
    props: {
      readonly surface: string;
      readonly onDomReady: () => void;
      readonly onDocChange: (doc: string, localRevision: number) => void;
      readonly onSnapshot: (requestId: string, doc: string) => void;
    },
    ref: React.Ref<unknown>,
  ) {
    const docRef = ReactMod.useRef('');
    const revRef = ReactMod.useRef(0);
    const propsRef = ReactMod.useRef(props);
    propsRef.current = props;
    mockDoms.set(props.surface, {
      type: (doc: string) => {
        docRef.current = doc;
        revRef.current += 1;
        propsRef.current.onDocChange(doc, revRef.current);
      },
      doc: () => docRef.current,
    });
    const readyRef = ReactMod.useRef(false);
    ReactMod.useEffect(() => {
      if (!readyRef.current) {
        readyRef.current = true;
        props.onDomReady();
      }
    }, [props]);
    ReactMod.useImperativeHandle(ref, () => ({
      loadDocument: (payloadJson: unknown) => {
        if (typeof payloadJson !== 'string') return;
        const parsed = JSON.parse(payloadJson) as { doc?: string; autoFocus?: boolean };
        if (typeof parsed.doc === 'string') docRef.current = parsed.doc;
        if (parsed.autoFocus) mockFocusLog.push(propsRef.current.surface);
      },
      requestSnapshot: (requestId: unknown) => {
        if (typeof requestId === 'string') propsRef.current.onSnapshot(requestId, docRef.current);
      },
      focusEditor: () => {
        mockFocusLog.push(propsRef.current.surface);
      },
    }));
    return ReactMod.createElement(RNView, { testID: `mock-dom-${props.surface}` });
  });
  return { __esModule: true, default: MockDom };
});

function fakeApiClient(content: string): OutpostApiClient {
  return {
    GET: jest.fn(async (route: string) => {
      if (route === '/api/v1/notes/scratchpad') {
        return { data: { content, etag: '"s1"' }, response: new Response(null, { status: 200 }) };
      }
      // Workbench's Tasks panel and preferences: nothing to show.
      return { data: { items: [] }, response: new Response(null, { status: 200 }) };
    }),
  } as unknown as OutpostApiClient;
}

describe('Workbench Scratchpad (dual warm editor)', () => {
  let harness: NotesQueueHarness;
  let queryClient: QueryClient;

  beforeEach(async () => {
    jest.spyOn(Dimensions, 'get').mockReturnValue({ width: 1024, height: 768, scale: 2, fontScale: 1 });
    harness = await createNotesQueueHarness();
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    mockDoms.clear();
    mockFocusLog.length = 0;
  });

  afterEach(async () => {
    await cleanup();
    resetToastStore();
    queryClient.clear();
    await harness.cleanup();
    jest.restoreAllMocks();
  });

  it('focuses the editor once the Scratchpad finishes loading when focus was asked for during the load', async () => {
    let releaseLoad: () => void = () => undefined;
    const loadGate = new Promise<void>((resolve) => {
      releaseLoad = resolve;
    });
    const apiClient = {
      GET: jest.fn(async () => {
        await loadGate;
        return { data: { content: 'Loaded later', etag: '"s1"' }, response: new Response(null, { status: 200 }) };
      }),
    } as unknown as OutpostApiClient;
    const tree = (focusRequest: number) => (
      <SafeAreaProvider
        initialMetrics={{
          frame: { x: 0, y: 0, width: 1024, height: 768 },
          insets: { top: 0, right: 0, bottom: 0, left: 0 },
        }}
      >
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <ScratchpadView
            surface="workbench"
            autoFocus={false}
            focusRequest={focusRequest}
            apiClient={apiClient}
            queueEngine={harness.engine}
            notesStagingStore={harness.notesStagingStore}
            isOffline={false}
            onOpenNote={jest.fn()}
            notify={jest.fn()}
          />
        </ThemeProvider>
      </SafeAreaProvider>
    );

    const view = await render(tree(0));
    expect(screen.getByTestId('workbench-scratchpad-loading')).toBeTruthy();
    // Universal Create → Scratchpad (or a tab tap) asks for focus while it is still loading.
    await view.rerender(tree(1));
    expect(mockFocusLog).toEqual([]);

    await act(async () => releaseLoad());
    await waitFor(() => expect(mockDoms.get('workbench')?.doc()).toBe('Loaded later'));
    expect(mockFocusLog).toContain('workbench');

    await view.unmount();
    getSharedScratchpadSession({
      engine: harness.engine,
      stagingStore: harness.notesStagingStore,
      transport: createApiScratchpadTransport(apiClient),
    }).dispose();
  });

  it('stays live-synced with the Notes Scratchpad in its own warm editor, both ways', async () => {
    const apiClient = fakeApiClient('Shared text');
    const tree = (tab: WorkbenchTab) => (
      <QueryClientProvider client={queryClient}>
        <SafeAreaProvider
          initialMetrics={{
            frame: { x: 0, y: 0, width: 1024, height: 768 },
            insets: { top: 0, right: 0, bottom: 0, left: 0 },
          }}
        >
          <ThemeProvider initialPaletteId="graphite" initialMode="light">
            <View style={{ flex: 1, flexDirection: 'row' }}>
              <ScratchpadView
                apiClient={apiClient}
                queueEngine={harness.engine}
                notesStagingStore={harness.notesStagingStore}
                isOffline={false}
                onOpenNote={jest.fn()}
                notify={jest.fn()}
              />
              <WorkbenchDrawer
                activeRoute="notes"
                tab={tab}
                onClose={jest.fn()}
                apiClient={apiClient}
                queueEngine={harness.engine}
                notesStagingStore={harness.notesStagingStore}
                isOffline={false}
                timezone="UTC"
                now={() => new Date('2026-12-20T15:00:00Z')}
              />
            </View>
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>
    );

    const view = await render(tree('scratchpad'));

    // Two separate warm editors: Notes' and Workbench's.
    await waitFor(() => {
      expect(mockDoms.get('scratchpad')?.doc()).toBe('Shared text');
      expect(mockDoms.get('workbench')?.doc()).toBe('Shared text');
    });
    expect(screen.getByTestId('mock-dom-scratchpad')).toBeTruthy();
    expect(screen.getByTestId('mock-dom-workbench')).toBeTruthy();

    // Typing in Notes shows up in Workbench…
    await act(async () => mockDoms.get('scratchpad')!.type('Typed in Notes'));
    await waitFor(() => expect(mockDoms.get('workbench')!.doc()).toBe('Typed in Notes'));

    // …and typing in Workbench shows up in Notes.
    await act(async () => mockDoms.get('workbench')!.type('Typed in Workbench'));
    await waitFor(() => expect(mockDoms.get('scratchpad')!.doc()).toBe('Typed in Workbench'));

    // Switching Workbench to Tasks keeps its editor warm (mounted, hidden) and still in sync.
    await view.rerender(tree('tasks'));
    expect(screen.queryByTestId('workbench-scratchpad-pane')).toBeNull();
    expect(screen.getByTestId('mock-dom-workbench', { includeHiddenElements: true })).toBeTruthy();
    await act(async () => mockDoms.get('scratchpad')!.type('While hidden'));
    await waitFor(() => expect(mockDoms.get('workbench')!.doc()).toBe('While hidden'));

    // Both editors write to the one shared session.
    const shared = getSharedScratchpadSession({
      engine: harness.engine,
      stagingStore: harness.notesStagingStore,
      transport: createApiScratchpadTransport(apiClient),
    });
    expect(shared.getSnapshot().content).toBe('While hidden');
    await view.unmount();
    shared.dispose();
  });

  it('routes Workbench Scratchpad notices through global ToastHost instead of a bespoke banner', async () => {
    const apiClient = {
      GET: jest.fn(async (route: string) => {
        if (route === '/api/v1/notes/scratchpad') {
          return {
            data: { content: 'Scratchpad draft line', etag: '"s1"' },
            response: new Response(null, { status: 200 }),
          };
        }
        return { data: { items: [] }, response: new Response(null, { status: 200 }) };
      }),
      POST: jest.fn(async (route: string) => {
        if (route === '/api/v1/notes/scratchpad/save-as-note') {
          return {
            data: {
              note: {
                id: 'note_saved_1',
                title: 'Scratchpad draft line',
                etag: '"n1"',
              },
              etag: '"s2"',
            },
            response: new Response(null, { status: 201 }),
          };
        }
        return { data: {}, response: new Response(null, { status: 200 }) };
      }),
    } as unknown as OutpostApiClient;

    const view = await render(
      <QueryClientProvider client={queryClient}>
        <SafeAreaProvider
          initialMetrics={{
            frame: { x: 0, y: 0, width: 1024, height: 768 },
            insets: { top: 0, right: 0, bottom: 0, left: 0 },
          }}
        >
          <ThemeProvider initialPaletteId="graphite" initialMode="light">
            <WorkbenchDrawer
              activeRoute="tasks"
              onClose={jest.fn()}
              apiClient={apiClient}
              queueEngine={harness.engine}
              notesStagingStore={harness.notesStagingStore}
              isOffline={false}
              timezone="UTC"
              now={() => new Date('2026-12-20T15:00:00Z')}
            />
            <ToastHost />
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(mockDoms.get('workbench')?.doc()).toBe('Scratchpad draft line');
    });

    await fireEvent.press(screen.getByTestId('workbench-scratchpad-save-as-note'));
    await waitFor(() => {
      expect(screen.getByTestId('toast-message')).toBeTruthy();
    });
    expect(screen.queryByTestId('workbench-scratchpad-notice')).toBeNull();

    await view.unmount();
    getSharedScratchpadSession({
      engine: harness.engine,
      stagingStore: harness.notesStagingStore,
      transport: createApiScratchpadTransport(apiClient),
    }).dispose();
  });
});
