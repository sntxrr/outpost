import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { newIdempotencyKey, requireData, type components } from '@outpost/api-client';
import { QueryClient } from '@tanstack/react-query';

import { createMemoryAuthStoreBridge } from '../../modules/outpost-auth-store/src/memory-bridge';
import type { AuthSessionState, RefreshTokenResult } from '../../src/core/contracts';
import {
  createPendingChangesEngine,
  createPendingChangesRegistry,
  registerTaskReplayRules,
} from '../../src/queue';
import {
  buildAddToTasksQuickAddPrefill,
  createCalendarEventFromMailSeed,
  executeAddToTaskLink,
  executeCrossAppNewTask,
  executeUndoAddToTaskLink,
  fetchLinkedTasks,
  fetchMultiLinkedTasks,
  partitionLinkedTasks,
  prepareMailAddToCalendarSeed,
} from '../../src/screens/tasks/cross-app-helpers';
import { createDurableWave2StagingStore, openMobileStorage } from '../../src/storage';
import {
  createNodeSqliteDriver,
  createNodeStorageFilesystem,
} from '../../src/storage/node-sqlite-adapter';
import { connectMobileSseStream, type SyncAuthSession } from '../../src/sync';
import {
  connectFakeMailAccount,
  createTempMobileStorageRoots,
  startTestFakeMailServer,
  startTestOutpostServer,
  type TestMobileSession,
  type TestOutpostServer,
} from './harness';

function createSignedInAuthSession(
  baseUrl: string,
  session: TestMobileSession,
): SyncAuthSession {
  const bridge = createMemoryAuthStoreBridge({
    initialInstallMarker: true,
    initialRecord: {
      instanceUrl: baseUrl,
      clientId: 'outpost-mobile',
      familyId: session.familyId,
      refreshToken: session.refreshToken,
      accessToken: session.accessToken,
      accessExpiresAt: new Date(Date.now() + session.expiresIn * 1000).toISOString(),
      pendingAttemptId: null,
    },
  });

  let state: AuthSessionState = {
    status: 'signed_in',
    instanceUrl: baseUrl,
    familyId: session.familyId,
    userId: session.userId,
    protocolStatus: 'compatible',
    capabilities: [],
  };

  return {
    get state() {
      return state;
    },
    async getAccessToken() {
      const read = await bridge.readCredentials();
      return read.status === 'ok' ? read.record.accessToken : null;
    },
    async refreshSession(options): Promise<RefreshTokenResult> {
      const result = await bridge.refresh({
        force: options?.force ?? true,
        staleAccessToken: options?.staleAccessToken ?? null,
        protocolRevision: 1,
      });
      if (result.status === 'ok') {
        return {
          status: 'ok',
          accessToken: result.accessToken,
          accessExpiresAt: result.accessExpiresAt,
        };
      }
      return {
        status: 'transient_error',
        error: new Error(result.status),
      };
    },
    async signOut() {
      await bridge.clearCredentials();
      state = { status: 'signed_out', reason: 'user_sign_out' };
    },
  };
}

/**
 * Triggers a Mail Account sync and waits event-driven over the live Mail SSE stream
 * until `predicate` returns a non-null result (zero `time.Sleep`, zero fixed deadlines).
 */
