import { fireEvent, render, screen } from '@testing-library/react-native';
import React from 'react';
import { Dimensions } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import {
  getLastSelectedSettingsSection,
  resetSettingsSectionRequest,
} from '@/navigation';
import { ThemeProvider } from '@/theme';

import { SettingsScreen } from './SettingsScreen';

function mockViewport(width: number, height: number) {
  jest.spyOn(Dimensions, 'get').mockReturnValue({
    width,
    height,
    scale: 2,
    fontScale: 1,
  });
  return {
    frame: { x: 0, y: 0, width, height },
    insets: { top: 20, right: 0, bottom: 20, left: 0 },
  };
}

describe('SettingsScreen section persistence across phone rotation', () => {
  beforeEach(() => {
    resetSettingsSectionRequest();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    resetSettingsSectionRequest();
  });

  it('preserves active Notifications tab when SettingsScreen unmounts and remounts on phone rotation', async () => {
    const portraitMetrics = mockViewport(390, 844);
    const portraitView = await render(
      <SafeAreaProvider initialMetrics={portraitMetrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light" initialSurface="flat">
          <SettingsScreen devDiagnosticsEnabled={false} />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    expect(screen.getByTestId('appearance-screen')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('settings-nav-notifications'));
    expect(screen.getByTestId('notifications-settings-screen')).toBeTruthy();
    expect(getLastSelectedSettingsSection()).toBe('notifications');

    // Simulate portrait -> landscape phone rotation remounting SettingsScreen.
    await portraitView.unmount();

    const landscapeMetrics = mockViewport(844, 390);
    await render(
      <SafeAreaProvider initialMetrics={landscapeMetrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light" initialSurface="flat">
          <SettingsScreen devDiagnosticsEnabled={false} />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    expect(screen.getByTestId('notifications-settings-screen')).toBeTruthy();
    expect(screen.queryByTestId('appearance-screen')).toBeNull();
  });

  it('honors an explicit initialSection prop over the persisted section and clears on sign-out reset', async () => {
    const metrics = mockViewport(390, 844);
    const first = await render(
      <SafeAreaProvider initialMetrics={metrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light" initialSurface="flat">
          <SettingsScreen devDiagnosticsEnabled={false} />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    await fireEvent.press(screen.getByTestId('settings-nav-notifications'));
    expect(getLastSelectedSettingsSection()).toBe('notifications');
    await first.unmount();

    const explicit = await render(
      <SafeAreaProvider initialMetrics={metrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light" initialSurface="flat">
          <SettingsScreen initialSection="security" devDiagnosticsEnabled={false} />
        </ThemeProvider>
      </SafeAreaProvider>,
    );
    expect(screen.getByTestId('security-screen')).toBeTruthy();
    await explicit.unmount();

    // Sign-out calls resetSettingsSectionRequest(), which clears persisted section back to Appearance.
    resetSettingsSectionRequest();
    expect(getLastSelectedSettingsSection()).toBeNull();

    await render(
      <SafeAreaProvider initialMetrics={metrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light" initialSurface="flat">
          <SettingsScreen devDiagnosticsEnabled={false} />
        </ThemeProvider>
      </SafeAreaProvider>,
    );
    expect(screen.getByTestId('appearance-screen')).toBeTruthy();
  });
});
