import { createOutpostClient } from '@outpost/api-client';
import { focusManager, onlineManager, useQueryClient } from '@tanstack/react-query';
import { act, render, screen } from '@testing-library/react-native';
import React, { useEffect } from 'react';
import { AppState, Text, View } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { AppShell } from '../navigation';
import {
  type AuthSessionProvider,
  type ForegroundAppState,
  type ForegroundLifecycleListener,
  type ForegroundLifecycleSource,
  type InstanceReachabilityState,
  type TerminalWipeEvent,
} from './contracts';
import {
  RootProviders,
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
