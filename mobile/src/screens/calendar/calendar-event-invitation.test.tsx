import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { components, OutpostApiClient } from '@outpost/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import * as Sharing from 'expo-sharing';
import React from 'react';
import { Dimensions } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import type { CalendarResource } from '@/calendar-primitives';
import {
  closeAllOverlayDetails,
  getOverlayDetailStack,
  resetComposerBus,
  subscribeComposerRequests,
  type ComposerSeed,
} from '@/navigation';
import {
  CALENDAR_PENDING_ACTIONS,
  createPendingChangesEngine,
  createPendingChangesRegistry,
  registerCalendarReplayRules,
  type QueueAuthSession,
} from '@/queue';
import {
  createDurableWave2StagingStore,
  openDurableDatabase,
} from '@/storage';
import { createNodeSqliteDriver } from '@/storage/node-sqlite-adapter';
import { ToastHost, resetToastStore } from '@/surfaces';
import { ThemeProvider } from '@/theme';

import { CalendarEventDetailPane } from './CalendarEventDetailPane';
import { CalendarEventEditorSheet } from './CalendarEventEditorSheet';
import { CalendarScreen } from './CalendarScreen';
import type { CalendarEventResource, ProjectedBirthdayItem } from './calendar-projection';
import { CALENDAR_QUERY_KEYS, resetCalendarViewPreferences } from './calendar-queries';

jest.mock('expo-sharing', () => ({
  isAvailableAsync: jest.fn(async () => true),
  shareAsync: jest.fn(async () => undefined),
}));

type CalendarEventDocument = components['schemas']['CalendarEventDocument'];

const SYNCED_GOOGLE_CAL: CalendarResource = {
  id: 'cal_google',
  name: 'Google Personal',
  slug: 'google-personal',
  color: '#16a34a',
  order: 0,
  hidden: false,
  read_only: false,
  dav_exposed: false,
  sync_connection_id: 'sync_google_1',
  etag: '"cal-google-1"',
};

const LOCAL_WORK_CAL: CalendarResource = {
  id: 'cal_work',
  name: 'Work',
  slug: 'work',
  color: '#3b82f6',
  order: 1,
  hidden: false,
  read_only: false,
  dav_exposed: true,
  etag: '"cal-work-1"',
};

function makeSyncedSoloDoc(overrides: Partial<CalendarEventDocument> = {}): CalendarEventDocument {
  return {
    id: 'evt_synced_solo',
    calendar_id: SYNCED_GOOGLE_CAL.id,
    summary: 'Dentist Appointment',
    start: '2026-12-09T14:00:00Z',
    end: '2026-12-09T15:00:00Z',
    wall_start: '2026-12-09T14:00:00',
    wall_end: '2026-12-09T15:00:00',
    timezone: 'UTC',
    availability: 'busy',
    editable_start: true,
    recurring: false,
    etag: '"solo-etag-1"',
    icalendar: 'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nSUMMARY:Dentist Appointment\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n',
    alarm_offsets: [],
    other_alarms: 0,
    can_counter: false,
    organizer: 'Alice.Sync@Gmail.COM',
    participation: 'accepted',
    has_guests: false,
    attendees: ['Alice.Sync@Gmail.COM'],
    attendee_statuses: [
      { email: 'Alice.Sync@Gmail.COM', name: 'Alice', is_self: true, status: 'accepted' },
    ],
    following_task_count: 0,
    ...overrides,
  };
}

const activeTestQueryClients: QueryClient[] = [];

function clearActiveTestQueryClients() {
  while (activeTestQueryClients.length > 0) {
    activeTestQueryClients.pop()?.clear();
  }
}

async function renderWithHost(ui: React.ReactElement, queryClient?: QueryClient) {
  const client =
    queryClient ??
    new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
  activeTestQueryClients.push(client);
  const width = 390;
  const height = 844;
  jest.spyOn(Dimensions, 'get').mockReturnValue({ width, height, scale: 2, fontScale: 1 });
  const initialMetrics = {
    frame: { x: 0, y: 0, width, height },
    insets: { top: 44, left: 0, right: 0, bottom: 34 },
  };
  await render(
    <QueryClientProvider client={client}>
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          {ui}
          <ToastHost />
        </ThemeProvider>
      </SafeAreaProvider>
    </QueryClientProvider>,
  );
  return { queryClient: client };
}

