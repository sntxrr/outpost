import { isolateHistory, redo, undo } from '@codemirror/commands';
import { ensureSyntaxTree, syntaxTree, syntaxTreeAvailable } from '@codemirror/language';
import {
  Annotation,
  EditorSelection,
  EditorState as State,
  Facet,
  Prec,
  StateEffect,
  StateField,
  Text,
  type ChangeDesc,
  type EditorState,
  type Extension,
  type Range,
  type Transaction,
  type TransactionSpec,
} from '@codemirror/state';
import { Decoration, EditorView, keymap, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import { itemLinkHostAdapter } from './item-links';
import { frontmatterEnd } from './obsidian-syntax';
import { TableCellItemLinkPicker } from './table-cell-item-link';
import { renderTableCellPreview, type TableCellPreviewHandlers } from './table-cell-markdown';
import {
  alignmentToCssTextAlign,
  appendTableRow,
  deleteTableColumn,
  deleteTableRow,
  getCellMarkdownOffset,
  getTableCellText,
  getTableColumnAlignment,
  insertTableColumnLeft,
  insertTableColumnRight,
  insertTableRowAbove,
  insertTableRowBelow,
  parseGfmTable,
  sanitizeTableCellText,
  serializeGfmTableLines,
  setTableColumnAlignment,
  tableColumnCount,
  tableRowCount,
  updateTableCell,
  type TableAlignment,
  type TableModel,
} from './table-model';
import { parseTaskWikilinkRef, wikilinkHostAdapter } from './wikilink-editor';
import './table-editor.css';

/**
 * Facet indicating that the interactive Styled Table Editor is active for this
 * editor surface. `idleWidgets` checks this so Notes, Drive Markdown, and
 * Scratchpad use the interactive editor while Task descriptions keep the
 * read-only `TableWidget`.
 */
export const interactiveTableEditorEnabled = Facet.define<boolean, boolean>({
  combine: (values) => values.some(Boolean),
});

/**
 * Optional Facet wired by NoteMarkdownEditor so pressing `Mod-e` inside an
 * active table cell flushes edits, maps selection to the active cell, and
 * toggles Styled/Raw mode cleanly.
 */
export const tableToggleModeFacet = Facet.define<() => void, (() => void) | undefined>({
  combine: (values) => values[0],
});

/**
 * Optional Facet wired by standalone Markdown surfaces (Scratchpad, Workbench)
 * so `[[wikilinks]]` inside unfocused table cells resolve and navigate via that
 * surface's wikilink handler without circular imports.
 */
export type TableWikilinkHandler = (target: string, label: string) => Promise<void> | void;

export const tableWikilinkHandler = Facet.define<TableWikilinkHandler, TableWikilinkHandler | undefined>({
  combine: (values) => values[0],
});

export type TableStructureAction =
  | 'insert-row-above'
  | 'insert-row-below'
  | 'delete-row'
  | 'insert-col-left'
  | 'insert-col-right'
  | 'delete-col'
  | 'align-left'
  | 'align-center'
  | 'align-right'
  | 'delete-table';

export interface TableEditMeta {
  readonly tableID: number;
  readonly kind: 'cell-input' | 'cell-commit' | 'row-append' | 'structure';
  readonly row?: number;
  readonly col?: number;
}

export const tableEditAnnotation = Annotation.define<TableEditMeta>();

export interface TableFocusRequest {
  readonly tableID?: number;
  readonly tablePos?: number;
  readonly row: number;
  readonly col: number;
  readonly caret?: 'start' | 'end' | 'all';
}

export const focusTableCellEffect = StateEffect.define<TableFocusRequest>();

export interface TableEntry {
  readonly id: number;
  readonly from: number;
  readonly to: number;
  readonly source: string;
  readonly model: TableModel;
}

export interface TableEditorFieldState {
  readonly tables: readonly TableEntry[];
  readonly decorations: DecorationSet;
  readonly nextID: number;
}

interface CaretInfo {
  start: number;
  end: number;
  length: number;
  collapsed: boolean;
}

export type TableKeyAction =
  | { type: 'move'; row: number; col: number; caret: 'start' | 'end' }
  | { type: 'append-row'; col: number }
  | { type: 'exit'; direction: 'before' | 'after' }
  | { type: 'noop' }
  | null;

export interface TableKeyInput {
  key: string;
  shiftKey: boolean;
  row: number;
  col: number;
  rows: number;
  cols: number;
  readOnly: boolean;
  caret: CaretInfo | null;
}

/**
 * Pure keyboard navigation decision for table cells (`Tab`, `Shift+Tab`,
 * `Enter`, `Shift+Enter`, `Escape`, `ArrowUp/Down/Left/Right`).
 * Returns `null` when the key should be handled natively by the cell editor.
 */
export function resolveTableKeyAction(input: TableKeyInput): TableKeyAction {
  const { key, shiftKey, row, col, rows, cols, readOnly, caret } = input;

  if (key === 'Tab') {
    if (shiftKey) {
      if (col > 0) return { type: 'move', row, col: col - 1, caret: 'end' };
      if (row > 0) return { type: 'move', row: row - 1, col: cols - 1, caret: 'end' };
      return { type: 'exit', direction: 'before' };
    }
    if (col + 1 < cols) return { type: 'move', row, col: col + 1, caret: 'end' };
    if (row + 1 < rows) return { type: 'move', row: row + 1, col: 0, caret: 'end' };
    return readOnly ? { type: 'exit', direction: 'after' } : { type: 'append-row', col: 0 };
  }

  if (key === 'Enter') {
    if (shiftKey) {
      return row > 0 ? { type: 'move', row: row - 1, col, caret: 'end' } : { type: 'noop' };
    }
    if (row + 1 < rows) return { type: 'move', row: row + 1, col, caret: 'end' };
    return readOnly ? { type: 'noop' } : { type: 'append-row', col };
  }

  if (key === 'Escape' && !shiftKey) {
    return { type: 'exit', direction: 'after' };
  }

  if (key === 'ArrowUp' && !shiftKey) {
    return row > 0
      ? { type: 'move', row: row - 1, col, caret: 'end' }
      : { type: 'exit', direction: 'before' };
  }

  if (key === 'ArrowDown' && !shiftKey) {
    return row + 1 < rows
      ? { type: 'move', row: row + 1, col, caret: 'end' }
      : { type: 'exit', direction: 'after' };
  }

  if (key === 'ArrowLeft' && !shiftKey) {
    if (caret && caret.collapsed && caret.start === 0) {
      if (col > 0) return { type: 'move', row, col: col - 1, caret: 'end' };
      if (row > 0) return { type: 'move', row: row - 1, col: cols - 1, caret: 'end' };
    }
    return null;
  }

  if (key === 'ArrowRight' && !shiftKey) {
    if (caret && caret.collapsed && caret.end === caret.length) {
      if (col + 1 < cols) return { type: 'move', row, col: col + 1, caret: 'start' };
      if (row + 1 < rows) return { type: 'move', row: row + 1, col: 0, caret: 'start' };
    }
    return null;
  }

  return null;
}

export type TableCellInlineFormat = 'bold' | 'italic' | 'link';

export interface TableCellFormatResult {
  readonly text: string;
  readonly selectionStart: number;
  readonly selectionEnd: number;
}

function countTrailingChar(text: string, ch: string): number {
  let count = 0;
  for (let i = text.length - 1; i >= 0 && text[i] === ch; i--) count++;
  return count;
}

function countLeadingChar(text: string, ch: string): number {
  let count = 0;
  for (let i = 0; i < text.length && text[i] === ch; i++) count++;
  return count;
}

/**
 * Pure Markdown inline-format transform for a Styled Table Editor cell's text
 * and DOM selection (`bold`, `italic`, `link`). Sanitizes any raw newlines so
 * pipe-table rows are never split, toggles surrounding `**` / `*` marks cleanly,
 * and selects `https://` for inserted links.
 */
export function applyInlineFormatToCellText(
  rawText: string,
  rawStart: number,
  rawEnd: number,
  kind: TableCellInlineFormat,
): TableCellFormatResult {
  const cleanText = sanitizeTableCellText(rawText);
  const start = Math.max(0, Math.min(rawStart, cleanText.length));
  const end = Math.max(start, Math.min(rawEnd, cleanText.length));
  const before = cleanText.slice(0, start);
  const selected = cleanText.slice(start, end);
  const after = cleanText.slice(end);

  if (kind === 'link') {
    const label = selected.length > 0 ? selected : 'link text';
    const address = 'https://';
    const insert = `[${label}](${address})`;
    const urlStart = start + label.length + 3;
    return {
      text: before + insert + after,
      selectionStart: urlStart,
      selectionEnd: urlStart + address.length,
    };
  }

  const marker = kind === 'bold' ? '**' : '*';
  const markerLen = marker.length;

  const isSurrounded = kind === 'bold'
    ? before.endsWith('**') && after.startsWith('**')
    : countTrailingChar(before, '*') % 2 === 1 && countLeadingChar(after, '*') % 2 === 1;

  if (start === end) {
    if (isSurrounded) {
      return {
        text: before.slice(0, -markerLen) + after.slice(markerLen),
        selectionStart: start - markerLen,
        selectionEnd: start - markerLen,
      };
    }
    return {
      text: before + marker + marker + after,
      selectionStart: start + markerLen,
      selectionEnd: start + markerLen,
    };
  }

  const isSelfWrapped = kind === 'bold'
    ? selected.startsWith('**') && selected.endsWith('**') && selected.length >= 4
    : selected.startsWith('*') && selected.endsWith('*') && selected.length >= 2
      && !(selected.startsWith('**') && selected.endsWith('**') && selected.length >= 4);

  if (isSelfWrapped) {
    const inner = selected.slice(markerLen, -markerLen);
    return {
      text: before + inner + after,
      selectionStart: start,
      selectionEnd: start + inner.length,
    };
  }

  if (isSurrounded) {
    return {
      text: before.slice(0, -markerLen) + selected + after.slice(markerLen),
      selectionStart: start - markerLen,
      selectionEnd: end - markerLen,
    };
  }

  return {
    text: before + marker + selected + marker + after,
    selectionStart: start + markerLen,
    selectionEnd: end + markerLen,
  };
}

/** Builds a CodeMirror TransactionSpec for updating a single table cell. */
export function buildCellEditTransactionSpec(
  state: EditorState,
  entry: TableEntry,
  row: number,
  col: number,
  rawText: string,
  options: { isolateBefore?: boolean; isolateFull?: boolean; kind?: 'cell-input' | 'cell-commit' } = {},
): TransactionSpec | null {
  if (state.readOnly) return null;
  const nextModel = updateTableCell(entry.model, row, col, rawText);
  if (nextModel === entry.model) return null;

  const oldInternal = state.doc.sliceString(entry.from, entry.to, '\n');
  const newInternal = serializeGfmTableLines(nextModel).join('\n');
  const change = computeMinimalTableChange(oldInternal, newInternal, entry.from);
  if (!change) return null;

  const relOffset = getCellMarkdownOffset(nextModel, row, col, 1);
  return {
    changes: change,
    selection: EditorSelection.cursor(entry.from + relOffset),
    annotations: [
      tableEditAnnotation.of({
        tableID: entry.id,
        kind: options.kind ?? 'cell-input',
        row,
        col,
      }),
      ...(options.isolateFull
        ? [isolateHistory.of('full')]
        : options.isolateBefore
          ? [isolateHistory.of('before')]
          : []),
    ],
    userEvent: 'input.type.table',
  };
}

/** Builds an atomic CodeMirror TransactionSpec for appending a new empty body row. */
export function buildAppendRowTransactionSpec(
  state: EditorState,
  entry: TableEntry,
  targetCol = 0,
): { spec: TransactionSpec; newRowIndex: number } | null {
  if (state.readOnly) return null;
  const nextModel = appendTableRow(entry.model);
  const newRowIndex = tableRowCount(nextModel) - 1;
  const oldInternal = state.doc.sliceString(entry.from, entry.to, '\n');
  const newInternal = serializeGfmTableLines(nextModel).join('\n');
  const change = computeMinimalTableChange(oldInternal, newInternal, entry.from);
  if (!change) return null;

  const relOffset = getCellMarkdownOffset(nextModel, newRowIndex, targetCol, 1);
  return {
    newRowIndex,
    spec: {
      changes: change,
      selection: EditorSelection.cursor(entry.from + relOffset),
      annotations: [
        tableEditAnnotation.of({
          tableID: entry.id,
          kind: 'row-append',
          row: newRowIndex,
          col: targetCol,
        }),
        isolateHistory.of('full'),
      ],
      userEvent: 'input.table',
    },
  };
}

export interface TableStructureResult {
  readonly spec: TransactionSpec;
  readonly targetRow: number;
  readonly targetCol: number;
}

function buildTableStructureTransactionSpec(
  state: EditorState,
  entry: TableEntry,
  nextModel: TableModel,
  desiredRow: number,
  desiredCol: number,
): TableStructureResult | null {
  if (state.readOnly || nextModel === entry.model) return null;
  const oldInternal = state.doc.sliceString(entry.from, entry.to, '\n');
  const newInternal = serializeGfmTableLines(nextModel).join('\n');
  const change = computeMinimalTableChange(oldInternal, newInternal, entry.from);
  if (!change) return null;

  const targetRow = Math.max(0, Math.min(desiredRow, tableRowCount(nextModel) - 1));
  const targetCol = Math.max(0, Math.min(desiredCol, tableColumnCount(nextModel) - 1));
  const relOffset = getCellMarkdownOffset(nextModel, targetRow, targetCol, 1);
  return {
    targetRow,
    targetCol,
    spec: {
      changes: change,
      selection: EditorSelection.cursor(entry.from + relOffset),
      annotations: [
        tableEditAnnotation.of({
          tableID: entry.id,
          kind: 'structure',
          row: targetRow,
          col: targetCol,
        }),
        isolateHistory.of('full'),
      ],
      userEvent: 'input.table',
    },
  };
}

/** Builds an atomic TransactionSpec to insert an empty body row above `row` (`row >= 1`). */
export function buildInsertRowAboveTransactionSpec(
  state: EditorState,
  entry: TableEntry,
  row: number,
  col: number,
): TableStructureResult | null {
  return buildTableStructureTransactionSpec(state, entry, insertTableRowAbove(entry.model, row), row, col);
}

/** Builds an atomic TransactionSpec to insert an empty body row below `row` (`row >= 0`). */
export function buildInsertRowBelowTransactionSpec(
  state: EditorState,
  entry: TableEntry,
  row: number,
  col: number,
): TableStructureResult | null {
  return buildTableStructureTransactionSpec(state, entry, insertTableRowBelow(entry.model, row), row + 1, col);
}

/** Builds an atomic TransactionSpec to delete body row `row` (`row >= 1`). */
export function buildDeleteRowTransactionSpec(
  state: EditorState,
  entry: TableEntry,
  row: number,
  col: number,
): TableStructureResult | null {
  const nextModel = deleteTableRow(entry.model, row);
  return buildTableStructureTransactionSpec(
    state,
    entry,
    nextModel,
    Math.min(row, tableRowCount(nextModel) - 1),
    col,
  );
}

/** Builds an atomic TransactionSpec to insert an empty column to the left of `col`. */
export function buildInsertColumnLeftTransactionSpec(
  state: EditorState,
  entry: TableEntry,
  row: number,
  col: number,
): TableStructureResult | null {
  return buildTableStructureTransactionSpec(state, entry, insertTableColumnLeft(entry.model, col), row, col);
}

/** Builds an atomic TransactionSpec to insert an empty column to the right of `col`. */
export function buildInsertColumnRightTransactionSpec(
  state: EditorState,
  entry: TableEntry,
  row: number,
  col: number,
): TableStructureResult | null {
  return buildTableStructureTransactionSpec(state, entry, insertTableColumnRight(entry.model, col), row, col + 1);
}

/** Builds an atomic TransactionSpec to delete column `col` (only when `columnCount > 1`). */
export function buildDeleteColumnTransactionSpec(
  state: EditorState,
  entry: TableEntry,
  row: number,
  col: number,
): TableStructureResult | null {
  const nextModel = deleteTableColumn(entry.model, col);
  return buildTableStructureTransactionSpec(
    state,
    entry,
    nextModel,
    row,
    Math.min(col, tableColumnCount(nextModel) - 1),
  );
}

/** Builds an atomic TransactionSpec to update column `col`'s alignment in the delimiter row. */
export function buildSetColumnAlignmentTransactionSpec(
  state: EditorState,
  entry: TableEntry,
  row: number,
  col: number,
  alignment: TableAlignment,
): TableStructureResult | null {
  return buildTableStructureTransactionSpec(
    state,
    entry,
    setTableColumnAlignment(entry.model, col, alignment),
    row,
    col,
  );
}

/**
 * Builds an atomic TransactionSpec to delete an entire table cleanly without
 * leaving excessive blank lines or touching concealed YAML frontmatter,
 * placing the CodeMirror cursor back in surrounding prose.
 */
export function buildDeleteTableTransactionSpec(
  state: EditorState,
  tableFrom: number,
  tableTo: number,
): TransactionSpec | null {
  if (state.readOnly) return null;
  const { doc } = state;
  const minPos = frontmatterEnd(state);
  const startLine = doc.lineAt(tableFrom);
  const endLine = doc.lineAt(tableTo);
  const hasLineBefore = startLine.number > 1 && doc.line(startLine.number - 1).from >= minPos;
  const hasLineAfter = endLine.number < doc.lines;
  const prevLineBlank = hasLineBefore && doc.line(startLine.number - 1).text.trim() === '';
  const nextLineBlank = hasLineAfter && doc.line(endLine.number + 1).text.trim() === '';

  let deleteFrom = tableFrom;
  let deleteTo = tableTo;

  if (prevLineBlank && nextLineBlank) {
    // Collapse double-blank surrounding separators down to one blank line.
    const nextBlank = doc.line(endLine.number + 1);
    deleteTo = nextBlank.to < doc.length ? nextBlank.to + 1 : nextBlank.to;
  } else if (!hasLineBefore && nextLineBlank && endLine.number + 1 < doc.lines) {
    // Table was at document/body start followed by blank line + prose: remove the leading separator too.
    deleteTo = doc.line(endLine.number + 1).to + 1;
  } else if (hasLineAfter) {
    deleteTo = endLine.to + 1;
  } else if (prevLineBlank && startLine.number > 2 && doc.line(startLine.number - 2).from >= minPos) {
    // Table was at EOF preceded by blank line + prose: leave clean prose without trailing blank line.
    deleteFrom = doc.line(startLine.number - 2).to;
  } else if (hasLineBefore) {
    deleteFrom = doc.line(startLine.number - 1).to;
  }

  deleteFrom = Math.max(minPos, deleteFrom);
  const nextLength = doc.length - (deleteTo - deleteFrom);
  const cursorPos = Math.max(minPos, Math.min(deleteFrom, nextLength));

  return {
    changes: { from: deleteFrom, to: deleteTo },
    selection: EditorSelection.cursor(cursorPos),
    annotations: isolateHistory.of('full'),
    scrollIntoView: true,
    userEvent: 'delete.table',
  };
}

/**
 * Builds the CodeMirror TransactionSpec for exiting a table into surrounding
 * prose (`'before'` or `'after'`). When exiting `'before'` at the top of a
 * document (or immediately after frontmatter with no preceding line) or exiting
 * `'after'` at the end of the document (in a writable editor), inserts a blank
 * separator line so new prose starts as a Paragraph instead of corrupting or
 * being absorbed into the GFM table.
 */
export function buildExitTableTransactionSpec(
  state: EditorState,
  tableFrom: number,
  tableTo: number,
  direction: 'before' | 'after',
): TransactionSpec {
  if (direction === 'before') {
    const startLine = state.doc.lineAt(tableFrom);
    const minPos = frontmatterEnd(state);
    if (startLine.number > 1) {
      const prevLine = state.doc.line(startLine.number - 1);
      if (prevLine.from >= minPos) {
        return {
          selection: EditorSelection.cursor(prevLine.to),
          scrollIntoView: true,
          userEvent: 'select',
        };
      }
    }
    if (!state.readOnly) {
      const insert = Text.of(['', '', '']);
      return {
        changes: { from: tableFrom, insert },
        selection: EditorSelection.cursor(tableFrom),
        annotations: isolateHistory.of('full'),
        scrollIntoView: true,
        userEvent: 'input',
      };
    }
    return {
      selection: EditorSelection.cursor(tableFrom),
      scrollIntoView: true,
      userEvent: 'select',
    };
  }

  const endLine = state.doc.lineAt(tableTo);
  if (endLine.number === state.doc.lines) {
    if (!state.readOnly) {
      const insert = Text.of(['', '', '']);
      return {
        changes: { from: endLine.to, insert },
        selection: EditorSelection.cursor(endLine.to + insert.length),
        annotations: isolateHistory.of('full'),
        scrollIntoView: true,
        userEvent: 'input',
      };
    }
    return {
      selection: EditorSelection.cursor(state.doc.length),
      scrollIntoView: true,
      userEvent: 'select',
    };
  }

  const nextLine = state.doc.line(endLine.number + 1);
  if (endLine.number + 1 === state.doc.lines && nextLine.text.trim() === '') {
    if (!state.readOnly) {
      const insert = Text.of(['', '']);
      return {
        changes: { from: state.doc.length, insert },
        selection: EditorSelection.cursor(state.doc.length + insert.length),
        annotations: isolateHistory.of('full'),
        scrollIntoView: true,
        userEvent: 'input',
      };
    }
    return {
      selection: EditorSelection.cursor(state.doc.length),
      scrollIntoView: true,
      userEvent: 'select',
    };
  }

  const targetPos = nextLine.text.trim() === '' && endLine.number + 2 <= state.doc.lines
    ? state.doc.line(endLine.number + 2).from
    : nextLine.from;
  return {
    selection: EditorSelection.cursor(targetPos),
    scrollIntoView: true,
    userEvent: 'select',
  };
}

function isMacPlatform(doc: Document): boolean {
  const nav = doc.defaultView?.navigator;
  if (!nav) return false;
  return /Mac|iPhone|iPad|iPod/i.test(nav.platform || nav.userAgent);
}

function isPrimaryMod(event: KeyboardEvent, doc: Document): boolean {
  return isMacPlatform(doc)
    ? event.metaKey && !event.ctrlKey
    : event.ctrlKey && !event.metaKey;
}

function setCellEditableAttribute(el: HTMLElement, readOnly: boolean): void {
  if (readOnly) {
    el.removeAttribute('contenteditable');
    return;
  }
  el.setAttribute('contenteditable', 'plaintext-only');
  // Fallback for test/non-Chromium environments that ignore `plaintext-only`.
  if (el.getAttribute('contenteditable') !== 'plaintext-only') {
    el.setAttribute('contenteditable', 'true');
  }
}

function getCellCaretInfo(el: HTMLElement): CaretInfo | null {
  const doc = el.ownerDocument;
  const sel = doc.defaultView?.getSelection();
  if (!sel || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  if (!el.contains(range.startContainer) || !el.contains(range.endContainer)) return null;

  const length = (el.textContent ?? '').length;
  const preStart = doc.createRange();
  preStart.selectNodeContents(el);
  preStart.setEnd(range.startContainer, range.startOffset);
  const start = preStart.toString().length;
  if (range.collapsed) {
    return { start, end: start, length, collapsed: true };
  }
  const preEnd = doc.createRange();
  preEnd.selectNodeContents(el);
  preEnd.setEnd(range.endContainer, range.endOffset);
  const end = preEnd.toString().length;
  return { start, end, length, collapsed: false };
}

function placeCellCaret(el: HTMLElement, position: 'start' | 'end' | 'all' | number): void {
  const doc = el.ownerDocument;
  const sel = doc.defaultView?.getSelection();
  if (!sel) return;
  const range = doc.createRange();
  const text = el.textContent ?? '';

  if (position === 'all') {
    range.selectNodeContents(el);
    sel.removeAllRanges();
    sel.addRange(range);
    return;
  }

  if (text.length === 0) {
    range.setStart(el, 0);
    range.collapse(true);
    sel.removeAllRanges();
    sel.addRange(range);
    return;
  }

  const targetOffset = position === 'start'
    ? 0
    : position === 'end'
      ? text.length
      : Math.max(0, Math.min(position, text.length));

  const walker = doc.createTreeWalker(el, 4 /* NodeFilter.SHOW_TEXT */);
  let remaining = targetOffset;
  let node = walker.nextNode();
  while (node) {
    const len = node.textContent?.length ?? 0;
    if (remaining <= len) {
      range.setStart(node, remaining);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
      return;
    }
    remaining -= len;
    node = walker.nextNode();
  }

  range.selectNodeContents(el);
  range.collapse(false);
  sel.removeAllRanges();
  sel.addRange(range);
}

function resolveCellTextPosition(el: HTMLElement, offset: number): { node: Node; offset: number } | null {
  const doc = el.ownerDocument;
  const walker = doc.createTreeWalker(el, 4 /* NodeFilter.SHOW_TEXT */);
  let remaining = Math.max(0, offset);
  let node = walker.nextNode();
  let lastText: Node | null = null;
  while (node) {
    lastText = node;
    const len = node.textContent?.length ?? 0;
    if (remaining <= len) {
      return { node, offset: remaining };
    }
    remaining -= len;
    node = walker.nextNode();
  }
  if (lastText) {
    return { node: lastText, offset: lastText.textContent?.length ?? 0 };
  }
  return null;
}

function setCellSelectionRange(el: HTMLElement, start: number, end: number): void {
  if (start === end) {
    placeCellCaret(el, start);
    return;
  }
  const doc = el.ownerDocument;
  const sel = doc.defaultView?.getSelection();
  if (!sel) return;
  const textLen = (el.textContent ?? '').length;
  const clampedStart = Math.max(0, Math.min(start, textLen));
  const clampedEnd = Math.max(clampedStart, Math.min(end, textLen));
  const startPos = resolveCellTextPosition(el, clampedStart);
  const endPos = resolveCellTextPosition(el, clampedEnd);
  if (!startPos || !endPos) {
    placeCellCaret(el, clampedEnd);
    return;
  }
  const range = doc.createRange();
  range.setStart(startPos.node, startPos.offset);
  range.setEnd(endPos.node, endPos.offset);
  sel.removeAllRanges();
  sel.addRange(range);
}

function insertPlainTextAtSelection(el: HTMLElement, text: string): void {
  const doc = el.ownerDocument;
  const sel = doc.defaultView?.getSelection();
  if (!sel || sel.rangeCount === 0) {
    el.textContent = (el.textContent ?? '') + text;
    placeCellCaret(el, 'end');
    return;
  }
  const range = sel.getRangeAt(0);
  if (!el.contains(range.startContainer) || !el.contains(range.endContainer)) {
    el.textContent = (el.textContent ?? '') + text;
    placeCellCaret(el, 'end');
    return;
  }
  const before = getCellCaretInfo(el);
  const nextCaret = (before?.start ?? 0) + text.length;
  range.deleteContents();
  const textNode = doc.createTextNode(text);
  range.insertNode(textNode);
  el.normalize();
  placeCellCaret(el, nextCaret);
}

function computeMinimalTableChange(
  oldInternal: string,
  newInternal: string,
  baseFrom: number,
): { from: number; to: number; insert: Text } | null {
  if (oldInternal === newInternal) return null;
  let prefix = 0;
  const maxPrefix = Math.min(oldInternal.length, newInternal.length);
  while (prefix < maxPrefix && oldInternal.charCodeAt(prefix) === newInternal.charCodeAt(prefix)) {
    prefix++;
  }
  let suffix = 0;
  const maxSuffix = Math.min(oldInternal.length - prefix, newInternal.length - prefix);
  while (
    suffix < maxSuffix
    && oldInternal.charCodeAt(oldInternal.length - 1 - suffix)
      === newInternal.charCodeAt(newInternal.length - 1 - suffix)
  ) {
    suffix++;
  }
  const insertStr = newInternal.slice(prefix, newInternal.length - suffix);
  return {
    from: baseFrom + prefix,
    to: baseFrom + oldInternal.length - suffix,
    insert: Text.of(insertStr.split('\n')),
  };
}

function readCellCoords(el: HTMLElement): { row: number; col: number } | null {
  const row = Number(el.dataset.row);
  const col = Number(el.dataset.col);
  if (!Number.isInteger(row) || !Number.isInteger(col) || row < 0 || col < 0) return null;
  return { row, col };
}

function findCellEditor(target: EventTarget | null, tableEl: HTMLTableElement): HTMLElement | null {
  if (!(target instanceof HTMLElement)) return null;
  const editor = target.closest<HTMLElement>('.cm-table-cell-editor');
  return editor && tableEl.contains(editor) ? editor : null;
}

const domControllers = new WeakMap<HTMLElement, TableDOMController>();
const viewControllers = new WeakMap<EditorView, Set<TableDOMController>>();
type ActiveTableCellListener = (view: EditorView, active: boolean) => void;
const activeTableCellListeners = new Set<ActiveTableCellListener>();
const activeTableCellState = new WeakMap<EditorView, boolean>();

function registerController(view: EditorView, controller: TableDOMController): void {
  let set = viewControllers.get(view);
  if (!set) {
    set = new Set();
    viewControllers.set(view, set);
  }
  set.add(controller);
}

function unregisterController(view: EditorView, controller: TableDOMController): void {
  viewControllers.get(view)?.delete(controller);
}

function notifyActiveTableCell(view: EditorView): void {
  const next = hasActiveTableCell(view);
  if (activeTableCellState.get(view) === next) return;
  activeTableCellState.set(view, next);
  for (const listener of activeTableCellListeners) {
    listener(view, next);
  }
}

/**
 * Returns `true` while a Styled Table Editor cell in `view` is actively being
 * edited (focused cell editor in an editable table).
 */
export function hasActiveTableCell(view: EditorView | null | undefined): boolean {
  if (!view) return false;
  const controllers = viewControllers.get(view);
  if (!controllers) return false;
  const active = view.root.activeElement;
  for (const controller of controllers) {
    if (controller.hasActiveCell(active)) {
      return true;
    }
  }
  return false;
}

/**
 * Subscribes to active Styled Table Editor cell transitions across views so
 * `FormatBar` updates immediately when focus enters or leaves a table cell.
 */
export function subscribeActiveTableCell(listener: ActiveTableCellListener): () => void {
  activeTableCellListeners.add(listener);
  return () => {
    activeTableCellListeners.delete(listener);
  };
}

/**
 * Returns `true` when `state` has the interactive Styled Table Editor enabled
 * and any selection range overlaps an interactive table block (so raw
 * CodeMirror block/trigger commands must not mutate its pipe syntax).
 */
export function isSelectionInInteractiveTable(state: EditorState | null | undefined): boolean {
  if (!state || !state.facet(interactiveTableEditorEnabled)) return false;
  const tables = state.field(tableEditorField, false)?.tables;
  if (!tables || tables.length === 0) return false;
  return state.selection.ranges.some((range) =>
    tables.some((table) => range.from <= table.to && range.to >= table.from),
  );
}

/**
 * Returns `true` when `pos` falls inside an interactive Styled Table Editor
 * block (`table.from <= pos <= table.to`).
 */
export function isPosInInteractiveTable(state: EditorState, pos: number): boolean {
  if (!state.facet(interactiveTableEditorEnabled)) return false;
  const tables = state.field(tableEditorField, false)?.tables;
  if (!tables || tables.length === 0) return false;
  return tables.some((table) => pos >= table.from && pos <= table.to);
}

/**
 * Applies Markdown inline formatting (`bold`, `italic`, or `link`) directly to
 * the active Styled Table Editor cell's DOM selection, keeping focus in that
 * cell and committing cleanly to CodeMirror in a single Undo step.
 */
export function applyInlineFormatToActiveTableCell(
  view: EditorView,
  kind: TableCellInlineFormat,
): boolean {
  const controllers = viewControllers.get(view);
  if (!controllers) return false;
  const active = view.root.activeElement;
  for (const controller of controllers) {
    if (controller.hasActiveCell(active)) {
      return controller.applyInlineFormat(kind);
    }
  }
  return false;
}

export interface ActiveTableCellTarget {
  readonly tableID: number;
  readonly row: number;
  readonly col: number;
  readonly caretStart: number;
  readonly caretEnd: number;
}

/**
 * Snapshots the currently focused Styled Table Editor cell and its DOM
 * selection offsets before a toolbar menu (such as the compact Insert menu)
 * moves focus out of the cell.
 */
export function captureActiveTableCellTarget(view: EditorView | null): ActiveTableCellTarget | null {
  if (!view) return null;
  const controllers = viewControllers.get(view);
  if (!controllers) return null;
  const active = view.root.activeElement;
  for (const controller of controllers) {
    if (controller.hasActiveCell(active)) {
      return controller.captureActiveCellTarget();
    }
  }
  return null;
}

/**
 * Triggers `@` Item Link autocomplete directly inside the active Styled Table
 * Editor cell (invoked by the Formatting Bar `@` button). When `fallbackTarget`
 * is provided (captured right before opening a compact overflow menu that
 * moved focus away from the cell), focus and selection are restored to that
 * cell first.
 */
export function openItemLinkInActiveTableCell(
  view: EditorView,
  fallbackTarget?: ActiveTableCellTarget | null,
): boolean {
  const controllers = viewControllers.get(view);
  if (!controllers) return false;
  const active = view.root.activeElement;
  for (const controller of controllers) {
    if (controller.hasActiveCell(active)) {
      return controller.openItemLinkTrigger();
    }
  }
  if (fallbackTarget) {
    for (const controller of controllers) {
      if (controller.matchesTableID(fallbackTarget.tableID)) {
        return controller.openItemLinkAtTarget(fallbackTarget);
      }
    }
  }
  return false;
}

/**
 * Inserts literal text (for example a UTF-8 emoji from the Formatting Bar
 * picker) at the active Styled Table Editor cell's selection, restoring focus
 * and selection when a toolbar popover temporarily took focus.
 */
export function insertTextInActiveTableCell(
  view: EditorView,
  text: string,
  fallbackTarget?: ActiveTableCellTarget | null,
): boolean {
  const controllers = viewControllers.get(view);
  if (!controllers) return false;
  const active = view.root.activeElement;
  for (const controller of controllers) {
    if (controller.hasActiveCell(active)) {
      return controller.insertTextAtActiveCell(text);
    }
  }
  if (fallbackTarget) {
    for (const controller of controllers) {
      if (controller.matchesTableID(fallbackTarget.tableID)) {
        return controller.insertTextAtTarget(text, fallbackTarget);
      }
    }
  }
  return false;
}

/**
 * Flushes any active inline table cell edit and aligns CodeMirror's selection
 * to that cell's Markdown offset (used before switching Styled -> Raw mode or
 * explicit save flushes). Returns `true` when focus was inside a table cell.
 */
export function flushActiveTableEditor(view: EditorView): boolean {
  const controllers = viewControllers.get(view);
  if (!controllers) return false;
  const active = view.root.activeElement;
  for (const controller of controllers) {
    if (controller.isActive(active)) {
      controller.flushAndSyncSelection();
      return true;
    }
  }
  return false;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

type ControlIconDef = readonly [tag: 'path' | 'rect' | 'line', attrs: Readonly<Record<string, string>>];

const CONTROL_ICONS: Record<TableStructureAction, readonly ControlIconDef[]> = {
  'insert-row-above': [
    ['rect', { x: '3', y: '13', width: '18', height: '7', rx: '1.5' }],
    ['path', { d: 'M12 4v6' }],
    ['path', { d: 'M9 7h6' }],
  ],
  'insert-row-below': [
    ['rect', { x: '3', y: '4', width: '18', height: '7', rx: '1.5' }],
    ['path', { d: 'M12 14v6' }],
    ['path', { d: 'M9 17h6' }],
  ],
  'delete-row': [
    ['rect', { x: '3', y: '5', width: '18', height: '14', rx: '1.5' }],
    ['path', { d: 'M3 10h18' }],
    ['path', { d: 'M9 15h6' }],
  ],
  'insert-col-left': [
    ['rect', { x: '13', y: '3', width: '7', height: '18', rx: '1.5' }],
    ['path', { d: 'M4 12h6' }],
    ['path', { d: 'M7 9v6' }],
  ],
  'insert-col-right': [
    ['rect', { x: '4', y: '3', width: '7', height: '18', rx: '1.5' }],
    ['path', { d: 'M14 12h6' }],
    ['path', { d: 'M17 9v6' }],
  ],
  'delete-col': [
    ['rect', { x: '5', y: '3', width: '14', height: '18', rx: '1.5' }],
    ['path', { d: 'M10 3v18' }],
    ['path', { d: 'M13.5 12h3.5' }],
  ],
  'align-left': [
    ['path', { d: 'M21 6H3' }],
    ['path', { d: 'M15 12H3' }],
    ['path', { d: 'M17 18H3' }],
  ],
  'align-center': [
    ['path', { d: 'M21 6H3' }],
    ['path', { d: 'M17 12H7' }],
    ['path', { d: 'M19 18H5' }],
  ],
  'align-right': [
    ['path', { d: 'M21 6H3' }],
    ['path', { d: 'M21 12H9' }],
    ['path', { d: 'M21 18H7' }],
  ],
  'delete-table': [
    ['path', { d: 'M3 6h18' }],
    ['path', { d: 'M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6' }],
    ['path', { d: 'M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2' }],
    ['line', { x1: '10', y1: '11', x2: '10', y2: '17' }],
    ['line', { x1: '14', y1: '11', x2: '14', y2: '17' }],
  ],
};

function createControlIcon(doc: Document, action: TableStructureAction): SVGElement | HTMLElement {
  const createSVG = typeof doc.createElementNS === 'function'
    ? (tag: string) => doc.createElementNS(SVG_NS, tag)
    : (tag: string) => doc.createElement(tag);
  const svg = createSVG('svg');
  svg.setAttribute('class', 'cm-table-control-icon');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  for (const [tag, attrs] of CONTROL_ICONS[action]) {
    const child = createSVG(tag);
    for (const [name, value] of Object.entries(attrs)) {
      child.setAttribute(name, value);
    }
    svg.append(child);
  }
  return svg;
}

interface ControlButtonSpec {
  action: TableStructureAction;
  label: string;
  toggle?: boolean;
  danger?: boolean;
}

const CONTROL_GROUPS: ReadonlyArray<{ label: string; buttons: readonly ControlButtonSpec[] }> = [
  {
    label: 'Row',
    buttons: [
      { action: 'insert-row-above', label: 'Insert row above' },
      { action: 'insert-row-below', label: 'Insert row below' },
      { action: 'delete-row', label: 'Delete row' },
    ],
  },
  {
    label: 'Column',
    buttons: [
      { action: 'insert-col-left', label: 'Insert column left' },
      { action: 'insert-col-right', label: 'Insert column right' },
      { action: 'delete-col', label: 'Delete column' },
    ],
  },
  {
    label: 'Column alignment',
    buttons: [
      { action: 'align-left', label: 'Align column left', toggle: true },
      { action: 'align-center', label: 'Align column center', toggle: true },
      { action: 'align-right', label: 'Align column right', toggle: true },
    ],
  },
  {
    label: 'Table',
    buttons: [
      { action: 'delete-table', label: 'Delete table', danger: true },
    ],
  },
];

function installLocalToolbarNavigation(toolbar: HTMLElement): () => void {
  const getButtons = () =>
    Array.from(toolbar.querySelectorAll<HTMLButtonElement>('button:not([hidden])'));

  const syncStops = () => {
    const buttons = getButtons();
    const active = buttons.find((button) => button.tabIndex === 0) ?? buttons[0];
    for (const button of buttons) {
      button.tabIndex = button === active ? 0 : -1;
    }
  };
  syncStops();

  const onFocusIn = (event: FocusEvent) => {
    const buttons = getButtons();
    const target = event.target;
    if (!(target instanceof HTMLButtonElement) || !buttons.includes(target)) return;
    for (const button of buttons) {
      button.tabIndex = button === target ? 0 : -1;
    }
  };

  const onKeyDown = (event: KeyboardEvent) => {
    const buttons = getButtons();
    const current = buttons.indexOf(event.target as HTMLButtonElement);
    if (current < 0 || buttons.length === 0) return;
    const rtl = getComputedStyle(toolbar).direction === 'rtl';
    let next: number;
    switch (event.key) {
      case 'Home': next = 0; break;
      case 'End': next = buttons.length - 1; break;
      case 'ArrowRight': next = current + (rtl ? -1 : 1); break;
      case 'ArrowLeft': next = current + (rtl ? 1 : -1); break;
      default: return;
    }
    event.preventDefault();
    buttons[(next + buttons.length) % buttons.length]?.focus();
  };

  toolbar.addEventListener('focusin', onFocusIn);
  toolbar.addEventListener('keydown', onKeyDown);
  return () => {
    toolbar.removeEventListener('focusin', onFocusIn);
    toolbar.removeEventListener('keydown', onKeyDown);
  };
}

class TableDOMController {
  readonly dom: HTMLDivElement;
  readonly scrollEl: HTMLDivElement;
  readonly tableEl: HTMLTableElement;
  readonly theadEl: HTMLTableSectionElement;
  readonly tbodyEl: HTMLTableSectionElement;

  tableID: number;
  from: number;
  to: number;
  source: string;
  model: TableModel;
  readOnly: boolean;
  wikilinksActive: boolean;
  itemLinksActive: boolean;

  private controlsEl: HTMLDivElement | null = null;
  private controlButtons = new Map<TableStructureAction, HTMLButtonElement>();
  private cleanupToolbarNav: (() => void) | null = null;
  private readonly itemLinkPicker: TableCellItemLinkPicker;

  private editingCell: { row: number; col: number } | null = null;
  private selectedCell: { row: number; col: number } = { row: 0, col: 0 };
  private isTableActive = false;
  private hasEditedSinceFocus = false;
  private isComposing = false;
  private committingCell: { row: number; col: number } | null = null;

  constructor(readonly view: EditorView, widget: TableEditorWidget) {
    this.tableID = widget.tableID;
    this.from = widget.from;
    this.to = widget.to;
    this.source = widget.source;
    this.model = widget.model;
    this.readOnly = widget.readOnly;
    this.wikilinksActive = widget.wikilinksActive;
    this.itemLinksActive = widget.itemLinksActive;

    const doc = view.dom.ownerDocument;
    this.dom = doc.createElement('div');
    this.dom.className = 'cm-table-editor';
    this.dom.dataset.testid = 'styled-table-editor';
    this.dom.dataset.tableId = String(widget.tableID);
    this.dom.dataset.active = 'false';

    this.scrollEl = doc.createElement('div');
    this.scrollEl.className = 'cm-table-editor-scroll';
    this.scrollEl.setAttribute('role', 'region');

    this.tableEl = doc.createElement('table');
    this.tableEl.className = 'cm-table-editor-table';
    this.theadEl = this.tableEl.createTHead();
    this.tbodyEl = this.tableEl.createTBody();

    this.scrollEl.append(this.tableEl);
    this.dom.append(this.scrollEl);

    this.reconcileControls();
    this.itemLinkPicker = new TableCellItemLinkPicker({
      view: this.view,
      isReadOnly: () => this.readOnly,
      getActiveCell: () => {
        const coords = this.getFocusedCellCoords() ?? this.editingCell;
        if (!coords) return null;
        const element = this.getCellEditorElement(coords.row, coords.col);
        return element ? { row: coords.row, col: coords.col, element } : null;
      },
      getCellCaret: (element) => {
        const info = getCellCaretInfo(element);
        return info ? { start: info.start, end: info.end, collapsed: info.collapsed } : null;
      },
      replaceCellRange: (row, col, from, to, insert, expectedTrigger) => {
        this.replaceCellTextRange(row, col, from, to, insert, expectedTrigger);
      },
    });
    this.attachEvents();
    this.renderTable(true);
    this.syncControlStates();

    domControllers.set(this.dom, this);
    registerController(view, this);
  }

  isActive(activeElement: Element | null): boolean {
    return Boolean(
      this.editingCell
      || this.isTableActive
      || (activeElement instanceof HTMLElement && this.dom.contains(activeElement)),
    );
  }

  hasActiveCell(activeElement: Element | null): boolean {
    if (this.readOnly || this.view.state.readOnly) return false;
    if (this.editingCell) return true;
    return activeElement instanceof HTMLElement
      && this.tableEl.contains(activeElement)
      && activeElement.classList.contains('cm-table-cell-editor');
  }

  applyInlineFormat(kind: TableCellInlineFormat): boolean {
    if (this.readOnly || this.view.state.readOnly) return false;
    const coords = this.getFocusedCellCoords() ?? this.editingCell;
    if (!coords) return false;
    const editor = this.getCellEditorElement(coords.row, coords.col);
    if (!editor) return false;
    if (this.editingCell?.row !== coords.row || this.editingCell?.col !== coords.col) {
      this.enterCellEditMode(coords.row, coords.col);
    }

    const rawText = editor.textContent ?? '';
    const caret = getCellCaretInfo(editor);
    const start = caret ? caret.start : rawText.length;
    const end = caret ? caret.end : rawText.length;
    const result = applyInlineFormatToCellText(rawText, start, end, kind);

    this.isComposing = false;
    editor.textContent = result.text;
    if (this.view.root.activeElement !== editor) {
      editor.focus({ preventScroll: true });
    }
    setCellSelectionRange(editor, result.selectionStart, result.selectionEnd);
    this.commitCellEdit(coords.row, coords.col, result.text, true, {
      isolateFull: true,
      preserveDomSelection: true,
    });
    return true;
  }

  matchesTableID(tableID: number): boolean {
    return this.tableID === tableID;
  }

  captureActiveCellTarget(): ActiveTableCellTarget | null {
    if (this.readOnly || this.view.state.readOnly) return null;
    const coords = this.getFocusedCellCoords() ?? this.editingCell;
    if (!coords) return null;
    const editor = this.getCellEditorElement(coords.row, coords.col);
    if (!editor) return null;
    const textLen = (editor.textContent ?? '').length;
    const caret = getCellCaretInfo(editor) ?? { start: textLen, end: textLen, collapsed: true };
    return {
      tableID: this.tableID,
      row: coords.row,
      col: coords.col,
      caretStart: caret.start,
      caretEnd: caret.end,
    };
  }

  openItemLinkAtTarget(target: ActiveTableCellTarget): boolean {
    if (this.readOnly || this.view.state.readOnly) return false;
    const maxRow = tableRowCount(this.model) - 1;
    const maxCol = tableColumnCount(this.model) - 1;
    if (maxRow < 0 || maxCol < 0) return false;
    const row = Math.max(0, Math.min(target.row, maxRow));
    const col = Math.max(0, Math.min(target.col, maxCol));
    const editor = this.getCellEditorElement(row, col);
    if (!editor) return false;

    this.enterCellEditMode(row, col);
    editor.focus({ preventScroll: true });
    const textLen = (editor.textContent ?? '').length;
    const start = Math.max(0, Math.min(target.caretStart, textLen));
    const end = Math.max(start, Math.min(target.caretEnd, textLen));
    setCellSelectionRange(editor, start, end);
    this.syncSelectionToCell(row, col);
    return this.itemLinkPicker.insertTriggerAtActiveCell();
  }

  openItemLinkTrigger(): boolean {
    if (this.readOnly || this.view.state.readOnly) return false;
    const coords = this.getFocusedCellCoords() ?? this.editingCell;
    if (!coords) return false;
    if (this.editingCell?.row !== coords.row || this.editingCell?.col !== coords.col) {
      this.enterCellEditMode(coords.row, coords.col);
    }
    return this.itemLinkPicker.insertTriggerAtActiveCell();
  }

  insertTextAtActiveCell(text: string): boolean {
    const target = this.captureActiveCellTarget();
    if (!target) return false;
    return this.insertTextAtTarget(text, target);
  }

  insertTextAtTarget(text: string, target: ActiveTableCellTarget): boolean {
    if (this.readOnly || this.view.state.readOnly) return false;
    const maxRow = tableRowCount(this.model) - 1;
    const maxCol = tableColumnCount(this.model) - 1;
    if (maxRow < 0 || maxCol < 0) return false;
    const row = Math.max(0, Math.min(target.row, maxRow));
    const col = Math.max(0, Math.min(target.col, maxCol));
    const editor = this.getCellEditorElement(row, col);
    if (!editor) return false;

    this.enterCellEditMode(row, col);
    editor.focus({ preventScroll: true });
    const current = editor.textContent ?? '';
    const start = Math.max(0, Math.min(target.caretStart, current.length));
    const end = Math.max(start, Math.min(target.caretEnd, current.length));
    const expected = current.slice(start, end);
    this.replaceCellTextRange(row, col, start, end, text, expected);
    this.syncSelectionToCell(row, col);
    return true;
  }

  private replaceCellTextRange(
    row: number,
    col: number,
    from: number,
    to: number,
    insert: string,
    expectedTrigger: string,
  ): void {
    if (this.readOnly || this.view.state.readOnly) return;
    const editor = this.getCellEditorElement(row, col);
    if (!editor) return;

    const current = editor.textContent ?? '';
    const clampedFrom = Math.max(0, Math.min(from, current.length));
    const clampedTo = Math.max(clampedFrom, Math.min(to, current.length));
    if (current.slice(clampedFrom, clampedTo) !== expectedTrigger) return;

    const cleanInsert = sanitizeTableCellText(insert);
    const nextText = current.slice(0, clampedFrom) + cleanInsert + current.slice(clampedTo);
    const nextCaret = clampedFrom + cleanInsert.length;

    this.isComposing = false;
    editor.textContent = nextText;
    if (this.editingCell?.row === row && this.editingCell?.col === col) {
      if (this.view.root.activeElement !== editor) {
        editor.focus({ preventScroll: true });
      }
      placeCellCaret(editor, nextCaret);
    }
    this.commitCellEdit(row, col, nextText, true, {
      isolateFull: true,
      preserveDomSelection: true,
    });
  }

  destroy(): void {
    this.itemLinkPicker.destroy();
    const active = this.view.root.activeElement;
    const hadFocus = active instanceof HTMLElement && this.dom.contains(active);
    this.cleanupToolbarNav?.();
    this.cleanupToolbarNav = null;
    this.editingCell = null;
    this.isTableActive = false;
    this.committingCell = null;
    domControllers.delete(this.dom);
    unregisterController(this.view, this);
    notifyActiveTableCell(this.view);

    if (hadFocus && this.view.dom.isConnected) {
      queueMicrotask(() => {
        if (this.view.dom.isConnected && !this.view.hasFocus) {
          const currentActive = this.view.root.activeElement;
          if (!currentActive || currentActive === this.view.dom.ownerDocument.body || !this.view.dom.contains(currentActive)) {
            this.view.focus();
          }
        }
      });
    }
  }

  syncFromWidget(widget: TableEditorWidget): void {
    const scopesChanged = this.wikilinksActive !== widget.wikilinksActive
      || this.itemLinksActive !== widget.itemLinksActive;

    // Fast path: when prose changed above the table, only `from`/`to` shifted.
    if (this.source === widget.source && this.readOnly === widget.readOnly && !scopesChanged) {
      this.tableID = widget.tableID;
      this.from = widget.from;
      this.to = widget.to;
      this.model = widget.model;
      this.dom.dataset.tableId = String(widget.tableID);
      this.updateControlsPlacement();
      return;
    }

    const previousFocused = this.getFocusedCellCoords();
    const prevCaret = previousFocused
      ? getCellCaretInfo(this.getCellEditorElement(previousFocused.row, previousFocused.col)!)
      : null;

    this.tableID = widget.tableID;
    this.from = widget.from;
    this.to = widget.to;
    this.source = widget.source;
    this.model = widget.model;
    this.readOnly = widget.readOnly;
    this.wikilinksActive = widget.wikilinksActive;
    this.itemLinksActive = widget.itemLinksActive;
    this.dom.dataset.tableId = String(widget.tableID);

    const maxRow = Math.max(0, tableRowCount(this.model) - 1);
    const maxCol = Math.max(0, tableColumnCount(this.model) - 1);
    this.selectedCell = {
      row: Math.max(0, Math.min(this.selectedCell.row, maxRow)),
      col: Math.max(0, Math.min(this.selectedCell.col, maxCol)),
    };
    if (this.readOnly) {
      this.editingCell = null;
      this.setTableActive(false);
      notifyActiveTableCell(this.view);
    }

    const activeCellEl = previousFocused
      ? this.getCellEditorElement(previousFocused.row, previousFocused.col)
      : null;
    const prevActiveDomText = activeCellEl ? (activeCellEl.textContent ?? '') : null;

    this.reconcileControls();
    this.renderTable(scopesChanged);
    this.syncControlStates();

    if (previousFocused) {
      if (this.readOnly) {
        this.editingCell = null;
      } else if (previousFocused.row > maxRow || previousFocused.col > maxCol) {
        const nextRow = Math.max(0, Math.min(previousFocused.row, maxRow));
        const nextCol = Math.max(0, Math.min(previousFocused.col, maxCol));
        this.focusCell(nextRow, nextCol, 'end');
      } else {
        const isLocalCommit = this.committingCell?.row === previousFocused.row
          && this.committingCell?.col === previousFocused.col;
        if (!isLocalCommit) {
          const cellEl = this.getCellEditorElement(previousFocused.row, previousFocused.col);
          if (cellEl && (cellEl.textContent ?? '') !== prevActiveDomText) {
            const active = this.view.root.activeElement;
            if (active !== cellEl) {
              cellEl.focus({ preventScroll: true });
            }
            const nextLen = (cellEl.textContent ?? '').length;
            const offset = prevCaret ? Math.min(prevCaret.end, nextLen) : nextLen;
            placeCellCaret(cellEl, offset);
          }
        }
      }
    }
  }

  focusCell(row: number, col: number, caret: 'start' | 'end' | 'all' | number = 'end'): boolean {
    const maxRow = tableRowCount(this.model) - 1;
    const maxCol = tableColumnCount(this.model) - 1;
    if (maxRow < 0 || maxCol < 0) return false;
    if (this.readOnly) return false;
    const targetRow = Math.max(0, Math.min(row, maxRow));
    const targetCol = Math.max(0, Math.min(col, maxCol));
    const cellEl = this.getCellEditorElement(targetRow, targetCol);
    if (!cellEl) return false;

    this.enterCellEditMode(targetRow, targetCol);
    cellEl.focus();
    placeCellCaret(cellEl, caret);
    this.hasEditedSinceFocus = false;
    this.syncSelectionToCell(targetRow, targetCol);
    return true;
  }

  flushAndSyncSelection(): void {
    const coords = this.getFocusedCellCoords() ?? this.editingCell ?? this.selectedCell;
    if (!coords) return;

    const cellEl = this.getCellEditorElement(coords.row, coords.col);
    if (cellEl && !this.readOnly && this.editingCell?.row === coords.row && this.editingCell?.col === coords.col) {
      this.isComposing = false;
      this.commitCellEdit(coords.row, coords.col, cellEl.textContent ?? '', true);
    }

    this.syncSelectionToCell(coords.row, coords.col);
  }

  private syncSelectionToCell(row: number, col: number): void {
    if (this.readOnly) return;
    const latest = this.findCurrentEntry();
    if (!latest) return;
    const clampedRow = Math.max(0, Math.min(row, tableRowCount(latest.model) - 1));
    const clampedCol = Math.max(0, Math.min(col, tableColumnCount(latest.model) - 1));
    const relOffset = getCellMarkdownOffset(latest.model, clampedRow, clampedCol, 1);
    const targetPos = Math.max(latest.from, Math.min(latest.from + relOffset, this.view.state.doc.length));
    const main = this.view.state.selection.main;
    if (!main.empty || main.head !== targetPos) {
      this.view.dispatch({
        selection: EditorSelection.cursor(targetPos),
        userEvent: 'select',
      });
    }
  }

  private setTableActive(active: boolean): void {
    const next = active && !this.readOnly;
    if (next) {
      this.updateControlsPlacement();
    }
    if (this.isTableActive === next) return;
    this.isTableActive = next;
    this.dom.dataset.active = next ? 'true' : 'false';
    this.syncActiveCellHighlights();
  }

  private updateControlsPlacement(): void {
    const currentEntry = this.findCurrentEntry();
    const markdownStart = frontmatterEnd(this.view.state);
    if (currentEntry !== null && currentEntry.from <= markdownStart) {
      this.dom.dataset.controlsPlacement = 'below';
      return;
    }
    if (this.dom.isConnected && this.view.scrollDOM.isConnected) {
      const tableRect = this.dom.getBoundingClientRect();
      const scrollRect = this.view.scrollDOM.getBoundingClientRect();
      if (scrollRect.height > 0 && tableRect.height > 0 && tableRect.top - scrollRect.top < 36) {
        this.dom.dataset.controlsPlacement = 'below';
        return;
      }
    }
    this.dom.dataset.controlsPlacement = 'above';
  }

  private syncActiveCellHighlights(): void {
    const highlightRow = this.isTableActive ? this.selectedCell.row : -1;
    const highlightCol = this.isTableActive ? this.selectedCell.col : -1;
    const allRows: HTMLTableRowElement[] = [];
    if (this.theadEl.rows[0]) allRows.push(this.theadEl.rows[0]);
    for (let i = 0; i < this.tbodyEl.rows.length; i++) {
      allRows.push(this.tbodyEl.rows[i]!);
    }
    allRows.forEach((tr, rowIndex) => {
      if (rowIndex === highlightRow) {
        tr.dataset.activeRow = 'true';
      } else {
        delete tr.dataset.activeRow;
      }
      for (let col = 0; col < tr.cells.length; col++) {
        const cell = tr.cells[col] as HTMLElement;
        if (col === highlightCol) {
          cell.dataset.activeCol = 'true';
        } else {
          delete cell.dataset.activeCol;
        }
      }
    });
  }

  private getCellPreviewHandlers(): TableCellPreviewHandlers {
    const itemAdapter = this.view.state.facet(itemLinkHostAdapter);
    const wikiAdapter = this.view.state.facet(wikilinkHostAdapter);
    const customWiki = this.view.state.facet(tableWikilinkHandler);

    const openItemLink = itemAdapter
      ? (parsed: Parameters<typeof itemAdapter.open>[0], label: string) => itemAdapter.open(parsed, label)
      : undefined;

    let openWikilink: TableCellPreviewHandlers['openWikilink'];
    if (customWiki) {
      openWikilink = customWiki;
    } else if (wikiAdapter) {
      openWikilink = async (target) => {
        const taskRef = wikiAdapter.enableTaskLinks ? parseTaskWikilinkRef(target) : null;
        if (taskRef && wikiAdapter.resolveTask) {
          try {
            const task = await wikiAdapter.resolveTask(taskRef);
            if (task) wikiAdapter.openTask?.(task.ref);
          } catch {
            // Ignore unresolvable task wikilink in table cells.
          }
          return;
        }
        try {
          const data = await wikiAdapter.resolveNote(target);
          const allowDownloads = wikiAdapter.allowNonNoteDownloads ?? Boolean(wikiAdapter.downloadHref);
          if (data?.target) {
            if (data.target.in_note_folder) {
              wikiAdapter.announce?.('');
              wikiAdapter.openNote(data.target.id, data.heading_line);
              return;
            }
            if (allowDownloads && wikiAdapter.downloadHref) {
              const link = this.dom.ownerDocument.createElement('a');
              link.href = wikiAdapter.downloadHref(data.target.id);
              link.download = data.target.name;
              link.click();
              return;
            }
          }
          if (data?.creatable && wikiAdapter.canCreate && wikiAdapter.createNote && !this.readOnly) {
            wikiAdapter.announce?.('');
            try {
              const created = await wikiAdapter.createNote(target);
              if (this.dom.isConnected) wikiAdapter.openNote(created.id);
            } catch (error) {
              const isConflict = wikiAdapter.isConflictError
                ?? ((err: unknown) => typeof err === 'object' && err !== null && (err as { status?: unknown }).status === 409);
              if (isConflict(error)) {
                const latest = await (wikiAdapter.refetchNote
                  ? wikiAdapter.refetchNote(target)
                  : wikiAdapter.resolveNote(target).catch(() => undefined));
                if (latest?.target && this.dom.isConnected) {
                  wikiAdapter.openNote(latest.target.id, latest.heading_line);
                  return;
                }
              }
              if (this.dom.isConnected) {
                const formatError = wikiAdapter.formatError
                  ?? ((err: unknown, fallback: string) =>
                    typeof err === 'object' && err !== null && typeof (err as { message?: unknown }).message === 'string' && (err as { message: string }).message
                      ? (err as { message: string }).message
                      : fallback);
                wikiAdapter.announce?.(formatError(error, 'Could not create the linked Note.'));
              }
            }
            return;
          }
          if (data?.status === 'ambiguous') {
            wikiAdapter.announce?.('Multiple Notes match. Edit the link to use a folder path.');
          } else {
            wikiAdapter.announce?.('Note unavailable');
          }
        } catch {
          wikiAdapter.announce?.('Could not resolve this link');
        }
      };
    }

    return { openItemLink, openWikilink };
  }

  private renderCellPreviewElement(editor: HTMLElement, row: number, col: number): void {
    const expectedText = getTableCellText(this.model, row, col);
    const formatted = renderTableCellPreview(editor, expectedText, this.getCellPreviewHandlers());
    editor.dataset.formatted = formatted ? 'true' : 'false';
    editor.dataset.previewText = expectedText;
  }

  private enterCellEditMode(row: number, col: number): void {
    if (this.readOnly) return;
    if (this.editingCell && (this.editingCell.row !== row || this.editingCell.col !== col)) {
      this.exitCellEditMode(this.editingCell.row, this.editingCell.col, false);
    }
    const editor = this.getCellEditorElement(row, col);
    if (!editor) return;

    const rawText = getTableCellText(this.model, row, col);
    const alreadyPlainText = editor.dataset.formatted !== 'true'
      && editor.childElementCount === 0
      && (editor.textContent ?? '') === rawText;

    setCellEditableAttribute(editor, false);
    editor.dataset.editing = 'true';
    if (!alreadyPlainText) {
      editor.textContent = rawText;
      editor.dataset.formatted = 'false';
    }
    delete editor.dataset.previewText;

    this.editingCell = { row, col };
    this.selectedCell = { row, col };
    this.setTableActive(true);
    this.syncActiveCellHighlights();
    this.syncControlStates();
    notifyActiveTableCell(this.view);
  }

  private exitCellEditMode(row: number, col: number, commit: boolean): void {
    const editor = this.getCellEditorElement(row, col);
    if (commit && editor && !this.readOnly && this.editingCell?.row === row && this.editingCell?.col === col) {
      this.isComposing = false;
      this.commitCellEdit(row, col, editor.textContent ?? '', true);
    }
    if (this.editingCell?.row === row && this.editingCell?.col === col) {
      this.editingCell = null;
    }
    if (editor) {
      editor.removeAttribute('contenteditable');
      editor.dataset.editing = 'false';
      if (this.readOnly) {
        editor.removeAttribute('tabindex');
      } else {
        editor.tabIndex = 0;
      }
      this.renderCellPreviewElement(editor, row, col);
    }
    notifyActiveTableCell(this.view);
  }

  private reconcileControls(): void {
    if (this.readOnly) {
      if (this.controlsEl) {
        this.cleanupToolbarNav?.();
        this.cleanupToolbarNav = null;
        this.controlsEl.remove();
        this.controlsEl = null;
        this.controlButtons.clear();
      }
      return;
    }

    if (this.controlsEl) return;

    const doc = this.dom.ownerDocument;
    const bar = doc.createElement('div');
    bar.className = 'cm-table-controls';
    bar.setAttribute('role', 'toolbar');
    bar.setAttribute('aria-label', 'Table controls');
    bar.setAttribute('focusgroup', 'toolbar wrap');
    bar.dataset.testid = 'table-controls';

    CONTROL_GROUPS.forEach((group, groupIndex) => {
      if (groupIndex > 0) {
        const sep = doc.createElement('span');
        sep.className = 'cm-table-controls-separator';
        sep.setAttribute('role', 'separator');
        sep.setAttribute('aria-orientation', 'vertical');
        bar.append(sep);
      }
      const groupEl = doc.createElement('div');
      groupEl.className = 'cm-table-controls-group';
      groupEl.setAttribute('role', 'group');
      groupEl.setAttribute('aria-label', group.label);

      for (const spec of group.buttons) {
        const button = doc.createElement('button');
        button.type = 'button';
        button.className = spec.danger
          ? 'cm-table-control-button cm-table-control-danger'
          : 'cm-table-control-button';
        button.dataset.tableAction = spec.action;
        button.setAttribute('aria-label', spec.label);
        button.title = spec.label;
        if (spec.toggle) {
          button.setAttribute('aria-pressed', 'false');
        }
        button.append(createControlIcon(doc, spec.action));
        groupEl.append(button);
        this.controlButtons.set(spec.action, button);
      }
      bar.append(groupEl);
    });

    bar.addEventListener('mousedown', (event) => {
      if (event.button === 0 && event.target instanceof HTMLElement && event.target.closest('button')) {
        event.preventDefault();
      }
    });

    bar.addEventListener('click', (event) => {
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      const button = target.closest<HTMLButtonElement>('button[data-table-action]');
      if (!button || !bar.contains(button)) return;
      event.preventDefault();
      event.stopPropagation();
      if (button.getAttribute('aria-disabled') === 'true') return;
      const action = button.dataset.tableAction as TableStructureAction | undefined;
      if (!action) return;
      const triggeredFromToolbarFocus = this.view.root.activeElement === button;
      this.runStructuralAction(action, triggeredFromToolbarFocus);
    });

    bar.addEventListener('keydown', (event) => {
      const doc = this.dom.ownerDocument;
      const mod = isPrimaryMod(event, doc);
      const lowerKey = event.key.toLowerCase();
      if (mod && !event.altKey && lowerKey === 'z') {
        event.preventDefault();
        event.stopPropagation();
        if (event.shiftKey) {
          this.runRedo();
        } else {
          this.runUndo();
        }
        return;
      }
      if (!isMacPlatform(doc) && event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey && lowerKey === 'y') {
        event.preventDefault();
        event.stopPropagation();
        this.runRedo();
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        this.focusCell(this.selectedCell.row, this.selectedCell.col, 'end');
      }
    });

    if (!('focusGroup' in bar)) {
      this.cleanupToolbarNav = installLocalToolbarNavigation(bar);
    }

    this.controlsEl = bar;
    this.dom.insertBefore(bar, this.scrollEl);
  }

  private syncControlStates(): void {
    if (!this.controlsEl || this.readOnly) return;

    const rows = tableRowCount(this.model);
    const cols = tableColumnCount(this.model);
    const row = Math.max(0, Math.min(this.selectedCell.row, rows - 1));
    const col = Math.max(0, Math.min(this.selectedCell.col, cols - 1));
    const isHeaderRow = row === 0;
    const canDeleteCol = cols > 1;
    const alignment = getTableColumnAlignment(this.model, col);

    const setDisabled = (action: TableStructureAction, disabled: boolean) => {
      const btn = this.controlButtons.get(action);
      if (!btn) return;
      if (disabled) {
        btn.setAttribute('aria-disabled', 'true');
      } else {
        btn.removeAttribute('aria-disabled');
      }
    };

    setDisabled('insert-row-above', isHeaderRow);
    setDisabled('delete-row', isHeaderRow);
    setDisabled('delete-col', !canDeleteCol);

    const alignLeftBtn = this.controlButtons.get('align-left');
    const alignCenterBtn = this.controlButtons.get('align-center');
    const alignRightBtn = this.controlButtons.get('align-right');
    alignLeftBtn?.setAttribute('aria-pressed', alignment === 'left' ? 'true' : 'false');
    alignCenterBtn?.setAttribute('aria-pressed', alignment === 'center' ? 'true' : 'false');
    alignRightBtn?.setAttribute('aria-pressed', alignment === 'right' ? 'true' : 'false');
  }

  private focusControls(): boolean {
    if (this.readOnly || !this.controlsEl) return false;
    this.flushActiveCellDraft();
    const button = this.controlsEl.querySelector<HTMLButtonElement>('button[tabindex="0"]')
      ?? this.controlsEl.querySelector<HTMLButtonElement>('button');
    if (!button) return false;
    this.setTableActive(true);
    this.syncControlStates();
    button.focus();
    return true;
  }

  private flushActiveCellDraft(): void {
    if (this.readOnly || !this.editingCell) return;
    const { row, col } = this.editingCell;
    const editor = this.getCellEditorElement(row, col);
    if (!editor) return;
    this.isComposing = false;
    this.commitCellEdit(row, col, editor.textContent ?? '', true);
  }

  private runStructuralAction(action: TableStructureAction, triggeredFromToolbarFocus: boolean): void {
    if (this.readOnly || this.view.state.readOnly) return;
    this.itemLinkPicker.close();

    // Flush any uncommitted draft in the active cell so structural edits never drop user typing.
    this.flushActiveCellDraft();

    const latest = this.findCurrentEntry() ?? {
      id: this.tableID,
      from: this.from,
      to: this.to,
      source: this.source,
      model: this.model,
    };

    if (action === 'delete-table') {
      const spec = buildDeleteTableTransactionSpec(this.view.state, latest.from, latest.to);
      if (!spec) return;
      this.editingCell = null;
      this.isTableActive = false;
      this.hasEditedSinceFocus = false;
      notifyActiveTableCell(this.view);
      this.view.dispatch(spec);
      this.view.focus();
      return;
    }

    const row = Math.max(0, Math.min(this.selectedCell.row, tableRowCount(latest.model) - 1));
    const col = Math.max(0, Math.min(this.selectedCell.col, tableColumnCount(latest.model) - 1));

    let result: TableStructureResult | null = null;
    let focusCaret: 'start' | 'end' = 'start';
    let isAlignmentAction = false;

    switch (action) {
      case 'insert-row-above':
        result = buildInsertRowAboveTransactionSpec(this.view.state, latest, row, col);
        focusCaret = 'start';
        break;
      case 'insert-row-below':
        result = buildInsertRowBelowTransactionSpec(this.view.state, latest, row, col);
        focusCaret = 'start';
        break;
      case 'delete-row':
        result = buildDeleteRowTransactionSpec(this.view.state, latest, row, col);
        focusCaret = 'end';
        break;
      case 'insert-col-left':
        result = buildInsertColumnLeftTransactionSpec(this.view.state, latest, row, col);
        focusCaret = 'start';
        break;
      case 'insert-col-right':
        result = buildInsertColumnRightTransactionSpec(this.view.state, latest, row, col);
        focusCaret = 'start';
        break;
      case 'delete-col':
        result = buildDeleteColumnTransactionSpec(this.view.state, latest, row, col);
        focusCaret = 'end';
        break;
      case 'align-left': {
        const current = getTableColumnAlignment(latest.model, col);
        result = buildSetColumnAlignmentTransactionSpec(
          this.view.state,
          latest,
          row,
          col,
          current === 'left' ? 'none' : 'left',
        );
        isAlignmentAction = true;
        break;
      }
      case 'align-center': {
        const current = getTableColumnAlignment(latest.model, col);
        result = buildSetColumnAlignmentTransactionSpec(
          this.view.state,
          latest,
          row,
          col,
          current === 'center' ? 'none' : 'center',
        );
        isAlignmentAction = true;
        break;
      }
      case 'align-right': {
        const current = getTableColumnAlignment(latest.model, col);
        result = buildSetColumnAlignmentTransactionSpec(
          this.view.state,
          latest,
          row,
          col,
          current === 'right' ? 'none' : 'right',
        );
        isAlignmentAction = true;
        break;
      }
    }

    if (!result) return;

    this.hasEditedSinceFocus = false;
    this.view.dispatch(result.spec);

    if (isAlignmentAction) {
      this.selectedCell = { row: result.targetRow, col: result.targetCol };
      this.syncControlStates();
      if (!triggeredFromToolbarFocus && !this.editingCell) {
        this.focusCell(result.targetRow, result.targetCol, 'end');
      }
      return;
    }

    this.focusCell(result.targetRow, result.targetCol, focusCaret);
  }

  private getFocusedCellCoords(): { row: number; col: number } | null {
    const active = this.view.root.activeElement;
    if (!(active instanceof HTMLElement) || !this.tableEl.contains(active)) return null;
    if (!active.classList.contains('cm-table-cell-editor')) return null;
    return readCellCoords(active);
  }

  private getCellEditorElement(row: number, col: number): HTMLElement | null {
    const tr = row === 0
      ? this.theadEl.rows[0]
      : this.tbodyEl.rows[row - 1];
    const cell = tr?.cells[col];
    return cell?.querySelector<HTMLElement>('.cm-table-cell-editor') ?? null;
  }

  private findCurrentEntry(): TableEntry | null {
    const field = this.view.state.field(tableEditorField, false);
    if (!field) return null;
    return field.tables.find((entry) => entry.id === this.tableID) ?? null;
  }

  private renderTable(forceRerenderPreviews = false): void {
    const doc = this.dom.ownerDocument;
    this.dom.dataset.readonly = this.readOnly ? 'true' : 'false';
    this.updateControlsPlacement();
    this.scrollEl.setAttribute('aria-label', this.readOnly ? 'Table' : 'Editable table');
    if (this.readOnly) {
      this.scrollEl.tabIndex = 0;
      this.tableEl.removeAttribute('aria-keyshortcuts');
    } else {
      this.scrollEl.removeAttribute('tabindex');
      this.tableEl.setAttribute('aria-keyshortcuts', 'Alt+F10');
    }

    const colCount = tableColumnCount(this.model);

    // Reconcile header row in place.
    let headerTr = this.theadEl.rows[0];
    if (!headerTr) {
      headerTr = this.theadEl.insertRow();
    }
    this.reconcileRowCells(doc, headerTr, 0, colCount, true, forceRerenderPreviews);

    // Reconcile body rows in place.
    const bodyCount = this.model.rows.length;
    while (this.tbodyEl.rows.length > bodyCount) {
      this.tbodyEl.deleteRow(this.tbodyEl.rows.length - 1);
    }
    for (let bodyIdx = 0; bodyIdx < bodyCount; bodyIdx++) {
      let tr = this.tbodyEl.rows[bodyIdx];
      if (!tr) {
        tr = this.tbodyEl.insertRow();
      }
      this.reconcileRowCells(doc, tr, bodyIdx + 1, colCount, false, forceRerenderPreviews);
    }

    this.syncActiveCellHighlights();
  }

  private reconcileRowCells(
    doc: Document,
    tr: HTMLTableRowElement,
    rowIndex: number,
    colCount: number,
    isHeader: boolean,
    forceRerenderPreviews: boolean,
  ): void {
    const tagName = isHeader ? 'th' : 'td';
    while (tr.cells.length > colCount) {
      tr.deleteCell(tr.cells.length - 1);
    }
    for (let col = 0; col < colCount; col++) {
      let cell = tr.cells[col] as HTMLTableCellElement | undefined;
      if (!cell || cell.tagName.toLowerCase() !== tagName) {
        const nextCell = doc.createElement(tagName);
        const editor = doc.createElement('div');
        editor.className = 'cm-table-cell-editor';
        editor.setAttribute('spellcheck', 'true');
        nextCell.append(editor);
        if (cell) {
          tr.replaceChild(nextCell, cell);
        } else {
          tr.append(nextCell);
        }
        cell = nextCell;
      }

      if (isHeader) {
        cell.setAttribute('scope', 'col');
      } else {
        cell.removeAttribute('scope');
      }
      cell.dataset.row = String(rowIndex);
      cell.dataset.col = String(col);
      cell.style.textAlign = alignmentToCssTextAlign(getTableColumnAlignment(this.model, col));

      let editor = cell.querySelector<HTMLElement>('.cm-table-cell-editor');
      if (!editor) {
        editor = doc.createElement('div');
        editor.className = 'cm-table-cell-editor';
        editor.setAttribute('spellcheck', 'true');
        cell.append(editor);
      }
      editor.dataset.row = String(rowIndex);
      editor.dataset.col = String(col);

      const isEditingThisCell = !this.readOnly
        && this.editingCell?.row === rowIndex
        && this.editingCell?.col === col;

      if (isEditingThisCell) {
        setCellEditableAttribute(editor, false);
        editor.dataset.editing = 'true';
        const isLocallyCommitting = this.committingCell?.row === rowIndex && this.committingCell?.col === col;
        if (!isLocallyCommitting) {
          const expectedText = getTableCellText(this.model, rowIndex, col);
          const currentDomText = editor.textContent ?? '';
          const isFocusedCell = this.view.root.activeElement === editor;
          // Preserve mid-typing leading/trailing spaces in the focused cell when
          // an external update touched a different part of the document.
          if (currentDomText !== expectedText && !(isFocusedCell && sanitizeTableCellText(currentDomText).trim() === expectedText)) {
            editor.textContent = expectedText;
          }
        }
      } else {
        editor.removeAttribute('contenteditable');
        editor.dataset.editing = 'false';
        if (this.readOnly) {
          editor.removeAttribute('tabindex');
        } else {
          editor.tabIndex = 0;
        }
        const expectedText = getTableCellText(this.model, rowIndex, col);
        if (forceRerenderPreviews || editor.dataset.previewText !== expectedText) {
          this.renderCellPreviewElement(editor, rowIndex, col);
        }
      }
    }
  }

  private commitCellEdit(
    row: number,
    col: number,
    rawText: string,
    forceNormalizeDom = false,
    options: { isolateFull?: boolean; preserveDomSelection?: boolean } = {},
  ): void {
    if (this.readOnly || this.view.state.readOnly) return;

    const latest = this.findCurrentEntry() ?? {
      id: this.tableID,
      from: this.from,
      to: this.to,
      source: this.source,
      model: this.model,
    };

    const isolateBefore = !options.isolateFull && !this.hasEditedSinceFocus;
    const spec = buildCellEditTransactionSpec(this.view.state, latest, row, col, rawText, {
      isolateBefore,
      isolateFull: options.isolateFull,
      kind: forceNormalizeDom ? 'cell-commit' : 'cell-input',
    });
    if (!spec) {
      if (forceNormalizeDom && this.editingCell?.row === row && this.editingCell?.col === col) {
        const cellEl = this.getCellEditorElement(row, col);
        const expected = getTableCellText(latest.model, row, col);
        if (cellEl && (cellEl.textContent ?? '') !== expected) {
          cellEl.textContent = expected;
        }
      }
      return;
    }

    this.hasEditedSinceFocus = !options.isolateFull;
    this.committingCell = (forceNormalizeDom && !options.preserveDomSelection) ? null : { row, col };
    try {
      this.view.dispatch(spec);
    } finally {
      this.committingCell = null;
    }
  }

  private appendRowAndFocus(targetCol: number): void {
    if (this.readOnly || this.view.state.readOnly) return;
    const latest = this.findCurrentEntry() ?? {
      id: this.tableID,
      from: this.from,
      to: this.to,
      source: this.source,
      model: this.model,
    };

    const result = buildAppendRowTransactionSpec(this.view.state, latest, targetCol);
    if (!result) return;
    this.view.dispatch(result.spec);
    this.focusCell(result.newRowIndex, targetCol, 'start');
  }

  private runUndo(): void {
    if (this.readOnly || this.view.state.readOnly) return;
    this.itemLinkPicker.close();
    const coords = this.getFocusedCellCoords();
    if (coords) {
      const cellEl = this.getCellEditorElement(coords.row, coords.col);
      if (cellEl) {
        this.isComposing = false;
        this.commitCellEdit(coords.row, coords.col, cellEl.textContent ?? '', true);
      }
    }
    this.hasEditedSinceFocus = false;
    undo(this.view);
  }

  private runRedo(): void {
    if (this.readOnly || this.view.state.readOnly) return;
    this.itemLinkPicker.close();
    this.hasEditedSinceFocus = false;
    redo(this.view);
  }

  private exitToProse(direction: 'before' | 'after'): void {
    this.itemLinkPicker.close();
    const latest = this.findCurrentEntry();
    const tableFrom = latest?.from ?? this.from;
    const tableTo = latest?.to ?? this.to;

    if (this.editingCell) {
      this.exitCellEditMode(this.editingCell.row, this.editingCell.col, false);
    }
    this.setTableActive(false);
    this.hasEditedSinceFocus = false;

    this.view.dispatch(buildExitTableTransactionSpec(this.view.state, tableFrom, tableTo, direction));
    this.view.focus();
  }

  private attachEvents(): void {
    this.dom.addEventListener('mouseenter', () => {
      this.updateControlsPlacement();
    });

    this.tableEl.addEventListener('mousedown', (event) => {
      if (event.button !== 0) return;
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;

      // Clicking a rendered link/item-link/wikilink inside an unfocused cell
      // follows the link instead of flipping the cell to raw Markdown source.
      const interactive = target.closest('a, button');
      if (interactive && this.tableEl.contains(interactive)) {
        if (interactive.tagName === 'BUTTON') {
          event.preventDefault();
        }
        return;
      }

      if (this.readOnly) return;
      const cell = target.closest<HTMLTableCellElement>('th, td');
      if (!cell || !this.tableEl.contains(cell)) return;
      const coords = readCellCoords(cell);
      if (!coords) return;

      if (this.editingCell?.row === coords.row && this.editingCell?.col === coords.col) {
        return;
      }

      const editor = this.getCellEditorElement(coords.row, coords.col);
      if (!editor) return;

      const clickedInsideEditor = Boolean(target.closest('.cm-table-cell-editor'));
      if (editor.dataset.formatted === 'true' || !clickedInsideEditor) {
        event.preventDefault();
        this.focusCell(coords.row, coords.col, 'end');
      } else {
        // Plain-text cell: switch synchronously to contenteditable without
        // replacing the text node so the browser places the caret right where
        // the user clicked.
        this.enterCellEditMode(coords.row, coords.col);
      }
    });

    this.dom.addEventListener('focusin', (event) => {
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      if (!this.readOnly) {
        this.setTableActive(true);
      }
      if (!target.classList.contains('cm-table-cell-editor') || !this.tableEl.contains(target)) {
        return;
      }
      const coords = readCellCoords(target);
      if (!coords || this.readOnly) return;
      const alreadyEditing = this.editingCell?.row === coords.row && this.editingCell?.col === coords.col;
      if (!alreadyEditing) {
        this.hasEditedSinceFocus = false;
        this.enterCellEditMode(coords.row, coords.col);
        placeCellCaret(target, 'end');
      } else if (this.selectedCell.row !== coords.row || this.selectedCell.col !== coords.col) {
        this.selectedCell = coords;
        this.syncActiveCellHighlights();
        this.syncControlStates();
      }
      // Align CodeMirror's selection to this cell before the first edit so
      // Undo restores selection at this table instead of scrolling far away.
      this.syncSelectionToCell(coords.row, coords.col);
    });

    this.dom.addEventListener('focusout', (event) => {
      this.itemLinkPicker.close();
      const target = event.target;
      if (target instanceof HTMLElement && target.classList.contains('cm-table-cell-editor') && this.tableEl.contains(target)) {
        const coords = readCellCoords(target);
        if (coords) {
          this.exitCellEditMode(coords.row, coords.col, true);
        }
        this.hasEditedSinceFocus = false;
      }
      const related = event.relatedTarget;
      if (!(related instanceof Node) || !this.dom.contains(related)) {
        this.setTableActive(false);
        this.syncControlStates();
      }
    });

    this.tableEl.addEventListener('compositionstart', () => {
      this.isComposing = true;
    });

    this.tableEl.addEventListener('compositionend', (event) => {
      this.isComposing = false;
      const editor = findCellEditor(event.target, this.tableEl);
      if (!editor) return;
      const coords = readCellCoords(editor);
      if (!coords) return;
      this.commitCellEdit(coords.row, coords.col, editor.textContent ?? '');
      this.itemLinkPicker.syncFromActiveCell();
    });

    this.tableEl.addEventListener('beforeinput', (event) => {
      const editor = findCellEditor(event.target, this.tableEl);
      if (!editor) return;
      if (this.readOnly) {
        event.preventDefault();
        return;
      }
      if (event.inputType === 'insertParagraph' || event.inputType === 'insertLineBreak') {
        event.preventDefault();
        return;
      }
      if (event.inputType === 'historyUndo') {
        event.preventDefault();
        this.runUndo();
        return;
      }
      if (event.inputType === 'historyRedo') {
        event.preventDefault();
        this.runRedo();
      }
    });

    this.tableEl.addEventListener('paste', (event) => {
      const editor = findCellEditor(event.target, this.tableEl);
      if (!editor) return;
      const coords = readCellCoords(editor);
      if (!coords) return;
      event.preventDefault();
      if (this.readOnly) return;
      const pasted = event.clipboardData?.getData('text/plain') ?? '';
      const sanitized = sanitizeTableCellText(pasted);
      insertPlainTextAtSelection(editor, sanitized);
      this.commitCellEdit(coords.row, coords.col, editor.textContent ?? '');
    });

    this.tableEl.addEventListener('input', (event) => {
      const editor = findCellEditor(event.target, this.tableEl);
      if (!editor) return;
      const coords = readCellCoords(editor);
      if (!coords) return;
      if (this.readOnly) {
        this.renderCellPreviewElement(editor, coords.row, coords.col);
        return;
      }
      if (this.isComposing) return;

      const raw = editor.textContent ?? '';
      if (/[\r\n]/.test(raw)) {
        const caret = getCellCaretInfo(editor);
        const sanitized = sanitizeTableCellText(raw);
        editor.textContent = sanitized;
        placeCellCaret(editor, caret ? Math.min(caret.end, sanitized.length) : sanitized.length);
      }
      this.commitCellEdit(coords.row, coords.col, editor.textContent ?? '');
      this.itemLinkPicker.syncFromActiveCell();
    });

    this.tableEl.addEventListener('keydown', (event) => {
      const target = event.target;
      if (!(target instanceof HTMLElement) || !target.classList.contains('cm-table-cell-editor') || !this.tableEl.contains(target)) {
        return;
      }
      const editor = target;
      const coords = readCellCoords(editor);
      if (!coords) return;
      if (event.isComposing || this.isComposing) return;
      if (this.itemLinkPicker.handleKeyDown(event)) return;

      const doc = this.dom.ownerDocument;
      const lowerKey = event.key.toLowerCase();
      const mod = isPrimaryMod(event, doc);

      // Mod+A selects only the active cell's text (never the outer CodeMirror document).
      if (mod && !event.shiftKey && !event.altKey && lowerKey === 'a') {
        event.preventDefault();
        event.stopPropagation();
        placeCellCaret(editor, 'all');
        return;
      }

      // Native CodeMirror Undo / Redo from inside table cells.
      if (mod && !event.altKey && lowerKey === 'z') {
        event.preventDefault();
        event.stopPropagation();
        if (event.shiftKey) {
          this.runRedo();
        } else {
          this.runUndo();
        }
        return;
      }
      if (!isMacPlatform(doc) && event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey && lowerKey === 'y') {
        event.preventDefault();
        event.stopPropagation();
        this.runRedo();
        return;
      }

      // Inline Bold / Italic shortcuts directly inside the active table cell,
      // and suppress Mod+Shift+L (Checklist) so it never mutates pipe syntax.
      if (mod && !event.altKey && !event.shiftKey && (lowerKey === 'b' || lowerKey === 'i')) {
        if (!this.readOnly) {
          event.preventDefault();
          event.stopPropagation();
          this.applyInlineFormat(lowerKey === 'b' ? 'bold' : 'italic');
          return;
        }
      }
      if (mod && event.shiftKey && !event.altKey && lowerKey === 'l') {
        event.preventDefault();
        event.stopPropagation();
        return;
      }

      // Raw/Styled mode toggle (Cmd/Ctrl+E) from inside table cells.
      if (mod && !event.shiftKey && !event.altKey && lowerKey === 'e') {
        const toggleMode = this.view.state.facet(tableToggleModeFacet);
        if (toggleMode) {
          event.preventDefault();
          event.stopPropagation();
          this.flushAndSyncSelection();
          toggleMode();
          return;
        }
      }

      // Move keyboard focus directly into this table's inline controls toolbar (matching Alt+F10 in styled-actions).
      if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && event.key === 'F10') {
        if (!this.readOnly && this.focusControls()) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
      }

      if (event.metaKey || event.ctrlKey || event.altKey) return;

      const rows = tableRowCount(this.model);
      const cols = tableColumnCount(this.model);
      const { row, col } = coords;
      const caret = event.key === 'ArrowLeft' || event.key === 'ArrowRight'
        ? getCellCaretInfo(editor)
        : null;

      const action = resolveTableKeyAction({
        key: event.key,
        shiftKey: event.shiftKey,
        row,
        col,
        rows,
        cols,
        readOnly: this.readOnly,
        caret,
      });
      if (!action) return;

      event.preventDefault();
      event.stopPropagation();
      if (!this.readOnly) {
        this.commitCellEdit(row, col, editor.textContent ?? '', true);
      }
      if (action.type === 'move') {
        this.focusCell(action.row, action.col, action.caret);
      } else if (action.type === 'append-row') {
        this.appendRowAndFocus(action.col);
      } else if (action.type === 'exit') {
        this.exitToProse(action.direction);
      }
    });
  }
}

export class TableEditorWidget extends WidgetType {
  constructor(
    readonly tableID: number,
    readonly from: number,
    readonly to: number,
    readonly source: string,
    readonly model: TableModel,
    readonly readOnly: boolean,
    readonly wikilinksActive = false,
    readonly itemLinksActive = false,
  ) {
    super();
  }

  eq(other: TableEditorWidget): boolean {
    return this.tableID === other.tableID
      && this.from === other.from
      && this.to === other.to
      && this.readOnly === other.readOnly
      && this.wikilinksActive === other.wikilinksActive
      && this.itemLinksActive === other.itemLinksActive
      && this.source === other.source;
  }

  toDOM(view: EditorView): HTMLElement {
    const controller = new TableDOMController(view, this);
    return controller.dom;
  }

  updateDOM(dom: HTMLElement, _view: EditorView, prevWidget?: WidgetType): boolean {
    if (prevWidget && prevWidget instanceof TableEditorWidget && prevWidget.tableID !== this.tableID) {
      return false;
    }
    const controller = domControllers.get(dom);
    if (!controller) return false;
    controller.syncFromWidget(this);
    return true;
  }

  destroy(dom: HTMLElement): void {
    domControllers.get(dom)?.destroy();
  }

  ignoreEvent(): boolean {
    return true;
  }
}

type SyntaxNodeRef = ReturnType<typeof syntaxTree>['topNode'];

/**
 * Returns true when a Lezer `Table` node is handled by the interactive
 * Styled Table Editor (top-level GFM pipe table directly under `Document` that
 * parses cleanly). Tables nested inside blockquotes/lists or rejected by
 * `parseGfmTable` return `false` so `idleWidgets` continues rendering them via
 * the read-only `TableWidget`.
 */
export function isInteractiveTableNode(state: EditorState, node: SyntaxNodeRef): boolean {
  if (node.name !== 'Table' || node.parent?.name !== 'Document') return false;
  const lineFrom = state.doc.lineAt(node.from).from;
  if (!/^[ \t]*$/.test(state.sliceDoc(lineFrom, node.from))) return false;
  const source = state.doc.sliceString(lineFrom, node.to, '\n');
  const lineEnding: '\r\n' | '\n' = state.lineBreak === '\r\n' ? '\r\n' : '\n';
  return parseGfmTable(source, lineEnding) !== null;
}

function buildTableEditorState(
  state: EditorState,
  previousTables: readonly TableEntry[],
  changes: ChangeDesc | null,
  startNextID: number,
): TableEditorFieldState {
  const markdownStart = frontmatterEnd(state);
  const lineEnding: '\r\n' | '\n' = state.lineBreak === '\r\n' ? '\r\n' : '\n';
  const rawFound: Array<{ from: number; to: number; source: string; model: TableModel }> = [];

  const tree = state.doc.length <= 100_000 && !syntaxTreeAvailable(state, state.doc.length)
    ? (ensureSyntaxTree(state, state.doc.length, 500) ?? syntaxTree(state))
    : syntaxTree(state);
  tree.iterate({
    from: markdownStart,
    enter({ name, from, to, node }) {
      if (to <= markdownStart || name === 'Frontmatter') return false;
      if (name === 'Table') {
        if (node.parent?.name !== 'Document') return false;
        const lineFrom = state.doc.lineAt(from).from;
        if (!/^[ \t]*$/.test(state.sliceDoc(lineFrom, from))) return false;
        const source = state.doc.sliceString(lineFrom, to, '\n');
        const model = parseGfmTable(source, lineEnding);
        if (model) {
          rawFound.push({ from: lineFrom, to, source, model });
        }
        return false;
      }
      // Only top-level tables under `Document` become interactive editors; skip
      // entering paragraphs, headings, code blocks, lists, and blockquotes.
      if (name !== 'Document') return false;
    },
  });

  const mappedPrev = previousTables.map((entry) => ({
    id: entry.id,
    from: changes ? changes.mapPos(entry.from, -1) : entry.from,
    to: changes ? changes.mapPos(entry.to, 1) : entry.to,
  }));

  const usedIDs = new Set<number>();
  let nextID = startNextID;
  const tables: TableEntry[] = rawFound.map((item) => {
    let matchedID: number | undefined;
    for (const prev of mappedPrev) {
      if (usedIDs.has(prev.id)) continue;
      if (prev.from === item.from) {
        matchedID = prev.id;
        break;
      }
    }
    if (matchedID === undefined) {
      for (const prev of mappedPrev) {
        if (usedIDs.has(prev.id)) continue;
        if (item.from <= prev.to && item.to >= prev.from) {
          matchedID = prev.id;
          break;
        }
      }
    }
    const id = matchedID ?? nextID++;
    usedIDs.add(id);
    return {
      id,
      from: item.from,
      to: item.to,
      source: item.source,
      model: item.model,
    };
  });

  // When an incremental parse stops before the end of the document (e.g. under
  // heavy CPU load or beyond Work.InitViewport), keep unchanged previous tables
  // that extend past `tree.length` so their stable IDs and live widgets survive
  // until parsing catches up.
  if (tree.length < state.doc.length && previousTables.length > 0) {
    let added = false;
    for (const prev of previousTables) {
      if (usedIDs.has(prev.id)) continue;
      const mappedFrom = changes ? changes.mapPos(prev.from, 1) : prev.from;
      const mappedTo = changes ? changes.mapPos(prev.to, -1) : prev.to;
      if (mappedTo <= tree.length || mappedFrom >= mappedTo || mappedTo > state.doc.length) continue;
      if (tables.some((entry) => mappedFrom < entry.to && mappedTo > entry.from)) continue;
      if (state.doc.sliceString(mappedFrom, mappedTo, '\n') !== prev.source) continue;
      usedIDs.add(prev.id);
      tables.push({
        id: prev.id,
        from: mappedFrom,
        to: mappedTo,
        source: prev.source,
        model: prev.model,
      });
      added = true;
    }
    if (added) {
      tables.sort((a, b) => a.from - b.from);
    }
  }

  const wikilinksActive = Boolean(state.facet(wikilinkHostAdapter) || state.facet(tableWikilinkHandler));
  const itemLinksActive = Boolean(state.facet(itemLinkHostAdapter));

  const ranges: Range<Decoration>[] = tables.map((entry) =>
    Decoration.replace({
      widget: new TableEditorWidget(
        entry.id,
        entry.from,
        entry.to,
        entry.source,
        entry.model,
        state.readOnly,
        wikilinksActive,
        itemLinksActive,
      ),
      block: true,
    }).range(entry.from, entry.to),
  );

  return {
    tables,
    decorations: Decoration.set(ranges, true),
    nextID,
  };
}

/**
 * Dedicated Styled block-widget `StateField` rendering GFM Markdown tables as
 * interactive inline editors (kept strictly outside `idleWidgets` so clicking
 * or editing a cell never falls back to raw pipe Markdown).
 */
export const tableEditorField = StateField.define<TableEditorFieldState>({
  create(state) {
    return buildTableEditorState(state, [], null, 1);
  },
  update(value, transaction) {
    const wikilinksChanged =
      Boolean(transaction.startState.facet(wikilinkHostAdapter) || transaction.startState.facet(tableWikilinkHandler))
      !== Boolean(transaction.state.facet(wikilinkHostAdapter) || transaction.state.facet(tableWikilinkHandler));
    const itemLinksChanged =
      Boolean(transaction.startState.facet(itemLinkHostAdapter))
      !== Boolean(transaction.state.facet(itemLinkHostAdapter));

    if (
      transaction.docChanged
      || syntaxTree(transaction.startState) !== syntaxTree(transaction.state)
      || transaction.startState.readOnly !== transaction.state.readOnly
      || wikilinksChanged
      || itemLinksChanged
    ) {
      return buildTableEditorState(transaction.state, value.tables, transaction.changes, value.nextID);
    }
    return value;
  },
  provide: (field) => EditorView.decorations.from(field, (value) => value.decorations),
});

const tableEditorFocusPlugin = ViewPlugin.fromClass(class {
  update(update: ViewUpdate) {
    let request: TableFocusRequest | null = null;
    for (const tr of update.transactions) {
      for (const effect of tr.effects) {
        if (effect.is(focusTableCellEffect)) {
          request = effect.value;
        }
      }
    }
    if (!request) return;
    const target = request;
    const targetDoc = update.state.doc;

    const tryFocus = (): boolean => {
      if (!update.view.dom.isConnected) return false;
      const controllers = viewControllers.get(update.view);
      if (!controllers) return false;
      for (const controller of controllers) {
        const matchByID = target.tableID !== undefined && controller.tableID === target.tableID;
        const matchByPos = target.tablePos !== undefined
          && target.tablePos >= controller.from
          && target.tablePos <= controller.to;
        if (matchByID || matchByPos) {
          return controller.focusCell(target.row, target.col, target.caret ?? 'start');
        }
      }
      return false;
    };

    queueMicrotask(() => {
      tryFocus();
      // When triggered from a collapsing overflow menu (Workbench / phone),
      // the menu's teardown focus restoration can steal focus back to
      // `view.contentDOM` or `document.body` on the same tick. Re-focus once
      // on the next frame if nothing in the document changed.
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => {
          if (!update.view.dom.isConnected || update.view.state.doc !== targetDoc) return;
          const active = update.view.root.activeElement;
          if (!active || active === update.view.contentDOM || active === update.view.dom.ownerDocument.body) {
            tryFocus();
          }
        });
      }
    });
  }
});

