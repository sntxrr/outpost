import { isolateHistory } from '@codemirror/commands';
import { EditorSelection } from '@codemirror/state';
import { EditorView, WidgetType } from '@codemirror/view';
import { revealSource } from './idle-source';
import { concealedLineMarkers } from './line-markers';

export class CommentWidget extends WidgetType {
  constructor(readonly from: number) {
    super();
  }

  eq(other: CommentWidget) {
    return this.from === other.from;
  }

  toDOM(view: EditorView) {
    const button = view.dom.ownerDocument.createElement('button');
    button.type = 'button';
    button.className = 'cm-styled-comment-widget';
    button.setAttribute('aria-label', 'Edit hidden comment');
    button.textContent = '···';
    button.addEventListener('mousedown', keepSelection);
    button.addEventListener('click', () => revealSource(view, this.from));
    return button;
  }
}

export class TaskWidget extends WidgetType {
  constructor(readonly position: number, readonly checked: boolean, readonly label: string) {
    super();
  }

  eq(other: TaskWidget) {
    return this.position === other.position && this.checked === other.checked && this.label === other.label;
  }

  toDOM(view: EditorView) {
    const doc = view.dom.ownerDocument;
    const box = doc.createElement('span');
    box.className = 'cm-styled-task-box';
    const input = doc.createElement('input');
    input.type = 'checkbox';
    input.className = 'cm-styled-task';
    box.append(input);
    this.updateDOM(box, view);
    box.addEventListener('mousedown', (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      if (event.target === input) return;
      const from = Number(input.dataset.taskPosition);
      if (!Number.isFinite(from) || from < 0 || from > view.state.doc.length) return;
      const line = view.state.doc.lineAt(from);
      const markers = concealedLineMarkers(view.state, line);
      const targetPos = markers.at(-1)?.end ?? line.to;
      view.dispatch({
        selection: EditorSelection.cursor(targetPos),
        scrollIntoView: true,
        userEvent: 'select.pointer',
      });
      view.focus();
    });
    input.addEventListener('change', () => {
      const from = Number(input.dataset.taskPosition);
      const current = view.state.sliceDoc(from, from + 1);
      if (view.state.readOnly || !/[ xX]/.test(current)) {
        input.checked = /[xX]/.test(current);
        return;
      }
      view.dispatch({
        changes: { from, to: from + 1, insert: input.checked ? 'x' : ' ' },
        userEvent: 'input',
        annotations: isolateHistory.of('full'),
      });
    });
    return box;
  }

  updateDOM(dom: HTMLElement, view: EditorView) {
    const input = dom.querySelector<HTMLInputElement>('input.cm-styled-task');
    if (!input) return false;
    input.dataset.taskPosition = String(this.position);
    input.checked = this.checked;
    input.disabled = view.state.readOnly;
    input.setAttribute('aria-label', this.label);
    return true;
  }
}

export interface TableRow {
  from: number;
  cells: string[];
}

export class TableWidget extends WidgetType {
  constructor(
    readonly header: TableRow,
    readonly rows: TableRow[],
    readonly alignments: string[],
  ) {
    super();
  }

  eq(other: TableWidget) {
    return this.header.from === other.header.from
      && this.alignments.join() === other.alignments.join()
      && sameRow(this.header, other.header)
      && this.rows.length === other.rows.length
      && this.rows.every((row, index) => sameRow(row, other.rows[index]!));
  }

