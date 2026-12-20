import { QueryObserver, type QueryClient } from '@tanstack/react-query';
import {
  type WikilinkHostAdapter,
  type WikilinkResolution,
  type WikilinkResolveState,
} from '@outpost/notes-editor-core';
import { APIError } from '../api/result';
import { downloadItemURL } from '../drive/download';
import { createWikilinkNote, noteLinkHref, resolveWikilink, suggestWikilinks } from './link-api';

export {
  completeWikilink,
  filterTaskWikilinkSuggestions,
  isPlainLinkClick,
  isRelativeNoteWikilinkTarget,
  parseTaskWikilinkRef,
  wikilinkHostAdapter,
  wikilinkWidgets,
  type TaskWikilinkCandidate,
  type TaskWikilinkResolution,
  type TaskWikilinkResolveState,
  type WikilinkHostAdapter,
  type WikilinkResolution,
  type WikilinkResolveState,
  type WikilinkSuggestion,
  type WikilinkTarget,
} from '@outpost/notes-editor-core';

export interface WebWikilinkScope {
  queryClient: QueryClient;
  userID: string;
  noteID: string;
  notePath: string;
  canCreate: boolean;
  open: (id: string, line?: number) => void;
  announce: (message: string) => void;
}

export function createWebWikilinkHostAdapter(scope: WebWikilinkScope): WikilinkHostAdapter {
  const queryKeyFor = (target: string) =>
    ['notes', scope.userID, 'wikilink', scope.noteID, scope.notePath, target] as const;

  return {
    suggestNotes: async (query, signal) => {
      const res = await suggestWikilinks(scope.noteID, query, signal);
      return res.items ?? [];
    },
    resolveNote: (target, signal) =>
      scope.queryClient.fetchQuery<WikilinkResolution>({
        queryKey: queryKeyFor(target),
        queryFn: ({ signal: querySignal }) => resolveWikilink(scope.noteID, target, signal ?? querySignal),
        staleTime: 30_000,
      }),
    subscribeResolveNote: (target, onUpdate) => {
      const observer = new QueryObserver(scope.queryClient, {
        queryKey: queryKeyFor(target),
        queryFn: ({ signal }) => resolveWikilink(scope.noteID, target, signal),
        staleTime: 30_000,
        retry: false,
      });
      const emit = (result: ReturnType<typeof observer.getCurrentResult>) => {
        const state: WikilinkResolveState = {
          status: result.status,
          data: result.data,
        };
        onUpdate(state);
      };
      const unsubscribe = observer.subscribe(emit);
      emit(observer.getCurrentResult());
      return unsubscribe;
    },
    refetchNote: async (target) => {
      await scope.queryClient.invalidateQueries({ queryKey: queryKeyFor(target), exact: true });
      return resolveWikilink(scope.noteID, target).catch(() => undefined);
    },
    createNote: async (target) => {
      const created = await createWikilinkNote(scope.noteID, target);
      void scope.queryClient.invalidateQueries({ queryKey: ['notes', scope.userID] });
      return created;
    },
    canCreate: scope.canCreate,
    openNote: scope.open,
    noteHref: noteLinkHref,
    downloadHref: downloadItemURL,
    announce: scope.announce,
    allowRelativeTargets: true,
    allowNonNoteDownloads: true,
    isConflictError: (error) => error instanceof APIError && error.status === 409,
    formatError: (error, fallback) => (error instanceof APIError ? error.message : fallback),
  };
}
