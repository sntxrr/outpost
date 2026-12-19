/*
 * Recently deleted: the notes deleted from the Notes folder, still in Drive's
 * Trash. Restore puts one back in its folder; Delete permanently asks first.
 */
import { useInfiniteQuery, useMutation, useQueryClient, type InfiniteData, type QueryKey } from '@tanstack/react-query';
import { Folder, RotateCcw, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { apiClient } from '../api/client';
import { APIError, checkResponse, requireData } from '../api/result';
import type { components } from '../api/schema';
import { ConfirmDialog } from '../components/ui/confirm-dialog';
import { ContextMenu, defineContextMenuActions } from '../components/ui/context-menu';
import { IconButton } from '../components/ui/icon-button';
import { ListEnd } from '../components/ui/list-end';
import { showToast } from '../components/ui/toast';
import { isIndexing } from '../drive/listing';
import { isMarkdownFile } from './api';

type TrashListing = components['schemas']['TrashListing'];
type TrashItem = components['schemas']['TrashItem'];

const day = 24 * 60 * 60 * 1000;
/** Pages loaded up front before scrolling loads the rest: 2,000 entries. */
const autoPages = 10;

/** Days until Trash removes it for good, as Trash counts them: from its expiry, which the server stores. */
function daysLeft(expiresAt: string, now: number) {
  return Math.max(0, Math.ceil((new Date(expiresAt).valueOf() - now) / day));
}

export function deletedNotesKey(userID: string) {
  return ['notes', userID, 'deleted'] as const;
}

/** Notes and note folders, without attachments that were deleted alongside them. */
function isNoteEntry(item: TrashItem) {
  return item.kind === 'folder' || isMarkdownFile(item.original_path);
}

function displayName(item: TrashItem) {
  const name = item.original_path.slice(item.original_path.lastIndexOf('/') + 1);
  return item.kind === 'file' ? name.replace(/\.md$/i, '') : name;
}

/** The folder it was in, as Notes shows it: "Notes" for the top, else the folder's own name. */
function fromFolder(path: string) {
  const parent = path.slice(0, path.lastIndexOf('/'));
  return parent.slice(parent.lastIndexOf('/') + 1);
}

export function useDeletedNotes(userID: string, notesPath: string | undefined) {
  return useInfiniteQuery<TrashListing, Error, InfiniteData<TrashListing>, QueryKey, string | undefined>({
    queryKey: [...deletedNotesKey(userID), notesPath],
    enabled: Boolean(notesPath),
    initialPageParam: undefined,
    retry: (failureCount, error) => !isIndexing(error) && failureCount < 1,
    getNextPageParam: (page) => page.next_cursor ?? undefined,
    queryFn: async ({ signal, pageParam }) => requireData(await apiClient.GET('/api/v1/drive/trash', {
      signal, params: { query: { under: notesPath, cursor: pageParam, limit: 200 } },
    })),
  });
}

export interface DeletedMenuTarget {
  item: TrashItem;
  name: string;
  restore: () => void;
  purge: () => void;
  disabled: boolean;
}

export const deletedMenuActions = defineContextMenuActions<DeletedMenuTarget>([
  {
    id: 'restore',
    label: 'Restore',
    scope: 'single',
    disabled: ({ target }) => target.disabled,
    onSelect: ({ target }) => target.restore(),
  },
  {
    id: 'delete-permanently',
    label: 'Delete permanently',
    scope: 'single',
    tone: 'danger',
    separatorBefore: true,
    disabled: ({ target }) => target.disabled,
    onSelect: ({ target }) => target.purge(),
  },
]);

export function RecentlyDeletedList({ userID, notesPath, canDelete, onRestored }: {
  userID: string;
  notesPath: string | undefined;
  canDelete: boolean;
  /** Opens a restored note. */
  onRestored: (id: string) => void;
}) {
  const queryClient = useQueryClient();
  const query = useDeletedNotes(userID, notesPath);
  const retention = query.data?.pages[0]?.retention_days ?? 30;
  // The API lists the soonest to expire first, so the newest deletion is on
  // the last page. Load every page (up to a cap) and put the newest on top.
  const pages = query.data?.pages.length ?? 0;
  const { hasNextPage, isFetching, isError, isFetchNextPageError, fetchNextPage } = query;
  useEffect(() => {
    if (hasNextPage && !isFetching && !isError && !isFetchNextPageError && pages < autoPages) void fetchNextPage();
  }, [hasNextPage, isFetching, isError, isFetchNextPageError, pages, fetchNextPage]);
  const loadingAll = Boolean(hasNextPage) && pages < autoPages && !isError && !isFetchNextPageError;
  const items = (query.data?.pages.flatMap((page) => page.items ?? []) ?? []).filter(isNoteEntry)
    .sort((a, b) => b.expires_at.localeCompare(a.expires_at));
  const [purging, setPurging] = useState<TrashItem>();
  const now = Date.now();

  const refresh = () => Promise.all([
    queryClient.invalidateQueries({ queryKey: ['notes', userID] }),
    queryClient.invalidateQueries({ queryKey: ['drive', userID] }),
  ]);

  const restore = useMutation({
    mutationFn: async (item: TrashItem) => requireData(await apiClient.POST('/api/v1/drive/trash/{id}/restore', {
      params: { path: { id: item.id } },
    })),
    onSuccess: (result, item) => {
      void refresh();
      if ('job_id' in result) {
        showToast({ message: 'Restore queued in Activity & Uploads.' });
        return;
      }
      const name = displayName(item);
      const folder = fromFolder(result.path);
      showToast({
        message: `Restored “${name}” to ${folder}`,
        action: item.kind === 'file' ? { label: 'Open', run: () => onRestored(result.item.id) } : undefined,
      });
    },
    onError: (error, item) => showToast({
      message: `Could not restore “${displayName(item)}”.`,
      detail: error instanceof APIError ? error.message : undefined, tone: 'error',
    }),
  });

  const purge = useMutation({
    mutationFn: async (item: TrashItem) => {
      const result = await apiClient.DELETE('/api/v1/drive/trash/{id}', { params: { path: { id: item.id } } });
      checkResponse(result);
      return result.response.status === 202;
    },
    onSuccess: (queued, item) => {
      setPurging(undefined);
      void refresh();
      showToast({ message: queued ? 'Deletion queued in Activity & Uploads.' : `Deleted “${displayName(item)}” permanently` });
    },
  });

  if (query.isPending || (loadingAll && items.length === 0)) return <p className="notes-list-status">Loading recently deleted notes…</p>;
  if (isIndexing(query.error) && !query.data) return <p className="notes-list-status">Indexing notes…</p>;
  if (query.isError && !query.data) return (
    <button type="button" className="secondary-button" onClick={() => void query.refetch()}>Reload recently deleted notes</button>
  );

  return (
    <>
      <p className="notes-deleted-hint">Deleted notes stay here for {retention} days, then are removed for good.</p>
      {items.length === 0 && !query.hasNextPage ? <p className="notes-list-status">No recently deleted notes</p> : items.length > 0 && (
        <ContextMenu<DeletedMenuTarget>
          triggerClassName="notes-list-context"
          actions={deletedMenuActions}
          markTarget
          label={(state) => (state ? `Actions for ${state.target.name}` : 'Recently deleted actions')}
          resolveTarget={(event) => {
            if (!canDelete) return null;
            const target = event.target;
            const el = target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
            const row = el?.closest<HTMLElement>('[data-trash-id]') ?? null;
            const id = row?.dataset.trashId;
            if (!row || !id) return null;
            const item = items.find((entry) => entry.id === id);
            if (!item) return null;
            const name = displayName(item);
            return {
              id,
              element: row,
              target: {
                item,
                name,
                disabled: restore.isPending || purge.isPending,
                restore: () => restore.mutate(item),
                purge: () => { purge.reset(); setPurging(item); },
              },
            };
          }}
        >
          <ul className="notes-list notes-deleted-list" data-testid="notes-deleted-list">
            {items.map((item) => {
              const name = displayName(item);
              const left = daysLeft(item.expires_at, now);
              return (
                <li key={item.id} className="notes-list-row notes-deleted-row" data-trash-id={item.id}>
                  <div className="notes-deleted-copy">
                    <span className="notes-list-title" id={`deleted-${item.id}`}>
                      {item.kind === 'folder' && <Folder size={14} aria-hidden="true" />}
                      <bdi>{name}</bdi>
                    </span>
                    <span className="notes-list-meta">
                      <span className="notes-list-time">{left === 0 ? 'Removed today' : left === 1 ? '1 day left' : `${left} days left`}</span>
                      <span className="notes-deleted-from">from <bdi>{fromFolder(item.original_path)}</bdi></span>
                    </span>
                  </div>
                  {canDelete && <div className="notes-deleted-actions">
                    <IconButton icon={RotateCcw} label="Restore" aria-label={`Restore ${name}`}
                      disabled={restore.isPending} onClick={() => restore.mutate(item)} />
                    <IconButton icon={Trash2} label="Delete permanently" aria-label={`Delete ${name} permanently`} tone="danger"
                      disabled={purge.isPending} onClick={() => { purge.reset(); setPurging(item); }} />
                  </div>}
                </li>
              );
            })}
          </ul>
        </ContextMenu>
      )}
      {loadingAll ? (
        <div className="list-end" data-testid="notes-deleted-list-end">
          <span role="status">Loading more deleted notes…</span>
        </div>
      ) : (
        <ListEnd
          list={query}
          loading="Loading more deleted notes…"
          error="Could not load more deleted notes."
          end={pages > 1 ? 'No more deleted notes' : undefined}
          testID="notes-deleted-list-end"
        />
      )}
      {purging && <ConfirmDialog title={`Delete “${displayName(purging)}” permanently?`} confirmLabel="Delete permanently" destructive
        message={purging.kind === 'folder' ? 'The folder and everything in it, attachments too, are removed for good. This can’t be undone.'
          : 'The note is removed for good. This can’t be undone.'}
        onConfirm={() => purge.mutate(purging)} pending={purge.isPending}
        error={purge.error ? purge.error instanceof APIError ? purge.error.message : 'Could not delete it.' : undefined}
        close={() => setPurging(undefined)} />}
    </>
  );
}
