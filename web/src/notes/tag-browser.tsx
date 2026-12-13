import { useMemo, useState } from 'react';
import {
  INITIAL_VISIBLE_TAGS,
  TagBrowser as SharedTagBrowser,
} from '../components/ui/tag-browser';
import { isIndexing } from '../drive/listing';
import { useNoteTags } from './api';
import { MAX_NOTE_SEARCH_TAGS } from './search-query';

export { INITIAL_VISIBLE_TAGS };

export function TagBrowser({ userID, selected, onToggle }: {
  userID: string;
  selected: readonly string[];
  onToggle: (path: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const tags = useNoteTags(userID, open || selected.length > 0, { sort: 'count' });
  const items = useMemo(
    () => tags.data?.pages.flatMap((page) => page.items ?? []),
    [tags.data],
  );
  const indexing = isIndexing(tags.error);

  return (
    <SharedTagBrowser
      className="notes-tag-browser"
      testID="notes-tag-browser"
      pillsTestID="notes-tag-pills"
      groupLabel="Filter notes by tag"
      tags={items}
      selected={selected}
      maxSelected={MAX_NOTE_SEARCH_TAGS}
      isLoading={tags.isPending}
      statusMessage={indexing ? 'Indexing notes…' : undefined}
      isError={tags.isError && !indexing}
      onRetry={() => void tags.refetch()}
      hasMore={Boolean(tags.hasNextPage)}
      isLoadingMore={tags.isFetchingNextPage}
      isLoadMoreError={tags.isFetchNextPageError}
      onLoadMore={() => void tags.fetchNextPage()}
      onOpenChange={setOpen}
      onToggle={onToggle}
    />
  );
}