async function syncAccountAndWaitFor<T>(
  server: TestOutpostServer,
  session: TestMobileSession,
  accountId: string,
  predicate: () => Promise<T | null>,
  signal?: AbortSignal,
): Promise<T> {
  const streamAbort = new AbortController();
  const combinedSignal = signal
    ? AbortSignal.any([signal, streamAbort.signal])
    : streamAbort.signal;

  let settled = false;
  let checking = false;
  let recheckQueued = false;
  let resolveFound!: (value: T) => void;
  let rejectFound!: (error: unknown) => void;
  const foundPromise = new Promise<T>((resolve, reject) => {
    resolveFound = resolve;
    rejectFound = reject;
  });

  const finishSuccess = (value: T) => {
    if (settled) return;
    settled = true;
    streamAbort.abort();
    resolveFound(value);
  };

  const finishError = (error: unknown) => {
    if (settled) return;
    settled = true;
    streamAbort.abort();
    rejectFound(error);
  };

  const check = () => {
    if (settled) return;
    if (checking) {
      recheckQueued = true;
      return;
    }
    checking = true;
    void (async () => {
      try {
        for (;;) {
          recheckQueued = false;
          if (settled) return;
          const result = await predicate();
          if (result !== null) {
            finishSuccess(result);
            return;
          }
          if (!recheckQueued) return;
        }
      } catch (error) {
        finishError(error);
      } finally {
        checking = false;
      }
    })();
  };

  let syncTriggered = false;
  const streamPromise = connectMobileSseStream({
    instanceUrl: server.baseUrl,
    accessToken: session.accessToken,
    signal: combinedSignal,
    pillars: ['mail'],
    onOpen() {
      if (!syncTriggered) {
        syncTriggered = true;
        void session.apiClient
          .POST('/api/v1/mail/accounts/{id}/sync', {
            params: { path: { id: accountId } },
          })
          .then((res) => {
            if (res.response.status !== 202) {
              finishError(
                new Error(
                  `POST /api/v1/mail/accounts/${accountId}/sync failed (${res.response.status})`,
                ),
              );
              return;
            }
            check();
          })
          .catch(finishError);
      } else {
        check();
      }
    },
    onEvent() {
      check();
    },
  }).then(
    (outcome) => {
      if (!settled) {
        finishError(
          new Error(
            `Mail SSE stream ended before condition met (${outcome.kind}):\n${server.logs()}`,
          ),
        );
      }
    },
    (error) => {
      finishError(error);
    },
  );

  try {
    return await foundPromise;
  } finally {
    streamAbort.abort();
    await streamPromise;
  }
}

