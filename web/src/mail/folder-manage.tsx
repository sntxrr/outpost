import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { Folder, FolderPlus } from 'lucide-react';
import { newIdempotencyKey } from '../api/idempotency';
import type { MailFolder } from './api';
import { folderIcon, folderLabel } from './folder-tree';
import {
  folderIsProtected,
  MAIL_ROWS_DRAG_TYPE,
  useCreateMailFolder,
  useDeleteMailFolder,
  useEmptyMailFolder,
  useRenameMailFolder,
  type FolderDialogState,
} from './folder-manage-api';
import {
  buildMovePickerOptions,
  folderSuggestionReasonLabel,
  resolveMovePickerActiveIndex,
  useMailFolderSuggestions,
  type MovePickerOption,
} from './move-suggestions-api';
import { PHONE_OVERLAY_CLASSES, usePhoneNativeDialog } from '../components/ui/use-phone-native-dialog';
import './folder-manage.css';

export { folderIsProtected, MAIL_ROWS_DRAG_TYPE, type FolderDialogState };

function useModal(onClose: () => void, options?: { dirty?: boolean; busy?: boolean }) {
  const modal = usePhoneNativeDialog({
    open: true,
    onClose,
    dirty: options?.dirty,
    busy: options?.busy,
    desktopLightDismiss: true,
  });
  useEffect(() => {
    const dialog = modal.dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, [modal.dialogRef]);
  return modal;
}

/** New folder, Rename, Delete and Empty Drafts/Trash/Spam, one dialog at a time. */
export function FolderDialog({
  userID,
  state,
  folders,
  draftsAccountCounts,
  onEmptied,
  onClose,
}: {
  userID: string;
  state: FolderDialogState;
  folders?: MailFolder[];
  draftsAccountCounts?: Record<string, number>;
  onEmptied?: (folder: MailFolder) => void;
  onClose: () => void;
}) {
  if (state.kind === 'delete') return <DeleteFolderDialog userID={userID} folder={state.folder} onClose={onClose} />;
  if (state.kind === 'empty') {
    const current = folders?.find((f) => f.id === state.folder.id) ?? state.folder;
    const draftCount = current.role === 'drafts' ? (draftsAccountCounts?.[current.account_id] ?? current.total_count) : undefined;
    return (
      <EmptyFolderDialog
        userID={userID}
        folder={current}
        accountName={state.accountName}
        draftCount={draftCount}
        onEmptied={onEmptied}
        onClose={onClose}
      />
    );
  }
  return <NameFolderDialog userID={userID} state={state} onClose={onClose} />;
}

function NameFolderDialog({
  userID,
  state,
  onClose,
}: {
  userID: string;
  state: Exclude<FolderDialogState, { kind: 'delete' | 'empty' }>;
  onClose: () => void;
}) {
  const titleID = useId();
  const errorID = useId();
  const create = useCreateMailFolder(userID);
  const rename = useRenameMailFolder(userID);
  const retryKey = useRef(newIdempotencyKey());
  const [name, setName] = useState(state.kind === 'rename' ? state.folder.display_name : '');
  const mutation = state.kind === 'create' ? create : rename;
  const modal = useModal(onClose, { busy: mutation.isPending });
  const title =
    state.kind === 'rename'
      ? `Rename “${folderLabel(state.folder)}”`
      : state.parent
        ? `New folder in “${folderLabel(state.parent)}”`
        : 'New folder';

  function submit(event: FormEvent) {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed || mutation.isPending) return;
    const done = { onSuccess: () => modal.closeDialog() };
    if (state.kind === 'create') {
      create.mutate({ accountID: state.accountID, name: trimmed, parentFolderID: state.parent?.id, retryKey: retryKey.current }, done);
    } else {
      rename.mutate({ id: state.folder.id, name: trimmed }, done);
    }
  }

  return (
    <dialog
      {...modal.dialogProps}
      className={`mail-folder-dialog ${PHONE_OVERLAY_CLASSES.sheet}`}
      aria-labelledby={titleID}
      data-testid="mail-folder-dialog"
    >
      <div className={PHONE_OVERLAY_CLASSES.handle} aria-hidden="true" data-testid="mail-folder-dialog-handle" />
      <form onSubmit={submit}>
        <h1 id={titleID}>{title}</h1>
        <label className="mail-folder-dialog-field">
          <span>Folder name</span>
          <input
            type="text"
            value={name}
            autoFocus
            required
            maxLength={200}
            readOnly={mutation.isPending}
            aria-invalid={mutation.isError || undefined}
            aria-describedby={mutation.isError ? errorID : undefined}
            onChange={(e) => {
              // The name being saved stays as sent until the server answers.
              if (mutation.isPending) return;
              setName(e.target.value);
              if (state.kind === 'create') retryKey.current = newIdempotencyKey();
              mutation.reset();
            }}
          />
        </label>
        {mutation.isError && (
          <p id={errorID} className="mail-folder-dialog-error" role="alert">
            {mutation.error.message}
          </p>
        )}
        <div className="mail-folder-dialog-actions">
          <button type="button" className="secondary-button" onClick={modal.closeDialog}>
            Cancel
          </button>
          <button type="submit" className="primary-button" disabled={!name.trim() || mutation.isPending}>
            {mutation.isPending ? 'Saving…' : state.kind === 'create' ? 'Create' : 'Rename'}
          </button>
        </div>
      </form>
    </dialog>
  );
}

