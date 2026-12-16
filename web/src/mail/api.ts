import { useEffect, useRef } from 'react';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { closeNotificationsByTags, mailNotificationTag, useReportOpenNotificationTarget } from '../notifications/web-push';
import { apiClient } from '../api/client';
import { checkResponse, requireData } from '../api/result';
import type { components, operations } from '../api/schema';
import { showToast } from '../components/ui/toast';
import { mailAccountsKey, type MailAccount } from './accounts-query';
import { applyAccountOrder } from './account-order';
import { mailIdentitiesKey } from './identities';
import { mailViewsPrefixKey } from './views-api';

export type { MailAccount };
export type MailFolder = components['schemas']['MailFolderResource'];
export type MailMessageSummary = components['schemas']['MailMessageSummary'];
export type MailMessageDetail = components['schemas']['MailMessageDetail'];
export type MailMessageSource = components['schemas']['MailMessageSourceResource'];
export type MailConversationSummary = components['schemas']['MailConversationSummary'];
export type MailConversation = components['schemas']['MailConversation'];
export type MailConversationMessage = components['schemas']['MailConversationMessage'];
export type MailAddress = components['schemas']['MailAddress'];
export type MailFolderRole = components['schemas']['MailFolderRoleResource'];
export type MailFolderRoleChoice = components['schemas']['FolderRoleChoice'];
export type MailSignature = components['schemas']['MailSignatureResource'];
export type MailRule = components['schemas']['MailRuleResource'];
export type MailRuleCondition = components['schemas']['MailRuleCondition'];
export type MailRuleAction = components['schemas']['MailRuleAction'];
export type MailRuleRunResult = components['schemas']['RunMailRuleResult'];
export type MailRuleMatchMode = MailRule['match_mode'];
export type MailRuleConditionField = MailRuleCondition['field'];
export type MailRuleConditionOperator = MailRuleCondition['operator'];
export type MailRuleActionType = MailRuleAction['type'];
export type MailView = NonNullable<NonNullable<operations['listMailConversations']['parameters']['query']>['view']>;
export type MailMessageSort = NonNullable<NonNullable<operations['listMailMessages']['parameters']['query']>['sort']>;

export interface MailMessageFilter {
  accountID?: string;
  folderID?: string;
  view?: MailView;
  sort?: MailMessageSort;
  limit?: number;
}

export const mailFoldersKey = (userID: string) => ['mail', userID, 'folders'] as const;
export const mailFolderRolesKey = (userID: string, accountID: string) =>
  ['mail', userID, 'folder-roles', accountID] as const;
export const mailMessagesKey = (userID: string, filter: MailMessageFilter) =>
  filter.sort === 'newest'
    ? (['mail', userID, 'messages', filter.accountID ?? '', filter.folderID ?? '', filter.view ?? '', 'newest'] as const)
    : (['mail', userID, 'messages', filter.accountID ?? '', filter.folderID ?? '', filter.view ?? ''] as const);
export const mailConversationsKey = (userID: string, filter: MailMessageFilter) =>
  ['mail', userID, 'conversations', filter.accountID ?? '', filter.folderID ?? '', filter.view ?? ''] as const;
export const mailConversationKey = (userID: string, threadID: string, includeTrash: boolean) =>
  ['mail', userID, 'conversation', threadID, includeTrash ? 'with-trash' : 'without-trash'] as const;
export const mailMessageKey = (userID: string, messageID: string) =>
  ['mail', userID, 'message', messageID] as const;
export const mailMessageSourceKey = (userID: string, messageID: string) =>
  ['mail', userID, 'message-source', messageID] as const;
export const mailSignaturesKey = (userID: string) =>
  ['mail-signatures', userID] as const;
export const mailRulesKey = (userID: string) =>
  ['mail', userID, 'rules'] as const;

export function useMailFolders(userID: string) {
  return useQuery({
    queryKey: mailFoldersKey(userID),
    queryFn: async ({ signal }) => {
      const data = requireData(await apiClient.GET('/api/v1/mail/folders', { signal }));
      return data.items ?? [];
    },
  });
}

