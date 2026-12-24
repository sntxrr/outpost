import {
  APIError,
  checkResponse,
  isAPIError,
  newIdempotencyKey,
  requireData,
  type components,
  type OutpostApiClient,
} from '@outpost/api-client';
import {
  onlineManager,
  useInfiniteQuery,
  useQuery,
  useQueryClient,
  type InfiniteData,
  type QueryClient,
} from '@tanstack/react-query';

import { type CapabilitySource } from '@/auth';
import { isAbortError } from '@/core';
import type { ComposerRecipient } from '@/navigation';
import {
  evictContactSearchItems,
  evictContactSearchItemsByAddressBook,
  getCachedContact,
  listCachedContacts,
  runWithDiskFullGuard,
  upsertCachedContacts,
  upsertContactFromDetail,
  upsertContactsFromSummaries,
  type CacheStore,
  type ContactCachedItemInput,
  type DiskFullGuard,
} from '@/storage';

import {
  deleteAddressBookTrashItem,
  fetchAddressBookTrashDetail,
  fetchAddressBookTrashList,
  fetchAddressBookTrashListIfSupported,
  mergeContactsTrashEntries,
  resolveLocalAddressBookDeleteCopy,
  restoreAddressBookTrashItem,
  supportsAddressBookTrash,
  type AddressBookTrashDetailResource,
  type AddressBookTrashListBody,
  type AddressBookTrashRestoreOutputBody,
  type AddressBookTrashSummaryResource,
  type ContactsTrashEntry,
  type LocalAddressBookDeleteCopy,
} from './address-book-trash';

export {
  deleteAddressBookTrashItem,
  fetchAddressBookTrashDetail,
  fetchAddressBookTrashList,
  fetchAddressBookTrashListIfSupported,
  mergeContactsTrashEntries,
  resolveLocalAddressBookDeleteCopy,
  restoreAddressBookTrashItem,
  supportsAddressBookTrash,
  type AddressBookTrashDetailResource,
  type AddressBookTrashListBody,
  type AddressBookTrashRestoreOutputBody,
  type AddressBookTrashSummaryResource,
  type ContactsTrashEntry,
  type LocalAddressBookDeleteCopy,
};

export type AddressBook = components['schemas']['AddressBook'];
export type ContactSummary = components['schemas']['ContactSummary'];
export type ContactDetail = components['schemas']['ContactOutputBody'];
export type ContactDetailField = components['schemas']['Detail'];
export type ContactAddress = components['schemas']['Address'];
export type ContactEditPayload = components['schemas']['Edit'];
export type ContactMemberships = components['schemas']['ContactMembershipsOutputBody'];
export type ContactsIndex = components['schemas']['ContactsIndex'];
export type ContactIndexSection = components['schemas']['ContactIndexSection'];
export type GroupSummary = components['schemas']['GroupSummary'];
export type SyncConnectionResource = components['schemas']['SyncConnectionResource'];
export type ContactsTrashListBody = components['schemas']['ContactsTrashListBody'];
export type ContactsTrashSummaryResource = components['schemas']['ContactsTrashSummaryResource'];
export type ContactsTrashDetailResource = components['schemas']['ContactsTrashDetailResource'];
export type MailAccountResource = components['schemas']['MailAccountResource'];
export type MailVIPResource = components['schemas']['MailVIPResource'];
export type MailVIPListResponse = components['schemas']['MailVIPListResponse'];
export type MailSearchHit = components['schemas']['MailSearchHit'];
export type TaskResource = components['schemas']['TaskResource'];

export type ContactSort = 'first' | 'last';

export type ContactsScope =
  | { readonly kind: 'all' }
  | { readonly kind: 'book'; readonly bookId: string }
  | { readonly kind: 'group'; readonly bookId: string; readonly groupId: string }
  | { readonly kind: 'trash' };

export const CONTACTS_PAGE_SIZE = 100;

/**
 * Six Address Book preset swatches matching Go's `internal/contacts/palette.go`
 * and Mail's account color palette.
 */
export const ADDRESS_BOOK_COLOR_PRESETS = [
  '#3b82f6', // blue
  '#10b981', // emerald
  '#f59e0b', // amber
  '#f43f5e', // rose
  '#8b5cf6', // violet
  '#06b6d4', // cyan
] as const;

export const ALPHABET_LETTERS = [
  'A',
  'B',
  'C',
  'D',
  'E',
  'F',
  'G',
  'H',
  'I',
  'J',
  'K',
  'L',
  'M',
  'N',
  'O',
  'P',
  'Q',
  'R',
  'S',
  'T',
  'U',
  'V',
  'W',
  'X',
  'Y',
  'Z',
  '#',
] as const;

export const contactsQueryKeys = {
  all: ['contacts'] as const,
  addressBooks: () => ['contacts', 'address-books'] as const,
  list: (
    scopeKey: string,
    sort: ContactSort,
    groupId: string | null,
    anchorCursor: string | null,
  ) => ['contacts', 'list', scopeKey, sort, groupId ?? '', anchorCursor ?? ''] as const,
  index: (scopeKey: string, sort: ContactSort, groupId: string | null) =>
    ['contacts', 'index', scopeKey, sort, groupId ?? ''] as const,
  groups: (bookIdsKey: string) => ['contacts', 'groups', bookIdsKey] as const,
  detail: (contactId: string) => ['contacts', 'detail', contactId] as const,
  memberships: (contactId: string) => ['contacts', 'memberships', contactId] as const,
  recentMail: (query: string) => ['contacts', 'recent-mail', query] as const,
  mailAccounts: () => ['contacts', 'mail-accounts'] as const,
  mailVips: () => ['mail', 'vips'] as const,
  syncConnections: () => ['contacts', 'sync-connections'] as const,
  trash: () => ['contacts', 'trash'] as const,
  trashDetail: (trashId: string) => ['contacts', 'trash', 'detail', trashId] as const,
  trashBooks: () => ['contacts', 'trash-books'] as const,
  trashBookDetail: (trashBookId: string) => ['contacts', 'trash-books', 'detail', trashBookId] as const,
} as const;

/**
 * Resolves the default directory scope once Address Books are loaded:
 * - 2+ books AND server advertises `unified_contacts`: unified `"All Contacts"`
 * - Otherwise (1 book, or server lacks `unified_contacts`): first Address Book
 * - 0 books: `null`
 */
export function resolveDefaultContactsScope(
  books: readonly AddressBook[],
  hasUnifiedContacts: boolean,
): ContactsScope | null {
  if (books.length === 0) {
    return null;
  }
  if (books.length >= 2 && hasUnifiedContacts) {
    return { kind: 'all' };
  }
  return { kind: 'book', bookId: books[0]!.id };
}

export function isSyncedAddressBook(book: Pick<AddressBook, 'sync_connection_id'>): boolean {
  return typeof book.sync_connection_id === 'string' && book.sync_connection_id.trim().length > 0;
}

export function formatContactDisplayName(
  contact: Pick<
    ContactSummary,
    'display_name' | 'first_name' | 'last_name' | 'organization' | 'email' | 'phone'
  >,
  sort: ContactSort,
): string {
  const first = contact.first_name?.trim() ?? '';
  const last = contact.last_name?.trim() ?? '';
  if (sort === 'last') {
    if (last && first) {
      return `${last}, ${first}`;
    }
    if (last) {
      return last;
    }
    if (first) {
      return first;
    }
  } else {
    if (first && last) {
      return `${first} ${last}`;
    }
    const display = contact.display_name?.trim() ?? '';
    if (display) {
      return display;
    }
    if (first) {
      return first;
    }
    if (last) {
      return last;
    }
  }
  const fallback =
    contact.display_name?.trim() ||
    contact.organization?.trim() ||
    contact.email?.trim() ||
    contact.phone?.trim() ||
    '';
  return fallback || 'Unnamed contact';
}

export function getContactInitials(
  contact: Pick<
    ContactSummary,
    'display_name' | 'first_name' | 'last_name' | 'organization' | 'email'
  >,
): string {
  const first = contact.first_name?.trim() ?? '';
  const last = contact.last_name?.trim() ?? '';
  if (first && last) {
    return `${first[0] ?? ''}${last[0] ?? ''}`.toUpperCase();
  }
  const primary =
    contact.display_name?.trim() ||
    first ||
    last ||
    contact.organization?.trim() ||
    contact.email?.trim() ||
    '?';
  const words = primary.split(/\s+/).filter(Boolean);
  if (words.length >= 2) {
    return `${words[0]![0] ?? ''}${words[words.length - 1]![0] ?? ''}`.toUpperCase();
  }
  return primary.slice(0, 2).toUpperCase();
}

export function getContactBucketLetter(
  contact: Pick<
    ContactSummary,
    'display_name' | 'first_name' | 'last_name' | 'organization' | 'email' | 'phone'
  >,
  sort: ContactSort,
): string {
  const primary =
    sort === 'last'
      ? contact.last_name?.trim() ||
        contact.first_name?.trim() ||
        contact.display_name?.trim() ||
        contact.organization?.trim() ||
        contact.email?.trim() ||
        ''
      : contact.first_name?.trim() ||
        contact.last_name?.trim() ||
        contact.display_name?.trim() ||
        contact.organization?.trim() ||
        contact.email?.trim() ||
        '';

  const normalized = primary.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const firstChar = normalized.charAt(0).toUpperCase();
  if (firstChar >= 'A' && firstChar <= 'Z') {
    return firstChar;
  }
  return '#';
}

export interface ContactsSyncBannerInfo {
  readonly conflictCount: number;
  readonly errorCount: number;
  readonly headline: string;
  readonly detail: string;
  readonly connectionId: string | null;
}

/**
 * Inspects Workspace Sync Connections relevant to Contacts and summarizes any
 * active Sync Conflicts or connection/authorization errors for a non-blocking banner.
 */
