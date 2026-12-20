import type { components } from '@outpost/api-client';

/** Server Calendar resource from `/api/v1/calendars`. */
export type CalendarResource = components['schemas']['CalendarResource'];

/** Server RecurrenceRule contract from `/api/v1`. */
export type RecurrenceRule = components['schemas']['RecurrenceRule'];

/** Active repeating frequency (excludes `'none'`). */
export type RecurrenceFrequency = Exclude<RecurrenceRule['frequency'], 'none'>;

/** Two-letter RFC 5545 weekday codes accepted by Outpost's `/api/v1` RecurrenceRule. */
export type RecurrenceWeekday = 'SU' | 'MO' | 'TU' | 'WE' | 'TH' | 'FR' | 'SA';

/** Monthly recurrence mode supported by Outpost's `/api/v1` RecurrenceRule. */
export type RecurrenceMonthlyBy = NonNullable<RecurrenceRule['monthly_by']>;

/** User Preferences schema from `/api/v1/me/preferences`. */
export type ServerPreferences = components['schemas']['Preferences'];

/** Partial PreferencePatch schema for `PATCH /api/v1/me/preferences`. */
export type ServerPreferencePatch = components['schemas']['PreferencePatch'];

/** Mail draft calendar invite attachment schema from `/api/v1`. */
export type MailDraftCalendarInvite = components['schemas']['MailDraftCalendarInvite'];

/** User preference for 12-hour vs 24-hour clocks (`calendar_time_format`). */
export type CalendarTimeFormat = ServerPreferences['calendar_time_format'];

/** User preference for first day of the week (`calendar_week_start`). */
export type CalendarWeekStart = ServerPreferences['calendar_week_start'];

/** User preference for date formatting (`date_format`). */
export type CalendarDateFormat = ServerPreferences['date_format'];

/**
 * Subset of server `Preferences` relevant to Calendar primitives.
 */
export type CalendarPreferencesLike = Partial<
  Pick<
    ServerPreferences,
    | 'calendar_timezone'
    | 'calendar_time_format'
    | 'calendar_week_start'
    | 'date_format'
    | 'calendar_default_id'
    | 'mail_invite_calendar_id'
    | 'etag'
  >
>;

/**
 * Normalized date/time display preferences consumed by wall-clock helpers and
 * UI primitives.
 */
export interface CalendarDateTimePreferences {
  /** Preferred IANA timezone, or empty/undefined to use the device timezone. */
  readonly timezone?: string;
  readonly timeFormat: CalendarTimeFormat;
  readonly weekStart: CalendarWeekStart;
  readonly dateFormat: CalendarDateFormat;
  /** Optional BCP-47 locale override (primarily for deterministic formatting tests). */
  readonly locale?: string;
}

/** Parsed civil date components (`YYYY-MM-DD`). */
export interface CivilDateParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
}

/** Parsed wall-clock date & time components (`YYYY-MM-DDTHH:MM[:SS]`). */
export interface WallDateTimeParts extends CivilDateParts {
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
}

/** Parsed clock time components (`HH:MM[:SS]`). */
export interface ClockTimeParts {
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
}

/** Metadata describing a single weekday for UI controls and recurrence pickers. */
export interface WeekdayMeta {
  readonly code: RecurrenceWeekday;
  /** JS `Date.getUTCDay()` index (`0 = Sunday .. 6 = Saturday`). */
  readonly index: number;
  readonly long: string;
  readonly short: string;
  readonly narrow: string;
}

/** Searchable display entry for an IANA timezone. */
export interface TimeZoneOption {
  readonly zone: string;
  readonly label: string;
  readonly city: string;
  readonly search: string;
}
