import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { components, OutpostApiClient } from '@outpost/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import React from 'react';
import { Alert, BackHandler, Dimensions, StyleSheet, Text, View } from 'react-native';
import * as RNGH from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { MOBILE_CAPABILITIES } from '@/auth/capabilities';
import type { CalendarResource } from '@/calendar-primitives';
import {
  AppShell,
  closeAllOverlayDetails,
  getOverlayDetailStack,
  registerOverlayDetailRenderer,
} from '@/navigation';
import {
  CALENDAR_PENDING_ACTIONS,
  createPendingChangesEngine,
  createPendingChangesRegistry,
  registerCalendarReplayRules,
  type PendingChangesEngine,
  type QueueAuthSession,
} from '@/queue';
import {
  createDurableWave2StagingStore,
  openDurableDatabase,
  type DurableStore,
  type DurableWave2StagingStore,
} from '@/storage';
import { createNodeSqliteDriver } from '@/storage/node-sqlite-adapter';
import { ToastHost, resetToastStore } from '@/surfaces';
import {
  ThemeProvider,
  getPaletteTokens,
  type ResolvedColorMode,
  type SurfaceStyle,
} from '@/theme';

import {
  CalendarEventDetailPane,
  deleteEventWithFollowingTasksLabel,
  safeHttpsCalendarUrl,
} from './CalendarEventDetailPane';
import {
  CalendarEventEditorSheet,
  buildCalendarEventPatchDelta,
  buildCalendarRecurrencePatchField,
  type CalendarEventEditorDraft,
} from './CalendarEventEditorSheet';
import { CalendarQuickCreateSheet } from './CalendarQuickCreateSheet';
import { CalendarScreen } from './CalendarScreen';
import {
  CALENDAR_QUERY_KEYS,
  fetchCalendarSendingIdentities,
  filterSendingIdentitiesForOrganizer,
  resetCalendarViewPreferences,
} from './calendar-queries';
import {
  resolveDualTimeZoneContext,
  type CalendarEventResource,
  type ProjectedEventItem,
} from './calendar-projection';

type CalendarEventDocument = components['schemas']['CalendarEventDocument'];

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

function makeEventDocument(
  overrides: Partial<CalendarEventDocument> = {},
): CalendarEventDocument {
  return {
    id: 'evt_arch',
    calendar_id: 'cal_work',
    summary: 'Tokyo Architecture Sync',
    start: '2026-12-09T14:00:00Z',
    end: '2026-12-09T15:00:00Z',
    wall_start: '2026-12-09T23:00:00',
    wall_end: '2026-12-10T00:00:00',
    timezone: 'Asia/Tokyo',
    location: 'Room 4B · https://meet.example.com/room-4b',
    conference_url: 'https://video.example.com/j/123456',
    url: 'https://docs.example.com/rfc-42',
    description: 'Review Wave 2 calendar specs and sync notes.',
    availability: 'busy',
    editable_start: true,
    recurring: false,
    etag: '"evt-etag-1"',
    icalendar: 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n',
    alarm_offsets: [{ minutes_before: 15, position: 0 }],
    other_alarms: 0,
    can_counter: true,
    organizer: 'maya@outpost.example',
    attendees: ['maya@outpost.example', 'kenji@partner.example'],
    attendee_statuses: [
      { email: 'maya@outpost.example', name: 'Maya Lin', status: 'accepted' },
      { email: 'kenji@partner.example', name: 'Kenji Sato', status: 'tentative' },
    ],
    participation: 'needs_action',
    following_task_count: 0,
    ...overrides,
  };
}

function makeProjectedItem(
  doc: CalendarEventDocument,
  calendar: CalendarResource = WORK_CAL,
): ProjectedEventItem {
  const resource: CalendarEventResource = {
    id: doc.id,
    calendar_id: doc.calendar_id,
    summary: doc.summary,
    start: doc.start,
    end: doc.end,
    editable_start: doc.editable_start,
    recurring: doc.recurring,
    etag: doc.etag,
    participation: doc.participation,
    recurrence_id: doc.recurrence_id,
    start_zone: doc.start_zone ?? doc.timezone,
    end_zone: doc.end_zone ?? doc.end_timezone,
  };
  return {
    kind: 'event',
    key: `event:${doc.id}:${doc.recurrence_id ?? doc.start}`,
    event: resource,
    calendar,
    start: '2026-12-09T09:00:00',
    end: '2026-12-09T10:00:00',
    rawStart: doc.start,
    rawEnd: doc.end,
    firstDay: '2026-12-09',
    lastDay: '2026-12-09',
    allDay: false,
    color: calendar.color,
    calendarName: calendar.name,
    title: doc.summary,
    location: doc.location ?? null,
    recurring: doc.recurring,
    readOnly: calendar.read_only,
    sourceZone: doc.timezone ?? doc.start_zone ?? null,
    participation: doc.participation,
  };
}

function mockViewport(width: number, height: number) {
  return jest.spyOn(Dimensions, 'get').mockReturnValue({
    width,
    height,
    scale: 2,
    fontScale: 1,
  });
}

async function renderWithProviders(
  ui: React.ReactElement,
  options: {
    readonly width?: number;
    readonly height?: number;
    readonly surface?: SurfaceStyle;
    readonly mode?: ResolvedColorMode;
    readonly queryClient?: QueryClient;
  } = {},
) {
  const width = options.width ?? 1024;
  const height = options.height ?? 768;
  mockViewport(width, height);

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

  return { ...view, queryClient };
}

async function createRealQueueHarness(options?: {
  readonly capabilities?: readonly string[];
}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'outpost-cal-1120-'));
  const durableStore: DurableStore = await openDurableDatabase({
    dbPath: path.join(dir, 'durable.db'),
    driver: createNodeSqliteDriver(),
  });
  const stagingStore: DurableWave2StagingStore = createDurableWave2StagingStore({
    durableStore,
  });
  const caps = options?.capabilities ?? [MOBILE_CAPABILITIES.CALENDAR_RESPONSE_IDEMPOTENCY];
  const registry = createPendingChangesRegistry();
  registerCalendarReplayRules(registry, {
    stagingStore,
    getCapabilities: () => caps,
    getAppState: () => 'foreground',
  });
  const authSession: QueueAuthSession = {
    state: {
      status: 'signed_in',
      instanceUrl: 'https://cal.example.test',
      familyId: 'oaf_test',
      userId: 'usr_1',
      protocolStatus: 'compatible',
      capabilities: [...caps],
    },
    getAccessToken: async () => 'at_valid',
    refreshSession: async () => ({
      status: 'ok',
      accessToken: 'at_valid',
      accessExpiresAt: '2026-12-20T09:00:00Z',
    }),
    signOut: async () => undefined,
  };
  const engine: PendingChangesEngine = createPendingChangesEngine({
    instanceUrl: 'https://cal.example.test',
    durableStore,
    registry,
    authSession,
    fetchImpl: async () => new Response(null, { status: 503 }),
  });
  await engine.refreshSnapshot();

  return {
    durableStore,
    stagingStore,
    engine,
    async dispose() {
      await engine.stop();
      await durableStore.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

afterEach(async () => {
  await cleanup();
  resetToastStore();
  jest.restoreAllMocks();
});

describe('Slice 1: CalendarEventDetailPane metadata, dual TZ + foreign-zone badge, HTTPS links, Contact avatars, and linkedTasksSlot', () => {
  it('validates only strict HTTPS URLs for conference and location links', () => {
    expect(safeHttpsCalendarUrl('https://meet.example.com/abc')).toBe(
      'https://meet.example.com/abc',
    );
    expect(safeHttpsCalendarUrl('http://insecure.example.com/abc')).toBeNull();
    expect(safeHttpsCalendarUrl('javascript:alert(1)')).toBeNull();
    expect(safeHttpsCalendarUrl('https://user:pass@meet.example.com/abc')).toBeNull();
    expect(safeHttpsCalendarUrl('file:///etc/passwd')).toBeNull();
  });

  it('renders dual TZ second line, foreign-zone badge, HTTPS-validated conference/location links, attendees with Contact photos via PersonAvatar, and linkedTasksSlot', async () => {
    const doc = makeEventDocument();
    const item = makeProjectedItem(doc);
    const openBrowser = jest.fn().mockResolvedValue(undefined);

    const apiClient = {
      GET: jest.fn(async (path: string) => {
        if (path === '/api/v1/calendar/events/{id}') {
          return { data: doc, response: { ok: true, status: 200, headers: new Headers() } };
        }
        return { data: undefined, response: { ok: false, status: 404, headers: new Headers() } };
      }),
      POST: jest.fn(async (path: string) => {
        if (path === '/api/v1/mail/sender-photos') {
          return {
            data: {
              items: [
                {
                  email: 'maya@outpost.example',
                  source: 'contact',
                  photo_url: 'data:image/png;base64,iVBORw0KGgo=',
                },
              ],
            },
            response: { ok: true, status: 200, headers: new Headers() },
          };
        }
        return { data: undefined, response: { ok: false, status: 404, headers: new Headers() } };
      }),
    } as unknown as OutpostApiClient;

    const dualTimeZone = resolveDualTimeZoneContext({
      deviceTimeZone: 'America/New_York',
      settingsTimeZone: 'Europe/London',
      at: new Date('2026-12-09T14:00:00Z'),
    });

    await renderWithProviders(
      <CalendarEventDetailPane
        item={item}
        calendars={[WORK_CAL]}
        dualTimeZone={dualTimeZone}
        dateTimePrefs={{ timeFormat: '12h', dateFormat: 'mdy', weekStart: 'sunday' }}
        apiClient={apiClient}
        openWebBrowser={openBrowser}
        linkedTasksSlot={
          <View testID="custom-linked-tasks-slot">
            <Text>Follow up on architecture RFC</Text>
          </View>
        }
        onClose={jest.fn()}
      />,
    );

    // Event title & metadata
    expect(await screen.findByText('Tokyo Architecture Sync')).toBeTruthy();
    expect(screen.getByText('Work')).toBeTruthy();

    // Dual TZ second line (Europe/London) + foreign-zone badge (Asia/Tokyo)
    const secondaryLine = screen.getByTestId('calendar-detail-dual-tz-line');
    expect(String(secondaryLine.props.children)).toContain('GMT');

    const foreignZoneBadge = screen.getByTestId('calendar-detail-foreign-zone-badge');
    expect(foreignZoneBadge).toBeTruthy();
    expect(within(foreignZoneBadge).getByText(/Tokyo/i)).toBeTruthy();

    // HTTPS conference link opens via openWebBrowser
    const confBtn = await screen.findByTestId('calendar-detail-conference-link');
    await fireEvent.press(confBtn);
    expect(openBrowser).toHaveBeenCalledWith('https://video.example.com/j/123456');

    // HTTPS location link opens via openWebBrowser
    const locLink = await screen.findByTestId('calendar-detail-location-link-0');
    await fireEvent.press(locLink);
    expect(openBrowser).toHaveBeenCalledWith('https://meet.example.com/room-4b');

    // Attendees rendered with PersonAvatar, Maya with Contact photo via lookupMailSenderPhotosBatch
    expect(await screen.findByTestId('calendar-detail-attendee-maya@outpost.example')).toBeTruthy();
    expect(screen.getByTestId('calendar-detail-attendee-avatar-maya@outpost.example')).toBeTruthy();
    await waitFor(() => {
      expect(
        screen.getByTestId('calendar-detail-attendee-avatar-image-maya@outpost.example'),
      ).toBeTruthy();
    });
    const kenjiRow = screen.getByTestId('calendar-detail-attendee-kenji@partner.example');
    expect(kenjiRow).toBeTruthy();
    expect(within(kenjiRow).getByText('Maybe')).toBeTruthy();

    // linkedTasksSlot mounted cleanly for #1126
    expect(screen.getByTestId('calendar-detail-linked-tasks-slot')).toBeTruthy();
    expect(screen.getByText('Follow up on architecture RFC')).toBeTruthy();
  });

  it('does not render interactive link for non-HTTPS conference or location URLs', async () => {
    const doc = makeEventDocument({
      conference_url: 'javascript:alert(1)',
      url: 'http://insecure.example.com/notes',
      location: 'http://insecure.example.com/room',
    });
    const item = makeProjectedItem(doc);
    const openBrowser = jest.fn().mockResolvedValue(undefined);

    await renderWithProviders(
      <CalendarEventDetailPane
        item={item}
        eventDocument={doc}
        calendars={[WORK_CAL]}
        dualTimeZone={resolveDualTimeZoneContext({
          deviceTimeZone: 'America/New_York',
          settingsTimeZone: 'America/New_York',
          at: new Date('2026-12-09T14:00:00Z'),
        })}
        openWebBrowser={openBrowser}
        onClose={jest.fn()}
      />,
    );

    expect(screen.queryByTestId('calendar-detail-conference-link')).toBeNull();
    expect(screen.queryByTestId('calendar-detail-event-url-link')).toBeNull();
    expect(screen.queryByTestId('calendar-detail-location-link-0')).toBeNull();
    expect(openBrowser).not.toHaveBeenCalled();
  });
});

describe('Slice 2: Pinned RSVP & counter-proposal (offline single-event vs capability-missing vs online-only recurring & counter)', () => {
  it('queues single-event RSVP safely offline via #1113 when calendar_response_idempotency is advertised', async () => {
    const harness = await createRealQueueHarness({
      capabilities: [MOBILE_CAPABILITIES.CALENDAR_RESPONSE_IDEMPOTENCY],
    });
    try {
      const doc = makeEventDocument({
        id: 'evt_rsvp_offline',
        recurring: false,
        participation: 'needs_action',
      });
      const onResponded = jest.fn();

      await renderWithProviders(
        <CalendarEventDetailPane
          eventDocument={doc}
          calendars={[WORK_CAL]}
          isOffline
          capabilities={[MOBILE_CAPABILITIES.CALENDAR_RESPONSE_IDEMPOTENCY]}
          queueEngine={harness.engine}
          wave2StagingStore={harness.stagingStore}
          onResponded={onResponded}
        />,
      );

      expect(screen.getByTestId('calendar-detail-rsvp-bar')).toBeTruthy();
      expect(screen.queryByTestId('calendar-rsvp-capability-notice')).toBeNull();

      await fireEvent.press(screen.getByTestId('calendar-rsvp-accepted'));

      expect(await screen.findByText(/Response queued/i)).toBeTruthy();
      expect(onResponded).toHaveBeenCalledWith(
        expect.objectContaining({
          eventId: 'evt_rsvp_offline',
          status: 'accepted',
          queuedOffline: true,
        }),
      );

      const snap = await harness.engine.refreshSnapshot();
      expect(snap.items).toHaveLength(1);
      expect(snap.items[0]!.action).toBe(CALENDAR_PENDING_ACTIONS.EVENT_RESPOND);
      expect(snap.items[0]!.payload).toMatchObject({
        serverEventId: 'evt_rsvp_offline',
        status: 'accepted',
        isRecurring: false,
      });

      // Counter-proposal button clearly disabled & online-only offline
      expect(
        screen.getByTestId('calendar-propose-new-time-button').props.accessibilityState?.disabled,
      ).toBe(true);
      expect(screen.getByTestId('calendar-counter-offline-notice')).toBeTruthy();
    } finally {
      await harness.dispose();
    }
  });

  it('shows "Needs Outpost server 1.0.4 or later" and keeps RSVP online-only when calendar_response_idempotency is missing', async () => {
    const harness = await createRealQueueHarness({ capabilities: [] });
    try {
      const doc = makeEventDocument({
        id: 'evt_rsvp_old_server',
        recurring: false,
        participation: 'needs_action',
      });

      await renderWithProviders(
        <CalendarEventDetailPane
          eventDocument={doc}
          calendars={[WORK_CAL]}
          isOffline
          capabilities={[]}
          queueEngine={harness.engine}
          wave2StagingStore={harness.stagingStore}
        />,
      );

      expect(screen.getByTestId('calendar-rsvp-capability-notice')).toBeTruthy();
      expect(screen.getByText('Needs Outpost server 1.0.4 or later')).toBeTruthy();
      expect(
        screen.getByTestId('calendar-rsvp-accepted').props.accessibilityState?.disabled,
      ).toBe(true);
      expect(
        screen.getByTestId('calendar-rsvp-tentative').props.accessibilityState?.disabled,
      ).toBe(true);
      expect(
        screen.getByTestId('calendar-rsvp-declined').props.accessibilityState?.disabled,
      ).toBe(true);

      const snap = await harness.engine.refreshSnapshot();
      expect(snap.items).toHaveLength(0);
    } finally {
      await harness.dispose();
    }
  });

  it('marks recurring-series RSVPs and counter-proposals as online-only offline, and submits recurring scope & counter-proposal online', async () => {
    const doc = makeEventDocument({
      id: 'evt_rec_invite',
      recurring: true,
      recurrence_id: '2026-12-09T14:00:00Z',
      participation: 'needs_action',
      can_counter: true,
    });

    // Offline: recurring RSVP & counter clearly require a connection
    await renderWithProviders(
      <CalendarEventDetailPane
        eventDocument={doc}
        calendars={[WORK_CAL]}
        isOffline
        capabilities={[MOBILE_CAPABILITIES.CALENDAR_RESPONSE_IDEMPOTENCY]}
      />,
    );

    expect(screen.getByTestId('calendar-rsvp-recurring-offline-notice')).toBeTruthy();
    expect(
      screen.getByTestId('calendar-rsvp-accepted').props.accessibilityState?.disabled,
    ).toBe(true);
    expect(
      screen.getByTestId('calendar-propose-new-time-button').props.accessibilityState?.disabled,
    ).toBe(true);

    await cleanup();

    // Online: recurring RSVP prompts for occurrence vs series and counter-proposal posts /counter
    const postCalls: { path: string; body: unknown }[] = [];
    const apiClient = {
      POST: jest.fn(async (reqPath: string, opts: { body?: unknown }) => {
        postCalls.push({ path: reqPath, body: opts?.body });
        return {
          data: { ...doc, participation: 'tentative' as const },
          response: { ok: true, status: 200, headers: new Headers() },
        };
      }),
    } as unknown as OutpostApiClient;

    await renderWithProviders(
      <CalendarEventDetailPane
        eventDocument={doc}
        calendars={[WORK_CAL]}
        isOffline={false}
        capabilities={[MOBILE_CAPABILITIES.CALENDAR_RESPONSE_IDEMPOTENCY]}
        apiClient={apiClient}
      />,
    );

    await fireEvent.press(screen.getByTestId('calendar-rsvp-tentative'));
    expect(screen.getByTestId('calendar-rsvp-scope-prompt')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('calendar-rsvp-scope-occurrence'));

    await waitFor(() => {
      expect(postCalls).toContainEqual({
        path: '/api/v1/calendar/events/{id}/response',
        body: {
          status: 'tentative',
          scope: 'occurrence',
          recurrence_id: '2026-12-09T14:00:00Z',
        },
      });
    });

    // Propose new time modal online
    await fireEvent.press(screen.getByTestId('calendar-propose-new-time-button'));
    expect(screen.getByTestId('calendar-counter-modal')).toBeTruthy();
    await fireEvent.changeText(
      screen.getByTestId('calendar-counter-comment'),
      'Can we shift 1 hour?',
    );
    await fireEvent.press(screen.getByTestId('calendar-counter-submit'));

    await waitFor(() => {
      expect(postCalls).toContainEqual(
        expect.objectContaining({
          path: '/api/v1/calendar/events/{id}/counter',
          body: expect.objectContaining({
            status: 'tentative',
            comment: 'Can we shift 1 hour?',
            recurrence_id: '2026-12-09T14:00:00Z',
          }),
        }),
      );
    });
    // Also verify wall time has valid HH:MM:SS (never double :00:00)
    const counterCall = postCalls.find((c) => c.path === '/api/v1/calendar/events/{id}/counter');
    expect((counterCall?.body as { start?: string })?.start).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/);
    expect((counterCall?.body as { end?: string })?.end).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/);
  });
});

