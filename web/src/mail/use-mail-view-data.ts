import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { preferencesQuery } from '../api/queries';
import { useMailAccounts } from './accounts-query';
import { getHiddenRowIDsForScope, isRowHiddenBySet, useHiddenMailMoves } from './action-queue';
import {
  mailFoldersKey,
  useMailConversations,
  useMailFolders,
  useMailMessages,
  useSyncMailAccount,
  type MailAccount,
  type MailFolder,
} from './api';
import { useDraftsView } from './drafts/drafts';
import { folderLabel } from './folder-tree';
import { useMailFollowUpCounts } from './follow-ups-api';
import {
  collapsedRowIDsFromSections,
  groupMailListRows,
  isPinnedFirstList,
  shouldGroupMailList,
  visibleRowsFromSections,
  type MailListSection,
  type MailListSort,
  type MailWeekStart,
} from './mail-list-groups';
import { conversationRow, messageRow, type ListRow } from './mail-list-rows';
import { useScheduledMessages } from './scheduled/scheduled';
import { isFilterOnlyQuery, mailListScope, splitMailQuery, useMailSearch } from './search';
import { useSnoozedCount } from './snooze/snooze-api';
import { userTimeZone } from './time-presets';
import {
  allInboxesUnread as countAllInboxesUnread,
  defaultInboxAccount,
  defaultMailSelection,
  mailSelectionScopeKey,
  needsPostSyncFolderCheck,
  unifiedViewLabel,
  waitingForDefaultInbox,
  type MailSelection,
} from './unified-nav';
import {
  mailViewUnreadCount,
  useMailViewConversations,
  useMailViewMessages,
  useMailViews,
  type MailViewListFilter,
} from './views-api';
import { buildVIPEmailSet, useMailVIPs } from './vips-api';

const EMPTY_KEY_SET: ReadonlySet<string> = new Set();

export interface DateCollapseState {
  /** Explicitly collapsed section keys (and `pinned` even while `defaultDateCollapsed` is true). */
  keys: ReadonlySet<string>;
  /**
   * True after "Collapse all date sections": every `section.kind === 'date'`
   * starts collapsed — including older sections loaded later — unless listed in
   * `expandedDateKeys`, until "Expand all date sections" or a scope reset.
   */
  defaultDateCollapsed: boolean;
  /** Date section keys explicitly re-opened while `defaultDateCollapsed` is true. */
  expandedDateKeys: ReadonlySet<string>;
}

export const INITIAL_DATE_COLLAPSE_STATE: DateCollapseState = {
  keys: EMPTY_KEY_SET,
  defaultDateCollapsed: false,
  expandedDateKeys: EMPTY_KEY_SET,
};

/** Resolves the effective set of collapsed section keys for the current sections. */
export function resolveCollapsedSectionKeys<
  T extends Pick<ListRow, 'id' | 'isPinned' | 'sortAt' | 'receivedAt'>,
>(
  sections: readonly MailListSection<T>[],
  state: DateCollapseState,
): ReadonlySet<string> {
  if (!state.defaultDateCollapsed) return state.keys;
  const out = new Set<string>();
  for (const section of sections) {
    if (section.kind === 'date') {
      if (!state.expandedDateKeys.has(section.key)) out.add(section.key);
    } else if (state.keys.has(section.key)) {
      out.add(section.key);
    }
  }
  return out;
}

/**
 * Counts chronological date sections (`section.kind === 'date'`) and reports
 * whether all of them are currently collapsed, ignoring any `pinned` section.
 */
export function summarizeDateSections<
  T extends Pick<ListRow, 'id' | 'isPinned' | 'sortAt' | 'receivedAt'>,