function DeleteFolderDialog({ userID, folder, onClose }: { userID: string; folder: MailFolder; onClose: () => void }) {
  const titleID = useId();
  const del = useDeleteMailFolder(userID);
  const modal = useModal(onClose, { dirty: false, busy: del.isPending });
  const count = folder.total_count;
  const hasMail = count > 0;
  return (
    <dialog
      {...modal.dialogProps}
      className={`mail-folder-dialog ${PHONE_OVERLAY_CLASSES.sheet}`}
      aria-labelledby={titleID}
      data-testid="mail-folder-dialog"
      role="alertdialog"
    >
      <div className={PHONE_OVERLAY_CLASSES.handle} aria-hidden="true" data-testid="mail-folder-dialog-handle" />
      <h1 id={titleID}>Delete “{folderLabel(folder)}” permanently?</h1>
      {hasMail ? (
        <p>
          This folder has {count === 1 ? '1 message' : `${count} messages`}. Move {count === 1 ? 'it' : 'them'} to
          another folder or Trash first, so no mail is deleted with the folder.
        </p>
      ) : (
        <p>The empty folder is deleted from the mail server too.</p>
      )}
      {del.isError && (
        <p className="mail-folder-dialog-error" role="alert">
          {del.error.message}
        </p>
      )}
      <div className="mail-folder-dialog-actions">
        <button type="button" className="secondary-button" autoFocus onClick={modal.closeDialog}>
          {hasMail ? 'Close' : 'Cancel'}
        </button>
        {!hasMail && (
          <button
            type="button"
            className="primary-button mail-folder-danger"
            disabled={del.isPending}
            onClick={() => del.mutate(folder.id, { onSuccess: () => modal.closeDialog() })}
          >
            {del.isPending ? 'Deleting…' : 'Delete folder permanently'}
          </button>
        )}
      </div>
    </dialog>
  );
}

