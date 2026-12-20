import type { components } from '../api/schema';
import type { Task } from '../tasks/api/types';
import {
  addDays,
  addMonths,
  civilDate,
  firstOfWeek,
  formatDate,
  isValidCivilDate,
  monthDays,
} from '../lib/civil-date';
import {
  formatMinutesOfDay,
  formatTime,
  getDateTimePreferences,
  resolveTimeZone,
  toStrictWallClock,
  type DateFormat,
  type TimeFormat,
  type WeekStart,
} from '../lib/date-time';

export { addDays, addMonths, formatDate, monthDays };
export type { DateFormat, TimeFormat, WeekStart };

export const calendarViews = ['day', 'work-week', 'week', 'month', 'agenda', '3day'] as const;
export type CalendarView = typeof calendarViews[number];
/** The views each screen size offers: a phone shows three days where a desktop shows a week or work week. */
export const desktopViews = ['day', 'work-week', 'week', 'month', 'agenda'] as const satisfies readonly CalendarView[];
export const phoneViews = ['agenda', 'day', '3day', 'month'] as const satisfies readonly CalendarView[];
export type CalendarSearch = {
  date?: string;
  view?: CalendarView;
  trash?: true;
  q?: string;
  event?: string;
  occurrence?: string;
  occurrenceDate?: string;
};
export type CalendarResource = components['schemas']['CalendarResource'];
export type CalendarEvent = components['schemas']['CalendarEventResource'];
export type BirthdayOccurrence = components['schemas']['BirthdayOccurrence'];
export type CalendarTask = Task;

const minutesPerDay = 24 * 60;

export function validateCalendarSearch({ date, view, trash, q, event, occurrence, occurrenceDate }: Record<string, unknown>): CalendarSearch {
  const query = typeof q === 'number' && Number.isSafeInteger(q) ? String(q) : q;
  const linked = typeof event === 'string' && event.length <= 64;
  const isTrash = trash === true || trash === '1' || trash === 'true' || trash === 1;
  return {
    ...(isValidCivilDate(date) && { date }),
    ...(typeof view === 'string' && calendarViews.includes(view as CalendarView) && { view: view as CalendarView }),
    ...(isTrash && { trash: true as const }),
    ...(typeof query === 'string' && query && { q: query.slice(0, 1024) }),
    ...(linked && { event }),
    ...(linked && typeof occurrence === 'string' && occurrence.length <= 35 && { occurrence }),
    ...(linked && isValidCivilDate(occurrenceDate) && { occurrenceDate }),
  };
}

// Monday of the work week for `date`. Weekdays map to their own Mon–Fri week;
// Saturday (+2) and Sunday (+1) advance to the upcoming work week.
function firstOfWorkWeek(date: string) {
  const weekDay = civilDate(date).getUTCDay();
  if (weekDay === 6) return addDays(date, 2);
  if (weekDay === 0) return addDays(date, 1);
  return addDays(date, -(weekDay - 1));
}

export function visibleDays(date: string, view: CalendarView, weekStart: WeekStart) {
  if (view === 'day') return [date];
  if (view === 'month') return monthDays(date, weekStart);
  if (view === '3day') return [date, addDays(date, 1), addDays(date, 2)];
  if (view === 'work-week') {
    const first = firstOfWorkWeek(date);
    return [...new Set(Array.from({ length: 5 }, (_, index) => addDays(first, index)))];
  }
  const first = view === 'week' ? firstOfWeek(date, weekStart) : date;
  return [...new Set(Array.from({ length: 7 }, (_, index) => addDays(first, index)))];
}

export function stepDate(date: string, view: CalendarView, direction: -1 | 1) {
  if (view === 'month') return addMonths(date, direction);
  return addDays(date, direction * (view === 'day' ? 1 : view === '3day' ? 3 : 7));
}

/** Where clicking Today lands: on a weekend in Work Week, the upcoming Monday. */
export function todayForView(today: string, view: CalendarView) {
  if (view !== 'work-week') return today;
  const weekDay = civilDate(today).getUTCDay();
  return weekDay === 0 || weekDay === 6 ? firstOfWorkWeek(today) : today;
}

export function preferredCalendarClock(preferred: string | undefined, browserZone: string) {
  const zone = resolveTimeZone(preferred, browserZone);
  return { ...createCalendarClock(zone), zone };
}

