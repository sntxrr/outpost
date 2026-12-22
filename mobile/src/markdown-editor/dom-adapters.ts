import { EditorState, type Compartment, type Extension } from '@codemirror/state';
import {
  EditorView,
  ViewPlugin,
  placeholder as cmPlaceholder,
  tooltips,
  type ViewUpdate,
} from '@codemirror/view';
import {
  attachmentHostAdapter,
  attachmentInput,
  clampEditorSelection,
  createMarkdownEditorState,
  createStandaloneMarkdownState,
  externalLinkHostAdapter,
  filterTaskWikilinkSuggestions,
  insertAttachment,
  itemLinkAutocompleteAdapter,
  itemLinkHostAdapter,
  parseTaskWikilinkRef,
  positionStoreAdapter,
  styledTagOptions,
  tagAutocompleteAdapter,
  trackAttachmentRange,
  wikilinkHostAdapter,
  type AttachmentHostAdapter,
  type AttachmentRange,
  type EditorMode,
  type EditorPosition,
  type ExternalLinkHostAdapter,
  type ItemLinkAutocompleteAdapter,
  type ItemLinkHostAdapter,
  type PositionStoreAdapter,
  type ResolvedAttachment,
  type StandaloneEditorSurface,
  type TagAutocompleteAdapter,
  type TagSuggestion,
  type TaskWikilinkCandidate,
  type WikilinkHostAdapter,
  type WikilinkSuggestion,
} from '@outpost/notes-editor-core';

import { isAllowedInlineImageDataUrl } from './attachment-hydration';
import type { DomHostRequester, MarkdownHostFeatures, MobileResolvedAttachment } from './host-bridge';
import type { MarkdownEditorSurface } from './types';

/** Surfaces that edit a full Note or Drive `.md` file (YAML frontmatter, attachments). */
export function isDocumentSurface(surface: MarkdownEditorSurface): surface is 'note' | 'drive' {
  return surface === 'note' || surface === 'drive';
}

export function standaloneSurfaceFor(surface: MarkdownEditorSurface): StandaloneEditorSurface {
  if (surface === 'scratchpad' || surface === 'workbench') return surface;
  return 'task';
}

/** Per-document key for remembered caret and scroll, matching web's `editorPositionKey`. */
export function mobilePositionKey(surface: MarkdownEditorSurface, docKey: string): string {
  if (surface === 'scratchpad') return 'scratchpad:pane';
  if (surface === 'workbench') return 'scratchpad:workbench';
  if (surface === 'task') return `task:${docKey}`;
  return `note:${docKey}`;
}

export const LOCAL_NOTE_SUGGESTION_LIMIT = 20;

export function filterLocalNoteSuggestions(
  notes: readonly WikilinkSuggestion[],
  query: string,
): WikilinkSuggestion[] {
  const normalized = query.trim().toLowerCase();
  return notes.filter(
    (item) =>
      !normalized ||
      item.label.toLowerCase().includes(normalized) ||
      item.target.toLowerCase().includes(normalized) ||
      (item.path?.toLowerCase().includes(normalized) ?? false),
  );
}

/** Local matches first (instant, offline), then live results the local list did not have. */
export function mergeNoteSuggestions(
  local: readonly WikilinkSuggestion[],
  live: readonly WikilinkSuggestion[],
  limit = LOCAL_NOTE_SUGGESTION_LIMIT,
): WikilinkSuggestion[] {
  const seen = new Set<string>();
  const merged: WikilinkSuggestion[] = [];
  for (const item of [...local, ...live]) {
    const key = item.target.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(item);
    if (merged.length >= limit) break;
  }
  return merged;
}

/** Native callbacks the web view raises. All arguments are JSON-safe. */
export interface DomEditorCallbacks {
  readonly openNote?: (id: string, line?: number) => void;
  readonly openTask?: (ref: string) => void;
  readonly openExternalLink?: (href: string) => void;
  readonly openItemLink?: (uri: string, label: string) => void;
  readonly filterTag?: (tag: string) => void;
  readonly requestAttach?: (token: string, query: string) => void;
  readonly openAttachment?: (id: string, name: string) => void;
  readonly savePosition?: (itemKey: string, positionJson: string) => void;
}

