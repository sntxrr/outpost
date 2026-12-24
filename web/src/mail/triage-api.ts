import { useMutation, useQueryClient, type InfiniteData, type QueryClient } from '@tanstack/react-query';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { components } from '../api/schema';
import { mailAccountsKey, type MailAccount } from './accounts-query';
import { mailFoldersKey, type MailFolder, type MailView } from './api';
import { invalidateMoveSuggestions, recordCachedRecentMoveFolder } from './move-suggestions-api';
import type { MovedMessage } from './undo';
import {
  mailViewConversationsPrefixKey,
  mailViewMessagesPrefixKey,
  mailViewsPrefixKey,
} from './views-api';

export type MailMessageAction = components['schemas']['MailMessageActionRequest']['action'];

/** Actions that take the messages out of the folder the User is looking at. */
export const movingActions: ReadonlySet<MailMessageAction> = new Set(['archive', 'trash', 'delete', 'spam', 'not_spam', 'move_to_inbox', 'move']);

/** Undoable moving actions that run optimistically through the background FIFO queue. */
export type QueuedMoveAction = 'archive' | 'trash' | 'spam' | 'not_spam' | 'move_to_inbox' | 'move';

export const queuedMoveActions: ReadonlySet<MailMessageAction> = new Set<QueuedMoveAction>([
  'archive',
  'trash',
  'spam',
  'not_spam',
  'move_to_inbox',
  'move',
]);

export function isQueuedMoveAction(action: MailMessageAction): action is QueuedMoveAction {
  return queuedMoveActions.has(action);
}

export interface MailActionRequest {
  action: MailMessageAction;
  /** Row IDs: thr_ for conversations, msg_ for single messages. */
  rowIDs: string[];
  /** The folder or view the rows come from; it scopes conversations. */
  folderID?: string;
  view?: MailView;
  /** Active Mail View ID when acting from inside a Mail View. */
  mailViewID?: string;
  /** Inside a Mail View: whether the moved rows stay in it (mailViewKeepsMovedRows). */
  staysInMailView?: boolean;
  destinationFolderID?: string;
}

export interface MailActionResult {
  message_ids: string[];
  moved: MovedMessage[];
}

type Page = { items?: { id: string }[] | null };
type CachedMailListData = InfiniteData<Page> | Page;

function stripGoneRowsFromCachedData(
  data: CachedMailListData | undefined,
  gone: ReadonlySet<string>,
): CachedMailListData | undefined {
  if (!data || typeof data !== 'object') return data;
  if ('pages' in data && Array.isArray(data.pages)) {
    return {
      ...data,
      pages: data.pages.map((p) => ({ ...p, items: (p.items ?? []).filter((it) => !gone.has(it.id)) })),
    };
  }
  if ('items' in data && Array.isArray(data.items)) {
    return {
      ...data,
      items: data.items.filter((it) => !gone.has(it.id)),
    };
  }
  return data;
}

/** The most rows one action request takes (the API's maxItems). */
const MAX_ACTION_IDS = 500;

/**
 * Executes one mail triage action against the server, splitting large
 * selections into sequential batches of at most `MAX_ACTION_IDS` rows.
 */
export async function executeMailAction(req: MailActionRequest): Promise<MailActionResult> {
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
}

/** Strips committed row IDs from cached mail list, view, and search pages synchronously. */
export function removeRowsFromMailCaches(
  queryClient: QueryClient,
  userID: string,
  rowIDs: Iterable<string>,
  options: {
    includeViews?: boolean;
    includeSearch?: boolean;
    /** Optional query-key predicate to skip destination folder/view caches. */
    predicate?: (queryKey: readonly unknown[]) => boolean;
  } = {},
) {
  const gone = rowIDs instanceof Set ? rowIDs : new Set(rowIDs);
  if (gone.size === 0) return;
  const keys: readonly (readonly unknown[])[] = [
    ['mail', userID, 'conversations'],
    ['mail', userID, 'messages'],
    ...(options.includeViews
      ? [mailViewConversationsPrefixKey(userID), mailViewMessagesPrefixKey(userID)]
      : []),
    ...(options.includeSearch ? [['mail', userID, 'search']] : []),
  ];
  for (const queryKey of keys) {
    queryClient.setQueriesData<CachedMailListData>(
      {
        queryKey,
        predicate: options.predicate ? (query) => options.predicate!(query.queryKey) : undefined,
      },
      (data) => stripGoneRowsFromCachedData(data, gone),
    );
  }
}

