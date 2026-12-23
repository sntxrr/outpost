import { Link } from '@tanstack/react-router';
import { ChevronRight, Ellipsis, Folder, Pin } from 'lucide-react';
import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState, type DragEvent, type MutableRefObject, type ReactNode } from 'react';
import { APIError } from '../api/result';
import type { SelectionController } from '../components/selection';
import { ContextMenu, ContextMenuActionList, defineContextMenuActions } from '../components/ui/context-menu';
import { IconButton, Tip } from '../components/ui/icon-button';
import { ListEnd, type PagedList } from '../components/ui/list-end';
import { Menu, MenuTrigger } from '../components/ui/menu';
import { RelativeTime } from '../components/ui/relative-time';
import { isIndexing, useListing } from '../drive/listing';
import type { ListedNote, NoteFolder } from './api';
import { NoteContextMenu, NoteMenuButton, type NoteMenuActions } from './note-actions';

const NotePreviewText = lazy(() => import('./note-preview'));

/** What the folders pane shows: every note, recent notes, pinned notes, or one folder's own notes. */
export type NotesView = { kind: 'all' } | { kind: 'recent' } | { kind: 'pinned' } | { kind: 'folder'; folder: NoteFolder };

/** A folder node in the Notes sidebar tree, carrying Drive's `has_subfolders` flag when known. */
export interface TreeNoteFolder extends NoteFolder {
  has_subfolders?: boolean;
}

export interface FolderMenuTarget {
  folder: TreeNoteFolder;
  newNote?: () => void;
  newSubfolder?: () => void;
  startRename?: () => void;
  move?: () => void;
  showInDrive?: () => void;
  remove?: () => void;
}

export const folderMenuActions = defineContextMenuActions<FolderMenuTarget>([
  {
    id: 'new-note',
    label: 'New note',
    scope: 'single',
    visible: ({ target }) => Boolean(target.newNote),
    onSelect: ({ target }) => target.newNote?.(),
  },
  {
    id: 'new-subfolder',
    label: 'New subfolder',
    scope: 'single',
    visible: ({ target }) => Boolean(target.newSubfolder),
    onSelect: ({ target }) => target.newSubfolder?.(),
  },
  { kind: 'separator', id: 'sep-manage' },
  {
    id: 'rename',
    label: 'Rename',
    scope: 'single',
    visible: ({ target }) => Boolean(target.startRename),
    onSelect: ({ target }) => target.startRename?.(),
  },
  {
    id: 'move',
    label: 'Move…',
    scope: 'single',
    visible: ({ target }) => Boolean(target.move),
    onSelect: ({ target }) => target.move?.(),
  },
  {
    id: 'show-in-drive',
    label: 'Show in Drive',
    scope: 'single',
    visible: ({ target }) => Boolean(target.showInDrive),
    onSelect: ({ target }) => target.showInDrive?.(),
  },
  {
    id: 'delete',
    label: 'Move to Trash',
    scope: 'single',
    tone: 'danger',
    separatorBefore: true,
    visible: ({ target }) => Boolean(target.remove),
    onSelect: ({ target }) => target.remove?.(),
  },
]);

function hasFolderMenuActions(target: FolderMenuTarget): boolean {
  return Boolean(
    target.newNote ||
    target.newSubfolder ||
    target.startRename ||
    target.move ||
    target.showInDrive ||
    target.remove,
  );
}

function hasFolderOverlayOrInput(): boolean {
  return Boolean(
    document.querySelector('.notes-rename-folder input, .notes-new-folder-form input, dialog[open], [role="dialog"], [role="alertdialog"]'),
  );
}

