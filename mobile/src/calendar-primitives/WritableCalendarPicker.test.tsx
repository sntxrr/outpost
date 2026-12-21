import type { OutpostApiClient } from '@outpost/api-client';
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { ThemeProvider } from '../theme';
import { createMemoryInviteCalendarStore } from './calendars';
import type { CalendarResource } from './types';
import {
  WritableCalendarPicker,
  WritableCalendarPickerSheet,
} from './WritableCalendarPicker';

const INITIAL_METRICS = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 20, right: 0, bottom: 20, left: 0 },
};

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

function makeResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    json: async () => body,
    clone() {
      return this;
    },
  } as unknown as Response;
}

function renderWithProviders(ui: React.ReactElement) {
  return render(
    <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
      <ThemeProvider initialMode="light">{ui}</ThemeProvider>
    </SafeAreaProvider>,
  );
}

describe('calendar-primitives/WritableCalendarPicker', () => {
  it('queries GET /api/v1/calendars, filters out read-only & synced calendars, shows color swatches, defaults to mail_invite_calendar_id, and persists selection', async () => {
    const calendars: CalendarResource[] = [
      makeCalendar({ id: 'cal_synced', name: 'Google Calendar', color: '#ef4444', sync_connection_id: 'scn_1', order: 0 }),
      makeCalendar({ id: 'cal_ro', name: 'US Holidays', color: '#a855f7', read_only: true, order: 1 }),
      makeCalendar({ id: 'cal_personal', name: 'Personal', color: '#3b82f6', order: 2 }),
      makeCalendar({ id: 'cal_work', name: 'Work Local', color: '#10b981', order: 3 }),
    ];

    const getMock = jest.fn().mockResolvedValue({
      data: { items: calendars, next_cursor: null },
      response: makeResponse(200, {}),
    });
    const patchMock = jest.fn().mockResolvedValue({
      data: { mail_invite_calendar_id: 'cal_personal', etag: '"prefs-v2"' },
      response: makeResponse(200, {}, { ETag: '"prefs-v2"' }),
    });
    const apiClient = { GET: getMock, PATCH: patchMock } as unknown as OutpostApiClient;
    const localStore = createMemoryInviteCalendarStore();
    const onChange = jest.fn();

    await renderWithProviders(
      <WritableCalendarPicker
        apiClient={apiClient}
        mailInviteCalendarId="cal_work"
        preferencesEtag='"prefs-v1"'
        localStore={localStore}
        onChange={onChange}
      />,
    );

    // Resolves default to mail_invite_calendar_id ('cal_work')
    await waitFor(() => {
      expect(screen.getByTestId('writable-calendar-picker-trigger')).toHaveTextContent('Work Local');
    });
    expect(onChange).toHaveBeenCalledWith(
      'cal_work',
      expect.objectContaining({ id: 'cal_work', name: 'Work Local' }),
    );
    expect(screen.getByTestId('writable-calendar-picker-swatch').props.style).toEqual(
      expect.arrayContaining([expect.objectContaining({ backgroundColor: '#10b981' })]),
    );

    // Open picker sheet: only writable local calendars appear
    await fireEvent.press(screen.getByTestId('writable-calendar-picker-trigger'));
    expect(screen.getByTestId('writable-calendar-picker-option-cal_personal')).toBeTruthy();
    expect(screen.getByTestId('writable-calendar-picker-option-cal_work')).toBeTruthy();
    expect(screen.queryByTestId('writable-calendar-picker-option-cal_synced')).toBeNull();
    expect(screen.queryByTestId('writable-calendar-picker-option-cal_ro')).toBeNull();

    // Select 'Personal' -> updates selection, calls onChange, and persists mail_invite_calendar_id
    await fireEvent.press(screen.getByTestId('writable-calendar-picker-option-cal_personal'));

    await waitFor(() => {
      expect(patchMock).toHaveBeenCalledWith('/api/v1/me/preferences', {
        params: { header: { 'If-Match': '"prefs-v1"' } },
        body: { mail_invite_calendar_id: 'cal_personal' },
      });
    });
    expect(onChange).toHaveBeenCalledWith(
      'cal_personal',
      expect.objectContaining({ id: 'cal_personal', name: 'Personal' }),
    );
    expect(await localStore.read()).toBe('cal_personal');
  });

  it('falls back to first writable local calendar when mail_invite_calendar_id is missing or ineligible', async () => {
    const calendars: CalendarResource[] = [
      makeCalendar({ id: 'cal_synced', name: 'iCloud', sync_connection_id: 'scn_icloud', order: 0 }),
      makeCalendar({ id: 'cal_first_local', name: 'Home', color: '#f59e0b', order: 1 }),
      makeCalendar({ id: 'cal_second_local', name: 'Side Projects', color: '#6366f1', order: 2 }),
    ];
    const onChange = jest.fn();

    await renderWithProviders(
      <WritableCalendarPicker
        calendars={calendars}
        mailInviteCalendarId="cal_synced"
        onChange={onChange}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('writable-calendar-picker-trigger')).toHaveTextContent('Home');
    });
    expect(onChange).toHaveBeenCalledWith(
      'cal_first_local',
      expect.objectContaining({ id: 'cal_first_local' }),
    );
  });

  it('shows an empty notice when no writable local calendars exist', async () => {
    const calendars: CalendarResource[] = [
      makeCalendar({ id: 'cal_ro', name: 'Subscribed', read_only: true }),
      makeCalendar({ id: 'cal_synced', name: 'Synced', sync_connection_id: 'scn_1' }),
    ];
    await renderWithProviders(
      <WritableCalendarPicker calendars={calendars} onChange={jest.fn()} />,
    );

    expect(screen.getByTestId('writable-calendar-picker-empty')).toBeTruthy();
  });

  it('shows an error banner with retry when GET /api/v1/calendars fails', async () => {
    const getMock = jest
      .fn()
      .mockRejectedValueOnce(new Error('Network down'))
      .mockResolvedValueOnce({
        data: { items: [makeCalendar({ id: 'cal_retry', name: 'Recovered' })], next_cursor: null },
        response: makeResponse(200, {}),
      });
    const apiClient = { GET: getMock } as unknown as OutpostApiClient;

    await renderWithProviders(
      <WritableCalendarPicker apiClient={apiClient} onChange={jest.fn()} />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('writable-calendar-picker-error')).toBeTruthy();
    });

    await fireEvent.press(screen.getByTestId('writable-calendar-picker-retry'));
    await waitFor(() => {
      expect(screen.getByTestId('writable-calendar-picker-trigger')).toHaveTextContent('Recovered');
    });
  });

  it('supports scope="all" for Calendar Quick Create with both local and synced writable calendars, Synced badge, and no invite persistence by default', async () => {
    const calendars: CalendarResource[] = [
      makeCalendar({ id: 'cal_synced', name: 'Google Work', color: '#ef4444', sync_connection_id: 'scn_google', order: 0 }),
      makeCalendar({ id: 'cal_ro', name: 'US Holidays', color: '#a855f7', read_only: true, order: 1 }),
      makeCalendar({ id: 'cal_local', name: 'Personal', color: '#3b82f6', order: 2 }),
    ];
    const patchMock = jest.fn();
    const apiClient = { PATCH: patchMock } as unknown as OutpostApiClient;
    const onChange = jest.fn();

    await renderWithProviders(
      <WritableCalendarPicker
        scope="all"
        apiClient={apiClient}
        calendars={calendars}
        value="cal_local"
        onChange={onChange}
        testID="quick-create-calendar"
      />,
    );

    const trigger = screen.getByTestId('quick-create-calendar-trigger');
    expect(trigger).toHaveTextContent('Personal');

    await fireEvent.press(trigger);
    expect(screen.getByTestId('quick-create-calendar-modal-grab-handle')).toBeTruthy();

    // Synced writable calendar is included with a Synced badge; read-only is excluded.
    const syncedOption = screen.getByTestId('quick-create-calendar-option-cal_synced');
    expect(syncedOption).toHaveTextContent(/Google Work/);
    expect(syncedOption).toHaveTextContent(/Synced/);
    expect(screen.getByTestId('quick-create-calendar-option-cal_local')).toBeTruthy();
    expect(screen.queryByTestId('quick-create-calendar-option-cal_ro')).toBeNull();

    await fireEvent.press(syncedOption);
    expect(onChange).toHaveBeenCalledWith(
      'cal_synced',
      expect.objectContaining({ id: 'cal_synced', name: 'Google Work' }),
    );
    expect(patchMock).not.toHaveBeenCalled();
  });

  it('supports automaticOption and standalone WritableCalendarPickerSheet for Settings default calendar reuse', async () => {
    const calendars: CalendarResource[] = [
      makeCalendar({ id: 'cal_personal', name: 'Personal', color: '#3b82f6', order: 0 }),
      makeCalendar({ id: 'cal_synced', name: 'iCloud', color: '#10b981', sync_connection_id: 'scn_icloud', order: 1 }),
      makeCalendar({ id: 'cal_ro', name: 'Birthdays', read_only: true, order: 2 }),
    ];
    const onChange = jest.fn();
    const onSelectAutomatic = jest.fn();

    const view = await renderWithProviders(
      <WritableCalendarPicker
        scope="all"
        calendars={calendars}
        value=""
        automaticOption={{
          label: 'Automatic',
          description: 'Uses Personal (first visible writable calendar)',
        }}
        onChange={onChange}
        onSelectAutomatic={onSelectAutomatic}
        sheetTitle="Choose default calendar"
        testID="settings-default-cal"
      />,
    );

    // Automatic mode never auto-overrides an empty value with a concrete calendar.
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByTestId('settings-default-cal-trigger')).toHaveTextContent('Automatic');

    await fireEvent.press(screen.getByTestId('settings-default-cal-trigger'));
    expect(screen.getByText('Choose default calendar')).toBeTruthy();
    expect(screen.getByTestId('settings-default-cal-option-automatic')).toHaveTextContent(
      /Uses Personal/,
    );

    await fireEvent.press(screen.getByTestId('settings-default-cal-option-cal_synced'));
    expect(onChange).toHaveBeenCalledWith(
      'cal_synced',
      expect.objectContaining({ id: 'cal_synced' }),
    );

    await fireEvent.press(screen.getByTestId('settings-default-cal-trigger'));
    await fireEvent.press(screen.getByTestId('settings-default-cal-option-automatic'));
    expect(onSelectAutomatic).toHaveBeenCalledTimes(1);

    await view.unmount();

    // Standalone sheet works directly for custom triggers (e.g. Settings SurfaceRow).
    const onDismiss = jest.fn();
    const onSheetSelect = jest.fn();
    const onSheetAuto = jest.fn();
    await renderWithProviders(
      <WritableCalendarPickerSheet
        visible
        scope="all"
        calendars={calendars}
        selectedId="cal_personal"
        title="Choose default calendar"
        automaticOption={{ label: 'Automatic' }}
        onSelect={onSheetSelect}
        onSelectAutomatic={onSheetAuto}
        onDismiss={onDismiss}
        testID="standalone-cal-sheet"
      />,
    );

    expect(screen.getByTestId('standalone-cal-sheet-modal-grab-handle')).toBeTruthy();
    expect(screen.queryByTestId('standalone-cal-sheet-option-cal_ro')).toBeNull();
    await fireEvent.press(screen.getByTestId('standalone-cal-sheet-option-automatic'));
    expect(onSheetAuto).toHaveBeenCalledTimes(1);
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});
