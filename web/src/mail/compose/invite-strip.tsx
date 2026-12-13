import { Calendar, ChevronDown, ChevronUp, CircleAlert, Video, X } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState, type RefObject } from 'react';
import {
  addDays,
  createCalendarClock,
  formatDate,
  type CalendarResource,
  type TimeFormat,
} from '../../calendar/dates';
import { shiftEndForStartChange, validEventDuration } from '../../calendar/event-timing';
import { safeHttpURL } from '../../calendar/links';
import { nextWholeHourRange } from '../../calendar/quick-time';
import { RecurrenceEditor, type RecurrenceRule } from '../../calendar/recurrence-editor';
import { TimeZoneField } from '../../calendar/time-zone-field';
import { calendarTimeZones } from '../../calendar/time-zones';
import { DatePicker } from '../../components/ui/date-picker';
import { TimeCombobox } from '../../components/ui/time-combobox';
import { isValidCivilDate } from '../../lib/civil-date';
import { clockTimeToMinutes, formatClockTimeValue, normalizeClockTimeValue } from '../../lib/clock-time';
import { useDateTimePreferences } from '../../lib/date-time';
import type { MailDraftCalendarInvite } from './drafts';
import './invite-strip.css';

function normalizeWall(value: string, allDay: boolean): string {
  if (allDay) return value;
  return value.length === 16 ? `${value}:00` : value;
}

/** Splits a timed or all-day invite wall-clock string into civil date (`YYYY-MM-DD`) and canonical clock time (`HH:MM` or `HH:MM:SS` for non-zero seconds). */
export function splitInviteWallDateTime(value: string): { date: string; time: string } {
  const trimmed = value.trim();
  const dateCandidate = trimmed.slice(0, 10);
  const date = isValidCivilDate(dateCandidate) ? dateCandidate : '';
  if (trimmed.length <= 10 || trimmed[10] !== 'T') {
    return { date, time: '' };
  }
  return { date, time: normalizeClockTimeValue(trimmed.slice(11)) };
}

/**
 * Combines a civil date (`YYYY-MM-DD`) and canonical `TimeCombobox` value (`HH:MM`, `HH:MM:SS`, or `24:00`)
 * into a strict API wall-clock string (`YYYY-MM-DDTHH:MM:SS`), preserving non-zero seconds and rolling
 * `24:00` onto the next day at `00:00:00`.
 */
export function combineInviteWallDateTime(date: string, time: string, fallbackTime = '09:00'): string {
  if (!isValidCivilDate(date)) return '';
  const normalized = normalizeClockTimeValue(time, { allowMidnightEnd: true })
    || normalizeClockTimeValue(fallbackTime);
  if (!normalized) return '';
  if (normalized === '24:00') {
    return `${addDays(date, 1)}T00:00:00`;
  }
  return normalized.length === 5 ? `${date}T${normalized}:00` : `${date}T${normalized}`;
}

function safeClock(timezone: string) {
  try {
    return { zone: timezone || 'UTC', clock: createCalendarClock(timezone || 'UTC') };
  } catch {
    return { zone: 'UTC', clock: createCalendarClock('UTC') };
  }
}

/** Builds a default timed 1-hour invite starting at the next whole hour. */
export function defaultCalendarInvite({
  calendarID,
  timezone,
  now = new Date(),
}: {
  calendarID: string;
  timezone: string;
  now?: Date;
}): MailDraftCalendarInvite {
  const { zone, clock } = safeClock(timezone);
  const { start, end } = nextWholeHourRange(now, clock.wallClock);
  return {
    calendar_id: calendarID,
    start,
    end,
    all_day: false,
    timezone: zone,
  };
}

/**
 * True when removing the invite should ask for confirmation because the user
 * entered details or edited the invite away from its initial defaults (or when
 * removing an invite restored from a saved draft without an untouched baseline).
 */
