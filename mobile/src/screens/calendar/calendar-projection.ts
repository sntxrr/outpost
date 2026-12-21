import type { components } from '@outpost/api-client';

import {
  addCivilDays,
  addCivilMonths,
  firstOfWeek,
  formatCivilDateKey,
  formatWallDate,
  formatWallTime,
  getDeviceTimeZone,
  instantToWallClock,
  isValidCivilDate,
  isValidTimeZone,
  monthGridDays,
  normalizeTimeZone,
  parseCivilDate,
  projectToViewerWallClock,
  wallClockToInstant,
  weekdayOfCivilDate,
  zoneCity,
  type CalendarDateTimePreferences,
  type CalendarResource,
  type CalendarTimeFormat,
  type CalendarWeekStart,
} from '@/calendar-primitives';

export type CalendarEventResource = components['schemas']['CalendarEventResource'];
export type BirthdayOccurrence = components['schemas']['BirthdayOccurrence'];
export type CalendarTaskResource = components['schemas']['TaskResource'];
export type CalendarSyncConnection = components['schemas']['SyncConnectionResource'];
export type CalendarTrashItemResource = components['schemas']['CalendarTrashItemResource'];

export interface CalendarColorOption {
  readonly color: string;
  readonly name: string;
}

/** Outpost Calendar color palette (shared order with server `internal/calendar/palette.go` and web). */
export const CALENDAR_COLOR_PALETTE: readonly CalendarColorOption[] = [
  { color: '#3b82f6', name: 'Blue' },
  { color: '#16a34a', name: 'Green' },
  { color: '#ea580c', name: 'Orange' },
  { color: '#db2777', name: 'Pink' },
  { color: '#0d9488', name: 'Teal' },
  { color: '#ca8a04', name: 'Amber' },
  { color: '#dc2626', name: 'Red' },
  { color: '#64748b', name: 'Slate' },
] as const;

/** Returns the first palette color not currently used by any Calendar. */
export function nextCalendarColor(used: readonly string[]): string {
  const taken = new Set(used.map((color) => color.trim().toLowerCase()));
  const free = CALENDAR_COLOR_PALETTE.find(({ color }) => !taken.has(color));
  return (
    free ??
    CALENDAR_COLOR_PALETTE[used.length % CALENDAR_COLOR_PALETTE.length] ??
    CALENDAR_COLOR_PALETTE[0]!
  ).color;
}

/**
 * Mobile Calendar view modes (strictly excludes 3-Day view per spec #1104 / ADR-0035).
 */
export type CalendarViewMode = 'agenda' | 'day' | 'work-week' | 'week' | 'month';

export const PHONE_CALENDAR_VIEWS: readonly CalendarViewMode[] = [
  'agenda',
  'day',
  'week',
  'month',
] as const;

export const TABLET_CALENDAR_VIEWS: readonly CalendarViewMode[] = [
  'day',
  'work-week',
  'week',
  'month',
  'agenda',
] as const;

export const CALENDAR_VIEW_LABELS: Readonly<Record<CalendarViewMode, string>> = {
  agenda: 'Agenda',
  day: 'Day',
  'work-week': 'Work week',
  week: 'Week',
  month: 'Month',
};

export const BIRTHDAYS_CALENDAR_COLOR = '#a855f7';
export const TASKS_CALENDAR_COLOR = '#0891b2';
export const DEFAULT_CALENDAR_COLOR = '#3b82f6';

/** Fixed chip height (in pt) for `Tasks calendar` chips across Calendar views. */
export const TASK_CHIP_FIXED_HEIGHT = 28;

/** Accessibility `fontScale` threshold at which Month cells fall back to colored bars. */
export const MONTH_ACCESSIBILITY_BAR_FONT_SCALE = 1.5;

const ZONED_SUFFIX_RE = /(Z|[+-]\d{2}:?\d{2})$/i;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

export function isCalendarViewMode(value: unknown): value is CalendarViewMode {
  return (
    value === 'agenda' ||
    value === 'day' ||
    value === 'work-week' ||
    value === 'week' ||
    value === 'month'
  );
}

/**
 * Resolves the active Calendar view for the current device layout:
 * - Phones default to `'agenda'` on first run and map `'work-week'` cleanly to `'week'`.
 * - Tablets default to `'week'` on first run and support all 5 tablet views.
 */
export function resolveCalendarViewForLayout(
  savedView: CalendarViewMode | null | undefined,
  isTablet: boolean,
): CalendarViewMode {
  if (!isTablet) {
    if (!savedView || !isCalendarViewMode(savedView)) {
      return 'agenda';
    }
    return savedView === 'work-week' ? 'week' : savedView;
  }
  if (!savedView || !isCalendarViewMode(savedView)) {
    return 'week';
  }
  return savedView;
}

/** Monday of the work week containing `date` (Saturday/Sunday advance to upcoming Monday). */
export function firstOfWorkWeek(date: string): string {
  const dow = weekdayOfCivilDate(date);
  if (dow < 0) return '';
  if (dow === 6) return addCivilDays(date, 2);
  if (dow === 0) return addCivilDays(date, 1);
  return addCivilDays(date, -(dow - 1));
}

/** Where tapping Today lands: on a weekend in Work week, the upcoming Monday. */
export function todayForCalendarView(today: string, view: CalendarViewMode): string {
  if (view !== 'work-week') {
    return today;
  }
  const dow = weekdayOfCivilDate(today);
  return dow === 0 || dow === 6 ? firstOfWorkWeek(today) : today;
}

/** Advances or rewinds `date` by one period for the active Calendar view. */
export function stepCalendarDate(
  date: string,
  view: CalendarViewMode,
  direction: -1 | 1,
): string {
  if (!isValidCivilDate(date)) {
    return date;
  }
  if (view === 'month') {
    return addCivilMonths(date, direction);
  }
  const deltaDays = view === 'day' ? 1 : 7;
  return addCivilDays(date, direction * deltaDays);
}

/** Returns the civil dates displayed by a non-Agenda view (or 7-day window for Agenda). */
export function visibleDaysForView(
  date: string,
  view: CalendarViewMode,
  weekStart: CalendarWeekStart,
): readonly string[] {
  if (!isValidCivilDate(date)) {
    return [];
  }
  if (view === 'day') {
    return [date];
  }
  if (view === 'month') {
    return monthGridDays(date, weekStart);
  }
  if (view === 'work-week') {
    const first = firstOfWorkWeek(date);
    return Array.from({ length: 5 }, (_, idx) => addCivilDays(first, idx));
  }
  const first = view === 'week' ? firstOfWeek(date, weekStart) : date;
  return Array.from({ length: 7 }, (_, idx) => addCivilDays(first, idx));
}

