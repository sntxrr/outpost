import * as Haptics from 'expo-haptics';
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, {
  ReduceMotion,
  cancelAnimation,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  type SharedValue,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { scheduleOnRN } from 'react-native-worklets';

import { subscribeNativeHardwareKeyShortcuts } from '../../modules/outpost-keyboard-shortcuts/src';
import { useOfflineIndicatorSlot, useOptionalMobileRuntime } from '../core';
import {
  BottomChromeInsetProvider,
  useResponsiveLayout,
  WorkspaceWidthProvider,
  type BottomChromeInsetStore,
} from '../layout';
import type { CacheStore } from '../storage';
import { useTheme } from '../theme';
import type { AppId, ShellRouteId } from './apps';
import {
  EMPTY_SHELL_BADGES,
  useShellBadgeCounts,
  type ShellBadgeSnapshot,
} from './badge-counts';
import { BottomTabBar, type BottomTabBarProps } from './BottomTabBar';
import { computePhoneBottomBarHeight } from './bottom-bar-metrics';
import {
  DRAWER_CLOSE_SPRING_CONFIG,
  DRAWER_DOCK_SPRING_CONFIG,
  DRAWER_OPEN_SPRING_CONFIG,
  DRAWER_SWIPE_ACTIVE_OFFSET_X,
  DRAWER_SWIPE_FAIL_OFFSET_Y,
  WORKBENCH_EDGE_SWIPE_WIDTH,
  computeDockedDrawerWidth,
  computeDrawerDragProgress,
  computeDrawerScrimOpacity,
  computeDrawerSpringVelocity,
  resolveDrawerSwipeCommit,
} from './drawer-motion-math';
import { NavLabelOverlay, type LongPressNavItem } from './NavLabelOverlay';
import { NavigationRail, type NavigationRailProps } from './NavigationRail';
import { OverlayDetailHost } from './OverlayDetailHost';
import { ShellHeader, type ShellHeaderProps } from './ShellHeader';
import {
  ShellHeaderSlotProvider,
  useActiveShellHeaderSlot,
} from './ShellHeaderSlot';
import { ShellContext, useOptionalShell, useShell, type ShellContextValue } from './shell-context';
import { SidewaysIconStrip, type SidewaysIconStripProps } from './SidewaysIconStrip';
import { UniversalCreateSheet, type UniversalCreateRoutes } from './UniversalCreateSheet';
import {
  WorkbenchDrawer,
  shouldAutoCloseWorkbenchOnNavigate,
} from './WorkbenchDrawer';
import {
  INITIAL_WORKBENCH_SHELL_STATE,
  WORKBENCH_DOCK_PREFS_KEY,
  WORKBENCH_DRAWER_WIDTH,
  canDockWorkbench,
  parseWorkbenchDockPrefs,
  reduceWorkbenchShellState,
  resolveWorkbenchVisibility,
  workbenchDockPrefsOf,
  type WorkbenchShellAction,
  type WorkbenchShellState,
  type WorkbenchTab,
} from './workbench-helpers';

export interface ShellSearchTriggerContext {
  readonly activeRoute: ShellRouteId;
  readonly source: 'header-button' | 'keyboard-shortcut';
}

export type ShellSearchTriggerHandler = (context: ShellSearchTriggerContext) => void;

export interface HardwareKeyShortcutEvent {
  readonly key: string;
  readonly metaKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly altKey?: boolean;
  readonly shiftKey?: boolean;
  readonly repeat?: boolean;
  readonly preventDefault?: () => void;
}

type HardwareKeyListener = (event: HardwareKeyShortcutEvent) => boolean;

const hardwareKeyListeners = new Set<HardwareKeyListener>();

/**
 * Pure predicate matching the tablet Unified Search shortcut (`Cmd+K` on iPadOS,
 * `Ctrl+K` on Android tablets). Ignores repeated keydowns and Alt/Shift chords.
 */
export function isSearchShortcutEvent(event: HardwareKeyShortcutEvent): boolean {
  if (event.repeat || event.altKey || event.shiftKey) {
    return false;
  }
  return event.key.toLowerCase() === 'k' && Boolean(event.metaKey || event.ctrlKey);
}

/**
 * Dispatches a hardware keyboard shortcut event to mounted tablet shortcut listeners
 * (used by native hardware-keyboard bridges and RNTL tests). Returns `true` if handled.
 */
export function dispatchHardwareKeyShortcut(event: HardwareKeyShortcutEvent): boolean {
  for (const listener of [...hardwareKeyListeners]) {
    if (hardwareKeyListeners.has(listener) && listener(event)) {
      return true;
    }
  }
  return false;
}

/**
 * Tablet hardware-keyboard `Cmd+K` / `Ctrl+K` shortcut hook used by Unified Search (#1096).
 * Only active when `enabled` is true (tablets with a search trigger registered).
 */
export function useTabletSearchShortcut({
  enabled,
  onTrigger,
}: {
  readonly enabled: boolean;
  readonly onTrigger: () => void;
}): void {
  const onTriggerRef = useRef(onTrigger);
  useLayoutEffect(() => {
    onTriggerRef.current = onTrigger;
  }, [onTrigger]);

  useEffect(() => {
    if (!enabled) {
      return;
    }

    const handleShortcut: HardwareKeyListener = (event) => {
      if (!isSearchShortcutEvent(event)) {
        return false;
      }
      event.preventDefault?.();
      onTriggerRef.current();
      return true;
    };

    hardwareKeyListeners.add(handleShortcut);

    const globalTarget = globalThis as unknown as {
      addEventListener?: (
        type: string,
        listener: (ev: HardwareKeyShortcutEvent) => void,
      ) => void;
      removeEventListener?: (
        type: string,
        listener: (ev: HardwareKeyShortcutEvent) => void,
      ) => void;
    };

    const domListener = (ev: HardwareKeyShortcutEvent) => {
      handleShortcut(ev);
    };

    if (typeof globalTarget.addEventListener === 'function') {
      globalTarget.addEventListener('keydown', domListener);
    }

    const unsubscribeNative = subscribeNativeHardwareKeyShortcuts((payload) => {
      dispatchHardwareKeyShortcut(payload);
    });

    return () => {
      unsubscribeNative();
      hardwareKeyListeners.delete(handleShortcut);
      if (typeof globalTarget.removeEventListener === 'function') {
        globalTarget.removeEventListener('keydown', domListener);
      }
    };
  }, [enabled]);
}

interface OwnedNodeEntry {
  readonly ownerId: string;
  readonly node: React.ReactNode;
}

interface OwnedSearchEntry {
  readonly ownerId: string;
  readonly handler: ShellSearchTriggerHandler;
}

/**
 * Isolated external store for Wave 1 AppShell chrome extension slots:
 * 1. Per-route phone bottom-bar replacement slot (#1092 Email reader 5-slot thumb bar).
 * 2. Global persistent minimize bar slot directly above the bottom tab bar (#1093 Composer).
 * 3. Header search icon trigger + tablet Cmd+K hook (#1096 Unified Search).
 *
 * Kept strictly outside `AppShell` React state and `ShellContext` so registering or
 * updating any slot re-renders only its dedicated chrome leaf, preserving #1082's
 * zero inactive-tab render-count guarantees.
 */
interface ShellChromeSlotsStore {
  readonly setPhoneBottomBar: (
    route: ShellRouteId,
    ownerId: string,
    node: React.ReactNode | null,
  ) => void;
  readonly clearPhoneBottomBar: (route: ShellRouteId, ownerId: string) => void;
  readonly getPhoneBottomBar: (route: ShellRouteId) => React.ReactNode | null;
  readonly subscribePhoneBottomBar: (listener: () => void) => () => void;

  readonly setPhoneBottomBarHeight: (height: number | null) => void;
  readonly getPhoneBottomBarHeight: () => number | null;
  readonly subscribePhoneBottomBarHeight: (listener: () => void) => () => void;

  readonly setMinimizeBar: (ownerId: string, node: React.ReactNode | null) => void;
  readonly clearMinimizeBar: (ownerId: string) => void;
  readonly getMinimizeBar: () => React.ReactNode | null;
  readonly subscribeMinimizeBar: (listener: () => void) => () => void;
  readonly setMinimizeBarHeight: (height: number) => void;
  readonly getMinimizeBarHeight: () => number;
  readonly subscribeMinimizeBarHeight: (listener: () => void) => () => void;

  readonly setSearchTrigger: (
    ownerId: string,
    handler: ShellSearchTriggerHandler | null,
  ) => void;
  readonly clearSearchTrigger: (ownerId: string) => void;
  readonly hasSearchTrigger: () => boolean;
  readonly invokeSearchTrigger: (context: ShellSearchTriggerContext) => boolean;
  readonly subscribeSearchTrigger: (listener: () => void) => () => void;
}

function createShellChromeSlotsStore(): ShellChromeSlotsStore {
  const bottomBarByRoute = new Map<ShellRouteId, OwnedNodeEntry>();
  const bottomBarListeners = new Set<() => void>();
  let phoneBottomBarHeight: number | null = null;
  const phoneBottomBarHeightListeners = new Set<() => void>();

  const minimizeStack: OwnedNodeEntry[] = [];
  const minimizeListeners = new Set<() => void>();
  let minimizeBarHeight = 0;
  const minimizeBarHeightListeners = new Set<() => void>();

  const searchStack: OwnedSearchEntry[] = [];
  const searchListeners = new Set<() => void>();

  const notify = (listeners: Set<() => void>) => {
    for (const listener of [...listeners]) {
      if (listeners.has(listener)) {
        listener();
      }
    }
  };

  return {
    setPhoneBottomBar: (route, ownerId, node) => {
      const current = bottomBarByRoute.get(route);
      if (node === null || node === undefined || node === false) {
        if (!current || current.ownerId !== ownerId) {
          return;
        }
        bottomBarByRoute.delete(route);
        notify(bottomBarListeners);
        return;
      }
      if (current && current.ownerId === ownerId && current.node === node) {
        return;
      }
      bottomBarByRoute.set(route, { ownerId, node });
      notify(bottomBarListeners);
    },
    clearPhoneBottomBar: (route, ownerId) => {
      const current = bottomBarByRoute.get(route);
      if (!current || current.ownerId !== ownerId) {
        return;
      }
      bottomBarByRoute.delete(route);
      notify(bottomBarListeners);
    },
    getPhoneBottomBar: (route) => bottomBarByRoute.get(route)?.node ?? null,
    subscribePhoneBottomBar: (listener) => {
      bottomBarListeners.add(listener);
      return () => {
        bottomBarListeners.delete(listener);
      };
    },
    setPhoneBottomBarHeight: (next) => {
      const normalized = next !== null && next > 0 ? Math.round(next) : null;
      if (phoneBottomBarHeight === normalized) {
        return;
      }
      phoneBottomBarHeight = normalized;
      notify(phoneBottomBarHeightListeners);
    },
    getPhoneBottomBarHeight: () => phoneBottomBarHeight,
    subscribePhoneBottomBarHeight: (listener) => {
      phoneBottomBarHeightListeners.add(listener);
      return () => {
        phoneBottomBarHeightListeners.delete(listener);
      };
    },

    setMinimizeBar: (ownerId, node) => {
      const idx = minimizeStack.findIndex((entry) => entry.ownerId === ownerId);
      if (node === null || node === undefined || node === false) {
        if (idx < 0) {
          return;
        }
        minimizeStack.splice(idx, 1);
        notify(minimizeListeners);
        return;
      }
      if (idx >= 0) {
        if (minimizeStack[idx]!.node === node) {
          return;
        }
        minimizeStack[idx] = { ownerId, node };
      } else {
        minimizeStack.push({ ownerId, node });
      }
      notify(minimizeListeners);
    },
    clearMinimizeBar: (ownerId) => {
      const idx = minimizeStack.findIndex((entry) => entry.ownerId === ownerId);
      if (idx < 0) {
        return;
      }
      minimizeStack.splice(idx, 1);
      notify(minimizeListeners);
    },
    getMinimizeBar: () =>
      minimizeStack.length > 0 ? minimizeStack[minimizeStack.length - 1]!.node : null,
    subscribeMinimizeBar: (listener) => {
      minimizeListeners.add(listener);
      return () => {
        minimizeListeners.delete(listener);
      };
    },
    setMinimizeBarHeight: (next) => {
      const normalized = next > 0 ? Math.round(next) : 0;
      if (minimizeBarHeight === normalized) {
        return;
      }
      minimizeBarHeight = normalized;
      notify(minimizeBarHeightListeners);
    },
    getMinimizeBarHeight: () => minimizeBarHeight,
    subscribeMinimizeBarHeight: (listener) => {
      minimizeBarHeightListeners.add(listener);
      return () => {
        minimizeBarHeightListeners.delete(listener);
      };
    },

    setSearchTrigger: (ownerId, handler) => {
      const idx = searchStack.findIndex((entry) => entry.ownerId === ownerId);
      if (!handler) {
        if (idx < 0) {
          return;
        }
        searchStack.splice(idx, 1);
        notify(searchListeners);
        return;
      }
      const hadAny = searchStack.length > 0;
      if (idx >= 0) {
        searchStack[idx] = { ownerId, handler };
      } else {
        searchStack.push({ ownerId, handler });
      }
      if (!hadAny) {
        notify(searchListeners);
      }
    },
    clearSearchTrigger: (ownerId) => {
      const idx = searchStack.findIndex((entry) => entry.ownerId === ownerId);
      if (idx < 0) {
        return;
      }
      searchStack.splice(idx, 1);
      if (searchStack.length === 0) {
        notify(searchListeners);
      }
    },
    hasSearchTrigger: () => searchStack.length > 0,
    invokeSearchTrigger: (context) => {
      const active = searchStack[searchStack.length - 1];
      if (!active) {
        return false;
      }
      active.handler(context);
      return true;
    },
    subscribeSearchTrigger: (listener) => {
      searchListeners.add(listener);
      return () => {
        searchListeners.delete(listener);
      };
    },
  };
}

const ShellChromeSlotsContext = createContext<ShellChromeSlotsStore | null>(null);
/**
 * Whether the shell is drawing the phone bottom bar right now (upright phones only). A rail
 * tablet whose App is narrower than 768pt (iPad Split View, or beside a docked Workbench)
 * has no bottom bar, so a registered thumb bar would never show.
 */
const ShellRendersPhoneBottomBarContext = createContext(false);

interface ShellBadgesStore {
  readonly getSnapshot: () => ShellBadgeSnapshot;
  readonly getHeaderSnapshot: () => ShellBadgeSnapshot;
  readonly setSnapshot: (next: ShellBadgeSnapshot) => void;
  readonly subscribe: (listener: () => void) => () => void;
  readonly subscribeHeader: (listener: () => void) => () => void;
}

function createShellBadgesStore(initial: ShellBadgeSnapshot): ShellBadgesStore {
  let current: ShellBadgeSnapshot = initial;
  let currentHeader: ShellBadgeSnapshot = {
    mode: initial.mode,
    mailUnread: 0,
    tasksDue: initial.tasksDue,
  };
  const listeners = new Set<() => void>();
  const headerListeners = new Set<() => void>();

  return {
    getSnapshot: () => current,
    getHeaderSnapshot: () => currentHeader,
    setSnapshot: (next) => {
      const headerChanged =
        current.mode !== next.mode || current.tasksDue !== next.tasksDue;
      const anyChanged = headerChanged || current.mailUnread !== next.mailUnread;
      if (!anyChanged) {
        return;
      }
      current = next;
      if (headerChanged) {
        currentHeader = {
          mode: next.mode,
          mailUnread: 0,
          tasksDue: next.tasksDue,
        };
      }
      for (const listener of [...listeners]) {
        if (listeners.has(listener)) {
          listener();
        }
      }
      if (headerChanged) {
        for (const listener of [...headerListeners]) {
          if (headerListeners.has(listener)) {
            listener();
          }
        }
      }
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    subscribeHeader: (listener) => {
      headerListeners.add(listener);
      return () => {
        headerListeners.delete(listener);
      };
    },
  };
}

const ShellBadgesContext = createContext<ShellBadgesStore | null>(null);

function useShellBadgesSnapshot(): ShellBadgeSnapshot {
  const store = useContext(ShellBadgesContext);
  const subscribe = store ? store.subscribe : NOOP_SUBSCRIBE;
  const getSnapshot = useCallback(
    () => (store ? store.getSnapshot() : EMPTY_SHELL_BADGES),
    [store],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * Header-scoped badge subscription that ignores Mail unread updates so
 * `ShellHeader` (which renders only the tablet Workbench Tasks badge) never
 * re-renders when Mail unread counts tick.
 */
function useShellHeaderBadgesSnapshot(): ShellBadgeSnapshot {
  const store = useContext(ShellBadgesContext);
  const subscribe = store ? store.subscribeHeader : NOOP_SUBSCRIBE;
  const getSnapshot = useCallback(
    () => (store ? store.getHeaderSnapshot() : EMPTY_SHELL_BADGES),
    [store],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * Headless leaf syncing live Mail/Tasks/Workbench badge counts (or an explicit
 * override snapshot) into `ShellBadgesStore` so badge updates re-render ONLY
 * the active shell chrome leaf (never `AppShell` or mounted tab scenes).
 */
function ShellBadgesSyncBridge({
  store,
  override,
}: {
  readonly store: ShellBadgesStore;
  readonly override?: ShellBadgeSnapshot;
}) {
  const live = useShellBadgeCounts({ enabled: override === undefined });
  const resolvedMode = override ? override.mode : live.mode;
  const resolvedMailUnread = override ? override.mailUnread : live.mailUnread;
  const resolvedTasksDue = override ? override.tasksDue : live.tasksDue;

  useLayoutEffect(() => {
    store.setSnapshot({
      mode: resolvedMode,
      mailUnread: resolvedMailUnread,
      tasksDue: resolvedTasksDue,
    });
  }, [store, resolvedMode, resolvedMailUnread, resolvedTasksDue]);

  return null;
}

function ConnectedShellHeader({
  onOpenSearch,
  ...props
}: Omit<ShellHeaderProps, 'slot' | 'onPressSearch' | 'badges'> & {
  readonly onOpenSearch?: ShellSearchTriggerHandler;
}) {
  const activeSlot = useActiveShellHeaderSlot(props.activeRoute);
  const chromeSlots = useContext(ShellChromeSlotsContext);
  const badges = useShellHeaderBadgesSnapshot();

  const subscribeSearch = chromeSlots ? chromeSlots.subscribeSearchTrigger : NOOP_SUBSCRIBE;
  const getHasSearch = useCallback(
    () => (chromeSlots ? chromeSlots.hasSearchTrigger() : false),
    [chromeSlots],
  );
  const hasRegisteredSearch = useSyncExternalStore(subscribeSearch, getHasSearch, getHasSearch);
  const searchEnabled = hasRegisteredSearch || Boolean(onOpenSearch);

  const activeRouteRef = useRef(props.activeRoute);
  const onOpenSearchRef = useRef(onOpenSearch);
  useLayoutEffect(() => {
    activeRouteRef.current = props.activeRoute;
    onOpenSearchRef.current = onOpenSearch;
  }, [props.activeRoute, onOpenSearch]);

  const dispatchSearch = useCallback(
    (source: ShellSearchTriggerContext['source']) => {
      const ctx: ShellSearchTriggerContext = {
        activeRoute: activeRouteRef.current,
        source,
      };
      if (chromeSlots?.invokeSearchTrigger(ctx)) {
        return;
      }
      onOpenSearchRef.current?.(ctx);
    },
    [chromeSlots],
  );

  const handlePressSearch = useCallback(() => {
    dispatchSearch('header-button');
  }, [dispatchSearch]);

  const handleKeyboardSearch = useCallback(() => {
    dispatchSearch('keyboard-shortcut');
  }, [dispatchSearch]);

  useTabletSearchShortcut({
    enabled: props.layout.isTablet && searchEnabled,
    onTrigger: handleKeyboardSearch,
  });

  return (
    <ShellHeader
      {...props}
      badges={badges}
      slot={activeSlot}
      onPressSearch={searchEnabled ? handlePressSearch : undefined}
    />
  );
}

function ConnectedPhoneBottomBar(props: Omit<BottomTabBarProps, 'badges'>) {
  const chromeSlots = useContext(ShellChromeSlotsContext);
  const badges = useShellBadgesSnapshot();
  const subscribe = chromeSlots ? chromeSlots.subscribePhoneBottomBar : NOOP_SUBSCRIBE;
  const getSnapshot = useCallback(
    () => (chromeSlots ? chromeSlots.getPhoneBottomBar(props.activeRoute) : null),
    [chromeSlots, props.activeRoute],
  );
  const overrideNode = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  useEffect(() => {
    return () => {
      chromeSlots?.setPhoneBottomBarHeight(null);
    };
  }, [chromeSlots]);

  const handleHeight = useCallback(
    (height: number) => {
      chromeSlots?.setPhoneBottomBarHeight(height);
    },
    [chromeSlots],
  );

  if (overrideNode !== null) {
    return (
      <View
        testID="shell-bottom-bar-override-slot"
        onLayout={(event) => handleHeight(event.nativeEvent.layout.height)}
        style={styles.bottomBarOverrideSlot}
      >
        {overrideNode}
      </View>
    );
  }

  return <BottomTabBar {...props} badges={badges} onLayoutHeight={handleHeight} />;
}

function ConnectedNavigationRail(props: Omit<NavigationRailProps, 'badges'>) {
  const badges = useShellBadgesSnapshot();
  return <NavigationRail {...props} badges={badges} />;
}

function ConnectedSidewaysIconStrip(props: Omit<SidewaysIconStripProps, 'badges'>) {
  const badges = useShellBadgesSnapshot();
  return <SidewaysIconStrip {...props} badges={badges} />;
}

function ConnectedMinimizeBarSlot() {
  const chromeSlots = useContext(ShellChromeSlotsContext);
  const subscribe = chromeSlots ? chromeSlots.subscribeMinimizeBar : NOOP_SUBSCRIBE;
  const getSnapshot = useCallback(
    () => (chromeSlots ? chromeSlots.getMinimizeBar() : null),
    [chromeSlots],
  );
  const minimizeNode = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  useEffect(() => {
    if (minimizeNode === null) {
      chromeSlots?.setMinimizeBarHeight(0);
    }
  }, [chromeSlots, minimizeNode]);

  useEffect(() => {
    return () => {
      chromeSlots?.setMinimizeBarHeight(0);
    };
  }, [chromeSlots]);

  const handleLayout = useCallback(
    (event: { nativeEvent: { layout: { height: number } } }) => {
      chromeSlots?.setMinimizeBarHeight(event.nativeEvent.layout.height);
    },
    [chromeSlots],
  );

  if (minimizeNode === null) {
    return null;
  }

  return (
    <View
      testID="shell-minimize-bar-slot"
      onLayout={handleLayout}
      style={styles.minimizeBarSlot}
    >
      {minimizeNode}
    </View>
  );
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

export { useOptionalShell, useShell, type ShellContextValue };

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
  /** Optional Unified Search trigger handler (alternative to `useShellSearchTrigger`). */
  readonly onOpenSearch?: ShellSearchTriggerHandler;
  /** Optional explicit badge counts override (defaults to live `useShellBadgeCounts()`). */
  readonly badges?: ShellBadgeSnapshot;
  /** Optional full-screen overlay host (e.g. #1096 `UnifiedSearchHost`) mounted above shell chrome and below `OverlayDetailHost`. */
  readonly overlayHost?: React.ReactNode;
  /**
   * Where this device keeps its `Workbench` Pin-to-Dock choice (defaults to
   * `MobileRuntime.storage.cache`; `null` keeps it for this session only).
   */
  readonly workbenchDockStore?: Pick<CacheStore, 'getValue' | 'setValue'> | null;
  /** Optional explicit Reduced Motion override; defaults to `ReduceMotion.System`. */
  readonly reduceMotion?: boolean;
  readonly children: React.ReactNode;
}

/** Writes a shared value inside a worklet helper so React Compiler treats it as a call. */
function writeShellSV<T>(shared: SharedValue<T>, next: T): void {
  'worklet';
  shared.value = next;
}

/**
 * Unified six-App shell host implementing all three ADR-0035 presentations:
 * - Upright phone (`bottom-tabs`): top header + content + persistent minimize slot + 6-App bottom tab bar (or phone bottom-bar override).
 * - Sideways phone (`sideways-strip`): left icon-only strip (safe-area cleared) + header + content + persistent minimize slot.
 * - Tablet (`rail`, from 600pt): left Navigation Rail + header + content + persistent minimize slot + Workbench drawer (>= 768pt),
 *   which can be pinned to dock beside the App from 1024pt (the App then lays out in the width left over).
 */
export function AppShell({
  activeRoute,
  onNavigate,
  offlineIndicator,
  topBanner,
  onOpenSearch,
  badges,
  overlayHost,
  workbenchDockStore: explicitDockStore,
  reduceMotion,
  children,
}: AppShellProps) {
  const layout = useResponsiveLayout();
  const insets = useSafeAreaInsets();
  const { theme } = useTheme();
  const reduceMotionMode = reduceMotion ? ReduceMotion.Always : ReduceMotion.System;
  const mobileRuntime = useOptionalMobileRuntime();
  const dockStore =
    explicitDockStore !== undefined ? explicitDockStore : (mobileRuntime?.storage?.cache ?? null);
  const contextOfflineIndicator = useOfflineIndicatorSlot();
  const resolvedOfflineIndicator =
    offlineIndicator !== undefined ? offlineIndicator : contextOfflineIndicator;

  const [workbenchState, setWorkbenchState] = useState<WorkbenchShellState>(
    INITIAL_WORKBENCH_SHELL_STATE,
  );
  const canDock = canDockWorkbench(layout);
  const workbenchCtx = useMemo(
    () => ({ canDock, canShowWorkbench: layout.canShowWorkbench }),
    [canDock, layout.canShowWorkbench],
  );
  // When the window widens enough to dock, fold a pinned floating Workbench into the dock.
  const [lastCanDock, setLastCanDock] = useState(canDock);
  if (lastCanDock !== canDock) {
    setLastCanDock(canDock);
    if (canDock) {
      setWorkbenchState((prev) =>
        reduceWorkbenchShellState(prev, { type: 'dock-available' }, workbenchCtx),
      );
    }
  }
  const workbenchCtxRef = useRef(workbenchCtx);
  useLayoutEffect(() => {
    workbenchCtxRef.current = workbenchCtx;
  }, [workbenchCtx]);
  const dockTouchedRef = useRef(false);
  const dispatchWorkbench = useCallback((action: WorkbenchShellAction) => {
    if (action.type === 'toggle-pin' || action.type === 'toggle' || action.type === 'open' || action.type === 'close') {
      dockTouchedRef.current = true;
    }
    setWorkbenchState((prev) => reduceWorkbenchShellState(prev, action, workbenchCtxRef.current));
  }, []);
  const [longPressedItem, setLongPressedItem] = useState<LongPressNavItem | null>(null);
  const [isScrubbing, setIsScrubbing] = useState(false);

  const [routeStore] = useState<ShellRouteStore>(() => createShellRouteStore(activeRoute));
  const [reselectBus] = useState<ShellReselectBus>(() => createShellReselectBus());
  const [chromeSlotsStore] = useState<ShellChromeSlotsStore>(() =>
    createShellChromeSlotsStore(),
  );
  const [badgesStore] = useState<ShellBadgesStore>(() =>
    createShellBadgesStore(badges ?? EMPTY_SHELL_BADGES),
  );

  const activeRouteRef = useRef<ShellRouteId>(activeRoute);
  const onNavigateRef = useRef(onNavigate);
  const shouldAutoCloseWorkbenchRef = useRef(
    shouldAutoCloseWorkbenchOnNavigate(layout.windowWidth),
  );

  useLayoutEffect(() => {
    activeRouteRef.current = activeRoute;
    onNavigateRef.current = onNavigate;
    shouldAutoCloseWorkbenchRef.current = shouldAutoCloseWorkbenchOnNavigate(
      layout.windowWidth,
    );
    routeStore.setActiveRoute(activeRoute);
  }, [activeRoute, layout.windowWidth, onNavigate, routeStore]);

  const { open: workbenchOpen, docked: workbenchDocked } = resolveWorkbenchVisibility(
    workbenchState,
    workbenchCtx,
  );

  // Fluid Reanimated + RNGH Workbench lifecycle: keeps Workbench mounted while animating
  // closed or interactively pulled from the right edge, while snapping closed immediately
  // when the viewport narrows past Workbench/dock breakpoints.
  const [workbenchRendered, setWorkbenchRendered] = useState(workbenchOpen);
  const [workbenchInteractiveDrag, setWorkbenchInteractiveDrag] = useState(false);
  const [workbenchEdgeOpenCount, setWorkbenchEdgeOpenCount] = useState(0);
  const [workbenchTrack, setWorkbenchTrack] = useState(() => ({
    open: workbenchOpen,
    docked: workbenchDocked,
    canShow: layout.canShowWorkbench,
    canDock,
  }));
  if (
    workbenchTrack.open !== workbenchOpen ||
    workbenchTrack.docked !== workbenchDocked ||
    workbenchTrack.canShow !== layout.canShowWorkbench ||
    workbenchTrack.canDock !== canDock
  ) {
    const lostWorkbench = !layout.canShowWorkbench;
    const lostDock = workbenchTrack.docked && !canDock && !workbenchOpen;
    setWorkbenchTrack({
      open: workbenchOpen,
      docked: workbenchDocked,
      canShow: layout.canShowWorkbench,
      canDock,
    });
    if (lostWorkbench || lostDock) {
      setWorkbenchRendered(false);
      setWorkbenchInteractiveDrag(false);
    } else if (workbenchOpen) {
      setWorkbenchRendered(true);
    }
  }

  const workbenchProgressSV = useSharedValue(workbenchOpen ? 1 : 0);
  const workbenchEdgeDraggingSV = useSharedValue(false);
  const workbenchTargetDockedSV = useSharedValue(canDock && workbenchState.pinned);
  const workbenchAnimTokenSV = useSharedValue(0);
  const workbenchOpenSV = useSharedValue(workbenchOpen);
  const workbenchInteractiveDragSV = useSharedValue(workbenchInteractiveDrag);
  // -1 = none, 0 = skip close spring, 1 = skip open spring
  const skipNextWorkbenchSpringSV = useSharedValue(-1);

  const lastWorkbenchSyncRef = useRef({
    open: workbenchOpen,
    docked: workbenchDocked,
    canShow: layout.canShowWorkbench,
    canDock,
  });

  useEffect(() => {
    writeShellSV(workbenchOpenSV, workbenchOpen);
  }, [workbenchOpen, workbenchOpenSV]);

  useEffect(() => {
    writeShellSV(workbenchInteractiveDragSV, workbenchInteractiveDrag);
  }, [workbenchInteractiveDrag, workbenchInteractiveDragSV]);

  useEffect(() => {
    writeShellSV(workbenchTargetDockedSV, canDock && workbenchState.pinned);
  }, [canDock, workbenchState.pinned, workbenchTargetDockedSV]);

  const handleWorkbenchCloseSettled = useCallback(
    (token: number) => {
      if (workbenchAnimTokenSV.value !== token) {
        return;
      }
      if (!workbenchOpenSV.value && !workbenchInteractiveDragSV.value) {
        setWorkbenchRendered(false);
      }
    },
    [workbenchAnimTokenSV, workbenchInteractiveDragSV, workbenchOpenSV],
  );

  useEffect(() => {
    const prev = lastWorkbenchSyncRef.current;
    const lostWorkbench = !layout.canShowWorkbench;
    const lostDock = prev.docked && !canDock && !workbenchOpen;
    lastWorkbenchSyncRef.current = {
      open: workbenchOpen,
      docked: workbenchDocked,
      canShow: layout.canShowWorkbench,
      canDock,
    };

    if (lostWorkbench || lostDock) {
      writeShellSV(skipNextWorkbenchSpringSV, -1);
      writeShellSV(workbenchAnimTokenSV, workbenchAnimTokenSV.value + 1);
      cancelAnimation(workbenchProgressSV);
      writeShellSV(workbenchProgressSV, 0);
      return;
    }

    if (prev.open === workbenchOpen) {
      if (workbenchOpen && prev.docked !== workbenchDocked) {
        cancelAnimation(workbenchProgressSV);
        writeShellSV(workbenchProgressSV, 1);
      }
      return;
    }

    const expectedSkip = workbenchOpen ? 1 : 0;
    if (skipNextWorkbenchSpringSV.value === expectedSkip) {
      writeShellSV(skipNextWorkbenchSpringSV, -1);
      return;
    }
    writeShellSV(skipNextWorkbenchSpringSV, -1);

    const token = workbenchAnimTokenSV.value + 1;
    writeShellSV(workbenchAnimTokenSV, token);

    if (workbenchOpen) {
      const cfg = workbenchDocked ? DRAWER_DOCK_SPRING_CONFIG : DRAWER_OPEN_SPRING_CONFIG;
      writeShellSV(
        workbenchProgressSV,
        withSpring(1, {
          ...cfg,
          reduceMotion: reduceMotionMode,
        }),
      );
      return;
    }

    const closingDocked = prev.docked;
    const cfg = closingDocked ? DRAWER_DOCK_SPRING_CONFIG : DRAWER_CLOSE_SPRING_CONFIG;
    writeShellSV(
      workbenchProgressSV,
      withSpring(
        0,
        {
          ...cfg,
          reduceMotion: reduceMotionMode,
        },
        (finished) => {
          'worklet';
          if (finished) {
            scheduleOnRN(handleWorkbenchCloseSettled, token);
          }
        },
      ),
    );
  }, [
    canDock,
    handleWorkbenchCloseSettled,
    layout.canShowWorkbench,
    reduceMotionMode,
    skipNextWorkbenchSpringSV,
    workbenchAnimTokenSV,
    workbenchDocked,
    workbenchOpen,
    workbenchProgressSV,
  ]);

  // Pin-to-Dock is remembered per device: restore it once, then save each change.
  // Track which store was read, not a boolean: on a cold launch the store arrives after the
  // shell mounts, and saving before reading it would overwrite the remembered pin.
  const [hydratedDockStore, setHydratedDockStore] = useState<typeof dockStore>(null);
  useEffect(() => {
    if (!dockStore) return undefined;
    let cancelled = false;
    void dockStore
      .getValue(WORKBENCH_DOCK_PREFS_KEY)
      .catch(() => null)
      .then((stored) => {
        if (cancelled) return;
        if (!dockTouchedRef.current) {
          dispatchWorkbench({ type: 'hydrate', prefs: parseWorkbenchDockPrefs(stored) });
        }
        setHydratedDockStore(dockStore);
      });
    return () => {
      cancelled = true;
    };
  }, [dispatchWorkbench, dockStore]);
  const { pinned: dockPinned, dockOpen } = workbenchDockPrefsOf(workbenchState);
  useEffect(() => {
    if (!dockStore || hydratedDockStore !== dockStore) return;
    void dockStore
      .setValue(WORKBENCH_DOCK_PREFS_KEY, { pinned: dockPinned, dockOpen })
      .catch(() => undefined);
  }, [dockOpen, dockPinned, dockStore, hydratedDockStore]);

  const toggleWorkbench = useCallback(() => {
    dispatchWorkbench({ type: 'toggle' });
  }, [dispatchWorkbench]);

  const setWorkbenchOpen = useCallback(
    (open: boolean) => {
      dispatchWorkbench(open ? { type: 'open' } : { type: 'close' });
    },
    [dispatchWorkbench],
  );

  const openWorkbench = useCallback(
    (tab?: WorkbenchTab) => {
      dispatchWorkbench({ type: 'open', ...(tab ? { tab } : {}) });
    },
    [dispatchWorkbench],
  );

  const handleTogglePin = useCallback(() => {
    dispatchWorkbench({ type: 'toggle-pin' });
  }, [dispatchWorkbench]);

  const handleChangeWorkbenchTab = useCallback(
    (tab: WorkbenchTab) => {
      dispatchWorkbench({ type: 'set-tab', tab });
    },
    [dispatchWorkbench],
  );

  const handleScratchpadFocusHandled = useCallback(() => {
    setWorkbenchState((prev) =>
      prev.focusScratchpadRequest === 0 ? prev : { ...prev, focusScratchpadRequest: 0 },
    );
  }, []);

  const handleNavigate = useCallback(
    (route: ShellRouteId) => {
      setLongPressedItem(null);
      setIsScrubbing(false);
      if (route === activeRouteRef.current) {
        reselectBus.emit(route);
      }
      if (shouldAutoCloseWorkbenchRef.current) {
        dispatchWorkbench({ type: 'navigate-auto-close' });
      }
      onNavigateRef.current(route);
    },
    [dispatchWorkbench, reselectBus],
  );

  const handleCloseWorkbench = useCallback(() => {
    dispatchWorkbench({ type: 'close' });
  }, [dispatchWorkbench]);

  const beginWorkbenchEdgeOpen = useCallback(() => {
    writeShellSV(workbenchAnimTokenSV, workbenchAnimTokenSV.value + 1);
    writeShellSV(workbenchInteractiveDragSV, true);
    setWorkbenchInteractiveDrag(true);
    setWorkbenchRendered(true);
  }, [workbenchAnimTokenSV, workbenchInteractiveDragSV]);

  const commitWorkbenchEdgeOpen = useCallback(() => {
    writeShellSV(workbenchInteractiveDragSV, false);
    setWorkbenchInteractiveDrag(false);
    writeShellSV(skipNextWorkbenchSpringSV, 1);
    setWorkbenchEdgeOpenCount((count) => count + 1);
  }, [skipNextWorkbenchSpringSV, workbenchInteractiveDragSV]);

  useEffect(() => {
    if (workbenchEdgeOpenCount === 0) {
      return;
    }
    dispatchWorkbench({ type: 'open' });
  }, [dispatchWorkbench, workbenchEdgeOpenCount]);

  const cancelWorkbenchEdgeOpen = useCallback(() => {
    writeShellSV(workbenchInteractiveDragSV, false);
    setWorkbenchInteractiveDrag(false);
    if (!workbenchOpenSV.value) {
      setWorkbenchRendered(false);
    }
  }, [workbenchInteractiveDragSV, workbenchOpenSV]);

  const handleWorkbenchInteractiveCloseCommit = useCallback(
    (springVel: number) => {
      const token = workbenchAnimTokenSV.value + 1;
      writeShellSV(workbenchAnimTokenSV, token);
      writeShellSV(workbenchOpenSV, false);
      writeShellSV(skipNextWorkbenchSpringSV, 0);
      dispatchWorkbench({ type: 'close' });
      const cfg = workbenchDocked ? DRAWER_DOCK_SPRING_CONFIG : DRAWER_CLOSE_SPRING_CONFIG;
      writeShellSV(
        workbenchProgressSV,
        withSpring(
          0,
          {
            ...cfg,
            velocity: springVel,
            reduceMotion: reduceMotionMode,
          },
          (finished) => {
            'worklet';
            if (finished) {
              scheduleOnRN(handleWorkbenchCloseSettled, token);
            }
          },
        ),
      );
    },
    [
      dispatchWorkbench,
      handleWorkbenchCloseSettled,
      reduceMotionMode,
      skipNextWorkbenchSpringSV,
      workbenchAnimTokenSV,
      workbenchDocked,
      workbenchOpenSV,
      workbenchProgressSV,
    ],
  );

  const workbenchEdgePan = useMemo(
    () =>
      Gesture.Pan()
        .withTestId('workbench-edge-pan')
        .enabled(layout.canShowWorkbench && !workbenchOpen)
        .hitSlop({ right: 0, width: WORKBENCH_EDGE_SWIPE_WIDTH })
        .activeOffsetX(-DRAWER_SWIPE_ACTIVE_OFFSET_X)
        .failOffsetY([-DRAWER_SWIPE_FAIL_OFFSET_Y, DRAWER_SWIPE_FAIL_OFFSET_Y])
        .onStart(() => {
          'worklet';
          writeShellSV(workbenchEdgeDraggingSV, true);
          cancelAnimation(workbenchProgressSV);
          writeShellSV(workbenchProgressSV, 0);
          scheduleOnRN(beginWorkbenchEdgeOpen);
        })
        .onUpdate((event) => {
          'worklet';
          if (!workbenchEdgeDraggingSV.value) {
            return;
          }
          writeShellSV(
            workbenchProgressSV,
            computeDrawerDragProgress({
              side: 'right',
              startProgress: 0,
              translationX: event.translationX,
              drawerWidth: WORKBENCH_DRAWER_WIDTH,
            }),
          );
        })
        .onEnd((event) => {
          'worklet';
          if (!workbenchEdgeDraggingSV.value) {
            return;
          }
          writeShellSV(workbenchEdgeDraggingSV, false);
          const shouldOpen = resolveDrawerSwipeCommit({
            side: 'right',
            startOpen: false,
            translationX: event.translationX,
            velocityX: event.velocityX,
            drawerWidth: WORKBENCH_DRAWER_WIDTH,
          });
          const springVel = computeDrawerSpringVelocity(
            event.velocityX,
            WORKBENCH_DRAWER_WIDTH,
            'right',
          );
          if (shouldOpen) {
            const cfg = workbenchTargetDockedSV.value
              ? DRAWER_DOCK_SPRING_CONFIG
              : DRAWER_OPEN_SPRING_CONFIG;
            writeShellSV(
              workbenchProgressSV,
              withSpring(1, {
                ...cfg,
                velocity: springVel,
                reduceMotion: reduceMotionMode,
              }),
            );
            scheduleOnRN(commitWorkbenchEdgeOpen);
          } else {
            const cfg = workbenchTargetDockedSV.value
              ? DRAWER_DOCK_SPRING_CONFIG
              : DRAWER_CLOSE_SPRING_CONFIG;
            writeShellSV(
              workbenchProgressSV,
              withSpring(
                0,
                {
                  ...cfg,
                  velocity: springVel,
                  reduceMotion: reduceMotionMode,
                },
                (finished) => {
                  'worklet';
                  if (finished) {
                    scheduleOnRN(cancelWorkbenchEdgeOpen);
                  }
                },
              ),
            );
          }
        })
        .onFinalize(() => {
          'worklet';
          if (workbenchEdgeDraggingSV.value) {
            writeShellSV(workbenchEdgeDraggingSV, false);
            writeShellSV(
              workbenchProgressSV,
              withSpring(
                0,
                {
                  ...DRAWER_CLOSE_SPRING_CONFIG,
                  reduceMotion: reduceMotionMode,
                },
                (finished) => {
                  'worklet';
                  if (finished) {
                    scheduleOnRN(cancelWorkbenchEdgeOpen);
                  }
                },
              ),
            );
          }
        }),
    [
      beginWorkbenchEdgeOpen,
      cancelWorkbenchEdgeOpen,
      commitWorkbenchEdgeOpen,
      layout.canShowWorkbench,
      reduceMotionMode,
      workbenchEdgeDraggingSV,
      workbenchOpen,
      workbenchProgressSV,
      workbenchTargetDockedSV,
    ],
  );

  const workbenchDockedAnimatedStyle = useAnimatedStyle(() => ({
    width: computeDockedDrawerWidth(workbenchProgressSV.value, WORKBENCH_DRAWER_WIDTH),
  }));

  const workbenchBackdropAnimatedStyle = useAnimatedStyle(() => ({
    opacity: computeDrawerScrimOpacity(workbenchProgressSV.value),
  }));

  const handleNavigateToCalendar = useCallback(() => {
    if (activeRouteRef.current !== 'calendar') {
      handleNavigate('calendar');
    }
  }, [handleNavigate]);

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

  // Universal Create (long-press `+ New` in any App): one sheet for the whole shell.
  const [universalCreateOpen, setUniversalCreateOpen] = useState(false);
  const openUniversalCreate = useCallback(() => setUniversalCreateOpen(true), []);
  const closeUniversalCreate = useCallback(() => setUniversalCreateOpen(false), []);

  const contextValue = useMemo<ShellContextValue>(
    () => ({
      workbenchOpen,
      workbenchDocked,
      canShowWorkbench: layout.canShowWorkbench,
      setWorkbenchOpen,
      toggleWorkbench,
      openWorkbench,
      navigateTo: handleNavigate,
      openUniversalCreate,
    }),
    [
      workbenchOpen,
      workbenchDocked,
      layout.canShowWorkbench,
      setWorkbenchOpen,
      toggleWorkbench,
      openWorkbench,
      handleNavigate,
      openUniversalCreate,
    ],
  );
  const universalCreateRoutes = useMemo<UniversalCreateRoutes>(
    () => ({
      navigateTo: handleNavigate,
      openWorkbench: layout.canShowWorkbench ? openWorkbench : null,
    }),
    [handleNavigate, layout.canShowWorkbench, openWorkbench],
  );

  // Beside a docked Workbench the App lays out in the width left over, so two-pane Apps
  // drop to one pane instead of cramping.
  const dockFootprint = WORKBENCH_DRAWER_WIDTH;
  const dockedWorkspaceWidth = workbenchDocked ? layout.windowWidth - dockFootprint : null;

  const isSidewaysPhone = layout.navigationMode === 'sideways-strip';
  const isUprightPhone = layout.navigationMode === 'bottom-tabs';
  const hasTopBanner = Boolean(resolvedOfflineIndicator || topBanner);

  const phoneBottomBarHeightStore = useMemo<BottomChromeInsetStore>(
    () => ({
      getHeight: chromeSlotsStore.getPhoneBottomBarHeight,
      subscribe: chromeSlotsStore.subscribePhoneBottomBarHeight,
    }),
    [chromeSlotsStore],
  );
  const minimizeBarHeightStore = useMemo<BottomChromeInsetStore>(
    () => ({
      getHeight: chromeSlotsStore.getMinimizeBarHeight,
      subscribe: chromeSlotsStore.subscribeMinimizeBarHeight,
    }),
    [chromeSlotsStore],
  );
  const baseContentBottomHeight = isUprightPhone
    ? computePhoneBottomBarHeight(insets.bottom)
    : isSidewaysPhone
      ? insets.bottom
      : 0;
  const contentConsumesBottomSafeArea =
    isUprightPhone || (isSidewaysPhone && insets.bottom > 0);

  const contentColumn = (
    <View style={styles.mainColumn}>
      <ConnectedShellHeader
        activeRoute={activeRoute}
        layout={layout}
        workbenchOpen={workbenchOpen}
        onSelectSettings={handleSelectSettings}
        onToggleWorkbench={toggleWorkbench}
        onOpenSearch={onOpenSearch}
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
      <GestureDetector gesture={workbenchEdgePan}>
        <View style={styles.workspaceRow}>
          <WorkspaceWidthProvider width={dockedWorkspaceWidth}>
            <BottomChromeInsetProvider
              height={baseContentBottomHeight}
              consumesBottomSafeArea={contentConsumesBottomSafeArea}
              measuredHeightStore={isUprightPhone ? phoneBottomBarHeightStore : undefined}
              extraHeightStore={minimizeBarHeightStore}
            >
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
            </BottomChromeInsetProvider>
          </WorkspaceWidthProvider>
          {(() => {
            const showWorkbenchNode =
              layout.canShowWorkbench && (workbenchRendered || workbenchInteractiveDrag);
            if (!showWorkbenchNode) {
              return null;
            }
            const autoCloseOnNav = shouldAutoCloseWorkbenchOnNavigate(layout.windowWidth);
            const effectiveDocked = workbenchOpen
              ? workbenchDocked
              : canDock && workbenchState.pinned;
            const workbenchEl = (
              <WorkbenchDrawer
                activeRoute={activeRoute}
                autoCloseOnNavigate={autoCloseOnNav}
                onNavigateToCalendar={handleNavigateToCalendar}
                onClose={handleCloseWorkbench}
                onInteractiveCloseCommit={handleWorkbenchInteractiveCloseCommit}
                progressSV={workbenchProgressSV}
                reduceMotion={reduceMotion}
                tab={workbenchState.tab}
                onChangeTab={handleChangeWorkbenchTab}
                docked={effectiveDocked}
                pinned={workbenchState.pinned}
                onTogglePin={canDock ? handleTogglePin : undefined}
                focusScratchpadRequest={workbenchState.focusScratchpadRequest}
                onScratchpadFocusHandled={handleScratchpadFocusHandled}
              />
            );
            if (effectiveDocked) {
              return (
                <Animated.View
                  testID="workbench-docked-container"
                  style={[styles.workbenchDockedContainer, workbenchDockedAnimatedStyle]}
                >
                  {workbenchEl}
                </Animated.View>
              );
            }
            return (
              <>
                {autoCloseOnNav ? (
                  <Animated.View
                    pointerEvents={workbenchOpen ? 'auto' : 'none'}
                    style={[styles.workbenchBackdropWrap, workbenchBackdropAnimatedStyle]}
                  >
                    <Pressable
                      testID="workbench-backdrop"
                      onPress={handleCloseWorkbench}
                      accessibilityRole="button"
                      accessibilityLabel="Close Workbench"
                      style={[
                        styles.workbenchBackdrop,
                        { backgroundColor: theme.colors.overlayScrim },
                      ]}
                    />
                  </Animated.View>
                ) : null}
                {workbenchEl}
              </>
            );
          })()}
        </View>
      </GestureDetector>
      {!isUprightPhone ? <ConnectedMinimizeBarSlot /> : null}
    </View>
  );

  return (
    <ShellContext.Provider value={contextValue}>
      <ShellRouteStoreContext.Provider value={routeStore}>
        <ShellReselectContext.Provider value={reselectBus}>
          <ShellChromeSlotsContext.Provider value={chromeSlotsStore}>
            <ShellRendersPhoneBottomBarContext.Provider value={isUprightPhone}>
              <ShellBadgesContext.Provider value={badgesStore}>
                <ShellHeaderSlotProvider>
                  <ShellBadgesSyncBridge store={badgesStore} override={badges} />
                  <View
                    testID="outpost-app-shell"
                    style={[styles.root, { backgroundColor: theme.colors.bgChrome }]}
                  >
                    <View
                      testID={isUprightPhone ? 'shell-vertical-container' : undefined}
                      style={isUprightPhone ? styles.verticalShell : styles.horizontalShell}
                    >
                      {layout.navigationMode === 'rail' ? (
                        <ConnectedNavigationRail
                          activeRoute={activeRoute}
                          canShowWorkbench={layout.canShowWorkbench}
                          workbenchOpen={workbenchOpen}
                          onSelectApp={handleSelectApp}
                          onSelectSettings={handleSelectSettings}
                          onToggleWorkbench={toggleWorkbench}
                          onLongPressItem={handleLongPressItem}
                          onScrubPreview={handleScrubPreview}
                        />
                      ) : layout.navigationMode === 'sideways-strip' ? (
                        <ConnectedSidewaysIconStrip
                          activeRoute={activeRoute}
                          isCompactLandscape={layout.isCompactLandscape}
                          onSelectApp={handleSelectApp}
                          onScrubPreview={handleScrubPreview}
                        />
                      ) : null}
                      {contentColumn}
                      {isUprightPhone ? <ConnectedMinimizeBarSlot /> : null}
                      {isUprightPhone ? (
                        <ConnectedPhoneBottomBar
                          activeRoute={activeRoute}
                          isNarrowPhone={layout.isNarrowPhone}
                          onSelectApp={handleSelectApp}
                          onScrubPreview={handleScrubPreview}
                        />
                      ) : null}
                    </View>

                    <NavLabelOverlay
                      item={longPressedItem}
                      navigationMode={layout.navigationMode}
                      isScrubbing={isScrubbing}
                      onDismiss={dismissLongPress}
                    />

                    {overlayHost}

                  <UniversalCreateSheet
                    visible={universalCreateOpen}
                    onDismiss={closeUniversalCreate}
                    routes={universalCreateRoutes}
                  />

                    <OverlayDetailHost onNavigateToApp={handleSelectApp} />
                  </View>
                </ShellHeaderSlotProvider>
              </ShellBadgesContext.Provider>
            </ShellRendersPhoneBottomBarContext.Provider>
          </ShellChromeSlotsContext.Provider>
        </ShellReselectContext.Provider>
      </ShellRouteStoreContext.Provider>
    </ShellContext.Provider>
  );
}

/**
 * Registers a route-scoped phone bottom-bar replacement (e.g. #1092 Email reader's
 * 5-slot thumb bar) without modifying `AppShell.tsx` or triggering inactive-tab re-renders.
 * Returns `true` only when an `AppShell` host is drawing the phone bottom bar, so the
 * caller can fall back to an inline bar everywhere else (rail tablets in Split View or
 * beside a docked Workbench, sideways phones).
 */
export function useShellPhoneBottomBar(
  route: ShellRouteId,
  content: React.ReactNode | null,
): boolean {
  const store = useContext(ShellChromeSlotsContext);
  const rendersBottomBar = useContext(ShellRendersPhoneBottomBarContext);
  const ownerId = useId();

  useLayoutEffect(() => {
    if (!store) {
      return;
    }
    store.setPhoneBottomBar(route, ownerId, rendersBottomBar ? content : null);
  }, [store, route, ownerId, content, rendersBottomBar]);

  useLayoutEffect(() => {
    if (!store) {
      return;
    }
    return () => {
      store.clearPhoneBottomBar(route, ownerId);
    };
  }, [store, route, ownerId]);

  return store !== null && rendersBottomBar;
}

/**
 * Registers a persistent bar rendered directly above the bottom tab bar on phones
 * (and at the bottom of the workspace column on tablets), persisting across tab switches
 * (used by #1093 Composer Minimize bar).
 * Returns `true` when mounted inside an `AppShell` host.
 */
export function useShellMinimizeBar(content: React.ReactNode | null): boolean {
  const store = useContext(ShellChromeSlotsContext);
  const ownerId = useId();

  useLayoutEffect(() => {
    if (!store) {
      return;
    }
    store.setMinimizeBar(ownerId, content);
  }, [store, ownerId, content]);

  useLayoutEffect(() => {
    if (!store) {
      return;
    }
    return () => {
      store.clearMinimizeBar(ownerId);
    };
  }, [store, ownerId]);

  return store !== null;
}

/**
 * Registers the `ShellHeader` search icon trigger and tablet `Cmd+K` / `Ctrl+K`
 * shortcut handler (used by #1096 Unified Search).
 * Uses a ref-backed wrapper so inline callbacks never cause re-registration churn.
 * Returns `true` when mounted inside an `AppShell` host.
 */
export function useShellSearchTrigger(
  handler: ShellSearchTriggerHandler | null,
): boolean {
  const store = useContext(ShellChromeSlotsContext);
  const ownerId = useId();
  const handlerRef = useRef<ShellSearchTriggerHandler | null>(handler);

  useLayoutEffect(() => {
    handlerRef.current = handler;
  }, [handler]);

  const hasHandler = handler !== null;

  useLayoutEffect(() => {
    if (!store) {
      return;
    }
    if (!hasHandler) {
      store.clearSearchTrigger(ownerId);
      return;
    }
    store.setSearchTrigger(ownerId, (ctx) => {
      handlerRef.current?.(ctx);
    });
    return () => {
      store.clearSearchTrigger(ownerId);
    };
  }, [store, ownerId, hasHandler]);

  return store !== null;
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
  workbenchDockedContainer: {
    height: '100%',
    overflow: 'hidden',
    flexShrink: 0,
  },
  workbenchBackdropWrap: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    zIndex: 24,
  },
  workbenchBackdrop: {
    flex: 1,
    height: '100%',
  },
  minimizeBarSlot: {
    flexShrink: 0,
  },
  bottomBarOverrideSlot: {
    flexShrink: 0,
  },
});
