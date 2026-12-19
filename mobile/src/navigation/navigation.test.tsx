import { fireEvent, render, screen } from '@testing-library/react-native';
import React from 'react';
import { Dimensions, Platform, StyleSheet, Text } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { ThemeProvider } from '../theme';
import { AppShell } from './AppShell';
import { OUTPOST_APPS, resolveShellRouteFromPathname, type ShellRouteId } from './apps';

interface ViewportConfig {
  readonly width: number;
  readonly height: number;
  readonly insets?: { top: number; right: number; bottom: number; left: number };
}

async function renderShell(
  viewport: ViewportConfig,
  options: {
    activeRoute?: ShellRouteId;
    onNavigate?: jest.Mock;
    surface?: 'inset' | 'hybrid' | 'flat';
  } = {},
) {
  const { width, height, insets = { top: 0, right: 0, bottom: 0, left: 0 } } = viewport;
  const activeRoute = options.activeRoute ?? 'email';
  const onNavigate = options.onNavigate ?? jest.fn();

  jest.spyOn(Dimensions, 'get').mockReturnValue({
    width,
    height,
    scale: 2,
    fontScale: 1,
  });

  const initialMetrics = {
    frame: { x: 0, y: 0, width, height },
    insets,
  };

  const result = await render(
    <SafeAreaProvider initialMetrics={initialMetrics}>
      <ThemeProvider
        initialPaletteId="graphite"
        initialMode="light"
        initialSurface={options.surface ?? 'inset'}
      >
        <AppShell activeRoute={activeRoute} onNavigate={onNavigate}>
          <Text testID="active-screen-body">{`Screen:${activeRoute}`}</Text>
        </AppShell>
      </ThemeProvider>
    </SafeAreaProvider>,
  );

  return { onNavigate, result };
}

