import { useInfiniteQuery } from '@tanstack/react-query';
import { useLocation, useRouter } from '@tanstack/react-router';
import { Download, File, Folder } from 'lucide-react';
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { caseFold } from 'unicode-case-folding';
import type { components } from '../api/schema';
import { apiClient } from '../api/client';
import { APIError, requireData } from '../api/result';
import { Standalone } from '../account/standalone';
import { LazyBoundary } from '../components/ui/lazy-boundary';
import { ListEnd } from '../components/ui/list-end';
import { formatSize } from '../lib/format-size';
import { readOverlayHistoryStack } from '../lib/overlay-history';
import type { PreviewItem } from '../preview/file-previewer';
import { PreviewDownloadButton, PreviewModifiedTime } from '../preview/preview-helpers';
import { parentFolder, shareAPIURL, sharePageURL } from './paths';
import {
  createFolderShareSource,
  LazyFilePreviewer,
  LazySharedMarkdown,
  PUBLIC_SHARE_QUERY_OPTIONS,
} from './preview-source';

type FolderShareProps = {
  token: string;
  share: components['schemas']['PublicShare'];
  refresh: () => Promise<unknown>;
};

type SharedFolderPage = components['schemas']['PageSharedEntry'];

export function PublicFolderShare(props: FolderShareProps) {
  const searchStr = useLocation({ select: (location) => location.searchStr });
  const search = new URLSearchParams(searchStr);
  const file = search.get('file') || undefined;
  const relative = file ? parentFolder(file) : (search.get('folder') ?? '');
  return <PublicFolderListing {...props} key={relative} relative={relative} initialFile={file} />;
}

