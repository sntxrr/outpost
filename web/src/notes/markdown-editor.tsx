import {
  autocompletion,
  pickedCompletion,
  type Completion,
  type CompletionSource,
} from '@codemirror/autocomplete';
import { history, historyKeymap, isolateHistory } from '@codemirror/commands';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { syntaxTree } from '@codemirror/language';
import { Compartment, EditorSelection, EditorState, Facet, Text, type Range } from '@codemirror/state';
import {
  Decoration,
  drawSelection,
  EditorView,
  keymap,
  placeholder as cmPlaceholder,
  tooltips,
  ViewPlugin,
  WidgetType,
  type ViewUpdate,
} from '@codemirror/view';
import { QueryObserver, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { Info } from 'lucide-react';
import { lazy, Suspense, useCallback, useDeferredValue, useEffect, useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { apiClient } from '../api/client';
import { capabilitiesQuery, preferencesQuery } from '../api/queries';
import { APIError, requireData } from '../api/result';
import type { components } from '../api/schema';
import { emojiShortcodeExtension } from '../components/emoji/codemirror-emoji';
import { IconButton } from '../components/ui/icon-button';
import { Popover } from '../components/ui/popover';
import { useDriveUploads } from '../drive/uploads';
import { useIsPhone } from '../lib/phone';
import { readRecentItems } from '../shell/recent-items';
import { searchWorkspaceLinks } from '../tasks/api/links';
import { canCompleteInMarkdown } from './attachment-actions';
import { AttachmentPicker } from './attachment-picker';
import {
  concealedFrontmatterMinPos,
  createEditorEscapeExtension,
  createMarkdownEditorState,
  createRawExtension,
  createStyledExtension,
  defaultEditorAnchor,
  detectLineSeparator,
  editorDefaultKeymap,
  externalSync,
  outpostSyntaxTheme,
  propertyEdit,
  serializeEditorDoc,
  syncEditorDoc,
  type EditorMode,
} from './editor-buffer';
import {
  createEditorPositionController,
  readEditorScroll,
  writeEditorScroll,
  type EditorPositionController,
} from './editor-position';
import { emptyFormatState, FormatBar, readFormatState, sameFormatState, type FormatState } from './format-bar';
import { frontmatterRange, leadingHeading } from './frontmatter';
import { idleSourceDecorations, revealSource } from './idle-source';
import { openItemLink, resolveItemLink, type WorkspaceCapabilities } from './item-link-api';
import {
  completeItemLink,
  guardedCompletionKeymap,
  itemLinkAutocompleteScope,
  notesAutocompletion,
  noteWikilinkStem,
  type ItemLinkAutocompleteScope,
} from './item-link-autocomplete';
import { itemLinkScope, itemLinkWidgets, type ItemLinkScope } from './item-links';
import { isPlainLinkClick, noteLinkHref, resolveWikilink, suggestWikilinks } from './link-api';
import { listIndentKeymap, markdownReturnKeymap } from './list-editing';
import { NoteOutline } from './note-outline';
import { obsidianSyntax } from './obsidian-syntax';
import { NoteLinkedTasks, RelatedNotes } from './related-notes';
import {
  clampEditorSelection,
  editorPositionKey,
  readEditorPosition,
  resolveInitialEditorPosition,
  type ResolvedInitialPosition,
} from './resume';
import { searchHighlight, searchTerms } from './search-highlight';
import { formattingKeys, type OpenTemplatePicker } from './styled-actions';
import { styledMarkdown, styledTagOptions } from './styled-markdown';
import { flushActiveTableEditor, styledTableEditor, tableWikilinkHandler, type TableWikilinkHandler } from './table-editor';
import { fetchSharedTags } from '../api/tags';
import { noteTagAutocompleteScope } from './tag-autocomplete';
import { useAttachments } from './use-attachments';
import { wikilinkScope } from './wikilink-editor';
import type { NoteDocument } from './api';
import type { SourcePatch } from './note-properties';
import './notes.css';

const NoteProperties = lazy(() => import('./note-properties').then((module) => ({ default: module.NoteProperties })));

type WikilinkResolution = components['schemas']['WikilinkResolution'];
type WikilinkSuggestion = components['schemas']['WikilinkSuggestion'];
type TaskResource = components['schemas']['TaskResource'];

export interface TaskWikilinkCandidate {
  id: string;
  ref: string;
  title: string;
  deleted_at?: string;
  archived_at?: string;
  subtasks?: readonly TaskWikilinkCandidate[] | null;
}

export interface StandaloneWikilinkScope {
  queryClient: QueryClient;
  userID: string;
  enableTaskLinks: boolean;
  suggestNotes: (query: string, signal: AbortSignal) => Promise<readonly WikilinkSuggestion[]>;
  suggestTasks: (query: string, signal: AbortSignal) => Promise<readonly TaskWikilinkCandidate[]>;
  resolveNote: (target: string, signal?: AbortSignal) => Promise<WikilinkResolution>;
  resolveTask: (ref: string, signal?: AbortSignal) => Promise<{ ref: string; title: string } | null>;
  openNote: (id: string, line?: number) => void;
  openTask: (ref: string) => void;
}

export const standaloneWikilinkScope = Facet.define<StandaloneWikilinkScope, StandaloneWikilinkScope | undefined>({
  combine: (values) => values[0],
});

/**
 * Returns true when a wikilink target/query depends on a relative Note path or
 * self-heading (`#Heading`, `./foo`, `../bar`), which has no meaning outside a
 * specific Note document.
 */
export function isRelativeNoteWikilinkTarget(target: string): boolean {
  const withoutLabel = target.split('|', 1)[0]?.trim() ?? '';
  return withoutLabel.startsWith('#') || withoutLabel.startsWith('./') || withoutLabel.startsWith('../');
}

/**
 * Parses a wikilink target into a canonical `T-` ref (e.g. `t-1` -> `T-01`,
 * `T-012|Label` -> `T-12`), or returns null if the target is not a task ref.
 */
export function parseTaskWikilinkRef(target: string): string | null {
  const withoutLabel = target.split('|', 1)[0] ?? '';
  const withoutHeading = withoutLabel.split('#', 1)[0] ?? '';
  const match = /^t-0*([1-9]\d*)$/i.exec(withoutHeading.trim());
  if (!match) return null;
  const num = Number(match[1]);
  if (!Number.isSafeInteger(num) || num <= 0) return null;
  return num < 10 ? `T-0${num}` : `T-${num}`;
}

/**
 * Filters and ranks active Tasks and 1-level Subtasks for `[[` autocomplete.
 * Excludes trashed and archived tasks.
 */
export function filterTaskWikilinkSuggestions(
  tasks: readonly TaskWikilinkCandidate[],
  query: string,
  limit = 10,
): TaskWikilinkCandidate[] {
  const flat: TaskWikilinkCandidate[] = [];
  const seen = new Set<string>();
  const push = (item: TaskWikilinkCandidate) => {
    if (item.deleted_at || item.archived_at || seen.has(item.id)) return;
    seen.add(item.id);
    flat.push(item);
    for (const sub of item.subtasks ?? []) {
      if (sub.deleted_at || sub.archived_at || seen.has(sub.id)) continue;
      seen.add(sub.id);
      flat.push(sub);
    }
  };
  for (const task of tasks) push(task);

  const raw = query.trim().toLowerCase();
  if (!raw) return flat.slice(0, limit);

  const normalizedQuery = parseTaskWikilinkRef(raw)?.toLowerCase() ?? null;
  const digitPrefix = /^t-0*(\d+)$/i.exec(raw)?.[1] ?? null;

  const scored: { item: TaskWikilinkCandidate; rank: number; order: number }[] = [];
  flat.forEach((item, order) => {
    const refLower = item.ref.toLowerCase();
    const unpaddedRef = refLower.replace(/^t-0+/, 't-');
    const titleLower = item.title.toLowerCase();
    const refDigits = refLower.replace(/^t-0*/, '');

    let rank = -1;
    if (refLower === raw || unpaddedRef === raw || (normalizedQuery !== null && refLower === normalizedQuery)) {
      rank = 0;
    } else if (
      refLower.startsWith(raw)
      || unpaddedRef.startsWith(raw)
      || (digitPrefix !== null && refDigits.startsWith(digitPrefix))
    ) {
      rank = 1;
    } else if (titleLower.startsWith(raw)) {
      rank = 2;
    } else if (titleLower.includes(raw) || refLower.includes(raw)) {
      rank = 3;
    }
    if (rank >= 0) scored.push({ item, rank, order });
  });

  scored.sort((a, b) => a.rank - b.rank || a.order - b.order);
  return scored.slice(0, limit).map((entry) => entry.item);
}

function insertWikilinkCompletion(insert: string): Completion['apply'] {
  return (view, completion, from, to) => {
    view.dispatch({
      changes: { from, to, insert },
      selection: { anchor: from + insert.length },
      annotations: [pickedCompletion.of(completion), isolateHistory.of('full')],
      userEvent: 'input.complete',
      scrollIntoView: true,
    });
  };
}

export const completeStandaloneWikilink: CompletionSource = async (context) => {
  const { state, pos } = context;
  const scope = state.facet(standaloneWikilinkScope);
  if (!scope || !canCompleteInMarkdown(state, pos)) return null;
  const match = context.matchBefore(/(?<![!\[\\])\[\[[^\][|\r\n]{0,160}/);
  if (!match) return null;

  const controller = new AbortController();
  context.addEventListener('abort', () => controller.abort(), { onDocChange: true });
  const query = match.text.slice(2);
  const taskPrefixed = /^t-/i.test(query.trim());
  const skipNotes = isRelativeNoteWikilinkTarget(query);

  const [noteItems, taskItems] = await Promise.all([
    skipNotes
      ? Promise.resolve([] as readonly WikilinkSuggestion[])
      : scope.suggestNotes(query, controller.signal).catch(() => [] as readonly WikilinkSuggestion[]),
    scope.enableTaskLinks
      ? scope.suggestTasks(query, controller.signal).catch(() => [] as readonly TaskWikilinkCandidate[])
      : Promise.resolve([] as readonly TaskWikilinkCandidate[]),
  ]);
  if (context.aborted) return null;

  const noteOptions: Completion[] = noteItems.map((item) => ({
    label: item.label,
    detail: item.path,
    type: 'note',
    apply: insertWikilinkCompletion(`[[${item.target}]]`),
  }));
  const taskOptions: Completion[] = taskItems.map((item) => ({
    label: item.ref,
    detail: item.title,
    type: 'task',
    apply: insertWikilinkCompletion(`[[${item.ref}]]`),
  }));

  const options = taskPrefixed ? [...taskOptions, ...noteOptions] : [...noteOptions, ...taskOptions];
  if (options.length === 0) return null;

  const suffix = state.sliceDoc(pos, Math.min(state.doc.length, pos + 2));
  return {
    from: match.from,
    to: pos + (/^\]{1,2}/.exec(suffix)?.[0].length ?? 0),
    filter: false,
    options,
  };
};

const disposeStandaloneWidget = new WeakMap<HTMLElement, () => void>();

class StandaloneWikilinkWidget extends WidgetType {
  constructor(readonly scope: StandaloneWikilinkScope, readonly target: string) {
    super();
  }

  eq(other: StandaloneWikilinkWidget) {
    return other.scope === this.scope && other.target === this.target;
  }

  toDOM(view: EditorView) {
    const { scope, target } = this;
    const doc = view.dom.ownerDocument;
    const delimiter = target.indexOf('|');
    const label = (delimiter < 0 ? target : target.slice(delimiter + 1).trim() || target.slice(0, delimiter)).trim();
    const wrapper = doc.createElement('span');
    wrapper.className = 'cm-note-wikilink';
    const edit = doc.createElement('button');
    edit.type = 'button';
    edit.className = 'cm-note-wikilink-edit';
    edit.textContent = 'Edit';
    edit.setAttribute('aria-label', `Edit wikilink source: ${label}`);
    edit.addEventListener('click', () => revealSource(view, view.posAtDOM(wrapper)));
    wrapper.addEventListener('mousedown', (event) => {
      if (event.button === 0 && event.target instanceof HTMLElement && event.target.closest('button, a')) {
        event.preventDefault();
      }
    });

    const taskRef = scope.enableTaskLinks ? parseTaskWikilinkRef(target) : null;
    if (taskRef) {
      const query = new QueryObserver(scope.queryClient, {
        queryKey: ['tasks', scope.userID, 'wikilink-ref', taskRef],
        queryFn: ({ signal }) => scope.resolveTask(taskRef, signal),
        staleTime: 30_000,
        retry: false,
      });
      let rendered = '';
      const render = ({ data, status }: ReturnType<typeof query.getCurrentResult>) => {
        const key = JSON.stringify([status, data]);
        if (key === rendered) return;
        rendered = key;
        let control: HTMLElement;
        if (data) {
          const link = doc.createElement('a');
          link.href = `/tasks/${encodeURIComponent(data.ref)}`;
          link.title = `${data.ref}: ${data.title}`;
          link.addEventListener('click', (event) => {
            if (isPlainLinkClick(event)) {
              event.preventDefault();
              scope.openTask(data.ref);
            }
          });
          control = link;
        } else {
          control = doc.createElement('span');
          control.className = 'cm-note-wikilink-missing';
          if (status === 'success') control.title = 'Task unavailable';
          if (status === 'error') control.title = 'Could not resolve this task link';
        }
        control.textContent = label;
        wrapper.replaceChildren(control, edit);
        view.requestMeasure();
      };
      disposeStandaloneWidget.set(wrapper, query.subscribe(render));
      render(query.getCurrentResult());
      return wrapper;
    }

    const query = new QueryObserver(scope.queryClient, {
      queryKey: ['notes', scope.userID, 'standalone-wikilink', target],
      queryFn: ({ signal }) => scope.resolveNote(target, signal),
      staleTime: 30_000,
      retry: false,
    });
    let rendered = '';
    const render = ({ data, status }: ReturnType<typeof query.getCurrentResult>) => {
      const key = JSON.stringify([status, data]);
      if (key === rendered) return;
      rendered = key;
      let control: HTMLElement;
      if (data?.target && data.target.in_note_folder) {
        const destination = data.target;
        const link = doc.createElement('a');
        link.href = noteLinkHref(destination.id, data.heading_line);
        link.addEventListener('click', (event) => {
          if (isPlainLinkClick(event)) {
            event.preventDefault();
            scope.openNote(destination.id, data.heading_line);
          }
        });
        control = link;
      } else {
        control = doc.createElement('span');
        control.className = 'cm-note-wikilink-missing';
        if (data?.status === 'ambiguous') control.title = 'Multiple Notes match. Edit the link to use a folder path.';
        if (data?.status === 'missing') control.title = 'Note unavailable';
        if (status === 'error') control.title = 'Could not resolve this link';
      }
      control.textContent = label;
      wrapper.replaceChildren(control, edit);
      view.requestMeasure();
    };
    disposeStandaloneWidget.set(wrapper, query.subscribe(render));
    render(query.getCurrentResult());
    return wrapper;
  }

  destroy(dom: HTMLElement) {
    disposeStandaloneWidget.get(dom)?.();
    disposeStandaloneWidget.delete(dom);
  }
}

function collectStandaloneWikilinks(state: EditorState) {
  const scope = state.facet(standaloneWikilinkScope);
  const links: Range<Decoration>[] = [];
  if (!scope) return links;
  syntaxTree(state).iterate({
    enter({ name, from, to }) {
      if (name === 'Table' || name === 'ObsidianComment') return false;
      if (name !== 'ObsidianWikilink') return;
      const target = state.sliceDoc(from + 2, to - 2);
      if (target.length <= 4096 && target.trim()) {
        links.push(Decoration.replace({ widget: new StandaloneWikilinkWidget(scope, target) }).range(from, to));
      }
      return false;
    },
  });
  return links;
}

const standaloneWikilinkWidgets = idleSourceDecorations(
  collectStandaloneWikilinks,
  (before, after) => before.facet(standaloneWikilinkScope) !== after.facet(standaloneWikilinkScope),
);

const standaloneEditorTheme = EditorView.theme({
  '.cm-scroller': {
    fontFamily: 'var(--font-sans)',
    fontSize: '0.84375rem',
    lineHeight: '1.55',
  },
  '.cm-content': {
    padding: '0.5rem 0.65rem',
    minHeight: '5.5rem',
    caretColor: 'var(--accent)',
  },
  '.cm-cursor, .cm-dropCursor': {
    borderLeftColor: 'var(--accent)',
  },
  '.cm-activeLine': {
    backgroundColor: 'transparent',
  },
  '.cm-placeholder': {
    color: 'var(--text-muted)',
  },
  '@media (forced-colors: active)': {
    '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'CanvasText' },
    '.cm-content': { caretColor: 'auto' },
  },
});

export type StandaloneEditorSurface = 'scratchpad' | 'workbench' | 'task';

export const standaloneEditorSurface = Facet.define<StandaloneEditorSurface, StandaloneEditorSurface>({
  combine: (values) => values[0] ?? 'task',
});

export interface StandaloneMarkdownStateConfig {
  doc: string;
  surface?: StandaloneEditorSurface;
  scope?: StandaloneWikilinkScope;
  itemLinks?: ItemLinkScope;
  itemLinkAutocomplete?: ItemLinkAutocompleteScope;
  onFilterTag?: (tag: string) => void;
  scopeCompartment?: Compartment;
  readOnly?: boolean;
  readOnlyCompartment?: Compartment;
  placeholder?: string;
  ariaLabel?: string;
  initialSelection?: { anchor: number; head: number };
  onDocChange?: (nextDoc: string) => void;
  onBlur?: () => void;
  onFormatStateChange?: (next: FormatState) => void;
  onViewUpdate?: (update: ViewUpdate) => void;
}

function createStandaloneTableWikilinkHandler(scope: StandaloneWikilinkScope): TableWikilinkHandler {
  return async (target) => {
    const taskRef = scope.enableTaskLinks ? parseTaskWikilinkRef(target) : null;
    if (taskRef) {
      try {
        const data = await scope.queryClient.fetchQuery({
          queryKey: ['tasks', scope.userID, 'wikilink-ref', taskRef],
          queryFn: ({ signal }) => scope.resolveTask(taskRef, signal),
          staleTime: 30_000,
        });
        if (data) scope.openTask(data.ref);
      } catch {
        // Ignore unresolvable task wikilink in standalone table cells.
      }
      return;
    }
    try {
      const data = await scope.queryClient.fetchQuery({
        queryKey: ['notes', scope.userID, 'standalone-wikilink', target],
        queryFn: ({ signal }) => scope.resolveNote(target, signal),
        staleTime: 30_000,
      });
      if (data?.target && data.target.in_note_folder) {
        scope.openNote(data.target.id, data.heading_line);
      }
    } catch {
      // Ignore unresolvable note wikilink in standalone table cells.
    }
  };
}

export function createStandaloneMarkdownState({
  doc,
  surface = 'task',
  scope,
  itemLinks,
  itemLinkAutocomplete,
  onFilterTag,
  scopeCompartment,
  readOnly = false,
  readOnlyCompartment,
  placeholder,
  ariaLabel = 'Description',
  initialSelection,
  onDocChange,
  onBlur,
  onFormatStateChange,
  onViewUpdate,
}: StandaloneMarkdownStateConfig): EditorState {
  const lineSeparator = detectLineSeparator(doc);
  const enableItemLinks = surface !== 'task';
  const scopeExtension = [
    styledTagOptions.of({
      enabled: enableItemLinks,
      ...(enableItemLinks && onFilterTag ? { onFilterTag } : {}),
    }),
    ...(scope ? [standaloneWikilinkScope.of(scope)] : []),
    ...(enableItemLinks && scope ? [tableWikilinkHandler.of(createStandaloneTableWikilinkHandler(scope))] : []),
    ...(enableItemLinks && itemLinks ? [itemLinkScope.of(itemLinks)] : []),
    ...(enableItemLinks && itemLinkAutocomplete ? [itemLinkAutocompleteScope.of(itemLinkAutocomplete)] : []),
  ];
  const readOnlyExtension = [
    EditorState.readOnly.of(readOnly),
    EditorView.editable.of(!readOnly),
  ];
  const extensions = [
    standaloneEditorSurface.of(surface),
    EditorState.lineSeparator.of(lineSeparator),
    history(),
    drawSelection(),
    EditorView.lineWrapping,
    EditorView.contentAttributes.of({
      'aria-label': ariaLabel,
      spellcheck: 'true',
    }),
    markdown({
      base: markdownLanguage,
      extensions: [obsidianSyntax],
      addKeymap: false,
    }),
    outpostSyntaxTheme,
    standaloneEditorTheme,
    styledMarkdown,
    ...(enableItemLinks ? [styledTableEditor, itemLinkWidgets] : []),
    formattingKeys,
    markdownReturnKeymap,
    ...(surface === 'scratchpad' ? [listIndentKeymap] : []),
    tooltips({ position: 'fixed' }),
    enableItemLinks
      ? notesAutocompletion([completeStandaloneWikilink, completeItemLink])
      : [
          autocompletion({ override: [completeStandaloneWikilink], defaultKeymap: false, interactionDelay: 0 }),
          guardedCompletionKeymap,
        ],
    emojiShortcodeExtension({ canComplete: canCompleteInMarkdown }),
    standaloneWikilinkWidgets,
    keymap.of([
      ...editorDefaultKeymap,
      ...historyKeymap,
    ]),
    createEditorEscapeExtension(surface === 'task' ? 'dialog' : surface === 'workbench' ? 'workbench' : 'pane'),
    ...(onBlur
      ? [
          ViewPlugin.fromClass(class {
            private readonly handleFocusOut = (event: FocusEvent) => {
              const related = event.relatedTarget;
              if (related instanceof Node && this.view.dom.contains(related)) return;
              onBlur?.();
            };

            constructor(private readonly view: EditorView) {
              view.dom.addEventListener('focusout', this.handleFocusOut);
            }

            destroy() {
              this.view.dom.removeEventListener('focusout', this.handleFocusOut);
            }
          }),
        ]
      : []),
    scopeCompartment ? scopeCompartment.of(scopeExtension) : scopeExtension,
    readOnlyCompartment ? readOnlyCompartment.of(readOnlyExtension) : readOnlyExtension,
  ];
  if (placeholder) extensions.push(cmPlaceholder(placeholder));
  if (onDocChange || onFormatStateChange || onViewUpdate) {
    extensions.push(
      EditorView.updateListener.of((update) => {
        onViewUpdate?.(update);
        if (onDocChange && update.docChanged && !update.transactions.every((tr) => tr.annotation(externalSync))) {
          onDocChange(serializeEditorDoc(update.state));
        }
        if (onFormatStateChange && (update.docChanged || update.selectionSet || update.focusChanged)) {
          onFormatStateChange(readFormatState(update.state));
        }
      }),
    );
  }
  const text = Text.of(doc.split(lineSeparator));
  const selection = initialSelection
    ? (() => {
        const clamped = clampEditorSelection(initialSelection, text.length, 0);
        return EditorSelection.single(clamped.anchor, clamped.head);
      })()
    : EditorSelection.cursor(0);
  return EditorState.create({ doc: text, selection, extensions });
}

async function fetchAnchorNoteID(queryClient: QueryClient, userID: string, signal?: AbortSignal, force = false): Promise<string | null> {
  const key = ['notes', userID, 'wikilink-anchor'] as const;
  if (!force) {
    const cached = queryClient.getQueryData<string | null>(key);
    if (typeof cached === 'string' && cached.length > 0) return cached;
  }
  const list = await apiClient.GET('/api/v1/notes', {
    signal,
    params: { query: { limit: 1 } },
  }).then((res) => (res.response.ok ? res.data : undefined)).catch(() => undefined);
  const firstID = list?.items?.[0]?.id ?? null;
  if (firstID) {
    queryClient.setQueryData(key, firstID);
  } else {
    queryClient.removeQueries({ queryKey: key, exact: true });
  }
  return firstID;
}

async function fetchTasksForWikilinks(queryClient: QueryClient, userID: string, signal: AbortSignal): Promise<TaskResource[]> {
  return queryClient.fetchQuery({
    queryKey: ['tasks', userID, 'wikilink-candidates'] as const,
    staleTime: 10_000,
    queryFn: async () => {
      const items: TaskResource[] = [];
      let after: string | undefined;
      for (let pageCount = 0; pageCount < 5; pageCount++) {
        const page = requireData(
          await apiClient.GET('/api/v1/tasks', {
            signal,
            params: {
              query: {
                view: 'board',
                limit: 200,
                ...(after ? { after } : {}),
              },
            },
          }),
        );
        items.push(...(page.items ?? []));
        if (!page.has_more || !page.next_cursor) break;
        after = page.next_cursor;
      }
      return items;
    },
  });
}

function editorPosition(view: EditorView, source: string, position: number) {
  if (view.state.lineBreak === '\r\n') {
    return position - (source.slice(0, position).split('\r\n').length - 1);
  }
  return position;
}

export interface NoteMarkdownEditorProps {
  standalone?: false;
  /** Identifies whether this note is hosted inside Notes or standalone Drive Markdown. */
  surface?: 'notes' | 'drive';
  /** Changing docKey replaces the source and its history inside the open editor. */
  docKey: string;
  userID: string;
  note: NoteDocument;
  initialContent: string;
  /** Live shared-session draft content; syncs edits from sibling editors in the same tab. */
  liveContent?: string;
  /** Origin ID of the last edit in the shared session, or null for external/programmatic resets. */
  liveOrigin?: string | null;
  /** Stable origin ID for this mounted editor instance. */
  editorOrigin?: string;
  mode: EditorMode;
  propertiesDisabled?: boolean;
  onChange: (nextContent: string) => void;
  onToggleMode: () => void;
  editorViewRef?: React.MutableRefObject<EditorView | null>;
  openTemplate?: OpenTemplatePicker;
  /** Where the Note info button (Properties, Outline & links) goes, in the editor toolbar. */
  infoSlot?: HTMLElement | null;
  /** Where the formatting bar goes, in the editor header. Without one it sits above the text. */
  formatSlot?: HTMLElement | null;
  /** Reports the note's leading `# Heading`, or null when the body does not start with one. */
  onLeadingHeading?: (heading: string | null) => void;
  /** A Notes search whose words are marked in the text. */
  highlight?: string;
  /** Optional Notes tag filter triggered by Cmd/Ctrl+Click on inline `#tag` pills. */
  onFilterTag?: (tag: string) => void;
  /** True when the note was just created or explicitly opened to rename its title. */
  autoFocusTitle?: boolean;
}

export interface StandaloneMarkdownEditorProps {
  standalone: true;
  /** Identifies the standalone host surface so capabilities can vary cleanly per host. */
  surface: StandaloneEditorSurface;
  /** Changing docKey replaces the source and its history inside the open editor. */
  docKey: string;
  userID: string;
  initialContent: string;
  /** Live shared-session draft content; syncs edits from sibling editors in the same tab. */
  liveContent?: string;
  /** Origin ID of the last edit in the shared session, or null for external/programmatic resets. */
  liveOrigin?: string | null;
  /** Stable origin ID for this mounted editor instance. */
  editorOrigin?: string;
  /** Makes the editor non-editable (e.g. read-only Workspaces). */
  readOnly?: boolean;
  onChange: (nextContent: string) => void;
  placeholder?: string;
  ariaLabel?: string;
  /** Enables `[[T-` task autocomplete and clickable task wikilinks (never enabled on Note files). */
  enableTaskLinks?: boolean;
  onOpenTask?: (taskRef: string) => void;
  onOpenNote?: (noteID: string, line?: number) => void;
  /** Optional Notes tag filter triggered by Cmd/Ctrl+Click on inline `#tag` pills. */
  onFilterTag?: (tag: string) => void;
  onBlur?: () => void;
  editorViewRef?: React.MutableRefObject<EditorView | null>;
  /** Optional portal target for the shared Notes FormatBar (Aa, B, I, Checklist, Link). */
  formatSlot?: HTMLElement | null;
  /** Renders the shared Notes FormatBar inline above the editor when no formatSlot is supplied. */
  showFormatBar?: boolean;
  className?: string;
  testID?: string;
}

export type MarkdownEditorProps = NoteMarkdownEditorProps | StandaloneMarkdownEditorProps;

export function MarkdownEditor(props: MarkdownEditorProps) {
  if (props.standalone) {
    return <StandaloneMarkdownEditor {...props} />;
  }
  return <NoteMarkdownEditor {...props} />;
}

function buildNoteWikilinkResolver({
  resolveNote,
  suggestNotes,
}: {
  resolveNote: (target: string, signal?: AbortSignal) => Promise<WikilinkResolution>;
  suggestNotes: (query: string, signal: AbortSignal) => Promise<readonly WikilinkSuggestion[]>;
}): NonNullable<ItemLinkAutocompleteScope['resolveNoteWikilinkTarget']> {
  return async (candidate, signal) => {
    const path = candidate.subtitle?.trim() ?? '';
    const stem = noteWikilinkStem(path || candidate.title);
    if (!stem) return null;

    // 1. Check whether bare `[[stem]]` resolves unambiguously to this exact Note ID.
    try {
      const bare = await resolveNote(stem, signal);
      if (bare.status === 'resolved' && bare.target?.id === candidate.targetID) {
        return stem;
      }
    } catch {
      // Fall through to server suggestion / full-path fallback.
    }

    // 2. Ask the server's shortestWikilink algorithm for the exact matching path.
    if (signal && path) {
      try {
        const suggestions = await suggestNotes(stem, signal);
        const exact = suggestions.find((item) => item.path === path && !item.target.includes('|'));
        if (exact?.target) return exact.target;
      } catch {
        // Fall through to full-path fallback.
      }
    }

    // 3. Fall back to root-qualified Workspace path (resolves uniquely by exact rel_path).
    if (path && /\.(md|markdown)$/i.test(path)) {
      const stripped = path.replace(/\.(md|markdown)$/i, '');
      const fullTarget = /\.(md|markdown)$/i.test(stripped) ? path : stripped;
      return `/${fullTarget.replace(/^\/+/, '')}`;
    }

    return null;
  };
}

function buildItemLinkAutocompleteScope(
  queryClient: QueryClient,
  userID: string,
  options: {
    currentItemID?: string;
    supportsNoteWikilinks: boolean;
    resolveNoteWikilinkTarget?: ItemLinkAutocompleteScope['resolveNoteWikilinkTarget'];
  },
): ItemLinkAutocompleteScope {
  return {
    userID,
    ...(options.currentItemID ? { currentItemID: options.currentItemID } : {}),
    supportsNoteWikilinks: options.supportsNoteWikilinks,
    getCapabilities: () =>
      queryClient.getQueryData<WorkspaceCapabilities>(capabilitiesQuery(userID).queryKey),
    getRecentItems: () => readRecentItems(userID),
    searchItems: ({ q, kinds, limit }, signal) => {
      const cachedPrefs = queryClient.getQueryData<{ calendar_timezone?: string }>(
        preferencesQuery(userID).queryKey,
      );
      const timezone =
        cachedPrefs?.calendar_timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
      return searchWorkspaceLinks({ q, kinds, limit, timezone }, signal);
    },
    resolveCanonicalURI: (params, signal) => resolveItemLink(params, signal),
    ...(options.resolveNoteWikilinkTarget
      ? { resolveNoteWikilinkTarget: options.resolveNoteWikilinkTarget }
      : {}),
  };
}

function StandaloneMarkdownEditor({
  surface,
  docKey,
  userID,
  initialContent,
  liveContent,
  liveOrigin,
  editorOrigin,
  readOnly = false,
  onChange,
  placeholder,
  ariaLabel = 'Description',
  enableTaskLinks = false,
  onOpenTask,
  onOpenNote,
  onFilterTag,
  onBlur,
  editorViewRef,
  formatSlot,
  showFormatBar = false,
  className,
  testID = 'standalone-markdown-editor',
}: StandaloneMarkdownEditorProps) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [formatState, setFormatState] = useState<FormatState>(emptyFormatState);
  const trackFormatBar = formatSlot !== undefined || showFormatBar;
  const trackFormatBarRef = useRef(trackFormatBar);
  trackFormatBarRef.current = trackFormatBar;
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const positionControllerRef = useRef<EditorPositionController | null>(null);
  const scopeCompartment = useRef(new Compartment());
  const readOnlyCompartment = useRef(new Compartment());
  const currentKey = useRef(docKey);
  const resumeKey = surface === 'scratchpad'
    ? editorPositionKey('scratchpad')
    : surface === 'workbench'
      ? editorPositionKey('workbench')
      : undefined;
  const userIDRef = useRef(userID);
  const resumeKeyRef = useRef(resumeKey);
  const initialContentRef = useRef(initialContent);
  const readOnlyRef = useRef(readOnly);
  const onChangeRef = useRef(onChange);
  const onBlurRef = useRef(onBlur);
  const onOpenTaskRef = useRef(onOpenTask);
  const onOpenNoteRef = useRef(onOpenNote);
  const onFilterTagRef = useRef(onFilterTag);

  userIDRef.current = userID;
  resumeKeyRef.current = resumeKey;
  initialContentRef.current = initialContent;
  readOnlyRef.current = readOnly;
  onChangeRef.current = onChange;
  onBlurRef.current = onBlur;
  onOpenTaskRef.current = onOpenTask;
  onOpenNoteRef.current = onOpenNote;
  onFilterTagRef.current = onFilterTag;
  const filterTag = useCallback(
    (tag: string) => {
      if (onFilterTagRef.current) {
        onFilterTagRef.current(tag);
        return;
      }
      void navigate({ to: '/notes', search: { tags: [tag] } });
    },
    [navigate],
  );
  const filterTagRef = useRef(filterTag);
  filterTagRef.current = filterTag;

  const openNote = useCallback(
    (id: string, line?: number) => {
      if (onOpenNoteRef.current) {
        onOpenNoteRef.current(id, line);
        return;
      }
      void navigate({ to: '/notes/$noteId', params: { noteId: id }, search: line ? { line } : {} });
    },
    [navigate],
  );

  const openTask = useCallback(
    (ref: string) => {
      if (onOpenTaskRef.current) {
        onOpenTaskRef.current(ref);
        return;
      }
      void navigate({ to: '/tasks/$taskRef', params: { taskRef: ref } });
    },
    [navigate],
  );

  const scope = useMemo<StandaloneWikilinkScope>(() => ({
    queryClient,
    userID,
    enableTaskLinks,
    suggestNotes: async (query, signal) => {
      if (isRelativeNoteWikilinkTarget(query)) return [];
      let anchorID = await fetchAnchorNoteID(queryClient, userID, signal);
      if (!anchorID) return [];
      try {
        const res = await suggestWikilinks(anchorID, query, signal);
        return res.items ?? [];
      } catch (err) {
        if (err instanceof APIError && err.status === 404) {
          anchorID = await fetchAnchorNoteID(queryClient, userID, signal, true);
          if (!anchorID) return [];
          const retry = await suggestWikilinks(anchorID, query, signal).catch(() => undefined);
          return retry?.items ?? [];
        }
        return [];
      }
    },
    suggestTasks: async (query, signal) => {
      const items = await fetchTasksForWikilinks(queryClient, userID, signal).catch(() => []);
      return filterTaskWikilinkSuggestions(items, query);
    },
    resolveNote: async (target, signal) => {
      if (isRelativeNoteWikilinkTarget(target)) return { status: 'missing', creatable: false };
      let anchorID = await fetchAnchorNoteID(queryClient, userID, signal);
      if (!anchorID) return { status: 'missing', creatable: false };
      try {
        return await resolveWikilink(anchorID, target, signal);
      } catch (err) {
        if (err instanceof APIError && err.status === 404) {
          anchorID = await fetchAnchorNoteID(queryClient, userID, signal, true);
          if (!anchorID) return { status: 'missing', creatable: false };
          return await resolveWikilink(anchorID, target, signal);
        }
        throw err;
      }
    },
    resolveTask: async (ref, signal) => {
      const res = await apiClient.GET('/api/v1/tasks/{id}', {
        signal,
        params: { path: { id: ref } },
      });
      if (!res.response.ok || !res.data) return null;
      return { ref: res.data.ref, title: res.data.title };
    },
    openNote,
    openTask,
  }), [enableTaskLinks, openNote, openTask, queryClient, userID]);

  const itemLinksScope = useMemo<ItemLinkScope | undefined>(
    () => surface === 'task'
      ? undefined
      : { open: (parsed) => openItemLink({ userID, queryClient, navigate, parsed }) },
    [navigate, queryClient, surface, userID],
  );
  const itemLinksScopeRef = useRef(itemLinksScope);
  itemLinksScopeRef.current = itemLinksScope;

  const itemAutocomplete = useMemo<ItemLinkAutocompleteScope | undefined>(
    () => (surface === 'task'
      ? undefined
      : buildItemLinkAutocompleteScope(queryClient, userID, {
          supportsNoteWikilinks: true,
          resolveNoteWikilinkTarget: buildNoteWikilinkResolver({
            resolveNote: scope.resolveNote,
            suggestNotes: scope.suggestNotes,
          }),
        })),
    [queryClient, scope.resolveNote, scope.suggestNotes, surface, userID],
  );
  const itemAutocompleteRef = useRef(itemAutocomplete);
  itemAutocompleteRef.current = itemAutocomplete;

  const scopeRef = useRef(scope);
  scopeRef.current = scope;

  const buildStandaloneState = useCallback(
    (doc: string, initialSelection?: { anchor: number; head: number }) => createStandaloneMarkdownState({
      doc,
      surface,
      scope: scopeRef.current,
      itemLinks: itemLinksScopeRef.current,
      itemLinkAutocomplete: itemAutocompleteRef.current,
      onFilterTag: surface !== 'task' ? (tag) => filterTagRef.current(tag) : undefined,
      scopeCompartment: scopeCompartment.current,
      readOnly: readOnlyRef.current,
      readOnlyCompartment: readOnlyCompartment.current,
      placeholder,
      ariaLabel,
      initialSelection,
      onDocChange: (nextDoc) => onChangeRef.current(nextDoc),
      onBlur: () => {
        positionControllerRef.current?.flush();
        onBlurRef.current?.();
      },
      onViewUpdate: (update) => {
        positionControllerRef.current?.onEditorUpdate(update);
      },
      onFormatStateChange: (next) => {
        if (!trackFormatBarRef.current) return;
        setFormatState((current) => (sameFormatState(current, next) ? current : next));
      },
    }),
    [ariaLabel, placeholder, surface],
  );

  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    currentKey.current = docKey;
    const activeResumeKey = resumeKeyRef.current;
    const remembered = activeResumeKey ? readEditorPosition(userIDRef.current, activeResumeKey) : undefined;
    const state = buildStandaloneState(
      initialContentRef.current,
      remembered ? { anchor: remembered.anchor, head: remembered.head } : undefined,
    );
    const view = new EditorView({ state, parent: host });
    viewRef.current = view;
    if (editorViewRef) editorViewRef.current = view;

    const controller = activeResumeKey
      ? createEditorPositionController(view, {
          userID: userIDRef.current,
          itemKey: activeResumeKey,
        })
      : null;
    positionControllerRef.current = controller;
    if (controller && remembered) {
      const anchor = remembered.topPos !== undefined
        ? { topPos: remembered.topPos, topOffset: remembered.topOffset ?? 0 }
        : undefined;
      controller.restore(remembered.scrollTop, remembered.scrollLeft, anchor);
    }

    if (trackFormatBarRef.current) {
      const next = readFormatState(view.state);
      setFormatState((current) => (sameFormatState(current, next) ? current : next));
    }
    return () => {
      positionControllerRef.current?.dispose();
      positionControllerRef.current = null;
      view.destroy();
      viewRef.current = null;
      if (editorViewRef) editorViewRef.current = null;
    };
  }, [buildStandaloneState, editorViewRef]);

  useLayoutEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    if (currentKey.current !== docKey) {
      const sameDocument = currentKey.current.split(':', 1)[0] === docKey.split(':', 1)[0];
      currentKey.current = docKey;
      if (sameDocument) {
        const state = buildStandaloneState(initialContent);
        const previous = view.state.selection;
        const clamp = (position: number) => Math.min(position, state.doc.length);
        const selection = EditorSelection.create(
          previous.ranges.map(({ anchor, head }) => EditorSelection.range(clamp(anchor), clamp(head))),
          previous.mainIndex,
        );
        const { scrollTop, scrollLeft } = readEditorScroll(view);
        view.setState(state.update({ selection }).state);
        writeEditorScroll(view, scrollTop, scrollLeft);
      } else {
        const activeResumeKey = resumeKeyRef.current;
        if (activeResumeKey) {
          positionControllerRef.current?.switchTarget(userIDRef.current, activeResumeKey);
        }
        const remembered = activeResumeKey ? readEditorPosition(userIDRef.current, activeResumeKey) : undefined;
        const state = buildStandaloneState(
          initialContent,
          remembered ? { anchor: remembered.anchor, head: remembered.head } : undefined,
        );
        view.setState(state);
        if (positionControllerRef.current && remembered) {
          const anchor = remembered.topPos !== undefined
            ? { topPos: remembered.topPos, topOffset: remembered.topOffset ?? 0 }
            : undefined;
          positionControllerRef.current.restore(remembered.scrollTop, remembered.scrollLeft, anchor);
        } else {
          writeEditorScroll(view, 0, 0);
        }
      }
      return;
    }
    if (liveContent !== undefined) {
      if (!editorOrigin || liveOrigin !== editorOrigin) {
        syncEditorDoc(view, liveContent, buildStandaloneState);
      }
      return;
    }
    // Sync server/external description updates (e.g. returning after a prior
    // save settles or SSE updates) when the editor is not actively focused.
    if (!view.hasFocus && serializeEditorDoc(view.state) !== initialContent) {
      const state = buildStandaloneState(initialContent);
      view.setState(state);
    }
  }, [buildStandaloneState, docKey, editorOrigin, initialContent, liveContent, liveOrigin]);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: scopeCompartment.current.reconfigure([
        styledTagOptions.of({
          enabled: surface !== 'task',
          ...(surface !== 'task' ? { onFilterTag: (tag) => filterTagRef.current(tag) } : {}),
        }),
        standaloneWikilinkScope.of(scope),
        ...(surface !== 'task' ? [tableWikilinkHandler.of(createStandaloneTableWikilinkHandler(scope))] : []),
        ...(itemLinksScope ? [itemLinkScope.of(itemLinksScope)] : []),
        ...(itemAutocomplete ? [itemLinkAutocompleteScope.of(itemAutocomplete)] : []),
      ]),
    });
  }, [itemAutocomplete, itemLinksScope, scope, surface]);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: readOnlyCompartment.current.reconfigure([
        EditorState.readOnly.of(readOnly),
        EditorView.editable.of(!readOnly),
      ]),
    });
  }, [readOnly]);

  const formatBar = formatSlot
    ? createPortal(<FormatBar viewRef={viewRef} active={formatState} surface={surface} disabled={readOnly} />, formatSlot)
    : showFormatBar
      ? <FormatBar viewRef={viewRef} active={formatState} surface={surface} disabled={readOnly} />
      : null;

  return (
    <>
      {formatBar}
      <div
        ref={hostRef}
        className={className ? `notes-editor-host notes-editor-standalone ${className}` : 'notes-editor-host notes-editor-standalone'}
        data-testid={testID}
        data-mode="styled"
        data-editor-surface={surface}
      />
    </>
  );
}

