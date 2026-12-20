import { isAPIError, type OutpostApiClient } from '@outpost/api-client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowLeft,
  Building2,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  CloudDownload,
  ContactRound,
  FolderOpen,
  Mail,
  Paperclip,
  Search,
  Star,
  Users,
  WifiOff,
  X,
} from 'lucide-react-native';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useOptionalCoreRuntime, useOptionalMobileRuntime } from '@/core';
import { useResponsiveLayout } from '@/layout';
import {
  clearRecentActivity,
  listRecentOpenedItems,
  listRecentSearches,
  MAX_RECENT_OPENED_ITEMS,
  MAX_RECENT_SEARCHES,
  recordRecentOpenedItem,
  recordRecentSearch,
  searchContactsOffline,
  searchMailOffline,
  type CacheStore,
  type RecentOpenedItemRecord,
  type RecentSearchRecord,
} from '@/storage';
import { TwoPaneLayout } from '@/surfaces';
import { chromeMetrics as designChromeMetrics, useTheme } from '@/theme';

import {
  ContactDetailPane,
  formatContactDisplayName,
  getContactInitials,
  useAddressBooksQuery,
  useAllContactGroupsQuery,
  useMailAccountsQuery,
  type AddressBook,
  type ContactSummary,
  type GroupSummary,
  type MailAccountResource,
} from '../contacts';
import { EmailThreadView, formatEmailTimestamp } from '../email';
import {
  ALL_SCOPE_PREVIEW_LIMIT,
  buildOnlineMailQuery,
  EMPTY_CONTACTS_FILTERS,
  EMPTY_MAIL_FILTERS,
  formatRemoteSearchSummary,
  fromRecentSearchScope,
  FULL_SCOPE_PAGE_LIMIT,
  getViewerTimezone,
  hasEffectiveSearchQuery,
  normalizeOfflineContactHit,
  normalizeOfflineMailHit,
  normalizeOnlineContactHit,
  normalizeOnlineMailHit,
  parseOfflineMailQuery,
  SEARCH_QUERY_KEYS,
  searchContactsOnline,
  searchMailOnline,
  searchMailRemoteOnline,
  splitHighlightedText,
  toRecentSearchScope,
  UNIFIED_SEARCH_SCOPE_LABELS,
  UNIFIED_SEARCH_SCOPES,
  type ContactsFilterState,
  type HighlightedText,
  type MailFilterState,
  type MailRemoteSearchResult,
  type UnifiedContactResultItem,
  type UnifiedMailResultItem,
  type UnifiedSearchScope,
} from './search-query';

const DEFAULT_SEARCH_DEBOUNCE_MS = 180;
const EMPTY_ACCOUNTS: readonly MailAccountResource[] = [];
const EMPTY_ADDRESS_BOOKS: readonly AddressBook[] = [];
const EMPTY_GROUPS_BY_BOOK: Readonly<Record<string, readonly GroupSummary[]>> = {};
const EMPTY_MAIL_HITS: readonly UnifiedMailResultItem[] = [];
const EMPTY_CONTACT_HITS: readonly UnifiedContactResultItem[] = [];
const EMPTY_RECENT_SEARCHES: readonly RecentSearchRecord[] = [];
const EMPTY_RECENT_OPENED: readonly RecentOpenedItemRecord[] = [];

type SelectedSearchItem =
  | {
      readonly kind: 'email';
      readonly messageId: string;
      readonly threadId: string;
      readonly accountId: string;
      readonly folderId: string;
      readonly subject: string;
    }
  | {
      readonly kind: 'contact';
      readonly contactId: string;
      readonly summary: ContactSummary;
    };

export interface UnifiedSearchScreenProps {
  readonly initialScope?: UnifiedSearchScope;
  readonly initialQuery?: string;
  readonly onClose: () => void;
  /** Optional explicit overrides (defaults to CoreRuntime / MobileRuntime). */
  readonly apiClient?: OutpostApiClient | null;
  readonly cacheStore?: CacheStore | null;
  readonly isOffline?: boolean;
  readonly accounts?: readonly MailAccountResource[];
  readonly addressBooks?: readonly AddressBook[];
  readonly groupsByBook?: Readonly<Record<string, readonly GroupSummary[]>>;
  readonly timezone?: string;
  /** Debounce delay in ms before querying (set `0` in deterministic unit tests). */
  readonly debounceMs?: number;
  /** Invoked when pressing Back in 1-pane mode; used by `UnifiedSearchHost` for Android hardware Back. */
  readonly detailOpenRef?: React.MutableRefObject<(() => boolean) | null>;
}

function HighlightedLabel({
  highlighted,
  fallback,
  numberOfLines = 1,
  style,
}: {
  readonly highlighted?: HighlightedText | null;
  readonly fallback: string;
  readonly numberOfLines?: number;
  readonly style?: React.ComponentProps<typeof Text>['style'];
}) {
  const { theme } = useTheme();
  const segments = useMemo(() => splitHighlightedText(highlighted), [highlighted]);

  if (segments.length === 0) {
    return (
      <Text numberOfLines={numberOfLines} style={style}>
        {fallback}
      </Text>
    );
  }

  return (
    <Text numberOfLines={numberOfLines} style={style}>
      {segments.map((seg, idx) =>
        seg.highlighted ? (
          <Text
            key={idx}
            style={{
              backgroundColor: theme.colors.selectionBg,
              color: theme.colors.accentText,
              fontWeight: '700',
            }}
          >
            {seg.text}
          </Text>
        ) : (
          <React.Fragment key={idx}>{seg.text}</React.Fragment>
        ),
      )}
    </Text>
  );
}

function isShippedRecentPillar(pillar: RecentOpenedItemRecord['pillar']): boolean {
  return pillar === 'mail' || pillar === 'contacts';
}

function metadataString(
  metadata: Readonly<Record<string, unknown>> | null,
  key: string,
): string {
  const val = metadata?.[key];
  return typeof val === 'string' ? val : '';
}

