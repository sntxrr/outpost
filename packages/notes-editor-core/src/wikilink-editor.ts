import { closeCompletion, pickedCompletion, type Completion, type CompletionSource } from '@codemirror/autocomplete';
import { isolateHistory } from '@codemirror/commands';
import { syntaxTree } from '@codemirror/language';
import { Facet, type EditorState, type Range } from '@codemirror/state';
import { Decoration, type EditorView, WidgetType } from '@codemirror/view';
import { canCompleteInMarkdown } from './attachment-actions';
import { editorProfile } from './editor-profile';
import { idleSourceDecorations, revealSource } from './idle-source';
import { frontmatterEnd } from './obsidian-syntax';

export interface WikilinkSuggestion {
  readonly target: string;
  readonly label: string;
  readonly path?: string;
}

export interface WikilinkTarget {
  readonly id: string;
  readonly name: string;
  readonly in_note_folder: boolean;
}

export interface WikilinkResolution {
  readonly status?: string;
  readonly creatable?: boolean;
  readonly target?: WikilinkTarget | null;
  readonly heading_line?: number;
}

export interface WikilinkResolveState {
  readonly status: 'pending' | 'error' | 'success';
  readonly data?: WikilinkResolution;
}

export interface TaskWikilinkCandidate {
  readonly id: string;
  readonly ref: string;
  readonly title: string;
  readonly deleted_at?: string;
  readonly archived_at?: string;
  readonly subtasks?: readonly TaskWikilinkCandidate[] | null;
}

export interface TaskWikilinkResolution {
  readonly ref: string;
  readonly title: string;
}

export interface TaskWikilinkResolveState {
  readonly status: 'pending' | 'error' | 'success';
  readonly data?: TaskWikilinkResolution | null;
}

/**
 * Pure host-adapter Facet for `[[Note]]` and standalone `[[T-` wikilink
 * autocomplete, resolution, navigation, and optional note creation.
 */
export interface WikilinkHostAdapter {
  /** Suggests matching Notes for `[[` autocomplete. */
  suggestNotes: (query: string, signal: AbortSignal) => Promise<readonly WikilinkSuggestion[]>;
  /** Resolves a Note wikilink target (`[[Note]]`, `[[Folder/Note#Heading]]`). */
  resolveNote: (target: string, signal?: AbortSignal) => Promise<WikilinkResolution>;
  /**
   * Optional reactive subscription (for example, backed by TanStack QueryObserver
   * on web). When omitted, `WikilinkWidget` falls back to calling `resolveNote()`.
   */
  subscribeResolveNote?: (
    target: string,
    onUpdate: (state: WikilinkResolveState) => void,
  ) => () => void;
  /** Optional refetch helper used after a 409 creation conflict. */
  refetchNote?: (target: string) => Promise<WikilinkResolution | undefined>;
  /** Creates a missing wikilinked Note when `canCreate` is true. */
  createNote?: (target: string) => Promise<{ id: string }>;
  /** True when the current surface permits creating missing Notes from wikilinks. */
  canCreate?: boolean;
  /** Opens a resolved Note (optionally scrolling to `line`). */
  openNote: (id: string, line?: number) => void;
  /** Optional `<a href>` builder for web link navigation/middle-click. */
  noteHref?: (id: string, line?: number) => string;
  /** Optional download `<a href>` builder for resolved non-note Drive targets. */
  downloadHref?: (id: string) => string;
  /** Optional status announcement callback (e.g. error or ambiguity notice). */
  announce?: (message: string) => void;
  /**
   * True when relative targets (`#Heading`, `./foo`, `../bar`) are meaningful
   * (Notes inside a Note Folder). Defaults to true when omitted; set false on
   * standalone surfaces (Task descriptions, Scratchpad).
   */
  allowRelativeTargets?: boolean;
  /**
   * True when non-note Drive file targets can render as downloadable links.
   * Defaults to true when `downloadHref` is provided.
   */
  allowNonNoteDownloads?: boolean;
  /** Enables `[[T-` task autocomplete and clickable task wikilinks. */
  enableTaskLinks?: boolean;
  suggestTasks?: (query: string, signal: AbortSignal) => Promise<readonly TaskWikilinkCandidate[]>;
  resolveTask?: (ref: string, signal?: AbortSignal) => Promise<TaskWikilinkResolution | null>;
  subscribeResolveTask?: (
    ref: string,
    onUpdate: (state: TaskWikilinkResolveState) => void,
  ) => () => void;
  openTask?: (ref: string) => void;
  taskHref?: (ref: string) => string;
  /** Detects HTTP 409 conflicts when creating a wikilink note. */
  isConflictError?: (error: unknown) => boolean;
  /** Extracts a user-facing error message for host announcements. */
  formatError?: (error: unknown, fallback: string) => string;
}

export const wikilinkHostAdapter = Facet.define<
  WikilinkHostAdapter,
  WikilinkHostAdapter | undefined
>({
  combine: (values) => values[0],
});

export function isPlainLinkClick(
  event: Pick<MouseEvent, 'button' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'defaultPrevented'>,
): boolean {
  return !event.defaultPrevented && event.button === 0 && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey;
}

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