/**
 * Prevents bare CodeMirror typing at a table's start/end edge (or inside a
 * table after Raw->Styled switch or cursor restore) from corrupting the header
 * row (`x| A | B |`) or appending invisible text past the closing pipe
 * (`| 1 | 2 |x`). Instead, redirects typed text onto a clean prose line above
 * or below the table.
 */
const tableEdgeInputGuard = State.transactionFilter.of((tr: Transaction) => {
  if (
    !tr.docChanged
    || tr.state.readOnly
    || !tr.isUserEvent('input.type')
    || tr.annotation(tableEditAnnotation)
  ) {
    return tr;
  }
  const sel = tr.startState.selection;
  if (sel.ranges.length !== 1 || !sel.main.empty) return tr;

  const tables = tr.startState.field(tableEditorField, false)?.tables;
  if (!tables || tables.length === 0) return tr;

  let changeCount = 0;
  let fromA = -1;
  let toA = -1;
  let inserted = '';
  tr.changes.iterChanges((fA, tA, _fB, _tB, text) => {
    changeCount++;
    fromA = fA;
    toA = tA;
    inserted = text.toString();
  });
  if (changeCount !== 1 || fromA !== toA || inserted.length === 0) return tr;

  const hit = tables.find((table) => fromA >= table.from && fromA <= table.to);
  if (!hit) return tr;

  const { doc } = tr.startState;
  if (fromA === hit.from) {
    const insert = Text.of([inserted, '', '']);
    return {
      changes: { from: hit.from, insert },
      selection: EditorSelection.cursor(hit.from + inserted.length),
      scrollIntoView: true,
      userEvent: 'input.type',
    };
  }

  const endLine = doc.lineAt(hit.to);
  if (endLine.number < doc.lines && doc.line(endLine.number + 1).text.trim() === '') {
    const blankLine = doc.line(endLine.number + 1);
    const insert = Text.of(['', inserted]);
    return {
      changes: { from: blankLine.to, insert },
      selection: EditorSelection.cursor(blankLine.to + 1 + inserted.length),
      scrollIntoView: true,
      userEvent: 'input.type',
    };
  }

  const insert = Text.of(['', '', inserted]);
  return {
    changes: { from: hit.to, insert },
    selection: EditorSelection.cursor(hit.to + 2 + inserted.length),
    scrollIntoView: true,
    userEvent: 'input.type',
  };
});

