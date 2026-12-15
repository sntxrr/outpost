import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { components } from '../api/schema';
import type { MailFolder } from './api';
import { folderLabel } from './folder-tree';

export type MailFolderSuggestion = components['schemas']['MailFolderSuggestion'];
export type MailFolderSuggestionReason = MailFolderSuggestion['reason'];
export type MailFolderSuggestionsResponse = components['schemas']['MailFolderSuggestionsResponse'];

/** Folders mail can't be moved into by hand. */
const NOT_MOVE_TARGETS = new Set(['drafts', 'sent', 'snoozed']);

/** How many server-ranked suggestions lead the Move picker. */
export const SUGGESTED_LIMIT = 3;

/** How many cross-device recently used folders show under Recent. */
export const RECENT_LIMIT = 4;

/** Maximum rows sent to the server for bulk voting. */
const MAX_SUGGESTION_ROWS = 50;

// System folders (Inbox, Archive, ...) come before the User's own under Other folders.
const SYSTEM_ORDER = ['inbox', 'archive', 'sent', 'drafts', 'junk', 'spam', 'trash'];

function systemRank(role?: string | null): number {
  if (!role) return SYSTEM_ORDER.length + 1;
  const i = SYSTEM_ORDER.indexOf(role);
  return i < 0 ? SYSTEM_ORDER.length : i;
}

/** Human-readable muted reason tag shown beside a Suggested custom folder. */
export function folderSuggestionReasonLabel(reason: MailFolderSuggestionReason): string {
  switch (reason) {
    case 'same_subject':
      return 'Same subject';
    case 'mailing_list':
      return 'Mailing list';
    case 'sender':
      return 'Sender';
    case 'domain':
      return 'Domain';
  }
}

/** Where a path of folders reads as "Parent / Child" in the Move picker. */
export function movePickerFolderPath(folder: MailFolder, byID: Map<string, MailFolder>): string {
  const parts = [folderLabel(folder)];
  let cur = folder.parent_id ? byID.get(folder.parent_id) : undefined;
  const seen = new Set<string>();
  while (cur && !seen.has(cur.id) && !cur.role) {
    seen.add(cur.id);
    parts.unshift(folderLabel(cur));
    cur = cur.parent_id ? byID.get(cur.parent_id) : undefined;
  }
  return parts.join(' / ');
}

export type MovePickerOption =
  | {
      kind: 'folder';
      key: string;
      folder: MailFolder;
      path: string;
      section: 'suggested' | 'recent' | 'other';
      reason?: MailFolderSuggestionReason;
    }
  | { kind: 'new'; key: string };

export interface BuildMovePickerOptionsParams {
  folders: readonly MailFolder[];
  accountID: string | undefined;
  excludeFolderID?: string;
  excludeRole?: string;
  query: string;
  suggested: readonly MailFolderSuggestion[];
  recentIDs: readonly string[];
}

/**
 * Builds the three deduplicated folder sections (Suggested -> Recent -> Other
 * folders) followed by New folder…, filtered by query.
 */
