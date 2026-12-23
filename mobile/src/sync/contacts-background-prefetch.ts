import type { OutpostApiClient } from '@outpost/api-client';
import type { InfiniteData, QueryClient, QueryKey } from '@tanstack/react-query';

import {
  CONTACTS_PAGE_SIZE,
  contactsQueryKeys,
  fetchAddressBooks,
  fetchAllContactGroupsWithStatus,
  fetchContactDetail,
  fetchContactsIndex,
  fetchContactsPage,
  readCachedAddressBooksFromDb,
  readCachedContactGroupsFromDb,
  resolveDefaultContactsScope,
  writeCachedAddressBooksToDb,
  writeCachedContactGroupsToDb,
  type AddressBook,
  type ContactDetailResult,
  type ContactPageResult,
  type ContactSummary,
  type ContactsScope,
  type GroupSummary,
} from '../screens/contacts/contacts-queries';
import {
  createDiskFullGuard,
  deleteCachedContacts,
  deleteCachedContactsByAddressBook,
  getCachedContact,
  isDiskFullError,
  reconcileCachedContacts,
  removeGroupFromCachedContacts,
  runWithDiskFullGuard,
  setCachedContactGroupMembers,
  type DiskFullGuard,
} from '../storage/bulk-cache';
import type { CacheStore } from '../storage/cache-db';
import type { SyncChangeItem } from './types';

export const CONTACTS_FULL_BUDGET_MAX_PAGES = 50;
export const CONTACTS_SHORT_BUDGET_MAX_PAGES = 2;
const MAX_DELTA_CONTACT_DETAIL_FETCHES = 10;

export type ContactsPrefetchBudget = 'short' | 'full';

export interface RunContactsBackgroundPrefetchOptions {
  readonly apiClient: OutpostApiClient;
  readonly cacheStore: CacheStore;
  readonly queryClient?: QueryClient;
  readonly hasUnifiedContacts?: boolean;
  readonly budget?: ContactsPrefetchBudget;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  readonly diskFullGuard?: DiskFullGuard;
  readonly onPersistQueryKey?: (queryKey: QueryKey) => Promise<void>;
  /** Optional changed contact IDs from quiet foreground delta catch-up. */
  readonly targetContactIds?: readonly string[];
  /** Optional override for max pages per scope (primarily for deterministic cap tests). */
  readonly maxPagesPerScope?: number;
}

export interface ContactsBackgroundPrefetchResult {
  readonly booksCount: number;
  readonly groupsCount: number;
  readonly contactsCached: number;
  readonly detailsHydrated: number;
  readonly stoppedOnDiskFull: boolean;
  readonly failedSteps: readonly string[];
}

/**
 * Prefetches `Address Book`s, `Contact Group`s, A-Z index, and contact list
 * metadata into `cache.db` (`cache_values` + `contacts_cached_items` + FTS5)
 * and `QueryClient`, even when the Contacts tab has never been visited (#1326).
 *
 * - Caps pagination on `'short'` daytime bursts so Contacts never starves other Apps.
 * - Never deletes cached contacts or group memberships when pagination hits the
 *   page cap with `has_more: true`, or for contacts concurrently cached after
 *   this run started.
 * - Preserves cached groups for any book whose groups request fails or aborts.
 * - Stops cleanly on disk-full (`SQLITE_FULL` / `ENOSPC`) errors.
 */
