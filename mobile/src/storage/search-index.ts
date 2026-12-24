import {
  normalizeRecurrenceRule,
  parseApiRecurrenceRule,
  parseRRuleToRecurrenceRule,
  weekdayCodeForDate,
} from '../calendar-primitives/recurrence';
import {
  instantToWallClock,
  isValidTimeZone,
  normalizeTimeZone,
  wallClockToInstant,
} from '../calendar-primitives/timezone';
import type { RecurrenceRule, RecurrenceWeekday } from '../calendar-primitives/types';
import {
  addCivilDays,
  diffCivilDays,
  firstOfWeek,
  formatCivilDateKey,
  isValidCivilDate,
  parseCivilDate,
  parseWallDateTime,
  splitWallDateTime,
  weekdayOfCivilDate,
} from '../calendar-primitives/wall-clock';
import {
  DEFAULT_FTS_WRITE_CHUNK_SIZE,
  serializeCacheFtsWrite,
  type CacheStore,
} from './cache-db';
import type { SqliteBindValue, SqliteTransaction } from './types';

function runChunkedFtsWrite<T>(
  cache: CacheStore,
  items: readonly T[],
  writeChunk: (tx: SqliteTransaction, chunk: readonly T[], isLastChunk: boolean) => Promise<void>,
): Promise<void> {
  return serializeCacheFtsWrite(cache, async () => {
    for (let offset = 0; offset < items.length; offset += DEFAULT_FTS_WRITE_CHUNK_SIZE) {
      const end = Math.min(items.length, offset + DEFAULT_FTS_WRITE_CHUNK_SIZE);
      const chunk = items.slice(offset, end);
      const isLastChunk = end >= items.length;
      await cache.withTransaction((tx) => writeChunk(tx, chunk, isLastChunk), {
        priority: 'background',
      });
    }
  });
}

export const DEFAULT_MAIL_SEARCH_RETENTION_CAP = 5_000;
export const DEFAULT_OFFLINE_SEARCH_LIMIT = 25;
const MAX_OFFLINE_SEARCH_LIMIT = 200;
const MAX_FTS5_QUERY_TOKENS = 16;
const MAX_RECURRENCE_EXPANSION_STEPS = 50_000;
const ZONED_TIMESTAMP_RE = /(Z|[+-]\d{2}:?\d{2})$/i;
const MONDAY_FIRST_WEEKDAY_OFFSETS: Readonly<Record<RecurrenceWeekday, number>> = {
  MO: 0,
  TU: 1,
  WE: 2,
  TH: 3,
  FR: 4,
  SA: 5,
  SU: 6,
};

export interface MailSearchItemInput {
  readonly messageId: string;
  readonly threadId: string;
  readonly accountId: string;
  readonly folderId: string;
  readonly subject: string;
  readonly senderName?: string | null;
  readonly senderAddress?: string | null;
  readonly snippet?: string | null;
  readonly date: string;
  readonly isRead: boolean;
  readonly isStarred: boolean;
  readonly hasAttachments: boolean;
}

export interface MailSearchHit {
  readonly messageId: string;
  readonly threadId: string;
  readonly accountId: string;
  readonly folderId: string;
  readonly subject: string;
  readonly senderName: string;
  readonly senderAddress: string;
  readonly snippet: string;
  readonly date: string;
  readonly isRead: boolean;
  readonly isStarred: boolean;
  readonly hasAttachments: boolean;
  readonly rank: number;
}

export interface UpsertMailSearchOptions {
  /** Bounded retention cap for cached mail metadata rows (defaults to 5,000). */
  readonly maxMailItems?: number;
  readonly now?: string;
}

export interface SearchMailOptions {
  readonly limit?: number;
  readonly accountId?: string;
  readonly folderId?: string;
  readonly unreadOnly?: boolean;
  readonly starredOnly?: boolean;
  readonly hasAttachmentsOnly?: boolean;
}

/**
 * Structural input matching `@outpost/api-client`'s `MailMessageSummary`,
 * `MailMessageDetail`, and `MailConversationMessage`.
 */
export interface MailMessageIndexSource {
  readonly id: string;
  readonly thread_id: string;
  readonly account_id: string;
  readonly folder_id: string;
  readonly subject: string;
  readonly from?: { readonly name?: string | null; readonly address?: string | null } | null;
  readonly snippet?: string | null;
  readonly received_at?: string | null;
  readonly sent_at?: string | null;
  readonly sort_at?: string | null;
  readonly is_read: boolean;
  readonly is_flagged: boolean;
  readonly has_attachments: boolean;
}

/**
 * Structural input matching `@outpost/api-client`'s `MailConversationSummary`.
 */
export interface MailConversationSummaryIndexSource {
  readonly id: string;
  readonly latest_message_id: string;
  readonly account_id: string;
  readonly subject: string;
  readonly from?: { readonly name?: string | null; readonly address?: string | null } | null;
  readonly participants?:
    | readonly { readonly name?: string | null; readonly address?: string | null }[]
    | null;
  readonly snippet?: string | null;
  readonly latest_at?: string | null;
  readonly sort_at?: string | null;
  readonly is_read: boolean;
  readonly is_flagged: boolean;
  readonly has_attachments: boolean;
}

export interface UpsertMailConversationsOptions extends UpsertMailSearchOptions {
  readonly folderId: string;
}

export interface ContactSearchItemInput {
  readonly contactId: string;
  readonly addressBookId: string;
  readonly groupIds?: readonly string[];
  readonly displayName?: string | null;
  readonly firstName?: string | null;
  readonly lastName?: string | null;
  readonly organization?: string | null;
  readonly emails?: readonly string[];
  readonly phones?: readonly string[];
  readonly etag?: string | null;
}

export interface ContactSearchHit {
  readonly contactId: string;
  readonly addressBookId: string;
  readonly groupIds: readonly string[];
  readonly displayName: string;
  readonly firstName: string;
  readonly lastName: string;
  readonly organization: string;
  readonly emails: readonly string[];
  readonly phones: readonly string[];
  readonly rank: number;
}

export interface UpsertContactSearchOptions {
  readonly now?: string;
}

export interface SearchContactsOptions {
  readonly limit?: number;
  readonly addressBookId?: string;
  readonly groupId?: string;
}

/**
 * Structural input matching `@outpost/api-client`'s `ContactSummary`.
 */
export interface ContactSummaryIndexSource {
  readonly id: string;
  readonly address_book_id: string;
  readonly display_name?: string | null;
  readonly first_name?: string | null;
  readonly last_name?: string | null;
  readonly organization?: string | null;
  readonly email?: string | null;
  readonly phone?: string | null;
  readonly etag?: string | null;
}

/**
 * Structural input matching `@outpost/api-client`'s `ContactOutputBody`.
 */
export interface ContactDetailIndexSource extends ContactSummaryIndexSource {
  readonly details?:
    | readonly {
        readonly kind: string;
        readonly value: string;
      }[]
    | null;
}

export interface UpsertContactSummariesOptions {
  /** Optional Contact Group ID when hydrating a group-scoped Contact list. */
  readonly groupId?: string;
  readonly now?: string;
}

export interface UpsertContactDetailOptions {
  readonly groupIds?: readonly string[];
  readonly now?: string;
}

export interface CalendarSearchItemInput {
  readonly eventId: string;
  readonly recurrenceId?: string | null;
  readonly calendarId: string;
  readonly calendarName?: string | null;
  readonly summary: string;
  readonly location?: string | null;
  readonly description?: string | null;
  readonly attendees?: readonly string[];
  readonly start: string;
  readonly end?: string | null;
  readonly wallStart?: string | null;
  readonly wallEnd?: string | null;
  readonly timezone?: string | null;
  readonly allDay?: boolean;
  readonly recurring?: boolean;
  readonly recurrence?: RecurrenceRule | null;
  readonly rrule?: string | null;
  readonly excludedDates?: readonly string[];
  readonly etag?: string | null;
}

export interface CalendarSearchHit {
  readonly eventId: string;
  readonly recurrenceId: string;
  readonly calendarId: string;
  readonly calendarName: string;
  readonly summary: string;
  readonly location: string;
  readonly description: string;
  readonly attendees: readonly string[];
  readonly start: string;
  readonly end: string;
  readonly timezone: string;
  readonly allDay: boolean;
  readonly recurring: boolean;
  readonly rank: number;
}

export interface UpsertCalendarSearchOptions {
  readonly now?: string;
}

/**
 * Structural input matching `@outpost/api-client`'s `CalendarEventDocument`.
 */
export interface CalendarEventDocumentIndexSource {
  readonly id: string;
  readonly calendar_id: string;
  readonly summary: string;
  readonly location?: string | null;
  readonly description?: string | null;
  readonly attendees?: readonly string[] | null;
  readonly organizer?: string | null;
  readonly start: string;
  readonly end?: string | null;
  readonly wall_start?: string | null;
  readonly wall_end?: string | null;
  readonly timezone?: string | null;
  readonly start_zone?: string | null;
  readonly recurring: boolean;
  readonly recurrence?: RecurrenceRule | null;
  readonly recurrence_id?: string | null;
  readonly icalendar?: string | null;
  readonly etag?: string | null;
}

/**
 * Structural input matching `@outpost/api-client`'s `CalendarEventResource`
 * (returned by `/api/v1/calendar/occurrences` and `/api/v1/calendars/{id}/events`).
 */
export interface CalendarOccurrenceIndexSource {
  readonly id: string;
  readonly calendar_id: string;
  readonly summary: string;
  readonly start: string;
  readonly end?: string | null;
  readonly start_zone?: string | null;
  readonly recurring: boolean;
  readonly recurrence_id?: string | null;
  readonly etag?: string | null;
  readonly occurrence_details?: {
    readonly location?: string | null;
    readonly description?: string | null;
    readonly attendees?: readonly string[] | null;
    readonly organizer?: string | null;
  } | null;
}

export interface UpsertCalendarEventsOptions {
  readonly calendarNameById?: ReadonlyMap<string, string> | Readonly<Record<string, string>>;
  readonly now?: string;
}

export interface SearchCalendarOptions {
  readonly limit?: number;
  readonly calendarId?: string;
  /** Inclusive lower bound (`YYYY-MM-DD`, wall-clock, or RFC3339 instant). */
  readonly start?: string;
  /** Exclusive upper bound (`YYYY-MM-DD`, wall-clock, or RFC3339 instant). */
  readonly end?: string;
  /** Viewer IANA timezone for interpreting date-only range bounds and timed events (defaults to `UTC`). */
  readonly timezone?: string;
}

export type TaskSearchPriority = 'none' | 'low' | 'medium' | 'high';

export interface TaskSearchItemInput {
  readonly taskId: string;
  readonly taskNumber?: number;
  readonly ref?: string | null;
  readonly parentId?: string | null;
  readonly parentTitle?: string | null;
  readonly columnId?: string | null;
  readonly columnName?: string | null;
  readonly columnRole?: string | null;
  readonly title: string;
  readonly description?: string | null;
  readonly priority?: TaskSearchPriority | null;
  readonly dueDate?: string | null;
  readonly dueTime?: string | null;
  readonly startDate?: string | null;
  readonly returnDate?: string | null;
  readonly completedAt?: string | null;
  readonly archivedAt?: string | null;
  readonly deletedAt?: string | null;
  readonly hasRecurrence?: boolean;
  readonly isBlocked?: boolean;
  readonly tags?: readonly string[];
  readonly waitingOn?: readonly string[];
  readonly etag?: string | null;
  readonly updatedAt?: string | null;
}

export interface TaskSearchHit {
  readonly taskId: string;
  readonly taskNumber: number;
  readonly ref: string;
  readonly parentId: string | null;
  readonly parentTitle: string;
  readonly columnId: string;
  readonly columnName: string;
  readonly columnRole: string;
  readonly title: string;
  readonly description: string;
  readonly priority: TaskSearchPriority;
  readonly dueDate: string | null;
  readonly dueTime: string | null;
  readonly startDate: string | null;
  readonly returnDate: string | null;
  readonly completedAt: string | null;
  readonly archivedAt: string | null;
  readonly deletedAt: string | null;
  readonly hasRecurrence: boolean;
  readonly isBlocked: boolean;
  readonly isDone: boolean;
  readonly tags: readonly string[];
  readonly waitingOn: readonly string[];
  readonly rank: number;
}

export interface UpsertTaskSearchOptions {
  readonly now?: string;
}

/**
 * Structural input matching `@outpost/api-client`'s `TaskResource`.
 */
export interface TaskResourceIndexSource {
  readonly id: string;
  readonly task_number: number;
  readonly ref: string;
  readonly parent_id?: string | null;
  readonly parent_title?: string | null;
  readonly column_id: string;
  readonly title: string;
  readonly description?: string | null;
  readonly priority: TaskSearchPriority;
  readonly due_date?: string | null;
  readonly due_time?: string | null;
  readonly start_date?: string | null;
  readonly return_date?: string | null;
  readonly completed_at?: string | null;
  readonly archived_at?: string | null;
  readonly deleted_at?: string | null;
  readonly has_recurrence: boolean;
  readonly is_blocked?: boolean | null;
  readonly tags?: readonly string[] | null;
  readonly waiting_on?:
    | readonly {
        readonly label?: string | null;
        readonly target_id?: string | null;
        readonly task_ref?: string | null;
      }[]
    | null;
  readonly subtasks?: readonly TaskResourceIndexSource[] | null;
  readonly etag?: string | null;
  readonly updated_at?: string | null;
}

export interface UpsertTasksFromResourcesOptions {
  readonly columnMetaById?:
    | ReadonlyMap<string, { readonly name: string; readonly role?: string | null }>
    | Readonly<Record<string, { readonly name: string; readonly role?: string | null }>>;
  readonly now?: string;
}

export interface SearchTasksOptions {
  readonly limit?: number;
  /** Reference civil date (`YYYY-MM-DD`) for Due today, Overdue, Open, and Done evaluation. */
  readonly today?: string;
  /** Optional IANA timezone used to resolve `today` when `options.today` is omitted. */
  readonly timezone?: string;
  readonly dueToday?: boolean;
  readonly overdue?: boolean;
  readonly highPriority?: boolean;
  readonly priority?: TaskSearchPriority;
  readonly openOnly?: boolean;
  readonly doneOnly?: boolean;
  readonly blockedOnly?: boolean;
  readonly recurringOnly?: boolean;
  readonly inArchive?: boolean;
  readonly inTrash?: boolean;
  readonly columnId?: string;
  readonly tag?: string;
}

export interface NoteHeadingRecord {
  readonly level: number;
  readonly text: string;
}

export interface NoteSearchItemInput {
  readonly noteId: string;
  readonly title: string;
  readonly name: string;
  readonly path: string;
  readonly relPath?: string | null;
  readonly parentId?: string | null;
  readonly noteFolderId?: string | null;
  readonly inNoteFolder?: boolean;
  readonly pinned?: boolean;
  readonly tags?: readonly string[];
  readonly headings?: readonly NoteHeadingRecord[];
  readonly content: string;
  readonly contentBytes?: number;
  readonly etag?: string | null;
  readonly modifiedAt?: string | null;
  /** Last time the user opened this note on this device (`0` = never opened). */
  readonly lastOpenedMs?: number;
}

export interface NoteOfflineRecord {
  readonly noteId: string;
  readonly title: string;
  readonly name: string;
  readonly path: string;
  readonly relPath: string;
  readonly parentId: string | null;
  readonly noteFolderId: string | null;
  readonly inNoteFolder: boolean;
  readonly pinned: boolean;
  readonly tags: readonly string[];
  readonly headings: readonly NoteHeadingRecord[];
  readonly content: string;
  readonly contentBytes: number;
  readonly etag: string;
  readonly modifiedAt: string;
  readonly lastOpenedMs: number;
}

export interface NoteSearchHit {
  readonly noteId: string;
  readonly title: string;
  readonly name: string;
  readonly path: string;
  readonly relPath: string;
  readonly parentId: string | null;
  readonly noteFolderId: string | null;
  readonly inNoteFolder: boolean;
  readonly pinned: boolean;
  readonly tags: readonly string[];
  readonly headings: readonly NoteHeadingRecord[];
  readonly snippet: string;
  readonly contentBytes: number;
  readonly etag: string;
  readonly modifiedAt: string;
  readonly rank: number;
}

export interface UpsertNotesOfflineTextOptions {
  /**
   * Optional byte ceiling; when provided, evicts never-opened notes oldest-modified
   * first, then least-recently-opened notes (`last_opened_ms ASC`) past `maxBytes`.
   */
  readonly maxBytes?: number;
  readonly now?: string;
}

export interface ListOfflineNotesOptions {
  readonly limit?: number;
  readonly noteFolderId?: string;
  readonly parentId?: string;
  readonly pinnedOnly?: boolean;
}

export interface SearchNotesOptions {
  readonly limit?: number;
  readonly noteFolderId?: string;
  readonly parentId?: string;
  readonly pinnedOnly?: boolean;
  readonly tag?: string;
}

export interface DriveSearchItemInput {
  readonly itemId: string;
  readonly parentId?: string | null;
  readonly kind: 'file' | 'folder';
  readonly name: string;
  readonly path: string;
  readonly extension?: string | null;
  readonly mediaType?: string | null;
  readonly sizeBytes?: number;
  readonly starred?: boolean;
  readonly hidden?: boolean;
  readonly tags?: readonly string[];
  readonly modifiedAt?: string | null;
  readonly etag?: string | null;
}

/**
 * Structural input matching `@outpost/api-client`'s `Item` (from Drive listings).
 */
export interface DriveItemIndexSource {
  readonly id: string;
  readonly parent_id?: string | null;
  readonly kind: 'file' | 'folder';
  readonly name: string;
  readonly path: string;
  readonly size_bytes?: number;
  readonly starred?: boolean;
  readonly hidden?: boolean;
  readonly tags?: readonly string[] | null;
  readonly explicit_tags?: readonly string[] | null;
  readonly content_tags?: readonly string[] | null;
  readonly modified_at?: string | null;
  readonly media_type?: string | null;
  readonly etag?: string | null;
}

export interface DriveSearchHit {
  readonly itemId: string;
  readonly parentId: string | null;
  readonly kind: 'file' | 'folder';
  readonly name: string;
  readonly path: string;
  readonly extension: string;
  readonly mediaType: string;
  readonly sizeBytes: number;
  readonly starred: boolean;
  readonly hidden: boolean;
  readonly tags: readonly string[];
  readonly modifiedAt: string;
  readonly etag: string | null;
  readonly rank: number;
}

export interface UpsertDriveSearchOptions {
  readonly now?: string;
}

export interface SearchDriveOptions {
  readonly limit?: number;
  readonly kind?: 'file' | 'folder';
  readonly parentId?: string;
  readonly starredOnly?: boolean;
  readonly includeHidden?: boolean;
  readonly extension?: string;
  readonly tag?: string;
}

export type OfflineSearchScope =
  | 'all'
  | 'mail'
  | 'contacts'
  | 'calendar'
  | 'tasks'
  | 'notes'
  | 'drive';

export interface OfflineUnifiedSearchOptions {
  readonly scope?: OfflineSearchScope;
  readonly mailLimit?: number;
  readonly contactsLimit?: number;
  readonly calendarLimit?: number;
  readonly tasksLimit?: number;
  readonly notesLimit?: number;
  readonly driveLimit?: number;
  readonly mail?: SearchMailOptions;
  readonly contacts?: SearchContactsOptions;
  readonly calendar?: SearchCalendarOptions;
  readonly tasks?: SearchTasksOptions;
  readonly notes?: SearchNotesOptions;
  readonly drive?: SearchDriveOptions;
}

export interface OfflineUnifiedSearchResult {
  readonly query: string;
  readonly mail: readonly MailSearchHit[];
  readonly contacts: readonly ContactSearchHit[];
  readonly calendar: readonly CalendarSearchHit[];
  readonly tasks: readonly TaskSearchHit[];
  readonly notes: readonly NoteSearchHit[];
  readonly drive: readonly DriveSearchHit[];
}

/**
 * Structural subset of `SyncChangeItem` so `storage/search-index.ts` stays
 * free of circular imports with `sync/`.
 */