function formatMonthYear(date: string, locale?: string): string {
  const parts = parseCivilDate(date);
  if (!parts) return '';
  const utc = new Date(Date.UTC(parts.year, parts.month - 1, parts.day, 12, 0, 0));
  return new Intl.DateTimeFormat(locale, {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(utc);
}

/** Formats the concise Workspace Header title for the active date and view. */
export function formatCalendarPeriodTitle(
  date: string,
  view: CalendarViewMode,
  weekStart: CalendarWeekStart,
  prefs: Partial<CalendarDateTimePreferences>,
): string {
  if (!isValidCivilDate(date)) {
    return 'Calendar';
  }
  if (view === 'day') {
    return formatWallDate(date, prefs, 'medium');
  }
  if (view === 'month' || view === 'agenda') {
    return formatMonthYear(date, prefs.locale);
  }
  const days = visibleDaysForView(date, view, weekStart);
  const first = days[0] ?? date;
  const last = days[days.length - 1] ?? date;
  if (first.slice(0, 7) === last.slice(0, 7)) {
    return formatMonthYear(first, prefs.locale);
  }
  const firstLabel = formatWallDate(first, prefs, 'short');
  const lastLabel =
    first.slice(0, 4) === last.slice(0, 4)
      ? formatWallDate(last, prefs, 'short')
      : formatWallDate(last, prefs, 'medium');
  return `${firstLabel} – ${lastLabel}`;
}

export interface DualTimeZoneContext {
  readonly deviceZone: string;
  readonly settingsZone: string;
  readonly isDual: boolean;
  readonly deviceAbbreviation: string;
  readonly settingsAbbreviation: string;
  readonly deviceCity: string;
  readonly settingsCity: string;
  /** Header text naming both zones when `isDual` is true, or `null` in single-zone mode. */
  readonly headerLabel: string | null;
}

function formatNumericGmtOffset(offsetMinutes: number): string {
  if (offsetMinutes === 0) {
    return 'UTC';
  }
  const sign = offsetMinutes > 0 ? '+' : '-';
  const abs = Math.abs(offsetMinutes);
  const hours = Math.floor(abs / 60);
  const minutes = abs % 60;
  return minutes === 0
    ? `GMT${sign}${hours}`
    : `GMT${sign}${hours}:${String(minutes).padStart(2, '0')}`;
}

function zoneOffsetMinutes(zone: string, at: Date): number | null {
  try {
    const wall = instantToWallClock(at, zone);
    const wallUtcMs = Date.parse(`${wall}Z`);
    if (Number.isNaN(wallUtcMs)) {
      return null;
    }
    return Math.round((wallUtcMs - at.getTime()) / 60_000);
  } catch {
    return null;
  }
}

function zoneShortAbbreviation(zone: string, at: Date): string {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      timeZoneName: 'short',
    }).formatToParts(at);
    const abbr = parts.find(({ type }) => type === 'timeZoneName')?.value?.trim();
    if (abbr) {
      // On Hermes/iOS ICU, `timeZoneName: 'short'` for non-US zones like Asia/Tokyo
      // can return bare `'GMT'` without its `+9` offset. Fall back to the exact
      // computed offset whenever the zone is not actually UTC+0.
      if (abbr === 'GMT' || abbr === 'UTC') {
        const offsetMinutes = zoneOffsetMinutes(zone, at);
        if (offsetMinutes !== null && offsetMinutes !== 0) {
          return formatNumericGmtOffset(offsetMinutes);
        }
      }
      return abbr;
    }
    const offsetMinutes = zoneOffsetMinutes(zone, at);
    if (offsetMinutes !== null) {
      return formatNumericGmtOffset(offsetMinutes);
    }
    return zoneCity(zone);
  } catch {
    return zoneCity(zone);
  }
}

/**
 * Resolves single vs. dual time-zone display context.
 * When `settingsTimeZone` (`calendar_timezone`) is set to a valid IANA zone that differs
 * canonically from the device's local zone, dual display activates automatically.
 */
export function resolveDualTimeZoneContext(options: {
  readonly settingsTimeZone?: string | null;
  readonly deviceTimeZone?: string | null;
  readonly at?: Date;
} = {}): DualTimeZoneContext {
  const at = options.at ?? new Date();
  const deviceZone = normalizeTimeZone(options.deviceTimeZone, getDeviceTimeZone());
  const settingsZone = isValidTimeZone(options.settingsTimeZone)
    ? normalizeTimeZone(options.settingsTimeZone, deviceZone)
    : deviceZone;

  const isDual = deviceZone !== settingsZone;
  const deviceCity = zoneCity(deviceZone);
  const settingsCity = zoneCity(settingsZone);
  const deviceAbbreviation = zoneShortAbbreviation(deviceZone, at);
  const settingsAbbreviation = zoneShortAbbreviation(settingsZone, at);

  const headerLabel = isDual
    ? `${deviceCity} (${deviceAbbreviation}) · ${settingsCity} (${settingsAbbreviation})`
    : null;

  return {
    deviceZone,
    settingsZone,
    isDual,
    deviceAbbreviation,
    settingsAbbreviation,
    deviceCity,
    settingsCity,
    headerLabel,
  };
}

export interface DualEventTimeInput {
  readonly allDay: boolean;
  readonly start: string;
  readonly end: string;
  readonly rawStart: string;
  readonly rawEnd: string;
  readonly firstDay: string;
  readonly lastDay: string;
  readonly sourceZone: string | null;
}

export interface DualEventTimeLabel {
  readonly primary: string;
  readonly secondary: string | null;
  readonly sourceZoneNote: string | null;
}

function formatSingleZoneTimeSpan(
  startWall: string,
  endWall: string,
  prefs: Partial<CalendarDateTimePreferences>,
): string {
  const startLabel = formatWallTime(startWall, prefs);
  if (!endWall || endWall === startWall) {
    return startLabel;
  }
  const endLabel = formatWallTime(endWall, prefs);
  return `${startLabel} – ${endLabel}`;
}

function projectRawTimestampToZone(
  raw: string,
  fromFallbackZone: string,
  targetZone: string,
): { readonly wall: string; readonly at: Date | null } | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length === 10) {
    return null;
  }
  if (ZONED_SUFFIX_RE.test(trimmed)) {
    const parsedMs = Date.parse(trimmed);
    if (Number.isNaN(parsedMs)) {
      return null;
    }
    return {
      wall: instantToWallClock(parsedMs, targetZone),
      at: new Date(parsedMs),
    };
  }
  const instant = wallClockToInstant(trimmed, fromFallbackZone);
  if (Number.isNaN(instant)) {
    return null;
  }
  return {
    wall: instantToWallClock(instant, targetZone),
    at: new Date(instant),
  };
}

/**
 * Formats an event/task time span in the device's local time zone, plus a secondary
 * Settings-zone line when traveling (`dualTz.isDual`) and an optional source-zone note
 * for events authored in a third time zone.
 */
