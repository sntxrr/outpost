import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { components, OutpostApiClient } from '@outpost/api-client';
import { QueryClient } from '@tanstack/react-query';

import {
  openCacheDatabase,
  upsertCalendarSearchItems,
  upsertTaskSearchItems,
} from '../storage';
import { createNodeSqliteDriver } from '../storage/node-sqlite-adapter';
import { resetComposerBus, subscribeComposerRequests, type ComposerSeed } from './composer-bus';
import {
  BUILT_LINK_APPS,
  buildOutpostOpenUrl,
  closeAllOverlayDetails,
  getOverlayDetailStack,
  isBuiltLinkApp,
  isBuiltLinkTargetKind,
  isWave1BuiltApp,
  openInAppLink,
  parseOutpostLink,
  popOverlayDetail,
  resetLinkRouter,
  resolveCalendarEventOverlayTarget,
  resolveTaskOverlayTarget,
  updateOverlayDetailStatus,
  type WorkspaceLinkTarget,
} from './link-router';

describe('in-app link-router parser & dispatcher', () => {
  afterEach(() => {
    resetLinkRouter();
    resetComposerBus();
  });

  it('parses canonical com.tumbleweedlabs.outpost://open?path=... and .dev deep links and round-trips cleanly', () => {
    const emailThread = parseOutpostLink(
      'com.tumbleweedlabs.outpost://open?path=%2Fmail%2Fthreads%2Fthr_42',
    );
    expect(emailThread).toEqual({
      type: 'workspace-item',
      built: true,
      rawUrl: 'com.tumbleweedlabs.outpost://open?path=%2Fmail%2Fthreads%2Fthr_42',
      target: {
        kind: 'email-thread',
        appId: 'email',
        id: 'thr_42',
        canonicalPath: '/mail/threads/thr_42',
      },
    });
    if (emailThread?.type === 'workspace-item') {
      expect(buildOutpostOpenUrl(emailThread.target)).toBe(
        'com.tumbleweedlabs.outpost://open?path=%2Fmail%2Fthreads%2Fthr_42',
      );
    }

    const devEmailMsg = parseOutpostLink(
      'com.tumbleweedlabs.outpost.dev://open?path=%2Fmail%2Fmessages%2Fmsg_99%3Fmid%3Dabc%2540example.test%26account_id%3Dacc_1',
    );
    expect(devEmailMsg).toEqual({
      type: 'workspace-item',
      built: true,
      rawUrl:
        'com.tumbleweedlabs.outpost.dev://open?path=%2Fmail%2Fmessages%2Fmsg_99%3Fmid%3Dabc%2540example.test%26account_id%3Dacc_1',
      target: {
        kind: 'email-message',
        appId: 'email',
        id: 'msg_99',
        messageIdHeader: 'abc@example.test',
        accountId: 'acc_1',
        canonicalPath: '/mail/messages/msg_99?mid=abc%40example.test&account_id=acc_1',
      },
    });

    const contact = parseOutpostLink(
      'com.tumbleweedlabs.outpost://open?path=%2Fcontacts%2Fcnt_77%3Faddress_book_id%3Dab_2',
    );
    expect(contact).toEqual({
      type: 'workspace-item',
      built: true,
      rawUrl: 'com.tumbleweedlabs.outpost://open?path=%2Fcontacts%2Fcnt_77%3Faddress_book_id%3Dab_2',
      target: {
        kind: 'contact',
        appId: 'contacts',
        id: 'cnt_77',
        addressBookId: 'ab_2',
        canonicalPath: '/contacts/cnt_77?address_book_id=ab_2',
      },
    });
  });

  it('promotes Calendar events (event / calendar_event) and Tasks (task / T-n) to built targets while keeping Notes and Drive unbuilt', () => {
    expect(BUILT_LINK_APPS).toEqual(['email', 'contacts', 'calendar', 'tasks']);
    expect(isBuiltLinkApp('email')).toBe(true);
    expect(isBuiltLinkApp('contacts')).toBe(true);
    expect(isBuiltLinkApp('calendar')).toBe(true);
    expect(isBuiltLinkApp('tasks')).toBe(true);
    expect(isBuiltLinkApp('notes')).toBe(false);
    expect(isBuiltLinkApp('drive')).toBe(false);

    // Legacy Wave 1 helper remains exported for backward compatibility.
    expect(isWave1BuiltApp('email')).toBe(true);
    expect(isWave1BuiltApp('contacts')).toBe(true);

    expect(isBuiltLinkTargetKind('email-thread')).toBe(true);
    expect(isBuiltLinkTargetKind('email-message')).toBe(true);
    expect(isBuiltLinkTargetKind('contact')).toBe(true);
    expect(isBuiltLinkTargetKind('calendar-event')).toBe(true);
    expect(isBuiltLinkTargetKind('task')).toBe(true);
    expect(isBuiltLinkTargetKind('note')).toBe(false);
    expect(isBuiltLinkTargetKind('drive-file')).toBe(false);

    const contactItem = parseOutpostLink('outpost-item://contact/cnt_42', { label: 'Alice Chen' });
    expect(contactItem).toMatchObject({
      type: 'workspace-item',
      built: true,
      target: {
        kind: 'contact',
        appId: 'contacts',
        id: 'cnt_42',
        label: 'Alice Chen',
      },
    });

    const builtWave2Cases = [
      { uri: 'outpost-item://task/T-01', kind: 'task', appId: 'tasks', id: 'T-01' },
      { uri: 'outpost-item://task/tsk_42', kind: 'task', appId: 'tasks', id: 'tsk_42' },
      {
        uri: 'outpost-item://event/evt_12?uid=standup%40example.test&occ=2026-12-19T09%3A00%3A00Z&date=2026-12-19',
        kind: 'calendar-event',
        appId: 'calendar',
        id: 'evt_12',
        uid: 'standup@example.test',
        occurrence: '2026-12-19T09:00:00Z',
        date: '2026-12-19',
      },
      {
        uri: 'outpost-item://calendar_event/evt_88?uid=moved%40example.test&date=2026-12-20',
        kind: 'calendar-event',
        appId: 'calendar',
        id: 'evt_88',
        uid: 'moved@example.test',
        date: '2026-12-20',
      },
      {
        uri: 'com.tumbleweedlabs.outpost://open?path=%2Ftasks%2FT-99',
        kind: 'task',
        appId: 'tasks',
        id: 'T-99',
      },
      {
        uri: '/calendar/events/evt_55?uid=design%40example.test&recurrence_id=2026-12-21T14%3A00%3A00Z&date=2026-12-21',
        kind: 'calendar-event',
        appId: 'calendar',
        id: 'evt_55',
        uid: 'design@example.test',
        occurrence: '2026-12-21T14:00:00Z',
        date: '2026-12-21',
      },
    ] as const;

    for (const tc of builtWave2Cases) {
      const parsed = parseOutpostLink(tc.uri);
      expect(parsed).toMatchObject({
        type: 'workspace-item',
        built: true,
        target: {
          kind: tc.kind,
          appId: tc.appId,
          id: tc.id,
          ...('uid' in tc ? { uid: tc.uid } : {}),
          ...('occurrence' in tc ? { occurrence: tc.occurrence } : {}),
          ...('date' in tc ? { date: tc.date } : {}),
        },
      });
    }

    const unbuiltWave3Cases = [
      { uri: 'outpost-item://note/note_8', kind: 'note', appId: 'notes', id: 'note_8' },
      { uri: 'outpost-item://file/drv_5', kind: 'drive-file', appId: 'drive', id: 'drv_5' },
      { uri: '/notes/note_19', kind: 'note', appId: 'notes', id: 'note_19' },
      { uri: '/drive/files/file_33', kind: 'drive-file', appId: 'drive', id: 'file_33' },
    ] as const;

    for (const tc of unbuiltWave3Cases) {
      const parsed = parseOutpostLink(tc.uri);
      expect(parsed).toMatchObject({
        type: 'workspace-item',
        built: false,
        target: { kind: tc.kind, appId: tc.appId, id: tc.id },
      });
    }
  });

  it('rejects dangerous and unknown schemes safely without throwing', () => {
    for (const bad of [
      '',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      'file:///etc/passwd',
      'https://evil.example.test/phish',
      'com.tumbleweedlabs.outpost://open',
      'com.tumbleweedlabs.outpost://open?path=%2Funknown%2F123',
      'outpost-item://unknown/123',
      'outpost-item://contact/',
    ]) {
      expect(parseOutpostLink(bad)).toBeNull();
      expect(openInAppLink(bad)).toEqual({ handled: false, reason: 'invalid_link' });
    }
  });

  it('dispatches mailto: links directly to composer-bus without pushing an overlay', () => {
    const seeds: ComposerSeed[] = [];
    const unsubscribe = subscribeComposerRequests((req) => seeds.push(req.seed));

    const result = openInAppLink('mailto:team@example.test?subject=Hello');
    expect(result).toMatchObject({
      handled: true,
      action: 'composer',
      seed: {
        mode: 'new',
        to: [{ email: 'team@example.test' }],
        subject: 'Hello',
        source: 'mailto',
      },
    });
    expect(seeds).toHaveLength(1);
    expect(getOverlayDetailStack()).toHaveLength(0);

    unsubscribe();
  });

  it('stacks nested built item links (Email, Contact, Calendar event, Task), supports graceful status updates, unwinds one at a time, and refuses unbuilt Wave 3 targets', () => {
    const first = openInAppLink('com.tumbleweedlabs.outpost://open?path=%2Fmail%2Fthreads%2Fthr_1');
    expect(first.handled).toBe(true);
    expect(getOverlayDetailStack()).toHaveLength(1);

    const second = openInAppLink('outpost-item://contact/cnt_2', { label: 'Maya Lin' });
    expect(second.handled).toBe(true);
    expect(getOverlayDetailStack()).toHaveLength(2);

    const third = openInAppLink('outpost-item://event/evt_7?uid=sync%40example.test&date=2026-12-20', {
      label: 'Weekly Sync',
    });
    expect(third.handled).toBe(true);
    expect(getOverlayDetailStack()).toHaveLength(3);

    const fourth = openInAppLink('outpost-item://task/T-05', { label: 'Ship Wave 2' });
    expect(fourth.handled).toBe(true);
    expect(getOverlayDetailStack()).toHaveLength(4);

    // Unbuilt Wave 3 links (Notes and Drive) do NOT push a broken overlay.
    const unbuiltNote = openInAppLink('outpost-item://note/note_8', { label: 'Release notes' });
    expect(unbuiltNote).toMatchObject({
      handled: false,
      reason: 'unbuilt_app',
      target: { kind: 'note', appId: 'notes', id: 'note_8' },
    });
    const unbuiltDrive = openInAppLink('outpost-item://file/drv_5', { label: 'Spec.pdf' });
    expect(unbuiltDrive).toMatchObject({
      handled: false,
      reason: 'unbuilt_app',
      target: { kind: 'drive-file', appId: 'drive', id: 'drv_5' },
    });
    expect(getOverlayDetailStack()).toHaveLength(4);

    // Update top entry status gracefully (e.g. moved / trashed / deleted / offline).
    const topId = getOverlayDetailStack()[3]!.entryId;
    updateOverlayDetailStatus(topId, {
      status: 'trashed',
      message: 'This task is in Trash.',
      toastMessage: 'This task is in Trash.',
      trashView: 'tasks',
    });
    expect(getOverlayDetailStack()[3]?.status).toBe('trashed');
    expect(getOverlayDetailStack()[3]?.statusMessage).toBe('This task is in Trash.');
    expect(getOverlayDetailStack()[3]?.toastMessage).toBe('This task is in Trash.');
    expect(getOverlayDetailStack()[3]?.trashView).toBe('tasks');

    // Unwind one at a time: Task -> Calendar event -> Contact -> Email.
    expect(popOverlayDetail()?.target.id).toBe('T-05');
    expect(popOverlayDetail()?.target.id).toBe('evt_7');
    expect(popOverlayDetail()?.target.id).toBe('cnt_2');
    expect(getOverlayDetailStack()).toHaveLength(1);
    expect(getOverlayDetailStack()[0]?.target.id).toBe('thr_1');

    const poppedFirst = popOverlayDetail();
    expect(poppedFirst?.target.id).toBe('thr_1');
    expect(getOverlayDetailStack()).toHaveLength(0);

    // closeAll clears multi-item stack cleanly.
    openInAppLink('/calendar/events/evt_a');
    openInAppLink('/tasks/T-12');
    expect(getOverlayDetailStack()).toHaveLength(2);
    closeAllOverlayDetails();
    expect(getOverlayDetailStack()).toHaveLength(0);
  });
});