export interface SearchIndexSyncChange {
  readonly pillar: string;
  readonly resource_type: string;
  readonly resource_id: string;
  readonly parent_id?: string | null;
  readonly etag?: string | null;
  readonly op: string;
}

export interface SearchIndexSyncReconcileResult {
  readonly mailEvicted: number;
  readonly contactsEvicted: number;
  readonly calendarEvicted: number;
  readonly tasksEvicted: number;
  readonly notesEvicted: number;
  readonly driveEvicted: number;
  readonly recentItemsRemoved: number;
}

interface RawMailSearchRow {
  readonly message_id: string;
  readonly thread_id: string;
  readonly account_id: string;
  readonly folder_id: string;
  readonly subject: string;
  readonly sender_name: string;
  readonly sender_address: string;
  readonly snippet: string;
  readonly date_iso: string;
  readonly is_read: number;
  readonly is_starred: number;
  readonly has_attachments: number;
  readonly rank: number;
  readonly [key: string]: unknown;
}

interface RawContactSearchRow {
  readonly contact_id: string;
  readonly address_book_id: string;
  readonly group_ids_json: string;
  readonly display_name: string;
  readonly first_name: string;
  readonly last_name: string;
  readonly organization: string;
  readonly emails_json: string;
  readonly phones_json: string;
  readonly rank: number;
  readonly [key: string]: unknown;
}

interface RawExistingContactRow {
  readonly address_book_id: string;
  readonly group_ids_json: string;
  readonly emails_json: string;
  readonly phones_json: string;
  readonly etag: string | null;
  readonly [key: string]: unknown;
}

interface RawCalendarSearchRow {
  readonly event_id: string;
  readonly recurrence_id: string;
  readonly calendar_id: string;
  readonly calendar_name: string;
  readonly summary: string;
  readonly location: string;
  readonly description: string;
  readonly attendees_json: string;
  readonly starts_at: string;
  readonly ends_at: string;
  readonly wall_start: string;
  readonly wall_end: string;
  readonly timezone: string;
  readonly all_day: number;
  readonly recurring: number;
  readonly recurrence_json: string | null;
  readonly excluded_dates_json: string;
  readonly etag: string | null;
  readonly rank: number;
  readonly [key: string]: unknown;
}

interface RawExistingCalendarRow {
  readonly calendar_id: string;
  readonly calendar_name: string;
  readonly location: string;
  readonly description: string;
  readonly attendees_json: string;
  readonly wall_start: string;
  readonly wall_end: string;
  readonly timezone: string;
  readonly recurrence_json: string | null;
  readonly excluded_dates_json: string;
  readonly etag: string | null;
  readonly [key: string]: unknown;
}

interface RawTaskSearchRow {
  readonly task_id: string;
  readonly task_number: number;
  readonly task_ref: string;
  readonly parent_id: string | null;
  readonly parent_title: string;
  readonly column_id: string;
  readonly column_name: string;
  readonly column_role: string;
  readonly title: string;
  readonly description: string;
  readonly priority: string;
  readonly due_date: string | null;
  readonly due_time: string | null;
  readonly start_date: string | null;
  readonly return_date: string | null;
  readonly completed_at: string | null;
  readonly archived_at: string | null;
  readonly deleted_at: string | null;
  readonly has_recurrence: number;
  readonly is_blocked: number;
  readonly tags_json: string;
  readonly waiting_on_json: string;
  readonly rank: number;
  readonly [key: string]: unknown;
}

function clampSearchLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) {
    return DEFAULT_OFFLINE_SEARCH_LIMIT;
  }
  return Math.max(1, Math.min(MAX_OFFLINE_SEARCH_LIMIT, Math.floor(limit)));
}

function normalizeRetentionCap(cap: number | undefined): number {
  if (cap === undefined || !Number.isFinite(cap)) {
    return DEFAULT_MAIL_SEARCH_RETENTION_CAP;
  }
  return Math.max(1, Math.floor(cap));
}

function parseDateMs(dateIso: string): number {
  if (!dateIso) {
    return 0;
  }
  const parsed = Date.parse(dateIso);
  return Number.isFinite(parsed) ? parsed : 0;
}

function dedupeStrings(values: readonly (string | null | undefined)[] | undefined): string[] {
  if (!values || values.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    if (typeof raw !== 'string') {
      continue;
    }
    const trimmed = raw.trim();
    if (!trimmed) {
      continue;
    }
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(trimmed);
    }
  }
  return out;
}