export function getContactsSyncIssues(
  connections: readonly SyncConnectionResource[],
  books: readonly AddressBook[],
): ContactsSyncBannerInfo | null {
  const linkedIds = new Set<string>();
  for (const book of books) {
    if (book.sync_connection_id) {
      linkedIds.add(book.sync_connection_id);
    }
  }

  let conflictCount = 0;
  let errorCount = 0;
  let firstProblemId: string | null = null;
  let firstErrorDetail: string | null = null;

  for (const conn of connections) {
    const hasContactsCollection = Boolean(
      conn.collections?.some((col) => col.pillar === 'contacts'),
    );
    const isRelevant =
      linkedIds.has(conn.id) ||
      hasContactsCollection ||
      conn.contacts_access === 'sign_in_again' ||
      conn.contacts_access === 'admin_required';

    if (!isRelevant) {
      continue;
    }

    const connConflicts = conn.conflicts ?? 0;
    if (connConflicts > 0) {
      conflictCount += connConflicts;
      if (!firstProblemId) {
        firstProblemId = conn.id;
      }
    }

    const isError =
      conn.state === 'error' ||
      conn.state === 'reauthorization_required' ||
      conn.state === 'empty_guard' ||
      conn.contacts_access === 'sign_in_again' ||
      conn.contacts_access === 'admin_required';

    if (isError) {
      errorCount += 1;
      if (!firstProblemId) {
        firstProblemId = conn.id;
      }
      if (!firstErrorDetail) {
        if (conn.state === 'reauthorization_required' || conn.contacts_access === 'sign_in_again') {
          firstErrorDetail = `${conn.name} needs to be reconnected in web Settings.`;
        } else if (conn.contacts_access === 'admin_required') {
          firstErrorDetail = `${conn.name} requires Contacts access in Google sign-in settings.`;
        } else {
          firstErrorDetail = conn.detail?.trim() || `${conn.name} encountered a sync error.`;
        }
      }
    }
  }

  if (conflictCount === 0 && errorCount === 0) {
    return null;
  }

  if (conflictCount > 0 && errorCount > 0) {
    return {
      conflictCount,
      errorCount,
      headline: `${conflictCount} sync ${conflictCount === 1 ? 'conflict' : 'conflicts'} & ${errorCount} connection ${errorCount === 1 ? 'issue' : 'issues'}`,
      detail: 'Review in web Settings → Calendar & Contacts.',
      connectionId: firstProblemId,
    };
  }

  if (conflictCount > 0) {
    return {
      conflictCount,
      errorCount: 0,
      headline: `${conflictCount} sync ${conflictCount === 1 ? 'conflict' : 'conflicts'} need review`,
      detail: 'Open web Settings → Calendar & Contacts to resolve.',
      connectionId: firstProblemId,
    };
  }

  return {
    conflictCount: 0,
    errorCount,
    headline:
      errorCount === 1 ? 'Contacts sync connection needs attention' : `${errorCount} sync connections need attention`,
    detail: firstErrorDetail ?? 'Open web Settings → Calendar & Contacts to reconnect.',
    connectionId: firstProblemId,
  };
}

/**
 * Builds the canonical web Settings → Calendar & Contacts URL for opening in
 * the system browser when a Sync Conflict or connection error occurs.
 */
export function buildWebCalendarContactsSettingsUrl(
  instanceUrl: string | null | undefined,
): string | null {
  if (!instanceUrl) {
    return null;
  }
  const trimmed = instanceUrl.trim().replace(/\/+$/, '');
  if (!trimmed) {
    return null;
  }
  return `${trimmed}/settings/calendar-contacts`;
}

export interface BulkSelectionGuards {
  readonly selectedCount: number;
  readonly allWritable: boolean;
  readonly singleBookId: string | null;
  readonly canCopy: boolean;
  readonly canMove: boolean;
  readonly canDelete: boolean;
  readonly canAddToGroup: boolean;
  readonly moveDisabledReason: string | null;
  readonly deleteDisabledReason: string | null;
  readonly addToGroupDisabledReason: string | null;
}

export const MIXED_BOOK_GROUP_DISABLED_REASON =
  'Select contacts from one Address Book to add to a group';

/**
 * Evaluates mixed-book multi-select guard states per Spec #1077 / Ticket #1094:
 * - Copy to Address Book…: always enabled (fans out per source book)
 * - Move to Address Book… & Delete: enabled when every selected contact belongs
 *   to a writable Address Book
 * - Add to Group…: enabled only when all selected contacts share one writable
 *   Address Book (exact copy when mixed)
 * - Contact Merge is intentionally omitted (web-only in v1)
 */
export function evaluateBulkSelectionGuards(
  selectedContacts: readonly ContactSummary[],
  booksById: ReadonlyMap<string, AddressBook>,
): BulkSelectionGuards {
  const selectedCount = selectedContacts.length;
  if (selectedCount === 0) {
    return {
      selectedCount: 0,
      allWritable: false,
      singleBookId: null,
      canCopy: false,
      canMove: false,
      canDelete: false,
      canAddToGroup: false,
      moveDisabledReason: null,
      deleteDisabledReason: null,
      addToGroupDisabledReason: null,
    };
  }

  let allWritable = true;
  const bookIds = new Set<string>();
  for (const contact of selectedContacts) {
    bookIds.add(contact.address_book_id);
    const book = booksById.get(contact.address_book_id);
    if (!book?.writable) {
      allWritable = false;
    }
  }

  const singleBookId = bookIds.size === 1 ? (selectedContacts[0]?.address_book_id ?? null) : null;
  const canMove = allWritable;
  const canDelete = allWritable;
  const canAddToGroup = allWritable && singleBookId !== null;

  const moveDisabledReason = allWritable
    ? null
    : 'All selected contacts must be in writable Address Books to move';
  const deleteDisabledReason = allWritable
    ? null
    : 'All selected contacts must be in writable Address Books to delete';

  let addToGroupDisabledReason: string | null = null;
  if (singleBookId === null) {
    addToGroupDisabledReason = MIXED_BOOK_GROUP_DISABLED_REASON;
  } else if (!allWritable) {
    addToGroupDisabledReason = 'Read-only Address Books cannot edit group memberships';
  }

  return {
    selectedCount,
    allWritable,
    singleBookId,
    canCopy: true,
    canMove,
    canDelete,
    canAddToGroup,
    moveDisabledReason,
    deleteDisabledReason,
    addToGroupDisabledReason,
  };
}

export function groupContactsByBook(
  contacts: readonly ContactSummary[],
): Map<string, ContactSummary[]> {
  const grouped = new Map<string, ContactSummary[]>();
  for (const contact of contacts) {
    const existing = grouped.get(contact.address_book_id);
    if (existing) {
      existing.push(contact);
    } else {
      grouped.set(contact.address_book_id, [contact]);
    }
  }
  return grouped;
}

export interface ContactPageResult {
  readonly items: readonly ContactSummary[];
  readonly next_cursor: string | null;
  readonly has_more: boolean;
}

export const CONTACTS_CACHED_ADDRESS_BOOKS_KEY = 'contacts:cached:address_books';
export const CONTACTS_CACHED_GROUPS_KEY = 'contacts:cached:groups';
export const CACHE_CONTACTS_CURSOR_PREFIX = 'cache:';

function contactsCachedIndexKey(
  scopeKey: string,
  sort: ContactSort,
  groupId: string | null,
): string {
  return `contacts:cached:index:${scopeKey}:${sort}:${groupId ?? ''}`;
}

export function isCacheContactsCursor(cursor: string | null | undefined): boolean {
  return typeof cursor === 'string' && cursor.startsWith(CACHE_CONTACTS_CURSOR_PREFIX);
}

function isContactsEffectivelyOffline(explicitOffline?: boolean): boolean {
  return Boolean(explicitOffline) || !onlineManager.isOnline();
}

function isContactsNetworkFallbackError(error: unknown, explicitOffline?: boolean): boolean {
  if (isContactsEffectivelyOffline(explicitOffline)) {
    return true;
  }
  return !isAPIError(error) && !isAbortError(error);
}

export function toContactCachedItemInput(
  summary: ContactSummary,
  groupIds?: readonly string[],
): ContactCachedItemInput {
  return {
    contactId: summary.id,
    addressBookId: summary.address_book_id,
    displayName: summary.display_name,
    firstName: summary.first_name,
    lastName: summary.last_name,
    ...(groupIds !== undefined ? { groupIds } : {}),
    summary,
    etag: summary.etag || null,
  };
}

export async function writeCachedAddressBooksToDb(
  cacheStore: CacheStore,
  books: readonly AddressBook[],
  options?: { readonly diskFullGuard?: DiskFullGuard; readonly now?: string },
): Promise<boolean> {
  if (typeof cacheStore.setValue !== 'function') {
    return true;
  }
  const now = options?.now ?? new Date().toISOString();
  const write = () =>
    cacheStore.setValue(CONTACTS_CACHED_ADDRESS_BOOKS_KEY, { books, cachedAt: now }, now);
  if (options?.diskFullGuard) {
    const res = await options.diskFullGuard.run(write);
    return res.ok;
  }
  const res = await runWithDiskFullGuard(write);
  return res.ok;
}

export async function readCachedAddressBooksFromDb(
  cacheStore: CacheStore,
): Promise<AddressBook[]> {
  if (typeof cacheStore.getValue !== 'function') {
    return [];
  }
  const stored = await cacheStore
    .getValue<{ readonly books?: readonly AddressBook[] } | readonly AddressBook[]>(
      CONTACTS_CACHED_ADDRESS_BOOKS_KEY,
    )
    .catch(() => null);
  if (Array.isArray(stored)) {
    return [...stored];
  }
  if (stored && typeof stored === 'object' && 'books' in stored && Array.isArray(stored.books)) {
    return [...stored.books];
  }
  return [];
}

export async function writeCachedContactGroupsToDb(
  cacheStore: CacheStore,
  groupsByBook: Readonly<Record<string, readonly GroupSummary[]>>,
  options?: { readonly diskFullGuard?: DiskFullGuard; readonly now?: string },
): Promise<boolean> {
  if (typeof cacheStore.setValue !== 'function') {
    return true;
  }
  const now = options?.now ?? new Date().toISOString();
  const write = () =>
    cacheStore.setValue(CONTACTS_CACHED_GROUPS_KEY, { groupsByBook, cachedAt: now }, now);
  if (options?.diskFullGuard) {
    const res = await options.diskFullGuard.run(write);
    return res.ok;
  }
  const res = await runWithDiskFullGuard(write);
  return res.ok;
}

export async function readCachedContactGroupsFromDb(
  cacheStore: CacheStore,
  books?: readonly AddressBook[],
): Promise<Record<string, GroupSummary[]>> {
  if (typeof cacheStore.getValue !== 'function') {
    return {};
  }
  const stored = await cacheStore
    .getValue<
      | { readonly groupsByBook?: Readonly<Record<string, readonly GroupSummary[]>> }
      | Readonly<Record<string, readonly GroupSummary[]>>
    >(CONTACTS_CACHED_GROUPS_KEY)
    .catch(() => null);
  const rawMap: Readonly<Record<string, readonly GroupSummary[]>> | null =
    stored && typeof stored === 'object' && 'groupsByBook' in stored && stored.groupsByBook
      ? (stored.groupsByBook as Readonly<Record<string, readonly GroupSummary[]>>)
      : stored && typeof stored === 'object' && !Array.isArray(stored)
        ? (stored as Readonly<Record<string, readonly GroupSummary[]>>)
        : null;
  const out: Record<string, GroupSummary[]> = {};
  if (books && books.length > 0) {
    for (const book of books) {
      const list = rawMap?.[book.id];
      out[book.id] = Array.isArray(list) ? [...list] : [];
    }
    return out;
  }
  if (rawMap) {
    for (const [bookId, list] of Object.entries(rawMap)) {
      if (Array.isArray(list)) {
        out[bookId] = [...list];
      }
    }
  }
  return out;
}

