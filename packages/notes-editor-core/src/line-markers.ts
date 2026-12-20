import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import type { EditorState, Line } from '@codemirror/state';
import type { SyntaxNode } from '@lezer/common';
import { frontmatterEnd } from './obsidian-syntax';

export const calloutPrefix = /^>[ \t]*\[!([a-z][\w-]*)\][+-]?[ \t]*/i;

export type LineMarkerKind = 'heading' | 'list' | 'task' | 'quote';

export interface LineMarker {
  kind: LineMarkerKind;
  /** Exact start of this marker token (e.g. `#`, `-`, `1.`, `>`). */
  start: number;
  /** Start of the range deleted when unwrapping this marker via Backspace. */
  deleteFrom: number;
  /** First position of content after this marker (including its concealed separator whitespace). */
  end: number;
}

function inExcludedAncestor(node: SyntaxNode | null, allowCodeBlock: boolean): boolean {
  for (let current = node; current; current = current.parent) {
    if (current.name === 'Frontmatter' || current.name === 'ObsidianComment') return true;
    if (!allowCodeBlock && (current.name === 'FencedCode' || current.name === 'CodeBlock')) return true;
  }
  return false;
}

export function isInsideCodeBlock(state: EditorState, pos: number): boolean {
  const tree = ensureSyntaxTree(state, Math.min(state.doc.length, pos + 1), 50) ?? syntaxTree(state);
  for (let current: SyntaxNode | null = tree.resolveInner(pos, -1); current; current = current.parent) {
    if (current.name === 'FencedCode' || current.name === 'CodeBlock') return true;
  }
  return false;
}

/**
 * Returns true when `quoteMark` is the opening `>` of an Obsidian callout header
 * line (e.g. `> [!tip] Title`), which reveals raw syntax while selected instead
 * of staying concealed as an atomic blockquote marker.
 */
export function isCalloutHeaderQuoteMark(state: EditorState, quoteMark: SyntaxNode): boolean {
  for (let current: SyntaxNode | null = quoteMark.parent; current; current = current.parent) {
    if (current.name === 'Blockquote' && current.from === quoteMark.from) {
      const line = state.doc.lineAt(current.from);
      return calloutPrefix.test(state.sliceDoc(current.from, line.to));
    }
  }
  return false;
}

/**
 * Returns the ordered sequence of concealed leading Markdown block markers on
 * `line` (blockquote `> `, headings `# `, bullets/numbers, checklists `- [ ] `).
 * Callout headers, frontmatter, comments, and non-quote code lines return empty.
 */
export function concealedLineMarkers(state: EditorState, line: Line): LineMarker[] {
  if (line.from < frontmatterEnd(state)) return [];
  const tree = ensureSyntaxTree(state, line.to, 50) ?? syntaxTree(state);
  const markers: LineMarker[] = [];
  let pos = line.from;
  let prevEnd = line.from;

  while (pos < line.to) {
    const spaces = /^[ \t]*/.exec(state.sliceDoc(pos, line.to))![0].length;
    const tokenStart = pos + spaces;
    if (tokenStart >= line.to) break;

    const node = tree.resolveInner(tokenStart, 1);
    if (node.from !== tokenStart || inExcludedAncestor(node, node.name === 'QuoteMark')) break;

    if (node.name === 'QuoteMark') {
      if (isCalloutHeaderQuoteMark(state, node)) break;
      const space = /[ \t]/.test(state.sliceDoc(node.to, node.to + 1)) ? 1 : 0;
      const end = node.to + space;
      markers.push({
        kind: 'quote',
        start: node.from,
        deleteFrom: markers.length > 0 ? prevEnd : node.from,
        end,
      });
      pos = end;
      prevEnd = end;
      continue;
    }

    if (node.name === 'HeaderMark' && node.parent?.name.startsWith('ATXHeading')) {
      const trailing = /^[ \t]*/.exec(state.sliceDoc(node.to, line.to))![0].length;
      const end = node.to + trailing;
      markers.push({
        kind: 'heading',
        start: node.from,
        deleteFrom: markers.length > 0 ? prevEnd : node.from,
        end,
      });
      break;
    }

    if (node.name === 'ListMark') {
      const taskMarker = node.parent?.getChild('Task')?.getChild('TaskMarker');
      if (taskMarker && taskMarker.from >= line.from && taskMarker.to <= line.to) {
        const space = /[ \t]/.test(state.sliceDoc(taskMarker.to, taskMarker.to + 1)) ? 1 : 0;
        const end = taskMarker.to + space;
        markers.push({
          kind: 'task',
          start: node.from,
          deleteFrom: markers.length > 0 ? prevEnd : node.from,
          end,
        });
        break;
      }
      if (!node.parent?.getChild('Task') && /^(Bullet|Ordered)List$/.test(node.parent?.parent?.name ?? '')) {
        const space = /[ \t]/.test(state.sliceDoc(node.to, node.to + 1)) ? 1 : 0;
        const end = node.to + space;
        markers.push({
          kind: 'list',
          start: node.from,
          deleteFrom: markers.length > 0 ? prevEnd : node.from,
          end,
        });
        pos = end;
        prevEnd = end;
        continue;
      }
    }

    break;
  }

  return markers;
}

