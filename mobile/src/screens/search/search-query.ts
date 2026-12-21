import {
  requireData,
  type components,
  type OutpostApiClient,
} from '@outpost/api-client';

import type { ShellRouteId, WorkspaceLinkTarget } from '@/navigation';
import type {
  CacheStore,
  CalendarSearchHit as OfflineCalendarSearchHit,
  ContactSearchHit as OfflineContactSearchHit,
  MailSearchHit as OfflineMailSearchHit,
  RecentSearchScope,
  TaskSearchHit as OfflineTaskSearchHit,
  TaskSearchPriority,
} from '@/storage';

import {
  buildOnlineDriveQuery,
  EMPTY_DRIVE_FILTERS,
  EMPTY_NOTES_FILTERS,
  hasActiveDriveFilters,
  hasActiveNotesFilters,
  normalizeOnlineDriveHit,
  normalizeOnlineNoteHit,
  searchDriveOnline,
  searchNotesOnline,
  type DriveFilterState,
  type NotesFilterState,
  type UnifiedDriveResultItem,
  type UnifiedNoteResultItem,
} from './notes-drive-search';

export type OnlineMailSearchHit = components['schemas']['MailSearchHit'];
export type OnlineMailSearchResults = components['schemas']['MailSearchResults'];
export type OnlineContactSearchHit = components['schemas']['ContactSearchHit'];
export type OnlineContactSearchResults = components['schemas']['ContactSearchResults'];
export type OnlineCalendarSearchHit = components['schemas']['CalendarSearchHit'];
export type OnlineCalendarSearchResults = components['schemas']['CalendarSearchResults'];
export type OnlineTaskSearchHit = components['schemas']['TaskSearchHit'];
export type OnlineTaskSearchResults = components['schemas']['TaskSearchResults'];
export type SearchCalendarResource = components['schemas']['CalendarResource'];
export type SearchTaskStageResource = components['schemas']['ColumnResource'];
export type SearchUserPreferences = components['schemas']['Preferences'];
export type SearchCalendarEventDocument = components['schemas']['CalendarEventDocument'];
export type SearchTaskResource = components['schemas']['TaskResource'];
export type MailRemoteSearchResult = components['schemas']['MailRemoteSearchResult'];
export type MailRemoteSearchAccount = components['schemas']['MailRemoteSearchAccount'];
export type SearchSenderPhoto = components['schemas']['SenderPhoto'];
export type SearchSenderPhotosRecord = Readonly<Record<string, SearchSenderPhoto>>;
export type HighlightedText = components['schemas']['HighlightedText'];

/**
 * All six Apps appear as Unified Search scopes (Wave 2 `#1127` + Wave 3 Notes & Drive `#1158`).
 */
export type UnifiedSearchScope =
  | 'all'
  | 'email'
  | 'contacts'
  | 'calendar'
  | 'tasks'
  | 'notes'
  | 'drive';

export const UNIFIED_SEARCH_SCOPES: readonly UnifiedSearchScope[] = [
  'all',
  'email',
  'contacts',
  'calendar',
  'tasks',
  'notes',
  'drive',
] as const;

export const UNIFIED_SEARCH_SCOPE_LABELS: Readonly<Record<UnifiedSearchScope, string>> = {
  all: 'All',
  email: 'Email',
  contacts: 'Contacts',
  calendar: 'Calendar',
  tasks: 'Tasks',
  notes: 'Notes',
  drive: 'Drive',
};

/** Maximum hits shown per App group when the active scope is `All`. */
export const ALL_SCOPE_PREVIEW_LIMIT = 5;

/** Page size when viewing full single-App search results. */
export const FULL_SCOPE_PAGE_LIMIT = 25;

/** Maximum Calendar date range window accepted by `/api/v1/calendar/search`. */
export const MAX_CALENDAR_SEARCH_RANGE_DAYS = 93;

export interface MailFilterState {
  readonly unread: boolean;
  readonly starred: boolean;
  readonly hasAttachment: boolean;
}

export const EMPTY_MAIL_FILTERS: MailFilterState = {
  unread: false,
  starred: false,
  hasAttachment: false,
};

export interface ContactsFilterState {
  readonly addressBookId: string | null;
  readonly groupId: string | null;
}

export const EMPTY_CONTACTS_FILTERS: ContactsFilterState = {
  addressBookId: null,
  groupId: null,
};

export type CalendarDateRangePreset =
  | 'any'
  | 'today'
  | 'this_week'
  | 'next_30_days'
  | 'past_30_days'
  | 'custom';

export interface CalendarDateRangeOption {
  readonly id: CalendarDateRangePreset;
  readonly label: string;
}

export const CALENDAR_DATE_RANGE_OPTIONS: readonly CalendarDateRangeOption[] = [
  { id: 'any', label: 'Any time' },
  { id: 'today', label: 'Today' },
  { id: 'this_week', label: 'This week' },
  { id: 'next_30_days', label: 'Next 30 days' },
  { id: 'past_30_days', label: 'Past 30 days' },
  { id: 'custom', label: 'Custom' },
] as const;

export interface CalendarFilterState {
  readonly calendarId: string | null;
  readonly dateRange: CalendarDateRangePreset;
  /** Inclusive custom start date (`YYYY-MM-DD`) when `dateRange === 'custom'`. */
  readonly customStart: string;
  /** Inclusive custom end date (`YYYY-MM-DD`) when `dateRange === 'custom'`. */
  readonly customEnd: string;
}

export const EMPTY_CALENDAR_FILTERS: CalendarFilterState = {
  calendarId: null,
  dateRange: 'any',
  customStart: '',
  customEnd: '',
};

export interface ResolvedCalendarDateRange {
  readonly range: { readonly start: string; readonly end: string } | null;
  readonly error: string | null;
}

export interface TasksFilterState {
  readonly dueToday: boolean;
  readonly overdue: boolean;
  readonly highPriority: boolean;
  readonly open: boolean;
  readonly done: boolean;
  readonly blocked: boolean;
  readonly recurring: boolean;
  readonly archive: boolean;
  readonly trash: boolean;
}

export type TasksFilterKey = keyof TasksFilterState;

export const EMPTY_TASKS_FILTERS: TasksFilterState = {
  dueToday: false,
  overdue: false,
  highPriority: false,
  open: false,
  done: false,
  blocked: false,
  recurring: false,
  archive: false,
  trash: false,
};

export interface TasksFilterChipDef {
  readonly key: TasksFilterKey;
  readonly label: string;
  readonly testID: string;
  readonly operatorToken: string;
}

export const TASKS_FILTER_CHIPS: readonly TasksFilterChipDef[] = [
  {
    key: 'dueToday',
    label: 'Due today',
    testID: 'unified-search-filter-task-due-today',
    operatorToken: 'due:today',
  },
  {
    key: 'overdue',
    label: 'Overdue',
    testID: 'unified-search-filter-task-overdue',
    operatorToken: 'due:overdue',
  },
  {
    key: 'highPriority',
    label: 'High priority',
    testID: 'unified-search-filter-task-high-priority',
    operatorToken: 'priority:high',
  },
  {
    key: 'open',
    label: 'Open',
    testID: 'unified-search-filter-task-open',
    operatorToken: 'is:open',
  },
  {
    key: 'done',
    label: 'Done',
    testID: 'unified-search-filter-task-done',
    operatorToken: 'is:done',
  },
  {
    key: 'blocked',
    label: 'Blocked',
    testID: 'unified-search-filter-task-blocked',
    operatorToken: 'is:blocked',
  },
  {
    key: 'recurring',
    label: 'Recurring',
    testID: 'unified-search-filter-task-recurring',
    operatorToken: 'is:recurring',
  },
  {
    key: 'archive',
    label: 'Archive',
    testID: 'unified-search-filter-task-archive',
    operatorToken: 'in:archive',
  },
  {
    key: 'trash',
    label: 'Trash',
    testID: 'unified-search-filter-task-trash',
    operatorToken: 'in:trash',
  },
] as const;

export interface ParsedOfflineMailQuery {
  readonly textQuery: string;
  readonly unreadOnly: boolean;
  readonly starredOnly: boolean;
  readonly hasAttachmentsOnly: boolean;
  readonly fromFilter: string | null;
}