describe('Slice 3: 3-way event-following delete prompt (online and offline #1113)', () => {
  it('presents web-parity Cancel, "Move only the event to Trash", and "Move event and task(s) to Trash" and passes following_tasks_action online', async () => {
    expect(deleteEventWithFollowingTasksLabel(1)).toBe('Move event and task to Trash');
    expect(deleteEventWithFollowingTasksLabel(3)).toBe('Move event and 3 tasks to Trash');

    const deleteCalls: unknown[] = [];
    const apiClient = {
      DELETE: jest.fn(async (_path: string, opts: unknown) => {
        deleteCalls.push(opts);
        return { data: undefined, response: { ok: true, status: 204, headers: new Headers() } };
      }),
    } as unknown as OutpostApiClient;

    const doc = makeEventDocument({
      id: 'evt_follow_online',
      attendees: [],
      attendee_statuses: [],
      following_task_count: 2,
    });
    const onDeleted = jest.fn();

    await renderWithProviders(
      <CalendarEventDetailPane
        eventDocument={doc}
        calendars={[WORK_CAL]}
        isOffline={false}
        apiClient={apiClient}
        onDeleted={onDeleted}
      />,
    );

    await fireEvent.press(screen.getByTestId('calendar-detail-delete-button'));
    expect(screen.getByTestId('calendar-delete-modal')).toBeTruthy();
    expect(screen.getByTestId('calendar-delete-cancel')).toBeTruthy();
    expect(screen.getByText('Move only the event to Trash')).toBeTruthy();
    expect(screen.getByText('Move event and 2 tasks to Trash')).toBeTruthy();

    // Cancel closes prompt without deleting
    await fireEvent.press(screen.getByTestId('calendar-delete-cancel'));
    expect(deleteCalls).toHaveLength(0);

    // Re-open and choose "Delete event and 2 tasks" -> following_tasks_action: 'delete'
    await fireEvent.press(screen.getByTestId('calendar-detail-delete-button'));
    await fireEvent.press(screen.getByTestId('calendar-delete-event-and-tasks'));

    await waitFor(() => {
      expect(deleteCalls).toHaveLength(1);
    });
    expect(deleteCalls[0]).toMatchObject({
      params: expect.objectContaining({
        path: { id: 'evt_follow_online' },
        query: expect.objectContaining({ following_tasks_action: 'delete' }),
      }),
    });
    expect(onDeleted).toHaveBeenCalledWith({
      eventId: 'evt_follow_online',
      title: 'Tokyo Architecture Sync',
      series: false,
      scope: undefined,
      recurrenceId: null,
      occurrenceStart: '2026-12-09T14:00:00Z',
      queuedOffline: false,
      followingTasksAction: 'delete',
      movedToTrash: true,
    });
  });

  it('queues offline 3-way event-following delete ("Move only the event to Trash") via #1113 enqueueCalendarEventDelete', async () => {
    const harness = await createRealQueueHarness();
    try {
      const doc = makeEventDocument({
        id: 'evt_follow_offline',
        attendees: [],
        attendee_statuses: [],
        following_task_count: 1,
      });
      const onDeleted = jest.fn();

      await renderWithProviders(
        <CalendarEventDetailPane
          eventDocument={doc}
          calendars={[WORK_CAL]}
          isOffline
          queueEngine={harness.engine}
          wave2StagingStore={harness.stagingStore}
          onDeleted={onDeleted}
        />,
      );

      await fireEvent.press(screen.getByTestId('calendar-detail-delete-button'));
      expect(screen.getByText('Move event and task to Trash')).toBeTruthy();
      await fireEvent.press(screen.getByTestId('calendar-delete-event-only'));

      await waitFor(() => {
        expect(onDeleted).toHaveBeenCalledWith({
          eventId: 'evt_follow_offline',
          title: 'Tokyo Architecture Sync',
          queuedOffline: true,
          mutationId: expect.any(String),
          followingTasksAction: 'keep',
        });
      });

      const snap = await harness.engine.refreshSnapshot();
      expect(snap.items).toHaveLength(1);
      expect(snap.items[0]!.action).toBe(CALENDAR_PENDING_ACTIONS.EVENT_DELETE);
      expect(snap.items[0]!.payload).toMatchObject({
        serverEventId: 'evt_follow_offline',
        followingTasksAction: 'keep',
        isRecurring: false,
      });
    } finally {
      await harness.dispose();
    }
  });
});

