import type { QueryClient, QueryKey } from '@tanstack/react-query';

import { evictAuthorizedImageCache } from '../core/authorized-image-cache';
import type { CacheStore } from '../storage/cache-db';
import type { OfflineNotesHydrator } from '../storage/notes-offline-hydrator';
import { reconcileSearchIndexForSyncChanges } from '../storage/search-index';
import type { SyncChangeItem } from './types';

export type SyncPillarInvalidator = (
  queryClient: QueryClient,
  change: SyncChangeItem,
) => void | Promise<void>;

export type SyncPillarInvalidationRegistry = Readonly<Record<string, SyncPillarInvalidator>>;

export interface InvalidateQueriesForChangesOptions {
  /**
   * When provided, reconciles offline FTS5 search index rows (`mail_search_items`,
   * `contacts_search_items`, `calendar_search_items`, `tasks_search_items`) and
   * `recent_opened_items` against delete tombstones, moves, archives, and trash
   * updates in the same sync step.
   */
  readonly cacheStore?: CacheStore;
}

export function defaultQueryKeysForChange(change: SyncChangeItem): readonly QueryKey[] {
  const pillar = change.pillar.trim().toLowerCase();
  switch (pillar) {
    case 'mail':
      return [['mail']];
    case 'drive':
      return [['drive'], ['notes'], ['tags'], ['storage-usage']];
    case 'notes':
      return [['notes'], ['drive'], ['tags']];
    case 'calendar':
      return [['calendar'], ['calendar-birthdays']];
    case 'contacts':
      return [
        ['contacts'],
        ['calendar-birthdays'],
        ['mail', 'sender-photos'],
        ['unified-search', 'sender-photos'],
        ['calendar', 'attendee-photos'],
      ];
    case 'tasks':
      return [['tasks'], ['tags']];
    case 'settings':
      if (change.resource_type === 'preferences') {
        return [['settings'], ['me', 'preferences']];
      }
      return [['settings']];
    case 'notifications':
      return [['notifications']];
    case 'shares':
      return [['shares'], ['drive']];
    default:
      return pillar ? [[pillar]] : [];
  }
}

/**
 * Returns true when a Workspace delta change invalidates `['me', 'preferences']`.
 */
export function isPreferencesSyncChange(change: SyncChangeItem): boolean {
  return (
    change.pillar.trim().toLowerCase() === 'settings' &&
    change.resource_type === 'preferences'
  );
}

function evictContactPhotoCacheForChange(change: SyncChangeItem): void {
  if (change.pillar.trim().toLowerCase() !== 'contacts') {
    return;
  }
  const resourceType = change.resource_type.trim().toLowerCase();
  if (
    resourceType === 'address_book' ||
    resourceType === 'contact_group' ||
    resourceType === 'group'
  ) {
    return;
  }
  const contactId = change.resource_id.trim();
  if (!contactId) {
    return;
  }
  evictAuthorizedImageCache(`/api/v1/contacts/${encodeURIComponent(contactId)}/photo`);
}

/**
 * Invalidates the default TanStack Query keys for a single delta change without
 * awaiting active refetch completion, returning the invalidated keys.
 */
export function invalidateDefaultQueriesForChange(
  queryClient: QueryClient,
  change: SyncChangeItem,
): readonly QueryKey[] {
  evictContactPhotoCacheForChange(change);
  const keys = defaultQueryKeysForChange(change);
  for (const queryKey of keys) {
    void queryClient.invalidateQueries({ queryKey });
  }
  return keys;
}

/**
 * Builds a `SyncPillarInvalidationRegistry` that keeps all default `settings`
 * invalidations intact and invokes `onPreferencesChanged` whenever a sync change
 * invalidates `['me', 'preferences']` (from either SSE `item.changed` or delta
 * catch-up).
 */
export function createPreferencesInvalidationRegistry(
  onPreferencesChanged: (change: SyncChangeItem) => void | Promise<void>,
): SyncPillarInvalidationRegistry {
  return {
    settings: (queryClient, change) => {
      invalidateDefaultQueriesForChange(queryClient, change);
      if (isPreferencesSyncChange(change)) {
        void onPreferencesChanged(change);
      }
    },
  };
}

