import { useInfiniteQuery, skipToken } from '@tanstack/react-query';
import { Fragment, useEffect, useRef, useState, type DragEvent } from 'react';
import { HighlightedTextView, splitHighlightedSegments, type HighlightedText } from '../components/ui/highlighted-text';
import { useBookGroups } from './contact-groups';
import { avatarLook } from './contact-list';
import { ContactAvatar } from './contact-photo';
import { useHeldDeletes } from './held-deletes';
import { searchContactsRequest } from './search-query';

export { searchContactsRequest, validateContactSearch } from './search-query';

// splitWords cuts a highlighted snippet at its spaces, keeping each word's highlights.
function splitWords(value: HighlightedText): HighlightedText[] {
  const chars = Array.from(value.text);
  const words: HighlightedText[] = [];
  let start = 0;
  for (let i = 0; i <= chars.length; i++) {
    if (i < chars.length && !/\s/.test(chars[i]!)) continue;
    if (i > start) {
      words.push({
        text: chars.slice(start, i).join(''),
        spans: (value.spans ?? []).filter((span) => span.start >= start && span.end <= i)
          .map((span) => ({ start: span.start - start, end: span.end - start })),
      });
    }
    start = i + 1;
  }
  return words;
}

// hitLine is a hit's second line. It starts as the Contact list's does, with
// the company, else the first email, and adds the matched field when that is
// something else. Several matching addresses each get their own place, the
// matching ones first, instead of running together.
export function hitLine(snippet: HighlightedText | undefined, emails: string[], organization = '', name = ''): HighlightedText[] {
  const usual = organization && organization !== name ? organization : emails[0] ?? '';
  const plain = (text: string): HighlightedText => ({ text, spans: [] });
  if (!snippet || !splitHighlightedSegments(snippet).some(({ highlighted }) => highlighted)) {
    return usual ? [plain(usual)] : [];
  }
  const words = splitWords(snippet);
  const bare = (word: HighlightedText) => word.text.replace(/^…|…$/g, '');
  let matched = [snippet];
  if (words.length > 1 && words.every((word) => bare(word) === '' || bare(word).includes('@'))) {
    const hits = words.filter((word) => word.spans?.length);
    if (hits.length) matched = hits;
  }
  // The match already shows the usual line, as a matching company or email does.
  if (!usual || matched.some((part) => bare(part).includes(usual))) return matched;
  return [plain(usual), ...matched];
}

const SEARCH_LOAD_AHEAD = '600px';

function ContactsSearchEnd({
  hasNextPage,
  isFetching,
  isFetchNextPageError,
  fetchNextPage,
}: {
  hasNextPage: boolean;
  isFetching: boolean;
  isFetchNextPageError: boolean;
  fetchNextPage: () => unknown;
}) {
  const marker = useRef<HTMLLIElement>(null);
  const [near, setNear] = useState(false);

  const visible = hasNextPage || isFetchNextPageError;
  useEffect(() => {
    if (!visible) return;
    const element = marker.current;
    if (!element) return;
    const options: IntersectionObserverInit & { scrollMargin?: string } = {
      rootMargin: SEARCH_LOAD_AHEAD,
      scrollMargin: SEARCH_LOAD_AHEAD,
    };
    const observer = new IntersectionObserver((entries) => setNear(entries.at(-1)?.isIntersecting ?? false), options);
    observer.observe(element);
    return () => observer.disconnect();
  }, [visible]);

  useEffect(() => {
    if (near && hasNextPage && !isFetching && !isFetchNextPageError) {
      void fetchNextPage();
    }
  }, [near, hasNextPage, isFetching, isFetchNextPageError, fetchNextPage]);

  if (!hasNextPage && !isFetchNextPageError) return null;
  return (
    <li
      ref={marker}
      className="contacts-search-end"
      aria-hidden={!isFetchNextPageError && !isFetching ? 'true' : undefined}
    >
      {isFetchNextPageError ? (
        <>
          <span role="status">Could not load more matches.</span>
          <button type="button" className="secondary-button contacts-retry-button" onClick={() => void fetchNextPage()}>
            Try again
          </button>
        </>
      ) : isFetching ? (
        <span role="status">Loading more matches…</span>
      ) : null}
    </li>
  );
}

