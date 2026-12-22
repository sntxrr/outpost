import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { QueryClient } from '@tanstack/react-query';
import { act, render, waitFor } from '@testing-library/react-native';
import React from 'react';
import { Text, View } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { createMemoryDocumentsProviderBridge } from '../../modules/outpost-documents-provider/src';
import {
  createMemoryFileProviderBridge,
  DEFAULT_FILE_PROVIDER_DOMAIN_ID,
} from '../../modules/outpost-file-provider/src';
import { createMemoryOutpostPushBridge } from '../../modules/outpost-push/src';
import { createMemoryAuthStoreBridge } from '../auth';
import {
  RootProviders,
  useAuthSession,
  useOptionalMobileRuntime,
  type AuthCredentialRecord,
  type AuthSessionProvider,
  type ForegroundAppState,
  type ForegroundLifecycleListener,
  type ForegroundLifecycleSource,
} from '../core';
import {
  createDeviceSettingsStore,
  DEVICE_SETTING_KEYS,
  openMobileStorage,
  type StorageRootPaths,
} from '../storage';
import {
  createNodeBinaryFileStore,
  createNodeSqliteDriver,
  createNodeStorageFilesystem,
  createNodeTextFileStore,
} from '../storage/node-sqlite-adapter';
import type { FilesProviderController } from './index';

const initialMetrics = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 20, right: 0, bottom: 20, left: 0 },
};

function makeCredentialRecord(): AuthCredentialRecord {
  return {
    instanceUrl: 'https://outpost.example.test',
    clientId: 'outpost-mobile',
    familyId: 'oaf_files_rt_1',
    refreshToken: 'ref_files_1',
    accessToken: 'acc_files_1',
    accessExpiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
    pendingAttemptId: null,
  };
}