function wrapFolderMenuTarget(target: FolderMenuTarget, skipFinalFocus: () => void): FolderMenuTarget {
  return {
    folder: target.folder,
    newNote: target.newNote ? () => { skipFinalFocus(); target.newNote!(); } : undefined,
    newSubfolder: target.newSubfolder ? () => { skipFinalFocus(); target.newSubfolder!(); } : undefined,
    startRename: target.startRename ? () => { skipFinalFocus(); target.startRename!(); } : undefined,
    move: target.move ? () => { skipFinalFocus(); target.move!(); } : undefined,
    showInDrive: target.showInDrive ? () => { skipFinalFocus(); target.showInDrive!(); } : undefined,
    remove: target.remove,
  };
}

export interface FolderNavigation {
  userID: string;
  /** The selected folder's ID, when a folder (not All notes) is selected. */
  selectedID?: string;
  /** Folders that must stay open so the selected folder shows. */
  ancestors: ReadonlySet<string>;
  open: Record<string, boolean>;
  counts: ReadonlyMap<string, number>;
  /** Whether the Workspace allows dragging folders to move them. */
  canDrag?: boolean;
  /** The folder currently hovered as a valid drop target. */
  dropTargetID?: string;
  /** Suppress right-click menu on compact touch screens. */
  compact?: boolean;
  select: (folder: NoteFolder) => void;
  toggle: (folder: NoteFolder, expanded: boolean) => void;
  clearOpen?: (id: string) => void;
  startFolderDrag?: (event: DragEvent, folder: NoteFolder & { parent_id?: string }, top: boolean) => void;
  endDrag?: () => void;
  dragOver: (event: DragEvent, folder: NoteFolder, ancestors: readonly string[]) => void;
  dragLeave?: (event: DragEvent, folder: NoteFolder) => void;
  drop: (event: DragEvent, folder: NoteFolder, ancestors: readonly string[]) => void;
  /** Creates a new note inside the folder; omitted when the Workspace is read-only. */
  newNote?: (folder: NoteFolder) => void;
  /** Opens the new-subfolder flow inside the folder; omitted when the Workspace is read-only. */
  newSubfolder?: (folder: NoteFolder) => void;
  /** Renames a folder inline; omitted when the Workspace is read-only. Rejects with the reason. */
  rename?: (folder: NoteFolder, name: string) => Promise<void>;
  /** Opens a rename dialog instead of inline rename (used inside the narrow folder picker popover). */
  openRenameDialog?: (folder: NoteFolder) => void;
  /** Opens the Move dialog for a folder; omitted when the Workspace is read-only. */
  move?: (folder: NoteFolder & { parent_id?: string }) => void;
  /** Opens the folder in Drive. */
  showInDrive?: (folder: NoteFolder) => void;
  /** Moves a folder to Trash, with Undo; omitted when the Workspace is read-only. */
  remove?: (folder: NoteFolder) => void;
}

/** `top` marks the registered Note Folders, which start open. */
export function NoteFolderTree({ folders, nav, top = false }: {
  folders: readonly TreeNoteFolder[];
  nav: FolderNavigation;
  top?: boolean;
}) {
  const [renamingID, setRenamingID] = useState<string>();
  const registryRef = useRef(new Map<string, FolderMenuTarget>());
  const contextSkipFocusRef = useRef(false);

  const tree = (
    <NoteFolderBranchList
      folders={folders}
      nav={nav}
      top={top}
      branchAncestors={[]}
      renamingID={renamingID}
      setRenamingID={setRenamingID}
      registryRef={registryRef}
    />
  );

  if (!top) return tree;

  return (
    <ContextMenu<FolderMenuTarget>
      triggerClassName="notes-tree-context"
      actions={folderMenuActions}
      label={(state) => (state ? `Actions for folder ${state.target.folder.name}` : 'Folder actions')}
      markTarget
      suppressTouch={Boolean(nav.compact)}
      ignoreTouchEvents
      focusSelector=".notes-folder-button"
      onOpenChange={(open) => {
        if (open) contextSkipFocusRef.current = false;
      }}
      finalFocus={(state) => {
        if (contextSkipFocusRef.current) {
          contextSkipFocusRef.current = false;
          return false;
        }
        if (hasFolderOverlayOrInput()) {
          return false;
        }
        const button = state?.element.querySelector<HTMLElement>('.notes-folder-button');
        return button?.isConnected ? button : true;
      }}
      resolveTarget={(event) => {
        const target = event.target;
        const el = target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
        const row = el?.closest<HTMLElement>('.notes-tree-row[data-folder-id]') ?? null;
        const id = row?.dataset.folderId;
        if (!row || !id) return null;
        const entry = registryRef.current.get(id);
        if (!entry || !hasFolderMenuActions(entry)) return null;
        return {
          id,
          element: row,
          target: wrapFolderMenuTarget(entry, () => {
            contextSkipFocusRef.current = true;
          }),
        };
      }}
    >
      {tree}
    </ContextMenu>
  );
}

