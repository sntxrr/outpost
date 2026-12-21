import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type Dispatch, type MutableRefObject, type RefObject, type SetStateAction } from 'react';
import { apiClient } from '../api/client';
import { APIError, checkResponse, requireData } from '../api/result';
import type { SelectionController } from '../components/selection';
import { showToast } from '../components/ui/toast';
import { formatBulkTrashToast, formatSingleTrashToast } from '../components/ui/trash-toast';
import type { AddressBook, BulkAction } from './contact-bulk-dialog';
import type { ContactDraftSession } from './contact-draft-store';
import { refreshContactGroups, useAddContactsToGroup } from './contact-groups';
import { displayName } from './contact-list';
import {
  contactsQueryRoot,
  isStale,
  type ContactDetailData,
  type ContactEdit,
  type ContactMeta,
  type ContactOutput,
  type ContactSummary,
  type FollowingDeleteChoice,
  type SelectedContact,
} from './contacts-types';
import { runBatchedRequests } from '../tasks/archive-trash-views';

export interface UseContactsMutationsOptions {
  userID: string;
  activeBook: string;
  groupID: string;
  contactID: string;
  mode: 'new' | 'edit' | undefined;
  restoredDraft: ContactDraftSession | undefined;
  detailRefetch: () => Promise<unknown>;
  detailPaneRef: RefObject<HTMLDivElement | null>;
  selectionRef: MutableRefObject<SelectionController<ContactSummary, ContactMeta> | null>;
  selectedContactsRef: MutableRefObject<SelectedContact[]>;
  selectRef: MutableRefObject<(id: string, book?: string) => void>;
  recordLocalSaveRef: MutableRefObject<(card: ContactOutput, etag: string) => void>;
  guard: (action: () => void) => void;
  clearDraft: () => void;
  setAssignmentGroupID: Dispatch<SetStateAction<string>>;
  /** Hides the card of a Contact on its way to Trash, or shows it again after a restore or a failed delete. */
  markTrashed: (ids: readonly string[], trashed: boolean) => void;
}

