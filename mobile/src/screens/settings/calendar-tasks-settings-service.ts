import {
  recordQuerySeq,
  type OutpostApiClient,
} from '@outpost/api-client';
import type { QueryClient, QueryKey } from '@tanstack/react-query';

import {
  isValidTimeZone,
  normalizeTimeZone,
  parseDateFormat,
  parseTimeFormat,
  parseWeekStart,
  type CalendarDateFormat,
  type CalendarTimeFormat,
  type CalendarWeekStart,
} from '../../calendar-primitives';
import {
  APPEARANCE_PREFERENCES_QUERY_KEY,
  type ServerPreferencePatch,
  type ServerPreferences,
} from './appearance-sync';

export type TasksAutoArchive = '1w' | '2w' | '1m' | 'never';
export type TasksDefaultTimedReminder =
  | 'at_time'
  | '5m'
  | '15m'
  | '30m'
  | '60m'
  | '1d'
  | 'none';
export type TasksDefaultDateReminder = 'none' | 'on_day' | 'day_before';

export interface SettingsOptionItem<T> {
  readonly value: T;
  readonly label: string;
  readonly shortLabel?: string;
}

export const CALENDAR_WEEK_START_OPTIONS: readonly SettingsOptionItem<CalendarWeekStart>[] = [
  { value: 'sunday', label: 'Sunday' },
  { value: 'monday', label: 'Monday' },
] as const;

export const CALENDAR_TIME_FORMAT_OPTIONS: readonly SettingsOptionItem<CalendarTimeFormat>[] = [
  { value: '12h', label: '12-hour (2:30 PM)', shortLabel: '12-hour' },
  { value: '24h', label: '24-hour (14:30)', shortLabel: '24-hour' },
] as const;

export const CALENDAR_DATE_FORMAT_OPTIONS: readonly SettingsOptionItem<CalendarDateFormat>[] = [
  { value: 'auto', label: 'Auto (Device default)' },
  { value: 'mdy', label: 'MM/DD/YYYY' },
  { value: 'dmy', label: 'DD/MM/YYYY' },
  { value: 'ymd', label: 'YYYY-MM-DD' },
] as const;

export const TASKS_AUTO_ARCHIVE_OPTIONS: readonly SettingsOptionItem<TasksAutoArchive>[] = [
  { value: '1w', label: 'After 1 week', shortLabel: '1 week' },
  { value: '2w', label: 'After 2 weeks', shortLabel: '2 weeks' },
  { value: '1m', label: 'After 1 month', shortLabel: '1 month' },
  { value: 'never', label: 'Never', shortLabel: 'Never' },
] as const;

export const TASKS_DEFAULT_TIMED_REMINDER_OPTIONS: readonly SettingsOptionItem<TasksDefaultTimedReminder>[] = [
  { value: 'at_time', label: 'At the due time' },
  { value: '5m', label: '5 minutes before' },
  { value: '15m', label: '15 minutes before' },
  { value: '30m', label: '30 minutes before' },
  { value: '60m', label: '60 minutes before' },
  { value: '1d', label: '1 day before' },
  { value: 'none', label: 'No reminder' },
] as const;

export const TASKS_DEFAULT_DATE_REMINDER_OPTIONS: readonly SettingsOptionItem<TasksDefaultDateReminder>[] = [
  { value: 'none', label: 'No reminder', shortLabel: 'Off' },
  { value: 'on_day', label: 'On the day', shortLabel: 'On day' },
  { value: 'day_before', label: 'The day before', shortLabel: 'Day before' },
] as const;

export const CLOCK_TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

export interface SyncedCalendarPreferences {
  readonly timezone: string;
  readonly weekStart: CalendarWeekStart;
  readonly timeFormat: CalendarTimeFormat;
  readonly dateFormat: CalendarDateFormat;
  readonly defaultCalendarId: string;
  readonly birthdaysEnabled: boolean;
  readonly tasksEnabled: boolean;
  readonly etag: string | null;
}

export const DEFAULT_SYNCED_CALENDAR_PREFERENCES: SyncedCalendarPreferences = {
  timezone: '',
  weekStart: 'sunday',
  timeFormat: '12h',
  dateFormat: 'auto',
  defaultCalendarId: '',
  birthdaysEnabled: true,
  tasksEnabled: true,
  etag: null,
};

