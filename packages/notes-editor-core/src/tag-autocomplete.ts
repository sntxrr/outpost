import { pickedCompletion, type Completion, type CompletionSource } from '@codemirror/autocomplete';
import { isolateHistory } from '@codemirror/commands';
import { Facet } from '@codemirror/state';
import { canCompleteInMarkdown } from './attachment-actions';
import { normalizeCanonicalTag, PRECEDING_FORBIDDEN_RE, TAG_CHAR_RE } from './inline-tags';

export { PRECEDING_FORBIDDEN_RE, TAG_CHAR_RE };

export interface TagSuggestion {
  readonly path: string;
  readonly count: number;
}

export interface TagAutocompleteAdapter {
  suggestTags: (prefix: string, signal: AbortSignal) => Promise<readonly TagSuggestion[]>;
}

/**
 * Pure host-adapter Facet for `#tag` autocomplete. Omitted on surfaces where
 * `#tag` autocomplete is disabled (for example, Task descriptions on web).
 */
export const tagAutocompleteAdapter = Facet.define<
  TagAutocompleteAdapter,
  TagAutocompleteAdapter | undefined
>({
  combine: (values) => values[0],
});

export type NoteTagAutocompleteScope = TagAutocompleteAdapter;
export const noteTagAutocompleteScope = tagAutocompleteAdapter;

function hasUnclosedWikilinkBefore(linePrefix: string): boolean {
  const lastOpen = linePrefix.lastIndexOf('[[');
  if (lastOpen < 0) return false;
  const lastClose = linePrefix.lastIndexOf(']]');
  return lastOpen > lastClose;
}

function insertTagCompletion(insert: string): Completion['apply'] {
  return (view, completion, from, to) => {
    view.dispatch({
      changes: { from, to, insert },
      selection: { anchor: from + insert.length },
      annotations: [pickedCompletion.of(completion), isolateHistory.of('full')],
      userEvent: 'input.complete',
      scrollIntoView: true,
    });
  };
}

export const completeNoteTag: CompletionSource = async (context) => {
  const { state, pos } = context;
  const adapter = state.facet(tagAutocompleteAdapter);
  if (!adapter || !canCompleteInMarkdown(state, pos)) return null;

  const line = state.doc.lineAt(pos);
  const offsetInLine = pos - line.from;
  let scan = offsetInLine;
  while (scan > 0 && TAG_CHAR_RE.test(line.text[scan - 1]!)) {
    scan--;
  }
  if (scan === 0 || line.text[scan - 1] !== '#') return null;

  const hashOffset = scan - 1;
  if (hashOffset > 0 && PRECEDING_FORBIDDEN_RE.test(line.text[hashOffset - 1]!)) {
    return null;
  }
  if (hasUnclosedWikilinkBefore(line.text.slice(0, hashOffset))) {
    return null;
  }

  const prefix = line.text.slice(hashOffset + 1, offsetInLine);
  // Avoid popping up on column-0 Markdown headings (`# `) before any tag character is typed,
  // unless autocomplete was explicitly requested (e.g. Ctrl+Space).
  if (hashOffset === 0 && prefix.length === 0 && !context.explicit) {
    return null;
  }
  let endOffset = offsetInLine;
  while (endOffset < line.text.length && TAG_CHAR_RE.test(line.text[endOffset]!)) {
    endOffset++;
  }

  const controller = new AbortController();
  context.addEventListener('abort', () => controller.abort(), { onDocChange: true });

  const items = await adapter.suggestTags(prefix, controller.signal).catch(() => [] as readonly TagSuggestion[]);
  if (context.aborted) return null;

  const options: Completion[] = items.map((item) => ({
    label: `#${item.path}`,
    detail: String(item.count),
    type: 'tag',
    apply: insertTagCompletion(`#${item.path}`),
  }));

  const normalized = normalizeCanonicalTag(prefix);
  if (normalized && !items.some((item) => item.path === normalized)) {
    options.push({
      label: `Create #${normalized}`,
      type: 'create-tag',
      apply: insertTagCompletion(`#${normalized}`),
    });
  }

  if (options.length === 0) return null;

  return {
    from: line.from + hashOffset,
    to: line.from + endOffset,
    filter: false,
    options,
  };
};