function ShareBreadcrumbs({ token, root, relative, inPreviewer = false, onSelectFolder }: {
  token: string;
  root: string;
  relative: string;
  inPreviewer?: boolean;
  onSelectFolder?: (targetRelative: string) => boolean;
}) {
  const parts = relative ? relative.split('/') : [];
  const crumbs = [
    { name: root, target: '', href: sharePageURL(token) },
    ...parts.map((name, index) => {
      const target = parts.slice(0, index + 1).join('/');
      return { name, target, href: sharePageURL(token, target) };
    }),
  ];
  return (
    <nav className="public-share-breadcrumbs" aria-label="Shared folder path">
      <ol>
        {crumbs.map(({ name, target, href }, index) => (
          <li key={target || '__root__'}>
            <a
              href={href}
              aria-current={!inPreviewer && index === crumbs.length - 1 ? 'page' : undefined}
              onClick={(event) => {
                if (
                  !onSelectFolder ||
                  event.defaultPrevented ||
                  event.button !== 0 ||
                  event.metaKey ||
                  event.ctrlKey ||
                  event.shiftKey ||
                  event.altKey
                ) {
                  return;
                }
                if (onSelectFolder(target)) {
                  event.preventDefault();
                }
              }}
            >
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

function PublicFolderListing({
  token,
  share,
  refresh,
  relative,
  initialFile,
}: FolderShareProps & { relative: string; initialFile?: string }) {
  const router = useRouter();
  const [filter, setFilter] = useState('');
  const [notice, setNotice] = useState('');
  const [previewPath, setPreviewPath] = useState<string | undefined>(initialFile);
  const pendingStripFileRef = useRef(false);
  const prevInitialFileRef = useRef(initialFile);

  useEffect(() => {
    if (initialFile && initialFile !== prevInitialFileRef.current) {
      pendingStripFileRef.current = false;
      setPreviewPath(initialFile);
    }
    prevInitialFileRef.current = initialFile;
  }, [initialFile]);

  const listing = useInfiniteQuery({
    ...PUBLIC_SHARE_QUERY_OPTIONS,
    retry: false,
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

  const previewSource = useMemo(
    () => createFolderShareSource(token, refresh),
    [token, refresh],
  );

  const previewableFiles = useMemo<PreviewItem[]>(
    () =>
      items
        .filter((item) => item.kind === 'file')
        .map((item) => ({
          id: item.path,
          name: item.name,
          size_bytes: item.size_bytes,
          path: item.path,
        })),
    [items],
  );

  const activeFile = useMemo<PreviewItem | undefined>(() => {
    if (!previewPath) return undefined;
    const matched = previewableFiles.find((item) => item.id === previewPath);
    if (matched) return matched;
    const loadedMatch = loadedItems.find((item) => item.kind === 'file' && item.path === previewPath);
    if (loadedMatch) {
      return {
        id: loadedMatch.path,
        name: loadedMatch.name,
        size_bytes: loadedMatch.size_bytes,
        path: loadedMatch.path,
      };
    }
    return {
      id: previewPath,
      name: previewPath.split('/').at(-1) || previewPath,
      size_bytes: 0,
      path: previewPath,
    };
  }, [previewPath, previewableFiles, loadedItems]);

  const lightboxItems = useMemo<PreviewItem[]>(() => {
    if (!activeFile) return previewableFiles;
    return previewableFiles.some((item) => item.id === activeFile.id)
      ? previewableFiles
      : [activeFile, ...previewableFiles];
  }, [activeFile, previewableFiles]);

  // After closing a deep-linked ?file= preview, wait until any phone overlay
  // history entry has popped before stripping ?file= from the base entry so
  // pressing Back afterward leaves the share instead of reopening the file.
  useEffect(() => {
    if (activeFile || !pendingStripFileRef.current) return;
    const stripIfSettled = () => {
      if (!pendingStripFileRef.current) return true;
      if (readOverlayHistoryStack(router.history.location.state).length > 0) return false;
      pendingStripFileRef.current = false;
      if (new URLSearchParams(window.location.search).has('file')) {
        router.history.replace(sharePageURL(token, relative));
      }
      return true;
    };
    if (stripIfSettled()) return;
    const unsubscribe = router.history.subscribe(() => {
      if (stripIfSettled()) unsubscribe();
    });
    return unsubscribe;
  }, [activeFile, router, token, relative]);

  const openPreview = useCallback((path: string) => {
    pendingStripFileRef.current = false;
    setNotice('');
    setPreviewPath(path);
  }, []);

  const closePreview = useCallback(() => {
    const closedPath = previewPath;
    if (new URLSearchParams(window.location.search).has('file')) {
      pendingStripFileRef.current = true;
    }
    setPreviewPath(undefined);
    if (closedPath) {
      requestAnimationFrame(() => {
        if (document.activeElement?.closest('dialog[open], [role="dialog"]')) return;
        const link = Array.from(document.querySelectorAll<HTMLAnchorElement>('a[data-share-entry-path]'))
          .find((el) => el.dataset.shareEntryPath === closedPath);
        link?.focus();
      });
    }
  }, [previewPath]);

  const handlePreviewLoadError = useCallback(() => {
    setNotice('Could not load the file preview. Reload the page or download the file directly.');
    closePreview();
  }, [closePreview]);

  return (
    <>
      <Standalone title={name} wide>
        <div className="public-share-card" data-testid="public-share-folder-view">
          <ShareBreadcrumbs token={token} root={share.name} relative={relative} />
          <div className="public-share-folder-tools">
            <search>
              <label className="account-field">
                Filter by filename
                <input type="search" value={filter} maxLength={255} onChange={(event) => setFilter(event.target.value)} />
              </label>
            </search>
            <PreviewDownloadButton
              href={shareAPIURL(token, 'archive', relative)}
              label="Download ZIP"
              setNotice={setNotice}
            />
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
                  <a
                    href={sharePageURL(token, item.path, item.kind)}
                    data-share-entry-path={item.kind === 'file' ? item.path : undefined}
                    onClick={item.kind === 'file' ? (event) => {
                      if (
                        event.defaultPrevented ||
                        event.button !== 0 ||
                        event.metaKey ||
                        event.ctrlKey ||
                        event.shiftKey ||
                        event.altKey
                      ) {
                        return;
                      }
                      event.preventDefault();
                      openPreview(item.path);
                    } : undefined}
                  >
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

      {activeFile && (
        <LazyBoundary
          label="File preview"
          resetKey={activeFile.id}
          fallback={(
            <div className="public-share-loading-overlay" role="status">
              Loading preview…
            </div>
          )}
          onError={handlePreviewLoadError}
        >
          <LazyFilePreviewer
            mode="modal"
            testID="public-share-lightbox"
            items={lightboxItems}
            active={activeFile}
            source={previewSource}
            onSelect={setPreviewPath}
            close={closePreview}
            renderHeaderLeading={({ item }) => (
              <ShareBreadcrumbs
                token={token}
                root={share.name}
                relative={parentFolder(item.path ?? item.id)}
                inPreviewer
                onSelectFolder={(targetRelative) => {
                  if (targetRelative === relative) {
                    closePreview();
                    return true;
                  }
                  return false;
                }}
              />
            )}
            renderMarkdown={({ text, item }) => (
              <Suspense fallback={<p className="drive-lightbox-status" role="status">Loading Markdown preview…</p>}>
                <LazySharedMarkdown source={text} folder={{ token, relative: item.path ?? item.id }} />
              </Suspense>
            )}
            renderFooterTrailing={() => (
              <>
                <span>Shared via {share.instance_name}</span>
                {share.expires_at && (
                  <span>Expires <PreviewModifiedTime value={share.expires_at} /></span>
                )}
              </>
            )}
          />
        </LazyBoundary>
      )}
    </>
  );
}
