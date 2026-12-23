import { fireEvent, render, screen } from '@testing-library/react-native';
import React from 'react';
import { StyleSheet } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { ThemeProvider, paletteIds, resolveTheme } from '../theme';
import { ConfirmSheet } from './ConfirmSheet';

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

describe('ConfirmSheet', () => {
  it('renders on SwipeDismissSheet and routes Confirm and Cancel actions', async () => {
    const onConfirm = jest.fn();
    const onDismiss = jest.fn();
    const lightTheme = resolveTheme({
      paletteId: paletteIds[0],
      mode: 'light',
      systemColorScheme: 'light',
      isPhone: true,
    });

    await renderWithProviders(
      <ConfirmSheet
        visible
        title="Empty Trash?"
        message="All messages in Trash will be permanently deleted. This cannot be undone."
        confirmLabel="Empty Trash"
        cancelLabel="Cancel"
        tone="danger"
        onConfirm={onConfirm}
        onDismiss={onDismiss}
        testID="empty-trash-confirm"
      />,
    );

    expect(screen.getByTestId('empty-trash-confirm-grab-handle')).toBeTruthy();
    expect(screen.getByText('Empty Trash?')).toBeTruthy();
    expect(
      screen.getByText(
        'All messages in Trash will be permanently deleted. This cannot be undone.',
      ),
    ).toBeTruthy();

    const confirmBtn = screen.getByTestId('empty-trash-confirm-confirm');
    expect(StyleSheet.flatten(confirmBtn.props.style).backgroundColor).toBe(
      lightTheme.colors.statusErr,
    );

    await fireEvent.press(confirmBtn);
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onDismiss).not.toHaveBeenCalled();

    await fireEvent.press(screen.getByTestId('empty-trash-confirm-cancel'));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('locks buttons and backdrop dismiss while busy and shows inline errors', async () => {
    const onConfirm = jest.fn();
    const onDismiss = jest.fn();

    await renderWithProviders(
      <ConfirmSheet
        visible
        title="Delete folder permanently?"
        confirmLabel="Delete permanently"
        destructive
        busy
        error="Could not reach Instance."
        onConfirm={onConfirm}
        onDismiss={onDismiss}
        testID="delete-confirm"
      />,
    );

    expect(screen.getByTestId('delete-confirm-error')).toHaveTextContent(
      'Could not reach Instance.',
    );

    await fireEvent.press(screen.getByTestId('delete-confirm-confirm'));
    await fireEvent.press(screen.getByTestId('delete-confirm-cancel'));
    await fireEvent.press(screen.getByTestId('delete-confirm-backdrop'));

    expect(onConfirm).not.toHaveBeenCalled();
    expect(onDismiss).not.toHaveBeenCalled();
  });

  it('calls custom onCancel instead of onDismiss when provided', async () => {
    const onCancel = jest.fn();
    const onDismiss = jest.fn();

    await renderWithProviders(
      <ConfirmSheet
        visible
        title="Discard changes?"
        onConfirm={jest.fn()}
        onCancel={onCancel}
        onDismiss={onDismiss}
        testID="discard-confirm"
      />,
    );

    await fireEvent.press(screen.getByTestId('discard-confirm-cancel'));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onDismiss).not.toHaveBeenCalled();
  });
});
