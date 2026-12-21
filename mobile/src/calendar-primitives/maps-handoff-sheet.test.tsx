import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { ActionSheetIOS, Linking, Platform, Pressable, Text } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { ThemeProvider } from '../theme';
import {
  presentIosMapsChooser,
  useMapsHandoff,
  type MapsHandoffResult,
} from './maps-handoff';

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

function MapsHandoffHarness({
  location,
  onResult,
}: {
  readonly location: string;
  readonly onResult: (result: MapsHandoffResult) => void;
}) {
  const { enabled, openLocation, chooserElement } = useMapsHandoff(undefined, {
    capabilities: [],
  });

  return (
    <>
      <Pressable
        testID="open-maps-btn"
        disabled={!enabled}
        onPress={() => {
          void openLocation(location).then(onResult);
        }}
      >
        <Text>{location}</Text>
      </Pressable>
      {chooserElement}
    </>
  );
}

describe('calendar-primitives/maps-handoff shared ActionSheet chooser', () => {
  const originalPlatformOS = Platform.OS;

  beforeEach(() => {
    jest.clearAllMocks();
    Object.defineProperty(Platform, 'OS', { configurable: true, value: 'ios' });
  });

  afterEach(() => {
    Object.defineProperty(Platform, 'OS', {
      configurable: true,
      value: originalPlatformOS,
    });
    jest.restoreAllMocks();
  });

  it('presents shared ActionSheet (never ActionSheetIOS) on iOS when multiple maps apps are installed and opens the picked app', async () => {
    const nativeSheetSpy = jest.spyOn(ActionSheetIOS, 'showActionSheetWithOptions');
    jest
      .spyOn(Linking, 'canOpenURL')
      .mockImplementation(async (url) => url === 'comgooglemaps://' || url === 'waze://');
    const openUrlSpy = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
    const onResult = jest.fn();

    await renderWithProviders(
      <MapsHandoffHarness location="Ferry Building, SF" onResult={onResult} />,
    );

    await fireEvent.press(screen.getByTestId('open-maps-btn'));

    // Shared ActionSheet (SwipeDismissSheet) opens instead of ActionSheetIOS.
    await waitFor(() => {
      expect(screen.getByTestId('maps-handoff-chooser-grab-handle')).toBeTruthy();
    });
    expect(nativeSheetSpy).not.toHaveBeenCalled();
    expect(screen.getByText('Open in Maps')).toBeTruthy();
    expect(screen.getByTestId('maps-handoff-chooser-action-apple')).toBeTruthy();
    expect(screen.getByTestId('maps-handoff-chooser-action-google')).toBeTruthy();
    expect(screen.getByTestId('maps-handoff-chooser-action-waze')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('maps-handoff-chooser-action-google'));

    await waitFor(() => {
      expect(onResult).toHaveBeenCalledWith({
        kind: 'opened',
        app: 'google',
        url: 'comgooglemaps://?q=Ferry%20Building%2C%20SF',
      });
    });
    expect(openUrlSpy).toHaveBeenCalledWith('comgooglemaps://?q=Ferry%20Building%2C%20SF');
    expect(screen.queryByTestId('maps-handoff-chooser-grab-handle')).toBeNull();
  });

  it('resolves cancelled when dismissing the shared ActionSheet via Cancel without opening any URL', async () => {
    const nativeSheetSpy = jest.spyOn(ActionSheetIOS, 'showActionSheetWithOptions');
    jest
      .spyOn(Linking, 'canOpenURL')
      .mockImplementation(async (url) => url === 'comgooglemaps://');
    const openUrlSpy = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
    const onResult = jest.fn();

    await renderWithProviders(
      <MapsHandoffHarness location="Blue Bottle" onResult={onResult} />,
    );

    await fireEvent.press(screen.getByTestId('open-maps-btn'));

    await waitFor(() => {
      expect(screen.getByTestId('maps-handoff-chooser-cancel')).toBeTruthy();
    });

    await fireEvent.press(screen.getByTestId('maps-handoff-chooser-cancel'));

    await waitFor(() => {
      expect(onResult).toHaveBeenCalledWith({ kind: 'cancelled' });
    });
    expect(nativeSheetSpy).not.toHaveBeenCalled();
    expect(openUrlSpy).not.toHaveBeenCalled();
  });

  it('routes presentIosMapsChooser through the mounted ActionSheet host without calling ActionSheetIOS', async () => {
    const nativeSheetSpy = jest.spyOn(ActionSheetIOS, 'showActionSheetWithOptions');
    await renderWithProviders(
      <MapsHandoffHarness location="HQ" onResult={jest.fn()} />,
    );

    let pending!: Promise<'apple' | 'google' | 'waze' | null>;
    await act(async () => {
      pending = presentIosMapsChooser(
        [
          { id: 'apple', label: 'Apple Maps', url: 'maps://?q=HQ' },
          { id: 'waze', label: 'Waze', url: 'waze://?q=HQ' },
        ],
        'HQ',
      );
    });

    await waitFor(() => {
      expect(screen.getByTestId('maps-handoff-chooser-action-waze')).toBeTruthy();
    });
    await fireEvent.press(screen.getByTestId('maps-handoff-chooser-action-waze'));

    await expect(pending).resolves.toBe('waze');
    expect(nativeSheetSpy).not.toHaveBeenCalled();
  });
});
