/**
 * Pure GFM pipe-table model for the Styled Table Editor.
 *
 * Parses and serializes standard GitHub Flavored Markdown pipe tables while
 * preserving untouched rows, untouched cells, alignment delimiter syntax, and
 * CRLF vs LF line endings byte-for-byte. Escapes literal `|` as `\|` only in
 * edited cells and strips raw newlines so pipe-table syntax stays valid.
 */

export type TableAlignment = 'left' | 'center' | 'right' | 'none';

export interface TableCellModel {
  /** Exact raw slice between surrounding `|` delimiters (preserved byte-for-byte when `!dirty`). */
  readonly raw: string;
  /** Logical editable cell text (outer spaces trimmed, escaped `\|` unescaped to `|`). */
  readonly text: string;
  /** True when the cell was modified or newly created and must be serialized from `text`. */
  readonly dirty: boolean;
}

export interface TableRowModel {
  /** Exact original source line without line terminator (preserved byte-for-byte when `!dirty`). */
  readonly rawLine: string;
  /** Leading whitespace before the first pipe or cell content. */
  readonly indent: string;
  /** Trailing whitespace after the closing pipe (if any). */
  readonly trailingWhitespace: string;
  /** Whether this row begins with an explicit leading `|`. */
  readonly hasLeadingPipe: boolean;
  /** Whether this row ends with an explicit trailing `|`. */
  readonly hasTrailingPipe: boolean;
  /** Logical cells aligned to the header column count. */
  readonly cells: readonly TableCellModel[];
  /** Preserved raw suffix for any extra cells beyond the header column count. */
  readonly extraRaw: string;
  /** True when any cell in this row was edited or structural edits changed the row. */
  readonly dirty: boolean;
}

export interface TableDelimiterCell {
  /** Exact raw delimiter cell slice (preserved byte-for-byte when `!dirty`). */
  readonly raw: string;
  readonly alignment: TableAlignment;
  readonly dirty: boolean;
}

export interface TableDelimiterRowModel {
  readonly rawLine: string;
  readonly indent: string;
  readonly trailingWhitespace: string;
  readonly hasLeadingPipe: boolean;
  readonly hasTrailingPipe: boolean;
  readonly cells: readonly TableDelimiterCell[];
  readonly dirty: boolean;
}

export interface TableModel {
  /** Detected line ending (`'\r\n'` or `'\n'`), preserved on serialization. */
  readonly lineEnding: '\r\n' | '\n';
  /** Header row (logical row index 0). */
  readonly header: TableRowModel;
  /** Alignment delimiter row (`| --- | :---: | ---: |`). */
  readonly delimiter: TableDelimiterRowModel;
  /** Body rows (logical row indices 1..rows.length). */
  readonly rows: readonly TableRowModel[];
}

interface ParsedPipeRow {
  indent: string;
  trailingWhitespace: string;
  hasLeadingPipe: boolean;
  hasTrailingPipe: boolean;
  rawCells: string[];
}

const DELIMITER_CELL_RE = /^:?-{1,}:?$/;

/**
 * Finds indices of unescaped `|` delimiters in a row string.
 * In GFM tables, a `|` preceded by an odd number of backslashes is escaped
 * content inside a cell; an even number of backslashes leaves `|` as a
 * column delimiter.
 */
function findUnescapedPipeIndices(str: string): number[] {
  const indices: number[] = [];
  let backslashes = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === '\\') {
      backslashes++;
    } else {
      if (ch === '|' && backslashes % 2 === 0) {
        indices.push(i);
      }
      backslashes = 0;
    }
  }
  return indices;
}

