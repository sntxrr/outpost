import { completionStatus, startCompletion } from '@codemirror/autocomplete';
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import {
  EditorSelection,
  EditorState,
  StateEffect,
  StateField,
  type Extension,
  type Transaction,
  type TransactionSpec,
} from '@codemirror/state';
import { EditorView, ViewPlugin, type ViewUpdate } from '@codemirror/view';
import { canCompleteInMarkdown } from './attachment-actions';
import { findItemLinkTrigger, itemLinkAutocompleteAdapter } from './item-link-autocomplete';
import { frontmatterEnd } from './obsidian-syntax';

/**
 * Matches the text before the caret on a line that holds nothing but a
 * Markdown block prefix the editor inserted for the user: an empty line,
 * a bullet, an ordered marker, a checklist marker, or a blockquote marker.
 */
const PREFIX_ONLY_RE = /^[ \t]*(?:(?:>[ \t]?)+[ \t]*)?(?:(?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?)?$/;
const LOWERCASE_LETTER_RE = /^\p{Ll}$/u;
const NO_CAPITALIZE_NODES = new Set(['FencedCode', 'CodeBlock', 'InlineCode', 'Frontmatter', 'ObsidianComment', 'HTMLBlock']);

/**
 * True when `before` (the text between line start and caret) is only an
 * auto-inserted Markdown block prefix, so the next typed letter starts a
 * sentence.
 */
export function isSentenceStartPrefix(before: string): boolean {
  return PREFIX_ONLY_RE.test(before);
}

function insideNoCapitalizeNode(state: EditorState, pos: number): boolean {
  if (pos < frontmatterEnd(state)) return true;
  const tree = ensureSyntaxTree(state, pos, 50) ?? syntaxTree(state);
  const node = tree.resolveInner(pos, -1).cursor();
  do {
    if (NO_CAPITALIZE_NODES.has(node.name)) return true;
  } while (node.parent());
  return false;
}

function insertedLineBreak(tr: Transaction): boolean {
  let found = false;
  tr.changes.iterChanges((_fromA, _toA, _fromB, _toB, inserted) => {
    if (!found && inserted.lines > 1) found = true;
  });
  return found;
}

const clearPendingCapital = StateEffect.define<null>();

/**
 * Remembers the caret offset right after a programmatic line break or list,
 * checklist, or quote prefix (Enter list continuation, toolbar Bullets /
 * Numbered / Checklist / Quote). The software keyboard cannot see a sentence
 * start there because Styled mode replaces `- [ ] ` with a widget, so the
 * first lowercase letter typed at that offset is capitalized instead.
 */
const pendingSentenceCapital = StateField.define<number | null>({
  create: () => null,
  update(value, tr) {
    if (tr.effects.some((effect) => effect.is(clearPendingCapital))) return null;
    if (
      tr.isUserEvent('input.type')
      || tr.isUserEvent('input.paste')
      || tr.isUserEvent('input.drop')
      || tr.isUserEvent('input.complete')
      || tr.isUserEvent('delete')
      || tr.isUserEvent('undo')
      || tr.isUserEvent('redo')
    ) {
      return null;
    }
    const { state } = tr;
    const main = state.selection.main;
    if (tr.docChanged && tr.isUserEvent('input') && state.selection.ranges.length === 1 && main.empty) {
      const line = state.doc.lineAt(main.head);
      const before = state.sliceDoc(line.from, main.head);
      const after = state.sliceDoc(main.head, line.to);
      const startsSentence = before.trim() !== ''
        ? isSentenceStartPrefix(before)
        : before === '' && insertedLineBreak(tr);
      if (startsSentence && after.trim() === '' && !insideNoCapitalizeNode(state, main.head)) {
        return main.head;
      }
      return null;
    }
    if (value === null) return null;
    if (tr.docChanged) {
      const mapped = tr.changes.mapPos(value, 1);
      return main.empty && main.head === mapped ? mapped : null;
    }
    if (tr.selection && !(main.empty && main.head === value)) return null;
    return value;
  },
});

const capitalizeFirstTypedLetter = EditorState.transactionFilter.of((tr): Transaction | readonly TransactionSpec[] => {
  if (!tr.docChanged || !tr.isUserEvent('input.type') || tr.isUserEvent('input.type.compose')) return tr;
  const pending = tr.startState.field(pendingSentenceCapital, false);
  if (pending === null || pending === undefined) return tr;
  const start = tr.startState.selection.main;
  if (!start.empty || start.head !== pending) return tr;

  let insertion: { from: number; to: number; text: string } | null = null;
  let changeCount = 0;
  tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    changeCount += 1;
    insertion = { from: fromA, to: toA, text: inserted.toString() };
  });
  const single = insertion as { from: number; to: number; text: string } | null;
  if (changeCount !== 1 || !single || single.from !== pending || single.to !== pending) return tr;
  if (!LOWERCASE_LETTER_RE.test(single.text)) return tr;

  const upper = single.text.toLocaleUpperCase();
  if (upper === single.text) return tr;
  return [{
    changes: { from: pending, to: pending, insert: upper },
    selection: EditorSelection.cursor(pending + upper.length),
    userEvent: 'input.type',
    scrollIntoView: true,
    effects: clearPendingCapital.of(null),
  }];
});