export interface SyncedTasksPreferences {
  readonly autoArchive: TasksAutoArchive;
  readonly defaultTimedReminder: TasksDefaultTimedReminder;
  readonly defaultDateReminder: TasksDefaultDateReminder;
  readonly dateReminderTime: string;
  readonly timeFormat: CalendarTimeFormat;
  readonly etag: string | null;
}

export const DEFAULT_SYNCED_TASKS_PREFERENCES: SyncedTasksPreferences = {
  autoArchive: '2w',
  defaultTimedReminder: 'at_time',
  defaultDateReminder: 'none',
  dateReminderTime: '09:00',
  timeFormat: '12h',
  etag: null,
};

export interface CalendarPreferencePatch {
  readonly timezone?: string;
  readonly weekStart?: CalendarWeekStart;
  readonly timeFormat?: CalendarTimeFormat;
  readonly dateFormat?: CalendarDateFormat;
  readonly defaultCalendarId?: string;
  readonly birthdaysEnabled?: boolean;
  readonly tasksEnabled?: boolean;
}

export interface TasksPreferencePatch {
  readonly autoArchive?: TasksAutoArchive;
  readonly defaultTimedReminder?: TasksDefaultTimedReminder;
  readonly defaultDateReminder?: TasksDefaultDateReminder;
  readonly dateReminderTime?: string;
}

export type FetchCalendarSettingsPreferencesResult =
  | {
      readonly status: 'ok';
      readonly calendar: SyncedCalendarPreferences;
      readonly preferences: ServerPreferences;
      readonly etag: string | null;
    }
  | {
      readonly status: 'error';
      readonly statusCode?: number;
      readonly message: string;
    };

export type PatchCalendarPreferencesResult =
  | {
      readonly status: 'ok';
      readonly calendar: SyncedCalendarPreferences;
      readonly preferences: ServerPreferences;
      readonly etag: string | null;
    }
  | {
      readonly status: 'conflict';
      readonly latest: SyncedCalendarPreferences | null;
      readonly latestPreferences: ServerPreferences | null;
      readonly etag: string | null;
      readonly message: string;
    }
  | {
      readonly status: 'error';
      readonly statusCode?: number;
      readonly message: string;
    };

export type FetchTasksSettingsPreferencesResult =
  | {
      readonly status: 'ok';
      readonly tasks: SyncedTasksPreferences;
      readonly preferences: ServerPreferences;
      readonly etag: string | null;
    }
  | {
      readonly status: 'error';
      readonly statusCode?: number;
      readonly message: string;
    };

export type PatchTasksPreferencesResult =
  | {
      readonly status: 'ok';
      readonly tasks: SyncedTasksPreferences;
      readonly preferences: ServerPreferences;
      readonly etag: string | null;
    }
  | {
      readonly status: 'conflict';
      readonly latest: SyncedTasksPreferences | null;
      readonly latestPreferences: ServerPreferences | null;
      readonly etag: string | null;
      readonly message: string;
    }
  | {
      readonly status: 'error';
      readonly statusCode?: number;
      readonly message: string;
    };

const VALID_WEEK_STARTS = new Set<string>(CALENDAR_WEEK_START_OPTIONS.map((opt) => opt.value));
const VALID_TIME_FORMATS = new Set<string>(CALENDAR_TIME_FORMAT_OPTIONS.map((opt) => opt.value));
const VALID_DATE_FORMATS = new Set<string>(CALENDAR_DATE_FORMAT_OPTIONS.map((opt) => opt.value));
const VALID_AUTO_ARCHIVES = new Set<string>(TASKS_AUTO_ARCHIVE_OPTIONS.map((opt) => opt.value));
const VALID_TIMED_REMINDERS = new Set<string>(
  TASKS_DEFAULT_TIMED_REMINDER_OPTIONS.map((opt) => opt.value),
);
const VALID_DATE_REMINDERS = new Set<string>(
  TASKS_DEFAULT_DATE_REMINDER_OPTIONS.map((opt) => opt.value),
);

export function getTasksTimedReminderLabel(value: TasksDefaultTimedReminder): string {
  return (
    TASKS_DEFAULT_TIMED_REMINDER_OPTIONS.find((opt) => opt.value === value)?.label ??
    'At the due time'
  );
}