export function buildMovePickerOptions({
  folders,
  accountID,
  excludeFolderID,
  excludeRole,
  query,
  suggested,
  recentIDs,
}: BuildMovePickerOptionsParams): MovePickerOption[] {
  const byID = new Map(folders.map((f) => [f.id, f]));
  const q = query.trim().toLocaleLowerCase();

  const eligible = folders
    .filter(
      (f) =>
        f.account_id === accountID &&
        f.selectable &&
        f.id !== excludeFolderID &&
        !(f.role && (NOT_MOVE_TARGETS.has(f.role) || f.role === excludeRole)),
    )
    .map((f) => ({ folder: f, path: movePickerFolderPath(f, byID) }));

  const eligibleByID = new Map(eligible.map((entry) => [entry.folder.id, entry]));

  // Deduplicate Suggested (custom folders only, capped at 3) before query filtering
  // so a suggested folder never leaks into Recent or Other folders.
  const suggestedAll: Array<{ folder: MailFolder; path: string; reason: MailFolderSuggestionReason }> = [];
  const suggestedSet = new Set<string>();
  for (const item of suggested) {
    if (suggestedAll.length >= SUGGESTED_LIMIT) break;
    if (suggestedSet.has(item.folder_id)) continue;
    const match = eligibleByID.get(item.folder_id);
    if (!match || match.folder.role) continue;
    suggestedSet.add(item.folder_id);
    suggestedAll.push({ ...match, reason: item.reason });
  }

  // Deduplicate Recent against Suggested (capped at 4).
  const recentAll: Array<{ folder: MailFolder; path: string }> = [];
  const recentSet = new Set<string>();
  for (const id of recentIDs) {
    if (recentAll.length >= RECENT_LIMIT) break;
    if (suggestedSet.has(id) || recentSet.has(id)) continue;
    const match = eligibleByID.get(id);
    if (!match) continue;
    recentSet.add(id);
    recentAll.push(match);
  }

  const matchesQuery = (entry: { path: string }) => !q || entry.path.toLocaleLowerCase().includes(q);

  const suggestedMatches = suggestedAll.filter(matchesQuery);
  const recentMatches = recentAll.filter(matchesQuery);
  const otherMatches = eligible
    .filter((entry) => !suggestedSet.has(entry.folder.id) && !recentSet.has(entry.folder.id) && matchesQuery(entry))
    .sort(
      (a, b) =>
        systemRank(a.folder.role) - systemRank(b.folder.role) ||
        a.path.localeCompare(b.path, undefined, { sensitivity: 'base', numeric: true }),
    );

  return [
    ...suggestedMatches.map((o) => ({
      kind: 'folder' as const,
      key: o.folder.id,
      folder: o.folder,
      path: o.path,
      section: 'suggested' as const,
      reason: o.reason,
    })),
    ...recentMatches.map((o) => ({
      kind: 'folder' as const,
      key: o.folder.id,
      folder: o.folder,
      path: o.path,
      section: 'recent' as const,
    })),
    ...otherMatches.map((o) => ({
      kind: 'folder' as const,
      key: o.folder.id,
      folder: o.folder,
      path: o.path,
      section: 'other' as const,
    })),
    { kind: 'new' as const, key: 'new' },
  ];
}

/**
 * Resolves the active option index so:
 * - Before the User has typed a query or pressed navigation keys, index 0 is
 *   auto-highlighted (giving 2-keystroke V -> Enter filing onto the top
 *   suggestion as soon as suggestions arrive).
 * - Once the User has typed or navigated, their pinned option stays highlighted
 *   even if late-arriving suggestions insert rows above it.
 */
export function resolveMovePickerActiveIndex(
  options: readonly MovePickerOption[],
  userInteracted: boolean,
  pinnedKey: string | null,
): number {
  if (options.length === 0) return 0;
  if (!userInteracted || pinnedKey === null) return 0;
  const idx = options.findIndex((o) => o.key === pinnedKey);
  return idx >= 0 ? idx : 0;
}

/** Per-account in-memory TanStack Query cache key for cross-device Recent folders. */
export function mailMoveRecentsKey(userID: string, accountID: string, sourceFolderID = '') {
  return ['mail', userID, 'move-recents', accountID, sourceFolderID] as const;
}

export function mailFolderSuggestionsKey(
  userID: string,
  accountID: string,
  sourceFolderID: string,
  rowIDs: readonly string[],
) {
  return ['mail', userID, 'folder-suggestions', accountID, sourceFolderID, rowIDs.join(',')] as const;
}

/**
 * Optimistically prepends a manually chosen destination folder to the account's
 * cached cross-device recents so reopening the Move picker shows it immediately
 * before the next async server suggestions fetch completes.
 */
export function recordCachedRecentMoveFolder(
  queryClient: QueryClient,
  userID: string,
  accountID: string,
  folderID: string,
) {
  queryClient.setQueryData<string[]>(mailMoveRecentsKey(userID, accountID, ''), (prev) => {
    const next = [folderID, ...(prev ?? []).filter((id) => id !== folderID)];
    return next.slice(0, RECENT_LIMIT);
  });
  queryClient.removeQueries({
    queryKey: ['mail', userID, 'move-recents', accountID],
    predicate: (q) => q.queryKey[4] !== '',
  });
}

/** Invalidates server Move picker suggestions after a manual move. */
export function invalidateMoveSuggestions(queryClient: QueryClient, userID: string) {
  void queryClient.invalidateQueries({ queryKey: ['mail', userID, 'folder-suggestions'] });
}

/**
 * Clears cached Move picker recents and invalidates suggestions after Undo or
 * folder deletion so reverted/deleted folders never linger in Recent.
 */
