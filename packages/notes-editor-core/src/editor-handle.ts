import { indentLess, indentMore, isolateHistory, redo, redoDepth, undo, undoDepth } from '@codemirror/commands';
import { Compartment, EditorSelection, EditorState, type StateCommand } from '@codemirror/state';
import { EditorView, type ViewUpdate } from '@codemirror/view';
import {
  createRawExtension,
  createStandaloneModeExtension,
  createStyledExtension,
  externalSync,
  serializeEditorDoc,
  standaloneEditorSurface,
  syncEditorDoc,
  type EditorMode,
} from './editor-buffer';
import {
  activeBlockStyle,
  formatSelection,
  inlineActive,
  insertHorizontalRule,
  insertLink,
  insertTable,
  setBlockStyle,
  type BlockStyle,
  type InlineFormat,
} from './format-commands';
import { indentListItem, outdentListItem } from './list-editing';
import { clampEditorSelection } from './position-math';
import { createEditorRevisionSync, type EditorRevisionSync } from './revision-sync';
import type { OpenTemplatePicker } from './styled-actions';
import { flushActiveTableEditor } from './table-editor';

/**
 * JSON-serializable command names for driving a CodeMirror 6 Markdown editor
 * across native/DOM bridges (such as mobile's `<KeyboardStickyView>` formatting
 * bar) or programmatic hosts.
 */
export type MarkdownFormatCommand =
  | Exclude<InlineFormat, 'code'>
  | 'inlineCode'
  | Exclude<BlockStyle, 'code'>
  | 'codeBlock'
  | 'indent'
  | 'outdent'
  | 'link'
  | 'horizontalRule'
  | 'table'
  | 'undo'
  | 'redo'
  | 'toggleMode';

/**
 * JSON-serializable formatting and selection state snapshot reported to native
 * toolbars or external UI chrome.
 */
export interface MarkdownFormatState {
  readonly mode: EditorMode;
  readonly bold: boolean;
  readonly italic: boolean;
  readonly strike: boolean;
  readonly highlight: boolean;
  readonly code: boolean;
  readonly block: BlockStyle;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly canIndent: boolean;
  readonly canOutdent: boolean;
  readonly isFocused: boolean;
  readonly readOnly: boolean;
  readonly selection: { readonly anchor: number; readonly head: number };
}

export interface MarkdownEditorLoadPayload {
  readonly docKey: string;
  readonly revision: number;
  readonly doc: string;
  readonly echoOfLocalRevision?: number;
  readonly mode?: EditorMode;
  readonly readOnly?: boolean;
  readonly selection?: { readonly anchor: number; readonly head: number };
}

export interface MarkdownEditorSnapshot {
  readonly docKey: string;
  readonly revision: number;
  readonly localRevision: number;
  readonly doc: string;
  readonly formatState: MarkdownFormatState;
}

/**
 * JSON-serializable imperative handle over a mounted CodeMirror 6 Markdown
 * editor view. Every argument and return value is plain JSON-safe data so it
 * can cross Expo `"use dom"` bridge boundaries without leaking DOM nodes or
 * CodeMirror internals.
 */
export interface MarkdownEditorHandle {
  readonly loadDocument: (payload: MarkdownEditorLoadPayload) => boolean;
  readonly execCommand: (command: MarkdownFormatCommand) => boolean;
  readonly insertText: (text: string) => boolean;
  readonly setMode: (mode: EditorMode) => void;
  readonly setReadOnly: (readOnly: boolean) => void;
  readonly focus: (position?: 'start' | 'end' | 'all') => void;
  readonly blur: () => void;
  readonly getSnapshot: () => MarkdownEditorSnapshot;
  readonly getFormatState: () => MarkdownFormatState;
  readonly getRevision: () => number;
  readonly getLocalRevision: () => number;
  readonly isComposing: () => boolean;
  readonly beginComposition: () => void;
  readonly endComposition: () => boolean;
  readonly recordLocalEdit: () => number;
  readonly onViewUpdate: (update: ViewUpdate) => void;
  readonly flushPendingSync: () => boolean;
  readonly dispose: () => void;
}

const BLOCK_STYLES: ReadonlySet<Exclude<BlockStyle, 'code'>> = new Set<Exclude<BlockStyle, 'code'>>([
  'title',
  'heading',
  'subheading',
  'body',
  'bullets',
  'numbers',
  'checklist',
  'quote',
]);

