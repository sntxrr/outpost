import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Compartment, EditorSelection, EditorState } from '@codemirror/state';
import { indentLess, indentMore, redo, redoDepth, undo, undoDepth } from '@codemirror/commands';
import { EditorView } from '@codemirror/view';
import { describe, expect, it } from 'vitest';
import {
  createMarkdownEditorState,
  createRawExtension,
  createStyledExtension,
  detectLineSeparator,
  serializeEditorDoc,
  shouldBlurEditorOnEscape,
} from './editor-buffer';
import { isMarkdownFile, isPathInNoteFolders, toMarkdownFilename } from './api';
import { concealedLineMarkers, lineQuoteDepth } from './line-markers';
import { handleListPaste, listPaste, transformListPaste } from './list-paste';
import { formatSelection } from './styled-actions';
import { expandStyledClipboardRange, handleStyledClipboard, styledClipboard } from './styled-clipboard';
import { exitEmptyBlockquote, styledMarkdown, unwrapLineMarker } from './styled-markdown';
import { BULLET_MARKER_WIDTH_EM, TASK_MARKER_WIDTH_EM, TaskWidget, orderedMarkerWidthEm } from './styled-widgets';
import { finishParse } from './test-parse';

interface FixtureEntry {
  file: string;
  lineEnding: 'LF' | 'CRLF' | 'MIXED';
  hasFrontmatter: boolean;
  hasTrailingNewline: boolean;
  hasBOM: boolean;
  description: string;
}

const here = dirname(fileURLToPath(import.meta.url));
const corpusDir = resolve(here, '../../../testdata/obsidian');
const manifest = JSON.parse(readFileSync(resolve(corpusDir, 'manifest.json'), 'utf8')) as {
  fixtures: FixtureEntry[];
};

describe('shared Obsidian fixture corpus round-tripping in CodeMirror 6', () => {
  it('loads the non-empty shared corpus manifest', () => {
    expect(manifest.fixtures.length).toBeGreaterThanOrEqual(5);
  });

  for (const entry of manifest.fixtures) {
    it(`preserves exact bytes, line endings, frontmatter, cursor, selection, and undo across Styled/Raw switches: ${entry.file}`, () => {
      const raw = readFileSync(resolve(corpusDir, entry.file), 'utf8');
      const expectedSep = entry.lineEnding === 'CRLF' ? '\r\n' : '\n';
      expect(detectLineSeparator(raw)).toBe(expectedSep);

      const modeCompartment = new Compartment();
      let state = createMarkdownEditorState({
        doc: raw,
        mode: 'styled',
        modeCompartment,
      });

      // Exact initial buffer round trip (including CRLF, UTF-8 BOM, no trailing newline, YAML comments).
      expect(serializeEditorDoc(state)).toBe(raw);
      expect(state.lineBreak).toBe(expectedSep);

      // Select a range inside the document, switch Styled -> Raw -> Styled, verify preservation.
      const anchor = Math.min(12, state.doc.length);
      const head = Math.min(24, state.doc.length);
      state = state.update({ selection: EditorSelection.range(anchor, head) }).state;

      state = state.update({
        effects: modeCompartment.reconfigure(createRawExtension()),
      }).state;
      expect(state.selection.main.anchor).toBe(anchor);
      expect(state.selection.main.head).toBe(head);
      expect(serializeEditorDoc(state)).toBe(raw);

      state = state.update({
        effects: modeCompartment.reconfigure(createStyledExtension()),
      }).state;
      expect(state.selection.main.anchor).toBe(anchor);
      expect(state.selection.main.head).toBe(head);
      expect(serializeEditorDoc(state)).toBe(raw);

      // Make a surgical edit at the end of the document, switch modes, verify untouched prefix & undo history.
      const insertPos = state.doc.length;
      const addition = `${expectedSep}Surgical edit`;
      // In CodeMirror 6 each line break occupies 1 position in doc.length regardless of LF vs CRLF.
      const expectedHead = insertPos + 1 + 'Surgical edit'.length;
      state = state.update({
        changes: { from: insertPos, to: insertPos, insert: addition },
        selection: { anchor: expectedHead },
      }).state;
      expect(serializeEditorDoc(state)).toBe(raw + addition);
      expect(undoDepth(state)).toBeGreaterThan(0);

      // Switch to Raw mode and undo; verify undo history survives mode switch and restores exact original bytes.
      state = state.update({
        effects: modeCompartment.reconfigure(createRawExtension()),
      }).state;
      expect(undoDepth(state)).toBeGreaterThan(0);
      expect(state.selection.main.head).toBe(expectedHead);

      const undoApplied = undo({
        state,
        dispatch: (tr) => {
          state = tr.state;
        },
      });
      expect(undoApplied).toBe(true);
      expect(serializeEditorDoc(state)).toBe(raw);
      expect(redoDepth(state)).toBeGreaterThan(0);

      // Switch back to Styled mode and redo; verify redo also survives mode switch.
      state = state.update({
        effects: modeCompartment.reconfigure(createStyledExtension()),
      }).state;
      const redoApplied = redo({
        state,
        dispatch: (tr) => {
          state = tr.state;
        },
      });
      expect(redoApplied).toBe(true);
      expect(serializeEditorDoc(state)).toBe(raw + addition);
    });
  }

  it('protects the hidden frontmatter delimiter at the start of the body', () => {
    const raw = '---\r\ntitle: Example\r\n---\r\nHello';
    const mode = new Compartment();
    const styled = createMarkdownEditorState({ doc: raw, mode: 'styled', modeCompartment: mode });
    const start = styled.selection.main.head;
    expect(start).toBe(styled.doc.line(4).from);
    const backspace = { from: start - 1, to: start };
    expect(serializeEditorDoc(styled.update({ changes: backspace, userEvent: 'delete.backward' }).state)).toBe(raw);
    expect(serializeEditorDoc(styled.update({ changes: { from: start, insert: 'Say ' } }).state)).toBe(raw.replace('Hello', 'Say Hello'));

    const rawMode = styled.update({ effects: mode.reconfigure(createRawExtension()) }).state;
    expect(serializeEditorDoc(rawMode.update({ changes: backspace }).state)).toBe(raw.replace('---\r\nHello', '---Hello'));
  });

  it('preserves mixed CRLF and LF line endings untouched', () => {
    const mixed = '---\r\ntitle: Mixed\r\n---\n\nLF paragraph\nCRLF line\r\n';
    const modeCompartment = new Compartment();
    const state = createMarkdownEditorState({ doc: mixed, mode: 'styled', modeCompartment });
    expect(serializeEditorDoc(state)).toBe(mixed);
  });

  it('wraps a backward multiline selection in the CRLF fixture, then undoes it from Raw', () => {
    const raw = readFileSync(resolve(corpusDir, '02-crlf-windows-obsidian.md'), 'utf8');
    const modeCompartment = new Compartment();
    let state = finishParse(createMarkdownEditorState({ doc: raw, mode: 'styled', modeCompartment }));
    const from = state.doc.line(10).from + '> [!warning] '.length;
    const to = state.doc.line(11).from + '> Every line'.length;
    state = state.update({ selection: EditorSelection.range(to, from) }).state;
    expect(formatSelection('highlight')({
      state,
      dispatch: (transaction) => { state = transaction.state; },
    })).toBe(true);
    expect(serializeEditorDoc(state)).toBe(
      raw.replace('Line Endings\r\n> Every line', '==Line Endings\r\n> Every line=='),
    );
    expect(state.selection.main.anchor).toBe(to + 2);
    expect(state.selection.main.head).toBe(from + 2);

    state = state.update({ effects: modeCompartment.reconfigure(createRawExtension()) }).state;
    expect(undo({
      state,
      dispatch: (transaction) => { state = transaction.state; },
    })).toBe(true);
    expect(serializeEditorDoc(state)).toBe(raw);
  });
});