export function normalizeServerCalendarPreferences(
  prefs: Partial<ServerPreferences>,
  responseEtag?: string | null,
): SyncedCalendarPreferences {
  const rawTz = typeof prefs.calendar_timezone === 'string' ? prefs.calendar_timezone.trim() : '';
  const timezone = rawTz && isValidTimeZone(rawTz) ? normalizeTimeZone(rawTz) : '';
  const rawEtag = prefs.etag?.trim() || responseEtag?.trim() || null;

  return {
    timezone,
    weekStart: parseWeekStart(prefs.calendar_week_start),
    timeFormat: parseTimeFormat(prefs.calendar_time_format),
    dateFormat: parseDateFormat(prefs.date_format),
    defaultCalendarId:
      typeof prefs.calendar_default_id === 'string' ? prefs.calendar_default_id.trim() : '',
    birthdaysEnabled:
      typeof prefs.calendar_birthdays_enabled === 'boolean'
        ? prefs.calendar_birthdays_enabled
        : DEFAULT_SYNCED_CALENDAR_PREFERENCES.birthdaysEnabled,
    tasksEnabled:
      typeof prefs.calendar_tasks_enabled === 'boolean'
        ? prefs.calendar_tasks_enabled
        : DEFAULT_SYNCED_CALENDAR_PREFERENCES.tasksEnabled,
    etag: rawEtag,
  };
}

export function normalizeServerTasksPreferences(
  prefs: Partial<ServerPreferences>,
  responseEtag?: string | null,
): SyncedTasksPreferences {
  const autoArchive: TasksAutoArchive =
    typeof prefs.tasks_auto_archive === 'string' && VALID_AUTO_ARCHIVES.has(prefs.tasks_auto_archive)
      ? (prefs.tasks_auto_archive as TasksAutoArchive)
      : DEFAULT_SYNCED_TASKS_PREFERENCES.autoArchive;
  const defaultTimedReminder: TasksDefaultTimedReminder =
    typeof prefs.tasks_default_timed_reminder === 'string' &&
    VALID_TIMED_REMINDERS.has(prefs.tasks_default_timed_reminder)
      ? (prefs.tasks_default_timed_reminder as TasksDefaultTimedReminder)
      : DEFAULT_SYNCED_TASKS_PREFERENCES.defaultTimedReminder;
  const defaultDateReminder: TasksDefaultDateReminder =
    typeof prefs.tasks_default_date_reminder === 'string' &&
    VALID_DATE_REMINDERS.has(prefs.tasks_default_date_reminder)
      ? (prefs.tasks_default_date_reminder as TasksDefaultDateReminder)
      : DEFAULT_SYNCED_TASKS_PREFERENCES.defaultDateReminder;
  const rawTime =
    typeof prefs.tasks_date_reminder_time === 'string'
      ? prefs.tasks_date_reminder_time.trim()
      : '';
  const dateReminderTime = CLOCK_TIME_PATTERN.test(rawTime)
    ? rawTime
    : DEFAULT_SYNCED_TASKS_PREFERENCES.dateReminderTime;
  const rawEtag = prefs.etag?.trim() || responseEtag?.trim() || null;

  return {
    autoArchive,
    defaultTimedReminder,
    defaultDateReminder,
    dateReminderTime,
    timeFormat: parseTimeFormat(prefs.calendar_time_format),
    etag: rawEtag,
  };
}

type CalendarServerPatchKeys =
  | 'calendar_timezone'
  | 'calendar_week_start'
  | 'calendar_time_format'
  | 'date_format'
  | 'calendar_default_id'
  | 'calendar_birthdays_enabled'
  | 'calendar_tasks_enabled';

/**
 * Builds an isolated Calendar `PreferencePatch` containing only validated
 * Calendar preference fields. Never sends Appearance (`theme`/`mode`/`surface`)
 * or Mail fields.
 */