export function formatDualEventTime(
  item: DualEventTimeInput,
  dualTz: DualTimeZoneContext,
  prefs: Partial<CalendarDateTimePreferences>,
): DualEventTimeLabel {
  const sourceZoneNote = (() => {
    if (!item.sourceZone || !isValidTimeZone(item.sourceZone)) {
      return null;
    }
    const canonicalSource = normalizeTimeZone(item.sourceZone);
    if (canonicalSource === dualTz.deviceZone || canonicalSource === dualTz.settingsZone) {
      return null;
    }
    const refAt = ZONED_SUFFIX_RE.test(item.rawStart) ? new Date(item.rawStart) : new Date();
    const safeRef = Number.isNaN(refAt.getTime()) ? new Date() : refAt;
    return `${zoneCity(canonicalSource)} (${zoneShortAbbreviation(canonicalSource, safeRef)})`;
  })();

  if (item.allDay) {
    return {
      primary: 'All day',
      secondary: null,
      sourceZoneNote,
    };
  }

  const primary = formatSingleZoneTimeSpan(item.start, item.end, prefs);
  if (!dualTz.isDual || !ZONED_SUFFIX_RE.test(item.rawStart)) {
    return {
      primary,
      secondary: null,
      sourceZoneNote,
    };
  }

  const secStart = projectRawTimestampToZone(item.rawStart, dualTz.deviceZone, dualTz.settingsZone);
  if (!secStart) {
    return { primary, secondary: null, sourceZoneNote };
  }
  const secEnd =
    item.rawEnd && item.rawEnd !== item.rawStart
      ? projectRawTimestampToZone(item.rawEnd, dualTz.deviceZone, dualTz.settingsZone)
      : null;

  const secSpan = formatSingleZoneTimeSpan(
    secStart.wall,
    secEnd?.wall ?? secStart.wall,
    prefs,
  );
  const secDay = secStart.wall.slice(0, 10);
  const abbr = zoneShortAbbreviation(dualTz.settingsZone, secStart.at ?? new Date());
  const secondary =
    secDay !== item.firstDay
      ? `${formatWallDate(secDay, prefs, 'short')}, ${secSpan} ${abbr}`
      : `${secSpan} ${abbr}`;

  return {
    primary,
    secondary,
    sourceZoneNote,
  };
}

function formatHourMinuteCompact(
  hour: number,
  minute: number,
  timeFormat: CalendarTimeFormat,
  locale?: string,
): string {
  const normalizedHour = ((Math.trunc(hour) % 24) + 24) % 24;
  const normalizedMinute = ((Math.trunc(minute) % 60) + 60) % 60;
  if (timeFormat === '24h') {
    return `${String(normalizedHour).padStart(2, '0')}:${String(normalizedMinute).padStart(2, '0')}`;
  }
  const probe = new Date(Date.UTC(2026, 0, 1, normalizedHour, normalizedMinute, 0));
  return new Intl.DateTimeFormat(locale ?? 'en-US', {
    hour: 'numeric',
    ...(normalizedMinute !== 0 ? { minute: '2-digit' } : {}),
    hourCycle: 'h12',
    timeZone: 'UTC',
  })
    .format(probe)
    .replace(/[\u2009\u202f\u00a0]/g, ' ');
}

/**
 * Formats an hour gutter row for Day/Week time grids, returning both the primary
 * device-zone hour label and the secondary Settings-zone hour label when in dual mode.
 * Preserves non-zero minutes for fractional-offset zones (e.g. `Asia/Kolkata`, `Asia/Kathmandu`).
 */
export function formatDualHourRow(
  date: string,
  hour: number,
  dualTz: DualTimeZoneContext,
  prefs: Partial<CalendarDateTimePreferences>,
): { readonly primaryLabel: string; readonly secondaryLabel: string | null } {
  const timeFormat: CalendarTimeFormat = prefs.timeFormat === '24h' ? '24h' : '12h';
  const primaryLabel = formatHourMinuteCompact(hour, 0, timeFormat, prefs.locale);
  if (!dualTz.isDual || !isValidCivilDate(date)) {
    return { primaryLabel, secondaryLabel: null };
  }
  const wall = `${date}T${String(((Math.trunc(hour) % 24) + 24) % 24).padStart(2, '0')}:00:00`;
  const instant = wallClockToInstant(wall, dualTz.deviceZone);
  if (Number.isNaN(instant)) {
    return { primaryLabel, secondaryLabel: null };
  }
  const secondaryWall = instantToWallClock(instant, dualTz.settingsZone);
  const secondaryHour = Number(secondaryWall.slice(11, 13));
  const secondaryMinute = Number(secondaryWall.slice(14, 16));
  return {
    primaryLabel,
    secondaryLabel: formatHourMinuteCompact(
      secondaryHour,
      secondaryMinute,
      timeFormat,
      prefs.locale,
    ),
  };
}

function safeCalendarColor(color?: string | null, fallback = DEFAULT_CALENDAR_COLOR): string {
  const trimmed = color?.trim() ?? '';
  return HEX_COLOR_RE.test(trimmed) ? trimmed : fallback;
}

export interface ProjectedEventItem {
  readonly kind: 'event';
  readonly key: string;
  readonly event: CalendarEventResource;
  readonly calendar: CalendarResource;
  readonly start: string;
  readonly end: string;
  readonly rawStart: string;
  readonly rawEnd: string;
  readonly firstDay: string;
  readonly lastDay: string;
  readonly allDay: boolean;
  readonly color: string;
  readonly calendarName: string;
  readonly title: string;
  readonly location: string | null;
  readonly recurring: boolean;
  readonly readOnly: boolean;
  readonly sourceZone: string | null;
  readonly participation?: CalendarEventResource['participation'];
}

export interface ProjectedBirthdayItem {
  readonly kind: 'birthday';
  readonly key: string;
  readonly contactId: string;
  readonly birthday: BirthdayOccurrence;
  readonly start: string;
  readonly end: string;
  readonly rawStart: string;
  readonly rawEnd: string;
  readonly firstDay: string;
  readonly lastDay: string;
  readonly allDay: true;
  readonly color: string;
  readonly calendarName: 'Birthdays';
  readonly title: string;
  readonly readOnly: true;
  readonly sourceZone: null;
}

export interface ProjectedTaskItem {
  readonly kind: 'task';
  readonly key: string;
  readonly task: CalendarTaskResource;
  readonly start: string;
  readonly end: string;
  readonly rawStart: string;
  readonly rawEnd: string;
  readonly firstDay: string;
  readonly lastDay: string;
  readonly allDay: boolean;
  readonly color: string;
  readonly isOverdue: boolean;
  readonly isCompletedToday: boolean;
  readonly isSubtask: boolean;
  readonly parentTitle: string | null;
  readonly fixedChipHeight: number;
  readonly calendarName: 'Tasks';
  readonly title: string;
  readonly hasRecurrence: boolean;
  readonly sourceZone: null;
}

export type ProjectedScheduleItem =
  | ProjectedEventItem
  | ProjectedBirthdayItem
  | ProjectedTaskItem;

function isTaskDoneOn(task: CalendarTaskResource, today: string): boolean {
  if (!task.completed_at) {
    return false;
  }
  if (task.return_date && today && task.return_date <= today) {
    return false;
  }
  return true;
}

function completedDayInZone(completedAt: string | undefined, zone: string): string {
  if (!completedAt) {
    return '';
  }
  const parsed = Date.parse(completedAt);
  if (Number.isNaN(parsed)) {
    return '';
  }
  return instantToWallClock(parsed, zone).slice(0, 10);
}

function collectTasksWithSubtasks(
  tasks: readonly CalendarTaskResource[],
): CalendarTaskResource[] {
  const seen = new Set<string>();
  const flat: CalendarTaskResource[] = [];

  const visit = (task: CalendarTaskResource, fallbackParentTitle?: string) => {
    if (!task.id || seen.has(task.id)) {
      return;
    }
    seen.add(task.id);
    if (fallbackParentTitle && !task.parent_title) {
      flat.push({ ...task, parent_title: fallbackParentTitle });
    } else {
      flat.push(task);
    }
    if (task.subtasks && task.subtasks.length > 0) {
      for (const sub of task.subtasks) {
        visit(sub, task.title);
      }
    }
  };

  for (const task of tasks) {
    visit(task);
  }
  return flat;
}