describe('Wave 2 live Cross-App integration against real outpost binary (#1126)', () => {
  it('verifies live Calendar CRUD + Trash/Restore, Tasks CRUD, and mobile cross-App helpers for Contact Waiting On and Event & Birthday one-way following', async (t) => {
    const server = await startTestOutpostServer({ signal: t.signal });
    const queryClient = new QueryClient();
    t.after(async () => {
      queryClient.clear();
      await server.stop();
    });

    const session = await server.bootstrapMobileSession({
      email: 'wave2-cross-app-core@example.test',
      username: 'wave2crossappcore',
    });

    // -----------------------------------------------------------------------
    // 1. Live Calendar CRUD + Occurrences + Trash/Restore
    // -----------------------------------------------------------------------
    const calendar = requireData(
      await session.apiClient.POST('/api/v1/calendars', {
        body: { name: 'Engineering', color: '#2563eb' },
      }),
    );
    assert.equal(calendar.name, 'Engineering');

    const createdEvent = requireData(
      await session.apiClient.POST('/api/v1/calendar/events', {
        params: { header: { 'Idempotency-Key': newIdempotencyKey() } },
        body: {
          calendar_id: calendar.id,
          summary: 'Wave 2 Launch Readiness',
          start: '2027-09-10T14:00:00',
          end: '2027-09-10T15:00:00',
          timezone: 'UTC',
          location: 'HQ Room 3A',
        },
      }),
    );
    assert.equal(createdEvent.summary, 'Wave 2 Launch Readiness');

    const occBefore = requireData(
      await session.apiClient.GET('/api/v1/calendar/occurrences', {
        params: {
          query: {
            start: '2027-09-09',
            end: '2027-09-12',
            timezone: 'UTC',
          },
        },
      }),
    );
    assert.ok(
      occBefore.items?.some((e) => e.id === createdEvent.id),
      'Created event must appear in live calendar occurrences',
    );

    const patchedEvent = requireData(
      await session.apiClient.PATCH('/api/v1/calendar/events/{id}', {
        params: {
          path: { id: createdEvent.id },
          header: { 'If-Match': createdEvent.etag },
        },
        body: { location: 'HQ Auditorium' },
      }),
    );
    assert.equal(patchedEvent.location, 'HQ Auditorium');

    const tempEvent = requireData(
      await session.apiClient.POST('/api/v1/calendar/events', {
        params: { header: { 'Idempotency-Key': newIdempotencyKey() } },
        body: {
          calendar_id: calendar.id,
          summary: 'Disposable Dry Run',
          start: '2027-09-11T10:00:00',
          end: '2027-09-11T11:00:00',
          timezone: 'UTC',
        },
      }),
    );
    const deleteRes = await session.apiClient.DELETE('/api/v1/calendar/events/{id}', {
      params: {
        path: { id: tempEvent.id },
        header: { 'If-Match': tempEvent.etag },
      },
    });
    assert.equal(deleteRes.response.status, 204);

    const trashList = requireData(await session.apiClient.GET('/api/v1/calendar/trash'));
    const trashedItem = trashList.items?.find((item) => item.id === tempEvent.id);
    assert.ok(trashedItem, 'Deleted event must appear in Calendar Trash');

    const restoreRes = await session.apiClient.POST('/api/v1/calendar/trash/{id}/restore', {
      params: { path: { id: trashedItem.id } },
    });
    assert.equal(restoreRes.response.status, 200);

    // -----------------------------------------------------------------------
    // 2. Live Tasks CRUD: Stages, Subtasks, Move, Complete/Uncomplete + Contact Waiting On helper
    // -----------------------------------------------------------------------
    const stagesRes = requireData(
      await session.apiClient.GET('/api/v1/tasks/columns', {
        params: { query: { timezone: 'UTC' } },
      }),
    );
    const inboxStage = stagesRes.items?.find((s) => s.role === 'inbox');
    const doneStage = stagesRes.items?.find((s) => s.role === 'done');
    assert.ok(inboxStage && doneStage, 'Default Inbox and Done stages must exist');

    const customStage = requireData(
      await session.apiClient.POST('/api/v1/tasks/columns', {
        body: { name: 'In Review' },
      }),
    );
    assert.equal(customStage.name, 'In Review');

    const addressBook = requireData(
      await session.apiClient.POST('/api/v1/address-books', {
        params: { header: { 'Idempotency-Key': newIdempotencyKey() } },
        body: { name: 'Personal' },
      }),
    );
    const contactAda = requireData(
      await session.apiClient.POST('/api/v1/address-books/{id}/contacts', {
        params: {
          path: { id: addressBook.id },
          header: { 'Idempotency-Key': newIdempotencyKey() },
        },
        body: {
          first_name: 'Ada',
          last_name: 'Lovelace',
          details: [{ kind: 'BDAY', line: -1, label: '', value: '1990-08-14' }],
        },
      }),
    );

    // Drive real mobile Add-to-Tasks Contact helper ("Waiting on @Ada Lovelace")
    const contactPrefill = buildAddToTasksQuickAddPrefill({
      kind: 'contact',
      id: contactAda.id,
      title: 'Ada Lovelace',
    });
    assert.equal(contactPrefill.initialText, 'Waiting on @Ada Lovelace');

    const waitingOutcome = await executeCrossAppNewTask({
      apiClient: session.apiClient,
      queueEngine: null,
      stagingStore: null,
      isOffline: false,
      queryClient,
      target: { kind: 'contact', id: contactAda.id, title: 'Ada Lovelace' },
      columnId: inboxStage.id,
      timezone: 'UTC',
    });
    assert.equal(waitingOutcome.status, 'sent');
    const waitingTask = waitingOutcome.data;
    assert.equal(waitingTask.title, 'Waiting on Ada Lovelace');
    assert.equal(waitingTask.is_blocked, true);
    assert.equal(waitingTask.waiting_on?.[0]?.target_id, contactAda.id);

    const subtask = requireData(
      await session.apiClient.POST('/api/v1/tasks', {
        params: {
          query: { timezone: 'UTC' },
          header: { 'Idempotency-Key': newIdempotencyKey() },
        },
        body: {
          title: 'Draft sign-off checklist',
          parent_id: waitingTask.id,
        },
      }),
    );
    assert.equal(subtask.parent_id, waitingTask.id);

    const movedTask = requireData(
      await session.apiClient.POST('/api/v1/tasks/{id}/move', {
        params: {
          path: { id: waitingTask.id },
          query: { timezone: 'UTC' },
          header: { 'If-Match': waitingTask.etag },
        },
        body: { column_id: customStage.id },
      }),
    );
    assert.equal(movedTask.column_id, customStage.id);

    const completedSub = requireData(
      await session.apiClient.POST('/api/v1/tasks/{id}/complete', {
        params: {
          path: { id: subtask.id },
          query: { timezone: 'UTC' },
          header: { 'Idempotency-Key': newIdempotencyKey() },
        },
      }),
    );
    assert.ok(completedSub.completed_at, 'Completed subtask must carry completed_at');

    const uncompletedSub = requireData(
      await session.apiClient.POST('/api/v1/tasks/{id}/uncomplete', {
        params: {
          path: { id: subtask.id },
          query: { timezone: 'UTC' },
          header: { 'Idempotency-Key': newIdempotencyKey() },
        },
      }),
    );
    assert.equal(uncompletedSub.completed_at, undefined);

    // -----------------------------------------------------------------------
    // 3. Event One-Way Following via real mobile executeCrossAppNewTask + fetchLinkedTasks
    // -----------------------------------------------------------------------
    const eventTaskOutcome = await executeCrossAppNewTask({
      apiClient: session.apiClient,
      queueEngine: null,
      stagingStore: null,
      isOffline: false,
      queryClient,
      target: {
        kind: 'event',
        id: patchedEvent.id,
        title: patchedEvent.summary,
        dueDate: '2027-09-10',
        dueTime: '14:00',
        followLeadDays: 3,
      },
      timezone: 'UTC',
    });
    assert.equal(eventTaskOutcome.status, 'sent');
    const eventFollowTask = eventTaskOutcome.data;
    assert.equal(eventFollowTask.follow?.kind, 'event');
    assert.equal(eventFollowTask.follow?.show_days_before, 3);
    assert.equal(eventFollowTask.due_date, '2027-09-10');
    assert.equal(eventFollowTask.start_date, '2027-09-07');

    const eventLinked = await fetchLinkedTasks(session.apiClient, 'event', patchedEvent.id);
    assert.ok(
      eventLinked.some((task) => task.id === eventFollowTask.id),
      'fetchLinkedTasks(event) must return the event-following task',
    );

    // Move the Calendar event 5 days later -> event-following Task updates one-way
    await session.apiClient.PATCH('/api/v1/calendar/events/{id}', {
      params: {
        path: { id: patchedEvent.id },
        header: { 'If-Match': patchedEvent.etag },
      },
      body: {
        start: '2027-09-15T14:00:00',
        end: '2027-09-15T15:00:00',
        timezone: 'UTC',
      },
    });

    const followedAfterMove = requireData(
      await session.apiClient.GET('/api/v1/tasks/{id}', {
        params: { path: { id: eventFollowTask.id }, query: { timezone: 'UTC' } },
      }),
    );
    assert.equal(followedAfterMove.due_date, '2027-09-15');
    assert.equal(followedAfterMove.start_date, '2027-09-12');

    // -----------------------------------------------------------------------
    // 4. Birthday One-Way Following + partitionLinkedTasks on live server results
    // -----------------------------------------------------------------------
    const birthdaysRes = requireData(
      await session.apiClient.GET('/api/v1/calendar/birthdays', {
        params: { query: { from: '2027-08-01', to: '2027-08-31' } },
      }),
    );
    const adaBday = birthdaysRes.items?.find(
      (b) => b.contact_id === contactAda.id && b.date === '2027-08-14',
    );
    assert.ok(adaBday, 'Contact birthday must appear in GET /api/v1/calendar/birthdays');

    const birthdayOutcome = await executeCrossAppNewTask({
      apiClient: session.apiClient,
      queueEngine: null,
      stagingStore: null,
      isOffline: false,
      queryClient,
      target: {
        kind: 'contact',
        id: adaBday.contact_id,
        title: adaBday.summary,
        isBirthday: true,
        dueDate: adaBday.date,
      },
      timezone: 'UTC',
    });
    assert.equal(birthdayOutcome.status, 'sent');
    const birthdayFollowTask = birthdayOutcome.data;
    assert.equal(birthdayFollowTask.follow?.kind, 'birthday');
    assert.equal(birthdayFollowTask.follow?.show_days_before, 7);

    const contactTasks = await fetchLinkedTasks(session.apiClient, 'contact', contactAda.id);
    const partitioned = partitionLinkedTasks(contactTasks, 'contact', contactAda.id);
    assert.ok(
      partitioned.waitingTasks.some((task) => task.id === waitingTask.id),
      'partitionLinkedTasks must place Waiting On task into waitingTasks',
    );
    assert.ok(
      partitioned.linkedTasks.some((task) => task.id === birthdayFollowTask.id),
      'partitionLinkedTasks must place birthday-linked task into linkedTasks',
    );
  });

  it('drives real mobile Email cross-App helpers (Add to calendar with live suggestion + Add to Tasks online & offline queue replay + Undo) against live outpost + fakemail', async (t) => {
    const server = await startTestOutpostServer({ signal: t.signal });
    const fakeMail = await startTestFakeMailServer({ signal: t.signal });
    const device = await createTempMobileStorageRoots();
    const queryClient = new QueryClient();
    t.after(async () => {
      queryClient.clear();
      await device.cleanup();
      await fakeMail.stop();
      await server.stop();
    });

    const session = await server.bootstrapMobileSession({
      email: 'wave2-mail-cross-app@example.test',
      username: 'wave2mailcrossapp',
    });

    const account = await connectFakeMailAccount(session, fakeMail);
    const calendar = requireData(
      await session.apiClient.POST('/api/v1/calendars', {
        body: { name: 'Schedule', color: '#16a34a' },
      }),
    );

    // Deliver a real email with an explicit date, time, labeled location, and meeting URL
    await fakeMail.deliverMessage({
      from: 'dana@partner.example',
      to: [fakeMail.username],
      subject: 'Q4 Board Meeting',
      body: 'Hi team,\r\n\r\nLet us meet on September 20, 2027 at 2:00 PM UTC.\r\nLocation: Conference Room B\r\nhttps://meet.example.test/q4-board\r\n\r\nConfidential notes inside email body.',
    });

    const syncedMsg = await syncAccountAndWaitFor<components['schemas']['MailMessageSummary']>(
      server,
      session,
      account.id,
      async () => {
        const folders = await session.apiClient.GET('/api/v1/mail/folders', {
          params: { query: { account_id: account.id } },
        });
        const inbox = folders.data?.items?.find((f) => f.role === 'inbox');
        if (!inbox) return null;
        const msgs = await session.apiClient.GET('/api/v1/mail/messages', {
          params: { query: { folder_id: inbox.id } },
        });
        return msgs.data?.items?.find((m) => m.subject === 'Q4 Board Meeting') ?? null;
      },
      t.signal,
    );

    // -----------------------------------------------------------------------
    // 1. Real mobile Add to calendar helper (prepareMailAddToCalendarSeed + createCalendarEventFromMailSeed)
    // -----------------------------------------------------------------------
    const calendarSeed = await prepareMailAddToCalendarSeed({
      apiClient: session.apiClient,
      isOffline: false,
      messageId: syncedMsg.id,
      subject: syncedMsg.subject,
      senderName: syncedMsg.from?.name,
      senderAddress: syncedMsg.from?.address,
      timezone: 'UTC',
    });
    assert.equal(calendarSeed.summary, 'Q4 Board Meeting');
    assert.equal(calendarSeed.linkedEmail?.messageId, syncedMsg.id);
    assert.equal(calendarSeed.inferred, true, 'Live server must infer calendar fields from email');
    assert.equal(calendarSeed.date, '2027-09-20');
    assert.equal(calendarSeed.startTime, '14:00');
    assert.equal(calendarSeed.location, 'Conference Room B');
    assert.equal(calendarSeed.url, 'https://meet.example.test/q4-board');

    const calEventFromEmail = await createCalendarEventFromMailSeed({
      apiClient: session.apiClient,
      calendarId: calendar.id,
      seed: calendarSeed,
    });

    const fetchedCalEvent = requireData(
      await session.apiClient.GET('/api/v1/calendar/events/{id}', {
        params: { path: { id: calEventFromEmail.id } },
      }),
    );
    assert.equal(fetchedCalEvent.linked_email?.message_id, syncedMsg.id);
    assert.equal(fetchedCalEvent.location, 'Conference Room B');
    assert.equal(fetchedCalEvent.url, 'https://meet.example.test/q4-board');
    assert.equal(
      fetchedCalEvent.description ?? '',
      '',
      'Private email body text must never leak into Calendar event description',
    );

    // -----------------------------------------------------------------------
    // 2. Real mobile Add to Tasks helpers (Online New + Online Link + Undo)
    // -----------------------------------------------------------------------
    const newTaskOutcome = await executeCrossAppNewTask({
      apiClient: session.apiClient,
      queueEngine: null,
      stagingStore: null,
      isOffline: false,
      queryClient,
      target: { kind: 'email', id: syncedMsg.id, title: syncedMsg.subject || '(No subject)' },
      timezone: 'UTC',
    });
    assert.equal(newTaskOutcome.status, 'sent');
    const newTaskFromEmail = newTaskOutcome.data;
    assert.equal(newTaskFromEmail.links?.[0]?.kind, 'email');
    assert.equal(newTaskFromEmail.links?.[0]?.target_id, syncedMsg.id);

    const existingTask = requireData(
      await session.apiClient.POST('/api/v1/tasks', {
        params: {
          query: { timezone: 'UTC' },
          header: { 'Idempotency-Key': newIdempotencyKey() },
        },
        body: { title: 'Prepare board packet' },
      }),
    );

    const linkOutcome = await executeAddToTaskLink({
      apiClient: session.apiClient,
      queueEngine: null,
      stagingStore: null,
      isOffline: false,
      queryClient,
      task: existingTask,
      link: { kind: 'email', target_id: syncedMsg.id },
      linkTitle: syncedMsg.subject || '(No subject)',
      timezone: 'UTC',
    });
    assert.equal(linkOutcome.status, 'sent');
    assert.equal(linkOutcome.alreadyPresent, false);

    const linkedBeforeUndo = await fetchMultiLinkedTasks(
      session.apiClient,
      'email',
      [syncedMsg.id],
      undefined,
      syncedMsg.id,
    );
    assert.equal(linkedBeforeUndo.length, 2);

    const undoOutcome = await executeUndoAddToTaskLink({
      apiClient: session.apiClient,
      queueEngine: null,
      stagingStore: null,
      isOffline: false,
      queryClient,
      task: linkOutcome.task,
      link: linkOutcome.addedLink,
      timezone: 'UTC',
    });
    assert.equal(undoOutcome.status, 'sent');

    const linkedAfterUndo = await fetchLinkedTasks(session.apiClient, 'email', syncedMsg.id);
    assert.deepEqual(
      linkedAfterUndo.map((item) => item.id),
      [newTaskFromEmail.id],
    );

    // -----------------------------------------------------------------------
    // 3. Offline queue + real replay against live outpost via PendingChangesEngine (#1117)
    // -----------------------------------------------------------------------
    const storage = await openMobileStorage({
      roots: device.roots,
      scope: { instanceUrl: server.baseUrl, userId: session.userId },
      driver: createNodeSqliteDriver(),
      filesystem: createNodeStorageFilesystem(),
    });
    t.after(() => storage.close());

    const stagingStore = createDurableWave2StagingStore({ durableStore: storage.durable });
    const registry = createPendingChangesRegistry();
    registerTaskReplayRules(registry, { stagingStore, durableStore: storage.durable });

    const engine = createPendingChangesEngine({
      instanceUrl: server.baseUrl,
      durableStore: storage.durable,
      cacheStore: storage.cache,
      registry,
      authSession: createSignedInAuthSession(server.baseUrl, session),
    });
    t.after(() => engine.stop());

    // Queue BOTH an offline New task AND an offline Add-to-a-task link while offline
    const offlineNew = await executeCrossAppNewTask({
      apiClient: session.apiClient,
      queueEngine: engine,
      stagingStore,
      isOffline: true,
      queryClient,
      target: { kind: 'email', id: syncedMsg.id, title: 'Offline follow-up on board meeting' },
      timezone: 'UTC',
    });
    assert.equal(offlineNew.status, 'queued');

    const refreshedExisting = requireData(
      await session.apiClient.GET('/api/v1/tasks/{id}', {
        params: { path: { id: existingTask.id }, query: { timezone: 'UTC' } },
      }),
    );
    const offlineLink = await executeAddToTaskLink({
      apiClient: session.apiClient,
      queueEngine: engine,
      stagingStore,
      isOffline: true,
      queryClient,
      task: refreshedExisting,
      link: { kind: 'email', target_id: syncedMsg.id },
      linkTitle: syncedMsg.subject || '(No subject)',
      timezone: 'UTC',
    });
    assert.equal(offlineLink.status, 'queued');

    // Replay queued changes live against the real outpost server!
    await engine.start();
    await engine.flush();
    const remaining = await storage.durable.listPendingChanges();
    assert.equal(remaining.length, 0, 'All offline cross-App queue items must replay cleanly');

    const linkedAfterReplay = await fetchLinkedTasks(session.apiClient, 'email', syncedMsg.id);
    assert.equal(linkedAfterReplay.length, 3);
    assert.ok(
      linkedAfterReplay.some((item) => item.title === 'Offline follow-up on board meeting'),
      'Offline-created email task must exist on live server after replay',
    );
    assert.ok(
      linkedAfterReplay.some((item) => item.id === existingTask.id),
      'Offline-linked existing task must be linked on live server after replay',
    );
  });
});
