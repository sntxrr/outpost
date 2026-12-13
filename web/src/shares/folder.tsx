import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { Download, File, Folder } from 'lucide-react';
import { useCallback, useState } from 'react';
import { caseFold } from 'unicode-case-folding';
import type { components } from '../api/schema';
import { apiClient } from '../api/client';
import { APIError, requireData } from '../api/result';
import { Standalone } from '../account/standalone';
import { ListEnd } from '../components/ui/list-end';
import { DriveDownloadButton } from '../drive/download';
import { formatSize } from '../drive/format-size';
import { SharedFilePreview } from './file-preview';
import { parentFolder, shareAPIURL, sharePageURL } from './paths';

type FolderShareProps = {
  token: string;
  share: components['schemas']['PublicShare'];
  refresh: () => Promise<unknown>;
};

type SharedFolderPage = components['schemas']['PageSharedEntry'];

const publicQuery = {
  retry: false,
  gcTime: 0,
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
} as const;

export function PublicFolderShare(props: FolderShareProps) {
  const search = new URLSearchParams(window.location.search);
  const file = search.get('file');
  if (file) {
    return <PublicFolderFile {...props} relative={file} />;
  }
  const relative = search.get('folder') ?? '';
  return <PublicFolderListing {...props} key={relative} relative={relative} />;
}

function ShareBreadcrumbs({ token, root, relative, file }: {
  token: string; root: string; relative: string; file?: { name: string; path: string };
}) {
  const parts = relative ? relative.split('/') : [];
  const crumbs = [
    { name: root, href: sharePageURL(token) },
    ...parts.map((name, index) => ({
      name, href: sharePageURL(token, parts.slice(0, index + 1).join('/')),
    })),
  ];
  if (file) crumbs.push({ name: file.name, href: sharePageURL(token, file.path, 'file') });
  return (
    <nav className="public-share-breadcrumbs" aria-label="Shared folder path">
      <ol>
        {crumbs.map(({ name, href }, index) => (
          <li key={index}>
            <a href={href} aria-current={index === crumbs.length - 1 ? 'page' : undefined}>
              <bdi>{name}</bdi>
            </a>
          </li>
        ))}
      </ol>
    </nav>
  );
}

function ShareLoadError({ error, retry }: { error: Error; retry: () => void }) {
  return (
    <div role="alert" className="public-share-card">
      <p>{error instanceof APIError ? error.message : 'Could not load the shared item.'}</p>
      <button className="secondary-button" type="button" onClick={retry}>Try again</button>
    </div>
  );
}

function filenameKey(value: string) {
  return caseFold(value.normalize('NFC')).normalize('NFC');
}