export interface ParsedOfflineTasksQuery {
  readonly textQuery: string;
  readonly dueToday: boolean;
  readonly overdue: boolean;
  readonly highPriority: boolean;
  readonly priority: TaskSearchPriority | undefined;
  readonly openOnly: boolean;
  readonly doneOnly: boolean;
  readonly blockedOnly: boolean;
  readonly recurringOnly: boolean;
  readonly inArchive: boolean;
  readonly inTrash: boolean;
  readonly tags: readonly string[];
}

export interface HighlightSegment {
  readonly text: string;
  readonly highlighted: boolean;
}

export interface RemoteSearchFormattedStatus {
  readonly summary: string | null;
  readonly problems: readonly { readonly id: string; readonly text: string }[];
}

export interface UnifiedMailResultItem {
  readonly messageId: string;
  readonly threadId: string;
  readonly accountId: string;
  readonly folderId: string;
  readonly folderName: string;
  readonly folderRole: string;
  readonly subject: string;
  readonly subjectHighlight?: HighlightedText | null;
  readonly senderName: string;
  readonly senderAddress: string;
  readonly snippet: string;
  readonly excerptHighlight?: HighlightedText | null;
  readonly dateIso: string;
  readonly isRead: boolean;
  readonly isStarred: boolean;
  readonly hasAttachments: boolean;
  readonly source: 'online' | 'offline';
}

export interface UnifiedContactResultItem {
  readonly contactId: string;
  readonly addressBookId: string;
  readonly addressBookName: string;
  readonly displayName: string;
  readonly nameHighlight?: HighlightedText | null;
  readonly organization: string;
  readonly emails: readonly string[];
  readonly phones: readonly string[];
  readonly snippetHighlight?: HighlightedText | null;
  readonly trashed: boolean;
  readonly source: 'online' | 'offline';
}

export interface UnifiedCalendarResultItem {
  readonly eventId: string;
  readonly recurrenceId: string;
  readonly calendarId: string;
  readonly calendarName: string;
  readonly summary: string;
  readonly summaryHighlight?: HighlightedText | null;
  readonly start: string;
  readonly end?: string;
  readonly allDay?: boolean;
  readonly location?: string;
  readonly description?: string;
  readonly snippetHighlight?: HighlightedText | null;
  readonly recurring: boolean;
  readonly trashed: boolean;
  readonly uid?: string;
  readonly source: 'online' | 'offline';
}

export interface UnifiedTaskResultItem {
  readonly taskId: string;
  readonly taskNumber?: number;
  readonly ref: string;
  readonly parentId?: string | null;
  readonly parentRef?: string | null;
  readonly parentTitle?: string;
  readonly columnId: string;
  readonly columnName: string;
  readonly columnRole?: string;
  readonly title: string;
  readonly titleHighlight?: HighlightedText | null;
  readonly description?: string;
  readonly excerptHighlight?: HighlightedText | null;
  readonly priority: TaskSearchPriority;
  readonly dueDate?: string | null;
  readonly dueTime?: string | null;
  readonly startDate?: string | null;
  readonly returnDate?: string | null;
  readonly completedAt?: string | null;
  readonly archivedAt?: string | null;
  readonly deletedAt?: string | null;
  readonly hasRecurrence: boolean;
  readonly isDone: boolean;
  readonly isBlocked: boolean;
  readonly pinned?: boolean;
  readonly tags: readonly string[];
  readonly source: 'online' | 'offline';
}

export interface OnlineUnifiedScopeSlice<T> {
  readonly items: readonly T[];
  readonly hasMore: boolean;
  readonly nextCursor: string | null;
  readonly incomplete?: boolean;
}

export interface OnlineUnifiedSearchErrors {
  readonly email?: string;
  readonly contacts?: string;
  readonly calendar?: string;
  readonly tasks?: string;
  readonly notes?: string;
  readonly drive?: string;
}

export interface OnlineUnifiedSearchResult {
  readonly mail: OnlineUnifiedScopeSlice<UnifiedMailResultItem>;
  readonly contacts: OnlineUnifiedScopeSlice<UnifiedContactResultItem>;
  readonly calendar: OnlineUnifiedScopeSlice<UnifiedCalendarResultItem>;
  readonly tasks: OnlineUnifiedScopeSlice<UnifiedTaskResultItem>;
  readonly notes: OnlineUnifiedScopeSlice<UnifiedNoteResultItem>;
  readonly drive: OnlineUnifiedScopeSlice<UnifiedDriveResultItem>;
  readonly errors: OnlineUnifiedSearchErrors;
}

/**
 * Maps the currently active shell route to the default Unified Search scope: each App
 * opens search scoped to itself, and Settings opens it scoped to `all`.
 */
export function resolveDefaultSearchScope(activeRoute: ShellRouteId): UnifiedSearchScope {
  return activeRoute === 'settings' ? 'all' : activeRoute;
}

export function toRecentSearchScope(scope: UnifiedSearchScope): RecentSearchScope {
  return scope === 'email' ? 'mail' : scope;
}

export function fromRecentSearchScope(scope: RecentSearchScope): UnifiedSearchScope {
  return scope === 'mail' ? 'email' : scope;
}

function hasOperatorToken(tokens: readonly string[], targets: readonly string[]): boolean {
  const loweredTargets = new Set(targets.map((t) => t.toLowerCase()));
  return tokens.some((token) => loweredTargets.has(token.toLowerCase()));
}

const CIVIL_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isValidCivilDateYmd(value: string): boolean {
  const match = CIVIL_DATE_RE.exec(value.trim());
  if (!match) {
    return false;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const check = new Date(Date.UTC(year, month - 1, day));
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() === month - 1 &&
    check.getUTCDate() === day
  );
}

function parseCivilDateUtcMs(dateYmd: string): number {
  const match = CIVIL_DATE_RE.exec(dateYmd.trim());
  if (!match) {
    return Number.NaN;
  }
  return Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
}