export async function writeCachedContactsIndexToDb(
  cacheStore: CacheStore,
  options: {
    readonly scope: Exclude<ContactsScope, { readonly kind: 'trash' }>;
    readonly sort: ContactSort;
    readonly index: ContactsIndex;
    readonly diskFullGuard?: DiskFullGuard;
    readonly now?: string;
  },
): Promise<boolean> {
  if (typeof cacheStore.setValue !== 'function') {
    return true;
  }
  const scopeKey = options.scope.kind === 'all' ? 'all' : options.scope.bookId;
  const groupId = options.scope.kind === 'group' ? options.scope.groupId : null;
  const key = contactsCachedIndexKey(scopeKey, options.sort, groupId);
  const now = options.now ?? new Date().toISOString();
  const write = () => cacheStore.setValue(key, options.index, now);
  if (options.diskFullGuard) {
    const res = await options.diskFullGuard.run(write);
    return res.ok;
  }
  const res = await runWithDiskFullGuard(write);
  return res.ok;
}

/**
 * Reads a cached A-Z `ContactsIndex` from `cache_values`, or derives it directly
 * from `contacts_cached_items` so switching sorts, books, or groups works offline.
 */
export async function readCachedContactsIndexFromDb(
  cacheStore: CacheStore,
  options: {
    readonly scope: Exclude<ContactsScope, { readonly kind: 'trash' }>;
    readonly sort: ContactSort;
  },
): Promise<ContactsIndex> {
  const scopeKey = options.scope.kind === 'all' ? 'all' : options.scope.bookId;
  const groupId = options.scope.kind === 'group' ? options.scope.groupId : null;
  if (typeof cacheStore.getValue === 'function') {
    const stored = await cacheStore
      .getValue<ContactsIndex>(contactsCachedIndexKey(scopeKey, options.sort, groupId))
      .catch(() => null);
    if (stored && typeof stored.total_count === 'number' && Array.isArray(stored.sections)) {
      return stored;
    }
  }

  if (typeof cacheStore.withDatabase !== 'function') {
    return { total_count: 0, sections: [] };
  }

  const records = await listCachedContacts<ContactSummary>(cacheStore, {
    addressBookId: options.scope.kind === 'all' ? undefined : options.scope.bookId,
    groupId: groupId ?? undefined,
    sort: options.sort,
  }).catch(() => []);

  const counts = new Map<string, number>();
  for (const record of records) {
    const letter = getContactBucketLetter(record.summary, options.sort);
    counts.set(letter, (counts.get(letter) ?? 0) + 1);
  }
  const sections: ContactIndexSection[] = [];
  let runningOffset = 0;
  for (const letter of ALPHABET_LETTERS) {
    const count = counts.get(letter);
    if (count && count > 0) {
      sections.push({
        letter,
        count,
        offset: runningOffset,
        start_cursor: `${CACHE_CONTACTS_CURSOR_PREFIX}${runningOffset}`,
      });
      runningOffset += count;
    }
  }
  return { total_count: records.length, sections };
}

/**
 * Reads one page of cached Contact summaries from `contacts_cached_items` for
 * instant offline rendering of unvisited Contacts tabs (`#1326`).
 * Translates `cache:<offset>` cursors, cached A-Z section `start_cursor`s, and
 * online-to-offline scroll transitions (`loadedItemCount`).
 */
export async function readCachedContactsPageFromDb(
  cacheStore: CacheStore,
  options: {
    readonly scope: Exclude<ContactsScope, { readonly kind: 'trash' }>;
    readonly sort: ContactSort;
    readonly cursor?: string | null;
    readonly loadedItemCount?: number;
    readonly limit?: number;
  },
): Promise<ContactPageResult> {
  if (typeof cacheStore.withDatabase !== 'function') {
    return { items: [], next_cursor: null, has_more: false };
  }
  const limit = options.limit ?? CONTACTS_PAGE_SIZE;
  let offset = 0;
  if (isCacheContactsCursor(options.cursor)) {
    const parsed = Number.parseInt(
      options.cursor!.slice(CACHE_CONTACTS_CURSOR_PREFIX.length),
      10,
    );
    if (Number.isFinite(parsed) && parsed > 0) {
      offset = parsed;
    }
  } else if (options.cursor && options.cursor.trim().length > 0) {
    const index = await readCachedContactsIndexFromDb(cacheStore, {
      scope: options.scope,
      sort: options.sort,
    }).catch(() => null);
    const matchedSection = index?.sections.find(
      (section) => section.start_cursor === options.cursor,
    );
    if (matchedSection && Number.isFinite(matchedSection.offset) && matchedSection.offset >= 0) {
      offset = Math.floor(matchedSection.offset);
    } else if (
      options.loadedItemCount !== undefined &&
      Number.isFinite(options.loadedItemCount) &&
      options.loadedItemCount > 0
    ) {
      offset = Math.floor(options.loadedItemCount);
    }
  }
  const records = await listCachedContacts<ContactSummary>(cacheStore, {
    addressBookId: options.scope.kind === 'all' ? undefined : options.scope.bookId,
    groupId: options.scope.kind === 'group' ? options.scope.groupId : undefined,
    sort: options.sort,
    limit: limit + 1,
    offset,
  }).catch(() => []);

  const hasMore = records.length > limit;
  const pageRecords = hasMore ? records.slice(0, limit) : records;
  return {
    items: pageRecords.map((rec) => rec.summary),
    has_more: hasMore,
    next_cursor: hasMore ? `${CACHE_CONTACTS_CURSOR_PREFIX}${offset + limit}` : null,
  };
}

export async function fetchAddressBooks(
  apiClient: OutpostApiClient,
  options?: {
    readonly signal?: AbortSignal;
    readonly cacheStore?: CacheStore | null;
    readonly diskFullGuard?: DiskFullGuard;
  },
): Promise<AddressBook[]> {
  const all: AddressBook[] = [];
  let cursor: string | undefined;

  for (let pageCount = 0; pageCount < 20; pageCount += 1) {
    const res = await apiClient.GET('/api/v1/address-books', {
      signal: options?.signal,
      params: { query: { limit: 100, ...(cursor ? { cursor } : {}) } },
    });
    const data = requireData(res);
    if (data.items) {
      all.push(...data.items);
    }
    if (!data.has_more || !data.next_cursor) {
      break;
    }
    cursor = data.next_cursor;
  }

  if (options?.cacheStore) {
    await writeCachedAddressBooksToDb(options.cacheStore, all, {
      diskFullGuard: options.diskFullGuard,
    }).catch(() => undefined);
  }

  return all;
}

export async function fetchContactsPage(
  apiClient: OutpostApiClient,
  options: {
    readonly scope: Exclude<ContactsScope, { readonly kind: 'trash' }>;
    readonly sort: ContactSort;
    readonly cursor?: string | null;
    readonly direction?: 'after' | 'before';
    readonly limit?: number;
    readonly signal?: AbortSignal;
    readonly cacheStore?: CacheStore | null;
    readonly diskFullGuard?: DiskFullGuard;
  },
): Promise<ContactPageResult> {
  const limit = options.limit ?? CONTACTS_PAGE_SIZE;
  const serverCursor =
    options.cursor && !isCacheContactsCursor(options.cursor) ? options.cursor : undefined;
  let data: components['schemas']['PageContactSummary'];

  if (options.scope.kind === 'all') {
    const res = await apiClient.GET('/api/v1/contacts', {
      signal: options.signal,
      params: {
        query: {
          limit,
          sort: options.sort,
          ...(serverCursor ? { cursor: serverCursor } : {}),
          ...(options.direction ? { direction: options.direction } : {}),
        },
      },
    });
    data = requireData(res);
  } else {
    const bookId = options.scope.bookId;
    const groupId = options.scope.kind === 'group' ? options.scope.groupId : undefined;
    const res = await apiClient.GET('/api/v1/address-books/{id}/contacts', {
      signal: options.signal,
      params: {
        path: { id: bookId },
        query: {
          limit,
          sort: options.sort,
          ...(groupId ? { group_id: groupId } : {}),
          ...(serverCursor ? { cursor: serverCursor } : {}),
          ...(options.direction ? { direction: options.direction } : {}),
        },
      },
    });
    data = requireData(res);
  }

  const items = data.items ?? [];

  if (options.cacheStore && items.length > 0) {
    const groupId = options.scope.kind === 'group' ? options.scope.groupId : undefined;
    if (typeof options.cacheStore.withTransaction === 'function') {
      const bulkInputs = items.map((item) =>
        toContactCachedItemInput(item, groupId ? [groupId] : undefined),
      );
      if (options.diskFullGuard) {
        await upsertCachedContacts(options.cacheStore, bulkInputs, {
          priority: 'background',
          diskFullGuard: options.diskFullGuard,
        });
      } else {
        await runWithDiskFullGuard(() =>
          upsertCachedContacts(options.cacheStore!, bulkInputs, { priority: 'background' }),
        ).catch(() => undefined);
      }
    }
    if (!options.diskFullGuard?.isDiskFull()) {
      const writeFts = () =>
        upsertContactsFromSummaries(options.cacheStore!, items, { groupId });
      if (options.diskFullGuard) {
        await options.diskFullGuard.run(writeFts);
      } else {
        await runWithDiskFullGuard(writeFts).catch(() => undefined);
      }
    }
  }

  return {
    items,
    next_cursor: data.next_cursor ?? null,
    has_more: Boolean(data.has_more),
  };
}

export async function fetchContactsIndex(
  apiClient: OutpostApiClient,
  options: {
    readonly scope: Exclude<ContactsScope, { readonly kind: 'trash' }>;
    readonly sort: ContactSort;
    readonly signal?: AbortSignal;
    readonly cacheStore?: CacheStore | null;
    readonly diskFullGuard?: DiskFullGuard;
  },
): Promise<ContactsIndex> {
  let index: ContactsIndex;
  if (options.scope.kind === 'all') {
    const res = await apiClient.GET('/api/v1/contacts/index', {
      signal: options.signal,
      params: { query: { sort: options.sort } },
    });
    index = requireData(res);
  } else {
    const bookId = options.scope.bookId;
    const groupId = options.scope.kind === 'group' ? options.scope.groupId : undefined;
    const res = await apiClient.GET('/api/v1/address-books/{id}/contacts/index', {
      signal: options.signal,
      params: {
        path: { id: bookId },
        query: {
          sort: options.sort,
          ...(groupId ? { group_id: groupId } : {}),
        },
      },
    });
    index = requireData(res);
  }

  if (options.cacheStore) {
    await writeCachedContactsIndexToDb(options.cacheStore, {
      scope: options.scope,
      sort: options.sort,
      index,
      diskFullGuard: options.diskFullGuard,
    }).catch(() => undefined);
  }

  return index;
}

export async function fetchAddressBookGroups(
  apiClient: OutpostApiClient,
  bookId: string,
  options?: { readonly signal?: AbortSignal },
): Promise<GroupSummary[]> {
  const all: GroupSummary[] = [];
  let cursor: string | undefined;

  for (let pageCount = 0; pageCount < 20; pageCount += 1) {
    const res = await apiClient.GET('/api/v1/address-books/{id}/groups', {
      signal: options?.signal,
      params: {
        path: { id: bookId },
        query: { limit: 100, ...(cursor ? { cursor } : {}) },
      },
    });
    const data = requireData(res);
    if (data.items) {
      all.push(...data.items);
    }
    if (!data.has_more || !data.next_cursor) {
      break;
    }
    cursor = data.next_cursor;
  }

  return all;
}

