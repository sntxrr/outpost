import {
  autocompletion,
  closeCompletion,
  completionKeymap,
  completionStatus,
  currentCompletions,
  pickedCompletion,
  startCompletion,
  type Completion,
  type CompletionSection,
  type CompletionSource,
} from '@codemirror/autocomplete';
import { isolateHistory } from '@codemirror/commands';
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import {
  EditorSelection,
  Facet,
  Prec,
  type EditorState,
  type Extension,
  type StateCommand,
} from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import {
  formatItemLinkMarkdown,
  formatItemLinkURI,
  parseItemLinkURI,
  type ItemLinkKind,
  type ItemLinkURIParams,
} from './item-link-uri';
import { editorProfile } from './editor-profile';
import { createItemKindIcon } from './item-links';
import { frontmatterEnd } from './obsidian-syntax';
import { hasActiveTableCell, isSelectionInInteractiveTable } from './table-editor';
import { escapeTableCellText } from './table-model';

export interface ItemLinkCandidate {
  readonly kind: ItemLinkKind;
  readonly targetID: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly taskRef?: string;
  readonly recurrenceID?: string;
  readonly date?: string;
}

export interface ItemLinkCandidateGroup {
  readonly kind: ItemLinkKind;
  readonly items: readonly ItemLinkCandidate[];
}

export interface ItemLinkCanonicalResolution {
  readonly canonical_uri?: string;
}

export interface ItemLinkCapabilities {
  readonly features?: {
    readonly mail?: boolean;
    readonly drive?: boolean;
    readonly calendar?: boolean;
    readonly contacts?: boolean;
  };
}

type CapabilityFeatureKey = keyof NonNullable<ItemLinkCapabilities['features']>;

const KIND_CAPABILITY_FEATURE: Partial<Record<ItemLinkKind, CapabilityFeatureKey>> = {
  contact: 'contacts',
  email: 'mail',
  event: 'calendar',
  file: 'drive',
  note: 'drive',
};

function isKindDisabledInCapabilities(
  capabilities: ItemLinkCapabilities | undefined,
  kind: ItemLinkKind,
): boolean {
  const feature = KIND_CAPABILITY_FEATURE[kind];
  if (!capabilities?.features || !feature) return false;
  return capabilities.features[feature] === false;
}

export const ALL_ITEM_LINK_KINDS: readonly ItemLinkKind[] = [
  'note',
  'file',
  'event',
  'email',
  'contact',
  'task',
];

export const KIND_BADGE_LABELS: Record<ItemLinkKind, string> = {
  note: 'Note',
  file: 'Drive',
  event: 'Calendar',
  email: 'Email',
  contact: 'Contact',
  task: 'Task',
};

const RECENT_SECTION: CompletionSection = { name: 'Recently opened', rank: 0 };

const KIND_SECTIONS: Record<ItemLinkKind, CompletionSection> = {
  note: { name: 'Notes', rank: 1 },
  file: { name: 'Drive', rank: 2 },
  event: { name: 'Calendar', rank: 3 },
  email: { name: 'Email', rank: 4 },
  contact: { name: 'Contacts', rank: 5 },
  task: { name: 'Tasks', rank: 6 },
};

const EXCLUDED_COMPLETION_NODES = new Set([
  'FencedCode',
  'CodeBlock',
  'InlineCode',
  'ObsidianComment',
  'Frontmatter',
  'Comment',
  'CommentBlock',
  'URL',
  'ObsidianWikilink',
  'ObsidianEmbed',
]);