describe('Notes routing and filename helpers', () => {
  it('recognizes Markdown files and Note Folder membership', () => {
    expect(isMarkdownFile('Untitled.md')).toBe(true);
    expect(isMarkdownFile('README.MD')).toBe(true);
    expect(isMarkdownFile('.md')).toBe(false);
    expect(isMarkdownFile('notes.txt')).toBe(false);

    const folders = [{ id: 'itm_notes', name: 'Notes', path: 'Notes' }];
    expect(isPathInNoteFolders('Notes/Untitled.md', folders)).toBe(true);
    expect(isPathInNoteFolders('Notes/Sub/Idea.md', folders)).toBe(true);
    expect(isPathInNoteFolders('Notes Archive/Old.md', folders)).toBe(false);
    expect(isPathInNoteFolders('Files/README.md', folders)).toBe(false);
  });

  it('normalizes inline titles to .md filenames without doubling the extension', () => {
    expect(toMarkdownFilename('Project Plan')).toBe('Project Plan.md');
    expect(toMarkdownFilename('Project Plan.md')).toBe('Project Plan.md');
    expect(toMarkdownFilename('Project Plan.MD')).toBe('Project Plan.md');
    expect(toMarkdownFilename('   ')).toBe('');
  });
});

function makeStyledState(doc: string, selection?: { anchor: number; head?: number }): EditorState {
  const state = finishParse(createMarkdownEditorState({
    doc,
    mode: 'styled',
    modeCompartment: new Compartment(),
  }));
  if (!selection) return state;
  return state.update({
    selection: EditorSelection.range(selection.anchor, selection.head ?? selection.anchor),
  }).state;
}

function applyPaste(state: EditorState, text: string): EditorState | null {
  const insert = transformListPaste(state, text);
  if (!insert) return null;
  const range = state.selection.main;
  return finishParse(state.update({
    changes: { from: range.from, to: range.to, insert },
    selection: EditorSelection.cursor(range.from + insert.length),
    userEvent: 'input.paste',
  }).state);
}

