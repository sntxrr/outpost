import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { newIdempotencyKey, requireData } from '@outpost/api-client';
import { QueryClient } from '@tanstack/react-query';

import { createMemoryAuthStoreBridge } from '../../modules/outpost-auth-store/src/memory-bridge';
import { PREFERENCES_QUERY_KEY } from '../../src/calendar-primitives/calendars';
import { addCivilDays } from '../../src/calendar-primitives/wall-clock';
import type { AuthSessionState, RefreshTokenResult } from '../../src/core/contracts';
import {
  activeWorkbenchStages,
  buildWorkbenchQuickAddExtensions,
  hasActiveWorkbenchTaskFilter,
  parseWorkbenchInlineQuickAdd,
  patchWorkbenchTaskFilterPreferences,
  resolveSelectedWorkbenchStageIds,
  resolveWorkbenchFilterState,
  taskMatchesAnyWorkbenchTagFilter,
  toggleWorkbenchStageFilter,
  toggleWorkbenchTagFilter,
} from '../../src/navigation/workbench-helpers';
import {
  createPendingChangesEngine,
  createPendingChangesRegistry,
  registerTaskReplayRules,
} from '../../src/queue';
import {
  executeTaskComplete,
  executeTaskCreate,
  executeTaskDelete,
  executeTaskMove,
  executeTaskRestore,
  executeTaskSnooze,
  executeTaskUncomplete,
} from '../../src/screens/tasks/task-mutations';
import { createDurableWave2StagingStore, openMobileStorage } from '../../src/storage';
import {
  createNodeSqliteDriver,
  createNodeStorageFilesystem,
} from '../../src/storage/node-sqlite-adapter';
import type { SyncAuthSession } from '../../src/sync';
import {
  createTempMobileStorageRoots,
  startTestOutpostServer,
  type TestMobileSession,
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

describe('Wave 2 live tablet Workbench integration against real outpost binary (#1128)', () => {
  it('persists synced workbench_task_scope, workbench_task_columns, and workbench_task_tags with If-Match and transparent 412 recovery', async (t) => {
    const server = await startTestOutpostServer({ signal: t.signal });
    const queryClient = new QueryClient();
    t.after(async () => {
      queryClient.clear();
      await server.stop();
    });

    const session = await server.bootstrapMobileSession({
      email: 'wave2-workbench-prefs@example.test',
      username: 'wave2wbprefs',
    });

    // Fetch real Task Stages and create a custom non-Done Stage so Stage filtering has >= 2 choices.
    const customStage = requireData(
      await session.apiClient.POST('/api/v1/tasks/columns', {
        params: { header: { 'Idempotency-Key': newIdempotencyKey() } },
        body: { name: 'Focus' },
      }),
    );
    const stagesRes = requireData(
      await session.apiClient.GET('/api/v1/tasks/columns', {
        params: { query: { timezone: 'UTC' } },
      }),
    );
    const activeStages = activeWorkbenchStages(stagesRes.items ?? []);
    assert.ok(activeStages.length >= 2, 'expected at least 2 active non-Done Stages');
    assert.equal(
      activeStages.some((s) => s.role === 'done'),
      false,
      'Done Stage must be excluded from active Workbench Stages',
    );
    const inboxStage = activeStages.find((s) => s.role === 'inbox') ?? activeStages[0]!;

    // Seed QueryClient with initial live preferences from GET /api/v1/me/preferences.
    const initialPrefs = requireData(
      await session.apiClient.GET('/api/v1/me/preferences'),
    );
    queryClient.setQueryData(PREFERENCES_QUERY_KEY, initialPrefs);
    assert.equal(initialPrefs.workbench_task_scope, 'columns');
    assert.deepEqual(initialPrefs.workbench_task_columns, []);
    assert.deepEqual(initialPrefs.workbench_task_tags, []);

    // 1. Narrow Stage filter using toggleWorkbenchStageFilter and persist via patchWorkbenchTaskFilterPreferences.
    const narrowedColumns = toggleWorkbenchStageFilter([], customStage.id, activeStages);
    assert.ok(narrowedColumns && narrowedColumns.length === activeStages.length - 1);
    assert.equal(narrowedColumns.includes(customStage.id), false);

    const saveStageRes = await patchWorkbenchTaskFilterPreferences({
      apiClient: session.apiClient,
      queryClient,
      patch: { workbench_task_columns: narrowedColumns },
    });
    assert.equal(saveStageRes.status, 'ok');
    assert.deepEqual(saveStageRes.preferences.workbench_task_columns, narrowedColumns);
    assert.ok(saveStageRes.etag && saveStageRes.etag !== initialPrefs.etag);

    // 2. Add normalized #tag filters and switch scope to 'today'.
    const tags1 = toggleWorkbenchTagFilter([], '#Ops')!;
    const tags2 = toggleWorkbenchTagFilter(tags1, '#Urgent/Q4')!;
    const saveTagsScopeRes = await patchWorkbenchTaskFilterPreferences({
      apiClient: session.apiClient,
      queryClient,
      patch: {
        workbench_task_scope: 'today',
        workbench_task_tags: tags2,
      },
    });
    assert.equal(saveTagsScopeRes.status, 'ok');
    assert.equal(saveTagsScopeRes.preferences.workbench_task_scope, 'today');
    assert.deepEqual(saveTagsScopeRes.preferences.workbench_task_tags, ['ops', 'urgent/q4']);

    // Verify a fresh GET /api/v1/me/preferences reflects every persisted filter field.
    const reloaded = requireData(await session.apiClient.GET('/api/v1/me/preferences'));
    assert.equal(reloaded.workbench_task_scope, 'today');
    assert.deepEqual(reloaded.workbench_task_columns, narrowedColumns);
    assert.deepEqual(reloaded.workbench_task_tags, ['ops', 'urgent/q4']);
    const resolvedState = resolveWorkbenchFilterState(reloaded, {});
    assert.equal(hasActiveWorkbenchTaskFilter(resolvedState, activeStages), true);
    assert.deepEqual(
      resolveSelectedWorkbenchStageIds(resolvedState.columns, activeStages),
      narrowedColumns,
    );

    // 3. Force a real server 412 Precondition Failed by mutating preferences out-of-band
    // (bumping ETag while QueryClient still caches the previous ETag), then save via
    // patchWorkbenchTaskFilterPreferences and verify transparent 412 recovery!
    const staleCachedEtag = saveTagsScopeRes.etag!;
    const concurrentUpdate = requireData(
      await session.apiClient.PATCH('/api/v1/me/preferences', {
        params: { header: { 'If-Match': staleCachedEtag } },
        body: { theme: 'cobalt' },
      }),
    );
    assert.equal(concurrentUpdate.theme, 'cobalt');
    assert.notEqual(concurrentUpdate.etag, staleCachedEtag);

    // QueryClient still holds the stale ETag -> server returns 412 -> helper fetches fresh ETag & retries!
    const recoveredRes = await patchWorkbenchTaskFilterPreferences({
      apiClient: session.apiClient,
      queryClient,
      patch: { workbench_task_scope: 'upcoming' },
    });
    assert.equal(recoveredRes.status, 'ok');
    assert.equal(recoveredRes.preferences.workbench_task_scope, 'upcoming');
    // Concurrent theme change from the other device was NOT clobbered!
    assert.equal(recoveredRes.preferences.theme, 'cobalt');
    assert.deepEqual(recoveredRes.preferences.workbench_task_columns, narrowedColumns);
    assert.deepEqual(recoveredRes.preferences.workbench_task_tags, ['ops', 'urgent/q4']);

    // 4. Reset filters back to defaults and verify server state + helper predicates.
    const resetRes = await patchWorkbenchTaskFilterPreferences({
      apiClient: session.apiClient,
      queryClient,
      patch: {
        workbench_task_scope: 'columns',
        workbench_task_columns: [],
        workbench_task_tags: [],
      },
    });
    assert.equal(resetRes.status, 'ok');
    assert.equal(
      hasActiveWorkbenchTaskFilter(
        resolveWorkbenchFilterState(resetRes.preferences, {}),
        activeStages,
      ),
      false,
    );
    assert.ok(
      resolveSelectedWorkbenchStageIds(
        resetRes.preferences.workbench_task_columns,
        activeStages,
      ).includes(inboxStage.id),
    );
  });

  it('executes live Workbench inline Task create (with @contact/[[link]] shorthand), Stage move, Snooze, Complete + Undo, Delete + Restore, and offline Pending Changes replay via real production execute* helpers', async (t) => {
    const server = await startTestOutpostServer({ signal: t.signal });
    const tempRoots = await createTempMobileStorageRoots();
    const queryClient = new QueryClient();
    t.after(async () => {
      queryClient.clear();
      await tempRoots.cleanup();
      await server.stop();
    });

    const session = await server.bootstrapMobileSession({
      email: 'wave2-workbench-tasks@example.test',
      username: 'wave2wbtasks',
    });

    const timezone = 'UTC';
    const today = new Date().toISOString().slice(0, 10);
    const tomorrow = addCivilDays(today, 1);
    const in3Days = addCivilDays(today, 3);

    // Fetch real Stages and add a target non-Done Stage ("Next Up").
    const nextUpStage = requireData(
      await session.apiClient.POST('/api/v1/tasks/columns', {
        params: { header: { 'Idempotency-Key': newIdempotencyKey() } },
        body: { name: 'Next Up' },
      }),
    );
    const stagesRes = requireData(
      await session.apiClient.GET('/api/v1/tasks/columns', {
        params: { query: { timezone } },
      }),
    );
    const stages = stagesRes.items ?? [];
    queryClient.setQueryData(['tasks', 'stages', timezone], stages);
    const inboxStage = stages.find((s) => s.role === 'inbox')!;
    const doneStage = stages.find((s) => s.role === 'done')!;
    assert.ok(inboxStage && doneStage);

    // Create a real Contact + baseline Task so inline shorthand `@contact` and `[[T-...]]` resolve against real server IDs.
    const addressBook = requireData(
      await session.apiClient.POST('/api/v1/address-books', {
        params: { header: { 'Idempotency-Key': newIdempotencyKey() } },
        body: { name: 'Workbench Contacts' },
      }),
    );
    const contact = requireData(
      await session.apiClient.POST('/api/v1/address-books/{id}/contacts', {
        params: {
          path: { id: addressBook.id },
          header: { 'Idempotency-Key': newIdempotencyKey() },
        },
        body: {
          first_name: 'Ada',
          last_name: 'Lovelace',
        },
      }),
    );
    const anchorCreateRes = await executeTaskCreate({
      apiClient: session.apiClient,
      isOffline: false,
      queryClient,
      title: 'Release checklist anchor',
      columnId: inboxStage.id,
      timezone,
    });
    assert.equal(anchorCreateRes.status, 'sent');
    const anchorTask = anchorCreateRes.data!;

    // 1. Token-only inline quick-add input is rejected cleanly.
    assert.equal(
      parseWorkbenchInlineQuickAdd({ rawText: '#release tomorrow', today }),
      null,
    );

    // 2. Live inline + Add task in Inbox with #tag, natural date, matched @contact, matched [[T-...]],
    // and unmatched @nobody kept in title. Active tag filter ('workbench') is NOT silently injected!
    const extensions = buildWorkbenchQuickAddExtensions(
      [{ id: contact.id, label: 'Ada Lovelace' }],
      [anchorTask],
    );
    const parsedInline = parseWorkbenchInlineQuickAdd({
      rawText: `Prepare release notes @Ada [[${anchorTask.ref}]] @nobody #release tomorrow`,
      today,
      extensions,
    });
    assert.ok(parsedInline, 'expected valid parsed inline quick-add payload');
    assert.equal(parsedInline.title, 'Prepare release notes @nobody');
    assert.equal(parsedInline.dueDate, tomorrow);
    assert.deepEqual(parsedInline.tags, ['release']);
    assert.equal(taskMatchesAnyWorkbenchTagFilter(parsedInline.tags, ['workbench']), false);
    assert.deepEqual(parsedInline.links, [
      { kind: 'contact', target_id: contact.id },
      { kind: 'task', target_id: anchorTask.id },
    ]);

    const createRes = await executeTaskCreate({
      apiClient: session.apiClient,
      isOffline: false,
      queryClient,
      title: parsedInline.title,
      columnId: inboxStage.id,
      dueDate: parsedInline.dueDate,
      dueTime: parsedInline.dueTime,
      tags: parsedInline.tags,
      links: parsedInline.links,
      timezone,
    });
    assert.equal(createRes.status, 'sent');
    const created = createRes.data!;
    assert.equal(created.title, 'Prepare release notes @nobody');
    assert.equal(created.column_id, inboxStage.id);
    assert.equal(created.due_date, tomorrow);
    assert.deepEqual(created.tags, ['release']);
    assert.equal(
      created.links?.some((l) => l.kind === 'contact' && l.target_id === contact.id),
      true,
      'expected matched @contact link saved on created Task',
    );
    assert.equal(
      created.links?.some((l) => l.kind === 'task' && l.target_id === anchorTask.id),
      true,
      'expected matched [[T-...]] task link saved on created Task',
    );

    // 3. Move task between non-Done Stages (Inbox -> Next Up) via production executeTaskMove.
    const moveRes = await executeTaskMove({
      apiClient: session.apiClient,
      isOffline: false,
      queryClient,
      task: created,
      columnId: nextUpStage.id,
      timezone,
    });
    assert.equal(moveRes.status, 'sent');
    const moved = moveRes.data!;
    assert.equal(moved.column_id, nextUpStage.id);

    // 4. Snooze task to +3 days via production executeTaskSnooze.
    const snoozeRes = await executeTaskSnooze({
      apiClient: session.apiClient,
      isOffline: false,
      queryClient,
      task: moved,
      dueDate: in3Days,
      timezone,
    });
    assert.equal(snoozeRes.status, 'sent');
    const snoozed = snoozeRes.data!;
    assert.equal(snoozed.due_date, in3Days);

    // 5. Complete task (right swipe) + Undo (uncomplete) via production executeTaskComplete / executeTaskUncomplete.
    const completeRes = await executeTaskComplete({
      apiClient: session.apiClient,
      isOffline: false,
      queryClient,
      task: snoozed,
      timezone,
    });
    assert.equal(completeRes.status, 'sent');
    const completed = completeRes.data!;
    assert.equal(completed.column_id, doneStage.id);
    assert.ok(completed.completed_at);

    const uncompleteRes = await executeTaskUncomplete({
      apiClient: session.apiClient,
      isOffline: false,
      queryClient,
      task: completed,
      timezone,
    });
    assert.equal(uncompleteRes.status, 'sent');
    const reopened = uncompleteRes.data!;
    assert.equal(reopened.column_id, nextUpStage.id);
    assert.equal(reopened.completed_at, undefined);

    // 6. Soft-delete task (left swipe Delete) + Undo restore (skipIfMatch: true) via production executeTaskDelete / executeTaskRestore.
    const deleteRes = await executeTaskDelete({
      apiClient: session.apiClient,
      isOffline: false,
      queryClient,
      task: reopened,
    });
    assert.equal(deleteRes.status, 'sent');

    const restoreRes = await executeTaskRestore({
      apiClient: session.apiClient,
      isOffline: false,
      queryClient,
      task: reopened,
      skipIfMatch: true,
    });
    assert.equal(restoreRes.status, 'sent');
    assert.equal(restoreRes.data?.id, reopened.id);
    assert.equal(restoreRes.data?.column_id, nextUpStage.id);

    // 7. Offline Workbench inline create + Stage move via real production executeTaskCreate / executeTaskMove
    // replay cleanly through PendingChangesEngine against real outpost!
    const storage = await openMobileStorage({
      roots: tempRoots.roots,
      scope: { instanceUrl: server.baseUrl, userId: session.userId },
      driver: createNodeSqliteDriver(),
      filesystem: createNodeStorageFilesystem(),
    });
    const stagingStore = createDurableWave2StagingStore({ durableStore: storage.durable });
    const registry = createPendingChangesRegistry();
    registerTaskReplayRules(registry, { stagingStore, durableStore: storage.durable });
    const engine = createPendingChangesEngine({
      instanceUrl: server.baseUrl,
      durableStore: storage.durable,
      registry,
      authSession: createSignedInAuthSession(server.baseUrl, session),
    });

    try {
      const offlineCreate = await executeTaskCreate({
        apiClient: session.apiClient,
        queueEngine: engine,
        stagingStore,
        isOffline: true,
        queryClient,
        title: 'Offline Workbench capture',
        columnId: inboxStage.id,
        tags: ['offline-wb'],
        timezone,
      });
      assert.equal(offlineCreate.status, 'queued');
      assert.ok(offlineCreate.data?.id.startsWith('local_tsk_'));

      const offlineMove = await executeTaskMove({
        apiClient: session.apiClient,
        queueEngine: engine,
        stagingStore,
        isOffline: true,
        queryClient,
        task: offlineCreate.data!,
        columnId: nextUpStage.id,
        timezone,
      });
      assert.equal(offlineMove.status, 'queued');

      await engine.start();
      const snap = await engine.flush();
      assert.equal(snap.counts.total, 0);
      assert.equal(snap.counts.failed, 0);

      const boardTasks = requireData(
        await session.apiClient.GET('/api/v1/tasks', {
          params: { query: { view: 'board', timezone, limit: 200 } },
        }),
      );
      const replayedTask = (boardTasks.items ?? []).find(
        (item) => item.title === 'Offline Workbench capture',
      );
      assert.ok(replayedTask, 'expected offline Workbench task on server after replay');
      assert.equal(replayedTask.column_id, nextUpStage.id);
      assert.ok(replayedTask.tags?.includes('offline-wb'));
    } finally {
      await engine.stop();
      await storage.close();
    }
  });
});