export interface FetchAllContactGroupsResult {
  readonly groupsByBook: Record<string, GroupSummary[]>;
  readonly failedBookIds: readonly string[];
}

/**
 * Fetches `Contact Group`s for every Address Book while preserving previously
 * cached groups for any book whose request fails, and rethrowing on abort so
 * cancelled wakeups never erase cached groups.
 */
export async function fetchAllContactGroupsWithStatus(
  apiClient: OutpostApiClient,
  books: readonly AddressBook[],
  options?: {
    readonly signal?: AbortSignal;
    readonly cacheStore?: CacheStore | null;
    readonly diskFullGuard?: DiskFullGuard;
  },
): Promise<FetchAllContactGroupsResult> {
  const existingCached: Record<string, GroupSummary[]> = options?.cacheStore
    ? await readCachedContactGroupsFromDb(options.cacheStore, books).catch(
        (): Record<string, GroupSummary[]> => ({}),
      )
    : {};

  const failedBookIds: string[] = [];
  let succeededCount = 0;
  let abortedError: unknown = null;

  const entries = await Promise.all(
    books.map(async (book) => {
      try {
        const groups = await fetchAddressBookGroups(apiClient, book.id, {
          signal: options?.signal,
        });
        succeededCount += 1;
        return [book.id, groups] as const;
      } catch (error) {
        if (options?.signal?.aborted || isAbortError(error)) {
          abortedError = error;
          return [book.id, existingCached[book.id] ?? ([] as GroupSummary[])] as const;
        }
        failedBookIds.push(book.id);
        return [book.id, existingCached[book.id] ?? ([] as GroupSummary[])] as const;
      }
    }),
  );

  if (abortedError !== null || options?.signal?.aborted) {
    throw abortedError ?? new Error('Aborted');
  }

  const byBook: Record<string, GroupSummary[]> = {};
  for (const [bookId, groups] of entries) {
    byBook[bookId] = groups;
  }

  if (options?.cacheStore && (succeededCount > 0 || books.length === 0)) {
    await writeCachedContactGroupsToDb(options.cacheStore, byBook, {
      diskFullGuard: options.diskFullGuard,
    }).catch(() => undefined);
  }
  return { groupsByBook: byBook, failedBookIds };
}

export async function fetchAllContactGroups(
  apiClient: OutpostApiClient,
  books: readonly AddressBook[],
  options?: {
    readonly signal?: AbortSignal;
    readonly cacheStore?: CacheStore | null;
    readonly diskFullGuard?: DiskFullGuard;
  },
): Promise<Record<string, GroupSummary[]>> {
  const result = await fetchAllContactGroupsWithStatus(apiClient, books, options);
  return result.groupsByBook;
}

export async function fetchGroupMemberRecipients(
  apiClient: OutpostApiClient,
  bookId: string,
  groupId: string,
): Promise<ComposerRecipient[]> {
  const recipients: ComposerRecipient[] = [];
  const seenEmails = new Set<string>();
  let cursor: string | undefined;

  for (let pageCount = 0; pageCount < 25; pageCount += 1) {
    const res = await apiClient.GET('/api/v1/address-books/{id}/contacts', {
      params: {
        path: { id: bookId },
        query: {
          limit: 100,
          group_id: groupId,
          ...(cursor ? { cursor } : {}),
        },
      },
    });
    const data = requireData(res);
    for (const contact of data.items ?? []) {
      const email = contact.email?.trim();
      if (!email) {
        continue;
      }
      const key = email.toLowerCase();
      if (seenEmails.has(key)) {
        continue;
      }
      seenEmails.add(key);
      const name = formatContactDisplayName(contact, 'first');
      recipients.push(name && name !== email ? { email, name } : { email });
    }
    if (!data.has_more || !data.next_cursor) {
      break;
    }
    cursor = data.next_cursor;
  }

  return recipients;
}

export async function fetchSyncConnections(
  apiClient: OutpostApiClient,
): Promise<SyncConnectionResource[]> {
  try {
    const res = await apiClient.GET('/api/v1/sync/connections', {
      params: { query: { limit: 100 } },
    });
    const data = requireData(res);
    return data.items ?? [];
  } catch {
    return [];
  }
}

export async function fetchContactsTrashList(
  apiClient: OutpostApiClient,
): Promise<ContactsTrashListBody> {
  const allItems: ContactsTrashSummaryResource[] = [];
  const seenIds = new Set<string>();
  let retentionDays = 30;
  let cursor: string | undefined;

  for (let page = 0; page < 50; page += 1) {
    const res = await apiClient.GET('/api/v1/contacts/trash', {
      params: { query: { limit: 100, ...(cursor ? { cursor } : {}) } },
    });
    const data = requireData(res);
    retentionDays = data.retention_days ?? retentionDays;
    for (const item of data.items ?? []) {
      if (!seenIds.has(item.id)) {
        seenIds.add(item.id);
        allItems.push(item);
      }
    }
    if (!data.has_more || !data.next_cursor || data.next_cursor === cursor) {
      break;
    }
    cursor = data.next_cursor;
  }

  return {
    items: allItems,
    has_more: false,
    next_cursor: null,
    retention_days: retentionDays,
  };
}

export async function createAddressBook(
  apiClient: OutpostApiClient,
  input: { readonly name: string; readonly color?: string },
): Promise<AddressBook> {
  const body: components['schemas']['BookInputBody'] = {
    name: input.name.trim(),
    ...(input.color ? { color: input.color } : {}),
  };
  const res = await apiClient.POST('/api/v1/address-books', {
    headers: { 'Idempotency-Key': newIdempotencyKey() },
    body,
  });
  return requireData(res);
}

export async function updateAddressBook(
  apiClient: OutpostApiClient,
  bookId: string,
  input: { readonly name?: string; readonly color?: string },
): Promise<AddressBook> {
  const body: components['schemas']['RenameAddressBookInputBody'] = {
    ...(input.name !== undefined ? { name: input.name.trim() } : {}),
    ...(input.color !== undefined ? { color: input.color } : {}),
  };
  const res = await apiClient.PATCH('/api/v1/address-books/{id}', {
    params: { path: { id: bookId } },
    body,
  });
  return requireData(res);
}

export async function deleteAddressBook(
  apiClient: OutpostApiClient,
  bookId: string,
  cacheStore?: CacheStore | null,
): Promise<void> {
  const res = await apiClient.DELETE('/api/v1/address-books/{id}', {
    params: { path: { id: bookId } },
  });
  checkResponse(res);
  if (cacheStore) {
    await evictContactSearchItemsByAddressBook(cacheStore, bookId).catch(() => undefined);
  }
}

export async function createContactGroup(
  apiClient: OutpostApiClient,
  bookId: string,
  name: string,
): Promise<void> {
  const res = await apiClient.POST('/api/v1/address-books/{id}/groups', {
    params: { path: { id: bookId } },
    headers: { 'Idempotency-Key': newIdempotencyKey() },
    body: { name: name.trim() },
  });
  requireData(res);
}

export async function renameContactGroup(
  apiClient: OutpostApiClient,
  groupId: string,
  etag: string,
  name: string,
): Promise<void> {
  const res = await apiClient.PATCH('/api/v1/contact-groups/{id}', {
    params: { path: { id: groupId } },
    headers: { 'If-Match': etag },
    body: { name: name.trim() },
  });
  requireData(res);
}

export async function deleteContactGroup(
  apiClient: OutpostApiClient,
  groupId: string,
  etag: string,
): Promise<void> {
  const res = await apiClient.DELETE('/api/v1/contact-groups/{id}', {
    params: { path: { id: groupId } },
    headers: { 'If-Match': etag },
  });
  checkResponse(res);
}

const BULK_CONTACTS_MAX_CHUNK = 200;

/**
 * Fans out Copy or Move across each source Address Book containing selected contacts,
 * chunking requests to at most 200 items per bulk call.
 */
export async function runBulkCopyOrMove(
  apiClient: OutpostApiClient,
  action: 'copy' | 'move',
  contacts: readonly ContactSummary[],
  destinationBookId: string,
): Promise<number> {
  const byBook = groupContactsByBook(contacts);
  let totalCount = 0;

  for (const [sourceBookId, items] of byBook.entries()) {
    if (sourceBookId === destinationBookId || items.length === 0) {
      continue;
    }
    for (let offset = 0; offset < items.length; offset += BULK_CONTACTS_MAX_CHUNK) {
      const chunk = items.slice(offset, offset + BULK_CONTACTS_MAX_CHUNK);
      const res = await apiClient.POST('/api/v1/address-books/{id}/contacts/bulk', {
        params: { path: { id: sourceBookId } },
        body: {
          action,
          destination_book_id: destinationBookId,
          contacts: chunk.map((c) => ({ id: c.id, if_match: c.etag })),
        },
      });
      const out = requireData(res);
      totalCount += out.count;
    }
  }

  return totalCount;
}

/**
 * Fans out bulk Delete across each source Address Book containing selected contacts,
 * chunking to at most 200 items per bulk call and evicting deleted contacts from FTS5.
 */
export async function runBulkDelete(
  apiClient: OutpostApiClient,
  contacts: readonly ContactSummary[],
  cacheStore?: CacheStore | null,
): Promise<number> {
  const byBook = groupContactsByBook(contacts);
  let totalCount = 0;
  const deletedIds: string[] = [];

  for (const [sourceBookId, items] of byBook.entries()) {
    if (items.length === 0) {
      continue;
    }
    for (let offset = 0; offset < items.length; offset += BULK_CONTACTS_MAX_CHUNK) {
      const chunk = items.slice(offset, offset + BULK_CONTACTS_MAX_CHUNK);
      const res = await apiClient.POST('/api/v1/address-books/{id}/contacts/bulk', {
        params: { path: { id: sourceBookId } },
        body: {
          action: 'delete',
          contacts: chunk.map((c) => ({ id: c.id, if_match: c.etag })),
        },
      });
      const out = requireData(res);
      totalCount += out.count;
      for (const c of chunk) {
        deletedIds.push(c.id);
      }
    }
  }

  if (cacheStore && deletedIds.length > 0) {
    await evictContactSearchItems(cacheStore, deletedIds).catch(() => undefined);
  }

  return totalCount;
}

export async function runBulkAddToGroup(
  apiClient: OutpostApiClient,
  group: Pick<GroupSummary, 'id' | 'etag'>,
  contactIds: readonly string[],
): Promise<void> {
  if (contactIds.length === 0) {
    return;
  }
  const res = await apiClient.PATCH('/api/v1/contact-groups/{id}', {
    params: { path: { id: group.id } },
    headers: { 'If-Match': group.etag },
    body: { add_contact_ids: [...contactIds] },
  });
  requireData(res);
}

export async function invalidateContactsQueries(queryClient: QueryClient): Promise<void> {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: contactsQueryKeys.all }),
    queryClient.invalidateQueries({ queryKey: ['mail', 'sender-photos'] }),
    queryClient.invalidateQueries({ queryKey: ['unified-search', 'sender-photos'] }),
    queryClient.invalidateQueries({ queryKey: ['calendar', 'attendee-photos'] }),
  ]);
}

