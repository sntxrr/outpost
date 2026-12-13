import { Annotation, Compartment, EditorSelection, EditorState, Prec, StateField, Text, Transaction, type Extension } from '@codemirror/state';
import {
  Decoration,
  EditorView,
  drawSelection,
  highlightActiveLine,
  keymap,
  lineNumbers,
  type DecorationSet,
  type KeyBinding,
} from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { yamlFrontmatter } from '@codemirror/lang-yaml';
import { searchKeymap, highlightSelectionMatches } from '@codemirror/search';
import { tags as t } from '@lezer/highlight';
import { EDITOR_OVERLAY_SELECTOR } from '../lib/overlay-selectors';
import { selectionTouches } from './idle-source';
import { listIndentKeymap, markdownReturnKeymap } from './list-editing';
import { obsidianSyntax } from './obsidian-syntax';
import { styledMarkdown } from './styled-markdown';
import { formattingKeys, styledActions, type OpenTemplatePicker } from './styled-actions';
import { emojiShortcodeExtension } from '../components/emoji/codemirror-emoji';
import { canCompleteInMarkdown } from './attachment-actions';
import { attachmentWidgets } from './attachment-widgets';
import { completeItemLink, notesAutocompletion } from './item-link-autocomplete';
import { itemLinkWidgets } from './item-links';
import { styledTableEditor, tableToggleModeFacet } from './table-editor';
import { completeNoteTag } from './tag-autocomplete';
import { completeWikilink, wikilinkWidgets } from './wikilink-editor';
import { clampSelectionOffset } from './resume';

export type EditorMode = 'styled' | 'raw';
export const propertyEdit = Annotation.define<boolean>();
export const externalSync = Annotation.define<boolean>();

/**
 * CodeMirror's default keymap minus bindings that collide with Outpost's global
 * shell shortcuts:
 * - `Mod-[` and `Mod-]` (which bind `Ctrl-[` / `Ctrl-]` on Windows/Linux and
 *   would swallow the drawer toggles; `Tab` / `Shift+Tab` handles indenting)
 * - `mac: 'Shift-Alt-m'` (`toggleTabFocusMode`), which would otherwise swallow
 *   `Option+Shift+M` (`nav.email`) on macOS.
 */
export const editorDefaultKeymap: readonly KeyBinding[] = defaultKeymap
  .filter((binding) => binding.key !== 'Mod-[' && binding.key !== 'Mod-]')
  .map((binding) => {
    if (binding.mac !== 'Shift-Alt-m') return binding;
    const { mac: _dropped, ...rest } = binding;
    return rest;
  });

export type EditorEscapeBehavior = 'pane' | 'workbench' | 'dialog';

export const EDITOR_ESCAPE_TARGET_SELECTOR =
  '[data-testid="note-editor-pane"], [data-testid="notes-scratchpad-pane"], [data-testid="workbench-scratchpad"]';

/**
 * General CodeMirror `Escape` guard: returns true only when `Escape` has no
 * modifiers, is not part of IME composition, was not already consumed by any
 * inner editor feature (autocomplete, selection formatting toolbar, external-link
 * editor, table-cell editors, slash/emoji/link popups, search panel, or selection
 * collapse), and no overlay matching `INNER_OVERLAY_SELECTOR` is open.
 */
export function shouldBlurEditorOnEscape(
  event: Pick<KeyboardEvent, 'key' | 'defaultPrevented' | 'isComposing' | 'altKey' | 'ctrlKey' | 'metaKey' | 'shiftKey'>,
  doc: Pick<Document, 'querySelector'> | null = typeof document !== 'undefined' ? document : null,
): boolean {
  if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return false;
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return false;
  if (doc?.querySelector(EDITOR_OVERLAY_SELECTOR)) return false;
  return true;
}

/**
 * Moves focus out of CodeMirror to the enclosing non-text editor pane wrapper
 * (`note-editor-pane`, `notes-scratchpad-pane`, or `workbench-scratchpad`) so
 * single-key shortcuts work immediately without landing inside list containers
 * where `Delete` / `Backspace` trash items.
 */
export function blurEditorToPane(view: EditorView): HTMLElement | null {
  const pane = view.dom.closest<HTMLElement>(EDITOR_ESCAPE_TARGET_SELECTOR);
  if (pane) {
    pane.focus({ preventScroll: true });
    if (!view.hasFocus) return pane;
  }
  view.contentDOM.blur();
  return pane;
}