/**
 * Search filters the Contact list where it stands. The list underneath stays
 * until the first results arrive, and later results replace earlier ones
 * without blanking, so typing never empties the pane. `onShowing` says when
 * results have taken the list's place.
 */
export function ContactSearch({ userID, activeBook, draft, setDraft, books, allBooks = false, onAllBooksTaken, selected, disabled, canDrag = false, draggingIDs, onDragStart, onDragEnd, onSelect, onShowing }: {
  userID: string;
  /** The open Address Book, where a search starts. */
  activeBook: string;
  draft: string;
  setDraft: (draft: string) => void;
  books: { id: string; name: string }[];
  /** Widens the scope to every Address Book, as a link from Ctrl+K asks. */
  allBooks?: boolean;
  /** Called once the widened scope is taken, so the link's ask can be dropped. */
  onAllBooksTaken?: () => void;
  selected: string;
  disabled: boolean;
  canDrag?: boolean;
  draggingIDs?: ReadonlySet<string>;
  onDragStart?: (event: DragEvent, hit: { id: string; addressBookID: string; name: string }) => void;
  onDragEnd?: () => void;
  onSelect: (id: string, book: string, trashed?: boolean, addressBookTrashID?: string) => void;
  onShowing: (showing: boolean) => void;
}) {
  const held = useHeldDeletes();
  // The scope starts at the open Address Book; "All Address Books" widens it.
  const [bookChoice, setBookChoice] = useState<string | undefined>(allBooks ? '' : undefined);
  const takeAllBooks = useRef(onAllBooksTaken);
  takeAllBooks.current = onAllBooksTaken;
  useEffect(() => {
    if (!allBooks) return;
    setBookChoice('');
    setGroupID('');
    takeAllBooks.current?.();
  }, [allBooks]);
  const [groupID, setGroupID] = useState('');
  const q = draft.trim();
  const isTrashQuery = /(?:^|\s)in:trash(?:\s|$)/i.test(q);
  const bookID = bookChoice ?? (isTrashQuery ? '' : activeBook);
  const [settled, setSettled] = useState(q);
  const ready = q !== '' && q === settled;
  const { groups, query: groupQuery } = useBookGroups({ userID, bookID });
  const selectedGroup = groups.some(({ id }) => id === groupID) ? groupID : '';
  const results = useInfiniteQuery({
    queryKey: ['contacts', userID, 'search', q, bookID, selectedGroup],
    initialPageParam: undefined as string | undefined,
    queryFn: ready ? ({ pageParam, signal }) => searchContactsRequest({
      q, address_book_id: bookID || undefined, group_id: selectedGroup || undefined, cursor: pageParam,
    }, signal) : skipToken,
    getNextPageParam: (page) => page.next_cursor ?? undefined,
  });

  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(q), 180);
    return () => window.clearTimeout(timer);
  }, [q]);

  // Only when there is more than one Address Book to choose between.
  const manyBooks = books.length > 1;
  // A hit names its Address Book only when the search spans them all.
  const showBook = manyBooks && bookID === '';
  // The last results that arrived stay up while the next ones load.
  const [shown, setShown] = useState<typeof results.data>();
  const fresh = ready ? results.data : undefined;
  useEffect(() => {
    if (!q) setShown(undefined);
    else if (fresh) setShown(fresh);
  }, [q, fresh]);
  const data = q ? fresh ?? shown : undefined;
  const page = data?.pages[0];
  const showing = !!page;
  useEffect(() => onShowing(showing), [showing, onShowing]);

  function clear() {
    setDraft('');
    setShown(undefined);
    setBookChoice(undefined);
    setGroupID('');
  }

  const hits = (data?.pages ?? []).flatMap(({ items }) => items ?? []).filter(({ id }) => !held.has(id));
  if (!q) return null;
  return (
    <search aria-label="Search Contacts" className="contacts-search" data-showing={showing ? 'true' : undefined} aria-busy={(!ready || results.isFetching) || undefined}>
      {manyBooks && <div className="contacts-search-filters">
        <select aria-label="Address Book" value={bookID} onChange={(event) => {
          setBookChoice(event.currentTarget.value);
          setGroupID('');
        }}>
          <option value="">All Address Books</option>
          {books.map((book) => <option key={book.id} value={book.id}>{book.name}</option>)}
        </select>
        {bookID && <>
          <select aria-label="Contact Group" value={selectedGroup}
            onChange={(event) => setGroupID(event.currentTarget.value)}>
            <option value="">All groups</option>
            {groups.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
          </select>
          {groupQuery.isFetchNextPageError && (
            <button type="button" className="secondary-button contacts-retry-button"
              onClick={() => void groupQuery.fetchNextPage({ cancelRefetch: false })}>Retry groups</button>
          )}
          {groupQuery.isError && !groupQuery.isFetchNextPageError && <p role="alert">Could not load Contact Groups.</p>}
        </>}
      </div>}
      <p role="status" className="contacts-search-status">{page
        ? page.total_count === 0 ? '' : `${page.total_count} matching contact${page.total_count === 1 ? '' : 's'}`
        : ''}</p>
      {ready && results.isError && !results.isFetchNextPageError && <p role="alert">Could not search Contacts.</p>}
      {page && page.total_count === 0 && <div className="contacts-search-none">
        <p>No contacts match</p>
        <button type="button" onClick={clear}>Clear search</button>
      </div>}
      {page && page.total_count > 0 && <ul className="contacts-hits">
        {hits.map((hit) => {
          const name = splitHighlightedSegments(hit.name_highlight).map(({ text }) => text).join('');
          const line = hitLine(hit.snippet, hit.emails ?? [], hit.organization, name);
          const draggable = canDrag && !disabled && !hit.trashed;
          return (
            <li
              key={hit.id}
              data-contact-id={hit.id}
              data-dragging={draggingIDs?.has(hit.id) ? 'true' : undefined}
              draggable={draggable}
              onDragStart={draggable && onDragStart ? (event) => onDragStart(event, { id: hit.id, addressBookID: hit.address_book_id, name }) : undefined}
              onDragEnd={onDragEnd}
            >
              <button type="button" disabled={disabled} aria-current={selected === hit.id || undefined}
                onClick={() => onSelect(hit.id, hit.address_book_id, hit.trashed, hit.address_book_trash_id)}>
                <ContactAvatar src={hit.photo_url} size={36} {...avatarLook(hit.id, name)} />
                <span className="contact-list-text">
                  <bdi className="contact-list-name"><HighlightedTextView value={hit.name_highlight} /></bdi>
                  {line.length > 0 && <bdi className="contact-list-detail contacts-hit-line">
                    {line.map((part, index) => <Fragment key={index}>
                      {index > 0 && <span className="contacts-hit-separator" aria-hidden="true"> · </span>}
                      <span className="contacts-hit-part" data-match={part.spans?.length ? true : undefined}>
                        <HighlightedTextView value={part} />
                      </span>
                    </Fragment>)}
                  </bdi>}
                  {(showBook || hit.trashed) && (
                    <bdi className="contact-list-detail contacts-hit-book">
                      {[hit.trashed ? 'In Trash' : '', (showBook || hit.trashed) ? hit.address_book : ''].filter(Boolean).join(' · ')}
                    </bdi>
                  )}
                </span>
              </button>
            </li>
          );
        })}
        {ready && (
          <ContactsSearchEnd
            hasNextPage={Boolean(results.hasNextPage)}
            isFetching={results.isFetching}
            isFetchNextPageError={results.isFetchNextPageError}
            fetchNextPage={() => results.fetchNextPage({ cancelRefetch: false })}
          />
        )}
      </ul>}
    </search>
  );
}