export interface ContactsOfflineQueryOptions {
  readonly cacheStore?: CacheStore | null;
  readonly isOffline?: boolean;
  readonly enabled?: boolean;
}

export function useAddressBooksQuery(
  apiClient: OutpostApiClient | null,
  options?: ContactsOfflineQueryOptions,
) {
  const queryClient = useQueryClient();
  const cacheStore = options?.cacheStore ?? null;
  const explicitOffline = Boolean(options?.isOffline);
  const enabled = options?.enabled ?? true;

  return useQuery({
    queryKey: contactsQueryKeys.addressBooks(),
    networkMode: 'always',
    refetchOnReconnect: 'always',
    queryFn: async ({ signal }) => {
      const cached = queryClient.getQueryData<AddressBook[]>(contactsQueryKeys.addressBooks());
      const offline = isContactsEffectivelyOffline(explicitOffline);
      if (offline) {
        if (cached && cached.length > 0) {
          return cached;
        }
        if (cacheStore) {
          return readCachedAddressBooksFromDb(cacheStore);
        }
        return cached ?? [];
      }
      if (!apiClient) {
        return cacheStore ? readCachedAddressBooksFromDb(cacheStore) : (cached ?? []);
      }
      try {
        return await fetchAddressBooks(apiClient, { signal, cacheStore });
      } catch (err) {
        if (isContactsNetworkFallbackError(err, explicitOffline)) {
          if (cached && cached.length > 0) {
            return cached;
          }
          if (cacheStore) {
            const fromDb = await readCachedAddressBooksFromDb(cacheStore);
            if (fromDb.length > 0) {
              return fromDb;
            }
          }
        }
        throw err;
      }
    },
    enabled: (apiClient !== null || Boolean(cacheStore)) && enabled,
    staleTime: 60_000,
  });
}

export function useAllContactGroupsQuery(
  apiClient: OutpostApiClient | null,
  books: readonly AddressBook[],
  options?: ContactsOfflineQueryOptions,
) {
  const queryClient = useQueryClient();
  const cacheStore = options?.cacheStore ?? null;
  const explicitOffline = Boolean(options?.isOffline);
  const enabled = options?.enabled ?? true;
  const bookIdsKey = books.map((b) => b.id).join(',');

  return useQuery({
    queryKey: contactsQueryKeys.groups(bookIdsKey),
    networkMode: 'always',
    refetchOnReconnect: 'always',
    queryFn: async ({ signal }) => {
      const cached = queryClient.getQueryData<Record<string, GroupSummary[]>>(
        contactsQueryKeys.groups(bookIdsKey),
      );
      const offline = isContactsEffectivelyOffline(explicitOffline);
      if (offline) {
        if (cached) {
          return cached;
        }
        if (cacheStore) {
          return readCachedContactGroupsFromDb(cacheStore, books);
        }
        return {};
      }
      if (!apiClient) {
        return cacheStore ? readCachedContactGroupsFromDb(cacheStore, books) : (cached ?? {});
      }
      try {
        return await fetchAllContactGroups(apiClient, books, { signal, cacheStore });
      } catch (err) {
        if (isContactsNetworkFallbackError(err, explicitOffline)) {
          if (cached) {
            return cached;
          }
          if (cacheStore) {
            return readCachedContactGroupsFromDb(cacheStore, books);
          }
        }
        throw err;
      }
    },
    enabled: (apiClient !== null || Boolean(cacheStore)) && books.length > 0 && enabled,
    staleTime: 60_000,
  });
}

export function useContactsIndexQuery(
  apiClient: OutpostApiClient | null,
  scope: ContactsScope | null,
  sort: ContactSort,
  options?: ContactsOfflineQueryOptions,
) {
  const queryClient = useQueryClient();
  const cacheStore = options?.cacheStore ?? null;
  const explicitOffline = Boolean(options?.isOffline);
  const enabled = options?.enabled ?? true;
  const activeScope = scope && scope.kind !== 'trash' ? scope : null;
  const scopeKey =
    activeScope === null
      ? 'none'
      : activeScope.kind === 'all'
        ? 'all'
        : activeScope.bookId;
  const groupId = activeScope?.kind === 'group' ? activeScope.groupId : null;

  return useQuery({
    queryKey: contactsQueryKeys.index(scopeKey, sort, groupId),
    networkMode: 'always',
    refetchOnReconnect: 'always',
    queryFn: async ({ signal }) => {
      const cached = queryClient.getQueryData<ContactsIndex>(
        contactsQueryKeys.index(scopeKey, sort, groupId),
      );
      const offline = isContactsEffectivelyOffline(explicitOffline);
      if (offline) {
        if (cached) {
          return cached;
        }
        if (cacheStore) {
          return readCachedContactsIndexFromDb(cacheStore, { scope: activeScope!, sort });
        }
        return { total_count: 0, sections: [] };
      }
      if (!apiClient) {
        return cacheStore
          ? readCachedContactsIndexFromDb(cacheStore, { scope: activeScope!, sort })
          : (cached ?? { total_count: 0, sections: [] });
      }
      try {
        return await fetchContactsIndex(apiClient, {
          scope: activeScope!,
          sort,
          signal,
          cacheStore,
        });
      } catch (err) {
        if (isContactsNetworkFallbackError(err, explicitOffline)) {
          if (cached) {
            return cached;
          }
          if (cacheStore) {
            const fromDb = await readCachedContactsIndexFromDb(cacheStore, {
              scope: activeScope!,
              sort,
            });
            if (fromDb.total_count > 0) {
              return fromDb;
            }
          }
        }
        throw err;
      }
    },
    enabled: (apiClient !== null || Boolean(cacheStore)) && activeScope !== null && enabled,
    staleTime: 60_000,
  });
}

export function useContactsListQuery(
  apiClient: OutpostApiClient | null,
  scope: ContactsScope | null,
  sort: ContactSort,
  anchorCursor: string | null,
  cacheStore?: CacheStore | null,
  options?: { readonly isOffline?: boolean; readonly enabled?: boolean },
) {
  const queryClient = useQueryClient();
  const explicitOffline = Boolean(options?.isOffline);
  const enabled = options?.enabled ?? true;
  const activeScope = scope && scope.kind !== 'trash' ? scope : null;
  const scopeKey =
    activeScope === null
      ? 'none'
      : activeScope.kind === 'all'
        ? 'all'
        : activeScope.bookId;
  const groupId = activeScope?.kind === 'group' ? activeScope.groupId : null;
  const queryKey = contactsQueryKeys.list(scopeKey, sort, groupId, anchorCursor);

  return useInfiniteQuery<
    ContactPageResult,
    Error,
    InfiniteData<ContactPageResult>,
    ReturnType<typeof contactsQueryKeys.list>,
    string | null
  >({
    queryKey,
    initialPageParam: anchorCursor,
    networkMode: 'always',
    refetchOnReconnect: 'always',
    queryFn: async ({ pageParam, signal }) => {
      const existingData = queryClient.getQueryData<InfiniteData<ContactPageResult>>(queryKey);
      const loadedItemCount = existingData
        ? existingData.pages.reduce((sum, p) => sum + p.items.length, 0)
        : 0;
      const offline = isContactsEffectivelyOffline(explicitOffline);
      if (offline) {
        if (cacheStore) {
          return readCachedContactsPageFromDb(cacheStore, {
            scope: activeScope!,
            sort,
            cursor: pageParam,
            loadedItemCount,
            limit: CONTACTS_PAGE_SIZE,
          });
        }
        if (existingData && existingData.pages.length > 0 && pageParam === anchorCursor) {
          return existingData.pages[0]!;
        }
        return { items: [], next_cursor: null, has_more: false };
      }
      if (!apiClient) {
        return cacheStore
          ? readCachedContactsPageFromDb(cacheStore, {
              scope: activeScope!,
              sort,
              cursor: pageParam,
              loadedItemCount,
              limit: CONTACTS_PAGE_SIZE,
            })
          : { items: [], next_cursor: null, has_more: false };
      }
      try {
        return await fetchContactsPage(apiClient, {
          scope: activeScope!,
          sort,
          cursor: pageParam,
          direction: 'after',
          limit: CONTACTS_PAGE_SIZE,
          signal,
          cacheStore,
        });
      } catch (err) {
        if (isContactsNetworkFallbackError(err, explicitOffline) && cacheStore) {
          const fromDb = await readCachedContactsPageFromDb(cacheStore, {
            scope: activeScope!,
            sort,
            cursor: pageParam,
            loadedItemCount,
            limit: CONTACTS_PAGE_SIZE,
          });
          if (fromDb.items.length > 0) {
            return fromDb;
          }
        }
        throw err;
      }
    },
    getNextPageParam: (lastPage) =>
      lastPage.has_more && lastPage.next_cursor ? lastPage.next_cursor : undefined,
    enabled: (apiClient !== null || Boolean(cacheStore)) && activeScope !== null && enabled,
    staleTime: 60_000,
  });
}

export function useSyncConnectionsQuery(
  apiClient: OutpostApiClient | null,
  enabled = true,
) {
  return useQuery({
    queryKey: contactsQueryKeys.syncConnections(),
    queryFn: () => fetchSyncConnections(apiClient!),
    enabled: apiClient !== null && enabled,
  });
}

export function useContactsTrashQuery(apiClient: OutpostApiClient | null, enabled: boolean) {
  return useQuery({
    queryKey: contactsQueryKeys.trash(),
    queryFn: () => fetchContactsTrashList(apiClient!),
    enabled: apiClient !== null && enabled,
  });
}

export function useAddressBookTrashQuery(
  apiClient: OutpostApiClient | null,
  capabilities: CapabilitySource,
  enabled: boolean,
) {
  const supported = supportsAddressBookTrash(capabilities);
  return useQuery({
    queryKey: contactsQueryKeys.trashBooks(),
    queryFn: () => fetchAddressBookTrashListIfSupported(apiClient!, capabilities),
    enabled: apiClient !== null && enabled && supported,
  });
}

// ---------------------------------------------------------------------------
// Wave 1 Contacts Detail, Mail VIP, Recent Mail, Surgical vCard CRUD & Trash (#1095)
// ---------------------------------------------------------------------------

export const OFFLINE_CONTACTS_EDIT_MESSAGE = 'Connect to edit contacts';
export const PHOTOS_NOT_WRITABLE_NOTE =
  'Photos cannot be edited in this Address Book (for example, Google Contacts).';
export const CONTACT_PHOTO_MAX_PX = 512;
export const RECENT_MAIL_LIMIT = 5;
const RECENT_MAIL_MAX_ADDRESSES = 3;
const EMAIL_LIKE_RE = /^[^\s@"]+@[^\s@"]+$/;

export const CONTACT_NAME_FIELD_KEYS = [
  'first_name',
  'last_name',
  'organization',
  'name_prefix',
  'middle_name',
  'name_suffix',
  'department',
] as const;