export interface DomEditorScopeDeps {
  readonly surface: MarkdownEditorSurface;
  readonly requester: DomHostRequester;
  readonly features: () => MarkdownHostFeatures;
  readonly noteSuggestions: () => readonly WikilinkSuggestion[];
  readonly taskSuggestions: () => readonly TaskWikilinkCandidate[];
  readonly tagSuggestions: () => readonly TagSuggestion[];
  readonly currentItemID?: () => string | undefined;
  /** False for Drive `.md` files outside `Notes/`, which link Notes as `outpost-item://note/<id>`. */
  readonly supportsNoteWikilinks?: () => boolean;
  /**
   * Whether native has anywhere to attach from (Drive image search or a
   * screen-provided source). When false, `![[` offers no "Embed Drive image"
   * entry and pasted files are ignored instead of opening an empty tray.
   */
  readonly canAttach?: () => boolean;
  readonly callbacks: () => DomEditorCallbacks;
}

export interface DomAttachmentRanges {
  /** Remembers the insertion range and asks native to show the attach tray. */
  begin(view: EditorView, from: number, to: number, query?: string): string | null;
  /** Whether a tracked range still exists for `token` (false after WebView reload). */
  has(token: string): boolean;
  /** Inserts the Markdown native produced for a pending attach request. */
  complete(view: EditorView, token: string, source: string): boolean;
  cancel(token: string): void;
  /** Drops every pending request (the editor switched documents). */
  cancelAll(): void;
}

export interface DomEditorScope {
  readonly wikilinks: WikilinkHostAdapter;
  readonly tagAutocomplete: TagAutocompleteAdapter;
  readonly externalLinks: ExternalLinkHostAdapter;
  readonly itemLinks: ItemLinkHostAdapter;
  readonly itemLinkAutocomplete: ItemLinkAutocompleteAdapter | undefined;
  readonly attachments: AttachmentHostAdapter | undefined;
  readonly attachmentRanges: DomAttachmentRanges;
  readonly positionStore: PositionStoreAdapter;
  readonly filterTag: (tag: string) => void;
  /** Seeds a remembered position that native loaded from its store. */
  readonly seedPosition: (itemKey: string, position: EditorPosition | undefined) => void;
}

const ATTACHMENT_LINK_PREFIX = '#outpost-attachment:';

export function attachmentLinkHref(attachment: Pick<ResolvedAttachment, 'id'>): string {
  return `${ATTACHMENT_LINK_PREFIX}${encodeURIComponent(attachment.id)}`;
}

export function parseAttachmentLinkHref(href: string | null | undefined): string | null {
  if (!href || !href.startsWith(ATTACHMENT_LINK_PREFIX)) return null;
  try {
    return decodeURIComponent(href.slice(ATTACHMENT_LINK_PREFIX.length)) || null;
  } catch {
    return null;
  }
}

/**
 * Builds every CodeMirror host adapter for the sandboxed mobile editor. Each
 * adapter answers from data already in the web view when it can and asks
 * native over the request bridge otherwise, so the web view itself never
 * needs network access or credentials.
 */