export const completeWikilink: CompletionSource = async (context) => {
  const { state, pos } = context;
  const adapter = state.facet(wikilinkHostAdapter);
  if (!adapter || !canCompleteInMarkdown(state, pos)) return null;
  const match = context.matchBefore(/(?<![!\[\\])\[\[[^\][|\r\n]{0,160}/);
  if (!match) return null;

  const controller = new AbortController();
  context.addEventListener('abort', () => controller.abort(), { onDocChange: true });
  const query = match.text.slice(2);
  const allowRelative = adapter.allowRelativeTargets !== false;
  const skipNotes = !allowRelative && isRelativeNoteWikilinkTarget(query);
  const taskLinksEnabled = Boolean(adapter.enableTaskLinks && adapter.suggestTasks);
  const taskPrefixed = /^t-/i.test(query.trim());

  const [noteItems, taskItems] = await Promise.all([
    skipNotes
      ? Promise.resolve([] as readonly WikilinkSuggestion[])
      : adapter.suggestNotes(query, controller.signal).catch(() => [] as readonly WikilinkSuggestion[]),
    taskLinksEnabled
      ? adapter.suggestTasks!(query, controller.signal).catch(() => [] as readonly TaskWikilinkCandidate[])
      : Promise.resolve([] as readonly TaskWikilinkCandidate[]),
  ]);
  if (context.aborted) return null;

  const noteOptions: Completion[] = noteItems.map((item) => ({
    label: item.label,
    detail: item.path,
    ...(taskLinksEnabled ? { type: 'note' } : {}),
    apply: insertWikilinkCompletion(`[[${item.target}]]`),
  }));
  const taskOptions: Completion[] = taskItems.map((item) => ({
    label: item.ref,
    detail: item.title,
    type: 'task',
    apply: insertWikilinkCompletion(`[[${item.ref}]]`),
  }));

  const options = taskPrefixed ? [...taskOptions, ...noteOptions] : [...noteOptions, ...taskOptions];
  const suffix = state.sliceDoc(pos, Math.min(state.doc.length, pos + 2));
  const to = pos + (/^\]{1,2}/.exec(suffix)?.[0].length ?? 0);
  // Keep the result while the query text is unchanged (auto-closed `]]`,
  // Android composition re-sets); any edit to the query runs a fresh search.
  const validFor = (text: string) => text.replace(/\]{1,2}$/, '') === match.text;
  if (options.length === 0) {
    // On phones and tablets a closed menu has to be reopened by hand, so keep
    // it open with a hint and let the next keystroke run a fresh live search.
    if (state.facet(editorProfile) !== 'mobile' || !query.trim()) return null;
    return { from: match.from, to, filter: false, options: [NO_WIKILINK_MATCHES_HINT], validFor };
  }

  return {
    from: match.from,
    to,
    filter: false,
    options,
    validFor,
  };
};

const NO_WIKILINK_MATCHES_HINT: Completion = {
  label: 'No matches yet — keep typing',
  type: 'completion-hint',
  apply(view) {
    closeCompletion(view);
  },
};

function defaultIsConflictError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { status?: unknown }).status === 409;
}

function defaultFormatError(error: unknown, fallback: string): string {
  if (typeof error === 'object' && error !== null && typeof (error as { message?: unknown }).message === 'string') {
    const msg = (error as { message: string }).message;
    if (msg) return msg;
  }
  return fallback;
}

function subscribeNoteResolution(
  adapter: WikilinkHostAdapter,
  target: string,
  onUpdate: (state: WikilinkResolveState) => void,
): () => void {
  if (adapter.subscribeResolveNote) {
    return adapter.subscribeResolveNote(target, onUpdate);
  }
  const controller = new AbortController();
  let disposed = false;
  onUpdate({ status: 'pending' });
  void adapter.resolveNote(target, controller.signal).then(
    (data) => {
      if (!disposed) onUpdate({ status: 'success', data });
    },
    () => {
      if (!disposed) onUpdate({ status: 'error' });
    },
  );
  return () => {
    disposed = true;
    controller.abort();
  };
}

function subscribeTaskResolution(
  adapter: WikilinkHostAdapter,
  ref: string,
  onUpdate: (state: TaskWikilinkResolveState) => void,
): () => void {
  if (adapter.subscribeResolveTask) {
    return adapter.subscribeResolveTask(ref, onUpdate);
  }
  if (!adapter.resolveTask) {
    onUpdate({ status: 'error' });
    return () => {};
  }
  const controller = new AbortController();
  let disposed = false;
  onUpdate({ status: 'pending' });
  void adapter.resolveTask(ref, controller.signal).then(
    (data) => {
      if (!disposed) onUpdate({ status: 'success', data });
    },
    () => {
      if (!disposed) onUpdate({ status: 'error' });
    },
  );
  return () => {
    disposed = true;
    controller.abort();
  };
}

const disposeWidget = new WeakMap<HTMLElement, () => void>();

class WikilinkWidget extends WidgetType {
  constructor(readonly adapter: WikilinkHostAdapter, readonly target: string) {
    super();
  }

