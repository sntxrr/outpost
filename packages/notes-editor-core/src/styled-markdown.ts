import { completionStatus } from '@codemirror/autocomplete';
import { syntaxTree } from '@codemirror/language';
import { EditorSelection, EditorState as State, Facet, findClusterBreak, Prec, type ChangeSpec, type Transaction, type EditorState, type Range, type RangeSet } from '@codemirror/state';
import { Decoration, EditorView, keymap, ViewPlugin, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import { editorProfile } from './editor-profile';
import { externalLinkWidgets, relativeLinkDecorations } from './external-links';
import { pendingStart } from './format-commands';
import { idleSourceDecorations, selectionTouches } from './idle-source';
import { normalizeCanonicalTag } from './inline-tags';
import { calloutPrefix, concealedLineMarkers, isCalloutHeaderQuoteMark, isInsideCodeBlock, lineQuoteDepth } from './line-markers';
import { listPaste } from './list-paste';
import { frontmatterEnd } from './obsidian-syntax';
import { styledClipboard } from './styled-clipboard';
import { interactiveTableEditorEnabled, isInteractiveTableNode } from './table-editor';
import {
  BULLET_MARKER_WIDTH_EM,
  CalloutLabel,
  CommentWidget,
  LIST_INDENT_STEP_EM,
  LIST_LEVEL_INDENT_EM,
  ListMarkWidget,
  MOBILE_TASK_MARKER_WIDTH_EM,
  TASK_MARKER_WIDTH_EM,
  TableWidget,
  TaskWidget,
  orderedMarkerWidthEm,
  type TableRow,
} from './styled-widgets';

type MarkdownNode = ReturnType<typeof syntaxTree>['topNode'];

export interface StyledTagOptions {
  /** Whether inline `#tag` nodes render as visual pills in Styled mode. Defaults to true. */
  enabled: boolean;
  /** Optional Notes tag-filter callback triggered by Cmd/Ctrl+Click on a styled `#tag` pill. */
  onFilterTag?: (tag: string) => void;
}

export const styledTagOptions = Facet.define<Partial<StyledTagOptions>, StyledTagOptions>({
  combine(values) {
    let enabled = true;
    let onFilterTag: ((tag: string) => void) | undefined;
    for (const value of values) {
      if (value.enabled !== undefined) enabled = value.enabled;
      if (value.onFilterTag !== undefined) onFilterTag = value.onFilterTag;
    }
    return { enabled, onFilterTag };
  },
});

const hiddenMark = Decoration.replace({});
const inlineStyles = new Map<string, { decoration: Decoration; marker?: string }>(([
  ['InlineCode', ['cm-styled-inline-code', 'CodeMark']],
  ['StrongEmphasis', ['cm-styled-bold', 'EmphasisMark']],
  ['Emphasis', ['cm-styled-italic', 'EmphasisMark']],
  ['Strikethrough', ['cm-styled-strike', 'StrikethroughMark']],
  ['ObsidianHighlight', ['cm-styled-highlight', 'ObsidianHighlightMark']],
  ['ObsidianWikilink', ['cm-styled-wikilink']],
] as const).map(([name, [className, marker]]) => [name, { decoration: Decoration.mark({ class: className }), marker }]));

const frontmatterLine = Decoration.line({ class: 'cm-styled-frontmatter-line' });
const codeLine = Decoration.line({ class: 'cm-styled-code-line' });
const dividerLine = Decoration.line({ class: 'cm-styled-divider' });
/** A done task's text, struck through from its first character, so the checkbox and the gap before the text stay clear. */
const doneTask = Decoration.mark({ class: 'cm-styled-task-done' });
const headingLines = Array.from({ length: 6 }, (_, i) => Decoration.line({ class: `cm-styled-h${i + 1}` }));

function readText(state: EditorState, node: MarkdownNode, from: number, to: number): string {
  let text = '';
  node.cursor().iterate((ref) => {
    if (ref.from >= to || ref.to <= from) return false;
    if (ref.name === 'ObsidianComment') {
      text += state.sliceDoc(from, ref.from) + '…';
      from = ref.to;
      return false;
    }
  });
  return text + state.sliceDoc(from, to);
}

function readCells(state: EditorState, row: MarkdownNode): string[] {
  const separators = row.getChildren('TableDelimiter');
  const contents = row.getChildren('TableCell');
  const cells: string[] = [];
  let from = row.from;
  let index = 0;
  function cell(to: number) {
    const content = contents[index];
    if (!content || content.from < from || content.to > to) return '';
    index++;
    return readText(state, content, content.from, content.to).replace(/\\\|/g, '|');
  }
  for (const separator of separators) {
    const text = cell(separator.from);
    if (from !== row.from || text) cells.push(text);
    from = separator.to;
  }
  const last = cell(row.to);
  if (last || !separators.length) cells.push(last);
  return cells;
}

function tableWidget(state: EditorState, node: MarkdownNode): TableWidget | undefined {
  const header = node.getChild('TableHeader');
  const divider = node.getChild('TableDelimiter');
  if (!header || !divider) return;
  const row = (node: MarkdownNode): TableRow => ({ from: node.from, cells: readCells(state, node) });
  const alignments = state.sliceDoc(divider.from, divider.to).split('|')
    .map((part) => part.trim()).filter(Boolean)
    .map((part) => part.endsWith(':') ? (part.startsWith(':') ? 'center' : 'end') : 'start');
  return new TableWidget(row(header), node.getChildren('TableRow').map(row), alignments);
}

const idleWidgets = idleSourceDecorations((state) => {
  const decorations: Range<Decoration>[] = [];
  const markdownStart = frontmatterEnd(state);
  const useInteractiveTables = state.facet(interactiveTableEditorEnabled);
  syntaxTree(state).iterate({
    from: markdownStart,
    enter(ref) {
      const { from, to, name, node } = ref;
      if (to <= markdownStart || name === 'Frontmatter') return false;
      if (name === 'Table') {
        if (!useInteractiveTables || !isInteractiveTableNode(state, node)) {
          const widget = tableWidget(state, node);
          if (widget) {
            decorations.push(Decoration.replace({ widget, block: true }).range(state.doc.lineAt(from).from, to));
          }
        }
        return false;
      }
      if (name === 'ObsidianComment') {
        decorations.push(Decoration.replace({ widget: new CommentWidget(from) }).range(from, to));
        return false;
      }
    },
  });
  return decorations;
}, (before, after) => before.facet(interactiveTableEditorEnabled) !== after.facet(interactiveTableEditorEnabled));

/*
 * Styled mode hides Markdown's markers (`**`, `*`, `~~`, `# `, `- `) even
 * beside the caret, so the note reads as formatted text while it is typed.
 * Hidden markers are atomic: the caret steps over them in one move. Inline
 * markers keep Backspace and Delete on the visible text (see `skipMarks`);
 * line markers (headings, list bullets) are removed whole, which turns the
 * line back into body text.
 */
interface StyledDecorations {
  decorations: DecorationSet;
  atomic: DecorationSet;
  inlineMarks: DecorationSet;
}

const pendingFormats = [['**', '**'], ['~~', '~~'], ['*', '*']] as const;

// Outranks CodeMirror's unlayered base `.cm-line { padding: 0 2px 0 6px }` rule.
const styledListTheme = EditorView.theme({
  '.cm-line.cm-styled-list-line': {
    paddingInline: 'calc(6px + min(var(--cm-list-indent, 0em), 45%) + var(--cm-list-marker, 0em)) 2px',
    textIndent: 'calc(-1 * var(--cm-list-marker, 0em))',
  },
  '.cm-line.cm-styled-list-line > *': {
    textIndent: '0',
  },
  '.cm-line.cm-styled-quote-line': {
    '--cm-quote-step': 'calc(0.75rem + 3px)',
    '--cm-quote-pad': 'calc(0.75rem + (var(--cm-quote-depth, 1) - 1) * var(--cm-quote-step))',
    paddingInline: 'var(--cm-quote-pad) 2px',
    marginInlineStart: 'min(var(--cm-quote-indent, 0em), 45%)',
    borderInlineStart: '3px solid var(--border-strong)',
    color: 'var(--text-secondary)',
    backgroundImage: 'repeating-linear-gradient(to right, var(--border-strong) 0, var(--border-strong) 3px, transparent 3px, transparent var(--cm-quote-step))',
    backgroundRepeat: 'no-repeat',
    backgroundPosition: '0.75rem 0',
    backgroundSize: 'calc((var(--cm-quote-depth, 1) - 1) * var(--cm-quote-step)) 100%',
  },
  '[dir="rtl"] .cm-line.cm-styled-quote-line': {
    backgroundImage: 'repeating-linear-gradient(to left, var(--border-strong) 0, var(--border-strong) 3px, transparent 3px, transparent var(--cm-quote-step))',
    backgroundPosition: 'calc(100% - 0.75rem) 0',
  },
  '.cm-line.cm-styled-quote-line.cm-styled-list-line': {
    paddingInline: 'calc(var(--cm-quote-pad, 0.75rem) + min(var(--cm-list-indent, 0em), 45%) + var(--cm-list-marker, 0em)) 2px',
    textIndent: 'calc(-1 * var(--cm-list-marker, 0em))',
  },
});

function indentColumns(leading: string, tabSize: number): number {
  let cols = 0;
  for (const ch of leading) {
    cols += ch === '\t' ? tabSize - (cols % tabSize) : 1;
  }
  return cols;
}

function formatEm(value: number): string {
  return `${Number(value.toFixed(3))}em`;
}

function listLineDecoration(indentEm: number, markerEm: number): Decoration {
  return Decoration.line({
    class: 'cm-styled-list-line',
    attributes: {
      style: `--cm-list-indent: ${formatEm(indentEm)}; --cm-list-marker: ${formatEm(markerEm)};`,
    },
  });
}

function quoteLineDecoration(depth: number, indentEm: number): Decoration {
  const clampedDepth = Math.min(Math.max(depth, 1), 6);
  const styles: string[] = [];
  if (clampedDepth > 1) styles.push(`--cm-quote-depth: ${clampedDepth}`);
  if (indentEm > 0) styles.push(`--cm-quote-indent: ${formatEm(indentEm)}`);
  return Decoration.line({
    class: 'cm-styled-quote-line',
    attributes: {
      'data-quote-depth': String(clampedDepth),
      ...(styles.length > 0 ? { style: `${styles.join('; ')};` } : {}),
    },
  });
}

function hasListAncestor(node: MarkdownNode): boolean {
  for (let current = node.parent; current; current = current.parent) {
    if (current.name === 'ListItem') return true;
  }
  return false;
}

function hasLinkOrImageAncestor(node: MarkdownNode): boolean {
  for (let current = node.parent; current; current = current.parent) {
    if (current.name === 'Link' || current.name === 'Image') return true;
  }
  return false;
}

/**
 * Computes cumulative visual indentation in `em` from all enclosing `ListItem`
 * ancestors within the current blockquote scope. Each level steps at least
 * `LIST_LEVEL_INDENT_EM` and always clears its parent marker width (including
 * multi-digit ordered markers such as `10.` or `100.`) by at least `0.5em` so
 * nested bullets, numbers, tasks, and quotes sit clearly inward beneath parent
 * text.
 */
function taskMarkerWidthEm(state: EditorState): number {
  return state.facet(editorProfile) === 'mobile'
    ? MOBILE_TASK_MARKER_WIDTH_EM
    : TASK_MARKER_WIDTH_EM;
}

export function ancestorListIndentEm(state: EditorState, startNode: MarkdownNode | null): number {
  let totalEm = 0;
  const taskMarkerEm = taskMarkerWidthEm(state);
  for (let current = startNode; current; current = current.parent) {
    if (current.name === 'Blockquote') break;
    if (current.name !== 'ListItem') continue;
    let markerEm = BULLET_MARKER_WIDTH_EM;
    if (current.getChild('Task')) {
      markerEm = taskMarkerEm;
    } else if (current.parent?.name === 'OrderedList') {
      const mark = current.getChild('ListMark');
      if (mark) markerEm = orderedMarkerWidthEm(state.sliceDoc(mark.from, mark.to));
    }
    totalEm += Math.max(LIST_LEVEL_INDENT_EM, Number((markerEm + 0.5).toFixed(3)));
  }
  return Number(totalEm.toFixed(3));
}

function computeListIndentEm(leading: string, tabSize: number, ancestorIndentEm: number): number {
  if (ancestorIndentEm > 0) return ancestorIndentEm;
  return indentColumns(leading, tabSize) * LIST_INDENT_STEP_EM;
}

function inlineDecorations(view: EditorView): StyledDecorations {
  const { state } = view;
  const visible = view.viewport;
  const decorations: Range<Decoration>[] = [];
  const atomic: Range<Decoration>[] = [];
  const inlineMarks: Range<Decoration>[] = [];
  const quoteLines = new Map<number, { depth: number; indentEm: number }>();
  const calloutLines = new Set<number>();
  const lastQuoteEndByLine = new Map<number, number>();
  const markdownStart = frontmatterEnd(state);
  const tagOptions = state.facet(styledTagOptions);

  function conceal(from: number, to: number, inline: boolean, decoration: Decoration = hiddenMark) {
    if (from >= to) return;
    decorations.push(decoration.range(from, to));
    atomic.push(hiddenMark.range(from, to));
    if (inline) inlineMarks.push(hiddenMark.range(from, to));
  }

  function concealQuoteMark(quoteMark: MarkdownNode) {
    const { from, to } = quoteMark;
    if (from < markdownStart || to <= visible.from || from >= visible.to) return;
    if (isCalloutHeaderQuoteMark(state, quoteMark)) return;
    const line = state.doc.lineAt(from);
    const space = /[ \t]/.test(state.sliceDoc(to, to + 1)) ? 1 : 0;
    const end = to + space;
    const prevEnd = lastQuoteEndByLine.get(line.number);
    let replaceFrom = from;
    if (prevEnd === undefined) {
      if (/^[ \t]*$/.test(state.sliceDoc(line.from, from))) {
        replaceFrom = line.from;
      }
    } else if (prevEnd <= from && /^[ \t]*$/.test(state.sliceDoc(prevEnd, from))) {
      replaceFrom = prevEnd;
    }
    conceal(replaceFrom, end, false);
    lastQuoteEndByLine.set(line.number, end);
  }

  function applyListHangingIndent(lineFrom: number, markerStart: number, markerEm: number, ancestorIndentEm: number): number {
    const leading = state.sliceDoc(lineFrom, markerStart);
    if (/^[ \t]*$/.test(leading)) {
      const indentEm = computeListIndentEm(leading, state.tabSize, ancestorIndentEm);
      decorations.push(listLineDecoration(indentEm, markerEm).range(lineFrom));
      return lineFrom;
    }
    const prevQuoteEnd = lastQuoteEndByLine.get(state.doc.lineAt(lineFrom).number);
    if (prevQuoteEnd !== undefined && prevQuoteEnd <= markerStart) {
      const extraSpaces = state.sliceDoc(prevQuoteEnd, markerStart);
      if (/^[ \t]*$/.test(extraSpaces)) {
        const indentEm = computeListIndentEm(extraSpaces, state.tabSize, ancestorIndentEm);
        decorations.push(listLineDecoration(indentEm, markerEm).range(lineFrom));
        return prevQuoteEnd;
      }
    }
    return markerStart;
  }

  function result(): StyledDecorations {
    for (const [lineNumber, info] of quoteLines) {
      if (!calloutLines.has(lineNumber)) {
        decorations.push(quoteLineDecoration(info.depth, info.indentEm).range(state.doc.line(lineNumber).from));
      }
    }
    return {
      decorations: Decoration.set(decorations, true),
      atomic: Decoration.set(atomic, true),
      inlineMarks: Decoration.set(inlineMarks, true),
    };
  }

  function lineStyles(from: number, to: number, decoration: Decoration) {
    const first = state.doc.lineAt(Math.max(visible.from, from)).number;
    const last = state.doc.lineAt(Math.min(visible.to, to)).number;
    for (let number = first; number <= last; number++) {
      decorations.push(decoration.range(state.doc.line(number).from));
    }
  }

  if (markdownStart > visible.from) lineStyles(0, markdownStart - 1, frontmatterLine);
  if (markdownStart > visible.to) return result();

  syntaxTree(state).iterate({
    from: Math.max(visible.from, markdownStart),
    to: visible.to,
    enter({ node, name, from, to }) {
      if (to <= markdownStart || name === 'Frontmatter' || name === 'Table' || name === 'ObsidianComment') return false;
      if (name === 'FencedCode' || name === 'CodeBlock') {
        lineStyles(from, to, codeLine);
        for (const quoteMark of node.getChildren('QuoteMark')) {
          concealQuoteMark(quoteMark);
        }
        return false;
      }
      if (name === 'ObsidianTag') {
        if (tagOptions.enabled && !selectionTouches(state, from, to) && !hasLinkOrImageAncestor(node)) {
          const raw = state.sliceDoc(from, to);
          const tag = normalizeCanonicalTag(raw);
          if (tag) {
            const attributes: Record<string, string> = { 'data-tag': tag };
            if (tagOptions.onFilterTag) {
              attributes['data-filterable'] = 'true';
              attributes.title = `Click to edit · ⌘/Ctrl+Click to filter by #${tag}`;
            }
            decorations.push(
              Decoration.mark({
                class: 'tag-pill cm-styled-tag',
                attributes,
              }).range(from, to),
            );
          }
        }
        return false;
      }
      if (name === 'TaskMarker') {
        const line = state.doc.lineAt(from);
        const listMarker = node.parent?.parent?.getChild('ListMark');
        const start = listMarker && listMarker.from >= line.from ? listMarker.from : from;
        const space = /[ \t]/.test(state.sliceDoc(to, to + 1)) ? 1 : 0;
        const label = readText(state, node.parent!, to, line.to).trim() || 'Task';
        const checked = /[xX]/.test(state.sliceDoc(from + 1, from + 2));
        const widget = new TaskWidget(from + 1, checked, label);
        const ancestorIndentEm = ancestorListIndentEm(state, node.parent?.parent?.parent ?? null);
        const replaceFrom = applyListHangingIndent(line.from, start, taskMarkerWidthEm(state), ancestorIndentEm);
        conceal(replaceFrom, to + space, false, Decoration.replace({ widget }));
        if (checked) {
          const textStart = to + /^[ \t]*/.exec(state.sliceDoc(to, line.to))![0].length;
          if (textStart < line.to) decorations.push(doneTask.range(textStart, line.to));
        }
      }
      if (name === 'HorizontalRule' && !selectionTouches(state, from, to)) {
        decorations.push(dividerLine.range(state.doc.lineAt(from).from), hiddenMark.range(from, to));
      } else if (name.startsWith('ATXHeading')) {
        const line = state.doc.lineAt(from);
        const level = Number(name.at(-1));
        decorations.push(headingLines[level - 1]!.range(line.from));
        for (const marker of node.getChildren('HeaderMark')) {
          const spaces = /^[ \t]*/.exec(state.sliceDoc(marker.to, line.to))![0].length;
          conceal(marker.from, marker.to + spaces, false);
        }
      } else if (name === 'Blockquote') {
        const first = state.doc.lineAt(from);
        const prefix = calloutPrefix.exec(state.sliceDoc(from, first.to));
        const firstNum = state.doc.lineAt(Math.max(visible.from, from)).number;
        const lastNum = state.doc.lineAt(Math.min(visible.to, to)).number;
        if (prefix) {
          const kind = prefix[1]!.toLowerCase();
          const end = from + prefix[0].length;
          const last = state.doc.lineAt(to);
          const accent = kind === 'warning' || kind === 'caution' ? 'warning'
            : kind === 'danger' || kind === 'error' ? 'danger'
              : kind === 'tip' || kind === 'success' ? 'tip' : 'note';
          const body = Decoration.line({ class: 'cm-styled-callout', attributes: { 'data-kind': accent } });
          lineStyles(from, to, body);
          for (let number = firstNum; number <= lastNum; number++) calloutLines.add(number);
          decorations.push(Decoration.line({ class: 'cm-styled-callout-header' }).range(first.from));
          decorations.push(Decoration.line({ class: 'cm-styled-callout-footer' }).range(last.from));
          if (!selectionTouches(state, from, end)) {
            const marker = state.sliceDoc(end, first.to).trim()
              ? hiddenMark
              : Decoration.replace({ widget: new CalloutLabel(kind) });
            decorations.push(marker.range(from, end));
          }
        } else {
          const inList = hasListAncestor(node);
          const listIndentEm = inList ? ancestorListIndentEm(state, node.parent) : 0;
          for (let number = firstNum; number <= lastNum; number++) {
            const existing = quoteLines.get(number);
            if (existing) {
              existing.depth += 1;
            } else {
              let indentEm = 0;
              if (inList) {
                const lead = /^([ \t]+)>/.exec(state.doc.line(number).text);
                if (lead) {
                  indentEm = listIndentEm > 0 ? listIndentEm : indentColumns(lead[1]!, state.tabSize) * LIST_INDENT_STEP_EM;
                }
              }
              quoteLines.set(number, { depth: 1, indentEm });
            }
          }
        }
      } else if (name === 'ListMark' && !node.parent?.getChild('Task')) {
        const list = node.parent?.parent?.name;
        if (list === 'BulletList' || list === 'OrderedList') {
          const line = state.doc.lineAt(from);
          const space = /[ \t]/.test(state.sliceDoc(to, to + 1)) ? 1 : 0;
          const rawMarker = state.sliceDoc(from, to);
          const text = list === 'BulletList' ? '•' : rawMarker;
          const markerEm = list === 'BulletList' ? BULLET_MARKER_WIDTH_EM : orderedMarkerWidthEm(rawMarker);
          const ancestorIndentEm = ancestorListIndentEm(state, node.parent?.parent ?? null);
          const replaceFrom = applyListHangingIndent(line.from, from, markerEm, ancestorIndentEm);
          conceal(replaceFrom, to + space, false, Decoration.replace({ widget: new ListMarkWidget(text) }));
        }
      } else if (name === 'QuoteMark') {
        concealQuoteMark(node);
      }

      const inline = inlineStyles.get(name);
      if (inline) {
        const markers = inline.marker ? node.getChildren(inline.marker) : [];
        const first = markers[0];
        const last = markers.at(-1);
        const start = first?.to ?? from + 2;
        const end = last?.from ?? to - 2;
        if (start < end) {
          decorations.push(inline.decoration.range(start, end));
          if (inline.marker) {
            conceal(from, start, true);
            conceal(end, to, true);
          }
        }
      }
    },
  });

  // Marks turned on at the caret that Markdown does not read as a style
  // yet, `**|**` or `**word |**`, stay hidden while the caret is between them.
  const caret = state.selection.main;
  if (caret.empty && caret.head >= markdownStart && caret.head >= visible.from && caret.head <= visible.to) {
    for (const [open, close] of pendingFormats) {
      const start = pendingStart(state, caret, open, close);
      if (start < 0) continue;
      if (!decorations.some((range) => range.from < caret.head + close.length && range.to > start - open.length)) {
        conceal(start - open.length, start, true);
        conceal(caret.head, caret.head + close.length, true);
      }
      break;
    }
  }

  return result();
}

function touching(set: RangeSet<Decoration>, position: number, side: -1 | 1) {
  let found: { from: number; to: number } | null = null;
  set.between(position, position, (from, to) => {
    if (side < 0 ? to === position && from < to : from === position && from < to) {
      found = { from, to };
      return false;
    }
  });
  return found as { from: number; to: number } | null;
}

/**
 * Unwraps the innermost concealed line marker (heading, list, task, or one
 * blockquote level) when the bare caret sits right after it.
 */
export function unwrapLineMarker({ state, dispatch }: { state: EditorState; dispatch(tr: Transaction): void }): boolean {
  const range = state.selection.main;
  if (state.readOnly || !range.empty || state.selection.ranges.length > 1) return false;
  const marker = lineMarker(state, range.head);
  if (!marker || range.head !== marker.end || marker.end <= marker.deleteFrom) return false;
  dispatch(state.update({
    changes: { from: marker.deleteFrom, to: marker.end },
    selection: EditorSelection.cursor(marker.deleteFrom),
    userEvent: 'delete.backward',
  }));
  return true;
}

/**
 * Backspace or Delete beside a hidden inline marker edits the visible text
 * past it, so `**bold**|` + Backspace leaves `**bol**`, not `**bold`. Empty
 * marks turned on at the caret, `**|**`, go together.
 */
function skipMarks(side: -1 | 1) {
  return (view: EditorView) => {
    const plugin = view.plugin(inlinePreview);
    const { state } = view;
    const range = state.selection.main;
    if (!plugin || state.readOnly || !range.empty || state.selection.ranges.length > 1) return false;
    if (side < 0 && unwrapLineMarker(view)) return true;
    const marks = plugin.value.inlineMarks;
    const before = touching(marks, range.head, -1);
    const after = touching(marks, range.head, 1);
    if (before && after && before.to === after.from) {
      const open = state.sliceDoc(before.from, before.to);
      if (open === state.sliceDoc(after.from, after.to)) {
        view.dispatch({ changes: { from: before.from, to: after.to }, selection: EditorSelection.cursor(before.from), userEvent: 'delete' });
        return true;
      }
    }
    let position = range.head;
    for (let mark = touching(marks, position, side); mark; mark = touching(marks, position, side)) {
      position = side < 0 ? mark.from : mark.to;
    }
    if (position === range.head) return false;
    const line = state.doc.lineAt(position);
    if (side < 0 ? position === line.from : position === line.to) return false;
    const next = findClusterBreak(line.text, position - line.from, side > 0) + line.from;
    view.dispatch({
      changes: side < 0 ? { from: next, to: position } : { from: position, to: next },
      userEvent: side < 0 ? 'delete.backward' : 'delete.forward',
    });
    return true;
  };
}

/** Where a line's concealed leading heading, quote, bullet, or task markers start and end. */
function lineMarker(state: EditorState, position: number) {
  const line = state.doc.lineAt(position);
  const markers = concealedLineMarkers(state, line);
  if (markers.length === 0) return null;
  const first = markers[0]!;
  const last = markers[markers.length - 1]!;
  return { line, start: first.start, deleteFrom: last.deleteFrom, end: last.end };
}

/**
 * Pressing Return on an empty blockquote line (`> `, `> > `, `  > `) exits one
 * quote level cleanly instead of inserting another `> ` line, inserting a blank
 * separator line when needed so CommonMark lazy continuation does not absorb
 * the next line typed back into the quote.
 */
export function exitEmptyBlockquote({ state, dispatch }: { state: EditorState; dispatch(tr: Transaction): void }): boolean {
  if (state.readOnly) return false;
  if (state.selection.ranges.length !== 1 || !state.selection.main.empty) return false;
  if (completionStatus(state) === 'active') return false;

  const pos = state.selection.main.head;
  const line = state.doc.lineAt(pos);
  if (isInsideCodeBlock(state, pos)) return false;

  const markers = concealedLineMarkers(state, line);
  if (markers.length === 0) return false;
  const last = markers[markers.length - 1]!;
  if (last.kind !== 'quote') return false;
  if (pos < last.start || /\S/.test(state.sliceDoc(last.end, line.to))) return false;

  if (markers[0]!.kind !== 'quote') {
    dispatch(state.update({
      changes: { from: last.deleteFrom, to: line.to },
      selection: EditorSelection.cursor(last.deleteFrom),
      scrollIntoView: true,
      userEvent: 'input',
    }));
    return true;
  }

  const depth = markers.length;
  const prevLine = line.number > 1 ? state.doc.line(line.number - 1) : null;

  if (depth >= 2) {
    const outerPrefix = state.sliceDoc(line.from, last.deleteFrom);
    const prevDepth = prevLine ? lineQuoteDepth(state, prevLine) : 0;
    const prevMarkers = prevLine ? concealedLineMarkers(state, prevLine) : [];
    const prevLastEnd = prevMarkers.length > 0 ? prevMarkers[prevMarkers.length - 1]!.end : prevLine?.from ?? 0;
    const prevHasContent = prevLine !== null && /\S/.test(state.sliceDoc(prevLastEnd, prevLine.to));

    if (prevLine && prevDepth >= depth && prevHasContent) {
      const separator = outerPrefix.trimEnd();
      const insert = separator + state.lineBreak + outerPrefix;
      dispatch(state.update({
        changes: { from: line.from, to: line.to, insert },
        selection: EditorSelection.cursor(line.from + separator.length + 1 + outerPrefix.length),
        scrollIntoView: true,
        userEvent: 'input',
      }));
      return true;
    }

    dispatch(state.update({
      changes: { from: last.deleteFrom, to: line.to },
      selection: EditorSelection.cursor(last.deleteFrom),
      scrollIntoView: true,
      userEvent: 'input',
    }));
    return true;
  }

  const leadingIndent = state.sliceDoc(line.from, markers[0]!.start);
  if (prevLine) {
    const prevMarkers = concealedLineMarkers(state, prevLine);
    const prevIsEmptySingleQuote =
      prevMarkers.length === 1
      && prevMarkers[0]!.kind === 'quote'
      && state.sliceDoc(prevLine.from, prevMarkers[0]!.start) === leadingIndent
      && !/\S/.test(state.sliceDoc(prevMarkers[0]!.end, prevLine.to));
    if (prevIsEmptySingleQuote) {
      const changes: ChangeSpec[] = [
        { from: prevLine.from, to: prevLine.to, insert: '' },
        { from: line.from, to: line.to, insert: leadingIndent },
      ];
      dispatch(state.update({
        changes,
        selection: EditorSelection.cursor(prevLine.from + 1 + leadingIndent.length),
        scrollIntoView: true,
        userEvent: 'input',
      }));
      return true;
    }

    if (lineQuoteDepth(state, prevLine) >= 1) {
      const insert = state.lineBreak + leadingIndent;
      dispatch(state.update({
        changes: { from: line.from, to: line.to, insert },
        selection: EditorSelection.cursor(line.from + 1 + leadingIndent.length),
        scrollIntoView: true,
        userEvent: 'input',
      }));
      return true;
    }
  }

  dispatch(state.update({
    changes: { from: markers[0]!.start, to: line.to },
    selection: EditorSelection.cursor(markers[0]!.start),
    scrollIntoView: true,
    userEvent: 'input',
  }));
  return true;
}

/**
 * Moving left from the text right after a hidden line marker goes to the end
 * of the line above (unlike `Home`, which keeps the caret at the text start).
 */
function leaveLineMarkerBack(view: EditorView) {
  const { state } = view;
  const range = state.selection.main;
  if (!range.empty || state.selection.ranges.length > 1) return false;
  const marker = lineMarker(state, range.head);
  if (!marker || range.head !== marker.end || marker.end <= marker.start) return false;
  if (marker.line.number === 1) return true;
  const above = state.doc.line(marker.line.number - 1);
  if (above.from < frontmatterEnd(state)) return false;
  view.dispatch({ selection: EditorSelection.cursor(above.to), scrollIntoView: true, userEvent: 'select' });
  return true;
}

/**
 * Keeps a bare caret out of the gap before or inside concealed line markers,
 * where typing would break the heading, quote, list, or task.
 */
const caretAfterLineMarker = State.transactionFilter.of((transaction: Transaction) => {
  const selection = transaction.selection;
  if (!selection || selection.ranges.length > 1 || !selection.main.empty) return transaction;
  const state = transaction.state;
  const head = selection.main.head;
  const marker = lineMarker(state, head);
  if (!marker || head >= marker.end || marker.end <= marker.start) return transaction;
  if (marker.line.number > 1 && state.doc.line(marker.line.number - 1).from < frontmatterEnd(state)
    && !transaction.docChanged && transaction.startState.selection.main.empty
    && transaction.startState.selection.main.head === marker.end) {
    return transaction;
  }
  return [transaction, { selection: EditorSelection.cursor(marker.end), sequential: true }];
});

function isTagFilterModifierClick(event: MouseEvent): boolean {
  return event.button === 0 && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey;
}

function closestStyledTag(target: EventTarget | null): HTMLElement | null {
  const el = target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
  return el?.closest<HTMLElement>('.cm-styled-tag[data-tag]') ?? null;
}

const styledTagInteraction = EditorView.domEventHandlers({
  mousedown(event, view) {
    const { enabled, onFilterTag } = view.state.facet(styledTagOptions);
    if (!enabled || !onFilterTag || !isTagFilterModifierClick(event)) return false;
    if (!closestStyledTag(event.target)) return false;
    // Keep selection outside the tag so CodeMirror does not unfold it before `click`.
    event.preventDefault();
    return true;
  },
  click(event, view) {
    const { enabled, onFilterTag } = view.state.facet(styledTagOptions);
    if (!enabled || !onFilterTag || !isTagFilterModifierClick(event)) return false;
    const tag = closestStyledTag(event.target)?.dataset.tag;
    if (!tag) return false;
    event.preventDefault();
    event.stopPropagation();
    onFilterTag(tag);
    return true;
  },
});

const inlinePreview = ViewPlugin.fromClass(class {
  value: StyledDecorations;
  constructor(view: EditorView) {
    this.value = inlineDecorations(view);
  }

  update(update: ViewUpdate) {
    const prevTags = update.startState.facet(styledTagOptions);
    const nextTags = update.state.facet(styledTagOptions);
    if (update.docChanged || update.selectionSet || update.viewportChanged
        || syntaxTree(update.startState) !== syntaxTree(update.state)
        || prevTags.enabled !== nextTags.enabled
        || Boolean(prevTags.onFilterTag) !== Boolean(nextTags.onFilterTag)) {
      this.value = inlineDecorations(update.view);
    }
  }
}, { decorations: (plugin) => plugin.value.decorations });

export const styledMarkdown = [
  styledListTheme,
  idleWidgets,
  externalLinkWidgets,
  relativeLinkDecorations,
  inlinePreview,
  styledTagInteraction,
  caretAfterLineMarker,
  styledClipboard,
  listPaste,
  EditorView.atomicRanges.of((view) => view.plugin(inlinePreview)?.value.atomic ?? Decoration.none),
  Prec.highest(keymap.of([
    { key: 'Enter', run: exitEmptyBlockquote },
    { key: 'ArrowLeft', run: leaveLineMarkerBack },
    { key: 'Backspace', run: skipMarks(-1) },
    { key: 'Delete', run: skipMarks(1) },
  ])),
  EditorView.editorAttributes.of({ class: 'outpost-cm-styled' }),
];