const VALID_AT_PRECEDING_RE = /^[\s(\[{"'«‹“‘—–（【「『]$/;
const QUERY_STOP_CHAR_RE = /[\r\n\t|[\])<>`{}\\]/;
const WIKILINK_FORBIDDEN_RE = /[\\\x00[\]|#\r\n]/;
const MARKDOWN_EXT_RE = /\.(md|markdown)$/i;
const MAX_QUERY_LENGTH = 60;
const MAX_QUERY_SPACES = 3;
const SEARCH_LIMIT_PER_KIND = 6;
const ASYNC_RESOLVE_TIMEOUT_MS = 5_000;

export interface ItemLinkAutocompleteAdapter {
  /** Optional current Note/File ID to omit from `@` recent items and search results. */
  currentItemID?: string;
  /**
   * True when the host editor resolves `[[Note]]` wikilinks (Notes inside
   * `Notes/`, Scratchpad, Workbench). False for standalone Drive `.md` files
   * outside `Notes/`, where Notes are inserted as clickable `outpost-item://note/<id>` links.
   */
  supportsNoteWikilinks?: boolean;
  /** Reads cached Workspace capabilities to filter out disabled Pillars. */
  getCapabilities?: () => ItemLinkCapabilities | undefined;
  /** Reads recent items synchronously as link candidates. */
  getRecentItems?: () => readonly ItemLinkCandidate[];
  /** Searches across Workspace Pillars and returns grouped link candidates. */
  searchItems: (
    params: { q: string; kinds: readonly ItemLinkKind[]; limit: number },
    signal: AbortSignal,
  ) => Promise<readonly ItemLinkCandidateGroup[]>;
  /** Resolves a durable canonical URI for Email or Calendar event before inserting. */
  resolveCanonicalURI: (
    params: ItemLinkURIParams,
    signal?: AbortSignal,
  ) => Promise<ItemLinkCanonicalResolution | null | undefined>;
  /**
   * Resolves the server-verified unambiguous `[[target]]` for a picked Note so
   * duplicate filenames or same-folder aliases across the Workspace never break.
   */
  resolveNoteWikilinkTarget?: (
    candidate: Pick<ItemLinkCandidate, 'targetID' | 'title' | 'subtitle'>,
    signal?: AbortSignal,
  ) => Promise<string | null>;
}

/**
 * Pure host-adapter Facet for `@` Item Link autocomplete. Intentionally omitted
 * on Task descriptions (`surface === 'task'`) to preserve ADR-0030's Contacts-only
 * `@` behavior.
 */
export const itemLinkAutocompleteAdapter = Facet.define<
  ItemLinkAutocompleteAdapter,
  ItemLinkAutocompleteAdapter | undefined
>({
  combine: (values) => values[0],
});

interface ItemLinkCompletionMeta {
  kind?: ItemLinkKind;
  badge?: string;
  subtitle?: string;
  isHint?: boolean;
}

interface ItemLinkCompletion extends Completion {
  itemLinkMeta?: ItemLinkCompletionMeta;
}

export interface ItemLinkTriggerMatch {
  from: number;
  to: number;
  query: string;
}

export function enabledItemLinkKinds(
  capabilities: ItemLinkCapabilities | undefined,
): ItemLinkKind[] {
  return ALL_ITEM_LINK_KINDS.filter((kind) => !isKindDisabledInCapabilities(capabilities, kind));
}

function hasUnclosedWikilinkBefore(prefix: string): boolean {
  const lastOpen = prefix.lastIndexOf('[[');
  if (lastOpen < 0) return false;
  const lastClose = prefix.lastIndexOf(']]');
  return lastOpen > lastClose;
}

function isInsideExcludedSyntaxNode(state: EditorState, pos: number): boolean {
  if (pos < frontmatterEnd(state)) return true;
  const tree = ensureSyntaxTree(state, pos, 50) ?? syntaxTree(state);
  const left = tree.resolveInner(pos, -1).cursor();
  do {
    if (EXCLUDED_COMPLETION_NODES.has(left.name)) return true;
  } while (left.parent());

  if (pos < state.doc.length) {
    const right = tree.resolveInner(pos, 1).cursor();
    do {
      if (EXCLUDED_COMPLETION_NODES.has(right.name) && right.from < pos && pos < right.to) {
        return true;
      }
    } while (right.parent());
  }
  return false;
}

/**
 * Returns true when `@` placed right after `prefix` sits at a valid boundary:
 * start of line, after whitespace, or after opening punctuation — never
 * mid-word (`alice@example.com`), after `\`, after `@`, inside `[[`, or at a
 * Markdown link destination `](`.
 */
export function isValidAtBoundary(prefix: string, inTable = false): boolean {
  if (prefix.length === 0) return true;
  const prev = prefix[prefix.length - 1]!;
  if (!(VALID_AT_PRECEDING_RE.test(prev) || (inTable && prev === '|'))) return false;
  if (prefix.endsWith('](')) return false;
  if (prefix.endsWith('[[')) return false;
  if (hasUnclosedWikilinkBefore(prefix)) return false;
  return true;
}

/**
 * Pure text-level `@` Item Link trigger matcher used both by CodeMirror's
 * `findItemLinkTrigger` and by Styled Table Editor inline cell editors.
 */
export function findItemLinkTriggerInText(
  text: string,
  caret: number,
  options: { explicit?: boolean; active?: boolean; inTable?: boolean } = {},
): ItemLinkTriggerMatch | null {
  const clampedCaret = Math.max(0, Math.min(caret, text.length));
  const linePrefix = text.slice(0, clampedCaret);
  const scanStart = Math.max(0, linePrefix.length - MAX_QUERY_LENGTH - 1);

  for (let i = linePrefix.length - 1; i >= scanStart; i--) {
    const ch = linePrefix[i]!;
    if (ch === '@') {
      const beforeAt = linePrefix.slice(0, i);
      if (!isValidAtBoundary(beforeAt, options.inTable)) return null;

      const query = linePrefix.slice(i + 1);
      if (query.length > MAX_QUERY_LENGTH) return null;
      if (/^\s/.test(query)) return null;
      if (/\s{2}/.test(query)) return null;
      if (/[.,;!?]\s/.test(query)) return null;

      const spaces = query.match(/ /g)?.length ?? 0;
      if (spaces > 0) {
        if (spaces > MAX_QUERY_SPACES) return null;
        if (!options.explicit && !options.active) return null;
      }

      return { from: i, to: clampedCaret, query };
    }
    if (QUERY_STOP_CHAR_RE.test(ch)) {
      return null;
    }
  }
  return null;
}

/**
 * Detects an active `@` Item Link trigger ending at `pos` on the current line.
 */
export function findItemLinkTrigger(
  state: EditorState,
  pos: number,
  options: { explicit?: boolean; active?: boolean } = {},
): ItemLinkTriggerMatch | null {
  if (state.readOnly || !state.selection.main.empty) return null;
  if (isInsideExcludedSyntaxNode(state, pos)) return null;

  const line = state.doc.lineAt(pos);
  const linePrefix = state.sliceDoc(line.from, pos);
  const inTable = isInsideTableNode(state, pos);
  const local = findItemLinkTriggerInText(linePrefix, linePrefix.length, { ...options, inTable });
  if (!local) return null;

  const atPos = line.from + local.from;
  if (isInsideExcludedSyntaxNode(state, atPos)) return null;

  return { from: atPos, to: pos, query: local.query };
}

function stripSingleMarkdownExt(name: string): string {
  if (!MARKDOWN_EXT_RE.test(name)) return name;
  const stripped = name.replace(MARKDOWN_EXT_RE, '');
  if (MARKDOWN_EXT_RE.test(stripped)) return name;
  return stripped;
}

function notePathSegments(path: string): string[] {
  const parts = path.split('/').filter(Boolean);
  if (parts.length === 0) return [];
  parts[parts.length - 1] = stripSingleMarkdownExt(parts[parts.length - 1]!);
  return parts;
}

function isValidWikilinkTarget(target: string): boolean {
  if (!target || target.trim() !== target) return false;
  if (WIKILINK_FORBIDDEN_RE.test(target)) return false;
  if (target === '.' || target === '..' || target.startsWith('./') || target.startsWith('../')) {
    return false;
  }
  return true;
}

/**
 * Formats a picked Note candidate as a standard `[[Note]]` wikilink so it
 * preserves native backlinks and automatic rename/move updates. Disambiguates
 * colliding filenames when multiple matching notes share the same basename, and
 * falls back cleanly to an `outpost-item://note/<id>` Markdown link if the note
 * name contains characters forbidden in wikilinks.
 */
export function formatNoteWikilink(
  candidate: Pick<ItemLinkCandidate, 'targetID' | 'title' | 'subtitle'>,
  siblingNotes: readonly Pick<ItemLinkCandidate, 'targetID' | 'title' | 'subtitle'>[] = [],
): string {
  const path = candidate.subtitle?.trim() ?? '';
  const title = candidate.title.trim();

  let target = '';
  let basenameStem = '';

  if (path && MARKDOWN_EXT_RE.test(path)) {
    const segments = notePathSegments(path);
    if (segments.length > 0) {
      basenameStem = segments[segments.length - 1]!;
      const siblingSegments = siblingNotes
        .filter((other) => other.targetID !== candidate.targetID && other.subtitle && MARKDOWN_EXT_RE.test(other.subtitle.trim()))
        .map((other) => notePathSegments(other.subtitle!.trim()));

      target = basenameStem;
      for (let suffixLen = 1; suffixLen <= segments.length; suffixLen++) {
        const suffix = segments.slice(-suffixLen).join('/');
        const folded = suffix.toLowerCase();
        const collides = siblingSegments.some(
          (other) => other.slice(-suffixLen).join('/').toLowerCase() === folded,
        );
        target = suffix;
        if (!collides) break;
      }
    }
  } else if (title) {
    basenameStem = stripSingleMarkdownExt(title);
    target = basenameStem;
  }

  if (isValidWikilinkTarget(target)) {
    if (
      title
      && basenameStem
      && title.toLowerCase() !== basenameStem.toLowerCase()
      && !WIKILINK_FORBIDDEN_RE.test(title)
    ) {
      return `[[${target}|${title}]]`;
    }
    return `[[${target}]]`;
  }

  const fallbackURI = formatItemLinkURI({ kind: 'note', targetID: candidate.targetID });
  return formatItemLinkMarkdown(title || candidate.targetID, fallbackURI);
}

/**
 * Formats a picked Contact, Task, or Drive file candidate into its immediate
 * Markdown link `[Escaped Label](outpost-item://<kind>/<id>)`, using the `T-`
 * ref for Tasks when available.
 */
export function formatImmediateItemLink(candidate: ItemLinkCandidate): string {
  if (candidate.kind === 'task') {
    const targetID = candidate.taskRef?.trim() || candidate.targetID;
    const label = candidate.title.trim() || targetID;
    return formatItemLinkMarkdown(label, formatItemLinkURI({ kind: 'task', targetID }));
  }
  const label = candidate.title.trim() || candidate.targetID;
  const uri = formatItemLinkURI({ kind: candidate.kind, targetID: candidate.targetID });
  return formatItemLinkMarkdown(label, uri);
}

function buildCanonicalResolveParams(candidate: ItemLinkCandidate): ItemLinkURIParams {
  if (candidate.kind === 'event') {
    return {
      kind: 'event',
      targetID: candidate.targetID,
      ...(candidate.recurrenceID ? { recurrenceID: candidate.recurrenceID } : {}),
      ...(candidate.recurrenceID && candidate.date ? { date: candidate.date } : {}),
    };
  }
  return {
    kind: candidate.kind,
    targetID: candidate.targetID,
  };
}

function formatCompletionSubtitle(candidate: ItemLinkCandidate): string | undefined {
  if (candidate.kind === 'task' && candidate.taskRef) {
    const ref = candidate.taskRef.trim();
    const sub = candidate.subtitle?.trim();
    if (!sub) return ref;
    if (sub === ref || sub.startsWith(`${ref} ·`) || sub.startsWith(`${ref} `)) return sub;
    return `${ref} · ${sub}`;
  }
  return candidate.subtitle?.trim() || undefined;
}

function isInsideTableNode(state: EditorState, pos: number): boolean {
  const tree = ensureSyntaxTree(state, pos, 50) ?? syntaxTree(state);
  for (let cur = tree.resolveInner(pos, -1); cur; cur = cur.parent!) {
    if (cur.name === 'Table') return true;
    if (!cur.parent) break;
  }
  return false;
}

function escapeInsertionForTableIfNeeded(state: EditorState, pos: number, insert: string): string {
  return isInsideTableNode(state, pos) ? escapeTableCellText(insert) : insert;
}

function dispatchItemLinkInsertion(
  view: EditorView,
  completion: Completion,
  from: number,
  to: number,
  insert: string,
): void {
  const safeInsert = escapeInsertionForTableIfNeeded(view.state, from, insert);
  view.dispatch({
    changes: { from, to, insert: safeInsert },
    selection: { anchor: from + safeInsert.length },
    annotations: [pickedCompletion.of(completion), isolateHistory.of('full')],
    userEvent: 'input.complete',
    scrollIntoView: true,
  });
}

export function noteWikilinkStem(pathOrTitle: string): string {
  const trimmed = pathOrTitle.trim();
  if (!trimmed) return '';
  if (MARKDOWN_EXT_RE.test(trimmed)) {
    const segments = notePathSegments(trimmed);
    return segments[segments.length - 1] ?? '';
  }
  return stripSingleMarkdownExt(trimmed);
}

/**
 * Formats a server-verified wikilink target string (e.g. `Destination` or
 * `Work/Plan` or `/Notes/Work/Plan`) into `[[target]]` (preserving a custom
 * frontmatter display title as `[[target|Title]]` when appropriate).
 */
export function formatVerifiedNoteWikilink(
  target: string,
  candidate: Pick<ItemLinkCandidate, 'targetID' | 'title' | 'subtitle'>,
): string {
  const cleanTarget = target.trim();
  const title = candidate.title.trim();
  if (isValidWikilinkTarget(cleanTarget)) {
    const stem = noteWikilinkStem(candidate.subtitle || cleanTarget);
    if (
      title
      && stem
      && title.toLowerCase() !== stem.toLowerCase()
      && !WIKILINK_FORBIDDEN_RE.test(title)
    ) {
      return `[[${cleanTarget}|${title}]]`;
    }
    return `[[${cleanTarget}]]`;
  }
  const fallbackURI = formatItemLinkURI({ kind: 'note', targetID: candidate.targetID });
  return formatItemLinkMarkdown(title || candidate.targetID, fallbackURI);
}

function runWithTimeout<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ASYNC_RESOLVE_TIMEOUT_MS);
  return fn(controller.signal).finally(() => clearTimeout(timer));
}

const SAFE_CONTINUATION_START_RE = /^[\s.,;:!?)\]]/;

