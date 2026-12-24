import type { OutpostApiClient } from '@outpost/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import React from 'react';
import { Dimensions, StyleSheet } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { MOBILE_CAPABILITIES } from '@/auth/capabilities';
import type { CalendarResource } from '@/calendar-primitives';
import { MobileRuntimeProvider, type MobileRuntimeContextValue } from '@/core';
import { AppShell } from '@/navigation';
import { ToastHost, resetToastStore } from '@/surfaces';
import type { SyncEngineEvent, SyncEngineEventListener, SyncEngineListener } from '@/sync';
import {
  ThemeProvider,
  getPaletteTokens,
  type ResolvedColorMode,
  type SurfaceStyle,
} from '@/theme';

import { CalendarDrawerContent } from './CalendarDrawerContent';
import { CalendarScreen } from './CalendarScreen';
import { CalendarTimeGrid, HOUR_HEIGHT_PT } from './CalendarTimeGrid';
import {
  CalendarSyncConflictBanner,
  CalendarTrashView,
} from './CalendarTrashView';
import { CalendarWeekStackedView } from './CalendarWeekStackedView';
import { resetCalendarNavigationBus } from './calendar-nav-bus';
import {
  CALENDAR_COLOR_PALETTE,
  TASK_CHIP_FIXED_HEIGHT,
  buildCalendarSyncSettingsUrl,
  deriveCalendarSyncBanner,
  layoutTimedGridItems,
  nextCalendarColor,
  projectScheduleItems,
  resolveDualTimeZoneContext,
  syncConnectionNeedsAttention,
  type CalendarEventResource,
  type CalendarSyncConnection,
  type CalendarTaskResource,
} from './calendar-projection';
import {
  createLocalCalendar,
  deleteCalendarTrashItem,
  emptyCalendarTrash,
  fetchCalendarSyncConnections,
  fetchCalendarTrashPage,
  resetCalendarViewPreferences,
  restoreCalendarTrashItem,
  selectRefreshableCalendarConnections,
  triggerCalendarUpstreamSync,
  updateCalendar,
} from './calendar-queries';

const WORK_CAL: CalendarResource = {
  id: 'cal_work',
  name: 'Work',
  slug: 'work',
  color: '#3b82f6',
  order: 0,
  hidden: false,
  read_only: false,
  dav_exposed: true,
  etag: '"cal-work-1"',
};

function makeEvent(overrides: Partial<CalendarEventResource>): CalendarEventResource {
  return {
    id: 'evt_1',
    calendar_id: 'cal_work',
    summary: 'Design Sync',
    start: '2026-12-09T09:00:00Z',
    end: '2026-12-09T10:00:00Z',
    editable_start: true,
    recurring: false,
    etag: '"e1"',
    ...overrides,
  };
}

function makeTask(overrides: Partial<CalendarTaskResource>): CalendarTaskResource {
  return {
    id: 'tsk_1',
    task_number: 1,
    ref: 'T-01',
    column_id: 'col_inbox',
    title: 'Prepare deck',
    description: '',
    priority: 'medium',
    position: 'a0',
    has_recurrence: false,
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
    version: 1,
    etag: '"t1"',
    ...overrides,
  };
}

describe('Slice 1: overlap layout, palette, sync banner, HTTPS URL validation, and CRUD/Trash APIs', () => {
  it('assigns non-overlapping columns to concurrent timed events and clamps short/multi-day spans', () => {
    const projected = projectScheduleItems({
      events: [
        makeEvent({ id: 'e1', summary: 'Standup', start: '2026-12-09T09:00:00Z', end: '2026-12-09T10:00:00Z' }),
        makeEvent({ id: 'e2', summary: 'Pairing', start: '2026-12-09T09:30:00Z', end: '2026-12-09T10:30:00Z' }),
        makeEvent({ id: 'e3', summary: 'Quick ping', start: '2026-12-09T09:45:00Z', end: '2026-12-09T09:50:00Z' }),
        makeEvent({ id: 'e4', summary: 'Lunch', start: '2026-12-09T12:00:00Z', end: '2026-12-09T13:00:00Z' }),
      ],
      calendars: [WORK_CAL],
      tasks: [
        makeTask({ id: 't_timed', ref: 'T-07', title: 'Send build', due_date: '2026-12-09', due_time: '14:15' }),
      ],
      today: '2026-12-09',
      displayTimeZone: 'UTC',
    });

    const blocks = layoutTimedGridItems(projected, '2026-12-09');
    expect(blocks).toHaveLength(5);

    const byId = new Map(blocks.map((b) => [b.item.kind === 'event' ? b.item.event.id : b.item.task.id, b]));
    // e1, e2, e3 form one connected overlap cluster of 3 columns
    expect(byId.get('e1')).toMatchObject({ startMinutes: 540, endMinutes: 600, column: 0, columnCount: 3 });
    expect(byId.get('e2')).toMatchObject({ startMinutes: 570, endMinutes: 630, column: 1, columnCount: 3 });
    // e3 (5 min) gets clamped to minimum 30 min visual height
    expect(byId.get('e3')).toMatchObject({ startMinutes: 585, endMinutes: 615, column: 2, columnCount: 3 });
    // e4 is disjoint -> full width (1 column)
    expect(byId.get('e4')).toMatchObject({ startMinutes: 720, endMinutes: 780, column: 0, columnCount: 1 });
    // Timed task at 14:15 gets minimum 30 min block
    expect(byId.get('t_timed')).toMatchObject({ startMinutes: 855, endMinutes: 885, column: 0, columnCount: 1 });

    // Nit 11: late-night event (23:45-23:55) keeps exact startMinutes (1425) and clamps end to 1440
    const lateProjected = projectScheduleItems({
      events: [
        makeEvent({
          id: 'e_late',
          summary: 'Late Deploy',
          start: '2026-12-09T23:45:00Z',
          end: '2026-12-09T23:55:00Z',
        }),
      ],
      calendars: [WORK_CAL],
      today: '2026-12-09',
      displayTimeZone: 'UTC',
    });
    const lateBlocks = layoutTimedGridItems(lateProjected, '2026-12-09');
    expect(lateBlocks).toHaveLength(1);
    expect(lateBlocks[0]).toMatchObject({ startMinutes: 1425, endMinutes: 1440 });
  });

  it('picks next unused calendar palette color and wraps cleanly', () => {
    expect(CALENDAR_COLOR_PALETTE.length).toBe(8);
    expect(nextCalendarColor([])).toBe('#3b82f6');
    expect(nextCalendarColor(['#3b82f6', '#16a34a'])).toBe('#ea580c');
    expect(nextCalendarColor(CALENDAR_COLOR_PALETTE.map((c) => c.color))).toBe('#3b82f6');
  });

  it('detects sync attention & builds Sync Conflict banner and strict HTTPS web Settings URLs', () => {
    const healthy: CalendarSyncConnection = {
      id: 'sync_ok',
      name: 'Fastmail',
      kind: 'caldav',
      origin: 'https://caldav.fastmail.com',
      calendar_id: '',
      state: 'ready',
      refreshable: true,
      conflicts: 0,
    };
    const syncing: CalendarSyncConnection = {
      ...healthy,
      id: 'sync_busy',
      state: 'error',
      job_status: 'running',
    };
    const conflicted: CalendarSyncConnection = {
      ...healthy,
      id: 'sync_conflict',
      name: 'Google Calendar',
      kind: 'google',
      conflicts: 2,
    };

    expect(syncConnectionNeedsAttention(healthy)).toBe(false);
    expect(syncConnectionNeedsAttention(syncing)).toBe(false);
    expect(syncConnectionNeedsAttention(conflicted)).toBe(true);

    expect(deriveCalendarSyncBanner([healthy])).toBeNull();
    const banner = deriveCalendarSyncBanner([healthy, conflicted]);
    expect(banner).toMatchObject({
      conflictCount: 2,
      attentionCount: 0,
      connectionId: 'sync_conflict',
    });
    expect(banner?.headline).toContain('2 sync conflicts');

    // Strict HTTPS validation for web Settings links
    expect(buildCalendarSyncSettingsUrl('https://outpost.example.com')).toBe(
      'https://outpost.example.com/settings/calendar-contacts',
    );
    expect(buildCalendarSyncSettingsUrl('https://outpost.example.com:8443/app', 'sync_conflict')).toBe(
      'https://outpost.example.com:8443/settings/calendar-contacts/sync_conflict',
    );
    expect(buildCalendarSyncSettingsUrl('http://outpost.example.com')).toBeNull();
    expect(buildCalendarSyncSettingsUrl('javascript:alert(1)')).toBeNull();
    expect(buildCalendarSyncSettingsUrl('https://user:pass@outpost.example.com')).toBeNull();
    expect(buildCalendarSyncSettingsUrl('')).toBeNull();
  });

  it('calls real /api/v1/calendars, /api/v1/sync/connections, and /api/v1/calendar/trash* endpoints with Idempotency-Key & If-Match', async () => {
    const apiClient = {
      GET: jest.fn(async (path: string) => {
        if (path === '/api/v1/calendar/trash') {
          return {
            data: {
              items: [
                {
                  id: 'evt_trashed_1',
                  calendar_id: 'cal_work',
                  calendar_name: 'Work',
                  calendar_color: '#3b82f6',
                  summary: 'Old Workshop',
                  starts_at: '2026-12-08T10:00:00Z',
                  deleted_at: '2026-12-09T08:00:00Z',
                },
              ],
              has_more: false,
              next_cursor: null,
              retention_days: 30,
            },
            response: new Response(null, { status: 200 }),
          };
        }
        if (path === '/api/v1/sync/connections') {
          return {
            data: {
              items: [
                {
                  id: 'sync_1',
                  name: 'Google',
                  kind: 'google',
                  origin: 'https://www.googleapis.com',
                  calendar_id: '',
                  state: 'ready',
                  refreshable: true,
                  conflicts: 1,
                },
              ],
              next_cursor: null,
              has_more: false,
            },
            response: new Response(null, { status: 200 }),
          };
        }
        throw new Error(`Unexpected GET ${path}`);
      }),
      POST: jest.fn(async (path: string) => {
        if (path === '/api/v1/calendars') {
          return {
            data: { ...WORK_CAL, id: 'cal_new', name: 'Personal', color: '#16a34a' },
            response: new Response(null, { status: 201 }),
          };
        }
        if (path === '/api/v1/calendar/trash/{id}/restore') {
          return { data: { id: 'evt_trashed_1' }, response: new Response(null, { status: 200 }) };
        }
        if (path === '/api/v1/calendar/trash/empty') {
          return { data: { deleted: 1 }, response: new Response(null, { status: 200 }) };
        }
        throw new Error(`Unexpected POST ${path}`);
      }),
      PATCH: jest.fn(async (path: string) => {
        if (path === '/api/v1/calendars/{id}') {
          return {
            data: { ...WORK_CAL, name: 'Work HQ', color: '#ea580c', etag: '"cal-work-2"' },
            response: new Response(null, { status: 200 }),
          };
        }
        throw new Error(`Unexpected PATCH ${path}`);
      }),
      DELETE: jest.fn(async (path: string) => {
        if (path === '/api/v1/calendar/trash/{id}') {
          return { data: undefined, response: new Response(null, { status: 204 }) };
        }
        throw new Error(`Unexpected DELETE ${path}`);
      }),
    } as unknown as OutpostApiClient;

    const created = await createLocalCalendar(apiClient, { name: 'Personal', color: '#16a34a' });
    expect(created.id).toBe('cal_new');
    expect(apiClient.POST).toHaveBeenCalledWith(
      '/api/v1/calendars',
      expect.objectContaining({
        body: { name: 'Personal', color: '#16a34a' },
        params: { header: { 'Idempotency-Key': expect.any(String) } },
      }),
    );

    const updated = await updateCalendar(apiClient, WORK_CAL, { name: 'Work HQ', color: '#ea580c' });
    expect(updated.name).toBe('Work HQ');
    expect(apiClient.PATCH).toHaveBeenCalledWith(
      '/api/v1/calendars/{id}',
      expect.objectContaining({
        body: { name: 'Work HQ', color: '#ea580c' },
        params: { path: { id: 'cal_work' }, header: { 'If-Match': '"cal-work-1"' } },
      }),
    );

    const connections = await fetchCalendarSyncConnections(apiClient);
    expect(connections).toHaveLength(1);
    expect(connections[0]?.conflicts).toBe(1);

    const trashPage = await fetchCalendarTrashPage(apiClient);
    expect(trashPage.items).toHaveLength(1);
    expect(trashPage.retentionDays).toBe(30);

    await restoreCalendarTrashItem(apiClient, 'evt_trashed_1');
    expect(apiClient.POST).toHaveBeenCalledWith(
      '/api/v1/calendar/trash/{id}/restore',
      expect.objectContaining({ params: { path: { id: 'evt_trashed_1' } } }),
    );

    await deleteCalendarTrashItem(apiClient, 'evt_trashed_1');
    expect(apiClient.DELETE).toHaveBeenCalledWith(
      '/api/v1/calendar/trash/{id}',
      expect.objectContaining({ params: { path: { id: 'evt_trashed_1' } } }),
    );

    await emptyCalendarTrash(apiClient);
    expect(apiClient.POST).toHaveBeenCalledWith('/api/v1/calendar/trash/empty', {});
  });
});

