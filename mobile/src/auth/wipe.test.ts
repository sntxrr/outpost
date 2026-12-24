import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { QueryClient } from '@tanstack/react-query';

import * as outpostAuthStore from '../../modules/outpost-auth-store/src';
import * as outpostDocumentsProvider from '../../modules/outpost-documents-provider/src';
import * as outpostFileProvider from '../../modules/outpost-file-provider/src';
import * as outpostTus from '../../modules/outpost-tus/src';

import type {
  AuthCredentialRecord,
  RegisterTerminalWipeOptions,
  TerminalWipeCallback,
  TerminalWipeCoordinator,
  TerminalWipeEvent,
  TerminalWipeStage,
} from '../core/contracts';
import {
  attachQueryCachePersistence,
  createExpoStorageFilesystem,
  openMobileStorage,
  type StorageRootPaths,
} from '../storage';
import {
  createNodeSqliteDriver,
  createNodeStorageFilesystem,
  createNodeTextFileStore,
} from '../storage/node-sqlite-adapter';
import { createMemoryAuthStoreBridge } from './index';
import { createAuthSignOutController } from './signout';
import { createAuthStore } from './store';
import {
  createFileWipeInProgressMarkerStore,
  createMemoryTextFileStore,
  createPreFirstPaintAppearanceStore,
  createSessionMetadataStore,
  createUserPhotoCacheStore,
  hasLeftoverLocalData,
  registerDeviceWipeParticipants,
  runStartupWipeRecovery,
} from './wipe';

jest.mock('../../modules/outpost-tus/src', () => ({
  ...jest.requireActual('../../modules/outpost-tus/src'),
  cancelAllTransfers: jest.fn(async () => ({ cancelledTransferIds: [] })),
}));

jest.mock('../../modules/outpost-file-provider/src', () => ({
  ...jest.requireActual('../../modules/outpost-file-provider/src'),
  isNativeOutpostFileProviderAvailable: jest.fn(() => false),
  createNativeFileProviderBridge: jest.fn(),
}));

jest.mock('../../modules/outpost-documents-provider/src', () => ({
  ...jest.requireActual('../../modules/outpost-documents-provider/src'),
  isNativeOutpostDocumentsProviderAvailable: jest.fn(() => false),
  createNativeDocumentsProviderBridge: jest.fn(),
}));

const STAGE_ORDER: Readonly<Record<TerminalWipeStage, number>> = {
  credentials: 0,
  storage: 1,
  cache: 2,
  cleanup: 3,
};