type CalendarEventDocument = components['schemas']['CalendarEventDocument'];
type TaskResource = components['schemas']['TaskResource'];

function makeEventDoc(overrides: Partial<CalendarEventDocument> = {}): CalendarEventDocument {
  return {
    id: 'evt_1',
    calendar_id: 'cal_work',
    summary: 'Design Review',
    start: '2026-12-20T10:00:00Z',
    end: '2026-12-20T11:00:00Z',
    wall_start: '2026-12-20T10:00:00',
    wall_end: '2026-12-20T11:00:00',
    timezone: 'UTC',
    availability: 'busy',
    editable_start: true,
    recurring: false,
    etag: '"ev1"',
    icalendar: '',
    alarm_offsets: null,
    other_alarms: 0,
    attendees: null,
    can_counter: false,
    ...overrides,
  };
}

function makeTaskResource(overrides: Partial<TaskResource> = {}): TaskResource {
  return {
    id: 'tsk_12',
    task_number: 12,
    ref: 'T-12',
    column_id: 'col_inbox',
    title: 'Prepare launch checklist',
    description: 'Check every item before release.',
    priority: 'high',
    position: '100',
    has_recurrence: false,
    created_at: '2026-12-18T08:00:00Z',
    updated_at: '2026-12-19T08:00:00Z',
    version: 1,
    etag: '"t1"',
    ...overrides,
  };
}

