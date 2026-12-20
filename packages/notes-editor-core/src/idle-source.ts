import { syntaxTree } from '@codemirror/language';
import { StateField, type EditorState, type Range } from '@codemirror/state';
import { Decoration, EditorView } from '@codemirror/view';

export function selectionTouches(state: EditorState, from: number, to: number): boolean {
  return state.selection.ranges.some((range) => range.from <= to && range.to >= from);
}

export function revealSource(view: EditorView, position: number) {
  view.dispatch({ selection: { anchor: position }, scrollIntoView: true });
  view.focus();
}

// Block and multiline replacements must reach CodeMirror before it measures its viewport.
// Keep the parsed candidates while the selection moves, and show source for intersected ranges.
export function idleSourceDecorations(
  collect: (state: EditorState) => Range<Decoration>[],
  contextChanged?: (before: EditorState, after: EditorState) => boolean,
) {
  function create(state: EditorState, candidates = collect(state)) {
    return {
      candidates,
      visible: Decoration.set(candidates.filter(({ from, to }) => !selectionTouches(state, from, to)), true),
    };
  }

  return StateField.define({
    create: (state) => create(state),
    update(value, transaction) {
      const { startState, state } = transaction;
      if (transaction.docChanged || syntaxTree(startState) !== syntaxTree(state) || contextChanged?.(startState, state)) {
        return create(state);
      }
      if (!startState.selection.eq(state.selection)) return create(state, value.candidates);
      return value;
    },
    provide: (field) => EditorView.decorations.from(field, (value) => value.visible),
  });
}
