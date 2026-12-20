import type { Extension } from '@codemirror/state';
import { Decoration, MatchDecorator, ViewPlugin, type DecorationSet, type EditorView, type ViewUpdate } from '@codemirror/view';

const propertyFilter = /[^\s=<>!]+\s*(?:!=|<=|>=|=|<|>)\s*(?:"[^"]*"|\S+)/gu;
const edgePunctuation = /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu;

/** The words of a Notes search worth marking in the open note. Property filters such as `status = draft` are left out. */
export function searchTerms(query: string | undefined): string[] {
  if (!query) return [];
  const words = query.replace(propertyFilter, ' ').split(/\s+/)
    .map((word) => word.replace(edgePunctuation, '').toLocaleLowerCase())
    .filter((word) => [...word].length >= 2);
  return [...new Set(words)];
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const mark = Decoration.mark({ class: 'cm-search-term' });

/** Marks each place a search word starts a word, the way the search matches by prefix. */
export function searchHighlight(terms: readonly string[]): Extension {
  if (terms.length === 0) return [];
  const regexp = new RegExp(`(?<![\\p{L}\\p{N}])(?:${terms.map(escapeRegExp).join('|')})`, 'giu');
  const decorator = new MatchDecorator({ regexp, decoration: mark });
  return ViewPlugin.fromClass(class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = decorator.createDeco(view);
    }
    update(update: ViewUpdate) {
      this.decorations = decorator.updateDeco(update, this.decorations);
    }
  }, { decorations: (plugin) => plugin.decorations });
}
