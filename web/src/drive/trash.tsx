import { useInfiniteQuery, useQueryClient, type InfiniteData, type QueryKey } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { File, Folder } from 'lucide-react';
import { useRef, useState, type RefObject } from 'react';
import { apiClient } from '../api/client';
import { APIError, checkResponse, requireData } from '../api/result';
import type { components } from '../api/schema';
import { requireDriveData } from '../realtime/drive-seq';
import { Dialog } from '../components/ui/dialog';
import { ListEnd } from '../components/ui/list-end';
import { formatDateTime, useDateTimePreferences } from '../lib/date-time';
import { isIndexing } from './listing';
import { formatSize } from './views';

type TrashListing = components['schemas']['TrashListing'];
type TrashItem = components['schemas']['TrashItem'];
type RestoreResult = components['schemas']['RestoreResult'];
type PurgeAction = { kind: 'item'; item: TrashItem } | { kind: 'all' };

const day = 24 * 60 * 60 * 1000;
const dayFormat = new Intl.NumberFormat(undefined, { style: 'unit', unit: 'day', unitDisplay: 'long' });

function timeRemaining(expires: Date) {
  const remaining = expires.valueOf() - Date.now();
  if (remaining <= 0) return 'Expired';
  if (remaining < day) return 'Less than a day';
  return dayFormat.format(Math.ceil(remaining / day));
}