export function useMailFolderRoles(userID: string, accountID: string, enabled = true) {
  return useQuery({
    queryKey: mailFolderRolesKey(userID, accountID),
    enabled,
    queryFn: async ({ signal }) => {
      const data = requireData(
        await apiClient.GET('/api/v1/mail/accounts/{id}/folder-roles', {
          signal,
          params: { path: { id: accountID } },
        }),
      );
      return data.items ?? [];
    },
  });
}

export function useSetMailFolderRoles(userID: string, accountID: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (overrides: MailFolderRoleChoice[]) => {
      const data = requireData(
        await apiClient.PUT('/api/v1/mail/accounts/{id}/folder-roles', {
          params: { path: { id: accountID } },
          body: { overrides },
        }),
      );
      return data.items ?? [];
    },
    onSuccess: (items) => {
      client.setQueryData(mailFolderRolesKey(userID, accountID), items);
      void client.invalidateQueries({ queryKey: mailFoldersKey(userID) });
    },
  });
}

/** Applies a mail.counts_updated event to the cached folder list without refetching it. */
export function applyMailCounts(
  folders: MailFolder[] | undefined,
  update: { folders?: { folder_id: string; unread_count: number; total_count: number }[] | null },
): MailFolder[] | undefined {
  if (!folders || !update.folders?.length) return folders;
  const counts = new Map(update.folders.map((f) => [f.folder_id, f]));
  return folders.map((f) => {
    const c = counts.get(f.id);
    return c ? { ...f, unread_count: c.unread_count, total_count: c.total_count } : f;
  });
}

export function useMailMessages(userID: string, filter: MailMessageFilter, enabled = true) {
  const limit = filter.limit ?? 50;
  return useInfiniteQuery({
    queryKey: mailMessagesKey(userID, filter),
    enabled,
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ signal, pageParam }) => {
      return requireData(
        await apiClient.GET('/api/v1/mail/messages', {
          signal,
          params: {
            query: {
              account_id: filter.accountID || undefined,
              folder_id: filter.folderID || undefined,
              view: filter.folderID ? undefined : (filter.view ?? 'all_inboxes'),
              sort: filter.sort === 'newest' ? 'newest' : undefined,
              cursor: pageParam,
              limit,
            },
          },
        }),
      );
    },
    getNextPageParam: (lastPage) => lastPage.next_cursor ?? undefined,
  });
}

/** Conversations with a message in a folder or view, newest first. */
export function useMailConversations(userID: string, filter: MailMessageFilter, enabled = true) {
  const limit = filter.limit ?? 50;
  return useInfiniteQuery({
    queryKey: mailConversationsKey(userID, filter),
    enabled,
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ signal, pageParam }) => {
      return requireData(
        await apiClient.GET('/api/v1/mail/conversations', {
          signal,
          params: {
            query: {
              account_id: filter.accountID || undefined,
              folder_id: filter.folderID || undefined,
              view: filter.folderID ? undefined : (filter.view ?? 'all_inboxes'),
              cursor: pageParam,
              limit,
            },
          },
        }),
      );
    },
    getNextPageParam: (lastPage) => lastPage.next_cursor ?? undefined,
  });
}

/** Every message of one conversation, newest first. */
export function useMailConversation(userID: string, threadID: string | null, includeTrash: boolean) {
  return useQuery({
    queryKey: mailConversationKey(userID, threadID ?? '', includeTrash),
    enabled: !!threadID,
    queryFn: async ({ signal }) => {
      return requireData(
        await apiClient.GET('/api/v1/mail/conversations/{id}', {
          signal,
          params: { path: { id: threadID! }, query: { include_trash: includeTrash || undefined } },
        }),
      );
    },
  });
}

