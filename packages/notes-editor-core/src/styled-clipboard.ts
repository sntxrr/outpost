import type { EditorState, TransactionSpec } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import {
  advancePastConcealedInlineMarks,
  concealedClosingHeadingEnd,
  concealedLineMarkers,
  isOnlyConcealedInlineMarks,
} from './line-markers';

export interface ExpandedClipboardRange {
  from: number;
  to: number;
  expanded: boolean;
}

/**
 * In Styled mode, a selection starting right after a concealed line marker
 * (`### `, `> `, `- `, `1. `, `- [ ] `) drops that prefix from the raw slice,
 * and a multi-line selection ending right after the last line's concealed
 * prefix (for example via `Shift+ArrowDown`) inadvertently grabs that next
 * line's hidden marker.
 * - Expand `from` back to `startLine.from` when the selection covers the full
 *   visible content of a single line, or spans multiple lines starting after a
 *   concealed line marker.
 * - Pull `to` back to `endLine.from` on multi-line selections that end inside
 *   or right at the end of `endLine`'s concealed prefix so the next line's
 *   hidden marker is neither copied nor deleted on cut.
 * Partial intra-line selections stay literal plain text.
 */
export function expandStyledClipboardRange(
  state: EditorState,
  range: { from: number; to: number },
): ExpandedClipboardRange {
  if (range.from >= range.to) {
    return { from: range.from, to: range.to, expanded: false };
  }

  const startLine = state.doc.lineAt(range.from);
  const endLine = state.doc.lineAt(range.to);
  const isMultiLine = endLine.number > startLine.number;

  let effectiveFrom = range.from;
  let effectiveTo = range.to;

  const startMarkers = concealedLineMarkers(state, startLine);
  if (startMarkers.length > 0 && range.from > startLine.from) {
    const startPrefixEnd = startMarkers[startMarkers.length - 1]!.end;
    const startsAtPrefix =
      range.from <= startPrefixEnd || isOnlyConcealedInlineMarks(state, startPrefixEnd, range.from);
    if (startsAtPrefix) {
      if (isMultiLine) {
        effectiveFrom = startLine.from;
      } else {
        const afterMarks = advancePastConcealedInlineMarks(state, range.to, startLine.to);
        const closingEnd = concealedClosingHeadingEnd(state, startLine, afterMarks);
        if (closingEnd !== null) {
          effectiveFrom = startLine.from;
          effectiveTo = closingEnd;
        } else if (!/\S/.test(state.sliceDoc(afterMarks, startLine.to))) {
          effectiveFrom = startLine.from;
          effectiveTo = afterMarks;
        }
      }
    }
  }

  if (isMultiLine && range.to > endLine.from) {
    const endMarkers = concealedLineMarkers(state, endLine);
    if (endMarkers.length > 0) {
      const endPrefixEnd = endMarkers[endMarkers.length - 1]!.end;
      if (range.to <= endPrefixEnd) {
        effectiveTo = endLine.from;
      }
    }
  }

  const expanded = effectiveFrom !== range.from || effectiveTo !== range.to;
  return { from: effectiveFrom, to: effectiveTo, expanded };
}

export function handleStyledClipboard(
  event: Pick<ClipboardEvent, 'type' | 'defaultPrevented' | 'clipboardData' | 'preventDefault' | 'target'>,
  view: { state: EditorState; dispatch(spec: TransactionSpec): void },
): boolean {
  if (event.defaultPrevented) return false;
  const targetTag = (event.target as { tagName?: string } | null)?.tagName;
  if (targetTag === 'INPUT' || targetTag === 'TEXTAREA') return false;
  const clipboard = event.clipboardData;
  if (!clipboard) return false;

  const { state } = view;
  const nonEmpty = state.selection.ranges.filter((range) => !range.empty);
  if (nonEmpty.length === 0) return false;

  const adjusted = nonEmpty.map((range) => expandStyledClipboardRange(state, range));
  if (!adjusted.some((item) => item.expanded)) return false;

  let text = adjusted.map(({ from, to }) => state.sliceDoc(from, to)).join(state.lineBreak);
  for (const filter of state.facet(EditorView.clipboardOutputFilter)) {
    text = filter(text, state);
  }

  event.preventDefault();
  clipboard.clearData?.();
  clipboard.setData('text/plain', text);
  if (event.type === 'cut' && !state.readOnly) {
    view.dispatch({
      changes: adjusted.map(({ from, to }) => ({ from, to })),
      scrollIntoView: true,
      userEvent: 'delete.cut',
    });
  }
  return true;
}

/**
 * Preserves concealed Markdown line prefixes (headings, blockquotes, lists,
 * checklists) on full-line and multi-line copy/cut in Styled mode without
 * leaving orphaned markers on cut. Omitted from Raw mode so Raw stays literal.
 */
export const styledClipboard = EditorView.domEventHandlers({
  copy(event, view) {
    return handleStyledClipboard(event, view);
  },
  cut(event, view) {
    return handleStyledClipboard(event, view);
  },
});
