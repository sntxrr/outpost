import { fireEvent, render, screen } from '@testing-library/react-native';
import React from 'react';
import { Text } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { RootProviders, type InstanceReachabilityState } from '../core';
import { ThemeProvider } from '../theme';
import { AppShell } from './AppShell';
import {
  OfflineIndicator,
  createOfflineIndicatorRenderer,
} from './offline-indicator';

const initialMetrics = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 47, left: 0, right: 0, bottom: 34 },
};

function renderWithTheme(node: React.ReactElement) {
  return render(
    <SafeAreaProvider initialMetrics={initialMetrics}>
      <ThemeProvider initialPaletteId="graphite" initialMode="light" initialSurface="flat">
        {node}
      </ThemeProvider>
    </SafeAreaProvider>,
  );
}

describe('OfflineIndicator', () => {
  it('renders nothing when Instance reachability is online, unknown, or reconnecting by default', async () => {
    const view = await renderWithTheme(
      <OfflineIndicator
        reachability={{ status: 'online', lastReachableAt: '2026-12-19T00:00:00Z', reason: null }}
      />,
    );
    expect(screen.queryByTestId('offline-indicator')).toBeNull();

    await view.rerender(
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light" initialSurface="flat">
          <OfflineIndicator
            reachability={{ status: 'unknown', lastReachableAt: null, reason: null }}
          />
        </ThemeProvider>
      </SafeAreaProvider>,
    );
    expect(screen.queryByTestId('offline-indicator')).toBeNull();

    await view.rerender(
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light" initialSurface="flat">
          <OfflineIndicator
            reachability={{
              status: 'reconnecting',
              lastReachableAt: '2026-12-19T00:00:00Z',
              reason: 'instance_unreachable',
            }}
          />
        </ThemeProvider>
      </SafeAreaProvider>,
    );
    expect(screen.queryByTestId('offline-indicator')).toBeNull();
  });

  it('renders accessible Instance-unreachable offline indicator with optional retry action', async () => {
    const onRetry = jest.fn();
    await renderWithTheme(
      <OfflineIndicator
        reachability={{
          status: 'offline',
          lastReachableAt: '2026-12-19T00:00:00Z',
          reason: 'instance_unreachable',
        }}
        onRetry={onRetry}
      />,
    );

    const banner = screen.getByTestId('offline-indicator');
    expect(banner.props.accessibilityRole).toBe('alert');
    expect(banner.props.accessibilityLiveRegion).toBe('polite');
    expect(banner.props.accessibilityLabel).toMatch(/cannot reach outpost/i);
    expect(screen.getByText('Cannot reach Outpost')).toBeTruthy();
    expect(screen.getByText('Showing offline data')).toBeTruthy();

    const retryButton = screen.getByTestId('offline-indicator-retry');
    expect(retryButton.props.accessibilityRole).toBe('button');
    await fireEvent.press(retryButton);
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('renders distinct copy for network_offline, server_error, tls_error, and opt-in reconnecting', async () => {
    const cases: {
      readonly state: InstanceReachabilityState;
      readonly expectedText: string;
      readonly showWhileReconnecting?: boolean;
    }[] = [
      {
        state: { status: 'offline', lastReachableAt: null, reason: 'network_offline' },
        expectedText: 'Offline',
      },
      {
        state: { status: 'offline', lastReachableAt: null, reason: 'server_error' },
        expectedText: 'Outpost unavailable',
      },
      {
        state: { status: 'offline', lastReachableAt: null, reason: 'tls_error' },
        expectedText: 'Cannot verify secure connection',
      },
      {
        state: { status: 'reconnecting', lastReachableAt: null, reason: 'instance_unreachable' },
        expectedText: 'Reconnecting to Outpost…',
        showWhileReconnecting: true,
      },
    ];

    for (const testCase of cases) {
      const view = await renderWithTheme(
        <OfflineIndicator
          reachability={testCase.state}
          showWhileReconnecting={testCase.showWhileReconnecting}
        />,
      );
      expect(screen.getByTestId('offline-indicator')).toBeTruthy();
      expect(screen.getByText(testCase.expectedText)).toBeTruthy();
      await view.unmount();
    }
  });

  it('plugs cleanly into AppShell via RootProviders renderOfflineIndicator slot', async () => {
    const onRetry = jest.fn();
    const renderOffline = createOfflineIndicatorRenderer({ onRetry });

    const view = await render(
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <RootProviders
          reachability={{
            status: 'offline',
            lastReachableAt: '2026-12-19T00:00:00Z',
            reason: 'instance_unreachable',
          }}
          renderOfflineIndicator={renderOffline}
        >
          <AppShell activeRoute="email" onNavigate={jest.fn()}>
            <Text testID="body">Inbox</Text>
          </AppShell>
        </RootProviders>
      </SafeAreaProvider>,
    );

    expect(screen.getByTestId('shell-offline-indicator-slot')).toBeTruthy();
    expect(screen.getByTestId('offline-indicator')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('offline-indicator-retry'));
    expect(onRetry).toHaveBeenCalledTimes(1);

    await view.rerender(
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <RootProviders
          reachability={{
            status: 'online',
            lastReachableAt: '2026-12-19T00:01:00Z',
            reason: null,
          }}
          renderOfflineIndicator={renderOffline}
        >
          <AppShell activeRoute="email" onNavigate={jest.fn()}>
            <Text testID="body">Inbox</Text>
          </AppShell>
        </RootProviders>
      </SafeAreaProvider>,
    );

    expect(screen.queryByTestId('shell-offline-indicator-slot')).toBeNull();
    expect(screen.queryByTestId('offline-indicator')).toBeNull();
  });
});
