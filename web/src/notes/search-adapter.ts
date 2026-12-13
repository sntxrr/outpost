import { BookOpen } from 'lucide-react';
import { isIndexing } from '../drive/listing';
import { focusFirstSearchResult, type PillarSearchAdapter } from '../shell/search-adapter';
import {
  isNoteSearchActive,
  searchNotesRequest,
  validateNoteSearch,
  type NoteSearchParams,
} from './search-query';

export type NoteSearchHit = NonNullable<Awaited<ReturnType<typeof searchNotesRequest>>['items']>[number];

export interface NotesSearchAdapterDeps {
  search?: typeof searchNotesRequest;
  focusFirstResult?: () => boolean;
}

export function createNotesSearchAdapter(
  deps: NotesSearchAdapterDeps = {},
): PillarSearchAdapter<NoteSearchHit, NoteSearchParams> {
  const searchFn = deps.search ?? searchNotesRequest;
  const focusFn = deps.focusFirstResult ?? (() => focusFirstSearchResult('notes'));

  return {
    pillar: 'notes',
    label: 'Notes',
    isEnabled: (capabilities) => Boolean(capabilities?.features.drive),
    validateSearch: validateNoteSearch,
    extractQuery: (searchParams) => validateNoteSearch(searchParams).q ?? '',
    isResultsOpen: (searchParams) => isNoteSearchActive(validateNoteSearch(searchParams)),
    buildResultsNavigation: ({ rawQuery, samePillar, replace, routeParams }) => {
      const trimmed = rawQuery.trim();
      const nextQ = trimmed ? rawQuery : undefined;
      const noteId = samePillar ? routeParams?.noteId : undefined;
      return {
        inputValue: rawQuery,
        expectedUrlQuery: nextQ ?? '',
        keepPhoneOpen: Boolean(trimmed),
        navigation: {
          to: noteId ? '/notes/$noteId' : '/notes',
          params: noteId ? { noteId } : undefined,
          search: (previous) => {
            if (!samePillar) return { q: nextQ };
            const valid = validateNoteSearch(previous);
            return { ...valid, in: valid.in === 'deleted' ? undefined : valid.in, q: nextQ };
          },
          replace,
          resetScroll: false,
        },
      };
    },
    buildClearNavigation: ({ routeParams }) => {
      const noteId = routeParams?.noteId;
      return {
        to: noteId ? '/notes/$noteId' : '/notes',
        params: noteId ? { noteId } : undefined,
        search: (previous) => {
          const valid = validateNoteSearch(previous);
          return { in: valid.in === 'deleted' ? undefined : valid.in };
        },
        replace: true,
        resetScroll: false,
      };
    },
    search: ({ query, limit }, signal) => searchFn({ q: query, limit }, signal),
    getHitId: (hit) => hit.id,
    coordinatePendingWith: ['drive'],
    refetchInterval: (error) => (isIndexing(error) ? 1000 : false),
    formatError: (error) => (isIndexing(error) ? 'Indexing Notes…' : 'Could not search Notes.'),
    mapHits: (hits, { navigate }) => hits.map((hit) => ({
      id: 'note-' + hit.id,
      label: hit.title,
      kind: 'result',
      pillar: 'notes',
      icon: BookOpen,
      path: hit.path,
      highlight: hit.title_highlight,
      snippet: hit.snippet,
      tags: hit.tags && hit.tags.length > 0 ? hit.tags : undefined,
      run: () => navigate({ to: '/notes/$noteId', params: { noteId: hit.id }, search: {} }),
    })),
    focusFirstResult: focusFn,
  };
}

export const notesSearchAdapter = createNotesSearchAdapter();
