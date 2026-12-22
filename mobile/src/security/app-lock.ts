import { AppState, Platform, type AppStateStatus } from 'react-native';

import { setAndroidScreenPrivacyEnabled } from '../../modules/outpost-auth-store/src';
import { DEVICE_SETTING_KEYS, type DeviceSettingsStore } from '../storage/device-settings-store';

export const APP_LOCK_FILES_DISCLOSURE =
  'App Lock guards the Outpost app screen. Access to Drive through the Files app follows your device unlock.';

export const APP_LOCK_TIMEOUT_OPTIONS = [
  { seconds: 0, label: 'Immediately' },
  { seconds: 60, label: '1 minute' },
  { seconds: 300, label: '5 minutes' },
  { seconds: 900, label: '15 minutes' },
] as const;

export type AppLockTimeoutSeconds = (typeof APP_LOCK_TIMEOUT_OPTIONS)[number]['seconds'];

export const DEFAULT_APP_LOCK_TIMEOUT_SECONDS: AppLockTimeoutSeconds = 0;

const VALID_TIMEOUT_SET = new Set<number>(APP_LOCK_TIMEOUT_OPTIONS.map((opt) => opt.seconds));

export function normalizeAppLockTimeoutSeconds(value: unknown): AppLockTimeoutSeconds {
  if (typeof value === 'number' && Number.isFinite(value) && VALID_TIMEOUT_SET.has(value)) {
    return value as AppLockTimeoutSeconds;
  }
  return DEFAULT_APP_LOCK_TIMEOUT_SECONDS;
}

export function formatAppLockTimeout(seconds: AppLockTimeoutSeconds): string {
  const match = APP_LOCK_TIMEOUT_OPTIONS.find((opt) => opt.seconds === seconds);
  return match ? match.label : 'Immediately';
}

/**
 * Evaluates whether the background grace window has expired.
 * - `0` ("Immediately") is always elapsed.
 * - Negative elapsed time (system clock rollback) fails closed (`true`).
 */
export function hasLockTimeoutElapsed(
  backgroundedAtMs: number,
  nowMs: number,
  timeoutSeconds: AppLockTimeoutSeconds,
): boolean {
  if (timeoutSeconds <= 0) {
    return true;
  }
  const elapsedMs = nowMs - backgroundedAtMs;
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0) {
    return true;
  }
  return elapsedMs >= timeoutSeconds * 1000;
}

export interface LocalAuthAttemptResult {
  readonly success: boolean;
  readonly error?: string;
}

export interface LocalAuthenticator {
  /**
   * Returns 0 when neither biometrics nor a device passcode/PIN/pattern is enrolled,
   * or a positive security level when the device can authenticate the owner.
   */
  getEnrolledLevel(): Promise<number>;
  authenticate(options: {
    readonly promptMessage: string;
    readonly cancelLabel?: string;
    readonly disableDeviceFallback: false;
  }): Promise<LocalAuthAttemptResult>;
}

export interface ScreenPrivacyAdapter {
  setEnabled(enabled: boolean): Promise<void>;
}

export interface AppLockSharedMetadataMirror {
  readEnabled(): Promise<boolean>;
  writeEnabled(enabled: boolean): Promise<void>;
}

export interface AppLockAppStateSource {
  getCurrentState(): AppStateStatus;
  subscribe(listener: (nextState: AppStateStatus) => void): () => void;
}

export function createReactNativeAppLockAppStateSource(): AppLockAppStateSource {
  return {
    getCurrentState: () => (AppState.currentState ?? 'active') as AppStateStatus,
    subscribe(listener) {
      const subscription = AppState.addEventListener('change', listener);
      return () => {
        subscription.remove();
      };
    },
  };
}

