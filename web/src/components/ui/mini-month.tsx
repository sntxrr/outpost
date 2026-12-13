import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { addDays, addMonths, formatDate, isoWeekNumber, isValidCivilDate, monthDays } from '../../lib/civil-date';
import type { DateFormat, WeekStart } from '../../lib/date-time';
import { IconButton } from './icon-button';
import './mini-month.css';

export { isoWeekNumber };

const arrows: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };

/**
 * Computes the browsing override that jumps the mini calendar straight back
 * to `today`'s month: clears browsing when `date` is already in today's month,
 * or pins browsing to `today` when `date` belongs to a different month.
 */
export function browsingForTodayMonth(date: string, today: string): { anchor: string; month: string } | undefined {
  return date.slice(0, 7) === today.slice(0, 7) ? undefined : { anchor: date, month: today };
}

/** True when `day` falls outside the optional inclusive `[min, max]` bounds. */
export function isMiniMonthDayDisabled(day: string, min?: string, max?: string): boolean {
  const minBound = min && isValidCivilDate(min) ? min : undefined;
  const maxBound = max && isValidCivilDate(max) ? max : undefined;
  return (minBound !== undefined && day < minBound) || (maxBound !== undefined && day > maxBound);
}

/**
 * Resolves the target civil date for keyboard grid navigation (Arrow keys,
 * Home/End, PageUp/PageDown, Shift+PageUp/PageDown), clamping to `[min, max]`.
 * Returns `undefined` when the key does not navigate or no enabled move exists.
 */
export function resolveMiniMonthKeyNav(input: {
  day: string;
  key: string;
  shiftKey?: boolean;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  days: readonly string[];
  min?: string;
  max?: string;
}): string | undefined {
  if (input.altKey || input.ctrlKey || input.metaKey) return undefined;
  const { day, key, shiftKey = false, days } = input;
  const index = days.indexOf(day);
  let next: string | undefined;
  if (key === 'PageUp' || key === 'PageDown') {
    next = addMonths(day, (key === 'PageUp' ? -1 : 1) * (shiftKey ? 12 : 1));
  } else if (!shiftKey) {
    if (key === 'Home') next = index >= 0 ? days[index - (index % 7)] : undefined;
    else if (key === 'End') next = index >= 0 ? days[index - (index % 7) + 6] : undefined;
    else if (arrows[key]) next = addDays(day, arrows[key]);
  }
  if (!next) return undefined;
  const minBound = input.min && isValidCivilDate(input.min) ? input.min : undefined;
  const maxBound = input.max && isValidCivilDate(input.max) ? input.max : undefined;
  if (minBound && next < minBound) next = minBound;
  if (maxBound && next > maxBound) next = maxBound;
  if (next === day || isMiniMonthDayDisabled(next, minBound, maxBound)) return undefined;
  return next;
}

/** Resolves which day cell in `days` should hold `tabIndex={0}` (preferring enabled cells). */
export function resolveMiniMonthTabbable(input: {
  days: readonly string[];
  monthPrefix: string;
  first: string;
  focused?: string;
  selected?: string;
  today: string;
  min?: string;
  max?: string;
}): string {
  const { days, monthPrefix, first, focused, selected, today, min, max } = input;
  const enabled = (day: string) => !isMiniMonthDayDisabled(day, min, max);
  return (
    (focused && days.includes(focused) && enabled(focused) ? focused : undefined)
    ?? (selected && days.includes(selected) && enabled(selected) ? selected : undefined)
    ?? (days.includes(today) && today.slice(0, 7) === monthPrefix && enabled(today) ? today : undefined)
    ?? days.find((day) => day.slice(0, 7) === monthPrefix && enabled(day))
    ?? days.find((day) => enabled(day))
    ?? first
  );
}

export interface MiniMonthProps {
  /** Selected civil date (YYYY-MM-DD), or empty string when no date is selected yet. */
  date: string;
  /** Today's civil date (YYYY-MM-DD). */
  today: string;
  weekStart: WeekStart;
  onDate: (date: string) => void;
  /** Optional explicit date format for accessible day labels (defaults to user preference). */
  dateFormat?: DateFormat;
  /** Inclusive minimum selectable civil date (YYYY-MM-DD). */
  min?: string;
  /** Inclusive maximum selectable civil date (YYYY-MM-DD). */
  max?: string;
  /** Optional ref attached to the currently tabbable enabled day button (e.g. for Popover initialFocus). */
  tabbableRef?: RefObject<HTMLButtonElement | null>;
  showWeekNumbers?: boolean;
  showTodayButton?: boolean;
}