  eq(other: WikilinkWidget) {
    return other.adapter === this.adapter && other.target === this.target;
  }

  toDOM(view: EditorView) {
    const { adapter, target } = this;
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

    const taskRef = adapter.enableTaskLinks ? parseTaskWikilinkRef(target) : null;
    if (taskRef) {
      let rendered = '';
      const renderTask = ({ data, status }: TaskWikilinkResolveState) => {
        const key = JSON.stringify([status, data]);
        if (key === rendered) return;
        rendered = key;
        let control: HTMLElement;
        if (data) {
          const taskHref = adapter.taskHref?.(data.ref);
          if (taskHref) {
            const link = doc.createElement('a');
            link.href = taskHref;
            link.title = `${data.ref}: ${data.title}`;
            link.addEventListener('click', (event) => {
              if (isPlainLinkClick(event)) {
                event.preventDefault();
                adapter.openTask?.(data.ref);
              }
            });
            control = link;
          } else {
            const button = doc.createElement('button');
            button.type = 'button';
            button.className = 'cm-note-wikilink-task';
            button.title = `${data.ref}: ${data.title}`;
            button.addEventListener('click', (event) => {
              if (isPlainLinkClick(event)) {
                event.preventDefault();
                adapter.openTask?.(data.ref);
              }
            });
            control = button;
          }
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
      disposeWidget.set(wrapper, subscribeTaskResolution(adapter, taskRef, renderTask));
      return wrapper;
    }

    let pending = false;
    let rendered = '';
    let lastState: WikilinkResolveState = { status: 'pending' };
    const allowDownloads = adapter.allowNonNoteDownloads ?? Boolean(adapter.downloadHref);

    const renderNote = (state: WikilinkResolveState) => {
      lastState = state;
      const { data, status } = state;
      const key = JSON.stringify([status, data, pending]);
      if (key === rendered) return;
      rendered = key;
      let control: HTMLElement;
      if (data?.target && (data.target.in_note_folder || allowDownloads)) {
        const destination = data.target;
        const link = doc.createElement('a');
        if (destination.in_note_folder) {
          link.href = adapter.noteHref?.(destination.id, data.heading_line) ?? '#';
          link.addEventListener('click', (event) => {
            if (isPlainLinkClick(event)) {
              event.preventDefault();
              adapter.announce?.('');
              adapter.openNote(destination.id, data.heading_line);
            }
          });
        } else {
          link.href = adapter.downloadHref?.(destination.id) ?? '#';
          link.download = destination.name;
        }
        control = link;
      } else if (data?.creatable && adapter.canCreate && adapter.createNote) {
        const createNote = adapter.createNote;
        const create = doc.createElement('button');
        create.type = 'button';
        create.className = 'cm-note-wikilink-missing';
        create.setAttribute('aria-label', `Create Note: ${label}`);
        create.disabled = pending;
        create.addEventListener('click', async () => {
          if (pending) return;
          pending = true;
          create.disabled = true;
          adapter.announce?.('');
          try {
            const created = await createNote(target);
            if (wrapper.isConnected) adapter.openNote(created.id);
          } catch (error) {
            const isConflict = adapter.isConflictError ?? defaultIsConflictError;
            if (isConflict(error)) {
              const latest = await (adapter.refetchNote
                ? adapter.refetchNote(target)
                : adapter.resolveNote(target).catch(() => undefined));
              if (latest?.target && wrapper.isConnected) {
                adapter.openNote(latest.target.id, latest.heading_line);
                return;
              }
            }
            if (wrapper.isConnected) {
              const formatError = adapter.formatError ?? defaultFormatError;
              adapter.announce?.(formatError(error, 'Could not create the linked Note.'));
            }
          } finally {
            pending = false;
            rendered = '';
            if (wrapper.isConnected) renderNote(lastState);
          }
        });
        control = create;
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

    disposeWidget.set(wrapper, subscribeNoteResolution(adapter, target, renderNote));
    return wrapper;
  }

  destroy(dom: HTMLElement) {
    disposeWidget.get(dom)?.();
    disposeWidget.delete(dom);
  }
}

function collectWikilinks(state: EditorState) {
  const adapter = state.facet(wikilinkHostAdapter);
  const links: Range<Decoration>[] = [];
  if (!adapter) return links;
  const start = frontmatterEnd(state);
  syntaxTree(state).iterate({
    from: start,
    enter({ name, from, to }) {
      if (to <= start || name === 'Table' || name === 'ObsidianComment' || name === 'Frontmatter') return false;
      if (name !== 'ObsidianWikilink') return;
      const target = state.sliceDoc(from + 2, to - 2);
      if (target.length <= 4096 && target.trim()) {
        links.push(Decoration.replace({ widget: new WikilinkWidget(adapter, target) }).range(from, to));
      }
      return false;
    },
  });
  return links;
}

export const wikilinkWidgets = idleSourceDecorations(
  collectWikilinks,
  (before, after) => before.facet(wikilinkHostAdapter) !== after.facet(wikilinkHostAdapter),
);