function dedupeIds(values: readonly (string | null | undefined)[] | undefined): string[] {
  if (!values || values.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    if (typeof raw !== 'string') {
      continue;
    }
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function parseJsonStringArray(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter((entry): entry is string => typeof entry === 'string');
  } catch {
    return [];
  }
}

function buildPhonesSearchText(phones: readonly string[]): string {
  if (phones.length === 0) {
    return '';
  }
  const parts: string[] = [];
  for (const phone of phones) {
    parts.push(phone);
    const allDigits = phone.replace(/\D+/g, '');
    if (allDigits && allDigits !== phone) {
      parts.push(allDigits);
    }
    // Also index local digits without a leading international calling code (e.g. "+1 (415) 555-0192" -> "4155550192").
    const strippedCountry = phone.replace(/^\+\d{1,3}[\s().-]+/, '');
    if (strippedCountry !== phone) {
      const localDigits = strippedCountry.replace(/\D+/g, '');
      if (localDigits && localDigits !== allDigits) {
        parts.push(localDigits);
      }
    }
  }
  return parts.join('\n');
}

function resolveDisplayName(
  displayName: string | null | undefined,
  firstName: string | null | undefined,
  lastName: string | null | undefined,
): string {
  const explicit = (displayName ?? '').trim();
  if (explicit) {
    return explicit;
  }
  return [firstName ?? '', lastName ?? '']
    .map((part) => part.trim())
    .filter(Boolean)
    .join(' ');
}

/**
 * Converts free-form user input into a safe SQLite FTS5 `MATCH` expression with
 * prefix matching on every alphanumeric Unicode token.
 *
 * Double-quoting every token neutralizes all FTS5 operators (`OR`, `NOT`, `NEAR`,
 * `*`, `:`, `"`, `^`, parentheses) so user queries never trigger FTS5 syntax errors.
 */
export function buildFts5MatchQuery(rawQuery: string): string | null {
  const matches = rawQuery.match(/[\p{L}\p{N}]+/gu);
  if (!matches || matches.length === 0) {
    return null;
  }
  const seen = new Set<string>();
  const tokens: string[] = [];
  for (const token of matches) {
    const lower = token.toLowerCase();
    if (seen.has(lower)) {
      continue;
    }
    seen.add(lower);
    tokens.push(`"${token}"*`);
    if (tokens.length >= MAX_FTS5_QUERY_TOKENS) {
      break;
    }
  }
  return tokens.length > 0 ? tokens.join(' ') : null;
}

async function enforceMailRetentionCapTx(tx: SqliteTransaction, maxMailItems: number): Promise<number> {
  const countRow = await tx.getFirst<{ count: number }>(
    'SELECT COUNT(*) AS count FROM mail_search_items',
  );
  const total = Number(countRow?.count ?? 0);
  if (total <= maxMailItems) {
    return 0;
  }
  const result = await tx.run(
    `DELETE FROM mail_search_items
     WHERE fts_rowid NOT IN (
       SELECT fts_rowid
       FROM mail_search_items
       ORDER BY date_ms DESC, indexed_at DESC, message_id ASC
       LIMIT ?
     )`,
    [maxMailItems],
  );
  return result.changes;
}

/**
 * Upserts cached Email metadata into `mail_search_items` (and `mail_search_fts`
 * via SQLite triggers), enforcing the bounded retention cap in the same transaction.
 */
export async function upsertMailSearchItems(
  cache: CacheStore,
  items: readonly MailSearchItemInput[],
  options?: UpsertMailSearchOptions,
): Promise<void> {
  if (items.length === 0) {
    return;
  }
  const maxMailItems = normalizeRetentionCap(options?.maxMailItems);
  const indexedAt = options?.now ?? new Date().toISOString();

  await runChunkedFtsWrite(cache, items, async (tx, chunk, isLastChunk) => {
    for (const item of chunk) {
      const messageId = item.messageId.trim();
      if (!messageId) {
        continue;
      }
      const dateIso = (item.date ?? '').trim();
      const dateMs = parseDateMs(dateIso);
      await tx.run(
        `INSERT INTO mail_search_items (
          message_id,
          thread_id,
          account_id,
          folder_id,
          subject,
          sender_name,
          sender_address,
          snippet,
          date_iso,
          date_ms,
          is_read,
          is_starred,
          has_attachments,
          indexed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(message_id) DO UPDATE SET
          thread_id = excluded.thread_id,
          account_id = excluded.account_id,
          folder_id = excluded.folder_id,
          subject = excluded.subject,
          sender_name = excluded.sender_name,
          sender_address = excluded.sender_address,
          snippet = excluded.snippet,
          date_iso = excluded.date_iso,
          date_ms = excluded.date_ms,
          is_read = excluded.is_read,
          is_starred = excluded.is_starred,
          has_attachments = excluded.has_attachments,
          indexed_at = excluded.indexed_at`,
        [
          messageId,
          item.threadId.trim(),
          item.accountId.trim(),
          item.folderId.trim(),
          (item.subject ?? '').trim(),
          (item.senderName ?? '').trim(),
          (item.senderAddress ?? '').trim(),
          (item.snippet ?? '').trim(),
          dateIso,
          dateMs,
          item.isRead ? 1 : 0,
          item.isStarred ? 1 : 0,
          item.hasAttachments ? 1 : 0,
          indexedAt,
        ],
      );
    }

    if (isLastChunk) {
      await enforceMailRetentionCapTx(tx, maxMailItems);
    }
  });
}

/**
 * Hydration helper for Mail message list/detail queries (`MailMessageSummary`,
 * `MailMessageDetail`, or `MailConversationMessage`).
 */
export async function upsertMailMessagesFromSummaries(
  cache: CacheStore,
  messages: readonly MailMessageIndexSource[],
  options?: UpsertMailSearchOptions,
): Promise<void> {
  if (messages.length === 0) {
    return;
  }
  const items: MailSearchItemInput[] = messages.map((msg) => ({
    messageId: msg.id,
    threadId: msg.thread_id,
    accountId: msg.account_id,
    folderId: msg.folder_id,
    subject: msg.subject,
    senderName: msg.from?.name ?? '',
    senderAddress: msg.from?.address ?? '',
    snippet: msg.snippet ?? '',
    date: msg.sort_at ?? msg.received_at ?? msg.sent_at ?? '',
    isRead: msg.is_read,
    isStarred: msg.is_flagged,
    hasAttachments: msg.has_attachments,
  }));
  await upsertMailSearchItems(cache, items, options);
}

/**
 * Hydration helper for Mail conversation list queries (`MailConversationSummary`).
 */
export async function upsertMailConversationsFromSummaries(
  cache: CacheStore,
  conversations: readonly MailConversationSummaryIndexSource[],
  options: UpsertMailConversationsOptions,
): Promise<void> {
  if (conversations.length === 0) {
    return;
  }
  const items: MailSearchItemInput[] = conversations.map((conv) => {
    const primarySender = conv.from ?? conv.participants?.[0] ?? null;
    return {
      messageId: conv.latest_message_id,
      threadId: conv.id,
      accountId: conv.account_id,
      folderId: options.folderId,
      subject: conv.subject,
      senderName: primarySender?.name ?? '',
      senderAddress: primarySender?.address ?? '',
      snippet: conv.snippet ?? '',
      date: conv.sort_at ?? conv.latest_at ?? '',
      isRead: conv.is_read,
      isStarred: conv.is_flagged,
      hasAttachments: conv.has_attachments,
    };
  });
  await upsertMailSearchItems(cache, items, options);
}

/**
 * Searches cached Email metadata offline using SQLite FTS5 (`unicode61 remove_diacritics 2`).
 */
export async function searchMailOffline(
  cache: CacheStore,
  query: string,
  options?: SearchMailOptions,
): Promise<MailSearchHit[]> {
  const ftsQuery = buildFts5MatchQuery(query);
  const hasExplicitFilter = Boolean(
    options?.accountId ||
      options?.folderId ||
      options?.unreadOnly ||
      options?.starredOnly ||
      options?.hasAttachmentsOnly,
  );
  if (!ftsQuery && !hasExplicitFilter) {
    return [];
  }
  const limit = clampSearchLimit(options?.limit);

  const whereClauses: string[] = [];
  const params: SqliteBindValue[] = [];
  if (ftsQuery) {
    whereClauses.push('mail_search_fts MATCH ?');
    params.push(ftsQuery);
  }

  if (options?.accountId) {
    whereClauses.push('m.account_id = ?');
    params.push(options.accountId);
  }
  if (options?.folderId) {
    whereClauses.push('m.folder_id = ?');
    params.push(options.folderId);
  }
  if (options?.unreadOnly) {
    whereClauses.push('m.is_read = 0');
  }
  if (options?.starredOnly) {
    whereClauses.push('m.is_starred = 1');
  }
  if (options?.hasAttachmentsOnly) {
    whereClauses.push('m.has_attachments = 1');
  }
  params.push(limit);

  return cache.withDatabase(async (db) => {
    const sql = ftsQuery
      ? `SELECT
          m.message_id,
          m.thread_id,
          m.account_id,
          m.folder_id,
          m.subject,
          m.sender_name,
          m.sender_address,
          m.snippet,
          m.date_iso,
          m.is_read,
          m.is_starred,
          m.has_attachments,
          bm25(mail_search_fts, 4.0, 2.0, 2.0, 1.5) AS rank
         FROM mail_search_fts
         JOIN mail_search_items m ON m.fts_rowid = mail_search_fts.rowid
         WHERE ${whereClauses.join(' AND ')}
         ORDER BY rank ASC, m.date_ms DESC, m.message_id ASC
         LIMIT ?`
      : `SELECT
          m.message_id,
          m.thread_id,
          m.account_id,
          m.folder_id,
          m.subject,
          m.sender_name,
          m.sender_address,
          m.snippet,
          m.date_iso,
          m.is_read,
          m.is_starred,
          m.has_attachments,
          0 AS rank
         FROM mail_search_items m
         WHERE ${whereClauses.join(' AND ')}
         ORDER BY m.date_ms DESC, m.message_id ASC
         LIMIT ?`;
    const rows = await db.getAll<RawMailSearchRow>(sql, params);

    return rows.map((row) => ({
      messageId: row.message_id,
      threadId: row.thread_id,
      accountId: row.account_id,
      folderId: row.folder_id,
      subject: row.subject,
      senderName: row.sender_name,
      senderAddress: row.sender_address,
      snippet: row.snippet,
      date: row.date_iso,
      isRead: row.is_read === 1,
      isStarred: row.is_starred === 1,
      hasAttachments: row.has_attachments === 1,
      rank: Number(row.rank),
    }));
  });
}

async function upsertContactRowTx(
  tx: SqliteTransaction,
  item: {
    readonly contactId: string;
    readonly addressBookId: string;
    readonly groupIds: readonly string[];
    readonly displayName: string;
    readonly firstName: string;
    readonly lastName: string;
    readonly organization: string;
    readonly emails: readonly string[];
    readonly phones: readonly string[];
    readonly etag: string | null;
    readonly indexedAt: string;
  },
): Promise<void> {
  const emailsText = item.emails.join('\n');
  const phonesText = buildPhonesSearchText(item.phones);
  await tx.run(
    `INSERT INTO contacts_search_items (
      contact_id,
      address_book_id,
      group_ids_json,
      display_name,
      first_name,
      last_name,
      organization,
      emails_json,
      emails_text,
      phones_json,
      phones_text,
      etag,
      indexed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(contact_id) DO UPDATE SET
      address_book_id = excluded.address_book_id,
      group_ids_json = excluded.group_ids_json,
      display_name = excluded.display_name,
      first_name = excluded.first_name,
      last_name = excluded.last_name,
      organization = excluded.organization,
      emails_json = excluded.emails_json,
      emails_text = excluded.emails_text,
      phones_json = excluded.phones_json,
      phones_text = excluded.phones_text,
      etag = excluded.etag,
      indexed_at = excluded.indexed_at`,
    [
      item.contactId,
      item.addressBookId,
      JSON.stringify(item.groupIds),
      item.displayName,
      item.firstName,
      item.lastName,
      item.organization,
      JSON.stringify(item.emails),
      emailsText,
      JSON.stringify(item.phones),
      phonesText,
      item.etag,
      item.indexedAt,
    ],
  );
}

/**
 * Authoritatively upserts cached Contacts into `contacts_search_items` (and
 * `contacts_search_fts` via SQLite triggers).
 */
export async function upsertContactSearchItems(
  cache: CacheStore,
  items: readonly ContactSearchItemInput[],
  options?: UpsertContactSearchOptions,
): Promise<void> {
  if (items.length === 0) {
    return;
  }
  const indexedAt = options?.now ?? new Date().toISOString();

  await runChunkedFtsWrite(cache, items, async (tx, chunk) => {
    for (const item of chunk) {
      const contactId = item.contactId.trim();
      if (!contactId) {
        continue;
      }
      const firstName = (item.firstName ?? '').trim();
      const lastName = (item.lastName ?? '').trim();
      const displayName = resolveDisplayName(item.displayName, firstName, lastName);
      await upsertContactRowTx(tx, {
        contactId,
        addressBookId: item.addressBookId.trim(),
        groupIds: dedupeIds(item.groupIds),
        displayName,
        firstName,
        lastName,
        organization: (item.organization ?? '').trim(),
        emails: dedupeStrings(item.emails),
        phones: dedupeStrings(item.phones),
        etag: item.etag ?? null,
        indexedAt,
      });
    }
  });
}

/**
 * Hydration helper for Contact list queries (`ContactSummary`).
 *
 * When a Contact's `etag` and `address_book_id` match the already-indexed row
 * (e.g. from an earlier detail fetch), richer secondary emails/phones and known
 * group memberships are preserved rather than downgraded by the list summary.
 * When `etag` changes or the Contact moved books, stale fields are replaced cleanly.
 */
export async function upsertContactsFromSummaries(
  cache: CacheStore,
  contacts: readonly ContactSummaryIndexSource[],
  options?: UpsertContactSummariesOptions,
): Promise<void> {
  if (contacts.length === 0) {
    return;
  }
  const indexedAt = options?.now ?? new Date().toISOString();
  const contextGroupId = options?.groupId?.trim() || null;

  await runChunkedFtsWrite(cache, contacts, async (tx, chunk) => {
    for (const contact of chunk) {
      const contactId = contact.id.trim();
      if (!contactId) {
        continue;
      }
      const addressBookId = contact.address_book_id.trim();
      const incomingEtag = contact.etag?.trim() || null;
      const existing = await tx.getFirst<RawExistingContactRow>(
        `SELECT address_book_id, group_ids_json, emails_json, phones_json, etag
         FROM contacts_search_items
         WHERE contact_id = ?`,
        [contactId],
      );

      const sameBook = existing !== null && existing.address_book_id === addressBookId;
      const sameVersion =
        sameBook &&
        incomingEtag !== null &&
        existing.etag !== null &&
        existing.etag === incomingEtag;

      const summaryEmails = dedupeStrings([contact.email]);
      const summaryPhones = dedupeStrings([contact.phone]);

      const emails = sameVersion
        ? dedupeStrings([...summaryEmails, ...parseJsonStringArray(existing.emails_json)])
        : summaryEmails;
      const phones = sameVersion
        ? dedupeStrings([...summaryPhones, ...parseJsonStringArray(existing.phones_json)])
        : summaryPhones;

      const baseGroups = sameBook ? parseJsonStringArray(existing.group_ids_json) : [];
      const groupIds = dedupeIds(contextGroupId ? [...baseGroups, contextGroupId] : baseGroups);

      const firstName = (contact.first_name ?? '').trim();
      const lastName = (contact.last_name ?? '').trim();
      const displayName = resolveDisplayName(contact.display_name, firstName, lastName);

      await upsertContactRowTx(tx, {
        contactId,
        addressBookId,
        groupIds,
        displayName,
        firstName,
        lastName,
        organization: (contact.organization ?? '').trim(),
        emails,
        phones,
        etag: incomingEtag,
        indexedAt,
      });
    }
  });
}

/**
 * Hydration helper for Contact detail queries (`ContactOutputBody`).
 * Extracts all `EMAIL` and `TEL` values from `details` (plus summary fallbacks)
 * and writes them authoritatively into `contacts_search_items`.
 */
export async function upsertContactFromDetail(
  cache: CacheStore,
  contact: ContactDetailIndexSource,
  options?: UpsertContactDetailOptions,
): Promise<void> {
  const contactId = contact.id.trim();
  if (!contactId) {
    return;
  }
  const indexedAt = options?.now ?? new Date().toISOString();
  const addressBookId = contact.address_book_id.trim();
  const detailEmails: string[] = [];
  const detailPhones: string[] = [];

  for (const detail of contact.details ?? []) {
    const kind = detail.kind.trim().toUpperCase();
    if (kind === 'EMAIL') {
      detailEmails.push(detail.value);
    } else if (kind === 'TEL') {
      detailPhones.push(detail.value);
    }
  }

  const emails = dedupeStrings([...detailEmails, contact.email]);
  const phones = dedupeStrings([...detailPhones, contact.phone]);
  const firstName = (contact.first_name ?? '').trim();
  const lastName = (contact.last_name ?? '').trim();
  const displayName = resolveDisplayName(contact.display_name, firstName, lastName);

  await serializeCacheFtsWrite(cache, () =>
    cache.withTransaction(
      async (tx) => {
        let groupIds: string[];
        if (options?.groupIds !== undefined) {
          groupIds = dedupeIds(options.groupIds);
        } else {
          const existing = await tx.getFirst<{ address_book_id: string; group_ids_json: string }>(
            'SELECT address_book_id, group_ids_json FROM contacts_search_items WHERE contact_id = ?',
            [contactId],
          );
          groupIds =
            existing && existing.address_book_id === addressBookId
              ? parseJsonStringArray(existing.group_ids_json)
              : [];
        }

        await upsertContactRowTx(tx, {
          contactId,
          addressBookId,
          groupIds,
          displayName,
          firstName,
          lastName,
          organization: (contact.organization ?? '').trim(),
          emails,
          phones,
          etag: contact.etag?.trim() || null,
          indexedAt,
        });
      },
      { priority: 'background' },
    ),
  );
}

/**
 * Searches cached Contacts offline using SQLite FTS5 (`unicode61 remove_diacritics 2`).
 */
export async function searchContactsOffline(
  cache: CacheStore,
  query: string,
  options?: SearchContactsOptions,
): Promise<ContactSearchHit[]> {
  const ftsQuery = buildFts5MatchQuery(query);
  if (!ftsQuery) {
    return [];
  }
  const limit = clampSearchLimit(options?.limit);

  const whereClauses: string[] = ['contacts_search_fts MATCH ?'];
  const params: SqliteBindValue[] = [ftsQuery];

  if (options?.addressBookId) {
    whereClauses.push('c.address_book_id = ?');
    params.push(options.addressBookId);
  }
  if (options?.groupId) {
    whereClauses.push(
      'EXISTS (SELECT 1 FROM json_each(c.group_ids_json) WHERE json_each.value = ?)',
    );
    params.push(options.groupId);
  }
  params.push(limit);

  return cache.withDatabase(async (db) => {
    const rows = await db.getAll<RawContactSearchRow>(
      `SELECT
        c.contact_id,
        c.address_book_id,
        c.group_ids_json,
        c.display_name,
        c.first_name,
        c.last_name,
        c.organization,
        c.emails_json,
        c.phones_json,
        bm25(contacts_search_fts, 4.0, 3.0, 3.0, 2.0, 2.0, 1.5) AS rank
       FROM contacts_search_fts
       JOIN contacts_search_items c ON c.fts_rowid = contacts_search_fts.rowid
       WHERE ${whereClauses.join(' AND ')}
       ORDER BY rank ASC, c.display_name COLLATE NOCASE ASC, c.contact_id ASC
       LIMIT ?`,
      params,
    );

    return rows.map((row) => ({
      contactId: row.contact_id,
      addressBookId: row.address_book_id,
      groupIds: parseJsonStringArray(row.group_ids_json),
      displayName: row.display_name,
      firstName: row.first_name,
      lastName: row.last_name,
      organization: row.organization,
      emails: parseJsonStringArray(row.emails_json),
      phones: parseJsonStringArray(row.phones_json),
      rank: Number(row.rank),
    }));
  });
}

function lookupCalendarName(
  calendarNameById: UpsertCalendarEventsOptions['calendarNameById'],
  calendarId: string,
): string {
  if (!calendarNameById) {
    return '';
  }
  if (calendarNameById instanceof Map) {
    return (calendarNameById.get(calendarId) ?? '').trim();
  }
  const value = (calendarNameById as Readonly<Record<string, string | undefined>>)[calendarId];
  return typeof value === 'string' ? value.trim() : '';
}

const COMPACT_ICAL_DATE_RE = /^(\d{4})(\d{2})(\d{2})$/;
const COMPACT_ICAL_DATETIME_RE = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/i;
const MONTHLY_ORDINAL_BYDAY_RE = /(?:^|;)BYDAY=(-?[1-5])(SU|MO|TU|WE|TH|FR|SA)(?:;|$)/i;
const WEEKDAY_INDEX_BY_CODE: Readonly<Record<RecurrenceWeekday, number>> = {
  SU: 0,
  MO: 1,
  TU: 2,
  WE: 3,
  TH: 4,
  FR: 5,
  SA: 6,
};

interface StoredRecurrenceRule extends RecurrenceRule {
  readonly monthly_by_ordinal?: number;
  readonly monthly_by_weekday?: RecurrenceWeekday;
}

interface ParsedIcalendarOverride {
  readonly recurrenceId: string;
  readonly cancelled: boolean;
  readonly start: string;
  readonly end: string;
  readonly wallStart: string;
  readonly wallEnd: string;
  readonly timezone: string;
  readonly allDay: boolean;
  readonly summary: string | null;
  readonly location: string | null;
  readonly description: string | null;
  readonly attendees: readonly string[] | null;
}

interface ParsedIcalendarRecurrenceData {
  readonly masterRRule: string | null;
  readonly excludedDates: readonly string[];
  readonly overrides: readonly ParsedIcalendarOverride[];
}

function formatRfc3339Utc(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function unescapeIcalText(raw: string): string {
  return raw
    .replace(/\\n/gi, '\n')
    .replace(/\\,/g, ',')
    .replace(/\\;/g, ';')
    .replace(/\\\\/g, '\\');
}

function extractIcalParam(header: string, paramName: string): string {
  const semiIdx = header.indexOf(';');
  if (semiIdx < 0) {
    return '';
  }
  const target = paramName.toUpperCase();
  for (const part of header.slice(semiIdx + 1).split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) {
      continue;
    }
    if (part.slice(0, eqIdx).trim().toUpperCase() === target) {
      return part.slice(eqIdx + 1).trim().replace(/^"+|"+$/g, '');
    }
  }
  return '';
}

function normalizeIcalDateTimeValue(
  rawValue: string,
  tzid: string,
): { readonly value: string; readonly wall: string; readonly allDay: boolean; readonly timezone: string } | null {
  const trimmed = rawValue.trim();
  const dateMatch = COMPACT_ICAL_DATE_RE.exec(trimmed);
  if (dateMatch) {
    const isoDate = `${dateMatch[1]}-${dateMatch[2]}-${dateMatch[3]}`;
    if (!isValidCivilDate(isoDate)) {
      return null;
    }
    return { value: isoDate, wall: isoDate, allDay: true, timezone: '' };
  }
  const dtMatch = COMPACT_ICAL_DATETIME_RE.exec(trimmed);
  if (!dtMatch) {
    return null;
  }
  const isoDate = `${dtMatch[1]}-${dtMatch[2]}-${dtMatch[3]}`;
  if (!isValidCivilDate(isoDate)) {
    return null;
  }
  const wall = `${isoDate}T${dtMatch[4]}:${dtMatch[5]}:${dtMatch[6]}`;
  if (dtMatch[7]) {
    return { value: `${wall}Z`, wall, allDay: false, timezone: 'UTC' };
  }
  if (tzid && isValidTimeZone(tzid)) {
    const zone = normalizeTimeZone(tzid);
    const ms = wallClockToInstant(wall, zone);
    if (Number.isFinite(ms)) {
      return { value: formatRfc3339Utc(ms), wall, allDay: false, timezone: zone };
    }
  }
  return { value: wall, wall, allDay: false, timezone: tzid };
}

function parseIcalendarRecurrenceData(
  icalendar: string | null | undefined,
): ParsedIcalendarRecurrenceData {
  if (!icalendar) {
    return { masterRRule: null, excludedDates: [], overrides: [] };
  }
  const unfolded = icalendar.replace(/\r?\n[ \t]/g, '');
  const lines = unfolded.split(/\r?\n/);
  const stack: string[] = [];

  let masterRRule: string | null = null;
  const excludedDates: string[] = [];
  const overrides: ParsedIcalendarOverride[] = [];

  let inVEvent = false;
  let veventProps: { readonly header: string; readonly name: string; readonly value: string }[] = [];

  const finalizeVEvent = () => {
    let recurrenceId: string | null = null;
    let rrule: string | null = null;
    let cancelled = false;
    let dtStart: ReturnType<typeof normalizeIcalDateTimeValue> = null;
    let dtEnd: ReturnType<typeof normalizeIcalDateTimeValue> = null;
    let summary: string | null = null;
    let location: string | null = null;
    let description: string | null = null;
    const attendees: string[] = [];
    const exdates: string[] = [];

    for (const prop of veventProps) {
      switch (prop.name) {
        case 'RECURRENCE-ID': {
          const tzid = extractIcalParam(prop.header, 'TZID');
          const parsed = normalizeIcalDateTimeValue(prop.value, tzid);
          if (parsed) {
            recurrenceId = parsed.value;
          }
          break;
        }
        case 'RRULE':
          rrule = prop.value.trim();
          break;
        case 'EXDATE': {
          const tzid = extractIcalParam(prop.header, 'TZID');
          for (const entry of prop.value.split(',')) {
            const parsed = normalizeIcalDateTimeValue(entry, tzid);
            if (parsed) {
              exdates.push(parsed.value);
            }
          }
          break;
        }
        case 'STATUS':
          if (prop.value.trim().toUpperCase() === 'CANCELLED') {
            cancelled = true;
          }
          break;
        case 'DTSTART': {
          const tzid = extractIcalParam(prop.header, 'TZID');
          dtStart = normalizeIcalDateTimeValue(prop.value, tzid);
          break;
        }
        case 'DTEND': {
          const tzid = extractIcalParam(prop.header, 'TZID');
          dtEnd = normalizeIcalDateTimeValue(prop.value, tzid);
          break;
        }
        case 'SUMMARY':
          summary = unescapeIcalText(prop.value).trim();
          break;
        case 'LOCATION':
          location = unescapeIcalText(prop.value).trim();
          break;
        case 'DESCRIPTION':
          description = unescapeIcalText(prop.value).trim();
          break;
        case 'ATTENDEE': {
          const cn = extractIcalParam(prop.header, 'CN');
          const addr = prop.value.trim().replace(/^mailto:/i, '');
          if (cn) attendees.push(cn);
          if (addr) attendees.push(addr);
          break;
        }
      }
    }

    if (recurrenceId === null) {
      if (rrule && !masterRRule) {
        masterRRule = rrule;
      }
      excludedDates.push(...exdates);
    } else {
      excludedDates.push(recurrenceId);
      if (!cancelled && dtStart) {
        overrides.push({
          recurrenceId,
          cancelled: false,
          start: dtStart.value,
          end: dtEnd?.value ?? '',
          wallStart: dtStart.wall,
          wallEnd: dtEnd?.wall ?? '',
          timezone: dtStart.timezone,
          allDay: dtStart.allDay,
          summary,
          location,
          description,
          attendees: attendees.length > 0 ? dedupeStrings(attendees) : null,
        });
      }
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    const upper = line.toUpperCase();
    if (upper.startsWith('BEGIN:')) {
      const comp = upper.slice(6).trim();
      stack.push(comp);
      if (comp === 'VEVENT' && stack.length === 2 && stack[0] === 'VCALENDAR') {
        inVEvent = true;
        veventProps = [];
      }
      continue;
    }
    if (upper.startsWith('END:')) {
      const comp = upper.slice(4).trim();
      if (inVEvent && comp === 'VEVENT' && stack.length === 2) {
        finalizeVEvent();
        inVEvent = false;
        veventProps = [];
      }
      stack.pop();
      continue;
    }
    if (!inVEvent || stack.length !== 2 || stack[1] !== 'VEVENT') {
      continue;
    }
    const colonIdx = line.indexOf(':');
    if (colonIdx <= 0) {
      continue;
    }
    const header = line.slice(0, colonIdx);
    const semiIdx = header.indexOf(';');
    const name = (semiIdx >= 0 ? header.slice(0, semiIdx) : header).trim().toUpperCase();
    const value = line.slice(colonIdx + 1);
    veventProps.push({ header, name, value });
  }

  return {
    masterRRule,
    excludedDates: dedupeIds(excludedDates),
    overrides,
  };
}

function resolveNormalizedRecurrence(
  rule: RecurrenceRule | null | undefined,
  rrule?: string | null,
  icalendar?: string | null,
): StoredRecurrenceRule | null {
  const rawRRule = rrule?.trim() || parseIcalendarRecurrenceData(icalendar).masterRRule;
  const attachMonthlyOrdinal = (base: RecurrenceRule): StoredRecurrenceRule => {
    if (base.frequency === 'monthly' && base.monthly_by === 'weekday' && rawRRule) {
      const match = MONTHLY_ORDINAL_BYDAY_RE.exec(rawRRule.replace(/^RRULE:/i, '').trim());
      if (match) {
        const ordinal = Number(match[1]);
        const weekday = match[2]!.toUpperCase() as RecurrenceWeekday;
        if (Number.isInteger(ordinal) && ordinal >= -5 && ordinal <= 5 && ordinal !== 0) {
          return {
            ...base,
            monthly_by_ordinal: ordinal,
            monthly_by_weekday: weekday,
          };
        }
      }
    }
    return base;
  };

  if (rule) {
    const normalized = normalizeRecurrenceRule(rule);
    if (normalized.frequency !== 'none') {
      return attachMonthlyOrdinal(normalized);
    }
  }
  if (rawRRule) {
    const parsed = parseRRuleToRecurrenceRule(rawRRule);
    if (parsed && parsed.frequency !== 'none') {
      return attachMonthlyOrdinal(parsed);
    }
  }
  return null;
}

function parseStoredRecurrenceRule(raw: string | null): StoredRecurrenceRule | null {
  if (!raw) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    const rule = parseApiRecurrenceRule(parsed);
    if (!rule || rule.frequency === 'none') {
      return null;
    }
    const record = parsed as Record<string, unknown>;
    const ordinal = record.monthly_by_ordinal;
    const weekday = record.monthly_by_weekday;
    if (
      rule.frequency === 'monthly' &&
      rule.monthly_by === 'weekday' &&
      typeof ordinal === 'number' &&
      Number.isInteger(ordinal) &&
      ordinal >= -5 &&
      ordinal <= 5 &&
      ordinal !== 0 &&
      typeof weekday === 'string' &&
      Object.hasOwn(WEEKDAY_INDEX_BY_CODE, weekday)
    ) {
      return {
        ...rule,
        monthly_by_ordinal: ordinal,
        monthly_by_weekday: weekday as RecurrenceWeekday,
      };
    }
    return rule;
  } catch {
    return null;
  }
}

interface NormalizedCalendarRowInput {
  readonly eventId: string;
  readonly recurrenceId: string;
  readonly calendarId: string;
  readonly calendarName: string;
  readonly summary: string;
  readonly location: string;
  readonly description: string;
  readonly attendees: readonly string[];
  readonly startsAt: string;
  readonly endsAt: string;
  readonly wallStart: string;
  readonly wallEnd: string;
  readonly timezone: string;
  readonly allDay: boolean;
  readonly recurring: boolean;
  readonly recurrenceJson: string | null;
  readonly excludedDates: readonly string[];
  readonly etag: string | null;
  readonly indexedAt: string;
}

async function upsertCalendarRowTx(
  tx: SqliteTransaction,
  item: NormalizedCalendarRowInput,
): Promise<void> {
  await tx.run(
    `INSERT INTO calendar_search_items (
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
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(event_id, recurrence_id) DO UPDATE SET
      calendar_id = excluded.calendar_id,
      calendar_name = excluded.calendar_name,
      summary = excluded.summary,
      location = excluded.location,
      description = excluded.description,
      attendees_json = excluded.attendees_json,
      attendees_text = excluded.attendees_text,
      starts_at = excluded.starts_at,
      ends_at = excluded.ends_at,
      wall_start = excluded.wall_start,
      wall_end = excluded.wall_end,
      timezone = excluded.timezone,
      all_day = excluded.all_day,
      recurring = excluded.recurring,
      recurrence_json = excluded.recurrence_json,
      excluded_dates_json = excluded.excluded_dates_json,
      etag = excluded.etag,
      indexed_at = excluded.indexed_at`,
    [
      item.eventId,
      item.recurrenceId,
      item.calendarId,
      item.calendarName,
      item.summary,
      item.location,
      item.description,
      JSON.stringify(item.attendees),
      item.attendees.join('\n'),
      item.startsAt,
      item.endsAt,
      item.wallStart,
      item.wallEnd,
      item.timezone,
      item.allDay ? 1 : 0,
      item.recurring ? 1 : 0,
      item.recurrenceJson,
      JSON.stringify(item.excludedDates),
      item.etag,
      item.indexedAt,
    ],
  );
}

/**
 * Authoritatively upserts cached Calendar events/occurrences into
 * `calendar_search_items` (and `calendar_search_fts` via SQLite triggers).
 */
export async function upsertCalendarSearchItems(
  cache: CacheStore,
  items: readonly CalendarSearchItemInput[],
  options?: UpsertCalendarSearchOptions,
): Promise<void> {
  if (items.length === 0) {
    return;
  }
  const indexedAt = options?.now ?? new Date().toISOString();

  await runChunkedFtsWrite(cache, items, async (tx, chunk) => {
    for (const item of chunk) {
      const eventId = item.eventId.trim();
      if (!eventId) {
        continue;
      }
      const start = (item.start ?? '').trim();
      const end = (item.end ?? '').trim();
      const allDay = item.allDay ?? isValidCivilDate(start);
      const recurrenceRule = resolveNormalizedRecurrence(item.recurrence, item.rrule);
      const recurring = Boolean(item.recurring || recurrenceRule !== null);
      const etag = item.etag?.trim() || null;

      if (etag) {
        await tx.run(
          "DELETE FROM calendar_search_items WHERE event_id = ? AND COALESCE(etag, '') <> ?",
          [eventId, etag],
        );
      }

      await upsertCalendarRowTx(tx, {
        eventId,
        recurrenceId: (item.recurrenceId ?? '').trim(),
        calendarId: item.calendarId.trim(),
        calendarName: (item.calendarName ?? '').trim(),
        summary: (item.summary ?? '').trim(),
        location: (item.location ?? '').trim(),
        description: (item.description ?? '').trim(),
        attendees: dedupeStrings(item.attendees),
        startsAt: start,
        endsAt: end,
        wallStart: (item.wallStart ?? '').trim(),
        wallEnd: (item.wallEnd ?? '').trim(),
        timezone: (item.timezone ?? '').trim(),
        allDay,
        recurring,
        recurrenceJson: recurrenceRule ? JSON.stringify(recurrenceRule) : null,
        excludedDates: dedupeIds(item.excludedDates),
        etag,
        indexedAt,
      });
    }
  });
}

/**
 * Hydration helper for full Calendar event documents (`CalendarEventDocument`).
 */
export async function upsertCalendarEventsFromDocuments(
  cache: CacheStore,
  events: readonly CalendarEventDocumentIndexSource[],
  options?: UpsertCalendarEventsOptions,
): Promise<void> {
  if (events.length === 0) {
    return;
  }
  const indexedAt = options?.now ?? new Date().toISOString();

  await runChunkedFtsWrite(cache, events, async (tx, chunk) => {
    for (const event of chunk) {
      const eventId = event.id.trim();
      if (!eventId) {
        continue;
      }
      const calendarId = event.calendar_id.trim();
      const calendarName = lookupCalendarName(options?.calendarNameById, calendarId);
      const etag = event.etag?.trim() || null;
      const start = (event.start ?? '').trim();
      const end = (event.end ?? '').trim();
      const allDay = isValidCivilDate(start);
      const icalData = parseIcalendarRecurrenceData(event.icalendar);
      const recurrenceRule = resolveNormalizedRecurrence(
        event.recurrence,
        icalData.masterRRule,
        null,
      );
      const attendees = dedupeStrings([
        ...(event.attendees ?? []),
        event.organizer,
      ]);
      const summary = (event.summary ?? '').trim();
      const location = (event.location ?? '').trim();
      const description = (event.description ?? '').trim();
      const timezone = (event.timezone ?? event.start_zone ?? '').trim();

      if (etag) {
        await tx.run(
          "DELETE FROM calendar_search_items WHERE event_id = ? AND COALESCE(etag, '') <> ?",
          [eventId, etag],
        );
      }

      await upsertCalendarRowTx(tx, {
        eventId,
        recurrenceId: (event.recurrence_id ?? '').trim(),
        calendarId,
        calendarName,
        summary,
        location,
        description,
        attendees,
        startsAt: start,
        endsAt: end,
        wallStart: (event.wall_start ?? '').trim(),
        wallEnd: (event.wall_end ?? '').trim(),
        timezone,
        allDay,
        recurring: Boolean(event.recurring || recurrenceRule !== null),
        recurrenceJson: recurrenceRule ? JSON.stringify(recurrenceRule) : null,
        excludedDates: icalData.excludedDates,
        etag,
        indexedAt,
      });

      // Also index non-cancelled RECURRENCE-ID override VEVENTs at their moved/edited dates.
      for (const override of icalData.overrides) {
        await upsertCalendarRowTx(tx, {
          eventId,
          recurrenceId: override.recurrenceId,
          calendarId,
          calendarName,
          summary: override.summary ?? summary,
          location: override.location ?? location,
          description: override.description ?? description,
          attendees: override.attendees ?? attendees,
          startsAt: override.start,
          endsAt: override.end,
          wallStart: override.wallStart,
          wallEnd: override.wallEnd,
          timezone: override.timezone || timezone,
          allDay: override.allDay,
          recurring: true,
          recurrenceJson: null,
          excludedDates: [],
          etag,
          indexedAt,
        });
      }
    }
  });
}

/**
 * Hydration helper for Calendar occurrence feeds (`CalendarEventResource`).
 * Preserves richer cached document fields (location, description, attendees,
 * recurrence rule, timezone) when re-hydrating the same `(event_id, recurrence_id)`
 * with an unchanged `etag` and `calendar_id`.
 */
export async function upsertCalendarOccurrences(
  cache: CacheStore,
  occurrences: readonly CalendarOccurrenceIndexSource[],
  options?: UpsertCalendarEventsOptions,
): Promise<void> {
  if (occurrences.length === 0) {
    return;
  }
  const indexedAt = options?.now ?? new Date().toISOString();

  await runChunkedFtsWrite(cache, occurrences, async (tx, chunk) => {
    for (const occ of chunk) {
      const eventId = occ.id.trim();
      if (!eventId) {
        continue;
      }
      const calendarId = occ.calendar_id.trim();
      const recurrenceId = (occ.recurrence_id ?? '').trim();
      const incomingEtag = occ.etag?.trim() || null;

      if (incomingEtag) {
        await tx.run(
          "DELETE FROM calendar_search_items WHERE event_id = ? AND COALESCE(etag, '') <> ?",
          [eventId, incomingEtag],
        );
      }

      const existing = await tx.getFirst<RawExistingCalendarRow>(
        `SELECT
          calendar_id,
          calendar_name,
          location,
          description,
          attendees_json,
          wall_start,
          wall_end,
          timezone,
          recurrence_json,
          excluded_dates_json,
          etag
         FROM calendar_search_items
         WHERE event_id = ? AND recurrence_id = ?`,
        [eventId, recurrenceId],
      );

      const sameVersion =
        existing !== null &&
        existing.calendar_id === calendarId &&
        incomingEtag !== null &&
        existing.etag !== null &&
        existing.etag === incomingEtag;

      const details = occ.occurrence_details ?? null;
      const incomingAttendees = details
        ? dedupeStrings([...(details.attendees ?? []), details.organizer])
        : [];
      const incomingLocation = (details?.location ?? '').trim();
      const incomingDescription = (details?.description ?? '').trim();
      const start = (occ.start ?? '').trim();
      const end = (occ.end ?? '').trim();
      const calendarName =
        lookupCalendarName(options?.calendarNameById, calendarId) ||
        (sameVersion ? existing.calendar_name : '');

      await upsertCalendarRowTx(tx, {
        eventId,
        recurrenceId,
        calendarId,
        calendarName,
        summary: (occ.summary ?? '').trim(),
        location: incomingLocation || (sameVersion ? existing.location : ''),
        description: incomingDescription || (sameVersion ? existing.description : ''),
        attendees:
          incomingAttendees.length > 0
            ? incomingAttendees
            : sameVersion
              ? parseJsonStringArray(existing.attendees_json)
              : [],
        startsAt: start,
        endsAt: end,
        wallStart: sameVersion ? existing.wall_start : '',
        wallEnd: sameVersion ? existing.wall_end : '',
        timezone: (occ.start_zone ?? '').trim() || (sameVersion ? existing.timezone : ''),
        allDay: isValidCivilDate(start),
        recurring: Boolean(occ.recurring),
        recurrenceJson: sameVersion ? existing.recurrence_json : null,
        excludedDates: sameVersion ? parseJsonStringArray(existing.excluded_dates_json) : [],
        etag: incomingEtag,
        indexedAt,
      });
    }
  });
}

interface ResolvedCalendarDateWindow {
  readonly timezone: string;
  readonly startMs: number | null;
  readonly endMs: number | null;
  readonly civilStart: string | null;
  readonly civilEnd: string | null;
  readonly empty: boolean;
}

function parseWindowBound(
  raw: string | undefined,
  timezone: string,
  isEnd: boolean,
): { readonly ms: number; readonly civilDate: string } | null {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed) {
    return null;
  }
  if (isValidCivilDate(trimmed)) {
    const ms = wallClockToInstant(`${trimmed}T00:00:00`, timezone);
    return Number.isFinite(ms) ? { ms, civilDate: trimmed } : null;
  }
  if (ZONED_TIMESTAMP_RE.test(trimmed)) {
    const ms = Date.parse(trimmed);
    if (!Number.isFinite(ms)) {
      return null;
    }
    const wall = instantToWallClock(ms, timezone);
    const datePart = wall.slice(0, 10);
    const timePart = wall.slice(11, 19);
    const civilDate = isEnd && timePart > '00:00:00' ? addCivilDays(datePart, 1) : datePart;
    return { ms, civilDate };
  }
  const wallParts = parseWallDateTime(trimmed);
  if (wallParts) {
    const datePart = formatCivilDateKey(wallParts.year, wallParts.month, wallParts.day);
    const ms = wallClockToInstant(trimmed, timezone);
    const hasTime = wallParts.hour > 0 || wallParts.minute > 0 || wallParts.second > 0;
    const civilDate = isEnd && hasTime ? addCivilDays(datePart, 1) : datePart;
    return Number.isFinite(ms) ? { ms, civilDate } : null;
  }
  return null;
}

