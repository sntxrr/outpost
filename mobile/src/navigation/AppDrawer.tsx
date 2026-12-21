import * as Haptics from 'expo-haptics';
import { ChevronDown, ChevronUp, PanelLeft, PanelLeftClose, X } from 'lucide-react-native';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BackHandler,
  Pressable,
  StyleSheet,
  Text,
  View,
  type LayoutChangeEvent,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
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

import { useResponsiveLayout } from '../layout';
import { shadowTokenToStyle } from '../surfaces';
import { chromeMetrics as designChromeMetrics, useTheme } from '../theme';
import {
  DRAWER_CLOSE_SPRING_CONFIG,
  DRAWER_DOCK_SPRING_CONFIG,
  DRAWER_OPEN_SPRING_CONFIG,
  DRAWER_SWIPE_ACTIVE_OFFSET_X,
  DRAWER_SWIPE_COMMIT_DISTANCE,
  DRAWER_SWIPE_FAIL_OFFSET_Y,
  computeDockedDrawerWidth,
  computeDrawerDragProgress,
  computeDrawerScrimOpacity,
  computeDrawerSpringVelocity,
  computeDrawerTranslateX,
  resolveDrawerSwipeCommit,
} from './drawer-motion-math';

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
const SWIPE_COMMIT_DISTANCE_PT = DRAWER_SWIPE_COMMIT_DISTANCE;
const SWIPE_COMMIT_VELOCITY = 0.45;

/** Writes a shared value inside a worklet helper so React Compiler treats it as a call. */
function writeSV<T>(shared: SharedValue<T>, next: T): void {
  'worklet';
  shared.value = next;
}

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
  /** Optional explicit Reduced Motion override; defaults to `ReduceMotion.System`. */
  readonly reduceMotion?: boolean;
  readonly testID?: string;
}

