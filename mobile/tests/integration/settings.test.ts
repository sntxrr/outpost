import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';

import { requireData } from '@outpost/api-client';
import { QueryClient } from '@tanstack/react-query';

import { createMemoryAuthStoreBridge } from '../../modules/outpost-auth-store/src/memory-bridge';
import {
  createAuthSignOutController,
  createManagedTerminalWipeCallback,
} from '../../src/auth/signout';
import { createAuthStore } from '../../src/auth/store';
import {
  createFileWipeInProgressMarkerStore,
  createPreFirstPaintAppearanceStore,
  createSessionMetadataStore,
  registerDeviceWipeParticipants,
  runStartupWipeRecovery,
} from '../../src/auth/wipe';
import type {
  AuthCredentialRecord,
  AuthSessionState,
  ForegroundAppState,
  ForegroundLifecycleListener,
  ForegroundLifecycleSource,
  RefreshTokenResult,
  RegisterTerminalWipeOptions,
  TerminalWipeCallback,
  TerminalWipeCoordinator,
  TerminalWipeEvent,
  TerminalWipeStage,
} from '../../src/core/contracts';
import {
  createLiveAppearanceSyncController,
  fetchAppearancePreferences,
  patchAppearancePreferences,
  type SyncedAppearanceState,
} from '../../src/screens/settings/appearance-sync';
import {
  fetchSignedInDevices,
  isCurrentDevice,
  revokeSignedInDevice,
  sortDevicesWithCurrentFirst,
} from '../../src/screens/settings/security-service';
import {
  clearRebuildableCache,
  formatStorageBytes,
} from '../../src/screens/settings/storage-service';
import {
  attachQueryCachePersistence,
  openMobileStorage,
} from '../../src/storage';
import {
  createNodeSqliteDriver,
  createNodeStorageFilesystem,
  createNodeTextFileStore,
} from '../../src/storage/node-sqlite-adapter';
import {
  createMobileSyncEngine,
  createPreferencesInvalidationRegistry,
  type SyncAuthSession,
  type SyncEngineSnapshot,
} from '../../src/sync';
import { createTempMobileStorageRoots, startTestOutpostServer } from './harness';

const STAGE_ORDER: Readonly<Record<TerminalWipeStage, number>> = {
  credentials: 0,
  storage: 1,
  cache: 2,
  cleanup: 3,
};

function createCoordinator(): TerminalWipeCoordinator {
  const participants = new Map<
    string,
    { callback: TerminalWipeCallback; stage: TerminalWipeStage; order: number }
  >();
  let order = 0;

  return {
    registerParticipant(
      id: string,
      callback: TerminalWipeCallback,
      options?: RegisterTerminalWipeOptions,
    ) {
      const stage: TerminalWipeStage = options?.stage ?? 'storage';
      participants.set(id, { callback, stage, order: order++ });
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
        throw new AggregateError(errors, 'Multiple terminal wipe participant errors');
      }
    },
  };
}

async function pairAdditionalMobileDevice(
  baseUrl: string,
  sessionCookie: string,
  deviceName: string,
  devicePlatform: 'ios' | 'android' = 'android',
): Promise<{
  readonly familyId: string;
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiresIn: number;
}> {
  const pairResp = await fetch(`${baseUrl}/api/v1/me/security/mobile-pairing`, {
    method: 'POST',
    headers: {
      Cookie: sessionCookie,
      Origin: baseUrl,
    },
  });
  assert.equal(pairResp.status, 201, `pairing failed: ${pairResp.status}`);
  const pairing = (await pairResp.json()) as { code: string };

  const exchangeResp = await fetch(`${baseUrl}/api/v1/auth/mobile-pairing/exchange`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      code: pairing.code,
      device_name: deviceName,
      device_platform: devicePlatform,
      app_version: '0.1.0-int',
      mobile_protocol_revision: 1,
    }),
  });
  assert.equal(exchangeResp.status, 200, `exchange failed: ${exchangeResp.status}`);
  const tokens = (await exchangeResp.json()) as {
    family_id: string;
    access_token: string;
    refresh_token: string;
    expires_in: number;
  };
  return {
    familyId: tokens.family_id,
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    expiresIn: tokens.expires_in,
  };
}

