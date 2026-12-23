import type { OutpostApiClient, components } from '@outpost/api-client';
import type { InfiniteData, QueryClient, QueryKey } from '@tanstack/react-query';

import type { CapabilitySource } from '../auth/capabilities';
import { createCacheScratchpadOfflineCache } from '../notes/scratchpad-session';
import {
  ALL_NOTES_SCOPE,
  NOTES_FOLDERS_SNAPSHOT_KEY,
  NOTES_QUERY_KEYS,
  fetchNoteFolderTree,
  fetchNoteTags,
  fetchNotesPage,
  noteItemFromOffline,
  type NotesListRequest,
  type NotesSort,
} from '../screens/notes/notes-queries';
import {
  createDiskFullGuard,
  isDiskFullError,
  type DiskFullGuard,
} from '../storage/bulk-cache';
import type { CacheStore } from '../storage/cache-db';
import {
  createOfflineNotesHydrator,
  type OfflineNotesHydrator,
} from '../storage/notes-offline-hydrator';
import { listOfflineNoteSummaries } from '../storage/notes-offline-list';

export type NotesPrefetchBudget = 'short' | 'full';

export interface RunNotesBackgroundPrefetchOptions {
  readonly apiClient: OutpostApiClient;
  readonly cacheStore: CacheStore;
  readonly queryClient?: QueryClient;
  readonly hydrator?: OfflineNotesHydrator;
  readonly capabilities?: CapabilitySource;
  readonly budget?: NotesPrefetchBudget;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  readonly diskFullGuard?: DiskFullGuard;
  readonly onPersistQueryKey?: (queryKey: QueryKey) => Promise<void>;
  /**
   * Optional specific note IDs from foreground delta sync (`item.changed` /
   * `/api/v1/sync/changes`) to refresh incrementally while the Notes tab is inactive.
   */
  readonly targetNoteIds?: readonly string[];
  /**
   * Whether to run `hydrator.hydrateAll()` when `targetNoteIds` is empty (default `true`
   * for background wakeups — both `short` and `full` budgets — so short iOS `BGAppRefreshTask`
   * bursts still hydrate newly edited Note bodies; set `false` for quiet inactive-tab
   * folder/scratchpad refreshes where delta sync already queued note IDs).
   */
  readonly hydrateAllBodies?: boolean;
  /**
   * Optional Scratchpad refresh callback (e.g. `getSharedScratchpadSession(...).refresh({ throwOnError: true })`
   * when running in foreground runtime). Defaults to `GET /api/v1/notes/scratchpad`
   * written straight to `cache.db`.
   */
  readonly refreshScratchpad?: (signal: AbortSignal | undefined) => Promise<void>;
}

export interface NotesBackgroundPrefetchResult {
  readonly foldersCount: number;
  readonly notesCount: number;
  readonly tagsCount: number;
  readonly hydratedNoteIds: readonly string[];
  readonly scratchpadRefreshed: boolean;
  readonly stoppedOnDiskFull: boolean;
  readonly failedSteps: readonly string[];
}

function normalizeCapabilitiesList(source: CapabilitySource | undefined): readonly string[] {
  if (!source) {
    return [];
  }
  if (Array.isArray(source)) {
    return source;
  }
  if (source instanceof Set) {
    return [...source];
  }
  return [];
}

/**
 * Prefetches Notes folder tree (`notes.folders_snapshot`), unfiltered Notes list
 * page 1, tags, `Scratchpad` (`notes.scratchpad.document`), and offline Markdown
 * bodies (up to the 500 MiB least-recently-opened cap) into `cache.db` and
 * `QueryClient`, even when the Notes tab has never been visited (#1331).
 *
 * Stops cleanly on disk-full errors without crashing or breaking the app.
 */
