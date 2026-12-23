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
    case 'settings': {
      const resourceType = change.resource_type.trim().toLowerCase();
      if (resourceType === 'preferences') {
        return [['settings'], ['me', 'preferences']];
      }
      if (resourceType === 'push_device') {
        return [['push', 'devices']];
      }
      return [['settings']];
    }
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
    change.resource_type.trim().toLowerCase() === 'preferences'
  );
}

/**
 * Returns true when a Workspace delta change invalidates `['push', 'devices']` (#1328).
 */
export function isPushDeviceSyncChange(change: SyncChangeItem): boolean {
  return (
    change.pillar.trim().toLowerCase() === 'settings' &&
    change.resource_type.trim().toLowerCase() === 'push_device'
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
 * Builds a `SyncPillarInvalidationRegistry` that keeps all default `settings`
 * invalidations intact and invokes `onPushDeviceChanged` whenever a sync change
 * updates a push device (`pillar: 'settings'`, `resource_type: 'push_device'`).
 */
export function createPushDeviceInvalidationRegistry(
  onPushDeviceChanged: (change: SyncChangeItem) => void | Promise<void>,
): SyncPillarInvalidationRegistry {
  return {
    settings: (queryClient, change) => {
      invalidateDefaultQueriesForChange(queryClient, change);
      if (isPushDeviceSyncChange(change)) {
        void onPushDeviceChanged(change);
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

const focusedTabsByPillar = new Map<string, boolean>();

function normalizePillarKey(pillar: string): string {
  return pillar.trim().toLowerCase();
}

/**
 * Tracks whether a given App tab (`'mail'`, `'calendar'`, `'contacts'`, `'tasks'`,
 * `'drive'`, `'notes'`, ...) is currently focused (distinct from mounted-but-hidden
 * Expo Router tab screens, which keep React Query observers active while another tab is open).
 */
export function setTabFocused(pillar: string, active: boolean): void {
  const key = normalizePillarKey(pillar);
  if (!key) {
    return;
  }
  if (active) {
    focusedTabsByPillar.set(key, true);
  } else {
    focusedTabsByPillar.delete(key);
  }
}

export function isTabFocused(pillar: string): boolean {
  const key = normalizePillarKey(pillar);
  if (!key) {
    return false;
  }
  return focusedTabsByPillar.get(key) === true;
}

/** Clears all tracked tab-focus state (primarily for deterministic unit tests). */
export function resetTabFocusState(): void {
  focusedTabsByPillar.clear();
}

/**
 * Tracks whether the Mail screen is currently focused (distinct from mounted-but-hidden
 * Expo Router tab screens, which keep React Query observers active while another tab is open).
 */
export function setMailTabFocused(active: boolean): void {
  setTabFocused('mail', active);
}

export function isMailTabFocused(): boolean {
  return isTabFocused('mail');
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

export interface InactiveTabRefreshContext {
  readonly pillar: string;
  readonly changes: readonly SyncChangeItem[];
  readonly queryClient: QueryClient;
  readonly signal: AbortSignal;
}

export interface InactiveTabPillarRegistration {
  /**
   * Optional immediate local-cache reconciliation (e.g. delete tombstones) that
   * runs on every delta even when the tab IS active, before any quiet inactive
   * refresh runs. Returning `false` skips scheduling a quiet refresh for this
   * change; any other return value schedules a quiet refresh while inactive.
   */
  readonly reconcile?: (
    change: SyncChangeItem,
    queryClient: QueryClient,
  ) => void | boolean | Promise<void | boolean>;
  /**
   * Returns `true` when this pillar's tab is currently focused/active (in which
   * case TanStack Query invalidation already refreshes the visible UI and quiet
   * inactive refresh skips). Defaults to `isTabFocused(pillar)`.
   */
  readonly isTabActive?: (queryClient: QueryClient) => boolean;
  /**
   * Refreshes the inactive tab's baseline local cache using the coalesced batch
   * of delta changes that arrived since the previous run.
   */
  readonly refresh: (ctx: InactiveTabRefreshContext) => Promise<void>;
}

export interface CreateInactiveTabInvalidationRegistryOptions {
  /**
   * Optional global gate to skip quiet foreground refresh (for example while the
   * app is backgrounded, where background refresh's own `read_prefetch` runs).
   */
  readonly shouldRunQuietRefresh?: () => boolean;
  /** Initial per-pillar registrations (e.g. `calendar`, `contacts`, `tasks`, `drive`, `notes`). */
  readonly pillars?: Readonly<Record<string, InactiveTabPillarRegistration>>;
}

export interface InactiveTabInvalidationRegistryHandle {
  /**
   * Registers (or replaces) a pillar's quiet inactive-tab fetcher and optional
   * immediate cache reconciler. Returns an unregister callback.
   *
   * Downstream pillars (Drive `#1327`, Notes `#1331`) plug into foreground delta
   * catch-up through this registry without further edits to `invalidation.ts`.
   */
  register(pillar: string, registration: InactiveTabPillarRegistration): () => void;
  /** Live `SyncPillarInvalidationRegistry` reflecting all currently registered pillars. */
  readonly registry: SyncPillarInvalidationRegistry;
  /** Awaits all currently queued/running quiet refreshes (for one pillar or all pillars). */
  waitForIdle(pillar?: string): Promise<void>;
  /** Aborts every in-flight quiet refresh and ignores further deltas. */
  dispose(): void;
}

interface PillarCoalescerState {
  readonly pillar: string;
  registration: InactiveTabPillarRegistration;
  disposed: boolean;
  scheduled: boolean;
  inFlight: boolean;
  pendingRefresh: boolean;
  pendingReconcileCount: number;
  readonly inFlightReconciles: Set<Promise<void>>;
  pendingQueryClient: QueryClient | null;
  pendingChanges: SyncChangeItem[];
  activeController: AbortController | null;
  activeRun: Promise<void>;
}

/**
 * Builds a pluggable multi-pillar inactive-tab invalidation registry (#1326).
 *
 * For every registered pillar (`calendar`, `contacts`, `tasks`, `drive`, `notes`, ...):
 * 1. Preserves default TanStack Query invalidations (`invalidateDefaultQueriesForChange`),
 * 2. Runs optional immediate cache reconciliation (`reconcile`, e.g. delete tombstones),
 * 3. Coalesces deltas arriving while that tab is inactive into at most one active
 *    plus one pending quiet refresh per pillar (never blocking delta catch-up or
 *    other pillars, and cancelling cleanly on `dispose()`).
 */
export function createInactiveTabInvalidationRegistry(
  options: CreateInactiveTabInvalidationRegistryOptions = {},
): InactiveTabInvalidationRegistryHandle {
  const shouldRunQuietRefresh = options.shouldRunQuietRefresh ?? (() => true);
  let registryDisposed = false;

  const states = new Map<string, PillarCoalescerState>();
  const registryRecord: Record<string, SyncPillarInvalidator> = {};

  const drainPillar = async (state: PillarCoalescerState): Promise<void> => {
    if (state.inFlight || state.disposed || registryDisposed) {
      return;
    }
    state.inFlight = true;
    try {
      while (
        !state.disposed &&
        !registryDisposed &&
        state.pendingRefresh &&
        state.pendingReconcileCount === 0 &&
        state.pendingQueryClient
      ) {
        const qc = state.pendingQueryClient;
        const batch = state.pendingChanges;
        state.pendingRefresh = false;
        state.pendingChanges = [];

        const isActive = state.registration.isTabActive
          ? state.registration.isTabActive(qc)
          : isTabFocused(state.pillar);
        if (!shouldRunQuietRefresh() || isActive) {
          continue;
        }

        const controller = new AbortController();
        state.activeController = controller;
        try {
          await state.registration.refresh({
            pillar: state.pillar,
            changes: batch,
            queryClient: qc,
            signal: controller.signal,
          });
        } catch {
          // Quiet inactive-tab refresh is best-effort and never breaks catch-up.
        } finally {
          if (state.activeController === controller) {
            state.activeController = null;
          }
        }
      }
    } finally {
      state.inFlight = false;
    }
  };

  const schedulePillarFlush = (state: PillarCoalescerState) => {
    if (state.scheduled || state.disposed || registryDisposed) {
      return;
    }
    state.scheduled = true;
    state.activeRun = state.activeRun.then(async () => {
      state.scheduled = false;
      if (state.pendingReconcileCount > 0) {
        return;
      }
      await drainPillar(state);
    });
  };

  const disposePillarState = (state: PillarCoalescerState) => {
    state.disposed = true;
    state.pendingRefresh = false;
    state.pendingChanges = [];
    state.activeController?.abort();
    state.activeController = null;
  };

  const register = (
    rawPillar: string,
    registration: InactiveTabPillarRegistration,
  ): (() => void) => {
    const pillar = normalizePillarKey(rawPillar);
    if (!pillar || registryDisposed) {
      return () => undefined;
    }

    const previous = states.get(pillar);
    if (previous) {
      disposePillarState(previous);
    }

    const state: PillarCoalescerState = {
      pillar,
      registration,
      disposed: false,
      scheduled: false,
      inFlight: false,
      pendingRefresh: false,
      pendingReconcileCount: 0,
      inFlightReconciles: new Set(),
      pendingQueryClient: null,
      pendingChanges: [],
      activeController: null,
      activeRun: Promise.resolve(),
    };
    states.set(pillar, state);

    const handler: SyncPillarInvalidator = async (queryClient, change) => {
      invalidateDefaultQueriesForChange(queryClient, change);
      if (state.disposed || registryDisposed) {
        return;
      }

      state.pendingQueryClient = queryClient;
      state.pendingReconcileCount += 1;
      let shouldSchedule = true;
      const reconcileTask = (async () => {
        try {
          if (state.registration.reconcile) {
            const outcome = await state.registration.reconcile(change, queryClient);
            if (outcome === false) {
              shouldSchedule = false;
            }
          }
        } catch {
          // Reconciliation is best-effort and never breaks catch-up.
        } finally {
          if (shouldSchedule && !state.disposed && !registryDisposed) {
            state.pendingChanges.push(change);
            state.pendingRefresh = true;
          }
          state.pendingReconcileCount -= 1;
          if (
            state.pendingReconcileCount === 0 &&
            state.pendingRefresh &&
            !state.disposed &&
            !registryDisposed
          ) {
            schedulePillarFlush(state);
          }
        }
      })();
      state.inFlightReconciles.add(reconcileTask);
      try {
        await reconcileTask;
      } finally {
        state.inFlightReconciles.delete(reconcileTask);
      }
    };

    registryRecord[pillar] = handler;

    return () => {
      if (states.get(pillar) === state) {
        disposePillarState(state);
        states.delete(pillar);
        delete registryRecord[pillar];
      }
    };
  };

  if (options.pillars) {
    for (const [pillar, reg] of Object.entries(options.pillars)) {
      register(pillar, reg);
    }
  }

  const awaitPillarIdle = async (state: PillarCoalescerState): Promise<void> => {
    for (;;) {
      if (state.inFlightReconciles.size > 0) {
        await Promise.all([...state.inFlightReconciles]);
        continue;
      }
      const run = state.activeRun;
      await run;
      if (state.activeRun === run && state.inFlightReconciles.size === 0) {
        return;
      }
    }
  };

  return {
    register,
    registry: registryRecord,
    async waitForIdle(rawPillar?: string): Promise<void> {
      if (rawPillar !== undefined) {
        const state = states.get(normalizePillarKey(rawPillar));
        if (!state) {
          return;
        }
        await awaitPillarIdle(state);
        return;
      }

      for (const state of [...states.values()]) {
        await awaitPillarIdle(state);
      }
    },
    dispose(): void {
      registryDisposed = true;
      for (const state of states.values()) {
        disposePillarState(state);
      }
      states.clear();
      for (const key of Object.keys(registryRecord)) {
        delete registryRecord[key];
      }
    },
  };
}

/**
 * Composes multiple pillar invalidation registries so separate features (e.g.
 * preferences sync, offline FTS5 search index reconciliation, and dynamically
 * registered inactive-tab fetchers) can subscribe cleanly without overwriting
 * each other. Looks up handlers dynamically at call time so late `.register()`
 * calls on a live `InactiveTabInvalidationRegistryHandle` take effect immediately.
 */
export function composeInvalidationRegistries(
  ...registries: readonly (SyncPillarInvalidationRegistry | undefined)[]
): SyncPillarInvalidationRegistry {
  const sources = registries.filter(
    (registry): registry is SyncPillarInvalidationRegistry => Boolean(registry),
  );

  const collectHandlersForPillar = (rawKey: string): SyncPillarInvalidator[] => {
    const normalized = rawKey.trim().toLowerCase();
    if (!normalized) {
      return [];
    }
    const handlers: SyncPillarInvalidator[] = [];
    for (const source of sources) {
      if (Object.hasOwn(source, normalized)) {
        const handler = source[normalized];
        if (typeof handler === 'function') {
          handlers.push(handler);
        }
        continue;
      }
      for (const [k, handler] of Object.entries(source)) {
        if (k.trim().toLowerCase() === normalized && typeof handler === 'function') {
          handlers.push(handler);
        }
      }
    }
    return handlers;
  };

  const collectKeys = (): string[] => {
    const keys = new Set<string>();
    for (const source of sources) {
      for (const k of Object.keys(source)) {
        const normalized = k.trim().toLowerCase();
        if (normalized) {
          keys.add(normalized);
        }
      }
    }
    return [...keys];
  };

  const resolveComposedHandler = (prop: string): SyncPillarInvalidator | undefined => {
    const handlers = collectHandlersForPillar(prop);
    if (handlers.length === 0) {
      return undefined;
    }
    if (handlers.length === 1) {
      return handlers[0];
    }
    return async (queryClient, change) => {
      for (const handler of handlers) {
        await handler(queryClient, change);
      }
    };
  };

  return new Proxy({} as Record<string, SyncPillarInvalidator>, {
    get(_target, prop) {
      if (typeof prop !== 'string') {
        return undefined;
      }
      return resolveComposedHandler(prop);
    },
    has(_target, prop) {
      return typeof prop === 'string' && collectHandlersForPillar(prop).length > 0;
    },
    ownKeys() {
      return collectKeys();
    },
    getOwnPropertyDescriptor(_target, prop) {
      if (typeof prop !== 'string') {
        return undefined;
      }
      const value = resolveComposedHandler(prop);
      if (!value) {
        return undefined;
      }
      return {
        configurable: true,
        enumerable: true,
        writable: false,
        value,
      };
    },
  });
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