export function buildCalendarPreferencePatchBody(
  patch: CalendarPreferencePatch,
): Pick<ServerPreferencePatch, CalendarServerPatchKeys> {
  const body: Pick<ServerPreferencePatch, CalendarServerPatchKeys> = {};
  if (patch.timezone !== undefined) {
    const trimmed = patch.timezone.trim();
    if (trimmed === '') {
      body.calendar_timezone = '';
    } else if (isValidTimeZone(trimmed)) {
      body.calendar_timezone = normalizeTimeZone(trimmed);
    }
  }
  if (patch.weekStart !== undefined && VALID_WEEK_STARTS.has(patch.weekStart)) {
    body.calendar_week_start = patch.weekStart;
  }
  if (patch.timeFormat !== undefined && VALID_TIME_FORMATS.has(patch.timeFormat)) {
    body.calendar_time_format = patch.timeFormat;
  }
  if (patch.dateFormat !== undefined && VALID_DATE_FORMATS.has(patch.dateFormat)) {
    body.date_format = patch.dateFormat;
  }
  if (patch.defaultCalendarId !== undefined) {
    body.calendar_default_id = patch.defaultCalendarId.trim();
  }
  if (patch.birthdaysEnabled !== undefined) {
    body.calendar_birthdays_enabled = patch.birthdaysEnabled;
  }
  if (patch.tasksEnabled !== undefined) {
    body.calendar_tasks_enabled = patch.tasksEnabled;
  }
  return body;
}

type TasksServerPatchKeys =
  | 'tasks_auto_archive'
  | 'tasks_default_timed_reminder'
  | 'tasks_default_date_reminder'
  | 'tasks_date_reminder_time';

/**
 * Builds an isolated Tasks `PreferencePatch` containing only validated
 * Tasks preference fields. Never sends Appearance or Mail fields.
 */
export function buildTasksPreferencePatchBody(
  patch: TasksPreferencePatch,
): Pick<ServerPreferencePatch, TasksServerPatchKeys> {
  const body: Pick<ServerPreferencePatch, TasksServerPatchKeys> = {};
  if (patch.autoArchive !== undefined && VALID_AUTO_ARCHIVES.has(patch.autoArchive)) {
    body.tasks_auto_archive = patch.autoArchive;
  }
  if (
    patch.defaultTimedReminder !== undefined &&
    VALID_TIMED_REMINDERS.has(patch.defaultTimedReminder)
  ) {
    body.tasks_default_timed_reminder = patch.defaultTimedReminder;
  }
  if (
    patch.defaultDateReminder !== undefined &&
    VALID_DATE_REMINDERS.has(patch.defaultDateReminder)
  ) {
    body.tasks_default_date_reminder = patch.defaultDateReminder;
  }
  if (patch.dateReminderTime !== undefined) {
    const trimmed = patch.dateReminderTime.trim();
    if (CLOCK_TIME_PATTERN.test(trimmed)) {
      body.tasks_date_reminder_time = trimmed;
    }
  }
  return body;
}

function buildSafeHttpsWebSettingsUrl(
  instanceUrl: string | null | undefined,
  suffix: string,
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
  return `${parsed.origin}${suffix}`;
}

/**
 * Builds the canonical HTTPS URL for web `User Settings -> Calendar & Contacts`
 * where `Sync Connection`s, subscriptions, and CalDAV setup live.
 */
export function buildWebCalendarSyncSettingsUrl(
  instanceUrl: string | null | undefined,
): string | null {
  return buildSafeHttpsWebSettingsUrl(instanceUrl, '/settings/calendar-contacts');
}

/**
 * Builds the canonical HTTPS URL for web `User Settings -> Calendar` `.ics` import section.
 */
export function buildWebCalendarImportSettingsUrl(
  instanceUrl: string | null | undefined,
): string | null {
  return buildSafeHttpsWebSettingsUrl(instanceUrl, '/settings/calendar#calendar-import');
}

function extractProblemMessage(error: unknown, fallback: string): string {
  if (error && typeof error === 'object') {
    const record = error as Record<string, unknown>;
    if (typeof record.detail === 'string' && record.detail.trim()) {
      return record.detail.trim();
    }
    if (typeof record.title === 'string' && record.title.trim()) {
      return record.title.trim();
    }
  }
  if (error instanceof Error && error.message) {
    return error.message;
  }
  return fallback;
}

interface RawPreferencesFetchResult {
  readonly ok: true;
  readonly preferences: ServerPreferences;
  readonly responseEtag: string | null;
}

