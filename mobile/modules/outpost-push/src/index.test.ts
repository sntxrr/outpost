import { requireOptionalNativeModule } from 'expo-modules-core';

import {
  OutpostPushNativeContractError,
  OutpostPushUnavailableError,
  OutpostPushValidationError,
  addChallengeVerifiedListener,
  addForegroundPushAlertListener,
  addNotificationTapListener,
  addPushTokenErrorListener,
  addPushTokenListener,
  clearAllNotificationsAndBadge,
  createMemoryOutpostPushBridge,
  createNativeOutpostPushBridge,
  getApnsEnvironment,
  getInitialNotificationTap,
  getPushTokenInfo,
  getPushTokenStatus,
  isOutpostPushAvailable,
  openNotificationSettings,
  setBadgeCount,
  setPendingChallengeContext,
  signChallenge,
  signRegistration,
  sweepDelivered,
  wipeDevicePushKey,
} from './index';

jest.mock('expo-modules-core', () => ({
  requireOptionalNativeModule: jest.fn(),
}));

const mockedRequire = requireOptionalNativeModule as jest.MockedFunction<
  typeof requireOptionalNativeModule
>;

function fakeNative() {
  const listeners = new Map<string, Set<(event: Record<string, unknown>) => void>>();
  return {
    signRegistration: jest.fn().mockResolvedValue({
      devicePublicKeyAlg: 'ES256',
      devicePublicKey: 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEtestpub',
      keyCounter: 1,
      deviceSignature: 'MEUCIQDsig',
    }),
    signChallenge: jest.fn().mockResolvedValue({
      devicePublicKeyAlg: 'ES256',
      devicePublicKey: 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEtestpub',
      deviceSignature: 'MEUCIQDchallengesig',
    }),
    setPendingChallengeContext: jest.fn().mockResolvedValue(undefined),
    getPushTokenInfo: jest.fn().mockResolvedValue({
      platform: 'ios',
      token: 'deadbeef01020304',
      apnsEnvironment: 'production',
    }),
    getPushTokenStatus: jest.fn().mockResolvedValue({
      status: 'ok',
      platform: 'ios',
      token: 'deadbeef01020304',
      apnsEnvironment: 'production',
    }),
    getApnsEnvironment: jest.fn().mockResolvedValue('production'),
    sweepDelivered: jest.fn().mockResolvedValue({
      status: 'ok',
      checkedCount: 3,
      removedCount: 2,
      badge: 4,
    }),
    setBadgeCount: jest.fn().mockResolvedValue(true),
    clearAllNotificationsAndBadge: jest.fn().mockResolvedValue(undefined),
    wipeDevicePushKey: jest.fn().mockResolvedValue(undefined),
    getInitialNotificationTap: jest.fn().mockResolvedValue({
      notificationId: 'notif-1',
      reference: 'prf_abc123',
      collapseId: 'op_col123',
      eventType: 'mail',
      title: 'Maya Lin',
      body: 'Q4 notes',
      url: '/mail?message=msg_1',
      targetKind: 'mail',
      targetId: 'msg_1',
      launchMode: 'cold_launch',
      tappedAt: '2026-12-20T12:00:00.000Z',
    }),
    openNotificationSettings: jest.fn().mockResolvedValue(true),
    addListener: jest.fn(
      (eventName: string, listener: (event: Record<string, unknown>) => void) => {
        const set = listeners.get(eventName) ?? new Set();
        set.add(listener);
        listeners.set(eventName, set);
        return {
          remove: () => {
            set.delete(listener);
          },
        };
      },
    ),
    emit(eventName: string, payload: Record<string, unknown>) {
      for (const listener of listeners.get(eventName) ?? []) {
        listener(payload);
      }
    },
  };
}

beforeEach(() => {
  mockedRequire.mockReset();
});

