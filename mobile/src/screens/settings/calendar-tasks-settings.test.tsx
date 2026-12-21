import type { OutpostApiClient } from '@outpost/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { Dimensions, StyleSheet } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { MOBILE_CAPABILITIES } from '@/auth';
import type { CalendarResource } from '@/calendar-primitives';
import type { AuthSessionProvider } from '@/core';
import { requestSettingsSection, resetSettingsSectionRequest } from '@/navigation';
import {
  surfaceMetrics,
  ThemeProvider,
  type EffectiveSurface,
  type ModePreference,
  type PaletteId,
  type SurfaceStyle,
} from '@/theme';
import * as themeTokens from '@/theme/tokens';

import {
  buildCalendarPreferencePatchBody,
  buildTasksPreferencePatchBody,
  buildWebCalendarImportSettingsUrl,
  buildWebCalendarSyncSettingsUrl,
  normalizeServerCalendarPreferences,
  normalizeServerTasksPreferences,
  patchCalendarPreferences,
  patchTasksPreferences,
  TASKS_DEFAULT_TIMED_REMINDER_OPTIONS,
} from './calendar-tasks-settings-service';
import { CalendarSettingsScreen } from './CalendarSettingsScreen';
import { SettingsScreen } from './SettingsScreen';
import { TasksSettingsScreen } from './TasksSettingsScreen';

function makeServerPreferences(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    theme: 'graphite',
    mode: 'light',
    surface: 'inset',
    calendar_timezone: '',
    calendar_week_start: 'sunday',
    calendar_time_format: '12h',
    date_format: 'auto',
    calendar_default_id: '',
    calendar_birthdays_enabled: true,
    calendar_tasks_enabled: true,
    tasks_auto_archive: '2w',
    tasks_default_timed_reminder: 'at_time',
    tasks_default_date_reminder: 'none',
    tasks_date_reminder_time: '09:00',
    etag: '"prefs-v1"',
    ...overrides,
  };
}

function makeCalendar(overrides: Partial<CalendarResource> = {}): CalendarResource {
  return {
    id: 'cal_personal',
    name: 'Personal',
    slug: 'personal',
    color: '#3b82f6',
    hidden: false,
    dav_exposed: true,
    read_only: false,
    order: 0,
    etag: '"cal-1"',
    ...overrides,
  };
}

function makeSignedInSession(instanceUrl = 'https://outpost.example.com'): AuthSessionProvider {
  return {
    state: {
      status: 'signed_in',
      instanceUrl,
      familyId: 'fam_1',
      userId: 'usr_1',
      isAdmin: false,
      protocolStatus: 'compatible',
      capabilities: [MOBILE_CAPABILITIES.MOBILE_OAUTH],
    },
    getAccessToken: async () => 'token',
    refreshSession: async () => ({
      status: 'ok',
      accessToken: 'token',
      accessExpiresAt: '2099-01-01T00:00:00Z',
    }),
    signOut: async () => undefined,
  };
}

interface MockPrefsApiState {
  prefs: Record<string, unknown>;
  calendars: CalendarResource[];
  patchCalls: { ifMatch?: string; body: Record<string, unknown> }[];
  failNextPrefsGet: boolean;
  conflictNextPatch: boolean;
  conflictServerOverrides: Partial<Record<string, unknown>>;
  nextPatchGate: Promise<void> | null;
  nextEtagVersion: number;
}

function createMockPrefsApiClient(initial?: Partial<MockPrefsApiState>): {
  apiClient: OutpostApiClient;
  state: MockPrefsApiState;
} {
  const state: MockPrefsApiState = {
    prefs: makeServerPreferences(),
    calendars: [
      makeCalendar({
        id: 'cal_hidden_local',
        name: 'Hidden Local',
        slug: 'hidden-local',
        color: '#64748b',
        hidden: true,
        order: 0,
      }),
      makeCalendar({
        id: 'cal_google',
        name: 'Google Work',
        slug: 'google-work',
        color: '#10b981',
        sync_connection_id: 'sc_google',
        order: 1,
      }),
      makeCalendar({
        id: 'cal_personal',
        name: 'Personal',
        slug: 'personal',
        color: '#3b82f6',
        order: 2,
      }),
      makeCalendar({
        id: 'cal_holidays',
        name: 'Holidays',
        slug: 'holidays',
        color: '#f59e0b',
        read_only: true,
        order: 3,
      }),
    ],
    patchCalls: [],
    failNextPrefsGet: false,
    conflictNextPatch: false,
    conflictServerOverrides: {},
    nextPatchGate: null,
    nextEtagVersion: 2,
    ...initial,
  };

  const apiClient = {
    GET: jest.fn(async (reqPath: string) => {
      if (reqPath === '/api/v1/me/preferences') {
        if (state.failNextPrefsGet) {
          state.failNextPrefsGet = false;
          return {
            error: { title: 'Service Unavailable', detail: 'Server temporarily unavailable.' },
            response: new Response(null, { status: 503 }),
          };
        }
        return {
          data: { ...state.prefs },
          response: new Response(null, {
            status: 200,
            headers: { ETag: String(state.prefs.etag ?? '') },
          }),
        };
      }
      if (reqPath === '/api/v1/calendars') {
        return {
          data: { items: state.calendars, has_more: false, next_cursor: null },
          response: new Response(null, { status: 200 }),
        };
      }
      return {
        error: { title: 'Not Found' },
        response: new Response(null, { status: 404 }),
      };
    }),
    PATCH: jest.fn(
      async (
        _reqPath: string,
        opts: { params?: { header?: { 'If-Match'?: string } }; body: Record<string, unknown> },
      ) => {
        if (state.nextPatchGate) {
          const gate = state.nextPatchGate;
          state.nextPatchGate = null;
          await gate;
        }
        state.patchCalls.push({
          ifMatch: opts.params?.header?.['If-Match'],
          body: { ...opts.body },
        });
        if (state.conflictNextPatch) {
          state.conflictNextPatch = false;
          const etag = `"prefs-v${state.nextEtagVersion++}"`;
          state.prefs = {
            ...state.prefs,
            ...state.conflictServerOverrides,
            etag,
          };
          return {
            error: { title: 'Precondition Failed', detail: 'Preferences changed.' },
            response: new Response(null, { status: 412 }),
          };
        }
        const etag = `"prefs-v${state.nextEtagVersion++}"`;
        state.prefs = {
          ...state.prefs,
          ...opts.body,
          etag,
        };
        return {
          data: { ...state.prefs },
          response: new Response(null, {
            status: 200,
            headers: { ETag: etag },
          }),
        };
      },
    ),
  } as unknown as OutpostApiClient;

  return { apiClient, state };
}

