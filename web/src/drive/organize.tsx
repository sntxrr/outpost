import { useId, useRef, useState, type FormEvent } from 'react';
import { apiClient } from '../api/client';
import { APIError, checkResponse, requireData } from '../api/result';
import { Dialog } from '../components/ui/dialog';
import { Sheet } from '../components/ui/sheet';
import type { ToastTitleParts } from '../components/ui/toast';
import { formatBulkTrashToast, formatSingleTrashToast } from '../components/ui/trash-toast';
import { formatLinkUpdates } from '../notes/link-updates';
import { DriveFolderPicker } from './folder-picker';
import type { Item } from './listing';
import { canTransferTo } from './transfer';
import './drive.css';

type NameAction = { kind: 'new-folder'; parent?: string; initialName?: string } | { kind: 'rename'; item: Item };
type TransferAction = { kind: 'move' | 'copy'; items: Pick<Item, 'id' | 'parent_id'>[] };
export type OrganizeAction = NameAction | TransferAction;
export type DriveAction = OrganizeAction | { kind: 'trash'; items: Item[] };

/**
 * What a finished action reports. Trash and move report in a toast, so the
 * list stays where it is; one that finished at once also carries `undo`.
 * Everything else is a notice above the list.
 */
export interface DriveOutcome {
  message: string;
  titleParts?: ToastTitleParts;
  detail?: string;
  toast?: boolean;
  /** Reverses the action. Resolves to a note worth showing, such as a new name; rejects with what failed. */
  undo?: () => Promise<string | void>;
  /** The folder created or the item renamed, when it finished at once. */
  item?: Item;
}

/** "Lease.txt" for one item, "3 items" for several. */
function countLabel(items: Pick<Item, 'name'>[]) {
  return items.length === 1 ? items[0]!.name : `${items.length} items`;
}

/** The folder a Drive path sits in, by name; "All files" for the root. */
function parentName(path: string) {
  const parts = path.split('/');
  return parts.length > 1 ? parts.at(-2)! : 'All files';
}

/**
 * The items Trash keeps an entry for: a selected item inside a selected
 * folder goes to Trash with that folder and comes back with it.
 */
export function trashRoots<T extends Pick<Item, 'id' | 'path'>>(items: T[]): T[] {
  return items.filter((item) => !items.some((other) => other !== item && item.path.startsWith(other.path + '/')));
}

/**
 * Runs every step, even after one fails, so one blocked item does not strand
 * the rest. Rejects with the failures, by name, once all have run.
 */
async function everyStep<T>(steps: { name: string; run: () => Promise<T> }[]) {
  const results: T[] = [];
  const failed: string[] = [];
  let reason = '';
  for (const step of steps) {
    try {
      results.push(await step.run());
    } catch (error) {
      failed.push(step.name);
      reason ||= error instanceof Error ? error.message : '';
    }
  }
  if (failed.length) {
    const what = failed.length === 1 ? failed[0] : `${failed.length} items`;
    throw new Error(`Could not undo for ${what}.${reason ? ' ' + reason : ''}`);
  }
  return results;
}

/** Puts trashed items back where they were. Trash keeps each item's ID. */
async function restoreItems(items: Pick<Item, 'id' | 'name' | 'path'>[]) {
  const results = await everyStep(trashRoots(items).map((item) => ({
    name: item.name,
    run: async () => {
      const result = requireData(await apiClient.POST('/api/v1/drive/trash/{id}/restore', { params: { path: { id: item.id } } }));
      // A file that took the old name meanwhile leaves the restored one under a new name.
      return 'path' in result && result.path !== item.path ? result.path : undefined;
    },
  })));
  const renamed = results.filter((path): path is string => Boolean(path));
  if (renamed.length === 1) return `Restored as ${renamed[0]}`;
  if (renamed.length > 1) return `${renamed.length} items were restored under new names`;
}