async function renderCalendarUi(
  ui: React.ReactElement,
  options: {
    readonly width?: number;
    readonly height?: number;
    readonly surface?: SurfaceStyle;
    readonly mode?: ResolvedColorMode;
    readonly queryClient?: QueryClient;
  } = {},
) {
  const width = options.width ?? 390;
  const height = options.height ?? 844;
  jest.spyOn(Dimensions, 'get').mockReturnValue({
    width,
    height,
    scale: 2,
    fontScale: 1,
  });

  const queryClient =
    options.queryClient ??
    new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });

  const view = await render(
    <SafeAreaProvider
      initialMetrics={{
        frame: { x: 0, y: 0, width, height },
        insets: { top: 20, right: 0, bottom: 20, left: 0 },
      }}
    >
      <QueryClientProvider client={queryClient}>
        <ThemeProvider
          initialPaletteId="graphite"
          initialMode={options.mode ?? 'light'}
        >
          {ui}
        </ThemeProvider>
      </QueryClientProvider>
    </SafeAreaProvider>,
  );

  return { view, queryClient };
}

describe('Slice 2: CalendarTimeGrid', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('renders Day hour grid with overlap columns, fractional dual timezone gutter (Asia/Kolkata +05:30), all-day/Birthday/tickable Tasks strip, current-time indicator, and touch-editing seams', async () => {
    const now = new Date('2026-12-09T10:30:00Z');
    const dualTz = resolveDualTimeZoneContext({
      deviceTimeZone: 'UTC',
      settingsTimeZone: 'Asia/Kolkata',
      at: now,
    });

    const items = projectScheduleItems({
      events: [
        makeEvent({ id: 'evt_a', summary: 'Alpha Review', start: '2026-12-09T09:00:00Z', end: '2026-12-09T10:00:00Z' }),
        makeEvent({ id: 'evt_b', summary: 'Beta Sync', start: '2026-12-09T09:30:00Z', end: '2026-12-09T10:30:00Z' }),
        makeEvent({ id: 'evt_allday', summary: 'Company Offsite', start: '2026-12-09', end: '2026-12-10' }),
      ],
      calendars: [WORK_CAL],
      birthdays: [{ contact_id: 'cnt_maya', summary: "Maya Lin's birthday", date: '2026-12-09' }],
      tasks: [
        makeTask({ id: 'tsk_day_1', ref: 'T-11', title: 'Ship grid view', due_date: '2026-12-09' }),
      ],
      today: '2026-12-09',
      displayTimeZone: 'UTC',
      showBirthdays: true,
      showTasks: true,
    });

    const onToggleTask = jest.fn();
    const onSelectEvent = jest.fn();
    const onLongPressSlot = jest.fn();
    const onLongPressEvent = jest.fn();
    const onResizeEventStart = jest.fn();

    await renderCalendarUi(
      <CalendarTimeGrid
        view="day"
        days={['2026-12-09']}
        today="2026-12-09"
        now={now}
        items={items}
        dualTimeZone={dualTz}
        dateTimePrefs={{ timeFormat: '12h', weekStart: 'sunday', dateFormat: 'mdy', locale: 'en-US' }}
        onToggleTask={onToggleTask}
        onSelectEvent={onSelectEvent}
        onLongPressSlot={onLongPressSlot}
        onLongPressEvent={onLongPressEvent}
        onResizeEventStart={onResizeEventStart}
      />,
      { width: 390, height: 844, mode: 'light' },
    );

    // Day testID preserved + time grid body present
    expect(screen.getByTestId('calendar-day-view')).toBeTruthy();
    expect(screen.getByTestId('calendar-time-grid')).toBeTruthy();

    // Dual time-zone second hour column preserves fractional offset (+05:30: 08:00 UTC -> 1:30 PM IST)
    expect(screen.getByTestId('calendar-time-grid-secondary-gutter')).toBeTruthy();
    expect(screen.getByTestId('calendar-time-grid-tz-primary')).toBeTruthy();
    expect(screen.getByTestId('calendar-time-grid-tz-secondary')).toBeTruthy();
    expect(screen.getByTestId('calendar-time-grid-secondary-hour-8').props.children).toContain(':30');

    // All-day strip shows all-day event, Birthday, and fixed-height tickable Task in Day view
    expect(screen.getByText('Company Offsite')).toBeTruthy();
    expect(screen.getByText("Maya Lin's birthday")).toBeTruthy();
    const taskChip = screen.getByTestId('calendar-grid-task-chip-T-11');
    expect(StyleSheet.flatten(taskChip.props.style).height).toBe(TASK_CHIP_FIXED_HEIGHT);

    await fireEvent.press(screen.getByTestId('calendar-grid-task-check-T-11'));
    expect(onToggleTask).toHaveBeenCalledWith(expect.objectContaining({ title: 'Ship grid view' }), true);

    // Overlap columns: Alpha Review (col 0/2) and Beta Sync (col 1/2) render side by side
    const blockA = StyleSheet.flatten(screen.getByTestId('calendar-grid-event-evt_a').props.style);
    const blockB = StyleSheet.flatten(screen.getByTestId('calendar-grid-event-evt_b').props.style);
    expect(blockA.width).toBe('50%');
    expect(blockA.left).toBe('0%');
    expect(blockB.width).toBe('50%');
    expect(blockB.left).toBe('50%');

    // Current-time indicator line positioned at 10:30 AM (10.5 * HOUR_HEIGHT_PT)
    const indicatorStyle = StyleSheet.flatten(
      screen.getByTestId('calendar-current-time-indicator').props.style,
    );
    expect(indicatorStyle.top).toBeCloseTo(10.5 * HOUR_HEIGHT_PT, 1);

    // Touch-editing seams ready for #1122
    await fireEvent.press(screen.getByTestId('calendar-grid-event-evt_a'));
    expect(onSelectEvent).toHaveBeenCalledWith(expect.objectContaining({ title: 'Alpha Review' }));

    await fireEvent(screen.getByTestId('calendar-grid-event-evt_a'), 'longPress');
    expect(onLongPressEvent).toHaveBeenCalledWith(expect.objectContaining({ title: 'Alpha Review' }));

    await fireEvent(screen.getByTestId('calendar-grid-slot-2026-12-09-11'), 'longPress');
    expect(onLongPressSlot).toHaveBeenCalledWith({
      date: '2026-12-09',
      startMinutes: 11 * 60,
      endMinutes: 12 * 60,
    });

    await fireEvent(screen.getByTestId('calendar-grid-resize-evt_a'), 'pressIn');
    expect(onResizeEventStart).toHaveBeenCalledWith(expect.objectContaining({ title: 'Alpha Review' }));
  });
});

describe('Slice 3: CalendarWeekStackedView', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('stacks all seven days on portrait phone with colored event blocks (time + title), all-day/Birthday/Task rows, tap-to-open Day, and drag seams', async () => {
    const days = [
      '2026-12-06',
      '2026-12-07',
      '2026-12-08',
      '2026-12-09',
      '2026-12-10',
      '2026-12-11',
      '2026-12-12',
    ];
    const dualTz = resolveDualTimeZoneContext({
      deviceTimeZone: 'Asia/Tokyo',
      settingsTimeZone: 'America/New_York',
      at: new Date('2026-12-09T01:00:00Z'),
    });

    const items = projectScheduleItems({
      events: [
        makeEvent({
          id: 'evt_wk_1',
          summary: 'Roadmap Kickoff',
          start: '2026-12-09T01:00:00Z',
          end: '2026-12-09T02:00:00Z',
        }),
        makeEvent({
          id: 'evt_wk_allday',
          summary: 'Team Retreat',
          start: '2026-12-10',
          end: '2026-12-11',
        }),
      ],
      calendars: [WORK_CAL],
      birthdays: [{ contact_id: 'cnt_maya', summary: "Maya Lin's birthday", date: '2026-12-11' }],
      tasks: [
        makeTask({
          id: 'tsk_overdue_wk',
          ref: 'T-21',
          title: 'Overdue invoice',
          due_date: '2026-12-08',
        }),
      ],
      today: '2026-12-09',
      displayTimeZone: 'Asia/Tokyo',
      showBirthdays: true,
      showTasks: true,
    });

    const onOpenDay = jest.fn();
    const onSelectEvent = jest.fn();
    const onLongPressEvent = jest.fn();
    const onLongPressTask = jest.fn();

    await renderCalendarUi(
      <CalendarWeekStackedView
        days={days}
        today="2026-12-09"
        items={items}
        dualTimeZone={dualTz}
        dateTimePrefs={{ timeFormat: '12h', weekStart: 'sunday', dateFormat: 'mdy', locale: 'en-US' }}
        onOpenDay={onOpenDay}
        onSelectEvent={onSelectEvent}
        onLongPressEvent={onLongPressEvent}
        onLongPressTask={onLongPressTask}
      />,
      { width: 390, height: 844, mode: 'light' },
    );

    expect(screen.getByTestId('calendar-week-stacked-view')).toBeTruthy();
    for (const day of days) {
      expect(screen.getByTestId(`calendar-week-day-${day}`)).toBeTruthy();
    }

    // Event block shows title + time + secondary dual timezone line
    expect(screen.getByText('Roadmap Kickoff')).toBeTruthy();
    expect(screen.getByTestId('calendar-week-event-time-evt_wk_1')).toBeTruthy();
    expect(screen.getByTestId('calendar-week-event-secondary-time-evt_wk_1')).toBeTruthy();

    // All-day event, Birthday, and fixed-height overdue Task row render cleanly
    expect(screen.getByText('Team Retreat')).toBeTruthy();
    expect(screen.getByText("Maya Lin's birthday")).toBeTruthy();
    const taskChip = screen.getByTestId('calendar-week-task-chip-T-21');
    expect(StyleSheet.flatten(taskChip.props.style).height).toBe(TASK_CHIP_FIXED_HEIGHT);
    const lightColors = getPaletteTokens('graphite', 'light').colors;
    expect(StyleSheet.flatten(screen.getByText('Overdue invoice').props.style).color).toBe(
      lightColors.statusErr,
    );

    // Tapping a day opens Day view
    await fireEvent.press(screen.getByTestId('calendar-week-day-2026-12-10'));
    expect(onOpenDay).toHaveBeenCalledWith('2026-12-10');

    // Tapping & long-pressing event + task invoke selection and #1122 drag seams
    await fireEvent.press(screen.getByTestId('calendar-week-event-evt_wk_1'));
    expect(onSelectEvent).toHaveBeenCalledWith(expect.objectContaining({ title: 'Roadmap Kickoff' }));

    await fireEvent(screen.getByTestId('calendar-week-event-evt_wk_1'), 'longPress');
    expect(onLongPressEvent).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Roadmap Kickoff' }),
      '2026-12-09',
    );

    await fireEvent(screen.getByTestId('calendar-week-task-chip-T-21'), 'longPress');
    expect(onLongPressTask).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Overdue invoice' }),
      '2026-12-08',
    );
  });
});

