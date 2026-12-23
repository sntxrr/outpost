export const MAX_PREVIEW_BYTES = 2 * 1024 * 1024;
export const MAX_TABLE_ROWS = 1000;
export const HIGHLIGHT_BYTE_LIMIT = 200 * 1024;
export const HIGHLIGHT_LINE_LIMIT = 4000;

export type TokenKind = 'plain' | 'comment' | 'string' | 'keyword' | 'tag' | 'attr' | 'number' | 'key';

export interface SourceToken {
  kind: TokenKind;
  text: string;
}

export interface ParsedTable {
  headers: string[];
  rows: string[][];
  rowTruncated: boolean;
  byteTruncated: boolean;
  shownRows: number;
}

export function parseContentRangeTotal(header: string | null): number | null {
  if (!header) return null;
  const slash = header.lastIndexOf('/');
  if (slash < 0) return null;
  const raw = header.slice(slash + 1).trim();
  if (!/^\d+$/u.test(raw)) return null;
  const total = Number(raw);
  return Number.isSafeInteger(total) ? total : null;
}

/**
 * Decodes bounded UTF-8 bytes, trimming a partial trailing multi-byte sequence
 * when a byte-range cap sliced through a character boundary.
 */
export function decodeBoundedText(bytes: Uint8Array, truncated: boolean): string {
  let end = bytes.length;
  if (truncated && end > 0) {
    let lead = end - 1;
    let continuations = 0;
    while (lead >= 0 && continuations < 3 && (bytes[lead]! & 0xc0) === 0x80) {
      lead -= 1;
      continuations += 1;
    }
    if (lead >= 0) {
      const b = bytes[lead]!;
      const expected =
        (b & 0x80) === 0 ? 1 :
        (b & 0xe0) === 0xc0 ? 2 :
        (b & 0xf0) === 0xe0 ? 3 :
        (b & 0xf8) === 0xf0 ? 4 : 1;
      if (end - lead < expected) {
        end = lead;
      }
    }
  }
  return new TextDecoder('utf-8').decode(end === bytes.length ? bytes : bytes.subarray(0, end));
}

/**
 * Parses RFC 4180 CSV or TSV text into a bounded table with at most maxRows
 * data rows after the header row. When byteTruncated is true, drops an
 * incomplete trailing fragment after the last newline so half-cut lines are
 * not displayed as corrupted rows.
 */
export function parseDelimitedTable(
  raw: string,
  delimiter: ',' | '\t',
  maxRows = MAX_TABLE_ROWS,
  byteTruncated = false,
): ParsedTable {
  let text = raw.startsWith('\uFEFF') ? raw.slice(1) : raw;
  if (byteTruncated) {
    const lastLF = text.lastIndexOf('\n');
    const lastCR = text.lastIndexOf('\r');
    const cut = Math.max(lastLF, lastCR);
    if (cut >= 0) {
      text = text.slice(0, cut + 1);
    }
  }
  if (!text.length) {
    return { headers: [], rows: [], rowTruncated: false, byteTruncated, shownRows: 0 };
  }

  const parsedRows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let rowTruncated = false;

  const pushRow = () => {
    row.push(field);
    field = '';
    parsedRows.push(row);
    row = [];
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"' && field.length === 0) {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') {
        i += 1;
      }
      // Ignore a trailing blank line right at EOF.
      if (row.length === 0 && field.length === 0 && i === text.length - 1) {
        break;
      }
      pushRow();
      // Header row + maxRows data rows; stop as soon as one extra row exists.
      if (parsedRows.length > maxRows + 1) {
        parsedRows.pop();
        rowTruncated = true;
        break;
      }
    } else {
      field += ch;
    }
  }

  if (!rowTruncated && (row.length > 0 || field.length > 0)) {
    pushRow();
    if (parsedRows.length > maxRows + 1) {
      parsedRows.pop();
      rowTruncated = true;
    }
  }

  if (parsedRows.length === 0) {
    return { headers: [], rows: [], rowTruncated: false, byteTruncated, shownRows: 0 };
  }

  const rawHeaders = parsedRows[0]!;
  const dataRows = parsedRows.slice(1);
  let width = rawHeaders.length;
  for (const r of dataRows) {
    if (r.length > width) width = r.length;
  }

  const headers = Array.from({ length: width }, (_, index) => {
    const label = rawHeaders[index]?.trim() ?? '';
    return label || `Column ${index + 1}`;
  });
  const rows = dataRows.map((r) => (r.length === width ? r : [...r, ...Array<string>(width - r.length).fill('')]));

  return {
    headers,
    rows,
    rowTruncated,
    byteTruncated,
    shownRows: rows.length,
  };
}