export async function runContactsBackgroundPrefetch(
  options: RunContactsBackgroundPrefetchOptions,
): Promise<ContactsBackgroundPrefetchResult> {
  const {
    apiClient,
    cacheStore,
    queryClient,
    hasUnifiedContacts = true,
    signal,
    onPersistQueryKey,
  } = options;
  const nowMs = (options.now ?? Date.now)();
  const runStartedAtIso = new Date(nowMs).toISOString();
  const budget: ContactsPrefetchBudget = options.budget ?? 'full';
  const maxPagesPerScope =
    options.maxPagesPerScope ??
    (budget === 'short' ? CONTACTS_SHORT_BUDGET_MAX_PAGES : CONTACTS_FULL_BUDGET_MAX_PAGES);
  const diskFullGuard = options.diskFullGuard ?? createDiskFullGuard();

  const failedSteps: string[] = [];
  let booksCount = 0;
  let groupsCount = 0;
  let contactsCached = 0;
  let detailsHydrated = 0;

  const makeResult = (stoppedOnDiskFull: boolean): ContactsBackgroundPrefetchResult => ({
    booksCount,
    groupsCount,
    contactsCached,
    detailsHydrated,
    stoppedOnDiskFull,
    failedSteps,
  });

  if (signal?.aborted || diskFullGuard.isDiskFull()) {
    return makeResult(diskFullGuard.isDiskFull());
  }

  let books: AddressBook[] = [];
  try {
    books = await fetchAddressBooks(apiClient, { signal, cacheStore, diskFullGuard });
    if (diskFullGuard.isDiskFull()) {
      booksCount = books.length;
      return makeResult(true);
    }
    booksCount = books.length;
    if (queryClient && !signal?.aborted) {
      queryClient.setQueryData(contactsQueryKeys.addressBooks(), books);
      if (onPersistQueryKey) {
        const persisted = await diskFullGuard.run(() =>
          onPersistQueryKey(contactsQueryKeys.addressBooks()),
        );
        if (!persisted.ok) {
          return makeResult(true);
        }
      }
    }
  } catch (error) {
    if (isDiskFullError(error) || diskFullGuard.isDiskFull()) {
      return makeResult(true);
    }
    if (!signal?.aborted) {
      failedSteps.push('address_books');
    }
    return makeResult(false);
  }

  if (books.length === 0) {
    await writeCachedContactGroupsToDb(cacheStore, {}, { diskFullGuard, now: runStartedAtIso });
    await reconcileCachedContacts(cacheStore, [], {
      onlyAtOrBeforeCachedAt: runStartedAtIso,
      priority: 'background',
      diskFullGuard,
    });
    return makeResult(diskFullGuard.isDiskFull());
  }

  let groupsByBook: Record<string, GroupSummary[]> = {};
  const bookIdsKey = books.map((b) => b.id).join(',');
  try {
    const groupsRes = await fetchAllContactGroupsWithStatus(apiClient, books, {
      signal,
      cacheStore,
      diskFullGuard,
    });
    if (diskFullGuard.isDiskFull()) {
      return makeResult(true);
    }
    groupsByBook = groupsRes.groupsByBook;
    if (groupsRes.failedBookIds.length > 0 && !signal?.aborted) {
      failedSteps.push('groups');
    }
    for (const list of Object.values(groupsByBook)) {
      groupsCount += list.length;
    }
    if (queryClient && !signal?.aborted) {
      queryClient.setQueryData(contactsQueryKeys.groups(bookIdsKey), groupsByBook);
      if (onPersistQueryKey) {
        const persisted = await diskFullGuard.run(() =>
          onPersistQueryKey(contactsQueryKeys.groups(bookIdsKey)),
        );
        if (!persisted.ok) {
          return makeResult(true);
        }
      }
    }
  } catch (error) {
    if (isDiskFullError(error) || diskFullGuard.isDiskFull()) {
      return makeResult(true);
    }
    if (!signal?.aborted) {
      failedSteps.push('groups');
    }
  }

  const defaultScope = resolveDefaultContactsScope(books, hasUnifiedContacts);
  const scopesToWarm: Exclude<ContactsScope, { readonly kind: 'trash' }>[] = [];
  if (defaultScope && defaultScope.kind !== 'trash') {
    scopesToWarm.push(defaultScope);
  }
  if (!defaultScope || defaultScope.kind !== 'all') {
    for (const book of books) {
      if (!scopesToWarm.some((s) => s.kind === 'book' && s.bookId === book.id)) {
        scopesToWarm.push({ kind: 'book', bookId: book.id });
      }
    }
  }

  const observedIds = new Set<string>();
  let allScopesCompleted = budget === 'full';

  for (const scope of scopesToWarm) {
    if (signal?.aborted || diskFullGuard.isDiskFull()) {
      allScopesCompleted = false;
      break;
    }
    const scopeKey = scope.kind === 'all' ? 'all' : scope.bookId;

    // Fetch A-Z index for the scope.
    try {
      const index = await fetchContactsIndex(apiClient, {
        scope,
        sort: 'first',
        signal,
        cacheStore,
        diskFullGuard,
      });
      if (diskFullGuard.isDiskFull()) {
        contactsCached = observedIds.size;
        return makeResult(true);
      }
      if (queryClient && !signal?.aborted) {
        const indexKey = contactsQueryKeys.index(scopeKey, 'first', null);
        queryClient.setQueryData(indexKey, index);
        if (onPersistQueryKey) {
          const persisted = await diskFullGuard.run(() => onPersistQueryKey(indexKey));
          if (!persisted.ok) {
            contactsCached = observedIds.size;
            return makeResult(true);
          }
        }
      }
    } catch (error) {
      if (isDiskFullError(error) || diskFullGuard.isDiskFull()) {
        contactsCached = observedIds.size;
        return makeResult(true);
      }
      // Index is best-effort because readCachedContactsIndexFromDb can derive it from contacts_cached_items.
    }

    const pages: ContactPageResult[] = [];
    const pageParams: (string | null)[] = [];
    let cursor: string | null = null;
    let scopeCompleted = false;

    for (let pageIndex = 0; pageIndex < maxPagesPerScope; pageIndex += 1) {
      if (signal?.aborted || diskFullGuard.isDiskFull()) {
        break;
      }
      try {
        const page = await fetchContactsPage(apiClient, {
          scope,
          sort: 'first',
          cursor,
          direction: 'after',
          limit: CONTACTS_PAGE_SIZE,
          signal,
          cacheStore,
          diskFullGuard,
        });
        if (diskFullGuard.isDiskFull()) {
          contactsCached = observedIds.size;
          return makeResult(true);
        }
        pages.push(page);
        pageParams.push(cursor);
        for (const item of page.items) {
          observedIds.add(item.id);
        }
        if (!page.has_more || !page.next_cursor || page.next_cursor === cursor) {
          scopeCompleted = true;
          break;
        }
        cursor = page.next_cursor;
      } catch (error) {
        if (isDiskFullError(error) || diskFullGuard.isDiskFull()) {
          contactsCached = observedIds.size;
          return makeResult(true);
        }
        if (!signal?.aborted) {
          failedSteps.push(`contacts:${scopeKey}`);
        }
        break;
      }
    }

    if (!scopeCompleted) {
      allScopesCompleted = false;
    }

    if (pages.length > 0 && !signal?.aborted) {
      const listKey = contactsQueryKeys.list(scopeKey, 'first', null, null);
      if (queryClient) {
        queryClient.setQueryData<InfiniteData<ContactPageResult, string | null>>(listKey, {
          pages,
          pageParams,
        });
        if (onPersistQueryKey) {
          const persisted = await diskFullGuard.run(() => onPersistQueryKey(listKey));
          if (!persisted.ok) {
            contactsCached = observedIds.size;
            return makeResult(true);
          }
        }
      }
    }
  }

  contactsCached = observedIds.size;

  // Reconcile deleted contacts only after every scope paginated cleanly to the end
  // (never when hitting maxPagesPerScope with has_more: true), and preserve any
  // contact created/cached concurrently after this run started.
  if (allScopesCompleted && !signal?.aborted && !diskFullGuard.isDiskFull()) {
    const reconcileRes = await reconcileCachedContacts(cacheStore, [...observedIds], {
      onlyAtOrBeforeCachedAt: runStartedAtIso,
      priority: 'background',
      diskFullGuard,
    });
    if (reconcileRes.stoppedOnDiskFull) {
      return makeResult(true);
    }
  }

  // On full budget, hydrate group memberships for groups with members so group views open offline.
  if (budget === 'full' && !signal?.aborted && !diskFullGuard.isDiskFull()) {
    for (const [bookId, groups] of Object.entries(groupsByBook)) {
      for (const group of groups) {
        if (signal?.aborted || diskFullGuard.isDiskFull()) {
          break;
        }
        if (group.member_count === 0) {
          await setCachedContactGroupMembers(cacheStore, group.id, [], {
            addressBookId: bookId,
            priority: 'background',
            diskFullGuard,
          });
          continue;
        }
        try {
          const memberIds: string[] = [];
          let cursor: string | null = null;
          let groupComplete = false;
          for (let pageIdx = 0; pageIdx < maxPagesPerScope; pageIdx += 1) {
            if (signal?.aborted || diskFullGuard.isDiskFull()) {
              break;
            }
            const page = await fetchContactsPage(apiClient, {
              scope: { kind: 'group', bookId, groupId: group.id },
              sort: 'first',
              cursor,
              direction: 'after',
              limit: CONTACTS_PAGE_SIZE,
              signal,
            });
            for (const item of page.items) {
              memberIds.push(item.id);
            }
            if (!page.has_more || !page.next_cursor || page.next_cursor === cursor) {
              groupComplete = true;
              break;
            }
            cursor = page.next_cursor;
          }
          if (groupComplete && !signal?.aborted) {
            const setRes = await setCachedContactGroupMembers(cacheStore, group.id, memberIds, {
              addressBookId: bookId,
              priority: 'background',
              diskFullGuard,
            });
            if (setRes.stoppedOnDiskFull) {
              return makeResult(true);
            }
          }
        } catch (error) {
          if (isDiskFullError(error) || diskFullGuard.isDiskFull()) {
            return makeResult(true);
          }
          // Best-effort group membership hydration.
        }
      }
    }
  }

  // Refresh specific changed contacts from foreground delta catch-up.
  const uniqueTargetContactIds = Array.from(
    new Set(
      (options.targetContactIds ?? [])
        .map((id) => id.trim())
        .filter((id) => id.length > 0),
    ),
  ).slice(0, MAX_DELTA_CONTACT_DETAIL_FETCHES);

  for (const contactId of uniqueTargetContactIds) {
    if (signal?.aborted || diskFullGuard.isDiskFull()) {
      break;
    }
    try {
      const cached = await getCachedContact<ContactSummary, ContactDetailResult>(
        cacheStore,
        contactId,
      ).catch(() => null);
      if (cached?.detail && cached.etag && cached.detail.etag === cached.etag) {
        continue;
      }
      const detail = await fetchContactDetail(apiClient, contactId, cacheStore, { signal });
      if (!signal?.aborted) {
        queryClient?.setQueryData(contactsQueryKeys.detail(contactId), detail);
        detailsHydrated += 1;
      }
    } catch (error) {
      if (isDiskFullError(error) || diskFullGuard.isDiskFull()) {
        return makeResult(true);
      }
      // Best-effort delta contact detail refresh.
    }
  }

  return makeResult(diskFullGuard.isDiskFull());
}

