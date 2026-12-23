/*
 * RelativeTime: a <time> that reads "Just now", "5 minutes ago", "3 hours ago",
 * "Yesterday", a weekday within the last week, or a short date ("Mar 4", with
 * the year when it is not this year). Times in the future read "In 5 minutes",
 * "Tomorrow" and so on. Hovering shows the exact date and time, and the
 * element carries it as `datetime`.
 *
 *   <RelativeTime value={message.received_at} />
 *   <RelativeTime value={new Date()} className="muted" />
 *
 * `format="day"` reads by calendar day instead, for lists of files: "Today,
 * 8:16 AM", "Yesterday", then the same short date.
 *
 *   <RelativeTime value={item.modified_at} format="day" />
 *
 * `midSentence` keeps the words in lower case after other text:
 * "Last used <RelativeTime value={…} midSentence />" reads "Last used just now".
 *
 * Every RelativeTime on the page shares one 30-second clock, so a long list
 * re-renders together and costs one timer. `formatRelativeTime(date, now)` is
 * the pure formatter, for text that is not shown as an element.
 */
import { useSyncExternalStore } from 'react';
import {
  formatFullDate,
  formatShortDate,
  formatTime,
  formatWeekday,
  getDateTimePreferences,
  resolveDateTimePrefs,
  subscribeDateTimePreferences,
  toDayKey,
  type DateTimePrefsInput,
} from '../../lib/date-time';

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;

function civilDayEpochMs(dayKey: string): number {
  const [year, month, dayNum] = dayKey.split('-').map(Number) as [number, number, number];
  return Date.UTC(year, month - 1, dayNum);
}

function dayDiffInZone(date: Date, now: Date, prefs: DateTimePrefsInput): { dateDay: string; nowDay: string; days: number } {
  const dateDay = toDayKey(date, prefs);
  const nowDay = toDayKey(now, prefs);
  if (!dateDay || !nowDay) return { dateDay, nowDay, days: 0 };
  const days = Math.round((civilDayEpochMs(dateDay) - civilDayEpochMs(nowDay)) / day);
  return { dateDay, nowDay, days };
}

function capitalizeFirst(text: string) {
  return text.charAt(0).toLocaleUpperCase() + text.slice(1);
}

/**
 * The relative label for `date` as seen at `now`, respecting user date/time
 * preferences (and optional locale override). `midSentence` leaves "just now",
 * "yesterday" and "5 minutes ago" in lower case, for "Last used just now".
 */
export function formatRelativeTime(
  date: Date,
  now: Date,
  locale?: string,
  midSentence = false,
  prefs?: DateTimePrefsInput,
): string {
  const resolved = resolveDateTimePrefs(locale !== undefined ? { ...prefs, locale } : prefs);
  const diff = date.getTime() - now.getTime();
  const distance = Math.abs(diff);
  const rtf = new Intl.RelativeTimeFormat(resolved.locale, { numeric: 'auto' });
  const capitalize = midSentence ? (text: string) => text : capitalizeFirst;
  if (distance < minute) return diff <= 0 || distance < 30_000 ? capitalize('just now') : capitalize(rtf.format(1, 'minute'));
  if (distance < hour) return capitalize(rtf.format(Math.trunc(diff / minute), 'minute'));
  const { dateDay, nowDay, days } = dayDiffInZone(date, now, resolved);
  if (days === 0) return capitalize(rtf.format(Math.trunc(diff / hour), 'hour'));
  if (Math.abs(days) === 1) return capitalize(rtf.format(days, 'day'));
  if (days < 0 && days > -7) return formatWeekday(date, resolved, 'long');
  const includeYear = Boolean(dateDay && nowDay && dateDay.slice(0, 4) !== nowDay.slice(0, 4));
  return formatShortDate(date, resolved, { includeYear });
}

/** The calendar-day label for `date` as seen at `now`: "Today, 8:16 AM", "Yesterday" or "Mar 4". */
export function formatDayTime(
  date: Date,
  now: Date,
  locale?: string,
  prefs?: DateTimePrefsInput,
): string {
  const resolved = resolveDateTimePrefs(locale !== undefined ? { ...prefs, locale } : prefs);
  const { dateDay, nowDay, days } = dayDiffInZone(date, now, resolved);
  const rtf = new Intl.RelativeTimeFormat(resolved.locale, { numeric: 'auto' });
  if (days === 0) return capitalizeFirst(rtf.format(0, 'day')) + ', ' + formatTime(date, resolved);
  if (Math.abs(days) === 1) return capitalizeFirst(rtf.format(days, 'day'));
  const includeYear = Boolean(dateDay && nowDay && dateDay.slice(0, 4) !== nowDay.slice(0, 4));
  return formatShortDate(date, resolved, { includeYear });
}

/** The exact time, as shown in the tooltip: "Tuesday, March 4, 2026, 2:05 PM". */
export function formatExactTime(date: Date, locale?: string, prefs?: DateTimePrefsInput): string {
  const resolved = resolveDateTimePrefs(locale !== undefined ? { ...prefs, locale } : prefs);
  const fullDate = formatFullDate(date, resolved);
  const time = formatTime(date, resolved);
  if (!fullDate) return time;
  return time ? `${fullDate}, ${time}` : fullDate;
}

let now = Date.now();
const listeners = new Set<() => void>();
let timer: number | undefined;

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (timer === undefined) {
    now = Date.now();
    timer = window.setInterval(() => {
      now = Date.now();
      for (const notify of listeners) notify();
    }, 30_000);
  }
  return () => {
    listeners.delete(listener);
    if (!listeners.size && timer !== undefined) {
      window.clearInterval(timer);
      timer = undefined;
    }
  };
}

function useNow() {
  return useSyncExternalStore(subscribe, () => now, () => now);
}

export function RelativeTime({ value, className, format = 'relative', midSentence = false }: {
  value: string | number | Date; className?: string; format?: 'relative' | 'day'; midSentence?: boolean;
}) {
  const current = useNow();
  const prefs = useSyncExternalStore(
    subscribeDateTimePreferences,
    getDateTimePreferences,
    getDateTimePreferences,
  );
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  // The clock ticks every 30 seconds; a time that is newer than the last tick
  // still reads "Just now" rather than "In 1 minute".
  const reference = new Date(Math.max(current, Math.min(Date.now(), date.getTime())));
  return (
    <time
      className={className}
      dateTime={date.toISOString()}
      title={formatExactTime(date, undefined, prefs)}
      data-testid="relative-time"
    >
      {format === 'day'
        ? formatDayTime(date, reference, undefined, prefs)
        : formatRelativeTime(date, reference, undefined, midSentence, prefs)}
    </time>
  );
}