export async function runNotesBackgroundPrefetch(
  options: RunNotesBackgroundPrefetchOptions,
): Promise<NotesBackgroundPrefetchResult> {
  const { apiClient, cacheStore, queryClient, signal, onPersistQueryKey } = options;
  const budget: NotesPrefetchBudget = options.budget ?? 'full';
  const diskFullGuard = options.diskFullGuard ?? createDiskFullGuard();
  const capabilitiesList = normalizeCapabilitiesList(options.capabilities);

  const failedSteps: string[] = [];
  let foldersCount = 0;
  let notesCount = 0;
  let tagsCount = 0;
  let hydratedNoteIds: readonly string[] = [];
  let scratchpadRefreshed = false;

  const makeResult = (stoppedOnDiskFull: boolean): NotesBackgroundPrefetchResult => ({
    foldersCount,
    notesCount,
    tagsCount,
    hydratedNoteIds,
    scratchpadRefreshed,
    stoppedOnDiskFull,
    failedSteps,
  });

  if (signal?.aborted || diskFullGuard.isDiskFull()) {
    return makeResult(diskFullGuard.isDiskFull());
  }

  const persistIfRequested = async (queryKey: QueryKey): Promise<boolean> => {
    if (!onPersistQueryKey || !queryClient || signal?.aborted) {
      return true;
    }
    const res = await diskFullGuard.run(() => onPersistQueryKey(queryKey));
    return res.ok;
  };

  // 1. Registered Note Folders + nested subfolder tree (`notes.folders_snapshot`)
  try {
    const folderTree = await fetchNoteFolderTree(apiClient, signal);
    if (signal?.aborted) {
      return makeResult(false);
    }
    const writeRes = await diskFullGuard.run(() =>
      cacheStore.setValue(NOTES_FOLDERS_SNAPSHOT_KEY, folderTree),
    );
    if (!writeRes.ok) {
      return makeResult(true);
    }
    foldersCount = folderTree.items?.length ?? 0;
    if (queryClient && !signal?.aborted) {
      const liveFoldersKey = [...NOTES_QUERY_KEYS.folders, 'live'] as const;
      const snapFoldersKey = [...NOTES_QUERY_KEYS.folders, 'snapshot'] as const;
      queryClient.setQueryData(liveFoldersKey, folderTree);
      queryClient.setQueryData(snapFoldersKey, folderTree);
      if (!(await persistIfRequested(liveFoldersKey))) {
        return makeResult(true);
      }
      if (!(await persistIfRequested(snapFoldersKey))) {
        return makeResult(true);
      }
    }
  } catch (error) {
    if (isDiskFullError(error) || diskFullGuard.isDiskFull()) {
      return makeResult(true);
    }
    if (!signal?.aborted) {
      failedSteps.push('folders');
    }
  }

  // 2. Unfiltered All Notes page 1 (compact first-frame launch snapshot)
  if (!signal?.aborted && !diskFullGuard.isDiskFull()) {
    try {
      const prefs = queryClient?.getQueryData<{ readonly notes_sort?: NotesSort | null }>(
        NOTES_QUERY_KEYS.preferences,
      );
      const sort: NotesSort = prefs?.notes_sort ?? 'modified';
      const listRequest: NotesListRequest = {
        scopeId: ALL_NOTES_SCOPE,
        tags: [],
        sort,
        serverRecent: false,
      };
      const page1 = await fetchNotesPage(apiClient, listRequest, undefined, signal);
      if (signal?.aborted) {
        return makeResult(false);
      }
      notesCount = page1.items?.length ?? 0;
      if (queryClient && !signal?.aborted) {
        const listKey = NOTES_QUERY_KEYS.list(listRequest);
        const existing =
          queryClient.getQueryData<InfiniteData<components['schemas']['NoteList'], string | undefined>>(
            listKey,
          );
        // Never shrink a multi-page list already loaded in memory; only seed/replace page 1.
        if (!existing || existing.pages.length <= 1) {
          const infiniteData: InfiniteData<components['schemas']['NoteList'], string | undefined> = {
            pages: [page1],
            pageParams: [undefined],
          };
          queryClient.setQueryData(listKey, infiniteData);
          if (!(await persistIfRequested(listKey))) {
            return makeResult(true);
          }
        }
      }
    } catch (error) {
      if (isDiskFullError(error) || diskFullGuard.isDiskFull()) {
        return makeResult(true);
      }
      if (!signal?.aborted) {
        failedSteps.push('list');
      }
    }
  }

  // 3. Notes tags (best-effort metadata)
  if (!signal?.aborted && !diskFullGuard.isDiskFull()) {
    try {
      const tags = await fetchNoteTags(apiClient, signal);
      if (signal?.aborted) {
        return makeResult(false);
      }
      tagsCount = tags.length;
      if (queryClient && !signal?.aborted) {
        queryClient.setQueryData(NOTES_QUERY_KEYS.tags, tags);
        if (!(await persistIfRequested(NOTES_QUERY_KEYS.tags))) {
          return makeResult(true);
        }
      }
    } catch (error) {
      if (isDiskFullError(error) || diskFullGuard.isDiskFull()) {
        return makeResult(true);
      }
      // Best-effort metadata; core list and bodies still proceed.
    }
  }

  // 4. Workspace Scratchpad (`notes.scratchpad.document`)
  if (!signal?.aborted && !diskFullGuard.isDiskFull()) {
    try {
      if (options.refreshScratchpad) {
        await options.refreshScratchpad(signal);
      } else {
        const res = await apiClient.GET('/api/v1/notes/scratchpad', { signal });
        if (!res.response.ok || !res.data) {
          throw new Error(`Could not read the Scratchpad (${res.response.status}).`);
        }
        const scratchpadCache = createCacheScratchpadOfflineCache(cacheStore);
        const writeRes = await diskFullGuard.run(() => scratchpadCache.write(res.data));
        if (!writeRes.ok) {
          return makeResult(true);
        }
      }
      if (!signal?.aborted) {
        scratchpadRefreshed = true;
      }
    } catch (error) {
      if (isDiskFullError(error) || diskFullGuard.isDiskFull()) {
        return makeResult(true);
      }
      if (!signal?.aborted) {
        failedSteps.push('scratchpad');
      }
    }
  }

  // 5. Full Markdown bodies in `notes_offline_text` (500 MiB least-recently-opened cap)
  if (!signal?.aborted && !diskFullGuard.isDiskFull()) {
    const hydrator =
      options.hydrator ??
      createOfflineNotesHydrator({
        cacheStore,
        apiClient,
        getCapabilities: () => capabilitiesList,
        ...(options.now ? { now: () => new Date(options.now!()).toISOString() } : {}),
      });
    try {
      const targetNoteIds = (options.targetNoteIds ?? [])
        .map((id) => id.trim())
        .filter((id) => id.length > 0);
      const shouldHydrateAll = options.hydrateAllBodies ?? (budget === 'full' || budget === 'short');
      if (targetNoteIds.length > 0) {
        const refreshed = await hydrator.refreshNoteIds(targetNoteIds, { signal });
        hydratedNoteIds = refreshed.hydratedIds;
      } else if (shouldHydrateAll) {
        const hydrated = await hydrator.hydrateAll({ signal });
        hydratedNoteIds = hydrated.hydratedIds;
      } else {
        await hydrator.waitForIdle();
      }
      if (queryClient && !signal?.aborted) {
        const summaries = (await listOfflineNoteSummaries(cacheStore)).map(noteItemFromOffline);
        queryClient.setQueryData(NOTES_QUERY_KEYS.offline, summaries);
        if (!(await persistIfRequested(NOTES_QUERY_KEYS.offline))) {
          return makeResult(true);
        }
      }
    } catch (error) {
      if (isDiskFullError(error) || diskFullGuard.isDiskFull()) {
        return makeResult(true);
      }
      if (!signal?.aborted) {
        failedSteps.push('bodies');
      }
    }
  }

  return makeResult(diskFullGuard.isDiskFull());
}
