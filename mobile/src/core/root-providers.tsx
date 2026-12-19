import type { OutpostApiClient } from '@outpost/api-client';
import {
  QueryClient,
  QueryClientProvider,
  focusManager,
  onlineManager,
} from '@tanstack/react-query';
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { AppState, type AppStateStatus } from 'react-native';

import {
  ThemeProvider,
  type ModePreference,
  type PaletteId,
  type SurfaceStyle,
} from '../theme';
import type {
  AuthSessionProvider,
  CoreRuntimeContextValue,
  ForegroundAppState,
  ForegroundLifecycleContextValue,
  ForegroundLifecycleListener,
  ForegroundLifecycleSource,
  InstanceReachabilityState,
  OfflineIndicatorRenderer,
  RegisterTerminalWipeOptions,
  TerminalWipeCallback,
  TerminalWipeCoordinator,
  TerminalWipeEvent,
  TerminalWipeReason,
  TerminalWipeStage,
} from './contracts';

const DEFAULT_AUTH_SESSION: AuthSessionProvider = {
  state: { status: 'signed_out', reason: 'initial' },
  getAccessToken: () => null,
  // Placeholder default must never return `terminal_rejected`, which would ask
  // callers following the contract to run a destructive wipe before auth is wired.
  refreshSession: async () => ({
    status: 'transient_error',
    error: new Error('AuthSessionProvider is not configured'),
  }),
  signOut: async () => undefined,
};

const DEFAULT_REACHABILITY: InstanceReachabilityState = {
  status: 'unknown',
  lastReachableAt: null,
  reason: null,
};

const DEFAULT_RENDER_OFFLINE_INDICATOR: OfflineIndicatorRenderer = () => null;

const WIPE_STAGE_ORDER: Readonly<Record<TerminalWipeStage, number>> = {
  credentials: 0,
  storage: 1,
  cache: 2,
  cleanup: 3,
};

interface RegisteredWipeParticipant {
  readonly callback: TerminalWipeCallback;
  readonly stage: TerminalWipeStage;
  readonly order: number;
}

function mapAppStateStatus(status: AppStateStatus | string | null | undefined): ForegroundAppState {
  return status === 'active' ? 'foreground' : 'background';
}

export function createReactNativeForegroundLifecycleSource(): ForegroundLifecycleSource {
  return {
    getState: () => mapAppStateStatus(AppState.currentState),
    subscribe: (listener) => {
      let lastState = mapAppStateStatus(AppState.currentState);
      const subscription = AppState.addEventListener('change', (nextStatus) => {
        const mapped = mapAppStateStatus(nextStatus);
        if (mapped === lastState) {
          return;
        }
        lastState = mapped;
        listener(mapped);
      });
      return () => {
        subscription.remove();
      };
    },
  };
}

const DEFAULT_FOREGROUND_SOURCE = createReactNativeForegroundLifecycleSource();

function createForegroundLifecycleBridge(source: ForegroundLifecycleSource) {
  const subscribers = new Set<ForegroundLifecycleListener>();
  let unsubscribeSource: (() => void) | null = null;
  let lastEmitted = source.getState();

  const ensureSubscribed = () => {
    if (unsubscribeSource) {
      return;
    }
    lastEmitted = source.getState();
    unsubscribeSource = source.subscribe((next) => {
      if (next === lastEmitted) {
        return;
      }
      lastEmitted = next;
      for (const listener of [...subscribers]) {
        listener(next);
      }
    });
  };

  return {
    getSnapshot: () => source.getState(),
    subscribe: (listener: ForegroundLifecycleListener) => {
      subscribers.add(listener);
      ensureSubscribed();
      return () => {
        subscribers.delete(listener);
        if (subscribers.size === 0 && unsubscribeSource) {
          unsubscribeSource();
          unsubscribeSource = null;
        }
      };
    },
  };
}

const CoreRuntimeContext = createContext<CoreRuntimeContextValue | null>(null);

