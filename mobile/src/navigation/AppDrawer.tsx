import * as Haptics from 'expo-haptics';
import { ChevronDown, ChevronUp, PanelLeft, PanelLeftClose, X } from 'lucide-react-native';
import React, { useCallback, useEffect, useState, type ComponentRef } from 'react';
import {
  BackHandler,
  PanResponder,
  Pressable,
  StyleSheet,
  Text,
  View,
  type LayoutChangeEvent,
  type PanResponderInstance,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useResponsiveLayout } from '../layout';
import { shadowTokenToStyle } from '../surfaces';
import { chromeMetrics as designChromeMetrics, useTheme } from '../theme';

export type AppDrawerMode = 'overlay' | 'persistent';

/** Minimum window width where the shared App Drawer docks as a collapsible persistent sidebar. */
export const APP_DRAWER_PERSISTENT_MIN_WIDTH = 1024;
/** Width of the left-edge swipe bezel reserved for opening the App Drawer (~20pt). */
export const APP_DRAWER_EDGE_SWIPE_WIDTH = 20;
/** Default tablet sidebar width in points. */
export const APP_DRAWER_DEFAULT_WIDTH = 272;
/** Maximum overlay drawer width on phones so the scrim remains easily tappable. */
export const APP_DRAWER_PHONE_MAX_WIDTH = 304;

const EDGE_SWIPE_ACTIVATION_DX = 10;
const EDGE_SWIPE_HORIZONTAL_RATIO = 1.5;
const EDGE_SWIPE_BOTTOM_EXCLUSION_PT = 56;
const SWIPE_COMMIT_DISTANCE_PT = 44;
const SWIPE_COMMIT_VELOCITY = 0.45;

/**
 * Resolves the responsive App Drawer mode for a given window width:
 * - `< 768pt` (phones) and `768–1023pt` (medium tablets): `'overlay'`
 * - `>= 1024pt` (wide tablets): `'persistent'` (collapsible persistent sidebar)
 */
export function resolveAppDrawerMode(windowWidth: number, isPhone = false): AppDrawerMode {
  if (isPhone) {
    return 'overlay';
  }
  return windowWidth >= APP_DRAWER_PERSISTENT_MIN_WIDTH ? 'persistent' : 'overlay';
}

export interface ShouldStartEdgeSwipeInput {
  readonly startX: number;
  readonly startY: number;
  readonly containerLeft: number;
  readonly containerBottom: number;
  readonly dx: number;
  readonly dy: number;
  readonly isOpen: boolean;
  readonly enabled: boolean;
  readonly edgeWidth?: number;
  readonly bottomExclusion?: number;
}

/**
 * Pure gesture gate for the ~20pt left-edge drawer-open swipe.
 *
 * Guarantees clean coexistence with:
 * - Android system gesture-navigation Back swipe (never captures on touch start
 *   and allows OS termination if Android claims the edge touch).
 * - Inner Email/Contacts row horizontal swipes (only touches starting inside
 *   `[containerLeft, containerLeft + edgeWidth]` qualify).
 * - Vertical list scrolling (requires strictly rightward horizontal dominance).
 * - Bottom-bar `useNavScrub` (ignores touches inside the bottom exclusion zone).
 */
export function shouldStartAppDrawerEdgeSwipe({
  startX,
  startY,
  containerLeft,
  containerBottom,
  dx,
  dy,
  isOpen,
  enabled,
  edgeWidth = APP_DRAWER_EDGE_SWIPE_WIDTH,
  bottomExclusion = EDGE_SWIPE_BOTTOM_EXCLUSION_PT,
}: ShouldStartEdgeSwipeInput): boolean {
  if (!enabled || isOpen) {
    return false;
  }
  if (startX < containerLeft || startX > containerLeft + edgeWidth) {
    return false;
  }
  if (containerBottom > 0 && startY > containerBottom - bottomExclusion) {
    return false;
  }
  if (dx < EDGE_SWIPE_ACTIVATION_DX) {
    return false;
  }
  return dx > Math.abs(dy) * EDGE_SWIPE_HORIZONTAL_RATIO;
}

