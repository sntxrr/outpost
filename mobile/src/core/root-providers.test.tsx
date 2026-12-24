import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createOutpostClient } from '@outpost/api-client';
import { focusManager, onlineManager, QueryClient, useQueryClient } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React, { useEffect } from 'react';
import { Appearance, AppState, StyleSheet, Text, View } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import * as OutpostAppIcon from '../../modules/outpost-app-icon/src';
import { useRegisterBottomChromeInset } from '../layout';
import {
  TOAST_BOTTOM_GAP,
  closeToast,
  resetToastStore,
  showToast,
} from '../surfaces';
import { createMemoryOutpostPushBridge } from '../../modules/outpost-push/src';
import {
  createFileWipeInProgressMarkerStore,
  createMemoryAuthStoreBridge,
  createPreFirstPaintAppearanceStore,
  createSessionMetadataStore,
  useOptionalAuthStore,
} from '../auth';
import { AppShell, resetLinkRouter, subscribeOverlayOpenInApp, type AppId, type WorkspaceLinkTarget } from '../navigation';
import { registerLocalRemindersFactory, type LocalRemindersRefreshReason } from '../notifications';
import { SignedInCompatibilityBanner } from '../screens/auth';
import { DEV_DIAGNOSTICS_TEST_ACTION } from '../screens/dev-diagnostics/dev-diagnostics';
import { patchAppearancePreferences } from '../screens/settings/appearance-sync';
import {
  BACKGROUND_MAIL_SEND_TASK_NAME,
  BACKGROUND_TASK_STATUS,
  buildWaitingMailReminderId,
  enqueueOfflineDraftChain,
  MAIL_PENDING_ACTIONS,
  type BackgroundMailSendTaskAdapter,
  type WaitingReminderNotificationsAdapter,
} from '../queue';
import { openMobileStorage } from '../storage';
import {
  createNodeBinaryFileStore,
  createNodeSqliteDriver,
  createNodeStorageFilesystem,
  createNodeTextFileStore,
} from '../storage/node-sqlite-adapter';
import { useTheme } from '../theme';
import { useDesktopSurfaceSync } from '../theme/desktop-surface-sync';
import { AuthGate } from './auth-gate';
import {
  type AuthCredentialRecord,
  type AuthSessionProvider,
  type ForegroundAppState,
  type ForegroundLifecycleListener,
  type ForegroundLifecycleSource,
  type InstanceReachabilityState,
  type TerminalWipeEvent,
} from './contracts';
import { useOptionalMobileRuntime } from './mobile-runtime-context';
import {
  COLD_LAUNCH_HYDRATION_TIMEOUT_MS,
  OFFLINE_PERSISTED_QUERY_GC_TIME_MS,
  RootProviders,
  resolveNativeTransferStorageDirs,
  useAuthSession,
  useForegroundEffect,
  useForegroundLifecycle,
  useInstanceReachability,
  useOutpostApiClient,
  useTerminalWipe,
} from './root-providers';

const initialMetrics = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 47, left: 0, right: 0, bottom: 34 },
};

function createFakeForegroundSource(initial: ForegroundAppState = 'foreground') {
  let state: ForegroundAppState = initial;
  const listeners = new Set<ForegroundLifecycleListener>();

  const source: ForegroundLifecycleSource = {
    getState: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };

  return {
    source,
    listenerCount: () => listeners.size,
    emit: (next: ForegroundAppState) => {
      state = next;
      for (const listener of [...listeners]) {
        listener(next);
      }
    },
  };
}

describe('RootProviders and shared Stage B core contracts', () => {
  it('provides non-destructive default adapters and QueryClient when mounted without overrides', async () => {
    let observedClientPresent = false;
    let defaultAuth: AuthSessionProvider | null = null;

    function DefaultProbe() {
      const auth = useAuthSession();
      const lifecycle = useForegroundLifecycle();
      const reachability = useInstanceReachability();
      const queryClient = useQueryClient();
      observedClientPresent = Boolean(queryClient);
      defaultAuth = auth;

      return (
        <Text testID="default-probe">
          {`${auth.state.status}|${lifecycle.state}|${reachability.status}`}
        </Text>
      );
    }

    await render(
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <RootProviders>
          <DefaultProbe />
        </RootProviders>
      </SafeAreaProvider>,
    );

    const expectedLifecycle = AppState.currentState === 'active' ? 'foreground' : 'background';
    expect(observedClientPresent).toBe(true);
    expect(screen.getByTestId('default-probe').props.children).toBe(
      `signed_out|${expectedLifecycle}|unknown`,
    );

    // Placeholder default refresh must never return terminal_rejected (which requests a wipe).
    const refreshResult = await defaultAuth!.refreshSession();
    expect(refreshResult.status).toBe('transient_error');
  });

  it('exposes injected AuthSessionProvider and OutpostApiClient to child hooks', async () => {
    const authSession: AuthSessionProvider = {
      state: {
        status: 'signed_in',
        instanceUrl: 'https://outpost.example.test',
        familyId: 'oaf_123',
        isAdmin: true,
        protocolStatus: 'compatible',
        capabilities: ['mobile_pairing'],
      },
      getAccessToken: async () => 'tok_mobile_abc',
      refreshSession: async () => ({
        status: 'ok',
        accessToken: 'tok_mobile_refreshed',
        accessExpiresAt: '2026-12-19T00:00:00Z',
      }),
      signOut: async () => undefined,
    };
    const apiClient = createOutpostClient({
      baseUrl: 'https://outpost.example.test',
      auth: { mode: 'bearer', getAccessToken: authSession.getAccessToken },
    });

    let capturedAuth: AuthSessionProvider | null = null;
    let capturedClient: ReturnType<typeof useOutpostApiClient> = null;

    function AuthProbe() {
      capturedAuth = useAuthSession();
      capturedClient = useOutpostApiClient();
      return <Text testID="auth-status">{capturedAuth.state.status}</Text>;
    }

    await render(
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <RootProviders authSession={authSession} apiClient={apiClient}>
          <AuthProbe />
        </RootProviders>
      </SafeAreaProvider>,
    );

    expect(screen.getByTestId('auth-status').props.children).toBe('signed_in');
    expect(capturedAuth).toBe(authSession);
    expect(capturedClient).toBe(apiClient);
  });

  it('orders terminal-wipe stages credentials-first and runs every participant even if one throws', async () => {
    const events: string[] = [];
    const onTerminalWipe = jest.fn(async (event: TerminalWipeEvent) => {
      events.push(`root:${event.reason}`);
    });

    let triggerWipeRef: ((event: TerminalWipeEvent) => Promise<void>) | null = null;

    function WipeProbe() {
      const wipe = useTerminalWipe();
      triggerWipeRef = wipe.triggerWipe;

      useEffect(() => {
        // Deliberately register cache and storage BEFORE credentials to prove stage ordering.
        const unregCache = wipe.registerParticipant(
          'cache',
          async (event) => {
            events.push(`cache:${event.reason}`);
          },
          { stage: 'cache' },
        );
        const unregStorage = wipe.registerParticipant(
          'storage',
          async (event) => {
            events.push(`storage:${event.reason}`);
            throw new Error('cache dir missing');
          },
          { stage: 'storage' },
        );
        const unregCreds = wipe.registerParticipant(
          'credentials',
          async (event) => {
            events.push(`credentials:${event.reason}`);
          },
          { stage: 'credentials' },
        );
        return () => {
          unregCache();
          unregStorage();
          unregCreds();
        };
      }, [wipe]);

      return <View testID="wipe-probe" />;
    }

    await render(
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <RootProviders onTerminalWipe={onTerminalWipe}>
          <WipeProbe />
        </RootProviders>
      </SafeAreaProvider>,
    );

    await expect(
      triggerWipeRef!({
        reason: 'auth_revoked',
        instanceUrl: 'https://outpost.example.test',
        familyId: 'oaf_123',
      }),
    ).rejects.toThrow(/cache dir missing/);

    expect(events).toEqual([
      'credentials:auth_revoked',
      'storage:auth_revoked',
      'cache:auth_revoked',
      'root:auth_revoked',
    ]);
    expect(onTerminalWipe).toHaveBeenCalledTimes(1);
  });

  it('coalesces concurrent terminal-wipe triggers into one pass while recording all observed reasons', async () => {
    let markStarted!: () => void;
    const wipeStarted = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let releaseWipe!: () => void;
    const wipeRelease = new Promise<void>((resolve) => {
      releaseWipe = resolve;
    });

    const observedAtRoot: TerminalWipeEvent[] = [];
    const onTerminalWipe = jest.fn(async (event: TerminalWipeEvent) => {
      observedAtRoot.push(event);
    });

    let triggerWipeRef: ((event: TerminalWipeEvent) => Promise<void>) | null = null;
    function CoalesceProbe() {
      const wipe = useTerminalWipe();
      triggerWipeRef = wipe.triggerWipe;

      useEffect(() => {
        return wipe.registerParticipant(
          'credentials',
          async () => {
            markStarted();
            await wipeRelease;
          },
          { stage: 'credentials' },
        );
      }, [wipe]);

      return null;
    }

    await render(
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <RootProviders onTerminalWipe={onTerminalWipe}>
          <CoalesceProbe />
        </RootProviders>
      </SafeAreaProvider>,
    );

    const p1 = triggerWipeRef!({ reason: 'refresh_rejected' });
    await wipeStarted;
    const p2 = triggerWipeRef!({ reason: 'auth_revoked' });
    releaseWipe();
    await Promise.all([p1, p2]);

    expect(onTerminalWipe).toHaveBeenCalledTimes(1);
    expect(observedAtRoot[0]?.reason).toBe('refresh_rejected');
    expect(observedAtRoot[0]?.coalescedReasons).toEqual(['refresh_rejected', 'auth_revoked']);
  });

  it('bridges foreground lifecycle and reachability into TanStack Query focusManager and onlineManager', async () => {
    const fake = createFakeForegroundSource('foreground');
    const transitions: string[] = [];

    function LifecycleProbe() {
      const lifecycle = useForegroundLifecycle();
      useForegroundEffect({
        onForeground: () => transitions.push('foreground'),
        onBackground: () => transitions.push('background'),
      });
      return <Text testID="lifecycle-state">{lifecycle.state}</Text>;
    }

    const view = await render(
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <RootProviders
          foregroundLifecycleSource={fake.source}
          reachability={{ status: 'offline', lastReachableAt: null, reason: 'instance_unreachable' }}
        >
          <LifecycleProbe />
        </RootProviders>
      </SafeAreaProvider>,
    );

    expect(screen.getByTestId('lifecycle-state').props.children).toBe('foreground');
    expect(focusManager.isFocused()).toBe(true);
    expect(onlineManager.isOnline()).toBe(false);
    expect(fake.listenerCount()).toBe(1);

    await act(async () => {
      fake.emit('background');
      // Duplicate background emission must not trigger duplicate onBackground callbacks.
      fake.emit('background');
    });
    expect(screen.getByTestId('lifecycle-state').props.children).toBe('background');
    expect(focusManager.isFocused()).toBe(false);
    expect(transitions).toEqual(['background']);

    await act(async () => {
      fake.emit('foreground');
    });
    expect(screen.getByTestId('lifecycle-state').props.children).toBe('foreground');
    expect(focusManager.isFocused()).toBe(true);
    expect(transitions).toEqual(['background', 'foreground']);

    await view.rerender(
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <RootProviders
          foregroundLifecycleSource={fake.source}
          reachability={{ status: 'online', lastReachableAt: '2026-12-18T22:00:00Z', reason: null }}
        >
          <LifecycleProbe />
        </RootProviders>
      </SafeAreaProvider>,
    );
    expect(onlineManager.isOnline()).toBe(true);

    await view.unmount();
    expect(fake.listenerCount()).toBe(0);
  });

  it('renders the shell offline-indicator slot inside AppShell only when populated', async () => {
    const offlineState: InstanceReachabilityState = {
      status: 'offline',
      lastReachableAt: '2026-12-18T22:00:00Z',
      reason: 'instance_unreachable',
    };

    const renderOffline = (state: InstanceReachabilityState) =>
      state.status === 'offline' ? (
        <Text testID="custom-offline-banner">{`Cannot reach Instance (${state.reason})`}</Text>
      ) : null;

    const first = await render(
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <RootProviders reachability={offlineState} renderOfflineIndicator={renderOffline}>
          <AppShell activeRoute="email" onNavigate={jest.fn()}>
            <Text testID="body">Inbox</Text>
          </AppShell>
        </RootProviders>
      </SafeAreaProvider>,
    );

    expect(screen.getByTestId('shell-offline-indicator-slot')).toBeTruthy();
    expect(screen.getByTestId('custom-offline-banner').props.children).toBe(
      'Cannot reach Instance (instance_unreachable)',
    );

    await first.unmount();

    await render(
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <RootProviders
          reachability={{ status: 'online', lastReachableAt: '2026-12-18T22:01:00Z', reason: null }}
          renderOfflineIndicator={renderOffline}
        >
          <AppShell activeRoute="email" onNavigate={jest.fn()}>
            <Text testID="body">Inbox</Text>
          </AppShell>
        </RootProviders>
      </SafeAreaProvider>,
    );

    expect(screen.queryByTestId('shell-offline-indicator-slot')).toBeNull();
  });
});