function splitPipeRow(line: string): ParsedPipeRow | null {
  const indent = /^[ \t]*/.exec(line)?.[0] ?? '';
  const afterIndent = line.slice(indent.length);
  const trailingWhitespace = /[ \t]*$/.exec(afterIndent)?.[0] ?? '';
  const core = afterIndent.slice(0, afterIndent.length - trailingWhitespace.length);
  if (!core) return null;

  const pipes = findUnescapedPipeIndices(core);
  if (pipes.length === 0) return null;

  const hasLeadingPipe = pipes[0] === 0;
  const hasTrailingPipe = pipes[pipes.length - 1] === core.length - 1 && !(pipes.length === 1 && hasLeadingPipe);

  const innerPipes = pipes.filter((pos, idx) => {
    if (hasLeadingPipe && idx === 0) return false;
    if (hasTrailingPipe && idx === pipes.length - 1) return false;
    return true;
  });

  const start = hasLeadingPipe ? 1 : 0;
  const end = hasTrailingPipe ? core.length - 1 : core.length;
  if (start > end) return null;

  // A bare single "|" with no content has no cells.
  if (hasLeadingPipe && !hasTrailingPipe && innerPipes.length === 0 && start === end) {
    return null;
  }

  const rawCells: string[] = [];
  let cursor = start;
  for (const pipePos of innerPipes) {
    rawCells.push(core.slice(cursor, pipePos));
    cursor = pipePos + 1;
  }
  rawCells.push(core.slice(cursor, end));

  return {
    indent,
    trailingWhitespace,
    hasLeadingPipe,
    hasTrailingPipe,
    rawCells,
  };
}

/** Replaces raw line breaks with single spaces so pipe table rows stay single-line. */
export function sanitizeTableCellText(text: string): string {
  return text.replace(/\r\n|\r|\n/g, ' ');
}

/**
 * Escapes literal `|` characters in edited cell text so they never split a GFM
 * table cell. Any run of `k` backslashes immediately before `|` is doubled to
 * `2k` backslashes plus one escape backslash (`2k + 1` total), forming an exact
 * bijection with `unescapeTableCellText` so literal `\|` also round-trips.
 */
export function escapeTableCellText(text: string): string {
  return text.replace(/(\\*)\|/g, (_match, backslashes: string) =>
    `${'\\'.repeat(backslashes.length * 2 + 1)}|`,
  );
}

/**
 * Unescapes GFM cell text for inline editing: strips outer cell padding spaces
 * and inverts `escapeTableCellText` on any odd-length backslash run before `|`.
 */
export function unescapeTableCellText(rawCell: string): string {
  const trimmed = rawCell.replace(/^[ \t]+|[ \t]+$/g, '');
  return trimmed.replace(/(\\*)\|/g, (_match, backslashes: string) =>
    backslashes.length % 2 === 1 ? `${'\\'.repeat((backslashes.length - 1) / 2)}|` : `${backslashes}|`,
  );
}

function parseAlignment(rawCell: string): TableAlignment | null {
  const trimmed = rawCell.trim();
  if (!DELIMITER_CELL_RE.test(trimmed)) return null;
  const left = trimmed.startsWith(':');
  const right = trimmed.endsWith(':');
  if (left && right) return 'center';
  if (right) return 'right';
  if (left) return 'left';
  return 'none';
}

function formatDelimiterCell(alignment: TableAlignment): string {
  switch (alignment) {
    case 'left':
      return ' :--- ';
    case 'center':
      return ' :---: ';
    case 'right':
      return ' ---: ';
    case 'none':
      return ' --- ';
  }
}

function formatEditedCell(text: string, hasLeadingPipe: boolean, hasTrailingPipe: boolean, index: number, count: number): string {
  const normalized = escapeTableCellText(sanitizeTableCellText(text).trim());
  if (!hasLeadingPipe && index === 0) {
    return normalized ? `${normalized} ` : ' ';
  }
  if (!hasTrailingPipe && index === count - 1) {
    return normalized ? ` ${normalized}` : ' ';
  }
  return ` ${normalized} `;
}

function buildRowModel(line: string, columnCount: number): TableRowModel {
  const parsed = splitPipeRow(line);
  if (!parsed) {
    const indent = /^[ \t]*/.exec(line)?.[0] ?? '';
    const trimmed = line.slice(indent.length);
    const cells: TableCellModel[] = Array.from({ length: columnCount }, (_, index) => {
      if (index === 0) {
        return {
          raw: trimmed,
          text: unescapeTableCellText(trimmed),
          dirty: false,
        };
      }
      return { raw: '  ', text: '', dirty: false };
    });
    return {
      rawLine: line,
      indent,
      trailingWhitespace: '',
      hasLeadingPipe: false,
      hasTrailingPipe: false,
      cells,
      extraRaw: '',
      dirty: false,
    };
  }

  const cells: TableCellModel[] = [];
  for (let i = 0; i < columnCount; i++) {
    if (i < parsed.rawCells.length) {
      const raw = parsed.rawCells[i]!;
      cells.push({ raw, text: unescapeTableCellText(raw), dirty: false });
    } else {
      cells.push({ raw: '  ', text: '', dirty: false });
    }
  }
  const extraRaw = parsed.rawCells.length > columnCount
    ? '|' + parsed.rawCells.slice(columnCount).join('|')
    : '';

  return {
    rawLine: line,
    indent: parsed.indent,
    trailingWhitespace: parsed.trailingWhitespace,
    hasLeadingPipe: parsed.hasLeadingPipe,
    hasTrailingPipe: parsed.hasTrailingPipe,
    cells,
    extraRaw,
    dirty: false,
  };
}