describe('Unified six-App AppShell navigator', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([
    { label: '320pt narrow phone', width: 320, height: 568 },
    { label: '375pt compact phone', width: 375, height: 667 },
  ])(
    'renders bottom tab bar with all 6 accessible Apps on upright $label',
    async ({ width, height }) => {
      const { onNavigate } = await renderShell(
        { width, height, insets: { top: 20, right: 0, bottom: 20, left: 0 } },
        { activeRoute: 'email' },
      );

      expect(screen.getByTestId('shell-bottom-tab-bar')).toBeTruthy();
      expect(screen.queryByTestId('shell-sideways-strip')).toBeNull();
      expect(screen.queryByTestId('shell-navigation-rail')).toBeNull();
      expect(screen.queryByTestId('shell-workbench-toggle')).toBeNull();

      for (const app of OUTPOST_APPS) {
        const tab = screen.getByTestId(`nav-tab-${app.id}`);
        expect(tab.props.accessibilityRole).toBe('tab');
        expect(tab.props.accessibilityLabel).toBe(app.label);
        expect(tab.props.accessibilityState).toEqual({ selected: app.id === 'email' });
        const flat = StyleSheet.flatten(tab.props.style);
        expect(flat.minHeight).toBeGreaterThanOrEqual(44);
      }

      await fireEvent.press(screen.getByTestId('nav-tab-tasks'));
      expect(onNavigate).toHaveBeenCalledWith('tasks');

      await fireEvent.press(screen.getByTestId('shell-settings-button'));
      expect(onNavigate).toHaveBeenCalledWith('settings');
    },
  );

  it('renders left icon-only strip clear of camera cut-out on 568x320 sideways phone', async () => {
    const leftCutoutInset = 44;
    const { onNavigate } = await renderShell(
      {
        width: 568,
        height: 320,
        insets: { top: 0, right: 0, bottom: 0, left: leftCutoutInset },
      },
      { activeRoute: 'notes' },
    );

    const strip = screen.getByTestId('shell-sideways-strip');
    expect(strip).toBeTruthy();
    expect(screen.queryByTestId('shell-bottom-tab-bar')).toBeNull();
    expect(screen.queryByTestId('shell-navigation-rail')).toBeNull();
    expect(screen.queryByTestId('shell-workbench-toggle')).toBeNull();

    const stripStyle = StyleSheet.flatten(strip.props.style);
    expect(stripStyle.paddingLeft).toBeGreaterThanOrEqual(leftCutoutInset);
    expect(stripStyle.width).toBeGreaterThanOrEqual(52 + leftCutoutInset);

    // Verify all 6 items are accessible and their combined minimum height fits within 320pt.
    let combinedMinHeight =
      (Number(stripStyle.paddingTop) || 0) +
      (Number(stripStyle.paddingBottom) || 0) +
      (Number(stripStyle.gap) || 0) * (OUTPOST_APPS.length - 1);

    for (const app of OUTPOST_APPS) {
      const item = screen.getByTestId(`nav-strip-${app.id}`);
      expect(item.props.accessibilityRole).toBe('tab');
      expect(item.props.accessibilityLabel).toBe(app.label);
      expect(item.props.accessibilityState).toEqual({ selected: app.id === 'notes' });
      const itemStyle = StyleSheet.flatten(item.props.style);
      expect(itemStyle.minHeight).toBeGreaterThanOrEqual(44);
      combinedMinHeight += Number(itemStyle.minHeight) || 0;
    }

    expect(combinedMinHeight).toBeLessThanOrEqual(320);

    await fireEvent.press(screen.getByTestId('nav-strip-drive'));
    expect(onNavigate).toHaveBeenCalledWith('drive');
  });

  it('renders Navigation Rail without Workbench toggle on 600pt tablet', async () => {
    await renderShell({ width: 600, height: 800 }, { activeRoute: 'calendar' });

    expect(screen.getByTestId('shell-navigation-rail')).toBeTruthy();
    expect(screen.queryByTestId('shell-bottom-tab-bar')).toBeNull();
    expect(screen.queryByTestId('shell-sideways-strip')).toBeNull();
    expect(screen.queryByTestId('shell-workbench-toggle')).toBeNull();
    expect(screen.queryByTestId('rail-workbench-toggle')).toBeNull();

    for (const app of OUTPOST_APPS) {
      const item = screen.getByTestId(`nav-rail-${app.id}`);
      expect(item.props.accessibilityRole).toBe('tab');
      expect(item.props.accessibilityLabel).toBe(app.label);
      expect(item.props.accessibilityState).toEqual({ selected: app.id === 'calendar' });
    }
  });

  it.each([
    { label: '768pt portrait tablet', width: 768, height: 1024 },
    { label: '1024pt landscape tablet', width: 1024, height: 768 },
  ])(
    'renders Navigation Rail and interactive Workbench drawer on $label',
    async ({ width, height }) => {
      await renderShell({ width, height }, { activeRoute: 'email' });

      expect(screen.getByTestId('shell-navigation-rail')).toBeTruthy();
      const toggle = screen.getByTestId('shell-workbench-toggle');
      expect(toggle.props.accessibilityState).toEqual({ expanded: false });
      expect(screen.queryByTestId('workbench-drawer')).toBeNull();

      await fireEvent.press(toggle);
      const drawer = screen.getByTestId('workbench-drawer');
      expect(drawer).toBeTruthy();
      expect(StyleSheet.flatten(drawer.props.style).position).toBe('absolute');
      expect(screen.getByTestId('workbench-micro-calendar')).toBeTruthy();
      expect(screen.getByTestId('workbench-tasks-pane')).toBeTruthy();
      expect(screen.getByTestId('shell-workbench-toggle').props.accessibilityState).toEqual({
        expanded: true,
      });

      // Switch to Scratchpad tab inside Workbench.
      await fireEvent.press(screen.getByTestId('workbench-tab-scratchpad'));
      expect(screen.getByTestId('workbench-scratchpad-input')).toBeTruthy();

      await fireEvent.press(screen.getByTestId('workbench-close-button'));
      expect(screen.queryByTestId('workbench-drawer')).toBeNull();
    },
  );

  it('shows accessible App label on long-press (iOS HUD and Android tooltip) and dismisses cleanly', async () => {
    const originalOS = Platform.OS;

    try {
      // iOS Large Content Viewer HUD on sideways strip (also clears right & bottom safe areas)
      Object.defineProperty(Platform, 'OS', { configurable: true, value: 'ios' });
      const iosRender = await renderShell(
        { width: 568, height: 320, insets: { top: 0, right: 34, bottom: 21, left: 44 } },
        { activeRoute: 'email' },
      );

      const contentSlotStyle = StyleSheet.flatten(
        screen.getByTestId('shell-content-slot').props.style,
      );
      expect(contentSlotStyle.paddingRight).toBe(34);
      expect(contentSlotStyle.paddingBottom).toBe(21);

      expect(screen.queryByTestId('nav-long-press-label')).toBeNull();
      await fireEvent(screen.getByTestId('nav-strip-contacts'), 'longPress');

      const iosOverlay = screen.getByTestId('nav-long-press-label');
      expect(iosOverlay.props.accessibilityRole).toBe('alert');
      expect(screen.getByText('Contacts')).toBeTruthy();

      // Releasing finger commits scrub target and dismisses HUD cleanly.
      await fireEvent(screen.getByTestId('nav-strip-contacts'), 'pressOut');
      expect(screen.queryByTestId('nav-long-press-label')).toBeNull();
      expect(iosRender.onNavigate).toHaveBeenCalledWith('contacts');
      await iosRender.result.unmount();

      // Android tooltip pill on upright bottom tab bar
      Object.defineProperty(Platform, 'OS', { configurable: true, value: 'android' });
      const androidRender = await renderShell(
        { width: 360, height: 780, insets: { top: 24, right: 0, bottom: 16, left: 0 } },
        { activeRoute: 'email' },
      );

      await fireEvent(screen.getByTestId('nav-tab-drive'), 'longPress');
      const androidOverlay = screen.getByTestId('nav-long-press-label');
      expect(androidOverlay.props.accessibilityRole).toBe('alert');
      expect(screen.getAllByText('Drive').length).toBeGreaterThanOrEqual(2);

      await fireEvent(screen.getByTestId('nav-tab-drive'), 'pressOut');
      expect(screen.queryByTestId('nav-long-press-label')).toBeNull();
      expect(androidRender.onNavigate).toHaveBeenCalledWith('drive');
    } finally {
      Object.defineProperty(Platform, 'OS', { configurable: true, value: originalOS });
    }
  });

  it('resolves Expo Router pathnames to canonical shell route IDs', () => {
    expect(resolveShellRouteFromPathname('/(tabs)/email')).toBe('email');
    expect(resolveShellRouteFromPathname('/tasks')).toBe('tasks');
    expect(resolveShellRouteFromPathname('/(tabs)/notes')).toBe('notes');
    expect(resolveShellRouteFromPathname('/(tabs)/settings')).toBe('settings');
    expect(resolveShellRouteFromPathname('/unknown')).toBe('email');
    expect(resolveShellRouteFromPathname(null)).toBe('email');
  });
});