function buildCalendarDateWindow(options?: SearchCalendarOptions): ResolvedCalendarDateWindow | null {
  const hasStart = Boolean(options?.start?.trim());
  const hasEnd = Boolean(options?.end?.trim());
  if (!hasStart && !hasEnd) {
    return null;
  }
  const timezone =
    options?.timezone && isValidTimeZone(options.timezone)
      ? normalizeTimeZone(options.timezone)
      : 'UTC';
  const startBound = parseWindowBound(options?.start, timezone, false);
  const endBound = parseWindowBound(options?.end, timezone, true);
  if ((hasStart && !startBound) || (hasEnd && !endBound)) {
    return {
      timezone,
      startMs: null,
      endMs: null,
      civilStart: null,
      civilEnd: null,
      empty: true,
    };
  }
  const empty =
    startBound !== null && endBound !== null && endBound.ms <= startBound.ms;
  return {
    timezone,
    startMs: startBound?.ms ?? null,
    endMs: endBound?.ms ?? null,
    civilStart: startBound?.civilDate ?? null,
    civilEnd: endBound?.civilDate ?? null,
    empty,
  };
}

function parseEventTimestampMs(raw: string, fallbackTimezone: string): number {
  const trimmed = raw.trim();
  if (!trimmed) {
    return Number.NaN;
  }
  if (ZONED_TIMESTAMP_RE.test(trimmed)) {
    return Date.parse(trimmed);
  }
  if (parseWallDateTime(trimmed)) {
    return wallClockToInstant(trimmed, fallbackTimezone);
  }
  if (isValidCivilDate(trimmed)) {
    return wallClockToInstant(`${trimmed}T00:00:00`, fallbackTimezone);
  }
  return Date.parse(trimmed);
}

function allDayOverlapsWindow(
  startDate: string,
  exclusiveEndDate: string,
  window: ResolvedCalendarDateWindow,
): boolean {
  const effectiveEnd =
    exclusiveEndDate && isValidCivilDate(exclusiveEndDate) && exclusiveEndDate > startDate
      ? exclusiveEndDate
      : addCivilDays(startDate, 1);
  if (window.civilStart !== null && effectiveEnd <= window.civilStart) {
    return false;
  }
  if (window.civilEnd !== null && startDate >= window.civilEnd) {
    return false;
  }
  return true;
}

function timedOverlapsWindow(
  startMs: number,
  endMs: number,
  window: ResolvedCalendarDateWindow,
): boolean {
  if (!Number.isFinite(startMs)) {
    return false;
  }
  const effectiveEndMs = Number.isFinite(endMs) && endMs > startMs ? endMs : startMs;
  if (effectiveEndMs === startMs) {
    if (window.startMs !== null && startMs < window.startMs) {
      return false;
    }
    if (window.endMs !== null && startMs >= window.endMs) {
      return false;
    }
    return true;
  }
  if (window.startMs !== null && effectiveEndMs <= window.startMs) {
    return false;
  }
  if (window.endMs !== null && startMs >= window.endMs) {
    return false;
  }
  return true;
}

interface ExpandedOccurrenceMatch {
  readonly start: string;
  readonly end: string;
  readonly recurrenceId: string;
}

function buildOccurrenceAtCivilDate(
  candidateDate: string,
  allDay: boolean,
  durationDays: number,
  baseStartTime: string,
  durationMs: number,
  eventTimezone: string,
  viewerTimezone: string,
  window: ResolvedCalendarDateWindow,
): ExpandedOccurrenceMatch | null {
  if (allDay) {
    const occEnd = addCivilDays(candidateDate, durationDays);
    if (!allDayOverlapsWindow(candidateDate, occEnd, window)) {
      return null;
    }
    return {
      start: candidateDate,
      end: occEnd,
      recurrenceId: candidateDate,
    };
  }

  const wallStart = `${candidateDate}T${baseStartTime}`;
  if (eventTimezone) {
    const startMs = wallClockToInstant(wallStart, eventTimezone);
    if (!Number.isFinite(startMs)) {
      return null;
    }
    const endMs = startMs + durationMs;
    if (!timedOverlapsWindow(startMs, endMs, window)) {
      return null;
    }
    const startIso = formatRfc3339Utc(startMs);
    const endIso = formatRfc3339Utc(endMs);
    return {
      start: startIso,
      end: endIso,
      recurrenceId: startIso,
    };
  }

  // Floating timed event (no explicit timezone): evaluate in viewer timezone.
  const startMs = wallClockToInstant(wallStart, viewerTimezone);
  if (!Number.isFinite(startMs)) {
    return null;
  }
  const endMs = startMs + durationMs;
  if (!timedOverlapsWindow(startMs, endMs, window)) {
    return null;
  }
  const endWall = instantToWallClock(endMs, viewerTimezone);
  return {
    start: wallStart,
    end: endWall,
    recurrenceId: wallStart,
  };
}

function isOccurrenceExcluded(
  candidateDate: string,
  match: ExpandedOccurrenceMatch,
  excludedSet: ReadonlySet<string>,
): boolean {
  if (excludedSet.size === 0) {
    return false;
  }
  return (
    excludedSet.has(match.recurrenceId) ||
    excludedSet.has(match.start) ||
    excludedSet.has(candidateDate)
  );
}

/**
 * Expands a cached repeating Calendar master row using `calendar-primitives/recurrence.ts`
 * and returns the first non-excluded occurrence overlapping `window` (or `null` if none overlaps).
 */
function findFirstRecurringOccurrenceInWindow(
  row: RawCalendarSearchRow,
  rule: StoredRecurrenceRule,
  window: ResolvedCalendarDateWindow,
): ExpandedOccurrenceMatch | null {
  const normalized = normalizeRecurrenceRule(rule);
  if (normalized.frequency === 'none') {
    return null;
  }
  const excludedSet = new Set(parseJsonStringArray(row.excluded_dates_json));

  const allDay = row.all_day === 1 || parseCivilDate(row.starts_at) !== null;
  const eventTimezone =
    row.timezone && isValidTimeZone(row.timezone)
      ? normalizeTimeZone(row.timezone)
      : ZONED_TIMESTAMP_RE.test(row.starts_at)
        ? 'UTC'
        : '';

  let baseStartDate = '';
  let baseStartTime = '00:00:00';
  let durationDays = 1;
  let durationMs = 0;

  if (allDay) {
    baseStartDate = row.starts_at.slice(0, 10);
    if (!isValidCivilDate(baseStartDate)) {
      return null;
    }
    const endDay = row.ends_at ? row.ends_at.slice(0, 10) : '';
    const diff = endDay && isValidCivilDate(endDay) ? diffCivilDays(baseStartDate, endDay) : null;
    durationDays = diff !== null && diff > 0 ? diff : 1;
  } else {
    const rawWall = row.wall_start?.trim()
      ? row.wall_start.trim()
      : eventTimezone && ZONED_TIMESTAMP_RE.test(row.starts_at)
        ? instantToWallClock(Date.parse(row.starts_at), eventTimezone)
        : row.starts_at.trim();
    const split = splitWallDateTime(rawWall);
    baseStartDate = split.date;
    if (!isValidCivilDate(baseStartDate)) {
      return null;
    }
    const parsedTime = split.time || '00:00:00';
    baseStartTime = parsedTime.length === 5 ? `${parsedTime}:00` : parsedTime;

    const startMs = parseEventTimestampMs(row.starts_at, eventTimezone || window.timezone);
    const endMs = row.ends_at
      ? parseEventTimestampMs(row.ends_at, eventTimezone || window.timezone)
      : startMs;
    durationMs = Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs ? endMs - startMs : 0;
  }

  const interval = normalized.interval ?? 1;
  const maxCount = normalized.count ?? 0;
  const untilDate = normalized.until ?? null;
  const durationBufferDays = allDay
    ? durationDays + 2
    : Math.ceil(durationMs / 86_400_000) + 2;
  const openEndedLookaheadDays =
    normalized.frequency === 'yearly'
      ? Math.max(366, interval * 366 * 4)
      : Math.max(366, interval * 400);
  const upperStopDate = window.civilEnd
    ? addCivilDays(window.civilEnd, 2)
    : window.civilStart
      ? addCivilDays(window.civilStart, openEndedLookaheadDays)
      : null;

  let emitted = 0;
  let steps = 0;

  const testCandidate = (
    candidateDate: string,
  ): { readonly stop: boolean; readonly match: ExpandedOccurrenceMatch | null } => {
    if (untilDate !== null && candidateDate > untilDate) {
      return { stop: true, match: null };
    }
    if (upperStopDate !== null && candidateDate > upperStopDate) {
      return { stop: true, match: null };
    }
    emitted += 1;
    const match = buildOccurrenceAtCivilDate(
      candidateDate,
      allDay,
      durationDays,
      baseStartTime,
      durationMs,
      eventTimezone,
      window.timezone,
      window,
    );
    if (match && !isOccurrenceExcluded(candidateDate, match, excludedSet)) {
      return { stop: true, match };
    }
    if (maxCount > 0 && emitted >= maxCount) {
      return { stop: true, match: null };
    }
    return { stop: false, match: null };
  };

  if (normalized.frequency === 'daily') {
    const weekdaySet =
      normalized.weekdays && normalized.weekdays.length > 0
        ? new Set<string>(normalized.weekdays)
        : null;
    let cur = baseStartDate;

    if (!maxCount && !weekdaySet && window.civilStart) {
      const target = addCivilDays(window.civilStart, -durationBufferDays);
      const diff = diffCivilDays(baseStartDate, target);
      if (diff !== null && diff > 0) {
        const skip = Math.floor(diff / interval);
        cur = addCivilDays(baseStartDate, skip * interval);
      }
    }

    while (cur && steps < MAX_RECURRENCE_EXPANSION_STEPS) {
      steps += 1;
      if (untilDate !== null && cur > untilDate) {
        break;
      }
      if (upperStopDate !== null && cur > upperStopDate) {
        break;
      }
      const code = weekdayCodeForDate(cur);
      if (!weekdaySet || (code !== null && weekdaySet.has(code))) {
        const res = testCandidate(cur);
        if (res.match) return res.match;
        if (res.stop) break;
      }
      cur = addCivilDays(cur, interval);
    }
    return null;
  }

  if (normalized.frequency === 'weekly') {
    const startWeekday = weekdayCodeForDate(baseStartDate);
    if (!startWeekday) {
      return null;
    }
    const rawWeekdays =
      normalized.weekdays && normalized.weekdays.length > 0
        ? (normalized.weekdays as RecurrenceWeekday[])
        : [startWeekday];
    const sortedOffsets = [...new Set(rawWeekdays)]
      .map((code) => MONDAY_FIRST_WEEKDAY_OFFSETS[code])
      .filter((offset): offset is number => typeof offset === 'number')
      .sort((a, b) => a - b);
    if (sortedOffsets.length === 0) {
      return null;
    }

    const week0Monday = firstOfWeek(baseStartDate, 'monday');
    if (!week0Monday) {
      return null;
    }
    let weekIndex = 0;
    if (!maxCount && window.civilStart) {
      const target = addCivilDays(window.civilStart, -durationBufferDays - 7);
      const diff = diffCivilDays(week0Monday, target);
      if (diff !== null && diff > 0) {
        weekIndex = Math.floor(diff / (interval * 7));
      }
    }

    while (steps < MAX_RECURRENCE_EXPANSION_STEPS) {
      steps += 1;
      const weekMonday = addCivilDays(week0Monday, weekIndex * interval * 7);
      if (!weekMonday) {
        break;
      }
      if (untilDate !== null && weekMonday > untilDate) {
        break;
      }
      if (upperStopDate !== null && weekMonday > upperStopDate) {
        break;
      }
      for (const offset of sortedOffsets) {
        const candidate = addCivilDays(weekMonday, offset);
        if (!candidate || candidate < baseStartDate) {
          continue;
        }
        const res = testCandidate(candidate);
        if (res.match) return res.match;
        if (res.stop) return null;
      }
      weekIndex += 1;
    }
    return null;
  }

  if (normalized.frequency === 'monthly') {
    const startParts = parseCivilDate(baseStartDate);
    if (!startParts) {
      return null;
    }
    const startDow = weekdayOfCivilDate(baseStartDate);
    const startOrdinal = Math.floor((startParts.day - 1) / 7) + 1;
    let stepIndex = 0;

    if (!maxCount && window.civilStart) {
      const winParts = parseCivilDate(window.civilStart);
      if (winParts) {
        const monthDiff =
          (winParts.year - startParts.year) * 12 + (winParts.month - startParts.month) - 2;
        if (monthDiff > 0) {
          stepIndex = Math.floor(monthDiff / interval);
        }
      }
    }

    while (steps < MAX_RECURRENCE_EXPANSION_STEPS) {
      steps += 1;
      const totalMonths = startParts.year * 12 + (startParts.month - 1) + stepIndex * interval;
      const year = Math.floor(totalMonths / 12);
      const month = (totalMonths % 12) + 1;
      if (year > 9999) {
        break;
      }
      const firstOfMonth = formatCivilDateKey(year, month, 1);
      if (untilDate !== null && firstOfMonth > untilDate) {
        break;
      }
      if (upperStopDate !== null && firstOfMonth > upperStopDate) {
        break;
      }

      let candidate = '';
      if (normalized.monthly_by === 'weekday') {
        const targetDow =
          rule.monthly_by_weekday !== undefined
            ? WEEKDAY_INDEX_BY_CODE[rule.monthly_by_weekday]
            : startDow;
        const targetOrdinal = rule.monthly_by_ordinal ?? startOrdinal;
        if (targetDow >= 0) {
          if (targetOrdinal < 0) {
            const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
            const lastOfMonth = formatCivilDateKey(year, month, lastDay);
            const lastDow = weekdayOfCivilDate(lastOfMonth);
            if (lastDow >= 0) {
              const day =
                lastDay - ((lastDow - targetDow + 7) % 7) - (Math.abs(targetOrdinal) - 1) * 7;
              if (day >= 1) {
                const maybe = formatCivilDateKey(year, month, day);
                if (isValidCivilDate(maybe)) {
                  candidate = maybe;
                }
              }
            }
          } else {
            const firstDow = weekdayOfCivilDate(firstOfMonth);
            if (firstDow >= 0) {
              const day = 1 + ((targetDow - firstDow + 7) % 7) + (targetOrdinal - 1) * 7;
              const maybe = formatCivilDateKey(year, month, day);
              if (isValidCivilDate(maybe)) {
                candidate = maybe;
              }
            }
          }
        }
      } else {
        const maybe = formatCivilDateKey(year, month, startParts.day);
        if (isValidCivilDate(maybe)) {
          candidate = maybe;
        }
      }

      if (candidate && candidate >= baseStartDate) {
        const res = testCandidate(candidate);
        if (res.match) return res.match;
        if (res.stop) break;
      }
      stepIndex += 1;
    }
    return null;
  }

  // 'yearly'
  const startParts = parseCivilDate(baseStartDate);
  if (!startParts) {
    return null;
  }
  let stepIndex = 0;
  if (!maxCount && window.civilStart) {
    const winParts = parseCivilDate(window.civilStart);
    if (winParts) {
      const yearDiff = winParts.year - startParts.year - 1;
      if (yearDiff > 0) {
        stepIndex = Math.floor(yearDiff / interval);
      }
    }
  }

  while (steps < MAX_RECURRENCE_EXPANSION_STEPS) {
    steps += 1;
    const year = startParts.year + stepIndex * interval;
    if (year > 9999) {
      break;
    }
    const yearStart = formatCivilDateKey(year, 1, 1);
    if (untilDate !== null && yearStart > untilDate) {
      break;
    }
    if (upperStopDate !== null && yearStart > upperStopDate) {
      break;
    }
    const candidate = formatCivilDateKey(year, startParts.month, startParts.day);
    if (isValidCivilDate(candidate) && candidate >= baseStartDate) {
      const res = testCandidate(candidate);
      if (res.match) return res.match;
      if (res.stop) break;
    }
    stepIndex += 1;
  }
  return null;
}