function NoteFolderBranchList({ folders, nav, top, parentID, branchAncestors, renamingID, setRenamingID, registryRef }: {
  folders: readonly TreeNoteFolder[];
  nav: FolderNavigation;
  top: boolean;
  parentID?: string;
  branchAncestors: readonly string[];
  renamingID?: string;
  setRenamingID: (id: string | undefined) => void;
  registryRef: MutableRefObject<Map<string, FolderMenuTarget>>;
}) {
  return (
    <ul className="notes-tree">
      {folders.map((folder) => (
        <NoteFolderBranch
          key={folder.id}
          folder={folder}
          nav={nav}
          top={top}
          parentID={parentID}
          branchAncestors={branchAncestors}
          renamingID={renamingID}
          setRenamingID={setRenamingID}
          registryRef={registryRef}
        />
      ))}
    </ul>
  );
}

function NoteFolderBranch({ folder, nav, top, parentID, branchAncestors, renamingID, setRenamingID, registryRef }: {
  folder: TreeNoteFolder;
  nav: FolderNavigation;
  top: boolean;
  parentID?: string;
  branchAncestors: readonly string[];
  renamingID?: string;
  setRenamingID: (id: string | undefined) => void;
  registryRef: MutableRefObject<Map<string, FolderMenuTarget>>;
}) {
  const current = nav.selectedID === folder.id;
  const hasSubfolders = top ? true : (folder.has_subfolders ?? true);
  const openState = nav.open[folder.id];
  const expanded = hasSubfolders && (openState ?? (top || nav.ancestors.has(folder.id)));

  const prevHasSubfolders = useRef(folder.has_subfolders);
  useEffect(() => {
    const hadSubfolders = prevHasSubfolders.current;
    prevHasSubfolders.current = folder.has_subfolders;
    if (hadSubfolders !== false && folder.has_subfolders === false && openState !== undefined) {
      nav.clearOpen?.(folder.id);
    }
  }, [folder.has_subfolders, folder.id, openState, nav.clearOpen]);

  const query = useListing(nav.userID, folder.id, true, undefined, expanded);
  const children: TreeNoteFolder[] = (query.data?.pages.flatMap((page) => page.items ?? []) ?? [])
    .map((item) => ({ id: item.id, name: item.name, path: item.path, has_subfolders: item.has_subfolders }));
  const loadedEmpty = expanded && query.isSuccess && children.length === 0 && !query.hasNextPage;
  const canExpand = hasSubfolders && !loadedEmpty;
  const count = nav.counts.get(folder.id) ?? 0;
  const renaming = renamingID === folder.id;
  // The registered Note Folders stay put (create & Show in Drive only);
  // folders inside them can also be renamed, moved, dragged, and deleted.
  const protectedRoot = top || folder.path === 'Notes';
  const { rename, openRenameDialog, move, remove } = protectedRoot ? {} : nav;
  const { newNote, newSubfolder, showInDrive } = nav;
  const draggable = Boolean(nav.canDrag && !protectedRoot);
  const childAncestors = [...branchAncestors, folder.id];
  const menuTarget: FolderMenuTarget = {
    folder,
    newNote: newNote ? () => newNote(folder) : undefined,
    newSubfolder: newSubfolder ? () => newSubfolder(folder) : undefined,
    startRename: openRenameDialog
      ? () => openRenameDialog(folder)
      : rename
        ? () => setRenamingID(folder.id)
        : undefined,
    move: move ? () => move({ ...folder, parent_id: parentID }) : undefined,
    showInDrive: showInDrive ? () => showInDrive(folder) : undefined,
    remove: remove ? () => remove(folder) : undefined,
  };
  const hasMenu = hasFolderMenuActions(menuTarget);

  useLayoutEffect(() => {
    const map = registryRef.current;
    if (hasMenu) {
      map.set(folder.id, menuTarget);
    } else {
      map.delete(folder.id);
    }
    return () => {
      if (map.get(folder.id)?.folder.id === folder.id) map.delete(folder.id);
    };
  });

  return (
    <li>
      <div className="notes-tree-row" data-folder-id={folder.id} aria-current={current || undefined} data-menu={hasMenu ? true : undefined}
        data-drive-drop={nav.dropTargetID === folder.id ? 'true' : undefined}
        onDragOver={(event) => nav.dragOver(event, folder, branchAncestors)}
        onDragLeave={(event) => nav.dragLeave?.(event, folder)}
        onDrop={(event) => nav.drop(event, folder, branchAncestors)}>
        {canExpand ? (
          <Tip label={(expanded ? 'Collapse ' : 'Expand ') + folder.name}>
            <button type="button" className="notes-folder-disclosure" aria-expanded={expanded}
              aria-label={(expanded ? 'Collapse ' : 'Expand ') + folder.name}
              onClick={() => nav.toggle(folder, !expanded)}>
              <ChevronRight size={14} strokeWidth={1.75} aria-hidden="true" />
            </button>
          </Tip>
        ) : (
          <span className="notes-folder-spacer" aria-hidden="true" />
        )}
        {renaming && rename ? <RenameFolder folder={folder} rename={rename} done={() => setRenamingID(undefined)} /> : <>
          <button type="button" className="notes-folder-button" aria-current={current || undefined}
            aria-description={count === 1 ? '1 note' : `${count} notes`}
            draggable={draggable}
            onDragStart={(event) => nav.startFolderDrag?.(event, { ...folder, parent_id: parentID }, top)}
            onDragEnd={() => nav.endDrag?.()}
            onClick={() => nav.select(folder)}
            onDoubleClick={
              canExpand
                ? (event) => {
                    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
                    event.preventDefault();
                    nav.toggle(folder, !expanded);
                  }
                : undefined
            }>
            <Folder size={16} strokeWidth={1.5} aria-hidden="true" /><bdi>{folder.name}</bdi>
            {count > 0 && <span className="notes-count" aria-hidden="true">{count}</span>}
          </button>
          {hasMenu && <FolderMoreMenu folderName={folder.name} menuTarget={menuTarget} />}
        </>}
      </div>
      {expanded && canExpand && <div className="notes-branch">
        {query.isError && !query.data && <button type="button" className="secondary-button" onClick={() => void query.refetch()}>
          Reload subfolders
        </button>}
        {children.length > 0 && (
          <NoteFolderBranchList
            folders={children}
            nav={nav}
            top={false}
            parentID={folder.id}
            branchAncestors={childAncestors}
            renamingID={renamingID}
            setRenamingID={setRenamingID}
            registryRef={registryRef}
          />
        )}
        {(query.hasNextPage || query.isFetchingNextPage || query.isFetchNextPageError) && (
          <ListEnd
            list={query}
            loading="Loading more folders…"
            error="Could not load more folders."
            scrollMargin="240px"
            compact
            testID={`notes-folder-tree-end-${folder.id}`}
          />
        )}
      </div>}
    </li>
  );
}

