import {
  checkResponse,
  requireData,
  type components,
  type OutpostApiClient,
} from '@outpost/api-client';

import {
  hasCapability,
  MOBILE_CAPABILITIES,
  type CapabilitySource,
} from '../../auth/capabilities';

export type AddressBookTrashSummaryResource =
  components['schemas']['AddressBookTrashSummaryResource'];
export type AddressBookTrashDetailResource =
  components['schemas']['AddressBookTrashDetailResource'];
export type AddressBookTrashListBody = components['schemas']['AddressBookTrashListBody'];
export type AddressBookTrashRestoreOutputBody =
  components['schemas']['AddressBookTrashRestoreOutputBody'];
export type ContactsTrashSummaryResource = components['schemas']['ContactsTrashSummaryResource'];

export type ContactsTrashEntry =
  | {
      readonly kind: 'book';
      readonly deletedAt: string;
      readonly id: string;
      readonly book: AddressBookTrashSummaryResource;
    }
  | {
      readonly kind: 'contact';
      readonly deletedAt: string;
      readonly id: string;
      readonly contact: ContactsTrashSummaryResource;
    };

export interface LocalAddressBookDeleteCopy {
  /** True when the Instance advertises `address_book_trash` and local book deletes are recoverable. */
  readonly recoverable: boolean;
  readonly menuLabel: string;
  readonly confirmTitle: string;
  readonly confirmMessage: string;
  readonly confirmButtonLabel: string;
  readonly confirmAccessibilityLabel: string;
}

/**
 * Returns true when the connected Instance advertises `address_book_trash`
 * (ADR-0037), meaning deleting a local Address Book moves it to recoverable
 * 30-day Trash as a single bundle instead of permanently deleting it.
 */
export function supportsAddressBookTrash(capabilities: CapabilitySource): boolean {
  return hasCapability(capabilities, MOBILE_CAPABILITIES.ADDRESS_BOOK_TRASH);
}

/**
 * Resolves honest local Address Book deletion wording gated on
 * `address_book_trash` (ADR-0037 / ADR-0038):
 * - When `address_book_trash` is advertised: shows `"Move to Trash"` and
 *   explains that the book, contacts, and groups move to Trash together.
 * - When absent on an older Instance: keeps `"Delete permanently"` and an
 *   honest permanent-delete warning so users are never misled into data loss.
 */
export function resolveLocalAddressBookDeleteCopy(
  bookName: string,
  capabilities: CapabilitySource,
  retentionDays = 30,
): LocalAddressBookDeleteCopy {
  const safeName = bookName.trim() || 'Address Book';
  if (supportsAddressBookTrash(capabilities)) {
    return {
      recoverable: true,
      menuLabel: 'Move to Trash',
      confirmTitle: `Move "${safeName}" to Trash?`,
      confirmMessage: `This address book, its contacts, and its groups will move to Trash for ${retentionDays} days. You can restore them together from Trash.`,
      confirmButtonLabel: 'Move to Trash',
      confirmAccessibilityLabel: `Confirm move ${safeName} to Trash`,
    };
  }
  return {
    recoverable: false,
    menuLabel: 'Delete permanently',
    confirmTitle: `Delete "${safeName}" permanently?`,
    confirmMessage:
      'This permanently deletes this address book, its groups, and all of its contacts. This cannot be undone.',
    confirmButtonLabel: 'Delete permanently',
    confirmAccessibilityLabel: `Confirm permanent delete ${safeName}`,
  };
}

/**
 * Merges trashed local Address Book bundles and individually-trashed contacts
 * into one newest-deleted-first list (breaking equal-timestamp ties with book
 * bundles first, then descending ID, matching Web's Contacts Trash list).
 */
export function mergeContactsTrashEntries(
  items: readonly ContactsTrashSummaryResource[],
  books: readonly AddressBookTrashSummaryResource[],
): ContactsTrashEntry[] {
  const combined: ContactsTrashEntry[] = [
    ...books.map(
      (book): ContactsTrashEntry => ({
        kind: 'book',
        deletedAt: book.deleted_at,
        id: book.id,
        book,
      }),
    ),
    ...items.map(
      (contact): ContactsTrashEntry => ({
        kind: 'contact',
        deletedAt: contact.deleted_at,
        id: contact.id,
        contact,
      }),
    ),
  ];
  combined.sort((a, b) => {
    if (a.deletedAt !== b.deletedAt) {
      return a.deletedAt > b.deletedAt ? -1 : 1;
    }
    if (a.kind !== b.kind) {
      return a.kind === 'book' ? -1 : 1;
    }
    return a.id > b.id ? -1 : a.id < b.id ? 1 : 0;
  });
  return combined;
}

export async function fetchAddressBookTrashList(
  apiClient: OutpostApiClient,
): Promise<AddressBookTrashListBody> {
  const allItems: AddressBookTrashSummaryResource[] = [];
  const seenIds = new Set<string>();
  let retentionDays = 30;
  let cursor: string | undefined;

  for (let page = 0; page < 50; page += 1) {
    const res = await apiClient.GET('/api/v1/contacts/trash/address-books', {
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

/**
 * Fetches trashed local Address Book bundles only when the server advertises
 * `address_book_trash`; returns an empty list with zero network calls against
 * older Instances (ADR-0037).
 */
export async function fetchAddressBookTrashListIfSupported(
  apiClient: OutpostApiClient,
  capabilities: CapabilitySource,
): Promise<AddressBookTrashListBody> {
  if (!supportsAddressBookTrash(capabilities)) {
    return {
      items: [],
      has_more: false,
      next_cursor: null,
      retention_days: 30,
    };
  }
  return fetchAddressBookTrashList(apiClient);
}

export async function fetchAddressBookTrashDetail(
  apiClient: OutpostApiClient,
  trashBookId: string,
): Promise<AddressBookTrashDetailResource> {
  const res = await apiClient.GET('/api/v1/contacts/trash/address-books/{id}', {
    params: { path: { id: trashBookId } },
  });
  return requireData(res);
}

export async function restoreAddressBookTrashItem(
  apiClient: OutpostApiClient,
  trashBookId: string,
): Promise<AddressBookTrashRestoreOutputBody> {
  const res = await apiClient.POST('/api/v1/contacts/trash/address-books/{id}/restore', {
    params: { path: { id: trashBookId } },
  });
  return requireData(res);
}

export async function deleteAddressBookTrashItem(
  apiClient: OutpostApiClient,
  trashBookId: string,
): Promise<void> {
  const res = await apiClient.DELETE('/api/v1/contacts/trash/address-books/{id}', {
    params: { path: { id: trashBookId } },
  });
  checkResponse(res);
}