const INLINE_FORMATS: ReadonlySet<Exclude<InlineFormat, 'code'>> = new Set<Exclude<InlineFormat, 'code'>>([
  'bold',
  'italic',
  'strike',
  'highlight',
  'wikilink',
]);

function canRunStateCommand(state: EditorState, cmd: StateCommand): boolean {
  let runnable = false;
  cmd({
    state,
    dispatch: () => {
      runnable = true;
    },
  });
  return runnable;
}

function isViewComposing(view: EditorView): boolean {
  return Boolean(view.composing || view.compositionStarted);
}

export function readMarkdownFormatState(
  state: EditorState,
  options: { mode?: EditorMode; isFocused?: boolean } = {},
): MarkdownFormatState {
  const mode: EditorMode = options.mode ?? (
    state.facet(EditorView.editorAttributes).some((attr) =>
      typeof attr === 'object' && attr !== null && typeof attr.class === 'string' && attr.class.includes('outpost-cm-raw'),
    )
      ? 'raw'
      : 'styled'
  );
  const main = state.selection.main;
  const readOnly = state.readOnly;
  const canIndent = !readOnly && (canRunStateCommand(state, indentListItem) || canRunStateCommand(state, indentMore));
  const canOutdent = !readOnly && (canRunStateCommand(state, outdentListItem) || canRunStateCommand(state, indentLess));

  return {
    mode,
    bold: inlineActive(state, 'bold'),
    italic: inlineActive(state, 'italic'),
    strike: inlineActive(state, 'strike'),
    highlight: inlineActive(state, 'highlight'),
    code: inlineActive(state, 'code'),
    block: activeBlockStyle(state),
    canUndo: !readOnly && undoDepth(state) > 0,
    canRedo: !readOnly && redoDepth(state) > 0,
    canIndent,
    canOutdent,
    isFocused: options.isFocused ?? false,
    readOnly,
    selection: { anchor: main.anchor, head: main.head },
  };
}

export function sameMarkdownFormatState(a: MarkdownFormatState, b: MarkdownFormatState): boolean {
  return (
    a.mode === b.mode
    && a.bold === b.bold
    && a.italic === b.italic
    && a.strike === b.strike
    && a.highlight === b.highlight
    && a.code === b.code
    && a.block === b.block
    && a.canUndo === b.canUndo
    && a.canRedo === b.canRedo
    && a.canIndent === b.canIndent
    && a.canOutdent === b.canOutdent
    && a.isFocused === b.isFocused
    && a.readOnly === b.readOnly
    && a.selection.anchor === b.selection.anchor
    && a.selection.head === b.selection.head
  );
}

export interface CreateMarkdownEditorHandleOptions {
  readonly docKey: string;
  readonly revision?: number;
  readonly initialMode?: EditorMode;
  readonly modeCompartment?: Compartment;
  readonly readOnlyCompartment?: Compartment;
  readonly standalone?: boolean;
  readonly openTemplate?: OpenTemplatePicker;
  readonly rebuildState?: (payload: MarkdownEditorLoadPayload) => EditorState;
  readonly onModeChange?: (mode: EditorMode) => void;
  readonly revisionSync?: EditorRevisionSync<MarkdownEditorLoadPayload>;
}

