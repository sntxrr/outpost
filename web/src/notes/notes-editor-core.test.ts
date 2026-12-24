import { CompletionContext } from '@codemirror/autocomplete';
import { history, insertNewlineAndIndent, redo, undo } from '@codemirror/commands';
import { syntaxTree } from '@codemirror/language';
import { Compartment, EditorSelection, EditorState, Transaction } from '@codemirror/state';
import { EditorView, getTooltip, showTooltip } from '@codemirror/view';
import { describe, expect, it, vi } from 'vitest';
import {
  ancestorListIndentEm,
  attachmentHostAdapter,
  attachmentWidgets,
  caretInsideCompletionTrigger,
  isSentenceStartPrefix,
  markdownReturn,
  MOBILE_TASK_MARKER_WIDTH_EM,
  setBlockStyle,
  TASK_MARKER_WIDTH_EM,
  completeAttachment,
  completeItemLink,
  completeNoteTag,
  completeWikilink,
  createEditorPositionController,
  createEditorRevisionSync,
  createMarkdownEditorHandle,
  createMarkdownEditorState,
  createStandaloneMarkdownState,
  editorProfile,
  externalLinkHostAdapter,
  externalLinkWidgets,
  itemLinkAutocompleteAdapter,
  itemLinkHostAdapter,
  itemLinkWidgets,
  markdownFormatBarCapabilities,
  positionStoreAdapter,
  readMarkdownFormatState,
  serializeEditorDoc,
  syncEditorDoc,
  tagAutocompleteAdapter,
  wikilinkHostAdapter,
  wikilinkWidgets,
  type AttachmentHostAdapter,
  type EditorPosition,
  type ExternalLinkHostAdapter,
  type ItemLinkAutocompleteAdapter,
  type ItemLinkHostAdapter,
  type PositionStoreAdapter,
  type TagAutocompleteAdapter,
  type WikilinkHostAdapter,
} from '@outpost/notes-editor-core';
import {
  loadRecentEmojis,
  loadSkinTone,
  recordRecentEmoji,
  saveSkinTone,
  type EmojiStorage,
} from '@outpost/notes-editor-core/emoji';
import { createNoteSession, type NoteDocument } from '@outpost/notes-editor-core/session';
import { finishParse } from './test-parse';

function createFakeEditorView(initialState: EditorState, options: { composing?: boolean } = {}) {
  let state = finishParse(initialState);
  let composing = options.composing ?? false;
  let compositionStarted = options.composing ?? false;
  let focused = false;
  const listeners = new Map<string, Set<EventListener>>();

  const contentDOM = {
    addEventListener(type: string, fn: EventListener) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: EventListener) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(type: string) {
      for (const fn of listeners.get(type) ?? []) fn({ type } as Event);
    },
    blur() {
      focused = false;
    },
  };

  const scrollDOM = {
    scrollTop: 0,
    scrollLeft: 0,
    scrollHeight: 800,
    scrollWidth: 400,
    clientHeight: 400,
    clientWidth: 400,
    addEventListener() {},
    removeEventListener() {},
  };

  const dom = {
    isConnected: true,
    closest: () => null,
    addEventListener() {},
    removeEventListener() {},
    ownerDocument: {
      defaultView: null,
      addEventListener() {},
      removeEventListener() {},
    },
  };

  const view = {
    get state() {
      return state;
    },
    get composing() {
      return composing;
    },
    get compositionStarted() {
      return compositionStarted;
    },
    setComposing(next: boolean, started = next) {
      composing = next;
      compositionStarted = started;
    },
    get hasFocus() {
      return focused;
    },
    contentDOM,
    scrollDOM,
    dom,
    focus() {
      focused = true;
    },
    setState(next: EditorState) {
      state = finishParse(next);
    },
    dispatch(spec: Parameters<EditorState['update']>[0]) {
      state = finishParse(state.update(spec).state);
    },
    requestMeasure() {},
  };

  return view as unknown as EditorView & {
    setComposing: (next: boolean, started?: boolean) => void;
    contentDOM: { dispatchEvent: (type: string) => void };
  };
}

function createFakeElement(tag: string) {
  const attrs = new Map<string, string>();
  const listeners = new Map<string, Array<(event: any) => void>>();
  const children: any[] = [];
  const el: any = {
    tagName: tag.toUpperCase(),
    className: '',
    textContent: '',
    href: '',
    target: '',
    rel: '',
    title: '',
    type: '',
    download: '',
    disabled: false,
    isConnected: true,
    dataset: {} as Record<string, string>,
    style: {} as Record<string, string>,
    children,
    classList: {
      add(cls: string) {
        el.className = `${el.className} ${cls}`.trim();
      },
    },
    setAttribute(name: string, value: string) {
      attrs.set(name, value);
    },
    getAttribute(name: string) {
      return attrs.get(name) ?? null;
    },
    removeAttribute(name: string) {
      attrs.delete(name);
    },
    append(...nodes: any[]) {
      children.push(...nodes);
    },
    replaceChildren(...nodes: any[]) {
      children.length = 0;
      children.push(...nodes);
    },
    contains(node: any) {
      return children.includes(node);
    },
    closest() {
      return null;
    },
    addEventListener(type: string, fn: (event: any) => void) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type)!.push(fn);
    },
    trigger(type: string, event: any = {}) {
      for (const fn of listeners.get(type) ?? []) fn(event);
    },
  };
  return el;
}

function createFakeDocument() {
  return {
    createElement: (tag: string) => createFakeElement(tag),
    createElementNS: (_ns: string, tag: string) => createFakeElement(tag),
    createTextNode: (text: string) => ({ nodeType: 3, textContent: text }),
  };
}