export interface ProjectScheduleItemsInput {
  readonly events: readonly CalendarEventResource[];
  readonly calendars: readonly CalendarResource[];
  readonly birthdays?: readonly BirthdayOccurrence[];
  readonly tasks?: readonly CalendarTaskResource[];
  /** Reference civil date (`YYYY-MM-DD`) in `displayTimeZone`. */
  readonly today: string;
  /** Viewer's primary display IANA time zone (device local zone per spec #12). */
  readonly displayTimeZone: string;
  readonly showBirthdays?: boolean;
  readonly showTasks?: boolean;
}

/**
 * Projects live Calendar events, Birthdays, and `Tasks calendar` items into a
 * normalized, sorted schedule list honoring calendar visibility, overdue/completed-today
 * Task rules, and fixed chip height.
 */
export function projectScheduleItems({
  events,
  calendars,
  birthdays = [],
  tasks = [],
  today,
  displayTimeZone,
  showBirthdays = true,
  showTasks = true,
}: ProjectScheduleItemsInput): readonly ProjectedScheduleItem[] {
  const zone = normalizeTimeZone(displayTimeZone);
  const visibleCalendars = new Map(
    calendars.filter((cal) => !cal.hidden).map((cal) => [cal.id, cal]),
  );

  const projected: ProjectedScheduleItem[] = [];

  for (const event of events) {
    const calendar = visibleCalendars.get(event.calendar_id);
    if (!calendar) {
      continue;
    }
    const rawStart = event.start;
    const rawEnd = event.end || event.start;
    const start = projectToViewerWallClock(rawStart, zone);
    const end = projectToViewerWallClock(rawEnd, zone);
    const firstDay = start.slice(0, 10);
    if (!isValidCivilDate(firstDay)) {
      continue;
    }
    const allDay = rawStart.trim().length === 10;
    const endDay = end.slice(0, 10);
    const endsAtDayBoundary = allDay || end.slice(11, 19) === '00:00:00';
    const rawLastDay =
      isValidCivilDate(endDay) && endDay > firstDay && endsAtDayBoundary
        ? addCivilDays(endDay, -1)
        : isValidCivilDate(endDay)
          ? endDay
          : firstDay;
    const lastDay = rawLastDay < firstDay ? firstDay : rawLastDay;
    const key = event.recurrence_id
      ? `event:${event.id}/${event.recurrence_id}`
      : `event:${event.id}:${rawStart}`;

    projected.push({
      kind: 'event',
      key,
      event,
      calendar,
      start,
      end,
      rawStart,
      rawEnd,
      firstDay,
      lastDay,
      allDay,
      color: safeCalendarColor(calendar.color),
      calendarName: calendar.name || 'Calendar',
      title: event.summary?.trim() || 'Untitled event',
      location: event.occurrence_details?.location?.trim() || null,
      recurring: Boolean(event.recurring),
      readOnly: Boolean(calendar.read_only),
      sourceZone: event.start_zone || event.end_zone || null,
      participation: event.participation,
    });
  }

  if (showBirthdays) {
    for (const birthday of birthdays) {
      if (!isValidCivilDate(birthday.date)) {
        continue;
      }
      const nextDay = addCivilDays(birthday.date, 1);
      projected.push({
        kind: 'birthday',
        key: `birthday:${birthday.contact_id}/${birthday.date}`,
        contactId: birthday.contact_id,
        birthday,
        start: birthday.date,
        end: nextDay,
        rawStart: birthday.date,
        rawEnd: nextDay,
        firstDay: birthday.date,
        lastDay: birthday.date,
        allDay: true,
        color: BIRTHDAYS_CALENDAR_COLOR,
        calendarName: 'Birthdays',
        title: birthday.summary?.trim() || 'Birthday',
        readOnly: true,
        sourceZone: null,
      });
    }
  }

  if (showTasks) {
    for (const task of collectTasksWithSubtasks(tasks)) {
      if (!task.due_date || !isValidCivilDate(task.due_date) || task.archived_at || task.deleted_at) {
        continue;
      }
      // Finished repeating task waiting for its next return_date stays hidden until return_date arrives.
      if (task.completed_at && task.return_date && today && task.return_date > today) {
        continue;
      }
      const done = isTaskDoneOn(task, today);
      if (done) {
        if (!today || completedDayInZone(task.completed_at, zone) !== today) {
          continue;
        }
      }
      const dueTime = task.due_time?.trim() ?? '';
      const allDay = dueTime === '';
      const start = allDay ? task.due_date : `${task.due_date}T${dueTime}:00`;
      const end = allDay ? addCivilDays(task.due_date, 1) : start;
      const isOverdue = !done && Boolean(today) && task.due_date < today;

      projected.push({
        kind: 'task',
        key: `task:${task.id}`,
        task,
        start,
        end,
        rawStart: start,
        rawEnd: end,
        firstDay: task.due_date,
        lastDay: task.due_date,
        allDay,
        color: TASKS_CALENDAR_COLOR,
        isOverdue,
        isCompletedToday: done,
        isSubtask: Boolean(task.parent_id),
        parentTitle: task.parent_title?.trim() || null,
        fixedChipHeight: TASK_CHIP_FIXED_HEIGHT,
        calendarName: 'Tasks',
        title: task.title?.trim() || 'Untitled task',
        hasRecurrence: Boolean(task.has_recurrence),
        sourceZone: null,
      });
    }
  }

  return projected.sort(
    (a, b) => a.start.localeCompare(b.start) || a.title.localeCompare(b.title) || a.key.localeCompare(b.key),
  );
}

function eventDaySpanInZone(
  event: Pick<CalendarEventResource, 'start' | 'end'>,
  zone: string,
): { readonly firstDay: string; readonly lastDay: string } | null {
  const rawStart = event.start?.trim() ?? '';
  if (!rawStart) {
    return null;
  }
  const rawEnd = event.end?.trim() || rawStart;
  const start = projectToViewerWallClock(rawStart, zone);
  const end = projectToViewerWallClock(rawEnd, zone);
  const firstDay = start.slice(0, 10);
  if (!isValidCivilDate(firstDay)) {
    return null;
  }
  const allDay = rawStart.length === 10;
  const endDay = end.slice(0, 10);
  const endsAtDayBoundary = allDay || end.slice(11, 19) === '00:00:00';
  const rawLastDay =
    isValidCivilDate(endDay) && endDay > firstDay && endsAtDayBoundary
      ? addCivilDays(endDay, -1)
      : isValidCivilDate(endDay)
        ? endDay
        : firstDay;
  const lastDay = rawLastDay < firstDay ? firstDay : rawLastDay;
  return { firstDay, lastDay };
}

/**
 * Returns true when `event` overlaps the half-open civil date window `[start, endExclusive)`
 * when projected into `timezone`.
 */
export function calendarEventOverlapsRange(
  event: Pick<CalendarEventResource, 'start' | 'end'>,
  start: string,
  endExclusive: string,
  timezone: string,
): boolean {
  if (!isValidCivilDate(start) || !isValidCivilDate(endExclusive) || start >= endExclusive) {
    return false;
  }
  const span = eventDaySpanInZone(event, normalizeTimeZone(timezone));
  if (!span) {
    return false;
  }
  return span.lastDay >= start && span.firstDay < endExclusive;
}

/**
 * Filters and deduplicates cached `CalendarEventResource` occurrences to those overlapping
 * `[start, endExclusive)` in `timezone`.
 */
