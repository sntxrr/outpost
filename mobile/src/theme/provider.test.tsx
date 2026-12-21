import { fireEvent, render, screen } from '@testing-library/react-native';
import React from 'react';
import { Dimensions, Pressable, Text } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { useDesktopSurfaceSync } from './desktop-surface-sync';
import { ThemeProvider, useTheme } from './provider';

function ThemeSurfaceContractProbe() {
  const ctx = useTheme();
  const { desktopSurface, setDesktopSurface } = useDesktopSurfaceSync();

  return (
    <>
      <Text testID="theme-keys">
        {`${'surface' in ctx}|${'setSurface' in ctx}|${'savedSurface' in ctx.theme}|${ctx.effectiveSurface}|${ctx.theme.effectiveSurface}|${desktopSurface}`}
      </Text>
      <Pressable testID="set-desktop-inset" onPress={() => setDesktopSurface('inset')} />
      <Pressable testID="set-desktop-hybrid" onPress={() => setDesktopSurface('hybrid')} />
    </>
  );
}

describe('ThemeContext compile-time tablet Flat Architectural lock', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('never exposes raw desktop surface from useTheme() while preserving desktop surface in the dedicated Settings-sync context', async () => {
    jest.spyOn(Dimensions, 'get').mockReturnValue({
      width: 1024,
      height: 768,
      scale: 2,
      fontScale: 1,
    });

    await render(
      <SafeAreaProvider
        initialMetrics={{
          frame: { x: 0, y: 0, width: 1024, height: 768 },
          insets: { top: 20, right: 0, bottom: 20, left: 0 },
        }}
      >
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <ThemeSurfaceContractProbe />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    expect(screen.getByTestId('theme-keys').props.children).toBe(
      'false|false|false|flat|flat|flat',
    );

    await fireEvent.press(screen.getByTestId('set-desktop-inset'));
    expect(screen.getByTestId('theme-keys').props.children).toBe(
      'false|false|false|flat|flat|inset',
    );

    await fireEvent.press(screen.getByTestId('set-desktop-hybrid'));
    expect(screen.getByTestId('theme-keys').props.children).toBe(
      'false|false|false|flat|flat|hybrid',
    );
  });

  it('resolves phone effectiveSurface as phone regardless of synced desktop surface', async () => {
    jest.spyOn(Dimensions, 'get').mockReturnValue({
      width: 390,
      height: 844,
      scale: 3,
      fontScale: 1,
    });

    await render(
      <SafeAreaProvider
        initialMetrics={{
          frame: { x: 0, y: 0, width: 390, height: 844 },
          insets: { top: 47, right: 0, bottom: 34, left: 0 },
        }}
      >
        <ThemeProvider initialPaletteId="graphite" initialMode="dark">
          <ThemeSurfaceContractProbe />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    await fireEvent.press(screen.getByTestId('set-desktop-inset'));
    expect(screen.getByTestId('theme-keys').props.children).toBe(
      'false|false|false|phone|phone|inset',
    );
  });
});