function collectStateWidgets(state: EditorState): any[] {
  const widgets: any[] = [];
  for (const provider of state.facet(EditorView.decorations)) {
    if (typeof provider === 'function') continue;
    const iter = provider.iter();
    while (iter.value) {
      if (iter.value.spec.widget) widgets.push(iter.value.spec.widget);
      iter.next();
    }
  }
  return widgets;
}

describe('@outpost/notes-editor-core: editorProfile', () => {
  it('defaults to web profile with desktop selection toolbar and enables 16px/44px mobile profile without floating toolbar', () => {
    const webState = createMarkdownEditorState({
      doc: 'Hello world',
      mode: 'styled',
      modeCompartment: new Compartment(),
      initialSelection: { anchor: 0, head: 5 },
    });
    expect(webState.facet(editorProfile)).toBe('web');
    const webAttrs = webState.facet(EditorView.editorAttributes);
    expect(webAttrs.some((a) => typeof a === 'object' && a?.['data-editor-profile'] === 'web')).toBe(true);
    // Desktop web profile shows the floating selection toolbar when text is selected.
    expect(webState.facet(showTooltip).filter(Boolean).length).toBeGreaterThan(0);

    const mobileState = createMarkdownEditorState({
      doc: 'Hello world',
      mode: 'styled',
      profile: 'mobile',
      modeCompartment: new Compartment(),
      initialSelection: { anchor: 0, head: 5 },
    });
    expect(mobileState.facet(editorProfile)).toBe('mobile');
    const mobileAttrs = mobileState.facet(EditorView.editorAttributes);
    expect(mobileAttrs.some((a) => typeof a === 'object' && a?.['data-editor-profile'] === 'mobile')).toBe(true);
    // Mobile profile suppresses the desktop floating selection toolbar so native OS callouts and keyboard bar never collide.
    expect(mobileState.facet(showTooltip).filter(Boolean)).toEqual([]);

    const mobileCss = mobileState.facet(EditorView.styleModule).map((m) => m.getRules()).join('\n');
    expect(mobileCss).toContain('font-size: 16px');
    expect(mobileCss).toContain('min-height: 44px');
  });

  it('supports editorProfile: mobile in standalone task surface with Styled/Raw switching', () => {
    const modeCompartment = new Compartment();
    const state = createStandaloneMarkdownState({
      doc: '# Task Plan\n\n- [ ] Ship editor',
      surface: 'task',
      profile: 'mobile',
      mode: 'styled',
      modeCompartment,
    });
    expect(state.facet(editorProfile)).toBe('mobile');
    const css = state.facet(EditorView.styleModule).map((m) => m.getRules()).join('\n');
    expect(css).toContain('font-size: 16px');
    expect(css).toContain('min-height: 44px');
    expect(getTooltip).toBeTypeOf('function');
  });
});