export function filterOccurrencesForRange(
  events: readonly CalendarEventResource[],
  start: string,
  endExclusive: string,
  timezone: string,
): readonly CalendarEventResource[] {
  if (
    events.length === 0 ||
    !isValidCivilDate(start) ||
    !isValidCivilDate(endExclusive) ||
    start >= endExclusive
  ) {
    return [];
  }
  const zone = normalizeTimeZone(timezone);
  const seen = new Set<string>();
  const matched: CalendarEventResource[] = [];
  for (const event of events) {
    if (!calendarEventOverlapsRange(event, start, endExclusive, zone)) {
      continue;
    }
    const dedupeKey = `${event.id}::${event.recurrence_id ?? ''}::${event.start}`;
    if (seen.has(dedupeKey)) {
      continue;
    }
    seen.add(dedupeKey);
    matched.push(event);
  }
  return matched;
}

/**
 * Ensures `projectScheduleItems` never drops offline events when `calendars` has not
 * hydrated yet:
 * - When authoritative `calendars` are present, returns them untouched (strictly honoring `hidden`).
 * - Only when `calendars` is empty, falls back to `cachedCalendars` and synthesizes minimal
 *   visible `CalendarResource` rows for any `event.calendar_id` referenced by `events`.
 */
export function resolveOfflineFallbackCalendars(
  calendars: readonly CalendarResource[],
  events: readonly CalendarEventResource[],
  cachedCalendars: readonly CalendarResource[] = [],
): readonly CalendarResource[] {
  if (calendars.length > 0) {
    return calendars;
  }
  const byId = new Map<string, CalendarResource>();
  for (const cal of cachedCalendars) {
    if (cal.id && !byId.has(cal.id)) {
      byId.set(cal.id, cal);
    }
  }
  let idx = byId.size;
  for (const event of events) {
    const id = event.calendar_id?.trim();
    if (!id || byId.has(id)) {
      continue;
    }
    const paletteColor =
      CALENDAR_COLOR_PALETTE[idx % CALENDAR_COLOR_PALETTE.length]?.color ?? DEFAULT_CALENDAR_COLOR;
    idx += 1;
    byId.set(id, {
      id,
      name: 'Calendar',
      slug: id,
      color: paletteColor,
      order: idx,
      hidden: false,
      read_only: false,
      dav_exposed: false,
      etag: '',
    });
  }
  return Array.from(byId.values());
}

/**
 * Ranks items within a single day so all-day events, Birthdays, and `Tasks calendar`
 * rows appear at the top of each day, followed by timed events in chronological order.
 */
function dayRowRank(item: ProjectedScheduleItem): number {
  if (item.kind === 'event' && item.allDay) return 0;
  if (item.kind === 'birthday') return 1;
  if (item.kind === 'task') return item.allDay ? 2 : 3;
  return 4;
}

export function sortItemsForDay(
  items: readonly ProjectedScheduleItem[],
): readonly ProjectedScheduleItem[] {
  return [...items].sort((a, b) => {
    const rankDiff = dayRowRank(a) - dayRowRank(b);
    if (rankDiff !== 0) return rankDiff;
    if (a.kind === 'task' && b.kind === 'task') {
      if (a.isOverdue !== b.isOverdue) return a.isOverdue ? -1 : 1;
      if (a.isCompletedToday !== b.isCompletedToday) return a.isCompletedToday ? 1 : -1;
    }
    return a.start.localeCompare(b.start) || a.title.localeCompare(b.title) || a.key.localeCompare(b.key);
  });
}

export type AgendaSectionRow =
  | { readonly kind: 'item'; readonly key: string; readonly day: string; readonly item: ProjectedScheduleItem }
  | { readonly kind: 'empty-today'; readonly key: string; readonly day: string };

export interface AgendaDaySection {
  readonly day: string;
  readonly isToday: boolean;
  readonly data: readonly AgendaSectionRow[];
}

export interface BuildAgendaSectionsInput {
  readonly startDate: string;
  readonly endDate: string;
  readonly today: string;
  readonly items: readonly ProjectedScheduleItem[];
}

/**
 * Builds Agenda day sections across `[startDate, endDate]`:
 * - Skips empty days EXCEPT `today` (so today is always present with a sticky header).
 * - Places all-day events, Birthdays, and `Tasks calendar` rows at the top of each day.
 */
export function buildAgendaSections({
  startDate,
  endDate,
  today,
  items,
}: BuildAgendaSectionsInput): readonly AgendaDaySection[] {
  if (!isValidCivilDate(startDate) || !isValidCivilDate(endDate) || startDate > endDate) {
    return [];
  }

  const byDay = new Map<string, ProjectedScheduleItem[]>();
  for (const item of items) {
    if (item.lastDay < startDate || item.firstDay > endDate) {
      continue;
    }
    const clampedStart = item.firstDay < startDate ? startDate : item.firstDay;
    const clampedEnd = item.lastDay > endDate ? endDate : item.lastDay;
    for (let cursor = clampedStart; cursor && cursor <= clampedEnd; ) {
      let bucket = byDay.get(cursor);
      if (!bucket) {
        bucket = [];
        byDay.set(cursor, bucket);
      }
      bucket.push(item);
      if (cursor === clampedEnd) break;
      cursor = addCivilDays(cursor, 1);
    }
  }

  const sections: AgendaDaySection[] = [];
  for (let day = startDate; day && day <= endDate; ) {
    const dayItems = byDay.get(day);
    const isToday = day === today;
    if (dayItems && dayItems.length > 0) {
      const sorted = sortItemsForDay(dayItems);
      sections.push({
        day,
        isToday,
        data: sorted.map((item) => ({
          kind: 'item',
          key: `${day}::${item.key}`,
          day,
          item,
        })),
      });
    } else if (isToday) {
      sections.push({
        day,
        isToday: true,
        data: [{ kind: 'empty-today', key: `empty-today::${day}`, day }],
      });
    }
    if (day === endDate) break;
    day = addCivilDays(day, 1);
  }

  return sections;
}

/**
 * Returns true when Month cells should fall back from clipped titles to compact
 * colored bars at the largest accessibility text sizes.
 */
export function shouldUseMonthBarFallback(fontScale: number): boolean {
  return Number.isFinite(fontScale) && fontScale >= MONTH_ACCESSIBILITY_BAR_FONT_SCALE;
}

export interface MonthDayCell {
  readonly date: string;
  readonly dayNumber: number;
  readonly isCurrentMonth: boolean;
  readonly isToday: boolean;
  readonly items: readonly ProjectedScheduleItem[];
  readonly visibleItems: readonly ProjectedScheduleItem[];
  readonly overflowCount: number;
}

export interface MonthSpanningSegment {
  readonly item: ProjectedScheduleItem;
  /** 0-based inclusive start column within the 7-day week row. */
  readonly startCol: number;
  /** 0-based inclusive end column within the 7-day week row. */
  readonly endCol: number;
  /** 0-based vertical lane index (top to bottom), stable across week seams. */
  readonly lane: number;
  /** True when the item started before this week's first visible day. */
  readonly continuesStart: boolean;
  /** True when the item continues past this week's last visible day. */
  readonly continuesEnd: boolean;
}

