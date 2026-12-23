import type { QueryClient, QueryKey } from '@tanstack/react-query';

import { evictAuthorizedImageCache } from '../core/authorized-image-cache';
import {
  deleteCachedMailConversations,
  deleteCachedMailConversationsByAccount,
  deleteCachedMailConversationsByFolder,
  deleteCachedMailMessages,
  deleteCachedMailMessagesByAccount,
  deleteCachedMailMessagesByFolder,
  deleteCachedMailMessagesByThread,
  getCachedMailConversation,
  getCachedMailMessage,
  listCachedMailMessages,
  runWithDiskFullGuard,
  upsertCachedMailConversations,
} from '../storage/bulk-cache';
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

let mailTabFocusedState = false;

/**
 * Tracks whether the Mail screen is currently focused (distinct from mounted-but-hidden
 * Expo Router tab screens, which keep React Query observers active while another tab is open).
 */
export function setMailTabFocused(active: boolean): void {
  mailTabFocusedState = active;
}

export function isMailTabFocused(): boolean {
  return mailTabFocusedState;
}

function isMailMessageResourceType(resourceType: string, id: string): boolean {
  return (
    resourceType === 'mail_message' ||
    resourceType === 'message' ||
    id.startsWith('msg_')
  );
}

function isMailConversationResourceType(resourceType: string, id: string): boolean {
  return (
    resourceType === 'mail_conversation' ||
    resourceType === 'conversation' ||
    resourceType === 'thread' ||
    id.startsWith('thr_')
  );
}

function isMailFolderResourceType(resourceType: string, id: string): boolean {
  return (
    resourceType === 'mail_folder' ||
    resourceType === 'folder' ||
    id.startsWith('mfl_') ||
    id.startsWith('fld_')
  );
}

function isMailAccountResourceType(resourceType: string, id: string): boolean {
  return (
    resourceType === 'mail_account' ||
    resourceType === 'account' ||
    id.startsWith('mac_') ||
    id.startsWith('acc_')
  );
}

export interface ReconcileMailBulkCacheResult {
  /** Multi-message threads that still have remaining messages and should be refetched. */
  readonly affectedThreadIds: readonly string[];
}

/**
 * Reconciles `mail` delete tombstones from `/api/v1/sync/changes` or SSE
 * `item.changed` against `cache.db`'s indexed `mail_cached_conversations` and
 * `mail_cached_messages` tables. Stops cleanly on disk-full errors without throwing.
 */