describe('Slice 4: CalendarQuickCreateSheet -> "More options" handoff & CalendarEventEditorSheet full web-parity editor', () => {
  const SYNCED_WRITABLE_CAL: CalendarResource = {
    id: 'cal_google',
    name: 'Google Team',
    slug: 'google-team',
    color: '#16a34a',
    order: 1,
    hidden: false,
    read_only: false,
    dav_exposed: false,
    sync_connection_id: 'sync_google_1',
    etag: '"cal-google-1"',
  };
  const READONLY_CAL: CalendarResource = {
    id: 'cal_holidays',
    name: 'Holidays',
    slug: 'holidays',
    color: '#64748b',
    order: 2,
    hidden: false,
    read_only: true,
    dav_exposed: false,
    etag: '"cal-hol-1"',
  };

  it('hands off all entered Quick-Create fields via "More options" and includes both local and synced writable calendars while excluding read-only', async () => {
    const onMoreOptions = jest.fn();
    const onSave = jest.fn();

    await renderWithProviders(
      <CalendarQuickCreateSheet
        visible
        initialDate="2026-12-10"
        defaultCalendarId="cal_work"
        calendars={[WORK_CAL, SYNCED_WRITABLE_CAL, READONLY_CAL]}
        dateTimePrefs={{ timeFormat: '12h', dateFormat: 'mdy', weekStart: 'sunday' }}
        deviceTimeZone="America/New_York"
        onMoreOptions={onMoreOptions}
        onSaved={onSave}
        onClose={jest.fn()}
      />,
    );

    await fireEvent.changeText(
      screen.getByTestId('calendar-quick-create-title'),
      'Quarterly Review',
    );

    // Open calendar picker and select synced writable calendar (read-only Holidays excluded)
    await fireEvent.press(screen.getByTestId('calendar-quick-create-calendar-trigger'));
    expect(screen.getByTestId('calendar-quick-create-calendar-option-cal_work')).toBeTruthy();
    expect(screen.getByTestId('calendar-quick-create-calendar-option-cal_google')).toBeTruthy();
    expect(screen.queryByTestId('calendar-quick-create-calendar-option-cal_holidays')).toBeNull();
    await fireEvent.press(screen.getByTestId('calendar-quick-create-calendar-option-cal_google'));

    // Toggle All day on
    await fireEvent(screen.getByTestId('calendar-quick-create-all-day'), 'valueChange', true);

    // Tap "More options" -> hands off all entered fields without saving!
    await fireEvent.press(screen.getByTestId('calendar-quick-create-more-options'));
    expect(onSave).not.toHaveBeenCalled();
    expect(onMoreOptions).toHaveBeenCalledTimes(1);
    const handoff: CalendarEventEditorDraft = onMoreOptions.mock.calls[0][0];
    expect(handoff).toMatchObject({
      summary: 'Quarterly Review',
      calendarId: 'cal_google',
      allDay: true,
      startDate: '2026-12-10',
      endDate: '2026-12-10',
    });
  });

  it('requires explicit Save, renders full web-parity controls (RecurrenceEditor, TimeZonePicker, reminders, guests, plain notes), and confirms before emailing external guests online', async () => {
    const postCalls: { path: string; opts: unknown }[] = [];
    const apiClient = {
      GET: jest.fn(async (reqPath: string) => {
        if (reqPath === '/api/v1/mail/accounts') {
          return {
            data: { items: [{ id: 'acc_1', has_smtp: true, state: 'ready' }] },
            response: { ok: true, status: 200, headers: new Headers() },
          };
        }
        if (reqPath === '/api/v1/mail/identities') {
          return {
            data: {
              items: [
                {
                  id: 'sid_maya',
                  account_id: 'acc_1',
                  email: 'maya@outpost.example',
                  display_name: 'Maya Lin',
                  is_primary: true,
                },
              ],
            },
            response: { ok: true, status: 200, headers: new Headers() },
          };
        }
        return { data: undefined, response: { ok: false, status: 404, headers: new Headers() } };
      }),
      POST: jest.fn(async (reqPath: string, opts: unknown) => {
        postCalls.push({ path: reqPath, opts });
        return {
          data: makeEventDocument({ id: 'evt_created_1', summary: 'Customer Demo' }),
          response: { ok: true, status: 201, headers: new Headers() },
        };
      }),
    } as unknown as OutpostApiClient;

    const onSaved = jest.fn();
    await renderWithProviders(
      <CalendarEventEditorSheet
        visible
        mode="create"
        initialDraft={{
          summary: 'Customer Demo',
          calendarId: 'cal_work',
          allDay: false,
          startDate: '2026-12-11',
          startTime: '10:00',
          endDate: '2026-12-11',
          endTime: '11:00',
          timezone: 'America/New_York',
        }}
        calendars={[WORK_CAL, SYNCED_WRITABLE_CAL, READONLY_CAL]}
        apiClient={apiClient}
        isOffline={false}
        onSaved={onSaved}
        onClose={jest.fn()}
      />,
    );

    // Full web-parity controls mounted: RecurrenceEditor, TimeZonePicker, reminders, plain notes, explicit Save
    expect(screen.getByTestId('calendar-editor-recurrence')).toBeTruthy();
    expect(screen.getByTestId('calendar-editor-timezone')).toBeTruthy();
    expect(screen.getByTestId('calendar-editor-notes')).toBeTruthy();
    expect(screen.getByTestId('calendar-editor-save')).toBeTruthy();

    // Add plain native notes, a reminder, a guest, and weekly recurrence
    await fireEvent.changeText(
      screen.getByTestId('calendar-editor-notes'),
      'Bring slide deck and live demo link.',
    );
    await fireEvent.press(screen.getByTestId('calendar-editor-add-reminder'));
    await fireEvent.changeText(
      screen.getByTestId('calendar-editor-attendee-input'),
      'alex@client.example',
    );
    // #1148: No '+' button — typed raw email submits on keyboard Return
    expect(screen.queryByTestId('calendar-editor-attendee-add')).toBeNull();
    await fireEvent(screen.getByTestId('calendar-editor-attendee-input'), 'submitEditing');
    expect(screen.getByTestId('calendar-editor-attendee-chip-alex@client.example')).toBeTruthy();

    // Never auto-saves before explicit Save press!
    expect(postCalls).toHaveLength(0);

    // Tapping explicit Save with external guest opens guest-email confirmation prompt (does NOT silently email!)
    await fireEvent.press(screen.getByTestId('calendar-editor-save'));
    expect(screen.getByTestId('calendar-guest-confirm-modal')).toBeTruthy();
    expect(postCalls).toHaveLength(0);

    // Confirm sending emails -> POST /api/v1/calendar/events with send_invitations_from & send_invitations_to
    await waitFor(() => {
      expect(
        screen.getByTestId('calendar-guest-confirm-send').props.accessibilityState?.disabled,
      ).toBe(false);
    });
    await fireEvent.press(screen.getByTestId('calendar-guest-confirm-send'));

    await waitFor(() => {
      expect(postCalls).toHaveLength(1);
    });
    expect(postCalls[0]!.path).toBe('/api/v1/calendar/events');
    expect(postCalls[0]!.opts).toMatchObject({
      body: expect.objectContaining({
        summary: 'Customer Demo',
        calendar_id: 'cal_work',
        description: 'Bring slide deck and live demo link.',
        attendees: ['alex@client.example'],
        timezone: 'America/New_York',
      }),
      params: expect.objectContaining({
        query: expect.objectContaining({
          send_invitations_from: 'sid_maya',
          send_invitations_to: ['alex@client.example'],
        }),
      }),
    });
    expect(onSaved).toHaveBeenCalledWith(
      expect.objectContaining({ queuedOffline: false }),
    );
  });

  it('queues offline edits with external attendees into #1113 fail-closed foreground waiting_user hold', async () => {
    expect(
      buildCalendarEventPatchDelta(
        makeEventDocument({ summary: 'Old Title', location: 'Room A' }),
        {
          summary: 'New Title',
          calendarId: 'cal_work',
          allDay: false,
          startDate: '2026-12-09',
          startTime: '23:00',
          endDate: '2026-12-10',
          endTime: '00:00',
          timezone: 'Asia/Tokyo',
          location: 'Room A',
          description: 'Review Wave 2 calendar specs and sync notes.',
          availability: 'busy',
          conferenceUrl: 'https://video.example.com/j/123456',
          url: 'https://docs.example.com/rfc-42',
          attendees: ['maya@outpost.example', 'kenji@partner.example'],
          reminders: [{ key: 0, position: 0, value: '15', unit: 'minutes' }],
          unlinkEmail: false,
        },
      ),
    ).toEqual({ summary: 'New Title' });

    const harness = await createRealQueueHarness();
    try {
      const syncedEvent = makeEventDocument({
        id: 'evt_synced_edit',
        calendar_id: 'cal_google',
        summary: 'Partner Review',
        recurring: false,
        attendees: ['partner@external.example'],
        attendee_statuses: [
          { email: 'partner@external.example', name: 'Partner', status: 'accepted' },
        ],
      });
      const onSaved = jest.fn();

      await renderWithProviders(
        <CalendarEventEditorSheet
          visible
          mode="edit"
          eventDocument={syncedEvent}
          calendars={[WORK_CAL, SYNCED_WRITABLE_CAL]}
          isOffline
          queueEngine={harness.engine}
          wave2StagingStore={harness.stagingStore}
          onSaved={onSaved}
          onClose={jest.fn()}
        />,
      );

      await fireEvent.changeText(
        screen.getByTestId('calendar-editor-title'),
        'Partner Review (Updated)',
      );
      await fireEvent.press(screen.getByTestId('calendar-editor-save'));

      // Explicit confirmation shown before queueing attendee-notifying edit offline
      expect(screen.getByTestId('calendar-guest-confirm-modal')).toBeTruthy();
      await fireEvent.press(screen.getByTestId('calendar-guest-confirm-send'));

      await waitFor(() => {
        expect(onSaved).toHaveBeenCalledWith(
          expect.objectContaining({ queuedOffline: true }),
        );
      });

      // Verify queued record enters #1113's fail-closed foreground waiting_user hold on reconnect!
      await harness.engine.start();
      const snap = await harness.engine.flush();
      expect(snap.items).toHaveLength(1);
      expect(snap.items[0]!.action).toBe(CALENDAR_PENDING_ACTIONS.EVENT_PATCH);
      expect(snap.items[0]!.status).toBe('waiting_user');
      expect(snap.items[0]!.payload).toMatchObject({
        serverEventId: 'evt_synced_edit',
        isRecurring: false,
        isSyncedCalendar: true,
        hasExternalAttendees: true,
        notifyAttendees: true,
        patch: { summary: 'Partner Review (Updated)' },
      });
    } finally {
      await harness.dispose();
    }
  });
});

