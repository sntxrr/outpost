import type { OutpostApiClient } from '@outpost/api-client';
import { QueryClient } from '@tanstack/react-query';

import {
  contactsQueryKeys,
  prefetchAllContactsToCache,
  type AddressBook,
  type ContactDetail,
  type ContactSummary,
} from './contacts-queries';

function okResponse<T>(data: T, etag?: string) {
  return {
    data,
    error: undefined,
    response: new Response(JSON.stringify(data), {
      status: 200,
      headers: etag ? { ETag: etag } : undefined,
    }),
  };
}

describe('prefetchAllContactsToCache (#2 eager contact caching on sign-in)', () => {
  it('caches books, groups, paginated contacts, and full contact details, skipping fresh etags on repeat runs', async () => {
    const books: AddressBook[] = [
      {
        id: 'ab_1',
        name: 'Personal',
        slug: 'personal',
        writable: true,
        photos_writable: true,
        dav_exposed: true,
        contact_count: 1,
        color: '#3b82f6',
      },
      {
        id: 'ab_2',
        name: 'Work',
        slug: 'work',
        writable: true,
        photos_writable: true,
        dav_exposed: true,
        contact_count: 1,
        color: '#10b981',
      },
    ];

    const summary1: ContactSummary = {
      id: 'cnt_1',
      address_book_id: 'ab_1',
      display_name: 'Alice Rivera',
      first_name: 'Alice',
      last_name: 'Rivera',
      organization: '',
      email: 'alice@example.com',
      etag: 'etag_1',
    };
    const summary2: ContactSummary = {
      id: 'cnt_2',
      address_book_id: 'ab_2',
      display_name: 'Bob Chen',
      first_name: 'Bob',
      last_name: 'Chen',
      organization: '',
      email: 'bob@example.com',
      etag: 'etag_2',
    };

    const detailsById: Record<string, ContactDetail> = {
      cnt_1: {
        ...summary1,
        has_photo: false,
        details: [{ kind: 'EMAIL', line: 1, label: 'Work', value: 'alice@example.com' }],
      },
      cnt_2: {
        ...summary2,
        has_photo: false,
        details: [{ kind: 'EMAIL', line: 1, label: 'Work', value: 'bob@example.com' }],
      },
    };

    const detailFetches: string[] = [];
    const fakeApiClient = {
      GET: jest.fn(async (path: string, opts?: { params?: { path?: { id?: string } } }) => {
        if (path === '/api/v1/address-books') {
          return okResponse({ items: books, has_more: false, next_cursor: null });
        }
        if (path === '/api/v1/address-books/{id}/groups') {
          return okResponse({ items: [], has_more: false, next_cursor: null });
        }
        if (path === '/api/v1/contacts/index') {
          return okResponse({ total: 2, sections: [{ letter: 'A', count: 1 }, { letter: 'B', count: 1 }] });
        }
        if (path === '/api/v1/contacts') {
          return okResponse({ items: [summary1, summary2], has_more: false, next_cursor: null });
        }
        if (path === '/api/v1/contacts/{id}') {
          const id = opts?.params?.path?.id ?? '';
          detailFetches.push(id);
          return okResponse(detailsById[id], detailsById[id]?.etag);
        }
        throw new Error(`Unexpected GET ${path}`);
      }),
    } as unknown as OutpostApiClient;

    const queryClient = new QueryClient();
    const first = await prefetchAllContactsToCache({
      apiClient: fakeApiClient,
      queryClient,
      hasUnifiedContacts: true,
    });

    expect(first).toEqual({
      booksCount: 2,
      summariesCached: 2,
      detailsHydrated: 2,
      detailsSkippedFresh: 0,
    });
    expect(queryClient.getQueryData(contactsQueryKeys.addressBooks())).toEqual(books);
    expect(queryClient.getQueryData(contactsQueryKeys.detail('cnt_1'))).toEqual({
      card: detailsById.cnt_1,
      etag: 'etag_1',
    });
    expect(queryClient.getQueryData(contactsQueryKeys.detail('cnt_2'))).toEqual({
      card: detailsById.cnt_2,
      etag: 'etag_2',
    });
    expect(detailFetches.sort()).toEqual(['cnt_1', 'cnt_2']);

    // Running again with unchanged etags skips re-fetching contact details.
    detailFetches.length = 0;
    const second = await prefetchAllContactsToCache({
      apiClient: fakeApiClient,
      queryClient,
      hasUnifiedContacts: true,
    });
    expect(second.detailsHydrated).toBe(0);
    expect(second.detailsSkippedFresh).toBe(2);
    expect(detailFetches).toEqual([]);
  });
});
