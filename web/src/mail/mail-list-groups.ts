import {
  formatMonthYear,
  isValidTimeZone,
  resolveDateTimePrefs,
  toDayKey,
  type DateTimePrefsInput,
  type WeekStart,
} from '../lib/date-time';
import type { ListRow } from './mail-list-rows';
import type { MailSelection } from './unified-nav';

export type MailWeekStart = WeekStart;
export type MailListSort = 'default' | 'newest';
export type MailListSectionKind = 'pinned' | 'date';

export interface MailListSection<T extends Pick<ListRow, 'id' | 'isPinned' | 'sortAt' | 'receivedAt'> = ListRow> {
  key: string;
  label: string;
  kind: MailListSectionKind;
  rows: T[];
}

export interface GroupMailListOptions {
  pinnedFirst: boolean;
  zone?: string;
  weekStart?: MailWeekStart;
  locale?: string;
  prefs?: DateTimePrefsInput;
  now?: Date;
}

interface CalendarDay {
  year: number;
  month: number;
  day: number;
  /** 0 for Sunday through 6 for Saturday. */
  weekday: number;
  /** Integer day index since the Unix epoch, immune to DST shifts. */
  dayNum: number;
}

const DAY_MS = 86_400_000;

function calendarDayInZone(date: Date, prefs: DateTimePrefsInput): CalendarDay | null {
  const dayKey = toDayKey(date, prefs);
  if (!dayKey) return null;
  const [year, month, day] = dayKey.split('-').map(Number) as [number, number, number];
  const utc = new Date(Date.UTC(year, month - 1, day));
  const dayNum = Math.floor(utc.getTime() / DAY_MS);
  return { year, month, day, weekday: utc.getUTCDay(), dayNum };
}

function resolveBucketPrefs(options: {
  zone?: string;
  weekStart?: MailWeekStart;
  locale?: string;
  prefs?: DateTimePrefsInput;
}): { prefs: DateTimePrefsInput; weekStart: MailWeekStart } {
  const base = resolveDateTimePrefs(options.prefs);
  const rawZone = options.zone ?? options.prefs?.timezone;
  const timezone = rawZone === undefined || rawZone === ''
    ? base.timezone
    : isValidTimeZone(rawZone)
      ? rawZone
      : 'UTC';
  const weekStart = options.weekStart ?? base.weekStart;
  const locale = options.locale ?? options.prefs?.locale;
  return {
    prefs: { ...base, timezone, weekStart, locale },
    weekStart,
  };
}

function weekStartOffset(weekday: number, weekStart: MailWeekStart): number {
  return weekStart === 'monday' ? (weekday + 6) % 7 : weekday;
}

/**
 * True for chronological mail views (Inbox, All Inboxes, Sent, Archive, All Mail,
 * Starred, Trash, Spam, custom folders); false in Search, Outbox, Scheduled, and Drafts.
 */
export function shouldGroupMailList(options: {
  searchActive: boolean;
  outboxOpen: boolean;
  selection: MailSelection;
  selectedFolderRole?: string;
}): boolean {
  const { searchActive, outboxOpen, selection, selectedFolderRole } = options;
  if (searchActive || outboxOpen) return false;
  if (selection.kind === 'scheduled' || selection.kind === 'follow_ups') return false;
  if (selection.kind === 'unified' && selection.id === 'drafts') return false;
  if (selection.kind === 'folder' && selectedFolderRole === 'drafts') return false;
  return true;
}

/**
 * Mirrors backend `messageFilter.pinnedFirst()`: pinned messages float into a
 * top Pinned section in Inbox and All Inboxes under default sort, and stay
 * inline in their chronological date sections under `sort=newest` or in other views.
 */
export function isPinnedFirstList(options: {
  selection: MailSelection;
  selectedFolderRole?: string;
  sort?: MailListSort;
}): boolean {
  const { selection, selectedFolderRole, sort = 'default' } = options;
  if (sort === 'newest') return false;
  if (selection.kind === 'folder') return selectedFolderRole === 'inbox';
  if (selection.kind === 'unified') return selection.id === 'all_inboxes';
  return false;
}

interface BucketContext {
  prefs: DateTimePrefsInput;
  today: CalendarDay;
  thisWeekStart: number;
  lastWeekStart: number;
  lastMonthYear: number;
  lastMonth: number;
}

function createBucketContext(
  options: { zone?: string; weekStart?: MailWeekStart; locale?: string; prefs?: DateTimePrefsInput },
  now: Date,
): BucketContext {
  const { prefs, weekStart } = resolveBucketPrefs(options);
  const today = calendarDayInZone(now, prefs) ?? calendarDayInZone(new Date(), prefs)!;
  const thisWeekStart = today.dayNum - weekStartOffset(today.weekday, weekStart);
  const lastWeekStart = thisWeekStart - 7;
  const lastMonthYear = today.month === 1 ? today.year - 1 : today.year;
  const lastMonth = today.month === 1 ? 12 : today.month - 1;
  return { prefs, today, thisWeekStart, lastWeekStart, lastMonthYear, lastMonth };
}

