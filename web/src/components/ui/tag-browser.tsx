import { ChevronRight } from 'lucide-react';
import { useMemo, useState } from 'react';
import { MAX_TAG_FILTER_TAGS, normalizeCanonicalTag } from '../../lib/tags';
import './tag-browser.css';

export const INITIAL_VISIBLE_TAGS = 10;

export interface TagBrowserItem {
  path: string;
  count: number;
}

export interface DisplayTag {
  path: string;
  key: string;
  count?: number;
}

export interface TagBrowserProps {
  tags?: readonly TagBrowserItem[];
  selected: readonly string[];
  onToggle: (path: string) => void;
  label?: string;
  groupLabel?: string;
  maxSelected?: number;
  initialVisible?: number;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  isLoading?: boolean;
  statusMessage?: string;
  isError?: boolean;
  onRetry?: () => void;
  emptyMessage?: string;
  hasMore?: boolean;
  isLoadingMore?: boolean;
  isLoadMoreError?: boolean;
  onLoadMore?: () => void;
  className?: string;
  testID?: string;
  pillsTestID?: string;
  pillTestIDPrefix?: string;
}

/** Sorts tags by count descending, breaking ties lexicographically by path ascending. */
export function sortTagsByCount(tags: readonly TagBrowserItem[]): TagBrowserItem[] {
  return [...tags].sort((a, b) => {
    if (b.count !== a.count) return b.count - a.count;
    if (a.path < b.path) return -1;
    if (a.path > b.path) return 1;
    return 0;
  });
}

/**
 * Selects the pills to display in the collapsible tag cloud: top `initialVisible`
 * (or all when `expanded`), always appending any active `selected` tags that fall
 * below the cutoff or belong to an unloaded page so active filters stay toggleable.
 */
export function buildVisibleTags(
  sortedTags: readonly TagBrowserItem[] | undefined,
  selected: readonly string[],
  expanded: boolean,
  initialVisible = INITIAL_VISIBLE_TAGS,
): DisplayTag[] | undefined {
  if (!sortedTags && selected.length === 0) return undefined;
  const loaded = sortedTags ?? [];
  const byKey = new Map<string, TagBrowserItem>();
  for (const tag of loaded) {
    byKey.set(normalizeCanonicalTag(tag.path) ?? tag.path, tag);
  }
  const base = expanded ? loaded : loaded.slice(0, initialVisible);
  const out: DisplayTag[] = [];
  const seen = new Set<string>();
  for (const tag of base) {
    const key = normalizeCanonicalTag(tag.path) ?? tag.path;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ path: tag.path, key, count: tag.count });
  }
  // Keep active tags visible and toggleable even when ranked below top N or on an unloaded page.
  for (const raw of selected) {
    const key = normalizeCanonicalTag(raw) ?? raw;
    if (seen.has(key)) continue;
    seen.add(key);
    const found = byKey.get(key);
    out.push(found ? { path: found.path, key, count: found.count } : { path: key, key });
  }
  return out;
}

export function TagBrowser({
  tags,
  selected,
  onToggle,
  label = 'Tags',
  groupLabel = 'Filter by tag',
  maxSelected = MAX_TAG_FILTER_TAGS,
  initialVisible = INITIAL_VISIBLE_TAGS,
  defaultOpen = false,
  onOpenChange,
  isLoading = false,
  statusMessage,
  isError = false,
  onRetry,
  emptyMessage = 'No tags yet.',
  hasMore = false,
  isLoadingMore = false,
  isLoadMoreError = false,
  onLoadMore,
  className,
  testID,
  pillsTestID,
  pillTestIDPrefix,
}: TagBrowserProps) {
  const [open, setOpen] = useState(defaultOpen);
  const [expanded, setExpanded] = useState(false);

  const sortedTags = useMemo(
    () => (tags ? sortTagsByCount(tags) : undefined),
    [tags],
  );
  const selectedSet = useMemo(
    () => new Set(selected.map((tag) => normalizeCanonicalTag(tag) ?? tag)),
    [selected],
  );
  const atLimit = selectedSet.size >= maxSelected;

  const visibleItems = useMemo(
    () => buildVisibleTags(sortedTags, selected, expanded, initialVisible),
    [sortedTags, selected, expanded, initialVisible],
  );

  const hasHiddenLoaded = Boolean(sortedTags && !expanded && sortedTags.length > initialVisible);
  const canShowMore = hasHiddenLoaded || Boolean(hasMore && onLoadMore);
  const canShowLess = Boolean(sortedTags && expanded && sortedTags.length > initialVisible);

  function handleShowMore() {
    if (hasHiddenLoaded) {
      setExpanded(true);
      return;
    }
    if (hasMore && onLoadMore) {
      setExpanded(true);
      onLoadMore();
    }
  }

  return (
    <details
      className={className ? `tag-browser ${className}` : 'tag-browser'}
      open={open}
      data-testid={testID}
      onToggle={(event) => {
        const next = event.currentTarget.open;
        setOpen(next);
        onOpenChange?.(next);
      }}
    >
      <summary>
        <span className="tag-browser-chevron" aria-hidden="true">
          <ChevronRight size={14} />
        </span>
        {label}
      </summary>
      {isLoading && !statusMessage && <p className="tag-browser-status">Loading tags…</p>}
      {statusMessage && (
        <p className="tag-browser-status" role="status">
          {statusMessage}
        </p>
      )}
      {isError && !statusMessage && onRetry && (
        <button type="button" className="secondary-button tag-browser-retry" onClick={onRetry}>
          Reload tags
        </button>
      )}
      {isError && !statusMessage && !onRetry && (
        <p className="tag-browser-status" role="alert">
          Could not load tags.
        </p>
      )}
      {!isLoading && !statusMessage && !isError && sortedTags?.length === 0 && selected.length === 0 && (
        <p className="tag-browser-status">{emptyMessage}</p>
      )}
      {visibleItems && visibleItems.length > 0 && (
        <div
          className="tag-browser-pills"
          role="group"
          aria-label={groupLabel}
          data-testid={pillsTestID}
        >
          {visibleItems.map((tag) => {
            const active = selectedSet.has(tag.key);
            return (
              <button
                key={tag.key}
                type="button"
                className="tag-pill tag-browser-pill"
                data-interactive=""
                data-testid={pillTestIDPrefix ? `${pillTestIDPrefix}${tag.path}` : undefined}
                aria-pressed={active}
                disabled={!active && atLimit}
                onClick={() => onToggle(tag.path)}
              >
                <bdi className="tag-browser-pill-label">#{tag.path}</bdi>
                {tag.count !== undefined && (
                  <>
                    {' '}
                    <span className="tag-browser-pill-count">{tag.count}</span>
                  </>
                )}
              </button>
            );
          })}
        </div>
      )}
      {isLoadMoreError && (
        <p className="tag-browser-status" role="alert">
          Could not load more tags.
        </p>
      )}
      {(canShowMore || canShowLess) && (
        <div className="tag-browser-actions">
          {canShowMore && (
            <button
              type="button"
              className="tag-browser-toggle"
              disabled={!hasHiddenLoaded && isLoadingMore}
              onClick={handleShowMore}
            >
              {!hasHiddenLoaded && isLoadingMore ? 'Loading…' : 'Show more'}
            </button>
          )}
          {canShowLess && (
            <button
              type="button"
              className="tag-browser-toggle"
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