export function hasFilledInviteDetails(
  invite: MailDraftCalendarInvite,
  baseline?: MailDraftCalendarInvite | null,
): boolean {
  if (invite.location?.trim()) return true;
  if (invite.conference_url?.trim()) return true;
  if (invite.recurrence && invite.recurrence.frequency !== 'none') return true;
  if (!baseline) return true;
  if (Boolean(invite.all_day) !== Boolean(baseline.all_day)) return true;
  if ((invite.start ?? '') !== (baseline.start ?? '')) return true;
  if ((invite.end ?? '') !== (baseline.end ?? '')) return true;
  if (!invite.all_day && (invite.timezone ?? '') !== (baseline.timezone ?? '')) return true;
  if ((invite.calendar_id ?? '') !== (baseline.calendar_id ?? '')) return true;
  return false;
}

export type CalendarsLoadState = 'loading' | 'ready' | 'error';

export interface SavedTimedWindow {
  startTime: string;
  endTime: string;
  timezone: string;
}

/** Toggles between date-only (exclusive end) and timed wall-clock values, preserving prior timed clock hours when available. */
export function toggleInviteAllDay(
  invite: MailDraftCalendarInvite,
  allDay: boolean,
  defaultTimezone: string,
  now = new Date(),
  previousTimed?: SavedTimedWindow | null,
): MailDraftCalendarInvite {
  const { zone, clock } = safeClock(defaultTimezone);
  const today = clock.wallClock(now).slice(0, 10);
  const startDay = invite.start?.slice(0, 10) || today;
  const endDay = invite.end?.slice(0, 10) || '';

  if (allDay) {
    const nextEnd = endDay
      ? invite.end?.endsWith('T00:00:00') && endDay > startDay
        ? endDay
        : addDays(endDay, 1)
      : addDays(startDay, 1);
    return {
      ...invite,
      all_day: true,
      start: startDay,
      end: nextEnd > startDay ? nextEnd : addDays(startDay, 1),
      timezone: '',
    };
  }

  let timedEndDay = startDay;
  if (endDay) {
    const inclusive = addDays(endDay, -1);
    if (inclusive >= startDay) timedEndDay = inclusive;
  }
  const startClock = previousTimed?.startTime || '09:00:00';
  const endClock = previousTimed?.endTime || '10:00:00';
  const nextStart = `${startDay}T${startClock}`;
  let nextEnd = `${timedEndDay}T${endClock}`;
  if (validEventDuration(nextStart, nextEnd, false) === undefined) {
    nextEnd = shiftEndForStartChange(nextStart, nextStart, nextStart, false);
  }
  return {
    ...invite,
    all_day: false,
    start: nextStart,
    end: nextEnd,
    timezone: invite.timezone?.trim() || previousTimed?.timezone || zone,
  };
}

/** Shifts End to preserve duration when Start changes. */
export function shiftInviteStart(
  invite: MailDraftCalendarInvite,
  rawStart: string,
  preservedDuration?: number,
): MailDraftCalendarInvite {
  const allDay = Boolean(invite.all_day);
  const nextStart = normalizeWall(rawStart, allDay);
  const prevEnd = invite.end ?? '';
  let nextEnd: string;
  if (!prevEnd && nextStart) {
    nextEnd = shiftEndForStartChange(nextStart, allDay ? addDays(nextStart, 1) : nextStart, nextStart, allDay, preservedDuration);
  } else {
    nextEnd = shiftEndForStartChange(invite.start ?? '', prevEnd, nextStart, allDay, preservedDuration);
  }
  return { ...invite, start: nextStart, end: nextEnd };
}

/** Validates an optional http(s) video meeting link without credentials. */
export function validateConferenceURL(raw?: string): string | null {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed) return null;
  if (trimmed.length > 2048) return 'The video meeting link is too long.';
  if (!safeHttpURL(trimmed)) {
    return 'Enter an http:// or https:// video meeting link without credentials.';
  }
  return null;
}

