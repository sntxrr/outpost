import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { OutpostApiClient } from '@outpost/api-client';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { Text, View, type AppStateStatus } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { createMemoryAuthStoreBridge } from '../../modules/outpost-auth-store/src/memory-bridge';
import { createExternalIntentCoordinator } from '../navigation/external-intent-coordinator';
import type { ComposerSeed } from '../navigation/composer-bus';
import type { WorkspaceLinkTarget } from '../navigation/link-router';
import { createNotificationTapRouter } from '../notifications/tap-router';
import { createDeviceSettingsStore } from '../storage/device-settings-store';
import { openDurableDatabase } from '../storage/durable-db';
import { createNodeSqliteDriver } from '../storage/node-sqlite-adapter';
import { SwipeDismissSheet } from '../surfaces/SwipeDismissSheet';
import { ThemeProvider } from '../theme';

import {
  APP_LOCK_TIMEOUT_OPTIONS,
  DEFAULT_APP_LOCK_TIMEOUT_SECONDS,
  createAppLockController,
  formatAppLockTimeout,
  hasLockTimeoutElapsed,
  normalizeAppLockTimeoutSeconds,
  type AppLockAppStateSource,
  type LocalAuthAttemptResult,
  type LocalAuthenticator,
  type ScreenPrivacyAdapter,
} from './app-lock';
import { AppLockGate } from './AppLockGate';

const initialMetrics = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 20, right: 0, bottom: 20, left: 0 },
};

function createFakeAppStateSource(initial: AppStateStatus = 'active'): AppLockAppStateSource & {
  emit(next: AppStateStatus): void;
} {
  let current: AppStateStatus = initial;
  const listeners = new Set<(next: AppStateStatus) => void>();
  return {
    getCurrentState: () => current,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    emit(next) {
      current = next;
      for (const listener of [...listeners]) {
        listener(next);
      }
    },
  };
}

function createFakeAuthenticator(options?: {
  enrolledLevel?: number;
  handler?: (opts: {
    readonly promptMessage: string;
    readonly cancelLabel?: string;
    readonly disableDeviceFallback: false;
  }) => Promise<LocalAuthAttemptResult> | LocalAuthAttemptResult;
}) {
  let enrolledLevel = options?.enrolledLevel ?? 2;
  let handler = options?.handler ?? (async () => ({ success: true }));
  const calls: {
    readonly promptMessage: string;
    readonly cancelLabel?: string;
    readonly disableDeviceFallback: boolean;
  }[] = [];

  const authenticator: LocalAuthenticator = {
    getEnrolledLevel: async () => enrolledLevel,
    authenticate: async (opts) => {
      calls.push({ ...opts });
      return await handler(opts);
    },
  };

  return {
    authenticator,
    calls,
    setEnrolledLevel(next: number) {
      enrolledLevel = next;
    },
    setHandler(
      next: (opts: {
        readonly promptMessage: string;
        readonly cancelLabel?: string;
        readonly disableDeviceFallback: false;
      }) => Promise<LocalAuthAttemptResult> | LocalAuthAttemptResult,
    ) {
      handler = next;
    },
  };
}

