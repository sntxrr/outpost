import { fireEvent, render, screen } from '@testing-library/react-native';
import React, { useMemo } from 'react';
import { Dimensions, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import {
  SignedInCompatibilityBanner,
  resolveSignedInCompatibilityNotice,
} from '../screens/auth';
import type { AuthSessionState } from '../core/contracts';
import { ThemeProvider } from '../theme';
import { AppShell } from './AppShell';
import { OUTPOST_APPS, resolveShellRouteFromPathname, type ShellRouteId } from './apps';
import { ShellHeaderPicker } from './ShellHeaderPicker';
import { useShellHeaderSlot, type ShellHeaderSlotConfig } from './ShellHeaderSlot';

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

      await fireEvent.press(screen.getByTestId('shell-user-menu-button'));
      await fireEvent.press(screen.getByTestId('user-menu-settings'));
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

  it.each([
    { label: 'upright narrow phone (320x568)', width: 320, height: 568, expectedHeight: 44 },
    { label: 'upright phone (375x667)', width: 375, height: 667, expectedHeight: 44 },
    { label: 'sideways phone (568x320)', width: 568, height: 320, expectedHeight: 44 },
    { label: '600pt tablet (600x800)', width: 600, height: 800, expectedHeight: 52 },
    { label: '768pt tablet (768x1024)', width: 768, height: 1024, expectedHeight: 52 },
    { label: '1024pt tablet (1024x768)', width: 1024, height: 768, expectedHeight: 52 },
  ])(
    'uses $expectedHeight pt ShellHeader row height on $label with >=44pt touch targets',
    async ({ width, height, expectedHeight }) => {
      await renderShell(
        { width, height, insets: { top: 47, right: 0, bottom: 34, left: 0 } },
        { activeRoute: 'calendar' },
      );

      const headerRow = screen.getByTestId('shell-header-row');
      expect(StyleSheet.flatten(headerRow.props.style).height).toBe(expectedHeight);

      const userMenuBtn = screen.getByTestId('shell-user-menu-button');
      const userMenuStyle = StyleSheet.flatten(userMenuBtn.props.style);
      expect(userMenuStyle.height ?? userMenuStyle.minHeight).toBeGreaterThanOrEqual(44);
      expect(userMenuStyle.width ?? userMenuStyle.minWidth).toBeGreaterThanOrEqual(44);

      const workbenchBtn = screen.queryByTestId('shell-workbench-toggle');
      if (workbenchBtn) {
        const wbStyle = StyleSheet.flatten(workbenchBtn.props.style);
        expect(wbStyle.minHeight).toBeGreaterThanOrEqual(44);
      }
    },
  );

  it('supports screen-owned ShellHeader slots, hairline suppression, offlineIndicator preservation, and tab cleanup', async () => {
    function SlotContributingScreen({
      route,
      label,
      actionLabel,
      hasAttachedStrip,
    }: {
      route: ShellRouteId;
      label: string;
      actionLabel: string;
      hasAttachedStrip: boolean;
    }) {
      const slot = useMemo<ShellHeaderSlotConfig>(
        () => ({
          title: <Text testID={`custom-title-${route}`}>{label}</Text>,
          rightActions: (
            <Pressable
              testID={`custom-action-${route}`}
              accessibilityRole="button"
              accessibilityLabel={actionLabel}
              style={{ minHeight: 44, minWidth: 44 }}
            >
              <Text>{actionLabel}</Text>
            </Pressable>
          ),
          hasAttachedStrip,
        }),
        [route, label, actionLabel, hasAttachedStrip],
      );
      useShellHeaderSlot(route, slot);
      return <View testID={`screen-body-${route}`} />;
    }

    jest.spyOn(Dimensions, 'get').mockReturnValue({
      width: 390,
      height: 844,
      scale: 3,
      fontScale: 1,
    });

    const initialMetrics = {
      frame: { x: 0, y: 0, width: 390, height: 844 },
      insets: { top: 47, right: 0, bottom: 34, left: 0 },
    };

    const renderWithRoute = (
      activeRoute: ShellRouteId,
      options: { offlineIndicator?: React.ReactNode; mountEmail?: boolean } = {},
    ) => (
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light" initialSurface="flat">
          <AppShell
            activeRoute={activeRoute}
            onNavigate={jest.fn()}
            offlineIndicator={options.offlineIndicator}
          >
            {options.mountEmail !== false ? (
              <SlotContributingScreen
                route="email"
                label="Inbox 9"
                actionLabel="Compose"
                hasAttachedStrip
              />
            ) : null}
            <SlotContributingScreen
              route="notes"
              label="Notes Custom"
              actionLabel="New Note"
              hasAttachedStrip={false}
            />
          </AppShell>
        </ThemeProvider>
      </SafeAreaProvider>
    );

    const view = await render(renderWithRoute('email'));

    // Active Email route shows its custom title and right action, and omits header bottom hairline.
    expect(screen.getByTestId('custom-title-email')).toBeTruthy();
    expect(screen.getByTestId('custom-action-email')).toBeTruthy();
    expect(screen.queryByTestId('shell-header-title')).toBeNull();
    expect(screen.queryByTestId('custom-title-notes')).toBeNull();
    expect(
      StyleSheet.flatten(screen.getByTestId('shell-header').props.style).borderBottomWidth,
    ).toBe(0);

    // When an offlineIndicator sits below ShellHeader, keep the hairline divider and preserve the slot.
    await view.rerender(
      renderWithRoute('email', {
        offlineIndicator: <Text testID="offline-banner">Offline</Text>,
      }),
    );
    expect(screen.getByTestId('shell-offline-indicator-slot')).toBeTruthy();
    expect(screen.getByTestId('offline-banner')).toBeTruthy();
    expect(
      StyleSheet.flatten(screen.getByTestId('shell-header').props.style).borderBottomWidth,
    ).toBe(1);

    // Switching to Calendar (no registered slot) resets header to static title, no screen actions, hairline on.
    await view.rerender(renderWithRoute('calendar'));
    expect(screen.getByTestId('shell-header-title').props.children).toBe('Calendar');
    expect(screen.queryByTestId('custom-title-email')).toBeNull();
    expect(screen.queryByTestId('custom-action-email')).toBeNull();
    expect(screen.queryByTestId('custom-action-notes')).toBeNull();
    expect(
      StyleSheet.flatten(screen.getByTestId('shell-header').props.style).borderBottomWidth,
    ).toBe(1);

    // Switching to Notes shows Notes' slot with hairline preserved (hasAttachedStrip=false).
    await view.rerender(renderWithRoute('notes'));
    expect(screen.getByTestId('custom-title-notes')).toBeTruthy();
    expect(screen.getByTestId('custom-action-notes')).toBeTruthy();
    expect(
      StyleSheet.flatten(screen.getByTestId('shell-header').props.style).borderBottomWidth,
    ).toBe(1);

    // Unmounting Email cleans up its slot even when Email is active.
    await view.rerender(renderWithRoute('email', { mountEmail: false }));
    expect(screen.getByTestId('shell-header-title').props.children).toBe('Email');
    expect(screen.queryByTestId('custom-action-email')).toBeNull();
    expect(
      StyleSheet.flatten(screen.getByTestId('shell-header').props.style).borderBottomWidth,
    ).toBe(1);
  });

  it('opens ShellHeaderPicker dropdown with >=44pt targets, selects an option, and closes cleanly', async () => {
    function PickerHost() {
      const [selected, setSelected] = React.useState<'inbox' | 'archive'>('inbox');
      const slot = useMemo<ShellHeaderSlotConfig>(
        () => ({
          title: (
            <ShellHeaderPicker
              testID="demo-picker"
              menuTitle="Mailboxes"
              accessibilityPrefix="Mailbox"
              selectedId={selected}
              showTriggerCount
              triggerCountTestID="demo-picker-count"
              options={[
                { id: 'inbox', label: 'Inbox', count: 9, testID: 'demo-opt-inbox' },
                { id: 'archive', label: 'Archive', count: 2, testID: 'demo-opt-archive' },
              ]}
              onSelect={setSelected}
            />
          ),
        }),
        [selected],
      );
      useShellHeaderSlot('email', slot);
      return <Text testID="demo-selected">{selected}</Text>;
    }

    jest.spyOn(Dimensions, 'get').mockReturnValue({
      width: 375,
      height: 667,
      scale: 2,
      fontScale: 1,
    });

    await render(
      <SafeAreaProvider
        initialMetrics={{
          frame: { x: 0, y: 0, width: 375, height: 667 },
          insets: { top: 47, right: 0, bottom: 34, left: 0 },
        }}
      >
        <ThemeProvider initialPaletteId="graphite" initialMode="light" initialSurface="flat">
          <AppShell activeRoute="email" onNavigate={jest.fn()}>
            <PickerHost />
          </AppShell>
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    const trigger = screen.getByTestId('demo-picker');
    expect(trigger.props.accessibilityRole).toBe('button');
    expect(trigger.props.accessibilityState).toEqual({ expanded: false });
    expect(StyleSheet.flatten(trigger.props.style).minHeight).toBeGreaterThanOrEqual(44);
    expect(screen.getByTestId('demo-picker-count').props.children).toBe(9);
    expect(screen.queryByTestId('demo-picker-menu')).toBeNull();

    // Open menu -> options appear with >=44pt touch targets.
    await fireEvent.press(trigger);
    expect(screen.getByTestId('demo-picker-menu')).toBeTruthy();
    const archiveOption = screen.getByTestId('demo-opt-archive');
    expect(StyleSheet.flatten(archiveOption.props.style).minHeight).toBeGreaterThanOrEqual(44);
    expect(screen.getByTestId('demo-opt-inbox').props.accessibilityState).toEqual({
      selected: true,
    });

    // Select Archive -> updates trigger label/count and closes menu.
    await fireEvent.press(archiveOption);
    expect(screen.queryByTestId('demo-picker-menu')).toBeNull();
    expect(screen.getByTestId('demo-selected').props.children).toBe('archive');
    expect(screen.getByTestId('demo-picker-count').props.children).toBe(2);

    // Reopen and dismiss via backdrop.
    await fireEvent.press(screen.getByTestId('demo-picker'));
    expect(screen.getByTestId('demo-picker-menu')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('demo-picker-backdrop'));
    expect(screen.queryByTestId('demo-picker-menu')).toBeNull();
  });

  it.each(['email', 'tasks', 'notes'] as const)(
    'preserves ShellHeader bottom hairline on %s when SignedInCompatibilityBanner renders in topBanner slot and omits it when compatible or dismissed (L2)',
    async (route) => {
      function AttachedStripScreen() {
        const slot = useMemo<ShellHeaderSlotConfig>(
          () => ({
            title: <Text testID={`strip-title-${route}`}>{route}</Text>,
            hasAttachedStrip: true,
          }),
          [],
        );
        useShellHeaderSlot(route, slot);
        return <View testID={`strip-body-${route}`} />;
      }

      jest.spyOn(Dimensions, 'get').mockReturnValue({
        width: 390,
        height: 844,
        scale: 3,
        fontScale: 1,
      });

      const initialMetrics = {
        frame: { x: 0, y: 0, width: 390, height: 844 },
        insets: { top: 47, right: 0, bottom: 34, left: 0 },
      };

      const renderTree = (sessionState: AuthSessionState, dismissed = false) => {
        const showBanner =
          !dismissed && resolveSignedInCompatibilityNotice(sessionState) !== null;
        return (
          <SafeAreaProvider initialMetrics={initialMetrics}>
            <ThemeProvider initialPaletteId="graphite" initialMode="light" initialSurface="flat">
              <AppShell
                activeRoute={route}
                onNavigate={jest.fn()}
                topBanner={
                  showBanner ? <SignedInCompatibilityBanner sessionState={sessionState} /> : null
                }
              >
                <AttachedStripScreen />
              </AppShell>
            </ThemeProvider>
          </SafeAreaProvider>
        );
      };

      const compatibleState: AuthSessionState = {
        status: 'signed_in',
        instanceUrl: 'https://outpost.example.test',
        familyId: 'oaf_l2',
        userId: 'usr_1',
        isAdmin: false,
        protocolStatus: 'compatible',
        capabilities: [],
      };
      const warnAppState: AuthSessionState = {
        ...compatibleState,
        protocolStatus: 'warn_app_update_soon',
      };

      // Compatible session -> no banner rendered -> unified chrome band omits bottom hairline.
      const view = await render(renderTree(compatibleState));
      expect(screen.queryByTestId('shell-top-banner-slot')).toBeNull();
      expect(
        StyleSheet.flatten(screen.getByTestId('shell-header').props.style).borderBottomWidth,
      ).toBe(0);

      // Compatibility warning visible -> banner sits below header -> bottom hairline preserved.
      await view.rerender(renderTree(warnAppState));
      expect(screen.getByTestId('shell-top-banner-slot')).toBeTruthy();
      expect(screen.getByTestId('auth-compatibility-banner-app_update_soon')).toBeTruthy();
      expect(
        StyleSheet.flatten(screen.getByTestId('shell-header').props.style).borderBottomWidth,
      ).toBe(1);

      // Once dismissed -> banner clears and unified chrome band omits hairline again.
      await view.rerender(renderTree(warnAppState, true));
      expect(screen.queryByTestId('shell-top-banner-slot')).toBeNull();
      expect(
        StyleSheet.flatten(screen.getByTestId('shell-header').props.style).borderBottomWidth,
      ).toBe(0);
    },
  );
});