export function createCalendarClock(zone: string) {
  new Intl.DateTimeFormat('en-US', { timeZone: zone });
  function wallClock(instant: Date) {
    return toStrictWallClock(instant, zone);
  }
  return {
    wallClock,
    project: (value: string) => (value.endsWith('Z') ? wallClock(new Date(value)) : value),
  };
}

export function formatMinutes(minutes: number, format: TimeFormat) {
  return formatMinutesOfDay(minutes, { timeFormat: format });
}

export function wallMinutes(value: string) {
  return Number(value.slice(11, 13)) * 60 + Number(value.slice(14, 16)) + Number(value.slice(17, 19)) / 60;
}

export type ScheduledEvent = {
  event: CalendarEvent;
  calendar: CalendarResource;
  start: string;
  end: string;
  firstDay: string;
  lastDay: string;
  allDay: boolean;
};

type ScheduledBirthday = Omit<ScheduledEvent, 'event' | 'calendar' | 'allDay'> & {
  contactID: string;
  event: Pick<CalendarEvent, 'id' | 'summary' | 'start' | 'start_zone' | 'end_zone'>;
  calendar: Pick<CalendarResource, 'name' | 'color'>;
  allDay: true;
};

export type ScheduledTask = Omit<ScheduledEvent, 'event' | 'calendar'> & {
  kind: 'task';
  task: CalendarTask;
  event: Pick<CalendarEvent, 'id' | 'summary' | 'start' | 'start_zone' | 'end_zone'>;
  calendar: Pick<CalendarResource, 'name' | 'color'>;
  done: boolean;
  overdue: boolean;
};

export type ScheduleItem = ScheduledEvent | ScheduledBirthday | ScheduledTask;

export function isScheduledTask(item: ScheduleItem): item is ScheduledTask {
  return 'kind' in item && item.kind === 'task';
}

export function isScheduledEvent(item: ScheduleItem): item is ScheduledEvent {
  return !('contactID' in item) && !isScheduledTask(item);
}

export const birthdaysCalendar = { name: 'Birthdays', color: '#a855f7' };
export const tasksCalendar = { name: 'Tasks', color: '#0891b2' };

function isTaskDoneOn(task: CalendarTask, today: string): boolean {
  if (!task.completed_at) return false;
  if (task.return_date && today && task.return_date <= today) return false;
  return true;
}

function completedDayInZone(completedAt: string | undefined, project: (value: string) => string): string {
  if (!completedAt) return '';
  const parsed = new Date(completedAt);
  if (Number.isNaN(parsed.getTime())) return '';
  return project(parsed.toISOString()).slice(0, 10);
}

export function scheduleEvents(
  events: CalendarEvent[], calendars: CalendarResource[], project: (value: string) => string,
  birthdays: BirthdayOccurrence[] = [], tasks: CalendarTask[] = [], today = '',
) {
  const visible = new Map(calendars.filter((calendar) => !calendar.hidden).map((calendar) => [calendar.id, calendar]));
  const scheduled = events.flatMap((event): ScheduleItem[] => {
    const calendar = visible.get(event.calendar_id);
    if (!calendar) return [];
    const start = project(event.start);
    const end = project(event.end || event.start);
    const firstDay = start.slice(0, 10);
    const allDay = event.start.length === 10;
    const endDay = end.slice(0, 10);
    // Midnight and all-day bounds are exclusive. A point event still
    // occupies its start day, including when it starts at midnight.
    const endsAtDayBoundary = allDay || end.slice(11) === '00:00:00';
    const lastDay = endDay > firstDay && endsAtDayBoundary ? addDays(endDay, -1) : endDay;
    return [{ event, calendar, start, end, firstDay, lastDay: lastDay < firstDay ? firstDay : lastDay, allDay }];
  });
  for (const { contact_id: contactID, summary, date: start } of birthdays) {
    scheduled.push({
      contactID, event: { id: contactID, summary, start }, calendar: birthdaysCalendar,
      start, end: addDays(start, 1), firstDay: start, lastDay: start, allDay: true,
    });
  }
  for (const task of tasks) {
    if (!task.due_date || task.archived_at || task.deleted_at) continue;
    // A finished repeating task waiting for its next occurrence does not appear until return_date arrives.
    if (task.completed_at && task.return_date && today && task.return_date > today) continue;
    const done = isTaskDoneOn(task, today);
    if (done) {
      if (!today || completedDayInZone(task.completed_at, project) !== today) continue;
    }
    const dueTime = task.due_time?.trim() || '';
    const allDay = dueTime === '';
    const start = allDay ? task.due_date : `${task.due_date}T${dueTime}:00`;
    const end = allDay ? addDays(task.due_date, 1) : start;
    const overdue = !done && today !== '' && task.due_date < today;
    scheduled.push({
      kind: 'task',
      task,
      event: { id: task.id, summary: task.title, start },
      calendar: tasksCalendar,
      start,
      end,
      firstDay: task.due_date,
      lastDay: task.due_date,
      allDay,
      done,
      overdue,
    });
  }
  return scheduled.sort((a, b) => a.start.localeCompare(b.start) || a.event.start.localeCompare(b.event.start));
}

