import { completionStatus } from '@codemirror/autocomplete';
import { isolateHistory } from '@codemirror/commands';
import { deleteMarkupBackward, insertNewlineContinueMarkupCommand } from '@codemirror/lang-markdown';
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import {
  EditorSelection,
  Prec,
  type ChangeSpec,
  type EditorState,
  type Extension,
  type Line,
  type StateCommand,
  type Transaction,
} from '@codemirror/state';
import { keymap } from '@codemirror/view';
import type { SyntaxNode } from '@lezer/common';
import { frontmatterEnd } from './obsidian-syntax';

const TAB_STOP = 4;

const baseContinueMarkup = insertNewlineContinueMarkupCommand({ nonTightLists: false });

interface ParsedListLine {
  lineNumber: number;
  from: number;
  to: number;
  text: string;
  quotePrefix: string;
  indentStr: string;
  indentCols: number;
  kind: 'bullet' | 'ordered' | 'task';
  marker: string;
  number?: number;
  delimiter?: '.' | ')';
  numberFrom?: number;
  numberTo?: number;
  spaceAfter: string;
  contentCol: number;
}

interface ListBlockItem extends ParsedListLine {
  index: number;
  origIndentCols: number;
  origContentCol: number;
  origParent: ListBlockItem | null;
  origDepth: number;
  origGroupId: number;
  origGroupStartNumber: number;
  newIndentCols: number;
  newNumber?: number;
  newParent: ListBlockItem | null;
  newDepth: number;
  moved: boolean;
  /** Continuation non-list lines belonging directly to this item. */
  continuationLines: { lineNumber: number; from: number; to: number; indentStr: string; indentCols: number }[];
}

function countColumns(text: string, tabSize = TAB_STOP): number {
  let cols = 0;
  for (const ch of text) {
    cols += ch === '\t' ? tabSize - (cols % tabSize) : 1;
  }
  return cols;
}

/**
 * Extracts leading blockquote markers (`> `, `> > `) using CommonMark's rule
 * of up to 3 spaces before `>` and at most 1 optional space/tab after `>`.
 */
function splitQuotePrefix(text: string): { quotePrefix: string; rest: string } {
  let pos = 0;
  while (pos < text.length) {
    const match = /^[ \t]{0,3}>[ \t]?/.exec(text.slice(pos));
    if (!match) break;
    pos += match[0].length;
  }
  return { quotePrefix: text.slice(0, pos), rest: text.slice(pos) };
}

function isThematicBreak(rest: string): boolean {
  return /^[ \t]*([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(rest);
}

function hasExcludedAncestor(node: SyntaxNode | null): boolean {
  for (let current = node; current; current = current.parent) {
    if (
      current.name === 'Frontmatter'
      || current.name === 'FencedCode'
      || current.name === 'CodeBlock'
      || current.name === 'ObsidianComment'
    ) {
      return true;
    }
  }
  return false;
}

function isLineInExcludedBlock(state: EditorState, line: Line): boolean {
  if (line.from < frontmatterEnd(state)) return true;
  const tree = ensureSyntaxTree(state, Math.min(state.doc.length, line.to + 1), 500) ?? syntaxTree(state);
  if (hasExcludedAncestor(tree.resolveInner(line.from, 1))) return true;
  if (line.to > line.from && hasExcludedAncestor(tree.resolveInner(line.to, -1))) return true;
  const nonSpace = line.text.search(/\S/);
  if (nonSpace >= 0 && hasExcludedAncestor(tree.resolveInner(line.from + nonSpace, 1))) return true;
  return false;
}

function computeContentCol(indentCols: number, markerLength: number, spaceAfter: string, restAfterMarker: string): number {
  const spaceCols = countColumns(spaceAfter);
  if (restAfterMarker.trim().length === 0 || spaceCols === 0 || spaceCols >= 5) {
    return indentCols + markerLength + 1;
  }
  return indentCols + markerLength + spaceCols;
}

function parseListLine(line: Line): ParsedListLine | null {
  const raw = line.text.replace(/\r$/, '');
  const { quotePrefix, rest } = splitQuotePrefix(raw);
  if (!rest || isThematicBreak(rest)) return null;

  const ordered = /^([ \t]*)(\d{1,9})([.)])([ \t]+|$)/.exec(rest);
  if (ordered) {
    const indentStr = ordered[1]!;
    const numStr = ordered[2]!;
    const delimiter = ordered[3]! as '.' | ')';
    const spaceAfter = ordered[4]!;
    const marker = `${numStr}${delimiter}`;
    const indentCols = countColumns(indentStr);
    const numberFrom = line.from + quotePrefix.length + indentStr.length;
    const numberTo = numberFrom + numStr.length;
    const afterMarker = rest.slice(ordered[0].length);
    return {
      lineNumber: line.number,
      from: line.from,
      to: line.to,
      text: raw,
      quotePrefix,
      indentStr,
      indentCols,
      kind: 'ordered',
      marker,
      number: Number(numStr),
      delimiter,
      numberFrom,
      numberTo,
      spaceAfter,
      contentCol: computeContentCol(indentCols, marker.length, spaceAfter, afterMarker),
    };
  }

  const bullet = /^([ \t]*)([-+*])([ \t]+|$)/.exec(rest);
  if (bullet) {
    const indentStr = bullet[1]!;
    const marker = bullet[2]!;
    const spaceAfter = bullet[3]!;
    const indentCols = countColumns(indentStr);
    const afterMarker = rest.slice(bullet[0].length);
    const isTask = spaceAfter.length > 0 && /^\[[ xX]\](?:[ \t]|$)/.test(afterMarker);
    return {
      lineNumber: line.number,
      from: line.from,
      to: line.to,
      text: raw,
      quotePrefix,
      indentStr,
      indentCols,
      kind: isTask ? 'task' : 'bullet',
      marker,
      spaceAfter,
      contentCol: computeContentCol(indentCols, marker.length, spaceAfter, afterMarker),
    };
  }

  return null;
}

function isEmptyListLine(parsed: ParsedListLine): boolean {
  const afterIndent = parsed.text.slice(parsed.quotePrefix.length + parsed.indentStr.length);
  if (parsed.kind === 'ordered') {
    return /^\d{1,9}[.)][ \t]*$/.test(afterIndent);
  }
  if (parsed.kind === 'task') {
    return /^[-+*][ \t]+\[[ xX]\][ \t]*$/.test(afterIndent);
  }
  return /^[-+*][ \t]*$/.test(afterIndent);
}