describe('@outpost/notes-editor-core: pure host-adapter Facets', () => {
  it('routes WikilinkHostAdapter note + task completion, resolution, and creation without QueryClient', async () => {
    const openedNotes: Array<{ id: string; line?: number }> = [];
    const openedTasks: string[] = [];
    const createdTargets: string[] = [];

    const adapter: WikilinkHostAdapter = {
      suggestNotes: async (q) => [{ target: 'Alpha', label: 'Alpha', path: 'Notes/Alpha.md' }].filter(
        (n) => !q || n.label.toLowerCase().includes(q.toLowerCase()),
      ),
      resolveNote: async (target) =>
        target === 'Alpha'
          ? { status: 'resolved', target: { id: 'note_1', name: 'Alpha.md', in_note_folder: true }, heading_line: 4 }
          : { status: 'missing', creatable: true },
      createNote: async (target) => {
        createdTargets.push(target);
        return { id: 'note_created' };
      },
      canCreate: true,
      openNote: (id, line) => openedNotes.push({ id, line }),
      enableTaskLinks: true,
      suggestTasks: async () => [{ id: 'tsk_1', ref: 'T-07', title: 'Write tests' }],
      resolveTask: async (ref) => (ref === 'T-07' ? { ref: 'T-07', title: 'Write tests' } : null),
      openTask: (ref) => openedTasks.push(ref),
    };

    // 1. Autocomplete orders [[T- task links ahead of note links.
    const state = finishParse(createStandaloneMarkdownState({
      doc: 'See [[T-7',
      surface: 'task',
      wikilinks: adapter,
    }));
    const taskRes = await completeWikilink(new CompletionContext(state, state.doc.length, true));
    expect(taskRes?.options[0]?.label).toBe('T-07');

    // 2. Widget resolves a note link via Promise fallback and routes plain click to adapter.openNote.
    const widgetState = finishParse(EditorState.create({
      doc: 'Open [[Alpha]] and [[NewNote]] and [[T-07]]',
      selection: EditorSelection.cursor(0),
      extensions: [
        createMarkdownEditorState({ doc: 'x', mode: 'styled', modeCompartment: new Compartment() }).facet(EditorView.decorations) ? [] : [],
        wikilinkHostAdapter.of(adapter),
        wikilinkWidgets,
      ],
    }));
    // Use createMarkdownEditorState so ObsidianWikilink syntax is parsed.
    const parsedState = finishParse(createMarkdownEditorState({
      doc: 'Open [[Alpha]] and [[NewNote]] and [[T-07]]',
      mode: 'styled',
      modeCompartment: new Compartment(),
      initialSelection: { anchor: 0, head: 0 },
      resourceExtensions: wikilinkHostAdapter.of(adapter),
    }));
    expect(parsedState.facet(wikilinkHostAdapter)).toBe(adapter);

    const fakeDoc = createFakeDocument();
    const fakeView = {
      dom: { ownerDocument: fakeDoc },
      requestMeasure: vi.fn(),
      posAtDOM: () => 5,
    } as unknown as EditorView;

    const decorations = collectStateWidgets(parsedState).filter(
      (w) => typeof w.target === 'string',
    );

    expect(decorations.length).toBeGreaterThanOrEqual(3);
    const alphaDom = decorations[0]!.toDOM(fakeView) as any;
    const newDom = decorations[1]!.toDOM(fakeView) as any;
    const taskDom = decorations[2]!.toDOM(fakeView) as any;

    await vi.waitFor(() => {
      expect(alphaDom.children[0]?.tagName).toBe('A');
      expect(newDom.children[0]?.tagName).toBe('BUTTON');
      // Without host taskHref, task wikilink renders a button (no hardcoded web /tasks/ route).
      expect(taskDom.children[0]?.tagName).toBe('BUTTON');
      expect(taskDom.children[0]?.href).toBe('');
    });

    let prevented = false;
    alphaDom.children[0].trigger('click', {
      button: 0,
      defaultPrevented: false,
      preventDefault: () => { prevented = true; },
    });
    expect(prevented).toBe(true);
    expect(openedNotes).toEqual([{ id: 'note_1', line: 4 }]);

    newDom.children[0].trigger('click', {});
    await vi.waitFor(() => {
      expect(createdTargets).toEqual(['NewNote']);
      expect(openedNotes).toContainEqual({ id: 'note_created', line: undefined });
    });

    taskDom.children[0].trigger('click', {
      button: 0,
      defaultPrevented: false,
      preventDefault: () => {},
    });
    expect(openedTasks).toEqual(['T-07']);
    expect(widgetState).toBeTruthy();
  });

  it('routes ExternalLinkHostAdapter plain clicks to host.open while preserving default anchor behavior when omitted', () => {
    const opened: Array<{ href: string; kind: string }> = [];
    const adapter: ExternalLinkHostAdapter = {
      open: (href, kind) => { opened.push({ href, kind }); },
    };

    const state = finishParse(createMarkdownEditorState({
      doc: 'Visit [Outpost](https://example.test/docs) today.',
      mode: 'styled',
      modeCompartment: new Compartment(),
      initialSelection: { anchor: 0, head: 0 },
      resourceExtensions: [externalLinkHostAdapter.of(adapter), externalLinkWidgets],
    }));

    const fakeDoc = createFakeDocument();
    const fakeView = {
      dom: { ownerDocument: fakeDoc },
      requestMeasure: vi.fn(),
      posAtDOM: () => 6,
    } as unknown as EditorView;

    const extWidgets = collectStateWidgets(state).filter(
      (w) => w.href === 'https://example.test/docs',
    );
    expect(extWidgets.length).toBeGreaterThanOrEqual(1);

    const dom = extWidgets[0]!.toDOM(fakeView) as any;
    const anchor = dom.children[0];
    let prevented = false;
    anchor.trigger('click', {
      button: 0,
      defaultPrevented: false,
      preventDefault: () => { prevented = true; },
      stopPropagation: () => {},
    });
    expect(prevented).toBe(true);
    expect(opened).toEqual([{ href: 'https://example.test/docs', kind: 'markdown' }]);

    // Modifier clicks (e.g. Cmd/Ctrl+click) are not intercepted.
    let modPrevented = false;
    anchor.trigger('click', {
      button: 0,
      metaKey: true,
      defaultPrevented: false,
      preventDefault: () => { modPrevented = true; },
      stopPropagation: () => {},
    });
    expect(modPrevented).toBe(false);
    expect(opened).toHaveLength(1);
  });

  it('routes AttachmentHostAdapter ![[ autocomplete and inline image widget resolution without QueryClient', async () => {
    const selected: string[] = [];
    const adapter: AttachmentHostAdapter = {
      openPicker: vi.fn(),
      selectImage: (_view, _from, _to, id) => selected.push(id),
      searchImages: async () => [{ id: 'img_42', name: 'diagram.png', path: 'Notes/attachments/diagram.png' }],
      resolve: async () => ({ id: 'img_42', name: 'diagram.png', modified_at: '2026-12-20T00:00:00Z', size_bytes: 1234 }),
      contentURL: (att, versionKey) => `https://cdn.local/items/${att.id}?v=${versionKey}`,
    };

    const state = finishParse(createMarkdownEditorState({
      doc: '![[diag',
      mode: 'styled',
      modeCompartment: new Compartment(),
      initialSelection: { anchor: 7, head: 7 },
      resourceExtensions: [attachmentHostAdapter.of(adapter)],
    }));
    const res = await completeAttachment(new CompletionContext(state, 7, true));
    expect(res?.options.map((o) => o.label)).toEqual(['Embed Drive image', 'diagram.png']);

    const widgetState = finishParse(createMarkdownEditorState({
      doc: 'See ![[diagram.png]] here',
      mode: 'styled',
      modeCompartment: new Compartment(),
      initialSelection: { anchor: 0, head: 0 },
      resourceExtensions: [attachmentHostAdapter.of(adapter), attachmentWidgets],
    }));
    const fakeDoc = createFakeDocument();
    const fakeView = {
      dom: { ownerDocument: fakeDoc },
      requestMeasure: vi.fn(),
      posAtDOM: () => 4,
    } as unknown as EditorView;

    const attWidgets = collectStateWidgets(widgetState).filter(
      (w) => w.source === '![[diagram.png]]',
    );
    expect(attWidgets.length).toBeGreaterThanOrEqual(1);
    const dom = attWidgets[0]!.toDOM(fakeView) as any;
    await vi.waitFor(() => {
      expect(dom.children[0]?.children[0]?.tagName).toBe('IMG');
    });
    const img = dom.children[0].children[0];
    expect(img.src).toContain('https://cdn.local/items/img_42?v=');
    expect(selected).toEqual([]);
  });

  it('routes ItemLinkHostAdapter, ItemLinkAutocompleteAdapter, TagAutocompleteAdapter, and PositionStoreAdapter cleanly', async () => {
    const openedItems: string[] = [];
    const itemAdapter: ItemLinkHostAdapter = {
      open: (parsed) => { openedItems.push(`${parsed.kind}:${parsed.targetID}`); },
    };
    const itemAutocomplete: ItemLinkAutocompleteAdapter = {
      getRecentItems: () => [{ kind: 'contact', targetID: 'cnt_1', title: 'Maya Lin', subtitle: 'maya@example.test' }],
      searchItems: async () => [{ kind: 'task', items: [{ kind: 'task', targetID: 'tsk_9', taskRef: 'T-09', title: 'Ship Wave 2' }] }],
      resolveCanonicalURI: async () => ({ canonical_uri: 'outpost-item://email/msg_1' }),
    };
    const tagAdapter: TagAutocompleteAdapter = {
      suggestTags: async () => [{ path: 'work/mobile', count: 5 }],
    };
    const savedPositions = new Map<string, EditorPosition>();
    const positionAdapter: PositionStoreAdapter = {
      read: (userID, itemKey) => savedPositions.get(`${userID}:${itemKey}`),
      save: (userID, itemKey, pos) => { savedPositions.set(`${userID}:${itemKey}`, pos); },
    };

    // 1. Tag autocomplete
    const tagState = finishParse(createMarkdownEditorState({
      doc: 'Hello #wor',
      mode: 'styled',
      modeCompartment: new Compartment(),
      initialSelection: { anchor: 10, head: 10 },
      resourceExtensions: [tagAutocompleteAdapter.of(tagAdapter)],
    }));
    const tagRes = await completeNoteTag(new CompletionContext(tagState, 10, true));
    expect(tagRes?.options.map((o) => o.label)).toEqual(['#work/mobile', 'Create #wor']);

    // 2. Item link autocomplete (recent on bare @ + grouped search on @ship)
    const recentState = finishParse(createMarkdownEditorState({
      doc: 'Ask @',
      mode: 'styled',
      modeCompartment: new Compartment(),
      initialSelection: { anchor: 5, head: 5 },
      resourceExtensions: [itemLinkAutocompleteAdapter.of(itemAutocomplete)],
    }));
    const recentRes = await completeItemLink(new CompletionContext(recentState, 5, true));
    expect(recentRes?.options.map((o) => o.label)).toEqual(['Maya Lin']);

    const searchState = finishParse(createMarkdownEditorState({
      doc: 'See @ship',
      mode: 'styled',
      modeCompartment: new Compartment(),
      initialSelection: { anchor: 9, head: 9 },
      resourceExtensions: [itemLinkAutocompleteAdapter.of(itemAutocomplete)],
    }));
    const searchRes = await completeItemLink(new CompletionContext(searchState, 9, true));
    expect(searchRes?.options.map((o) => o.label)).toEqual(['Ship Wave 2']);

    // 3. Item link widget click
    const linkState = finishParse(createMarkdownEditorState({
      doc: 'See [Maya](outpost-item://contact/cnt_1) now',
      mode: 'styled',
      modeCompartment: new Compartment(),
      initialSelection: { anchor: 0, head: 0 },
      resourceExtensions: [itemLinkHostAdapter.of(itemAdapter), itemLinkWidgets],
    }));
    const fakeDoc = createFakeDocument();
    const fakeView = {
      dom: { ownerDocument: fakeDoc },
      requestMeasure: vi.fn(),
      posAtDOM: () => 4,
    } as unknown as EditorView;
    const linkWidgets = collectStateWidgets(linkState).filter(
      (w) => w.parsed?.targetID === 'cnt_1',
    );
    expect(linkWidgets.length).toBeGreaterThanOrEqual(1);
    const linkDom = linkWidgets[0]!.toDOM(fakeView) as any;
    linkDom.children[0].trigger('click', {
      preventDefault: () => {},
      stopPropagation: () => {},
    });
    expect(openedItems).toEqual(['contact:cnt_1']);

    // 4. PositionStoreAdapter via Facet (zero localStorage)
    const posState = createMarkdownEditorState({
      doc: 'Line 1\nLine 2\nLine 3',
      mode: 'styled',
      modeCompartment: new Compartment(),
      initialSelection: { anchor: 7, head: 7 },
      resourceExtensions: [positionStoreAdapter.of(positionAdapter)],
    });
    const posView = createFakeEditorView(posState);
    const controller = createEditorPositionController(posView, {
      userID: 'u_1',
      itemKey: 'note:n_1',
    });
    controller.flush();
    expect(savedPositions.get('u_1:note:n_1')).toMatchObject({ anchor: 7, head: 7 });
    controller.dispose();
  });
});

