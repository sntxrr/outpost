import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { Dimensions, StyleSheet, Text } from 'react-native';
import * as GestureHandler from 'react-native-gesture-handler';
import * as Reanimated from 'react-native-reanimated';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { useResponsiveLayout } from '@/layout';
import { ThemeProvider } from '@/theme';

import { AppShell } from './AppShell';
import { WORKBENCH_DOCK_PREFS_KEY } from './workbench-helpers';

function LayoutProbe() {
  const layout = useResponsiveLayout();
  return (
    <Text testID="layout-probe">{`${layout.windowWidth}|${layout.paneCount}|${layout.fullWindowWidth}`}</Text>
  );
}

function createDockStore(initial: unknown = null) {
  let stored: unknown = initial;
  return {
    getValue: jest.fn(async () => stored as never),
    setValue: jest.fn(async (_key: string, value: unknown) => {
      stored = value;
    }),
    read: () => stored,
  };
}

const initialWindow = Dimensions.get('window');
let currentWindow = { width: 1024, height: 768, scale: 2, fontScale: 1 };

async function setViewport(width: number, height: number) {
  currentWindow = { width, height, scale: 2, fontScale: 1 };
  await act(async () => {
    Dimensions.set({ window: currentWindow, screen: currentWindow });
  });
}

function shellTree(
  dockStore: ReturnType<typeof createDockStore> | null,
  queryClient: QueryClient,
  activeRoute: 'email' | 'tasks' = 'email',
) {
  return (
    <QueryClientProvider client={queryClient}>
      <SafeAreaProvider
        initialMetrics={{
          frame: { x: 0, y: 0, width: currentWindow.width, height: currentWindow.height },
          insets: { top: 20, right: 0, bottom: 20, left: 0 },
        }}
      >
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <AppShell activeRoute={activeRoute} onNavigate={jest.fn()} workbenchDockStore={dockStore}>
            <LayoutProbe />
          </AppShell>
        </ThemeProvider>
      </SafeAreaProvider>
    </QueryClientProvider>
  );
}

function probe() {
  return screen.getByTestId('layout-probe').props.children as string;
}

