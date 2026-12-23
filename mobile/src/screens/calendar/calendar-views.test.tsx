import type { OutpostApiClient } from '@outpost/api-client';
import { QueryClient, QueryClientProvider, onlineManager } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import * as Haptics from 'expo-haptics';
import React from 'react';
import { Dimensions, SectionList, StyleSheet } from 'react-native';
import * as RNGH from 'react-native-gesture-handler';
import * as Reanimated from 'react-native-reanimated';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import type { CalendarResource } from '@/calendar-primitives';
import { AppShell } from '@/navigation';
import { openCacheDatabase } from '@/storage';
import { createNodeSqliteDriver } from '@/storage/node-sqlite-adapter';
import { TASK_CHECK_POP_SCALE, ToastHost, resetToastStore } from '@/surfaces';
import {
  ThemeProvider,
  getPaletteTokens,
  type ResolvedColorMode,
  type SurfaceStyle,
} from '@/theme';

import {
  AGENDA_SECTION_HEADER_HEIGHT,
  CalendarAgendaView,
} from './CalendarAgendaView';
import { CalendarMonthView } from './CalendarMonthView';
import { CalendarScreen } from './CalendarScreen';
import { jumpCalendarToDate, resetCalendarNavigationBus } from './calendar-nav-bus';
import { resetCalendarViewPreferences } from './calendar-queries';
import {
  projectScheduleItems,
  resolveDualTimeZoneContext,
  TASK_CHIP_FIXED_HEIGHT,
  type CalendarEventResource,
  type CalendarTaskResource,
} from './calendar-projection';

const WORK_CALENDAR: CalendarResource = {
  id: 'cal_work',
  name: 'Work',
  slug: 'work',
  color: '#3b82f6',
  order: 0,
  hidden: false,
  read_only: false,
  dav_exposed: true,
  etag: '"cal-1"',
};

