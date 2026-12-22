import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CompletionContext } from '@codemirror/autocomplete';
import { EditorSelection, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { describe, expect, it } from 'vitest';
import { serializeEditorDoc } from './editor-buffer';
import { insertHorizontalRule, insertTable } from './format-commands';
import { readFormatState } from './format-bar';
import { transformListPaste } from './list-paste';
import { expandStyledClipboardRange } from './styled-clipboard';
import { exitEmptyBlockquote, styledTagOptions, unwrapLineMarker } from './styled-markdown';
import { interactiveTableEditorEnabled } from './table-editor';
import {
  completeStandaloneWikilink,
  createStandaloneMarkdownState,
  filterTaskWikilinkSuggestions,
  isRelativeNoteWikilinkTarget,
  parseTaskWikilinkRef,
  standaloneEditorSurface,
  standaloneWikilinkScope,
  type StandaloneEditorSurface,
  type StandaloneWikilinkScope,
} from './markdown-editor';
import { finishParse } from './test-parse';

function makeScope(overrides: Partial<StandaloneWikilinkScope> = {}): StandaloneWikilinkScope {
  return {
    queryClient: {} as StandaloneWikilinkScope['queryClient'],
    userID: 'usr_1',
    enableTaskLinks: true,
    suggestNotes: async (query) => {
      const notes = [
        { target: 'Projects/Leaf', label: 'Leaf', path: 'Notes/Projects/Leaf.md' },
        { target: 'Projects/Leaf|Green', label: 'Green', path: 'Notes/Projects/Leaf.md' },
        { target: 'Plan', label: 'Plan', path: 'Notes/Plan.md' },
      ];
      const q = query.trim().toLowerCase();
      return notes.filter((n) => !q || n.label.toLowerCase().includes(q) || n.path.toLowerCase().includes(q));
    },
    suggestTasks: async (query) =>
      filterTaskWikilinkSuggestions(
        [
          {
            id: 'tsk_1',
            ref: 'T-01',
            title: 'Plan Lisbon trip',
            subtasks: [
              { id: 'tsk_2', ref: 'T-02', title: 'Book flights' },
              { id: 'tsk_3', ref: 'T-03', title: 'Trashed sub', deleted_at: '2026-12-01T00:00:00Z' },
            ],
          },
          { id: 'tsk_12', ref: 'T-12', title: 'Renew passport' },
          { id: 'tsk_99', ref: 'T-99', title: 'Archived task', archived_at: '2026-12-01T00:00:00Z' },
        ],
        query,
      ),
    resolveNote: async () => ({ status: 'missing', creatable: false }),
    resolveTask: async () => null,
    openNote: () => {},
    openTask: () => {},
    ...overrides,
  };
}

describe('parseTaskWikilinkRef', () => {
  it('normalizes valid T- references with optional label or heading', () => {
    expect(parseTaskWikilinkRef('T-01')).toBe('T-01');
    expect(parseTaskWikilinkRef('t-1')).toBe('T-01');
    expect(parseTaskWikilinkRef('T-012')).toBe('T-12');
    expect(parseTaskWikilinkRef('t-100')).toBe('T-100');
    expect(parseTaskWikilinkRef('T-12|Renew passport')).toBe('T-12');
    expect(parseTaskWikilinkRef(' T-5 #details | Short ')).toBe('T-05');
  });

  it('returns null for non-task wikilink targets', () => {
    expect(parseTaskWikilinkRef('Leaf')).toBeNull();
    expect(parseTaskWikilinkRef('Projects/Leaf')).toBeNull();
    expect(parseTaskWikilinkRef('T-0')).toBeNull();
    expect(parseTaskWikilinkRef('T-abc')).toBeNull();
    expect(parseTaskWikilinkRef('')).toBeNull();
  });
});

describe('filterTaskWikilinkSuggestions', () => {
  it('flattens active subtasks, excludes trashed/archived tasks, and ranks ref matches first', () => {
    const tasks = [
      {
        id: 'tsk_1',
        ref: 'T-01',
        title: 'Plan trip',
        subtasks: [
          { id: 'tsk_2', ref: 'T-02', title: 'Book flights' },
          { id: 'tsk_3', ref: 'T-03', title: 'Deleted sub', deleted_at: '2026-12-01T00:00:00Z' },
        ],
      },
      { id: 'tsk_12', ref: 'T-12', title: 'Check T-1 notes' },
      { id: 'tsk_13', ref: 'T-13', title: 'Archived', archived_at: '2026-12-01T00:00:00Z' },
    ];

    expect(filterTaskWikilinkSuggestions(tasks, 'T-1').map((t) => t.ref)).toEqual(['T-01', 'T-12']);
    expect(filterTaskWikilinkSuggestions(tasks, 'flights').map((t) => t.ref)).toEqual(['T-02']);
    expect(filterTaskWikilinkSuggestions(tasks, '').map((t) => t.ref)).toEqual(['T-01', 'T-02', 'T-12']);
  });
});

describe('standalone Markdown editor wikilink autocomplete', () => {
  it('completes [[T- tasks ahead of notes and returns notes for note queries', async () => {
    const scope = makeScope();
    const state = finishParse(createStandaloneMarkdownState({
      doc: 'See [[T-1',
      scope,
    }));
    const ctx = new CompletionContext(state, state.doc.length, true);
    const result = await completeStandaloneWikilink(ctx);
    expect(result).not.toBeNull();
    expect(result?.from).toBe(4);
    expect(result?.options.map((o) => o.label)).toEqual(['T-01', 'T-12']);

    const noteState = finishParse(createStandaloneMarkdownState({ doc: 'See [[Gre', scope }));
    const noteRes = await completeStandaloneWikilink(new CompletionContext(noteState, noteState.doc.length, true));
    expect(noteRes?.options.map((o) => o.label)).toEqual(['Green']);
  });

  it('keeps #tags and @contacts plain text and ignores [[ inside inline code', async () => {
    const scope = makeScope();
    for (const doc of ['Track #work', 'Ask @dana', 'Code `[[T-1`']) {
      const state = finishParse(createStandaloneMarkdownState({ doc, scope }));
      const pos = doc.endsWith('`') ? doc.length - 1 : doc.length;
      const res = await completeStandaloneWikilink(new CompletionContext(state, pos, true));
      expect(res).toBeNull();
    }
  });

  it('omits task completions when enableTaskLinks is false', async () => {
    const scope = makeScope({ enableTaskLinks: false });
    const state = finishParse(createStandaloneMarkdownState({ doc: 'See [[T-1', scope }));
    const res = await completeStandaloneWikilink(new CompletionContext(state, state.doc.length, true));
    expect(res).toBeNull();

    // Ensure scope facet is wired without requiring note.in_note_folder.
    const plain = EditorState.create({ doc: '[[Plan', extensions: [standaloneWikilinkScope.of(scope)] });
    expect(plain.facet(standaloneWikilinkScope)).toBe(scope);
  });

  it('skips relative and self-heading note queries (#, ./, ../) in standalone mode', async () => {
    expect(isRelativeNoteWikilinkTarget('#Heading')).toBe(true);
    expect(isRelativeNoteWikilinkTarget('./Sibling')).toBe(true);
    expect(isRelativeNoteWikilinkTarget('../Parent')).toBe(true);
    expect(isRelativeNoteWikilinkTarget('Projects/Leaf#Growth')).toBe(false);

    let noteCalls = 0;
    const scope = makeScope({
      enableTaskLinks: false,
      suggestNotes: async () => {
        noteCalls++;
        return [{ target: 'Plan', label: 'Plan', path: 'Notes/Plan.md' }];
      },
    });
    for (const doc of ['[[#Head', '[[./sib', '[[../up']) {
      const state = finishParse(createStandaloneMarkdownState({ doc, scope }));
      const res = await completeStandaloneWikilink(new CompletionContext(state, state.doc.length, true));
      expect(res).toBeNull();
    }
    expect(noteCalls).toBe(0);
  });
});

describe('standalone Markdown editor cursor theme, list paste, and hanging indents', () => {
  it('emits theme-aware cursor colors and hanging-indent .cm-line rules via EditorView.theme', () => {
    const state = createStandaloneMarkdownState({ doc: '- item' });
    const css = state.facet(EditorView.styleModule).map((m) => m.getRules()).join('\n');
    expect(css).toContain('border-left-color: var(--accent)');
    expect(css).toContain('caret-color: var(--accent)');
    expect(css).toContain('.cm-line.cm-styled-list-line');
    expect(css).toContain('padding-inline:');
    expect(css).toContain('text-indent:');
  });

  it('wires listPaste into StandaloneMarkdownEditor for double-bullet stripping and skips fenced code', () => {
    const base = finishParse(createStandaloneMarkdownState({ doc: '- ' }));
    const state = base.update({ selection: EditorSelection.cursor(2) }).state;

    const insert = transformListPaste(state, '• Scratchpad item\n  - Subtask');
    expect(insert).not.toBeNull();
    const next = state.update({ changes: { from: 2, to: 2, insert: insert! } }).state;
    expect(serializeEditorDoc(next)).toBe('- Scratchpad item\n  - Subtask');

    const fenced = finishParse(createStandaloneMarkdownState({ doc: '```\n- \n```' }))
      .update({ selection: EditorSelection.cursor(6) }).state;
    expect(transformListPaste(fenced, '- inside code')).toBeNull();
  });

  it('exposes the explicit standalone surface facet across scratchpad, workbench, and task surfaces', () => {
    // Defaults conservatively to 'task' when omitted in unit helpers.
    expect(createStandaloneMarkdownState({ doc: '' }).facet(standaloneEditorSurface)).toBe('task');

    const surfaces: StandaloneEditorSurface[] = ['scratchpad', 'workbench', 'task'];
    for (const surface of surfaces) {
      const state = finishParse(createStandaloneMarkdownState({ doc: '### Title\n> Quote\n> ', surface }));
      expect(state.facet(standaloneEditorSurface)).toBe(surface);

      // Styled copy/cut expansion, blockquote styling, Backspace unwrap, and Return exit work identically across all standalone surfaces.
      const expanded = expandStyledClipboardRange(state, { from: 4, to: 9 });
      expect(expanded).toEqual({ from: 0, to: 9, expanded: true });

      const css = state.facet(EditorView.styleModule).map((m) => m.getRules()).join('\n');
      expect(css).toContain('.cm-line.cm-styled-quote-line');

      let quoteExit = state.update({ selection: EditorSelection.cursor(state.doc.line(3).to) }).state;
      expect(exitEmptyBlockquote({ state: quoteExit, dispatch: (tr) => { quoteExit = finishParse(tr.state); } })).toBe(true);
      expect(serializeEditorDoc(quoteExit)).toBe('### Title\n> Quote\n\n');

      let quoteUnwrap = finishParse(createStandaloneMarkdownState({ doc: '> > Nested', surface }))
        .update({ selection: EditorSelection.cursor(4) }).state;
      expect(unwrapLineMarker({ state: quoteUnwrap, dispatch: (tr) => { quoteUnwrap = finishParse(tr.state); } })).toBe(true);
      expect(serializeEditorDoc(quoteUnwrap)).toBe('> Nested');
    }
  });

  it('enables styled #tag pills on scratchpad and workbench surfaces and disables them on task descriptions', () => {
    const taskState = createStandaloneMarkdownState({ doc: 'Track #work today', surface: 'task' });
    expect(taskState.facet(styledTagOptions).enabled).toBe(false);

    const scratchpadState = createStandaloneMarkdownState({ doc: 'Track #work today', surface: 'scratchpad' });
    expect(scratchpadState.facet(styledTagOptions).enabled).toBe(true);

    const workbenchState = createStandaloneMarkdownState({ doc: 'Track #work today', surface: 'workbench' });
    expect(workbenchState.facet(styledTagOptions).enabled).toBe(true);
  });

  it('supports Table, Horizontal rule, and format state tracking on task descriptions while keeping tables non-interactive', () => {
    let state = finishParse(createStandaloneMarkdownState({
      doc: 'Agenda',
      surface: 'task',
      initialSelection: { anchor: 6, head: 6 },
    }));
    expect(state.facet(interactiveTableEditorEnabled)).toBe(false);

    expect(insertTable({ state, dispatch: (tr) => { state = finishParse(tr.state); } })).toBe(true);
    expect(serializeEditorDoc(state)).toBe('Agenda\n\n| Column A | Column B |\n| --- | --- |\n|  |  |');
    expect(state.sliceDoc(state.selection.main.from, state.selection.main.to)).toBe('Column A');

    state = state.update({ selection: EditorSelection.cursor(state.doc.length) }).state;
    expect(insertHorizontalRule({ state, dispatch: (tr) => { state = finishParse(tr.state); } })).toBe(true);
    expect(serializeEditorDoc(state)).toContain('\n\n---\n\n');

    const checklistState = finishParse(createStandaloneMarkdownState({
      doc: '- [ ] **Ship** *toolbar*',
      surface: 'task',
      initialSelection: { anchor: 10, head: 10 },
    }));
    expect(readFormatState(checklistState)).toEqual({
      bold: true,
      italic: false,
      strike: false,
      block: 'checklist',
    });
  });
});