>(
  sections: readonly MailListSection<T>[],
  collapsedKeys: ReadonlySet<string>,
): { dateSectionCount: number; allDateSectionsCollapsed: boolean } {
  let dateSectionCount = 0;
  let allDateSectionsCollapsed = true;
  for (const section of sections) {
    if (section.kind !== 'date') continue;
    dateSectionCount += 1;
    if (!collapsedKeys.has(section.key)) {
      allDateSectionsCollapsed = false;
    }
  }
  return {
    dateSectionCount,
    allDateSectionsCollapsed: dateSectionCount > 0 && allDateSectionsCollapsed,
  };
}

function preservePinnedKeys<
  T extends Pick<ListRow, 'id' | 'isPinned' | 'sortAt' | 'receivedAt'>,
>(sections: readonly MailListSection<T>[], currentKeys: ReadonlySet<string>): ReadonlySet<string> {
  if (currentKeys.size === 0) return EMPTY_KEY_SET;
  const pinnedKeys = new Set<string>(['pinned']);
  for (const section of sections) {
    if (section.kind === 'pinned') pinnedKeys.add(section.key);
  }
  const kept = new Set<string>();
  for (const key of currentKeys) {
    if (pinnedKeys.has(key)) kept.add(key);
  }
  return kept.size === 0 ? EMPTY_KEY_SET : kept;
}

/** Toggles a single section's collapsed state, respecting collapse-all mode for date sections. */
export function toggleSectionState<
  T extends Pick<ListRow, 'id' | 'isPinned' | 'sortAt' | 'receivedAt'>,
>(
  sections: readonly MailListSection<T>[],
  state: DateCollapseState,
  sectionKey: string,
): { state: DateCollapseState; nowCollapsed: boolean; rowIDs: string[] } {
  const section = sections.find((s) => s.key === sectionKey);
  if (state.defaultDateCollapsed && section?.kind === 'date') {
    const nowCollapsed = state.expandedDateKeys.has(sectionKey);
    const nextExpanded = new Set(state.expandedDateKeys);
    if (nowCollapsed) nextExpanded.delete(sectionKey);
    else nextExpanded.add(sectionKey);
    return {
      state: { ...state, expandedDateKeys: nextExpanded },
      nowCollapsed,
      rowIDs: nowCollapsed ? section.rows.map((r) => r.id) : [],
    };
  }
  const nowCollapsed = !state.keys.has(sectionKey);
  const nextKeys = new Set(state.keys);
  if (nowCollapsed) nextKeys.add(sectionKey);
  else nextKeys.delete(sectionKey);
  return {
    state: { ...state, keys: nextKeys },
    nowCollapsed,
    rowIDs: nowCollapsed ? (section?.rows.map((r) => r.id) ?? []) : [],
  };
}

/** Ensures a single section is expanded (e.g. when an open message moves into it). */
export function expandSectionState<
  T extends Pick<ListRow, 'id' | 'isPinned' | 'sortAt' | 'receivedAt'>,
>(
  sections: readonly MailListSection<T>[],
  state: DateCollapseState,
  sectionKey: string,
): DateCollapseState {
  const section = sections.find((s) => s.key === sectionKey);
  if (state.defaultDateCollapsed && section?.kind === 'date') {
    if (state.expandedDateKeys.has(sectionKey)) return state;
    const nextExpanded = new Set(state.expandedDateKeys);
    nextExpanded.add(sectionKey);
    return { ...state, expandedDateKeys: nextExpanded };
  }
  if (!state.keys.has(sectionKey)) return state;
  const nextKeys = new Set(state.keys);
  nextKeys.delete(sectionKey);
  return { ...state, keys: nextKeys };
}

/**
 * Collapses every chronological date section (`section.kind === 'date'`) while
 * leaving `section.kind === 'pinned'` untouched, and enables collapse-all mode
 * so date sections arriving from later pages also stay collapsed.
 */
export function collapseAllDateSectionsState<
  T extends Pick<ListRow, 'id' | 'isPinned' | 'sortAt' | 'receivedAt'>,
