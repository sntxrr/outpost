import { createOutpostClient } from '@outpost/api-client';

import { MOBILE_CAPABILITIES } from '@/auth';

import {
  deleteAddressBookTrashItem,
  fetchAddressBookTrashDetail,
  fetchAddressBookTrashList,
  fetchAddressBookTrashListIfSupported,
  mergeContactsTrashEntries,
  resolveLocalAddressBookDeleteCopy,
  restoreAddressBookTrashItem,
  supportsAddressBookTrash,
  type AddressBookTrashSummaryResource,
  type ContactsTrashSummaryResource,
} from './address-book-trash';

function json(payload: unknown, status = 200): Response {
  return new Response(payload === undefined ? null : JSON.stringify(payload), {
    status,
    headers: payload === undefined ? undefined : { 'Content-Type': 'application/json' },
  });
}

describe('address-book-trash capability gating & bundle helpers', () => {
  it('gates local Address Book deletion copy strictly on address_book_trash', () => {
    expect(supportsAddressBookTrash([MOBILE_CAPABILITIES.ADDRESS_BOOK_TRASH])).toBe(true);
    expect(supportsAddressBookTrash([MOBILE_CAPABILITIES.UNIFIED_CONTACTS])).toBe(false);
    expect(supportsAddressBookTrash(undefined)).toBe(false);

    const recoverable = resolveLocalAddressBookDeleteCopy(
      'Work',
      [MOBILE_CAPABILITIES.ADDRESS_BOOK_TRASH],
      30,
    );
    expect(recoverable).toEqual({
      recoverable: true,
      menuLabel: 'Move to Trash',
      confirmTitle: 'Move "Work" to Trash?',
      confirmMessage:
        'This address book, its contacts, and its groups will move to Trash for 30 days. You can restore them together from Trash.',
      confirmButtonLabel: 'Move to Trash',
      confirmAccessibilityLabel: 'Confirm move Work to Trash',
    });

    const olderServer = resolveLocalAddressBookDeleteCopy(
      'Work',
      [MOBILE_CAPABILITIES.UNIFIED_CONTACTS],
      30,
    );
    expect(olderServer.recoverable).toBe(false);
    expect(olderServer.menuLabel).toBe('Delete permanently');
    expect(olderServer.confirmTitle).toBe('Delete "Work" permanently?');
    expect(olderServer.confirmButtonLabel).toBe('Delete permanently');
    expect(olderServer.confirmMessage).toMatch(/permanently deletes/i);
    expect(olderServer.confirmMessage).toMatch(/cannot be undone/i);
    expect(olderServer.confirmMessage).not.toMatch(/Trash/i);
  });

  it('merges trashed local Address Books and individually-trashed contacts newest-deleted first with book-before-contact tiebreak', () => {
    const soloOlder: ContactsTrashSummaryResource = {
      id: 'cnt_1',
      address_book_id: '',
      address_book_name: 'Old Book',
      display_name: 'Solo Contact',
      deleted_at: '2026-12-20T10:00:00Z',
    };
    const soloSameTime: ContactsTrashSummaryResource = {
      id: 'cnt_2',
      address_book_id: 'ab_live',
      address_book_name: 'Personal',
      display_name: 'Tie Contact',
      deleted_at: '2026-12-21T10:00:00Z',
    };
    const bookSameTime: AddressBookTrashSummaryResource = {
      id: 'ab_trashed',
      name: 'Clients',
      slug: 'clients',
      color: '#3b82f6',
      dav_exposed: true,
      contact_count: 3,
      group_count: 2,
      deleted_at: '2026-12-21T10:00:00Z',
    };
    const bookNewest: AddressBookTrashSummaryResource = {
      id: 'ab_newest',
      name: 'Vendors',
      slug: 'vendors',
      color: '#10b981',
      dav_exposed: false,
      contact_count: 1,
      group_count: 0,
      deleted_at: '2026-12-22T12:00:00Z',
    };

    const merged = mergeContactsTrashEntries(
      [soloOlder, soloSameTime],
      [bookSameTime, bookNewest],
    );
    expect(merged.map((e) => `${e.kind}:${e.id}`)).toEqual([
      'book:ab_newest',
      'book:ab_trashed',
      'contact:cnt_2',
      'contact:cnt_1',
    ]);
  });

  it('skips GET /api/v1/contacts/trash/address-books when address_book_trash is absent, and exercises list/detail/restore/delete when supported', async () => {
    const calls: { method: string; path: string; search: string }[] = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      const url = new URL(req.url);
      calls.push({ method: req.method.toUpperCase(), path: url.pathname, search: url.search });

      if (req.method === 'GET' && url.pathname === '/api/v1/contacts/trash/address-books') {
        const cursor = url.searchParams.get('cursor');
        if (!cursor) {
          return json({
            items: [
              {
                id: 'ab_1',
                name: 'Clients',
                slug: 'clients',
                color: '#3b82f6',
                dav_exposed: true,
                contact_count: 2,
                group_count: 1,
                deleted_at: '2026-12-22T00:00:00Z',
              },
            ],
            has_more: true,
            next_cursor: 'cur_2',
            retention_days: 30,
          });
        }
        return json({
          items: [
            {
              id: 'ab_2',
              name: 'Archive',
              slug: 'archive',
              color: '#10b981',
              dav_exposed: false,
              contact_count: 0,
              group_count: 0,
              deleted_at: '2026-12-21T00:00:00Z',
            },
          ],
          has_more: false,
          next_cursor: null,
          retention_days: 30,
        });
      }

      if (req.method === 'GET' && url.pathname === '/api/v1/contacts/trash/address-books/ab_1') {
        return json({
          id: 'ab_1',
          name: 'Clients',
          slug: 'clients',
          color: '#3b82f6',
          dav_exposed: true,
          contact_count: 2,
          group_count: 1,
          deleted_at: '2026-12-22T00:00:00Z',
          groups: [{ id: 'grp_1', name: 'VIP', member_count: 2 }],
          contacts: [
            {
              id: 'cnt_1',
              address_book_id: '',
              address_book_name: 'Clients',
              address_book_trash_id: 'ab_1',
              display_name: 'Ada Lovelace',
              deleted_at: '2026-12-22T00:00:00Z',
            },
          ],
        });
      }

      if (
        req.method === 'POST' &&
        url.pathname === '/api/v1/contacts/trash/address-books/ab_1/restore'
      ) {
        return json({
          address_book: {
            id: 'ab_1',
            name: 'Clients',
            slug: 'clients',
            color: '#3b82f6',
            contact_count: 2,
            dav_exposed: true,
            photos_writable: true,
            writable: true,
          },
          restored_contacts: 2,
          restored_groups: 1,
        });
      }

      if (req.method === 'DELETE' && url.pathname === '/api/v1/contacts/trash/address-books/ab_2') {
        return json(undefined, 204);
      }

      return json({ title: 'Not found' }, 404);
    };

    const apiClient = createOutpostClient({
      baseUrl: 'https://outpost.example.test',
      fetch: fakeFetch,
      auth: { mode: 'bearer', getAccessToken: async () => 'tok' },
    });

    // Without capability: returns empty without making any network call.
    const skipped = await fetchAddressBookTrashListIfSupported(apiClient, [
      MOBILE_CAPABILITIES.UNIFIED_CONTACTS,
    ]);
    expect(skipped).toEqual({
      items: [],
      has_more: false,
      next_cursor: null,
      retention_days: 30,
    });
    expect(calls).toHaveLength(0);

    // With capability: paginates across both pages.
    const listed = await fetchAddressBookTrashListIfSupported(apiClient, [
      MOBILE_CAPABILITIES.ADDRESS_BOOK_TRASH,
    ]);
    expect(listed.items?.map((b) => b.id)).toEqual(['ab_1', 'ab_2']);
    expect(listed.retention_days).toBe(30);

    // Direct list, detail, restore, and delete calls hit canonical endpoints.
    const direct = await fetchAddressBookTrashList(apiClient);
    expect(direct.items).toHaveLength(2);

    const detail = await fetchAddressBookTrashDetail(apiClient, 'ab_1');
    expect(detail.groups).toEqual([{ id: 'grp_1', name: 'VIP', member_count: 2 }]);
    expect(detail.contacts).toHaveLength(1);

    const restored = await restoreAddressBookTrashItem(apiClient, 'ab_1');
    expect(restored.address_book.name).toBe('Clients');
    expect(restored.restored_contacts).toBe(2);
    expect(restored.restored_groups).toBe(1);

    await deleteAddressBookTrashItem(apiClient, 'ab_2');
    expect(
      calls.some(
        (c) => c.method === 'DELETE' && c.path === '/api/v1/contacts/trash/address-books/ab_2',
      ),
    ).toBe(true);
  });
});