/**
 * Reconciles `contacts` delete tombstones from `/api/v1/sync/changes` or SSE
 * `item.changed` against `contacts_cached_items` and cached address book / group
 * metadata. Stops cleanly on disk-full errors without throwing.
 */
export async function reconcileContactsBulkCacheForSyncChanges(
  cacheStore: CacheStore,
  changes: readonly SyncChangeItem[],
): Promise<void> {
  if (typeof cacheStore.withTransaction !== 'function') {
    return;
  }
  const contactIdsToDelete: string[] = [];
  const deletedBookIds = new Set<string>();
  const deletedGroupIds = new Set<string>();

  for (const change of changes) {
    if (change.pillar.trim().toLowerCase() !== 'contacts') {
      continue;
    }
    if (change.op.trim().toLowerCase() !== 'delete') {
      continue;
    }
    const id = change.resource_id.trim();
    if (!id) {
      continue;
    }
    const resourceType = change.resource_type.trim().toLowerCase();
    if (resourceType === 'contact') {
      contactIdsToDelete.push(id);
    } else if (resourceType === 'address_book') {
      deletedBookIds.add(id);
    } else if (resourceType === 'contact_group' || resourceType === 'group') {
      deletedGroupIds.add(id);
    }
  }

  if (contactIdsToDelete.length > 0) {
    await runWithDiskFullGuard(() =>
      deleteCachedContacts(cacheStore, contactIdsToDelete),
    ).catch(() => undefined);
  }
  for (const bookId of deletedBookIds) {
    await runWithDiskFullGuard(() =>
      deleteCachedContactsByAddressBook(cacheStore, bookId),
    ).catch(() => undefined);
  }
  if (deletedBookIds.size > 0) {
    const cachedBooks = await readCachedAddressBooksFromDb(cacheStore).catch(() => []);
    const remainingBooks = cachedBooks.filter((b) => !deletedBookIds.has(b.id));
    if (remainingBooks.length !== cachedBooks.length) {
      await writeCachedAddressBooksToDb(cacheStore, remainingBooks).catch(() => undefined);
    }
    const cachedGroups: Record<string, GroupSummary[]> = await readCachedContactGroupsFromDb(
      cacheStore,
    ).catch((): Record<string, GroupSummary[]> => ({}));
    let groupsMutated = false;
    for (const bookId of deletedBookIds) {
      if (Object.hasOwn(cachedGroups, bookId)) {
        delete cachedGroups[bookId];
        groupsMutated = true;
      }
    }
    if (groupsMutated) {
      await writeCachedContactGroupsToDb(cacheStore, cachedGroups).catch(() => undefined);
    }
  }
  if (deletedGroupIds.size > 0) {
    for (const groupId of deletedGroupIds) {
      await runWithDiskFullGuard(() =>
        removeGroupFromCachedContacts(cacheStore, groupId),
      ).catch(() => undefined);
    }
    const cachedGroups: Record<string, GroupSummary[]> = await readCachedContactGroupsFromDb(
      cacheStore,
    ).catch((): Record<string, GroupSummary[]> => ({}));
    let groupsMutated = false;
    for (const [bookId, list] of Object.entries(cachedGroups)) {
      const next = list.filter((g) => !deletedGroupIds.has(g.id));
      if (next.length !== list.length) {
        cachedGroups[bookId] = next;
        groupsMutated = true;
      }
    }
    if (groupsMutated) {
      await writeCachedContactGroupsToDb(cacheStore, cachedGroups).catch(() => undefined);
    }
  }
}
