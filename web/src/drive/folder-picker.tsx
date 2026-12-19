import { useInfiniteQuery, useQueryClient, type InfiniteData, type QueryKey } from '@tanstack/react-query';
import { ArrowLeft, ChevronRight, Folder, FolderPlus, HardDrive } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { apiClient } from '../api/client';
import { APIError, requireData } from '../api/result';
import { Dialog } from '../components/ui/dialog';
import { HighlightedTextView, type HighlightedText } from '../components/ui/highlighted-text';
import { ListEnd } from '../components/ui/list-end';
import { isIndexing, useListing, type Breadcrumb, type Item } from './listing';
import { searchDriveRequest, type SearchResults } from './search';
import { canTransferTo } from './transfer';
import { folderPath } from './views';
import './drive.css';

function errorMessage(reason: unknown) {
  return reason instanceof APIError || reason instanceof Error ? reason.message : 'That did not work. Try again.';
}

/**
 * Browses the Workspace's Drive folders and confirms one. It knows nothing
 * about what is being placed there: the caller decides which folders can be
 * chosen and what confirming does. It opens at initialFolder (the top of
 * Drive when that folder is gone), and allowCreate adds a New folder action
 * that creates a folder where the picker is and opens it.
 */
export function DriveFolderPicker({ userID, pending, error, confirmLabel, invalidMessage,
  initialFolder, allowCreate = false, canBrowse, canSelect, firstControl, close, submit }: {
  userID: string; pending: boolean; error: string; confirmLabel: string; invalidMessage: string;
  initialFolder?: string; allowCreate?: boolean;
  canBrowse?: (folder: Item) => boolean;
  canSelect: (folder: string | undefined, crumbs: Breadcrumb[]) => boolean;
  firstControl: React.RefObject<HTMLButtonElement | null>;
  close: () => void; submit: (folder?: string) => Promise<void>;
}) {
  const [folder, setFolder] = useState(initialFolder);
  const query = useListing(userID, folder, true);
  const crumbs = query.data?.pages[0]?.breadcrumbs ?? [];
  const folders = query.data?.pages.flatMap((page) => page.items ?? []) ?? [];
  const allowed = Boolean(query.data) && canSelect(folder, crumbs);
  const heading = useRef<HTMLHeadingElement>(null);
  const queryClient = useQueryClient();
  const [creating, setCreating] = useState(false);
  const [createPending, setCreatePending] = useState(false);
  const [createError, setCreateError] = useState('');
  const nameID = useId();
  const busy = pending || createPending;

  // A remembered folder that was deleted or moved to Trash falls back to
  // the top of Drive.
  const missing = folder !== undefined && folder === initialFolder &&
    query.error instanceof APIError && query.error.status === 404;
  useEffect(() => {
    if (missing) setFolder(undefined);
  }, [missing]);

  function navigate(next?: string) {
    setFolder(next);
    setCreating(false);
    setCreateError('');
    heading.current?.focus();
  }

  async function createFolder(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = new FormData(event.currentTarget).get('name');
    if (typeof name !== 'string' || !name || createPending) return;
    setCreatePending(true);
    setCreateError('');
    try {
      const item = requireData(await apiClient.POST('/api/v1/drive/items/folders', { body: { name, parent_id: folder } }));
      await queryClient.invalidateQueries({ queryKey: ['drive', userID] });
      navigate(item.id);
    } catch (reason) {
      setCreateError(errorMessage(reason));
    } finally {
      setCreatePending(false);
    }
  }

  return (
    <>
      <h3 ref={heading} tabIndex={-1} className="drive-picker-path">
        {crumbs.length ? ['Drive', ...crumbs.map((crumb) => crumb.name)].join(' / ') : folder ? 'Destination folder' : 'Drive'}
      </h3>
      {(folder || allowCreate && !creating) && (
        <div className="drive-picker-tools">
          {folder && (
            <button type="button" className="secondary-button" disabled={busy}
              onClick={() => navigate(crumbs.at(-2)?.id)}><ArrowLeft size={16} aria-hidden="true" />Up one folder</button>
          )}
          {allowCreate && !creating && (
            <button type="button" className="secondary-button" disabled={busy || !query.data}
              onClick={() => setCreating(true)}><FolderPlus size={16} aria-hidden="true" />New folder</button>
          )}
        </div>
      )}
      {creating && (
        <form className="drive-picker-new" onSubmit={(event) => void createFolder(event)}>
          <div className="account-field">
            <label htmlFor={nameID}>New folder name</label>
            <input id={nameID} name="name" required autoComplete="off" autoFocus disabled={createPending} />
          </div>
          {createError && <p className="drive-error" role="alert">{createError}</p>}
          <div className="account-actions">
            <button type="submit" className="primary-button" disabled={createPending}>Create folder</button>
            <button type="button" className="secondary-button" aria-label="Cancel new folder" disabled={createPending}
              onClick={() => { setCreating(false); setCreateError(''); }}>Cancel</button>
          </div>
        </form>
      )}
      {query.isPending && <p>Loading folders…</p>}
      {query.isError && !query.data && <button type="button" className="secondary-button" onClick={() => void query.refetch()}>Reload folders</button>}
      {query.isSuccess && folders.length === 0 && !query.hasNextPage && <p className="muted">No subfolders</p>}
      {folders.length > 0 && (
        <ul className="drive-picker-folders" aria-label="Subfolders">
          {folders.map((item) => (
            <li key={item.id}>
              <button type="button" className="drive-picker-folder" disabled={busy || canBrowse?.(item) === false}
                onClick={() => navigate(item.id)}>
                <Folder size={16} aria-hidden="true" /><bdi>{item.name}</bdi><ChevronRight size={14} aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      )}
      {query.data && (
        <ListEnd
          list={{
            hasNextPage: query.hasNextPage,
            isFetching: busy || query.isFetching,
            isFetchingNextPage: query.isFetchingNextPage,
            isFetchNextPageError: query.isFetchNextPageError,
            fetchNextPage: query.fetchNextPage,
          }}
          loading="Loading more folders…"
          error="Could not load more folders."
          compact
          scrollMargin="160px"
          testID="drive-folder-picker-list-end"
        />
      )}
      {query.data && !allowed && <p className="muted">{invalidMessage}</p>}
      {error && <p className="drive-error" role="alert">{error}</p>}
      <div className="account-actions">
        <button ref={firstControl} type="button" className="secondary-button" disabled={busy} onClick={close}>Cancel</button>
        <button type="button" className="primary-button" disabled={busy || creating || !allowed} onClick={() => void submit(folder)}>{confirmLabel}</button>
      </div>
    </>
  );
}

function lastFolderKey(rememberAs: string, userID: string) {
  return `outpost.drive-folder.${rememberAs}.${userID}`;
}

function readLastFolder(rememberAs: string, userID: string) {
  try {
    return localStorage.getItem(lastFolderKey(rememberAs, userID)) || undefined;
  } catch {
    return undefined;
  }
}

function storeLastFolder(rememberAs: string, userID: string, folder?: string) {
  try {
    localStorage.setItem(lastFolderKey(rememberAs, userID), folder ?? '');
  } catch {
    // Browser storage is a convenience; the picker opens at the top of Drive without it.
  }
}

/**
 * A dialog that asks for one Drive folder and hands it to submit, which
 * does the work (save an attachment there, pick where a file comes from).
 * It stays open with the error shown when submit throws, and closes when
 * submit resolves. The Workspace root is passed as undefined. With
 * rememberAs, it opens at the folder last confirmed under that name, in
 * this browser.
 */
export function DriveFolderDialog({ userID, title, confirmLabel, testID = 'drive-folder-dialog', rememberAs, close, submit }: {
  userID: string;
  title: string;
  confirmLabel: string;
  testID?: string;
  rememberAs?: string;
  close: () => void;
  submit: (folder?: string) => Promise<void>;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [initialFolder] = useState(() => rememberAs ? readLastFolder(rememberAs, userID) : undefined);
  const firstControl = useRef<HTMLButtonElement>(null);

  async function run(folder?: string) {
    if (pending) return;
    setPending(true);
    setError('');
    try {
      await submit(folder);
      if (rememberAs) storeLastFolder(rememberAs, userID, folder);
      close();
    } catch (reason) {
      setError(errorMessage(reason));
      setPending(false);
    }
  }

  return (
    <Dialog title={title} testID={testID} variant="account" initialFocus={firstControl}
      dirty={pending ? true : undefined}
      close={() => {
        if (pending) return false;
        close();
      }}>
      <DriveFolderPicker userID={userID} pending={pending} error={error} confirmLabel={confirmLabel}
        invalidMessage="Choose a folder." initialFolder={initialFolder} allowCreate canSelect={() => true}
        firstControl={firstControl} close={close} submit={run} />
    </Dialog>
  );
}

export type MoveDestinationReason = 'protected' | 'hidden' | 'self' | 'descendant' | 'current' | 'invalid';

/**
 * Checks whether `items` can be moved into `destination` using `canTransferTo`
 * and path-prefix ancestry from indexed folder search hits. Returns `null` when
 * the destination is valid, or the reason it is refused.
 */
export function moveDestinationReason(
  items: readonly (Pick<Item, 'id' | 'parent_id'> & Partial<Pick<Item, 'kind' | 'path' | 'hidden'>>)[],
  destination: { id?: string; path: string; hidden?: boolean },
): MoveDestinationReason | null {
  if (destination.hidden || items.some((item) => item.hidden)) return 'hidden';
  const destID = destination.id || undefined;
  const destPath = destination.path;
  const ancestors: string[] = [];
  for (const item of items) {
    if (item.kind === 'folder' && item.path && destPath && destPath.startsWith(item.path + '/')) {
      ancestors.push(item.id);
    }
  }
  if (canTransferTo(items, destID, ancestors, 'move')) return null;
  if (items.some((item) => item.kind === 'folder' && item.path === 'Notes')) return 'protected';
  if (destID && items.some((item) => item.id === destID)) return 'self';
  if (ancestors.length > 0) return 'descendant';
  if (items.some((item) => (item.parent_id || undefined) === destID)) return 'current';
  return 'invalid';
}

const reasonBadge: Record<MoveDestinationReason, string> = {
  current: 'Current folder',
  self: 'Selected folder',
  descendant: 'Inside selection',
  protected: 'Protected',
  hidden: 'Hidden folder',
  invalid: 'Unavailable',
};

const reasonMessage: Record<MoveDestinationReason, string> = {
  current: 'Items are already in this folder.',
  self: 'Cannot move a folder into itself.',
  descendant: 'Cannot move a folder into one of its subfolders.',
  protected: 'The Notes folder cannot be moved.',
  hidden: 'Cannot move items into a hidden folder.',
  invalid: 'Choose a different destination folder.',
};

interface FolderOption {
  key: string;
  id?: string;
  name: string;
  path: string;
  parentPath?: string;
  nameHighlight?: HighlightedText;
  reason: MoveDestinationReason | null;
  isRoot?: boolean;
}

/**
 * Type-to-filter Drive folder picker opened by `v` (`drive.move`). Backed by
 * the indexed Drive folder search (`GET /api/v1/drive/search?type=folder`),
 * includes Workspace root ("All files") when valid, and enforces the same
 * invalid-destination rules (`canTransferTo`) as Move.
 */
export function DriveMoveFilterDialog({
  userID,
  items,
  close,
  submit,
  refresh,
}: {
  userID: string;
  items: readonly Item[];
  close: () => void;
  submit: (folder?: string) => Promise<unknown>;
  refresh: () => Promise<void>;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const inputID = useId();
  const listID = useId();
  const [filterText, setFilterText] = useState('');
  const rawQ = filterText.trim() || undefined;
  const [settledQ, setSettledQ] = useState<string | undefined>(undefined);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [refusalNotice, setRefusalNotice] = useState('');

  useEffect(() => {
    if (!rawQ) {
      setSettledQ(undefined);
      return;
    }
    if (rawQ === settledQ) return;
    const timer = window.setTimeout(() => setSettledQ(rawQ), 120);
    return () => window.clearTimeout(timer);
  }, [rawQ, settledQ]);

  const searchParams = useMemo(() => ({
    type: 'folder',
    q: settledQ,
    sort: settledQ ? ('relevance' as const) : ('name' as const),
    limit: 200,
  }), [settledQ]);

  const query = useInfiniteQuery<SearchResults, Error, InfiniteData<SearchResults>, QueryKey, string | undefined>({
    queryKey: ['drive', userID, 'folder-picker-search', searchParams],
    initialPageParam: undefined,
    retry: (failureCount, err) => !isIndexing(err) && failureCount < 1,
    refetchInterval: (q) => isIndexing(q.state.error) ? 1000 : false,
    getNextPageParam: (page) => page.next_cursor ?? undefined,
    queryFn: ({ client, queryKey, signal, pageParam }) => searchDriveRequest(
      { ...searchParams, cursor: pageParam },
      signal,
      { client, queryKey, isNextPage: pageParam !== undefined },
    ),
  });

  const indexing = isIndexing(query.error);
  const hasInitialError = query.isError && !query.data;
  const waitingForFilter = rawQ !== settledQ || query.isPending;

  const options = useMemo<FolderOption[]>(() => {
    if (waitingForFilter) return [];
    const list: FolderOption[] = [];
    const rootReason = moveDestinationReason(items, { id: undefined, path: '' });
    const lowerQ = settledQ?.toLocaleLowerCase();
    if (rootReason === null && (!lowerQ || 'all files'.includes(lowerQ))) {
      list.push({
        key: 'root',
        id: undefined,
        name: 'All files',
        path: '',
        reason: null,
        isRoot: true,
      });
    }
    const seen = new Set<string>();
    for (const page of query.data?.pages ?? []) {
      for (const hit of page.items ?? []) {
        if (hit.kind !== 'folder' || hit.in_trash || hit.hidden || seen.has(hit.id)) continue;
        seen.add(hit.id);
        list.push({
          key: hit.id,
          id: hit.id,
          name: hit.name,
          path: hit.path,
          parentPath: hit.path.includes('/') ? folderPath(hit.path) : undefined,
          nameHighlight: settledQ ? hit.name_highlight : undefined,
          reason: moveDestinationReason(items, hit),
        });
      }
    }
    return list;
  }, [items, query.data, settledQ, waitingForFilter]);

  const enabledOptions = useMemo(() => options.filter((option) => option.reason === null), [options]);
  const activeIndex = useMemo(() => {
    if (enabledOptions.length === 0) return -1;
    const found = activeKey ? enabledOptions.findIndex((option) => option.key === activeKey) : -1;
    return found >= 0 ? found : 0;
  }, [enabledOptions, activeKey]);
  const activeOption = activeIndex >= 0 ? enabledOptions[activeIndex] : undefined;
  const optionID = (option: FolderOption) => `${listID}-${option.key}`;

  useEffect(() => {
    if (!activeOption) return;
    document.getElementById(`${listID}-${activeOption.key}`)?.scrollIntoView({ block: 'nearest' });
  }, [activeOption, listID]);

  async function choose(option: FolderOption) {
    if (pending) return;
    const reason = moveDestinationReason(items, option);
    if (reason !== null) {
      setRefusalNotice(reasonMessage[reason]);
      return;
    }
    setPending(true);
    setError('');
    setRefusalNotice('');
    try {
      await submit(option.id);
      close();
    } catch (reasonErr) {
      if (reasonErr instanceof APIError && reasonErr.code === 'drive_partial_mutation') {
        await refresh();
      }
      setError(errorMessage(reasonErr));
      setPending(false);
    }
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (enabledOptions.length === 0) return;
      const next = enabledOptions[Math.min(activeIndex + 1, enabledOptions.length - 1)];
      if (next) setActiveKey(next.key);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (enabledOptions.length === 0) return;
      const next = enabledOptions[Math.max(activeIndex - 1, 0)];
      if (next) setActiveKey(next.key);
    } else if (event.key === 'Home' && event.ctrlKey) {
      event.preventDefault();
      if (enabledOptions[0]) setActiveKey(enabledOptions[0].key);
    } else if (event.key === 'End' && event.ctrlKey) {
      event.preventDefault();
      const last = enabledOptions.at(-1);
      if (last) setActiveKey(last.key);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (pending) return;
      if (rawQ !== settledQ) {
        setSettledQ(rawQ);
        return;
      }
      if (waitingForFilter) return;
      if (activeOption) {
        void choose(activeOption);
      } else if (options.length > 0) {
        const firstReason = options[0]!.reason ?? 'invalid';
        setRefusalNotice(reasonMessage[firstReason]);
      }
    }
  }

  const title = items.length === 1 ? 'Move to folder' : `Move ${items.length} items to folder`;

  return (
    <Dialog title={title} testID="drive-move-picker" variant="account" initialFocus={inputRef}
      dirty={pending}
      close={() => {
        if (pending) return false;
        close();
      }}>
      <div className="drive-move-filter">
        <label htmlFor={inputID} className="sr-only">Filter folders</label>
        <input
          ref={inputRef}
          id={inputID}
          type="text"
          data-dirty-ignore=""
          className="drive-move-filter-input"
          role="combobox"
          aria-expanded="true"
          aria-controls={listID}
          aria-autocomplete="list"
          aria-activedescendant={activeOption ? optionID(activeOption) : undefined}
          placeholder="Filter folders…"
          autoComplete="off"
          disabled={pending}
          value={filterText}
          onChange={(event) => {
            setFilterText(event.target.value);
            setActiveKey(null);
            setRefusalNotice('');
            setError('');
          }}
          onKeyDown={onKeyDown}
        />
        {indexing && <p className="drive-move-filter-status" role="status">Indexing folders…</p>}
        {!indexing && hasInitialError && (
          <div className="drive-move-filter-error">
            <p className="drive-error" role="alert">Could not load folders.</p>
            <button type="button" className="secondary-button" onClick={() => void query.refetch()}>Reload folders</button>
          </div>
        )}
        {!hasInitialError && waitingForFilter && (
          <p className="drive-move-filter-status">Searching folders…</p>
        )}
        {!hasInitialError && !waitingForFilter && options.length === 0 && !query.hasNextPage && (
          <p className="drive-move-filter-status" role="status">
            {settledQ ? 'No matching folders.' : 'No folders yet.'}
          </p>
        )}
        {!hasInitialError && !waitingForFilter && (options.length > 0 || query.hasNextPage || query.isFetchNextPageError) && (
          <div className="drive-move-filter-scroll">
            {options.length > 0 && (
              <ul id={listID} role="listbox" aria-label="Folders" className="drive-move-filter-list">
                {options.map((option) => {
                  const disabled = option.reason !== null;
                  const selected = !disabled && option.key === activeOption?.key;
                  return (
                    <li
                      key={option.key}
                      id={optionID(option)}
                      role="option"
                      className="drive-move-filter-option"
                      aria-selected={selected}
                      aria-disabled={disabled || undefined}
                      onMouseMove={() => { if (!disabled) setActiveKey(option.key); }}
                      onClick={() => {
                        if (pending) return;
                        if (disabled) {
                          setRefusalNotice(reasonMessage[option.reason!]);
                        } else {
                          void choose(option);
                        }
                      }}
                    >
                      {option.isRoot
                        ? <HardDrive size={15} strokeWidth={1.5} aria-hidden="true" />
                        : <Folder size={15} strokeWidth={1.5} aria-hidden="true" />}
                      <span className="drive-move-filter-text">
                        <span className="drive-move-filter-name">
                          <bdi>{option.nameHighlight ? <HighlightedTextView value={option.nameHighlight} /> : option.name}</bdi>
                        </span>
                        {option.parentPath && (
                          <span className="drive-move-filter-path"><bdi>{option.parentPath}</bdi></span>
                        )}
                      </span>
                      {disabled && option.reason && (
                        <span className="drive-move-filter-reason">{reasonBadge[option.reason]}</span>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
            <ListEnd
              list={{
                hasNextPage: query.hasNextPage,
                isFetching: pending || query.isFetching,
                isFetchingNextPage: query.isFetchingNextPage,
                isFetchNextPageError: query.isFetchNextPageError,
                fetchNextPage: query.fetchNextPage,
              }}
              loading="Loading more folders…"
              error="Could not load more folders."
              compact
              scrollMargin="160px"
              testID="drive-move-filter-list-end"
            />
          </div>
        )}
        {refusalNotice && <p className="drive-move-filter-status" role="status">{refusalNotice}</p>}
        {error && <p className="drive-error" role="alert">{error}</p>}
      </div>
    </Dialog>
  );
}
