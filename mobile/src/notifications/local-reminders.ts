import type { components, OutpostApiClient } from '@outpost/api-client';
import { hashKey, type Query, type QueryKey } from '@tanstack/react-query';

import {
  addCivilDays,
  diffCivilDays,
  formatCivilDateKey,
  getDeviceTimeZone as defaultGetDeviceTimeZone,
  instantToWallClock,
  isValidCivilDate,
  isValidTimeZone,
  normalizeRecurrenceRule,
  normalizeTimeZone,
  parseCivilDate,
  wallClockToInstant,
  weekdayCodeForDate,
  weekdayOfCivilDate,
  type CalendarResource,
  type RecurrenceRule,
  type RecurrenceWeekday,
  type ServerPreferences,
} from '../calendar-primitives';
import type {
  ScheduleLocalNotificationRequest,
  ScheduledWaitingNotification,
} from '../queue/waiting-reminder';
import { CALENDAR_QUERY_KEYS } from '../screens/calendar/query-keys';
import { TASKS_QUERY_KEYS } from '../screens/tasks/query-keys';
import type { QuerySnapshotRecord } from '../storage';
import { createSystemSyncClock, type SyncClock } from '../sync/types';
import {
  LOCAL_REMINDER_ID_PREFIX,
  type LocalRemindersControllerHandle,
  type LocalRemindersRefreshOptions,
  type LocalRemindersRefreshReason,
  type LocalRemindersRuntimeContext,
} from './local-reminders-seam';
import type { PushManagerState } from './push-manager';

type CalendarEventDocument = components['schemas']['CalendarEventDocument'];
type CalendarEventResource = components['schemas']['CalendarEventResource'];
type CalendarTrashItemResource = components['schemas']['CalendarTrashItemResource'];
type TaskResource = components['schemas']['TaskResource'];
type MailFollowUpListResponse = components['schemas']['MailFollowUpListResponse'];
type MailFollowUpResource = components['schemas']['MailFollowUpResource'];
type MailAddress = components['schemas']['MailAddress'];
type AlarmOffset = components['schemas']['AlarmOffset'];

export const IOS_MAX_PENDING_LOCAL_NOTIFICATIONS = 64;
export const WAITING_MAIL_RESERVED_SLOTS = 8;
export const DEFAULT_MAX_LOCAL_REMINDERS =
  IOS_MAX_PENDING_LOCAL_NOTIFICATIONS - WAITING_MAIL_RESERVED_SLOTS;
export const DEFAULT_LOCAL_REMINDER_LOOKAHEAD_DAYS = 30;
export const MAX_CALENDAR_ALARM_OFFSET_DAYS = 30;

export const NOTIFICATION_DISMISSALS_QUERY_KEY = ['notifications', 'dismissals'] as const;

/**
 * Matches the native Android channels created by `OutpostPushChannels.kt`
 * (`mobile/modules/outpost-push/`) on app startup (`OutpostPushModule.OnCreate`)
 * so local alerts share user-configured category channels with remote pushes and
 * never touch Wave 1's waiting-mail channel.
 */
export const LOCAL_REMINDER_CHANNELS = {
  calendar: 'outpost_calendar',
  tasks: 'outpost_tasks',
  mailFollowup: 'outpost_mail_followup',
} as const;

const DAY_MS = 24 * 60 * 60 * 1_000;
const MINUTE_MS = 60 * 1_000;
const MAX_RECURRENCE_ITERATIONS = 10_000;
const MAX_FOLLOWUP_SNIPPET_CHARS = 160;
const DEFAULT_TASKS_DATE_REMINDER_TIME = '09:00';
const MAX_OCCURRENCE_CHUNK_DAYS = 90;
const MAX_CALENDAR_EVENT_DETAIL_FETCHES = 64;
const TASKS_PAGE_LIMIT = 200;

const WEEKDAY_INDEX_BY_CODE: Readonly<Record<string, number>> = {
  SU: 0,
  MO: 1,
  TU: 2,
  WE: 3,
  TH: 4,
  FR: 5,
  SA: 6,
};

const SUPPORTED_RRULE_KEYS: ReadonlySet<string> = new Set([
  'FREQ',
  'INTERVAL',
  'COUNT',
  'UNTIL',
  'BYDAY',
  'BYMONTHDAY',
  'BYMONTH',
  'WKST',
]);

export interface CreateLocalRemindersControllerOptions {
  readonly clock?: Pick<SyncClock, 'now'>;
  /** Maximum number of `outpost-local-reminder:` notifications to schedule (clamped <= 64). */
  readonly maxLocalReminders?: number;
  /** Lookahead window in days for upcoming reminders (default 30). */
  readonly lookaheadDays?: number;
  /** Injectable device timezone resolver for deterministic tests. */
  readonly getDeviceTimeZone?: () => string;
}

interface NotificationDismissalLike {
  readonly item_id?: string;
  readonly revision?: string;
  readonly notification_tag?: string;
  readonly dismissed_at?: string;
}

interface CachedQueryEntry {
  readonly queryHash: string;
  readonly queryKey: QueryKey;
  readonly data: unknown;
  readonly dataUpdatedAt: number;
}

interface LocalReminderCandidate {
  readonly identifier: string;
  readonly triggerAtMs: number;
  readonly title: string;
  readonly body: string;
  readonly channelId: string;
  readonly data: Readonly<Record<string, unknown>>;
  readonly fingerprint: string;
}

interface NormalizedCategorySwitches {
  /** New mail switch: honored by NEVER polling mail in the background or faking mail alerts locally. */
  readonly mail: boolean;
  readonly mailFollowup: boolean;
  readonly calendar: boolean;
  readonly tasks: boolean;
  readonly calendarTimezone: string;
  readonly tasksDateReminderTime: string;
  readonly mailConversationGrouping: boolean;
}

interface ParsedAlarmTrigger {
  readonly days: number;
  readonly exactMs: number;
  readonly relatedEnd: boolean;
}

interface ParsedIcalDateTime {
  /** True for `VALUE=DATE` / 8-digit civil dates. */
  readonly allDay: boolean;
  /** `YYYY-MM-DD` for all-day, or `YYYY-MM-DDTHH:MM:SS` wall clock. */
  readonly wall: string;
  /** IANA zone or `'UTC'` when absolute; `''` when floating/all-day. */
  readonly zone: string;
  /** True when the datetime represents an absolute instant (UTC or valid TZID). */
  readonly absolute: boolean;
  /** UTC epoch ms when `absolute === true`. */
  readonly instantMs: number;
}

interface ParsedIcalDuration {
  readonly totalMs: number;
  readonly nominalDays: number;
  readonly exactMs: number;
}

interface ParsedByDayEntry {
  readonly ordinal: number | null;
  readonly weekday: number; // 0 (SU) .. 6 (SA)
}

interface ParsedRRule {
  readonly freq: 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'YEARLY';
  readonly interval: number;
  readonly count: number | null;
  /** Non-null ONLY when UNTIL was a civil date or floating datetime (not UTC `Z`). */
  readonly untilDate: string | null;
  /** Non-null when UNTIL was an exact UTC instant (`YYYYMMDDTHHMMSSZ`). */
  readonly untilInstantMs: number | null;
  /** UTC civil date of `untilInstantMs`, used strictly to compute padded iteration upper bound. */
  readonly untilUtcDate: string | null;
  readonly byDay: readonly ParsedByDayEntry[];
  readonly byMonthDay: readonly number[];
  readonly byMonth: readonly number[];
  readonly wkst: number;
}

type RRuleParseResult =
  | { readonly kind: 'ok'; readonly rule: ParsedRRule }
  | { readonly kind: 'unsupported' };

interface ParsedVEvent {
  readonly summary: string;
  readonly status: string;
  readonly start: ParsedIcalDateTime | null;
  readonly end: ParsedIcalDateTime | null;
  readonly duration: ParsedIcalDuration | null;
  readonly recurrenceId: ParsedIcalDateTime | null;
  readonly rrule: RRuleParseResult | null;
  readonly exdates: readonly ParsedIcalDateTime[];
  readonly rdates: readonly ParsedIcalDateTime[];
  readonly alarms: readonly ParsedAlarmTrigger[];
}

interface ExpandedOccurrence {
  readonly start: ParsedIcalDateTime;
  readonly end: ParsedIcalDateTime;
  readonly summary: string;
  readonly recurrenceId: string;
  readonly alarms: readonly ParsedAlarmTrigger[];
}

