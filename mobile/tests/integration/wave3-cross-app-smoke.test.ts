import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import { after, before, describe, it } from 'node:test';

import { newIdempotencyKey, requireData, type components } from '@outpost/api-client';
import { QueryClient } from '@tanstack/react-query';

import { createMemoryAuthStoreBridge } from '../../modules/outpost-auth-store/src/memory-bridge';
import { MOBILE_CAPABILITIES } from '../../src/auth/capabilities';
import type { AuthSessionState, RefreshTokenResult } from '../../src/core/contracts';
import { parseOutpostLink } from '../../src/navigation/link-router';
import {
  createPendingChangesEngine,
  createPendingChangesRegistry,
  isSafeBackgroundReplay,
  registerTaskReplayRules,
  runUnifiedBackgroundRefresh,
  type BackgroundAuthSession,
  TASK_PENDING_ACTIONS,
} from '../../src/queue';
import { TASK_QUEUE_ERROR_CODES } from '../../src/queue/tasks-replay-rules';
import {
  createDriveTransferManager,
  createHttpDriveTransferTransport,
} from '../../src/screens/drive/drive-transfer-manager';
import {
  buildDriveResultLink,
  buildNoteResultLink,
  EMPTY_DRIVE_FILTERS,
  EMPTY_NOTES_FILTERS,
} from '../../src/screens/search/notes-drive-search';
import {
  EMPTY_CALENDAR_FILTERS,
  EMPTY_CONTACTS_FILTERS,
  EMPTY_MAIL_FILTERS,
  EMPTY_TASKS_FILTERS,
  searchOnlineUnified,
} from '../../src/screens/search/search-query';
import { loadStorageBreakdown } from '../../src/screens/settings/storage-service';
import type { InstanceFeatures } from '../../src/settings/me-capabilities';
import {
  createDeviceSettingsStore,
  createDurableAvailableOfflineStore,
  createDurableMailStagingStore,
  createDurableUploadJobsStore,
  createDurableWave2StagingStore,
  createOfflineNotesHydrator,
  DEVICE_SETTING_KEYS,
  hydrateQueryClientFromCache,
  openMobileStorage,
  persistQueryToCache,
  type MobileStorage,
} from '../../src/storage';
import {
  createNodeBinaryFileStore,
  createNodeSqliteDriver,
  createNodeStorageFilesystem,
} from '../../src/storage/node-sqlite-adapter';
import { runBackgroundReadPrefetch, runDeltaCatchUp, type SyncAuthSession } from '../../src/sync';
import {
  createTempMobileStorageRoots,
  startTestOutpostServer,
  type TempMobileStorageRoots,
  type TestMobileSession,
  type TestOutpostServer,
} from './harness';

// The external-lookups helpers live beside React hooks that read the app runtime
// (`@/core`, which loads React Native). Only their plain functions run here, so
// `@/core` resolves to a Node stand-in and that module loads after this hook.
nodeModule.registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@/core') {
      return { url: new URL('./stubs/core-runtime.ts', import.meta.url).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
type ExternalLookupsModule = typeof import('../../src/settings/external-lookups');
let externalLookups: ExternalLookupsModule;

/**
 * Wave 3 cross-App smoke (#1158) against a real local HTTPS `outpost` binary:
 * Unified Search across Notes and Drive and opening the results as in-app links,
 * one unified background refresh, Storage and Security settings, and clean
 * fallbacks when the Instance lacks a newer capability.
 */

function createAuthSession(baseUrl: string, session: TestMobileSession): SyncAuthSession & BackgroundAuthSession {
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
  const state: AuthSessionState = {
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
        force: options?.force ?? false,
        staleAccessToken: options?.staleAccessToken ?? null,
        protocolRevision: 1,
        ...(options?.lockTimeoutMs !== undefined ? { lockTimeoutMs: options.lockTimeoutMs } : {}),
      });
      if (result.status === 'ok') {
        return { status: 'ok', accessToken: result.accessToken, accessExpiresAt: result.accessExpiresAt };
      }
      return {
        status: 'transient_error',
        error: new Error(result.status),
        errorCode: result.status === 'transient_error' ? (result.errorCode ?? null) : null,
      };
    },
    async signOut() {
      await bridge.clearCredentials();
    },
  };
}

async function createServerNote(session: TestMobileSession, title: string, content: string) {
  return requireData(
    await session.apiClient.POST('/api/v1/notes', {
      params: { header: { 'Idempotency-Key': newIdempotencyKey() } },
      body: { name: `${title}.md`, content },
    }),
  );
}