function applyAsyncItemLinkInsertion(
  view: EditorView,
  completion: Completion,
  from: number,
  to: number,
  insert: string,
  snapshot: {
    doc: EditorState['doc'];
    selection: EditorState['selection']['main'];
    triggerText: string;
    lineNumber: number;
    linePrefix: string;
  },
): void {
  if (!view.dom.isConnected || view.state.readOnly) return;

  if (view.state.doc === snapshot.doc && view.state.selection.main.eq(snapshot.selection)) {
    dispatchItemLinkInsertion(view, completion, from, to, insert);
    return;
  }

  // Safe continuation path: if the user immediately typed whitespace/newline/
  // punctuation right after accepting while the lookup was in flight, replace
  // only the untouched `@query` range and let CodeMirror map their cursor.
  const curDoc = view.state.doc;
  const curSel = view.state.selection.main;
  if (
    !curSel.empty
    || curSel.from < to
    || curDoc.length < to
    || curDoc.sliceString(from, to) !== snapshot.triggerText
  ) {
    return;
  }
  const curLine = curDoc.lineAt(from);
  if (
    curLine.number !== snapshot.lineNumber
    || curDoc.sliceString(curLine.from, from) !== snapshot.linePrefix
  ) {
    return;
  }
  const typedAfter = curDoc.sliceString(to, curSel.from);
  if (!typedAfter || !SAFE_CONTINUATION_START_RE.test(typedAfter)) {
    return;
  }

  const safeInsert = escapeInsertionForTableIfNeeded(view.state, from, insert);
  view.dispatch({
    changes: { from, to, insert: safeInsert },
    annotations: [pickedCompletion.of(completion), isolateHistory.of('full')],
    userEvent: 'input.complete',
  });
}