describe('double-bullet paste prevention in Styled mode', () => {
  it('strips duplicate Markdown and Unicode list markers on empty list and task lines', () => {
    const plainTargets = ['- ', '* ', '+ ', '1. ', '10) '];
    const taskTargets = ['- [ ] ', '- [x] '];
    const plainPastes = [
      '- Buy milk',
      '* Buy milk',
      '+ Buy milk',
      '2. Buy milk',
      '12) Buy milk',
      '• Buy milk',
      '◦ Buy milk',
      '▪ Buy milk',
      '– Buy milk',
      '— Buy milk',
      '•\tBuy milk',
      '•\u00a0Buy milk',
    ];
    const taskPastes = ['- [ ] Buy milk', '- [x] Buy milk', '- [X] Buy milk'];

    for (const target of [...plainTargets, ...taskTargets]) {
      for (const pasted of plainPastes) {
        const state = makeStyledState(target, { anchor: target.length });
        const next = applyPaste(state, pasted);
        expect(next, `target=${JSON.stringify(target)} pasted=${JSON.stringify(pasted)}`).not.toBeNull();
        expect(serializeEditorDoc(next!)).toBe(`${target}Buy milk`);
      }
    }

    // Pasting a task onto an existing task strips the duplicate checkbox cleanly.
    for (const target of taskTargets) {
      for (const pasted of taskPastes) {
        const state = makeStyledState(target, { anchor: target.length });
        const next = applyPaste(state, pasted);
        expect(next, `target=${JSON.stringify(target)} pasted=${JSON.stringify(pasted)}`).not.toBeNull();
        expect(serializeEditorDoc(next!)).toBe(`${target}Buy milk`);
      }
    }

    // Pasting a checklist onto a plain bullet preserves the checkbox instead of dropping it.
    const bulletState = makeStyledState('- ', { anchor: 2 });
    const pastedTasks = applyPaste(bulletState, '- [ ] Buy milk\n- [x] Eggs');
    expect(pastedTasks).not.toBeNull();
    expect(serializeEditorDoc(pastedTasks!)).toBe('- [ ] Buy milk\n- [x] Eggs');
  });

  it('strips duplicate markers when pasting over a selection starting at marker.end, but not when the marker itself is selected', () => {
    const base = '- Old item';
    // Forward selection starting at marker.end (`Old item`).
    const forward = applyPaste(makeStyledState(base, { anchor: 2, head: base.length }), '- New item');
    expect(serializeEditorDoc(forward!)).toBe('- New item');

    // Backward selection ending at marker.end (`Old item`).
    const backward = applyPaste(makeStyledState(base, { anchor: base.length, head: 2 }), '• Replacement');
    expect(serializeEditorDoc(backward!)).toBe('- Replacement');

    // Whole line selected (including `- `): let default paste replace the marker directly.
    expect(transformListPaste(makeStyledState(base, { anchor: 0, head: base.length }), '- Replacement')).toBeNull();

    // Empty caret at marker.end on a non-empty list item: keep paste literal.
    expect(transformListPaste(makeStyledState(base, { anchor: 2 }), '- Prefix')).toBeNull();

    // Caret in the middle of item text: keep paste literal.
    expect(transformListPaste(makeStyledState(base, { anchor: 6 }), '- Mid')).toBeNull();
  });

  it('preserves relative nesting on multi-line pastes across indent levels and blank lines', () => {
    // Top-level target receiving an indented sublist unindents relative to the first line.
    const topState = makeStyledState('- ', { anchor: 2 });
    const topNext = applyPaste(topState, '  - Child A\n    - Grandchild A1\n\n  - Child B\n');
    expect(serializeEditorDoc(topNext!)).toBe('- Child A\n  - Grandchild A1\n\n- Child B\n');

    // Indented target receiving a top-level nested list shifts subsequent lines by target indent.
    const nestedDoc = '- Parent\n  - ';
    const nestedState = makeStyledState(nestedDoc, { anchor: nestedDoc.length });
    const nestedNext = applyPaste(nestedState, '- Alpha\n  - Beta\n- Gamma');
    expect(serializeEditorDoc(nestedNext!)).toBe('- Parent\n  - Alpha\n    - Beta\n  - Gamma');

    // Deeper target receiving a shallower subsequent line steps back cleanly without negative indent.
    const deepDoc = '- Root\n  - Branch\n    - ';
    const deepState = makeStyledState(deepDoc, { anchor: deepDoc.length });
    const deepNext = applyPaste(deepState, '  - Deep\n- Shallower');
    expect(serializeEditorDoc(deepNext!)).toBe('- Root\n  - Branch\n    - Deep\n  - Shallower');

    // Tab-indented pasted list preserves relative nesting columns.
    const tabNext = applyPaste(makeStyledState('  - ', { anchor: 4 }), '\t- First\n\t  - Nested');
    expect(serializeEditorDoc(tabNext!)).toBe('  - First\n    - Nested');
  });

  it('respects CRLF vs LF state.lineBreak and leaves untouched bytes identical per ADR-0012', () => {
    const crlfDoc = '---\r\ntitle: CRLF\r\n---\r\n- \r\n* Kept untouched\r\n';
    const initial = makeStyledState(crlfDoc);
    const state = initial.update({ selection: EditorSelection.cursor(initial.doc.line(4).to) }).state;
    expect(state.lineBreak).toBe('\r\n');
    const next = applyPaste(state, '- One\n  - Two');
    expect(next).not.toBeNull();
    expect(serializeEditorDoc(next!)).toBe('---\r\ntitle: CRLF\r\n---\r\n- One\r\n  - Two\r\n* Kept untouched\r\n');

    const lfDoc = '- \n* Kept\n';
    const lfState = makeStyledState(lfDoc, { anchor: 2 });
    expect(lfState.lineBreak).toBe('\n');
    const lfNext = applyPaste(lfState, '- One\r\n  - Two');
    expect(serializeEditorDoc(lfNext!)).toBe('- One\n  - Two\n* Kept\n');
  });

  it('skips YAML frontmatter, FencedCode, CodeBlock, headings, plain text, non-bullet pastes, and read-only buffers', () => {
    // Inside YAML frontmatter (`- ` in YAML list).
    const fm = '---\ntags:\n  - \n---\nBody\n';
    expect(transformListPaste(makeStyledState(fm, { anchor: fm.indexOf('  - ') + 4 }), '- tag')).toBeNull();

    // Inside FencedCode.
    const fenced = '```md\n- \n```\n';
    expect(transformListPaste(makeStyledState(fenced, { anchor: fenced.indexOf('- ') + 2 }), '- code')).toBeNull();

    // Inside indented CodeBlock (4 spaces without parent list).
    const indentedCode = '    - ';
    expect(transformListPaste(makeStyledState(indentedCode, { anchor: indentedCode.length }), '- code')).toBeNull();

    // Heading, horizontal rule, marker without space, blockquote list, and non-bullet pastes.
    expect(transformListPaste(makeStyledState('# ', { anchor: 2 }), '- item')).toBeNull();
    expect(transformListPaste(makeStyledState('-', { anchor: 1 }), '- item')).toBeNull();
    expect(transformListPaste(makeStyledState('> - ', { anchor: 4 }), '- item')).toBeNull();
    expect(transformListPaste(makeStyledState('- ', { anchor: 2 }), 'Plain text')).toBeNull();
    expect(transformListPaste(makeStyledState('- ', { anchor: 2 }), '---')).toBeNull();
    expect(transformListPaste(makeStyledState('- ', { anchor: 2 }), '-hyphenated')).toBeNull();
    expect(transformListPaste(makeStyledState('- ', { anchor: 2 }), '1.5 seconds')).toBeNull();

    // Read-only state.
    const readOnly = finishParse(createMarkdownEditorState({
      doc: '- ',
      mode: 'styled',
      modeCompartment: new Compartment(),
      resourceExtensions: EditorState.readOnly.of(true),
    })).update({ selection: EditorSelection.cursor(2) }).state;
    expect(transformListPaste(readOnly, '- item')).toBeNull();
  });

  it('wires listPaste into Styled mode only and skips non-text attachment pastes', () => {
    expect(styledMarkdown).toContain(listPaste);
    const rawExtensions = createRawExtension();
    expect(Array.isArray(rawExtensions) && rawExtensions.includes(listPaste)).toBe(false);
    expect(Array.isArray(rawExtensions) && rawExtensions.includes(styledMarkdown)).toBe(false);

    // Non-text attachment paste (empty text/plain) returns false and never calls preventDefault.
    let prevented = false;
    let dispatched = false;
    const state = makeStyledState('- ', { anchor: 2 });
    const handledAttachment = handleListPaste(
      {
        defaultPrevented: false,
        clipboardData: { getData: () => '' } as unknown as DataTransfer,
        preventDefault: () => { prevented = true; },
      },
      { state, dispatch: () => { dispatched = true; } },
    );
    expect(handledAttachment).toBe(false);
    expect(prevented).toBe(false);
    expect(dispatched).toBe(false);

    // Plain-text bullet paste prevents default and dispatches the stripped change.
    let updated = state;
    const handledBullet = handleListPaste(
      {
        defaultPrevented: false,
        clipboardData: { getData: (type: string) => (type === 'text/plain' ? '- Clean item' : '') } as unknown as DataTransfer,
        preventDefault: () => { prevented = true; },
      },
      { state: updated, dispatch: (spec) => { updated = updated.update(spec).state; } },
    );
    expect(handledBullet).toBe(true);
    expect(prevented).toBe(true);
    expect(serializeEditorDoc(updated)).toBe('- Clean item');
  });
});

