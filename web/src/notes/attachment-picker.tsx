import { useInfiniteQuery, type InfiniteData, type QueryKey } from '@tanstack/react-query';
import { Image } from 'lucide-react';
import { useRef, useState } from 'react';
import { Dialog } from '../components/ui/dialog';
import { ListEnd } from '../components/ui/list-end';
import { searchAttachmentImages } from './attachment-api';

type Images = Awaited<ReturnType<typeof searchAttachmentImages>>;

export function AttachmentPicker({ userID, initialQuery, error, pending, close, pick }: {
  userID: string;
  initialQuery: string;
  error: string;
  pending: boolean;
  close: () => void;
  pick: (id: string) => void;
}) {
  const [value, setValue] = useState(initialQuery);
  const input = useRef<HTMLInputElement>(null);
  const images = useInfiniteQuery<Images, Error, InfiniteData<Images>, QueryKey, string | undefined>({
    queryKey: ['drive', userID, 'search', 'attachment-picker', value.trim()],
    initialPageParam: undefined,
    getNextPageParam: (page) => page.next_cursor ?? undefined,
    queryFn: ({ client, queryKey, signal, pageParam }) => searchAttachmentImages(
      value,
      signal,
      pageParam,
      { client, queryKey, isNextPage: pageParam !== undefined },
    ),
  });
  const results = images.data?.pages.flatMap((page) => (page.items ?? []).filter((item) => item !== null)) ?? [];
  const showResults = results.length > 0 || images.hasNextPage || images.isFetchingNextPage || images.isFetchNextPageError;
  const list = {
    hasNextPage: images.hasNextPage,
    isFetching: pending || images.isFetching,
    isFetchingNextPage: images.isFetchingNextPage,
    isFetchNextPageError: images.isFetchNextPageError,
    fetchNextPage: images.fetchNextPage,
  };
  return (
    <Dialog title="Embed Drive image" testID="notes-image-picker" variant="account"
      dirty={pending ? true : undefined}
      initialFocus={input} close={() => { if (pending) return false; close(); }}>
      <label className="field">Find a Drive image
        <input ref={input} name="image" type="search" value={value} maxLength={120}
          onChange={(event) => setValue(event.currentTarget.value)} />
      </label>
      {images.isPending && <p role="status">Searching Drive…</p>}
      {images.isError && !images.data && <button type="button" className="secondary-button" onClick={() => void images.refetch()}>Retry search</button>}
      {images.isSuccess && !results.length && !images.hasNextPage && <p role="status">No matching Drive images.</p>}
      {showResults && (
        <div>
          {results.length > 0 && (
            <ul className="drive-picker-folders" aria-label="Drive images">
              {results.map((item) => (
                <li key={item.id}>
                  <button type="button" className="drive-picker-folder" disabled={pending} onClick={() => pick(item.id)}>
                    <Image size={16} aria-hidden="true" /><bdi>{item.path}</bdi>
                  </button>
                </li>
              ))}
            </ul>
          )}
          <ListEnd
            list={list}
            loading="Loading more images…"
            error="Could not load more images."
            end={(images.data?.pages.length ?? 0) > 1 ? 'No more images' : undefined}
            scrollMargin="160px"
            compact
            testID="notes-image-picker-list-end"
          />
        </div>
      )}
      {error && <p className="drive-error" role="alert">{error}</p>}
    </Dialog>
  );
}