const KEYWORDS: Record<string, ReadonlySet<string>> = {
  javascript: new Set(['async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'default', 'delete', 'do', 'else', 'export', 'extends', 'false', 'finally', 'for', 'from', 'function', 'if', 'import', 'in', 'instanceof', 'let', 'new', 'null', 'of', 'return', 'static', 'super', 'switch', 'this', 'throw', 'true', 'try', 'typeof', 'undefined', 'var', 'void', 'while', 'yield']),
  typescript: new Set(['as', 'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'default', 'delete', 'do', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'for', 'from', 'function', 'if', 'implements', 'import', 'in', 'instanceof', 'interface', 'keyof', 'let', 'namespace', 'new', 'null', 'of', 'private', 'protected', 'public', 'readonly', 'return', 'static', 'super', 'switch', 'this', 'throw', 'true', 'try', 'type', 'typeof', 'undefined', 'var', 'void', 'while']),
  go: new Set(['break', 'case', 'chan', 'const', 'continue', 'default', 'defer', 'else', 'fallthrough', 'false', 'for', 'func', 'go', 'goto', 'if', 'import', 'interface', 'map', 'nil', 'package', 'range', 'return', 'select', 'struct', 'switch', 'true', 'type', 'var']),
  python: new Set(['and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue', 'def', 'del', 'elif', 'else', 'except', 'False', 'finally', 'for', 'from', 'global', 'if', 'import', 'in', 'is', 'lambda', 'None', 'nonlocal', 'not', 'or', 'pass', 'raise', 'return', 'True', 'try', 'while', 'with', 'yield']),
  rust: new Set(['as', 'async', 'await', 'break', 'const', 'continue', 'crate', 'else', 'enum', 'extern', 'false', 'fn', 'for', 'if', 'impl', 'in', 'let', 'loop', 'match', 'mod', 'move', 'mut', 'pub', 'ref', 'return', 'self', 'Self', 'static', 'struct', 'super', 'trait', 'true', 'type', 'unsafe', 'use', 'where', 'while']),
  sql: new Set(['SELECT', 'FROM', 'WHERE', 'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE', 'CREATE', 'TABLE', 'INDEX', 'DROP', 'ALTER', 'JOIN', 'LEFT', 'RIGHT', 'INNER', 'OUTER', 'ON', 'AS', 'AND', 'OR', 'NOT', 'NULL', 'ORDER', 'BY', 'GROUP', 'HAVING', 'LIMIT', 'OFFSET', 'DISTINCT', 'UNION', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'select', 'from', 'where', 'insert', 'into', 'values', 'update', 'set', 'delete', 'create', 'table', 'join', 'on', 'as', 'and', 'or', 'not', 'null', 'order', 'by', 'group', 'limit']),
  shell: new Set(['case', 'do', 'done', 'elif', 'else', 'esac', 'export', 'fi', 'for', 'function', 'if', 'in', 'local', 'readonly', 'return', 'set', 'then', 'until', 'while']),
  c: new Set(['auto', 'break', 'case', 'char', 'const', 'continue', 'default', 'do', 'double', 'else', 'enum', 'extern', 'float', 'for', 'goto', 'if', 'int', 'long', 'register', 'return', 'short', 'signed', 'sizeof', 'static', 'struct', 'switch', 'typedef', 'union', 'unsigned', 'void', 'volatile', 'while']),
  java: new Set(['abstract', 'boolean', 'break', 'byte', 'case', 'catch', 'char', 'class', 'continue', 'default', 'do', 'double', 'else', 'enum', 'extends', 'false', 'final', 'finally', 'float', 'for', 'if', 'implements', 'import', 'instanceof', 'int', 'interface', 'long', 'new', 'null', 'package', 'private', 'protected', 'public', 'return', 'short', 'static', 'super', 'switch', 'this', 'throw', 'throws', 'true', 'try', 'void', 'while']),
};

function tokenizeMarkupLine(line: string): SourceToken[] {
  const tokens: SourceToken[] = [];
  const pattern = /<!--[\s\S]*?(?:-->|$)|<!DOCTYPE[^>]*>|<\/?[a-zA-Z][\w:-]*|\/?>|[a-zA-Z_:][\w:.-]*(?=\s*=)|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/gu;
  let last = 0;
  for (const match of line.matchAll(pattern)) {
    const start = match.index ?? 0;
    const text = match[0];
    if (start > last) {
      tokens.push({ kind: 'plain', text: line.slice(last, start) });
    }
    let kind: TokenKind = 'plain';
    if (text.startsWith('<!--')) kind = 'comment';
    else if (text.startsWith('<!DOCTYPE') || text.startsWith('<!doctype') || text.startsWith('<') || text === '>' || text === '/>') kind = 'tag';
    else if (text.startsWith('"') || text.startsWith("'")) kind = 'string';
    else kind = 'attr';
    tokens.push({ kind, text });
    last = start + text.length;
  }
  if (last < line.length) {
    tokens.push({ kind: 'plain', text: line.slice(last) });
  }
  return tokens.length ? tokens : [{ kind: 'plain', text: '' }];
}

function tokenizeJSONLine(line: string): SourceToken[] {
  const tokens: SourceToken[] = [];
  const pattern = /"(?:[^"\\]|\\.)*"(?=\s*:)|"(?:[^"\\]|\\.)*"|\b(?:true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/gu;
  let last = 0;
  for (const match of line.matchAll(pattern)) {
    const start = match.index ?? 0;
    const text = match[0];
    if (start > last) tokens.push({ kind: 'plain', text: line.slice(last, start) });
    let kind: TokenKind = 'number';
    if (text.startsWith('"')) {
      const rest = line.slice(start + text.length);
      kind = /^\s*:/u.test(rest) ? 'key' : 'string';
    } else if (text === 'true' || text === 'false' || text === 'null') {
      kind = 'keyword';
    }
    tokens.push({ kind, text });
    last = start + text.length;
  }
  if (last < line.length) tokens.push({ kind: 'plain', text: line.slice(last) });
  return tokens.length ? tokens : [{ kind: 'plain', text: '' }];
}

function tokenizeCodeLine(line: string, language: string): SourceToken[] {
  const tokens: SourceToken[] = [];
  const hashComment = language === 'python' || language === 'shell' || language === 'yaml' || language === 'toml';
  const sqlComment = language === 'sql';
  const keywords = KEYWORDS[language];
  const pattern = hashComment
    ? /#.*$|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\b\d+(?:\.\d+)?\b|\b[A-Za-z_]\w*\b/gu
    : sqlComment
      ? /--.*$|'(?:[^']|'')*'|\b\d+(?:\.\d+)?\b|\b[A-Za-z_]\w*\b/gu
      : /\/\/.*$|\/\*[\s\S]*?(?:\*\/|$)|`(?:[^`\\]|\\.)*`|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\b\d+(?:\.\d+)?\b|\b[A-Za-z_]\w*\b/gu;
  let last = 0;
  for (const match of line.matchAll(pattern)) {
    const start = match.index ?? 0;
    const text = match[0];
    if (start > last) tokens.push({ kind: 'plain', text: line.slice(last, start) });
    let kind: TokenKind = 'plain';
    if (text.startsWith('//') || text.startsWith('/*') || (hashComment && text.startsWith('#')) || (sqlComment && text.startsWith('--'))) {
      kind = 'comment';
    } else if (text.startsWith('"') || text.startsWith("'") || text.startsWith('`')) {
      kind = 'string';
    } else if (/^\d/u.test(text)) {
      kind = 'number';
    } else if (keywords?.has(text)) {
      kind = 'keyword';
    }
    tokens.push({ kind, text });
    last = start + text.length;
  }
  if (last < line.length) tokens.push({ kind: 'plain', text: line.slice(last) });
  return tokens.length ? tokens : [{ kind: 'plain', text: '' }];
}

/**
 * Splits source text into lines of safe React-renderable tokens.
 * Returns null for large files above HIGHLIGHT_BYTE_LIMIT or
 * HIGHLIGHT_LINE_LIMIT so callers render a single plain <pre><code> text node
 * instead of hundreds of thousands of DOM spans.
 */
export function tokenizeSource(text: string, language?: string): SourceToken[][] | null {
  if (text.length > HIGHLIGHT_BYTE_LIMIT) {
    return null;
  }
  const normalized = text.replace(/\r\n?/gu, '\n');
  const lines = normalized.split('\n');
  if (lines.length > HIGHLIGHT_LINE_LIMIT) {
    return null;
  }
  if (!language) {
    return lines.map((line) => [{ kind: 'plain', text: line }]);
  }
  if (language === 'html' || language === 'xml') {
    return lines.map(tokenizeMarkupLine);
  }
  if (language === 'json') {
    return lines.map(tokenizeJSONLine);
  }
  if (language in KEYWORDS || language === 'css' || language === 'yaml' || language === 'toml') {
    return lines.map((line) => tokenizeCodeLine(line, language));
  }
  return lines.map((line) => [{ kind: 'plain', text: line }]);
}
