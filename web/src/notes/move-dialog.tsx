import { useQueryClient } from '@tanstack/react-query';
import { ChevronRight, Folder, FolderPlus } from 'lucide-react';
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { apiClient } from '../api/client';
import { APIError, requireData } from '../api/result';
import { Dialog } from '../components/ui/dialog';
import { ListEnd } from '../components/ui/list-end';
import { showToast } from '../components/ui/toast';
import { DriveFolderPicker } from '../drive/folder-picker';
import { useListing, type Item } from '../drive/listing';
import { runDriveAction } from '../drive/organize';
import { canTransferTo } from '../drive/transfer';
import { useNoteFolders, type NoteFolder } from './api';

/** What a move needs to know about the note. */
export interface MovableNote {
  id: string;
  title: string;
  path: string;
  parent_id?: string;
}

/** What a move needs to know about a Notes folder. */
export interface MovableFolder {
  id: string;
  name: string;
  path: string;
  parent_id?: string;
}

// One toast for every note move, so an older Undo never reverses a newer move.
const moveToast = 'notes-move';

function errorMessage(reason: unknown, kind: 'note' | 'folder' = 'note') {
  return reason instanceof APIError || reason instanceof Error
    ? reason.message
    : `Could not move the ${kind}. Try again.`;
}

/**
 * Moves one or more notes and says so in one toast, with Undo when the move
 * finished at once. `after` runs once the move, or its Undo, is done: it
 * refreshes what shows the notes. Rejects when the move fails; an Undo failure
 * is a toast.
 */
export async function moveNotesWithUndo({ notes, destination, destinationName, after }: {
  notes: readonly MovableNote[]; destination?: string; destinationName?: string; after: () => Promise<void> | void;
}) {
  if (notes.length === 0) return;
  const single = notes.length === 1 ? notes[0] : undefined;
  const outcome = await runDriveAction({ kind: 'move', items: [...notes] }, destination);
  await after();
  const undo = outcome.undo;
  const label = single ? `“${single.title}”` : `${notes.length} notes`;
  showToast({
    id: moveToast,
    message: undo ? `Moved ${label}${destinationName ? ` to ${destinationName}` : ''}` : outcome.message,
    detail: outcome.detail,
    action: undo && {
      label: 'Undo',
      run: () => void (async () => {
        try {
          await undo();
          showToast({ id: moveToast, message: `Moved ${label} back` });
        } catch (reason) {
          showToast({ id: moveToast, tone: 'error', message: errorMessage(reason) });
        } finally {
          await after();
        }
      })(),
    },
  });
}

/**
 * Moves a note and says so in one toast, with Undo when the move finished at
 * once. `after` runs once the move, or its Undo, is done: it refreshes what
 * shows the note. Rejects when the move fails; an Undo failure is a toast.
 */
export async function moveNoteWithUndo({ note, destination, destinationName, after }: {
  note: MovableNote; destination?: string; destinationName?: string; after: () => Promise<void> | void;
}) {
  return moveNotesWithUndo({ notes: [note], destination, destinationName, after });
}

/**
 * Moves a Notes folder into another folder and says so in one toast, with Undo
 * when the move finished at once.
 */
export async function moveFolderWithUndo({ folder, destination, destinationName, after }: {
  folder: MovableFolder; destination?: string; destinationName?: string; after: () => Promise<void> | void;
}) {
  const outcome = await runDriveAction({ kind: 'move', items: [folder] }, destination);
  await after();
  const undo = outcome.undo;
  showToast({
    id: moveToast,
    message: undo ? `Moved “${folder.name}”${destinationName ? ` to ${destinationName}` : ''}` : outcome.message,
    detail: outcome.detail,
    action: undo && {
      label: 'Undo',
      run: () => void (async () => {
        try {
          await undo();
          showToast({ id: moveToast, message: `Moved “${folder.name}” back` });
        } catch (reason) {
          showToast({ id: moveToast, tone: 'error', message: errorMessage(reason, 'folder') });
        } finally {
          await after();
        }
      })(),
    },
  });
}