/**
 * Parses a standard GFM pipe table into a lossless `TableModel`, or returns
 * `null` if the input is not a valid GFM pipe table.
 */
export function parseGfmTable(source: string, explicitLineEnding?: '\r\n' | '\n'): TableModel | null {
  const lineEnding: '\r\n' | '\n' = explicitLineEnding ?? (source.includes('\r\n') ? '\r\n' : '\n');
  const lines = source.split(/\r?\n/);
  if (lines.length < 2) return null;

  const headerParsed = splitPipeRow(lines[0]!);
  const delimiterParsed = splitPipeRow(lines[1]!);
  if (!headerParsed || !delimiterParsed) return null;
  if (headerParsed.rawCells.length === 0) return null;
  if (headerParsed.rawCells.length !== delimiterParsed.rawCells.length) return null;

  const delimiterCells: TableDelimiterCell[] = [];
  for (const rawCell of delimiterParsed.rawCells) {
    const alignment = parseAlignment(rawCell);
    if (!alignment) return null;
    delimiterCells.push({ raw: rawCell, alignment, dirty: false });
  }

  const columnCount = headerParsed.rawCells.length;
  const header: TableRowModel = {
    rawLine: lines[0]!,
    indent: headerParsed.indent,
    trailingWhitespace: headerParsed.trailingWhitespace,
    hasLeadingPipe: headerParsed.hasLeadingPipe,
    hasTrailingPipe: headerParsed.hasTrailingPipe,
    cells: headerParsed.rawCells.map((raw) => ({
      raw,
      text: unescapeTableCellText(raw),
      dirty: false,
    })),
    extraRaw: '',
    dirty: false,
  };

  const delimiter: TableDelimiterRowModel = {
    rawLine: lines[1]!,
    indent: delimiterParsed.indent,
    trailingWhitespace: delimiterParsed.trailingWhitespace,
    hasLeadingPipe: delimiterParsed.hasLeadingPipe,
    hasTrailingPipe: delimiterParsed.hasTrailingPipe,
    cells: delimiterCells,
    dirty: false,
  };

  const rows: TableRowModel[] = lines.slice(2).map((line) => buildRowModel(line, columnCount));

  return {
    lineEnding,
    header,
    delimiter,
    rows,
  };
}

function serializeRow(row: TableRowModel): string {
  if (!row.dirty) return row.rawLine;
  const count = row.cells.length;
  const parts = row.cells.map((cell, index) => {
    if (!cell.dirty) return cell.raw;
    return formatEditedCell(cell.text, row.hasLeadingPipe, row.hasTrailingPipe, index, count);
  });
  return (
    row.indent
    + (row.hasLeadingPipe ? '|' : '')
    + parts.join('|')
    + row.extraRaw
    + (row.hasTrailingPipe ? '|' : '')
    + row.trailingWhitespace
  );
}

function serializeDelimiter(delimiter: TableDelimiterRowModel): string {
  if (!delimiter.dirty) return delimiter.rawLine;
  const count = delimiter.cells.length;
  const parts = delimiter.cells.map((cell, index) => {
    if (!cell.dirty) return cell.raw;
    const formatted = formatDelimiterCell(cell.alignment);
    if (!delimiter.hasLeadingPipe && index === 0) return formatted.trimStart();
    if (!delimiter.hasTrailingPipe && index === count - 1) return formatted.trimEnd();
    return formatted;
  });
  return (
    delimiter.indent
    + (delimiter.hasLeadingPipe ? '|' : '')
    + parts.join('|')
    + (delimiter.hasTrailingPipe ? '|' : '')
    + delimiter.trailingWhitespace
  );
}