describe('calendar-tasks-settings-service', () => {
  it('normalizes Calendar and Tasks preferences with safe fallbacks', () => {
    expect(
      normalizeServerCalendarPreferences(
        {
          calendar_timezone: 'America/New_York',
          calendar_week_start: 'monday',
          calendar_time_format: '24h',
          date_format: 'ymd',
          calendar_default_id: 'cal_work',
          calendar_birthdays_enabled: false,
          calendar_tasks_enabled: false,
          etag: '"v5"',
        },
        null,
      ),
    ).toEqual({
      timezone: 'America/New_York',
      weekStart: 'monday',
      timeFormat: '24h',
      dateFormat: 'ymd',
      defaultCalendarId: 'cal_work',
      birthdaysEnabled: false,
      tasksEnabled: false,
      etag: '"v5"',
    });

    expect(
      normalizeServerCalendarPreferences(
        {
          calendar_timezone: 'Not/A_Real_Zone',
        },
        '"header-etag"',
      ),
    ).toEqual({
      timezone: '',
      weekStart: 'sunday',
      timeFormat: '12h',
      dateFormat: 'auto',
      defaultCalendarId: '',
      birthdaysEnabled: true,
      tasksEnabled: true,
      etag: '"header-etag"',
    });

    expect(
      normalizeServerTasksPreferences(
        {
          tasks_auto_archive: '1m',
          tasks_default_timed_reminder: '15m',
          tasks_default_date_reminder: 'day_before',
          tasks_date_reminder_time: '08:30',
          calendar_time_format: '24h',
          etag: '"v6"',
        },
        null,
      ),
    ).toEqual({
      autoArchive: '1m',
      defaultTimedReminder: '15m',
      defaultDateReminder: 'day_before',
      dateReminderTime: '08:30',
      timeFormat: '24h',
      etag: '"v6"',
    });

    expect(
      normalizeServerTasksPreferences(
        {
          tasks_date_reminder_time: '9:00',
        },
        '"v7"',
      ),
    ).toEqual({
      autoArchive: '2w',
      defaultTimedReminder: 'at_time',
      defaultDateReminder: 'none',
      dateReminderTime: '09:00',
      timeFormat: '12h',
      etag: '"v7"',
    });
  });

  it('builds strictly isolated Calendar and Tasks PATCH bodies without Appearance or Mail fields', () => {
    const calBody = buildCalendarPreferencePatchBody({
      timezone: 'Europe/Berlin',
      weekStart: 'monday',
      timeFormat: '24h',
      dateFormat: 'dmy',
      defaultCalendarId: 'cal_work',
      birthdaysEnabled: false,
      tasksEnabled: true,
    });
    expect(calBody).toEqual({
      calendar_timezone: 'Europe/Berlin',
      calendar_week_start: 'monday',
      calendar_time_format: '24h',
      date_format: 'dmy',
      calendar_default_id: 'cal_work',
      calendar_birthdays_enabled: false,
      calendar_tasks_enabled: true,
    });
    expect(buildCalendarPreferencePatchBody({ timezone: '' })).toEqual({
      calendar_timezone: '',
    });
    expect(buildCalendarPreferencePatchBody({ timezone: 'Not/A_Zone' })).toEqual({});
    expect(buildCalendarPreferencePatchBody({ defaultCalendarId: '' })).toEqual({
      calendar_default_id: '',
    });
    expect(Object.keys(calBody)).not.toContain('surface');
    expect(Object.keys(calBody)).not.toContain('theme');
    expect(Object.keys(calBody)).not.toContain('mode');
    expect(Object.keys(calBody)).not.toContain('mail_density');

    const tasksBody = buildTasksPreferencePatchBody({
      autoArchive: '1w',
      defaultTimedReminder: '30m',
      defaultDateReminder: 'on_day',
      dateReminderTime: '07:45',
    });
    expect(tasksBody).toEqual({
      tasks_auto_archive: '1w',
      tasks_default_timed_reminder: '30m',
      tasks_default_date_reminder: 'on_day',
      tasks_date_reminder_time: '07:45',
    });
    expect(buildTasksPreferencePatchBody({ dateReminderTime: '25:00' })).toEqual({});
    expect(buildTasksPreferencePatchBody({ dateReminderTime: '9:00' })).toEqual({});
    expect(Object.keys(tasksBody)).not.toContain('surface');
    expect(Object.keys(tasksBody)).not.toContain('theme');
    expect(Object.keys(tasksBody)).not.toContain('mode');
  });

  it('handles 412 conflict refresh and retryOnConflict for Calendar and Tasks preference PATCHes', async () => {
    const { apiClient: calClient, state: calState } = createMockPrefsApiClient();
    calState.conflictNextPatch = true;
    calState.conflictServerOverrides = { calendar_time_format: '24h' };

    const calConflict = await patchCalendarPreferences(calClient, {
      patch: { weekStart: 'monday' },
      ifMatch: '"prefs-v1"',
    });
    expect(calConflict.status).toBe('conflict');
    if (calConflict.status === 'conflict') {
      expect(calConflict.etag).toBe('"prefs-v2"');
      expect(calConflict.latest?.timeFormat).toBe('24h');
    }

    const { apiClient: tasksClient, state: tasksState } = createMockPrefsApiClient();
    tasksState.conflictNextPatch = true;
    tasksState.conflictServerOverrides = { tasks_auto_archive: 'never' };

    const tasksRetry = await patchTasksPreferences(tasksClient, {
      patch: { defaultDateReminder: 'on_day' },
      ifMatch: '"prefs-v1"',
      retryOnConflict: true,
    });
    expect(tasksRetry.status).toBe('ok');
    if (tasksRetry.status === 'ok') {
      expect(tasksRetry.tasks.autoArchive).toBe('never');
      expect(tasksRetry.tasks.defaultDateReminder).toBe('on_day');
      expect(tasksRetry.etag).toBe('"prefs-v3"');
    }
    expect(tasksState.patchCalls).toEqual([
      { ifMatch: '"prefs-v1"', body: { tasks_default_date_reminder: 'on_day' } },
      { ifMatch: '"prefs-v2"', body: { tasks_default_date_reminder: 'on_day' } },
    ]);
  });

  it('builds canonical HTTPS web Settings URLs for Sync Connections and .ics import and rejects unsafe URLs', () => {
    expect(buildWebCalendarSyncSettingsUrl('https://outpost.example.com/app/calendar')).toBe(
      'https://outpost.example.com/settings/calendar-contacts',
    );
    expect(buildWebCalendarImportSettingsUrl('https://outpost.example.com:8443/')).toBe(
      'https://outpost.example.com:8443/settings/calendar#calendar-import',
    );
    expect(buildWebCalendarSyncSettingsUrl('http://outpost.example.com')).toBeNull();
    expect(buildWebCalendarImportSettingsUrl('https://user:pass@outpost.example.com')).toBeNull();
    expect(buildWebCalendarSyncSettingsUrl('')).toBeNull();
    expect(buildWebCalendarImportSettingsUrl(null)).toBeNull();
  });
});

