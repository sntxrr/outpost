import { File, Folder } from 'lucide-react';
import type { components } from '../api/schema';
import { getNoteFoldersRequest, isMarkdownFile, isPathInNoteFolders } from '../notes/api';
import type { PillarSearchAdapter } from '../shell/search-adapter';
import { isIndexing } from './listing';
import {
  isDriveSearchActive,
  searchDriveRequest,
  validateDriveSearch,
  type DriveRouteParams,
  type SearchHit,
} from './search-query';

export { validateDriveSearch, type DriveRouteParams } from './search-query';

type NoteFolderList = components['schemas']['NoteFolderList'];

export interface DriveSearchAdapterDeps {
  search?: typeof searchDriveRequest;
  getNoteFolders?: typeof getNoteFoldersRequest;
}

export function createDriveSearchAdapter(
  deps: DriveSearchAdapterDeps = {},
): PillarSearchAdapter<SearchHit, DriveRouteParams, NoteFolderList> {
  const searchFn = deps.search ?? searchDriveRequest;
  const getNoteFoldersFn = deps.getNoteFolders ?? getNoteFoldersRequest;

  return {
    pillar: 'drive',
    label: 'Drive',
    isEnabled: (capabilities) => Boolean(capabilities?.features.drive),
    validateSearch: validateDriveSearch,
    extractQuery: (searchParams) => {
      const valid = validateDriveSearch(searchParams);
      if (valid.file || valid.preview) return '';
      return valid.q ?? '';
    },
    isResultsOpen: (searchParams) => {
      const valid = validateDriveSearch(searchParams);
      if (valid.file || valid.preview) return false;
      return isDriveSearchActive(valid);
    },
    buildResultsNavigation: ({ rawQuery, samePillar, replace }) => {
      const trimmed = rawQuery.trim();
      const nextQ = trimmed ? rawQuery : undefined;
      return {
        inputValue: rawQuery,
        expectedUrlQuery: nextQ ?? '',
        keepPhoneOpen: Boolean(trimmed),
        navigation: {
          to: '/drive',
          search: (previous) => {
            if (!samePillar) return { q: nextQ };
            const valid = validateDriveSearch(previous);
            return {
              folder: valid.folder,
              view: valid.view,
              tags: valid.tags,
              type: valid.type,
              scope: valid.scope,
              hidden: valid.preview ? undefined : valid.hidden,
              sort: valid.sort,
              q: nextQ,
            };
          },
          replace,
          resetScroll: false,
        },
      };
    },
    buildClearNavigation: () => ({
      to: '/drive',
      search: (previous) => {
        const valid = validateDriveSearch(previous);
        return { folder: valid.folder, view: valid.view };
      },
      replace: true,
      resetScroll: false,
    }),
    search: ({ query, limit }, signal) => searchFn({ q: query, limit }, signal),
    // Leave room for Drive hits that also appear in the Notes group.
    queryLimit: (baseLimit, queriedPillars) => (
      queriedPillars.includes('notes') ? baseLimit * 2 : baseLimit
    ),
    dedupeWithPillars: ['notes'],
    coordinatePendingWith: ['notes'],
    refetchInterval: (error) => (isIndexing(error) ? 1000 : false),
    formatError: (error) => (isIndexing(error) ? 'Indexing Drive…' : 'Could not search Drive.'),
    supplementalQuery: ({ userID, hits }) => {
      const needsNoteFolders = hits.some(
        (hit) => hit.kind === 'file' && !hit.hidden && !hit.in_trash && isMarkdownFile(hit.name),
      );
      if (!needsNoteFolders) return null;
      return {
        queryKey: ['notes', userID, 'folders'],
        queryFn: (signal) => getNoteFoldersFn(signal),
        retry: (failureCount, error) => !isIndexing(error) && failureCount < 1,
        refetchInterval: (error) => (isIndexing(error) ? 1000 : false),
      };
    },
    mapHits: (hits, { query, limit, excludedIds, supplemental, navigate }) => {
      const noteFolders = supplemental?.items ?? [];
      const uniqueHits = hits
        .filter((hit) => !excludedIds?.has(hit.id))
        .slice(0, limit);
      return uniqueHits.map((hit) => ({
        id: 'drive-' + hit.id,
        label: hit.name,
        kind: 'result',
        pillar: 'drive',
        icon: hit.kind === 'folder' ? Folder : File,
        highlight: hit.name_highlight,
        path: hit.path,
        snippet: hit.body_snippet,
        tags: hit.tags && hit.tags.length > 0 ? hit.tags : undefined,
        run: () => {
          if (hit.in_trash) {
            navigate({ to: '/drive', search: { view: 'trash', q: query } });
          } else if (hit.kind === 'folder') {
            navigate({ to: '/drive', search: { folder: hit.id } });
          } else if (!hit.hidden && isMarkdownFile(hit.name)) {
            if (isPathInNoteFolders(hit.path, noteFolders)) {
              navigate({ to: '/notes/$noteId', params: { noteId: hit.id }, search: {} });
            } else {
              navigate({ to: '/drive', search: { folder: hit.parent_id, file: hit.id } });
            }
          } else {
            navigate({
              to: '/drive',
              search: { folder: hit.parent_id, preview: hit.id, hidden: hit.hidden || undefined },
            });
          }
        },
      }));
    },
    hasMatchesForSeeAll: (rawHits) => rawHits.length > 0,
  };
}

export const driveSearchAdapter = createDriveSearchAdapter();
