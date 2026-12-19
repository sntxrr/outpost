import * as Haptics from 'expo-haptics';
import React, { createContext, useCallback, useContext, useMemo, useState } from 'react';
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

export interface ShellContextValue {
  readonly activeRoute: ShellRouteId;
  readonly workbenchOpen: boolean;
  readonly canShowWorkbench: boolean;
  /** Increments whenever the user taps the currently active route again (pop-to-root signal). */
  readonly reselectCount: number;
  readonly reselectRoute: ShellRouteId | null;
  readonly setWorkbenchOpen: (open: boolean) => void;
  readonly toggleWorkbench: () => void;
  readonly navigateTo: (route: ShellRouteId) => void;
}

const ShellContext = createContext<ShellContextValue | null>(null);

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
  const [reselectState, setReselectState] = useState<{
    readonly count: number;
    readonly route: ShellRouteId | null;
  }>({ count: 0, route: null });

  const workbenchOpen = layout.canShowWorkbench && workbenchRequested;

  const toggleWorkbench = useCallback(() => {
    setWorkbenchRequested((prev) => !prev);
  }, []);

  const handleNavigate = useCallback(
    (route: ShellRouteId) => {
      setLongPressedItem(null);
      setIsScrubbing(false);
      if (route === activeRoute) {
        setReselectState((prev) => ({ count: prev.count + 1, route }));
      }
      onNavigate(route);
    },
    [activeRoute, onNavigate],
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
      activeRoute,
      workbenchOpen,
      canShowWorkbench: layout.canShowWorkbench,
      reselectCount: reselectState.count,
      reselectRoute: reselectState.route,
      setWorkbenchOpen: setWorkbenchRequested,
      toggleWorkbench,
      navigateTo: handleNavigate,
    }),
    [
      activeRoute,
      workbenchOpen,
      layout.canShowWorkbench,
      reselectState.count,
      reselectState.route,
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