export function clearCachedMoveSuggestions(queryClient: QueryClient, userID: string) {
  queryClient.removeQueries({ queryKey: ['mail', userID, 'move-recents'] });
  void queryClient.invalidateQueries({ queryKey: ['mail', userID, 'folder-suggestions'] });
}

/**
 * Splits up to the first 50 selected list row IDs into message_ids and
 * thread_ids for POST /api/v1/mail/folders/suggestions.
 */
export function splitSuggestionRowIDs(rowIDs: readonly string[]): {
  messageIDs: string[];
  threadIDs: string[];
} {
  const capped = rowIDs.slice(0, MAX_SUGGESTION_ROWS);
  const messageIDs: string[] = [];
  const threadIDs: string[] = [];
  for (const id of capped) {
    if (id.startsWith('thr_')) threadIDs.push(id);
    else if (id.startsWith('msg_')) messageIDs.push(id);
  }
  return { messageIDs, threadIDs };
}

/**
 * Warms per-account cross-device Recent folders in TanStack Query when Mail
 * loads so even the very first Move picker open after a page reload renders
 * cached recents immediately on frame 0. Also removes any legacy browser-local
 * recent-move-folders entry left behind in localStorage.
 */
export function usePrefetchMailMoveRecents(userID: string, accountIDs: readonly string[]) {
  const queryClient = useQueryClient();
  const accountsKey = accountIDs.join(',');

  useEffect(() => {
    try {
      localStorage.removeItem(`outpost.mail.recent-move-folders.${userID}`);
    } catch {
      // Ignore storage access errors in restricted environments.
    }
  }, [userID]);

  useEffect(() => {
    if (!accountsKey) return;
    for (const accountID of accountsKey.split(',')) {
      if (!accountID) continue;
      void queryClient.prefetchQuery({
        queryKey: mailMoveRecentsKey(userID, accountID, ''),
        staleTime: Infinity,
        retry: false,
        queryFn: async ({ signal }): Promise<string[]> => {
          const data = requireData(
            await apiClient.POST('/api/v1/mail/folders/suggestions', {
              signal,
              body: { account_id: accountID },
            }),
          );
          return data.recent;
        },
      });
    }
  }, [accountsKey, queryClient, userID]);
}

/**
 * Fetches server-ranked Move picker Suggested custom folders and cross-device
 * Recent folders asynchronously while exposing cached Recent folders on frame 0.
 */
export function useMailFolderSuggestions(
  userID: string,
  {
    accountID,
    sourceFolderID,
    rowIDs,
    enabled,
  }: {
    accountID: string | undefined;
    sourceFolderID?: string;
    rowIDs: readonly string[];
    enabled: boolean;
  },
) {
  const queryClient = useQueryClient();
  const cappedRowIDs = rowIDs.slice(0, MAX_SUGGESTION_ROWS);
  const sourceKey = sourceFolderID ?? '';

  const cachedRecents = accountID
    ? (queryClient.getQueryData<string[]>(mailMoveRecentsKey(userID, accountID, sourceKey)) ??
      queryClient.getQueryData<string[]>(mailMoveRecentsKey(userID, accountID, '')) ??
      [])
    : [];

  const query = useQuery({
    queryKey: mailFolderSuggestionsKey(userID, accountID ?? '', sourceKey, cappedRowIDs),
    enabled: enabled && Boolean(accountID),
    staleTime: 0,
    retry: false,
    queryFn: async ({ signal }): Promise<MailFolderSuggestionsResponse> => {
      const { messageIDs, threadIDs } = splitSuggestionRowIDs(cappedRowIDs);
      return requireData(
        await apiClient.POST('/api/v1/mail/folders/suggestions', {
          signal,
          body: {
            account_id: accountID!,
            source_folder_id: sourceFolderID || undefined,
            message_ids: messageIDs.length > 0 ? messageIDs : undefined,
            thread_ids: threadIDs.length > 0 ? threadIDs : undefined,
          },
        }),
      );
    },
  });

  useEffect(() => {
    if (!accountID || !query.data) return;
    queryClient.setQueryData<string[]>(mailMoveRecentsKey(userID, accountID, sourceKey), query.data.recent);
    if (!sourceKey) {
      queryClient.setQueryData<string[]>(mailMoveRecentsKey(userID, accountID, ''), query.data.recent);
    }
  }, [accountID, query.data, queryClient, sourceKey, userID]);

  return {
    suggested: query.data?.suggested ?? [],
    recentIDs: query.data?.recent ?? cachedRecents,
    isLoading: query.isPending,
  };
}
