/*
 * Markdown formatting commands shared by the formatting bar, the selection
 * toolbar and the keyboard (Ctrl+B, Ctrl+I). They write plain Markdown and
 * work the same in Styled and Raw mode.
 *
 * Inline styles toggle: with the caret just inside the closing marks, the
 * command steps out of them, so Ctrl+B, type, Ctrl+B leaves `**text**`.
 */
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import { isolateHistory } from '@codemirror/commands';
import { EditorSelection, Text, type ChangeSpec, type EditorState, type SelectionRange, type StateCommand } from '@codemirror/state';
import type { SyntaxNode } from '@lezer/common';
import {
  focusTableCellEffect,
  interactiveTableEditorEnabled,
  isPosInInteractiveTable,
  isSelectionInInteractiveTable,
} from './table-editor';

export const inlineFormats = {
  bold: { label: 'Bold', glyph: 'B', open: '**', close: '**', node: 'StrongEmphasis', shortcut: 'mod+b' },
  italic: { label: 'Italic', glyph: 'I', open: '*', close: '*', node: 'Emphasis', shortcut: 'mod+i' },
  strike: { label: 'Strikethrough', glyph: 'S', open: '~~', close: '~~', node: 'Strikethrough', shortcut: '' },
  highlight: { label: 'Highlight', glyph: 'H', open: '==', close: '==', node: 'ObsidianHighlight', shortcut: '' },
  code: { label: 'Inline code', glyph: '</>', open: '`', close: '`', node: 'InlineCode', shortcut: '' },
  wikilink: { label: 'Link to note', glyph: '[[ ]]', open: '[[', close: ']]', node: 'ObsidianWikilink', shortcut: '' },
} as const;

export type InlineFormat = keyof typeof inlineFormats;

function tree(state: EditorState) {
  return ensureSyntaxTree(state, state.doc.length, 50) ?? syntaxTree(state);
}

/** The innermost node named `name` that holds the whole range. */
function enclosing(state: EditorState, range: SelectionRange, name: string): SyntaxNode | null {
  for (const side of [-1, 1] as const) {
    for (let node: SyntaxNode | null = tree(state).resolveInner(range.from, side); node; node = node.parent) {
      if (node.name !== name) continue;
      // A bare caret just outside the marks is not inside the style.
      if (range.empty ? node.from < range.from && range.from < node.to : node.from <= range.from && node.to >= range.to) return node;
    }
  }
  return null;
}

/** The marks at each end of an inline node, such as `**` … `**`. */
function marks(node: SyntaxNode) {
  const first = node.firstChild;
  const last = node.lastChild;
  if (!first || !last || first === last && first.from === node.from && first.to === node.to) return null;
  return { openEnd: first.to, closeStart: last.from };
}

/**
 * Marks turned on with the caret between them, `**|**` or `**word |**`, that
 * Markdown does not read as a style yet. Returns where the typed text starts.
 */
export function pendingStart(state: EditorState, range: SelectionRange, open: string, close: string) {
  if (!range.empty) return -1;
  const line = state.doc.lineAt(range.head);
  const before = state.sliceDoc(line.from, range.head);
  const after = state.sliceDoc(range.head, line.to);
  if (!after.startsWith(close)) return -1;
  const index = before.lastIndexOf(open);
  if (index < 0) return -1;
  // A single `*` must not be half of a `**` pair.
  if (open.length === 1 && (before[index - 1] === open || after[close.length] === close)) return -1;
  return line.from + index + open.length;
}

export function inlineActive(state: EditorState, format: InlineFormat) {
  const { node, open, close } = inlineFormats[format];
  const range = state.selection.main;
  return enclosing(state, range, node) !== null || (format !== 'wikilink' && pendingStart(state, range, open, close) >= 0);
}