>(
  sections: readonly MailListSection<T>[],
  state: DateCollapseState,
): { state: DateCollapseState; rowIDs: string[] } {
  const rowIDs: string[] = [];
  for (const section of sections) {
    if (section.kind !== 'date') continue;
    for (const row of section.rows) rowIDs.push(row.id);
  }
  return {
    state: {
      keys: preservePinnedKeys(sections, state.keys),
      defaultDateCollapsed: true,
      expandedDateKeys: EMPTY_KEY_SET,
    },
    rowIDs,
  };
}

/**
 * Expands every chronological date section and exits collapse-all mode while
 * leaving any manually collapsed `section.kind === 'pinned'` untouched.
 */
export function expandAllDateSectionsState<
  T extends Pick<ListRow, 'id' | 'isPinned' | 'sortAt' | 'receivedAt'>,
>(
  sections: readonly MailListSection<T>[],
  state: DateCollapseState,
): DateCollapseState {
  const keptPinned = preservePinnedKeys(sections, state.keys);
  if (!state.defaultDateCollapsed && state.expandedDateKeys.size === 0 && keptPinned.size === state.keys.size) {
    return state;
  }
  return {
    keys: keptPinned,
    defaultDateCollapsed: false,
    expandedDateKeys: EMPTY_KEY_SET,
  };
}

interface UseMailViewDataOptions {
  userID: string;
  pickedSelection: MailSelection | null;
  filter: string;
  outboxOpen: boolean;
  sort?: MailListSort;
}

