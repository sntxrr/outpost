import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import { EditorSelection, Text, type EditorState, type TransactionSpec } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import type { SyntaxNode } from '@lezer/common';
import { frontmatterEnd } from './obsidian-syntax';

const excludedAncestors = new Set(['FencedCode', 'CodeBlock', 'Frontmatter', 'ObsidianComment']);

/**
 * Leading indentation + duplicate marker on the first pasted line.
 * When pasting onto a task line (`- [ ] |` / `- [x] |`), strip an incoming
 * task prefix (`- [ ] ` / `- [x] `) whole so we don't produce `- [ ] [ ] `.
 * When pasting onto a plain bullet/ordered line (`- |` / `1. |`), strip only
 * the list/Unicode marker so an incoming task keeps its `[ ] ` checkbox.
 */
const pastedTaskOrListPrefix = /^([ \t]*)(?:(?:[-*+]|\d{1,9}[.)])[ \t]+\[[ xX]\](?:[ \t]+|$)|[-*+][ \t]+|\d{1,9}[.)][ \t]+|[•◦▪–—][ \t\u00a0]+)/;
const pastedPlainListPrefix = /^([ \t]*)(?:[-*+][ \t]+|\d{1,9}[.)][ \t]+|[•◦▪–—][ \t\u00a0]+)/;

interface ListLineTarget {
  lineFrom: number;
  lineTo: number;
  indent: string;
  markerEnd: number;
  isTask: boolean;
}

function inExcludedNode(node: SyntaxNode | null): boolean {
  for (let current = node; current; current = current.parent) {
    if (excludedAncestors.has(current.name)) return true;
  }
  return false;
}

function listLineTarget(state: EditorState, pos: number): ListLineTarget | null {
  if (pos < frontmatterEnd(state)) return null;
  const line = state.doc.lineAt(pos);
  if (line.from < frontmatterEnd(state)) return null;
  const indent = /^[ \t]*/.exec(line.text)![0];
  const markerStart = line.from + indent.length;
  if (markerStart >= line.to) return null;

  const tree = ensureSyntaxTree(state, line.to, 50) ?? syntaxTree(state);
  if (inExcludedNode(tree.resolveInner(pos, -1))) return null;

  const node = tree.resolveInner(markerStart, 1);
  if (inExcludedNode(node)) return null;
  if (node.from !== markerStart || node.name !== 'ListMark') return null;

  const listItem = node.parent;
  const taskMarker = listItem?.getChild('Task')?.getChild('TaskMarker') ?? null;
  const isTask = Boolean(taskMarker && taskMarker.from >= line.from && taskMarker.to <= line.to);
  const listKind = listItem?.parent?.name ?? '';
  const isList = !listItem?.getChild('Task') && (listKind === 'BulletList' || listKind === 'OrderedList');
  if (!isTask && !isList) return null;

  const rawMarkerEnd = isTask ? taskMarker!.to : node.to;
  const spaces = /^[ \t]*/.exec(state.sliceDoc(rawMarkerEnd, line.to))![0].length;
  if (spaces === 0) return null;

  return {
    lineFrom: line.from,
    lineTo: line.to,
    indent,
    markerEnd: rawMarkerEnd + 1,
    isTask,
  };
}

function indentColumns(indent: string, tabSize: number): number {
  let cols = 0;
  for (const ch of indent) {
    cols += ch === '\t' ? tabSize - (cols % tabSize) : 1;
  }
  return cols;
}

function trimLeadingColumns(indent: string, dropCols: number, tabSize: number): string {
  if (dropCols <= 0) return indent;
  let cols = 0;
  for (let i = 0; i < indent.length; i++) {
    const ch = indent[i]!;
    cols += ch === '\t' ? tabSize - (cols % tabSize) : 1;
    if (cols >= dropCols) {
      return ' '.repeat(cols - dropCols) + indent.slice(i + 1);
    }
  }
  return '';
}