export interface RootProvidersProps {
  readonly children: React.ReactNode;
  /** Optional pre-configured QueryClient (e.g. cache-hydrated in #1044/#1047). */
  readonly queryClient?: QueryClient;
  /** Auth session & Bearer token provider adapter (#1042/#1043/#1047). */
  readonly authSession?: AuthSessionProvider;
  /** Configured @outpost/api-client instance for the active signed-in Instance. */
  readonly apiClient?: OutpostApiClient | null;
  /** Root terminal-wipe callback invoked after registered wipe participants (#1047). */
  readonly onTerminalWipe?: TerminalWipeCallback;
  /** Foreground/background lifecycle source (injectable for deterministic tests). */
  readonly foregroundLifecycleSource?: ForegroundLifecycleSource;
  /** Instance-reachability state driving the shell offline-indicator slot (#1045). */
  readonly reachability?: InstanceReachabilityState;
  /** Renderer mounted in AppShell's offline-indicator slot (#1045). */
  readonly renderOfflineIndicator?: OfflineIndicatorRenderer;
  /** Optional pre-first-paint Appearance preferences hydrated from local storage (#1047). */
  readonly initialPaletteId?: PaletteId;
  readonly initialMode?: ModePreference;
  readonly initialSurface?: SurfaceStyle;
}

/**
 * Root composition boundary for Stage B mobile adapters.
 * Keeps auth (#1042/#1043), storage & TanStack Query (#1044), sync & offline
 * reachability (#1045), Pending Changes (#1046), and final Settings/wipe wiring (#1047)
 * cleanly decoupled behind shared TypeScript interfaces.
 */
