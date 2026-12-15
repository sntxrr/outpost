import { useMutation, useQueryClient } from '@tanstack/react-query';
import { apiClient } from '../api/client';
import { checkResponse, requireData } from '../api/result';
import type { components } from '../api/schema';
import { newIdempotencyKey } from '../api/idempotency';
import { mailFoldersKey, type MailFolder } from './api';
import { beginDiscardOpenDrafts, closeDiscardedCompose } from './compose/store';
import { clearCachedMoveSuggestions } from './move-suggestions-api';

export type EmptyMailFolderResult = components['schemas']['EmptyMailFolderResult'];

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
        folders?.map((f) => (f.id === result.folder.id ? result.folder : f)),
      );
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
    },
  });
}