export function UnifiedSearchScreen({
  initialScope = 'all',
  initialQuery = '',
  onClose,
  apiClient: explicitApiClient,
  cacheStore: explicitCacheStore,
  isOffline: explicitIsOffline,
  accounts: explicitAccounts,
  addressBooks: explicitAddressBooks,
  groupsByBook: explicitGroupsByBook,
  timezone: explicitTimezone,
  debounceMs = DEFAULT_SEARCH_DEBOUNCE_MS,
  detailOpenRef,
}: UnifiedSearchScreenProps) {
  const coreRuntime = useOptionalCoreRuntime();
  const mobileRuntime = useOptionalMobileRuntime();
  const layout = useResponsiveLayout();
  const insets = useSafeAreaInsets();
  const queryClient = useQueryClient();
  const { theme } = useTheme();
  const { colors, radii, spacing, typography, surfaceMetrics } = theme;

  const apiClient =
    explicitApiClient !== undefined ? explicitApiClient : (coreRuntime?.apiClient ?? null);
  const cacheStore =
    explicitCacheStore !== undefined
      ? explicitCacheStore
      : (mobileRuntime?.storage?.cache ?? null);
  const isOffline =
    explicitIsOffline !== undefined
      ? explicitIsOffline
      : coreRuntime?.reachability.status === 'offline';

  const timezone = useMemo(
    () => explicitTimezone || getViewerTimezone(),
    [explicitTimezone],
  );

  const [scope, setScope] = useState<UnifiedSearchScope>(initialScope);
  const [query, setQuery] = useState<string>(initialQuery);
  const [debouncedQuery, setDebouncedQuery] = useState<string>(initialQuery);
  const [mailFilters, setMailFilters] = useState<MailFilterState>(EMPTY_MAIL_FILTERS);
  const [contactsFilters, setContactsFilters] =
    useState<ContactsFilterState>(EMPTY_CONTACTS_FILTERS);

  const [pickerModal, setPickerModal] = useState<'book' | 'group' | null>(null);

  const [selectedItem, setSelectedItem] = useState<SelectedSearchItem | null>(null);
  const [isDetailOpen, setIsDetailOpen] = useState(false);

  // Additional online pages loaded via "Load more" in single-App scopes, keyed by query state.
  const [extraMailState, setExtraMailState] = useState<{
    readonly key: string;
    readonly items: readonly UnifiedMailResultItem[];
    readonly cursor: string | null;
    readonly hasMore: boolean;
  } | null>(null);
  const [loadingMoreMail, setLoadingMoreMail] = useState(false);

  const [extraContactsState, setExtraContactsState] = useState<{
    readonly key: string;
    readonly items: readonly UnifiedContactResultItem[];
    readonly cursor: string | null;
    readonly hasMore: boolean;
  } | null>(null);
  const [loadingMoreContacts, setLoadingMoreContacts] = useState(false);

  // Remote IMAP search feedback keyed to the query it ran for
  const [remoteSearchOutcome, setRemoteSearchOutcome] = useState<{
    readonly queryKey: string;
    readonly result?: MailRemoteSearchResult;
    readonly errorMessage?: string;
  } | null>(null);

  // Expose 1-pane detail unwind hook for Android hardware Back button.
  useEffect(() => {
    if (!detailOpenRef) {
      return;
    }
    detailOpenRef.current = () => {
      if (layout.paneCount === 1 && isDetailOpen) {
        setIsDetailOpen(false);
        return true;
      }
      return false;
    };
    return () => {
      detailOpenRef.current = null;
    };
  }, [detailOpenRef, isDetailOpen, layout.paneCount]);

  // Debounce typed query (when debounceMs <= 0, bypass timer completely for deterministic tests).
  useEffect(() => {
    if (debounceMs <= 0) {
      return;
    }
    const handle = setTimeout(() => {
      setDebouncedQuery(query);
    }, debounceMs);
    return () => {
      clearTimeout(handle);
    };
  }, [debounceMs, query]);

  const settledQuery = debounceMs <= 0 ? query : debouncedQuery;
  const isQueryActive = hasEffectiveSearchQuery(settledQuery, scope, mailFilters);

  // Fetch metadata for account color bars & Contacts Address Book / Group filter pickers.
  const fetchedAccountsQuery = useMailAccountsQuery(
    explicitAccounts === undefined && !isOffline ? apiClient : null,
  );
  const accounts = explicitAccounts ?? fetchedAccountsQuery.data ?? EMPTY_ACCOUNTS;

  const fetchedBooksQuery = useAddressBooksQuery(
    explicitAddressBooks === undefined && !isOffline ? apiClient : null,
  );
  const addressBooks = explicitAddressBooks ?? fetchedBooksQuery.data ?? EMPTY_ADDRESS_BOOKS;

  const fetchedGroupsQuery = useAllContactGroupsQuery(
    explicitGroupsByBook === undefined && !isOffline ? apiClient : null,
    addressBooks,
  );
  const groupsByBook = explicitGroupsByBook ?? fetchedGroupsQuery.data ?? EMPTY_GROUPS_BY_BOOK;

  const accountColorById = useMemo(() => {
    const map = new Map<string, string>();
    for (const acc of accounts) {
      if (acc.color) {
        map.set(acc.id, acc.color);
      }
    }
    return map;
  }, [accounts]);

  const bookById = useMemo(() => {
    const map = new Map<string, AddressBook>();
    for (const book of addressBooks) {
      map.set(book.id, book);
    }
    return map;
  }, [addressBooks]);

  const bookNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const book of addressBooks) {
      map.set(book.id, book.name);
    }
    return map;
  }, [addressBooks]);

  const availableGroups = useMemo(() => {
    const list: { readonly bookId: string; readonly bookName: string; readonly group: GroupSummary }[] =
      [];
    if (contactsFilters.addressBookId) {
      const bookName = bookNameById.get(contactsFilters.addressBookId) ?? '';
      for (const group of groupsByBook[contactsFilters.addressBookId] ?? []) {
        list.push({ bookId: contactsFilters.addressBookId, bookName, group });
      }
      return list;
    }
    for (const book of addressBooks) {
      for (const group of groupsByBook[book.id] ?? []) {
        list.push({ bookId: book.id, bookName: book.name, group });
      }
    }
    return list;
  }, [addressBooks, bookNameById, contactsFilters.addressBookId, groupsByBook]);

  const selectedBook = contactsFilters.addressBookId
    ? bookById.get(contactsFilters.addressBookId) ?? null
    : null;
  const selectedGroup = contactsFilters.groupId
    ? availableGroups.find((entry) => entry.group.id === contactsFilters.groupId)?.group ?? null
    : null;

  // Load recent searches (up to 6) + recently opened items (up to 15) from #1087 cache.db.
  const recentActivityQueryKey = useMemo(
    () => ['unified-search', 'recent-activity', cacheStore?.dbPath ?? 'none'] as const,
    [cacheStore?.dbPath],
  );

  const recentActivityQuery = useQuery({
    queryKey: recentActivityQueryKey,
    enabled: Boolean(cacheStore),
    queryFn: async () => {
      if (!cacheStore) {
        return {
          searches: EMPTY_RECENT_SEARCHES,
          opened: EMPTY_RECENT_OPENED,
        };
      }
      const [searches, items] = await Promise.all([
        listRecentSearches(cacheStore, MAX_RECENT_SEARCHES),
        listRecentOpenedItems(cacheStore, { limit: MAX_RECENT_OPENED_ITEMS }),
      ]);
      return {
        searches,
        opened: items.filter((item) => isShippedRecentPillar(item.pillar)),
      };
    },
  });

  const recentSearches = recentActivityQuery.data?.searches ?? EMPTY_RECENT_SEARCHES;
  const recentOpened = recentActivityQuery.data?.opened ?? EMPTY_RECENT_OPENED;
  const recentLoading = recentActivityQuery.isLoading;

  const refreshRecentActivity = useCallback(async () => {
    if (!cacheStore) {
      return;
    }
    await queryClient.invalidateQueries({ queryKey: recentActivityQueryKey });
  }, [cacheStore, queryClient, recentActivityQueryKey]);

  const handleClearRecent = useCallback(async () => {
    queryClient.setQueryData(recentActivityQueryKey, {
      searches: EMPTY_RECENT_SEARCHES,
      opened: EMPTY_RECENT_OPENED,
    });
    if (!cacheStore) {
      return;
    }
    try {
      await clearRecentActivity(cacheStore);
      await queryClient.invalidateQueries({ queryKey: recentActivityQueryKey });
    } catch {
      // Non-fatal.
    }
  }, [cacheStore, queryClient, recentActivityQueryKey]);

  const effectiveMailQuery = useMemo(
    () =>
      scope === 'email'
        ? buildOnlineMailQuery(settledQuery, mailFilters)
        : settledQuery.trim(),
    [mailFilters, scope, settledQuery],
  );

  const effectiveContactsQuery = settledQuery.trim();
  const onlineMailLimit =
    scope === 'all' ? ALL_SCOPE_PREVIEW_LIMIT : FULL_SCOPE_PAGE_LIMIT;
  const onlineContactsLimit =
    scope === 'all' ? ALL_SCOPE_PREVIEW_LIMIT : FULL_SCOPE_PAGE_LIMIT;

  const mailResetKey = `${scope}|${effectiveMailQuery}|${isOffline ? 'off' : 'on'}`;
  const contactsResetKey = `${scope}|${effectiveContactsQuery}|${contactsFilters.addressBookId ?? ''}|${contactsFilters.groupId ?? ''}|${isOffline ? 'off' : 'on'}`;

  // Online Email search (parallel with Contacts when scope === 'all').
  const onlineMailEnabled =
    !isOffline &&
    Boolean(apiClient) &&
    (scope === 'all' || scope === 'email') &&
    effectiveMailQuery.length > 0;

  const onlineMailQuery = useQuery({
    queryKey: SEARCH_QUERY_KEYS.mail(effectiveMailQuery, timezone, onlineMailLimit),
    enabled: onlineMailEnabled,
    queryFn: ({ signal }) =>
      searchMailOnline(
        apiClient!,
        {
          q: effectiveMailQuery,
          timezone,
          limit: onlineMailLimit,
        },
        signal,
      ),
  });

  // Online Contacts search (parallel with Email when scope === 'all').
  const onlineContactsEnabled =
    !isOffline &&
    Boolean(apiClient) &&
    (scope === 'all' || scope === 'contacts') &&
    effectiveContactsQuery.length > 0;

  const onlineContactsQuery = useQuery({
    queryKey: SEARCH_QUERY_KEYS.contacts(
      effectiveContactsQuery,
      scope === 'contacts' ? contactsFilters.addressBookId : null,
      scope === 'contacts' ? contactsFilters.groupId : null,
      onlineContactsLimit,
    ),
    enabled: onlineContactsEnabled,
    queryFn: ({ signal }) =>
      searchContactsOnline(
        apiClient!,
        {
          q: effectiveContactsQuery,
          addressBookId: scope === 'contacts' ? contactsFilters.addressBookId : null,
          groupId: scope === 'contacts' ? contactsFilters.groupId : null,
          limit: onlineContactsLimit,
        },
        signal,
      ),
  });

  // Offline FTS5 search against #1087 cache.db.
  const offlineSearchQuery = useQuery({
    queryKey: [
      'unified-search',
      'offline',
      cacheStore?.dbPath ?? 'none',
      scope,
      settledQuery,
      mailFilters.unread,
      mailFilters.starred,
      mailFilters.hasAttachment,
      contactsFilters.addressBookId,
      contactsFilters.groupId,
    ] as const,
    enabled: isOffline && Boolean(cacheStore) && isQueryActive,
    queryFn: async () => {
      if (!cacheStore) {
        return { mail: EMPTY_MAIL_HITS, contacts: EMPTY_CONTACT_HITS };
      }
      const mailParsed = parseOfflineMailQuery(
        settledQuery,
        scope === 'email' ? mailFilters : EMPTY_MAIL_FILTERS,
      );
      const hasOfflineMailQueryOrFilter =
        mailParsed.textQuery.length > 0 ||
        mailParsed.unreadOnly ||
        mailParsed.starredOnly ||
        mailParsed.hasAttachmentsOnly ||
        Boolean(mailParsed.fromFilter);
      const mailPromise =
        (scope === 'all' || scope === 'email') && hasOfflineMailQueryOrFilter
          ? searchMailOffline(
              cacheStore,
              mailParsed.textQuery || mailParsed.fromFilter || '',
              {
                limit: scope === 'all' ? ALL_SCOPE_PREVIEW_LIMIT : FULL_SCOPE_PAGE_LIMIT,
                unreadOnly: mailParsed.unreadOnly,
                starredOnly: mailParsed.starredOnly,
                hasAttachmentsOnly: mailParsed.hasAttachmentsOnly,
              },
            ).then((hits) => {
              if (!mailParsed.fromFilter) {
                return hits;
              }
              const needle = mailParsed.fromFilter.toLowerCase();
              return hits.filter(
                (hit) =>
                  hit.senderAddress.toLowerCase().includes(needle) ||
                  hit.senderName.toLowerCase().includes(needle),
              );
            })
          : Promise.resolve([]);

      const contactsPromise =
        (scope === 'all' || scope === 'contacts') && effectiveContactsQuery.length > 0
          ? searchContactsOffline(cacheStore, effectiveContactsQuery, {
              limit: scope === 'all' ? ALL_SCOPE_PREVIEW_LIMIT : FULL_SCOPE_PAGE_LIMIT,
              addressBookId:
                scope === 'contacts'
                  ? (contactsFilters.addressBookId ?? undefined)
                  : undefined,
              groupId:
                scope === 'contacts'
                  ? (contactsFilters.groupId ?? undefined)
                  : undefined,
            })
          : Promise.resolve([]);

      const [rawMail, rawContacts] = await Promise.all([mailPromise, contactsPromise]);
      return {
        mail: rawMail.map(normalizeOfflineMailHit),
        contacts: rawContacts.map((hit) => normalizeOfflineContactHit(hit, bookNameById)),
      };
    },
  });

  const offlineMailHits = offlineSearchQuery.data?.mail ?? EMPTY_MAIL_HITS;
  const offlineContactHits = offlineSearchQuery.data?.contacts ?? EMPTY_CONTACT_HITS;
  const offlineLoading = isOffline && offlineSearchQuery.isLoading;

  // Remote IMAP search ("Search older mail on server").
  const remoteSearchMutation = useMutation({
    mutationFn: async (q: string) => {
      if (!apiClient) {
        throw new Error('Offline');
      }
      return searchMailRemoteOnline(apiClient, { q, timezone });
    },
    onSuccess: (result, q) => {
      setRemoteSearchOutcome({ queryKey: q, result });
      if (result.hydrated > 0) {
        void onlineMailQuery.refetch();
      }
    },
    onError: (err, q) => {
      const errorMessage =
        isAPIError(err) && err.status === 422
          ? err.message
          : 'Could not search the server. Try again.';
      setRemoteSearchOutcome({ queryKey: q, errorMessage });
    },
  });

  const activeRemoteOutcome =
    remoteSearchOutcome && remoteSearchOutcome.queryKey === effectiveMailQuery
      ? remoteSearchOutcome
      : null;

  const formattedRemoteStatus = useMemo(
    () =>
      activeRemoteOutcome?.result
        ? formatRemoteSearchSummary(activeRemoteOutcome.result)
        : null,
    [activeRemoteOutcome],
  );

  const activeExtraMail =
    extraMailState && extraMailState.key === mailResetKey ? extraMailState : null;
  const activeExtraContacts =
    extraContactsState && extraContactsState.key === contactsResetKey
      ? extraContactsState
      : null;

  // Merge initial + paginated online hits, or use offline FTS5 hits.
  const mailItems = useMemo<readonly UnifiedMailResultItem[]>(() => {
    if (isOffline) {
      return offlineMailHits;
    }
    const base = (onlineMailQuery.data?.items ?? []).map(normalizeOnlineMailHit);
    const extraPages = activeExtraMail?.items ?? EMPTY_MAIL_HITS;
    if (extraPages.length === 0) {
      return base;
    }
    const seen = new Set(base.map((m) => m.messageId));
    const merged = [...base];
    for (const extra of extraPages) {
      if (!seen.has(extra.messageId)) {
        seen.add(extra.messageId);
        merged.push(extra);
      }
    }
    return merged;
  }, [activeExtraMail, isOffline, offlineMailHits, onlineMailQuery.data?.items]);

  const contactItems = useMemo<readonly UnifiedContactResultItem[]>(() => {
    if (isOffline) {
      return offlineContactHits;
    }
    const base = (onlineContactsQuery.data?.items ?? []).map(normalizeOnlineContactHit);
    const extraPages = activeExtraContacts?.items ?? EMPTY_CONTACT_HITS;
    if (extraPages.length === 0) {
      return base;
    }
    const seen = new Set(base.map((c) => c.contactId));
    const merged = [...base];
    for (const extra of extraPages) {
      if (!seen.has(extra.contactId)) {
        seen.add(extra.contactId);
        merged.push(extra);
      }
    }
    return merged;
  }, [activeExtraContacts, isOffline, offlineContactHits, onlineContactsQuery.data?.items]);

  const mailNextCursor = activeExtraMail
    ? activeExtraMail.cursor
    : (onlineMailQuery.data?.next_cursor ?? null);
  const mailHasMore =
    !isOffline &&
    scope === 'email' &&
    Boolean(
      (activeExtraMail ? activeExtraMail.hasMore : onlineMailQuery.data?.has_more) &&
        mailNextCursor,
    );

  const contactsNextCursor = activeExtraContacts
    ? activeExtraContacts.cursor
    : (onlineContactsQuery.data?.next_cursor ?? null);
  const contactsHasMore =
    !isOffline &&
    scope === 'contacts' &&
    Boolean(
      (activeExtraContacts
        ? activeExtraContacts.hasMore
        : onlineContactsQuery.data?.has_more) && contactsNextCursor,
    );

  const handleLoadMoreMail = useCallback(async () => {
    if (!apiClient || !mailNextCursor || loadingMoreMail) {
      return;
    }
    const currentKey = mailResetKey;
    setLoadingMoreMail(true);
    try {
      const page = await searchMailOnline(apiClient, {
        q: effectiveMailQuery,
        timezone,
        limit: FULL_SCOPE_PAGE_LIMIT,
        cursor: mailNextCursor,
      });
      const nextItems = (page.items ?? []).map(normalizeOnlineMailHit);
      setExtraMailState((prev) => ({
        key: currentKey,
        items: prev && prev.key === currentKey ? [...prev.items, ...nextItems] : nextItems,
        cursor: page.next_cursor ?? null,
        hasMore: Boolean(page.has_more && page.next_cursor),
      }));
    } finally {
      setLoadingMoreMail(false);
    }
  }, [apiClient, effectiveMailQuery, loadingMoreMail, mailNextCursor, mailResetKey, timezone]);

  const handleLoadMoreContacts = useCallback(async () => {
    if (!apiClient || !contactsNextCursor || loadingMoreContacts) {
      return;
    }
    const currentKey = contactsResetKey;
    setLoadingMoreContacts(true);
    try {
      const page = await searchContactsOnline(apiClient, {
        q: effectiveContactsQuery,
        addressBookId: contactsFilters.addressBookId,
        groupId: contactsFilters.groupId,
        limit: FULL_SCOPE_PAGE_LIMIT,
        cursor: contactsNextCursor,
      });
      const nextItems = (page.items ?? []).map(normalizeOnlineContactHit);
      setExtraContactsState((prev) => ({
        key: currentKey,
        items: prev && prev.key === currentKey ? [...prev.items, ...nextItems] : nextItems,
        cursor: page.next_cursor ?? null,
        hasMore: Boolean(page.has_more && page.next_cursor),
      }));
    } finally {
      setLoadingMoreContacts(false);
    }
  }, [
    apiClient,
    contactsFilters.addressBookId,
    contactsFilters.groupId,
    contactsNextCursor,
    contactsResetKey,
    effectiveContactsQuery,
    loadingMoreContacts,
  ]);

  const recordSearchIfNeeded = useCallback(
    async (raw: string, activeScope: UnifiedSearchScope) => {
      if (!cacheStore || !raw.trim()) {
        return;
      }
      try {
        await recordRecentSearch(cacheStore, {
          query: raw,
          scope: toRecentSearchScope(activeScope),
        });
        await refreshRecentActivity();
      } catch {
        // Non-fatal.
      }
    },
    [cacheStore, refreshRecentActivity],
  );

  const handleSubmitQuery = useCallback(() => {
    setDebouncedQuery(query);
    void recordSearchIfNeeded(query, scope);
  }, [query, recordSearchIfNeeded, scope]);

  const handleOpenEmailResult = useCallback(
    (item: UnifiedMailResultItem) => {
      setSelectedItem({
        kind: 'email',
        messageId: item.messageId,
        threadId: item.threadId,
        accountId: item.accountId,
        folderId: item.folderId,
        subject: item.subject,
      });
      setIsDetailOpen(true);

      if (cacheStore) {
        void (async () => {
          try {
            if (query.trim()) {
              await recordRecentSearch(cacheStore, {
                query,
                scope: toRecentSearchScope(scope),
              });
            }
            await recordRecentOpenedItem(cacheStore, {
              pillar: 'mail',
              itemId: item.messageId,
              title: item.subject || '(No subject)',
              subtitle: item.senderName || item.senderAddress,
              route: `/mail/messages/${encodeURIComponent(item.messageId)}`,
              metadata: {
                threadId: item.threadId,
                accountId: item.accountId,
                folderId: item.folderId,
              },
            });
            await refreshRecentActivity();
          } catch {
            // Non-fatal.
          }
        })();
      }
    },
    [cacheStore, query, refreshRecentActivity, scope],
  );

  const handleOpenContactResult = useCallback(
    (item: UnifiedContactResultItem) => {
      const summary: ContactSummary = {
        id: item.contactId,
        address_book_id: item.addressBookId,
        display_name: item.displayName,
        first_name: '',
        last_name: '',
        organization: item.organization || '',
        etag: '',
        email: item.emails[0],
        phone: item.phones[0],
      };
      setSelectedItem({
        kind: 'contact',
        contactId: item.contactId,
        summary,
      });
      setIsDetailOpen(true);

      if (cacheStore) {
        void (async () => {
          try {
            if (query.trim()) {
              await recordRecentSearch(cacheStore, {
                query,
                scope: toRecentSearchScope(scope),
              });
            }
            await recordRecentOpenedItem(cacheStore, {
              pillar: 'contacts',
              itemId: item.contactId,
              title: item.displayName || formatContactDisplayName(summary, 'first'),
              subtitle: item.organization || item.emails[0] || item.addressBookName,
              route: `/contacts/${encodeURIComponent(item.contactId)}`,
              metadata: {
                addressBookId: item.addressBookId,
                addressBookName: item.addressBookName,
                organization: item.organization,
                email: item.emails[0] ?? null,
                phone: item.phones[0] ?? null,
              },
            });
            await refreshRecentActivity();
          } catch {
            // Non-fatal.
          }
        })();
      }
    },
    [cacheStore, query, refreshRecentActivity, scope],
  );

  const handleOpenRecentItem = useCallback(
    (item: RecentOpenedItemRecord) => {
      if (item.pillar === 'mail') {
        const threadId = metadataString(item.metadata, 'threadId');
        const accountId = metadataString(item.metadata, 'accountId');
        const folderId = metadataString(item.metadata, 'folderId');
        setSelectedItem({
          kind: 'email',
          messageId: item.itemId,
          threadId,
          accountId,
          folderId,
          subject: item.title,
        });
        setIsDetailOpen(true);
      } else if (item.pillar === 'contacts') {
        const addressBookId = metadataString(item.metadata, 'addressBookId');
        const organization = metadataString(item.metadata, 'organization');
        const email = metadataString(item.metadata, 'email');
        const phone = metadataString(item.metadata, 'phone');
        setSelectedItem({
          kind: 'contact',
          contactId: item.itemId,
          summary: {
            id: item.itemId,
            address_book_id: addressBookId,
            display_name: item.title,
            first_name: '',
            last_name: '',
            organization: organization || '',
            etag: '',
            email: email || undefined,
            phone: phone || undefined,
          },
        });
        setIsDetailOpen(true);
      }

      if (cacheStore) {
        void recordRecentOpenedItem(cacheStore, {
          pillar: item.pillar,
          itemId: item.itemId,
          title: item.title,
          subtitle: item.subtitle,
          route: item.route,
          metadata: item.metadata,
        })
          .then(() => refreshRecentActivity())
          .catch(() => undefined);
      }
    },
    [cacheStore, refreshRecentActivity],
  );

  const handleTapRecentSearch = useCallback((record: RecentSearchRecord) => {
    const nextScope = fromRecentSearchScope(record.scope);
    setScope(nextScope);
    setQuery(record.query);
    setDebouncedQuery(record.query);
  }, []);

  const handleSelectAddressBookFilter = useCallback(
    (bookId: string | null) => {
      setContactsFilters((prev) => {
        if (!bookId) {
          return { addressBookId: null, groupId: prev.groupId };
        }
        const groupsInBook = groupsByBook[bookId] ?? [];
        const keepsGroup =
          prev.groupId !== null && groupsInBook.some((g) => g.id === prev.groupId);
        return {
          addressBookId: bookId,
          groupId: keepsGroup ? prev.groupId : null,
        };
      });
      setPickerModal(null);
    },
    [groupsByBook],
  );

  const handleSelectGroupFilter = useCallback((groupId: string | null) => {
    setContactsFilters((prev) => ({
      ...prev,
      groupId,
    }));
    setPickerModal(null);
  }, []);

  const handleBackFromDetail = useCallback(() => {
    setIsDetailOpen(false);
  }, []);

  const handleShowAllInMailFromContact = useCallback((mailSearchQuery: string) => {
    setScope('email');
    setQuery(mailSearchQuery);
    setDebouncedQuery(mailSearchQuery);
    setIsDetailOpen(false);
  }, []);

  const isLoadingResults = isOffline
    ? offlineLoading
    : (scope !== 'contacts' && onlineMailQuery.isLoading) ||
      (scope !== 'email' && onlineContactsQuery.isLoading);

  const renderEmailRow = (item: UnifiedMailResultItem) => {
    const isSelected =
      selectedItem?.kind === 'email' && selectedItem.messageId === item.messageId;
    const accountColor = accountColorById.get(item.accountId);
    const senderLabel = item.senderName || item.senderAddress || 'Unknown sender';
    const dateLabel = item.dateIso ? formatEmailTimestamp(item.dateIso) : '';

    return (
      <Pressable
        key={`mail-${item.messageId}`}
        testID={`unified-search-mail-hit-${item.messageId}`}
        onPress={() => handleOpenEmailResult(item)}
        accessibilityRole="button"
        accessibilityLabel={`${item.subject || '(No subject)'} from ${senderLabel}`}
        style={({ pressed }) => [
          styles.resultRow,
          {
            borderBottomColor: colors.borderHairline,
            backgroundColor: isSelected
              ? colors.selectionBg
              : pressed
                ? colors.bgHover
                : 'transparent',
          },
        ]}
      >
        {accountColor ? (
          <View
            testID={`unified-search-mail-bar-${item.messageId}`}
            style={[styles.colorBar, { backgroundColor: accountColor }]}
          />
        ) : null}
        <View style={styles.resultRowBody}>
          <View style={styles.resultTopLine}>
            {!item.isRead ? (
              <View
                testID={`unified-search-mail-unread-${item.messageId}`}
                style={[styles.unreadDot, { backgroundColor: colors.accent }]}
              />
            ) : null}
            <Text
              numberOfLines={1}
              style={[
                typography.bodyMedium,
                {
                  flex: 1,
                  color: colors.textPrimary,
                  fontWeight: item.isRead ? '500' : '700',
                },
              ]}
            >
              {senderLabel}
            </Text>
            <View style={styles.metaIcons}>
              {item.isStarred ? (
                <Star size={13} color={colors.accent} fill={colors.accent} />
              ) : null}
              {item.hasAttachments ? (
                <Paperclip size={13} color={colors.textMuted} />
              ) : null}
              {dateLabel ? (
                <Text style={[typography.caption, { color: colors.textMuted }]}>
                  {dateLabel}
                </Text>
              ) : null}
            </View>
          </View>
          <HighlightedLabel
            highlighted={item.subjectHighlight}
            fallback={item.subject || '(No subject)'}
            numberOfLines={1}
            style={[
              typography.body,
              {
                color: colors.textPrimary,
                fontWeight: item.isRead ? '400' : '600',
              },
            ]}
          />
          {item.excerptHighlight?.text || item.snippet ? (
            <HighlightedLabel
              highlighted={item.excerptHighlight}
              fallback={item.snippet}
              numberOfLines={2}
              style={[typography.caption, { color: colors.textSecondary }]}
            />
          ) : null}
        </View>
      </Pressable>
    );
  };

  const renderContactRow = (item: UnifiedContactResultItem) => {
    const isSelected =
      selectedItem?.kind === 'contact' && selectedItem.contactId === item.contactId;
    const book = bookById.get(item.addressBookId);
    const bookColor = book?.color;
    const displayName = item.displayName || item.emails[0] || item.phones[0] || 'Contact';
    const initials = getContactInitials({
      display_name: displayName,
      first_name: '',
      last_name: '',
      organization: item.organization,
      email: item.emails[0],
    });
    const secondaryParts = [
      item.organization,
      item.emails[0],
      item.phones[0],
      item.addressBookName || book?.name,
    ].filter(Boolean);

    return (
      <Pressable
        key={`contact-${item.contactId}`}
        testID={`unified-search-contact-hit-${item.contactId}`}
        onPress={() => handleOpenContactResult(item)}
        accessibilityRole="button"
        accessibilityLabel={displayName}
        style={({ pressed }) => [
          styles.resultRow,
          {
            borderBottomColor: colors.borderHairline,
            backgroundColor: isSelected
              ? colors.selectionBg
              : pressed
                ? colors.bgHover
                : 'transparent',
          },
        ]}
      >
        {bookColor ? (
          <View
            testID={`unified-search-contact-bar-${item.contactId}`}
            style={[styles.colorBar, { backgroundColor: bookColor }]}
          />
        ) : null}
        <View
          style={[
            styles.contactAvatar,
            {
              backgroundColor: colors.bgSubtle,
              borderColor: colors.borderHairline,
              borderRadius: radii.pill,
            },
          ]}
        >
          <Text style={[typography.caption, { color: colors.textPrimary, fontWeight: '600' }]}>
            {initials}
          </Text>
        </View>
        <View style={styles.resultRowBody}>
          <HighlightedLabel
            highlighted={item.nameHighlight}
            fallback={displayName}
            numberOfLines={1}
            style={[typography.bodyMedium, { color: colors.textPrimary }]}
          />
          {item.snippetHighlight?.text ? (
            <HighlightedLabel
              highlighted={item.snippetHighlight}
              fallback={secondaryParts.join(' · ')}
              numberOfLines={1}
              style={[typography.caption, { color: colors.textSecondary }]}
            />
          ) : secondaryParts.length > 0 ? (
            <Text
              numberOfLines={1}
              style={[typography.caption, { color: colors.textSecondary }]}
            >
              {secondaryParts.join(' · ')}
            </Text>
          ) : null}
        </View>
      </Pressable>
    );
  };

  const renderPreQueryContent = () => {
    const hasRecent = recentSearches.length > 0 || recentOpened.length > 0;
    return (
      <ScrollView
        testID="unified-search-pre-query"
        style={styles.listScroll}
        contentContainerStyle={{ paddingBottom: spacing.xl }}
        keyboardShouldPersistTaps="handled"
      >
        {hasRecent ? (
          <View style={styles.recentHeaderBar}>
            <Text style={[typography.caption, { color: colors.textMuted, fontWeight: '600' }]}>
              Recent activity
            </Text>
            <Pressable
              testID="unified-search-clear-recent"
              onPress={() => void handleClearRecent()}
              accessibilityRole="button"
              accessibilityLabel="Clear"
              style={({ pressed }) => [
                styles.clearRecentButton,
                { borderRadius: radii.sm },
                pressed && { backgroundColor: colors.bgHover },
              ]}
            >
              <Text style={[typography.caption, { color: colors.accentText, fontWeight: '600' }]}>
                Clear
              </Text>
            </Pressable>
          </View>
        ) : null}

        {recentSearches.length > 0 ? (
          <View style={styles.sectionBlock}>
            <Text
              style={[
                typography.caption,
                styles.sectionLabel,
                { color: colors.textMuted, paddingHorizontal: spacing.md },
              ]}
            >
              Recent searches
            </Text>
            {recentSearches.map((entry, idx) => (
              <Pressable
                key={`${entry.query}-${entry.searchedAt}-${idx}`}
                testID={`unified-search-recent-query-${idx}`}
                onPress={() => handleTapRecentSearch(entry)}
                accessibilityRole="button"
                accessibilityLabel={entry.query}
                style={({ pressed }) => [
                  styles.recentRow,
                  {
                    borderBottomColor: colors.borderHairline,
                    backgroundColor: pressed ? colors.bgHover : 'transparent',
                  },
                ]}
              >
                <Clock size={15} color={colors.textMuted} strokeWidth={1.85} />
                <Text
                  numberOfLines={1}
                  style={[typography.body, { flex: 1, color: colors.textPrimary }]}
                >
                  {entry.query}
                </Text>
                {entry.scope !== 'all' ? (
                  <Text style={[typography.caption, { color: colors.textMuted }]}>
                    {UNIFIED_SEARCH_SCOPE_LABELS[fromRecentSearchScope(entry.scope)]}
                  </Text>
                ) : null}
              </Pressable>
            ))}
          </View>
        ) : null}

        {recentOpened.length > 0 ? (
          <View style={styles.sectionBlock}>
            <Text
              style={[
                typography.caption,
                styles.sectionLabel,
                { color: colors.textMuted, paddingHorizontal: spacing.md },
              ]}
            >
              Recently opened
            </Text>
            {recentOpened.map((item, idx) => (
              <Pressable
                key={`${item.pillar}:${item.itemId}`}
                testID={`unified-search-recent-item-${idx}`}
                onPress={() => handleOpenRecentItem(item)}
                accessibilityRole="button"
                accessibilityLabel={item.title}
                style={({ pressed }) => [
                  styles.recentRow,
                  {
                    borderBottomColor: colors.borderHairline,
                    backgroundColor: pressed ? colors.bgHover : 'transparent',
                  },
                ]}
              >
                {item.pillar === 'mail' ? (
                  <Mail size={15} color={colors.textSecondary} strokeWidth={1.85} />
                ) : (
                  <ContactRound size={15} color={colors.textSecondary} strokeWidth={1.85} />
                )}
                <View style={styles.recentItemText}>
                  <Text
                    numberOfLines={1}
                    style={[typography.bodyMedium, { color: colors.textPrimary }]}
                  >
                    {item.title || (item.pillar === 'mail' ? '(No subject)' : 'Contact')}
                  </Text>
                  {item.subtitle ? (
                    <Text
                      numberOfLines={1}
                      style={[typography.caption, { color: colors.textMuted }]}
                    >
                      {item.subtitle}
                    </Text>
                  ) : null}
                </View>
              </Pressable>
            ))}
          </View>
        ) : null}

        {!hasRecent && !recentLoading ? (
          <View testID="unified-search-empty-pre-query" style={styles.centeredEmpty}>
            <Search size={24} color={colors.textMuted} strokeWidth={1.6} />
            <Text style={[typography.body, { color: colors.textSecondary, textAlign: 'center' }]}>
              Search your Email and Contacts
            </Text>
            <Text
              style={[typography.caption, { color: colors.textMuted, textAlign: 'center' }]}
            >
              Try keywords or Email operators like from:, has:attachment, or is:unread.
            </Text>
          </View>
        ) : null}
      </ScrollView>
    );
  };

  const renderRemoteMailFooter = () => {
    if (isOffline || scope !== 'email' || !effectiveMailQuery) {
      return null;
    }
    return (
      <View
        testID="unified-search-remote-mail-section"
        style={[
          styles.remoteFooter,
          {
            borderTopColor: colors.borderHairline,
            paddingHorizontal: spacing.md,
            paddingVertical: spacing.md,
          },
        ]}
      >
        <Pressable
          testID="unified-search-remote-mail-button"
          disabled={remoteSearchMutation.isPending}
          onPress={() => remoteSearchMutation.mutate(effectiveMailQuery)}
          accessibilityRole="button"
          accessibilityLabel="Search older mail on server"
          accessibilityState={{ busy: remoteSearchMutation.isPending }}
          style={({ pressed }) => [
            styles.remoteButton,
            {
              borderRadius: radii.md,
              borderColor: colors.borderHairline,
              backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
              opacity: remoteSearchMutation.isPending ? 0.7 : 1,
            },
          ]}
        >
          {remoteSearchMutation.isPending ? (
            <ActivityIndicator size="small" color={colors.accentText} />
          ) : (
            <CloudDownload size={16} color={colors.accentText} strokeWidth={1.85} />
          )}
          <Text style={[typography.bodyMedium, { color: colors.accentText }]}>
            {remoteSearchMutation.isPending
              ? 'Searching the server…'
              : 'Search older mail on server'}
          </Text>
        </Pressable>

        {formattedRemoteStatus?.summary ? (
          <Text
            testID="unified-search-remote-mail-status"
            style={[typography.caption, { color: colors.textSecondary, marginTop: spacing.xs }]}
          >
            {formattedRemoteStatus.summary}
          </Text>
        ) : null}

        {formattedRemoteStatus?.problems.map((problem) => (
          <Text
            key={problem.id}
            testID={`unified-search-remote-mail-problem-${problem.id}`}
            style={[typography.caption, { color: colors.statusErr, marginTop: spacing.xs }]}
          >
            {problem.text}
          </Text>
        ))}

        {activeRemoteOutcome?.errorMessage ? (
          <Text
            testID="unified-search-remote-mail-error"
            style={[typography.caption, { color: colors.statusErr, marginTop: spacing.xs }]}
          >
            {activeRemoteOutcome.errorMessage}
          </Text>
        ) : null}
      </View>
    );
  };

  const renderResultsContent = () => {
    const showMailGroup = scope === 'all' || scope === 'email';
    const showContactsGroup = scope === 'all' || scope === 'contacts';

    const visibleMail =
      scope === 'all' ? mailItems.slice(0, ALL_SCOPE_PREVIEW_LIMIT) : mailItems;
    const visibleContacts =
      scope === 'all' ? contactItems.slice(0, ALL_SCOPE_PREVIEW_LIMIT) : contactItems;

    const totalShown =
      (showMailGroup ? visibleMail.length : 0) +
      (showContactsGroup ? visibleContacts.length : 0);

    return (
      <ScrollView
        testID="unified-search-results"
        style={styles.listScroll}
        contentContainerStyle={{ paddingBottom: spacing.xl }}
        keyboardShouldPersistTaps="handled"
      >
        {isLoadingResults && totalShown === 0 ? (
          <View testID="unified-search-loading" style={styles.centeredEmpty}>
            <ActivityIndicator size="small" color={colors.accent} />
            <Text style={[typography.caption, { color: colors.textMuted }]}>
              Searching…
            </Text>
          </View>
        ) : null}

        {showMailGroup && visibleMail.length > 0 ? (
          <View testID="unified-search-section-email" style={styles.sectionBlock}>
            {scope === 'all' ? (
              <View style={styles.groupHeaderRow}>
                <View style={styles.groupHeaderTitle}>
                  <Mail size={14} color={colors.textSecondary} strokeWidth={1.85} />
                  <Text
                    style={[
                      typography.caption,
                      { color: colors.textMuted, fontWeight: '600' },
                    ]}
                  >
                    Email
                  </Text>
                </View>
                <Pressable
                  testID="unified-search-see-all-email"
                  onPress={() => setScope('email')}
                  accessibilityRole="button"
                  accessibilityLabel="See all in Email"
                  style={({ pressed }) => [
                    styles.seeAllButton,
                    { borderRadius: radii.sm },
                    pressed && { backgroundColor: colors.bgHover },
                  ]}
                >
                  <Text
                    style={[
                      typography.caption,
                      { color: colors.accentText, fontWeight: '600' },
                    ]}
                  >
                    See all in Email
                  </Text>
                  <ChevronRight size={14} color={colors.accentText} />
                </Pressable>
              </View>
            ) : null}
            {visibleMail.map(renderEmailRow)}
            {mailHasMore ? (
              <Pressable
                testID="unified-search-load-more-email"
                onPress={() => void handleLoadMoreMail()}
                disabled={loadingMoreMail}
                accessibilityRole="button"
                accessibilityLabel="Load more Email results"
                style={({ pressed }) => [
                  styles.loadMoreButton,
                  {
                    borderBottomColor: colors.borderHairline,
                    backgroundColor: pressed ? colors.bgHover : 'transparent',
                  },
                ]}
              >
                <Text style={[typography.caption, { color: colors.accentText, fontWeight: '600' }]}>
                  {loadingMoreMail ? 'Loading more…' : 'Load more'}
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}

        {showContactsGroup && visibleContacts.length > 0 ? (
          <View testID="unified-search-section-contacts" style={styles.sectionBlock}>
            {scope === 'all' ? (
              <View style={styles.groupHeaderRow}>
                <View style={styles.groupHeaderTitle}>
                  <ContactRound size={14} color={colors.textSecondary} strokeWidth={1.85} />
                  <Text
                    style={[
                      typography.caption,
                      { color: colors.textMuted, fontWeight: '600' },
                    ]}
                  >
                    Contacts
                  </Text>
                </View>
                <Pressable
                  testID="unified-search-see-all-contacts"
                  onPress={() => setScope('contacts')}
                  accessibilityRole="button"
                  accessibilityLabel="See all in Contacts"
                  style={({ pressed }) => [
                    styles.seeAllButton,
                    { borderRadius: radii.sm },
                    pressed && { backgroundColor: colors.bgHover },
                  ]}
                >
                  <Text
                    style={[
                      typography.caption,
                      { color: colors.accentText, fontWeight: '600' },
                    ]}
                  >
                    See all in Contacts
                  </Text>
                  <ChevronRight size={14} color={colors.accentText} />
                </Pressable>
              </View>
            ) : null}
            {visibleContacts.map(renderContactRow)}
            {contactsHasMore ? (
              <Pressable
                testID="unified-search-load-more-contacts"
                onPress={() => void handleLoadMoreContacts()}
                disabled={loadingMoreContacts}
                accessibilityRole="button"
                accessibilityLabel="Load more Contacts results"
                style={({ pressed }) => [
                  styles.loadMoreButton,
                  {
                    borderBottomColor: colors.borderHairline,
                    backgroundColor: pressed ? colors.bgHover : 'transparent',
                  },
                ]}
              >
                <Text style={[typography.caption, { color: colors.accentText, fontWeight: '600' }]}>
                  {loadingMoreContacts ? 'Loading more…' : 'Load more'}
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}

        {!isLoadingResults && totalShown === 0 ? (
          <View testID="unified-search-no-results" style={styles.centeredEmpty}>
            <Text style={[typography.body, { color: colors.textSecondary, textAlign: 'center' }]}>
              No matching results
            </Text>
            <Text style={[typography.caption, { color: colors.textMuted, textAlign: 'center' }]}>
              {isOffline
                ? 'Only messages and contacts cached on this device are searchable offline.'
                : 'Try different keywords or adjust your filters.'}
            </Text>
          </View>
        ) : null}

        {renderRemoteMailFooter()}
      </ScrollView>
    );
  };

  const listPane = (
    <View testID="unified-search-list-pane" style={styles.listPane}>
      {isOffline ? (
        <View
          testID="unified-search-offline-banner"
          style={[
            styles.offlineBanner,
            {
              backgroundColor: colors.bgSubtle,
              borderBottomColor: colors.borderHairline,
              paddingHorizontal: spacing.md,
              paddingVertical: spacing.xs,
            },
          ]}
        >
          <WifiOff size={14} color={colors.textSecondary} strokeWidth={1.85} />
          <Text style={[typography.caption, { color: colors.textSecondary, fontWeight: '500' }]}>
            Offline: results from this device
          </Text>
        </View>
      ) : null}

      {isQueryActive ? renderResultsContent() : renderPreQueryContent()}
    </View>
  );

  const detailPane = selectedItem ? (
    selectedItem.kind === 'email' ? (
      <EmailThreadView
        key={`search-email-${selectedItem.messageId}`}
        mode="flat"
        messageId={selectedItem.messageId}
        threadId={selectedItem.threadId || undefined}
        accounts={accounts}
        registerPhoneBottomBar={false}
        apiClient={apiClient}
        cacheStore={cacheStore}
        isOffline={isOffline}
        testID="unified-search-email-detail"
      />
    ) : (
      <ContactDetailPane
        key={`search-contact-${selectedItem.contactId}`}
        contactId={selectedItem.contactId}
        summary={selectedItem.summary}
        book={bookById.get(selectedItem.summary.address_book_id)}
        books={addressBooks}
        groupsByBook={groupsByBook}
        apiClient={apiClient}
        cacheStore={cacheStore}
        isOffline={isOffline}
        overlayMode
        onShowAllInMail={handleShowAllInMailFromContact}
        onOpenMailMessage={(hit) =>
          handleOpenEmailResult(normalizeOnlineMailHit(hit))
        }
      />
    )
  ) : (
    <View testID="unified-search-empty-detail" style={styles.centeredEmpty}>
      <Search size={24} color={colors.textMuted} strokeWidth={1.6} />
      <Text style={[typography.secondary, { color: colors.textMuted }]}>
        Select a result to preview
      </Text>
    </View>
  );

  const placeholderText =
    scope === 'email'
      ? 'Search Email (e.g. from:alice)'
      : scope === 'contacts'
        ? 'Search Contacts'
        : 'Search Email and Contacts';

  return (
    <View
      testID="unified-search-screen"
      style={[
        styles.root,
        {
          backgroundColor: colors.bgChrome,
          paddingTop: insets.top,
          paddingBottom: insets.bottom,
        },
      ]}
    >
      {/* Top search input header */}
      <View
        testID="unified-search-header"
        style={[
          styles.header,
          {
            backgroundColor: colors.bgChrome,
            borderBottomColor: colors.borderHairline,
            paddingHorizontal: surfaceMetrics.contentPaddingHorizontal,
          },
        ]}
      >
        <View style={styles.searchBarRow}>
          <Pressable
            testID="unified-search-close-button"
            onPress={onClose}
            accessibilityRole="button"
            accessibilityLabel="Close search"
            style={({ pressed }) => [
              styles.iconButton,
              { borderRadius: radii.sm },
              pressed && { backgroundColor: colors.bgHover },
            ]}
          >
            <ArrowLeft size={20} color={colors.textPrimary} strokeWidth={1.9} />
          </Pressable>

          <View
            style={[
              styles.inputContainer,
              {
                backgroundColor: colors.bgElevated,
                borderColor: colors.borderHairline,
                borderRadius: radii.md,
              },
            ]}
          >
            <Search size={16} color={colors.textMuted} strokeWidth={1.85} />
            <TextInput
              testID="unified-search-input"
              value={query}
              onChangeText={setQuery}
              onSubmitEditing={handleSubmitQuery}
              placeholder={placeholderText}
              placeholderTextColor={colors.textMuted}
              returnKeyType="search"
              autoCapitalize="none"
              autoCorrect={false}
              autoFocus
              accessibilityLabel="Search query"
              style={[typography.body, styles.textInput, { color: colors.textPrimary }]}
            />
            {query.length > 0 ? (
              <Pressable
                testID="unified-search-clear-input"
                onPress={() => {
                  setQuery('');
                  setDebouncedQuery('');
                }}
                accessibilityRole="button"
                accessibilityLabel="Clear search text"
                style={styles.clearInputButton}
              >
                <X size={16} color={colors.textMuted} strokeWidth={1.9} />
              </Pressable>
            ) : null}
          </View>
        </View>

        {/* Scope chips: ONLY All, Email, Contacts (shipped Apps per #998 §2.3) */}
        <ScrollView
          testID="unified-search-scope-row"
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.chipRow}
        >
          {UNIFIED_SEARCH_SCOPES.map((scopeId) => {
            const active = scope === scopeId;
            return (
              <Pressable
                key={scopeId}
                testID={`unified-search-scope-${scopeId}`}
                onPress={() => setScope(scopeId)}
                accessibilityRole="tab"
                accessibilityLabel={UNIFIED_SEARCH_SCOPE_LABELS[scopeId]}
                accessibilityState={{ selected: active }}
                style={[
                  styles.chip,
                  {
                    borderRadius: radii.pill,
                    borderColor: active ? colors.selectionBorder : colors.borderHairline,
                    backgroundColor: active ? colors.selectionBg : colors.bgElevated,
                  },
                ]}
              >
                <Text
                  style={[
                    typography.caption,
                    {
                      color: active ? colors.accentText : colors.textPrimary,
                      fontWeight: active ? '600' : '500',
                    },
                  ]}
                >
                  {UNIFIED_SEARCH_SCOPE_LABELS[scopeId]}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>

        {/* Per-scope filter chips */}
        {scope === 'email' ? (
          <ScrollView
            testID="unified-search-email-filters"
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.chipRow}
          >
            <Pressable
              testID="unified-search-filter-unread"
              onPress={() =>
                setMailFilters((prev) => ({ ...prev, unread: !prev.unread }))
              }
              accessibilityRole="button"
              accessibilityLabel="Unread"
              accessibilityState={{ selected: mailFilters.unread }}
              style={[
                styles.filterChip,
                {
                  borderRadius: radii.pill,
                  borderColor: mailFilters.unread
                    ? colors.selectionBorder
                    : colors.borderHairline,
                  backgroundColor: mailFilters.unread
                    ? colors.selectionBg
                    : colors.bgCanvas,
                },
              ]}
            >
              <Text
                style={[
                  typography.caption,
                  {
                    color: mailFilters.unread ? colors.accentText : colors.textSecondary,
                    fontWeight: mailFilters.unread ? '600' : '500',
                  },
                ]}
              >
                Unread
              </Text>
            </Pressable>

            <Pressable
              testID="unified-search-filter-starred"
              onPress={() =>
                setMailFilters((prev) => ({ ...prev, starred: !prev.starred }))
              }
              accessibilityRole="button"
              accessibilityLabel="Starred"
              accessibilityState={{ selected: mailFilters.starred }}
              style={[
                styles.filterChip,
                {
                  borderRadius: radii.pill,
                  borderColor: mailFilters.starred
                    ? colors.selectionBorder
                    : colors.borderHairline,
                  backgroundColor: mailFilters.starred
                    ? colors.selectionBg
                    : colors.bgCanvas,
                },
              ]}
            >
              <Star
                size={12}
                color={mailFilters.starred ? colors.accentText : colors.textSecondary}
                fill={mailFilters.starred ? colors.accentText : 'none'}
              />
              <Text
                style={[
                  typography.caption,
                  {
                    color: mailFilters.starred ? colors.accentText : colors.textSecondary,
                    fontWeight: mailFilters.starred ? '600' : '500',
                  },
                ]}
              >
                Starred
              </Text>
            </Pressable>

            <Pressable
              testID="unified-search-filter-has-attachment"
              onPress={() =>
                setMailFilters((prev) => ({
                  ...prev,
                  hasAttachment: !prev.hasAttachment,
                }))
              }
              accessibilityRole="button"
              accessibilityLabel="Has attachment"
              accessibilityState={{ selected: mailFilters.hasAttachment }}
              style={[
                styles.filterChip,
                {
                  borderRadius: radii.pill,
                  borderColor: mailFilters.hasAttachment
                    ? colors.selectionBorder
                    : colors.borderHairline,
                  backgroundColor: mailFilters.hasAttachment
                    ? colors.selectionBg
                    : colors.bgCanvas,
                },
              ]}
            >
              <Paperclip
                size={12}
                color={
                  mailFilters.hasAttachment ? colors.accentText : colors.textSecondary
                }
              />
              <Text
                style={[
                  typography.caption,
                  {
                    color: mailFilters.hasAttachment
                      ? colors.accentText
                      : colors.textSecondary,
                    fontWeight: mailFilters.hasAttachment ? '600' : '500',
                  },
                ]}
              >
                Has attachment
              </Text>
            </Pressable>
          </ScrollView>
        ) : null}

        {scope === 'contacts' ? (
          <ScrollView
            testID="unified-search-contacts-filters"
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.chipRow}
          >
            <Pressable
              testID="unified-search-filter-address-book"
              onPress={() => setPickerModal('book')}
              accessibilityRole="button"
              accessibilityLabel={
                selectedBook ? `Address Book: ${selectedBook.name}` : 'Address Book'
              }
              accessibilityState={{ selected: Boolean(selectedBook) }}
              style={[
                styles.filterChip,
                {
                  borderRadius: radii.pill,
                  borderColor: selectedBook
                    ? colors.selectionBorder
                    : colors.borderHairline,
                  backgroundColor: selectedBook ? colors.selectionBg : colors.bgCanvas,
                },
              ]}
            >
              <FolderOpen
                size={12}
                color={selectedBook ? colors.accentText : colors.textSecondary}
              />
              <Text
                style={[
                  typography.caption,
                  {
                    color: selectedBook ? colors.accentText : colors.textSecondary,
                    fontWeight: selectedBook ? '600' : '500',
                  },
                ]}
              >
                {selectedBook ? selectedBook.name : 'Address Book'}
              </Text>
              <ChevronDown
                size={12}
                color={selectedBook ? colors.accentText : colors.textSecondary}
              />
            </Pressable>

            <Pressable
              testID="unified-search-filter-contact-group"
              onPress={() => setPickerModal('group')}
              accessibilityRole="button"
              accessibilityLabel={
                selectedGroup ? `Contact Group: ${selectedGroup.name}` : 'Contact Group'
              }
              accessibilityState={{ selected: Boolean(selectedGroup) }}
              style={[
                styles.filterChip,
                {
                  borderRadius: radii.pill,
                  borderColor: selectedGroup
                    ? colors.selectionBorder
                    : colors.borderHairline,
                  backgroundColor: selectedGroup ? colors.selectionBg : colors.bgCanvas,
                },
              ]}
            >
              <Users
                size={12}
                color={selectedGroup ? colors.accentText : colors.textSecondary}
              />
              <Text
                style={[
                  typography.caption,
                  {
                    color: selectedGroup ? colors.accentText : colors.textSecondary,
                    fontWeight: selectedGroup ? '600' : '500',
                  },
                ]}
              >
                {selectedGroup ? selectedGroup.name : 'Contact Group'}
              </Text>
              <ChevronDown
                size={12}
                color={selectedGroup ? colors.accentText : colors.textSecondary}
              />
            </Pressable>
          </ScrollView>
        ) : null}
      </View>

      {/* Main content area: 2-pane on tablets (>=800pt) across all 3 Surface styles, 1-pane on phones */}
      <View style={styles.body}>
        <TwoPaneLayout
          testID="unified-search-two-pane"
          listPane={listPane}
          detailPane={detailPane}
          hasSelection={selectedItem !== null}
          isDetailOpen={isDetailOpen}
          onBack={handleBackFromDetail}
          backLabel="Back to results"
        />
      </View>

      {/* Address Book / Contact Group picker modal */}
      <Modal
        visible={pickerModal !== null}
        transparent
        animationType="fade"
        onRequestClose={() => setPickerModal(null)}
      >
        <View style={styles.pickerBackdropWrap}>
          <Pressable
            testID="unified-search-picker-backdrop"
            style={[styles.pickerBackdrop, { backgroundColor: colors.overlayScrim }]}
            onPress={() => setPickerModal(null)}
          />
          <View
            testID={
              pickerModal === 'book'
                ? 'unified-search-book-picker'
                : 'unified-search-group-picker'
            }
            style={[
              styles.pickerSheet,
              {
                backgroundColor: colors.bgElevated,
                borderColor: colors.borderHairline,
                borderRadius: radii.lg,
              },
            ]}
          >
            <View
              style={[
                styles.pickerHeader,
                { borderBottomColor: colors.borderHairline },
              ]}
            >
              <Text style={[typography.heading, { color: colors.textPrimary }]}>
                {pickerModal === 'book' ? 'Address Book' : 'Contact Group'}
              </Text>
              <Pressable
                testID="unified-search-picker-close"
                onPress={() => setPickerModal(null)}
                accessibilityRole="button"
                accessibilityLabel="Close picker"
                style={styles.iconButton}
              >
                <X size={18} color={colors.textPrimary} />
              </Pressable>
            </View>

            <ScrollView style={styles.pickerList}>
              {pickerModal === 'book' ? (
                <>
                  <Pressable
                    testID="unified-search-book-option-all"
                    onPress={() => handleSelectAddressBookFilter(null)}
                    accessibilityRole="button"
                    style={[
                      styles.pickerOption,
                      { borderBottomColor: colors.borderHairline },
                    ]}
                  >
                    <Building2 size={15} color={colors.textSecondary} />
                    <Text
                      style={[
                        typography.body,
                        { flex: 1, color: colors.textPrimary },
                      ]}
                    >
                      All Address Books
                    </Text>
                    {!contactsFilters.addressBookId ? (
                      <Check size={16} color={colors.accentText} />
                    ) : null}
                  </Pressable>
                  {addressBooks.map((book) => (
                    <Pressable
                      key={book.id}
                      testID={`unified-search-book-option-${book.id}`}
                      onPress={() => handleSelectAddressBookFilter(book.id)}
                      accessibilityRole="button"
                      style={[
                        styles.pickerOption,
                        { borderBottomColor: colors.borderHairline },
                      ]}
                    >
                      <View
                        style={[
                          styles.swatchDot,
                          { backgroundColor: book.color || colors.accent },
                        ]}
                      />
                      <Text
                        style={[
                          typography.body,
                          { flex: 1, color: colors.textPrimary },
                        ]}
                      >
                        {book.name}
                      </Text>
                      {contactsFilters.addressBookId === book.id ? (
                        <Check size={16} color={colors.accentText} />
                      ) : null}
                    </Pressable>
                  ))}
                </>
              ) : (
                <>
                  <Pressable
                    testID="unified-search-group-option-all"
                    onPress={() => handleSelectGroupFilter(null)}
                    accessibilityRole="button"
                    style={[
                      styles.pickerOption,
                      { borderBottomColor: colors.borderHairline },
                    ]}
                  >
                    <Users size={15} color={colors.textSecondary} />
                    <Text
                      style={[
                        typography.body,
                        { flex: 1, color: colors.textPrimary },
                      ]}
                    >
                      All Contact Groups
                    </Text>
                    {!contactsFilters.groupId ? (
                      <Check size={16} color={colors.accentText} />
                    ) : null}
                  </Pressable>
                  {availableGroups.map(({ group, bookName }) => (
                    <Pressable
                      key={group.id}
                      testID={`unified-search-group-option-${group.id}`}
                      onPress={() => handleSelectGroupFilter(group.id)}
                      accessibilityRole="button"
                      style={[
                        styles.pickerOption,
                        { borderBottomColor: colors.borderHairline },
                      ]}
                    >
                      <Users size={15} color={colors.textSecondary} />
                      <View style={{ flex: 1 }}>
                        <Text style={[typography.body, { color: colors.textPrimary }]}>
                          {group.name}
                        </Text>
                        {!contactsFilters.addressBookId && bookName ? (
                          <Text style={[typography.caption, { color: colors.textMuted }]}>
                            {bookName}
                          </Text>
                        ) : null}
                      </View>
                      {contactsFilters.groupId === group.id ? (
                        <Check size={16} color={colors.accentText} />
                      ) : null}
                    </Pressable>
                  ))}
                </>
              )}
            </ScrollView>
          </View>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    minHeight: 0,
    minWidth: 0,
  },
  header: {
    borderBottomWidth: 1,
    paddingTop: 6,
    paddingBottom: 8,
    gap: 8,
  },
  searchBarRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  iconButton: {
    minWidth: designChromeMetrics.touchTargetMin,
    minHeight: designChromeMetrics.touchTargetMin,
    alignItems: 'center',
    justifyContent: 'center',
  },
  inputContainer: {
    flex: 1,
    minHeight: 40,
    borderWidth: 1,
    paddingHorizontal: 10,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  textInput: {
    flex: 1,
    minHeight: 38,
    paddingVertical: 6,
  },
  clearInputButton: {
    minWidth: 32,
    minHeight: 32,
    alignItems: 'center',
    justifyContent: 'center',
  },
  chipRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  chip: {
    minHeight: 34,
    paddingHorizontal: 14,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
  },
  filterChip: {
    minHeight: 32,
    paddingHorizontal: 11,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
  },
  body: {
    flex: 1,
    minHeight: 0,
    minWidth: 0,
  },
  listPane: {
    flex: 1,
    minHeight: 0,
    minWidth: 0,
  },
  listScroll: {
    flex: 1,
  },
  offlineBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderBottomWidth: 1,
  },
  recentHeaderBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingTop: 10,
    paddingBottom: 4,
  },
  clearRecentButton: {
    minHeight: 32,
    paddingHorizontal: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sectionBlock: {
    paddingTop: 6,
  },
  sectionLabel: {
    fontWeight: '600',
    paddingVertical: 6,
  },
  groupHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 6,
  },
  groupHeaderTitle: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  seeAllButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
    paddingHorizontal: 8,
    paddingVertical: 4,
    minHeight: 32,
  },
  recentRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    minHeight: 44,
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  recentItemText: {
    flex: 1,
    minWidth: 0,
  },
  resultRow: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 56,
    paddingVertical: 10,
    paddingHorizontal: 16,
    gap: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    position: 'relative',
  },
  colorBar: {
    position: 'absolute',
    left: 0,
    top: 4,
    bottom: 4,
    width: 3,
    borderRadius: 1.5,
  },
  resultRowBody: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  resultTopLine: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  unreadDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
  },
  metaIcons: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flexShrink: 0,
  },
  contactAvatar: {
    width: 34,
    height: 34,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  loadMoreButton: {
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  remoteFooter: {
    borderTopWidth: 1,
    marginTop: 8,
  },
  remoteButton: {
    minHeight: 44,
    paddingHorizontal: 14,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  centeredEmpty: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 32,
    gap: 8,
  },
  pickerBackdropWrap: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
  },
  pickerBackdrop: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
  },
  pickerSheet: {
    width: '100%',
    maxWidth: 380,
    maxHeight: '70%',
    borderWidth: 1,
    overflow: 'hidden',
  },
  pickerHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingLeft: 16,
    paddingRight: 8,
    minHeight: 48,
    borderBottomWidth: 1,
  },
  pickerList: {
    maxHeight: 360,
  },
  pickerOption: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    minHeight: 46,
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  swatchDot: {
    width: 12,
    height: 12,
    borderRadius: 6,
  },
});