/**
 * Picks where one or more notes (or a Notes folder) go. It opens on the Notes
 * folders with the current parent marked (when known) and nothing picked: click
 * a folder, then Move (Enter on the picked folder or a double-click also moves).
 * When moving a folder, `canTransferTo` disables the folder itself and its
 * descendants. New folder makes one in place and selects it. "Other location in
 * Drive…" swaps in the full Drive picker, the only way out of Notes.
 */
export function NoteMoveDialog({ userID, note, notes, folder, close, move }: {
  userID: string;
  note?: MovableNote;
  notes?: readonly MovableNote[];
  folder?: MovableFolder;
  close: () => void;
  /** Does the move; rejects with what failed, which the dialog shows. */
  move: (destination: string | undefined, name?: string) => Promise<void>;
}) {
  const items = notes && notes.length > 0 ? notes : note ? [note] : [];
  const first = items[0];
  const single = !folder && items.length === 1 ? first : undefined;
  const transferItems = folder
    ? [{ id: folder.id, kind: 'folder' as const, path: folder.path, parent_id: folder.parent_id }]
    : items;
  const commonParentID = folder
    ? (folder.parent_id || undefined)
    : first?.parent_id && items.every((item) => item.parent_id === first.parent_id)
      ? first.parent_id
      : undefined;
  const sourcePath = folder ? folder.path : (first?.path ?? '');
  const folders = useNoteFolders(userID);
  const [drive, setDrive] = useState(false);
  const [selected, setSelected] = useState<NoteFolder>();
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [focusID, setFocusID] = useState<string>();
  const tree = useRef<HTMLDivElement>(null);
  const firstPickerControl = useRef<HTMLButtonElement>(null);

  // A new folder's row appears once its parent's listing reloads.
  useEffect(() => {
    if (!focusID) return;
    const radio = tree.current?.querySelector<HTMLInputElement>(`input[value="${CSS.escape(focusID)}"]`);
    if (radio) {
      radio.focus();
      setFocusID(undefined);
    }
  });

  // Focus starts on the first folder the notes or folder can move to.
  useEffect(() => {
    if (drive) return;
    const radio = tree.current?.querySelector<HTMLInputElement>('input[type="radio"]:not(:disabled)');
    if (radio && !tree.current?.contains(document.activeElement)) radio.focus();
  }, [drive, folders.isSuccess]);

  async function run(destination: string | undefined, name?: string) {
    if (pending) return;
    setPending(true);
    setError('');
    try {
      await move(destination, name);
      close();
    } catch (reason) {
      setError(errorMessage(reason, folder ? 'folder' : 'note'));
      setPending(false);
    }
  }

  function canSelectDestination(target: NoteFolder, ancestors: readonly string[]) {
    return canTransferTo(transferItems, target.id, ancestors, 'move');
  }

  function confirm(target: NoteFolder | undefined = selected, ancestors?: readonly string[]) {
    if (!target) return;
    if (ancestors) {
      if (!canSelectDestination(target, ancestors)) return;
    } else if (
      target.id === commonParentID ||
      (folder && (target.id === folder.id || target.path.startsWith(folder.path + '/')))
    ) {
      return;
    }
    void run(target.id, target.name);
  }

  const tops = folders.data ?? [];
  // New folder goes in the selected folder, else the Notes folder that holds the source item.
  const newParent = selected ?? (sourcePath ? tops.find((topFolder) => sourcePath.startsWith(topFolder.path + '/')) : undefined) ?? tops[0];
  const nav: MoveTreeNav = {
    userID, current: commonParentID, sourcePath, selected: selected?.id, pending, open,
    canSelect: canSelectDestination,
    toggle: (target, expanded) => setOpen((state) => ({ ...state, [target.id]: expanded })),
    select: setSelected,
    confirm,
  };

  if (drive) {
    return (
      <Dialog title="Move to a Drive folder" testID="note-move-dialog" variant="account"
        dirty={pending ? true : undefined}
        initialFocus={firstPickerControl} close={() => { if (pending) return false; close(); }}>
        <DriveFolderPicker userID={userID} pending={pending} error={error} confirmLabel="Move here"
          initialFolder={commonParentID} invalidMessage="Choose a different folder."
          canBrowse={folder ? (item) => item.id !== folder.id : undefined}
          canSelect={(dest, crumbs) => canTransferTo(transferItems, dest, crumbs.map(({ id }) => id), 'move')}
          firstControl={firstPickerControl} close={close} submit={(dest) => run(dest)} />
      </Dialog>
    );
  }

  const dialogTitle = folder ? 'Move folder' : single ? 'Move note' : `Move ${items.length} notes`;
  return (
    <Dialog title={dialogTitle} testID="note-move-dialog" variant="account"
      dirty={pending ? true : undefined}
      close={() => { if (pending) return false; close(); }}>
      <p className="notes-move-what">
        {folder
          ? <>Move <bdi>“{folder.name}”</bdi> to:</>
          : single
            ? <>Move <bdi>“{single.title}”</bdi> to:</>
            : <>Move {items.length} notes to:</>}
      </p>
      <div ref={tree} role="radiogroup" aria-label="Note folders" className="notes-move-tree">
        {folders.isPending && <p className="muted">Loading folders…</p>}
        {folders.isError && <button type="button" className="secondary-button" onClick={() => void folders.refetch()}>Reload folders</button>}
        {tops.length > 0 && <MoveTree folders={tops} nav={nav} top />}
      </div>
      {newParent && <MoveNewFolder userID={userID} parent={newParent} disabled={pending} onCreated={(created) => {
        setOpen((state) => ({ ...state, [newParent.id]: true }));
        setSelected(created);
        setFocusID(created.id);
      }} />}
      {error && <p className="drive-error" role="alert">{error}</p>}
      <div className="account-actions notes-move-actions">
        <button type="button" className="notes-move-other" disabled={pending}
          onClick={() => { setError(''); setDrive(true); }}>Other location in Drive…</button>
        <button type="button" className="secondary-button" disabled={pending} onClick={close}>Cancel</button>
        <button type="button" className="primary-button" disabled={pending || !selected} onClick={() => confirm()}>
          {pending ? 'Moving…' : 'Move'}
        </button>
      </div>
    </Dialog>
  );
}