export type ContactNameField = (typeof CONTACT_NAME_FIELD_KEYS)[number];

export const CONTACT_ADDRESS_FIELD_KEYS = [
  'street',
  'extended',
  'po_box',
  'locality',
  'region',
  'postal_code',
  'country',
] as const;

export type ContactAddressFieldKey = (typeof CONTACT_ADDRESS_FIELD_KEYS)[number];

export const CONTACT_ADDRESS_FIELD_LABELS: readonly (readonly [
  ContactAddressFieldKey,
  string,
])[] = [
  ['street', 'Street address'],
  ['extended', 'Apartment or suite'],
  ['po_box', 'PO box'],
  ['locality', 'City'],
  ['region', 'State or region'],
  ['postal_code', 'Postal code'],
  ['country', 'Country'],
] as const;

export const CONTACT_LABEL_CHOICES: Readonly<
  Partial<Record<ContactDetailField['kind'], readonly string[]>>
> = {
  EMAIL: ['Home', 'Work', 'Other'],
  TEL: ['Mobile', 'Home', 'Work', 'Main', 'Other'],
  ADR: ['Home', 'Work', 'Other'],
  URL: ['Home', 'Work', 'Blog', 'Other'],
  IMPP: ['Signal', 'WhatsApp', 'Matrix', 'Other'],
  'X-SOCIALPROFILE': ['Mastodon', 'GitHub', 'LinkedIn', 'Other'],
  ANNIVERSARY: ['Anniversary', 'Other'],
};

const DEFAULT_FIELD_LABELS: Partial<Record<ContactDetailField['kind'], string>> = {
  EMAIL: 'Home',
  TEL: 'Mobile',
  ADR: 'Home',
  URL: 'Work',
};

export interface ContactDraftRow extends ContactDetailField {
  readonly key: number;
  readonly removed: boolean;
}

export interface ContactDraftFields {
  readonly names: Record<ContactNameField, string>;
  readonly rows: readonly ContactDraftRow[];
  readonly photo: string | undefined;
  readonly nextKey: number;
}

export interface ContactDraftValidationError {
  readonly message: string;
  readonly field: 'first_name' | number;
}

export interface SquarePhotoCropPlan {
  readonly originX: number;
  readonly originY: number;
  readonly width: number;
  readonly height: number;
  readonly targetSize: number;
}

export function computeSquarePhotoCrop(width: number, height: number): SquarePhotoCropPlan {
  const safeW = Math.max(1, Math.floor(width));
  const safeH = Math.max(1, Math.floor(height));
  const side = Math.min(safeW, safeH);
  const originX = Math.floor((safeW - side) / 2);
  const originY = Math.floor((safeH - side) / 2);
  return {
    originX,
    originY,
    width: side,
    height: side,
    targetSize: Math.min(CONTACT_PHOTO_MAX_PX, side),
  };
}

export function isValidEmailAddress(raw: string): boolean {
  const trimmed = raw.trim();
  return EMAIL_LIKE_RE.test(trimmed) && !/[\u0000-\u001f\u007f]/.test(trimmed);
}

