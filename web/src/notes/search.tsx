import { keepPreviousData, useInfiniteQuery, type InfiniteData, type QueryKey } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { X } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { HighlightedTextView } from '../components/ui/highlighted-text';
import { ListEnd } from '../components/ui/list-end';
import { TagPillList } from '../components/ui/tag-pill-list';
import { isIndexing } from '../drive/listing';
import { registerSearchFocusFirstResult } from '../shell/search-adapter';
import { formatOperatorChipLabel, parseQueryOperators, removeOperatorToken } from '../shell/search-operators';
import { useShellState } from '../shell/state';
import { searchNotesRequest, type NoteSearchParams, type NoteSearchResults, type NoteSearchSort } from './search-query';
import '../drive/drive.css';

export {
  isNoteSearchActive,
  searchNotesRequest,
  validateNoteSearch,
  type NoteSearchParams,
  type NoteSearchResults,
  type NoteSearchSort,
} from './search-query';

/** Moves focus between the Workspace Header search bar and the result links with the arrow keys. */
export function focusSearchHit(from: Element | null, step: 1 | -1): boolean {
  const links = [...document.querySelectorAll<HTMLAnchorElement>('#notes-search-hits .notes-search-title')];
  if (links.length === 0) return false;
  const index = from instanceof HTMLAnchorElement ? links.indexOf(from) : -1;
  const next = index + step;
  if (next < 0) useShellState.getState().focusHeaderSearch('notes', { open: false });
  else links[Math.min(next, links.length - 1)]?.focus();
  return true;
}