describe('outpost-push native bridge and JS fallback stubs', () => {
  it('provides safe JS fallback stubs when the native module is not linked', async () => {
    mockedRequire.mockReturnValue(null);

    expect(isOutpostPushAvailable()).toBe(false);
    await expect(
      signRegistration({
        platform: 'ios',
        deviceToken: 'deadbeef',
        appId: 'com.tumbleweedlabs.outpost',
      }),
    ).rejects.toBeInstanceOf(OutpostPushUnavailableError);
    await expect(
      signChallenge({
        challengeNonce: 'nonce-1',
        deviceToken: 'deadbeef',
        instanceIdHash: 'a'.repeat(64),
      }),
    ).rejects.toBeInstanceOf(OutpostPushUnavailableError);

    await expect(getPushTokenInfo()).resolves.toBeNull();
    await expect(getPushTokenStatus()).resolves.toEqual({
      status: 'unavailable',
      reason: 'native_module_unavailable',
      permanent: true,
      message: 'The outpost-push native module is not linked in this build.',
    });
    await expect(getApnsEnvironment()).resolves.toBeNull();
    await expect(sweepDelivered()).resolves.toEqual({
      status: 'unavailable',
      checkedCount: 0,
      removedCount: 0,
      badge: null,
    });
    await expect(setBadgeCount(3)).resolves.toBe(false);
    await expect(clearAllNotificationsAndBadge()).resolves.toBeUndefined();
    await expect(wipeDevicePushKey()).resolves.toBeUndefined();
    await expect(
      setPendingChallengeContext({
        deviceId: 'mpd_1',
        instanceIdHash: 'a'.repeat(64),
        deviceToken: 'deadbeef',
      }),
    ).resolves.toBeUndefined();
    await expect(getInitialNotificationTap()).resolves.toBeNull();
    await expect(openNotificationSettings()).resolves.toBe(false);

    const fgSub = addForegroundPushAlertListener(() => undefined);
    const tapSub = addNotificationTapListener(() => undefined);
    const challengeSub = addChallengeVerifiedListener(() => undefined);
    const tokenSub = addPushTokenListener(() => undefined);
    const tokenErrSub = addPushTokenErrorListener(() => undefined);
    expect(() => fgSub.remove()).not.toThrow();
    expect(() => tapSub.remove()).not.toThrow();
    expect(() => challengeSub.remove()).not.toThrow();
    expect(() => tokenSub.remove()).not.toThrow();
    expect(() => tokenErrSub.remove()).not.toThrow();
  });

  it('validates inputs before crossing the native boundary', async () => {
    const native = fakeNative();
    mockedRequire.mockReturnValue(native);

    await expect(
      signRegistration({ platform: 'ios', deviceToken: '   ', appId: 'com.tumbleweedlabs.outpost' }),
    ).rejects.toBeInstanceOf(OutpostPushValidationError);
    await expect(
      signChallenge({ challengeNonce: '', deviceToken: 'tok', instanceIdHash: 'a'.repeat(64) }),
    ).rejects.toBeInstanceOf(OutpostPushValidationError);
    await expect(setBadgeCount(-1)).rejects.toBeInstanceOf(OutpostPushValidationError);
    await expect(setBadgeCount(1.5)).rejects.toBeInstanceOf(OutpostPushValidationError);
    await expect(setBadgeCount(Number.NaN)).rejects.toBeInstanceOf(OutpostPushValidationError);

    expect(native.signRegistration).not.toHaveBeenCalled();
    expect(native.signChallenge).not.toHaveBeenCalled();
    expect(native.setBadgeCount).not.toHaveBeenCalled();

    native.signRegistration.mockResolvedValueOnce({
      devicePublicKeyAlg: 'RS256',
      devicePublicKey: 'pub',
      keyCounter: 1,
      deviceSignature: 'sig',
    });
    await expect(
      signRegistration({
        platform: 'ios',
        deviceToken: 'tok',
        appId: 'com.tumbleweedlabs.outpost',
      }),
    ).rejects.toBeInstanceOf(OutpostPushNativeContractError);
  });

  it('forwards signing, token, sweep, badge, wipe, foreground alerts, and cold/warm taps to the linked native module', async () => {
    const native = fakeNative();
    mockedRequire.mockReturnValue(native);

    expect(isOutpostPushAvailable()).toBe(true);
    const bridge = createNativeOutpostPushBridge();

    const reg = await bridge.signRegistration({
      platform: 'ios',
      deviceToken: 'deadbeef01020304',
      appId: 'com.tumbleweedlabs.outpost',
    });
    expect(reg).toEqual({
      devicePublicKeyAlg: 'ES256',
      devicePublicKey: 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEtestpub',
      keyCounter: 1,
      deviceSignature: 'MEUCIQDsig',
    });

    const challenge = await bridge.signChallenge({
      challengeNonce: 'nonce_123',
      deviceToken: 'deadbeef01020304',
      instanceIdHash: 'b'.repeat(64),
    });
    expect(challenge.devicePublicKeyAlg).toBe('ES256');
    expect(challenge.deviceSignature).toBe('MEUCIQDchallengesig');

    await expect(bridge.getPushTokenInfo()).resolves.toEqual({
      platform: 'ios',
      token: 'deadbeef01020304',
      apnsEnvironment: 'production',
    });
    await expect(bridge.getApnsEnvironment()).resolves.toBe('production');
    await expect(bridge.sweepDelivered()).resolves.toEqual({
      status: 'ok',
      checkedCount: 3,
      removedCount: 2,
      badge: 4,
    });
    await expect(bridge.setBadgeCount(4)).resolves.toBe(true);
    await expect(bridge.clearAllNotificationsAndBadge()).resolves.toBeUndefined();
    await expect(bridge.wipeDevicePushKey()).resolves.toBeUndefined();

    const initialTap = await bridge.getInitialNotificationTap();
    expect(initialTap?.launchMode).toBe('cold_launch');
    expect(initialTap?.reference).toBe('prf_abc123');
    expect(initialTap?.url).toBe('/mail?message=msg_1');

    await expect(bridge.openNotificationSettings()).resolves.toBe(true);
    expect(native.openNotificationSettings).toHaveBeenCalledTimes(1);
    native.openNotificationSettings.mockResolvedValueOnce(false);
    await expect(openNotificationSettings()).resolves.toBe(false);

    // Gracefully returns false if linked against an older native module without the method.
    const legacyNative = { ...native, openNotificationSettings: undefined };
    mockedRequire.mockReturnValueOnce(legacyNative);
    await expect(bridge.openNotificationSettings()).resolves.toBe(false);

    const fgEvents: unknown[] = [];
    const fgSub = bridge.addForegroundPushAlertListener((event) => fgEvents.push(event));
    native.emit('onForegroundPushAlert', {
      reference: 'prf_fg1',
      collapseId: 'op_fg1',
      eventType: 'calendar_reminder',
      title: 'Standup',
      body: 'In 10 minutes',
      url: '/calendar?view=agenda&event=evt_1',
      receivedAt: '2026-12-20T12:05:00.000Z',
    });
    expect(fgEvents).toHaveLength(1);
    fgSub.remove();

    const tapEvents: unknown[] = [];
    const tapSub = bridge.addNotificationTapListener((event) => tapEvents.push(event));
    native.emit('onNotificationTap', {
      notificationId: 'notif-2',
      reference: 'prf_tap2',
      eventType: 'task_reminder',
      url: '/tasks/tsk_2',
      launchMode: 'warm_tap',
      tappedAt: '2026-12-20T12:06:00.000Z',
    });
    expect(tapEvents).toHaveLength(1);
    tapSub.remove();

    // Structured token status (ok, permanent unavailable, transient error) + refresh flag.
    await expect(bridge.getPushTokenStatus({ refresh: true })).resolves.toEqual({
      status: 'ok',
      info: {
        platform: 'ios',
        token: 'deadbeef01020304',
        apnsEnvironment: 'production',
      },
    });
    expect(native.getPushTokenStatus).toHaveBeenCalledWith(true);

    native.getPushTokenStatus.mockResolvedValueOnce({
      status: 'unavailable',
      reason: 'firebase_not_configured',
      permanent: true,
      message: 'Firebase Cloud Messaging is not configured in this build.',
    });
    await expect(bridge.getPushTokenStatus()).resolves.toEqual({
      status: 'unavailable',
      reason: 'firebase_not_configured',
      permanent: true,
      message: 'Firebase Cloud Messaging is not configured in this build.',
    });

    native.getPushTokenStatus.mockResolvedValueOnce({
      status: 'unavailable',
      reason: 'apns_registration_failed',
      permanent: false,
      message: 'Offline',
    });
    await expect(bridge.getPushTokenStatus({ refresh: true })).resolves.toEqual({
      status: 'unavailable',
      reason: 'apns_registration_failed',
      permanent: false,
      message: 'Offline',
    });

    // Native-to-JS onChallengeVerified, onPushToken, and onPushTokenError events.
    const verifiedEvents: unknown[] = [];
    const verifiedSub = bridge.addChallengeVerifiedListener((event) => verifiedEvents.push(event));
    native.emit('onChallengeVerified', {
      deviceId: 'mpd_live_1',
      verifiedAt: '2026-12-20T12:07:00.000Z',
    });
    expect(verifiedEvents).toEqual([
      { deviceId: 'mpd_live_1', verifiedAt: '2026-12-20T12:07:00.000Z' },
    ]);
    verifiedSub.remove();

    const tokenEvents: unknown[] = [];
    const tokenSub = bridge.addPushTokenListener((event) => tokenEvents.push(event));
    native.emit('onPushToken', {
      platform: 'android',
      token: 'fcm_live_99',
      apnsEnvironment: null,
    });
    expect(tokenEvents).toEqual([
      { platform: 'android', token: 'fcm_live_99', apnsEnvironment: null },
    ]);
    tokenSub.remove();

    const tokenErrEvents: unknown[] = [];
    const tokenErrSub = bridge.addPushTokenErrorListener((event) => tokenErrEvents.push(event));
    native.emit('onPushTokenError', {
      reason: 'apns_environment_unsupported',
      permanent: true,
      message: 'remote notifications are not supported in the simulator',
    });
    expect(tokenErrEvents).toEqual([
      {
        reason: 'apns_environment_unsupported',
        permanent: true,
        message: 'remote notifications are not supported in the simulator',
      },
    ]);
    tokenErrSub.remove();
  });

  it('supports an in-memory bridge for deterministic JS notification tests', async () => {
    const memory = createMemoryOutpostPushBridge({
      initialTokenInfo: {
        platform: 'android',
        token: 'fcm_tok_123',
        apnsEnvironment: null,
      },
      initialColdLaunchTap: {
        notificationId: 'cold-1',
        reference: 'prf_cold',
        eventType: 'mail_followup',
        launchMode: 'cold_launch',
        tappedAt: '2026-12-20T12:00:00.000Z',
      },
    });

    const sig1 = await memory.signRegistration({
      platform: 'android',
      deviceToken: 'fcm_tok_123',
      appId: 'com.tumbleweedlabs.outpost',
    });
    const sig2 = await memory.signRegistration({
      platform: 'android',
      deviceToken: 'fcm_tok_123',
      appId: 'com.tumbleweedlabs.outpost',
    });
    expect(sig1.devicePublicKeyAlg).toBe('ES256');
    expect(sig2.keyCounter).toBe(sig1.keyCounter + 1);

    const chal = await memory.signChallenge({
      challengeNonce: 'c-1',
      deviceToken: 'fcm_tok_123',
      instanceIdHash: 'c'.repeat(64),
    });
    expect(chal.devicePublicKey).toBe(sig1.devicePublicKey);

    // Cold-launch tap is returned once and consumed.
    const cold = await memory.getInitialNotificationTap();
    expect(cold?.reference).toBe('prf_cold');
    expect(await memory.getInitialNotificationTap()).toBeNull();

    // Warm taps and foreground alerts fan out to subscribed listeners.
    const receivedTaps: string[] = [];
    const sub = memory.addNotificationTapListener((e) => {
      if (e.reference) receivedTaps.push(e.reference);
    });
    memory.emitNotificationTap({
      reference: 'prf_warm',
      launchMode: 'warm_tap',
      tappedAt: '2026-12-20T12:01:00.000Z',
    });
    expect(receivedTaps).toEqual(['prf_warm']);
    sub.remove();

    // Wiping device push key rotates key material and resets counter.
    await memory.setBadgeCount(5);
    expect(memory.getBadgeCountSnapshot()).toBe(5);
    await memory.clearAllNotificationsAndBadge();
    expect(memory.getBadgeCountSnapshot()).toBe(0);

    await memory.wipeDevicePushKey();
    const sigAfterWipe = await memory.signRegistration({
      platform: 'android',
      deviceToken: 'fcm_tok_123',
      appId: 'com.tumbleweedlabs.outpost',
    });
    expect(sigAfterWipe.keyCounter).toBe(1);
    expect(sigAfterWipe.devicePublicKey).not.toBe(sig1.devicePublicKey);

    await expect(memory.openNotificationSettings()).resolves.toBe(true);
    const customMemory = createMemoryOutpostPushBridge({
      available: false,
      onOpenNotificationSettings: () => false,
    });
    await expect(customMemory.openNotificationSettings()).resolves.toBe(false);
  });
});