/** Moves items back to the folders they came from, one request per folder. */
async function moveBack(moves: { id: string; name: string; parent?: string }[]) {
  const byParent = new Map<string, typeof moves>();
  for (const move of moves) byParent.set(move.parent ?? '', [...byParent.get(move.parent ?? '') ?? [], move]);
  await everyStep([...byParent].map(([parent, group]) => ({
    name: group.length === 1 ? group[0]!.name : `${group.length} items`,
    run: async () => {
      requireData(await apiClient.POST('/api/v1/drive/items/transfer', {
        body: { item_ids: group.map((move) => move.id), operation: 'move', destination_id: parent || undefined },
      }));
    },
  })));
}

export async function runDriveAction(action: DriveAction, value?: string): Promise<DriveOutcome> {
  switch (action.kind) {
    case 'trash': {
      const response = await apiClient.POST('/api/v1/drive/trash', {
        body: { item_ids: action.items.map((item) => item.id) },
      });
      checkResponse(response);
      // Queued work (S3) has no Undo: it has not happened yet when this returns.
      if (response.response.status === 202) return { message: 'Trash operation queued in Activity & Uploads.', toast: true };
      const items = [...action.items];
      const copy = items.length === 1
        ? formatSingleTrashToast(items[0]!.name, 'item')
        : formatBulkTrashToast(items.length, 'item');
      return { ...copy, toast: true, undo: () => restoreItems(items) };
    }
    case 'new-folder': {
      const item = requireData(await apiClient.POST('/api/v1/drive/items/folders', {
        body: { name: value!, parent_id: action.parent },
      }));
      // The new row shows it; only a hidden folder needs saying.
      return { message: item.name.startsWith('.') ? 'Folder created and hidden in Drive.' : '', item };
    }
    case 'rename': {
      const item = requireData(await apiClient.PATCH('/api/v1/drive/items/{id}', {
        params: { path: { id: action.item.id } }, body: { name: value! },
      }));
      if ('job_id' in item) return { message: 'Rename queued in Activity & Uploads.' };
      // The new name shows in its row, so a plain rename says nothing.
      const message = [item.name.startsWith('.') ? 'Item renamed and hidden in Drive.' : '', formatLinkUpdates(item.link_updates)];
      return { message: message.filter(Boolean).join(' '), item };
    }
    case 'move':
    case 'copy': {
      const result = requireData(await apiClient.POST('/api/v1/drive/items/transfer', {
        body: { item_ids: action.items.map((item) => item.id), operation: action.kind, destination_id: value },
      }));
      if ('job_id' in result) return { message: 'Transfer queued in Activity & Uploads.', toast: action.kind === 'move' };
      if (action.kind === 'move') {
        const moved = result.items ?? [];
        // Results come back in request order, so each pairs with where it came from.
        const back = moved.map((item, index) => ({ id: item.id, name: item.name, parent: action.items[index]?.parent_id }));
        return {
          message: `${countLabel(moved)} moved to ${moved[0] ? parentName(moved[0].path) : 'the folder'}`,
          toast: true,
          detail: formatLinkUpdates(result.link_updates) || undefined,
          undo: () => moveBack(back),
        };
      }
      const skipped = result.skipped_entries ?? 0;
      if (skipped === 1) return { message: 'Items copied. One ignored entry was skipped.' };
      return { message: skipped > 1 ? `Items copied. ${skipped} ignored entries were skipped.` : 'Items copied.' };
    }
  }
}

