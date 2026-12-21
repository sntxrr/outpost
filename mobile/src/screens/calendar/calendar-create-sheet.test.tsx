import type { OutpostApiClient } from '@outpost/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { Alert, Dimensions } from 'react-native';
import * as RNGH from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import type { CalendarResource } from '@/calendar-primitives';
import { ThemeProvider } from '@/theme';

import {
  CalendarCreateEventSheet,
  type CalendarEventDocument,
} from './index';
import { buildInitialQuickDraft } from './CalendarQuickCreateSheet';

type MockGesture = {
  readonly handlers: Record<string, (...args: unknown[]) => unknown>;
};

function getPanGestureByTestId(testId: string): MockGesture {
  const found = (
    RNGH as unknown as { __getMockGestureByTestId: (id: string) => MockGesture | undefined }
  ).__getMockGestureByTestId(testId);
  if (!found) {
    throw new Error(`Expected RNGH gesture "${testId}"`);
  }
  return found;
}

async function swipeSheetY(panTestId: string, translationY: number, velocityY = 0) {
  const gesture = getPanGestureByTestId(panTestId);
  await act(async () => {
    gesture.handlers.onBegin?.({ translationY: 0, velocityY: 0 });
    gesture.handlers.onStart?.({ translationY: 0, velocityY: 0 });
    gesture.handlers.onUpdate?.({ translationY, velocityY });
    gesture.handlers.onEnd?.({ translationY, velocityY }, true);
    gesture.handlers.onFinalize?.({ translationY, velocityY }, true);
  });
}

const WORK_CAL: CalendarResource = {
  id: 'cal_work',
  name: 'Work',
  slug: 'work',
  color: '#2563eb',
  order: 0,
  hidden: false,
  read_only: false,
  dav_exposed: true,
  etag: '"cal-work-1"',
};

function makeCreatedDocument(overrides: Partial<CalendarEventDocument> = {}): CalendarEventDocument {
  return {
    id: 'evt_created_unified',
    calendar_id: 'cal_work',
    summary: 'Created event',
    start: '2026-12-12T10:00:00Z',
    end: '2026-12-12T11:00:00Z',
    wall_start: '2026-12-12T10:00:00',
    wall_end: '2026-12-12T11:00:00',
    timezone: 'UTC',
    availability: 'busy',
    editable_start: true,
    attendees: [],
    attendee_statuses: [],
    alarm_offsets: [],
    other_alarms: 0,
    recurring: false,
    can_counter: false,
    icalendar: 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n',
    etag: '"evt-1"',
    ...overrides,
  };
}

async function renderSheet(ui: React.ReactElement) {
  jest.spyOn(Dimensions, 'get').mockReturnValue({
    width: 390,
    height: 844,
    scale: 2,
    fontScale: 1,
  });
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  return render(
    <SafeAreaProvider
      initialMetrics={{
        frame: { x: 0, y: 0, width: 390, height: 844 },
        insets: { top: 47, right: 0, bottom: 34, left: 0 },
      }}
    >
      <QueryClientProvider client={queryClient}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          {ui}
        </ThemeProvider>
      </QueryClientProvider>
    </SafeAreaProvider>,
  );
}