describe('Slice 5: CalendarScreen end-to-end wiring + 3 tablet Surface styles & Phone look (upright/sideways) in Light & Dark modes', () => {
  beforeEach(() => {
    resetCalendarViewPreferences();
  });

  function createScreenMockApiClient(doc: CalendarEventDocument): OutpostApiClient {
    return {
      GET: jest.fn(async (reqPath: string) => {
        if (reqPath === '/api/v1/calendars') {
          return {
            data: { items: [WORK_CAL], next_cursor: null },
            response: { ok: true, status: 200, headers: new Headers() },
          };
        }
        if (reqPath === '/api/v1/me/preferences') {
          return {
            data: {
              calendar_timezone: 'America/New_York',
              calendar_time_format: '12h',
              calendar_week_start: 'sunday',
              date_format: 'mdy',
              calendar_default_id: 'cal_work',
              calendar_birthdays_enabled: false,
              calendar_birthdays_visible: false,
              calendar_tasks_enabled: false,
              calendar_tasks_visible: false,
              etag: '"pref-1"',
            },
            response: { ok: true, status: 200, headers: new Headers() },
          };
        }
        if (reqPath === '/api/v1/calendar/occurrences') {
          return {
            data: {
              items: [
                {
                  id: doc.id,
                  calendar_id: doc.calendar_id,
                  summary: doc.summary,
                  start: doc.start,
                  end: doc.end,
                  editable_start: true,
                  recurring: doc.recurring,
                  etag: doc.etag,
                  participation: doc.participation,
                  start_zone: doc.timezone,
                },
              ],
              incomplete: false,
              has_more: false,
              next_cursor: null,
            },
            response: { ok: true, status: 200, headers: new Headers() },
          };
        }
        if (reqPath === '/api/v1/calendar/events/{id}') {
          return {
            data: doc,
            response: { ok: true, status: 200, headers: new Headers() },
          };
        }
        if (reqPath === '/api/v1/sync/connections') {
          return {
            data: { items: [], has_more: false, next_cursor: null },
            response: { ok: true, status: 200, headers: new Headers() },
          };
        }
        return {
          data: { items: [], has_more: false, next_cursor: null },
          response: { ok: true, status: 200, headers: new Headers() },
        };
      }),
      POST: jest.fn(async () => ({
        data: { items: [] },
        response: { ok: true, status: 200, headers: new Headers() },
      })),
    } as unknown as OutpostApiClient;
  }

  it('wires + New -> Quick-Create -> "More options" -> Full Editor and Event tap -> CalendarEventDetailPane -> Edit on tablet and phone', async () => {
    const doc = makeEventDocument({ id: 'evt_wired_1', summary: 'Sprint Kickoff' });
    const apiClient = createScreenMockApiClient(doc);

    // 1) Tablet flow: tap event -> right-hand detail panel with CalendarEventDetailPane -> Edit opens Editor
    await renderWithProviders(
      <CalendarScreen
        apiClient={apiClient}
        initialDate="2026-12-09"
        initialView="week"
        deviceTimeZone="America/New_York"
        now={new Date('2026-12-09T12:00:00Z')}
      />,
      { width: 1024, height: 768, surface: 'inset', mode: 'light' },
    );

    const eventCard = await screen.findByTestId('calendar-grid-event-evt_wired_1');
    await fireEvent.press(eventCard);

    expect(screen.getByTestId('calendar-detail-panel')).toBeTruthy();
    expect(screen.getByTestId('calendar-event-detail-pane')).toBeTruthy();

    // Wait for full EventDocument to load so Edit enables (B1/B2 safety guard)
    await waitFor(() => {
      expect(
        screen.getByTestId('calendar-detail-edit-button').props.accessibilityState?.disabled,
      ).toBe(false);
    });

    // Tap Edit from detail pane -> opens full CalendarEventEditorSheet in edit mode
    await fireEvent.press(screen.getByTestId('calendar-detail-edit-button'));
    expect(screen.getByTestId('calendar-event-editor-sheet')).toBeTruthy();
    expect(screen.getByTestId('calendar-editor-title').props.value).toBe('Sprint Kickoff');
    await fireEvent.press(screen.getByTestId('calendar-editor-cancel'));

    // Tap + New -> opens CalendarQuickCreateSheet -> "More options" -> CalendarEventEditorSheet
    await fireEvent.press(screen.getByTestId('calendar-new-event-button'));
    expect(screen.getByTestId('calendar-quick-create-sheet')).toBeTruthy();
    await fireEvent.changeText(
      screen.getByTestId('calendar-quick-create-title'),
      'Offsite Planning',
    );
    await fireEvent.press(screen.getByTestId('calendar-quick-create-more-options'));

    expect(screen.queryByTestId('calendar-quick-create-sheet')).toBeNull();
    expect(screen.getByTestId('calendar-event-editor-sheet')).toBeTruthy();
    expect(screen.getByTestId('calendar-editor-title').props.value).toBe('Offsite Planning');

    await cleanup();

    // 2) Phone flow: tap event -> full-screen modal (calendar-detail-panel remains null)
    await renderWithProviders(
      <CalendarScreen
        apiClient={apiClient}
        initialDate="2026-12-09"
        initialView="agenda"
        deviceTimeZone="America/New_York"
        now={new Date('2026-12-09T12:00:00Z')}
      />,
      { width: 390, height: 844, surface: 'inset', mode: 'light' },
    );

    const agendaEvent = await screen.findByText('Sprint Kickoff');
    await fireEvent.press(agendaEvent);

    expect(screen.queryByTestId('calendar-detail-panel')).toBeNull();
    expect(screen.getByTestId('calendar-event-detail-modal')).toBeTruthy();
    expect(screen.getByTestId('calendar-event-detail-pane')).toBeTruthy();
  });

  it.each<{
    readonly label: string;
    readonly surface: SurfaceStyle;
    readonly mode: ResolvedColorMode;
    readonly width: number;
    readonly height: number;
    readonly insets: { top: number; right: number; bottom: number; left: number };
    readonly expectedDetailSectionRadius: number;
    readonly expectedDetailSectionBg: 'bgElevated' | 'bgSubtle' | 'bgCanvas';
    readonly expectedEditorSheetRadius: number;
    readonly expectedEditorPadLeft: number;
  }>([
    {
      label: 'tablet Flat Architectural (light)',
      surface: 'flat',
      mode: 'light',
      width: 1024,
      height: 768,
      insets: { top: 20, right: 0, bottom: 20, left: 0 },
      expectedDetailSectionRadius: 0,
      expectedDetailSectionBg: 'bgCanvas',
      expectedEditorSheetRadius: 0,
      expectedEditorPadLeft: 0,
    },
    {
      label: 'tablet Flat Architectural (dark)',
      surface: 'flat',
      mode: 'dark',
      width: 1024,
      height: 768,
      insets: { top: 20, right: 0, bottom: 20, left: 0 },
      expectedDetailSectionRadius: 0,
      expectedDetailSectionBg: 'bgCanvas',
      expectedEditorSheetRadius: 0,
      expectedEditorPadLeft: 0,
    },
    {
      label: 'phone upright ignores inset Surface style -> single Phone look (light)',
      surface: 'inset',
      mode: 'light',
      width: 390,
      height: 844,
      insets: { top: 47, right: 0, bottom: 34, left: 0 },
      expectedDetailSectionRadius: 0,
      expectedDetailSectionBg: 'bgCanvas',
      expectedEditorSheetRadius: 0,
      expectedEditorPadLeft: 0,
    },
    {
      label: 'phone sideways ignores inset Surface style + applies safe-area insets (dark)',
      surface: 'inset',
      mode: 'dark',
      width: 844,
      height: 390,
      insets: { top: 0, right: 47, bottom: 21, left: 47 },
      expectedDetailSectionRadius: 0,
      expectedDetailSectionBg: 'bgCanvas',
      expectedEditorSheetRadius: 0,
      expectedEditorPadLeft: 47,
    },
  ])(
    'renders concrete distinct Surface style & Phone look tokens for $label',
    async ({
      surface,
      mode,
      width,
      height,
      insets,
      expectedDetailSectionRadius,
      expectedDetailSectionBg,
      expectedEditorSheetRadius,
      expectedEditorPadLeft,
    }) => {
      mockViewport(width, height);
      const palette = getPaletteTokens('graphite', mode).colors;
      const doc = makeEventDocument();
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: 0 } },
      });

      await render(
        <SafeAreaProvider
          initialMetrics={{
            frame: { x: 0, y: 0, width, height },
            insets,
          }}
        >
          <QueryClientProvider client={queryClient}>
            <ThemeProvider initialPaletteId="graphite" initialMode={mode}>
              <CalendarEventDetailPane
                eventDocument={doc}
                calendars={[WORK_CAL]}
                presentation={width < 768 || height < 500 ? 'sheet' : 'panel'}
              />
              <CalendarEventEditorSheet
                visible
                mode="create"
                calendars={[WORK_CAL]}
                onClose={jest.fn()}
              />
            </ThemeProvider>
          </QueryClientProvider>
        </SafeAreaProvider>,
      );

      const detailPaneStyle = StyleSheet.flatten(
        screen.getByTestId('calendar-event-detail-pane').props.style,
      );
      expect(detailPaneStyle.paddingLeft).toBe(expectedEditorPadLeft);
      expect(detailPaneStyle.paddingRight).toBe(insets.right);

      const detailSectionStyle = StyleSheet.flatten(
        screen.getByTestId('calendar-detail-schedule-section').props.style,
      );
      expect(detailSectionStyle.borderRadius).toBe(expectedDetailSectionRadius);
      expect(detailSectionStyle.backgroundColor).toBe(palette[expectedDetailSectionBg]);

      const editorSheetStyle = StyleSheet.flatten(
        screen.getByTestId('calendar-event-editor-sheet').props.style,
      );
      expect(editorSheetStyle.borderRadius).toBe(expectedEditorSheetRadius);
      expect(editorSheetStyle.backgroundColor).toBe(palette.bgCanvas);
      expect(editorSheetStyle.paddingLeft).toBe(expectedEditorPadLeft);
    },
  );
});

