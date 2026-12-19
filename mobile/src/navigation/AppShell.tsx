import * as Haptics from 'expo-haptics';
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useOfflineIndicatorSlot } from '../core';
import { useResponsiveLayout } from '../layout';
import { useTheme } from '../theme';
import type { AppId, ShellRouteId } from './apps';
import { BottomTabBar } from './BottomTabBar';
import { NavLabelOverlay, type LongPressNavItem } from './NavLabelOverlay';
import { NavigationRail } from './NavigationRail';
import { ShellHeader, type ShellHeaderProps } from './ShellHeader';
import {
  ShellHeaderSlotProvider,
  useActiveShellHeaderSlot,
} from './ShellHeaderSlot';
import { SidewaysIconStrip } from './SidewaysIconStrip';
import { WorkbenchDrawer } from './WorkbenchDrawer';

function ConnectedShellHeader(
  props: Omit<ShellHeaderProps, 'slot'>,
) {
  const activeSlot = useActiveShellHeaderSlot(props.activeRoute);
  return <ShellHeader {...props} slot={activeSlot} />;
}

/**
 * Stable shell chrome/actions context. Intentionally excludes `activeRoute` and
 * tab-reselect signals so mounted inactive tab screens do not re-render when
 * switching Apps or re-tapping another tab.
 */
export interface ShellContextValue {
  readonly workbenchOpen: boolean;
  readonly canShowWorkbench: boolean;
  readonly setWorkbenchOpen: (open: boolean) => void;
  readonly toggleWorkbench: () => void;
  readonly navigateTo: (route: ShellRouteId) => void;
}

interface ShellRouteStore {
  readonly getActiveRoute: () => ShellRouteId;
  readonly setActiveRoute: (next: ShellRouteId) => void;
  readonly subscribe: (listener: () => void) => () => void;
}

