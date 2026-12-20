import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { newIdempotencyKey, requireData, type components } from '@outpost/api-client';

import { connectMobileSseStream } from '../../src/sync';
import {
  connectFakeMailAccount,
  startTestFakeMailServer,
  startTestOutpostServer,
  type TestMobileSession,
  type TestOutpostServer,
} from './harness';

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
  it('verifies live Calendar CRUD + Trash/Restore, Tasks CRUD (Stages, Subtasks, Waiting On, Move, Complete/Uncomplete), and Event & Birthday one-way following', async (t) => {
    const server = await startTestOutpostServer({ signal: t.signal });
    t.after(async () => {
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

    // Patch event location via If-Match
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

    // Create a second disposable event to verify Calendar Trash & Restore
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
    // 2. Live Tasks CRUD: Stages, Task, Subtask, Waiting On, Move, Complete/Uncomplete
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

    // Create a Contact with a birthday for Waiting On + Birthday following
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

    // Create a Task waiting on Ada Lovelace
    const waitingTask = requireData(
      await session.apiClient.POST('/api/v1/tasks', {
        params: {
          query: { timezone: 'UTC' },
          header: { 'Idempotency-Key': newIdempotencyKey() },
        },
        body: {
          title: 'Waiting on Ada Lovelace for sign-off',
          column_id: inboxStage.id,
          priority: 'high',
          links: [{ kind: 'contact', target_id: contactAda.id }],
          waiting_on: [{ kind: 'contact', target_id: contactAda.id }],
        },
      }),
    );
    assert.equal(waitingTask.is_blocked, true);
    assert.equal(waitingTask.waiting_on?.[0]?.target_id, contactAda.id);

    // Add a Subtask under waitingTask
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

    // Move waitingTask into the custom Stage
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

    // Complete & Uncomplete subtask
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
    // 3. Event One-Way Following (moving event automatically updates Task dates)
    // -----------------------------------------------------------------------
    const eventFollowTask = requireData(
      await session.apiClient.POST('/api/v1/tasks', {
        params: {
          query: { timezone: 'UTC' },
          header: { 'Idempotency-Key': newIdempotencyKey() },
        },
        body: {
          title: 'Prepare launch deck',
          links: [{ kind: 'event', target_id: patchedEvent.id }],
          follow: {
            kind: 'event',
            event_id: patchedEvent.id,
            show_days_before: 3,
          },
        },
      }),
    );
    assert.equal(eventFollowTask.follow?.kind, 'event');
    assert.equal(eventFollowTask.follow?.show_days_before, 3);
    assert.equal(eventFollowTask.due_date, '2027-09-10');
    assert.equal(eventFollowTask.start_date, '2027-09-07');

    // Verify linked-Tasks query for the Calendar event returns eventFollowTask
    const eventLinked = requireData(
      await session.apiClient.GET('/api/v1/tasks/linked', {
        params: { query: { kind: 'event', target_id: patchedEvent.id } },
      }),
    );
    assert.ok(
      eventLinked.items?.some((task) => task.id === eventFollowTask.id),
      'Event-linked task must be returned by GET /api/v1/tasks/linked?kind=event',
    );

    // Move the Calendar event 5 days later -> event-following Task updates one-way!
    const movedEvent = requireData(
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
      }),
    );
    assert.equal(movedEvent.id, patchedEvent.id);

    const followedAfterMove = requireData(
      await session.apiClient.GET('/api/v1/tasks/{id}', {
        params: { path: { id: eventFollowTask.id }, query: { timezone: 'UTC' } },
      }),
    );
    assert.equal(followedAfterMove.due_date, '2027-09-15');
    assert.equal(followedAfterMove.start_date, '2027-09-12');

    // -----------------------------------------------------------------------
    // 4. Birthday One-Way Following + Contact Linked & Waiting-On Query
    // -----------------------------------------------------------------------
    const birthdaysRes = requireData(
      await session.apiClient.GET('/api/v1/calendar/birthdays', {
        params: { query: { from: '2027-08-01', to: '2027-08-31' } },
      }),
    );
    assert.ok(
      birthdaysRes.items?.some((b) => b.contact_id === contactAda.id && b.date === '2027-08-14'),
      'Contact birthday must appear in GET /api/v1/calendar/birthdays',
    );

    const birthdayFollowTask = requireData(
      await session.apiClient.POST('/api/v1/tasks', {
        params: {
          query: { timezone: 'UTC' },
          header: { 'Idempotency-Key': newIdempotencyKey() },
        },
        body: {
          title: "Ada Lovelace's birthday",
          links: [{ kind: 'contact', target_id: contactAda.id }],
          follow: {
            kind: 'birthday',
            contact_id: contactAda.id,
            show_days_before: 7,
          },
        },
      }),
    );
    assert.equal(birthdayFollowTask.follow?.kind, 'birthday');
    assert.equal(birthdayFollowTask.follow?.show_days_before, 7);

    // GET /api/v1/tasks/linked?kind=contact returns BOTH waitingTask and birthdayFollowTask
    const contactLinked = requireData(
      await session.apiClient.GET('/api/v1/tasks/linked', {
        params: { query: { kind: 'contact', target_id: contactAda.id } },
      }),
    );
    const contactTaskIds = new Set((contactLinked.items ?? []).map((item) => item.id));
    assert.ok(contactTaskIds.has(waitingTask.id), 'Waiting-on task must appear for Contact');
    assert.ok(contactTaskIds.has(birthdayFollowTask.id), 'Birthday-linked task must appear for Contact');
  });

  it('verifies Add to Tasks (New + Add to existing + Undo + linked query) and Add to calendar (calendar-suggestion + private linked_email_id) from a live Email', async (t) => {
    const server = await startTestOutpostServer({ signal: t.signal });
    const fakeMail = await startTestFakeMailServer({ signal: t.signal });
    t.after(async () => {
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

    // Deliver a real email into fake IMAP and wait event-driven via live Mail SSE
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
    // 1. Add to calendar from Email (suggestion + private linked_email_id)
    // -----------------------------------------------------------------------
    const suggestionRes = await session.apiClient.GET(
      '/api/v1/mail/messages/{id}/calendar-suggestion',
      {
        params: {
          path: { id: syncedMsg.id },
          query: { timezone: 'UTC' },
        },
      },
    );
    assert.equal(suggestionRes.response.status, 200);

    const calEventFromEmail = requireData(
      await session.apiClient.POST('/api/v1/calendar/events', {
        params: { header: { 'Idempotency-Key': newIdempotencyKey() } },
        body: {
          calendar_id: calendar.id,
          summary: syncedMsg.subject || '(No subject)',
          start: suggestionRes.data?.start || '2027-09-20T14:00:00',
          end: suggestionRes.data?.end || '2027-09-20T15:00:00',
          timezone: suggestionRes.data?.timezone || 'UTC',
          ...(suggestionRes.data?.location ? { location: suggestionRes.data.location } : {}),
          ...(suggestionRes.data?.url ? { url: suggestionRes.data.url } : {}),
          linked_email_id: syncedMsg.id,
        },
      }),
    );

    const fetchedCalEvent = requireData(
      await session.apiClient.GET('/api/v1/calendar/events/{id}', {
        params: { path: { id: calEventFromEmail.id } },
      }),
    );
    assert.equal(fetchedCalEvent.linked_email?.message_id, syncedMsg.id);
    assert.equal(
      fetchedCalEvent.description ?? '',
      '',
      'Private email body text must never leak into Calendar event description',
    );

    // -----------------------------------------------------------------------
    // 2. Add to Tasks from Email: New task + Add to existing task + Undo
    // -----------------------------------------------------------------------
    const newTaskFromEmail = requireData(
      await session.apiClient.POST('/api/v1/tasks', {
        params: {
          query: { timezone: 'UTC' },
          header: { 'Idempotency-Key': newIdempotencyKey() },
        },
        body: {
          title: syncedMsg.subject || '(No subject)',
          links: [{ kind: 'email', target_id: syncedMsg.id }],
        },
      }),
    );
    assert.equal(newTaskFromEmail.links?.[0]?.kind, 'email');
    assert.equal(newTaskFromEmail.links?.[0]?.target_id, syncedMsg.id);

    // Create a second existing unlinked task, then link it to the email ("Add to a task…")
    const existingTask = requireData(
      await session.apiClient.POST('/api/v1/tasks', {
        params: {
          query: { timezone: 'UTC' },
          header: { 'Idempotency-Key': newIdempotencyKey() },
        },
        body: { title: 'Prepare board packet' },
      }),
    );

    const linkedExisting = requireData(
      await session.apiClient.PATCH('/api/v1/tasks/{id}', {
        params: {
          path: { id: existingTask.id },
          query: { timezone: 'UTC' },
          header: { 'If-Match': existingTask.etag },
        },
        body: {
          links: [{ kind: 'email', target_id: syncedMsg.id }],
        },
      }),
    );
    assert.equal(linkedExisting.links?.length, 1);

    const linkedBeforeUndo = requireData(
      await session.apiClient.GET('/api/v1/tasks/linked', {
        params: { query: { kind: 'email', target_id: syncedMsg.id } },
      }),
    );
    const linkedIdsBeforeUndo = new Set((linkedBeforeUndo.items ?? []).map((item) => item.id));
    assert.equal(linkedIdsBeforeUndo.size, 2);
    assert.ok(linkedIdsBeforeUndo.has(newTaskFromEmail.id));
    assert.ok(linkedIdsBeforeUndo.has(existingTask.id));

    // Undo removing the email link from existingTask
    const undoneExisting = requireData(
      await session.apiClient.PATCH('/api/v1/tasks/{id}', {
        params: {
          path: { id: linkedExisting.id },
          query: { timezone: 'UTC' },
          header: { 'If-Match': linkedExisting.etag },
        },
        body: { links: [] },
      }),
    );
    assert.equal(undoneExisting.links?.length ?? 0, 0);

    const linkedAfterUndo = requireData(
      await session.apiClient.GET('/api/v1/tasks/linked', {
        params: { query: { kind: 'email', target_id: syncedMsg.id } },
      }),
    );
    assert.deepEqual(
      (linkedAfterUndo.items ?? []).map((item) => item.id),
      [newTaskFromEmail.id],
    );
  });
});