export function createExpoLocalAuthenticator(): LocalAuthenticator {
  async function loadModule(): Promise<typeof import('expo-local-authentication') | null> {
    try {
      return await import('expo-local-authentication');
    } catch {
      return null;
    }
  }

  return {
    async getEnrolledLevel(): Promise<number> {
      const mod = await loadModule();
      if (!mod || typeof mod.getEnrolledLevelAsync !== 'function') {
        return 0;
      }
      try {
        const level = await mod.getEnrolledLevelAsync();
        return typeof level === 'number' && Number.isFinite(level) ? level : 0;
      } catch {
        return 0;
      }
    },
    async authenticate(options): Promise<LocalAuthAttemptResult> {
      const mod = await loadModule();
      if (!mod || typeof mod.authenticateAsync !== 'function') {
        return { success: false, error: 'not_available' };
      }
      try {
        const result = await mod.authenticateAsync({
          promptMessage: options.promptMessage,
          ...(options.cancelLabel ? { cancelLabel: options.cancelLabel } : {}),
          // Always allow device passcode/PIN/pattern fallback so users are never locked out.
          disableDeviceFallback: false,
        });
        if (result.success) {
          return { success: true };
        }
        return { success: false, error: result.error };
      } catch {
        return { success: false, error: 'unknown' };
      }
    },
  };
}

export function createDefaultScreenPrivacyAdapter(): ScreenPrivacyAdapter {
  return {
    async setEnabled(enabled: boolean): Promise<void> {
      if (Platform.OS !== 'android') {
        return;
      }
      await setAndroidScreenPrivacyEnabled(enabled).catch(() => undefined);
    },
  };
}

export interface AppLockSnapshot {
  readonly hydrated: boolean;
  readonly enabled: boolean;
  readonly timeoutSeconds: AppLockTimeoutSeconds;
  readonly locked: boolean;
  readonly shieldVisible: boolean;
  readonly authenticating: boolean;
  readonly promptDismissed: boolean;
  readonly lastError: string | null;
}

export interface CreateAppLockControllerOptions {
  readonly authenticator?: LocalAuthenticator;
  readonly screenPrivacy?: ScreenPrivacyAdapter;
  readonly sharedMetadataMirror?: AppLockSharedMetadataMirror | null;
  readonly isSignedIn?: () => boolean;
  readonly now?: () => number;
  readonly onUnlocked?: () => void;
  readonly onCancelPendingRoutes?: () => void;
  readonly initialState?: Partial<AppLockSnapshot>;
}

export interface AppLockController {
  getSnapshot(): AppLockSnapshot;
  subscribe(listener: () => void): () => void;
  /** Live lock predicate: also checks whether the background grace timeout has elapsed. */
  isLocked(): boolean;
  /**
   * Primes lock state from the fast non-SQLite shared metadata file before the splash
   * screen hides on cold launch so workspace content never flashes for a frame.
   */
  primeFromSharedMetadata(enabled: boolean): void;
  /** Loads authoritative settings from `durable.db` and mirrors `appLockEnabled` for extensions. */
  hydrateFromSettings(settingsStore: DeviceSettingsStore | null): Promise<AppLockSnapshot>;
  handleAppStateChange(nextState: AppStateStatus | string): void;
  setEnabled(
    nextEnabled: boolean,
    settingsStore: DeviceSettingsStore | null,
  ): Promise<{ readonly ok: boolean; readonly error?: string }>;
  setTimeoutSeconds(
    seconds: AppLockTimeoutSeconds,
    settingsStore: DeviceSettingsStore | null,
  ): Promise<void>;
  unlock(): Promise<boolean>;
  /** Resets all lock state, clears FLAG_SECURE, and discards pending routes on sign-out/wipe. */
  reset(): Promise<void>;
}

const CANCEL_ERRORS = new Set(['user_cancel', 'app_cancel', 'system_cancel']);
const NOT_ENROLLED_ERRORS = new Set(['not_enrolled', 'passcode_not_set', 'not_available']);