describe('theme-aware cursor styles and hanging indent sizing', () => {
  it('sets theme accent cursor colors in both Styled and Raw EditorView themes and hanging-indent .cm-line overrides in Styled mode', () => {
    const modeCompartment = new Compartment();
    const styled = createMarkdownEditorState({ doc: '- item', mode: 'styled', modeCompartment });
    const styledCSS = styled.facet(EditorView.styleModule).map((m) => m.getRules()).join('\n');
    expect(styledCSS).toContain('border-left-color: var(--accent)');
    expect(styledCSS).toContain('caret-color: var(--accent)');
    expect(styledCSS).toContain('.cm-line.cm-styled-list-line');
    expect(styledCSS).toContain('padding-inline:');
    expect(styledCSS).toContain('text-indent:');

    const raw = styled.update({ effects: modeCompartment.reconfigure(createRawExtension()) }).state;
    const rawCSS = raw.facet(EditorView.styleModule).map((m) => m.getRules()).join('\n');
    expect(rawCSS).toContain('border-left-color: var(--accent)');
    expect(rawCSS).toContain('caret-color: var(--accent)');
    expect(rawCSS).not.toContain('.cm-line.cm-styled-list-line');
  });

  it('scales ordered marker widths for multi-digit numbers and preserves Tab/Shift+Tab and caretAfterLineMarker', () => {
    expect(BULLET_MARKER_WIDTH_EM).toBe(1.5);
    expect(TASK_MARKER_WIDTH_EM).toBe(1.6);
    expect(orderedMarkerWidthEm('1.')).toBe(1.5);
    expect(orderedMarkerWidthEm('10.')).toBeGreaterThan(orderedMarkerWidthEm('1.'));
    expect(orderedMarkerWidthEm('100.')).toBeGreaterThan(orderedMarkerWidthEm('10.'));
    expect(orderedMarkerWidthEm('1000.')).toBeGreaterThan(orderedMarkerWidthEm('100.'));
    expect(orderedMarkerWidthEm('10)')).toBe(orderedMarkerWidthEm('10.'));

    // Caret landing inside leading spaces or marker of a nested list snaps to marker.end without mutating bytes.
    const doc = '- Parent\n  - Child\n  - [ ] Task';
    let state = makeStyledState(doc, { anchor: 9 }); // start of `  - Child`
    expect(state.selection.main.head).toBe(13); // right after `  - `
    expect(serializeEditorDoc(state)).toBe(doc);

    // Shift+Tab (indentLess) and Tab (indentMore) operate cleanly on nested list lines.
    expect(indentLess({ state, dispatch: (tr) => { state = finishParse(tr.state); } })).toBe(true);
    expect(serializeEditorDoc(state)).toBe('- Parent\n- Child\n  - [ ] Task');
    expect(indentMore({ state, dispatch: (tr) => { state = finishParse(tr.state); } })).toBe(true);
    expect(serializeEditorDoc(state)).toBe(doc);
  });
});