describe('@outpost/notes-editor-core: MarkdownEditorHandle commands and JSON serializability', () => {
  it('executes formatting, block styles, indent/outdent, insertText, undo/redo, mode switch, and returns JSON-serializable snapshots', () => {
    const modeCompartment = new Compartment();
    const readOnlyCompartment = new Compartment();
    const initialState = createStandaloneMarkdownState({
      doc: 'hello world',
      surface: 'task',
      profile: 'mobile',
      mode: 'styled',
      modeCompartment,
      readOnlyCompartment,
      initialSelection: { anchor: 0, head: 5 },
    });
    const view = createFakeEditorView(initialState);
    const modes: string[] = [];
    const handle = createMarkdownEditorHandle(view, {
      docKey: 'task:t-1',
      revision: 1,
      initialMode: 'styled',
      modeCompartment,
      readOnlyCompartment,
      standalone: true,
      onModeChange: (m) => modes.push(m),
    });

    // Inline bold + JSON-serializable format state
    expect(handle.execCommand('bold')).toBe(true);
    expect(serializeEditorDoc(view.state)).toBe('**hello** world');
    const snap = handle.getSnapshot();
    const roundTripped = JSON.parse(JSON.stringify(snap));
    expect(roundTripped).toEqual(snap);
    expect(snap.formatState.bold).toBe(true);
    expect(snap.formatState.canUndo).toBe(true);

    // Undo / Redo
    expect(handle.execCommand('undo')).toBe(true);
    expect(serializeEditorDoc(view.state)).toBe('hello world');
    expect(handle.execCommand('redo')).toBe(true);
    expect(serializeEditorDoc(view.state)).toBe('**hello** world');

    // Block style checklist + nested list indent + outdent
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: '- [ ] parent\n**hello** world' },
      selection: EditorSelection.cursor(13),
    });
    expect(handle.execCommand('checklist')).toBe(true);
    expect(serializeEditorDoc(view.state)).toBe('- [ ] parent\n- [ ] **hello** world');
    expect(handle.execCommand('indent')).toBe(true);
    expect(serializeEditorDoc(view.state)).toBe('- [ ] parent\n  - [ ] **hello** world');
    expect(handle.execCommand('outdent')).toBe(true);
    expect(serializeEditorDoc(view.state)).toBe('- [ ] parent\n- [ ] **hello** world');

    // Insert plain UTF-8 emoji text
    view.dispatch({ selection: EditorSelection.cursor(view.state.doc.length) });
    expect(handle.insertText(' 🚀')).toBe(true);
    expect(serializeEditorDoc(view.state)).toBe('- [ ] parent\n- [ ] **hello** world 🚀');

    // Toggle Styled <-> Raw preserving content and selection
    expect(handle.execCommand('toggleMode')).toBe(true);
    expect(modes).toEqual(['raw']);
    expect(handle.getFormatState().mode).toBe('raw');
    expect(readMarkdownFormatState(view.state, { mode: 'raw' }).mode).toBe('raw');
    expect(serializeEditorDoc(view.state)).toBe('- [ ] parent\n- [ ] **hello** world 🚀');

    // Read-only blocks editing commands
    handle.setReadOnly(true);
    expect(handle.getFormatState().readOnly).toBe(true);
    expect(handle.execCommand('italic')).toBe(false);
    expect(handle.insertText('blocked')).toBe(false);
    handle.setReadOnly(false);

    // Focus positions & blur
    handle.focus('all');
    expect(handle.getFormatState().selection).toEqual({ anchor: 0, head: view.state.doc.length });
    expect(handle.getFormatState().isFocused).toBe(true);
    handle.blur();
    expect(handle.getFormatState().isFocused).toBe(false);

    handle.dispose();
  });
});