export interface MonthWeekDayCell extends MonthDayCell {
  /** Top spanning lanes occupied on this day (0 when no visible spanning bar crosses it). */
  readonly reservedLanes: number;
  /** Single-day items rendered directly inside this day cell below any reserved spanning lanes. */
  readonly visibleSingleDayItems: readonly ProjectedScheduleItem[];
}

export interface MonthWeekRowLayout {
  readonly days: readonly MonthWeekDayCell[];
  readonly visibleSegments: readonly MonthSpanningSegment[];
  readonly maxVisibleLanes: number;
}

export interface LayoutMonthSpanningLanesOptions {
  /** Prior-week lane assignments keyed by `item.key` so continuing bars never swap lanes across week seams. */
  readonly preferredLanes?: ReadonlyMap<string, number>;
}

/**
 * Allocates stable vertical lanes for multi-day items spanning a single week row of `weekDays`.
 * Mirrors web `span-layout.ts`: continuing items from the prior week stay above newly starting
 * items at column 0 and preserve their prior relative lane order, while packing compactly into
 * freed lanes when earlier-week items end.
 */
export function layoutMonthSpanningLanes(
  items: readonly ProjectedScheduleItem[],
  weekDays: readonly string[],
  options?: LayoutMonthSpanningLanesOptions,
): readonly MonthSpanningSegment[] {
  if (weekDays.length === 0 || items.length === 0) {
    return [];
  }
  const firstVisible = weekDays[0]!;
  const lastVisible = weekDays[weekDays.length - 1]!;
  const preferredLanes = options?.preferredLanes;

  const candidates = items.flatMap((item, order) => {
    const startCol = weekDays.findIndex((day) => day >= item.firstDay);
    const afterCol = weekDays.findIndex((day) => day > item.lastDay);
    const endCol = (afterCol === -1 ? weekDays.length : afterCol) - 1;
    if (startCol === -1 || endCol < startCol) {
      return [];
    }
    return [
      {
        item,
        startCol,
        endCol,
        continuesStart: item.firstDay < firstVisible,
        continuesEnd: item.lastDay > lastVisible,
        order,
      },
    ];
  });

  candidates.sort((a, b) => {
    if (a.startCol !== b.startCol) return a.startCol - b.startCol;
    if (a.continuesStart !== b.continuesStart) return a.continuesStart ? -1 : 1;
    if (preferredLanes && a.continuesStart && b.continuesStart) {
      const prefA = preferredLanes.get(a.item.key);
      const prefB = preferredLanes.get(b.item.key);
      if (prefA !== undefined && prefB !== undefined && prefA !== prefB) {
        return prefA - prefB;
      }
    }
    const spanDiff = b.endCol - b.startCol - (a.endCol - a.startCol);
    if (spanDiff !== 0) return spanDiff;
    const firstDiff = a.item.firstDay.localeCompare(b.item.firstDay);
    if (firstDiff !== 0) return firstDiff;
    const startDiff = a.item.start.localeCompare(b.item.start);
    if (startDiff !== 0) return startDiff;
    return a.order - b.order;
  });

  const laneEnds: number[] = [];
  return candidates.map(({ item, startCol, endCol, continuesStart, continuesEnd }) => {
    const available = laneEnds.findIndex((lastEnd) => lastEnd < startCol);
    const lane = available === -1 ? laneEnds.length : available;
    laneEnds[lane] = endCol;
    return {
      item,
      startCol,
      endCol,
      lane,
      continuesStart,
      continuesEnd,
    };
  });
}

export interface BuildMonthGridWeeksInput {
  readonly anchorDate: string;
  readonly weekStart: CalendarWeekStart;
  readonly today: string;
  readonly items: readonly ProjectedScheduleItem[];
  /** Total vertical item slots per cell (including the optional `"+N more"` line). Defaults to 3. */
  readonly maxSlots?: number;
}

/**
 * Builds Month week rows with continuous multi-day spanning segments, stable cross-week
 * lane allocation, per-day lane reservation, single-day items, and accurate `+N` overflow
 * (never exceeding `maxSlots` rows per cell on phone or tablet).
 */
export function buildMonthWeekRows({
  anchorDate,
  weekStart,
  today,
  items,
  maxSlots = 3,
}: BuildMonthGridWeeksInput): readonly MonthWeekRowLayout[] {
  const anchorParts = parseCivilDate(anchorDate);
  if (!anchorParts) {
    return [];
  }
  const monthPrefix = formatCivilDateKey(anchorParts.year, anchorParts.month, 1).slice(0, 7);
  const gridDays = monthGridDays(anchorDate, weekStart);
  if (gridDays.length === 0) {
    return [];
  }
  const gridStart = gridDays[0]!;
  const gridEnd = gridDays[gridDays.length - 1]!;
  const slots = Math.max(1, Math.trunc(maxSlots));

  const byDay = new Map<string, ProjectedScheduleItem[]>();
  const singleDayByDay = new Map<string, ProjectedScheduleItem[]>();
  const multiDayItems: ProjectedScheduleItem[] = [];

  for (const item of items) {
    if (item.lastDay < gridStart || item.firstDay > gridEnd) {
      continue;
    }
    const isMultiDay = item.firstDay !== item.lastDay;
    if (isMultiDay) {
      multiDayItems.push(item);
    }
    const start = item.firstDay < gridStart ? gridStart : item.firstDay;
    const end = item.lastDay > gridEnd ? gridEnd : item.lastDay;
    for (let cursor = start; cursor && cursor <= end; ) {
      let bucket = byDay.get(cursor);
      if (!bucket) {
        bucket = [];
        byDay.set(cursor, bucket);
      }
      bucket.push(item);
      if (!isMultiDay) {
        let singleBucket = singleDayByDay.get(cursor);
        if (!singleBucket) {
          singleBucket = [];
          singleDayByDay.set(cursor, singleBucket);
        }
        singleBucket.push(item);
      }
      if (cursor === end) break;
      cursor = addCivilDays(cursor, 1);
    }
  }

  const weeks: MonthWeekRowLayout[] = [];
  let previousLanes = new Map<string, number>();

  for (let offset = 0; offset < gridDays.length; offset += 7) {
    const weekDates = gridDays.slice(offset, offset + 7);
    if (weekDates.length === 0) continue;
    const weekFirst = weekDates[0]!;
    const weekLast = weekDates[weekDates.length - 1]!;

    const weekMultiDay = multiDayItems.filter(
      (item) => item.firstDay <= weekLast && item.lastDay >= weekFirst,
    );
    const allSegments = layoutMonthSpanningLanes(weekMultiDay, weekDates, {
      preferredLanes: previousLanes,
    });

    const nextLanes = new Map<string, number>();
    for (const seg of allSegments) {
      if (seg.continuesEnd) {
        nextLanes.set(seg.item.key, seg.lane);
      }
    }
    previousLanes = nextLanes;

    // If any segment in the bottommost slot (`lane === slots - 1`) covers a day that also has
    // additional single-day items or hidden spanning lanes, reserve that bottom slot for "+N more"
    // so the cell never overflows `slots` vertical rows.
    let maxSpanLanes = slots;
    if (slots > 1) {
      const hasOverflowAtBottomLane = allSegments.some((seg) => {
        if (seg.lane !== slots - 1) return false;
        for (let col = seg.startCol; col <= seg.endCol; col += 1) {
          const day = weekDates[col]!;
          const hasSingleDay = (singleDayByDay.get(day)?.length ?? 0) > 0;
          if (hasSingleDay) return true;
          const hasDeeperSpan = allSegments.some(
            (other) => other.lane >= slots && other.startCol <= col && other.endCol >= col,
          );
          if (hasDeeperSpan) return true;
        }
        return false;
      });
      if (hasOverflowAtBottomLane) {
        maxSpanLanes = slots - 1;
      }
    }

    const visibleSegments = allSegments.filter((seg) => seg.lane < maxSpanLanes);
    const hiddenSegments = allSegments.filter((seg) => seg.lane >= maxSpanLanes);

    const days: MonthWeekDayCell[] = weekDates.map((date, col) => {
      const parsed = parseCivilDate(date);
      const dayItems = sortItemsForDay(byDay.get(date) ?? []);
      const singleDayItems = sortItemsForDay(singleDayByDay.get(date) ?? []);

      let reservedLanes = 0;
      for (const seg of visibleSegments) {
        if (seg.startCol <= col && seg.endCol >= col) {
          reservedLanes = Math.max(reservedLanes, seg.lane + 1);
        }
      }

      let hiddenSpanningCount = 0;
      for (const seg of hiddenSegments) {
        if (seg.startCol <= col && seg.endCol >= col) {
          hiddenSpanningCount += 1;
        }
      }

      const remainingSlots = Math.max(0, slots - reservedLanes);
      const needsOverflowLine =
        hiddenSpanningCount > 0 || singleDayItems.length > remainingSlots;
      const singleDayBudget = needsOverflowLine
        ? Math.max(0, slots - 1 - reservedLanes)
        : remainingSlots;
      const visibleSingleDayItems = singleDayItems.slice(0, singleDayBudget);
      const hiddenSingleDayCount = Math.max(0, singleDayItems.length - visibleSingleDayItems.length);
      const overflowCount = hiddenSpanningCount + hiddenSingleDayCount;

      // Also populate bar-fallback `visibleItems` (for accessibility fontScale >= 1.5 mode)
      let fallbackVisibleCount = dayItems.length;
      if (dayItems.length > slots) {
        fallbackVisibleCount = Math.max(1, slots - 1);
      }
      const visibleItems = dayItems.slice(0, fallbackVisibleCount);

      return {
        date,
        dayNumber: parsed?.day ?? Number(date.slice(8, 10)),
        isCurrentMonth: date.startsWith(monthPrefix),
        isToday: date === today,
        items: dayItems,
        visibleItems,
        reservedLanes,
        visibleSingleDayItems,
        overflowCount,
      };
    });

    const maxVisibleLanes = visibleSegments.reduce((acc, seg) => Math.max(acc, seg.lane + 1), 0);
    weeks.push({ days, visibleSegments, maxVisibleLanes });
  }

  return weeks;
}