function createTestWipeCoordinator(): TerminalWipeCoordinator {
  const participants = new Map<
    string,
    { callback: TerminalWipeCallback; stage: TerminalWipeStage; order: number }
  >();
  let seq = 0;

  return {
    registerParticipant(
      id: string,
      callback: TerminalWipeCallback,
      options?: RegisterTerminalWipeOptions,
    ) {
      const stage: TerminalWipeStage = options?.stage ?? 'storage';
      participants.set(id, { callback, stage, order: seq++ });
      return () => {
        if (participants.get(id)?.callback === callback) {
          participants.delete(id);
        }
      };
    },
    async triggerWipe(event: TerminalWipeEvent): Promise<void> {
      const ordered = [...participants.values()].sort(
        (a, b) => STAGE_ORDER[a.stage] - STAGE_ORDER[b.stage] || a.order - b.order,
      );
      const errors: unknown[] = [];
      for (const participant of ordered) {
        try {
          await participant.callback(event);
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length === 1) {
        throw errors[0];
      }
      if (errors.length > 1) {
        throw new AggregateError(errors, 'Multiple wipe participant errors');
      }
    },
  };
}

function makeRecord(overrides: Partial<AuthCredentialRecord> = {}): AuthCredentialRecord {
  return {
    instanceUrl: 'https://outpost.example.test',
    clientId: 'outpost-mobile',
    familyId: 'oaf_wipe_test_1',
    refreshToken: 'ref_secret_1',
    accessToken: 'acc_secret_1',
    accessExpiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
    pendingAttemptId: null,
    ...overrides,
  };
}

async function createTempRoots(): Promise<{
  readonly dir: string;
  readonly roots: StorageRootPaths;
  readonly cleanup: () => Promise<void>;
}> {
  const dir = await mkdtemp(path.join(tmpdir(), 'outpost-wipe-test-'));
  const roots: StorageRootPaths = {
    persistentBaseDir: path.join(dir, 'persistent'),
    cacheBaseDir: path.join(dir, 'caches'),
    handoffBaseDir: path.join(dir, 'handoff'),
  };
  return {
    dir,
    roots,
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

describe('Crash-resilient terminal device wipe (#1047 / ADR-0036)', () => {
  it('erases both SQLite DBs, both file tiers, handoff folder, credentials, sign-in marker, QueryClient cache, appearance cache, and session metadata', async () => {
    const temp = await createTempRoots();
    const driver = createNodeSqliteDriver();
    const filesystem = createNodeStorageFilesystem();
    const textFiles = createNodeTextFileStore();

    try {
      const bridge = createMemoryAuthStoreBridge({
        initialRecord: makeRecord(),
        initialInstallMarker: true,
      });
      const markerStore = createFileWipeInProgressMarkerStore(temp.roots, textFiles);
      const appearanceStore = createPreFirstPaintAppearanceStore(temp.roots, textFiles);
      const sessionMetaStore = createSessionMetadataStore(temp.roots, textFiles);
      const userPhotoCacheStore = createUserPhotoCacheStore(temp.roots, textFiles);
      const coordinator = createTestWipeCoordinator();
      const queryClient = new QueryClient();

      const storage = await openMobileStorage({
        roots: temp.roots,
        scope: { instanceUrl: 'https://outpost.example.test', userId: 'usr_1' },
        driver,
        filesystem,
      });
      const persistence = attachQueryCachePersistence(queryClient, storage.cache);

      // Populate every artifact that must be wiped.
      await storage.durable.enqueuePendingChange({
        id: 'chg_1',
        itemKey: 'note:n1',
        entityType: 'note',
        entityId: 'n1',
        action: 'note.update',
        payload: { title: 'Unsent draft' },
        idempotencyKey: 'idem-wipe-1',
      });
      queryClient.setQueryData(['me', 'profile'], { id: 'usr_1', email: 'maya@example.test' });
      await persistence.flush();

      const autoFile = path.join(storage.layout.automaticCacheDir, 'thumb.png');
      const offlineFile = path.join(storage.layout.availableOfflineDir, 'doc.pdf');
      const pendingUploadFile = path.join(storage.layout.pendingUploadsDir, 'photo.jpg');
      const handoffFile = path.join(storage.layout.handoffDir, 'share.json');
      await Promise.all([
        writeFile(autoFile, 'auto-cache-bytes'),
        writeFile(offlineFile, 'offline-file-bytes'),
        writeFile(pendingUploadFile, 'pending-upload-bytes'),
        writeFile(handoffFile, '{"shared":true}'),
      ]);

      await appearanceStore.write({
        paletteId: 'tokyo-night',
        mode: 'dark',
        desktopSurface: 'inset',
        etag: '"pref-etag-1"',
      });
      await sessionMetaStore.write({
        instanceUrl: 'https://outpost.example.test',
        familyId: 'oaf_wipe_test_1',
        userId: 'usr_1',
        email: 'maya@example.test',
        displayName: 'Maya Lin',
        isAdmin: true,
      });
      await userPhotoCacheStore.write({
        etag: 'photo-etag-1',
        dataUri: 'data:image/png;base64,iVBORw0KGgo=',
      });

      const stopOrder: string[] = [];
      let resetThemeCalled = false;
      let navigatedToSignInEvent: TerminalWipeEvent | null = null;

      const authStore = createAuthStore({
        bridge,
        fetchImpl: jest.fn(async () => new Response(null, { status: 200 })) as unknown as typeof fetch,
      });
      await authStore.initialize();

      const unregister = registerDeviceWipeParticipants({
        wipeCoordinator: coordinator,
        roots: temp.roots,
        filesystem,
        getAuthStore: () => authStore,
        getActiveStorage: () => storage,
        clearActiveStorageRef: () => {
          stopOrder.push('clearStorageRef');
        },
        getQueryPersistence: () => persistence,
        getQueryClient: () => queryClient,
        stopEngines: async () => {
          stopOrder.push('stopEngines');
        },
        appearanceCacheStore: appearanceStore,
        sessionMetadataStore: sessionMetaStore,
        userPhotoCacheStore,
        onResetTheme: () => {
          resetThemeCalled = true;
        },
        onWipeComplete: (event) => {
          navigatedToSignInEvent = event;
        },
      });

      const controller = createAuthSignOutController({
        store: authStore,
        wipeCoordinator: coordinator,
        markerStore,
      });

      const outcome = await controller.signOut();
      expect(outcome).toEqual({ action: 'wiped', reason: 'user_sign_out', wiped: true });

      // Both SQLite files, both file tiers, and hand-off folder are completely erased.
      expect(await filesystem.exists(storage.layout.cacheDbPath)).toBe(false);
      expect(await filesystem.exists(storage.layout.durableDbPath)).toBe(false);
      expect(await filesystem.exists(autoFile)).toBe(false);
      expect(await filesystem.exists(offlineFile)).toBe(false);
      expect(await filesystem.exists(pendingUploadFile)).toBe(false);
      expect(await filesystem.exists(handoffFile)).toBe(false);
      expect(await filesystem.exists(storage.layout.persistentScopeDir)).toBe(false);
      expect(await filesystem.exists(storage.layout.cacheScopeDir)).toBe(false);
      expect(await filesystem.exists(storage.layout.handoffDir)).toBe(false);

      // Credentials, shared sign-in marker, QueryClient cache, appearance cache,
      // session metadata, and wipe-in-progress marker are all cleared cleanly.
      expect(await bridge.readCredentials()).toEqual({ status: 'empty' });
      expect(await bridge.getSignInMarker()).toEqual({ signedIn: false });
      expect(queryClient.getQueryData(['me', 'profile'])).toBeUndefined();
      expect(await appearanceStore.read()).toBeNull();
      expect(await sessionMetaStore.read()).toBeNull();
      expect(await userPhotoCacheStore.read()).toBeNull();
      expect(await markerStore.read()).toBeNull();
      expect(await hasLeftoverLocalData(temp.roots, filesystem, textFiles)).toBe(false);
      // Writing only the user photo cache must be detected as leftover local data.
      await userPhotoCacheStore.write({
        etag: 'photo-etag-leftover',
        dataUri: 'data:image/png;base64,iVBORw0KGgo=',
      });
      expect(await hasLeftoverLocalData(temp.roots, filesystem, textFiles)).toBe(true);
      await userPhotoCacheStore.clear();
      expect(resetThemeCalled).toBe(true);
      expect(stopOrder).toEqual(['stopEngines', 'clearStorageRef']);
      expect(navigatedToSignInEvent).toMatchObject({ reason: 'user_sign_out' });
      expect(authStore.getState()).toEqual({ status: 'signed_out', reason: 'user_sign_out' });

      unregister();
      queryClient.clear();
    } finally {
      await temp.cleanup();
    }
  });

  it('removes Available Offline files, automatic cache, upload and tus staging, and native transfer staging on revocation (#1140)', async () => {
    const temp = await createTempRoots();
    const driver = createNodeSqliteDriver();
    const filesystem = createNodeStorageFilesystem();
    try {
      const coordinator = createTestWipeCoordinator();
      const storage = await openMobileStorage({
        roots: temp.roots,
        scope: { instanceUrl: 'https://outpost.example.test', userId: 'usr_revoked' },
        driver,
        filesystem,
      });
      // Native background-transfer staging lives outside every Outpost namespace.
      const nativeStagingDir = path.join(temp.dir, 'os-temp', 'outpost-transfers');
      await filesystem.ensureDir(nativeStagingDir);
      const files = [
        path.join(storage.layout.automaticCacheDir, 'thumb.webp'),
        path.join(storage.layout.availableOfflineDir, 'itm_1', 'manual.pdf'),
        path.join(storage.layout.pendingUploadsDir, 'photo.heic'),
        path.join(storage.layout.tusStagingDir, 'upl_1.part'),
        path.join(nativeStagingDir, 'upl_1.chunk'),
      ];
      for (const file of files) {
        await filesystem.ensureDir(path.dirname(file));
        await writeFile(file, 'user-bytes');
      }

      const unregister = registerDeviceWipeParticipants({
        wipeCoordinator: coordinator,
        roots: temp.roots,
        filesystem,
        getActiveStorage: () => storage,
        getTransferStagingDirs: () => [nativeStagingDir],
      });

      await coordinator.triggerWipe({ reason: 'auth_revoked' });

      for (const file of files) {
        expect(await filesystem.exists(file)).toBe(false);
      }
      expect(await filesystem.exists(storage.layout.tusStagingDir)).toBe(false);
      expect(await filesystem.exists(nativeStagingDir)).toBe(false);
      unregister();
    } finally {
      await temp.cleanup();
    }
  });

  it('resumes an incomplete durable wipe-in-progress marker on startup before signed-in UI mounts', async () => {
    const temp = await createTempRoots();
    const driver = createNodeSqliteDriver();
    const filesystem = createNodeStorageFilesystem();
    const textFiles = createNodeTextFileStore();

    try {
      const bridge = createMemoryAuthStoreBridge({
        initialRecord: makeRecord(),
        initialInstallMarker: true,
      });
      const markerStore = createFileWipeInProgressMarkerStore(temp.roots, textFiles);
      const appearanceStore = createPreFirstPaintAppearanceStore(temp.roots, textFiles);
      const sessionMetaStore = createSessionMetadataStore(temp.roots, textFiles);
      const userPhotoCacheStore = createUserPhotoCacheStore(temp.roots, textFiles);
      const coordinator = createTestWipeCoordinator();
      const queryClient = new QueryClient();

      // Simulate leftovers from a crash right after signout.ts persisted the
      // wipe-in-progress marker and before local files/credentials were wiped.
      const storage = await openMobileStorage({
        roots: temp.roots,
        scope: { instanceUrl: 'https://outpost.example.test', userId: 'usr_crash' },
        driver,
        filesystem,
      });
      await storage.durable.enqueuePendingChange({
        id: 'chg_leftover',
        itemKey: 'task:t1',
        entityType: 'task',
        entityId: 't1',
        action: 'task.update',
        payload: { done: true },
        idempotencyKey: 'idem-crash-1',
      });
      await writeFile(path.join(storage.layout.automaticCacheDir, 'a.bin'), 'cache');
      await writeFile(path.join(storage.layout.availableOfflineDir, 'b.bin'), 'durable');
      await writeFile(path.join(storage.layout.handoffDir, 'c.json'), '{}');
      await storage.close();

      await appearanceStore.write({ paletteId: 'nordic', mode: 'dark' });
      await sessionMetaStore.write({
        instanceUrl: 'https://outpost.example.test',
        familyId: 'oaf_wipe_test_1',
        userId: 'usr_crash',
      });
      await userPhotoCacheStore.write({
        etag: 'photo-crash-1',
        dataUri: 'data:image/png;base64,iVBORw0KGgo=',
      });

      // Marker left behind by a kill mid-signout.
      await markerStore.write({
        reason: 'auth_revoked',
        instanceUrl: 'https://outpost.example.test',
        familyId: 'oaf_wipe_test_1',
      });

      const authStore = createAuthStore({ bridge });
      const unregister = registerDeviceWipeParticipants({
        wipeCoordinator: coordinator,
        roots: temp.roots,
        filesystem,
        getAuthStore: () => authStore,
        getQueryClient: () => queryClient,
        appearanceCacheStore: appearanceStore,
        sessionMetadataStore: sessionMetaStore,
        userPhotoCacheStore,
      });

      const resumed = await runStartupWipeRecovery({
        wipeCoordinator: coordinator,
        markerStore,
      });
      expect(resumed).toBe(true);

      // Marker cleared ONLY after full wipe succeeded, and all leftovers are gone.
      expect(await markerStore.read()).toBeNull();
      expect(await bridge.readCredentials()).toEqual({ status: 'empty' });
      expect(await bridge.getSignInMarker()).toEqual({ signedIn: false });
      expect(await filesystem.exists(storage.layout.cacheDbPath)).toBe(false);
      expect(await filesystem.exists(storage.layout.durableDbPath)).toBe(false);
      expect(await filesystem.exists(storage.layout.automaticCacheDir)).toBe(false);
      expect(await filesystem.exists(storage.layout.availableOfflineDir)).toBe(false);
      expect(await filesystem.exists(storage.layout.handoffDir)).toBe(false);
      expect(await appearanceStore.read()).toBeNull();
      expect(await sessionMetaStore.read()).toBeNull();
      expect(await userPhotoCacheStore.read()).toBeNull();

      // Initializing authStore after startup wipe recovery produces signed_out.
      const state = await authStore.initialize();
      expect(state).toEqual({ status: 'signed_out', reason: 'initial' });

      // Subsequent startup sees no pending marker and does not wipe.
      expect(
        await runStartupWipeRecovery({
          wipeCoordinator: coordinator,
          markerStore,
        }),
      ).toBe(false);

      unregister();
      queryClient.clear();
    } finally {
      await temp.cleanup();
    }
  });

  it('keeps the durable wipe marker intact if a wipe participant fails so next launch retries', async () => {
    const temp = await createTempRoots();
    const textFiles = createNodeTextFileStore();

    try {
      const markerStore = createFileWipeInProgressMarkerStore(temp.roots, textFiles);
      const coordinator = createTestWipeCoordinator();
      coordinator.registerParticipant(
        'failing-storage',
        async () => {
          throw new Error('disk temporarily busy');
        },
        { stage: 'storage' },
      );

      await markerStore.write({ reason: 'user_sign_out' });

      await expect(
        runStartupWipeRecovery({ wipeCoordinator: coordinator, markerStore }),
      ).rejects.toThrow(/disk temporarily busy/);

      // Marker MUST remain on disk so the next launch finishes wiping.
      expect(await markerStore.read()).toEqual({ reason: 'user_sign_out' });
    } finally {
      await temp.cleanup();
    }
  });

  it('never wipes local data or revokes tokens on app_too_old, routine 15-min access expiry, or transient errors', async () => {
    const temp = await createTempRoots();
    const driver = createNodeSqliteDriver();
    const filesystem = createNodeStorageFilesystem();
    const textFiles = createNodeTextFileStore();

    try {
      let refreshCount = 0;
      const bridgeFetch = jest.fn(async () => {
        refreshCount += 1;
        if (refreshCount === 1) {
          return new Response(
            JSON.stringify({
              access_token: 'acc_refreshed_2',
              refresh_token: 'ref_refreshed_2',
              expires_in: 900,
              family_id: 'oaf_wipe_test_1',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (refreshCount === 2) {
          throw new Error('Network unreachable');
        }
        return new Response(
          JSON.stringify({
            error: 'app_too_old',
            min_mobile_protocol_revision: 3,
          }),
          { status: 426, headers: { 'Content-Type': 'application/json' } },
        );
      });

      const bridge = createMemoryAuthStoreBridge({
        initialRecord: makeRecord({
          accessExpiresAt: new Date(Date.now() - 60_000).toISOString(),
        }),
        initialInstallMarker: true,
        fetchImpl: bridgeFetch as unknown as typeof fetch,
      });

      const fetchSpy = jest.fn();
      const markerStore = createFileWipeInProgressMarkerStore(temp.roots, textFiles);
      const appearanceStore = createPreFirstPaintAppearanceStore(temp.roots, textFiles);
      const coordinator = createTestWipeCoordinator();
      const queryClient = new QueryClient();
      const storage = await openMobileStorage({
        roots: temp.roots,
        scope: { instanceUrl: 'https://outpost.example.test', userId: 'usr_keep' },
        driver,
        filesystem,
      });
      await storage.durable.enqueuePendingChange({
        id: 'chg_keep',
        itemKey: 'note:keep',
        entityType: 'note',
        entityId: 'keep',
        action: 'note.update',
        payload: { body: 'Must survive' },
        idempotencyKey: 'idem-keep-1',
      });
      queryClient.setQueryData(['notes'], [{ id: 'keep' }]);
      await appearanceStore.write({ paletteId: 'evergreen', mode: 'dark', desktopSurface: 'hybrid' });

      const authStore = createAuthStore({
        bridge,
        fetchImpl: fetchSpy as unknown as typeof fetch,
      });
      await authStore.initialize();

      const unregister = registerDeviceWipeParticipants({
        wipeCoordinator: coordinator,
        roots: temp.roots,
        filesystem,
        getAuthStore: () => authStore,
        getActiveStorage: () => storage,
        getQueryClient: () => queryClient,
        appearanceCacheStore: appearanceStore,
      });

      const controller = createAuthSignOutController({
        store: authStore,
        wipeCoordinator: coordinator,
        markerStore,
      });

      // 1. Routine 15-minute access token expiry (HTTP 401) refreshes without wiping.
      const expiryOutcome = await controller.handleApiAuthFailure({
        origin: 'api',
        status: 401,
      });
      expect(expiryOutcome.action).toBe('retry_with_token');
      expect(expiryOutcome.wiped).toBe(false);

      // 2. Transient network / temporarily_unavailable error never wipes.
      const transient1 = await controller.handleApiAuthFailure({
        origin: 'api',
        isNetworkError: true,
      });
      expect(transient1).toEqual({ action: 'retry_later', wiped: false });
      const transient2 = await controller.handleApiAuthFailure({
        origin: 'api',
        isTemporarilyUnavailable: true,
      });
      expect(transient2).toEqual({ action: 'retry_later', wiped: false });
      const transient3 = await controller.handleApiAuthFailure({
        origin: 'api',
        status: 401,
      });
      expect(transient3.action).toBe('retry_later');
      expect(transient3.wiped).toBe(false);

      // 3. app_too_old (426 / refresh app_too_old) transitions to update screen WITHOUT wiping.
      const appTooOldOutcome = await controller.handleApiAuthFailure({
        origin: 'api',
        status: 426,
        errorCode: 'app_too_old',
        minMobileProtocolRevision: 3,
        serverVersion: '2.0.0',
      });
      expect(appTooOldOutcome).toMatchObject({ action: 'app_too_old', wiped: false });
      expect(authStore.getState()).toMatchObject({
        status: 'app_too_old',
        minMobileProtocolRevision: 3,
        serverVersion: '2.0.0',
      });

      // Every single piece of local data and token state is still intact; zero revokes called.
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(await markerStore.read()).toBeNull();
      expect((await bridge.readCredentials()).status).toBe('ok');
      expect(await bridge.getSignInMarker()).toMatchObject({ signedIn: true });
      expect(await storage.durable.countPendingChanges()).toBe(1);
      expect(queryClient.getQueryData(['notes'])).toEqual([{ id: 'keep' }]);
      expect(await appearanceStore.read()).toEqual({
        paletteId: 'evergreen',
        mode: 'dark',
        desktopSurface: 'hybrid',
      });

      unregister();
      queryClient.clear();
      await storage.close();
    } finally {
      await temp.cleanup();
    }
  });

  it('validates and ignores malformed pre-first-paint appearance cache payloads safely', async () => {
    const textFiles = createMemoryTextFileStore();
    const roots: StorageRootPaths = {
      persistentBaseDir: '/mem/persistent',
      cacheBaseDir: '/mem/cache',
    };
    const store = createPreFirstPaintAppearanceStore(roots, textFiles);

    expect(await store.read()).toBeNull();

    await store.write({
      paletteId: 'catppuccin',
      mode: 'system',
      desktopSurface: 'inset',
      etag: '"v1"',
    });
    expect(await store.read()).toEqual({
      paletteId: 'catppuccin',
      mode: 'system',
      desktopSurface: 'inset',
      etag: '"v1"',
    });

    // Corrupt JSON on disk returns null rather than throwing before first paint.
    await textFiles.writeText(store.filePath, '{not-json');
    expect(await store.read()).toBeNull();

    // Unknown palette or mode is rejected safely.
    await textFiles.writeText(
      store.filePath,
      JSON.stringify({ paletteId: 'unknown-palette', mode: 'dark' }),
    );
    expect(await store.read()).toBeNull();

    await store.clear();
    expect(await store.read()).toBeNull();
  });

  it('cancels pending local notifications and unregisters background tasks on sign-out wipe (#1089)', async () => {
    const temp = await createTempRoots();
    const filesystem = createNodeStorageFilesystem();
    const textFiles = createNodeTextFileStore();

    try {
      const bridge = createMemoryAuthStoreBridge({
        initialRecord: makeRecord(),
        initialInstallMarker: true,
      });
      const markerStore = createFileWipeInProgressMarkerStore(temp.roots, textFiles);
      const coordinator = createTestWipeCoordinator();
      const authStore = createAuthStore({
        bridge,
        fetchImpl: jest.fn(async () => new Response(null, { status: 200 })) as unknown as typeof fetch,
      });
      await authStore.initialize();

      const steps: string[] = [];
      const unregister = registerDeviceWipeParticipants({
        wipeCoordinator: coordinator,
        roots: temp.roots,
        filesystem,
        getAuthStore: () => authStore,
        stopEngines: async () => {
          steps.push('stopEngines');
        },
        unregisterBackgroundTasks: async () => {
          steps.push('unregisterBackgroundTasks');
        },
        cancelPendingNotifications: async () => {
          steps.push('cancelPendingNotifications');
        },
      });

      const controller = createAuthSignOutController({
        store: authStore,
        wipeCoordinator: coordinator,
        markerStore,
      });

      const outcome = await controller.signOut();
      expect(outcome).toEqual({ action: 'wiped', reason: 'user_sign_out', wiped: true });
      expect(steps).toEqual([
        'stopEngines',
        'unregisterBackgroundTasks',
        'cancelPendingNotifications',
      ]);

      unregister();
    } finally {
      await temp.cleanup();
    }
  });

  it('cancels native outpost-tus background transfers before clearing credentials on sign-out and revocation (#1154)', async () => {
    const temp = await createTempRoots();
    const filesystem = createNodeStorageFilesystem();
    const textFiles = createNodeTextFileStore();
    const cancelAllMock = outpostTus.cancelAllTransfers as jest.MockedFunction<
      typeof outpostTus.cancelAllTransfers
    >;
    cancelAllMock.mockReset();

    try {
      const bridge = createMemoryAuthStoreBridge({
        initialRecord: makeRecord(),
        initialInstallMarker: true,
      });
      const events: string[] = [];
      const origClear = bridge.clearCredentials.bind(bridge);
      bridge.clearCredentials = async () => {
        events.push('clearCredentials');
        await origClear();
      };
      cancelAllMock.mockImplementation(async () => {
        events.push('cancelAllTransfers');
        return { cancelledTransferIds: ['upl_1', 'dl_1'] };
      });

      const markerStore = createFileWipeInProgressMarkerStore(temp.roots, textFiles);
      const coordinator = createTestWipeCoordinator();
      const authStore = createAuthStore({
        bridge,
        fetchImpl: jest.fn(async () => new Response(null, { status: 200 })) as unknown as typeof fetch,
      });
      await authStore.initialize();

      const unregister = registerDeviceWipeParticipants({
        wipeCoordinator: coordinator,
        roots: temp.roots,
        filesystem,
        getAuthStore: () => authStore,
        stopEngines: async () => {
          events.push('stopEngines');
        },
      });

      const controller = createAuthSignOutController({
        store: authStore,
        wipeCoordinator: coordinator,
        markerStore,
      });

      const outcome = await controller.signOut();
      expect(outcome).toEqual({ action: 'wiped', reason: 'user_sign_out', wiped: true });
      expect(cancelAllMock).toHaveBeenCalledTimes(1);
      // Inside the wipe coordinator's credentials stage, stopEngines -> cancelAllTransfers -> clearLocalCredentials.
      expect(events.slice(-3)).toEqual(['stopEngines', 'cancelAllTransfers', 'clearCredentials']);

      // Direct revocation wipe also cancels active native background transfers immediately.
      events.length = 0;
      await coordinator.triggerWipe({ reason: 'auth_revoked' });
      expect(cancelAllMock).toHaveBeenCalledTimes(2);
      expect(events).toEqual(['stopEngines', 'cancelAllTransfers', 'clearCredentials']);

      unregister();
    } finally {
      cancelAllMock.mockReset();
      cancelAllMock.mockResolvedValue({ cancelledTransferIds: [] });
      await temp.cleanup();
    }
  });

  it('orders full push notification, badge, and device push key wipe cleanly across stages and isolates per-step failures (#1182)', async () => {
    const temp = await createTempRoots();
    const filesystem = createNodeStorageFilesystem();
    const textFiles = createNodeTextFileStore();
    const cancelAllMock = outpostTus.cancelAllTransfers as jest.MockedFunction<
      typeof outpostTus.cancelAllTransfers
    >;
    cancelAllMock.mockReset();

    try {
      const bridge = createMemoryAuthStoreBridge({
        initialRecord: makeRecord(),
        initialInstallMarker: true,
      });
      const steps: string[] = [];
      const origClear = bridge.clearCredentials.bind(bridge);
      bridge.clearCredentials = async () => {
        steps.push('clearCredentials');
        await origClear();
      };
      cancelAllMock.mockImplementation(async () => {
        steps.push('cancelAllTransfers');
        return { cancelledTransferIds: [] };
      });

      const markerStore = createFileWipeInProgressMarkerStore(temp.roots, textFiles);
      const coordinator = createTestWipeCoordinator();
      const authStore = createAuthStore({
        bridge,
        fetchImpl: jest.fn(async () => new Response(null, { status: 200 })) as unknown as typeof fetch,
      });
      await authStore.initialize();

      const unregister = registerDeviceWipeParticipants({
        wipeCoordinator: coordinator,
        roots: temp.roots,
        filesystem,
        getAuthStore: () => authStore,
        stopEngines: async () => {
          steps.push('stopEngines');
        },
        unregisterBackgroundTasks: async () => {
          steps.push('unregisterBackgroundTasks');
        },
        wipeDevicePushKey: async () => {
          steps.push('wipeDevicePushKey');
        },
        cancelPendingNotifications: async () => {
          steps.push('cancelPendingNotifications');
        },
        clearNotificationsAndBadge: async () => {
          steps.push('clearNotificationsAndBadge');
        },
        onWipeComplete: async () => {
          steps.push('onWipeComplete');
        },
      });

      const controller = createAuthSignOutController({
        store: authStore,
        wipeCoordinator: coordinator,
        markerStore,
      });

      const outcome = await controller.signOut();
      expect(outcome).toEqual({ action: 'wiped', reason: 'user_sign_out', wiped: true });
      // authStore.signOut() clears credentials first, then the wipe coordinator runs all stages in order.
      expect(steps.slice(-8)).toEqual([
        'stopEngines',
        'cancelAllTransfers',
        'unregisterBackgroundTasks',
        'clearCredentials',
        'wipeDevicePushKey',
        'cancelPendingNotifications',
        'clearNotificationsAndBadge',
        'onWipeComplete',
      ]);

      // Direct revocation wipe exercises the exact coordinator stage order cleanly.
      steps.length = 0;
      await coordinator.triggerWipe({ reason: 'auth_revoked' });
      expect(steps).toEqual([
        'stopEngines',
        'cancelAllTransfers',
        'unregisterBackgroundTasks',
        'clearCredentials',
        'wipeDevicePushKey',
        'cancelPendingNotifications',
        'clearNotificationsAndBadge',
        'onWipeComplete',
      ]);

      unregister();

      // Fault isolation: failure in cancelPendingNotifications must not skip
      // clearNotificationsAndBadge, and wipeDevicePushKey still runs in credentials stage.
      const faultSteps: string[] = [];
      const faultCoordinator = createTestWipeCoordinator();
      const unregisterFault = registerDeviceWipeParticipants({
        wipeCoordinator: faultCoordinator,
        roots: temp.roots,
        filesystem,
        wipeDevicePushKey: async () => {
          faultSteps.push('wipeDevicePushKey');
        },
        cancelPendingNotifications: async () => {
          faultSteps.push('cancelPendingNotifications');
          throw new Error('local notification store busy');
        },
        clearNotificationsAndBadge: async () => {
          faultSteps.push('clearNotificationsAndBadge');
        },
      });

      await expect(faultCoordinator.triggerWipe({ reason: 'auth_revoked' })).rejects.toThrow(
        /local notification store busy/,
      );
      expect(faultSteps).toEqual([
        'wipeDevicePushKey',
        'cancelPendingNotifications',
        'clearNotificationsAndBadge',
      ]);

      unregisterFault();
    } finally {
      cancelAllMock.mockReset();
      cancelAllMock.mockResolvedValue({ cancelledTransferIds: [] });
      await temp.cleanup();
    }
  });

  it('wipes shared App Group / Android no_backup staging, metadata, and hand-off directories and detects leftovers (#1236)', async () => {
    const temp = await createTempRoots();
    const filesystem = createNodeStorageFilesystem();
    const textFiles = createNodeTextFileStore();

    try {
      const sharedStagingDir = path.join(temp.roots.handoffBaseDir!, 'outpost-transfers');
      const sharedMetaDir = path.join(temp.roots.handoffBaseDir!, 'outpost-shared-meta');
      const handoffDir = path.join(temp.roots.handoffBaseDir!, 'outpost-handoff');

      await filesystem.ensureDir(path.join(sharedStagingDir, 'processes', 'share-extension'));
      await filesystem.ensureDir(sharedMetaDir);
      await filesystem.ensureDir(handoffDir);

      const stagedExtFile = path.join(sharedStagingDir, 'processes', 'share-extension', 'ext-1.upload');
      const metaFile = path.join(sharedMetaDir, 'drive-folders.json');
      const handoffFile = path.join(handoffDir, 'capture-1.json');
      await Promise.all([
        writeFile(stagedExtFile, 'staged-bytes'),
        writeFile(metaFile, '{"folders":[]}'),
        writeFile(handoffFile, '{"kind":"scratchpad"}'),
      ]);

      expect(await hasLeftoverLocalData(temp.roots, filesystem, textFiles)).toBe(true);

      const coordinator = createTestWipeCoordinator();
      const unregister = registerDeviceWipeParticipants({
        wipeCoordinator: coordinator,
        roots: temp.roots,
        filesystem,
      });

      await coordinator.triggerWipe({ reason: 'user_sign_out' });

      expect(await filesystem.exists(stagedExtFile)).toBe(false);
      expect(await filesystem.exists(sharedStagingDir)).toBe(false);
      expect(await filesystem.exists(metaFile)).toBe(false);
      expect(await filesystem.exists(sharedMetaDir)).toBe(false);
      expect(await filesystem.exists(handoffFile)).toBe(false);
      expect(await filesystem.exists(handoffDir)).toBe(false);
      expect(await hasLeftoverLocalData(temp.roots, filesystem, textFiles)).toBe(false);

      // Leftover strictly in sharedTransferStagingDir or sharedMetadataDir is detected cleanly.
      await filesystem.ensureDir(sharedStagingDir);
      await writeFile(path.join(sharedStagingDir, 'leftover.part'), 'bytes');
      expect(await hasLeftoverLocalData(temp.roots, filesystem, textFiles)).toBe(true);
      await filesystem.remove(sharedStagingDir);

      await filesystem.ensureDir(sharedMetaDir);
      await writeFile(path.join(sharedMetaDir, 'app-lock.json'), '{"appLockEnabled":true}');
      expect(await hasLeftoverLocalData(temp.roots, filesystem, textFiles)).toBe(true);

      unregister();
    } finally {
      await temp.cleanup();
    }
  });

  it('wipes durable intake directories on sign-out for both iOS and Android roots and detects leftovers (#1240)', async () => {
    const temp = await createTempRoots();
    const filesystem = createNodeStorageFilesystem();
    const textFiles = createNodeTextFileStore();

    try {
      // iOS layout: durable intake under persistentBaseDir/outpost-intake
      const iosIntakeDir = path.join(temp.roots.persistentBaseDir, 'outpost-intake');
      const iosIntakeFile = path.join(iosIntakeDir, 'intake_1.ics');
      await filesystem.ensureDir(iosIntakeDir);
      await writeFile(iosIntakeFile, 'BEGIN:VCALENDAR\nEND:VCALENDAR');

      expect(await hasLeftoverLocalData(temp.roots, filesystem, textFiles)).toBe(true);

      const clearNativeSpy = jest.fn().mockResolvedValue(undefined);
      const iosCoordinator = createTestWipeCoordinator();
      const unregIos = registerDeviceWipeParticipants({
        wipeCoordinator: iosCoordinator,
        roots: temp.roots,
        filesystem,
        clearDurableIntake: clearNativeSpy,
      });

      await iosCoordinator.triggerWipe({ reason: 'user_sign_out' });

      expect(await filesystem.exists(iosIntakeFile)).toBe(false);
      expect(await filesystem.exists(iosIntakeDir)).toBe(false);
      expect(clearNativeSpy).toHaveBeenCalledTimes(1);
      expect(await hasLeftoverLocalData(temp.roots, filesystem, textFiles)).toBe(false);
      unregIos();

      // Android layout: durable intake under no_backup/outpost-intake
      const androidNoBackupIntake = path.join(temp.roots.handoffBaseDir!, 'outpost-intake');
      const androidRoots = {
        ...temp.roots,
        intakeDir: androidNoBackupIntake,
      };
      const androidIntakeFile = path.join(androidNoBackupIntake, 'intake_2.vcf');
      await filesystem.ensureDir(androidNoBackupIntake);
      await writeFile(androidIntakeFile, 'BEGIN:VCARD\nEND:VCARD');

      expect(await hasLeftoverLocalData(androidRoots, filesystem, textFiles)).toBe(true);

      const androidCoordinator = createTestWipeCoordinator();
      const unregAndroid = registerDeviceWipeParticipants({
        wipeCoordinator: androidCoordinator,
        roots: androidRoots,
        filesystem,
        clearDurableIntake: clearNativeSpy,
      });

      await androidCoordinator.triggerWipe({ reason: 'refresh_rejected' });

      expect(await filesystem.exists(androidIntakeFile)).toBe(false);
      expect(await filesystem.exists(androidNoBackupIntake)).toBe(false);
      expect(clearNativeSpy).toHaveBeenCalledTimes(2);
      expect(await hasLeftoverLocalData(androidRoots, filesystem, textFiles)).toBe(false);
      unregAndroid();
    } finally {
      await temp.cleanup();
    }
  });

  it('wipes iOS App Group and Android no_backup Share hand-off captures, staged files, and Drive folder snapshots on sign-out (#1241)', async () => {
    const temp = await createTempRoots();
    const filesystem = createNodeStorageFilesystem();
    const textFiles = createNodeTextFileStore();

    try {
      const clearShareHandoffSpy = jest.fn().mockResolvedValue(undefined);

      for (const platformLabel of ['ios', 'android'] as const) {
        const base = path.join(
          path.dirname(temp.roots.persistentBaseDir),
          `${platformLabel}-shared-base`,
        );
        const platformRoots = {
          ...temp.roots,
          handoffBaseDir: base,
          sharedMetadataDir: path.join(base, 'outpost-shared-meta'),
          sharedTransferStagingDir: path.join(base, 'outpost-transfers'),
        };

        const capturesDir = path.join(base, 'outpost-handoff', 'captures');
        const filesDir = path.join(base, 'outpost-handoff', 'files', `cap_${platformLabel}_1`);
        const metaDir = path.join(base, 'outpost-shared-meta');
        await Promise.all([
          filesystem.ensureDir(capturesDir),
          filesystem.ensureDir(filesDir),
          filesystem.ensureDir(metaDir),
        ]);

        const captureJson = path.join(capturesDir, `cap_${platformLabel}_1.json`);
        const stagedPayload = path.join(filesDir, 'receipt.pdf');
        const folderSnapshot = path.join(metaDir, 'drive-folders.json');
        await Promise.all([
          writeFile(captureJson, '{"schemaVersion":1,"kind":"drive_upload"}'),
          writeFile(stagedPayload, 'pdf-bytes'),
          writeFile(
            folderSnapshot,
            '{"instanceUrl":"https://outpost.example.com","folders":[{"id":"fld_1","name":"Receipts"}],"lastUsedFolderId":"fld_1"}',
          ),
        ]);

        expect(await hasLeftoverLocalData(platformRoots, filesystem, textFiles)).toBe(true);

        const coordinator = createTestWipeCoordinator();
        const unregister = registerDeviceWipeParticipants({
          wipeCoordinator: coordinator,
          roots: platformRoots,
          filesystem,
          clearShareHandoff: clearShareHandoffSpy,
        });

        await coordinator.triggerWipe({ reason: 'user_sign_out' });

        expect(await filesystem.exists(captureJson)).toBe(false);
        expect(await filesystem.exists(stagedPayload)).toBe(false);
        expect(await filesystem.exists(folderSnapshot)).toBe(false);
        expect(await filesystem.exists(path.join(base, 'outpost-handoff'))).toBe(false);
        expect(await hasLeftoverLocalData(platformRoots, filesystem, textFiles)).toBe(false);
        unregister();
      }

      expect(clearShareHandoffSpy).toHaveBeenCalledTimes(2);
    } finally {
      await temp.cleanup();
    }
  });

  it('tears down iOS and Android Files providers immediately during sign-out and revocation (#1246)', async () => {
    const temp = await createTempRoots();
    const filesystem = createNodeStorageFilesystem();
    const iosBridge = outpostFileProvider.createMemoryFileProviderBridge({
      initialDomains: [{ id: 'outpost-drive', displayName: 'Outpost Drive' }],
    });
    const androidBridge = outpostDocumentsProvider.createMemoryDocumentsProviderBridge({
      initialEnabled: true,
    });
    const removeAllDomainsSpy = jest.spyOn(iosBridge, 'removeAllDomains');
    const iosClearStateSpy = jest.spyOn(iosBridge, 'clearState');
    const androidSetEnabledSpy = jest.spyOn(androidBridge, 'setEnabled');
    const androidClearStateSpy = jest.spyOn(androidBridge, 'clearState');
    const androidNotifyRootsSpy = jest.spyOn(androidBridge, 'notifyRootsChanged');

    const mockIosAvail = outpostFileProvider.isNativeOutpostFileProviderAvailable as jest.Mock;
    const mockIosCreate = outpostFileProvider.createNativeFileProviderBridge as jest.Mock;
    const mockAndroidAvail =
      outpostDocumentsProvider.isNativeOutpostDocumentsProviderAvailable as jest.Mock;
    const mockAndroidCreate =
      outpostDocumentsProvider.createNativeDocumentsProviderBridge as jest.Mock;

    try {
      // iOS default teardown path
      mockIosAvail.mockReturnValue(true);
      mockIosCreate.mockReturnValue(iosBridge);
      mockAndroidAvail.mockReturnValue(false);

      const iosCoordinator = createTestWipeCoordinator();
      const unregIos = registerDeviceWipeParticipants({
        wipeCoordinator: iosCoordinator,
        roots: temp.roots,
        filesystem,
      });

      await iosCoordinator.triggerWipe({ reason: 'user_sign_out' });
      expect(removeAllDomainsSpy).toHaveBeenCalledTimes(1);
      expect(iosClearStateSpy).toHaveBeenCalledTimes(1);
      expect(await iosBridge.listDomains()).toEqual([]);
      unregIos();

      // Android default teardown path on revocation
      mockIosAvail.mockReturnValue(false);
      mockAndroidAvail.mockReturnValue(true);
      mockAndroidCreate.mockReturnValue(androidBridge);

      const androidCoordinator = createTestWipeCoordinator();
      const unregAndroid = registerDeviceWipeParticipants({
        wipeCoordinator: androidCoordinator,
        roots: temp.roots,
        filesystem,
      });

      await androidCoordinator.triggerWipe({ reason: 'auth_revoked' });
      expect(androidSetEnabledSpy).toHaveBeenCalledWith(false);
      expect(androidClearStateSpy).toHaveBeenCalledTimes(1);
      expect(androidNotifyRootsSpy).toHaveBeenCalledTimes(1);
      expect(await androidBridge.isEnabled()).toBe(false);
      unregAndroid();

      // Custom teardownFilesProvider hook runs in credentials stage and isolates errors
      const stageTrace: string[] = [];
      const customCoordinator = createTestWipeCoordinator();
      const bridge = createMemoryAuthStoreBridge({
        initialInstallMarker: true,
        initialRecord: makeRecord(),
      });
      const authStore = createAuthStore({ bridge });
      await authStore.initialize();

      const unregCustom = registerDeviceWipeParticipants({
        wipeCoordinator: customCoordinator,
        roots: temp.roots,
        filesystem,
        getAuthStore: () => authStore,
        teardownFilesProvider: async () => {
          stageTrace.push('files-provider-teardown');
          throw new Error('transient provider error');
        },
        onWipeComplete: () => {
          stageTrace.push('wipe-complete');
        },
      });

      await expect(
        customCoordinator.triggerWipe({ reason: 'refresh_rejected' }),
      ).rejects.toThrow('transient provider error');
      expect(stageTrace).toEqual(['files-provider-teardown', 'wipe-complete']);
      expect(bridge.peekRecord()).toBeNull();
      unregCustom();
    } finally {
      mockIosAvail.mockReturnValue(false);
      mockAndroidAvail.mockReturnValue(false);
      await temp.cleanup();
    }
  });

  it('routes Android no_backup wipe cleanup and leftover detection through native helpers without expo-file-system (#1308)', async () => {
    const androidBase = 'file:///data/user/0/com.tumbleweedlabs.outpost/no_backup';
    const androidRoots: StorageRootPaths = {
      persistentBaseDir: 'file:///data/user/0/com.tumbleweedlabs.outpost/files',
      cacheBaseDir: 'file:///data/user/0/com.tumbleweedlabs.outpost/cache',
      handoffBaseDir: androidBase,
      sharedTransferStagingDir: `${androidBase}/outpost-transfers`,
      sharedMetadataDir: `${androidBase}/outpost-shared-meta`,
      intakeDir: `${androidBase}/outpost-intake`,
    };

    const existingNoBackup = new Set<string>([
      `${androidBase}/outpost-intake`,
      `${androidBase}/outpost-handoff`,
      `${androidBase}/outpost-transfers`,
      `${androidBase}/outpost-shared-meta`,
      `${androidBase}/outpost-offline`,
    ]);

    const existsSpy = jest
      .spyOn(outpostAuthStore, 'androidNoBackupExists')
      .mockImplementation(async (target) => ({
        handled: true,
        value: existingNoBackup.has(target),
      }));
    const removeSpy = jest
      .spyOn(outpostAuthStore, 'removeAndroidNoBackupPath')
      .mockImplementation(async (target) => {
        existingNoBackup.delete(target);
        return true;
      });

    try {
      const expoFs = createExpoStorageFilesystem();
      const hybridFs: typeof expoFs = {
        ...expoFs,
        exists: async (targetPath) =>
          targetPath.includes('/no_backup') ? expoFs.exists(targetPath) : false,
        remove: async (targetPath) => {
          if (targetPath.includes('/no_backup')) {
            await expoFs.remove(targetPath);
          }
        },
      };
      const textFiles = createMemoryTextFileStore();

      expect(await hasLeftoverLocalData(androidRoots, hybridFs, textFiles)).toBe(true);
      expect(existsSpy).toHaveBeenCalledWith(`${androidBase}/outpost-intake`);

      const coordinator = createTestWipeCoordinator();
      const unreg = registerDeviceWipeParticipants({
        wipeCoordinator: coordinator,
        roots: androidRoots,
        filesystem: hybridFs,
        getTransferStagingDirs: () => [`${androidBase}/outpost-offline`],
        clearDurableIntake: async () => undefined,
        clearShareHandoff: async () => undefined,
      });

      await coordinator.triggerWipe({ reason: 'user_sign_out' });
      unreg();

      expect(removeSpy).toHaveBeenCalledWith(`${androidBase}/outpost-intake`);
      expect(removeSpy).toHaveBeenCalledWith(`${androidBase}/outpost-handoff`);
      expect(removeSpy).toHaveBeenCalledWith(`${androidBase}/outpost-transfers`);
      expect(removeSpy).toHaveBeenCalledWith(`${androidBase}/outpost-shared-meta`);
      expect(removeSpy).toHaveBeenCalledWith(`${androidBase}/outpost-offline`);
      expect(await hasLeftoverLocalData(androidRoots, hybridFs, textFiles)).toBe(false);
    } finally {
      existsSpy.mockRestore();
      removeSpy.mockRestore();
    }
  });
});