export function DriveTrash({ userID, title, readOnly = false, compact = false }: {
  userID: string; title: RefObject<HTMLHeadingElement | null>; readOnly?: boolean; compact?: boolean;
}) {
  const dateTimePrefs = useDateTimePreferences(userID);
  const queryClient = useQueryClient();
  const query = useInfiniteQuery<TrashListing, Error, InfiniteData<TrashListing>, QueryKey, string | undefined>({
    queryKey: ['drive', userID, 'trash'],
    initialPageParam: undefined,
    enabled: !readOnly,
    retry: (failureCount, error) => !isIndexing(error) && failureCount < 1,
    refetchInterval: (query) => isIndexing(query.state.error) ? 1000 : 60_000,
    getNextPageParam: (page) => page.next_cursor ?? undefined,
    queryFn: async ({ client, queryKey, signal, pageParam }) => requireDriveData(
      await apiClient.GET('/api/v1/drive/trash', {
        signal,
        params: { query: { cursor: pageParam } },
      }),
      { client, queryKey, isNextPage: pageParam !== undefined, signal },
    ),
  });
  const items = query.data?.pages.flatMap((page) => page.items ?? []) ?? [];
  const retention = query.data?.pages[0]?.retention_days;
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [restored, setRestored] = useState<RestoreResult>();
  const [purgeAction, setPurgeAction] = useState<PurgeAction>();

  if (readOnly) {
    return (
      <section className="work-surface drive-browser" aria-labelledby="drive-trash-title">
        <h2 id="drive-trash-title" ref={title} tabIndex={-1}>Trash</h2>
        <p role="status">Trash is not available because this Workspace uses read-only storage.</p>
        <Link className="drive-back" to="/drive">Back to Drive</Link>
      </section>
    );
  }

  const refresh = () => queryClient.invalidateQueries({ queryKey: ['drive', userID] });

  async function restore(item: TrashItem) {
    setBusy(true);
    setNotice('');
    setError('');
    setRestored(undefined);
    try {
      const result = requireData(await apiClient.POST('/api/v1/drive/trash/{id}/restore', { params: { path: { id: item.id } } }));
      if ('job_id' in result) setNotice('Restore queued in Activity & Uploads.');
      else setRestored(result);
      title.current?.focus();
    } catch (reason) {
      setError(reason instanceof APIError ? reason.message : 'Could not restore the item.');
    } finally {
      await refresh();
      setBusy(false);
    }
  }

  async function purge(action: PurgeAction) {
    const result = action.kind === 'all'
      ? await apiClient.DELETE('/api/v1/drive/trash')
      : await apiClient.DELETE('/api/v1/drive/trash/{id}', { params: { path: { id: action.item.id } } });
    checkResponse(result);
    setRestored(undefined);
    setNotice(result.response.status === 202
      ? 'Deletion queued in Activity & Uploads.'
      : action.kind === 'all' ? 'Trash emptied.' : 'Item permanently deleted.');
    await refresh();
  }

  return (
    <>
      {retention !== undefined && <p>Items in Trash are automatically deleted after {dayFormat.format(retention)}.</p>}
      {items.length > 0 && (
        <div className="drive-actions">
          <button type="button" className="secondary-button" disabled={busy}
            onClick={() => setPurgeAction({ kind: 'all' })}>Empty Trash</button>
        </div>
      )}
      <p className="drive-notice" role="status">{restored ? <>Restored to <bdi>{restored.path}</bdi>.{' '}
        <Link className="drive-back" to="/drive" search={{ folder: restored.item.kind === 'folder' ? restored.item.id : restored.item.parent_id }}>
          {restored.item.kind === 'folder' ? 'Open restored folder' : 'Open containing folder'}
        </Link></> : notice}</p>
      {error && <p className="drive-error" role="alert">{error}</p>}
      {(query.isPending || isIndexing(query.error)) && <p role="status">Loading Trash…</p>}
      {query.isError && !isIndexing(query.error) && !query.data && <>
        <p role="status">Could not load Trash.</p>
        <button type="button" className="secondary-button" onClick={() => void query.refetch()}>Try again</button>
      </>}
      {query.isSuccess && items.length === 0 && !query.hasNextPage && <p>Trash is empty.</p>}
      {items.length > 0 && (
        <div className="drive-table-scroll" tabIndex={0} role="region" aria-label="Trashed items">
          {compact ? (
            <table className="drive-table drive-trash-table" data-compact="" aria-label="Trashed items">
              <thead className="drive-compact-head">
                <tr><th scope="col">Trashed item</th></tr>
              </thead>
              <tbody>
                {items.map((item) => {
                  const Icon = item.kind === 'folder' ? Folder : File;
                  const expires = new Date(item.expires_at);
                  return (
                    <tr key={item.id}>
                      <td className="drive-trash-compact-cell">
                        <span className="drive-item-name">
                          <Icon size={16} aria-label={item.kind} />
                          <bdi>{item.original_path}</bdi>
                        </span>
                        <span className="drive-row-meta">
                          {formatSize(item.size_bytes)} ·{' '}
                          <time dateTime={item.expires_at} title={formatDateTime(item.expires_at, dateTimePrefs, { style: 'medium' }) || item.expires_at}>{timeRemaining(expires)}</time>
                        </span>
                        <div className="drive-trash-actions">
                          <button type="button" className="secondary-button" disabled={busy}
                            onClick={() => void restore(item)}>Restore</button>
                          <button type="button" className="secondary-button" disabled={busy}
                            onClick={() => setPurgeAction({ kind: 'item', item })}>Delete permanently</button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          ) : (
            <table className="drive-table drive-trash-table" aria-label="Trashed items">
              <thead>
                <tr><th scope="col">Original path</th><th scope="col">Size</th><th scope="col">Time remaining</th><th scope="col">Actions</th></tr>
              </thead>
              <tbody>
                {items.map((item) => {
                  const Icon = item.kind === 'folder' ? Folder : File;
                  const expires = new Date(item.expires_at);
                  return (
                    <tr key={item.id}>
                      <th scope="row"><span className="drive-item-name"><Icon size={16} aria-label={item.kind} /><bdi>{item.original_path}</bdi></span></th>
                      <td>{formatSize(item.size_bytes)}</td>
                      <td><time dateTime={item.expires_at} title={formatDateTime(item.expires_at, dateTimePrefs, { style: 'medium' }) || item.expires_at}>{timeRemaining(expires)}</time></td>
                      <td><div className="drive-trash-actions">
                        <button type="button" className="secondary-button" disabled={busy}
                          onClick={() => void restore(item)}>Restore</button>
                        <button type="button" className="secondary-button" disabled={busy}
                          onClick={() => setPurgeAction({ kind: 'item', item })}>Delete permanently</button>
                      </div></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      )}
      {query.data && (
        <ListEnd
          list={query}
          loading="Loading more trashed items…"
          error="Could not load more trashed items."
          end={query.data.pages.length > 1 ? 'No more trashed items' : undefined}
          testID="drive-trash-list-end"
        />
      )}
      {purgeAction && <TrashConfirmation action={purgeAction} close={() => setPurgeAction(undefined)}
        purge={purge} refresh={refresh} finalFocus={title} />}
    </>
  );
}

function TrashConfirmation({ action, close, purge, refresh, finalFocus }: {
  action: PurgeAction;
  close: () => void;
  purge: (action: PurgeAction) => Promise<void>;
  refresh: () => Promise<void>;
  finalFocus: RefObject<HTMLElement | null>;
}) {
  const cancel = useRef<HTMLButtonElement>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const label = action.kind === 'all' ? 'Empty Trash' : 'Delete permanently';

  async function confirm() {
    setPending(true);
    setError('');
    try {
      await purge(action);
      close();
    } catch (reason) {
      await refresh();
      setError(reason instanceof APIError ? reason.message : 'Could not complete the deletion.');
      setPending(false);
    }
  }

  return (
    <Dialog title={label + '?'} testID="drive-trash-confirm" variant="account" initialFocus={cancel}
      finalFocus={finalFocus}
      dirty={pending}
      close={() => {
        if (pending) return false;
        close();
      }}>
      <p>{action.kind === 'all' ? 'Permanently delete everything in Trash?' : <>Permanently delete <bdi>{action.item.original_path}</bdi>?</>}
        {' '}This cannot be undone.</p>
      {error && <p className="drive-error" role="alert">{error}</p>}
      <div className="account-actions">
        <button ref={cancel} type="button" className="secondary-button" disabled={pending} onClick={close}>Cancel</button>
        <button type="button" className="primary-button" disabled={pending} onClick={() => void confirm()}>{label}</button>
      </div>
    </Dialog>
  );
}
