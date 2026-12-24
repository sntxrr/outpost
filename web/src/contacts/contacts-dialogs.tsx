import type { ReactNode } from 'react';
import { ConfirmDialog } from '../components/ui/confirm-dialog';
import { Dialog } from '../components/ui/dialog';
import { Sheet } from '../components/ui/sheet';
import { deleteContactWithFollowingTasksLabel } from '../tasks/follow';
import { BookNameDialog } from './address-book-sidebar';
import { BulkContactDialog, DropTransferDialog } from './contact-bulk-dialog';
import { GroupAssignment } from './contact-groups';
import { ContactMergeDialog } from './contact-merge-dialog';
import type { BulkDialogState, SelectedContact } from './contacts-types';
import type { ContactDraftGuard } from './use-contact-draft-guard';
import type { ContactsData } from './use-contacts-data';
import type { ContactsDrag } from './use-contacts-drag';
import type { ContactsMutations } from './use-contacts-mutations';

export interface ContactsDialogsProps {
  userID: string;
  phone: boolean;
  data: ContactsData;
  draft: ContactDraftGuard;
  mutations: ContactsMutations;
  drag: ContactsDrag;
  mergeContacts: SelectedContact[] | undefined;
  bulkDialog: BulkDialogState | undefined;
  groupDialogContacts: SelectedContact[] | undefined;
  newBookOpen: boolean;
  newBookSeed: string;
  listsOpen: boolean;
  sidebar: ReactNode;
  settingsLink: ReactNode;
  onCloseMerge: (selectionChanged: boolean) => void;
  onCloseBulkDialog: (fromMoreMenu?: boolean) => void;
  onCloseGroupDialog: () => void;
  onCompleteGroupDialog: (assigned: string[]) => void;
  onCloseNewBook: () => void;
  onSavedNewBook: (bookID: string) => void;
  onCloseLists: () => void;
}

export function ContactsDialogs({
  userID,
  phone,
  data,
  draft,
  mutations,
  drag,
  mergeContacts,
  bulkDialog,
  groupDialogContacts,
  newBookOpen,
  newBookSeed,
  listsOpen,
  sidebar,
  settingsLink,
  onCloseMerge,
  onCloseBulkDialog,
  onCloseGroupDialog,
  onCompleteGroupDialog,
  onCloseNewBook,
  onSavedNewBook,
  onCloseLists,
}: ContactsDialogsProps) {
  const { activeBook, addressBooks, destinations, sourceBook, syncedSource, writableSource } = data;
  const { busy, bulk, merge, followingDeleteChoice, setFollowingDeleteChoice, deleteContacts, finishDeleteContacts } = mutations;
  const groupScope = { userID, bookID: activeBook };

  return (
    <>
      {mergeContacts && (
        <ContactMergeDialog
          choices={mergeContacts}
          userID={userID}
          synced={syncedSource}
          close={onCloseMerge}
          confirm={(survivorID) => merge.mutate({ survivorID, contacts: mergeContacts })}
        />
      )}
      {draft.leaving && (
        <ConfirmDialog
          title="Discard your changes?"
          message="The changes to this contact are not saved."
          confirmLabel="Discard changes"
          cancelLabel="Keep editing"
          destructive
          testID="discard-contact"
          onConfirm={draft.confirmLeaving}
          close={draft.cancelLeaving}
        />
      )}
      {draft.navBlocked && (
        <ConfirmDialog
          title="Discard your changes?"
          message="The changes to this contact are not saved."
          confirmLabel="Discard changes"
          cancelLabel="Keep editing"
          destructive
          testID="discard-contact"
          onConfirm={draft.proceedNav}
          close={draft.resetNav}
        />
      )}
      {followingDeleteChoice && (
        <Dialog
          title={`Move ${followingDeleteChoice.contact.name} to Trash?`}
          testID="contact-delete-following-dialog"
          close={() => setFollowingDeleteChoice(undefined)}
        >
          <div className="confirm-dialog-body">
            <p className="confirm-dialog-message">
              {followingDeleteChoice.followingTaskCount === 1
                ? '1 task follows this contact’s birthday. Deleted tasks move to Trash.'
                : `${followingDeleteChoice.followingTaskCount} tasks follow this contact’s birthday. Deleted tasks move to Trash.`}
            </p>
            <div className="confirm-dialog-actions">
              <button
                type="button"
                className="secondary-button"
                autoFocus
                onClick={() => setFollowingDeleteChoice(undefined)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="secondary-button"
                data-testid="contact-delete-only"
                onClick={() => {
                  const choice = followingDeleteChoice;
                  setFollowingDeleteChoice(undefined);
                  finishDeleteContacts([choice.contact], choice.bookID, 'keep');
                }}
              >
                Move only the contact to Trash
              </button>
              <button
                type="button"
                className="primary-button"
                data-tone="danger"
                data-testid="contact-delete-with-tasks"
                onClick={() => {
                  const choice = followingDeleteChoice;
                  setFollowingDeleteChoice(undefined);
                  finishDeleteContacts([choice.contact], choice.bookID, 'delete');
                }}
              >
                {deleteContactWithFollowingTasksLabel(followingDeleteChoice.followingTaskCount)}
              </button>
            </div>
          </div>
        </Dialog>
      )}
      {bulkDialog && (
        <BulkContactDialog
          action={bulkDialog.action}
          count={bulkDialog.contacts.length}
          synced={syncedSource}
          destinations={destinations}
          bookName={sourceBook?.name}
          close={() => onCloseBulkDialog(bulkDialog.fromMoreMenu)}
          confirm={(destination) => {
            if (bulkDialog.action === 'delete') deleteContacts(bulkDialog.contacts);
            else bulk.mutate({ action: bulkDialog.action, destination, contacts: bulkDialog.contacts });
          }}
        />
      )}
      {drag.dropTransfer && (
        <DropTransferDialog
          count={drag.dropTransfer.contacts.length}
          singleName={drag.dropTransfer.contacts.length === 1 ? drag.dropTransfer.contacts[0]!.name : undefined}
          sourceBook={addressBooks.find(({ id }) => id === drag.dropTransfer!.sourceBookID)}
          destination={drag.dropTransfer.destination}
          loading={drag.dropTransfer.loading}
          error={drag.dropTransfer.error}
          close={drag.closeDropTransfer}
          choose={drag.chooseDropTransfer}
        />
      )}
      {groupDialogContacts && writableSource && (
        <Dialog
          title="Add to group"
          testID="contact-group-dialog"
          variant="account"
          close={onCloseGroupDialog}
        >
          <GroupAssignment
            scope={groupScope}
            contactIDs={groupDialogContacts.map(({ id }) => id)}
            bulk={groupDialogContacts.length > 1}
            disabled={busy}
            complete={onCompleteGroupDialog}
          />
        </Dialog>
      )}
      {newBookOpen && (
        <BookNameDialog
          userID={userID}
          initialName={newBookSeed}
          close={onCloseNewBook}
          saved={(book) => onSavedNewBook(book.id)}
        />
      )}
      {phone && listsOpen && (
        <Sheet title="Lists" testID="contacts-lists" close={onCloseLists}>
          {sidebar}
          <div className="sidebar-settings-footer">{settingsLink}</div>
        </Sheet>
      )}
    </>
  );
}