/**
 * Computes CommonMark parent/depth hierarchy across a sequence of list items
 * sharing the same blockquote prefix.
 */
function assignHierarchy(items: ListBlockItem[], useNewIndent: boolean): void {
  const stack: ListBlockItem[] = [];
  for (const item of items) {
    const indent = useNewIndent ? item.newIndentCols : item.origIndentCols;
    while (stack.length > 0) {
      const top = stack[stack.length - 1]!;
      const topContentCol = useNewIndent ? currentContentCol(top) : top.origContentCol;
      if (indent >= topContentCol) break;
      stack.pop();
    }
    const parent = stack.length > 0 ? stack[stack.length - 1]! : null;
    if (useNewIndent) {
      item.newParent = parent;
      item.newDepth = stack.length;
    } else {
      item.origParent = parent;
      item.origDepth = stack.length;
    }
    stack.push(item);
  }
}

function currentContentCol(item: ListBlockItem): number {
  const markerLen = item.kind === 'ordered'
    ? String(item.newNumber ?? item.number!).length + 1
    : item.marker.length;
  const afterMarker = item.text.slice(
    item.quotePrefix.length + item.indentStr.length + item.marker.length + item.spaceAfter.length,
  );
  return computeContentCol(item.newIndentCols, markerLen, item.spaceAfter, afterMarker);
}

