import { isScheduledTask, type ScheduleItem } from './dates';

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