function captureAsyncSnapshot(state: EditorState, from: number, to: number) {
  const line = state.doc.lineAt(from);
  return {
    doc: state.doc,
    selection: state.selection.main,
    triggerText: state.doc.sliceString(from, to),
    lineNumber: line.number,
    linePrefix: state.doc.sliceString(line.from, from),
  };
}

function createItemLinkCompletion(
  candidate: ItemLinkCandidate,
  section: CompletionSection,
  scope: ItemLinkAutocompleteAdapter,
  siblingNotes: readonly ItemLinkCandidate[],
): ItemLinkCompletion {
  const subtitle = formatCompletionSubtitle(candidate);
  const displayTitle = candidate.title.trim()
    || (candidate.kind === 'email' ? '(No subject)' : candidate.kind === 'event' ? 'Untitled event' : candidate.taskRef || candidate.targetID);

  return {
    label: displayTitle,
    type: `item-${candidate.kind}`,
    section,
    itemLinkMeta: {
      kind: candidate.kind,
      badge: KIND_BADGE_LABELS[candidate.kind],
      subtitle,
    },
    apply(view, completion, from, to) {
      if (view.state.readOnly) {
        closeCompletion(view);
        return;
      }

      if (candidate.kind === 'note') {
        if (scope.supportsNoteWikilinks === false) {
          const insert = formatImmediateItemLink(candidate);
          dispatchItemLinkInsertion(view, completion, from, to, insert);
          return;
        }
        const fallbackInsert = formatNoteWikilink(candidate, siblingNotes);
        if (!scope.resolveNoteWikilinkTarget) {
          dispatchItemLinkInsertion(view, completion, from, to, fallbackInsert);
          return;
        }

        const snapshot = captureAsyncSnapshot(view.state, from, to);
        closeCompletion(view);

        void (async () => {
          let insert = fallbackInsert;
          try {
            const verifiedTarget = await runWithTimeout((signal) =>
              scope.resolveNoteWikilinkTarget!(candidate, signal),
            );
            if (verifiedTarget) {
              insert = formatVerifiedNoteWikilink(verifiedTarget, candidate);
            }
          } catch {
            insert = fallbackInsert;
          }

          applyAsyncItemLinkInsertion(view, completion, from, to, insert, snapshot);
        })();
        return;
      }

      if (candidate.kind === 'contact' || candidate.kind === 'task' || candidate.kind === 'file') {
        const insert = formatImmediateItemLink(candidate);
        dispatchItemLinkInsertion(view, completion, from, to, insert);
        return;
      }

      // Email and Calendar events resolve durable canonical URIs (?mid= / ?uid=&occ=&date=)
      // before inserting, guarding against cursor or document drift during the async call.
      const snapshot = captureAsyncSnapshot(view.state, from, to);
      const params = buildCanonicalResolveParams(candidate);
      const fallbackURI = formatItemLinkURI(params);

      closeCompletion(view);

      void (async () => {
        let finalURI = fallbackURI;
        try {
          const resolved = await runWithTimeout((signal) => scope.resolveCanonicalURI(params, signal));
          if (resolved?.canonical_uri && parseItemLinkURI(resolved.canonical_uri)) {
            finalURI = resolved.canonical_uri;
          }
        } catch {
          finalURI = fallbackURI;
        }

        const insert = formatItemLinkMarkdown(displayTitle, finalURI);
        applyAsyncItemLinkInsertion(view, completion, from, to, insert, snapshot);
      })();
    },
  };
}