describe('Mobile settings, full wipe, and crash recovery against live TLS Outpost server (#1047)', () => {
  it('preserves all local data on live server 426 app_too_old, and erases both SQLite DBs, both file tiers, hand-off folder, credentials, marker, and appearance copy on full wipe', async (t) => {
    const server = await startTestOutpostServer({ signal: t.signal });
    const device = await createTempMobileStorageRoots();
    const driver = createNodeSqliteDriver();
    const filesystem = createNodeStorageFilesystem();
    const textFiles = createNodeTextFileStore();
    const queryClient = new QueryClient();

    try {
      const session = await server.bootstrapMobileSession({
        email: 'wipe@example.test',
        username: 'wipeuser',
        deviceName: 'Wipe Test Phone',
      });

      const initialRecord: AuthCredentialRecord = {
        instanceUrl: server.baseUrl,
        clientId: 'outpost-mobile',
        familyId: session.familyId,
        refreshToken: session.refreshToken,
        accessToken: session.accessToken,
        accessExpiresAt: new Date(Date.now() + session.expiresIn * 1000).toISOString(),
        pendingAttemptId: null,
      };

      const bridge = createMemoryAuthStoreBridge({
        initialRecord,
        initialInstallMarker: true,
        fetchImpl: globalThis.fetch,
      });

      const coordinator = createCoordinator();
      const markerStore = createFileWipeInProgressMarkerStore(device.roots, textFiles);
      const appearanceStore = createPreFirstPaintAppearanceStore(device.roots, textFiles);
      const sessionMetaStore = createSessionMetadataStore(device.roots, textFiles);

      // Build authStore with protocolRevision: 0 first to observe a genuine live
      // server HTTP 426 app_too_old response before token validation.
      const tooOldStore = createAuthStore({
        bridge,
        fetchImpl: globalThis.fetch,
        protocolRevision: 0,
        onTerminalWipe: createManagedTerminalWipeCallback({
          wipeCoordinator: coordinator,
          markerStore,
        }),
      });
      await tooOldStore.initialize();

      const storage = await openMobileStorage({
        roots: device.roots,
        scope: { instanceUrl: server.baseUrl, userId: session.userId },
        driver,
        filesystem,
      });
      const persistence = attachQueryCachePersistence(queryClient, storage.cache);

      // Populate every on-device artifact.
      const meData = requireData(await session.apiClient.GET('/api/v1/me'));
      queryClient.setQueryData(['me', 'profile'], meData);
      await persistence.flush();

      await storage.durable.enqueuePendingChange({
        id: 'chg_wipe_int_1',
        itemKey: 'note:int_1',
        entityType: 'note',
        entityId: 'int_1',
        action: 'note.update',
        payload: { title: 'Unsent change' },
        idempotencyKey: 'idem-int-wipe-1',
      });
      const autoFile = path.join(storage.layout.automaticCacheDir, 'preview.webp');
      const offlineFile = path.join(storage.layout.availableOfflineDir, 'offline.pdf');
      const pendingUploadFile = path.join(storage.layout.pendingUploadsDir, 'upload.jpg');
      const handoffFile = path.join(storage.layout.handoffDir, 'share.json');
      await Promise.all([
        writeFile(autoFile, Buffer.alloc(1024, 1)),
        writeFile(offlineFile, Buffer.alloc(512, 2)),
        writeFile(pendingUploadFile, Buffer.alloc(256, 3)),
        writeFile(handoffFile, '{"id":"cap_int_1"}'),
      ]);
      await appearanceStore.write({
        paletteId: 'tokyo-night',
        mode: 'dark',
        desktopSurface: 'inset',
        etag: '"initial"',
      });
      await sessionMetaStore.write({
        instanceUrl: server.baseUrl,
        familyId: session.familyId,
        userId: session.userId,
        email: session.email,
        displayName: 'Wipe User',
        isAdmin: true,
      });

      let activeStorageRef: typeof storage | null = storage;
      const unregister = registerDeviceWipeParticipants({
        wipeCoordinator: coordinator,
        roots: device.roots,
        filesystem,
        getAuthStore: () => tooOldStore,
        getActiveStorage: () => activeStorageRef,
        clearActiveStorageRef: () => {
          activeStorageRef = null;
        },
        getQueryPersistence: () => persistence,
        getQueryClient: () => queryClient,
        appearanceCacheStore: appearanceStore,
        sessionMetadataStore: sessionMetaStore,
      });

      // 1. Live server returns 426 app_too_old when protocol revision is 0 (< min 1).
      //    Verify ZERO local data is wiped and the token family is NOT revoked.
      const tooOldRefresh = await tooOldStore.refreshSession({ force: true });
      assert.equal(tooOldRefresh.status, 'app_too_old');
      assert.equal(tooOldStore.getState().status, 'app_too_old');
      assert.equal(await markerStore.read(), null);
      assert.equal((await bridge.readCredentials()).status, 'ok');
      assert.equal((await bridge.getSignInMarker()).signedIn, true);
      assert.equal(await filesystem.exists(storage.layout.cacheDbPath), true);
      assert.equal(await filesystem.exists(storage.layout.durableDbPath), true);
      assert.equal(await filesystem.exists(autoFile), true);
      assert.equal(await filesystem.exists(offlineFile), true);
      assert.equal(await filesystem.exists(pendingUploadFile), true);
      assert.equal(await filesystem.exists(handoffFile), true);
      assert.deepEqual(await appearanceStore.read(), {
        paletteId: 'tokyo-night',
        mode: 'dark',
        desktopSurface: 'inset',
        etag: '"initial"',
      });
      assert.equal(await storage.durable.countPendingChanges(), 1);
      assert.notEqual(queryClient.getQueryData(['me', 'profile']), undefined);

      // Prove server did NOT revoke the token family on 426 app_too_old:
      // an updated client with protocolRevision 1 refreshes cleanly!
      const updatedStore = createAuthStore({
        bridge,
        fetchImpl: globalThis.fetch,
        protocolRevision: 1,
        onTerminalWipe: createManagedTerminalWipeCallback({
          wipeCoordinator: coordinator,
          markerStore,
        }),
      });
      await updatedStore.initialize();
      const validRefresh = await updatedStore.refreshSession({ force: true });
      assert.equal(validRefresh.status, 'ok');

      // 2. Now perform a real full wipe via AuthSignOutController.signOut() and verify
      //    every single on-device artifact is erased cleanly.
      const controller = createAuthSignOutController({
        store: updatedStore,
        wipeCoordinator: coordinator,
        markerStore,
        storeTriggersWipe: true,
      });
      const signOutOutcome = await controller.signOut();
      assert.deepEqual(signOutOutcome, {
        action: 'wiped',
        reason: 'user_sign_out',
        wiped: true,
      });

      assert.equal(await filesystem.exists(storage.layout.cacheDbPath), false);
      assert.equal(await filesystem.exists(storage.layout.durableDbPath), false);
      assert.equal(await filesystem.exists(autoFile), false);
      assert.equal(await filesystem.exists(offlineFile), false);
      assert.equal(await filesystem.exists(pendingUploadFile), false);
      assert.equal(await filesystem.exists(handoffFile), false);
      assert.equal(await filesystem.exists(storage.layout.persistentScopeDir), false);
      assert.equal(await filesystem.exists(storage.layout.cacheScopeDir), false);
      assert.equal(await filesystem.exists(storage.layout.handoffDir), false);
      assert.deepEqual(await bridge.readCredentials(), { status: 'empty' });
      assert.deepEqual(await bridge.getSignInMarker(), { signedIn: false });
      assert.equal(queryClient.getQueryData(['me', 'profile']), undefined);
      assert.equal(await appearanceStore.read(), null);
      assert.equal(await sessionMetaStore.read(), null);
      assert.equal(await markerStore.read(), null);

      // 3. Simulate a crash leaving a durable wipe-in-progress marker + stray file on disk,
      //    and prove runStartupWipeRecovery cleans it up on next launch.
      await appearanceStore.write({ paletteId: 'nordic', mode: 'light' });
      await markerStore.write({ reason: 'auth_revoked', instanceUrl: server.baseUrl });
      const resumed = await runStartupWipeRecovery({
        wipeCoordinator: coordinator,
        markerStore,
      });
      assert.equal(resumed, true);
      assert.equal(await markerStore.read(), null);
      assert.equal(await appearanceStore.read(), null);

      unregister();
    } finally {
      queryClient.clear();
      await server.stop();
      await device.cleanup();
    }
  });

  it('syncs Appearance with If-Match, recovers from 412 conflict, preserves desktop surface untouched (#1032), and hydrates pre-first-paint copy offline', async (t) => {
    const server = await startTestOutpostServer({ signal: t.signal });
    const device = await createTempMobileStorageRoots();
    const textFiles = createNodeTextFileStore();
    const queryClient = new QueryClient();

    try {
      const session = await server.bootstrapMobileSession({
        email: 'appear@example.test',
        username: 'appearuser',
      });
      const appearanceStore = createPreFirstPaintAppearanceStore(device.roots, textFiles);

      // Seed desktop preference surface = 'inset' using web browser cookie.
      const seedDesktopResp = await fetch(`${server.baseUrl}/api/v1/me/preferences`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Cookie: session.sessionCookie,
          Origin: server.baseUrl,
        },
        body: JSON.stringify({ surface: 'inset', theme: 'cobalt', mode: 'light' }),
      });
      assert.equal(seedDesktopResp.status, 200);

      // Mobile fetches preferences and writes pre-first-paint local copy.
      const fetched = await fetchAppearancePreferences(session.apiClient, {
        queryClient,
        appearanceCacheStore: appearanceStore,
      });
      assert.equal(fetched.status, 'ok');
      assert.equal(fetched.appearance.paletteId, 'cobalt');
      assert.equal(fetched.appearance.mode, 'light');
      assert.equal(fetched.appearance.desktopSurface, 'inset');
      assert.ok(fetched.etag);

      const staleEtag = fetched.etag;

      // Mobile updates palette + mode with valid If-Match — MUST NOT touch desktop surface.
      const patched1 = await patchAppearancePreferences(session.apiClient, {
        patch: { paletteId: 'tokyo-night', mode: 'dark' },
        ifMatch: staleEtag,
        queryClient,
        appearanceCacheStore: appearanceStore,
      });
      assert.equal(patched1.status, 'ok');
      assert.equal(patched1.appearance.paletteId, 'tokyo-night');
      assert.equal(patched1.appearance.mode, 'dark');
      assert.equal(patched1.appearance.desktopSurface, 'inset');
      assert.notEqual(patched1.etag, staleEtag);

      // Simulate concurrent desktop session changing desktop surface to 'hybrid'.
      const desktopUpdateResp = await fetch(`${server.baseUrl}/api/v1/me/preferences`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Cookie: session.sessionCookie,
          Origin: server.baseUrl,
        },
        body: JSON.stringify({ surface: 'hybrid' }),
      });
      assert.equal(desktopUpdateResp.status, 200);

      // Mobile sends PATCH using its now-stale ETag -> receives 412 conflict, reloads latest.
      const conflictResult = await patchAppearancePreferences(session.apiClient, {
        patch: { paletteId: 'evergreen' },
        ifMatch: patched1.etag,
        queryClient,
        appearanceCacheStore: appearanceStore,
      });
      assert.equal(conflictResult.status, 'conflict');
      assert.equal(conflictResult.latest?.desktopSurface, 'hybrid');
      assert.ok(conflictResult.etag);
      assert.notEqual(conflictResult.etag, patched1.etag);

      // Retry with the recovered fresh ETag -> succeeds and keeps desktop surface 'hybrid'!
      const recovered = await patchAppearancePreferences(session.apiClient, {
        patch: { paletteId: 'evergreen', mode: 'system' },
        ifMatch: conflictResult.etag,
        queryClient,
        appearanceCacheStore: appearanceStore,
      });
      assert.equal(recovered.status, 'ok');
      assert.equal(recovered.appearance.paletteId, 'evergreen');
      assert.equal(recovered.appearance.mode, 'system');
      assert.equal(recovered.appearance.desktopSurface, 'hybrid');

      // Stop server completely and prove pre-first-paint local copy hydrates offline.
      await server.stop();
      const hydratedOffline = await appearanceStore.read();
      assert.deepEqual(hydratedOffline, {
        paletteId: 'evergreen',
        mode: 'system',
        desktopSurface: 'hybrid',
        etag: recovered.etag,
      });
    } finally {
      queryClient.clear();
      await server.stop();
      await device.cleanup();
    }
  });

  it('drives a live web-to-phone Appearance update over SSE without foreground resume, guards against self-patch re-entrancy, and protects offline pending picks (L1)', async (t) => {
    const server = await startTestOutpostServer({ signal: t.signal });
    const device = await createTempMobileStorageRoots();
    const driver = createNodeSqliteDriver();
    const filesystem = createNodeStorageFilesystem();
    const textFiles = createNodeTextFileStore();
    const queryClient = new QueryClient();

    try {
      const session = await server.bootstrapMobileSession({
        email: 'liveappear@example.test',
        username: 'liveappearuser',
      });
      const appearanceStore = createPreFirstPaintAppearanceStore(device.roots, textFiles);
      const storage = await openMobileStorage({
        roots: device.roots,
        scope: { instanceUrl: server.baseUrl, userId: session.userId },
        driver,
        filesystem,
      });

      const appliedAppearances: SyncedAppearanceState[] = [];
      let waitForAppliedResolve: ((value: SyncedAppearanceState) => void) | null = null;
      const nextApplied = (predicate: (state: SyncedAppearanceState) => boolean) => {
        const existing = appliedAppearances.find(predicate);
        if (existing) {
          return Promise.resolve(existing);
        }
        return new Promise<SyncedAppearanceState>((resolve) => {
          waitForAppliedResolve = (state) => {
            if (predicate(state)) {
              waitForAppliedResolve = null;
              resolve(state);
            }
          };
        });
      };

      let preferenceGetCount = 0;
      const countingFetch: typeof fetch = (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
        if (url.endsWith('/api/v1/me/preferences') && method === 'GET') {
          preferenceGetCount += 1;
        }
        return fetch(input, init);
      };

      const { createOutpostClient } = await import('@outpost/api-client');
      const mobileApiClient = createOutpostClient({
        baseUrl: server.baseUrl,
        auth: {
          mode: 'bearer',
          getAccessToken: () => session.accessToken,
        },
        fetch: countingFetch,
      });

      const liveAppearanceSync = createLiveAppearanceSyncController({
        apiClient: mobileApiClient,
        queryClient,
        getAppearanceCacheStore: () => appearanceStore,
        onApply: (appearance) => {
          appliedAppearances.push(appearance);
          waitForAppliedResolve?.(appearance);
        },
      });

      let lifecycleState: ForegroundAppState = 'foreground';
      const lifecycleListeners = new Set<ForegroundLifecycleListener>();
      const foregroundLifecycle: ForegroundLifecycleSource = {
        getState: () => lifecycleState,
        subscribe: (listener) => {
          lifecycleListeners.add(listener);
          return () => {
            lifecycleListeners.delete(listener);
          };
        },
      };

      const authState: AuthSessionState = {
        status: 'signed_in',
        instanceUrl: server.baseUrl,
        familyId: session.familyId,
        userId: session.userId,
        protocolStatus: 'compatible',
        capabilities: ['mobile_pairing'],
      };
      const syncAuthSession: SyncAuthSession = {
        get state() {
          return authState;
        },
        getAccessToken: async () => session.accessToken,
        refreshSession: async (): Promise<RefreshTokenResult> => ({
          status: 'ok',
          accessToken: session.accessToken,
          accessExpiresAt: new Date(Date.now() + session.expiresIn * 1000).toISOString(),
        }),
        signOut: async () => undefined,
      };

      const engine = createMobileSyncEngine({
        instanceUrl: server.baseUrl,
        cacheStore: storage.cache,
        queryClient,
        authSession: syncAuthSession,
        foregroundLifecycle,
        onRebuildCache: () => storage.rebuildCache(),
        invalidationRegistry: createPreferencesInvalidationRegistry((change) => {
          void liveAppearanceSync.sync({ syncChange: change });
        }),
      });

      const waitForEngine = (predicate: (snapshot: SyncEngineSnapshot) => boolean) => {
        const cur = engine.getSnapshot();
        if (predicate(cur)) {
          return Promise.resolve(cur);
        }
        return new Promise<SyncEngineSnapshot>((resolve) => {
          const unsub = engine.subscribe((snap) => {
            if (predicate(snap)) {
              unsub();
              resolve(snap);
            }
          });
        });
      };

      try {
        // Initial appearance sync + open live foreground SSE stream.
        await liveAppearanceSync.sync();
        engine.start();
        const connected = await waitForEngine((s) => s.sseState === 'connected');
        const cursorBeforeWebPatch = BigInt(connected.cursor ?? '0');

        // 1. Web user updates Appearance via PATCH /api/v1/me/preferences.
        //    Open phone stays in foreground (no resume transition) and updates live via SSE!
        const webUpdatePromise = nextApplied(
          (a) => a.paletteId === 'tokyo-night' && a.mode === 'dark' && a.desktopSurface === 'inset',
        );
        const webPatchResp = await fetch(`${server.baseUrl}/api/v1/me/preferences`, {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            Cookie: session.sessionCookie,
            Origin: server.baseUrl,
          },
          body: JSON.stringify({ theme: 'tokyo-night', mode: 'dark', surface: 'inset' }),
        });
        assert.equal(webPatchResp.status, 200);

        const appliedFromWeb = await webUpdatePromise;
        assert.equal(appliedFromWeb.paletteId, 'tokyo-night');
        assert.equal(appliedFromWeb.mode, 'dark');
        assert.equal(appliedFromWeb.desktopSurface, 'inset');
        assert.deepEqual(await appearanceStore.read(), {
          paletteId: 'tokyo-night',
          mode: 'dark',
          desktopSurface: 'inset',
          etag: appliedFromWeb.etag,
        });

        const afterWebSnap = await waitForEngine(
          (s) => s.cursor !== null && BigInt(s.cursor) > cursorBeforeWebPatch,
        );
        const cursorAfterWebPatch = BigInt(afterWebSnap.cursor!);

        // 2. Mobile itself patches Appearance -> SSE echoes item.changed back to this device,
        //    and the re-entrancy guard MUST NOT issue a redundant GET /api/v1/me/preferences!
        const getsBeforeSelfPatch = preferenceGetCount;
        const selfPatch = await patchAppearancePreferences(mobileApiClient, {
          patch: { paletteId: 'evergreen', mode: 'light' },
          ifMatch: appliedFromWeb.etag,
          queryClient,
          appearanceCacheStore: appearanceStore,
        });
        assert.equal(selfPatch.status, 'ok');

        const afterSelfEcho = await waitForEngine(
          (s) => s.cursor !== null && BigInt(s.cursor) > cursorAfterWebPatch,
        );
        const cursorAfterSelfPatch = BigInt(afterSelfEcho.cursor!);
        assert.equal(preferenceGetCount, getsBeforeSelfPatch);

        // 3. Offline pending local pick protection: if mobile has `pendingSync: true` in its
        //    local appearance store when a web-side preferences event arrives, mobile reconciles
        //    its pending pick onto the server instead of clobbering it with the web palette.
        await appearanceStore.write({
          paletteId: 'nordic',
          mode: 'dark',
          desktopSurface: 'inset',
          etag: selfPatch.etag,
          pendingSync: true,
        });

        const pendingReconciledPromise = nextApplied(
          (a) => a.paletteId === 'nordic' && a.mode === 'dark' && a.desktopSurface === 'hybrid',
        );
        const concurrentWebResp = await fetch(`${server.baseUrl}/api/v1/me/preferences`, {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            Cookie: session.sessionCookie,
            Origin: server.baseUrl,
          },
          body: JSON.stringify({ theme: 'cobalt', surface: 'hybrid' }),
        });
        assert.equal(concurrentWebResp.status, 200);

        const reconciled = await pendingReconciledPromise;
        assert.equal(reconciled.paletteId, 'nordic');
        assert.equal(reconciled.mode, 'dark');
        assert.equal(reconciled.desktopSurface, 'hybrid');
        const storedAfterReconcile = await appearanceStore.read();
        assert.equal(storedAfterReconcile?.paletteId, 'nordic');
        assert.equal(storedAfterReconcile?.pendingSync, undefined);
        await waitForEngine((s) => s.cursor !== null && BigInt(s.cursor) > cursorAfterSelfPatch);

        // Keep linter happy with lifecycleState reference.
        assert.equal(lifecycleState, 'foreground');
      } finally {
        engine.stop();
        await storage.close();
      }
    } finally {
      queryClient.clear();
      await server.stop();
      await device.cleanup();
    }
  });

  it('lists unified /api/v1/me/devices marking this device via family_id, signs out another device, and signs out locally with expired access token via /oauth/revoke', async (t) => {
    const server = await startTestOutpostServer({ signal: t.signal });
    const device = await createTempMobileStorageRoots();
    const filesystem = createNodeStorageFilesystem();
    const textFiles = createNodeTextFileStore();

    try {
      const session = await server.bootstrapMobileSession({
        email: 'sec@example.test',
        username: 'secuser',
        deviceName: 'Primary iPhone',
        devicePlatform: 'ios',
      });

      const secondDevice = await pairAdditionalMobileDevice(
        server.baseUrl,
        session.sessionCookie,
        'Secondary Pixel',
        'android',
      );

      // 1. Unified GET /api/v1/me/devices includes browser + both mobile devices.
      const listed = await fetchSignedInDevices(session.apiClient);
      assert.equal(listed.status, 'ok');
      const sorted = sortDevicesWithCurrentFirst(listed.items, session.familyId);
      assert.ok(sorted.length >= 3, `expected >= 3 devices (browser + 2 mobile), got ${sorted.length}`);
      assert.equal(sorted[0]?.id, session.familyId);
      assert.equal(isCurrentDevice(sorted[0]!, session.familyId), true);
      assert.ok(sorted.some((d) => d.kind === 'browser' && d.id.startsWith('ses_')));
      assert.ok(sorted.some((d) => d.id === secondDevice.familyId && !isCurrentDevice(d, session.familyId)));

      // 2. Remote sign-out of the secondary mobile device removes it and revokes its refresh token.
      const revokeOther = await revokeSignedInDevice(session.apiClient, secondDevice.familyId);
      assert.equal(revokeOther.status, 'ok');

      const listedAfter = await fetchSignedInDevices(session.apiClient);
      assert.equal(listedAfter.status, 'ok');
      assert.equal(
        listedAfter.items.some((d) => d.id === secondDevice.familyId),
        false,
      );

      const revokedRefreshResp = await fetch(`${server.baseUrl}/api/v1/oauth/token`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'X-Outpost-Mobile-Protocol': '1',
        },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: 'outpost-mobile',
          refresh_token: secondDevice.refreshToken,
        }).toString(),
      });
      assert.equal(revokedRefreshResp.status, 400);
      const revokedErr = (await revokedRefreshResp.json()) as { error?: string };
      assert.equal(revokedErr.error, 'invalid_grant');

      // 3. Local sign-out with an EXPIRED access token calls POST /api/v1/oauth/revoke
      //    with the refresh token and wipes local credentials & marker.
      const expiredRecord: AuthCredentialRecord = {
        instanceUrl: server.baseUrl,
        clientId: 'outpost-mobile',
        familyId: session.familyId,
        refreshToken: session.refreshToken,
        accessToken: 'expired_or_invalid_access_token',
        accessExpiresAt: new Date(Date.now() - 3600_000).toISOString(),
        pendingAttemptId: null,
      };
      const bridge = createMemoryAuthStoreBridge({
        initialRecord: expiredRecord,
        initialInstallMarker: true,
        fetchImpl: globalThis.fetch,
      });
      const coordinator = createCoordinator();
      const markerStore = createFileWipeInProgressMarkerStore(device.roots, textFiles);
      const authStore = createAuthStore({
        bridge,
        fetchImpl: globalThis.fetch,
        onTerminalWipe: createManagedTerminalWipeCallback({
          wipeCoordinator: coordinator,
          markerStore,
        }),
      });
      await authStore.initialize();

      const unregister = registerDeviceWipeParticipants({
        wipeCoordinator: coordinator,
        roots: device.roots,
        filesystem,
        getAuthStore: () => authStore,
      });

      const controller = createAuthSignOutController({
        store: authStore,
        wipeCoordinator: coordinator,
        markerStore,
        storeTriggersWipe: true,
      });
      const localSignOut = await controller.signOut();
      assert.deepEqual(localSignOut, {
        action: 'wiped',
        reason: 'user_sign_out',
        wiped: true,
      });
      assert.deepEqual(await bridge.readCredentials(), { status: 'empty' });
      assert.deepEqual(await bridge.getSignInMarker(), { signedIn: false });

      // Prove POST /api/v1/oauth/revoke actually revoked the primary mobile family on the server.
      const primaryRefreshResp = await fetch(`${server.baseUrl}/api/v1/oauth/token`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'X-Outpost-Mobile-Protocol': '1',
        },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: 'outpost-mobile',
          refresh_token: session.refreshToken,
        }).toString(),
      });
      assert.equal(primaryRefreshResp.status, 400);
      const primaryErr = (await primaryRefreshResp.json()) as { error?: string };
      assert.equal(primaryErr.error, 'invalid_grant');

      unregister();
    } finally {
      await server.stop();
      await device.cleanup();
    }
  });

  it('reports live cache size and Clear cache resets cache DB + automatic file tier while preserving sign-in credentials and durable DB rows', async (t) => {
    const server = await startTestOutpostServer({ signal: t.signal });
    const device = await createTempMobileStorageRoots();
    const driver = createNodeSqliteDriver();
    const filesystem = createNodeStorageFilesystem();
    const queryClient = new QueryClient();

    try {
      const session = await server.bootstrapMobileSession({
        email: 'store@example.test',
        username: 'storeuser',
      });
      const bridge = createMemoryAuthStoreBridge({
        initialRecord: {
          instanceUrl: server.baseUrl,
          clientId: 'outpost-mobile',
          familyId: session.familyId,
          refreshToken: session.refreshToken,
          accessToken: session.accessToken,
          accessExpiresAt: new Date(Date.now() + session.expiresIn * 1000).toISOString(),
          pendingAttemptId: null,
        },
        initialInstallMarker: true,
      });

      const storage = await openMobileStorage({
        roots: device.roots,
        scope: { instanceUrl: server.baseUrl, userId: session.userId },
        driver,
        filesystem,
      });
      const persistence = attachQueryCachePersistence(queryClient, storage.cache);

      try {
        // Populate cache DB from live server and automatic cache file tier.
        const me = requireData(await session.apiClient.GET('/api/v1/me'));
        const prefs = requireData(await session.apiClient.GET('/api/v1/me/preferences'));
        queryClient.setQueryData(['me', 'profile'], me);
        queryClient.setQueryData(['me', 'preferences'], prefs);
        await persistence.flush();

        const autoFile = path.join(storage.layout.automaticCacheDir, 'attachment-preview.bin');
        const durableFile = path.join(storage.layout.availableOfflineDir, 'offline-doc.pdf');
        await writeFile(autoFile, Buffer.alloc(4096, 9));
        await writeFile(durableFile, Buffer.alloc(2048, 7));

        await storage.durable.enqueuePendingChange({
          id: 'chg_durable_keep',
          itemKey: 'task:t_keep',
          entityType: 'task',
          entityId: 't_keep',
          action: 'task.update',
          payload: { title: 'Keep across clear cache' },
          idempotencyKey: 'idem-keep-cache-clear',
        });

        const usageBefore = await storage.getStorageUsage();
        assert.ok(usageBefore.cacheDbBytes > 0);
        assert.equal(usageBefore.automaticCacheBytes, 4096);
        assert.equal(usageBefore.totalCacheBytes, usageBefore.cacheDbBytes + 4096);
        assert.equal(usageBefore.durableFilesBytes, 2048);
        assert.match(formatStorageBytes(usageBefore.totalCacheBytes), /KB|MB/);

        // Run Clear cache action.
        const { usageAfter } = await clearRebuildableCache({
          storage,
          queryClient,
        });

        assert.equal(usageAfter.automaticCacheBytes, 0);
        assert.equal(await filesystem.exists(autoFile), false);
        assert.deepEqual(await storage.cache.listQuerySnapshots(), []);

        // Credentials, shared sign-in marker, durable DB rows, and durable files stay intact!
        assert.equal((await bridge.readCredentials()).status, 'ok');
        assert.equal((await bridge.getSignInMarker()).signedIn, true);
        assert.equal(await storage.durable.countPendingChanges(), 1);
        assert.equal(await filesystem.exists(durableFile), true);
        assert.equal(usageAfter.durableFilesBytes, 2048);

        // Signed-in session still calls live API cleanly after Clear cache.
        const meAfter = await session.apiClient.GET('/api/v1/me');
        assert.equal(meAfter.response.status, 200);
      } finally {
        await persistence.dispose();
        await storage.close();
      }
    } finally {
      queryClient.clear();
      await server.stop();
      await device.cleanup();
    }
  });
});