function rowMatchesCalendarWindow(
  row: RawCalendarSearchRow,
  window: ResolvedCalendarDateWindow,
): ExpandedOccurrenceMatch | null {
  if (row.recurring === 1 && row.recurrence_id === '' && row.recurrence_json) {
    const rule = parseStoredRecurrenceRule(row.recurrence_json);
    if (rule) {
      return findFirstRecurringOccurrenceInWindow(row, rule, window);
    }
  }

  const allDay = row.all_day === 1 || parseCivilDate(row.starts_at) !== null;
  if (allDay) {
    const startDate = row.starts_at.slice(0, 10);
    if (!isValidCivilDate(startDate)) {
      return null;
    }
    if (!allDayOverlapsWindow(startDate, row.ends_at.slice(0, 10), window)) {
      return null;
    }
    return {
      start: row.starts_at,
      end: row.ends_at,
      recurrenceId: row.recurrence_id,
    };
  }

  const eventTz =
    row.timezone && isValidTimeZone(row.timezone)
      ? normalizeTimeZone(row.timezone)
      : window.timezone;
  const startMs = parseEventTimestampMs(row.starts_at, eventTz);
  const endMs = row.ends_at ? parseEventTimestampMs(row.ends_at, eventTz) : startMs;
  if (!timedOverlapsWindow(startMs, endMs, window)) {
    return null;
  }
  return {
    start: row.starts_at,
    end: row.ends_at,
    recurrenceId: row.recurrence_id,
  };
}

/**
 * Searches cached Calendar events offline using SQLite FTS5 (`unicode61 remove_diacritics 2`),
 * supporting Calendar and Date-range filters with offline recurrence expansion via
 * `calendar-primitives/recurrence.ts`.
 */
export async function searchCalendarOffline(
  cache: CacheStore,
  query: string,
  options?: SearchCalendarOptions,
): Promise<CalendarSearchHit[]> {
  const ftsQuery = buildFts5MatchQuery(query);
  const dateWindow = buildCalendarDateWindow(options);
  const hasExplicitFilter = Boolean(options?.calendarId?.trim() || dateWindow !== null);
  if (!ftsQuery && !hasExplicitFilter) {
    return [];
  }
  if (dateWindow?.empty) {
    return [];
  }

  const limit = clampSearchLimit(options?.limit);
  const whereClauses: string[] = [];
  const params: SqliteBindValue[] = [];

  if (ftsQuery) {
    whereClauses.push('calendar_search_fts MATCH ?');
    params.push(ftsQuery);
  }
  if (options?.calendarId?.trim()) {
    whereClauses.push('e.calendar_id = ?');
    params.push(options.calendarId.trim());
  }

  return cache.withDatabase(async (db) => {
    const sql = ftsQuery
      ? `SELECT
          e.event_id,
          e.recurrence_id,
          e.calendar_id,
          e.calendar_name,
          e.summary,
          e.location,
          e.description,
          e.attendees_json,
          e.starts_at,
          e.ends_at,
          e.wall_start,
          e.wall_end,
          e.timezone,
          e.all_day,
          e.recurring,
          e.recurrence_json,
          e.excluded_dates_json,
          e.etag,
          bm25(calendar_search_fts, 12.0, 5.0, 4.0, 1.0) AS rank
         FROM calendar_search_fts
         JOIN calendar_search_items e ON e.fts_rowid = calendar_search_fts.rowid
         WHERE ${whereClauses.join(' AND ')}
         ORDER BY rank ASC, e.starts_at ASC, e.event_id ASC, e.recurrence_id ASC`
      : `SELECT
          e.event_id,
          e.recurrence_id,
          e.calendar_id,
          e.calendar_name,
          e.summary,
          e.location,
          e.description,
          e.attendees_json,
          e.starts_at,
          e.ends_at,
          e.wall_start,
          e.wall_end,
          e.timezone,
          e.all_day,
          e.recurring,
          e.recurrence_json,
          e.excluded_dates_json,
          e.etag,
          0 AS rank
         FROM calendar_search_items e
         ${whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : ''}
         ORDER BY e.starts_at ASC, e.event_id ASC, e.recurrence_id ASC`;

    const rows = await db.getAll<RawCalendarSearchRow>(sql, params);
    const seenSeriesText = new Set<string>();
    const hits: CalendarSearchHit[] = [];

    for (const row of rows) {
      let start = row.starts_at;
      let end = row.ends_at;
      let recurrenceId = row.recurrence_id;

      if (dateWindow) {
        const matched = rowMatchesCalendarWindow(row, dateWindow);
        if (!matched) {
          continue;
        }
        start = matched.start;
        end = matched.end;
        recurrenceId = matched.recurrenceId;
      }

      // Deduplicate identical-text occurrence rows of the same series while preserving
      // distinct exception text (matching server `internal/calendar/search_store.go`).
      const dedupeKey = `${row.event_id}\u0000${row.summary}\u0000${row.location}\u0000${row.description}`;
      if (seenSeriesText.has(dedupeKey)) {
        continue;
      }
      seenSeriesText.add(dedupeKey);

      hits.push({
        eventId: row.event_id,
        recurrenceId,
        calendarId: row.calendar_id,
        calendarName: row.calendar_name,
        summary: row.summary,
        location: row.location,
        description: row.description,
        attendees: parseJsonStringArray(row.attendees_json),
        start,
        end,
        timezone: row.timezone,
        allDay: row.all_day === 1,
        recurring: row.recurring === 1,
        rank: Number(row.rank),
      });

      if (hits.length >= limit) {
        break;
      }
    }

    return hits;
  });
}

export async function evictCalendarSearchItems(
  cache: CacheStore,
  eventIds: readonly string[],
): Promise<number> {
  const ids = dedupeIds(eventIds);
  if (ids.length === 0) {
    return 0;
  }
  return serializeCacheFtsWrite(cache, () =>
    cache.withTransaction(async (tx) => {
      let total = 0;
      for (const id of ids) {
        const res = await tx.run('DELETE FROM calendar_search_items WHERE event_id = ?', [id]);
        total += res.changes;
      }
      return total;
    }),
  );
}

export async function evictCalendarSearchItemsByCalendar(
  cache: CacheStore,
  calendarId: string,
): Promise<number> {
  const trimmed = calendarId.trim();
  if (!trimmed) {
    return 0;
  }
  return serializeCacheFtsWrite(cache, () =>
    cache.withDatabase(async (db) => {
      const res = await db.run('DELETE FROM calendar_search_items WHERE calendar_id = ?', [trimmed]);
      return res.changes;
    }),
  );
}