/** Serializes a `TableModel` into individual Markdown lines without line terminators. */
export function serializeGfmTableLines(model: TableModel): string[] {
  return [
    serializeRow(model.header),
    serializeDelimiter(model.delimiter),
    ...model.rows.map(serializeRow),
  ];
}

/** Serializes a `TableModel` back into GFM pipe-table Markdown, preserving line endings. */
export function serializeGfmTable(model: TableModel): string {
  return serializeGfmTableLines(model).join(model.lineEnding);
}

export function tableRowCount(model: TableModel): number {
  return 1 + model.rows.length;
}

export function tableColumnCount(model: TableModel): number {
  return model.header.cells.length;
}

export function getTableRow(model: TableModel, rowIndex: number): TableRowModel | null {
  if (rowIndex === 0) return model.header;
  const bodyIndex = rowIndex - 1;
  if (bodyIndex < 0 || bodyIndex >= model.rows.length) return null;
  return model.rows[bodyIndex] ?? null;
}

export function getTableCellText(model: TableModel, rowIndex: number, colIndex: number): string {
  const row = getTableRow(model, rowIndex);
  if (!row || colIndex < 0 || colIndex >= row.cells.length) return '';
  return row.cells[colIndex]?.text ?? '';
}

export function getTableColumnAlignment(model: TableModel, colIndex: number): TableAlignment {
  return model.delimiter.cells[colIndex]?.alignment ?? 'none';
}

export function alignmentToCssTextAlign(alignment: TableAlignment): 'start' | 'center' | 'end' {
  if (alignment === 'center') return 'center';
  if (alignment === 'right') return 'end';
  return 'start';
}

/**
 * Returns a new `TableModel` with the target cell updated, or returns the
 * original `model` reference untouched when the sanitized cell text did not
 * change. Untouched cells and rows stay byte-for-byte intact.
 */
export function updateTableCell(
  model: TableModel,
  rowIndex: number,
  colIndex: number,
  nextRawText: string,
): TableModel {
  const targetRow = getTableRow(model, rowIndex);
  if (!targetRow || colIndex < 0 || colIndex >= targetRow.cells.length) return model;

  const nextText = sanitizeTableCellText(nextRawText).trim();
  const existing = targetRow.cells[colIndex]!;
  if (existing.text === nextText) return model;

  const nextCells = targetRow.cells.map((cell, index) =>
    index === colIndex ? { ...cell, text: nextText, dirty: true } : cell,
  );
  const nextRow: TableRowModel = {
    ...targetRow,
    cells: nextCells,
    dirty: true,
  };

  if (rowIndex === 0) {
    return { ...model, header: nextRow };
  }
  const bodyIndex = rowIndex - 1;
  const nextRows = model.rows.map((row, index) => (index === bodyIndex ? nextRow : row));
  return { ...model, rows: nextRows };
}

/** Creates an empty body row matching the table's indentation (always with outer pipes so empty edge cells stay valid GFM). */
export function createEmptyTableRow(model: TableModel): TableRowModel {
  const colCount = tableColumnCount(model);
  const cells: TableCellModel[] = Array.from({ length: colCount }, () => ({
    raw: '  ',
    text: '',
    dirty: true,
  }));
  return {
    rawLine: '',
    indent: model.header.indent,
    trailingWhitespace: '',
    hasLeadingPipe: true,
    hasTrailingPipe: true,
    cells,
    extraRaw: '',
    dirty: true,
  };
}

/** Appends a new empty body row at the end of the table, preserving all prior rows byte-for-byte. */
export function appendTableRow(model: TableModel): TableModel {
  return {
    ...model,
    rows: [...model.rows, createEmptyTableRow(model)],
  };
}

/**
 * Inserts a new empty body row above logical `rowIndex` (must be a body row,
 * `>= 1`). Header row (`0`) cannot have a row inserted above it in GFM.
 * Untouched rows stay byte-for-byte intact.
 */
export function insertTableRowAbove(model: TableModel, rowIndex: number): TableModel {
  if (!Number.isInteger(rowIndex) || rowIndex < 1 || rowIndex > model.rows.length) return model;
  const bodyIndex = rowIndex - 1;
  const nextRows = [
    ...model.rows.slice(0, bodyIndex),
    createEmptyTableRow(model),
    ...model.rows.slice(bodyIndex),
  ];
  return { ...model, rows: nextRows };
}