/**
 * Builds the 7-column week rows for the Month grid covering `anchorDate`'s month.
 */
export function buildMonthGridWeeks({
  anchorDate,
  weekStart,
  today,
  items,
  maxSlots = 3,
}: BuildMonthGridWeeksInput): readonly (readonly MonthDayCell[])[] {
  const anchorParts = parseCivilDate(anchorDate);
  if (!anchorParts) {
    return [];
  }
  const monthPrefix = formatCivilDateKey(anchorParts.year, anchorParts.month, 1).slice(0, 7);
  const gridDays = monthGridDays(anchorDate, weekStart);
  if (gridDays.length === 0) {
    return [];
  }
  const gridStart = gridDays[0]!;
  const gridEnd = gridDays[gridDays.length - 1]!;
  const slots = Math.max(1, Math.trunc(maxSlots));

  const byDay = new Map<string, ProjectedScheduleItem[]>();
  for (const item of items) {
    if (item.lastDay < gridStart || item.firstDay > gridEnd) {
      continue;
    }
    const start = item.firstDay < gridStart ? gridStart : item.firstDay;
    const end = item.lastDay > gridEnd ? gridEnd : item.lastDay;
    for (let cursor = start; cursor && cursor <= end; ) {
      let bucket = byDay.get(cursor);
      if (!bucket) {
        bucket = [];
        byDay.set(cursor, bucket);
      }
      bucket.push(item);
      if (cursor === end) break;
      cursor = addCivilDays(cursor, 1);
    }
  }

  const cells: MonthDayCell[] = gridDays.map((date) => {
    const parsed = parseCivilDate(date);
    const dayItems = sortItemsForDay(byDay.get(date) ?? []);
    let visibleCount = dayItems.length;
    if (dayItems.length > slots) {
      visibleCount = Math.max(1, slots - 1);
    }
    const visibleItems = dayItems.slice(0, visibleCount);
    const overflowCount = Math.max(0, dayItems.length - visibleItems.length);
    return {
      date,
      dayNumber: parsed?.day ?? Number(date.slice(8, 10)),
      isCurrentMonth: date.startsWith(monthPrefix),
      isToday: date === today,
      items: dayItems,
      visibleItems,
      overflowCount,
    };
  });

  const weeks: MonthDayCell[][] = [];
  for (let i = 0; i < cells.length; i += 7) {
    weeks.push(cells.slice(i, i + 7));
  }
  return weeks;
}

/* -------------------------------------------------------------------------- */
/* Day / Week time-grid overlap layout & Sync Connection attention helpers    */
/* -------------------------------------------------------------------------- */

const MINUTES_PER_DAY = 24 * 60;
const MIN_TIMED_BLOCK_MINUTES = 30;

export interface TimedGridBlock {
  readonly item: ProjectedEventItem | ProjectedTaskItem;
  readonly startMinutes: number;
  readonly endMinutes: number;
  readonly column: number;
  readonly columnCount: number;
}

function wallClockMinutes(wall: string): number {
  if (wall.length < 16) {
    return 0;
  }
  const hour = Number(wall.slice(11, 13));
  const minute = Number(wall.slice(14, 16));
  if (!Number.isFinite(hour) || !Number.isFinite(minute)) {
    return 0;
  }
  return Math.max(0, Math.min(MINUTES_PER_DAY, hour * 60 + minute));
}

/**
 * Splits items for a single day into all-day/multi-day strip items (including
 * Birthdays and all-day Tasks) vs. single-day timed items placed on the 24h grid.
 */
export function isAllDayStripItem(item: ProjectedScheduleItem): boolean {
  return item.kind === 'birthday' || item.allDay || item.firstDay !== item.lastDay;
}

/**
 * Computes non-overlapping horizontal columns for single-day timed events and
 * timed `Tasks calendar` items on `day`, clustering overlapping spans into
 * connected components so sibling blocks divide available column width evenly.
 */