interface RawPreferencesFetchError {
  readonly ok: false;
  readonly statusCode?: number;
  readonly message: string;
}

async function fetchRawPreferences(
  apiClient: OutpostApiClient,
  domainLabel: string,
  options?: {
    readonly signal?: AbortSignal;
    readonly queryClient?: QueryClient;
    readonly queryKey?: QueryKey;
  },
): Promise<RawPreferencesFetchResult | RawPreferencesFetchError> {
  try {
    const result = await apiClient.GET('/api/v1/me/preferences', {
      signal: options?.signal,
    });
    if (!result.response.ok || !result.data) {
      return {
        ok: false,
        statusCode: result.response.status,
        message: extractProblemMessage(
          result.error,
          `Could not load ${domainLabel} preferences (${result.response.status}).`,
        ),
      };
    }

    if (options?.queryClient) {
      const key = options.queryKey ?? APPEARANCE_PREFERENCES_QUERY_KEY;
      options.queryClient.setQueryData(key, result.data);
      recordQuerySeq(result.response, { client: options.queryClient, queryKey: key });
    }

    return {
      ok: true,
      preferences: result.data,
      responseEtag: result.response.headers.get('ETag'),
    };
  } catch (error) {
    return {
      ok: false,
      message: extractProblemMessage(
        error,
        `Could not reach Instance to load ${domainLabel} preferences.`,
      ),
    };
  }
}

export async function fetchCalendarSettingsPreferences(
  apiClient: OutpostApiClient,
  options?: {
    readonly signal?: AbortSignal;
    readonly queryClient?: QueryClient;
    readonly queryKey?: QueryKey;
  },
): Promise<FetchCalendarSettingsPreferencesResult> {
  const raw = await fetchRawPreferences(apiClient, 'Calendar', options);
  if (!raw.ok) {
    return { status: 'error', statusCode: raw.statusCode, message: raw.message };
  }
  const calendar = normalizeServerCalendarPreferences(raw.preferences, raw.responseEtag);
  return {
    status: 'ok',
    calendar,
    preferences: raw.preferences,
    etag: calendar.etag,
  };
}

export async function fetchTasksSettingsPreferences(
  apiClient: OutpostApiClient,
  options?: {
    readonly signal?: AbortSignal;
    readonly queryClient?: QueryClient;
    readonly queryKey?: QueryKey;
  },
): Promise<FetchTasksSettingsPreferencesResult> {
  const raw = await fetchRawPreferences(apiClient, 'Tasks', options);
  if (!raw.ok) {
    return { status: 'error', statusCode: raw.statusCode, message: raw.message };
  }
  const tasks = normalizeServerTasksPreferences(raw.preferences, raw.responseEtag);
  return {
    status: 'ok',
    tasks,
    preferences: raw.preferences,
    etag: tasks.etag,
  };
}

export interface PatchCalendarPreferencesOptions {
  readonly patch: CalendarPreferencePatch;
  readonly ifMatch?: string | null;
  readonly queryClient?: QueryClient;
  readonly queryKey?: QueryKey;
  readonly retryOnConflict?: boolean;
}

export interface PatchTasksPreferencesOptions {
  readonly patch: TasksPreferencePatch;
  readonly ifMatch?: string | null;
  readonly queryClient?: QueryClient;
  readonly queryKey?: QueryKey;
  readonly retryOnConflict?: boolean;
}

async function executeDomainPreferencesPatch<TSynced>(
  apiClient: OutpostApiClient,
  body: ServerPreferencePatch,
  domainLabel: string,
  normalize: (prefs: ServerPreferences, responseEtag: string | null) => TSynced & { readonly etag: string | null },
  options: {
    readonly ifMatch?: string | null;
    readonly queryClient?: QueryClient;
    readonly queryKey?: QueryKey;
    readonly retryOnConflict?: boolean;
  },
): Promise<
  | {
      readonly status: 'ok';
      readonly synced: TSynced;
      readonly preferences: ServerPreferences;
      readonly etag: string | null;
    }
  | {
      readonly status: 'conflict';
      readonly latest: TSynced | null;
      readonly latestPreferences: ServerPreferences | null;
      readonly etag: string | null;
      readonly message: string;
    }
  | {
      readonly status: 'error';
      readonly statusCode?: number;
      readonly message: string;
    }
