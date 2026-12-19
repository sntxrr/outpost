import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useCallback, useEffect, useId, useState } from 'react';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { components } from '../api/schema';
import { ConfirmDialog } from '../components/ui/confirm-dialog';
import { showToast } from '../components/ui/toast';
import { useIsPhone } from '../lib/phone';
import { ContactForm } from './contact-form';
import './contacts.css';
import { displayName } from './contact-list';

type Edit = components['schemas']['Edit'];

// splitName guesses first and last name from a display name: the last word is
// the last name. The form shows both to correct before saving.
export function splitName(name: string): { first: string; last: string } {
  const words = name.trim().replace(/^"|"$/g, '').split(/\s+/).filter(Boolean);
  if (words.length < 2) return { first: words[0] ?? '', last: '' };
  return { first: words.slice(0, -1).join(' '), last: words[words.length - 1] ?? '' };
}

function useWritableBooks(userID: string) {
  const books = useInfiniteQuery({
    queryKey: ['contacts', userID, 'books'],
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) => requireData(await apiClient.GET('/api/v1/address-books', {
      params: { query: { cursor: pageParam } }, signal,
    })),
    getNextPageParam: (page) => page.next_cursor ?? undefined,
  });
  // Read every page: the writable books may all sit past the first one.
  const { hasNextPage, isFetchingNextPage, isError, fetchNextPage } = books;
  useEffect(() => {
    if (hasNextPage && !isFetchingNextPage && !isError) void fetchNextPage();
  }, [hasNextPage, isFetchingNextPage, isError, fetchNextPage]);
  const all = books.data?.pages.flatMap(({ items }) => items ?? []) ?? [];
  return { books: all.filter(({ writable }) => writable), query: books };
}

/**
 * AddContactSheet saves someone from Mail as a new Contact. It is the same
 * form as New contact in Contacts, filled with their name and address, in a
 * sheet over the message so Mail stays where it was.
 */
export function AddContactSheet({ userID, name, address, close }: {
  userID: string;
  name: string;
  address: string;
  close: () => void;
}) {
  const cache = useQueryClient();
  const navigate = useNavigate();
  const bookField = useId();
  const { books, query } = useWritableBooks(userID);
  const [bookID, setBookID] = useState('');
  const book = books.find(({ id }) => id === bookID) ?? books[0];
  const [initial] = useState(() => {
    const { first, last } = splitName(name);
    return { first_name: first, last_name: last, email: address };
  });
  const save = useMutation({
    mutationFn: async ({ body, key, book }: { body: Edit; key: string; book: string }) => requireData(
      await apiClient.POST('/api/v1/address-books/{id}/contacts', {
        params: { path: { id: book } },
        headers: { 'Idempotency-Key': key },
        body,
      }),
    ),
    onSuccess: async (card) => {
      close();
      showToast({
        message: `Added ${displayName(card) || address} to Contacts`,
        action: { label: 'Open', run: () => void navigate({ to: '/contacts', search: { contact: card.id, reveal: '1' } }) },
      });
      await Promise.all([
        cache.invalidateQueries({ queryKey: ['contacts', userID] }),
        cache.invalidateQueries({ queryKey: ['mail', userID, 'recipient-suggestions'] }),
      ]);
    },
  });
  const noBooks = !query.isPending && !query.hasNextPage && books.length === 0;
  const onDirty = useCallback(() => undefined, []);
  const phone = useIsPhone();
  const [confirmDiscard, setConfirmDiscard] = useState(false);

  return (
    <>
      <ContactForm asSheet etag="" changed={false} initial={initial} onDirty={onDirty}
        pending={save.isPending} saveDisabled={!book} saveError={save.error}
        onClearSaveError={save.error ? () => save.reset() : undefined}
        photos={!!book?.photos_writable}
        cancel={() => {
          if (save.isPending) return;
          if (phone) setConfirmDiscard(true);
          else close();
        }}
        dismiss={() => { if (!save.isPending) close(); }}
        save={(body, key) => { if (book) save.mutate({ body, key, book: book.id }); }}
        extra={<div className="contact-add-book">
          {books.length > 1 && <>
            <label htmlFor={bookField}>Address Book</label>
            <select id={bookField} value={book?.id ?? ''} onChange={(event) => setBookID(event.target.value)}>
              {books.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
            </select>
          </>}
          {books.length === 1 && <p>Saves to {book?.name}</p>}
          {noBooks && <p role="alert">No Address Book can take new Contacts. Create one in Contacts first.</p>}
          {query.isError && <p role="alert">Could not load your Address Books.</p>}
        </div>} />
      {confirmDiscard && (
        <ConfirmDialog
          title="Discard your changes?"
          message="The changes to this contact are not saved."
          confirmLabel="Discard changes"
          cancelLabel="Keep editing"
          destructive
          testID="discard-contact"
          onConfirm={() => { setConfirmDiscard(false); close(); }}
          close={() => setConfirmDiscard(false)}
        />
      )}
    </>
  );
}