function runStyledClipboard(state: EditorState, type: 'copy' | 'cut') {
  let prevented = false;
  let cleared = false;
  const written = new Map<string, string>();
  let nextState = state;
  const handled = handleStyledClipboard(
    {
      type,
      defaultPrevented: false,
      target: null,
      clipboardData: {
        clearData: () => { cleared = true; },
        setData: (mime: string, value: string) => { written.set(mime, value); },
      } as unknown as DataTransfer,
      preventDefault: () => { prevented = true; },
    },
    {
      state: nextState,
      dispatch: (spec) => { nextState = nextState.update(spec).state; },
    },
  );
  return { handled, prevented, cleared, text: written.get('text/plain') ?? null, state: nextState };
}

describe('Styled-mode copy and cut line-marker preservation', () => {
  it('preserves leading concealed markers on full-line copy and leaves no orphaned marker on cut', () => {
    const cases = [
      { doc: '# Main Title', selectFrom: 2, expected: '# Main Title' },
      { doc: '### Sub Heading', selectFrom: 4, expected: '### Sub Heading' },
      { doc: '  ### Indented Heading', selectFrom: 6, expected: '  ### Indented Heading' },
      { doc: '### Closed Heading ###', selectFrom: 4, selectTo: 18, expected: '### Closed Heading ###' },
      { doc: '### **Bold Heading**', selectFrom: 6, selectTo: 18, expected: '### **Bold Heading**' },
      { doc: '> Quoted thought', selectFrom: 2, expected: '> Quoted thought' },
      { doc: '> > Nested quote', selectFrom: 4, expected: '> > Nested quote' },
      { doc: '- Bullet item', selectFrom: 2, expected: '- Bullet item' },
      { doc: '  - Nested bullet', selectFrom: 4, expected: '  - Nested bullet' },
      { doc: '12. Numbered step', selectFrom: 4, expected: '12. Numbered step' },
      { doc: '- [ ] Open task', selectFrom: 6, expected: '- [ ] Open task' },
      { doc: '- [x] Done task', selectFrom: 6, expected: '- [x] Done task' },
      { doc: '> - Quoted bullet', selectFrom: 4, expected: '> - Quoted bullet' },
      { doc: '- > Bullet quote', selectFrom: 4, expected: '- > Bullet quote' },
    ];

    for (const item of cases) {
      const selectTo = item.selectTo ?? item.doc.length;
      const state = makeStyledState(item.doc, { anchor: item.selectFrom, head: selectTo });

      const copied = runStyledClipboard(state, 'copy');
      expect(copied.handled, `copy ${item.doc}`).toBe(true);
      expect(copied.prevented).toBe(true);
      expect(copied.cleared).toBe(true);
      expect(copied.text).toBe(item.expected);
      expect(serializeEditorDoc(copied.state)).toBe(item.doc);

      const cut = runStyledClipboard(state, 'cut');
      expect(cut.handled, `cut ${item.doc}`).toBe(true);
      expect(cut.text).toBe(item.expected);
      expect(serializeEditorDoc(cut.state)).toBe('');
    }
  });

  it('preserves leading markers on multi-line selections and respects CRLF line endings', () => {
    const lfDoc = '### Section\nBody paragraph\n- Item';
    // Selection starts after `### ` and ends mid-line on line 2 (`Body`).
    const lfState = makeStyledState(lfDoc, { anchor: 4, head: 16 });
    const lfCopy = runStyledClipboard(lfState, 'copy');
    expect(lfCopy.handled).toBe(true);
    expect(lfCopy.text).toBe('### Section\nBody');

    const lfCut = runStyledClipboard(lfState, 'cut');
    expect(lfCut.handled).toBe(true);
    expect(lfCut.text).toBe('### Section\nBody');
    expect(serializeEditorDoc(lfCut.state)).toBe(' paragraph\n- Item');

    // Backward selection spanning into line 2 also expands cleanly.
    const backward = makeStyledState(lfDoc, { anchor: 16, head: 4 });
    expect(runStyledClipboard(backward, 'copy').text).toBe('### Section\nBody');

    // CRLF document preserves CRLF in clipboard output.
    const crlfDoc = '### First\r\n> Second\r\nThird';
    const crlfBase = makeStyledState(crlfDoc);
    const crlfState = crlfBase.update({
      selection: EditorSelection.range(crlfBase.doc.line(1).from + 4, crlfBase.doc.line(2).to),
    }).state;
    const crlfCopy = runStyledClipboard(crlfState, 'copy');
    expect(crlfCopy.handled).toBe(true);
    expect(crlfCopy.text).toBe('### First\r\n> Second');

    // Multi-line selection ending right after the next line's concealed marker (e.g. Shift+Down from heading to `> Quoted`)
    // pulls the end back to endLine.from so it does not copy a stray `> ` or unwrap the next line on cut.
    const shiftDownDoc = '### Project Roadmap\n\n> Quoted line\n- Bullet item';
    const line3 = makeStyledState(shiftDownDoc).doc.line(3);
    const shiftDownState = makeStyledState(shiftDownDoc, { anchor: 4, head: line3.from + 2 });
    const shiftDownCopy = runStyledClipboard(shiftDownState, 'copy');
    expect(shiftDownCopy.handled).toBe(true);
    expect(shiftDownCopy.text).toBe('### Project Roadmap\n\n');
    const shiftDownCut = runStyledClipboard(shiftDownState, 'cut');
    expect(shiftDownCut.handled).toBe(true);
    expect(shiftDownCut.text).toBe('### Project Roadmap\n\n');
    expect(serializeEditorDoc(shiftDownCut.state)).toBe('> Quoted line\n- Bullet item');

    // Plain-line start + Shift+Down landing after the next line's hidden `- [ ] ` also avoids stealing that marker.
    const plainToTask = 'Intro\n- [ ] Keep me';
    const taskLine = makeStyledState(plainToTask).doc.line(2);
    const plainToTaskState = makeStyledState(plainToTask, { anchor: 0, head: taskLine.from + 6 });
    const plainToTaskCut = runStyledClipboard(plainToTaskState, 'cut');
    expect(plainToTaskCut.handled).toBe(true);
    expect(plainToTaskCut.text).toBe('Intro\n');
    expect(serializeEditorDoc(plainToTaskCut.state)).toBe('- [ ] Keep me');
  });

  it('keeps partial intra-line selections plain text, ignores empty selections, and stays off in Raw mode', () => {
    const heading = '### Project Roadmap';
    // First word only -> partial selection.
    expect(expandStyledClipboardRange(makeStyledState(heading), { from: 4, to: 11 }).expanded).toBe(false);
    // Last word only -> starts mid-line.
    expect(expandStyledClipboardRange(makeStyledState(heading), { from: 12, to: 19 }).expanded).toBe(false);
    // Word inside mixed inline heading `### **Hello** World`.
    const mixed = '### **Hello** World';
    expect(expandStyledClipboardRange(makeStyledState(mixed), { from: 6, to: 11 }).expanded).toBe(false);
    // Multi-line selection starting mid-line on a heading stays plain.
    const multiMid = '### Project Roadmap\nDetails';
    expect(expandStyledClipboardRange(makeStyledState(multiMid), { from: 12, to: 27 }).expanded).toBe(false);
    // Selection already starting at line.from (e.g. Select All) needs no expansion.
    expect(expandStyledClipboardRange(makeStyledState(heading), { from: 0, to: 19 }).expanded).toBe(false);
    // Empty selection delegates to CodeMirror's built-in linewise copy/cut.
    expect(runStyledClipboard(makeStyledState(heading, { anchor: 4 }), 'copy').handled).toBe(false);

    // Styled mode includes styledClipboard; Raw mode omits it so Raw stays literal.
    expect(styledMarkdown).toContain(styledClipboard);
    const rawExtensions = createRawExtension();
    expect(Array.isArray(rawExtensions) && rawExtensions.includes(styledClipboard)).toBe(false);

    // Read-only editor copies expanded text on cut without modifying the document.
    const readOnly = finishParse(createMarkdownEditorState({
      doc: '### Locked',
      mode: 'styled',
      modeCompartment: new Compartment(),
      resourceExtensions: EditorState.readOnly.of(true),
    })).update({ selection: EditorSelection.range(4, 10) }).state;
    const roCut = runStyledClipboard(readOnly, 'cut');
    expect(roCut.handled).toBe(true);
    expect(roCut.text).toBe('### Locked');
    expect(serializeEditorDoc(roCut.state)).toBe('### Locked');
  });
});