/** Validates the full invite + recipient state before sending or scheduling. */
export function validateCalendarInviteForSend(
  invite: MailDraftCalendarInvite,
  {
    to,
    cc,
    localWritableCalendars,
    calendarsState,
  }: {
    to: readonly string[];
    cc: readonly string[];
    localWritableCalendars: readonly CalendarResource[];
    calendarsState: CalendarsLoadState;
  },
): string | null {
  if (to.length + cc.length === 0) {
    return 'Add at least one To or Cc recipient for a meeting invite.';
  }
  const calendarID = invite.calendar_id?.trim() ?? '';
  if (calendarsState === 'ready' && localWritableCalendars.length === 0) {
    return 'No local writable calendar is available. Create a local calendar in Calendar to send meeting invites.';
  }
  if (calendarsState === 'error' && !calendarID) {
    return 'Could not load calendars. Retry loading calendars before sending this invite.';
  }
  if (!calendarID || (calendarsState === 'ready' && !localWritableCalendars.some((cal) => cal.id === calendarID))) {
    return 'Choose a local, writable Calendar for this invite.';
  }
  const start = invite.start?.trim() ?? '';
  const end = invite.end?.trim() ?? '';
  const allDay = Boolean(invite.all_day);
  if (!start || !end) {
    return 'Enter both a start and end time for this meeting invite.';
  }
  if (validEventDuration(start, end, allDay) === undefined) {
    return allDay
      ? 'The end date must be after the start date.'
      : 'The end time must be after the start time.';
  }
  if (!allDay && !invite.timezone?.trim()) {
    return 'Choose a time zone for this meeting invite.';
  }
  const urlError = validateConferenceURL(invite.conference_url);
  if (urlError) return urlError;

  const rec = invite.recurrence;
  if (rec && rec.frequency !== 'none') {
    if (rec.interval !== undefined && (!Number.isInteger(rec.interval) || rec.interval < 1 || rec.interval > 999)) {
      return 'Repeat interval must be between 1 and 999.';
    }
    if (rec.count !== undefined && (!Number.isInteger(rec.count) || rec.count < 1 || rec.count > 10000)) {
      return 'Occurrence count must be between 1 and 10,000.';
    }
    if (rec.until && start.slice(0, 10) && rec.until < start.slice(0, 10)) {
      return 'Last repeat date must be on or after the start date.';
    }
  }
  return null;
}

/** Compact single-line summary shown in the meeting strip header. */
export function formatInviteSummary(
  invite: MailDraftCalendarInvite,
  calendarName?: string,
  timeFormat: TimeFormat = '12h',
): string {
  const parts: string[] = [];
  const start = invite.start?.trim() ?? '';
  const end = invite.end?.trim() ?? '';
  if (start.length >= 10) {
    try {
      const startDay = formatDate(start.slice(0, 10), { month: 'short', day: 'numeric' });
      if (invite.all_day) {
        parts.push(`${startDay} · All day`);
      } else {
        const startClock = splitInviteWallDateTime(start).time;
        const endClock = splitInviteWallDateTime(end).time;
        if (startClock) {
          const startTime = formatClockTimeValue(startClock, timeFormat);
          const endTime = endClock ? formatClockTimeValue(endClock, timeFormat) : '';
          parts.push(endTime ? `${startDay} · ${startTime}–${endTime}` : `${startDay} · ${startTime}`);
        } else {
          parts.push(startDay);
        }
      }
    } catch {
      parts.push(start.slice(0, 10));
    }
  }
  if (calendarName) parts.push(calendarName);
  return parts.join(' · ');
}

/** Confirmation banner shown before removing an invite with filled details. */
export function InviteRemoveWarning({ onConfirm, onCancel }: {
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <div className="compose-invite-warning" role="alert" data-testid="compose-invite-remove-warning">
      <p>Remove this meeting invite? Its time, location, and invite details will be cleared from this draft.</p>
      <div className="compose-invite-warning-actions">
        <button type="button" className="secondary-button" onClick={onConfirm}>Remove invite</button>
        <button type="button" className="secondary-button" autoFocus onClick={onCancel}>Keep invite</button>
      </div>
    </div>
  );
}