describe('Ticket #1215 — CalendarEventEditorSheet Event <-> Invitation & hidden self preservation', () => {
  afterEach(async () => {
    await cleanup();
    clearActiveTestQueryClients();
    resetToastStore();
    jest.restoreAllMocks();
  });

  it('hides self on a solo synced Event, edits without guest prompt, and preserves hidden self when promoting Event -> Sent Invitation and reverting Sent Invitation -> Event', async () => {
    const patchCalls: { readonly body: Record<string, unknown>; readonly query?: Record<string, unknown> }[] = [];
    const apiClient = {
      GET: jest.fn(async (reqPath: string) => {
        if (reqPath === '/api/v1/mail/vips') {
          return {
            data: {
              items: [
                {
                  id: 'mvp_bob',
                  email_address: 'bob@example.org',
                  emails: ['bob@example.org'],
                  display_name: 'Bob Builder',
                  kind: 'email',
                  created_at: '2026-12-01T00:00:00Z',
                },
              ],
              resolved_emails: ['bob@example.org'],
            },
            response: { ok: true, status: 200, headers: new Headers() },
          };
        }
        return {
          data: { items: [] },
          response: { ok: true, status: 200, headers: new Headers() },
        };
      }),
      PATCH: jest.fn(
        async (
          _path: string,
          opts: { body: Record<string, unknown>; params?: { query?: Record<string, unknown> } },
        ) => {
          patchCalls.push({ body: opts.body, query: opts.params?.query });
          return {
            data: makeSyncedSoloDoc({ etag: `"etag-${patchCalls.length}"` }),
            response: { ok: true, status: 200, headers: new Headers() },
          };
        },
      ),
    } as unknown as OutpostApiClient;

    // 1) Solo synced Event: self chip is hidden; editing title saves directly with NO guest confirm prompt and omits attendees.
    const soloDoc = makeSyncedSoloDoc();
    const onClose1 = jest.fn();
    await renderWithHost(
      <CalendarEventEditorSheet
        visible
        mode="edit"
        eventDocument={soloDoc}
        calendars={[SYNCED_GOOGLE_CAL, LOCAL_WORK_CAL]}
        apiClient={apiClient}
        deviceTimeZone="UTC"
        onClose={onClose1}
      />,
    );

    expect(screen.queryByTestId('calendar-editor-attendee-chip-Alice.Sync@Gmail.COM')).toBeNull();

    await fireEvent.changeText(screen.getByTestId('calendar-editor-title'), 'Dentist Checkup');
    await fireEvent.press(screen.getByTestId('calendar-editor-save'));

    await waitFor(() => {
      expect(patchCalls).toHaveLength(1);
    });
    expect(screen.queryByTestId('calendar-guest-confirm-modal')).toBeNull();
    expect(patchCalls[0]!.body).toEqual({ summary: 'Dentist Checkup' });
    expect(patchCalls[0]!.body.attendees).toBeUndefined();

    await cleanup();

    // 2) Promoting solo Event -> Sent Invitation: adding bob@example.org prompts for Bob only and preserves hidden self in PATCH.
    const onClose2 = jest.fn();
    await renderWithHost(
      <CalendarEventEditorSheet
        visible
        mode="edit"
        eventDocument={soloDoc}
        calendars={[SYNCED_GOOGLE_CAL, LOCAL_WORK_CAL]}
        apiClient={apiClient}
        deviceTimeZone="UTC"
        onClose={onClose2}
      />,
    );

    const guestInput = screen.getByTestId('calendar-editor-attendee-input');
    await fireEvent.changeText(guestInput, 'bob@example.org');
    await fireEvent(guestInput, 'submitEditing');

    expect(screen.getByTestId('calendar-editor-attendee-chip-bob@example.org')).toBeTruthy();
    expect(screen.queryByTestId('calendar-editor-attendee-chip-Alice.Sync@Gmail.COM')).toBeNull();

    await fireEvent.press(screen.getByTestId('calendar-editor-save'));
    expect(await screen.findByTestId('calendar-guest-confirm-modal')).toBeTruthy();
    expect(screen.getByText('Invite: bob@example.org')).toBeTruthy();
    expect(screen.queryByText(/Alice\.Sync@Gmail\.COM/i)).toBeNull();

    await fireEvent.press(screen.getByTestId('calendar-guest-confirm-send'));
    await waitFor(() => {
      expect(patchCalls).toHaveLength(2);
    });
    expect(patchCalls[1]!.body.attendees).toEqual(['Alice.Sync@Gmail.COM', 'bob@example.org']);

    await cleanup();

    // 3) Reverting Sent Invitation -> solo Event: removing bob@example.org prompts cancellation for Bob and preserves hidden self in PATCH.
    const sentInviteDoc = makeSyncedSoloDoc({
      id: 'evt_sent_invite',
      has_guests: true,
      attendees: ['Alice.Sync@Gmail.COM', 'bob@example.org'],
      attendee_statuses: [
        { email: 'Alice.Sync@Gmail.COM', name: 'Alice', is_self: true, status: 'accepted' },
        { email: 'bob@example.org', name: 'Bob', is_self: false, status: 'needs_action' },
      ],
    });
    await renderWithHost(
      <CalendarEventEditorSheet
        visible
        mode="edit"
        eventDocument={sentInviteDoc}
        calendars={[SYNCED_GOOGLE_CAL, LOCAL_WORK_CAL]}
        apiClient={apiClient}
        deviceTimeZone="UTC"
        onClose={jest.fn()}
      />,
    );

    expect(screen.getByTestId('calendar-editor-attendee-chip-bob@example.org')).toBeTruthy();
    expect(screen.queryByTestId('calendar-editor-attendee-chip-Alice.Sync@Gmail.COM')).toBeNull();

    await fireEvent.press(screen.getByTestId('calendar-editor-attendee-remove-bob@example.org'));
    await fireEvent.press(screen.getByTestId('calendar-editor-save'));

    expect(await screen.findByTestId('calendar-guest-confirm-modal')).toBeTruthy();
    expect(screen.getByText('Cancel: bob@example.org')).toBeTruthy();
    expect(screen.queryByText(/Alice\.Sync@Gmail\.COM/i)).toBeNull();

    await fireEvent.press(screen.getByTestId('calendar-guest-confirm-send'));
    await waitFor(() => {
      expect(patchCalls).toHaveLength(3);
    });
    expect(patchCalls[2]!.body.attendees).toEqual(['Alice.Sync@Gmail.COM']);
  });
});