/** Cancels in-flight mail list, view, and search refetches so stale snapshots cannot overwrite committed moves. */
export async function cancelMailListQueries(queryClient: QueryClient, userID: string) {
  await Promise.all([
    queryClient.cancelQueries({ queryKey: ['mail', userID, 'conversations'] }),
    queryClient.cancelQueries({ queryKey: ['mail', userID, 'messages'] }),
    queryClient.cancelQueries({ queryKey: ['mail', userID, 'search'] }),
    queryClient.cancelQueries({ queryKey: mailViewConversationsPrefixKey(userID) }),
    queryClient.cancelQueries({ queryKey: mailViewMessagesPrefixKey(userID) }),
  ]);
}

/** Invalidates mail lists, details, search, views, and folder counts after triage actions settle. */
export async function invalidateMailTriageQueries(queryClient: QueryClient, userID: string) {
  const hasPOP3Account =
    queryClient.getQueryData<MailAccount[]>(mailAccountsKey(userID))?.some((a) => a.protocol === 'pop3') ?? false;
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: ['mail', userID, 'conversations'] }),
    queryClient.invalidateQueries({ queryKey: ['mail', userID, 'conversation'] }),
    queryClient.invalidateQueries({ queryKey: ['mail', userID, 'messages'] }),
    queryClient.invalidateQueries({ queryKey: ['mail', userID, 'message'] }),
    queryClient.invalidateQueries({ queryKey: ['mail', userID, 'search'] }),
    queryClient.invalidateQueries({ queryKey: mailViewsPrefixKey(userID) }),
    queryClient.invalidateQueries({ queryKey: mailFoldersKey(userID) }),
    ...(hasPOP3Account ? [queryClient.invalidateQueries({ queryKey: mailAccountsKey(userID) })] : []),
  ]);
}

/** Updates recent move-folder suggestions after a manual move succeeds. */
export function recordSuccessfulMoveSuggestions(
  queryClient: QueryClient,
  userID: string,
  req: MailActionRequest,
  result: MailActionResult,
) {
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
}

/**
 * Runs a message action. Rows that leave the current list disappear from the
 * cached pages at once; everything refetches when the server answers.
 */
export function useMailAction(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: executeMailAction,
    onMutate: async (req) => {
      if (!movingActions.has(req.action)) return;
      const destFolder =
        req.action === 'move' && req.destinationFolderID
          ? queryClient
              .getQueryData<MailFolder[]>(mailFoldersKey(userID))
              ?.find((f) => f.id === req.destinationFolderID)
          : undefined;
      const movesToTrashOrSpam =
        req.action === 'move' && (destFolder?.role === 'trash' || destFolder?.role === 'spam');
      // Mail Views show Inbox mail (plus a Rule-backed view's own folder), so
      // there the caller says whether the rows stay; All Mail and Starred keep
      // every row that isn't trashed or marked spam.
      const keepInActiveList = req.mailViewID
        ? Boolean(req.staysInMailView)
        : (req.action === 'archive' ||
            req.action === 'move_to_inbox' ||
            (req.action === 'move' && !movesToTrashOrSpam)) &&
          (req.view === 'all_mail' || req.view === 'flagged');
      if (keepInActiveList) {
        return;
      }
      const gone = new Set(req.rowIDs);
      const removesFromViews =
        req.action === 'trash' ||
        req.action === 'spam' ||
        req.action === 'delete' ||
        movesToTrashOrSpam ||
        Boolean(req.mailViewID);
      for (const queryKey of [
        ['mail', userID, 'conversations'] as const,
        ['mail', userID, 'messages'] as const,
        ...(removesFromViews
          ? [mailViewConversationsPrefixKey(userID), mailViewMessagesPrefixKey(userID)]
          : []),
      ]) {
        await queryClient.cancelQueries({ queryKey });
        queryClient.setQueriesData<CachedMailListData>({ queryKey }, (data) =>
          stripGoneRowsFromCachedData(data, gone),
        );
      }
    },
    onSuccess: (result, req) => {
      recordSuccessfulMoveSuggestions(queryClient, userID, req, result);
    },
    onSettled: () => {
      void invalidateMailTriageQueries(queryClient, userID);
    },
  });
}