interface MoveTreeNav {
  userID: string;
  /** The current parent folder, which is marked and cannot be picked. */
  current?: string;
  sourcePath: string;
  selected?: string;
  pending: boolean;
  open: Record<string, boolean>;
  canSelect: (folder: NoteFolder, ancestors: readonly string[]) => boolean;
  toggle: (folder: NoteFolder, expanded: boolean) => void;
  select: (folder: NoteFolder) => void;
  confirm: (folder: NoteFolder, ancestors: readonly string[]) => void;
}

function MoveTree({ folders, nav, top = false, ancestors = [] }: {
  folders: readonly NoteFolder[];
  nav: MoveTreeNav;
  top?: boolean;
  ancestors?: readonly string[];
}) {
  return (
    <ul className="notes-tree">
      {folders.map((folder) => <MoveBranch key={folder.id} folder={folder} nav={nav} top={top} ancestors={ancestors} />)}
    </ul>
  );
}

function MoveBranch({ folder, nav, top, ancestors }: {
  folder: NoteFolder;
  nav: MoveTreeNav;
  top: boolean;
  ancestors: readonly string[];
}) {
  const current = nav.current === folder.id;
  const allowed = nav.canSelect(folder, ancestors);
  const expanded = nav.open[folder.id] ?? (top || nav.sourcePath.startsWith(folder.path + '/'));
  const query = useListing(nav.userID, folder.id, true, undefined, expanded);
  const children = (query.data?.pages.flatMap((page) => page.items ?? []) ?? [])
    .map((item: Item) => ({ id: item.id, name: item.name, path: item.path }));
  const empty = expanded && query.isSuccess && children.length === 0 && !query.hasNextPage;
  const childAncestors = [...ancestors, folder.id];

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'Enter') {
      event.preventDefault();
      // The dialog opens with nothing picked: Enter on a folder picks it, and
      // Enter again moves there.
      if (nav.selected === folder.id) nav.confirm(folder, ancestors);
      else if (allowed && !nav.pending) nav.select(folder);
    } else if (event.key === 'ArrowRight' && !expanded && !empty) {
      event.preventDefault();
      nav.toggle(folder, true);
    } else if (event.key === 'ArrowLeft' && expanded && !empty) {
      event.preventDefault();
      nav.toggle(folder, false);
    }
  }

  return (
    <li>
      <div className="notes-tree-row notes-move-row" data-current={current || undefined} data-unavailable={(!allowed && !current) || undefined}>
        <button type="button" className="notes-folder-disclosure" aria-expanded={expanded} tabIndex={-1}
          aria-label={(expanded ? 'Collapse ' : 'Expand ') + folder.name} data-empty={empty || undefined}
          onClick={() => nav.toggle(folder, !expanded)}>
          <ChevronRight size={14} aria-hidden="true" />
        </button>
        <label className="notes-folder-button" onDoubleClick={() => { if (allowed && !nav.pending) nav.confirm(folder, ancestors); }}>
          <input type="radio" name="note-move-destination" className="notes-move-radio" value={folder.id}
            data-dirty-ignore=""
            checked={nav.selected === folder.id} disabled={!allowed || nav.pending}
            onChange={() => { if (allowed) nav.select(folder); }} onKeyDown={onKeyDown} />
          <Folder size={15} aria-hidden="true" /><bdi>{folder.name}</bdi>
          {current && <span className="notes-count">Current</span>}
        </label>
      </div>
      {expanded && <div className="notes-branch">
        {query.isError && !query.data && <button type="button" className="secondary-button" onClick={() => void query.refetch()}>
          Reload subfolders
        </button>}
        {children.length > 0 && <MoveTree folders={children} nav={nav} ancestors={childAncestors} />}
        {(query.hasNextPage || query.isFetchingNextPage || query.isFetchNextPageError) && (
          <ListEnd
            list={query}
            loading="Loading more folders…"
            error="Could not load more folders."
            scrollMargin="160px"
            compact
            testID={`notes-move-tree-end-${folder.id}`}
          />
        )}
      </div>}
    </li>
  );
}