describe('@outpost/notes-editor-core: IME-safe revision sync', () => {
  it('tracks local vs external revisions separately so local typing never drops genuinely newer remote updates while ignoring echoes and stale revisions', () => {
    const sync = createEditorRevisionSync<string>({ docKey: 'task:1', revision: 1 });

    // Local typing advances localRevision independently of lastExternalRevision.
    expect(sync.recordLocalEdit()).toBe(1);
    expect(sync.recordLocalEdit()).toBe(2);
    expect(sync.recordLocalEdit()).toBe(3);
    expect(sync.currentLocalRevision()).toBe(3);
    expect(sync.currentRevision()).toBe(1);

    // Stale external revision (<= 1) is ignored.
    expect(sync.receiveExternal({ docKey: 'task:1', revision: 1, doc: 'stale' })).toBeNull();

    // Echo of our own local edit (echoOfLocalRevision <= localRevision) is ignored,
    // even when the host bumped its own revision counter for that echo.
    expect(
      sync.receiveExternal({ docKey: 'task:1', revision: 2, doc: 'echo', echoOfLocalRevision: 2 }),
    ).toBeNull();
    expect(sync.currentRevision()).toBe(2);

    // A genuinely newer remote revision (3 > 2, without echoOfLocalRevision) MUST apply
    // even though localRevision (3) >= 3!
    expect(sync.receiveExternal({ docKey: 'task:1', revision: 3, doc: 'remote-v3' })).toEqual({
      docKey: 'task:1',
      revision: 3,
      doc: 'remote-v3',
    });
    expect(sync.currentRevision()).toBe(3);

    // Active IME composition defers newer remote revisions (keeping only the highest).
    sync.beginComposition();
    expect(sync.isComposing()).toBe(true);
    expect(sync.receiveExternal({ docKey: 'task:1', revision: 4, doc: 'external-4' })).toBeNull();
    expect(sync.receiveExternal({ docKey: 'task:1', revision: 5, doc: 'external-5' })).toBeNull();
    expect(sync.receiveExternal({ docKey: 'task:1', revision: 4, doc: 'out-of-order-4' })).toBeNull();
    expect(sync.hasPending()).toBe(true);

    // Ending composition flushes the newest pending update.
    expect(sync.endComposition()).toEqual({ docKey: 'task:1', revision: 5, doc: 'external-5' });
    expect(sync.currentRevision()).toBe(5);
    expect(sync.hasPending()).toBe(false);
  });

  it('defers held external updates past compositionend until CM6 clears view.composing / view.compositionStarted', async () => {
    const modeCompartment = new Compartment();
    const initialState = createStandaloneMarkdownState({
      doc: 'initial',
      surface: 'task',
      profile: 'mobile',
      modeCompartment,
    });
    const view = createFakeEditorView(initialState);
    const handle = createMarkdownEditorHandle(view, {
      docKey: 'task:99',
      revision: 1,
      modeCompartment,
      standalone: true,
    });

    // Simulate local keystroke -> localRevision becomes 1, external revision stays 1.
    handle.insertText(' edit');
    expect(handle.recordLocalEdit()).toBe(1);
    expect(serializeEditorDoc(view.state)).toBe(' editinitial');

    // Echo of our local edit must not overwrite local state.
    expect(
      handle.loadDocument({ docKey: 'task:99', revision: 2, doc: 'initial', echoOfLocalRevision: 1 }),
    ).toBe(false);
    expect(serializeEditorDoc(view.state)).toBe(' editinitial');

    // Direct syncEditorDoc respects deferIfComposing when view.composing is true.
    view.setComposing(true);
    expect(
      syncEditorDoc(view, 'should-not-apply', (doc) => EditorState.create({ doc }), { deferIfComposing: true }),
    ).toBe(false);
    expect(serializeEditorDoc(view.state)).toBe(' editinitial');

    // External revision 3 arriving while composing is deferred.
    view.contentDOM.dispatchEvent('compositionstart');
    expect(handle.isComposing()).toBe(true);
    expect(handle.loadDocument({ docKey: 'task:99', revision: 3, doc: 'synced after IME' })).toBe(false);
    expect(serializeEditorDoc(view.state)).toBe(' editinitial');

    // Firing compositionend while CM6 still has view.composing=true MUST NOT synchronously
    // dispatch into CM6 (which would clear CM6's DOMObserver and drop composed text).
    view.contentDOM.dispatchEvent('compositionend');
    expect(serializeEditorDoc(view.state)).toBe(' editinitial');

    // Once CM6 flushes composed text and clears view.composing / view.compositionStarted,
    // the held external update applies cleanly.
    view.setComposing(false, false);
    await vi.waitFor(() => {
      expect(handle.isComposing()).toBe(false);
      expect(serializeEditorDoc(view.state)).toBe('synced after IME');
      expect(handle.getRevision()).toBe(3);
    });

    // Multi-hunk syncEditorDoc maps the cursor cleanly across edits both above and below it.
    const multiDoc = 'Line 1\nLine 2\nMiddle caret here\nLine 4\nLine 5\n';
    const caretWord = 'caret';
    const caretOffset = multiDoc.indexOf(caretWord) + caretWord.length;
    view.setState(EditorState.create({ doc: multiDoc, selection: { anchor: caretOffset, head: caretOffset } }));
    const mergedDoc = 'Line 1 (longer remote prefix)\nLine 2\nMiddle caret here\nLine 4\nLine 5 (remote suffix)\n';
    expect(syncEditorDoc(view, mergedDoc, (doc) => EditorState.create({ doc }))).toBe(true);
    expect(serializeEditorDoc(view.state)).toBe(mergedDoc);
    expect(view.state.selection.main.head).toBe(mergedDoc.indexOf(caretWord) + caretWord.length);

    handle.dispose();
  });

  it('isolates undo history across syncEditorDoc so rapid post-merge typing does not coalesce with pre-merge typing (#1373)', () => {
    const baseDoc = 'Top section\n\nMiddle anchor\n\nBottom section\n';
    const view = createFakeEditorView(
      EditorState.create({
        doc: baseDoc,
        extensions: [history()],
      }),
    );

    const endOfLine5 = baseDoc.length - 1;
    view.dispatch({
      changes: { from: endOfLine5, to: endOfLine5, insert: ' (browser)' },
      selection: { anchor: endOfLine5 + ' (browser)'.length },
      userEvent: 'input.type',
      annotations: [Transaction.time.of(1000)],
    });

    const mergedDoc = 'Top section (long external prefix edit)\n\nMiddle anchor\n\nBottom section (browser)\n';
    expect(
      syncEditorDoc(view, mergedDoc, (doc) => EditorState.create({ doc, extensions: [history()] })),
    ).toBe(true);

    const pos = view.state.selection.main.head;
    view.dispatch({
      changes: { from: pos, to: pos, insert: ' continued' },
      selection: { anchor: pos + ' continued'.length },
      userEvent: 'input.type',
      annotations: [Transaction.time.of(1460)],
    });
    expect(serializeEditorDoc(view.state)).toBe(
      'Top section (long external prefix edit)\n\nMiddle anchor\n\nBottom section (browser) continued\n',
    );

    // First undo must revert only the post-merge edit (" continued"), leaving
    // both the merged remote prefix and the pre-merge local edit (" (browser)").
    expect(undo(view)).toBe(true);
    expect(serializeEditorDoc(view.state)).toBe(
      'Top section (long external prefix edit)\n\nMiddle anchor\n\nBottom section (browser)\n',
    );

    // Second undo reverts the pre-merge local edit (" (browser)") while still
    // preserving the merged remote prefix.
    expect(undo(view)).toBe(true);
    expect(serializeEditorDoc(view.state)).toBe(
      'Top section (long external prefix edit)\n\nMiddle anchor\n\nBottom section\n',
    );

    // Redo restores each local edit cleanly across the merged remote prefix.
    expect(redo(view)).toBe(true);
    expect(serializeEditorDoc(view.state)).toBe(
      'Top section (long external prefix edit)\n\nMiddle anchor\n\nBottom section (browser)\n',
    );
    expect(redo(view)).toBe(true);
    expect(serializeEditorDoc(view.state)).toBe(
      'Top section (long external prefix edit)\n\nMiddle anchor\n\nBottom section (browser) continued\n',
    );
  });
});