function NoteMarkdownEditor({
  surface = 'notes',
  docKey,
  userID,
  note,
  initialContent,
  liveContent,
  liveOrigin,
  editorOrigin,
  mode,
  propertiesDisabled = false,
  onChange,
  onToggleMode,
  editorViewRef,
  openTemplate,
  infoSlot,
  formatSlot,
  onLeadingHeading,
  highlight,
  onFilterTag,
  autoFocusTitle = false,
}: NoteMarkdownEditorProps) {
  const [source, setSource] = useState(initialContent);
  const [linkNotice, setLinkNotice] = useState('');
  const [formatState, setFormatState] = useState<FormatState>(emptyFormatState);
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { canWrite, readOnly } = useDriveUploads();
  const openingLine = useSearch({ strict: false, select: (search) => search.line });
  const [outlineOpen, setOutlineOpen] = useState(false);
  const outlineSource = useDeferredValue(outlineOpen ? source : '');
  const propertiesID = useId();
  const attachments = useAttachments(userID, note);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const positionControllerRef = useRef<EditorPositionController | null>(null);
  const modeCompartmentRef = useRef<Compartment | null>(null);
  const configuredModeRef = useRef<{ mode: EditorMode; openTemplate: OpenTemplatePicker | undefined } | null>(null);
  const resumeKey = editorPositionKey(surface, note.id);
  const userIDRef = useRef(userID);
  const resumeKeyRef = useRef(resumeKey);
  const autoFocusTitleRef = useRef(autoFocusTitle);
  const openingLineRef = useRef(openingLine);
  const initialPlanKindRef = useRef<ResolvedInitialPosition['kind']>('default');
  const handledInitialOpeningLineRef = useRef(false);
  const initialModeRef = useRef(mode);
  const initialContentRef = useRef(initialContent);
  const currentKey = useRef(docKey);
  const onChangeRef = useRef(onChange);
  const onToggleModeRef = useRef(onToggleMode);
  const openTemplateRef = useRef(openTemplate);
  const onFilterTagRef = useRef(onFilterTag);
  onFilterTagRef.current = onFilterTag;
  const filterTag = useCallback(
    (tag: string) => {
      if (onFilterTagRef.current) {
        onFilterTagRef.current(tag);
        return;
      }
      void navigate({ to: '/notes', search: { tags: [tag] } });
    },
    [navigate],
  );
  const filterTagRef = useRef(filterTag);
  filterTagRef.current = filterTag;

  const openLink = useCallback((id: string, line?: number) => {
    if (id === note.id) {
      const view = viewRef.current;
      if (view && line && line <= view.state.doc.lines) revealPosition(view, view.state.doc.line(line).from);
      return;
    }
    void navigate({ to: '/notes/$noteId', params: { noteId: id }, search: line ? { line } : {} });
  }, [navigate, note.id]);

  const scopes = useMemo(() => [
    attachments.scope,
    styledTagOptions.of({
      enabled: true,
      onFilterTag: (tag) => filterTagRef.current(tag),
    }),
    itemLinkScope.of({
      open: (parsed) => openItemLink({ userID, queryClient, navigate, parsed }),
    }),
    itemLinkAutocompleteScope.of(buildItemLinkAutocompleteScope(queryClient, userID, {
      currentItemID: note.id,
      supportsNoteWikilinks: note.in_note_folder,
      ...(note.in_note_folder
        ? {
            resolveNoteWikilinkTarget: buildNoteWikilinkResolver({
              resolveNote: (target, signal) => resolveWikilink(note.id, target, signal),
              suggestNotes: async (query, signal) =>
                (await suggestWikilinks(note.id, query, signal)).items ?? [],
            }),
          }
        : {}),
    })),
    noteTagAutocompleteScope.of({
      suggestTags: (prefix, signal) => fetchSharedTags(prefix, 8, signal),
    }),
    note.in_note_folder ? wikilinkScope.of({
      queryClient, userID, noteID: note.id, notePath: note.path, canCreate: canWrite,
      open: openLink, announce: setLinkNotice,
    }) : [],
  ], [attachments.scope, canWrite, navigate, note.id, note.in_note_folder, note.path, openLink, queryClient, userID]);
  const scopeCompartment = useRef(new Compartment());
  const readOnlyCompartment = useRef(new Compartment());
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;
  const highlightKey = searchTerms(highlight).join('\u0000');
  const highlightExtension = useMemo(() => searchHighlight(highlightKey ? highlightKey.split('\u0000') : []), [highlightKey]);
  const highlightCompartment = useRef(new Compartment());
  const highlightRef = useRef(highlightExtension);
  highlightRef.current = highlightExtension;
  const scopeRef = useRef(scopes);
  scopeRef.current = scopes;

  userIDRef.current = userID;
  resumeKeyRef.current = resumeKey;
  autoFocusTitleRef.current = autoFocusTitle;
  openingLineRef.current = openingLine;
  initialModeRef.current = mode;
  initialContentRef.current = initialContent;
  onChangeRef.current = onChange;
  onToggleModeRef.current = onToggleMode;
  openTemplateRef.current = openTemplate;

  function resolveInitialPlan(doc: string, activeMode: EditorMode, itemKey: string) {
    const lineSeparator = detectLineSeparator(doc);
    const text = Text.of(doc.split(lineSeparator));
    const minOffset = concealedFrontmatterMinPos(text, activeMode);
    const defaultAnchor = defaultEditorAnchor(text, activeMode);
    const remembered = readEditorPosition(userIDRef.current, itemKey);
    return resolveInitialEditorPosition({
      docLength: text.length,
      lineCount: text.lines,
      lineFrom: (lineNumber) => text.line(lineNumber).from,
      minOffset,
      defaultAnchor,
      autoFocusTitle: autoFocusTitleRef.current,
      jumpLine: openingLineRef.current,
      remembered,
    });
  }

  function buildState(
    doc: string,
    mode: EditorMode,
    compartment: Compartment,
    initialSelection?: { anchor: number; head: number },
  ) {
    return createMarkdownEditorState({
      doc,
      mode,
      modeCompartment: compartment,
      initialSelection,
      resourceExtensions: [
        attachments.extensions,
        scopeCompartment.current.of(scopeRef.current),
        readOnlyCompartment.current.of([
          EditorState.readOnly.of(readOnlyRef.current),
          EditorView.editable.of(!readOnlyRef.current),
        ]),
        highlightCompartment.current.of(highlightRef.current),
        EditorView.updateListener.of((update) => {
          positionControllerRef.current?.onEditorUpdate(update);
          if (!update.docChanged && !update.selectionSet && !update.focusChanged) return;
          const next = readFormatState(update.state);
          setFormatState((current) => sameFormatState(current, next) ? current : next);
        }),
      ],
      openTemplate: openTemplateRef.current,
      onToggleMode: () => onToggleModeRef.current(),
      onDocChange(nextDoc) {
        setSource(nextDoc);
        onChangeRef.current(nextDoc);
      },
    });
  }

  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    currentKey.current = docKey;
    const modeCompartment = new Compartment();
    modeCompartmentRef.current = modeCompartment;

    const plan = resolveInitialPlan(initialContentRef.current, initialModeRef.current, resumeKeyRef.current);
    initialPlanKindRef.current = plan.kind;
    handledInitialOpeningLineRef.current = false;
    const initialSelection = plan.kind === 'remembered' || plan.kind === 'jump'
      ? { anchor: plan.anchor, head: plan.head }
      : undefined;

    const state = buildState(initialContentRef.current, initialModeRef.current, modeCompartment, initialSelection);
    configuredModeRef.current = { mode: initialModeRef.current, openTemplate: openTemplateRef.current };
    const view = new EditorView({ state, parent: host });
    viewRef.current = view;
    if (editorViewRef) editorViewRef.current = view;

    const controller = createEditorPositionController(view, {
      userID: userIDRef.current,
      itemKey: resumeKeyRef.current,
      suppressSaveUntilInteraction: plan.kind === 'title',
    });
    positionControllerRef.current = controller;
    if (plan.kind === 'remembered') {
      const anchor = plan.topPos !== undefined
        ? { topPos: plan.topPos, topOffset: plan.topOffset ?? 0 }
        : undefined;
      controller.restore(plan.scrollTop, plan.scrollLeft, anchor);
    }

    return () => {
      positionControllerRef.current?.dispose();
      positionControllerRef.current = null;
      configuredModeRef.current = null;
      view.destroy();
      viewRef.current = null;
      modeCompartmentRef.current = null;
      if (editorViewRef) editorViewRef.current = null;
    };
  }, [editorViewRef, attachments.extensions]);

  useLayoutEffect(() => {
    const view = viewRef.current;
    const compartment = modeCompartmentRef.current;
    if (!view || !compartment) return;
    if (currentKey.current !== docKey) {
      const sameDocument = currentKey.current.split(':', 1)[0] === docKey.split(':', 1)[0];
      currentKey.current = docKey;

      if (sameDocument) {
        const state = buildState(initialContent, initialModeRef.current, compartment);
        const previous = view.state.selection;
        const clamp = (position: number) => Math.min(position, state.doc.length);
        const selection = EditorSelection.create(
          previous.ranges.map(({ anchor, head }) => EditorSelection.range(clamp(anchor), clamp(head))),
          previous.mainIndex,
        );
        const { scrollTop, scrollLeft } = readEditorScroll(view);
        view.setState(state.update({ selection }).state);
        writeEditorScroll(view, scrollTop, scrollLeft);
      } else {
        const plan = resolveInitialPlan(initialContent, initialModeRef.current, resumeKeyRef.current);
        initialPlanKindRef.current = plan.kind;
        handledInitialOpeningLineRef.current = false;
        positionControllerRef.current?.switchTarget(userIDRef.current, resumeKeyRef.current, plan.kind === 'title');
        const initialSelection = plan.kind === 'remembered' || plan.kind === 'jump'
          ? { anchor: plan.anchor, head: plan.head }
          : undefined;
        const state = buildState(initialContent, initialModeRef.current, compartment, initialSelection);
        view.setState(state);
        if (plan.kind === 'remembered') {
          const anchor = plan.topPos !== undefined
            ? { topPos: plan.topPos, topOffset: plan.topOffset ?? 0 }
            : undefined;
          positionControllerRef.current?.restore(plan.scrollTop, plan.scrollLeft, anchor);
        } else {
          writeEditorScroll(view, 0, 0);
        }
      }
      configuredModeRef.current = { mode: initialModeRef.current, openTemplate: openTemplateRef.current };
      setSource(initialContent);
      return;
    }
    if (liveContent !== undefined && (!editorOrigin || liveOrigin !== editorOrigin)) {
      if (syncEditorDoc(view, liveContent, (doc) => buildState(doc, initialModeRef.current, compartment))) {
        setSource(liveContent);
      }
    }
  }, [docKey, editorOrigin, initialContent, liveContent, liveOrigin]);

  // Single-buffer Compartment reconfiguration: preserves cursor, selection,
  // viewport scroll anchor, undo/redo history, and untouched document bytes.
  useEffect(() => {
    const view = viewRef.current;
    const compartment = modeCompartmentRef.current;
    if (!view || !compartment) return;
    const previous = configuredModeRef.current;
    if (previous && previous.mode === mode && previous.openTemplate === openTemplate) return;
    configuredModeRef.current = { mode, openTemplate };

    const hadTableFocus = flushActiveTableEditor(view);
    const hadEditorFocus = hadTableFocus
      || view.hasFocus
      || Boolean(view.root.activeElement && view.dom.contains(view.root.activeElement));

    view.dispatch({
      effects: compartment.reconfigure(
        mode === 'styled' ? createStyledExtension(openTemplate) : createRawExtension(),
      ),
    });

    if (hadEditorFocus) {
      view.focus();
    }
  }, [mode, openTemplate]);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: readOnlyCompartment.current.reconfigure([
        EditorState.readOnly.of(readOnly),
        EditorView.editable.of(!readOnly),
      ]),
    });
  }, [readOnly]);

  useEffect(() => {
    if (autoFocusTitle) {
      positionControllerRef.current?.cancelRestore();
    }
  }, [autoFocusTitle]);

  useEffect(() => {
    viewRef.current?.dispatch({ effects: scopeCompartment.current.reconfigure(scopes) });
  }, [scopes]);

  useEffect(() => {
    viewRef.current?.dispatch({ effects: highlightCompartment.current.reconfigure(highlightExtension) });
  }, [highlightExtension]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view || !openingLine || openingLine > view.state.doc.lines) return;
    if (!handledInitialOpeningLineRef.current && initialPlanKindRef.current === 'title') {
      handledInitialOpeningLineRef.current = true;
      return;
    }
    handledInitialOpeningLineRef.current = true;
    revealPosition(view, view.state.doc.line(openingLine).from);
  }, [note.id, openingLine]);

  const heading = leadingHeading(source);
  const reportHeading = useEffectEvent((value: string | null) => onLeadingHeading?.(value));
  useEffect(() => reportHeading(heading), [heading]);

  const frontmatter = frontmatterRange(source);
  const yaml = frontmatter ? source.slice(frontmatter.from, frontmatter.to) : '';
  const bomLength = source.startsWith('\uFEFF') ? 1 : 0;
  const incomplete = !frontmatter && /^---(?:\r?\n|$)/.test(source.slice(bomLength));

  function revealPosition(view: EditorView, position: number) {
    positionControllerRef.current?.onExplicitJump();
    view.dispatch({ selection: { anchor: position }, effects: EditorView.scrollIntoView(position, { y: 'center' }) });
    view.focus();
  }

  function openRaw() {
    const view = viewRef.current;
    if (!view) return;
    if (mode !== 'raw') onToggleMode();
    revealPosition(view, frontmatter ? editorPosition(view, source, frontmatter.from) : 0);
  }

  function applyProperties(patches: readonly SourcePatch[]) {
    const view = viewRef.current;
    if (!view || propertiesDisabled) return;
    if (serializeEditorDoc(view.state) !== source) throw new Error('The note changed. Reopen Properties and try again.');
    if (!frontmatter) {
      const line = view.state.lineBreak;
      view.dispatch({
        changes: { from: bomLength, insert: `---${line}${patches[0]!.insert}---${line}` },
        annotations: propertyEdit.of(true),
      });
      return;
    }
    view.dispatch({
      changes: patches.map(({ from, to, insert }) => ({
        from: editorPosition(view, source, frontmatter.from + from),
        to: editorPosition(view, source, frontmatter.from + to),
        insert,
      })),
      annotations: propertyEdit.of(true),
    });
  }

  function jumpToHeading(position: number) {
    const view = viewRef.current;
    if (view && outlineSource === serializeEditorDoc(view.state)) {
      revealPosition(view, editorPosition(view, outlineSource, position));
    }
  }

  const isPhone = useIsPhone();
  const [infoOpen, setInfoOpen] = useState(false);
  return (
    <div className="notes-document-editing">
      {infoSlot && createPortal(
        <Popover label="Note info" title={isPhone ? 'Note info' : undefined} side="bottom" align="end" open={infoOpen} onOpenChange={setInfoOpen} className="notes-info-popover" testID="note-info"
          trigger={<IconButton icon={Info} label="Note info" />}>
          <Suspense fallback={<p className="notes-properties" role="status">Loading properties…</p>}>
            <NoteProperties userID={userID} inNotesTree={note.in_note_folder} yaml={yaml} hasFrontmatter={Boolean(frontmatter) || incomplete} incomplete={incomplete}
              disabled={propertiesDisabled} lineBreak={viewRef.current?.state.lineBreak ?? '\n'} summaryID={propertiesID}
              onRaw={openRaw} onApply={applyProperties} />
          </Suspense>
          <details className="notes-outline" onToggle={(event) => setOutlineOpen(event.currentTarget.open)}>
            <summary>{note.in_note_folder ? 'Outline & links' : 'Outline'}</summary>
            {outlineOpen && <>
              {note.in_note_folder && <h2>Outline</h2>}
              <NoteOutline source={outlineSource} onJump={jumpToHeading} />
              {note.in_note_folder && <RelatedNotes noteID={note.id} userID={userID} open={openLink} />}
            </>}
          </details>
          <NoteLinkedTasks
            userID={userID}
            noteID={note.id}
            title={note.title}
            inNoteFolder={note.in_note_folder}
            onClosePanel={() => setInfoOpen(false)}
          />
        </Popover>,
        infoSlot,
      )}
      {linkNotice && <p className="notes-editor-status drive-error" role="status">{linkNotice}</p>}
      {attachments.notice && <p className="notes-editor-status drive-error" role="status">{attachments.notice}</p>}
      {formatSlot ? createPortal(<FormatBar viewRef={viewRef} active={formatState} surface={surface} disabled={readOnly} />, formatSlot)
        : <FormatBar viewRef={viewRef} active={formatState} surface={surface} disabled={readOnly} />}
      <div ref={hostRef} className="notes-editor-host" data-testid="markdown-editor" data-mode={mode} />
      {attachments.picker && (
        <AttachmentPicker userID={userID} initialQuery={attachments.picker.query}
          error={attachments.pickerError} pending={attachments.picking}
          close={attachments.closePicker} pick={(id) => void attachments.pick(id)} />
      )}
    </div>
  );
}
