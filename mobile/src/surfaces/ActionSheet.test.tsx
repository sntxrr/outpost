import { fireEvent, render, screen } from '@testing-library/react-native';
import { Pencil, Trash2 } from 'lucide-react-native';
import React from 'react';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { ThemeProvider } from '../theme';
import { ActionSheet, type ActionSheetAction } from './ActionSheet';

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

describe('ActionSheet', () => {
  it('renders title, subtitle, and actions inside SwipeDismissSheet and dismisses on action press', async () => {
    const onRename = jest.fn();
    const onDelete = jest.fn();
    const onDismiss = jest.fn();
    const callOrder: string[] = [];

    const actions: readonly ActionSheetAction[] = [
      {
        id: 'rename',
        label: 'Rename',
        icon: Pencil,
        onPress: () => {
          callOrder.push('rename');
          onRename();
        },
      },
      {
        id: 'delete',
        label: 'Move to Trash',
        detail: 'Can be undone',
        icon: Trash2,
        tone: 'danger',
        onPress: onDelete,
      },
    ];

    await renderWithProviders(
      <ActionSheet
        visible
        title="Roadmap.md"
        subtitle="Notes"
        actions={actions}
        onDismiss={() => {
          callOrder.push('dismiss');
          onDismiss();
        }}
        testID="item-menu"
      />,
    );

    expect(screen.getByTestId('item-menu-grab-handle')).toBeTruthy();
    expect(screen.getByText('Roadmap.md')).toBeTruthy();
    expect(screen.getByText('Notes')).toBeTruthy();
    expect(screen.getByText('Can be undone')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('item-menu-action-rename'));
    expect(onRename).toHaveBeenCalledTimes(1);
    expect(onDismiss).toHaveBeenCalledTimes(1);
    // Action handler runs before onDismiss so promise-based choosers resolve cleanly.
    expect(callOrder).toEqual(['rename', 'dismiss']);
  });

  it('respects disabled actions, dismissOnPress=false, selected state, and optional Cancel row', async () => {
    const onDisabled = jest.fn();
    const onKeepOpen = jest.fn();
    const onDismiss = jest.fn();

    await renderWithProviders(
      <ActionSheet
        visible
        title="Open in Maps"
        actions={[
          {
            id: 'offline-only',
            label: 'Share link',
            detail: 'Needs connection',
            disabled: true,
            onPress: onDisabled,
          },
          {
            id: 'apple',
            label: 'Apple Maps',
            selected: true,
            dismissOnPress: false,
            onPress: onKeepOpen,
          },
        ]}
        showCancel
        cancelLabel="Cancel"
        onDismiss={onDismiss}
        testID="maps-menu"
      />,
    );

    const disabledBtn = screen.getByTestId('maps-menu-action-offline-only');
    expect(disabledBtn.props.accessibilityState).toEqual(
      expect.objectContaining({ disabled: true }),
    );
    await fireEvent.press(disabledBtn);
    expect(onDisabled).not.toHaveBeenCalled();

    const appleBtn = screen.getByTestId('maps-menu-action-apple');
    expect(appleBtn.props.accessibilityState).toEqual(
      expect.objectContaining({ selected: true }),
    );
    await fireEvent.press(appleBtn);
    expect(onKeepOpen).toHaveBeenCalledTimes(1);
    expect(onDismiss).not.toHaveBeenCalled();

    await fireEvent.press(screen.getByTestId('maps-menu-cancel'));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('dismisses via backdrop tap when visible', async () => {
    const onDismiss = jest.fn();
    await renderWithProviders(
      <ActionSheet
        visible
        title="Actions"
        actions={[{ id: 'copy', label: 'Copy', onPress: jest.fn() }]}
        onDismiss={onDismiss}
        testID="quick-menu"
      />,
    );

    await fireEvent.press(screen.getByTestId('quick-menu-backdrop'));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});