const EMPTY_RECENT_HINT: ItemLinkCompletion = {
  label: 'Type to search Outpost items…',
  type: 'item-link-hint',
  section: RECENT_SECTION,
  itemLinkMeta: { isHint: true },
  apply(view) {
    closeCompletion(view);
  },
};

const NO_ITEM_MATCHES_HINT: ItemLinkCompletion = {
  label: 'No matches yet — keep typing',
  type: 'item-link-hint',
  itemLinkMeta: { isHint: true },
  apply(view) {
    closeCompletion(view);
  },
};

/**
 * True for the Note or File being edited. `@` never offers it: search matches
 * body text, so a note that mentions "Maya" would otherwise be the top hit for
 * `@Maya` and link to itself. Name-based `[[` suggestions are unaffected.
 */
function isCurrentItem(scope: ItemLinkAutocompleteAdapter, kind: string, id: string): boolean {
  return Boolean(scope.currentItemID) && (kind === 'note' || kind === 'file') && id === scope.currentItemID;
}

function withoutCurrentItem(
  scope: ItemLinkAutocompleteAdapter,
  candidates: readonly ItemLinkCandidate[],
): readonly ItemLinkCandidate[] {
  return candidates.filter((candidate) => !isCurrentItem(scope, candidate.kind, candidate.targetID));
}

export interface ItemLinkOptionGroup {
  readonly section: string;
  readonly items: readonly ItemLinkCandidate[];
  readonly siblingNotes: readonly ItemLinkCandidate[];
}

/**
 * Loads grouped `@` Item Link candidates (recent items on bare `@`, or live
 * workspace search for non-empty queries) for reuse in Styled table cells.
 */