function trimTrailingColumns(indent: string, dropCols: number, tabSize: number): string {
  const targetCols = indentColumns(indent, tabSize) - dropCols;
  if (targetCols <= 0) return '';
  let cols = 0;
  let kept = '';
  for (const ch of indent) {
    const next = cols + (ch === '\t' ? tabSize - (cols % tabSize) : 1);
    if (next > targetCols) {
      return kept + ' '.repeat(targetCols - cols);
    }
    kept += ch;
    cols = next;
  }
  return kept;
}

function rebaseIndent(targetIndent: string, firstIndent: string, lineIndent: string, tabSize: number): string {
  if (lineIndent.startsWith(firstIndent)) {
    return targetIndent + lineIndent.slice(firstIndent.length);
  }
  const firstCols = indentColumns(firstIndent, tabSize);
  const lineCols = indentColumns(lineIndent, tabSize);
  if (lineCols >= firstCols) {
    return targetIndent + trimLeadingColumns(lineIndent, firstCols, tabSize);
  }
  return trimTrailingColumns(targetIndent, firstCols - lineCols, tabSize);
}

/**
 * When pasting plain text onto an empty list/task marker or over a selection
 * starting right after that marker, strip a duplicate leading list marker from
 * the first pasted line while preserving relative nesting on subsequent lines.
 * Returns null when the paste should proceed literally.
 */
export function transformListPaste(state: EditorState, text: string): Text | null {
  if (state.readOnly || state.selection.ranges.length !== 1) return null;
  const range = state.selection.main;
  const target = listLineTarget(state, range.from);
  if (!target || range.from !== target.markerEnd) return null;
  if (range.empty && state.sliceDoc(target.markerEnd, target.lineTo).trim() !== '') return null;

  const rawLines = text.split(/\r\n|\r|\n/);
  const firstLine = rawLines[0] ?? '';
  const prefixPattern = target.isTask ? pastedTaskOrListPrefix : pastedPlainListPrefix;
  const match = prefixPattern.exec(firstLine);
  if (!match) return null;

  const firstIndent = match[1]!;
  const firstRest = firstLine.slice(match[0].length);
  const tabSize = state.tabSize;

  const result: string[] = [firstRest];
  for (let i = 1; i < rawLines.length; i++) {
    const line = rawLines[i]!;
    if (/^[ \t]*$/.test(line)) {
      result.push('');
      continue;
    }
    const lineIndent = /^[ \t]*/.exec(line)![0];
    const body = line.slice(lineIndent.length);
    result.push(rebaseIndent(target.indent, firstIndent, lineIndent, tabSize) + body);
  }
  return Text.of(result);
}

export function handleListPaste(
  event: Pick<ClipboardEvent, 'defaultPrevented' | 'clipboardData' | 'preventDefault'>,
  view: { state: EditorState; dispatch(spec: TransactionSpec): void },
): boolean {
  if (event.defaultPrevented || view.state.readOnly) return false;
  const clipboard = event.clipboardData;
  if (!clipboard) return false;
  const text = clipboard.getData('text/plain');
  if (!text) return false;

  const insert = transformListPaste(view.state, text);
  if (!insert) return false;

  event.preventDefault();
  const range = view.state.selection.main;
  if (!range.empty || insert.length > 0) {
    view.dispatch({
      changes: { from: range.from, to: range.to, insert },
      selection: EditorSelection.cursor(range.from + insert.length),
      userEvent: 'input.paste',
      scrollIntoView: true,
    });
  }
  return true;
}

/**
 * Prevents double bullets/numbers/checkboxes when pasting bulleted text into
 * a list item in Styled mode. Raw mode intentionally omits this extension so
 * raw Markdown pastes remain literal per ADR-0012.
 */
export const listPaste = EditorView.domEventHandlers({
  paste(event, view) {
    return handleListPaste(event, view);
  },
});