function normalizeTaskTag(raw: string | null | undefined): string {
  if (typeof raw !== 'string') {
    return '';
  }
  return raw.trim().replace(/^#+/, '').trim().toLowerCase();
}

function normalizeTaskTags(tags: readonly (string | null | undefined)[] | null | undefined): string[] {
  if (!tags || tags.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    const norm = normalizeTaskTag(raw);
    if (!norm || seen.has(norm)) {
      continue;
    }
    seen.add(norm);
    out.push(norm);
  }
  return out;
}

function normalizeTaskPriority(raw: string | null | undefined): TaskSearchPriority {
  const lower = (raw ?? '').trim().toLowerCase();
  if (lower === 'low' || lower === 'medium' || lower === 'high') {
    return lower;
  }
  return 'none';
}

function formatTaskRefPair(
  taskNumber: number | undefined,
  explicitRef: string | null | undefined,
): { readonly taskNumber: number; readonly taskRef: string; readonly taskRefSearch: string } {
  let num =
    typeof taskNumber === 'number' && Number.isSafeInteger(taskNumber) && taskNumber > 0
      ? taskNumber
      : 0;
  const trimmedRef = (explicitRef ?? '').trim();
  if (num === 0 && trimmedRef) {
    const match = /^T-0*(\d+)$/i.exec(trimmedRef);
    if (match) {
      const parsed = Number(match[1]);
      if (Number.isSafeInteger(parsed) && parsed > 0) {
        num = parsed;
      }
    }
  }
  if (num > 0) {
    const canonical = trimmedRef || (num < 10 ? `T-0${num}` : `T-${num}`);
    const refSearch = num < 10 ? `${canonical} T-${num}` : canonical;
    return { taskNumber: num, taskRef: canonical, taskRefSearch: refSearch };
  }
  return { taskNumber: 0, taskRef: trimmedRef, taskRefSearch: trimmedRef };
}

function lookupColumnMeta(
  columnMetaById: UpsertTasksFromResourcesOptions['columnMetaById'],
  columnId: string,
): { readonly name: string; readonly role: string } {
  if (!columnMetaById || !columnId) {
    return { name: '', role: '' };
  }
  const entry =
    columnMetaById instanceof Map
      ? columnMetaById.get(columnId)
      : (
          columnMetaById as Readonly<
            Record<string, { readonly name: string; readonly role?: string | null } | undefined>
          >
        )[columnId];
  return {
    name: (entry?.name ?? '').trim(),
    role: (entry?.role ?? '').trim(),
  };
}

function resolveTaskToday(options?: SearchTasksOptions): string {
  const explicit = options?.today?.trim() ?? '';
  if (explicit && isValidCivilDate(explicit)) {
    return explicit;
  }
  const timezone =
    options?.timezone && isValidTimeZone(options.timezone)
      ? normalizeTimeZone(options.timezone)
      : 'UTC';
  return instantToWallClock(new Date(), timezone).slice(0, 10);
}

function escapeSqlLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

const EXPLICIT_TASK_REF_RE = /^t-(\d+)$/i;

/**
 * Builds an FTS5 `MATCH` expression for `tasks_search_fts` matching server
 * column-scoping semantics (`internal/tasks/search_query.go`):
 * - Ordinary tokens only query `{title tags description waiting_on}` so bare
 *   numbers (`"7"`) or `"t"` never accidentally match `task_ref`.
 * - Explicit `T-<digits>` tokens query `task_ref` as well as text columns.
 */
function buildTaskFts5MatchQuery(rawQuery: string): string | null {
  const words = rawQuery.match(/[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*/gu);
  if (!words || words.length === 0) {
    return null;
  }
  const seen = new Set<string>();
  const clauses: string[] = [];

  for (const word of words) {
    const refMatch = EXPLICIT_TASK_REF_RE.exec(word);
    if (refMatch) {
      const digits = refMatch[1]!;
      const key = `ref:${digits}`;
      if (!seen.has(key)) {
        seen.add(key);
        clauses.push(
          `({task_ref} : ("t" "${digits}"*) OR {title tags description waiting_on} : ("t"* "${digits}"*))`,
        );
      }
      if (clauses.length >= MAX_FTS5_QUERY_TOKENS) {
        break;
      }
      continue;
    }

    for (const part of word.split('-')) {
      if (!part) {
        continue;
      }
      const key = `txt:${part.toLowerCase()}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      clauses.push(`{title tags description waiting_on} : "${part}"*`);
      if (clauses.length >= MAX_FTS5_QUERY_TOKENS) {
        break;
      }
    }
    if (clauses.length >= MAX_FTS5_QUERY_TOKENS) {
      break;
    }
  }

  return clauses.length > 0 ? clauses.join(' ') : null;
}

/**
 * Authoritatively upserts cached Tasks into `tasks_search_items` (and
 * `tasks_search_fts` via SQLite triggers).
 */
export async function upsertTaskSearchItems(
  cache: CacheStore,
  items: readonly TaskSearchItemInput[],
  options?: UpsertTaskSearchOptions,
): Promise<void> {
  if (items.length === 0) {
    return;
  }
  const indexedAt = options?.now ?? new Date().toISOString();

  await runChunkedFtsWrite(cache, items, async (tx, chunk) => {
    for (const item of chunk) {
      const taskId = item.taskId.trim();
      if (!taskId) {
        continue;
      }
      const { taskNumber, taskRef, taskRefSearch } = formatTaskRefPair(
        item.taskNumber,
        item.ref,
      );
      const tags = normalizeTaskTags(item.tags);
      const waitingOn = dedupeStrings(item.waitingOn);
      const isBlocked = item.isBlocked ?? waitingOn.length > 0;
      const nullableText = (val: string | null | undefined): string | null => {
        const trimmed = (val ?? '').trim();
        return trimmed ? trimmed : null;
      };

      await tx.run(
        `INSERT INTO tasks_search_items (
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
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(task_id) DO UPDATE SET
          task_number = excluded.task_number,
          task_ref = excluded.task_ref,
          task_ref_search = excluded.task_ref_search,
          parent_id = excluded.parent_id,
          parent_title = excluded.parent_title,
          column_id = excluded.column_id,
          column_name = excluded.column_name,
          column_role = excluded.column_role,
          title = excluded.title,
          description = excluded.description,
          priority = excluded.priority,
          due_date = excluded.due_date,
          due_time = excluded.due_time,
          start_date = excluded.start_date,
          return_date = excluded.return_date,
          completed_at = excluded.completed_at,
          archived_at = excluded.archived_at,
          deleted_at = excluded.deleted_at,
          has_recurrence = excluded.has_recurrence,
          is_blocked = excluded.is_blocked,
          tags_json = excluded.tags_json,
          tags_text = excluded.tags_text,
          waiting_on_json = excluded.waiting_on_json,
          waiting_on_text = excluded.waiting_on_text,
          etag = excluded.etag,
          updated_at = excluded.updated_at,
          indexed_at = excluded.indexed_at`,
        [
          taskId,
          taskNumber,
          taskRef,
          taskRefSearch,
          nullableText(item.parentId),
          (item.parentTitle ?? '').trim(),
          (item.columnId ?? '').trim(),
          (item.columnName ?? '').trim(),
          (item.columnRole ?? '').trim(),
          (item.title ?? '').trim(),
          (item.description ?? '').trim(),
          normalizeTaskPriority(item.priority),
          nullableText(item.dueDate),
          nullableText(item.dueTime),
          nullableText(item.startDate),
          nullableText(item.returnDate),
          nullableText(item.completedAt),
          nullableText(item.archivedAt),
          nullableText(item.deletedAt),
          item.hasRecurrence ? 1 : 0,
          isBlocked ? 1 : 0,
          JSON.stringify(tags),
          tags.join(' '),
          JSON.stringify(waitingOn),
          waitingOn.join('\n'),
          nullableText(item.etag),
          (item.updatedAt ?? '').trim(),
          indexedAt,
        ],
      );
    }
  });
}

/**
 * Hydration helper for Tasks API responses (`TaskResource`), automatically
 * indexing any nested 1-level `subtasks` as well.
 */
export async function upsertTasksFromResources(
  cache: CacheStore,
  tasks: readonly TaskResourceIndexSource[],
  options?: UpsertTasksFromResourcesOptions,
): Promise<void> {
  if (tasks.length === 0) {
    return;
  }
  const flattened: TaskSearchItemInput[] = [];
  const toInput = (
    task: TaskResourceIndexSource,
    fallbackParentTitle?: string,
  ): TaskSearchItemInput => {
    const colMeta = lookupColumnMeta(options?.columnMetaById, task.column_id);
    const waitingLabels = (task.waiting_on ?? []).map(
      (entry) => entry.label?.trim() || entry.task_ref?.trim() || entry.target_id?.trim() || '',
    );
    const waitingOn = dedupeStrings(waitingLabels);
    return {
      taskId: task.id,
      taskNumber: task.task_number,
      ref: task.ref,
      parentId: task.parent_id ?? null,
      parentTitle: task.parent_title ?? fallbackParentTitle ?? '',
      columnId: task.column_id,
      columnName: colMeta.name,
      columnRole: colMeta.role,
      title: task.title,
      description: task.description ?? '',
      priority: task.priority,
      dueDate: task.due_date ?? null,
      dueTime: task.due_time ?? null,
      startDate: task.start_date ?? null,
      returnDate: task.return_date ?? null,
      completedAt: task.completed_at ?? null,
      archivedAt: task.archived_at ?? null,
      deletedAt: task.deleted_at ?? null,
      hasRecurrence: Boolean(task.has_recurrence),
      isBlocked: task.is_blocked ?? waitingOn.length > 0,
      tags: task.tags ?? [],
      waitingOn,
      etag: task.etag ?? null,
      updatedAt: task.updated_at ?? '',
    };
  };

  for (const task of tasks) {
    flattened.push(toInput(task));
    for (const sub of task.subtasks ?? []) {
      flattened.push(toInput(sub, task.title));
    }
  }

  await upsertTaskSearchItems(cache, flattened, { now: options?.now });
}

/**
 * Searches cached Tasks offline using SQLite FTS5 (`unicode61 remove_diacritics 2`),
 * supporting Due today, Overdue, High priority, Open, Done, Blocked, Recurring,
 * `Archive`, Trash, Stage (`columnId`), and nested `#tag` filter predicates.
 */
export async function searchTasksOffline(
  cache: CacheStore,
  query: string,
  options?: SearchTasksOptions,
): Promise<TaskSearchHit[]> {
  const ftsQuery = buildTaskFts5MatchQuery(query);
  const normalizedTag = normalizeTaskTag(options?.tag);
  const hasExplicitFilter = Boolean(
    options?.dueToday ||
      options?.overdue ||
      options?.highPriority ||
      options?.priority ||
      options?.openOnly ||
      options?.doneOnly ||
      options?.blockedOnly ||
      options?.recurringOnly ||
      options?.inArchive ||
      options?.inTrash ||
      options?.columnId?.trim() ||
      normalizedTag,
  );
  if (!ftsQuery && !hasExplicitFilter) {
    return [];
  }

  const limit = clampSearchLimit(options?.limit);
  const today = resolveTaskToday(options);
  const whereClauses: string[] = [];
  const params: SqliteBindValue[] = [];

  if (ftsQuery) {
    whereClauses.push('tasks_search_fts MATCH ?');
    params.push(ftsQuery);
  }

  // Archive / Trash lifecycle scope (default: active tasks only; Archive + Trash OR'd, matching server).
  const inArchive = Boolean(options?.inArchive);
  const inTrash = Boolean(options?.inTrash);
  if (inArchive && inTrash) {
    whereClauses.push('((t.archived_at IS NOT NULL AND t.deleted_at IS NULL) OR t.deleted_at IS NOT NULL)');
  } else if (inArchive) {
    whereClauses.push('(t.archived_at IS NOT NULL AND t.deleted_at IS NULL)');
  } else if (inTrash) {
    whereClauses.push('(t.deleted_at IS NOT NULL)');
  } else {
    whereClauses.push('(t.archived_at IS NULL AND t.deleted_at IS NULL)');
  }

  if (options?.dueToday) {
    whereClauses.push('(t.due_date = ?)');
    params.push(today);
  }
  if (options?.overdue) {
    whereClauses.push(
      '(t.due_date IS NOT NULL AND t.due_date < ? AND (t.completed_at IS NULL OR (t.return_date IS NOT NULL AND t.return_date <= ?)))',
    );
    params.push(today, today);
  }
  if (options?.highPriority) {
    whereClauses.push("(t.priority = 'high')");
  }
  if (options?.priority) {
    whereClauses.push('(t.priority = ?)');
    params.push(normalizeTaskPriority(options.priority));
  }
  if (options?.openOnly) {
    whereClauses.push(
      '(t.completed_at IS NULL OR (t.return_date IS NOT NULL AND t.return_date <= ?))',
    );
    params.push(today);
  }
  if (options?.doneOnly) {
    whereClauses.push(
      '(t.completed_at IS NOT NULL AND (t.return_date IS NULL OR t.return_date > ?))',
    );
    params.push(today);
  }
  if (options?.blockedOnly) {
    whereClauses.push('(t.is_blocked = 1)');
  }
  if (options?.recurringOnly) {
    whereClauses.push('(t.has_recurrence = 1)');
  }
  if (options?.columnId?.trim()) {
    whereClauses.push('(t.column_id = ?)');
    params.push(options.columnId.trim());
  }
  if (normalizedTag) {
    whereClauses.push(
      "(EXISTS (SELECT 1 FROM json_each(t.tags_json) WHERE json_each.value = ? OR json_each.value LIKE ? ESCAPE '\\'))",
    );
    params.push(normalizedTag, `${escapeSqlLikePattern(normalizedTag)}/%`);
  }

  params.push(limit);

  return cache.withDatabase(async (db) => {
    const sql = ftsQuery
      ? `SELECT
          t.task_id,
          t.task_number,
          t.task_ref,
          t.parent_id,
          t.parent_title,
          t.column_id,
          t.column_name,
          t.column_role,
          t.title,
          t.description,
          t.priority,
          t.due_date,
          t.due_time,
          t.start_date,
          t.return_date,
          t.completed_at,
          t.archived_at,
          t.deleted_at,
          t.has_recurrence,
          t.is_blocked,
          t.tags_json,
          t.waiting_on_json,
          bm25(tasks_search_fts, 8.0, 10.0, 6.0, 2.0, 3.0) AS rank
         FROM tasks_search_fts
         JOIN tasks_search_items t ON t.fts_rowid = tasks_search_fts.rowid
         WHERE ${whereClauses.join(' AND ')}
         ORDER BY rank ASC, t.updated_at DESC, t.task_id ASC
         LIMIT ?`
      : `SELECT
          t.task_id,
          t.task_number,
          t.task_ref,
          t.parent_id,
          t.parent_title,
          t.column_id,
          t.column_name,
          t.column_role,
          t.title,
          t.description,
          t.priority,
          t.due_date,
          t.due_time,
          t.start_date,
          t.return_date,
          t.completed_at,
          t.archived_at,
          t.deleted_at,
          t.has_recurrence,
          t.is_blocked,
          t.tags_json,
          t.waiting_on_json,
          0 AS rank
         FROM tasks_search_items t
         WHERE ${whereClauses.join(' AND ')}
         ORDER BY
           CASE WHEN t.due_date IS NULL THEN 1 ELSE 0 END ASC,
           t.due_date ASC,
           t.updated_at DESC,
           t.task_id ASC
         LIMIT ?`;

    const rows = await db.getAll<RawTaskSearchRow>(sql, params);
    return rows.map((row) => ({
      taskId: row.task_id,
      taskNumber: Number(row.task_number),
      ref: row.task_ref,
      parentId: row.parent_id ?? null,
      parentTitle: row.parent_title,
      columnId: row.column_id,
      columnName: row.column_name,
      columnRole: row.column_role,
      title: row.title,
      description: row.description,
      priority: normalizeTaskPriority(row.priority),
      dueDate: row.due_date ?? null,
      dueTime: row.due_time ?? null,
      startDate: row.start_date ?? null,
      returnDate: row.return_date ?? null,
      completedAt: row.completed_at ?? null,
      archivedAt: row.archived_at ?? null,
      deletedAt: row.deleted_at ?? null,
      hasRecurrence: row.has_recurrence === 1,
      isBlocked: row.is_blocked === 1,
      isDone:
        row.completed_at !== null &&
        row.completed_at !== '' &&
        (row.return_date === null || row.return_date === '' || row.return_date > today),
      tags: parseJsonStringArray(row.tags_json),
      waitingOn: parseJsonStringArray(row.waiting_on_json),
      rank: Number(row.rank),
    }));
  });
}

export async function evictTaskSearchItems(
  cache: CacheStore,
  taskIds: readonly string[],
): Promise<number> {
  const ids = dedupeIds(taskIds);
  if (ids.length === 0) {
    return 0;
  }
  return serializeCacheFtsWrite(cache, () =>
    cache.withTransaction(async (tx) => {
      let total = 0;
      for (const id of ids) {
        const res = await tx.run('DELETE FROM tasks_search_items WHERE task_id = ?', [id]);
        total += res.changes;
      }
      return total;
    }),
  );
}

export async function evictTaskSearchItemsByColumn(
  cache: CacheStore,
  columnId: string,
): Promise<number> {
  const trimmed = columnId.trim();
  if (!trimmed) {
    return 0;
  }
  return serializeCacheFtsWrite(cache, () =>
    cache.withDatabase(async (db) => {
      const res = await db.run('DELETE FROM tasks_search_items WHERE column_id = ?', [trimmed]);
      return res.changes;
    }),
  );
}

interface RawNoteOfflineRow {
  readonly note_id: string;
  readonly title: string;
  readonly name: string;
  readonly path: string;
  readonly rel_path: string;
  readonly parent_id: string | null;
  readonly note_folder_id: string | null;
  readonly in_note_folder: number;
  readonly pinned: number;
  readonly tags_json: string;
  readonly headings_json: string;
  readonly content: string;
  readonly content_bytes: number;
  readonly etag: string;
  readonly modified_at: string;
  readonly last_opened_ms: number;
  readonly [key: string]: unknown;
}

interface RawNoteSearchRow {
  readonly note_id: string;
  readonly title: string;
  readonly name: string;
  readonly path: string;
  readonly rel_path: string;
  readonly parent_id: string | null;
  readonly note_folder_id: string | null;
  readonly in_note_folder: number;
  readonly pinned: number;
  readonly tags_json: string;
  readonly headings_json: string;
  readonly snippet: string;
  readonly content_bytes: number;
  readonly etag: string;
  readonly modified_at: string;
  readonly rank: number;
  readonly [key: string]: unknown;
}

interface RawDriveSearchRow {
  readonly item_id: string;
  readonly parent_id: string | null;
  readonly kind: string;
  readonly name: string;
  readonly path: string;
  readonly extension: string;
  readonly media_type: string;
  readonly size_bytes: number;
  readonly starred: number;
  readonly hidden: number;
  readonly tags_json: string;
  readonly modified_at: string;
  readonly etag: string | null;
  readonly rank: number;
  readonly [key: string]: unknown;
}

const utf8Encoder = new TextEncoder();

export function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

function parseNoteHeadingsJson(raw: string): NoteHeadingRecord[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    const out: NoteHeadingRecord[] = [];
    for (const item of parsed) {
      if (
        item &&
        typeof item === 'object' &&
        typeof (item as { level?: unknown }).level === 'number' &&
        typeof (item as { text?: unknown }).text === 'string'
      ) {
        out.push({
          level: (item as { level: number }).level,
          text: (item as { text: string }).text,
        });
      }
    }
    return out;
  } catch {
    return [];
  }
}

function buildLeadingNoteSnippet(content: string, maxChars = 160): string {
  const collapsed = content.replace(/\s+/gu, ' ').trim();
  if (collapsed.length <= maxChars) {
    return collapsed;
  }
  return `${collapsed.slice(0, maxChars - 1).trimEnd()}…`;
}

function extractDriveExtension(name: string, kind: 'file' | 'folder'): string {
  if (kind !== 'file') {
    return '';
  }
  const trimmed = name.trim();
  const lastDot = trimmed.lastIndexOf('.');
  if (lastDot <= 0 || lastDot === trimmed.length - 1) {
    return '';
  }
  return trimmed.slice(lastDot + 1).toLowerCase();
}

function normalizeDriveExtensionFilter(raw: string | null | undefined): string {
  if (!raw) {
    return '';
  }
  return raw.trim().replace(/^\.+/u, '').toLowerCase();
}

async function evictOfflineNotesToBudgetTx(
  tx: SqliteTransaction,
  maxBytes: number,
): Promise<{ readonly evictedIds: string[]; readonly remainingBytes: number }> {
  const cap = Math.max(0, Math.floor(maxBytes));
  const totalRow = await tx.getFirst<{ total: number }>(
    'SELECT COALESCE(SUM(content_bytes), 0) AS total FROM notes_offline_text',
  );
  let totalBytes = Number(totalRow?.total ?? 0);
  if (totalBytes <= cap) {
    return { evictedIds: [], remainingBytes: totalBytes };
  }

  const candidates = await tx.getAll<{ note_id: string; content_bytes: number }>(
    `SELECT note_id, content_bytes
     FROM notes_offline_text
     ORDER BY last_opened_ms ASC, modified_ms ASC, note_id DESC`,
  );

  const evictedIds: string[] = [];
  for (const candidate of candidates) {
    if (totalBytes <= cap) {
      break;
    }
    await tx.run('DELETE FROM notes_offline_text WHERE note_id = ?', [candidate.note_id]);
    totalBytes = Math.max(0, totalBytes - Number(candidate.content_bytes));
    evictedIds.push(candidate.note_id);
  }

  return { evictedIds, remainingBytes: totalBytes };
}

/**
 * Upserts full Markdown notes into `notes_offline_text` (and `notes_search_fts`
 * via SQLite triggers), optionally enforcing the `maxBytes` ceiling by evicting
 * never-opened notes oldest-modified first, then least-recently-opened notes in
 * the same transaction.
 */
export async function upsertNotesOfflineText(
  cache: CacheStore,
  items: readonly NoteSearchItemInput[],
  options?: UpsertNotesOfflineTextOptions,
): Promise<{ readonly evictedIds: readonly string[]; readonly remainingBytes: number }> {
  if (items.length === 0) {
    if (options?.maxBytes !== undefined) {
      return evictOfflineNotesToBudget(cache, options.maxBytes);
    }
    const usage = await getOfflineNotesStorageBytes(cache);
    return { evictedIds: [], remainingBytes: usage.totalBytes };
  }

  const indexedAt = options?.now ?? new Date().toISOString();

  return serializeCacheFtsWrite(cache, async () => {
    let result: { readonly evictedIds: readonly string[]; readonly remainingBytes: number } = {
      evictedIds: [],
      remainingBytes: 0,
    };

    for (let offset = 0; offset < items.length; offset += DEFAULT_FTS_WRITE_CHUNK_SIZE) {
      const end = Math.min(items.length, offset + DEFAULT_FTS_WRITE_CHUNK_SIZE);
      const chunk = items.slice(offset, end);
      const isLastChunk = end >= items.length;

      const chunkResult = await cache.withTransaction(
        async (tx) => {
          for (const item of chunk) {
            const noteId = item.noteId.trim();
            if (!noteId) {
              continue;
            }
            const tags = normalizeTaskTags(item.tags);
            const tagsText = tags.join('\n');
            const headings = (item.headings ?? []).map((h) => ({
              level: Number(h.level),
              text: String(h.text ?? ''),
            }));
            const content = item.content ?? '';
            const contentBytes =
              item.contentBytes !== undefined && Number.isFinite(item.contentBytes)
                ? Math.max(0, Math.floor(item.contentBytes))
                : utf8ByteLength(content);
            const modifiedAt = (item.modifiedAt ?? '').trim();
            const modifiedMs = parseDateMs(modifiedAt);
            const lastOpenedMs =
              item.lastOpenedMs !== undefined && Number.isFinite(item.lastOpenedMs)
                ? Math.max(0, Math.floor(item.lastOpenedMs))
                : 0;

            await tx.run(
              `INSERT INTO notes_offline_text (
                note_id,
                title,
                name,
                path,
                rel_path,
                parent_id,
                note_folder_id,
                in_note_folder,
                pinned,
                tags_json,
                tags_text,
                headings_json,
                content,
                content_bytes,
                etag,
                modified_at,
                modified_ms,
                last_opened_ms,
                indexed_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(note_id) DO UPDATE SET
                title = excluded.title,
                name = excluded.name,
                path = excluded.path,
                rel_path = excluded.rel_path,
                parent_id = excluded.parent_id,
                note_folder_id = excluded.note_folder_id,
                in_note_folder = excluded.in_note_folder,
                pinned = excluded.pinned,
                tags_json = excluded.tags_json,
                tags_text = excluded.tags_text,
                headings_json = excluded.headings_json,
                content = excluded.content,
                content_bytes = excluded.content_bytes,
                etag = excluded.etag,
                modified_at = excluded.modified_at,
                modified_ms = excluded.modified_ms,
                last_opened_ms = MAX(notes_offline_text.last_opened_ms, excluded.last_opened_ms),
                indexed_at = excluded.indexed_at`,
              [
                noteId,
                (item.title ?? '').trim(),
                (item.name ?? '').trim(),
                (item.path ?? '').trim(),
                (item.relPath ?? '').trim(),
                item.parentId?.trim() || null,
                item.noteFolderId?.trim() || null,
                item.inNoteFolder === false ? 0 : 1,
                item.pinned ? 1 : 0,
                JSON.stringify(tags),
                tagsText,
                JSON.stringify(headings),
                content,
                contentBytes,
                (item.etag ?? '').trim(),
                modifiedAt,
                modifiedMs,
                lastOpenedMs,
                indexedAt,
              ],
            );
          }

          if (!isLastChunk) {
            return null;
          }

          if (options?.maxBytes !== undefined) {
            return evictOfflineNotesToBudgetTx(tx, options.maxBytes);
          }

          const totalRow = await tx.getFirst<{ total: number }>(
            'SELECT COALESCE(SUM(content_bytes), 0) AS total FROM notes_offline_text',
          );
          return { evictedIds: [], remainingBytes: Number(totalRow?.total ?? 0) };
        },
        { priority: 'background' },
      );

      if (chunkResult) {
        result = chunkResult;
      }
    }

    return result;
  });
}

export async function touchOfflineNoteOpened(
  cache: CacheStore,
  noteId: string,
  openedAtMs: number = Date.now(),
): Promise<boolean> {
  const trimmed = noteId.trim();
  if (!trimmed) {
    return false;
  }
  const timestampMs = Number.isFinite(openedAtMs) ? Math.max(0, Math.floor(openedAtMs)) : Date.now();
  return cache.withTransaction(async (tx) => {
    const res = await tx.run(
      `UPDATE notes_offline_text
       SET last_opened_ms = MAX(last_opened_ms, ?)
       WHERE note_id = ?`,
      [timestampMs, trimmed],
    );
    return res.changes > 0;
  });
}

export async function getOfflineNoteText(
  cache: CacheStore,
  noteId: string,
): Promise<NoteOfflineRecord | null> {
  const trimmed = noteId.trim();
  if (!trimmed) {
    return null;
  }
  return cache.withDatabase(async (db) => {
    const row = await db.getFirst<RawNoteOfflineRow>(
      `SELECT note_id, title, name, path, rel_path, parent_id, note_folder_id,
              in_note_folder, pinned, tags_json, headings_json, content,
              content_bytes, etag, modified_at, last_opened_ms
       FROM notes_offline_text
       WHERE note_id = ?`,
      [trimmed],
    );
    if (!row) {
      return null;
    }
    return {
      noteId: row.note_id,
      title: row.title,
      name: row.name,
      path: row.path,
      relPath: row.rel_path,
      parentId: row.parent_id ?? null,
      noteFolderId: row.note_folder_id ?? null,
      inNoteFolder: row.in_note_folder === 1,
      pinned: row.pinned === 1,
      tags: parseJsonStringArray(row.tags_json),
      headings: parseNoteHeadingsJson(row.headings_json),
      content: row.content,
      contentBytes: Number(row.content_bytes),
      etag: row.etag,
      modifiedAt: row.modified_at,
      lastOpenedMs: Number(row.last_opened_ms ?? 0),
    };
  });
}

export async function listOfflineNotes(
  cache: CacheStore,
  options?: ListOfflineNotesOptions,
): Promise<NoteOfflineRecord[]> {
  const whereClauses: string[] = [];
  const params: SqliteBindValue[] = [];
  if (options?.noteFolderId?.trim()) {
    whereClauses.push('note_folder_id = ?');
    params.push(options.noteFolderId.trim());
  }
  if (options?.parentId?.trim()) {
    whereClauses.push('parent_id = ?');
    params.push(options.parentId.trim());
  }
  if (options?.pinnedOnly) {
    whereClauses.push('pinned = 1');
  }
  const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
  const limitSql =
    options?.limit !== undefined && Number.isFinite(options.limit)
      ? 'LIMIT ?'
      : '';
  if (limitSql) {
    params.push(Math.max(1, Math.floor(options!.limit!)));
  }

  return cache.withDatabase(async (db) => {
    const rows = await db.getAll<RawNoteOfflineRow>(
      `SELECT note_id, title, name, path, rel_path, parent_id, note_folder_id,
              in_note_folder, pinned, tags_json, headings_json, content,
              content_bytes, etag, modified_at, last_opened_ms
       FROM notes_offline_text
       ${whereSql}
       ORDER BY pinned DESC, modified_ms DESC, note_id ASC
       ${limitSql}`,
      params,
    );
    return rows.map((row) => ({
      noteId: row.note_id,
      title: row.title,
      name: row.name,
      path: row.path,
      relPath: row.rel_path,
      parentId: row.parent_id ?? null,
      noteFolderId: row.note_folder_id ?? null,
      inNoteFolder: row.in_note_folder === 1,
      pinned: row.pinned === 1,
      tags: parseJsonStringArray(row.tags_json),
      headings: parseNoteHeadingsJson(row.headings_json),
      content: row.content,
      contentBytes: Number(row.content_bytes),
      etag: row.etag,
      modifiedAt: row.modified_at,
      lastOpenedMs: Number(row.last_opened_ms ?? 0),
    }));
  });
}

export async function getOfflineNotesStorageBytes(
  cache: CacheStore,
): Promise<{ readonly totalBytes: number; readonly noteCount: number }> {
  return cache.withDatabase(async (db) => {
    const row = await db.getFirst<{ total_bytes: number; note_count: number }>(
      `SELECT COALESCE(SUM(content_bytes), 0) AS total_bytes,
              COUNT(*) AS note_count
       FROM notes_offline_text`,
    );
    return {
      totalBytes: Number(row?.total_bytes ?? 0),
      noteCount: Number(row?.note_count ?? 0),
    };
  });
}

export async function evictOfflineNotesToBudget(
  cache: CacheStore,
  maxBytes: number,
): Promise<{ readonly evictedIds: readonly string[]; readonly remainingBytes: number }> {
  return serializeCacheFtsWrite(cache, () =>
    cache.withTransaction((tx) => evictOfflineNotesToBudgetTx(tx, maxBytes), {
      priority: 'background',
    }),
  );
}

export async function evictOfflineNotes(
  cache: CacheStore,
  noteIds: readonly string[],
): Promise<number> {
  const ids = dedupeIds(noteIds);
  if (ids.length === 0) {
    return 0;
  }
  return serializeCacheFtsWrite(cache, () =>
    cache.withTransaction(async (tx) => {
      let total = 0;
      for (const id of ids) {
        const res = await tx.run('DELETE FROM notes_offline_text WHERE note_id = ?', [id]);
        total += res.changes;
      }
      return total;
    }),
  );
}

export async function evictOfflineNotesByFolder(
  cache: CacheStore,
  folderId: string,
): Promise<number> {
  const trimmed = folderId.trim();
  if (!trimmed) {
    return 0;
  }
  return serializeCacheFtsWrite(cache, () =>
    cache.withDatabase(async (db) => {
      const res = await db.run(
        'DELETE FROM notes_offline_text WHERE note_folder_id = ? OR parent_id = ?',
        [trimmed, trimmed],
      );
      return res.changes;
    }),
  );
}

/**
 * Searches hydrated offline Notes (titles, tags, paths, and full Markdown text)
 * using SQLite FTS5 (`unicode61 remove_diacritics 2`).
 */
export async function searchNotesOffline(
  cache: CacheStore,
  query: string,
  options?: SearchNotesOptions,
): Promise<NoteSearchHit[]> {
  const ftsQuery = buildFts5MatchQuery(query);
  const normalizedTag = normalizeTaskTag(options?.tag);
  const hasExplicitFilter = Boolean(
    options?.noteFolderId?.trim() ||
      options?.parentId?.trim() ||
      options?.pinnedOnly ||
      normalizedTag,
  );
  if (!ftsQuery && !hasExplicitFilter) {
    return [];
  }

  const limit = clampSearchLimit(options?.limit);
  const whereClauses: string[] = [];
  const params: SqliteBindValue[] = [];

  if (ftsQuery) {
    whereClauses.push('notes_search_fts MATCH ?');
    params.push(ftsQuery);
  }
  if (options?.noteFolderId?.trim()) {
    whereClauses.push('n.note_folder_id = ?');
    params.push(options.noteFolderId.trim());
  }
  if (options?.parentId?.trim()) {
    whereClauses.push('n.parent_id = ?');
    params.push(options.parentId.trim());
  }
  if (options?.pinnedOnly) {
    whereClauses.push('n.pinned = 1');
  }
  if (normalizedTag) {
    whereClauses.push(
      "(EXISTS (SELECT 1 FROM json_each(n.tags_json) WHERE json_each.value = ? OR json_each.value LIKE ? ESCAPE '\\'))",
    );
    params.push(normalizedTag, `${escapeSqlLikePattern(normalizedTag)}/%`);
  }

  params.push(limit);

  return cache.withDatabase(async (db) => {
    const sql = ftsQuery
      ? `SELECT
          n.note_id,
          n.title,
          n.name,
          n.path,
          n.rel_path,
          n.parent_id,
          n.note_folder_id,
          n.in_note_folder,
          n.pinned,
          n.tags_json,
          n.headings_json,
          snippet(notes_search_fts, 3, '', '', '…', 24) AS snippet,
          n.content_bytes,
          n.etag,
          n.modified_at,
          bm25(notes_search_fts, 10.0, 6.0, 3.0, 1.0) AS rank
         FROM notes_search_fts
         JOIN notes_offline_text n ON n.fts_rowid = notes_search_fts.rowid
         WHERE ${whereClauses.join(' AND ')}
         ORDER BY rank ASC, n.pinned DESC, n.modified_ms DESC, n.note_id ASC
         LIMIT ?`
      : `SELECT
          n.note_id,
          n.title,
          n.name,
          n.path,
          n.rel_path,
          n.parent_id,
          n.note_folder_id,
          n.in_note_folder,
          n.pinned,
          n.tags_json,
          n.headings_json,
          n.content AS snippet,
          n.content_bytes,
          n.etag,
          n.modified_at,
          0 AS rank
         FROM notes_offline_text n
         WHERE ${whereClauses.join(' AND ')}
         ORDER BY n.pinned DESC, n.modified_ms DESC, n.note_id ASC
         LIMIT ?`;

    const rows = await db.getAll<RawNoteSearchRow>(sql, params);
    return rows.map((row) => ({
      noteId: row.note_id,
      title: row.title,
      name: row.name,
      path: row.path,
      relPath: row.rel_path,
      parentId: row.parent_id ?? null,
      noteFolderId: row.note_folder_id ?? null,
      inNoteFolder: row.in_note_folder === 1,
      pinned: row.pinned === 1,
      tags: parseJsonStringArray(row.tags_json),
      headings: parseNoteHeadingsJson(row.headings_json),
      snippet: buildLeadingNoteSnippet(row.snippet ?? ''),
      contentBytes: Number(row.content_bytes),
      etag: row.etag,
      modifiedAt: row.modified_at,
      rank: Number(row.rank),
    }));
  });
}

/**
 * Upserts Drive items (files and folders) into `drive_search_items` (and
 * `drive_search_fts` via SQLite triggers).
 */
export async function upsertDriveSearchItems(
  cache: CacheStore,
  items: readonly DriveSearchItemInput[],
  options?: UpsertDriveSearchOptions,
): Promise<void> {
  if (items.length === 0) {
    return;
  }
  const indexedAt = options?.now ?? new Date().toISOString();

  await runChunkedFtsWrite(cache, items, async (tx, chunk) => {
    for (const item of chunk) {
      const itemId = item.itemId.trim();
      if (!itemId) {
        continue;
      }
      const kind = item.kind === 'folder' ? 'folder' : 'file';
      const name = (item.name ?? '').trim();
      const itemPath = (item.path ?? '').trim();
      const extension =
        item.extension !== undefined && item.extension !== null
          ? normalizeDriveExtensionFilter(item.extension)
          : extractDriveExtension(name, kind);
      const tags = normalizeTaskTags(item.tags);
      const tagsText = tags.join('\n');
      const modifiedAt = (item.modifiedAt ?? '').trim();
      const modifiedMs = parseDateMs(modifiedAt);

      await tx.run(
        `INSERT INTO drive_search_items (
          item_id,
          parent_id,
          kind,
          name,
          path,
          extension,
          media_type,
          size_bytes,
          starred,
          hidden,
          tags_json,
          tags_text,
          modified_at,
          modified_ms,
          etag,
          indexed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(item_id) DO UPDATE SET
          parent_id = excluded.parent_id,
          kind = excluded.kind,
          name = excluded.name,
          path = excluded.path,
          extension = excluded.extension,
          media_type = excluded.media_type,
          size_bytes = excluded.size_bytes,
          starred = excluded.starred,
          hidden = excluded.hidden,
          tags_json = excluded.tags_json,
          tags_text = excluded.tags_text,
          modified_at = excluded.modified_at,
          modified_ms = excluded.modified_ms,
          etag = excluded.etag,
          indexed_at = excluded.indexed_at`,
        [
          itemId,
          item.parentId?.trim() || null,
          kind,
          name,
          itemPath,
          extension,
          (item.mediaType ?? '').trim(),
          Math.max(0, Math.floor(item.sizeBytes ?? 0)),
          item.starred ? 1 : 0,
          item.hidden ? 1 : 0,
          JSON.stringify(tags),
          tagsText,
          modifiedAt,
          modifiedMs,
          item.etag?.trim() || null,
          indexedAt,
        ],
      );
    }
  });
}

/**
 * Hydration helper for Drive folder/recent/starred listings (`Item`).
 */
export async function upsertDriveItemsFromListing(
  cache: CacheStore,
  items: readonly DriveItemIndexSource[],
  options?: UpsertDriveSearchOptions,
): Promise<void> {
  if (items.length === 0) {
    return;
  }
  const mapped: DriveSearchItemInput[] = items.map((item) => {
    const mergedTags = [
      ...(item.tags ?? []),
      ...(item.explicit_tags ?? []),
      ...(item.content_tags ?? []),
    ];
    return {
      itemId: item.id,
      parentId: item.parent_id ?? null,
      kind: item.kind,
      name: item.name,
      path: item.path,
      mediaType: item.media_type ?? '',
      sizeBytes: item.size_bytes ?? 0,
      starred: Boolean(item.starred),
      hidden: Boolean(item.hidden),
      tags: mergedTags,
      modifiedAt: item.modified_at ?? '',
      etag: item.etag ?? null,
    };
  });
  await upsertDriveSearchItems(cache, mapped, options);
}

/**
 * Searches cached Drive items offline by name, path, tags, and extension using
 * SQLite FTS5 (`unicode61 remove_diacritics 2`). Excludes hidden dotfiles unless
 * `options.includeHidden` is true.
 */
export async function searchDriveOffline(
  cache: CacheStore,
  query: string,
  options?: SearchDriveOptions,
): Promise<DriveSearchHit[]> {
  const ftsQuery = buildFts5MatchQuery(query);
  const normalizedTag = normalizeTaskTag(options?.tag);
  const normalizedExt = normalizeDriveExtensionFilter(options?.extension);
  const hasExplicitFilter = Boolean(
    options?.kind ||
      options?.parentId?.trim() ||
      options?.starredOnly ||
      normalizedExt ||
      normalizedTag,
  );
  if (!ftsQuery && !hasExplicitFilter) {
    return [];
  }

  const limit = clampSearchLimit(options?.limit);
  const whereClauses: string[] = [];
  const params: SqliteBindValue[] = [];

  if (ftsQuery) {
    whereClauses.push('drive_search_fts MATCH ?');
    params.push(ftsQuery);
  }
  if (!options?.includeHidden) {
    whereClauses.push('d.hidden = 0');
  }
  if (options?.kind) {
    whereClauses.push('d.kind = ?');
    params.push(options.kind);
  }
  if (options?.parentId?.trim()) {
    whereClauses.push('d.parent_id = ?');
    params.push(options.parentId.trim());
  }
  if (options?.starredOnly) {
    whereClauses.push('d.starred = 1');
  }
  if (normalizedExt) {
    whereClauses.push('d.extension = ?');
    params.push(normalizedExt);
  }
  if (normalizedTag) {
    whereClauses.push(
      "(EXISTS (SELECT 1 FROM json_each(d.tags_json) WHERE json_each.value = ? OR json_each.value LIKE ? ESCAPE '\\'))",
    );
    params.push(normalizedTag, `${escapeSqlLikePattern(normalizedTag)}/%`);
  }

  params.push(limit);

  return cache.withDatabase(async (db) => {
    const sql = ftsQuery
      ? `SELECT
          d.item_id,
          d.parent_id,
          d.kind,
          d.name,
          d.path,
          d.extension,
          d.media_type,
          d.size_bytes,
          d.starred,
          d.hidden,
          d.tags_json,
          d.modified_at,
          d.etag,
          bm25(drive_search_fts, 10.0, 4.0, 6.0, 3.0) AS rank
         FROM drive_search_fts
         JOIN drive_search_items d ON d.fts_rowid = drive_search_fts.rowid
         WHERE ${whereClauses.join(' AND ')}
         ORDER BY rank ASC, d.modified_ms DESC, d.item_id ASC
         LIMIT ?`
      : `SELECT
          d.item_id,
          d.parent_id,
          d.kind,
          d.name,
          d.path,
          d.extension,
          d.media_type,
          d.size_bytes,
          d.starred,
          d.hidden,
          d.tags_json,
          d.modified_at,
          d.etag,
          0 AS rank
         FROM drive_search_items d
         WHERE ${whereClauses.join(' AND ')}
         ORDER BY CASE WHEN d.kind = 'folder' THEN 0 ELSE 1 END ASC, d.modified_ms DESC, d.item_id ASC
         LIMIT ?`;

    const rows = await db.getAll<RawDriveSearchRow>(sql, params);
    return rows.map((row) => ({
      itemId: row.item_id,
      parentId: row.parent_id ?? null,
      kind: row.kind === 'folder' ? 'folder' : 'file',
      name: row.name,
      path: row.path,
      extension: row.extension,
      mediaType: row.media_type,
      sizeBytes: Number(row.size_bytes),
      starred: row.starred === 1,
      hidden: row.hidden === 1,
      tags: parseJsonStringArray(row.tags_json),
      modifiedAt: row.modified_at,
      etag: row.etag ?? null,
      rank: Number(row.rank),
    }));
  });
}

export async function evictDriveSearchItems(
  cache: CacheStore,
  itemIds: readonly string[],
): Promise<number> {
  const ids = dedupeIds(itemIds);
  if (ids.length === 0) {
    return 0;
  }
  return serializeCacheFtsWrite(cache, () =>
    cache.withTransaction(async (tx) => {
      let total = 0;
      for (const id of ids) {
        const res = await tx.run('DELETE FROM drive_search_items WHERE item_id = ?', [id]);
        total += res.changes;
      }
      return total;
    }),
  );
}

/**
 * Cached Drive rows for the given IDs (any order; unknown IDs are skipped), so offline
 * views such as Drive's **Offline** list can name items without a connection.
 */
export async function getDriveSearchItemsByIds(
  cache: CacheStore,
  itemIds: readonly string[],
): Promise<DriveSearchHit[]> {
  const ids = dedupeIds(itemIds);
  if (ids.length === 0) {
    return [];
  }
  return cache.withDatabase(async (db) => {
    const rows: RawDriveSearchRow[] = [];
    for (let start = 0; start < ids.length; start += 200) {
      const chunk = ids.slice(start, start + 200);
      rows.push(
        ...(await db.getAll<RawDriveSearchRow>(
          `SELECT item_id, parent_id, kind, name, path, extension, media_type, size_bytes,
                  starred, hidden, tags_json, modified_at, etag, 0 AS rank
           FROM drive_search_items
           WHERE item_id IN (${chunk.map(() => '?').join(', ')})`,
          chunk,
        )),
      );
    }
    return rows.map((row) => ({
      itemId: row.item_id,
      parentId: row.parent_id ?? null,
      kind: row.kind === 'folder' ? 'folder' : 'file',
      name: row.name,
      path: row.path,
      extension: row.extension,
      mediaType: row.media_type,
      sizeBytes: Number(row.size_bytes),
      starred: row.starred === 1,
      hidden: row.hidden === 1,
      tags: parseJsonStringArray(row.tags_json),
      modifiedAt: row.modified_at,
      etag: row.etag ?? null,
      rank: 0,
    }));
  });
}

export async function evictDriveSearchItemsByParent(
  cache: CacheStore,
  parentId: string,
): Promise<number> {
  const trimmed = parentId.trim();
  if (!trimmed) {
    return 0;
  }
  return serializeCacheFtsWrite(cache, () =>
    cache.withDatabase(async (db) => {
      const res = await db.run('DELETE FROM drive_search_items WHERE parent_id = ?', [trimmed]);
      return res.changes;
    }),
  );
}

/**
 * Executes a scoped offline `Unified Search` across cached Email, Contacts,
 * Calendar, Tasks, Notes, and Drive.
 */
export async function searchOfflineUnified(
  cache: CacheStore,
  query: string,
  options?: OfflineUnifiedSearchOptions,
): Promise<OfflineUnifiedSearchResult> {
  const trimmed = query.trim();
  const scope: OfflineSearchScope = options?.scope ?? 'all';

  const mailPromise =
    scope === 'all' || scope === 'mail'
      ? searchMailOffline(cache, trimmed, {
          ...options?.mail,
          ...(options?.mailLimit !== undefined ? { limit: options.mailLimit } : {}),
        })
      : Promise.resolve([] as MailSearchHit[]);

  const contactsPromise =
    scope === 'all' || scope === 'contacts'
      ? searchContactsOffline(cache, trimmed, {
          ...options?.contacts,
          ...(options?.contactsLimit !== undefined ? { limit: options.contactsLimit } : {}),
        })
      : Promise.resolve([] as ContactSearchHit[]);

  const calendarPromise =
    scope === 'all' || scope === 'calendar'
      ? searchCalendarOffline(cache, trimmed, {
          ...options?.calendar,
          ...(options?.calendarLimit !== undefined ? { limit: options.calendarLimit } : {}),
        })
      : Promise.resolve([] as CalendarSearchHit[]);

  const tasksPromise =
    scope === 'all' || scope === 'tasks'
      ? searchTasksOffline(cache, trimmed, {
          ...options?.tasks,
          ...(options?.tasksLimit !== undefined ? { limit: options.tasksLimit } : {}),
        })
      : Promise.resolve([] as TaskSearchHit[]);

  const notesPromise =
    scope === 'all' || scope === 'notes'
      ? searchNotesOffline(cache, trimmed, {
          ...options?.notes,
          ...(options?.notesLimit !== undefined ? { limit: options.notesLimit } : {}),
        })
      : Promise.resolve([] as NoteSearchHit[]);

  const drivePromise =
    scope === 'all' || scope === 'drive'
      ? searchDriveOffline(cache, trimmed, {
          ...options?.drive,
          ...(options?.driveLimit !== undefined ? { limit: options.driveLimit } : {}),
        })
      : Promise.resolve([] as DriveSearchHit[]);

  const [mail, contacts, calendar, tasks, notes, drive] = await Promise.all([
    mailPromise,
    contactsPromise,
    calendarPromise,
    tasksPromise,
    notesPromise,
    drivePromise,
  ]);
  return { query: trimmed, mail, contacts, calendar, tasks, notes, drive };
}

export async function evictMailSearchItems(
  cache: CacheStore,
  messageIds: readonly string[],
): Promise<number> {
  const ids = dedupeIds(messageIds);
  if (ids.length === 0) {
    return 0;
  }
  return serializeCacheFtsWrite(cache, () =>
    cache.withTransaction(async (tx) => {
      let total = 0;
      for (const id of ids) {
        const res = await tx.run('DELETE FROM mail_search_items WHERE message_id = ?', [id]);
        total += res.changes;
      }
      return total;
    }),
  );
}

export async function evictMailSearchItemsByFolder(
  cache: CacheStore,
  folderId: string,
): Promise<number> {
  const trimmed = folderId.trim();
  if (!trimmed) {
    return 0;
  }
  return serializeCacheFtsWrite(cache, () =>
    cache.withDatabase(async (db) => {
      const res = await db.run('DELETE FROM mail_search_items WHERE folder_id = ?', [trimmed]);
      return res.changes;
    }),
  );
}

export async function evictMailSearchItemsByAccount(
  cache: CacheStore,
  accountId: string,
): Promise<number> {
  const trimmed = accountId.trim();
  if (!trimmed) {
    return 0;
  }
  return serializeCacheFtsWrite(cache, () =>
    cache.withDatabase(async (db) => {
      const res = await db.run('DELETE FROM mail_search_items WHERE account_id = ?', [trimmed]);
      return res.changes;
    }),
  );
}

export async function evictMailSearchItemsByThread(
  cache: CacheStore,
  threadId: string,
): Promise<number> {
  const trimmed = threadId.trim();
  if (!trimmed) {
    return 0;
  }
  return serializeCacheFtsWrite(cache, () =>
    cache.withDatabase(async (db) => {
      const res = await db.run('DELETE FROM mail_search_items WHERE thread_id = ?', [trimmed]);
      return res.changes;
    }),
  );
}

export async function evictContactSearchItems(
  cache: CacheStore,
  contactIds: readonly string[],
): Promise<number> {
  const ids = dedupeIds(contactIds);
  if (ids.length === 0) {
    return 0;
  }
  return serializeCacheFtsWrite(cache, () =>
    cache.withTransaction(async (tx) => {
      let total = 0;
      for (const id of ids) {
        const res = await tx.run('DELETE FROM contacts_search_items WHERE contact_id = ?', [id]);
        total += res.changes;
      }
      return total;
    }),
  );
}

export async function evictContactSearchItemsByAddressBook(
  cache: CacheStore,
  addressBookId: string,
): Promise<number> {
  const trimmed = addressBookId.trim();
  if (!trimmed) {
    return 0;
  }
  return serializeCacheFtsWrite(cache, () =>
    cache.withDatabase(async (db) => {
      const res = await db.run('DELETE FROM contacts_search_items WHERE address_book_id = ?', [
        trimmed,
      ]);
      return res.changes;
    }),
  );
}

async function removeContactGroupTx(tx: SqliteTransaction, groupId: string): Promise<number> {
  const rows = await tx.getAll<{ contact_id: string; group_ids_json: string }>(
    `SELECT contact_id, group_ids_json
     FROM contacts_search_items
     WHERE EXISTS (SELECT 1 FROM json_each(group_ids_json) WHERE json_each.value = ?)`,
    [groupId],
  );
  let updated = 0;
  for (const row of rows) {
    const nextGroups = parseJsonStringArray(row.group_ids_json).filter((id) => id !== groupId);
    const res = await tx.run(
      'UPDATE contacts_search_items SET group_ids_json = ? WHERE contact_id = ?',
      [JSON.stringify(nextGroups), row.contact_id],
    );
    updated += res.changes;
  }
  return updated;
}

export async function removeContactGroupFromSearchIndex(
  cache: CacheStore,
  groupId: string,
): Promise<number> {
  const trimmed = groupId.trim();
  if (!trimmed) {
    return 0;
  }
  return serializeCacheFtsWrite(cache, () =>
    cache.withTransaction((tx) => removeContactGroupTx(tx, trimmed)),
  );
}

function isRelevantSearchIndexChange(change: SearchIndexSyncChange): boolean {
  const pillar = change.pillar.trim().toLowerCase();
  return (
    pillar === 'mail' ||
    pillar === 'contacts' ||
    pillar === 'calendar' ||
    pillar === 'tasks' ||
    pillar === 'notes' ||
    pillar === 'drive'
  );
}

async function evictDriveAndNoteSubtreeTx(
  tx: SqliteTransaction,
  resourceId: string,
): Promise<{
  readonly driveEvicted: number;
  readonly notesEvicted: number;
  readonly recentItemsRemoved: number;
}> {
  const folderRow = await tx.getFirst<{ kind: string; path: string }>(
    'SELECT kind, path FROM drive_search_items WHERE item_id = ?',
    [resourceId],
  );
  let folderPath: string | null =
    folderRow && folderRow.kind === 'folder' && folderRow.path
      ? folderRow.path.replace(/\/+$/u, '')
      : null;

  // Fallback when the folder row itself was not cached in `drive_search_items`:
  // derive its path from any direct child in `notes_offline_text` or `drive_search_items`
  // so nested subfolder descendants are evicted cleanly too.
  if (!folderPath) {
    const childNote = await tx.getFirst<{ path: string }>(
      'SELECT path FROM notes_offline_text WHERE parent_id = ? LIMIT 1',
      [resourceId],
    );
    const childDrive = !childNote
      ? await tx.getFirst<{ path: string }>(
          'SELECT path FROM drive_search_items WHERE parent_id = ? LIMIT 1',
          [resourceId],
        )
      : null;
    const sampleChildPath = childNote?.path ?? childDrive?.path ?? '';
    const lastSlash = sampleChildPath.lastIndexOf('/');
    if (lastSlash > 0) {
      folderPath = sampleChildPath.slice(0, lastSlash);
    }
  }

  const folderPathPrefix = folderPath ? `${escapeSqlLikePattern(folderPath)}/%` : null;

  let recentItemsRemoved = 0;
  let driveEvicted = 0;
  let notesEvicted = 0;

  if (folderPathPrefix) {
    const recDrive = await tx.run(
      `DELETE FROM recent_opened_items
       WHERE pillar = 'drive'
         AND (item_id = ? OR item_id IN (
           SELECT item_id FROM drive_search_items
           WHERE parent_id = ? OR path LIKE ? ESCAPE '\\'
         ))`,
      [resourceId, resourceId, folderPathPrefix],
    );
    recentItemsRemoved += recDrive.changes;

    const recNotes = await tx.run(
      `DELETE FROM recent_opened_items
       WHERE pillar = 'notes'
         AND (item_id = ? OR item_id IN (
           SELECT note_id FROM notes_offline_text
           WHERE parent_id = ? OR note_folder_id = ? OR path LIKE ? ESCAPE '\\'
         ))`,
      [resourceId, resourceId, resourceId, folderPathPrefix],
    );
    recentItemsRemoved += recNotes.changes;

    const delDrive = await tx.run(
      `DELETE FROM drive_search_items
       WHERE item_id = ? OR parent_id = ? OR path LIKE ? ESCAPE '\\'`,
      [resourceId, resourceId, folderPathPrefix],
    );
    driveEvicted += delDrive.changes;

    const delNotes = await tx.run(
      `DELETE FROM notes_offline_text
       WHERE note_id = ? OR parent_id = ? OR note_folder_id = ? OR path LIKE ? ESCAPE '\\'`,
      [resourceId, resourceId, resourceId, folderPathPrefix],
    );
    notesEvicted += delNotes.changes;
  } else {
    const rec = await tx.run(
      `DELETE FROM recent_opened_items
       WHERE pillar IN ('drive', 'notes')
         AND (item_id = ?
           OR item_id IN (SELECT item_id FROM drive_search_items WHERE parent_id = ?)
           OR item_id IN (SELECT note_id FROM notes_offline_text WHERE parent_id = ? OR note_folder_id = ?))`,
      [resourceId, resourceId, resourceId, resourceId],
    );
    recentItemsRemoved += rec.changes;

    const delDrive = await tx.run(
      'DELETE FROM drive_search_items WHERE item_id = ? OR parent_id = ?',
      [resourceId, resourceId],
    );
    driveEvicted += delDrive.changes;

    const delNotes = await tx.run(
      'DELETE FROM notes_offline_text WHERE note_id = ? OR parent_id = ? OR note_folder_id = ?',
      [resourceId, resourceId, resourceId],
    );
    notesEvicted += delNotes.changes;
  }

  return { driveEvicted, notesEvicted, recentItemsRemoved };
}

/**
 * Reconciles `mail_search_items`, `contacts_search_items`, `calendar_search_items`,
 * `tasks_search_items`, `notes_offline_text`, `drive_search_items` (plus FTS5 via
 * triggers), and `recent_opened_items` against ordered delta changes from
 * `/api/v1/sync/changes` or live SSE `item.changed` events.
 *
 * - Delete tombstones remove rows immediately (including cascading folder,
 *   account, address-book, calendar, Stage/column, parent-task, and Drive/Note
 *   folder deletes, and group deletions).
 * - Folder/address-book/calendar/Drive moves (`op: 'upsert'` with a different
 *   `parent_id`), Trash moves (`drive`/`trash_item` `upsert`), and versioned
 *   Calendar/Task/Drive mutations (`op: 'upsert'` with a newer `etag`) evict
 *   stale cached rows immediately so offline search never returns deleted,
 *   trashed, archived, or moved items under stale state.
 * - `notes`/`note_pin` updates toggle `pinned` in place without evicting the note body.
 * - Chunked reconciliation is safe across partial-chunk interruption: `sync_cursor`
 *   only advances in `catch-up.ts` after reconciliation completes, and every delete,
 *   etag eviction, and pin update in this pass is idempotent on replay.
 */
export async function reconcileSearchIndexForSyncChanges(
  cache: CacheStore,
  changes: readonly SearchIndexSyncChange[],
): Promise<SearchIndexSyncReconcileResult> {
  const relevant = changes.filter(isRelevantSearchIndexChange);
  if (relevant.length === 0) {
    return {
      mailEvicted: 0,
      contactsEvicted: 0,
      calendarEvicted: 0,
      tasksEvicted: 0,
      notesEvicted: 0,
      driveEvicted: 0,
      recentItemsRemoved: 0,
    };
  }

  return serializeCacheFtsWrite(cache, async () => {
    let mailEvicted = 0;
    let contactsEvicted = 0;
    let calendarEvicted = 0;
    let tasksEvicted = 0;
    let notesEvicted = 0;
    let driveEvicted = 0;
    let recentItemsRemoved = 0;

    for (let offset = 0; offset < relevant.length; offset += DEFAULT_FTS_WRITE_CHUNK_SIZE) {
      const chunk = relevant.slice(offset, offset + DEFAULT_FTS_WRITE_CHUNK_SIZE);
      await cache.withTransaction(
        async (tx) => {
          for (const change of chunk) {
      const pillar = change.pillar.trim().toLowerCase();
      const resourceType = change.resource_type.trim().toLowerCase();
      const op = change.op.trim().toLowerCase();
      const resourceId = change.resource_id.trim();
      const parentId = (change.parent_id ?? '').trim();
      const etag = (change.etag ?? '').trim();

      if (!resourceId) {
        continue;
      }

      if (pillar === 'mail') {
        if (resourceType === 'mail_message') {
          if (op === 'delete') {
            const del = await tx.run('DELETE FROM mail_search_items WHERE message_id = ?', [
              resourceId,
            ]);
            mailEvicted += del.changes;
            const rec = await tx.run(
              `DELETE FROM recent_opened_items WHERE pillar = 'mail' AND item_id = ?`,
              [resourceId],
            );
            recentItemsRemoved += rec.changes;
          } else if (op === 'upsert' && parentId) {
            // A folder change (move, archive, trash, spam) changes `parent_id`.
            // Evict the stale row immediately so offline search never returns moved/trashed items,
            // while preserving grouped Unified View / Mail View rows whose `folder_id` is empty.
            const del = await tx.run(
              "DELETE FROM mail_search_items WHERE message_id = ? AND folder_id <> '' AND folder_id <> ?",
              [resourceId, parentId],
            );
            mailEvicted += del.changes;
          }
        } else if (resourceType === 'mail_folder' && op === 'delete') {
          const rec = await tx.run(
            `DELETE FROM recent_opened_items
             WHERE pillar = 'mail'
               AND item_id IN (SELECT message_id FROM mail_search_items WHERE folder_id = ?)`,
            [resourceId],
          );
          recentItemsRemoved += rec.changes;
          const del = await tx.run('DELETE FROM mail_search_items WHERE folder_id = ?', [
            resourceId,
          ]);
          mailEvicted += del.changes;
        } else if (resourceType === 'mail_account' && op === 'delete') {
          const rec = await tx.run(
            `DELETE FROM recent_opened_items
             WHERE pillar = 'mail'
               AND item_id IN (SELECT message_id FROM mail_search_items WHERE account_id = ?)`,
            [resourceId],
          );
          recentItemsRemoved += rec.changes;
          const del = await tx.run('DELETE FROM mail_search_items WHERE account_id = ?', [
            resourceId,
          ]);
          mailEvicted += del.changes;
        }
      } else if (pillar === 'contacts') {
        if (resourceType === 'contact') {
          if (op === 'delete') {
            const del = await tx.run('DELETE FROM contacts_search_items WHERE contact_id = ?', [
              resourceId,
            ]);
            contactsEvicted += del.changes;
            const rec = await tx.run(
              `DELETE FROM recent_opened_items WHERE pillar = 'contacts' AND item_id = ?`,
              [resourceId],
            );
            recentItemsRemoved += rec.changes;
          } else if (op === 'upsert' && parentId) {
            // Moving a contact between Address Books emits `op: 'upsert'` with the new book ID as `parent_id`.
            const del = await tx.run(
              'DELETE FROM contacts_search_items WHERE contact_id = ? AND address_book_id <> ?',
              [resourceId, parentId],
            );
            contactsEvicted += del.changes;
          }
        } else if (resourceType === 'address_book' && op === 'delete') {
          const rec = await tx.run(
            `DELETE FROM recent_opened_items
             WHERE pillar = 'contacts'
               AND item_id IN (SELECT contact_id FROM contacts_search_items WHERE address_book_id = ?)`,
            [resourceId],
          );
          recentItemsRemoved += rec.changes;
          const del = await tx.run(
            'DELETE FROM contacts_search_items WHERE address_book_id = ?',
            [resourceId],
          );
          contactsEvicted += del.changes;
        } else if (resourceType === 'contact_group' && op === 'delete') {
          await removeContactGroupTx(tx, resourceId);
        }
      } else if (pillar === 'calendar') {
        if (resourceType === 'event') {
          if (op === 'delete') {
            const del = await tx.run('DELETE FROM calendar_search_items WHERE event_id = ?', [
              resourceId,
            ]);
            calendarEvicted += del.changes;
            const rec = await tx.run(
              `DELETE FROM recent_opened_items WHERE pillar = 'calendar' AND item_id = ?`,
              [resourceId],
            );
            recentItemsRemoved += rec.changes;
          } else if (op === 'upsert') {
            if (parentId) {
              // Moving an event between Calendars emits `op: 'upsert'` with the destination calendar_id as `parent_id`.
              const delMove = await tx.run(
                'DELETE FROM calendar_search_items WHERE event_id = ? AND calendar_id <> ?',
                [resourceId, parentId],
              );
              calendarEvicted += delMove.changes;
            }
            if (etag) {
              // Remote event edits increment the event ETag; evict stale cached rows while preserving matching ETags.
              const delStale = await tx.run(
                "DELETE FROM calendar_search_items WHERE event_id = ? AND COALESCE(etag, '') <> ?",
                [resourceId, etag],
              );
              calendarEvicted += delStale.changes;
            }
          }
        } else if (resourceType === 'calendar' && op === 'delete') {
          const rec = await tx.run(
            `DELETE FROM recent_opened_items
             WHERE pillar = 'calendar'
               AND item_id IN (SELECT event_id FROM calendar_search_items WHERE calendar_id = ?)`,
            [resourceId],
          );
          recentItemsRemoved += rec.changes;
          const del = await tx.run('DELETE FROM calendar_search_items WHERE calendar_id = ?', [
            resourceId,
          ]);
          calendarEvicted += del.changes;
        }
      } else if (pillar === 'tasks') {
        if (resourceType === 'task') {
          if (op === 'delete') {
            const rec = await tx.run(
              `DELETE FROM recent_opened_items
               WHERE pillar = 'tasks'
                 AND (item_id = ? OR item_id IN (SELECT task_id FROM tasks_search_items WHERE parent_id = ?))`,
              [resourceId, resourceId],
            );
            recentItemsRemoved += rec.changes;
            const del = await tx.run(
              'DELETE FROM tasks_search_items WHERE task_id = ? OR parent_id = ?',
              [resourceId, resourceId],
            );
            tasksEvicted += del.changes;
          } else if (op === 'upsert') {
            if (etag) {
              // Archive, unarchive, restore, Stage moves, and edits all bump the Task ETag;
              // evict stale rows while preserving rows already hydrated at this ETag.
              const delStale = await tx.run(
                "DELETE FROM tasks_search_items WHERE task_id = ? AND COALESCE(etag, '') <> ?",
                [resourceId, etag],
              );
              tasksEvicted += delStale.changes;
            }
            if (change.parent_id !== undefined) {
              const delReparent = await tx.run(
                "DELETE FROM tasks_search_items WHERE task_id = ? AND COALESCE(parent_id, '') <> ?",
                [resourceId, parentId],
              );
              tasksEvicted += delReparent.changes;
            }
          }
        } else if (resourceType === 'column' && op === 'delete') {
          const del = await tx.run('DELETE FROM tasks_search_items WHERE column_id = ?', [
            resourceId,
          ]);
          tasksEvicted += del.changes;
        }
      } else if (pillar === 'drive') {
        if (resourceType === 'item') {
          if (op === 'delete') {
            const evicted = await evictDriveAndNoteSubtreeTx(tx, resourceId);
            driveEvicted += evicted.driveEvicted;
            notesEvicted += evicted.notesEvicted;
            recentItemsRemoved += evicted.recentItemsRemoved;
          } else if (op === 'upsert') {
            // The Go server omits `parent_id` (`omitempty`) when an item is at
            // the Workspace root, so moving an item from a subfolder to root
            // arrives with `parent_id === undefined` (normalized to `""`).
            // Always compare against `COALESCE(parent_id, '')` to catch both
            // subfolder-to-subfolder and subfolder-to-root moves cleanly.
            const delDriveMove = await tx.run(
              "DELETE FROM drive_search_items WHERE item_id = ? AND COALESCE(parent_id, '') <> ?",
              [resourceId, parentId],
            );
            driveEvicted += delDriveMove.changes;
            const delNoteMove = await tx.run(
              "DELETE FROM notes_offline_text WHERE note_id = ? AND COALESCE(parent_id, '') <> ?",
              [resourceId, parentId],
            );
            notesEvicted += delNoteMove.changes;
            if (etag) {
              const delDriveStale = await tx.run(
                "DELETE FROM drive_search_items WHERE item_id = ? AND COALESCE(etag, '') <> ?",
                [resourceId, etag],
              );
              driveEvicted += delDriveStale.changes;
            }
          }
        } else if (resourceType === 'trash_item' && op === 'upsert') {
          // Moving an item into Trash removes it from active Drive & Notes search immediately.
          const evicted = await evictDriveAndNoteSubtreeTx(tx, resourceId);
          driveEvicted += evicted.driveEvicted;
          notesEvicted += evicted.notesEvicted;
          recentItemsRemoved += evicted.recentItemsRemoved;
        }
      } else if (pillar === 'notes') {
        if (resourceType === 'note_pin') {
          // Pin/unpin toggles `pinned` in place; `op: 'delete'` means unpinned, NOT note deleted.
          await tx.run('UPDATE notes_offline_text SET pinned = ? WHERE note_id = ?', [
            op === 'delete' ? 0 : 1,
            resourceId,
          ]);
        } else if (resourceType === 'note_folder' && op === 'delete') {
          const rec = await tx.run(
            `DELETE FROM recent_opened_items
             WHERE pillar = 'notes'
               AND item_id IN (SELECT note_id FROM notes_offline_text WHERE note_folder_id = ?)`,
            [resourceId],
          );
          recentItemsRemoved += rec.changes;
          const del = await tx.run('DELETE FROM notes_offline_text WHERE note_folder_id = ?', [
            resourceId,
          ]);
          notesEvicted += del.changes;
        } else if (
          (resourceType === 'note_metadata' || resourceType === 'note') &&
          op === 'delete'
        ) {
          const rec = await tx.run(
            `DELETE FROM recent_opened_items WHERE pillar = 'notes' AND item_id = ?`,
            [resourceId],
          );
          recentItemsRemoved += rec.changes;
          const del = await tx.run('DELETE FROM notes_offline_text WHERE note_id = ?', [
            resourceId,
          ]);
          notesEvicted += del.changes;
        }
      }
          }
        },
        { priority: 'background' },
      );
    }

    return {
      mailEvicted,
      contactsEvicted,
      calendarEvicted,
      tasksEvicted,
      notesEvicted,
      driveEvicted,
      recentItemsRemoved,
    };
  });
}
