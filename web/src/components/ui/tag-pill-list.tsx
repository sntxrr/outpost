import { useMemo, type MouseEvent } from 'react';
import './tag-pill-list.css';

export interface TagPillListProps {
  tags?: readonly string[] | null;
  /** Maximum visible pills before collapsing remaining tags into a `+N` badge. */
  maxVisible?: number;
  /** Optional click handler; when provided, pills render as interactive buttons. */
  onTagClick?: (tag: string, event: MouseEvent<HTMLButtonElement>) => void;
  className?: string;
  /** Accessible label for the tag list container. */
  label?: string;
  testID?: string;
  pillTestIDPrefix?: string;
}

/**
 * Compact `.tag-pill` badge strip with configurable `maxVisible` + `+N` overflow.
 * Shared across Drive rows/cards, Drive search results, and Unified Search hits.
 */
export function TagPillList({
  tags,
  maxVisible = 3,
  onTagClick,
  className,
  label = 'Tags',
  testID,
  pillTestIDPrefix,
}: TagPillListProps) {
  const uniqueTags = useMemo(() => {
    if (!tags || tags.length === 0) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const raw of tags) {
      const cleaned = raw.trim().replace(/^#/, '');
      if (!cleaned || seen.has(cleaned)) continue;
      seen.add(cleaned);
      out.push(cleaned);
    }
    return out;
  }, [tags]);

  if (uniqueTags.length === 0) return null;

  const limit = Math.max(0, maxVisible);
  const visible = uniqueTags.slice(0, limit);
  const hidden = uniqueTags.slice(limit);

  return (
    <span
      className={className ? `tag-pill-list ${className}` : 'tag-pill-list'}
      role="group"
      aria-label={label}
      data-testid={testID}
    >
      {visible.map((tag) =>
        onTagClick ? (
          <button
            key={tag}
            type="button"
            className="tag-pill tag-pill-list-item"
            data-size="compact"
            data-interactive=""
            data-testid={pillTestIDPrefix ? `${pillTestIDPrefix}${tag}` : undefined}
            title={`#${tag}`}
            onClick={(event) => {
              event.stopPropagation();
              onTagClick(tag, event);
            }}
          >
            <bdi className="tag-pill-list-label">#{tag}</bdi>
          </button>
        ) : (
          <span
            key={tag}
            className="tag-pill tag-pill-list-item"
            data-size="compact"
            data-testid={pillTestIDPrefix ? `${pillTestIDPrefix}${tag}` : undefined}
            title={`#${tag}`}
          >
            <bdi className="tag-pill-list-label">#{tag}</bdi>
          </span>
        ),
      )}
      {hidden.length > 0 && (
        <span
          className="tag-pill tag-pill-list-overflow"
          role="note"
          data-size="compact"
          data-testid={testID ? `${testID}-overflow` : undefined}
          title={hidden.map((tag) => `#${tag}`).join(', ')}
          aria-label={`${hidden.length} more ${hidden.length === 1 ? 'tag' : 'tags'}: ${hidden.map((tag) => `#${tag}`).join(', ')}`}
        >
          +{hidden.length}
        </span>
      )}
    </span>
  );
}