function bucketForDate(date: Date, ctx: BucketContext): { key: string; label: string } {
  const rowDay = calendarDayInZone(date, ctx.prefs);
  if (!rowDay) return { key: 'older', label: 'Older' };
  const { today, thisWeekStart, lastWeekStart, lastMonthYear, lastMonth } = ctx;

  if (rowDay.dayNum >= today.dayNum) {
    return { key: 'today', label: 'Today' };
  }
  if (rowDay.dayNum === today.dayNum - 1) {
    return { key: 'yesterday', label: 'Yesterday' };
  }
  if (rowDay.dayNum >= thisWeekStart) {
    return { key: 'this_week', label: 'This week' };
  }
  if (rowDay.dayNum >= lastWeekStart) {
    return { key: 'last_week', label: 'Last week' };
  }
  if (rowDay.year === today.year && rowDay.month === today.month) {
    return { key: 'earlier_this_month', label: 'Earlier this month' };
  }
  if (rowDay.year === lastMonthYear && rowDay.month === lastMonth) {
    return { key: 'last_month', label: 'Last month' };
  }
  const monthKey = `${rowDay.year}-${String(rowDay.month).padStart(2, '0')}`;
  const label = formatMonthYear(`${monthKey}-15`, ctx.prefs);
  return { key: `month:${monthKey}`, label };
}

/** Projects an ISO timestamp into `zone` and returns its Outlook-style date bucket. */
export function dateBucketForTimestamp(
  iso: string,
  options: { zone?: string; weekStart?: MailWeekStart; locale?: string; prefs?: DateTimePrefsInput; now?: Date } = {},
): { key: string; label: string } {
  const ctx = createBucketContext(options, options.now ?? new Date());
  return bucketForDate(new Date(iso), ctx);
}

/**
 * Groups mail list rows into an optional top Pinned section (when `pinnedFirst`
 * is true and at least one row is pinned) followed by chronological date sections
 * computed from each row's `sortAt` (falling back to `receivedAt`) in `zone`.
 */
export function groupMailListRows<
  T extends Pick<ListRow, 'id' | 'isPinned' | 'sortAt' | 'receivedAt'>,
>(rows: readonly T[], options: GroupMailListOptions): MailListSection<T>[] {
  if (rows.length === 0) return [];
  const ctx = createBucketContext(options, options.now ?? new Date());

  const pinnedRows: T[] = [];
  const dateSections = new Map<string, MailListSection<T>>();

  for (const row of rows) {
    if (options.pinnedFirst && row.isPinned) {
      pinnedRows.push(row);
      continue;
    }
    const timestamp = row.sortAt || row.receivedAt;
    const bucket = bucketForDate(new Date(timestamp), ctx);
    let section = dateSections.get(bucket.key);
    if (!section) {
      section = { key: bucket.key, label: bucket.label, kind: 'date', rows: [] };
      dateSections.set(bucket.key, section);
    }
    section.rows.push(row);
  }

  const result: MailListSection<T>[] = [];
  if (pinnedRows.length > 0) {
    result.push({ key: 'pinned', label: 'Pinned', kind: 'pinned', rows: pinnedRows });
  }
  for (const section of dateSections.values()) {
    result.push(section);
  }
  return result;
}

/** Returns only rows in non-collapsed sections, preserving exact visual list order. */
export function visibleRowsFromSections<
  T extends Pick<ListRow, 'id' | 'isPinned' | 'sortAt' | 'receivedAt'>,
>(sections: readonly MailListSection<T>[], collapsedKeys: ReadonlySet<string>): T[] {
  if (sections.length === 0) return [];
  const visible: T[] = [];
  for (const section of sections) {
    if (collapsedKeys.has(section.key)) continue;
    for (const row of section.rows) visible.push(row);
  }
  return visible;
}

/** Returns the set of row IDs currently hidden inside collapsed sections. */
export function collapsedRowIDsFromSections<
  T extends Pick<ListRow, 'id' | 'isPinned' | 'sortAt' | 'receivedAt'>,
>(sections: readonly MailListSection<T>[], collapsedKeys: ReadonlySet<string>): ReadonlySet<string> {
  if (collapsedKeys.size === 0 || sections.length === 0) return new Set();
  const hidden = new Set<string>();
  for (const section of sections) {
    if (!collapsedKeys.has(section.key)) continue;
    for (const row of section.rows) hidden.add(row.id);
  }
  return hidden;
}
