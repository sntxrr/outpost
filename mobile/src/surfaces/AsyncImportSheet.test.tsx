import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { Text } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { ThemeProvider } from '../theme';
import { AsyncImportSheet, type AsyncImportJobSnapshot } from './AsyncImportSheet';
import { clearMonotonicProgressStore } from './AnimatedProgressBar';
import { resetToastStore } from './toast-store';

const TEST_METRICS = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 47, left: 0, right: 0, bottom: 34 },
};

function renderWithProviders(ui: React.ReactElement) {
  return render(
    <SafeAreaProvider initialMetrics={TEST_METRICS}>
      <ThemeProvider initialMode="light">{ui}</ThemeProvider>
    </SafeAreaProvider>,
  );
}

describe('AsyncImportSheet (ADR-0038 / #1240)', () => {
  beforeEach(() => {
    clearMonotonicProgressStore();
    resetToastStore();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('renders preview loading, preview error with retry, and form + preview summary', async () => {
    const onRetryPreview = jest.fn();

    const { rerender } = await renderWithProviders(
      <AsyncImportSheet
        visible
        title="Import to Calendar"
        subtitle="team.ics"
        primaryActionLabel="Import events"
        previewStatus="loading"
        previewLoadingMessage="Reading calendar file…"
        onSubmit={jest.fn()}
        pollJob={jest.fn()}
        onDismiss={jest.fn()}
      />,
    );

    expect(screen.getByTestId('async-import-sheet-preview-loading')).toBeTruthy();
    expect(screen.getByText('Reading calendar file…')).toBeTruthy();

    await rerender(
      <SafeAreaProvider initialMetrics={TEST_METRICS}>
        <ThemeProvider initialMode="light">
          <AsyncImportSheet
            visible
            title="Import to Calendar"
            subtitle="team.ics"
            primaryActionLabel="Import events"
            previewStatus="error"
            previewError="Invalid iCalendar file."
            onRetryPreview={onRetryPreview}
            onSubmit={jest.fn()}
            pollJob={jest.fn()}
            onDismiss={jest.fn()}
          />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    expect(screen.getByTestId('async-import-sheet-preview-error')).toBeTruthy();
    expect(screen.getByText('Invalid iCalendar file.')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('async-import-sheet-preview-error-action'));
    expect(onRetryPreview).toHaveBeenCalledTimes(1);

    await rerender(
      <SafeAreaProvider initialMetrics={TEST_METRICS}>
        <ThemeProvider initialMode="light">
          <AsyncImportSheet
            visible
            title="Import to Calendar"
            subtitle="team.ics"
            primaryActionLabel="Import events"
            previewStatus="ready"
            previewSummary="3 events · 1 matching UID"
            previewDetails={['Entry 2 · Floating timezone normalized']}
            renderForm={() => <Text testID="custom-form">Destination picker</Text>}
            onSubmit={jest.fn()}
            pollJob={jest.fn()}
            onDismiss={jest.fn()}
          />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    expect(screen.getByText('3 events · 1 matching UID')).toBeTruthy();
    expect(screen.getByText(/Entry 2 · Floating timezone normalized/)).toBeTruthy();
    expect(screen.getByTestId('custom-form')).toBeTruthy();
  });

  it('submits 202 Accepted job, polls progress on AnimatedProgressBar, announces completion via toast, and notifies caller', async () => {
    jest.useFakeTimers();

    const onJobStarted = jest.fn();
    const onJobSucceeded = jest.fn();
    const announceToast = jest.fn();
    const onSubmit = jest.fn().mockResolvedValue({ jobId: 'job_cal_1' });

    const snapshots: AsyncImportJobSnapshot[] = [
      { id: 'job_cal_1', status: 'running', progress: { processed: 2, total: 4 } },
      {
        id: 'job_cal_1',
        status: 'succeeded',
        progress: { processed: 4, total: 4, created: 4, updated: 0, skipped: 0 },
      },
    ];
    let pollIdx = 0;
    const pollJob = jest.fn().mockImplementation(async () => {
      const next = snapshots[Math.min(pollIdx, snapshots.length - 1)]!;
      pollIdx += 1;
      return next;
    });

    await renderWithProviders(
      <AsyncImportSheet
        visible
        title="Import to Calendar"
        primaryActionLabel="Import events"
        previewStatus="ready"
        previewSummary="4 events"
        pollIntervalMs={500}
        onSubmit={onSubmit}
        pollJob={pollJob}
        onJobStarted={onJobStarted}
        onJobSucceeded={onJobSucceeded}
        announceToast={announceToast}
        formatSuccessSummary={() => '4 events imported'}
        onDismiss={jest.fn()}
      />,
    );

    await fireEvent.press(screen.getByTestId('async-import-sheet-submit'));

    await waitFor(() => {
      expect(onJobStarted).toHaveBeenCalledWith('job_cal_1');
      expect(screen.getByTestId('async-import-sheet-progress-bar')).toBeTruthy();
    });
    expect(
      screen.getByTestId('async-import-sheet-progress-bar').props.accessibilityValue.now,
    ).toBe(50);

    await act(async () => {
      jest.advanceTimersByTime(500);
    });

    await waitFor(() => {
      expect(onJobSucceeded).toHaveBeenCalledWith(snapshots[1]);
      expect(screen.getByTestId('async-import-sheet-complete')).toBeTruthy();
    });
    expect(announceToast).toHaveBeenCalledWith({ message: '4 events imported' });
  });

  it('shows failure InlineNoticeBanner on failed job and supports Retry', async () => {
    const onSubmit = jest
      .fn()
      .mockResolvedValueOnce({ jobId: 'job_fail_1' })
      .mockResolvedValueOnce({ jobId: 'job_ok_2' });
    const pollJob = jest
      .fn()
      .mockResolvedValueOnce({
        id: 'job_fail_1',
        status: 'failed',
        last_error: 'Storage temporarily full',
      })
      .mockResolvedValueOnce({
        id: 'job_ok_2',
        status: 'succeeded',
      });
    const onJobFailed = jest.fn();
    const onJobSucceeded = jest.fn();
    const announceToast = jest.fn();

    await renderWithProviders(
      <AsyncImportSheet
        visible
        title="Import to Contacts"
        primaryActionLabel="Import contacts"
        previewStatus="ready"
        onSubmit={onSubmit}
        pollJob={pollJob}
        onJobFailed={onJobFailed}
        onJobSucceeded={onJobSucceeded}
        announceToast={announceToast}
        formatSuccessSummary={() => 'Contacts imported'}
        onDismiss={jest.fn()}
      />,
    );

    await fireEvent.press(screen.getByTestId('async-import-sheet-submit'));

    await waitFor(() => {
      expect(screen.getByTestId('async-import-sheet-error')).toBeTruthy();
    });
    expect(screen.getByText('Storage temporarily full')).toBeTruthy();
    expect(onJobFailed).toHaveBeenCalledTimes(1);

    await fireEvent.press(screen.getByTestId('async-import-sheet-retry'));

    await waitFor(() => {
      expect(onJobSucceeded).toHaveBeenCalledTimes(1);
    });
    expect(onSubmit).toHaveBeenCalledTimes(2);
    expect(announceToast).toHaveBeenCalledWith({ message: 'Contacts imported' });
  });

  it('recovers an in-flight job after app-closed restart when initialJobId is provided', async () => {
    const pollJob = jest.fn().mockResolvedValueOnce({
      id: 'job_recovered_9',
      status: 'succeeded',
      progress: { created: 2, updated: 1, skipped: 0 },
    });
    const onJobSucceeded = jest.fn();
    const announceToast = jest.fn();

    await renderWithProviders(
      <AsyncImportSheet
        visible
        title="Import to Contacts"
        primaryActionLabel="Import contacts"
        initialJobId="job_recovered_9"
        onSubmit={jest.fn()}
        pollJob={pollJob}
        onJobSucceeded={onJobSucceeded}
        announceToast={announceToast}
        formatSuccessSummary={() => '3 imported, 0 skipped'}
        onDismiss={jest.fn()}
      />,
    );

    await waitFor(() => {
      expect(pollJob).toHaveBeenCalledWith('job_recovered_9', expect.any(AbortSignal));
      expect(onJobSucceeded).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('async-import-sheet-complete')).toBeTruthy();
    });
    expect(announceToast).toHaveBeenCalledWith({ message: '3 imported, 0 skipped' });
  });

  it('disables submission and shows offline InlineNoticeBanner when offline', async () => {
    await renderWithProviders(
      <AsyncImportSheet
        visible
        title="Subscribe to Calendar"
        primaryActionLabel="Subscribe"
        isOffline
        onSubmit={jest.fn()}
        pollJob={jest.fn()}
        onDismiss={jest.fn()}
      />,
    );

    expect(screen.getByTestId('async-import-sheet-offline')).toBeTruthy();
    expect(screen.getByTestId('async-import-sheet-submit').props.accessibilityState?.disabled).toBe(
      true,
    );
  });
});