describe('App Lock controller, timeout math, FLAG_SECURE, deferred routes & AppLockGate (#1239)', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-app-lock-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('evaluates timeout boundaries accurately and fails closed on clock rollback', () => {
    expect(APP_LOCK_TIMEOUT_OPTIONS.map((o) => o.label)).toEqual([
      'Immediately',
      '1 minute',
      '5 minutes',
      '15 minutes',
    ]);
    expect(DEFAULT_APP_LOCK_TIMEOUT_SECONDS).toBe(0);
    expect(formatAppLockTimeout(0)).toBe('Immediately');
    expect(formatAppLockTimeout(60)).toBe('1 minute');
    expect(formatAppLockTimeout(300)).toBe('5 minutes');
    expect(formatAppLockTimeout(900)).toBe('15 minutes');
    expect(normalizeAppLockTimeoutSeconds(300)).toBe(300);
    expect(normalizeAppLockTimeoutSeconds(999)).toBe(0);

    const t0 = 1_800_000_000_000;
    // Immediately (0s): always elapsed even on the same millisecond.
    expect(hasLockTimeoutElapsed(t0, t0, 0)).toBe(true);
    // 1 minute (60s)
    expect(hasLockTimeoutElapsed(t0, t0 + 59_999, 60)).toBe(false);
    expect(hasLockTimeoutElapsed(t0, t0 + 60_000, 60)).toBe(true);
    // 5 minutes (300s)
    expect(hasLockTimeoutElapsed(t0, t0 + 299_999, 300)).toBe(false);
    expect(hasLockTimeoutElapsed(t0, t0 + 300_000, 300)).toBe(true);
    // 15 minutes (900s)
    expect(hasLockTimeoutElapsed(t0, t0 + 899_999, 900)).toBe(false);
    expect(hasLockTimeoutElapsed(t0, t0 + 900_000, 900)).toBe(true);
    // Clock rollback: fail closed -> elapsed = true.
    expect(hasLockTimeoutElapsed(t0, t0 - 1_000, 900)).toBe(true);
  });

  it('requires immediate biometric/passcode verification before enabling, persists settings, mirrors SharedMetadataStorage, and toggles Android FLAG_SECURE', async () => {
    const durable = await openDurableDatabase({
      dbPath: path.join(tempDir, 'durable.db'),
      driver: createNodeSqliteDriver(),
    });
    try {
      const settings = createDeviceSettingsStore({ durableStore: durable });
      const authBridge = createMemoryAuthStoreBridge();
      const fakeAuth = createFakeAuthenticator({ enrolledLevel: 0 });
      const privacyCalls: boolean[] = [];
      const screenPrivacy: ScreenPrivacyAdapter = {
        setEnabled: async (enabled) => {
          privacyCalls.push(enabled);
        },
      };

      const controller = createAppLockController({
        authenticator: fakeAuth.authenticator,
        screenPrivacy,
        sharedMetadataMirror: {
          readEnabled: async () => (await authBridge.getSharedAppLock!()).appLockEnabled,
          writeEnabled: async (enabled) => {
            await authBridge.setSharedAppLock!({
              appLockEnabled: enabled,
              updatedAt: '2026-12-22T00:00:00.000Z',
            });
          },
        },
        isSignedIn: () => true,
      });

      await controller.hydrateFromSettings(settings);
      expect(controller.getSnapshot().enabled).toBe(false);
      expect((await authBridge.getSharedAppLock!()).appLockEnabled).toBe(false);
      expect(privacyCalls).toEqual([false]);

      // 1. No enrolled biometric or device passcode -> refuses to enable so user cannot lock themselves out.
      const notEnrolled = await controller.setEnabled(true, settings);
      expect(notEnrolled.ok).toBe(false);
      expect(notEnrolled.error).toMatch(/passcode|biometrics/i);
      expect(controller.getSnapshot().enabled).toBe(false);
      expect(fakeAuth.calls).toHaveLength(0);

      // 2. Enrolled, but user cancels verification -> stays disabled.
      fakeAuth.setEnrolledLevel(2);
      fakeAuth.setHandler(async () => ({ success: false, error: 'user_cancel' }));
      const cancelled = await controller.setEnabled(true, settings);
      expect(cancelled.ok).toBe(false);
      expect(controller.getSnapshot().enabled).toBe(false);
      expect(fakeAuth.calls[0]?.disableDeviceFallback).toBe(false);
      expect((await authBridge.getSharedAppLock!()).appLockEnabled).toBe(false);

      // 3. Verification succeeds -> enables, persists to durable.db, mirrors to SharedMetadataStorage, enables FLAG_SECURE.
      fakeAuth.setHandler(async () => ({ success: true }));
      const enabledRes = await controller.setEnabled(true, settings);
      expect(enabledRes).toEqual({ ok: true });
      expect(controller.getSnapshot().enabled).toBe(true);
      expect(controller.getSnapshot().locked).toBe(false);
      expect(await settings.getBoolean('security.app_lock_enabled', false)).toBe(true);
      expect((await authBridge.getSharedAppLock!()).appLockEnabled).toBe(true);
      expect(privacyCalls[privacyCalls.length - 1]).toBe(true);

      // Timeout selection persists via getNumber/setNumber.
      await controller.setTimeoutSeconds(300, settings);
      expect(controller.getSnapshot().timeoutSeconds).toBe(300);
      expect(await settings.getNumber('security.app_lock_timeout_seconds', 0)).toBe(300);

      // Turning off clears setting, shared metadata mirror, and FLAG_SECURE.
      const disabledRes = await controller.setEnabled(false, settings);
      expect(disabledRes).toEqual({ ok: true });
      expect(controller.getSnapshot().enabled).toBe(false);
      expect(await settings.getBoolean('security.app_lock_enabled', true)).toBe(false);
      expect((await authBridge.getSharedAppLock!()).appLockEnabled).toBe(false);
      expect(privacyCalls[privacyCalls.length - 1]).toBe(false);
    } finally {
      await durable.close();
    }
  });

  it('shows opaque branded privacy shield immediately on inactive/background, unlocks past timeout, and does not loop during Face ID sheet inactive transition', async () => {
    let nowMs = 1_800_000_000_000;
    const appState = createFakeAppStateSource('active');
    let resolveAuth!: (res: LocalAuthAttemptResult) => void;
    const fakeAuth = createFakeAuthenticator({
      handler: () =>
        new Promise<LocalAuthAttemptResult>((resolve) => {
          resolveAuth = resolve;
        }),
    });

    const controller = createAppLockController({
      authenticator: fakeAuth.authenticator,
      now: () => nowMs,
      isSignedIn: () => true,
      initialState: {
        hydrated: true,
        enabled: true,
        timeoutSeconds: 60,
        locked: true,
        shieldVisible: true,
      },
    });

    await render(
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <AppLockGate controller={controller} signedIn appStateSource={appState}>
            <View testID="private-workspace-content">
              <Text>Secret Inbox</Text>
            </View>
          </AppLockGate>
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    // Cold launch while enabled: privacy shield is immediately visible and unlock prompt fires once.
    expect(screen.getByTestId('app-lock-privacy-shield')).toBeTruthy();
    expect(screen.getByTestId('app-lock-shield-mark')).toBeTruthy();
    expect(screen.getByTestId('app-lock-locked-message')).toBeTruthy();
    await waitFor(() => expect(fakeAuth.calls).toHaveLength(1));
    expect(fakeAuth.calls[0]?.disableDeviceFallback).toBe(false);

    // Simulate iOS Face ID dialog causing active -> inactive -> active while authenticating:
    // must NOT start a second prompt or re-lock after success.
    await act(async () => {
      appState.emit('inactive');
      appState.emit('active');
    });
    expect(fakeAuth.calls).toHaveLength(1);

    await act(async () => {
      resolveAuth({ success: true });
    });
    await waitFor(() => {
      expect(screen.queryByTestId('app-lock-privacy-shield')).toBeNull();
    });
    expect(screen.getByTestId('private-workspace-content')).toBeTruthy();

    // Momentary `inactive` (App Switcher / Control Center) shows shield immediately,
    // and returning straight to `active` hides shield without locking or prompting.
    await act(async () => {
      appState.emit('inactive');
    });
    expect(screen.getByTestId('app-lock-privacy-shield')).toBeTruthy();
    expect(screen.queryByTestId('app-lock-unlock-button')).toBeNull();

    await act(async () => {
      appState.emit('active');
    });
    expect(screen.queryByTestId('app-lock-privacy-shield')).toBeNull();
    expect(fakeAuth.calls).toHaveLength(1);

    // Backgrounding for 30s (< 60s timeout) shows shield while backgrounded and hides on return.
    await act(async () => {
      appState.emit('background');
    });
    expect(screen.getByTestId('app-lock-privacy-shield')).toBeTruthy();
    nowMs += 30_000;
    await act(async () => {
      appState.emit('active');
    });
    expect(screen.queryByTestId('app-lock-privacy-shield')).toBeNull();
    expect(fakeAuth.calls).toHaveLength(1);

    // Backgrounding for 60s (>= 60s timeout) locks and auto-prompts on return.
    fakeAuth.setHandler(async () => ({ success: false, error: 'user_cancel' }));
    await act(async () => {
      appState.emit('background');
    });
    nowMs += 60_000;
    await act(async () => {
      appState.emit('active');
    });
    await waitFor(() => expect(fakeAuth.calls).toHaveLength(2));
    // After user cancels, shield stays up with an explicit Unlock button (no infinite re-prompt loop).
    expect(screen.getByTestId('app-lock-privacy-shield')).toBeTruthy();
    expect(screen.getByTestId('app-lock-unlock-button')).toBeTruthy();

    // Tapping Unlock retries biometric/passcode and unlocks on success.
    fakeAuth.setHandler(async () => ({ success: true }));
    await act(async () => {
      fireEvent.press(screen.getByTestId('app-lock-unlock-button'));
    });
    await waitFor(() => {
      expect(screen.queryByTestId('app-lock-privacy-shield')).toBeNull();
    });
    expect(fakeAuth.calls).toHaveLength(3);
  });

  it('defers deep links, mailto:, and notification taps behind the lock, flushes on unlock, discards plain routes on cancel/wipe, and preserves disk-backed hand-off files', async () => {
    const openedItems: WorkspaceLinkTarget[] = [];
    const openedMailto: ComposerSeed[] = [];
    const navigated: string[] = [];

    // Disk-backed Share / import hand-off file that must survive lock & cancel untouched.
    const handoffFilePath = path.join(tempDir, 'share-capture-123.json');
    await writeFile(handoffFilePath, JSON.stringify({ id: 'cap_1', text: 'Keep me safe' }), 'utf8');

    const fakeAuth = createFakeAuthenticator({
      handler: async () => ({ success: true }),
    });

    const apiClient = {
      GET: jest.fn(async () => ({
        response: { ok: true, status: 200 },
        data: { id: 'thr_notif_1' },
      })),
    } as unknown as OutpostApiClient;

    let tapRouterRef: ReturnType<typeof createNotificationTapRouter> | null = null;
    let externalCoordRef: ReturnType<typeof createExternalIntentCoordinator> | null = null;
    const privacyCalls: boolean[] = [];

    const controller = createAppLockController({
      authenticator: fakeAuth.authenticator,
      screenPrivacy: {
        setEnabled: async (enabled) => {
          privacyCalls.push(enabled);
        },
      },
      isSignedIn: () => true,
      initialState: {
        hydrated: true,
        enabled: true,
        timeoutSeconds: 0,
        locked: true,
        shieldVisible: true,
      },
      onUnlocked: () => {
        void externalCoordRef?.flushPendingIntent();
        void tapRouterRef?.flushPendingTap();
      },
      onCancelPendingRoutes: () => {
        externalCoordRef?.clearPendingIntent();
        tapRouterRef?.clearPendingTap();
      },
    });

    externalCoordRef = createExternalIntentCoordinator({
      linking: null,
      getAuthState: () => ({ status: 'signed_in', instanceUrl: 'https://outpost.example.test' }),
      isReady: () => true,
      isLocked: () => controller.isLocked(),
      navigateToApp: (appId) => {
        navigated.push(appId);
      },
      openTarget: (target) => {
        openedItems.push(target);
      },
      openMailto: (seed) => {
        openedMailto.push(seed);
      },
    });

    tapRouterRef = createNotificationTapRouter({
      getApiClient: () => apiClient,
      isReady: () => true,
      getAuthStatus: () => 'signed_in',
      isLocked: () => controller.isLocked(),
      navigateToApp: (appId) => {
        navigated.push(appId);
      },
      openTarget: (target) => {
        openedItems.push(target);
      },
    });

    // 1. External deep link + notification tap arrive while locked -> both queued in memory.
    const linkRes = await externalCoordRef.handleUrl(
      'com.tumbleweedlabs.outpost://open?path=%2Fnotes%2Fnt_42&instance=https%3A%2F%2Foutpost.example.test',
    );
    const tapRes = await tapRouterRef.handleTap({
      launchMode: 'warm_tap',
      eventType: 'mail',
      targetKind: 'mail_thread',
      targetId: 'thr_notif_1',
    });
    expect(linkRes).toEqual({ status: 'deferred', reason: 'locked' });
    expect(tapRes).toEqual({ status: 'queued', launchMode: 'warm_tap' });
    expect(openedItems).toEqual([]);

    // 2. Unlock succeeds -> both pending routes flush immediately!
    expect(await controller.unlock()).toBe(true);
    await waitFor(() => {
      expect(openedItems.map((t) => `${t.kind}:${t.id}`)).toEqual([
        'note:nt_42',
        'email-thread:thr_notif_1',
      ]);
    });

    // 3. Re-lock via background (timeout = 0s), receive mailto: + notification tap, then CANCEL unlock.
    controller.handleAppStateChange('background');
    expect(controller.isLocked()).toBe(true);
    expect(await externalCoordRef.handleUrl('mailto:ada@example.test?subject=Hi')).toEqual({
      status: 'deferred',
      reason: 'locked',
    });
    expect(
      await tapRouterRef.handleTap({
        launchMode: 'warm_tap',
        eventType: 'task_reminder',
        targetKind: 'task',
        targetId: 'tsk_cancelled_1',
      }),
    ).toEqual({ status: 'queued', launchMode: 'warm_tap' });

    fakeAuth.setHandler(async () => ({ success: false, error: 'user_cancel' }));
    expect(await controller.unlock()).toBe(false);

    // Plain in-memory pending routes were discarded on cancel.
    expect(externalCoordRef.getPendingIntent()).toBeNull();
    expect(tapRouterRef.getPendingTap()).toBeNull();
    expect(openedMailto).toEqual([]);

    // Disk-backed hand-off file was NOT touched by lock or cancel!
    expect(JSON.parse(await readFile(handoffFilePath, 'utf8'))).toEqual({
      id: 'cap_1',
      text: 'Keep me safe',
    });

    // 4. Terminal sign-out / wipe resets lock state, disables FLAG_SECURE, and clears pending routes.
    expect(await externalCoordRef.handleUrl('mailto:grace@example.test')).toEqual({
      status: 'deferred',
      reason: 'locked',
    });
    await controller.reset();
    expect(controller.getSnapshot()).toMatchObject({
      enabled: false,
      locked: false,
      shieldVisible: false,
      timeoutSeconds: 0,
    });
    expect(controller.isLocked()).toBe(false);
    expect(externalCoordRef.getPendingIntent()).toBeNull();
    expect(tapRouterRef.getPendingTap()).toBeNull();
    expect(privacyCalls[privacyCalls.length - 1]).toBe(false);
    expect(navigated).toEqual([]);
  });

  it('primes cold-launch lock from SharedMetadataStorage without interfering with background auth/push work, and falls back unlocked if durable.db says disabled', async () => {
    const durable = await openDurableDatabase({
      dbPath: path.join(tempDir, 'durable.db'),
      driver: createNodeSqliteDriver(),
    });
    try {
      const settings = createDeviceSettingsStore({ durableStore: durable });
      const authBridge = createMemoryAuthStoreBridge({
        initialRecord: {
          instanceUrl: 'https://outpost.example.test',
          clientId: 'outpost-mobile',
          familyId: 'fam_1',
          refreshToken: 'rt_1',
          accessToken: 'at_1',
          accessExpiresAt: new Date(Date.now() + 900_000).toISOString(),
          pendingAttemptId: null,
        },
      });
      await authBridge.setSharedAppLock!({
        appLockEnabled: true,
        updatedAt: '2026-12-22T00:00:00.000Z',
      });

      const privacyCalls: boolean[] = [];
      let unlockedCallbacks = 0;
      const controller = createAppLockController({
        screenPrivacy: {
          setEnabled: async (enabled) => {
            privacyCalls.push(enabled);
          },
        },
        sharedMetadataMirror: {
          readEnabled: async () => (await authBridge.getSharedAppLock!()).appLockEnabled,
          writeEnabled: async (enabled) => {
            await authBridge.setSharedAppLock!({
              appLockEnabled: enabled,
              updatedAt: '2026-12-22T00:00:00.000Z',
            });
          },
        },
        isSignedIn: () => true,
        onUnlocked: () => {
          unlockedCallbacks += 1;
        },
      });

      // Cold launch prime from fast shared metadata locks immediately before durable.db opens.
      controller.primeFromSharedMetadata((await authBridge.getSharedAppLock!()).appLockEnabled);
      expect(controller.isLocked()).toBe(true);
      expect(controller.getSnapshot().shieldVisible).toBe(true);
      expect(privacyCalls).toEqual([true]);

      // Background auth credential read (used by push hydration & background tus uploads)
      // remains completely unobstructed while App Lock is locked (ADR-0036).
      const bgCreds = await authBridge.readCredentials();
      expect(bgCreds.status).toBe('ok');

      // When authoritative durable.db says App Lock is off, hydration unlocks cleanly and repairs mirror.
      await controller.hydrateFromSettings(settings);
      expect(controller.isLocked()).toBe(false);
      expect(controller.getSnapshot().enabled).toBe(false);
      expect(unlockedCallbacks).toBe(1);
      expect((await authBridge.getSharedAppLock!()).appLockEnabled).toBe(false);
      expect(privacyCalls[privacyCalls.length - 1]).toBe(false);
    } finally {
      await durable.close();
    }
  });

  it('hides open SwipeDismissSheet native Modal behind AppLockGate privacy shield and restores it cleanly on unlock', async () => {
    const appState = createFakeAppStateSource('active');
    const fakeAuth = createFakeAuthenticator({
      handler: async () => ({ success: true }),
    });
    let nowMs = 1_800_000_000_000;

    const controller = createAppLockController({
      authenticator: fakeAuth.authenticator,
      now: () => nowMs,
      isSignedIn: () => true,
      initialState: {
        hydrated: true,
        enabled: true,
        timeoutSeconds: 0,
        locked: false,
        shieldVisible: false,
      },
    });

    await render(
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <AppLockGate controller={controller} signedIn appStateSource={appState}>
            <SwipeDismissSheet
              visible
              testID="sensitive-modal-sheet"
              onDismiss={() => undefined}
            >
              <Text testID="sensitive-modal-body">Private Composer Draft</Text>
            </SwipeDismissSheet>
          </AppLockGate>
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    // Unlocked: sheet Modal is visible.
    expect(screen.getByTestId('sensitive-modal-body')).toBeTruthy();

    // App moves to background -> AppLockGate shield activates and native Modal MUST hide immediately
    // (`includeHiddenElements: true` proves the native Modal itself became hidden, not just its
    // parent View's accessibilityElementsHidden flag!).
    await act(async () => {
      appState.emit('background');
    });
    expect(screen.getByTestId('app-lock-privacy-shield')).toBeTruthy();
    expect(
      screen.queryByTestId('sensitive-modal-body', { includeHiddenElements: true }),
    ).toBeNull();

    // Returning past timeout (0s) triggers unlock -> after biometric success, Modal restores cleanly.
    nowMs += 1_000;
    await act(async () => {
      appState.emit('active');
    });
    await waitFor(() => {
      expect(screen.queryByTestId('app-lock-privacy-shield')).toBeNull();
      expect(screen.getByTestId('sensitive-modal-body')).toBeTruthy();
    });
  });
});