export function layoutTimedGridItems(
  items: readonly ProjectedScheduleItem[],
  day: string,
): readonly TimedGridBlock[] {
  if (!isValidCivilDate(day)) {
    return [];
  }

  const timed: {
    readonly item: ProjectedEventItem | ProjectedTaskItem;
    readonly startMinutes: number;
    readonly endMinutes: number;
  }[] = [];

  for (const item of items) {
    if (item.kind === 'birthday' || isAllDayStripItem(item)) {
      continue;
    }
    if (item.firstDay !== day) {
      continue;
    }
    const startMinutes = Math.min(MINUTES_PER_DAY - 1, wallClockMinutes(item.start));
    const rawEnd =
      item.end.slice(0, 10) === day ? wallClockMinutes(item.end) : MINUTES_PER_DAY;
    const endMinutes = Math.min(
      MINUTES_PER_DAY,
      Math.max(startMinutes + MIN_TIMED_BLOCK_MINUTES, rawEnd),
    );
    timed.push({ item, startMinutes, endMinutes });
  }

  timed.sort(
    (a, b) =>
      a.startMinutes - b.startMinutes ||
      b.endMinutes - a.endMinutes ||
      a.item.title.localeCompare(b.item.title) ||
      a.item.key.localeCompare(b.item.key),
  );

  const result: TimedGridBlock[] = [];
  let clusterStart = 0;
  let clusterMaxEnd = -1;

  const flushCluster = (startIdx: number, endIdx: number) => {
    const columnEnds: number[] = [];
    const assigned: {
      readonly entry: (typeof timed)[number];
      readonly column: number;
    }[] = [];

    for (let i = startIdx; i < endIdx; i += 1) {
      const entry = timed[i]!;
      let col = columnEnds.findIndex((endMin) => endMin <= entry.startMinutes);
      if (col === -1) {
        col = columnEnds.length;
        columnEnds.push(entry.endMinutes);
      } else {
        columnEnds[col] = entry.endMinutes;
      }
      assigned.push({ entry, column: col });
    }

    const columnCount = Math.max(1, columnEnds.length);
    for (const { entry, column } of assigned) {
      result.push({
        item: entry.item,
        startMinutes: entry.startMinutes,
        endMinutes: entry.endMinutes,
        column,
        columnCount,
      });
    }
  };

  for (let i = 0; i < timed.length; i += 1) {
    const entry = timed[i]!;
    if (i === clusterStart) {
      clusterMaxEnd = entry.endMinutes;
      continue;
    }
    if (entry.startMinutes < clusterMaxEnd) {
      clusterMaxEnd = Math.max(clusterMaxEnd, entry.endMinutes);
    } else {
      flushCluster(clusterStart, i);
      clusterStart = i;
      clusterMaxEnd = entry.endMinutes;
    }
  }
  if (clusterStart < timed.length) {
    flushCluster(clusterStart, timed.length);
  }

  return result;
}

function isSyncConnectionRunning(connection: CalendarSyncConnection): boolean {
  return connection.job_status === 'queued' || connection.job_status === 'running';
}

function hasFailingFollowedCollection(connection: CalendarSyncConnection): boolean {
  return Boolean(
    connection.collections?.some(
      (collection) =>
        collection.followed &&
        (collection.state === 'error' || collection.state === 'empty_guard'),
    ),
  );
}

/**
 * Returns true when a Sync Connection needs the User's attention and should show
 * a warning icon in the Calendar `App Drawer` (matching web `sidebar-sync.ts`).
 */
export function syncConnectionNeedsAttention(connection: CalendarSyncConnection): boolean {
  if (connection.state === 'reauthorization_required') {
    return true;
  }
  if ((connection.conflicts ?? 0) > 0) {
    return true;
  }
  if (isSyncConnectionRunning(connection)) {
    return false;
  }
  return (
    connection.state === 'error' ||
    connection.state === 'empty_guard' ||
    connection.job_status === 'failed' ||
    hasFailingFollowedCollection(connection)
  );
}

/** Concise reason describing why a Sync Connection needs attention. */
export function syncAttentionReason(connection: CalendarSyncConnection): string {
  if (connection.state === 'reauthorization_required') {
    return 'Reauthorize to resume sync';
  }
  if (connection.state === 'empty_guard') {
    return 'Empty feed · events kept';
  }
  if (connection.state === 'error' || connection.job_status === 'failed') {
    return 'Sync failed';
  }
  const conflicts = connection.conflicts ?? 0;
  if (conflicts > 0) {
    return `${conflicts} ${conflicts === 1 ? 'conflict' : 'conflicts'} to review`;
  }
  if (
    connection.collections?.some(
      (collection) => collection.followed && collection.state === 'empty_guard',
    )
  ) {
    return 'Reported empty · events kept';
  }
  return 'Sync needs attention';
}

export interface CalendarSyncBannerInfo {
  readonly conflictCount: number;
  readonly attentionCount: number;
  readonly headline: string;
  readonly detail: string;
  readonly connectionId?: string;
}

/**
 * Summarizes Calendar sync conflicts and connection errors into a non-blocking
 * banner linking to web Settings -> Calendar & Contacts, or `null` when healthy.
 */
export function deriveCalendarSyncBanner(
  connections: readonly CalendarSyncConnection[],
): CalendarSyncBannerInfo | null {
  let conflictCount = 0;
  let attentionCount = 0;
  let firstProblemId: string | undefined;
  let firstDetail: string | undefined;

  for (const conn of connections) {
    const conflicts = conn.conflicts ?? 0;
    const needsOtherAttention =
      conn.state === 'reauthorization_required' ||
      (!isSyncConnectionRunning(conn) &&
        (conn.state === 'error' ||
          conn.state === 'empty_guard' ||
          conn.job_status === 'failed' ||
          hasFailingFollowedCollection(conn)));

    if (conflicts > 0) {
      conflictCount += conflicts;
      firstProblemId ??= conn.id;
    }
    if (needsOtherAttention) {
      attentionCount += 1;
      firstProblemId ??= conn.id;
      if (!firstDetail && conn.detail?.trim()) {
        firstDetail = conn.detail.trim();
      }
    }
  }

  if (conflictCount === 0 && attentionCount === 0) {
    return null;
  }

  const singleProblem =
    connections.filter((conn) => syncConnectionNeedsAttention(conn)).length === 1;
  const connectionId = singleProblem ? firstProblemId : undefined;

  if (conflictCount > 0 && attentionCount > 0) {
    return {
      conflictCount,
      attentionCount,
      headline: `${conflictCount} sync ${conflictCount === 1 ? 'conflict' : 'conflicts'} & ${attentionCount} sync ${attentionCount === 1 ? 'issue' : 'issues'}`,
      detail: 'Open web Settings → Calendar & Contacts to review.',
      connectionId,
    };
  }

  if (conflictCount > 0) {
    return {
      conflictCount,
      attentionCount: 0,
      headline: `${conflictCount} sync ${conflictCount === 1 ? 'conflict' : 'conflicts'} need review`,
      detail: 'Open web Settings → Calendar & Contacts to resolve.',
      connectionId,
    };
  }

  return {
    conflictCount: 0,
    attentionCount,
    headline:
      attentionCount === 1
        ? 'Calendar sync connection needs attention'
        : `${attentionCount} calendar sync connections need attention`,
    detail: firstDetail ?? 'Open web Settings → Calendar & Contacts to reconnect.',
    connectionId,
  };
}

/**
 * Builds a strictly HTTPS-validated URL to web `Settings → Calendar & Contacts`
 * (optionally deep-linking to a specific Sync Connection). Rejects `http:`,
 * `javascript:`, embedded credentials, and malformed URLs.
 */
export function buildCalendarSyncSettingsUrl(
  instanceUrl: string | null | undefined,
  connectionId?: string | null,
): string | null {
  const trimmed = instanceUrl?.trim();
  if (!trimmed) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    return null;
  }
  const cleanId = connectionId?.trim();
  if (cleanId) {
    return `${parsed.origin}/settings/calendar-contacts/${encodeURIComponent(cleanId)}`;
  }
  return `${parsed.origin}/settings/calendar-contacts`;
}
