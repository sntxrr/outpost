import { useId, useLayoutEffect, useRef, useState } from 'react';
import type { components } from '../api/schema';
import { Dialog } from '../components/ui/dialog';
import { PHONE_OVERLAY_CLASSES, usePhoneNativeDialog } from '../components/ui/use-phone-native-dialog';

export type AddressBook = components['schemas']['AddressBook'];
export type BulkAction = components['schemas']['BulkContactsInputBody']['action'];

export function selectionLabel(count: number) {
  return count === 1 ? '1 Contact' : `${count} Contacts`;
}

export function BulkContactDialog({ action, count, bookName, synced, destinations, close, confirm }: {
  action: BulkAction;
  count: number;
  /** The Address Book the Contacts are in, named when deleting. */
  bookName?: string;
  /** The source Address Book syncs with a provider, which a move or delete also changes. */
  synced?: boolean;
  destinations: AddressBook[];
  close: () => void;
  confirm: (destination?: AddressBook) => void;
}) {
  const headingID = useId();
  const descriptionID = useId();
  const destinationID = useId();
  const [bookID, setBookID] = useState('');
  const destination = destinations.find(({ id }) => id === bookID);
  const move = action !== 'delete';
  const verb = action === 'copy' ? 'Copy' : 'Move';
  const modal = usePhoneNativeDialog({
    open: true,
    onClose: close,
    dirty: move ? Boolean(bookID) : false,
  });

  useLayoutEffect(() => {
    const node = modal.dialogRef.current;
    if (node && !node.open) node.showModal();
  }, [modal.dialogRef]);

  return (
    <dialog
      className={`contact-bulk-dialog ${PHONE_OVERLAY_CLASSES.sheet}`}
      aria-labelledby={headingID}
      aria-describedby={descriptionID}
      {...modal.dialogProps}
    >
      {modal.isPhone && (
        <div className={PHONE_OVERLAY_CLASSES.handle} aria-hidden="true" data-testid="contact-bulk-dialog-handle" />
      )}
      <div className="contact-native-sheet-body">
        <h2 id={headingID}>{move ? `${verb} ${selectionLabel(count)}` : `Delete ${selectionLabel(count)}${bookName ? ' from ' + bookName : ''}?`}</h2>
        <p id={descriptionID}>{action === 'copy'
          ? 'Each copy is a new, editable Contact with the same details. Group memberships are not copied.'
          : move ? 'Moving removes the selected Contacts from their Groups in this Address Book.'
            : 'The selected Contacts and their Group memberships are deleted. You can undo it for a few seconds.'}
          {synced && action !== 'copy' && ' They will also be deleted from the provider account this Address Book syncs with.'}
          {move && destination?.sync_connection_id && ` They will be added to the provider account ${destination.name} syncs with.`}</p>
        <form aria-labelledby={headingID} onSubmit={(event) => {
          event.preventDefault();
          if (move && !destination) return;
          modal.closeDialog();
          confirm(destination);
        }}>
          {move && <>
            <label htmlFor={destinationID}>Destination Address Book</label>
            <select id={destinationID} required value={bookID} onChange={(event) => setBookID(event.target.value)}>
              <option value="" disabled>Choose an Address Book</option>
              {destinations.map((book) => <option key={book.id} value={book.id}>{book.name}</option>)}
            </select>
          </>}
          <div className="contact-bulk-dialog-actions">
            <button type="button" onClick={modal.closeDialog}>Cancel</button>
            <button type="submit" disabled={move && !destination}>
              {move ? `${verb} Contacts` : 'Delete Contacts'}
            </button>
          </div>
        </form>
      </div>
    </dialog>
  );
}

/**
 * Prompts whether to Copy or Move contacts dropped onto another writable
 * Address Book. A read-only source Address Book only allows copying out.
 */
export function DropTransferDialog({
  count,
  singleName,
  sourceBook,
  destination,
  loading = false,
  error,
  close,
  choose,
}: {
  count: number;
  singleName?: string;
  sourceBook?: Pick<AddressBook, 'name' | 'writable' | 'sync_connection_id'>;
  destination: Pick<AddressBook, 'name' | 'sync_connection_id'>;
  loading?: boolean;
  error?: string;
  close: () => void;
  choose: (action: 'copy' | 'move') => void;
}) {
  const copyRef = useRef<HTMLButtonElement>(null);
  // Only offer Move when the source book is known to be writable.
  const canMove = sourceBook?.writable === true;
  const sourceName = sourceBook?.name ?? 'the current Address Book';
  const subject = count === 1 && singleName ? singleName : selectionLabel(count);
  const one = count === 1;

  return (
    <Dialog
      title={canMove ? `Copy or move to ${destination.name}?` : `Copy to ${destination.name}?`}
      testID="contact-drop-transfer-dialog"
      variant="account"
      initialFocus={copyRef}
      close={close}
    >
      <div className="account-form contact-drop-dialog">
        {canMove ? (
          <>
            <p>Choose what to do with {subject}.</p>
            <p className="contact-drop-dialog-detail">
              Copy keeps {one ? 'the original' : 'the originals'} in {sourceName} and creates{' '}
              {one ? 'a new editable contact' : 'new editable contacts'} in {destination.name} without group memberships.
              {' '}Move transfers {one ? 'it' : 'them'} to {destination.name} and removes {one ? 'it' : 'them'} from{' '}
              {one ? 'its' : 'their'} groups in {sourceName}.
              {sourceBook?.sync_connection_id && ` Moving also deletes ${one ? 'it' : 'them'} from the provider account ${sourceBook.name} syncs with.`}
              {destination.sync_connection_id && ` Both options add ${one ? 'it' : 'them'} to the provider account ${destination.name} syncs with.`}
            </p>
          </>
        ) : (
          <>
            <p>
              {sourceBook
                ? `${sourceName} is read only, so ${subject} can only be copied to ${destination.name}.`
                : `${subject} can only be copied to ${destination.name} right now.`}
            </p>
            <p className="contact-drop-dialog-detail">
              Copy creates {one ? 'a new editable contact' : 'new editable contacts'} in {destination.name} without group memberships.
              {destination.sync_connection_id && ` ${one ? 'It' : 'They'} will also be added to the provider account ${destination.name} syncs with.`}
            </p>
          </>
        )}
        {loading && <p role="status">Checking contact details…</p>}
        {error && <p role="alert">{error}</p>}
        <div className="account-actions">
          <button type="button" className="secondary-button" onClick={close}>Cancel</button>
          {canMove ? (
            <>
              <button
                ref={copyRef}
                type="button"
                className="secondary-button"
                disabled={loading || Boolean(error)}
                onClick={() => choose('copy')}
              >
                Copy
              </button>
              <button
                type="button"
                className="primary-button"
                disabled={loading || Boolean(error)}
                onClick={() => choose('move')}
              >
                Move
              </button>
            </>
          ) : (
            <button
              ref={copyRef}
              type="button"
              className="primary-button"
              disabled={loading || Boolean(error)}
              onClick={() => choose('copy')}
            >
              Copy
            </button>
          )}
        </div>
      </div>
    </Dialog>
  );
}