async function renderCalendarSettings(options: {
  width?: number;
  height?: number;
  paletteId?: PaletteId;
  mode?: ModePreference;
  surface?: SurfaceStyle;
  apiClient?: OutpostApiClient | null;
  authSession?: AuthSessionProvider;
  deviceTimezone?: string;
  openWebBrowser?: (url: string) => Promise<void>;
} = {}) {
  const width = options.width ?? 375;
  const height = options.height ?? 812;
  jest.spyOn(Dimensions, 'get').mockReturnValue({
    width,
    height,
    scale: 2,
    fontScale: 1,
  });

  return render(
    <SafeAreaProvider
      initialMetrics={{
        frame: { x: 0, y: 0, width, height },
        insets: { top: 20, right: 0, bottom: 20, left: 0 },
      }}
    >
      <ThemeProvider
        initialPaletteId={options.paletteId ?? 'graphite'}
        initialMode={options.mode ?? 'light'}
        initialSurface={options.surface ?? 'inset'}
      >
        <CalendarSettingsScreen
          apiClient={options.apiClient}
          authSession={options.authSession}
          deviceTimezone={options.deviceTimezone}
          openWebBrowser={options.openWebBrowser}
        />
      </ThemeProvider>
    </SafeAreaProvider>,
  );
}

describe('Settings -> CalendarSettingsScreen', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('loads and saves every Calendar setting via PATCH /api/v1/me/preferences with sequential If-Match ETags', async () => {
    const { apiClient, state } = createMockPrefsApiClient();
    const authSession = makeSignedInSession();
    const openWebBrowser = jest.fn(async () => undefined);

    await renderCalendarSettings({
      apiClient,
      authSession,
      deviceTimezone: 'America/Los_Angeles',
      openWebBrowser,
    });

    await waitFor(() => {
      expect(screen.getByTestId('calendar-settings-default-calendar-picker-trigger')).toBeTruthy();
      expect(screen.getByTestId('calendar-settings-birthdays-switch').props.value).toBe(true);
      expect(screen.getByTestId('calendar-settings-tasks-switch').props.value).toBe(true);
    });

    // Automatic resolves to the first visible writable calendar (including synced Google Work,
    // skipping hidden local calendars) and never fires a spurious PATCH on mount.
    expect(screen.getByTestId('calendar-settings-default-calendar-value').props.children).toBe(
      'Automatic (Google Work)',
    );
    expect(state.patchCalls).toHaveLength(0);

    // 1. Time zone via Wave 1 TimeZonePicker -> Europe/Berlin, then reset to device zone ('').
    await fireEvent.press(screen.getByTestId('calendar-settings-timezone-picker-trigger'));
    await fireEvent.press(screen.getByTestId('calendar-settings-timezone-picker-option-Europe/Berlin'));
    await waitFor(() => {
      expect(screen.getByTestId('calendar-settings-timezone-reset')).toBeTruthy();
    });
    await fireEvent.press(screen.getByTestId('calendar-settings-timezone-reset'));

    // 2. Week start -> Monday.
    await fireEvent.press(screen.getByTestId('calendar-settings-week-start-monday'));

    // 3. Time format -> 24-hour.
    await fireEvent.press(screen.getByTestId('calendar-settings-time-format-24h'));

    // 4. Date format -> DD/MM/YYYY.
    await fireEvent.press(screen.getByTestId('calendar-settings-date-format-dmy'));

    // 5. Default calendar lists Automatic + all writable calendars (local & synced) and omits read-only.
    await fireEvent.press(screen.getByTestId('calendar-settings-default-calendar-picker-trigger'));
    expect(screen.getByTestId('calendar-settings-default-calendar-picker-option-auto')).toBeTruthy();
    expect(
      screen.getByTestId('calendar-settings-default-calendar-picker-option-cal_google'),
    ).toBeTruthy();
    expect(
      screen.getByTestId('calendar-settings-default-calendar-picker-option-cal_personal'),
    ).toBeTruthy();
    expect(
      screen.queryByTestId('calendar-settings-default-calendar-picker-option-cal_holidays'),
    ).toBeNull();

    // Pick synced writable calendar Google Work, then reset to Automatic ('').
    await fireEvent.press(
      screen.getByTestId('calendar-settings-default-calendar-picker-option-cal_google'),
    );
    await waitFor(() => {
      expect(screen.getByTestId('calendar-settings-default-calendar-value').props.children).toBe(
        'Google Work',
      );
      expect(screen.getByTestId('calendar-settings-default-calendar-reset')).toBeTruthy();
    });
    await fireEvent.press(screen.getByTestId('calendar-settings-default-calendar-reset'));

    // 6. Birthdays switch -> OFF.
    await fireEvent.press(screen.getByTestId('calendar-settings-birthdays-row'));

    // 7. Tasks calendar switch -> OFF.
    await fireEvent.press(screen.getByTestId('calendar-settings-tasks-row'));

    await waitFor(() => {
      expect(state.patchCalls).toHaveLength(9);
    });

    expect(state.patchCalls.map((call) => call.body)).toEqual([
      { calendar_timezone: 'Europe/Berlin' },
      { calendar_timezone: '' },
      { calendar_week_start: 'monday' },
      { calendar_time_format: '24h' },
      { date_format: 'dmy' },
      { calendar_default_id: 'cal_google' },
      { calendar_default_id: '' },
      { calendar_birthdays_enabled: false },
      { calendar_tasks_enabled: false },
    ]);

    expect(state.patchCalls.map((call) => call.ifMatch)).toEqual([
      '"prefs-v1"',
      '"prefs-v2"',
      '"prefs-v3"',
      '"prefs-v4"',
      '"prefs-v5"',
      '"prefs-v6"',
      '"prefs-v7"',
      '"prefs-v8"',
      '"prefs-v9"',
    ]);

    for (const call of state.patchCalls) {
      expect(call.body).not.toHaveProperty('theme');
      expect(call.body).not.toHaveProperty('mode');
      expect(call.body).not.toHaveProperty('surface');
      expect(call.body).not.toHaveProperty('mail_invite_calendar_id');
    }

    // Explicit web Settings links for Sync Connections and .ics import.
    await fireEvent.press(screen.getByTestId('calendar-settings-open-web-sync'));
    await fireEvent.press(screen.getByTestId('calendar-settings-open-web-import'));

    await waitFor(() => {
      expect(openWebBrowser).toHaveBeenCalledWith(
        'https://outpost.example.com/settings/calendar-contacts',
      );
      expect(openWebBrowser).toHaveBeenCalledWith(
        'https://outpost.example.com/settings/calendar#calendar-import',
      );
    });
  });

  it('recovers from a 412 conflict by reloading latest server preferences and retrying with refreshed If-Match', async () => {
    const { apiClient, state } = createMockPrefsApiClient();
    const authSession = makeSignedInSession();

    await renderCalendarSettings({ apiClient, authSession });

    await waitFor(() => {
      expect(
        screen.getByTestId('calendar-settings-week-start-sunday').props.accessibilityState,
      ).toMatchObject({
        selected: true,
        disabled: false,
      });
    });

    state.conflictNextPatch = true;
    state.conflictServerOverrides = {
      calendar_time_format: '24h',
      calendar_birthdays_enabled: false,
    };

    await fireEvent.press(screen.getByTestId('calendar-settings-week-start-monday'));

    await waitFor(() => {
      expect(screen.getByTestId('calendar-settings-sync-notice')).toBeTruthy();
      expect(
        screen.getByTestId('calendar-settings-time-format-24h').props.accessibilityState,
      ).toMatchObject({ selected: true });
      expect(screen.getByTestId('calendar-settings-birthdays-switch').props.value).toBe(false);
    });

    expect(state.patchCalls[0]).toEqual({
      ifMatch: '"prefs-v1"',
      body: { calendar_week_start: 'monday' },
    });

    // Retry after 412 refresh uses refreshed ETag `"prefs-v2"` and clears the conflict banner.
    await fireEvent.press(screen.getByTestId('calendar-settings-week-start-monday'));

    await waitFor(() => {
      expect(state.patchCalls).toHaveLength(2);
      expect(screen.queryByTestId('calendar-settings-sync-notice')).toBeNull();
      expect(
        screen.getByTestId('calendar-settings-week-start-monday').props.accessibilityState,
      ).toMatchObject({ selected: true });
    });

    expect(state.patchCalls[1]).toEqual({
      ifMatch: '"prefs-v2"',
      body: { calendar_week_start: 'monday' },
    });
  });

  it('keeps controls disabled and blocks unguarded PATCHes when initial GET fails until retry succeeds', async () => {
    const { apiClient, state } = createMockPrefsApiClient({
      failNextPrefsGet: true,
    });
    const authSession = makeSignedInSession();

    await renderCalendarSettings({ apiClient, authSession });

    await waitFor(() => {
      expect(screen.getByTestId('calendar-settings-load-error')).toBeTruthy();
    });

    expect(
      screen.getByTestId('calendar-settings-week-start-monday').props.accessibilityState,
    ).toMatchObject({ disabled: true });
    await fireEvent.press(screen.getByTestId('calendar-settings-week-start-monday'));
    expect(state.patchCalls).toHaveLength(0);

    // Pressing Try again reloads preferences and unlocks guarded If-Match saves.
    await fireEvent.press(screen.getByTestId('calendar-settings-load-retry'));
    await waitFor(() => {
      expect(screen.queryByTestId('calendar-settings-load-error')).toBeNull();
      expect(
        screen.getByTestId('calendar-settings-week-start-monday').props.accessibilityState,
      ).toMatchObject({ disabled: false });
    });

    await fireEvent.press(screen.getByTestId('calendar-settings-week-start-monday'));
    await waitFor(() => {
      expect(state.patchCalls).toHaveLength(1);
    });
    expect(state.patchCalls[0]).toEqual({
      ifMatch: '"prefs-v1"',
      body: { calendar_week_start: 'monday' },
    });
  });

  it('aborts queued stale edits after a 412 conflict so the conflict notice is never silently cleared', async () => {
    const { apiClient, state } = createMockPrefsApiClient();
    const authSession = makeSignedInSession();

    await renderCalendarSettings({ apiClient, authSession });

    await waitFor(() => {
      expect(
        screen.getByTestId('calendar-settings-week-start-sunday').props.accessibilityState,
      ).toMatchObject({ selected: true, disabled: false });
    });

    let releaseFirstPatch!: () => void;
    state.nextPatchGate = new Promise<void>((resolve) => {
      releaseFirstPatch = resolve;
    });
    state.conflictNextPatch = true;
    state.conflictServerOverrides = { calendar_time_format: '24h' };

    // Enqueue edit A (in flight) and edit B (queued behind A) before A resolves with 412.
    await fireEvent.press(screen.getByTestId('calendar-settings-week-start-monday'));
    await fireEvent.press(screen.getByTestId('calendar-settings-birthdays-row'));

    await act(async () => {
      releaseFirstPatch();
    });

    await waitFor(() => {
      expect(screen.getByTestId('calendar-settings-sync-notice')).toBeTruthy();
      expect(
        screen.getByTestId('calendar-settings-time-format-24h').props.accessibilityState,
      ).toMatchObject({ selected: true });
      expect(screen.getByTestId('calendar-settings-birthdays-switch').props.value).toBe(true);
    });

    // Queued edit B was aborted — only edit A hit the network, and conflict notice stays visible.
    expect(state.patchCalls).toHaveLength(1);
    expect(state.patchCalls[0]).toEqual({
      ifMatch: '"prefs-v1"',
      body: { calendar_week_start: 'monday' },
    });

    // A fresh user tap after the conflict succeeds with refreshed ETag `"prefs-v2"` and clears notice.
    await fireEvent.press(screen.getByTestId('calendar-settings-birthdays-row'));
    await waitFor(() => {
      expect(state.patchCalls).toHaveLength(2);
      expect(screen.queryByTestId('calendar-settings-sync-notice')).toBeNull();
    });
    expect(state.patchCalls[1]).toEqual({
      ifMatch: '"prefs-v2"',
      body: { calendar_birthdays_enabled: false },
    });
  });
});