/**
 * Inserts a new empty body row below logical `rowIndex` (`0` inserts as the
 * first body row; `>= 1` inserts immediately below that body row). Untouched
 * rows stay byte-for-byte intact.
 */
export function insertTableRowBelow(model: TableModel, rowIndex: number): TableModel {
  if (!Number.isInteger(rowIndex) || rowIndex < 0 || rowIndex > model.rows.length) return model;
  const insertAt = rowIndex;
  const nextRows = [
    ...model.rows.slice(0, insertAt),
    createEmptyTableRow(model),
    ...model.rows.slice(insertAt),
  ];
  return { ...model, rows: nextRows };
}

/**
 * Deletes the body row at logical `rowIndex` (`>= 1`). The header row (`0`)
 * cannot be deleted. Remaining rows stay byte-for-byte intact.
 */
export function deleteTableRow(model: TableModel, rowIndex: number): TableModel {
  if (!Number.isInteger(rowIndex) || rowIndex < 1 || rowIndex > model.rows.length) return model;
  const bodyIndex = rowIndex - 1;
  const nextRows = [
    ...model.rows.slice(0, bodyIndex),
    ...model.rows.slice(bodyIndex + 1),
  ];
  return { ...model, rows: nextRows };
}

function insertCellInRow(row: TableRowModel, atColIndex: number): TableRowModel {
  const newCell: TableCellModel = { raw: '  ', text: '', dirty: true };
  const nextCells = [
    ...row.cells.slice(0, atColIndex),
    newCell,
    ...row.cells.slice(atColIndex),
  ];
  // Inserting an empty column at an outer edge of a borderless pipe row needs
  // an explicit outer pipe so GFM does not drop the empty edge cell on re-parse.
  const hasLeadingPipe = row.hasLeadingPipe || atColIndex === 0;
  const hasTrailingPipe = row.hasTrailingPipe || atColIndex === row.cells.length;
  return {
    ...row,
    hasLeadingPipe,
    hasTrailingPipe,
    cells: nextCells,
    dirty: true,
  };
}

/**
 * Inserts a new empty column at `atColIndex` (`0..columnCount`), preserving
 * untouched cells and untouched delimiter cells byte-for-byte.
 */
export function insertTableColumn(model: TableModel, atColIndex: number): TableModel {
  const colCount = tableColumnCount(model);
  if (!Number.isInteger(atColIndex) || atColIndex < 0 || atColIndex > colCount) return model;

  const nextDelimiterCell: TableDelimiterCell = {
    raw: ' --- ',
    alignment: 'none',
    dirty: true,
  };
  const nextDelimiter: TableDelimiterRowModel = {
    ...model.delimiter,
    hasLeadingPipe: model.delimiter.hasLeadingPipe || atColIndex === 0,
    hasTrailingPipe: model.delimiter.hasTrailingPipe || atColIndex === colCount,
    cells: [
      ...model.delimiter.cells.slice(0, atColIndex),
      nextDelimiterCell,
      ...model.delimiter.cells.slice(atColIndex),
    ],
    dirty: true,
  };

  return {
    ...model,
    header: insertCellInRow(model.header, atColIndex),
    delimiter: nextDelimiter,
    rows: model.rows.map((row) => insertCellInRow(row, atColIndex)),
  };
}

/** Inserts a new empty column immediately to the left of `colIndex`. */
export function insertTableColumnLeft(model: TableModel, colIndex: number): TableModel {
  const colCount = tableColumnCount(model);
  if (!Number.isInteger(colIndex) || colIndex < 0 || colIndex >= colCount) return model;
  return insertTableColumn(model, colIndex);
}

/** Inserts a new empty column immediately to the right of `colIndex`. */
export function insertTableColumnRight(model: TableModel, colIndex: number): TableModel {
  const colCount = tableColumnCount(model);
  if (!Number.isInteger(colIndex) || colIndex < 0 || colIndex >= colCount) return model;
  return insertTableColumn(model, colIndex + 1);
}

