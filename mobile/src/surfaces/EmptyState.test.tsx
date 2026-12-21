import { fireEvent, render, screen } from '@testing-library/react-native';
import { Inbox } from 'lucide-react-native';
import React from 'react';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { ThemeProvider } from '../theme';
import { EmptyState } from './EmptyState';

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

describe('EmptyState', () => {
  it('renders title, description, icon, and primary/secondary actions', async () => {
    const onPrimary = jest.fn();
    const onSecondary = jest.fn();

    await renderWithProviders(
      <EmptyState
        icon={Inbox}
        title="No messages here"
        description="Everything in this mailbox is clear."
        primaryAction={{ label: 'Compose', onPress: onPrimary }}
        secondaryAction={{ label: 'Refresh', onPress: onSecondary }}
        testID="mail-empty"
      />,
    );

    expect(screen.getByTestId('mail-empty')).toBeTruthy();
    expect(screen.getByText('No messages here')).toBeTruthy();
    expect(screen.getByText('Everything in this mailbox is clear.')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('mail-empty-primary-action'));
    await fireEvent.press(screen.getByTestId('mail-empty-secondary-action'));

    expect(onPrimary).toHaveBeenCalledTimes(1);
    expect(onSecondary).toHaveBeenCalledTimes(1);
  });

  it('renders cleanly in compact mode without actions', async () => {
    await renderWithProviders(
      <EmptyState
        compact
        title="No matching time zones."
        testID="tz-empty"
      />,
    );

    expect(screen.getByTestId('tz-empty')).toBeTruthy();
    expect(screen.getByText('No matching time zones.')).toBeTruthy();
    expect(screen.queryByTestId('tz-empty-primary-action')).toBeNull();
  });
});