  toDOM(view: EditorView) {
    const doc = view.dom.ownerDocument;
    const wrapper = doc.createElement('div');
    wrapper.className = 'cm-styled-table-widget';
    const table = doc.createElement('table');
    const headerRow = table.createTHead().insertRow();
    this.appendCells(headerRow, this.header.cells, true);
    const body = table.createTBody();
    for (const row of this.rows) this.appendCells(body.insertRow(), row.cells, false);
    table.addEventListener('mousedown', keepSelection);
    table.addEventListener('click', (event) => {
      const rowIndex = (event.target as HTMLElement).closest('tr')?.rowIndex ?? 0;
      revealSource(view, this.rows[rowIndex - 1]?.from ?? this.header.from);
    });

    const edit = doc.createElement('button');
    edit.type = 'button';
    edit.className = 'cm-styled-table-edit';
    edit.textContent = 'Edit table';
    edit.addEventListener('mousedown', keepSelection);
    edit.addEventListener('click', () => revealSource(view, this.header.from));
    wrapper.append(table, edit);
    return wrapper;
  }

  private appendCells(row: HTMLTableRowElement, cells: string[], header: boolean) {
    const doc = row.ownerDocument;
    this.header.cells.forEach((_, index) => {
      const cell = doc.createElement(header ? 'th' : 'td');
      if (header) cell.setAttribute('scope', 'col');
      cell.style.textAlign = this.alignments[index] ?? 'start';
      const source = cells[index] ?? '';
      for (const match of source.matchAll(/`([^`]+)`|[^`]+|`/g)) {
        if (match[1]) {
          const code = doc.createElement('code');
          code.textContent = match[1];
          cell.append(code);
        } else {
          cell.append(match[0]);
        }
      }
      row.append(cell);
    });
  }
}

function sameRow(a: TableRow, b: TableRow) {
  return a.from === b.from && a.cells.length === b.cells.length && a.cells.every((cell, index) => cell === b.cells[index]);
}

function keepSelection(event: MouseEvent) {
  if (event.button === 0) event.preventDefault();
}

export class CalloutLabel extends WidgetType {
  constructor(readonly kind: string) {
    super();
  }

  eq(other: CalloutLabel) {
    return this.kind === other.kind;
  }

  toDOM(view: EditorView) {
    const label = view.dom.ownerDocument.createElement('span');
    label.textContent = this.kind.replace(/^[a-z]/, (letter) => letter.toUpperCase());
    return label;
  }

  ignoreEvent() {
    return false;
  }
}

/**
 * Marker box widths in `em` units so hanging indents match both Notes
 * (`0.96875rem`) and Standalone/Workbench (`0.84375rem`) editors identically.
 * TaskWidget horizontal footprint: 0.1em start + 1.05em box + 0.45em end = 1.6em.
 */
export const BULLET_MARKER_WIDTH_EM = 1.5;
export const TASK_MARKER_WIDTH_EM = 1.6;
/**
 * Mobile touch checkbox footprint: 40px tap target at 16px base font = 2.5em
 * (housing a 22px visual checkbox centered inside the 40x40px hit zone).
 */
export const MOBILE_TASK_MARKER_WIDTH_EM = 2.5;
/** Per-level visual indent in Styled mode so nested bullets, numbers, and checkboxes step clearly inward beneath parent text. */
export const LIST_LEVEL_INDENT_EM = 2.0;
/** Fallback per-column indent for unnested manually indented lines (such as quotes inside lists). */
export const LIST_INDENT_STEP_EM = 0.75;

/** Width in `em` for an ordered list marker (`1.`, `10.`, `100.`, `1)`). */
export function orderedMarkerWidthEm(marker: string): number {
  const digits = Math.max(1, marker.replace(/\D/g, '').length);
  return Number((0.85 + 0.65 * digits).toFixed(3));
}

/** A list marker in Styled mode: a bullet glyph, or the item's number. */
export class ListMarkWidget extends WidgetType {
  constructor(readonly text: string) {
    super();
  }

  eq(other: ListMarkWidget) {
    return this.text === other.text;
  }

  toDOM(view: EditorView) {
    const mark = view.dom.ownerDocument.createElement('span');
    mark.className = this.text === '•' ? 'cm-styled-list-mark cm-styled-bullet' : 'cm-styled-list-mark cm-styled-number';
    mark.textContent = this.text;
    return mark;
  }
}