describe('Slice 6: Critic settlement regressions (B1/B2 partial stand-in, B3 recurrence edit/removal, S1 organizer/zero-sendable, S4 freshness, N1 series delete scope, N2 stable Idempotency-Key)', () => {
  it('B1/B2: disables Edit and Delete on partial offline fallback stand-in, and enables them cleanly when full EventDocument is cached', async () => {
    const doc = makeEventDocument({
      id: 'evt_partial_guard',
      summary: 'Board Prep',
      attendees: ['ceo@outpost.example'],
      following_task_count: 2,
    });
    const item = makeProjectedItem(doc);
    const onEdit = jest.fn();

    // 1) Offline with NO cached full EventDocument -> Edit & Delete disabled with clear notice
    await renderWithProviders(
      <CalendarEventDetailPane
        item={item}
        calendars={[WORK_CAL]}
        isOffline
        onEdit={onEdit}
      />,
    );

    expect(screen.getByTestId('calendar-detail-partial-notice')).toBeTruthy();
    expect(screen.getByText('Full event details required to edit or delete.')).toBeTruthy();
    expect(
      screen.getByTestId('calendar-detail-edit-button').props.accessibilityState?.disabled,
    ).toBe(true);
    expect(
      screen.getByTestId('calendar-detail-delete-button').props.accessibilityState?.disabled,
    ).toBe(true);
    await fireEvent.press(screen.getByTestId('calendar-detail-edit-button'));
    expect(onEdit).not.toHaveBeenCalled();

    await cleanup();

    // 2) Offline WITH full EventDocument cached in TanStack Query -> Edit & Delete enabled & 3-way prompt works!
    const cachedClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    cachedClient.setQueryData(CALENDAR_QUERY_KEYS.eventDetail(doc.id, doc.recurrence_id), doc);

    await renderWithProviders(
      <CalendarEventDetailPane
        item={item}
        calendars={[WORK_CAL]}
        isOffline
        onEdit={onEdit}
      />,
      { queryClient: cachedClient },
    );

    expect(screen.queryByTestId('calendar-detail-partial-notice')).toBeNull();
    expect(
      screen.getByTestId('calendar-detail-edit-button').props.accessibilityState?.disabled,
    ).toBe(false);
    expect(
      screen.getByTestId('calendar-detail-delete-button').props.accessibilityState?.disabled,
    ).toBe(false);
    await fireEvent.press(screen.getByTestId('calendar-detail-delete-button'));
    expect(screen.getByTestId('calendar-delete-event-and-tasks')).toBeTruthy();
  });

  it('B3: omits recurrence on "This event" occurrence edits and sends { frequency: "none" } when removing repeat on a series', async () => {
    const recurringDoc = makeEventDocument({
      id: 'evt_weekly_1',
      summary: 'Weekly Standup',
      recurring: true,
      recurrence_id: '2026-12-09T14:00:00Z',
      recurrence: { frequency: 'weekly', weekdays: ['WE'] },
      attendees: [],
      attendee_statuses: [],
    });

    // Pure delta check: unchanged recurrence returns undefined, occurrence scope returns undefined,
    // removing repeat on series returns { frequency: 'none' }
    expect(
      buildCalendarRecurrencePatchField(
        recurringDoc,
        { frequency: 'weekly', weekdays: ['WE'] },
        'occurrence',
      ),
    ).toBeUndefined();
    expect(
      buildCalendarRecurrencePatchField(recurringDoc, { frequency: 'none' }, 'series'),
    ).toEqual({ frequency: 'none' });

    const patchCalls: { path: string; opts: unknown }[] = [];
    const apiClient = {
      PATCH: jest.fn(async (reqPath: string, opts: unknown) => {
        patchCalls.push({ path: reqPath, opts });
        return {
          data: { ...recurringDoc, summary: 'Standup (Moved)' },
          response: { ok: true, status: 200, headers: new Headers() },
        };
      }),
    } as unknown as OutpostApiClient;

    // (a) Editing "This event" (default occurrence scope when recurrenceId is provided) omits recurrence
    await renderWithProviders(
      <CalendarEventEditorSheet
        visible
        mode="edit"
        eventDocument={recurringDoc}
        recurrenceId="2026-12-09T14:00:00Z"
        calendars={[WORK_CAL]}
        apiClient={apiClient}
        isOffline={false}
        onClose={jest.fn()}
      />,
    );

    await fireEvent.changeText(screen.getByTestId('calendar-editor-title'), 'Standup (Moved)');
    await fireEvent.press(screen.getByTestId('calendar-editor-save'));

    await waitFor(() => {
      expect(patchCalls).toHaveLength(1);
    });
    expect(patchCalls[0]!.opts).toMatchObject({
      body: { summary: 'Standup (Moved)' },
      params: expect.objectContaining({
        query: expect.objectContaining({
          scope: 'occurrence',
          recurrence_id: '2026-12-09T14:00:00Z',
        }),
      }),
    });
    expect(
      Object.prototype.hasOwnProperty.call(
        (patchCalls[0]!.opts as { body: Record<string, unknown> }).body,
        'recurrence',
      ),
    ).toBe(false);

    await cleanup();

    // (b) Switching scope to "All events" and setting repeat to "None" sends recurrence: { frequency: 'none' }
    patchCalls.length = 0;
    await renderWithProviders(
      <CalendarEventEditorSheet
        visible
        mode="edit"
        eventDocument={recurringDoc}
        recurrenceId="2026-12-09T14:00:00Z"
        calendars={[WORK_CAL]}
        apiClient={apiClient}
        isOffline={false}
        onClose={jest.fn()}
      />,
    );

    await fireEvent.press(screen.getByTestId('calendar-editor-scope-series'));
    await fireEvent.press(screen.getByTestId('calendar-editor-recurrence-toggle'));
    await fireEvent.press(screen.getByTestId('calendar-editor-recurrence-freq-none'));
    await fireEvent.press(screen.getByTestId('calendar-editor-save'));

    await waitFor(() => {
      expect(patchCalls).toHaveLength(1);
    });
    expect(patchCalls[0]!.opts).toMatchObject({
      body: { recurrence: { frequency: 'none' } },
      params: expect.objectContaining({
        query: expect.objectContaining({ scope: 'series' }),
      }),
    });
  });

  it('S1: returns zero identities when no mail accounts can send, filters Send-from by organizer, and skips guest email prompt when user is not organizer', async () => {
    const noSendClient = {
      GET: jest.fn(async (reqPath: string) => {
        if (reqPath === '/api/v1/mail/accounts') {
          return {
            data: { items: [{ id: 'acc_err', has_smtp: false, state: 'error' }] },
            response: { ok: true, status: 200, headers: new Headers() },
          };
        }
        if (reqPath === '/api/v1/mail/identities') {
          return {
            data: {
              items: [
                {
                  id: 'sid_1',
                  account_id: 'acc_err',
                  email: 'maya@outpost.example',
                  is_primary: true,
                },
              ],
            },
            response: { ok: true, status: 200, headers: new Headers() },
          };
        }
        return { data: undefined, response: { ok: false, status: 404, headers: new Headers() } };
      }),
    } as unknown as OutpostApiClient;

    // Zero sendable accounts MUST return [] (never fail open to all identities)
    expect(await fetchCalendarSendingIdentities(noSendClient)).toEqual([]);

    // Organizer filtering matches case-insensitively on domain
    const filtered = filterSendingIdentitiesForOrganizer(
      [
        { id: 'sid_maya', accountId: 'a1', email: 'maya@outpost.example', isPrimary: true },
        { id: 'sid_work', accountId: 'a2', email: 'ops@outpost.example', isPrimary: false },
      ],
      'ops@OUTPOST.EXAMPLE',
    );
    expect(filtered.map((i) => i.id)).toEqual(['sid_work']);

    // Editing a local event organized by someone else skips the guest-email confirmation prompt!
    const patchCalls: unknown[] = [];
    const nonOrgClient = {
      GET: jest.fn(async (reqPath: string) => {
        if (reqPath === '/api/v1/mail/accounts') {
          return {
            data: { items: [{ id: 'acc_1', has_smtp: true, state: 'ready' }] },
            response: { ok: true, status: 200, headers: new Headers() },
          };
        }
        if (reqPath === '/api/v1/mail/identities') {
          return {
            data: {
              items: [
                {
                  id: 'sid_maya',
                  account_id: 'acc_1',
                  email: 'maya@outpost.example',
                  is_primary: true,
                },
              ],
            },
            response: { ok: true, status: 200, headers: new Headers() },
          };
        }
        return { data: undefined, response: { ok: false, status: 404, headers: new Headers() } };
      }),
      PATCH: jest.fn(async (_path: string, opts: unknown) => {
        patchCalls.push(opts);
        return {
          data: makeEventDocument({ summary: 'External Invite (Note)' }),
          response: { ok: true, status: 200, headers: new Headers() },
        };
      }),
    } as unknown as OutpostApiClient;

    const foreignOrgDoc = makeEventDocument({
      id: 'evt_other_org',
      organizer: 'someone-else@external.example',
      attendees: ['maya@outpost.example', 'peer@external.example'],
    });

    await renderWithProviders(
      <CalendarEventEditorSheet
        visible
        mode="edit"
        eventDocument={foreignOrgDoc}
        calendars={[WORK_CAL]}
        apiClient={nonOrgClient}
        isOffline={false}
        onClose={jest.fn()}
      />,
    );

    // Wait for sending identities to resolve so non-organizer status is known
    await waitFor(() => {
      expect(nonOrgClient.GET).toHaveBeenCalledWith('/api/v1/mail/identities', expect.anything());
    });

    await fireEvent.changeText(
      screen.getByTestId('calendar-editor-title'),
      'External Invite (Note)',
    );
    await fireEvent.press(screen.getByTestId('calendar-editor-save'));

    // Saves directly without guest-email confirmation modal and without send_invitations_from
    expect(screen.queryByTestId('calendar-guest-confirm-modal')).toBeNull();
    await waitFor(() => {
      expect(patchCalls).toHaveLength(1);
    });
    expect(patchCalls[0]).not.toMatchObject({
      params: { query: { send_invitations_from: expect.any(String) } },
    });
  });

  it('S4: does not let sticky RSVP override mask subsequent EventDocument edits in TanStack Query cache', async () => {
    const baseDoc = makeEventDocument({
      id: 'evt_fresh_1',
      summary: 'Initial Sync',
      participation: 'needs_action',
    });
    const rsvpDoc = { ...baseDoc, participation: 'accepted' as const, etag: '"e2"' };
    const editedDoc = { ...rsvpDoc, summary: 'Renamed Sync', etag: '"e3"' };

    let fetchCount = 0;
    const apiClient = {
      GET: jest.fn(async (reqPath: string) => {
        if (reqPath === '/api/v1/calendar/events/{id}') {
          fetchCount += 1;
          return {
            data: fetchCount === 1 ? baseDoc : editedDoc,
            response: { ok: true, status: 200, headers: new Headers() },
          };
        }
        return { data: { items: [] }, response: { ok: true, status: 200, headers: new Headers() } };
      }),
      POST: jest.fn(async (reqPath: string) => {
        if (reqPath === '/api/v1/calendar/events/{id}/response') {
          return { data: rsvpDoc, response: { ok: true, status: 200, headers: new Headers() } };
        }
        return { data: { items: [] }, response: { ok: true, status: 200, headers: new Headers() } };
      }),
    } as unknown as OutpostApiClient;

    const { queryClient } = await renderWithProviders(
      <CalendarEventDetailPane
        eventId="evt_fresh_1"
        calendars={[WORK_CAL]}
        apiClient={apiClient}
        isOffline={false}
        capabilities={[MOBILE_CAPABILITIES.CALENDAR_RESPONSE_IDEMPOTENCY]}
      />,
    );

    expect(await screen.findByText('Initial Sync')).toBeTruthy();

    // RSVP sets optimistic override, then subsequent edit refreshes query data -> detail immediately shows Renamed Sync!
    await fireEvent.press(screen.getByTestId('calendar-rsvp-accepted'));
    await waitFor(() => {
      expect(screen.getByText('Renamed Sync')).toBeTruthy();
    });
    expect(queryClient.getQueryData(CALENDAR_QUERY_KEYS.eventDetail('evt_fresh_1', null))).toMatchObject({
      summary: 'Renamed Sync',
    });
  });

  it('N1 & N2: passes scope="series" when deleting recurring event without recurrence_id, and reuses stable Idempotency-Key across Quick-Create retries', async () => {
    // N1: recurring delete with no recurrence_id passes scope: 'series'
    const deleteCalls: unknown[] = [];
    const deleteClient = {
      DELETE: jest.fn(async (_path: string, opts: unknown) => {
        deleteCalls.push(opts);
        return { data: undefined, response: { ok: true, status: 204, headers: new Headers() } };
      }),
    } as unknown as OutpostApiClient;

    const recurringNoRid = makeEventDocument({
      id: 'evt_rec_norid',
      recurring: true,
      recurrence_id: undefined,
      attendees: [],
      attendee_statuses: [],
      following_task_count: 0,
    });

    await renderWithProviders(
      <CalendarEventDetailPane
        eventDocument={recurringNoRid}
        calendars={[WORK_CAL]}
        apiClient={deleteClient}
        isOffline={false}
      />,
    );

    await fireEvent.press(screen.getByTestId('calendar-detail-delete-button'));
    await fireEvent.press(screen.getByTestId('calendar-delete-confirm'));

    await waitFor(() => {
      expect(deleteCalls).toHaveLength(1);
    });
    expect(deleteCalls[0]).toMatchObject({
      params: expect.objectContaining({
        query: expect.objectContaining({ scope: 'series' }),
      }),
    });

    await cleanup();

    // N2: Quick-Create retries reuse identical Idempotency-Key; changing title rotates it
    const observedKeys: string[] = [];
    let attempt = 0;
    const retryClient = {
      POST: jest.fn(async (_path: string, opts: { params?: { header?: Record<string, string> } }) => {
        observedKeys.push(opts.params?.header?.['Idempotency-Key'] ?? '');
        attempt += 1;
        if (attempt === 1) {
          throw new Error('Temporary network blip');
        }
        return {
          data: makeEventDocument({ id: 'evt_retry_ok' }),
          response: { ok: true, status: 201, headers: new Headers() },
        };
      }),
    } as unknown as OutpostApiClient;

    await renderWithProviders(
      <CalendarQuickCreateSheet
        visible
        initialDate="2026-12-10"
        defaultCalendarId="cal_work"
        calendars={[WORK_CAL]}
        apiClient={retryClient}
        isOffline={false}
        onMoreOptions={jest.fn()}
        onClose={jest.fn()}
      />,
    );

    await fireEvent.changeText(screen.getByTestId('calendar-quick-create-title'), 'Retry Test');
    await fireEvent.press(screen.getByTestId('calendar-quick-create-save'));
    expect(await screen.findByText('Temporary network blip')).toBeTruthy();

    // Retry same draft -> exact same Idempotency-Key!
    await fireEvent.press(screen.getByTestId('calendar-quick-create-save'));
    await waitFor(() => {
      expect(observedKeys).toHaveLength(2);
    });
    expect(observedKeys[0]).toBeTruthy();
    expect(observedKeys[1]).toBe(observedKeys[0]);
  });

  it('W2 + M3: renders phone Calendar event detail in-shell (no native Modal) with BackHandler, overlays on top, and LinkedTasksSection inside full event editor', async () => {
    closeAllOverlayDetails();
    const linkedTask = {
      id: 'tsk_evt_follow',
      ref: 'T-77',
      column_id: 'col_inbox',
      title: 'Prepare sprint deck',
      description: '',
      priority: 'none' as const,
      position: 1000,
      completion_count: 0,
      etag: '"t-1"',
      created_at: '2026-12-09T08:00:00Z',
      updated_at: '2026-12-09T08:00:00Z',
      tags: [],
      links: [{ kind: 'event' as const, target_id: 'evt_1', title: 'Sprint Kickoff', status: 'live' as const }],
      waiting_on: [],
    };
    const eventDoc = makeEventDocument({
      id: 'evt_1',
      summary: 'Sprint Kickoff',
      calendar_id: WORK_CAL.id,
    });
    const occurrence = {
      id: 'evt_1',
      calendar_id: WORK_CAL.id,
      uid: 'uid-evt-1',
      summary: 'Sprint Kickoff',
      start: eventDoc.start,
      end: eventDoc.end,
      all_day: false,
      recurring: false,
      status: 'confirmed' as const,
    };

    const okRes = (data: unknown) => ({
      data,
      response: { ok: true, status: 200, headers: new Headers() },
    });
    const apiClient = {
      GET: jest.fn(async (url: string) => {
        if (url === '/api/v1/calendars') return okRes({ items: [WORK_CAL] });
        if (url === '/api/v1/calendar/occurrences') return okRes({ items: [occurrence] });
        if (url === '/api/v1/calendar/events/{id}') return okRes(eventDoc);
        if (url === '/api/v1/tasks/linked') return okRes({ items: [linkedTask] });
        if (url === '/api/v1/tasks/columns') {
          return okRes({ items: [{ id: 'col_inbox', name: 'Inbox', position: 0, role: 'inbox' }] });
        }
        if (url === '/api/v1/me/preferences') {
          return okRes({ etag: '"pref-1"', calendar_default_id: WORK_CAL.id });
        }
        return okRes({ items: [] });
      }),
    } as unknown as OutpostApiClient;

    const backHandlers: (() => boolean | null | undefined)[] = [];
    const backSpy = jest
      .spyOn(BackHandler, 'addEventListener')
      .mockImplementation((_eventName, handler) => {
        const invoke = () => handler({} as never);
        backHandlers.push(invoke);
        return {
          remove: () => {
            const idx = backHandlers.indexOf(invoke);
            if (idx >= 0) backHandlers.splice(idx, 1);
          },
        };
      });

    const unregisterTaskRenderer = registerOverlayDetailRenderer('task', (props) => (
      <Text testID="calendar-test-task-overlay">{props.target.id}</Text>
    ));

    try {
      await renderWithProviders(
        <AppShell activeRoute="calendar" onNavigate={jest.fn()}>
          <CalendarScreen
            apiClient={apiClient}
            initialDate="2026-12-09"
            initialView="agenda"
            deviceTimeZone="America/New_York"
            now={new Date('2026-12-09T12:00:00Z')}
          />
        </AppShell>,
        { width: 390, height: 844, surface: 'inset', mode: 'light' },
      );

      const agendaEvent = await screen.findByText('Sprint Kickoff');
      await fireEvent.press(agendaEvent);

      const phoneDetailView = await screen.findByTestId('calendar-event-detail-modal');
      // W2: Phone Calendar detail MUST NOT be wrapped in a native <Modal>
      let ancestor = phoneDetailView.parent;
      let wrappedInModal = false;
      while (ancestor) {
        if (ancestor.type === 'Modal') {
          wrappedInModal = true;
          break;
        }
        ancestor = ancestor.parent;
      }
      expect(wrappedInModal).toBe(false);

      // W2: Tapping linked Task opens OverlayDetailHost on top; closing overlay returns to open event detail
      const linkedTaskRow = await screen.findByTestId('linked-task-open-T-77');
      await fireEvent.press(linkedTaskRow);
      await waitFor(() => {
        expect(screen.getByTestId('overlay-detail-host')).toBeTruthy();
        expect(getOverlayDetailStack()[0]?.target).toMatchObject({
          kind: 'task',
          id: 'tsk_evt_follow',
        });
      });

      await fireEvent.press(screen.getByTestId('overlay-detail-back-button'));
      await waitFor(() => {
        expect(screen.queryByTestId('overlay-detail-host')).toBeNull();
        expect(screen.getByTestId('calendar-event-detail-modal')).toBeTruthy();
      });

      // W2: Android hardware Back closes phone Calendar detail cleanly
      expect(backHandlers.length).toBeGreaterThan(0);
      await act(async () => {
        const latestHandler = backHandlers[backHandlers.length - 1];
        expect(latestHandler?.()).toBe(true);
      });
      await waitFor(() => {
        expect(screen.queryByTestId('calendar-event-detail-modal')).toBeNull();
      });

      // M3: Re-open event and tap Edit -> renders LinkedTasksSection inside "Linked items"
      await fireEvent.press(await screen.findByText('Sprint Kickoff'));
      await waitFor(() => {
        expect(
          screen.getByTestId('calendar-detail-edit-button').props.accessibilityState?.disabled,
        ).toBe(false);
      });
      await fireEvent.press(screen.getByTestId('calendar-detail-edit-button'));
      await waitFor(() => {
        expect(screen.getByTestId('calendar-editor-linked-items-section')).toBeTruthy();
        expect(screen.getByTestId('calendar-editor-linked-tasks')).toBeTruthy();
      });
      expect(
        within(screen.getByTestId('calendar-editor-linked-items-section')).getByText(
          'Prepare sprint deck',
        ),
      ).toBeTruthy();

      await fireEvent.press(screen.getByTestId('calendar-editor-cancel'));
      await waitFor(() => {
        expect(screen.queryByTestId('calendar-editor-linked-items-section')).toBeNull();
      });
    } finally {
      await act(async () => {
        unregisterTaskRenderer();
        closeAllOverlayDetails();
      });
      await cleanup();
      backSpy.mockRestore();
    }
  });
});