/**
 * Builds a `SyncPillarInvalidationRegistry` that keeps all default `mail`,
 * `contacts`, `calendar`, `tasks`, `notes`, and `drive` TanStack Query
 * invalidations intact while reconciling `cache.db`'s offline FTS5 search
 * tables against delete tombstones, moves, archives, and trash updates.
 */
export function createSearchIndexInvalidationRegistry(
  cacheStore: CacheStore,
): SyncPillarInvalidationRegistry {
  const handleChange: SyncPillarInvalidator = async (queryClient, change) => {
    invalidateDefaultQueriesForChange(queryClient, change);
    await reconcileSearchIndexForSyncChanges(cacheStore, [change]);
  };
  return {
    mail: handleChange,
    contacts: handleChange,
    calendar: handleChange,
    tasks: handleChange,
    notes: handleChange,
    drive: handleChange,
  };
}

/**
 * Builds a `SyncPillarInvalidationRegistry` that keeps default `notes` and
 * `drive` TanStack Query invalidations intact while coalescing changed note IDs
 * from a sync batch into a single incremental refresh of `notes_offline_text`.
 */
export function createNotesHydratorInvalidationRegistry(
  hydrator: OfflineNotesHydrator,
): SyncPillarInvalidationRegistry {
  const handleChange: SyncPillarInvalidator = (queryClient, change) => {
    invalidateDefaultQueriesForChange(queryClient, change);
    hydrator.queueSyncChanges([change]);
  };
  return {
    notes: handleChange,
    drive: handleChange,
  };
}

/**
 * Composes multiple pillar invalidation registries so separate features (e.g.
 * preferences sync and offline FTS5 search index reconciliation) can subscribe
 * cleanly without overwriting each other.
 */
export function composeInvalidationRegistries(
  ...registries: readonly (SyncPillarInvalidationRegistry | undefined)[]
): SyncPillarInvalidationRegistry {
  const byPillar = new Map<string, SyncPillarInvalidator[]>();
  for (const registry of registries) {
    if (!registry) {
      continue;
    }
    for (const [pillar, handler] of Object.entries(registry)) {
      const normalized = pillar.trim().toLowerCase();
      if (!normalized) {
        continue;
      }
      const list = byPillar.get(normalized);
      if (list) {
        list.push(handler);
      } else {
        byPillar.set(normalized, [handler]);
      }
    }
  }

  const composed: Record<string, SyncPillarInvalidator> = {};
  for (const [pillar, handlers] of byPillar.entries()) {
    if (handlers.length === 1) {
      composed[pillar] = handlers[0]!;
    } else {
      composed[pillar] = async (queryClient, change) => {
        for (const handler of handlers) {
          await handler(queryClient, change);
        }
      };
    }
  }
  return composed;
}

function isSimpleQueryKeyInvalidation(
  filters: unknown,
  options: unknown,
): filters is { readonly queryKey: QueryKey } {
  if (options !== undefined || !filters || typeof filters !== 'object') {
    return false;
  }
  const keys = Object.keys(filters);
  return keys.length === 1 && keys[0] === 'queryKey' && Array.isArray((filters as { queryKey?: unknown }).queryKey);
}

/**
 * Invalidates affected TanStack Query keys for a batch of ordered delta changes
 * (from `/api/v1/sync/changes` or SSE `item.changed`), and reconciles `cache.db`'s
 * offline FTS5 search index when `options.cacheStore` is supplied.
 *
 * Deduplicates simple `{ queryKey }` invalidations across the entire batch —
 * including those triggered by `customRegistry` handlers — so a large catch-up
 * page (e.g. 200 items) invalidates each affected query prefix once rather than
 * aborting and re-firing active queries hundreds of times in a tight loop.
 *
 * Marks queries stale synchronously and triggers active refetches without awaiting
 * network refetch completion so slow or failing screens never block catch-up
 * pagination, cursor persistence, or opening the foreground SSE stream.
 */