function FolderMoreMenu({ folderName, menuTarget }: { folderName: string; menuTarget: FolderMenuTarget }) {
  const skipFocusRef = useRef(false);
  const label = `Actions for folder ${folderName}`;
  return (
    <Menu
      side="bottom"
      align="start"
      label={label}
      onOpenChange={(open) => {
        if (open) skipFocusRef.current = false;
      }}
      finalFocus={() => {
        if (skipFocusRef.current) {
          skipFocusRef.current = false;
          return false;
        }
        return hasFolderOverlayOrInput() ? false : true;
      }}
      trigger={
        <MenuTrigger
          render={
            <IconButton
              icon={Ellipsis}
              label="More actions"
              size={14}
              aria-label={label}
              className="notes-folder-menu"
            />
          }
        />
      }
    >
      <ContextMenuActionList
        entries={folderMenuActions}
        context={{
          target: wrapFolderMenuTarget(menuTarget, () => {
            skipFocusRef.current = true;
          }),
          count: 1,
        }}
      />
    </Menu>
  );
}

export interface NoteListProps {
  notes: readonly ListedNote[];
  pinned: readonly ListedNote[];
  others: readonly ListedNote[];
  isPending: boolean;
  isError: boolean;
  error: unknown;
  hasData: boolean;
  list: PagedList;
  pageCount: number;
  refetch: () => void;
  selection: SelectionController<ListedNote>;
  view: NotesView;
  comfortable: boolean;
  canDrag: boolean;
  /** The `in` search value list links carry, so the list stays put when a note opens. */
  linkIn: string;
  pin: (note: ListedNote) => void;
  pinPending: boolean;
  startDrag: (event: DragEvent, note: ListedNote) => void;
  endDrag: () => void;
  /** The ⋯ and right-click actions for a single row. */
  actions: (note: ListedNote) => NoteMenuActions;
  /** Right-click actions when 2+ notes are selected. */
  batchActions: (selected: readonly ListedNote[]) => NoteMenuActions;
  /** A row to move keyboard focus to once it shows, such as the next note after a delete. */
  focusID?: string;
  onFocused: () => void;
}

