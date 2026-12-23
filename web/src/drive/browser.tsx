import { skipToken, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useRouter } from '@tanstack/react-router';
import { ChevronLeft, Clock, Download, Ellipsis, HardDrive, FolderInput, Library, Link2, Star, Tag, Trash2, X } from 'lucide-react';
import { Fragment, useEffect, useId, useRef, useState, type DragEvent, type KeyboardEvent, type ReactNode, type Ref } from 'react';
import { apiClient } from '../api/client';
import { APIError, checkResponse, requireData } from '../api/result';
import { requireDriveData } from '../realtime/drive-seq';
import { SelectionCount, useSelectionController } from '../components/selection';
import { defineContextMenuActions } from '../components/ui/context-menu';
import { IconButton, IconToolbar, Tip } from '../components/ui/icon-button';
import { ListEnd } from '../components/ui/list-end';
import { Menu, MenuItem, MenuLinkItem, MenuSeparator, MenuTrigger } from '../components/ui/menu';
import { Sheet } from '../components/ui/sheet';
import { SidebarSettingsLink } from '../components/ui/sidebar-settings-link';
import { showToast } from '../components/ui/toast';

/** Drive's trash and move toasts share one id, so the newest replaces the last. */
const driveUndoToast = 'drive-undo';
import { registerCreateHandlers, useCreateRegistry, type CreateActionSeed } from '../shell/create-actions';
import { PillarLayout } from '../shell/pillar-frame';
import { pillars } from '../shell/pillars';
import { recordRecentItem } from '../shell/recent-items';
import { useShellState } from '../shell/state';
import { shortcutBinding } from '../shortcuts/registry';
import { useFixedKeys } from '../shortcuts/fixed-keys';
import { useShortcuts } from '../shortcuts/use-shortcuts';
import { downloadItemURL, downloadSelectionURL, useDriveDownload } from './download';
import { DriveEntries, type DropTarget } from './entries';
import { DriveFolderDialog, DriveMoveFilterDialog } from './folder-picker';
import { arrowDirections, nearestInDirection } from './list-keys';
import { DriveFilePreviewer } from './drive-previewer';
import { DriveFolderTree } from './folder-tree';
import { isIndexing, useListing, type Breadcrumb, type DriveOrder, type DriveSort, type DriveView, type Item } from './listing';
import { DriveOrganizeDialog, runDriveAction, type DriveAction } from './organize';
import { DriveSearchFilterMenu, DriveSearchResults, isDriveSearchActive, useDriveSearchResults, type DriveSearchParams, type DriveSearchSort } from './search';
import { DriveShareDialog, ShareLinkList, TrashRevokeWarningDialog, type TrashImpact } from './shares';
import { DriveTagActionDialog } from './tag-picker';
import { DriveTagBrowser } from './tag-browser';
import { isNoteFolderMarkdown } from './tags';
import { canTransferTo, type DropTargetProps } from './transfer';
import { droppedUploads, pickedUploads } from './upload-folders';
import { useDriveUploads } from './uploads';
import {
  decideRevealStep,
  drivePaneHeading,
  driveSidebarTagToggleSearch,
  driveTagFilterSearch,
  inheritedLayout,
  useDrivePreferences,
} from './view-state';
import { DriveThumbnail } from './thumbnails';
import { ItemName } from './item-name';
import { DetailsButton, DetailsInspector, DriveSortChoices, DriveSortMenu, DriveViewChoices, DriveViewMenu } from './views';
import { DriveWatchAlert, DriveWatchDetails } from './watch';
import { DriveTrash } from './trash';
import { FileIcon } from './file-icon';
import { DriveNameEditor, nameEditorFocus } from './name-editor';
import { useIsPhone } from '../lib/phone';
import { isMarkdownFile, isPathInNoteFolders, useNoteFolders } from '../notes/api';
import { NoteEditorPane } from '../notes/note-editor-pane';
import { AddToTasksMenu, useAddToTasksController } from '../tasks/add-to-tasks';
import { LinkedTasksList } from '../tasks/linked-tasks';
import './drive.css';

const drive = pillars.find((pillar) => pillar.path === '/drive')!;
export type DriveRouteView = DriveView | 'trash' | 'shared';

const viewLabels = { recent: 'Recent', starred: 'Starred', shared: 'Shared' } as const;

function FolderLink({ folder, view, className, children, dropTarget, dropScope, ancestors, current, label }: {
  folder?: string; view?: DriveRouteView; className?: string; children: ReactNode; dropTarget?: DropTarget; dropScope?: string; ancestors?: readonly string[];
  /** The link's name, when its content is drawn in parts (see ItemName). */
  label?: string;
  /**
   * Marks the link as where you are when the router's own match can't tell:
   * 'page' at the root, 'location' inside a folder under it.
   */
  current?: 'page' | 'location';
}) {
  const targetSearch = view
    ? { view }
    : folder
      ? { folder }
      : { folder: undefined, view: undefined, q: undefined, tags: undefined, type: undefined, scope: undefined, hidden: undefined };
  return (
    <Link to="/drive" search={targetSearch} className={className} aria-current={current} aria-label={label}
      draggable={false} {...dropTarget?.(folder, ancestors, dropScope)}
      activeOptions={{ exact: true, includeSearch: true, explicitUndefined: true }}>
      {children}
    </Link>
  );
}

/*
 * The pane title for a folder: the path from All files to here, with the
 * current folder as the heading. Ancestors are links and drop targets. A path
 * deeper than four parts keeps All files and the last two, and puts the
 * middle in a "…" menu.
 */
function DriveTitle({ crumbs, dropTarget, titleRef }: {
  crumbs: Breadcrumb[]; dropTarget: DropTarget; titleRef: Ref<HTMLHeadingElement>;
}) {
  const parts = [{ id: undefined, name: 'All files', hidden: false }, ...crumbs.map((crumb) => ({ ...crumb, id: crumb.id as string | undefined }))];
  const current = parts.at(-1)!;
  const ancestors = parts.slice(0, -1);
  const folded = ancestors.length > 3 ? ancestors.slice(1, -1) : [];
  const shown = folded.length ? [ancestors[0]!, ancestors.at(-1)!] : ancestors;
  const above = (id?: string) => crumbs.slice(0, Math.max(0, crumbs.findIndex((crumb) => crumb.id === id))).map((crumb) => crumb.id);
  const link = (part: typeof current) => (
    <FolderLink folder={part.id} dropTarget={part.hidden ? undefined : dropTarget} dropScope="crumb" ancestors={above(part.id)}>
      <bdi>{part.name}</bdi>
    </FolderLink>
  );
  return (
    <nav aria-label="Drive breadcrumbs" className="drive-breadcrumbs">
      <ol>
        {shown.map((part, index) => <Fragment key={part.id ?? 'root'}>
          <li className="drive-crumb">{link(part)}</li>
          {index === 0 && folded.length > 0 && <li className="drive-crumb-more">
            <Menu side="bottom" label="Hidden path" trigger={<MenuTrigger render={<IconButton icon={Ellipsis} label="Show hidden path"
              aria-label={'Show ' + folded.length + ' more folders in the path'} />} />}>
              {folded.map((part) => (
                <MenuLinkItem key={part.id} className="menu-item"
                  render={<Link to="/drive" search={{ folder: part.id }} />}><bdi>{part.name}</bdi></MenuLinkItem>
              ))}
            </Menu>
          </li>}
        </Fragment>)}
        <li className="drive-crumb-current">
          <h2 id="drive-folder-title" ref={titleRef} tabIndex={-1}>
            <FolderLink folder={current.id} current="page"><bdi>{current.name}</bdi></FolderLink>
          </h2>
        </li>
      </ol>
    </nav>
  );
}