export function addCivilDays(dateYmd: string, deltaDays: number): string {
  const ms = parseCivilDateUtcMs(dateYmd);
  if (Number.isNaN(ms)) {
    return dateYmd;
  }
  const next = new Date(ms + deltaDays * 86_400_000);
  const yyyy = String(next.getUTCFullYear()).padStart(4, '0');
  const mm = String(next.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(next.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function diffCivilDays(startYmd: string, endYmd: string): number {
  const a = parseCivilDateUtcMs(startYmd);
  const b = parseCivilDateUtcMs(endYmd);
  if (Number.isNaN(a) || Number.isNaN(b)) {
    return 0;
  }
  return Math.round((b - a) / 86_400_000);
}

export function getTodayCivilDate(timezone: string, now: Date = new Date()): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(now);
    const year = parts.find((p) => p.type === 'year')?.value;
    const month = parts.find((p) => p.type === 'month')?.value;
    const day = parts.find((p) => p.type === 'day')?.value;
    if (year && month && day) {
      return `${year}-${month}-${day}`;
    }
  } catch {
    // Fall back to UTC civil date below.
  }
  return now.toISOString().slice(0, 10);
}

/**
 * Resolves a `CalendarFilterState` date range into an inclusive `start` and
 * exclusive `end` (`YYYY-MM-DD`) window matching `/api/v1/calendar/search`
 * (max 93 days).
 */
export function resolveCalendarDateRange(
  filters: CalendarFilterState,
  todayYmd: string,
): ResolvedCalendarDateRange {
  switch (filters.dateRange) {
    case 'any':
      return { range: null, error: null };
    case 'today':
      return {
        range: { start: todayYmd, end: addCivilDays(todayYmd, 1) },
        error: null,
      };
    case 'this_week': {
      // ISO week (Monday through Sunday inclusive -> exclusive end next Monday)
      const ms = parseCivilDateUtcMs(todayYmd);
      const dayOfWeek = Number.isNaN(ms) ? 1 : new Date(ms).getUTCDay();
      const offsetToMonday = (dayOfWeek + 6) % 7;
      const weekStart = addCivilDays(todayYmd, -offsetToMonday);
      return {
        range: { start: weekStart, end: addCivilDays(weekStart, 7) },
        error: null,
      };
    }
    case 'next_30_days':
      return {
        range: { start: todayYmd, end: addCivilDays(todayYmd, 30) },
        error: null,
      };
    case 'past_30_days':
      return {
        range: { start: addCivilDays(todayYmd, -29), end: addCivilDays(todayYmd, 1) },
        error: null,
      };
    case 'custom': {
      const start = filters.customStart.trim();
      const through = filters.customEnd.trim();
      if (!start && !through) {
        return { range: null, error: null };
      }
      if (!start || !through) {
        return { range: null, error: 'Choose both start and end dates.' };
      }
      if (!isValidCivilDateYmd(start) || !isValidCivilDateYmd(through)) {
        return { range: null, error: 'Use YYYY-MM-DD dates.' };
      }
      if (through < start) {
        return { range: null, error: 'End date must be on or after start date.' };
      }
      const exclusiveEnd = addCivilDays(through, 1);
      if (diffCivilDays(start, exclusiveEnd) > MAX_CALENDAR_SEARCH_RANGE_DAYS) {
        return {
          range: null,
          error: `Choose a date range of 1 to ${MAX_CALENDAR_SEARCH_RANGE_DAYS} days.`,
        };
      }
      return {
        range: { start, end: exclusiveEnd },
        error: null,
      };
    }
  }
}

/**
 * Toggles a Tasks filter chip while enforcing logical mutual exclusivity
 * between `Open`/`Done` and `Due today`/`Overdue`.
 */
export function toggleTasksFilter(
  filters: TasksFilterState,
  key: TasksFilterKey,
): TasksFilterState {
  const nextValue = !filters[key];
  const next: TasksFilterState = {
    ...filters,
    [key]: nextValue,
  };
  if (nextValue) {
    if (key === 'open') {
      return { ...next, done: false };
    }
    if (key === 'done') {
      return { ...next, open: false };
    }
    if (key === 'dueToday') {
      return { ...next, overdue: false };
    }
    if (key === 'overdue') {
      return { ...next, dueToday: false };
    }
  }
  return next;
}

export function hasActiveTasksFilters(filters: TasksFilterState): boolean {
  return (
    filters.dueToday ||
    filters.overdue ||
    filters.highPriority ||
    filters.open ||
    filters.done ||
    filters.blocked ||
    filters.recurring ||
    filters.archive ||
    filters.trash
  );
}

/**
 * Combines the user's raw search box input (preserving `#tag`, `T-` refs, and
 * typed operators) with active Tasks filter chips without duplicating operators.
 */
export function buildOnlineTasksQuery(rawQuery: string, filters: TasksFilterState): string {
  const trimmed = rawQuery.trim();
  const tokens = trimmed ? (trimmed.match(/"[^"]*"|\S+/g) ?? []) : [];
  const additions: string[] = [];

  for (const chip of TASKS_FILTER_CHIPS) {
    if (filters[chip.key] && !hasOperatorToken(tokens, [chip.operatorToken])) {
      additions.push(chip.operatorToken);
    }
  }

  if (additions.length === 0) {
    return trimmed;
  }
  return trimmed ? `${trimmed} ${additions.join(' ')}` : additions.join(' ');
}

function normalizeTagToken(raw: string): string | null {
  const cleaned = raw.trim().replace(/^#+/, '').replace(/^\/+|\/+$/g, '').toLowerCase();
  if (!cleaned) {
    return null;
  }
  return cleaned;
}

/**
 * Extracts Tasks typed operators (`due:today`, `due:overdue`, `priority:...`,
 * `is:open|done|blocked|recurring`, `in:archive|trash`, `#tag`, `tag:...`)
 * alongside active Tasks filter chips for on-device FTS5 search.
 */
export function parseOfflineTasksQuery(
  rawQuery: string,
  filters: TasksFilterState,
): ParsedOfflineTasksQuery {
  const trimmed = rawQuery.trim();
  const tokens = trimmed ? (trimmed.match(/"[^"]*"|\S+/g) ?? []) : [];

  let dueToday = filters.dueToday;
  let overdue = filters.overdue;
  let highPriority = filters.highPriority;
  let priority: TaskSearchPriority | undefined = filters.highPriority ? 'high' : undefined;
  let openOnly = filters.open;
  let doneOnly = filters.done;
  let blockedOnly = filters.blocked;
  let recurringOnly = filters.recurring;
  let inArchive = filters.archive;
  let inTrash = filters.trash;
  const tags: string[] = [];
  const seenTags = new Set<string>();
  const textParts: string[] = [];

  const pushTag = (rawTag: string) => {
    const norm = normalizeTagToken(rawTag);
    if (norm && !seenTags.has(norm)) {
      seenTags.add(norm);
      tags.push(norm);
    }
  };

  for (const token of tokens) {
    const lower = token.toLowerCase();
    if (lower === 'due:today') {
      dueToday = true;
      continue;
    }
    if (lower === 'due:overdue') {
      overdue = true;
      continue;
    }
    if (lower === 'priority:high') {
      highPriority = true;
      priority = 'high';
      continue;
    }
    if (lower === 'priority:medium' || lower === 'priority:low' || lower === 'priority:none') {
      priority = lower.slice('priority:'.length) as TaskSearchPriority;
      if (!filters.highPriority) {
        highPriority = false;
      }
      continue;
    }
    if (lower === 'is:open') {
      openOnly = true;
      continue;
    }
    if (lower === 'is:done') {
      doneOnly = true;
      continue;
    }
    if (lower === 'is:blocked') {
      blockedOnly = true;
      continue;
    }
    if (lower === 'is:recurring') {
      recurringOnly = true;
      continue;
    }
    if (lower === 'in:archive') {
      inArchive = true;
      continue;
    }
    if (lower === 'in:trash') {
      inTrash = true;
      continue;
    }
    if (token.startsWith('#') && token.length > 1) {
      pushTag(token.slice(1));
      continue;
    }
    if (lower.startsWith('tag:')) {
      const val = token.slice(4).replace(/^"+|"+$/g, '').trim();
      if (val) {
        pushTag(val);
        continue;
      }
    }
    textParts.push(token);
  }

  return {
    textQuery: textParts.join(' ').trim(),
    dueToday,
    overdue,
    highPriority,
    priority,
    openOnly,
    doneOnly,
    blockedOnly,
    recurringOnly,
    inArchive,
    inTrash,
    tags,
  };
}

/**
 * Combines the user's raw search box input (preserving typed operators such as
 * `from:`, `to:`, `in:`, `before:`, `after:`, `-exclude`, and `"phrases"`)
 * with active Email filter chips (`Unread`, `Starred`, `Has attachment`),
 * avoiding duplicate operator tokens.
 */
export function buildOnlineMailQuery(rawQuery: string, filters: MailFilterState): string {
  const trimmed = rawQuery.trim();
  const tokens = trimmed ? (trimmed.match(/"[^"]*"|\S+/g) ?? []) : [];
  const additions: string[] = [];

  if (filters.unread && !hasOperatorToken(tokens, ['is:unread'])) {
    additions.push('is:unread');
  }
  if (filters.starred && !hasOperatorToken(tokens, ['is:flagged'])) {
    additions.push('is:flagged');
  }
  if (
    filters.hasAttachment &&
    !hasOperatorToken(tokens, ['has:attachment', 'has:attachments'])
  ) {
    additions.push('has:attachments');
  }

  if (additions.length === 0) {
    return trimmed;
  }
  return trimmed ? `${trimmed} ${additions.join(' ')}` : additions.join(' ');
}

/**
 * Extracts Email operators (`is:unread`, `is:flagged`, `has:attachment`, `from:...`)
 * alongside active Email filter chips so on-device FTS5 search handles both
 * typed operators and filter chips consistently while offline.
 */
export function parseOfflineMailQuery(
  rawQuery: string,
  filters: MailFilterState,
): ParsedOfflineMailQuery {
  const trimmed = rawQuery.trim();
  const tokens = trimmed ? (trimmed.match(/"[^"]*"|\S+/g) ?? []) : [];

  let unreadOnly = filters.unread;
  let starredOnly = filters.starred;
  let hasAttachmentsOnly = filters.hasAttachment;
  let fromFilter: string | null = null;
  const textParts: string[] = [];

  for (const token of tokens) {
    const lower = token.toLowerCase();
    if (lower === 'is:unread') {
      unreadOnly = true;
      continue;
    }
    if (lower === 'is:flagged') {
      starredOnly = true;
      continue;
    }
    if (lower === 'has:attachment' || lower === 'has:attachments') {
      hasAttachmentsOnly = true;
      continue;
    }
    if (lower.startsWith('from:')) {
      const value = token.slice(5).replace(/^"+|"+$/g, '').trim();
      if (value) {
        fromFilter = value;
        textParts.push(value);
      }
      continue;
    }
    textParts.push(token);
  }

  return {
    textQuery: textParts.join(' ').trim(),
    unreadOnly,
    starredOnly,
    hasAttachmentsOnly,
    fromFilter,
  };
}

export function hasEffectiveSearchQuery(
  rawQuery: string,
  scope: UnifiedSearchScope,
  mailFilters: MailFilterState,
  calendarFilters: CalendarFilterState = EMPTY_CALENDAR_FILTERS,
  tasksFilters: TasksFilterState = EMPTY_TASKS_FILTERS,
  todayYmd: string = getTodayCivilDate('UTC'),
  wave3Filters: {
    readonly notes: NotesFilterState;
    readonly drive: DriveFilterState;
  } = { notes: EMPTY_NOTES_FILTERS, drive: EMPTY_DRIVE_FILTERS },
): boolean {
  if (rawQuery.trim().length > 0) {
    return true;
  }
  if (scope === 'notes') {
    return hasActiveNotesFilters(wave3Filters.notes);
  }
  if (scope === 'drive') {
    return hasActiveDriveFilters(wave3Filters.drive);
  }
  if (scope === 'email') {
    return mailFilters.unread || mailFilters.starred || mailFilters.hasAttachment;
  }
  if (scope === 'calendar') {
    const resolvedRange = resolveCalendarDateRange(calendarFilters, todayYmd);
    if (resolvedRange.error) {
      return false;
    }
    return Boolean(calendarFilters.calendarId || resolvedRange.range);
  }
  if (scope === 'tasks') {
    return hasActiveTasksFilters(tasksFilters);
  }
  return false;
}

/**
 * Splits a server `HighlightedText` into plain & highlighted segments using
 * Unicode code point offsets (matching Go's `HighlightSpan` contract).
 */
export function splitHighlightedText(
  highlighted?: HighlightedText | null,
): HighlightSegment[] {
  if (!highlighted || !highlighted.text) {
    return [];
  }
  const codePoints = Array.from(highlighted.text);
  const spans = highlighted.spans ?? [];
  if (spans.length === 0) {
    return [{ text: highlighted.text, highlighted: false }];
  }

  const normalized = spans
    .map((span) => ({
      start: Math.max(0, Math.min(codePoints.length, Math.floor(span.start))),
      end: Math.max(0, Math.min(codePoints.length, Math.floor(span.end))),
    }))
    .filter((span) => span.end > span.start)
    .sort((a, b) => a.start - b.start);

  if (normalized.length === 0) {
    return [{ text: highlighted.text, highlighted: false }];
  }

  const segments: HighlightSegment[] = [];
  let cursor = 0;
  for (const span of normalized) {
    const start = Math.max(cursor, span.start);
    const end = Math.max(start, span.end);
    if (start > cursor) {
      segments.push({
        text: codePoints.slice(cursor, start).join(''),
        highlighted: false,
      });
    }
    if (end > start) {
      segments.push({
        text: codePoints.slice(start, end).join(''),
        highlighted: true,
      });
    }
    cursor = Math.max(cursor, end);
  }
  if (cursor < codePoints.length) {
    segments.push({
      text: codePoints.slice(cursor).join(''),
      highlighted: false,
    });
  }
  return segments;
}

function plural(n: number, one: string, many: string): string {
  return n === 1 ? `1 ${one}` : `${n} ${many}`;
}

function formatRemoteAccountProblem(account: MailRemoteSearchAccount): string | null {
  switch (account.status) {
    case 'searched':
      return null;
    case 'auth_failed':
      return `${account.account_name}: sign-in failed. Reconnect the account in Settings.`;
    case 'charset_unsupported':
      return `${account.account_name}: this server can only search English letters and numbers.`;
    default:
      return `${account.account_name}: ${account.message || 'could not search this account.'}`;
  }
}

export function formatRemoteSearchSummary(
  result: MailRemoteSearchResult,
): RemoteSearchFormattedStatus {
  const problems = (result.accounts ?? [])
    .map((account) => ({
      id: account.account_id,
      text: formatRemoteAccountProblem(account),
    }))
    .filter(
      (entry): entry is { readonly id: string; readonly text: string } =>
        entry.text !== null,
    );

  const showSummary =
    result.accounts.length === 0 ||
    result.accounts.some((account) => account.status === 'searched');

  if (!showSummary) {
    return { summary: null, problems };
  }

  if (result.matched === 0) {
    return {
      summary: 'Nothing else on the server matches this search.',
      problems,
    };
  }

  const found = `The server found ${plural(result.matched, 'match', 'matches')}.`;
  let detail: string;
  if (result.hydrated > 0) {
    detail = `Downloaded ${plural(result.hydrated, 'older message', 'older messages')} into Outpost.`;
  } else if (result.already_local >= result.matched) {
    detail = 'They were already here.';
  } else {
    detail = 'None of the other matches could be downloaded.';
  }

  const summary = result.limited
    ? `${found} ${detail} Each server search brings in at most ${result.limit}, newest first. Narrow the search to find the rest.`
    : `${found} ${detail}`;

  return { summary, problems };
}

export function getViewerTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

export function normalizeOnlineMailHit(hit: OnlineMailSearchHit): UnifiedMailResultItem {
  return {
    messageId: hit.id,
    threadId: hit.thread_id,
    accountId: hit.account_id,
    folderId: hit.folder_id,
    folderName: hit.folder_name,
    folderRole: hit.folder_role,
    subject: hit.subject,
    subjectHighlight: hit.subject_highlight,
    senderName: hit.from?.name ?? '',
    senderAddress: hit.from?.address ?? '',
    snippet: hit.excerpt?.text ?? hit.snippet,
    excerptHighlight: hit.excerpt ?? null,
    dateIso: hit.sort_at || hit.received_at || hit.sent_at || '',
    isRead: hit.is_read,
    isStarred: hit.is_flagged,
    hasAttachments: hit.has_attachments,
    source: 'online',
  };
}

export function normalizeOfflineMailHit(hit: OfflineMailSearchHit): UnifiedMailResultItem {
  return {
    messageId: hit.messageId,
    threadId: hit.threadId,
    accountId: hit.accountId,
    folderId: hit.folderId,
    folderName: '',
    folderRole: '',
    subject: hit.subject,
    subjectHighlight: null,
    senderName: hit.senderName,
    senderAddress: hit.senderAddress,
    snippet: hit.snippet,
    excerptHighlight: null,
    dateIso: hit.date,
    isRead: hit.isRead,
    isStarred: hit.isStarred,
    hasAttachments: hit.hasAttachments,
    source: 'offline',
  };
}

export function normalizeOnlineContactHit(
  hit: OnlineContactSearchHit,
): UnifiedContactResultItem {
  return {
    contactId: hit.id,
    addressBookId: hit.address_book_id,
    addressBookName: hit.address_book,
    displayName: hit.name_highlight.text,
    nameHighlight: hit.name_highlight,
    organization: hit.organization,
    emails: hit.emails ?? [],
    phones: [],
    snippetHighlight: hit.snippet ?? null,
    trashed: Boolean(hit.trashed),
    source: 'online',
  };
}

export function normalizeOfflineContactHit(
  hit: OfflineContactSearchHit,
  bookNameById?: ReadonlyMap<string, string>,
): UnifiedContactResultItem {
  return {
    contactId: hit.contactId,
    addressBookId: hit.addressBookId,
    addressBookName: bookNameById?.get(hit.addressBookId) ?? '',
    displayName: hit.displayName || [hit.firstName, hit.lastName].filter(Boolean).join(' '),
    nameHighlight: null,
    organization: hit.organization,
    emails: hit.emails,
    phones: hit.phones,
    snippetHighlight: null,
    trashed: false,
    source: 'offline',
  };
}

export function normalizeOnlineCalendarHit(
  hit: OnlineCalendarSearchHit,
): UnifiedCalendarResultItem {
  return {
    eventId: hit.id,
    recurrenceId: hit.recurrence_id ?? '',
    calendarId: hit.calendar_id,
    calendarName: hit.calendar,
    summary: hit.summary_highlight?.text ?? '',
    summaryHighlight: hit.summary_highlight ?? null,
    start: hit.start,
    allDay: isValidCivilDateYmd(hit.start),
    snippetHighlight: hit.snippet ?? null,
    recurring: Boolean(hit.recurrence_id),
    trashed: Boolean(hit.trashed || hit.deleted_at),
    source: 'online',
  };
}

export function normalizeOfflineCalendarHit(
  hit: OfflineCalendarSearchHit,
  calendarNameById?: ReadonlyMap<string, string>,
): UnifiedCalendarResultItem {
  return {
    eventId: hit.eventId,
    recurrenceId: hit.recurrenceId ?? '',
    calendarId: hit.calendarId,
    calendarName: hit.calendarName || calendarNameById?.get(hit.calendarId) || '',
    summary: hit.summary,
    summaryHighlight: null,
    start: hit.start,
    end: hit.end || undefined,
    allDay: hit.allDay,
    location: hit.location || undefined,
    description: hit.description || undefined,
    snippetHighlight: null,
    recurring: hit.recurring,
    trashed: false,
    source: 'offline',
  };
}

function parseTaskNumberFromRef(ref: string | undefined): number | undefined {
  if (!ref) {
    return undefined;
  }
  const match = /^T-(\d+)$/i.exec(ref.trim());
  if (!match) {
    return undefined;
  }
  return Number(match[1]);
}

export function normalizeOnlineTaskHit(
  hit: OnlineTaskSearchHit,
  options?: { readonly impliedBlocked?: boolean },
): UnifiedTaskResultItem {
  const taskNumber =
    typeof hit.task_number === 'number' && Number.isFinite(hit.task_number) && hit.task_number > 0
      ? hit.task_number
      : parseTaskNumberFromRef(hit.ref);
  return {
    taskId: hit.id,
    taskNumber,
    ref: hit.ref,
    parentId: hit.parent_id ?? null,
    parentRef: hit.parent_ref ?? null,
    parentTitle: hit.parent_title,
    columnId: hit.column_id,
    columnName: hit.column_name,
    columnRole: hit.column_role,
    title: hit.title,
    titleHighlight: hit.title_highlight ?? null,
    excerptHighlight: hit.excerpt ?? null,
    priority: hit.priority,
    dueDate: hit.due_date ?? null,
    dueTime: hit.due_time ?? null,
    startDate: hit.start_date ?? null,
    returnDate: hit.return_date ?? null,
    completedAt: hit.completed_at ?? null,
    archivedAt: hit.archived_at ?? null,
    deletedAt: hit.deleted_at ?? null,
    hasRecurrence: Boolean(hit.has_recurrence),
    isDone: Boolean(hit.is_done),
    isBlocked: Boolean(options?.impliedBlocked),
    pinned: Boolean(hit.pinned),
    tags: hit.tags ?? [],
    source: 'online',
  };
}

export function normalizeOfflineTaskHit(hit: OfflineTaskSearchHit): UnifiedTaskResultItem {
  return {
    taskId: hit.taskId,
    taskNumber: hit.taskNumber,
    ref: hit.ref,
    parentId: hit.parentId,
    parentTitle: hit.parentTitle || undefined,
    columnId: hit.columnId,
    columnName: hit.columnName,
    columnRole: hit.columnRole || undefined,
    title: hit.title,
    titleHighlight: null,
    description: hit.description || undefined,
    excerptHighlight: null,
    priority: hit.priority,
    dueDate: hit.dueDate,
    dueTime: hit.dueTime,
    startDate: hit.startDate,
    returnDate: hit.returnDate,
    completedAt: hit.completedAt,
    archivedAt: hit.archivedAt,
    deletedAt: hit.deletedAt,
    hasRecurrence: hit.hasRecurrence,
    isDone: hit.isDone,
    isBlocked: hit.isBlocked,
    tags: hit.tags,
    source: 'offline',
  };
}

function encodeQueryPairs(entries: readonly (readonly [string, string | undefined])[]): string {
  const parts: string[] = [];
  for (const [k, v] of entries) {
    if (v && v.length > 0) {
      parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
    }
  }
  return parts.length > 0 ? `?${parts.join('&')}` : '';
}

export function extractCivilDateFromStart(start: string | undefined, timezone?: string): string | undefined {
  const trimmed = (start ?? '').trim();
  if (!trimmed) {
    return undefined;
  }
  if (isValidCivilDateYmd(trimmed.slice(0, 10)) && trimmed.length === 10) {
    return trimmed;
  }
  if (timezone) {
    const parsed = new Date(trimmed);
    if (!Number.isNaN(parsed.getTime())) {
      return getTodayCivilDate(timezone, parsed);
    }
  }
  const prefix = trimmed.slice(0, 10);
  return isValidCivilDateYmd(prefix) ? prefix : undefined;
}

/**
 * Builds a canonical `#1125` `WorkspaceLinkTarget` for opening a Calendar event
 * search hit on phones via `openInAppLink`.
 */
export function buildCalendarEventOverlayTarget(input: {
  readonly eventId: string;
  readonly calendarId?: string;
  readonly summary?: string;
  readonly recurrenceId?: string;
  readonly start?: string;
  readonly date?: string;
  readonly uid?: string;
  readonly timezone?: string;
}): WorkspaceLinkTarget {
  const date = input.date || extractCivilDateFromStart(input.start, input.timezone);
  const occurrence = input.recurrenceId?.trim() || undefined;
  const uid = input.uid?.trim() || undefined;
  const calendarId = input.calendarId?.trim() || undefined;
  const label = input.summary?.trim() || 'Untitled event';

  return {
    kind: 'calendar-event',
    appId: 'calendar',
    id: input.eventId,
    label,
    ...(calendarId ? { calendarId } : {}),
    ...(uid ? { uid } : {}),
    ...(occurrence ? { occurrence } : {}),
    ...(date ? { date } : {}),
    canonicalPath: `/calendar/events/${encodeURIComponent(input.eventId)}${encodeQueryPairs([
      ['uid', uid],
      ['occ', occurrence],
      ['date', date],
    ])}`,
  };
}

/**
 * Builds a canonical `#1125` `WorkspaceLinkTarget` for opening a Task search hit
 * on phones via `openInAppLink`.
 */
export function buildTaskOverlayTarget(input: {
  readonly taskId: string;
  readonly ref?: string;
  readonly title?: string;
  readonly archivedAt?: string | null;
  readonly deletedAt?: string | null;
}): WorkspaceLinkTarget {
  const targetId = input.ref?.trim() || input.taskId;
  const label = input.title?.trim() || targetId;
  const view: 'trash' | 'archive' | undefined = input.deletedAt
    ? 'trash'
    : input.archivedAt
      ? 'archive'
      : undefined;

  return {
    kind: 'task',
    appId: 'tasks',
    id: targetId,
    label,
    ...(view ? { view } : {}),
    canonicalPath: `/tasks/${encodeURIComponent(targetId)}`,
  };
}

/**
 * Synthesizes an offline fallback `CalendarEventDocument` from a cached
 * `UnifiedCalendarResultItem` so tablet 2-pane previews render even offline.
 */
export function buildFallbackOfflineCalendarDocument(
  item: UnifiedCalendarResultItem,
): SearchCalendarEventDocument {
  const isAllDay = item.allDay ?? isValidCivilDateYmd(item.start);
  const end = item.end || (isAllDay ? addCivilDays(item.start.slice(0, 10), 1) : item.start);
  return {
    id: item.eventId,
    calendar_id: item.calendarId,
    summary: item.summary || 'Untitled event',
    location: item.location,
    description: item.description,
    start: item.start,
    end,
    availability: 'busy',
    wall_start: item.start.slice(0, 19),
    wall_end: end.slice(0, 19),
    editable_start: false,
    recurring: item.recurring,
    ...(item.recurrenceId ? { recurrence_id: item.recurrenceId } : {}),
    etag: '',
    icalendar: '',
    alarm_offsets: null,
    other_alarms: 0,
    attendees: null,
    can_counter: false,
  };
}

/**
 * Synthesizes an offline fallback `TaskResource` from a cached
 * `UnifiedTaskResultItem` so tablet 2-pane previews render even offline.
 */
export function buildFallbackOfflineTaskResource(
  item: UnifiedTaskResultItem,
): SearchTaskResource {
  return {
    id: item.taskId,
    task_number: item.taskNumber ?? parseTaskNumberFromRef(item.ref) ?? 0,
    ref: item.ref || item.taskId,
    ...(item.parentId ? { parent_id: item.parentId } : {}),
    ...(item.parentTitle ? { parent_title: item.parentTitle } : {}),
    column_id: item.columnId,
    title: item.title,
    description: item.description ?? '',
    priority: item.priority,
    position: '0',
    ...(item.dueDate ? { due_date: item.dueDate } : {}),
    ...(item.dueTime ? { due_time: item.dueTime } : {}),
    ...(item.startDate ? { start_date: item.startDate } : {}),
    ...(item.returnDate ? { return_date: item.returnDate } : {}),
    ...(item.completedAt ? { completed_at: item.completedAt } : {}),
    ...(item.archivedAt ? { archived_at: item.archivedAt } : {}),
    ...(item.deletedAt ? { deleted_at: item.deletedAt } : {}),
    has_recurrence: item.hasRecurrence,
    is_blocked: item.isBlocked,
    tags: [...item.tags],
    created_at: '',
    updated_at: '',
    version: 1,
    etag: '',
  };
}

export function formatCalendarSearchWhen(
  start: string,
  allDay?: boolean,
  timezone?: string,
): string {
  const trimmed = start.trim();
  if (!trimmed) {
    return '';
  }
  if (allDay || isValidCivilDateYmd(trimmed)) {
    const ms = parseCivilDateUtcMs(trimmed.slice(0, 10));
    if (!Number.isNaN(ms)) {
      try {
        const formatted = new Intl.DateTimeFormat('en-US', {
          timeZone: 'UTC',
          weekday: 'short',
          month: 'short',
          day: 'numeric',
        }).format(new Date(ms));
        return `${formatted} · All day`;
      } catch {
        return `${trimmed.slice(0, 10)} · All day`;
      }
    }
    return `${trimmed} · All day`;
  }
  const date = new Date(trimmed);
  if (Number.isNaN(date.getTime())) {
    return trimmed;
  }
  try {
    const opts: Intl.DateTimeFormatOptions = {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      ...(timezone ? { timeZone: timezone } : {}),
    };
    return new Intl.DateTimeFormat('en-US', opts).format(date);
  } catch {
    return trimmed.slice(0, 16).replace('T', ' ');
  }
}

export function formatTaskSearchDue(
  dueDate?: string | null,
  dueTime?: string | null,
): string | null {
  const date = dueDate?.trim();
  if (!date) {
    return null;
  }
  const ms = parseCivilDateUtcMs(date);
  let dateLabel = date;
  if (!Number.isNaN(ms)) {
    try {
      dateLabel = new Intl.DateTimeFormat('en-US', {
        timeZone: 'UTC',
        month: 'short',
        day: 'numeric',
      }).format(new Date(ms));
    } catch {
      dateLabel = date;
    }
  }
  const time = dueTime?.trim();
  return time ? `Due ${dateLabel} ${time}` : `Due ${dateLabel}`;
}

export const SEARCH_QUERY_KEYS = {
  mail: (q: string, timezone: string, limit: number, cursor?: string) =>
    ['unified-search', 'mail', q, timezone, limit, cursor ?? null] as const,
  contacts: (
    q: string,
    addressBookId: string | null,
    groupId: string | null,
    limit: number,
    cursor?: string,
  ) =>
    [
      'unified-search',
      'contacts',
      q,
      addressBookId ?? null,
      groupId ?? null,
      limit,
      cursor ?? null,
    ] as const,
  calendar: (
    q: string,
    calendarId: string | null,
    start: string | null,
    end: string | null,
    timezone: string,
    limit: number,
    cursor?: string,
  ) =>
    [
      'unified-search',
      'calendar',
      q,
      calendarId ?? null,
      start ?? null,
      end ?? null,
      timezone,
      limit,
      cursor ?? null,
    ] as const,
  tasks: (q: string, timezone: string, limit: number, cursor?: string) =>
    ['unified-search', 'tasks', q, timezone, limit, cursor ?? null] as const,
  calendars: () => ['unified-search', 'calendars'] as const,
  cachedCalendars: (dbPath: string) => ['unified-search', 'cached-calendars', dbPath] as const,
  taskStages: () => ['unified-search', 'task-stages'] as const,
  preferences: () => ['unified-search', 'preferences'] as const,
  senderPhotosPrefix: ['unified-search', 'sender-photos'] as const,
  senderPhotos: (batchKey: string) => ['unified-search', 'sender-photos', batchKey] as const,
} as const;

export async function fetchSearchUserPreferencesOnline(
  apiClient: OutpostApiClient,
  signal?: AbortSignal,
): Promise<SearchUserPreferences> {
  return requireData(
    await apiClient.GET('/api/v1/me/preferences', {
      signal,
    }),
  );
}

/**
 * Reads distinct cached Calendars from `cache.db`'s `calendar_search_items`
 * so the Calendar filter picker works offline even before CalendarScreen loads.
 */
export async function listCachedSearchCalendars(
  cacheStore: CacheStore,
): Promise<readonly SearchCalendarResource[]> {
  return cacheStore.withDatabase(async (db) => {
    const rows = await db.getAll<{
      readonly calendar_id: string;
      readonly calendar_name: string;
    }>(
      `SELECT DISTINCT calendar_id, calendar_name
       FROM calendar_search_items
       WHERE calendar_id <> ''
       ORDER BY calendar_name ASC, calendar_id ASC`,
    );
    return rows.map((row, idx) => ({
      id: row.calendar_id,
      name: row.calendar_name || row.calendar_id,
      slug: row.calendar_id,
      color: '',
      dav_exposed: false,
      hidden: false,
      order: idx,
      read_only: false,
      etag: '',
    }));
  });
}

export async function listCalendarsOnline(
  apiClient: OutpostApiClient,
  signal?: AbortSignal,
): Promise<readonly SearchCalendarResource[]> {
  const page = requireData(
    await apiClient.GET('/api/v1/calendars', {
      signal,
    }),
  );
  return page.items ?? [];
}

export async function listTaskStagesOnline(
  apiClient: OutpostApiClient,
  signal?: AbortSignal,
): Promise<readonly SearchTaskStageResource[]> {
  const data = requireData(
    await apiClient.GET('/api/v1/tasks/columns', {
      signal,
    }),
  );
  return data.items ?? [];
}

export async function searchMailOnline(
  apiClient: OutpostApiClient,
  params: {
    readonly q: string;
    readonly timezone: string;
    readonly limit: number;
    readonly cursor?: string;
  },
  signal?: AbortSignal,
): Promise<OnlineMailSearchResults> {
  return requireData(
    await apiClient.GET('/api/v1/mail/search', {
      params: {
        query: {
          q: params.q,
          timezone: params.timezone,
          limit: params.limit,
          ...(params.cursor ? { cursor: params.cursor } : {}),
        },
      },
      signal,
    }),
  );
}

export async function searchContactsOnline(
  apiClient: OutpostApiClient,
  params: {
    readonly q: string;
    readonly addressBookId?: string | null;
    readonly groupId?: string | null;
    readonly limit: number;
    readonly cursor?: string;
  },
  signal?: AbortSignal,
): Promise<OnlineContactSearchResults> {
  return requireData(
    await apiClient.GET('/api/v1/contacts/search', {
      params: {
        query: {
          q: params.q,
          limit: params.limit,
          ...(params.addressBookId ? { address_book_id: params.addressBookId } : {}),
          ...(params.groupId ? { group_id: params.groupId } : {}),
          ...(params.cursor ? { cursor: params.cursor } : {}),
        },
      },
      signal,
    }),
  );
}

export async function searchCalendarOnline(
  apiClient: OutpostApiClient,
  params: {
    readonly q: string;
    readonly calendarId?: string | null;
    readonly start?: string | null;
    readonly end?: string | null;
    readonly timezone: string;
    readonly limit: number;
    readonly cursor?: string;
  },
  signal?: AbortSignal,
): Promise<OnlineCalendarSearchResults> {
  return requireData(
    await apiClient.GET('/api/v1/calendar/search', {
      params: {
        query: {
          ...(params.q ? { q: params.q } : {}),
          ...(params.calendarId ? { calendar_id: params.calendarId } : {}),
          ...(params.start && params.end ? { start: params.start, end: params.end } : {}),
          timezone: params.timezone,
          limit: params.limit,
          ...(params.cursor ? { cursor: params.cursor } : {}),
        },
      },
      signal,
    }),
  );
}

export async function searchTasksOnline(
  apiClient: OutpostApiClient,
  params: {
    readonly q: string;
    readonly timezone: string;
    readonly limit: number;
    readonly cursor?: string;
  },
  signal?: AbortSignal,
): Promise<OnlineTaskSearchResults> {
  return requireData(
    await apiClient.GET('/api/v1/tasks/search', {
      params: {
        query: {
          q: params.q,
          timezone: params.timezone,
          limit: params.limit,
          ...(params.cursor ? { cursor: params.cursor } : {}),
        },
      },
      signal,
    }),
  );
}

export async function searchMailRemoteOnline(
  apiClient: OutpostApiClient,
  params: {
    readonly q: string;
    readonly timezone: string;
  },
): Promise<MailRemoteSearchResult> {
  return requireData(
    await apiClient.POST('/api/v1/mail/search/remote', {
      body: {
        q: params.q,
        timezone: params.timezone,
      },
    }),
  );
}

const EMPTY_SLICE: OnlineUnifiedScopeSlice<never> = {
  items: [],
  hasMore: false,
  nextCursor: null,
};

function formatSearchError(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message.trim()) {
    return err.message.trim();
  }
  return fallback;
}

/**
 * Fans out online Unified Search across each enabled App endpoint in parallel
 * via `Promise.allSettled`, keeping partial results intact if one App fails.
 */
export async function searchOnlineUnified(
  apiClient: OutpostApiClient,
  params: {
    readonly scope: UnifiedSearchScope;
    readonly rawQuery: string;
    readonly timezone: string;
    readonly today: string;
    readonly mailFilters: MailFilterState;
    readonly contactsFilters: ContactsFilterState;
    readonly calendarFilters: CalendarFilterState;
    readonly tasksFilters: TasksFilterState;
    readonly notesFilters?: NotesFilterState;
    readonly driveFilters?: DriveFilterState;
  },
  signal?: AbortSignal,
): Promise<OnlineUnifiedSearchResult> {
  const { scope, rawQuery, timezone, today } = params;
  const trimmed = rawQuery.trim();
  const limit = scope === 'all' ? ALL_SCOPE_PREVIEW_LIMIT : FULL_SCOPE_PAGE_LIMIT;

  const mailQ =
    scope === 'email' ? buildOnlineMailQuery(rawQuery, params.mailFilters) : trimmed;
  const runMail = (scope === 'all' || scope === 'email') && mailQ.length > 0;

  const runContacts = (scope === 'all' || scope === 'contacts') && trimmed.length > 0;

  const calRange =
    scope === 'calendar'
      ? resolveCalendarDateRange(params.calendarFilters, today)
      : { range: null, error: null };
  const calId = scope === 'calendar' ? params.calendarFilters.calendarId : null;
  const runCalendar =
    (scope === 'all' || scope === 'calendar') &&
    !calRange.error &&
    (trimmed.length > 0 || Boolean(calId) || Boolean(calRange.range));

  const tasksQ =
    scope === 'tasks' ? buildOnlineTasksQuery(rawQuery, params.tasksFilters) : trimmed;
  const runTasks = (scope === 'all' || scope === 'tasks') && tasksQ.length > 0;
  const tasksImpliesBlocked = hasBlockedTaskOperator(tasksQ);

  // Notes and Drive chips apply only inside their own scope, like the other Apps' chips.
  const notesFilters =
    scope === 'notes' ? (params.notesFilters ?? EMPTY_NOTES_FILTERS) : EMPTY_NOTES_FILTERS;
  const runNotes =
    (scope === 'all' || scope === 'notes') && (trimmed.length > 0 || Boolean(notesFilters.tag));
  const driveFilters =
    scope === 'drive' ? (params.driveFilters ?? EMPTY_DRIVE_FILTERS) : EMPTY_DRIVE_FILTERS;
  const driveQ = buildOnlineDriveQuery(rawQuery, driveFilters);
  const runDrive =
    (scope === 'all' || scope === 'drive') && (driveQ.length > 0 || driveFilters.type !== null);

  const [mailOutcome, contactsOutcome, calendarOutcome, tasksOutcome, notesOutcome, driveOutcome] =
    await Promise.allSettled([
      runMail
        ? searchMailOnline(apiClient, { q: mailQ, timezone, limit }, signal)
        : Promise.resolve(null),
      runContacts
        ? searchContactsOnline(
            apiClient,
            {
              q: trimmed,
              addressBookId: scope === 'contacts' ? params.contactsFilters.addressBookId : null,
              groupId: scope === 'contacts' ? params.contactsFilters.groupId : null,
              limit,
            },
            signal,
          )
        : Promise.resolve(null),
      runCalendar
        ? searchCalendarOnline(
            apiClient,
            {
              q: trimmed,
              calendarId: calId,
              start: calRange.range?.start ?? null,
              end: calRange.range?.end ?? null,
              timezone,
              limit,
            },
            signal,
          )
        : Promise.resolve(null),
      runTasks
        ? searchTasksOnline(apiClient, { q: tasksQ, timezone, limit }, signal)
        : Promise.resolve(null),
      runNotes
        ? searchNotesOnline(
            apiClient,
            { q: trimmed, tag: notesFilters.tag, sort: notesFilters.sort, limit },
            signal,
          )
        : Promise.resolve(null),
      runDrive
        ? searchDriveOnline(apiClient, { q: driveQ, type: driveFilters.type, limit }, signal)
        : Promise.resolve(null),
    ]);

  const errors: {
    email?: string;
    contacts?: string;
    calendar?: string;
    tasks?: string;
    notes?: string;
    drive?: string;
  } = {};

  let mail: OnlineUnifiedScopeSlice<UnifiedMailResultItem> = EMPTY_SLICE;
  if (mailOutcome.status === 'fulfilled' && mailOutcome.value) {
    mail = {
      items: (mailOutcome.value.items ?? []).map(normalizeOnlineMailHit),
      hasMore: Boolean(mailOutcome.value.has_more && mailOutcome.value.next_cursor),
      nextCursor: mailOutcome.value.next_cursor ?? null,
    };
  } else if (mailOutcome.status === 'rejected') {
    errors.email = formatSearchError(mailOutcome.reason, 'Could not search Email.');
  }

  let contacts: OnlineUnifiedScopeSlice<UnifiedContactResultItem> = EMPTY_SLICE;
  if (contactsOutcome.status === 'fulfilled' && contactsOutcome.value) {
    contacts = {
      items: (contactsOutcome.value.items ?? []).map(normalizeOnlineContactHit),
      hasMore: Boolean(contactsOutcome.value.has_more && contactsOutcome.value.next_cursor),
      nextCursor: contactsOutcome.value.next_cursor ?? null,
    };
  } else if (contactsOutcome.status === 'rejected') {
    errors.contacts = formatSearchError(contactsOutcome.reason, 'Could not search Contacts.');
  }

  let calendar: OnlineUnifiedScopeSlice<UnifiedCalendarResultItem> = EMPTY_SLICE;
  if (calendarOutcome.status === 'fulfilled' && calendarOutcome.value) {
    calendar = {
      items: (calendarOutcome.value.items ?? []).map(normalizeOnlineCalendarHit),
      hasMore: Boolean(calendarOutcome.value.has_more && calendarOutcome.value.next_cursor),
      nextCursor: calendarOutcome.value.next_cursor ?? null,
      incomplete: Boolean(calendarOutcome.value.incomplete),
    };
  } else if (calendarOutcome.status === 'rejected') {
    errors.calendar = formatSearchError(calendarOutcome.reason, 'Could not search Calendar.');
  }

  let tasks: OnlineUnifiedScopeSlice<UnifiedTaskResultItem> = EMPTY_SLICE;
  if (tasksOutcome.status === 'fulfilled' && tasksOutcome.value) {
    tasks = {
      items: (tasksOutcome.value.items ?? []).map((hit) =>
        normalizeOnlineTaskHit(hit, { impliedBlocked: tasksImpliesBlocked }),
      ),
      hasMore: Boolean(tasksOutcome.value.has_more && tasksOutcome.value.next_cursor),
      nextCursor: tasksOutcome.value.next_cursor ?? null,
    };
  } else if (tasksOutcome.status === 'rejected') {
    errors.tasks = formatSearchError(tasksOutcome.reason, 'Could not search Tasks.');
  }

  let notes: OnlineUnifiedScopeSlice<UnifiedNoteResultItem> = EMPTY_SLICE;
  if (notesOutcome.status === 'fulfilled' && notesOutcome.value) {
    notes = {
      items: (notesOutcome.value.items ?? []).map(normalizeOnlineNoteHit),
      hasMore: Boolean(notesOutcome.value.has_more && notesOutcome.value.next_cursor),
      nextCursor: notesOutcome.value.next_cursor ?? null,
    };
  } else if (notesOutcome.status === 'rejected') {
    errors.notes = formatSearchError(notesOutcome.reason, 'Could not search Notes.');
  }

  let drive: OnlineUnifiedScopeSlice<UnifiedDriveResultItem> = EMPTY_SLICE;
  if (driveOutcome.status === 'fulfilled' && driveOutcome.value) {
    drive = {
      items: (driveOutcome.value.items ?? []).map(normalizeOnlineDriveHit),
      hasMore: Boolean(driveOutcome.value.has_more && driveOutcome.value.next_cursor),
      nextCursor: driveOutcome.value.next_cursor ?? null,
    };
  } else if (driveOutcome.status === 'rejected') {
    errors.drive = formatSearchError(driveOutcome.reason, 'Could not search Drive.');
  }

  return { mail, contacts, calendar, tasks, notes, drive, errors };
}

export function hasBlockedTaskOperator(queryText: string): boolean {
  const tokens = queryText.trim() ? (queryText.trim().match(/"[^"]*"|\S+/g) ?? []) : [];
  return hasOperatorToken(tokens, ['is:blocked']);
}

function formatHydratedTaskRefPair(
  rawNumber: number | undefined,
  rawRef: string | undefined,
): { readonly taskNumber: number; readonly taskRef: string; readonly taskRefSearch: string } {
  const trimmedRef = (rawRef ?? '').trim();
  const parsedFromRef = parseTaskNumberFromRef(trimmedRef);
  const taskNumber =
    typeof rawNumber === 'number' && Number.isFinite(rawNumber) && rawNumber > 0
      ? Math.floor(rawNumber)
      : (parsedFromRef ?? 0);
  if (taskNumber > 0) {
    const padded = taskNumber < 10 ? `T-0${taskNumber}` : `T-${taskNumber}`;
    const taskRefSearch = taskNumber < 10 ? `${padded} T-${taskNumber}` : padded;
    return { taskNumber, taskRef: padded, taskRefSearch };
  }
  return { taskNumber: 0, taskRef: trimmedRef, taskRefSearch: trimmedRef };
}

function normalizeHydratedTags(tags: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const tag of tags) {
    const norm = normalizeTagToken(tag);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out;
}

/**
 * Atomically hydrates newly discovered online Calendar & Task search hits into
 * `cache.db` FTS5 inside a single transaction using existence checks /
 * `INSERT OR IGNORE` so thin search hits can NEVER race with or overwrite
 * richer full-document cached records (location, attendees, recurrence,
 * full Markdown description, or waiting_on).
 */
export async function hydrateOnlineSearchHitsIntoCache(
  cacheStore: CacheStore,
  input: {
    readonly calendarHits?: readonly UnifiedCalendarResultItem[];
    readonly taskHits?: readonly UnifiedTaskResultItem[];
  },
): Promise<void> {
  const calendarCandidates = (input.calendarHits ?? []).filter(
    (hit) => !hit.trashed && hit.eventId.trim().length > 0,
  );
  const taskCandidates = (input.taskHits ?? []).filter(
    (hit) => hit.taskId.trim().length > 0,
  );

  if (calendarCandidates.length === 0 && taskCandidates.length === 0) {
    return;
  }

  const indexedAt = new Date().toISOString();

  await cacheStore.withTransaction(async (tx) => {
    if (calendarCandidates.length > 0) {
      const uniqueEventIds = [...new Set(calendarCandidates.map((h) => h.eventId.trim()))];
      const placeholders = uniqueEventIds.map(() => '?').join(', ');
      const existingRows = await tx.getAll<{ readonly event_id: string }>(
        `SELECT DISTINCT event_id FROM calendar_search_items WHERE event_id IN (${placeholders})`,
        uniqueEventIds,
      );
      const existingEventIds = new Set(existingRows.map((r) => r.event_id));

      for (const hit of calendarCandidates) {
        const eventId = hit.eventId.trim();
        if (existingEventIds.has(eventId)) {
          continue;
        }
        const start = (hit.start ?? '').trim();
        const end = (hit.end ?? '').trim();
        const allDay = hit.allDay ?? isValidCivilDateYmd(start);
        await tx.run(
          `INSERT OR IGNORE INTO calendar_search_items (
            event_id,
            recurrence_id,
            calendar_id,
            calendar_name,
            summary,
            location,
            description,
            attendees_json,
            attendees_text,
            starts_at,
            ends_at,
            wall_start,
            wall_end,
            timezone,
            all_day,
            recurring,
            recurrence_json,
            excluded_dates_json,
            etag,
            indexed_at
          ) VALUES (?, ?, ?, ?, ?, '', '', '[]', '', ?, ?, '', '', '', ?, ?, NULL, '[]', NULL, ?)`,
          [
            eventId,
            (hit.recurrenceId ?? '').trim(),
            hit.calendarId.trim(),
            hit.calendarName.trim(),
            hit.summary.trim(),
            start,
            end,
            allDay ? 1 : 0,
            hit.recurring ? 1 : 0,
            indexedAt,
          ],
        );
      }
    }

    if (taskCandidates.length > 0) {
      const nullableText = (val: string | null | undefined): string | null => {
        const trimmed = (val ?? '').trim();
        return trimmed ? trimmed : null;
      };

      for (const hit of taskCandidates) {
        const taskId = hit.taskId.trim();
        const { taskNumber, taskRef, taskRefSearch } = formatHydratedTaskRefPair(
          hit.taskNumber,
          hit.ref,
        );
        const tags = normalizeHydratedTags(hit.tags);
        await tx.run(
          `INSERT OR IGNORE INTO tasks_search_items (
            task_id,
            task_number,
            task_ref,
            task_ref_search,
            parent_id,
            parent_title,
            column_id,
            column_name,
            column_role,
            title,
            description,
            priority,
            due_date,
            due_time,
            start_date,
            return_date,
            completed_at,
            archived_at,
            deleted_at,
            has_recurrence,
            is_blocked,
            tags_json,
            tags_text,
            waiting_on_json,
            waiting_on_text,
            etag,
            updated_at,
            indexed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', '', NULL, '', ?)`,
          [
            taskId,
            taskNumber,
            taskRef,
            taskRefSearch,
            nullableText(hit.parentId),
            (hit.parentTitle ?? '').trim(),
            hit.columnId.trim(),
            hit.columnName.trim(),
            (hit.columnRole ?? '').trim(),
            hit.title.trim(),
            hit.priority,
            nullableText(hit.dueDate),
            nullableText(hit.dueTime),
            nullableText(hit.startDate),
            nullableText(hit.returnDate),
            nullableText(hit.completedAt),
            nullableText(hit.archivedAt),
            nullableText(hit.deletedAt),
            hit.hasRecurrence ? 1 : 0,
            hit.isBlocked ? 1 : 0,
            JSON.stringify(tags),
            tags.join(' '),
            indexedAt,
          ],
        );
      }
    }
  });
}