export function eventTimeLabel(item: ScheduleItem, format: TimeFormat) {
  if (item.allDay) return 'All day';
  const start = formatMinutes(wallMinutes(item.start), format);
  if (item.start === item.end) return start;
  const end = formatMinutes(wallMinutes(item.end), format);
  if (item.firstDay === item.end.slice(0, 10)) return start + ' – ' + end;
  const options = { month: 'short', day: 'numeric' } as const;
  return `${formatDate(item.firstDay, options)}, ${start} – ${formatDate(item.end.slice(0, 10), options)}, ${end}`;
}

function timeParts(minutes: number, format: TimeFormat) {
  const clock = new Date(0);
  clock.setUTCMinutes(minutes);
  const parts = new Intl.DateTimeFormat(undefined, {
    hour: 'numeric', minute: '2-digit', hourCycle: format === '24h' ? 'h23' : 'h12', timeZone: 'UTC',
  }).formatToParts(clock);
  const period = parts.find(({ type }) => type === 'dayPeriod')?.value ?? '';
  const onTheHour = minutes % 60 === 0 && format === '12h';
  const time = parts.filter(({ type }, index) => type !== 'dayPeriod' && !(onTheHour && (type === 'minute' || parts[index + 1]?.type === 'minute')))
    .map(({ value }) => value).join('').trim();
  return { time, period };
}

/** A short range for event cards: "10–11:30 AM", "11:30 AM–1 PM", "09:00–10:30". */
export function compactTimeRange(startMinutes: number, endMinutes: number, format: TimeFormat) {
  const start = timeParts(startMinutes, format);
  if (endMinutes === startMinutes) return [start.time, start.period].filter(Boolean).join(' ');
  const end = timeParts(endMinutes % minutesPerDay, format);
  const tail = end.period ? ' ' + end.period : '';
  if (start.period === end.period) return start.time + '–' + end.time + tail;
  return start.time + ' ' + start.period + '–' + end.time + tail;
}

/** The card label for a timed event that starts and ends on one day; the full label otherwise. */
export function eventCardTime(item: ScheduleItem, format: TimeFormat) {
  if (item.allDay || item.firstDay !== item.end.slice(0, 10)) return eventTimeLabel(item, format);
  return compactTimeRange(wallMinutes(item.start), wallMinutes(item.end), format);
}

export function eventDayLabel(item: ScheduleItem) {
  const options = { month: 'short', day: 'numeric' } as const;
  const first = formatDate(item.firstDay, options);
  return item.firstDay === item.lastDay ? first : first + ' – ' + formatDate(item.lastDay, options);
}

// Events that start within this many minutes of each other sit side by side.
// A later event nests over the earlier one instead, so both titles stay readable.
const sideBySideMinutes = 30;

export function layoutTimedEvents<T extends ScheduleItem>(events: T[]) {
  type Group = { columns: number };
  const blocks = events.map((item) => {
    const start = wallMinutes(item.start);
    const end = item.firstDay === item.end.slice(0, 10) ? wallMinutes(item.end) : minutesPerDay;
    // A minimum card height keeps short and zero-duration events legible.
    return { item, start, end: Math.min(minutesPerDay, Math.max(start + 30, end)), column: 0, columns: 1, indent: 0, group: { columns: 1 } as Group };
  });
  for (const [index, block] of blocks.entries()) {
    const active = blocks.slice(0, index).filter((prior) => prior.end > block.start);
    const close = active.filter((prior) => block.start - prior.start < sideBySideMinutes);
    if (close.length) {
      const { group, indent } = close[0]!;
      const taken = new Set(active.filter((prior) => prior.group === group).map(({ column }) => column));
      let column = 0;
      while (taken.has(column)) column++;
      block.group = group;
      block.indent = indent;
      block.column = column;
      group.columns = Math.max(group.columns, column + 1);
    } else if (active.length) {
      block.indent = Math.max(...active.map(({ indent }) => indent)) + 1;
    }
  }
  return blocks.map(({ group, ...block }) => ({ ...block, columns: group.columns }));
}

