import { useMutation, useQueryClient } from '@tanstack/react-query';
import { apiClient } from '../api/client';
import { checkResponse, requireData } from '../api/result';
import type { components } from '../api/schema';
import { newIdempotencyKey } from '../api/idempotency';
import { mailAccountsKey, type MailAccount } from './accounts-query';
import { mailFoldersKey, type MailFolder } from './api';
import { beginDiscardOpenDrafts, closeDiscardedCompose } from './compose/store';
import { clearCachedMoveSuggestions } from './move-suggestions-api';

export type EmptyMailFolderResult = components['schemas']['EmptyMailFolderResult'];

/** The drag type message rows carry; the rows themselves stay in page state. */
export const MAIL_ROWS_DRAG_TYPE = 'application/x-outpost-mail-rows';

/**
 * Whether Outpost lets the User rename or delete a folder. Inbox, the
 * folders holding a role, and folders that hold one of those stay put; the
 * server checks the same and answers 409 folder_protected.
 */
export function folderIsProtected(folder: MailFolder, all: MailFolder[]): boolean {
  if (folder.imap_name.toUpperCase() === 'INBOX' || folder.role || folder.detected_role) return true;
  if (!folder.delimiter) return false;
  const prefix = folder.imap_name + folder.delimiter;
  return all.some(
    (f) => f.account_id === folder.account_id && f.imap_name.startsWith(prefix) && (f.role || f.detected_role),
  );
}

export type FolderDialogState =
  | { kind: 'create'; accountID: string; parent?: MailFolder }
  | { kind: 'rename'; folder: MailFolder }
  | { kind: 'delete'; folder: MailFolder }
  | { kind: 'empty'; folder: MailFolder; accountName?: string };

export interface CreateFolderRequest {
  accountID: string;
  name: string;
  parentFolderID?: string;
  /** One key per dialog, so a retried Create makes the folder once. */
  retryKey: string;
}

export function useCreateMailFolder(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (req: CreateFolderRequest): Promise<MailFolder> =>
      requireData(
        await apiClient.POST('/api/v1/mail/folders', {
          params: { header: { 'Idempotency-Key': req.retryKey } },
          body: { account_id: req.accountID, name: req.name, parent_folder_id: req.parentFolderID || undefined },
        }),
      ),
    onSettled: () => void queryClient.invalidateQueries({ queryKey: mailFoldersKey(userID) }),
  });
}

export function useRenameMailFolder(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, name }: { id: string; name: string }): Promise<MailFolder> =>
      requireData(await apiClient.PATCH('/api/v1/mail/folders/{id}', { params: { path: { id } }, body: { name } })),
    onSettled: () => void queryClient.invalidateQueries({ queryKey: mailFoldersKey(userID) }),
  });
}

export function useDeleteMailFolder(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      checkResponse(await apiClient.DELETE('/api/v1/mail/folders/{id}', { params: { path: { id } } }));
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: mailFoldersKey(userID) });
      clearCachedMoveSuggestions(queryClient, userID);
    },
  });
}

export function useEmptyMailFolder(userID: string, onEmptied?: (folder: MailFolder) => void) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (id: string): Promise<EmptyMailFolderResult> => {
      const folder = queryClient.getQueryData<MailFolder[]>(mailFoldersKey(userID))?.find((f) => f.id === id);
      const release =
        folder?.role === 'drafts'
          ? beginDiscardOpenDrafts({ all: true, accountID: folder.account_id })
          : () => undefined;
      try {
        const result = requireData(await apiClient.POST('/api/v1/mail/folders/{id}/empty', { params: { path: { id } } }));
        if (result.folder.role === 'drafts') {
          closeDiscardedCompose({
            draftIDs: result.discarded_draft_ids,
            messageIDs: result.discarded_message_ids,
          });
        }
        return result;
      } finally {
        release();
      }
    },
    onSuccess: (result) => {
      queryClient.setQueryData<MailFolder[]>(mailFoldersKey(userID), (folders) =>
        folders?.map((f) => {
          if (f.id === result.folder.id) return result.folder;
          if (
            result.folder.pop3_trash_usage &&
            f.account_id === result.folder.account_id &&
            (f.role === 'trash' || f.role === 'spam')
          ) {
            return { ...f, pop3_trash_usage: result.folder.pop3_trash_usage };
          }
          return f;
        }),
      );
      if (result.folder.pop3_trash_usage) {
        queryClient.setQueryData<MailAccount[]>(mailAccountsKey(userID), (accounts) =>
          accounts?.map((a) =>
            a.id === result.folder.account_id && a.pop3
              ? { ...a, pop3: { ...a.pop3, trash_usage: result.folder.pop3_trash_usage } }
              : a,
          ),
        );
      }
      onEmptied?.(result.folder);
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['mail', userID, 'conversations'] });
      void queryClient.invalidateQueries({ queryKey: ['mail', userID, 'conversation'] });
      void queryClient.invalidateQueries({ queryKey: ['mail', userID, 'messages'] });
      void queryClient.invalidateQueries({ queryKey: ['mail', userID, 'message'] });
      void queryClient.invalidateQueries({ queryKey: ['mail', userID, 'drafts-view'] });
      void queryClient.invalidateQueries({ queryKey: ['mail', userID, 'search'] });
      void queryClient.invalidateQueries({ queryKey: mailFoldersKey(userID) });
      void queryClient.invalidateQueries({ queryKey: mailAccountsKey(userID) });
    },
  });
}