export async function loadItemLinkOptionGroups(
  scope: ItemLinkAutocompleteAdapter,
  query: string,
  signal: AbortSignal,
): Promise<ItemLinkOptionGroup[]> {
  const enabledKinds = enabledItemLinkKinds(scope.getCapabilities?.());
  if (enabledKinds.length === 0) return [];
  const enabledSet = new Set<ItemLinkKind>(enabledKinds);
  const trimmedQuery = query.trim();

  if (!trimmedQuery) {
    const rawRecent = scope.getRecentItems ? scope.getRecentItems() : [];
    const candidates = rawRecent.filter((item) => {
      if (!enabledSet.has(item.kind)) return false;
      return !isCurrentItem(scope, item.kind, item.targetID);
    });
    if (candidates.length === 0) return [];
    const siblingNotes = candidates.filter((candidate) => candidate.kind === 'note');
    return [{ section: RECENT_SECTION.name, items: candidates, siblingNotes }];
  }

  const rawGroups = await scope
    .searchItems({ q: trimmedQuery, kinds: enabledKinds, limit: SEARCH_LIMIT_PER_KIND }, signal)
    .catch(() => undefined);
  if (signal.aborted || !rawGroups) return [];

  const groups = rawGroups.filter((group) => enabledSet.has(group.kind));
  const siblingNotes = groups.find((group) => group.kind === 'note')?.items ?? [];
  return groups
    .map((group) => ({
      section: KIND_SECTIONS[group.kind].name,
      items: withoutCurrentItem(scope, group.items),
      siblingNotes,
    }))
    .filter((group) => group.items.length > 0);
}

/**
 * Formats a picked `@` Item Link candidate into its final Markdown text
 * (`[[Note]]` or `[Label](outpost-item://...)`), resolving canonical Email /
 * Calendar URIs or verified Note wikilink targets when supported by `scope`.
 */
export async function resolveItemLinkInsertMarkdown(
  scope: ItemLinkAutocompleteAdapter,
  candidate: ItemLinkCandidate,
  siblingNotes: readonly ItemLinkCandidate[],
): Promise<string> {
  const displayTitle = candidate.title.trim()
    || (candidate.kind === 'email' ? '(No subject)' : candidate.kind === 'event' ? 'Untitled event' : candidate.taskRef || candidate.targetID);

  if (candidate.kind === 'note') {
    if (scope.supportsNoteWikilinks === false) {
      return formatImmediateItemLink(candidate);
    }
    const fallbackInsert = formatNoteWikilink(candidate, siblingNotes);
    if (!scope.resolveNoteWikilinkTarget) return fallbackInsert;
    try {
      const verifiedTarget = await runWithTimeout((signal) =>
        scope.resolveNoteWikilinkTarget!(candidate, signal),
      );
      if (verifiedTarget) {
        return formatVerifiedNoteWikilink(verifiedTarget, candidate);
      }
    } catch {
      return fallbackInsert;
    }
    return fallbackInsert;
  }

  if (candidate.kind === 'contact' || candidate.kind === 'task' || candidate.kind === 'file') {
    return formatImmediateItemLink(candidate);
  }

  const params = buildCanonicalResolveParams(candidate);
  const fallbackURI = formatItemLinkURI(params);
  let finalURI = fallbackURI;
  try {
    const resolved = await runWithTimeout((signal) => scope.resolveCanonicalURI(params, signal));
    if (resolved?.canonical_uri && parseItemLinkURI(resolved.canonical_uri)) {
      finalURI = resolved.canonical_uri;
    }
  } catch {
    finalURI = fallbackURI;
  }
  return formatItemLinkMarkdown(displayTitle, finalURI);
}

export function formatItemLinkOptionSubtitle(candidate: ItemLinkCandidate): string | undefined {
  return formatCompletionSubtitle(candidate);
}

