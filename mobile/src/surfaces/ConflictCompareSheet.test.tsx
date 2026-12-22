import { fireEvent, render, screen } from '@testing-library/react-native';
import React from 'react';
import { Dimensions, StyleSheet } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { ThemeProvider } from '../theme';
import { ConflictCompareSheet } from './ConflictCompareSheet';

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

describe('ConflictCompareSheet', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('stacks panes on phones, shows side-by-side on tablets, and wires conflict resolution actions', async () => {
    const onReloadLatest = jest.fn();
    const onOverwrite = jest.fn();
    const onSaveCopy = jest.fn();
    const onCopyUnsaved = jest.fn();
    const onDiscard = jest.fn();
    const onDismiss = jest.fn();

    jest.spyOn(Dimensions, 'get').mockReturnValue({
      width: 390,
      height: 844,
      scale: 2,
      fontScale: 1,
    });

    const view = await renderWithProviders(
      <ConflictCompareSheet
        visible
        title="Note changed on another device"
        subtitle="Project plan.md"
        remoteLabel="Latest in storage"
        remoteText="# Remote heading"
        localLabel="Your draft"
        localText="# Local draft"
        onReloadLatest={onReloadLatest}
        onOverwrite={onOverwrite}
        onSaveCopy={onSaveCopy}
        onCopyUnsaved={onCopyUnsaved}
        onDiscard={onDiscard}
        onDismiss={onDismiss}
        testID="md-conflict"
      />,
    );

    expect(screen.getByTestId('md-conflict-grab-handle')).toBeTruthy();
    expect(screen.getByTestId('md-conflict-remote')).toHaveTextContent(/Latest in storage/);
    expect(screen.getByTestId('md-conflict-remote')).toHaveTextContent(/# Remote heading/);
    expect(screen.getByTestId('md-conflict-local')).toHaveTextContent(/Your draft/);
    expect(screen.getByTestId('md-conflict-local')).toHaveTextContent(/# Local draft/);
    expect(StyleSheet.flatten(screen.getByTestId('md-conflict-versions').props.style).flexDirection).toBe(
      'column',
    );

    await fireEvent.press(screen.getByTestId('md-conflict-reload'));
    await fireEvent.press(screen.getByTestId('md-conflict-overwrite'));
    await fireEvent.press(screen.getByTestId('md-conflict-save-copy'));
    await fireEvent.press(screen.getByTestId('md-conflict-copy-unsaved'));
    await fireEvent.press(screen.getByTestId('md-conflict-discard'));
    await fireEvent.press(screen.getByTestId('md-conflict-close'));

    expect(onReloadLatest).toHaveBeenCalledTimes(1);
    expect(onOverwrite).toHaveBeenCalledTimes(1);
    expect(onSaveCopy).toHaveBeenCalledTimes(1);
    expect(onCopyUnsaved).toHaveBeenCalledTimes(1);
    expect(onDiscard).toHaveBeenCalledTimes(1);
    expect(onDismiss).toHaveBeenCalledTimes(1);

    await view.unmount();

    // Tablet width places both version panes side-by-side.
    jest.spyOn(Dimensions, 'get').mockReturnValue({
      width: 1024,
      height: 768,
      scale: 2,
      fontScale: 1,
    });

    await renderWithProviders(
      <ConflictCompareSheet
        visible
        title="Description conflict"
        remoteText="Server version"
        localText="Local version"
        onReloadLatest={jest.fn()}
        onOverwrite={jest.fn()}
        onDismiss={jest.fn()}
        testID="tablet-conflict"
      />,
    );

    expect(
      StyleSheet.flatten(screen.getByTestId('tablet-conflict-versions').props.style).flexDirection,
    ).toBe('row');
  });

  it('disables Overwrite and Reload while remote text is loading and offers Retry on load failure', async () => {
    const onReloadLatest = jest.fn();
    const onOverwrite = jest.fn();
    const onRetryRemote = jest.fn();

    const view = await renderWithProviders(
      <ConflictCompareSheet
        visible
        title="Conflict"
        remoteText={null}
        localText="Unsaved draft"
        onReloadLatest={onReloadLatest}
        onOverwrite={onOverwrite}
        onDismiss={jest.fn()}
        testID="loading-conflict"
      />,
    );

    expect(screen.getByTestId('loading-conflict-remote-loading')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('loading-conflict-reload'));
    await fireEvent.press(screen.getByTestId('loading-conflict-overwrite'));
    expect(onReloadLatest).not.toHaveBeenCalled();
    expect(onOverwrite).not.toHaveBeenCalled();

    await view.rerender(
      <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
        <ThemeProvider initialMode="light">
          <ConflictCompareSheet
            visible
            title="Conflict"
            remoteText={null}
            remoteLoadFailed
            error="Could not load latest version."
            localText="Unsaved draft"
            onReloadLatest={onReloadLatest}
            onOverwrite={onOverwrite}
            onRetryRemote={onRetryRemote}
            onDismiss={jest.fn()}
            testID="loading-conflict"
          />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    expect(screen.getByTestId('loading-conflict-error')).toHaveTextContent(
      'Could not load latest version.',
    );
    await fireEvent.press(screen.getByTestId('loading-conflict-retry'));
    expect(onRetryRemote).toHaveBeenCalledTimes(1);
  });

  it('locks dismissal while busy', async () => {
    const onDismiss = jest.fn();
    await renderWithProviders(
      <ConflictCompareSheet
        visible
        title="Conflict"
        remoteText="Server"
        localText="Local"
        busy
        onReloadLatest={jest.fn()}
        onOverwrite={jest.fn()}
        onDismiss={onDismiss}
        testID="busy-conflict"
      />,
    );

    await fireEvent.press(screen.getByTestId('busy-conflict-backdrop'));
    await fireEvent.press(screen.getByTestId('busy-conflict-close'));
    expect(onDismiss).not.toHaveBeenCalled();
  });
});