> {
  const sendPatch = async (ifMatch?: string | null) => {
    const trimmedIfMatch = ifMatch?.trim();
    return apiClient.PATCH('/api/v1/me/preferences', {
      ...(trimmedIfMatch ? { params: { header: { 'If-Match': trimmedIfMatch } } } : {}),
      body,
    });
  };

  try {
    let result = await sendPatch(options.ifMatch);

    if (result.response.status === 412) {
      const refreshed = await fetchRawPreferences(apiClient, domainLabel, {
        queryClient: options.queryClient,
        queryKey: options.queryKey,
      });
      const latestSynced = refreshed.ok
        ? normalize(refreshed.preferences, refreshed.responseEtag)
        : null;

      if (options.retryOnConflict && latestSynced?.etag) {
        result = await sendPatch(latestSynced.etag);
      } else {
        return {
          status: 'conflict',
          latest: latestSynced,
          latestPreferences: refreshed.ok ? refreshed.preferences : null,
          etag: latestSynced?.etag ?? null,
          message: `${domainLabel} preferences changed in another session. Reloaded latest settings — try again.`,
        };
      }
    }

    if (result.response.status === 412) {
      const refreshed = await fetchRawPreferences(apiClient, domainLabel, {
        queryClient: options.queryClient,
        queryKey: options.queryKey,
      });
      const latestSynced = refreshed.ok
        ? normalize(refreshed.preferences, refreshed.responseEtag)
        : null;
      return {
        status: 'conflict',
        latest: latestSynced,
        latestPreferences: refreshed.ok ? refreshed.preferences : null,
        etag: latestSynced?.etag ?? null,
        message: `${domainLabel} preferences changed in another session. Reloaded latest settings — try again.`,
      };
    }

    if (!result.response.ok || !result.data) {
      return {
        status: 'error',
        statusCode: result.response.status,
        message: extractProblemMessage(
          result.error,
          `Could not save ${domainLabel} preferences (${result.response.status}).`,
        ),
      };
    }

    const synced = normalize(result.data, result.response.headers.get('ETag'));

    if (options.queryClient) {
      const key = options.queryKey ?? APPEARANCE_PREFERENCES_QUERY_KEY;
      options.queryClient.setQueryData(key, result.data);
      recordQuerySeq(result.response, { client: options.queryClient, queryKey: key });
    }

    return {
      status: 'ok',
      synced,
      preferences: result.data,
      etag: synced.etag,
    };
  } catch (error) {
    return {
      status: 'error',
      message: extractProblemMessage(
        error,
        `Could not reach Instance to save ${domainLabel} preferences.`,
      ),
    };
  }
}

export async function patchCalendarPreferences(
  apiClient: OutpostApiClient,
  options: PatchCalendarPreferencesOptions,
): Promise<PatchCalendarPreferencesResult> {
  const body = buildCalendarPreferencePatchBody(options.patch);
  if (Object.keys(body).length === 0) {
    return {
      status: 'error',
      message: 'No Calendar preference fields specified to update.',
    };
  }
  const res = await executeDomainPreferencesPatch(
    apiClient,
    body,
    'Calendar',
    normalizeServerCalendarPreferences,
    options,
  );
  if (res.status === 'ok') {
    return {
      status: 'ok',
      calendar: res.synced,
      preferences: res.preferences,
      etag: res.etag,
    };
  }
  return res;
}

export async function patchTasksPreferences(
  apiClient: OutpostApiClient,
  options: PatchTasksPreferencesOptions,
): Promise<PatchTasksPreferencesResult> {
  const body = buildTasksPreferencePatchBody(options.patch);
  if (Object.keys(body).length === 0) {
    return {
      status: 'error',
      message: 'No Tasks preference fields specified to update.',
    };
  }
  const res = await executeDomainPreferencesPatch(
    apiClient,
    body,
    'Tasks',
    normalizeServerTasksPreferences,
    options,
  );
  if (res.status === 'ok') {
    return {
      status: 'ok',
      tasks: res.synced,
      preferences: res.preferences,
      etag: res.etag,
    };
  }
  return res;
}