export function createEditorEscapeExtension(behavior: EditorEscapeBehavior): Extension {
  return Prec.lowest(
    EditorView.domEventHandlers({
      keydown(event, view) {
        if (behavior === 'dialog') return false;
        const doc = view.dom.ownerDocument;
        if (!shouldBlurEditorOnEscape(event, doc)) return false;

        if (behavior === 'workbench') {
          const drawer = view.dom.closest<HTMLElement>('[data-workbench]');
          const isFloating = Boolean(drawer && drawer.dataset.docked !== 'true');
          blurEditorToPane(view);
          if (isFloating) {
            // Let the same Escape event bubble to the floating Workbench drawer
            // so one Escape closes it and restores focus to workbench-toggle.
            return false;
          }
          // Docked Workbench keeps focus on the non-text Scratchpad panel and
          // swallows Escape so it neither closes Workbench nor leaks to the app behind it.
          event.preventDefault();
          event.stopPropagation();
          return true;
        }

        blurEditorToPane(view);
        event.preventDefault();
        event.stopPropagation();
        return true;
      },
    }),
  );
}

/**
 * Detect whether a UTF-8 Markdown document uses pure CRLF line endings.
 * Explicit lineSeparator configuration in CodeMirror 6 guarantees that untouched
 * lines, CRLF vs LF endings, mixed endings, missing trailing newlines, and UTF-8
 * BOMs round-trip byte-for-byte without normalization.
 */
export function detectLineSeparator(content: string): '\r\n' | '\n' {
  if (content.includes('\r\n') && !content.replace(/\r\n/g, '').includes('\n')) {
    return '\r\n';
  }
  return '\n';
}

/**
 * Serialize the CodeMirror document using the state's configured lineBreak
 * (unlike doc.toString(), which always joins lines with LF).
 */
export function serializeEditorDoc(state: EditorState): string {
  return state.doc.sliceString(0, state.doc.length, state.lineBreak);
}

/**
 * Synchronize a live CodeMirror view with an external draft update (for example
 * from another editor in the same tab sharing the same NoteSession, or a
 * programmatic clear after Save as Note) without triggering onDocChange back
 * into the session or polluting local undo history.
 */
export function syncEditorDoc(
  view: EditorView,
  nextDoc: string,
  rebuildState: (doc: string) => EditorState,
): boolean {
  const currentDoc = serializeEditorDoc(view.state);
  if (currentDoc === nextDoc) return false;

  const nextLineSeparator = detectLineSeparator(nextDoc);
  if (nextLineSeparator !== view.state.lineBreak) {
    const state = rebuildState(nextDoc);
    const previous = view.state.selection;
    const clamp = (position: number) => Math.min(position, state.doc.length);
    const selection = EditorSelection.create(
      previous.ranges.map(({ anchor, head }) => EditorSelection.range(clamp(anchor), clamp(head))),
      previous.mainIndex,
    );
    const { scrollTop, scrollLeft } = view.scrollDOM;
    view.setState(state.update({ selection }).state);
    view.scrollDOM.scrollTop = scrollTop;
    view.scrollDOM.scrollLeft = scrollLeft;
    return true;
  }

  const currentInternal = view.state.doc.toString();
  const nextInternal = nextLineSeparator === '\r\n'
    ? nextDoc.split('\r\n').join('\n')
    : nextDoc;

  let prefix = 0;
  const maxPrefix = Math.min(currentInternal.length, nextInternal.length);
  while (prefix < maxPrefix && currentInternal.charCodeAt(prefix) === nextInternal.charCodeAt(prefix)) {
    prefix++;
  }
  let suffix = 0;
  const maxSuffix = Math.min(currentInternal.length - prefix, nextInternal.length - prefix);
  while (
    suffix < maxSuffix &&
    currentInternal.charCodeAt(currentInternal.length - 1 - suffix) ===
      nextInternal.charCodeAt(nextInternal.length - 1 - suffix)
  ) {
    suffix++;
  }

  const from = prefix;
  const to = currentInternal.length - suffix;
  const insert = nextInternal.slice(prefix, nextInternal.length - suffix);

  view.dispatch({
    changes: { from, to, insert },
    annotations: [externalSync.of(true), Transaction.addToHistory.of(false)],
  });
  return true;
}

export const outpostHighlightStyle = HighlightStyle.define([
  { tag: [t.heading1, t.heading2, t.heading3, t.heading4, t.heading5, t.heading6], color: 'var(--text-primary)', fontWeight: '650' },
  { tag: t.strong, fontWeight: '650', color: 'var(--text-primary)' },
  { tag: t.emphasis, fontStyle: 'italic' },
  { tag: t.strikethrough, textDecoration: 'line-through', color: 'var(--text-muted)' },
  { tag: [t.keyword, t.controlKeyword, t.definitionKeyword], color: 'var(--accent-text)' },
  { tag: [t.string, t.special(t.string)], color: 'var(--status-ok)' },
  { tag: [t.number, t.bool, t.atom], color: 'var(--status-warn)' },
  { tag: [t.comment, t.meta], color: 'var(--text-muted)' },
  { tag: [t.propertyName, t.attributeName], color: 'var(--accent-text)' },
  { tag: [t.processingInstruction, t.punctuation], color: 'var(--text-muted)' },
  { tag: t.link, color: 'var(--accent-text)', textDecoration: 'underline' },
  { tag: t.url, color: 'var(--text-muted)' },
]);