describe('@outpost/notes-editor-core: CodeMirror-free emoji and session entry points', () => {
  it('persists emoji recents and skin tone through injected EmojiStorage without localStorage', () => {
    const store = new Map<string, string>();
    const memoryStorage: EmojiStorage = {
      getItem: (key) => store.get(key) ?? null,
      setItem: (key, value) => { store.set(key, value); },
    };

    expect(loadSkinTone(null)).toBe(0);
    saveSkinTone(4, memoryStorage);
    expect(loadSkinTone(memoryStorage)).toBe(4);
    expect(recordRecentEmoji('1F680', memoryStorage)).toEqual(['1F680']);
    expect(loadRecentEmojis(memoryStorage)).toEqual(['1F680']);
  });

  it('classifies duck-typed HTTP 412/404 errors in platform-agnostic createNoteSession without web APIError', async () => {
    const doc: NoteDocument = {
      id: 'n_1',
      name: 'Plan.md',
      title: 'Plan',
      path: 'Notes/Plan.md',
      content: 'v1',
      etag: '"e1"',
      modified_at: '2026-12-20T00:00:00Z',
      size_bytes: 2,
      in_note_folder: true,
    };
    const timers = new Map<number, () => void>();
    let nextTimer = 1;
    let draft: any;

    const session = createNoteSession({
      itemID: 'n_1',
      transport: {
        getNote: async () => doc,
        saveNote: async () => {
          throw { status: 412, code: 'version_conflict', message: 'Conflict from mobile client' };
        },
        renameNote: async () => { throw new Error('unused'); },
        createNote: async () => { throw new Error('unused'); },
      },
      recovery: {
        readDraft: async () => draft,
        writeDraft: async (next) => { draft = next; },
      },
      timers: {
        setTimeout: (cb) => {
          const id = nextTimer++;
          timers.set(id, cb);
          return id;
        },
        clearTimeout: (handle) => { timers.delete(handle as number); },
      },
      newIdempotencyKey: () => 'key-1',
    });

    session.start();
    for (const [id, cb] of [...timers.entries()]) {
      timers.delete(id);
      cb();
    }
    await vi.waitFor(() => {
      expect(session.getSnapshot().doc?.id).toBe('n_1');
    });

    session.onChange('v2-local');
    await session.flushSave();
    expect(session.getSnapshot().problem?.kind).toBe('conflict');
    session.dispose();
  });
});