function createFakeApiClient(handlers: {
  readonly get?: (path: string, init?: unknown) => Promise<unknown>;
  readonly post?: (path: string, init?: unknown) => Promise<unknown>;
}): OutpostApiClient {
  return {
    GET: jest.fn((p: string, init?: unknown) =>
      handlers.get ? handlers.get(p, init) : Promise.resolve({ response: { status: 404 }, error: { status: 404, detail: 'Not found' } }),
    ),
    POST: jest.fn((p: string, init?: unknown) =>
      handlers.post ? handlers.post(p, init) : Promise.resolve({ response: { status: 404 }, error: { status: 404, detail: 'Not found' } }),
    ),
  } as unknown as OutpostApiClient;
}

describe('web-parity Calendar event & Task overlay target resolution', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-link-router-'));
  });

  afterEach(async () => {
    resetLinkRouter();
    await rm(tempDir, { recursive: true, force: true });
  });

  it('heals moved Calendar events via iCalendar UID when direct event ID returns 404', async () => {
    const healedDoc = makeEventDoc({
      id: 'evt_healed',
      calendar_id: 'cal_personal',
      summary: 'Weekly Standup',
      start: '2026-12-21T09:00:00Z',
      end: '2026-12-21T09:30:00Z',
    });

    const apiClient = createFakeApiClient({
      get: async (routePath, init) => {
        const eventId = (init as { params?: { path?: { id?: string } } })?.params?.path?.id;
        if (routePath === '/api/v1/calendar/events/{id}' && eventId === 'evt_old') {
          return {
            response: { status: 404, ok: false },
            error: { status: 404, code: 'not_found', detail: 'Not found' },
          };
        }
        if (routePath === '/api/v1/calendar/events/{id}' && eventId === 'evt_healed') {
          return {
            response: { status: 200, ok: true },
            data: healedDoc,
          };
        }
        return { response: { status: 404, ok: false }, error: { status: 404 } };
      },
      post: async (routePath, init) => {
        if (routePath === '/api/v1/notes/resolve-item-link') {
          const body = (init as { body?: Record<string, unknown> })?.body;
          expect(body).toEqual({
            kind: 'event',
            target_id: 'evt_old',
            fallback_key: 'standup@example.test',
            recurrence_id: '2026-12-21T09:00:00Z',
            date: '2026-12-21',
          });
          return {
            response: { status: 200, ok: true },
            data: {
              status: 'live',
              kind: 'event',
              target_id: 'evt_healed',
              title: 'Weekly Standup',
              canonical_uri:
                'outpost-item://event/evt_healed?uid=standup%40example.test&occ=2026-12-21T09%3A00%3A00Z&date=2026-12-21',
              calendar_id: 'cal_personal',
              uid: 'standup@example.test',
              date: '2026-12-21',
              recurrence_id: '2026-12-21T09:00:00Z',
            },
          };
        }
        return { response: { status: 404, ok: false }, error: { status: 404 } };
      },
    });

    const target: WorkspaceLinkTarget = {
      kind: 'calendar-event',
      appId: 'calendar',
      id: 'evt_old',
      uid: 'standup@example.test',
      occurrence: '2026-12-21T09:00:00Z',
      date: '2026-12-21',
      label: 'Weekly Standup',
      canonicalPath:
        '/calendar/events/evt_old?uid=standup%40example.test&occ=2026-12-21T09%3A00%3A00Z&date=2026-12-21',
    };

    const resolved = await resolveCalendarEventOverlayTarget({
      target,
      apiClient,
      isOffline: false,
    });

    expect(resolved.kind).toBe('healed');
    if (resolved.kind === 'healed') {
      expect(resolved.previousId).toBe('evt_old');
      expect(resolved.document.id).toBe('evt_healed');
      expect(resolved.resolvedTarget.id).toBe('evt_healed');
      expect(resolved.resolvedTarget.calendarId).toBe('cal_personal');
      expect(resolved.resolvedTarget.date).toBe('2026-12-21');
    }
  });

  it('detects trashed Calendar events via Calendar Trash and permanently deleted Calendar events', async () => {
    const apiClientTrash = createFakeApiClient({
      get: async (routePath) => {
        if (routePath === '/api/v1/calendar/trash') {
          return {
            response: { status: 200, ok: true },
            data: {
              items: [
                {
                  id: 'evt_trashed',
                  calendar_id: 'cal_work',
                  calendar_name: 'Work',
                  calendar_color: '#3b82f6',
                  summary: 'Cancelled Offsite',
                  starts_at: '2026-12-22T10:00:00Z',
                  deleted_at: '2026-12-19T12:00:00Z',
                },
              ],
              has_more: false,
              next_cursor: null,
              retention_days: 30,
            },
          };
        }
        return { response: { status: 404, ok: false }, error: { status: 404 } };
      },
      post: async (routePath) => {
        if (routePath === '/api/v1/notes/resolve-item-link') {
          return {
            response: { status: 200, ok: true },
            data: {
              status: 'deleted',
              kind: 'event',
              target_id: 'evt_trashed',
              title: '',
              canonical_uri: 'outpost-item://event/evt_trashed',
            },
          };
        }
        return { response: { status: 404, ok: false }, error: { status: 404 } };
      },
    });

    const trashedRes = await resolveCalendarEventOverlayTarget({
      target: {
        kind: 'calendar-event',
        appId: 'calendar',
        id: 'evt_trashed',
        label: 'Cancelled Offsite',
        canonicalPath: '/calendar/events/evt_trashed',
      },
      apiClient: apiClientTrash,
      isOffline: false,
    });
    expect(trashedRes).toMatchObject({
      kind: 'trashed',
      trashView: 'calendar',
      trashTitle: 'Cancelled Offsite',
      message: 'This event is in Trash.',
    });

    const apiClientDeleted = createFakeApiClient({
      get: async (routePath) => {
        if (routePath === '/api/v1/calendar/trash') {
          return {
            response: { status: 200, ok: true },
            data: { items: [], has_more: false, next_cursor: null, retention_days: 30 },
          };
        }
        return { response: { status: 404, ok: false }, error: { status: 404 } };
      },
      post: async (routePath) => {
        if (routePath === '/api/v1/notes/resolve-item-link') {
          return {
            response: { status: 200, ok: true },
            data: {
              status: 'deleted',
              kind: 'event',
              target_id: 'evt_gone',
              title: '',
              canonical_uri: 'outpost-item://event/evt_gone',
            },
          };
        }
        return { response: { status: 404, ok: false }, error: { status: 404 } };
      },
    });

    const deletedRes = await resolveCalendarEventOverlayTarget({
      target: {
        kind: 'calendar-event',
        appId: 'calendar',
        id: 'evt_gone',
        label: 'Removed Meeting',
        canonicalPath: '/calendar/events/evt_gone',
      },
      apiClient: apiClientDeleted,
      isOffline: false,
    });
    expect(deletedRes).toMatchObject({
      kind: 'deleted',
      message: 'This event was deleted.',
    });
  });

  it('serves cached Calendar events offline from TanStack Query cache or cache.db FTS5, else reports "Can\'t open this offline"', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    const cachedDoc = makeEventDoc({ id: 'evt_qcache', summary: 'Cached Query Event' });
    queryClient.setQueryData(['calendar', 'event', 'evt_qcache', ''], cachedDoc);

    const fromQuery = await resolveCalendarEventOverlayTarget({
      target: {
        kind: 'calendar-event',
        appId: 'calendar',
        id: 'evt_qcache',
        canonicalPath: '/calendar/events/evt_qcache',
      },
      queryClient,
      isOffline: true,
    });
    expect(fromQuery).toMatchObject({
      kind: 'cached-offline',
      document: { id: 'evt_qcache', summary: 'Cached Query Event' },
    });

    // Now test cache.db FTS5 fallback when not in TanStack Query cache
    const driver = createNodeSqliteDriver();
    const opened = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver,
    });
    try {
      await upsertCalendarSearchItems(opened.store, [
        {
          eventId: 'evt_fts',
          calendarId: 'cal_work',
          calendarName: 'Work',
          summary: 'Offline Indexed Sync',
          location: 'Room 4B',
          description: 'Cached notes',
          attendees: ['maya@example.test'],
          start: '2026-12-23T15:00:00Z',
          end: '2026-12-23T16:00:00Z',
          wallStart: '2026-12-23T15:00:00',
          wallEnd: '2026-12-23T16:00:00',
          timezone: 'UTC',
          allDay: false,
          recurring: false,
          etag: '"fts1"',
        },
      ]);

      const fromFts = await resolveCalendarEventOverlayTarget({
        target: {
          kind: 'calendar-event',
          appId: 'calendar',
          id: 'evt_fts',
          canonicalPath: '/calendar/events/evt_fts',
        },
        queryClient,
        cacheStore: opened.store,
        isOffline: true,
      });
      expect(fromFts.kind).toBe('cached-offline');
      if (fromFts.kind === 'cached-offline') {
        expect(fromFts.document.id).toBe('evt_fts');
        expect(fromFts.document.summary).toBe('Offline Indexed Sync');
        expect(fromFts.document.location).toBe('Room 4B');
        expect(fromFts.document.attendees).toEqual(['maya@example.test']);
      }

      const missingOffline = await resolveCalendarEventOverlayTarget({
        target: {
          kind: 'calendar-event',
          appId: 'calendar',
          id: 'evt_uncached',
          canonicalPath: '/calendar/events/evt_uncached',
        },
        queryClient,
        cacheStore: opened.store,
        isOffline: true,
      });
      expect(missingOffline).toEqual({
        kind: 'offline-unavailable',
        message: "Can't open this offline",
      });
    } finally {
      queryClient.clear();
      await opened.store.close();
    }
  });

  it('resolves live, trashed, deleted, and offline-cached Tasks (by tsk_ ID or T-n ref)', async () => {
    const trashedTask = makeTaskResource({
      id: 'tsk_trash',
      ref: 'T-40',
      title: 'Old spec draft',
      deleted_at: '2026-12-19T14:00:00Z',
    });

    const apiClient = createFakeApiClient({
      get: async (routePath, init) => {
        const id = (init as { params?: { path?: { id?: string } } })?.params?.path?.id;
        if (routePath === '/api/v1/tasks/{id}' && id === 'T-12') {
          return { response: { status: 200, ok: true }, data: makeTaskResource() };
        }
        if (routePath === '/api/v1/tasks/{id}' && id === 'T-40') {
          return { response: { status: 200, ok: true }, data: trashedTask };
        }
        return { response: { status: 404, ok: false }, error: { status: 404 } };
      },
      post: async (routePath) => {
        if (routePath === '/api/v1/notes/resolve-item-link') {
          return {
            response: { status: 200, ok: true },
            data: {
              status: 'deleted',
              kind: 'task',
              target_id: 'T-999',
              title: '',
              canonical_uri: 'outpost-item://task/T-999',
            },
          };
        }
        return { response: { status: 404, ok: false }, error: { status: 404 } };
      },
    });

    const live = await resolveTaskOverlayTarget({
      target: { kind: 'task', appId: 'tasks', id: 'T-12', canonicalPath: '/tasks/T-12' },
      apiClient,
      timezone: 'UTC',
      isOffline: false,
    });
    expect(live).toMatchObject({
      kind: 'live',
      task: { id: 'tsk_12', ref: 'T-12', title: 'Prepare launch checklist' },
    });

    const trashed = await resolveTaskOverlayTarget({
      target: { kind: 'task', appId: 'tasks', id: 'T-40', canonicalPath: '/tasks/T-40' },
      apiClient,
      timezone: 'UTC',
      isOffline: false,
    });
    expect(trashed).toMatchObject({
      kind: 'trashed',
      trashView: 'tasks',
      trashTitle: 'Old spec draft',
      message: 'This task is in Trash.',
    });

    const deleted = await resolveTaskOverlayTarget({
      target: { kind: 'task', appId: 'tasks', id: 'T-999', canonicalPath: '/tasks/T-999' },
      apiClient,
      timezone: 'UTC',
      isOffline: false,
    });
    expect(deleted).toMatchObject({
      kind: 'deleted',
      message: 'This task was deleted.',
    });

    // Offline cache.db FTS5 resolution by T-n ref + missing offline message
    const driver = createNodeSqliteDriver();
    const opened = await openCacheDatabase({
      dbPath: path.join(tempDir, 'tasks-cache.db'),
      driver,
    });
    try {
      await upsertTaskSearchItems(opened.store, [
        {
          taskId: 'tsk_fts_77',
          taskNumber: 77,
          ref: 'T-77',
          columnId: 'col_inbox',
          columnName: 'Inbox',
          title: 'Offline FTS Task',
          description: 'Cached markdown body',
          priority: 'medium',
          dueDate: '2026-12-25',
          tags: ['release'],
          hasRecurrence: false,
          isBlocked: false,
          etag: '"fts77"',
          updatedAt: '2026-12-19T08:00:00Z',
        },
      ]);

      const fromFts = await resolveTaskOverlayTarget({
        target: { kind: 'task', appId: 'tasks', id: 'T-77', canonicalPath: '/tasks/T-77' },
        cacheStore: opened.store,
        timezone: 'UTC',
        isOffline: true,
      });
      expect(fromFts.kind).toBe('cached-offline');
      if (fromFts.kind === 'cached-offline') {
        expect(fromFts.task.id).toBe('tsk_fts_77');
        expect(fromFts.task.ref).toBe('T-77');
        expect(fromFts.task.title).toBe('Offline FTS Task');
        expect(fromFts.task.tags).toEqual(['release']);
      }

      const missing = await resolveTaskOverlayTarget({
        target: { kind: 'task', appId: 'tasks', id: 'T-888', canonicalPath: '/tasks/T-888' },
        cacheStore: opened.store,
        timezone: 'UTC',
        isOffline: true,
      });
      expect(missing).toEqual({
        kind: 'offline-unavailable',
        message: "Can't open this offline",
      });
    } finally {
      await opened.store.close();
    }
  });

  it('distinguishes online HTTP 403/500 errors from offline mode and caches resolved live items into TanStack Query (S3 + N6)', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    const cachedDoc = makeEventDoc({ id: 'evt_500', summary: 'Cached Event' });
    queryClient.setQueryData(['calendar', 'event', 'evt_500', ''], cachedDoc);

    const apiClient = createFakeApiClient({
      get: async (routePath, init) => {
        const id = (init as { params?: { path?: { id?: string } } })?.params?.path?.id;
        if (routePath === '/api/v1/calendar/events/{id}' && id === 'evt_500') {
          return {
            response: { status: 500, ok: false },
            error: { status: 500, code: 'internal_error', detail: 'Server failed' },
          };
        }
        if (routePath === '/api/v1/tasks/{id}' && id === 'T-403') {
          return {
            response: { status: 403, ok: false },
            error: { status: 403, code: 'forbidden', detail: 'Access denied' },
          };
        }
        if (routePath === '/api/v1/calendar/events/{id}' && id === 'evt_live_cache') {
          return {
            response: { status: 200, ok: true },
            data: makeEventDoc({ id: 'evt_live_cache', summary: 'Live Event Cached' }),
          };
        }
        if (routePath === '/api/v1/tasks/{id}' && id === 'T-12') {
          return {
            response: { status: 200, ok: true },
            data: makeTaskResource({ id: 'tsk_12', ref: 'T-12', title: 'Live Task Cached' }),
          };
        }
        return { response: { status: 404, ok: false }, error: { status: 404 } };
      },
    });

    try {
      const eventErr = await resolveCalendarEventOverlayTarget({
        target: {
          kind: 'calendar-event',
          appId: 'calendar',
          id: 'evt_500',
          canonicalPath: '/calendar/events/evt_500',
        },
        apiClient,
        queryClient,
        isOffline: false,
      });
      expect(eventErr).toMatchObject({ kind: 'error', status: 500 });

      const taskErr = await resolveTaskOverlayTarget({
        target: { kind: 'task', appId: 'tasks', id: 'T-403', canonicalPath: '/tasks/T-403' },
        apiClient,
        queryClient,
        timezone: 'UTC',
        isOffline: false,
      });
      expect(taskErr).toMatchObject({ kind: 'error', status: 403 });

      const liveEvent = await resolveCalendarEventOverlayTarget({
        target: {
          kind: 'calendar-event',
          appId: 'calendar',
          id: 'evt_live_cache',
          canonicalPath: '/calendar/events/evt_live_cache',
        },
        apiClient,
        queryClient,
        isOffline: false,
      });
      expect(liveEvent.kind).toBe('live');
      expect(queryClient.getQueryData(['calendar', 'event', 'evt_live_cache', ''])).toMatchObject({
        id: 'evt_live_cache',
        summary: 'Live Event Cached',
      });

      const liveTask = await resolveTaskOverlayTarget({
        target: { kind: 'task', appId: 'tasks', id: 'T-12', canonicalPath: '/tasks/T-12' },
        apiClient,
        queryClient,
        timezone: 'UTC',
        isOffline: false,
      });
      expect(liveTask.kind).toBe('live');
      expect(queryClient.getQueryData(['tasks', 'detail', 'tsk_12'])).toMatchObject({
        id: 'tsk_12',
        ref: 'T-12',
      });
      expect(queryClient.getQueryData(['tasks', 'detail', 'T-12'])).toMatchObject({
        id: 'tsk_12',
        ref: 'T-12',
      });
    } finally {
      queryClient.clear();
    }
  });
});