export interface ShouldCommitSwipeInput {
  readonly dx: number;
  readonly vx: number;
  readonly direction: 'open' | 'close';
  readonly distanceThreshold?: number;
  readonly velocityThreshold?: number;
}

/**
 * Pure release-decision helper for opening or closing the App Drawer by swipe.
 */
export function shouldCommitAppDrawerSwipe({
  dx,
  vx,
  direction,
  distanceThreshold = SWIPE_COMMIT_DISTANCE_PT,
  velocityThreshold = SWIPE_COMMIT_VELOCITY,
}: ShouldCommitSwipeInput): boolean {
  if (direction === 'open') {
    return dx >= distanceThreshold || (dx > 0 && vx >= velocityThreshold);
  }
  return dx <= -distanceThreshold || (dx < 0 && vx <= -velocityThreshold);
}

export interface AppDrawerToggleButtonProps {
  readonly open: boolean;
  readonly onPress: () => void;
  readonly accessibilityLabel?: string;
  readonly testID?: string;
  readonly style?: StyleProp<ViewStyle>;
}

/**
 * Standard `PanelLeft` / `PanelLeftClose` header button for opening or
 * collapsing the shared `AppDrawer` inside `ShellHeader` slots.
 */
export function AppDrawerToggleButton({
  open,
  onPress,
  accessibilityLabel,
  testID = 'app-drawer-toggle',
  style,
}: AppDrawerToggleButtonProps) {
  const { theme } = useTheme();
  const { colors, radii } = theme;
  const Icon = open ? PanelLeftClose : PanelLeft;

  return (
    <Pressable
      testID={testID}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? (open ? 'Close drawer' : 'Open drawer')}
      accessibilityState={{ expanded: open }}
      style={({ pressed }) => [
        styles.toggleButton,
        {
          borderRadius: radii.sm,
          backgroundColor: open
            ? colors.selectionBg
            : pressed
              ? colors.bgHover
              : 'transparent',
        },
        style,
      ]}
    >
      <Icon
        size={19}
        color={open ? colors.accentText : colors.textSecondary}
        strokeWidth={1.85}
      />
    </Pressable>
  );
}

export interface AppDrawerTitleTriggerProps {
  readonly title: string;
  readonly open: boolean;
  readonly onPress: () => void;
  readonly accessibilityLabel?: string;
  readonly testID?: string;
  readonly style?: StyleProp<ViewStyle>;
}

/**
 * Standard header title + caret trigger (`Title ⌄`) for opening or collapsing
 * the shared `AppDrawer` inside `ShellHeader` slots across all mobile apps.
 * Replaces standalone `PanelLeft` sidebar icons with the unified title-caret pattern.
 */
export function AppDrawerTitleTrigger({
  title,
  open,
  onPress,
  accessibilityLabel,
  testID = 'app-drawer-toggle',
  style,
}: AppDrawerTitleTriggerProps) {
  const layout = useResponsiveLayout();
  const { theme } = useTheme();
  const { colors, radii, typography } = theme;
  const ChevronIcon = open ? ChevronUp : ChevronDown;

  return (
    <Pressable
      testID={testID}
      accessible
      onPress={() => {
        void Haptics.selectionAsync().catch(() => undefined);
        onPress();
      }}
      accessibilityRole="button"
      accessibilityLabel={
        accessibilityLabel ?? `${title} (${open ? 'close drawer' : 'open drawer'})`
      }
      accessibilityState={{ expanded: open }}
      style={({ pressed }) => [
        styles.titleTrigger,
        {
          borderRadius: radii.xs,
          backgroundColor: open || pressed ? colors.bgHover : 'transparent',
        },
        style,
      ]}
    >
      <Text
        numberOfLines={1}
        style={[
          layout.isCompactLandscape ? typography.heading : typography.title,
          styles.titleTriggerLabel,
          { color: colors.textPrimary },
        ]}
      >
        {title}
      </Text>
      <ChevronIcon size={16} color={colors.textSecondary} strokeWidth={2} />
    </Pressable>
  );
}