export function DriveOrganizeDialog({ userID, action, close, submit, refresh, sheet = false }: {
  userID: string;
  action: OrganizeAction;
  close: () => void;
  submit: (action: OrganizeAction, value?: string) => Promise<unknown>;
  /** Show a name form as a small sheet (phone) instead of a dialog. */
  sheet?: boolean;
  refresh: () => Promise<void>;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [hiddenName, setHiddenName] = useState(
    () => (action.kind === 'new-folder' ? (action.initialName ?? '') : action.kind === 'rename' ? action.item.name : '').startsWith('.'),
  );
  const firstField = useRef<HTMLInputElement>(null);
  const firstPickerControl = useRef<HTMLButtonElement>(null);
  const nameID = useId();

  async function run(value?: string) {
    if (pending) return;
    setPending(true);
    setError('');
    try {
      await submit(action, value);
      close();
    } catch (reason) {
      if (reason instanceof APIError && reason.code === 'drive_partial_mutation') {
        await refresh();
      }
      setError(reason instanceof APIError ? reason.message : reason instanceof Error ? reason.message : 'The storage operation failed. Try again.');
      setPending(false);
    }
  }

  if (action.kind === 'move' || action.kind === 'copy') {
    const verb = action.kind === 'move' ? 'Move' : 'Copy';
    return (
      <Dialog title={verb + ' to folder'} testID="drive-destination" variant="account"
        initialFocus={firstPickerControl}
        dirty={pending ? true : undefined}
        close={() => {
          if (pending) return false;
          close();
        }}>
        <DriveFolderPicker userID={userID} pending={pending} error={error} confirmLabel={verb + ' here'}
          invalidMessage="Choose a different destination folder."
          canBrowse={(item) => !action.items.some(({ id }) => id === item.id)}
          canSelect={(folder, crumbs) => canTransferTo(action.items, folder, crumbs.map(({ id }) => id))}
          firstControl={firstPickerControl} close={close} submit={run} />
      </Dialog>
    );
  }

  const title = action.kind === 'rename' ? 'Rename' : 'New folder';
  const originalName = action.kind === 'rename'
    ? action.item.name
    : action.kind === 'new-folder'
      ? (action.initialName ?? '')
      : '';
  const lastDot = action.kind === 'rename' && action.item.kind === 'file' ? originalName.lastIndexOf('.') : -1;
  const hasExtension = lastDot > 0 && lastDot < originalName.length - 1;
  const basename = hasExtension ? originalName.slice(0, lastDot) : originalName;
  const extension = hasExtension ? originalName.slice(lastDot) : '';
  const extensionID = nameID + '-extension';
  const hiddenID = nameID + '-hidden';
  const description = [extension && extensionID, hiddenName && hiddenID].filter(Boolean).join(' ') || undefined;

  function submitName(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = firstField.current?.value;
    if (name) void run(name + extension);
  }
  const form = (
      <form id={nameID + '-form'} className="account-form" onSubmit={submitName}>
        <div className={extension ? 'account-field grid-cols-[minmax(0,1fr)_fit-content(40%)] items-center gap-x-2' : 'account-field'}>
          <label className="col-span-full" htmlFor={nameID}>Name</label>
          <input ref={firstField} id={nameID} required autoComplete="off"
            aria-describedby={description}
            onChange={(event) => setHiddenName(event.target.value.startsWith('.'))}
            onFocus={(event) => event.currentTarget.select()}
            defaultValue={basename} disabled={pending} />
          {extension && <span id={extensionID} className="muted min-w-0 wrap-anywhere" dir="auto">{extension}</span>}
        </div>
        {hiddenName && <p id={hiddenID} className="muted" role="status">This name starts with a dot and will be hidden in Drive.</p>}
        {error && <p className="drive-error" role="alert">{error}</p>}
        {!sheet && <div className="account-actions">
          <button type="submit" className="primary-button" disabled={pending}>{action.kind === 'rename' ? 'Rename' : 'Create folder'}</button>
          <button type="button" className="secondary-button" disabled={pending} onClick={close}>Cancel</button>
        </div>}
      </form>
  );
  if (sheet) {
    return (
      <Sheet title={title} testID="drive-name" width="narrow" initialFocus={firstField}
        dirty={pending ? true : undefined}
        close={() => {
          if (pending) return false;
          close();
        }}
        footer={<div className="account-actions">
          <button type="submit" form={nameID + '-form'} className="primary-button" disabled={pending}>{action.kind === 'rename' ? 'Rename' : 'Create folder'}</button>
          <button type="button" className="secondary-button" disabled={pending} onClick={close}>Cancel</button>
        </div>}>
        {form}
      </Sheet>
    );
  }
  return (
    <Dialog title={title} testID="drive-name" variant="account"
      initialFocus={firstField}
      dirty={pending ? true : undefined}
      close={() => {
        if (pending) return false;
        close();
      }}>
      {form}
    </Dialog>
  );
}