export function createDomEditorScope(deps: DomEditorScopeDeps): DomEditorScope {
  const { surface, requester } = deps;
  const has = (kind: keyof MarkdownHostFeatures) => deps.features()[kind] === true;

  const wikilinks: WikilinkHostAdapter = {
    allowRelativeTargets: isDocumentSurface(surface),
    enableTaskLinks: true,
    canCreate: false,
    suggestNotes: async (query, signal) => {
      const local = filterLocalNoteSuggestions(deps.noteSuggestions(), query);
      if (!query.trim() || !has('searchNotes')) return local.slice(0, LOCAL_NOTE_SUGGESTION_LIMIT);
      try {
        const live = await requester.request('searchNotes', { query }, signal);
        return mergeNoteSuggestions(local, Array.isArray(live) ? live : []);
      } catch {
        return local.slice(0, LOCAL_NOTE_SUGGESTION_LIMIT);
      }
    },
    resolveNote: async (target, signal) => {
      if (has('resolveNote')) {
        try {
          return await requester.request('resolveNote', { target }, signal);
        } catch {
          // Fall through to the local list (offline, or the request timed out).
        }
      }
      const clean = target.split('|', 1)[0]?.split('#', 1)[0]?.trim().toLowerCase() ?? '';
      const match = deps.noteSuggestions().find(
        (item) => item.target.toLowerCase() === clean || item.label.toLowerCase() === clean,
      );
      if (match) {
        return { status: 'resolved', target: { id: match.target, name: match.label, in_note_folder: true } };
      }
      return { status: 'missing', creatable: false, target: null };
    },
    openNote: (id, line) => deps.callbacks().openNote?.(id, line),
    suggestTasks: async (query, signal) => {
      const local = filterTaskWikilinkSuggestions(deps.taskSuggestions(), query);
      if (local.length > 0 || !query.trim() || !has('searchTasks')) return local;
      try {
        const live = await requester.request('searchTasks', { query }, signal);
        return filterTaskWikilinkSuggestions(Array.isArray(live) ? live : [], query);
      } catch {
        return local;
      }
    },
    resolveTask: async (ref) => {
      const canonical = parseTaskWikilinkRef(ref);
      if (!canonical) return null;
      const match = deps.taskSuggestions().find((task) => task.ref.toUpperCase() === canonical);
      return match ? { ref: match.ref, title: match.title } : { ref: canonical, title: canonical };
    },
    openTask: (taskRef) => deps.callbacks().openTask?.(taskRef),
  };

  const tagAutocomplete: TagAutocompleteAdapter = {
    suggestTags: async (prefix) => {
      const normalized = prefix.trim().toLowerCase();
      return deps.tagSuggestions().filter((tag) => !normalized || tag.path.toLowerCase().includes(normalized));
    },
  };

  const externalLinks: ExternalLinkHostAdapter = {
    open: (href) => deps.callbacks().openExternalLink?.(href),
  };

  const itemLinks: ItemLinkHostAdapter = {
    open: (parsed, label) => deps.callbacks().openItemLink?.(parsed.rawURI, label),
  };

  const itemLinkAutocomplete: ItemLinkAutocompleteAdapter | undefined =
    surface === 'task'
      ? undefined
      : {
          get currentItemID() {
            return deps.currentItemID?.();
          },
          get supportsNoteWikilinks() {
            return deps.supportsNoteWikilinks?.() ?? surface !== 'drive';
          },
          searchItems: async (params, signal) => {
            if (!has('searchItems')) return [];
            const groups = await requester.request(
              'searchItems',
              { q: params.q, kinds: [...params.kinds], limit: params.limit },
              signal,
            );
            return Array.isArray(groups) ? groups : [];
          },
          resolveCanonicalURI: async (params, signal) => {
            if (!has('resolveCanonicalURI')) return null;
            return requester.request('resolveCanonicalURI', params, signal);
          },
          resolveNoteWikilinkTarget: async (candidate, signal) => {
            if (!has('resolveNoteWikilinkTarget')) return null;
            return requester.request(
              'resolveNoteWikilinkTarget',
              { targetID: candidate.targetID, title: candidate.title, subtitle: candidate.subtitle },
              signal,
            );
          },
        };

  const canAttach = () => deps.canAttach?.() ?? true;
  const openAttachPicker = (view: EditorView, from: number, to: number, query?: string) => {
    attachmentRanges.begin(view, from, to, query ?? '');
  };
  const pendingAttachments = new Map<string, AttachmentRange>();
  let attachSeq = 0;
  const attachmentRanges: DomAttachmentRanges = {
    begin(view, from, to, query = '') {
      if (!canAttach()) return null;
      const range = trackAttachmentRange(view, from, to);
      if (!range) return null;
      attachSeq += 1;
      const token = `att_${attachSeq}`;
      pendingAttachments.set(token, range);
      deps.callbacks().requestAttach?.(token, query);
      return token;
    },
    has(token) {
      return pendingAttachments.has(token);
    },
    complete(view, token, source) {
      const range = pendingAttachments.get(token);
      if (!range) return false;
      pendingAttachments.delete(token);
      try {
        return insertAttachment(view, range, source);
      } finally {
        range.release();
      }
    },
    cancel(token) {
      pendingAttachments.get(token)?.release();
      pendingAttachments.delete(token);
    },
    cancelAll() {
      for (const range of pendingAttachments.values()) range.release();
      pendingAttachments.clear();
    },
  };

  const attachments: AttachmentHostAdapter | undefined = isDocumentSurface(surface)
    ? {
        // Read on every use: `![[` only offers "Embed Drive image" while native can attach.
        get openPicker() {
          return canAttach() ? openAttachPicker : undefined;
        },
        selectImage: (view, from, to, id) => {
          const range = trackAttachmentRange(view, from, to);
          if (!range) return;
          void requester
            .request('attachmentSourceForItem', { itemId: id })
            .then((source) => {
              if (typeof source === 'string' && source) insertAttachment(view, range, source);
            })
            .catch(() => undefined)
            .finally(() => range.release());
        },
        searchImages: async (query, signal) => {
          if (!has('searchImages')) return [];
          const items = await requester.request('searchImages', { query }, signal);
          return Array.isArray(items) ? items : [];
        },
        resolve: async (request, signal) => {
          if (!has('resolveAttachment')) throw new Error('Attachments are unavailable');
          const resolved = await requester.request('resolveAttachment', request, signal);
          if (!resolved) throw new Error('Attachment not found');
          return resolved;
        },
        // Only raster `data:` URLs produced natively are ever handed to `<img>`;
        // anything else (remote URL, SVG, malformed payload) shows "Image unavailable".
        contentURL: (attachment) => {
          const dataUrl = (attachment as MobileResolvedAttachment).image_data_url;
          return isAllowedInlineImageDataUrl(dataUrl) ? dataUrl : '';
        },
        downloadURL: (attachment) => attachmentLinkHref(attachment),
      }
    : undefined;

  const positions = new Map<string, EditorPosition>();
  const positionStore: PositionStoreAdapter = {
    read: (_userID, itemKey) => positions.get(itemKey),
    save: (_userID, itemKey, position) => {
      positions.set(itemKey, position);
      deps.callbacks().savePosition?.(itemKey, JSON.stringify(position));
    },
  };

  return {
    wikilinks,
    tagAutocomplete,
    externalLinks,
    itemLinks,
    itemLinkAutocomplete,
    attachments,
    attachmentRanges,
    positionStore,
    filterTag: (tag) => deps.callbacks().filterTag?.(tag),
    seedPosition: (itemKey, position) => {
      if (position) positions.set(itemKey, position);
      else positions.delete(itemKey);
    },
  };
}