export interface AppDrawerProps {
  /** Controlled open state. When omitted, defaults open on `>=1024pt` and closed on `<1024pt`. */
  readonly open?: boolean;
  readonly onOpenChange?: (open: boolean) => void;
  /** Initial uncontrolled open state (overrides the responsive default when provided). */
  readonly defaultOpen?: boolean;
  /** Optional drawer header title (shown with a Close button in overlay mode). */
  readonly title?: string;
  /** Optional custom header rendered at the top of the drawer panel. */
  readonly drawerHeader?: React.ReactNode;
  /** Sidebar content rendered inside the drawer panel (folders, views, Address Books, Groups). */
  readonly drawerContent: React.ReactNode;
  /** Primary App workspace content beside (or underneath) the drawer. */
  readonly children: React.ReactNode;
  /** Tablet drawer width in points (default 272pt). */
  readonly drawerWidth?: number;
  /** Enables the ~20pt left-edge swipe-to-open gesture when closed (default true). */
  readonly enableEdgeSwipe?: boolean;
  readonly testID?: string;
}

/**
 * Shared responsive App Drawer primitive used by Email (#1091) and Contacts (#1094):
 * - Phones (`<768pt`) and medium tablets (`768–1023pt`): overlay drawer with
 *   scrim backdrop and swipe-to-close.
 * - Wide tablets (`>=1024pt`): collapsible persistent sidebar docked beside content.
 * - Opens via `AppDrawerToggleButton` (`PanelLeft`) or a ~20pt left-edge swipe
 *   that coexists cleanly with Android system Back gesture and bottom-bar `useNavScrub`.
 */
interface DrawerGestureOptions {
  readonly isOpen: boolean;
  readonly enableEdgeSwipe: boolean;
  readonly setOpen: (next: boolean) => void;
}

class AppDrawerGestureController {
  containerNode: ComponentRef<typeof View> | null = null;
  containerLeft = 0;
  containerBottom: number;
  options: DrawerGestureOptions;
  readonly edgePanResponder: PanResponderInstance;
  readonly closePanResponder: PanResponderInstance;

  constructor(options: DrawerGestureOptions, initialHeight: number) {
    this.options = options;
    this.containerBottom = initialHeight;

    this.edgePanResponder = PanResponder.create({
      onStartShouldSetPanResponder: () => false,
      onMoveShouldSetPanResponder: (_evt, gestureState) =>
        shouldStartAppDrawerEdgeSwipe({
          startX: gestureState.x0,
          startY: gestureState.y0,
          containerLeft: this.containerLeft,
          containerBottom: this.containerBottom,
          dx: gestureState.dx,
          dy: gestureState.dy,
          isOpen: this.options.isOpen,
          enabled: this.options.enableEdgeSwipe,
        }),
      // Yield cleanly if Android's system gesture-navigation Back swipe claims the touch.
      onPanResponderTerminationRequest: () => true,
      onPanResponderRelease: (_evt, gestureState) => {
        if (
          shouldCommitAppDrawerSwipe({
            dx: gestureState.dx,
            vx: gestureState.vx,
            direction: 'open',
          })
        ) {
          this.options.setOpen(true);
        }
      },
      onPanResponderTerminate: () => undefined,
    });

    this.closePanResponder = PanResponder.create({
      onStartShouldSetPanResponder: () => false,
      onMoveShouldSetPanResponder: (_evt, gestureState) =>
        this.options.isOpen &&
        gestureState.dx <= -EDGE_SWIPE_ACTIVATION_DX &&
        Math.abs(gestureState.dx) > Math.abs(gestureState.dy) * EDGE_SWIPE_HORIZONTAL_RATIO,
      onPanResponderTerminationRequest: () => true,
      onPanResponderRelease: (_evt, gestureState) => {
        if (
          shouldCommitAppDrawerSwipe({
            dx: gestureState.dx,
            vx: gestureState.vx,
            direction: 'close',
          })
        ) {
          this.options.setOpen(false);
        }
      },
      onPanResponderTerminate: () => undefined,
    });
  }