export function RootProviders({
  children,
  queryClient: providedQueryClient,
  authSession = DEFAULT_AUTH_SESSION,
  apiClient = null,
  onTerminalWipe,
  foregroundLifecycleSource = DEFAULT_FOREGROUND_SOURCE,
  reachability = DEFAULT_REACHABILITY,
  renderOfflineIndicator = DEFAULT_RENDER_OFFLINE_INDICATOR,
  initialPaletteId,
  initialMode,
  initialSurface,
}: RootProvidersProps) {
  const [defaultQueryClient] = useState(() => new QueryClient());
  const queryClient = providedQueryClient ?? defaultQueryClient;

  // Terminal-wipe coordinator:
  // - Orders participants by stage (credentials -> storage -> cache -> cleanup) so
  //   credentials and the shared sign-in marker are always cleared first.
  // - Coalesces concurrent triggers while recording every observed reason.
  // - Runs all participants even if one throws so no wipe step is skipped.
  const wipeParticipantsRef = useRef<Map<string, RegisteredWipeParticipant>>(new Map());
  const wipeRegistrationOrderRef = useRef(0);
  const onTerminalWipeRef = useRef<TerminalWipeCallback | undefined>(onTerminalWipe);
  const activeWipeRef = useRef<{
    readonly promise: Promise<void>;
    readonly reasons: TerminalWipeReason[];
  } | null>(null);

  useEffect(() => {
    onTerminalWipeRef.current = onTerminalWipe;
  }, [onTerminalWipe]);

  const registerParticipant = useCallback(
    (id: string, callback: TerminalWipeCallback, options?: RegisterTerminalWipeOptions) => {
      const stage: TerminalWipeStage = options?.stage ?? 'storage';
      const order = wipeRegistrationOrderRef.current++;
      wipeParticipantsRef.current.set(id, { callback, stage, order });
      return () => {
        if (wipeParticipantsRef.current.get(id)?.callback === callback) {
          wipeParticipantsRef.current.delete(id);
        }
      };
    },
    [],
  );

  const triggerWipe = useCallback((event: TerminalWipeEvent): Promise<void> => {
    if (activeWipeRef.current) {
      if (!activeWipeRef.current.reasons.includes(event.reason)) {
        activeWipeRef.current.reasons.push(event.reason);
      }
      return activeWipeRef.current.promise;
    }

    const reasons: TerminalWipeReason[] = [event.reason];
    const run = (async () => {
      const ordered = [...wipeParticipantsRef.current.values()].sort(
        (a, b) => WIPE_STAGE_ORDER[a.stage] - WIPE_STAGE_ORDER[b.stage] || a.order - b.order,
      );

      const errors: unknown[] = [];
      for (const participant of ordered) {
        try {
          await participant.callback({
            ...event,
            coalescedReasons: [...reasons],
          });
        } catch (error) {
          errors.push(error);
        }
      }
      if (onTerminalWipeRef.current) {
        try {
          await onTerminalWipeRef.current({
            ...event,
            coalescedReasons: [...reasons],
          });
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length === 1) {
        throw errors[0];
      }
      if (errors.length > 1) {
        throw new AggregateError(errors, 'Multiple errors occurred during terminal wipe.');
      }
    })().finally(() => {
      activeWipeRef.current = null;
    });

    activeWipeRef.current = { promise: run, reasons };
    return run;
  }, []);

  const terminalWipe = useMemo<TerminalWipeCoordinator>(
    () => ({ triggerWipe, registerParticipant }),
    [triggerWipe, registerParticipant],
  );

  // Foreground lifecycle bridge: maintains a single underlying subscription to
  // foregroundLifecycleSource, deduplicates consecutive identical emissions, and
  // cleans up automatically when unmounted.
  const foregroundBridge = useMemo(
    () => createForegroundLifecycleBridge(foregroundLifecycleSource),
    [foregroundLifecycleSource],
  );

  const foregroundState = useSyncExternalStore(
    foregroundBridge.subscribe,
    foregroundBridge.getSnapshot,
    foregroundBridge.getSnapshot,
  );

  // Wire TanStack Query focus & online managers to React Native foreground
  // lifecycle and Instance reachability so queries refetch on resume/reconnect.
  useEffect(() => {
    focusManager.setFocused(foregroundState === 'foreground');
  }, [foregroundState]);

  useEffect(() => {
    onlineManager.setOnline(reachability.status !== 'offline');
  }, [reachability.status]);

  const foregroundLifecycle = useMemo<ForegroundLifecycleContextValue>(
    () => ({
      state: foregroundState,
      isForeground: foregroundState === 'foreground',
      subscribe: foregroundBridge.subscribe,
    }),
    [foregroundState, foregroundBridge],
  );

  const runtimeValue = useMemo<CoreRuntimeContextValue>(
    () => ({
      authSession,
      apiClient,
      terminalWipe,
      foregroundLifecycle,
      reachability,
      renderOfflineIndicator,
    }),
    [
      authSession,
      apiClient,
      terminalWipe,
      foregroundLifecycle,
      reachability,
      renderOfflineIndicator,
    ],
  );

  return (
    <QueryClientProvider client={queryClient}>
      <CoreRuntimeContext.Provider value={runtimeValue}>
        <ThemeProvider
          initialPaletteId={initialPaletteId}
          initialMode={initialMode}
          initialSurface={initialSurface}
        >
          {children}
        </ThemeProvider>
      </CoreRuntimeContext.Provider>
    </QueryClientProvider>
  );
}

export function useCoreRuntime(): CoreRuntimeContextValue {
  const ctx = useContext(CoreRuntimeContext);
  if (!ctx) {
    throw new Error('useCoreRuntime must be used within RootProviders');
  }
  return ctx;
}

export function useOptionalCoreRuntime(): CoreRuntimeContextValue | null {
  return useContext(CoreRuntimeContext);
}

export function useAuthSession(): AuthSessionProvider {
  return useCoreRuntime().authSession;
}

export function useOutpostApiClient(): OutpostApiClient | null {
  return useCoreRuntime().apiClient;
}

export function useTerminalWipe(): TerminalWipeCoordinator {
  return useCoreRuntime().terminalWipe;
}

export function useForegroundLifecycle(): ForegroundLifecycleContextValue {
  return useCoreRuntime().foregroundLifecycle;
}

export function useForegroundEffect(handlers: {
  readonly onForeground?: () => void;
  readonly onBackground?: () => void;
}): void {
  const { subscribe } = useForegroundLifecycle();
  const handlersRef = useRef(handlers);

  useEffect(() => {
    handlersRef.current = handlers;
  }, [handlers]);

  useEffect(() => {
    return subscribe((next) => {
      if (next === 'foreground') {
        handlersRef.current.onForeground?.();
      } else {
        handlersRef.current.onBackground?.();
      }
    });
  }, [subscribe]);
}

export function useInstanceReachability(): InstanceReachabilityState {
  return useCoreRuntime().reachability;
}

/**
 * Renders the shell offline-indicator slot element from RootProviders when mounted,
 * or returns null when AppShell is rendered standalone outside RootProviders.
 */
export function useOfflineIndicatorSlot(): React.ReactNode {
  const runtime = useOptionalCoreRuntime();
  if (!runtime) {
    return null;
  }
  return runtime.renderOfflineIndicator(runtime.reachability);
}