describe('Slice 4: CalendarDrawerContent', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('groups Local, Synced accounts (warning ONLY when needing attention), Subscriptions, and From apps with lock icons, visibility, color picker, CRUD, and Trash entry', async () => {
    const localCal: CalendarResource = {
      ...WORK_CAL,
      id: 'cal_local_1',
      name: 'Work',
      color: '#3b82f6',
      read_only: false,
    };
    const healthySyncedCal: CalendarResource = {
      ...WORK_CAL,
      id: 'cal_google_1',
      name: 'Team Google',
      color: '#16a34a',
      sync_connection_id: 'sync_google_ok',
      read_only: false,
    };
    const brokenSyncedCal: CalendarResource = {
      ...WORK_CAL,
      id: 'cal_icloud_1',
      name: 'Family iCloud',
      color: '#ea580c',
      sync_connection_id: 'sync_icloud_err',
      read_only: false,
    };
    const subCal: CalendarResource = {
      ...WORK_CAL,
      id: 'cal_sub_1',
      name: 'US Holidays',
      color: '#64748b',
      sync_connection_id: 'sync_feed_1',
      read_only: true,
    };

    const syncConnections: CalendarSyncConnection[] = [
      {
        id: 'sync_google_ok',
        name: 'Google Workspace',
        kind: 'google',
        origin: 'https://www.googleapis.com',
        calendar_id: '',
        state: 'ready',
        refreshable: true,
        conflicts: 0,
      },
      {
        id: 'sync_icloud_err',
        name: 'iCloud',
        kind: 'caldav',
        origin: 'https://caldav.icloud.com',
        calendar_id: '',
        state: 'reauthorization_required',
        refreshable: true,
        conflicts: 0,
      },
      {
        id: 'sync_feed_1',
        name: 'Holidays Feed',
        kind: 'ical_feed',
        origin: 'https://holidays.example.com/us.ics',
        calendar_id: 'cal_sub_1',
        state: 'ready',
        refreshable: true,
        conflicts: 0,
      },
    ];

    const onToggleCalendar = jest.fn();
    const onToggleBirthdays = jest.fn();
    const onToggleTasks = jest.fn();
    const onCreateCalendar = jest.fn();
    const onUpdateCalendar = jest.fn();
    const onDeleteCalendar = jest.fn();
    const onOpenSyncSettings = jest.fn();
    const onOpenTrash = jest.fn();

    await renderCalendarUi(
      <CalendarDrawerContent
        calendars={[localCal, healthySyncedCal, brokenSyncedCal, subCal]}
        syncConnections={syncConnections}
        birthdaysEnabled
        showBirthdays
        tasksEnabled
        showTasks
        inTrash={false}
        onToggleCalendar={onToggleCalendar}
        onToggleBirthdays={onToggleBirthdays}
        onToggleTasks={onToggleTasks}
        onCreateCalendar={onCreateCalendar}
        onUpdateCalendar={onUpdateCalendar}
        onDeleteCalendar={onDeleteCalendar}
        onOpenSyncSettings={onOpenSyncSettings}
        onOpenTrash={onOpenTrash}
      />,
      { width: 390, height: 844, mode: 'light' },
    );

    // Grouping headings present
    expect(screen.getByText('Local')).toBeTruthy();
    expect(screen.getByText('Google Workspace')).toBeTruthy();
    expect(screen.getByText('iCloud')).toBeTruthy();
    expect(screen.getByText('Subscriptions')).toBeTruthy();
    expect(screen.getByText('From apps')).toBeTruthy();
    expect(screen.getByText('Birthdays')).toBeTruthy();
    expect(screen.getByText('Tasks calendar')).toBeTruthy();

    // Sync warning icon shown ONLY for iCloud (needs attention), NOT for healthy Google or healthy Subscriptions
    expect(screen.queryByTestId('calendar-drawer-sync-warning-sync_google_ok')).toBeNull();
    expect(screen.getByTestId('calendar-drawer-sync-warning-sync_icloud_err')).toBeTruthy();
    expect(screen.queryByTestId('calendar-drawer-subscriptions-warning')).toBeNull();

    await fireEvent.press(screen.getByTestId('calendar-drawer-sync-warning-sync_icloud_err'));
    expect(onOpenSyncSettings).toHaveBeenCalledWith('sync_icloud_err');

    // Lock icons on read-only calendars (US Holidays, Birthdays, Tasks calendar)
    expect(screen.getByTestId('calendar-drawer-lock-cal_sub_1')).toBeTruthy();
    expect(screen.queryByTestId('calendar-drawer-lock-cal_local_1')).toBeNull();
    expect(screen.getByTestId('calendar-drawer-lock-birthdays')).toBeTruthy();
    expect(screen.getByTestId('calendar-drawer-lock-tasks')).toBeTruthy();

    // Visibility toggles
    await fireEvent.press(screen.getByTestId('calendar-drawer-cal-cal_local_1'));
    expect(onToggleCalendar).toHaveBeenCalledWith(localCal);
    await fireEvent.press(screen.getByTestId('calendar-drawer-builtin-birthdays'));
    expect(onToggleBirthdays).toHaveBeenCalledTimes(1);
    await fireEvent.press(screen.getByTestId('calendar-drawer-builtin-tasks'));
    expect(onToggleTasks).toHaveBeenCalledTimes(1);

    // Create local calendar with name & color picker
    await fireEvent.press(screen.getByTestId('calendar-drawer-new-calendar'));
    await fireEvent.changeText(screen.getByTestId('calendar-drawer-name-input'), 'Side Projects');
    await fireEvent.press(screen.getByTestId('calendar-drawer-color-swatch-#db2777'));
    await fireEvent.press(screen.getByTestId('calendar-drawer-form-submit'));
    expect(onCreateCalendar).toHaveBeenCalledWith({ name: 'Side Projects', color: '#db2777' });

    // Rename local calendar + change color
    await fireEvent.press(screen.getByTestId('calendar-drawer-actions-cal_local_1'));
    await fireEvent.press(screen.getByTestId('calendar-drawer-edit-cal_local_1'));
    await fireEvent.changeText(screen.getByTestId('calendar-drawer-name-input'), 'Work HQ');
    await fireEvent.press(screen.getByTestId('calendar-drawer-color-swatch-#0d9488'));
    await fireEvent.press(screen.getByTestId('calendar-drawer-form-submit'));
    expect(onUpdateCalendar).toHaveBeenCalledWith(localCal, { name: 'Work HQ', color: '#0d9488' });

    // Synced calendar exposes color-only action (no Rename, no Delete)
    await fireEvent.press(screen.getByTestId('calendar-drawer-actions-cal_google_1'));
    expect(screen.queryByTestId('calendar-drawer-edit-cal_google_1')).toBeNull();
    expect(screen.queryByTestId('calendar-drawer-delete-cal_google_1')).toBeNull();
    await fireEvent.press(screen.getByTestId('calendar-drawer-color-cal_google_1'));
    await fireEvent.press(screen.getByTestId('calendar-drawer-color-swatch-#ca8a04'));
    await fireEvent.press(screen.getByTestId('calendar-drawer-form-submit'));
    expect(onUpdateCalendar).toHaveBeenCalledWith(healthySyncedCal, { color: '#ca8a04' });

    // Delete local calendar requires confirmation
    await fireEvent.press(screen.getByTestId('calendar-drawer-actions-cal_local_1'));
    await fireEvent.press(screen.getByTestId('calendar-drawer-delete-cal_local_1'));
    expect(screen.getByTestId('calendar-drawer-delete-confirm')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('calendar-drawer-form-submit'));
    expect(onDeleteCalendar).toHaveBeenCalledWith(localCal);

    // Trash entry opens Calendar Trash
    await fireEvent.press(screen.getByTestId('calendar-drawer-trash'));
    expect(onOpenTrash).toHaveBeenCalledTimes(1);
  });
});