function makeEvent(overrides: Partial<CalendarEventResource>): CalendarEventResource {
  return {
    id: 'evt_1',
    calendar_id: 'cal_work',
    summary: 'Design Sync',
    start: '2026-12-09T15:00:00Z',
    end: '2026-12-09T16:00:00Z',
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
    title: 'Ship release notes',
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

function mockViewport(width: number, height: number, fontScale = 1) {
  return jest.spyOn(Dimensions, 'get').mockReturnValue({
    width,
    height,
    scale: 2,
    fontScale,
  });
}

async function renderWithProviders(
  ui: React.ReactElement,
  options: {
    readonly width?: number;
    readonly height?: number;
    readonly fontScale?: number;
    readonly surface?: SurfaceStyle;
    readonly mode?: ResolvedColorMode;
    readonly queryClient?: QueryClient;
  } = {},
) {
  const width = options.width ?? 390;
  const height = options.height ?? 844;
  const fontScale = options.fontScale ?? 1;
  mockViewport(width, height, fontScale);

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
          <ToastHost />
        </ThemeProvider>
      </QueryClientProvider>
    </SafeAreaProvider>,
  );

  return { view, queryClient };
}

describe('CalendarAgendaView', () => {
  afterEach(() => {
    resetToastStore();
    jest.restoreAllMocks();
  });

  it('pins day headers, skips empty days except today, lists all-day/Birthdays/Tasks at top of day, shows dual time zones, and expands endlessly in both directions', async () => {
    const dualTz = resolveDualTimeZoneContext({
      deviceTimeZone: 'Asia/Tokyo',
      settingsTimeZone: 'America/New_York',
      at: new Date('2026-12-09T01:00:00Z'),
    });

    const items = projectScheduleItems({
      events: [
        makeEvent({
          id: 'evt_timed',
          summary: 'Client Demo',
          start: '2026-12-11T01:00:00Z',
          end: '2026-12-11T02:00:00Z',
        }),
        makeEvent({
          id: 'evt_allday',
          summary: 'Studio Offsite',
          start: '2026-12-11',
          end: '2026-12-12',
        }),
      ],
      calendars: [WORK_CALENDAR],
      birthdays: [{ contact_id: 'cnt_maya', summary: "Maya Lin's birthday", date: '2026-12-11' }],
      tasks: [
        makeTask({
          id: 'tsk_overdue',
          ref: 'T-01',
          title: 'Overdue invoice',
          due_date: '2026-12-08',
        }),
        makeTask({
          id: 'tsk_done',
          ref: 'T-02',
          title: 'Done today check',
          due_date: '2026-12-11',
          completed_at: '2026-12-09T02:00:00Z',
        }),
      ],
      today: '2026-12-09',
      displayTimeZone: dualTz.deviceZone,
      showBirthdays: true,
      showTasks: true,
    });

    const onExpandPast = jest.fn();
    const onExpandFuture = jest.fn();

    await renderWithProviders(
      <CalendarAgendaView
        items={items}
        today="2026-12-09"
        anchorDate="2026-12-09"
        windowStart="2026-12-07"
        windowEnd="2026-12-13"
        dualTimeZone={dualTz}
        dateTimePrefs={{ timeFormat: '12h', weekStart: 'sunday', dateFormat: 'mdy', locale: 'en-US' }}
        onExpandPast={onExpandPast}
        onExpandFuture={onExpandFuture}
      />,
      { width: 390, height: 844, mode: 'light' },
    );

    // Virtualized SectionList uses deterministic getItemLayout and disables glitchy sticky headers
    // while keeping removeClippedSubviews={false} and smooth bouncy scrolling
    const list = screen.getByTestId('calendar-agenda-view');
    expect(list.props.stickyHeaderIndices ?? []).toEqual([]);
    expect(typeof list.props.getItemLayout).toBe('function');
    expect(list.props.removeClippedSubviews).toBe(false);
    expect(list.props.bounces).toBe(true);
    const firstHeaderLayout = list.props.getItemLayout([], 0);
    expect(firstHeaderLayout.length).toBe(AGENDA_SECTION_HEADER_HEIGHT);

    // Empty days (2026-12-07, 2026-12-10, 2026-12-12, 2026-12-13) are skipped; today (2026-12-09) is preserved
    expect(screen.getByTestId('calendar-agenda-header-2026-12-08')).toBeTruthy();
    expect(screen.getByTestId('calendar-agenda-header-2026-12-09')).toBeTruthy();
    expect(screen.getByTestId('calendar-agenda-empty-today-2026-12-09')).toBeTruthy();
    expect(screen.queryByTestId('calendar-agenda-header-2026-12-10')).toBeNull();
    expect(screen.getByTestId('calendar-agenda-header-2026-12-11')).toBeTruthy();

    // Overdue task renders in red (statusErr) on its due day with exact fixed chip height
    const lightColors = getPaletteTokens('graphite', 'light').colors;
    const overdueChip = screen.getByTestId('calendar-agenda-task-chip-T-01');
    const overdueChipStyle = StyleSheet.flatten(overdueChip.props.style);
    expect(overdueChipStyle.height).toBe(TASK_CHIP_FIXED_HEIGHT);
    const overdueTitle = screen.getByText('Overdue invoice');
    expect(StyleSheet.flatten(overdueTitle.props.style).color).toBe(lightColors.statusErr);

    // Completed-today task renders crossed out
    const doneTitle = screen.getByText('Done today check');
    expect(StyleSheet.flatten(doneTitle.props.style).textDecorationLine).toBe('line-through');

    // Dual time zone secondary line appears on timed event row
    expect(screen.getByTestId('calendar-agenda-secondary-time-evt_timed')).toBeTruthy();

    // Endless navigation in both directions: Load earlier + onEndReached future expansion
    await fireEvent.press(screen.getByTestId('calendar-agenda-load-earlier'));
    expect(onExpandPast).toHaveBeenCalledTimes(1);

    await fireEvent(list, 'endReached');
    expect(onExpandFuture).toHaveBeenCalledTimes(1);
  });

  it('throttles visible-date callbacks during fast scrolling so same-month day crossings never churn ShellHeader', async () => {
    const dualTz = resolveDualTimeZoneContext({
      deviceTimeZone: 'UTC',
      settingsTimeZone: 'UTC',
      at: new Date('2026-12-09T12:00:00Z'),
    });

    const items = projectScheduleItems({
      events: [
        makeEvent({ id: 'e_d1', summary: 'Dec 9 Event', start: '2026-12-09T10:00:00Z', end: '2026-12-09T11:00:00Z' }),
        makeEvent({ id: 'e_d2', summary: 'Dec 15 Event', start: '2026-12-15T10:00:00Z', end: '2026-12-15T11:00:00Z' }),
        makeEvent({ id: 'e_d3', summary: 'Dec 22 Event', start: '2026-12-22T10:00:00Z', end: '2026-12-22T11:00:00Z' }),
        makeEvent({ id: 'e_j1', summary: 'Jan 5 Event', start: '2027-01-05T10:00:00Z', end: '2027-01-05T11:00:00Z' }),
      ],
      calendars: [WORK_CALENDAR],
      birthdays: [],
      tasks: [],
      today: '2026-12-09',
      displayTimeZone: 'UTC',
      showBirthdays: true,
      showTasks: true,
    });

    const onVisibleDateChange = jest.fn();

    await renderWithProviders(
      <CalendarAgendaView
        items={items}
        today="2026-12-09"
        anchorDate="2026-12-09"
        windowStart="2026-12-01"
        windowEnd="2027-01-31"
        dualTimeZone={dualTz}
        dateTimePrefs={{ timeFormat: '12h', weekStart: 'sunday', dateFormat: 'mdy', locale: 'en-US' }}
        onExpandPast={jest.fn()}
        onExpandFuture={jest.fn()}
        onVisibleDateChange={onVisibleDateChange}
      />,
      { width: 390, height: 844, mode: 'light' },
    );

    const list = screen.getByTestId('calendar-agenda-view');
    await fireEvent(list, 'scrollBeginDrag');

    // Sections are: [0] Dec 9 (3 slots: 0..2), [1] Dec 15 (3 slots: 3..5), [2] Dec 22 (3 slots: 6..8), [3] Jan 5 (3 slots: 9..11)
    // Rapid same-month crossings during drag must emit ZERO updates
    await act(async () => {
      list.props.onViewableItemsChanged?.({
        viewableItems: [{ index: 4, isViewable: true, key: '1:row', item: { key: 'row_dec_15' } }],
        changed: [],
      });
      list.props.onViewableItemsChanged?.({
        viewableItems: [{ index: 7, isViewable: true, key: '2:row', item: { key: 'row_dec_22' } }],
        changed: [],
      });
    });
    expect(onVisibleDateChange).not.toHaveBeenCalled();

    // Crossing into January during fast momentum scroll then settling flushes the new month once
    await act(async () => {
      list.props.onViewableItemsChanged?.({
        viewableItems: [{ index: 10, isViewable: true, key: '3:row', item: { key: 'row_jan_05' } }],
        changed: [],
      });
    });
    await fireEvent(list, 'momentumScrollEnd');
    expect(onVisibleDateChange).toHaveBeenCalledTimes(1);
    expect(onVisibleDateChange).toHaveBeenLastCalledWith('2027-01-05');
  });
});

describe('CalendarMonthView', () => {
  afterEach(() => {
    resetToastStore();
    jest.restoreAllMocks();
  });

  it('shows clipped titles and +N more at normal text scale, opens day bottom sheet in full on tap, and jumps to Day view', async () => {
    const dualTz = resolveDualTimeZoneContext({
      deviceTimeZone: 'UTC',
      settingsTimeZone: 'UTC',
      at: new Date('2026-12-09T12:00:00Z'),
    });

    const items = projectScheduleItems({
      events: [
        makeEvent({ id: 'e1', summary: 'Standup Meeting', start: '2026-12-09T09:00:00Z', end: '2026-12-09T09:30:00Z' }),
        makeEvent({ id: 'e2', summary: 'Product Review', start: '2026-12-09T11:00:00Z', end: '2026-12-09T12:00:00Z' }),
        makeEvent({ id: 'e3', summary: 'Architecture Sync', start: '2026-12-09T14:00:00Z', end: '2026-12-09T15:00:00Z' }),
        makeEvent({ id: 'e4', summary: 'Customer Call', start: '2026-12-09T16:00:00Z', end: '2026-12-09T17:00:00Z' }),
      ],
      calendars: [WORK_CALENDAR],
      birthdays: [],
      tasks: [
        makeTask({
          id: 'tsk_month_chip',
          ref: 'T-55',
          title: 'Month chip task',
          due_date: '2026-12-10',
        }),
      ],
      today: '2026-12-09',
      displayTimeZone: 'UTC',
      showBirthdays: true,
      showTasks: true,
    });

    const onOpenDay = jest.fn();

    await renderWithProviders(
      <CalendarMonthView
        anchorDate="2026-12-09"
        today="2026-12-09"
        weekStart="sunday"
        items={items}
        dualTimeZone={dualTz}
        dateTimePrefs={{ timeFormat: '12h', weekStart: 'sunday', dateFormat: 'mdy', locale: 'en-US' }}
        onOpenDay={onOpenDay}
      />,
      { width: 390, height: 844, fontScale: 1.0, mode: 'light' },
    );

    // Month Task chip enforces exact fixed chip height
    const monthTaskChip = screen.getByTestId('calendar-month-task-chip-T-55');
    expect(StyleSheet.flatten(monthTaskChip.props.style).height).toBe(TASK_CHIP_FIXED_HEIGHT);

    // Clipped event titles + "+2 more" on Dec 9 (4 events, maxSlots=3 -> 2 visible + "+2 more")
    expect(screen.getByText('Standup Meeting')).toBeTruthy();
    expect(screen.getByText('Product Review')).toBeTruthy();
    expect(screen.getByTestId('calendar-month-more-2026-12-09')).toBeTruthy();
    expect(screen.getByText('+2 more')).toBeTruthy();
    expect(screen.queryByTestId('calendar-month-bars-2026-12-09')).toBeNull();

    // Tapping Dec 9 slides up day bottom sheet listing all 4 events in full
    await fireEvent.press(screen.getByTestId('calendar-month-cell-2026-12-09'));
    expect(screen.getByTestId('calendar-month-day-sheet')).toBeTruthy();
    expect(screen.getByText('Architecture Sync')).toBeTruthy();
    expect(screen.getByText('Customer Call')).toBeTruthy();
    // "Open in Day" button is removed in #1148; swipe up on grip jumps to Day view instead
    expect(screen.queryByTestId('calendar-month-sheet-open-day')).toBeNull();

    // Swiping down dismisses the sheet without jumping to Day
    const panDown = (
      RNGH as unknown as {
        __getMockGestureByTestId: (id: string) => {
          handlers: Record<string, (...args: unknown[]) => unknown>;
        } | undefined;
      }
    ).__getMockGestureByTestId('calendar-month-day-sheet-host-pan');
    expect(panDown).toBeDefined();
    await act(async () => {
      panDown?.handlers.onBegin?.({ translationY: 0, velocityY: 0 });
      panDown?.handlers.onStart?.({ translationY: 0, velocityY: 0 });
      panDown?.handlers.onUpdate?.({ translationY: 180, velocityY: 0 });
      panDown?.handlers.onEnd?.({ translationY: 180, velocityY: 0 }, true);
      panDown?.handlers.onFinalize?.({ translationY: 180, velocityY: 0 }, true);
    });
    expect(screen.queryByTestId('calendar-month-day-sheet')).toBeNull();
    expect(onOpenDay).not.toHaveBeenCalled();

    // Re-open Dec 9 and swipe UP on the grip to jump to Day view on 2026-12-09
    await fireEvent.press(screen.getByTestId('calendar-month-cell-2026-12-09'));
    expect(screen.getByTestId('calendar-month-day-sheet')).toBeTruthy();
    const panUp = (
      RNGH as unknown as {
        __getMockGestureByTestId: (id: string) => {
          handlers: Record<string, (...args: unknown[]) => unknown>;
        } | undefined;
      }
    ).__getMockGestureByTestId('calendar-month-day-sheet-host-pan');
    await act(async () => {
      panUp?.handlers.onBegin?.({ translationY: 0, velocityY: 0 });
      panUp?.handlers.onStart?.({ translationY: 0, velocityY: 0 });
      panUp?.handlers.onUpdate?.({ translationY: -120, velocityY: -200 });
      panUp?.handlers.onEnd?.({ translationY: -120, velocityY: -200 }, true);
      panUp?.handlers.onFinalize?.({ translationY: -120, velocityY: -200 }, true);
    });
    expect(onOpenDay).toHaveBeenCalledWith('2026-12-09');
    expect(screen.queryByTestId('calendar-month-day-sheet')).toBeNull();
  });

  it('falls back to colored bars at the largest accessibility text sizes (fontScale >= 1.5)', async () => {
    const dualTz = resolveDualTimeZoneContext({
      deviceTimeZone: 'UTC',
      settingsTimeZone: 'UTC',
      at: new Date('2026-12-09T12:00:00Z'),
    });

    const items = projectScheduleItems({
      events: [
        makeEvent({ id: 'e1', summary: 'Standup Meeting', start: '2026-12-09T09:00:00Z', end: '2026-12-09T09:30:00Z' }),
        makeEvent({ id: 'e2', summary: 'Product Review', start: '2026-12-09T11:00:00Z', end: '2026-12-09T12:00:00Z' }),
        makeEvent({ id: 'e3', summary: 'Architecture Sync', start: '2026-12-09T14:00:00Z', end: '2026-12-09T15:00:00Z' }),
        makeEvent({ id: 'e4', summary: 'Customer Call', start: '2026-12-09T16:00:00Z', end: '2026-12-09T17:00:00Z' }),
      ],
      calendars: [WORK_CALENDAR],
      birthdays: [],
      tasks: [],
      today: '2026-12-09',
      displayTimeZone: 'UTC',
      showBirthdays: true,
      showTasks: true,
    });

    await renderWithProviders(
      <CalendarMonthView
        anchorDate="2026-12-09"
        today="2026-12-09"
        weekStart="monday"
        items={items}
        dualTimeZone={dualTz}
        dateTimePrefs={{ timeFormat: '12h', weekStart: 'monday', dateFormat: 'mdy', locale: 'en-US' }}
        onOpenDay={jest.fn()}
      />,
      { width: 390, height: 844, fontScale: 1.75, mode: 'dark' },
    );

    // At fontScale 1.75: colored bars replace clipped titles in the grid cells
    expect(screen.getByTestId('calendar-month-bars-2026-12-09')).toBeTruthy();
    expect(screen.queryByText('Standup Meeting')).toBeNull();
    expect(screen.getByTestId('calendar-month-more-2026-12-09')).toBeTruthy();
  });

  it('clips Month event titles without ellipsis and draws a 1 px border on all-day events only', async () => {
    const dualTz = resolveDualTimeZoneContext({
      deviceTimeZone: 'UTC',
      settingsTimeZone: 'UTC',
      at: new Date('2026-12-09T12:00:00Z'),
    });

    const items = projectScheduleItems({
      events: [
        makeEvent({
          id: 'evt_allday_chip',
          summary: 'Company All Hands Retreat',
          start: '2026-12-09',
          end: '2026-12-10',
        }),
        makeEvent({
          id: 'evt_timed_chip',
          summary: 'Quarterly Planning Review',
          start: '2026-12-09T14:00:00Z',
          end: '2026-12-09T15:00:00Z',
        }),
      ],
      calendars: [WORK_CALENDAR],
      birthdays: [],
      tasks: [],
      today: '2026-12-09',
      displayTimeZone: 'UTC',
      showBirthdays: true,
      showTasks: true,
    });

    await renderWithProviders(
      <CalendarMonthView
        anchorDate="2026-12-09"
        today="2026-12-09"
        weekStart="sunday"
        items={items}
        dualTimeZone={dualTz}
        dateTimePrefs={{ timeFormat: '12h', weekStart: 'sunday', dateFormat: 'mdy', locale: 'en-US' }}
        onOpenDay={jest.fn()}
      />,
      { width: 390, height: 844, fontScale: 1.0, mode: 'light' },
    );

    const allDayText = screen.getByText('Company All Hands Retreat');
    const timedText = screen.getByText('Quarterly Planning Review');
    expect(allDayText.props.ellipsizeMode).toBe('clip');
    expect(timedText.props.ellipsizeMode).toBe('clip');

    const allDayChipStyle = StyleSheet.flatten(
      screen.getByTestId('calendar-month-event-chip-evt_allday_chip').props.style,
    );
    const timedChipStyle = StyleSheet.flatten(
      screen.getByTestId('calendar-month-event-chip-evt_timed_chip').props.style,
    );

    expect(allDayChipStyle.borderWidth).toBe(1);
    expect(allDayChipStyle.borderColor).toBe(WORK_CALENDAR.color);
    expect(timedChipStyle.borderWidth ?? 0).toBe(0);
  });

  it('renders continuous multi-day spanning bars per week row with clean continuation edges, reserved spacers, and +N overflow on phone and tablet', async () => {
    const dualTz = resolveDualTimeZoneContext({
      deviceTimeZone: 'UTC',
      settingsTimeZone: 'UTC',
      at: new Date('2026-12-09T12:00:00Z'),
    });

    const items = projectScheduleItems({
      events: [
        // Spans Thu Dec 10..Tue Dec 15 (crosses Sunday Dec 13 week seam)
        makeEvent({
          id: 'evt_retreat',
          summary: 'Winter Offsite',
          start: '2026-12-10',
          end: '2026-12-16',
        }),
        // Three single-day events on Dec 10 (Thu) -> with 1 spanning lane:
        // Phone (3 slots): 1 spanning bar + 1 single-day + "+2 more"
        // Tablet (4 slots): 1 spanning bar + 3 single-day, no overflow
        makeEvent({ id: 's1', summary: 'Standup', start: '2026-12-10T09:00:00Z', end: '2026-12-10T09:30:00Z' }),
        makeEvent({ id: 's2', summary: 'Design Crit', start: '2026-12-10T11:00:00Z', end: '2026-12-10T12:00:00Z' }),
        makeEvent({ id: 's3', summary: 'Wrap Up', start: '2026-12-10T16:00:00Z', end: '2026-12-10T17:00:00Z' }),
      ],
      calendars: [WORK_CALENDAR],
      birthdays: [],
      tasks: [],
      today: '2026-12-09',
      displayTimeZone: 'UTC',
      showBirthdays: true,
      showTasks: true,
    });

    const onSelectEvent = jest.fn();

    // Phone (390 x 844 -> 3 slots)
    const { view: phoneView } = await renderWithProviders(
      <CalendarMonthView
        anchorDate="2026-12-09"
        today="2026-12-09"
        weekStart="sunday"
        items={items}
        dualTimeZone={dualTz}
        dateTimePrefs={{ timeFormat: '12h', weekStart: 'sunday', dateFormat: 'mdy', locale: 'en-US' }}
        onOpenDay={jest.fn()}
        onSelectEvent={onSelectEvent}
      />,
      { width: 390, height: 844, fontScale: 1.0, mode: 'light' },
    );

    // Multi-day event renders as 2 continuous week-row bars (one per week), NOT per-day chips
    expect(screen.queryByTestId('calendar-month-event-chip-evt_retreat')).toBeNull();
    const week1Bar = screen.getByTestId('calendar-month-span-evt_retreat-2026-12-06');
    const week2Bar = screen.getByTestId('calendar-month-span-evt_retreat-2026-12-13');
    expect(week1Bar).toBeTruthy();
    expect(week2Bar).toBeTruthy();

    // Clean continuation edges across the week boundary
    const week1Style = StyleSheet.flatten(week1Bar.props.style);
    const week2Style = StyleSheet.flatten(week2Bar.props.style);
    expect(week1Style.borderLeftWidth).toBe(1);
    expect(week1Style.borderRightWidth).toBe(0);
    expect(week1Style.borderTopRightRadius).toBe(0);
    expect(week1Style.borderBottomRightRadius).toBe(0);
    expect(week2Style.borderLeftWidth).toBe(0);
    expect(week2Style.borderRightWidth).toBe(1);
    expect(week2Style.borderTopLeftRadius).toBe(0);
    expect(week2Style.borderBottomLeftRadius).toBe(0);

    // Dec 10 reserves 1 lane spacer, renders 1 single-day chip + "+2 more" on phone
    expect(screen.getByTestId('calendar-month-span-spacer-2026-12-10')).toBeTruthy();
    expect(screen.getByTestId('calendar-month-event-chip-s1')).toBeTruthy();
    expect(screen.queryByTestId('calendar-month-event-chip-s2')).toBeNull();
    expect(screen.getByTestId('calendar-month-more-2026-12-10')).toBeTruthy();
    expect(screen.getByText('+2 more')).toBeTruthy();

    // Tapping a spanning bar selects the event directly
    await fireEvent.press(week1Bar);
    expect(onSelectEvent).toHaveBeenCalledTimes(1);
    expect(onSelectEvent.mock.calls[0]?.[0]?.event.id).toBe('evt_retreat');

    await act(async () => {
      phoneView.unmount();
    });

    // Tablet (1024 x 768 -> 4 slots): 1 spanning bar + all 3 single-day chips fit with zero overflow
    await renderWithProviders(
      <CalendarMonthView
        anchorDate="2026-12-09"
        today="2026-12-09"
        weekStart="sunday"
        items={items}
        dualTimeZone={dualTz}
        dateTimePrefs={{ timeFormat: '12h', weekStart: 'sunday', dateFormat: 'mdy', locale: 'en-US' }}
        onOpenDay={jest.fn()}
        onSelectEvent={onSelectEvent}
      />,
      { width: 1024, height: 768, fontScale: 1.0, mode: 'light' },
    );

    expect(screen.getByTestId('calendar-month-span-evt_retreat-2026-12-06')).toBeTruthy();
    expect(screen.getByTestId('calendar-month-event-chip-s1')).toBeTruthy();
    expect(screen.getByTestId('calendar-month-event-chip-s2')).toBeTruthy();
    expect(screen.getByTestId('calendar-month-event-chip-s3')).toBeTruthy();
    expect(screen.queryByTestId('calendar-month-more-2026-12-10')).toBeNull();
  });
});

function createMockCalendarApiClient(options: {
  readonly calendars?: readonly CalendarResource[];
  readonly events?: readonly CalendarEventResource[];
  readonly birthdays?: readonly { readonly contact_id: string; readonly summary: string; readonly date: string }[];
  readonly tasks?: readonly CalendarTaskResource[];
  readonly preferences?: Record<string, unknown>;
} = {}): OutpostApiClient {
  const calendars = options.calendars ?? [WORK_CALENDAR];
  const events = options.events ?? [
    makeEvent({
      id: 'evt_today',
      summary: 'Sprint Planning',
      start: '2026-12-09T15:00:00Z',
      end: '2026-12-09T16:00:00Z',
    }),
  ];
  const birthdays = options.birthdays ?? [
    { contact_id: 'cnt_maya', summary: "Maya Lin's birthday", date: '2026-12-09' },
  ];
  const tasks = options.tasks ?? [
    makeTask({
      id: 'tsk_due',
      ref: 'T-09',
      title: 'Publish changelog',
      due_date: '2026-12-09',
    }),
  ];
  const preferences = {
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
  };

  return {
    GET: jest.fn(async (path: string) => {
      if (path === '/api/v1/calendars') {
        return {
          data: { items: calendars, next_cursor: null },
          response: new Response(null, { status: 200 }),
        };
      }
      if (path === '/api/v1/me/preferences') {
        return {
          data: preferences,
          response: new Response(null, { status: 200 }),
        };
      }
      if (path === '/api/v1/calendar/occurrences') {
        return {
          data: { items: events, incomplete: false, next_cursor: null },
          response: new Response(null, { status: 200 }),
        };
      }
      if (path === '/api/v1/calendar/birthdays') {
        return {
          data: { items: birthdays, next_cursor: null },
          response: new Response(null, { status: 200 }),
        };
      }
      if (path === '/api/v1/tasks') {
        return {
          data: { items: tasks, has_more: false, next_cursor: null },
          response: new Response(null, { status: 200 }),
        };
      }
      throw new Error(`Unexpected GET ${path}`);
    }),
    POST: jest.fn(async (path: string) => {
      if (path === '/api/v1/tasks/{id}/complete') {
        return {
          data: { task: tasks[0] ?? makeTask({ id: 'tsk_due', ref: 'T-09' }) },
          response: new Response(null, { status: 200 }),
        };
      }
      if (path === '/api/v1/tasks/{id}/uncomplete') {
        return {
          data: tasks[0] ?? makeTask({ id: 'tsk_due', ref: 'T-09' }),
          response: new Response(null, { status: 200 }),
        };
      }
      throw new Error(`Unexpected POST ${path}`);
    }),
  } as unknown as OutpostApiClient;
}

describe('CalendarScreen', () => {
  afterEach(async () => {
    await cleanup();
    jest.restoreAllMocks();
    resetCalendarNavigationBus();
    resetCalendarViewPreferences();
  });

  it('renders unified Workspace Header chrome, always-visible text tabs without 3-Day, handles Today jump, sideways swipe through time, and Mini Calendar nav bus', async () => {
    const apiClient = createMockCalendarApiClient({
      preferences: { calendar_timezone: 'America/New_York' },
    });
    const onPressNew = jest.fn();

    await renderWithProviders(
      <AppShell activeRoute="calendar" onNavigate={jest.fn()}>
        <CalendarScreen
          apiClient={apiClient}
          now={new Date('2026-12-09T12:00:00Z')}
          deviceTimeZone="Asia/Tokyo"
          onPressNewEvent={onPressNew}
        />
      </AppShell>,
      { width: 390, height: 844, mode: 'light' },
    );

    // Unified Workspace Header chrome: watchtower mark, inline title-caret App Drawer trigger, shared + New accent pill; NO header Today button
    expect(screen.getByTestId('header-outpost-mark')).toBeTruthy();
    expect(screen.getByTestId('calendar-drawer-toggle')).toBeTruthy();
    expect(screen.getByTestId('calendar-new-event-button')).toBeTruthy();
    expect(screen.queryByTestId('calendar-today-button')).toBeNull();

    // Dual timezone header names both zones when traveling
    const tzBanner = await screen.findByTestId('calendar-dual-timezone-banner');
    expect(tzBanner).toBeTruthy();

    // Always-visible phone text tabs: Agenda (first-run default), Day, Week, Month — NO 3-Day tab!
    expect(screen.getByTestId('calendar-view-tab-agenda').props.accessibilityState?.selected).toBe(true);
    expect(screen.getByTestId('calendar-view-tab-day')).toBeTruthy();
    expect(screen.getByTestId('calendar-view-tab-week')).toBeTruthy();
    expect(screen.getByTestId('calendar-view-tab-month')).toBeTruthy();
    expect(screen.queryByTestId('calendar-view-tab-3day')).toBeNull();
    expect(screen.queryByText(/3-Day|3 days/i)).toBeNull();

    // Live data renders in Agenda (event, birthday, task)
    expect(await screen.findByText('Sprint Planning')).toBeTruthy();
    expect(screen.getByText("Maya Lin's birthday")).toBeTruthy();
    expect(screen.getByText('Publish changelog')).toBeTruthy();

    // Tapping + New invokes handler
    await fireEvent.press(screen.getByTestId('calendar-new-event-button'));
    expect(onPressNew).toHaveBeenCalledTimes(1);

    // Tapping inline title-caret opens App Drawer listing calendars and "From apps"
    await fireEvent.press(screen.getByTestId('calendar-drawer-toggle'));
    expect(screen.getByTestId('calendar-app-drawer-overlay')).toBeTruthy();
    expect(screen.getByText('From apps')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('calendar-app-drawer-backdrop'));

    // Switch to Month view and swipe sideways left to advance to January 2027, then tap Today to return to December 2026
    await fireEvent.press(screen.getByTestId('calendar-view-tab-month'));
    expect(screen.getByTestId('calendar-month-view')).toBeTruthy();
    expect(screen.getByText('December 2026')).toBeTruthy();

    // Sideways swipe left through time (advances Month -> January 2027)
    const viewport = screen.getByTestId('calendar-swipe-viewport');
    await act(async () => {
      viewport.props.onResponderGrant?.({
        nativeEvent: { pageX: 280, pageY: 300, locationX: 280, locationY: 300, timestamp: 1, touches: [], changedTouches: [] },
      });
      viewport.props.onResponderMove?.({
        nativeEvent: { pageX: 160, pageY: 304, locationX: 160, locationY: 304, timestamp: 20, touches: [], changedTouches: [] },
      });
      viewport.props.onResponderRelease?.({
        nativeEvent: { pageX: 140, pageY: 305, locationX: 140, locationY: 305, timestamp: 40, touches: [], changedTouches: [] },
      });
    });
    expect(await screen.findByText('January 2027')).toBeTruthy();

    // Re-tapping Calendar nav tab jumps back to December 2026
    await fireEvent.press(screen.getByTestId('nav-tab-calendar'));
    expect(await screen.findByText('December 2026')).toBeTruthy();

    // Workbench Mini Calendar jump via calendar-nav-bus jumps directly to target date & Day view
    await act(async () => {
      jumpCalendarToDate('2027-02-14', { view: 'day' });
    });
    expect(await screen.findByTestId('calendar-day-view')).toBeTruthy();
    expect(screen.getByTestId('calendar-view-tab-day').props.accessibilityState?.selected).toBe(true);
  });

  it.each<{
    readonly label: string;
    readonly width: number;
    readonly height: number;
    readonly surface: SurfaceStyle;
    readonly mode: ResolvedColorMode;
    readonly expectedSurfaceMargin: number;
    readonly expectedSurfaceRadius: number;
    readonly expectedRowRadius: number;
    readonly expectedRowPaddingH: number;
    readonly expectedRowCardBorderWidth: number | undefined;
  }>([
    {
      label: 'tablet flat light',
      width: 1024,
      height: 768,
      surface: 'flat',
      mode: 'light',
      expectedSurfaceMargin: 0,
      expectedSurfaceRadius: 0,
      expectedRowRadius: 0,
      expectedRowPaddingH: 16,
      expectedRowCardBorderWidth: undefined,
    },
    {
      label: 'tablet flat dark',
      width: 1024,
      height: 768,
      surface: 'flat',
      mode: 'dark',
      expectedSurfaceMargin: 0,
      expectedSurfaceRadius: 0,
      expectedRowRadius: 0,
      expectedRowPaddingH: 16,
      expectedRowCardBorderWidth: undefined,
    },
    {
      label: 'phone upright inset light -> Phone look',
      width: 390,
      height: 844,
      surface: 'inset',
      mode: 'light',
      expectedSurfaceMargin: 0,
      expectedSurfaceRadius: 0,
      expectedRowRadius: 0,
      expectedRowPaddingH: 12,
      expectedRowCardBorderWidth: undefined,
    },
    {
      label: 'phone sideways inset dark (shortSide < 600pt) -> Phone look',
      width: 844,
      height: 390,
      surface: 'inset',
      mode: 'dark',
      expectedSurfaceMargin: 0,
      expectedSurfaceRadius: 0,
      expectedRowRadius: 0,
      expectedRowPaddingH: 12,
      expectedRowCardBorderWidth: undefined,
    },
  ])(
    'renders concrete visual geometry for $label',
    async ({
      width,
      height,
      surface,
      mode,
      expectedSurfaceMargin,
      expectedSurfaceRadius,
      expectedRowRadius,
      expectedRowPaddingH,
      expectedRowCardBorderWidth,
    }) => {
      const apiClient = createMockCalendarApiClient();
      const expectedColors = getPaletteTokens('graphite', mode).colors;

      await renderWithProviders(
        <CalendarScreen
          apiClient={apiClient}
          now={new Date('2026-12-09T12:00:00Z')}
          deviceTimeZone="UTC"
          initialView="agenda"
        />,
        { width, height, surface, mode },
      );

      await waitFor(() => {
        expect(screen.getByTestId('calendar-agenda-event-evt_today')).toBeTruthy();
      });

      const workSurfaceStyle = StyleSheet.flatten(
        screen.getByTestId('calendar-work-surface').props.style,
      );
      expect(workSurfaceStyle.margin).toBe(expectedSurfaceMargin);
      expect(workSurfaceStyle.borderRadius).toBe(expectedSurfaceRadius);
      expect(workSurfaceStyle.backgroundColor).toBe(expectedColors.bgCanvas);

      const eventRowStyle = StyleSheet.flatten(
        screen.getByTestId('calendar-agenda-event-evt_today').props.style,
      );
      expect(eventRowStyle.borderRadius).toBe(expectedRowRadius);
      expect(eventRowStyle.paddingHorizontal).toBe(expectedRowPaddingH);
      expect(eventRowStyle.borderWidth).toBe(expectedRowCardBorderWidth);
      expect(eventRowStyle.backgroundColor).toBe(
        expectedRowCardBorderWidth === 1
          ? expectedColors.bgElevated
          : expectedColors.bgCanvas,
      );
    },
  );

  it('defaults tablets to Week with Work week tab (no 3-Day), toggles drawer visibility, and jumps from Month day sheet into Day view', async () => {
    const apiClient = createMockCalendarApiClient();

    await renderWithProviders(
      <CalendarScreen
        apiClient={apiClient}
        now={new Date('2026-12-09T12:00:00Z')}
        deviceTimeZone="UTC"
      />,
      { width: 1024, height: 768, surface: 'hybrid', mode: 'light' },
    );

    // Tablet default is Week and exposes Day, Work week, Week, Month, Agenda (NO 3-Day)
    expect(screen.getByTestId('calendar-view-tab-week').props.accessibilityState?.selected).toBe(true);
    expect(screen.getByTestId('calendar-view-tab-work-week')).toBeTruthy();
    expect(screen.queryByTestId('calendar-view-tab-3day')).toBeNull();

    // Persistent App Drawer on >= 1024pt shows Work calendar; toggling hides Sprint Planning
    expect(await screen.findByText('Sprint Planning')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('calendar-drawer-cal-cal_work'));
    expect(screen.queryByText('Sprint Planning')).toBeNull();
    await fireEvent.press(screen.getByTestId('calendar-drawer-cal-cal_work'));
    expect(await screen.findByText('Sprint Planning')).toBeTruthy();

    // Switch to Month -> tap Dec 9 -> swipe up on grip -> jumps straight to Day view
    await fireEvent.press(screen.getByTestId('calendar-view-tab-month'));
    await fireEvent.press(screen.getByTestId('calendar-month-cell-2026-12-09'));
    expect(screen.getByTestId('calendar-month-day-sheet')).toBeTruthy();
    expect(screen.queryByTestId('calendar-month-sheet-open-day')).toBeNull();
    const tabletMonthPan = (
      RNGH as unknown as {
        __getMockGestureByTestId: (id: string) => {
          handlers: Record<string, (...args: unknown[]) => unknown>;
        } | undefined;
      }
    ).__getMockGestureByTestId('calendar-month-day-sheet-host-pan');
    await act(async () => {
      tabletMonthPan?.handlers.onBegin?.({ translationY: 0, velocityY: 0 });
      tabletMonthPan?.handlers.onStart?.({ translationY: 0, velocityY: 0 });
      tabletMonthPan?.handlers.onUpdate?.({ translationY: -120, velocityY: -200 });
      tabletMonthPan?.handlers.onEnd?.({ translationY: -120, velocityY: -200 }, true);
      tabletMonthPan?.handlers.onFinalize?.({ translationY: -120, velocityY: -200 }, true);
    });

    expect(screen.getByTestId('calendar-day-view')).toBeTruthy();
    expect(screen.getByTestId('calendar-view-tab-day').props.accessibilityState?.selected).toBe(true);
  });

  it('ignores rightward swipes starting in the 20pt AppDrawer edge zone and rewinds period on interior rightward swipe', async () => {
    const apiClient = createMockCalendarApiClient();

    await renderWithProviders(
      <CalendarScreen
        apiClient={apiClient}
        now={new Date('2026-12-09T12:00:00Z')}
        deviceTimeZone="UTC"
        initialView="month"
      />,
      { width: 390, height: 844, mode: 'light' },
    );

    expect(screen.getByText('December 2026')).toBeTruthy();
    const viewport = screen.getByTestId('calendar-swipe-viewport');

    // Right swipe starting inside the 20pt left bezel is ignored (reserved for AppDrawer)
    await act(async () => {
      viewport.props.onResponderGrant?.({
        nativeEvent: { pageX: 8, pageY: 300, locationX: 8, locationY: 300, timestamp: 1, touches: [], changedTouches: [] },
      });
      viewport.props.onResponderRelease?.({
        nativeEvent: { pageX: 160, pageY: 302, locationX: 160, locationY: 302, timestamp: 40, touches: [], changedTouches: [] },
      });
    });
    expect(screen.getByText('December 2026')).toBeTruthy();

    // Right swipe starting in interior rewinds December 2026 -> November 2026
    await act(async () => {
      viewport.props.onResponderGrant?.({
        nativeEvent: { pageX: 80, pageY: 300, locationX: 80, locationY: 300, timestamp: 1, touches: [], changedTouches: [] },
      });
      viewport.props.onResponderRelease?.({
        nativeEvent: { pageX: 220, pageY: 304, locationX: 220, locationY: 304, timestamp: 40, touches: [], changedTouches: [] },
      });
    });
    expect(await screen.findByText('November 2026')).toBeTruthy();
  });

  it('anchors Agenda to today AFTER past+future data finishes loading and re-scrolls to today on Today press after user scroll', async () => {
    const scrollSpy = jest
      .spyOn(SectionList.prototype, 'scrollToLocation')
      .mockImplementation(() => undefined);

    let resolveOccurrences!: (value: unknown) => void;
    const deferredOccurrences = new Promise((resolve) => {
      resolveOccurrences = resolve;
    });

    const baseClient = createMockCalendarApiClient();
    const apiClient = {
      GET: jest.fn(async (path: string, opts?: unknown) => {
        if (path === '/api/v1/calendar/occurrences') {
          return deferredOccurrences;
        }
        return (baseClient.GET as jest.Mock)(path, opts);
      }),
      POST: baseClient.POST,
    } as unknown as OutpostApiClient;

    await renderWithProviders(
      <AppShell activeRoute="calendar" onNavigate={jest.fn()}>
        <CalendarScreen
          apiClient={apiClient}
          now={new Date('2026-12-09T12:00:00Z')}
          deviceTimeZone="UTC"
        />
      </AppShell>,
      { width: 390, height: 844, mode: 'light' },
    );

    // Before occurrences resolve, Agenda must NOT prematurely lock scroll at index 0
    expect(scrollSpy).not.toHaveBeenCalled();

    // Resolve with 2 past days (Dec 5, Dec 7) before Today (Dec 9) -> Today is sectionIndex 2
    await act(async () => {
      resolveOccurrences({
        data: {
          items: [
            makeEvent({ id: 'evt_past_1', summary: 'Past 1', start: '2026-12-05T10:00:00Z', end: '2026-12-05T11:00:00Z' }),
            makeEvent({ id: 'evt_past_2', summary: 'Past 2', start: '2026-12-07T10:00:00Z', end: '2026-12-07T11:00:00Z' }),
            makeEvent({ id: 'evt_today', summary: 'Sprint Planning', start: '2026-12-09T15:00:00Z', end: '2026-12-09T16:00:00Z' }),
          ],
          incomplete: false,
          next_cursor: null,
        },
        response: new Response(null, { status: 200 }),
      });
    });

    await waitFor(() => {
      expect(scrollSpy).toHaveBeenCalledWith(
        expect.objectContaining({ sectionIndex: 2, itemIndex: 0 }),
      );
    });

    // Simulate user scrolling away, opening an event card, then re-tapping Calendar nav tab ->
    // closes open event card AND fires a fresh animated scrollToLocation to sectionIndex 2
    const agendaList = screen.getByTestId('calendar-agenda-view');
    await fireEvent(agendaList, 'scrollBeginDrag');
    await fireEvent.press(screen.getByTestId('calendar-agenda-event-evt_today'));
    expect(screen.getByTestId('calendar-event-detail-modal')).toBeTruthy();

    scrollSpy.mockClear();
    await fireEvent.press(screen.getByTestId('nav-tab-calendar'));

    expect(screen.queryByTestId('calendar-event-detail-modal')).toBeNull();
    await waitFor(() => {
      expect(scrollSpy).toHaveBeenCalledWith(
        expect.objectContaining({ sectionIndex: 2, itemIndex: 0, animated: true }),
      );
    });
  });

  it('preserves rendered rows via keepPreviousData when expanding Agenda window and guards duplicate boundary fetches', async () => {
    let occurrenceCallCount = 0;
    let resolveExpanded!: (value: unknown) => void;
    const baseClient = createMockCalendarApiClient();
    const apiClient = {
      GET: jest.fn(async (path: string, opts?: unknown) => {
        if (path === '/api/v1/calendar/occurrences') {
          occurrenceCallCount += 1;
          if (occurrenceCallCount === 1) {
            return (baseClient.GET as jest.Mock)(path, opts);
          }
          return new Promise((resolve) => {
            resolveExpanded = resolve;
          });
        }
        return (baseClient.GET as jest.Mock)(path, opts);
      }),
      POST: baseClient.POST,
    } as unknown as OutpostApiClient;

    await renderWithProviders(
      <CalendarScreen
        apiClient={apiClient}
        now={new Date('2026-12-09T12:00:00Z')}
        deviceTimeZone="UTC"
      />,
      { width: 390, height: 844, mode: 'light' },
    );

    expect(await screen.findByText('Sprint Planning')).toBeTruthy();

    // Trigger future window expansion -> second request stays pending
    const list = screen.getByTestId('calendar-agenda-view');
    await fireEvent(list, 'endReached');
    // Second duplicate endReached while fetching must be ignored
    await fireEvent(list, 'endReached');

    // Existing rows stay visible (never blanked while expanded query fetches!)
    expect(screen.getByText('Sprint Planning')).toBeTruthy();
    expect(occurrenceCallCount).toBe(2);

    // Cleanly resolve pending query
    await act(async () => {
      resolveExpanded({
        data: { items: [], incomplete: false, next_cursor: null },
        response: new Response(null, { status: 200 }),
      });
    });
  });

  it('validates full swipe recognizer path (onTouchStart, onMoveShouldSetResponder, vertical scroll cleanup, and edge exclusion)', async () => {
    const apiClient = createMockCalendarApiClient();

    await renderWithProviders(
      <CalendarScreen
        apiClient={apiClient}
        now={new Date('2026-12-09T12:00:00Z')}
        deviceTimeZone="UTC"
        initialView="month"
      />,
      { width: 390, height: 844, mode: 'light' },
    );

    const viewport = screen.getByTestId('calendar-swipe-viewport');

    // 1) Vertical scroll: onMoveShouldSetResponder returns false, and onTouchEnd clears swipeStartRef
    viewport.props.onTouchStart({ nativeEvent: { pageX: 200, pageY: 200, timestamp: 1 } });
    expect(
      viewport.props.onMoveShouldSetResponder({
        nativeEvent: { pageX: 204, pageY: 280, timestamp: 20 },
      }),
    ).toBe(false);
    viewport.props.onTouchEnd();

    // 2) Rightward drag from left 20pt bezel (pageX=10): onMoveShouldSetResponder returns false
    viewport.props.onTouchStart({ nativeEvent: { pageX: 10, pageY: 300, timestamp: 100 } });
    expect(
      viewport.props.onMoveShouldSetResponder({
        nativeEvent: { pageX: 80, pageY: 302, timestamp: 120 },
      }),
    ).toBe(false);
    viewport.props.onTouchEnd();

    // 3) Interior leftward swipe: onTouchStart -> onMoveShouldSetResponder(true) -> onResponderGrant (preserves start!) -> onResponderRelease advances month
    await act(async () => {
      viewport.props.onTouchStart({ nativeEvent: { pageX: 280, pageY: 300, timestamp: 200 } });
      expect(
        viewport.props.onMoveShouldSetResponder({
          nativeEvent: { pageX: 250, pageY: 302, timestamp: 215 },
        }),
      ).toBe(true);
      // Even when onResponderGrant receives the moved coordinate (250), it keeps original start (280)
      viewport.props.onResponderGrant({ nativeEvent: { pageX: 250, pageY: 302, timestamp: 216 } });
      viewport.props.onResponderRelease({ nativeEvent: { pageX: 210, pageY: 304, timestamp: 240 } });
    });

    expect(await screen.findByText('January 2027')).toBeTruthy();
  });

  it('closes an open overlay AppDrawer when switching away from the Calendar tab, wires task completion, and recovers from load errors via Try again', async () => {
    let failOccurrences = true;
    const baseClient = createMockCalendarApiClient();
    const apiClient = {
      GET: jest.fn(async (path: string, opts?: unknown) => {
        if (path === '/api/v1/calendar/occurrences' && failOccurrences) {
          throw new Error('Network unavailable');
        }
        return (baseClient.GET as jest.Mock)(path, opts);
      }),
      POST: baseClient.POST,
    } as unknown as OutpostApiClient;

    const { view } = await renderWithProviders(
      <AppShell activeRoute="calendar" onNavigate={jest.fn()}>
        <CalendarScreen
          apiClient={apiClient}
          now={new Date('2026-12-09T12:00:00Z')}
          deviceTimeZone="UTC"
        />
      </AppShell>,
      { width: 390, height: 844, mode: 'light' },
    );

    // Error banner appears when occurrences fail, and "Try again" recovers cleanly
    expect(await screen.findByTestId('calendar-error-banner')).toBeTruthy();
    failOccurrences = false;
    await fireEvent.press(screen.getByTestId('calendar-error-retry'));
    expect(await screen.findByText('Sprint Planning')).toBeTruthy();

    // Default task checkbox toggle invokes POST /api/v1/tasks/{id}/complete with Idempotency-Key
    const taskCheck = screen.getByTestId('calendar-agenda-task-check-T-09');
    await fireEvent.press(taskCheck);
    await waitFor(() => {
      expect(baseClient.POST as jest.Mock).toHaveBeenCalledWith(
        '/api/v1/tasks/{id}/complete',
        expect.objectContaining({
          params: expect.objectContaining({
            path: { id: 'tsk_due' },
            header: expect.objectContaining({
              'Idempotency-Key': expect.any(String),
              'If-Match': '"t1"',
            }),
          }),
        }),
      );
    });

    // Open overlay AppDrawer, then switch activeRoute away from 'calendar' -> drawer closes
    await fireEvent.press(screen.getByTestId('calendar-drawer-toggle'));
    expect(screen.getByTestId('calendar-app-drawer-overlay')).toBeTruthy();

    await view.rerender(
      <SafeAreaProvider
        initialMetrics={{
          frame: { x: 0, y: 0, width: 390, height: 844 },
          insets: { top: 20, right: 0, bottom: 20, left: 0 },
        }}
      >
        <QueryClientProvider
          client={
            new QueryClient({
              defaultOptions: { queries: { retry: false, gcTime: 0 } },
            })
          }
        >
          <ThemeProvider initialPaletteId="graphite" initialMode="light">
            <AppShell activeRoute="email" onNavigate={jest.fn()}>
              <CalendarScreen
                apiClient={apiClient}
                now={new Date('2026-12-09T12:00:00Z')}
                deviceTimeZone="UTC"
              />
            </AppShell>
          </ThemeProvider>
        </QueryClientProvider>
      </SafeAreaProvider>,
    );

    expect(screen.queryByTestId('calendar-app-drawer-overlay')).toBeNull();
  });

  it('closes an open birthday card when re-tapping the Calendar nav button', async () => {
    const apiClient = createMockCalendarApiClient();

    await renderWithProviders(
      <AppShell activeRoute="calendar" onNavigate={jest.fn()}>
        <CalendarScreen
          apiClient={apiClient}
          now={new Date('2026-12-09T12:00:00Z')}
          deviceTimeZone="UTC"
        />
      </AppShell>,
      { width: 390, height: 844, mode: 'light' },
    );

    await fireEvent.press(await screen.findByTestId('calendar-agenda-birthday-cnt_maya'));
    expect(screen.getByTestId('calendar-birthday-detail-modal')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('nav-tab-calendar'));
    expect(screen.queryByTestId('calendar-birthday-detail-modal')).toBeNull();
  });

  it('applies immediate optimistic state and TaskCheckMotion when ticking a Tasks calendar row online, and rolls back on failure', async () => {
    const hapticSpy = jest.spyOn(Haptics, 'notificationAsync').mockResolvedValue(undefined);
    jest.mocked(Reanimated.withSpring).mockClear();

    let resolveComplete!: (value: unknown) => void;
    let rejectComplete!: (error: Error) => void;
    let attempt = 0;
    let taskCompletedOnServer = false;

    const baseClient = createMockCalendarApiClient();
    const apiClient = {
      GET: jest.fn(async (path: string, opts?: unknown) => {
        if (path === '/api/v1/tasks' && taskCompletedOnServer) {
          return {
            data: {
              items: [
                makeTask({
                  id: 'tsk_due',
                  ref: 'T-09',
                  title: 'Publish changelog',
                  due_date: '2026-12-09',
                  completed_at: '2026-12-09T12:00:00Z',
                }),
              ],
              has_more: false,
              next_cursor: null,
            },
            response: new Response(null, { status: 200 }),
          };
        }
        return (baseClient.GET as jest.Mock)(path, opts);
      }),
      POST: jest.fn((path: string) => {
        if (path === '/api/v1/tasks/{id}/complete') {
          attempt += 1;
          return new Promise((resolve, reject) => {
            resolveComplete = resolve;
            rejectComplete = reject;
          });
        }
        return (baseClient.POST as jest.Mock)(path);
      }),
    } as unknown as OutpostApiClient;

    await renderWithProviders(
      <CalendarScreen
        apiClient={apiClient}
        now={new Date('2026-12-09T12:00:00Z')}
        deviceTimeZone="UTC"
      />,
      { width: 390, height: 844, mode: 'light' },
    );

    const taskCheck = await screen.findByTestId('calendar-agenda-task-check-T-09');
    expect(taskCheck.props.accessibilityState?.checked).toBe(false);
    expect(screen.getByTestId('calendar-agenda-task-motion-T-09')).toBeTruthy();

    // Ticking online updates immediately BEFORE the network POST resolves and plays TaskCheckMotion
    await fireEvent.press(taskCheck);
    expect(screen.getByTestId('calendar-agenda-task-check-T-09').props.accessibilityState?.checked).toBe(true);
    expect(
      StyleSheet.flatten(screen.getByText('Publish changelog').props.style).textDecorationLine,
    ).toBe('line-through');
    expect(hapticSpy).toHaveBeenCalledWith(Haptics.NotificationFeedbackType.Success);
    expect(
      jest.mocked(Reanimated.withSpring).mock.calls.some(([toValue]) => toValue === TASK_CHECK_POP_SCALE),
    ).toBe(true);
    expect(attempt).toBe(1);

    // Network failure rolls back the optimistic state cleanly and surfaces a global error toast
    await act(async () => {
      rejectComplete(new Error('Server timeout'));
    });
    await waitFor(() => {
      expect(screen.getByTestId('calendar-agenda-task-check-T-09').props.accessibilityState?.checked).toBe(false);
    });
    const errorToast = await screen.findByTestId('toast-item');
    expect(errorToast).toHaveTextContent('Could not update task right now. Please try again.');

    // Ticking again succeeds and keeps checked state seamlessly through refetch
    await fireEvent.press(screen.getByTestId('calendar-agenda-task-check-T-09'));
    expect(screen.getByTestId('calendar-agenda-task-check-T-09').props.accessibilityState?.checked).toBe(true);
    taskCompletedOnServer = true;
    await act(async () => {
      resolveComplete({
        data: {
          task: makeTask({
            id: 'tsk_due',
            ref: 'T-09',
            title: 'Publish changelog',
            due_date: '2026-12-09',
            completed_at: '2026-12-09T12:00:00Z',
          }),
        },
        response: new Response(null, { status: 200 }),
      });
    });
    await waitFor(() => {
      expect(screen.getByTestId('calendar-agenda-task-check-T-09').props.accessibilityState?.disabled).toBe(false);
    });
    expect(screen.getByTestId('calendar-agenda-task-check-T-09').props.accessibilityState?.checked).toBe(true);
    expect(
      StyleSheet.flatten(screen.getByText('Publish changelog').props.style).textDecorationLine,
    ).toBe('line-through');
  });

  it('preserves Calendar events offline across view switches via overlapping cached ranges and cache.db fallback even when onlineManager is offline', async () => {
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: ':memory:',
      driver: createNodeSqliteDriver(),
    });
    const sharedQueryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 60_000 } },
    });
    try {
      const onlineClient = createMockCalendarApiClient({
        events: [
          makeEvent({
            id: 'evt_offline_keep',
            summary: 'Offline Safe Sync',
            start: '2026-12-09T15:00:00Z',
            end: '2026-12-09T16:00:00Z',
          }),
        ],
      });

      const { view } = await renderWithProviders(
        <CalendarScreen
          apiClient={onlineClient}
          cacheStore={cacheStore}
          queryClient={sharedQueryClient}
          isOffline={false}
          now={new Date('2026-12-09T12:00:00Z')}
          deviceTimeZone="UTC"
        />,
        { width: 390, height: 844, mode: 'light', queryClient: sharedQueryClient },
      );

      expect(await screen.findByText('Offline Safe Sync')).toBeTruthy();

      // Simulate real airplane mode: both onlineManager.setOnline(false) AND failing network client
      onlineManager.setOnline(false);
      const failingOfflineClient = {
        GET: jest.fn(async () => {
          throw new Error('Offline');
        }),
        POST: jest.fn(async () => {
          throw new Error('Offline');
        }),
      } as unknown as OutpostApiClient;

      await view.rerender(
        <SafeAreaProvider
          initialMetrics={{
            frame: { x: 0, y: 0, width: 390, height: 844 },
            insets: { top: 20, right: 0, bottom: 20, left: 0 },
          }}
        >
          <QueryClientProvider client={sharedQueryClient}>
            <ThemeProvider initialPaletteId="graphite" initialMode="light">
              <CalendarScreen
                apiClient={failingOfflineClient}
                cacheStore={cacheStore}
                queryClient={sharedQueryClient}
                isOffline
                now={new Date('2026-12-09T12:00:00Z')}
                deviceTimeZone="UTC"
              />
            </ThemeProvider>
          </QueryClientProvider>
        </SafeAreaProvider>,
      );

      // Switching Agenda -> Month -> Day while offline keeps the event visible (no vanishing, no error banner!)
      await fireEvent.press(screen.getByTestId('calendar-view-tab-month'));
      expect(await screen.findByText('Offline Safe Sync')).toBeTruthy();
      expect(screen.queryByTestId('calendar-error-banner')).toBeNull();

      await fireEvent.press(screen.getByTestId('calendar-view-tab-day'));
      expect(await screen.findByText('Offline Safe Sync')).toBeTruthy();
      expect(screen.queryByTestId('calendar-error-banner')).toBeNull();

      // Cold offline mount with empty QueryClient and onlineManager.setOnline(false)
      // still hydrates calendars, events, and tasks from cache.db without pausing!
      await cleanup();
      const coldOfflineQueryClient = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: 0 } },
      });

      await renderWithProviders(
        <CalendarScreen
          apiClient={failingOfflineClient}
          cacheStore={cacheStore}
          queryClient={coldOfflineQueryClient}
          isOffline
          initialView="day"
          now={new Date('2026-12-09T12:00:00Z')}
          deviceTimeZone="UTC"
        />,
        { width: 390, height: 844, mode: 'light', queryClient: coldOfflineQueryClient },
      );

      expect(await screen.findByText('Offline Safe Sync')).toBeTruthy();
      expect(screen.queryByTestId('calendar-error-banner')).toBeNull();
    } finally {
      onlineManager.setOnline(true);
      sharedQueryClient.clear();
      await cacheStore.close();
    }
  });

  it('#1329: suppresses month-level swipe while Month day sheet is open, steps selectedDay ±1 across month boundaries on day-sheet horizontal swipe, and preserves vertical/backdrop gestures and closed-sheet month swipe', async () => {
    const apiClient = createMockCalendarApiClient({
      events: [
        makeEvent({
          id: 'evt_dec30',
          summary: 'Year-End Retro',
          start: '2026-12-30T14:00:00Z',
          end: '2026-12-30T15:00:00Z',
        }),
        makeEvent({
          id: 'evt_dec31',
          summary: 'New Year Eve Dinner',
          start: '2026-12-31T19:00:00Z',
          end: '2026-12-31T21:00:00Z',
        }),
        makeEvent({
          id: 'evt_jan01',
          summary: 'New Year Day Brunch',
          start: '2027-01-01T11:00:00Z',
          end: '2027-01-01T12:00:00Z',
        }),
      ],
    });

    await renderWithProviders(
      <CalendarScreen
        apiClient={apiClient}
        now={new Date('2026-12-09T12:00:00Z')}
        deviceTimeZone="UTC"
        initialView="month"
      />,
      { width: 390, height: 844, mode: 'light' },
    );

    expect(screen.getByText('December 2026')).toBeTruthy();
    expect(await screen.findByText('New Year Eve Dinner')).toBeTruthy();

    // Open Month day sheet on Dec 31, 2026
    await fireEvent.press(screen.getByTestId('calendar-month-cell-2026-12-31'));
    expect(screen.getByTestId('calendar-month-day-sheet')).toBeTruthy();
    expect(screen.getByTestId('calendar-month-sheet-event-evt_dec31')).toBeTruthy();

    // While day sheet is open, CalendarScreen's month-level horizontal swipe is suppressed
    const viewport = screen.getByTestId('calendar-swipe-viewport');
    let shouldSet = true;
    await act(async () => {
      viewport.props.onTouchStart?.({
        nativeEvent: { pageX: 280, pageY: 300, locationX: 280, locationY: 300, timestamp: 1, touches: [], changedTouches: [] },
      });
      shouldSet = Boolean(
        viewport.props.onMoveShouldSetResponder?.({
          nativeEvent: { pageX: 200, pageY: 302, locationX: 200, locationY: 302, timestamp: 15, touches: [], changedTouches: [] },
        }),
      );
      viewport.props.onResponderGrant?.({
        nativeEvent: { pageX: 280, pageY: 300, locationX: 280, locationY: 300, timestamp: 1, touches: [], changedTouches: [] },
      });
      viewport.props.onResponderRelease?.({
        nativeEvent: { pageX: 120, pageY: 304, locationX: 120, locationY: 304, timestamp: 40, touches: [], changedTouches: [] },
      });
    });
    expect(shouldSet).toBe(false);
    expect(screen.getByText('December 2026')).toBeTruthy();
    expect(screen.getByTestId('calendar-month-day-sheet')).toBeTruthy();

    // Swipe left on the open day sheet -> steps +1 day (2026-12-31 -> 2027-01-01),
    // advancing anchorDate & month grid behind to January 2027 seamlessly while sheet stays open
    const getHorizontalPan = () =>
      (
        RNGH as unknown as {
          __getMockGestureByTestId: (id: string) => {
            handlers: Record<string, (...args: unknown[]) => unknown>;
          } | undefined;
        }
      ).__getMockGestureByTestId('calendar-month-day-sheet-host-horizontal-pan');

    const leftPan = getHorizontalPan();
    expect(leftPan).toBeDefined();
    await act(async () => {
      leftPan?.handlers.onEnd?.(
        { translationX: -90, translationY: 4, velocityX: -350, velocityY: 0 },
        true,
      );
    });
    expect(screen.getByTestId('calendar-month-day-sheet')).toBeTruthy();
    expect(await screen.findByText('January 2027')).toBeTruthy();
    expect(screen.getByTestId('calendar-month-cell-2027-01-01').props.accessibilityState?.selected).toBe(true);
    expect(await screen.findByTestId('calendar-month-sheet-event-evt_jan01')).toBeTruthy();

    // Swipe right on the open day sheet -> steps -1 day back across month boundary to 2026-12-31
    await act(async () => {
      getHorizontalPan()?.handlers.onEnd?.(
        { translationX: 90, translationY: -4, velocityX: 350, velocityY: 0 },
        true,
      );
    });
    expect(screen.getByTestId('calendar-month-day-sheet')).toBeTruthy();
    expect(await screen.findByText('December 2026')).toBeTruthy();
    expect(screen.getByTestId('calendar-month-cell-2026-12-31').props.accessibilityState?.selected).toBe(true);
    expect(await screen.findByTestId('calendar-month-sheet-event-evt_dec31')).toBeTruthy();

    // Swipe right again within the same month -> 2026-12-30
    await act(async () => {
      getHorizontalPan()?.handlers.onEnd?.(
        { translationX: 85, translationY: 0, velocityX: 320, velocityY: 0 },
        true,
      );
    });
    expect(screen.getByText('December 2026')).toBeTruthy();
    expect(screen.getByTestId('calendar-month-cell-2026-12-30').props.accessibilityState?.selected).toBe(true);
    expect(await screen.findByTestId('calendar-month-sheet-event-evt_dec30')).toBeTruthy();

    // Backdrop tap dismisses the day sheet cleanly
    await fireEvent.press(screen.getByTestId('calendar-month-day-sheet-host-backdrop'));
    expect(screen.queryByTestId('calendar-month-day-sheet')).toBeNull();

    // With selectedDay === null, month-level horizontal swipe on CalendarScreen works again
    await act(async () => {
      viewport.props.onTouchStart?.({
        nativeEvent: { pageX: 280, pageY: 300, locationX: 280, locationY: 300, timestamp: 1, touches: [], changedTouches: [] },
      });
      viewport.props.onResponderGrant?.({
        nativeEvent: { pageX: 280, pageY: 300, locationX: 280, locationY: 300, timestamp: 1, touches: [], changedTouches: [] },
      });
      viewport.props.onResponderRelease?.({
        nativeEvent: { pageX: 120, pageY: 304, locationX: 120, locationY: 304, timestamp: 40, touches: [], changedTouches: [] },
      });
    });
    expect(await screen.findByText('January 2027')).toBeTruthy();

    // Vertical gestures on day sheet remain intact: swipe down dismisses, swipe up opens Day view
    await fireEvent.press(screen.getByTestId('calendar-month-cell-2027-01-01'));
    expect(screen.getByTestId('calendar-month-day-sheet')).toBeTruthy();
    const getVerticalPan = () =>
      (
        RNGH as unknown as {
          __getMockGestureByTestId: (id: string) => {
            handlers: Record<string, (...args: unknown[]) => unknown>;
          } | undefined;
        }
      ).__getMockGestureByTestId('calendar-month-day-sheet-host-pan');
    await act(async () => {
      getVerticalPan()?.handlers.onBegin?.({ translationY: 0, velocityY: 0 });
      getVerticalPan()?.handlers.onStart?.({ translationY: 0, velocityY: 0 });
      getVerticalPan()?.handlers.onUpdate?.({ translationY: 180, velocityY: 0 });
      getVerticalPan()?.handlers.onEnd?.({ translationY: 180, velocityY: 0 }, true);
      getVerticalPan()?.handlers.onFinalize?.({ translationY: 180, velocityY: 0 }, true);
    });
    expect(screen.queryByTestId('calendar-month-day-sheet')).toBeNull();

    await fireEvent.press(screen.getByTestId('calendar-month-cell-2027-01-01'));
    expect(screen.getByTestId('calendar-month-day-sheet')).toBeTruthy();
    await act(async () => {
      getVerticalPan()?.handlers.onBegin?.({ translationY: 0, velocityY: 0 });
      getVerticalPan()?.handlers.onStart?.({ translationY: 0, velocityY: 0 });
      getVerticalPan()?.handlers.onUpdate?.({ translationY: -120, velocityY: -200 });
      getVerticalPan()?.handlers.onEnd?.({ translationY: -120, velocityY: -200 }, true);
      getVerticalPan()?.handlers.onFinalize?.({ translationY: -120, velocityY: -200 }, true);
    });
    expect(screen.getByTestId('calendar-day-view')).toBeTruthy();
    expect(screen.queryByTestId('calendar-month-day-sheet')).toBeNull();
  });

  it('#1329: re-tapping the active Calendar view tab snaps back to todayForCalendarView (scrolling Agenda and dismissing open Month sheet) while switching views preserves the browsing date', async () => {
    const scrollSpy = jest
      .spyOn(SectionList.prototype, 'scrollToLocation')
      .mockImplementation(() => undefined);
    const apiClient = createMockCalendarApiClient();

    await renderWithProviders(
      <CalendarScreen
        apiClient={apiClient}
        now={new Date('2026-12-09T12:00:00Z')}
        deviceTimeZone="UTC"
      />,
      { width: 390, height: 844, mode: 'light' },
    );

    expect(await screen.findByText('Sprint Planning')).toBeTruthy();

    // Agenda: re-tapping active Agenda tab scrolls back to today
    scrollSpy.mockClear();
    await fireEvent.press(screen.getByTestId('calendar-view-tab-agenda'));
    await waitFor(() => {
      expect(scrollSpy).toHaveBeenCalled();
    });

    // Switch to Month -> advance to January 2027 -> open Month day sheet -> re-tap Month tab
    // snaps back to December 2026 and dismisses the open day sheet
    await fireEvent.press(screen.getByTestId('calendar-view-tab-month'));
    expect(screen.getByText('December 2026')).toBeTruthy();
    const viewport = screen.getByTestId('calendar-swipe-viewport');
    await act(async () => {
      viewport.props.onResponderGrant?.({
        nativeEvent: { pageX: 280, pageY: 300, locationX: 280, locationY: 300, timestamp: 1, touches: [], changedTouches: [] },
      });
      viewport.props.onResponderRelease?.({
        nativeEvent: { pageX: 120, pageY: 304, locationX: 120, locationY: 304, timestamp: 40, touches: [], changedTouches: [] },
      });
    });
    expect(await screen.findByText('January 2027')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('calendar-month-cell-2027-01-15'));
    expect(screen.getByTestId('calendar-month-day-sheet')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('calendar-view-tab-month'));
    expect(await screen.findByText('December 2026')).toBeTruthy();
    expect(screen.queryByTestId('calendar-month-day-sheet')).toBeNull();

    // Advance Month again to January 2027, then switch to Day (different view):
    // switching views MUST preserve January 2027 browsing date
    await act(async () => {
      viewport.props.onResponderGrant?.({
        nativeEvent: { pageX: 280, pageY: 300, locationX: 280, locationY: 300, timestamp: 1, touches: [], changedTouches: [] },
      });
      viewport.props.onResponderRelease?.({
        nativeEvent: { pageX: 120, pageY: 304, locationX: 120, locationY: 304, timestamp: 40, touches: [], changedTouches: [] },
      });
    });
    expect(await screen.findByText('January 2027')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('calendar-view-tab-day'));
    expect(screen.getByTestId('calendar-day-view')).toBeTruthy();
    expect(screen.getByText('Jan 9, 2027')).toBeTruthy();

    // Re-tapping active Day tab snaps back to today (December 9, 2026)
    await fireEvent.press(screen.getByTestId('calendar-view-tab-day'));
    expect(await screen.findByText('Dec 9, 2026')).toBeTruthy();

    // Switch to Week -> swipe forward 1 week -> re-tap active Week tab snaps back to today's week
    await fireEvent.press(screen.getByTestId('calendar-view-tab-week'));
    await act(async () => {
      viewport.props.onResponderGrant?.({
        nativeEvent: { pageX: 280, pageY: 300, locationX: 280, locationY: 300, timestamp: 1, touches: [], changedTouches: [] },
      });
      viewport.props.onResponderRelease?.({
        nativeEvent: { pageX: 120, pageY: 304, locationX: 120, locationY: 304, timestamp: 40, touches: [], changedTouches: [] },
      });
    });
    expect(await screen.findByTestId('calendar-week-day-2026-12-16')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('calendar-view-tab-week'));
    expect(await screen.findByTestId('calendar-week-day-2026-12-09')).toBeTruthy();

    // Tablet Work Week on a Saturday (2026-12-12): re-tapping active Work week tab lands on upcoming Monday (2026-12-14)
    await cleanup();
    resetCalendarViewPreferences();
    await renderWithProviders(
      <CalendarScreen
        apiClient={createMockCalendarApiClient()}
        now={new Date('2026-12-12T12:00:00Z')}
        deviceTimeZone="UTC"
        initialView="work-week"
        initialDate="2026-12-23"
      />,
      { width: 1024, height: 768, mode: 'light' },
    );

    expect(screen.getByTestId('calendar-grid-slot-2026-12-23-12')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('calendar-view-tab-work-week'));
    expect(await screen.findByTestId('calendar-grid-slot-2026-12-14-12')).toBeTruthy();
    expect(screen.getByTestId('calendar-grid-slot-2026-12-18-12')).toBeTruthy();
  });
});
