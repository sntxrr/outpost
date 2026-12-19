import { fireEvent, render, screen } from '@testing-library/react-native';
import React from 'react';
import { Dimensions, StyleSheet, Text, View } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import IndexRedirect from '../app/index';
import { AppShell, type ShellRouteId } from '../src/navigation';
import { EmailScreen } from '../src/screens/email';
import { NotesScreen } from '../src/screens/notes';
import { TasksScreen } from '../src/screens/tasks';
import { WorkSurface } from '../src/surfaces';
import { ThemeProvider, useTheme } from '../src/theme';

jest.mock('expo-router', () => ({
  Redirect: ({ href }: { href: string }) => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { Text: RNText } = require('react-native');
    return <RNText testID="index-redirect">{href}</RNText>;
  },
}));

const initialMetrics = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 47, left: 0, right: 0, bottom: 34 },
};

function ThemeProbe() {
  const { theme } = useTheme();
  return (
    <WorkSurface>
      <Text testID="outpost-theme-summary">
        {`${theme.paletteName} · ${theme.colorMode} · ${theme.effectiveSurface}`}
      </Text>
    </WorkSurface>
  );
}

describe('App entry and shell integration', () => {
  it('redirects root index directly into the six-App Email tab', async () => {
    await render(<IndexRedirect />);
    expect(screen.getByTestId('index-redirect').props.children).toBe('/(tabs)/email');
  });

  it('renders the Outpost shell with resolved design tokens', async () => {
    await render(
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <ThemeProvider initialPaletteId="tokyo-night" initialMode="dark" initialSurface="inset">
          <AppShell activeRoute="email" onNavigate={jest.fn()}>
            <ThemeProbe />
          </AppShell>
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    expect(screen.getByTestId('outpost-app-shell')).toBeTruthy();
    expect(screen.getByTestId('outpost-theme-summary').props.children).toContain('Tokyo Night');
    expect(screen.getByTestId('outpost-theme-summary').props.children).toContain('dark');
  });

  it('isolates Email, Tasks, Notes, and Calendar ShellHeader slots cleanly when switching tabs', async () => {
    jest.spyOn(Dimensions, 'get').mockReturnValue({
      width: 390,
      height: 844,
      scale: 3,
      fontScale: 1,
    });

    function MultiTabHarness() {
      const [activeRoute, setActiveRoute] = React.useState<ShellRouteId>('email');
      // Mirror Expo Router <Tabs> keeping visited screens mounted while switching activeRoute.
      return (
        <AppShell activeRoute={activeRoute} onNavigate={setActiveRoute}>
          <View style={{ flex: 1, display: activeRoute === 'email' ? 'flex' : 'none' }}>
            <EmailScreen />
          </View>
          <View style={{ flex: 1, display: activeRoute === 'tasks' ? 'flex' : 'none' }}>
            <TasksScreen />
          </View>
          <View style={{ flex: 1, display: activeRoute === 'notes' ? 'flex' : 'none' }}>
            <NotesScreen />
          </View>
          <View style={{ flex: 1, display: activeRoute === 'calendar' ? 'flex' : 'none' }}>
            <Text testID="calendar-tab-body">Calendar</Text>
          </View>
        </AppShell>
      );
    }

    try {
      await render(
        <SafeAreaProvider initialMetrics={initialMetrics}>
          <ThemeProvider initialPaletteId="tokyo-night" initialMode="dark" initialSurface="flat">
            <MultiTabHarness />
          </ThemeProvider>
        </SafeAreaProvider>,
      );

      // Email active: 44pt header, mailbox picker in header, no redundant filter strip, hairline on.
      expect(
        StyleSheet.flatten(screen.getByTestId('shell-header-row').props.style).height,
      ).toBe(44);
      expect(screen.getByTestId('email-mailbox-picker')).toBeTruthy();
      expect(screen.queryByTestId('email-filter-bar')).toBeNull();
      expect(screen.queryByTestId('tasks-list-picker')).toBeNull();
      expect(screen.queryByTestId('notes-folder-picker')).toBeNull();
      expect(screen.queryByTestId('notes-new-button')).toBeNull();
      expect(
        StyleSheet.flatten(screen.getByTestId('shell-header').props.style).borderBottomWidth,
      ).toBe(1);

      // Switch to Tasks: views/lists picker takes over header, no redundant toolbar, hairline on.
      await fireEvent.press(screen.getByTestId('nav-tab-tasks'));
      expect(screen.getByTestId('tasks-list-picker')).toBeTruthy();
      expect(screen.queryByTestId('tasks-toolbar')).toBeNull();
      expect(screen.queryByTestId('email-mailbox-picker')).toBeNull();
      expect(screen.queryByTestId('notes-folder-picker')).toBeNull();
      expect(screen.queryByTestId('notes-new-button')).toBeNull();
      expect(
        StyleSheet.flatten(screen.getByTestId('shell-header').props.style).borderBottomWidth,
      ).toBe(1);

      // Switch to Notes: folder picker in title slot + "+ New Note" in right actions, no redundant strip, hairline on.
      await fireEvent.press(screen.getByTestId('nav-tab-notes'));
      expect(screen.getByTestId('notes-folder-picker')).toBeTruthy();
      expect(screen.queryByTestId('notes-folder-strip-bar')).toBeNull();
      expect(screen.getByTestId('notes-new-button')).toBeTruthy();
      expect(screen.queryByTestId('email-mailbox-picker')).toBeNull();
      expect(screen.queryByTestId('tasks-list-picker')).toBeNull();
      expect(
        StyleSheet.flatten(screen.getByTestId('shell-header').props.style).borderBottomWidth,
      ).toBe(1);

      // Switch to Calendar: no leaked controls, bottom hairline restored.
      await fireEvent.press(screen.getByTestId('nav-tab-calendar'));
      expect(screen.getByTestId('shell-header-title').props.children).toBe('Calendar');
      expect(screen.queryByTestId('shell-header-title-slot')).toBeNull();
      expect(screen.queryByTestId('shell-header-right-actions')).toBeNull();
      expect(
        StyleSheet.flatten(screen.getByTestId('shell-header').props.style).borderBottomWidth,
      ).toBe(1);

      // Switch to Settings via user avatar menu: no leaked controls, bottom hairline restored.
      await fireEvent.press(screen.getByTestId('shell-user-menu-button'));
      await fireEvent.press(screen.getByTestId('user-menu-settings'));
      expect(screen.getByTestId('shell-header-title').props.children).toBe('Settings');
      expect(screen.queryByTestId('shell-header-title-slot')).toBeNull();
      expect(screen.queryByTestId('shell-header-right-actions')).toBeNull();
      expect(
        StyleSheet.flatten(screen.getByTestId('shell-header').props.style).borderBottomWidth,
      ).toBe(1);
    } finally {
      jest.restoreAllMocks();
    }
  });
});