export interface BuildDomStateConfig {
  readonly surface: MarkdownEditorSurface;
  readonly scope: DomEditorScope;
  readonly doc: string;
  readonly mode: EditorMode;
  readonly readOnly?: boolean;
  readonly placeholder?: string;
  readonly modeCompartment: Compartment;
  readonly readOnlyCompartment: Compartment;
  readonly scopeCompartment: Compartment;
  readonly initialSelection?: { anchor: number; head: number };
  readonly onDocChange?: (nextDoc: string) => void;
  readonly onBlur?: () => void;
  readonly onViewUpdate?: (update: ViewUpdate) => void;
}

function blurListener(onBlur: () => void): Extension {
  return ViewPlugin.fromClass(class {
    private readonly handleFocusOut = (event: FocusEvent) => {
      const related = event.relatedTarget;
      if (related instanceof Node && this.view.dom.contains(related)) return;
      onBlur();
    };

    constructor(private readonly view: EditorView) {
      view.dom.addEventListener('focusout', this.handleFocusOut);
    }

    destroy() {
      this.view.dom.removeEventListener('focusout', this.handleFocusOut);
    }
  });
}

/**
 * Creates the editor state for a mobile surface. Notes and Drive `.md` files
 * use the full Notes editor (YAML frontmatter hidden in Styled, plain text in
 * Raw, attachments, tables); Task descriptions, `Scratchpad` and the
 * `Workbench` `Scratchpad` use the standalone editor.
 */
