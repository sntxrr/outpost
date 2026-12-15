import { useQuery, type QueryClient } from '@tanstack/react-query';
import { apiClient } from '../api/client';
import { checkResponse, requireData } from '../api/result';
import type { components } from '../api/schema';

export type MailMessageUnsubscribe = components['schemas']['MailMessageUnsubscribe'];
export type MailUnsubscribe = components['schemas']['MailUnsubscribeResource'];
type MailMessageDetail = components['schemas']['MailMessageDetail'];

export const mailUnsubscribesPath = '/api/v1/mail/unsubscribes' as const;

export const mailUnsubscribesKey = (userID: string) => ['mail', userID, 'unsubscribes'] as const;

/** Prefix matching every cached single-message detail query (`useMailMessage`). */
export const mailMessageDetailPrefixKey = (userID: string) => ['mail', userID, 'message'] as const;

export type MailUnsubscribeEventListener = (event: { userID: string; resourceID?: string }) => void;

const unsubscribeEventListeners = new Set<MailUnsubscribeEventListener>();

/** Subscribes to targeted SSE `item.changed` events for `mail_unsubscribe`. */
export function subscribeMailUnsubscribeEvents(listener: MailUnsubscribeEventListener): () => void {
  unsubscribeEventListeners.add(listener);
  return () => {
    unsubscribeEventListeners.delete(listener);
  };
}

/** Called by the SSE dispatcher when a `mail_unsubscribe` `item.changed` arrives. */
export function notifyMailUnsubscribeEvent(userID: string, resourceID?: string): void {
  for (const listener of [...unsubscribeEventListeners]) {
    if (unsubscribeEventListeners.has(listener)) {
      listener({ userID, resourceID });
    }
  }
}

export function useMailUnsubscribes(userID: string, enabled = true) {
  return useQuery({
    queryKey: mailUnsubscribesKey(userID),
    enabled,
    queryFn: async ({ signal }) => {
      let after: string | undefined;
      const items: MailUnsubscribe[] = [];
      do {
        const page = requireData(
          await apiClient.GET(mailUnsubscribesPath, {
            signal,
            params: { query: { after, limit: 200 } },
          }),
        );
        items.push(...(page.items ?? []));
        after = page.next_cursor ?? undefined;
      } while (after);
      return items;
    },
  });
}

export async function executeMessageUnsubscribe(
  messageID: string,
  method?: 'one_click_post' | 'mailto' | 'manual_web',
): Promise<MailUnsubscribe> {
  return requireData(
    await apiClient.POST('/api/v1/mail/messages/{id}/unsubscribe', {
      params: { path: { id: messageID } },
      body: method ? { method } : {},
    }),
  );
}

export async function undoMessageUnsubscribe(messageID: string): Promise<void> {
  checkResponse(
    await apiClient.DELETE('/api/v1/mail/messages/{id}/unsubscribe', {
      params: { path: { id: messageID } },
    }),
  );
}

export async function executeMessageUnsubscribeNow(messageID: string): Promise<MailUnsubscribe> {
  return requireData(
    await apiClient.POST('/api/v1/mail/messages/{id}/unsubscribe/now', {
      params: { path: { id: messageID } },
    }),
  );
}

export async function recordManualWebUnsubscribe(messageID: string): Promise<MailUnsubscribe> {
  return requireData(
    await apiClient.POST(mailUnsubscribesPath, {
      body: { message_id: messageID },
    }),
  );
}

export async function deleteMailUnsubscribe(unsubscribeID: string): Promise<void> {
  checkResponse(
    await apiClient.DELETE('/api/v1/mail/unsubscribes/{id}', {
      params: { path: { id: unsubscribeID } },
    }),
  );
}

export async function fetchMailMessageDetail(messageID: string): Promise<MailMessageDetail> {
  return requireData(
    await apiClient.GET('/api/v1/mail/messages/{id}', {
      params: { path: { id: messageID } },
    }),
  );
}

export function messageArrivedAfterUnsubscribe(receivedAt?: string, unsubscribedAt?: string): boolean {
  if (!receivedAt || !unsubscribedAt) return false;
  const rt = Date.parse(receivedAt);
  const ut = Date.parse(unsubscribedAt);
  if (!Number.isNaN(rt) && !Number.isNaN(ut)) {
    return rt > ut;
  }
  return receivedAt > unsubscribedAt;
}

/**
 * Applies an unsubscribe state change across every cached message detail query
 * sharing `(mail_account_id, list_key)` so all visible messages in single-message
 * or expanded conversation views update together immediately.
 */
export function syncUnsubscribeIntoCachedMessages(
  queryClient: QueryClient,
  userID: string,
  accountID: string,
  listKey: string,
  record: MailUnsubscribe | null,
): void {
  if (!accountID || !listKey) return;
  const queries = queryClient.getQueryCache().findAll({
    queryKey: mailMessageDetailPrefixKey(userID),
  });
  for (const query of queries) {
    const existing = query.state.data as MailMessageDetail | undefined;
    if (!existing || existing.account_id !== accountID) continue;
    const current = existing.unsubscribe;
    if (!current || current.list_key !== listKey) continue;

    let nextUnsubscribe: MailMessageUnsubscribe;
    if (record === null) {
      nextUnsubscribe = {
        ...current,
        unsubscribe_id: undefined,
        status: '',
        method: '',
        unsubscribed_at: undefined,
        outbox_id: undefined,
        last_error: undefined,
        previously_unsubscribed: false,
        // external_url on one_click_post is only exposed while failed.
        ...(current.mode === 'one_click_post' ? { external_url: undefined } : {}),
      };
    } else {
      nextUnsubscribe = {
        ...current,
        unsubscribe_id: record.id,
        status: record.status,
        method: record.method,
        unsubscribed_at: record.unsubscribed_at,
        outbox_id: record.outbox_id,
        last_error: record.last_error,
        previously_unsubscribed:
          record.status === 'completed'
          && messageArrivedAfterUnsubscribe(existing.received_at, record.unsubscribed_at),
      };
    }

    queryClient.setQueryData<MailMessageDetail>(query.queryKey, {
      ...existing,
      unsubscribe: nextUnsubscribe,
    });
  }
}

/** Invalidates only unsubscribe records and cached message details (never active message lists). */
export function invalidateUnsubscribeQueries(queryClient: QueryClient, userID: string): void {
  void queryClient.invalidateQueries({ queryKey: mailUnsubscribesKey(userID) });
  void queryClient.invalidateQueries({ queryKey: mailMessageDetailPrefixKey(userID) });
}
