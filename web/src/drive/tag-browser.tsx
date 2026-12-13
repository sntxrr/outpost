import { useMemo, useState } from 'react';
import {
  INITIAL_VISIBLE_TAGS,
  TagBrowser as SharedTagBrowser,
} from '../components/ui/tag-browser';
import { isIndexing } from './listing';
import { MAX_DRIVE_SEARCH_TAGS } from './search-query';
import { useDriveTags } from './tags';

export { INITIAL_VISIBLE_TAGS };

export function DriveTagBrowser({
  userID,
  selected,
  onToggle,
}: {
  userID: string;
  selected: readonly string[];
  onToggle: (path: string) => void;
}) {
  const [open, setOpen] = useState(selected.length > 0);
  const tags = useDriveTags(userID, open || selected.length > 0, { sort: 'count' });
  const items = useMemo(
    () => tags.data?.pages.flatMap((page) => page.items ?? []),
    [tags.data],
  );
  const indexing = isIndexing(tags.error);

  return (
    <SharedTagBrowser
      className="drive-tag-browser"
      testID="drive-tag-browser"
      pillsTestID="drive-tag-pills"
      pillTestIDPrefix="drive-side-tag-"
      groupLabel="Filter Drive by tag"
      defaultOpen={selected.length > 0}
      tags={items}
      selected={selected}
      maxSelected={MAX_DRIVE_SEARCH_TAGS}
      isLoading={tags.isPending}
      statusMessage={indexing ? 'Indexing Drive…' : undefined}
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