const concealedInlineMarkNames = new Set([
  'EmphasisMark',
  'StrikethroughMark',
  'CodeMark',
  'ObsidianHighlightMark',
]);

/**
 * Returns true when `[from, to)` consists exclusively of concealed inline
 * formatting delimiter tokens (`**`, `*`, `~~`, `` ` ``, `==`).
 */
export function isOnlyConcealedInlineMarks(state: EditorState, from: number, to: number): boolean {
  if (from >= to) return true;
  const tree = ensureSyntaxTree(state, to, 50) ?? syntaxTree(state);
  let pos = from;
  while (pos < to) {
    const node = tree.resolveInner(pos, 1);
    if (!concealedInlineMarkNames.has(node.name) || node.from > pos || node.to <= pos) {
      return false;
    }
    pos = Math.min(node.to, to);
  }
  return true;
}

/**
 * Advances `pos` past any contiguous concealed inline formatting delimiters
 * (`**`, `*`, `~~`, `` ` ``, `==`) up to `limit`.
 */
export function advancePastConcealedInlineMarks(state: EditorState, pos: number, limit: number): number {
  if (pos >= limit) return pos;
  const tree = ensureSyntaxTree(state, limit, 50) ?? syntaxTree(state);
  let current = pos;
  while (current < limit) {
    const node = tree.resolveInner(current, 1);
    if (!concealedInlineMarkNames.has(node.name) || node.from > current || node.to <= current) {
      break;
    }
    current = Math.min(node.to, limit);
  }
  return current;
}

/**
 * If `line` is an ATX heading with a concealed closing `HeaderMark` (e.g.
 * `### Title ###`) and `selectionTo` reaches the end of the visible text before
 * that closing mark, returns `line.to` so copy/cut includes and removes the
 * closing mark too. Otherwise returns null.
 */
export function concealedClosingHeadingEnd(state: EditorState, line: Line, selectionTo: number): number | null {
  if (selectionTo >= line.to || line.from < frontmatterEnd(state)) return null;
  const tree = ensureSyntaxTree(state, line.to, 50) ?? syntaxTree(state);
  const rest = state.sliceDoc(selectionTo, line.to);
  const leadingSpaces = /^[ \t]*/.exec(rest)![0].length;
  const candidate = selectionTo + leadingSpaces;
  if (candidate >= line.to) return null;
  const node = tree.resolveInner(candidate, 1);
  if (node.name !== 'HeaderMark' || node.from !== candidate || !node.parent?.name.startsWith('ATXHeading')) {
    return null;
  }
  const trailing = state.sliceDoc(node.to, line.to);
  return /^[ \t]*$/.test(trailing) ? line.to : null;
}

/** Counts `Blockquote` ancestors (including callouts) enclosing `line`. */
export function lineQuoteDepth(state: EditorState, line: Line): number {
  if (line.from < frontmatterEnd(state)) return 0;
  const tree = ensureSyntaxTree(state, line.to, 50) ?? syntaxTree(state);
  const probe = line.from < line.to ? line.to : line.from;
  let depth = 0;
  for (let node: SyntaxNode | null = tree.resolveInner(probe, -1); node; node = node.parent) {
    if (node.name === 'Blockquote') {
      depth++;
    }
  }
  return depth;
}
