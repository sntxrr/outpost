import type { OutpostApiClient } from '@outpost/api-client';

import {
  createMemoryOutpostPushBridge,
  OutpostPushUnavailableError,
  type PushTokenInfo,
  type SweepDeliveredResult,
} from '../../modules/outpost-push/src';
import type {
  NotificationPermissionSnapshot,
  WaitingReminderNotificationsAdapter,
} from '../queue/waiting-reminder';
import type { MeCapabilities } from '../settings/me-capabilities';
import type { DurableStore } from '../storage/durable-db';
import type { SyncClock } from '../sync/types';
import {
  classifyPermissionSnapshot,
  createDurablePushManagerPersistence,
  createPushManager,
  EXPLICIT_REMOVE_WINDOW_MS,
  PENDING_FALLBACK_POLL_DELAYS_MS,
  PUSH_MANAGER_PERSISTENCE_KEY,
  type PersistedPushManagerRecord,
  type PushManagerPersistence,
  type PushManagerState,
} from './push-manager';

function createFakeClock(initialIso = '2026-12-20T10:00:00Z'): SyncClock & {
  advanceMs(deltaMs: number): void;
  pendingTimerCount(): number;
} {
  let currentMs = Date.parse(initialIso);
  let nextId = 1;
  const timers = new Map<number, { fireAtMs: number; fn: () => void }>();

  return {
    now: () => currentMs,
    nowIso: () => new Date(currentMs).toISOString(),
    setTimeout: (fn, delayMs) => {
      const id = nextId++;
      timers.set(id, { fireAtMs: currentMs + Math.max(0, delayMs), fn });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeout: (handle) => {
      timers.delete(handle as unknown as number);
    },
    advanceMs(deltaMs: number) {
      const targetMs = currentMs + Math.max(0, deltaMs);
      while (true) {
        let earliestId: number | null = null;
        let earliestFireAt = Number.POSITIVE_INFINITY;
        for (const [id, entry] of timers.entries()) {
          if (entry.fireAtMs <= targetMs && entry.fireAtMs < earliestFireAt) {
            earliestFireAt = entry.fireAtMs;
            earliestId = id;
          }
        }
        if (earliestId === null) {
          break;
        }
        const entry = timers.get(earliestId);
        timers.delete(earliestId);
        currentMs = earliestFireAt;
        entry?.fn();
      }
      currentMs = targetMs;
    },
    pendingTimerCount: () => timers.size,
  };
}

type PermissionAdapter = Pick<
  WaitingReminderNotificationsAdapter,
  'getPermissionsAsync' | 'requestPermissionsAsync'
>;

function makePermissionsAdapter(
  initial: NotificationPermissionSnapshot = { granted: true, status: 'granted', canAskAgain: true },
): {
  readonly adapter: PermissionAdapter;
  readonly getPermissionsAsync: jest.Mock<Promise<NotificationPermissionSnapshot>, []>;
  readonly requestPermissionsAsync: jest.Mock<Promise<NotificationPermissionSnapshot>, []>;
  setCurrent: (next: NotificationPermissionSnapshot) => void;
} {
  let current = initial;
  const getPermissionsAsync = jest.fn(async () => current);
  const requestPermissionsAsync = jest.fn(async () => current);
  return {
    adapter: { getPermissionsAsync, requestPermissionsAsync },
    getPermissionsAsync,
    requestPermissionsAsync,
    setCurrent(next) {
      current = next;
    },
  };
}

function makeCapabilities(overrides: {
  readonly capabilities?: readonly string[];
  readonly mobilePush?: boolean;
} = {}): MeCapabilities {
  return {
    capabilities: [...(overrides.capabilities ?? ['mobile_oauth', 'mobile_push'])],
    features: {
      app_passwords: true,
      calendar: true,
      calendar_subscriptions: true,
      contacts: true,
      dav: true,
      drive: true,
      drive_write: true,
      external_lookups: false,
      mail: true,
      notes: true,
      office_previews: false,
      search: true,
      tasks: true,
      web_push: false,
      ...(overrides.mobilePush !== undefined ? { mobile_push: overrides.mobilePush } : {}),
    } as unknown as MeCapabilities['features'],
    limits: {
      max_simple_upload_bytes: 10 * 1024 * 1024,
      tus_chunk_bytes: 5 * 1024 * 1024,
      share_max_lifetime_hours: 168,
    } as MeCapabilities['limits'],
  } as MeCapabilities;
}

const IOS_TOKEN: PushTokenInfo = {
  platform: 'ios',
  token: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2',
  apnsEnvironment: 'production',
};

describe('mobile push-manager (#1182)', () => {
  it('registers device automatically after sign-in with ECDSA P-256 signature & monotonic counter, persists pending challenge context, and sweeps delivered notifications without prompting for OS permission', async () => {
    const sweepSpy = jest.fn<SweepDeliveredResult, []>(() => ({
      status: 'ok',
      checkedCount: 2,
      removedCount: 1,
      badge: 4,
    }));
    const pushBridge = createMemoryOutpostPushBridge({
      initialTokenInfo: IOS_TOKEN,
      onSweepDelivered: sweepSpy,
    });
    const perms = makePermissionsAdapter({ granted: true, status: 'granted', canAskAgain: false });

    const getMock = jest.fn(async (routePath: string) => {
      if (routePath === '/api/v1/push/devices') {
        return {
          response: { ok: true, status: 200 },
          data: {
            items: [],
            mobile_push_enabled: true,
            mobile_push_revoked: false,
            web_push_enabled: false,
          },
        };
      }
      throw new Error(`Unexpected GET ${routePath}`);
    });

    const postMock = jest.fn(async (routePath: string, init?: { body?: Record<string, unknown> }) => {
      if (routePath === '/api/v1/push/mobile/devices') {
        return {
          response: { ok: true, status: 201 },
          data: {
            challenge_pending: true,
            relay_instance_id_hash: 'deadbeef'.repeat(8),
            device: {
              id: 'mpd_new_1',
              platform: 'ios',
              app_id: 'com.tumbleweedlabs.outpost',
              apns_environment: 'production',
              device_label: 'Maya iPhone',
              enabled: true,
              os_notifications_enabled: true,
              registration_state: 'pending',
              timezone: 'America/Los_Angeles',
              created_at: '2026-12-20T10:00:00Z',
              last_seen_at: '2026-12-20T10:00:00Z',
              current: true,
            },
          },
        };
      }
      throw new Error(`Unexpected POST ${routePath} with ${JSON.stringify(init)}`);
    });

    const apiClient = {
      GET: getMock,
      POST: postMock,
      PATCH: jest.fn(),
    } as unknown as OutpostApiClient;

    const observedBadges: number[] = [];
    const manager = createPushManager({
      getApiClient: () => apiClient,
      pushBridge,
      permissionsAdapter: perms.adapter,
      getCapabilities: () => makeCapabilities({ mobilePush: true }),
      getAppId: () => 'com.tumbleweedlabs.outpost',
      getDeviceLabel: () => 'Maya iPhone',
      getTimeZone: () => 'America/Los_Angeles',
      onSweepBadge: (badge) => observedBadges.push(badge),
    });

    await manager.start();

    // Must never prompt for OS permission on sign-in/launch.
    expect(perms.requestPermissionsAsync).not.toHaveBeenCalled();
    expect(perms.getPermissionsAsync).toHaveBeenCalledTimes(1);

    // Must register via POST /api/v1/push/mobile/devices with ES256 signature & counter 1.
    expect(postMock).toHaveBeenCalledTimes(1);
    const [, postInit] = postMock.mock.calls[0]!;
    expect(postInit?.body).toMatchObject({
      platform: 'ios',
      device_token: IOS_TOKEN.token,
      app_id: 'com.tumbleweedlabs.outpost',
      apns_environment: 'production',
      device_label: 'Maya iPhone',
      device_public_key_alg: 'ES256',
      key_counter: 1,
      os_notifications_enabled: true,
      timezone: 'America/Los_Angeles',
    });
    expect(typeof postInit?.body?.device_public_key).toBe('string');
    expect(typeof postInit?.body?.device_signature).toBe('string');

    // Pending challenge context is persisted natively so silent challenge verification succeeds.
    expect(pushBridge.getPendingChallengeContextSnapshot()).toEqual({
      deviceId: 'mpd_new_1',
      instanceIdHash: 'deadbeef'.repeat(8),
      deviceToken: IOS_TOKEN.token,
    });

    // Native sweepDelivered ran on launch and reported badge.
    expect(sweepSpy).toHaveBeenCalledTimes(1);
    expect(observedBadges).toEqual([4]);

    const snapshot: PushManagerState = manager.getSnapshot();
    expect(snapshot).toMatchObject({
      initialized: true,
      osPermission: 'granted',
      osNotificationsEnabled: true,
      instancePushStatus: 'enabled',
      registrationState: 'pending',
      remotePushActive: false,
      deviceId: 'mpd_new_1',
      deviceEnabled: true,
      relayInstanceIdHash: 'deadbeef'.repeat(8),
    });

    manager.dispose();
  });

  it('retries pending challenge on foreground (persisting context BEFORE POST) with monotonic counter, and transitions to active once verified', async () => {
    const pushBridge = createMemoryOutpostPushBridge({ initialTokenInfo: IOS_TOKEN });
    const perms = makePermissionsAdapter({ granted: true, status: 'granted' });
    const callOrder: string[] = [];

    const origSetPending = pushBridge.setPendingChallengeContext.bind(pushBridge);
    pushBridge.setPendingChallengeContext = async (ctx) => {
      callOrder.push(ctx ? `setPending:${ctx.deviceId}` : 'clearPending');
      await origSetPending(ctx);
    };

    let serverState: 'none' | 'pending' | 'active' = 'none';
    const postBodies: Record<string, unknown>[] = [];

    const apiClient = {
      GET: jest.fn(async (routePath: string) => {
        if (routePath === '/api/v1/push/devices') {
          return {
            response: { ok: true, status: 200 },
            data: {
              items:
                serverState === 'none'
                  ? []
                  : [
                      {
                        id: 'mpd_1',
                        kind: 'ios',
                        device_label: 'Maya iPhone',
                        current: true,
                        enabled: true,
                        os_notifications_enabled: true,
                        registration_state: serverState,
                        timezone: 'America/Los_Angeles',
                        created_at: '2026-12-20T10:00:00Z',
                        last_seen_at: '2026-12-20T10:00:00Z',
                      },
                    ],
              mobile_push_enabled: true,
              mobile_push_revoked: false,
              web_push_enabled: false,
            },
          };
        }
        throw new Error(`Unexpected GET ${routePath}`);
      }),
      POST: jest.fn(async (_path: string, init?: { body?: Record<string, unknown> }) => {
        callOrder.push('POST');
        if (init?.body) {
          postBodies.push(init.body);
        }
        serverState = 'pending';
        return {
          response: { ok: true, status: 201 },
          data: {
            challenge_pending: true,
            relay_instance_id_hash: 'cafebabe'.repeat(8),
            device: {
              id: 'mpd_1',
              platform: 'ios',
              app_id: 'com.tumbleweedlabs.outpost',
              apns_environment: 'production',
              device_label: 'Maya iPhone',
              enabled: true,
              os_notifications_enabled: true,
              registration_state: 'pending',
              timezone: 'America/Los_Angeles',
              created_at: '2026-12-20T10:00:00Z',
              current: true,
            },
          },
        };
      }),
      PATCH: jest.fn(async () => ({
        response: { ok: true, status: 200 },
        data: {
          id: 'mpd_1',
          platform: 'ios',
          app_id: 'com.tumbleweedlabs.outpost',
          device_label: 'Maya iPhone',
          enabled: true,
          os_notifications_enabled: true,
          registration_state: 'active',
          timezone: 'America/Los_Angeles',
          created_at: '2026-12-20T10:00:00Z',
          last_seen_at: '2026-12-20T10:05:00Z',
          current: true,
        },
      })),
    } as unknown as OutpostApiClient;

    const manager = createPushManager({
      getApiClient: () => apiClient,
      pushBridge,
      permissionsAdapter: perms.adapter,
      getCapabilities: () => makeCapabilities({ mobilePush: true }),
      getAppId: () => 'com.tumbleweedlabs.outpost',
      getDeviceLabel: () => 'Maya iPhone',
      getTimeZone: () => 'America/Los_Angeles',
    });

    await manager.start();
    expect(postBodies).toHaveLength(1);
    expect(postBodies[0]?.key_counter).toBe(1);

    // Foreground resume while server still sees `pending` retries registration
    // with incremented key_counter and sets pending challenge context BEFORE POST.
    callOrder.length = 0;
    await manager.onForegroundResume();
    expect(postBodies).toHaveLength(2);
    expect(postBodies[1]?.key_counter).toBe(2);
    expect(callOrder[0]).toBe('setPending:mpd_1');
    expect(callOrder[1]).toBe('POST');
    expect(callOrder[2]).toBe('setPending:mpd_1');

    // Once native silent challenge verifies and server flips to `active`,
    // next foreground check-in clears pending challenge context and sets remotePushActive = true.
    serverState = 'active';
    const observedRemoteActive: boolean[] = [];
    const unsub = manager.subscribe((st) => observedRemoteActive.push(st.remotePushActive));
    await manager.onForegroundResume();
    expect(manager.getSnapshot().registrationState).toBe('active');
    expect(manager.getSnapshot().remotePushActive).toBe(true);
    expect(pushBridge.getPendingChallengeContextSnapshot()).toBeNull();
    expect(observedRemoteActive).toContain(true);

    unsub();
    manager.dispose();
  });

  it('reports os_notifications_enabled and device timezone via PATCH on foreground check-in', async () => {
    const pushBridge = createMemoryOutpostPushBridge({ initialTokenInfo: IOS_TOKEN });
    const perms = makePermissionsAdapter({ granted: true, status: 'granted' });
    let currentTz = 'America/Los_Angeles';

    const patchMock = jest.fn(async (_path: string, init?: { body?: Record<string, unknown> }) => ({
      response: { ok: true, status: 200 },
      data: {
        id: 'mpd_active_1',
        platform: 'ios',
        app_id: 'com.tumbleweedlabs.outpost',
        device_label: 'Maya iPhone',
        enabled: true,
        os_notifications_enabled: Boolean(init?.body?.os_notifications_enabled),
        registration_state: 'active',
        timezone: String(init?.body?.timezone ?? currentTz),
        created_at: '2026-12-01T00:00:00Z',
        last_seen_at: '2026-12-20T12:00:00Z',
        current: true,
      },
    }));

    const apiClient = {
      GET: jest.fn(async () => ({
        response: { ok: true, status: 200 },
        data: {
          items: [
            {
              id: 'mpd_active_1',
              kind: 'ios',
              device_label: 'Maya iPhone',
              current: true,
              enabled: true,
              os_notifications_enabled: true,
              registration_state: 'active',
              timezone: 'America/Los_Angeles',
              created_at: '2026-12-01T00:00:00Z',
              last_seen_at: '2026-12-19T00:00:00Z',
            },
          ],
          mobile_push_enabled: true,
          mobile_push_revoked: false,
          web_push_enabled: false,
        },
      })),
      POST: jest.fn(),
      PATCH: patchMock,
    } as unknown as OutpostApiClient;

    const manager = createPushManager({
      getApiClient: () => apiClient,
      pushBridge,
      permissionsAdapter: perms.adapter,
      getCapabilities: () => makeCapabilities({ mobilePush: true }),
      getAppId: () => 'com.tumbleweedlabs.outpost',
      getDeviceLabel: () => 'Maya iPhone',
      getTimeZone: () => currentTz,
    });

    await manager.start();
    expect(manager.getSnapshot().remotePushActive).toBe(true);

    // User revokes OS notification permission in phone settings and travels to Tokyo.
    perms.setCurrent({ granted: false, status: 'denied', canAskAgain: false });
    currentTz = 'Asia/Tokyo';
    await manager.onForegroundResume();

    expect(patchMock).toHaveBeenCalledWith(
      '/api/v1/push/mobile/devices/{id}',
      expect.objectContaining({
        params: { path: { id: 'mpd_active_1' } },
        body: {
          os_notifications_enabled: false,
          timezone: 'Asia/Tokyo',
        },
      }),
    );
    expect(manager.getSnapshot()).toMatchObject({
      osPermission: 'denied',
      osNotificationsEnabled: false,
      remotePushCoverage: 'unknown',
      remotePushActive: false,
    });

    manager.dispose();
  });

  it('automatically re-registers on needs_reregister and on 90-day prune (missing device or PATCH 404)', async () => {
    const pushBridge = createMemoryOutpostPushBridge({ initialTokenInfo: IOS_TOKEN });
    const perms = makePermissionsAdapter({ granted: true, status: 'granted' });
    let phase: 'needs_reregister' | 'active_then_404' | 'pruned_missing' = 'needs_reregister';
    let postCount = 0;

    const postMock = jest.fn(async () => {
      postCount += 1;
      return {
        response: { ok: true, status: 201 },
        data: {
          challenge_pending: false,
          relay_instance_id_hash: '11223344'.repeat(8),
          device: {
            id: `mpd_rereg_${postCount}`,
            platform: 'ios',
            app_id: 'com.tumbleweedlabs.outpost',
            device_label: 'Maya iPhone',
            enabled: true,
            os_notifications_enabled: true,
            registration_state: 'active',
            timezone: 'UTC',
            created_at: '2026-12-20T12:00:00Z',
            current: true,
          },
        },
      };
    });

    const apiClient = {
      GET: jest.fn(async () => {
        if (phase === 'needs_reregister') {
          return {
            response: { ok: true, status: 200 },
            data: {
              items: [
                {
                  id: 'mpd_old',
                  kind: 'ios',
                  device_label: 'Maya iPhone',
                  current: true,
                  enabled: true,
                  os_notifications_enabled: true,
                  registration_state: 'needs_reregister',
                  timezone: 'UTC',
                  created_at: '2026-10-01T00:00:00Z',
                },
              ],
              mobile_push_enabled: true,
              mobile_push_revoked: false,
              web_push_enabled: false,
            },
          };
        }
        if (phase === 'active_then_404') {
          return {
            response: { ok: true, status: 200 },
            data: {
              items: [
                {
                  id: 'mpd_rereg_1',
                  kind: 'ios',
                  device_label: 'Maya iPhone',
                  current: true,
                  enabled: true,
                  os_notifications_enabled: true,
                  registration_state: 'active',
                  timezone: 'UTC',
                  created_at: '2026-12-20T12:00:00Z',
                },
              ],
              mobile_push_enabled: true,
              mobile_push_revoked: false,
              web_push_enabled: false,
            },
          };
        }
        // Pruned after 90 days -> current device missing from GET /api/v1/push/devices
        return {
          response: { ok: true, status: 200 },
          data: {
            items: [],
            mobile_push_enabled: true,
            mobile_push_revoked: false,
            web_push_enabled: false,
          },
        };
      }),
      POST: postMock,
      PATCH: jest.fn(async () => ({
        response: { ok: false, status: 404 },
        error: { status: 404, title: 'Not Found' },
      })),
    } as unknown as OutpostApiClient;

    const fakeClock = createFakeClock('2026-12-20T12:00:00Z');
    const manager = createPushManager({
      getApiClient: () => apiClient,
      pushBridge,
      permissionsAdapter: perms.adapter,
      getCapabilities: () => makeCapabilities({ mobilePush: true }),
      getAppId: () => 'com.tumbleweedlabs.outpost',
      getDeviceLabel: () => 'Maya iPhone',
      getTimeZone: () => 'UTC',
      clock: fakeClock,
    });

    // 1. needs_reregister triggers automatic re-registration.
    await manager.start();
    expect(postMock).toHaveBeenCalledTimes(1);
    expect(manager.getSnapshot().deviceId).toBe('mpd_rereg_1');
    expect(manager.getSnapshot().remotePushActive).toBe(true);

    // 2. PATCH 404 during foreground check-in triggers automatic re-registration.
    phase = 'active_then_404';
    await manager.onForegroundResume();
    expect(postMock).toHaveBeenCalledTimes(2);
    expect(manager.getSnapshot().deviceId).toBe('mpd_rereg_2');

    // 3. Missing device row after 90-day inactivity prune triggers automatic re-registration.
    fakeClock.advanceMs(90 * 24 * 60 * 60 * 1_000);
    phase = 'pruned_missing';
    await manager.onForegroundResume();
    expect(postMock).toHaveBeenCalledTimes(3);
    expect(manager.getSnapshot().deviceId).toBe('mpd_rereg_3');

    manager.dispose();
  });

  it('invokes native sweepDelivered on launch, foreground resume, and reconnect', async () => {
    const sweepSpy = jest.fn<SweepDeliveredResult, []>(() => ({
      status: 'ok',
      checkedCount: 1,
      removedCount: 1,
      badge: 0,
    }));
    const pushBridge = createMemoryOutpostPushBridge({
      initialTokenInfo: IOS_TOKEN,
      onSweepDelivered: sweepSpy,
    });
    const perms = makePermissionsAdapter({ granted: false, status: 'undetermined' });

    const apiClient = {
      GET: jest.fn(async () => ({
        response: { ok: true, status: 200 },
        data: {
          items: [],
          mobile_push_enabled: false,
          mobile_push_revoked: false,
          web_push_enabled: false,
        },
      })),
      POST: jest.fn(),
      PATCH: jest.fn(),
    } as unknown as OutpostApiClient;

    const manager = createPushManager({
      getApiClient: () => apiClient,
      pushBridge,
      permissionsAdapter: perms.adapter,
      getCapabilities: () => makeCapabilities({ mobilePush: false }),
      getAppId: () => 'com.tumbleweedlabs.outpost',
      getDeviceLabel: () => 'Maya iPhone',
      getTimeZone: () => 'UTC',
    });

    await manager.start();
    expect(sweepSpy).toHaveBeenCalledTimes(1);

    await manager.onForegroundResume();
    expect(sweepSpy).toHaveBeenCalledTimes(2);

    await manager.onReconnect();
    expect(sweepSpy).toHaveBeenCalledTimes(3);

    manager.dispose();
  });

  it('handles older servers lacking mobile_push capability, disabled Instances, and revoked Instances cleanly for #1183 and #1184', async () => {
    const pushBridge = createMemoryOutpostPushBridge({ initialTokenInfo: IOS_TOKEN });
    const perms = makePermissionsAdapter({ granted: true, status: 'granted' });
    const getMock = jest.fn();
    const postMock = jest.fn();

    const apiClient = {
      GET: getMock,
      POST: postMock,
      PATCH: jest.fn(),
    } as unknown as OutpostApiClient;

    // 1. Server without mobile_push capability (ADR-0037) -> never hits /api/v1/push/devices.
    const oldServerManager = createPushManager({
      getApiClient: () => apiClient,
      pushBridge,
      permissionsAdapter: perms.adapter,
      getCapabilities: () => makeCapabilities({ capabilities: ['mobile_oauth'] }),
      getAppId: () => 'com.tumbleweedlabs.outpost',
      getDeviceLabel: () => 'Maya iPhone',
      getTimeZone: () => 'UTC',
    });

    await oldServerManager.start();
    expect(getMock).not.toHaveBeenCalled();
    expect(postMock).not.toHaveBeenCalled();
    expect(oldServerManager.getSnapshot()).toMatchObject({
      instancePushStatus: 'server_unsupported',
      remotePushActive: false,
    });
    oldServerManager.dispose();

    // 2. Revoked Instance -> marks status 'revoked', clears pending challenge, never registers.
    await pushBridge.setPendingChallengeContext({
      deviceId: 'mpd_stale',
      instanceIdHash: 'aa'.repeat(32),
      deviceToken: IOS_TOKEN.token,
    });
    getMock.mockResolvedValueOnce({
      response: { ok: true, status: 200 },
      data: {
        items: [],
        mobile_push_enabled: false,
        mobile_push_revoked: true,
        web_push_enabled: false,
      },
    });
    const revokedManager = createPushManager({
      getApiClient: () => apiClient,
      pushBridge,
      permissionsAdapter: perms.adapter,
      getCapabilities: () => makeCapabilities({ mobilePush: false }),
      getAppId: () => 'com.tumbleweedlabs.outpost',
      getDeviceLabel: () => 'Maya iPhone',
      getTimeZone: () => 'UTC',
    });

    await revokedManager.start();
    expect(postMock).not.toHaveBeenCalled();
    expect(revokedManager.getSnapshot()).toMatchObject({
      instancePushStatus: 'revoked',
      remotePushActive: false,
    });
    expect(pushBridge.getPendingChallengeContextSnapshot()).toBeNull();
    revokedManager.dispose();
  });

  it('supports contextual requestOsPermission and setDeviceEnabled for NotificationsSettingsScreen (#1184)', async () => {
    const pushBridge = createMemoryOutpostPushBridge({ initialTokenInfo: IOS_TOKEN });
    const perms = makePermissionsAdapter({ granted: false, status: 'undetermined', canAskAgain: true });
    perms.requestPermissionsAsync.mockImplementation(async () => {
      const granted = { granted: true, status: 'granted', canAskAgain: false };
      perms.setCurrent(granted);
      return granted;
    });

    let deviceEnabled = true;
    const apiClient = {
      GET: jest.fn(async () => ({
        response: { ok: true, status: 200 },
        data: {
          items: [],
          mobile_push_enabled: true,
          mobile_push_revoked: false,
          web_push_enabled: false,
        },
      })),
      POST: jest.fn(async () => ({
        response: { ok: true, status: 201 },
        data: {
          challenge_pending: false,
          relay_instance_id_hash: 'ff'.repeat(32),
          device: {
            id: 'mpd_ctx_1',
            platform: 'ios',
            app_id: 'com.tumbleweedlabs.outpost',
            device_label: 'Maya iPhone',
            enabled: deviceEnabled,
            os_notifications_enabled: true,
            registration_state: 'active',
            timezone: 'UTC',
            created_at: '2026-12-20T12:00:00Z',
            current: true,
          },
        },
      })),
      PATCH: jest.fn(async (_path: string, init?: { body?: { enabled?: boolean } }) => {
        if (typeof init?.body?.enabled === 'boolean') {
          deviceEnabled = init.body.enabled;
        }
        return {
          response: { ok: true, status: 200 },
          data: {
            id: 'mpd_ctx_1',
            platform: 'ios',
            app_id: 'com.tumbleweedlabs.outpost',
            device_label: 'Maya iPhone',
            enabled: deviceEnabled,
            os_notifications_enabled: true,
            registration_state: 'active',
            timezone: 'UTC',
            created_at: '2026-12-20T12:00:00Z',
            current: true,
          },
        };
      }),
    } as unknown as OutpostApiClient;

    let persisted: PersistedPushManagerRecord | null = {
      postSignInPermissionPrompted: true,
    };
    const persistence: PushManagerPersistence = {
      read: jest.fn(async () => persisted),
      write: jest.fn(async (record) => {
        persisted = record;
      }),
    };

    const manager = createPushManager({
      getApiClient: () => apiClient,
      pushBridge,
      permissionsAdapter: perms.adapter,
      persistence,
      getCapabilities: () => makeCapabilities({ mobilePush: true }),
      getAppId: () => 'com.tumbleweedlabs.outpost',
      getDeviceLabel: () => 'Maya iPhone',
      getTimeZone: () => 'UTC',
    });

    // Launch with undetermined OS permission after one-time prompt already ran -> does NOT prompt or register.
    await manager.start();
    expect(perms.requestPermissionsAsync).not.toHaveBeenCalled();
    expect(manager.getSnapshot().registrationState).toBe('unregistered');
    expect(manager.getSnapshot().remotePushActive).toBe(false);

    // Explicit contextual grant from Settings -> prompts, gets granted, and registers automatically.
    const nextPerm = await manager.requestOsPermission();
    expect(nextPerm).toBe('granted');
    expect(perms.requestPermissionsAsync).toHaveBeenCalledTimes(1);
    expect(manager.getSnapshot()).toMatchObject({
      osPermission: 'granted',
      registrationState: 'active',
      deviceId: 'mpd_ctx_1',
      remotePushActive: true,
    });

    // Turning off per-device toggle calls PATCH and drops remotePushActive to false.
    await manager.setDeviceEnabled(false);
    expect(manager.getSnapshot()).toMatchObject({
      deviceEnabled: false,
      remotePushActive: false,
    });

    manager.dispose();
  });

  it('registers Android devices without apns_environment, handles token rotation, records push arrival, and recovers cleanly from transient network errors without blocking sign-in', async () => {
    const androidToken1: PushTokenInfo = {
      platform: 'android',
      token: 'fcm-token-1',
      apnsEnvironment: null,
    };
    const pushBridge = createMemoryOutpostPushBridge({ initialTokenInfo: androidToken1 });
    const perms = makePermissionsAdapter({ granted: true, status: 'granted' });

    let failFirstPost = true;
    let activeDeviceRegistered = false;
    const postBodies: Record<string, unknown>[] = [];

    const apiClient = {
      GET: jest.fn(async () => ({
        response: { ok: true, status: 200 },
        data: {
          items: activeDeviceRegistered
            ? [
                {
                  id: 'mpd_and_1',
                  kind: 'android',
                  device_label: 'Pixel 9',
                  current: true,
                  enabled: true,
                  os_notifications_enabled: true,
                  registration_state: 'active',
                  timezone: 'America/Chicago',
                  created_at: '2026-12-20T12:00:00Z',
                },
              ]
            : [],
          mobile_push_enabled: true,
          mobile_push_revoked: false,
          web_push_enabled: false,
        },
      })),
      POST: jest.fn(async (_path: string, init?: { body?: Record<string, unknown> }) => {
        if (failFirstPost) {
          failFirstPost = false;
          throw new Error('Network unreachable');
        }
        if (init?.body) {
          postBodies.push(init.body);
        }
        activeDeviceRegistered = true;
        return {
          response: { ok: true, status: 201 },
          data: {
            challenge_pending: false,
            relay_instance_id_hash: 'ee'.repeat(32),
            device: {
              id: 'mpd_and_1',
              platform: 'android',
              app_id: 'com.tumbleweedlabs.outpost',
              device_label: 'Pixel 9',
              enabled: true,
              os_notifications_enabled: true,
              registration_state: 'active',
              timezone: 'America/Chicago',
              created_at: '2026-12-20T12:00:00Z',
              current: true,
            },
          },
        };
      }),
      PATCH: jest.fn(),
    } as unknown as OutpostApiClient;

    const manager = createPushManager({
      getApiClient: () => apiClient,
      pushBridge,
      permissionsAdapter: perms.adapter,
      getCapabilities: () => makeCapabilities({ mobilePush: true }),
      getAppId: () => 'com.tumbleweedlabs.outpost',
      getDeviceLabel: () => 'Pixel 9',
      getTimeZone: () => 'America/Chicago',
    });

    // First launch fails transiently without throwing or blocking.
    await expect(manager.start()).resolves.toMatchObject({
      initialized: true,
      lastError: 'Network unreachable',
      remotePushActive: false,
    });

    // Reconnect succeeds and omits apns_environment for Android.
    await manager.onReconnect();
    expect(postBodies).toHaveLength(1);
    expect(postBodies[0]).not.toHaveProperty('apns_environment');
    expect(postBodies[0]?.platform).toBe('android');
    expect(postBodies[0]?.device_token).toBe('fcm-token-1');
    expect(manager.getSnapshot().remotePushActive).toBe(true);

    // Token rotation triggers automatic re-registration on next foreground check-in.
    pushBridge.setTokenInfo({
      platform: 'android',
      token: 'fcm-token-2',
      apnsEnvironment: null,
    });
    await manager.onForegroundResume();
    expect(postBodies).toHaveLength(2);
    expect(postBodies[1]?.device_token).toBe('fcm-token-2');
    expect((postBodies[1]?.key_counter as number) > (postBodies[0]?.key_counter as number)).toBe(
      true,
    );

    // Recording push arrival updates lastPushAt immediately.
    manager.recordPushArrived('2026-12-20T12:34:56Z');
    expect(manager.getSnapshot().lastPushAt).toBe('2026-12-20T12:34:56Z');

    manager.dispose();
  });

  it('handles 403 mobile_push_disabled and 409 instance_revoked responses from POST gracefully', async () => {
    const pushBridge = createMemoryOutpostPushBridge({ initialTokenInfo: IOS_TOKEN });
    const perms = makePermissionsAdapter({ granted: true, status: 'granted' });
    let nextPostStatus: 403 | 409 = 403;

    const apiClient = {
      GET: jest.fn(async () => ({
        response: { ok: true, status: 200 },
        data: {
          items: [],
          mobile_push_enabled: true,
          mobile_push_revoked: false,
          web_push_enabled: false,
        },
      })),
      POST: jest.fn(async () => ({
        response: { ok: false, status: nextPostStatus },
        error: {
          status: nextPostStatus,
          code: nextPostStatus === 403 ? 'mobile_push_disabled' : 'instance_revoked',
        },
      })),
      PATCH: jest.fn(),
    } as unknown as OutpostApiClient;

    const manager = createPushManager({
      getApiClient: () => apiClient,
      pushBridge,
      permissionsAdapter: perms.adapter,
      getCapabilities: () => makeCapabilities({ mobilePush: true }),
      getAppId: () => 'com.tumbleweedlabs.outpost',
      getDeviceLabel: () => 'Maya iPhone',
      getTimeZone: () => 'UTC',
    });

    await manager.start();
    expect(manager.getSnapshot()).toMatchObject({
      instancePushStatus: 'disabled',
      remotePushActive: false,
    });

    nextPostStatus = 409;
    await manager.registerOrRetry();
    expect(manager.getSnapshot()).toMatchObject({
      instancePushStatus: 'revoked',
      remotePushCoverage: 'inactive',
      remotePushActive: false,
    });

    manager.dispose();
  });

  it('distinguishes 409 stale_key_counter/needs_reregister, 403 mobile_oauth_required, 410 device_unregistered, and 429 rate_limited without misclassifying Instance status (M1/L3)', async () => {
    const pushBridge = createMemoryOutpostPushBridge({ initialTokenInfo: IOS_TOKEN });
    const perms = makePermissionsAdapter({ granted: true, status: 'granted' });
    let nextError: { readonly status: number; readonly code: string } = {
      status: 409,
      code: 'stale_key_counter',
    };

    const apiClient = {
      GET: jest.fn(async () => ({
        response: { ok: true, status: 200 },
        data: {
          items: [],
          mobile_push_enabled: true,
          mobile_push_revoked: false,
          web_push_enabled: false,
        },
      })),
      POST: jest.fn(async () => ({
        response: { ok: false, status: nextError.status },
        error: { status: nextError.status, code: nextError.code },
      })),
      PATCH: jest.fn(),
    } as unknown as OutpostApiClient;

    const manager = createPushManager({
      getApiClient: () => apiClient,
      pushBridge,
      permissionsAdapter: perms.adapter,
      getCapabilities: () => makeCapabilities({ mobilePush: true }),
      getAppId: () => 'com.tumbleweedlabs.outpost',
      getDeviceLabel: () => 'Maya iPhone',
      getTimeZone: () => 'UTC',
    });

    await manager.start();
    expect(manager.getSnapshot().instancePushStatus).toBe('enabled');

    nextError = { status: 409, code: 'needs_reregister' };
    await manager.registerOrRetry();
    expect(manager.getSnapshot()).toMatchObject({
      instancePushStatus: 'enabled',
      registrationState: 'needs_reregister',
    });

    nextError = { status: 403, code: 'mobile_oauth_required' };
    await manager.registerOrRetry();
    expect(manager.getSnapshot().instancePushStatus).toBe('enabled');

    nextError = { status: 410, code: 'device_unregistered' };
    await manager.registerOrRetry();
    expect(manager.getSnapshot()).toMatchObject({
      instancePushStatus: 'enabled',
      registrationState: 'unregistered',
      deviceId: null,
    });

    nextError = { status: 429, code: 'rate_limited' };
    await manager.registerOrRetry();
    expect(manager.getSnapshot().instancePushStatus).toBe('enabled');
    expect(manager.getSnapshot().lastError).toMatch(/rate limited/i);

    manager.dispose();
  });

  it('keeps remotePushCoverage unknown on launch/transient failure/pending and preserves persisted active coverage & cold-start token rotation across restarts (H1/M8)', async () => {
    const persistedRef: { current: PersistedPushManagerRecord | null } = { current: null };
    const persistence: PushManagerPersistence = {
      read: jest.fn(async () => persistedRef.current),
      write: jest.fn(async (record) => {
        persistedRef.current = record;
      }),
    };

    const pushBridge1 = createMemoryOutpostPushBridge({ initialTokenInfo: IOS_TOKEN });
    const perms = makePermissionsAdapter({ granted: true, status: 'granted' });

    const api1 = {
      GET: jest.fn(async () => ({
        response: { ok: true, status: 200 },
        data: {
          items: [],
          mobile_push_enabled: true,
          mobile_push_revoked: false,
          web_push_enabled: false,
        },
      })),
      POST: jest.fn(async () => ({
        response: { ok: true, status: 201 },
        data: {
          challenge_pending: false,
          relay_instance_id_hash: 'bb'.repeat(32),
          device: {
            id: 'mpd_persist_1',
            platform: 'ios',
            app_id: 'com.tumbleweedlabs.outpost',
            device_label: 'Maya iPhone',
            enabled: true,
            os_notifications_enabled: true,
            registration_state: 'active',
            timezone: 'UTC',
            created_at: '2026-12-20T10:00:00Z',
            current: true,
          },
        },
      })),
      PATCH: jest.fn(),
    } as unknown as OutpostApiClient;

    const manager1 = createPushManager({
      getApiClient: () => api1,
      pushBridge: pushBridge1,
      permissionsAdapter: perms.adapter,
      persistence,
      getCapabilities: () => makeCapabilities({ mobilePush: true }),
      getAppId: () => 'com.tumbleweedlabs.outpost',
      getDeviceLabel: () => 'Maya iPhone',
      getTimeZone: () => 'UTC',
    });

    // Before launch settles, coverage MUST be 'unknown' so #1183 never schedules prematurely.
    expect(manager1.getSnapshot().remotePushCoverage).toBe('unknown');
    await manager1.start();
    expect(manager1.getSnapshot().remotePushCoverage).toBe('active');
    expect(persistedRef.current?.lastKnownCoverage).toBe('active');
    expect(persistedRef.current?.lastRegisteredTokenHash).toBeTruthy();
    manager1.dispose();

    // Cold restart while offline: persisted 'active' coverage is preserved so #1183
    // does NOT schedule duplicate local reminders during an outage.
    const offlineApi = {
      GET: jest.fn(async () => {
        throw new Error('Offline');
      }),
      POST: jest.fn(),
      PATCH: jest.fn(),
    } as unknown as OutpostApiClient;

    const managerOffline = createPushManager({
      getApiClient: () => offlineApi,
      pushBridge: createMemoryOutpostPushBridge({ initialTokenInfo: IOS_TOKEN }),
      permissionsAdapter: perms.adapter,
      persistence,
      getCapabilities: () => makeCapabilities({ mobilePush: true }),
      getAppId: () => 'com.tumbleweedlabs.outpost',
      getDeviceLabel: () => 'Maya iPhone',
      getTimeZone: () => 'UTC',
    });

    await managerOffline.start();
    expect(managerOffline.getSnapshot().remotePushCoverage).toBe('active');
    managerOffline.dispose();

    // Cold restart after APNs/FCM token rotated while app was killed -> detects hash mismatch and re-registers!
    const rotatedToken: PushTokenInfo = {
      platform: 'ios',
      token: 'rotated-apns-token-after-cold-start',
      apnsEnvironment: 'production',
    };
    const reregisterPost = jest.fn(async () => ({
      response: { ok: true, status: 201 },
      data: {
        challenge_pending: false,
        relay_instance_id_hash: 'bb'.repeat(32),
        device: {
          id: 'mpd_persist_1',
          platform: 'ios',
          app_id: 'com.tumbleweedlabs.outpost',
          device_label: 'Maya iPhone',
          enabled: true,
          os_notifications_enabled: true,
          registration_state: 'active',
          timezone: 'UTC',
          created_at: '2026-12-20T10:00:00Z',
          current: true,
        },
      },
    }));
    const rotatedApi = {
      GET: jest.fn(async () => ({
        response: { ok: true, status: 200 },
        data: {
          items: [
            {
              id: 'mpd_persist_1',
              kind: 'ios',
              device_label: 'Maya iPhone',
              current: true,
              enabled: true,
              os_notifications_enabled: true,
              registration_state: 'active',
              timezone: 'UTC',
              created_at: '2026-12-20T10:00:00Z',
            },
          ],
          mobile_push_enabled: true,
          mobile_push_revoked: false,
          web_push_enabled: false,
        },
      })),
      POST: reregisterPost,
      PATCH: jest.fn(),
    } as unknown as OutpostApiClient;

    const managerRotated = createPushManager({
      getApiClient: () => rotatedApi,
      pushBridge: createMemoryOutpostPushBridge({ initialTokenInfo: rotatedToken }),
      permissionsAdapter: perms.adapter,
      persistence,
      getCapabilities: () => makeCapabilities({ mobilePush: true }),
      getAppId: () => 'com.tumbleweedlabs.outpost',
      getDeviceLabel: () => 'Maya iPhone',
      getTimeZone: () => 'UTC',
    });

    await managerRotated.start();
    expect(reregisterPost).toHaveBeenCalledTimes(1);
    managerRotated.dispose();
  });

  it('on brand-new Android registration returning challenge_pending, persists PendingChallengeContext once without issuing a redundant second POST now that Android buffers early challenges (#1328)', async () => {
    const androidToken: PushTokenInfo = {
      platform: 'android',
      token: 'fcm-fresh-device-token',
      apnsEnvironment: null,
    };
    const pushBridge = createMemoryOutpostPushBridge({ initialTokenInfo: androidToken });
    const perms = makePermissionsAdapter({ granted: true, status: 'granted' });
    const events: string[] = [];

    const origSetPending = pushBridge.setPendingChallengeContext.bind(pushBridge);
    pushBridge.setPendingChallengeContext = async (ctx) => {
      events.push(ctx ? `setPending:${ctx.deviceId}` : 'clearPending');
      await origSetPending(ctx);
    };

    const apiClient = {
      GET: jest.fn(async () => ({
        response: { ok: true, status: 200 },
        data: {
          items: [],
          mobile_push_enabled: true,
          mobile_push_revoked: false,
          web_push_enabled: false,
        },
      })),
      POST: jest.fn(async () => {
        events.push('POST');
        return {
          response: { ok: true, status: 201 },
          data: {
            challenge_pending: true,
            relay_instance_id_hash: 'cc'.repeat(32),
            device: {
              id: 'mpd_and_fresh',
              platform: 'android',
              app_id: 'com.tumbleweedlabs.outpost',
              device_label: 'Pixel 9',
              enabled: true,
              os_notifications_enabled: true,
              registration_state: 'pending',
              timezone: 'UTC',
              created_at: '2026-12-20T10:00:00Z',
              current: true,
            },
          },
        };
      }),
      PATCH: jest.fn(),
    } as unknown as OutpostApiClient;

    const manager = createPushManager({
      getApiClient: () => apiClient,
      pushBridge,
      permissionsAdapter: perms.adapter,
      getCapabilities: () => makeCapabilities({ mobilePush: true }),
      getAppId: () => 'com.tumbleweedlabs.outpost',
      getDeviceLabel: () => 'Pixel 9',
      getTimeZone: () => 'UTC',
      clock: createFakeClock(),
    });

    await manager.start();
    // Single POST returns deviceId + instanceHash -> sets context once so Android's
    // native early-challenge buffer replays any challenge that beat the HTTP response.
    expect(events).toEqual(['POST', 'setPending:mpd_and_fresh']);
    expect(manager.getSnapshot().remotePushCoverage).toBe('unknown');

    manager.dispose();
  });

  it('serializes concurrent setDeviceEnabled and check-ins and lets all queued check-in callers await the follow-up pass (M2/L1)', async () => {
    const pushBridge = createMemoryOutpostPushBridge({ initialTokenInfo: IOS_TOKEN });
    const perms = makePermissionsAdapter({ granted: true, status: 'granted' });
    let releaseFirstGet!: () => void;
    const firstGetGate = new Promise<void>((resolve) => {
      releaseFirstGet = resolve;
    });
    let getCount = 0;
    let enabledOnServer = true;

    const apiClient = {
      GET: jest.fn(async () => {
        getCount += 1;
        if (getCount === 1) {
          await firstGetGate;
        }
        return {
          response: { ok: true, status: 200 },
          data: {
            items: [
              {
                id: 'mpd_serial_1',
                kind: 'ios',
                device_label: 'Maya iPhone',
                current: true,
                enabled: enabledOnServer,
                os_notifications_enabled: true,
                registration_state: 'active',
                timezone: 'UTC',
                created_at: '2026-12-20T10:00:00Z',
              },
            ],
            mobile_push_enabled: true,
            mobile_push_revoked: false,
            web_push_enabled: false,
          },
        };
      }),
      POST: jest.fn(),
      PATCH: jest.fn(async (_path: string, init?: { body?: { enabled?: boolean } }) => {
        if (typeof init?.body?.enabled === 'boolean') {
          enabledOnServer = init.body.enabled;
        }
        return {
          response: { ok: true, status: 200 },
          data: {
            id: 'mpd_serial_1',
            platform: 'ios',
            app_id: 'com.tumbleweedlabs.outpost',
            device_label: 'Maya iPhone',
            enabled: enabledOnServer,
            os_notifications_enabled: true,
            registration_state: 'active',
            timezone: 'UTC',
            created_at: '2026-12-20T10:00:00Z',
            current: true,
          },
        };
      }),
    } as unknown as OutpostApiClient;

    const manager = createPushManager({
      getApiClient: () => apiClient,
      pushBridge,
      permissionsAdapter: perms.adapter,
      getCapabilities: () => makeCapabilities({ mobilePush: true }),
      getAppId: () => 'com.tumbleweedlabs.outpost',
      getDeviceLabel: () => 'Maya iPhone',
      getTimeZone: () => 'UTC',
    });

    const pStart = manager.start();
    const pToggle = manager.setDeviceEnabled(false);
    const pWaiter1 = manager.registerOrRetry();
    const pWaiter2 = manager.refreshStatus();

    releaseFirstGet();
    const [, toggleState, waiter1State, waiter2State] = await Promise.all([
      pStart,
      pToggle,
      pWaiter1,
      pWaiter2,
    ]);

    expect(toggleState.deviceEnabled).toBe(false);
    expect(waiter1State.deviceEnabled).toBe(false);
    expect(waiter2State.deviceEnabled).toBe(false);
    expect(manager.getSnapshot().deviceEnabled).toBe(false);
    expect(manager.getSnapshot().busy).toBe(false);

    manager.dispose();
  });

  describe('one-time post-sign-in OS permission prompt (Spec #1)', () => {
    it('prompts once when features.mobile_push === true and OS permission is undetermined, persists the flag, and registers immediately if granted', async () => {
      const persistedRef: { current: PersistedPushManagerRecord | null } = { current: null };
      const persistence: PushManagerPersistence = {
        read: jest.fn(async () => persistedRef.current),
        write: jest.fn(async (record) => {
          persistedRef.current = record;
        }),
      };

      const pushBridge = createMemoryOutpostPushBridge({ initialTokenInfo: IOS_TOKEN });
      const perms = makePermissionsAdapter({
        granted: false,
        status: 'undetermined',
        canAskAgain: true,
      });
      perms.requestPermissionsAsync.mockImplementation(async () => {
        const granted = { granted: true, status: 'granted', canAskAgain: false };
        perms.setCurrent(granted);
        return granted;
      });

      const postMock = jest.fn(async () => ({
        response: { ok: true, status: 201 },
        data: {
          challenge_pending: false,
          relay_instance_id_hash: 'aa'.repeat(32),
          device: {
            id: 'mpd_prompt_grant_1',
            platform: 'ios',
            app_id: 'com.tumbleweedlabs.outpost',
            device_label: 'Maya iPhone',
            enabled: true,
            os_notifications_enabled: true,
            registration_state: 'active',
            timezone: 'UTC',
            created_at: '2026-12-20T12:00:00Z',
            current: true,
          },
        },
      }));

      const apiClient = {
        GET: jest.fn(async () => ({
          response: { ok: true, status: 200 },
          data: {
            items: [],
            mobile_push_enabled: true,
            mobile_push_revoked: false,
            web_push_enabled: false,
          },
        })),
        POST: postMock,
        PATCH: jest.fn(),
      } as unknown as OutpostApiClient;

      const manager = createPushManager({
        getApiClient: () => apiClient,
        pushBridge,
        permissionsAdapter: perms.adapter,
        persistence,
        getCapabilities: () => makeCapabilities({ mobilePush: true }),
        getAppId: () => 'com.tumbleweedlabs.outpost',
        getDeviceLabel: () => 'Maya iPhone',
        getTimeZone: () => 'UTC',
      });

      await manager.start();

      expect(perms.requestPermissionsAsync).toHaveBeenCalledTimes(1);
      expect(persistedRef.current?.postSignInPermissionPrompted).toBe(true);
      expect(postMock).toHaveBeenCalledTimes(1);
      expect(manager.getSnapshot()).toMatchObject({
        osPermission: 'granted',
        osNotificationsEnabled: true,
        registrationState: 'active',
        deviceId: 'mpd_prompt_grant_1',
        remotePushCoverage: 'active',
        remotePushActive: true,
      });

      manager.dispose();
    });

    it('persists the prompted flag and does NOT re-prompt on subsequent check-ins or cold restarts if denied', async () => {
      const persistedRef: { current: PersistedPushManagerRecord | null } = { current: null };
      const persistence: PushManagerPersistence = {
        read: jest.fn(async () => persistedRef.current),
        write: jest.fn(async (record) => {
          persistedRef.current = record;
        }),
      };

      const pushBridge = createMemoryOutpostPushBridge({ initialTokenInfo: IOS_TOKEN });
      const perms = makePermissionsAdapter({
        granted: false,
        status: 'undetermined',
        canAskAgain: true,
      });
      perms.requestPermissionsAsync.mockImplementation(async () => {
        // Simulate user dismissing/denying (even if OS still reports undetermined on Android < 13 or after dismissal)
        const denied = { granted: false, status: 'undetermined', canAskAgain: true };
        perms.setCurrent(denied);
        return denied;
      });

      const postMock = jest.fn();
      const apiClient = {
        GET: jest.fn(async () => ({
          response: { ok: true, status: 200 },
          data: {
            items: [],
            mobile_push_enabled: true,
            mobile_push_revoked: false,
            web_push_enabled: false,
          },
        })),
        POST: postMock,
        PATCH: jest.fn(),
      } as unknown as OutpostApiClient;

      const manager1 = createPushManager({
        getApiClient: () => apiClient,
        pushBridge,
        permissionsAdapter: perms.adapter,
        persistence,
        getCapabilities: () => makeCapabilities({ mobilePush: true }),
        getAppId: () => 'com.tumbleweedlabs.outpost',
        getDeviceLabel: () => 'Maya iPhone',
        getTimeZone: () => 'UTC',
      });

      await manager1.start();
      expect(perms.requestPermissionsAsync).toHaveBeenCalledTimes(1);
      expect(persistedRef.current?.postSignInPermissionPrompted).toBe(true);
      expect(postMock).not.toHaveBeenCalled();

      // Subsequent foreground & reconnect check-ins must never re-prompt.
      await manager1.onForegroundResume();
      await manager1.onReconnect();
      expect(perms.requestPermissionsAsync).toHaveBeenCalledTimes(1);
      manager1.dispose();

      // Cold restart reading durable.db persistence must also NOT re-prompt.
      const manager2 = createPushManager({
        getApiClient: () => apiClient,
        pushBridge,
        permissionsAdapter: perms.adapter,
        persistence,
        getCapabilities: () => makeCapabilities({ mobilePush: true }),
        getAppId: () => 'com.tumbleweedlabs.outpost',
        getDeviceLabel: () => 'Maya iPhone',
        getTimeZone: () => 'UTC',
      });

      await manager2.start();
      expect(perms.requestPermissionsAsync).toHaveBeenCalledTimes(1);
      expect(postMock).not.toHaveBeenCalled();
      manager2.dispose();
    });

    it('does NOT prompt when features.mobile_push === false or server lacks mobile_push capability', async () => {
      const pushBridge = createMemoryOutpostPushBridge({ initialTokenInfo: IOS_TOKEN });
      const perms = makePermissionsAdapter({
        granted: false,
        status: 'undetermined',
        canAskAgain: true,
      });

      const apiClient = {
        GET: jest.fn(async () => ({
          response: { ok: true, status: 200 },
          data: {
            items: [],
            mobile_push_enabled: false,
            mobile_push_revoked: false,
            web_push_enabled: false,
          },
        })),
        POST: jest.fn(),
        PATCH: jest.fn(),
      } as unknown as OutpostApiClient;

      // Case 1: features.mobile_push === false
      const disabledManager = createPushManager({
        getApiClient: () => apiClient,
        pushBridge,
        permissionsAdapter: perms.adapter,
        getCapabilities: () => makeCapabilities({ mobilePush: false }),
        getAppId: () => 'com.tumbleweedlabs.outpost',
        getDeviceLabel: () => 'Maya iPhone',
        getTimeZone: () => 'UTC',
      });
      await disabledManager.start();
      expect(perms.requestPermissionsAsync).not.toHaveBeenCalled();
      disabledManager.dispose();

      // Case 2: server lacks mobile_push capability
      const oldServerManager = createPushManager({
        getApiClient: () => apiClient,
        pushBridge,
        permissionsAdapter: perms.adapter,
        getCapabilities: () => makeCapabilities({ capabilities: ['mobile_oauth'] }),
        getAppId: () => 'com.tumbleweedlabs.outpost',
        getDeviceLabel: () => 'Maya iPhone',
        getTimeZone: () => 'UTC',
      });
      await oldServerManager.start();
      expect(perms.requestPermissionsAsync).not.toHaveBeenCalled();
      oldServerManager.dispose();
    });
  });

  describe('local reminder fallback when native push cannot register (Spec #2)', () => {
    it('resolves remotePushCoverage to inactive when OSS Android build returns null FCM token', async () => {
      const pushBridge = createMemoryOutpostPushBridge({
        available: true,
        initialTokenInfo: null,
      });
      const perms = makePermissionsAdapter({ granted: true, status: 'granted' });
      const postMock = jest.fn();

      const apiClient = {
        GET: jest.fn(async () => ({
          response: { ok: true, status: 200 },
          data: {
            items: [],
            mobile_push_enabled: true,
            mobile_push_revoked: false,
            web_push_enabled: false,
          },
        })),
        POST: postMock,
        PATCH: jest.fn(),
      } as unknown as OutpostApiClient;

      const manager = createPushManager({
        getApiClient: () => apiClient,
        pushBridge,
        permissionsAdapter: perms.adapter,
        getCapabilities: () => makeCapabilities({ mobilePush: true }),
        getAppId: () => 'com.tumbleweedlabs.outpost',
        getDeviceLabel: () => 'OSS Pixel',
        getTimeZone: () => 'UTC',
      });

      // Before first check-in completes, coverage stays 'unknown'.
      expect(manager.getSnapshot().remotePushCoverage).toBe('unknown');

      await manager.start();

      expect(postMock).not.toHaveBeenCalled();
      expect(manager.getSnapshot()).toMatchObject({
        initialized: true,
        instancePushStatus: 'enabled',
        registrationState: 'unregistered',
        remotePushCoverage: 'inactive',
        remotePushActive: false,
      });

      manager.dispose();
    });

    it('resolves remotePushCoverage to inactive when native bridge is unavailable, throws OutpostPushUnavailableError, or server returns 410 device_unregistered', async () => {
      const perms = makePermissionsAdapter({ granted: true, status: 'granted' });
      const baseDevicesGet = jest.fn(async () => ({
        response: { ok: true, status: 200 },
        data: {
          items: [],
          mobile_push_enabled: true,
          mobile_push_revoked: false,
          web_push_enabled: false,
        },
      }));

      // 1. Native bridge unavailable (isAvailable() === false)
      const unavailableBridge = createMemoryOutpostPushBridge({ available: false });
      const mgr1 = createPushManager({
        getApiClient: () =>
          ({ GET: baseDevicesGet, POST: jest.fn(), PATCH: jest.fn() }) as unknown as OutpostApiClient,
        pushBridge: unavailableBridge,
        permissionsAdapter: perms.adapter,
        getCapabilities: () => makeCapabilities({ mobilePush: true }),
      });
      await mgr1.start();
      expect(mgr1.getSnapshot().remotePushCoverage).toBe('inactive');
      mgr1.dispose();

      // 2. Native bridge throws OutpostPushUnavailableError from getPushTokenInfo
      const throwingBridge = createMemoryOutpostPushBridge({ initialTokenInfo: IOS_TOKEN });
      throwingBridge.getPushTokenInfo = jest.fn(async () => {
        throw new OutpostPushUnavailableError('getPushTokenInfo');
      });
      const mgr2 = createPushManager({
        getApiClient: () =>
          ({ GET: baseDevicesGet, POST: jest.fn(), PATCH: jest.fn() }) as unknown as OutpostApiClient,
        pushBridge: throwingBridge,
        permissionsAdapter: perms.adapter,
        getCapabilities: () => makeCapabilities({ mobilePush: true }),
      });
      await mgr2.start();
      expect(mgr2.getSnapshot().remotePushCoverage).toBe('inactive');
      mgr2.dispose();

      // 3. Server returns 410 device_unregistered
      const mgr3 = createPushManager({
        getApiClient: () =>
          ({
            GET: baseDevicesGet,
            POST: jest.fn(async () => ({
              response: { ok: false, status: 410 },
              error: { status: 410, code: 'device_unregistered' },
            })),
            PATCH: jest.fn(),
          }) as unknown as OutpostApiClient,
        pushBridge: createMemoryOutpostPushBridge({ initialTokenInfo: IOS_TOKEN }),
        permissionsAdapter: perms.adapter,
        getCapabilities: () => makeCapabilities({ mobilePush: true }),
      });
      await mgr3.start();
      expect(mgr3.getSnapshot()).toMatchObject({
        instancePushStatus: 'enabled',
        registrationState: 'unregistered',
        remotePushCoverage: 'inactive',
      });
      mgr3.dispose();
    });
  });

  describe('explicit device Remove persistence vs automatic re-registration (Spec #3)', () => {
    it('keeps explicit Remove stuck across foreground check-ins and restarts, and re-registers when re-enabled via setDeviceEnabled(true)', async () => {
      const persistedRef: { current: PersistedPushManagerRecord | null } = { current: null };
      const persistence: PushManagerPersistence = {
        read: jest.fn(async () => persistedRef.current),
        write: jest.fn(async (record) => {
          persistedRef.current = record;
        }),
      };

      const fakeClock = createFakeClock('2026-12-01T10:00:00Z');
      const pushBridge = createMemoryOutpostPushBridge({ initialTokenInfo: IOS_TOKEN });
      const perms = makePermissionsAdapter({ granted: true, status: 'granted' });

      let serverHasDevice = true;
      let currentServerId = 'mpd_initial_1';
      let registerSeq = 1;

      const postMock = jest.fn(async () => {
        registerSeq += 1;
        currentServerId = `mpd_rereg_${registerSeq}`;
        serverHasDevice = true;
        return {
          response: { ok: true, status: 201 },
          data: {
            challenge_pending: false,
            relay_instance_id_hash: 'aa'.repeat(32),
            device: {
              id: currentServerId,
              platform: 'ios',
              app_id: 'com.tumbleweedlabs.outpost',
              device_label: 'Maya iPhone',
              enabled: true,
              os_notifications_enabled: true,
              registration_state: 'active',
              timezone: 'UTC',
              created_at: fakeClock.nowIso(),
              current: true,
            },
          },
        };
      });

      const apiClient = {
        GET: jest.fn(async () => ({
          response: { ok: true, status: 200 },
          data: {
            items: serverHasDevice
              ? [
                  {
                    id: currentServerId,
                    kind: 'ios',
                    device_label: 'Maya iPhone',
                    current: true,
                    enabled: true,
                    os_notifications_enabled: true,
                    registration_state: 'active',
                    timezone: 'UTC',
                    created_at: '2026-12-01T10:00:00Z',
                  },
                ]
              : [],
            mobile_push_enabled: true,
            mobile_push_revoked: false,
            web_push_enabled: false,
          },
        })),
        POST: postMock,
        PATCH: jest.fn(async () => ({
          response: { ok: true, status: 200 },
          data: {
            id: currentServerId,
            platform: 'ios',
            app_id: 'com.tumbleweedlabs.outpost',
            device_label: 'Maya iPhone',
            enabled: true,
            os_notifications_enabled: true,
            registration_state: 'active',
            timezone: 'UTC',
            created_at: '2026-12-01T10:00:00Z',
            current: true,
          },
        })),
      } as unknown as OutpostApiClient;

      const manager1 = createPushManager({
        getApiClient: () => apiClient,
        pushBridge,
        permissionsAdapter: perms.adapter,
        persistence,
        getCapabilities: () => makeCapabilities({ mobilePush: true }),
        getAppId: () => 'com.tumbleweedlabs.outpost',
        getDeviceLabel: () => 'Maya iPhone',
        getTimeZone: () => 'UTC',
        clock: fakeClock,
      });

      // Step 1: Device confirmed active on server -> persists lastConfirmedActiveAt & deviceId.
      await manager1.start();
      expect(manager1.getSnapshot()).toMatchObject({
        deviceId: 'mpd_initial_1',
        registrationState: 'active',
        deviceEnabled: true,
        remotePushActive: true,
      });
      expect(persistedRef.current?.lastConfirmedActiveAt).toBe(fakeClock.now());

      // Step 2: 2 days later (< 85d), user clicks Remove on Web -> row vanishes, token unchanged.
      fakeClock.advanceMs(2 * 24 * 60 * 60 * 1_000);
      serverHasDevice = false;

      await manager1.onForegroundResume();
      expect(postMock).not.toHaveBeenCalled();
      expect(manager1.getSnapshot()).toMatchObject({
        deviceId: null,
        registrationState: 'unregistered',
        deviceEnabled: false,
        remotePushActive: false,
      });
      expect(persistedRef.current?.removedByUser).toBe(true);
      expect(persistedRef.current?.deviceId).toBeNull();

      // Subsequent foreground check-in still respects removal and does NOT auto-re-register.
      fakeClock.advanceMs(1 * 24 * 60 * 60 * 1_000);
      await manager1.onForegroundResume();
      expect(postMock).not.toHaveBeenCalled();
      expect(manager1.getSnapshot().deviceEnabled).toBe(false);
      manager1.dispose();

      // Cold restart still honors persisted removedByUser opt-out.
      const manager2 = createPushManager({
        getApiClient: () => apiClient,
        pushBridge,
        permissionsAdapter: perms.adapter,
        persistence,
        getCapabilities: () => makeCapabilities({ mobilePush: true }),
        getAppId: () => 'com.tumbleweedlabs.outpost',
        getDeviceLabel: () => 'Maya iPhone',
        getTimeZone: () => 'UTC',
        clock: fakeClock,
      });
      await manager2.start();
      expect(postMock).not.toHaveBeenCalled();
      expect(manager2.getSnapshot()).toMatchObject({
        deviceId: null,
        deviceEnabled: false,
        registrationState: 'unregistered',
      });

      // Step 3: User turns notifications back on in Settings -> clears removedByUser & registers fresh!
      await manager2.setDeviceEnabled(true);
      expect(postMock).toHaveBeenCalledTimes(1);
      expect(persistedRef.current?.removedByUser).toBe(false);
      expect(manager2.getSnapshot()).toMatchObject({
        deviceId: 'mpd_rereg_2',
        deviceEnabled: true,
        registrationState: 'active',
        remotePushActive: true,
      });
      manager2.dispose();
    });

    it('still auto-re-registers after 90-day inactivity prune (>= 85 days) and on push token rotation', async () => {
      const persistedRef: { current: PersistedPushManagerRecord | null } = { current: null };
      const persistence: PushManagerPersistence = {
        read: jest.fn(async () => persistedRef.current),
        write: jest.fn(async (record) => {
          persistedRef.current = record;
        }),
      };

      const fakeClock = createFakeClock('2026-09-01T10:00:00Z');
      const pushBridge = createMemoryOutpostPushBridge({ initialTokenInfo: IOS_TOKEN });
      const perms = makePermissionsAdapter({ granted: true, status: 'granted' });

      let serverDeviceId: string | null = 'mpd_base_1';
      let registerCount = 0;

      const postMock = jest.fn(async () => {
        registerCount += 1;
        serverDeviceId = `mpd_auto_${registerCount}`;
        return {
          response: { ok: true, status: 201 },
          data: {
            challenge_pending: false,
            relay_instance_id_hash: 'aa'.repeat(32),
            device: {
              id: serverDeviceId,
              platform: 'ios',
              app_id: 'com.tumbleweedlabs.outpost',
              device_label: 'Maya iPhone',
              enabled: true,
              os_notifications_enabled: true,
              registration_state: 'active',
              timezone: 'UTC',
              created_at: fakeClock.nowIso(),
              current: true,
            },
          },
        };
      });

      const apiClient = {
        GET: jest.fn(async () => ({
          response: { ok: true, status: 200 },
          data: {
            items: serverDeviceId
              ? [
                  {
                    id: serverDeviceId,
                    kind: 'ios',
                    device_label: 'Maya iPhone',
                    current: true,
                    enabled: true,
                    os_notifications_enabled: true,
                    registration_state: 'active',
                    timezone: 'UTC',
                    created_at: '2026-09-01T10:00:00Z',
                  },
                ]
              : [],
            mobile_push_enabled: true,
            mobile_push_revoked: false,
            web_push_enabled: false,
          },
        })),
        POST: postMock,
        PATCH: jest.fn(),
      } as unknown as OutpostApiClient;

      const manager = createPushManager({
        getApiClient: () => apiClient,
        pushBridge,
        permissionsAdapter: perms.adapter,
        persistence,
        getCapabilities: () => makeCapabilities({ mobilePush: true }),
        getAppId: () => 'com.tumbleweedlabs.outpost',
        getDeviceLabel: () => 'Maya iPhone',
        getTimeZone: () => 'UTC',
        clock: fakeClock,
      });

      // Confirm active initially.
      await manager.start();
      expect(manager.getSnapshot().deviceId).toBe('mpd_base_1');

      // Case A: 90-day inactivity prune (>= 85 days) -> row absent with same token auto-re-registers!
      fakeClock.advanceMs(EXPLICIT_REMOVE_WINDOW_MS);
      serverDeviceId = null;
      await manager.onForegroundResume();
      expect(postMock).toHaveBeenCalledTimes(1);
      expect(manager.getSnapshot().deviceId).toBe('mpd_auto_1');
      expect(persistedRef.current?.removedByUser).toBe(false);

      // Case B: Push token rotated while row was absent (e.g. server deleted stale token) within < 85 days -> auto-re-registers!
      fakeClock.advanceMs(24 * 60 * 60 * 1_000);
      serverDeviceId = null;
      pushBridge.setTokenInfo({
        platform: 'ios',
        token: 'brand-new-rotated-apns-token',
        apnsEnvironment: 'production',
      });
      await manager.onForegroundResume();
      expect(postMock).toHaveBeenCalledTimes(2);
      expect(manager.getSnapshot().deviceId).toBe('mpd_auto_2');
      expect(persistedRef.current?.removedByUser).toBe(false);

      manager.dispose();
    });

    it('round-trips lastConfirmedActiveAt, removedByUser, and postSignInPermissionPrompted through createDurablePushManagerPersistence', async () => {
      const rows = new Map<string, string>();
      const fakeDurableStore = {
        db: {
          getFirst: jest.fn(async (_sql: string, params?: readonly unknown[]) => {
            const key = String(params?.[0] ?? '');
            const value = rows.get(key);
            return value !== undefined ? { value_json: value } : null;
          }),
          run: jest.fn(async (_sql: string, params?: readonly unknown[]) => {
            const key = String(params?.[0] ?? '');
            const value = String(params?.[1] ?? '');
            rows.set(key, value);
          }),
        },
      } as unknown as DurableStore;

      const persistence = createDurablePushManagerPersistence(
        fakeDurableStore,
        () => '2026-12-20T12:00:00Z',
      );
      expect(await persistence.read()).toBeNull();

      const record: PersistedPushManagerRecord = {
        deviceId: 'mpd_durable_1',
        relayInstanceIdHash: 'ab'.repeat(32),
        lastRegisteredTokenHash: 'cd'.repeat(32),
        lastKnownCoverage: 'inactive',
        lastConfirmedActiveAt: 1_797_768_000_000,
        removedByUser: true,
        postSignInPermissionPrompted: true,
      };
      await persistence.write(record);

      expect(rows.has(PUSH_MANAGER_PERSISTENCE_KEY)).toBe(true);
      expect(await persistence.read()).toEqual(record);
    });

    it('classifies Android 13+ never-asked denied+canAskAgain=true as undetermined while preserving denied for canAskAgain=false or undefined', async () => {
      expect(
        classifyPermissionSnapshot({ granted: false, status: 'denied', canAskAgain: true }),
      ).toBe('undetermined');
      expect(
        classifyPermissionSnapshot({ granted: false, status: 'denied', canAskAgain: false }),
      ).toBe('denied');
      expect(
        classifyPermissionSnapshot({ granted: false, status: 'denied', canAskAgain: undefined }),
      ).toBe('denied');
      expect(
        classifyPermissionSnapshot({ granted: false, status: 'undetermined', canAskAgain: false }),
      ).toBe('denied');
      expect(
        classifyPermissionSnapshot({ granted: false, status: 'undetermined', canAskAgain: true }),
      ).toBe('undetermined');
      expect(
        classifyPermissionSnapshot({ granted: false, status: 'unavailable', canAskAgain: false }),
      ).toBe('unknown');
      expect(classifyPermissionSnapshot({ granted: true, status: 'granted' })).toBe('granted');

      // Fresh Android 13+ install: getPermissionsAsync returns denied + canAskAgain: true,
      // so start() treats it as undetermined and prompts once post-sign-in when mobile push is on.
      const pushBridge = createMemoryOutpostPushBridge({
        initialTokenInfo: { platform: 'android', token: 'fcm-token-1', apnsEnvironment: null },
      });
      const perms = makePermissionsAdapter({
        granted: false,
        status: 'denied',
        canAskAgain: true,
      });
      perms.requestPermissionsAsync.mockImplementation(async () => {
        const next = { granted: true, status: 'granted', canAskAgain: false };
        perms.setCurrent(next);
        return next;
      });
      const apiClient = {
        GET: jest.fn(async (routePath: string) => {
          if (routePath === '/api/v1/push/devices') {
            return {
              response: { ok: true, status: 200 },
              data: {
                items: [],
                mobile_push_enabled: true,
                mobile_push_revoked: false,
                web_push_enabled: false,
              },
            };
          }
          throw new Error(`Unexpected GET ${routePath}`);
        }),
        POST: jest.fn(async () => ({
          response: { ok: true, status: 201 },
          data: {
            challenge_pending: false,
            relay_instance_id_hash: 'bb'.repeat(32),
            device: {
              id: 'mpd_android_1',
              platform: 'android',
              app_id: 'com.tumbleweedlabs.outpost',
              device_label: 'Pixel 9',
              enabled: true,
              os_notifications_enabled: true,
              registration_state: 'active',
              timezone: 'UTC',
              created_at: '2026-12-20T10:00:00Z',
              current: true,
            },
          },
        })),
        PATCH: jest.fn(),
      } as unknown as OutpostApiClient;

      const manager = createPushManager({
        getApiClient: () => apiClient,
        pushBridge,
        permissionsAdapter: perms.adapter,
        getCapabilities: () => makeCapabilities({ mobilePush: true }),
        getAppId: () => 'com.tumbleweedlabs.outpost',
        getDeviceLabel: () => 'Pixel 9',
        getTimeZone: () => 'UTC',
      });

      await manager.start();
      expect(perms.requestPermissionsAsync).toHaveBeenCalledTimes(1);
      expect(manager.getSnapshot().osPermission).toBe('granted');
      expect(manager.getSnapshot().registrationState).toBe('active');
      manager.dispose();
    });

    it('does not treat a proxy/unreachable 404 on /api/v1/push/devices as server_unsupported unless capabilities or /api/v1/push/subscriptions confirm pre-Wave-4', async () => {
      const pushBridge = createMemoryOutpostPushBridge({ initialTokenInfo: IOS_TOKEN });
      const perms = makePermissionsAdapter({ granted: true, status: 'granted' });

      const unreachable404Api = {
        GET: jest.fn(async (routePath: string) => {
          if (routePath === '/api/v1/me/capabilities') {
            return { response: { ok: false, status: 502 }, error: { title: 'Bad Gateway' } };
          }
          if (routePath === '/api/v1/push/devices') {
            return { response: { ok: false, status: 404 }, error: { title: 'Not Found' } };
          }
          if (routePath === '/api/v1/push/subscriptions') {
            return { response: { ok: false, status: 502 }, error: { title: 'Bad Gateway' } };
          }
          throw new Error(`Unexpected GET ${routePath}`);
        }),
        POST: jest.fn(),
        PATCH: jest.fn(),
      } as unknown as OutpostApiClient;

      const manager = createPushManager({
        getApiClient: () => unreachable404Api,
        pushBridge,
        permissionsAdapter: perms.adapter,
        getAppId: () => 'com.tumbleweedlabs.outpost',
        getDeviceLabel: () => 'Maya iPhone',
        getTimeZone: () => 'UTC',
      });

      await manager.start();
      expect(manager.getSnapshot().instancePushStatus).toBe('unknown');
      expect(manager.getSnapshot().lastError).toMatch(/404|devices/i);
      manager.dispose();
    });
  });

  describe('live confirmation, bounded fallback poll, pending tracking, and structured token errors (#1328)', () => {
    function waitForSnapshot(
      manager: {
        getSnapshot(): PushManagerState;
        subscribe(listener: (state: PushManagerState) => void): () => void;
      },
      predicate: (state: PushManagerState) => boolean,
    ): Promise<PushManagerState> {
      const current = manager.getSnapshot();
      if (predicate(current)) {
        return Promise.resolve(current);
      }
      return new Promise((resolve) => {
        const unsub = manager.subscribe((next) => {
          if (predicate(next)) {
            unsub();
            resolve(next);
          }
        });
      });
    }

    async function flushMicrotasks(turns = 20): Promise<void> {
      for (let i = 0; i < turns; i += 1) {
        await Promise.resolve();
      }
    }

    it('flips pending -> active immediately on native onChallengeVerified and SSE push_device without re-POSTing redundant challenges', async () => {
      const clock = createFakeClock('2026-12-20T10:00:00Z');
      const pushBridge = createMemoryOutpostPushBridge({ initialTokenInfo: IOS_TOKEN });
      const perms = makePermissionsAdapter({ granted: true, status: 'granted' });
      let serverState: 'none' | 'pending' | 'active' = 'none';

      const getMock = jest.fn(async () => ({
        response: { ok: true, status: 200 },
        data: {
          items:
            serverState === 'none'
              ? []
              : [
                  {
                    id: 'mpd_live_1',
                    kind: 'ios',
                    device_label: 'Maya iPhone',
                    current: true,
                    enabled: true,
                    os_notifications_enabled: true,
                    registration_state: serverState,
                    timezone: 'UTC',
                    created_at: '2026-12-20T10:00:00Z',
                  },
                ],
          mobile_push_enabled: true,
          mobile_push_revoked: false,
          web_push_enabled: false,
        },
      }));
      const postMock = jest.fn(async () => {
        serverState = 'pending';
        return {
          response: { ok: true, status: 201 },
          data: {
            challenge_pending: true,
            relay_instance_id_hash: 'aa'.repeat(32),
            device: {
              id: 'mpd_live_1',
              platform: 'ios',
              app_id: 'com.tumbleweedlabs.outpost',
              device_label: 'Maya iPhone',
              enabled: true,
              os_notifications_enabled: true,
              registration_state: 'pending',
              timezone: 'UTC',
              created_at: '2026-12-20T10:00:00Z',
              current: true,
            },
          },
        };
      });

      const manager = createPushManager({
        getApiClient: () => ({ GET: getMock, POST: postMock, PATCH: jest.fn() }) as unknown as OutpostApiClient,
        pushBridge,
        permissionsAdapter: perms.adapter,
        getCapabilities: () => makeCapabilities({ mobilePush: true }),
        clock,
      });

      await manager.start();
      expect(postMock).toHaveBeenCalledTimes(1);
      expect(manager.getSnapshot()).toMatchObject({
        registrationState: 'pending',
        pendingSinceMs: clock.now(),
        pendingManualRetry: false,
      });

      // Native silent challenge verifies -> server flips to active -> onChallengeVerified fires.
      serverState = 'active';
      const becameActive = waitForSnapshot(
        manager,
        (s) => s.registrationState === 'active',
      );
      pushBridge.emitChallengeVerified({
        deviceId: 'mpd_live_1',
        verifiedAt: clock.nowIso(),
      });
      await becameActive;

      expect(postMock).toHaveBeenCalledTimes(1);
      expect(manager.getSnapshot()).toMatchObject({
        registrationState: 'active',
        remotePushActive: true,
        pendingSinceMs: null,
        pendingManualRetry: false,
      });
      expect(clock.pendingTimerCount()).toBe(0);
      manager.dispose();

      // SSE push_device event flips pending -> active via read-only GET without re-POSTing.
      serverState = 'none';
      postMock.mockClear();
      getMock.mockClear();
      const sseManager = createPushManager({
        getApiClient: () => ({ GET: getMock, POST: postMock, PATCH: jest.fn() }) as unknown as OutpostApiClient,
        pushBridge,
        permissionsAdapter: perms.adapter,
        getCapabilities: () => makeCapabilities({ mobilePush: true }),
        clock,
      });
      await sseManager.start();
      expect(postMock).toHaveBeenCalledTimes(1);
      expect(sseManager.getSnapshot().registrationState).toBe('pending');

      serverState = 'active';
      await sseManager.onPushDeviceSyncChange({
        seq: 55,
        pillar: 'settings',
        resource_type: 'push_device',
        resource_id: 'mpd_live_1',
        op: 'upsert',
      });
      expect(postMock).toHaveBeenCalledTimes(1);
      expect(sseManager.getSnapshot().registrationState).toBe('active');
      expect(sseManager.getSnapshot().pendingSinceMs).toBeNull();
      sseManager.dispose();
    });

    it('runs a short bounded GET /api/v1/push/devices fallback poll while pending (never re-POSTing), stops cleanly at the cap, and tracks manual retry while pending', async () => {
      const clock = createFakeClock('2026-12-20T10:00:00Z');
      const pushBridge = createMemoryOutpostPushBridge({ initialTokenInfo: IOS_TOKEN });
      const perms = makePermissionsAdapter({ granted: true, status: 'granted' });
      let serverState: 'none' | 'pending' | 'active' = 'none';

      const getMock = jest.fn(async () => ({
        response: { ok: true, status: 200 },
        data: {
          items:
            serverState === 'none'
              ? []
              : [
                  {
                    id: 'mpd_poll_1',
                    kind: 'ios',
                    device_label: 'Maya iPhone',
                    current: true,
                    enabled: true,
                    os_notifications_enabled: true,
                    registration_state: serverState,
                    timezone: 'UTC',
                    created_at: '2026-12-20T10:00:00Z',
                  },
                ],
          mobile_push_enabled: true,
          mobile_push_revoked: false,
          web_push_enabled: false,
        },
      }));
      const postMock = jest.fn(async () => {
        serverState = 'pending';
        return {
          response: { ok: true, status: 201 },
          data: {
            challenge_pending: true,
            relay_instance_id_hash: 'bb'.repeat(32),
            device: {
              id: 'mpd_poll_1',
              platform: 'ios',
              app_id: 'com.tumbleweedlabs.outpost',
              device_label: 'Maya iPhone',
              enabled: true,
              os_notifications_enabled: true,
              registration_state: 'pending',
              timezone: 'UTC',
              created_at: '2026-12-20T10:00:00Z',
              current: true,
            },
          },
        };
      });

      const manager = createPushManager({
        getApiClient: () => ({ GET: getMock, POST: postMock, PATCH: jest.fn() }) as unknown as OutpostApiClient,
        pushBridge,
        permissionsAdapter: perms.adapter,
        getCapabilities: () => makeCapabilities({ mobilePush: true }),
        clock,
      });

      await manager.start();
      const initialGets = getMock.mock.calls.length;
      expect(postMock).toHaveBeenCalledTimes(1);
      expect(clock.pendingTimerCount()).toBe(1);

      // Step through every bounded fallback poll delay without ever re-POSTing.
      for (const delay of PENDING_FALLBACK_POLL_DELAYS_MS) {
        clock.advanceMs(delay);
        await flushMicrotasks();
      }
      expect(getMock.mock.calls.length).toBe(initialGets + PENDING_FALLBACK_POLL_DELAYS_MS.length);
      expect(postMock).toHaveBeenCalledTimes(1);
      // Bounded: no more poll timers scheduled once cap is reached.
      expect(clock.pendingTimerCount()).toBe(0);

      // Advancing further time triggers zero additional GETs.
      clock.advanceMs(60_000);
      await flushMicrotasks();
      expect(getMock.mock.calls.length).toBe(initialGets + PENDING_FALLBACK_POLL_DELAYS_MS.length);

      // Manual retry re-POSTs once, marks pendingManualRetry = true when still pending,
      // and arms a fresh bounded fallback poll that flips to active once verified.
      await manager.registerOrRetry();
      expect(postMock).toHaveBeenCalledTimes(2);
      expect(manager.getSnapshot().pendingManualRetry).toBe(true);
      expect(clock.pendingTimerCount()).toBe(1);

      serverState = 'active';
      clock.advanceMs(PENDING_FALLBACK_POLL_DELAYS_MS[0]!);
      await flushMicrotasks();
      expect(manager.getSnapshot()).toMatchObject({
        registrationState: 'active',
        remotePushActive: true,
        pendingSinceMs: null,
        pendingManualRetry: false,
      });
      expect(clock.pendingTimerCount()).toBe(0);
      expect(postMock).toHaveBeenCalledTimes(2);
      manager.dispose();
    });

    it('surfaces structured permanent vs transient token errors, triggers refresh on manual retry, and auto-registers on token arrival', async () => {
      const clock = createFakeClock('2026-12-20T10:00:00Z');
      const perms = makePermissionsAdapter({ granted: true, status: 'granted' });
      let registered = false;
      const apiClient = {
        GET: jest.fn(async () => ({
          response: { ok: true, status: 200 },
          data: {
            items: registered
              ? [
                  {
                    id: 'mpd_recovered_1',
                    kind: 'ios',
                    device_label: 'Maya iPhone',
                    current: true,
                    enabled: true,
                    os_notifications_enabled: true,
                    registration_state: 'active',
                    timezone: 'UTC',
                    created_at: '2026-12-20T10:00:00Z',
                  },
                ]
              : [],
            mobile_push_enabled: true,
            mobile_push_revoked: false,
            web_push_enabled: false,
          },
        })),
        POST: jest.fn(async () => {
          registered = true;
          return {
            response: { ok: true, status: 201 },
            data: {
              challenge_pending: false,
              relay_instance_id_hash: 'dd'.repeat(32),
              device: {
                id: 'mpd_recovered_1',
                platform: 'ios',
                app_id: 'com.tumbleweedlabs.outpost',
                device_label: 'Maya iPhone',
                enabled: true,
                os_notifications_enabled: true,
                registration_state: 'active',
                timezone: 'UTC',
                created_at: '2026-12-20T10:00:00Z',
                current: true,
              },
            },
          };
        }),
        PATCH: jest.fn(),
      } as unknown as OutpostApiClient;

      // 1. Permanent environment limit (Android firebase_not_configured) -> tokenError.permanent = true, remotePushCoverage = 'inactive'.
      const unconfiguredBridge = createMemoryOutpostPushBridge({
        initialTokenStatus: {
          status: 'unavailable',
          reason: 'firebase_not_configured',
          permanent: true,
          message: 'Firebase Cloud Messaging is not configured in this build.',
        },
      });
      const permManager = createPushManager({
        getApiClient: () => apiClient,
        pushBridge: unconfiguredBridge,
        permissionsAdapter: perms.adapter,
        getCapabilities: () => makeCapabilities({ mobilePush: true }),
        clock,
      });
      await permManager.start();
      expect(permManager.getSnapshot()).toMatchObject({
        registrationState: 'unregistered',
        remotePushCoverage: 'inactive',
        lastError: null,
        tokenError: {
          reason: 'firebase_not_configured',
          permanent: true,
          message: 'Firebase Cloud Messaging is not configured in this build.',
        },
      });
      permManager.dispose();

      // 2. Transient launch-time APNs error -> manual retry refreshes token and succeeds.
      const refreshSpy = jest.fn(() => ({
        status: 'ok' as const,
        info: IOS_TOKEN,
      }));
      const transientBridge = createMemoryOutpostPushBridge({
        initialTokenStatus: {
          status: 'unavailable',
          reason: 'apns_registration_failed',
          permanent: false,
          message: 'The Internet connection appears to be offline.',
        },
        onRefreshPushToken: refreshSpy,
      });
      const retryManager = createPushManager({
        getApiClient: () => apiClient,
        pushBridge: transientBridge,
        permissionsAdapter: perms.adapter,
        getCapabilities: () => makeCapabilities({ mobilePush: true }),
        clock,
      });
      await retryManager.start();
      expect(retryManager.getSnapshot().tokenError).toEqual({
        reason: 'apns_registration_failed',
        permanent: false,
        message: 'The Internet connection appears to be offline.',
      });

      await retryManager.registerOrRetry();
      expect(refreshSpy).toHaveBeenCalledTimes(1);
      expect(retryManager.getSnapshot()).toMatchObject({
        registrationState: 'active',
        remotePushActive: true,
        tokenError: null,
      });
      retryManager.dispose();

      // 3. Token-arrival event (onPushToken) after apns_token_pending triggers automatic registration.
      registered = false;
      (apiClient.POST as jest.Mock).mockClear();
      const pendingTokenBridge = createMemoryOutpostPushBridge({
        initialTokenStatus: {
          status: 'unavailable',
          reason: 'apns_token_pending',
          permanent: false,
          message: 'Waiting for Apple Push Notification service token.',
        },
      });
      const lateTokenManager = createPushManager({
        getApiClient: () => apiClient,
        pushBridge: pendingTokenBridge,
        permissionsAdapter: perms.adapter,
        getCapabilities: () => makeCapabilities({ mobilePush: true }),
        clock,
      });
      await lateTokenManager.start();
      expect(lateTokenManager.getSnapshot().tokenError?.reason).toBe('apns_token_pending');
      expect(lateTokenManager.getSnapshot().remotePushCoverage).toBe('unknown');

      const tokenActive = waitForSnapshot(
        lateTokenManager,
        (s) => s.registrationState === 'active',
      );
      pendingTokenBridge.emitPushToken(IOS_TOKEN);
      await tokenActive;
      expect(apiClient.POST).toHaveBeenCalledTimes(1);
      expect(lateTokenManager.getSnapshot()).toMatchObject({
        registrationState: 'active',
        remotePushActive: true,
        tokenError: null,
      });
      lateTokenManager.dispose();
    });

    it('never infers removedByUser on SSE push_device delete, skips redundant POST when onPushToken fires for the same pending token, and ignores pre-start token errors before persistence loads (#1328 critic fixes)', async () => {
      const clock = createFakeClock('2026-12-20T10:00:00Z');
      const perms = makePermissionsAdapter({ granted: true, status: 'granted' });

      // 1. Pre-start onPushTokenError must not overwrite persisted push metadata.
      let persisted: PersistedPushManagerRecord | null = {
        deviceId: 'mpd_persisted_1',
        relayInstanceIdHash: 'aa'.repeat(32),
        lastRegisteredTokenHash: 'bb'.repeat(32),
        lastKnownCoverage: 'active',
        lastConfirmedActiveAt: clock.now(),
        removedByUser: false,
        postSignInPermissionPrompted: true,
      };
      const persistence: PushManagerPersistence = {
        read: jest.fn(async () => persisted),
        write: jest.fn(async (record) => {
          persisted = record;
        }),
      };
      const earlyErrBridge = createMemoryOutpostPushBridge({ initialTokenInfo: IOS_TOKEN });
      const earlyErrManager = createPushManager({
        getApiClient: () => null,
        pushBridge: earlyErrBridge,
        permissionsAdapter: perms.adapter,
        persistence,
        clock,
      });
      earlyErrBridge.emitPushTokenError({
        reason: 'apns_registration_failed',
        permanent: false,
        message: 'Early offline error',
      });
      expect(persistence.write).not.toHaveBeenCalled();
      expect(persisted?.deviceId).toBe('mpd_persisted_1');
      expect(earlyErrManager.getSnapshot().remotePushCoverage).toBe('unknown');
      earlyErrManager.dispose();

      // 2. SSE push_device delete (e.g. relay invalidated a rotated token) must NOT set removedByUser = true;
      // subsequent foreground check-in sees rotated token and auto-re-registers cleanly.
      let serverHasDevice = true;
      const rotatedBridge = createMemoryOutpostPushBridge({ initialTokenInfo: IOS_TOKEN });
      const postMock = jest.fn(async () => {
        serverHasDevice = true;
        return {
          response: { ok: true, status: 201 },
          data: {
            challenge_pending: false,
            relay_instance_id_hash: 'ee'.repeat(32),
            device: {
              id: 'mpd_re_1',
              platform: 'ios',
              app_id: 'com.tumbleweedlabs.outpost',
              device_label: 'Maya iPhone',
              enabled: true,
              os_notifications_enabled: true,
              registration_state: 'active',
              timezone: 'UTC',
              created_at: clock.nowIso(),
              current: true,
            },
          },
        };
      });
      const sseDeleteApi = {
        GET: jest.fn(async () => ({
          response: { ok: true, status: 200 },
          data: {
            items: serverHasDevice
              ? [
                  {
                    id: 'mpd_orig_1',
                    kind: 'ios',
                    device_label: 'Maya iPhone',
                    current: true,
                    enabled: true,
                    os_notifications_enabled: true,
                    registration_state: 'active',
                    timezone: 'UTC',
                    created_at: clock.nowIso(),
                  },
                ]
              : [],
            mobile_push_enabled: true,
            mobile_push_revoked: false,
            web_push_enabled: false,
          },
        })),
        POST: postMock,
        PATCH: jest.fn(),
      } as unknown as OutpostApiClient;

      const sseDeleteManager = createPushManager({
        getApiClient: () => sseDeleteApi,
        pushBridge: rotatedBridge,
        permissionsAdapter: perms.adapter,
        getCapabilities: () => makeCapabilities({ mobilePush: true }),
        clock,
      });
      await sseDeleteManager.start();
      expect(sseDeleteManager.getSnapshot().registrationState).toBe('active');

      // Server deletes row after relay rejects old token & emits SSE push_device.
      serverHasDevice = false;
      await sseDeleteManager.onPushDeviceSyncChange();
      expect(postMock).not.toHaveBeenCalled();

      // Token rotated on device -> next foreground check-in auto-re-registers (not stuck opted-out!).
      rotatedBridge.setTokenInfo({
        platform: 'ios',
        token: 'rotated-apns-token-999',
        apnsEnvironment: 'production',
      });
      await sseDeleteManager.onForegroundResume();
      expect(postMock).toHaveBeenCalledTimes(1);
      expect(sseDeleteManager.getSnapshot().registrationState).toBe('active');
      sseDeleteManager.dispose();

      // 3. onPushToken fired during an in-flight registration for the same pending token does NOT double-POST.
      let pendingCalls = 0;
      const sameTokenBridge = createMemoryOutpostPushBridge({
        initialTokenStatus: {
          status: 'unavailable',
          reason: 'apns_registration_failed',
          permanent: false,
          message: 'Offline',
        },
        onRefreshPushToken: () => {
          // Mirrors iOS PushEventRouter resolving the waiter AND emitting onPushToken simultaneously.
          sameTokenBridge.emitPushToken(IOS_TOKEN);
          return { status: 'ok', info: IOS_TOKEN };
        },
      });
      let isRegisteredPending = false;
      const sameTokenApi = {
        GET: jest.fn(async () => ({
          response: { ok: true, status: 200 },
          data: {
            items: isRegisteredPending
              ? [
                  {
                    id: 'mpd_same_1',
                    kind: 'ios',
                    device_label: 'Maya iPhone',
                    current: true,
                    enabled: true,
                    os_notifications_enabled: true,
                    registration_state: 'pending',
                    timezone: 'UTC',
                    created_at: clock.nowIso(),
                  },
                ]
              : [],
            mobile_push_enabled: true,
            mobile_push_revoked: false,
            web_push_enabled: false,
          },
        })),
        POST: jest.fn(async () => {
          pendingCalls += 1;
          isRegisteredPending = true;
          return {
            response: { ok: true, status: 201 },
            data: {
              challenge_pending: true,
              relay_instance_id_hash: 'ff'.repeat(32),
              device: {
                id: 'mpd_same_1',
                platform: 'ios',
                app_id: 'com.tumbleweedlabs.outpost',
                device_label: 'Maya iPhone',
                enabled: true,
                os_notifications_enabled: true,
                registration_state: 'pending',
                timezone: 'UTC',
                created_at: clock.nowIso(),
                current: true,
              },
            },
          };
        }),
        PATCH: jest.fn(),
      } as unknown as OutpostApiClient;

      const sameTokenManager = createPushManager({
        getApiClient: () => sameTokenApi,
        pushBridge: sameTokenBridge,
        permissionsAdapter: perms.adapter,
        getCapabilities: () => makeCapabilities({ mobilePush: true }),
        clock,
      });
      await sameTokenManager.start();
      await sameTokenManager.registerOrRetry();
      await flushMicrotasks();
      expect(pendingCalls).toBe(1);
      sameTokenManager.dispose();
    });
  });
});