describe('CalendarCreateEventSheet (unified multi-detent Quick Create <-> Full Editor)', () => {
  afterEach(() => {
    (RNGH as unknown as { __clearMockGestures: () => void }).__clearMockGestures();
    jest.restoreAllMocks();
  });

  it('transitions seamlessly between Quick Create and Full Editor inside one SwipeDismissSheet without losing edits or prompting discard when untouched', async () => {
    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    const onClose = jest.fn();

    await renderSheet(
      <CalendarCreateEventSheet
        visible
        initialSummary="Coffee with Sarah"
        initialDescription="Discuss Q1 roadmap"
        initialDate="2026-12-12"
        initialEndDate="2026-12-14"
        initialAllDay
        initialLocation="Blue Bottle"
        initialUrl="https://outpost.example/plan"
        initialLinkedEmail={{
          messageId: 'msg_42',
          subject: 'Coffee next week?',
          sender: 'sarah@example.com',
        }}
        defaultCalendarId="cal_work"
        calendars={[WORK_CAL]}
        deviceTimeZone="UTC"
        onClose={onClose}
      />,
    );

    // Starts in Quick Create detent with seeded fields
    expect(screen.getByTestId('calendar-quick-create-sheet')).toBeTruthy();
    expect(screen.getByTestId('calendar-quick-create-title').props.value).toBe('Coffee with Sarah');
    expect(screen.getByTestId('calendar-quick-linked-email')).toBeTruthy();

    // Swipe up inside the SAME sheet -> expands to Full Editor with all seeded fields intact
    await swipeSheetY('calendar-create-sheet-pan', -140);
    expect(screen.getByTestId('calendar-event-editor-sheet')).toBeTruthy();
    expect(screen.getByTestId('calendar-editor-title').props.value).toBe('Coffee with Sarah');
    expect(screen.getByTestId('calendar-editor-notes').props.value).toBe('Discuss Q1 roadmap');
    expect(screen.getByTestId('calendar-editor-location').props.value).toBe('Blue Bottle');
    expect(screen.getByTestId('calendar-editor-url').props.value).toBe(
      'https://outpost.example/plan',
    );

    // Swipe down back to Quick Create, then swipe down again -> untouched so NO Discard prompt!
    await swipeSheetY('calendar-create-sheet-pan', 220);
    expect(screen.getByTestId('calendar-quick-create-sheet')).toBeTruthy();
    await swipeSheetY('calendar-create-sheet-pan', 220);

    expect(alertSpy).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('preserves multi-unit reminders, description, all-day range, and linkedEmail across Quick -> Full -> Quick -> Save with exact wire payload', async () => {
    const postedBodies: Record<string, unknown>[] = [];
    const apiClient = {
      POST: jest.fn(async (reqPath: string, opts?: { body?: Record<string, unknown> }) => {
        if (reqPath === '/api/v1/calendar/events') {
          postedBodies.push(opts?.body ?? {});
          return {
            data: makeCreatedDocument({ summary: 'Team Offsite' }),
            response: { ok: true, status: 201, headers: new Headers() },
          };
        }
        return { data: {}, response: { ok: true, status: 200, headers: new Headers() } };
      }),
    } as unknown as OutpostApiClient;
    const onSaved = jest.fn();
    const onClose = jest.fn();

    await renderSheet(
      <CalendarCreateEventSheet
        visible
        initialSummary="Team Offsite"
        initialDescription="Quarterly planning agenda"
        initialDate="2026-12-12"
        initialEndDate="2026-12-14"
        initialAllDay
        initialLinkedEmail={{ messageId: 'msg_offsite', subject: 'Offsite dates' }}
        defaultCalendarId="cal_work"
        calendars={[WORK_CAL]}
        deviceTimeZone="UTC"
        apiClient={apiClient}
        isOffline={false}
        onSaved={onSaved}
        onClose={onClose}
      />,
    );

    // Tap "More options" to expand into Full Editor and add a 1-week reminder (10080 min)
    await fireEvent.press(screen.getByTestId('calendar-quick-create-more-options'));
    expect(screen.getByTestId('calendar-event-editor-sheet')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('calendar-editor-add-reminder'));
    await fireEvent.changeText(screen.getByTestId('calendar-editor-reminder-input-0'), '1');
    await fireEvent.press(screen.getByTestId('calendar-editor-reminder-unit-0'));
    await fireEvent.press(screen.getByTestId('calendar-editor-reminder-unit-option-weeks'));

    // Collapse back to Quick Create and tap Save
    await swipeSheetY('calendar-create-sheet-pan', 220);
    expect(screen.getByTestId('calendar-quick-create-sheet')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('calendar-quick-create-save'));

    await waitFor(() => {
      expect(postedBodies).toHaveLength(1);
    });
    expect(postedBodies[0]).toMatchObject({
      calendar_id: 'cal_work',
      summary: 'Team Offsite',
      start: '2026-12-12',
      end: '2026-12-15', // exclusive all-day end for Dec 12..14 inclusive
      description: 'Quarterly planning agenda',
      linked_email_id: 'msg_offsite',
      alarm_offsets: [{ minutes_before: 10080 }],
    });
    expect(onSaved).toHaveBeenCalledWith(
      expect.objectContaining({
        queuedOffline: false,
        document: expect.objectContaining({ summary: 'Team Offsite' }),
        createdDocument: expect.objectContaining({ summary: 'Team Offsite' }),
      }),
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('expands to Full Editor for explicit guest confirmation when saving with initialAttendees (Contacts handoff)', async () => {
    const postSpy = jest.fn();
    const apiClient = {
      GET: jest.fn(async () => ({
        data: { items: [] },
        response: { ok: true, status: 200, headers: new Headers() },
      })),
      POST: postSpy,
    } as unknown as OutpostApiClient;

    await renderSheet(
      <CalendarCreateEventSheet
        visible
        initialSummary="1:1 with Maya"
        initialAttendees={['maya@partner.example']}
        initialDate="2026-12-12"
        defaultCalendarId="cal_work"
        calendars={[WORK_CAL]}
        deviceTimeZone="UTC"
        apiClient={apiClient}
        isOffline={false}
        onClose={jest.fn()}
      />,
    );

    // Quick Create shows the seeded guest summary and never silently emails on Save
    expect(screen.getByTestId('calendar-quick-attendees')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('calendar-quick-create-save'));

    expect(postSpy).not.toHaveBeenCalled();
    expect(await screen.findByTestId('calendar-event-editor-sheet')).toBeTruthy();
    expect(screen.getByTestId('calendar-editor-attendee-chip-maya@partner.example')).toBeTruthy();
    await waitFor(() => {
      expect(apiClient.GET).toHaveBeenCalled();
    });
  });

  it('resets draft state cleanly when closed and reopened', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    const wrap = (visible: boolean, initialSummary?: string) => (
      <SafeAreaProvider
        initialMetrics={{
          frame: { x: 0, y: 0, width: 390, height: 844 },
          insets: { top: 47, right: 0, bottom: 34, left: 0 },
        }}
      >
        <QueryClientProvider client={queryClient}>
          <ThemeProvider initialPaletteId="graphite" initialMode="light">
            <CalendarCreateEventSheet
              visible={visible}
              initialSummary={initialSummary}
              initialDate="2026-12-12"
              defaultCalendarId="cal_work"
              calendars={[WORK_CAL]}
              deviceTimeZone="UTC"
              onClose={jest.fn()}
            />
          </ThemeProvider>
        </QueryClientProvider>
      </SafeAreaProvider>
    );

    const view = await render(wrap(true, 'First Draft'));
    await fireEvent.changeText(screen.getByTestId('calendar-quick-create-title'), 'Edited First');
    await fireEvent.press(screen.getByTestId('calendar-quick-create-more-options'));
    expect(screen.getByTestId('calendar-event-editor-sheet')).toBeTruthy();

    await view.rerender(wrap(false));
    expect(screen.queryByTestId('calendar-event-editor-sheet')).toBeNull();

    await view.rerender(wrap(true, 'Second Draft'));
    expect(screen.getByTestId('calendar-quick-create-sheet')).toBeTruthy();
    expect(screen.getByTestId('calendar-quick-create-title').props.value).toBe('Second Draft');
  });

  it('defaults missing endTime to startTime + 1 hour (including rolling past midnight) without ever producing end < start', () => {
    const afternoon = buildInitialQuickDraft({
      initialDate: '2026-12-12',
      initialStartTime: '14:00',
      calendars: [WORK_CAL],
      timezone: 'UTC',
      now: new Date('2026-12-12T08:15:00Z'),
    });
    expect(afternoon.startDate).toBe('2026-12-12');
    expect(afternoon.startTime).toBe('14:00');
    expect(afternoon.endDate).toBe('2026-12-12');
    expect(afternoon.endTime).toBe('15:00');

    const lateNight = buildInitialQuickDraft({
      initialDate: '2026-12-12',
      initialStartTime: '23:30',
      calendars: [WORK_CAL],
      timezone: 'UTC',
      now: new Date('2026-12-12T08:15:00Z'),
    });
    expect(lateNight.startDate).toBe('2026-12-12');
    expect(lateNight.startTime).toBe('23:30');
    expect(lateNight.endDate).toBe('2026-12-13');
    expect(lateNight.endTime).toBe('00:30');

    const explicitEnd = buildInitialQuickDraft({
      initialDate: '2026-12-12',
      initialStartTime: '14:00',
      initialEndTime: '14:30',
      calendars: [WORK_CAL],
      timezone: 'UTC',
      now: new Date('2026-12-12T08:15:00Z'),
    });
    expect(explicitEnd.endDate).toBe('2026-12-12');
    expect(explicitEnd.endTime).toBe('14:30');
  });
});