  setOptions(options: DrawerGestureOptions): void {
    this.options = options;
  }

  setContainerNode(node: ComponentRef<typeof View> | null): void {
    this.containerNode = node;
  }

  refreshBounds(): void {
    this.containerNode?.measureInWindow?.(
      (x: number, y: number, _width: number, height: number) => {
        if (height > 0) {
          this.containerLeft = x;
          this.containerBottom = y + height;
        }
      },
    );
  }
}

export function AppDrawer({
  open: controlledOpen,
  onOpenChange,
  defaultOpen,
  title,
  drawerHeader,
  drawerContent,
  children,
  drawerWidth = APP_DRAWER_DEFAULT_WIDTH,
  enableEdgeSwipe = true,
  testID = 'app-drawer',
}: AppDrawerProps) {
  const layout = useResponsiveLayout();
  const insets = useSafeAreaInsets();
  const { theme } = useTheme();
  const { colors, shadows, spacing, radii, typography } = theme;

  const mode = resolveAppDrawerMode(layout.windowWidth, layout.isPhone);
  const [uncontrolledByMode, setUncontrolledByMode] = useState<
    Partial<Record<AppDrawerMode, boolean>>
  >({});

  const defaultForMode = defaultOpen ?? mode === 'persistent';
  const isOpen =
    controlledOpen !== undefined
      ? controlledOpen
      : (uncontrolledByMode[mode] ?? defaultForMode);

  const setOpen = useCallback(
    (next: boolean) => {
      if (controlledOpen === undefined) {
        setUncontrolledByMode((prev) => ({ ...prev, [mode]: next }));
      }
      onOpenChange?.(next);
    },
    [controlledOpen, mode, onOpenChange],
  );

  const [gestureController] = useState(
    () =>
      new AppDrawerGestureController(
        { isOpen, enableEdgeSwipe, setOpen },
        layout.windowHeight,
      ),
  );

  useEffect(() => {
    gestureController.setOptions({ isOpen, enableEdgeSwipe, setOpen });
  }, [gestureController, isOpen, enableEdgeSwipe, setOpen]);

  // Android hardware Back closes an open overlay drawer cleanly.
  useEffect(() => {
    if (mode !== 'overlay' || !isOpen) {
      return;
    }
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      setOpen(false);
      return true;
    });
    return () => {
      sub.remove();
    };
  }, [isOpen, mode, setOpen]);

  const setContainerNode = useCallback(
    (node: ComponentRef<typeof View> | null) => {
      gestureController.setContainerNode(node);
    },
    [gestureController],
  );

  const handleContainerLayout = useCallback(
    (_event: LayoutChangeEvent) => {
      gestureController.refreshBounds();
    },
    [gestureController],
  );

  const resolvedPanelWidth = layout.isPhone
    ? Math.min(Math.round(layout.windowWidth * 0.82), APP_DRAWER_PHONE_MAX_WIDTH)
    : drawerWidth;

  const panelHeaderNode =
    drawerHeader !== undefined ? (
      drawerHeader
    ) : title ? (
      <View
        style={[
          styles.drawerHeader,
          {
            borderBottomColor: colors.borderHairline,
            paddingHorizontal: spacing.md,
          },
        ]}
      >
        <Text
          numberOfLines={1}
          style={[typography.heading, styles.drawerTitle, { color: colors.textPrimary }]}
        >
          {title}
        </Text>
        {mode === 'overlay' ? (
          <Pressable
            testID={`${testID}-close-button`}
            onPress={() => setOpen(false)}
            accessibilityRole="button"
            accessibilityLabel="Close drawer"
            style={({ pressed }) => [
              styles.closeButton,
              { borderRadius: radii.sm },
              pressed && { backgroundColor: colors.bgHover },
            ]}
          >
            <X size={17} color={colors.textSecondary} strokeWidth={1.85} />
          </Pressable>
        ) : null}
      </View>
    ) : null;

  const drawerPanel = (
    <View
      testID={`${testID}-panel`}
      accessibilityLabel={title ?? 'App drawer'}
      {...(mode === 'overlay' ? gestureController.closePanResponder.panHandlers : {})}
      style={[
        styles.panel,
        {
          width: resolvedPanelWidth,
          backgroundColor: colors.bgSidebar,
          borderRightColor: colors.borderHairline,
          paddingBottom: layout.navigationMode === 'bottom-tabs' ? 0 : insets.bottom,
        },
        mode === 'overlay' && shadowTokenToStyle(shadows.shadowOverlay),
      ]}
    >
      {panelHeaderNode}
      <View style={styles.panelBody}>{drawerContent}</View>
    </View>
  );

  return (
    <View
      ref={setContainerNode}
      testID={testID}
      onLayout={handleContainerLayout}
      style={styles.root}
    >
      {mode === 'persistent' && isOpen ? drawerPanel : null}

      <View style={styles.mainContent}>
        {children}

        {enableEdgeSwipe && !isOpen ? (
          <View
            testID={`${testID}-edge-zone`}
            pointerEvents="box-none"
            style={styles.edgeZone}
            {...gestureController.edgePanResponder.panHandlers}
          />
        ) : null}
      </View>

      {mode === 'overlay' && isOpen ? (
        <View testID={`${testID}-overlay`} style={styles.overlayRoot}>
          {drawerPanel}
          <Pressable
            testID={`${testID}-backdrop`}
            onPress={() => setOpen(false)}
            accessibilityRole="button"
            accessibilityLabel="Close drawer"
            style={[styles.backdrop, { backgroundColor: colors.overlayScrim }]}
          />
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    minWidth: 0,
    minHeight: 0,
    flexDirection: 'row',
    position: 'relative',
  },
  mainContent: {
    flex: 1,
    minWidth: 0,
    minHeight: 0,
    position: 'relative',
  },
  edgeZone: {
    position: 'absolute',
    top: 0,
    left: 0,
    bottom: 0,
    width: APP_DRAWER_EDGE_SWIPE_WIDTH,
    zIndex: 10,
  },
  overlayRoot: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    zIndex: 30,
    flexDirection: 'row',
  },
  backdrop: {
    flex: 1,
    height: '100%',
  },
  panel: {
    height: '100%',
    borderRightWidth: 1,
    flexDirection: 'column',
    flexShrink: 0,
    zIndex: 31,
  },
  drawerHeader: {
    height: 46,
    borderBottomWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  drawerTitle: {
    flex: 1,
    minWidth: 0,
  },
  panelBody: {
    flex: 1,
    minHeight: 0,
  },
  toggleButton: {
    minWidth: designChromeMetrics.touchTargetMin,
    minHeight: designChromeMetrics.touchTargetMin,
    alignItems: 'center',
    justifyContent: 'center',
  },
  titleTrigger: {
    minHeight: designChromeMetrics.touchTargetMin,
    minWidth: designChromeMetrics.touchTargetMin,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 6,
    marginLeft: -6,
    flexShrink: 1,
  },
  titleTriggerLabel: {
    flexShrink: 1,
  },
  closeButton: {
    minWidth: designChromeMetrics.touchTargetMin,
    minHeight: designChromeMetrics.touchTargetMin,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