export function useContactsMutations({
  userID,
  activeBook,
  groupID,
  contactID,
  mode,
  restoredDraft,
  detailRefetch,
  detailPaneRef,
  selectionRef,
  selectedContactsRef,
  selectRef,
  recordLocalSaveRef,
  guard,
  clearDraft,
  setAssignmentGroupID,
  markTrashed,
}: UseContactsMutationsOptions) {
  const cache = useQueryClient();
  const root = contactsQueryRoot(userID);
  const groupScope = { userID, bookID: activeBook };
  const [followingDeleteChoice, setFollowingDeleteChoice] = useState<FollowingDeleteChoice>();

  async function refreshAfterConflict(error: Error) {
    if (isStale(error)) {
      await detailRefetch();
      void cache.invalidateQueries({ queryKey: [...root, 'list', activeBook] });
    }
  }

  // Contact counts in the sidebar change with every add, move and delete.
  const refreshCounts = () => cache.invalidateQueries({ queryKey: [...root, 'books'] });

  const save = useMutation({
    mutationFn: async ({ body, key, ifMatch }: { body: ContactEdit; key: string; ifMatch: string }) => {
      const targetBook = activeBook || restoredDraft?.bookID || '';
      const targetContactID = contactID || restoredDraft?.contactID || '';
      const result = mode === 'new'
        ? await apiClient.POST('/api/v1/address-books/{id}/contacts', {
          params: { path: { id: targetBook } }, headers: { 'Idempotency-Key': key }, body,
        })
        : await apiClient.PATCH('/api/v1/contacts/{id}', {
          params: { path: { id: targetContactID } }, headers: { 'If-Match': ifMatch }, body,
        });
      return { card: requireData(result), etag: result.response.headers.get('ETag') ?? '' };
    },
    onError: refreshAfterConflict,
    onSuccess: (result) => {
      clearDraft();
      detailPaneRef.current?.scrollTo({ top: 0 });
      cache.setQueryData([...root, 'card', result.card.id], result);
      recordLocalSaveRef.current(result.card, result.etag);
      selectRef.current(result.card.id);
      void refreshCounts();
      void cache.invalidateQueries({ queryKey: [...root, 'list', result.card.address_book_id] });
      void cache.invalidateQueries({ queryKey: [...root, 'search'] });
    },
  });

  function trashContacts(
    contacts: SelectedContact[],
    targetBookID: string,
    followingTasksAction?: 'keep' | 'delete',
  ) {
    const ids = contacts.map(({ id }) => id);
    for (const id of ids) selectionRef.current?.deselect(id);
    markTrashed(ids, true);
    const only = contacts.length === 1 ? contacts[0] : undefined;
    const scope = { userID, bookID: targetBookID };
    void (async () => {
      try {
        if (only) {
          checkResponse(await apiClient.DELETE('/api/v1/contacts/{id}', {
            params: {
              path: { id: only.id },
              ...(followingTasksAction ? { query: { following_tasks_action: followingTasksAction } } : {}),
            },
            headers: { 'If-Match': only.if_match },
          }));
        } else {
          requireData(await apiClient.POST('/api/v1/address-books/{id}/contacts/bulk', {
            params: { path: { id: targetBookID } },
            body: { action: 'delete', contacts: contacts.map(({ id, if_match }) => ({ id, if_match })) },
          }));
        }
      } catch (failure) {
        markTrashed(ids, false);
        showToast({
          tone: 'error',
          message: only ? `${only.name} was not deleted` : 'No contacts were deleted',
          detail: (failure instanceof APIError && failure.status === 412) || (failure instanceof APIError && failure.status === 404)
            ? 'It changed somewhere else. Check it and try again.'
            : failure instanceof Error ? failure.message : undefined,
        });
        void cache.invalidateQueries({ queryKey: [...root, 'list', targetBookID] });
        for (const id of ids) void cache.invalidateQueries({ queryKey: [...root, 'card', id] });
        return;
      }

      for (const id of ids) {
        cache.removeQueries({ queryKey: [...root, 'card', id] });
        cache.removeQueries({ queryKey: [...root, 'vcard', id] });
      }
      void cache.invalidateQueries({ queryKey: [...root, 'list', targetBookID] });
      void cache.invalidateQueries({ queryKey: [...root, 'search'] });
      void cache.invalidateQueries({ queryKey: [...root, 'trash'] });
      void cache.invalidateQueries({ queryKey: ['tasks', userID] });
      await Promise.all([refreshCounts(), refreshContactGroups(cache, scope)]).catch(() => {});

      showToast({
        ...(only
          ? formatSingleTrashToast(only.name, 'contact')
          : formatBulkTrashToast(contacts.length, 'contact')),
        detail: followingTasksAction === 'delete'
          ? 'Linked tasks stay in Tasks Trash; Undo restores only the contact.'
          : undefined,
        action: {
          label: 'Undo',
          run: () => {
            void (async () => {
              const restoredIDs: string[] = [];
              const outcome = await runBatchedRequests(ids, async (id) => {
                const restored = requireData(
                  await apiClient.POST('/api/v1/contacts/trash/{id}/restore', {
                    params: { path: { id } },
                  }),
                );
                restoredIDs.push(id);
                return restored;
              });
              if (restoredIDs.length > 0) markTrashed(restoredIDs, false);
              await Promise.all([
                cache.invalidateQueries({ queryKey: root }),
                refreshContactGroups(cache, scope),
              ]).catch(() => {});
              if (outcome.failed > 0) {
                showToast({
                  tone: 'error',
                  message: outcome.succeeded > 0
                    ? `Restored ${outcome.succeeded} of ${ids.length} contacts`
                    : 'Could not restore contact',
                  detail: outcome.firstError instanceof Error ? outcome.firstError.message : undefined,
                });
              }
            })();
          },
        },
      });
    })();
  }

  // Moves selected Contact(s) to Trash immediately and offers an Undo toast
  // backed by Restore. The card closes in the same render (markTrashed), so
  // nothing requests a trashed ID while the URL catches up.
  function finishDeleteContacts(
    contacts: SelectedContact[],
    targetBookID: string,
    followingTasksAction?: 'keep' | 'delete',
  ) {
    const ids = contacts.map(({ id }) => id);
    // Unsaved edits to the open Contact ask first; "Keep editing" deletes nothing.
    if (ids.includes(contactID)) guard(() => {
      selectRef.current('');
      trashContacts(contacts, targetBookID, followingTasksAction);
    });
    else trashContacts(contacts, targetBookID, followingTasksAction);
  }

  function deleteContacts(
    contacts: SelectedContact[],
    targetBookID = activeBook,
    knownFollowingTaskCount?: number,
  ) {
    if (contacts.length === 1) {
      const only = contacts[0]!;
      const cached = cache.getQueryData<ContactDetailData>([...root, 'card', only.id]);
      const count = knownFollowingTaskCount ?? cached?.card.following_task_count;
      if (count !== undefined && count > 0) {
        setFollowingDeleteChoice({ contact: only, bookID: targetBookID, followingTaskCount: count });
        return;
      }
      void apiClient
        .GET('/api/v1/contacts/{id}', { params: { path: { id: only.id } } })
        .then((res) => {
          const fetchedCount = res.data?.following_task_count ?? 0;
          if (fetchedCount > 0) {
            setFollowingDeleteChoice({ contact: only, bookID: targetBookID, followingTaskCount: fetchedCount });
          } else {
            finishDeleteContacts(contacts, targetBookID);
          }
        })
        .catch(() => {
          finishDeleteContacts(contacts, targetBookID);
        });
      return;
    }
    finishDeleteContacts(contacts, targetBookID);
  }

  const bulk = useMutation({
    // contacts names the Contacts when the card, context menu or drag-drop acts on a
    // specific target; otherwise the action applies to the current selection.
    mutationFn: async ({
      action,
      destination,
      contacts = selectedContactsRef.current,
      sourceBookID = activeBook,
    }: {
      action: BulkAction;
      destination?: AddressBook;
      contacts?: SelectedContact[];
      sourceBookID?: string;
    }) =>
      requireData(await apiClient.POST('/api/v1/address-books/{id}/contacts/bulk', {
        params: { path: { id: sourceBookID } },
        body: { action, destination_book_id: destination?.id, contacts: contacts.map(({ id, if_match }) => ({ id, if_match })) },
      })),
    onSuccess: async (_, { action, destination, contacts = selectedContactsRef.current, sourceBookID = activeBook }) => {
      const ids = contacts.map(({ id }) => id);
      if (action !== 'copy' && ids.includes(contactID)) selectRef.current('');
      for (const id of action === 'copy' ? [] : ids) {
        cache.removeQueries({ queryKey: [...root, 'card', id] });
        cache.removeQueries({ queryKey: [...root, 'vcard', id] });
      }
      for (const id of ids) selectionRef.current?.deselect(id);
      setAssignmentGroupID('');
      await Promise.all([
        refreshCounts(),
        refreshContactGroups(cache, { userID, bookID: sourceBookID }),
        destination && refreshContactGroups(cache, { userID, bookID: destination.id }),
      ]);
    },
    onError: async (_, { destination, sourceBookID = activeBook }) => {
      await Promise.all([
        refreshContactGroups(cache, { userID, bookID: sourceBookID }),
        destination && refreshContactGroups(cache, { userID, bookID: destination.id }),
        cache.invalidateQueries({ queryKey: [...root, 'books'] }),
      ]);
    },
  });

  const groupDrop = useAddContactsToGroup(userID);

  const merge = useMutation({
    mutationFn: async ({ survivorID, contacts }: { survivorID: string; contacts: SelectedContact[] }) => {
      const result = await apiClient.POST('/api/v1/address-books/{id}/contacts/merge', {
        params: { path: { id: activeBook } },
        body: { survivor_id: survivorID, confirmed: true, contacts: contacts.map(({ id, if_match }) => ({ id, if_match })) },
      });
      return { card: requireData(result), etag: result.response.headers.get('ETag') ?? '' };
    },
    onSuccess: async (result, { contacts }) => {
      for (const { id } of contacts) {
        if (id !== result.card.id) cache.removeQueries({ queryKey: [...root, 'card', id] });
        cache.removeQueries({ queryKey: [...root, 'vcard', id] });
        cache.removeQueries({ queryKey: [...root, 'merge-preview', id] });
      }
      cache.setQueryData([...root, 'card', result.card.id], result);
      selectRef.current(result.card.id);
      selectionRef.current?.clear();
      setAssignmentGroupID('');
      await Promise.all([refreshCounts(), refreshContactGroups(cache, groupScope)]);
    },
    onError: async (failure) => {
      if (isStale(failure) || (failure instanceof APIError && failure.status === 404)) {
        selectionRef.current?.clear();
      }
      await refreshContactGroups(cache, groupScope);
      if (contactID) await detailRefetch();
    },
  });

  const busy = save.isPending || bulk.isPending || merge.isPending || groupDrop.isPending;
  const changed = isStale(save.error);

  return {
    save,
    bulk,
    merge,
    groupDrop,
    busy,
    changed,
    followingDeleteChoice,
    setFollowingDeleteChoice,
    deleteContacts,
    finishDeleteContacts,
  };
}

export type ContactsMutations = ReturnType<typeof useContactsMutations>;

export function formatBulkFailure(
  bulkError: Error | null,
  action: BulkAction | undefined,
  contacts: SelectedContact[],
): string {
  const failedContact = bulkError instanceof APIError
    ? contacts.find(({ id }) => id === bulkError.contactID)
    : undefined;
  return bulkError instanceof APIError && bulkError.status < 500
    ? `No Contacts were ${{ move: 'moved', copy: 'copied', delete: 'deleted' }[action ?? 'delete']}. ${failedContact?.name ? `${failedContact.name}: ` : ''}${bulkError.message}${
      isStale(bulkError) || bulkError.status === 404 ? ' Clear the selection and choose the current Contacts before trying again.' : ''
    }`
    : 'Could not confirm the result. Check the Address Book before trying again.';
}