function PublicFolderListing({ token, share, refresh, relative }: FolderShareProps & { relative: string }) {
  const [filter, setFilter] = useState('');
  const [notice, setNotice] = useState('');
  const listing = useInfiniteQuery({
    ...publicQuery,
    queryKey: ['public-share-directory', token, relative],
    initialPageParam: '',
    getNextPageParam: (page: SharedFolderPage) => page.next_cursor ?? undefined,
    queryFn: async ({ pageParam, signal }) => requireData(await apiClient.GET('/api/v1/public/shares/{token}/entries', {
      signal,
      params: {
        path: { token },
        query: { path: relative || undefined, cursor: pageParam || undefined },
      },
    })),
  });
  const filenameFilter = filenameKey(filter.trim());
  const loadedItems = listing.data?.pages.flatMap((page) => page.items ?? []) ?? [];
  const items = filenameFilter
    ? loadedItems.filter((item) => filenameKey(item.name).includes(filenameFilter))
    : loadedItems;
  const name = relative.split('/').at(-1) || share.name;
  const isAuthError = listing.isFetchNextPageError && listing.error instanceof APIError && listing.error.status === 401;
  const fetchNextPage = useCallback(() => {
    if (isAuthError) return refresh();
    return listing.fetchNextPage();
  }, [isAuthError, listing.fetchNextPage, refresh]);
  const listEndState = {
    hasNextPage: listing.hasNextPage,
    isFetching: listing.isFetching,
    isFetchingNextPage: listing.isFetchingNextPage,
    isFetchNextPageError: listing.isFetchNextPageError,
    fetchNextPage,
  };
  return (
    <Standalone title={name} wide>
      <div className="public-share-card">
        <ShareBreadcrumbs token={token} root={share.name} relative={relative} />
        <div className="public-share-folder-tools">
          <search>
            <label className="account-field">
              Filter by filename
              <input type="search" value={filter} maxLength={255} onChange={(event) => setFilter(event.target.value)} />
            </label>
          </search>
          <DriveDownloadButton href={shareAPIURL(token, 'archive', relative)} label="Download ZIP" setNotice={setNotice} />
        </div>
        {notice && <p role="alert">{notice}</p>}
        {listing.isPending && <p role="status">Loading files…</p>}
        {listing.isError && !listing.data && (
          <ShareLoadError error={listing.error} retry={() => {
            if (listing.error instanceof APIError && listing.error.status === 401) void refresh();
            else void listing.refetch();
          }} />
        )}
        {items.length > 0 && (
          <ul className="public-share-entries" role="list" aria-label="Shared folder contents">
            {items.map((item) => (
              <li key={item.path}>
                <a href={sharePageURL(token, item.path, item.kind)}>
                  {item.kind === 'folder' ? <Folder size={17} aria-hidden="true" /> : <File size={17} aria-hidden="true" />}
                  <bdi>{item.name}</bdi>
                </a>
                {item.kind === 'file' && (
                  <>
                    <span className="muted">{formatSize(item.size_bytes)}</span>
                    <a className="secondary-button" aria-label={`Download ${item.name}`}
                      href={shareAPIURL(token, 'download', item.path)} download={item.name} referrerPolicy="no-referrer">
                      <Download size={16} aria-hidden="true" />
                    </a>
                  </>
                )}
              </li>
            ))}
          </ul>
        )}
        {listing.data && items.length === 0 && (!listing.hasNextPage || Boolean(filenameFilter) || listing.isFetchNextPageError) && (
          <p role="status">
            {listing.hasNextPage
              ? filenameFilter
                ? listing.isFetchNextPageError
                  ? 'No filenames match in loaded entries.'
                  : 'No filenames match in loaded entries yet.'
                : 'No entries loaded yet.'
              : loadedItems.length > 0 ? 'No filenames match.' : 'This folder is empty.'}
          </p>
        )}
        {listing.data && (
          <ListEnd
            list={listEndState}
            loading="Loading more entries…"
            error={isAuthError ? 'Your share session expired.' : 'Could not load more entries.'}
            end={listing.data.pages.length > 1 ? 'No more entries' : undefined}
            testID="public-share-list-end"
          />
        )}
      </div>
    </Standalone>
  );
}

function PublicFolderFile({ token, share, refresh, relative }: FolderShareProps & { relative: string }) {
  const preview = useQuery({
    ...publicQuery,
    queryKey: ['public-share-preview', token, relative],
    queryFn: async ({ signal }) => requireData(await apiClient.GET('/api/v1/public/shares/{token}/metadata', {
      signal,
      params: { path: { token }, query: { path: relative } },
    })),
  });
  return (
    <Standalone title={preview.data?.name ?? 'Shared file'} wide>
      <div className="public-share-card">
        <ShareBreadcrumbs token={token} root={share.name} relative={parentFolder(relative)}
          file={preview.data ? { name: preview.data.name, path: relative } : undefined} />
        {preview.isPending && <p role="status">Loading preview…</p>}
        {preview.isError && (
          <ShareLoadError error={preview.error} retry={() => {
            if (preview.error instanceof APIError && preview.error.status === 401) void refresh();
            else void preview.refetch();
          }} />
        )}
        {preview.isSuccess && (
          <>
            <p className="public-share-meta">{formatSize(preview.data.size_bytes)} · {preview.data.media_type}</p>
            <section className="public-share-preview" aria-label="File preview">
              <SharedFilePreview key={relative + preview.data.etag} metadata={preview.data}
                contentURL={shareAPIURL(token, 'content', relative)} thumbnailURL={shareAPIURL(token, 'thumbnail', relative)}
                displayURL={shareAPIURL(token, 'preview', relative)} folderNote={{ token, relative }}
                reload={() => void preview.refetch()} />
            </section>
            <a className="primary-button share-download-button" href={shareAPIURL(token, 'download', relative)}
              download={preview.data.name} referrerPolicy="no-referrer">
              <Download size={16} aria-hidden="true" />Download file
            </a>
          </>
        )}
      </div>
    </Standalone>
  );
}