interface AuthoritativeSyncBounds {
  readonly activeCalendarEventIds: ReadonlySet<string> | null;
  readonly activeTaskIds: ReadonlySet<string> | null;
  readonly deletedCalendarEventIds: ReadonlySet<string>;
  readonly deletedTaskIds: ReadonlySet<string>;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function optionalTrimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function isEligibleForLocalReminders(snapshot: PushManagerState): boolean {
  return (
    snapshot.remotePushCoverage === 'inactive' &&
    snapshot.deviceEnabled &&
    snapshot.osNotificationsEnabled
  );
}

function shouldImmediatelyCancelLocalReminders(snapshot: PushManagerState): boolean {
  return (
    snapshot.remotePushCoverage === 'active' ||
    !snapshot.deviceEnabled ||
    !snapshot.osNotificationsEnabled
  );
}

function buildContentFingerprint(fields: {
  readonly title: string;
  readonly body: string;
  readonly channelId: string;
  readonly url: string;
  readonly targetKind: string;
  readonly targetId: string;
  readonly occurrence?: string;
}): string {
  return [
    fields.title,
    fields.body,
    fields.channelId,
    fields.url,
    fields.targetKind,
    fields.targetId,
    fields.occurrence ?? '',
  ].join('\u001f');
}

function formatUtcIsoWithoutMillis(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function truncatePreview(raw: string, maxChars: number): string {
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxChars) {
    return collapsed;
  }
  return `${collapsed.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function formatFollowUpRecipients(addresses: readonly MailAddress[] | null | undefined): string {
  if (!Array.isArray(addresses) || addresses.length === 0) {
    return '';
  }
  const names: string[] = [];
  for (const addr of addresses) {
    const label = optionalTrimmedString(addr?.name) || optionalTrimmedString(addr?.address);
    if (label) {
      names.push(label);
    }
    if (names.length >= 2) {
      break;
    }
  }
  if (names.length === 0) {
    return '';
  }
  if (addresses.length > names.length) {
    return `${names.join(', ')} +${addresses.length - names.length}`;
  }
  return names.join(', ');
}

/* -------------------------------------------------------------------------- */
/* RFC 5545 iCalendar, VALARM & Recurrence Expansion                          */
/* -------------------------------------------------------------------------- */

function unescapeIcalText(value: string): string {
  return value
    .replace(/\\n/gi, '\n')
    .replace(/\\,/g, ',')
    .replace(/\\;/g, ';')
    .replace(/\\\\/g, '\\');
}

interface ParsedContentLine {
  readonly name: string;
  readonly params: ReadonlyMap<string, string>;
  readonly value: string;
}

function parseIcalContentLine(line: string): ParsedContentLine | null {
  let inQuotes = false;
  let colonIdx = -1;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === ':' && !inQuotes) {
      colonIdx = i;
      break;
    }
  }
  if (colonIdx <= 0) {
    return null;
  }

  const head = line.slice(0, colonIdx);
  const value = line.slice(colonIdx + 1);
  const segments: string[] = [];
  let start = 0;
  inQuotes = false;
  for (let i = 0; i < head.length; i++) {
    const ch = head[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === ';' && !inQuotes) {
      segments.push(head.slice(start, i));
      start = i + 1;
    }
  }
  segments.push(head.slice(start));

  const name = (segments[0] ?? '').trim().toUpperCase();
  if (!name) {
    return null;
  }

  const params = new Map<string, string>();
  for (let i = 1; i < segments.length; i++) {
    const seg = segments[i]!;
    const eq = seg.indexOf('=');
    if (eq <= 0) continue;
    const pName = seg.slice(0, eq).trim().toUpperCase();
    let pVal = seg.slice(eq + 1).trim();
    if (pVal.length >= 2 && pVal.startsWith('"') && pVal.endsWith('"')) {
      pVal = pVal.slice(1, -1);
    }
    params.set(pName, pVal);
  }

  return { name, params, value };
}

function parseIcalDuration(raw: string): ParsedIcalDuration | null {
  const trimmed = raw.trim().toUpperCase();
  const match =
    /^([+-]?)P(?:(\d+)W|(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?)$/.exec(trimmed);
  if (!match) {
    return null;
  }
  const hasAnyUnit =
    match[2] !== undefined ||
    match[3] !== undefined ||
    match[4] !== undefined ||
    match[5] !== undefined ||
    match[6] !== undefined;
  if (!hasAnyUnit) {
    return null;
  }
  const sign = match[1] === '-' ? -1 : 1;
  const weeks = match[2] ? Number(match[2]) : 0;
  const days = match[3] ? Number(match[3]) : 0;
  const hours = match[4] ? Number(match[4]) : 0;
  const minutes = match[5] ? Number(match[5]) : 0;
  const seconds = match[6] ? Number(match[6]) : 0;
  if (
    !Number.isFinite(weeks) ||
    !Number.isFinite(days) ||
    !Number.isFinite(hours) ||
    !Number.isFinite(minutes) ||
    !Number.isFinite(seconds)
  ) {
    return null;
  }
  const nominalDays = sign * (weeks * 7 + days);
  const exactMs = sign * ((hours * 3600 + minutes * 60 + seconds) * 1000);
  const totalMs = nominalDays * DAY_MS + exactMs;
  return { totalMs, nominalDays, exactMs };
}

function parseIcalDateTimeValue(
  raw: string,
  params?: ReadonlyMap<string, string>,
): ParsedIcalDateTime | null {
  const value = raw.trim();
  if (!value) {
    return null;
  }

  const valueType = params?.get('VALUE')?.toUpperCase();
  const tzidRaw = params?.get('TZID')?.trim() ?? '';

  // All-day date: YYYYMMDD or YYYY-MM-DD
  const compactDate = /^(\d{4})(\d{2})(\d{2})$/.exec(value);
  if (compactDate || valueType === 'DATE') {
    const isoDate = compactDate
      ? `${compactDate[1]}-${compactDate[2]}-${compactDate[3]}`
      : value.slice(0, 10);
    if (!isValidCivilDate(isoDate)) {
      return null;
    }
    return {
      allDay: true,
      wall: isoDate,
      zone: '',
      absolute: false,
      instantMs: Number.NaN,
    };
  }

  // RFC 5545 compact date-time: YYYYMMDDTHHMMSS[Z]
  const compactDt = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/i.exec(value);
  if (compactDt) {
    const datePart = `${compactDt[1]}-${compactDt[2]}-${compactDt[3]}`;
    if (!isValidCivilDate(datePart)) {
      return null;
    }
    const wall = `${datePart}T${compactDt[4]}:${compactDt[5]}:${compactDt[6]}`;
    if (compactDt[7]) {
      const instantMs = Date.parse(`${wall}Z`);
      if (!Number.isFinite(instantMs)) return null;
      return {
        allDay: false,
        wall,
        zone: 'UTC',
        absolute: true,
        instantMs,
      };
    }
    if (tzidRaw) {
      if (!isValidTimeZone(tzidRaw)) {
        return {
          allDay: false,
          wall,
          zone: tzidRaw,
          absolute: false,
          instantMs: Number.NaN,
        };
      }
      const zone = normalizeTimeZone(tzidRaw);
      const instantMs = wallClockToInstant(wall, zone);
      if (!Number.isFinite(instantMs)) return null;
      return {
        allDay: false,
        wall,
        zone,
        absolute: true,
        instantMs,
      };
    }
    return {
      allDay: false,
      wall,
      zone: '',
      absolute: false,
      instantMs: Number.NaN,
    };
  }

  // ISO-8601 fallback (for CalendarEventDocument fields)
  if (isValidCivilDate(value)) {
    return {
      allDay: true,
      wall: value,
      zone: '',
      absolute: false,
      instantMs: Number.NaN,
    };
  }
  if (/(Z|[+-]\d{2}:?\d{2})$/i.test(value)) {
    const instantMs = Date.parse(value);
    if (!Number.isFinite(instantMs)) return null;
    if (tzidRaw && isValidTimeZone(tzidRaw)) {
      const zone = normalizeTimeZone(tzidRaw);
      return {
        allDay: false,
        wall: instantToWallClock(instantMs, zone),
        zone,
        absolute: true,
        instantMs,
      };
    }
    return {
      allDay: false,
      wall: instantToWallClock(instantMs, 'UTC'),
      zone: 'UTC',
      absolute: true,
      instantMs,
    };
  }
  const isoWall = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::(\d{2}))?$/.exec(value);
  if (isoWall && isValidCivilDate(isoWall[1]!)) {
    const wall = `${isoWall[1]}T${isoWall[2]}:${isoWall[3] ?? '00'}`;
    if (tzidRaw && isValidTimeZone(tzidRaw)) {
      const zone = normalizeTimeZone(tzidRaw);
      const instantMs = wallClockToInstant(wall, zone);
      if (!Number.isFinite(instantMs)) return null;
      return {
        allDay: false,
        wall,
        zone,
        absolute: true,
        instantMs,
      };
    }
    return {
      allDay: false,
      wall,
      zone: '',
      absolute: false,
      instantMs: Number.NaN,
    };
  }

  return null;
}

function parseRRuleValue(raw: string): RRuleParseResult {
  const stripped = raw.trim().replace(/^RRULE:/i, '').replace(/;+$/, '');
  if (!stripped) {
    return { kind: 'unsupported' };
  }
  const kv = new Map<string, string>();
  for (const part of stripped.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) return { kind: 'unsupported' };
    const key = part.slice(0, eq).trim().toUpperCase();
    const val = part.slice(eq + 1).trim().toUpperCase();
    if (!key || !val || kv.has(key)) {
      return { kind: 'unsupported' };
    }
    // Reject unsupported RRULE parts (BYSETPOS, BYHOUR, BYMINUTE, BYYEARDAY, BYWEEKNO, etc.)
    // instead of silently dropping them and over-expanding wrong reminder dates.
    if (!SUPPORTED_RRULE_KEYS.has(key)) {
      return { kind: 'unsupported' };
    }
    kv.set(key, val);
  }

  const freq = kv.get('FREQ');
  if (freq !== 'DAILY' && freq !== 'WEEKLY' && freq !== 'MONTHLY' && freq !== 'YEARLY') {
    return { kind: 'unsupported' };
  }

  let interval = 1;
  const rawInterval = kv.get('INTERVAL');
  if (rawInterval !== undefined) {
    if (!/^\d+$/.test(rawInterval)) return { kind: 'unsupported' };
    interval = Math.max(1, Math.min(999, Number(rawInterval)));
  }

  let count: number | null = null;
  const rawCount = kv.get('COUNT');
  if (rawCount !== undefined) {
    if (!/^\d+$/.test(rawCount)) return { kind: 'unsupported' };
    count = Math.max(1, Math.min(MAX_RECURRENCE_ITERATIONS, Number(rawCount)));
  }

  let untilDate: string | null = null;
  let untilInstantMs: number | null = null;
  let untilUtcDate: string | null = null;
  const rawUntil = kv.get('UNTIL');
  if (rawUntil !== undefined) {
    const parsedUntil = parseIcalDateTimeValue(rawUntil);
    if (!parsedUntil) return { kind: 'unsupported' };
    if (parsedUntil.allDay) {
      untilDate = parsedUntil.wall;
    } else if (parsedUntil.absolute) {
      // Keep exact UTC cutoff without truncating to UTC civil date (which would drop
      // the final occurrence in time zones ahead of UTC like Asia/Tokyo).
      untilInstantMs = parsedUntil.instantMs;
      untilUtcDate = parsedUntil.wall.slice(0, 10);
    } else {
      untilDate = parsedUntil.wall.slice(0, 10);
    }
  }

  const byDay: ParsedByDayEntry[] = [];
  const rawByDay = kv.get('BYDAY');
  if (rawByDay) {
    for (const token of rawByDay.split(',')) {
      const m = /^([+-]?\d+)?(SU|MO|TU|WE|TH|FR|SA)$/.exec(token.trim());
      if (!m) return { kind: 'unsupported' };
      const weekday = WEEKDAY_INDEX_BY_CODE[m[2]!];
      if (weekday === undefined) return { kind: 'unsupported' };
      const ordinal = m[1] !== undefined ? Number(m[1]) : null;
      if (ordinal !== null) {
        if (!Number.isInteger(ordinal) || ordinal === 0 || Math.abs(ordinal) > 53) {
          return { kind: 'unsupported' };
        }
        // Ordinal BYDAY on DAILY/WEEKLY or yearly-without-BYMONTH is outside our expander.
        if (freq === 'DAILY' || freq === 'WEEKLY') {
          return { kind: 'unsupported' };
        }
        if (freq === 'YEARLY' && !kv.has('BYMONTH') && Math.abs(ordinal) > 5) {
          return { kind: 'unsupported' };
        }
      }
      byDay.push({ ordinal, weekday });
    }
  }

  const byMonthDay: number[] = [];
  const rawByMonthDay = kv.get('BYMONTHDAY');
  if (rawByMonthDay) {
    for (const token of rawByMonthDay.split(',')) {
      if (!/^-?\d+$/.test(token.trim())) return { kind: 'unsupported' };
      const num = Number(token.trim());
      if (num === 0 || Math.abs(num) > 31) return { kind: 'unsupported' };
      byMonthDay.push(num);
    }
  }

  const byMonth: number[] = [];
  const rawByMonth = kv.get('BYMONTH');
  if (rawByMonth) {
    for (const token of rawByMonth.split(',')) {
      if (!/^\d+$/.test(token.trim())) return { kind: 'unsupported' };
      const num = Number(token.trim());
      if (num < 1 || num > 12) return { kind: 'unsupported' };
      byMonth.push(num);
    }
  }

  const rawWkst = kv.get('WKST');
  const wkst =
    rawWkst && WEEKDAY_INDEX_BY_CODE[rawWkst] !== undefined
      ? WEEKDAY_INDEX_BY_CODE[rawWkst]!
      : 1; // RFC 5545 default WKST=MO

  return {
    kind: 'ok',
    rule: {
      freq,
      interval,
      count,
      untilDate,
      untilInstantMs,
      untilUtcDate,
      byDay,
      byMonthDay,
      byMonth,
      wkst,
    },
  };
}

function recurrenceRuleToParsedRRule(
  rule: RecurrenceRule | null | undefined,
  startDate: string,
): ParsedRRule | null {
  const normalized = normalizeRecurrenceRule(rule);
  if (normalized.frequency === 'none') {
    return null;
  }
  const freq = normalized.frequency.toUpperCase() as ParsedRRule['freq'];
  const interval = normalized.interval && normalized.interval > 1 ? normalized.interval : 1;
  const count = normalized.count && normalized.count > 0 ? normalized.count : null;
  const untilDate = normalized.until ?? null;

  const byDay: ParsedByDayEntry[] = [];
  if (normalized.weekdays && normalized.weekdays.length > 0) {
    for (const code of normalized.weekdays) {
      const weekday = WEEKDAY_INDEX_BY_CODE[code];
      if (weekday !== undefined) {
        byDay.push({ ordinal: null, weekday });
      }
    }
  } else if (normalized.frequency === 'monthly' && normalized.monthly_by === 'weekday') {
    const parts = parseCivilDate(startDate);
    const code: RecurrenceWeekday | null = weekdayCodeForDate(startDate);
    if (parts && code) {
      const ordinal = Math.floor((parts.day - 1) / 7) + 1;
      const weekday = WEEKDAY_INDEX_BY_CODE[code];
      if (weekday !== undefined) {
        byDay.push({ ordinal, weekday });
      }
    }
  }

  return {
    freq,
    interval,
    count,
    untilDate,
    untilInstantMs: null,
    untilUtcDate: null,
    byDay,
    byMonthDay: [],
    byMonth: [],
    wkst: 1,
  };
}

function parseIcalVEvents(rawIcal: string): readonly ParsedVEvent[] {
  if (!rawIcal || !rawIcal.includes('VEVENT')) {
    return [];
  }
  const unfolded = rawIcal.replace(/\r?\n[ \t]/g, '');
  const lines = unfolded.split(/\r?\n/);

  const events: ParsedVEvent[] = [];
  let inEvent = false;
  let inAlarm = false;

  let summary = '';
  let status = '';
  let start: ParsedIcalDateTime | null = null;
  let end: ParsedIcalDateTime | null = null;
  let duration: ParsedIcalDuration | null = null;
  let recurrenceId: ParsedIcalDateTime | null = null;
  let rrule: RRuleParseResult | null = null;
  let exdates: ParsedIcalDateTime[] = [];
  let rdates: ParsedIcalDateTime[] = [];
  let alarms: ParsedAlarmTrigger[] = [];

  let alarmAction = '';
  let alarmHasRepeatOrDuration = false;
  let alarmTriggerCount = 0;
  let alarmTriggerRaw = '';
  let alarmTriggerRelated = '';

  const resetEvent = () => {
    summary = '';
    status = '';
    start = null;
    end = null;
    duration = null;
    recurrenceId = null;
    rrule = null;
    exdates = [];
    rdates = [];
    alarms = [];
  };

  const resetAlarm = () => {
    alarmAction = '';
    alarmHasRepeatOrDuration = false;
    alarmTriggerCount = 0;
    alarmTriggerRaw = '';
    alarmTriggerRelated = '';
  };

  for (const rawLine of lines) {
    if (!rawLine) continue;
    const parsed = parseIcalContentLine(rawLine);
    if (!parsed) continue;

    if (parsed.name === 'BEGIN') {
      const comp = parsed.value.trim().toUpperCase();
      if (comp === 'VEVENT' && !inEvent) {
        inEvent = true;
        inAlarm = false;
        resetEvent();
      } else if (comp === 'VALARM' && inEvent && !inAlarm) {
        inAlarm = true;
        resetAlarm();
      }
      continue;
    }

    if (parsed.name === 'END') {
      const comp = parsed.value.trim().toUpperCase();
      if (comp === 'VALARM' && inAlarm) {
        inAlarm = false;
        if (
          alarmAction === 'DISPLAY' &&
          !alarmHasRepeatOrDuration &&
          alarmTriggerCount === 1 &&
          (alarmTriggerRelated === '' ||
            alarmTriggerRelated === 'START' ||
            alarmTriggerRelated === 'END')
        ) {
          const dur = parseIcalDuration(alarmTriggerRaw);
          const maxMs = MAX_CALENDAR_ALARM_OFFSET_DAYS * DAY_MS;
          if (dur && dur.totalMs >= -maxMs && dur.totalMs <= maxMs) {
            alarms.push({
              days: dur.nominalDays,
              exactMs: dur.exactMs,
              relatedEnd: alarmTriggerRelated === 'END',
            });
          }
        }
      } else if (comp === 'VEVENT' && inEvent) {
        inEvent = false;
        inAlarm = false;
        events.push({
          summary,
          status,
          start,
          end,
          duration,
          recurrenceId,
          rrule,
          exdates,
          rdates,
          alarms,
        });
      }
      continue;
    }

    if (!inEvent) {
      continue;
    }

    if (inAlarm) {
      if (parsed.name === 'ACTION') {
        alarmAction = parsed.value.trim().toUpperCase();
      } else if (parsed.name === 'REPEAT' || parsed.name === 'DURATION') {
        alarmHasRepeatOrDuration = true;
      } else if (parsed.name === 'TRIGGER') {
        alarmTriggerCount += 1;
        alarmTriggerRaw = parsed.value.trim();
        alarmTriggerRelated = (parsed.params.get('RELATED') ?? '').trim().toUpperCase();
      }
      continue;
    }

    switch (parsed.name) {
      case 'SUMMARY':
        summary = unescapeIcalText(parsed.value).trim();
        break;
      case 'STATUS':
        status = parsed.value.trim().toUpperCase();
        break;
      case 'DTSTART':
        start = parseIcalDateTimeValue(parsed.value, parsed.params);
        break;
      case 'DTEND':
        end = parseIcalDateTimeValue(parsed.value, parsed.params);
        break;
      case 'DURATION':
        duration = parseIcalDuration(parsed.value);
        break;
      case 'RECURRENCE-ID':
        recurrenceId = parseIcalDateTimeValue(parsed.value, parsed.params);
        break;
      case 'RRULE':
        rrule = parseRRuleValue(parsed.value);
        break;
      case 'EXDATE':
        for (const item of parsed.value.split(',')) {
          const dt = parseIcalDateTimeValue(item, parsed.params);
          if (dt) exdates.push(dt);
        }
        break;
      case 'RDATE':
        for (const item of parsed.value.split(',')) {
          const dt = parseIcalDateTimeValue(item, parsed.params);
          if (dt) rdates.push(dt);
        }
        break;
      default:
        break;
    }
  }

  return events;
}

function buildOccurrenceDateFromCivilDate(
  civilDate: string,
  template: ParsedIcalDateTime,
): ParsedIcalDateTime | null {
  if (!isValidCivilDate(civilDate)) {
    return null;
  }
  if (template.allDay) {
    return {
      allDay: true,
      wall: civilDate,
      zone: '',
      absolute: false,
      instantMs: Number.NaN,
    };
  }
  const timePart = template.wall.slice(11, 19) || '00:00:00';
  const wall = `${civilDate}T${timePart}`;
  if (!template.absolute) {
    return {
      allDay: false,
      wall,
      zone: template.zone,
      absolute: false,
      instantMs: Number.NaN,
    };
  }
  if (template.zone === 'UTC') {
    const instantMs = Date.parse(`${wall}Z`);
    if (!Number.isFinite(instantMs)) return null;
    return {
      allDay: false,
      wall,
      zone: 'UTC',
      absolute: true,
      instantMs,
    };
  }
  const instantMs = wallClockToInstant(wall, template.zone);
  if (!Number.isFinite(instantMs)) return null;
  return {
    allDay: false,
    wall,
    zone: template.zone,
    absolute: true,
    instantMs,
  };
}

function resolveDateTimeInstantMs(dt: ParsedIcalDateTime, viewerZone: string): number {
  if (dt.absolute) {
    return dt.instantMs;
  }
  if (dt.zone !== '') {
    return Number.NaN;
  }
  const wall = dt.allDay ? `${dt.wall}T00:00:00` : dt.wall;
  return wallClockToInstant(wall, viewerZone);
}

function computeOccurrenceEnd(
  occStart: ParsedIcalDateTime,
  masterStart: ParsedIcalDateTime,
  masterEnd: ParsedIcalDateTime | null,
  masterDuration: ParsedIcalDuration | null,
  viewerZone: string,
): ParsedIcalDateTime {
  if (occStart.allDay) {
    let spanDays = 1;
    if (masterEnd && masterEnd.allDay) {
      const diff = diffCivilDays(masterStart.wall, masterEnd.wall);
      if (diff !== null && diff > 0) {
        spanDays = diff;
      }
    } else if (masterDuration && masterDuration.nominalDays > 0) {
      spanDays = masterDuration.nominalDays;
    }
    const endDate = addCivilDays(occStart.wall, spanDays);
    return {
      allDay: true,
      wall: endDate || occStart.wall,
      zone: '',
      absolute: false,
      instantMs: Number.NaN,
    };
  }

  let durationMs = 0;
  if (masterEnd) {
    const sMs = resolveDateTimeInstantMs(masterStart, viewerZone);
    const eMs = resolveDateTimeInstantMs(masterEnd, viewerZone);
    if (Number.isFinite(sMs) && Number.isFinite(eMs) && eMs > sMs) {
      durationMs = eMs - sMs;
    }
  } else if (masterDuration && masterDuration.totalMs > 0) {
    durationMs = masterDuration.totalMs;
  }

  if (durationMs <= 0) {
    return occStart;
  }

  const startMs = resolveDateTimeInstantMs(occStart, viewerZone);
  if (!Number.isFinite(startMs)) {
    return occStart;
  }
  const endMs = startMs + durationMs;
  if (occStart.absolute) {
    return {
      allDay: false,
      wall: instantToWallClock(endMs, occStart.zone),
      zone: occStart.zone,
      absolute: true,
      instantMs: endMs,
    };
  }
  return {
    allDay: false,
    wall: instantToWallClock(endMs, viewerZone),
    zone: '',
    absolute: false,
    instantMs: Number.NaN,
  };
}

function formatRecurrenceKey(dt: ParsedIcalDateTime): string {
  if (dt.allDay) {
    return dt.wall;
  }
  if (dt.absolute) {
    return formatUtcIsoWithoutMillis(dt.instantMs);
  }
  return dt.wall;
}

function computeAlarmTriggerMs(
  trigger: ParsedAlarmTrigger,
  anchor: ParsedIcalDateTime,
  viewerZone: string,
): number {
  const anchorDate = anchor.wall.slice(0, 10);
  const shiftedDate = trigger.days !== 0 ? addCivilDays(anchorDate, trigger.days) : anchorDate;
  if (!shiftedDate) {
    return Number.NaN;
  }

  if (!anchor.absolute) {
    if (anchor.zone !== '') {
      return Number.NaN;
    }
    const timePart = anchor.allDay ? '00:00:00' : anchor.wall.slice(11, 19) || '00:00:00';
    const baseMs = wallClockToInstant(`${shiftedDate}T${timePart}`, viewerZone);
    return Number.isFinite(baseMs) ? baseMs + trigger.exactMs : Number.NaN;
  }

  let baseMs = anchor.instantMs;
  if (trigger.days !== 0) {
    const timePart = anchor.wall.slice(11, 19) || '00:00:00';
    const shiftedWall = `${shiftedDate}T${timePart}`;
    if (anchor.zone === 'UTC') {
      baseMs = Date.parse(`${shiftedWall}Z`);
    } else {
      baseMs = wallClockToInstant(shiftedWall, anchor.zone);
    }
  }
  return Number.isFinite(baseMs) ? baseMs + trigger.exactMs : Number.NaN;
}

function daysInCivilMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function nthWeekdayOfMonth(
  year: number,
  month: number,
  weekday: number,
  ordinal: number,
): string | null {
  const daysCount = daysInCivilMonth(year, month);
  if (ordinal > 0) {
    const firstDow = weekdayOfCivilDate(formatCivilDateKey(year, month, 1));
    if (firstDow < 0) return null;
    const offset = (weekday - firstDow + 7) % 7;
    const day = 1 + offset + (ordinal - 1) * 7;
    if (day > daysCount) return null;
    return formatCivilDateKey(year, month, day);
  }
  const lastDow = weekdayOfCivilDate(formatCivilDateKey(year, month, daysCount));
  if (lastDow < 0) return null;
  const back = (lastDow - weekday + 7) % 7;
  const day = daysCount - back + (ordinal + 1) * 7;
  if (day < 1) return null;
  return formatCivilDateKey(year, month, day);
}

function allMatchingWeekdaysInMonth(year: number, month: number, weekday: number): string[] {
  const daysCount = daysInCivilMonth(year, month);
  const firstDow = weekdayOfCivilDate(formatCivilDateKey(year, month, 1));
  if (firstDow < 0) return [];
  const offset = (weekday - firstDow + 7) % 7;
  const out: string[] = [];
  for (let day = 1 + offset; day <= daysCount; day += 7) {
    out.push(formatCivilDateKey(year, month, day));
  }
  return out;
}

function generateMonthlyDates(
  year: number,
  month: number,
  startDay: number,
  rrule: ParsedRRule,
): string[] {
  const daysCount = daysInCivilMonth(year, month);
  const hasMonthDay = rrule.byMonthDay.length > 0;
  const hasByDay = rrule.byDay.length > 0;

  let monthDaySet: Set<string> | null = null;
  if (hasMonthDay) {
    monthDaySet = new Set<string>();
    for (const md of rrule.byMonthDay) {
      const resolved = md > 0 ? md : daysCount + 1 + md;
      if (resolved >= 1 && resolved <= daysCount) {
        monthDaySet.add(formatCivilDateKey(year, month, resolved));
      }
    }
  }

  let byDaySet: Set<string> | null = null;
  if (hasByDay) {
    byDaySet = new Set<string>();
    for (const entry of rrule.byDay) {
      if (entry.ordinal !== null) {
        const d = nthWeekdayOfMonth(year, month, entry.weekday, entry.ordinal);
        if (d) byDaySet.add(d);
      } else {
        for (const d of allMatchingWeekdaysInMonth(year, month, entry.weekday)) {
          byDaySet.add(d);
        }
      }
    }
  }

  // RFC 5545: when both BYMONTHDAY and BYDAY are specified, intersect both constraints
  // (e.g. BYDAY=FR;BYMONTHDAY=13 emits only Friday the 13th).
  if (monthDaySet && byDaySet) {
    return [...monthDaySet].filter((d) => byDaySet!.has(d)).sort();
  }
  if (monthDaySet) {
    return [...monthDaySet].sort();
  }
  if (byDaySet) {
    return [...byDaySet].sort();
  }
  if (startDay > daysCount) {
    return [];
  }
  return [formatCivilDateKey(year, month, startDay)];
}

function matchesDateConstraints(civilDate: string, rrule: ParsedRRule): boolean {
  if (rrule.byMonth.length > 0 || rrule.byMonthDay.length > 0) {
    const parts = parseCivilDate(civilDate);
    if (!parts) return false;
    if (rrule.byMonth.length > 0 && !rrule.byMonth.includes(parts.month)) {
      return false;
    }
    if (rrule.byMonthDay.length > 0) {
      const daysCount = daysInCivilMonth(parts.year, parts.month);
      const matched = rrule.byMonthDay.some((md) => {
        const target = md > 0 ? md : daysCount + 1 + md;
        return target === parts.day;
      });
      if (!matched) return false;
    }
  }
  return true;
}

function expandRRuleDates(
  masterStart: ParsedIcalDateTime,
  rrule: ParsedRRule,
  searchStartDate: string,
  searchEndDate: string,
  viewerZone: string,
): ParsedIcalDateTime[] {
  const startDate = masterStart.wall.slice(0, 10);
  const startParts = parseCivilDate(startDate);
  if (!startParts) {
    return [];
  }

  // For UTC `UNTIL`, pad the iteration bound by +2 days so time zones up to UTC+14
  // (e.g. Asia/Tokyo) evaluate the exact `untilInstantMs` comparison without clipping early.
  let effectiveEndDate = searchEndDate;
  if (rrule.untilDate && rrule.untilDate < effectiveEndDate) {
    effectiveEndDate = rrule.untilDate;
  } else if (rrule.untilUtcDate) {
    const paddedUntilDate = addCivilDays(rrule.untilUtcDate, 2);
    if (paddedUntilDate && paddedUntilDate < effectiveEndDate) {
      effectiveEndDate = paddedUntilDate;
    }
  }

  if (startDate > effectiveEndDate) {
    return [];
  }

  const results: ParsedIcalDateTime[] = [];
  let producedTotal = 0;

  const tryEmit = (civilDate: string): 'continue' | 'stop' => {
    if (civilDate < startDate) {
      return 'continue';
    }
    if (rrule.untilDate && civilDate > rrule.untilDate) {
      return 'stop';
    }
    const occ = buildOccurrenceDateFromCivilDate(civilDate, masterStart);
    if (!occ) {
      return 'continue';
    }
    if (rrule.untilInstantMs !== null) {
      const occMs = resolveDateTimeInstantMs(occ, viewerZone);
      if (Number.isFinite(occMs) && occMs > rrule.untilInstantMs) {
        return 'stop';
      }
    }
    producedTotal += 1;
    if (civilDate >= searchStartDate && civilDate <= effectiveEndDate) {
      results.push(occ);
    }
    if (rrule.count !== null && producedTotal >= rrule.count) {
      return 'stop';
    }
    if (civilDate > effectiveEndDate) {
      return 'stop';
    }
    return 'continue';
  };

  if (rrule.freq === 'DAILY') {
    const allowedDays =
      rrule.byDay.length > 0 ? new Set(rrule.byDay.map((d) => d.weekday)) : null;
    let cursor = startDate;
    if (rrule.count === null && cursor < searchStartDate) {
      const gap = diffCivilDays(cursor, searchStartDate);
      if (gap !== null && gap > rrule.interval) {
        const steps = Math.floor((gap - 1) / rrule.interval);
        cursor = addCivilDays(cursor, steps * rrule.interval);
      }
    }
    for (let i = 0; i < MAX_RECURRENCE_ITERATIONS && cursor && cursor <= effectiveEndDate; i++) {
      const dow = weekdayOfCivilDate(cursor);
      if ((!allowedDays || allowedDays.has(dow)) && matchesDateConstraints(cursor, rrule)) {
        if (tryEmit(cursor) === 'stop') break;
      }
      cursor = addCivilDays(cursor, rrule.interval);
    }
    return results;
  }

  if (rrule.freq === 'WEEKLY') {
    const startDow = weekdayOfCivilDate(startDate);
    const targetDays =
      rrule.byDay.length > 0
        ? [...new Set(rrule.byDay.map((d) => d.weekday))]
        : startDow >= 0
          ? [startDow]
          : [];
    targetDays.sort((a, b) => ((a - rrule.wkst + 7) % 7) - ((b - rrule.wkst + 7) % 7));

    const offsetFromWkst = (startDow - rrule.wkst + 7) % 7;
    let weekOrigin = addCivilDays(startDate, -offsetFromWkst);

    if (rrule.count === null && weekOrigin < searchStartDate) {
      const gap = diffCivilDays(weekOrigin, searchStartDate);
      const stride = rrule.interval * 7;
      if (gap !== null && gap > stride) {
        const jumps = Math.floor((gap - 7) / stride);
        if (jumps > 0) {
          weekOrigin = addCivilDays(weekOrigin, jumps * stride);
        }
      }
    }

    for (
      let i = 0;
      i < MAX_RECURRENCE_ITERATIONS && weekOrigin && weekOrigin <= effectiveEndDate;
      i++
    ) {
      let stopped = false;
      for (const dow of targetDays) {
        const offset = (dow - rrule.wkst + 7) % 7;
        const candidate = addCivilDays(weekOrigin, offset);
        if (!candidate || candidate < startDate) continue;
        if (!matchesDateConstraints(candidate, rrule)) continue;
        if (tryEmit(candidate) === 'stop') {
          stopped = true;
          break;
        }
      }
      if (stopped) break;
      weekOrigin = addCivilDays(weekOrigin, rrule.interval * 7);
    }
    return results;
  }

  if (rrule.freq === 'MONTHLY') {
    let year = startParts.year;
    let month = startParts.month;

    if (rrule.count === null && startDate < searchStartDate) {
      const searchParts = parseCivilDate(searchStartDate);
      if (searchParts) {
        const diffMonths = (searchParts.year - year) * 12 + (searchParts.month - month);
        if (diffMonths > rrule.interval) {
          const jumps = Math.floor((diffMonths - 1) / rrule.interval);
          const totalMonths = year * 12 + (month - 1) + jumps * rrule.interval;
          year = Math.floor(totalMonths / 12);
          month = (totalMonths % 12) + 1;
        }
      }
    }

    for (let i = 0; i < MAX_RECURRENCE_ITERATIONS; i++) {
      const monthFirst = formatCivilDateKey(year, month, 1);
      if (monthFirst > effectiveEndDate) break;
      if (rrule.byMonth.length === 0 || rrule.byMonth.includes(month)) {
        const dates = generateMonthlyDates(year, month, startParts.day, rrule);
        let stopped = false;
        for (const d of dates) {
          if (tryEmit(d) === 'stop') {
            stopped = true;
            break;
          }
        }
        if (stopped) break;
      }
      const nextTotal = year * 12 + (month - 1) + rrule.interval;
      year = Math.floor(nextTotal / 12);
      month = (nextTotal % 12) + 1;
    }
    return results;
  }

  // YEARLY
  let year = startParts.year;
  if (rrule.count === null && startDate < searchStartDate) {
    const searchParts = parseCivilDate(searchStartDate);
    if (searchParts && searchParts.year - year > rrule.interval) {
      const jumps = Math.floor((searchParts.year - year - 1) / rrule.interval);
      year += jumps * rrule.interval;
    }
  }
  const months =
    rrule.byMonth.length > 0
      ? [...new Set(rrule.byMonth)].sort((a, b) => a - b)
      : [startParts.month];

  for (let i = 0; i < MAX_RECURRENCE_ITERATIONS; i++) {
    const yearFirst = formatCivilDateKey(year, 1, 1);
    if (yearFirst > effectiveEndDate) break;
    let stopped = false;
    for (const m of months) {
      const dates = generateMonthlyDates(year, m, startParts.day, rrule);
      for (const d of dates) {
        if (tryEmit(d) === 'stop') {
          stopped = true;
          break;
        }
      }
      if (stopped) break;
    }
    if (stopped) break;
    year += rrule.interval;
  }

  return results;
}

function expandDocumentToOccurrences(
  doc: CalendarEventDocument,
  nowMs: number,
  windowEndMs: number,
  viewerZone: string,
): readonly ExpandedOccurrence[] {
  const parsedVEvents = doc.icalendar ? parseIcalVEvents(doc.icalendar) : [];
  const hasIcalAlarms = parsedVEvents.some((ev) => ev.alarms.length > 0);
  const fallbackAlarms: ParsedAlarmTrigger[] = (doc.alarm_offsets ?? [])
    .filter(
      (a): a is AlarmOffset =>
        a !== null &&
        typeof a === 'object' &&
        typeof a.minutes_before === 'number' &&
        Number.isFinite(a.minutes_before) &&
        a.minutes_before >= 0 &&
        a.minutes_before <= MAX_CALENDAR_ALARM_OFFSET_DAYS * 24 * 60,
    )
    .map((a) => ({
      days: 0,
      exactMs: -a.minutes_before * MINUTE_MS,
      relatedEnd: false,
    }));

  const allAlarms = hasIcalAlarms
    ? parsedVEvents.flatMap((ev) => ev.alarms)
    : fallbackAlarms;
  if (allAlarms.length === 0) {
    return [];
  }

  let minDeltaMs = 0;
  let maxDeltaMs = 0;
  for (const alarm of allAlarms) {
    const delta = alarm.days * DAY_MS + alarm.exactMs;
    minDeltaMs = Math.min(minDeltaMs, delta);
    maxDeltaMs = Math.max(maxDeltaMs, delta);
  }
  const searchStartDate = addCivilDays(
    instantToWallClock(nowMs - maxDeltaMs, viewerZone).slice(0, 10),
    -3,
  );
  const searchEndDate = addCivilDays(
    instantToWallClock(windowEndMs - minDeltaMs, viewerZone).slice(0, 10),
    3,
  );

  // Path A: Canonical iCalendar expansion (supports RRULE, EXDATE, RDATE, RECURRENCE-ID exceptions, and all VALARMs).
  if (parsedVEvents.length > 0) {
    const master = parsedVEvents.find((ev) => ev.recurrenceId === null) ?? null;
    const exceptions = parsedVEvents.filter((ev) => ev.recurrenceId !== null);

    const exceptionByKey = new Map<string, ParsedVEvent>();
    for (const exc of exceptions) {
      if (exc.recurrenceId) {
        exceptionByKey.set(formatRecurrenceKey(exc.recurrenceId), exc);
      }
    }

    const emittedKeys = new Set<string>();
    const occurrences: ExpandedOccurrence[] = [];

    if (master && master.start && master.status !== 'CANCELLED') {
      const masterAlarms = hasIcalAlarms ? master.alarms : fallbackAlarms;
      const masterSummary = master.summary || optionalTrimmedString(doc.summary) || 'Untitled event';
      const exdateKeys = new Set(master.exdates.map(formatRecurrenceKey));

      const isSeries = Boolean(master.rrule || master.rdates.length > 0 || exceptions.length > 0);
      const startCandidates: ParsedIcalDateTime[] = [];

      if (master.rrule) {
        if (master.rrule.kind === 'ok') {
          startCandidates.push(
            ...expandRRuleDates(
              master.start,
              master.rrule.rule,
              searchStartDate,
              searchEndDate,
              viewerZone,
            ),
          );
        }
        // When master.rrule.kind === 'unsupported', skip master rule expansion rather
        // than firing wrong alerts on unsupported RFC 5545 constructs (e.g. BYSETPOS).
      } else {
        startCandidates.push(master.start);
      }
      for (const rdate of master.rdates) {
        startCandidates.push(rdate);
      }

      const seenMasterKeys = new Set<string>();
      for (const occStart of startCandidates) {
        const key = formatRecurrenceKey(occStart);
        if (seenMasterKeys.has(key) || exdateKeys.has(key)) {
          continue;
        }
        seenMasterKeys.add(key);

        const exception = exceptionByKey.get(key);
        if (exception) {
          emittedKeys.add(key);
          if (exception.status === 'CANCELLED' || !exception.start) {
            continue;
          }
          const excAlarms =
            exception.alarms.length > 0
              ? exception.alarms
              : hasIcalAlarms
                ? []
                : fallbackAlarms;
          if (excAlarms.length === 0) continue;
          const excEnd =
            exception.end ??
            computeOccurrenceEnd(
              exception.start,
              exception.start,
              null,
              exception.duration ?? master.duration,
              viewerZone,
            );
          occurrences.push({
            start: exception.start,
            end: excEnd,
            summary: exception.summary || masterSummary,
            recurrenceId: key,
            alarms: excAlarms,
          });
          continue;
        }

        if (masterAlarms.length === 0) {
          continue;
        }
        const occEnd = computeOccurrenceEnd(
          occStart,
          master.start,
          master.end,
          master.duration,
          viewerZone,
        );
        occurrences.push({
          start: occStart,
          end: occEnd,
          summary: masterSummary,
          recurrenceId: isSeries ? key : '',
          alarms: masterAlarms,
        });
      }
    }

    // Also include moved exceptions whose original RECURRENCE-ID was outside the
    // master search window, if their moved DTSTART brings them into the window.
    for (const exc of exceptions) {
      if (!exc.recurrenceId || !exc.start || exc.status === 'CANCELLED') {
        continue;
      }
      const key = formatRecurrenceKey(exc.recurrenceId);
      if (emittedKeys.has(key)) {
        continue;
      }
      const excAlarms =
        exc.alarms.length > 0
          ? exc.alarms
          : hasIcalAlarms
            ? []
            : fallbackAlarms;
      if (excAlarms.length === 0) {
        continue;
      }
      const excEnd =
        exc.end ??
        computeOccurrenceEnd(
          exc.start,
          exc.start,
          null,
          exc.duration ?? master?.duration ?? null,
          viewerZone,
        );
      occurrences.push({
        start: exc.start,
        end: excEnd,
        summary:
          exc.summary || master?.summary || optionalTrimmedString(doc.summary) || 'Untitled event',
        recurrenceId: key,
        alarms: excAlarms,
      });
    }

    return occurrences;
  }

  // Path B: Fallback when `icalendar` is omitted/empty, using structured document fields.
  if (fallbackAlarms.length === 0) {
    return [];
  }
  const tzParams = doc.timezone ? new Map([['TZID', doc.timezone]]) : undefined;
  const docStart =
    parseIcalDateTimeValue(doc.wall_start || doc.start, tzParams) ??
    parseIcalDateTimeValue(doc.start);
  if (!docStart) {
    return [];
  }
  const docEnd =
    (doc.wall_end ? parseIcalDateTimeValue(doc.wall_end, tzParams) : null) ??
    (doc.end ? parseIcalDateTimeValue(doc.end, tzParams) : null);

  const parsedRule = doc.recurrence
    ? recurrenceRuleToParsedRRule(doc.recurrence, docStart.wall.slice(0, 10))
    : null;
  const starts = parsedRule
    ? expandRRuleDates(docStart, parsedRule, searchStartDate, searchEndDate, viewerZone)
    : [docStart];

  const summary = optionalTrimmedString(doc.summary) || 'Untitled event';
  return starts.map((occStart) => ({
    start: occStart,
    end: computeOccurrenceEnd(occStart, docStart, docEnd, null, viewerZone),
    summary,
    recurrenceId:
      parsedRule || doc.recurring
        ? doc.recurrence_id && !parsedRule
          ? doc.recurrence_id
          : formatRecurrenceKey(occStart)
        : '',
    alarms: fallbackAlarms,
  }));
}

/* -------------------------------------------------------------------------- */
/* Cache Extraction & Dismissal Matching                                      */
/* -------------------------------------------------------------------------- */

function isRelevantCachedQueryKey(queryKey: QueryKey): boolean {
  if (!Array.isArray(queryKey) || queryKey.length === 0) {
    return false;
  }
  const [root, scope] = queryKey as readonly unknown[];
  if (root === 'me' && scope === 'preferences') return true;
  if (root === 'calendar') {
    return (
      scope === 'event' ||
      scope === 'calendars' ||
      scope === 'trash' ||
      scope === 'occurrences'
    );
  }
  if (root === 'tasks') {
    return (
      scope === 'list' ||
      scope === 'detail' ||
      scope === 'calendar' ||
      scope === 'paged' ||
      scope === 'linked'
    );
  }
  if (root === 'mail' && scope === 'follow-ups') {
    return queryKey[2] !== 'counts';
  }
  if (root === 'notifications') return true;
  return false;
}

function isReactiveQueryCacheKey(queryKey: QueryKey): boolean {
  if (!Array.isArray(queryKey) || queryKey.length === 0) {
    return false;
  }
  const [root, scope] = queryKey as readonly unknown[];
  if (root === 'me' && scope === 'preferences') return true;
  if (root === 'calendar') {
    // Deliberately exclude `occurrences` scroll pages, `attendee-photos`, `birthdays`, etc.
    return scope === 'event' || scope === 'calendars' || scope === 'trash';
  }
  if (root === 'tasks') {
    return scope === 'list' || scope === 'detail' || scope === 'paged';
  }
  if (root === 'mail' && scope === 'follow-ups') {
    return queryKey[2] !== 'counts';
  }
  if (root === 'notifications') return true;
  return false;
}

function extractPreferences(
  entries: readonly CachedQueryEntry[],
  getDeviceTimeZone: () => string,
): { readonly found: boolean; readonly prefs: NormalizedCategorySwitches } {
  let raw: Partial<ServerPreferences> | null = null;
  let bestUpdatedAt = -1;

  for (const entry of entries) {
    if (
      Array.isArray(entry.queryKey) &&
      entry.queryKey[0] === 'me' &&
      entry.queryKey[1] === 'preferences' &&
      isObjectRecord(entry.data) &&
      entry.dataUpdatedAt >= bestUpdatedAt
    ) {
      raw = entry.data as Partial<ServerPreferences>;
      bestUpdatedAt = entry.dataUpdatedAt;
    }
  }

  const calendarTimezone = normalizeTimeZone(
    optionalTrimmedString(raw?.calendar_timezone),
    getDeviceTimeZone(),
  );
  const rawTaskTime = optionalTrimmedString(raw?.tasks_date_reminder_time);
  const tasksDateReminderTime = /^([01]\d|2[0-3]):[0-5]\d$/.test(rawTaskTime)
    ? rawTaskTime
    : DEFAULT_TASKS_DATE_REMINDER_TIME;

  return {
    found: raw !== null,
    prefs: {
      mail: raw?.mail_desktop_notifications === true,
      mailFollowup: raw?.mail_followup_desktop_notifications === true,
      calendar: raw?.calendar_desktop_notifications === true,
      tasks: raw?.tasks_desktop_notifications === true,
      calendarTimezone,
      tasksDateReminderTime,
      mailConversationGrouping: raw?.mail_conversation_grouping !== false,
    },
  };
}

interface ParsedDismissal {
  readonly itemId: string;
  readonly revision: string;
  readonly notificationTag: string;
  readonly dismissedAtMs: number;
}

interface DismissalIndex {
  readonly byTag: ReadonlyMap<string, readonly ParsedDismissal[]>;
  readonly byItemId: ReadonlyMap<string, readonly ParsedDismissal[]>;
}

function extractDismissals(entries: readonly CachedQueryEntry[]): DismissalIndex {
  const byTag = new Map<string, ParsedDismissal[]>();
  const byItemId = new Map<string, ParsedDismissal[]>();

  const recordDismissal = (raw: unknown) => {
    if (!isObjectRecord(raw)) return;
    const d = raw as NotificationDismissalLike;
    const itemId = optionalTrimmedString(d.item_id);
    const revision = optionalTrimmedString(d.revision);
    const notificationTag = optionalTrimmedString(d.notification_tag);
    if (!itemId && !notificationTag) return;

    const rawTs = optionalTrimmedString(d.dismissed_at);
    const parsedTs = rawTs ? Date.parse(rawTs) : Number.NaN;
    const dismissedAtMs = Number.isFinite(parsedTs) ? parsedTs : 0;

    const entry: ParsedDismissal = { itemId, revision, notificationTag, dismissedAtMs };
    if (notificationTag) {
      const list = byTag.get(notificationTag) ?? [];
      list.push(entry);
      byTag.set(notificationTag, list);
    }
    if (itemId) {
      const list = byItemId.get(itemId) ?? [];
      list.push(entry);
      byItemId.set(itemId, list);
    }
  };

  for (const entry of entries) {
    if (!Array.isArray(entry.queryKey) || entry.queryKey[0] !== 'notifications') {
      continue;
    }
    if (Array.isArray(entry.data)) {
      for (const item of entry.data) recordDismissal(item);
    } else if (isObjectRecord(entry.data) && Array.isArray(entry.data.items)) {
      for (const item of entry.data.items) recordDismissal(item);
    }
  }

  return { byTag, byItemId };
}

function isCalendarAlarmDismissed(
  dismissals: DismissalIndex,
  eventId: string,
  recurrenceId: string,
  triggerAtMs: number,
  tag: string,
): boolean {
  const triggerStr = String(triggerAtMs);
  const isoNoMs = formatUtcIsoWithoutMillis(triggerAtMs);
  const isoWithMs = new Date(triggerAtMs).toISOString();

  // 1. Exact Web calendar dismissal key: `calendar:["<event_id>","<recurrence_id>","<due_at>"]`
  const exactItemIds = [
    `calendar:${JSON.stringify([eventId, recurrenceId, isoNoMs])}`,
    `calendar:${JSON.stringify([eventId, recurrenceId, isoWithMs])}`,
  ];
  for (const itemId of exactItemIds) {
    const matches = dismissals.byItemId.get(itemId);
    if (matches?.some((d) => !d.revision || d.revision === triggerStr)) {
      return true;
    }
  }

  // 2. Notification-tag dismissal:
  //    - For recurring occurrences (`recurrenceId` non-empty), match ONLY the occurrence-specific
  //      tag `outpost-calendar-<eventId>-<recurrenceId>` so dismissing one occurrence NEVER
  //      silences future occurrences of the series.
  //    - For single events (`recurrenceId === ''`), match `outpost-calendar-<eventId>` only if
  //      the dismissal revision matches this trigger time OR has no numeric trigger revision.
  const tagMatches = dismissals.byTag.get(tag);
  if (tagMatches && tagMatches.length > 0) {
    for (const d of tagMatches) {
      if (d.revision && /^\d{10,}$/.test(d.revision)) {
        if (d.revision === triggerStr) {
          return true;
        }
        continue;
      }
      if (recurrenceId !== '') {
        return true;
      }
      // Single event without a trigger-timestamp revision: dismissed if no newer reschedule.
      if (d.dismissedAtMs === 0 || triggerAtMs <= d.dismissedAtMs) {
        return true;
      }
    }
  }

  return false;
}

function isTaskReminderDismissed(
  dismissals: DismissalIndex,
  taskId: string,
  triggerAtMs: number,
  tag: string,
  updatedAtIso?: string | null,
): boolean {
  const triggerStr = String(triggerAtMs);
  const isoNoMs = formatUtcIsoWithoutMillis(triggerAtMs);
  const isoWithMs = new Date(triggerAtMs).toISOString();

  // 1. Exact Web task dismissal key: `task-reminder:["<task_id>","<due_at>"]` with `revision === String(dueMs)`
  const exactItemIds = [
    `task-reminder:${JSON.stringify([taskId, isoNoMs])}`,
    `task-reminder:${JSON.stringify([taskId, isoWithMs])}`,
  ];
  for (const itemId of exactItemIds) {
    const matches = dismissals.byItemId.get(itemId);
    if (matches?.some((d) => !d.revision || d.revision === triggerStr)) {
      return true;
    }
  }

  // 2. Tag-based dismissal (`outpost-task-<taskId>`): resurfaces when task is edited (`updated_at > dismissed_at`)
  //    or rescheduled to a different trigger time than the dismissed revision.
  const updatedMs = updatedAtIso ? Date.parse(updatedAtIso) : Number.NaN;
  const tagMatches = dismissals.byTag.get(tag);
  if (tagMatches) {
    for (const d of tagMatches) {
      if (d.revision && /^\d{10,}$/.test(d.revision)) {
        if (d.revision === triggerStr) {
          return true;
        }
        continue;
      }
      if (!Number.isFinite(updatedMs) || d.dismissedAtMs === 0 || d.dismissedAtMs >= updatedMs) {
        return true;
      }
    }
  }

  return false;
}

function isFollowUpDismissed(
  dismissals: DismissalIndex,
  followUpId: string,
  tag: string,
  updatedAtIso?: string | null,
): boolean {
  const updatedMs = updatedAtIso ? Date.parse(updatedAtIso) : Number.NaN;
  const matchesUpdated = (d: ParsedDismissal): boolean =>
    !Number.isFinite(updatedMs) || d.dismissedAtMs === 0 || d.dismissedAtMs >= updatedMs;

  if (dismissals.byTag.get(tag)?.some(matchesUpdated)) {
    return true;
  }
  for (const id of [`mail-followup:${followUpId}`, `mail_followup:${followUpId}`, `followup:${followUpId}`]) {
    if (dismissals.byItemId.get(id)?.some(matchesUpdated)) {
      return true;
    }
  }
  return false;
}

/* -------------------------------------------------------------------------- */
/* Candidate Builders (Calendar, Tasks, Mail Follow-ups)                      */
/* -------------------------------------------------------------------------- */

function collectCalendarCandidates(
  entries: readonly CachedQueryEntry[],
  prefs: NormalizedCategorySwitches,
  dismissals: DismissalIndex,
  bounds: AuthoritativeSyncBounds,
  nowMs: number,
  windowEndMs: number,
): LocalReminderCandidate[] {
  if (!prefs.calendar) {
    return [];
  }

  const syncedCalendarIds = new Set<string>();
  const trashedEventIds = new Set<string>();
  const declinedOccurrenceKeys = new Set<string>();
  const eventDocsById = new Map<
    string,
    { readonly doc: CalendarEventDocument; readonly updatedAt: number; readonly isMasterKey: boolean }
  >();

  for (const entry of entries) {
    const [root, scope, eventId, recId] = entry.queryKey as readonly unknown[];
    if (root !== 'calendar') continue;

    if (scope === 'calendars') {
      const list = Array.isArray(entry.data)
        ? entry.data
        : isObjectRecord(entry.data) && Array.isArray(entry.data.items)
          ? entry.data.items
          : [];
      for (const cal of list as readonly Partial<CalendarResource>[]) {
        if (cal?.id && optionalTrimmedString(cal.sync_connection_id)) {
          syncedCalendarIds.add(cal.id);
        }
      }
      continue;
    }

    if (scope === 'trash') {
      const list = Array.isArray(entry.data)
        ? entry.data
        : isObjectRecord(entry.data) && Array.isArray(entry.data.items)
          ? entry.data.items
          : [];
      for (const item of list as readonly Partial<CalendarTrashItemResource>[]) {
        if (item?.id) {
          trashedEventIds.add(item.id);
        }
      }
      continue;
    }

    if (scope === 'occurrences' && isObjectRecord(entry.data) && Array.isArray(entry.data.items)) {
      for (const occ of entry.data.items as readonly Partial<CalendarEventResource>[]) {
        if (occ?.id && occ.participation === 'declined') {
          declinedOccurrenceKeys.add(`${occ.id}::${optionalTrimmedString(occ.recurrence_id)}`);
        }
      }
      continue;
    }

    if (scope === 'event' && typeof eventId === 'string' && isObjectRecord(entry.data)) {
      const doc = entry.data as unknown as CalendarEventDocument;
      if (!doc.id) continue;
      const isMasterKey = recId === '' || recId === undefined || recId === null;
      const existing = eventDocsById.get(doc.id);
      if (
        !existing ||
        entry.dataUpdatedAt > existing.updatedAt ||
        (entry.dataUpdatedAt === existing.updatedAt && isMasterKey && !existing.isMasterKey)
      ) {
        eventDocsById.set(doc.id, { doc, updatedAt: entry.dataUpdatedAt, isMasterKey });
      }
    }
  }

  const candidates: LocalReminderCandidate[] = [];

  for (const { doc } of eventDocsById.values()) {
    if (trashedEventIds.has(doc.id) || bounds.deletedCalendarEventIds.has(doc.id)) continue;
    if (bounds.activeCalendarEventIds !== null && !bounds.activeCalendarEventIds.has(doc.id)) {
      continue;
    }
    if (doc.calendar_id && syncedCalendarIds.has(doc.calendar_id)) continue;
    if (doc.participation === 'declined' && !doc.recurrence_id) continue;

    const occurrences = expandDocumentToOccurrences(doc, nowMs, windowEndMs, prefs.calendarTimezone);
    for (const occ of occurrences) {
      if (
        declinedOccurrenceKeys.has(`${doc.id}::${occ.recurrenceId}`) ||
        declinedOccurrenceKeys.has(`${doc.id}::`)
      ) {
        continue;
      }

      const tag = occ.recurrenceId
        ? `outpost-calendar-${doc.id}-${occ.recurrenceId}`
        : `outpost-calendar-${doc.id}`;

      const seenTriggerTimes = new Set<number>();
      for (const alarm of occ.alarms) {
        const anchor = alarm.relatedEnd ? occ.end : occ.start;
        const triggerAtMs = computeAlarmTriggerMs(alarm, anchor, prefs.calendarTimezone);
        if (
          !Number.isFinite(triggerAtMs) ||
          triggerAtMs <= nowMs ||
          triggerAtMs > windowEndMs ||
          seenTriggerTimes.has(triggerAtMs)
        ) {
          continue;
        }
        seenTriggerTimes.add(triggerAtMs);

        if (isCalendarAlarmDismissed(dismissals, doc.id, occ.recurrenceId, triggerAtMs, tag)) {
          continue;
        }

        const occDate = occ.start.allDay
          ? occ.start.wall
          : occ.start.absolute
            ? instantToWallClock(occ.start.instantMs, prefs.calendarTimezone).slice(0, 10)
            : occ.start.wall.slice(0, 10);

        const urlParams = new URLSearchParams();
        if (occDate) {
          urlParams.set('date', occDate);
        }
        urlParams.set('view', 'agenda');
        urlParams.set('event', doc.id);
        if (occ.recurrenceId) {
          urlParams.set('occurrence', occ.recurrenceId);
        }
        const url = `/calendar?${urlParams.toString()}`;
        const title = occ.summary.trim() || 'Untitled event';
        const body = 'Calendar reminder';
        const occKey = occ.recurrenceId || 'single';
        const identifier = `${LOCAL_REMINDER_ID_PREFIX}calendar:${doc.id}:${occKey}:${triggerAtMs}`;
        const fingerprint = buildContentFingerprint({
          title,
          body,
          channelId: LOCAL_REMINDER_CHANNELS.calendar,
          url,
          targetKind: 'calendar_event',
          targetId: doc.id,
          occurrence: occ.recurrenceId,
        });

        candidates.push({
          identifier,
          triggerAtMs,
          title,
          body,
          channelId: LOCAL_REMINDER_CHANNELS.calendar,
          fingerprint,
          data: {
            kind: 'local_reminder',
            event_type: 'calendar_reminder',
            target_kind: 'calendar_event',
            target_id: doc.id,
            ...(occ.recurrenceId ? { occurrence: occ.recurrenceId } : {}),
            ...(occDate ? { date: occDate } : {}),
            url,
            outpost_tag: tag,
            localFingerprint: fingerprint,
          },
        });
      }
    }
  }

  return candidates;
}

function isTaskNewer(
  candidate: { readonly task: TaskResource; readonly updatedAt: number },
  existing: { readonly task: TaskResource; readonly updatedAt: number },
): boolean {
  const candVer = typeof candidate.task.version === 'number' ? candidate.task.version : -1;
  const existVer = typeof existing.task.version === 'number' ? existing.task.version : -1;
  if (candVer !== existVer) {
    return candVer > existVer;
  }
  const candIso = optionalTrimmedString(candidate.task.updated_at);
  const existIso = optionalTrimmedString(existing.task.updated_at);
  if (candIso && existIso && candIso !== existIso) {
    return candIso > existIso;
  }
  return candidate.updatedAt >= existing.updatedAt;
}

function evaluateTaskReminderDueMs(
  task: TaskResource,
  zone: string,
  defaultDateReminderTime: string,
): number {
  const dueDate = optionalTrimmedString(task.due_date);
  const reminder = task.reminder;
  if (!dueDate || !isValidCivilDate(dueDate) || !reminder || reminder.kind === 'none') {
    return Number.NaN;
  }

  const dueTime = optionalTrimmedString(task.due_time);
  const normalizedDueTime = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/.test(dueTime)
    ? dueTime.length === 5
      ? `${dueTime}:00`
      : dueTime
    : '';

  switch (reminder.kind) {
    case 'at_time': {
      if (!normalizedDueTime) return Number.NaN;
      return wallClockToInstant(`${dueDate}T${normalizedDueTime}`, zone);
    }
    case 'minutes_before': {
      if (
        !normalizedDueTime ||
        typeof reminder.offset_minutes !== 'number' ||
        !Number.isFinite(reminder.offset_minutes) ||
        reminder.offset_minutes <= 0
      ) {
        return Number.NaN;
      }
      const dueMs = wallClockToInstant(`${dueDate}T${normalizedDueTime}`, zone);
      return Number.isFinite(dueMs) ? dueMs - reminder.offset_minutes * MINUTE_MS : Number.NaN;
    }
    case 'days_before': {
      if (!normalizedDueTime) return Number.NaN;
      const offsetMins =
        typeof reminder.offset_minutes === 'number' && reminder.offset_minutes > 0
          ? reminder.offset_minutes
          : 1440;
      const days = Math.max(1, Math.floor(offsetMins / 1440));
      const targetDate = addCivilDays(dueDate, -days);
      if (!targetDate) return Number.NaN;
      return wallClockToInstant(`${targetDate}T${normalizedDueTime}`, zone);
    }
    case 'on_day':
    case 'day_before': {
      const candidateClock = optionalTrimmedString(reminder.time);
      const rawClock = /^([01]\d|2[0-3]):[0-5]\d$/.test(candidateClock)
        ? candidateClock
        : defaultDateReminderTime || DEFAULT_TASKS_DATE_REMINDER_TIME;
      const clock = rawClock.length === 5 ? `${rawClock}:00` : rawClock;
      const targetDate = reminder.kind === 'day_before' ? addCivilDays(dueDate, -1) : dueDate;
      if (!targetDate) return Number.NaN;
      return wallClockToInstant(`${targetDate}T${clock}`, zone);
    }
    default:
      return Number.NaN;
  }
}

function isTaskEffectivelyOpen(
  task: TaskResource,
  tasksById: ReadonlyMap<string, TaskResource>,
  todayInZone: string,
): boolean {
  if (task.archived_at || task.deleted_at) {
    return false;
  }
  if (!task.completed_at) {
    return true;
  }
  if (task.return_date && task.return_date <= todayInZone) {
    return true;
  }
  if (task.parent_id) {
    const parent = tasksById.get(task.parent_id);
    if (
      parent &&
      !parent.archived_at &&
      !parent.deleted_at &&
      parent.completed_at &&
      parent.return_date &&
      parent.return_date <= todayInZone
    ) {
      return true;
    }
  }
  return false;
}

function collectTaskCandidates(
  entries: readonly CachedQueryEntry[],
  prefs: NormalizedCategorySwitches,
  dismissals: DismissalIndex,
  bounds: AuthoritativeSyncBounds,
  nowMs: number,
  windowEndMs: number,
): LocalReminderCandidate[] {
  if (!prefs.tasks) {
    return [];
  }

  const latestById = new Map<string, { readonly task: TaskResource; readonly updatedAt: number }>();

  const ingestTask = (raw: unknown, updatedAt: number) => {
    if (!isObjectRecord(raw) || typeof raw.id !== 'string' || !raw.id) {
      return;
    }
    const task = raw as unknown as TaskResource;
    const candidate = { task, updatedAt };
    const existing = latestById.get(task.id);
    if (!existing || isTaskNewer(candidate, existing)) {
      latestById.set(task.id, candidate);
    }
    if (Array.isArray(task.subtasks)) {
      for (const sub of task.subtasks) {
        ingestTask(sub, updatedAt);
      }
    }
  };

  for (const entry of entries) {
    const [root, scope] = entry.queryKey as readonly unknown[];
    if (root !== 'tasks') continue;
    if (
      scope === 'counts' ||
      scope === 'stages' ||
      scope === 'tags' ||
      scope === 'quick-add-contacts'
    ) {
      continue;
    }

    if (Array.isArray(entry.data)) {
      for (const item of entry.data) ingestTask(item, entry.dataUpdatedAt);
    } else if (isObjectRecord(entry.data)) {
      if (Array.isArray(entry.data.pages)) {
        for (const page of entry.data.pages) {
          if (isObjectRecord(page) && Array.isArray(page.items)) {
            for (const item of page.items) ingestTask(item, entry.dataUpdatedAt);
          }
        }
      } else if (Array.isArray(entry.data.items)) {
        for (const item of entry.data.items) ingestTask(item, entry.dataUpdatedAt);
      } else if (typeof entry.data.id === 'string') {
        ingestTask(entry.data, entry.dataUpdatedAt);
      }
    }
  }

  const tasksById = new Map<string, TaskResource>();
  for (const [id, entry] of latestById.entries()) {
    tasksById.set(id, entry.task);
  }

  const todayInZone = instantToWallClock(nowMs, prefs.calendarTimezone).slice(0, 10);
  const candidates: LocalReminderCandidate[] = [];

  for (const task of tasksById.values()) {
    if (bounds.deletedTaskIds.has(task.id)) continue;
    if (bounds.activeTaskIds !== null && !bounds.activeTaskIds.has(task.id)) {
      continue;
    }
    if (!isTaskEffectivelyOpen(task, tasksById, todayInZone)) {
      continue;
    }
    const triggerAtMs = evaluateTaskReminderDueMs(
      task,
      prefs.calendarTimezone,
      prefs.tasksDateReminderTime,
    );
    if (!Number.isFinite(triggerAtMs) || triggerAtMs <= nowMs || triggerAtMs > windowEndMs) {
      continue;
    }

    const tag = `outpost-task-${task.id}`;
    if (isTaskReminderDismissed(dismissals, task.id, triggerAtMs, tag, task.updated_at)) {
      continue;
    }

    const title = optionalTrimmedString(task.title) || 'Untitled task';
    const body = 'Task reminder';
    const refOrId = optionalTrimmedString(task.ref) || task.id;
    const url = `/tasks/${encodeURIComponent(refOrId)}`;
    const identifier = `${LOCAL_REMINDER_ID_PREFIX}task:${task.id}:${triggerAtMs}`;
    const fingerprint = buildContentFingerprint({
      title,
      body,
      channelId: LOCAL_REMINDER_CHANNELS.tasks,
      url,
      targetKind: 'task',
      targetId: task.id,
    });

    candidates.push({
      identifier,
      triggerAtMs,
      title,
      body,
      channelId: LOCAL_REMINDER_CHANNELS.tasks,
      fingerprint,
      data: {
        kind: 'local_reminder',
        event_type: 'task_reminder',
        target_kind: 'task',
        target_id: task.id,
        url,
        outpost_tag: tag,
        localFingerprint: fingerprint,
      },
    });
  }

  return candidates;
}

function collectMailFollowUpCandidates(
  entries: readonly CachedQueryEntry[],
  prefs: NormalizedCategorySwitches,
  dismissals: DismissalIndex,
  nowMs: number,
  windowEndMs: number,
): LocalReminderCandidate[] {
  if (!prefs.mailFollowup) {
    return [];
  }

  const latestById = new Map<
    string,
    { readonly item: MailFollowUpResource; readonly updatedAt: number }
  >();

  const ingest = (raw: unknown, updatedAt: number) => {
    if (!isObjectRecord(raw) || typeof raw.id !== 'string' || !raw.id) {
      return;
    }
    const item = raw as unknown as MailFollowUpResource;
    const existing = latestById.get(item.id);
    if (!existing) {
      latestById.set(item.id, { item, updatedAt });
      return;
    }
    const candIso = optionalTrimmedString(item.updated_at);
    const existIso = optionalTrimmedString(existing.item.updated_at);
    if (
      (candIso && existIso && candIso > existIso) ||
      (candIso === existIso && updatedAt >= existing.updatedAt)
    ) {
      latestById.set(item.id, { item, updatedAt });
    }
  };

  for (const entry of entries) {
    const [root, scope, sub] = entry.queryKey as readonly unknown[];
    if (root !== 'mail' || scope !== 'follow-ups' || sub === 'counts') {
      continue;
    }
    if (Array.isArray(entry.data)) {
      for (const item of entry.data) ingest(item, entry.dataUpdatedAt);
    } else if (isObjectRecord(entry.data)) {
      const resp = entry.data as Partial<MailFollowUpListResponse>;
      if (Array.isArray(resp.waiting)) {
        for (const item of resp.waiting) ingest(item, entry.dataUpdatedAt);
      }
      if (Array.isArray(resp.due)) {
        for (const item of resp.due) ingest(item, entry.dataUpdatedAt);
      }
      if (typeof (entry.data as Partial<MailFollowUpResource>).id === 'string') {
        ingest(entry.data, entry.dataUpdatedAt);
      }
    }
  }

  const candidates: LocalReminderCandidate[] = [];

  for (const { item } of latestById.values()) {
    if (item.status !== 'pending' && item.status !== 'due') {
      continue;
    }
    const triggerAtMs = Date.parse(optionalTrimmedString(item.remind_at));
    if (!Number.isFinite(triggerAtMs) || triggerAtMs <= nowMs || triggerAtMs > windowEndMs) {
      continue;
    }

    const tag = `outpost-mail-followup-${item.id}`;
    if (isFollowUpDismissed(dismissals, item.id, tag, item.updated_at)) {
      continue;
    }

    let targetKind: 'mail_thread' | 'mail_message' | 'mail_followup' = 'mail_followup';
    let targetId = '';
    const threadId = optionalTrimmedString(item.thread_id);
    const sentMessageId = optionalTrimmedString(item.sent_message_id);

    if (prefs.mailConversationGrouping && threadId) {
      targetKind = 'mail_thread';
      targetId = threadId;
    } else if (sentMessageId) {
      targetKind = 'mail_message';
      targetId = sentMessageId;
    } else if (threadId) {
      targetKind = 'mail_thread';
      targetId = threadId;
    }

    const url = targetId
      ? `/mail?view=follow_ups&message=${encodeURIComponent(targetId)}`
      : '/mail?view=follow_ups';
    if (!targetId) {
      targetId = item.id;
    }

    const subject = optionalTrimmedString(item.subject);
    const title = subject ? `Follow up: ${subject}` : 'Follow-up reminder';
    const snippet = truncatePreview(optionalTrimmedString(item.snippet), MAX_FOLLOWUP_SNIPPET_CHARS);
    const recipients = formatFollowUpRecipients(item.to);
    const body = snippet || (recipients ? `No reply from ${recipients}` : 'No reply yet');

    const identifier = `${LOCAL_REMINDER_ID_PREFIX}followup:${item.id}:${triggerAtMs}`;
    const fingerprint = buildContentFingerprint({
      title,
      body,
      channelId: LOCAL_REMINDER_CHANNELS.mailFollowup,
      url,
      targetKind,
      targetId,
    });

    candidates.push({
      identifier,
      triggerAtMs,
      title,
      body,
      channelId: LOCAL_REMINDER_CHANNELS.mailFollowup,
      fingerprint,
      data: {
        kind: 'local_reminder',
        event_type: 'mail_followup',
        target_kind: targetKind,
        target_id: targetId,
        url,
        outpost_tag: tag,
        localFingerprint: fingerprint,
      },
    });
  }

  return candidates;
}

/* -------------------------------------------------------------------------- */
/* Non-Mail-Polling Reminder Cache Synchronization                            */
/* -------------------------------------------------------------------------- */

function buildOccurrenceDateChunks(
  start: string,
  end: string,
): readonly { readonly start: string; readonly end: string }[] {
  if (!isValidCivilDate(start) || !isValidCivilDate(end) || start >= end) {
    return [];
  }
  const chunks: { readonly start: string; readonly end: string }[] = [];
  let cursor = start;
  while (cursor < end) {
    const candidateEnd = addCivilDays(cursor, MAX_OCCURRENCE_CHUNK_DAYS);
    const chunkEnd = candidateEnd && candidateEnd < end ? candidateEnd : end;
    chunks.push({ start: cursor, end: chunkEnd });
    if (chunkEnd === end) break;
    cursor = chunkEnd;
  }
  return chunks;
}

async function fetchUpcomingCalendarOccurrences(
  apiClient: OutpostApiClient,
  start: string,
  end: string,
  timezone: string,
  signal?: AbortSignal,
): Promise<readonly CalendarEventResource[] | null> {
  const chunks = buildOccurrenceDateChunks(start, end);
  if (chunks.length === 0) return [];
  const items: CalendarEventResource[] = [];
  const seen = new Set<string>();

  for (const chunk of chunks) {
    let after: string | undefined;
    do {
      if (signal?.aborted) return null;
      const res = await apiClient.GET('/api/v1/calendar/occurrences', {
        signal,
        params: {
          query: {
            start: chunk.start,
            end: chunk.end,
            timezone,
            ...(after ? { after } : {}),
          },
        },
      });
      if (!res.response?.ok || !res.data) {
        return null;
      }
      for (const item of res.data.items ?? []) {
        const key = `${item.id}::${item.recurrence_id ?? ''}::${item.start}`;
        if (!seen.has(key)) {
          seen.add(key);
          items.push(item);
        }
      }
      after = res.data.next_cursor ?? undefined;
    } while (after);
  }
  return items;
}

async function fetchAllBoardTasks(
  apiClient: OutpostApiClient,
  timezone: string,
  signal?: AbortSignal,
): Promise<readonly TaskResource[] | null> {
  const items: TaskResource[] = [];
  const seen = new Set<string>();
  let after: string | undefined;

  for (;;) {
    if (signal?.aborted) return null;
    const res = await apiClient.GET('/api/v1/tasks', {
      signal,
      params: {
        query: {
          view: 'board',
          timezone,
          limit: TASKS_PAGE_LIMIT,
          ...(after ? { after } : {}),
        },
      },
    });
    if (!res.response?.ok || !res.data) {
      return null;
    }
    for (const item of res.data.items ?? []) {
      if (!seen.has(item.id)) {
        seen.add(item.id);
        items.push(item);
      }
    }
    if (!res.data.has_more || !res.data.next_cursor) {
      break;
    }
    after = res.data.next_cursor;
  }

  return items;
}

/* -------------------------------------------------------------------------- */
/* Local Reminders Controller                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Creates the Wave 4 mobile local-reminders controller (#1183):
 * - Runs local reminder scheduling ONLY when remote push is NOT actively covering
 *   this device (`remotePushCoverage === 'inactive' && deviceEnabled && osNotificationsEnabled`).
 * - Syncs and reads upcoming Calendar (`VALARM` + recurrence expansion), Task,
 *   Mail Follow-up reminders, and cross-device dismissals while NEVER polling
 *   inbox mail (`/api/v1/mail/messages` or `/api/v1/mail/conversations`).
 * - Caps cleanly under iOS's 64-pending-notification ceiling, reserving headroom for
 *   Wave 1's `outpost-waiting-mail-send:` alerts.
 * - Prefixes every scheduled identifier with `outpost-local-reminder:` and cancels
 *   strictly by prefix — NEVER calling `cancelAllScheduledNotificationsAsync`.
 * - Immediately cancels all `outpost-local-reminder:` alerts the moment remote mobile
 *   push transitions to `'active'` so no reminder ever fires twice.
 */
export function createLocalRemindersController(
  context: LocalRemindersRuntimeContext,
  options: CreateLocalRemindersControllerOptions = {},
): LocalRemindersControllerHandle {
  const {
    queryClient,
    storage,
    getApiClient,
    pushManager,
    notificationsAdapter,
    reachability,
    subscribeSyncChanges,
  } = context;
  const clock = options.clock ?? createSystemSyncClock();
  const maxLocalReminders = Math.max(
    0,
    Math.min(
      IOS_MAX_PENDING_LOCAL_NOTIFICATIONS,
      Math.floor(options.maxLocalReminders ?? DEFAULT_MAX_LOCAL_REMINDERS),
    ),
  );
  const lookaheadDays = Math.max(
    1,
    Math.floor(options.lookaheadDays ?? DEFAULT_LOCAL_REMINDER_LOOKAHEAD_DAYS),
  );
  const getDeviceTimeZone = options.getDeviceTimeZone ?? defaultGetDeviceTimeZone;

  let disposed = false;
  let cancelEpoch = 0;
  let operationTail: Promise<void> = Promise.resolve();
  let inFlightRefresh: Promise<void> | null = null;
  let pendingFollowUpRefresh: LocalRemindersRefreshOptions | null = null;
  let followUpRefreshPromise: Promise<void> | null = null;
  let microtaskCoalesceQueued = false;
  let coalescedReason: LocalRemindersRefreshReason = 'sync';
  let hydratingCacheDepth = 0;

  // One-time persisted `cache.db` fallback cache (never re-reads the entire DB on every refresh)
  // plus `removedQueryHashes` so deleted/removed in-memory queries are never resurrected.
  let diskFallbackLoaded = false;
  const diskFallbackByHash = new Map<string, CachedQueryEntry>();
  const removedQueryHashes = new Set<string>();

  // Dirty flags & authoritative sync state for cross-device updates (H1/H2/M1).
  let dirtyPreferences = false;
  let dirtyCalendar = false;
  let dirtyTasks = false;
  let dirtyFollowUps = false;
  let dirtyDismissals = false;
  let syncedCalendarOnce = false;
  let syncedTasksOnce = false;
  let syncedFollowUpsOnce = false;
  let syncedDismissalsOnce = false;
  let activeCalendarEventIds: ReadonlySet<string> | null = null;
  let activeTaskIds: ReadonlySet<string> | null = null;
  const deletedCalendarEventIds = new Set<string>();
  const deletedTaskIds = new Set<string>();

  // Tracks scheduled `outpost-local-reminder:*` identifiers -> fingerprint in memory.
  const trackedFingerprints = new Map<string, string>();

  function setQueryDataSilently(queryKey: QueryKey, data: unknown): void {
    hydratingCacheDepth += 1;
    try {
      const hash = hashKey(queryKey);
      removedQueryHashes.delete(hash);
      queryClient.setQueryData(queryKey, data);
    } finally {
      hydratingCacheDepth -= 1;
    }
  }

  function removeQuerySilently(queryKey: QueryKey): void {
    hydratingCacheDepth += 1;
    try {
      const hash = hashKey(queryKey);
      removedQueryHashes.add(hash);
      diskFallbackByHash.delete(hash);
      queryClient.removeQueries({ queryKey, exact: true });
    } finally {
      hydratingCacheDepth -= 1;
    }
  }

  function enqueueOperation(task: () => Promise<void>): Promise<void> {
    const next = operationTail.then(task, task);
    operationTail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async function ensureDiskFallbackLoaded(): Promise<void> {
    if (diskFallbackLoaded) {
      return;
    }
    diskFallbackLoaded = true;
    const cacheStore = storage?.cache;
    if (!cacheStore || typeof cacheStore.listQuerySnapshots !== 'function') {
      return;
    }
    const snapshots: readonly QuerySnapshotRecord[] = await cacheStore
      .listQuerySnapshots()
      .catch(() => []);
    for (const snapshot of snapshots) {
      if (
        !Array.isArray(snapshot.queryKey) ||
        snapshot.data === undefined ||
        !isRelevantCachedQueryKey(snapshot.queryKey)
      ) {
        continue;
      }
      const queryHash = snapshot.queryHash || hashKey(snapshot.queryKey);
      if (removedQueryHashes.has(queryHash)) {
        continue;
      }
      diskFallbackByHash.set(queryHash, {
        queryHash,
        queryKey: snapshot.queryKey,
        data: snapshot.data,
        dataUpdatedAt: snapshot.dataUpdatedAt,
      });
    }
  }

  function readCombinedEntriesFromMemory(): readonly CachedQueryEntry[] {
    const byHash = new Map<string, CachedQueryEntry>();

    for (const rawQuery of queryClient.getQueryCache().getAll()) {
      const query = rawQuery as Query<unknown, Error, unknown, QueryKey>;
      if (
        query.state.status !== 'success' ||
        query.state.data === undefined ||
        !isRelevantCachedQueryKey(query.queryKey)
      ) {
        continue;
      }
      const queryHash = query.queryHash || hashKey(query.queryKey);
      byHash.set(queryHash, {
        queryHash,
        queryKey: query.queryKey,
        data: query.state.data,
        dataUpdatedAt: query.state.dataUpdatedAt,
      });
    }

    for (const [queryHash, entry] of diskFallbackByHash.entries()) {
      if (!byHash.has(queryHash) && !removedQueryHashes.has(queryHash)) {
        byHash.set(queryHash, entry);
      }
    }

    return [...byHash.values()];
  }

  function isOnlineForHydration(): boolean {
    const status = reachability.getState().status;
    if (status === 'offline') return false;
    if (reachability.getOsNetworkConnected() === false) return false;
    return true;
  }

  async function hydrateRemoteReminderCachesIfNeeded(
    reason: LocalRemindersRefreshReason,
    signal: AbortSignal | undefined,
    startEpoch: number,
  ): Promise<void> {
    if (disposed || signal?.aborted || startEpoch !== cancelEpoch) {
      return;
    }
    const apiClient = getApiClient();
    if (!apiClient || !isOnlineForHydration()) {
      return;
    }

    const isFullSyncTrigger =
      reason === 'launch' ||
      reason === 'foreground' ||
      reason === 'background_refresh' ||
      reason === 'push_state_change' ||
      reason === 'manual';

    // 1. Preferences: fetch if missing, dirty, or on foreground/background refresh.
    let entries = readCombinedEntriesFromMemory();
    let prefState = extractPreferences(entries, getDeviceTimeZone);
    if (!prefState.found || dirtyPreferences || reason === 'foreground' || reason === 'background_refresh') {
      try {
        const res = await apiClient.GET('/api/v1/me/preferences', { signal });
        if (disposed || signal?.aborted || startEpoch !== cancelEpoch) return;
        if (res.response?.ok && res.data) {
          setQueryDataSilently(['me', 'preferences'], res.data);
          dirtyPreferences = false;
          entries = readCombinedEntriesFromMemory();
          prefState = extractPreferences(entries, getDeviceTimeZone);
        }
      } catch {
        // Offline/transient error: fall back to cached preferences.
      }
    }

    const { prefs } = prefState;
    const anyReminderCategoryEnabled = prefs.calendar || prefs.tasks || prefs.mailFollowup;
    if (!anyReminderCategoryEnabled) {
      return;
    }

    const nowMs = clock.now();
    const todayInZone = instantToWallClock(nowMs, prefs.calendarTimezone).slice(0, 10);

    // 2. Calendar occurrences + missing/ETag-changed CalendarEventDocuments (for VALARMs & RRULEs).
    if (prefs.calendar && (dirtyCalendar || !syncedCalendarOnce || isFullSyncTrigger)) {
      try {
        // Keep Calendar metadata fresh so external synced calendars (`sync_connection_id`) are skipped.
        const hasCalendars = Boolean(queryClient.getQueryData(CALENDAR_QUERY_KEYS.calendars));
        let syncedCalIds = new Set<string>();
        if (!hasCalendars || dirtyCalendar) {
          const calRes = await apiClient.GET('/api/v1/calendars', { signal });
          if (disposed || signal?.aborted || startEpoch !== cancelEpoch) return;
          if (calRes.response?.ok && calRes.data) {
            const cals = calRes.data.items ?? [];
            setQueryDataSilently(CALENDAR_QUERY_KEYS.calendars, cals);
            for (const c of cals) {
              if (c.id && optionalTrimmedString(c.sync_connection_id)) {
                syncedCalIds.add(c.id);
              }
            }
          }
        } else {
          const cachedCals = queryClient.getQueryData<readonly CalendarResource[]>(
            CALENDAR_QUERY_KEYS.calendars,
          );
          for (const c of cachedCals ?? []) {
            if (c.id && optionalTrimmedString(c.sync_connection_id)) {
              syncedCalIds.add(c.id);
            }
          }
        }

        const rangeStart = addCivilDays(todayInZone, -1);
        const rangeEnd = addCivilDays(todayInZone, lookaheadDays + 2);
        const occurrences = await fetchUpcomingCalendarOccurrences(
          apiClient,
          rangeStart,
          rangeEnd,
          prefs.calendarTimezone,
          signal,
        );
        if (disposed || signal?.aborted || startEpoch !== cancelEpoch) return;

        if (occurrences !== null) {
          syncedCalendarOnce = true;
          dirtyCalendar = false;

          const upcomingEventIds = new Set<string>();
          const etagByEventId = new Map<string, string>();
          for (const occ of occurrences) {
            if (!occ.id || (occ.calendar_id && syncedCalIds.has(occ.calendar_id))) {
              continue;
            }
            upcomingEventIds.add(occ.id);
            if (!etagByEventId.has(occ.id) && occ.etag) {
              etagByEventId.set(occ.id, occ.etag);
            }
          }

          // Reconcile authoritative active event set (events deleted or moved out of window
          // on another device are immediately excluded).
          activeCalendarEventIds = upcomingEventIds;
          for (const id of upcomingEventIds) {
            deletedCalendarEventIds.delete(id);
          }

          // Fetch CalendarEventDocument ONLY when missing from cache or ETag changed!
          let fetchedCount = 0;
          for (const [eventId, occEtag] of etagByEventId.entries()) {
            if (fetchedCount >= MAX_CALENDAR_EVENT_DETAIL_FETCHES) break;
            if (disposed || signal?.aborted || startEpoch !== cancelEpoch) return;

            const cachedMaster = queryClient.getQueryData<CalendarEventDocument>(
              CALENDAR_QUERY_KEYS.eventDetail(eventId, null),
            );
            if (cachedMaster && occEtag && cachedMaster.etag === occEtag) {
              continue;
            }
            fetchedCount += 1;
            try {
              const evRes = await apiClient.GET('/api/v1/calendar/events/{id}', {
                signal,
                params: { path: { id: eventId } },
              });
              if (disposed || signal?.aborted || startEpoch !== cancelEpoch) return;
              if (evRes.response?.ok && evRes.data) {
                setQueryDataSilently(CALENDAR_QUERY_KEYS.eventDetail(eventId, null), evRes.data);
              } else if (evRes.response?.status === 404 || evRes.response?.status === 410) {
                deletedCalendarEventIds.add(eventId);
                removeQuerySilently(CALENDAR_QUERY_KEYS.eventDetail(eventId, null));
              }
            } catch {
              // Best-effort per event; keep cached copy if transient error.
            }
          }
        }
      } catch {
        // Offline/transient error: fall back to already-cached calendar documents.
      }
    }

    // 3. Tasks: refresh active board snapshot so cross-device completions/edits/deletes cancel alerts.
    if (prefs.tasks && (dirtyTasks || !syncedTasksOnce || isFullSyncTrigger)) {
      try {
        const boardTasks = await fetchAllBoardTasks(apiClient, prefs.calendarTimezone, signal);
        if (disposed || signal?.aborted || startEpoch !== cancelEpoch) return;
        if (boardTasks !== null) {
          syncedTasksOnce = true;
          dirtyTasks = false;
          const activeIds = new Set<string>();
          const recordIds = (list: readonly TaskResource[]) => {
            for (const t of list) {
              if (t.id) {
                activeIds.add(t.id);
                deletedTaskIds.delete(t.id);
              }
              if (Array.isArray(t.subtasks)) {
                recordIds(t.subtasks);
              }
            }
          };
          recordIds(boardTasks);
          activeTaskIds = activeIds;
          setQueryDataSilently(TASKS_QUERY_KEYS.list('all', prefs.calendarTimezone), boardTasks);
        }
      } catch {
        // Offline/transient error: fall back to cached task lists.
      }
    }

    // 4. Mail Follow-up Reminders: fetch ONLY `/api/v1/mail/follow-ups` when follow-up alerts are enabled.
    //    NEVER polls inbox messages, threads, accounts, or folders!
    if (prefs.mailFollowup && (dirtyFollowUps || !syncedFollowUpsOnce || isFullSyncTrigger)) {
      try {
        const fuRes = await apiClient.GET('/api/v1/mail/follow-ups', { signal });
        if (disposed || signal?.aborted || startEpoch !== cancelEpoch) return;
        if (fuRes.response?.ok && fuRes.data) {
          syncedFollowUpsOnce = true;
          dirtyFollowUps = false;
          setQueryDataSilently(['mail', 'follow-ups'], fuRes.data);
        }
      } catch {
        // Offline/transient error: fall back to cached follow-ups.
      }
    }

    // 5. Cross-device Notification Dismissals: fetch `/api/v1/me/notifications/dismissals`.
    if (dirtyDismissals || !syncedDismissalsOnce || isFullSyncTrigger) {
      try {
        const dimRes = await apiClient.GET('/api/v1/me/notifications/dismissals', { signal });
        if (disposed || signal?.aborted || startEpoch !== cancelEpoch) return;
        if (dimRes.response?.ok && dimRes.data) {
          syncedDismissalsOnce = true;
          dirtyDismissals = false;
          setQueryDataSilently(NOTIFICATION_DISMISSALS_QUERY_KEY, dimRes.data);
        }
      } catch {
        // Older server or offline: fall back gracefully.
      }
    }
  }

  async function listScheduledNotificationsSafe(): Promise<readonly ScheduledWaitingNotification[]> {
    if (typeof notificationsAdapter.getAllScheduledNotificationsAsync !== 'function') {
      return [...trackedFingerprints.entries()].map(([identifier, localFingerprint]) => ({
        identifier,
        data: { localFingerprint },
      }));
    }
    try {
      return await notificationsAdapter.getAllScheduledNotificationsAsync();
    } catch {
      return [...trackedFingerprints.entries()].map(([identifier, localFingerprint]) => ({
        identifier,
        data: { localFingerprint },
      }));
    }
  }

  async function executeCancelAllLocalReminders(): Promise<void> {
    const scheduled = await listScheduledNotificationsSafe();
    const idsToCancel = new Set<string>(trackedFingerprints.keys());
    for (const item of scheduled) {
      if (item.identifier.startsWith(LOCAL_REMINDER_ID_PREFIX)) {
        idsToCancel.add(item.identifier);
      }
    }
    trackedFingerprints.clear();

    if (idsToCancel.size === 0) {
      return;
    }
    await Promise.allSettled(
      [...idsToCancel].map((id) => notificationsAdapter.cancelScheduledNotificationAsync(id)),
    );
  }

  async function executeRefresh(refreshOptions?: LocalRemindersRefreshOptions): Promise<void> {
    const signal = refreshOptions?.signal;
    const reason = refreshOptions?.reason ?? 'manual';
    if (disposed || signal?.aborted) {
      return;
    }

    const startEpoch = cancelEpoch;
    const snapshot = pushManager.getSnapshot();

    if (shouldImmediatelyCancelLocalReminders(snapshot)) {
      await executeCancelAllLocalReminders();
      return;
    }

    if (!isEligibleForLocalReminders(snapshot)) {
      // `remotePushCoverage === 'unknown'`: do not schedule until settled.
      return;
    }

    await ensureDiskFallbackLoaded();
    if (disposed || signal?.aborted || startEpoch !== cancelEpoch) {
      return;
    }

    await hydrateRemoteReminderCachesIfNeeded(reason, signal, startEpoch);
    if (disposed || signal?.aborted || startEpoch !== cancelEpoch) {
      return;
    }

    const entries = readCombinedEntriesFromMemory();
    const { prefs } = extractPreferences(entries, getDeviceTimeZone);
    const dismissals = extractDismissals(entries);
    const nowMs = clock.now();
    const windowEndMs = nowMs + lookaheadDays * DAY_MS;
    const bounds: AuthoritativeSyncBounds = {
      activeCalendarEventIds,
      activeTaskIds,
      deletedCalendarEventIds,
      deletedTaskIds,
    };

    const rawCandidates: LocalReminderCandidate[] = [
      ...collectCalendarCandidates(entries, prefs, dismissals, bounds, nowMs, windowEndMs),
      ...collectTaskCandidates(entries, prefs, dismissals, bounds, nowMs, windowEndMs),
      ...collectMailFollowUpCandidates(entries, prefs, dismissals, nowMs, windowEndMs),
    ];

    const dedupedById = new Map<string, LocalReminderCandidate>();
    for (const candidate of rawCandidates) {
      if (!dedupedById.has(candidate.identifier)) {
        dedupedById.set(candidate.identifier, candidate);
      }
    }
    const sortedCandidates = [...dedupedById.values()].sort(
      (a, b) => a.triggerAtMs - b.triggerAtMs || a.identifier.localeCompare(b.identifier),
    );

    const existingScheduled = await listScheduledNotificationsSafe();
    if (disposed || signal?.aborted || startEpoch !== cancelEpoch) {
      return;
    }

    const existingLocalById = new Map<string, string | null>();
    let nonLocalScheduledCount = 0;

    for (const item of existingScheduled) {
      if (item.identifier.startsWith(LOCAL_REMINDER_ID_PREFIX)) {
        const fp =
          item.data && typeof item.data.localFingerprint === 'string'
            ? item.data.localFingerprint
            : trackedFingerprints.get(item.identifier) ?? null;
        existingLocalById.set(item.identifier, fp);
      } else {
        nonLocalScheduledCount += 1;
      }
    }
    for (const [trackedId, fp] of trackedFingerprints.entries()) {
      if (!existingLocalById.has(trackedId)) {
        existingLocalById.set(trackedId, fp);
      }
    }

    const effectiveCap = Math.max(
      0,
      Math.min(maxLocalReminders, IOS_MAX_PENDING_LOCAL_NOTIFICATIONS - nonLocalScheduledCount),
    );
    const desired = sortedCandidates.slice(0, effectiveCap);
    const desiredById = new Map<string, LocalReminderCandidate>();
    for (const item of desired) {
      desiredById.set(item.identifier, item);
    }

    // 1. Cancel stale, dismissed, completed, rescheduled, or content-changed local alerts FIRST.
    const idsToCancel: string[] = [];
    for (const [existingId, existingFp] of existingLocalById.entries()) {
      const wanted = desiredById.get(existingId);
      if (!wanted || existingFp !== wanted.fingerprint) {
        idsToCancel.push(existingId);
      }
    }

    if (idsToCancel.length > 0) {
      await Promise.allSettled(
        idsToCancel.map(async (id) => {
          trackedFingerprints.delete(id);
          await notificationsAdapter.cancelScheduledNotificationAsync(id);
        }),
      );
    }

    if (
      disposed ||
      signal?.aborted ||
      startEpoch !== cancelEpoch ||
      !isEligibleForLocalReminders(pushManager.getSnapshot())
    ) {
      if (shouldImmediatelyCancelLocalReminders(pushManager.getSnapshot())) {
        await executeCancelAllLocalReminders();
      }
      return;
    }

    // 2. Schedule new or updated local alerts in chronological order.
    for (const item of desired) {
      if (
        disposed ||
        signal?.aborted ||
        startEpoch !== cancelEpoch ||
        !isEligibleForLocalReminders(pushManager.getSnapshot())
      ) {
        break;
      }

      const existingFp = existingLocalById.get(item.identifier);
      if (existingFp === item.fingerprint) {
        trackedFingerprints.set(item.identifier, item.fingerprint);
        continue;
      }

      const delaySeconds = Math.max(1, Math.ceil((item.triggerAtMs - clock.now()) / 1_000));
      const request: ScheduleLocalNotificationRequest = {
        identifier: item.identifier,
        title: item.title,
        body: item.body,
        triggerAtMs: item.triggerAtMs,
        delaySeconds,
        channelId: item.channelId,
        data: item.data,
      };

      try {
        const scheduledId = await notificationsAdapter.scheduleNotificationAsync(request);
        if (
          disposed ||
          startEpoch !== cancelEpoch ||
          !isEligibleForLocalReminders(pushManager.getSnapshot())
        ) {
          await notificationsAdapter
            .cancelScheduledNotificationAsync(scheduledId)
            .catch(() => undefined);
          trackedFingerprints.delete(scheduledId);
          break;
        }
        trackedFingerprints.set(scheduledId, item.fingerprint);
      } catch {
        // Best-effort per item.
      }
    }
  }

  function scheduleRefresh(refreshOptions?: LocalRemindersRefreshOptions): Promise<void> {
    if (disposed || refreshOptions?.signal?.aborted) {
      return Promise.resolve();
    }
    if (inFlightRefresh) {
      pendingFollowUpRefresh = refreshOptions ?? { reason: 'manual' };
      if (!followUpRefreshPromise) {
        const current = inFlightRefresh;
        followUpRefreshPromise = current.then(() => {
          followUpRefreshPromise = null;
          if (disposed || pendingFollowUpRefresh === null) {
            return;
          }
          const nextOpts = pendingFollowUpRefresh;
          pendingFollowUpRefresh = null;
          return scheduleRefresh(nextOpts);
        });
      }
      return followUpRefreshPromise;
    }

    const run = enqueueOperation(() => executeRefresh(refreshOptions)).finally(() => {
      if (inFlightRefresh === run) {
        inFlightRefresh = null;
      }
    });
    inFlightRefresh = run;
    return run;
  }

  function scheduleCoalescedRefresh(reason: LocalRemindersRefreshReason): void {
    if (disposed) return;
    coalescedReason = reason;
    if (microtaskCoalesceQueued) {
      return;
    }
    microtaskCoalesceQueued = true;
    queueMicrotask(() => {
      microtaskCoalesceQueued = false;
      if (disposed) return;
      if (isEligibleForLocalReminders(pushManager.getSnapshot())) {
        void scheduleRefresh({ reason: coalescedReason }).catch(() => undefined);
      }
    });
  }

  function cancelAllLocalReminders(): Promise<void> {
    cancelEpoch += 1;
    pendingFollowUpRefresh = null;
    return enqueueOperation(() => executeCancelAllLocalReminders());
  }

  // React to push coverage, per-device toggle, and OS permission transitions.
  let prevSnapshot = pushManager.getSnapshot();
  const unsubPush = pushManager.subscribe((next) => {
    if (disposed) {
      return;
    }
    const coverageChanged = next.remotePushCoverage !== prevSnapshot.remotePushCoverage;
    const deviceChanged = next.deviceEnabled !== prevSnapshot.deviceEnabled;
    const osChanged = next.osNotificationsEnabled !== prevSnapshot.osNotificationsEnabled;
    prevSnapshot = next;

    if (!coverageChanged && !deviceChanged && !osChanged) {
      return;
    }
    if (shouldImmediatelyCancelLocalReminders(next)) {
      void cancelAllLocalReminders().catch(() => undefined);
      return;
    }
    if (isEligibleForLocalReminders(next)) {
      void scheduleRefresh({ reason: 'push_state_change' }).catch(() => undefined);
    }
  });

  // React to Workspace delta / SSE sync changes strictly on reminder-relevant resources
  // (never waking on routine incoming mail message/thread/folder changes).
  const unsubSync = subscribeSyncChanges((changes) => {
    if (disposed || changes.length === 0) {
      return;
    }
    let relevant = false;
    for (const change of changes) {
      const pillar = change.pillar.trim().toLowerCase();
      const resourceType = change.resource_type.trim().toLowerCase();
      if (pillar === 'calendar') {
        relevant = true;
        dirtyCalendar = true;
        if (change.op === 'delete' && change.resource_id) {
          deletedCalendarEventIds.add(change.resource_id);
        }
      } else if (pillar === 'tasks') {
        relevant = true;
        dirtyTasks = true;
        if (change.op === 'delete' && change.resource_id) {
          deletedTaskIds.add(change.resource_id);
        }
      } else if (pillar === 'mail' && resourceType === 'mail_follow_up') {
        relevant = true;
        dirtyFollowUps = true;
      } else if (
        pillar === 'notifications' ||
        resourceType === 'notification_dismissal'
      ) {
        relevant = true;
        dirtyDismissals = true;
      } else if (
        resourceType === 'preferences' ||
        (pillar === 'settings' && resourceType !== 'push_device')
      ) {
        relevant = true;
        dirtyPreferences = true;
      }
    }
    if (!relevant) {
      return;
    }
    scheduleCoalescedRefresh('sync');
  });

  // React to local QueryClient cache updates & removals (excluding self-writes and noisy scopes).
  const unsubQueryCache = queryClient.getQueryCache().subscribe((event) => {
    if (disposed || hydratingCacheDepth > 0) {
      return;
    }
    const queryKey = event.query.queryKey;
    const queryHash = event.query.queryHash || hashKey(queryKey);

    if (event.type === 'removed') {
      removedQueryHashes.add(queryHash);
      diskFallbackByHash.delete(queryHash);
      if (isReactiveQueryCacheKey(queryKey)) {
        // Also clear authoritative filter if user directly edited/removed a query locally.
        if (Array.isArray(queryKey) && queryKey[0] === 'calendar' && queryKey[1] === 'event' && typeof queryKey[2] === 'string') {
          deletedCalendarEventIds.add(queryKey[2]);
        }
        scheduleCoalescedRefresh('sync');
      }
      return;
    }

    if (
      !(event.type === 'added' && event.query.state.status === 'success') &&
      !(
        event.type === 'updated' &&
        (event.action.type === 'success' || event.action.type === 'setState')
      )
    ) {
      return;
    }

    removedQueryHashes.delete(queryHash);
    if (!isReactiveQueryCacheKey(queryKey)) {
      return;
    }
    // If a local edit added/updated an event or task directly in QueryClient, allow it through.
    if (Array.isArray(queryKey) && queryKey[0] === 'calendar' && queryKey[1] === 'event' && typeof queryKey[2] === 'string') {
      deletedCalendarEventIds.delete(queryKey[2]);
      if (activeCalendarEventIds !== null) {
        const next = new Set(activeCalendarEventIds);
        next.add(queryKey[2]);
        activeCalendarEventIds = next;
      }
    } else if (Array.isArray(queryKey) && queryKey[0] === 'tasks') {
      // Local task mutation updated cache; clear stale authoritative subset until next server sync.
      activeTaskIds = null;
    }
    scheduleCoalescedRefresh('sync');
  });

  return {
    refresh: (refreshOptions?: LocalRemindersRefreshOptions) => scheduleRefresh(refreshOptions),
    cancelAllLocalReminders,
    isActive: () => !disposed && isEligibleForLocalReminders(pushManager.getSnapshot()),
    dispose() {
      if (disposed) {
        return;
      }
      disposed = true;
      cancelEpoch += 1;
      pendingFollowUpRefresh = null;
      followUpRefreshPromise = null;
      unsubPush();
      unsubSync();
      unsubQueryCache();
      trackedFingerprints.clear();
      diskFallbackByHash.clear();
      removedQueryHashes.clear();
    },
  };
}

export type { LocalRemindersRefreshReason };