export function buildMarkdownEditorDomState(config: BuildDomStateConfig): EditorState {
  const { scope, surface } = config;
  if (isDocumentSurface(surface)) {
    const scopeExtension: Extension = [
      // Tag pills open search on long-press (`dom-long-press.ts`); the core
      // callback also covers Cmd/Ctrl-click from a hardware keyboard and mouse.
      styledTagOptions.of({ enabled: true, onFilterTag: scope.filterTag }),
      wikilinkHostAdapter.of(scope.wikilinks),
      itemLinkHostAdapter.of(scope.itemLinks),
      ...(scope.itemLinkAutocomplete ? [itemLinkAutocompleteAdapter.of(scope.itemLinkAutocomplete)] : []),
      tagAutocompleteAdapter.of(scope.tagAutocomplete),
      externalLinkHostAdapter.of(scope.externalLinks),
      positionStoreAdapter.of(scope.positionStore),
      ...(scope.attachments ? [attachmentHostAdapter.of(scope.attachments)] : []),
    ];
    const readOnly = config.readOnly ?? false;
    const state = createMarkdownEditorState({
      doc: config.doc,
      mode: config.mode,
      modeCompartment: config.modeCompartment,
      profile: 'mobile',
      initialSelection: config.initialSelection,
      onDocChange: config.onDocChange,
      resourceExtensions: [
        config.scopeCompartment.of(scopeExtension),
        config.readOnlyCompartment.of([EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)]),
        tooltips({ position: 'fixed' }),
        // Pasted or dropped files cannot cross the bridge as `File` objects; open
        // the native attach tray at that spot instead of silently dropping them.
        attachmentInput((view, _files, position) => {
          scope.attachmentRanges.begin(view, position, position, '');
        }),
        ...(config.placeholder ? [cmPlaceholder(config.placeholder)] : []),
        ...(config.onBlur ? [blurListener(config.onBlur)] : []),
        ...(config.onViewUpdate ? [EditorView.updateListener.of(config.onViewUpdate)] : []),
      ],
    });
    return state;
  }

  return createStandaloneMarkdownState({
    doc: config.doc,
    surface: standaloneSurfaceFor(surface),
    profile: 'mobile',
    mode: config.mode,
    modeCompartment: config.modeCompartment,
    readOnly: config.readOnly ?? false,
    readOnlyCompartment: config.readOnlyCompartment,
    scopeCompartment: config.scopeCompartment,
    wikilinks: scope.wikilinks,
    itemLinks: scope.itemLinks,
    itemLinkAutocomplete: scope.itemLinkAutocomplete,
    tagAutocomplete: scope.tagAutocomplete,
    externalLinks: scope.externalLinks,
    positionStore: scope.positionStore,
    onFilterTag: scope.filterTag,
    placeholder: config.placeholder,
    ariaLabel: 'Markdown editor',
    initialSelection: config.initialSelection,
    onDocChange: config.onDocChange,
    onBlur: config.onBlur,
    onViewUpdate: config.onViewUpdate,
  });
}

export type OpenPositionPlan =
  | { readonly kind: 'focus-end' }
  | {
      readonly kind: 'restore';
      readonly anchor: number;
      readonly head: number;
      readonly scrollTop: number;
      readonly scrollLeft: number;
      readonly scrollAnchor?: { readonly topPos: number; readonly topOffset: number };
    }
  | { readonly kind: 'none' };

/**
 * What to do right after a document opens:
 * - `autoFocus` (and editable): focus with the cursor at the end of the text,
 *   so the keyboard comes up ready to keep writing.
 * - otherwise, with a remembered position and no explicit selection: put the
 *   caret and scroll back where they were.
 */
export function planOpenPosition(
  payload: {
    readonly autoFocus?: boolean;
    readonly readOnly?: boolean;
    readonly selection?: { readonly anchor: number; readonly head: number };
    readonly rememberedPosition?: EditorPosition;
  },
  docLength: number,
): OpenPositionPlan {
  if (payload.autoFocus && !payload.readOnly) return { kind: 'focus-end' };
  const remembered = payload.rememberedPosition;
  if (!remembered || payload.selection) return { kind: 'none' };
  const clamped = clampEditorSelection(remembered, docLength, 0);
  return {
    kind: 'restore',
    anchor: clamped.anchor,
    head: clamped.head,
    scrollTop: remembered.scrollTop,
    scrollLeft: remembered.scrollLeft,
    ...(remembered.topPos !== undefined
      ? { scrollAnchor: { topPos: remembered.topPos, topOffset: remembered.topOffset ?? 0 } }
      : {}),
  };
}


export interface ItemLinkSource {
  readonly from: number;
  readonly to: number;
  readonly uri: string;
  readonly label: string;
  readonly source: string;
}

const ITEM_LINK_SOURCE_RE = /\[((?:\\.|[^\]\\])*)\]\(<?(outpost-item:\/\/[^\s)>]+)>?\)/gi;

/**
 * Finds the `[label](outpost-item://…)` Markdown link that starts at or covers
 * `pos` (an Item Link pill's document position).
 */
export function itemLinkSourceAt(state: EditorState, pos: number): ItemLinkSource | null {
  if (pos < 0 || pos > state.doc.length) return null;
  const line = state.doc.lineAt(pos);
  ITEM_LINK_SOURCE_RE.lastIndex = 0;
  for (let match = ITEM_LINK_SOURCE_RE.exec(line.text); match; match = ITEM_LINK_SOURCE_RE.exec(line.text)) {
    const from = line.from + match.index;
    const to = from + match[0].length;
    if (pos >= from && pos < to) {
      return {
        from,
        to,
        uri: match[2]!,
        label: match[1]!.replace(/\\(.)/g, '$1'),
        source: match[0],
      };
    }
  }
  return null;
}