function EmptyFolderDialog({
  userID,
  folder,
  accountName,
  draftCount,
  onEmptied,
  onClose,
}: {
  userID: string;
  folder: MailFolder;
  accountName?: string;
  draftCount?: number;
  onEmptied?: (folder: MailFolder) => void;
  onClose: () => void;
}) {
  const titleID = useId();
  const empty = useEmptyMailFolder(userID, onEmptied);
  const modal = useModal(onClose, { dirty: false, busy: empty.isPending });
  const isDrafts = folder.role === 'drafts';
  const roleLabel = folder.role === 'spam' ? 'Spam' : isDrafts ? 'Drafts' : 'Trash';
  const actionLabel = `Empty ${roleLabel}`;
  const accountSuffix = accountName ? ` for ${accountName}` : '';
  const count = isDrafts ? (draftCount ?? folder.total_count) : folder.total_count;
  const isEmpty = count === 0;
  return (
    <dialog
      {...modal.dialogProps}
      className={`mail-folder-dialog ${PHONE_OVERLAY_CLASSES.sheet}`}
      aria-labelledby={titleID}
      data-testid="mail-folder-dialog"
      role="alertdialog"
    >
      <div className={PHONE_OVERLAY_CLASSES.handle} aria-hidden="true" data-testid="mail-folder-dialog-handle" />
      <h1 id={titleID}>{actionLabel}{accountSuffix}?</h1>
      {isEmpty ? (
        <p>{roleLabel}{accountSuffix} is already empty.</p>
      ) : isDrafts ? (
        <p>
          Permanently discard {count === 1 ? '1 draft' : `all ${count} drafts`} in Drafts{accountSuffix}? This can’t be undone.
        </p>
      ) : (
        <p>
          Permanently delete {count === 1 ? '1 message' : `all ${count} messages`} in {roleLabel}{accountSuffix}? This can’t be undone.
        </p>
      )}
      {empty.isError && (
        <p className="mail-folder-dialog-error" role="alert">
          {empty.error.message}
        </p>
      )}
      <div className="mail-folder-dialog-actions">
        <button type="button" className="secondary-button" autoFocus disabled={empty.isPending} onClick={modal.closeDialog}>
          {isEmpty ? 'Close' : 'Cancel'}
        </button>
        {!isEmpty && (
          <button
            type="button"
            className="primary-button mail-folder-danger"
            disabled={empty.isPending}
            onClick={() =>
              empty.mutate(folder.id, {
                onSuccess: () => modal.closeDialog(),
              })
            }
          >
            {empty.isPending ? 'Emptying…' : actionLabel}
          </button>
        )}
      </div>
    </dialog>
  );
}

/**
 * The V picker: opens immediately with cached folders and cross-device Recent
 * folders while loading up to 3 server-ranked Suggested custom folders
 * asynchronously. Type to filter, arrow keys to choose, Enter to move.
 * Late-arriving suggestions auto-highlight index 0 for V -> Enter only if the
 * User has not typed a query or pressed navigation keys yet.
 */
