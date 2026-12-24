import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { operations } from '../api/schema';

type SearchQuery = NonNullable<operations['searchContacts']['parameters']['query']>;

export async function searchContactsRequest(query: SearchQuery, signal: AbortSignal) {
  return requireData(await apiClient.GET('/api/v1/contacts/search', { params: { query }, signal }));
}

export function validateContactSearch({ contact, book, q, books, reveal, view }: Record<string, unknown>): {
  contact?: string;
  book?: string;
  q?: string;
  books?: 'all';
  reveal?: '1';
  view?: 'trash';
} {
  const query = typeof q === 'number' && Number.isSafeInteger(q) ? String(q) : q;
  return {
    contact: typeof contact === 'string' && /^cnt_[0-9a-f-]{36}$/.test(contact) ? contact : undefined,
    book: typeof book === 'string' && /^abk_[0-9a-f-]{36}$/.test(book) ? book : undefined,
    q: typeof query === 'string' && query ? query.slice(0, 1024) : undefined,
    // Ctrl+K's "See all in Contacts" searches every Address Book, as Ctrl+K did.
    books: books === 'all' ? 'all' : undefined,
    // One-shot flag asking Contacts to switch book/clear group, jump, and highlight the contact.
    reveal: reveal === '1' || reveal === 1 ? '1' : undefined,
    view: view === 'trash' ? 'trash' : undefined,
  };
}
