import {
  addDays, birthdaysCalendar, isScheduledTask, tasksCalendar, wallMinutes,
  type BirthdayOccurrence, type CalendarEvent, type CalendarResource, type CalendarTask, type ScheduleItem,
} from './dates';

const minutesPerDay = 24 * 60;
const sideBySideMinutes = 30;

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

/** Stable key identifying one calendar event, occurrence, birthday, or task on the schedule grid. */
export function scheduleItemKey(item: ScheduleItem): string {
  if ('contactID' in item) return item.contactID + '/' + item.firstDay;
  if (isScheduledTask(item)) return 'task/' + item.task.id;
  const { event } = item;
  return event.recurrence_id ? event.id + '/' + event.recurrence_id : event.id;
}

export type SpanningSegment = {
  item: ScheduleItem;
  /** 0-based inclusive start column within `days`. */
  start: number;
  /** 0-based inclusive end column within `days`. */
  end: number;
  /** 0-based vertical lane index (top to bottom). */
  row: number;
  /** True when the item started before `days[0]`. */
  continuesStart: boolean;
  /** True when the item continues past `days[days.length - 1]`. */
  continuesEnd: boolean;
};

/**
 * Allocates stable vertical lanes for items spanning across a row of `days`.
 * Shared by Week/Day/Work-Week all-day strips and Month view week rows.
 */
export function layoutSpanningLanes(
  items: ScheduleItem[],
  days: string[],
  options?: {
    preferredRows?: ReadonlyMap<string, number>;
    keyOf?: (item: ScheduleItem) => string;
  },
): SpanningSegment[] {
  if (!days.length) return [];
  const firstVisible = days[0]!;
  const lastVisible = days.at(-1)!;
  const { preferredRows, keyOf } = options ?? {};

  const candidates = items.flatMap((item, order) => {
    const start = days.findIndex((day) => day >= item.firstDay);
    const after = days.findIndex((day) => day > item.lastDay);
    const end = (after === -1 ? days.length : after) - 1;
    if (start === -1 || end < start) return [];
    return [{
      item,
      start,
      end,
      continuesStart: item.firstDay < firstVisible,
      continuesEnd: item.lastDay > lastVisible,
      order,
    }];
  });

  candidates.sort((a, b) => {
    if (a.start !== b.start) return a.start - b.start;
    // Continuing items from the prior week stay above newly starting items at column 0
    // and preserve their prior relative lane order so bars never jump lanes across week seams.
    if (a.continuesStart !== b.continuesStart) return a.continuesStart ? -1 : 1;
    if (preferredRows && keyOf && a.continuesStart && b.continuesStart) {
      const prefA = preferredRows.get(keyOf(a.item));
      const prefB = preferredRows.get(keyOf(b.item));
      if (prefA !== undefined && prefB !== undefined && prefA !== prefB) {
        return prefA - prefB;
      }
    }
    const spanDiff = (b.end - b.start) - (a.end - a.start);
    if (spanDiff !== 0) return spanDiff;
    const firstDiff = a.item.firstDay.localeCompare(b.item.firstDay);
    if (firstDiff !== 0) return firstDiff;
    return a.order - b.order;
  });

  const rowEnds: number[] = [];
  return candidates.map(({ item, start, end, continuesStart, continuesEnd }) => {
    const available = rowEnds.findIndex((last) => last < start);
    const row = available === -1 ? rowEnds.length : available;
    rowEnds[row] = end;
    return { item, start, end, row, continuesStart, continuesEnd };
  });
}

/** Lays out all-day and multi-day strips across Week/Day/Work-Week/3-Day grids. */
export function layoutDayStrips(events: ScheduleItem[], days: string[]): SpanningSegment[] {
  return layoutSpanningLanes(
    events.filter((item) => item.allDay || item.firstDay !== item.lastDay),
    days,
  );
}

/** Maximum visible item rows per day in desktop Month view before "+N more" overflow. */
export const MAX_MONTH_VISIBLE_ROWS = 4;

export type MonthDayLayout = {
  day: string;
  /** Number of top spanning lanes occupied on this day (0 when no visible spanning bar crosses it). */
  reservedLanes: number;
  /** Single-day items rendered directly inside this day cell below any reserved spanning lanes. */
  visibleSingleDay: ScheduleItem[];
  /** Number of items hidden on this day (both overflowing spanning lanes and overflowing single-day items). */
  overflowCount: number;
  /** Every item covering this day (multi-day and single-day) for overflow popovers and phone marks. */
  allItems: ScheduleItem[];
};

export type MonthWeekLayout = {
  days: string[];
  visibleSegments: SpanningSegment[];
  dayCells: MonthDayLayout[];
};

/**
 * Splits Month `days` into 7-day week rows with continuous multi-day spanning
 * segments, per-day lane reservation, single-day items, and graceful +N overflow.
 */
export function layoutMonthWeeks(
  events: ScheduleItem[],
  days: string[],
  maxVisibleRows = MAX_MONTH_VISIBLE_ROWS,
): MonthWeekLayout[] {
  const weeks: MonthWeekLayout[] = [];
  let previousRows = new Map<string, number>();

  for (let offset = 0; offset < days.length; offset += 7) {
    const weekDays = days.slice(offset, offset + 7);
    if (!weekDays.length) continue;
    const weekFirst = weekDays[0]!;
    const weekLast = weekDays.at(-1)!;

    const multiDay = events.filter(
      (item) => item.firstDay !== item.lastDay && item.firstDay <= weekLast && item.lastDay >= weekFirst,
    );
    const allSegments = layoutSpanningLanes(multiDay, weekDays, {
      preferredRows: previousRows,
      keyOf: scheduleItemKey,
    });

    const nextRows = new Map<string, number>();
    for (const seg of allSegments) {
      if (seg.continuesEnd) nextRows.set(scheduleItemKey(seg.item), seg.row);
    }
    previousRows = nextRows;

    const visibleSegments = allSegments.filter((seg) => seg.row < maxVisibleRows);
    const hiddenSegments = allSegments.filter((seg) => seg.row >= maxVisibleRows);

    const dayCells: MonthDayLayout[] = weekDays.map((day, col) => {
      let reservedLanes = 0;
      for (const seg of visibleSegments) {
        if (seg.start <= col && seg.end >= col) {
          reservedLanes = Math.max(reservedLanes, seg.row + 1);
        }
      }
      let hiddenSpanningCount = 0;
      for (const seg of hiddenSegments) {
        if (seg.start <= col && seg.end >= col) hiddenSpanningCount += 1;
      }

      const allItems = events.filter((item) => item.firstDay <= day && item.lastDay >= day);
      const singleDay = allItems.filter((item) => item.firstDay === item.lastDay);
      const availableSingleDay = Math.max(0, maxVisibleRows - reservedLanes);
      const visibleSingleDay = singleDay.slice(0, availableSingleDay);
      const hiddenSingleDayCount = singleDay.length - visibleSingleDay.length;

      return {
        day,
        reservedLanes,
        visibleSingleDay,
        overflowCount: hiddenSpanningCount + hiddenSingleDayCount,
        allItems,
      };
    });

    weeks.push({ days: weekDays, visibleSegments, dayCells });
  }

  return weeks;
}
