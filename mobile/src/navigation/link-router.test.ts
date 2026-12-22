import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { components, OutpostApiClient } from '@outpost/api-client';
import { QueryClient } from '@tanstack/react-query';

import {
  openCacheDatabase,
  upsertCalendarSearchItems,
  upsertDriveSearchItems,
  upsertNotesOfflineText,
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
  normalizeInstanceOrigin,
  openInAppLink,
  parseOutpostLink,
  parseWorkspacePath,
  popOverlayDetail,
  resetLinkRouter,
  resolveCalendarEventOverlayTarget,
  resolveDriveOverlayTarget,
  resolveNoteOverlayTarget,
  resolvePushTargetFields,
  resolveTaskOverlayTarget,
  updateOverlayDetailStatus,
  validateLinkInstanceOrigin,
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

  it('promotes all six Apps (including Notes and Drive) into BUILT_LINK_APPS and parses Note, Drive file, and Drive folder links', () => {
    expect(BUILT_LINK_APPS).toEqual(['email', 'contacts', 'calendar', 'tasks', 'notes', 'drive']);
    expect(isBuiltLinkApp('email')).toBe(true);
    expect(isBuiltLinkApp('contacts')).toBe(true);
    expect(isBuiltLinkApp('calendar')).toBe(true);
    expect(isBuiltLinkApp('tasks')).toBe(true);
    expect(isBuiltLinkApp('notes')).toBe(true);
    expect(isBuiltLinkApp('drive')).toBe(true);

    expect(isBuiltLinkTargetKind('email-thread')).toBe(true);
    expect(isBuiltLinkTargetKind('email-message')).toBe(true);
    expect(isBuiltLinkTargetKind('contact')).toBe(true);
    expect(isBuiltLinkTargetKind('calendar-event')).toBe(true);
    expect(isBuiltLinkTargetKind('task')).toBe(true);
    expect(isBuiltLinkTargetKind('note')).toBe(true);
    expect(isBuiltLinkTargetKind('drive-file')).toBe(true);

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

    const builtCases = [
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
      { uri: 'outpost-item://note/note_8', kind: 'note', appId: 'notes', id: 'note_8' },
      { uri: 'outpost-item://file/drv_5', kind: 'drive-file', appId: 'drive', id: 'drv_5' },
      {
        uri: 'outpost-item://folder/fld_9',
        kind: 'drive-file',
        appId: 'drive',
        id: 'fld_9',
        isFolder: true,
      },
      { uri: '/notes/note_19', kind: 'note', appId: 'notes', id: 'note_19' },
      { uri: '/drive/files/file_33', kind: 'drive-file', appId: 'drive', id: 'file_33' },
      {
        uri: '/drive/folders/fld_44',
        kind: 'drive-file',
        appId: 'drive',
        id: 'fld_44',
        isFolder: true,
      },
    ] as const;

    for (const tc of builtCases) {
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
          ...('isFolder' in tc ? { isFolder: tc.isFolder } : {}),
        },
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

  it('stacks nested built item links across all six Apps (Email, Contact, Calendar, Task, Note, Drive), supports graceful status updates, and unwinds one at a time', () => {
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

    const fourth = openInAppLink('outpost-item://task/T-05', { label: 'Ship Wave 3' });
    expect(fourth.handled).toBe(true);
    expect(getOverlayDetailStack()).toHaveLength(4);

    const fifth = openInAppLink('outpost-item://note/note_8', { label: 'Release notes' });
    expect(fifth).toMatchObject({
      handled: true,
      action: 'overlay',
      entry: { target: { kind: 'note', appId: 'notes', id: 'note_8', label: 'Release notes' } },
    });

    const sixth = openInAppLink('outpost-item://file/drv_5', { label: 'Spec.pdf' });
    expect(sixth).toMatchObject({
      handled: true,
      action: 'overlay',
      entry: { target: { kind: 'drive-file', appId: 'drive', id: 'drv_5', label: 'Spec.pdf' } },
    });
    expect(getOverlayDetailStack()).toHaveLength(6);

    // Update top entry status gracefully (e.g. moved / trashed / deleted / offline).
    const topId = getOverlayDetailStack()[5]!.entryId;
    updateOverlayDetailStatus(topId, {
      status: 'trashed',
      message: 'This file is in Trash.',
      toastMessage: 'This file is in Trash.',
      trashView: 'drive',
    });
    expect(getOverlayDetailStack()[5]?.status).toBe('trashed');
    expect(getOverlayDetailStack()[5]?.statusMessage).toBe('This file is in Trash.');
    expect(getOverlayDetailStack()[5]?.toastMessage).toBe('This file is in Trash.');
    expect(getOverlayDetailStack()[5]?.trashView).toBe('drive');

    // Unwind one at a time: Drive -> Note -> Task -> Calendar event -> Contact -> Email.
    expect(popOverlayDetail()?.target.id).toBe('drv_5');
    expect(popOverlayDetail()?.target.id).toBe('note_8');
    expect(popOverlayDetail()?.target.id).toBe('T-05');
    expect(popOverlayDetail()?.target.id).toBe('evt_7');
    expect(popOverlayDetail()?.target.id).toBe('cnt_2');
    expect(getOverlayDetailStack()).toHaveLength(1);
    expect(getOverlayDetailStack()[0]?.target.id).toBe('thr_1');

    const poppedFirst = popOverlayDetail();
    expect(poppedFirst?.target.id).toBe('thr_1');
    expect(getOverlayDetailStack()).toHaveLength(0);

    // closeAll clears multi-item stack cleanly.
    openInAppLink('/notes/note_a');
    openInAppLink('/drive/files/drv_b');
    expect(getOverlayDetailStack()).toHaveLength(2);
    closeAllOverlayDetails();
    expect(getOverlayDetailStack()).toHaveLength(0);
  });

  it('resolves all four server push detail query routes via parseWorkspacePath and parseOutpostLink', () => {
    // 1. /mail?message=... (thread vs flat message)
    expect(parseWorkspacePath('/mail?message=thr_123')).toEqual({
      kind: 'email-thread',
      appId: 'email',
      id: 'thr_123',
      canonicalPath: '/mail/threads/thr_123',
    });
    expect(parseWorkspacePath('/mail?message=msg_456&account_id=acc_1')).toEqual({
      kind: 'email-message',
      appId: 'email',
      id: 'msg_456',
      accountId: 'acc_1',
      canonicalPath: '/mail/messages/msg_456?account_id=acc_1',
    });

    // 2. /mail?view=follow_ups&message=...
    expect(parseWorkspacePath('/mail?view=follow_ups&message=thr_789')).toEqual({
      kind: 'email-thread',
      appId: 'email',
      id: 'thr_789',
      view: 'follow_ups',
      canonicalPath: '/mail/threads/thr_789',
    });
    expect(parseWorkspacePath('/mail?view=follow_ups&message=msg_789')).toEqual({
      kind: 'email-message',
      appId: 'email',
      id: 'msg_789',
      view: 'follow_ups',
      canonicalPath: '/mail/messages/msg_789',
    });

    // 3. /calendar?view=agenda&event=...&occurrence=... (exact webpush.go URL shape)
    expect(
      parseWorkspacePath(
        '/calendar?date=2026-12-20&event=evt_42&occurrence=2026-12-20T10%3A00%3A00Z&view=agenda',
      ),
    ).toEqual({
      kind: 'calendar-event',
      appId: 'calendar',
      id: 'evt_42',
      occurrence: '2026-12-20T10:00:00Z',
      date: '2026-12-20',
      canonicalPath:
        '/calendar/events/evt_42?occ=2026-12-20T10%3A00%3A00Z&date=2026-12-20',
    });
    expect(parseWorkspacePath('/calendar?view=agenda&event=evt_single')).toEqual({
      kind: 'calendar-event',
      appId: 'calendar',
      id: 'evt_single',
      canonicalPath: '/calendar/events/evt_single',
    });

    // 4. /tasks/<ref>
    expect(parseWorkspacePath('/tasks/T-42')).toEqual({
      kind: 'task',
      appId: 'tasks',
      id: 'T-42',
      canonicalPath: '/tasks/T-42',
    });
    expect(parseWorkspacePath('/tasks/tsk_0195')).toEqual({
      kind: 'task',
      appId: 'tasks',
      id: 'tsk_0195',
      canonicalPath: '/tasks/tsk_0195',
    });

    // Deep-link wrapper and direct parseOutpostLink parity
    expect(
      parseOutpostLink(
        'com.tumbleweedlabs.outpost://open?path=%2Fmail%3Fview%3Dfollow_ups%26message%3Dthr_55',
      ),
    ).toMatchObject({
      type: 'workspace-item',
      built: true,
      target: {
        kind: 'email-thread',
        appId: 'email',
        id: 'thr_55',
        view: 'follow_ups',
      },
    });
    expect(
      parseOutpostLink(
        '/calendar?view=agenda&event=evt_9&occurrence=2026-12-21T15%3A00%3A00Z',
      ),
    ).toMatchObject({
      type: 'workspace-item',
      built: true,
      target: {
        kind: 'calendar-event',
        appId: 'calendar',
        id: 'evt_9',
        occurrence: '2026-12-21T15:00:00Z',
      },
    });

    // Missing/empty query targets stay safely null
    for (const invalid of [
      '/mail',
      '/mail?message=',
      '/mail?view=follow_ups',
      '/calendar',
      '/calendar?view=agenda',
      '/calendar?view=agenda&event=',
      '/tasks/',
    ]) {
      expect(parseWorkspacePath(invalid)).toBeNull();
    }
  });

  it('resolves structured target_kind/target_id/occurrence push fields alongside and independently of URLs', () => {
    // Exact server PushNotificationDetail target_kind values override prefix heuristics
    expect(
      resolvePushTargetFields({
        url: '/mail?message=opaque_conv_id',
        target_kind: 'mail_thread',
        target_id: 'opaque_conv_id',
        label: 'Alice Chen',
      }),
    ).toEqual({
      kind: 'email-thread',
      appId: 'email',
      id: 'opaque_conv_id',
      label: 'Alice Chen',
      canonicalPath: '/mail/threads/opaque_conv_id',
    });

    expect(
      resolvePushTargetFields({
        url: '/mail?message=msg_101',
        target_kind: 'mail_message',
        target_id: 'msg_101',
      }),
    ).toEqual({
      kind: 'email-message',
      appId: 'email',
      id: 'msg_101',
      canonicalPath: '/mail/messages/msg_101',
    });

    // Follow-up with thread/message preserves follow_ups view
    expect(
      resolvePushTargetFields({
        url: '/mail?view=follow_ups&message=thr_202',
        event_type: 'mail_followup',
        target_kind: 'mail_thread',
        target_id: 'thr_202',
      }),
    ).toEqual({
      kind: 'email-thread',
      appId: 'email',
      id: 'thr_202',
      view: 'follow_ups',
      canonicalPath: '/mail/threads/thr_202',
    });

    // Coarse outpost-push targetKind values (mail, mail_followup, calendar, task)
    expect(
      resolvePushTargetFields({
        targetKind: 'mail',
        targetId: 'thr_coarse',
      }),
    ).toEqual({
      kind: 'email-thread',
      appId: 'email',
      id: 'thr_coarse',
      canonicalPath: '/mail/threads/thr_coarse',
    });
    expect(
      resolvePushTargetFields({
        targetKind: 'mail_followup',
        targetId: 'msg_sent_1',
      }),
    ).toEqual({
      kind: 'email-message',
      appId: 'email',
      id: 'msg_sent_1',
      view: 'follow_ups',
      canonicalPath: '/mail/messages/msg_sent_1',
    });
    // Follow-up referencing only mfu_ (no thread or sent message) returns null so caller lands in follow_ups view
    expect(
      resolvePushTargetFields({
        url: '/mail?view=follow_ups',
        event_type: 'mail_followup',
        target_kind: 'mail_followup',
        target_id: 'mfu_only_1',
      }),
    ).toBeNull();

    // Calendar structured fields inherit date from URL and apply structured occurrence
    expect(
      resolvePushTargetFields({
        url: '/calendar?date=2026-12-20&view=agenda&event=evt_55',
        target_kind: 'calendar_event',
        target_id: 'evt_55',
        occurrence: '2026-12-20T10:00:00Z',
      }),
    ).toEqual({
      kind: 'calendar-event',
      appId: 'calendar',
      id: 'evt_55',
      occurrence: '2026-12-20T10:00:00Z',
      date: '2026-12-20',
      canonicalPath:
        '/calendar/events/evt_55?occ=2026-12-20T10%3A00%3A00Z&date=2026-12-20',
    });

    // Task prefers canonical target_id over human ref when both are supplied
    expect(
      resolvePushTargetFields({
        url: '/tasks/T-42',
        target_kind: 'task',
        target_id: 'tsk_88',
      }),
    ).toEqual({
      kind: 'task',
      appId: 'tasks',
      id: 'tsk_88',
      canonicalPath: '/tasks/tsk_88',
    });

    // parseWorkspacePath also accepts structured push options directly
    expect(
      parseWorkspacePath('/calendar?view=agenda', {
        target_kind: 'calendar_event',
        target_id: 'evt_77',
        occurrence: '2026-12-24T09:00:00Z',
        date: '2026-12-24',
      }),
    ).toEqual({
      kind: 'calendar-event',
      appId: 'calendar',
      id: 'evt_77',
      occurrence: '2026-12-24T09:00:00Z',
      date: '2026-12-24',
      canonicalPath:
        '/calendar/events/evt_77?occ=2026-12-24T09%3A00%3A00Z&date=2026-12-24',
    });

    // Unknown or invalid structured inputs return null safely
    expect(
      resolvePushTargetFields({
        target_kind: 'unknown_kind',
        target_id: 'id_1',
      }),
    ).toBeNull();
    expect(
      resolvePushTargetFields({
        target_kind: 'task',
        target_id: 'bad id with spaces',
      }),
    ).toBeNull();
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

  it('resolves live, moved-to-Drive, trashed, deleted, wikilink, and offline-cached Note targets with web parity via resolve-item-link', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    const dir = await mkdtemp(path.join(tmpdir(), 'outpost-link-note-'));
    const opened = await openCacheDatabase({
      driver: createNodeSqliteDriver(),
      dbPath: path.join(dir, 'cache.db'),
    });

    const apiClient = createFakeApiClient({
      get: async (routePath, init) => {
        const id = (init as { params?: { path?: { id?: string } } })?.params?.path?.id;
        const query = (init as { params?: { query?: Record<string, unknown> } })?.params?.query;
        if (routePath === '/api/v1/drive/items/{id}' && id === 'itm_moved_out') {
          return {
            response: { status: 200, ok: true },
            data: {
              id: 'itm_moved_out',
              name: 'Moved.md',
              path: '/Archive/Moved.md',
              kind: 'file',
              size_bytes: 120,
              modified_at: '2026-12-20T12:00:00Z',
              starred: false,
              etag: '"e1"',
              parent_id: 'fld_archive',
            },
          };
        }
        if (routePath === '/api/v1/notes') {
          return {
            response: { status: 200, ok: true },
            data: { items: [{ id: 'nte_anchor', title: 'Anchor' }], has_more: false, next_cursor: null },
          };
        }
        if (routePath === '/api/v1/notes/{id}/wikilink' && id === 'nte_anchor') {
          if (query?.target === 'Project Spec') {
            return {
              response: { status: 200, ok: true },
              data: {
                status: 'resolved',
                creatable: false,
                target: { id: 'nte_spec_1', title: 'Project Spec', path: '/Notes/Project Spec.md' },
              },
            };
          }
          return {
            response: { status: 200, ok: true },
            data: { status: 'missing', creatable: true },
          };
        }
        return { response: { status: 404, ok: false }, error: { status: 404 } };
      },
      post: async (routePath, init) => {
        const body = (init as { body?: { kind?: string; target_id?: string } })?.body;
        if (routePath === '/api/v1/notes/resolve-item-link' && body?.kind === 'note') {
          if (body.target_id === 'nte_live') {
            return {
              response: { status: 200, ok: true },
              data: {
                status: 'live',
                kind: 'note',
                target_id: 'nte_live',
                title: 'Launch Checklist',
                canonical_uri: 'outpost-item://note/nte_live',
                parent_id: 'fld_notes',
                in_note_folder: true,
                rel_path: 'Notes/Launch Checklist.md',
              },
            };
          }
          if (body.target_id === 'nte_spec_1') {
            return {
              response: { status: 200, ok: true },
              data: {
                status: 'live',
                kind: 'note',
                target_id: 'nte_spec_1',
                title: 'Project Spec',
                canonical_uri: 'outpost-item://note/nte_spec_1',
                parent_id: 'fld_notes',
                in_note_folder: true,
                rel_path: 'Notes/Project Spec.md',
              },
            };
          }
          if (body.target_id === 'itm_moved_out') {
            // Go omits `in_note_folder` (`omitempty`) when false.
            return {
              response: { status: 200, ok: true },
              data: {
                status: 'live',
                kind: 'note',
                target_id: 'itm_moved_out',
                title: 'Moved.md',
                canonical_uri: 'outpost-item://note/itm_moved_out',
                parent_id: 'fld_archive',
                rel_path: 'Archive/Moved.md',
              },
            };
          }
          if (body.target_id === 'nte_trashed') {
            return {
              response: { status: 200, ok: true },
              data: {
                status: 'trashed',
                kind: 'note',
                target_id: 'nte_trashed',
                title: 'Old Retro',
                canonical_uri: 'outpost-item://note/nte_trashed',
                in_note_folder: true,
              },
            };
          }
          if (body.target_id === 'nte_deleted') {
            return {
              response: { status: 200, ok: true },
              data: {
                status: 'deleted',
                kind: 'note',
                target_id: 'nte_deleted',
                title: '',
                canonical_uri: 'outpost-item://note/nte_deleted',
              },
            };
          }
        }
        return { response: { status: 404, ok: false }, error: { status: 404 } };
      },
    });

    try {
      await upsertNotesOfflineText(opened.store, [
        {
          noteId: 'nte_cached',
          title: 'Offline Handbook',
          name: 'Offline Handbook.md',
          path: '/Notes/Offline Handbook.md',
          relPath: 'Notes/Offline Handbook.md',
          parentId: 'fld_notes',
          noteFolderId: 'fld_notes',
          inNoteFolder: true,
          pinned: false,
          tags: ['ops'],
          content: '# Offline Handbook\nAlways available.',
          etag: '"etag-off"',
          modifiedAt: '2026-12-20T10:00:00Z',
        },
      ]);

      const live = await resolveNoteOverlayTarget({
        target: { kind: 'note', appId: 'notes', id: 'nte_live', canonicalPath: '/notes/nte_live' },
        apiClient,
        queryClient,
        cacheStore: opened.store,
        isOffline: false,
      });
      expect(live).toMatchObject({
        kind: 'live',
        noteId: 'nte_live',
        title: 'Launch Checklist',
        resolvedTarget: { kind: 'note', appId: 'notes', id: 'nte_live', label: 'Launch Checklist' },
      });

      const wikilink = await resolveNoteOverlayTarget({
        target: {
          kind: 'note',
          appId: 'notes',
          id: 'Project Spec',
          wikilinkTarget: 'Project Spec',
          label: 'Project Spec',
          canonicalPath: '/notes/Project%20Spec',
        },
        apiClient,
        queryClient,
        cacheStore: opened.store,
        isOffline: false,
      });
      expect(wikilink).toMatchObject({
        kind: 'live',
        noteId: 'nte_spec_1',
        title: 'Project Spec',
        resolvedTarget: { kind: 'note', appId: 'notes', id: 'nte_spec_1' },
      });

      const missingWikilink = await resolveNoteOverlayTarget({
        target: {
          kind: 'note',
          appId: 'notes',
          id: 'Nonexistent Note',
          wikilinkTarget: 'Nonexistent Note',
          label: 'Nonexistent Note',
          canonicalPath: '/notes/Nonexistent%20Note',
        },
        apiClient,
        queryClient,
        cacheStore: opened.store,
        isOffline: false,
      });
      expect(missingWikilink).toEqual({
        kind: 'deleted',
        message: 'This note could not be found.',
      });

      const movedToDrive = await resolveNoteOverlayTarget({
        target: {
          kind: 'note',
          appId: 'notes',
          id: 'itm_moved_out',
          canonicalPath: '/notes/itm_moved_out',
        },
        apiClient,
        queryClient,
        cacheStore: opened.store,
        isOffline: false,
      });
      expect(movedToDrive).toMatchObject({
        kind: 'moved-to-drive',
        item: { id: 'itm_moved_out', name: 'Moved.md', kind: 'file' },
        resolvedTarget: { kind: 'drive-file', appId: 'drive', id: 'itm_moved_out' },
      });

      const trashed = await resolveNoteOverlayTarget({
        target: {
          kind: 'note',
          appId: 'notes',
          id: 'nte_trashed',
          canonicalPath: '/notes/nte_trashed',
        },
        apiClient,
        queryClient,
        cacheStore: opened.store,
        isOffline: false,
      });
      expect(trashed).toMatchObject({
        kind: 'trashed',
        trashView: 'notes',
        trashTitle: 'Old Retro',
        resolvedTarget: { view: 'trash' },
      });

      const deleted = await resolveNoteOverlayTarget({
        target: {
          kind: 'note',
          appId: 'notes',
          id: 'nte_deleted',
          canonicalPath: '/notes/nte_deleted',
        },
        apiClient,
        queryClient,
        cacheStore: opened.store,
        isOffline: false,
      });
      expect(deleted).toEqual({
        kind: 'deleted',
        message: 'This note was deleted.',
      });

      const offlineHit = await resolveNoteOverlayTarget({
        target: {
          kind: 'note',
          appId: 'notes',
          id: 'nte_cached',
          canonicalPath: '/notes/nte_cached',
        },
        cacheStore: opened.store,
        isOffline: true,
      });
      expect(offlineHit).toMatchObject({
        kind: 'cached-offline',
        noteId: 'nte_cached',
        title: 'Offline Handbook',
      });

      const offlineWikilink = await resolveNoteOverlayTarget({
        target: {
          kind: 'note',
          appId: 'notes',
          id: 'Offline Handbook',
          wikilinkTarget: 'Offline Handbook',
          canonicalPath: '/notes/Offline%20Handbook',
        },
        cacheStore: opened.store,
        isOffline: true,
      });
      expect(offlineWikilink).toMatchObject({
        kind: 'cached-offline',
        noteId: 'nte_cached',
        title: 'Offline Handbook',
      });

      const offlineMiss = await resolveNoteOverlayTarget({
        target: {
          kind: 'note',
          appId: 'notes',
          id: 'nte_uncached',
          canonicalPath: '/notes/nte_uncached',
        },
        cacheStore: opened.store,
        isOffline: true,
      });
      expect(offlineMiss).toEqual({
        kind: 'offline-unavailable',
        message: "Can't open this offline",
      });
    } finally {
      await opened.store.close();
      await rm(dir, { recursive: true, force: true });
      queryClient.clear();
    }
  });

  it('resolves live Drive files & folders, moved-to-Notes, trashed, deleted, and offline-cached Drive targets via resolve-item-link', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    const dir = await mkdtemp(path.join(tmpdir(), 'outpost-link-drive-'));
    const opened = await openCacheDatabase({
      driver: createNodeSqliteDriver(),
      dbPath: path.join(dir, 'cache.db'),
    });

    const apiClient = createFakeApiClient({
      get: async (routePath, init) => {
        const id = (init as { params?: { path?: { id?: string } } })?.params?.path?.id;
        if (routePath === '/api/v1/drive/items/{id}' && id === 'drv_pdf') {
          return {
            response: { status: 200, ok: true },
            data: {
              id: 'drv_pdf',
              name: 'Spec.pdf',
              path: '/Docs/Spec.pdf',
              kind: 'file',
              media_type: 'application/pdf',
              size_bytes: 2048,
              modified_at: '2026-12-20T12:00:00Z',
              starred: false,
              etag: '"e-pdf"',
              parent_id: 'fld_docs',
            },
          };
        }
        if (routePath === '/api/v1/drive/items/{id}' && id === 'fld_design') {
          return {
            response: { status: 200, ok: true },
            data: {
              id: 'fld_design',
              name: 'Design Assets',
              path: '/Design Assets',
              kind: 'folder',
              size_bytes: 0,
              modified_at: '2026-12-20T12:00:00Z',
              starred: true,
              etag: '"e-fld"',
              parent_id: null,
            },
          };
        }
        return { response: { status: 404, ok: false }, error: { status: 404 } };
      },
      post: async (routePath, init) => {
        const body = (init as { body?: { kind?: string; target_id?: string } })?.body;
        if (routePath === '/api/v1/notes/resolve-item-link' && body?.kind === 'file') {
          if (body.target_id === 'drv_pdf') {
            // Go omits `is_folder` and `in_note_folder` (`omitempty`) when false.
            return {
              response: { status: 200, ok: true },
              data: {
                status: 'live',
                kind: 'file',
                target_id: 'drv_pdf',
                title: 'Spec.pdf',
                canonical_uri: 'outpost-item://file/drv_pdf',
                parent_id: 'fld_docs',
                rel_path: 'Docs/Spec.pdf',
              },
            };
          }
          if (body.target_id === 'fld_design') {
            return {
              response: { status: 200, ok: true },
              data: {
                status: 'live',
                kind: 'file',
                target_id: 'fld_design',
                title: 'Design Assets',
                canonical_uri: 'outpost-item://file/fld_design',
                is_folder: true,
                rel_path: 'Design Assets',
              },
            };
          }
          if (body.target_id === 'drv_now_note') {
            return {
              response: { status: 200, ok: true },
              data: {
                status: 'live',
                kind: 'file',
                target_id: 'drv_now_note',
                title: 'Architecture Notes',
                canonical_uri: 'outpost-item://file/drv_now_note',
                parent_id: 'fld_notes',
                in_note_folder: true,
                rel_path: 'Notes/Architecture Notes.md',
              },
            };
          }
          if (body.target_id === 'fld_trashed') {
            return {
              response: { status: 200, ok: true },
              data: {
                status: 'trashed',
                kind: 'file',
                target_id: 'fld_trashed',
                title: 'Old Folder',
                canonical_uri: 'outpost-item://file/fld_trashed',
                is_folder: true,
              },
            };
          }
          if (body.target_id === 'drv_gone') {
            return {
              response: { status: 200, ok: true },
              data: {
                status: 'deleted',
                kind: 'file',
                target_id: 'drv_gone',
                title: '',
                canonical_uri: 'outpost-item://file/drv_gone',
              },
            };
          }
        }
        return { response: { status: 404, ok: false }, error: { status: 404 } };
      },
    });

    try {
      await upsertDriveSearchItems(opened.store, [
        {
          itemId: 'drv_offline_file',
          parentId: 'fld_docs',
          kind: 'file',
          name: 'Offline.txt',
          path: '/Docs/Offline.txt',
          mediaType: 'text/plain',
          sizeBytes: 64,
          starred: false,
          hidden: false,
          tags: [],
          modifiedAt: '2026-12-20T09:00:00Z',
          etag: '"e-off"',
        },
      ]);

      const liveFile = await resolveDriveOverlayTarget({
        target: {
          kind: 'drive-file',
          appId: 'drive',
          id: 'drv_pdf',
          canonicalPath: '/drive/files/drv_pdf',
        },
        apiClient,
        queryClient,
        cacheStore: opened.store,
        isOffline: false,
      });
      expect(liveFile).toMatchObject({
        kind: 'live',
        isFolder: false,
        item: { id: 'drv_pdf', name: 'Spec.pdf' },
        resolvedTarget: { kind: 'drive-file', appId: 'drive', id: 'drv_pdf', parentId: 'fld_docs' },
      });

      const liveFolder = await resolveDriveOverlayTarget({
        target: {
          kind: 'drive-file',
          appId: 'drive',
          id: 'fld_design',
          canonicalPath: '/drive/files/fld_design',
        },
        apiClient,
        queryClient,
        cacheStore: opened.store,
        isOffline: false,
      });
      expect(liveFolder).toMatchObject({
        kind: 'live',
        isFolder: true,
        item: { id: 'fld_design', kind: 'folder', name: 'Design Assets' },
        resolvedTarget: { kind: 'drive-file', appId: 'drive', id: 'fld_design', isFolder: true },
      });

      const resolvedAsNote = await resolveDriveOverlayTarget({
        target: {
          kind: 'drive-file',
          appId: 'drive',
          id: 'drv_now_note',
          canonicalPath: '/drive/files/drv_now_note',
        },
        apiClient,
        queryClient,
        cacheStore: opened.store,
        isOffline: false,
      });
      expect(resolvedAsNote).toMatchObject({
        kind: 'resolved-as-note',
        noteId: 'drv_now_note',
        title: 'Architecture Notes',
        resolvedTarget: { kind: 'note', appId: 'notes', id: 'drv_now_note' },
      });

      const trashedFolder = await resolveDriveOverlayTarget({
        target: {
          kind: 'drive-file',
          appId: 'drive',
          id: 'fld_trashed',
          canonicalPath: '/drive/files/fld_trashed',
        },
        apiClient,
        queryClient,
        cacheStore: opened.store,
        isOffline: false,
      });
      expect(trashedFolder).toMatchObject({
        kind: 'trashed',
        trashView: 'drive',
        isFolder: true,
        message: 'This folder is in Trash.',
        resolvedTarget: { view: 'trash', isFolder: true },
      });

      const deletedFile = await resolveDriveOverlayTarget({
        target: {
          kind: 'drive-file',
          appId: 'drive',
          id: 'drv_gone',
          canonicalPath: '/drive/files/drv_gone',
        },
        apiClient,
        queryClient,
        cacheStore: opened.store,
        isOffline: false,
      });
      expect(deletedFile).toEqual({
        kind: 'deleted',
        message: 'This file was deleted.',
      });

      const offlineHit = await resolveDriveOverlayTarget({
        target: {
          kind: 'drive-file',
          appId: 'drive',
          id: 'drv_offline_file',
          canonicalPath: '/drive/files/drv_offline_file',
        },
        cacheStore: opened.store,
        isOffline: true,
      });
      expect(offlineHit).toMatchObject({
        kind: 'cached-offline',
        isFolder: false,
        item: { id: 'drv_offline_file', name: 'Offline.txt', parent_id: 'fld_docs' },
      });

      const offlineMiss = await resolveDriveOverlayTarget({
        target: {
          kind: 'drive-file',
          appId: 'drive',
          id: 'drv_uncached',
          canonicalPath: '/drive/files/drv_uncached',
        },
        cacheStore: opened.store,
        isOffline: true,
      });
      expect(offlineMiss).toEqual({
        kind: 'offline-unavailable',
        message: "Can't open this offline",
      });
    } finally {
      await opened.store.close();
      await rm(dir, { recursive: true, force: true });
      queryClient.clear();
    }
  });
});

describe('link-router instance origin parsing, validation, web routes, and URL builder (#1238)', () => {
  it('normalizes valid instance origins and rejects malformed, userinfo, non-http, or path-bearing values', () => {
    expect(normalizeInstanceOrigin('https://Outpost.Example.COM:443/')).toBe(
      'https://outpost.example.com',
    );
    expect(normalizeInstanceOrigin('https://outpost.example.com:8443')).toBe(
      'https://outpost.example.com:8443',
    );
    expect(normalizeInstanceOrigin('http://localhost:8080/')).toBe('http://localhost:8080');

    for (const invalid of [
      '',
      '   ',
      null,
      undefined,
      'javascript:alert(1)',
      'com.tumbleweedlabs.outpost://open',
      'https://user:pass@outpost.example.com',
      'https://outpost.example.com/mail',
      'https://outpost.example.com/?a=1',
      'https://outpost.example.com/#frag',
      'not-a-url',
    ]) {
      expect(normalizeInstanceOrigin(invalid)).toBeNull();
    }
  });

  it('parses and round-trips instance origin on com.tumbleweedlabs.outpost(.dev)://open URLs', () => {
    const parsed = parseOutpostLink(
      'com.tumbleweedlabs.outpost://open?instance=https%3A%2F%2FOutpost.Example.com%2F&path=%2Ftasks%2FT-42',
    );
    expect(parsed).toEqual({
      type: 'workspace-item',
      built: true,
      rawUrl:
        'com.tumbleweedlabs.outpost://open?instance=https%3A%2F%2FOutpost.Example.com%2F&path=%2Ftasks%2FT-42',
      instanceOrigin: 'https://outpost.example.com',
      target: {
        kind: 'task',
        appId: 'tasks',
        id: 'T-42',
        canonicalPath: '/tasks/T-42',
      },
    });

    if (parsed?.type === 'workspace-item') {
      expect(
        buildOutpostOpenUrl(parsed.target, {
          instanceUrl: 'https://outpost.example.com/',
        }),
      ).toBe(
        'com.tumbleweedlabs.outpost://open?path=%2Ftasks%2FT-42&instance=https%3A%2F%2Foutpost.example.com',
      );
      expect(
        buildOutpostOpenUrl('/mail/threads/thr_7', {
          scheme: 'com.tumbleweedlabs.outpost.dev',
          instanceUrl: 'https://dev.example.com:8443/',
        }),
      ).toBe(
        'com.tumbleweedlabs.outpost.dev://open?path=%2Fmail%2Fthreads%2Fthr_7&instance=https%3A%2F%2Fdev.example.com%3A8443',
      );
    }

    // Rejects deep links with malformed or unsafe instance origin values
    expect(
      parseOutpostLink(
        'com.tumbleweedlabs.outpost://open?path=%2Ftasks%2FT-42&instance=https%3A%2F%2Fevil.test%2Fextra',
      ),
    ).toBeNull();
    expect(
      parseOutpostLink(
        'com.tumbleweedlabs.outpost://open?path=%2Ftasks%2FT-42&instance=javascript%3Aalert(1)',
      ),
    ).toBeNull();
  });

  it('validates link instance origin against signed-in Instance origin', () => {
    expect(validateLinkInstanceOrigin(undefined, 'https://outpost.example.com')).toEqual({
      valid: true,
    });
    expect(
      validateLinkInstanceOrigin('https://outpost.example.com', 'https://OUTPOST.EXAMPLE.COM:443/'),
    ).toEqual({ valid: true });
    expect(validateLinkInstanceOrigin('https://outpost.example.com', null)).toEqual({
      valid: false,
      reason: 'signed_out',
      expectedOrigin: 'https://outpost.example.com',
    });
    expect(
      validateLinkInstanceOrigin('https://other.example.com', 'https://outpost.example.com'),
    ).toEqual({
      valid: false,
      reason: 'instance_mismatch',
      expectedOrigin: 'https://other.example.com',
      actualOrigin: 'https://outpost.example.com',
    });
  });

  it('parses web query item routes (/contacts?contact=, /drive?file=/preview=/folder=) and Workspace App roots while rejecting /s/<token>', () => {
    expect(parseWorkspacePath('/contacts?contact=cnt_12')).toEqual({
      kind: 'contact',
      appId: 'contacts',
      id: 'cnt_12',
      canonicalPath: '/contacts/cnt_12',
    });
    expect(parseWorkspacePath('/drive?file=drv_9')).toEqual({
      kind: 'drive-file',
      appId: 'drive',
      id: 'drv_9',
      canonicalPath: '/drive/files/drv_9',
    });
    expect(parseWorkspacePath('/drive?preview=drv_10')).toEqual({
      kind: 'drive-file',
      appId: 'drive',
      id: 'drv_10',
      canonicalPath: '/drive/files/drv_10',
    });
    expect(parseWorkspacePath('/drive?folder=fld_3')).toEqual({
      kind: 'drive-file',
      appId: 'drive',
      id: 'fld_3',
      isFolder: true,
      canonicalPath: '/drive/folders/fld_3',
    });

    // App-root Workspace paths from Smart App Banner / Android handoff
    expect(
      parseOutpostLink(
        'com.tumbleweedlabs.outpost://open?instance=https%3A%2F%2Foutpost.example.com&path=%2Fmail%3Fview%3Dfollow_ups',
      ),
    ).toEqual({
      type: 'workspace-app',
      appId: 'email',
      view: 'follow_ups',
      canonicalPath: '/mail?view=follow_ups',
      instanceOrigin: 'https://outpost.example.com',
      rawUrl:
        'com.tumbleweedlabs.outpost://open?instance=https%3A%2F%2Foutpost.example.com&path=%2Fmail%3Fview%3Dfollow_ups',
    });
    expect(
      parseOutpostLink(
        'com.tumbleweedlabs.outpost://open?instance=https%3A%2F%2Foutpost.example.com&path=%2Fcalendar',
      ),
    ).toEqual({
      type: 'workspace-app',
      appId: 'calendar',
      canonicalPath: '/calendar',
      instanceOrigin: 'https://outpost.example.com',
      rawUrl:
        'com.tumbleweedlabs.outpost://open?instance=https%3A%2F%2Foutpost.example.com&path=%2Fcalendar',
    });

    // Public Share Links and non-Workspace paths are never parsed as Workspace routes
    expect(parseOutpostLink('/s/abc123token')).toBeNull();
    expect(
      parseOutpostLink('com.tumbleweedlabs.outpost://open?path=%2Fs%2Fabc123token'),
    ).toBeNull();
    expect(parseOutpostLink('/settings/mail')).toBeNull();
  });
});
