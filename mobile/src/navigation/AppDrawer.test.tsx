import { act, fireEvent, render, screen } from '@testing-library/react-native';
import React, { useEffect, useState } from 'react';
import { Dimensions, StyleSheet, Text, View } from 'react-native';
import * as GestureHandler from 'react-native-gesture-handler';
import * as Reanimated from 'react-native-reanimated';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { ThemeProvider } from '../theme';
import {
  APP_DRAWER_EDGE_SWIPE_WIDTH,
  AppDrawer,
  AppDrawerTitleTrigger,
  AppDrawerToggleButton,
  resolveAppDrawerMode,
  shouldCommitAppDrawerSwipe,
  shouldStartAppDrawerEdgeSwipe,
} from './AppDrawer';
import { AppShell } from './AppShell';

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

describe('AppDrawer pure responsive & edge-swipe helpers', () => {
  it('resolves overlay for phones (<768pt) and medium tablets (768-1023pt), and persistent for wide tablets (>=1024pt)', () => {
    expect(resolveAppDrawerMode(320)).toBe('overlay');
    expect(resolveAppDrawerMode(375)).toBe('overlay');
    expect(resolveAppDrawerMode(568)).toBe('overlay');
    expect(resolveAppDrawerMode(767)).toBe('overlay');
    expect(resolveAppDrawerMode(768)).toBe('overlay');
    expect(resolveAppDrawerMode(834)).toBe('overlay');
    expect(resolveAppDrawerMode(1023)).toBe('overlay');
    expect(resolveAppDrawerMode(1024)).toBe('persistent');
    expect(resolveAppDrawerMode(1280)).toBe('persistent');
  });

  it('activates left-edge swipe strictly within the ~20pt left bezel on rightward horizontal drags', () => {
    expect(APP_DRAWER_EDGE_SWIPE_WIDTH).toBe(20);

    // Valid rightward drag starting inside the 20pt left edge.
    expect(
      shouldStartAppDrawerEdgeSwipe({
        startX: 12,
        startY: 200,
        containerLeft: 0,
        containerBottom: 700,
        dx: 16,
        dy: 4,
        isOpen: false,
        enabled: true,
      }),
    ).toBe(true);

    // Touch outside the 20pt edge (e.g. Email row swipe starting at x=36) must NOT be captured.
    expect(
      shouldStartAppDrawerEdgeSwipe({
        startX: 36,
        startY: 200,
        containerLeft: 0,
        containerBottom: 700,
        dx: 24,
        dy: 2,
        isOpen: false,
        enabled: true,
      }),
    ).toBe(false);

    // Vertical scrolling near the left edge must NOT be hijacked.
    expect(
      shouldStartAppDrawerEdgeSwipe({
        startX: 10,
        startY: 200,
        containerLeft: 0,
        containerBottom: 700,
        dx: 12,
        dy: 32,
        isOpen: false,
        enabled: true,
      }),
    ).toBe(false);

    // Leftward drag while closed must NOT activate.
    expect(
      shouldStartAppDrawerEdgeSwipe({
        startX: 10,
        startY: 200,
        containerLeft: 0,
        containerBottom: 700,
        dx: -18,
        dy: 2,
        isOpen: false,
        enabled: true,
      }),
    ).toBe(false);

    // Touch inside bottom exclusion zone (coexisting with bottom-bar useNavScrub) must NOT activate.
    expect(
      shouldStartAppDrawerEdgeSwipe({
        startX: 10,
        startY: 685,
        containerLeft: 0,
        containerBottom: 700,
        dx: 18,
        dy: 2,
        isOpen: false,
        enabled: true,
      }),
    ).toBe(false);

    // Already open -> edge-open swipe does not re-trigger.
    expect(
      shouldStartAppDrawerEdgeSwipe({
        startX: 10,
        startY: 200,
        containerLeft: 0,
        containerBottom: 700,
        dx: 18,
        dy: 2,
        isOpen: true,
        enabled: true,
      }),
    ).toBe(false);
  });

  it('commits open and close swipes based on distance or velocity thresholds', () => {
    expect(shouldCommitAppDrawerSwipe({ dx: 48, vx: 0.1, direction: 'open' })).toBe(true);
    expect(shouldCommitAppDrawerSwipe({ dx: 20, vx: 0.55, direction: 'open' })).toBe(true);
    expect(shouldCommitAppDrawerSwipe({ dx: 20, vx: 0.1, direction: 'open' })).toBe(false);

    expect(shouldCommitAppDrawerSwipe({ dx: -48, vx: -0.1, direction: 'close' })).toBe(true);
    expect(shouldCommitAppDrawerSwipe({ dx: -18, vx: -0.55, direction: 'close' })).toBe(true);
    expect(shouldCommitAppDrawerSwipe({ dx: -18, vx: -0.1, direction: 'close' })).toBe(false);
  });
});