/**
 * Phone and tablet keyboards decide capitalization from the text before the
 * caret. `autocapitalize="sentences"` turns that on for CodeMirror's
 * contenteditable (which defaults it off), and the pending-capital filter
 * covers the spots where Styled widgets hide the Markdown prefix from the
 * keyboard.
 */
export const mobileSentenceCapitalization: Extension = [
  EditorView.contentAttributes.of({ autocapitalize: 'sentences', autocorrect: 'on' }),
  pendingSentenceCapital,
  capitalizeFirstTypedLetter,
];

const WIKILINK_TRIGGER_RE = /(?<![\\])!?\[\[[^\][|\r\n]{0,160}$/;

/**
 * True when the caret sits inside an unfinished `[[`, `![[`, or `@` query
 * that an autocomplete source can answer: never inside code, comments or
 * frontmatter, and `@` only where Item Links are on (not Task descriptions).
 */
export function caretInsideCompletionTrigger(state: EditorState): boolean {
  const main = state.selection.main;
  if (!main.empty || state.selection.ranges.length !== 1) return false;
  const line = state.doc.lineAt(main.head);
  const before = state.sliceDoc(line.from, main.head);
  if (WIKILINK_TRIGGER_RE.test(before)) return canCompleteInMarkdown(state, main.head);
  if (!state.facet(itemLinkAutocompleteAdapter)) return false;
  return findItemLinkTrigger(state, main.head, { explicit: true, active: true }) !== null;
}

function isPlainTyping(tr: Transaction): boolean {
  return tr.isUserEvent('input.type') || tr.isUserEvent('delete.backward') || tr.isUserEvent('input.complete');
}

/**
 * Text the person is writing right now (keyboard replacements, dictation,
 * the formatting bar). Paste, drop, undo, redo, cut, and edits that arrive
 * from sync carry no such intent, so they never pop the menu open.
 */
function isWritingInput(tr: Transaction): boolean {
  return tr.isUserEvent('input') && !tr.isUserEvent('input.paste') && !tr.isUserEvent('input.drop');
}

/**
 * Keeps `[[` / `@` autocomplete open while a query is being written on a
 * phone or tablet keyboard.
 *
 * CodeMirror only keeps a completion going for plain typing. Other writing
 * input closes it: text the native formatting bar inserts, and keyboard
 * replacements that land as a generic `input` change. When that leaves the
 * caret inside an unfinished trigger, this plugin restarts the query so the
 * live search picks up where the keyboard left off.
 */
export const keepTriggerCompletionAlive: Extension = ViewPlugin.fromClass(class {
  private scheduled = false;

  constructor(private readonly view: EditorView) {}

  update(update: ViewUpdate) {
    if (!update.docChanged || this.scheduled) return;
    const edits = update.transactions.filter((tr) => tr.docChanged);
    if (edits.every(isPlainTyping) || !edits.every(isWritingInput)) return;
    if (update.state.readOnly || !caretInsideCompletionTrigger(update.state)) return;
    if (completionStatus(update.state) !== null) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      if (!this.view.dom.isConnected) return;
      if (completionStatus(this.view.state) !== null || !caretInsideCompletionTrigger(this.view.state)) return;
      startCompletion(this.view);
    });
  }
});