export function useMailViewData({ userID, pickedSelection, filter, outboxOpen, sort }: UseMailViewDataOptions) {
  const queryClient = useQueryClient();
  const accountsQuery = useMailAccounts(userID);
  const foldersQuery = useMailFolders(userID);
  const prefsQuery = useQuery(preferencesQuery(userID));
  const syncAccount = useSyncMailAccount(userID);

  const accounts = accountsQuery.data ?? [];
  const folders = foldersQuery.data ?? [];
  const viewsQuery = useMailViews(userID, { enabled: accounts.length > 0 });
  const mailViews = viewsQuery.data ?? [];
  const vipsQuery = useMailVIPs(userID, accounts.length > 0);
  const mailVIPs = vipsQuery.data?.items ?? [];
  const vipEmailSet = useMemo(() => buildVIPEmailSet(vipsQuery.data), [vipsQuery.data]);
  const markReadDelay = prefsQuery.data?.mail_mark_read_delay ?? 'short_pause';
  // Conversations are on unless the User turned grouping off. Wait for the
  // preference so the list doesn't load twice.
  const prefsSettled = prefsQuery.isSuccess || prefsQuery.isError;
  const foldersSettled = foldersQuery.isSuccess || foldersQuery.isError;
  const viewsSettled = viewsQuery.isSuccess || viewsQuery.isError;
  const startupAccountID = prefsQuery.data?.mail_startup_account_id ?? '';
  const validPickedSelection =
    pickedSelection &&
    pickedSelection.kind === 'folder' &&
    foldersSettled &&
    !folders.some((f) => f.id === pickedSelection.id)
      ? null
      : pickedSelection &&
          pickedSelection.kind === 'mail_view' &&
          viewsSettled &&
          !mailViews.some((v) => v.id === pickedSelection.id)
        ? null
        : pickedSelection;
  const selection = validPickedSelection ?? defaultMailSelection(accounts, folders, startupAccountID);
  const activeMailView = useMemo(
    () => (selection.kind === 'mail_view' ? mailViews.find((v) => v.id === selection.id) ?? null : null),
    [selection, mailViews],
  );
  const defaultViewKey = validPickedSelection
    ? null
    : selection.kind === 'scheduled'
      ? 'scheduled'
      : selection.kind === 'follow_ups'
        ? 'follow_ups'
        : `${selection.kind}:${selection.id}`;
  const grouping = prefsQuery.data?.mail_conversation_grouping ?? true;
  const effectiveSort: MailListSort = !grouping && sort === 'newest' ? 'newest' : 'default';

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Auto-trigger initial sync once for newly connected pending accounts when opening Mail.
  const autoSyncedRef = useRef<Set<string>>(new Set());
  const [failedAutoSyncIDs, setFailedAutoSyncIDs] = useState<string[]>([]);
  useEffect(() => {
    for (const account of accounts) {
      if (account.state === 'pending' && !account.last_synced_at && !autoSyncedRef.current.has(account.id)) {
        autoSyncedRef.current.add(account.id);
        const accountID = account.id;
        void syncAccount.mutateAsync(accountID).catch(() => {
          if (mountedRef.current) {
            setFailedAutoSyncIDs((prev) => (prev.includes(accountID) ? prev : [...prev, accountID]));
          }
        });
      }
    }
  }, [accounts, syncAccount]);

  const accountsByID = useMemo(() => {
    const map = new Map<string, MailAccount>();
    for (const a of accounts) map.set(a.id, a);
    return map;
  }, [accounts]);

  const foldersByID = useMemo(() => new Map(folders.map((f) => [f.id, f])), [folders]);

  const foldersByAccount = useMemo(() => {
    const map = new Map<string, MailFolder[]>();
    for (const f of folders) {
      const list = map.get(f.account_id) ?? [];
      list.push(f);
      map.set(f.account_id, list);
    }
    return map;
  }, [folders]);

  const allInboxesUnread = useMemo(() => countAllInboxesUnread(accounts, folders), [accounts, folders]);

  const messageFilter = useMemo(
    () =>
      selection.kind === 'folder'
        ? { folderID: selection.id, sort: effectiveSort === 'newest' ? ('newest' as const) : undefined }
        : selection.kind === 'unified'
          ? { view: selection.id, sort: effectiveSort === 'newest' ? ('newest' as const) : undefined }
          : {},
    [selection, effectiveSort],
  );

  const targetInboxAccount = defaultInboxAccount(accounts, startupAccountID);
  // Track when the default Inbox account was seen pending its first sync so
  // that if GET /accounts finishes ahead of GET /folders, we wait for one
  // post-sync folder fetch before falling back to All Inboxes.
  const [pendingTargetID, setPendingTargetID] = useState<string | null>(null);
  const [postSyncCheckedID, setPostSyncCheckedID] = useState<string | null>(null);
  const [postSyncRefetchingID, setPostSyncRefetchingID] = useState<string | null>(null);
  if (targetInboxAccount && targetInboxAccount.state === 'pending' && !targetInboxAccount.last_synced_at) {
    if (pendingTargetID !== targetInboxAccount.id) setPendingTargetID(targetInboxAccount.id);
    if (postSyncCheckedID === targetInboxAccount.id) setPostSyncCheckedID(null);
  }
  const needsPostSyncFolders = needsPostSyncFolderCheck({
    target: targetInboxAccount,
    folders,
    hasPickedSelection: validPickedSelection !== null,
    pendingTargetID,
    postSyncCheckedID,
  });
  useEffect(() => {
    if (!needsPostSyncFolders || !targetInboxAccount) return;
    const accountID = targetInboxAccount.id;
    setPostSyncCheckedID(accountID);
    setPostSyncRefetchingID(accountID);
    void queryClient
      .refetchQueries({ queryKey: mailFoldersKey(userID) }, { cancelRefetch: true })
      .finally(() => {
        if (mountedRef.current) {
          setPostSyncRefetchingID((cur) => (cur === accountID ? null : cur));
        }
      });
  }, [needsPostSyncFolders, targetInboxAccount, queryClient, userID]);

  // Wait for the folders (and the sole/startup account's first sync) too, so a
  // single account opens directly on its Inbox without first loading All
  // Inboxes and then unmounting the list to reload Inbox.
  const waitingForInbox = waitingForDefaultInbox({
    accounts,
    folders,
    startupAccountID,
    selection,
    hasPickedSelection: validPickedSelection !== null,
    syncFailed: Boolean(targetInboxAccount && failedAutoSyncIDs.includes(targetInboxAccount.id)),
    postSyncFoldersPending:
      needsPostSyncFolders || Boolean(targetInboxAccount && postSyncRefetchingID === targetInboxAccount.id),
  });
  const filterOnly = isFilterOnlyQuery(filter);
  const isMailViewSelection = selection.kind === 'mail_view';
  const mailViewFiltersActive = isMailViewSelection && filterOnly;
  const mailViewFilter = useMemo<MailViewListFilter>(() => {
    if (!mailViewFiltersActive) return {};
    const { filters } = splitMailQuery(filter);
    return {
      unread: filters.includes('is:unread'),
      starred: filters.includes('is:flagged'),
      hasAttachment: filters.includes('has:attachments'),
    };
  }, [mailViewFiltersActive, filter]);

  const listEnabled =
    accounts.length > 0 &&
    prefsSettled &&
    foldersSettled &&
    !waitingForInbox &&
    selection.kind !== 'scheduled' &&
    selection.kind !== 'follow_ups';
  const standardListEnabled = listEnabled && !isMailViewSelection;
  const mailViewListEnabled = listEnabled && isMailViewSelection;
  const messagesQuery = useMailMessages(userID, messageFilter, standardListEnabled && !grouping);
  const conversationsQuery = useMailConversations(userID, messageFilter, standardListEnabled && grouping);
  const viewMessagesQuery = useMailViewMessages(
    userID,
    isMailViewSelection ? selection.id : null,
    mailViewFilter,
    mailViewListEnabled && !grouping,
  );
  const viewConversationsQuery = useMailViewConversations(
    userID,
    isMailViewSelection ? selection.id : null,
    mailViewFilter,
    mailViewListEnabled && grouping,
  );
  const activeMessagesQuery = isMailViewSelection ? viewMessagesQuery : messagesQuery;
  const activeConversationsQuery = isMailViewSelection ? viewConversationsQuery : conversationsQuery;
  const listQuery = grouping ? activeConversationsQuery : activeMessagesQuery;
  const isMixedUnified =
    isMailViewSelection ||
    (selection.kind === 'unified' && (selection.id === 'all_mail' || selection.id === 'flagged'));
  const allRows = useMemo<ListRow[]>(() => {
    if (!grouping) {
      return (
        activeMessagesQuery.data?.pages.flatMap((page) =>
          (page.items ?? []).map((m) => {
            const folder = foldersByID.get(m.folder_id);
            return { ...messageRow(m), folderRole: folder ? (folder.role ?? '') : undefined };
          }),
        ) ?? []
      );
    }
    // A conversation whose newest message moved can come back on a later page; show it once.
    const seen = new Set<string>();
    const rows: ListRow[] = [];
    for (const page of activeConversationsQuery.data?.pages ?? []) {
      for (const c of page.items ?? []) {
        if (seen.has(c.id)) continue;
        seen.add(c.id);
        rows.push(isMixedUnified ? { ...conversationRow(c), canMoveToInbox: Boolean(c.can_move_to_inbox) } : conversationRow(c));
      }
    }
    return rows;
  }, [grouping, activeMessagesQuery.data, activeConversationsQuery.data, foldersByID, isMixedUnified]);

  // Search results are single messages, whether or not grouping is on.
  // Filters alone narrow the list on screen; typing searches all mail.
  // Inside a Mail View, filter-only queries run natively against the view endpoint.
  const listScope = filterOnly ? mailListScope(selection, accounts) : null;
  const filtersOnList = listScope !== null || mailViewFiltersActive;
  const search = useMailSearch(
    userID,
    mailViewFiltersActive ? '' : listScope ? `${filter} ${listScope}` : filter,
  );
  const searchRows = useMemo(
    () => search.hits.map((hit) => ({ ...messageRow(hit), folderRole: hit.folder_role })),
    [search.hits],
  );

  const headingLabel = useMemo(() => {
    if (selection.kind === 'scheduled') return 'Scheduled';
    if (selection.kind === 'follow_ups') return 'Follow-ups';
    if (selection.kind === 'mail_view') return activeMailView?.name ?? 'View';
    if (selection.kind === 'unified') return unifiedViewLabel(selection.id);
    const folder = folders.find((f) => f.id === selection.id);
    return folder ? folderLabel(folder) : 'Folder';
  }, [selection, folders, activeMailView]);
  // Where Back from a message goes, by name.
  const listTitle = search.active && !filtersOnList ? 'Search results' : headingLabel;
  const backTo = listTitle;
  // The unread count beside the list's name, as the sidebar shows it.
  const headingUnread =
    selection.kind === 'folder'
      ? folders.find((f) => f.id === selection.id)?.unread_count ?? 0
      : selection.kind === 'mail_view'
        ? activeMailView
          ? mailViewUnreadCount(activeMailView, grouping)
          : 0
        : selection.kind === 'unified' && selection.id === 'all_inboxes'
          ? allInboxesUnread
          : 0;

  // Trash and Spam show the messages there; other places leave them out of conversations.
  const selectedFolder =
    selection.kind === 'folder' ? folders.find((f) => f.id === selection.id) : undefined;
  const selectedFolderRole = selectedFolder?.role;
  const includeTrash = selectedFolderRole === 'trash' || selectedFolderRole === 'spam';
  const canEmptySelectedFolder =
    !search.active &&
    !!selectedFolder &&
    selectedFolder.selectable &&
    (selectedFolder.role === 'trash' || selectedFolder.role === 'spam') &&
    selectedFolder.total_count > 0;
  // Drafts, unified or one account's, list Outpost's drafts beside the
  // provider's and open in the composer.
  const draftsOpen = !search.active && (selectedFolderRole === 'drafts' || (selection.kind === 'unified' && selection.id === 'drafts'));
  const followUpsOpen = !search.active && selection.kind === 'follow_ups';
  const scheduledOpen = !search.active && selection.kind === 'scheduled';
  const listInteractive = !outboxOpen && !scheduledOpen && !followUpsOpen && !draftsOpen;
  const draftsViewQuery = useDraftsView(userID);
  const draftsCount = draftsViewQuery.data?.pages[0]?.total_count ?? 0;
  const draftsAccountCounts = draftsViewQuery.data?.pages[0]?.account_counts ?? {};
  const snoozedCount = useSnoozedCount(userID, folders, grouping);
  const followUpCountsQuery = useMailFollowUpCounts(userID, accounts.length > 0);
  const followUpsDueCount = followUpCountsQuery.data?.due_count ?? 0;
  const badgeMode = prefsQuery.data?.badge_mode ?? 'dot';
  const scheduledCount = useScheduledMessages(userID).data?.pages[0]?.total_count ?? 0;

  const zone = userTimeZone(prefsQuery.data?.calendar_timezone);
  const weekStart: MailWeekStart = prefsQuery.data?.calendar_week_start === 'monday' ? 'monday' : 'sunday';

  const baseScopeKey = mailSelectionScopeKey({
    validPickedSelection,
    selection,
    searchActive: search.active,
    filtersOnList,
    filter,
    grouping,
    sort: effectiveSort,
  });
  const selectionScopeKey = mailViewFiltersActive ? `${baseScopeKey}:filter:${filter.trim()}` : baseScopeKey;

  const hiddenMoveEntries = useHiddenMailMoves(queryClient, userID);
  const hiddenRowIDs = useMemo(
    () =>
      getHiddenRowIDsForScope(hiddenMoveEntries, {
        selection,
        selectedFolderRole,
        searchActive: search.active,
        scopeKey: selectionScopeKey,
      }),
    [hiddenMoveEntries, selection, selectedFolderRole, search.active, selectionScopeKey],
  );
  const visibleAllRows = useMemo(
    () => (hiddenRowIDs.size === 0 ? allRows : allRows.filter((row) => !isRowHiddenBySet(row, hiddenRowIDs))),
    [allRows, hiddenRowIDs],
  );
  const visibleSearch = useMemo(() => {
    if (hiddenRowIDs.size === 0 || search.hits.length === 0) return search;
    const hits = search.hits.filter((hit) => !hiddenRowIDs.has(hit.id));
    if (hits.length === search.hits.length) return search;
    const removed = search.hits.length - hits.length;
    return {
      ...search,
      hits,
      total: search.total !== undefined ? Math.max(0, search.total - removed) : undefined,
    };
  }, [search, hiddenRowIDs]);
  const visibleSearchRows = useMemo(
    () => (hiddenRowIDs.size === 0 ? searchRows : searchRows.filter((row) => !isRowHiddenBySet(row, hiddenRowIDs))),
    [searchRows, hiddenRowIDs],
  );

  const grouped = shouldGroupMailList({
    searchActive: visibleSearch.active,
    outboxOpen,
    selection,
    selectedFolderRole,
  });
  const pinnedFirst = isPinnedFirstList({
    selection,
    selectedFolderRole,
    sort: effectiveSort,
  });
  const sections = useMemo(
    () => (grouped ? groupMailListRows(visibleAllRows, { pinnedFirst, zone, weekStart }) : []),
    [grouped, visibleAllRows, pinnedFirst, zone, weekStart],
  );
  const [collapsedState, setCollapsedState] = useState<{
    scopeKey: string;
    state: DateCollapseState;
  }>(() => ({ scopeKey: selectionScopeKey, state: INITIAL_DATE_COLLAPSE_STATE }));
  const activeCollapseState =
    collapsedState.scopeKey === selectionScopeKey ? collapsedState.state : INITIAL_DATE_COLLAPSE_STATE;
  const collapsedSectionKeys = useMemo(
    () => resolveCollapsedSectionKeys(sections, activeCollapseState),
    [sections, activeCollapseState],
  );

  useEffect(() => {
    setCollapsedState((prev) =>
      prev.scopeKey === selectionScopeKey && prev.state === INITIAL_DATE_COLLAPSE_STATE
        ? prev
        : { scopeKey: selectionScopeKey, state: INITIAL_DATE_COLLAPSE_STATE },
    );
  }, [selectionScopeKey]);

  function toggleSection(sectionKey: string): { nowCollapsed: boolean; rowIDs: string[] } {
    const current =
      collapsedState.scopeKey === selectionScopeKey ? collapsedState.state : INITIAL_DATE_COLLAPSE_STATE;
    const result = toggleSectionState(sections, current, sectionKey);
    setCollapsedState({ scopeKey: selectionScopeKey, state: result.state });
    return { nowCollapsed: result.nowCollapsed, rowIDs: result.rowIDs };
  }

  function expandSection(sectionKey: string) {
    setCollapsedState((prev) => {
      if (prev.scopeKey !== selectionScopeKey) return prev;
      const next = expandSectionState(sections, prev.state, sectionKey);
      if (next === prev.state) return prev;
      return { scopeKey: selectionScopeKey, state: next };
    });
  }

  function collapseAllDateSections(): { rowIDs: string[] } {
    const current =
      collapsedState.scopeKey === selectionScopeKey ? collapsedState.state : INITIAL_DATE_COLLAPSE_STATE;
    const { state, rowIDs } = collapseAllDateSectionsState(sections, current);
    setCollapsedState({ scopeKey: selectionScopeKey, state });
    return { rowIDs };
  }

  function expandAllDateSections() {
    setCollapsedState((prev) => {
      if (prev.scopeKey !== selectionScopeKey) return prev;
      const next = expandAllDateSectionsState(sections, prev.state);
      if (next === prev.state) return prev;
      return { scopeKey: selectionScopeKey, state: next };
    });
  }

  const { dateSectionCount, allDateSectionsCollapsed } = useMemo(
    () => summarizeDateSections(sections, collapsedSectionKeys),
    [sections, collapsedSectionKeys],
  );

  const visibleRows = useMemo(
    () =>
      visibleSearch.active
        ? visibleSearchRows
        : grouped
          ? visibleRowsFromSections(sections, collapsedSectionKeys)
          : visibleAllRows,
    [visibleSearch.active, visibleSearchRows, grouped, sections, collapsedSectionKeys, visibleAllRows],
  );
  const collapsedRowIDs = useMemo(
    () => (grouped ? collapsedRowIDsFromSections(sections, collapsedSectionKeys) : EMPTY_KEY_SET),
    [grouped, sections, collapsedSectionKeys],
  );
  const hasLoadedRows = visibleSearch.active ? visibleSearchRows.length > 0 : visibleAllRows.length > 0;

  const selectableRows = useMemo(
    () => visibleRows.filter((row) => !row.id.startsWith('drf_')),
    [visibleRows],
  );
  const selectableRowsByID = useMemo(
    () => new Map(selectableRows.map((row) => [row.id, row])),
    [selectableRows],
  );

  const shortcuts = prefsQuery.data?.shortcuts;
  const showMultipleAccounts = accounts.length > 1;
  const allInboxesAccountCount = useMemo(
    () => accounts.filter((account) => account.include_in_all_inboxes).length,
    [accounts],
  );
  const showAccountTag =
    (selection.kind === 'mail_view' && showMultipleAccounts) ||
    (selection.kind === 'unified' &&
      ((selection.id === 'all_inboxes' && allInboxesAccountCount > 1) ||
        ((selection.id === 'flagged' || selection.id === 'all_mail') && showMultipleAccounts)));

  function handleSyncAll() {
    if (selection.kind === 'folder') {
      const folder = folders.find((f) => f.id === selection.id);
      if (folder) {
        syncAccount.mutate(folder.account_id);
        return;
      }
    }
    for (const account of accounts) {
      if (account.state !== 'reauthorization_required') {
        syncAccount.mutate(account.id);
      }
    }
  }

  return {
    accountsLoaded: accountsQuery.isSuccess,
    accounts,
    accountsByID,
    folders,
    foldersByAccount,
    allInboxesUnread,
    markReadDelay,
    selection,
    defaultViewKey,
    grouping,
    listQuery,
    filterOnly,
    filtersOnList,
    search: visibleSearch,
    grouped,
    sections,
    dateSectionCount,
    allDateSectionsCollapsed,
    collapsedSectionKeys,
    collapsedRowIDs,
    hasLoadedRows,
    toggleSection,
    expandSection,
    collapseAllDateSections,
    expandAllDateSections,
    visibleRows,
    headingLabel,
    listTitle,
    backTo,
    headingUnread,
    selectedFolder,
    selectedFolderRole,
    includeTrash,
    canEmptySelectedFolder,
    draftsOpen,
    followUpsOpen,
    scheduledOpen,
    listInteractive,
    draftsCount,
    draftsAccountCounts,
    snoozedCount,
    followUpsDueCount,
    badgeMode,
    scheduledCount,
    mailViews,
    mailVIPs,
    vipEmailSet,
    activeMailView,
    mailViewFiltersActive,
    selectionScopeKey,
    selectableRows,
    selectableRowsByID,
    zone,
    shortcuts,
    showMultipleAccounts,
    showAccountTag,
    syncPending: syncAccount.isPending,
    handleSyncAll,
  };
}

export type MailViewData = ReturnType<typeof useMailViewData>;