export function MoveFolderPicker({
  userID,
  folders,
  accountIDs,
  rowIDs,
  count,
  excludeFolderID,
  excludeRole,
  onMove,
  onClose,
}: {
  userID: string;
  folders: MailFolder[];
  /** The accounts the messages being moved belong to. */
  accountIDs: string[];
  /** Selected list row IDs (msg_... or thr_...) used for filing suggestions. */
  rowIDs: string[];
  count: number;
  /** The folder the messages are in now. */
  excludeFolderID?: string;
  /** The role of the folder every message is in now, as in All Inboxes. */
  excludeRole?: string;
  onMove: (folder: MailFolder) => void;
  onClose: () => void;
}) {
  const titleID = useId();
  const listID = useId();
  const [query, setQuery] = useState('');
  const [userInteracted, setUserInteracted] = useState(false);
  const [pinnedKey, setPinnedKey] = useState<string | null>(null);
  const [naming, setNaming] = useState<string | null>(null);
  const modal = useModal(onClose, { dirty: naming !== null ? undefined : false });
  const lastPointerRef = useRef<{ x: number; y: number } | null>(null);
  const oneAccount = accountIDs.length === 1 ? accountIDs[0] : undefined;

  const { suggested, recentIDs } = useMailFolderSuggestions(userID, {
    accountID: oneAccount,
    sourceFolderID: excludeFolderID,
    rowIDs,
    enabled: Boolean(oneAccount) && naming === null,
  });

  const options = useMemo(
    () =>
      buildMovePickerOptions({
        folders,
        accountID: oneAccount,
        excludeFolderID,
        excludeRole,
        query,
        suggested,
        recentIDs,
      }),
    [folders, oneAccount, excludeFolderID, excludeRole, query, suggested, recentIDs],
  );

  const activeIndex = resolveMovePickerActiveIndex(options, userInteracted, pinnedKey);
  const activeOption = options[activeIndex];
  const optionID = (o: MovePickerOption) => `${listID}-${o.key}`;
  const suggestedOptions = options.filter((o) => o.kind === 'folder' && o.section === 'suggested');
  const recentOptions = options.filter((o) => o.kind === 'folder' && o.section === 'recent');
  const otherOptions = options.filter((o) => o.kind === 'folder' && o.section === 'other');
  const folderMatches = suggestedOptions.length + recentOptions.length + otherOptions.length;
  const hasTopSection = suggestedOptions.length > 0 || recentOptions.length > 0;

  function choose(folder: MailFolder) {
    modal.closeDialog();
    onMove(folder);
  }

  function pick(option: MovePickerOption) {
    if (option.kind === 'new') setNaming(query.trim());
    else choose(option.folder);
  }

  function pinOptionAt(index: number) {
    const target = options[index];
    setUserInteracted(true);
    setPinnedKey(target ? target.key : null);
  }

  function onQueryChange(nextQuery: string) {
    const nextOptions = buildMovePickerOptions({
      folders,
      accountID: oneAccount,
      excludeFolderID,
      excludeRole,
      query: nextQuery,
      suggested,
      recentIDs,
    });
    setQuery(nextQuery);
    setUserInteracted(true);
    setPinnedKey(nextOptions[0]?.key ?? null);
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      pinOptionAt(Math.min(activeIndex + 1, options.length - 1));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      pinOptionAt(Math.max(activeIndex - 1, 0));
    } else if (event.key === 'Home' && event.ctrlKey) {
      event.preventDefault();
      pinOptionAt(0);
    } else if (event.key === 'End' && event.ctrlKey) {
      event.preventDefault();
      pinOptionAt(options.length - 1);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (activeOption) pick(activeOption);
    }
  }

  useEffect(() => {
    if (!activeOption || naming !== null) return;
    document.getElementById(optionID(activeOption))?.scrollIntoView({ block: 'nearest' });
  });

  function renderOption(o: MovePickerOption) {
    const index = options.indexOf(o);
    const Icon = o.kind === 'new' ? FolderPlus : o.folder.role ? folderIcon(o.folder.role) : Folder;
    const id = optionID(o);
    const nameID = `${id}-name`;
    const reasonID = o.kind === 'folder' && o.reason ? `${id}-reason` : undefined;
    return (
      <li
        key={o.key}
        id={id}
        role="option"
        aria-selected={index === activeIndex}
        aria-labelledby={reasonID ? nameID : undefined}
        aria-describedby={reasonID}
        data-new-folder={o.kind === 'new' || undefined}
        data-suggestion-reason={o.kind === 'folder' ? o.reason : undefined}
        onMouseMove={(e) => {
          // Ignore synthetic mousemove events fired when async Suggested rows
          // shift options underneath a stationary pointer.
          const prev = lastPointerRef.current;
          const moved =
            e.movementX !== 0 ||
            e.movementY !== 0 ||
            (prev !== null && (e.clientX !== prev.x || e.clientY !== prev.y));
          lastPointerRef.current = { x: e.clientX, y: e.clientY };
          if (moved) pinOptionAt(index);
        }}
        onClick={() => pick(o)}
      >
        <Icon size={15} aria-hidden="true" />
        <span id={reasonID ? nameID : undefined} className="mail-move-picker-name">
          {o.kind === 'new' ? (query.trim() ? `New folder “${query.trim()}”…` : 'New folder…') : o.path}
        </span>
        {o.kind === 'folder' && o.reason && (
          <span id={reasonID} className="mail-move-picker-reason">
            {folderSuggestionReasonLabel(o.reason)}
          </span>
        )}
      </li>
    );
  }

  const title = count === 1 ? 'Move to folder' : `Move ${count} selected to folder`;

  return (
    <dialog
      {...modal.dialogProps}
      className={`mail-folder-dialog mail-move-picker ${PHONE_OVERLAY_CLASSES.sheet}`}
      aria-labelledby={titleID}
      data-testid="mail-move-picker"
    >
      <div className={PHONE_OVERLAY_CLASSES.handle} aria-hidden="true" data-testid="mail-move-picker-handle" />
      {!oneAccount ? (
        <>
          <h1 id={titleID}>{title}</h1>
          <p role="alert">
            These messages are in different Mail Accounts. Messages move only within their own account, so select
            messages from one account.
          </p>
          <div className="mail-folder-dialog-actions">
            <button type="button" className="secondary-button" autoFocus onClick={modal.closeDialog}>
              Close
            </button>
          </div>
        </>
      ) : naming !== null ? (
        <NewFolderAndMove
          userID={userID}
          accountID={oneAccount}
          titleID={titleID}
          count={count}
          initialName={naming}
          onBack={() => setNaming(null)}
          onCreated={choose}
        />
      ) : (
        <>
          <h1 id={titleID}>{title}</h1>
          <input
            type="text"
            className="mail-move-picker-input"
            role="combobox"
            aria-label="Folder"
            aria-expanded="true"
            aria-controls={listID}
            aria-autocomplete="list"
            aria-activedescendant={activeOption ? optionID(activeOption) : undefined}
            placeholder="Type a folder name"
            data-dirty-ignore=""
            autoFocus
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            onKeyDown={onKeyDown}
          />
          {folderMatches === 0 && (
            <p className="mail-move-picker-empty" role="status">
              No folder matches.
            </p>
          )}
          <div id={listID} role="listbox" aria-label="Folders" className="mail-move-picker-list">
            {suggestedOptions.length > 0 && (
              <ul role="group" aria-labelledby={`${listID}-suggested`}>
                <li role="presentation" id={`${listID}-suggested`} className="mail-move-picker-heading">Suggested</li>
                {suggestedOptions.map(renderOption)}
              </ul>
            )}
            {recentOptions.length > 0 && (
              <ul role="group" aria-labelledby={`${listID}-recent`}>
                <li role="presentation" id={`${listID}-recent`} className="mail-move-picker-heading">Recent</li>
                {recentOptions.map(renderOption)}
              </ul>
            )}
            {otherOptions.length > 0 && (
              <ul role="group" aria-labelledby={`${listID}-all`}>
                {hasTopSection && (
                  <li role="presentation" id={`${listID}-all`} className="mail-move-picker-heading">Other folders</li>
                )}
                {otherOptions.map(renderOption)}
              </ul>
            )}
            <ul role="group" aria-label="New folder" className="mail-move-picker-new">
              {renderOption(options[options.length - 1]!)}
            </ul>
          </div>
          {modal.isPhone && (
            <div className="mail-folder-sheet-footer">
              <button type="button" className="secondary-button mail-folder-sheet-cancel" onClick={modal.closeDialog}>
                Cancel
              </button>
            </div>
          )}
        </>
      )}
    </dialog>
  );
}