async function uploadDriveFile(
  server: TestOutpostServer,
  session: TestMobileSession,
  name: string,
  body: string,
): Promise<components['schemas']['Item']> {
  const res = await fetch(
    `${server.baseUrl}/api/v1/drive/items/upload?${new URLSearchParams({ name }).toString()}`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${session.accessToken}`,
        'Content-Type': 'application/octet-stream',
        'Idempotency-Key': newIdempotencyKey(),
      },
      body,
    },
  );
  if (res.status !== 200 && res.status !== 201) {
    assert.fail(`upload ${name}: ${res.status} ${await res.text()}`);
  }
  return (await res.json()) as components['schemas']['Item'];
}

function withoutCapability(capabilities: readonly string[], name: string): string[] {
  return capabilities.filter((capability) => capability !== name);
}

describe('Wave 3 cross-App smoke against a live outpost (#1158)', () => {
  let server: TestOutpostServer;
  let device: TempMobileStorageRoots;
  let session: TestMobileSession;
  let storage: MobileStorage;
  let capabilities: readonly string[];
  let features: InstanceFeatures | undefined;
  let note: Awaited<ReturnType<typeof createServerNote>>;
  let driveFile: components['schemas']['Item'];

  before(async () => {
    externalLookups = await import('../../src/settings/external-lookups');
    server = await startTestOutpostServer();
    device = await createTempMobileStorageRoots();
    session = await server.bootstrapMobileSession({ email: 'wave3-smoke@example.test', username: 'wave3smoke' });
    storage = await openMobileStorage({
      roots: device.roots,
      scope: { instanceUrl: server.baseUrl, userId: session.userId },
      driver: createNodeSqliteDriver(),
      filesystem: createNodeStorageFilesystem(),
    });
    const caps = requireData(await session.apiClient.GET('/api/v1/me/capabilities'));
    capabilities = caps.capabilities;
    features = caps.features;
    note = await createServerNote(session, 'Harbor ferry plan', 'Take the harbor ferry at 7:10. #travel');
    driveFile = await uploadDriveFile(server, session, 'harbor-ferry-timetable.txt', 'Harbor ferry departures');
  });

  after(async () => {
    await storage?.close();
    await device?.cleanup();
    await server?.stop();
  });

  it('finds a Note and a Drive file through Unified Search and opens both as in-app links', async () => {
    const result = await searchOnlineUnified(session.apiClient, {
      scope: 'all',
      rawQuery: 'harbor',
      timezone: 'UTC',
      today: new Date().toISOString().slice(0, 10),
      mailFilters: EMPTY_MAIL_FILTERS,
      contactsFilters: EMPTY_CONTACTS_FILTERS,
      calendarFilters: EMPTY_CALENDAR_FILTERS,
      tasksFilters: EMPTY_TASKS_FILTERS,
      notesFilters: EMPTY_NOTES_FILTERS,
      driveFilters: EMPTY_DRIVE_FILTERS,
    });
    assert.equal(result.errors.notes, undefined);
    assert.equal(result.errors.drive, undefined);
    const noteHit = result.notes.items.find((item) => item.noteId === note.id);
    const driveHit = result.drive.items.find((item) => item.itemId === driveFile.id);
    assert.ok(noteHit, 'Note hit');
    assert.ok(driveHit, 'Drive hit');

    // Both open inside the app, never as an unbuilt App.
    for (const link of [buildNoteResultLink(noteHit), buildDriveResultLink(driveHit)]) {
      const parsed = parseOutpostLink(link);
      assert.equal(parsed?.type, 'workspace-item', link);
      assert.equal(parsed?.type === 'workspace-item' && parsed.built, true, link);
    }

    // The Drive type chip narrows to files of that kind on the server.
    const filtered = await searchOnlineUnified(session.apiClient, {
      scope: 'drive',
      rawQuery: 'harbor',
      timezone: 'UTC',
      today: new Date().toISOString().slice(0, 10),
      mailFilters: EMPTY_MAIL_FILTERS,
      contactsFilters: EMPTY_CONTACTS_FILTERS,
      calendarFilters: EMPTY_CALENDAR_FILTERS,
      tasksFilters: EMPTY_TASKS_FILTERS,
      driveFilters: { type: 'folder', starred: false },
    });
    assert.equal(filtered.drive.items.some((item) => item.itemId === driveFile.id), false);
  });

  it('one background refresh catches up, refreshes a restored Tasks list and changed Note text, flushes a safe change and runs the send pass', async () => {
    const authSession = createAuthSession(server.baseUrl, session);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const hydrator = createOfflineNotesHydrator({
      cacheStore: storage.cache,
      apiClient: session.apiClient,
      getCapabilities: () => capabilities,
    });
    await hydrator.hydrateAll();
    // Seed the saved sync position, then change the Note on "another device".
    await runDeltaCatchUp({
      instanceUrl: server.baseUrl,
      cacheStore: storage.cache,
      queryClient,
      authSession,
    });
    const current = requireData(await session.apiClient.GET('/api/v1/notes/{id}', { params: { path: { id: note.id } } }));
    requireData(
      await session.apiClient.PUT('/api/v1/notes/{id}', {
        params: { path: { id: note.id }, header: { 'If-Match': current.etag } },
        body: { content: 'Take the harbor ferry at 7:40 instead. #travel' },
      }),
    );

    // A Tasks list an earlier session saved to cache.db, restored at launch with
    // no screen open (no fetch function), then a Task added on "another device".
    const tasksKey = ['tasks', 'list', 'all', 'UTC'] as const;
    const earlier = new QueryClient();
    earlier.setQueryData(tasksKey, []);
    assert.ok(await persistQueryToCache(earlier, storage.cache, tasksKey));
    earlier.clear();
    await hydrateQueryClientFromCache(queryClient, storage.cache);
    requireData(
      await session.apiClient.POST('/api/v1/tasks', { body: { title: 'Check the ferry timetable' } }),
    );

    const wave2Staging = createDurableWave2StagingStore({ durableStore: storage.durable });
    const registry = createPendingChangesRegistry();
    registerTaskReplayRules(registry, {
      stagingStore: wave2Staging,
      durableStore: storage.durable,
      getCapabilities: () => capabilities,
    });
    const engine = createPendingChangesEngine({
      instanceUrl: server.baseUrl,
      durableStore: storage.durable,
      cacheStore: storage.cache,
      registry,
      authSession,
      replayFilter: isSafeBackgroundReplay,
    });
    await storage.durable.enqueuePendingChange({
      id: 'chg_bg_task',
      itemKey: 'task:local_bg_1',
      entityType: 'task',
      entityId: 'local_bg_1',
      action: TASK_PENDING_ACTIONS.TASK_CREATE,
      payload: { localTaskId: 'local_bg_1', task: { title: 'Buy harbor ferry tickets' } },
      idempotencyKey: newIdempotencyKey(),
    });

    const ran: string[] = [];
    try {
      const result = await runUnifiedBackgroundRefresh({
        mailSendOptions: {
          instanceUrl: server.baseUrl,
          durableStore: storage.durable,
          stagingStore: createDurableMailStagingStore({
            durableStore: storage.durable,
            binaryFiles: createNodeBinaryFileStore(),
            pendingUploadsDir: storage.layout.pendingUploadsDir,
            durableFilesDir: storage.layout.durableFilesDir,
            automaticCacheDir: storage.layout.automaticCacheDir,
          }),
          authSession,
        },
        readConditions: async () => ({ networkConnected: true, batteryLevel: 0.9, charging: false, lowPowerMode: false }),
        extraSteps: {
          delta_catch_up: async ({ signal, authSession: bounded }) => {
            ran.push('delta_catch_up');
            const caughtUp = await runDeltaCatchUp({
              instanceUrl: server.baseUrl,
              cacheStore: storage.cache,
              queryClient,
              authSession: { ...authSession, refreshSession: bounded.refreshSession },
              signal,
              // Same routing as the app: Notes are Drive files, so both pillars feed
              // the offline Notes text hydrator.
              invalidationRegistry: {
                notes: (_qc, change) => hydrator.queueSyncChanges([change]),
                drive: (_qc, change) => hydrator.queueSyncChanges([change]),
              },
            });
            assert.equal(caughtUp.status, 'caught_up');
          },
          read_prefetch: async ({ signal }) => {
            ran.push('read_prefetch');
            // The app's fetch code imports React Native, so this reads the same
            // endpoint the Tasks screen does (GET /api/v1/tasks, view=board for All).
            const prefetched = await runBackgroundReadPrefetch({
              queryClient,
              signal,
              fetcherFor: (key) =>
                key[0] === 'tasks'
                  ? async (fetchSignal) =>
                      requireData(
                        await session.apiClient.GET('/api/v1/tasks', {
                          signal: fetchSignal,
                          params: { query: { view: 'board', timezone: 'UTC', limit: 200 } },
                        }),
                      ).items ?? []
                  : null,
              onRefreshed: async (key) => {
                await persistQueryToCache(queryClient, storage.cache, key);
              },
              waitForNotesText: () => hydrator.waitForIdle(),
            });
            assert.deepEqual(prefetched.failedKeys, []);
            assert.deepEqual(prefetched.refreshedKeys, [tasksKey]);
          },
          pending_flush: async () => {
            ran.push('pending_flush');
            await engine.start();
            await engine.flush();
          },
        },
      });

      assert.deepEqual(ran, ['delta_catch_up', 'pending_flush', 'read_prefetch']);
      assert.equal(result.skippedReason, null);
      assert.deepEqual(
        result.steps.map((step) => [step.name, step.status]),
        [
          ['delta_catch_up', 'completed'],
          ['pending_flush', 'completed'],
          ['mail_send', 'completed'],
          ['read_prefetch', 'completed'],
        ],
      );
      assert.equal(result.taskResult, 'success');

      // The restored Tasks list was refreshed and saved back to cache.db, so the
      // next cold start shows the new Task offline.
      const reopened = new QueryClient();
      try {
        await hydrateQueryClientFromCache(reopened, storage.cache);
        const savedTasks = reopened.getQueryData<readonly { title: string }[]>(tasksKey) ?? [];
        assert.ok(savedTasks.some((t) => t.title === 'Check the ferry timetable'));
      } finally {
        reopened.clear();
      }

      // Changed Note text is on the device for offline reading and search.
      const offline = await storage.cache.withDatabase((db) =>
        db.getFirst<{ content: string }>('SELECT content FROM notes_offline_text WHERE note_id = ?', [note.id]),
      );
      assert.match(offline?.content ?? '', /7:40/);

      // The safe change reached the server.
      const link = await wave2Staging.getEntityLink('task', 'local_bg_1');
      assert.ok(link?.serverId, 'task created on the server');
      const task = requireData(await session.apiClient.GET('/api/v1/tasks/{id}', { params: { path: { id: link.serverId } } }));
      assert.equal(task.title, 'Buy harbor ferry tickets');
      assert.equal(await storage.durable.countPendingChanges(), 0);
    } finally {
      await engine.stop();
      queryClient.clear();
    }
  });

  it('Storage shows Notes text and saves the cellular switch; Security syncs external lookups', async () => {
    const breakdown = await loadStorageBreakdown(storage);
    assert.ok(breakdown.notesOfflineBytes > 0, 'Notes offline text is measured');
    assert.equal(breakdown.availableOfflineBytes, 0);
    assert.ok(breakdown.totalBytes >= breakdown.automaticCacheBytes + breakdown.notesOfflineBytes);

    const settings = createDeviceSettingsStore({ durableStore: storage.durable });
    assert.equal(await settings.getBoolean(DEVICE_SETTING_KEYS.allowCellularLargeTransfers, false), false);
    await settings.setBoolean(DEVICE_SETTING_KEYS.allowCellularLargeTransfers, true);
    assert.equal(await settings.getBoolean(DEVICE_SETTING_KEYS.allowCellularLargeTransfers, false), true);

    const before = requireData(await session.apiClient.GET('/api/v1/me/preferences'));
    const off = await externalLookups.saveExternalLookupsPreference(session.apiClient, false, before.etag);
    assert.equal(off.external_lookups_enabled, false);
    // A stale ETag (changed on another device) still saves after one re-read.
    const on = await externalLookups.saveExternalLookupsPreference(session.apiClient, true, before.etag);
    assert.equal(on.external_lookups_enabled, true);
    const after = requireData(await session.apiClient.GET('/api/v1/me/preferences'));
    assert.equal(after.external_lookups_enabled, true);
  });

  it('falls back cleanly when the Instance lacks notes_batch_content, drive_folder_summary, task_waiting_on_email or external_lookups_preference', async () => {
    // notes_batch_content: Note text still arrives, one Note at a time. A new Note,
    // because the earlier background refresh already made the first one current.
    const packingNote = await createServerNote(session, 'Packing list', 'Rain jacket and ferry tickets.');
    const singleHydrator = createOfflineNotesHydrator({
      cacheStore: storage.cache,
      apiClient: session.apiClient,
      getCapabilities: () => withoutCapability(capabilities, MOBILE_CAPABILITIES.NOTES_BATCH_CONTENT),
    });
    const hydrated = await singleHydrator.hydrateAll();
    assert.equal(hydrated.mode, 'single_fallback');
    assert.ok(hydrated.hydratedIds.includes(packingNote.id));
    const packingText = await storage.cache.withDatabase((db) =>
      db.getFirst<{ content: string }>('SELECT content FROM notes_offline_text WHERE note_id = ?', [packingNote.id]),
    );
    assert.match(packingText?.content ?? '', /Rain jacket/);

    // drive_folder_summary: the folder size check says so instead of failing.
    const folder = requireData(
      await session.apiClient.POST('/api/v1/drive/items/folders', { body: { name: 'Ferry photos' } }),
    );
    const filesystem = createNodeStorageFilesystem();
    const binaryFiles = createNodeBinaryFileStore();
    const manager = createDriveTransferManager({
      instanceUrl: server.baseUrl,
      apiClient: session.apiClient,
      durableStore: storage.durable,
      availableOfflineStore: createDurableAvailableOfflineStore({ durableStore: storage.durable }),
      uploadJobsStore: createDurableUploadJobsStore({ durableStore: storage.durable }),
      availableOfflineDir: storage.layout.availableOfflineDir,
      tusStagingDir: storage.layout.tusStagingDir,
      filesystem,
      binaryFiles,
      getAccessToken: async () => session.accessToken,
      getCapabilities: () => withoutCapability(capabilities, MOBILE_CAPABILITIES.DRIVE_FOLDER_SUMMARY),
      transport: createHttpDriveTransferTransport({
        availableOfflineDir: storage.layout.availableOfflineDir,
        binaryFiles,
        filesystem,
        getAccessToken: async () => session.accessToken,
      }),
    });
    try {
      const check = await manager.checkFolderOfflineSummary(folder.id);
      assert.equal(check.kind, 'capability_missing');
    } finally {
      await manager.dispose();
    }

    // task_waiting_on_email: the queued task waits for the User instead of failing,
    // and nothing is created on the server.
    const wave2Staging = createDurableWave2StagingStore({ durableStore: storage.durable });
    const registry = createPendingChangesRegistry();
    registerTaskReplayRules(registry, {
      stagingStore: wave2Staging,
      durableStore: storage.durable,
      getCapabilities: () => withoutCapability(capabilities, MOBILE_CAPABILITIES.TASK_WAITING_ON_EMAIL),
    });
    const engine = createPendingChangesEngine({
      instanceUrl: server.baseUrl,
      durableStore: storage.durable,
      cacheStore: storage.cache,
      registry,
      authSession: createAuthSession(server.baseUrl, session),
    });
    try {
      await storage.durable.enqueuePendingChange({
        id: 'chg_waiting_email',
        itemKey: 'task:local_wait_1',
        entityType: 'task',
        entityId: 'local_wait_1',
        action: TASK_PENDING_ACTIONS.TASK_CREATE,
        payload: {
          localTaskId: 'local_wait_1',
          task: {
            title: 'Hear back about the ferry refund',
            waiting_on: [{ kind: 'email', label: 'Ferry company', target_id: 'msg_missing' }],
          },
        },
        idempotencyKey: newIdempotencyKey(),
      });
      await engine.start();
      await engine.flush();
      const row = await storage.durable.getPendingChangeById('chg_waiting_email');
      assert.equal(row?.status, 'waiting_user');
      assert.equal(row?.lastErrorCode, TASK_QUEUE_ERROR_CODES.CAPABILITY_REQUIRED_WAITING_ON_EMAIL);
      assert.equal(await wave2Staging.getEntityLink('task', 'local_wait_1'), null);
    } finally {
      await engine.stop();
    }

    // external_lookups_preference: an older Instance has no setting, so lookups stay on;
    // this Instance reports the setting and the Admin ceiling.
    const older = externalLookups.resolveExternalLookups({
      capabilities: withoutCapability(capabilities, MOBILE_CAPABILITIES.EXTERNAL_LOOKUPS_PREFERENCE),
      features: {},
      preferences: {},
    });
    assert.equal(older.enabled, true);
    assert.equal(older.preferenceSupported, false);
    const prefs = requireData(await session.apiClient.GET('/api/v1/me/preferences'));
    const current = externalLookups.resolveExternalLookups({ capabilities, features, preferences: prefs });
    assert.equal(current.preferenceSupported, true);
    assert.equal(current.adminAllowed, features?.external_lookups !== false);
  });
});