function createFakeLifecycleSource(): {
  readonly source: ForegroundLifecycleSource;
  emit(next: ForegroundAppState): void;
} {
  let state: ForegroundAppState = 'foreground';
  const listeners = new Set<ForegroundLifecycleListener>();
  return {
    source: {
      getState: () => state,
      subscribe(listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    },
    emit(next) {
      state = next;
      for (const listener of [...listeners]) {
        listener(next);
      }
    },
  };
}

describe('RootProviders Files app controller integration (#1246)', () => {
  it('reconciles persisted iOS toggle on boot, mirrors drive_write_etag capabilities, signals .workingSet on Drive delta & SSE commits, and tears down on sign-out', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-files-rt-ios-'));
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    try {
      const storageRoots: StorageRootPaths = {
        persistentBaseDir: path.join(tempDir, 'persistent'),
        cacheBaseDir: path.join(tempDir, 'caches'),
        handoffBaseDir: path.join(tempDir, 'handoff'),
      };
      const sqliteDriver = createNodeSqliteDriver();
      const filesystem = createNodeStorageFilesystem();
      const textFileStore = createNodeTextFileStore();
      const binaryFileStore = createNodeBinaryFileStore();

      // Pre-seed persisted "Drive in Files app" = true and an existing sync cursor
      // so initial delta catch-up fetches real Drive items.
      const preSeedStorage = await openMobileStorage({
        roots: storageRoots,
        scope: { instanceUrl: 'https://outpost.example.test', userId: 'usr_maya' },
        driver: sqliteDriver,
        filesystem,
      });
      await createDeviceSettingsStore({ durableStore: preSeedStorage.durable }).setBoolean(
        DEVICE_SETTING_KEYS.driveInFilesApp,
        true,
      );
      await preSeedStorage.cache.setSyncCursor('100', '2026-12-22T00:00:00.000Z');
      await preSeedStorage.close();

      const authBridge = createMemoryAuthStoreBridge({
        initialInstallMarker: true,
        initialRecord: makeCredentialRecord(),
      });
      const fileProvider = createMemoryFileProviderBridge();
      const removeAllSpy = jest.spyOn(fileProvider, 'removeAllDomains');
      const clearStateSpy = jest.spyOn(fileProvider, 'clearState');
      const fakeLifecycle = createFakeLifecycleSource();

      let sseController: ReadableStreamDefaultController<Uint8Array> | null = null;
      let resolveSseConnected!: () => void;
      const sseConnected = new Promise<void>((resolve) => {
        resolveSseConnected = resolve;
      });
      const encoder = new TextEncoder();

      let syncChangesCall = 0;
      const fetchImpl = jest.fn(async (input: RequestInfo | URL) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/api/v1/meta')) {
          return new Response(
            JSON.stringify({
              server_version: '1.0.5',
              mobile_protocol_revision: 1,
              min_mobile_protocol_revision: 1,
              warn_mobile_protocol_revision: 1,
              capabilities: ['drive_write_etag', 'scratchpad_append'],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('/api/v1/me/capabilities')) {
          return new Response(
            JSON.stringify({
              capabilities: ['drive_write_etag', 'scratchpad_append'],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.endsWith('/api/v1/me')) {
          return new Response(
            JSON.stringify({
              id: 'usr_maya',
              email: 'maya@example.test',
              username: 'maya',
              display_name: 'Maya',
              is_admin: false,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('/api/v1/sync/changes')) {
          syncChangesCall += 1;
          const items =
            syncChangesCall === 1
              ? [
                  {
                    seq: 101,
                    pillar: 'drive',
                    resource_type: 'file',
                    resource_id: 'itm_delta_1',
                    parent_id: 'itm_dir_projects',
                    op: 'upsert',
                  },
                ]
              : [];
          return new Response(
            JSON.stringify({ items, latest_seq: 101, has_more: false }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('/api/v1/events')) {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              sseController = controller;
              resolveSseConnected();
            },
          });
          return new Response(stream, {
            status: 200,
            headers: {
              'Content-Type': 'text/event-stream',
              'X-Outpost-Latest-Seq': '101',
            },
          });
        }
        return new Response(JSON.stringify({}), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as unknown as typeof fetch;

      const authSessionBox: { current: AuthSessionProvider | null } = { current: null };
      const filesProviderBox: { current: FilesProviderController | null } = { current: null };

      function Probe() {
        authSessionBox.current = useAuthSession();
        const runtime = useOptionalMobileRuntime();
        filesProviderBox.current = runtime?.filesProvider ?? null;
        return (
          <View>
            <Text testID="rt-ready">{runtime?.ready ? 'ready' : 'booting'}</Text>
            <Text testID="rt-storage">{runtime?.storage ? 'open' : 'closed'}</Text>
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
              filesProviderPlatform: 'ios',
              fileProviderBridge: fileProvider,
              enableNetworkListener: false,
              enableBackgroundMailTask: false,
              enableContactsPrefetch: false,
              enableNotesPrefetch: false,
              enablePushManager: false,
              enableBadgeSync: false,
            }}
          >
            <Probe />
          </RootProviders>
        </SafeAreaProvider>,
      );

      // 1. Capabilities mirrored to SharedMetadataStorage for native extensions.
      await waitFor(
        async () => {
          const caps = await authBridge.getSharedCapabilities?.();
          expect(caps?.capabilities).toContain('drive_write_etag');
          expect(caps?.serverVersion).toBe('1.0.5');
        },
        { timeout: 4000 },
      );

      // 2. Startup reconciliation registers the iOS File Provider domain.
      await waitFor(
        async () => {
          expect(filesProviderBox.current?.isEnabled()).toBe(true);
          expect(await fileProvider.listDomains()).toEqual([
            { id: DEFAULT_FILE_PROVIDER_DOMAIN_ID, displayName: 'Outpost Drive' },
          ]);
        },
        { timeout: 4000 },
      );

      // 3. Drive delta catch-up commit triggers signalEnumerator(for: .workingSet).
      await waitFor(
        () => {
          expect(fileProvider.getSignals()).toHaveLength(1);
          expect(fileProvider.getSignals()[0]).toEqual({
            domainId: DEFAULT_FILE_PROVIDER_DOMAIN_ID,
            containerIdentifier: 'workingSet',
          });
        },
        { timeout: 4000 },
      );

      // 4. Live Drive SSE item.changed triggers another signalEnumerator(for: .workingSet).
      await sseConnected;
      await act(async () => {
        sseController?.enqueue(
          encoder.encode(
            `id: 102\nevent: item.changed\ndata: ${JSON.stringify({
              seq: 102,
              pillar: 'drive',
              resource_type: 'file',
              resource_id: 'itm_sse_2',
              parent_id: 'itm_dir_sse',
              op: 'upsert',
            })}\n\n`,
          ),
        );
      });

      await waitFor(
        () => {
          expect(fileProvider.getSignals()).toHaveLength(2);
        },
        { timeout: 4000 },
      );

      // 5. Sign-out immediately tears down iOS File Provider and clears mirrored capabilities.
      await act(async () => {
        await authSessionBox.current!.signOut();
      });

      expect(removeAllSpy).toHaveBeenCalledTimes(1);
      expect(clearStateSpy).toHaveBeenCalledTimes(1);
      expect(await fileProvider.listDomains()).toEqual([]);
      expect(filesProviderBox.current?.isEnabled()).toBe(false);
      expect(await authBridge.getSharedCapabilities?.()).toBeNull();

      await view.unmount();
    } finally {
      queryClient.clear();
      await rm(tempDir, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  it('reconciles persisted Android toggle on boot, notifies DocumentsProvider on Drive delta & SSE commits, and tears down on sign-out', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-files-rt-android-'));
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    try {
      const storageRoots: StorageRootPaths = {
        persistentBaseDir: path.join(tempDir, 'persistent'),
        cacheBaseDir: path.join(tempDir, 'caches'),
        handoffBaseDir: path.join(tempDir, 'handoff'),
      };
      const sqliteDriver = createNodeSqliteDriver();
      const filesystem = createNodeStorageFilesystem();
      const textFileStore = createNodeTextFileStore();
      const binaryFileStore = createNodeBinaryFileStore();

      const preSeedStorage = await openMobileStorage({
        roots: storageRoots,
        scope: { instanceUrl: 'https://outpost.example.test', userId: 'usr_maya' },
        driver: sqliteDriver,
        filesystem,
      });
      await createDeviceSettingsStore({ durableStore: preSeedStorage.durable }).setBoolean(
        DEVICE_SETTING_KEYS.driveInFilesApp,
        true,
      );
      await preSeedStorage.cache.setSyncCursor('200', '2026-12-22T00:00:00.000Z');
      await preSeedStorage.close();

      const authBridge = createMemoryAuthStoreBridge({
        initialInstallMarker: true,
        initialRecord: makeCredentialRecord(),
      });
      const documentsProvider = createMemoryDocumentsProviderBridge();
      const setEnabledSpy = jest.spyOn(documentsProvider, 'setEnabled');
      const clearStateSpy = jest.spyOn(documentsProvider, 'clearState');
      const notifyRootsSpy = jest.spyOn(documentsProvider, 'notifyRootsChanged');
      const fakeLifecycle = createFakeLifecycleSource();

      let sseController: ReadableStreamDefaultController<Uint8Array> | null = null;
      let resolveSseConnected!: () => void;
      const sseConnected = new Promise<void>((resolve) => {
        resolveSseConnected = resolve;
      });
      const encoder = new TextEncoder();

      let syncChangesCall = 0;
      const fetchImpl = jest.fn(async (input: RequestInfo | URL) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/api/v1/meta')) {
          return new Response(
            JSON.stringify({
              server_version: '1.0.5',
              mobile_protocol_revision: 1,
              min_mobile_protocol_revision: 1,
              warn_mobile_protocol_revision: 1,
              capabilities: ['drive_write_etag'],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('/api/v1/me/capabilities')) {
          return new Response(
            JSON.stringify({ capabilities: ['drive_write_etag'] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.endsWith('/api/v1/me')) {
          return new Response(
            JSON.stringify({
              id: 'usr_maya',
              email: 'maya@example.test',
              username: 'maya',
              display_name: 'Maya',
              is_admin: false,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('/api/v1/sync/changes')) {
          syncChangesCall += 1;
          const items =
            syncChangesCall === 1
              ? [
                  {
                    seq: 201,
                    pillar: 'drive',
                    resource_type: 'file',
                    resource_id: 'itm_android_1',
                    parent_id: 'itm_folder_docs',
                    op: 'upsert',
                  },
                ]
              : [];
          return new Response(
            JSON.stringify({ items, latest_seq: 201, has_more: false }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('/api/v1/events')) {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              sseController = controller;
              resolveSseConnected();
            },
          });
          return new Response(stream, {
            status: 200,
            headers: {
              'Content-Type': 'text/event-stream',
              'X-Outpost-Latest-Seq': '201',
            },
          });
        }
        return new Response(JSON.stringify({}), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as unknown as typeof fetch;

      const authSessionBox: { current: AuthSessionProvider | null } = { current: null };
      const filesProviderBox: { current: FilesProviderController | null } = { current: null };

      function Probe() {
        authSessionBox.current = useAuthSession();
        const runtime = useOptionalMobileRuntime();
        filesProviderBox.current = runtime?.filesProvider ?? null;
        return <Text testID="rt-android-ready">{runtime?.ready ? 'ready' : 'booting'}</Text>;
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
              filesProviderPlatform: 'android',
              documentsProviderBridge: documentsProvider,
              enableNetworkListener: false,
              enableBackgroundMailTask: false,
              enableContactsPrefetch: false,
              enableNotesPrefetch: false,
              enablePushManager: false,
              enableBadgeSync: false,
            }}
          >
            <Probe />
          </RootProviders>
        </SafeAreaProvider>,
      );

      await waitFor(
        async () => {
          expect(filesProviderBox.current?.isEnabled()).toBe(true);
          expect(await documentsProvider.isEnabled()).toBe(true);
        },
        { timeout: 4000 },
      );

      // Delta sync notifies the changed folder.
      await waitFor(
        () => {
          expect(documentsProvider.getDocumentNotifications()).toContain('itm_folder_docs');
        },
        { timeout: 4000 },
      );

      // Live SSE notifies the SSE parent folder.
      await sseConnected;
      await act(async () => {
        sseController?.enqueue(
          encoder.encode(
            `id: 202\nevent: item.changed\ndata: ${JSON.stringify({
              seq: 202,
              pillar: 'drive',
              resource_type: 'file',
              resource_id: 'itm_android_2',
              parent_id: 'itm_folder_sse',
              op: 'upsert',
            })}\n\n`,
          ),
        );
      });

      await waitFor(
        () => {
          expect(documentsProvider.getDocumentNotifications()).toContain('itm_folder_sse');
        },
        { timeout: 4000 },
      );

      setEnabledSpy.mockClear();
      clearStateSpy.mockClear();
      notifyRootsSpy.mockClear();

      await act(async () => {
        await authSessionBox.current!.signOut();
      });

      expect(setEnabledSpy).toHaveBeenCalledWith(false);
      expect(clearStateSpy).toHaveBeenCalledTimes(1);
      expect(notifyRootsSpy).toHaveBeenCalledTimes(1);
      expect(await documentsProvider.isEnabled()).toBe(false);
      expect(filesProviderBox.current?.isEnabled()).toBe(false);

      await view.unmount();
    } finally {
      queryClient.clear();
      await rm(tempDir, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  it('does not signal native Files when disabled and mirrors older-server capabilities lacking drive_write_etag', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-files-rt-disabled-'));
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    try {
      const storageRoots: StorageRootPaths = {
        persistentBaseDir: path.join(tempDir, 'persistent'),
        cacheBaseDir: path.join(tempDir, 'caches'),
        handoffBaseDir: path.join(tempDir, 'handoff'),
      };
      const sqliteDriver = createNodeSqliteDriver();
      const filesystem = createNodeStorageFilesystem();
      const textFileStore = createNodeTextFileStore();
      const binaryFileStore = createNodeBinaryFileStore();

      const preSeedStorage = await openMobileStorage({
        roots: storageRoots,
        scope: { instanceUrl: 'https://outpost.example.test', userId: 'usr_maya' },
        driver: sqliteDriver,
        filesystem,
      });
      await preSeedStorage.cache.setSyncCursor('300', '2026-12-22T00:00:00.000Z');
      await preSeedStorage.close();

      const authBridge = createMemoryAuthStoreBridge({
        initialInstallMarker: true,
        initialRecord: makeCredentialRecord(),
      });
      // Seed stale capability from an earlier session to verify bootstrap overwrites it.
      await authBridge.setSharedCapabilities?.({
        instanceUrl: 'https://outpost.example.test',
        capabilities: ['drive_write_etag'],
        serverVersion: '1.0.5',
        updatedAt: '2026-12-21T00:00:00.000Z',
      });

      const fileProvider = createMemoryFileProviderBridge();
      const fakeLifecycle = createFakeLifecycleSource();
      let deltaServed = false;

      const fetchImpl = jest.fn(async (input: RequestInfo | URL) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/api/v1/meta')) {
          return new Response(
            JSON.stringify({
              server_version: '1.0.4',
              mobile_protocol_revision: 1,
              min_mobile_protocol_revision: 1,
              warn_mobile_protocol_revision: 1,
              capabilities: ['mobile_push'],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('/api/v1/me/capabilities')) {
          return new Response(
            JSON.stringify({ capabilities: ['mobile_push'] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.endsWith('/api/v1/me')) {
          return new Response(
            JSON.stringify({
              id: 'usr_maya',
              email: 'maya@example.test',
              username: 'maya',
              display_name: 'Maya',
              is_admin: false,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('/api/v1/sync/changes')) {
          const items = deltaServed
            ? []
            : [
                {
                  seq: 301,
                  pillar: 'drive',
                  resource_type: 'file',
                  resource_id: 'itm_ignored_1',
                  parent_id: 'itm_dir_1',
                  op: 'upsert',
                },
              ];
          deltaServed = true;
          return new Response(
            JSON.stringify({ items, latest_seq: 301, has_more: false }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('/api/v1/events')) {
          const stream = new ReadableStream<Uint8Array>({ start() {} });
          return new Response(stream, {
            status: 200,
            headers: {
              'Content-Type': 'text/event-stream',
              'X-Outpost-Latest-Seq': '301',
            },
          });
        }
        return new Response(JSON.stringify({}), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as unknown as typeof fetch;

      const filesProviderBox: { current: FilesProviderController | null } = { current: null };
      function Probe() {
        const runtime = useOptionalMobileRuntime();
        filesProviderBox.current = runtime?.filesProvider ?? null;
        return <Text testID="rt-disabled-ready">{runtime?.ready ? 'ready' : 'booting'}</Text>;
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
              filesProviderPlatform: 'ios',
              fileProviderBridge: fileProvider,
              enableNetworkListener: false,
              enableBackgroundMailTask: false,
              enableContactsPrefetch: false,
              enableNotesPrefetch: false,
              enablePushManager: false,
              enableBadgeSync: false,
            }}
          >
            <Probe />
          </RootProviders>
        </SafeAreaProvider>,
      );

      await waitFor(
        async () => {
          expect(deltaServed).toBe(true);
          expect(filesProviderBox.current?.getSnapshot().hydrated).toBe(true);
          const caps = await authBridge.getSharedCapabilities?.();
          expect(caps?.capabilities).toEqual(['mobile_push']);
          expect(caps?.serverVersion).toBe('1.0.4');
        },
        { timeout: 4000 },
      );

      expect(filesProviderBox.current?.isEnabled()).toBe(false);
      expect(await fileProvider.listDomains()).toEqual([]);
      expect(fileProvider.getSignals()).toEqual([]);

      await view.unmount();
    } finally {
      queryClient.clear();
      await rm(tempDir, { recursive: true, force: true, maxRetries: 3 });
    }
  });
});