export function layoutDayStrips(events: ScheduleItem[], days: string[]) {
  const rowEnds: number[] = [];
  return events.filter((item) => item.allDay || item.firstDay !== item.lastDay).flatMap((item) => {
    const start = days.findIndex((day) => day >= item.firstDay);
    const after = days.findIndex((day) => day > item.lastDay);
    const end = (after === -1 ? days.length : after) - 1;
    if (start === -1 || end < start) return [];
    const available = rowEnds.findIndex((last) => last < start);
    const row = available === -1 ? rowEnds.length : available;
    rowEnds[row] = end;
    return [{ item, start, end, row }];
  });
}

function wallDate(wall: string) {
  return new Date(wall.length === 10 ? wall + 'T00:00:00Z' : wall.slice(0, 19) + 'Z');
}

/**
 * An event's range for its popover, in two lines: the day and the times.
 * "Tuesday, March 9" and "10:00 – 11:30 AM"; a range over several days
 * names both ends on one line.
 */
export function eventRange(start: string, end: string, format: TimeFormat, dateFormat?: DateFormat) {
  const { day, time } = rangeParts(start, end, format, dateFormat ?? getDateTimePreferences().dateFormat);
  // Intl spaces its ranges with thin and narrow spaces; plain ones read the same and search simply.
  const plain = (text: string) => text.replace(/[\u2009\u202f\u00a0]/g, ' ');
  return { day: plain(day), time: plain(time) };
}

function rangeParts(start: string, end: string, format: TimeFormat, dateFormat: DateFormat) {
  const day = { weekday: 'long', month: 'long', day: 'numeric' } as const;
  const clock = { hour: format === '24h' ? '2-digit' : 'numeric', minute: '2-digit', hourCycle: format === '24h' ? 'h23' : 'h12' } as const;
  const utc = { timeZone: 'UTC' } as const;
  if (start.length === 10) {
    const last = end.length === 10 && end > addDays(start, 1) ? addDays(end, -1) : start;
    if (last === start) return { day: formatDate(start, day, dateFormat), time: 'All day' };
    if (dateFormat !== 'auto') {
      return { day: `${formatDate(start, day, dateFormat)} – ${formatDate(last, day, dateFormat)}`, time: 'All day' };
    }
    return { day: new Intl.DateTimeFormat(undefined, { ...day, ...utc }).formatRange(wallDate(start), wallDate(last)), time: 'All day' };
  }
  const endsNextMidnight = end.slice(0, 10) === addDays(start.slice(0, 10), 1) && end.slice(11, 19) === '00:00:00';
  if (!end || end.slice(0, 10) === start.slice(0, 10) || endsNextMidnight) {
    const times = new Intl.DateTimeFormat(undefined, { ...clock, ...utc });
    const time = !end || end === start ? times.format(wallDate(start))
      : endsNextMidnight ? times.format(wallDate(start)) + ' – ' + formatMinutes(0, format)
        : times.formatRange(wallDate(start), wallDate(end));
    return { day: formatDate(start.slice(0, 10), day, dateFormat), time };
  }
  if (dateFormat !== 'auto') {
    const compact = { month: 'short', day: 'numeric' } as const;
    const startLabel = `${formatDate(start.slice(0, 10), compact, dateFormat)}, ${formatTime(start, { timeFormat: format })}`;
    const endLabel = `${formatDate(end.slice(0, 10), compact, dateFormat)}, ${formatTime(end, { timeFormat: format })}`;
    return { day: `${startLabel} – ${endLabel}`, time: '' };
  }
  return { day: new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', ...clock, ...utc }).formatRange(wallDate(start), wallDate(end)), time: '' };
}