export const outpostSyntaxTheme = syntaxHighlighting(outpostHighlightStyle);

function findFrontmatterEndLine(doc: Text): number {
  if (doc.lines < 2) return 0;
  const first = doc.line(1).text.replace(/^\uFEFF|\r$/g, '');
  if (first !== '---') return 0;
  for (let n = 2; n <= doc.lines; n++) {
    const text = doc.line(n).text.replace(/\r$/, '');
    if (text === '---' || text === '...') {
      return n;
    }
  }
  return 0;
}

function hideFrontmatter(state: EditorState): DecorationSet {
  const end = findFrontmatterEndLine(state.doc);
  if (!end || end === state.doc.lines) return Decoration.none;
  const to = state.doc.line(end).to;
  if (selectionTouches(state, 0, to)) return Decoration.none;
  return Decoration.set([Decoration.replace({ block: true }).range(0, to)]);
}

const styledFrontmatter = StateField.define<DecorationSet>({
  create: hideFrontmatter,
  update(value, transaction) {
    return transaction.docChanged || transaction.selection ? hideFrontmatter(transaction.state) : value;
  },
  provide: (field) => EditorView.decorations.from(field),
});

const protectHiddenFrontmatter = EditorState.changeFilter.of((transaction) => {
  if (!transaction.docChanged || transaction.annotation(propertyEdit) ||
    transaction.annotation(externalSync) ||
    transaction.isUserEvent('undo') || transaction.isUserEvent('redo')) return true;
  const hidden = transaction.startState.field(styledFrontmatter).iter();
  if (!hidden.value) return true;

  // Protect the closing delimiter's newline as well as the hidden text.
  // Inserting at the start of the first body line remains valid.
  let touchesFrontmatter = false;
  transaction.changes.iterChangedRanges((from) => {
    if (from <= hidden.to) touchesFrontmatter = true;
  });
  return !touchesFrontmatter;
});

export function createStyledExtension(openTemplate?: OpenTemplatePicker): Extension {
  return [
    styledTheme,
    styledMarkdown,
    styledTableEditor,
    styledActions(openTemplate),
    attachmentWidgets,
    itemLinkWidgets,
    wikilinkWidgets,
    styledFrontmatter,
    protectHiddenFrontmatter,
    EditorView.atomicRanges.of((view) => view.state.field(styledFrontmatter)),
  ];
}

// CodeMirror's own base theme sets fonts and black cursors outside our CSS
// layers, so both mode typography and theme-aware cursors are set here, where
// they outrank those defaults.
const cursorThemeSpec = {
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--accent)' },
  '.cm-content': { caretColor: 'var(--accent)' },
  '@media (forced-colors: active)': {
    '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'CanvasText' },
    '.cm-content': { caretColor: 'auto' },
  },
};
const styledTheme = EditorView.theme({
  ...cursorThemeSpec,
  '.cm-scroller': { fontFamily: 'var(--font-sans)', fontSize: '0.96875rem', lineHeight: '1.7' },
  // Writing, not code: no bar behind the line the cursor is on.
  '.cm-activeLine': { backgroundColor: 'transparent' },
});
const rawTheme = EditorView.theme({
  ...cursorThemeSpec,
  '.cm-scroller': { fontFamily: 'var(--font-mono)', fontSize: '0.875rem', lineHeight: '1.65' },
  // Override CodeMirror's unlayered light/dark gutter band and border so only
  // halftoned line numbers render transparently in both light and dark themes.
  '.cm-gutters': {
    backgroundColor: 'transparent',
    border: 'none',
    color: 'color-mix(in srgb, var(--text-muted) 65%, transparent)',
    userSelect: 'none',
  },
  '.cm-gutters.cm-gutters-before': {
    borderRightWidth: '0',
    paddingInlineEnd: '0.5rem',
  },
  '.cm-gutters.cm-gutters-after': {
    borderLeftWidth: '0',
  },
  '.cm-lineNumbers .cm-gutterElement': {
    paddingInline: '0.25rem 0.5rem',
    minWidth: '2.25rem',
    fontVariantNumeric: 'tabular-nums',
  },
  '.cm-activeLineGutter': {
    backgroundColor: 'transparent',
    color: 'var(--text-secondary)',
  },
  '.cm-activeLine': {
    backgroundColor: 'color-mix(in srgb, var(--bg-hover) 70%, transparent)',
  },
});

