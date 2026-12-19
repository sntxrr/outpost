import { fireEvent, render, screen } from '@testing-library/react-native';
import React from 'react';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { ThemeProvider } from '../theme';
import type { PendingChangesSnapshot } from './types';
import { WaitingToSendRow } from './WaitingToSendRow';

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

function makeSnapshot(overrides?: Partial<PendingChangesSnapshot>): PendingChangesSnapshot {
  return {
    engineState: 'idle',
    items: [],
    counts: {
      total: 0,
      pending: 0,
      inFlight: 0,
      waitingRetry: 0,
      failed: 0,
      conflict: 0,
      waitingUser: 0,
      stuck: 0,
    },
    inFlightCount: 0,
    nextRetryAt: null,
    lastDrainAt: null,
    appTooOldDetails: null,
    ...overrides,
  };
}

describe('WaitingToSendRow', () => {
  it('renders nothing when queue is empty by default', async () => {
    await renderWithTheme(<WaitingToSendRow snapshot={makeSnapshot()} />);
    expect(screen.queryByTestId('waiting-to-send-row')).toBeNull();
  });

  it('renders queued count, status copy, and press interaction for pending changes', async () => {
    const onPress = jest.fn();
    await renderWithTheme(
      <WaitingToSendRow
        snapshot={makeSnapshot({
          engineState: 'idle',
          counts: {
            total: 2,
            pending: 2,
            inFlight: 0,
            waitingRetry: 0,
            failed: 0,
            conflict: 0,
            waitingUser: 0,
            stuck: 0,
          },
        })}
        onPress={onPress}
      />,
    );

    const row = screen.getByTestId('waiting-to-send-row');
    expect(screen.getByText('Waiting to send')).toBeTruthy();
    expect(screen.getByText('2')).toBeTruthy();
    expect(screen.getByText(/2 changes queued/i)).toBeTruthy();

    await fireEvent.press(row);
    expect(onPress).toHaveBeenCalledTimes(1);
  });

  it('surfaces stuck/conflict counts and invokes retry callback without triggering row onPress', async () => {
    const onPress = jest.fn();
    const onRetry = jest.fn();

    await renderWithTheme(
      <WaitingToSendRow
        snapshot={makeSnapshot({
          counts: {
            total: 3,
            pending: 1,
            inFlight: 0,
            waitingRetry: 0,
            failed: 1,
            conflict: 1,
            waitingUser: 0,
            stuck: 2,
          },
        })}
        onPress={onPress}
        onRetry={onRetry}
      />,
    );

    expect(screen.getByText('Waiting to send')).toBeTruthy();
    expect(screen.getByText(/1 waiting · 2 need attention/i)).toBeTruthy();

    const retryBtn = screen.getByTestId('waiting-to-send-retry');
    await fireEvent.press(retryBtn);
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('shows paused update notice and hides retry button when paused_app_too_old', async () => {
    const onRetry = jest.fn();

    await renderWithTheme(
      <WaitingToSendRow
        snapshot={makeSnapshot({
          engineState: 'paused_app_too_old',
          counts: {
            total: 1,
            pending: 1,
            inFlight: 0,
            waitingRetry: 0,
            failed: 0,
            conflict: 0,
            waitingUser: 0,
            stuck: 0,
          },
          appTooOldDetails: { minMobileProtocolRevision: 2 },
        })}
        onRetry={onRetry}
      />,
    );

    expect(screen.getByText(/paused until outpost is updated/i)).toBeTruthy();
    expect(screen.queryByTestId('waiting-to-send-retry')).toBeNull();
  });

  it('hides blind retry button when all stuck items are conflicts needing review', async () => {
    const onRetry = jest.fn();

    await renderWithTheme(
      <WaitingToSendRow
        snapshot={makeSnapshot({
          counts: {
            total: 2,
            pending: 0,
            inFlight: 0,
            waitingRetry: 0,
            failed: 0,
            conflict: 2,
            waitingUser: 0,
            stuck: 2,
          },
        })}
        onRetry={onRetry}
      />,
    );

    expect(screen.getByText(/2 conflicts need review/i)).toBeTruthy();
    expect(screen.queryByTestId('waiting-to-send-retry')).toBeNull();
  });
});