/**
 * Shared responsive App Drawer primitive powered by Reanimated + RNGH:
 * - Phones (`<768pt`) and medium tablets (`768–1023pt`): interactive overlay drawer with
 *   left-edge swipe-to-open, pan-to-close, and progress-linked backdrop scrim.
 * - Wide tablets (`>=1024pt`): collapsible persistent sidebar with smooth docked width animation.
 * - Keeps primary workspace `children` in a single stable wrapper across open/close/mode transitions
 *   so phone drawer state and screens never unmount unexpectedly.
 */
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
  reduceMotion,
  testID = 'app-drawer',
}: AppDrawerProps) {
  const layout = useResponsiveLayout();
  const insets = useSafeAreaInsets();
  const { theme } = useTheme();
  const { colors, shadows, spacing, radii, typography } = theme;
  const reduceMotionMode = reduceMotion ? ReduceMotion.Always : ReduceMotion.System;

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

  const resolvedPanelWidth = layout.isPhone
    ? Math.min(Math.round(layout.windowWidth * 0.82), APP_DRAWER_PHONE_MAX_WIDTH)
    : drawerWidth;

  // Keep panel mounted while open, interactively dragged, or animating closed.
  const [renderedOpen, setRenderedOpen] = useState(isOpen);
  const [interactiveActive, setInteractiveActive] = useState(false);
  const [prevTrack, setPrevTrack] = useState<{ readonly isOpen: boolean; readonly mode: AppDrawerMode }>(
    () => ({ isOpen, mode }),
  );
  if (prevTrack.isOpen !== isOpen || prevTrack.mode !== mode) {
    const modeChanged = prevTrack.mode !== mode;
    setPrevTrack({ isOpen, mode });
    if (modeChanged) {
      setRenderedOpen(isOpen);
      setInteractiveActive(false);
    } else if (isOpen) {
      setRenderedOpen(true);
    }
  }

  const progressSV = useSharedValue(isOpen ? 1 : 0);
  const panelWidthSV = useSharedValue(resolvedPanelWidth);
  const containerHeightSV = useSharedValue(layout.windowHeight);
  const isPersistentSV = useSharedValue(mode === 'persistent');
  const isDraggingSV = useSharedValue(false);
  const edgeIgnoredSV = useSharedValue(false);
  const animTokenSV = useSharedValue(0);
  const isOpenSV = useSharedValue(isOpen);
  const interactiveActiveSV = useSharedValue(interactiveActive);
  // -1 = none, 0 = skip close spring, 1 = skip open spring
  const skipNextSpringSV = useSharedValue(-1);

  const lastSyncedRef = useRef<{ readonly isOpen: boolean; readonly mode: AppDrawerMode }>({
    isOpen,
    mode,
  });

  useEffect(() => {
    writeSV(isOpenSV, isOpen);
  }, [isOpen, isOpenSV]);

  useEffect(() => {
    writeSV(interactiveActiveSV, interactiveActive);
  }, [interactiveActive, interactiveActiveSV]);

  useEffect(() => {
    writeSV(panelWidthSV, resolvedPanelWidth);
  }, [panelWidthSV, resolvedPanelWidth]);

  useEffect(() => {
    writeSV(containerHeightSV, layout.windowHeight);
  }, [containerHeightSV, layout.windowHeight]);

  useEffect(() => {
    writeSV(isPersistentSV, mode === 'persistent');
  }, [isPersistentSV, mode]);

  const handleCloseSettled = useCallback(
    (token: number) => {
      if (animTokenSV.value !== token) {
        return;
      }
      if (!isOpenSV.value && !interactiveActiveSV.value) {
        setRenderedOpen(false);
      }
    },
    [animTokenSV, interactiveActiveSV, isOpenSV],
  );

  useEffect(() => {
    const prev = lastSyncedRef.current;
    if (prev.mode !== mode) {
      lastSyncedRef.current = { isOpen, mode };
      writeSV(skipNextSpringSV, -1);
      writeSV(animTokenSV, animTokenSV.value + 1);
      cancelAnimation(progressSV);
      writeSV(progressSV, isOpen ? 1 : 0);
      return;
    }
    if (prev.isOpen === isOpen) {
      return;
    }
    lastSyncedRef.current = { isOpen, mode };

    const expectedSkip = isOpen ? 1 : 0;
    // When a pan gesture already launched the spring carrying release velocity, don't clobber it.
    if (skipNextSpringSV.value === expectedSkip) {
      writeSV(skipNextSpringSV, -1);
      return;
    }
    writeSV(skipNextSpringSV, -1);

    const token = animTokenSV.value + 1;
    writeSV(animTokenSV, token);

    if (isOpen) {
      const springCfg =
        mode === 'persistent' ? DRAWER_DOCK_SPRING_CONFIG : DRAWER_OPEN_SPRING_CONFIG;
      writeSV(
        progressSV,
        withSpring(1, {
          ...springCfg,
          reduceMotion: reduceMotionMode,
        }),
      );
      return;
    }

    const springCfg =
      mode === 'persistent' ? DRAWER_DOCK_SPRING_CONFIG : DRAWER_CLOSE_SPRING_CONFIG;
    writeSV(
      progressSV,
      withSpring(
        0,
        {
          ...springCfg,
          reduceMotion: reduceMotionMode,
        },
        (finished) => {
          'worklet';
          if (finished) {
            scheduleOnRN(handleCloseSettled, token);
          }
        },
      ),
    );
  }, [animTokenSV, handleCloseSettled, isOpen, mode, progressSV, reduceMotionMode, skipNextSpringSV]);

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

  const handleContainerLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const h = event.nativeEvent.layout.height;
      if (h > 0) {
        writeSV(containerHeightSV, h);
      }
    },
    [containerHeightSV],
  );

  const beginInteractiveOpen = useCallback(() => {
    writeSV(animTokenSV, animTokenSV.value + 1);
    writeSV(interactiveActiveSV, true);
    setInteractiveActive(true);
    setRenderedOpen(true);
  }, [animTokenSV, interactiveActiveSV]);

  const commitInteractiveOpen = useCallback(() => {
    writeSV(interactiveActiveSV, false);
    setInteractiveActive(false);
    writeSV(skipNextSpringSV, 1);
    setOpen(true);
  }, [interactiveActiveSV, setOpen, skipNextSpringSV]);

  const finishInteractiveCancel = useCallback(() => {
    writeSV(interactiveActiveSV, false);
    setInteractiveActive(false);
    if (!isOpenSV.value) {
      setRenderedOpen(false);
    }
  }, [interactiveActiveSV, isOpenSV]);

  const commitInteractiveClose = useCallback(() => {
    writeSV(interactiveActiveSV, false);
    setInteractiveActive(false);
    writeSV(skipNextSpringSV, 0);
    setOpen(false);
  }, [interactiveActiveSV, setOpen, skipNextSpringSV]);

  const finishInteractiveCloseSettled = useCallback(
    (token: number) => {
      writeSV(interactiveActiveSV, false);
      setInteractiveActive(false);
      if (animTokenSV.value === token && !isOpenSV.value) {
        setRenderedOpen(false);
      }
    },
    [animTokenSV, interactiveActiveSV, isOpenSV],
  );

  const edgeOpenPan = useMemo(
    () =>
      Gesture.Pan()
        .withTestId(`${testID}-edge-pan`)
        .enabled(enableEdgeSwipe && !isOpen)
        .hitSlop({ left: 0, width: APP_DRAWER_EDGE_SWIPE_WIDTH })
        .activeOffsetX(DRAWER_SWIPE_ACTIVE_OFFSET_X)
        .failOffsetY([-DRAWER_SWIPE_FAIL_OFFSET_Y, DRAWER_SWIPE_FAIL_OFFSET_Y])
        .onStart((event) => {
          'worklet';
          if (
            containerHeightSV.value > 0 &&
            event.y > containerHeightSV.value - EDGE_SWIPE_BOTTOM_EXCLUSION_PT
          ) {
            writeSV(edgeIgnoredSV, true);
            return;
          }
          writeSV(edgeIgnoredSV, false);
          writeSV(isDraggingSV, true);
          cancelAnimation(progressSV);
          writeSV(progressSV, 0);
          scheduleOnRN(beginInteractiveOpen);
        })
        .onUpdate((event) => {
          'worklet';
          if (edgeIgnoredSV.value || !isDraggingSV.value) {
            return;
          }
          writeSV(
            progressSV,
            computeDrawerDragProgress({
              side: 'left',
              startProgress: 0,
              translationX: event.translationX,
              drawerWidth: panelWidthSV.value,
            }),
          );
        })
        .onEnd((event) => {
          'worklet';
          if (edgeIgnoredSV.value || !isDraggingSV.value) {
            return;
          }
          writeSV(isDraggingSV, false);
          const shouldOpen = resolveDrawerSwipeCommit({
            side: 'left',
            startOpen: false,
            translationX: event.translationX,
            velocityX: event.velocityX,
            drawerWidth: panelWidthSV.value,
          });
          const springVel = computeDrawerSpringVelocity(
            event.velocityX,
            panelWidthSV.value,
            'left',
          );
          if (shouldOpen) {
            const springCfg = isPersistentSV.value
              ? DRAWER_DOCK_SPRING_CONFIG
              : DRAWER_OPEN_SPRING_CONFIG;
            writeSV(
              progressSV,
              withSpring(1, {
                ...springCfg,
                velocity: springVel,
                reduceMotion: reduceMotionMode,
              }),
            );
            scheduleOnRN(commitInteractiveOpen);
          } else {
            const springCfg = isPersistentSV.value
              ? DRAWER_DOCK_SPRING_CONFIG
              : DRAWER_CLOSE_SPRING_CONFIG;
            writeSV(
              progressSV,
              withSpring(
                0,
                {
                  ...springCfg,
                  velocity: springVel,
                  reduceMotion: reduceMotionMode,
                },
                (finished) => {
                  'worklet';
                  if (finished) {
                    scheduleOnRN(finishInteractiveCancel);
                  }
                },
              ),
            );
          }
        })
        .onFinalize(() => {
          'worklet';
          if (isDraggingSV.value) {
            writeSV(isDraggingSV, false);
            writeSV(edgeIgnoredSV, false);
            writeSV(
              progressSV,
              withSpring(
                0,
                {
                  ...DRAWER_CLOSE_SPRING_CONFIG,
                  reduceMotion: reduceMotionMode,
                },
                (finished) => {
                  'worklet';
                  if (finished) {
                    scheduleOnRN(finishInteractiveCancel);
                  }
                },
              ),
            );
          } else {
            writeSV(edgeIgnoredSV, false);
          }
        }),
    [
      beginInteractiveOpen,
      commitInteractiveOpen,
      containerHeightSV,
      edgeIgnoredSV,
      enableEdgeSwipe,
      finishInteractiveCancel,
      isDraggingSV,
      isOpen,
      isPersistentSV,
      panelWidthSV,
      progressSV,
      reduceMotionMode,
      testID,
    ],
  );

  const launchInteractiveCloseSpring = useCallback(
    (springVel: number) => {
      const token = animTokenSV.value + 1;
      writeSV(animTokenSV, token);
      writeSV(isOpenSV, false);
      commitInteractiveClose();
      writeSV(
        progressSV,
        withSpring(
          0,
          {
            ...DRAWER_CLOSE_SPRING_CONFIG,
            velocity: springVel,
            reduceMotion: reduceMotionMode,
          },
          (finished) => {
            'worklet';
            if (finished) {
              scheduleOnRN(finishInteractiveCloseSettled, token);
            }
          },
        ),
      );
    },
    [
      animTokenSV,
      commitInteractiveClose,
      finishInteractiveCloseSettled,
      isOpenSV,
      progressSV,
      reduceMotionMode,
    ],
  );

  const overlayClosePan = useMemo(
    () =>
      Gesture.Pan()
        .withTestId(`${testID}-close-pan`)
        .enabled(mode === 'overlay' && isOpen)
        .activeOffsetX(-DRAWER_SWIPE_ACTIVE_OFFSET_X)
        .failOffsetY([-DRAWER_SWIPE_FAIL_OFFSET_Y, DRAWER_SWIPE_FAIL_OFFSET_Y])
        .onStart(() => {
          'worklet';
          writeSV(isDraggingSV, true);
          cancelAnimation(progressSV);
        })
        .onUpdate((event) => {
          'worklet';
          if (!isDraggingSV.value) {
            return;
          }
          writeSV(
            progressSV,
            computeDrawerDragProgress({
              side: 'left',
              startProgress: 1,
              translationX: event.translationX,
              drawerWidth: panelWidthSV.value,
            }),
          );
        })
        .onEnd((event) => {
          'worklet';
          if (!isDraggingSV.value) {
            return;
          }
          writeSV(isDraggingSV, false);
          const keepOpen = resolveDrawerSwipeCommit({
            side: 'left',
            startOpen: true,
            translationX: event.translationX,
            velocityX: event.velocityX,
            drawerWidth: panelWidthSV.value,
          });
          const springVel = computeDrawerSpringVelocity(
            event.velocityX,
            panelWidthSV.value,
            'left',
          );
          if (keepOpen) {
            writeSV(
              progressSV,
              withSpring(1, {
                ...DRAWER_OPEN_SPRING_CONFIG,
                velocity: springVel,
                reduceMotion: reduceMotionMode,
              }),
            );
          } else {
            scheduleOnRN(launchInteractiveCloseSpring, springVel);
          }
        })
        .onFinalize(() => {
          'worklet';
          if (isDraggingSV.value) {
            writeSV(isDraggingSV, false);
            writeSV(
              progressSV,
              withSpring(1, {
                ...DRAWER_OPEN_SPRING_CONFIG,
                reduceMotion: reduceMotionMode,
              }),
            );
          }
        }),
    [
      isDraggingSV,
      isOpen,
      launchInteractiveCloseSpring,
      mode,
      panelWidthSV,
      progressSV,
      reduceMotionMode,
      testID,
    ],
  );

  const overlayPanelAnimatedStyle = useAnimatedStyle(() => ({
    transform: [
      {
        translateX: computeDrawerTranslateX(progressSV.value, panelWidthSV.value, 'left'),
      },
    ],
  }));

  const backdropAnimatedStyle = useAnimatedStyle(() => ({
    opacity: computeDrawerScrimOpacity(progressSV.value),
  }));

  const dockedContainerAnimatedStyle = useAnimatedStyle(() => ({
    width: computeDockedDrawerWidth(progressSV.value, panelWidthSV.value),
  }));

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

  const isDrawerVisible = renderedOpen || interactiveActive;

  const drawerPanelContent = (
    <>
      {panelHeaderNode}
      <View style={styles.panelBody}>{drawerContent}</View>
    </>
  );

  const panelBaseStyle = {
    width: resolvedPanelWidth,
    backgroundColor: colors.bgSidebar,
    borderRightColor: colors.borderHairline,
    paddingBottom: layout.navigationMode === 'bottom-tabs' ? 0 : insets.bottom,
  };

  return (
    <View testID={testID} onLayout={handleContainerLayout} style={styles.root}>
      {mode === 'persistent' && isDrawerVisible ? (
        <Animated.View
          testID={`${testID}-docked-container`}
          style={[styles.dockedContainer, dockedContainerAnimatedStyle]}
        >
          <View
            testID={`${testID}-panel`}
            accessibilityLabel={title ?? 'App drawer'}
            style={[styles.panel, panelBaseStyle]}
          >
            {drawerPanelContent}
          </View>
        </Animated.View>
      ) : null}

      <GestureDetector gesture={edgeOpenPan}>
        <View style={styles.mainContent}>
          {children}

          {enableEdgeSwipe && !isOpen ? (
            <View
              testID={`${testID}-edge-zone`}
              pointerEvents="none"
              style={styles.edgeZone}
            />
          ) : null}
        </View>
      </GestureDetector>

      {mode === 'overlay' && isDrawerVisible ? (
        <GestureDetector gesture={overlayClosePan}>
          <View testID={`${testID}-overlay`} style={styles.overlayRoot}>
            <Animated.View
              pointerEvents={isOpen ? 'auto' : 'none'}
              style={[styles.backdropWrap, backdropAnimatedStyle]}
            >
              <Pressable
                testID={`${testID}-backdrop`}
                onPress={() => setOpen(false)}
                accessibilityRole="button"
                accessibilityLabel="Close drawer"
                style={[styles.backdrop, { backgroundColor: colors.overlayScrim }]}
              />
            </Animated.View>
            <Animated.View
              testID={`${testID}-panel`}
              accessibilityLabel={title ?? 'App drawer'}
              style={[
                styles.panel,
                styles.overlayPanel,
                panelBaseStyle,
                shadowTokenToStyle(shadows.shadowOverlay),
                overlayPanelAnimatedStyle,
              ]}
            >
              {drawerPanelContent}
            </Animated.View>
          </View>
        </GestureDetector>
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
  dockedContainer: {
    height: '100%',
    overflow: 'hidden',
    flexShrink: 0,
  },
  overlayRoot: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    zIndex: 30,
  },
  backdropWrap: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    zIndex: 30,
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
  overlayPanel: {
    position: 'absolute',
    top: 0,
    left: 0,
    bottom: 0,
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
