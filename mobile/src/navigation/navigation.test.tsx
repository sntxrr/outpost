import type { OutpostApiClient } from '@outpost/api-client';
import { QueryClient } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import React, { useMemo } from 'react';
import { Dimensions, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import TabsLayout from '../../app/(tabs)/_layout';
import { RootProviders, type AuthSessionProvider, type AuthSessionState } from '../core';
import {
  SignedInCompatibilityBanner,
  resolveSignedInCompatibilityNotice,
} from '../screens/auth';
import {
  invalidateQueriesForChanges,
  invalidateQueriesForOperationalEvent,
} from '../sync/invalidation';
import { ThemeProvider, getPaletteTokens, type ResolvedColorMode } from '../theme';
import type { ShellBadgeMode, ShellBadgeSnapshot } from './badge-counts';
import {
  AppShell,
  ShellTabScene,
  dispatchHardwareKeyShortcut,
  useIsShellRouteActive,
  useOptionalShell,
  useShellMinimizeBar,
  useShellPhoneBottomBar,
  useShellRouteReselect,
  useShellSearchTrigger,
  type ShellSearchTriggerContext,
} from './AppShell';
import { OUTPOST_APPS, resolveShellRouteFromPathname, type ShellRouteId } from './apps';
import { openInAppLink, popOverlayDetail, resetLinkRouter } from './link-router';
import { ShellHeaderPicker } from './ShellHeaderPicker';
import { useShellHeaderSlot, type ShellHeaderSlotConfig } from './ShellHeaderSlot';

interface MockTabsCapturedProps {
  readonly detachInactiveScreens?: boolean;
  readonly screenOptions?: unknown;
  readonly hasLayout: boolean;
  readonly hasScreenLayout: boolean;
}

const mockRouterNavigate = jest.fn();
const mockDispatchedActions: unknown[] = [];
const mockCapturedTabsProps: MockTabsCapturedProps[] = [];
let mockTabsSceneRenderer: ((routeName: string) => React.ReactNode) | null = null;

jest.mock('expo-router', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const ReactMod = require('react') as typeof import('react');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { View: RNView } = require('react-native') as typeof import('react-native');

  const FocusedContext = ReactMod.createContext<boolean>(false);

  function MockTabs(props: {
    detachInactiveScreens?: boolean;
    screenOptions?: unknown;
    tabBar?: () => React.ReactNode;
    layout?: (args: {
      state: { key: string; index: number; routes: { key: string; name: string }[] };
      navigation: { dispatch: (action: unknown) => void };
      descriptors: Record<string, unknown>;
      children: React.ReactNode;
    }) => React.ReactElement;
    screenLayout?: (args: {
      route: { key: string; name: string };
      navigation: { dispatch: (action: unknown) => void };
      options: unknown;
      theme: unknown;
      children: React.ReactNode;
    }) => React.ReactElement;
    children?: React.ReactNode;
  }) {
    const routeNames = ReactMod.Children.toArray(props.children)
      .map((child) =>
        ReactMod.isValidElement<{ name?: string }>(child) ? child.props.name : undefined,
      )
      .filter((name): name is string => typeof name === 'string');

    const [index, setIndex] = ReactMod.useState(0);
    const routeNamesKey = routeNames.join(',');
    const routes = ReactMod.useMemo(
      () =>
        routeNamesKey
          .split(',')
          .filter(Boolean)
          .map((name) => ({ key: `${name}-key`, name })),
      [routeNamesKey],
    );

    mockCapturedTabsProps.push({
      detachInactiveScreens: props.detachInactiveScreens,
      screenOptions: props.screenOptions,
      hasLayout: typeof props.layout === 'function',
      hasScreenLayout: typeof props.screenLayout === 'function',
    });

    const state = ReactMod.useMemo(
      () => ({ key: 'tabs-nav-1', index, routes }),
      [index, routes],
    );

    const dispatch = ReactMod.useCallback(
      (action: unknown) => {
        mockDispatchedActions.push(action);
        if (
          action &&
          typeof action === 'object' &&
          'type' in action &&
          (action as { type: unknown }).type === 'JUMP_TO' &&
          'payload' in action
        ) {
          const payload = (action as { payload?: { name?: string } }).payload;
          const nextIdx = routes.findIndex((r) => r.name === payload?.name);
          if (nextIdx >= 0) {
            setIndex(nextIdx);
          }
        }
      },
      [routes],
    );

    const navigation = ReactMod.useMemo(() => ({ dispatch }), [dispatch]);

    const scenes = (
      <RNView testID="mock-tabs-scenes">
        {routes.map((route, routeIndex) => {
          const isFocused = routeIndex === index;
          const rawScene = mockTabsSceneRenderer ? mockTabsSceneRenderer(route.name) : null;
          const wrappedScene = props.screenLayout
            ? props.screenLayout({
                route,
                navigation,
                options: props.screenOptions ?? {},
                theme: {},
                children: rawScene,
              })
            : rawScene;

          return (
            <FocusedContext.Provider key={route.key} value={isFocused}>
              <RNView style={{ display: isFocused ? 'flex' : 'none' }}>{wrappedScene}</RNView>
            </FocusedContext.Provider>
          );
        })}
      </RNView>
    );

    if (props.layout) {
      return props.layout({
        state,
        navigation,
        descriptors: {},
        children: scenes,
      });
    }

    return scenes;
  }

  MockTabs.Screen = function MockTabsScreen() {
    return null;
  };

  return {
    Tabs: MockTabs,
    useIsFocused: () => ReactMod.useContext(FocusedContext),
    usePathname: () => '/(tabs)/email',
    useRouter: () => ({ navigate: mockRouterNavigate }),
  };
});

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

  it('renders slim 56pt icons-only Navigation Rail with active indicator, safe-area clearance, and hold-to-scrub HUD on tablet', async () => {
    const leftSafeArea = 18;
    const { onNavigate } = await renderShell(
      { width: 768, height: 1024, insets: { top: 24, right: 0, bottom: 20, left: leftSafeArea } },
      { activeRoute: 'calendar' },
    );

    const rail = screen.getByTestId('shell-navigation-rail');
    expect(rail).toBeTruthy();
    expect(screen.queryByTestId('shell-bottom-tab-bar')).toBeNull();
    expect(screen.queryByTestId('shell-sideways-strip')).toBeNull();

    const railStyle = StyleSheet.flatten(rail.props.style);
    expect(railStyle.width).toBe(56 + leftSafeArea);

    // Icons-only: no visible App text labels inside the rail, and no Workbench/Settings footer.
    for (const app of OUTPOST_APPS) {
      const item = screen.getByTestId(`nav-rail-${app.id}`);
      expect(item.props.accessibilityRole).toBe('tab');
      expect(item.props.accessibilityLabel).toBe(app.label);
      expect(item.props.accessibilityState).toEqual({ selected: app.id === 'calendar' });
      const itemStyle = StyleSheet.flatten(item.props.style);
      expect(itemStyle.minHeight).toBeGreaterThanOrEqual(44);
      expect(within(item).queryByText(app.label)).toBeNull();
    }

    // Active accent indicator renders only on the active route.
    expect(screen.getByTestId('nav-rail-calendar-active-indicator')).toBeTruthy();
    expect(screen.queryByTestId('nav-rail-email-active-indicator')).toBeNull();
    expect(screen.queryByTestId('rail-workbench-toggle')).toBeNull();
    expect(screen.queryByTestId('rail-settings-button')).toBeNull();

    // Long-press useNavScrub floating label HUD works on the icons-only rail.
    const originalOS = Platform.OS;
    try {
      Object.defineProperty(Platform, 'OS', { configurable: true, value: 'android' });
      expect(screen.queryByTestId('nav-long-press-label')).toBeNull();
      await fireEvent(screen.getByTestId('nav-rail-notes'), 'longPress');
      const hud = screen.getByTestId('nav-long-press-label');
      expect(hud.props.accessibilityRole).toBe('alert');
      expect(screen.getByText('Notes')).toBeTruthy();
      const backdropStyle = StyleSheet.flatten(
        screen.getByTestId('nav-long-press-backdrop').props.style,
      );
      expect(backdropStyle.paddingLeft).toBe(56 + leftSafeArea + 16);
      await fireEvent(screen.getByTestId('nav-rail-notes'), 'pressOut');
      expect(screen.queryByTestId('nav-long-press-label')).toBeNull();
      expect(onNavigate).toHaveBeenCalledWith('notes');
    } finally {
      Object.defineProperty(Platform, 'OS', { configurable: true, value: originalOS });
    }
  });

  it('renders Navigation Rail with Outpost mark + 6 Apps only (no Workbench or Settings footer) on 600pt tablet', async () => {
    const { onNavigate } = await renderShell({ width: 600, height: 800 }, { activeRoute: 'calendar' });

    expect(screen.getByTestId('shell-navigation-rail')).toBeTruthy();
    expect(screen.getByTestId('rail-outpost-mark')).toBeTruthy();
    expect(screen.queryByTestId('shell-bottom-tab-bar')).toBeNull();
    expect(screen.queryByTestId('shell-sideways-strip')).toBeNull();
    expect(screen.queryByTestId('shell-workbench-toggle')).toBeNull();
    expect(screen.queryByTestId('rail-workbench-toggle')).toBeNull();
    expect(screen.queryByTestId('rail-settings-button')).toBeNull();

    for (const app of OUTPOST_APPS) {
      const item = screen.getByTestId(`nav-rail-${app.id}`);
      expect(item.props.accessibilityRole).toBe('tab');
      expect(item.props.accessibilityLabel).toBe(app.label);
      expect(item.props.accessibilityState).toEqual({ selected: app.id === 'calendar' });
    }

    // Settings remains reachable via the top-right ShellUserMenu.
    await fireEvent.press(screen.getByTestId('shell-user-menu-button'));
    await fireEvent.press(screen.getByTestId('user-menu-settings'));
    expect(onNavigate).toHaveBeenCalledWith('settings');
  });

  it.each([
    { label: '768pt portrait tablet', width: 768, height: 1024 },
    { label: '1024pt landscape tablet', width: 1024, height: 768 },
  ])(
    'renders Navigation Rail (6 Apps only) and interactive header Workbench drawer + User Menu Settings on $label',
    async ({ width, height }) => {
      const { onNavigate } = await renderShell({ width, height }, { activeRoute: 'email' });

      expect(screen.getByTestId('shell-navigation-rail')).toBeTruthy();
      expect(screen.getByTestId('rail-outpost-mark')).toBeTruthy();
      expect(screen.queryByTestId('rail-workbench-toggle')).toBeNull();
      expect(screen.queryByTestId('rail-settings-button')).toBeNull();

      const toggle = screen.getByTestId('shell-workbench-toggle');
      expect(toggle.props.accessibilityState).toEqual({ expanded: false });
      expect(screen.queryByTestId('workbench-drawer')).toBeNull();

      await fireEvent.press(toggle);
      const drawer = screen.getByTestId('workbench-drawer');
      expect(drawer).toBeTruthy();
      expect(StyleSheet.flatten(drawer.props.style).position).toBe('absolute');
      expect(screen.getByTestId('workbench-micro-calendar')).toBeTruthy();
      expect(screen.getByTestId('workbench-tasks-pane')).toBeTruthy();
      // Tasks | Scratchpad tabs, Tasks first; Pin-to-Dock only from 1024pt.
      expect(screen.getByTestId('workbench-tab-tasks').props.accessibilityState).toEqual(
        expect.objectContaining({ selected: true }),
      );
      expect(screen.getByTestId('workbench-tab-scratchpad')).toBeTruthy();
      if (width >= 1024) {
        expect(screen.getByTestId('workbench-pin-button')).toBeTruthy();
      } else {
        expect(screen.queryByTestId('workbench-pin-button')).toBeNull();
      }
      expect(screen.getByTestId('shell-workbench-toggle').props.accessibilityState).toEqual({
        expanded: true,
      });

      await fireEvent.press(screen.getByTestId('workbench-close-button'));
      expect(screen.queryByTestId('workbench-drawer')).toBeNull();

      // Settings remains reachable via ShellUserMenu.
      await fireEvent.press(screen.getByTestId('shell-user-menu-button'));
      await fireEvent.press(screen.getByTestId('user-menu-settings'));
      expect(onNavigate).toHaveBeenCalledWith('settings');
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
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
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
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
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
    await fireEvent.press(screen.getByTestId('demo-picker-sheet-backdrop'));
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
            <ThemeProvider initialPaletteId="graphite" initialMode="light">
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

  it('causes zero re-renders of inactive memoized tab scenes across Email -> Contacts -> Tasks and fires tab-reselect only for the active tab', async () => {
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

    const renderCounts: Record<'email' | 'contacts' | 'tasks' | 'settings', number> = {
      email: 0,
      contacts: 0,
      tasks: 0,
      settings: 0,
    };
    const reselectCounts: Record<'email' | 'contacts' | 'tasks', number> = {
      email: 0,
      contacts: 0,
      tasks: 0,
    };

    const TrackedTabScreen = React.memo(function TrackedTabScreen({
      route,
    }: {
      readonly route: 'email' | 'contacts' | 'tasks';
    }) {
      renderCounts[route] += 1;
      const shell = useOptionalShell();
      useShellRouteReselect(route, () => {
        reselectCounts[route] += 1;
      });
      return (
        <Text testID={`tracked-scene-${route}`}>
          {`${route}:${shell?.canShowWorkbench ? 'wb' : 'phone'}`}
        </Text>
      );
    });

    const TrackedSettingsScreen = React.memo(function TrackedSettingsScreen() {
      renderCounts.settings += 1;
      const isSettingsActive = useIsShellRouteActive('settings', false);
      return <Text testID="tracked-scene-settings">{isSettingsActive ? 'active' : 'inactive'}</Text>;
    });

    function MultiTabPerfHarness() {
      const [activeRoute, setActiveRoute] = React.useState<ShellRouteId>('email');
      return (
        <AppShell activeRoute={activeRoute} onNavigate={setActiveRoute}>
          <View style={{ flex: 1, display: activeRoute === 'email' ? 'flex' : 'none' }}>
            <ShellTabScene isActive={activeRoute === 'email'}>
              <TrackedTabScreen route="email" />
            </ShellTabScene>
          </View>
          <View style={{ flex: 1, display: activeRoute === 'contacts' ? 'flex' : 'none' }}>
            <ShellTabScene isActive={activeRoute === 'contacts'}>
              <TrackedTabScreen route="contacts" />
            </ShellTabScene>
          </View>
          <View style={{ flex: 1, display: activeRoute === 'tasks' ? 'flex' : 'none' }}>
            <ShellTabScene isActive={activeRoute === 'tasks'}>
              <TrackedTabScreen route="tasks" />
            </ShellTabScene>
          </View>
          <View style={{ flex: 1, display: activeRoute === 'settings' ? 'flex' : 'none' }}>
            <ShellTabScene isActive={activeRoute === 'settings'}>
              <TrackedSettingsScreen />
            </ShellTabScene>
          </View>
        </AppShell>
      );
    }

    await render(
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <MultiTabPerfHarness />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    expect(renderCounts).toEqual({ email: 1, contacts: 1, tasks: 1, settings: 1 });
    expect(reselectCounts).toEqual({ email: 0, contacts: 0, tasks: 0 });

    // Re-tap active Email tab: fires only Email's reselect callback with zero re-renders anywhere.
    await fireEvent.press(screen.getByTestId('nav-tab-email'));
    expect(reselectCounts).toEqual({ email: 1, contacts: 0, tasks: 0 });
    expect(renderCounts).toEqual({ email: 1, contacts: 1, tasks: 1, settings: 1 });

    // Switch Email -> Contacts: zero re-renders of inactive Email, Tasks, or Settings scenes.
    await fireEvent.press(screen.getByTestId('nav-tab-contacts'));
    expect(screen.getByTestId('shell-header-title').props.children).toBe('Contacts');
    expect(renderCounts.email).toBe(1);
    expect(renderCounts.tasks).toBe(1);
    expect(renderCounts.settings).toBe(1);
    expect(reselectCounts).toEqual({ email: 1, contacts: 0, tasks: 0 });

    // Re-tap active Contacts tab: fires only Contacts' reselect callback.
    await fireEvent.press(screen.getByTestId('nav-tab-contacts'));
    expect(reselectCounts).toEqual({ email: 1, contacts: 1, tasks: 0 });
    expect(renderCounts.email).toBe(1);
    expect(renderCounts.tasks).toBe(1);
    expect(renderCounts.settings).toBe(1);

    // Switch Contacts -> Tasks: zero re-renders of inactive Email, Contacts, or Settings scenes.
    const contactsRendersBeforeTasks = renderCounts.contacts;
    await fireEvent.press(screen.getByTestId('nav-tab-tasks'));
    expect(screen.getByTestId('shell-header-title').props.children).toBe('Tasks');
    expect(renderCounts.email).toBe(1);
    expect(renderCounts.contacts).toBe(contactsRendersBeforeTasks);
    expect(renderCounts.settings).toBe(1);
    expect(reselectCounts).toEqual({ email: 1, contacts: 1, tasks: 0 });

    // Re-tap active Tasks tab: fires only Tasks' reselect callback.
    await fireEvent.press(screen.getByTestId('nav-tab-tasks'));
    expect(reselectCounts).toEqual({ email: 1, contacts: 1, tasks: 1 });
    expect(renderCounts.email).toBe(1);
    expect(renderCounts.contacts).toBe(contactsRendersBeforeTasks);
    expect(renderCounts.settings).toBe(1);

    // Switching to Settings updates only Settings' useIsShellRouteActive subscriber, leaving Email/Contacts/Tasks untouched.
    const tasksRendersBeforeSettings = renderCounts.tasks;
    await fireEvent.press(screen.getByTestId('shell-user-menu-button'));
    await fireEvent.press(screen.getByTestId('user-menu-settings'));
    expect(screen.getByTestId('tracked-scene-settings').props.children).toBe('active');
    expect(renderCounts.settings).toBe(2);
    expect(renderCounts.email).toBe(1);
    expect(renderCounts.contacts).toBe(contactsRendersBeforeTasks);
    expect(renderCounts.tasks).toBe(tasksRendersBeforeSettings);
  });

  it('ShellTabScene freezes unmemoized inactive children across parent re-renders and catches up on activation', async () => {
    let emailRenders = 0;
    let contactsRenders = 0;

    function PlainEmailChild({ generation }: { readonly generation: number }) {
      emailRenders += 1;
      return <Text testID="plain-email">{`email:${generation}`}</Text>;
    }

    function PlainContactsChild({ generation }: { readonly generation: number }) {
      contactsRenders += 1;
      return <Text testID="plain-contacts">{`contacts:${generation}`}</Text>;
    }

    const renderScenes = (activeRoute: 'email' | 'contacts', generation: number) => (
      <View>
        <ShellTabScene isActive={activeRoute === 'email'}>
          <PlainEmailChild generation={generation} />
        </ShellTabScene>
        <ShellTabScene isActive={activeRoute === 'contacts'}>
          <PlainContactsChild generation={generation} />
        </ShellTabScene>
      </View>
    );

    const view = await render(renderScenes('email', 1));
    expect(emailRenders).toBe(1);
    expect(contactsRenders).toBe(1);

    // Parent re-renders while switching to contacts (fresh JSX children passed to both scenes):
    // Email becomes inactive and must NOT re-render; Contacts becomes active and updates.
    await view.rerender(renderScenes('contacts', 2));
    expect(emailRenders).toBe(1);
    expect(contactsRenders).toBe(2);
    expect(screen.getByTestId('plain-contacts').props.children).toBe('contacts:2');

    // Another parent update while Email stays inactive -> Email still frozen at 1 render.
    await view.rerender(renderScenes('contacts', 3));
    expect(emailRenders).toBe(1);
    expect(contactsRenders).toBe(3);

    // Switching back to Email lets Email catch up to generation 3 while Contacts freezes at 3.
    await view.rerender(renderScenes('email', 3));
    expect(emailRenders).toBe(2);
    expect(contactsRenders).toBe(3);
    expect(screen.getByTestId('plain-email').props.children).toBe('email:3');
  });
});

describe('TabsLayout Android performance & direct tab switching', () => {
  const originalOS = Platform.OS;

  beforeEach(() => {
    mockRouterNavigate.mockClear();
    mockDispatchedActions.length = 0;
    mockCapturedTabsProps.length = 0;
    mockTabsSceneRenderer = null;
  });

  afterEach(() => {
    Object.defineProperty(Platform, 'OS', { configurable: true, value: originalOS });
    jest.restoreAllMocks();
  });

  it('sets detachInactiveScreens={false} on Android only and preserves default attachment on iOS', async () => {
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

    Object.defineProperty(Platform, 'OS', { configurable: true, value: 'android' });
    const androidView = await render(
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <TabsLayout />
        </ThemeProvider>
      </SafeAreaProvider>,
    );
    expect(mockCapturedTabsProps.at(-1)?.detachInactiveScreens).toBe(false);
    await androidView.unmount();

    mockCapturedTabsProps.length = 0;
    Object.defineProperty(Platform, 'OS', { configurable: true, value: 'ios' });
    await render(
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <TabsLayout />
        </ThemeProvider>
      </SafeAreaProvider>,
    );
    expect(mockCapturedTabsProps.at(-1)?.detachInactiveScreens).not.toBe(false);
  });

  it('stabilizes screenOptions, dispatches direct JUMP_TO tab switches without router.navigate, and freezes inactive scenes across Email -> Contacts -> Tasks', async () => {
    Object.defineProperty(Platform, 'OS', { configurable: true, value: 'android' });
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

    const sceneRenders: Record<'email' | 'contacts' | 'tasks', number> = {
      email: 0,
      contacts: 0,
      tasks: 0,
    };
    const sceneReselects: Record<'email' | 'contacts' | 'tasks', number> = {
      email: 0,
      contacts: 0,
      tasks: 0,
    };

    function TabSceneProbe({ route }: { readonly route: 'email' | 'contacts' | 'tasks' }) {
      sceneRenders[route] += 1;
      useShellRouteReselect(route, () => {
        sceneReselects[route] += 1;
      });
      return <Text testID={`tabs-probe-${route}`}>{route}</Text>;
    }

    mockTabsSceneRenderer = (routeName) => {
      if (routeName === 'email' || routeName === 'contacts' || routeName === 'tasks') {
        return <TabSceneProbe route={routeName} />;
      }
      return null;
    };

    const renderTree = () => (
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <TabsLayout />
        </ThemeProvider>
      </SafeAreaProvider>
    );

    const view = await render(renderTree());
    const initialScreenOptions = mockCapturedTabsProps[0]?.screenOptions;
    expect(initialScreenOptions).toBeDefined();

    // Parent re-render with unchanged theme preserves screenOptions object reference.
    await view.rerender(renderTree());
    expect(mockCapturedTabsProps.at(-1)?.screenOptions).toBe(initialScreenOptions);

    const initialEmailRenders = sceneRenders.email;
    const initialTasksRenders = sceneRenders.tasks;

    // Bottom bar tap: Email -> Contacts uses direct JUMP_TO, never router.navigate.
    await fireEvent.press(screen.getByTestId('nav-tab-contacts'));
    expect(mockRouterNavigate).not.toHaveBeenCalled();
    expect(mockDispatchedActions).toEqual([
      { type: 'JUMP_TO', payload: { name: 'contacts' }, target: 'tabs-nav-1' },
    ]);
    expect(screen.getByTestId('shell-header-title').props.children).toBe('Contacts');
    expect(sceneRenders.email).toBe(initialEmailRenders);
    expect(sceneRenders.tasks).toBe(initialTasksRenders);

    // Re-tap active Contacts tab: fires Contacts reselect only, no redundant dispatch.
    await fireEvent.press(screen.getByTestId('nav-tab-contacts'));
    expect(mockDispatchedActions).toHaveLength(1);
    expect(sceneReselects).toEqual({ email: 0, contacts: 1, tasks: 0 });
    expect(sceneRenders.email).toBe(initialEmailRenders);
    expect(sceneRenders.tasks).toBe(initialTasksRenders);

    // Switch Contacts -> Tasks: inactive Email and Contacts do not re-render.
    const contactsRendersBeforeTasks = sceneRenders.contacts;
    await fireEvent.press(screen.getByTestId('nav-tab-tasks'));
    expect(mockRouterNavigate).not.toHaveBeenCalled();
    expect(mockDispatchedActions).toEqual([
      { type: 'JUMP_TO', payload: { name: 'contacts' }, target: 'tabs-nav-1' },
      { type: 'JUMP_TO', payload: { name: 'tasks' }, target: 'tabs-nav-1' },
    ]);
    expect(screen.getByTestId('shell-header-title').props.children).toBe('Tasks');
    expect(sceneRenders.email).toBe(initialEmailRenders);
    expect(sceneRenders.contacts).toBe(contactsRendersBeforeTasks);
  });

  it.each([
    { label: 'tablet Navigation Rail', width: 768, height: 1024, targetTestID: 'nav-rail-notes', route: 'notes' },
    { label: 'sideways icon strip', width: 568, height: 320, targetTestID: 'nav-strip-drive', route: 'drive' },
  ])(
    'switches tabs via direct JUMP_TO dispatch without router.navigate on $label taps',
    async ({ width, height, targetTestID, route }) => {
      Object.defineProperty(Platform, 'OS', { configurable: true, value: 'android' });
      jest.spyOn(Dimensions, 'get').mockReturnValue({
        width,
        height,
        scale: 2,
        fontScale: 1,
      });

      await render(
        <SafeAreaProvider
          initialMetrics={{
            frame: { x: 0, y: 0, width, height },
            insets: { top: 0, right: 0, bottom: 0, left: 0 },
          }}
        >
          <ThemeProvider initialPaletteId="graphite" initialMode="light">
            <TabsLayout />
          </ThemeProvider>
        </SafeAreaProvider>,
      );

      await fireEvent.press(screen.getByTestId(targetTestID));
      expect(mockRouterNavigate).not.toHaveBeenCalled();
      expect(mockDispatchedActions).toEqual([
        { type: 'JUMP_TO', payload: { name: route }, target: 'tabs-nav-1' },
      ]);
    },
  );
});

describe('Wave 1 AppShell & ShellHeader extension slots (#1085)', () => {
  afterEach(async () => {
    await cleanup();
    resetLinkRouter();
    jest.restoreAllMocks();
  });

  it('supports phone bottom-bar replacement slot on active phone route and restores BottomTabBar cleanly', async () => {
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

    function EmailReaderOverride({ reading }: { readonly reading: boolean }) {
      const thumbBar = useMemo(
        () =>
          reading ? (
            <View testID="email-reader-5-slot-bar">
              <Text>Reply Archive Trash</Text>
            </View>
          ) : null,
        [reading],
      );
      useShellPhoneBottomBar('email', thumbBar);
      return <View testID="email-body" />;
    }

    const renderTree = (activeRoute: ShellRouteId, reading: boolean) => (
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <AppShell activeRoute={activeRoute} onNavigate={jest.fn()}>
            <EmailReaderOverride reading={reading} />
          </AppShell>
        </ThemeProvider>
      </SafeAreaProvider>
    );

    const view = await render(renderTree('email', false));
    expect(screen.getByTestId('shell-bottom-tab-bar')).toBeTruthy();
    expect(screen.queryByTestId('shell-bottom-bar-override-slot')).toBeNull();

    // Entering Email reader on phone replaces the 6-App bottom tab bar.
    await view.rerender(renderTree('email', true));
    expect(screen.queryByTestId('shell-bottom-tab-bar')).toBeNull();
    expect(screen.getByTestId('shell-bottom-bar-override-slot')).toBeTruthy();
    expect(screen.getByTestId('email-reader-5-slot-bar')).toBeTruthy();

    // Another tab (Contacts) still gets the standard BottomTabBar.
    await view.rerender(renderTree('contacts', true));
    expect(screen.getByTestId('shell-bottom-tab-bar')).toBeTruthy();
    expect(screen.queryByTestId('email-reader-5-slot-bar')).toBeNull();

    // Returning to Email list restores BottomTabBar.
    await view.rerender(renderTree('email', false));
    expect(screen.getByTestId('shell-bottom-tab-bar')).toBeTruthy();
    expect(screen.queryByTestId('shell-bottom-bar-override-slot')).toBeNull();
  });

  it('tells a narrow App on a rail tablet that no phone bottom bar is drawn, so it keeps its own action bar', async () => {
    // iPad Split View, or an App beside a docked Workbench: under 768pt but still a rail tablet.
    jest.spyOn(Dimensions, 'get').mockReturnValue({ width: 700, height: 1000, scale: 2, fontScale: 1 });
    const initialMetrics = {
      frame: { x: 0, y: 0, width: 700, height: 1000 },
      insets: { top: 20, right: 0, bottom: 20, left: 0 },
    };
    function ReaderProbe() {
      const bar = useMemo(() => <View testID="email-reader-5-slot-bar" />, []);
      const shellDrawsBar = useShellPhoneBottomBar('email', bar);
      return <Text testID="shell-draws-bar">{String(shellDrawsBar)}</Text>;
    }

    await render(
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <AppShell activeRoute="email" onNavigate={jest.fn()}>
            <ReaderProbe />
          </AppShell>
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    expect(screen.getByTestId('shell-navigation-rail')).toBeTruthy();
    expect(screen.getByTestId('shell-draws-bar').props.children).toBe('false');
    expect(screen.queryByTestId('email-reader-5-slot-bar')).toBeNull();
  });

  it('renders persistent composer Minimize bar directly above BottomTabBar and keeps it visible across tab switches', async () => {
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

    function MinimizedDraftHost({ minimized }: { readonly minimized: boolean }) {
      const bar = useMemo(
        () =>
          minimized ? (
            <View testID="composer-minimize-bar">
              <Text>Draft: Q4 Update</Text>
            </View>
          ) : null,
        [minimized],
      );
      useShellMinimizeBar(bar);
      return null;
    }

    function SwitchableShell({ minimized }: { readonly minimized: boolean }) {
      const [activeRoute, setActiveRoute] = React.useState<ShellRouteId>('email');
      return (
        <AppShell activeRoute={activeRoute} onNavigate={setActiveRoute}>
          <MinimizedDraftHost minimized={minimized} />
          <Text testID="route-indicator">{activeRoute}</Text>
        </AppShell>
      );
    }

    const view = await render(
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <SwitchableShell minimized />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    const verticalShell = screen.getByTestId('shell-vertical-container');
    const childTestIds = (verticalShell.children as { props?: { testID?: string } }[])
      .map((child) => child?.props?.testID)
      .filter((id): id is string => typeof id === 'string');

    // Minimize bar sits directly above BottomTabBar in verticalShell.
    const minimizeIdx = childTestIds.indexOf('shell-minimize-bar-slot');
    const tabBarIdx = childTestIds.indexOf('shell-bottom-tab-bar');
    expect(minimizeIdx).toBeGreaterThanOrEqual(0);
    expect(tabBarIdx).toBe(minimizeIdx + 1);
    expect(screen.getByTestId('composer-minimize-bar')).toBeTruthy();

    // Switching from Email to Contacts keeps the minimized draft bar visible.
    await fireEvent.press(screen.getByTestId('nav-tab-contacts'));
    expect(screen.getByTestId('route-indicator').props.children).toBe('contacts');
    expect(screen.getByTestId('composer-minimize-bar')).toBeTruthy();

    // Clearing the minimized draft removes the bar cleanly.
    await view.rerender(
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <SwitchableShell minimized={false} />
        </ThemeProvider>
      </SafeAreaProvider>,
    );
    expect(screen.queryByTestId('shell-minimize-bar-slot')).toBeNull();
  });

  it('exposes ShellHeader search icon trigger (>=44pt) and tablet-only Cmd+K / Ctrl+K shortcut hook', async () => {
    const searchCalls: ShellSearchTriggerContext[] = [];

    function SearchRegistrar() {
      useShellSearchTrigger((ctx) => {
        searchCalls.push(ctx);
      });
      return null;
    }

    // 1. Phone: header search button fires with activeRoute; Cmd+K does NOT fire on phones.
    jest.spyOn(Dimensions, 'get').mockReturnValue({
      width: 390,
      height: 844,
      scale: 3,
      fontScale: 1,
    });
    const phoneView = await render(
      <SafeAreaProvider
        initialMetrics={{
          frame: { x: 0, y: 0, width: 390, height: 844 },
          insets: { top: 47, right: 0, bottom: 34, left: 0 },
        }}
      >
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <AppShell activeRoute="email" onNavigate={jest.fn()}>
            <SearchRegistrar />
          </AppShell>
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    const phoneSearchBtn = screen.getByTestId('shell-header-search-button');
    expect(phoneSearchBtn.props.accessibilityRole).toBe('button');
    expect(phoneSearchBtn.props.accessibilityLabel).toBe('Search');
    const phoneBtnStyle = StyleSheet.flatten(phoneSearchBtn.props.style);
    expect(phoneBtnStyle.minHeight).toBeGreaterThanOrEqual(44);
    expect(phoneBtnStyle.minWidth).toBeGreaterThanOrEqual(44);

    await fireEvent.press(phoneSearchBtn);
    expect(searchCalls).toEqual([{ activeRoute: 'email', source: 'header-button' }]);

    let phoneShortcutHandled = false;
    await act(async () => {
      phoneShortcutHandled = dispatchHardwareKeyShortcut({ key: 'k', metaKey: true });
    });
    expect(phoneShortcutHandled).toBe(false);
    expect(searchCalls).toHaveLength(1);
    await phoneView.unmount();

    // 2. Tablet: both header search button and Cmd+K / Ctrl+K fire with activeRoute.
    jest.restoreAllMocks();
    searchCalls.length = 0;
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
          insets: { top: 24, right: 0, bottom: 0, left: 0 },
        }}
      >
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <AppShell activeRoute="contacts" onNavigate={jest.fn()}>
            <SearchRegistrar />
          </AppShell>
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    const preventDefault = jest.fn();
    let tabletShortcutHandled = false;
    await act(async () => {
      tabletShortcutHandled = dispatchHardwareKeyShortcut({
        key: 'k',
        metaKey: true,
        preventDefault,
      });
    });
    expect(tabletShortcutHandled).toBe(true);
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(searchCalls).toEqual([{ activeRoute: 'contacts', source: 'keyboard-shortcut' }]);

    // Ctrl+K on Android tablets also works.
    await act(async () => {
      dispatchHardwareKeyShortcut({ key: 'K', ctrlKey: true });
    });
    expect(searchCalls).toEqual([
      { activeRoute: 'contacts', source: 'keyboard-shortcut' },
      { activeRoute: 'contacts', source: 'keyboard-shortcut' },
    ]);
  });

  it('preserves #1082 inactive-tab render-count guarantees while shell slots update and overlays open/close', async () => {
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

    const renderCounts = { email: 0, contacts: 0, tasks: 0 };

    const TrackedScene = React.memo(function TrackedScene({
      route,
    }: {
      readonly route: 'email' | 'contacts' | 'tasks';
    }) {
      renderCounts[route] += 1;
      useShellSearchTrigger(() => undefined);
      return <Text testID={`slot-perf-scene-${route}`}>{route}</Text>;
    });

    function SlotPerfHarness() {
      const [activeRoute, setActiveRoute] = React.useState<ShellRouteId>('email');
      const [showMinimize, setShowMinimize] = React.useState(false);
      const [showBottomOverride, setShowBottomOverride] = React.useState(false);

      const minimizeBar = useMemo(
        () => (showMinimize ? <Text testID="perf-min-bar">Minimized</Text> : null),
        [showMinimize],
      );
      const bottomOverride = useMemo(
        () => (showBottomOverride ? <Text testID="perf-bottom-bar">Reader Bar</Text> : null),
        [showBottomOverride],
      );

      return (
        <View style={{ flex: 1 }}>
          <Pressable
            testID="toggle-perf-minimize"
            onPress={() => setShowMinimize((p) => !p)}
          />
          <Pressable
            testID="toggle-perf-override"
            onPress={() => setShowBottomOverride((p) => !p)}
          />
          <AppShell activeRoute={activeRoute} onNavigate={setActiveRoute}>
            <SlotMutator minimizeBar={minimizeBar} bottomOverride={bottomOverride} />
            <View style={{ flex: 1, display: activeRoute === 'email' ? 'flex' : 'none' }}>
              <ShellTabScene isActive={activeRoute === 'email'}>
                <TrackedScene route="email" />
              </ShellTabScene>
            </View>
            <View style={{ flex: 1, display: activeRoute === 'contacts' ? 'flex' : 'none' }}>
              <ShellTabScene isActive={activeRoute === 'contacts'}>
                <TrackedScene route="contacts" />
              </ShellTabScene>
            </View>
            <View style={{ flex: 1, display: activeRoute === 'tasks' ? 'flex' : 'none' }}>
              <ShellTabScene isActive={activeRoute === 'tasks'}>
                <TrackedScene route="tasks" />
              </ShellTabScene>
            </View>
          </AppShell>
        </View>
      );
    }

    function SlotMutator({
      minimizeBar,
      bottomOverride,
    }: {
      readonly minimizeBar: React.ReactNode;
      readonly bottomOverride: React.ReactNode;
    }) {
      useShellMinimizeBar(minimizeBar);
      useShellPhoneBottomBar('email', bottomOverride);
      return null;
    }

    await render(
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <SlotPerfHarness />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    expect(renderCounts).toEqual({ email: 1, contacts: 1, tasks: 1 });

    // Toggling minimize bar & phone bottom-bar override must NOT re-render inactive Contacts or Tasks.
    await fireEvent.press(screen.getByTestId('toggle-perf-minimize'));
    expect(screen.getByTestId('perf-min-bar')).toBeTruthy();
    expect(renderCounts.contacts).toBe(1);
    expect(renderCounts.tasks).toBe(1);

    await fireEvent.press(screen.getByTestId('toggle-perf-override'));
    expect(screen.getByTestId('perf-bottom-bar')).toBeTruthy();
    expect(renderCounts.contacts).toBe(1);
    expect(renderCounts.tasks).toBe(1);

    // Clear override so BottomTabBar is visible again and switch Email -> Contacts -> Tasks.
    await fireEvent.press(screen.getByTestId('toggle-perf-override'));
    const emailRendersBeforeSwitch = renderCounts.email;

    await fireEvent.press(screen.getByTestId('nav-tab-contacts'));
    expect(renderCounts.email).toBe(emailRendersBeforeSwitch);
    expect(renderCounts.tasks).toBe(1);

    const contactsRendersBeforeTasks = renderCounts.contacts;
    await fireEvent.press(screen.getByTestId('nav-tab-tasks'));
    expect(renderCounts.email).toBe(emailRendersBeforeSwitch);
    expect(renderCounts.contacts).toBe(contactsRendersBeforeTasks);

    // Opening and closing an overlay link via AppShell's OverlayDetailHost causes zero tab re-renders.
    const tasksRendersBeforeOverlay = renderCounts.tasks;
    await act(async () => {
      openInAppLink('/contacts/cnt_55', { label: 'Overlay Person' });
    });
    expect(screen.getByTestId('overlay-detail-host')).toBeTruthy();
    await act(async () => {
      popOverlayDetail();
    });
    expect(screen.queryByTestId('overlay-detail-host')).toBeNull();
    expect(renderCounts).toEqual({
      email: emailRendersBeforeSwitch,
      contacts: contactsRendersBeforeTasks,
      tasks: tasksRendersBeforeOverlay,
    });
  });
});

describe('Live shell badges across BottomTabBar, NavigationRail, SidewaysIconStrip & Workbench (#1129)', () => {
  afterEach(async () => {
    await cleanup();
    resetLinkRouter();
    jest.restoreAllMocks();
  });

  const badgeModeMatrix: readonly {
    readonly colorMode: ResolvedColorMode;
    readonly badgeMode: ShellBadgeMode;
  }[] = [
    { colorMode: 'light', badgeMode: 'dot' },
    { colorMode: 'dark', badgeMode: 'dot' },
    { colorMode: 'light', badgeMode: 'count' },
    { colorMode: 'dark', badgeMode: 'count' },
    { colorMode: 'light', badgeMode: 'off' },
    { colorMode: 'dark', badgeMode: 'off' },
  ];

  async function renderBadgedShell(
    viewport: ViewportConfig,
    colorMode: ResolvedColorMode,
    badges: ShellBadgeSnapshot,
    activeRoute: ShellRouteId = 'email',
  ) {
    const { width, height, insets = { top: 0, right: 0, bottom: 0, left: 0 } } = viewport;
    jest.spyOn(Dimensions, 'get').mockReturnValue({
      width,
      height,
      scale: 2,
      fontScale: 1,
    });
    return render(
      <SafeAreaProvider
        initialMetrics={{
          frame: { x: 0, y: 0, width, height },
          insets,
        }}
      >
        <ThemeProvider initialPaletteId="graphite" initialMode={colorMode}>
          <AppShell activeRoute={activeRoute} onNavigate={jest.fn()} badges={badges}>
            <Text testID="badged-shell-body">Body</Text>
          </AppShell>
        </ThemeProvider>
      </SafeAreaProvider>,
    );
  }

  it.each(badgeModeMatrix)(
    'renders BottomTabBar Mail & Tasks badges in $colorMode mode with badge_mode=$badgeMode (including 99+ cap)',
    async ({ colorMode, badgeMode }) => {
      const expectedColors = getPaletteTokens('graphite', colorMode).colors;
      const otherColors = getPaletteTokens(
        'graphite',
        colorMode === 'light' ? 'dark' : 'light',
      ).colors;
      expect(expectedColors.bgRail).not.toBe(otherColors.bgRail);

      await renderBadgedShell(
        { width: 375, height: 667, insets: { top: 20, right: 0, bottom: 20, left: 0 } },
        colorMode,
        { mode: badgeMode, mailUnread: 120, tasksDue: 4 },
      );

      const emailTab = screen.getByTestId('nav-tab-email');
      const tasksTab = screen.getByTestId('nav-tab-tasks');

      if (badgeMode === 'dot') {
        const emailDot = screen.getByTestId('nav-tab-email-badge-dot');
        const tasksDot = screen.getByTestId('nav-tab-tasks-badge-dot');
        expect(StyleSheet.flatten(emailDot.props.style)).toMatchObject({
          backgroundColor: expectedColors.accent,
          borderColor: expectedColors.bgRail,
        });
        expect(StyleSheet.flatten(tasksDot.props.style)).toMatchObject({
          backgroundColor: expectedColors.accent,
          borderColor: expectedColors.bgRail,
        });
        expect(screen.queryByTestId('nav-tab-email-badge-count')).toBeNull();
        expect(screen.queryByTestId('nav-tab-tasks-badge-count')).toBeNull();
        expect(emailTab.props.accessibilityLabel).toBe('Email, unread mail');
        expect(tasksTab.props.accessibilityLabel).toBe('Tasks, tasks due today');
      } else if (badgeMode === 'count') {
        const emailBadge = screen.getByTestId('nav-tab-email-badge-count');
        const tasksBadge = screen.getByTestId('nav-tab-tasks-badge-count');
        expect(StyleSheet.flatten(emailBadge.props.style)).toMatchObject({
          backgroundColor: expectedColors.accent,
          borderColor: expectedColors.bgRail,
        });
        expect(StyleSheet.flatten(tasksBadge.props.style)).toMatchObject({
          backgroundColor: expectedColors.accent,
          borderColor: expectedColors.bgRail,
        });
        const mailCountText = screen.getByText('99+');
        const tasksCountText = screen.getByText('4');
        expect(StyleSheet.flatten(mailCountText.props.style).color).toBe(expectedColors.accentFg);
        expect(StyleSheet.flatten(tasksCountText.props.style).color).toBe(expectedColors.accentFg);
        expect(screen.queryByTestId('nav-tab-email-badge-dot')).toBeNull();
        expect(emailTab.props.accessibilityLabel).toBe('Email, 120 unread');
        expect(tasksTab.props.accessibilityLabel).toBe('Tasks, 4 due today');
      } else {
        expect(screen.queryByTestId('nav-tab-email-badge-dot')).toBeNull();
        expect(screen.queryByTestId('nav-tab-email-badge-count')).toBeNull();
        expect(screen.queryByTestId('nav-tab-tasks-badge-dot')).toBeNull();
        expect(screen.queryByTestId('nav-tab-tasks-badge-count')).toBeNull();
        expect(emailTab.props.accessibilityLabel).toBe('Email');
        expect(tasksTab.props.accessibilityLabel).toBe('Tasks');
      }
    },
  );

  it.each(badgeModeMatrix)(
    'renders SidewaysIconStrip Mail & Tasks badges in $colorMode mode with badge_mode=$badgeMode',
    async ({ colorMode, badgeMode }) => {
      const expectedColors = getPaletteTokens('graphite', colorMode).colors;

      await renderBadgedShell(
        { width: 568, height: 320, insets: { top: 0, right: 0, bottom: 0, left: 44 } },
        colorMode,
        { mode: badgeMode, mailUnread: 7, tasksDue: 105 },
      );

      const emailStrip = screen.getByTestId('nav-strip-email');
      const tasksStrip = screen.getByTestId('nav-strip-tasks');

      if (badgeMode === 'dot') {
        expect(
          StyleSheet.flatten(screen.getByTestId('nav-strip-email-badge-dot').props.style),
        ).toMatchObject({
          backgroundColor: expectedColors.accent,
          borderColor: expectedColors.bgRail,
        });
        expect(
          StyleSheet.flatten(screen.getByTestId('nav-strip-tasks-badge-dot').props.style),
        ).toMatchObject({
          backgroundColor: expectedColors.accent,
          borderColor: expectedColors.bgRail,
        });
        expect(emailStrip.props.accessibilityLabel).toBe('Email, unread mail');
        expect(tasksStrip.props.accessibilityLabel).toBe('Tasks, tasks due today');
      } else if (badgeMode === 'count') {
        expect(
          StyleSheet.flatten(screen.getByTestId('nav-strip-email-badge-count').props.style),
        ).toMatchObject({
          backgroundColor: expectedColors.accent,
          borderColor: expectedColors.bgRail,
        });
        expect(
          StyleSheet.flatten(screen.getByTestId('nav-strip-tasks-badge-count').props.style),
        ).toMatchObject({
          backgroundColor: expectedColors.accent,
          borderColor: expectedColors.bgRail,
        });
        expect(StyleSheet.flatten(screen.getByText('7').props.style).color).toBe(
          expectedColors.accentFg,
        );
        expect(StyleSheet.flatten(screen.getByText('99+').props.style).color).toBe(
          expectedColors.accentFg,
        );
        expect(emailStrip.props.accessibilityLabel).toBe('Email, 7 unread');
        expect(tasksStrip.props.accessibilityLabel).toBe('Tasks, 105 due today');
      } else {
        expect(screen.queryByTestId('nav-strip-email-badge-dot')).toBeNull();
        expect(screen.queryByTestId('nav-strip-email-badge-count')).toBeNull();
        expect(screen.queryByTestId('nav-strip-tasks-badge-dot')).toBeNull();
        expect(screen.queryByTestId('nav-strip-tasks-badge-count')).toBeNull();
        expect(emailStrip.props.accessibilityLabel).toBe('Email');
        expect(tasksStrip.props.accessibilityLabel).toBe('Tasks');
      }
    },
  );

  it.each(badgeModeMatrix)(
    'renders NavigationRail (Mail, Tasks only — no Workbench/Settings footer) and ShellHeader Workbench badges on tablet in $colorMode mode with badge_mode=$badgeMode',
    async ({ colorMode, badgeMode }) => {
      const expectedColors = getPaletteTokens('graphite', colorMode).colors;

      await renderBadgedShell(
        { width: 1024, height: 768 },
        colorMode,
        { mode: badgeMode, mailUnread: 9, tasksDue: 5 },
      );

      const railEmail = screen.getByTestId('nav-rail-email');
      const railTasks = screen.getByTestId('nav-rail-tasks');
      const headerWorkbench = screen.getByTestId('shell-workbench-toggle');

      expect(screen.queryByTestId('rail-workbench-toggle')).toBeNull();
      expect(screen.queryByTestId('rail-settings-button')).toBeNull();

      if (badgeMode === 'dot') {
        for (const id of [
          'nav-rail-email-badge-dot',
          'nav-rail-tasks-badge-dot',
        ] as const) {
          expect(StyleSheet.flatten(screen.getByTestId(id).props.style)).toMatchObject({
            backgroundColor: expectedColors.accent,
            borderColor: expectedColors.bgRail,
          });
        }
        expect(
          StyleSheet.flatten(screen.getByTestId('shell-workbench-badge-dot').props.style),
        ).toMatchObject({
          backgroundColor: expectedColors.accent,
        });
        expect(railEmail.props.accessibilityLabel).toBe('Email, unread mail');
        expect(railTasks.props.accessibilityLabel).toBe('Tasks, tasks due today');
        expect(headerWorkbench.props.accessibilityLabel).toBe('Workbench, tasks due today');
      } else if (badgeMode === 'count') {
        for (const id of [
          'nav-rail-email-badge-count',
          'nav-rail-tasks-badge-count',
        ] as const) {
          expect(StyleSheet.flatten(screen.getByTestId(id).props.style)).toMatchObject({
            backgroundColor: expectedColors.accent,
            borderColor: expectedColors.bgRail,
          });
        }
        expect(
          StyleSheet.flatten(screen.getByTestId('shell-workbench-badge-count').props.style),
        ).toMatchObject({
          backgroundColor: expectedColors.accent,
        });
        expect(StyleSheet.flatten(screen.getByText('9').props.style).color).toBe(
          expectedColors.accentFg,
        );
        const fiveNodes = screen.getAllByText('5');
        expect(fiveNodes.length).toBe(2);
        for (const node of fiveNodes) {
          expect(StyleSheet.flatten(node.props.style).color).toBe(expectedColors.accentFg);
        }
        expect(railEmail.props.accessibilityLabel).toBe('Email, 9 unread');
        expect(railTasks.props.accessibilityLabel).toBe('Tasks, 5 due today');
        expect(headerWorkbench.props.accessibilityLabel).toBe('Workbench, 5 tasks due today');
      } else {
        expect(screen.queryByTestId('nav-rail-email-badge-dot')).toBeNull();
        expect(screen.queryByTestId('nav-rail-email-badge-count')).toBeNull();
        expect(screen.queryByTestId('nav-rail-tasks-badge-dot')).toBeNull();
        expect(screen.queryByTestId('nav-rail-tasks-badge-count')).toBeNull();
        expect(screen.queryByTestId('shell-workbench-badge-dot')).toBeNull();
        expect(screen.queryByTestId('shell-workbench-badge-count')).toBeNull();
        expect(railEmail.props.accessibilityLabel).toBe('Email');
        expect(railTasks.props.accessibilityLabel).toBe('Tasks');
        expect(headerWorkbench.props.accessibilityLabel).toBe('Workbench');
      }
    },
  );

  it('wires live AppShell badge queries to SSE/delta sync without re-rendering mounted tab scenes', async () => {
    jest.spyOn(Dimensions, 'get').mockReturnValue({
      width: 1024,
      height: 768,
      scale: 2,
      fontScale: 1,
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });

    let badgeMode: ShellBadgeMode = 'count';
    let inboxUnread = 3;
    let tasksDue = 2;

    const apiClient = {
      GET: jest.fn(async (routePath: string) => {
        if (routePath === '/api/v1/me/preferences') {
          return {
            response: { status: 200, ok: true },
            data: { badge_mode: badgeMode, calendar_timezone: 'UTC' },
          };
        }
        if (routePath === '/api/v1/mail/accounts') {
          return {
            response: { status: 200, ok: true },
            data: { items: [{ id: 'mac_1', include_in_all_inboxes: true }] },
          };
        }
        if (routePath === '/api/v1/mail/folders') {
          return {
            response: { status: 200, ok: true },
            data: {
              items: [{ id: 'mfl_1', account_id: 'mac_1', role: 'inbox', unread_count: inboxUnread }],
            },
          };
        }
        if (routePath === '/api/v1/tasks/counts') {
          return {
            response: { status: 200, ok: true },
            data: {
              today_count: tasksDue,
              due_today_count: tasksDue,
              overdue_count: 0,
              upcoming_count: 0,
            },
          };
        }
        return { response: { status: 404, ok: false }, error: { status: 404 } };
      }),
    } as unknown as OutpostApiClient;

    const authSession: AuthSessionProvider = {
      state: {
        status: 'signed_in',
        instanceUrl: 'https://outpost.example.test',
        familyId: 'oaf_badges',
        userId: 'usr_1',
        isAdmin: false,
        protocolStatus: 'compatible',
        capabilities: [],
      },
      getAccessToken: () => 'tok_badges',
      refreshSession: async () => ({
        status: 'transient_error',
        error: new Error('unused'),
      }),
      signOut: async () => undefined,
    };

    const sceneRenders = { email: 0, tasks: 0 };
    const StableScene = React.memo(function StableScene({
      route,
    }: {
      readonly route: 'email' | 'tasks';
    }) {
      sceneRenders[route] += 1;
      return <Text testID={`live-badge-scene-${route}`}>{route}</Text>;
    });

    try {
      await render(
        <SafeAreaProvider
          initialMetrics={{
            frame: { x: 0, y: 0, width: 1024, height: 768 },
            insets: { top: 0, right: 0, bottom: 0, left: 0 },
          }}
        >
          <RootProviders
            queryClient={queryClient}
            authSession={authSession}
            apiClient={apiClient}
            initialPaletteId="graphite"
            initialMode="dark"
          >
            <AppShell activeRoute="email" onNavigate={jest.fn()}>
              <ShellTabScene isActive>
                <StableScene route="email" />
              </ShellTabScene>
              <ShellTabScene isActive={false}>
                <StableScene route="tasks" />
              </ShellTabScene>
            </AppShell>
          </RootProviders>
        </SafeAreaProvider>,
      );

      await waitFor(() => {
        expect(screen.getByTestId('nav-rail-email').props.accessibilityLabel).toBe(
          'Email, 3 unread',
        );
        expect(screen.getByTestId('nav-rail-tasks').props.accessibilityLabel).toBe(
          'Tasks, 2 due today',
        );
        expect(screen.getByTestId('shell-workbench-toggle').props.accessibilityLabel).toBe(
          'Workbench, 2 tasks due today',
        );
      });

      const rendersAfterLoad = { ...sceneRenders };

      // Live SSE mail count update + delta sync task count update refresh chrome without re-rendering scenes!
      inboxUnread = 14;
      tasksDue = 6;
      await act(async () => {
        invalidateQueriesForOperationalEvent(queryClient, 'mail.counts_updated', null);
        await invalidateQueriesForChanges(queryClient, [
          {
            seq: 20,
            pillar: 'tasks',
            resource_type: 'task',
            resource_id: 'tsk_2',
            op: 'upsert',
            changed_at: '2026-12-20T12:00:00Z',
          },
        ]);
      });

      await waitFor(() => {
        expect(screen.getByTestId('nav-rail-email').props.accessibilityLabel).toBe(
          'Email, 14 unread',
        );
        expect(screen.getByTestId('shell-workbench-toggle').props.accessibilityLabel).toBe(
          'Workbench, 6 tasks due today',
        );
      });

      // Preference change to 'off' clears every badge cleanly.
      badgeMode = 'off';
      await act(async () => {
        await invalidateQueriesForChanges(queryClient, [
          {
            seq: 21,
            pillar: 'settings',
            resource_type: 'preferences',
            resource_id: 'usr_1',
            op: 'upsert',
            changed_at: '2026-12-20T12:01:00Z',
          },
        ]);
      });

      await waitFor(() => {
        expect(screen.queryByTestId('nav-rail-email-badge-count')).toBeNull();
        expect(screen.queryByTestId('shell-workbench-badge-count')).toBeNull();
        expect(screen.getByTestId('nav-rail-email').props.accessibilityLabel).toBe('Email');
      });

      expect(sceneRenders).toEqual(rendersAfterLoad);
    } finally {
      await cleanup();
      queryClient.clear();
    }
  });
});