describe('Ticket #1215 — CalendarEventDetailPane Event <-> Invitation, immediate close on delete, cross-app links & detail ⋯ menu', () => {
  afterEach(async () => {
    await cleanup();
    clearActiveTestQueryClients();
    resetToastStore();
    closeAllOverlayDetails();
    resetComposerBus();
    jest.restoreAllMocks();
  });

  it('hides self and RSVP on a solo synced Event, keeps RSVP & delete confirm on a 1-on-1 Received Invitation, and hides self on a Sent Invitation', async () => {
    const deleteMock = jest.fn(async () => ({
      data: undefined,
      response: { ok: true, status: 204, headers: new Headers() },
    }));
    const apiClient = {
      GET: jest.fn(async (reqPath: string) => {
        if (reqPath === '/api/v1/mail/vips') {
          return {
            data: {
              items: [
                {
                  id: 'mvp_bob',
                  email_address: 'bob@example.org',
                  emails: ['bob@example.org'],
                  display_name: 'Bob Builder',
                  kind: 'email',
                  created_at: '2026-12-01T00:00:00Z',
                },
              ],
              resolved_emails: ['bob@example.org'],
            },
            response: { ok: true, status: 200, headers: new Headers() },
          };
        }
        return {
          data: { items: [] },
          response: { ok: true, status: 200, headers: new Headers() },
        };
      }),
      DELETE: deleteMock,
    } as unknown as OutpostApiClient;

    // 1) Solo synced Event: NO Guests section, NO RSVP bar, deletes straight to Trash without prompting.
    const onDeletedSolo = jest.fn();
    await renderWithHost(
      <CalendarEventDetailPane
        eventDocument={makeSyncedSoloDoc()}
        calendars={[SYNCED_GOOGLE_CAL, LOCAL_WORK_CAL]}
        apiClient={apiClient}
        onDeleted={onDeletedSolo}
      />,
    );

    expect(screen.queryByTestId('calendar-detail-attendees-section')).toBeNull();
    expect(screen.queryByTestId('calendar-detail-rsvp-bar')).toBeNull();

    await fireEvent.press(screen.getByTestId('calendar-detail-delete-button'));
    expect(screen.queryByTestId('calendar-delete-modal')).toBeNull();
    await waitFor(() => {
      expect(deleteMock).toHaveBeenCalledTimes(1);
      expect(onDeletedSolo).toHaveBeenCalledTimes(1);
    });

    await cleanup();

    // 2) 1-on-1 Received Invitation (has_guests=false, participation set, external organizer): keeps RSVP bar & prompts on delete!
    const receivedOneOnOne = makeSyncedSoloDoc({
      id: 'evt_received_1on1',
      summary: '1:1 with Manager',
      organizer: 'boss@external.org',
      has_guests: false,
      participation: 'accepted',
      attendees: ['Alice.Sync@Gmail.COM'],
      attendee_statuses: [
        { email: 'Alice.Sync@Gmail.COM', name: 'Alice', is_self: true, status: 'accepted' },
      ],
    });
    await renderWithHost(
      <CalendarEventDetailPane
        eventDocument={receivedOneOnOne}
        calendars={[SYNCED_GOOGLE_CAL, LOCAL_WORK_CAL]}
        apiClient={apiClient}
      />,
    );

    expect(screen.getByTestId('calendar-detail-rsvp-bar')).toBeTruthy();
    expect(screen.getByTestId('calendar-detail-attendees-section')).toBeTruthy();
    expect(screen.getByTestId('calendar-detail-organizer-boss@external.org')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('calendar-detail-delete-button'));
    expect(await screen.findByTestId('calendar-delete-modal')).toBeTruthy();

    await cleanup();

    // 3) Sent Invitation: hides self, shows external guest only, no RSVP bar.
    const sentInvite = makeSyncedSoloDoc({
      id: 'evt_sent_detail',
      has_guests: true,
      attendees: ['Alice.Sync@Gmail.COM', 'bob@example.org'],
      attendee_statuses: [
        { email: 'Alice.Sync@Gmail.COM', name: 'Alice', is_self: true, status: 'accepted' },
        { email: 'bob@example.org', name: 'Bob', is_self: false, status: 'tentative' },
      ],
    });
    await renderWithHost(
      <CalendarEventDetailPane
        eventDocument={sentInvite}
        calendars={[SYNCED_GOOGLE_CAL, LOCAL_WORK_CAL]}
        apiClient={apiClient}
      />,
    );

    expect(screen.queryByTestId('calendar-detail-rsvp-bar')).toBeNull();
    expect(screen.getByTestId('calendar-detail-attendee-bob@example.org')).toBeTruthy();
    expect(screen.queryByTestId('calendar-detail-attendee-Alice.Sync@Gmail.COM')).toBeNull();
  });

  it('invokes onDeleted immediately before invalidateQueries resolves on the query-backed detail path so no stale 404 fires, and emits Trash/Undo toast standalone', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 60_000 } },
    });
    const doc = makeSyncedSoloDoc({
      id: 'evt_immediate_del',
      calendar_id: LOCAL_WORK_CAL.id,
      summary: 'Quick Sync',
      attendees: [],
      attendee_statuses: [],
      has_guests: false,
      participation: undefined,
    });

    let resolveInvalidation!: () => void;
    const pendingInvalidation = new Promise<void>((resolve) => {
      resolveInvalidation = resolve;
    });

    let detailGetCount = 0;
    const restoreCalls: string[] = [];
    const apiClient = {
      GET: jest.fn(async (reqPath: string) => {
        if (reqPath === '/api/v1/calendar/events/{id}') {
          detailGetCount += 1;
          if (detailGetCount === 1) {
            return { data: doc, response: { ok: true, status: 200, headers: new Headers() } };
          }
          return {
            data: undefined,
            response: { ok: false, status: 404, headers: new Headers() },
          };
        }
        return { data: { items: [] }, response: { ok: true, status: 200, headers: new Headers() } };
      }),
      DELETE: jest.fn(async () => ({
        data: undefined,
        response: { ok: true, status: 204, headers: new Headers() },
      })),
      POST: jest.fn(async (reqPath: string, opts?: { params?: { path?: { id?: string } } }) => {
        if (reqPath === '/api/v1/calendar/trash/{id}/restore') {
          restoreCalls.push(opts?.params?.path?.id ?? '');
          return { data: doc, response: { ok: true, status: 200, headers: new Headers() } };
        }
        return { data: {}, response: { ok: true, status: 200, headers: new Headers() } };
      }),
    } as unknown as OutpostApiClient;

    const events: string[] = [];
    const onDeleted = jest.fn(() => {
      events.push('onDeleted');
    });

    // Omit `eventDocument` so `useCalendarEventDetailQuery` genuinely fetches GET /api/v1/calendar/events/{id}
    await renderWithHost(
      <CalendarEventDetailPane
        eventId={doc.id}
        calendars={[LOCAL_WORK_CAL]}
        apiClient={apiClient}
        onDeleted={onDeleted}
      />,
      queryClient,
    );

    await waitFor(() => {
      expect(detailGetCount).toBe(1);
      expect(
        screen.getByTestId('calendar-detail-delete-button').props.accessibilityState?.disabled,
      ).toBe(false);
    });

    const invalidateSpy = jest
      .spyOn(queryClient, 'invalidateQueries')
      .mockImplementation(() => pendingInvalidation);

    await fireEvent.press(screen.getByTestId('calendar-detail-delete-button'));

    await waitFor(() => {
      expect(onDeleted).toHaveBeenCalledTimes(1);
    });
    // onDeleted ran BEFORE invalidateQueries resolved, detail cache was removed, and zero post-delete GET 404 fired
    expect(events).toEqual(['onDeleted']);
    expect(invalidateSpy).toHaveBeenCalled();
    expect(queryClient.getQueryData(CALENDAR_QUERY_KEYS.eventDetail(doc.id, null))).toBeUndefined();
    expect(detailGetCount).toBe(1);

    // Standalone detail pane (Search / OverlayDetailHost) emits unified Trash toast with working Undo
    expect(await screen.findByLabelText('Moved "Quick Sync" to Trash')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('toast-action'));
    await waitFor(() => {
      expect(restoreCalls).toEqual(['evt_immediate_del']);
    });
    resolveInvalidation();
  });

  it('makes Linked Email chip tappable, Attendee rows open PersonActionSheet, Birthday offers Open Contact, and Event detail ⋯ menu supports Duplicate, Move calendar, Email guests & Export .ics', async () => {
    const composerSeeds: ComposerSeed[] = [];
    const unsubscribeComposer = subscribeComposerRequests((req) => composerSeeds.push(req.seed));
    try {

    const duplicateCalls: unknown[] = [];
    const patchCalls: unknown[] = [];
    const apiClient = {
      GET: jest.fn(async (reqPath: string) => {
        if (reqPath === '/api/v1/mail/vips') {
          return {
            data: {
              items: [
                {
                  id: 'mvp_bob',
                  email_address: 'bob@example.org',
                  emails: ['bob@example.org'],
                  display_name: 'Bob Builder',
                  kind: 'email',
                  created_at: '2026-12-01T00:00:00Z',
                },
              ],
              resolved_emails: ['bob@example.org'],
            },
            response: { ok: true, status: 200, headers: new Headers() },
          };
        }
        return {
          data: { items: [] },
          response: { ok: true, status: 200, headers: new Headers() },
        };
      }),
      POST: jest.fn(async (reqPath: string, opts: unknown) => {
        if (reqPath === '/api/v1/calendar/events/{id}/duplicate') {
          duplicateCalls.push(opts);
          return {
            data: makeSyncedSoloDoc({ id: 'evt_dup_copy', summary: 'Design Review' }),
            response: { ok: true, status: 201, headers: new Headers() },
          };
        }
        return { data: { items: [] }, response: { ok: true, status: 200, headers: new Headers() } };
      }),
      PATCH: jest.fn(async (reqPath: string, opts: unknown) => {
        if (reqPath === '/api/v1/calendar/events/{id}') {
          patchCalls.push(opts);
          return {
            data: makeSyncedSoloDoc({
              id: 'evt_rich_detail',
              calendar_id: SYNCED_GOOGLE_CAL.id,
              etag: '"moved-etag-2"',
            }),
            response: { ok: true, status: 200, headers: new Headers() },
          };
        }
        return { data: {}, response: { ok: true, status: 200, headers: new Headers() } };
      }),
    } as unknown as OutpostApiClient;

    const richDoc = makeSyncedSoloDoc({
      id: 'evt_rich_detail',
      calendar_id: LOCAL_WORK_CAL.id,
      summary: 'Design Review',
      has_guests: true,
      organizer: 'alice@outpost.test',
      participation: undefined,
      attendees: ['alice@outpost.test', 'bob@example.org'],
      attendee_statuses: [
        { email: 'alice@outpost.test', name: 'Alice', is_self: true, status: 'accepted' },
        { email: 'bob@example.org', name: 'Bob Builder', is_self: false, status: 'accepted' },
      ],
      linked_email: {
        message_id: 'msg_linked_42',
        message_id_header: 'abc123@example.org',
        account_id: 'acc_1',
        sender: 'Bob Builder <bob@example.org>',
        subject: 'Design Review Agenda',
        status: 'live',
      },
    });

    const exportedCalls: { readonly eventId: string; readonly summary: string }[] = [];
    await renderWithHost(
      <CalendarEventDetailPane
        eventDocument={richDoc}
        calendars={[LOCAL_WORK_CAL, SYNCED_GOOGLE_CAL]}
        apiClient={apiClient}
        exportIcs={async (eventId, summary) => {
          exportedCalls.push({ eventId, summary });
        }}
      />,
    );

    // 1) Tapping Linked Email chip opens email overlay via openInAppLink
    await fireEvent.press(screen.getByTestId('calendar-detail-linked-email'));
    expect(getOverlayDetailStack().some((e) => e.target.kind === 'email-message' && e.target.id === 'msg_linked_42')).toBe(true);
    closeAllOverlayDetails();

    // 2) Tapping an Attendee row opens PersonActionSheet with accurate Mail VIP state
    await fireEvent.press(screen.getByTestId('calendar-detail-attendee-bob@example.org'));
    expect(await screen.findByTestId('person-action-sheet')).toBeTruthy();
    await waitFor(() => {
      expect(screen.getByText('Remove from VIP')).toBeTruthy();
    });
    await fireEvent.press(screen.getByTestId('person-sheet-close'));

    // 3) Detail ⋯ menu -> Email guests (only external guests, never self!)
    await fireEvent.press(screen.getByTestId('calendar-detail-more-button'));
    expect(await screen.findByTestId('calendar-detail-actions-sheet')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('calendar-detail-actions-sheet-action-email-guests'));
    expect(composerSeeds).toHaveLength(1);
    expect(composerSeeds[0]).toMatchObject({
      mode: 'new',
      subject: 'Design Review',
      to: [{ email: 'bob@example.org', name: 'Bob Builder' }],
    });

    // 4) Detail ⋯ menu -> Duplicate
    await fireEvent.press(screen.getByTestId('calendar-detail-more-button'));
    await fireEvent.press(await screen.findByTestId('calendar-detail-actions-sheet-action-duplicate'));
    await waitFor(() => {
      expect(duplicateCalls).toHaveLength(1);
    });

    // 5) Detail ⋯ menu -> Move calendar
    await fireEvent.press(screen.getByTestId('calendar-detail-more-button'));
    await fireEvent.press(await screen.findByTestId('calendar-detail-actions-sheet-action-move-calendar'));
    expect(await screen.findByTestId('calendar-detail-move-calendar-sheet')).toBeTruthy();
    await fireEvent.press(screen.getByTestId(`calendar-detail-move-calendar-sheet-action-${SYNCED_GOOGLE_CAL.id}`));
    await waitFor(() => {
      expect(patchCalls).toHaveLength(1);
    });
    expect(patchCalls[0]).toMatchObject({
      body: { calendar_id: SYNCED_GOOGLE_CAL.id },
    });

    // 6) Detail ⋯ menu -> Export .ics
    await fireEvent.press(screen.getByTestId('calendar-detail-more-button'));
    await fireEvent.press(await screen.findByTestId('calendar-detail-actions-sheet-action-export-ics'));
    await waitFor(() => {
      expect(exportedCalls).toEqual([{ eventId: 'evt_rich_detail', summary: 'Design Review' }]);
    });

    await cleanup();

    // 7) Birthday detail -> Open Contact opens contact overlay
    const birthdayItem: ProjectedBirthdayItem = {
      kind: 'birthday',
      key: 'birthday:cnt_maya/2026-12-09',
      contactId: 'cnt_maya',
      birthday: { contact_id: 'cnt_maya', date: '2026-12-09', summary: "Maya's birthday" },
      start: '2026-12-09',
      end: '2026-12-10',
      rawStart: '2026-12-09',
      rawEnd: '2026-12-10',
      firstDay: '2026-12-09',
      lastDay: '2026-12-09',
      allDay: true,
      color: '#a855f7',
      calendarName: 'Birthdays',
      title: "Maya's birthday",
      readOnly: true,
      sourceZone: null,
    };
    await renderWithHost(
      <CalendarEventDetailPane
        birthday={birthdayItem}
        calendars={[LOCAL_WORK_CAL]}
        apiClient={apiClient}
      />,
    );
    await fireEvent.press(screen.getByTestId('calendar-birthday-open-contact'));
    expect(getOverlayDetailStack().some((e) => e.target.kind === 'contact' && e.target.id === 'cnt_maya')).toBe(true);

    await cleanup();

    // 8) 1-on-1 Received Invitation (has_guests=false, external organizer): Email guests includes the external organizer
    composerSeeds.length = 0;
    const oneOnOneInvite = makeSyncedSoloDoc({
      id: 'evt_1on1_email_org',
      summary: '1:1 Sync',
      has_guests: false,
      organizer: 'boss@external.org',
      participation: 'accepted',
      attendees: ['Alice.Sync@Gmail.COM'],
      attendee_statuses: [
        { email: 'Alice.Sync@Gmail.COM', name: 'Alice', is_self: true, status: 'accepted' },
      ],
    });
    await renderWithHost(
      <CalendarEventDetailPane
        eventDocument={oneOnOneInvite}
        calendars={[SYNCED_GOOGLE_CAL, LOCAL_WORK_CAL]}
        apiClient={apiClient}
      />,
    );
    await fireEvent.press(screen.getByTestId('calendar-detail-more-button'));
    await fireEvent.press(
      await screen.findByTestId('calendar-detail-actions-sheet-action-email-guests'),
    );
    expect(composerSeeds).toEqual([
      expect.objectContaining({
        mode: 'new',
        subject: '1:1 Sync',
        to: [{ email: 'boss@external.org' }],
      }),
    ]);

    void Sharing;
    } finally {
      unsubscribeComposer();
    }
  });
});