export function DriveBrowser({ userID, folder, view, file, preview, select: selectRequest, showHiddenPreview, search: requestedSearch = {} }: {
  userID: string; folder?: string; view?: DriveRouteView; file?: string; preview?: string;
  /** An item to select and focus once the folder lists it (a search result's path). */
  select?: string;
  showHiddenPreview?: boolean; search?: DriveSearchParams;
}) {
  const inTrash = view === 'trash';
  const inShared = view === 'shared';
  const { enqueue, limit, loading: uploadsLoading, readOnly, canWrite, canDelete, backend } = useDriveUploads();
  const editingMarkdown = !inTrash && canWrite && file;
  const prefs = useDrivePreferences(userID, folder);
  const previewFileID = preview ?? (readOnly ? file : undefined);
  const showHidden = Boolean(showHiddenPreview || prefs.showHidden);
  const previewQuery = useQuery({
    queryKey: ['drive', userID, 'item', previewFileID, showHidden],
    queryFn: previewFileID ? async ({ client, queryKey, signal }) => requireDriveData(
      await apiClient.GET('/api/v1/drive/items/{id}', {
        signal, params: { path: { id: previewFileID }, query: { show_hidden: showHidden || undefined } },
      }),
      { client, queryKey, signal },
    ) : skipToken,
    retry: false,
    refetchInterval: (query) => isIndexing(query.state.error) ? 1000 : false,
  });
  const openedFile = previewQuery.data?.kind === 'file' ? previewQuery.data : undefined;
  const search = !canDelete && requestedSearch.scope === 'trash' ? { ...requestedSearch, scope: undefined } : requestedSearch;
  const searchActive = !inShared && isDriveSearchActive(search);
  const location = view ?? folder;
  const searchResults = useDriveSearchResults(userID, search, folder, inTrash, searchActive && !editingMarkdown);
  const selectableSearch = searchActive && !inTrash && search.scope !== 'trash';
  const selectableList = !searchActive || selectableSearch;
  const selectionLocation = searchActive ? JSON.stringify([location, searchResults.selectionKey]) : location;
  const router = useRouter();
  const noteFoldersQuery = useNoteFolders(userID);
  const noteFolders = noteFoldersQuery.data ?? [];
  const [sorting, setSorting] = useState<{ location?: string; sort: DriveSort; order: DriveOrder }>();
  const { sort, order } = sorting?.location === location && sorting
    ? sorting : view === 'recent' ? { sort: 'modified', order: 'desc' } as const : { sort: 'name', order: 'asc' } as const;
  const query = useListing(userID, folder, false, { view: inTrash || inShared ? undefined : view, sort, order, show_hidden: prefs.showHidden }, !inTrash && !inShared && !editingMarkdown);
  const indexing = isIndexing(query.error);
  const unavailable = query.error instanceof APIError && query.error.code === 'storage_unavailable';
  const missing = query.error instanceof APIError && query.error.status === 404;
  const showListing = query.data && !unavailable && !missing;
  const crumbs = showListing ? query.data?.pages[0]?.breadcrumbs ?? [] : [];
  const items = searchActive
    ? searchResults.hits.filter((hit) => !hit.in_trash)
    : showListing ? query.data?.pages.flatMap((page) => page.items ?? []) ?? [] : [];
  const label = inTrash ? 'Trash' : view ? viewLabels[view] : crumbs.at(-1)?.name ?? (folder ? 'Folder' : 'All files');
  const paneHeading = drivePaneHeading({ searchActive, search, label });
  const trail = new Set(crumbs.map((crumb) => crumb.id));
  const title = useRef<HTMLHeadingElement>(null);
  const filePicker = useRef<HTMLInputElement>(null);
  const folderPicker = useRef<HTMLInputElement>(null);
  const uploadDestinationRef = useRef<{ folder?: string } | null>(null);
  const [destinationPrompt, setDestinationPrompt] = useState<{ kind: 'files' | 'folder' | 'new-folder'; initialName?: string }>();
  const queryClient = useQueryClient();
  const selectionResetKey = searchActive
    ? JSON.stringify(['search', location ?? '', searchResults.selectionKey])
    : JSON.stringify(['list', location ?? '', prefs.showHidden]);
  const selection = useSelectionController<Item>({
    items,
    getKey: (item) => item.id,
    resetKey: selectionResetKey,
    enabled: selectableList,
    onOpen: openItem,
    openLinkSelector: '.drive-item-name, .drive-row-link',
    focusSelector: '.drive-item-name',
  });
  const selected = selection.selectedIds;
  const selectedItems = selection.selectedItems;
  const singleItem = selectedItems.length === 1 ? selectedItems[0] : undefined;
  const [dialog, setDialog] = useState<{ location?: string; action: Exclude<DriveAction, { kind: 'trash' }> }>();
  const [movePicker, setMovePicker] = useState<{ location?: string; items: Item[] }>();
  const [shareDialog, setShareDialog] = useState<{ location?: string; item: Item }>();
  const [tagDialog, setTagDialog] = useState<{ location?: string; items: Item[] }>();
  const [trashWarning, setTrashWarning] = useState<{ location?: string; items: Item[]; impact?: TrashImpact }>();
  const [notice, setNotice] = useState('');
  const download = useDriveDownload(setNotice);
  const [busy, setBusy] = useState(false);
  const dragItems = useRef<Item[]>([]);
  const [dropHighlight, setDropHighlight] = useState<string>();
  const dialogAction = dialog && dialog.location === selectionLocation ? dialog.action : undefined;
  const movePickerItems = movePicker && movePicker.location === selectionLocation ? movePicker.items : undefined;
  // Names are edited in their row on desktop; a phone gets a small sheet instead.
  const [editing, setEditing] = useState<{ location?: string; id?: string; initialName?: string }>();
  const phone = useIsPhone();
  const editingID = editing && editing.location === selectionLocation && !searchActive ? editing.id : undefined;
  const draftFolder = editing && editing.location === selectionLocation && !searchActive && !editing.id;
  const shareDialogItem = shareDialog && shareDialog.location === selectionLocation ? shareDialog.item : undefined;
  const tagDialogItems = tagDialog && tagDialog.location === selectionLocation ? tagDialog.items : undefined;
  const pendingTrashWarning = trashWarning && trashWarning.location === selectionLocation ? trashWarning : undefined;
  const [detailsOpen, setDetailsOpen] = useState(false);
  // Phone only: the Drive views sheet.
  const [viewsOpen, setViewsOpen] = useState(false);
  // Set by a row menu's Select, so closing that menu keeps the row selected.
  const keepRowSelection = useRef(false);
  const [previewID, setPreviewID] = useState<string>();
  const previewFiles = items.filter((item) => item.kind === 'file');
  if (openedFile && !previewFiles.some((item) => item.id === openedFile.id)) previewFiles.push(openedFile);
  const activePreviewID = previewID ?? previewFileID;
  const previewItem = activePreviewID ? previewFiles.find((item) => item.id === activePreviewID) : undefined;
  useEffect(() => {
    if (!previewItem || previewItem.kind !== 'file') return;
    recordRecentItem(userID, {
      kind: 'file',
      id: previewItem.id,
      title: previewItem.name,
      subtitle: previewItem.path,
    });
  }, [previewItem?.id, previewItem?.kind, previewItem?.name, previewItem?.path, userID]);
  const detailsID = useId();
  const detailsButton = useRef<HTMLButtonElement>(null);
  const folderLayout = folder ? query.data?.pages[0]?.folder_layout ?? 'default' : prefs.rootLayout;
  const fallbackLayout = inheritedLayout(crumbs, prefs.fallback);
  const layout = view || folderLayout === 'default' ? fallbackLayout : folderLayout;
  const currentFolderHidden = !!crumbs.at(-1)?.hidden;
  const storageDestination = !view && !missing && !unavailable && !currentFolderHidden && (!folder || crumbs.at(-1)?.id === folder);
  const canOrganize = selectedItems.every((item) => !item.hidden);

  const stars = useMutation({
    mutationFn: async ({ items, starred, showHidden: includeHidden }: { items: Item[]; starred: boolean; showHidden?: boolean }) => {
      checkResponse(await apiClient.PUT('/api/v1/drive/items/stars', {
        body: { item_ids: items.map((item) => item.id), starred, show_hidden: includeHidden ?? (searchActive ? search.hidden : prefs.showHidden) },
      }));
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['drive', userID] }),
  });

  function entryIcon(item: Item) {
    return layout === 'grid'
      ? <DriveThumbnail userID={userID} item={item} fallback={<FileIcon item={item} size={36} />} />
      : <FileIcon item={item} />;
  }

  function closeDetails() {
    setDetailsOpen(false);
    // A phone opens Details from a menu, so its button is gone.
    (detailsButton.current ?? title.current)?.focus();
  }

  function toggleDetails() {
    if (detailsOpen) closeDetails();
    else setDetailsOpen(true);
  }

  function setHidden(show: boolean) {
    if (show || !currentFolderHidden) {
      prefs.setHidden(show);
      return;
    }
    prefs.setHidden(false, async () => {
      const current = router.state.location;
      if (current.pathname === '/drive' && current.search.folder === folder) {
        const parent = [...crumbs].reverse().find((crumb) => !crumb.hidden);
        await router.navigate({ to: '/drive', search: { folder: parent?.id }, replace: true });
      }
    });
  }

  const listContainerRef = useRef<HTMLDivElement>(null);

  function isDriveListFocusForTrash() {
    const container = listContainerRef.current;
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!container || !active || !container.contains(active)) return false;
    if (document.querySelector('[role="menu"]')) return false;
    const row = active.closest<HTMLElement>('[data-drive-item]');
    const onList = active.matches('.drive-table-scroll, .drive-entry-list');
    const onSelectedRow = Boolean(row && active.matches('.drive-item-name') && selected.has(row.dataset.driveItem ?? ''));
    return onList || onSelectedRow;
  }

  useShortcuts((action) => {
    if (inTrash || inShared || editingMarkdown) return;
    if (action === 'drive.trash') {
      if (!selectableList || !canDelete || busy || editing || selectedItems.length === 0 || !canMutateSelection) return;
      if (!isDriveListFocusForTrash()) return;
      void moveSelectionToTrash();
      return;
    }
    if (action === 'drive.move') {
      if (canDelete && canMutateSelection && !busy && !editing && (!searchActive || selectableSearch)) {
        setNotice('');
        setMovePicker({ location: selectionLocation, items: selectedItems });
      }
      return;
    }
    if (searchActive) return;
    if (action === 'drive.details') toggleDetails();
    if (action === 'drive.hiddenFiles' && prefs.canSave) setHidden(!prefs.showHidden);
  }, Boolean(inTrash || inShared || editingMarkdown), prefs.shortcuts);

  useFixedKeys('Drive', (event, { opener }) => {
    if (inTrash || inShared || editingMarkdown || editing) return false;
    const container = listContainerRef.current;
    if (!container) return false;

    const openerRow = opener?.closest<HTMLElement>('[data-drive-item]') ?? null;
    const openerRowInContainer = openerRow && container.contains(openerRow) ? openerRow : null;
    const activeRow = openerRowInContainer
      ?? (singleItem ? container.querySelector<HTMLElement>(`[data-drive-item="${CSS.escape(singleItem.id)}"]`) : null);
    const activeItem = activeRow ? items.find(({ id }) => id === activeRow.dataset.driveItem) : singleItem;

    const direction = arrowDirections[event.key];
    if (direction && !event.altKey && !event.ctrlKey && !event.metaKey) {
      const rows = [...container.querySelectorAll<HTMLElement>('[data-drive-item]')].filter((each) => each.checkVisibility());
      let next: HTMLElement | undefined;
      if (activeRow) {
        next = rows[nearestInDirection(activeRow.getBoundingClientRect(), rows.map((each) => each.getBoundingClientRect()), direction)];
      } else if (direction === 'down' || direction === 'right') {
        next = rows.find((each) => selected.has(each.dataset.driveItem ?? '')) ?? rows[0];
      }
      const id = next?.dataset.driveItem;
      if (!next || !id) return false;
      event.preventDefault();
      const name = next.querySelector<HTMLElement>('.drive-item-name');
      name?.focus({ preventScroll: true });
      next.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      if (selectableList) selection.select(id, event.shiftKey ? 'range' : 'replace');
      return 'keep-focus';
    }

    if (event.key.toLowerCase() === 'a' && (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey) {
      if (!selectableList || items.length === 0) return false;
      event.preventDefault();
      selectAll(true);
      return 'restore-focus';
    }

    if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return false;

    if (event.key.toLowerCase() === 'x' && activeItem && selectableList) {
      event.preventDefault();
      selection.select(activeItem.id, 'toggle');
      return 'restore-focus';
    }

    if (event.key === ' ' && activeItem) {
      event.preventDefault();
      if (activeItem.kind === 'file') {
        setPreviewID(activeItem.id);
        return 'keep-focus';
      }
      return 'restore-focus';
    }

    if (event.key === 'Enter' && activeItem) {
      event.preventDefault();
      openItem(activeItem);
      return 'keep-focus';
    }

    if (event.key === 'F2') {
      if (!canDelete || busy || !singleItem || !canMutateSelection) return false;
      event.preventDefault();
      startRename(singleItem);
      return 'keep-focus';
    }

    return false;
  }, !inTrash && !inShared && !editingMarkdown);

  function editMarkdown(item: Item) {
    return canWrite && !item.hidden && isMarkdownFile(item.name);
  }

  function openItem(item: Item) {
    if (item.kind === 'folder') {
      void router.navigate({ to: '/drive', search: { folder: item.id } });
    } else if (editMarkdown(item)) {
      if (isPathInNoteFolders(item.path, noteFolders)) {
        void router.navigate({ to: '/notes/$noteId', params: { noteId: item.id } });
      } else {
        void router.navigate({ to: '/drive', search: { folder: item.parent_id || undefined, file: item.id } });
      }
    } else {
      setPreviewID(item.id);
    }
  }

  async function submit(action: DriveAction, value?: string) {
    const outcome = await runDriveAction(action, value);
    await queryClient.invalidateQueries({ queryKey: ['drive', userID] });
    if (action.kind === 'trash') await queryClient.invalidateQueries({ queryKey: ['shares', userID] });
    if (action.kind === 'move' || action.kind === 'trash') {
      for (const item of action.items) selection.deselect(item.id);
    }
    // A toast leaves the list where it is. Each one replaces the last, so an
    // older Undo can never reverse a newer change to the same items.
    if (outcome.toast) {
      setNotice('');
      const undo = outcome.undo;
      showToast({
        id: driveUndoToast,
        message: outcome.message,
        titleParts: outcome.titleParts,
        detail: outcome.detail,
        action: undo && { label: 'Undo', run: () => void runUndo(undo) },
      });
    } else {
      setNotice(outcome.message);
    }
    return outcome;
  }

  async function runUndo(run: () => Promise<string | void>) {
    try {
      const note = await run();
      if (note) showToast({ id: driveUndoToast, message: note });
    } catch (error) {
      showToast({ id: driveUndoToast, tone: 'error', message: error instanceof Error ? error.message : 'Could not undo that change.' });
    } finally {
      await queryClient.invalidateQueries({ queryKey: ['drive', userID] });
    }
  }

  /**
   * Keys for the file list itself, from a row's name link or from the list's
   * scroll area: never from a text field, a toolbar button or a menu. Arrows
   * move to the next row or card on screen and select it (Shift extends the
   * selection), `x` toggles the focused row, Space previews a file, Enter opens
   * the focused item, and Ctrl+A selects everything. F2 renames the selected
   * item (Delete/Backspace Trash flows through the `drive.trash` shortcut).
   */
  function onListKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.defaultPrevented || event.nativeEvent.isComposing) return;
    const target = event.target as HTMLElement;
    const row = target.closest<HTMLElement>('[data-drive-item]');
    const onList = target.matches('.drive-table-scroll, .drive-entry-list');
    const onRow = !!row && target.matches('.drive-item-name');
    if (!onList && !onRow) return;
    const rowItem = row ? items.find(({ id }) => id === row.dataset.driveItem) : undefined;
    const direction = arrowDirections[event.key];
    if (direction && !event.altKey && !event.ctrlKey && !event.metaKey) {
      const rows = [...event.currentTarget.querySelectorAll<HTMLElement>('[data-drive-item]')].filter((each) => each.checkVisibility());
      let next: HTMLElement | undefined;
      if (row) {
        next = rows[nearestInDirection(row.getBoundingClientRect(), rows.map((each) => each.getBoundingClientRect()), direction)];
      } else if (direction === 'down' || direction === 'right') {
        next = rows.find((each) => selected.has(each.dataset.driveItem ?? '')) ?? rows[0];
      }
      const id = next?.dataset.driveItem;
      // Nothing that way: leave the key to the browser, which scrolls.
      if (!next || !id) return;
      event.preventDefault();
      const name = next.querySelector<HTMLElement>('.drive-item-name');
      name?.focus({ preventScroll: true });
      next.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      if (selectableList) selection.select(id, event.shiftKey ? 'range' : 'replace');
      return;
    }
    if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) {
      if (event.key.toLowerCase() === 'a' && (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && selectableList) {
        event.preventDefault();
        selectAll(true);
      }
      return;
    }
    if (event.key.toLowerCase() === 'x' && rowItem && selectableList) {
      event.preventDefault();
      selection.select(rowItem.id, 'toggle');
      return;
    }
    if (event.key === ' ' && rowItem) {
      event.preventDefault();
      if (rowItem.kind === 'file') setPreviewID(rowItem.id);
      return;
    }
    if (event.key !== 'F2') return;
    if (!onList && !(row && selected.has(row.dataset.driveItem ?? ''))) return;
    if (!canDelete || busy || !singleItem || !canMutateSelection) return;
    event.preventDefault();
    startRename(singleItem);
  }

  /** Escape in the results, with nothing selected, clears the search and returns focus to Workspace search. */
  function onSearchListKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.key === 'Escape' && selectedItems.length === 0
      && !(event.target as HTMLElement).closest('input:not([type="checkbox"]), select, textarea, [role="menu"], dialog')) {
      event.preventDefault();
      clearSearch();
      useShellState.getState().focusHeaderSearch('drive', { open: false });
      return;
    }
    onListKeyDown(event);
  }

  function startRename(item: Item) {
    setNotice('');
    if (phone || searchActive) open({ kind: 'rename', item });
    else setEditing({ location: selectionLocation, id: item.id });
  }

  function startNewFolder(initialName?: string) {
    setNotice('');
    if (phone || searchActive) open({ kind: 'new-folder', parent: folder, initialName });
    else setEditing({ location: selectionLocation, initialName });
  }

  /** Saves an inline edit. A failure throws, so the editor stays open with it. */
  async function saveName(action: Extract<DriveAction, { kind: 'rename' | 'new-folder' }>, name: string) {
    let outcome: Awaited<ReturnType<typeof submit>>;
    try {
      outcome = await submit(action, name);
    } catch (error) {
      if (error instanceof APIError && error.code === 'drive_partial_mutation') {
        await queryClient.invalidateQueries({ queryKey: ['drive', userID] });
      }
      throw error;
    }
    setEditing(undefined);
    const id = outcome.item?.id;
    if (id) {
      if (action.kind === 'new-folder') selection.setSingle(id);
      // The row's name link takes focus back once the list shows the saved name.
      requestAnimationFrame(() => focusItem(id));
    }
  }

  const focusTimer = useRef<number>(undefined);
  const focusFrame = useRef<number>(undefined);
  useEffect(() => () => {
    if (focusFrame.current !== undefined) cancelAnimationFrame(focusFrame.current);
    if (focusTimer.current !== undefined) clearTimeout(focusTimer.current);
  }, []);

  function focusItem(id: string, attempts = 20, scroll: false | ScrollLogicalPosition = false) {
    if (focusTimer.current !== undefined) {
      clearTimeout(focusTimer.current);
      focusTimer.current = undefined;
    }
    const selector = `[data-drive-item="${CSS.escape(id)}"]`;
    const row = listContainerRef.current?.querySelector<HTMLElement>(selector)
      ?? document.querySelector<HTMLElement>(selector);
    const link = row?.querySelector<HTMLElement>('.drive-item-name');
    if (row && link) {
      if (scroll) {
        row.scrollIntoView({ block: scroll, inline: 'nearest' });
        link.focus({ preventScroll: true });
      } else {
        link.focus();
      }
    } else if (attempts > 0) {
      focusTimer.current = window.setTimeout(() => focusItem(id, attempts - 1, scroll), 50);
    }
  }

  function scheduleFocusItem(id: string, scroll: false | ScrollLogicalPosition = false) {
    if (focusFrame.current !== undefined) cancelAnimationFrame(focusFrame.current);
    focusFrame.current = requestAnimationFrame(() => {
      focusFrame.current = undefined;
      focusItem(id, 20, scroll);
    });
  }

  async function leaveTrashedFolder(trashed: Item[]) {
    if (view || !folder) return;
    const hit = trashed.find((item) => item.kind === 'folder' && (item.id === folder || trail.has(item.id)));
    if (hit) {
      const parent = hit.parent_id || undefined;
      void router.navigate({ to: '/drive', search: parent ? { folder: parent } : {}, replace: true });
      return;
    }
    // While editing a note loaded directly by URL, the folder listing is paused so
    // breadcrumbs aren't loaded yet; verify the note's folder wasn't inside a trashed ancestor.
    const trashedFolder = editingMarkdown && trail.size === 0 ? trashed.find((item) => item.kind === 'folder') : undefined;
    if (!trashedFolder) return;
    const res = await apiClient.GET('/api/v1/drive/items/{id}', {
      params: { path: { id: folder }, query: { show_hidden: prefs.showHidden || undefined } },
    });
    if (res.response.status === 404) {
      const parent = trashedFolder.parent_id || undefined;
      void router.navigate({ to: '/drive', search: parent ? { folder: parent } : {}, replace: true });
    }
  }

  async function commitMoveToTrash(targetItems: Item[]) {
    setBusy(true);
    setNotice('');
    try {
      await submit({ kind: 'trash', items: targetItems });
      setTrashWarning(undefined);
      await leaveTrashedFolder(targetItems);
      title.current?.focus();
    } catch (error) {
      setNotice(error instanceof APIError ? error.message : 'Could not move the selection to Trash.');
      await queryClient.invalidateQueries({ queryKey: ['drive', userID] });
    } finally {
      setBusy(false);
    }
  }

  async function moveItemsToTrash(targetItems: Item[]) {
    if (targetItems.length === 0) return;
    setBusy(true);
    setNotice('');
    let impact: TrashImpact | undefined;
    try {
      impact = requireData(await apiClient.POST('/api/v1/drive/trash/impact', {
        body: { item_ids: targetItems.map((item) => item.id) },
      }));
    } catch (error) {
      if (error instanceof APIError && (error.status === 404 || error.status === 422)) {
        setNotice(error.message);
        await queryClient.invalidateQueries({ queryKey: ['drive', userID] });
        setBusy(false);
        return;
      }
      // Degrade gracefully when the preflight impact check is temporarily unavailable.
      setTrashWarning({ location: selectionLocation, items: targetItems });
      setBusy(false);
      return;
    }
    if (impact.active_share_count > 0) {
      setTrashWarning({ location: selectionLocation, items: targetItems, impact });
      setBusy(false);
      return;
    }
    try {
      await submit({ kind: 'trash', items: targetItems });
      await leaveTrashedFolder(targetItems);
      title.current?.focus();
    } catch (error) {
      setNotice(error instanceof APIError ? error.message : 'Could not move the selection to Trash.');
      await queryClient.invalidateQueries({ queryKey: ['drive', userID] });
    } finally {
      setBusy(false);
    }
  }

  function moveSelectionToTrash() {
    return moveItemsToTrash(selectedItems);
  }

  function open(action: Exclude<DriveAction, { kind: 'trash' }>) {
    setNotice('');
    setDialog({ location: selectionLocation, action });
  }

  function startDrag(event: DragEvent, item: Item, standalone = false) {
    if (readOnly || !canWrite || busy || dialogAction || item.hidden || (!standalone && selected.has(item.id) && !canOrganize)) {
      event.preventDefault();
      return;
    }
    dragItems.current = !standalone && selected.has(item.id) ? selectedItems : [item];
    event.dataTransfer.effectAllowed = 'copyMove';
    event.dataTransfer.setData('application/x-outpost-drive-items', '');
  }

  function endDrag() {
    dragItems.current = [];
    setDropHighlight(undefined);
  }

  function dropTarget(destination?: string, ancestors: readonly string[] = [], scope = ''): DropTargetProps {
    const key = `${scope}:${destination ?? ''}`;
    function operation(event: DragEvent) {
      return !canDelete || event.altKey || event.ctrlKey ? 'copy' : 'move';
    }
    function accepts(event: DragEvent) {
      return canWrite && event.dataTransfer.types.includes('application/x-outpost-drive-items') &&
        canTransferTo(dragItems.current, destination, ancestors, operation(event));
    }
    function hasFiles(event: DragEvent) {
      return event.dataTransfer.types.includes('Files');
    }
    return {
      'data-drive-drop': !readOnly && dropHighlight === key || undefined,
      onDragOver: (event) => {
        const external = hasFiles(event);
        if (!external && !accepts(event)) return;
        event.preventDefault();
        event.stopPropagation();
        if (readOnly) {
          event.dataTransfer.dropEffect = 'none';
          return;
        }
        event.dataTransfer.dropEffect = external ? 'copy' : operation(event);
        if (!external || limit) setDropHighlight(key);
      },
      onDragLeave: (event) => {
        if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
        setDropHighlight((current) => current === key ? undefined : current);
      },
      onDrop: (event) => {
        if (hasFiles(event)) {
          event.preventDefault();
          event.stopPropagation();
          setDropHighlight(undefined);
          if (readOnly) {
            setNotice(backend === 's3' ? 'This Workspace uses read-only S3 storage.' : 'This Workspace uses read-only storage.');
            return;
          }
          if (!limit) {
            setNotice(uploadsLoading ? 'Upload availability is still loading. Try again in a moment.' : 'Uploads are currently unavailable.');
            return;
          }
          setNotice('');
          void droppedUploads(event.dataTransfer).then((sources) => enqueue(sources, destination)).catch(() => {
            setNotice('Could not read the dropped files or folders. Check that they are accessible and try again.');
          });
          return;
        }
        if (!accepts(event)) return;
        event.preventDefault();
        event.stopPropagation();
        const action = { kind: operation(event), items: dragItems.current } as const;
        endDrag();
        setBusy(true);
        setNotice('');
        void submit(action, destination).catch((error: unknown) => {
          setNotice(error instanceof APIError ? error.message : 'The storage operation failed. Check both folders before retrying.');
          return queryClient.invalidateQueries({ queryKey: ['drive', userID] });
        }).finally(() => setBusy(false));
      },
    };
  }
  const previousLocation = useRef(location);
  useEffect(() => {
    setDialog(undefined);
    setMovePicker(undefined);
    setShareDialog(undefined);
    setTagDialog(undefined);
    setTrashWarning(undefined);
    setPreviewID(undefined);
  }, [selectionLocation, previewFileID]);
  // A search result's path or Notes' Show in Drive lands here: page until the
  // folder lists the item (or runs out of pages), select and scroll it into
  // view without opening a preview, then drop the one-shot param from the URL.
  const handledSelect = useRef<string>(undefined);
  const requestedRevealPages = useRef<{ key: string; pages: number }>(undefined);
  useEffect(() => {
    const selectKey = selectRequest ? `${folder ?? ''}:${selectRequest}` : undefined;
    if (!selectKey) {
      handledSelect.current = undefined;
      requestedRevealPages.current = undefined;
      return;
    }
    const pages = query.data?.pages ?? [];
    const decision = decideRevealStep({
      targetId: selectRequest,
      disabled: searchActive || handledSelect.current === selectKey,
      ready: Boolean(showListing),
      items,
      cursors: pages.map((page) => page.next_cursor),
      hasNextPage: Boolean(query.hasNextPage),
      isFetching: query.isFetching,
      isFetchNextPageError: query.isFetchNextPageError,
    });
    if (decision.kind === 'wait') return;
    if (decision.kind === 'fetch-next') {
      const pageKey = `${selectKey}:${sort}:${order}:${prefs.showHidden ? 1 : 0}`;
      if (requestedRevealPages.current?.key === pageKey && requestedRevealPages.current.pages === pages.length) return;
      requestedRevealPages.current = { key: pageKey, pages: pages.length };
      void query.fetchNextPage();
      return;
    }
    handledSelect.current = selectKey;
    requestedRevealPages.current = undefined;
    if (decision.kind === 'select') {
      selection.setSingle(decision.id);
      scheduleFocusItem(decision.id, 'center');
    }
    void router.navigate({ to: '/drive', search: folder ? { folder } : {}, replace: true, resetScroll: false });
  }, [
    selectRequest,
    searchActive,
    showListing,
    items,
    query.data,
    query.hasNextPage,
    query.isFetching,
    query.isFetchNextPageError,
    query.fetchNextPage,
    sort,
    order,
    prefs.showHidden,
    selection.setSingle,
    folder,
    router,
  ]);
  // Where each place was scrolled to, so going back up lands where it was.
  const scrollPositions = useRef(new Map<string, number>());
  const placeKey = location ?? '';
  useEffect(() => {
    const scroller = scrollParent(title.current);
    // Note the place at the tap or key that leaves the folder: by the time a scroll event
    // comes, the router has already put the page at the top.
    const save = () => scrollPositions.current.set(placeKey, scroller.scrollTop);
    document.addEventListener('pointerdown', save, { capture: true, passive: true });
    document.addEventListener('keydown', save, { capture: true, passive: true });
    return () => {
      document.removeEventListener('pointerdown', save, { capture: true });
      document.removeEventListener('keydown', save, { capture: true });
    };
  }, [placeKey]);
  const previousSearchKey = useRef<string | undefined>(searchActive ? searchResults.selectionKey : undefined);
  useEffect(() => {
    const nextKey = searchActive ? searchResults.selectionKey : undefined;
    if (nextKey === previousSearchKey.current) return;
    previousSearchKey.current = nextKey;
    if (nextKey !== undefined) {
      scrollParent(title.current).scrollTop = 0;
    }
  }, [searchActive, searchResults.selectionKey]);
  useEffect(() => {
    if (location !== previousLocation.current && (inTrash || inShared || !query.isPending)) {
      const left = previousLocation.current;
      previousLocation.current = location;
      // Back up a level: the folder just left gets focus, at the scroll it had. Not a
      // hidden folder: hiding hidden files is what sends Drive up from one.
      if (left && !searchActive && items.some((item) => item.id === left && !item.hidden)) {
        const scroller = scrollParent(title.current);
        const top = scrollPositions.current.get(placeKey) ?? 0;
        scroller.scrollTop = top;
        focusItem(left, 20, 'nearest');
        // The router puts the page at the top after each step; put it back once that is done.
        const frame = requestAnimationFrame(() => { scroller.scrollTop = top; });
        return () => cancelAnimationFrame(frame);
      }
      if (!selectRequest) title.current?.focus();
    }
    // Runs when the place changes or finishes loading; the listing is read once then.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location, inTrash, inShared, query.isPending]);

  function updateSearch(next: DriveSearchParams) {
    const base = view ? { view } : folder ? { folder } : {};
    void router.navigate({ to: '/drive', search: { ...base, ...next }, replace: true });
  }

  function clearSearch() {
    const base = view ? { view } : folder ? { folder } : {};
    void router.navigate({ to: '/drive', search: base, replace: true });
  }

  function updateSearchSort(nextSort: DriveSearchSort) {
    updateSearch({ ...search, sort: nextSort === 'relevance' ? undefined : nextSort });
  }

  function toggleSidebarTag(tag: string) {
    const next = driveSidebarTagToggleSearch(
      { folder, view, ...search },
      tag,
    );
    void router.navigate({ to: '/drive', search: next, replace: searchActive });
  }

  function filterByTag(tag: string) {
    const next = driveTagFilterSearch(tag);
    if (!next.tags) return;
    void router.navigate({ to: '/drive', search: next });
  }

  const withinBulkLimit = selectedItems.length > 0 && selectedItems.length <= 100;
  const canTagSelection = withinBulkLimit && selectedItems.some((item) => !isNoteFolderMarkdown(item, noteFolders));
  const canShare = !!singleItem && !singleItem.hidden;
  const canDownload = canOrganize && withinBulkLimit;
  const canMutateSelection = canDownload && !selectedItems.some((item) => item.kind === 'folder' && item.path === 'Notes');
  const downloadLabel = selectedItems.length > 1 ? 'Download ZIP' : singleItem?.kind === 'folder' ? 'Download folder' : 'Download';
  const canDownloadFolder = !searchActive && !!folder && crumbs.at(-1)?.id === folder && !currentFolderHidden;
  const canCreate = canWrite && !!showListing && storageDestination;
  const canUpload = canCreate && !!limit;
  const canUploadAnywhere = canWrite && !!limit;
  const needsDestination = Boolean(view) || !storageDestination;
  const selectionBar = selectedItems.length > 0 && (!inTrash && !searchActive || selectableSearch);

  function openFilePickerFor(targetFolder?: string) {
    if (!canUploadAnywhere) return;
    uploadDestinationRef.current = { folder: targetFolder };
    filePicker.current?.click();
  }

  function openFolderPickerFor(targetFolder?: string) {
    if (!canUploadAnywhere) return;
    uploadDestinationRef.current = { folder: targetFolder };
    folderPicker.current?.click();
  }

  // Register Drive's Universal Create handlers (used by Workspace Header Split + New, `c`, and `create:`).
  const driveCreateRef = useRef({
    uploadFiles: () => {},
    uploadFolder: () => {},
    newFolder: (_seed?: CreateActionSeed) => {},
  });
  driveCreateRef.current = {
    uploadFiles: () => {
      if (!canUploadAnywhere) return;
      if (canUpload && !needsDestination) openFilePickerFor(folder);
      else setDestinationPrompt({ kind: 'files' });
    },
    uploadFolder: () => {
      if (!canUploadAnywhere) return;
      if (canUpload && !needsDestination) openFolderPickerFor(folder);
      else setDestinationPrompt({ kind: 'folder' });
    },
    newFolder: (seed?: CreateActionSeed) => {
      if (!canWrite || busy) return;
      const initialName = seed?.title?.trim() || undefined;
      if (canCreate && !needsDestination) startNewFolder(initialName);
      else setDestinationPrompt({ kind: 'new-folder', initialName });
    },
  };
  useEffect(() => registerCreateHandlers({
    'drive.upload': () => driveCreateRef.current.uploadFiles(),
    'drive.uploadFolder': () => driveCreateRef.current.uploadFolder(),
    'drive.newFolder': (seed) => driveCreateRef.current.newFolder(seed),
  }), []);

  useEffect(() => {
    const uploadDisabled = readOnly || !canWrite || !limit;
    const writeDisabled = readOnly || !canWrite || busy;
    const uploadHint = !uploadDisabled && needsDestination ? 'Choose destination folder' : undefined;
    const folderHint = !writeDisabled && needsDestination ? 'Choose destination folder' : undefined;
    useCreateRegistry.getState().setPillarAvailability('drive', {
      'drive.upload': { disabled: uploadDisabled, hint: uploadHint },
      'drive.uploadFolder': { disabled: uploadDisabled, hint: uploadHint },
      'drive.newFolder': { disabled: writeDisabled, hint: folderHint },
    });
  }, [readOnly, canWrite, limit, busy, needsDestination]);
  useEffect(() => () => useCreateRegistry.getState().clearPillarAvailability('drive'), []);

  // Cross-Pillar create requests landing on Drive prompt for the destination folder
  // so browser file-chooser activation runs inside the user's confirm click.
  const pendingCreate = useCreateRegistry((s) => s.pendingRequest);
  useEffect(() => {
    if (!pendingCreate || uploadsLoading) return;
    if (pendingCreate.action === 'drive.upload') {
      useCreateRegistry.getState().clearPendingCreate(pendingCreate.id);
      if (canUploadAnywhere) setDestinationPrompt({ kind: 'files' });
    } else if (pendingCreate.action === 'drive.uploadFolder') {
      useCreateRegistry.getState().clearPendingCreate(pendingCreate.id);
      if (canUploadAnywhere) setDestinationPrompt({ kind: 'folder' });
    } else if (pendingCreate.action === 'drive.newFolder') {
      useCreateRegistry.getState().clearPendingCreate(pendingCreate.id);
      if (canWrite && !busy) {
        const initialName = pendingCreate.seed?.title?.trim() || undefined;
        if (canCreate && !needsDestination) startNewFolder(initialName);
        else setDestinationPrompt({ kind: 'new-folder', initialName });
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingCreate, uploadsLoading, canUploadAnywhere, canWrite, canCreate, busy, needsDestination]);
  function changeSort(nextSort: DriveSort, nextOrder: DriveOrder) {
    setSorting({ location, sort: nextSort, order: nextOrder });
  }
  function selectAll(all: boolean, opts?: { touchMode?: boolean }) {
    selection.selectAll(all, opts);
  }
  function clearSelection() {
    title.current?.focus();
    selection.clear();
  }
  /*
   * Every name is a link to the item, so it can open in a new tab. A plain
   * click on a file opens the preview in place instead of navigating.
   */
  function renderItemName(item: Item, name: ReactNode, icon: ReactNode) {
    if (item.id === editingID) {
      return (
        <div className="drive-item-edit">{icon}
          <DriveNameEditor name={item.name} kind={item.kind} label={'Rename ' + item.name}
            save={(value) => saveName({ kind: 'rename', item }, value)} cancel={() => {
              setEditing(undefined);
              requestAnimationFrame(() => focusItem(item.id));
            }} />
        </div>
      );
    }
    const content = <>{icon}{name}</>;
    if (item.kind === 'folder') {
      return <FolderLink folder={item.id} className="drive-item-name" label={item.name}>{content}</FolderLink>;
    }
    if (editMarkdown(item)) {
      return isPathInNoteFolders(item.path, noteFolders)
        ? <Link to="/notes/$noteId" params={{ noteId: item.id }} className="drive-item-name" aria-label={item.name} draggable={false}>{content}</Link>
        : <Link to="/drive" search={{ folder: item.parent_id || undefined, file: item.id }} className="drive-item-name" aria-label={item.name} draggable={false}>{content}</Link>;
    }
    return (
      <Link to="/drive" search={{ folder: item.parent_id || undefined, preview: item.id, hidden: item.hidden || undefined }}
        className="drive-item-name" aria-label={item.name} draggable={false} onClick={(event) => {
          if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
          event.preventDefault();
          openItem(item);
        }}>{content}</Link>
    );
  }

  function shareItem(item: Item) {
    setNotice('');
    setShareDialog({ location: selectionLocation, item });
  }
  function openTagDialog(targetItems: Item[]) {
    if (targetItems.length === 0 || targetItems.length > 100) return;
    setNotice('');
    setTagDialog({ location: selectionLocation, items: targetItems });
  }
  function shareSelection() {
    if (!singleItem) return;
    shareItem(singleItem);
  }
  function canMutateItem(item: Item) {
    return !item.hidden && !(item.kind === 'folder' && item.path === 'Notes');
  }
  function downloadSelection() {
    const href = singleItem ? downloadItemURL(singleItem.id) : downloadSelectionURL(selectedItems.map((item) => item.id));
    void download.start(href);
  }
  const sidebarFolderActions = defineContextMenuActions<Item>([
    {
      id: 'open',
      label: 'Open',
      onSelect: ({ target }) => openItem(target),
    },
    {
      id: 'star',
      label: ({ target }) => (target.starred ? 'Unstar' : 'Star'),
      disabled: () => stars.isPending,
      onSelect: ({ target }) => stars.mutate({ items: [target], starred: !target.starred, showHidden: prefs.showHidden }),
    },
    {
      id: 'tag',
      label: 'Tag…',
      disabled: () => busy,
      onSelect: ({ target }) => openTagDialog([target]),
    },
    {
      id: 'rename',
      label: 'Rename',
      visible: canDelete,
      disabled: ({ target }) => busy || !canMutateItem(target),
      onSelect: ({ target }) => open({ kind: 'rename', item: target }),
    },
    {
      id: 'move',
      label: 'Move to…',
      visible: canDelete,
      disabled: ({ target }) => busy || !canMutateItem(target),
      onSelect: ({ target }) => open({ kind: 'move', items: [target] }),
    },
    {
      id: 'download',
      label: 'Download folder',
      disabled: ({ target }) => target.hidden || download.checking,
      onSelect: ({ target }) => void download.start(downloadItemURL(target.id)),
    },
    {
      id: 'share',
      label: 'Share',
      disabled: ({ target }) => busy || target.hidden,
      onSelect: ({ target }) => shareItem(target),
    },
    {
      id: 'trash',
      label: 'Move to Trash',
      visible: canDelete,
      tone: 'danger',
      separatorBefore: true,
      disabled: ({ target }) => busy || !canMutateItem(target),
      onSelect: ({ target }) => void moveItemsToTrash([target]),
    },
  ]);
  const driveTasks = useAddToTasksController(userID, null);
  const itemActions = <>
    {singleItem && <MenuItem className="menu-item" onClick={() => openItem(singleItem)}>Open</MenuItem>}
    {phone && selectableList && (
      <MenuItem className="menu-item" onClick={() => {
        keepRowSelection.current = true;
        selection.enterTouchMode(singleItem?.id);
      }}>Select</MenuItem>
    )}
    {selectedItems.length > 0 && <MenuItem className="menu-item" disabled={stars.isPending || !withinBulkLimit}
      onClick={() => stars.mutate({ items: selectedItems, starred: !selectedItems.every((item) => item.starred) })}>
      {selectedItems.every((item) => item.starred) ? 'Unstar' : 'Star'}
    </MenuItem>}
    {selectedItems.length > 0 && <MenuItem className="menu-item" disabled={busy || !canTagSelection}
      data-testid="drive-menu-tag" onClick={() => openTagDialog(selectedItems)}>Tag…</MenuItem>}
    {canDelete && <MenuItem className="menu-item" disabled={busy || !singleItem || !canMutateSelection}
      onClick={() => singleItem && startRename(singleItem)}>Rename</MenuItem>}
    {canDelete && <MenuItem className="menu-item" disabled={busy || !canMutateSelection}
      onClick={() => open({ kind: 'move', items: selectedItems })}>Move to…</MenuItem>}
    {canWrite && <MenuItem className="menu-item" disabled={busy || !canOrganize || !withinBulkLimit}
      onClick={() => open({ kind: 'copy', items: selectedItems })}>Copy to…</MenuItem>}
    <MenuItem className="menu-item" disabled={!canDownload || download.checking} onClick={downloadSelection}>{downloadLabel}</MenuItem>
    <MenuItem className="menu-item" disabled={busy || !canShare} onClick={shareSelection}>Share</MenuItem>
    {singleItem && singleItem.kind === 'file' && !singleItem.hidden && (
      <>
        <MenuSeparator className="drive-menu-separator" />
        <MenuItem
          className="menu-item"
          data-testid="drive-menu-add-to-tasks-new"
          onClick={() => driveTasks.startNewTask({ kind: 'file', id: singleItem.id, title: singleItem.name })}
        >
          Add to Tasks: New task
        </MenuItem>
        <MenuItem
          className="menu-item"
          data-testid="drive-menu-add-to-tasks-existing"
          onClick={() => driveTasks.openExistingPicker({ kind: 'file', id: singleItem.id, title: singleItem.name })}
        >
          Add to a task…
        </MenuItem>
      </>
    )}
    {canDelete && <>
      <MenuSeparator className="drive-menu-separator" />
      <MenuItem className="menu-item drive-menu-danger" disabled={busy || !canMutateSelection}
        onClick={() => void moveSelectionToTrash()}>Move to Trash</MenuItem>
    </>}
  </>;

  /** A row its ⋯ menu selected goes back to unselected, unless the menu's Select kept it. */
  function releaseAfterMenu(id: string) {
    if (keepRowSelection.current) {
      keepRowSelection.current = false;
      return;
    }
    selection.deselect(id);
  }

  const activeFolderID = !view && !searchActive ? folder : undefined;
  const activeAncestors = activeFolderID ? crumbs.filter((crumb) => crumb.id !== activeFolderID).map((crumb) => crumb.id) : [];

  const viewsNav = (
    <div className="drive-sidebar">
      <nav className="drive-views" aria-label="Drive views">
        <FolderLink className="drive-tree-link drive-tree-root" dropTarget={dropTarget} dropScope="views" current={view || searchActive ? undefined : folder ? 'location' : 'page'}><HardDrive size={16} strokeWidth={1.5} aria-hidden="true" />All files</FolderLink>
        <FolderLink view="recent" className="drive-tree-link drive-tree-root"><Clock size={16} strokeWidth={1.5} aria-hidden="true" />Recent</FolderLink>
        <FolderLink view="starred" className="drive-tree-link drive-tree-root"><Star size={16} strokeWidth={1.5} aria-hidden="true" />Starred</FolderLink>
        <FolderLink view="shared" className="drive-tree-link drive-tree-root"><Link2 size={16} strokeWidth={1.5} aria-hidden="true" />Shared</FolderLink>
        {canDelete && <FolderLink view="trash" className="drive-tree-link drive-tree-root"><Trash2 size={16} strokeWidth={1.5} aria-hidden="true" />Trash</FolderLink>}
      </nav>
      <DriveFolderTree
        userID={userID}
        activeFolderID={activeFolderID}
        activeAncestors={activeAncestors}
        showHidden={prefs.showHidden}
        dropTarget={dropTarget}
        startDrag={(event, item) => startDrag(event, item, true)}
        endDrag={endDrag}
        readOnly={readOnly}
        folderActions={sidebarFolderActions}
        compact={phone}
      />
      <DriveTagBrowser
        userID={userID}
        selected={search.tags ?? []}
        onToggle={toggleSidebarTag}
      />
    </div>
  );
  const settingsFooter = <SidebarSettingsLink to="/settings/storage" label="Drive settings" testID="drive-settings-link" />;
  const detailsShortcut = shortcutBinding('drive.details', prefs.shortcuts);
  const moveShortcut = shortcutBinding('drive.move', prefs.shortcuts);
  const trashShortcut = shortcutBinding('drive.trash', prefs.shortcuts);
  const parentCrumb = crumbs.length > 1 ? crumbs.at(-2) : undefined;
  const backTo = phone && folder && !view && !searchActive ? { id: parentCrumb?.id, name: parentCrumb?.name ?? 'All files' } : undefined;

  const showBrowserChrome = !editingMarkdown && !(inTrash && !canDelete);
  const searchFilterMenu = (
    <DriveSearchFilterMenu params={search} inTrash={inTrash} allowTrash={canDelete}
      onChange={updateSearch} onClear={clearSearch} />
  );

  const selectionControls = (
    <IconToolbar label="Selection actions" className="drive-selection">
      {!selection.touchMode && <IconButton icon={X} label="Clear selection" onClick={clearSelection} />}
      <SelectionCount
        count={selectedItems.length}
        touchMode={selection.touchMode}
        onDone={clearSelection}
        className="drive-selection-count"
      />
      <IconButton icon={Download} label={downloadLabel} disabled={!canDownload || download.checking} onClick={downloadSelection} />
      <IconButton icon={Tag} label="Tag…" disabled={busy || !canTagSelection} data-testid="drive-selection-tag" onClick={() => openTagDialog(selectedItems)} />
      {canShare && <IconButton icon={Link2} label="Share" disabled={busy} onClick={shareSelection} />}
      {canDelete && !searchActive && <IconButton icon={FolderInput} label="Move" aria-label="Move to…" shortcut={moveShortcut} disabled={busy || !canMutateSelection}
        onClick={() => open({ kind: 'move', items: selectedItems })} />}
      {canDelete && !searchActive && <IconButton icon={Trash2} label="Move to Trash" tone="danger" shortcut={trashShortcut} disabled={busy || !canMutateSelection}
        onClick={() => void moveSelectionToTrash()} />}
      <Menu side="bottom" label="Selection options" finalFocus={nameEditorFocus} trigger={<MenuTrigger render={<IconButton icon={Ellipsis} label="More" />} />}>
        {singleItem && <MenuItem className="menu-item" onClick={() => openItem(singleItem)}>Open</MenuItem>}
        {canDelete && <MenuItem className="menu-item" disabled={busy || !singleItem || !canMutateSelection}
          onClick={() => singleItem && startRename(singleItem)}>Rename</MenuItem>}
        {canDelete && searchActive && <MenuItem className="menu-item" disabled={busy || !canMutateSelection}
          onClick={() => open({ kind: 'move', items: selectedItems })}>Move to…</MenuItem>}
        {canWrite && <MenuItem className="menu-item" disabled={busy || !canOrganize || !withinBulkLimit}
          onClick={() => open({ kind: 'copy', items: selectedItems })}>Copy to…</MenuItem>}
        <MenuItem className="menu-item" disabled={stars.isPending || !withinBulkLimit}
          onClick={() => stars.mutate({ items: selectedItems, starred: !selectedItems.every((item) => item.starred) })}>
          {selectedItems.every((item) => item.starred) ? 'Unstar selection' : 'Star selection'}
        </MenuItem>
        {items.length > selectedItems.length && <MenuItem className="menu-item" onClick={() => selectAll(true)}>Select all</MenuItem>}
        {canDownloadFolder && <MenuItem className="menu-item" disabled={download.checking}
          onClick={() => void download.start(downloadItemURL(folder))}>Download this folder</MenuItem>}
        {canDelete && searchActive && <MenuItem className="menu-item drive-menu-danger" disabled={busy || !canMutateSelection}
          onClick={() => void moveSelectionToTrash()}>Move to Trash</MenuItem>}
      </Menu>
    </IconToolbar>
  );

  const driveBar = !showBrowserChrome ? undefined : phone ? (
    // One row on a phone: back (or the Drive views), the place's name, search, add and one menu.
    <div className="drive-phone-header">
      {backTo ? (
        <Tip side="bottom" label={'Back to ' + backTo.name}>
          <Link to="/drive" search={{ folder: backTo.id }} className="icon-button drive-phone-back" aria-label={'Back to ' + backTo.name}>
            <ChevronLeft size={16} strokeWidth={1.5} aria-hidden="true" />
          </Link>
        </Tip>
      ) : <IconButton icon={Library} label="Drive views" aria-haspopup="dialog" onClick={() => setViewsOpen(true)} />}
      <h2 id="drive-folder-title" ref={title} tabIndex={-1}>
        <bdi>{paneHeading}</bdi>
      </h2>
      {!inShared && searchFilterMenu}
      {!inTrash && !inShared && !searchActive && <Menu side="bottom" label="Folder options"
        trigger={<MenuTrigger render={<IconButton icon={Ellipsis} label="Folder options" />} />}>
        <DriveSortChoices sort={sort} order={order} setSort={changeSort} />
        <MenuSeparator className="drive-menu-separator" />
        <DriveViewChoices layout={layout} folderLayout={view || !showListing ? undefined : folderLayout}
          effectiveLayout={fallbackLayout} fallback={prefs.fallback} showHidden={prefs.showHidden} disabled={!prefs.canSave}
          setFolderLayout={prefs.setFolderLayout} setFallback={prefs.setFallback} setHidden={setHidden} />
        <MenuSeparator className="drive-menu-separator" />
        <MenuItem className="menu-item" disabled={items.length === 0} onClick={() => selectAll(true, { touchMode: true })}>Select all</MenuItem>
        {canDownloadFolder && <MenuItem className="menu-item" disabled={download.checking}
          onClick={() => void download.start(downloadItemURL(folder))}>Download this folder</MenuItem>}
        <MenuItem className="menu-item" onClick={toggleDetails}>{detailsOpen ? 'Hide details' : 'Details'}</MenuItem>
      </Menu>}
    </div>
  ) : !inShared ? (
    <div className="drive-toolbar" data-mode={inTrash ? 'trash' : searchActive ? 'search' : undefined} role="group" aria-label="Drive controls">
      <div className="drive-toolbar-end">
        {!inTrash && !searchActive && layout === 'grid' && <DriveSortMenu sort={sort} order={order} setSort={changeSort} />}
        {!inTrash && (
          <DriveViewMenu layout={layout} folderLayout={view || searchActive || !showListing ? undefined : folderLayout}
            effectiveLayout={fallbackLayout} fallback={prefs.fallback} showHidden={prefs.showHidden} disabled={!prefs.canSave}
            setFolderLayout={prefs.setFolderLayout} setFallback={prefs.setFallback} setHidden={setHidden} />
        )}
        {!inTrash && (
          <DetailsButton detailsID={detailsID} detailsOpen={detailsOpen} toggleDetails={toggleDetails} detailsButton={detailsButton} shortcut={detailsShortcut} />
        )}
        {!inTrash && (
          <Menu side="bottom" trigger={<MenuTrigger render={<IconButton icon={Ellipsis} label="More" />} />}>
            <MenuItem className="menu-item" disabled={items.length === 0} onClick={() => selectAll(true)}>Select all</MenuItem>
            {canDownloadFolder && <MenuItem className="menu-item" disabled={download.checking}
              onClick={() => void download.start(downloadItemURL(folder))}>Download this folder</MenuItem>}
          </Menu>
        )}
        {searchFilterMenu}
      </div>
    </div>
  ) : undefined;

  const driveSelectionBar = showBrowserChrome && selectionBar ? (
    <div className="drive-toolbar" data-mode={searchActive ? 'search' : undefined} role="group" aria-label="Drive controls">
      {phone && (
        <h2 id="drive-folder-title" ref={title} tabIndex={-1} className="sr-only">
          <bdi>{paneHeading}</bdi>
        </h2>
      )}
      {selectionControls}
      {!phone && (
        <div className="drive-toolbar-end">
          <DetailsButton detailsID={detailsID} detailsOpen={detailsOpen} toggleDetails={toggleDetails} detailsButton={detailsButton} shortcut={detailsShortcut} />
        </div>
      )}
    </div>
  ) : null;

  return (
    <PillarLayout
      pillar={drive}
      barLayout="single"
      hideTopBar={phone && !showBrowserChrome}
      sidebar={phone ? undefined : viewsNav}
      sidebarFooter={phone ? undefined : settingsFooter}
      bar={driveBar}
      selectionBar={driveSelectionBar}
    >
      {canUploadAnywhere && <>
        <input ref={filePicker} type="file" multiple hidden aria-label="Files to upload" onChange={(event) => {
          const explicit = uploadDestinationRef.current;
          uploadDestinationRef.current = null;
          const destination = explicit ? explicit.folder : (!view ? folder : undefined);
          enqueue(pickedUploads(event.currentTarget.files), destination);
          event.currentTarget.value = '';
        }} />
        <input ref={folderPicker} type="file" webkitdirectory="" hidden aria-label="Folder to upload" onChange={(event) => {
          const explicit = uploadDestinationRef.current;
          uploadDestinationRef.current = null;
          const destination = explicit ? explicit.folder : (!view ? folder : undefined);
          enqueue(pickedUploads(event.currentTarget.files), destination);
          event.currentTarget.value = '';
        }} />
      </>}
      {destinationPrompt && (
        <DriveFolderDialog
          userID={userID}
          title={
            destinationPrompt.kind === 'files'
              ? 'Upload files to folder'
              : destinationPrompt.kind === 'folder'
                ? 'Upload folder to…'
                : 'New folder location'
          }
          confirmLabel={
            destinationPrompt.kind === 'files'
              ? 'Choose files…'
              : destinationPrompt.kind === 'folder'
                ? 'Choose folder…'
                : 'Continue'
          }
          testID="drive-upload-destination-dialog"
          close={() => setDestinationPrompt(undefined)}
          submit={(chosenFolder) => {
            if (destinationPrompt.kind === 'files') openFilePickerFor(chosenFolder);
            else if (destinationPrompt.kind === 'folder') openFolderPickerFor(chosenFolder);
            else open({ kind: 'new-folder', parent: chosenFolder, initialName: destinationPrompt.initialName });
            return Promise.resolve();
          }}
        />
      )}
      {dialogAction && <DriveOrganizeDialog userID={userID} action={dialogAction}
        close={() => setDialog(undefined)} submit={submit} sheet={phone}
        refresh={() => queryClient.invalidateQueries({ queryKey: ['drive', userID] })} />}
      {movePickerItems && <DriveMoveFilterDialog userID={userID} items={movePickerItems}
        close={() => setMovePicker(undefined)}
        submit={(destination) => submit({ kind: 'move', items: movePickerItems }, destination)}
        refresh={() => queryClient.invalidateQueries({ queryKey: ['drive', userID] })} />}
      {shareDialogItem && <DriveShareDialog userID={userID} item={shareDialogItem} close={() => setShareDialog(undefined)} />}
      {tagDialogItems && (
        <DriveTagActionDialog
          userID={userID}
          targets={tagDialogItems}
          noteFolders={noteFolders}
          showHidden={searchActive ? Boolean(search.hidden) : prefs.showHidden}
          onComplete={(result) => {
            const skipped = result.skipped_item_ids?.length ?? 0;
            if (skipped > 0) {
              setNotice(
                skipped === 1
                  ? 'Tags updated. 1 Markdown file in Notes was skipped.'
                  : `Tags updated. ${skipped} Markdown files in Notes were skipped.`,
              );
            }
          }}
          onClose={() => setTagDialog(undefined)}
        />
      )}
      {pendingTrashWarning && <TrashRevokeWarningDialog items={pendingTrashWarning.items} impact={pendingTrashWarning.impact}
        busy={busy} close={() => setTrashWarning(undefined)}
        confirm={() => void commitMoveToTrash(pendingTrashWarning.items)} />}
      {inTrash && !canDelete ? <DriveTrash userID={userID} title={title} readOnly /> : editingMarkdown ? (
        <NoteEditorPane
          key={editingMarkdown}
          userID={userID}
          itemID={editingMarkdown}
          surface="drive"
          backFolder={folder}
          onFilterTag={filterByTag}
        />
      ) : <section className="work-surface drive-browser" aria-labelledby="drive-folder-title"
        {...(storageDestination && !searchActive ? dropTarget(folder, [...trail], 'surface') : undefined)}>
        {!phone && (!view && !searchActive ? <DriveTitle crumbs={crumbs} dropTarget={dropTarget} titleRef={title} /> : (
          <h2 id="drive-folder-title" ref={title} tabIndex={-1}>
            <bdi>{paneHeading}</bdi>
          </h2>
        ))}
        {previewFileID && !previewItem && (previewQuery.isPending || isIndexing(previewQuery.error)
          ? <p>Opening file…</p>
          : <p role="status">Could not open this file.</p>)}
        {!inTrash && !inShared && <>
        {selectedItems.length > 100 && <p role="status">Select up to 100 items for a bulk action.</p>}
        {(prefs.error || stars.error) && <p className="inline-error" role="alert">{(prefs.error ?? stars.error)?.message}</p>}
        <p className="drive-notice" role="status">{notice}</p>
        </>}
        {searchActive ? (
          <div ref={listContainerRef} className="drive-search-list" onKeyDown={onSearchListKeyDown}>
            <DriveSearchResults results={searchResults} selection={selectableSearch ? selection : undefined}
              contextActions={itemActions} renderName={(item, name) => renderItemName(item, name, <FileIcon item={item} size={16} />)} onSortChange={updateSearchSort}
              compact={phone} releaseAfterMenu={phone ? releaseAfterMenu : undefined}
              onTagClick={filterByTag}
              scope={folder && !inTrash && search.scope !== 'trash' ? {
                folderLabel: crumbs.at(-1)?.name ?? 'This folder',
                inFolder: search.scope === 'folder',
                set: (inFolder) => updateSearch({ ...search, scope: inFolder ? 'folder' : undefined }),
              } : undefined} />
          </div>
        ) : inShared ? <ShareLinkList userID={userID} /> : inTrash ? <DriveTrash userID={userID} title={title} compact={phone} /> : <>
        <div className="drive-status-row">
          <DriveWatchAlert userID={userID} />
          {readOnly && (
            <span className="drive-readonly" data-testid="drive-readonly">
              {backend === 's3' ? 'Read-only S3 storage' : 'Read-only storage'}
            </span>
          )}
        </div>
        {query.isPending && <p>Loading files…</p>}
        {indexing && <p role="status">Indexing files…</p>}
        {query.isError && !indexing && !showListing && !unavailable && (
          <>
            <p role="status">{missing ? 'This folder is no longer available.' : 'Could not load files.'}</p>
            {missing
              ? <FolderLink className="drive-back">Back to Drive</FolderLink>
              : <button type="button" className="secondary-button" onClick={() => void query.refetch()}>Try again</button>}
          </>
        )}
        <div className="drive-content" data-inspector={detailsOpen || undefined}>
          <div ref={listContainerRef} className="drive-entries" onKeyDown={onListKeyDown}>
            {showListing && (items.length > 0 || draftFolder ? (
              <DriveEntries items={items} label={label} layout={layout} sort={sort} order={order}
                selection={selection} contextActions={itemActions} startDrag={startDrag} endDrag={endDrag} readOnly={readOnly}
                starsPending={stars.isPending} toggleStar={(item) => stars.mutate({ items: [item], starred: !item.starred })}
                dropTarget={dropTarget} ancestors={[...trail]} renderName={(item) => renderItemName(item, <ItemName name={item.name} kind={item.kind} />, entryIcon(item))}
                setSort={changeSort} editingID={editingID}
                compact={phone} releaseAfterMenu={phone ? releaseAfterMenu : undefined}
                onTagClick={filterByTag}
                draft={draftFolder ? (
                  <div className="drive-item-edit"><FileIcon item={{ kind: 'folder', name: '' }} size={layout === 'grid' ? 36 : 18} />
                    <DriveNameEditor kind="folder" label="New folder name" initialValue={editing?.initialName}
                      save={(value) => saveName({ kind: 'new-folder', parent: folder }, value)}
                      cancel={() => setEditing(undefined)} />
                  </div>
                ) : undefined} />
            ) : !query.hasNextPage && <p>{view === 'starred' ? 'No starred items yet.' : view === 'recent' ? 'No recent files yet.' : 'This folder is empty.'}</p>)}
            {showListing && (
              <ListEnd
                list={query}
                loading="Loading more files…"
                error="Could not load more files."
                end={query.data.pages.length > 1 ? 'No more files' : undefined}
                testID="drive-list-end"
              />
            )}
          </div>
          {detailsOpen && <DetailsInspector id={detailsID} userID={userID} item={singleItem} noteFolders={noteFolders} close={closeDetails}
            onShare={(item) => setShareDialog({ location: selectionLocation, item })} footer={
              <>
                {singleItem && singleItem.kind === 'file' && !singleItem.hidden && (
                  <LinkedTasksList
                    userID={userID}
                    kind="file"
                    targetID={singleItem.id}
                    hideWhenEmpty={false}
                    emptyText="No linked tasks."
                    compact
                    testID="drive-details-linked-tasks"
                    headerAction={
                      <AddToTasksMenu
                        userID={userID}
                        target={{ kind: 'file', id: singleItem.id, title: singleItem.name }}
                        variant="compact"
                        testID="drive-details-add-to-tasks"
                      />
                    }
                  />
                )}
                <DriveWatchDetails userID={userID} />
              </>
            } />}
        </div>
        </>}
        {previewItem && !uploadsLoading && <DriveFilePreviewer userID={userID} items={previewFiles} active={previewItem}
          onSelect={setPreviewID} close={() => {
            const id = previewItem.id;
            setPreviewID(undefined);
            // Back to the row of the file shown last, which may not be the one opened,
            // unless the user already moved focus into the header, rail, or another dialog.
            requestAnimationFrame(() => {
              if (document.activeElement?.closest('.workspace-header, .rail, dialog[open], [role="dialog"]')) return;
              focusItem(id);
            });
            if (previewFileID) void router.navigate({ to: '/drive', search: { folder, view }, replace: true });
          }} />}
        {phone && viewsOpen && <Sheet title="Drive" testID="drive-views" close={() => setViewsOpen(false)}>
          {/* Choosing a place closes the sheet. */}
          <div className="drive-views-sheet" onClick={(event) => { if ((event.target as Element).closest('a')) setViewsOpen(false); }}>
            {viewsNav}
            <div className="sidebar-settings-footer">{settingsFooter}</div>
          </div>
        </Sheet>}
      </section>}
    </PillarLayout>
  );
}

/** The element that scrolls the Drive page: the nearest scrolling ancestor, or the document. */
function scrollParent(from: Element | null): Element {
  for (let node = from?.parentElement; node; node = node.parentElement) {
    const { overflowY } = getComputedStyle(node);
    if (overflowY === 'auto' || overflowY === 'scroll') return node;
  }
  return document.scrollingElement ?? document.documentElement;
}