function removeCellInRow(row: TableRowModel, colIndex: number): TableRowModel {
  const nextCells = [
    ...row.cells.slice(0, colIndex),
    ...row.cells.slice(colIndex + 1),
  ];
  const needsOuterPipes = nextCells.length === 1;
  // On borderless rows, an empty first/last remaining cell would be re-parsed
  // as a leading/trailing pipe delimiter unless outer pipes are added.
  const needsLeadingPipe = needsOuterPipes || nextCells[0]?.text === '';
  const needsTrailingPipe = needsOuterPipes || nextCells[nextCells.length - 1]?.text === '';
  return {
    ...row,
    hasLeadingPipe: row.hasLeadingPipe || needsLeadingPipe,
    hasTrailingPipe: row.hasTrailingPipe || needsTrailingPipe,
    cells: nextCells,
    dirty: true,
  };
}

/**
 * Deletes column `colIndex` when more than one column exists, preserving
 * untouched cells and untouched delimiter cells byte-for-byte.
 */
export function deleteTableColumn(model: TableModel, colIndex: number): TableModel {
  const colCount = tableColumnCount(model);
  if (colCount <= 1 || !Number.isInteger(colIndex) || colIndex < 0 || colIndex >= colCount) {
    return model;
  }

  const nextDelimiterCells = [
    ...model.delimiter.cells.slice(0, colIndex),
    ...model.delimiter.cells.slice(colIndex + 1),
  ];
  const needsOuterPipes = nextDelimiterCells.length === 1;
  const nextDelimiter: TableDelimiterRowModel = {
    ...model.delimiter,
    hasLeadingPipe: needsOuterPipes ? true : model.delimiter.hasLeadingPipe,
    hasTrailingPipe: needsOuterPipes ? true : model.delimiter.hasTrailingPipe,
    cells: nextDelimiterCells,
    dirty: true,
  };

  return {
    ...model,
    header: removeCellInRow(model.header, colIndex),
    delimiter: nextDelimiter,
    rows: model.rows.map((row) => removeCellInRow(row, colIndex)),
  };
}

/**
 * Updates column `colIndex`'s alignment in the delimiter row (`:---`, `:---:`,
 * `---:`, or `---`), leaving the header, every body row, and all other
 * delimiter cells untouched byte-for-byte.
 */
export function setTableColumnAlignment(
  model: TableModel,
  colIndex: number,
  alignment: TableAlignment,
): TableModel {
  if (!Number.isInteger(colIndex) || colIndex < 0 || colIndex >= model.delimiter.cells.length) {
    return model;
  }
  const existing = model.delimiter.cells[colIndex]!;
  if (existing.alignment === alignment) return model;

  const nextCells = model.delimiter.cells.map((cell, index) =>
    index === colIndex ? { ...cell, alignment, dirty: true } : cell,
  );
  return {
    ...model,
    delimiter: {
      ...model.delimiter,
      cells: nextCells,
      dirty: true,
    },
  };
}

/**
 * Computes the character offset of cell `(rowIndex, colIndex)`'s content start
 * relative to the start of the serialized table. Pass `lineBreakLength = 1` for
 * CodeMirror `EditorState` document offsets (which always represent line breaks
 * as length 1 regardless of CRLF serialization).
 */
export function getCellMarkdownOffset(
  model: TableModel,
  rowIndex: number,
  colIndex: number,
  lineBreakLength = 1,
): number {
  const lines = serializeGfmTableLines(model);
  const targetLineIndex = rowIndex === 0 ? 0 : Math.min(rowIndex + 1, lines.length - 1);
  let offset = 0;
  for (let i = 0; i < targetLineIndex; i++) {
    offset += lines[i]!.length + lineBreakLength;
  }

  const line = lines[targetLineIndex] ?? '';
  const parsed = splitPipeRow(line);
  if (!parsed) return offset;

  let lineOffset = parsed.indent.length + (parsed.hasLeadingPipe ? 1 : 0);
  const clampedCol = Math.max(0, Math.min(colIndex, parsed.rawCells.length - 1));
  for (let c = 0; c < clampedCol; c++) {
    lineOffset += parsed.rawCells[c]!.length + 1; // +1 for '|'
  }
  const rawCell = parsed.rawCells[clampedCol] ?? '';
  const leadingSpaces = /^[ \t]*/.exec(rawCell)?.[0].length ?? 0;
  const contentOffset = leadingSpaces < rawCell.length
    ? leadingSpaces
    : Math.min(1, rawCell.length);

  return offset + lineOffset + contentOffset;
}