export async function reconcileMailBulkCacheForSyncChanges(
  cacheStore: CacheStore,
  changes: readonly SyncChangeItem[],
): Promise<ReconcileMailBulkCacheResult> {
  if (typeof cacheStore.withTransaction !== 'function') {
    return { affectedThreadIds: [] };
  }
  const messageIdsToDelete: string[] = [];
  const threadIdsToDelete: string[] = [];
  const folderIdsToDelete: string[] = [];
  const accountIdsToDelete: string[] = [];
  const affectedThreadIds = new Set<string>();

  for (const change of changes) {
    if (change.pillar.trim().toLowerCase() !== 'mail') {
      continue;
    }
    const op = change.op.trim().toLowerCase();
    if (op !== 'delete') {
      continue;
    }
    const id = change.resource_id.trim();
    if (!id) {
      continue;
    }
    const resourceType = change.resource_type.trim().toLowerCase();
    if (isMailMessageResourceType(resourceType, id)) {
      messageIdsToDelete.push(id);
    } else if (isMailConversationResourceType(resourceType, id)) {
      threadIdsToDelete.push(id);
    } else if (isMailFolderResourceType(resourceType, id)) {
      folderIdsToDelete.push(id);
    } else if (isMailAccountResourceType(resourceType, id)) {
      accountIdsToDelete.push(id);
    }
  }

  if (messageIdsToDelete.length > 0) {
    // Capture parent thread IDs BEFORE deleting the message rows so empty threads
    // disappear immediately offline and multi-message threads reconcile cleanly.
    const touchedThreads = new Set<string>();
    const deletedMsgSet = new Set(messageIdsToDelete);
    for (const msgId of messageIdsToDelete) {
      const cachedMsg = await getCachedMailMessage(cacheStore, msgId).catch(() => null);
      if (cachedMsg?.threadId) {
        touchedThreads.add(cachedMsg.threadId);
      }
    }

    await runWithDiskFullGuard(() => deleteCachedMailMessages(cacheStore, messageIdsToDelete)).catch(
      () => undefined,
    );

    for (const threadId of touchedThreads) {
      const remainingMsgs = await listCachedMailMessages(cacheStore, {
        threadId,
        limit: 50,
      }).catch(() => []);
      if (remainingMsgs.length === 0) {
        await runWithDiskFullGuard(() =>
          deleteCachedMailConversations(cacheStore, [threadId]),
        ).catch(() => undefined);
      } else {
        affectedThreadIds.add(threadId);
        // Prune deleted message(s) from cached conversation detail immediately so
        // offline readers never show a deleted message while waiting to refetch.
        const cachedConv = await getCachedMailConversation<
          unknown,
          {
            readonly id: string;
            readonly account_id: string;
            readonly messages?: readonly { readonly id: string; readonly folder_id?: string }[] | null;
            readonly [key: string]: unknown;
          }
        >(cacheStore, threadId).catch(() => null);
        if (cachedConv?.detail && Array.isArray(cachedConv.detail.messages)) {
          const filtered = cachedConv.detail.messages.filter((m) => !deletedMsgSet.has(m.id));
          if (filtered.length === 0) {
            await runWithDiskFullGuard(() =>
              deleteCachedMailConversations(cacheStore, [threadId]),
            ).catch(() => undefined);
          } else if (filtered.length !== cachedConv.detail.messages.length) {
            const folderIds = Array.from(
              new Set(
                filtered
                  .map((m) => m.folder_id)
                  .filter((fid): fid is string => Boolean(fid && fid.trim())),
              ),
            );
            await runWithDiskFullGuard(() =>
              upsertCachedMailConversations(cacheStore, [
                {
                  threadId,
                  accountId: cachedConv.accountId,
                  primaryFolderId: folderIds[0] ?? '',
                  folderIds,
                  mergeFolderIds: false,
                  detail: { ...cachedConv.detail, messages: filtered },
                },
              ]),
            ).catch(() => undefined);
          }
        }
      }
    }
  }
  if (threadIdsToDelete.length > 0) {
    await runWithDiskFullGuard(() =>
      deleteCachedMailConversations(cacheStore, threadIdsToDelete),
    ).catch(() => undefined);
    for (const threadId of threadIdsToDelete) {
      affectedThreadIds.delete(threadId);
      await runWithDiskFullGuard(() =>
        deleteCachedMailMessagesByThread(cacheStore, threadId),
      ).catch(() => undefined);
    }
  }
  for (const folderId of folderIdsToDelete) {
    await runWithDiskFullGuard(() =>
      deleteCachedMailConversationsByFolder(cacheStore, folderId),
    ).catch(() => undefined);
    await runWithDiskFullGuard(() =>
      deleteCachedMailMessagesByFolder(cacheStore, folderId),
    ).catch(() => undefined);
  }
  for (const accountId of accountIdsToDelete) {
    await runWithDiskFullGuard(() =>
      deleteCachedMailConversationsByAccount(cacheStore, accountId),
    ).catch(() => undefined);
    await runWithDiskFullGuard(() =>
      deleteCachedMailMessagesByAccount(cacheStore, accountId),
    ).catch(() => undefined);
  }

  return { affectedThreadIds: [...affectedThreadIds] };
}

export interface QuietInactiveMailRefreshInput {
  readonly threadIds: readonly string[];
  readonly messageIds: readonly string[];
  readonly signal: AbortSignal;
}

export interface CreateMailCacheInvalidationRegistryOptions {
  readonly cacheStore: CacheStore;
  /**
   * Returns `true` when the Mail screen is currently focused, in which case active
   * TanStack Query invalidation already refreshes the visible Mail view and quiet
   * inactive refresh skips. Defaults to `isMailTabFocused()`.
   */
  readonly isMailTabActive?: (queryClient: QueryClient) => boolean;
  /**
   * Optional gate to skip quiet foreground refresh while app is backgrounded
   * (where background refresh's own `read_prefetch` step handles Mail prefetch).
   */
  readonly shouldRunQuietRefresh?: () => boolean;
  readonly onInactiveMailRefresh: (input: QuietInactiveMailRefreshInput) => Promise<void>;
}

