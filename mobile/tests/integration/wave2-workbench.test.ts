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
  completeWorkbenchTask,
  createWorkbenchInlineTask,
  hasActiveWorkbenchTaskFilter,
  moveWorkbenchTaskToStage,
  parseWorkbenchInlineQuickAdd,
  patchWorkbenchTaskFilterPreferences,
  resolveSelectedWorkbenchStageIds,
  resolveWorkbenchFilterState,
  snoozeWorkbenchTask,
  toggleWorkbenchStageFilter,
  toggleWorkbenchTagFilter,
  uncompleteWorkbenchTask,
} from '../../src/navigation/workbench-helpers';
import {
  createPendingChangesEngine,
  createPendingChangesRegistry,
  enqueueTaskCreate,
  enqueueTaskMove,
  registerTaskReplayRules,
} from '../../src/queue';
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

  it('executes live Workbench inline Task create, Stage move, Snooze, Complete + Undo, and offline Pending Changes replay against real outpost', async (t) => {
    const server = await startTestOutpostServer({ signal: t.signal });
    const tempRoots = await createTempMobileStorageRoots();
    t.after(async () => {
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
    const inboxStage = stages.find((s) => s.role === 'inbox')!;
    const doneStage = stages.find((s) => s.role === 'done')!;
    assert.ok(inboxStage && doneStage);

    // 1. Token-only inline quick-add input is rejected cleanly.
    assert.equal(
      parseWorkbenchInlineQuickAdd({ rawText: '#release tomorrow', today }),
      null,
    );

    // 2. Live inline + Add task in Inbox with shorthand #tag, natural date, and active Workbench tag filter.
    const created = await createWorkbenchInlineTask({
      apiClient: session.apiClient,
      rawText: 'Prepare release notes #release tomorrow',
      stageId: inboxStage.id,
      today,
      timezone,
      activeFilterTags: ['workbench'],
    });
    assert.equal(created.title, 'Prepare release notes');
    assert.equal(created.column_id, inboxStage.id);
    assert.equal(created.due_date, tomorrow);
    assert.ok(created.tags?.includes('release'));
    assert.ok(created.tags?.includes('workbench'));

    // 3. Move task between non-Done Stages (Inbox -> Next Up) via moveWorkbenchTaskToStage.
    const moved = await moveWorkbenchTaskToStage({
      apiClient: session.apiClient,
      task: created,
      targetStageId: nextUpStage.id,
      timezone,
    });
    assert.equal(moved.column_id, nextUpStage.id);

    // 4. Snooze task to +3 days via snoozeWorkbenchTask.
    const snoozed = await snoozeWorkbenchTask({
      apiClient: session.apiClient,
      task: moved,
      dueDate: in3Days,
      timezone,
    });
    assert.equal(snoozed.due_date, in3Days);

    // 5. Complete task (right swipe) + Undo (uncomplete) via completeWorkbenchTask / uncompleteWorkbenchTask.
    const completed = await completeWorkbenchTask({
      apiClient: session.apiClient,
      task: snoozed,
      timezone,
    });
    assert.equal(completed.column_id, doneStage.id);
    assert.ok(completed.completed_at);

    const reopened = await uncompleteWorkbenchTask({
      apiClient: session.apiClient,
      task: completed,
      timezone,
    });
    assert.equal(reopened.column_id, nextUpStage.id);
    assert.equal(reopened.completed_at, undefined);

    // 6. Offline Workbench inline create + Stage move replay cleanly via PendingChangesEngine!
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
      const queuedCreate = await enqueueTaskCreate(engine, stagingStore, {
        task: {
          title: 'Offline Workbench capture',
          column_id: inboxStage.id,
          tags: ['offline-wb'],
        },
        timezone,
        displayLabel: 'Create "Offline Workbench capture"',
      });
      await enqueueTaskMove(engine, stagingStore, {
        localTaskId: queuedCreate.localTaskId,
        columnId: nextUpStage.id,
        timezone,
        displayLabel: 'Move "Offline Workbench capture" to Next Up',
      });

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