export const completeItemLink: CompletionSource = async (context) => {
  const { state, pos } = context;
  const scope = state.facet(itemLinkAutocompleteAdapter);
  if (!scope) return null;

  const trigger = findItemLinkTrigger(state, pos, {
    explicit: context.explicit,
    active: completionStatus(state) !== null,
  });
  if (!trigger) return null;

  const enabledKinds = enabledItemLinkKinds(scope.getCapabilities?.());
  if (enabledKinds.length === 0) return null;
  const enabledSet = new Set<ItemLinkKind>(enabledKinds);

  const trimmedQuery = trigger.query.trim();

  // Bare `@`: show recent items synchronously without firing a 6-kind search request.
  if (!trimmedQuery) {
    const rawRecent = scope.getRecentItems ? scope.getRecentItems() : [];
    const candidates = rawRecent.filter((item) => {
      if (!enabledSet.has(item.kind)) return false;
      return !isCurrentItem(scope, item.kind, item.targetID);
    });
    if (candidates.length === 0) {
      if (!context.explicit) return null;
      return {
        from: trigger.from,
        to: trigger.to,
        filter: false,
        options: [EMPTY_RECENT_HINT],
      };
    }
    const siblingNotes = candidates.filter((candidate) => candidate.kind === 'note');
    const options = candidates.map((candidate) =>
      createItemLinkCompletion(candidate, RECENT_SECTION, scope, siblingNotes),
    );
    return {
      from: trigger.from,
      to: trigger.to,
      filter: false,
      options,
    };
  }

  // Non-empty query: search across all enabled Workspace Pillars.
  const controller = new AbortController();
  context.addEventListener('abort', () => controller.abort(), { onDocChange: true });

  const rawGroups = await scope
    .searchItems({ q: trimmedQuery, kinds: enabledKinds, limit: SEARCH_LIMIT_PER_KIND }, controller.signal)
    .catch(() => undefined);
  if (context.aborted || !rawGroups) return null;

  const groups = rawGroups.filter((group) => enabledSet.has(group.kind));
  const siblingNotes = groups.find((group) => group.kind === 'note')?.items ?? [];
  const options: ItemLinkCompletion[] = [];
  for (const group of groups) {
    const section = KIND_SECTIONS[group.kind];
    for (const candidate of withoutCurrentItem(scope, group.items)) {
      options.push(createItemLinkCompletion(candidate, section, scope, siblingNotes));
    }
  }

  const validFor = (text: string) => text === `@${trigger.query}`;
  if (options.length === 0) {
    // Phones and tablets: keep the menu (and the `@` trigger, which only
    // accepts spaces while a completion is active) alive so the next
    // keystroke runs a fresh live search instead of dropping the query.
    if (state.facet(editorProfile) !== 'mobile') return null;
    return { from: trigger.from, to: trigger.to, filter: false, options: [NO_ITEM_MATCHES_HINT], validFor };
  }

  return {
    from: trigger.from,
    to: trigger.to,
    filter: false,
    options,
    validFor,
  };
};

function isReusableSelectionQuery(selected: string): boolean {
  if (!selected || selected.length > MAX_QUERY_LENGTH) return false;
  if (QUERY_STOP_CHAR_RE.test(selected) || selected.includes('@')) return false;
  if (/^\s/.test(selected) || /\s{2}/.test(selected) || /[.,;!?]\s/.test(selected)) return false;
  const spaces = selected.match(/ /g)?.length ?? 0;
  return spaces <= MAX_QUERY_SPACES;
}

/**
 * Inserts `@` at the cursor (adding a leading space when immediately after a
 * word character so `@` always lands on a valid trigger boundary, preserving
 * selected text as `@<selection>` when it is a single-line query, avoiding
 * duplicate `@@`, and refusing excluded syntax contexts such as code blocks,
 * frontmatter, Obsidian comments, or unclosed `[[` wikilinks).
 */
export const insertItemLinkTrigger: StateCommand = ({ state, dispatch }) => {
  if (state.readOnly || isSelectionInInteractiveTable(state)) return false;
  const range = state.selection.main;

  if (range.empty) {
    if (isInsideExcludedSyntaxNode(state, range.from)) return false;
    const line = state.doc.lineAt(range.from);
    const before = state.sliceDoc(line.from, range.from);
    if (hasUnclosedWikilinkBefore(before) || before.endsWith('](')) return false;

    const existing = findItemLinkTrigger(state, range.from, { explicit: true, active: true });
    if (existing && existing.query === '') {
      return true;
    }

    const insert = isValidAtBoundary(before, isInsideTableNode(state, range.from)) ? '@' : ' @';
    dispatch(state.update({
      changes: { from: range.from, to: range.to, insert },
      selection: EditorSelection.cursor(range.from + insert.length),
      userEvent: 'input',
      annotations: isolateHistory.of('full'),
      scrollIntoView: true,
    }));
    return true;
  }

  // Non-empty selection: preserve the selected text instead of deleting it.
  const selected = state.sliceDoc(range.from, range.to);
  if (isReusableSelectionQuery(selected) && !isInsideExcludedSyntaxNode(state, range.from)) {
    const startLine = state.doc.lineAt(range.from);
    const beforeStart = state.sliceDoc(startLine.from, range.from);
    if (!hasUnclosedWikilinkBefore(beforeStart) && !beforeStart.endsWith('](')) {
      const prefix = isValidAtBoundary(beforeStart, isInsideTableNode(state, range.from)) ? '@' : ' @';
      dispatch(state.update({
        changes: { from: range.from, to: range.from, insert: prefix },
        selection: EditorSelection.cursor(range.to + prefix.length),
        userEvent: 'input',
        annotations: isolateHistory.of('full'),
        scrollIntoView: true,
      }));
      return true;
    }
  }

  // Fallback for multi-line or non-query selections: insert after selection end
  // without deleting the selected text.
  if (isInsideExcludedSyntaxNode(state, range.to)) return false;
  const endLine = state.doc.lineAt(range.to);
  const beforeEnd = state.sliceDoc(endLine.from, range.to);
  if (hasUnclosedWikilinkBefore(beforeEnd) || beforeEnd.endsWith('](')) return false;
  const insert = isValidAtBoundary(beforeEnd, isInsideTableNode(state, range.to)) ? '@' : ' @';
  dispatch(state.update({
    changes: { from: range.to, to: range.to, insert },
    selection: EditorSelection.cursor(range.to + insert.length),
    userEvent: 'input',
    annotations: isolateHistory.of('full'),
    scrollIntoView: true,
  }));
  return true;
};