export function NoteRows({
  notes, pinned, others, isPending, isError, error, hasData, list, pageCount, refetch,
  selection, view, comfortable, canDrag, linkIn, pin, pinPending, startDrag, endDrag, actions, batchActions,
  focusID, onFocused,
}: NoteListProps) {
  const groups = useRef<HTMLDivElement>(null);
  // A row that moves into or out of Pinned is a new element, so focus is put
  // back on its pin button once the list shows it in its new group.
  const moving = useRef<{ id: string; pinned: boolean } | null>(null);
  useLayoutEffect(() => {
    const target = moving.current;
    if (!target) return;
    const note = notes.find((item) => item.id === target.id);
    if (note && note.pinned !== target.pinned) return;
    moving.current = null;
    if (!note) return;
    const button = groups.current?.querySelector<HTMLButtonElement>(`[data-note-id="${CSS.escape(target.id)}"] .notes-pin`);
    if (button && button !== document.activeElement) button.focus();
  });
  useLayoutEffect(() => {
    if (!focusID) return;
    const link = groups.current?.querySelector<HTMLElement>(`[data-note-id="${CSS.escape(focusID)}"] .notes-list-link`);
    if (!link) return;
    link.focus();
    onFocused();
  });
  if (isPending) return <p className="notes-list-status">Loading notes…</p>;
  if (isIndexing(error) && !hasData) return <p className="notes-list-status">Indexing notes…</p>;
  if (isError && !hasData) return (
    <button type="button" className="secondary-button" onClick={refetch}>Reload notes</button>
  );
  const row = (note: ListedNote) => {
    const itemProps = selection.getItemProps(note);
    return (
      <li key={note.id} className="notes-list-row" data-pinned={note.pinned || undefined} data-note-id={note.id} {...itemProps}>
        <Link to="/notes/$noteId" params={{ noteId: note.id }} search={{ in: linkIn }} className="notes-list-link"
          aria-labelledby={`note-row-${note.id}`} aria-describedby={`note-row-${note.id}-meta`}
          activeProps={{ 'aria-current': 'page' }} draggable={canDrag}
          onClick={() => selection.setSingle(note.id)}
          onDragStart={(event) => startDrag(event, note)} onDragEnd={endDrag}>
          <span className="notes-list-title" id={`note-row-${note.id}`}><bdi>{note.title}</bdi></span>
          <span className="notes-list-meta" id={`note-row-${note.id}-meta`}>
            <RelativeTime value={note.modified_at} className="notes-list-time" />
            <Suspense fallback={null}>
              <NotePreviewText markdown={note.preview_markdown ?? ''} title={note.title} />
            </Suspense>
          </span>
          {(view.kind === 'all' || view.kind === 'recent' || view.kind === 'pinned') && <span className="notes-list-folder">
            <Folder size={12} strokeWidth={1.75} aria-hidden="true" /><bdi>{folderName(note.path)}</bdi>
          </span>}
        </Link>
        <NoteMenuButton title={note.title} actions={actions(note)} className="notes-row-menu" row=".notes-list-row" />
        <Tip label={note.pinned ? 'Unpin' : 'Pin'}>
          <button type="button" className="icon-button notes-pin"
            aria-label={note.pinned ? `Unpin ${note.title}` : `Pin ${note.title}`}
            aria-pressed={note.pinned} aria-disabled={pinPending}
            onClick={(event) => {
              if (pinPending) return;
              if (event.currentTarget === document.activeElement) moving.current = { id: note.id, pinned: !note.pinned };
              pin(note);
            }}>
            <Pin size={16} strokeWidth={1.5} aria-hidden="true" fill={note.pinned ? 'currentColor' : 'none'} />
          </button>
        </Tip>
      </li>
    );
  };
  return (
    <>
      {notes.length > 0 && (
        <NoteContextMenu
          selection={selection}
          actionsFor={(id, count) => {
            if (count > 1) {
              const selected = selection.selectedItems;
              if (selected.length > 1) {
                return { title: `${selected.length} notes`, actions: batchActions(selected) };
              }
            }
            const note = notes.find((item) => item.id === id);
            return note && { title: note.title, actions: actions(note) };
          }}
        >
          <div className="notes-list-groups" ref={groups} data-testid="notes-list" data-layout={comfortable ? 'comfortable' : 'compact'}
            onKeyDown={(event) => {
              if (event.defaultPrevented || event.nativeEvent.isComposing) return;
              const target = event.target instanceof HTMLElement ? event.target : null;
              const onLink = Boolean(target?.matches('.notes-list-link'));
              const rowEl = target?.closest<HTMLElement>('[data-note-id]') ?? null;
              const rowID = rowEl?.dataset.noteId;

              // Ctrl/⌘+A selects every note in the list.
              if (event.key.toLowerCase() === 'a' && (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey) {
                if (notes.length === 0) return;
                event.preventDefault();
                selection.selectAll(true);
                return;
              }

              // Escape clears the active selection unless a menu or dialog is open to claim it.
              if (event.key === 'Escape' && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && selection.hasSelection) {
                if (document.querySelector('[role="menu"], [role="dialog"], [data-popup-open]')) return;
                event.preventDefault();
                selection.clear();
                return;
              }

              // ↑ and ↓ move between notes, Home and End to the first and last;
              // Shift extends selection; Enter opens the focused one, as any link does.
              const step = { ArrowDown: 1, ArrowUp: -1, Home: -Infinity, End: Infinity }[event.key];
              if (step !== undefined && !event.altKey && !event.ctrlKey && !event.metaKey && onLink && target) {
                const links = [...event.currentTarget.querySelectorAll<HTMLElement>('.notes-list-link')];
                const index = links.indexOf(target);
                const next = links[Math.max(0, Math.min(links.length - 1, Number.isFinite(step) ? index + step : step < 0 ? 0 : links.length - 1))];
                event.preventDefault();
                if (next) {
                  next.focus();
                  const nextID = next.closest<HTMLElement>('[data-note-id]')?.dataset.noteId;
                  if (nextID) {
                    if (event.shiftKey) {
                      if (!selection.anchor && rowID) selection.setSingle(rowID);
                      selection.select(nextID, 'range');
                    } else {
                      selection.setSingle(nextID);
                    }
                  }
                }
                return;
              }

              // `x` toggles the focused row in selection.
              if (event.key.toLowerCase() === 'x' && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && onLink && rowID) {
                event.preventDefault();
                selection.select(rowID, 'toggle');
                return;
              }
            }}>
            {view.kind === 'pinned' || view.kind === 'recent' ? (
              <ul className="notes-list">{notes.map(row)}</ul>
            ) : pinned.length > 0 ? <>
              <NoteGroup id="notes-group-pinned" label="Pinned">{pinned.map(row)}</NoteGroup>
              {others.length > 0 && <NoteGroup id="notes-group-others" label="Notes">{others.map(row)}</NoteGroup>}
            </> : <ul className="notes-list">{others.map(row)}</ul>}
          </div>
        </NoteContextMenu>
      )}
      {notes.length === 0 && !list.hasNextPage && (
        view.kind === 'pinned' ? (
          <p className="notes-list-status" data-testid="notes-pinned-empty">
            No pinned notes yet. Pin a note to keep it handy here.
          </p>
        ) : view.kind === 'recent' ? (
          <p className="notes-list-status" data-testid="notes-recent-empty">
            No recent notes yet.
          </p>
        ) : (
          <p className="notes-list-status">No notes in this folder</p>
        )
      )}
      <ListEnd
        list={list}
        loading="Loading more notes…"
        error="Could not load more notes."
        end={pageCount > 1 ? 'No more notes' : undefined}
        testID="notes-list-end"
      />
    </>
  );
}

function NoteGroup({ id, label, children }: { id: string; label: string; children: ReactNode }) {
  return (
    <section className="notes-list-group" aria-labelledby={id}>
      <h3 className="notes-list-group-heading" id={id}>{label}</h3>
      <ul className="notes-list">{children}</ul>
    </section>
  );
}

function folderName(path: string) {
  const parent = path.slice(0, path.lastIndexOf('/'));
  return parent.slice(parent.lastIndexOf('/') + 1);
}

/** The folder's name as a field, in place, until Enter saves it or Escape puts it back. */
function RenameFolder({ folder, rename, done }: {
  folder: NoteFolder; rename: (folder: NoteFolder, name: string) => Promise<void>; done: () => void;
}) {
  const [name, setName] = useState(folder.name);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const cancelled = useRef(false);
  async function save() {
    const next = name.trim();
    if (pending || cancelled.current) return;
    if (!next || next === folder.name) return done();
    setPending(true);
    try {
      await rename(folder, next);
      done();
    } catch (reason) {
      setError(reason instanceof APIError ? reason.message : 'Could not rename the folder.');
      setPending(false);
    }
  }
  return (
    <form className="notes-new-folder-form notes-rename-folder" onSubmit={(event) => { event.preventDefault(); void save(); }}>
      <Folder size={16} strokeWidth={1.5} aria-hidden="true" />
      <input autoFocus aria-label={`Rename folder ${folder.name}`} value={name} maxLength={255} disabled={pending}
        aria-invalid={error ? true : undefined}
        onFocus={(event) => event.currentTarget.select()}
        onChange={(event) => { setName(event.currentTarget.value); setError(undefined); }}
        onBlur={() => { if (!error) void save(); }}
        onKeyDown={(event) => {
          if (event.key !== 'Escape') return;
          event.preventDefault();
          cancelled.current = true;
          done();
        }} />
      {error && <p className="notes-new-folder-error" role="alert">{error}</p>}
    </form>
  );
}