export function buildPhoneTelUrl(raw: string): string | null {
  const cleaned = raw.replace(/^tel:/i, '').replace(/[^\d+*#,;]/g, '');
  if (!cleaned || !/\d/.test(cleaned)) {
    return null;
  }
  return `tel:${cleaned}`;
}

export function buildPhoneSmsUrl(raw: string): string | null {
  const cleaned = raw.replace(/^tel:/i, '').replace(/[^\d+*#,;]/g, '');
  if (!cleaned || !/\d/.test(cleaned)) {
    return null;
  }
  return `sms:${cleaned}`;
}

export function buildSafeWebUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  try {
    const candidate = /^[a-z][a-z\d+.-]*:/i.test(trimmed) ? trimmed : `https://${trimmed}`;
    const parsed = new URL(candidate);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.href;
    }
    return null;
  } catch {
    return null;
  }
}

export function formatAddressLines(address: ContactAddress | undefined): string {
  if (!address) {
    return '';
  }
  return CONTACT_ADDRESS_FIELD_KEYS.map((key) => address[key]?.trim() ?? '')
    .filter(Boolean)
    .join('\n');
}

export function formatContactDate(raw: string): string {
  const trimmed = raw.trim();
  const match = /^(\d{4}|--)-?(\d{2})-?(\d{2})$/.exec(trimmed);
  if (!match) {
    return trimmed;
  }
  const [, year, month, day] = match;
  const numYear = year === '--' ? 2000 : Number(year);
  const numMonth = Number(month);
  const numDay = Number(day);
  const date = new Date(Date.UTC(numYear, numMonth - 1, numDay));
  if (
    Number.isNaN(date.getTime()) ||
    date.getUTCFullYear() !== numYear ||
    date.getUTCMonth() !== numMonth - 1 ||
    date.getUTCDate() !== numDay
  ) {
    return trimmed;
  }
  try {
    if (year === '--') {
      return new Intl.DateTimeFormat(undefined, {
        month: 'long',
        day: 'numeric',
        timeZone: 'UTC',
      }).format(date);
    }
    return new Intl.DateTimeFormat(undefined, {
      month: 'long',
      day: 'numeric',
      year: 'numeric',
      timeZone: 'UTC',
    }).format(date);
  } catch {
    return year === '--' ? `${month}-${day}` : `${year}-${month}-${day}`;
  }
}

export function getDetailFieldDisplayName(
  detail: Pick<ContactDetailField, 'kind' | 'other_date'>,
): string {
  if (detail.other_date) {
    return 'Other important date';
  }
  switch (detail.kind) {
    case 'EMAIL':
      return 'Email';
    case 'TEL':
      return 'Phone';
    case 'ADR':
      return 'Address';
    case 'URL':
      return 'Website';
    case 'BDAY':
      return 'Birthday';
    case 'ANNIVERSARY':
      return 'Anniversary';
    case 'IMPP':
      return 'Instant messaging';
    case 'X-SOCIALPROFILE':
      return 'Social profile';
    case 'NOTE':
      return 'Note';
    case 'TITLE':
      return 'Job title';
    case 'NICKNAME':
      return 'Nickname';
  }
}

export interface RecentMailSearchPlan {
  readonly addresses: readonly string[];
  readonly fullQuery: string;
  readonly cardQuery: string;
}

export function buildRecentMailSearchQuery(emails: readonly string[]): RecentMailSearchPlan {
  const byLower = new Map<string, string>();
  for (const raw of emails) {
    const trimmed = raw.trim();
    if (!isValidEmailAddress(trimmed)) {
      continue;
    }
    const lower = trimmed.toLowerCase();
    if (!byLower.has(lower)) {
      byLower.set(lower, trimmed);
    }
  }
  const addresses = [...byLower.values()].slice(0, RECENT_MAIL_MAX_ADDRESSES);
  const fullQuery = addresses.map((addr) => `with:"${addr}"`).join(' ');
  const cardQuery = fullQuery ? `${fullQuery} -in:drafts` : '';
  return { addresses, fullQuery, cardQuery };
}

export function findContactMailVIP(
  items: readonly MailVIPResource[] | undefined,
  contactId: string,
): MailVIPResource | undefined {
  if (!items || !contactId) {
    return undefined;
  }
  return items.find((item) => item.kind === 'contact' && item.contact_id === contactId);
}

/**
 * Picks the default destination Address Book when creating a Contact:
 * - Active scope's book if it is writable
 * - Otherwise the first writable Address Book (e.g. from `"All Contacts"` or a read-only book)
 * - `null` when no writable book exists
 */
export function resolveDefaultWritableBookId(
  books: readonly AddressBook[],
  scope: ContactsScope | null,
): string | null {
  const writableBooks = books.filter((b) => b.writable);
  if (writableBooks.length === 0) {
    return null;
  }
  if (scope && (scope.kind === 'book' || scope.kind === 'group')) {
    const active = writableBooks.find((b) => b.id === scope.bookId);
    if (active) {
      return active.id;
    }
  }
  return writableBooks[0]!.id;
}

export function nextLabelForFieldKind(
  kind: ContactDetailField['kind'],
  rows: readonly ContactDraftRow[],
): string {
  const preferred = DEFAULT_FIELD_LABELS[kind];
  const presets = CONTACT_LABEL_CHOICES[kind] ?? [];
  const candidates = [
    ...(preferred ? [preferred] : []),
    ...presets.filter((c) => c !== preferred),
  ];
  if (candidates.length === 0) {
    return '';
  }
  const used = new Set(
    rows
      .filter((r) => r.kind === kind && !r.removed && r.label.trim().length > 0)
      .map((r) => r.label.trim().toLowerCase()),
  );
  return candidates.find((c) => !used.has(c.toLowerCase())) ?? candidates[candidates.length - 1]!;
}

export function createContactDraftFields(card: ContactDetail | undefined): ContactDraftFields {
  let keyCounter = 0;
  const allocKey = () => keyCounter++;
  const names: Record<ContactNameField, string> = {
    first_name: card?.first_name ?? '',
    last_name: card?.last_name ?? '',
    organization: card?.organization ?? '',
    name_prefix: card?.name_prefix ?? '',
    middle_name: card?.middle_name ?? '',
    name_suffix: card?.name_suffix ?? '',
    department: card?.department ?? '',
  };

  const rows: ContactDraftRow[] = (card?.details ?? []).map((detail) => ({
    ...detail,
    ...(detail.address ? { address: { ...detail.address } } : {}),
    key: allocKey(),
    removed: false,
  }));

  if (!rows.some((r) => r.kind === 'EMAIL' && !r.removed)) {
    rows.push({
      key: allocKey(),
      kind: 'EMAIL',
      line: -1,
      label: nextLabelForFieldKind('EMAIL', rows),
      value: '',
      removed: false,
    });
  }
  if (!rows.some((r) => r.kind === 'TEL' && !r.removed)) {
    rows.push({
      key: allocKey(),
      kind: 'TEL',
      line: -1,
      label: nextLabelForFieldKind('TEL', rows),
      value: '',
      removed: false,
    });
  }

  return {
    names,
    rows,
    photo: undefined,
    nextKey: keyCounter,
  };
}

/**
 * Computes a lossless surgical vCard `Edit` payload containing only fields and
 * `Detail` lines that changed relative to `original`, preserving original `line`
 * numbers so untouched/unknown vCard properties survive round-trips intact.
 */
export function buildSurgicalContactEdit(
  original: ContactDetail | undefined,
  fields: Pick<ContactDraftFields, 'names' | 'rows' | 'photo'>,
): ContactEditPayload {
  const body: ContactEditPayload = {};
  if (fields.photo !== undefined) {
    body.photo = fields.photo;
  }

  for (const field of CONTACT_NAME_FIELD_KEYS) {
    const trimmed = fields.names[field].trim();
    if (original) {
      if (trimmed !== (original[field] ?? '')) {
        body[field] = trimmed;
      }
    } else if (trimmed) {
      body[field] = trimmed;
    }
  }

  const originalDetails = original?.details ?? [];
  const details: ContactDetailField[] = [];

  for (const row of fields.rows) {
    const { key: _key, removed, ...detail } = row;
    const old = detail.line >= 0 ? originalDetails.find((d) => d.line === detail.line) : undefined;
    if (removed) {
      if (old) {
        details.push({ ...detail, value: '', address: undefined });
      }
      continue;
    }

    const addressChanged = CONTACT_ADDRESS_FIELD_KEYS.some(
      (k) => (detail.address?.[k] ?? '') !== (old?.address?.[k] ?? ''),
    );
    const hasAddressContent = CONTACT_ADDRESS_FIELD_KEYS.some(
      (k) => Boolean(detail.address?.[k]?.trim()),
    );
    const dirty = old
      ? detail.value !== old.value || detail.label !== old.label || addressChanged
      : Boolean(detail.value.trim()) || hasAddressContent;

    if (dirty) {
      details.push(detail);
    }
  }

  if (details.length > 0) {
    body.details = details;
  }
  return body;
}

const PERSONAL_NAME_KEYS: readonly ContactNameField[] = [
  'name_prefix',
  'first_name',
  'middle_name',
  'last_name',
  'name_suffix',
];

export function isValidContactDateValue(
  raw: string,
  options: { readonly extendedDate?: boolean } = {},
): boolean {
  const full = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw) ?? /^(\d{4})(\d{2})(\d{2})$/.exec(raw);
  if (full) {
    const year = Number(full[1]);
    const month = Number(full[2]);
    const day = Number(full[3]);
    const date = new Date(Date.UTC(year, month - 1, day));
    return (
      !Number.isNaN(date.getTime()) &&
      date.getUTCFullYear() === year &&
      date.getUTCMonth() === month - 1 &&
      date.getUTCDate() === day
    );
  }
  if (!options.extendedDate) {
    const yearless = /^--(\d{2})(\d{2})$/.exec(raw);
    if (yearless) {
      const month = Number(yearless[1]);
      const day = Number(yearless[2]);
      const date = new Date(Date.UTC(2000, month - 1, day));
      return (
        !Number.isNaN(date.getTime()) &&
        date.getUTCFullYear() === 2000 &&
        date.getUTCMonth() === month - 1 &&
        date.getUTCDate() === day
      );
    }
  }
  return false;
}

export function validateContactDraft(
  original: ContactDetail | undefined,
  fields: Pick<ContactDraftFields, 'names' | 'rows' | 'photo'>,
): ContactDraftValidationError | null {
  const hasPersonalName = PERSONAL_NAME_KEYS.some((k) => fields.names[k].trim().length > 0);
  const hasOrg = fields.names.organization.trim().length > 0;
  const hasNickname = fields.rows.some(
    (r) => !r.removed && r.kind === 'NICKNAME' && r.value.trim().length > 0,
  );

  if (!hasPersonalName && !hasOrg && !hasNickname) {
    const originalHadIdentity =
      Boolean(original && PERSONAL_NAME_KEYS.some((k) => (original[k] ?? '').trim().length > 0)) ||
      Boolean(original?.organization?.trim()) ||
      Boolean(original?.details?.some((d) => d.kind === 'NICKNAME' && d.value.trim().length > 0));
    const preservesDisplayName = Boolean(original?.display_name?.trim() && !originalHadIdentity);
    if (!preservesDisplayName) {
      return {
        field: 'first_name',
        message: 'Enter a name, nickname, or company.',
      };
    }
  }

  const originalDetails = original?.details ?? [];
  for (const row of fields.rows) {
    if (row.removed) {
      continue;
    }
    if (row.kind !== 'BDAY' && row.kind !== 'ANNIVERSARY') {
      continue;
    }
    if (!row.value.trim()) {
      continue;
    }
    const old = row.line >= 0 ? originalDetails.find((d) => d.line === row.line) : undefined;
    if (old && old.value === row.value) {
      continue;
    }
    if (!isValidContactDateValue(row.value.trim(), { extendedDate: Boolean(row.other_date) })) {
      return {
        field: row.key,
        message: row.other_date
          ? 'Enter a valid date as YYYY-MM-DD.'
          : 'Enter a valid date as YYYY-MM-DD or --MMDD.',
      };
    }
  }

  return null;
}

export function isPreconditionError(error: unknown): error is APIError {
  return isAPIError(error) && (error.status === 412 || error.status === 428);
}

export interface ContactDetailResult {
  readonly card: ContactDetail;
  readonly etag: string;
}

export async function fetchContactDetail(
  apiClient: OutpostApiClient,
  contactId: string,
  cacheStore?: CacheStore | null,
  options?: { readonly signal?: AbortSignal },
): Promise<ContactDetailResult> {
  const res = await apiClient.GET('/api/v1/contacts/{id}', {
    signal: options?.signal,
    params: { path: { id: contactId } },
  });
  const card = requireData(res);
  const etag = res.response.headers.get('ETag') ?? card.etag ?? '';

  if (cacheStore) {
    await upsertContactFromDetail(cacheStore, card).catch(() => undefined);
    await upsertCachedContacts(cacheStore, [
      {
        contactId: card.id,
        addressBookId: card.address_book_id,
        displayName: card.display_name,
        firstName: card.first_name,
        lastName: card.last_name,
        summary: card,
        detail: { card, etag },
        etag: etag || null,
      },
    ]).catch(() => undefined);
  }

  return { card, etag };
}

export async function fetchContactMemberships(
  apiClient: OutpostApiClient,
  contactId: string,
): Promise<ContactMemberships> {
  const allGroups: GroupSummary[] = [];
  const seenGroupIds = new Set<string>();
  let inlineCategories: string[] = [];
  let cursor: string | undefined;

  for (let page = 0; page < 50; page += 1) {
    const res = await apiClient.GET('/api/v1/contacts/{id}/groups', {
      params: {
        path: { id: contactId },
        query: { limit: 100, ...(cursor ? { cursor } : {}) },
      },
    });
    const data = requireData(res);
    if (page === 0) {
      inlineCategories = data.inline_categories ?? [];
    }
    for (const group of data.items ?? []) {
      if (!seenGroupIds.has(group.id)) {
        seenGroupIds.add(group.id);
        allGroups.push(group);
      }
    }
    if (!data.has_more || !data.next_cursor || data.next_cursor === cursor) {
      break;
    }
    cursor = data.next_cursor;
  }

  return {
    items: allGroups,
    inline_categories: inlineCategories,
    has_more: false,
    next_cursor: null,
  };
}

export async function fetchMailAccounts(
  apiClient: OutpostApiClient,
): Promise<MailAccountResource[]> {
  try {
    const res = await apiClient.GET('/api/v1/mail/accounts', {
      params: { query: { limit: 100 } },
    });
    const data = requireData(res);
    return data.items ?? [];
  } catch {
    return [];
  }
}

export async function fetchMailVIPs(
  apiClient: OutpostApiClient,
): Promise<MailVIPListResponse> {
  const res = await apiClient.GET('/api/v1/mail/vips');
  return requireData(res);
}

export async function addContactMailVIP(
  apiClient: OutpostApiClient,
  contactId: string,
): Promise<MailVIPResource | null> {
  const res = await apiClient.POST('/api/v1/mail/vips', {
    body: { contact_id: contactId },
  });
  if (res.response.status === 409) {
    return null;
  }
  return requireData(res);
}

export async function removeContactMailVIP(
  apiClient: OutpostApiClient,
  vipId: string,
): Promise<void> {
  const res = await apiClient.DELETE('/api/v1/mail/vips/{id}', {
    params: { path: { id: vipId } },
  });
  if (res.response.status === 404) {
    return;
  }
  checkResponse(res);
}

export async function fetchRecentMailForContact(
  apiClient: OutpostApiClient,
  cardQuery: string,
): Promise<MailSearchHit[]> {
  if (!cardQuery) {
    return [];
  }
  const res = await apiClient.GET('/api/v1/mail/search', {
    params: { query: { q: cardQuery, limit: RECENT_MAIL_LIMIT } },
  });
  const data = requireData(res);
  return [...(data.items ?? [])]
    .sort((a, b) => b.sort_at.localeCompare(a.sort_at))
    .slice(0, RECENT_MAIL_LIMIT);
}

export async function exportContactVCard(
  apiClient: OutpostApiClient,
  contactId: string,
): Promise<string> {
  const res = await apiClient.GET('/api/v1/contacts/{id}/export', {
    params: { path: { id: contactId } },
    parseAs: 'text',
  });
  checkResponse(res);
  if (typeof res.data === 'string' && res.data.trim().length > 0) {
    return res.data;
  }
  return res.response.text();
}

export async function exportContactsVCard(
  apiClient: OutpostApiClient,
  contactIds: readonly string[],
): Promise<string> {
  const uniqueIds = [...new Set(contactIds.map((id) => id.trim()).filter(Boolean))];
  if (uniqueIds.length === 0) {
    throw new Error('Select at least one contact to export.');
  }
  if (uniqueIds.length === 1) {
    return exportContactVCard(apiClient, uniqueIds[0]!);
  }
  const res = await apiClient.POST('/api/v1/contacts/export', {
    body: { contact_ids: uniqueIds },
    parseAs: 'text',
  });
  checkResponse(res);
  if (typeof res.data === 'string' && res.data.trim().length > 0) {
    return res.data;
  }
  return res.response.text();
}

export async function createContact(
  apiClient: OutpostApiClient,
  bookId: string,
  body: ContactEditPayload,
  idempotencyKey = newIdempotencyKey(),
  cacheStore?: CacheStore | null,
): Promise<ContactDetailResult> {
  const res = await apiClient.POST('/api/v1/address-books/{id}/contacts', {
    params: { path: { id: bookId } },
    headers: { 'Idempotency-Key': idempotencyKey },
    body,
  });
  const card = requireData(res);
  const etag = res.response.headers.get('ETag') ?? card.etag ?? '';
  if (cacheStore) {
    await upsertContactFromDetail(cacheStore, card).catch(() => undefined);
  }
  return { card, etag };
}

export async function editContact(
  apiClient: OutpostApiClient,
  contactId: string,
  ifMatch: string,
  body: ContactEditPayload,
  cacheStore?: CacheStore | null,
): Promise<ContactDetailResult> {
  const res = await apiClient.PATCH('/api/v1/contacts/{id}', {
    params: { path: { id: contactId } },
    headers: { 'If-Match': ifMatch },
    body,
  });
  const card = requireData(res);
  const etag = res.response.headers.get('ETag') ?? card.etag ?? '';
  if (cacheStore) {
    await upsertContactFromDetail(cacheStore, card).catch(() => undefined);
  }
  return { card, etag };
}

export async function deleteContact(
  apiClient: OutpostApiClient,
  contactId: string,
  ifMatch: string,
  followingTasksAction?: 'keep' | 'delete',
  cacheStore?: CacheStore | null,
): Promise<void> {
  const res = await apiClient.DELETE('/api/v1/contacts/{id}', {
    params: {
      path: { id: contactId },
      ...(followingTasksAction ? { query: { following_tasks_action: followingTasksAction } } : {}),
    },
    headers: { 'If-Match': ifMatch },
  });
  checkResponse(res);
  if (cacheStore) {
    await evictContactSearchItems(cacheStore, [contactId]).catch(() => undefined);
  }
}

export async function copyOrMoveSingleContact(
  apiClient: OutpostApiClient,
  action: 'copy' | 'move',
  sourceBookId: string,
  contact: { readonly id: string; readonly etag: string },
  destinationBookId: string,
): Promise<number> {
  const res = await apiClient.POST('/api/v1/address-books/{id}/contacts/bulk', {
    params: { path: { id: sourceBookId } },
    body: {
      action,
      destination_book_id: destinationBookId,
      contacts: [{ id: contact.id, if_match: contact.etag }],
    },
  });
  return requireData(res).count;
}

export async function updateContactGroupMembership(
  apiClient: OutpostApiClient,
  group: Pick<GroupSummary, 'id' | 'etag'>,
  action: 'add' | 'remove',
  contactId: string,
): Promise<void> {
  const res = await apiClient.PATCH('/api/v1/contact-groups/{id}', {
    params: { path: { id: group.id } },
    headers: { 'If-Match': group.etag },
    body: action === 'add' ? { add_contact_ids: [contactId] } : { remove_contact_ids: [contactId] },
  });
  requireData(res);
}

export async function fetchContactsTrashDetail(
  apiClient: OutpostApiClient,
  trashId: string,
): Promise<ContactsTrashDetailResource> {
  const res = await apiClient.GET('/api/v1/contacts/trash/{id}', {
    params: { path: { id: trashId } },
  });
  return requireData(res);
}

export async function restoreContactsTrashItem(
  apiClient: OutpostApiClient,
  trashId: string,
): Promise<ContactDetail> {
  const res = await apiClient.POST('/api/v1/contacts/trash/{id}/restore', {
    params: { path: { id: trashId } },
  });
  return requireData(res);
}

export async function deleteContactsTrashItem(
  apiClient: OutpostApiClient,
  trashId: string,
): Promise<void> {
  const res = await apiClient.DELETE('/api/v1/contacts/trash/{id}', {
    params: { path: { id: trashId } },
  });
  checkResponse(res);
}

export async function emptyContactsTrash(apiClient: OutpostApiClient): Promise<number> {
  const res = await apiClient.POST('/api/v1/contacts/trash/empty');
  return requireData(res).deleted_count;
}

export function useContactDetailQuery(
  apiClient: OutpostApiClient | null,
  contactId: string | null,
  cacheStore?: CacheStore | null,
  enabled = true,
  isOffline = false,
) {
  return useQuery({
    queryKey: contactsQueryKeys.detail(contactId ?? ''),
    networkMode: 'always',
    refetchOnReconnect: 'always',
    queryFn: async ({ signal }) => {
      const offline = isContactsEffectivelyOffline(isOffline);
      if (offline || !apiClient) {
        if (cacheStore) {
          const cached = await getCachedContact<ContactSummary, ContactDetailResult>(
            cacheStore,
            contactId!,
          ).catch(() => null);
          if (cached?.detail) {
            return cached.detail;
          }
        }
        throw new Error('Contact detail is not available offline.');
      }
      try {
        return await fetchContactDetail(apiClient, contactId!, cacheStore, { signal });
      } catch (error) {
        if (isContactsNetworkFallbackError(error, isOffline) && cacheStore) {
          const cached = await getCachedContact<ContactSummary, ContactDetailResult>(
            cacheStore,
            contactId!,
          ).catch(() => null);
          if (cached?.detail) {
            return cached.detail;
          }
        }
        throw error;
      }
    },
    enabled: (apiClient !== null || cacheStore != null) && Boolean(contactId) && enabled,
    staleTime: 60_000,
    retry: false,
  });
}

export interface PrefetchAllContactsOptions {
  readonly apiClient: OutpostApiClient;
  readonly queryClient: QueryClient;
  readonly cacheStore?: CacheStore | null;
  readonly hasUnifiedContacts?: boolean;
  readonly signal?: AbortSignal;
  readonly concurrency?: number;
  readonly maxPagesPerScope?: number;
}

export interface PrefetchAllContactsResult {
  readonly booksCount: number;
  readonly summariesCached: number;
  readonly detailsHydrated: number;
  readonly detailsSkippedFresh: number;
}

/**
 * Eagerly caches all Address Books, Groups, Contact lists, FTS5 search rows,
 * and full Contact detail records (`GET /api/v1/contacts/{id}`) into TanStack
 * Query + SQLite `cache.db` right after sign-in so opening any Contact renders
 * instantaneously with zero loading state.
 */
export async function prefetchAllContactsToCache(
  options: PrefetchAllContactsOptions,
): Promise<PrefetchAllContactsResult> {
  const {
    apiClient,
    queryClient,
    cacheStore = null,
    hasUnifiedContacts = true,
    signal,
    concurrency = 6,
    maxPagesPerScope = 50,
  } = options;

  if (signal?.aborted) {
    return { booksCount: 0, summariesCached: 0, detailsHydrated: 0, detailsSkippedFresh: 0 };
  }

  let books: AddressBook[];
  try {
    books = await fetchAddressBooks(apiClient, { signal, cacheStore });
  } catch {
    return { booksCount: 0, summariesCached: 0, detailsHydrated: 0, detailsSkippedFresh: 0 };
  }
  if (signal?.aborted) {
    return { booksCount: books.length, summariesCached: 0, detailsHydrated: 0, detailsSkippedFresh: 0 };
  }

  queryClient.setQueryData(contactsQueryKeys.addressBooks(), books);

  if (books.length === 0) {
    return { booksCount: 0, summariesCached: 0, detailsHydrated: 0, detailsSkippedFresh: 0 };
  }

  const bookIdsKey = books.map((b) => b.id).join(',');
  const groupsByBook = await fetchAllContactGroups(apiClient, books, {
    signal,
    cacheStore,
  }).catch(() => null);
  if (signal?.aborted) {
    return { booksCount: books.length, summariesCached: 0, detailsHydrated: 0, detailsSkippedFresh: 0 };
  }
  if (groupsByBook) {
    queryClient.setQueryData(contactsQueryKeys.groups(bookIdsKey), groupsByBook);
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

  const summariesById = new Map<string, ContactSummary>();

  for (const scope of scopesToWarm) {
    if (signal?.aborted) {
      break;
    }
    const scopeKey = scope.kind === 'all' ? 'all' : scope.bookId;

    // Warm A-Z index in parallel with paginated directory listing.
    void fetchContactsIndex(apiClient, { scope, sort: 'first', signal, cacheStore })
      .then((index) => {
        if (!signal?.aborted) {
          queryClient.setQueryData(contactsQueryKeys.index(scopeKey, 'first', null), index);
        }
      })
      .catch(() => undefined);

    const pages: ContactPageResult[] = [];
    const pageParams: (string | null)[] = [];
    let cursor: string | null = null;

    for (let pageIndex = 0; pageIndex < maxPagesPerScope; pageIndex += 1) {
      if (signal?.aborted) {
        break;
      }
      try {
        const page = await fetchContactsPage(apiClient, {
          scope,
          sort: 'first',
          cursor,
          direction: 'after',
          limit: CONTACTS_PAGE_SIZE,
          cacheStore,
        });
        pages.push(page);
        pageParams.push(cursor);
        for (const item of page.items) {
          summariesById.set(item.id, item);
        }
        if (!page.has_more || !page.next_cursor || page.next_cursor === cursor) {
          break;
        }
        cursor = page.next_cursor;
      } catch {
        break;
      }
    }

    if (pages.length > 0 && !signal?.aborted) {
      queryClient.setQueryData<InfiniteData<ContactPageResult, string | null>>(
        contactsQueryKeys.list(scopeKey, 'first', null, null),
        { pages, pageParams },
      );
    }
  }

  const queue = [...summariesById.values()];
  let detailsHydrated = 0;
  let detailsSkippedFresh = 0;
  let nextIdx = 0;
  const workerCount = Math.max(1, Math.min(concurrency, queue.length));

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (!signal?.aborted) {
        const currentIndex = nextIdx++;
        if (currentIndex >= queue.length) {
          return;
        }
        const summary = queue[currentIndex]!;
        const existing = queryClient.getQueryData<ContactDetailResult>(
          contactsQueryKeys.detail(summary.id),
        );
        if (existing && summary.etag && existing.etag === summary.etag) {
          detailsSkippedFresh += 1;
          continue;
        }
        if (cacheStore && summary.etag) {
          const cached = await getCachedContact<ContactSummary, ContactDetailResult>(
            cacheStore,
            summary.id,
          ).catch(() => null);
          if (cached?.detail && cached.etag === summary.etag) {
            detailsSkippedFresh += 1;
            continue;
          }
        }
        try {
          const detail = await fetchContactDetail(apiClient, summary.id, cacheStore);
          if (!signal?.aborted) {
            queryClient.setQueryData(contactsQueryKeys.detail(summary.id), detail);
            detailsHydrated += 1;
          }
        } catch {
          // Best-effort prefetch; individual failures never abort remaining contacts.
        }
      }
    }),
  );

  return {
    booksCount: books.length,
    summariesCached: summariesById.size,
    detailsHydrated,
    detailsSkippedFresh,
  };
}