/**
 * Invoked by the Formatting Bar `@` ("Link Outpost item") button: inserts `@`
 * cleanly at the cursor, focuses the editor, and opens the Item Link picker.
 */
export function openItemLinkPicker(view: EditorView): boolean {
  if (view.state.readOnly || hasActiveTableCell(view) || isSelectionInInteractiveTable(view.state)) return false;
  if (!insertItemLinkTrigger(view)) return false;

  const targetDoc = view.state.doc;
  const targetSelection = view.state.selection.main;

  view.focus();
  startCompletion(view);

  // When triggered from a collapsing overflow menu (Workbench / phone), the
  // menu's teardown focus handoff can momentarily blur the editor on the same
  // tick. Re-open once on the next frame if focus settled and nothing drifted.
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => {
      if (
        !view.dom.isConnected
        || view.state.readOnly
        || view.state.doc !== targetDoc
        || !view.state.selection.main.eq(targetSelection)
        || completionStatus(view.state) !== null
      ) {
        return;
      }
      view.focus();
      startCompletion(view);
    });
  }

  return true;
}

/**
 * True when a CodeMirror autocomplete menu is visibly open (not merely in
 * CodeMirror's silent `activateOnTypingDelay` pending window right after typing
 * ordinary prose).
 */
export function hasVisibleCompletion(view: EditorView): boolean {
  if (completionStatus(view.state) === 'active') return true;
  if (currentCompletions(view.state).length > 0) return true;
  return Boolean(view.dom?.querySelector?.('.cm-tooltip-autocomplete'));
}

/**
 * Replacement for `@codemirror/autocomplete`'s default `completionKeymap`:
 * keeps every binding identical except `Escape`, which only consumes the event
 * (and stops propagation to enclosing dialogs/drawers) when a completion popup
 * is visibly open. When autocomplete is merely `pending` with no visible menu,
 * `Escape` silently cancels the pending query and returns `false` so parent
 * handlers (editor blur, floating Workbench close, or Task `<dialog>` cancel)
 * receive the first keypress.
 */
export const guardedCompletionKeymap: Extension = [
  Prec.high(
    EditorView.domEventHandlers({
      keydown(event, view) {
        if (
          event.key === 'Escape'
          && !event.altKey
          && !event.ctrlKey
          && !event.metaKey
          && !event.shiftKey
          && !event.isComposing
          && hasVisibleCompletion(view)
        ) {
          event.stopPropagation();
        }
        return false;
      },
    }),
  ),
  Prec.highest(
    keymap.of(
      completionKeymap.map((binding) =>
        binding.key === 'Escape'
          ? {
              ...binding,
              run(view) {
                if (!hasVisibleCompletion(view)) {
                  closeCompletion(view);
                  return false;
                }
                return closeCompletion(view);
              },
            }
          : binding,
      ),
    ),
  ),
];

/**
 * Shared CodeMirror `autocompletion` extension for Notes, Drive Markdown, and
 * Scratchpad that renders Lucide Pillar icons, kind badges, and subtitles for
 * `@` Item Link options while leaving `/`, `[[`, `![[`, and `#` completions
 * visually unchanged.
 */
export function notesAutocompletion(sources: readonly CompletionSource[]): Extension {
  return [
    autocompletion({
      override: sources,
      defaultKeymap: false,
      interactionDelay: 0,
      optionClass(completion) {
        const meta = (completion as ItemLinkCompletion).itemLinkMeta;
        if (!meta) return '';
        return meta.isHint ? 'cm-item-link-option cm-item-link-hint' : 'cm-item-link-option';
      },
      addToOptions: [
        {
          position: 15,
          render(completion, _state, view) {
            const meta = (completion as ItemLinkCompletion).itemLinkMeta;
            if (!meta || !meta.kind || meta.isHint) return null;
            const doc = view.dom.ownerDocument;
            const wrap = doc.createElement('span');
            wrap.className = 'cm-item-link-option-icon';
            wrap.dataset.itemKind = meta.kind;
            wrap.append(createItemKindIcon(doc, meta.kind, 'cm-item-link-option-svg'));
            return wrap;
          },
        },
        {
          position: 65,
          render(completion, _state, view) {
            const meta = (completion as ItemLinkCompletion).itemLinkMeta;
            if (!meta || !meta.badge || meta.isHint) return null;
            const doc = view.dom.ownerDocument;
            const badge = doc.createElement('span');
            badge.className = 'cm-item-link-option-badge';
            badge.dataset.itemKind = meta.kind ?? '';
            badge.textContent = meta.badge;
            return badge;
          },
        },
        {
          position: 85,
          render(completion, _state, view) {
            const meta = (completion as ItemLinkCompletion).itemLinkMeta;
            if (!meta || !meta.subtitle || meta.isHint) return null;
            const doc = view.dom.ownerDocument;
            const sub = doc.createElement('span');
            sub.className = 'cm-item-link-option-sub';
            sub.textContent = meta.subtitle;
            return sub;
          },
        },
      ],
    }),
    guardedCompletionKeymap,
  ];
}