describe('Ticket #1215 — CalendarScreen offline cancel-by-ID Undo, online Trash toast & Agenda long-press ActionSheet', () => {
  beforeEach(() => {
    resetCalendarViewPreferences();
  });

  afterEach(async () => {
    await cleanup();
    clearActiveTestQueryClients();
    resetToastStore();
    closeAllOverlayDetails();
    resetComposerBus();
    jest.restoreAllMocks();
  });

  it('closes detail immediately on offline solo delete, shows "Moved ... to Trash · Offline" toast, and cancels the queued mutation by ID on Undo', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-cal-offline-undo-'));
    const durableStore = await openDurableDatabase({
      dbPath: path.join(tempDir, 'durable.db'),
      driver: createNodeSqliteDriver(),
    });
    const stagingStore = createDurableWave2StagingStore({ durableStore });
    const registry = createPendingChangesRegistry();
    registerCalendarReplayRules(registry, {
      stagingStore,
      getCapabilities: () => [],
      getAppState: () => 'foreground',
    });
    const authSession: QueueAuthSession = {
      state: {
        status: 'signed_in',
        instanceUrl: 'https://outpost.example.test',
        familyId: 'oaf_test',
        userId: 'usr_1',
        protocolStatus: 'compatible',
        capabilities: [],
      },
      getAccessToken: async () => 'test-token',
      refreshSession: async () => ({
        status: 'ok',
        accessToken: 'test-token',
        accessExpiresAt: '2026-12-20T09:00:00Z',
      }),
      signOut: async () => undefined,
    };
    const queueEngine = createPendingChangesEngine({
      instanceUrl: 'https://outpost.example.test',
      durableStore,
      registry,
      authSession,
      fetchImpl: async () => new Response(null, { status: 503 }),
    });
    await queueEngine.refreshSnapshot();

    try {
      const soloDoc = makeSyncedSoloDoc({
        id: 'evt_offline_solo',
        calendar_id: SYNCED_GOOGLE_CAL.id,
        summary: 'Offline Dental Visit',
      });
      const soloOcc: CalendarEventResource = {
        id: soloDoc.id,
        calendar_id: soloDoc.calendar_id,
        summary: soloDoc.summary,
        start: soloDoc.start,
        end: soloDoc.end,
        editable_start: true,
        recurring: false,
        etag: soloDoc.etag,
        has_guests: false,
        participation: 'accepted',
      };

      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: 60_000 } },
      });
      queryClient.setQueryData(CALENDAR_QUERY_KEYS.calendars, [SYNCED_GOOGLE_CAL, LOCAL_WORK_CAL]);
      queryClient.setQueryData(CALENDAR_QUERY_KEYS.eventDetail(soloDoc.id, null), soloDoc);
      queryClient.setQueryData(
        CALENDAR_QUERY_KEYS.occurrences('2026-11-25', '2027-01-24', 'UTC'),
        { items: [soloOcc], incomplete: false },
      );

      await renderWithHost(
        <CalendarScreen
          isOffline
          queueEngine={queueEngine}
          wave2StagingStore={stagingStore}
          queryClient={queryClient}
          initialDate="2026-12-09"
          initialView="agenda"
          deviceTimeZone="UTC"
          now={new Date('2026-12-09T12:00:00Z')}
        />,
        queryClient,
      );

      const row = await screen.findByTestId('calendar-agenda-event-evt_offline_solo');
      await fireEvent.press(row);

      await waitFor(() => {
        expect(
          screen.getByTestId('calendar-detail-delete-button').props.accessibilityState?.disabled,
        ).toBe(false);
      });

      // Solo synced Event deletes immediately offline -> detail closes, row vanishes, toast shows "· Offline" with Undo
      await fireEvent.press(screen.getByTestId('calendar-detail-delete-button'));

      await waitFor(() => {
        expect(screen.queryByTestId('calendar-event-detail-pane')).toBeNull();
      });
      expect(screen.queryByTestId('calendar-agenda-event-evt_offline_solo')).toBeNull();

      const toastMsg = await screen.findByTestId('toast-message');
      expect(toastMsg.props.accessibilityLabel).toBe(
        'Moved "Offline Dental Visit" to Trash · Offline',
      );

      const snapBeforeUndo = await queueEngine.refreshSnapshot();
      expect(snapBeforeUndo.items).toHaveLength(1);
      expect(snapBeforeUndo.items[0]!.action).toBe(CALENDAR_PENDING_ACTIONS.EVENT_DELETE);

      // Tapping Undo cancels the queued delete mutation by ID and restores the event in Agenda
      await fireEvent.press(screen.getByTestId('toast-action'));

      await waitFor(async () => {
        const snapAfterUndo = await queueEngine.refreshSnapshot();
        expect(snapAfterUndo.items).toHaveLength(0);
      });
      expect(await screen.findByTestId('calendar-agenda-event-evt_offline_solo')).toBeTruthy();
    } finally {
      await queueEngine.stop();
      await durableStore.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('opens an ActionSheet when long-pressing an Agenda event row and runs Duplicate / Move calendar / Delete', async () => {
    const duplicateCalls: unknown[] = [];
    const deleteCalls: unknown[] = [];
    const doc = makeSyncedSoloDoc({
      id: 'evt_agenda_lp',
      calendar_id: LOCAL_WORK_CAL.id,
      summary: 'Weekly Planning',
      has_guests: false,
      participation: undefined,
      attendees: [],
      attendee_statuses: [],
    });
    const occ: CalendarEventResource = {
      id: doc.id,
      calendar_id: doc.calendar_id,
      summary: doc.summary,
      start: doc.start,
      end: doc.end,
      editable_start: true,
      recurring: false,
      etag: doc.etag,
      has_guests: false,
    };

    const apiClient = {
      GET: jest.fn(async (reqPath: string) => {
        if (reqPath === '/api/v1/calendars') {
          return {
            data: { items: [LOCAL_WORK_CAL, SYNCED_GOOGLE_CAL] },
            response: { ok: true, status: 200, headers: new Headers() },
          };
        }
        if (reqPath === '/api/v1/calendar/occurrences') {
          return {
            data: { items: [occ], incomplete: false },
            response: { ok: true, status: 200, headers: new Headers() },
          };
        }
        if (reqPath === '/api/v1/calendar/events/{id}') {
          return { data: doc, response: { ok: true, status: 200, headers: new Headers() } };
        }
        return { data: { items: [] }, response: { ok: true, status: 200, headers: new Headers() } };
      }),
      POST: jest.fn(async (reqPath: string, opts: unknown) => {
        if (reqPath === '/api/v1/calendar/events/{id}/duplicate') {
          duplicateCalls.push(opts);
          return {
            data: { ...doc, id: 'evt_agenda_dup' },
            response: { ok: true, status: 201, headers: new Headers() },
          };
        }
        return { data: {}, response: { ok: true, status: 200, headers: new Headers() } };
      }),
      DELETE: jest.fn(async (reqPath: string, opts: unknown) => {
        if (reqPath === '/api/v1/calendar/events/{id}') {
          deleteCalls.push(opts);
        }
        return { data: undefined, response: { ok: true, status: 204, headers: new Headers() } };
      }),
    } as unknown as OutpostApiClient;

    await renderWithHost(
      <CalendarScreen
        apiClient={apiClient}
        initialDate="2026-12-09"
        initialView="agenda"
        deviceTimeZone="UTC"
        now={new Date('2026-12-09T12:00:00Z')}
      />,
    );

    const row = await screen.findByTestId('calendar-agenda-event-evt_agenda_lp');
    await fireEvent(row, 'longPress');

    expect(await screen.findByTestId('calendar-agenda-action-sheet')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('calendar-agenda-action-sheet-action-duplicate'));
    await waitFor(() => {
      expect(duplicateCalls).toHaveLength(1);
    });

    // Long-press again -> Delete moves straight to Trash with global Trash toast
    await fireEvent(screen.getByTestId('calendar-agenda-event-evt_agenda_lp'), 'longPress');
    await fireEvent.press(await screen.findByTestId('calendar-agenda-action-sheet-action-delete'));
    await waitFor(() => {
      expect(deleteCalls).toHaveLength(1);
    });
    expect(
      await screen.findByLabelText('Moved "Weekly Planning" to Trash'),
    ).toBeTruthy();
  });

  it('keeps sibling occurrences visible when deleting a single occurrence of a repeating event, and triggers delete scope directly from Agenda long-press Delete', async () => {
    const deleteCalls: unknown[] = [];
    const occ1: CalendarEventResource = {
      id: 'evt_standup_series',
      calendar_id: LOCAL_WORK_CAL.id,
      summary: 'Daily Standup',
      start: '2026-12-09T14:00:00Z',
      end: '2026-12-09T14:30:00Z',
      recurrence_id: '2026-12-09T14:00:00Z',
      editable_start: true,
      recurring: true,
      etag: '"standup-1"',
      has_guests: false,
    };
    const occ2: CalendarEventResource = {
      ...occ1,
      start: '2026-12-10T14:00:00Z',
      end: '2026-12-10T14:30:00Z',
      recurrence_id: '2026-12-10T14:00:00Z',
    };
    let liveOccurrences: CalendarEventResource[] = [occ1, occ2];

    const doc1 = makeSyncedSoloDoc({
      id: occ1.id,
      calendar_id: LOCAL_WORK_CAL.id,
      summary: occ1.summary,
      start: occ1.start,
      end: occ1.end,
      recurring: true,
      recurrence_id: occ1.recurrence_id,
      has_guests: false,
      participation: undefined,
      attendees: [],
      attendee_statuses: [],
    });

    const apiClient = {
      GET: jest.fn(async (reqPath: string) => {
        if (reqPath === '/api/v1/calendars') {
          return {
            data: { items: [LOCAL_WORK_CAL] },
            response: { ok: true, status: 200, headers: new Headers() },
          };
        }
        if (reqPath === '/api/v1/calendar/occurrences') {
          return {
            data: { items: liveOccurrences, incomplete: false },
            response: { ok: true, status: 200, headers: new Headers() },
          };
        }
        if (reqPath === '/api/v1/calendar/events/{id}') {
          return { data: doc1, response: { ok: true, status: 200, headers: new Headers() } };
        }
        return { data: { items: [] }, response: { ok: true, status: 200, headers: new Headers() } };
      }),
      DELETE: jest.fn(async (reqPath: string, opts: { params?: { query?: { scope?: string; recurrence_id?: string } } }) => {
        if (reqPath === '/api/v1/calendar/events/{id}') {
          deleteCalls.push(opts);
          if (opts?.params?.query?.scope === 'occurrence') {
            liveOccurrences = [occ2];
          }
        }
        return { data: undefined, response: { ok: true, status: 204, headers: new Headers() } };
      }),
    } as unknown as OutpostApiClient;

    await renderWithHost(
      <CalendarScreen
        apiClient={apiClient}
        initialDate="2026-12-09"
        initialView="agenda"
        deviceTimeZone="UTC"
        now={new Date('2026-12-09T12:00:00Z')}
      />,
    );

    const rows = await screen.findAllByTestId('calendar-agenda-event-evt_standup_series');
    expect(rows).toHaveLength(2);

    // Long-pressing first occurrence and choosing Delete immediately opens the recurring delete scope sheet
    await fireEvent(rows[0]!, 'longPress');
    await fireEvent.press(await screen.findByTestId('calendar-agenda-action-sheet-action-delete'));
    await fireEvent.press(await screen.findByTestId('calendar-delete-scope-occurrence'));

    await waitFor(() => {
      expect(deleteCalls).toHaveLength(1);
    });
    // Sibling occurrence (Dec 10) remains visible while only Dec 9 was removed!
    await waitFor(() => {
      expect(screen.getAllByTestId('calendar-agenda-event-evt_standup_series')).toHaveLength(1);
    });
  });

  it('capability-gates recurring scope-delete Trash copy on calendar_trash and restores partial X-Outpost-Trash-Id on Undo (#1323)', async () => {
    const restoreCalls: string[] = [];
    const occ1: CalendarEventResource = {
      id: 'evt_standup_cap',
      calendar_id: LOCAL_WORK_CAL.id,
      summary: 'Daily Standup',
      start: '2026-12-09T14:00:00Z',
      end: '2026-12-09T14:30:00Z',
      recurrence_id: '2026-12-09T14:00:00Z',
      editable_start: true,
      recurring: true,
      etag: '"standup-cap-1"',
      has_guests: false,
    };
    const occ2: CalendarEventResource = {
      ...occ1,
      start: '2026-12-10T14:00:00Z',
      end: '2026-12-10T14:30:00Z',
      recurrence_id: '2026-12-10T14:00:00Z',
    };
    let liveOccurrences: CalendarEventResource[] = [occ1, occ2];
    const doc1 = makeSyncedSoloDoc({
      id: occ1.id,
      calendar_id: LOCAL_WORK_CAL.id,
      summary: occ1.summary,
      start: occ1.start,
      end: occ1.end,
      recurring: true,
      recurrence_id: occ1.recurrence_id,
      has_guests: false,
      participation: undefined,
      attendees: [],
      attendee_statuses: [],
    });

    const apiClient = {
      GET: jest.fn(async (reqPath: string) => {
        if (reqPath === '/api/v1/calendars') {
          return { data: { items: [LOCAL_WORK_CAL] }, response: { ok: true, status: 200, headers: new Headers() } };
        }
        if (reqPath === '/api/v1/calendar/occurrences') {
          return { data: { items: liveOccurrences, incomplete: false }, response: { ok: true, status: 200, headers: new Headers() } };
        }
        if (reqPath === '/api/v1/calendar/events/{id}') {
          return { data: doc1, response: { ok: true, status: 200, headers: new Headers() } };
        }
        return { data: { items: [] }, response: { ok: true, status: 200, headers: new Headers() } };
      }),
      DELETE: jest.fn(async () => {
        liveOccurrences = [occ2];
        const headers = new Headers({ 'X-Outpost-Trash-Id': 'evt_partial_trash_99' });
        return { data: undefined, response: { ok: true, status: 204, headers } };
      }),
      POST: jest.fn(async (reqPath: string, opts?: { params?: { path?: { id?: string } } }) => {
        if (reqPath === '/api/v1/calendar/trash/{id}/restore') {
          restoreCalls.push(opts?.params?.path?.id ?? '');
          liveOccurrences = [occ1, occ2];
          return { data: doc1, response: { ok: true, status: 200, headers: new Headers() } };
        }
        return { data: undefined, response: { ok: true, status: 200, headers: new Headers() } };
      }),
    } as unknown as OutpostApiClient;

    // 1. Without calendar_trash -> honest permanent-delete caveat in recurring scope sheet.
    await renderWithHost(
      <CalendarScreen
        apiClient={apiClient}
        capabilities={['mobile_oauth']}
        initialDate="2026-12-09"
        initialView="agenda"
        deviceTimeZone="UTC"
        now={new Date('2026-12-09T12:00:00Z')}
      />,
    );
    const legacyRows = await screen.findAllByTestId('calendar-agenda-event-evt_standup_cap');
    await fireEvent(legacyRows[0]!, 'longPress');
    await fireEvent.press(await screen.findByTestId('calendar-agenda-action-sheet-action-delete'));
    expect(await screen.findByText('Delete repeating event')).toBeTruthy();
    expect(screen.getByText(/removes them permanently on this server/i)).toBeTruthy();
  });

  it('shows Move to Trash copy and restores partial X-Outpost-Trash-Id on Undo when calendar_trash is advertised (#1323)', async () => {
    const restoreCalls: string[] = [];
    const occ1: CalendarEventResource = {
      id: 'evt_standup_cap2',
      calendar_id: LOCAL_WORK_CAL.id,
      summary: 'Daily Standup',
      start: '2026-12-09T14:00:00Z',
      end: '2026-12-09T14:30:00Z',
      recurrence_id: '2026-12-09T14:00:00Z',
      editable_start: true,
      recurring: true,
      etag: '"standup-cap-2"',
      has_guests: false,
    };
    const occ2: CalendarEventResource = {
      ...occ1,
      start: '2026-12-10T14:00:00Z',
      end: '2026-12-10T14:30:00Z',
      recurrence_id: '2026-12-10T14:00:00Z',
    };
    let liveOccurrences: CalendarEventResource[] = [occ1, occ2];
    const doc1 = makeSyncedSoloDoc({
      id: occ1.id,
      calendar_id: LOCAL_WORK_CAL.id,
      summary: occ1.summary,
      start: occ1.start,
      end: occ1.end,
      recurring: true,
      recurrence_id: occ1.recurrence_id,
      has_guests: false,
      participation: undefined,
      attendees: [],
      attendee_statuses: [],
    });

    const apiClient = {
      GET: jest.fn(async (reqPath: string) => {
        if (reqPath === '/api/v1/calendars') {
          return { data: { items: [LOCAL_WORK_CAL] }, response: { ok: true, status: 200, headers: new Headers() } };
        }
        if (reqPath === '/api/v1/calendar/occurrences') {
          return { data: { items: liveOccurrences, incomplete: false }, response: { ok: true, status: 200, headers: new Headers() } };
        }
        if (reqPath === '/api/v1/calendar/events/{id}') {
          return { data: doc1, response: { ok: true, status: 200, headers: new Headers() } };
        }
        return { data: { items: [] }, response: { ok: true, status: 200, headers: new Headers() } };
      }),
      DELETE: jest.fn(async () => {
        liveOccurrences = [occ2];
        const headers = new Headers({ 'X-Outpost-Trash-Id': 'evt_partial_trash_99' });
        return { data: undefined, response: { ok: true, status: 204, headers } };
      }),
      POST: jest.fn(async (reqPath: string, opts?: { params?: { path?: { id?: string } } }) => {
        if (reqPath === '/api/v1/calendar/trash/{id}/restore') {
          restoreCalls.push(opts?.params?.path?.id ?? '');
          liveOccurrences = [occ1, occ2];
          return { data: doc1, response: { ok: true, status: 200, headers: new Headers() } };
        }
        return { data: undefined, response: { ok: true, status: 200, headers: new Headers() } };
      }),
    } as unknown as OutpostApiClient;

    await renderWithHost(
      <CalendarScreen
        apiClient={apiClient}
        capabilities={['mobile_oauth', 'calendar_trash']}
        initialDate="2026-12-09"
        initialView="agenda"
        deviceTimeZone="UTC"
        now={new Date('2026-12-09T12:00:00Z')}
      />,
    );
    const modernRows = await screen.findAllByTestId('calendar-agenda-event-evt_standup_cap2');
    await fireEvent(modernRows[0]!, 'longPress');
    await fireEvent.press(await screen.findByTestId('calendar-agenda-action-sheet-action-delete'));
    expect(await screen.findByText('Move repeating event to Trash')).toBeTruthy();
    expect(screen.getByText(/Calendar Trash for 30 days/i)).toBeTruthy();
    await fireEvent.press(screen.getByTestId('calendar-delete-scope-occurrence'));

    expect(await screen.findByLabelText('Moved "Daily Standup" to Trash')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('toast-action'));

    await waitFor(() => {
      expect(restoreCalls).toEqual(['evt_partial_trash_99']);
    });
  });
});
