import { useMutation, useQueryClient, type InfiniteData } from '@tanstack/react-query';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { components } from '../api/schema';
import { mailFoldersKey, type MailFolder, type MailView } from './api';
import { invalidateMoveSuggestions, recordCachedRecentMoveFolder } from './move-suggestions-api';
import type { MovedMessage } from './undo';

export type MailMessageAction = components['schemas']['MailMessageActionRequest']['action'];

/** Actions that take the messages out of the folder the User is looking at. */
export const movingActions: ReadonlySet<MailMessageAction> = new Set(['archive', 'trash', 'delete', 'spam', 'not_spam', 'move_to_inbox', 'move']);

export interface MailActionRequest {
  action: MailMessageAction;
  /** Row IDs: thr_ for conversations, msg_ for single messages. */
  rowIDs: string[];
  /** The folder or view the rows come from; it scopes conversations. */
  folderID?: string;
  view?: MailView;
  destinationFolderID?: string;
}

type Page = { items?: { id: string }[] | null };

/** The most rows one action request takes (the API's maxItems). */
const MAX_ACTION_IDS = 500;

/**
 * Runs a message action. Rows that leave the current list disappear from the
 * cached pages at once; everything refetches when the server answers.
 */
export function useMailAction(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (req: MailActionRequest) => {
      // The API takes up to MAX_ACTION_IDS rows a request, so Select all
      // over a long list goes in batches, one after another.
      const changed: string[] = [];
      const moved: MovedMessage[] = [];
      for (let start = 0; start < req.rowIDs.length; start += MAX_ACTION_IDS) {
        const batch = req.rowIDs.slice(start, start + MAX_ACTION_IDS);
        const conversationIDs = batch.filter((id) => id.startsWith('thr_'));
        const messageIDs = batch.filter((id) => !id.startsWith('thr_'));
        const result = requireData(
          await apiClient.POST('/api/v1/mail/messages/actions', {
            body: {
              action: req.action,
              message_ids: messageIDs.length ? messageIDs : undefined,
              conversation_ids: conversationIDs.length ? conversationIDs : undefined,
              folder_id: req.folderID || undefined,
              view: req.folderID ? undefined : req.view,
              destination_folder_id: req.destinationFolderID || undefined,
            },
          }),
        );
        changed.push(...(result.message_ids ?? []));
        moved.push(...(result.moved ?? []));
      }
      return { message_ids: changed, moved };
    },
    onMutate: async (req) => {
      if (!movingActions.has(req.action)) return;
      if (
        (req.action === 'archive' || req.action === 'move' || req.action === 'move_to_inbox') &&
        (req.view === 'all_mail' || req.view === 'flagged')
      ) {
        return;
      }
      const gone = new Set(req.rowIDs);
      for (const kind of ['conversations', 'messages'] as const) {
        await queryClient.cancelQueries({ queryKey: ['mail', userID, kind] });
        queryClient.setQueriesData<InfiniteData<Page>>({ queryKey: ['mail', userID, kind] }, (data) =>
          data
            ? { ...data, pages: data.pages.map((p) => ({ ...p, items: (p.items ?? []).filter((it) => !gone.has(it.id)) })) }
            : data,
        );
      }
    },
    onSuccess: (result, req) => {
      if (
        req.action === 'move' &&
        req.destinationFolderID &&
        result.moved.some((m) => typeof m.move_history_id === 'number' && m.move_history_id > 0)
      ) {
        const destFolder = queryClient
          .getQueryData<MailFolder[]>(mailFoldersKey(userID))
          ?.find((f) => f.id === req.destinationFolderID);
        if (destFolder) {
          recordCachedRecentMoveFolder(queryClient, userID, destFolder.account_id, destFolder.id);
        }
        invalidateMoveSuggestions(queryClient, userID);
      }
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['mail', userID, 'conversations'] });
      void queryClient.invalidateQueries({ queryKey: ['mail', userID, 'conversation'] });
      void queryClient.invalidateQueries({ queryKey: ['mail', userID, 'messages'] });
      void queryClient.invalidateQueries({ queryKey: ['mail', userID, 'message'] });
      void queryClient.invalidateQueries({ queryKey: ['mail', userID, 'search'] });
      void queryClient.invalidateQueries({ queryKey: mailFoldersKey(userID) });
    },
  });
}
