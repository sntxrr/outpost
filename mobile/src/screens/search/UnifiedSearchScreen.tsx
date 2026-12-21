import { isAPIError, type OutpostApiClient } from '@outpost/api-client';
import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import {
  AlertCircle,
  ArrowLeft,
  Building2,
  CalendarDays,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  CloudDownload,
  ContactRound,
  File,
  FileText,
  Folder,
  FolderOpen,
  Mail,
  NotebookPen,
  Paperclip,
  Repeat,
  Search,
  SquareCheckBig,
  Star,
  Users,
  WifiOff,
  X,
} from 'lucide-react-native';
import React, { Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  AppState,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  type ViewStyle,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { CalendarDatePickerModal } from '@/calendar-primitives/DateTimePickerModal';
import { useOptionalCoreRuntime, useOptionalMobileRuntime } from '@/core';
import { useResponsiveLayout } from '@/layout';
import { openInAppLink } from '@/navigation';
import {
  clearRecentActivity,
  listRecentOpenedItems,
  listRecentSearches,
  MAX_RECENT_OPENED_ITEMS,
  MAX_RECENT_SEARCHES,
  recordRecentOpenedItem,
  recordRecentSearch,
  searchOfflineUnified,
  type CacheStore,
  type RecentOpenedItemRecord,
  type RecentSearchRecord,
  type TaskSearchPriority,
} from '@/storage';
import {
  HairlineDivider,
  MODAL_SUPPORTED_ORIENTATIONS,
  PersonAvatar,
  shadowTokenToStyle,
  SingleLineSearchInput,
  TwoPaneLayout,
} from '@/surfaces';
import {
  chromeMetrics as designChromeMetrics,
  surfaceMetrics as allSurfaceMetrics,
  useTheme,
} from '@/theme';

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
// Leaf module with type-only imports, so it adds no import cycle to Unified Search.
import { formatDriveSize } from '../drive/drive-logic';
import {
  buildSenderPhotoBatchKey,
  EmailThreadView,
  formatEmailTimestamp,
  getSenderPhotoEntry,
  lookupSenderPhotosForTargets,
  resolveRowAvatar,
  senderPhotoEmailKey,
  type SenderPhotoTarget,
} from '../email';
import {
  buildDriveResultLink,
  buildNoteResultLink,
  DRIVE_TYPE_FILTER_OPTIONS,
  EMPTY_DRIVE_FILTERS,
  EMPTY_NOTES_FILTERS,
  filterOfflineDriveResults,
  normalizeOfflineDriveHit,
  normalizeOfflineNoteHit,
  normalizeOnlineDriveHit,
  normalizeOnlineNoteHit,
  NOTES_SORT_OPTIONS,
  buildOnlineDriveQuery,
  parseOfflineDriveQuery,
  parseOfflineNotesQuery,
  pickNoteTagChips,
  searchDriveOnline,
  searchNotesOnline,
  sortNoteResults,
  type DriveFilterState,
  type NotesFilterState,
  type UnifiedDriveResultItem,
  type UnifiedNoteResultItem,
} from './notes-drive-search';
import { fetchNoteTags, NOTES_QUERY_KEYS } from '../notes/notes-queries';
import {
  ALL_SCOPE_PREVIEW_LIMIT,
  buildCalendarEventOverlayTarget,
  buildFallbackOfflineCalendarDocument,
  buildFallbackOfflineTaskResource,
  buildOnlineMailQuery,
  buildOnlineTasksQuery,
  buildTaskOverlayTarget,
  CALENDAR_DATE_RANGE_OPTIONS,
  EMPTY_CALENDAR_FILTERS,
  EMPTY_CONTACTS_FILTERS,
  EMPTY_MAIL_FILTERS,
  EMPTY_TASKS_FILTERS,
  fetchSearchUserPreferencesOnline,
  formatCalendarSearchWhen,
  formatRemoteSearchSummary,
  formatTaskSearchDue,
  fromRecentSearchScope,
  FULL_SCOPE_PAGE_LIMIT,
  getTodayCivilDate,
  getViewerTimezone,
  hasBlockedTaskOperator,
  hasEffectiveSearchQuery,
  hydrateOnlineSearchHitsIntoCache,
  listCachedSearchCalendars,
  listCalendarsOnline,
  listTaskStagesOnline,
  normalizeOfflineCalendarHit,
  normalizeOfflineContactHit,
  normalizeOfflineMailHit,
  normalizeOfflineTaskHit,
  normalizeOnlineCalendarHit,
  normalizeOnlineContactHit,
  normalizeOnlineMailHit,
  normalizeOnlineTaskHit,
  parseOfflineMailQuery,
  parseOfflineTasksQuery,
  resolveCalendarDateRange,
  SEARCH_QUERY_KEYS,
  searchCalendarOnline,
  searchContactsOnline,
  searchMailOnline,
  searchMailRemoteOnline,
  searchOnlineUnified,
  searchTasksOnline,
  splitHighlightedText,
  TASKS_FILTER_CHIPS,
  toggleTasksFilter,
  toRecentSearchScope,
  UNIFIED_SEARCH_SCOPE_LABELS,
  UNIFIED_SEARCH_SCOPES,
  type CalendarFilterState,
  type ContactsFilterState,
  type HighlightedText,
  type MailFilterState,
  type MailRemoteSearchResult,
  type SearchCalendarResource,
  type SearchSenderPhotosRecord,
  type SearchTaskStageResource,
  type SearchUserPreferences,
  type TasksFilterState,
  type UnifiedCalendarResultItem,
  type UnifiedContactResultItem,
  type UnifiedMailResultItem,
  type UnifiedSearchScope,
  type UnifiedTaskResultItem,
} from './search-query';

// Lazy-loaded tablet detail panes: keeps app/(tabs)/_layout.tsx cold startup
// transitively free of TaskDetailPane, CalendarEventDetailPane, and CodeMirror/Markdown!
const LazyCalendarEventDetailPane = React.lazy(async () => {
  try {
    const mod = await import('../calendar/CalendarEventDetailPane');
    return { default: mod.CalendarEventDetailPane };
  } catch {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('../calendar/CalendarEventDetailPane') as typeof import('../calendar/CalendarEventDetailPane');
    return { default: mod.CalendarEventDetailPane };
  }
});

const LazyTaskDetailPane = React.lazy(async () => {
  try {
    const mod = await import('../tasks/TaskDetailPane');
    return { default: mod.TaskDetailPane };
  } catch {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('../tasks/TaskDetailPane') as typeof import('../tasks/TaskDetailPane');
    return { default: mod.TaskDetailPane };
  }
});

const DEFAULT_SEARCH_DEBOUNCE_MS = 180;
const EMPTY_ACCOUNTS: readonly MailAccountResource[] = [];
const EMPTY_ADDRESS_BOOKS: readonly AddressBook[] = [];
const EMPTY_GROUPS_BY_BOOK: Readonly<Record<string, readonly GroupSummary[]>> = {};
const EMPTY_CALENDARS: readonly SearchCalendarResource[] = [];
const EMPTY_STAGES: readonly SearchTaskStageResource[] = [];
const EMPTY_MAIL_HITS: readonly UnifiedMailResultItem[] = [];
const EMPTY_CONTACT_HITS: readonly UnifiedContactResultItem[] = [];
const EMPTY_CALENDAR_HITS: readonly UnifiedCalendarResultItem[] = [];
const EMPTY_TASK_HITS: readonly UnifiedTaskResultItem[] = [];
const EMPTY_NOTE_HITS: readonly UnifiedNoteResultItem[] = [];
const EMPTY_DRIVE_HITS: readonly UnifiedDriveResultItem[] = [];
/** Offline Drive type chips filter after FTS5, so fetch a wider window before trimming. */
const OFFLINE_DRIVE_TYPE_OVERFETCH = 4;
const EMPTY_RECENT_SEARCHES: readonly RecentSearchRecord[] = [];
const EMPTY_RECENT_OPENED: readonly RecentOpenedItemRecord[] = [];
// Defined locally (not re-exported from `../email`) so loading this module never reads a
// binding from the Email barrel while the `email` <-> `search` <-> `tags` <-> `tasks` import
// cycle is still mid-evaluation.
const EMPTY_PHOTO_RECORD: SearchSenderPhotosRecord = Object.freeze({});

interface ExtraPageState<T> {
  readonly key: string;
  readonly items: readonly T[];
  readonly cursor: string | null;
  readonly hasMore: boolean;
}

function mergeExtraPages<T>(
  base: readonly T[],
  extra: readonly T[] | undefined,
  keyOf: (item: T) => string,
): readonly T[] {
  if (!extra || extra.length === 0) {
    return base;
  }
  const seen = new Set(base.map(keyOf));
  const merged = [...base];
  for (const item of extra) {
    const k = keyOf(item);
    if (!seen.has(k)) {
      seen.add(k);
      merged.push(item);
    }
  }
  return merged;
}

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
    }
  | {
      readonly kind: 'calendar';
      readonly item: UnifiedCalendarResultItem;
    }
  | {
      readonly kind: 'task';
      readonly item: UnifiedTaskResultItem;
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
  readonly calendars?: readonly SearchCalendarResource[];
  readonly taskStages?: readonly SearchTaskStageResource[];
  readonly timezone?: string;
  /** Optional reference civil date (`YYYY-MM-DD`) for deterministic date-range evaluation in tests. */
  readonly today?: string;
  /** Optional explicit Instance URL / auth / fetch overrides forwarded to `PersonAvatar`. */
  readonly instanceUrl?: string | null;
  readonly getAccessToken?: () => Promise<string | null>;
  readonly fetchImpl?: typeof fetch;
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

function metadataString(
  metadata: Readonly<Record<string, unknown>> | null,
  key: string,
): string {
  const val = metadata?.[key];
  return typeof val === 'string' ? val : '';
}

function metadataBoolean(
  metadata: Readonly<Record<string, unknown>> | null,
  key: string,
): boolean {
  return metadata?.[key] === true;
}

function metadataStringArray(
  metadata: Readonly<Record<string, unknown>> | null,
  key: string,
): readonly string[] {
  const val = metadata?.[key];
  if (!Array.isArray(val)) {
    return [];
  }
  return val.filter((entry): entry is string => typeof entry === 'string');
}

function resolveContactPhotoFromRecord(
  emails: readonly string[],
  contactId: string,
  photos: SearchSenderPhotosRecord,
): string | null {
  if (emails.length === 0) {
    return null;
  }
  let fallbackUrl: string | null = null;
  for (const email of emails) {
    const match = getSenderPhotoEntry(photos, senderPhotoEmailKey(email));
    if (match?.source === 'contact' && match.photo_url) {
      if (match.contact_id && match.contact_id === contactId) {
        return match.photo_url;
      }
      if (!fallbackUrl) {
        fallbackUrl = match.photo_url;
      }
    }
  }
  return fallbackUrl;
}

function priorityBadgeLabel(priority: TaskSearchPriority): string | null {
  if (priority === 'high') {
    return 'High';
  }
  if (priority === 'medium') {
    return 'Medium';
  }
  if (priority === 'low') {
    return 'Low';
  }
  return null;
}

function LazyDetailFallback() {
  const { theme } = useTheme();
  return (
    <View testID="unified-search-lazy-detail-fallback" style={styles.centeredEmpty}>
      <ActivityIndicator size="small" color={theme.colors.accent} />
    </View>
  );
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
  calendars: explicitCalendars,
  taskStages: explicitTaskStages,
  timezone: explicitTimezone,
  today: explicitToday,
  instanceUrl: explicitInstanceUrl,
  getAccessToken,
  fetchImpl,
  debounceMs = DEFAULT_SEARCH_DEBOUNCE_MS,
  detailOpenRef,
}: UnifiedSearchScreenProps) {
  const coreRuntime = useOptionalCoreRuntime();
  const mobileRuntime = useOptionalMobileRuntime();
  const layout = useResponsiveLayout();
  const insets = useSafeAreaInsets();
  const queryClient = useQueryClient();
  const { theme, surface, colorScheme } = useTheme();
  const { colors, radii, shadows, spacing, typography, chromeMetrics } = theme;
  const isDark = colorScheme === 'dark';

  // Honor all 3 tablet Surface styles (`inset`, `hybrid`, `flat`) on tablets,
  // and always enforce the single Phone look on phones (upright & sideways).
  const isTabletInset = !layout.isPhone && surface === 'inset';
  const isTabletHybrid = !layout.isPhone && surface === 'hybrid';
  const isTabletFlat = !layout.isPhone && surface === 'flat';
  const activeSurfaceMetrics = layout.isPhone
    ? allSurfaceMetrics.phone
    : allSurfaceMetrics[surface];
  const chipCornerRadius = isTabletFlat ? radii.xs : radii.pill;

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
  const resolvedInstanceUrl =
    explicitInstanceUrl !== undefined
      ? explicitInstanceUrl
      : coreRuntime?.authSession.state.status === 'signed_in'
        ? coreRuntime.authSession.state.instanceUrl
        : null;

  const [nowInstant, setNowInstant] = useState<Date>(() => new Date());
  useEffect(() => {
    if (explicitToday) {
      return;
    }
    const sub = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') {
        setNowInstant(new Date());
      }
    });
    return () => {
      sub.remove();
    };
  }, [explicitToday]);

  const cachedPreferences =
    queryClient.getQueryData<SearchUserPreferences>(['calendar', 'preferences']) ??
    queryClient.getQueryData<SearchUserPreferences>(['tasks', 'preferences']);

  const fetchedPreferencesQuery = useQuery({
    queryKey: SEARCH_QUERY_KEYS.preferences(),
    enabled: !isOffline && Boolean(apiClient),
    staleTime: 60_000,
    initialData: cachedPreferences,
    queryFn: ({ signal }) => fetchSearchUserPreferencesOnline(apiClient!, signal),
  });
  const userPreferences = fetchedPreferencesQuery.data ?? cachedPreferences;

  const timezone = useMemo(
    () =>
      explicitTimezone?.trim() ||
      userPreferences?.calendar_timezone?.trim() ||
      getViewerTimezone(),
    [explicitTimezone, userPreferences?.calendar_timezone],
  );
  const weekStart: 'sunday' | 'monday' =
    userPreferences?.calendar_week_start === 'monday' ? 'monday' : 'sunday';
  const todayYmd = useMemo(
    () => explicitToday || getTodayCivilDate(timezone, nowInstant),
    [explicitToday, nowInstant, timezone],
  );

  const [scope, setScope] = useState<UnifiedSearchScope>(initialScope);
  const [query, setQuery] = useState<string>(initialQuery);
  const [debouncedQuery, setDebouncedQuery] = useState<string>(initialQuery);
  const [mailFilters, setMailFilters] = useState<MailFilterState>(EMPTY_MAIL_FILTERS);
  const [contactsFilters, setContactsFilters] =
    useState<ContactsFilterState>(EMPTY_CONTACTS_FILTERS);
  const [calendarFilters, setCalendarFilters] =
    useState<CalendarFilterState>(EMPTY_CALENDAR_FILTERS);
  const [tasksFilters, setTasksFilters] = useState<TasksFilterState>(EMPTY_TASKS_FILTERS);
  const [notesFilters, setNotesFilters] = useState<NotesFilterState>(EMPTY_NOTES_FILTERS);
  const [driveFilters, setDriveFilters] = useState<DriveFilterState>(EMPTY_DRIVE_FILTERS);

  const [pickerModal, setPickerModal] = useState<'book' | 'group' | 'calendar' | null>(null);
  const [customDatePickerTarget, setCustomDatePickerTarget] = useState<'start' | 'end' | null>(
    null,
  );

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
  const [loadMoreMailError, setLoadMoreMailError] = useState<{
    readonly key: string;
    readonly message: string;
  } | null>(null);

  const [extraContactsState, setExtraContactsState] = useState<{
    readonly key: string;
    readonly items: readonly UnifiedContactResultItem[];
    readonly cursor: string | null;
    readonly hasMore: boolean;
  } | null>(null);
  const [loadingMoreContacts, setLoadingMoreContacts] = useState(false);
  const [loadMoreContactsError, setLoadMoreContactsError] = useState<{
    readonly key: string;
    readonly message: string;
  } | null>(null);

  const [extraCalendarState, setExtraCalendarState] = useState<{
    readonly key: string;
    readonly items: readonly UnifiedCalendarResultItem[];
    readonly cursor: string | null;
    readonly hasMore: boolean;
    readonly incomplete?: boolean;
  } | null>(null);
  const [loadingMoreCalendar, setLoadingMoreCalendar] = useState(false);
  const [loadMoreCalendarError, setLoadMoreCalendarError] = useState<{
    readonly key: string;
    readonly message: string;
  } | null>(null);

  const [extraTasksState, setExtraTasksState] = useState<{
    readonly key: string;
    readonly items: readonly UnifiedTaskResultItem[];
    readonly cursor: string | null;
    readonly hasMore: boolean;
  } | null>(null);
  const [loadingMoreTasks, setLoadingMoreTasks] = useState(false);
  const [loadMoreTasksError, setLoadMoreTasksError] = useState<{
    readonly key: string;
    readonly message: string;
  } | null>(null);

  const [extraNotesState, setExtraNotesState] =
    useState<ExtraPageState<UnifiedNoteResultItem> | null>(null);
  const [loadingMoreNotes, setLoadingMoreNotes] = useState(false);
  const [loadMoreNotesError, setLoadMoreNotesError] = useState<{
    readonly key: string;
    readonly message: string;
  } | null>(null);

  const [extraDriveState, setExtraDriveState] =
    useState<ExtraPageState<UnifiedDriveResultItem> | null>(null);
  const [loadingMoreDrive, setLoadingMoreDrive] = useState(false);
  const [loadMoreDriveError, setLoadMoreDriveError] = useState<{
    readonly key: string;
    readonly message: string;
  } | null>(null);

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
  const resolvedCalendarRange = useMemo(
    () => resolveCalendarDateRange(calendarFilters, todayYmd),
    [calendarFilters, todayYmd],
  );
  const isQueryActive = hasEffectiveSearchQuery(
    settledQuery,
    scope,
    mailFilters,
    calendarFilters,
    tasksFilters,
    todayYmd,
    { notes: notesFilters, drive: driveFilters },
  );

  // Fetch metadata for account color bars, Contacts Address Book/Group pickers, Calendar picker, and Task Stages.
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

  const cachedQueryCalendars = queryClient.getQueryData<readonly SearchCalendarResource[]>([
    'calendar',
    'calendars',
  ]);
  const fetchedCalendarsQuery = useQuery({
    queryKey: SEARCH_QUERY_KEYS.calendars(),
    enabled: explicitCalendars === undefined && !isOffline && Boolean(apiClient),
    staleTime: 60_000,
    queryFn: ({ signal }) => listCalendarsOnline(apiClient!, signal),
  });
  const cachedDbCalendarsQuery = useQuery({
    queryKey: SEARCH_QUERY_KEYS.cachedCalendars(cacheStore?.dbPath ?? 'none'),
    // A local SQLite read: it must run while TanStack thinks the device is offline.
    networkMode: 'always',
    enabled:
      explicitCalendars === undefined &&
      Boolean(cacheStore) &&
      (isOffline || !apiClient || fetchedCalendarsQuery.isError),
    queryFn: () => listCachedSearchCalendars(cacheStore!),
  });
  const calendars = useMemo(() => {
    if (explicitCalendars !== undefined) {
      return explicitCalendars;
    }
    if (fetchedCalendarsQuery.data && fetchedCalendarsQuery.data.length > 0) {
      return fetchedCalendarsQuery.data;
    }
    if (cachedQueryCalendars && cachedQueryCalendars.length > 0) {
      return cachedQueryCalendars;
    }
    return cachedDbCalendarsQuery.data ?? EMPTY_CALENDARS;
  }, [
    cachedDbCalendarsQuery.data,
    cachedQueryCalendars,
    explicitCalendars,
    fetchedCalendarsQuery.data,
  ]);

  const fetchedStagesQuery = useQuery({
    queryKey: SEARCH_QUERY_KEYS.taskStages(),
    enabled: explicitTaskStages === undefined && !isOffline && Boolean(apiClient),
    staleTime: 60_000,
    queryFn: ({ signal }) => listTaskStagesOnline(apiClient!, signal),
  });
  const taskStages = explicitTaskStages ?? fetchedStagesQuery.data ?? EMPTY_STAGES;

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

  const calendarById = useMemo(() => {
    const map = new Map<string, SearchCalendarResource>();
    for (const cal of calendars) {
      map.set(cal.id, cal);
    }
    return map;
  }, [calendars]);

  const calendarNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const cal of calendars) {
      map.set(cal.id, cal.name);
    }
    return map;
  }, [calendars]);

  const availableGroups = useMemo(() => {
    const list: {
      readonly bookId: string;
      readonly bookName: string;
      readonly group: GroupSummary;
    }[] = [];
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
  const selectedCalendar = calendarFilters.calendarId
    ? calendarById.get(calendarFilters.calendarId) ?? null
    : null;

  // Load recent searches (up to 6) + recently opened items (up to 15) from cache.db.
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
      return { searches, opened: items };
    },
    // Local SQLite read: never paused by `onlineManager` going offline.
    networkMode: 'always',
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
  const effectiveCalendarQuery = settledQuery.trim();
  const effectiveTasksQuery = useMemo(
    () =>
      scope === 'tasks'
        ? buildOnlineTasksQuery(settledQuery, tasksFilters)
        : settledQuery.trim(),
    [scope, settledQuery, tasksFilters],
  );

  const mailResetKey = `${scope}|${effectiveMailQuery}|${isOffline ? 'off' : 'on'}`;
  const contactsResetKey = `${scope}|${effectiveContactsQuery}|${contactsFilters.addressBookId ?? ''}|${contactsFilters.groupId ?? ''}|${isOffline ? 'off' : 'on'}`;
  const calendarResetKey = `${scope}|${effectiveCalendarQuery}|${calendarFilters.calendarId ?? ''}|${resolvedCalendarRange.range?.start ?? ''}|${resolvedCalendarRange.range?.end ?? ''}|${isOffline ? 'off' : 'on'}`;
  const tasksResetKey = `${scope}|${effectiveTasksQuery}|${isOffline ? 'off' : 'on'}`;
  const effectiveNotesQuery = settledQuery.trim();
  const effectiveDriveQuery = buildOnlineDriveQuery(
    settledQuery,
    scope === 'drive' ? driveFilters : EMPTY_DRIVE_FILTERS,
  );
  const notesResetKey = `${scope}|${effectiveNotesQuery}|${notesFilters.tag ?? ''}|${notesFilters.sort}|${isOffline ? 'off' : 'on'}`;
  const driveResetKey = `${scope}|${effectiveDriveQuery}|${driveFilters.type ?? ''}|${isOffline ? 'off' : 'on'}`;

  // Online parallel search across enabled App endpoints via Promise.allSettled.
  const onlineUnifiedEnabled = !isOffline && Boolean(apiClient) && isQueryActive;
  const onlineUnifiedQuery = useQuery({
    queryKey: [
      'unified-search',
      'online',
      scope,
      settledQuery,
      timezone,
      todayYmd,
      mailFilters.unread,
      mailFilters.starred,
      mailFilters.hasAttachment,
      contactsFilters.addressBookId,
      contactsFilters.groupId,
      calendarFilters.calendarId,
      calendarFilters.dateRange,
      calendarFilters.customStart,
      calendarFilters.customEnd,
      tasksFilters.dueToday,
      tasksFilters.overdue,
      tasksFilters.highPriority,
      tasksFilters.open,
      tasksFilters.done,
      tasksFilters.blocked,
      tasksFilters.recurring,
      tasksFilters.archive,
      tasksFilters.trash,
      notesFilters.tag,
      notesFilters.sort,
      driveFilters.type,
      driveFilters.starred,
    ] as const,
    enabled: onlineUnifiedEnabled,
    queryFn: async ({ signal }) => {
      const result = await searchOnlineUnified(
        apiClient!,
        {
          scope,
          rawQuery: settledQuery,
          timezone,
          today: todayYmd,
          mailFilters,
          contactsFilters,
          calendarFilters,
          tasksFilters,
          notesFilters,
          driveFilters,
        },
        signal,
      );
      if (cacheStore && (result.calendar.items.length > 0 || result.tasks.items.length > 0)) {
        void hydrateOnlineSearchHitsIntoCache(cacheStore, {
          calendarHits: result.calendar.items,
          taskHits: result.tasks.items,
        }).catch(() => undefined);
      }
      return result;
    },
  });

  // Offline FTS5 search against cache.db v4 (supporting chip-only filter searches!).
  const offlineSearchQuery = useQuery({
    queryKey: [
      'unified-search',
      'offline',
      cacheStore?.dbPath ?? 'none',
      scope,
      settledQuery,
      todayYmd,
      timezone,
      mailFilters.unread,
      mailFilters.starred,
      mailFilters.hasAttachment,
      contactsFilters.addressBookId,
      contactsFilters.groupId,
      calendarFilters.calendarId,
      calendarFilters.dateRange,
      calendarFilters.customStart,
      calendarFilters.customEnd,
      tasksFilters.dueToday,
      tasksFilters.overdue,
      tasksFilters.highPriority,
      tasksFilters.open,
      tasksFilters.done,
      tasksFilters.blocked,
      tasksFilters.recurring,
      tasksFilters.archive,
      tasksFilters.trash,
      notesFilters.tag,
      notesFilters.sort,
      driveFilters.type,
      driveFilters.starred,
    ] as const,
    enabled: isOffline && Boolean(cacheStore) && isQueryActive,
    // This reads the on-device cache.db. The runtime flips TanStack's `onlineManager`
    // offline whenever the Instance is unreachable, and the default `networkMode: 'online'`
    // would then pause this query forever, so offline search would never run.
    networkMode: 'always',
    queryFn: async () => {
      if (!cacheStore) {
        return {
          mail: EMPTY_MAIL_HITS,
          contacts: EMPTY_CONTACT_HITS,
          calendar: EMPTY_CALENDAR_HITS,
          tasks: EMPTY_TASK_HITS,
          notes: EMPTY_NOTE_HITS,
          drive: EMPTY_DRIVE_HITS,
        };
      }
      const limit = scope === 'all' ? ALL_SCOPE_PREVIEW_LIMIT : FULL_SCOPE_PAGE_LIMIT;
      const mailParsed = parseOfflineMailQuery(
        settledQuery,
        scope === 'email' ? mailFilters : EMPTY_MAIL_FILTERS,
      );
      const tasksParsed = parseOfflineTasksQuery(
        settledQuery,
        scope === 'tasks' ? tasksFilters : EMPTY_TASKS_FILTERS,
      );
      const calRange =
        scope === 'calendar' ? resolvedCalendarRange.range : null;
      const calId = scope === 'calendar' ? calendarFilters.calendarId : null;

      // Run unified offline search across cache.db v3 FTS5
      const rawMailQuery = mailParsed.textQuery || mailParsed.fromFilter || '';
      const rawOfflineScope = toRecentSearchScope(scope);

      // When in `all` scope, mail/tasks/calendar/contacts each use their own parsed query text
      // cleanly; we dispatch through `searchOfflineUnified` per scope or unified when text matches.
      const unifiedScope = rawOfflineScope;
      const offlineNotesFilters = scope === 'notes' ? notesFilters : EMPTY_NOTES_FILTERS;
      const offlineDriveFilters = scope === 'drive' ? driveFilters : EMPTY_DRIVE_FILTERS;
      const driveTypeFilter = offlineDriveFilters.type;
      // Typed operators work offline too, like the server reads them online.
      const offlineNotesQuery = parseOfflineNotesQuery(settledQuery);
      const offlineNoteTag = offlineNotesFilters.tag ?? offlineNotesQuery.tag;
      const offlineDriveQuery = parseOfflineDriveQuery(settledQuery);

      const [mailRes, contactsRes, calendarRes, tasksRes, notesRes, driveRes] = await Promise.all([
        unifiedScope === 'all' || unifiedScope === 'mail'
          ? searchOfflineUnified(cacheStore, rawMailQuery, {
              scope: 'mail',
              mailLimit: limit,
              mail: {
                unreadOnly: mailParsed.unreadOnly,
                starredOnly: mailParsed.starredOnly,
                hasAttachmentsOnly: mailParsed.hasAttachmentsOnly,
              },
            }).then((r) => r.mail)
          : Promise.resolve([]),
        unifiedScope === 'all' || unifiedScope === 'contacts'
          ? searchOfflineUnified(cacheStore, effectiveContactsQuery, {
              scope: 'contacts',
              contactsLimit: limit,
              contacts: {
                addressBookId:
                  scope === 'contacts'
                    ? (contactsFilters.addressBookId ?? undefined)
                    : undefined,
                groupId:
                  scope === 'contacts' ? (contactsFilters.groupId ?? undefined) : undefined,
              },
            }).then((r) => r.contacts)
          : Promise.resolve([]),
        (unifiedScope === 'all' || unifiedScope === 'calendar') &&
        !(scope === 'calendar' && resolvedCalendarRange.error)
          ? searchOfflineUnified(cacheStore, effectiveCalendarQuery, {
              scope: 'calendar',
              calendarLimit: limit,
              calendar: {
                calendarId: calId ?? undefined,
                start: calRange?.start,
                end: calRange?.end,
                timezone,
              },
            }).then((r) => r.calendar)
          : Promise.resolve([]),
        unifiedScope === 'all' || unifiedScope === 'tasks'
          ? searchOfflineUnified(cacheStore, tasksParsed.textQuery, {
              scope: 'tasks',
              tasksLimit: limit,
              tasks: {
                today: todayYmd,
                timezone,
                dueToday: tasksParsed.dueToday,
                overdue: tasksParsed.overdue,
                highPriority:
                  tasksParsed.highPriority &&
                  (tasksParsed.priority === undefined || tasksParsed.priority === 'high'),
                priority: tasksParsed.priority,
                openOnly: tasksParsed.openOnly,
                doneOnly: tasksParsed.doneOnly,
                blockedOnly: tasksParsed.blockedOnly,
                recurringOnly: tasksParsed.recurringOnly,
                inArchive: tasksParsed.inArchive,
                inTrash: tasksParsed.inTrash,
                tag: tasksParsed.tags[0],
              },
            }).then((r) => r.tasks)
          : Promise.resolve([]),
        unifiedScope === 'all' || unifiedScope === 'notes'
          ? searchOfflineUnified(cacheStore, offlineNotesQuery.text, {
              scope: 'notes',
              notesLimit: limit,
              notes: offlineNoteTag ? { tag: offlineNoteTag } : undefined,
            }).then((r) => r.notes)
          : Promise.resolve([]),
        unifiedScope === 'all' || unifiedScope === 'drive'
          ? searchOfflineUnified(cacheStore, offlineDriveQuery.text, {
              scope: 'drive',
              // Folders have their own `kind`; other file types are matched after FTS5.
              driveLimit:
                driveTypeFilter && driveTypeFilter !== 'folder'
                  ? limit * OFFLINE_DRIVE_TYPE_OVERFETCH
                  : limit,
              drive: {
                ...(offlineDriveFilters.starred || offlineDriveQuery.starred ? { starredOnly: true } : {}),
                ...(driveTypeFilter === 'folder' ? { kind: 'folder' as const } : {}),
                ...(driveTypeFilter && driveTypeFilter !== 'folder' ? { kind: 'file' as const } : {}),
              },
            }).then((r) => r.drive)
          : Promise.resolve([]),
      ]);

      const filteredMail = mailParsed.fromFilter
        ? mailRes.filter((hit) => {
            const needle = mailParsed.fromFilter!.toLowerCase();
            return (
              hit.senderAddress.toLowerCase().includes(needle) ||
              hit.senderName.toLowerCase().includes(needle)
            );
          })
        : mailRes;

      // Apply any additional `#tag` AND filters beyond the primary SQL tag predicate
      const extraTags = tasksParsed.tags.slice(1);
      const filteredTasks =
        extraTags.length > 0
          ? tasksRes.filter((hit) =>
              extraTags.every((requiredTag) =>
                hit.tags.some(
                  (t) => t === requiredTag || t.startsWith(`${requiredTag}/`),
                ),
              ),
            )
          : tasksRes;

      return {
        mail: filteredMail.map(normalizeOfflineMailHit),
        contacts: contactsRes.map((hit) => normalizeOfflineContactHit(hit, bookNameById)),
        calendar: calendarRes.map((hit) =>
          normalizeOfflineCalendarHit(hit, calendarNameById),
        ),
        tasks: filteredTasks.map(normalizeOfflineTaskHit),
        notes: sortNoteResults(notesRes.map(normalizeOfflineNoteHit), offlineNotesFilters.sort),
        drive: filterOfflineDriveResults(
          driveRes.map(normalizeOfflineDriveHit),
          offlineDriveFilters,
        ).slice(0, limit),
      };
    },
  });

  const offlineMailHits = offlineSearchQuery.data?.mail ?? EMPTY_MAIL_HITS;
  const offlineContactHits = offlineSearchQuery.data?.contacts ?? EMPTY_CONTACT_HITS;
  const offlineCalendarHits = offlineSearchQuery.data?.calendar ?? EMPTY_CALENDAR_HITS;
  const offlineTaskHits = offlineSearchQuery.data?.tasks ?? EMPTY_TASK_HITS;
  const offlineNoteHits = offlineSearchQuery.data?.notes ?? EMPTY_NOTE_HITS;
  const offlineDriveHits = offlineSearchQuery.data?.drive ?? EMPTY_DRIVE_HITS;
  const offlineLoading = isOffline && offlineSearchQuery.isLoading;
  const offlineSearchError =
    isOffline && isQueryActive && offlineSearchQuery.isError
      ? 'Could not search this device. Try again.'
      : null;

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
        void onlineUnifiedQuery.refetch();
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
  const activeExtraCalendar =
    extraCalendarState && extraCalendarState.key === calendarResetKey
      ? extraCalendarState
      : null;
  const activeExtraTasks =
    extraTasksState && extraTasksState.key === tasksResetKey ? extraTasksState : null;

  // Merge initial + paginated online hits, or use offline FTS5 hits.
  const mailItems = useMemo<readonly UnifiedMailResultItem[]>(() => {
    if (isOffline) {
      return offlineMailHits;
    }
    const base = onlineUnifiedQuery.data?.mail.items ?? EMPTY_MAIL_HITS;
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
  }, [activeExtraMail, isOffline, offlineMailHits, onlineUnifiedQuery.data?.mail.items]);

  const contactItems = useMemo<readonly UnifiedContactResultItem[]>(() => {
    if (isOffline) {
      return offlineContactHits;
    }
    const base = onlineUnifiedQuery.data?.contacts.items ?? EMPTY_CONTACT_HITS;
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
  }, [
    activeExtraContacts,
    isOffline,
    offlineContactHits,
    onlineUnifiedQuery.data?.contacts.items,
  ]);

  const calendarItems = useMemo<readonly UnifiedCalendarResultItem[]>(() => {
    if (isOffline) {
      return offlineCalendarHits;
    }
    const base = onlineUnifiedQuery.data?.calendar.items ?? EMPTY_CALENDAR_HITS;
    const extraPages = activeExtraCalendar?.items ?? EMPTY_CALENDAR_HITS;
    if (extraPages.length === 0) {
      return base;
    }
    const keyOf = (e: UnifiedCalendarResultItem) => `${e.eventId}:${e.recurrenceId}`;
    const seen = new Set(base.map(keyOf));
    const merged = [...base];
    for (const extra of extraPages) {
      const k = keyOf(extra);
      if (!seen.has(k)) {
        seen.add(k);
        merged.push(extra);
      }
    }
    return merged;
  }, [
    activeExtraCalendar,
    isOffline,
    offlineCalendarHits,
    onlineUnifiedQuery.data?.calendar.items,
  ]);

  const taskItems = useMemo<readonly UnifiedTaskResultItem[]>(() => {
    if (isOffline) {
      return offlineTaskHits;
    }
    const base = onlineUnifiedQuery.data?.tasks.items ?? EMPTY_TASK_HITS;
    const extraPages = activeExtraTasks?.items ?? EMPTY_TASK_HITS;
    if (extraPages.length === 0) {
      return base;
    }
    const seen = new Set(base.map((t) => t.taskId));
    const merged = [...base];
    for (const extra of extraPages) {
      if (!seen.has(extra.taskId)) {
        seen.add(extra.taskId);
        merged.push(extra);
      }
    }
    return merged;
  }, [activeExtraTasks, isOffline, offlineTaskHits, onlineUnifiedQuery.data?.tasks.items]);

  const activeExtraNotes =
    extraNotesState && extraNotesState.key === notesResetKey ? extraNotesState : null;
  const activeExtraDrive =
    extraDriveState && extraDriveState.key === driveResetKey ? extraDriveState : null;

  const onlineNoteHits = onlineUnifiedQuery.data?.notes.items;
  const onlineDriveHits = onlineUnifiedQuery.data?.drive.items;

  const noteItems = useMemo<readonly UnifiedNoteResultItem[]>(
    () =>
      isOffline
        ? offlineNoteHits
        : mergeExtraPages(
            onlineNoteHits ?? EMPTY_NOTE_HITS,
            activeExtraNotes?.items,
            (n) => n.noteId,
          ),
    [activeExtraNotes, isOffline, offlineNoteHits, onlineNoteHits],
  );

  const driveItems = useMemo<readonly UnifiedDriveResultItem[]>(
    () =>
      isOffline
        ? offlineDriveHits
        : mergeExtraPages(
            onlineDriveHits ?? EMPTY_DRIVE_HITS,
            activeExtraDrive?.items,
            (d) => d.itemId,
          ),
    [activeExtraDrive, isOffline, offlineDriveHits, onlineDriveHits],
  );

  // The Workspace's tags (same query as the Notes screen), so the Notes scope
  // offers tag chips before anything is typed.
  const noteTagsQuery = useQuery({
    queryKey: NOTES_QUERY_KEYS.tags,
    enabled: scope === 'notes' && Boolean(apiClient) && !isOffline,
    queryFn: ({ signal }) => fetchNoteTags(apiClient!, signal),
  });
  const workspaceNoteTags = noteTagsQuery.data;
  const noteTagChips = useMemo(
    () =>
      pickNoteTagChips(
        noteItems,
        (workspaceNoteTags ?? []).map((t) => t.tag),
        notesFilters.tag,
      ),
    [noteItems, workspaceNoteTags, notesFilters.tag],
  );

  const onlineErrors = onlineUnifiedQuery.data?.errors;

  // Batch-resolve Contact photos & verified BIMI logos for visible Email & Contacts search rows
  // via chunked `/api/v1/mail/sender-photos` with `placeholderData: keepPreviousData`.
  const senderPhotoTargets = useMemo<readonly SenderPhotoTarget[]>(() => {
    const targets: SenderPhotoTarget[] = [];
    const visibleMail =
      scope === 'all' ? mailItems.slice(0, ALL_SCOPE_PREVIEW_LIMIT) : mailItems;
    const visibleContacts =
      scope === 'all' ? contactItems.slice(0, ALL_SCOPE_PREVIEW_LIMIT) : contactItems;
    if (scope === 'all' || scope === 'email') {
      for (const item of visibleMail) {
        targets.push({ email: item.senderAddress, messageId: item.messageId });
      }
    }
    if (scope === 'all' || scope === 'contacts') {
      for (const item of visibleContacts) {
        for (const email of item.emails) {
          targets.push({ email });
        }
      }
    }
    return targets;
  }, [contactItems, mailItems, scope]);

  const senderPhotoBatchKey = useMemo(
    () => buildSenderPhotoBatchKey(senderPhotoTargets),
    [senderPhotoTargets],
  );

  const senderPhotosQuery = useQuery<SearchSenderPhotosRecord>({
    queryKey: SEARCH_QUERY_KEYS.senderPhotos(senderPhotoBatchKey),
    enabled: !isOffline && Boolean(apiClient) && senderPhotoBatchKey.length > 0,
    staleTime: 30_000,
    placeholderData: keepPreviousData,
    queryFn: ({ signal }) =>
      lookupSenderPhotosForTargets(apiClient!, senderPhotoTargets, signal),
  });
  const senderPhotosRecord = senderPhotosQuery.data ?? EMPTY_PHOTO_RECORD;

  const mailNextCursor = activeExtraMail
    ? activeExtraMail.cursor
    : (onlineUnifiedQuery.data?.mail.nextCursor ?? null);
  const mailHasMore =
    !isOffline &&
    scope === 'email' &&
    Boolean(
      (activeExtraMail ? activeExtraMail.hasMore : onlineUnifiedQuery.data?.mail.hasMore) &&
        mailNextCursor,
    );

  const contactsNextCursor = activeExtraContacts
    ? activeExtraContacts.cursor
    : (onlineUnifiedQuery.data?.contacts.nextCursor ?? null);
  const contactsHasMore =
    !isOffline &&
    scope === 'contacts' &&
    Boolean(
      (activeExtraContacts
        ? activeExtraContacts.hasMore
        : onlineUnifiedQuery.data?.contacts.hasMore) && contactsNextCursor,
    );

  const calendarNextCursor = activeExtraCalendar
    ? activeExtraCalendar.cursor
    : (onlineUnifiedQuery.data?.calendar.nextCursor ?? null);
  const calendarHasMore =
    !isOffline &&
    scope === 'calendar' &&
    Boolean(
      (activeExtraCalendar
        ? activeExtraCalendar.hasMore
        : onlineUnifiedQuery.data?.calendar.hasMore) && calendarNextCursor,
    );

  const tasksNextCursor = activeExtraTasks
    ? activeExtraTasks.cursor
    : (onlineUnifiedQuery.data?.tasks.nextCursor ?? null);
  const tasksHasMore =
    !isOffline &&
    scope === 'tasks' &&
    Boolean(
      (activeExtraTasks ? activeExtraTasks.hasMore : onlineUnifiedQuery.data?.tasks.hasMore) &&
        tasksNextCursor,
    );

  const notesNextCursor = activeExtraNotes
    ? activeExtraNotes.cursor
    : (onlineUnifiedQuery.data?.notes.nextCursor ?? null);
  const notesHasMore =
    !isOffline &&
    scope === 'notes' &&
    Boolean(
      (activeExtraNotes ? activeExtraNotes.hasMore : onlineUnifiedQuery.data?.notes.hasMore) &&
        notesNextCursor,
    );

  const driveNextCursor = activeExtraDrive
    ? activeExtraDrive.cursor
    : (onlineUnifiedQuery.data?.drive.nextCursor ?? null);
  const driveHasMore =
    !isOffline &&
    scope === 'drive' &&
    Boolean(
      (activeExtraDrive ? activeExtraDrive.hasMore : onlineUnifiedQuery.data?.drive.hasMore) &&
        driveNextCursor,
    );

  const calendarIncomplete =
    !isOffline &&
    Boolean(onlineUnifiedQuery.data?.calendar.incomplete || activeExtraCalendar?.incomplete);

  const activeMailLoadMoreError =
    loadMoreMailError && loadMoreMailError.key === mailResetKey
      ? loadMoreMailError.message
      : null;
  const activeContactsLoadMoreError =
    loadMoreContactsError && loadMoreContactsError.key === contactsResetKey
      ? loadMoreContactsError.message
      : null;
  const activeCalendarLoadMoreError =
    loadMoreCalendarError && loadMoreCalendarError.key === calendarResetKey
      ? loadMoreCalendarError.message
      : null;
  const activeTasksLoadMoreError =
    loadMoreTasksError && loadMoreTasksError.key === tasksResetKey
      ? loadMoreTasksError.message
      : null;

  const handleLoadMoreMail = useCallback(async () => {
    if (!apiClient || !mailNextCursor || loadingMoreMail) {
      return;
    }
    const currentKey = mailResetKey;
    setLoadingMoreMail(true);
    setLoadMoreMailError(null);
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
    } catch (err) {
      setLoadMoreMailError({
        key: currentKey,
        message:
          err instanceof Error && err.message.trim()
            ? err.message.trim()
            : 'Could not load more Email results. Try again.',
      });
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
    setLoadMoreContactsError(null);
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
    } catch (err) {
      setLoadMoreContactsError({
        key: currentKey,
        message:
          err instanceof Error && err.message.trim()
            ? err.message.trim()
            : 'Could not load more Contacts results. Try again.',
      });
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

  const handleLoadMoreCalendar = useCallback(async () => {
    if (!apiClient || !calendarNextCursor || loadingMoreCalendar) {
      return;
    }
    const currentKey = calendarResetKey;
    setLoadingMoreCalendar(true);
    setLoadMoreCalendarError(null);
    try {
      const page = await searchCalendarOnline(apiClient, {
        q: effectiveCalendarQuery,
        calendarId: calendarFilters.calendarId,
        start: resolvedCalendarRange.range?.start ?? null,
        end: resolvedCalendarRange.range?.end ?? null,
        timezone,
        limit: FULL_SCOPE_PAGE_LIMIT,
        cursor: calendarNextCursor,
      });
      const nextItems = (page.items ?? []).map(normalizeOnlineCalendarHit);
      if (cacheStore && nextItems.length > 0) {
        void hydrateOnlineSearchHitsIntoCache(cacheStore, {
          calendarHits: nextItems,
        }).catch(() => undefined);
      }
      setExtraCalendarState((prev) => ({
        key: currentKey,
        items: prev && prev.key === currentKey ? [...prev.items, ...nextItems] : nextItems,
        cursor: page.next_cursor ?? null,
        hasMore: Boolean(page.has_more && page.next_cursor),
        incomplete: Boolean(prev?.incomplete || page.incomplete),
      }));
    } catch (err) {
      setLoadMoreCalendarError({
        key: currentKey,
        message:
          err instanceof Error && err.message.trim()
            ? err.message.trim()
            : 'Could not load more Calendar results. Try again.',
      });
    } finally {
      setLoadingMoreCalendar(false);
    }
  }, [
    apiClient,
    cacheStore,
    calendarFilters.calendarId,
    calendarNextCursor,
    calendarResetKey,
    effectiveCalendarQuery,
    loadingMoreCalendar,
    resolvedCalendarRange.range,
    timezone,
  ]);

  const handleLoadMoreTasks = useCallback(async () => {
    if (!apiClient || !tasksNextCursor || loadingMoreTasks) {
      return;
    }
    const currentKey = tasksResetKey;
    setLoadingMoreTasks(true);
    setLoadMoreTasksError(null);
    try {
      const page = await searchTasksOnline(apiClient, {
        q: effectiveTasksQuery,
        timezone,
        limit: FULL_SCOPE_PAGE_LIMIT,
        cursor: tasksNextCursor,
      });
      const impliedBlocked = hasBlockedTaskOperator(effectiveTasksQuery);
      const nextItems = (page.items ?? []).map((hit) =>
        normalizeOnlineTaskHit(hit, { impliedBlocked }),
      );
      if (cacheStore && nextItems.length > 0) {
        void hydrateOnlineSearchHitsIntoCache(cacheStore, {
          taskHits: nextItems,
        }).catch(() => undefined);
      }
      setExtraTasksState((prev) => ({
        key: currentKey,
        items: prev && prev.key === currentKey ? [...prev.items, ...nextItems] : nextItems,
        cursor: page.next_cursor ?? null,
        hasMore: Boolean(page.has_more && page.next_cursor),
      }));
    } catch (err) {
      setLoadMoreTasksError({
        key: currentKey,
        message:
          err instanceof Error && err.message.trim()
            ? err.message.trim()
            : 'Could not load more Tasks results. Try again.',
      });
    } finally {
      setLoadingMoreTasks(false);
    }
  }, [
    apiClient,
    cacheStore,
    effectiveTasksQuery,
    loadingMoreTasks,
    tasksNextCursor,
    tasksResetKey,
    timezone,
  ]);

  const handleLoadMoreNotes = useCallback(async () => {
    if (!apiClient || !notesNextCursor || loadingMoreNotes) {
      return;
    }
    const currentKey = notesResetKey;
    setLoadingMoreNotes(true);
    setLoadMoreNotesError(null);
    try {
      const page = await searchNotesOnline(apiClient, {
        q: effectiveNotesQuery,
        tag: notesFilters.tag,
        sort: notesFilters.sort,
        limit: FULL_SCOPE_PAGE_LIMIT,
        cursor: notesNextCursor,
      });
      const nextItems = (page.items ?? []).map(normalizeOnlineNoteHit);
      setExtraNotesState((prev) => ({
        key: currentKey,
        items: prev && prev.key === currentKey ? [...prev.items, ...nextItems] : nextItems,
        cursor: page.next_cursor ?? null,
        hasMore: Boolean(page.has_more && page.next_cursor),
      }));
    } catch (err) {
      setLoadMoreNotesError({
        key: currentKey,
        message:
          err instanceof Error && err.message.trim()
            ? err.message.trim()
            : 'Could not load more Notes results. Try again.',
      });
    } finally {
      setLoadingMoreNotes(false);
    }
  }, [
    apiClient,
    effectiveNotesQuery,
    loadingMoreNotes,
    notesFilters.sort,
    notesFilters.tag,
    notesNextCursor,
    notesResetKey,
  ]);

  const handleLoadMoreDrive = useCallback(async () => {
    if (!apiClient || !driveNextCursor || loadingMoreDrive) {
      return;
    }
    const currentKey = driveResetKey;
    setLoadingMoreDrive(true);
    setLoadMoreDriveError(null);
    try {
      const page = await searchDriveOnline(apiClient, {
        q: effectiveDriveQuery,
        type: driveFilters.type,
        limit: FULL_SCOPE_PAGE_LIMIT,
        cursor: driveNextCursor,
      });
      const nextItems = (page.items ?? []).map(normalizeOnlineDriveHit);
      setExtraDriveState((prev) => ({
        key: currentKey,
        items: prev && prev.key === currentKey ? [...prev.items, ...nextItems] : nextItems,
        cursor: page.next_cursor ?? null,
        hasMore: Boolean(page.has_more && page.next_cursor),
      }));
    } catch (err) {
      setLoadMoreDriveError({
        key: currentKey,
        message:
          err instanceof Error && err.message.trim()
            ? err.message.trim()
            : 'Could not load more Drive results. Try again.',
      });
    } finally {
      setLoadingMoreDrive(false);
    }
  }, [
    apiClient,
    driveFilters.type,
    driveNextCursor,
    driveResetKey,
    effectiveDriveQuery,
    loadingMoreDrive,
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
      const contactPhotoUrl = resolveContactPhotoFromRecord(
        item.emails,
        item.contactId,
        senderPhotosRecord,
      );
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
        ...(contactPhotoUrl ? { photo_url: contactPhotoUrl } : {}),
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
    [cacheStore, query, refreshRecentActivity, scope, senderPhotosRecord],
  );

  const handleOpenCalendarResult = useCallback(
    (item: UnifiedCalendarResultItem) => {
      const target = buildCalendarEventOverlayTarget({
        eventId: item.eventId,
        calendarId: item.calendarId,
        summary: item.summary,
        recurrenceId: item.recurrenceId,
        start: item.start,
        uid: item.uid,
        timezone,
      });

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
              pillar: 'calendar',
              itemId: item.eventId,
              title: item.summary || 'Untitled event',
              subtitle: [
                item.calendarName,
                formatCalendarSearchWhen(item.start, item.allDay, timezone),
              ]
                .filter(Boolean)
                .join(' · '),
              route: target.canonicalPath,
              metadata: {
                calendarId: item.calendarId,
                calendarName: item.calendarName,
                recurrenceId: item.recurrenceId,
                start: item.start,
                end: item.end ?? '',
                allDay: Boolean(item.allDay),
                location: item.location ?? '',
                description: item.description ?? '',
                recurring: item.recurring,
                uid: item.uid ?? '',
              },
            });
            await refreshRecentActivity();
          } catch {
            // Non-fatal.
          }
        })();
      }

      if (layout.paneCount === 1) {
        openInAppLink(target);
        onClose();
        return;
      }

      setSelectedItem({
        kind: 'calendar',
        item,
      });
      setIsDetailOpen(true);
    },
    [cacheStore, layout.paneCount, onClose, query, refreshRecentActivity, scope, timezone],
  );

  const handleOpenTaskResult = useCallback(
    (item: UnifiedTaskResultItem) => {
      const target = buildTaskOverlayTarget({
        taskId: item.taskId,
        ref: item.ref,
        title: item.title,
        archivedAt: item.archivedAt,
        deletedAt: item.deletedAt,
      });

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
              pillar: 'tasks',
              itemId: item.taskId,
              title: item.title || item.ref,
              subtitle: [
                item.ref,
                item.deletedAt ? 'Trash' : item.archivedAt ? 'Archive' : item.columnName,
              ]
                .filter(Boolean)
                .join(' · '),
              route: target.canonicalPath,
              metadata: {
                ref: item.ref,
                columnId: item.columnId,
                columnName: item.columnName,
                priority: item.priority,
                dueDate: item.dueDate ?? '',
                dueTime: item.dueTime ?? '',
                archivedAt: item.archivedAt ?? '',
                deletedAt: item.deletedAt ?? '',
                hasRecurrence: item.hasRecurrence,
                isDone: item.isDone,
                isBlocked: item.isBlocked,
                tags: [...item.tags],
              },
            });
            await refreshRecentActivity();
          } catch {
            // Non-fatal.
          }
        })();
      }

      if (layout.paneCount === 1) {
        openInAppLink(target);
        onClose();
        return;
      }

      setSelectedItem({
        kind: 'task',
        item,
      });
      setIsDetailOpen(true);
    },
    [cacheStore, layout.paneCount, onClose, query, refreshRecentActivity, scope],
  );

  // Notes and Drive items open through the in-app link router: the #1125 overlay stack
  // sits above Unified Search (full screen on phones, a centered sheet with "Open in
  // Notes" / "Open in Drive" on tablets). Phones close search like Calendar and Tasks
  // do; tablets keep it open underneath so the results are still there afterwards.
  const openWorkspaceLink = useCallback(
    (link: string, label: string) => {
      openInAppLink(link, { label });
      if (layout.paneCount === 1) {
        onClose();
      }
    },
    [layout.paneCount, onClose],
  );

  const recordOpenedFromSearch = useCallback(
    (entry: Parameters<typeof recordRecentOpenedItem>[1]) => {
      if (!cacheStore) {
        return;
      }
      void (async () => {
        try {
          if (query.trim()) {
            await recordRecentSearch(cacheStore, {
              query,
              scope: toRecentSearchScope(scope),
            });
          }
          await recordRecentOpenedItem(cacheStore, entry);
          await refreshRecentActivity();
        } catch {
          // Non-fatal.
        }
      })();
    },
    [cacheStore, query, refreshRecentActivity, scope],
  );

  const handleOpenNoteResult = useCallback(
    (item: UnifiedNoteResultItem) => {
      const link = buildNoteResultLink(item);
      recordOpenedFromSearch({
        pillar: 'notes',
        itemId: item.noteId,
        title: item.title,
        subtitle: item.path,
        route: link,
        metadata: { tags: [...item.tags] },
      });
      openWorkspaceLink(link, item.title);
    },
    [openWorkspaceLink, recordOpenedFromSearch],
  );

  const handleOpenDriveResult = useCallback(
    (item: UnifiedDriveResultItem) => {
      const link = buildDriveResultLink(item);
      recordOpenedFromSearch({
        pillar: 'drive',
        itemId: item.itemId,
        title: item.name,
        subtitle: item.path,
        route: link,
        metadata: { kind: item.kind, parentId: item.parentId ?? '' },
      });
      openWorkspaceLink(link, item.name);
    },
    [openWorkspaceLink, recordOpenedFromSearch],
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
      } else if (item.pillar === 'calendar') {
        const calItem: UnifiedCalendarResultItem = {
          eventId: item.itemId,
          recurrenceId: metadataString(item.metadata, 'recurrenceId'),
          calendarId: metadataString(item.metadata, 'calendarId'),
          calendarName: metadataString(item.metadata, 'calendarName'),
          summary: item.title,
          start: metadataString(item.metadata, 'start'),
          end: metadataString(item.metadata, 'end') || undefined,
          allDay: metadataBoolean(item.metadata, 'allDay'),
          location: metadataString(item.metadata, 'location') || undefined,
          description: metadataString(item.metadata, 'description') || undefined,
          recurring: metadataBoolean(item.metadata, 'recurring'),
          trashed: false,
          uid: metadataString(item.metadata, 'uid') || undefined,
          source: isOffline ? 'offline' : 'online',
        };
        if (layout.paneCount === 1) {
          openInAppLink(
            buildCalendarEventOverlayTarget({
              eventId: calItem.eventId,
              calendarId: calItem.calendarId,
              summary: calItem.summary,
              recurrenceId: calItem.recurrenceId,
              start: calItem.start,
              uid: calItem.uid,
              timezone,
            }),
          );
          onClose();
        } else {
          setSelectedItem({ kind: 'calendar', item: calItem });
          setIsDetailOpen(true);
        }
      } else if (item.pillar === 'tasks') {
        const priorityRaw = metadataString(item.metadata, 'priority');
        const priority: TaskSearchPriority =
          priorityRaw === 'high' || priorityRaw === 'medium' || priorityRaw === 'low'
            ? priorityRaw
            : 'none';
        const taskItem: UnifiedTaskResultItem = {
          taskId: item.itemId,
          ref: metadataString(item.metadata, 'ref') || item.itemId,
          columnId: metadataString(item.metadata, 'columnId'),
          columnName: metadataString(item.metadata, 'columnName'),
          title: item.title,
          priority,
          dueDate: metadataString(item.metadata, 'dueDate') || null,
          dueTime: metadataString(item.metadata, 'dueTime') || null,
          archivedAt: metadataString(item.metadata, 'archivedAt') || null,
          deletedAt: metadataString(item.metadata, 'deletedAt') || null,
          hasRecurrence: metadataBoolean(item.metadata, 'hasRecurrence'),
          isDone: metadataBoolean(item.metadata, 'isDone'),
          isBlocked: metadataBoolean(item.metadata, 'isBlocked'),
          tags: metadataStringArray(item.metadata, 'tags'),
          source: isOffline ? 'offline' : 'online',
        };
        if (layout.paneCount === 1) {
          openInAppLink(
            buildTaskOverlayTarget({
              taskId: taskItem.taskId,
              ref: taskItem.ref,
              title: taskItem.title,
              archivedAt: taskItem.archivedAt,
              deletedAt: taskItem.deletedAt,
            }),
          );
          onClose();
        } else {
          setSelectedItem({ kind: 'task', item: taskItem });
          setIsDetailOpen(true);
        }
      } else if (item.pillar === 'notes') {
        openWorkspaceLink(item.route || buildNoteResultLink({ noteId: item.itemId }), item.title);
      } else if (item.pillar === 'drive') {
        const kind = metadataString(item.metadata, 'kind') === 'folder' ? 'folder' : 'file';
        openWorkspaceLink(
          item.route ||
            buildDriveResultLink({
              itemId: item.itemId,
              kind,
              parentId: metadataString(item.metadata, 'parentId') || null,
            }),
          item.title,
        );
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
    [
      cacheStore,
      isOffline,
      layout.paneCount,
      onClose,
      openWorkspaceLink,
      refreshRecentActivity,
      timezone,
    ],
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

  const handleSelectCalendarFilter = useCallback((calendarId: string | null) => {
    setCalendarFilters((prev) => ({
      ...prev,
      calendarId,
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

  const isLoadingResults = isOffline ? offlineLoading : onlineUnifiedQuery.isLoading;

  const getRowContainerStyle = useCallback(
    (isSelected: boolean, pressed: boolean): ViewStyle => {
      if (isTabletInset) {
        return {
          marginHorizontal: 8,
          marginVertical: 3,
          borderRadius: radii.md,
          borderWidth: 1,
          borderColor: isSelected ? colors.selectionBorder : colors.borderHairline,
          backgroundColor: isSelected
            ? colors.selectionBg
            : pressed
              ? colors.bgHover
              : colors.bgElevated,
        };
      }
      return {
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: colors.borderHairline,
        backgroundColor: isSelected
          ? colors.selectionBg
          : pressed
            ? colors.bgHover
            : 'transparent',
      };
    },
    [colors, isTabletInset, radii.md],
  );

  const renderEmailRow = (item: UnifiedMailResultItem) => {
    const isSelected =
      selectedItem?.kind === 'email' && selectedItem.messageId === item.messageId;
    const accountColor = accountColorById.get(item.accountId);
    const senderLabel = item.senderName || item.senderAddress || 'Unknown sender';
    const dateLabel = item.dateIso ? formatEmailTimestamp(item.dateIso) : '';
    const avatar = resolveRowAvatar({
      sender: { name: item.senderName, address: item.senderAddress },
      messageId: item.messageId,
      photos: senderPhotosRecord,
      instanceUrl: resolvedInstanceUrl,
      isDark,
    });
    const photoUrl =
      avatar.kind === 'contact' || avatar.kind === 'bimi' ? avatar.url : null;
    const photoSource = avatar.kind === 'bimi' ? 'bimi' : 'contact';

    return (
      <Pressable
        key={`mail-${item.messageId}`}
        testID={`unified-search-mail-hit-${item.messageId}`}
        onPress={() => handleOpenEmailResult(item)}
        accessibilityRole="button"
        accessibilityLabel={`${item.subject || '(No subject)'} from ${senderLabel}`}
        style={({ pressed }) => [
          styles.resultRow,
          getRowContainerStyle(isSelected, pressed),
        ]}
      >
        {accountColor ? (
          <View
            testID={`unified-search-mail-bar-${item.messageId}`}
            style={[styles.colorBar, { backgroundColor: accountColor }]}
          />
        ) : null}
        <PersonAvatar
          testID={`unified-search-mail-avatar-${item.messageId}`}
          imageTestID={`unified-search-mail-avatar-image-${item.messageId}`}
          initialsTestID={`unified-search-mail-avatar-initials-${item.messageId}`}
          name={item.senderName || senderLabel}
          email={item.senderAddress}
          initials={avatar.kind === 'initials' ? avatar.initials : undefined}
          photoUrl={photoUrl}
          photoSource={photoSource}
          size={34}
          instanceUrl={resolvedInstanceUrl}
          getAccessToken={getAccessToken}
          fetchImpl={fetchImpl}
        />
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
    const contactPhotoUrl = resolveContactPhotoFromRecord(
      item.emails,
      item.contactId,
      senderPhotosRecord,
    );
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
          getRowContainerStyle(isSelected, pressed),
        ]}
      >
        {bookColor ? (
          <View
            testID={`unified-search-contact-bar-${item.contactId}`}
            style={[styles.colorBar, { backgroundColor: bookColor }]}
          />
        ) : null}
        <PersonAvatar
          testID={`unified-search-contact-avatar-${item.contactId}`}
          imageTestID={`unified-search-contact-avatar-image-${item.contactId}`}
          initialsTestID={`unified-search-contact-avatar-initials-${item.contactId}`}
          name={displayName}
          email={item.emails[0]}
          initials={initials}
          colorSeed={item.emails[0] || item.contactId || displayName}
          photoUrl={contactPhotoUrl}
          photoSource="contact"
          size={34}
          instanceUrl={resolvedInstanceUrl}
          getAccessToken={getAccessToken}
          fetchImpl={fetchImpl}
        />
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

  const renderCalendarRow = (item: UnifiedCalendarResultItem) => {
    const isSelected =
      selectedItem?.kind === 'calendar' &&
      selectedItem.item.eventId === item.eventId &&
      selectedItem.item.recurrenceId === item.recurrenceId;
    const cal = calendarById.get(item.calendarId);
    const calColor = cal?.color || colors.accent;
    const whenLabel = formatCalendarSearchWhen(item.start, item.allDay, timezone);
    const metaParts = [
      item.calendarName || cal?.name,
      item.trashed ? 'In Trash' : null,
      item.recurring ? 'Repeats' : null,
    ].filter(Boolean);

    const rowTestId = item.recurrenceId
      ? `unified-search-calendar-hit-${item.eventId}-${item.recurrenceId}`
      : `unified-search-calendar-hit-${item.eventId}`;
    const barTestId = item.recurrenceId
      ? `unified-search-calendar-bar-${item.eventId}-${item.recurrenceId}`
      : `unified-search-calendar-bar-${item.eventId}`;

    return (
      <Pressable
        key={`cal-${item.eventId}-${item.recurrenceId}`}
        testID={rowTestId}
        onPress={() => handleOpenCalendarResult(item)}
        accessibilityRole="button"
        accessibilityLabel={`${item.summary || 'Untitled event'} ${whenLabel}`}
        style={({ pressed }) => [
          styles.resultRow,
          getRowContainerStyle(isSelected, pressed),
        ]}
      >
        <View
          testID={barTestId}
          style={[styles.colorBar, { backgroundColor: calColor }]}
        />
        <View
          style={[
            styles.itemBadgeIcon,
            {
              backgroundColor: colors.bgSubtle,
              borderColor: colors.borderHairline,
              borderRadius: isTabletFlat ? radii.xs : radii.sm,
            },
          ]}
        >
          <CalendarDays size={16} color={calColor} strokeWidth={1.85} />
        </View>
        <View style={styles.resultRowBody}>
          <View style={styles.resultTopLine}>
            <HighlightedLabel
              highlighted={item.summaryHighlight}
              fallback={item.summary || 'Untitled event'}
              numberOfLines={1}
              style={[typography.bodyMedium, { flex: 1, color: colors.textPrimary }]}
            />
            {item.recurring ? (
              <Repeat size={12} color={colors.textMuted} strokeWidth={1.85} />
            ) : null}
          </View>
          {whenLabel ? (
            <Text numberOfLines={1} style={[typography.caption, { color: colors.textSecondary }]}>
              {whenLabel}
            </Text>
          ) : null}
          {item.snippetHighlight?.text ? (
            <HighlightedLabel
              highlighted={item.snippetHighlight}
              fallback={metaParts.join(' · ')}
              numberOfLines={1}
              style={[typography.caption, { color: colors.textMuted }]}
            />
          ) : metaParts.length > 0 ? (
            <Text numberOfLines={1} style={[typography.caption, { color: colors.textMuted }]}>
              {metaParts.join(' · ')}
            </Text>
          ) : null}
        </View>
      </Pressable>
    );
  };

  const renderTaskRow = (item: UnifiedTaskResultItem) => {
    const isSelected =
      selectedItem?.kind === 'task' && selectedItem.item.taskId === item.taskId;
    const dueLabel = formatTaskSearchDue(item.dueDate, item.dueTime);
    const priorityLabel = priorityBadgeLabel(item.priority);
    const locationLabel = item.deletedAt
      ? 'Trash'
      : item.archivedAt
        ? 'Archive'
        : item.columnName;
    const metaParts = [
      item.ref,
      item.parentRef || item.parentTitle
        ? `Subtask of ${[item.parentRef, item.parentTitle].filter(Boolean).join(' ')}`
        : null,
      locationLabel,
      dueLabel,
      priorityLabel ? `${priorityLabel} priority` : null,
      item.isBlocked ? 'Blocked' : null,
    ].filter(Boolean);

    return (
      <Pressable
        key={`task-${item.taskId}`}
        testID={`unified-search-task-hit-${item.taskId}`}
        onPress={() => handleOpenTaskResult(item)}
        accessibilityRole="button"
        accessibilityLabel={`${item.title} ${item.ref}`}
        style={({ pressed }) => [
          styles.resultRow,
          getRowContainerStyle(isSelected, pressed),
        ]}
      >
        <View
          style={[
            styles.itemBadgeIcon,
            {
              backgroundColor: item.isDone ? colors.selectionBg : colors.bgSubtle,
              borderColor: item.isDone ? colors.selectionBorder : colors.borderHairline,
              borderRadius: isTabletFlat ? radii.xs : radii.sm,
            },
          ]}
        >
          <SquareCheckBig
            size={16}
            color={item.isDone ? colors.accentText : colors.textSecondary}
            strokeWidth={1.85}
          />
        </View>
        <View style={styles.resultRowBody}>
          <View style={styles.resultTopLine}>
            <HighlightedLabel
              highlighted={item.titleHighlight}
              fallback={item.title || item.ref}
              numberOfLines={1}
              style={[
                typography.bodyMedium,
                {
                  flex: 1,
                  color: item.isDone ? colors.textMuted : colors.textPrimary,
                  textDecorationLine: item.isDone ? 'line-through' : 'none',
                },
              ]}
            />
            {item.hasRecurrence ? (
              <Repeat size={12} color={colors.textMuted} strokeWidth={1.85} />
            ) : null}
          </View>
          {metaParts.length > 0 ? (
            <Text numberOfLines={1} style={[typography.caption, { color: colors.textSecondary }]}>
              {metaParts.join(' · ')}
            </Text>
          ) : null}
          {item.excerptHighlight?.text ? (
            <HighlightedLabel
              highlighted={item.excerptHighlight}
              fallback=""
              numberOfLines={1}
              style={[typography.caption, { color: colors.textMuted }]}
            />
          ) : item.tags.length > 0 ? (
            <Text numberOfLines={1} style={[typography.caption, { color: colors.accentText }]}>
              {item.tags.map((t) => `#${t}`).join('  ')}
            </Text>
          ) : null}
        </View>
      </Pressable>
    );
  };

  const renderNoteRow = (item: UnifiedNoteResultItem) => {
    const folderPath = item.path.split('/').slice(0, -1).join('/');
    return (
      <Pressable
        key={`note-${item.noteId}`}
        testID={`unified-search-note-hit-${item.noteId}`}
        onPress={() => handleOpenNoteResult(item)}
        accessibilityRole="button"
        accessibilityLabel={`${item.title}, Note`}
        style={({ pressed }) => [styles.resultRow, getRowContainerStyle(false, pressed)]}
      >
        <View
          style={[
            styles.itemBadgeIcon,
            {
              backgroundColor: colors.bgSubtle,
              borderColor: colors.borderHairline,
              borderRadius: isTabletFlat ? radii.xs : radii.sm,
            },
          ]}
        >
          <NotebookPen size={16} color={colors.textSecondary} strokeWidth={1.85} />
        </View>
        <View style={styles.resultRowBody}>
          <HighlightedLabel
            highlighted={item.titleHighlight}
            fallback={item.title}
            numberOfLines={1}
            style={[typography.bodyMedium, { color: colors.textPrimary }]}
          />
          {item.snippet?.text ? (
            <HighlightedLabel
              highlighted={item.snippet}
              fallback=""
              numberOfLines={2}
              style={[typography.caption, { color: colors.textSecondary }]}
            />
          ) : item.snippetText ? (
            <Text numberOfLines={2} style={[typography.caption, { color: colors.textSecondary }]}>
              {item.snippetText}
            </Text>
          ) : null}
          {folderPath || item.tags.length > 0 ? (
            <Text numberOfLines={1} style={[typography.caption, { color: colors.textMuted }]}>
              {[folderPath, item.tags.map((t) => `#${t}`).join('  ')].filter(Boolean).join(' · ')}
            </Text>
          ) : null}
        </View>
      </Pressable>
    );
  };

  const renderDriveRow = (item: UnifiedDriveResultItem) => {
    const Icon =
      item.kind === 'folder'
        ? Folder
        : item.mediaCategory === 'document' ||
            item.mediaCategory === 'pdf' ||
            item.mediaCategory === 'markdown' ||
            item.mediaCategory === 'text'
          ? FileText
          : File;
    const parentPath = item.path.split('/').slice(0, -1).join('/');
    const metaParts = [
      parentPath || 'Drive',
      item.kind === 'file' ? formatDriveSize(item.sizeBytes) : null,
    ].filter(Boolean);
    return (
      <Pressable
        key={`drive-${item.itemId}`}
        testID={`unified-search-drive-hit-${item.itemId}`}
        onPress={() => handleOpenDriveResult(item)}
        accessibilityRole="button"
        accessibilityLabel={`${item.name}, ${item.kind === 'folder' ? 'folder' : 'file'}`}
        style={({ pressed }) => [styles.resultRow, getRowContainerStyle(false, pressed)]}
      >
        <View
          style={[
            styles.itemBadgeIcon,
            {
              backgroundColor: colors.bgSubtle,
              borderColor: colors.borderHairline,
              borderRadius: isTabletFlat ? radii.xs : radii.sm,
            },
          ]}
        >
          <Icon size={16} color={colors.textSecondary} strokeWidth={1.85} />
        </View>
        <View style={styles.resultRowBody}>
          <View style={styles.resultTopLine}>
            <HighlightedLabel
              highlighted={item.nameHighlight}
              fallback={item.name}
              numberOfLines={1}
              style={[typography.bodyMedium, { flex: 1, color: colors.textPrimary }]}
            />
            {item.starred ? (
              <Star
                testID={`unified-search-drive-starred-${item.itemId}`}
                size={13}
                color={colors.accent}
                fill={colors.accent}
              />
            ) : null}
          </View>
          <Text numberOfLines={1} style={[typography.caption, { color: colors.textSecondary }]}>
            {metaParts.join(' · ')}
          </Text>
          {item.snippet?.text ? (
            <HighlightedLabel
              highlighted={item.snippet}
              fallback=""
              numberOfLines={1}
              style={[typography.caption, { color: colors.textMuted }]}
            />
          ) : null}
        </View>
      </Pressable>
    );
  };

  const renderGroupHeader = (input: {
    readonly id: 'notes' | 'drive';
    readonly label: string;
    readonly icon: React.ReactNode;
    readonly showSeeAll: boolean;
  }) => (
    <View style={styles.groupHeaderRow}>
      <View style={styles.groupHeaderTitle}>
        {input.icon}
        <Text style={[typography.caption, { color: colors.textMuted, fontWeight: '600' }]}>
          {input.label}
        </Text>
      </View>
      {input.showSeeAll ? (
        <Pressable
          testID={`unified-search-see-all-${input.id}`}
          onPress={() => setScope(input.id)}
          accessibilityRole="button"
          accessibilityLabel={`See all in ${input.label}`}
          style={({ pressed }) => [
            styles.seeAllButton,
            { borderRadius: radii.sm },
            pressed && { backgroundColor: colors.bgHover },
          ]}
        >
          <Text style={[typography.caption, { color: colors.accentText, fontWeight: '600' }]}>
            {`See all in ${input.label}`}
          </Text>
          <ChevronRight size={14} color={colors.accentText} />
        </Pressable>
      ) : null}
    </View>
  );

  const renderLoadMore = (input: {
    readonly id: 'notes' | 'drive';
    readonly label: string;
    readonly hasMore: boolean;
    readonly loading: boolean;
    readonly error: string | null;
    readonly onPress: () => void;
  }) => (
    <>
      {input.hasMore ? (
        <Pressable
          testID={`unified-search-load-more-${input.id}`}
          onPress={input.onPress}
          disabled={input.loading}
          accessibilityRole="button"
          accessibilityLabel={`Load more ${input.label} results`}
          style={({ pressed }) => [
            styles.loadMoreButton,
            {
              borderBottomColor: colors.borderHairline,
              backgroundColor: pressed ? colors.bgHover : 'transparent',
            },
          ]}
        >
          <Text style={[typography.caption, { color: colors.accentText, fontWeight: '600' }]}>
            {input.loading ? 'Loading more…' : 'Load more'}
          </Text>
        </Pressable>
      ) : null}
      {input.error ? (
        <Text
          testID={`unified-search-load-more-error-${input.id}`}
          style={[typography.caption, styles.loadMoreErrorText, { color: colors.statusErr }]}
        >
          {input.error}
        </Text>
      ) : null}
    </>
  );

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
                ) : item.pillar === 'contacts' ? (
                  <ContactRound size={15} color={colors.textSecondary} strokeWidth={1.85} />
                ) : item.pillar === 'calendar' ? (
                  <CalendarDays size={15} color={colors.textSecondary} strokeWidth={1.85} />
                ) : item.pillar === 'notes' ? (
                  <NotebookPen size={15} color={colors.textSecondary} strokeWidth={1.85} />
                ) : item.pillar === 'drive' ? (
                  <FolderOpen size={15} color={colors.textSecondary} strokeWidth={1.85} />
                ) : (
                  <SquareCheckBig size={15} color={colors.textSecondary} strokeWidth={1.85} />
                )}
                <View style={styles.recentItemText}>
                  <Text
                    numberOfLines={1}
                    style={[typography.bodyMedium, { color: colors.textPrimary }]}
                  >
                    {item.title || (item.pillar === 'mail' ? '(No subject)' : 'Item')}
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
              Search Email, Contacts, Calendar, Tasks, Notes, and Drive
            </Text>
            <Text style={[typography.caption, { color: colors.textMuted, textAlign: 'center' }]}>
              Try keywords, #tags, T- task numbers, or filters like from:, due:today, or is:unread.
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
              borderRadius: isTabletFlat ? radii.xs : radii.md,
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

  const renderSectionError = (
    sectionKey: 'email' | 'contacts' | 'calendar' | 'tasks' | 'notes' | 'drive',
    message?: string,
  ) => {
    if (!message || isOffline) {
      return null;
    }
    return (
      <View
        testID={`unified-search-section-error-${sectionKey}`}
        style={[
          styles.sectionErrorBanner,
          {
            borderBottomColor: colors.borderHairline,
            backgroundColor: colors.bgSubtle,
          },
        ]}
      >
        <AlertCircle size={14} color={colors.statusErr} strokeWidth={1.85} />
        <Text style={[typography.caption, { color: colors.statusErr, flex: 1 }]}>
          {message}
        </Text>
      </View>
    );
  };

  const renderResultsContent = () => {
    const showMailGroup = scope === 'all' || scope === 'email';
    const showContactsGroup = scope === 'all' || scope === 'contacts';
    const showCalendarGroup = scope === 'all' || scope === 'calendar';
    const showTasksGroup = scope === 'all' || scope === 'tasks';
    const showNotesGroup = scope === 'all' || scope === 'notes';
    const showDriveGroup = scope === 'all' || scope === 'drive';

    const visibleMail =
      scope === 'all' ? mailItems.slice(0, ALL_SCOPE_PREVIEW_LIMIT) : mailItems;
    const visibleContacts =
      scope === 'all' ? contactItems.slice(0, ALL_SCOPE_PREVIEW_LIMIT) : contactItems;
    const visibleCalendar =
      scope === 'all' ? calendarItems.slice(0, ALL_SCOPE_PREVIEW_LIMIT) : calendarItems;
    const visibleTasks =
      scope === 'all' ? taskItems.slice(0, ALL_SCOPE_PREVIEW_LIMIT) : taskItems;
    const visibleNotes =
      scope === 'all' ? noteItems.slice(0, ALL_SCOPE_PREVIEW_LIMIT) : noteItems;
    const visibleDrive =
      scope === 'all' ? driveItems.slice(0, ALL_SCOPE_PREVIEW_LIMIT) : driveItems;

    const totalShown =
      (showMailGroup ? visibleMail.length : 0) +
      (showContactsGroup ? visibleContacts.length : 0) +
      (showCalendarGroup ? visibleCalendar.length : 0) +
      (showTasksGroup ? visibleTasks.length : 0) +
      (showNotesGroup ? visibleNotes.length : 0) +
      (showDriveGroup ? visibleDrive.length : 0);

    const hasAnyError = Boolean(
      (isOffline && offlineSearchError) ||
        (!isOffline &&
          ((showMailGroup && onlineErrors?.email) ||
            (showContactsGroup && onlineErrors?.contacts) ||
            (showCalendarGroup && onlineErrors?.calendar) ||
            (showTasksGroup && onlineErrors?.tasks) ||
            (showNotesGroup && onlineErrors?.notes) ||
            (showDriveGroup && onlineErrors?.drive))),
    );

    return (
      <ScrollView
        testID="unified-search-results"
        style={styles.listScroll}
        contentContainerStyle={{ paddingBottom: spacing.xl }}
        keyboardShouldPersistTaps="handled"
      >
        {offlineSearchError ? (
          <View
            testID="unified-search-offline-error"
            style={[
              styles.sectionErrorBanner,
              { borderBottomColor: colors.borderHairline, backgroundColor: colors.bgSubtle },
            ]}
          >
            <AlertCircle size={14} color={colors.statusErr} strokeWidth={1.85} />
            <Text style={[typography.caption, { color: colors.statusErr, flex: 1 }]}>
              {offlineSearchError}
            </Text>
          </View>
        ) : null}

        {isLoadingResults && totalShown === 0 ? (
          <View testID="unified-search-loading" style={styles.centeredEmpty}>
            <ActivityIndicator size="small" color={colors.accent} />
            <Text style={[typography.caption, { color: colors.textMuted }]}>Searching…</Text>
          </View>
        ) : null}

        {showMailGroup && (visibleMail.length > 0 || onlineErrors?.email) ? (
          <View testID="unified-search-section-email" style={styles.sectionBlock}>
            {scope === 'all' ? (
              <View style={styles.groupHeaderRow}>
                <View style={styles.groupHeaderTitle}>
                  <Mail size={14} color={colors.textSecondary} strokeWidth={1.85} />
                  <Text
                    style={[typography.caption, { color: colors.textMuted, fontWeight: '600' }]}
                  >
                    Email
                  </Text>
                </View>
                {visibleMail.length > 0 ? (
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
                ) : null}
              </View>
            ) : null}
            {renderSectionError('email', onlineErrors?.email)}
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
                <Text
                  style={[typography.caption, { color: colors.accentText, fontWeight: '600' }]}
                >
                  {loadingMoreMail ? 'Loading more…' : 'Load more'}
                </Text>
              </Pressable>
            ) : null}
            {activeMailLoadMoreError ? (
              <Text
                testID="unified-search-load-more-error-email"
                style={[typography.caption, styles.loadMoreErrorText, { color: colors.statusErr }]}
              >
                {activeMailLoadMoreError}
              </Text>
            ) : null}
          </View>
        ) : null}

        {showContactsGroup && (visibleContacts.length > 0 || onlineErrors?.contacts) ? (
          <View testID="unified-search-section-contacts" style={styles.sectionBlock}>
            {scope === 'all' ? (
              <View style={styles.groupHeaderRow}>
                <View style={styles.groupHeaderTitle}>
                  <ContactRound size={14} color={colors.textSecondary} strokeWidth={1.85} />
                  <Text
                    style={[typography.caption, { color: colors.textMuted, fontWeight: '600' }]}
                  >
                    Contacts
                  </Text>
                </View>
                {visibleContacts.length > 0 ? (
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
                ) : null}
              </View>
            ) : null}
            {renderSectionError('contacts', onlineErrors?.contacts)}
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
                <Text
                  style={[typography.caption, { color: colors.accentText, fontWeight: '600' }]}
                >
                  {loadingMoreContacts ? 'Loading more…' : 'Load more'}
                </Text>
              </Pressable>
            ) : null}
            {activeContactsLoadMoreError ? (
              <Text
                testID="unified-search-load-more-error-contacts"
                style={[typography.caption, styles.loadMoreErrorText, { color: colors.statusErr }]}
              >
                {activeContactsLoadMoreError}
              </Text>
            ) : null}
          </View>
        ) : null}

        {showCalendarGroup && (visibleCalendar.length > 0 || onlineErrors?.calendar) ? (
          <View testID="unified-search-section-calendar" style={styles.sectionBlock}>
            {scope === 'all' ? (
              <View style={styles.groupHeaderRow}>
                <View style={styles.groupHeaderTitle}>
                  <CalendarDays size={14} color={colors.textSecondary} strokeWidth={1.85} />
                  <Text
                    style={[typography.caption, { color: colors.textMuted, fontWeight: '600' }]}
                  >
                    Calendar
                  </Text>
                </View>
                {visibleCalendar.length > 0 ? (
                  <Pressable
                    testID="unified-search-see-all-calendar"
                    onPress={() => setScope('calendar')}
                    accessibilityRole="button"
                    accessibilityLabel="See all in Calendar"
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
                      See all in Calendar
                    </Text>
                    <ChevronRight size={14} color={colors.accentText} />
                  </Pressable>
                ) : null}
              </View>
            ) : null}
            {renderSectionError('calendar', onlineErrors?.calendar)}
            {calendarIncomplete ? (
              <View
                testID="unified-search-calendar-incomplete-notice"
                style={[
                  styles.sectionErrorBanner,
                  {
                    borderBottomColor: colors.borderHairline,
                    backgroundColor: colors.bgSubtle,
                  },
                ]}
              >
                <AlertCircle size={14} color={colors.textSecondary} strokeWidth={1.85} />
                <Text style={[typography.caption, { color: colors.textSecondary, flex: 1 }]}>
                  Some recurring results were truncated — narrow the date range to see more.
                </Text>
              </View>
            ) : null}
            {visibleCalendar.map(renderCalendarRow)}
            {calendarHasMore ? (
              <Pressable
                testID="unified-search-load-more-calendar"
                onPress={() => void handleLoadMoreCalendar()}
                disabled={loadingMoreCalendar}
                accessibilityRole="button"
                accessibilityLabel="Load more Calendar results"
                style={({ pressed }) => [
                  styles.loadMoreButton,
                  {
                    borderBottomColor: colors.borderHairline,
                    backgroundColor: pressed ? colors.bgHover : 'transparent',
                  },
                ]}
              >
                <Text
                  style={[typography.caption, { color: colors.accentText, fontWeight: '600' }]}
                >
                  {loadingMoreCalendar ? 'Loading more…' : 'Load more'}
                </Text>
              </Pressable>
            ) : null}
            {activeCalendarLoadMoreError ? (
              <Text
                testID="unified-search-load-more-error-calendar"
                style={[typography.caption, styles.loadMoreErrorText, { color: colors.statusErr }]}
              >
                {activeCalendarLoadMoreError}
              </Text>
            ) : null}
          </View>
        ) : null}

        {showTasksGroup && (visibleTasks.length > 0 || onlineErrors?.tasks) ? (
          <View testID="unified-search-section-tasks" style={styles.sectionBlock}>
            {scope === 'all' ? (
              <View style={styles.groupHeaderRow}>
                <View style={styles.groupHeaderTitle}>
                  <SquareCheckBig size={14} color={colors.textSecondary} strokeWidth={1.85} />
                  <Text
                    style={[typography.caption, { color: colors.textMuted, fontWeight: '600' }]}
                  >
                    Tasks
                  </Text>
                </View>
                {visibleTasks.length > 0 ? (
                  <Pressable
                    testID="unified-search-see-all-tasks"
                    onPress={() => setScope('tasks')}
                    accessibilityRole="button"
                    accessibilityLabel="See all in Tasks"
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
                      See all in Tasks
                    </Text>
                    <ChevronRight size={14} color={colors.accentText} />
                  </Pressable>
                ) : null}
              </View>
            ) : null}
            {renderSectionError('tasks', onlineErrors?.tasks)}
            {visibleTasks.map(renderTaskRow)}
            {tasksHasMore ? (
              <Pressable
                testID="unified-search-load-more-tasks"
                onPress={() => void handleLoadMoreTasks()}
                disabled={loadingMoreTasks}
                accessibilityRole="button"
                accessibilityLabel="Load more Tasks results"
                style={({ pressed }) => [
                  styles.loadMoreButton,
                  {
                    borderBottomColor: colors.borderHairline,
                    backgroundColor: pressed ? colors.bgHover : 'transparent',
                  },
                ]}
              >
                <Text
                  style={[typography.caption, { color: colors.accentText, fontWeight: '600' }]}
                >
                  {loadingMoreTasks ? 'Loading more…' : 'Load more'}
                </Text>
              </Pressable>
            ) : null}
            {activeTasksLoadMoreError ? (
              <Text
                testID="unified-search-load-more-error-tasks"
                style={[typography.caption, styles.loadMoreErrorText, { color: colors.statusErr }]}
              >
                {activeTasksLoadMoreError}
              </Text>
            ) : null}
          </View>
        ) : null}

        {showNotesGroup && (visibleNotes.length > 0 || onlineErrors?.notes) ? (
          <View testID="unified-search-section-notes" style={styles.sectionBlock}>
            {scope === 'all'
              ? renderGroupHeader({
                  id: 'notes',
                  label: 'Notes',
                  icon: <NotebookPen size={14} color={colors.textSecondary} strokeWidth={1.85} />,
                  showSeeAll: visibleNotes.length > 0,
                })
              : null}
            {renderSectionError('notes', onlineErrors?.notes)}
            {visibleNotes.map(renderNoteRow)}
            {renderLoadMore({
              id: 'notes',
              label: 'Notes',
              hasMore: notesHasMore,
              loading: loadingMoreNotes,
              error:
                loadMoreNotesError && loadMoreNotesError.key === notesResetKey
                  ? loadMoreNotesError.message
                  : null,
              onPress: () => void handleLoadMoreNotes(),
            })}
          </View>
        ) : null}

        {showDriveGroup && (visibleDrive.length > 0 || onlineErrors?.drive) ? (
          <View testID="unified-search-section-drive" style={styles.sectionBlock}>
            {scope === 'all'
              ? renderGroupHeader({
                  id: 'drive',
                  label: 'Drive',
                  icon: <FolderOpen size={14} color={colors.textSecondary} strokeWidth={1.85} />,
                  showSeeAll: visibleDrive.length > 0,
                })
              : null}
            {renderSectionError('drive', onlineErrors?.drive)}
            {visibleDrive.map(renderDriveRow)}
            {renderLoadMore({
              id: 'drive',
              label: 'Drive',
              hasMore: driveHasMore,
              loading: loadingMoreDrive,
              error:
                loadMoreDriveError && loadMoreDriveError.key === driveResetKey
                  ? loadMoreDriveError.message
                  : null,
              onPress: () => void handleLoadMoreDrive(),
            })}
          </View>
        ) : null}

        {!isLoadingResults && totalShown === 0 && !hasAnyError ? (
          <View testID="unified-search-no-results" style={styles.centeredEmpty}>
            <Text style={[typography.body, { color: colors.textSecondary, textAlign: 'center' }]}>
              No matching results
            </Text>
            <Text style={[typography.caption, { color: colors.textMuted, textAlign: 'center' }]}>
              {isOffline
                ? 'Offline, search covers what is saved on this device: Email, Contacts, Calendar, Tasks, Note text, and Drive names and tags.'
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
    ) : selectedItem.kind === 'contact' ? (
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
        onOpenMailMessage={(hit) => handleOpenEmailResult(normalizeOnlineMailHit(hit))}
      />
    ) : selectedItem.kind === 'calendar' ? (
      <Suspense fallback={<LazyDetailFallback />}>
        <LazyCalendarEventDetailPane
          key={`search-calendar-${selectedItem.item.eventId}-${selectedItem.item.recurrenceId}`}
          eventId={selectedItem.item.eventId}
          recurrenceId={selectedItem.item.recurrenceId || null}
          eventDocument={
            isOffline ? buildFallbackOfflineCalendarDocument(selectedItem.item) : undefined
          }
          calendars={calendars}
          apiClient={apiClient}
          isOffline={isOffline}
          instanceUrl={resolvedInstanceUrl}
          presentation="panel"
          onDeleted={() => setSelectedItem(null)}
        />
      </Suspense>
    ) : (
      <Suspense fallback={<LazyDetailFallback />}>
        <LazyTaskDetailPane
          key={`search-task-${selectedItem.item.taskId}`}
          task={isOffline ? buildFallbackOfflineTaskResource(selectedItem.item) : undefined}
          taskIdOrRef={isOffline ? undefined : selectedItem.item.ref || selectedItem.item.taskId}
          stages={taskStages}
          today={todayYmd}
          timezone={timezone}
          presentation="panel"
          apiClient={apiClient}
          cacheStore={cacheStore}
          isOffline={isOffline}
          onPressTag={(tag) => {
            const normalized = tag.trim().replace(/^#+/, '');
            if (normalized) {
              setScope('all');
              setQuery(`#${normalized}`);
              setDebouncedQuery(`#${normalized}`);
            }
          }}
          onOpenLink={(link) => {
            if (link.status === 'deleted' || link.kind === 'note' || link.kind === 'file') {
              return;
            }
            const targetId =
              link.kind === 'task' ? link.task_ref || link.target_id : link.target_id;
            openInAppLink(
              `outpost-item://${encodeURIComponent(link.kind)}/${encodeURIComponent(targetId)}`,
              { label: link.title },
            );
            onClose();
          }}
          onTaskDeleted={() => setSelectedItem(null)}
          testID="unified-search-task-detail"
        />
      </Suspense>
    )
  ) : (
    <View testID="unified-search-empty-detail" style={styles.centeredEmpty}>
      <Search size={24} color={colors.textMuted} strokeWidth={1.6} />
      <Text style={[typography.secondary, { color: colors.textMuted }]}>
        Select a result to preview
      </Text>
    </View>
  );

  const renderTabletTwoPane = () => {
    const resolvedListWidth = Math.max(
      chromeMetrics.listPaneMinWidth,
      Math.min(360, Math.round(layout.windowWidth * 0.36)),
    );
    const sheetShadow = shadowTokenToStyle(shadows.shadowSheet);

    // 1. Inset & Cards: two distinct elevated rounded sheets on bgChrome separated by 12pt gap.
    if (isTabletInset) {
      return (
        <View
          testID="unified-search-two-pane"
          style={[
            styles.tabletTwoPaneRow,
            {
              backgroundColor: colors.bgChrome,
              padding: allSurfaceMetrics.inset.workSurfaceMargin,
              gap: spacing.md,
            },
          ]}
        >
          <View
            testID="unified-search-two-pane-list-pane"
            style={[
              styles.paneBase,
              {
                width: resolvedListWidth,
                flex: 0,
                backgroundColor: colors.bgCanvas,
                borderRadius: allSurfaceMetrics.inset.workSurfaceRadius,
                borderWidth: 1,
                borderColor: colors.borderHairline,
                overflow: 'hidden',
              },
              sheetShadow,
            ]}
          >
            {listPane}
          </View>
          <View
            testID="unified-search-two-pane-detail-pane"
            style={[
              styles.paneBase,
              {
                flex: 1,
                backgroundColor: colors.bgCanvas,
                borderRadius: allSurfaceMetrics.inset.workSurfaceRadius,
                borderWidth: 1,
                borderColor: colors.borderHairline,
                overflow: 'hidden',
              },
              sheetShadow,
            ]}
          >
            {detailPane}
          </View>
        </View>
      );
    }

    // 2. Inset & Flat (`hybrid`): one floating rounded work sheet divided internally by a 1px vertical hairline.
    if (isTabletHybrid) {
      return (
        <View
          testID="unified-search-two-pane"
          style={[
            styles.tabletTwoPaneRow,
            {
              backgroundColor: colors.bgChrome,
              padding: allSurfaceMetrics.hybrid.workSurfaceMargin,
            },
          ]}
        >
          <View
            testID="unified-search-hybrid-sheet"
            style={[
              styles.hybridSheet,
              {
                backgroundColor: colors.bgCanvas,
                borderRadius: allSurfaceMetrics.hybrid.workSurfaceRadius,
                borderWidth: 1,
                borderColor: colors.borderHairline,
                overflow: 'hidden',
              },
              sheetShadow,
            ]}
          >
            <View
              testID="unified-search-two-pane-list-pane"
              style={[styles.paneBase, { width: resolvedListWidth, flex: 0 }]}
            >
              {listPane}
            </View>
            <HairlineDivider
              orientation="vertical"
              testID="unified-search-two-pane-divider"
            />
            <View
              testID="unified-search-two-pane-detail-pane"
              style={[styles.paneBase, { flex: 1 }]}
            >
              {detailPane}
            </View>
          </View>
        </View>
      );
    }

    // 3. Flat Architectural (`flat`): full-bleed panes separated by sharp 1px vertical hairline.
    return (
      <View
        testID="unified-search-two-pane"
        style={[
          styles.tabletTwoPaneRow,
          {
            padding: 0,
            backgroundColor: colors.bgCanvas,
          },
        ]}
      >
        <View
          testID="unified-search-two-pane-list-pane"
          style={[
            styles.paneBase,
            {
              width: resolvedListWidth,
              flex: 0,
              backgroundColor: colors.bgSidebar,
            },
          ]}
        >
          {listPane}
        </View>
        <HairlineDivider
          orientation="vertical"
          testID="unified-search-two-pane-divider"
        />
        <View
          testID="unified-search-two-pane-detail-pane"
          style={[
            styles.paneBase,
            {
              flex: 1,
              backgroundColor: colors.bgCanvas,
            },
          ]}
        >
          {detailPane}
        </View>
      </View>
    );
  };

  const renderFilterChip = (chip: {
    readonly key: string;
    readonly testID: string;
    readonly label: string;
    readonly active: boolean;
    readonly onPress: () => void;
  }) => (
    <Pressable
      key={chip.key}
      testID={chip.testID}
      onPress={chip.onPress}
      accessibilityRole="button"
      accessibilityLabel={chip.label}
      accessibilityState={{ selected: chip.active }}
      style={[
        styles.filterChip,
        {
          borderRadius: chipCornerRadius,
          borderColor: chip.active ? colors.selectionBorder : colors.borderHairline,
          backgroundColor: chip.active ? colors.selectionBg : colors.bgCanvas,
        },
      ]}
    >
      <Text
        style={[
          typography.caption,
          {
            color: chip.active ? colors.accentText : colors.textSecondary,
            fontWeight: chip.active ? '600' : '500',
          },
        ]}
      >
        {chip.label}
      </Text>
    </Pressable>
  );

  const placeholderText =
    scope === 'email'
      ? 'Search Email (e.g. from:alice)'
      : scope === 'contacts'
        ? 'Search Contacts'
        : scope === 'calendar'
          ? 'Search Calendar events'
          : scope === 'tasks'
            ? 'Search Tasks (e.g. T-12, #tag)'
            : scope === 'notes'
              ? 'Search Notes (e.g. #tag)'
              : scope === 'drive'
                ? 'Search Drive files and folders'
                : 'Search everything';

  return (
    <View
      testID="unified-search-screen"
      style={[
        styles.root,
        {
          backgroundColor: colors.bgChrome,
          paddingTop: insets.top,
          paddingBottom: insets.bottom,
          paddingLeft: insets.left,
          paddingRight: insets.right,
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
            paddingHorizontal: activeSurfaceMetrics.contentPaddingHorizontal,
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
              { borderRadius: isTabletFlat ? radii.xs : radii.sm },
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
                borderRadius: isTabletFlat ? radii.xs : radii.md,
              },
            ]}
          >
            <Search size={16} color={colors.textMuted} strokeWidth={1.85} />
            <SingleLineSearchInput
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

        {/* Scope chips: All, Email, Contacts, Calendar, Tasks, Notes, Drive */}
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
                    borderRadius: chipCornerRadius,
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

        {/* Per-scope filter chips: Email */}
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
                  borderRadius: chipCornerRadius,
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
                  borderRadius: chipCornerRadius,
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
                  borderRadius: chipCornerRadius,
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

        {/* Per-scope filter chips: Contacts */}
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
                  borderRadius: chipCornerRadius,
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
                  borderRadius: chipCornerRadius,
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

        {/* Per-scope filter chips: Calendar (Calendar picker + Date range chips) */}
        {scope === 'calendar' ? (
          <View style={styles.calendarFiltersWrap}>
            <ScrollView
              testID="unified-search-calendar-filters"
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.chipRow}
            >
              <Pressable
                testID="unified-search-filter-calendar"
                onPress={() => setPickerModal('calendar')}
                accessibilityRole="button"
                accessibilityLabel={
                  selectedCalendar ? `Calendar: ${selectedCalendar.name}` : 'Calendar'
                }
                accessibilityState={{ selected: Boolean(selectedCalendar) }}
                style={[
                  styles.filterChip,
                  {
                    borderRadius: chipCornerRadius,
                    borderColor: selectedCalendar
                      ? colors.selectionBorder
                      : colors.borderHairline,
                    backgroundColor: selectedCalendar
                      ? colors.selectionBg
                      : colors.bgCanvas,
                  },
                ]}
              >
                <CalendarDays
                  size={12}
                  color={selectedCalendar ? colors.accentText : colors.textSecondary}
                />
                <Text
                  style={[
                    typography.caption,
                    {
                      color: selectedCalendar ? colors.accentText : colors.textSecondary,
                      fontWeight: selectedCalendar ? '600' : '500',
                    },
                  ]}
                >
                  {selectedCalendar ? selectedCalendar.name : 'Calendar'}
                </Text>
                <ChevronDown
                  size={12}
                  color={selectedCalendar ? colors.accentText : colors.textSecondary}
                />
              </Pressable>

              {CALENDAR_DATE_RANGE_OPTIONS.map((opt) => {
                const active = calendarFilters.dateRange === opt.id;
                return (
                  <Pressable
                    key={opt.id}
                    testID={`unified-search-filter-cal-range-${opt.id}`}
                    onPress={() =>
                      setCalendarFilters((prev) => ({
                        ...prev,
                        dateRange: opt.id,
                      }))
                    }
                    accessibilityRole="button"
                    accessibilityLabel={opt.label}
                    accessibilityState={{ selected: active }}
                    style={[
                      styles.filterChip,
                      {
                        borderRadius: chipCornerRadius,
                        borderColor: active
                          ? colors.selectionBorder
                          : colors.borderHairline,
                        backgroundColor: active ? colors.selectionBg : colors.bgCanvas,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        typography.caption,
                        {
                          color: active ? colors.accentText : colors.textSecondary,
                          fontWeight: active ? '600' : '500',
                        },
                      ]}
                    >
                      {opt.label}
                    </Text>
                  </Pressable>
                );
              })}
            </ScrollView>

            {calendarFilters.dateRange === 'custom' ? (
              <View testID="unified-search-cal-custom-row" style={styles.customRangeWrap}>
                <View style={styles.customRangeInputs}>
                  <Pressable
                    testID="unified-search-cal-custom-start-button"
                    onPress={() => setCustomDatePickerTarget('start')}
                    accessibilityRole="button"
                    accessibilityLabel={
                      calendarFilters.customStart
                        ? `Start date: ${calendarFilters.customStart}`
                        : 'Choose start date'
                    }
                    style={({ pressed }) => [
                      styles.customDateButton,
                      {
                        backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
                        borderColor: resolvedCalendarRange.error
                          ? colors.statusErr
                          : calendarFilters.customStart
                            ? colors.selectionBorder
                            : colors.borderHairline,
                        borderRadius: isTabletFlat ? radii.xs : radii.sm,
                      },
                    ]}
                  >
                    <CalendarDays size={13} color={colors.textMuted} strokeWidth={1.85} />
                    <Text
                      numberOfLines={1}
                      style={[
                        typography.caption,
                        {
                          flex: 1,
                          color: calendarFilters.customStart
                            ? colors.textPrimary
                            : colors.textMuted,
                        },
                      ]}
                    >
                      {calendarFilters.customStart || 'Start date'}
                    </Text>
                  </Pressable>
                  <Text style={[typography.caption, { color: colors.textMuted }]}>to</Text>
                  <Pressable
                    testID="unified-search-cal-custom-end-button"
                    onPress={() => setCustomDatePickerTarget('end')}
                    accessibilityRole="button"
                    accessibilityLabel={
                      calendarFilters.customEnd
                        ? `End date: ${calendarFilters.customEnd}`
                        : 'Choose end date'
                    }
                    style={({ pressed }) => [
                      styles.customDateButton,
                      {
                        backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
                        borderColor: resolvedCalendarRange.error
                          ? colors.statusErr
                          : calendarFilters.customEnd
                            ? colors.selectionBorder
                            : colors.borderHairline,
                        borderRadius: isTabletFlat ? radii.xs : radii.sm,
                      },
                    ]}
                  >
                    <CalendarDays size={13} color={colors.textMuted} strokeWidth={1.85} />
                    <Text
                      numberOfLines={1}
                      style={[
                        typography.caption,
                        {
                          flex: 1,
                          color: calendarFilters.customEnd
                            ? colors.textPrimary
                            : colors.textMuted,
                        },
                      ]}
                    >
                      {calendarFilters.customEnd || 'End date'}
                    </Text>
                  </Pressable>
                  {calendarFilters.customStart || calendarFilters.customEnd ? (
                    <Pressable
                      testID="unified-search-cal-custom-clear"
                      onPress={() =>
                        setCalendarFilters((prev) => ({
                          ...prev,
                          customStart: '',
                          customEnd: '',
                        }))
                      }
                      accessibilityRole="button"
                      accessibilityLabel="Clear custom dates"
                      style={styles.clearInputButton}
                    >
                      <X size={14} color={colors.textMuted} strokeWidth={1.9} />
                    </Pressable>
                  ) : null}
                </View>
                {resolvedCalendarRange.error ? (
                  <Text
                    testID="unified-search-cal-range-error"
                    style={[typography.caption, { color: colors.statusErr }]}
                  >
                    {resolvedCalendarRange.error}
                  </Text>
                ) : null}
              </View>
            ) : null}
          </View>
        ) : null}

        {/* Per-scope filter chips: Tasks (all 9 web-parity filter chips) */}
        {scope === 'tasks' ? (
          <ScrollView
            testID="unified-search-tasks-filters"
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.chipRow}
          >
            {TASKS_FILTER_CHIPS.map((chip) => {
              const active = tasksFilters[chip.key];
              return (
                <Pressable
                  key={chip.key}
                  testID={chip.testID}
                  onPress={() =>
                    setTasksFilters((prev) => toggleTasksFilter(prev, chip.key))
                  }
                  accessibilityRole="button"
                  accessibilityLabel={chip.label}
                  accessibilityState={{ selected: active }}
                  style={[
                    styles.filterChip,
                    {
                      borderRadius: chipCornerRadius,
                      borderColor: active
                        ? colors.selectionBorder
                        : colors.borderHairline,
                      backgroundColor: active ? colors.selectionBg : colors.bgCanvas,
                    },
                  ]}
                >
                  <Text
                    style={[
                      typography.caption,
                      {
                        color: active ? colors.accentText : colors.textSecondary,
                        fontWeight: active ? '600' : '500',
                      },
                    ]}
                  >
                    {chip.label}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>
        ) : null}

        {/* Per-scope filter chips: Notes (sort + tags from the current results) */}
        {scope === 'notes' ? (
          <ScrollView
            testID="unified-search-notes-filters"
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.chipRow}
          >
            {NOTES_SORT_OPTIONS.map((option) =>
              renderFilterChip({
                key: `sort-${option.id}`,
                testID: `unified-search-filter-note-sort-${option.id}`,
                label: option.label,
                active: notesFilters.sort === option.id,
                onPress: () => setNotesFilters((prev) => ({ ...prev, sort: option.id })),
              }),
            )}
            {noteTagChips.length > 0 ? (
              <View style={[styles.chipDivider, { backgroundColor: colors.borderHairline }]} />
            ) : null}
            {noteTagChips.map((tag) =>
              renderFilterChip({
                key: `tag-${tag}`,
                testID: `unified-search-filter-note-tag-${tag}`,
                label: `#${tag}`,
                active: notesFilters.tag === tag,
                onPress: () =>
                  setNotesFilters((prev) => ({ ...prev, tag: prev.tag === tag ? null : tag })),
              }),
            )}
          </ScrollView>
        ) : null}

        {/* Per-scope filter chips: Drive (Starred + one file type) */}
        {scope === 'drive' ? (
          <ScrollView
            testID="unified-search-drive-filters"
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.chipRow}
          >
            {renderFilterChip({
              key: 'starred',
              testID: 'unified-search-filter-drive-starred',
              label: 'Starred',
              active: driveFilters.starred,
              onPress: () => setDriveFilters((prev) => ({ ...prev, starred: !prev.starred })),
            })}
            {DRIVE_TYPE_FILTER_OPTIONS.map((option) =>
              renderFilterChip({
                key: `type-${option.id}`,
                testID: `unified-search-filter-drive-type-${option.id}`,
                label: option.label,
                active: driveFilters.type === option.id,
                onPress: () =>
                  setDriveFilters((prev) => ({
                    ...prev,
                    type: prev.type === option.id ? null : option.id,
                  })),
              }),
            )}
          </ScrollView>
        ) : null}
      </View>

      {/* Main content area: 2-pane on tablets (>=800pt) across all 3 Surface styles, 1-pane on phones */}
      <View style={styles.body}>
        {layout.paneCount === 2 && !layout.isPhone ? (
          renderTabletTwoPane()
        ) : (
          <TwoPaneLayout
            testID="unified-search-two-pane"
            listPane={listPane}
            detailPane={detailPane}
            hasSelection={selectedItem !== null}
            isDetailOpen={isDetailOpen}
            onBack={handleBackFromDetail}
            backLabel="Back to results"
          />
        )}
      </View>

      {/* Native CalendarDatePickerModal for Custom Calendar date range */}
      <CalendarDatePickerModal
        testID="unified-search-cal-date-picker-modal"
        visible={customDatePickerTarget !== null}
        title={customDatePickerTarget === 'start' ? 'Start date' : 'End date'}
        value={
          customDatePickerTarget === 'start'
            ? calendarFilters.customStart || todayYmd
            : calendarFilters.customEnd || calendarFilters.customStart || todayYmd
        }
        weekStart={weekStart}
        onSelect={(dateKey) => {
          setCalendarFilters((prev) =>
            customDatePickerTarget === 'start'
              ? { ...prev, customStart: dateKey }
              : { ...prev, customEnd: dateKey },
          );
        }}
        onClose={() => setCustomDatePickerTarget(null)}
      />

      {/* Address Book / Contact Group / Calendar picker modal */}
      <Modal
        visible={pickerModal !== null}
        transparent
        animationType="fade"
        supportedOrientations={MODAL_SUPPORTED_ORIENTATIONS}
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
                : pickerModal === 'group'
                  ? 'unified-search-group-picker'
                  : 'unified-search-calendar-picker'
            }
            style={[
              styles.pickerSheet,
              {
                backgroundColor: colors.bgElevated,
                borderColor: colors.borderHairline,
                borderRadius: isTabletFlat ? radii.none : radii.lg,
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
                {pickerModal === 'book'
                  ? 'Address Book'
                  : pickerModal === 'group'
                    ? 'Contact Group'
                    : 'Calendar'}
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
                    <Text style={[typography.body, { flex: 1, color: colors.textPrimary }]}>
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
                      <Text style={[typography.body, { flex: 1, color: colors.textPrimary }]}>
                        {book.name}
                      </Text>
                      {contactsFilters.addressBookId === book.id ? (
                        <Check size={16} color={colors.accentText} />
                      ) : null}
                    </Pressable>
                  ))}
                </>
              ) : pickerModal === 'group' ? (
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
                    <Text style={[typography.body, { flex: 1, color: colors.textPrimary }]}>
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
              ) : (
                <>
                  <Pressable
                    testID="unified-search-calendar-option-all"
                    onPress={() => handleSelectCalendarFilter(null)}
                    accessibilityRole="button"
                    style={[
                      styles.pickerOption,
                      { borderBottomColor: colors.borderHairline },
                    ]}
                  >
                    <CalendarDays size={15} color={colors.textSecondary} />
                    <Text style={[typography.body, { flex: 1, color: colors.textPrimary }]}>
                      All Calendars
                    </Text>
                    {!calendarFilters.calendarId ? (
                      <Check size={16} color={colors.accentText} />
                    ) : null}
                  </Pressable>
                  {calendars.map((cal) => (
                    <Pressable
                      key={cal.id}
                      testID={`unified-search-calendar-option-${cal.id}`}
                      onPress={() => handleSelectCalendarFilter(cal.id)}
                      accessibilityRole="button"
                      style={[
                        styles.pickerOption,
                        { borderBottomColor: colors.borderHairline },
                      ]}
                    >
                      <View
                        style={[
                          styles.swatchDot,
                          { backgroundColor: cal.color || colors.accent },
                        ]}
                      />
                      <Text style={[typography.body, { flex: 1, color: colors.textPrimary }]}>
                        {cal.name}
                      </Text>
                      {calendarFilters.calendarId === cal.id ? (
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
  },
  chipDivider: {
    width: StyleSheet.hairlineWidth,
    alignSelf: 'stretch',
    marginVertical: 6,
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
  calendarFiltersWrap: {
    gap: 6,
  },
  customRangeWrap: {
    gap: 4,
  },
  customRangeInputs: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  customDateButton: {
    flex: 1,
    minHeight: 36,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 6,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  body: {
    flex: 1,
    minHeight: 0,
    minWidth: 0,
  },
  tabletTwoPaneRow: {
    flex: 1,
    flexDirection: 'row',
    minHeight: 0,
    minWidth: 0,
  },
  hybridSheet: {
    flex: 1,
    flexDirection: 'row',
    minHeight: 0,
    minWidth: 0,
  },
  paneBase: {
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
  sectionErrorBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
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
  itemBadgeIcon: {
    width: 34,
    height: 34,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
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
  loadMoreButton: {
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  loadMoreErrorText: {
    paddingHorizontal: 16,
    paddingVertical: 6,
    textAlign: 'center',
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