/** New folder… in the picker: name it, and the mail moves there once it exists. */
function NewFolderAndMove({
  userID,
  accountID,
  titleID,
  count,
  initialName,
  onBack,
  onCreated,
}: {
  userID: string;
  accountID: string;
  titleID: string;
  count: number;
  initialName: string;
  onBack: () => void;
  onCreated: (folder: MailFolder) => void;
}) {
  const errorID = useId();
  const create = useCreateMailFolder(userID);
  const retryKey = useRef(newIdempotencyKey());
  const [name, setName] = useState(initialName);

  function submit(event: FormEvent) {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed || create.isPending) return;
    create.mutate({ accountID, name: trimmed, retryKey: retryKey.current }, { onSuccess: onCreated });
  }

  return (
    <form onSubmit={submit}>
      <h1 id={titleID}>{count === 1 ? 'Move to a new folder' : `Move ${count} selected to a new folder`}</h1>
      <label className="mail-folder-dialog-field">
        <span>Folder name</span>
        <input
          type="text"
          value={name}
          autoFocus
          required
          maxLength={200}
          readOnly={create.isPending}
          aria-invalid={create.isError || undefined}
          aria-describedby={create.isError ? errorID : undefined}
          onChange={(e) => {
            if (create.isPending) return;
            setName(e.target.value);
            retryKey.current = newIdempotencyKey();
            create.reset();
          }}
        />
      </label>
      {create.isError && (
        <p id={errorID} className="mail-folder-dialog-error" role="alert">
          {create.error.message}
        </p>
      )}
      <div className="mail-folder-dialog-actions">
        <button type="button" className="secondary-button" disabled={create.isPending} onClick={onBack}>
          Back
        </button>
        <button type="submit" className="primary-button" disabled={!name.trim() || create.isPending}>
          {create.isPending ? 'Creating…' : 'Create and move'}
        </button>
      </div>
    </form>
  );
}
