import {
  checkResponse,
  newIdempotencyKey,
  requireData,
  type components,
  type OutpostApiClient,
} from '@outpost/api-client';
import {
  useInfiniteQuery,
  useQuery,
  type InfiniteData,
  type QueryClient,
} from '@tanstack/react-query';

import type { ComposerRecipient } from '@/navigation';
import { upsertContactsFromSummaries, type CacheStore } from '@/storage';

export type AddressBook = components['schemas']['AddressBook'];
export type ContactSummary = components['schemas']['ContactSummary'];
export type ContactsIndex = components['schemas']['ContactsIndex'];
export type ContactIndexSection = components['schemas']['ContactIndexSection'];
export type GroupSummary = components['schemas']['GroupSummary'];
export type SyncConnectionResource = components['schemas']['SyncConnectionResource'];
export type ContactsTrashListBody = components['schemas']['ContactsTrashListBody'];
export type ContactsTrashSummaryResource = components['schemas']['ContactsTrashSummaryResource'];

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
  syncConnections: () => ['contacts', 'sync-connections'] as const,
  trash: () => ['contacts', 'trash'] as const,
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

export async function fetchAddressBooks(apiClient: OutpostApiClient): Promise<AddressBook[]> {
  const all: AddressBook[] = [];
  let cursor: string | undefined;

  for (let pageCount = 0; pageCount < 20; pageCount += 1) {
    const res = await apiClient.GET('/api/v1/address-books', {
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
    readonly cacheStore?: CacheStore | null;
  },
): Promise<ContactPageResult> {
  const limit = options.limit ?? CONTACTS_PAGE_SIZE;
  let data: components['schemas']['PageContactSummary'];

  if (options.scope.kind === 'all') {
    const res = await apiClient.GET('/api/v1/contacts', {
      params: {
        query: {
          limit,
          sort: options.sort,
          ...(options.cursor ? { cursor: options.cursor } : {}),
          ...(options.direction ? { direction: options.direction } : {}),
        },
      },
    });
    data = requireData(res);
  } else {
    const bookId = options.scope.bookId;
    const groupId = options.scope.kind === 'group' ? options.scope.groupId : undefined;
    const res = await apiClient.GET('/api/v1/address-books/{id}/contacts', {
      params: {
        path: { id: bookId },
        query: {
          limit,
          sort: options.sort,
          ...(groupId ? { group_id: groupId } : {}),
          ...(options.cursor ? { cursor: options.cursor } : {}),
          ...(options.direction ? { direction: options.direction } : {}),
        },
      },
    });
    data = requireData(res);
  }

  const items = data.items ?? [];

  if (options.cacheStore && items.length > 0) {
    const groupId = options.scope.kind === 'group' ? options.scope.groupId : undefined;
    await upsertContactsFromSummaries(options.cacheStore, items, { groupId }).catch(
      () => undefined,
    );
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
  },
): Promise<ContactsIndex> {
  if (options.scope.kind === 'all') {
    const res = await apiClient.GET('/api/v1/contacts/index', {
      params: { query: { sort: options.sort } },
    });
    return requireData(res);
  }
  const bookId = options.scope.bookId;
  const groupId = options.scope.kind === 'group' ? options.scope.groupId : undefined;
  const res = await apiClient.GET('/api/v1/address-books/{id}/contacts/index', {
    params: {
      path: { id: bookId },
      query: {
        sort: options.sort,
        ...(groupId ? { group_id: groupId } : {}),
      },
    },
  });
  return requireData(res);
}

export async function fetchAddressBookGroups(
  apiClient: OutpostApiClient,
  bookId: string,
): Promise<GroupSummary[]> {
  const all: GroupSummary[] = [];
  let cursor: string | undefined;

  for (let pageCount = 0; pageCount < 20; pageCount += 1) {
    const res = await apiClient.GET('/api/v1/address-books/{id}/groups', {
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

export async function fetchAllContactGroups(
  apiClient: OutpostApiClient,
  books: readonly AddressBook[],
): Promise<Record<string, GroupSummary[]>> {
  const entries = await Promise.all(
    books.map(async (book) => {
      try {
        const groups = await fetchAddressBookGroups(apiClient, book.id);
        return [book.id, groups] as const;
      } catch {
        return [book.id, [] as GroupSummary[]] as const;
      }
    }),
  );
  const byBook: Record<string, GroupSummary[]> = {};
  for (const [bookId, groups] of entries) {
    byBook[bookId] = groups;
  }
  return byBook;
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
  const res = await apiClient.GET('/api/v1/contacts/trash', {
    params: { query: { limit: 100 } },
  });
  return requireData(res);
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
): Promise<void> {
  const res = await apiClient.DELETE('/api/v1/address-books/{id}', {
    params: { path: { id: bookId } },
  });
  checkResponse(res);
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

/**
 * Fans out Copy or Move across each source Address Book containing selected contacts.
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
    const res = await apiClient.POST('/api/v1/address-books/{id}/contacts/bulk', {
      params: { path: { id: sourceBookId } },
      body: {
        action,
        destination_book_id: destinationBookId,
        contacts: items.map((c) => ({ id: c.id, if_match: c.etag })),
      },
    });
    const out = requireData(res);
    totalCount += out.count;
  }

  return totalCount;
}

/**
 * Fans out bulk Delete across each source Address Book containing selected contacts.
 */
export async function runBulkDelete(
  apiClient: OutpostApiClient,
  contacts: readonly ContactSummary[],
): Promise<number> {
  const byBook = groupContactsByBook(contacts);
  let totalCount = 0;

  for (const [sourceBookId, items] of byBook.entries()) {
    if (items.length === 0) {
      continue;
    }
    const res = await apiClient.POST('/api/v1/address-books/{id}/contacts/bulk', {
      params: { path: { id: sourceBookId } },
      body: {
        action: 'delete',
        contacts: items.map((c) => ({ id: c.id, if_match: c.etag })),
      },
    });
    const out = requireData(res);
    totalCount += out.count;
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
  await queryClient.invalidateQueries({ queryKey: contactsQueryKeys.all });
}

export function useAddressBooksQuery(apiClient: OutpostApiClient | null) {
  return useQuery({
    queryKey: contactsQueryKeys.addressBooks(),
    queryFn: () => fetchAddressBooks(apiClient!),
    enabled: apiClient !== null,
  });
}

export function useAllContactGroupsQuery(
  apiClient: OutpostApiClient | null,
  books: readonly AddressBook[],
) {
  const bookIdsKey = books.map((b) => b.id).join(',');
  return useQuery({
    queryKey: contactsQueryKeys.groups(bookIdsKey),
    queryFn: () => fetchAllContactGroups(apiClient!, books),
    enabled: apiClient !== null && books.length > 0,
  });
}

export function useContactsIndexQuery(
  apiClient: OutpostApiClient | null,
  scope: ContactsScope | null,
  sort: ContactSort,
) {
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
    queryFn: () =>
      fetchContactsIndex(apiClient!, {
        scope: activeScope!,
        sort,
      }),
    enabled: apiClient !== null && activeScope !== null,
  });
}

export function useContactsListQuery(
  apiClient: OutpostApiClient | null,
  scope: ContactsScope | null,
  sort: ContactSort,
  anchorCursor: string | null,
  cacheStore?: CacheStore | null,
) {
  const activeScope = scope && scope.kind !== 'trash' ? scope : null;
  const scopeKey =
    activeScope === null
      ? 'none'
      : activeScope.kind === 'all'
        ? 'all'
        : activeScope.bookId;
  const groupId = activeScope?.kind === 'group' ? activeScope.groupId : null;

  return useInfiniteQuery<
    ContactPageResult,
    Error,
    InfiniteData<ContactPageResult>,
    ReturnType<typeof contactsQueryKeys.list>,
    string | null
  >({
    queryKey: contactsQueryKeys.list(scopeKey, sort, groupId, anchorCursor),
    initialPageParam: anchorCursor,
    queryFn: ({ pageParam }) =>
      fetchContactsPage(apiClient!, {
        scope: activeScope!,
        sort,
        cursor: pageParam,
        direction: 'after',
        limit: CONTACTS_PAGE_SIZE,
        cacheStore,
      }),
    getNextPageParam: (lastPage) =>
      lastPage.has_more && lastPage.next_cursor ? lastPage.next_cursor : undefined,
    enabled: apiClient !== null && activeScope !== null,
  });
}

export function useSyncConnectionsQuery(apiClient: OutpostApiClient | null) {
  return useQuery({
    queryKey: contactsQueryKeys.syncConnections(),
    queryFn: () => fetchSyncConnections(apiClient!),
    enabled: apiClient !== null,
  });
}

export function useContactsTrashQuery(apiClient: OutpostApiClient | null, enabled: boolean) {
  return useQuery({
    queryKey: contactsQueryKeys.trash(),
    queryFn: () => fetchContactsTrashList(apiClient!),
    enabled: apiClient !== null && enabled,
  });
}