export async function invalidateQueriesForChanges(
  queryClient: QueryClient,
  changes: readonly SyncChangeItem[],
  customRegistry?: SyncPillarInvalidationRegistry,
  options?: InvalidateQueriesForChangesOptions,
): Promise<void> {
  if (changes.length === 0) {
    return;
  }

  const keysToInvalidate = new Map<string, QueryKey>();
  const flushedKeys = new Set<string>();
  const recordKey = (key: QueryKey) => {
    const serialized = JSON.stringify(key);
    if (!flushedKeys.has(serialized)) {
      keysToInvalidate.set(serialized, key);
    }
  };
  const flushRecordedKeys = () => {
    for (const [serialized, queryKey] of keysToInvalidate.entries()) {
      flushedKeys.add(serialized);
      void queryClient.invalidateQueries({ queryKey });
    }
    keysToInvalidate.clear();
  };

  // Coalesce simple `{ queryKey }` invalidations invoked inside per-pillar
  // custom handlers (e.g. `invalidateDefaultQueriesForChange`) across the batch.
  const batchQueryClient: QueryClient = customRegistry
    ? new Proxy(queryClient, {
        get(target, prop, receiver) {
          if (prop === 'invalidateQueries') {
            return (
              filters?: Parameters<QueryClient['invalidateQueries']>[0],
              invalidateOptions?: Parameters<QueryClient['invalidateQueries']>[1],
            ) => {
              if (isSimpleQueryKeyInvalidation(filters, invalidateOptions)) {
                recordKey(filters.queryKey);
                return Promise.resolve();
              }
              return target.invalidateQueries(filters, invalidateOptions);
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      })
    : queryClient;

  const customTasks: Promise<void>[] = [];

  for (const change of changes) {
    const pillar = change.pillar.trim().toLowerCase();
    const customHandler =
      customRegistry && Object.hasOwn(customRegistry, pillar) ? customRegistry[pillar] : undefined;
    if (customHandler) {
      customTasks.push(Promise.resolve(customHandler(batchQueryClient, change)));
      continue;
    }

    evictContactPhotoCacheForChange(change);
    for (const key of defaultQueryKeysForChange(change)) {
      recordKey(key);
    }
  }

  flushRecordedKeys();

  if (options?.cacheStore) {
    await reconcileSearchIndexForSyncChanges(options.cacheStore, changes);
  }

  if (customTasks.length > 0) {
    await Promise.all(customTasks);
    flushRecordedKeys();
  }
}

/**
 * Invalidates queries affected by operational SSE events (`sync.status`,
 * `job.updated`, `preview.ready`, `mail.counts_updated`).
 */
export function invalidateQueriesForOperationalEvent(
  queryClient: QueryClient,
  eventName: string,
  payload: Readonly<Record<string, unknown>> | null,
): void {
  switch (eventName) {
    case 'job.updated':
      void queryClient.invalidateQueries({ queryKey: ['jobs'] });
      return;
    case 'preview.ready':
      void queryClient.invalidateQueries({ queryKey: ['drive'] });
      return;
    case 'mail.counts_updated':
      void queryClient.invalidateQueries({ queryKey: ['mail'] });
      return;
    case 'sync.status': {
      const pillar = typeof payload?.pillar === 'string' ? payload.pillar.trim().toLowerCase() : '';
      if (pillar) {
        const keys = defaultQueryKeysForChange({
          seq: 0,
          pillar,
          resource_type: '',
          resource_id: '',
          op: 'upsert',
        });
        for (const queryKey of keys) {
          void queryClient.invalidateQueries({ queryKey });
        }
      }
      return;
    }
    default:
      return;
  }
}

/**
 * Marks all cached TanStack Query entries stale after a `410` cache-only rebuild
 * or `resync.required` signal without blocking on active refetch completion.
 */
export function invalidateAllSyncQueries(queryClient: QueryClient): void {
  void queryClient.invalidateQueries();
}