/** Marks several stored messages read or unread, such as every copy of every message in a conversation. */
export function useUpdateMailMessagesRead(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ ids, isRead }: { ids: string[]; isRead: boolean }) => {
      return Promise.all(
        ids.map(async (id) =>
          requireData(
            await apiClient.PATCH('/api/v1/mail/messages/{id}', {
              params: { path: { id } },
              body: { is_read: isRead },
            }),
          ),
        ),
      );
    },
    onSettled: (updated) => {
      for (const message of updated ?? []) queryClient.setQueryData(mailMessageKey(userID, message.id), message);
      void queryClient.invalidateQueries({ queryKey: ['mail', userID, 'conversations'] });
      void queryClient.invalidateQueries({ queryKey: ['mail', userID, 'conversation'] });
      void queryClient.invalidateQueries({ queryKey: ['mail', userID, 'messages'] });
      void queryClient.invalidateQueries({ queryKey: ['mail', userID, 'search'] });
      void queryClient.invalidateQueries({ queryKey: ['mail', userID, 'views'] });
      void queryClient.invalidateQueries({ queryKey: mailFoldersKey(userID) });
    },
  });
}

export function useMailMessage(userID: string, messageID: string | null) {
  const query = useQuery({
    queryKey: mailMessageKey(userID, messageID ?? ''),
    enabled: !!messageID,
    queryFn: async ({ signal }) => {
      return requireData(
        await apiClient.GET('/api/v1/mail/messages/{id}', {
          signal,
          params: { path: { id: messageID! } },
        }),
      );
    },
  });
  useReportOpenNotificationTarget(messageID);
  useReportOpenNotificationTarget(query.data?.thread_id);
  useEffect(() => {
    if (messageID) {
      void closeNotificationsByTags([mailNotificationTag(messageID)], userID);
    }
  }, [messageID, userID]);
  return query;
}

export function useMailMessageSource(userID: string, messageID: string | null, enabled: boolean) {
  return useQuery({
    queryKey: mailMessageSourceKey(userID, messageID ?? ''),
    enabled: enabled && !!messageID,
    queryFn: async ({ signal }) => {
      return requireData(
        await apiClient.GET('/api/v1/mail/messages/{id}/source', {
          signal,
          params: { path: { id: messageID! } },
        }),
      );
    },
  });
}

export function useSyncMailAccount(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (accountID: string) => {
      return requireData(
        await apiClient.POST('/api/v1/mail/accounts/{id}/sync', {
          params: { path: { id: accountID } },
        }),
      );
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['mail', userID] });
    },
  });
}

export function useReorderMailAccounts(userID: string) {
  const queryClient = useQueryClient();
  const seqRef = useRef(0);
  return useMutation({
    mutationFn: async (accountIDs: string[]) => {
      const data = requireData(
        await apiClient.PUT('/api/v1/mail/accounts/order', {
          body: { account_ids: accountIDs },
        }),
      );
      return data.items;
    },
    onMutate: async (accountIDs) => {
      const seq = ++seqRef.current;
      const key = mailAccountsKey(userID);
      await queryClient.cancelQueries({ queryKey: key });
      const previous = queryClient.getQueryData<MailAccount[]>(key);
      if (previous) {
        queryClient.setQueryData<MailAccount[]>(key, applyAccountOrder(previous, accountIDs));
      }
      return { previous, seq };
    },
    onError: (error, _accountIDs, context) => {
      const key = mailAccountsKey(userID);
      if (context && context.seq === seqRef.current && context.previous) {
        queryClient.setQueryData(key, context.previous);
      }
      // Refetch immediately so a stale list (e.g. an account added/removed on
      // another device) converges without waiting for SSE.
      void queryClient.invalidateQueries({ queryKey: key });
      showToast({
        tone: 'error',
        message: 'Could not save account order',
        detail: error instanceof Error ? error.message : undefined,
      });
    },
    onSuccess: (items, _accountIDs, context) => {
      if (!context || context.seq === seqRef.current) {
        queryClient.setQueryData(mailAccountsKey(userID), items);
      }
    },
  });
}