export interface MailCacheInvalidationHandle {
  readonly registry: SyncPillarInvalidationRegistry;
  /** Awaits all currently queued/running quiet inactive Mail cache refreshes. */
  waitForIdle(): Promise<void>;
  /** Aborts any in-flight quiet Mail cache refresh and ignores further deltas. */
  dispose(): void;
}

function defaultIsMailTabActive(): boolean {
  return isMailTabFocused();
}

/**
 * Builds a Mail `SyncPillarInvalidationRegistry` that:
 * 1. Preserves default `['mail']` query invalidation,
 * 2. Immediately reconciles `mail` delete tombstones in `mail_cached_conversations`
 *    and `mail_cached_messages` (including parent thread cleanup), and
 * 3. Coalesces Mail deltas arriving while Mail is inactive into at most one active
 *    plus one pending quiet refresh of folders, counts, Inbox, and changed threads/messages (#1322).
 */
export function createMailCacheInvalidationRegistry(
  options: CreateMailCacheInvalidationRegistryOptions,
): MailCacheInvalidationHandle {
  const { cacheStore, onInactiveMailRefresh } = options;
  const isMailTabActive = options.isMailTabActive ?? defaultIsMailTabActive;
  const shouldRunQuietRefresh = options.shouldRunQuietRefresh ?? (() => true);

  let disposed = false;
  let scheduled = false;
  let inFlight = false;
  let pendingQueryClient: QueryClient | null = null;
  let pendingRefresh = false;
  let pendingReconcileCount = 0;
  const pendingThreadIds = new Set<string>();
  const pendingMessageIds = new Set<string>();
  let activeController: AbortController | null = null;
  let activeRun: Promise<void> = Promise.resolve();

  const drainPending = async (): Promise<void> => {
    if (inFlight || disposed) {
      return;
    }
    inFlight = true;
    try {
      while (!disposed && pendingRefresh && pendingReconcileCount === 0 && pendingQueryClient) {
        const qc = pendingQueryClient;
        const threadIds = [...pendingThreadIds];
        const messageIds = [...pendingMessageIds];
        pendingRefresh = false;
        pendingThreadIds.clear();
        pendingMessageIds.clear();

        if (!shouldRunQuietRefresh() || isMailTabActive(qc)) {
          continue;
        }

        const controller = new AbortController();
        activeController = controller;
        try {
          await onInactiveMailRefresh({
            threadIds,
            messageIds,
            signal: controller.signal,
          });
        } catch {
          // Quiet inactive-tab cache refresh is best-effort and never breaks catch-up.
        } finally {
          if (activeController === controller) {
            activeController = null;
          }
        }
      }
    } finally {
      inFlight = false;
    }
  };

  const scheduleFlush = () => {
    if (scheduled || disposed) {
      return;
    }
    scheduled = true;
    activeRun = activeRun.then(async () => {
      scheduled = false;
      if (pendingReconcileCount > 0) {
        return;
      }
      await drainPending();
    });
  };

  const handleMailChange: SyncPillarInvalidator = async (queryClient, change) => {
    invalidateDefaultQueriesForChange(queryClient, change);
    if (disposed) {
      return;
    }

    const op = change.op.trim().toLowerCase();
    const id = change.resource_id.trim();
    const resourceType = change.resource_type.trim().toLowerCase();
    if (op !== 'delete' && id) {
      if (isMailMessageResourceType(resourceType, id)) {
        pendingMessageIds.add(id);
      } else if (isMailConversationResourceType(resourceType, id)) {
        pendingThreadIds.add(id);
      }
    }

    pendingQueryClient = queryClient;
    pendingRefresh = true;
    pendingReconcileCount += 1;
    try {
      const reconciled = await reconcileMailBulkCacheForSyncChanges(cacheStore, [change]);
      for (const threadId of reconciled.affectedThreadIds) {
        pendingThreadIds.add(threadId);
      }
    } finally {
      pendingReconcileCount -= 1;
      if (pendingReconcileCount === 0 && pendingRefresh && !disposed) {
        scheduleFlush();
      }
    }
  };

  return {
    registry: {
      mail: handleMailChange,
    },
    async waitForIdle(): Promise<void> {
      let previous: Promise<void> | null = null;
      while (previous !== activeRun) {
        previous = activeRun;
        await activeRun;
      }
    },
    dispose(): void {
      disposed = true;
      pendingRefresh = false;
      pendingThreadIds.clear();
      pendingMessageIds.clear();
      activeController?.abort();
      activeController = null;
    },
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
