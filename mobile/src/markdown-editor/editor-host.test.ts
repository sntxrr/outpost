import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { waitFor } from '@testing-library/react-native';
import { CompletionContext, completionStatus } from '@codemirror/autocomplete';
import { Compartment, EditorSelection } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import {
  completeWikilink,
  createRawExtension,
  createStyledExtension,
  serializeEditorDoc,
  standaloneEditorSurface,
  wikilinkHostAdapter,
} from '@outpost/notes-editor-core';

import { createAutomaticFileCache } from '../storage/automatic-file-cache';
import {
  createNodeBinaryFileStore,
  createNodeSqliteDriver,
  createNodeStorageFilesystem,
} from '../storage/node-sqlite-adapter';
import { openMobileStorage } from '../storage/storage';
import {
  hydrateAttachmentImageDataUrl,
  isAllowedInlineImageDataUrl,
  sniffRasterMime,
} from './attachment-hydration';
import {
  buildMarkdownEditorDomState,
  createDomEditorScope,
  itemLinkSourceAt,
  mergeNoteSuggestions,
  mobilePositionKey,
  parseAttachmentLinkHref,
  planOpenPosition,
  type DomEditorCallbacks,
} from './dom-adapters';
import { installLongPress, type LongPressTarget } from './dom-long-press';
import {
  HostRequestError,
  createDomHostRequester,
  createNativeHostResponder,
  markdownHostFeatures,
  parseMarkdownHostFeatures,
  type MarkdownEditorHost,
} from './host-bridge';
import {
  attachmentMarkdownSource,
  createMobileMarkdownEditorHost,
  mapWorkspaceSearchToItemLinkGroups,
} from './editor-host';
import { planMobileItemLinkOpen, planUnresolvedItemLinkOpen } from './item-link-open';
import { installJsdomGlobals } from './jsdom-test-env';

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const SVG_BYTES = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>');

function manualTimers() {
  let seq = 0;
  const pending = new Map<number, () => void>();
  return {
    set: (fn: () => void) => {
      seq += 1;
      pending.set(seq, fn);
      return seq;
    },
    clear: (handle: unknown) => {
      pending.delete(handle as number);
    },
    fireAll: () => {
      const fns = [...pending.values()];
      pending.clear();
      for (const fn of fns) fn();
    },
    size: () => pending.size,
  };
}

/** Wires a DOM-side requester straight into a native responder, like the Expo bridge does. */
function connectBridge(host: MarkdownEditorHost) {
  const responder = createNativeHostResponder(() => host);
  const requester = createDomHostRequester((requestId, kind, payloadJson) => {
    void responder.answer(requestId, kind, payloadJson).then((response) => requester.deliver(requestId, response));
  });
  return { requester, responder };
}

describe('Markdown host bridge', () => {
  it('round-trips a request to the native host and back', async () => {
    const searchNotes = jest.fn(async (query: string) => [{ target: `Notes/${query}`, label: query }]);
    const { requester } = connectBridge({ searchNotes });

    await expect(requester.request('searchNotes', { query: 'Roadmap' })).resolves.toEqual([
      { target: 'Notes/Roadmap', label: 'Roadmap' },
    ]);
    expect(searchNotes).toHaveBeenCalledWith('Roadmap', expect.any(AbortSignal));
    expect(requester.pendingCount()).toBe(0);
  });

  it('rejects when the host lacks the service or the service throws, without throwing across the bridge', async () => {
    const { requester } = connectBridge({
      resolveNote: async () => {
        throw new Error('offline');
      },
    });
    await expect(requester.request('searchItems', { q: 'x', kinds: ['task'], limit: 6 })).rejects.toBeInstanceOf(
      HostRequestError,
    );
    await expect(requester.request('resolveNote', { target: 'Plan' })).rejects.toMatchObject({ reason: 'failed' });
  });

  it('times out a request native never answers and ignores the late answer', async () => {
    const timers = manualTimers();
    const sent: string[] = [];
    const requester = createDomHostRequester((requestId) => sent.push(requestId), {
      setTimer: timers.set,
      clearTimer: timers.clear,
    });
    const pending = requester.request('searchNotes', { query: 'slow' });
    timers.fireAll();
    await expect(pending).rejects.toMatchObject({ reason: 'timeout' });
    expect(() => requester.deliver(sent[0]!, JSON.stringify({ ok: true, value: [] }))).not.toThrow();
    expect(requester.pendingCount()).toBe(0);
  });

  it('rejects on abort and clears the pending timer', async () => {
    const timers = manualTimers();
    const requester = createDomHostRequester(() => undefined, { setTimer: timers.set, clearTimer: timers.clear });
    const controller = new AbortController();
    const pending = requester.request('searchNotes', { query: 'a' }, controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ reason: 'aborted' });
    expect(timers.size()).toBe(0);
  });

  it('aborts an older search when a newer search of the same kind arrives', async () => {
    const signals: AbortSignal[] = [];
    const responder = createNativeHostResponder(() => ({
      searchItems: (_params, signal) =>
        new Promise((resolve) => {
          signals.push(signal);
          signal.addEventListener('abort', () => resolve([]));
          if (signals.length === 2) resolve([{ kind: 'task', items: [] }]);
        }),
    }));
    const first = responder.answer('r1', 'searchItems', JSON.stringify({ q: 'ma', kinds: ['task'], limit: 6 }));
    const second = responder.answer('r2', 'searchItems', JSON.stringify({ q: 'may', kinds: ['task'], limit: 6 }));
    expect(signals[0]!.aborted).toBe(true);
    await expect(first).resolves.toBe(JSON.stringify({ ok: false }));
    await expect(second).resolves.toBe(JSON.stringify({ ok: true, value: [{ kind: 'task', items: [] }] }));
  });

  it('reports which host services exist as JSON the web view can read', () => {
    const features = parseMarkdownHostFeatures(JSON.stringify(markdownHostFeatures({ searchNotes: async () => [] })));
    expect(features.searchNotes).toBe(true);
    expect(features.resolveAttachment).toBe(false);
    expect(parseMarkdownHostFeatures('not json').searchNotes).toBe(false);
  });
});