export function MiniMonth({
  date,
  today,
  weekStart,
  onDate,
  dateFormat,
  min,
  max,
  tabbableRef,
  showWeekNumbers = false,
  showTodayButton = false,
}: MiniMonthProps) {
  const headingId = useId();
  const [browsing, setBrowsing] = useState<{ anchor: string; month: string }>();
  const [focused, setFocused] = useState<string>();
  const grid = useRef<HTMLTableElement>(null);
  const nextFocus = useRef<string>(undefined);

  const selected = isValidCivilDate(date) ? date : '';
  const minBound = min && isValidCivilDate(min) ? min : undefined;
  const maxBound = max && isValidCivilDate(max) ? max : undefined;
  const safeToday = isValidCivilDate(today) ? today : new Date().toISOString().slice(0, 10);
  const defaultEmptyMonth =
    minBound && safeToday < minBound
      ? minBound
      : maxBound && safeToday > maxBound
        ? maxBound
        : safeToday;
  const baseMonth = selected || defaultEmptyMonth;
  const month = browsing?.anchor === date ? browsing.month : baseMonth;
  const days = monthDays(month, weekStart);
  const rows = Array.from({ length: Math.ceil(days.length / 7) }, (_, index) => days.slice(index * 7, index * 7 + 7));
  const title = formatDate(month, { month: 'long', year: 'numeric' }, dateFormat);
  const first = month.slice(0, 8) + '01';
  const monthPrefix = first.slice(0, 7);

  const isDayDisabled = (day: string) => isMiniMonthDayDisabled(day, minBound, maxBound);

  const prevMonthDisabled = minBound !== undefined && addDays(first, -1) < minBound;
  const nextMonthDisabled = maxBound !== undefined && addMonths(first, 1) > maxBound;
  const todayDisabled = isDayDisabled(safeToday);

  const tabbable = resolveMiniMonthTabbable({
    days,
    monthPrefix,
    first,
    focused,
    selected,
    today: safeToday,
    min: minBound,
    max: maxBound,
  });

  useLayoutEffect(() => {
    const day = nextFocus.current;
    if (!day) return;
    nextFocus.current = undefined;
    grid.current?.querySelector<HTMLButtonElement>(`[data-date="${day}"]:not(:disabled)`)?.focus();
  }, [month]);

  function navigateFocus(event: KeyboardEvent<HTMLButtonElement>, day: string) {
    const next = resolveMiniMonthKeyNav({
      day,
      key: event.key,
      shiftKey: event.shiftKey,
      altKey: event.altKey,
      ctrlKey: event.ctrlKey,
      metaKey: event.metaKey,
      days,
      min: minBound,
      max: maxBound,
    });
    if (!next) return;
    // Keep focus navigation inside the picker. Selecting a date changes the view.
    event.stopPropagation();
    event.preventDefault();
    const cell = grid.current?.querySelector<HTMLButtonElement>(`[data-date="${next}"]:not(:disabled)`);
    if (cell) {
      cell.focus();
    } else {
      nextFocus.current = next;
      setBrowsing({ anchor: date, month: next });
      setFocused(next);
    }
  }

  return (
    <div
      className="calendar-mini"
      data-month={monthPrefix}
      data-week-numbers={showWeekNumbers || undefined}
    >
      <div className="calendar-mini-heading">
        <strong id={headingId} aria-live="polite">{title}</strong>
        <div className="calendar-mini-nav">
          <IconButton
            icon={ChevronLeft}
            label="Previous month in date picker"
            disabled={prevMonthDisabled}
            onClick={() => setBrowsing({ anchor: date, month: addMonths(first, -1) })}
          />
          {showTodayButton && (
            <button
              type="button"
              className="calendar-mini-today"
              disabled={todayDisabled}
              onClick={() => {
                setBrowsing(browsingForTodayMonth(baseMonth, safeToday));
                setFocused(safeToday);
              }}
            >
              Today
            </button>
          )}
          <IconButton
            icon={ChevronRight}
            label="Next month in date picker"
            disabled={nextMonthDisabled}
            onClick={() => setBrowsing({ anchor: date, month: addMonths(first, 1) })}
          />
        </div>
      </div>
      <table ref={grid} role="grid" aria-labelledby={headingId}>
        <thead>
          <tr>
            {showWeekNumbers && (
              <th scope="col" className="calendar-mini-week-head" aria-label="Week">W</th>
            )}
            {days.slice(0, 7).map((day) => (
              <th scope="col" key={day} aria-label={formatDate(day, { weekday: 'long' }, dateFormat)}>
                {formatDate(day, { weekday: 'narrow' }, dateFormat)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            // Index 3 is Wed (Sunday-start) or Thu (Monday-start): always in the row's Mon–Sat ISO week.
            const week = showWeekNumbers ? isoWeekNumber(row[3] ?? row[0]!) : undefined;
            return (
              <tr key={row[0]}>
                {showWeekNumbers && (
                  <th scope="row" className="calendar-mini-week" aria-label={`Week ${week}`}>
                    {week}
                  </th>
                )}
                {row.map((day) => {
                  const disabled = isDayDisabled(day);
                  const isTabbable = day === tabbable;
                  return (
                    <td key={day} aria-selected={selected === day}>
                      <button
                        ref={isTabbable && !disabled ? tabbableRef : undefined}
                        type="button"
                        className="calendar-date-button"
                        data-date={day}
                        data-outside={day.slice(0, 7) !== monthPrefix || undefined}
                        aria-label={formatDate(day, { dateStyle: 'full' }, dateFormat)}
                        aria-current={day === today ? 'date' : undefined}
                        disabled={disabled}
                        tabIndex={isTabbable ? 0 : -1}
                        onFocus={() => setFocused(day)}
                        onKeyDown={(event) => navigateFocus(event, day)}
                        onClick={() => {
                          if (disabled) return;
                          setBrowsing(undefined);
                          onDate(day);
                        }}
                      >
                        {Number(day.slice(-2))}
                      </button>
                    </td>
                  );
                })}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