function isPlainContinuationLine(state: EditorState, line: Line, quotePrefix: string): { indentStr: string; indentCols: number } | null {
  if (isLineInExcludedBlock(state, line)) return null;
  const raw = line.text.replace(/\r$/, '');
  const split = splitQuotePrefix(raw);
  if (split.quotePrefix !== quotePrefix) return null;
  if (split.rest.trim().length === 0) return null;
  if (parseListLine(line) !== null) return null;
  // Headings, thematic breaks, code fences, and tables are non-list breaks.
  const trimmed = split.rest.trimStart();
  if (/^(?:#{1,6}(?:[ \t]|$)|```|~~~|\|)/.test(trimmed) || isThematicBreak(split.rest)) return null;
  const indentStr = /^[ \t]*/.exec(split.rest)![0];
  const indentCols = countColumns(indentStr);
  if (indentCols === 0) return null;
  return { indentStr, indentCols };
}

/**
 * Collects the contiguous block of list items around `firstLine..lastLine`,
 * stopping strictly at blank lines, non-list breaks, code blocks, frontmatter,
 * or quote-prefix changes.
 */
function collectContiguousListBlock(
  state: EditorState,
  firstLineNum: number,
  lastLineNum: number,
): { items: ListBlockItem[]; targetItemIndices: number[]; blockStart: number } | null {
  const anchorLine = state.doc.line(firstLineNum);
  if (isLineInExcludedBlock(state, anchorLine)) return null;
  const anchorParsed = parseListLine(anchorLine);
  if (!anchorParsed) return null;
  const { quotePrefix } = anchorParsed;

  // Validate every selected line belongs to the same non-excluded list block.
  for (let n = firstLineNum; n <= lastLineNum; n++) {
    const line = state.doc.line(n);
    if (isLineInExcludedBlock(state, line)) return null;
    const parsed = parseListLine(line);
    if (parsed) {
      if (parsed.quotePrefix !== quotePrefix) return null;
    } else if (!isPlainContinuationLine(state, line, quotePrefix)) {
      return null;
    }
  }

  // Scan upward in a single O(N) pass to find the start of this contiguous list block.
  let blockStart = firstLineNum;
  let pendingContinuations: { lineNumber: number; indentCols: number }[] = [];
  for (let n = firstLineNum - 1; n >= 1; n--) {
    const line = state.doc.line(n);
    if (isLineInExcludedBlock(state, line)) break;
    const parsed = parseListLine(line);
    if (parsed) {
      if (parsed.quotePrefix !== quotePrefix) break;
      if (pendingContinuations.some((cont) => cont.indentCols < parsed.contentCol)) break;
      pendingContinuations = [];
      blockStart = n;
      continue;
    }
    const cont = isPlainContinuationLine(state, line, quotePrefix);
    if (!cont) break;
    pendingContinuations.push({ lineNumber: n, indentCols: cont.indentCols });
  }

  // Scan downward to find the end of this contiguous list block.
  let blockEnd = lastLineNum;
  let lastParsedContentCol = anchorParsed.contentCol;
  for (let n = firstLineNum; n <= lastLineNum; n++) {
    const p = parseListLine(state.doc.line(n));
    if (p) lastParsedContentCol = p.contentCol;
  }
  for (let n = lastLineNum + 1; n <= state.doc.lines; n++) {
    const line = state.doc.line(n);
    if (isLineInExcludedBlock(state, line)) break;
    const parsed = parseListLine(line);
    if (parsed) {
      if (parsed.quotePrefix !== quotePrefix) break;
      lastParsedContentCol = parsed.contentCol;
      blockEnd = n;
      continue;
    }
    const cont = isPlainContinuationLine(state, line, quotePrefix);
    if (cont && cont.indentCols >= lastParsedContentCol) {
      blockEnd = n;
      continue;
    }
    break;
  }

  const items: ListBlockItem[] = [];
  const targetItemIndices: number[] = [];
  for (let n = blockStart; n <= blockEnd; n++) {
    const line = state.doc.line(n);
    const parsed = parseListLine(line);
    if (parsed) {
      const item: ListBlockItem = {
        ...parsed,
        index: items.length,
        origIndentCols: parsed.indentCols,
        origContentCol: parsed.contentCol,
        origParent: null,
        origDepth: 0,
        origGroupId: -1,
        origGroupStartNumber: parsed.number ?? 1,
        newIndentCols: parsed.indentCols,
        newNumber: parsed.number,
        newParent: null,
        newDepth: 0,
        moved: false,
        continuationLines: [],
      };
      if (n >= firstLineNum && n <= lastLineNum) {
        targetItemIndices.push(item.index);
      }
      items.push(item);
    } else if (items.length > 0) {
      const cont = isPlainContinuationLine(state, line, quotePrefix);
      if (cont) {
        items[items.length - 1]!.continuationLines.push({
          lineNumber: line.number,
          from: line.from,
          to: line.to,
          indentStr: cont.indentStr,
          indentCols: cont.indentCols,
        });
      }
    }
  }

  if (targetItemIndices.length === 0) return null;

  assignHierarchy(items, false);
  assignOriginalOrderedGroups(items);
  return { items, targetItemIndices, blockStart };
}

interface SiblingRun {
  parent: ListBlockItem | null;
  delimiter: '.' | ')';
  items: ListBlockItem[];
}

/**
 * When a list item sits immediately after blank line(s) (a loose list such as
 * `1. a\n\n2. b`), scans upward across blank lines ONLY (stopping at any
 * non-list break, excluded block, or quote-prefix mismatch) to find the
 * preceding list item that can act as an indent parent or outdent ancestor
 * without pulling items above the blank line into renumbering.
 */
function findListItemAcrossBlankLines(
  state: EditorState,
  blockStart: number,
  targetIndentCols: number,
  quotePrefix: string,
  mode: 'indent' | 'outdent',
): { parent: ParsedListLine; existingChildIndent: number | null } | null {
  let seenBlank = false;
  let existingChildIndent: number | null = null;
  for (let n = blockStart - 1; n >= 1; n--) {
    const line = state.doc.line(n);
    if (isLineInExcludedBlock(state, line)) return null;
    const raw = line.text.replace(/\r$/, '');
    const split = splitQuotePrefix(raw);
    if (split.quotePrefix !== quotePrefix) return null;
    if (split.rest.trim().length === 0) {
      seenBlank = true;
      continue;
    }
    const parsed = parseListLine(line);
    if (parsed) {
      if (!seenBlank) return null;
      if (mode === 'indent') {
        if (parsed.indentCols > targetIndentCols) {
          if (existingChildIndent === null) existingChildIndent = parsed.indentCols;
          continue;
        }
        // Only treat a shallower item as a sibling if target isn't already nested under it.
        if (parsed.indentCols <= targetIndentCols && targetIndentCols < parsed.contentCol) {
          return { parent: parsed, existingChildIndent };
        }
        return null;
      }
      // Outdent mode: find the enclosing ancestor whose contentCol <= targetIndentCols.
      if (parsed.indentCols < targetIndentCols && targetIndentCols >= parsed.contentCol) {
        return { parent: parsed, existingChildIndent: null };
      }
      continue;
    }
    if (!isPlainContinuationLine(state, line, quotePrefix)) return null;
  }
  return null;
}

function makeExternalParentSentinel(parsed: ParsedListLine): ListBlockItem {
  return {
    ...parsed,
    index: -2,
    origIndentCols: parsed.indentCols,
    origContentCol: parsed.contentCol,
    origParent: null,
    origDepth: -1,
    origGroupId: -1,
    origGroupStartNumber: parsed.number ?? 1,
    newIndentCols: parsed.indentCols,
    newNumber: parsed.number,
    newParent: null,
    newDepth: -1,
    moved: false,
    continuationLines: [],
  };
}

function collectOrderedRuns(items: ListBlockItem[], useNewParent: boolean): SiblingRun[] {
  const runs: SiblingRun[] = [];
  // Track the currently open run per parent (keyed by parent index or -1 for root).
  const activeRun = new Map<number, { kind: 'ordered' | 'other'; delimiter?: '.' | ')'; run?: SiblingRun }>();

  for (const item of items) {
    const parent = useNewParent ? item.newParent : item.origParent;
    const parentKey = parent ? parent.index : -1;
    if (item.kind === 'ordered' && item.delimiter) {
      const existing = activeRun.get(parentKey);
      if (existing && existing.kind === 'ordered' && existing.delimiter === item.delimiter && existing.run) {
        existing.run.items.push(item);
      } else {
        const run: SiblingRun = { parent, delimiter: item.delimiter, items: [item] };
        runs.push(run);
        activeRun.set(parentKey, { kind: 'ordered', delimiter: item.delimiter, run });
      }
    } else {
      activeRun.set(parentKey, { kind: 'other' });
    }
  }

  return runs;
}

function assignOriginalOrderedGroups(items: ListBlockItem[]): void {
  const runs = collectOrderedRuns(items, false);
  runs.forEach((run, groupId) => {
    const startNumber = run.items[0]!.number ?? 1;
    for (const item of run.items) {
      item.origGroupId = groupId;
      item.origGroupStartNumber = startNumber;
    }
  });
}

function findPrecedingSibling(items: ListBlockItem[], item: ListBlockItem): ListBlockItem | null {
  for (let i = item.index - 1; i >= 0; i--) {
    const candidate = items[i]!;
    if (candidate.origParent === item.origParent) return candidate;
    if (candidate.origDepth < item.origDepth) return null;
  }
  return null;
}

function lastDirectChildIndent(items: ListBlockItem[], parent: ListBlockItem, beforeIndex: number): number | null {
  let indent: number | null = null;
  for (let i = parent.index + 1; i < beforeIndex; i++) {
    const item = items[i]!;
    if (item.origParent === parent) {
      indent = item.origIndentCols;
    }
  }
  return indent;
}

function applyListIndentOrOutdent(
  { state, dispatch }: { state: EditorState; dispatch(tr: Transaction): void },
  direction: 'indent' | 'outdent',
): boolean {
  if (state.readOnly) return false;
  if (state.selection.ranges.length !== 1) return false;

  const range = state.selection.main;
  const firstLine = state.doc.lineAt(range.from);
  const lastPos = !range.empty && range.to > firstLine.to && state.doc.lineAt(range.to).from === range.to
    ? range.to - 1
    : range.to;
  const lastLine = state.doc.lineAt(lastPos);

  const block = collectContiguousListBlock(state, firstLine.number, lastLine.number);
  if (!block) return false;

  const { items, targetItemIndices, blockStart } = block;
  const firstTarget = items[targetItemIndices[0]!]!;
  const targetSet = new Set(targetItemIndices);
  const movedOrigGroups = new Set<number>();
  let externalParent: ListBlockItem | null = null;

  let primaryDelta = 0;
  if (direction === 'indent') {
    const prevSibling = findPrecedingSibling(items, firstTarget);
    let targetIndent: number;
    if (prevSibling) {
      const existingChildIndent = lastDirectChildIndent(items, prevSibling, firstTarget.index);
      targetIndent = existingChildIndent !== null && existingChildIndent >= prevSibling.origContentCol
        ? existingChildIndent
        : prevSibling.origContentCol;
    } else {
      const acrossBlank = firstTarget.origParent === null
        ? findListItemAcrossBlankLines(state, blockStart, firstTarget.origIndentCols, firstTarget.quotePrefix, 'indent')
        : null;
      if (!acrossBlank) {
        // No preceding sibling to nest under: consume Tab so it does not turn
        // a top-level or already-nested list item into an indented code block.
        return true;
      }
      externalParent = makeExternalParentSentinel(acrossBlank.parent);
      targetIndent = acrossBlank.existingChildIndent !== null && acrossBlank.existingChildIndent >= acrossBlank.parent.contentCol
        ? acrossBlank.existingChildIndent
        : acrossBlank.parent.contentCol;
    }
    primaryDelta = targetIndent - firstTarget.origIndentCols;
    if (primaryDelta === 0) return true;

    const shiftedSet = new Set<number>();
    for (const idx of targetItemIndices) {
      const item = items[idx]!;
      item.newIndentCols = Math.max(0, item.origIndentCols + primaryDelta);
      item.moved = true;
      shiftedSet.add(idx);
      if (item.origGroupId >= 0) movedOrigGroups.add(item.origGroupId);
    }
    // Move each indented item's own nested descendants by the same delta so sub-items stay nested beneath it.
    for (const idx of targetItemIndices) {
      const target = items[idx]!;
      for (let i = idx + 1; i < items.length; i++) {
        const desc = items[i]!;
        if (desc.origDepth <= target.origDepth) break;
        if (shiftedSet.has(i)) continue;
        desc.newIndentCols = Math.max(0, desc.origIndentCols + primaryDelta);
        shiftedSet.add(i);
      }
    }
  } else {
    if (firstTarget.origParent === null) {
      if (firstTarget.origIndentCols === 0) {
        // Already at top level: consume Shift+Tab as a clean no-op.
        return true;
      }
      const acrossBlank = findListItemAcrossBlankLines(
        state,
        blockStart,
        firstTarget.origIndentCols,
        firstTarget.quotePrefix,
        'outdent',
      );
      primaryDelta = acrossBlank
        ? acrossBlank.parent.indentCols - firstTarget.origIndentCols
        : -firstTarget.origIndentCols;
    } else {
      primaryDelta = firstTarget.origParent.origIndentCols - firstTarget.origIndentCols;
    }

    const shiftedSet = new Set<number>();
    const targetDeltas = new Map<number, number>();
    for (const idx of targetItemIndices) {
      const item = items[idx]!;
      if (idx === firstTarget.index) {
        item.newIndentCols = Math.max(0, item.origIndentCols + primaryDelta);
      } else if (item.origIndentCols >= firstTarget.origIndentCols) {
        item.newIndentCols = Math.max(0, item.origIndentCols + primaryDelta);
      } else if (item.origParent !== null) {
        item.newIndentCols = item.origParent.origIndentCols;
      } else {
        item.newIndentCols = 0;
      }
      const itemDelta = item.newIndentCols - item.origIndentCols;
      targetDeltas.set(idx, itemDelta);
      shiftedSet.add(idx);
      if (itemDelta !== 0) {
        item.moved = true;
        if (item.origGroupId >= 0) movedOrigGroups.add(item.origGroupId);
      }
    }

    // Move each outdented item's own nested children by the same delta so sub-lists stay attached and valid CommonMark,
    // while keeping following siblings (same origDepth) at their nested depth below it.
    for (const idx of targetItemIndices) {
      const target = items[idx]!;
      const itemDelta = targetDeltas.get(idx) ?? 0;
      if (itemDelta === 0) continue;
      for (let i = idx + 1; i < items.length; i++) {
        const desc = items[i]!;
        if (desc.origDepth <= target.origDepth) break;
        if (shiftedSet.has(i)) continue;
        desc.newIndentCols = Math.max(0, desc.origIndentCols + itemDelta);
        shiftedSet.add(i);
      }
    }

    // If an ordered item outdents from a narrower parent (e.g. bullet indent 2 -> 0,
    // new contentCol 3), shift any remaining nested siblings immediately below it so
    // they stay valid CommonMark children of the outdented item.
    const lastTarget = items[targetItemIndices[targetItemIndices.length - 1]!]!;
    if (lastTarget.moved) {
      const minChildIndent = currentContentCol(lastTarget);
      let extraShift = 0;
      for (let i = lastTarget.index + 1; i < items.length; i++) {
        const following = items[i]!;
        if (following.origDepth < lastTarget.origDepth) break;
        if (shiftedSet.has(i)) continue;
        if (following.origParent === lastTarget.origParent) {
          extraShift = following.newIndentCols < minChildIndent
            ? minChildIndent - following.newIndentCols
            : 0;
        }
        if (extraShift > 0) {
          following.newIndentCols += extraShift;
        }
      }
    }
  }

  // Recompute CommonMark hierarchy using the updated indentations.
  if (externalParent) {
    assignHierarchy([externalParent, ...items], true);
  } else {
    assignHierarchy(items, true);
  }

  // Renumber affected ordered sibling runs in top-down order.
  const newRuns = collectOrderedRuns(items, true);
  for (const run of newRuns) {
    const affected = run.items.some(
      (item) =>
        item.moved
        || item.newParent !== item.origParent
        || (item.newParent !== null && item.newParent.moved)
        || (item.origGroupId >= 0 && movedOrigGroups.has(item.origGroupId)),
    );
    if (!affected) continue;

    const first = run.items[0]!;
    const preserveCustomStart = !first.moved && first.newParent === first.origParent;
    const startNumber = preserveCustomStart ? first.origGroupStartNumber : 1;
    run.items.forEach((item, offset) => {
      item.newNumber = startNumber + offset;
    });
  }

  // Ensure CommonMark validity when an ordered parent's marker grows in width
  // (e.g. `9.` -> `10.` increases required child indent from 3 to 4).
  const indentBoost = new Map<number, number>();
  for (const item of items) {
    const parentBoost = item.newParent ? (indentBoost.get(item.newParent.index) ?? 0) : 0;
    if (parentBoost > 0 && !targetSet.has(item.index)) {
      item.newIndentCols += parentBoost;
    }
    if (item.newParent && !targetSet.has(item.index)) {
      const requiredIndent = currentContentCol(item.newParent);
      if (item.newIndentCols < requiredIndent) {
        const extra = requiredIndent - item.newIndentCols;
        item.newIndentCols = requiredIndent;
        indentBoost.set(item.index, parentBoost + extra);
        continue;
      }
    }
    if (parentBoost > 0) {
      indentBoost.set(item.index, parentBoost);
    }
  }

  const changes: ChangeSpec[] = [];
  for (const item of items) {
    const indentChanged = item.newIndentCols !== item.origIndentCols;
    const numberChanged = item.kind === 'ordered' && item.newNumber !== undefined && item.newNumber !== item.number;
    const prefixStart = item.from + item.quotePrefix.length;

    if (indentChanged && numberChanged && item.numberTo !== undefined) {
      changes.push({
        from: prefixStart,
        to: item.numberTo,
        insert: `${' '.repeat(item.newIndentCols)}${item.newNumber}`,
      });
    } else if (indentChanged) {
      changes.push({
        from: prefixStart,
        to: prefixStart + item.indentStr.length,
        insert: ' '.repeat(item.newIndentCols),
      });
    } else if (numberChanged && item.numberFrom !== undefined && item.numberTo !== undefined) {
      changes.push({
        from: item.numberFrom,
        to: item.numberTo,
        insert: String(item.newNumber),
      });
    }

    if (indentChanged && item.continuationLines.length > 0) {
      const contDelta = item.newIndentCols - item.origIndentCols;
      for (const cont of item.continuationLines) {
        const nextContCols = Math.max(0, cont.indentCols + contDelta);
        if (nextContCols !== cont.indentCols) {
          const contPrefixStart = cont.from + item.quotePrefix.length;
          changes.push({
            from: contPrefixStart,
            to: contPrefixStart + cont.indentStr.length,
            insert: ' '.repeat(nextContCols),
          });
        }
      }
    }
  }

  if (changes.length === 0) return true;

  const changeSet = state.changes(changes);
  const mappedSelection = EditorSelection.create(
    state.selection.ranges.map((r) => EditorSelection.range(changeSet.mapPos(r.anchor, 1), changeSet.mapPos(r.head, 1))),
    state.selection.mainIndex,
  );

  dispatch(state.update({
    changes: changeSet,
    selection: mappedSelection,
    scrollIntoView: true,
    userEvent: direction === 'indent' ? 'input.indent' : 'delete.dedent',
    annotations: isolateHistory.of('full'),
  }));
  return true;
}

/** Indents list item(s) using valid CommonMark nesting depth and renumbers ordered lists atomically. */
export const indentListItem: StateCommand = (target) => applyListIndentOrOutdent(target, 'indent');

/** Outdents list item(s) one nesting level and renumbers remaining nested and sibling ordered items atomically. */
export const outdentListItem: StateCommand = (target) => applyListIndentOrOutdent(target, 'outdent');

/**
 * Handles Return on an empty checklist item lacking a trailing space (`- [ ]`,
 * `- [x]`, `  - [ ]`, `> - [ ]`), which `@codemirror/lang-markdown`'s built-in
 * regex treats as a bullet with text `"[ ]"` instead of an empty task item.
 */
function handleEmptyChecklistWithoutTrailingSpace(
  parsedState: EditorState,
  originState: EditorState,
  dispatch: (tr: Transaction) => void,
  line: Line,
  pos: number,
): boolean {
  const raw = line.text.replace(/\r$/, '');
  const { quotePrefix, rest } = splitQuotePrefix(raw);
  const match = /^([ \t]*)([-+*])([ \t]{1,4}\[[ xX]\])$/.exec(rest);
  if (!match || pos < line.from + quotePrefix.length + match[0].length) return false;

  const block = collectContiguousListBlock(parsedState, line.number, line.number);
  if (!block) return false;
  const current = block.items[block.targetItemIndices[0]!]!;
  const parent = current.origParent;

  if (parent) {
    const parentPrefix = `${parent.quotePrefix}${' '.repeat(parent.origIndentCols)}`;
    let marker = '';
    const changes: ChangeSpec[] = [];
    if (parent.kind === 'ordered' && parent.number !== undefined && parent.delimiter) {
      const nextNum = parent.number + 1;
      marker = `${nextNum}${parent.delimiter} `;
      // Renumber following contiguous siblings of `parent` in the same ordered run.
      let expected = nextNum;
      for (let i = current.index + 1; i < block.items.length; i++) {
        const sibling = block.items[i]!;
        if (sibling.origDepth < parent.origDepth) break;
        if (sibling.origParent !== parent.origParent) continue;
        if (sibling.kind !== 'ordered' || sibling.delimiter !== parent.delimiter) break;
        expected += 1;
        if (sibling.number !== expected && sibling.numberFrom !== undefined && sibling.numberTo !== undefined) {
          changes.push({ from: sibling.numberFrom, to: sibling.numberTo, insert: String(expected) });
        }
      }
    } else if (parent.kind === 'task') {
      marker = `${parent.marker} [ ] `;
    } else {
      marker = `${parent.marker} `;
    }
    const insert = `${parentPrefix}${marker}`;
    changes.unshift({ from: line.from, to: line.to, insert });
    dispatch(originState.update({
      changes,
      selection: EditorSelection.cursor(line.from + insert.length),
      scrollIntoView: true,
      userEvent: 'input',
    }));
    return true;
  }

  const clearFrom = line.from + quotePrefix.length;
  dispatch(originState.update({
    changes: { from: clearFrom, to: line.to, insert: '' },
    selection: EditorSelection.cursor(clearFrom),
    scrollIntoView: true,
    userEvent: 'input',
  }));
  return true;
}

/**
 * Ensures the Lezer syntax tree covers `upto` and materializes it into an
 * `EditorState` whose `syntaxTree(state)` reflects the finished tree.
 *
 * `ensureSyntaxTree` only mutates the internal `ParseContext` without updating
 * the immutable `LanguageState.tree` snapshot, so upstream `@codemirror/lang-markdown`
 * commands (which read `syntaxTree(state)` directly) miss newly parsed nodes
 * under heavy CPU load or past the 3000-char initial parse viewport unless the
 * tree is committed through an empty state update.
 */
function materializeSyntaxTree(state: EditorState, upto: number, timeout = 500): EditorState {
  const ensured = ensureSyntaxTree(state, upto, timeout);
  if (!ensured || ensured === syntaxTree(state)) return state;
  return state.update({}).state;
}

/**
 * Runs a `@codemirror/lang-markdown` command against `parsedState` and, when
 * `parsedState` was derived from `originState` to materialize a newer syntax
 * tree, rebases the resulting transaction onto `originState` so `EditorView`
 * accepts it without a `startState` mismatch.
 */
function runMarkdownCommand(
  originState: EditorState,
  parsedState: EditorState,
  dispatch: (tr: Transaction) => void,
  command: StateCommand,
  userEvent: string,
): boolean {
  if (parsedState === originState) {
    return command({ state: originState, dispatch });
  }
  let captured: Transaction | null = null;
  const handled = command({
    state: parsedState,
    dispatch: (tr) => { captured = tr; },
  });
  if (handled && captured) {
    const tx = captured as Transaction;
    dispatch(originState.update({
      changes: tx.changes,
      selection: tx.selection ?? undefined,
      scrollIntoView: tx.scrollIntoView,
      userEvent,
    }));
  }
  return handled;
}

/**
 * Shared Markdown Return command for Raw and Styled modes across Notes,
 * standalone Drive Markdown, and all standalone editors:
 * - Continues non-empty list items (incrementing ordered numbers, inserting
 *   unchecked `- [ ] ` for checklists) and blockquotes.
 * - On an empty list item, removes that level's marker on the same line
 *   (outdenting one level if nested, or clearing to plain text at top level —
 *   never inserting a blank line between `1.` and `2.`).
 * - Leaves YAML frontmatter and code blocks untouched so a normal newline runs.
 */
export const markdownReturn: StateCommand = ({ state, dispatch }) => {
  if (state.readOnly) return false;
  if (completionStatus(state) === 'active') return false;

  let maxRangeTo = 0;
  for (const range of state.selection.ranges) {
    if (!range.empty) return false;
    if (range.to > maxRangeTo) maxRangeTo = range.to;
  }
  const parsedState = materializeSyntaxTree(state, Math.min(state.doc.length, maxRangeTo + 1));

  for (const range of parsedState.selection.ranges) {
    const line = parsedState.doc.lineAt(range.from);
    if (isLineInExcludedBlock(parsedState, line)) return false;
  }

  if (parsedState.selection.ranges.length === 1) {
    const pos = parsedState.selection.main.head;
    const line = parsedState.doc.lineAt(pos);
    if (handleEmptyChecklistWithoutTrailingSpace(parsedState, state, dispatch, line, pos)) {
      return true;
    }

    // If the cursor is on an empty list item with trailing whitespace after the
    // caret (e.g. `1. |  ` or `- [ ] |  `), clear the trailing spaces too so
    // the cleared line is truly empty.
    const parsed = parseListLine(line);
    if (parsed && isEmptyListLine(parsed) && pos < line.to && /^[ \t]+$/.test(parsedState.sliceDoc(pos, line.to))) {
      const movedState = parsedState.update({ selection: EditorSelection.cursor(line.to) }).state;
      let captured: Transaction | null = null;
      const handled = baseContinueMarkup({
        state: movedState,
        dispatch: (tr) => { captured = tr; },
      });
      if (handled && captured) {
        const tx = captured as Transaction;
        dispatch(state.update({
          changes: tx.changes,
          selection: tx.selection ?? undefined,
          scrollIntoView: true,
          userEvent: 'input',
        }));
        return true;
      }
    }
  }

  return runMarkdownCommand(state, parsedState, dispatch, baseContinueMarkup, 'input');
};

const markdownBackspace: StateCommand = ({ state, dispatch }) => {
  if (state.readOnly) return false;
  let maxRangeTo = 0;
  for (const range of state.selection.ranges) {
    if (range.to > maxRangeTo) maxRangeTo = range.to;
  }
  const parsedState = materializeSyntaxTree(state, Math.min(state.doc.length, maxRangeTo + 1));
  return runMarkdownCommand(state, parsedState, dispatch, deleteMarkupBackward, 'delete');
};

/**
 * Unified Markdown keymap replacing `@codemirror/lang-markdown`'s default
 * keymap (`addKeymap: false`) across both Raw and Styled editors.
 */
export const markdownReturnKeymap: Extension = Prec.high(keymap.of([
  { key: 'Enter', run: markdownReturn },
  { key: 'Backspace', run: markdownBackspace },
]));

/**
 * List-aware `Tab` and `Shift+Tab` keymap enabled in Notes, standalone Drive
 * Markdown, and full-pane Scratchpad (omitted from Task dialogs and compact
 * Workbench Scratchpad).
 */
export const listIndentKeymap: Extension = Prec.high(keymap.of([
  { key: 'Tab', run: indentListItem, shift: outdentListItem },
]));
