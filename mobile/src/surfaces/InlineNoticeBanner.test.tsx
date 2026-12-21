import { fireEvent, render, screen } from '@testing-library/react-native';
import React from 'react';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { ThemeProvider } from '../theme';
import { InlineNoticeBanner } from './InlineNoticeBanner';

const INITIAL_METRICS = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 20, right: 0, bottom: 20, left: 0 },
};

function renderWithProviders(ui: React.ReactElement) {
  return render(
    <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
      <ThemeProvider initialMode="light">{ui}</ThemeProvider>
    </SafeAreaProvider>,
  );
}

describe('InlineNoticeBanner', () => {
  it('renders title, message, action, and dismiss button and triggers callbacks', async () => {
    const onRetry = jest.fn();
    const onDismiss = jest.fn();

    await renderWithProviders(
      <InlineNoticeBanner
        tone="error"
        title="Upload failed"
        message="Photo could not be uploaded to storage."
        action={{ label: 'Retry', onPress: onRetry }}
        onDismiss={onDismiss}
        testID="upload-notice"
      />,
    );

    const banner = screen.getByTestId('upload-notice');
    expect(banner.props.accessibilityRole).toBe('alert');
    expect(screen.getByText('Upload failed')).toBeTruthy();
    expect(screen.getByText('Photo could not be uploaded to storage.')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('upload-notice-action'));
    expect(onRetry).toHaveBeenCalledTimes(1);

    await fireEvent.press(screen.getByTestId('upload-notice-dismiss'));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('renders offline and info tones with polite live region', async () => {
    await renderWithProviders(
      <InlineNoticeBanner
        tone="offline"
        message="Showing cached copy while offline."
        testID="offline-notice"
      />,
    );

    const banner = screen.getByTestId('offline-notice');
    expect(banner.props.accessibilityLiveRegion).toBe('polite');
    expect(screen.getByText('Showing cached copy while offline.')).toBeTruthy();
    expect(screen.queryByTestId('offline-notice-dismiss')).toBeNull();
  });
});