describe('mergeNoteSuggestions', () => {
  it('keeps local matches first and adds live results the local list did not have', () => {
    expect(
      mergeNoteSuggestions(
        [{ target: 'Plan', label: 'Plan' }],
        [
          { target: 'plan', label: 'Plan (dup)' },
          { target: 'Planning/Q3', label: 'Q3' },
        ],
      ),
    ).toEqual([
      { target: 'Plan', label: 'Plan' },
      { target: 'Planning/Q3', label: 'Q3' },
    ]);
  });
});

describe('mobile editor state (real EditorView)', () => {
  let env: ReturnType<typeof installJsdomGlobals>;
  beforeAll(() => {
    env = installJsdomGlobals();
  });
  afterAll(() => env.restore());

  function mountSurface(
    surface: 'note' | 'drive' | 'workbench' | 'scratchpad' | 'task',
    doc: string,
    host: MarkdownEditorHost = {},
    callbacks: DomEditorCallbacks = {},
    noteSuggestions: { target: string; label: string }[] = [],
    canAttach?: () => boolean,
  ) {
    const { requester } = connectBridge(host);
    const features = markdownHostFeatures(host);
    const scope = createDomEditorScope({
      surface,
      requester,
      features: () => features,
      noteSuggestions: () => noteSuggestions,
      taskSuggestions: () => [],
      tagSuggestions: () => [],
      ...(canAttach ? { canAttach } : {}),
      callbacks: () => callbacks,
    });
    const modeCompartment = new Compartment();
    const docs: string[] = [];
    const parent = document.createElement('div');
    document.body.appendChild(parent);
    const view = new EditorView({
      state: buildMarkdownEditorDomState({
        surface,
        scope,
        doc,
        mode: 'styled',
        modeCompartment,
        readOnlyCompartment: new Compartment(),
        scopeCompartment: new Compartment(),
        onDocChange: (next) => docs.push(next),
      }),
      parent,
    });
    return {
      view,
      scope,
      docs,
      modeCompartment,
      destroy: () => {
        view.destroy();
        parent.remove();
      },
    };
  }

  it.each(['note', 'drive'] as const)(
    '%s: hides YAML frontmatter in Styled, shows it in Raw, and never rewrites it',
    (surface) => {
      const doc = '---\ntitle: Launch plan\ntags: [q3]\n---\nBody text';
      const { view, docs, modeCompartment, destroy } = mountSurface(surface, doc);
      try {
        expect(view.contentDOM.textContent).not.toContain('title: Launch plan');
        expect(view.contentDOM.textContent).toContain('Body text');

        view.dispatch({ effects: modeCompartment.reconfigure(createRawExtension()) });
        expect(view.contentDOM.textContent).toContain('title: Launch plan');

        view.dispatch({ effects: modeCompartment.reconfigure(createStyledExtension()) });
        view.dispatch({
          changes: { from: view.state.doc.length, insert: '!' },
          userEvent: 'input.type',
        });
        expect(docs.at(-1)).toBe(`${doc}!`);
        expect(serializeEditorDoc(view.state).startsWith('---\ntitle: Launch plan\ntags: [q3]\n---\n')).toBe(true);
      } finally {
        destroy();
      }
    },
  );

  it('autoFocus puts the cursor at the very end (after hidden frontmatter); otherwise the remembered spot comes back', () => {
    const remembered = { anchor: 5, head: 7, scrollTop: 300, scrollLeft: 0, topPos: 4, topOffset: 2 };
    expect(planOpenPosition({ autoFocus: true, rememberedPosition: remembered }, 40)).toEqual({ kind: 'focus-end' });
    expect(planOpenPosition({ autoFocus: true, readOnly: true, rememberedPosition: remembered }, 40)).toMatchObject({
      kind: 'restore',
      anchor: 5,
      head: 7,
      scrollTop: 300,
      scrollAnchor: { topPos: 4, topOffset: 2 },
    });
    expect(planOpenPosition({ rememberedPosition: { ...remembered, anchor: 90, head: 95 } }, 40)).toMatchObject({
      anchor: 40,
      head: 40,
    });
    expect(planOpenPosition({}, 40)).toEqual({ kind: 'none' });
    expect(planOpenPosition({ rememberedPosition: remembered, selection: { anchor: 0, head: 0 } }, 40)).toEqual({
      kind: 'none',
    });

    const doc = '---\ntitle: Plan\n---\nFirst line\nLast line';
    const { view, destroy } = mountSurface('note', doc);
    try {
      expect(view.state.selection.main.head).toBeLessThan(doc.length);
      view.dispatch({ selection: EditorSelection.cursor(view.state.doc.length) });
      expect(view.state.sliceDoc(view.state.selection.main.head - 9, view.state.selection.main.head)).toBe('Last line');
    } finally {
      destroy();
    }
  });

  it('workbench and scratchpad use the standalone editor with their own surface and position keys', () => {
    for (const surface of ['workbench', 'scratchpad'] as const) {
      const { view, destroy } = mountSurface(surface, 'Scratch');
      try {
        expect(view.state.facet(standaloneEditorSurface)).toBe(surface);
      } finally {
        destroy();
      }
    }
    expect(mobilePositionKey('workbench', 'x')).not.toBe(mobilePositionKey('scratchpad', 'x'));
    expect(mobilePositionKey('note', 'nte_1')).toBe('note:nte_1');
  });

  it('`[[` suggestions fall back to live search when the preloaded list has no match', async () => {
    const searchNotes = jest.fn(async () => [{ target: 'Projects/Quarterly review', label: 'Quarterly review' }]);
    const { view, destroy } = mountSurface('note', '', { searchNotes }, {}, [{ target: 'Groceries', label: 'Groceries' }]);
    try {
      const adapter = view.state.facet(wikilinkHostAdapter)!;
      const suggestions = await adapter.suggestNotes('quarterly re', new AbortController().signal);
      expect(suggestions.map((s) => s.target)).toEqual(['Projects/Quarterly review']);

      view.dispatch({ changes: { from: 0, insert: '[[quarterly re' }, selection: EditorSelection.cursor(14) });
      const result = await completeWikilink(new CompletionContext(view.state, 14, false));
      expect(result?.options.map((o) => o.label)).toContain('Quarterly review');
    } finally {
      destroy();
    }
  });

  it('renders an attachment image only from a raster data: URL that native produced', async () => {
    const dataUrl = 'data:image/png;base64,iVBORw0KGgo=';
    const resolveAttachment = jest.fn(async ({ target }: { target: string }) =>
      target === 'chart.png'
        ? { id: 'itm_chart', name: 'chart.png', modified_at: '2026-12-01T00:00:00Z', size_bytes: 10, image_data_url: dataUrl }
        : { id: 'itm_logo', name: 'logo.svg', image_data_url: 'data:image/svg+xml;base64,PHN2Zz4=' },
    );
    const { view, destroy } = mountSurface('note', 'Intro\n\n![[chart.png]]\n\n![[logo.png]]\n', { resolveAttachment });
    try {
      await waitFor(() => {
        const images = view.dom.querySelectorAll('.cm-note-attachment img');
        expect(images).toHaveLength(1);
        expect(images[0]!.getAttribute('src')).toBe(dataUrl);
      });
      await waitFor(() => expect(view.dom.textContent).toContain('Image unavailable'));
    } finally {
      destroy();
    }
  });

  it('opens Item Links through native with the full URI and label', () => {
    const openItemLink = jest.fn();
    const doc = 'See [Ship it](outpost-item://task/tsk_42) today';
    const { view, scope, destroy } = mountSurface('note', doc, {}, { openItemLink });
    try {
      scope.itemLinks.open(
        { kind: 'task', targetID: 'tsk_42', rawURI: 'outpost-item://task/tsk_42' },
        'Ship it',
      );
      expect(openItemLink).toHaveBeenCalledWith('outpost-item://task/tsk_42', 'Ship it');
      const source = itemLinkSourceAt(view.state, doc.indexOf('[Ship'));
      expect(source).toMatchObject({ uri: 'outpost-item://task/tsk_42', label: 'Ship it', source: '[Ship it](outpost-item://task/tsk_42)' });
      expect(itemLinkSourceAt(view.state, 0)).toBeNull();
    } finally {
      destroy();
    }
  });

  it('Task descriptions never get `@` Item Link autocomplete or attachments', () => {
    const { scope, destroy } = mountSurface('task', '');
    try {
      expect(scope.itemLinkAutocomplete).toBeUndefined();
      expect(scope.attachments).toBeUndefined();
    } finally {
      destroy();
    }
  });

  it('inserts native attach results at the remembered spot even after earlier edits', () => {
    const requestAttach = jest.fn();
    const { view, scope, destroy } = mountSurface('note', 'Hello\nWorld', {}, { requestAttach });
    try {
      const token = scope.attachmentRanges.begin(view, 5, 5)!;
      expect(requestAttach).toHaveBeenCalledWith(token, '');
      view.dispatch({ changes: { from: 0, insert: 'Oh. ' } });
      expect(scope.attachmentRanges.complete(view, token, ' ![[photo.jpg]]')).toBe(true);
      expect(view.state.doc.toString()).toBe('Oh. Hello ![[photo.jpg]]\nWorld');
      expect(scope.attachmentRanges.complete(view, token, 'again')).toBe(false);
    } finally {
      destroy();
    }
  });

  it('keeps non-image attachment links inside the editor and routes them to native', () => {
    const { scope, destroy } = mountSurface('drive', '');
    try {
      const href = scope.attachments!.downloadURL!({ id: 'itm/1 a', name: 'Spec.pdf' });
      expect(href.startsWith('#')).toBe(true);
      expect(parseAttachmentLinkHref(href)).toBe('itm/1 a');
      expect(parseAttachmentLinkHref('https://example.com')).toBeNull();
    } finally {
      destroy();
    }
  });

  it('offers no attach entry point when native has nowhere to attach from, and drops pending requests on a document switch', () => {
    let attachable = false;
    const requestAttach = jest.fn();
    const { view, scope, destroy } = mountSurface('note', 'Hello', {}, { requestAttach }, [], () => attachable);
    try {
      expect(scope.attachments!.openPicker).toBeUndefined();
      expect(scope.attachmentRanges.begin(view, 5, 5)).toBeNull();
      expect(requestAttach).not.toHaveBeenCalled();

      attachable = true;
      expect(scope.attachments!.openPicker).toBeDefined();
      const token = scope.attachmentRanges.begin(view, 5, 5)!;
      expect(requestAttach).toHaveBeenCalledWith(token, '');
      scope.attachmentRanges.cancelAll();
      expect(scope.attachmentRanges.complete(view, token, '![[late.png]]')).toBe(false);
      expect(view.state.doc.toString()).toBe('Hello');
    } finally {
      destroy();
    }
  });

  it('reopens `[[` and `@` menus after writing input, but not for paste, undo, sync, code, or `@` on Tasks', async () => {
    const host: MarkdownEditorHost = {
      searchNotes: jest.fn(async () => []),
      searchItems: jest.fn(async () => []),
    };
    // The plugin restarts completion in a microtask; wait for exactly that.
    const microtask = () => new Promise<void>((resolve) => queueMicrotask(resolve));
    const statusAfter = async (
      surface: 'note' | 'task',
      doc: string,
      insert: string,
      userEvent?: string,
    ) => {
      const { view, destroy } = mountSurface(surface, doc, host);
      try {
        view.dispatch({
          changes: { from: doc.length, insert },
          selection: EditorSelection.cursor(doc.length + insert.length),
          ...(userEvent ? { userEvent } : {}),
        });
        await microtask();
        return completionStatus(view.state);
      } finally {
        destroy();
      }
    };
    expect(await statusAfter('note', 'See [[Meet', 'ing', 'input')).not.toBeNull();
    expect(await statusAfter('note', 'Ask @ma', 'ya', 'input')).not.toBeNull();
    expect(await statusAfter('note', 'See [[Meet', 'ing', 'input.paste')).toBeNull();
    expect(await statusAfter('note', 'See [[Meet', 'ing', 'undo')).toBeNull();
    expect(await statusAfter('note', 'See [[Meet', 'ing')).toBeNull();
    expect(await statusAfter('note', '```\n[[Meet', 'ing', 'input')).toBeNull();
    expect(await statusAfter('task', 'Ask @ma', 'ya', 'input')).toBeNull();
    expect(await statusAfter('task', 'See [[Meet', 'ing', 'input')).not.toBeNull();
  });

  it('persists positions through native and reads seeded positions back', () => {
    const savePosition = jest.fn();
    const { scope, destroy } = mountSurface('note', 'abc', {}, { savePosition });
    try {
      const position = { anchor: 2, head: 2, scrollTop: 40, scrollLeft: 0 };
      scope.positionStore.save('mobile', 'note:nte_1', position);
      expect(savePosition).toHaveBeenCalledWith('note:nte_1', JSON.stringify(position));
      scope.seedPosition('note:nte_2', { anchor: 1, head: 1, scrollTop: 0, scrollLeft: 0 });
      expect(scope.positionStore.read('mobile', 'note:nte_2')?.anchor).toBe(1);
    } finally {
      destroy();
    }
  });

  describe('long-press', () => {
    function touch(target: Element, type: string, x = 10, y = 10, cancelable = true) {
      const event = new env.dom.window.Event(type, { bubbles: true, cancelable }) as unknown as TouchEvent;
      Object.defineProperty(event, 'touches', { value: type === 'touchend' ? [] : [{ clientX: x, clientY: y }] });
      target.dispatchEvent(event);
      return event;
    }

    function setup() {
      const root = document.createElement('div');
      root.innerHTML =
        '<span class="cm-styled-tag" data-tag="project/alpha">#project/alpha</span>' +
        '<span class="cm-styled-item-link"><button class="cm-styled-item-link-trigger">Ship it</button></span>';
      document.body.appendChild(root);
      const timers = manualTimers();
      const presses: LongPressTarget[] = [];
      const dispose = installLongPress(root, {
        onLongPress: (target) => presses.push(target),
        resolveItemLinkUri: () => 'outpost-item://task/tsk_1',
        timers,
      });
      return { root, timers, presses, dispose };
    }

    it('fires for a held tag and cancels the tap that would follow, without eating the next click', () => {
      const { root, timers, presses, dispose } = setup();
      const tag = root.querySelector('.cm-styled-tag')!;
      const clicked = jest.fn();
      root.addEventListener('click', clicked);
      touch(tag, 'touchstart');
      timers.fireAll();
      expect(presses).toEqual([{ kind: 'tag', tag: 'project/alpha' }]);
      const end = touch(tag, 'touchend');
      expect(end.defaultPrevented).toBe(true);
      // A later trackpad or mouse click (no touch) still goes through.
      tag.dispatchEvent(new env.dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
      expect(clicked).toHaveBeenCalledTimes(1);
      dispose();
      root.remove();
    });

    it('swallows the click itself when the browser will not let the touchend be cancelled', () => {
      const { root, timers, dispose } = setup();
      const tag = root.querySelector('.cm-styled-tag')!;
      const clicked = jest.fn();
      root.addEventListener('click', clicked);
      touch(tag, 'touchstart');
      timers.fireAll();
      touch(tag, 'touchend', 10, 10, false);
      tag.dispatchEvent(new env.dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
      expect(clicked).not.toHaveBeenCalled();
      tag.dispatchEvent(new env.dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
      expect(clicked).toHaveBeenCalledTimes(1);
      dispose();
      root.remove();
    });

    it('cancels when the finger moves (scrolling) and leaves plain taps alone', () => {
      const { root, timers, presses, dispose } = setup();
      const link = root.querySelector('.cm-styled-item-link-trigger')!;
      touch(link, 'touchstart', 10, 10);
      touch(link, 'touchmove', 10, 40);
      timers.fireAll();
      expect(presses).toEqual([]);

      const clicked = jest.fn();
      root.addEventListener('click', clicked);
      touch(link, 'touchstart');
      touch(link, 'touchend');
      link.dispatchEvent(new env.dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
      expect(clicked).toHaveBeenCalledTimes(1);

      touch(link, 'touchstart');
      timers.fireAll();
      expect(presses[0]).toMatchObject({ kind: 'item-link', uri: 'outpost-item://task/tsk_1', label: 'Ship it' });
      dispose();
      root.remove();
    });
  });
});

describe('attachment image hydration through the LRU cache', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-md-images-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  async function openCache() {
    const filesystem = createNodeStorageFilesystem();
    const storage = await openMobileStorage({
      roots: {
        persistentBaseDir: path.join(tempDir, 'persistent'),
        cacheBaseDir: path.join(tempDir, 'caches'),
        handoffBaseDir: path.join(tempDir, 'handoff'),
      },
      scope: { instanceUrl: 'https://outpost.example.test', userId: 'usr_md' },
      driver: createNodeSqliteDriver(),
      filesystem,
    });
    const cache = createAutomaticFileCache({
      cacheStore: storage.cache,
      automaticCacheDir: storage.layout.automaticCacheDir,
      filesystem,
      binaryFiles: createNodeBinaryFileStore(),
    });
    return { storage, cache };
  }

  function respondWith(bytes: Uint8Array, contentType: string) {
    return jest.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
      new Response(bytes as BodyInit, { status: 200, headers: { 'content-type': contentType, etag: '"v1"' } }),
    );
  }

  it('downloads once with the Bearer token on the native request, then serves offline from cache', async () => {
    const { storage, cache } = await openCache();
    try {
      const fetchImpl = respondWith(PNG_BYTES, 'image/png');
      const input = {
        attachmentId: 'itm_chart',
        versionKey: 'itm_chart:2026-12-01:12',
        instanceUrl: 'https://outpost.example.test/app',
        getAccessToken: async () => 'secret-token',
        cache,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      };
      const first = await hydrateAttachmentImageDataUrl(input);
      expect(first).toMatch(/^data:image\/png;base64,/);
      expect(isAllowedInlineImageDataUrl(first)).toBe(true);
      expect(first).not.toContain('secret-token');
      const [url, init] = fetchImpl.mock.calls[0]!;
      expect(String(url)).toBe('https://outpost.example.test/api/v1/drive/items/itm_chart/content');
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer secret-token');

      const offline = jest.fn(async () => {
        throw new Error('offline');
      });
      const second = await hydrateAttachmentImageDataUrl({ ...input, fetchImpl: offline as unknown as typeof fetch });
      expect(second).toBe(first);
      expect(offline).not.toHaveBeenCalled();
    } finally {
      await storage.close();
    }
  });

  it('shares one download when the same image is embedded twice, so neither copy goes missing', async () => {
    const { storage, cache } = await openCache();
    try {
      const fetchImpl = respondWith(PNG_BYTES, 'image/png');
      const input = {
        attachmentId: 'itm_twice',
        versionKey: 'itm_twice:2026-12-01:12',
        instanceUrl: 'https://outpost.example.test',
        getAccessToken: async () => 'secret-token',
        cache,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      };
      const [first, second] = await Promise.all([
        hydrateAttachmentImageDataUrl(input),
        hydrateAttachmentImageDataUrl(input),
      ]);
      expect(first).toMatch(/^data:image\/png;base64,/);
      expect(second).toBe(first);
      expect(fetchImpl).toHaveBeenCalledTimes(1);

      const nonHttp = await hydrateAttachmentImageDataUrl({ ...input, versionKey: 'v2', instanceUrl: 'file:///etc' });
      expect(nonHttp).toBeNull();
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    } finally {
      await storage.close();
    }
  });

  it('refuses SVG and mislabeled files whatever the Content-Type says, and oversized images', async () => {
    const { storage, cache } = await openCache();
    try {
      const base = {
        instanceUrl: 'https://outpost.example.test',
        getAccessToken: async () => 'token',
        cache,
      };
      await expect(
        hydrateAttachmentImageDataUrl({
          ...base,
          attachmentId: 'itm_svg',
          versionKey: 'v1',
          fetchImpl: respondWith(SVG_BYTES, 'image/png') as unknown as typeof fetch,
        }),
      ).resolves.toBeNull();
      await expect(
        hydrateAttachmentImageDataUrl({
          ...base,
          attachmentId: 'itm_big',
          versionKey: 'v1',
          maxBytes: 4,
          fetchImpl: respondWith(PNG_BYTES, 'image/png') as unknown as typeof fetch,
        }),
      ).resolves.toBeNull();
      await expect(
        hydrateAttachmentImageDataUrl({
          ...base,
          attachmentId: 'itm_none',
          versionKey: 'v1',
          getAccessToken: async () => null,
          fetchImpl: respondWith(PNG_BYTES, 'image/png') as unknown as typeof fetch,
        }),
      ).resolves.toBeNull();
    } finally {
      await storage.close();
    }
  });

  it('allows only raster data: URLs into the web view', () => {
    expect(isAllowedInlineImageDataUrl('data:image/png;base64,iVBORw0KGgo=')).toBe(true);
    expect(isAllowedInlineImageDataUrl('data:image/svg+xml;base64,PHN2Zz4=')).toBe(false);
    expect(isAllowedInlineImageDataUrl('https://outpost.example.test/api/v1/drive/items/x/content')).toBe(false);
    expect(isAllowedInlineImageDataUrl('data:image/png;base64,"><script>')).toBe(false);
    expect(sniffRasterMime(SVG_BYTES)).toBeNull();
    expect(sniffRasterMime(PNG_BYTES)).toBe('image/png');
  });
});

type FakeCall = { method: 'GET' | 'POST'; path: string; init: { params?: { path?: Record<string, string>; query?: Record<string, unknown> }; body?: unknown } };

function fakeApiClient(routes: Record<string, (call: FakeCall) => { status?: number; data?: unknown }>) {
  const calls: FakeCall[] = [];
  const handle = (method: 'GET' | 'POST') => async (path: string, init: FakeCall['init'] = {}) => {
    const call = { method, path, init };
    calls.push(call);
    const route = routes[`${method} ${path}`];
    const out = route ? route(call) : { status: 404 };
    const status = out.status ?? 200;
    return { data: status < 300 ? out.data : undefined, response: new Response(null, { status }) };
  };
  return { client: { GET: handle('GET'), POST: handle('POST') } as never, calls };
}

describe('default mobile editor host', () => {
  it('maps Workspace search into `@` groups in the same order as web, skipping drafts, trash and deleted tasks', () => {
    const groups = mapWorkspaceSearchToItemLinkGroups({
      notes: [{ id: 'nte_1', title: 'Plan', path: 'Notes/Plan.md' }],
      drive: [
        { id: 'itm_1', name: 'deck.pdf', kind: 'file', path: 'Docs/deck.pdf' },
        { id: 'itm_2', name: 'old.pdf', kind: 'file', in_trash: true },
        { id: 'fld_1', name: 'Docs', kind: 'folder' },
      ],
      calendar: [{ id: 'evt_1', calendar: 'Work', start: '2026-12-21T09:00:00Z', recurrence_id: 'r1', summary_highlight: { text: 'Standup' } }],
      mail: [
        { id: 'msg_1', subject: 'Hello', from: { name: 'Maya' }, folder_name: 'Inbox' },
        { id: 'drf_1', subject: 'Draft', is_draft: true },
      ],
      contacts: [{ id: 'cnt_1', emails: ['maya@example.test'] }],
      tasks: [
        { id: 'tsk_1', ref: 'T-1', title: 'Ship', column_name: 'Doing' },
        { id: 'tsk_2', ref: 'T-2', title: 'Gone', deleted_at: '2026-12-01' },
      ],
    } as never);
    expect(groups.map((g) => g.kind)).toEqual(['note', 'file', 'event', 'email', 'contact', 'task']);
    expect(groups[1]!.items.map((i) => i.targetID)).toEqual(['itm_1']);
    expect(groups[2]!.items[0]).toMatchObject({ recurrenceID: 'r1', date: '2026-12-21', subtitle: 'Work · 2026-12-21' });
    expect(groups[3]!.items).toHaveLength(1);
    expect(groups[4]!.items[0]!.title).toBe('maya@example.test');
    expect(groups[5]!.items).toEqual([{ kind: 'task', targetID: 'tsk_1', title: 'Ship', taskRef: 'T-1', subtitle: 'T-1 · Doing' }]);
  });

  it('formats attachment Markdown like web', () => {
    expect(attachmentMarkdownSource('Notes/Plan.md', { name: 'a.png', path: 'Notes/attachments/a.png', wiki_target: 'a.png' }, true, 'wiki')).toBe('![[a.png]]');
    expect(attachmentMarkdownSource('Notes/Plan.md', { name: 'a b.png', path: 'Notes/attachments/a b.png' }, true, 'relative')).toBe('![](attachments/a%20b.png)');
    expect(attachmentMarkdownSource('Notes/Plan.md', { name: 'Spec [v2].pdf', path: 'Docs/Spec [v2].pdf' }, false, 'wiki')).toBe('[Spec \\[v2\\].pdf](../Docs/Spec%20%5Bv2%5D.pdf)');
  });

  it('standalone surfaces resolve `[[` against an anchor Note and refresh it once when it was deleted', async () => {
    let anchor = 'nte_old';
    const { client, calls } = fakeApiClient({
      'GET /api/v1/notes': () => ({ data: { items: [{ id: anchor }] } }),
      'GET /api/v1/notes/{id}/wikilink-suggestions': (call) =>
        call.init.params?.path?.id === 'nte_new'
          ? { data: { items: [{ target: 'Plan', label: 'Plan', path: 'Notes/Plan.md' }] } }
          : { status: 404 },
    });
    const host = createMobileMarkdownEditorHost({ apiClient: client });
    const first = host.searchNotes!('Pl', new AbortController().signal);
    anchor = 'nte_new';
    await expect(first).resolves.toEqual([{ target: 'Plan', label: 'Plan', path: 'Notes/Plan.md' }]);
    expect(calls.filter((c) => c.path === '/api/v1/notes')).toHaveLength(2);
    expect(host.resolveAttachment).toBeUndefined();
  });

  it('resolves a Note attachment with its image pixels from the LRU cache and no token in the result', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-md-host-'));
    const filesystem = createNodeStorageFilesystem();
    const storage = await openMobileStorage({
      roots: {
        persistentBaseDir: path.join(tempDir, 'persistent'),
        cacheBaseDir: path.join(tempDir, 'caches'),
        handoffBaseDir: path.join(tempDir, 'handoff'),
      },
      scope: { instanceUrl: 'https://outpost.example.test', userId: 'usr_host' },
      driver: createNodeSqliteDriver(),
      filesystem,
    });
    try {
      const cache = createAutomaticFileCache({
        cacheStore: storage.cache,
        automaticCacheDir: storage.layout.automaticCacheDir,
        filesystem,
        binaryFiles: createNodeBinaryFileStore(),
      });
      const { client } = fakeApiClient({
        'GET /api/v1/notes/{id}/attachment': (call) =>
          call.init.params?.query?.item_id === 'itm_pic'
            ? { data: { id: 'itm_pic', name: 'pic.png', path: 'Notes/attachments/pic.png', wiki_target: 'pic.png', size_bytes: 12 } }
            : { data: { id: 'itm_pic', name: 'pic.png', path: 'Notes/attachments/pic.png', modified_at: '2026-12-01T00:00:00Z', size_bytes: 12 } },
      });
      const fetchImpl = jest.fn(async () => new Response(PNG_BYTES as BodyInit, { status: 200, headers: { 'content-type': 'image/png' } }));
      const host = createMobileMarkdownEditorHost({
        apiClient: client,
        noteId: 'nte_1',
        notePath: 'Notes/Plan.md',
        automaticFileCache: cache,
        instanceUrl: 'https://outpost.example.test',
        getAccessToken: async () => 'secret-token',
        fetchImpl: fetchImpl as unknown as typeof fetch,
      });
      const resolved = await host.resolveAttachment!({ target: 'pic.png', syntax: 'wiki' }, new AbortController().signal);
      expect(resolved).toMatchObject({ id: 'itm_pic', name: 'pic.png' });
      expect(isAllowedInlineImageDataUrl(resolved?.image_data_url)).toBe(true);
      expect(JSON.stringify(resolved)).not.toContain('secret-token');
      await expect(host.attachmentSourceForItem!('itm_pic', new AbortController().signal)).resolves.toBe('![[pic.png]]');
    } finally {
      await storage.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('looks up tapped links and live `[[T-` tasks through the API, and skips images too big to inline', async () => {
    const { client, calls } = fakeApiClient({
      'POST /api/v1/notes/resolve-item-link': () => ({
        data: { kind: 'email', status: 'live', target_id: 'msg_9', title: 'Re: Plan', canonical_uri: 'outpost-item://email/msg_9?mid=a%40b' },
      }),
      'GET /api/v1/search': () => ({
        data: { tasks: [{ id: 'tsk_1', ref: 'T-12', title: 'Ship' }, { id: 'tsk_2', ref: 'T-13', title: 'Gone', deleted_at: '2026-12-01' }] },
      }),
      'GET /api/v1/notes/{id}/attachment': () => ({
        data: { id: 'itm_huge', name: 'huge.png', path: 'Notes/huge.png', size_bytes: 50 * 1024 * 1024 },
      }),
    });
    const fetchImpl = jest.fn();
    const host = createMobileMarkdownEditorHost({
      apiClient: client,
      noteId: 'nte_1',
      notePath: 'Notes/Plan.md',
      automaticFileCache: {} as never,
      instanceUrl: 'https://outpost.example.test',
      getAccessToken: async () => 'secret-token',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const signal = new AbortController().signal;

    const resolved = await host.resolveItemLink!({ kind: 'email', targetID: 'msg_1', fallbackKey: 'a@b' }, signal);
    expect(resolved?.canonical_uri).toBe('outpost-item://email/msg_9?mid=a%40b');
    const post = calls.find((c) => c.path === '/api/v1/notes/resolve-item-link')!;
    expect(post.init.body).toEqual({ kind: 'email', target_id: 'msg_1', fallback_key: 'a@b' });

    await expect(host.searchTasks!('T-1', signal)).resolves.toEqual([{ id: 'tsk_1', ref: 'T-12', title: 'Ship' }]);
    expect(calls.find((c) => c.path === '/api/v1/search')!.init.params?.query).toMatchObject({ q: 'T-1', kinds: 'task' });

    const huge = await host.resolveAttachment!({ target: 'huge.png', syntax: 'wiki' }, signal);
    expect(huge?.image_data_url ?? null).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('opening a tapped Item Link', () => {
  const base = { canonical_uri: 'outpost-item://email/msg_2', target_id: 'msg_2', title: 'Moved thread' };

  it('follows the healed link, explains deleted and trashed items, and routes Notes and files to their screens', () => {
    expect(planMobileItemLinkOpen({ ...base, kind: 'email', status: 'live' }, { kind: 'email' }, 'Old title')).toEqual({
      kind: 'link',
      uri: 'outpost-item://email/msg_2',
      label: 'Moved thread',
    });
    expect(planMobileItemLinkOpen({ ...base, kind: 'email', status: 'deleted', title: '' }, { kind: 'email' }, 'x')).toEqual({
      kind: 'notice',
      message: 'This email was deleted.',
    });
    expect(planMobileItemLinkOpen({ ...base, kind: 'task', status: 'trashed' }, { kind: 'task' }, 'x')).toMatchObject({
      kind: 'link',
      status: 'trashed',
      message: 'This task is in the trash.',
    });
    expect(
      planMobileItemLinkOpen({ ...base, kind: 'file', status: 'live', in_note_folder: true, target_id: 'nte_5' }, { kind: 'file' }, 'x'),
    ).toEqual({ kind: 'note', id: 'nte_5', title: 'Moved thread' });
    expect(planMobileItemLinkOpen({ ...base, kind: 'note', status: 'trashed' }, { kind: 'note' }, 'x')).toEqual({
      kind: 'notice',
      message: 'This note is in the trash.',
    });
    expect(planMobileItemLinkOpen({ ...base, kind: 'file', status: 'live', target_id: 'itm_3' }, { kind: 'file' }, 'x')).toMatchObject({
      kind: 'file',
      id: 'itm_3',
    });
    expect(planUnresolvedItemLinkOpen({ kind: 'contact', targetID: 'cnt_1', rawURI: 'outpost-item://contact/cnt_1' }, 'Maya')).toEqual({
      kind: 'link',
      uri: 'outpost-item://contact/cnt_1',
      label: 'Maya',
    });
  });
});

describe('mobile Styled Markdown touch checkboxes (~22px visual in ~40x40px tap target)', () => {
  let env: ReturnType<typeof installJsdomGlobals>;
  beforeAll(() => {
    env = installJsdomGlobals();
  });
  afterAll(() => env.restore());

  it('allocates a 40px (2.5em) marker box on mobile task lines, indents nested items past it, and toggles cleanly', () => {
    const doc = '- [ ] Buy milk\n  - [ ] Oat milk';
    const { requester } = connectBridge({});
    const scope = createDomEditorScope({
      surface: 'note',
      requester,
      features: () => markdownHostFeatures({}),
      noteSuggestions: () => [],
      taskSuggestions: () => [],
      tagSuggestions: () => [],
      callbacks: () => ({}),
    });
    const parent = document.createElement('div');
    document.body.appendChild(parent);
    const view = new EditorView({
      state: buildMarkdownEditorDomState({
        surface: 'note',
        scope,
        doc,
        mode: 'styled',
        modeCompartment: new Compartment(),
        readOnlyCompartment: new Compartment(),
        scopeCompartment: new Compartment(),
      }),
      parent,
    });
    try {
      const lines = Array.from(view.dom.querySelectorAll<HTMLElement>('.cm-line.cm-styled-list-line'));
      expect(lines).toHaveLength(2);
      expect(lines[0]!.getAttribute('style')).toContain('--cm-list-marker: 2.5em');
      expect(lines[1]!.getAttribute('style')).toContain('--cm-list-marker: 2.5em');
      // Nested child under a 2.5em mobile checkbox indents by max(2.0, 2.5 + 0.5) = 3em.
      expect(lines[1]!.getAttribute('style')).toContain('--cm-list-indent: 3em');

      const checkboxes = view.dom.querySelectorAll<HTMLInputElement>('input.cm-styled-task');
      expect(checkboxes).toHaveLength(2);
      checkboxes[0]!.checked = true;
      checkboxes[0]!.dispatchEvent(new Event('change', { bubbles: true }));
      expect(serializeEditorDoc(view.state)).toBe('- [x] Buy milk\n  - [ ] Oat milk');
    } finally {
      view.destroy();
      parent.remove();
    }
  });

  it('sizes mobile checkboxes at 22px visual inside a 40x40px tap target in both shared core CSS and mobile DOM CSS', async () => {
    const coreCssPath = path.resolve(__dirname, '../../../packages/notes-editor-core/src/styles/editor.css');
    const domSourcePath = path.resolve(__dirname, './MarkdownEditorDom.tsx');
    const [coreCss, domSource] = await Promise.all([
      readFile(coreCssPath, 'utf8'),
      readFile(domSourcePath, 'utf8'),
    ]);

    for (const css of [coreCss, domSource]) {
      // Mobile profile tap target is 40x40px
      expect(css).toMatch(/\.cm-editor\[data-editor-profile="mobile"\]\s+\.cm-styled-task\s*\{[^}]*inline-size:\s*40px[^}]*block-size:\s*40px/s);
      // Visual box drawn inside the 40x40px input is 22x22px
      expect(css).toMatch(/\.cm-editor\[data-editor-profile="mobile"\]\s+\.cm-styled-task::before\s*\{[^}]*width:\s*22px[^}]*height:\s*22px/s);
    }
  });
});