export function NoteSearchResultList({ userID, params, folder, noteID, onChange, onSort, onClear }: {
  userID: string;
  params: NoteSearchParams;
  /** The folder the list shows; offers the "This folder" scope while searching. */
  folder?: { id: string; name: string };
  noteID?: string;
  onChange: (next: NoteSearchParams, replace?: boolean) => void;
  onSort: (sort: NoteSearchSort) => void;
  onClear: () => void;
}) {
  const { q, tags, folder: scopedFolder, sort = 'relevance' } = params;
  const activeTags = useMemo(() => tags ?? [], [tags]);
  const [settledQ, setSettledQ] = useState(q);
  useEffect(() => registerSearchFocusFirstResult('notes', () => focusSearchHit(null, 1)), []);
  useEffect(() => {
    if (!q || !settledQ) {
      setSettledQ(q);
      return;
    }
    if (q === settledQ) return;
    const timer = window.setTimeout(() => setSettledQ(q), 150);
    return () => window.clearTimeout(timer);
  }, [q, settledQ]);

  const query = useInfiniteQuery<NoteSearchResults, Error, InfiniteData<NoteSearchResults>, QueryKey, string | undefined>({
    queryKey: ['notes', userID, 'search', settledQ, activeTags, scopedFolder, sort],
    initialPageParam: undefined,
    // Keep the last results on screen while the next keystroke's results load.
    placeholderData: keepPreviousData,
    retry: (count, error) => !isIndexing(error) && count < 1,
    refetchInterval: (query) => isIndexing(query.state.error) ? 1000 : false,
    getNextPageParam: (page) => page.next_cursor ?? undefined,
    queryFn: ({ signal, pageParam }) => searchNotesRequest({
      q: settledQ,
      tag: activeTags.length > 0 ? activeTags : undefined,
      folder_id: scopedFolder,
      sort,
      cursor: pageParam,
    }, signal),
  });
  const items = query.data?.pages.flatMap((page) => page.items ?? []) ?? [];
  const count = query.data?.pages[0]?.total_count ?? 0;
  const indexing = isIndexing(query.error);
  const scoped = Boolean(scopedFolder);
  const scopeFolder = scoped ? undefined : folder?.id;
  const typedOperators = useMemo(
    () => parseQueryOperators(q ?? '', ['notes']).operators,
    [q],
  );

  return (
    <section className="notes-search-results" aria-labelledby="notes-search-heading" data-stale={query.isPlaceholderData || undefined}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          onClear();
        } else if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && event.target instanceof HTMLAnchorElement
          && focusSearchHit(event.target, event.key === 'ArrowDown' ? 1 : -1)) {
          event.preventDefault();
        }
      }}>
      <h2 id="notes-search-heading" className="sr-only">Notes search results</h2>
      {(folder || scoped || activeTags.length > 0 || typedOperators.length > 0) && (
        <div className="drive-search-chips notes-search-scope" role="group" aria-label="Notes search filters" data-testid="notes-search-chips">
          {(folder || scoped) && (
            <div className="notes-scope-switch" role="group" aria-label="Search in">
              <button type="button" aria-pressed={!scoped} onClick={() => {
                if (scoped) onChange({ ...params, folder: undefined }, true);
              }}>All notes</button>
              <button type="button" aria-pressed={scoped} disabled={!scoped && !folder}
                title={folder && (!scoped || scopedFolder === folder.id) ? folder.name : undefined}
                onClick={() => {
                  if (!scoped && scopeFolder) onChange({ ...params, folder: scopeFolder }, true);
                }}>This folder</button>
            </div>
          )}
          {activeTags.map((tag) => (
            <button
              key={tag}
              type="button"
              className="tag-pill notes-search-tag-chip"
              data-interactive=""
              aria-label={`Remove tag #${tag}`}
              onClick={() => {
                const nextTags = activeTags.filter((item) => item !== tag);
                onChange({ ...params, tags: nextTags.length > 0 ? nextTags : undefined });
              }}
            >
              <bdi>#{tag}</bdi><X aria-hidden="true" size={13} />
            </button>
          ))}
          {activeTags.length > 0 && (
            <button
              type="button"
              className="notes-search-clear-tags"
              onClick={() => onChange({ ...params, tags: undefined })}
            >
              Clear tags
            </button>
          )}
          {typedOperators.map((op) => {
            const label = formatOperatorChipLabel(op, 'notes');
            const isTag = op.key === 'tag';
            return (
              <button
                key={`${op.key}-${op.canonicalValue}-${op.start}`}
                type="button"
                className={isTag ? 'tag-pill notes-search-tag-chip' : 'drive-chip'}
                data-interactive={isTag ? '' : undefined}
                data-active={isTag && !op.negated ? 'true' : undefined}
                data-negated={isTag && op.negated ? 'true' : undefined}
                aria-pressed={isTag ? undefined : 'true'}
                aria-label={`Remove filter: ${label}`}
                onClick={() => {
                  const nextQ = removeOperatorToken(q ?? '', op).trim() || undefined;
                  onChange({ ...params, q: nextQ }, true);
                }}
              >
                <bdi>{label}</bdi><X aria-hidden="true" size={13} />
              </button>
            );
          })}
        </div>
      )}
      <div className="notes-search-bar">
        <p className="notes-search-summary" role="status">
          {indexing ? 'Indexing notes…' : query.isPending ? 'Searching Notes…' : query.data
            ? (count === 0 ? 'No matching notes.' : `${count} ${count === 1 ? 'result' : 'results'}`) : ''}
        </p>
        <select className="notes-search-sort" value={sort} aria-label="Sort results"
          onChange={(event) => onSort(event.currentTarget.value as NoteSearchSort)}>
          <option value="relevance">Relevance</option>
          <option value="newest">Newest</option>
          <option value="oldest">Oldest</option>
          <option value="name">Name</option>
        </select>
      </div>
      {query.isError && !query.data && !indexing && <div className="drive-search-error">
        <p role="alert">{query.error.message || 'Could not search Notes.'}</p>
        <button type="button" className="secondary-button" onClick={() => void query.refetch()}>Try again</button>
      </div>}
      <ul className="notes-search-hits" id="notes-search-hits">
        {items.map((hit) => (
          <li key={hit.id} className="notes-search-hit">
            <Link to="/notes/$noteId" params={{ noteId: hit.id }} search={params} className="notes-search-title"
              aria-current={hit.id === noteID ? 'page' : undefined}>
              <bdi><HighlightedTextView value={hit.title_highlight} markClassName="notes-search-mark" /></bdi>
            </Link>
            <p className="notes-search-path"><bdi><HighlightedTextView value={hit.path_highlight} markClassName="notes-search-mark" /></bdi></p>
            {hit.snippet && <p className="notes-search-snippet"><bdi><HighlightedTextView value={hit.snippet} markClassName="notes-search-mark" /></bdi></p>}
            {hit.tags && hit.tags.length > 0 && (
              <TagPillList
                tags={hit.tags}
                maxVisible={3}
                className="notes-search-hit-tags"
                testID={`notes-search-hit-tags-${hit.id}`}
              />
            )}
          </li>
        ))}
      </ul>
      {query.data && !query.isPlaceholderData && (items.length > 0 || query.hasNextPage || query.isFetchingNextPage || query.isFetchNextPageError) && (
        <ListEnd
          list={query}
          loading="Loading more results…"
          error="Could not load more results."
          end={query.data.pages.length > 1 ? 'No more results' : undefined}
          testID="notes-search-list-end"
        />
      )}
    </section>
  );
}