async function renderTasksSettings(options: {
  width?: number;
  height?: number;
  paletteId?: PaletteId;
  mode?: ModePreference;
  surface?: SurfaceStyle;
  apiClient?: OutpostApiClient | null;
} = {}) {
  const width = options.width ?? 375;
  const height = options.height ?? 812;
  jest.spyOn(Dimensions, 'get').mockReturnValue({
    width,
    height,
    scale: 2,
    fontScale: 1,
  });

  return render(
    <SafeAreaProvider
      initialMetrics={{
        frame: { x: 0, y: 0, width, height },
        insets: { top: 20, right: 0, bottom: 20, left: 0 },
      }}
    >
      <ThemeProvider
        initialPaletteId={options.paletteId ?? 'graphite'}
        initialMode={options.mode ?? 'light'}
        initialSurface={options.surface ?? 'inset'}
      >
        <TasksSettingsScreen apiClient={options.apiClient} />
      </ThemeProvider>
    </SafeAreaProvider>,
  );
}

describe('Settings -> TasksSettingsScreen', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('loads and saves every Tasks setting via PATCH /api/v1/me/preferences with sequential If-Match ETags', async () => {
    const { apiClient, state } = createMockPrefsApiClient({
      prefs: makeServerPreferences({
        calendar_time_format: '24h',
        tasks_auto_archive: '2w',
        tasks_default_timed_reminder: 'at_time',
        tasks_default_date_reminder: 'none',
        tasks_date_reminder_time: '09:00',
      }),
    });

    await renderTasksSettings({ apiClient });

    await waitFor(() => {
      expect(
        screen.getByTestId('tasks-settings-auto-archive-2w').props.accessibilityState,
      ).toMatchObject({ selected: true, disabled: false });
      expect(screen.getByTestId('tasks-settings-timed-reminder-value').props.children).toBe(
        'At the due time',
      );
      expect(screen.getByTestId('tasks-settings-date-reminder-time-value').props.children).toBe(
        '09:00',
      );
    });

    // 1. Auto-archive -> After 1 month.
    await fireEvent.press(screen.getByTestId('tasks-settings-auto-archive-1m'));

    // 2. Default timed reminder -> expand picker, verify all 7 options, select 15 minutes before.
    await fireEvent.press(screen.getByTestId('tasks-settings-timed-reminder-row'));
    for (const option of TASKS_DEFAULT_TIMED_REMINDER_OPTIONS) {
      expect(
        screen.getByTestId(`tasks-settings-timed-reminder-option-${option.value}`),
      ).toBeTruthy();
    }
    await fireEvent.press(screen.getByTestId('tasks-settings-timed-reminder-option-15m'));

    // 3. Default date reminder -> The day before.
    await fireEvent.press(screen.getByTestId('tasks-settings-date-reminder-day_before'));

    // 4. Time of day for date-only reminders -> 08:30 via CalendarTimePickerModal.
    await fireEvent.press(screen.getByTestId('tasks-settings-date-reminder-time-row'));
    await fireEvent.press(
      screen.getByTestId('tasks-settings-date-reminder-time-modal-slot-08:30'),
    );

    await waitFor(() => {
      expect(state.patchCalls).toHaveLength(4);
      expect(screen.getByTestId('tasks-settings-date-reminder-time-value').props.children).toBe(
        '08:30',
      );
    });

    expect(state.patchCalls.map((call) => call.body)).toEqual([
      { tasks_auto_archive: '1m' },
      { tasks_default_timed_reminder: '15m' },
      { tasks_default_date_reminder: 'day_before' },
      { tasks_date_reminder_time: '08:30' },
    ]);

    expect(state.patchCalls.map((call) => call.ifMatch)).toEqual([
      '"prefs-v1"',
      '"prefs-v2"',
      '"prefs-v3"',
      '"prefs-v4"',
    ]);

    for (const call of state.patchCalls) {
      expect(call.body).not.toHaveProperty('theme');
      expect(call.body).not.toHaveProperty('mode');
      expect(call.body).not.toHaveProperty('surface');
    }
  });

  it('recovers from a 412 conflict by reloading latest server preferences and retrying with refreshed If-Match', async () => {
    const { apiClient, state } = createMockPrefsApiClient();

    await renderTasksSettings({ apiClient });

    await waitFor(() => {
      expect(
        screen.getByTestId('tasks-settings-auto-archive-2w').props.accessibilityState,
      ).toMatchObject({ selected: true, disabled: false });
    });

    state.conflictNextPatch = true;
    state.conflictServerOverrides = {
      tasks_auto_archive: 'never',
      tasks_default_timed_reminder: '30m',
    };

    await fireEvent.press(screen.getByTestId('tasks-settings-auto-archive-1w'));

    await waitFor(() => {
      expect(screen.getByTestId('tasks-settings-sync-notice')).toBeTruthy();
      expect(
        screen.getByTestId('tasks-settings-auto-archive-never').props.accessibilityState,
      ).toMatchObject({ selected: true });
      expect(screen.getByTestId('tasks-settings-timed-reminder-value').props.children).toBe(
        '30 minutes before',
      );
    });

    expect(state.patchCalls[0]).toEqual({
      ifMatch: '"prefs-v1"',
      body: { tasks_auto_archive: '1w' },
    });

    // Retry after 412 refresh succeeds with refreshed ETag `"prefs-v2"`.
    await fireEvent.press(screen.getByTestId('tasks-settings-auto-archive-1w'));

    await waitFor(() => {
      expect(state.patchCalls).toHaveLength(2);
      expect(screen.queryByTestId('tasks-settings-sync-notice')).toBeNull();
      expect(
        screen.getByTestId('tasks-settings-auto-archive-1w').props.accessibilityState,
      ).toMatchObject({ selected: true });
    });

    expect(state.patchCalls[1]).toEqual({
      ifMatch: '"prefs-v2"',
      body: { tasks_auto_archive: '1w' },
    });
  });

  it('keeps controls disabled when initial GET fails until retry succeeds and aborts queued stale edits on 412', async () => {
    const { apiClient, state } = createMockPrefsApiClient({
      failNextPrefsGet: true,
    });

    await renderTasksSettings({ apiClient });

    await waitFor(() => {
      expect(screen.getByTestId('tasks-settings-load-error')).toBeTruthy();
    });

    expect(
      screen.getByTestId('tasks-settings-auto-archive-1w').props.accessibilityState,
    ).toMatchObject({ disabled: true });
    await fireEvent.press(screen.getByTestId('tasks-settings-auto-archive-1w'));
    expect(state.patchCalls).toHaveLength(0);

    // Retry initial load -> succeeds and unlocks controls.
    await fireEvent.press(screen.getByTestId('tasks-settings-load-retry'));
    await waitFor(() => {
      expect(screen.queryByTestId('tasks-settings-load-error')).toBeNull();
      expect(
        screen.getByTestId('tasks-settings-auto-archive-1w').props.accessibilityState,
      ).toMatchObject({ disabled: false });
    });

    // Enqueue edit A (in flight -> 412) and edit B (queued behind A); B must abort and keep notice visible.
    let releaseFirstPatch!: () => void;
    state.nextPatchGate = new Promise<void>((resolve) => {
      releaseFirstPatch = resolve;
    });
    state.conflictNextPatch = true;
    state.conflictServerOverrides = { tasks_auto_archive: 'never' };

    await fireEvent.press(screen.getByTestId('tasks-settings-auto-archive-1w'));
    await fireEvent.press(screen.getByTestId('tasks-settings-date-reminder-on_day'));

    await act(async () => {
      releaseFirstPatch();
    });

    await waitFor(() => {
      expect(screen.getByTestId('tasks-settings-sync-notice')).toBeTruthy();
      expect(
        screen.getByTestId('tasks-settings-auto-archive-never').props.accessibilityState,
      ).toMatchObject({ selected: true });
    });
    expect(state.patchCalls).toHaveLength(1);

    // Fresh user edit after conflict uses refreshed ETag `"prefs-v2"` and clears notice.
    await fireEvent.press(screen.getByTestId('tasks-settings-date-reminder-on_day'));
    await waitFor(() => {
      expect(state.patchCalls).toHaveLength(2);
      expect(screen.queryByTestId('tasks-settings-sync-notice')).toBeNull();
    });
    expect(state.patchCalls[1]).toEqual({
      ifMatch: '"prefs-v2"',
      body: { tasks_default_date_reminder: 'on_day' },
    });
  });
});