function focusTableControllerCell(view: EditorView, tableID: number, row: number, col: number, caret: 'start' | 'end'): boolean {
  const controllers = viewControllers.get(view);
  if (!controllers) return false;
  for (const controller of controllers) {
    if (controller.tableID === tableID) {
      return controller.focusCell(row, col, caret);
    }
  }
  return false;
}

const tableBoundaryKeymap = Prec.high(keymap.of([
  {
    key: 'ArrowDown',
    run(view) {
      const { state } = view;
      if (state.selection.ranges.length !== 1 || !state.selection.main.empty) return false;
      const tables = state.field(tableEditorField, false)?.tables;
      if (!tables?.length) return false;
      const head = state.selection.main.head;
      const line = state.doc.lineAt(head);
      for (const table of tables) {
        const startLine = state.doc.lineAt(table.from);
        if (head === table.from || line.number + 1 === startLine.number) {
          return focusTableControllerCell(view, table.id, 0, 0, 'start');
        }
      }
      return false;
    },
  },
  {
    key: 'ArrowUp',
    run(view) {
      const { state } = view;
      if (state.selection.ranges.length !== 1 || !state.selection.main.empty) return false;
      const tables = state.field(tableEditorField, false)?.tables;
      if (!tables?.length) return false;
      const head = state.selection.main.head;
      const line = state.doc.lineAt(head);
      for (const table of tables) {
        const endLine = state.doc.lineAt(table.to);
        if (head === table.to || line.number === endLine.number + 1) {
          return focusTableControllerCell(view, table.id, tableRowCount(table.model) - 1, 0, 'end');
        }
      }
      return false;
    },
  },
  {
    key: 'Backspace',
    run(view) {
      const { state } = view;
      if (state.readOnly || state.selection.ranges.length !== 1 || !state.selection.main.empty) return false;
      const tables = state.field(tableEditorField, false)?.tables;
      if (!tables?.length) return false;
      const head = state.selection.main.head;
      const line = state.doc.lineAt(head);
      for (const table of tables) {
        const endLine = state.doc.lineAt(table.to);
        // Never glue the line after a table onto its closing pipe row.
        if (head === table.to || (line.number === endLine.number + 1 && head === line.from)) {
          return focusTableControllerCell(
            view,
            table.id,
            tableRowCount(table.model) - 1,
            tableColumnCount(table.model) - 1,
            'end',
          ) || true;
        }
      }
      return false;
    },
  },
  {
    key: 'Delete',
    run(view) {
      const { state } = view;
      if (state.readOnly || state.selection.ranges.length !== 1 || !state.selection.main.empty) return false;
      const tables = state.field(tableEditorField, false)?.tables;
      if (!tables?.length) return false;
      const head = state.selection.main.head;
      for (const table of tables) {
        if (head === table.from) {
          return focusTableControllerCell(view, table.id, 0, 0, 'start') || true;
        }
      }
      return false;
    },
  },
]));

/** Complete Styled Table Editor extension for Notes, Drive Markdown, and Scratchpad. */
export const styledTableEditor: Extension = [
  interactiveTableEditorEnabled.of(true),
  tableEditorField,
  tableEditorFocusPlugin,
  tableEdgeInputGuard,
  tableBoundaryKeymap,
  EditorView.atomicRanges.of((view) => view.state.field(tableEditorField, false)?.decorations ?? Decoration.none),
];