export function useContactMembershipsQuery(
  apiClient: OutpostApiClient | null,
  contactId: string | null,
  enabled = true,
) {
  return useQuery({
    queryKey: contactsQueryKeys.memberships(contactId ?? ''),
    queryFn: () => fetchContactMemberships(apiClient!, contactId!),
    enabled: apiClient !== null && Boolean(contactId) && enabled,
    retry: false,
  });
}

export function useMailAccountsQuery(apiClient: OutpostApiClient | null, enabled = true) {
  return useQuery({
    queryKey: contactsQueryKeys.mailAccounts(),
    queryFn: () => fetchMailAccounts(apiClient!),
    enabled: apiClient !== null && enabled,
    retry: false,
  });
}

export function useMailVIPsQuery(apiClient: OutpostApiClient | null, enabled = true) {
  return useQuery({
    queryKey: contactsQueryKeys.mailVips(),
    queryFn: () => fetchMailVIPs(apiClient!),
    enabled: apiClient !== null && enabled,
    retry: false,
  });
}

export function useRecentMailForContactQuery(
  apiClient: OutpostApiClient | null,
  cardQuery: string,
  enabled: boolean,
) {
  return useQuery({
    queryKey: contactsQueryKeys.recentMail(cardQuery),
    queryFn: () => fetchRecentMailForContact(apiClient!, cardQuery),
    enabled: apiClient !== null && enabled && cardQuery.length > 0,
    retry: false,
  });
}

export function useContactsTrashDetailQuery(
  apiClient: OutpostApiClient | null,
  trashId: string | null,
  enabled = true,
) {
  return useQuery({
    queryKey: contactsQueryKeys.trashDetail(trashId ?? ''),
    queryFn: () => fetchContactsTrashDetail(apiClient!, trashId!),
    enabled: apiClient !== null && Boolean(trashId) && enabled,
    retry: false,
  });
}