describe('Settings -> SettingsScreen Calendar & Tasks wiring and Surface parity', () => {
  afterEach(() => {
    resetSettingsSectionRequest();
    jest.restoreAllMocks();
  });

  it('wires calendar and tasks into SettingsScreen and settings-section-bus while omitting Notifications', async () => {
    jest.spyOn(Dimensions, 'get').mockReturnValue({
      width: 1024,
      height: 768,
      scale: 2,
      fontScale: 1,
    });

    requestSettingsSection('calendar');

    await render(
      <SafeAreaProvider
        initialMetrics={{
          frame: { x: 0, y: 0, width: 1024, height: 768 },
          insets: { top: 20, right: 0, bottom: 20, left: 0 },
        }}
      >
        <ThemeProvider initialPaletteId="graphite" initialMode="light" initialSurface="inset">
          <SettingsScreen />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    expect(screen.getByTestId('settings-nav-calendar')).toBeTruthy();
    expect(screen.getByTestId('settings-nav-tasks')).toBeTruthy();
    expect(screen.queryByTestId('settings-nav-notifications')).toBeNull();
    expect(screen.getByTestId('calendar-settings-screen')).toBeTruthy();

    // Switching via settings-section-bus navigates live to Tasks settings.
    await act(async () => {
      requestSettingsSection('tasks');
    });
    await waitFor(() => {
      expect(screen.getByTestId('tasks-settings-screen')).toBeTruthy();
    });

    // Tapping Calendar nav row returns to Calendar settings.
    await fireEvent.press(screen.getByTestId('settings-nav-calendar'));
    expect(screen.getByTestId('calendar-settings-screen')).toBeTruthy();
  });

  it('renders Calendar and Tasks settings across all 3 tablet Surface styles and Phone look in Light and Dark modes', async () => {
    const configs: readonly {
      readonly label: string;
      readonly width: number;
      readonly height: number;
      readonly mode: ModePreference;
      readonly surface: SurfaceStyle;
      readonly isTablet: boolean;
    }[] = [
      { label: 'tablet-inset-light', width: 1024, height: 768, mode: 'light', surface: 'inset', isTablet: true },
      { label: 'tablet-inset-dark', width: 1024, height: 768, mode: 'dark', surface: 'inset', isTablet: true },
      { label: 'tablet-hybrid-light', width: 1024, height: 768, mode: 'light', surface: 'hybrid', isTablet: true },
      { label: 'tablet-hybrid-dark', width: 1024, height: 768, mode: 'dark', surface: 'hybrid', isTablet: true },
      { label: 'tablet-flat-light', width: 1024, height: 768, mode: 'light', surface: 'flat', isTablet: true },
      { label: 'tablet-flat-dark', width: 1024, height: 768, mode: 'dark', surface: 'flat', isTablet: true },
      { label: 'phone-light', width: 375, height: 812, mode: 'light', surface: 'inset', isTablet: false },
      { label: 'phone-dark', width: 375, height: 812, mode: 'dark', surface: 'flat', isTablet: false },
    ];

    const lightAndDarkBg = new Set<string>();

    for (const cfg of configs) {
      jest.spyOn(Dimensions, 'get').mockReturnValue({
        width: cfg.width,
        height: cfg.height,
        scale: 2,
        fontScale: 1,
      });

      const calView = await render(
        <SafeAreaProvider
          initialMetrics={{
            frame: { x: 0, y: 0, width: cfg.width, height: cfg.height },
            insets: { top: 20, right: 0, bottom: 20, left: 0 },
          }}
        >
          <ThemeProvider
            initialPaletteId="graphite"
            initialMode={cfg.mode}
            initialSurface={cfg.surface}
          >
            <SettingsScreen initialSection="calendar" />
          </ThemeProvider>
        </SafeAreaProvider>,
      );

      if (cfg.isTablet) {
        expect(screen.getByTestId('settings-screen-list-pane')).toBeTruthy();
        expect(screen.getByTestId('settings-screen-detail-pane')).toBeTruthy();
      } else {
        expect(screen.queryByTestId('settings-screen-list-pane')).toBeNull();
      }

      const calSurface = screen.getByTestId('calendar-settings-screen');
      const calSurfaceStyle = StyleSheet.flatten(calSurface.props.style);
      lightAndDarkBg.add(`${cfg.mode}:${String(calSurfaceStyle.backgroundColor)}`);

      const birthdaysRowStyle = StyleSheet.flatten(
        screen.getByTestId('calendar-settings-birthdays-row').props.style,
      );
      expect(birthdaysRowStyle.paddingHorizontal).toBe(cfg.isTablet ? 16 : 12);
      expect(screen.getByTestId('calendar-settings-timezone-picker')).toBeTruthy();
      expect(screen.getByTestId('calendar-settings-week-start-control')).toBeTruthy();
      expect(screen.getByTestId('calendar-settings-time-format-control')).toBeTruthy();
      expect(screen.getByTestId('calendar-settings-open-web-sync')).toBeTruthy();
      expect(screen.getByTestId('calendar-settings-open-web-import')).toBeTruthy();
      await calView.unmount();

      const tasksView = await render(
        <SafeAreaProvider
          initialMetrics={{
            frame: { x: 0, y: 0, width: cfg.width, height: cfg.height },
            insets: { top: 20, right: 0, bottom: 20, left: 0 },
          }}
        >
          <ThemeProvider
            initialPaletteId="graphite"
            initialMode={cfg.mode}
            initialSurface={cfg.surface}
          >
            <SettingsScreen initialSection="tasks" />
          </ThemeProvider>
        </SafeAreaProvider>,
      );

      expect(screen.getByTestId('tasks-settings-screen')).toBeTruthy();
      const timedRowStyle = StyleSheet.flatten(
        screen.getByTestId('tasks-settings-timed-reminder-row').props.style,
      );
      expect(timedRowStyle.paddingHorizontal).toBe(cfg.isTablet ? 16 : 12);
      expect(screen.getByTestId('tasks-settings-auto-archive-control')).toBeTruthy();
      expect(screen.getByTestId('tasks-settings-date-reminder-control')).toBeTruthy();
      expect(screen.getByTestId('tasks-settings-date-reminder-time-row')).toBeTruthy();
      await tasksView.unmount();
    }

    // Light and Dark modes resolve to distinct canvas backgrounds.
    const lightBgs = [...lightAndDarkBg]
      .filter((entry) => entry.startsWith('light:'))
      .map((entry) => entry.slice(6));
    const darkBgs = [...lightAndDarkBg]
      .filter((entry) => entry.startsWith('dark:'))
      .map((entry) => entry.slice(5));
    expect(lightBgs.length).toBeGreaterThan(0);
    expect(darkBgs.length).toBeGreaterThan(0);
    expect(lightBgs[0]).not.toBe(darkBgs[0]);
  });

  it('differentiates Inset & Cards, Inset & Flat, Flat Architectural, and Phone look geometry in Light and Dark modes', async () => {
    const realResolveTheme = themeTokens.resolveTheme;
    const cases: readonly {
      readonly effectiveSurface: EffectiveSurface;
      readonly width: number;
      readonly height: number;
      readonly mode: ModePreference;
      readonly expectedMargin: number;
      readonly expectedSurfaceRadius: number;
      readonly expectedRowRadius: number;
      readonly expectedRowPaddingHorizontal: number;
      readonly expectedRowCardBorderWidth: number | undefined;
    }[] = [
      {
        effectiveSurface: 'inset',
        width: 1024,
        height: 768,
        mode: 'light',
        expectedMargin: 12,
        expectedSurfaceRadius: 10,
        expectedRowRadius: 10,
        expectedRowPaddingHorizontal: 16,
        expectedRowCardBorderWidth: 1,
      },
      {
        effectiveSurface: 'inset',
        width: 1024,
        height: 768,
        mode: 'dark',
        expectedMargin: 12,
        expectedSurfaceRadius: 10,
        expectedRowRadius: 10,
        expectedRowPaddingHorizontal: 16,
        expectedRowCardBorderWidth: 1,
      },
      {
        effectiveSurface: 'hybrid',
        width: 1024,
        height: 768,
        mode: 'light',
        expectedMargin: 12,
        expectedSurfaceRadius: 10,
        expectedRowRadius: 0,
        expectedRowPaddingHorizontal: 16,
        expectedRowCardBorderWidth: undefined,
      },
      {
        effectiveSurface: 'hybrid',
        width: 1024,
        height: 768,
        mode: 'dark',
        expectedMargin: 12,
        expectedSurfaceRadius: 10,
        expectedRowRadius: 0,
        expectedRowPaddingHorizontal: 16,
        expectedRowCardBorderWidth: undefined,
      },
      {
        effectiveSurface: 'flat',
        width: 1024,
        height: 768,
        mode: 'light',
        expectedMargin: 0,
        expectedSurfaceRadius: 0,
        expectedRowRadius: 0,
        expectedRowPaddingHorizontal: 16,
        expectedRowCardBorderWidth: undefined,
      },
      {
        effectiveSurface: 'flat',
        width: 1024,
        height: 768,
        mode: 'dark',
        expectedMargin: 0,
        expectedSurfaceRadius: 0,
        expectedRowRadius: 0,
        expectedRowPaddingHorizontal: 16,
        expectedRowCardBorderWidth: undefined,
      },
      {
        effectiveSurface: 'phone',
        width: 375,
        height: 812,
        mode: 'light',
        expectedMargin: 0,
        expectedSurfaceRadius: 0,
        expectedRowRadius: 0,
        expectedRowPaddingHorizontal: 12,
        expectedRowCardBorderWidth: undefined,
      },
      {
        effectiveSurface: 'phone',
        width: 375,
        height: 812,
        mode: 'dark',
        expectedMargin: 0,
        expectedSurfaceRadius: 0,
        expectedRowRadius: 0,
        expectedRowPaddingHorizontal: 12,
        expectedRowCardBorderWidth: undefined,
      },
    ];

    const resolvedBackgrounds = new Map<string, string>();

    for (const c of cases) {
      jest.spyOn(Dimensions, 'get').mockReturnValue({
        width: c.width,
        height: c.height,
        scale: 2,
        fontScale: 1,
      });
      jest.spyOn(themeTokens, 'resolveTheme').mockImplementation((input) => {
        const base = realResolveTheme(input);
        return {
          ...base,
          effectiveSurface: c.effectiveSurface,
          surfaceMetrics: surfaceMetrics[c.effectiveSurface],
        };
      });

      const calView = await render(
        <SafeAreaProvider
          initialMetrics={{
            frame: { x: 0, y: 0, width: c.width, height: c.height },
            insets: { top: 20, right: 0, bottom: 20, left: 0 },
          }}
        >
          <ThemeProvider
            initialPaletteId="graphite"
            initialMode={c.mode}
            initialSurface={c.effectiveSurface === 'phone' ? 'inset' : c.effectiveSurface}
          >
            <CalendarSettingsScreen />
          </ThemeProvider>
        </SafeAreaProvider>,
      );

      const calSurfaceStyle = StyleSheet.flatten(
        screen.getByTestId('calendar-settings-screen').props.style,
      );
      expect(calSurfaceStyle.margin).toBe(c.expectedMargin);
      expect(calSurfaceStyle.borderRadius).toBe(c.expectedSurfaceRadius);
      resolvedBackgrounds.set(c.mode, String(calSurfaceStyle.backgroundColor));

      const birthdaysRowStyle = StyleSheet.flatten(
        screen.getByTestId('calendar-settings-birthdays-row').props.style,
      );
      expect(birthdaysRowStyle.borderRadius).toBe(c.expectedRowRadius);
      expect(birthdaysRowStyle.paddingHorizontal).toBe(c.expectedRowPaddingHorizontal);
      expect(birthdaysRowStyle.borderWidth).toBe(c.expectedRowCardBorderWidth);
      await calView.unmount();

      const tasksView = await render(
        <SafeAreaProvider
          initialMetrics={{
            frame: { x: 0, y: 0, width: c.width, height: c.height },
            insets: { top: 20, right: 0, bottom: 20, left: 0 },
          }}
        >
          <ThemeProvider
            initialPaletteId="graphite"
            initialMode={c.mode}
            initialSurface={c.effectiveSurface === 'phone' ? 'inset' : c.effectiveSurface}
          >
            <TasksSettingsScreen />
          </ThemeProvider>
        </SafeAreaProvider>,
      );

      const tasksSurfaceStyle = StyleSheet.flatten(
        screen.getByTestId('tasks-settings-screen').props.style,
      );
      expect(tasksSurfaceStyle.margin).toBe(c.expectedMargin);
      expect(tasksSurfaceStyle.borderRadius).toBe(c.expectedSurfaceRadius);

      const timedRowStyle = StyleSheet.flatten(
        screen.getByTestId('tasks-settings-timed-reminder-row').props.style,
      );
      expect(timedRowStyle.borderRadius).toBe(c.expectedRowRadius);
      expect(timedRowStyle.paddingHorizontal).toBe(c.expectedRowPaddingHorizontal);
      expect(timedRowStyle.borderWidth).toBe(c.expectedRowCardBorderWidth);
      await tasksView.unmount();
    }

    expect(resolvedBackgrounds.get('light')).not.toBe(resolvedBackgrounds.get('dark'));
  });

  it('notes Location -> Maps external_lookups_enabled preference status in CalendarSettingsScreen (#1148)', async () => {
    const makeClient = (opts: { readonly userEnabled: boolean; readonly adminAllowed: boolean }) =>
      ({
        GET: jest.fn(async (path: string) => {
          if (path === '/api/v1/me/capabilities') {
            return {
              data: {
                capabilities: ['external_lookups_preference'],
                features: { external_lookups: opts.adminAllowed },
              },
              response: { ok: true, status: 200, headers: new Headers() },
            };
          }
          if (path === '/api/v1/me/preferences') {
            return {
              data: {
                etag: '"prefs-maps-1"',
                calendar_timezone: 'UTC',
                calendar_week_start: 'sunday',
                calendar_time_format: '12h',
                calendar_date_format: 'mdy',
                calendar_default_id: '',
                calendar_birthdays_enabled: true,
                calendar_tasks_enabled: true,
                external_lookups_enabled: opts.userEnabled,
              },
              response: { ok: true, status: 200, headers: new Headers() },
            };
          }
          return { data: { items: [] }, response: { ok: true, status: 200, headers: new Headers() } };
        }),
      }) as unknown as OutpostApiClient;

    // 1) Enabled
    const qc1 = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    const view1 = await render(
      <SafeAreaProvider
        initialMetrics={{ frame: { x: 0, y: 0, width: 390, height: 844 }, insets: { top: 20, right: 0, bottom: 20, left: 0 } }}
      >
        <QueryClientProvider client={qc1}>
          <ThemeProvider initialPaletteId="graphite" initialMode="light" initialSurface="inset">
            <CalendarSettingsScreen apiClient={makeClient({ userEnabled: true, adminAllowed: true })} calendars={[]} />
          </ThemeProvider>
        </QueryClientProvider>
      </SafeAreaProvider>,
    );
    await waitFor(() => {
      expect(screen.getByTestId('calendar-settings-maps-note')).toHaveTextContent(
        /Allow optional external lookups/i,
      );
    });
    expect(screen.getByTestId('calendar-settings-maps-status')).toHaveTextContent(/On/i);
    await view1.unmount();

    // 2) Disabled by user opt-out
    const qc2 = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    const view2 = await render(
      <SafeAreaProvider
        initialMetrics={{ frame: { x: 0, y: 0, width: 390, height: 844 }, insets: { top: 20, right: 0, bottom: 20, left: 0 } }}
      >
        <QueryClientProvider client={qc2}>
          <ThemeProvider initialPaletteId="graphite" initialMode="light" initialSurface="inset">
            <CalendarSettingsScreen apiClient={makeClient({ userEnabled: false, adminAllowed: true })} calendars={[]} />
          </ThemeProvider>
        </QueryClientProvider>
      </SafeAreaProvider>,
    );
    await waitFor(() => {
      expect(screen.getByTestId('calendar-settings-maps-status')).toHaveTextContent(/Off/i);
    });
    await view2.unmount();

    // 3) Disabled by Admin
    const qc3 = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    const view3 = await render(
      <SafeAreaProvider
        initialMetrics={{ frame: { x: 0, y: 0, width: 390, height: 844 }, insets: { top: 20, right: 0, bottom: 20, left: 0 } }}
      >
        <QueryClientProvider client={qc3}>
          <ThemeProvider initialPaletteId="graphite" initialMode="light" initialSurface="inset">
            <CalendarSettingsScreen apiClient={makeClient({ userEnabled: true, adminAllowed: false })} calendars={[]} />
          </ThemeProvider>
        </QueryClientProvider>
      </SafeAreaProvider>,
    );
    await waitFor(() => {
      expect(screen.getByTestId('calendar-settings-maps-status')).toHaveTextContent(/Admin/i);
    });
    await view3.unmount();
  });
});