describe('Workbench Pin-to-Dock (tablets >= 1024pt)', () => {
  let queryClient: QueryClient;

  beforeEach(() => {
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  });

  afterEach(async () => {
    await cleanup();
    queryClient.clear();
    await act(async () => {
      Dimensions.set({ window: initialWindow, screen: initialWindow });
    });
    jest.restoreAllMocks();
  });

  it('docks Workbench beside the App, gives the App the width left over, and remembers the pin', async () => {
    await setViewport(1024, 768);
    const dockStore = createDockStore();
    await render(shellTree(dockStore, queryClient));
    await waitFor(() => expect(dockStore.getValue).toHaveBeenCalledWith(WORKBENCH_DOCK_PREFS_KEY));

    // Floating: the App keeps the whole window.
    await fireEvent.press(screen.getByTestId('shell-workbench-toggle'));
    expect(StyleSheet.flatten(screen.getByTestId('workbench-drawer').props.style).position).toBe('absolute');
    expect(probe()).toBe('1024|2|1024');

    await fireEvent.press(screen.getByTestId('workbench-pin-button'));
    const docked = StyleSheet.flatten(screen.getByTestId('workbench-drawer').props.style);
    expect(docked.position).toBe('relative');
    expect(docked.width).toBe(320);
    expect(docked.flex).toBe(1);
    expect(docked.height).toBe('100%');
    expect(screen.getByTestId('workbench-pin-button').props.accessibilityState).toEqual(
      expect.objectContaining({ selected: true }),
    );
    // 1024 − 320 = 704pt left: one pane, while modals still know the whole window.
    expect(probe()).toBe('704|1|1024');
    await waitFor(() => expect(dockStore.read()).toEqual({ pinned: true, dockOpen: true }));

    // Narrowing below 1024pt hides the dock (it would cover the App) and gives the width back.
    await setViewport(900, 1180);
    expect(screen.queryByTestId('workbench-drawer')).toBeNull();
    expect(probe()).toBe('900|2|900');
    expect(screen.getByTestId('shell-workbench-toggle').props.accessibilityState).toEqual({ expanded: false });

    // Widening again docks it back without a tap.
    await setViewport(1024, 768);
    expect(StyleSheet.flatten(screen.getByTestId('workbench-drawer').props.style).position).toBe('relative');
    expect(probe()).toBe('704|1|1024');

    // Unpin: it floats over the App again and the App gets its full width back.
    await fireEvent.press(screen.getByTestId('workbench-pin-button'));
    expect(StyleSheet.flatten(screen.getByTestId('workbench-drawer').props.style).position).toBe('absolute');
    expect(probe()).toBe('1024|2|1024');
    await waitFor(() => expect(dockStore.read()).toEqual({ pinned: false, dockOpen: false }));
  });

  it('keeps the remembered pin when local storage opens after the shell has mounted', async () => {
    // Cold launch: the shell mounts before cache.db is open, then the store arrives.
    await setViewport(1194, 834);
    const dockStore = createDockStore({ pinned: true, dockOpen: true });
    const view = await render(shellTree(null, queryClient));
    expect(screen.queryByTestId('workbench-drawer')).toBeNull();

    await view.rerender(shellTree(dockStore, queryClient));
    await waitFor(() =>
      expect(StyleSheet.flatten(screen.getByTestId('workbench-drawer').props.style).position).toBe('relative'),
    );
    expect(dockStore.setValue).not.toHaveBeenCalledWith(WORKBENCH_DOCK_PREFS_KEY, {
      pinned: false,
      dockOpen: false,
    });
    expect(dockStore.read()).toEqual({ pinned: true, dockOpen: true });
  });

  it('comes back docked on the next launch when it was left pinned open', async () => {
    await setViewport(1194, 834);
    const dockStore = createDockStore({ pinned: true, dockOpen: true });
    await render(shellTree(dockStore, queryClient));

    await waitFor(() => expect(screen.getByTestId('workbench-drawer')).toBeTruthy());
    const style = StyleSheet.flatten(screen.getByTestId('workbench-drawer').props.style);
    // Flat Architectural tablet lock: docked Workbench sits flush with 0 margin and 1px left divider.
    expect(style.position).toBe('relative');
    expect(style.marginRight).toBeUndefined();
    expect(style.borderRadius).toBe(0);
    expect(style.borderLeftWidth).toBe(1);
    expect(style.top).toBeUndefined();
    // 1194 − 320 = 874pt: still room for two panes.
    expect(probe()).toBe('874|2|1194');

    // Closing keeps the pin, so the next launch starts closed but still pinned.
    await fireEvent.press(screen.getByTestId('workbench-close-button'));
    expect(screen.queryByTestId('workbench-drawer')).toBeNull();
    await waitFor(() => expect(dockStore.read()).toEqual({ pinned: true, dockOpen: false }));
  });

  it('shows no Pin button between 768pt and 1023pt', async () => {
    await setViewport(834, 1112);
    await render(shellTree(createDockStore(), queryClient));
    await fireEvent.press(screen.getByTestId('shell-workbench-toggle'));
    expect(screen.getByTestId('workbench-drawer')).toBeTruthy();
    expect(screen.queryByTestId('workbench-pin-button')).toBeNull();
  });

  it('keeps the chosen Scratchpad tab while the window is too narrow for Workbench', async () => {
    await setViewport(1024, 768);
    await render(shellTree(createDockStore(), queryClient));
    await fireEvent.press(screen.getByTestId('shell-workbench-toggle'));
    await fireEvent.press(screen.getByTestId('workbench-tab-scratchpad'));
    expect(screen.getByTestId('workbench-scratchpad-pane')).toBeTruthy();
    expect(screen.queryByTestId('workbench-tasks-pane')).toBeNull();

    await setViewport(700, 1000);
    expect(screen.queryByTestId('workbench-drawer')).toBeNull();

    await setViewport(1024, 768);
    expect(screen.getByTestId('workbench-tab-scratchpad').props.accessibilityState).toEqual(
      expect.objectContaining({ selected: true }),
    );
    expect(screen.getByTestId('workbench-scratchpad-pane')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('workbench-tab-tasks'));
    expect(screen.getByTestId('workbench-tasks-pane')).toBeTruthy();
    expect(screen.queryByTestId('workbench-scratchpad-pane')).toBeNull();
  });

  it('supports right-edge interactive open swipe, animated scrim on 768-1023pt, header/left-bezel pan-to-close, and docked width spring on >=1024pt', async () => {
    const gh = GestureHandler as unknown as {
      __getMockGestureByTestId: (id: string) =>
        | { readonly config: Record<string, unknown> }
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
    const withSpringSpy = Reanimated.withSpring as unknown as jest.Mock;

    // 1. Medium tablet (834x1112): right-edge swipe opens floating card + animated scrim backdrop.
    await setViewport(834, 1112);
    const dockStore = createDockStore();
    await render(shellTree(dockStore, queryClient));

    const edgePan = gh.__getMockGestureByTestId('workbench-edge-pan');
    expect(edgePan).toBeDefined();
    expect(edgePan?.config.hitSlop).toEqual({ right: 0, width: 20 });
    expect(edgePan?.config.enabled).toBe(true);

    // Short drag cancels cleanly.
    await act(async () => {
      gh.__fireMockPanGesture('workbench-edge-pan', {
        beginX: 826,
        updates: [{ translationX: -16, velocityX: -60 }],
        end: { translationX: -16, velocityX: -60 },
      });
    });
    expect(screen.queryByTestId('workbench-drawer')).toBeNull();

    // Deliberate leftward drag opens Workbench with animated scrim backdrop.
    withSpringSpy.mockClear();
    await act(async () => {
      gh.__fireMockPanGesture('workbench-edge-pan', {
        beginX: 828,
        updates: [{ translationX: -90, velocityX: -400 }],
        end: { translationX: -110, velocityX: -650 },
      });
    });
    expect(screen.getByTestId('workbench-drawer')).toBeTruthy();
    expect(screen.getByTestId('workbench-backdrop')).toBeTruthy();
    expect(withSpringSpy).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ overshootClamping: true }),
    );

    // Tapping the scrim closes Workbench.
    await fireEvent.press(screen.getByTestId('workbench-backdrop'));
    expect(screen.queryByTestId('workbench-drawer')).toBeNull();

    // Reopen via right-edge swipe, then close via header pan-to-close.
    await act(async () => {
      gh.__fireMockPanGesture('workbench-edge-pan', {
        beginX: 828,
        updates: [{ translationX: -90, velocityX: -600 }],
        end: { translationX: -90, velocityX: -600 },
      });
    });
    expect(screen.getByTestId('workbench-drawer')).toBeTruthy();

    await act(async () => {
      gh.__fireMockPanGesture('workbench-header-pan', {
        beginX: 120,
        updates: [{ translationX: 90, velocityX: 600 }],
        end: { translationX: 90, velocityX: 600 },
      });
    });
    expect(screen.queryByTestId('workbench-drawer')).toBeNull();

    // Reopen and close via left-bezel pan-to-close (20pt left strip).
    await act(async () => {
      gh.__fireMockPanGesture('workbench-edge-pan', {
        beginX: 828,
        updates: [{ translationX: -90, velocityX: -600 }],
        end: { translationX: -90, velocityX: -600 },
      });
    });
    const bezelPan = gh.__getMockGestureByTestId('workbench-left-bezel-pan');
    expect(bezelPan).toBeDefined();
    expect(bezelPan?.config.hitSlop).toEqual({ left: 0, width: 20 });

    await act(async () => {
      gh.__fireMockPanGesture('workbench-left-bezel-pan', {
        beginX: 8,
        updates: [{ translationX: 90, velocityX: 600 }],
        end: { translationX: 90, velocityX: 600 },
      });
    });
    expect(screen.queryByTestId('workbench-drawer')).toBeNull();

    // 2. Wide tablet (1024x768) pinned docked: smooth docked width container animation.
    await setViewport(1024, 768);
    await fireEvent.press(screen.getByTestId('shell-workbench-toggle'));
    await fireEvent.press(screen.getByTestId('workbench-pin-button'));

    const dockedContainer = screen.getByTestId('workbench-docked-container');
    expect(StyleSheet.flatten(dockedContainer.props.style).width).toBe(320);

    withSpringSpy.mockClear();
    await fireEvent.press(screen.getByTestId('workbench-close-button'));
    expect(withSpringSpy).toHaveBeenCalledWith(
      0,
      expect.objectContaining({ overshootClamping: true }),
      expect.any(Function),
    );
    expect(screen.queryByTestId('workbench-drawer')).toBeNull();
  });
});