export function useUpdateMailMessageRead(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, isRead }: { id: string; isRead: boolean }) => {
      return requireData(
        await apiClient.PATCH('/api/v1/mail/messages/{id}', {
          params: { path: { id } },
          body: { is_read: isRead },
        }),
      );
    },
    onSuccess: (updated) => {
      queryClient.setQueryData(mailMessageKey(userID, updated.id), updated);
      void queryClient.invalidateQueries({ queryKey: ['mail', userID, 'messages'] });
      void queryClient.invalidateQueries({ queryKey: ['mail', userID, 'conversations'] });
      void queryClient.invalidateQueries({ queryKey: ['mail', userID, 'conversation'] });
      void queryClient.invalidateQueries({ queryKey: ['mail', userID, 'search'] });
      void queryClient.invalidateQueries({ queryKey: ['mail', userID, 'views'] });
      void queryClient.invalidateQueries({ queryKey: mailFoldersKey(userID) });
    },
  });
}

export interface MailSignatureFields {
  name: string;
  body_html: string;
}

export function useMailSignatures(userID: string) {
  return useQuery({
    queryKey: mailSignaturesKey(userID),
    queryFn: async ({ signal }) => {
      const data = requireData(await apiClient.GET('/api/v1/mail/signatures', { signal }));
      return data.items ?? [];
    },
  });
}

export function useCreateMailSignature(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (fields: MailSignatureFields) => {
      return requireData(
        await apiClient.POST('/api/v1/mail/signatures', {
          body: fields,
        }),
      );
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: mailSignaturesKey(userID) });
    },
  });
}

export function useUpdateMailSignature(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      id,
      etag,
      patch,
    }: {
      id: string;
      etag: string;
      patch: Partial<MailSignatureFields>;
    }) => {
      return requireData(
        await apiClient.PATCH('/api/v1/mail/signatures/{id}', {
          params: { path: { id }, header: { 'If-Match': etag } },
          body: patch,
        }),
      );
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: mailSignaturesKey(userID) });
      void queryClient.invalidateQueries({ queryKey: mailIdentitiesKey(userID) });
    },
    onError: () => {
      void queryClient.invalidateQueries({ queryKey: mailSignaturesKey(userID) });
    },
  });
}

export function useDeleteMailSignature(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (signature: MailSignature) => {
      const result = await apiClient.DELETE('/api/v1/mail/signatures/{id}', {
        params: { path: { id: signature.id }, header: { 'If-Match': signature.etag } },
      });
      if (result.response.status === 404) return;
      checkResponse(result);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: mailSignaturesKey(userID) });
      void queryClient.invalidateQueries({ queryKey: mailIdentitiesKey(userID) });
    },
  });
}

export interface CreateMailRuleFields {
  name: string;
  mail_account_id?: string;
  enabled?: boolean;
  match_mode: MailRuleMatchMode;
  conditions: MailRuleCondition[];
  actions: MailRuleAction[];
  stop_processing?: boolean;
  show_as_view?: boolean;
  view_name?: string;
}

export interface UpdateMailRuleFields {
  name?: string;
  mail_account_id?: string;
  enabled?: boolean;
  match_mode?: MailRuleMatchMode;
  conditions?: MailRuleCondition[];
  actions?: MailRuleAction[];
  stop_processing?: boolean;
  show_as_view?: boolean;
  view_name?: string;
}

export function useMailRules(userID: string, enabled = true) {
  return useQuery({
    enabled,
    queryKey: mailRulesKey(userID),
    queryFn: async ({ signal }) => {
      const data = requireData(await apiClient.GET('/api/v1/mail/rules', { signal }));
      return data.items ?? [];
    },
  });
}

export function useCreateMailRule(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (fields: CreateMailRuleFields) => {
      return requireData(
        await apiClient.POST('/api/v1/mail/rules', {
          body: fields,
        }),
      );
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: mailRulesKey(userID) });
      void queryClient.invalidateQueries({ queryKey: mailViewsPrefixKey(userID) });
    },
  });
}

