import { keepPreviousData, useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { apiClient } from '../../api/client';
import { requireData } from '../../api/result';
import { mailFoldersKey, type MailFolder, type MailView } from '../api';
import type { MovedMessage } from '../undo';

/** Folder roles whose mail can be snoozed: not Sent, Drafts, Trash or Spam. */
export function snoozeAllowed(folderRole: string | undefined): boolean {
  return folderRole !== 'sent' && folderRole !== 'drafts' && folderRole !== 'trash' && folderRole !== 'spam';
}

export interface SnoozeRequest {
  /** Row IDs: thr_ for conversations, msg_ for single messages. */
  rowIDs: string[];
  /** When the mail comes back. */
  wakeAt: Date;
  folderID?: string;
  view?: MailView;
}

/** The most rows one request takes (the API's maxItems). */
const MAX_IDS = 500;

function splitRows(rowIDs: string[]) {
  const conversations = rowIDs.filter((id) => id.startsWith('thr_'));
  const messages = rowIDs.filter((id) => !id.startsWith('thr_'));
  return {
    conversation_ids: conversations.length ? conversations : undefined,
    message_ids: messages.length ? messages : undefined,
  };
}

function batches(rowIDs: string[]): string[][] {
  const out: string[][] = [];
  for (let start = 0; start < rowIDs.length; start += MAX_IDS) out.push(rowIDs.slice(start, start + MAX_IDS));
  return out;
}

function refreshMail(queryClient: QueryClient, userID: string) {
  for (const kind of ['conversations', 'conversation', 'messages', 'message', 'search', 'snooze-counts', 'views']) {
    void queryClient.invalidateQueries({ queryKey: ['mail', userID, kind] });
  }
  void queryClient.invalidateQueries({ queryKey: mailFoldersKey(userID) });
}

/** Snoozes conversations, or changes when snoozed ones come back. */
export function useMailSnooze(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (req: SnoozeRequest) => {
      const moved: MovedMessage[] = [];
      const snoozed: string[] = [];
      for (const batch of batches(req.rowIDs)) {
        const result = requireData(
          await apiClient.POST('/api/v1/mail/snoozes', {
            body: {
              ...splitRows(batch),
              wake_at: req.wakeAt.toISOString(),
              folder_id: req.folderID || undefined,
              view: req.folderID ? undefined : req.view,
            },
          }),
        );
        moved.push(...(result.moved ?? []));
        snoozed.push(...(result.message_ids ?? []));
      }
      return { moved, snoozed };
    },
    onSettled: () => refreshMail(queryClient, userID),
  });
}

/** Brings snoozed conversations back to the Inbox now. */
export function useMailUnsnooze(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (rowIDs: string[]) => {
      for (const batch of batches(rowIDs)) {
        requireData(await apiClient.POST('/api/v1/mail/snoozes/wake', { body: splitRows(batch) }));
      }
    },
    onSettled: () => refreshMail(queryClient, userID),
  });
}

/**
 * The Snoozed view's total: snoozed conversations, or snoozed messages when
 * conversations are off, so it always matches the list. It refetches when
 * the Snoozed folders' live counts change, as when mail wakes.
 */
export function useSnoozedCount(userID: string, folders: MailFolder[], grouping: boolean): number {
  const snoozedTotal = folders.filter((f) => f.role === 'snoozed').reduce((sum, f) => sum + f.total_count, 0);
  const query = useQuery({
    queryKey: ['mail', userID, 'snooze-counts', snoozedTotal],
    queryFn: async () => requireData(await apiClient.GET('/api/v1/mail/snoozes/counts')),
    placeholderData: keepPreviousData,
  });
  if (!query.data) return 0;
  return grouping ? query.data.conversation_count : query.data.message_count;
}