function formatLocalAuthError(error: string | undefined, mode: 'enable' | 'unlock'): string {
  if (error && NOT_ENROLLED_ERRORS.has(error)) {
    return 'Set up Face ID, Touch ID, biometrics, or a device passcode in system settings before enabling App Lock.';
  }
  if (error === 'lockout') {
    return 'Too many failed attempts. Unlock with your device passcode or try again shortly.';
  }
  if (error && CANCEL_ERRORS.has(error)) {
    return mode === 'enable'
      ? 'App Lock was not enabled because verification was cancelled.'
      : 'Unlock was cancelled.';
  }
  return mode === 'enable'
    ? 'Could not verify your identity. App Lock was not enabled.'
    : 'Could not unlock Outpost. Please try again.';
}

export function createAppLockController(
  options: CreateAppLockControllerOptions = {},
): AppLockController {
  const authenticator = options.authenticator ?? createExpoLocalAuthenticator();
  const screenPrivacy = options.screenPrivacy ?? createDefaultScreenPrivacyAdapter();
  const sharedMetadataMirror = options.sharedMetadataMirror ?? null;
  const isSignedIn = options.isSignedIn ?? (() => true);
  const now = options.now ?? (() => Date.now());

  let state: AppLockSnapshot = {
    hydrated: options.initialState?.hydrated ?? false,
    enabled: options.initialState?.enabled ?? false,
    timeoutSeconds: normalizeAppLockTimeoutSeconds(
      options.initialState?.timeoutSeconds ?? DEFAULT_APP_LOCK_TIMEOUT_SECONDS,
    ),
    locked: options.initialState?.locked ?? false,
    shieldVisible: options.initialState?.shieldVisible ?? false,
    authenticating: options.initialState?.authenticating ?? false,
    promptDismissed: options.initialState?.promptDismissed ?? false,
    lastError: options.initialState?.lastError ?? null,
  };

  let backgroundedAtMs: number | null = null;
  let unlockedInSession = state.enabled && !state.locked;
  let inFlightUnlock: Promise<boolean> | null = null;
  const listeners = new Set<() => void>();

  function emit(): void {
    for (const listener of [...listeners]) {
      listener();
    }
  }

  function updateState(patch: Partial<AppLockSnapshot>): void {
    const next: AppLockSnapshot = { ...state, ...patch };
    const changed =
      next.hydrated !== state.hydrated ||
      next.enabled !== state.enabled ||
      next.timeoutSeconds !== state.timeoutSeconds ||
      next.locked !== state.locked ||
      next.shieldVisible !== state.shieldVisible ||
      next.authenticating !== state.authenticating ||
      next.promptDismissed !== state.promptDismissed ||
      next.lastError !== state.lastError;
    if (!changed) {
      return;
    }
    state = next;
    emit();
  }

  function isLocked(): boolean {
    if (!state.enabled || !isSignedIn()) {
      return false;
    }
    if (state.locked) {
      return true;
    }
    if (
      backgroundedAtMs !== null &&
      hasLockTimeoutElapsed(backgroundedAtMs, now(), state.timeoutSeconds)
    ) {
      return true;
    }
    return false;
  }

  function primeFromSharedMetadata(enabled: boolean): void {
    if (!enabled || !isSignedIn()) {
      return;
    }
    unlockedInSession = false;
    backgroundedAtMs = null;
    updateState({
      enabled: true,
      locked: true,
      shieldVisible: true,
      promptDismissed: false,
      lastError: null,
    });
    void screenPrivacy.setEnabled(true).catch(() => undefined);
  }

  async function hydrateFromSettings(
    settingsStore: DeviceSettingsStore | null,
  ): Promise<AppLockSnapshot> {
    if (!isSignedIn() || !settingsStore) {
      unlockedInSession = false;
      backgroundedAtMs = null;
      updateState({
        hydrated: true,
        enabled: false,
        timeoutSeconds: DEFAULT_APP_LOCK_TIMEOUT_SECONDS,
        locked: false,
        shieldVisible: false,
        authenticating: false,
        promptDismissed: false,
        lastError: null,
      });
      await screenPrivacy.setEnabled(false).catch(() => undefined);
      return state;
    }

    const [savedEnabled, savedTimeoutRaw] = await Promise.all([
      settingsStore.getBoolean(DEVICE_SETTING_KEYS.appLockEnabled, false),
      settingsStore.getNumber(
        DEVICE_SETTING_KEYS.appLockTimeoutSeconds,
        DEFAULT_APP_LOCK_TIMEOUT_SECONDS,
      ),
    ]);
    const timeoutSeconds = normalizeAppLockTimeoutSeconds(savedTimeoutRaw);

    await Promise.all([
      sharedMetadataMirror?.writeEnabled(savedEnabled).catch(() => undefined),
      screenPrivacy.setEnabled(savedEnabled).catch(() => undefined),
    ]);

    if (!savedEnabled) {
      unlockedInSession = false;
      backgroundedAtMs = null;
      const wasLocked = state.locked;
      updateState({
        hydrated: true,
        enabled: false,
        timeoutSeconds,
        locked: false,
        shieldVisible: false,
        promptDismissed: false,
        lastError: null,
      });
      if (wasLocked) {
        options.onUnlocked?.();
      }
      return state;
    }

    const shouldLockOnLaunch = !unlockedInSession;
    updateState({
      hydrated: true,
      enabled: true,
      timeoutSeconds,
      locked: shouldLockOnLaunch ? true : state.locked,
      shieldVisible: shouldLockOnLaunch ? true : state.shieldVisible,
      lastError: null,
    });
    return state;
  }

  function handleAppStateChange(nextState: AppStateStatus | string): void {
    if (!state.enabled || !isSignedIn()) {
      backgroundedAtMs = null;
      if (state.shieldVisible || state.locked) {
        updateState({ shieldVisible: false, locked: false });
      }
      return;
    }

    if (nextState === 'inactive') {
      if (state.authenticating) {
        // System biometric sheet triggers a transient `inactive` state on iOS.
        return;
      }
      updateState({ shieldVisible: true });
      return;
    }

    if (nextState === 'background') {
      if (backgroundedAtMs === null) {
        backgroundedAtMs = now();
      }
      const lockImmediately = state.timeoutSeconds <= 0;
      updateState({
        shieldVisible: true,
        ...(lockImmediately ? { locked: true } : {}),
        promptDismissed: false,
      });
      return;
    }

    if (nextState === 'active') {
      if (state.authenticating) {
        return;
      }
      if (state.locked) {
        updateState({ shieldVisible: true });
        return;
      }
      if (backgroundedAtMs !== null) {
        const elapsed = hasLockTimeoutElapsed(backgroundedAtMs, now(), state.timeoutSeconds);
        if (elapsed) {
          updateState({
            locked: true,
            shieldVisible: true,
            promptDismissed: false,
            lastError: null,
          });
          return;
        }
        backgroundedAtMs = null;
        updateState({ shieldVisible: false });
        return;
      }
      // Returned directly from transient `inactive` (never backgrounded) while unlocked.
      if (state.shieldVisible) {
        updateState({ shieldVisible: false });
      }
    }
  }

  async function setEnabled(
    nextEnabled: boolean,
    settingsStore: DeviceSettingsStore | null,
  ): Promise<{ readonly ok: boolean; readonly error?: string }> {
    if (!nextEnabled) {
      await settingsStore?.setBoolean(DEVICE_SETTING_KEYS.appLockEnabled, false);
      await Promise.all([
        sharedMetadataMirror?.writeEnabled(false).catch(() => undefined),
        screenPrivacy.setEnabled(false).catch(() => undefined),
      ]);
      const wasLocked = state.locked;
      unlockedInSession = false;
      backgroundedAtMs = null;
      updateState({
        hydrated: true,
        enabled: false,
        locked: false,
        shieldVisible: false,
        authenticating: false,
        promptDismissed: false,
        lastError: null,
      });
      if (wasLocked) {
        options.onUnlocked?.();
      }
      return { ok: true };
    }

    const enrolledLevel = await authenticator.getEnrolledLevel();
    if (enrolledLevel <= 0) {
      const error = formatLocalAuthError('not_enrolled', 'enable');
      updateState({ lastError: error });
      return { ok: false, error };
    }

    updateState({ authenticating: true, lastError: null });
    let result: LocalAuthAttemptResult;
    try {
      result = await authenticator.authenticate({
        promptMessage: 'Verify to enable App Lock',
        cancelLabel: 'Cancel',
        disableDeviceFallback: false,
      });
    } finally {
      updateState({ authenticating: false });
    }

    if (!result.success) {
      const error = formatLocalAuthError(result.error, 'enable');
      updateState({ lastError: error });
      return { ok: false, error };
    }

    await settingsStore?.setBoolean(DEVICE_SETTING_KEYS.appLockEnabled, true);
    await settingsStore?.setNumber(
      DEVICE_SETTING_KEYS.appLockTimeoutSeconds,
      state.timeoutSeconds,
    );
    await Promise.all([
      sharedMetadataMirror?.writeEnabled(true).catch(() => undefined),
      screenPrivacy.setEnabled(true).catch(() => undefined),
    ]);

    unlockedInSession = true;
    backgroundedAtMs = null;
    updateState({
      hydrated: true,
      enabled: true,
      locked: false,
      shieldVisible: false,
      promptDismissed: false,
      lastError: null,
    });
    return { ok: true };
  }

  async function setTimeoutSeconds(
    seconds: AppLockTimeoutSeconds,
    settingsStore: DeviceSettingsStore | null,
  ): Promise<void> {
    const normalized = normalizeAppLockTimeoutSeconds(seconds);
    await settingsStore?.setNumber(DEVICE_SETTING_KEYS.appLockTimeoutSeconds, normalized);
    updateState({ timeoutSeconds: normalized });
  }

  async function unlock(): Promise<boolean> {
    if (!state.enabled || !isSignedIn()) {
      return true;
    }
    if (!state.locked) {
      backgroundedAtMs = null;
      updateState({ shieldVisible: false });
      return true;
    }
    if (inFlightUnlock) {
      return inFlightUnlock;
    }

    let run!: Promise<boolean>;
    run = (async (): Promise<boolean> => {
      try {
        updateState({ authenticating: true, lastError: null, promptDismissed: false });
        let result: LocalAuthAttemptResult;
        try {
          result = await authenticator.authenticate({
            promptMessage: 'Unlock Outpost',
            cancelLabel: 'Cancel',
            disableDeviceFallback: false,
          });
        } catch {
          result = { success: false, error: 'unknown' };
        }

        if (result.success) {
          unlockedInSession = true;
          backgroundedAtMs = null;
          updateState({
            locked: false,
            shieldVisible: false,
            authenticating: false,
            promptDismissed: false,
            lastError: null,
          });
          options.onUnlocked?.();
          return true;
        }

        const cancelled = Boolean(result.error && CANCEL_ERRORS.has(result.error));
        updateState({
          locked: true,
          shieldVisible: true,
          authenticating: false,
          promptDismissed: true,
          lastError: cancelled ? null : formatLocalAuthError(result.error, 'unlock'),
        });
        if (cancelled) {
          options.onCancelPendingRoutes?.();
        }
        return false;
      } finally {
        if (inFlightUnlock === run) {
          inFlightUnlock = null;
        }
      }
    })();

    inFlightUnlock = run;
    return run;
  }

  async function reset(): Promise<void> {
    unlockedInSession = false;
    backgroundedAtMs = null;
    inFlightUnlock = null;
    updateState({
      hydrated: false,
      enabled: false,
      timeoutSeconds: DEFAULT_APP_LOCK_TIMEOUT_SECONDS,
      locked: false,
      shieldVisible: false,
      authenticating: false,
      promptDismissed: false,
      lastError: null,
    });
    options.onCancelPendingRoutes?.();
    await Promise.all([
      screenPrivacy.setEnabled(false).catch(() => undefined),
      sharedMetadataMirror?.writeEnabled(false).catch(() => undefined),
    ]);
  }

  return {
    getSnapshot: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    isLocked,
    primeFromSharedMetadata,
    hydrateFromSettings,
    handleAppStateChange,
    setEnabled,
    setTimeoutSeconds,
    unlock,
    reset,
  };
}