describe('Slice 5: CalendarTrashView & CalendarSyncConflictBanner', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('browses Calendar Trash, restores items, confirms permanent delete & Empty Trash, and renders non-blocking Sync Conflict banner with HTTPS-validated link', async () => {
    const trashItem = {
      id: 'evt_trash_42',
      calendar_id: 'cal_work',
      calendar_name: 'Work',
      calendar_color: '#3b82f6',
      summary: 'Cancelled Board Meeting',
      starts_at: '2026-12-08T15:00:00Z',
      ends_at: '2026-12-08T16:00:00Z',
      recurring: true,
      location: 'Room 4B',
      deleted_at: '2026-12-09T09:00:00Z',
    };

    const onBack = jest.fn();
    const onRestore = jest.fn();
    const onPermanentDelete = jest.fn();
    const onEmptyTrash = jest.fn();
    const onOpenWebSettings = jest.fn();

    await renderCalendarUi(
      <>
        <CalendarSyncConflictBanner
          banner={{
            conflictCount: 2,
            attentionCount: 0,
            headline: '2 sync conflicts need review',
            detail: 'Open web Settings → Calendar & Contacts to resolve.',
            connectionId: 'sync_google_1',
          }}
          instanceUrl="https://outpost.example.com"
          onOpenWebSettings={onOpenWebSettings}
        />
        <CalendarTrashView
          items={[trashItem]}
          retentionDays={30}
          timezone="UTC"
          dateTimePrefs={{ timeFormat: '12h', weekStart: 'sunday', dateFormat: 'mdy', locale: 'en-US' }}
          isLoading={false}
          onBack={onBack}
          onRestore={onRestore}
          onPermanentDelete={onPermanentDelete}
          onEmptyTrash={onEmptyTrash}
        />
      </>,
      { width: 390, height: 844, mode: 'light' },
    );

    // Non-blocking Sync Conflict banner opens HTTPS-validated web Settings URL
    expect(screen.getByTestId('calendar-sync-conflict-banner')).toBeTruthy();
    expect(screen.getByText('2 sync conflicts need review')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('calendar-sync-conflict-open-web'));
    expect(onOpenWebSettings).toHaveBeenCalledWith(
      'https://outpost.example.com/settings/calendar-contacts/sync_google_1',
    );

    // Calendar Trash view displays retention, item details, and actions
    expect(screen.getByTestId('calendar-trash-view')).toBeTruthy();
    expect(screen.getByText(/30 days/)).toBeTruthy();
    expect(screen.getByText('Cancelled Board Meeting')).toBeTruthy();
    expect(screen.getByText('Recurring')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('calendar-trash-restore-evt_trash_42'));
    expect(onRestore).toHaveBeenCalledWith(trashItem);

    await fireEvent.press(screen.getByTestId('calendar-trash-delete-evt_trash_42'));
    expect(screen.getByTestId('calendar-trash-delete-confirm')).toBeTruthy();
    expect(screen.getByTestId('calendar-trash-delete-confirm-grab-handle')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('calendar-trash-delete-confirm-cancel'));
    expect(onPermanentDelete).not.toHaveBeenCalled();

    await fireEvent.press(screen.getByTestId('calendar-trash-delete-evt_trash_42'));
    await fireEvent.press(screen.getByTestId('calendar-trash-delete-confirm-confirm'));
    expect(onPermanentDelete).toHaveBeenCalledWith(trashItem);

    await fireEvent.press(screen.getByTestId('calendar-trash-empty-button'));
    expect(screen.getByTestId('calendar-trash-empty-confirm')).toBeTruthy();
    expect(screen.getByTestId('calendar-trash-empty-confirm-grab-handle')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('calendar-trash-empty-confirm-cancel'));
    expect(onEmptyTrash).not.toHaveBeenCalled();

    await fireEvent.press(screen.getByTestId('calendar-trash-empty-button'));
    await fireEvent.press(screen.getByTestId('calendar-trash-empty-confirm-confirm'));
    expect(onEmptyTrash).toHaveBeenCalledTimes(1);

    await fireEvent.press(screen.getByTestId('calendar-trash-back'));
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it('renders trashed local Calendar bundles alongside independent events, previews bundled events, and restores or deletes bundles', async () => {
    const soloEvent = {
      id: 'evt_solo_1',
      calendar_id: '',
      calendar_name: 'Projects',
      calendar_color: '#2563eb',
      summary: 'Solo Formerly In Projects',
      starts_at: '2026-12-08T15:00:00Z',
      deleted_at: '2026-12-09T09:00:00Z',
    };
    const trashedCal = {
      id: 'cal_bundle_1',
      name: 'Projects',
      slug: 'projects',
      color: '#2563eb',
      hidden: false,
      dav_exposed: true,
      event_count: 2,
      deleted_at: '2026-12-10T10:00:00Z',
    };

    const onRestoreCalendar = jest.fn();
    const onPermanentDeleteCalendar = jest.fn();
    const onLoadCalendarDetail = jest.fn(async () => ({
      ...trashedCal,
      events: [
        {
          id: 'evt_b1',
          calendar_id: '',
          calendar_name: 'Projects',
          calendar_color: '#2563eb',
          calendar_trash_id: 'cal_bundle_1',
          summary: 'Kickoff Meeting',
          starts_at: '2026-12-11T10:00:00Z',
          deleted_at: '2026-12-10T10:00:00Z',
        },
      ],
    }));

    await renderCalendarUi(
      <CalendarTrashView
        items={[soloEvent]}
        calendars={[trashedCal]}
        supportsCalendarTrash
        retentionDays={30}
        timezone="UTC"
        dateTimePrefs={{ timeFormat: '12h', weekStart: 'sunday', dateFormat: 'mdy', locale: 'en-US' }}
        isLoading={false}
        onBack={jest.fn()}
        onRestore={jest.fn()}
        onPermanentDelete={jest.fn()}
        onRestoreCalendar={onRestoreCalendar}
        onPermanentDeleteCalendar={onPermanentDeleteCalendar}
        onLoadCalendarDetail={onLoadCalendarDetail}
        onEmptyTrash={jest.fn()}
      />,
      { width: 390, height: 844, mode: 'light' },
    );

    expect(screen.getByTestId('calendar-trash-calendar-row-cal_bundle_1')).toBeTruthy();
    expect(screen.getByText('2 events')).toBeTruthy();
    expect(screen.getByText('Formerly in Projects')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('calendar-trash-calendar-preview-trigger-cal_bundle_1'));
    expect(onLoadCalendarDetail).toHaveBeenCalledWith('cal_bundle_1');
    expect(await screen.findByText('Kickoff Meeting')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('calendar-trash-restore-calendar-cal_bundle_1'));
    expect(onRestoreCalendar).toHaveBeenCalledWith(trashedCal);

    await fireEvent.press(screen.getByTestId('calendar-trash-delete-calendar-cal_bundle_1'));
    expect(screen.getByTestId('calendar-trash-delete-confirm')).toBeTruthy();
    expect(screen.getByTestId('calendar-trash-delete-confirm-grab-handle')).toBeTruthy();
    expect(screen.getByText('Delete Calendar permanently?')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('calendar-trash-delete-confirm-confirm'));
    expect(onPermanentDeleteCalendar).toHaveBeenCalledWith(trashedCal);
  });

  it('capability-gates local Calendar delete and /api/v1/calendar/trash/calendars on calendar_trash in CalendarScreen', async () => {
    const mockWithCap = createFullMockApiClient({
      calendars: [WORK_CAL],
      events: [],
    });
    const origGet = mockWithCap.client.GET;
    const calTrashBundles: Record<string, unknown>[] = [];
    mockWithCap.client.GET = jest.fn(async (path: string, opts?: unknown) => {
      if (path === '/api/v1/calendar/trash/calendars') {
        return {
          data: {
            items: [...calTrashBundles],
            has_more: false,
            next_cursor: null,
            retention_days: 30,
          },
          response: new Response(null, { status: 200 }),
        };
      }
      return origGet(path as never, opts as never);
    }) as typeof mockWithCap.client.GET;
    const origDelete = mockWithCap.client.DELETE;
    mockWithCap.client.DELETE = jest.fn(async (path: string, opts?: { params?: { path?: { id?: string } } }) => {
      if (path === '/api/v1/calendars/{id}') {
        const id = opts?.params?.path?.id ?? '';
        mockWithCap.state.calendars = mockWithCap.state.calendars.filter((c) => c.id !== id);
        calTrashBundles.push({
          id,
          name: 'Work',
          slug: 'work',
          color: '#3b82f6',
          hidden: false,
          dav_exposed: true,
          event_count: 1,
          deleted_at: '2026-12-10T10:00:00Z',
        });
        return { data: undefined, response: new Response(null, { status: 204 }) };
      }
      return origDelete(path as never, opts as never);
    }) as typeof mockWithCap.client.DELETE;

    const fixedNow = new Date('2026-12-09T12:00:00Z');
    // 1. Without calendar_trash: local calendar delete is hidden and /api/v1/calendar/trash/calendars is NEVER called.
    const { view: firstView } = await renderCalendarUi(
      <CalendarScreen
        apiClient={mockWithCap.client}
        capabilities={['mobile_oauth']}
        now={fixedNow}
        deviceTimeZone="UTC"
        initialDate="2026-12-09"
        initialView="agenda"
        isOffline={false}
      />,
      { width: 1024, height: 768, mode: 'light' },
    );
    await screen.findByTestId('calendar-drawer-cal-cal_work');
    await fireEvent.press(screen.getByTestId('calendar-drawer-actions-cal_work'));
    expect(screen.queryByTestId('calendar-drawer-delete-cal_work')).toBeNull();
    await fireEvent.press(screen.getByTestId('calendar-drawer-trash'));
    await screen.findByTestId('calendar-trash-view');
    const fetchedCalTrashWithoutCap = (mockWithCap.client.GET as jest.Mock).mock.calls.some(
      (call) => call[0] === '/api/v1/calendar/trash/calendars',
    );
    expect(fetchedCalTrashWithoutCap).toBe(false);
    await firstView.unmount();

    // 2. With calendar_trash: Move to Trash appears, deletes via DELETE /api/v1/calendars/{id}, and lists the bundle in Calendar Trash.
    await renderCalendarUi(
      <CalendarScreen
        apiClient={mockWithCap.client}
        capabilities={['mobile_oauth', 'calendar_trash']}
        now={fixedNow}
        deviceTimeZone="UTC"
        initialDate="2026-12-09"
        initialView="agenda"
        isOffline={false}
      />,
      { width: 1024, height: 768, mode: 'light' },
    );
    await screen.findByTestId('calendar-drawer-cal-cal_work');
    await fireEvent.press(screen.getByTestId('calendar-drawer-actions-cal_work'));
    await fireEvent.press(screen.getByTestId('calendar-drawer-delete-cal_work'));
    expect(screen.getByTestId('calendar-drawer-delete-confirm')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('calendar-drawer-form-submit'));
    await waitFor(() => {
      expect(mockWithCap.client.DELETE).toHaveBeenCalledWith('/api/v1/calendars/{id}', {
        params: { path: { id: 'cal_work' }, header: { 'If-Match': WORK_CAL.etag } },
      });
    });

    await fireEvent.press(screen.getByTestId('calendar-drawer-trash'));
    expect(await screen.findByTestId('calendar-trash-calendar-row-cal_work')).toBeTruthy();
  });
});

function createFullMockApiClient(options: {
  readonly calendars?: CalendarResource[];
  readonly events?: CalendarEventResource[];
  readonly syncConnections?: CalendarSyncConnection[];
  readonly trashItems?: {
    readonly id: string;
    readonly calendar_id: string;
    readonly calendar_name: string;
    readonly calendar_color: string;
    readonly summary: string;
    readonly starts_at: string;
    readonly deleted_at: string;
  }[];
  readonly preferences?: Record<string, unknown>;
} = {}) {
  const state = {
    calendars: [...(options.calendars ?? [WORK_CAL])],
    events: [
      ...(options.events ?? [
        makeEvent({
          id: 'evt_sprint',
          summary: 'Sprint Planning',
          start: '2026-12-09T10:00:00Z',
          end: '2026-12-09T11:00:00Z',
        }),
      ]),
    ],
    syncConnections: [...(options.syncConnections ?? [])],
    trashItems: [...(options.trashItems ?? [])],
    preferences: {
      calendar_timezone: '',
      calendar_time_format: '12h',
      calendar_week_start: 'sunday',
      date_format: 'mdy',
      calendar_birthdays_enabled: true,
      calendar_birthdays_visible: true,
      calendar_tasks_enabled: true,
      calendar_tasks_visible: true,
      etag: '"prefs-1"',
      ...options.preferences,
    },
  };

  const client = {
    GET: jest.fn(async (path: string) => {
      if (path === '/api/v1/calendars') {
        return { data: { items: [...state.calendars], next_cursor: null }, response: new Response(null, { status: 200 }) };
      }
      if (path === '/api/v1/me/preferences') {
        return { data: { ...state.preferences }, response: new Response(null, { status: 200 }) };
      }
      if (path === '/api/v1/calendar/occurrences') {
        return { data: { items: [...state.events], incomplete: false, next_cursor: null }, response: new Response(null, { status: 200 }) };
      }
      if (path === '/api/v1/calendar/birthdays') {
        return { data: { items: [], next_cursor: null }, response: new Response(null, { status: 200 }) };
      }
      if (path === '/api/v1/tasks') {
        return { data: { items: [], has_more: false, next_cursor: null }, response: new Response(null, { status: 200 }) };
      }
      if (path === '/api/v1/sync/connections') {
        return { data: { items: [...state.syncConnections], has_more: false, next_cursor: null }, response: new Response(null, { status: 200 }) };
      }
      if (path === '/api/v1/calendar/trash') {
        return {
          data: {
            items: [...state.trashItems],
            has_more: false,
            next_cursor: null,
            retention_days: 30,
          },
          response: new Response(null, { status: 200 }),
        };
      }
      throw new Error(`Unexpected GET ${path}`);
    }),
    POST: jest.fn(async (path: string, opts?: { body?: { name?: string; color?: string }; params?: { path?: { id?: string } } }) => {
      if (path === '/api/v1/calendars') {
        const created: CalendarResource = {
          id: `cal_created_${state.calendars.length + 1}`,
          name: opts?.body?.name ?? 'New Cal',
          slug: 'new-cal',
          color: opts?.body?.color ?? '#16a34a',
          order: state.calendars.length,
          hidden: false,
          read_only: false,
          dav_exposed: true,
          etag: '"cal-new-1"',
        };
        state.calendars.push(created);
        return { data: created, response: new Response(null, { status: 201 }) };
      }
      if (path === '/api/v1/calendar/trash/{id}/restore') {
        const id = opts?.params?.path?.id;
        state.trashItems = state.trashItems.filter((item) => item.id !== id);
        return { data: { id }, response: new Response(null, { status: 200 }) };
      }
      if (path === '/api/v1/calendar/trash/empty') {
        state.trashItems = [];
        return { data: { deleted: 1 }, response: new Response(null, { status: 200 }) };
      }
      throw new Error(`Unexpected POST ${path}`);
    }),
    PATCH: jest.fn(async (path: string, opts?: { body?: Record<string, unknown>; params?: { path?: { id?: string } } }) => {
      if (path === '/api/v1/calendars/{id}') {
        const id = opts?.params?.path?.id;
        const idx = state.calendars.findIndex((c) => c.id === id);
        if (idx >= 0) {
          const updated = { ...state.calendars[idx]!, ...(opts?.body ?? {}), etag: '"cal-updated"' };
          state.calendars[idx] = updated;
          return { data: updated, response: new Response(null, { status: 200 }) };
        }
      }
      if (path === '/api/v1/me/preferences') {
        state.preferences = { ...state.preferences, ...(opts?.body ?? {}), etag: '"prefs-2"' };
        return { data: { ...state.preferences }, response: new Response(null, { status: 200 }) };
      }
      throw new Error(`Unexpected PATCH ${path}`);
    }),
    DELETE: jest.fn(async (path: string, opts?: { params?: { path?: { id?: string } } }) => {
      if (path === '/api/v1/calendar/trash/{id}') {
        const id = opts?.params?.path?.id;
        state.trashItems = state.trashItems.filter((item) => item.id !== id);
        return { data: undefined, response: new Response(null, { status: 204 }) };
      }
      throw new Error(`Unexpected DELETE ${path}`);
    }),
  } as unknown as OutpostApiClient;

  return { client, state };
}

describe('Slice 6: CalendarScreen Part 2 integration', () => {
  afterEach(async () => {
    await cleanup();
    jest.restoreAllMocks();
    resetCalendarNavigationBus();
    resetCalendarViewPreferences();
  });

  it('renders portrait 7-day stacked Week on upright phone and switches to Week hour grid + left-edge strip on sideways phone', async () => {
    const { client } = createFullMockApiClient();

    // 1) Portrait phone (390 x 844) -> stacked Week view
    await renderCalendarUi(
      <AppShell activeRoute="calendar" onNavigate={jest.fn()}>
        <CalendarScreen
          apiClient={client}
          now={new Date('2026-12-09T10:30:00Z')}
          deviceTimeZone="UTC"
          initialView="week"
        />
      </AppShell>,
      { width: 390, height: 844, mode: 'light' },
    );

    expect(await screen.findByTestId('calendar-week-stacked-view')).toBeTruthy();
    expect(screen.queryByTestId('calendar-time-grid')).toBeNull();
    expect(screen.queryByTestId('calendar-view-tab-work-week')).toBeNull();

    // Tapping a day in portrait Week opens Day hour grid
    await fireEvent.press(screen.getByTestId('calendar-week-day-2026-12-09'));
    expect(await screen.findByTestId('calendar-day-view')).toBeTruthy();
    expect(screen.getByTestId('calendar-time-grid')).toBeTruthy();

    await cleanup();
    resetCalendarViewPreferences();

    // 2) Sideways phone (844 x 390, shortSide = 390 < 600) -> Week hour grid + left-edge icon strip, never tablet layout!
    await renderCalendarUi(
      <AppShell activeRoute="calendar" onNavigate={jest.fn()}>
        <CalendarScreen
          apiClient={client}
          now={new Date('2026-12-09T10:30:00Z')}
          deviceTimeZone="UTC"
          initialView="week"
        />
      </AppShell>,
      { width: 844, height: 390, mode: 'light' },
    );

    expect(await screen.findByTestId('calendar-time-grid')).toBeTruthy();
    expect(screen.queryByTestId('calendar-week-stacked-view')).toBeNull();
    expect(screen.queryByTestId('calendar-view-tab-work-week')).toBeNull();
    expect(screen.getByTestId('shell-sideways-strip')).toBeTruthy();
  });

  it('renders tablet Day/Work week/Week/Month/Agenda + right-hand detail panel keeping grid visible + < 768pt fallback to phone views', async () => {
    const { client } = createFullMockApiClient({
      preferences: { calendar_timezone: 'Asia/Kolkata' },
    });

    await renderCalendarUi(
      <CalendarScreen
        apiClient={client}
        now={new Date('2026-12-09T10:30:00Z')}
        deviceTimeZone="UTC"
      />,
      { width: 1024, height: 768, surface: 'hybrid', mode: 'light' },
    );

    // Tablet defaults to Week hour grid and exposes all 5 views
    expect(screen.getByTestId('calendar-view-tab-day')).toBeTruthy();
    expect(screen.getByTestId('calendar-view-tab-work-week')).toBeTruthy();
    expect(screen.getByTestId('calendar-view-tab-week').props.accessibilityState?.selected).toBe(true);
    expect(screen.getByTestId('calendar-view-tab-month')).toBeTruthy();
    expect(screen.getByTestId('calendar-view-tab-agenda')).toBeTruthy();
    expect(await screen.findByTestId('calendar-time-grid')).toBeTruthy();

    // Dual time-zone banner + fractional second hour column (+05:30)
    expect(await screen.findByTestId('calendar-dual-timezone-banner')).toBeTruthy();
    expect(screen.getByTestId('calendar-time-grid-secondary-gutter')).toBeTruthy();
    expect(screen.getByTestId('calendar-time-grid-secondary-hour-8').props.children).toContain(':30');

    // Switch to Work week -> 5 weekday columns (Mon Dec 7 .. Fri Dec 11)
    await fireEvent.press(screen.getByTestId('calendar-view-tab-work-week'));
    expect(screen.getByTestId('calendar-grid-day-header-2026-12-07')).toBeTruthy();
    expect(screen.getByTestId('calendar-grid-day-header-2026-12-11')).toBeTruthy();
    expect(screen.queryByTestId('calendar-grid-day-header-2026-12-12')).toBeNull();

    // Tapping an event opens right-hand detail panel while keeping the grid visible!
    const eventCard = await screen.findByTestId('calendar-grid-event-evt_sprint');
    await fireEvent.press(eventCard);
    expect(screen.getByTestId('calendar-detail-panel')).toBeTruthy();
    expect(screen.getByTestId('calendar-time-grid')).toBeTruthy();

    // Closing detail panel dismisses it cleanly, then re-opening verifies narrowing hides it
    await fireEvent.press(screen.getByTestId('calendar-detail-panel-close'));
    expect(screen.queryByTestId('calendar-detail-panel')).toBeNull();
    await fireEvent.press(eventCard);
    expect(screen.getByTestId('calendar-detail-panel')).toBeTruthy();

    // Narrowing tablet window below 768pt (700 x 1024, shortSide = 700 >= 600) switches cleanly to phone view set!
    jest.restoreAllMocks();
    await act(async () => {
      Dimensions.set({
        window: { width: 700, height: 1024, scale: 2, fontScale: 1 },
        screen: { width: 700, height: 1024, scale: 2, fontScale: 1 },
      });
    });

    expect(screen.queryByTestId('calendar-view-tab-work-week')).toBeNull();
    expect(screen.getByTestId('calendar-view-tab-week').props.accessibilityState?.selected).toBe(true);
    expect(screen.queryByTestId('calendar-detail-panel')).toBeNull();
    // Narrowed portrait tablet (< 768pt) switches cleanly to portrait stacked Week view (not squeezed 7-col grid)
    expect(screen.getByTestId('calendar-week-stacked-view')).toBeTruthy();
    expect(screen.queryByTestId('calendar-time-grid')).toBeNull();
  });

  it('wires App Drawer CRUD/visibility/colors, Calendar Trash browse+restore, and Sync Conflict web Settings banner end-to-end', async () => {
    const googleCal: CalendarResource = {
      ...WORK_CAL,
      id: 'cal_google',
      name: 'Google Team',
      color: '#16a34a',
      sync_connection_id: 'sync_google',
    };
    const { client } = createFullMockApiClient({
      calendars: [WORK_CAL, googleCal],
      syncConnections: [
        {
          id: 'sync_google',
          name: 'Google',
          kind: 'google',
          origin: 'https://www.googleapis.com',
          calendar_id: '',
          state: 'ready',
          refreshable: true,
          conflicts: 2,
        },
      ],
      trashItems: [
        {
          id: 'evt_trashed_99',
          calendar_id: 'cal_work',
          calendar_name: 'Work',
          calendar_color: '#3b82f6',
          summary: 'Archived Retro',
          starts_at: '2026-12-08T14:00:00Z',
          deleted_at: '2026-12-09T07:00:00Z',
        },
      ],
    });
    const openWebBrowser = jest.fn(async () => undefined);

    await renderCalendarUi(
      <CalendarScreen
        apiClient={client}
        instanceUrl="https://outpost.example.com"
        openWebBrowser={openWebBrowser}
        now={new Date('2026-12-09T10:30:00Z')}
        deviceTimeZone="UTC"
      />,
      { width: 1024, height: 768, surface: 'flat', mode: 'light' },
    );

    // Non-blocking Sync Conflict banner renders above the Calendar and opens HTTPS web Settings
    expect(await screen.findByTestId('calendar-sync-conflict-banner')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('calendar-sync-conflict-open-web'));
    expect(openWebBrowser).toHaveBeenCalledWith(
      'https://outpost.example.com/settings/calendar-contacts/sync_google',
    );

    // Drawer create local calendar -> POST /api/v1/calendars
    await fireEvent.press(screen.getByTestId('calendar-drawer-new-calendar'));
    await fireEvent.changeText(screen.getByTestId('calendar-drawer-name-input'), 'Family');
    await fireEvent.press(screen.getByTestId('calendar-drawer-color-swatch-#db2777'));
    await fireEvent.press(screen.getByTestId('calendar-drawer-form-submit'));
    await waitFor(() => {
      expect(client.POST).toHaveBeenCalledWith(
        '/api/v1/calendars',
        expect.objectContaining({
          body: { name: 'Family', color: '#db2777' },
        }),
      );
    });

    // Drawer rename local calendar -> PATCH /api/v1/calendars/{id} with If-Match
    await fireEvent.press(screen.getByTestId('calendar-drawer-actions-cal_work'));
    await fireEvent.press(screen.getByTestId('calendar-drawer-edit-cal_work'));
    await fireEvent.changeText(screen.getByTestId('calendar-drawer-name-input'), 'Work Renamed');
    await fireEvent.press(screen.getByTestId('calendar-drawer-form-submit'));
    await waitFor(() => {
      expect(client.PATCH).toHaveBeenCalledWith(
        '/api/v1/calendars/{id}',
        expect.objectContaining({
          body: expect.objectContaining({ name: 'Work Renamed' }),
          params: expect.objectContaining({ path: { id: 'cal_work' }, header: { 'If-Match': '"cal-work-1"' } }),
        }),
      );
    });

    // Open Calendar Trash from drawer, restore trashed event, and navigate back to Calendar grid
    await fireEvent.press(screen.getByTestId('calendar-drawer-trash'));
    expect(await screen.findByText('Archived Retro')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('calendar-trash-restore-evt_trashed_99'));
    await waitFor(() => {
      expect(client.POST).toHaveBeenCalledWith(
        '/api/v1/calendar/trash/{id}/restore',
        expect.objectContaining({ params: { path: { id: 'evt_trashed_99' } } }),
      );
    });

    await fireEvent.press(screen.getByTestId('calendar-trash-back'));
    expect(await screen.findByTestId('calendar-time-grid')).toBeTruthy();
  });

  it.each<{
    readonly label: string;
    readonly width: number;
    readonly height: number;
    readonly surface: SurfaceStyle;
    readonly mode: ResolvedColorMode;
    readonly expectedSurfaceMargin: number;
    readonly expectedSurfaceRadius: number;
    readonly expectedEventRadius: number;
    readonly expectedEventBg: 'elevated' | 'subtle';
    readonly expectedSeparateDetailSheet: boolean;
    readonly expectTabletDetail: boolean;
  }>([
    {
      label: 'tablet flat light',
      width: 1024,
      height: 768,
      surface: 'flat',
      mode: 'light',
      expectedSurfaceMargin: 0,
      expectedSurfaceRadius: 0,
      expectedEventRadius: 2,
      expectedEventBg: 'subtle',
      expectedSeparateDetailSheet: false,
      expectTabletDetail: true,
    },
    {
      label: 'tablet flat dark',
      width: 1024,
      height: 768,
      surface: 'flat',
      mode: 'dark',
      expectedSurfaceMargin: 0,
      expectedSurfaceRadius: 0,
      expectedEventRadius: 2,
      expectedEventBg: 'subtle',
      expectedSeparateDetailSheet: false,
      expectTabletDetail: true,
    },
    {
      label: 'phone upright inset light -> Phone look',
      width: 390,
      height: 844,
      surface: 'inset',
      mode: 'light',
      expectedSurfaceMargin: 0,
      expectedSurfaceRadius: 0,
      expectedEventRadius: 4,
      expectedEventBg: 'subtle',
      expectedSeparateDetailSheet: false,
      expectTabletDetail: false,
    },
    {
      label: 'phone sideways inset dark -> Phone look',
      width: 844,
      height: 390,
      surface: 'inset',
      mode: 'dark',
      expectedSurfaceMargin: 0,
      expectedSurfaceRadius: 0,
      expectedEventRadius: 4,
      expectedEventBg: 'subtle',
      expectedSeparateDetailSheet: false,
      expectTabletDetail: false,
    },
  ])(
    'maintains distinct visual geometry for $label',
    async ({
      width,
      height,
      surface,
      mode,
      expectedSurfaceMargin,
      expectedSurfaceRadius,
      expectedEventRadius,
      expectedEventBg,
      expectedSeparateDetailSheet,
      expectTabletDetail,
    }) => {
      const { client } = createFullMockApiClient();
      const palette = getPaletteTokens('graphite', mode).colors;

      await renderCalendarUi(
        <CalendarScreen
          apiClient={client}
          now={new Date('2026-12-09T10:30:00Z')}
          deviceTimeZone="UTC"
          initialView="day"
        />,
        { width, height, surface, mode },
      );

      const eventBlock = await screen.findByTestId('calendar-grid-event-evt_sprint');
      const workSurfaceStyle = StyleSheet.flatten(
        screen.getByTestId('calendar-work-surface').props.style,
      );
      expect(workSurfaceStyle.margin).toBe(expectedSurfaceMargin);
      expect(workSurfaceStyle.borderRadius).toBe(expectedSurfaceRadius);

      const eventStyle = StyleSheet.flatten(eventBlock.props.style);
      expect(eventStyle.borderRadius).toBe(expectedEventRadius);
      expect(eventStyle.backgroundColor).toBe(
        expectedEventBg === 'elevated' ? palette.bgElevated : palette.bgSubtle,
      );

      // Select event and verify right-hand detail panel frame per Surface style on tablets
      await fireEvent.press(eventBlock);
      if (expectTabletDetail) {
        const detailPanel = screen.getByTestId('calendar-detail-panel');
        const detailStyle = StyleSheet.flatten(detailPanel.props.style);
        expect(detailStyle.backgroundColor).toBe(palette.bgCanvas);
        if (expectedSeparateDetailSheet) {
          expect(detailStyle.borderRadius).toBe(10);
          expect(screen.queryByTestId('calendar-detail-divider')).toBeNull();
        } else {
          expect(screen.getByTestId('calendar-detail-divider')).toBeTruthy();
        }
      } else {
        expect(screen.queryByTestId('calendar-detail-panel')).toBeNull();
      }
    },
  );

  it('paginates Calendar Trash beyond 50 items, guards offline visibility & rapid double-taps, keeps failed forms open inline, and blocks non-HTTPS sync links', async () => {
    const subCal: CalendarResource = {
      ...WORK_CAL,
      id: 'cal_sub',
      name: 'Holidays',
      color: '#64748b',
      sync_connection_id: 'sync_err',
      read_only: true,
    };

    let trashCalls = 0;
    let failCreate = true;
    let resolveVisibilityPatch!: (value: unknown) => void;
    let visibilityPatchCalls = 0;

    const apiClient = {
      GET: jest.fn(async (path: string, opts?: { params?: { query?: { cursor?: string } } }) => {
        if (path === '/api/v1/calendars') {
          return {
            data: { items: [WORK_CAL, subCal], next_cursor: null },
            response: new Response(null, { status: 200 }),
          };
        }
        if (path === '/api/v1/me/preferences') {
          return {
            data: {
              calendar_timezone: '',
              calendar_time_format: '12h',
              calendar_week_start: 'sunday',
              date_format: 'mdy',
              calendar_birthdays_enabled: true,
              calendar_birthdays_visible: true,
              calendar_tasks_enabled: true,
              calendar_tasks_visible: true,
              etag: '"prefs-1"',
            },
            response: new Response(null, { status: 200 }),
          };
        }
        if (path === '/api/v1/calendar/occurrences') {
          return {
            data: {
              items: [
                makeEvent({
                  id: 'evt_sprint',
                  summary: 'Sprint Planning',
                  start: '2026-12-09T10:00:00Z',
                  end: '2026-12-09T11:00:00Z',
                }),
              ],
              incomplete: false,
              next_cursor: null,
            },
            response: new Response(null, { status: 200 }),
          };
        }
        if (path === '/api/v1/calendar/birthdays') {
          return { data: { items: [], next_cursor: null }, response: new Response(null, { status: 200 }) };
        }
        if (path === '/api/v1/tasks') {
          return { data: { items: [], has_more: false, next_cursor: null }, response: new Response(null, { status: 200 }) };
        }
        if (path === '/api/v1/sync/connections') {
          return {
            data: {
              items: [
                {
                  id: 'sync_err',
                  name: 'Broken Google',
                  kind: 'google',
                  origin: 'https://www.googleapis.com',
                  calendar_id: '',
                  state: 'error',
                  refreshable: true,
                  conflicts: 1,
                },
              ],
              has_more: false,
              next_cursor: null,
            },
            response: new Response(null, { status: 200 }),
          };
        }
        if (path === '/api/v1/calendar/trash') {
          trashCalls += 1;
          const cursor = opts?.params?.query?.cursor;
          if (!cursor) {
            return {
              data: {
                items: [
                  {
                    id: 'evt_trash_page1',
                    calendar_id: 'cal_work',
                    calendar_name: 'Work',
                    calendar_color: '#3b82f6',
                    summary: 'Page One Event',
                    starts_at: '2026-12-08T10:00:00Z',
                    deleted_at: '2026-12-09T08:00:00Z',
                  },
                ],
                has_more: true,
                next_cursor: 'cursor_page_2',
                retention_days: 30,
              },
              response: new Response(null, { status: 200 }),
            };
          }
          return {
            data: {
              items: [
                {
                  id: 'evt_trash_page2',
                  calendar_id: 'cal_work',
                  calendar_name: 'Work',
                  calendar_color: '#3b82f6',
                  summary: 'Page Two Event',
                  starts_at: '2026-12-07T10:00:00Z',
                  deleted_at: '2026-12-09T07:00:00Z',
                },
              ],
              has_more: false,
              next_cursor: null,
              retention_days: 30,
            },
            response: new Response(null, { status: 200 }),
          };
        }
        throw new Error(`Unexpected GET ${path}`);
      }),
      POST: jest.fn(async (path: string) => {
        if (path === '/api/v1/calendars' && failCreate) {
          throw new Error('Calendar name already exists');
        }
        throw new Error(`Unexpected POST ${path}`);
      }),
      PATCH: jest.fn(async (path: string) => {
        if (path === '/api/v1/calendars/{id}') {
          visibilityPatchCalls += 1;
          return new Promise((resolve) => {
            resolveVisibilityPatch = resolve;
          });
        }
        throw new Error(`Unexpected PATCH ${path}`);
      }),
    } as unknown as OutpostApiClient;

    const openWebBrowser = jest.fn(async () => undefined);

    // 1) Offline mode: visibility toggle is disabled and never drifts local state or sends PATCH
    await renderCalendarUi(
      <CalendarScreen
        apiClient={apiClient}
        instanceUrl="http://insecure.example.com"
        openWebBrowser={openWebBrowser}
        isOffline
        now={new Date('2026-12-09T10:30:00Z')}
        deviceTimeZone="UTC"
      />,
      { width: 1024, height: 768, surface: 'flat', mode: 'light' },
    );

    expect(await screen.findByTestId('calendar-drawer-offline')).toBeTruthy();
    expect(await screen.findByText('Sprint Planning')).toBeTruthy();
    expect(screen.getByTestId('calendar-drawer-cal-cal_work').props.accessibilityState?.disabled).toBe(true);
    await fireEvent.press(screen.getByTestId('calendar-drawer-cal-cal_work'));
    // Event stays visible and zero PATCH calls sent
    expect(screen.getByText('Sprint Planning')).toBeTruthy();
    expect(visibilityPatchCalls).toBe(0);

    // Non-HTTPS instanceUrl hides banner web-link button & renders drawer warning icon non-interactive
    expect(await screen.findByTestId('calendar-sync-conflict-banner')).toBeTruthy();
    expect(screen.queryByTestId('calendar-sync-conflict-open-web')).toBeNull();
    const warningNode = screen.getByTestId('calendar-drawer-sync-warning-sync_err');
    expect(warningNode.props.accessibilityRole).toBeUndefined();
    expect(openWebBrowser).not.toHaveBeenCalled();

    await cleanup();

    // 2) Online mode: failed create keeps form open with typed text; inline row edit renders inside row;
    // rapid double-tap sends only 1 visibility PATCH; Calendar Trash loads page 2 when has_more is true
    await renderCalendarUi(
      <CalendarScreen
        apiClient={apiClient}
        instanceUrl="https://outpost.example.com"
        openWebBrowser={openWebBrowser}
        now={new Date('2026-12-09T10:30:00Z')}
        deviceTimeZone="UTC"
      />,
      { width: 1024, height: 768, surface: 'flat', mode: 'light' },
    );

    expect(await screen.findByTestId('calendar-drawer-cal-cal_work')).toBeTruthy();

    // Failed create keeps form open with typed text intact and renders error
    await fireEvent.press(screen.getByTestId('calendar-drawer-new-calendar'));
    await fireEvent.changeText(screen.getByTestId('calendar-drawer-name-input'), 'Duplicate Cal');
    await fireEvent.press(screen.getByTestId('calendar-drawer-form-submit'));
    expect(await screen.findByTestId('calendar-drawer-error')).toBeTruthy();
    expect(screen.getByTestId('calendar-drawer-form')).toBeTruthy();
    expect(screen.getByTestId('calendar-drawer-name-input').props.value).toBe('Duplicate Cal');
    await fireEvent.press(screen.getByTestId('calendar-drawer-form-cancel'));
    failCreate = false;

    // Inline color form for lower synced calendar renders directly inside that row's container
    await fireEvent.press(screen.getByTestId('calendar-drawer-actions-cal_sub'));
    await fireEvent.press(screen.getByTestId('calendar-drawer-color-cal_sub'));
    const subRow = screen.getByTestId('calendar-drawer-row-cal_sub');
    expect(within(subRow).getByTestId('calendar-drawer-form')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('calendar-drawer-form-cancel'));

    // Rapid double-tap on calendar visibility toggle sends only ONE in-flight PATCH
    await fireEvent.press(screen.getByTestId('calendar-drawer-cal-cal_work'));
    await fireEvent.press(screen.getByTestId('calendar-drawer-cal-cal_work'));
    expect(visibilityPatchCalls).toBe(1);
    await act(async () => {
      resolveVisibilityPatch({
        data: { ...WORK_CAL, hidden: true, etag: '"cal-work-2"' },
        response: new Response(null, { status: 200 }),
      });
    });

    // Calendar Trash pagination: loads page 1, then loads page 2 via Load more when has_more is true
    await fireEvent.press(screen.getByTestId('calendar-drawer-trash'));
    expect(await screen.findByText('Page One Event')).toBeTruthy();
    expect(screen.getByTestId('calendar-trash-load-more')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('calendar-trash-load-more'));
    expect(await screen.findByText('Page Two Event')).toBeTruthy();
    expect(screen.getByText('Page One Event')).toBeTruthy();
    expect(trashCalls).toBe(2);
    expect(screen.queryByTestId('calendar-trash-load-more')).toBeNull();
  });
});

describe('Calendar pull-to-refresh upstream sync and SSE job.updated sequencing (#1312)', () => {
  it('selects only refreshable calendar-bearing connections (ical_feed, caldav, google) excluding reauthorization_required, non-refreshable, and contacts-only connections', () => {
    const connections: CalendarSyncConnection[] = [
      {
        id: 'con_feed',
        name: 'Team Holidays',
        kind: 'ical_feed',
        origin: 'https://example.com/holidays.ics',
        calendar_id: 'cal_feed',
        state: 'ready',
        refreshable: true,
      },
      {
        id: 'con_feed_unrefreshable',
        name: 'Broken Feed',
        kind: 'ical_feed',
        origin: 'https://example.com/broken.ics',
        calendar_id: 'cal_broken_feed',
        state: 'ready',
        refreshable: false,
      },
      {
        id: 'con_caldav_err',
        name: 'Fastmail',
        kind: 'caldav',
        origin: 'https://caldav.fastmail.com',
        calendar_id: '',
        state: 'error',
        refreshable: true,
        collections: [
          {
            id: 'col_1',
            name: 'Work',
            pillar: 'calendar',
            calendar_id: 'cal_fm',
            followed: true,
            available: true,
            read_only: false,
            remote_writable: true,
            writable: true,
            dav_exposed: false,
          },
        ],
      },
      {
        id: 'con_google_ok',
        name: 'Google',
        kind: 'google',
        origin: 'https://www.googleapis.com',
        calendar_id: '',
        state: 'empty_guard',
        refreshable: true,
      },
      {
        id: 'con_google_reauth',
        name: 'Expired Google',
        kind: 'google',
        origin: 'https://www.googleapis.com',
        calendar_id: '',
        state: 'reauthorization_required',
        refreshable: true,
      },
      {
        id: 'con_contacts_only',
        name: 'CardDAV Only',
        kind: 'caldav',
        origin: 'https://carddav.example.com',
        calendar_id: '',
        state: 'ready',
        refreshable: true,
        collections: [
          {
            id: 'col_contacts',
            name: 'Contacts',
            pillar: 'contacts',
            address_book_id: 'ab_1',
            followed: true,
            available: true,
            read_only: false,
            remote_writable: true,
            writable: true,
            dav_exposed: false,
          },
        ],
      },
    ];

    const selected = selectRefreshableCalendarConnections(connections);
    expect(selected.map((c) => c.id)).toEqual(['con_feed', 'con_caldav_err', 'con_google_ok']);
  });

  it('degrades non-fatally on offline mode without issuing any refresh POSTs', async () => {
    const postSpy = jest.fn();
    const apiClient = { POST: postSpy } as unknown as OutpostApiClient;
    const result = await triggerCalendarUpstreamSync({
      apiClient,
      isOffline: true,
      connections: [
        {
          id: 'con_feed',
          name: 'Holidays',
          kind: 'ical_feed',
          origin: 'https://example.com/holidays.ics',
          calendar_id: 'cal_feed',
          state: 'ready',
          refreshable: true,
        },
      ],
      syncEngine: null,
      maxWaitMs: 7_000,
    });
    expect(result).toEqual({ enqueuedJobIds: [], completedJobIds: [], timedOut: false });
    expect(postSpy).not.toHaveBeenCalled();
  });

  it('CalendarScreen pull-to-refresh subscribes to SSE job.updated before POSTing /api/v1/sync/connections/{id}/refresh, degrades non-fatally on 409, and sequences catchUpNow -> refetch', async () => {
    const connections: CalendarSyncConnection[] = [
      {
        id: 'con_feed',
        name: 'Holidays',
        kind: 'ical_feed',
        origin: 'https://example.com/holidays.ics',
        calendar_id: 'cal_feed',
        state: 'ready',
        refreshable: true,
      },
      {
        id: 'con_caldav_409',
        name: 'Fastmail',
        kind: 'caldav',
        origin: 'https://caldav.fastmail.com',
        calendar_id: '',
        state: 'error',
        refreshable: true,
      },
      {
        id: 'con_google',
        name: 'Google',
        kind: 'google',
        origin: 'https://www.googleapis.com',
        calendar_id: '',
        state: 'ready',
        refreshable: true,
      },
      {
        id: 'con_reauth',
        name: 'Paused Google',
        kind: 'google',
        origin: 'https://www.googleapis.com',
        calendar_id: '',
        state: 'reauthorization_required',
        refreshable: true,
      },
      {
        id: 'con_not_refreshable',
        name: 'Unrecoverable Feed',
        kind: 'ical_feed',
        origin: 'https://example.com/lost.ics',
        calendar_id: 'cal_lost',
        state: 'ready',
        refreshable: false,
      },
    ];

    const order: string[] = [];
    const refreshedConnIds: string[] = [];
    let occurrenceFetches = 0;

    const eventListeners = new Set<SyncEngineEventListener>();
    const stateListeners = new Set<SyncEngineListener>();
    const emitJobUpdated = (jobId: string, status: string) => {
      const payload = { job_id: jobId, kind: 'sync.dav', status };
      const event: SyncEngineEvent = {
        event: 'job.updated',
        data: JSON.stringify(payload),
        payload,
      };
      for (const listener of [...eventListeners]) {
        listener(event);
      }
    };

    const syncEngine = {
      getSnapshot: jest.fn(() => ({
        cursor: '20',
        sseState: 'connected' as const,
        lastSyncAt: null,
        reachability: { status: 'online' as const, lastReachableAt: null, reason: null },
        retryAttempt: 0,
        lastError: null,
      })),
      subscribe: jest.fn((listener: SyncEngineListener) => {
        stateListeners.add(listener);
        return () => {
          stateListeners.delete(listener);
        };
      }),
      subscribeEvents: jest.fn((listener: SyncEngineEventListener) => {
        order.push('2a:subscribe_events');
        eventListeners.add(listener);
        return () => {
          eventListeners.delete(listener);
        };
      }),
      triggerSyncNow: jest.fn(),
      catchUpNow: jest.fn(async () => {
        order.push('3:catch_up');
        return {
          status: 'caught_up' as const,
          previousCursor: '20',
          cursor: '21',
          changesApplied: 1,
          pagesFetched: 1,
          changes: [],
        };
      }),
    };

    const emptyQueueSnapshot = {
      items: [],
      counts: {
        total: 0,
        pending: 0,
        inFlight: 0,
        conflict: 0,
        failed: 0,
        waitingUser: 0,
        stuck: 0,
      },
    };
    const queueEngine = {
      getSnapshot: jest.fn(() => emptyQueueSnapshot),
      subscribe: jest.fn(() => () => undefined),
      flush: jest.fn(async () => {
        order.push('1:flush');
        return emptyQueueSnapshot;
      }),
    };

    const apiClient = {
      GET: jest.fn(async (path: string) => {
        if (path === '/api/v1/calendars') {
          return { data: { items: [WORK_CAL] }, response: new Response(null, { status: 200 }) };
        }
        if (path === '/api/v1/sync/connections') {
          return {
            data: { items: connections, has_more: false, next_cursor: null },
            response: new Response(null, { status: 200 }),
          };
        }
        if (path === '/api/v1/calendar/occurrences') {
          occurrenceFetches += 1;
          if (order.length > 0) {
            order.push('4:refetch');
          }
          return {
            data: {
              items: [makeEvent({ id: 'evt_ptr', summary: 'Standup Refresh' })],
              incomplete: false,
              next_cursor: null,
            },
            response: new Response(null, { status: 200 }),
          };
        }
        if (path === '/api/v1/calendar/birthdays') {
          return { data: { items: [], next_cursor: null }, response: new Response(null, { status: 200 }) };
        }
        if (path === '/api/v1/tasks') {
          return { data: { items: [], has_more: false, next_cursor: null }, response: new Response(null, { status: 200 }) };
        }
        if (path === '/api/v1/me/preferences') {
          return { data: { calendar_timezone: 'UTC' }, response: new Response(null, { status: 200 }) };
        }
        if (path === '/api/v1/mail/accounts') {
          return { data: { items: [] }, response: new Response(null, { status: 200 }) };
        }
        return { data: {}, response: new Response(null, { status: 200 }) };
      }),
      POST: jest.fn(async (path: string, opts?: { params?: { path?: { id?: string } } }) => {
        if (path === '/api/v1/sync/connections/{id}/refresh') {
          const connId = opts?.params?.path?.id ?? '';
          expect(eventListeners.size).toBeGreaterThan(0);
          refreshedConnIds.push(connId);
          order.push(`2b:post_${connId}`);
          if (connId === 'con_caldav_409') {
            return {
              error: { status: 409, code: 'reauthorization_required', detail: 'Reauthorize first' },
              response: new Response(null, { status: 409 }),
            };
          }
          return {
            data: { job_id: `job_${connId}` },
            response: new Response(null, { status: 202 }),
          };
        }
        throw new Error(`Unexpected POST ${path}`);
      }),
    } as unknown as OutpostApiClient;

    const mobileRuntime = {
      ready: true,
      credentialsTemporarilyUnavailable: false,
      authStore: null,
      signOutController: null,
      storage: null,
      syncEngine: syncEngine as unknown as MobileRuntimeContextValue['syncEngine'],
      queueEngine: queueEngine as unknown as MobileRuntimeContextValue['queueEngine'],
      queueRegistry: null,
      appearanceCache: null,
      userProfile: null,
      refreshUserProfile: jest.fn(async () => true),
      retryCredentialUnlock: jest.fn(async () => undefined),
    } satisfies MobileRuntimeContextValue;

    resetCalendarViewPreferences();
    await renderCalendarUi(
      <MobileRuntimeProvider value={mobileRuntime}>
        <CalendarScreen
          apiClient={apiClient}
          now={new Date('2026-12-09T10:30:00Z')}
          deviceTimeZone="UTC"
        />
      </MobileRuntimeProvider>,
      { width: 390, height: 844, mode: 'light' },
    );

    expect(await screen.findByText('Standup Refresh')).toBeTruthy();
    const fetchesBeforePull = occurrenceFetches;
    order.length = 0;

    const getAgendaRefreshControl = () =>
      screen.getByTestId('calendar-agenda-view').props.refreshControl as React.ReactElement<{
        refreshing: boolean;
        onRefresh: () => void;
      }>;
    expect(getAgendaRefreshControl().props.refreshing).toBe(false);

    await act(async () => {
      getAgendaRefreshControl().props.onRefresh();
    });

    await waitFor(() => {
      expect(refreshedConnIds).toEqual(['con_feed', 'con_caldav_409', 'con_google']);
    });
    // Still waiting for job_con_feed & job_con_google via SSE job.updated (409 degraded non-fatally).
    expect(syncEngine.catchUpNow).not.toHaveBeenCalled();
    expect(syncEngine.triggerSyncNow).not.toHaveBeenCalled();

    await act(async () => {
      emitJobUpdated('job_con_feed', 'succeeded');
      emitJobUpdated('job_con_google', 'failed');
    });

    await waitFor(() => {
      expect(syncEngine.catchUpNow).toHaveBeenCalledTimes(1);
      expect(occurrenceFetches).toBeGreaterThan(fetchesBeforePull);
      expect(getAgendaRefreshControl().props.refreshing).toBe(false);
    });

    expect(order.indexOf('1:flush')).toBe(0);
    expect(order.indexOf('2a:subscribe_events')).toBe(1);
    expect(order.indexOf('2b:post_con_feed')).toBeGreaterThan(1);
    expect(order.indexOf('2b:post_con_caldav_409')).toBeGreaterThan(1);
    expect(order.indexOf('2b:post_con_google')).toBeGreaterThan(1);
    expect(order.indexOf('3:catch_up')).toBeGreaterThan(order.indexOf('2b:post_con_feed'));
    expect(order.indexOf('3:catch_up')).toBeGreaterThan(order.indexOf('2b:post_con_google'));
    expect(order.indexOf('4:refetch')).toBeGreaterThan(order.indexOf('3:catch_up'));
    expect(eventListeners.size).toBe(0);
  });

  it('triggerCalendarUpstreamSync degrades non-fatally on per-connection errors and bounds slow jobs to maxWaitMs', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
    try {
      const eventListeners = new Set<SyncEngineEventListener>();
      const stateListeners = new Set<SyncEngineListener>();
      let resolveSubscribed!: () => void;
      const stateSubscribed = new Promise<void>((resolve) => {
        resolveSubscribed = resolve;
      });
      const syncEngine = {
        getSnapshot: () => ({
          cursor: '1',
          sseState: 'connected' as const,
          lastSyncAt: null,
          reachability: { status: 'online' as const, lastReachableAt: null, reason: null },
          retryAttempt: 0,
          lastError: null,
        }),
        subscribe: (listener: SyncEngineListener) => {
          stateListeners.add(listener);
          resolveSubscribed();
          return () => stateListeners.delete(listener);
        },
        subscribeEvents: (listener: SyncEngineEventListener) => {
          eventListeners.add(listener);
          return () => eventListeners.delete(listener);
        },
      };

      const apiClient = {
        POST: jest.fn(async (_path: string, opts?: { params?: { path?: { id?: string } } }) => {
          const id = opts?.params?.path?.id;
          if (id === 'con_throw') {
            throw new Error('network error');
          }
          return { data: { job_id: 'job_slow_cal' }, response: new Response(null, { status: 202 }) };
        }),
      } as unknown as OutpostApiClient;

      const promise = triggerCalendarUpstreamSync({
        apiClient,
        isOffline: false,
        connections: [
          {
            id: 'con_throw',
            name: 'Flaky CalDAV',
            kind: 'caldav',
            origin: 'https://dav.example.com',
            calendar_id: '',
            state: 'ready',
            refreshable: true,
          },
          {
            id: 'con_slow',
            name: 'Slow Feed',
            kind: 'ical_feed',
            origin: 'https://slow.example.com/cal.ics',
            calendar_id: 'cal_slow',
            state: 'ready',
            refreshable: true,
          },
        ],
        syncEngine,
        maxWaitMs: 6_000,
      });

      await stateSubscribed;
      jest.advanceTimersByTime(6_000);
      const result = await promise;
      expect(result).toEqual({
        enqueuedJobIds: ['job_slow_cal'],
        completedJobIds: [],
        timedOut: true,
      });
      expect(eventListeners.size).toBe(0);
      expect(stateListeners.size).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it('wires local Calendar delete + Undo toast, Calendar bundle restore, and permanent delete in CalendarScreen (#1321)', async () => {
    resetToastStore();
    const deletedCalendarIds: string[] = [];
    const restoredBundleIds: string[] = [];
    const permanentlyDeletedBundleIds: string[] = [];
    let taskFetches = 0;

    let liveCalendars: CalendarResource[] = [
      WORK_CAL,
      {
        ...WORK_CAL,
        id: 'cal_projects',
        name: 'Projects',
        slug: 'projects',
        color: '#10b981',
        etag: '"cal-projects-1"',
      },
    ];
    let trashedCalendars = [
      {
        id: 'cal_old',
        name: 'Archive',
        slug: 'archive',
        color: '#8b5cf6',
        hidden: false,
        dav_exposed: true,
        event_count: 2,
        deleted_at: '2026-12-08T10:00:00Z',
      },
      {
        id: 'cal_purge',
        name: 'Temp Plan',
        slug: 'temp-plan',
        color: '#ef4444',
        hidden: false,
        dav_exposed: true,
        event_count: 1,
        deleted_at: '2026-12-07T10:00:00Z',
      },
    ];

    const apiClient = {
      GET: jest.fn(async (path: string) => {
        if (path === '/api/v1/calendars') {
          return { data: { items: liveCalendars }, response: new Response(null, { status: 200 }) };
        }
        if (path === '/api/v1/sync/connections') {
          return { data: { items: [], has_more: false, next_cursor: null }, response: new Response(null, { status: 200 }) };
        }
        if (path === '/api/v1/calendar/occurrences') {
          return { data: { items: [], incomplete: false, next_cursor: null }, response: new Response(null, { status: 200 }) };
        }
        if (path === '/api/v1/calendar/birthdays') {
          return { data: { items: [], next_cursor: null }, response: new Response(null, { status: 200 }) };
        }
        if (path === '/api/v1/tasks') {
          taskFetches += 1;
          return { data: { items: [], has_more: false, next_cursor: null }, response: new Response(null, { status: 200 }) };
        }
        if (path === '/api/v1/me/preferences') {
          return { data: { calendar_timezone: 'UTC' }, response: new Response(null, { status: 200 }) };
        }
        if (path === '/api/v1/mail/accounts') {
          return { data: { items: [] }, response: new Response(null, { status: 200 }) };
        }
        if (path === '/api/v1/calendar/trash') {
          return {
            data: { items: [], has_more: false, next_cursor: null, retention_days: 30 },
            response: new Response(null, { status: 200 }),
          };
        }
        if (path === '/api/v1/calendar/trash/calendars') {
          return {
            data: {
              items: trashedCalendars,
              has_more: false,
              next_cursor: null,
              retention_days: 30,
            },
            response: new Response(null, { status: 200 }),
          };
        }
        return { data: {}, response: new Response(null, { status: 200 }) };
      }),
      DELETE: jest.fn(async (path: string, opts?: { params?: { path?: { id?: string } } }) => {
        const id = opts?.params?.path?.id ?? '';
        if (path === '/api/v1/calendars/{id}') {
          deletedCalendarIds.push(id);
          liveCalendars = liveCalendars.filter((c) => c.id !== id);
          return { data: undefined, response: new Response(null, { status: 204 }) };
        }
        if (path === '/api/v1/calendar/trash/calendars/{id}') {
          permanentlyDeletedBundleIds.push(id);
          trashedCalendars = trashedCalendars.filter((c) => c.id !== id);
          return { data: undefined, response: new Response(null, { status: 204 }) };
        }
        throw new Error(`Unexpected DELETE ${path}`);
      }),
      POST: jest.fn(async (path: string, opts?: { params?: { path?: { id?: string } } }) => {
        const id = opts?.params?.path?.id ?? '';
        if (path === '/api/v1/calendar/trash/calendars/{id}/restore') {
          restoredBundleIds.push(id);
          const match = trashedCalendars.find((c) => c.id === id);
          trashedCalendars = trashedCalendars.filter((c) => c.id !== id);
          return {
            data: {
              calendar: {
                ...WORK_CAL,
                id: `${id}_restored`,
                name: match?.name ?? 'Projects',
                slug: match?.slug ?? 'projects',
              },
              restored_events: match?.event_count ?? 0,
            },
            response: new Response(null, { status: 200 }),
          };
        }
        throw new Error(`Unexpected POST ${path}`);
      }),
    } as unknown as OutpostApiClient;

    resetCalendarViewPreferences();
    await renderCalendarUi(
      <>
        <CalendarScreen
          apiClient={apiClient}
          capabilities={[MOBILE_CAPABILITIES.CALENDAR_TRASH]}
          now={new Date('2026-12-09T10:30:00Z')}
          deviceTimeZone="UTC"
        />
        <ToastHost />
      </>,
      { width: 1024, height: 768, mode: 'light' },
    );

    // 1. Delete local Calendar from the drawer -> emits real Undo trash toast -> tapping Undo restores bundle and invalidates tasks.
    await screen.findByTestId('calendar-drawer-actions-cal_projects');
    await fireEvent.press(screen.getByTestId('calendar-drawer-actions-cal_projects'));
    await fireEvent.press(screen.getByTestId('calendar-drawer-delete-cal_projects'));
    await fireEvent.press(screen.getByTestId('calendar-drawer-form-submit'));

    await waitFor(() => {
      expect(deletedCalendarIds).toEqual(['cal_projects']);
    });
    const undoBtn = await screen.findByText('Undo');
    const tasksBeforeUndo = taskFetches;
    await fireEvent.press(undoBtn);
    await waitFor(() => {
      expect(restoredBundleIds).toContain('cal_projects');
      expect(taskFetches).toBeGreaterThan(tasksBeforeUndo);
    });

    // 2. Open Trash -> restore Archive bundle -> calls restore endpoint.
    await fireEvent.press(screen.getByTestId('calendar-drawer-trash'));
    await screen.findByTestId('calendar-trash-calendar-row-cal_old');
    const tasksBeforeRestore = taskFetches;
    await fireEvent.press(screen.getByTestId('calendar-trash-restore-calendar-cal_old'));
    await waitFor(() => {
      expect(restoredBundleIds).toContain('cal_old');
    });

    // 3. Permanently delete Temp Plan bundle via shared ConfirmSheet -> calls permanent delete endpoint.
    await screen.findByTestId('calendar-trash-calendar-row-cal_purge');
    await fireEvent.press(screen.getByTestId('calendar-trash-delete-calendar-cal_purge'));
    await fireEvent.press(screen.getByTestId('calendar-trash-delete-confirm-confirm'));
    await waitFor(() => {
      expect(permanentlyDeletedBundleIds).toEqual(['cal_purge']);
    });

    // Returning from Trash refetches the invalidated Tasks query.
    await fireEvent.press(screen.getByTestId('calendar-trash-back'));
    await waitFor(() => {
      expect(taskFetches).toBeGreaterThan(tasksBeforeRestore);
    });

    await act(async () => {
      resetToastStore();
    });
  });
});