export function createRawExtension(): Extension {
  return [
    rawTheme,
    lineNumbers(),
    notesAutocompletion([completeWikilink, completeNoteTag, completeItemLink]),
    EditorView.editorAttributes.of({ class: 'outpost-cm-raw' }),
  ];
}

/**
 * First document offset strictly after concealed YAML frontmatter in Styled
 * mode, or 0 when no frontmatter is concealed (Raw mode, no frontmatter, or a
 * frontmatter-only document with no body line after the closing fence).
 */
export function concealedFrontmatterMinPos(doc: Text, mode: EditorMode): number {
  if (mode !== 'styled') return 0;
  const yamlEnd = findFrontmatterEndLine(doc);
  if (yamlEnd <= 0 || yamlEnd >= doc.lines) return 0;
  return doc.line(yamlEnd + 1).from;
}

/**
 * Default initial caret offset for a freshly opened note: skips concealed YAML
 * frontmatter and a leading `# Title` heading in Styled mode so its markers
 * stay hidden.
 */
export function defaultEditorAnchor(doc: Text, mode: EditorMode): number {
  const yamlEnd = mode === 'styled' ? findFrontmatterEndLine(doc) : 0;
  let first = yamlEnd > 0 && yamlEnd < doc.lines ? yamlEnd + 1 : 1;
  // A leading `# Title` is the note's title: start below it, so its marker stays hidden.
  if (mode === 'styled' && first < doc.lines && /^ {0,3}#[ \t]/.test(doc.line(first).text)) first++;
  return doc.line(first).from;
}

export interface EditorBufferConfig {
  doc: string;
  mode: EditorMode;
  modeCompartment: Compartment;
  resourceExtensions?: Extension;
  onToggleMode?: () => void;
  onDocChange?: (nextDoc: string) => void;
  openTemplate?: OpenTemplatePicker;
  /** Optional initial selection (clamped to doc length and skipping concealed frontmatter in Styled mode). */
  initialSelection?: { anchor: number; head: number };
}

export function createMarkdownEditorState({
  doc,
  mode,
  modeCompartment,
  resourceExtensions,
  onToggleMode,
  onDocChange,
  openTemplate,
  initialSelection,
}: EditorBufferConfig): EditorState {
  const lineSeparator = detectLineSeparator(doc);
  const extensions: Extension[] = [
    EditorState.lineSeparator.of(lineSeparator),
    history(),
    drawSelection(),
    highlightActiveLine(),
    highlightSelectionMatches(),
    EditorView.lineWrapping,
    EditorView.contentAttributes.of({
      'aria-label': 'Note editor',
      spellcheck: 'true',
    }),
    yamlFrontmatter({
      content: markdown({
        base: markdownLanguage,
        extensions: [obsidianSyntax],
        addKeymap: false,
      }),
    }),
    outpostSyntaxTheme,
    formattingKeys,
    markdownReturnKeymap,
    listIndentKeymap,
    ...(onToggleMode ? [tableToggleModeFacet.of(onToggleMode)] : []),
    emojiShortcodeExtension({ canComplete: canCompleteInMarkdown }),
    keymap.of([
      ...(onToggleMode
        ? [{
            key: 'Mod-e',
            run: () => {
              onToggleMode();
              return true;
            },
          }]
        : []),
      ...editorDefaultKeymap,
      ...historyKeymap,
      ...searchKeymap,
      indentWithTab,
    ]),
    createEditorEscapeExtension('pane'),
    modeCompartment.of(mode === 'styled' ? createStyledExtension(openTemplate) : createRawExtension()),
  ];

  if (resourceExtensions) extensions.push(resourceExtensions);

  if (onDocChange) {
    extensions.push(
      EditorView.updateListener.of((update) => {
        if (update.docChanged && !update.transactions.every((tr) => tr.annotation(externalSync))) {
          onDocChange(serializeEditorDoc(update.state));
        }
      }),
    );
  }

  const text = Text.of(doc.split(lineSeparator));
  const minOffset = concealedFrontmatterMinPos(text, mode);
  const selection = initialSelection
    ? EditorSelection.single(
        clampSelectionOffset(initialSelection.anchor, text.length, minOffset),
        clampSelectionOffset(initialSelection.head, text.length, minOffset),
      )
    : EditorSelection.cursor(defaultEditorAnchor(text, mode));
  return EditorState.create({ doc: text, selection, extensions });
}