function codeDelimiters(text: string) {
  let longest = 0;
  for (const [run] of text.matchAll(/`+/g)) longest = Math.max(run.length, longest);
  const delimiter = '`'.repeat(longest + 1);
  const needsPadding = text.startsWith('`') || text.endsWith('`')
    || (text.startsWith(' ') && text.endsWith(' ') && /[^ ]/.test(text));
  const padding = needsPadding ? ' ' : '';
  return { open: delimiter + padding, close: padding + delimiter };
}

export function formatSelection(format: InlineFormat): StateCommand {
  return ({ state, dispatch }) => {
    if (state.readOnly || isSelectionInInteractiveTable(state)) return false;
    const spec = inlineFormats[format];
    const transaction = state.changeByRange((range) => {
      const node = format === 'wikilink' ? null : enclosing(state, range, spec.node);
      const ends = node && marks(node);
      if (node && ends) {
        // Caret at the end of the styled text: step out past the closing marks.
        if (range.empty && range.head === ends.closeStart) {
          return { range: EditorSelection.cursor(node.to) };
        }
        // Otherwise turn the style off for the whole run.
        const changes: ChangeSpec[] = [{ from: node.from, to: ends.openEnd }, { from: ends.closeStart, to: node.to }];
        const openLength = ends.openEnd - node.from;
        const map = (position: number) => position <= ends.openEnd
          ? Math.max(node.from, position - openLength)
          : Math.min(position, ends.closeStart) - openLength;
        return { changes, range: EditorSelection.range(map(range.anchor), map(range.head)) };
      }

      let open: string = spec.open;
      let close: string = spec.close;
      const text = state.sliceDoc(range.from, range.to);
      if (format === 'code' && text) ({ open, close } = codeDelimiters(text));
      if (range.empty) {
        const line = state.doc.lineAt(range.head);
        const before = state.sliceDoc(line.from, range.head);
        const after = state.sliceDoc(range.head, line.to);
        // Turned on and straight off again with nothing typed: remove the empty marks.
        if (format !== 'wikilink' && before.endsWith(open) && after.startsWith(close)
          && !(open.length === 1 && (before.endsWith(open + open) || after.startsWith(close + close)))) {
          return {
            changes: { from: range.head - open.length, to: range.head + close.length },
            range: EditorSelection.cursor(range.head - open.length),
          };
        }
        // Typed between marks Markdown does not count as a style yet, such as
        // `**word |**`: step out, moving trailing spaces outside the marks.
        const start = format === 'wikilink' ? -1 : pendingStart(state, range, open, close);
        if (start >= 0) {
          const typed = state.sliceDoc(start, range.head);
          const trimmed = typed.trimEnd();
          if (trimmed.length === typed.length) return { range: EditorSelection.cursor(range.head + close.length) };
          const spaces = typed.slice(trimmed.length);
          return {
            changes: [{ from: start + trimmed.length, to: range.head }, { from: range.head + close.length, insert: spaces }],
            range: EditorSelection.cursor(range.head + close.length),
          };
        }
        if (format === 'wikilink') {
          const placeholder = 'Note';
          const start = range.from + open.length;
          return {
            changes: { from: range.from, insert: open + placeholder + close },
            range: EditorSelection.range(start, start + placeholder.length),
          };
        }
        return {
          changes: { from: range.from, insert: open + close },
          range: EditorSelection.cursor(range.from + open.length),
        };
      }
      return {
        changes: [{ from: range.from, insert: open }, { from: range.to, insert: close }],
        range: EditorSelection.range(range.anchor + open.length, range.head + open.length),
      };
    });
    dispatch(state.update({ ...transaction, userEvent: 'input', annotations: isolateHistory.of('full'), scrollIntoView: true }));
    return true;
  };
}

/** A Markdown link: wraps the selection as the link text and selects the address to type. */
export const insertLink: StateCommand = ({ state, dispatch }) => {
  if (state.readOnly || isSelectionInInteractiveTable(state)) return false;
  const transaction = state.changeByRange((range) => {
    const address = 'https://';
    if (range.empty) {
      const text = 'link text';
      const insert = `[${text}](${address})`;
      const start = range.from + text.length + 3;
      return {
        changes: { from: range.from, to: range.to, insert },
        range: EditorSelection.range(start, start + address.length),
      };
    }
    const raw = state.sliceDoc(range.from, range.to);
    const lead = /^\s+/.exec(raw)?.[0] ?? '';
    const trail = /\s+$/.exec(raw)?.[0] ?? '';
    const trimmed = raw.slice(lead.length, raw.length - trail.length);
    const hasInner = trimmed.length > 0;
    const text = hasInner ? trimmed : raw;
    const prefix = hasInner ? lead : '';
    const suffix = hasInner ? trail : '';
    const insert = `${prefix}[${text}](${address})${suffix}`;
    // Positions count a CRLF line break as one, so measure LF-normalized length.
    const prefixPositions = prefix.replace(/\r\n/g, '\n').length;
    const textPositions = text.replace(/\r\n/g, '\n').length;
    const start = range.from + prefixPositions + textPositions + 3;
    return {
      changes: { from: range.from, to: range.to, insert },
      range: EditorSelection.range(start, start + address.length),
    };
  });
  dispatch(state.update({ ...transaction, userEvent: 'input', annotations: isolateHistory.of('full'), scrollIntoView: true }));
  return true;
};

/**
 * Inserts a Markdown horizontal rule (`---`) with clean blank-line separation
 * from adjacent content (avoiding Setext heading ambiguity above) and places
 * the caret onto a fresh empty line below in a single Undo step.
 */
export const insertHorizontalRule: StateCommand = ({ state, dispatch }) => {
  if (state.readOnly) return false;
  const { doc } = state;
  const { from, to } = state.selection.main;
  const isBlank = (text: string) => text.replace(/\r$/, '').trim() === '';

  const hitTable = findEnclosingTableBlock(state, from, to);
  if (hitTable) {
    const tableEndLine = doc.lineAt(hitTable.to);
    let replaceFrom: number;
    let replaceTo: number;
    let linesBefore: string[];
    let linesAfter: string[];
    let caretAdvanceAfterHR: number;

    if (tableEndLine.number === doc.lines) {
      replaceFrom = hitTable.to;
      replaceTo = hitTable.to;
      linesBefore = ['', ''];
      linesAfter = ['', ''];
      caretAdvanceAfterHR = 2;
    } else {
      const nextLine = doc.line(tableEndLine.number + 1);
      if (isBlank(nextLine.text)) {
        replaceFrom = nextLine.from;
        replaceTo = nextLine.to;
        linesBefore = [''];
        if (nextLine.number < doc.lines) {
          const afterBlank = doc.line(nextLine.number + 1);
          if (isBlank(afterBlank.text)) {
            if (afterBlank.number === doc.lines) {
              linesAfter = [''];
              caretAdvanceAfterHR = 2;
            } else {
              linesAfter = [];
              caretAdvanceAfterHR = 1;
            }
          } else {
            linesAfter = [''];
            caretAdvanceAfterHR = 1;
          }
        } else {
          linesAfter = ['', ''];
          caretAdvanceAfterHR = 2;
        }
      } else {
        replaceFrom = hitTable.to;
        replaceTo = hitTable.to;
        linesBefore = ['', ''];
        linesAfter = [''];
        caretAdvanceAfterHR = 1;
      }
    }

    const insert = Text.of([...linesBefore, '---', ...linesAfter]);
    const hrEnd = replaceFrom + linesBefore.length + 3;
    const caret = hrEnd + caretAdvanceAfterHR;

    dispatch(state.update({
      changes: { from: replaceFrom, to: replaceTo, insert },
      selection: EditorSelection.cursor(caret),
      userEvent: 'input',
      annotations: isolateHistory.of('full'),
      scrollIntoView: true,
    }));
    return true;
  }

  const startLine = doc.lineAt(from);
  const endLine = doc.lineAt(to);

  const beforeSlice = doc.sliceString(startLine.from, from);
  const afterSlice = doc.sliceString(to, endLine.to);
  const hasBeforeOnLine = !isBlank(beforeSlice);
  const hasAfterOnLine = !isBlank(afterSlice);

  // Clear whitespace-only edges and horizontal spaces touching a mid-line cut
  // so `---` starts at column 0 and remaining text never gets trailing spaces
  // or 4-space indented code block formatting.
  const trailingBeforeSpaces = hasBeforeOnLine ? /[ \t]+$/.exec(beforeSlice)?.[0].length ?? 0 : 0;
  const leadingAfterSpaces = hasAfterOnLine ? /^[ \t]+/.exec(afterSlice)?.[0].length ?? 0 : 0;
  const replaceFrom = hasBeforeOnLine ? from - trailingBeforeSpaces : startLine.from;
  const replaceTo = hasAfterOnLine ? to + leadingAfterSpaces : endLine.to;

  const linesBefore: string[] = [];
  if (hasBeforeOnLine) {
    linesBefore.push('', '');
  } else if (startLine.number === 1) {
    // Keep `---` off line 1 so YAML frontmatter parsers never treat it as an
    // unclosed frontmatter opening fence.
    linesBefore.push('');
  } else if (!isBlank(doc.line(startLine.number - 1).text)) {
    linesBefore.push('');
  }

  let linesAfter: string[];
  let caretAdvanceAfterHR: number;

  if (hasAfterOnLine) {
    linesAfter = ['', ''];
    caretAdvanceAfterHR = 1;
  } else if (endLine.number < doc.lines) {
    const nextLine = doc.line(endLine.number + 1);
    if (isBlank(nextLine.text)) {
      if (nextLine.number < doc.lines) {
        const afterBlank = doc.line(nextLine.number + 1);
        linesAfter = [];
        caretAdvanceAfterHR = isBlank(afterBlank.text) ? nextLine.length + 2 : 1;
      } else {
        // Single trailing empty line at document end (`...\n`): keep a blank
        // separator after `---` and land on a fresh line below it.
        linesAfter = [''];
        caretAdvanceAfterHR = 2;
      }
    } else {
      linesAfter = [''];
      caretAdvanceAfterHR = 1;
    }
  } else {
    linesAfter = ['', ''];
    caretAdvanceAfterHR = 2;
  }

  const insert = Text.of([...linesBefore, '---', ...linesAfter]);
  const hrEnd = replaceFrom + linesBefore.length + 3;
  const caret = hrEnd + caretAdvanceAfterHR;

  dispatch(state.update({
    changes: { from: replaceFrom, to: replaceTo, insert },
    selection: EditorSelection.cursor(caret),
    userEvent: 'input',
    annotations: isolateHistory.of('full'),
    scrollIntoView: true,
  }));
  return true;
};

const DEFAULT_TABLE_HEADER_A = 'Column A';
const DEFAULT_TABLE_LINES = [
  `| ${DEFAULT_TABLE_HEADER_A} | Column B |`,
  '| --- | --- |',
  '|  |  |',
] as const;

function findEnclosingTableBlock(state: EditorState, from: number, to: number): { from: number; to: number } | null {
  const syntax = tree(state);
  let found: SyntaxNode | null = null;
  syntax.iterate({
    from,
    to,
    enter({ name, node }) {
      if (name === 'Table') {
        found = node;
        return false;
      }
    },
  });
  if (!found) {
    for (const pos of [from, to]) {
      for (const side of [-1, 1] as const) {
        for (let node: SyntaxNode | null = syntax.resolveInner(pos, side); node; node = node.parent) {
          if (node.name === 'Table') {
            found = node;
            break;
          }
        }
        if (found) break;
      }
      if (found) break;
    }
  }
  if (!found) return null;
  // If the table sits inside a container block (e.g. a blockquote), exit the
  // enclosing container so inserting a new table never splits the container.
  let block: SyntaxNode = found;
  while (block.parent && block.parent.name !== 'Document') {
    block = block.parent;
  }
  return {
    from: state.doc.lineAt(block.from).from,
    to: block.to,
  };
}

/**
 * Inserts a clean 2x2 GFM Markdown table with blank-line separation from
 * adjacent content (preserving CRLF line endings) in a single Undo step,
 * selecting the first header cell in Raw mode and focusing it directly in the
 * interactive Styled Table Editor.
 */
export const insertTable: StateCommand = ({ state, dispatch }) => {
  if (state.readOnly) return false;
  const { doc } = state;
  const { from, to } = state.selection.main;
  const isBlank = (text: string) => text.replace(/\r$/, '').trim() === '';

  const hitTable = findEnclosingTableBlock(state, from, to);

  let replaceFrom: number;
  let replaceTo: number;
  let linesBefore: string[];
  let linesAfter: string[];

  if (hitTable) {
    const endLine = doc.lineAt(hitTable.to);
    if (endLine.number < doc.lines && isBlank(doc.line(endLine.number + 1).text)) {
      const blankLine = doc.line(endLine.number + 1);
      replaceFrom = blankLine.to;
      replaceTo = blankLine.to;
      linesBefore = [''];
      linesAfter = blankLine.number < doc.lines && !isBlank(doc.line(blankLine.number + 1).text) ? [''] : [];
    } else {
      replaceFrom = hitTable.to;
      replaceTo = hitTable.to;
      linesBefore = ['', ''];
      linesAfter = endLine.number < doc.lines && !isBlank(doc.line(endLine.number + 1).text) ? [''] : [];
    }
  } else {
    const startLine = doc.lineAt(from);
    const endLine = doc.lineAt(to);
    const beforeSlice = doc.sliceString(startLine.from, from);
    const afterSlice = doc.sliceString(to, endLine.to);
    const hasBeforeOnLine = !isBlank(beforeSlice);
    const hasAfterOnLine = !isBlank(afterSlice);

    const trailingBeforeSpaces = hasBeforeOnLine ? /[ \t]+$/.exec(beforeSlice)?.[0].length ?? 0 : 0;
    const leadingAfterSpaces = hasAfterOnLine ? /^[ \t]+/.exec(afterSlice)?.[0].length ?? 0 : 0;
    replaceFrom = hasBeforeOnLine ? from - trailingBeforeSpaces : startLine.from;
    replaceTo = hasAfterOnLine ? to + leadingAfterSpaces : endLine.to;

    linesBefore = [];
    if (hasBeforeOnLine) {
      linesBefore.push('', '');
    } else if (startLine.number > 1 && !isBlank(doc.line(startLine.number - 1).text)) {
      linesBefore.push('');
    }

    linesAfter = [];
    if (hasAfterOnLine) {
      linesAfter.push('', '');
    } else if (endLine.number < doc.lines && !isBlank(doc.line(endLine.number + 1).text)) {
      linesAfter.push('');
    }
  }

  const insert = Text.of([...linesBefore, ...DEFAULT_TABLE_LINES, ...linesAfter]);
  const tableStart = replaceFrom + linesBefore.length;
  const headerCellFrom = tableStart + 2;
  const headerCellTo = headerCellFrom + DEFAULT_TABLE_HEADER_A.length;
  const interactive = state.facet(interactiveTableEditorEnabled);

  dispatch(state.update({
    changes: { from: replaceFrom, to: replaceTo, insert },
    selection: EditorSelection.range(headerCellFrom, headerCellTo),
    ...(interactive
      ? { effects: focusTableCellEffect.of({ tablePos: tableStart, row: 0, col: 0, caret: 'all' }) }
      : {}),
    userEvent: 'input',
    annotations: isolateHistory.of('full'),
    scrollIntoView: true,
  }));
  return true;
};

export const blockStyles = {
  title: { label: 'Title', prefix: '# ' },
  heading: { label: 'Heading', prefix: '## ' },
  subheading: { label: 'Subheading', prefix: '### ' },
  body: { label: 'Body', prefix: '' },
  bullets: { label: 'Bulleted list', prefix: '- ' },
  numbers: { label: 'Numbered list', prefix: '1. ' },
  checklist: { label: 'Checklist', prefix: '- [ ] ' },
  quote: { label: 'Quote', prefix: '> ' },
  code: { label: 'Code block', prefix: '' },
} as const;

export type BlockStyle = keyof typeof blockStyles;

const linePrefix = /^( {0,3})(#{1,6}[ \t]+|[-*+][ \t]+\[[ xX]\][ \t]+|[-*+][ \t]+|\d{1,9}[.)][ \t]+|>[ \t]?)?/;

function lineStyle(text: string): BlockStyle {
  const marker = linePrefix.exec(text)?.[2] ?? '';
  if (/^#[ \t]/.test(marker)) return 'title';
  if (/^##[ \t]/.test(marker)) return 'heading';
  if (/^#{3,6}[ \t]/.test(marker)) return 'subheading';
  if (/\[[ xX]\]/.test(marker)) return 'checklist';
  if (/^[-*+]/.test(marker)) return 'bullets';
  if (/^\d/.test(marker)) return 'numbers';
  if (marker.startsWith('>')) return 'quote';
  return 'body';
}

function inCodeBlock(state: EditorState, position: number) {
  for (let node: SyntaxNode | null = tree(state).resolveInner(position, 1); node; node = node.parent) {
    if (node.name === 'FencedCode') return node;
  }
  return null;
}

/** The block style of the caret's line, for the `Aa` menu and the Checklist button. */
export function activeBlockStyle(state: EditorState): BlockStyle {
  const { head } = state.selection.main;
  if (inCodeBlock(state, head)) return 'code';
  return lineStyle(state.doc.lineAt(head).text);
}

function selectedLines(state: EditorState) {
  const lines = new Set<number>();
  for (const range of state.selection.ranges) {
    const first = state.doc.lineAt(range.from).number;
    let last = state.doc.lineAt(range.to).number;
    if (last > first && !range.empty && state.doc.line(last).from === range.to) last--;
    for (let number = first; number <= last; number++) lines.add(number);
  }
  return [...lines].sort((a, b) => a - b).map((number) => state.doc.line(number));
}

/**
 * Sets the selected lines to one block style. Choosing the style they all
 * already have turns them back into body text, so Checklist toggles.
 */
export function setBlockStyle(style: BlockStyle): StateCommand {
  return ({ state, dispatch }) => {
    if (state.readOnly) return false;
    const lines = selectedLines(state);
    if (style === 'code') {
      if (lines.some((line) => isPosInInteractiveTable(state, line.from))) return false;
      const fence = inCodeBlock(state, state.selection.main.head);
      if (fence) {
        // Leave the code block: drop its fence lines and keep the code.
        const open = state.doc.lineAt(fence.from);
        const close = state.doc.lineAt(fence.to);
        const changes: ChangeSpec[] = [{ from: open.from, to: Math.min(open.to + 1, state.doc.length) }];
        // Only a real closing fence goes; an unclosed block keeps its last line.
        const closing = fence.lastChild;
        if (close.number !== open.number && closing?.name === 'CodeMark' && closing.from >= close.from) {
          changes.push({ from: Math.max(close.from - 1, open.to), to: close.to });
        }
        dispatch(state.update({ changes, userEvent: 'input', annotations: isolateHistory.of('full') }));
        return true;
      }
      const first = lines[0]!;
      const last = lines[lines.length - 1]!;
      const lineBreak = state.lineBreak;
      const set = state.changes([{ from: first.from, insert: '```' + lineBreak }, { from: last.to, insert: lineBreak + '```' }]);
      dispatch(state.update({
        changes: set,
        // The caret stays at the end of the code, before the closing fence.
        selection: EditorSelection.cursor(set.mapPos(last.to, -1)),
        userEvent: 'input', annotations: isolateHistory.of('full'), scrollIntoView: true,
      }));
      return true;
    }
    // Lines of a code block or interactive Styled table are never converted into headings/lists/checklists.
    const styled = lines.filter((line) => !inCodeBlock(state, line.from) && !isPosInInteractiveTable(state, line.from));
    if (!styled.length) {
      return lines.some((line) => isPosInInteractiveTable(state, line.from)) ? false : true;
    }
    const target = styled.every((line) => lineStyle(line.text) === style) ? 'body' : style;
    const changes: ChangeSpec[] = [];
    styled.forEach((line, index) => {
      // Checking a mixed selection keeps the items already ticked.
      if (target === 'checklist' && lineStyle(line.text) === 'checklist') return;
      const match = linePrefix.exec(line.text)!;
      const indent = match[1]!.length;
      const marker = match[2] ?? '';
      const prefix = target === 'numbers' ? `${index + 1}. ` : blockStyles[target].prefix;
      if (marker === prefix) return;
      changes.push({ from: line.from + indent, to: line.from + indent + marker.length, insert: prefix });
    });
    if (!changes.length) return true;
    const set = state.changes(changes);
    // A bare caret at the start of the line ends up after the new marker.
    const selection = EditorSelection.create(state.selection.ranges.map((range) => EditorSelection.range(
      set.mapPos(range.anchor, 1), set.mapPos(range.head, 1),
    )), state.selection.mainIndex);
    dispatch(state.update({ changes: set, selection, userEvent: 'input', annotations: isolateHistory.of('full'), scrollIntoView: true }));
    return true;
  };
}