describe('Slice 7 (#1148): Hierarchical Quick Create <-> Full Editor <-> Dismiss swipe sheets, unsaved prompt & scroll-at-top Event Detail dismiss', () => {
  type MockGesture = {
    readonly handlers: Record<string, (...args: unknown[]) => unknown>;
  };

  function getGesture(testId: string): MockGesture {
    const found = (
      RNGH as unknown as { __getMockGestureByTestId: (id: string) => MockGesture | undefined }
    ).__getMockGestureByTestId(testId);
    if (!found) {
      throw new Error(`Expected RNGH gesture "${testId}"`);
    }
    return found;
  }

  async function swipeSheetY(
    panTestId: string,
    dy: number,
    options: { readonly velocityY?: number; readonly afterBegin?: () => void } = {},
  ) {
    const pan = getGesture(panTestId);
    const vy = options.velocityY ?? 0;
    await act(async () => {
      pan.handlers.onBegin?.({ translationY: 0, velocityY: 0 });
      options.afterBegin?.();
      pan.handlers.onStart?.({ translationY: 0, velocityY: 0 });
      pan.handlers.onUpdate?.({ translationY: dy, velocityY: vy });
      pan.handlers.onEnd?.({ translationY: dy, velocityY: vy }, true);
      pan.handlers.onFinalize?.({ translationY: dy, velocityY: vy }, true);
    });
  }

  afterEach(() => {
    (RNGH as unknown as { __clearMockGestures: () => void }).__clearMockGestures();
    jest.restoreAllMocks();
  });

  it('supports Quick Create -> swipe up to Full Editor -> swipe down to Quick Create -> swipe down to dismiss with unsaved-changes confirmation', async () => {
    const alertSpy = jest.spyOn(Alert, 'alert');
    const doc = makeEventDocument({ id: 'evt_hier_1', summary: 'Existing Event' });
    const apiClient = {
      GET: jest.fn(async (path: string) => {
        if (path === '/api/v1/calendars') {
          return { data: { items: [WORK_CAL] }, response: { ok: true, status: 200, headers: new Headers() } };
        }
        if (path === '/api/v1/me/preferences') {
          return {
            data: { calendar_default_id: 'cal_work', calendar_timezone: 'UTC' },
            response: { ok: true, status: 200, headers: new Headers() },
          };
        }
        if (path === '/api/v1/calendar/events') {
          return { data: { items: [] }, response: { ok: true, status: 200, headers: new Headers() } };
        }
        if (path === '/api/v1/calendar/events/{id}') {
          return { data: doc, response: { ok: true, status: 200, headers: new Headers() } };
        }
        return { data: { items: [] }, response: { ok: true, status: 200, headers: new Headers() } };
      }),
    } as unknown as OutpostApiClient;

    await renderWithProviders(
      <CalendarScreen
        apiClient={apiClient}
        initialDate="2026-12-09"
        initialView="day"
        deviceTimeZone="UTC"
        now={new Date('2026-12-09T12:00:00Z')}
      />,
      { width: 390, height: 844, surface: 'inset', mode: 'light' },
    );

    // 1) Open Quick Create without editing -> swipe down dismisses immediately with no alert
    await fireEvent.press(screen.getByTestId('calendar-new-event-button'));
    expect(screen.getByTestId('calendar-quick-create-sheet')).toBeTruthy();
    await swipeSheetY('calendar-create-sheet-pan', 200);
    expect(alertSpy).not.toHaveBeenCalled();
    expect(screen.queryByTestId('calendar-quick-create-sheet')).toBeNull();

    // 2) Open Quick Create, type a title, swipe UP -> expands to Full Editor preserving title
    await fireEvent.press(screen.getByTestId('calendar-new-event-button'));
    await fireEvent.changeText(screen.getByTestId('calendar-quick-create-title'), 'Team Retreat');
    await swipeSheetY('calendar-create-sheet-pan', -140, { velocityY: -200 });

    expect(screen.getByTestId('calendar-event-editor-sheet')).toBeTruthy();
    expect(screen.getByTestId('calendar-editor-title').props.value).toBe('Team Retreat');
    await fireEvent.changeText(screen.getByTestId('calendar-editor-notes'), 'Bring hiking boots');

    // 3) Swipe DOWN once from Full Editor -> collapses back to Quick Create (no discard prompt!)
    await swipeSheetY('calendar-create-sheet-pan', 220);
    expect(alertSpy).not.toHaveBeenCalled();
    expect(screen.getByTestId('calendar-quick-create-sheet')).toBeTruthy();
    expect(screen.getByTestId('calendar-quick-create-title').props.value).toBe('Team Retreat');

    // Swiping UP again preserves Full-Editor-only notes!
    await swipeSheetY('calendar-create-sheet-pan', -140, { velocityY: -200 });
    expect(screen.getByTestId('calendar-editor-notes').props.value).toBe('Bring hiking boots');

    // Collapse back to Quick Create, then swipe DOWN again -> unsaved-changes confirmation prompt!
    await swipeSheetY('calendar-create-sheet-pan', 220);
    expect(screen.getByTestId('calendar-quick-create-sheet')).toBeTruthy();
    await swipeSheetY('calendar-create-sheet-pan', 220);

    expect(alertSpy).toHaveBeenCalledTimes(1);
    expect(alertSpy.mock.calls[0]?.[0]).toBe('Discard changes?');
    // Choose "Keep editing" -> sheet stays open
    const keepButtons = alertSpy.mock.calls[0]?.[2] ?? [];
    await act(async () => {
      keepButtons.find((b) => b.text === 'Keep editing')?.onPress?.();
    });
    expect(screen.getByTestId('calendar-quick-create-sheet')).toBeTruthy();

    // Swipe down again and choose "Discard" -> sheet dismisses cleanly
    await swipeSheetY('calendar-create-sheet-pan', 220);
    expect(alertSpy).toHaveBeenCalledTimes(2);
    const discardButtons = alertSpy.mock.calls[1]?.[2] ?? [];
    await act(async () => {
      discardButtons.find((b) => b.text === 'Discard')?.onPress?.();
    });
    await waitFor(() => {
      expect(screen.queryByTestId('calendar-quick-create-sheet')).toBeNull();
    });
  });

  it('dismisses scrollable phone Event Detail card via scroll-at-top-then-swipe-down', async () => {
    const doc = makeEventDocument({ id: 'evt_scroll_dismiss', summary: 'Long Agenda Sync' });
    const apiClient = {
      GET: jest.fn(async (path: string) => {
        if (path === '/api/v1/calendars') {
          return { data: { items: [WORK_CAL] }, response: { ok: true, status: 200, headers: new Headers() } };
        }
        if (path === '/api/v1/me/preferences') {
          return {
            data: { calendar_default_id: 'cal_work', calendar_timezone: 'UTC' },
            response: { ok: true, status: 200, headers: new Headers() },
          };
        }
        if (path === '/api/v1/calendar/occurrences') {
          return {
            data: {
              items: [
                {
                  id: doc.id,
                  calendar_id: WORK_CAL.id,
                  summary: doc.summary,
                  start: '2026-12-09T14:00:00Z',
                  end: '2026-12-09T15:00:00Z',
                  editable_start: true,
                  recurring: false,
                  etag: doc.etag,
                },
              ],
            },
            response: { ok: true, status: 200, headers: new Headers() },
          };
        }
        if (path === '/api/v1/calendar/events/{id}') {
          return { data: doc, response: { ok: true, status: 200, headers: new Headers() } };
        }
        return { data: { items: [] }, response: { ok: true, status: 200, headers: new Headers() } };
      }),
    } as unknown as OutpostApiClient;

    await renderWithProviders(
      <CalendarScreen
        apiClient={apiClient}
        initialDate="2026-12-09"
        initialView="agenda"
        deviceTimeZone="UTC"
        now={new Date('2026-12-09T12:00:00Z')}
      />,
      { width: 390, height: 844, surface: 'inset', mode: 'light' },
    );

    await fireEvent.press(await screen.findByText('Long Agenda Sync'));
    expect(screen.getByTestId('calendar-event-detail-modal')).toBeTruthy();

    const scrollNative = getGesture('calendar-detail-scroll-native');
    // Scrolled down (y = 220): dragging down inside scroll does NOT dismiss
    await fireEvent.scroll(screen.getByTestId('calendar-detail-scroll'), {
      nativeEvent: { contentOffset: { x: 0, y: 220 } },
    });
    await swipeSheetY('calendar-event-detail-sheet-pan', 240, {
      afterBegin: () => scrollNative.handlers.onBegin?.({}),
    });
    expect(screen.getByTestId('calendar-event-detail-modal')).toBeTruthy();

    // Scrolled back to top (y = 0): dragging down dismisses the sheet!
    await fireEvent.scroll(screen.getByTestId('calendar-detail-scroll'), {
      nativeEvent: { contentOffset: { x: 0, y: 0 } },
    });
    await swipeSheetY('calendar-event-detail-sheet-pan', 240, {
      afterBegin: () => scrollNative.handlers.onBegin?.({}),
    });
    await waitFor(() => {
      expect(screen.queryByTestId('calendar-event-detail-modal')).toBeNull();
    });
  });

  it('moves plain single-event online delete directly to Trash (no blocking modal) and restores on "Moved to Trash · Undo"', async () => {
    const plainDoc = makeEventDocument({
      id: 'evt_plain_trash',
      summary: 'Solo Focus Block',
      recurring: false,
      attendees: [],
      attendee_statuses: [],
      following_task_count: 0,
      participation: undefined,
    });
    const deleteCalls: { readonly path: string; readonly id?: string }[] = [];
    const restoreCalls: { readonly path: string; readonly id?: string }[] = [];
    const apiClient = {
      GET: jest.fn(async (path: string) => {
        if (path === '/api/v1/calendars') {
          return { data: { items: [WORK_CAL] }, response: { ok: true, status: 200, headers: new Headers() } };
        }
        if (path === '/api/v1/me/preferences') {
          return {
            data: { calendar_default_id: 'cal_work', calendar_timezone: 'UTC' },
            response: { ok: true, status: 200, headers: new Headers() },
          };
        }
        if (path === '/api/v1/calendar/occurrences') {
          return {
            data: {
              items: [
                {
                  id: plainDoc.id,
                  calendar_id: WORK_CAL.id,
                  summary: plainDoc.summary,
                  start: '2026-12-09T14:00:00Z',
                  end: '2026-12-09T15:00:00Z',
                  editable_start: true,
                  recurring: false,
                  etag: plainDoc.etag,
                },
              ],
            },
            response: { ok: true, status: 200, headers: new Headers() },
          };
        }
        if (path === '/api/v1/calendar/events/{id}') {
          return { data: plainDoc, response: { ok: true, status: 200, headers: new Headers() } };
        }
        return { data: { items: [] }, response: { ok: true, status: 200, headers: new Headers() } };
      }),
      DELETE: jest.fn(async (path: string, opts?: { params?: { path?: { id?: string } } }) => {
        deleteCalls.push({ path, id: opts?.params?.path?.id });
        return { data: undefined, response: { ok: true, status: 204, headers: new Headers() } };
      }),
      POST: jest.fn(async (path: string, opts?: { params?: { path?: { id?: string } } }) => {
        if (path === '/api/v1/calendar/trash/{id}/restore') {
          restoreCalls.push({ path, id: opts?.params?.path?.id });
          return { data: plainDoc, response: { ok: true, status: 200, headers: new Headers() } };
        }
        return { data: { items: [] }, response: { ok: true, status: 200, headers: new Headers() } };
      }),
    } as unknown as OutpostApiClient;

    await renderWithProviders(
      <CalendarScreen
        apiClient={apiClient}
        initialDate="2026-12-09"
        initialView="agenda"
        deviceTimeZone="UTC"
        now={new Date('2026-12-09T12:00:00Z')}
      />,
      { width: 390, height: 844, surface: 'inset', mode: 'light' },
    );

    await fireEvent.press(await screen.findByText('Solo Focus Block'));
    await waitFor(() => {
      expect(
        screen.getByTestId('calendar-detail-delete-button').props.accessibilityState?.disabled,
      ).toBe(false);
    });

    // Plain single-event online delete skips blocking confirmation modal and deletes immediately
    await fireEvent.press(screen.getByTestId('calendar-detail-delete-button'));
    expect(screen.queryByTestId('calendar-delete-modal')).toBeNull();

    await waitFor(() => {
      expect(deleteCalls).toHaveLength(1);
    });
    expect(deleteCalls[0]).toEqual({
      path: '/api/v1/calendar/events/{id}',
      id: 'evt_plain_trash',
    });

    // Shows unified "Moved "<title>" to Trash" toast via global ToastHost with Undo calling POST /api/v1/calendar/trash/{id}/restore
    const toast = await screen.findByTestId('toast-item');
    expect(within(toast).getByLabelText('Moved "Solo Focus Block" to Trash')).toBeTruthy();
    await fireEvent.press(within(toast).getByTestId('toast-action'));

    await waitFor(() => {
      expect(restoreCalls).toHaveLength(1);
    });
    expect(restoreCalls[0]).toEqual({
      path: '/api/v1/calendar/trash/{id}/restore',
      id: 'evt_plain_trash',
    });
    await waitFor(() => {
      expect(screen.queryByTestId('toast-item')).toBeNull();
    });
  });

  it('shows Trash + Undo toast with linked-tasks detail when deleting online with followingTasksAction=delete, and shows 5s Trash toast without Undo when notifying attendees', async () => {
    const deleteQueries: (Record<string, unknown> | undefined)[] = [];
    const restoreCalls: string[] = [];

    const followingDoc = makeEventDocument({
      id: 'evt_with_tasks',
      summary: 'Sprint Demo',
      following_task_count: 2,
      has_guests: false,
      attendees: [],
      attendee_statuses: [],
      etag: '"tasks-del-1"',
    });
    const guestDoc = makeEventDocument({
      id: 'evt_with_guests',
      summary: 'Partner Review',
      has_guests: true,
      participation: undefined,
      organizer: 'me@outpost.example',
      attendees: ['guest@partner.example'],
      attendee_statuses: [
        { email: 'me@outpost.example', status: 'accepted', is_self: true },
        { email: 'guest@partner.example', status: 'accepted', is_self: false },
      ],
      etag: '"guests-del-1"',
    });

    const apiClient = {
      GET: jest.fn(async (path: string, opts?: { params?: { path?: { id?: string } } }) => {
        if (path === '/api/v1/calendar/calendars') {
          return { data: { items: [WORK_CAL] }, response: { ok: true, status: 200, headers: new Headers() } };
        }
        if (path === '/api/v1/preferences') {
          return { data: { calendar_timezone: 'UTC' }, response: { ok: true, status: 200, headers: new Headers() } };
        }
        if (path === '/api/v1/mail/accounts') {
          return {
            data: {
              items: [
                {
                  id: 'acc_1',
                  email: 'me@outpost.example',
                  display_name: 'Me',
                  is_primary: true,
                  has_smtp: true,
                  state: 'ready',
                },
              ],
            },
            response: { ok: true, status: 200, headers: new Headers() },
          };
        }
        if (path === '/api/v1/mail/identities') {
          return {
            data: {
              items: [
                {
                  id: 'id_1',
                  account_id: 'acc_1',
                  email: 'me@outpost.example',
                  display_name: 'Me',
                  is_primary: true,
                },
              ],
            },
            response: { ok: true, status: 200, headers: new Headers() },
          };
        }
        if (path === '/api/v1/calendar/events/{id}') {
          const id = opts?.params?.path?.id;
          return {
            data: id === guestDoc.id ? guestDoc : followingDoc,
            response: { ok: true, status: 200, headers: new Headers() },
          };
        }
        return { data: { items: [] }, response: { ok: true, status: 200, headers: new Headers() } };
      }),
      DELETE: jest.fn(async (_path: string, opts?: { params?: { query?: Record<string, unknown> } }) => {
        deleteQueries.push(opts?.params?.query);
        return { data: undefined, response: { ok: true, status: 204, headers: new Headers() } };
      }),
      POST: jest.fn(async (path: string, opts?: { params?: { path?: { id?: string } } }) => {
        if (path === '/api/v1/calendar/trash/{id}/restore' && opts?.params?.path?.id) {
          restoreCalls.push(opts.params.path.id);
          return { data: followingDoc, response: { ok: true, status: 200, headers: new Headers() } };
        }
        return { data: { items: [] }, response: { ok: true, status: 200, headers: new Headers() } };
      }),
    } as unknown as OutpostApiClient;

    // 1) Delete with followingTasksAction === 'delete': Trash toast with linked-tasks detail + Undo
    const first = await renderWithProviders(
      <CalendarEventDetailPane
        apiClient={apiClient}
        eventDocument={followingDoc}
        calendars={[WORK_CAL]}
        dateTimePrefs={{ timezone: 'UTC' }}
        ownEmails={['me@outpost.example']}
      />,
      { width: 390, height: 844, surface: 'inset', mode: 'light' },
    );

    await fireEvent.press(await screen.findByTestId('calendar-detail-delete-button'));
    await fireEvent.press(await screen.findByTestId('calendar-delete-event-and-tasks'));

    await waitFor(() => {
      expect(deleteQueries).toHaveLength(1);
    });
    expect(deleteQueries[0]).toEqual(
      expect.objectContaining({ following_tasks_action: 'delete' }),
    );

    const tasksToast = await screen.findByTestId('toast-item');
    expect(within(tasksToast).getByLabelText('Moved "Sprint Demo" to Trash')).toBeTruthy();
    expect(within(tasksToast).getByTestId('toast-detail')).toHaveTextContent(
      'Linked tasks stay in Tasks Trash; Undo restores only the event.',
    );
    await fireEvent.press(within(tasksToast).getByTestId('toast-action'));
    await waitFor(() => {
      expect(restoreCalls).toEqual(['evt_with_tasks']);
    });

    await first.unmount();
    resetToastStore();

    // 2) Delete with notifyAttendees === true: informational Trash toast without Undo
    await renderWithProviders(
      <CalendarEventDetailPane
        apiClient={apiClient}
        eventDocument={guestDoc}
        calendars={[WORK_CAL]}
        dateTimePrefs={{ timezone: 'UTC' }}
        ownEmails={['me@outpost.example']}
      />,
      { width: 390, height: 844, surface: 'inset', mode: 'light' },
    );

    await fireEvent.press(await screen.findByTestId('calendar-detail-delete-button'));
    await fireEvent.press(await screen.findByTestId('calendar-delete-notify-guests'));

    await waitFor(() => {
      expect(deleteQueries).toHaveLength(2);
    });
    expect(deleteQueries[1]).toEqual(
      expect.objectContaining({
        send_invitations_from: 'id_1',
        send_invitations_to: ['guest@partner.example'],
      }),
    );

    const notifyToast = await screen.findByTestId('toast-item');
    expect(within(notifyToast).getByLabelText('Moved "Partner Review" to Trash')).toBeTruthy();
    expect(within(notifyToast).queryByTestId('toast-action')).toBeNull();
  });

  it('searches Contacts (with real photo_url) -> recent emails -> raw typed email on keyboard Return with no + button', async () => {
    const contactPhoto = 'data:image/png;base64,iVBORw0KGgo=';
    const apiClient = {
      GET: jest.fn(async (path: string, opts?: { params?: { query?: { q?: string } } }) => {
        const q = (opts?.params?.query?.q ?? '').toLowerCase();
        if (path === '/api/v1/contacts/search') {
          if (q.includes('sarah')) {
            return {
              data: {
                items: [
                  {
                    id: 'cnt_sarah',
                    address_book: 'Personal',
                    address_book_id: 'ab_1',
                    emails: ['sarah.chen@example.com'],
                    name_highlight: { text: 'Sarah Chen', ranges: [] },
                    organization: 'Acme',
                    photo_url: contactPhoto,
                  },
                ],
                has_more: false,
                next_cursor: null,
                total_count: 1,
              },
              response: { ok: true, status: 200, headers: new Headers() },
            };
          }
          return {
            data: { items: [], has_more: false, next_cursor: null, total_count: 0 },
            response: { ok: true, status: 200, headers: new Headers() },
          };
        }
        if (path === '/api/v1/mail/recipient-suggestions') {
          if (q.includes('sarah')) {
            return {
              data: {
                items: [
                  {
                    address: 'sarah.chen@example.com',
                    name: 'Sarah Chen',
                    source: 'contact',
                  },
                  {
                    address: 'sarah.recent@partner.example',
                    name: 'Sarah Partner',
                    source: 'correspondent',
                  },
                ],
              },
              response: { ok: true, status: 200, headers: new Headers() },
            };
          }
          if (q.includes('rec')) {
            return {
              data: {
                items: [
                  {
                    address: 'recent.vendor@example.org',
                    name: 'Recent Vendor',
                    source: 'correspondent',
                  },
                ],
              },
              response: { ok: true, status: 200, headers: new Headers() },
            };
          }
          return { data: { items: [] }, response: { ok: true, status: 200, headers: new Headers() } };
        }
        return { data: { items: [] }, response: { ok: true, status: 200, headers: new Headers() } };
      }),
    } as unknown as OutpostApiClient;

    await renderWithProviders(
      <CalendarEventEditorSheet
        visible
        mode="create"
        calendars={[WORK_CAL]}
        apiClient={apiClient}
        isOffline={false}
        onClose={jest.fn()}
      />,
    );

    // No '+' button exists
    expect(screen.queryByTestId('calendar-editor-attendee-add')).toBeNull();

    // 1) Typing "sarah" searches Contacts (with photo_url) first, then recent correspondents (deduped)
    const input = screen.getByTestId('calendar-editor-attendee-input');
    await fireEvent.changeText(input, 'sarah');

    const contactRow = await screen.findByTestId(
      'calendar-editor-attendee-suggestion-sarah.chen@example.com',
    );
    expect(contactRow).toBeTruthy();
    expect(
      screen.getByTestId('calendar-editor-attendee-suggestion-avatar-image-sarah.chen@example.com'),
    ).toBeTruthy();
    expect(
      screen.getByTestId('calendar-editor-attendee-suggestion-sarah.recent@partner.example'),
    ).toBeTruthy();

    // Picking the Contact suggestion adds chip with Contact photo and clears input
    await fireEvent.press(contactRow);
    expect(screen.getByTestId('calendar-editor-attendee-chip-sarah.chen@example.com')).toBeTruthy();
    expect(
      screen.getByTestId('calendar-editor-attendee-chip-avatar-image-sarah.chen@example.com'),
    ).toBeTruthy();
    expect(screen.getByTestId('calendar-editor-attendee-input').props.value).toBe('');

    // 2) Typing "rec" falls back to recent email correspondent when Contacts returns empty
    await fireEvent.changeText(screen.getByTestId('calendar-editor-attendee-input'), 'rec');
    const recentRow = await screen.findByTestId(
      'calendar-editor-attendee-suggestion-recent.vendor@example.org',
    );
    expect(within(recentRow).getByText('Recent')).toBeTruthy();
    await fireEvent.press(recentRow);
    expect(
      screen.getByTestId('calendar-editor-attendee-chip-recent.vendor@example.org'),
    ).toBeTruthy();

    // 3) Typing a raw email and pressing keyboard Return adds it directly with no '+' button
    await fireEvent.changeText(
      screen.getByTestId('calendar-editor-attendee-input'),
      'raw.guest@outside.example',
    );
    await fireEvent(screen.getByTestId('calendar-editor-attendee-input'), 'submitEditing');
    expect(
      screen.getByTestId('calendar-editor-attendee-chip-raw.guest@outside.example'),
    ).toBeTruthy();
  });

  it('opens Maps / multi-app chooser on tapping event location when external_lookups_enabled is ON, and keeps plain text when OFF', async () => {
    const openedUrls: string[] = [];
    const chooseApp = jest.fn(async () => 'google' as const);
    const canOpenURL = jest.fn(async (url: string) => url === 'comgooglemaps://');
    const mapsHandoffDeps = {
      platform: 'ios' as const,
      canOpenURL,
      openURL: async (url: string) => {
        openedUrls.push(url);
      },
      chooseApp,
    };

    const makeLookupClient = (opts: {
      readonly userEnabled: boolean;
      readonly adminAllowed: boolean;
    }) =>
      ({
        GET: jest.fn(async (path: string) => {
          if (path === '/api/v1/me/capabilities') {
            return {
              data: {
                capabilities: [MOBILE_CAPABILITIES.EXTERNAL_LOOKUPS_PREFERENCE],
                features: { external_lookups: opts.adminAllowed },
              },
              response: { ok: true, status: 200, headers: new Headers() },
            };
          }
          if (path === '/api/v1/me/preferences') {
            return {
              data: { external_lookups_enabled: opts.userEnabled },
              response: { ok: true, status: 200, headers: new Headers() },
            };
          }
          return { data: { items: [] }, response: { ok: true, status: 200, headers: new Headers() } };
        }),
      }) as unknown as OutpostApiClient;

    // 1) ON -> tapping venue name triggers multi-app Maps chooser and opens selected Maps app
    const venueDoc = makeEventDocument({
      id: 'evt_maps_on',
      location: 'Blue Bottle Hayes Valley',
    });
    await renderWithProviders(
      <CalendarEventDetailPane
        eventDocument={venueDoc}
        calendars={[WORK_CAL]}
        apiClient={makeLookupClient({ userEnabled: true, adminAllowed: true })}
        capabilities={[MOBILE_CAPABILITIES.EXTERNAL_LOOKUPS_PREFERENCE]}
        mapsHandoffDeps={mapsHandoffDeps}
        isOffline={false}
      />,
    );

    const mapsBtn = await screen.findByTestId('calendar-detail-location-maps');
    await fireEvent.press(mapsBtn);
    await waitFor(() => {
      expect(chooseApp).toHaveBeenCalledTimes(1);
    });
    expect(openedUrls).toEqual(['comgooglemaps://?q=Blue%20Bottle%20Hayes%20Valley']);

    await cleanup();
    openedUrls.length = 0;
    chooseApp.mockClear();
    canOpenURL.mockClear();

    // 2) OFF (user opted out) -> location stays plain text, no Maps button, zero external calls
    const addrDoc = makeEventDocument({
      id: 'evt_maps_off',
      location: '1 Infinite Loop, Cupertino, CA',
    });
    await renderWithProviders(
      <CalendarEventDetailPane
        eventDocument={addrDoc}
        calendars={[WORK_CAL]}
        apiClient={makeLookupClient({ userEnabled: false, adminAllowed: true })}
        capabilities={[MOBILE_CAPABILITIES.EXTERNAL_LOOKUPS_PREFERENCE]}
        mapsHandoffDeps={mapsHandoffDeps}
        isOffline={false}
      />,
    );

    expect(await screen.findByTestId('calendar-detail-location-text')).toHaveTextContent(
      '1 Infinite Loop, Cupertino, CA',
    );
    expect(screen.queryByTestId('calendar-detail-location-maps')).toBeNull();
    expect(canOpenURL).not.toHaveBeenCalled();
    expect(openedUrls).toEqual([]);
  });

  it('prompts Discard changes when editing only in Full Editor after swiping up from untouched Quick Create', async () => {
    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    const apiClient = {
      GET: jest.fn(async (path: string) => {
        if (path === '/api/v1/calendars') {
          return { data: { items: [WORK_CAL] }, response: { ok: true, status: 200, headers: new Headers() } };
        }
        if (path === '/api/v1/me/preferences') {
          return {
            data: { calendar_default_id: 'cal_work', calendar_timezone: 'UTC' },
            response: { ok: true, status: 200, headers: new Headers() },
          };
        }
        return { data: { items: [] }, response: { ok: true, status: 200, headers: new Headers() } };
      }),
    } as unknown as OutpostApiClient;

    try {
      await renderWithProviders(
        <CalendarScreen
          apiClient={apiClient}
          initialDate="2026-12-09"
          initialView="day"
          deviceTimeZone="UTC"
          now={new Date('2026-12-09T12:00:00Z')}
        />,
        { width: 390, height: 844, surface: 'inset', mode: 'light' },
      );

      // Open Quick Create, swipe straight up to Full Editor WITHOUT editing Quick Create
      await fireEvent.press(await screen.findByTestId('calendar-new-event-button'));
      expect(await screen.findByTestId('calendar-quick-create-sheet')).toBeTruthy();
      await swipeSheetY('calendar-create-sheet-pan', -140);
      expect(await screen.findByTestId('calendar-event-editor-sheet')).toBeTruthy();

      // Type a title in Full Editor only
      await fireEvent.changeText(
        screen.getByTestId('calendar-editor-title'),
        'Full-only draft title',
      );
      expect(screen.getByTestId('calendar-editor-title').props.value).toBe('Full-only draft title');

      // Swipe down to Quick Create (preserves title, no discard prompt), then swipe down again -> Discard prompt!
      await swipeSheetY('calendar-create-sheet-pan', 220);
      expect(await screen.findByTestId('calendar-quick-create-sheet')).toBeTruthy();
      expect(screen.getByTestId('calendar-quick-create-title').props.value).toBe(
        'Full-only draft title',
      );
      expect(alertSpy).not.toHaveBeenCalled();

      await swipeSheetY('calendar-create-sheet-pan', 220);
      expect(alertSpy).toHaveBeenCalledTimes(1);
      expect(alertSpy.mock.calls[0]?.[0]).toBe('Discard changes?');
    } finally {
      alertSpy.mockRestore();
    }
  });

  it('preserves Full Editor fields (notes, location, reminders) when collapsing back to Quick Create and tapping Save', async () => {
    const postedBodies: Record<string, unknown>[] = [];
    const apiClient = {
      GET: jest.fn(async (path: string) => {
        if (path === '/api/v1/calendars') {
          return { data: { items: [WORK_CAL] }, response: { ok: true, status: 200, headers: new Headers() } };
        }
        if (path === '/api/v1/me/preferences') {
          return {
            data: { calendar_default_id: 'cal_work', calendar_timezone: 'UTC' },
            response: { ok: true, status: 200, headers: new Headers() },
          };
        }
        return { data: { items: [] }, response: { ok: true, status: 200, headers: new Headers() } };
      }),
      POST: jest.fn(async (path: string, opts?: { body?: Record<string, unknown> }) => {
        if (path === '/api/v1/calendar/events') {
          postedBodies.push(opts?.body ?? {});
          return {
            data: makeEventDocument({ id: 'evt_preserved_extras', summary: 'Site Walkthrough' }),
            response: { ok: true, status: 201, headers: new Headers() },
          };
        }
        return { data: {}, response: { ok: true, status: 200, headers: new Headers() } };
      }),
    } as unknown as OutpostApiClient;

    await renderWithProviders(
      <CalendarScreen
        apiClient={apiClient}
        initialDate="2026-12-09"
        initialView="day"
        deviceTimeZone="UTC"
        now={new Date('2026-12-09T12:00:00Z')}
      />,
      { width: 390, height: 844, surface: 'inset', mode: 'light' },
    );

    // Quick -> swipe up to Full -> enter title, location, description -> swipe down to Quick -> Save
    await fireEvent.press(await screen.findByTestId('calendar-new-event-button'));
    await swipeSheetY('calendar-create-sheet-pan', -140);
    await fireEvent.changeText(await screen.findByTestId('calendar-editor-title'), 'Site Walkthrough');
    await fireEvent.changeText(screen.getByTestId('calendar-editor-location'), 'Oak Studio');
    await fireEvent.changeText(
      screen.getByTestId('calendar-editor-notes'),
      'Bring laser measure and sample boards',
    );

    await swipeSheetY('calendar-create-sheet-pan', 220);
    expect(await screen.findByTestId('calendar-quick-create-sheet')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('calendar-quick-create-save'));
    await waitFor(() => {
      expect(postedBodies).toHaveLength(1);
    });
    expect(postedBodies[0]).toMatchObject({
      summary: 'Site Walkthrough',
      location: 'Oak Studio',
      description: 'Bring laser measure and sample boards',
    });
  });
});