export function useUpdateMailRule(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      id,
      etag,
      patch,
    }: {
      id: string;
      etag: string;
      patch: UpdateMailRuleFields;
    }) => {
      return requireData(
        await apiClient.PATCH('/api/v1/mail/rules/{id}', {
          params: { path: { id }, header: { 'If-Match': etag } },
          body: patch,
        }),
      );
    },
    onSuccess: (updated) => {
      queryClient.setQueryData<MailRule[]>(mailRulesKey(userID), (prev) =>
        prev ? prev.map((r) => (r.id === updated.id ? updated : r)) : undefined,
      );
      void queryClient.invalidateQueries({ queryKey: mailRulesKey(userID) });
      void queryClient.invalidateQueries({ queryKey: mailViewsPrefixKey(userID) });
    },
    onError: () => {
      void queryClient.invalidateQueries({ queryKey: mailRulesKey(userID) });
    },
  });
}

export function useDeleteMailRule(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (rule: MailRule) => {
      const result = await apiClient.DELETE('/api/v1/mail/rules/{id}', {
        params: { path: { id: rule.id }, header: { 'If-Match': rule.etag } },
      });
      if (result.response.status === 404) return;
      checkResponse(result);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: mailRulesKey(userID) });
      void queryClient.invalidateQueries({ queryKey: mailViewsPrefixKey(userID) });
    },
  });
}

export function useReorderMailRules(userID: string) {
  const queryClient = useQueryClient();
  const seqRef = useRef(0);
  return useMutation({
    mutationFn: async (ruleIDs: string[]) => {
      const data = requireData(
        await apiClient.PUT('/api/v1/mail/rules/order', {
          body: { rule_ids: ruleIDs },
        }),
      );
      return data.items;
    },
    onMutate: async (ruleIDs) => {
      const seq = ++seqRef.current;
      const key = mailRulesKey(userID);
      await queryClient.cancelQueries({ queryKey: key });
      const previous = queryClient.getQueryData<MailRule[]>(key);
      if (previous) {
        queryClient.setQueryData<MailRule[]>(
          key,
          applyAccountOrder(previous, ruleIDs).map((rule, index) => ({ ...rule, position: index })),
        );
      }
      return { previous, seq };
    },
    onError: (error, _ruleIDs, context) => {
      const key = mailRulesKey(userID);
      if (context && context.seq === seqRef.current && context.previous) {
        queryClient.setQueryData(key, context.previous);
      }
      void queryClient.invalidateQueries({ queryKey: key });
      showToast({
        tone: 'error',
        message: 'Could not save rule order',
        detail: error instanceof Error ? error.message : undefined,
      });
    },
    onSuccess: (items, _ruleIDs, context) => {
      if (!context || context.seq === seqRef.current) {
        queryClient.setQueryData(mailRulesKey(userID), items);
      }
      void queryClient.invalidateQueries({ queryKey: mailViewsPrefixKey(userID) });
    },
  });
}

export function useRunMailRule(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, dryRun }: { id: string; dryRun: boolean }): Promise<MailRuleRunResult> => {
      return requireData(
        await apiClient.POST('/api/v1/mail/rules/{id}/run', {
          params: { path: { id } },
          body: { dry_run: dryRun },
        }),
      );
    },
    onSuccess: (result, variables) => {
      if (variables.dryRun || result.background) return;
      void queryClient.invalidateQueries({ queryKey: mailRulesKey(userID) });
      void queryClient.invalidateQueries({ queryKey: mailFoldersKey(userID) });
      void queryClient.invalidateQueries({ queryKey: ['mail', userID, 'messages'] });
      void queryClient.invalidateQueries({ queryKey: ['mail', userID, 'conversations'] });
      void queryClient.invalidateQueries({ queryKey: ['mail', userID, 'conversation'] });
      void queryClient.invalidateQueries({ queryKey: ['mail', userID, 'search'] });
    },
  });
}