describe('@outpost/notes-editor-core: mobile keyboard input', () => {
  function mobileNoteState(doc: string, anchor: number) {
    return finishParse(createMarkdownEditorState({
      doc,
      mode: 'styled',
      profile: 'mobile',
      modeCompartment: new Compartment(),
      initialSelection: { anchor, head: anchor },
    }));
  }

  function runStateCommand(state: EditorState, command: (target: { state: EditorState; dispatch: (tr: import('@codemirror/state').Transaction) => void }) => boolean) {
    let next = state;
    const handled = command({ state, dispatch: (tr) => { next = tr.state; } });
    expect(handled).toBe(true);
    return finishParse(next);
  }

  function typeChar(state: EditorState, text: string, userEvent = 'input.type') {
    const head = state.selection.main.head;
    return finishParse(state.update({
      changes: { from: head, insert: text },
      selection: { anchor: head + text.length },
      userEvent,
    }).state);
  }

  function contentAttribute(state: EditorState, name: string): string | undefined {
    let value: string | undefined;
    for (const attrs of [...state.facet(EditorView.contentAttributes)].reverse()) {
      const resolved = typeof attrs === 'function' ? undefined : attrs;
      if (resolved && typeof resolved[name] === 'string') value = resolved[name];
    }
    return value;
  }

  it('asks phone keyboards for sentence capitalization on every mobile surface but leaves web untouched', () => {
    const note = mobileNoteState('Hello', 5);
    expect(contentAttribute(note, 'autocapitalize')).toBe('sentences');
    const scratchpad = createStandaloneMarkdownState({ doc: '', surface: 'scratchpad', profile: 'mobile' });
    expect(contentAttribute(scratchpad, 'autocapitalize')).toBe('sentences');
    const web = createMarkdownEditorState({ doc: 'Hello', mode: 'styled', modeCompartment: new Compartment() });
    expect(contentAttribute(web, 'autocapitalize')).toBeUndefined();
  });

  it('capitalizes the first letter typed after Enter continues a checklist, a bullet, or a new line', () => {
    const checklist = runStateCommand(mobileNoteState('- [ ] Buy milk', 14), markdownReturn);
    expect(checklist.doc.toString()).toBe('- [ ] Buy milk\n- [ ] ');
    expect(typeChar(typeChar(checklist, 'b'), 'r').doc.toString()).toBe('- [ ] Buy milk\n- [ ] Br');

    const bullets = runStateCommand(mobileNoteState('- Eggs', 6), markdownReturn);
    expect(typeChar(bullets, 'f').doc.toString()).toBe('- Eggs\n- F');

    const paragraph = runStateCommand(mobileNoteState('First line.', 11), insertNewlineAndIndent);
    expect(typeChar(paragraph, 's').doc.toString()).toBe('First line.\nS');
  });

  it('capitalizes after a toolbar checklist on an empty line, only once, and never inside code or mid-sentence', () => {
    const toolbar = runStateCommand(mobileNoteState('', 0), setBlockStyle('checklist'));
    expect(toolbar.doc.toString()).toBe('- [ ] ');
    expect(typeChar(toolbar, 'c').doc.toString()).toBe('- [ ] C');

    // Deleting the capital and retyping keeps the user's lowercase choice.
    const typed = typeChar(toolbar, 'c');
    const deleted = finishParse(typed.update({ changes: { from: 6, to: 7 }, userEvent: 'delete.backward' }).state);
    expect(typeChar(deleted, 'c').doc.toString()).toBe('- [ ] c');

    // IME composition text is left to the keyboard.
    expect(typeChar(toolbar, 'c', 'input.type.compose').doc.toString()).toBe('- [ ] c');

    // Enter that splits a sentence keeps the following text as-is.
    const split = runStateCommand(mobileNoteState('one two', 3), insertNewlineAndIndent);
    expect(split.doc.toString()).toBe('one\ntwo');
    expect(typeChar(split, 'x').doc.toString()).toBe('one\nxtwo');

    // Inside fenced code nothing changes.
    const fenced = runStateCommand(mobileNoteState('```\ncode', 8), insertNewlineAndIndent);
    expect(typeChar(fenced, 'v').doc.toString().endsWith('v')).toBe(true);

    expect(isSentenceStartPrefix('  - [x] ')).toBe(true);
    expect(isSentenceStartPrefix('> 1. ')).toBe(true);
    expect(isSentenceStartPrefix('- word ')).toBe(false);
  });

  it('keeps [[ and @ autocomplete open with a hint on mobile when a query has no matches yet, and stays valid only for the same query', async () => {
    const emptyNotes: WikilinkHostAdapter = {
      suggestNotes: async () => [],
      resolveNote: async () => ({ status: 'missing' }),
      openNote: () => {},
    };
    const wikiDoc = 'See [[Meeting no';
    const mobileWiki = finishParse(createMarkdownEditorState({
      doc: wikiDoc,
      mode: 'styled',
      profile: 'mobile',
      modeCompartment: new Compartment(),
      initialSelection: { anchor: wikiDoc.length, head: wikiDoc.length },
      resourceExtensions: [wikilinkHostAdapter.of(emptyNotes)],
    }));
    const wikiHint = await completeWikilink(new CompletionContext(mobileWiki, wikiDoc.length, false));
    expect(wikiHint?.options.map((o) => o.label)).toEqual(['No matches yet — keep typing']);
    const validFor = wikiHint?.validFor as (text: string) => boolean;
    expect(validFor('[[Meeting no]]')).toBe(true);
    expect(validFor('[[Meeting not')).toBe(false);

    const webWiki = finishParse(createMarkdownEditorState({
      doc: wikiDoc,
      mode: 'styled',
      modeCompartment: new Compartment(),
      initialSelection: { anchor: wikiDoc.length, head: wikiDoc.length },
      resourceExtensions: [wikilinkHostAdapter.of(emptyNotes)],
    }));
    expect(await completeWikilink(new CompletionContext(webWiki, wikiDoc.length, false))).toBeNull();

    const emptySearch: ItemLinkAutocompleteAdapter = {
      searchItems: async () => [],
      resolveCanonicalURI: async () => null,
    };
    const atDoc = 'Ask @maya l';
    const mobileAt = finishParse(createMarkdownEditorState({
      doc: atDoc,
      mode: 'styled',
      profile: 'mobile',
      modeCompartment: new Compartment(),
      initialSelection: { anchor: atDoc.length, head: atDoc.length },
      resourceExtensions: [itemLinkAutocompleteAdapter.of(emptySearch)],
    }));
    const atHint = await completeItemLink(new CompletionContext(mobileAt, atDoc.length, true));
    expect(atHint?.options.map((o) => o.label)).toEqual(['No matches yet — keep typing']);
    expect((atHint?.validFor as (text: string) => boolean)('@maya l')).toBe(true);

    expect(caretInsideCompletionTrigger(mobileAt)).toBe(true);
    expect(caretInsideCompletionTrigger(mobileWiki)).toBe(true);
    expect(caretInsideCompletionTrigger(mobileNoteState('Closed [[Note]] here', 20))).toBe(false);
  });
});