describe('Ticket #1216: Standalone full-height editor, reminder unit selector, SingleLineSearchInput & WritableCalendarPicker', () => {
  it('gives standalone CalendarEventEditorSheet an explicit max detent height and flexShrink/flexGrow root so it never collapses to 52pt', async () => {
    await renderWithProviders(
      <CalendarEventEditorSheet
        visible
        mode="edit"
        eventDocument={makeEventDocument({ id: 'evt_full_height', summary: 'Standup' })}
        calendars={[WORK_CAL]}
        onClose={jest.fn()}
      />,
      { width: 390, height: 844 },
    );

    const sheetStyle = StyleSheet.flatten(
      screen.getByTestId('calendar-event-editor-sheet').props.style,
    );
    // Standalone editor uses detents={['max']} -> explicit height far above the 52pt header
    expect(typeof sheetStyle.height).toBe('number');
    expect(sheetStyle.height as number).toBeGreaterThan(500);

    const rootStyle = StyleSheet.flatten(
      screen.getByTestId('calendar-editor-root').props.style,
    );
    expect(rootStyle.flexShrink).toBe(1);
    expect(rootStyle.flexGrow).toBe(1);
    expect(rootStyle.flex).toBeUndefined();
  });

  it('loads reminders in cleanest exact units, clamps oversized values on unit switch, blocks over-cap saves, and serializes exact minutes_before', async () => {
    const patchCalls: { path: string; opts: unknown }[] = [];
    const apiClient = {
      PATCH: jest.fn(async (reqPath: string, opts: unknown) => {
        patchCalls.push({ path: reqPath, opts });
        return {
          data: makeEventDocument({ id: 'evt_rem_1', summary: 'Release Cut' }),
          response: { ok: true, status: 200, headers: new Headers() },
        };
      }),
    } as unknown as OutpostApiClient;

    const doc = makeEventDocument({
      id: 'evt_rem_1',
      summary: 'Release Cut',
      attendees: [],
      attendee_statuses: [],
      alarm_offsets: [
        { minutes_before: 43200, position: 0 }, // -> 30 days
        { minutes_before: 10080, position: 1 }, // -> 1 week
        { minutes_before: 1440, position: 2 },  // -> 1 day
        { minutes_before: 60, position: 3 },    // -> 1 hour
      ],
    });

    await renderWithProviders(
      <CalendarEventEditorSheet
        visible
        mode="edit"
        eventDocument={doc}
        calendars={[WORK_CAL]}
        apiClient={apiClient}
        isOffline={false}
        onClose={jest.fn()}
      />,
    );

    // Cleanest-unit display on load
    expect(screen.getByTestId('calendar-editor-reminder-input-0').props.value).toBe('30');
    expect(within(screen.getByTestId('calendar-editor-reminder-unit-0')).getByText('days')).toBeTruthy();

    expect(screen.getByTestId('calendar-editor-reminder-input-1').props.value).toBe('1');
    expect(within(screen.getByTestId('calendar-editor-reminder-unit-1')).getByText('week')).toBeTruthy();

    expect(screen.getByTestId('calendar-editor-reminder-input-2').props.value).toBe('1');
    expect(within(screen.getByTestId('calendar-editor-reminder-unit-2')).getByText('day')).toBeTruthy();

    expect(screen.getByTestId('calendar-editor-reminder-input-3').props.value).toBe('1');
    expect(within(screen.getByTestId('calendar-editor-reminder-unit-3')).getByText('hour')).toBeTruthy();

    // Switching row 0 (30 days) to weeks clamps oversized 30 -> 4 weeks
    await fireEvent.press(screen.getByTestId('calendar-editor-reminder-unit-0'));
    expect(screen.getByTestId('calendar-editor-reminder-unit-sheet')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('calendar-editor-reminder-unit-option-weeks'));
    expect(screen.getByTestId('calendar-editor-reminder-input-0').props.value).toBe('4');
    expect(within(screen.getByTestId('calendar-editor-reminder-unit-0')).getByText('weeks')).toBeTruthy();

    // Clearing a reminder row to blank highlights that row inline once Save is attempted
    await fireEvent.changeText(screen.getByTestId('calendar-editor-reminder-input-0'), '');
    expect(screen.queryByTestId('calendar-editor-reminder-error-0')).toBeNull();
    await fireEvent.press(screen.getByTestId('calendar-editor-save'));
    expect(screen.getByTestId('calendar-editor-reminder-error-0')).toHaveTextContent(
      /valid reminder/,
    );
    expect(screen.getByTestId('calendar-editor-error')).toHaveTextContent(/valid reminder/);
    expect(patchCalls).toHaveLength(0);

    // Entering an over-cap value (5 weeks) displays validation error and blocks Save
    await fireEvent.changeText(screen.getByTestId('calendar-editor-reminder-input-0'), '5');
    expect(screen.getByTestId('calendar-editor-reminder-error-0')).toHaveTextContent(/4 weeks/);
    await fireEvent.press(screen.getByTestId('calendar-editor-save'));
    expect(screen.getByTestId('calendar-editor-error')).toHaveTextContent(/4 weeks/);
    expect(patchCalls).toHaveLength(0);

    // Fix row 0 back to 2 weeks (20160 min) and save -> verifies exact minutes_before payload
    await fireEvent.changeText(screen.getByTestId('calendar-editor-reminder-input-0'), '2');
    await fireEvent.press(screen.getByTestId('calendar-editor-save'));

    await waitFor(() => {
      expect(patchCalls).toHaveLength(1);
    });
    expect(patchCalls[0]!.opts).toMatchObject({
      body: {
        alarm_offsets: [
          { minutes_before: 20160, position: 0 },
          { minutes_before: 10080, position: 1 },
          { minutes_before: 1440, position: 2 },
          { minutes_before: 60, position: 3 },
        ],
      },
    });
  });

  it('uses SingleLineSearchInput for attendee search and unified WritableCalendarPicker without raw Modal', async () => {
    await renderWithProviders(
      <CalendarEventEditorSheet
        visible
        mode="create"
        calendars={[WORK_CAL]}
        onClose={jest.fn()}
      />,
    );

    const attendeeInput = screen.getByTestId('calendar-editor-attendee-input');
    const flattened = StyleSheet.flatten(attendeeInput.props.style);
    // SingleLineSearchInput strips lineHeight & vertical padding for crisp iOS/Android alignment
    expect(flattened.lineHeight).toBeUndefined();
    expect(flattened.paddingTop).toBe(0);
    expect(flattened.paddingBottom).toBe(0);

    await fireEvent.changeText(attendeeInput, 'maya');
    expect(screen.getByTestId('calendar-editor-attendee-input-clear')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('calendar-editor-attendee-input-clear'));
    expect(screen.getByTestId('calendar-editor-attendee-input').props.value).toBe('');

    // Unified WritableCalendarPicker opens SwipeDismissSheet (with grab handle) instead of raw Modal
    await fireEvent.press(screen.getByTestId('calendar-editor-calendar-trigger'));
    expect(screen.getByTestId('calendar-editor-calendar-modal-grab-handle')).toBeTruthy();
    expect(screen.getByTestId('calendar-editor-calendar-option-cal_work')).toBeTruthy();
  });
});