export function createMarkdownEditorHandle(
  view: EditorView,
  options: CreateMarkdownEditorHandleOptions,
): MarkdownEditorHandle {
  let currentMode: EditorMode = options.initialMode ?? 'styled';
  let disposed = false;
  let awaitingCompositionFlush = false;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  const sync: EditorRevisionSync<MarkdownEditorLoadPayload> =
    options.revisionSync ?? createEditorRevisionSync<MarkdownEditorLoadPayload>({
      docKey: options.docKey,
      revision: options.revision ?? 0,
    });

  const cancelScheduledFlush = () => {
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
  };

  const applyMode = (nextMode: EditorMode) => {
    if (nextMode === currentMode) return;
    currentMode = nextMode;
    if (options.modeCompartment) {
      flushActiveTableEditor(view);
      const nextExt = options.standalone
        ? createStandaloneModeExtension(nextMode, view.state.facet(standaloneEditorSurface))
        : nextMode === 'styled'
          ? createStyledExtension(options.openTemplate)
          : createRawExtension();
      view.dispatch({
        effects: options.modeCompartment.reconfigure(nextExt),
      });
    }
    options.onModeChange?.(nextMode);
  };

  const applyReadOnly = (readOnly: boolean) => {
    if (!options.readOnlyCompartment) return;
    view.dispatch({
      effects: options.readOnlyCompartment.reconfigure([
        EditorState.readOnly.of(readOnly),
        EditorView.editable.of(!readOnly),
      ]),
    });
  };

  const applyPayloadToView = (payload: MarkdownEditorLoadPayload, isDocSwitch: boolean): boolean => {
    if (payload.mode && payload.mode !== currentMode) {
      applyMode(payload.mode);
    }
    if (typeof payload.readOnly === 'boolean') {
      applyReadOnly(payload.readOnly);
    }

    let changed = false;
    if (isDocSwitch && options.rebuildState) {
      const nextState = options.rebuildState(payload);
      const selection = payload.selection
        ? (() => {
            const clamped = clampEditorSelection(payload.selection, nextState.doc.length, 0);
            return EditorSelection.single(clamped.anchor, clamped.head);
          })()
        : nextState.selection;
      view.setState(nextState.update({ selection }).state);
      changed = true;
    } else {
      const rebuild = (doc: string) =>
        options.rebuildState
          ? options.rebuildState({ ...payload, doc })
          : EditorState.create({ doc });
      changed = syncEditorDoc(view, payload.doc, rebuild);
      if (payload.selection) {
        const clamped = clampEditorSelection(payload.selection, view.state.doc.length, 0);
        const cur = view.state.selection.main;
        if (cur.anchor !== clamped.anchor || cur.head !== clamped.head) {
          view.dispatch({
            selection: EditorSelection.single(clamped.anchor, clamped.head),
            annotations: [externalSync.of(true)],
          });
        }
      }
    }
    return changed;
  };

  const completeCompositionAndFlush = (): boolean => {
    if (disposed || isViewComposing(view)) return false;
    awaitingCompositionFlush = false;
    cancelScheduledFlush();
    const prevKey = sync.currentDocKey();
    const pending = sync.endComposition();
    if (!pending) return false;
    applyPayloadToView(pending.doc, prevKey !== null && prevKey !== pending.docKey);
    return true;
  };

  const flushPendingSync = (): boolean => {
    if (disposed || isViewComposing(view)) return false;
    if (awaitingCompositionFlush) {
      return completeCompositionAndFlush();
    }
    const prevKey = sync.currentDocKey();
    const pending = sync.flushPending({ viewComposing: isViewComposing(view) });
    if (!pending) return false;
    applyPayloadToView(pending.doc, prevKey !== null && prevKey !== pending.docKey);
    return true;
  };

  // CodeMirror 6 reads the final composed DOM characters asynchronously after
  // `compositionend` (via `DOMObserver.flushSoon()` on Android or the next
  // observation flush on desktop). Dispatching synchronously inside
  // `compositionend` would clear CM6's DOMObserver and drop the composed text.
  // Instead, defer applying any held update until CM6 has cleared both
  // `view.composing` and `view.compositionStarted`.
  const schedulePostCompositionFlush = (remainingChecks = 20) => {
    cancelScheduledFlush();
    if (disposed || !awaitingCompositionFlush) return;
    const check = () => {
      flushTimer = null;
      if (disposed || !awaitingCompositionFlush) return;
      if (!isViewComposing(view)) {
        completeCompositionAndFlush();
        return;
      }
      if (remainingChecks > 1) {
        schedulePostCompositionFlush(remainingChecks - 1);
      }
    };
    flushTimer = setTimeout(check, 0);
  };

  const onCompositionStart = () => {
    awaitingCompositionFlush = false;
    cancelScheduledFlush();
    sync.beginComposition();
  };

  const onCompositionEnd = () => {
    awaitingCompositionFlush = true;
    schedulePostCompositionFlush();
  };

  const contentDOM = view.contentDOM;
  contentDOM?.addEventListener?.('compositionstart', onCompositionStart);
  contentDOM?.addEventListener?.('compositionend', onCompositionEnd);

  return {
    loadDocument(payload) {
      const prevKey = sync.currentDocKey();
      const accepted = sync.receiveExternal(
        {
          docKey: payload.docKey,
          revision: payload.revision,
          doc: payload,
          ...(payload.echoOfLocalRevision !== undefined
            ? { echoOfLocalRevision: payload.echoOfLocalRevision }
            : {}),
        },
        { viewComposing: isViewComposing(view) },
      );
      if (!accepted) return false;
      applyPayloadToView(accepted.doc, prevKey !== null && prevKey !== accepted.docKey);
      return true;
    },

    execCommand(command) {
      if (command === 'toggleMode') {
        applyMode(currentMode === 'styled' ? 'raw' : 'styled');
        return true;
      }
      if (view.state.readOnly) return false;
      if (INLINE_FORMATS.has(command as Exclude<InlineFormat, 'code'>)) {
        return formatSelection(command as InlineFormat)(view);
      }
      if (command === 'inlineCode') {
        return formatSelection('code')(view);
      }
      if (BLOCK_STYLES.has(command as Exclude<BlockStyle, 'code'>)) {
        return setBlockStyle(command as BlockStyle)(view);
      }
      if (command === 'codeBlock') {
        return setBlockStyle('code')(view);
      }
      switch (command) {
        case 'indent':
          return indentListItem(view) || indentMore(view);
        case 'outdent':
          return outdentListItem(view) || indentLess(view);
        case 'link':
          return insertLink(view);
        case 'horizontalRule':
          return insertHorizontalRule(view);
        case 'table':
          return insertTable(view);
        case 'undo':
          return undo(view);
        case 'redo':
          return redo(view);
        default:
          return false;
      }
    },

    insertText(text) {
      if (view.state.readOnly) return false;
      const { from, to } = view.state.selection.main;
      view.dispatch({
        changes: { from, to, insert: text },
        selection: EditorSelection.cursor(from + text.length),
        annotations: isolateHistory.of('full'),
        userEvent: 'input',
        scrollIntoView: true,
      });
      return true;
    },

    setMode: applyMode,
    setReadOnly: applyReadOnly,

    focus(position) {
      const docLength = view.state.doc.length;
      if (position === 'start') {
        view.dispatch({ selection: EditorSelection.cursor(0), scrollIntoView: true });
      } else if (position === 'end') {
        view.dispatch({ selection: EditorSelection.cursor(docLength), scrollIntoView: true });
      } else if (position === 'all') {
        view.dispatch({ selection: EditorSelection.single(0, docLength), scrollIntoView: true });
      }
      view.focus();
    },

    blur() {
      view.contentDOM?.blur?.();
    },

    getFormatState() {
      return readMarkdownFormatState(view.state, {
        mode: currentMode,
        isFocused: view.hasFocus,
      });
    },

    getSnapshot() {
      return {
        docKey: sync.currentDocKey() ?? options.docKey,
        revision: sync.currentRevision(),
        localRevision: sync.currentLocalRevision(),
        doc: serializeEditorDoc(view.state),
        formatState: readMarkdownFormatState(view.state, {
          mode: currentMode,
          isFocused: view.hasFocus,
        }),
      };
    },

    getRevision: () => sync.currentRevision(),
    getLocalRevision: () => sync.currentLocalRevision(),
    isComposing: () => sync.isComposing() || isViewComposing(view),

    beginComposition() {
      awaitingCompositionFlush = false;
      cancelScheduledFlush();
      sync.beginComposition();
    },

    endComposition() {
      if (isViewComposing(view)) {
        awaitingCompositionFlush = true;
        schedulePostCompositionFlush();
        return false;
      }
      return completeCompositionAndFlush();
    },

    recordLocalEdit: () => sync.recordLocalEdit(),

    onViewUpdate(_update: ViewUpdate) {
      if (awaitingCompositionFlush && !isViewComposing(view)) {
        completeCompositionAndFlush();
      }
    },

    flushPendingSync,

    dispose() {
      disposed = true;
      awaitingCompositionFlush = false;
      cancelScheduledFlush();
      contentDOM?.removeEventListener?.('compositionstart', onCompositionStart);
      contentDOM?.removeEventListener?.('compositionend', onCompositionEnd);
    },
  };
}