function createShellRouteStore(initialRoute: ShellRouteId): ShellRouteStore {
  let currentRoute = initialRoute;
  const listeners = new Set<() => void>();

  return {
    getActiveRoute: () => currentRoute,
    setActiveRoute: (next: ShellRouteId) => {
      if (currentRoute === next) {
        return;
      }
      currentRoute = next;
      for (const listener of [...listeners]) {
        if (listeners.has(listener)) {
          listener();
        }
      }
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

interface ShellReselectBus {
  readonly emit: (route: ShellRouteId) => void;
  readonly subscribe: (route: ShellRouteId, listener: () => void) => () => void;
}

function createShellReselectBus(): ShellReselectBus {
  const listenersByRoute = new Map<ShellRouteId, Set<() => void>>();

  return {
    emit: (route: ShellRouteId) => {
      const routeListeners = listenersByRoute.get(route);
      if (!routeListeners || routeListeners.size === 0) {
        return;
      }
      for (const listener of [...routeListeners]) {
        if (routeListeners.has(listener)) {
          listener();
        }
      }
    },
    subscribe: (route: ShellRouteId, listener: () => void) => {
      let routeListeners = listenersByRoute.get(route);
      if (!routeListeners) {
        routeListeners = new Set<() => void>();
        listenersByRoute.set(route, routeListeners);
      }
      routeListeners.add(listener);
      return () => {
        const current = listenersByRoute.get(route);
        if (!current) {
          return;
        }
        current.delete(listener);
        if (current.size === 0) {
          listenersByRoute.delete(route);
        }
      };
    },
  };
}

const ShellContext = createContext<ShellContextValue | null>(null);
const ShellRouteStoreContext = createContext<ShellRouteStore | null>(null);
const ShellReselectContext = createContext<ShellReselectBus | null>(null);

const NOOP_SUBSCRIBE = () => () => undefined;

export interface ShellTabSceneProps {
  readonly isActive: boolean;
  readonly children: React.ReactNode;
}

/**
 * Memoized freeze boundary for mounted tab scenes.
 * Skips parent-driven re-renders whenever a tab scene is inactive (including on
 * active -> inactive blur transitions), while letting the scene catch up
 * cleanly if its props changed once it becomes active again.
 */
export const ShellTabScene = React.memo(
  function ShellTabScene({ children }: ShellTabSceneProps) {
    return <>{children}</>;
  },
  (prev, next) => {
    if (!next.isActive) {
      return true;
    }
    return prev.children === next.children;
  },
);

export interface AppShellProps {
  readonly activeRoute: ShellRouteId;
  readonly onNavigate: (route: ShellRouteId) => void;
  /** Optional override for the shared Instance-reachability offline-indicator slot. */
  readonly offlineIndicator?: React.ReactNode;
  /** Optional top chrome banner (e.g. `SignedInCompatibilityBanner`) rendered directly below `ShellHeader`. */
  readonly topBanner?: React.ReactNode;
  readonly children: React.ReactNode;
}

/**
 * Unified six-App shell host implementing all three ADR-0035 presentations:
 * - Upright phone (`bottom-tabs`): top header + content + 6-App bottom tab bar.
 * - Sideways phone (`sideways-strip`): left icon-only strip (safe-area cleared) + header + content.
 * - Tablet (`rail`, from 600pt): left Navigation Rail + header + content + Workbench drawer (>= 768pt).
 */
export function AppShell({
  activeRoute,
  onNavigate,
  offlineIndicator,
  topBanner,
  children,
}: AppShellProps) {
  const layout = useResponsiveLayout();
  const insets = useSafeAreaInsets();
  const { theme } = useTheme();
  const contextOfflineIndicator = useOfflineIndicatorSlot();
  const resolvedOfflineIndicator =
    offlineIndicator !== undefined ? offlineIndicator : contextOfflineIndicator;

  const [workbenchRequested, setWorkbenchRequested] = useState(false);
  const [longPressedItem, setLongPressedItem] = useState<LongPressNavItem | null>(null);
  const [isScrubbing, setIsScrubbing] = useState(false);

  const [routeStore] = useState<ShellRouteStore>(() => createShellRouteStore(activeRoute));
  const [reselectBus] = useState<ShellReselectBus>(() => createShellReselectBus());

  const activeRouteRef = useRef<ShellRouteId>(activeRoute);
  const onNavigateRef = useRef(onNavigate);

  useLayoutEffect(() => {
    activeRouteRef.current = activeRoute;
    onNavigateRef.current = onNavigate;
    routeStore.setActiveRoute(activeRoute);
  }, [activeRoute, onNavigate, routeStore]);

  const workbenchOpen = layout.canShowWorkbench && workbenchRequested;

  const toggleWorkbench = useCallback(() => {
    setWorkbenchRequested((prev) => !prev);
  }, []);

  const handleNavigate = useCallback(
    (route: ShellRouteId) => {
      setLongPressedItem(null);
      setIsScrubbing(false);
      if (route === activeRouteRef.current) {
        reselectBus.emit(route);
      }
      onNavigateRef.current(route);
    },
    [reselectBus],
  );

  const handleSelectApp = useCallback(
    (appId: AppId) => {
      handleNavigate(appId);
    },
    [handleNavigate],
  );

  const handleSelectSettings = useCallback(() => {
    handleNavigate('settings');
  }, [handleNavigate]);

  const handleScrubPreview = useCallback(
    (item: LongPressNavItem | null, options?: { readonly scrubbing: boolean }) => {
      setLongPressedItem(item);
      setIsScrubbing(Boolean(item && options?.scrubbing));
      if (item) {
        void Haptics.selectionAsync().catch(() => undefined);
      }
    },
    [],
  );

  const handleLongPressItem = useCallback((item: LongPressNavItem) => {
    setLongPressedItem(item);
    setIsScrubbing(false);
    void Haptics.selectionAsync().catch(() => undefined);
  }, []);

  const dismissLongPress = useCallback(() => {
    setLongPressedItem(null);
    setIsScrubbing(false);
  }, []);

  const contextValue = useMemo<ShellContextValue>(
    () => ({
      workbenchOpen,
      canShowWorkbench: layout.canShowWorkbench,
      setWorkbenchOpen: setWorkbenchRequested,
      toggleWorkbench,
      navigateTo: handleNavigate,
    }),
    [
      workbenchOpen,
      layout.canShowWorkbench,
      toggleWorkbench,
      handleNavigate,
    ],
  );

  const isSidewaysPhone = layout.navigationMode === 'sideways-strip';
  const hasTopBanner = Boolean(resolvedOfflineIndicator || topBanner);

  const contentColumn = (
    <View style={styles.mainColumn}>
      <ConnectedShellHeader
        activeRoute={activeRoute}
        layout={layout}
        workbenchOpen={workbenchOpen}
        onSelectSettings={handleSelectSettings}
        onToggleWorkbench={toggleWorkbench}
        hasTopBanner={hasTopBanner}
      />
      {resolvedOfflineIndicator ? (
        <View testID="shell-offline-indicator-slot" style={styles.topBannerSlot}>
          {resolvedOfflineIndicator}
        </View>
      ) : null}
      {topBanner ? (
        <View testID="shell-top-banner-slot" style={styles.topBannerSlot}>
          {topBanner}
        </View>
      ) : null}
      <View style={styles.workspaceRow}>
        <View
          testID="shell-content-slot"
          style={[
            styles.contentSlot,
            isSidewaysPhone && {
              paddingRight: insets.right,
              paddingBottom: insets.bottom,
            },
          ]}
        >
          {children}
        </View>
        {workbenchOpen ? (
          <WorkbenchDrawer onClose={() => setWorkbenchRequested(false)} />
        ) : null}
      </View>
    </View>
  );

  return (
    <ShellContext.Provider value={contextValue}>
      <ShellRouteStoreContext.Provider value={routeStore}>
        <ShellReselectContext.Provider value={reselectBus}>
          <ShellHeaderSlotProvider>
            <View
              testID="outpost-app-shell"
              style={[styles.root, { backgroundColor: theme.colors.bgChrome }]}
            >
              {layout.navigationMode === 'rail' ? (
                <View style={styles.horizontalShell}>
                  <NavigationRail
                    activeRoute={activeRoute}
                    canShowWorkbench={layout.canShowWorkbench}
                    workbenchOpen={workbenchOpen}
                    onSelectApp={handleSelectApp}
                    onSelectSettings={handleSelectSettings}
                    onToggleWorkbench={toggleWorkbench}
                    onLongPressItem={handleLongPressItem}
                    onScrubPreview={handleScrubPreview}
                  />
                  {contentColumn}
                </View>
              ) : layout.navigationMode === 'sideways-strip' ? (
                <View style={styles.horizontalShell}>
                  <SidewaysIconStrip
                    activeRoute={activeRoute}
                    isCompactLandscape={layout.isCompactLandscape}
                    onSelectApp={handleSelectApp}
                    onScrubPreview={handleScrubPreview}
                  />
                  {contentColumn}
                </View>
              ) : (
                <View style={styles.verticalShell}>
                  {contentColumn}
                  <BottomTabBar
                    activeRoute={activeRoute}
                    isNarrowPhone={layout.isNarrowPhone}
                    onSelectApp={handleSelectApp}
                    onScrubPreview={handleScrubPreview}
                  />
                </View>
              )}

              <NavLabelOverlay
                item={longPressedItem}
                navigationMode={layout.navigationMode}
                isScrubbing={isScrubbing}
                onDismiss={dismissLongPress}
              />
            </View>
          </ShellHeaderSlotProvider>
        </ShellReselectContext.Provider>
      </ShellRouteStoreContext.Provider>
    </ShellContext.Provider>
  );
}

export function useShell(): ShellContextValue {
  const ctx = useContext(ShellContext);
  if (!ctx) {
    throw new Error('useShell must be used within an AppShell');
  }
  return ctx;
}

/** Optional variant for screens that may also be rendered standalone in tests. */
export function useOptionalShell(): ShellContextValue | null {
  return useContext(ShellContext);
}

/**
 * Subscribes to the current active shell route (`null` when rendered standalone
 * outside `AppShell`). Prefer `useIsShellRouteActive(route)` inside tab screens
 * so switching between two other tabs never re-renders an inactive screen.
 */
export function useShellActiveRoute(): ShellRouteId | null {
  const store = useContext(ShellRouteStoreContext);
  const subscribe = store ? store.subscribe : NOOP_SUBSCRIBE;
  const getSnapshot = useCallback(
    () => (store ? store.getActiveRoute() : null),
    [store],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * Selector hook returning whether `route` is currently active in `AppShell`.
 * Because `useSyncExternalStore` compares the boolean snapshot, switching
 * between two other routes (`email` -> `contacts` -> `tasks`) causes zero
 * re-renders for subscribers watching a different route (e.g. `settings`).
 */
export function useIsShellRouteActive(
  route: ShellRouteId,
  fallbackWhenOutsideShell = true,
): boolean {
  const store = useContext(ShellRouteStoreContext);
  const subscribe = store ? store.subscribe : NOOP_SUBSCRIBE;
  const getSnapshot = useCallback(
    () => (store ? store.getActiveRoute() === route : fallbackWhenOutsideShell),
    [store, route, fallbackWhenOutsideShell],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * Subscribes to tab-reselect events for a single route (fired when the user
 * taps the already-active tab again to pop to root). Never triggers re-renders
 * on route switches or when another tab is re-selected.
 */
export function useShellRouteReselect(
  route: ShellRouteId,
  onReselect: () => void,
): void {
  const bus = useContext(ShellReselectContext);
  const callbackRef = useRef(onReselect);

  useLayoutEffect(() => {
    callbackRef.current = onReselect;
  }, [onReselect]);

  useEffect(() => {
    if (!bus) {
      return;
    }
    return bus.subscribe(route, () => {
      callbackRef.current();
    });
  }, [bus, route]);
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    position: 'relative',
  },
  verticalShell: {
    flex: 1,
    flexDirection: 'column',
  },
  horizontalShell: {
    flex: 1,
    flexDirection: 'row',
  },
  mainColumn: {
    flex: 1,
    minWidth: 0,
    minHeight: 0,
    flexDirection: 'column',
  },
  topBannerSlot: {
    flexShrink: 0,
  },
  workspaceRow: {
    flex: 1,
    minWidth: 0,
    minHeight: 0,
    flexDirection: 'row',
    position: 'relative',
  },
  contentSlot: {
    flex: 1,
    minWidth: 0,
    minHeight: 0,
  },
});