describe('AppDrawer component responsive modes', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  function ControlledDrawerHarness({ title = 'Mailboxes' }: { readonly title?: string }) {
    const [open, setOpen] = useState(false);
    return (
      <View style={{ flex: 1 }}>
        <AppDrawerToggleButton
          open={open}
          onPress={() => setOpen((prev) => !prev)}
          accessibilityLabel={`Toggle ${title}`}
          testID="drawer-toggle-btn"
        />
        <AppDrawer
          open={open}
          onOpenChange={setOpen}
          title={title}
          drawerContent={<Text testID="drawer-inner-list">All Inboxes</Text>}
        >
          <Text testID="main-pane-content">Main Email List</Text>
        </AppDrawer>
      </View>
    );
  }

  it.each([
    { label: 'phone (375x667)', width: 375, height: 667 },
    { label: 'medium tablet (768x1024)', width: 768, height: 1024 },
    { label: 'medium tablet upper bound (1023x768)', width: 1023, height: 768 },
  ])(
    'renders as an overlay drawer with backdrop scrim and >=44pt PanelLeft toggle on $label',
    async ({ width, height }) => {
      const initialMetrics = mockViewport(width, height);

      await render(
        <SafeAreaProvider initialMetrics={initialMetrics}>
          <ThemeProvider initialPaletteId="graphite" initialMode="light">
            <ControlledDrawerHarness />
          </ThemeProvider>
        </SafeAreaProvider>,
      );

      const toggle = screen.getByTestId('drawer-toggle-btn');
      expect(toggle.props.accessibilityRole).toBe('button');
      expect(toggle.props.accessibilityState).toEqual({ expanded: false });
      const toggleStyle = StyleSheet.flatten(toggle.props.style);
      expect(toggleStyle.minHeight).toBeGreaterThanOrEqual(44);
      expect(toggleStyle.minWidth).toBeGreaterThanOrEqual(44);

      expect(screen.getByTestId('main-pane-content')).toBeTruthy();
      expect(screen.queryByTestId('app-drawer-panel')).toBeNull();
      expect(screen.queryByTestId('app-drawer-backdrop')).toBeNull();
      expect(screen.getByTestId('app-drawer-edge-zone')).toBeTruthy();

      // Open overlay drawer
      await fireEvent.press(toggle);
      expect(screen.getByTestId('drawer-toggle-btn').props.accessibilityState).toEqual({
        expanded: true,
      });
      const overlay = screen.getByTestId('app-drawer-overlay');
      expect(StyleSheet.flatten(overlay.props.style).position).toBe('absolute');
      expect(screen.getByTestId('app-drawer-panel')).toBeTruthy();
      expect(screen.getByTestId('app-drawer-backdrop')).toBeTruthy();
      expect(screen.getByTestId('drawer-inner-list')).toBeTruthy();
      expect(screen.getByTestId('main-pane-content')).toBeTruthy();

      // Dismiss via backdrop press
      await fireEvent.press(screen.getByTestId('app-drawer-backdrop'));
      expect(screen.queryByTestId('app-drawer-panel')).toBeNull();
      expect(screen.queryByTestId('app-drawer-backdrop')).toBeNull();
    },
  );

  it('renders as a collapsible persistent sidebar without scrim on wide tablets (>=1024pt)', async () => {
    const initialMetrics = mockViewport(1024, 768);

    function WideTabletHarness() {
      const [open, setOpen] = useState(true);
      return (
        <View style={{ flex: 1 }}>
          <AppDrawerToggleButton
            open={open}
            onPress={() => setOpen((prev) => !prev)}
            testID="wide-drawer-toggle"
          />
          <AppDrawer
            open={open}
            onOpenChange={setOpen}
            title="Address Books"
            drawerContent={<Text testID="contacts-drawer-items">All Contacts</Text>}
          >
            <Text testID="contacts-main-content">Directory</Text>
          </AppDrawer>
        </View>
      );
    }

    await render(
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="dark">
          <WideTabletHarness />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    // Persistent sidebar is inline beside main content with no absolute overlay or backdrop scrim.
    const panel = screen.getByTestId('app-drawer-panel');
    expect(panel).toBeTruthy();
    expect(StyleSheet.flatten(panel.props.style).position).not.toBe('absolute');
    expect(screen.queryByTestId('app-drawer-overlay')).toBeNull();
    expect(screen.queryByTestId('app-drawer-backdrop')).toBeNull();
    expect(screen.getByTestId('contacts-drawer-items')).toBeTruthy();
    expect(screen.getByTestId('contacts-main-content')).toBeTruthy();

    // Collapse persistent drawer via toggle button
    await fireEvent.press(screen.getByTestId('wide-drawer-toggle'));
    expect(screen.queryByTestId('app-drawer-panel')).toBeNull();
    expect(screen.getByTestId('contacts-main-content')).toBeTruthy();

    // Expand again
    await fireEvent.press(screen.getByTestId('wide-drawer-toggle'));
    expect(screen.getByTestId('app-drawer-panel')).toBeTruthy();
  });

  it('renders AppDrawerTitleTrigger with title, >=44pt touch target, and toggles expanded drawer state without a sidebar icon', async () => {
    const initialMetrics = mockViewport(390, 844);

    function TitleTriggerHarness() {
      const [open, setOpen] = useState(false);
      return (
        <View style={{ flex: 1 }}>
          <AppDrawerTitleTrigger
            testID="title-drawer-trigger"
            title="All Contacts"
            open={open}
            onPress={() => setOpen((prev) => !prev)}
            accessibilityLabel="Contacts: All Contacts"
          />
          <AppDrawer
            open={open}
            onOpenChange={setOpen}
            title="Contacts"
            drawerContent={<Text testID="title-drawer-content">Address Books</Text>}
          >
            <Text testID="title-main-content">Directory</Text>
          </AppDrawer>
        </View>
      );
    }

    await render(
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <TitleTriggerHarness />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    const trigger = screen.getByTestId('title-drawer-trigger');
    expect(trigger.props.accessibilityRole).toBe('button');
    expect(trigger.props.accessibilityState).toEqual({ expanded: false });
    const triggerStyle = StyleSheet.flatten(trigger.props.style);
    expect(triggerStyle.minHeight).toBeGreaterThanOrEqual(44);
    expect(triggerStyle.minWidth).toBeGreaterThanOrEqual(44);
    expect(screen.getByText('All Contacts')).toBeTruthy();

    await fireEvent.press(trigger);
    expect(screen.getByTestId('title-drawer-trigger').props.accessibilityState).toEqual({
      expanded: true,
    });
    expect(screen.getByTestId('title-drawer-content')).toBeTruthy();
  });

  it('defaults open in uncontrolled mode on >=1024pt tablets and closed on <1024pt viewports', async () => {
    const wideMetrics = mockViewport(1200, 800);
    const wideView = await render(
      <SafeAreaProvider initialMetrics={wideMetrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <AppDrawer drawerContent={<Text testID="uncontrolled-drawer">Sidebar</Text>}>
            <Text>Content</Text>
          </AppDrawer>
        </ThemeProvider>
      </SafeAreaProvider>,
    );
    expect(screen.getByTestId('uncontrolled-drawer')).toBeTruthy();
    await wideView.unmount();

    jest.restoreAllMocks();
    const phoneMetrics = mockViewport(390, 844);
    await render(
      <SafeAreaProvider initialMetrics={phoneMetrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <AppDrawer drawerContent={<Text testID="uncontrolled-drawer">Sidebar</Text>}>
            <Text>Content</Text>
          </AppDrawer>
        </ThemeProvider>
      </SafeAreaProvider>,
    );
    expect(screen.queryByTestId('uncontrolled-drawer')).toBeNull();
  });

  it('supports interactive RNGH left-edge open swipe, short-drag cancel, pan-to-close, and Reduce Motion', async () => {
    const initialMetrics = mockViewport(390, 844);
    const withSpringSpy = Reanimated.withSpring as unknown as jest.Mock;
    withSpringSpy.mockClear();

    const gh = GestureHandler as unknown as {
      __getMockGestureByTestId: (id: string) =>
        | {
            readonly config: Record<string, unknown>;
            readonly handlers: Record<string, (...args: unknown[]) => void>;
          }
        | undefined;
      __fireMockPanGesture: (
        id: string,
        steps: {
          readonly beginX?: number;
          readonly updates?: readonly { readonly translationX: number; readonly velocityX?: number }[];
          readonly end: { readonly translationX: number; readonly velocityX?: number };
          readonly success?: boolean;
        },
      ) => void;
    };

    function FluidHarness({ reduceMotion = false }: { readonly reduceMotion?: boolean }) {
      const [open, setOpen] = useState(false);
      return (
        <AppDrawer
          open={open}
          onOpenChange={setOpen}
          reduceMotion={reduceMotion}
          title="Mailboxes"
          drawerContent={<Text testID="fluid-drawer-items">Inbox</Text>}
        >
          <Text testID="fluid-main">Messages</Text>
        </AppDrawer>
      );
    }

    await render(
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <FluidHarness reduceMotion />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    const edgePan = gh.__getMockGestureByTestId('app-drawer-edge-pan');
    expect(edgePan).toBeDefined();
    expect(edgePan?.config.hitSlop).toEqual({ left: 0, width: APP_DRAWER_EDGE_SWIPE_WIDTH });
    expect(edgePan?.config.enabled).toBe(true);

    // 1. Short slow drag cancels cleanly and keeps drawer closed.
    await act(async () => {
      gh.__fireMockPanGesture('app-drawer-edge-pan', {
        beginX: 8,
        updates: [{ translationX: 18, velocityX: 60 }],
        end: { translationX: 18, velocityX: 60 },
      });
    });
    expect(screen.queryByTestId('app-drawer-panel')).toBeNull();

    // 2. Deliberate left-edge drag opens the drawer with ReduceMotion.Always respected.
    withSpringSpy.mockClear();
    await act(async () => {
      gh.__fireMockPanGesture('app-drawer-edge-pan', {
        beginX: 6,
        updates: [{ translationX: 90, velocityX: 400 }],
        end: { translationX: 110, velocityX: 600 },
      });
    });
    expect(screen.getByTestId('app-drawer-panel')).toBeTruthy();
    expect(screen.getByTestId('app-drawer-backdrop')).toBeTruthy();
    expect(withSpringSpy).toHaveBeenCalledWith(
      1,
      expect.objectContaining({
        overshootClamping: true,
        reduceMotion: Reanimated.ReduceMotion.Always,
      }),
    );

    // 3. Short pan-to-close snaps back open; deliberate leftward pan closes the drawer.
    const closePan = gh.__getMockGestureByTestId('app-drawer-close-pan');
    expect(closePan).toBeDefined();
    expect(closePan?.config.enabled).toBe(true);

    await act(async () => {
      gh.__fireMockPanGesture('app-drawer-close-pan', {
        beginX: 200,
        updates: [{ translationX: -16, velocityX: -60 }],
        end: { translationX: -16, velocityX: -60 },
      });
    });
    expect(screen.getByTestId('app-drawer-panel')).toBeTruthy();

    await act(async () => {
      gh.__fireMockPanGesture('app-drawer-close-pan', {
        beginX: 200,
        updates: [{ translationX: -80, velocityX: -500 }],
        end: { translationX: -100, velocityX: -700 },
      });
    });
    expect(screen.queryByTestId('app-drawer-panel')).toBeNull();
  });

  it('animates docked sidebar width on >=1024pt tablets using critically damped spring', async () => {
    const initialMetrics = mockViewport(1200, 800);
    const withSpringSpy = Reanimated.withSpring as unknown as jest.Mock;
    withSpringSpy.mockClear();

    function DockedHarness() {
      const [open, setOpen] = useState(true);
      return (
        <View style={{ flex: 1 }}>
          <AppDrawerToggleButton
            open={open}
            onPress={() => setOpen((prev) => !prev)}
            testID="docked-toggle"
          />
          <AppDrawer
            open={open}
            onOpenChange={setOpen}
            title="Notes"
            drawerContent={<Text testID="docked-content">All notes</Text>}
          >
            <Text>Editor</Text>
          </AppDrawer>
        </View>
      );
    }

    await render(
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <DockedHarness />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    const container = screen.getByTestId('app-drawer-docked-container');
    expect(StyleSheet.flatten(container.props.style).width).toBe(272);

    withSpringSpy.mockClear();
    await fireEvent.press(screen.getByTestId('docked-toggle'));
    expect(withSpringSpy).toHaveBeenCalledWith(
      0,
      expect.objectContaining({ overshootClamping: true }),
      expect.any(Function),
    );
    expect(screen.queryByTestId('app-drawer-panel')).toBeNull();
  });

  it('preserves phone AppDrawer state and never unmounts screen content across phone orientation changes in AppShell', async () => {
    const initialWindow = Dimensions.get('window');
    let currentWindow = { width: 390, height: 844, scale: 2, fontScale: 1 };
    const setViewport = async (width: number, height: number) => {
      currentWindow = { width, height, scale: 2, fontScale: 1 };
      await act(async () => {
        Dimensions.set({ window: currentWindow, screen: currentWindow });
      });
    };
    await setViewport(390, 844);

    let mountCount = 0;
    function PhoneScreenWithDrawer() {
      const [open, setOpen] = useState(false);
      useEffect(() => {
        mountCount += 1;
      }, []);
      return (
        <View style={{ flex: 1 }}>
          <AppDrawerTitleTrigger
            testID="phone-rotate-drawer-trigger"
            title="All Notes"
            open={open}
            onPress={() => setOpen((prev) => !prev)}
          />
          <AppDrawer
            open={open}
            onOpenChange={setOpen}
            title="Notes"
            drawerContent={<Text testID="phone-rotate-drawer-body">Recent</Text>}
          >
            <Text testID="phone-rotate-main">Note list</Text>
          </AppDrawer>
        </View>
      );
    }

    const renderTree = () => (
      <SafeAreaProvider
        initialMetrics={{
          frame: { x: 0, y: 0, width: currentWindow.width, height: currentWindow.height },
          insets: { top: 20, right: 0, bottom: 20, left: 0 },
        }}
      >
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <AppShell activeRoute="notes" onNavigate={jest.fn()}>
            <PhoneScreenWithDrawer />
          </AppShell>
        </ThemeProvider>
      </SafeAreaProvider>
    );

    try {
      const view = await render(renderTree());
      expect(mountCount).toBe(1);

      // Open drawer in upright portrait phone mode.
      await fireEvent.press(screen.getByTestId('phone-rotate-drawer-trigger'));
      expect(screen.getByTestId('phone-rotate-drawer-body')).toBeTruthy();

      // Rotate phone to sideways landscape (844x390 -> sideways-strip) and back to portrait.
      await setViewport(844, 390);
      await view.rerender(renderTree());
      expect(mountCount).toBe(1);
      expect(screen.getByTestId('phone-rotate-drawer-body')).toBeTruthy();

      await setViewport(390, 844);
      await view.rerender(renderTree());
      expect(mountCount).toBe(1);
      expect(screen.getByTestId('phone-rotate-drawer-body')).toBeTruthy();
    } finally {
      await act(async () => {
        Dimensions.set({ window: initialWindow, screen: initialWindow });
      });
    }
  });
});
