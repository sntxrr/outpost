import { ChevronRight } from 'lucide-react';
import { useMemo, useState } from 'react';
import { isIndexing } from '../drive/listing';
import { useNoteTags, type NoteTag } from './api';
import { MAX_NOTE_SEARCH_TAGS, normalizeNoteSearchTag } from './search-query';

export const INITIAL_VISIBLE_TAGS = 10;

interface DisplayTag {
  path: string;
  key: string;
  count?: number;
}

export function TagBrowser({ userID, selected, onToggle }: {
  userID: string;
  selected: readonly string[];
  onToggle: (path: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const tags = useNoteTags(userID, open || selected.length > 0, { sort: 'count' });
  const items = useMemo(
    () => tags.data?.pages.flatMap((page) => page.items ?? []),
    [tags.data],
  );
  const selectedSet = useMemo(
    () => new Set(selected.map((tag) => normalizeNoteSearchTag(tag) ?? tag)),
    [selected],
  );
  const atLimit = selectedSet.size >= MAX_NOTE_SEARCH_TAGS;

  const visibleItems = useMemo<DisplayTag[] | undefined>(() => {
    if (!items && selected.length === 0) return undefined;
    const loaded = items ?? [];
    const byKey = new Map<string, NoteTag>();
    for (const tag of loaded) {
      byKey.set(normalizeNoteSearchTag(tag.path) ?? tag.path, tag);
    }
    const base = expanded ? loaded : loaded.slice(0, INITIAL_VISIBLE_TAGS);
    const out: DisplayTag[] = [];
    const seen = new Set<string>();
    for (const tag of base) {
      const key = normalizeNoteSearchTag(tag.path) ?? tag.path;
      seen.add(key);
      out.push({ path: tag.path, key, count: tag.count });
    }
    // Keep active tags visible and toggleable even when ranked below top N or on an unloaded page.
    for (const raw of selected) {
      const key = normalizeNoteSearchTag(raw) ?? raw;
      if (seen.has(key)) continue;
      seen.add(key);
      const found = byKey.get(key);
      out.push(found ? { path: found.path, key, count: found.count } : { path: key, key });
    }
    return out;
  }, [items, expanded, selected]);

  const hasHiddenLoaded = Boolean(items && !expanded && items.length > INITIAL_VISIBLE_TAGS);
  const canShowMore = hasHiddenLoaded || Boolean(tags.hasNextPage);
  const canShowLess = Boolean(items && expanded && items.length > INITIAL_VISIBLE_TAGS);

  function handleShowMore() {
    if (hasHiddenLoaded) {
      setExpanded(true);
      return;
    }
    if (tags.hasNextPage) {
      setExpanded(true);
      void tags.fetchNextPage();
    }
  }

  return (
    <details className="notes-tag-browser" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>
        <span className="notes-tag-chevron" aria-hidden="true"><ChevronRight size={14} /></span>
        Tags
      </summary>
      {tags.isPending && <p className="drive-tree-status">Loading tags…</p>}
      {isIndexing(tags.error) && <p className="drive-tree-status">Indexing notes…</p>}
      {tags.isError && !isIndexing(tags.error) && (
        <button type="button" className="secondary-button" onClick={() => void tags.refetch()}>Reload tags</button>
      )}
      {items?.length === 0 && selected.length === 0 && <p className="drive-tree-status">No tags yet.</p>}
      {visibleItems && visibleItems.length > 0 && (
        <div className="notes-tag-pills" role="group" aria-label="Filter notes by tag" data-testid="notes-tag-pills">
          {visibleItems.map((tag) => {
            const active = selectedSet.has(tag.key);
            return (
              <button
                key={tag.key}
                type="button"
                className="tag-pill notes-tag-pill"
                data-interactive=""
                aria-pressed={active}
                disabled={!active && atLimit}
                onClick={() => onToggle(tag.path)}
              >
                <bdi className="notes-tag-pill-label">#{tag.path}</bdi>
                {tag.count !== undefined && (
                  <>
                    {' '}
                    <span className="notes-tag-pill-count">{tag.count}</span>
                  </>
                )}
              </button>
            );
          })}
        </div>
      )}
      {tags.isFetchNextPageError && <p className="drive-tree-status" role="alert">Could not load more tags.</p>}
      {(canShowMore || canShowLess) && (
        <div className="notes-tag-actions">
          {canShowMore && (
            <button
              type="button"
              className="notes-tag-toggle"
              disabled={!hasHiddenLoaded && tags.isFetchingNextPage}
              onClick={handleShowMore}
            >
              {!hasHiddenLoaded && tags.isFetchingNextPage ? 'Loading…' : 'Show more'}
            </button>
          )}
          {canShowLess && (
            <button
              type="button"
              className="notes-tag-toggle"
              onClick={() => setExpanded(false)}
            >
              Show less
            </button>
          )}
        </div>
      )}
    </details>
  );
}