export function InviteStrip({
  invite,
  calendars,
  calendarsState,
  defaultTimezone,
  timeFormat,
  recurrenceKey,
  disabled,
  removeButtonRef,
  onRetryCalendars,
  onTimingValidityChange,
  onChange,
  onRemove,
}: {
  invite: MailDraftCalendarInvite;
  calendars: readonly CalendarResource[];
  calendarsState: CalendarsLoadState;
  defaultTimezone: string;
  timeFormat?: TimeFormat;
  recurrenceKey: number;
  disabled?: boolean;
  removeButtonRef?: RefObject<HTMLButtonElement | null>;
  onRetryCalendars?: () => void;
  onTimingValidityChange?: (error: string | null) => void;
  onChange: (next: MailDraftCalendarInvite) => void;
  onRemove: () => void;
}) {
  const id = useId();
  const dateTimePrefs = useDateTimePreferences();
  const resolvedTimeFormat = timeFormat ?? dateTimePrefs.timeFormat;
  const [collapsed, setCollapsed] = useState(false);
  const [urlError, setUrlError] = useState<string | null>(null);
  const [timeError, setTimeError] = useState<string | null>(null);
  const startTimeErrorRef = useRef('');
  const endTimeErrorRef = useRef('');

  const reportTimingValidity = (nextStartError: string, nextEndError: string) => {
    startTimeErrorRef.current = nextStartError;
    endTimeErrorRef.current = nextEndError;
    onTimingValidityChange?.(nextStartError || nextEndError || null);
  };

  useEffect(() => {
    return () => {
      onTimingValidityChange?.(null);
    };
  }, [onTimingValidityChange]);

  const allDay = Boolean(invite.all_day);
  const start = invite.start ?? '';
  const end = invite.end ?? '';
  const timezone = invite.timezone ?? '';
  const location = invite.location ?? '';
  const conferenceURL = invite.conference_url ?? '';

  const latestTimingRef = useRef({ start, end, allDay });
  latestTimingRef.current = { start, end, allDay };

  const lastValidDurationRef = useRef<{ allDay: boolean; duration: number } | undefined>(undefined);
  const currentDuration = validEventDuration(start, end, allDay);
  if (currentDuration !== undefined) {
    lastValidDurationRef.current = { allDay, duration: currentDuration };
  }
  const lastTimedRef = useRef<SavedTimedWindow | null>(null);
  if (!allDay && currentDuration !== undefined && start.length >= 16 && end.length >= 16) {
    lastTimedRef.current = {
      startTime: normalizeWall(start, false).slice(11),
      endTime: normalizeWall(end, false).slice(11),
      timezone: timezone || defaultTimezone || 'UTC',
    };
  }

  const zoneOptions = useMemo(() => {
    const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    return calendarTimeZones(browserZone, defaultTimezone, timezone);
  }, [defaultTimezone, timezone]);

  const chosenCalendar = calendars.find((cal) => cal.id === invite.calendar_id);
  const summary = formatInviteSummary(invite, chosenCalendar?.name, resolvedTimeFormat);
  const hasVideoLink = Boolean(safeHttpURL(conferenceURL));
  const todayInZone = safeClock(timezone || defaultTimezone).clock.wallClock(new Date()).slice(0, 10);
  const startParts = splitInviteWallDateTime(start);
  const endParts = splitInviteWallDateTime(end);
  const sameDay = !allDay && Boolean(startParts.date && endParts.date && startParts.date === endParts.date);
  const startMinutes = !allDay && startParts.time ? clockTimeToMinutes(startParts.time) : undefined;
  const bodyID = `${id}-body`;
  const urlErrorID = `${id}-url-error`;
  const timeErrorID = `${id}-time-error`;
  const allDayHintID = `${id}-allday-hint`;

  function handleStartChange(rawValue: string) {
    const preserved = lastValidDurationRef.current?.allDay === allDay
      ? lastValidDurationRef.current.duration
      : undefined;
    const next = shiftInviteStart(invite, rawValue, preserved);
    const nextStart = next.start ?? '';
    const nextEnd = next.end ?? '';
    latestTimingRef.current = { start: nextStart, end: nextEnd, allDay };
    if (timeError && validEventDuration(nextStart, nextEnd, allDay) !== undefined) {
      setTimeError(null);
    }
    onChange(next);
  }

  function handleEndChange(rawValue: string) {
    const nextEnd = normalizeWall(rawValue, allDay);
    latestTimingRef.current = { start, end: nextEnd, allDay };
    if (start && nextEnd) {
      if (validEventDuration(start, nextEnd, allDay) === undefined) {
        setTimeError(allDay ? 'The end date must be after the start date.' : 'The end time must be after the start time.');
      } else {
        setTimeError(null);
      }
    } else if (timeError) {
      setTimeError(null);
    }
    onChange({ ...invite, end: nextEnd });
  }

  function handleTimingBlur() {
    const { start: currentStart, end: currentEnd, allDay: currentAllDay } = latestTimingRef.current;
    if (!currentStart || !currentEnd) return;
    if (validEventDuration(currentStart, currentEnd, currentAllDay) === undefined) {
      setTimeError(currentAllDay ? 'The end date must be after the start date.' : 'The end time must be after the start time.');
    } else {
      setTimeError(null);
    }
  }

  function handleRecurrenceChange(rule?: RecurrenceRule) {
    if (!rule || rule.frequency === 'none') {
      const { recurrence: _drop, ...rest } = invite;
      onChange(rest);
      return;
    }
    onChange({ ...invite, recurrence: rule });
  }

  return (
    <section
      className="compose-invite-strip"
      aria-label="Meeting invite"
      data-testid="compose-invite-strip"
      data-collapsed={collapsed ? '' : undefined}
    >
      <div className="compose-invite-header">
        <button
          type="button"
          className="compose-invite-collapse"
          aria-expanded={!collapsed}
          aria-controls={bodyID}
          data-testid="compose-invite-collapse"
          onClick={() => setCollapsed((prev) => !prev)}
        >
          <Calendar size={14} className="compose-invite-icon" aria-hidden="true" />
          <span className="compose-invite-heading">Meeting invite</span>
          {summary && <span className="compose-invite-summary">{summary}</span>}
          {hasVideoLink && (
            <span className="compose-invite-badge" title="Video meeting link added">
              <Video size={12} aria-hidden="true" />
              <span className="sr-only">Video meeting link added</span>
            </span>
          )}
          <span className="compose-invite-chevron" aria-hidden="true">
            {collapsed ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
          </span>
        </button>
        <button
          ref={removeButtonRef}
          type="button"
          className="icon-button compose-invite-remove"
          aria-label="Remove invite"
          title="Remove invite"
          disabled={disabled}
          data-testid="compose-invite-remove"
          onClick={onRemove}
        >
          <X size={14} aria-hidden="true" />
        </button>
      </div>

      <div id={bodyID} className="compose-invite-body" hidden={collapsed}>
        <div className="compose-invite-row compose-invite-row-calendar">
          <div className="compose-invite-field">
            <label className="compose-invite-label" htmlFor={`${id}-calendar`}>Calendar</label>
            {calendarsState === 'error' ? (
              <p className="compose-invite-no-calendar" role="status" data-testid="compose-invite-calendars-error">
                <CircleAlert size={14} aria-hidden="true" />
                <span>Could not load calendars.</span>
                {onRetryCalendars && (
                  <button type="button" className="text-button" onClick={onRetryCalendars}>Try again</button>
                )}
              </p>
            ) : calendarsState === 'ready' && calendars.length === 0 ? (
              <p className="compose-invite-no-calendar" role="status" data-testid="compose-invite-no-calendar">
                <CircleAlert size={14} aria-hidden="true" />
                <span>No local writable calendar is available. Create a local calendar in Calendar to send invites.</span>
              </p>
            ) : (
              <select
                id={`${id}-calendar`}
                className="compose-invite-control"
                value={invite.calendar_id ?? ''}
                disabled={disabled || calendarsState !== 'ready'}
                onChange={(event) => onChange({ ...invite, calendar_id: event.currentTarget.value })}
              >
                {calendarsState !== 'ready' && <option value={invite.calendar_id ?? ''}>Loading calendars…</option>}
                {calendars.map((cal) => (
                  <option key={cal.id} value={cal.id}>{cal.name}</option>
                ))}
              </select>
            )}
          </div>
          <label className="compose-invite-allday" htmlFor={`${id}-allday`}>
            <input
              id={`${id}-allday`}
              type="checkbox"
              checked={allDay}
              disabled={disabled}
              onChange={(event) => {
                setTimeError(null);
                reportTimingValidity('', '');
                const toggled = toggleInviteAllDay(invite, event.currentTarget.checked, defaultTimezone, new Date(), lastTimedRef.current);
                latestTimingRef.current = {
                  start: toggled.start ?? '',
                  end: toggled.end ?? '',
                  allDay: Boolean(toggled.all_day),
                };
                onChange(toggled);
              }}
            />
            <span>All day</span>
          </label>
        </div>

        {allDay ? (
          <div className="compose-invite-grid">
            <div className="compose-invite-field">
              <label id={`${id}-start-date-label`} className="compose-invite-label" htmlFor={`${id}-start-date`}>
                Start date
              </label>
              <DatePicker
                id={`${id}-start-date`}
                label="Start date"
                labelledBy={`${id}-start-date-label`}
                value={startParts.date}
                today={todayInZone}
                dateFormat={dateTimePrefs.dateFormat}
                weekStart={dateTimePrefs.weekStart}
                size="compact"
                disabled={disabled}
                invalid={Boolean(timeError)}
                describedBy={timeError ? timeErrorID : undefined}
                testID="compose-invite-start-date"
                onChange={(nextDate) => handleStartChange(nextDate)}
                onBlur={handleTimingBlur}
              />
            </div>
            <div className="compose-invite-field">
              <label id={`${id}-end-date-label`} className="compose-invite-label" htmlFor={`${id}-end-date`}>
                End date
              </label>
              <DatePicker
                id={`${id}-end-date`}
                label="End date"
                labelledBy={`${id}-end-date-label`}
                value={endParts.date}
                today={todayInZone}
                dateFormat={dateTimePrefs.dateFormat}
                weekStart={dateTimePrefs.weekStart}
                size="compact"
                disabled={disabled}
                invalid={Boolean(timeError)}
                describedBy={[allDayHintID, timeError ? timeErrorID : ''].filter(Boolean).join(' ') || undefined}
                testID="compose-invite-end-date"
                onChange={(nextDate) => handleEndChange(nextDate)}
                onBlur={handleTimingBlur}
              />
            </div>
          </div>
        ) : (
          <div className="compose-invite-timing">
            <div className="compose-invite-datetime-row">
              <div className="compose-invite-field">
                <label id={`${id}-start-date-label`} className="compose-invite-label" htmlFor={`${id}-start-date`}>
                  Start date
                </label>
                <DatePicker
                  id={`${id}-start-date`}
                  label="Start date"
                  labelledBy={`${id}-start-date-label`}
                  value={startParts.date}
                  today={todayInZone}
                  dateFormat={dateTimePrefs.dateFormat}
                  weekStart={dateTimePrefs.weekStart}
                  size="compact"
                  disabled={disabled}
                  invalid={Boolean(timeError)}
                  describedBy={timeError ? timeErrorID : undefined}
                  testID="compose-invite-start-date"
                  onChange={(nextDate) => {
                    const nextWall = combineInviteWallDateTime(nextDate, startParts.time, '09:00');
                    if (nextWall) handleStartChange(nextWall);
                  }}
                  onBlur={handleTimingBlur}
                />
              </div>
              <div className="compose-invite-field">
                <label className="compose-invite-label" htmlFor={`${id}-start-time`}>
                  Start time
                </label>
                <TimeCombobox
                  id={`${id}-start-time`}
                  popupLabel="Start time options"
                  value={startParts.time}
                  timeFormat={resolvedTimeFormat}
                  stepMinutes={30}
                  required
                  size="compact"
                  disabled={disabled}
                  invalid={Boolean(timeError)}
                  describedBy={timeError ? timeErrorID : undefined}
                  testID="compose-invite-start-time"
                  onValidityChange={(valid, errorMessage) => {
                    reportTimingValidity(valid ? '' : errorMessage, endTimeErrorRef.current);
                  }}
                  onChange={(nextTime) => {
                    const baseDate = startParts.date || todayInZone;
                    const nextWall = combineInviteWallDateTime(baseDate, nextTime, '09:00');
                    if (nextWall) handleStartChange(nextWall);
                  }}
                  onBlur={handleTimingBlur}
                />
              </div>
            </div>
            <div className="compose-invite-datetime-row">
              <div className="compose-invite-field">
                <label id={`${id}-end-date-label`} className="compose-invite-label" htmlFor={`${id}-end-date`}>
                  End date
                </label>
                <DatePicker
                  id={`${id}-end-date`}
                  label="End date"
                  labelledBy={`${id}-end-date-label`}
                  value={endParts.date}
                  today={todayInZone}
                  dateFormat={dateTimePrefs.dateFormat}
                  weekStart={dateTimePrefs.weekStart}
                  size="compact"
                  disabled={disabled}
                  invalid={Boolean(timeError)}
                  describedBy={timeError ? timeErrorID : undefined}
                  testID="compose-invite-end-date"
                  onChange={(nextDate) => {
                    const nextWall = combineInviteWallDateTime(nextDate, endParts.time, '10:00');
                    if (nextWall) handleEndChange(nextWall);
                  }}
                  onBlur={handleTimingBlur}
                />
              </div>
              <div className="compose-invite-field">
                <label className="compose-invite-label" htmlFor={`${id}-end-time`}>
                  End time
                </label>
                <TimeCombobox
                  id={`${id}-end-time`}
                  popupLabel="End time options"
                  value={endParts.time}
                  timeFormat={resolvedTimeFormat}
                  stepMinutes={sameDay ? 15 : 30}
                  referenceMinutes={sameDay ? startMinutes : undefined}
                  showDuration={sameDay}
                  allowMidnightEnd={sameDay}
                  required
                  size="compact"
                  disabled={disabled}
                  invalid={Boolean(timeError)}
                  describedBy={timeError ? timeErrorID : undefined}
                  testID="compose-invite-end-time"
                  onValidityChange={(valid, errorMessage) => {
                    reportTimingValidity(startTimeErrorRef.current, valid ? '' : errorMessage);
                  }}
                  onChange={(nextTime) => {
                    const baseDate = endParts.date || startParts.date || todayInZone;
                    const nextWall = combineInviteWallDateTime(baseDate, nextTime, '10:00');
                    if (nextWall) handleEndChange(nextWall);
                  }}
                  onBlur={handleTimingBlur}
                />
              </div>
            </div>
          </div>
        )}
        {allDay && (
          <small id={allDayHintID} className="compose-invite-hint">
            The end date is the first day after the event.
          </small>
        )}
        {timeError && (
          <p id={timeErrorID} className="compose-invite-error" role="alert">
            {timeError}
          </p>
        )}

        {!allDay && (
          <div className="compose-invite-zone">
            <TimeZoneField
              label="Time zone"
              value={timezone || defaultTimezone || 'UTC'}
              zones={zoneOptions}
              disabled={disabled}
              allowFloating={false}
              popoverList
              onChange={(zone) => onChange({ ...invite, timezone: zone })}
            />
          </div>
        )}

        <div className="compose-invite-grid">
          <div className="compose-invite-field">
            <label className="compose-invite-label" htmlFor={`${id}-location`}>Location</label>
            <input
              id={`${id}-location`}
              className="compose-invite-control"
              type="text"
              maxLength={512}
              placeholder="Room or address"
              value={location}
              disabled={disabled}
              onChange={(event) => onChange({ ...invite, location: event.currentTarget.value })}
            />
          </div>
          <div className="compose-invite-field">
            <label className="compose-invite-label" htmlFor={`${id}-conference`}>Video meeting link</label>
            <input
              id={`${id}-conference`}
              className="compose-invite-control"
              type="url"
              inputMode="url"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              maxLength={2048}
              placeholder="https://"
              value={conferenceURL}
              disabled={disabled}
              aria-invalid={urlError ? 'true' : 'false'}
              aria-describedby={urlError ? urlErrorID : undefined}
              onChange={(event) => {
                const nextValue = event.currentTarget.value;
                if (urlError && !validateConferenceURL(nextValue)) setUrlError(null);
                onChange({ ...invite, conference_url: nextValue });
              }}
              onBlur={() => setUrlError(validateConferenceURL(conferenceURL))}
            />
            {urlError && (
              <p id={urlErrorID} className="compose-invite-error" role="alert">
                {urlError}
              </p>
            )}
          </div>
        </div>

        <div className="compose-invite-recurrence">
          <RecurrenceEditor
            key={recurrenceKey}
            original={invite.recurrence}
            start={start || defaultCalendarInvite({ calendarID: '', timezone: defaultTimezone }).start!}
            onChange={handleRecurrenceChange}
          />
        </div>

        <p className="compose-invite-mapping-note">
          To: required guests · Cc: optional · Bcc stays private · Subject is the event title.
        </p>
      </div>
    </section>
  );
}