describe('@outpost/notes-editor-core: unified formatting bar surface capabilities', () => {
  it('exposes Table and Horizontal rule on every surface, @ Item Link everywhere except task, and Attach only on file-backed note/drive surfaces', () => {
    expect(markdownFormatBarCapabilities('note')).toEqual({
      insertItemLink: true,
      attach: true,
      insertTable: true,
      insertHorizontalRule: true,
      compactInsert: false,
    });
    expect(markdownFormatBarCapabilities('notes')).toEqual({
      insertItemLink: true,
      attach: true,
      insertTable: true,
      insertHorizontalRule: true,
      compactInsert: false,
    });
    expect(markdownFormatBarCapabilities('drive')).toEqual({
      insertItemLink: true,
      attach: true,
      insertTable: true,
      insertHorizontalRule: true,
      compactInsert: false,
    });
    expect(markdownFormatBarCapabilities('scratchpad')).toEqual({
      insertItemLink: true,
      attach: false,
      insertTable: true,
      insertHorizontalRule: true,
      compactInsert: false,
    });
    expect(markdownFormatBarCapabilities('workbench')).toEqual({
      insertItemLink: true,
      attach: false,
      insertTable: true,
      insertHorizontalRule: true,
      compactInsert: true,
    });
    expect(markdownFormatBarCapabilities('task')).toEqual({
      insertItemLink: false,
      attach: false,
      insertTable: true,
      insertHorizontalRule: true,
      compactInsert: false,
    });
  });

  it('uses an enlarged 40px (2.5em) task marker box on mobile profile while keeping desktop web at 1.6em', () => {
    expect(TASK_MARKER_WIDTH_EM).toBe(1.6);
    expect(MOBILE_TASK_MARKER_WIDTH_EM).toBe(2.5);

    const mobileState = finishParse(createMarkdownEditorState({
      doc: '- [ ] Parent task\n  - [ ] Nested task',
      mode: 'styled',
      profile: 'mobile',
      modeCompartment: new Compartment(),
    }));
    const webState = finishParse(createMarkdownEditorState({
      doc: '- [ ] Parent task\n  - [ ] Nested task',
      mode: 'styled',
      profile: 'web',
      modeCompartment: new Compartment(),
    }));

    const nestedIndent = (state: EditorState) => {
      const line2 = state.doc.line(2);
      const node = syntaxTree(state).resolveInner(line2.from + 4, 1);
      // Find the nested ListItem's parent (the outer Task ListItem)
      let current = node.parent;
      while (current && current.name !== 'ListItem') current = current.parent;
      return ancestorListIndentEm(state, current?.parent ?? null);
    };

    expect(nestedIndent(mobileState)).toBe(3);
    expect(nestedIndent(webState)).toBe(2.1);
  });
});