function MoveNewFolder({ userID, parent, disabled, onCreated }: {
  userID: string; parent: NoteFolder; disabled: boolean; onCreated: (folder: NoteFolder) => void;
}) {
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');

  async function create() {
    const value = name.trim();
    if (!value || pending) return;
    setPending(true);
    setError('');
    try {
      const item = requireData(await apiClient.POST('/api/v1/drive/items/folders', { body: { name: value, parent_id: parent.id } }));
      await queryClient.invalidateQueries({ queryKey: ['drive', userID] });
      void queryClient.invalidateQueries({ queryKey: ['notes', userID, 'folders'] });
      setEditing(false);
      setName('');
      onCreated({ id: item.id, name: item.name, path: item.path });
    } catch (reason) {
      setError(reason instanceof APIError ? reason.message : 'Could not create the folder.');
    } finally {
      setPending(false);
    }
  }

  if (!editing) {
    return (
      <button type="button" className="notes-new-folder" disabled={disabled} onClick={() => { setError(''); setEditing(true); }}>
        <FolderPlus size={15} aria-hidden="true" /><span>New folder in <bdi>{parent.name}</bdi></span>
      </button>
    );
  }
  return (
    <form className="notes-new-folder-form" onSubmit={(event) => { event.preventDefault(); void create(); }}>
      <FolderPlus size={15} aria-hidden="true" />
      <input autoFocus aria-label={`New folder name in ${parent.name}`} value={name} placeholder={`Folder name in ${parent.name}`}
        maxLength={255} disabled={pending} aria-invalid={Boolean(error) || undefined}
        onChange={(event) => { setName(event.currentTarget.value); setError(''); }}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            // Leave the field, not the dialog.
            event.preventDefault();
            event.stopPropagation();
            setEditing(false);
            setName('');
          }
        }} />
      {error && <p className="notes-new-folder-error" role="alert">{error}</p>}
    </form>
  );
}