function makeAuthRecord(overrides: Partial<AuthCredentialRecord> = {}): AuthCredentialRecord {
  return {
    instanceUrl: 'https://outpost.example.test',
    clientId: 'outpost-mobile',
    familyId: 'oaf_root_1',
    refreshToken: 'ref_root_1',
    accessToken: 'acc_root_1',
    accessExpiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
    pendingAttemptId: null,
    ...overrides,
  };
}

describe('Live RootProviders wiring & AuthGate (#1047)', () => {
  it('gates routes by auth state: signed_out, unreadable_credentials, app_too_old, and signed_in', async () => {
    const signedOutAuth: AuthSessionProvider = {
      state: { status: 'signed_out', reason: 'initial' },
      getAccessToken: () => null,
      refreshSession: async () => ({ status: 'transient_error', error: new Error('none') }),
      signOut: async () => undefined,
    };

    const view = await render(
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <RootProviders authSession={signedOutAuth}>
          <AuthGate>
            <Text testID="signed-in-app-shell">Main Shell</Text>
          </AuthGate>
        </RootProviders>
      </SafeAreaProvider>,
    );

    expect(screen.getByTestId('auth-address-screen')).toBeTruthy();
    expect(screen.queryByTestId('signed-in-app-shell')).toBeNull();

    // Unreadable credentials shows recovery screen first, then SignInFlowScreen after tap.
    const unreadableAuth: AuthSessionProvider = {
      ...signedOutAuth,
      state: { status: 'signed_out', reason: 'unreadable_credentials' },
    };
    await view.rerender(
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <RootProviders authSession={unreadableAuth}>
          <AuthGate>
            <Text testID="signed-in-app-shell">Main Shell</Text>
          </AuthGate>
        </RootProviders>
      </SafeAreaProvider>,
    );

    expect(screen.getByTestId('auth-unreadable-credentials-screen')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('auth-sign-in-again-button'));
    expect(screen.getByTestId('auth-address-screen')).toBeTruthy();

    // app_too_old renders CompatibilityBlockScreen (AppTooOldScreen), never wiping.
    const appTooOldAuth: AuthSessionProvider = {
      ...signedOutAuth,
      state: {
        status: 'app_too_old',
        instanceUrl: 'https://outpost.example.test',
        minMobileProtocolRevision: 2,
        serverVersion: '1.5.0',
      },
    };
    await view.rerender(
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <RootProviders authSession={appTooOldAuth}>
          <AuthGate>
            <Text testID="signed-in-app-shell">Main Shell</Text>
          </AuthGate>
        </RootProviders>
      </SafeAreaProvider>,
    );

    expect(screen.getByTestId('auth-app-too-old-screen')).toBeTruthy();
    expect(screen.queryByTestId('signed-in-app-shell')).toBeNull();

    // signed_in mounts the main six-App shell + SignedInCompatibilityBanner.
    const signedInAuth: AuthSessionProvider = {
      ...signedOutAuth,
      state: {
        status: 'signed_in',
        instanceUrl: 'https://outpost.example.test',
        familyId: 'oaf_root_1',
        userId: 'usr_admin',
        isAdmin: true,
        protocolStatus: 'warn_server_update_soon',
        capabilities: ['mobile_pairing'],
      },
    };
    await view.rerender(
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <RootProviders authSession={signedInAuth}>
          <AuthGate>
            <SignedInCompatibilityBanner />
            <Text testID="signed-in-app-shell">Main Shell</Text>
          </AuthGate>
        </RootProviders>
      </SafeAreaProvider>,
    );

    expect(screen.getByTestId('signed-in-app-shell')).toBeTruthy();
    expect(screen.getByTestId('auth-compatibility-banner-server_update_soon')).toBeTruthy();
  });

  it('hydrates pre-first-paint appearance, opens cached SQLite storage before network, wires sync/queue/banner/offline indicator, and finishes incomplete startup wipe', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-root-live-'));
    const roots = {
      persistentBaseDir: path.join(tempDir, 'persistent'),
      cacheBaseDir: path.join(tempDir, 'caches'),
      handoffBaseDir: path.join(tempDir, 'handoff'),
    };
    const driver = createNodeSqliteDriver();
    const filesystem = createNodeStorageFilesystem();
    const textFileStore = createNodeTextFileStore();
    const queryClient = new QueryClient();

    try {
      // Seed pre-first-paint appearance, session metadata, and cached query snapshot on disk.
      const appearanceStore = createPreFirstPaintAppearanceStore(roots, textFileStore);
      const sessionMetaStore = createSessionMetadataStore(roots, textFileStore);
      await appearanceStore.write({
        paletteId: 'tokyo-night',
        mode: 'dark',
        desktopSurface: 'inset',
      });
      await sessionMetaStore.write({
        instanceUrl: 'https://outpost.example.test',
        familyId: 'oaf_root_1',
        userId: 'usr_1',
        email: 'maya@example.test',
        displayName: 'Maya Lin',
        isAdmin: true,
      });

      const seedStorage = await openMobileStorage({
        roots,
        scope: { instanceUrl: 'https://outpost.example.test', userId: 'usr_1' },
        driver,
        filesystem,
      });
      await seedStorage.cache.saveQuerySnapshot({
        queryHash: '["tasks","list","today","UTC"]',
        queryKey: ['tasks', 'list', 'today', 'UTC'],
        data: [{ id: 'tsk_cached', title: 'Instant offline snapshot' }],
        dataUpdatedAt: Date.now(),
        etag: null,
        latestSeq: null,
        persistedAt: new Date().toISOString(),
      });
      await seedStorage.close();

      const bridge = createMemoryAuthStoreBridge({
        initialRecord: makeAuthRecord(),
        initialInstallMarker: true,
      });
      const fakeLifecycle = createFakeForegroundSource('background');

      // Simulate offline / unreachable network so we prove cached hydration + offline banner work without network.
      const offlineFetch = jest.fn(async () => {
        throw new TypeError('Network request failed');
      }) as unknown as typeof fetch;

      function LiveProbe() {
        const { paletteId, mode } = useTheme();
        const { desktopSurface } = useDesktopSurfaceSync();
        const authStore = useOptionalAuthStore();
        const mobileRuntime = useOptionalMobileRuntime();
        const qc = useQueryClient();
        const cachedData = qc.getQueryData<readonly { title: string }[]>([
          'tasks',
          'list',
          'today',
          'UTC',
        ]);

        return (
          <View>
            <Text testID="live-theme">{`${paletteId}|${mode}|${desktopSurface}`}</Text>
            <Text testID="live-store">{authStore ? 'present' : 'missing'}</Text>
            <Text testID="live-storage">{mobileRuntime?.storage ? 'open' : 'closed'}</Text>
            <Text testID="live-sync">{mobileRuntime?.syncEngine ? 'wired' : 'missing'}</Text>
            <Text testID="live-queue">{mobileRuntime?.queueEngine ? 'wired' : 'missing'}</Text>
            <Text testID="live-cached-title">{cachedData?.[0]?.title ?? 'empty'}</Text>
          </View>
        );
      }

      const view = await render(
        <SafeAreaProvider initialMetrics={initialMetrics}>
          <RootProviders
            queryClient={queryClient}
            foregroundLifecycleSource={fakeLifecycle.source}
            liveRuntime={{
              authBridge: bridge,
              storageRoots: roots,
              sqliteDriver: driver,
              filesystem,
              textFileStore,
              fetchImpl: offlineFetch,
              enableNetworkListener: false,
            }}
          >
            <AuthGate>
              <LiveProbe />
            </AuthGate>
          </RootProviders>
        </SafeAreaProvider>,
      );

      await waitFor(
        () => {
          expect(screen.getByTestId('live-storage').props.children).toBe('open');
          expect(screen.getByTestId('live-cached-title').props.children).toBe(
            'Instant offline snapshot',
          );
        },
        { timeout: 5000 },
      );

      expect(screen.getByTestId('live-theme').props.children).toBe('tokyo-night|dark|inset');
      expect(screen.getByTestId('live-store').props.children).toBe('present');
      expect(screen.getByTestId('live-sync').props.children).toBe('wired');
      expect(screen.getByTestId('live-queue').props.children).toBe('wired');

      await view.unmount();

      // Now place an incomplete durable wipe-in-progress marker on disk and reboot RootProviders:
      // it MUST finish wiping everything and render SignInFlowScreen, never mounting signed-in UI.
      const markerStore = createFileWipeInProgressMarkerStore(roots, textFileStore);
      await markerStore.write({
        reason: 'auth_revoked',
        instanceUrl: 'https://outpost.example.test',
        familyId: 'oaf_root_1',
      });

      const queryClient2 = new QueryClient();
      const view2 = await render(
        <SafeAreaProvider initialMetrics={initialMetrics}>
          <RootProviders
            queryClient={queryClient2}
            foregroundLifecycleSource={fakeLifecycle.source}
            liveRuntime={{
              authBridge: bridge,
              storageRoots: roots,
              sqliteDriver: driver,
              filesystem,
              textFileStore,
              fetchImpl: offlineFetch,
              enableNetworkListener: false,
            }}
          >
            <AuthGate>
              <Text testID="should-not-mount">Signed In UI</Text>
            </AuthGate>
          </RootProviders>
        </SafeAreaProvider>,
      );

      await waitFor(
        () => {
          expect(screen.getByTestId('auth-address-screen')).toBeTruthy();
        },
        { timeout: 5000 },
      );

      expect(screen.queryByTestId('should-not-mount')).toBeNull();
      expect(await markerStore.read()).toBeNull();
      expect(await bridge.readCredentials()).toEqual({ status: 'empty' });
      expect(await bridge.getSignInMarker()).toEqual({ signedIn: false });
      expect(await appearanceStore.read()).toBeNull();
      expect(await sessionMetaStore.read()).toBeNull();

      await view2.unmount();
      queryClient2.clear();
    } finally {
      queryClient.clear();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('wipes orphaned local data when cold boot sees empty Keychain (H1) while preserving data and showing unlock screen on temporarily_unavailable (L2)', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-root-h1-l2-'));
    const roots = {
      persistentBaseDir: path.join(tempDir, 'persistent'),
      cacheBaseDir: path.join(tempDir, 'caches'),
      handoffBaseDir: path.join(tempDir, 'handoff'),
    };
    const driver = createNodeSqliteDriver();
    const filesystem = createNodeStorageFilesystem();
    const textFileStore = createNodeTextFileStore();
    const queryClient = new QueryClient();

    try {
      const appearanceStore = createPreFirstPaintAppearanceStore(roots, textFileStore);
      const sessionMetaStore = createSessionMetadataStore(roots, textFileStore);
      await appearanceStore.write({ paletteId: 'nordic', mode: 'dark' });
      await sessionMetaStore.write({
        instanceUrl: 'https://outpost.example.test',
        familyId: 'oaf_orphan',
        userId: 'usr_orphan',
        email: 'orphan@example.test',
        displayName: 'Orphan User',
      });
      const seeded = await openMobileStorage({
        roots,
        scope: { instanceUrl: 'https://outpost.example.test', userId: 'usr_orphan' },
        driver,
        filesystem,
      });
      await seeded.close();

      // 1. L2: Locked device before first unlock (temporarily_unavailable) must NOT wipe
      //    and must show the unlock screen instead of SignInFlowScreen, then recover on foreground.
      const lockedBridge = createMemoryAuthStoreBridge({
        initialRecord: makeAuthRecord({ familyId: 'oaf_orphan' }),
        initialInstallMarker: true,
        initialTemporarilyUnavailableError: { message: 'Locked before first unlock' },
      });
      const fakeLifecycle = createFakeForegroundSource('background');
      const offlineFetch = jest.fn(async () => {
        throw new TypeError('Offline');
      }) as unknown as typeof fetch;

      const viewLocked = await render(
        <SafeAreaProvider initialMetrics={initialMetrics}>
          <RootProviders
            queryClient={queryClient}
            foregroundLifecycleSource={fakeLifecycle.source}
            liveRuntime={{
              authBridge: lockedBridge,
              storageRoots: roots,
              sqliteDriver: driver,
              filesystem,
              textFileStore,
              fetchImpl: offlineFetch,
              enableNetworkListener: false,
            }}
          >
            <AuthGate>
              <Text testID="unlocked-shell">Unlocked Shell</Text>
            </AuthGate>
          </RootProviders>
        </SafeAreaProvider>,
      );

      await waitFor(
        () => {
          expect(screen.getByTestId('auth-temporarily-unavailable-screen')).toBeTruthy();
        },
        { timeout: 5000 },
      );
      expect(screen.queryByTestId('auth-address-screen')).toBeNull();
      expect(await sessionMetaStore.read()).not.toBeNull();

      // Unlock device and return to foreground -> recovers automatically into signed-in shell!
      lockedBridge.clearTemporarilyUnavailable();
      await act(async () => {
        fakeLifecycle.emit('foreground');
      });
      await waitFor(
        () => {
          expect(screen.getByTestId('unlocked-shell')).toBeTruthy();
        },
        { timeout: 5000 },
      );
      await viewLocked.unmount();

      // 2. H1: Empty Keychain (e.g. helper process cleared credentials on invalid_grant)
      //    MUST wipe all orphaned databases, session metadata, and appearance copy on boot.
      const emptyBridge = createMemoryAuthStoreBridge({
        initialRecord: null,
        initialInstallMarker: true,
      });
      const queryClient2 = new QueryClient();
      const viewEmpty = await render(
        <SafeAreaProvider initialMetrics={initialMetrics}>
          <RootProviders
            queryClient={queryClient2}
            foregroundLifecycleSource={fakeLifecycle.source}
            liveRuntime={{
              authBridge: emptyBridge,
              storageRoots: roots,
              sqliteDriver: driver,
              filesystem,
              textFileStore,
              fetchImpl: offlineFetch,
              enableNetworkListener: false,
            }}
          >
            <AuthGate>
              <Text testID="should-not-mount-h1">Signed In</Text>
            </AuthGate>
          </RootProviders>
        </SafeAreaProvider>,
      );

      await waitFor(
        () => {
          expect(screen.getByTestId('auth-address-screen')).toBeTruthy();
        },
        { timeout: 5000 },
      );
      expect(await filesystem.exists(seeded.layout.cacheDbPath)).toBe(false);
      expect(await filesystem.exists(seeded.layout.durableDbPath)).toBe(false);
      expect(await sessionMetaStore.read()).toBeNull();
      expect(await appearanceStore.read()).toBeNull();

      await viewEmpty.unmount();
      queryClient2.clear();
    } finally {
      queryClient.clear();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('retries failed /api/v1/me to start storage/sync/queue (M1) and syncs server Appearance automatically on sign-in (M3)', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-root-m1-m3-'));
    const roots = {
      persistentBaseDir: path.join(tempDir, 'persistent'),
      cacheBaseDir: path.join(tempDir, 'caches'),
      handoffBaseDir: path.join(tempDir, 'handoff'),
    };
    const driver = createNodeSqliteDriver();
    const filesystem = createNodeStorageFilesystem();
    const textFileStore = createNodeTextFileStore();
    const queryClient = new QueryClient();

    try {
      const bridge = createMemoryAuthStoreBridge({
        initialRecord: makeAuthRecord(),
        initialInstallMarker: true,
      });
      const fakeLifecycle = createFakeForegroundSource('background');
      const appearanceStore = createPreFirstPaintAppearanceStore(roots, textFileStore);

      let meCalls = 0;
      const mockFetch = jest.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith('/api/v1/me')) {
          meCalls += 1;
          if (meCalls === 1) {
            return new Response(JSON.stringify({ title: 'Temporary 503' }), {
              status: 503,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          return new Response(
            JSON.stringify({
              id: 'usr_recovered',
              email: 'maya@example.test',
              username: 'maya',
              display_name: 'Maya Lin',
              is_admin: true,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.endsWith('/api/v1/meta')) {
          return new Response(
            JSON.stringify({
              mobile_protocol_revision: 1,
              min_mobile_protocol_revision: 1,
              warn_mobile_protocol_revision: 1,
              server_version: '1.1.0',
              capabilities: ['mobile_pairing'],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.endsWith('/api/v1/me/capabilities')) {
          return new Response(JSON.stringify({ capabilities: ['mobile_pairing'] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.endsWith('/api/v1/me/preferences')) {
          return new Response(
            JSON.stringify({
              theme: 'evergreen',
              mode: 'dark',
              surface: 'hybrid',
              etag: '"pref-m3"',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json', ETag: '"pref-m3"' } },
          );
        }
        return new Response(null, { status: 404 });
      }) as unknown as typeof fetch;

      function M1M3Probe() {
        const { paletteId, mode } = useTheme();
        const { desktopSurface } = useDesktopSurfaceSync();
        const mobileRuntime = useOptionalMobileRuntime();
        return (
          <View>
            <Text testID="m1-storage">{mobileRuntime?.storage ? 'open' : 'closed'}</Text>
            <Text testID="m3-theme">{`${paletteId}|${mode}|${desktopSurface}`}</Text>
          </View>
        );
      }

      const view = await render(
        <SafeAreaProvider initialMetrics={initialMetrics}>
          <RootProviders
            queryClient={queryClient}
            foregroundLifecycleSource={fakeLifecycle.source}
            liveRuntime={{
              authBridge: bridge,
              storageRoots: roots,
              sqliteDriver: driver,
              filesystem,
              textFileStore,
              fetchImpl: mockFetch,
              enableNetworkListener: false,
              profileRetryInitialDelayMs: 10,
            }}
          >
            <AuthGate>
              <M1M3Probe />
            </AuthGate>
          </RootProviders>
        </SafeAreaProvider>,
      );

      // Even though first /api/v1/me returned 503, retry recovers userId -> opens MobileStorage
      // AND automatically applies server Appearance + seeds pre-first-paint cache!
      await waitFor(
        () => {
          expect(screen.getByTestId('m1-storage').props.children).toBe('open');
          expect(screen.getByTestId('m3-theme').props.children).toBe('evergreen|dark|hybrid');
        },
        { timeout: 5000 },
      );
      expect(meCalls).toBeGreaterThanOrEqual(2);
      expect(await appearanceStore.read()).toEqual({
        paletteId: 'evergreen',
        mode: 'dark',
        desktopSurface: 'hybrid',
        etag: '"pref-m3"',
      });

      await view.unmount();
    } finally {
      queryClient.clear();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('never hangs on splash if startup wipe or boot fails (H2 & H3) and forces signed_out', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-root-h2-h3-'));
    const roots = {
      persistentBaseDir: path.join(tempDir, 'persistent'),
      cacheBaseDir: path.join(tempDir, 'caches'),
      handoffBaseDir: path.join(tempDir, 'handoff'),
    };
    const textFileStore = createNodeTextFileStore();
    const markerStore = createFileWipeInProgressMarkerStore(roots, textFileStore);
    const queryClient = new QueryClient();

    try {
      await markerStore.write({ reason: 'user_sign_out' });
      const bridge = createMemoryAuthStoreBridge({
        initialRecord: makeAuthRecord(),
        initialInstallMarker: true,
      });
      // Inject a filesystem whose remove() always throws so startup wipe fails.
      const failingFs = {
        ...createNodeStorageFilesystem(),
        remove: jest.fn(async () => {
          throw new Error('EIO disk full');
        }),
      };

      let onReadyCalled = false;
      const view = await render(
        <SafeAreaProvider initialMetrics={initialMetrics}>
          <RootProviders
            queryClient={queryClient}
            foregroundLifecycleSource={createFakeForegroundSource('background').source}
            liveRuntime={{
              authBridge: bridge,
              storageRoots: roots,
              sqliteDriver: createNodeSqliteDriver(),
              filesystem: failingFs,
              textFileStore,
              enableNetworkListener: false,
              onReady: () => {
                onReadyCalled = true;
              },
            }}
          >
            <AuthGate>
              <Text testID="h2-should-not-mount">Signed In</Text>
            </AuthGate>
          </RootProviders>
        </SafeAreaProvider>,
      );

      await waitFor(
        () => {
          expect(onReadyCalled).toBe(true);
          expect(screen.getByTestId('auth-address-screen')).toBeTruthy();
        },
        { timeout: 5000 },
      );
      expect(screen.queryByTestId('h2-should-not-mount')).toBeNull();

      await view.unmount();
    } finally {
      queryClient.clear();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('updates Appearance live on SSE item.changed for preferences without background/foreground resume and guards against self-patch re-entrancy (L1)', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-root-l1-'));
    const roots = {
      persistentBaseDir: path.join(tempDir, 'persistent'),
      cacheBaseDir: path.join(tempDir, 'caches'),
      handoffBaseDir: path.join(tempDir, 'handoff'),
    };
    const driver = createNodeSqliteDriver();
    const filesystem = createNodeStorageFilesystem();
    const textFileStore = createNodeTextFileStore();
    const queryClient = new QueryClient();

    try {
      const bridge = createMemoryAuthStoreBridge({
        initialRecord: makeAuthRecord(),
        initialInstallMarker: true,
      });
      const fakeLifecycle = createFakeForegroundSource('foreground');
      const appearanceStore = createPreFirstPaintAppearanceStore(roots, textFileStore);

      let serverPrefs = {
        theme: 'graphite',
        mode: 'light',
        surface: 'inset',
        etag: '"pref-seq-1"',
      };
      let serverSeq = 1;
      let preferenceGetCalls = 0;

      const encoder = new TextEncoder();
      const sseHandle: { controller: ReadableStreamDefaultController<Uint8Array> | null } = {
        controller: null,
      };
      let resolveSseConnected!: () => void;
      const sseConnectedPromise = new Promise<void>((resolve) => {
        resolveSseConnected = resolve;
      });

      const emitSseEvent = (eventName: string, data: Record<string, unknown>, id?: string) => {
        const lines: string[] = [];
        if (id) {
          lines.push(`id: ${id}`);
        }
        lines.push(`event: ${eventName}`);
        lines.push(`data: ${JSON.stringify(data)}`);
        sseHandle.controller?.enqueue(encoder.encode(`${lines.join('\n')}\n\n`));
      };

      const mockFetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const method =
          init?.method ?? (input instanceof Request ? input.method : 'GET');

        if (url.endsWith('/api/v1/me')) {
          return new Response(
            JSON.stringify({
              id: 'usr_l1',
              email: 'maya@example.test',
              username: 'maya',
              display_name: 'Maya Lin',
              is_admin: false,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.endsWith('/api/v1/meta')) {
          return new Response(
            JSON.stringify({
              mobile_protocol_revision: 1,
              min_mobile_protocol_revision: 1,
              warn_mobile_protocol_revision: 1,
              server_version: '1.1.0',
              capabilities: ['mobile_pairing'],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.endsWith('/api/v1/me/capabilities')) {
          return new Response(JSON.stringify({ capabilities: ['mobile_pairing'] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.includes('/api/v1/sync/changes')) {
          return new Response(
            JSON.stringify({ items: [], latest_seq: serverSeq, has_more: false }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('/api/v1/events')) {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              sseHandle.controller = controller;
              resolveSseConnected();
            },
          });
          return new Response(stream, {
            status: 200,
            headers: {
              'Content-Type': 'text/event-stream',
              'X-Outpost-Latest-Seq': String(serverSeq),
            },
          });
        }
        if (url.endsWith('/api/v1/me/preferences') && method === 'GET') {
          preferenceGetCalls += 1;
          return new Response(JSON.stringify(serverPrefs), {
            status: 200,
            headers: {
              'Content-Type': 'application/json',
              ETag: serverPrefs.etag,
              'X-Outpost-Latest-Seq': String(serverSeq),
            },
          });
        }
        if (url.endsWith('/api/v1/me/preferences') && method === 'PATCH') {
          const rawBody =
            typeof init?.body === 'string'
              ? init.body
              : input instanceof Request
                ? await input.clone().text()
                : '{}';
          const patch = JSON.parse(rawBody) as Partial<typeof serverPrefs>;
          serverSeq += 1;
          serverPrefs = {
            ...serverPrefs,
            ...(patch.theme ? { theme: patch.theme } : {}),
            ...(patch.mode ? { mode: patch.mode } : {}),
            ...(patch.surface ? { surface: patch.surface } : {}),
            etag: `"pref-seq-${serverSeq}"`,
          };
          return new Response(JSON.stringify(serverPrefs), {
            status: 200,
            headers: {
              'Content-Type': 'application/json',
              ETag: serverPrefs.etag,
              'X-Outpost-Latest-Seq': String(serverSeq),
            },
          });
        }
        return new Response(null, { status: 404 });
      }) as unknown as typeof fetch;

      let capturedApiClient: ReturnType<typeof useOutpostApiClient> = null;
      let capturedSyncEngine: NonNullable<ReturnType<typeof useOptionalMobileRuntime>>['syncEngine'] =
        null;

      function L1Probe() {
        const { paletteId, mode } = useTheme();
        const { desktopSurface } = useDesktopSurfaceSync();
        capturedApiClient = useOutpostApiClient();
        capturedSyncEngine = useOptionalMobileRuntime()?.syncEngine ?? null;
        return <Text testID="l1-theme">{`${paletteId}|${mode}|${desktopSurface}`}</Text>;
      }

      const view = await render(
        <SafeAreaProvider initialMetrics={initialMetrics}>
          <RootProviders
            queryClient={queryClient}
            foregroundLifecycleSource={fakeLifecycle.source}
            liveRuntime={{
              authBridge: bridge,
              storageRoots: roots,
              sqliteDriver: driver,
              filesystem,
              textFileStore,
              fetchImpl: mockFetch,
              enableNetworkListener: false,
            }}
          >
            <AuthGate>
              <L1Probe />
            </AuthGate>
          </RootProviders>
        </SafeAreaProvider>,
      );

      await sseConnectedPromise;
      await waitFor(
        () => {
          expect(screen.getByTestId('l1-theme').props.children).toBe('graphite|light|inset');
          expect(capturedSyncEngine?.getSnapshot().sseState).toBe('connected');
        },
        { timeout: 5000 },
      );

      // 1. Web saves a new Appearance preference -> server emits SSE item.changed.
      //    Open phone updates live without background/foreground resume!
      serverSeq = 2;
      serverPrefs = {
        theme: 'tokyo-night',
        mode: 'dark',
        surface: 'hybrid',
        etag: '"pref-seq-2"',
      };
      await act(async () => {
        emitSseEvent(
          'item.changed',
          {
            seq: 2,
            pillar: 'settings',
            resource_type: 'preferences',
            resource_id: 'usr_l1',
            op: 'upsert',
            etag: serverPrefs.etag,
          },
          '2',
        );
      });

      await waitFor(
        () => {
          expect(screen.getByTestId('l1-theme').props.children).toBe('tokyo-night|dark|hybrid');
        },
        { timeout: 5000 },
      );
      expect(await appearanceStore.read()).toEqual({
        paletteId: 'tokyo-night',
        mode: 'dark',
        desktopSurface: 'hybrid',
        etag: '"pref-seq-2"',
      });

      // 2. Mobile itself patches preferences (seq 3) and then receives its own SSE echo.
      //    Re-entrancy guard MUST skip a redundant GET /api/v1/me/preferences!
      const getsBeforeMobilePatch = preferenceGetCalls;
      expect(capturedApiClient).not.toBeNull();
      const patched = await patchAppearancePreferences(capturedApiClient!, {
        patch: { paletteId: 'evergreen', mode: 'light' },
        ifMatch: '"pref-seq-2"',
        queryClient,
        appearanceCacheStore: appearanceStore,
      });
      expect(patched.status).toBe('ok');

      await act(async () => {
        emitSseEvent(
          'item.changed',
          {
            seq: 3,
            pillar: 'settings',
            resource_type: 'preferences',
            resource_id: 'usr_l1',
            op: 'upsert',
            etag: '"pref-seq-3"',
          },
          '3',
        );
      });

      await waitFor(
        () => {
          expect(capturedSyncEngine?.getSnapshot().cursor).toBe('3');
        },
        { timeout: 5000 },
      );
      expect(preferenceGetCalls).toBe(getsBeforeMobilePatch);

      sseHandle.controller?.close();
      await view.unmount();
    } finally {
      queryClient.clear();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('pre-registers dev.diagnostics.test_ping in dev live runtime so persisted offline probes drain cleanly after cold restart', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-root-diag-queue-'));
    const queryClient = new QueryClient();
    try {
      const roots = {
        persistentBaseDir: path.join(tempDir, 'docs'),
        cacheBaseDir: path.join(tempDir, 'caches'),
        handoffBaseDir: null,
      };
      const filesystem = createNodeStorageFilesystem();
      const textFileStore = createNodeTextFileStore();
      const driver = createNodeSqliteDriver();

      const sessionMetaStore = createSessionMetadataStore(roots, textFileStore);
      await sessionMetaStore.write({
        instanceUrl: 'https://outpost.example.test',
        familyId: 'oaf_root_1',
        userId: 'usr_diag_1',
        displayName: 'Tumbleweed',
        email: 'maya@linhome.example',
        isAdmin: false,
      });

      // Seed a persisted dev diagnostics pending change from before an offline swipe-kill.
      const seedStorage = await openMobileStorage({
        roots,
        scope: { instanceUrl: 'https://outpost.example.test', userId: 'usr_diag_1' },
        driver,
        filesystem,
      });
      await seedStorage.durable.enqueuePendingChange({
        id: 'chg_cold_1',
        itemKey: 'dev:diagnostics_ping',
        entityType: 'dev_diagnostics',
        entityId: 'ping',
        action: DEV_DIAGNOSTICS_TEST_ACTION,
        payload: { note: 'Cold restart probe' },
        idempotencyKey: '11111111-2222-4333-8444-555555555555',
        displayLabel: 'Dev sync test change',
      });
      await seedStorage.close();

      const bridge = createMemoryAuthStoreBridge({
        initialRecord: makeAuthRecord(),
        initialInstallMarker: true,
      });
      const fakeLifecycle = createFakeForegroundSource('background');

      let meRequestCount = 0;
      const onlineFetch = jest.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/api/v1/me')) {
          meRequestCount += 1;
          return new Response(
            JSON.stringify({
              id: 'usr_diag_1',
              display_name: 'Tumbleweed',
              email: 'maya@linhome.example',
              is_admin: false,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ status: 'ok' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as unknown as typeof fetch;

      let capturedRuntime: ReturnType<typeof useOptionalMobileRuntime> = null;
      function QueueProbe() {
        capturedRuntime = useOptionalMobileRuntime();
        return (
          <Text testID="diag-queue-ready">
            {capturedRuntime?.queueEngine ? 'ready' : 'loading'}
          </Text>
        );
      }

      const view = await render(
        <SafeAreaProvider initialMetrics={initialMetrics}>
          <RootProviders
            queryClient={queryClient}
            foregroundLifecycleSource={fakeLifecycle.source}
            liveRuntime={{
              authBridge: bridge,
              storageRoots: roots,
              sqliteDriver: driver,
              filesystem,
              textFileStore,
              fetchImpl: onlineFetch,
              enableNetworkListener: false,
            }}
          >
            <AuthGate>
              <QueueProbe />
            </AuthGate>
          </RootProviders>
        </SafeAreaProvider>,
      );

      await waitFor(
        () => {
          expect(screen.getByTestId('diag-queue-ready').props.children).toBe('ready');
          expect(capturedRuntime?.queueRegistry?.has(DEV_DIAGNOSTICS_TEST_ACTION)).toBe(true);
          expect(capturedRuntime?.queueEngine?.getSnapshot().counts.total).toBe(0);
          expect(capturedRuntime?.queueEngine?.getSnapshot().counts.failed).toBe(0);
        },
        { timeout: 5000 },
      );

      expect(meRequestCount).toBeGreaterThanOrEqual(1);
      await view.unmount();
    } finally {
      queryClient.clear();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('wires background mail-send task registration, contextual ~2h reminder on offline queue (zero prompts on launch/sign-in), and sign-out wipe cancellation (#1089)', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-root-bgmail-'));
    const roots = {
      persistentBaseDir: path.join(tempDir, 'persistent'),
      cacheBaseDir: path.join(tempDir, 'caches'),
      handoffBaseDir: path.join(tempDir, 'handoff'),
    };
    const driver = createNodeSqliteDriver();
    const filesystem = createNodeStorageFilesystem();
    const textFileStore = createNodeTextFileStore();
    const binaryFileStore = createNodeBinaryFileStore();
    const queryClient = new QueryClient();

    try {
      const sessionMetaStore = createSessionMetadataStore(roots, textFileStore);
      await sessionMetaStore.write({
        instanceUrl: 'https://outpost.example.test',
        familyId: 'oaf_bg_root',
        userId: 'usr_bg_1',
        email: 'maya@example.test',
        displayName: 'Maya Lin',
      });

      const bridge = createMemoryAuthStoreBridge({
        initialRecord: makeAuthRecord({ familyId: 'oaf_bg_root' }),
        initialInstallMarker: true,
      });
      const fakeLifecycle = createFakeForegroundSource('foreground');

      const offlineFetch = jest.fn(async () => {
        throw new TypeError('Network request failed');
      }) as unknown as typeof fetch;

      const definedTasks = new Map<string, () => Promise<number>>();
      const registeredTasks = new Set<string>();
      const backgroundTaskAdapter: BackgroundMailSendTaskAdapter = {
        defineTask(name, executor) {
          definedTasks.set(name, executor);
        },
        isTaskDefined(name) {
          return definedTasks.has(name);
        },
        async getStatusAsync() {
          return BACKGROUND_TASK_STATUS.Available;
        },
        async isTaskRegisteredAsync(name) {
          return registeredTasks.has(name);
        },
        async registerTaskAsync(name) {
          registeredTasks.add(name);
        },
        async unregisterTaskAsync(name) {
          registeredTasks.delete(name);
        },
      };

      const scheduledNotifications = new Map<string, { readonly body: string }>();
      let permissionRequests = 0;
      let cancelAllCalls = 0;
      const notificationsAdapter: WaitingReminderNotificationsAdapter = {
        async getPermissionsAsync() {
          return {
            granted: permissionRequests > 0,
            canAskAgain: true,
            status: permissionRequests > 0 ? 'granted' : 'undetermined',
          };
        },
        async requestPermissionsAsync() {
          permissionRequests += 1;
          return { granted: true, canAskAgain: true, status: 'granted' };
        },
        async scheduleNotificationAsync(request) {
          scheduledNotifications.set(request.identifier, { body: request.body });
          return request.identifier;
        },
        async cancelScheduledNotificationAsync(identifier) {
          scheduledNotifications.delete(identifier);
        },
        async cancelAllScheduledNotificationsAsync() {
          cancelAllCalls += 1;
          scheduledNotifications.clear();
        },
        async dismissAllNotificationsAsync() {
          return undefined;
        },
      };

      const captured: {
        runtime: ReturnType<typeof useOptionalMobileRuntime>;
        authSession: AuthSessionProvider | null;
      } = {
        runtime: null,
        authSession: null,
      };
      function BgMailProbe() {
        captured.runtime = useOptionalMobileRuntime();
        captured.authSession = useAuthSession();
        return (
          <Text testID="bg-mail-ready">
            {captured.runtime?.queueEngine && captured.runtime?.mailStagingStore
              ? 'ready'
              : 'loading'}
          </Text>
        );
      }

      const view = await render(
        <SafeAreaProvider initialMetrics={initialMetrics}>
          <RootProviders
            queryClient={queryClient}
            foregroundLifecycleSource={fakeLifecycle.source}
            liveRuntime={{
              authBridge: bridge,
              storageRoots: roots,
              sqliteDriver: driver,
              filesystem,
              textFileStore,
              binaryFileStore,
              fetchImpl: offlineFetch,
              enableNetworkListener: false,
              backgroundTaskAdapter,
              notificationsAdapter,
            }}
          >
            <AuthGate>
              <BgMailProbe />
            </AuthGate>
          </RootProviders>
        </SafeAreaProvider>,
      );

      await waitFor(
        () => {
          expect(screen.getByTestId('bg-mail-ready').props.children).toBe('ready');
          expect(registeredTasks.has(BACKGROUND_MAIL_SEND_TASK_NAME)).toBe(true);
        },
        { timeout: 5000 },
      );

      // Mail replay rules are registered and ZERO notification permissions were requested on launch/sign-in.
      expect(captured.runtime?.queueRegistry?.has(MAIL_PENDING_ACTIONS.DRAFT_SEND)).toBe(true);
      expect(permissionRequests).toBe(0);
      expect(scheduledNotifications.size).toBe(0);

      // Queue an email while offline -> contextual permission request + ~2h local notification scheduled.
      const chain = await enqueueOfflineDraftChain(
        captured.runtime!.queueEngine!,
        captured.runtime!.mailStagingStore!,
        {
          draft: {
            account_id: 'mac_1',
            to: [{ address: 'offline@example.test' }],
            subject: 'Offline message',
          },
          send: true,
        },
      );

      await waitFor(
        () => {
          expect(permissionRequests).toBe(1);
          expect(scheduledNotifications.has(buildWaitingMailReminderId(chain.sendRecord!.id))).toBe(
            true,
          );
        },
        { timeout: 5000 },
      );

      // Sign-out wipe cancels all pending notifications AND unregisters the background mail task.
      await act(async () => {
        await captured.authSession!.signOut();
      });

      expect(cancelAllCalls).toBeGreaterThanOrEqual(1);
      expect(scheduledNotifications.size).toBe(0);
      expect(registeredTasks.has(BACKGROUND_MAIL_SEND_TASK_NAME)).toBe(false);

      await view.unmount();
    } finally {
      queryClient.clear();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('raises default QueryClient gcTime above the 5-minute default so persisted offline Calendar/Workspace queries stay hydrated', async () => {
    let observedClient: QueryClient | null = null;

    function GcTimeProbe() {
      observedClient = useQueryClient();
      return <Text testID="gctime-probe">ready</Text>;
    }

    const view = await render(
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <RootProviders>
          <GcTimeProbe />
        </RootProviders>
      </SafeAreaProvider>,
    );

    expect(observedClient).not.toBeNull();
    const defaultGcTime = observedClient!.getDefaultOptions().queries?.gcTime;
    expect(defaultGcTime).toBe(OFFLINE_PERSISTED_QUERY_GC_TIME_MS);
    expect(typeof defaultGcTime).toBe('number');
    expect(defaultGcTime as number).toBeGreaterThanOrEqual(24 * 60 * 60 * 1000);

    await view.unmount();
  });

  it('wires push-manager, cold/warm tap-router, ForegroundPushBanner, OS badge sync, local-reminders seam, and full push sign-out wipe (#1182)', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-push-wire-'));
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    const fakeLifecycle = createFakeForegroundSource('foreground');
    const navigated: AppId[] = [];
    const openedTargets: WorkspaceLinkTarget[] = [];
    const unsubOpen = subscribeOverlayOpenInApp((target) => openedTargets.push(target));

    const localReminderRefreshes: LocalRemindersRefreshReason[] = [];
    let localRemindersCancelled = 0;
    let localRemindersDisposed = 0;
    const unregisterLocalReminders = registerLocalRemindersFactory(() => ({
      refresh: async (opts) => {
        localReminderRefreshes.push(opts?.reason ?? 'manual');
      },
      cancelAllLocalReminders: async () => {
        localRemindersCancelled += 1;
      },
      dispose: () => {
        localRemindersDisposed += 1;
      },
    }));

    try {
      const roots = {
        persistentBaseDir: path.join(tempDir, 'persistent'),
        cacheBaseDir: path.join(tempDir, 'cache'),
        handoffBaseDir: path.join(tempDir, 'handoff'),
      };
      const driver = createNodeSqliteDriver();
      const filesystem = createNodeStorageFilesystem();
      const textFileStore = createNodeTextFileStore();
      const binaryFileStore = createNodeBinaryFileStore();

      const sessionMetaStore = createSessionMetadataStore(roots, textFileStore);
      await sessionMetaStore.write({
        instanceUrl: 'https://outpost.example.test',
        familyId: 'oaf_push_1',
        userId: 'usr_push_1',
        email: 'maya@example.test',
        displayName: 'Maya Lin',
        isAdmin: false,
      });

      const record: AuthCredentialRecord = {
        instanceUrl: 'https://outpost.example.test',
        clientId: 'outpost-mobile',
        familyId: 'oaf_push_1',
        refreshToken: 'ref_push_1',
        accessToken: 'acc_push_1',
        accessExpiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
        pendingAttemptId: null,
      };
      const bridge = createMemoryAuthStoreBridge({
        initialRecord: record,
        initialInstallMarker: true,
      });

      const sweepSpy = jest.fn(() => ({
        status: 'ok' as const,
        checkedCount: 1,
        removedCount: 0,
        badge: 5,
      }));
      const pushBridge = createMemoryOutpostPushBridge({
        initialTokenInfo: {
          platform: 'ios',
          token: 'apns-token-1182',
          apnsEnvironment: 'production',
        },
        initialColdLaunchTap: {
          notificationId: 'notif-cold-1',
          launchMode: 'cold_launch',
          tappedAt: '2026-12-20T12:00:00Z',
          eventType: 'task_reminder',
          url: '/tasks/tsk_cold_1',
          targetKind: 'task',
          targetId: 'tsk_cold_1',
          title: 'Cold launch task',
        },
        onSweepDelivered: sweepSpy,
      });
      const clearNotifSpy = jest.spyOn(pushBridge, 'clearAllNotificationsAndBadge');
      const wipeKeySpy = jest.spyOn(pushBridge, 'wipeDevicePushKey');

      let registerPosts = 0;
      let patchCheckIns = 0;
      let serverRegistered = false;

      const fetchImpl = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        const method =
          init?.method ??
          (typeof input === 'object' && 'method' in input ? input.method : 'GET');

        if (url.endsWith('/api/v1/meta')) {
          return new Response(
            JSON.stringify({
              server_version: '1.0.4',
              mobile_protocol_revision: 1,
              min_mobile_protocol_revision: 1,
              capabilities: ['mobile_oauth', 'mobile_push'],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.endsWith('/api/v1/me')) {
          return new Response(
            JSON.stringify({
              id: 'usr_push_1',
              email: 'maya@example.test',
              username: 'maya',
              display_name: 'Maya Lin',
              is_admin: false,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.endsWith('/api/v1/me/capabilities')) {
          return new Response(
            JSON.stringify({
              capabilities: ['mobile_oauth', 'mobile_push'],
              features: { mobile_push: true },
              limits: { max_simple_upload_bytes: 10_000_000, tus_chunk_bytes: 5_000_000 },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.endsWith('/api/v1/me/preferences')) {
          return new Response(
            JSON.stringify({
              badge_mode: 'count',
              calendar_timezone: 'UTC',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.endsWith('/api/v1/mail/accounts')) {
          return new Response(
            JSON.stringify({
              items: [{ id: 'acc_1', include_in_all_inboxes: true }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.endsWith('/api/v1/mail/folders')) {
          return new Response(
            JSON.stringify({
              items: [{ account_id: 'acc_1', role: 'inbox', unread_count: 3 }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('/api/v1/tasks/counts')) {
          return new Response(
            JSON.stringify({ today_count: 2, due_today_count: 2, overdue_count: 0 }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.endsWith('/api/v1/push/devices')) {
          return new Response(
            JSON.stringify({
              items: serverRegistered
                ? [
                    {
                      id: 'mpd_wire_1',
                      kind: 'ios',
                      device_label: 'iPhone',
                      current: true,
                      enabled: true,
                      os_notifications_enabled: true,
                      registration_state: 'active',
                      timezone: 'UTC',
                      created_at: '2026-12-20T12:00:00Z',
                    },
                  ]
                : [],
              mobile_push_enabled: true,
              mobile_push_revoked: false,
              web_push_enabled: false,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.endsWith('/api/v1/push/mobile/devices') && method === 'POST') {
          registerPosts += 1;
          serverRegistered = true;
          return new Response(
            JSON.stringify({
              challenge_pending: false,
              relay_instance_id_hash: 'aa'.repeat(32),
              device: {
                id: 'mpd_wire_1',
                platform: 'ios',
                app_id: 'com.tumbleweedlabs.outpost',
                device_label: 'iPhone',
                enabled: true,
                os_notifications_enabled: true,
                registration_state: 'active',
                timezone: 'UTC',
                created_at: '2026-12-20T12:00:00Z',
                current: true,
              },
            }),
            { status: 201, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.endsWith('/api/v1/push/mobile/devices/mpd_wire_1') && method === 'PATCH') {
          patchCheckIns += 1;
          return new Response(
            JSON.stringify({
              id: 'mpd_wire_1',
              platform: 'ios',
              app_id: 'com.tumbleweedlabs.outpost',
              device_label: 'iPhone',
              enabled: true,
              os_notifications_enabled: true,
              registration_state: 'active',
              timezone: 'UTC',
              created_at: '2026-12-20T12:00:00Z',
              current: true,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.endsWith('/api/v1/tasks/tsk_cold_1')) {
          return new Response(JSON.stringify({ id: 'tsk_cold_1', ref: 'T-1' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.endsWith('/api/v1/mail/conversations/thr_fg_1')) {
          return new Response(JSON.stringify({ id: 'thr_fg_1' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.includes('/api/v1/sync/changes')) {
          return new Response(JSON.stringify({ changes: [], next_cursor: '1', has_more: false }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({}), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as unknown as typeof fetch;

      let cancelAllLocalNotifs = 0;
      const notificationsAdapter: WaitingReminderNotificationsAdapter = {
        async getPermissionsAsync() {
          return { granted: true, status: 'granted', canAskAgain: false };
        },
        async requestPermissionsAsync() {
          return { granted: true, status: 'granted', canAskAgain: false };
        },
        async scheduleNotificationAsync(req) {
          return req.identifier;
        },
        async cancelScheduledNotificationAsync() {
          return undefined;
        },
        async cancelAllScheduledNotificationsAsync() {
          cancelAllLocalNotifs += 1;
        },
        async dismissAllNotificationsAsync() {
          return undefined;
        },
      };

      const captured: {
        runtime: ReturnType<typeof useOptionalMobileRuntime>;
        authSession: AuthSessionProvider | null;
      } = {
        runtime: null,
        authSession: null,
      };
      function PushWiringProbe() {
        captured.runtime = useOptionalMobileRuntime();
        captured.authSession = useAuthSession();
        return (
          <Text testID="push-wiring-ready">
            {captured.runtime?.pushManager && captured.runtime?.tapRouter ? 'ready' : 'loading'}
          </Text>
        );
      }

      const view = await render(
        <SafeAreaProvider initialMetrics={initialMetrics}>
          <RootProviders
            queryClient={queryClient}
            foregroundLifecycleSource={fakeLifecycle.source}
            liveRuntime={{
              authBridge: bridge,
              storageRoots: roots,
              sqliteDriver: driver,
              filesystem,
              textFileStore,
              binaryFileStore,
              fetchImpl,
              pushBridge,
              localNotificationTapSource: null,
              notificationsAdapter,
              enableNetworkListener: false,
              enableBackgroundMailTask: false,
              enableContactsPrefetch: false,
              enableNotesPrefetch: false,
              navigateToApp: (appId) => {
                navigated.push(appId);
              },
            }}
          >
            <AuthGate>
              <PushWiringProbe />
            </AuthGate>
          </RootProviders>
        </SafeAreaProvider>,
      );

      // 1. Push manager registers automatically, sweeps delivered, badge sync applies 3 + 2 = 5,
      //    cold-launch tap flushes once signed in, and local-reminders seam activates on launch.
      await waitFor(
        () => {
          expect(screen.getByTestId('push-wiring-ready').props.children).toBe('ready');
          expect(registerPosts).toBe(1);
          expect(sweepSpy).toHaveBeenCalledTimes(1);
          expect(pushBridge.getBadgeCountSnapshot()).toBe(5);
          expect(openedTargets.some((t) => t.kind === 'task' && t.id === 'tsk_cold_1')).toBe(true);
          expect(localReminderRefreshes).toContain('launch');
        },
        { timeout: 5000 },
      );

      // 2. Foreground push arrives -> non-blocking banner renders; tapping routes via tap-router.
      await act(async () => {
        pushBridge.emitForegroundPushAlert({
          eventType: 'mail',
          title: 'Sam Rivera',
          body: 'Are we good for tomorrow?',
          url: '/mail?message=thr_fg_1',
          targetKind: 'mail',
          targetId: 'thr_fg_1',
          receivedAt: '2026-12-20T12:15:00Z',
        });
      });

      expect(screen.getByTestId('foreground-push-banner-title').props.children).toBe('Sam Rivera');
      await fireEvent.press(screen.getByTestId('foreground-push-banner-pressable'));

      await waitFor(() => {
        expect(
          openedTargets.some((t) => t.kind === 'email-thread' && t.id === 'thr_fg_1'),
        ).toBe(true);
      });
      expect(navigated).toContain('email');

      // 3. Background -> Foreground resume triggers sweepDelivered, PATCH check-in, and local-reminders refresh.
      await act(async () => {
        fakeLifecycle.emit('background');
        fakeLifecycle.emit('foreground');
      });

      await waitFor(() => {
        expect(sweepSpy).toHaveBeenCalledTimes(2);
        expect(patchCheckIns).toBeGreaterThanOrEqual(1);
        expect(localReminderRefreshes).toContain('foreground');
      });

      // 4. Sign-out runs full push wipe: cancels local reminders & pending notifications,
      //    clears delivered notifications & badge (reset to 0), and wipes device push key.
      await act(async () => {
        await captured.authSession!.signOut();
      });

      expect(localRemindersCancelled).toBeGreaterThanOrEqual(1);
      expect(localRemindersDisposed).toBeGreaterThanOrEqual(1);
      expect(cancelAllLocalNotifs).toBeGreaterThanOrEqual(1);
      expect(clearNotifSpy).toHaveBeenCalledTimes(1);
      expect(wipeKeySpy).toHaveBeenCalledTimes(1);
      expect(pushBridge.getBadgeCountSnapshot()).toBe(0);

      await view.unmount();
    } finally {
      unregisterLocalReminders();
      unsubOpen();
      resetLinkRouter();
      queryClient.clear();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('preserves the durable wipe marker when wipeDevicePushKey fails and tolerates a throwing local-reminders factory (M4/M5)', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-push-fault-'));
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    const fakeLifecycle = createFakeForegroundSource('foreground');

    try {
      const roots = {
        persistentBaseDir: path.join(tempDir, 'persistent'),
        cacheBaseDir: path.join(tempDir, 'cache'),
        handoffBaseDir: path.join(tempDir, 'handoff'),
      };
      const driver = createNodeSqliteDriver();
      const filesystem = createNodeStorageFilesystem();
      const textFileStore = createNodeTextFileStore();
      const binaryFileStore = createNodeBinaryFileStore();
      const markerStore = createFileWipeInProgressMarkerStore(roots, textFileStore);

      const sessionMetaStore = createSessionMetadataStore(roots, textFileStore);
      await sessionMetaStore.write({
        instanceUrl: 'https://outpost.example.test',
        familyId: 'oaf_fault_1',
        userId: 'usr_fault_1',
        email: 'maya@example.test',
        displayName: 'Maya Lin',
      });

      const bridge = createMemoryAuthStoreBridge({
        initialRecord: {
          instanceUrl: 'https://outpost.example.test',
          clientId: 'outpost-mobile',
          familyId: 'oaf_fault_1',
          refreshToken: 'ref_fault_1',
          accessToken: 'acc_fault_1',
          accessExpiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
          pendingAttemptId: null,
        },
        initialInstallMarker: true,
      });

      const pushBridge = createMemoryOutpostPushBridge();
      const writeSpy = jest.spyOn(textFileStore, 'writeText');
      const deleteSpy = jest.spyOn(textFileStore, 'deleteFile');
      const wipeKeySpy = jest
        .spyOn(pushBridge, 'wipeDevicePushKey')
        .mockRejectedValueOnce(new Error('Keychain locked during background wipe'));

      const fetchImpl = jest.fn(async () =>
        new Response(JSON.stringify({}), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      ) as unknown as typeof fetch;

      const captured: {
        runtime: ReturnType<typeof useOptionalMobileRuntime>;
        authSession: AuthSessionProvider | null;
      } = { runtime: null, authSession: null };

      function FaultProbe() {
        captured.runtime = useOptionalMobileRuntime();
        captured.authSession = useAuthSession();
        return (
          <Text testID="fault-probe-ready">
            {captured.runtime?.queueEngine ? 'ready' : 'loading'}
          </Text>
        );
      }

      const view = await render(
        <SafeAreaProvider initialMetrics={initialMetrics}>
          <RootProviders
            queryClient={queryClient}
            foregroundLifecycleSource={fakeLifecycle.source}
            liveRuntime={{
              authBridge: bridge,
              storageRoots: roots,
              sqliteDriver: driver,
              filesystem,
              textFileStore,
              binaryFileStore,
              fetchImpl,
              pushBridge,
              localNotificationTapSource: null,
              localRemindersFactory: () => {
                throw new Error('local reminders init failed');
              },
              enableNetworkListener: false,
              enableBackgroundMailTask: false,
              enableContactsPrefetch: false,
              enableNotesPrefetch: false,
              enableBadgeSync: false,
            }}
          >
            <AuthGate>
              <FaultProbe />
            </AuthGate>
          </RootProviders>
        </SafeAreaProvider>,
      );

      // Even though localRemindersFactory threw, session wiring still completes cleanly.
      await waitFor(
        () => {
          expect(screen.getByTestId('fault-probe-ready').props.children).toBe('ready');
          expect(captured.runtime?.pushManager?.getSnapshot().initialized).toBe(true);
        },
        { timeout: 5000 },
      );

      // Failing wipeDevicePushKey must propagate so the durable wipe-in-progress marker
      // stays on disk and retries on the next launch.
      let signOutError: unknown = null;
      await act(async () => {
        try {
          await captured.authSession!.signOut();
        } catch (error) {
          signOutError = error;
        }
      });

      expect(signOutError).toBeInstanceOf(Error);
      expect((signOutError as Error).message).toMatch(/Keychain locked during background wipe/);
      expect(wipeKeySpy).toHaveBeenCalledTimes(1);
      expect(
        deleteSpy.mock.calls.filter(([filePath]) => filePath === markerStore.filePath),
      ).toEqual([]);
      expect(
        writeSpy.mock.calls.some(([filePath]) => filePath === markerStore.filePath),
      ).toBe(true);
      expect(await markerStore.read()).not.toBeNull();

      await view.unmount();
    } finally {
      queryClient.clear();
      await rm(tempDir, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  it('mounts global ToastHost once in RootProviders and clears descendant bottom chrome heights', async () => {
    function MockScreenChrome() {
      useRegisterBottomChromeInset('tab-bar', 84, { consumesBottomSafeArea: true });
      useRegisterBottomChromeInset('bulk-action-bar', 56);
      return <View testID="mock-screen-chrome" />;
    }

    try {
      const view = await render(
        <SafeAreaProvider initialMetrics={initialMetrics}>
          <RootProviders>
            <MockScreenChrome />
          </RootProviders>
        </SafeAreaProvider>,
      );

      // No toast host rendered while idle.
      expect(screen.queryByTestId('toast-host')).toBeNull();

      await act(async () => {
        showToast({ message: 'Moved "Agenda" to Trash', duration: 0 });
      });

      expect(screen.getAllByTestId('toast-host')).toHaveLength(1);
      expect(screen.getByText('Moved "Agenda" to Trash')).toBeTruthy();
      const hostStyle = StyleSheet.flatten(screen.getByTestId('toast-host').props.style);
      expect(hostStyle.bottom).toBe(84 + 56 + TOAST_BOTTOM_GAP);

      await act(async () => {
        closeToast();
      });
      expect(screen.queryByTestId('toast-host')).toBeNull();

      await view.unmount();
    } finally {
      await act(async () => {
        resetToastStore();
      });
    }
  });

  it('syncs native Appearance.setColorScheme on mount and Light/Dark/System switches', async () => {
    const setColorSchemeSpy = jest.spyOn(Appearance, 'setColorScheme').mockImplementation(() => {});
    try {
      function ModeToggleProbe() {
        const { mode, setMode } = useTheme();
        return (
          <View>
            <Text testID="appearance-probe-mode">{mode}</Text>
            <Text testID="appearance-set-dark" onPress={() => setMode('dark')}>
              dark
            </Text>
            <Text testID="appearance-set-light" onPress={() => setMode('light')}>
              light
            </Text>
            <Text testID="appearance-set-system" onPress={() => setMode('system')}>
              system
            </Text>
          </View>
        );
      }

      const view = await render(
        <SafeAreaProvider initialMetrics={initialMetrics}>
          <RootProviders initialMode="dark">
            <ModeToggleProbe />
          </RootProviders>
        </SafeAreaProvider>,
      );

      expect(setColorSchemeSpy).toHaveBeenLastCalledWith('dark');

      await fireEvent.press(screen.getByTestId('appearance-set-light'));
      expect(setColorSchemeSpy).toHaveBeenLastCalledWith('light');

      await fireEvent.press(screen.getByTestId('appearance-set-system'));
      expect(setColorSchemeSpy).toHaveBeenLastCalledWith('auto');

      await fireEvent.press(screen.getByTestId('appearance-set-dark'));
      expect(setColorSchemeSpy).toHaveBeenLastCalledWith('dark');

      await view.unmount();
    } finally {
      setColorSchemeSpy.mockRestore();
    }
  });

  it('never triggers iOS app icon changes on boot, Light/Dark mode toggles, remote sync, or sign-out, and uses adaptive system icon on explicit palette pick', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-app-icon-root-'));
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    const syncIconSpy = jest
      .spyOn(OutpostAppIcon, 'syncAppIconForTheme')
      .mockResolvedValue(true);

    try {
      OutpostAppIcon.resetAppIconSyncDeferralsForTests();
      const storageRoots = {
        persistentBaseDir: path.join(tempDir, 'persistent'),
        cacheBaseDir: path.join(tempDir, 'cache'),
      };
      const filesystem = createNodeStorageFilesystem();
      const textFileStore = createNodeTextFileStore();
      const binaryFileStore = createNodeBinaryFileStore();
      const sqliteDriver = createNodeSqliteDriver();
      const authBridge = createMemoryAuthStoreBridge({
        initialInstallMarker: true,
        initialRecord: {
          instanceUrl: 'https://outpost.example.test',
          clientId: 'outpost-mobile',
          familyId: 'oaf_icon_1',
          refreshToken: 'rt_icon_1',
          accessToken: 'at_icon_1',
          accessExpiresAt: new Date(Date.now() + 900_000).toISOString(),
          pendingAttemptId: null,
        },
      });

      const fakeLifecycle = createFakeForegroundSource('foreground');
      const fetchImpl = (async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith('/api/v1/me/preferences')) {
          return new Response(
            JSON.stringify({ theme: 'evergreen', mode: 'dark', surface: 'flat', etag: '"p-1"' }),
            { status: 200, headers: { 'Content-Type': 'application/json', ETag: '"p-1"' } },
          );
        }
        if (url.endsWith('/api/v1/me')) {
          return new Response(
            JSON.stringify({ id: 'usr_1', email: 'maya@example.test', display_name: 'Maya' }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.endsWith('/api/v1/me/capabilities')) {
          return new Response(
            JSON.stringify({ capabilities: [], features: {}, limits: {}, drive: {} }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('/api/v1/sync/changes')) {
          return new Response(
            JSON.stringify({ changes: [], next_cursor: '1', has_more: false }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({}), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as unknown as typeof fetch;

      let authSessionRef: AuthSessionProvider | null = null;
      function IconProbe() {
        const { paletteId, mode, setMode, setPaletteId } = useTheme();
        authSessionRef = useAuthSession();
        const runtime = useOptionalMobileRuntime();
        return (
          <View>
            <Text testID="icon-probe-ready">{runtime?.ready ? 'ready' : 'booting'}</Text>
            <Text testID="icon-probe-theme">{`${paletteId}:${mode}`}</Text>
            <Text testID="icon-probe-dark" onPress={() => setMode('dark')}>
              dark
            </Text>
            <Text testID="icon-probe-light" onPress={() => setMode('light')}>
              light
            </Text>
            <Text testID="icon-probe-system" onPress={() => setMode('system')}>
              system
            </Text>
            <Text testID="icon-probe-cobalt" onPress={() => setPaletteId('cobalt')}>
              cobalt
            </Text>
          </View>
        );
      }

      const view = await render(
        <SafeAreaProvider initialMetrics={initialMetrics}>
          <RootProviders
            queryClient={queryClient}
            foregroundLifecycleSource={fakeLifecycle.source}
            enableLiveRuntime
            liveRuntime={{
              authBridge,
              storageRoots,
              sqliteDriver,
              filesystem,
              textFileStore,
              binaryFileStore,
              fetchImpl,
              pushBridge: createMemoryOutpostPushBridge(),
              localNotificationTapSource: null,
              enableNetworkListener: false,
              enableBackgroundMailTask: false,
              enableContactsPrefetch: false,
              enableNotesPrefetch: false,
              enablePushManager: false,
              enableBadgeSync: false,
            }}
          >
            <IconProbe />
          </RootProviders>
        </SafeAreaProvider>,
      );

      // Boot + remote preference hydration (evergreen:dark) must NEVER pop an icon alert.
      await waitFor(
        () => {
          expect(screen.getByTestId('icon-probe-ready').props.children).toBe('ready');
          expect(screen.getByTestId('icon-probe-theme').props.children).toBe('evergreen:dark');
        },
        { timeout: 5000 },
      );
      expect(syncIconSpy).not.toHaveBeenCalled();

      // Light / Dark / System mode toggles must NEVER pop an icon alert.
      await fireEvent.press(screen.getByTestId('icon-probe-light'));
      await fireEvent.press(screen.getByTestId('icon-probe-system'));
      await fireEvent.press(screen.getByTestId('icon-probe-dark'));
      expect(syncIconSpy).not.toHaveBeenCalled();

      // Explicit user palette pick syncs once using the adaptive 'system' icon set.
      await fireEvent.press(screen.getByTestId('icon-probe-cobalt'));
      expect(syncIconSpy).toHaveBeenCalledTimes(1);
      expect(syncIconSpy).toHaveBeenCalledWith('cobalt', 'system');

      // Subsequent mode switches after palette pick still do NOT trigger another icon alert.
      syncIconSpy.mockClear();
      await fireEvent.press(screen.getByTestId('icon-probe-light'));
      expect(syncIconSpy).not.toHaveBeenCalled();

      // Sign-out resets theme to graphite:system WITHOUT triggering an icon alert.
      await act(async () => {
        await authSessionRef!.signOut();
      });
      expect(syncIconSpy).not.toHaveBeenCalled();

      await view.unmount();
    } finally {
      syncIconSpy.mockRestore();
      OutpostAppIcon.resetAppIconSyncDeferralsForTests();
      queryClient.clear();
      await rm(tempDir, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  it('resolveNativeTransferStorageDirs includes iOS App Group shared staging/metadata/handoff and Android no_backup dirs (#1236)', () => {
    const iosDirs = resolveNativeTransferStorageDirs(
      {
        persistentBaseDir: 'file:///var/mobile/Containers/Data/Application/UUID/Documents',
        cacheBaseDir: 'file:///var/mobile/Containers/Data/Application/UUID/Library/Caches',
        handoffBaseDir: 'file:///var/mobile/Containers/Shared/AppGroup/GROUP-UUID',
      },
      'ios',
    );
    expect(iosDirs).toEqual(
      expect.arrayContaining([
        'file:///var/mobile/Containers/Data/Application/UUID/Library/Application Support/outpost-transfers',
        'file:///var/mobile/Containers/Data/Application/UUID/Library/Application Support/outpost-offline',
        'file:///var/mobile/Containers/Shared/AppGroup/GROUP-UUID/outpost-transfers',
        'file:///var/mobile/Containers/Shared/AppGroup/GROUP-UUID/outpost-shared-meta',
        'file:///var/mobile/Containers/Shared/AppGroup/GROUP-UUID/outpost-handoff',
      ]),
    );

    const androidDirs = resolveNativeTransferStorageDirs(
      {
        persistentBaseDir: 'file:///data/user/0/com.tumbleweedlabs.outpost/files',
        cacheBaseDir: 'file:///data/user/0/com.tumbleweedlabs.outpost/cache',
        handoffBaseDir: 'file:///data/user/0/com.tumbleweedlabs.outpost/no_backup',
      },
      'android',
    );
    expect(androidDirs).toEqual(
      expect.arrayContaining([
        'file:///data/user/0/com.tumbleweedlabs.outpost/no_backup/outpost-transfers',
        'file:///data/user/0/com.tumbleweedlabs.outpost/no_backup/outpost-offline',
        'file:///data/user/0/com.tumbleweedlabs.outpost/no_backup/outpost-shared-meta',
        'file:///data/user/0/com.tumbleweedlabs.outpost/no_backup/outpost-handoff',
      ]),
    );
  });

  it('logs startSignedInSession storage errors, records them for Dev Diagnostics, shows recovery banner, and recovers on Retry (#1308)', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-root-storage-err-'));
    const roots = {
      persistentBaseDir: path.join(tempDir, 'persistent'),
      cacheBaseDir: path.join(tempDir, 'caches'),
      handoffBaseDir: path.join(tempDir, 'handoff'),
    };
    const driver = createNodeSqliteDriver();
    const realFs = createNodeStorageFilesystem();
    const textFileStore = createNodeTextFileStore();
    const queryClient = new QueryClient();
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    let failEnsureDir = true;
    const flakyFs = {
      ...realFs,
      ensureDir: async (dirPath: string) => {
        if (failEnsureDir && dirPath.includes('handoff')) {
          throw Object.assign(new Error('InvalidPermissionException(WRITE)'), {
            code: 'ERR_NO_BACKUP_WRITE',
          });
        }
        return realFs.ensureDir(dirPath);
      },
    };

    try {
      const sessionMetaStore = createSessionMetadataStore(roots, textFileStore);
      await sessionMetaStore.write({
        instanceUrl: 'https://outpost.example.test',
        familyId: 'oaf_root_1',
        userId: 'usr_1',
        email: 'maya@example.test',
        displayName: 'Maya Lin',
      });

      const bridge = createMemoryAuthStoreBridge({
        initialRecord: makeAuthRecord(),
        initialInstallMarker: true,
      });
      const fakeLifecycle = createFakeForegroundSource('background');
      const offlineFetch = jest.fn(async () => {
        throw new TypeError('Network request failed');
      }) as unknown as typeof fetch;

      function StorageRecoveryProbe() {
        const mobileRuntime = useOptionalMobileRuntime();
        return (
          <View>
            <Text testID="probe-storage">{mobileRuntime?.storage ? 'open' : 'closed'}</Text>
            <Text testID="probe-sync">{mobileRuntime?.syncEngine ? 'wired' : 'missing'}</Text>
            <Text testID="probe-error-msg">
              {mobileRuntime?.startupStorageError?.message ?? 'none'}
            </Text>
            <Text testID="probe-error-stage">
              {mobileRuntime?.startupStorageError?.stage ?? 'none'}
            </Text>
            <Text testID="probe-error-history-count">
              {String(mobileRuntime?.startupStorageErrors?.length ?? 0)}
            </Text>
          </View>
        );
      }

      const view = await render(
        <SafeAreaProvider initialMetrics={initialMetrics}>
          <RootProviders
            queryClient={queryClient}
            foregroundLifecycleSource={fakeLifecycle.source}
            liveRuntime={{
              authBridge: bridge,
              storageRoots: roots,
              sqliteDriver: driver,
              filesystem: flakyFs,
              textFileStore,
              fetchImpl: offlineFetch,
              enableNetworkListener: false,
            }}
          >
            <AuthGate>
              <AppShell activeRoute="email" onNavigate={() => undefined}>
                <StorageRecoveryProbe />
              </AppShell>
            </AuthGate>
          </RootProviders>
        </SafeAreaProvider>,
      );

      // First boot attempt fails opening local storage -> logged, recorded, and recovery banner shown.
      await waitFor(
        () => {
          expect(screen.getByTestId('storage-startup-error-banner')).toBeTruthy();
          expect(screen.getByTestId('probe-error-stage').props.children).toBe('open_storage');
        },
        { timeout: 5000 },
      );

      expect(screen.getByTestId('probe-storage').props.children).toBe('closed');
      expect(screen.getByTestId('probe-error-msg').props.children).toContain(
        'InvalidPermissionException(WRITE)',
      );
      expect(screen.getByTestId('probe-error-history-count').props.children).toBe('1');
      expect(consoleErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('startSignedInSession'),
        expect.objectContaining({ message: 'InvalidPermissionException(WRITE)' }),
      );

      // Fix underlying storage condition and tap Retry -> storage & sync boot cleanly, banner clears,
      // and the historical error stays recorded in Dev Diagnostics.
      failEnsureDir = false;
      await fireEvent.press(screen.getByTestId('storage-startup-error-retry'));

      await waitFor(
        () => {
          expect(screen.getByTestId('probe-storage').props.children).toBe('open');
          expect(screen.getByTestId('probe-sync').props.children).toBe('wired');
          expect(screen.queryByTestId('storage-startup-error-banner')).toBeNull();
        },
        { timeout: 5000 },
      );

      expect(screen.getByTestId('probe-error-msg').props.children).toBe('none');
      expect(screen.getByTestId('probe-error-history-count').props.children).toBe('1');

      await view.unmount();
    } finally {
      consoleErrorSpy.mockRestore();
      queryClient.clear();
      await rm(tempDir, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  it('clears the in-memory access-token cache on app foreground resume so extension rotations and revocations take effect immediately (#1311)', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-root-token-cache-'));
    const roots = {
      persistentBaseDir: path.join(tempDir, 'persistent'),
      cacheBaseDir: path.join(tempDir, 'caches'),
      handoffBaseDir: path.join(tempDir, 'handoff'),
    };
    const driver = createNodeSqliteDriver();
    const realFs = createNodeStorageFilesystem();
    const textFileStore = createNodeTextFileStore();
    const queryClient = new QueryClient();

    try {
      const bridge = createMemoryAuthStoreBridge({
        initialRecord: makeAuthRecord({
          accessToken: 'at_initial_fg',
          accessExpiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
        }),
        initialInstallMarker: true,
      });
      let nativeReadCalls = 0;
      const wrappedBridge = {
        ...bridge,
        async readCredentials() {
          nativeReadCalls += 1;
          return bridge.readCredentials();
        },
      };
      const fakeLifecycle = createFakeForegroundSource('foreground');
      const offlineFetch = jest.fn(async () => {
        throw new TypeError('Network request failed');
      }) as unknown as typeof fetch;

      let capturedAuthStore: NonNullable<ReturnType<typeof useOptionalMobileRuntime>>['authStore'] =
        null;
      function AuthStoreProbe() {
        const mobileRuntime = useOptionalMobileRuntime();
        capturedAuthStore = mobileRuntime?.authStore ?? null;
        return (
          <Text testID="probe-auth-status">
            {mobileRuntime?.authStore?.getState().status ?? 'none'}
          </Text>
        );
      }

      const view = await render(
        <SafeAreaProvider initialMetrics={initialMetrics}>
          <RootProviders
            queryClient={queryClient}
            foregroundLifecycleSource={fakeLifecycle.source}
            liveRuntime={{
              authBridge: wrappedBridge,
              storageRoots: roots,
              sqliteDriver: driver,
              filesystem: realFs,
              textFileStore,
              fetchImpl: offlineFetch,
              enableNetworkListener: false,
              profileRetryInitialDelayMs: 60_000,
            }}
          >
            <AuthStoreProbe />
          </RootProviders>
        </SafeAreaProvider>,
      );

      await waitFor(
        () => {
          expect(screen.getByTestId('probe-auth-status').props.children).toBe('signed_in');
          expect(capturedAuthStore).not.toBeNull();
          // Wait for RootProviders' mount-time refreshUserProfile() and its
          // trailing syncServerAppearance() (/api/v1/me/preferences) request to
          // reach fetch so their getAccessToken() calls don't run after
          // emit('background') clears the in-memory token cache.
          const fetchedUrls = (offlineFetch as jest.Mock).mock.calls.map(([input]: [unknown]) =>
            input instanceof Request ? input.url : String(input),
          );
          expect(fetchedUrls.some((url) => url.endsWith('/api/v1/me/preferences'))).toBe(true);
        },
        { timeout: 5000 },
      );

      const authStore = capturedAuthStore!;
      authStore.clearAccessTokenCache();
      nativeReadCalls = 0;

      // Sequential calls in foreground reuse the in-memory access-token cache.
      expect(await authStore.getAccessToken()).toBe('at_initial_fg');
      expect(await authStore.getAccessToken()).toBe('at_initial_fg');
      expect(nativeReadCalls).toBe(1);

      // Background -> extension rotates credentials -> foreground resume clears cache immediately.
      await act(async () => {
        fakeLifecycle.emit('background');
      });
      await bridge.saveCredentials(
        makeAuthRecord({
          accessToken: 'at_rotated_in_extension',
          accessExpiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
        }),
      );
      await act(async () => {
        fakeLifecycle.emit('foreground');
      });

      expect(await authStore.getAccessToken()).toBe('at_rotated_in_extension');
      expect(nativeReadCalls).toBe(2);

      // Background -> extension revokes/clears credentials -> foreground resume clears cache
      // so the next access-token read sees revocation immediately instead of a cached token.
      await act(async () => {
        fakeLifecycle.emit('background');
      });
      await bridge.clearCredentials();
      await act(async () => {
        fakeLifecycle.emit('foreground');
      });

      expect(await authStore.getAccessToken()).toBeNull();
      expect(authStore.getState()).toEqual({ status: 'signed_out', reason: 'auth_revoked' });

      await view.unmount();
    } finally {
      queryClient.clear();
      await rm(tempDir, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  it('holds splash (ready=false) until storage opens and compact snapshots hydrate when signedInUserId is persisted, rendering cached data on the very first frame (#1313)', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-cold-launch-hydrate-'));
    const roots = {
      persistentBaseDir: path.join(tempDir, 'persistent'),
      cacheBaseDir: path.join(tempDir, 'caches'),
      handoffBaseDir: path.join(tempDir, 'handoff'),
    };
    const baseDriver = createNodeSqliteDriver();
    const filesystem = createNodeStorageFilesystem();
    const textFileStore = createNodeTextFileStore();
    const queryClient = new QueryClient();

    try {
      const sessionMetaStore = createSessionMetadataStore(roots, textFileStore);
      await sessionMetaStore.write({
        instanceUrl: 'https://outpost.example.test',
        familyId: 'oaf_root_1',
        userId: 'usr_1',
        email: 'maya@example.test',
        displayName: 'Maya Lin',
      });

      const inboxKey = ['mail', 'list', 'unified:all_inboxes', 'grouped', 'default'] as const;
      const seedStorage = await openMobileStorage({
        roots,
        scope: { instanceUrl: 'https://outpost.example.test', userId: 'usr_1' },
        driver: baseDriver,
        filesystem,
      });
      await seedStorage.cache.saveQuerySnapshot({
        queryHash: JSON.stringify(inboxKey),
        queryKey: inboxKey,
        data: {
          pages: [{ items: [{ id: 'thr_first_frame', subject: 'First frame cached mail' }] }],
          pageParams: [undefined],
        },
        dataUpdatedAt: Date.now(),
        etag: null,
        latestSeq: null,
        persistedAt: new Date().toISOString(),
      });
      await seedStorage.close();

      const timeline: string[] = [];
      let releaseCacheOpen!: () => void;
      const cacheOpenGate = new Promise<void>((resolve) => {
        releaseCacheOpen = resolve;
      });
      let markCacheOpenStarted!: () => void;
      const cacheOpenStarted = new Promise<void>((resolve) => {
        markCacheOpenStarted = resolve;
      });

      const gatedDriver = {
        ...baseDriver,
        open: async (filePath: string) => {
          if (filePath.endsWith('cache.db')) {
            timeline.push('cache_open_start');
            markCacheOpenStarted();
            await cacheOpenGate;
            timeline.push('cache_open_done');
          }
          return baseDriver.open(filePath);
        },
      };

      const bridge = createMemoryAuthStoreBridge({
        initialRecord: makeAuthRecord(),
        initialInstallMarker: true,
      });
      const fakeLifecycle = createFakeForegroundSource('background');
      const offlineFetch = jest.fn(async () => {
        throw new TypeError('Network request failed');
      }) as unknown as typeof fetch;

      let firstFrameSubject: string | null = null;
      let onReadyCount = 0;

      function FirstFrameScreen() {
        const qc = useQueryClient();
        const data = qc.getQueryData<{
          readonly pages: readonly { readonly items: readonly { readonly subject: string }[] }[];
        }>(inboxKey);
        const subject = data?.pages?.[0]?.items?.[0]?.subject ?? 'empty';
        if (firstFrameSubject === null) {
          firstFrameSubject = subject;
          timeline.push(`first_frame:${subject}`);
        }
        return <Text testID="first-frame-mail">{subject}</Text>;
      }

      function SplashHoldProbe() {
        const runtime = useOptionalMobileRuntime();
        return (
          <View>
            <Text testID="splash-ready">{runtime?.ready ? 'ready' : 'holding'}</Text>
            <AuthGate loadingFallback={<Text testID="splash-holding">holding</Text>}>
              <FirstFrameScreen />
            </AuthGate>
          </View>
        );
      }

      const view = await render(
        <SafeAreaProvider initialMetrics={initialMetrics}>
          <RootProviders
            queryClient={queryClient}
            foregroundLifecycleSource={fakeLifecycle.source}
            liveRuntime={{
              authBridge: bridge,
              storageRoots: roots,
              sqliteDriver: gatedDriver,
              filesystem,
              textFileStore,
              fetchImpl: offlineFetch,
              enableNetworkListener: false,
              enableContactsPrefetch: false,
              enableNotesPrefetch: false,
              enablePushManager: false,
              enableBadgeSync: false,
              enableBackgroundMailTask: false,
              onReady: () => {
                onReadyCount += 1;
                timeline.push('on_ready');
              },
            }}
          >
            <SplashHoldProbe />
          </RootProviders>
        </SafeAreaProvider>,
      );

      // Storage open is in flight -> splash MUST stay held (ready=false) and FirstFrameScreen unmounted.
      await cacheOpenStarted;
      expect(screen.getByTestId('splash-ready').props.children).toBe('holding');
      expect(screen.getByTestId('splash-holding')).toBeTruthy();
      expect(screen.queryByTestId('first-frame-mail')).toBeNull();
      expect(onReadyCount).toBe(0);

      // Release cache.db open -> compact snapshot hydrates BEFORE ready flips to true.
      releaseCacheOpen();

      await waitFor(
        () => {
          expect(screen.getByTestId('splash-ready').props.children).toBe('ready');
          expect(screen.getByTestId('first-frame-mail').props.children).toBe(
            'First frame cached mail',
          );
        },
        { timeout: 5000 },
      );

      expect(onReadyCount).toBe(1);
      expect(firstFrameSubject).toBe('First frame cached mail');
      expect(timeline).toEqual([
        'cache_open_start',
        'cache_open_done',
        'on_ready',
        'first_frame:First frame cached mail',
      ]);

      await view.unmount();
    } finally {
      queryClient.clear();
      await rm(tempDir, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  it('releases the cold-launch splash screen at the ~1.5s fail-safe cap when storage stalls, and falls through immediately on storage errors (#1313)', async () => {
    expect(COLD_LAUNCH_HYDRATION_TIMEOUT_MS).toBe(1_500);

    const tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-cold-launch-timeout-'));
    const roots = {
      persistentBaseDir: path.join(tempDir, 'persistent'),
      cacheBaseDir: path.join(tempDir, 'caches'),
      handoffBaseDir: path.join(tempDir, 'handoff'),
    };
    const baseDriver = createNodeSqliteDriver();
    const filesystem = createNodeStorageFilesystem();
    const textFileStore = createNodeTextFileStore();
    const queryClient = new QueryClient();
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      const sessionMetaStore = createSessionMetadataStore(roots, textFileStore);
      await sessionMetaStore.write({
        instanceUrl: 'https://outpost.example.test',
        familyId: 'oaf_root_1',
        userId: 'usr_1',
        email: 'maya@example.test',
        displayName: 'Maya Lin',
      });

      jest.useFakeTimers({
        doNotFake: ['setImmediate', 'clearImmediate', 'nextTick', 'queueMicrotask'],
      });

      let releaseStalledOpen!: () => void;
      const stalledOpenGate = new Promise<void>((resolve) => {
        releaseStalledOpen = resolve;
      });
      let markStalledStarted!: () => void;
      const stalledStarted = new Promise<void>((resolve) => {
        markStalledStarted = resolve;
      });

      const stalledDriver = {
        ...baseDriver,
        open: async (filePath: string) => {
          if (filePath.endsWith('cache.db')) {
            markStalledStarted();
            await stalledOpenGate;
            throw new Error('late storage failure after timeout');
          }
          return baseDriver.open(filePath);
        },
      };

      const bridge = createMemoryAuthStoreBridge({
        initialRecord: makeAuthRecord(),
        initialInstallMarker: true,
      });
      const fakeLifecycle = createFakeForegroundSource('background');
      const offlineFetch = jest.fn(async () => {
        throw new TypeError('Network request failed');
      }) as unknown as typeof fetch;

      let onReadyCount = 0;

      function TimeoutProbe() {
        const runtime = useOptionalMobileRuntime();
        return (
          <View>
            <Text testID="timeout-ready">{runtime?.ready ? 'ready' : 'holding'}</Text>
            <AuthGate>
              <AppShell activeRoute="email" onNavigate={() => undefined}>
                <Text testID="timeout-shell">mounted</Text>
              </AppShell>
            </AuthGate>
          </View>
        );
      }

      const view = await render(
        <SafeAreaProvider initialMetrics={initialMetrics}>
          <RootProviders
            queryClient={queryClient}
            foregroundLifecycleSource={fakeLifecycle.source}
            liveRuntime={{
              authBridge: bridge,
              storageRoots: roots,
              sqliteDriver: stalledDriver,
              filesystem,
              textFileStore,
              fetchImpl: offlineFetch,
              enableNetworkListener: false,
              enableContactsPrefetch: false,
              enableNotesPrefetch: false,
              enablePushManager: false,
              enableBadgeSync: false,
              enableBackgroundMailTask: false,
              onReady: () => {
                onReadyCount += 1;
              },
            }}
          >
            <TimeoutProbe />
          </RootProviders>
        </SafeAreaProvider>,
      );

      await stalledStarted;
      expect(screen.getByTestId('timeout-ready').props.children).toBe('holding');
      expect(onReadyCount).toBe(0);

      // Advance just short of the 1.5s fail-safe cap -> still holding.
      await act(async () => {
        jest.advanceTimersByTime(COLD_LAUNCH_HYDRATION_TIMEOUT_MS - 1);
      });
      expect(screen.getByTestId('timeout-ready').props.children).toBe('holding');
      expect(onReadyCount).toBe(0);

      // Crossing 1.5s releases splash cleanly so launch never hangs.
      await act(async () => {
        jest.advanceTimersByTime(1);
      });
      expect(screen.getByTestId('timeout-ready').props.children).toBe('ready');
      expect(screen.getByTestId('timeout-shell')).toBeTruthy();
      expect(onReadyCount).toBe(1);

      // Late storage rejection still surfaces the recovery banner cleanly and never double-fires onReady.
      await act(async () => {
        releaseStalledOpen();
        await Promise.resolve();
      });
      jest.useRealTimers();

      await waitFor(
        () => {
          expect(screen.getByTestId('storage-startup-error-banner')).toBeTruthy();
        },
        { timeout: 5000 },
      );
      expect(onReadyCount).toBe(1);

      await view.unmount();
    } finally {
      jest.useRealTimers();
      consoleErrorSpy.mockRestore();
      queryClient.clear();
      await rm(tempDir, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  it('does not hold splash for the 1.5s cap when signedInUserId is not persisted in session metadata (#1313)', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-cold-launch-nouser-'));
    const roots = {
      persistentBaseDir: path.join(tempDir, 'persistent'),
      cacheBaseDir: path.join(tempDir, 'caches'),
      handoffBaseDir: path.join(tempDir, 'handoff'),
    };
    const driver = createNodeSqliteDriver();
    const filesystem = createNodeStorageFilesystem();
    const textFileStore = createNodeTextFileStore();
    const queryClient = new QueryClient();

    try {
      jest.useFakeTimers({
        doNotFake: ['setImmediate', 'clearImmediate', 'nextTick', 'queueMicrotask'],
      });

      const bridge = createMemoryAuthStoreBridge({
        initialRecord: makeAuthRecord(),
        initialInstallMarker: true,
      });
      const fakeLifecycle = createFakeForegroundSource('background');
      const offlineFetch = jest.fn(async () => {
        throw new TypeError('Network request failed');
      }) as unknown as typeof fetch;

      let onReadyCount = 0;

      function NoUserProbe() {
        const runtime = useOptionalMobileRuntime();
        return <Text testID="nouser-ready">{runtime?.ready ? 'ready' : 'holding'}</Text>;
      }

      const view = await render(
        <SafeAreaProvider initialMetrics={initialMetrics}>
          <RootProviders
            queryClient={queryClient}
            foregroundLifecycleSource={fakeLifecycle.source}
            liveRuntime={{
              authBridge: bridge,
              storageRoots: roots,
              sqliteDriver: driver,
              filesystem,
              textFileStore,
              fetchImpl: offlineFetch,
              enableNetworkListener: false,
              enableContactsPrefetch: false,
              enableNotesPrefetch: false,
              enablePushManager: false,
              enableBadgeSync: false,
              enableBackgroundMailTask: false,
              onReady: () => {
                onReadyCount += 1;
              },
            }}
          >
            <NoUserProbe />
          </RootProviders>
        </SafeAreaProvider>,
      );

      // Without advancing the 1.5s timer at all, boot releases ready immediately because
      // signedInUserId is unknown until /api/v1/me responds.
      await waitFor(
        () => {
          expect(screen.getByTestId('nouser-ready').props.children).toBe('ready');
        },
        { timeout: 5000 },
      );
      expect(onReadyCount).toBe(1);

      await view.unmount();
    } finally {
      jest.useRealTimers();
      queryClient.clear();
      await rm(tempDir, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  it('releases splash immediately on storage-open error without waiting for the 1.5s fail-safe cap (L11)', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-cold-launch-immediate-err-'));
    const roots = {
      persistentBaseDir: path.join(tempDir, 'persistent'),
      cacheBaseDir: path.join(tempDir, 'caches'),
      handoffBaseDir: path.join(tempDir, 'handoff'),
    };
    const driver = createNodeSqliteDriver();
    const realFs = createNodeStorageFilesystem();
    const textFileStore = createNodeTextFileStore();
    const queryClient = new QueryClient();
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      const sessionMetaStore = createSessionMetadataStore(roots, textFileStore);
      await sessionMetaStore.write({
        instanceUrl: 'https://outpost.example.test',
        familyId: 'oaf_root_1',
        userId: 'usr_1',
        email: 'maya@example.test',
        displayName: 'Maya Lin',
      });

      jest.useFakeTimers({
        doNotFake: ['setImmediate', 'clearImmediate', 'nextTick', 'queueMicrotask'],
      });

      const failingDriver = {
        ...driver,
        open: jest.fn(async () => {
          throw new Error('SQLITE_CANTOPEN: immediate failure');
        }),
      };

      const bridge = createMemoryAuthStoreBridge({
        initialRecord: makeAuthRecord(),
        initialInstallMarker: true,
      });
      const fakeLifecycle = createFakeForegroundSource('background');
      const offlineFetch = jest.fn(async () => {
        throw new TypeError('Network request failed');
      }) as unknown as typeof fetch;

      let onReadyCount = 0;

      function ImmediateErrorProbe() {
        const runtime = useOptionalMobileRuntime();
        return (
          <View>
            <Text testID="imm-err-ready">{runtime?.ready ? 'ready' : 'holding'}</Text>
            <AuthGate>
              <AppShell activeRoute="email" onNavigate={() => undefined}>
                <Text testID="imm-err-shell">mounted</Text>
              </AppShell>
            </AuthGate>
          </View>
        );
      }

      const view = await render(
        <SafeAreaProvider initialMetrics={initialMetrics}>
          <RootProviders
            queryClient={queryClient}
            foregroundLifecycleSource={fakeLifecycle.source}
            liveRuntime={{
              authBridge: bridge,
              storageRoots: roots,
              sqliteDriver: failingDriver,
              filesystem: realFs,
              textFileStore,
              fetchImpl: offlineFetch,
              enableNetworkListener: false,
              enableContactsPrefetch: false,
              enableNotesPrefetch: false,
              enablePushManager: false,
              enableBadgeSync: false,
              enableBackgroundMailTask: false,
              onReady: () => {
                onReadyCount += 1;
              },
            }}
          >
            <ImmediateErrorProbe />
          </RootProviders>
        </SafeAreaProvider>,
      );

      // Without advancing the 1.5s fail-safe timer, immediate storage open failure
      // releases splash and renders StorageStartupErrorBanner right away.
      await waitFor(
        () => {
          expect(screen.getByTestId('imm-err-ready').props.children).toBe('ready');
          expect(screen.getByTestId('storage-startup-error-banner')).toBeTruthy();
        },
        { timeout: 5000 },
      );
      expect(onReadyCount).toBe(1);

      await view.unmount();
    } finally {
      jest.useRealTimers();
      consoleErrorSpy.mockRestore();
      queryClient.clear();
      await rm(tempDir, { recursive: true, force: true, maxRetries: 3 });
    }
  });
});