describe('Styled-mode blockquotes, Backspace unwrapping, and empty-line Return exit', () => {
  it('identifies concealed quote markers across nested quotes, lists, lazy continuations, and callouts', () => {
    const doc = [
      '> Simple',
      '> > Nested',
      '>>Tight',
      'lazy continuation',
      '',
      '- Item',
      '  > Quoted in list',
      '- > Quote on bullet',
      '> - Bullet in quote',
      '',
      '> [!tip] Custom title',
      '> Callout body',
    ].join('\n');
    const state = makeStyledState(doc);

    expect(concealedLineMarkers(state, state.doc.line(1)).map((m) => m.kind)).toEqual(['quote']);
    expect(concealedLineMarkers(state, state.doc.line(2)).map((m) => m.kind)).toEqual(['quote', 'quote']);
    expect(concealedLineMarkers(state, state.doc.line(3)).map((m) => m.kind)).toEqual(['quote', 'quote']);
    // Lazy continuation line has no QuoteMark of its own but stays inside the nested Blockquote.
    expect(concealedLineMarkers(state, state.doc.line(4))).toEqual([]);
    expect(lineQuoteDepth(state, state.doc.line(4))).toBe(2);

    expect(concealedLineMarkers(state, state.doc.line(7)).map((m) => m.kind)).toEqual(['quote']);
    expect(concealedLineMarkers(state, state.doc.line(8)).map((m) => m.kind)).toEqual(['list', 'quote']);
    expect(concealedLineMarkers(state, state.doc.line(9)).map((m) => m.kind)).toEqual(['quote', 'list']);

    // Obsidian callout header reveals raw syntax when selected; callout body conceals `> `.
    expect(concealedLineMarkers(state, state.doc.line(11))).toEqual([]);
    expect(concealedLineMarkers(state, state.doc.line(12)).map((m) => m.kind)).toEqual(['quote']);
  });

  it('keeps bare caret past concealed quote markers and unwraps one quote level per Backspace', () => {
    // Landing at pos 0 on `> > Inner` snaps to after both `> ` markers (pos 4).
    let state = makeStyledState('> > Inner', { anchor: 0 });
    expect(state.selection.main.head).toBe(4);

    // First Backspace unwraps only the inner `> `.
    expect(unwrapLineMarker({ state, dispatch: (tr) => { state = finishParse(tr.state); } })).toBe(true);
    expect(serializeEditorDoc(state)).toBe('> Inner');
    expect(state.selection.main.head).toBe(2);

    // Second Backspace unwraps the remaining `> `.
    expect(unwrapLineMarker({ state, dispatch: (tr) => { state = finishParse(tr.state); } })).toBe(true);
    expect(serializeEditorDoc(state)).toBe('Inner');
    expect(state.selection.main.head).toBe(0);

    // Quote inside list preserves list continuation indent on Backspace.
    let listQuote = makeStyledState('- Item\n  > Quoted', { anchor: 7 });
    expect(listQuote.selection.main.head).toBe(11);
    expect(unwrapLineMarker({ state: listQuote, dispatch: (tr) => { listQuote = finishParse(tr.state); } })).toBe(true);
    expect(serializeEditorDoc(listQuote)).toBe('- Item\n  Quoted');
    expect(listQuote.selection.main.head).toBe(9);

    // Bullet inside quote unwraps `- ` first, then `> `.
    let quotedBullet = makeStyledState('> - Item', { anchor: 0 });
    expect(quotedBullet.selection.main.head).toBe(4);
    expect(unwrapLineMarker({ state: quotedBullet, dispatch: (tr) => { quotedBullet = finishParse(tr.state); } })).toBe(true);
    expect(serializeEditorDoc(quotedBullet)).toBe('> Item');
    expect(unwrapLineMarker({ state: quotedBullet, dispatch: (tr) => { quotedBullet = finishParse(tr.state); } })).toBe(true);
    expect(serializeEditorDoc(quotedBullet)).toBe('Item');
  });

  it('exits an empty blockquote line on Return cleanly without lazy continuation trapping subsequent text', () => {
    // Single quote after content: inserts a blank separator so subsequent typing is outside the quote.
    let state = makeStyledState('> Hello\n> ', { anchor: 10 });
    expect(exitEmptyBlockquote({ state, dispatch: (tr) => { state = finishParse(tr.state); } })).toBe(true);
    expect(serializeEditorDoc(state)).toBe('> Hello\n\n');
    const typed = finishParse(state.update({ changes: { from: state.selection.main.head, insert: 'Outside' } }).state);
    expect(serializeEditorDoc(typed)).toBe('> Hello\n\nOutside');
    expect(lineQuoteDepth(typed, typed.doc.line(3))).toBe(0);

    // Standalone empty quote clears directly on the same line.
    let solo = makeStyledState('> ', { anchor: 2 });
    expect(exitEmptyBlockquote({ state: solo, dispatch: (tr) => { solo = finishParse(tr.state); } })).toBe(true);
    expect(serializeEditorDoc(solo)).toBe('');

    // Nested empty quote steps out one level cleanly; a second Return exits completely without dangling `>`.
    let nested = makeStyledState('> > Inner\n> > ', { anchor: 14 });
    expect(exitEmptyBlockquote({ state: nested, dispatch: (tr) => { nested = finishParse(tr.state); } })).toBe(true);
    expect(serializeEditorDoc(nested)).toBe('> > Inner\n>\n> ');
    const outerTyped = finishParse(nested.update({ changes: { from: nested.selection.main.head, insert: 'Outer' } }).state);
    expect(lineQuoteDepth(outerTyped, outerTyped.doc.line(3))).toBe(1);

    expect(exitEmptyBlockquote({ state: nested, dispatch: (tr) => { nested = finishParse(tr.state); } })).toBe(true);
    expect(serializeEditorDoc(nested)).toBe('> > Inner\n\n');
    const plainTyped = finishParse(nested.update({ changes: { from: nested.selection.main.head, insert: 'Plain' } }).state);
    expect(lineQuoteDepth(plainTyped, plainTyped.doc.line(3))).toBe(0);

    // Quote inside a list exits the quote while keeping list continuation indent.
    let listQuote = makeStyledState('- Item\n  > Quoted\n  > ', { anchor: 22 });
    expect(exitEmptyBlockquote({ state: listQuote, dispatch: (tr) => { listQuote = finishParse(tr.state); } })).toBe(true);
    expect(serializeEditorDoc(listQuote)).toBe('- Item\n  > Quoted\n\n  ');
    const afterListQuote = finishParse(listQuote.update({ changes: { from: listQuote.selection.main.head, insert: 'After' } }).state);
    expect(lineQuoteDepth(afterListQuote, afterListQuote.doc.line(4))).toBe(0);

    // Callout empty body line exits the callout cleanly.
    let callout = makeStyledState('> [!tip] Tip\n> ', { anchor: 15 });
    expect(exitEmptyBlockquote({ state: callout, dispatch: (tr) => { callout = finishParse(tr.state); } })).toBe(true);
    expect(serializeEditorDoc(callout)).toBe('> [!tip] Tip\n\n');

    // Preserves CRLF line endings.
    const crlfBase = makeStyledState('> Hello\r\n> ');
    let crlf = crlfBase.update({ selection: EditorSelection.cursor(crlfBase.doc.line(2).to) }).state;
    expect(exitEmptyBlockquote({ state: crlf, dispatch: (tr) => { crlf = finishParse(tr.state); } })).toBe(true);
    expect(serializeEditorDoc(crlf)).toBe('> Hello\r\n\r\n');

    // Does not intercept non-empty quotes, list items inside quotes, or fenced code inside quotes.
    expect(exitEmptyBlockquote({ state: makeStyledState('> Non-empty', { anchor: 11 }), dispatch: () => {} })).toBe(false);
    expect(exitEmptyBlockquote({ state: makeStyledState('> - ', { anchor: 4 }), dispatch: () => {} })).toBe(false);
    const fenced = makeStyledState('> ```\n> \n> ```', { anchor: 8 });
    expect(exitEmptyBlockquote({ state: fenced, dispatch: () => {} })).toBe(false);
  });

  it('emits unlayered quote theme rules matching Email Compose and keeps checklist spacing inside TaskWidget box', () => {
    const styled = makeStyledState('> Quote');
    const css = styled.facet(EditorView.styleModule).map((m) => m.getRules()).join('\n');
    expect(css).toContain('.cm-line.cm-styled-quote-line');
    expect(css).toContain('border-inline-start: 3px solid var(--border-strong)');
    expect(css).toContain('color: var(--text-secondary)');
    expect(css).toContain('.cm-line.cm-styled-quote-line.cm-styled-list-line');

    // TaskWidget wraps the checkbox input inside a span.cm-styled-task-box, updates it in place,
    // and places the caret at the task text start when clicking the post-checkbox padding gap.
    interface FakeEl {
      tag: string;
      className: string;
      type?: string;
      checked?: boolean;
      disabled?: boolean;
      dataset: Record<string, string>;
      attrs: Record<string, string>;
      children: FakeEl[];
      listeners: Map<string, Array<(event: unknown) => void>>;
      append: (...items: FakeEl[]) => void;
      addEventListener: (type: string, fn: (event: unknown) => void) => void;
      setAttribute: (name: string, value: string) => void;
      querySelector: (selector: string) => FakeEl | null;
    }
    const makeEl = (tag: string): FakeEl => {
      const el: FakeEl = {
        tag,
        className: '',
        dataset: {},
        attrs: {},
        children: [],
        listeners: new Map(),
        append(...items) { this.children.push(...items); },
        addEventListener(type, fn) {
          const list = this.listeners.get(type) ?? [];
          list.push(fn);
          this.listeners.set(type, list);
        },
        setAttribute(name, value) { this.attrs[name] = value; },
        querySelector(selector) {
          if (selector === 'input.cm-styled-task') {
            return this.children.find((child) => child.tag === 'input') ?? null;
          }
          return null;
        },
      };
      return el;
    };
    let taskState = makeStyledState('- [ ] Check me');
    let focused = false;
    const dispatchedSpecs: Array<{ selection?: EditorSelection }> = [];
    const fakeView = {
      dom: { ownerDocument: { createElement: makeEl } },
      get state() { return taskState; },
      dispatch(spec: { selection?: EditorSelection }) {
        dispatchedSpecs.push(spec);
        taskState = taskState.update(spec).state;
      },
      focus() { focused = true; },
    } as unknown as EditorView;

    const widget = new TaskWidget(3, false, 'Check me');
    const dom = widget.toDOM(fakeView) as unknown as FakeEl;
    expect(dom.tag).toBe('span');
    expect(dom.className).toBe('cm-styled-task-box');
    const input = dom.querySelector('input.cm-styled-task');
    expect(input).not.toBeNull();
    expect(input?.className).toBe('cm-styled-task');
    expect(input?.checked).toBe(false);
    expect(input?.attrs['aria-label']).toBe('Check me');

    // Clicking the checkbox itself prevents default without overriding selection.
    let prevented = false;
    for (const fn of dom.listeners.get('mousedown') ?? []) {
      fn({ button: 0, target: input, preventDefault: () => { prevented = true; } });
    }
    expect(prevented).toBe(true);
    expect(dispatchedSpecs).toHaveLength(0);

    // Clicking the box padding gap outside the checkbox focuses the editor and places the caret right after `- [ ] `.
    prevented = false;
    for (const fn of dom.listeners.get('mousedown') ?? []) {
      fn({ button: 0, target: dom, preventDefault: () => { prevented = true; } });
    }
    expect(prevented).toBe(true);
    expect(focused).toBe(true);
    expect(dispatchedSpecs).toHaveLength(1);
    expect(taskState.selection.main.head).toBe(6);

    const updated = new TaskWidget(5, true, 'Updated label');
    expect(updated.updateDOM(dom as unknown as HTMLElement, fakeView)).toBe(true);
    expect(input?.checked).toBe(true);
    expect(input?.dataset.taskPosition).toBe('5');
    expect(input?.attrs['aria-label']).toBe('Updated label');
  });

  it('guards CodeMirror Escape blur with defaultPrevented, modifiers, IME, and INNER_OVERLAY_SELECTOR', () => {
    const emptyDoc = { querySelector: () => null };
    let queriedSelector = '';
    const overlayDoc = {
      querySelector: (selector: string) => {
        queriedSelector = selector;
        return {} as Element;
      },
    };
    const baseEvent = {
      key: 'Escape',
      defaultPrevented: false,
      isComposing: false,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
    };

    expect(shouldBlurEditorOnEscape(baseEvent, emptyDoc)).toBe(true);
    expect(shouldBlurEditorOnEscape({ ...baseEvent, key: 'Enter' }, emptyDoc)).toBe(false);
    expect(shouldBlurEditorOnEscape({ ...baseEvent, defaultPrevented: true }, emptyDoc)).toBe(false);
    expect(shouldBlurEditorOnEscape({ ...baseEvent, isComposing: true }, emptyDoc)).toBe(false);
    expect(shouldBlurEditorOnEscape({ ...baseEvent, shiftKey: true }, emptyDoc)).toBe(false);
    expect(shouldBlurEditorOnEscape({ ...baseEvent, ctrlKey: true }, emptyDoc)).toBe(false);
    expect(shouldBlurEditorOnEscape({ ...baseEvent, altKey: true }, emptyDoc)).toBe(false);
    expect(shouldBlurEditorOnEscape({ ...baseEvent, metaKey: true }, emptyDoc)).toBe(false);
    expect(shouldBlurEditorOnEscape(baseEvent, overlayDoc)).toBe(false);
    expect(queriedSelector).toContain('[data-workbench] dialog[open]');
    expect(queriedSelector).toContain('[data-workbench] [popover]:popover-open');
    expect(queriedSelector).toContain('.menu-popup');
    expect(queriedSelector).toContain('[role="menu"]');
    expect(queriedSelector).toContain('.popover');
  });
});
