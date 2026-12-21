import * as Haptics from 'expo-haptics';
import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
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
  cancelAnimation,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
} from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';

import { useTheme } from '../theme';
import {
  SWIPE_DEFAULT_ACTION_WIDTH,
  SWIPE_DEFAULT_ROW_WIDTH,
  SWIPE_FAIL_OFFSET_Y,
  SWIPE_LEFT_BEZEL_EXCLUSION,
  SWIPE_SPRING_CONFIG,
  computeSwipeDragStep,
  isTouchInLeftBezel,
  resolvePanActiveOffsetX,
  resolvePanHitSlop,
  resolveSwipeRelease,
  type SwipeSide,
} from './swipeable-row-math';

export type SwipeActionTone = 'danger' | 'warn' | 'accent' | 'neutral';

export type SwipeableExternalGesture = Parameters<
  ReturnType<typeof Gesture.Pan>['simultaneousWithExternalGesture']
>[number];

export interface SwipeableRowAction {
  readonly key: string;
  readonly label: string;
  /** Shorter label shown inside multi-button reveal trays. Defaults to `label`. */
  readonly shortLabel?: string;
  readonly tone?: SwipeActionTone;
  readonly backgroundColor?: string;
  readonly foregroundColor?: string;
  readonly icon: (color: string) => React.ReactNode;
  readonly disabled?: boolean;
  readonly accessibilityLabel?: string;
  readonly testID?: string;
  readonly commitTestID?: string;
  readonly onPress: () => void;
}

export interface SwipeableRowProps {
  readonly children: React.ReactNode;
  /**
   * Actions revealed when swiping left (anchored on the right edge), listed inner to outer.
   * The full-swipe primary is index 0 unless `fullSwipeLeftTarget` is `'outer-edge'`.
   */
  readonly leftActions?: readonly SwipeableRowAction[];
  /** Actions revealed when swiping right (anchored on the left edge). Index 0 is the full-swipe primary action. */
  readonly rightActions?: readonly SwipeableRowAction[];
  /** Width in points of each tray action button (default 68pt). */
  readonly actionWidth?: number;
  /** Allow full-swipe commit of the left primary action (default true). */
  readonly enableFullSwipeLeft?: boolean;
  /**
   * Which left action a full swipe commits:
   * - `'first'` (default): `leftActions[0]`, the action next to the row content (Email's primary).
   * - `'outer-edge'`: the last action, sitting on the row's outer right edge (Tasks' Delete beside
   *   Snooze). Past the open tray the outer action stretches to fill the gap, so what is shown is
   *   what commits.
   */
  readonly fullSwipeLeftTarget?: 'first' | 'outer-edge';
  /** Allow full-swipe commit of `rightActions[0]` (default true). */
  readonly enableFullSwipeRight?: boolean;
  /** Controlled resting open side (`'left' | 'right' | null`) for list coordination and scroll dismissal. */
  readonly openSide?: SwipeSide | null;
  /** Called whenever the resting open side changes (gesture open/close, tap-to-close, or action fired). */
  readonly onOpenSideChange?: (side: SwipeSide | null) => void;
  /** Enable/disable swipe gestures (e.g. disabled in multi-select mode). Defaults to true. */
  readonly enabled?: boolean;
  /** Outer-left bezel width (pt) excluded natively via `hitSlop` for AppDrawer / Android Back (default 20pt). */
  readonly leftBezelExclusion?: number;
  /** External RNGH gesture(s) allowed to recognize simultaneously with row swipe (e.g. Tasks/Workbench drag). */
  readonly simultaneousWithExternalGesture?:
    | SwipeableExternalGesture
    | readonly SwipeableExternalGesture[];
  /** External RNGH gesture(s) blocked while row swipe is active. */
  readonly blocksExternalGesture?:
    | SwipeableExternalGesture
    | readonly SwipeableExternalGesture[];
  /**
   * True while the row is lifted for long-press drag reordering. Lets the lifted row (its
   * translate, scale and shadow) draw outside the row bounds instead of being clipped, and
   * raises it above its neighbors.
   */
  readonly dragLifted?: boolean;
  readonly containerStyle?: StyleProp<ViewStyle>;
  readonly foregroundStyle?: StyleProp<ViewStyle>;
  readonly testID?: string;
  readonly trayTestID?: string;
  readonly foregroundTestID?: string;
  readonly panTestID?: string;
}

function sideToNum(side: SwipeSide | null): number {
  'worklet';
  if (side === 'left') {
    return -1;
  }
  if (side === 'right') {
    return 1;
  }
  return 0;
}

function toExternalGestureArray(
  input: SwipeableExternalGesture | readonly SwipeableExternalGesture[] | undefined,
): readonly SwipeableExternalGesture[] {
  if (!input) {
    return [];
  }
  return Array.isArray(input)
    ? (input as readonly SwipeableExternalGesture[])
    : [input as SwipeableExternalGesture];
}

/**
 * Shared UI-thread bouncy swipeable list row built on `react-native-gesture-handler`
 * (`Gesture.Pan`) and `react-native-reanimated` (`useSharedValue` / `withSpring` worklets).
 *
 * Used by Email rows, Draft rows, Tasks List rows, and tablet Workbench rows:
 * - Underdamped iOS Mail-style spring physics (`overshootClamping: false`) with release velocity.
 * - Proportional full-swipe commit threshold strictly past open tray width (`max(trayWidth + 72, 62% row)`).
 * - Strict closing-direction guard so dragging an open tray back toward closed can never fire Delete/Archive.
 * - Left full swipe commits `leftActions[0]` or, with `fullSwipeLeftTarget="outer-edge"`, the outer-edge
 *   action (Tasks' Delete), with an armed haptic and a light commit haptic.
 * - `dragLifted` stops the row clipping its own lifted drag-reorder shadow and translation.
 * - Native ~20pt outer-left bezel exclusion via `hitSlop` so `AppDrawer` and Android Back stay intact.
 * - External gesture composition props (`simultaneousWithExternalGesture` / `blocksExternalGesture`)
 *   for long-press-drag coexistence in Tasks and Workbench.
 */
export const SwipeableRow = memo(function SwipeableRow({
  children,
  leftActions = [],
  rightActions = [],
  actionWidth = SWIPE_DEFAULT_ACTION_WIDTH,
  enableFullSwipeLeft = true,
  enableFullSwipeRight = true,
  fullSwipeLeftTarget = 'first',
  openSide,
  onOpenSideChange,
  enabled = true,
  leftBezelExclusion = SWIPE_LEFT_BEZEL_EXCLUSION,
  simultaneousWithExternalGesture,
  blocksExternalGesture,
  dragLifted = false,
  containerStyle,
  foregroundStyle,
  testID,
  trayTestID,
  foregroundTestID,
  panTestID,
}: SwipeableRowProps) {
  const { theme } = useTheme();
  const { colors, typography } = theme;

  const isControlled = openSide !== undefined;
  const [internalOpenSide, setInternalOpenSide] = useState<SwipeSide | null>(openSide ?? null);
  const effectiveOpenSide: SwipeSide | null = isControlled ? openSide : internalOpenSide;

  const leftTrayWidth = leftActions.length * actionWidth;
  const rightTrayWidth = rightActions.length * actionWidth;
  const restingOffset =
    effectiveOpenSide === 'left'
      ? -leftTrayWidth
      : effectiveOpenSide === 'right'
        ? rightTrayWidth
        : 0;

  const leftPrimaryIndex = fullSwipeLeftTarget === 'outer-edge' ? leftActions.length - 1 : 0;
  const leftPrimary = leftActions[leftPrimaryIndex] ?? null;
  const leftOuterEdgeLayout = fullSwipeLeftTarget === 'outer-edge' && leftActions.length > 1;
  const rightPrimary = rightActions[0] ?? null;
  const canFullSwipeLeft = enableFullSwipeLeft && leftPrimary !== null && !leftPrimary.disabled;
  const canFullSwipeRight =
    enableFullSwipeRight && rightPrimary !== null && !rightPrimary.disabled;

  const [activeSide, setActiveSide] = useState<SwipeSide | null>(effectiveOpenSide);
  const [commitArmedSide, setCommitArmedSide] = useState<SwipeSide | null>(null);

  const translateX = useSharedValue(restingOffset);
  const startOffsetSV = useSharedValue(restingOffset);
  const rowWidthSV = useSharedValue(SWIPE_DEFAULT_ROW_WIDTH);
  const isDraggingSV = useSharedValue(false);
  const activeSideSV = useSharedValue(sideToNum(effectiveOpenSide));
  const armedSideSV = useSharedValue(0);
  const gestureBlockedSV = useSharedValue(false);

  // Track the last resting state already animated by a gesture or local action so controlled
  // re-renders do not clobber an in-flight velocity-carrying spring.
  const lastSettledOpenSideRef = useRef<SwipeSide | null>(effectiveOpenSide);
  const lastSettledOffsetRef = useRef<number>(restingOffset);

  const leftPrimaryRef = useRef<SwipeableRowAction | null>(leftPrimary);
  const rightPrimaryRef = useRef<SwipeableRowAction | null>(rightPrimary);
  const onOpenSideChangeRef = useRef(onOpenSideChange);
  leftPrimaryRef.current = leftPrimary;
  rightPrimaryRef.current = rightPrimary;
  onOpenSideChangeRef.current = onOpenSideChange;

  const handleActiveSideChange = useCallback((nextSide: SwipeSide | null) => {
    setActiveSide(nextSide);
  }, []);

  const handleArmedSideChange = useCallback((nextArmed: SwipeSide | null) => {
    setCommitArmedSide(nextArmed);
    if (nextArmed !== null) {
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => undefined);
    }
  }, []);

  const handleSettleOpenSide = useCallback(
    (nextSide: SwipeSide | null, targetOffset: number) => {
      lastSettledOpenSideRef.current = nextSide;
      lastSettledOffsetRef.current = targetOffset;
      if (!isControlled) {
        setInternalOpenSide(nextSide);
      }
      onOpenSideChangeRef.current?.(nextSide);
    },
    [isControlled],
  );

  const handleCommitSide = useCallback(
    (side: SwipeSide) => {
      lastSettledOpenSideRef.current = null;
      lastSettledOffsetRef.current = 0;
      setCommitArmedSide(null);
      if (!isControlled) {
        setInternalOpenSide(null);
      }
      onOpenSideChangeRef.current?.(null);

      const primary = side === 'left' ? leftPrimaryRef.current : rightPrimaryRef.current;
      if (!primary || primary.disabled) {
        return;
      }
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined);
      primary.onPress();
    },
    [isControlled],
  );

  const closeRow = useCallback(() => {
    setCommitArmedSide(null);
    armedSideSV.value = 0;
    lastSettledOpenSideRef.current = null;
    lastSettledOffsetRef.current = 0;
    if (!isControlled) {
      setInternalOpenSide(null);
    }
    onOpenSideChangeRef.current?.(null);
    translateX.value = withSpring(0, SWIPE_SPRING_CONFIG, (finished) => {
      'worklet';
      if (finished && !isDraggingSV.value) {
        activeSideSV.value = 0;
        scheduleOnRN(handleActiveSideChange, null);
      }
    });
  }, [
    activeSideSV,
    armedSideSV,
    handleActiveSideChange,
    isControlled,
    isDraggingSV,
    translateX,
  ]);

  const triggerAction = useCallback(
    (action: SwipeableRowAction) => {
      if (action.disabled) {
        return;
      }
      closeRow();
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined);
      action.onPress();
    },
    [closeRow],
  );

  // Sync external controlled `openSide` changes (e.g. another row opened or list scrolled).
  useEffect(() => {
    if (
      lastSettledOpenSideRef.current === effectiveOpenSide &&
      lastSettledOffsetRef.current === restingOffset &&
      (effectiveOpenSide === null || activeSide === effectiveOpenSide)
    ) {
      return;
    }
    lastSettledOpenSideRef.current = effectiveOpenSide;
    lastSettledOffsetRef.current = restingOffset;

    if (isDraggingSV.value) {
      return;
    }

    if (effectiveOpenSide !== null) {
      activeSideSV.value = sideToNum(effectiveOpenSide);
      setActiveSide(effectiveOpenSide);
    }
    armedSideSV.value = 0;
    setCommitArmedSide(null);

    const target = restingOffset;
    translateX.value = withSpring(target, SWIPE_SPRING_CONFIG, (finished) => {
      'worklet';
      if (finished && target === 0 && !isDraggingSV.value) {
        activeSideSV.value = 0;
        scheduleOnRN(handleActiveSideChange, null);
      }
    });
  }, [
    activeSide,
    activeSideSV,
    armedSideSV,
    effectiveOpenSide,
    handleActiveSideChange,
    isDraggingSV,
    restingOffset,
    translateX,
  ]);

  const handleLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const measured = event.nativeEvent.layout.width;
      if (measured > 0) {
        rowWidthSV.value = measured;
      }
    },
    [rowWidthSV],
  );

  const hasLeftActions = leftActions.length > 0;
  const hasRightActions = rightActions.length > 0;
  const gestureEnabled = enabled && (hasLeftActions || hasRightActions);
  const resolvedPanTestID = panTestID ?? (testID ? `${testID}-pan` : undefined);

  const panGesture = useMemo(() => {
    const pan = Gesture.Pan()
      .enabled(gestureEnabled)
      .activeOffsetX(resolvePanActiveOffsetX(hasLeftActions, hasRightActions, effectiveOpenSide))
      .failOffsetY([-SWIPE_FAIL_OFFSET_Y, SWIPE_FAIL_OFFSET_Y]);

    const hitSlop = resolvePanHitSlop(leftBezelExclusion);
    if (hitSlop) {
      pan.hitSlop(hitSlop);
    }

    if (resolvedPanTestID) {
      pan.withTestId(resolvedPanTestID);
    }

    const simultaneousList = toExternalGestureArray(simultaneousWithExternalGesture);
    if (simultaneousList.length > 0) {
      pan.simultaneousWithExternalGesture(...simultaneousList);
    }

    const blocksList = toExternalGestureArray(blocksExternalGesture);
    if (blocksList.length > 0) {
      pan.blocksExternalGesture(...blocksList);
    }

    pan
      .onBegin((event) => {
        'worklet';
        // Defense-in-depth alongside native `hitSlop`: ignore touches inside the left bezel
        // when the row is closed so AppDrawer and Android Back always win cleanly.
        gestureBlockedSV.value =
          Math.abs(translateX.value) < 1 && isTouchInLeftBezel(event.x, leftBezelExclusion);
      })
      .onStart(() => {
        'worklet';
        if (gestureBlockedSV.value) {
          return;
        }
        isDraggingSV.value = true;
        cancelAnimation(translateX);
        startOffsetSV.value = translateX.value;
      })
      .onUpdate((event) => {
        'worklet';
        if (gestureBlockedSV.value || !isDraggingSV.value) {
          return;
        }
        const step = computeSwipeDragStep({
          startOffset: startOffsetSV.value,
          translationX: event.translationX,
          velocityX: event.velocityX,
          leftTrayWidth,
          rightTrayWidth,
          rowWidth: rowWidthSV.value,
          canFullSwipeLeft,
          canFullSwipeRight,
        });

        translateX.value = step.visualOffset;

        const nextSideNum = sideToNum(step.activeSide);
        if (nextSideNum !== activeSideSV.value) {
          activeSideSV.value = nextSideNum;
          scheduleOnRN(handleActiveSideChange, step.activeSide);
        }

        const nextArmedNum = sideToNum(step.armedSide);
        if (nextArmedNum !== armedSideSV.value) {
          armedSideSV.value = nextArmedNum;
          scheduleOnRN(handleArmedSideChange, step.armedSide);
        }
      })
      .onEnd((event, success) => {
        'worklet';
        if (gestureBlockedSV.value || !isDraggingSV.value) {
          gestureBlockedSV.value = false;
          return;
        }
        isDraggingSV.value = false;

        if (armedSideSV.value !== 0) {
          armedSideSV.value = 0;
          scheduleOnRN(handleArmedSideChange, null);
        }

        // Cancelled gestures (incoming call, Notification Center, app backgrounded,
        // competing gesture takeover) arrive with `success === false`: never commit,
        // spring cleanly back to the resting position.
        if (!success) {
          const fallback = restingOffset;
          translateX.value = withSpring(fallback, SWIPE_SPRING_CONFIG, (finished) => {
            'worklet';
            if (finished && fallback === 0 && !isDraggingSV.value) {
              activeSideSV.value = 0;
              scheduleOnRN(handleActiveSideChange, null);
            }
          });
          return;
        }

        const release = resolveSwipeRelease({
          startOffset: startOffsetSV.value,
          translationX: event.translationX,
          velocityX: event.velocityX,
          leftTrayWidth,
          rightTrayWidth,
          rowWidth: rowWidthSV.value,
          canFullSwipeLeft,
          canFullSwipeRight,
        });

        const target = release.targetOffset;

        if (release.outcome === 'commit' && release.commitSide !== null) {
          // Do not feed outward swipe velocity into the return-to-0 spring after commit,
          // and clamp overshoot so the row settles crisply without flashing the opposite edge.
          translateX.value = withSpring(
            0,
            {
              ...SWIPE_SPRING_CONFIG,
              velocity: 0,
              overshootClamping: true,
            },
            (finished) => {
              'worklet';
              if (finished && !isDraggingSV.value) {
                activeSideSV.value = 0;
                scheduleOnRN(handleActiveSideChange, null);
              }
            },
          );
          scheduleOnRN(handleCommitSide, release.commitSide);
          return;
        }

        const springConfig = {
          ...SWIPE_SPRING_CONFIG,
          velocity: event.velocityX,
        };

        if (release.nextOpenSide !== null) {
          const nextNum = sideToNum(release.nextOpenSide);
          if (nextNum !== activeSideSV.value) {
            activeSideSV.value = nextNum;
            scheduleOnRN(handleActiveSideChange, release.nextOpenSide);
          }
        }

        translateX.value = withSpring(target, springConfig, (finished) => {
          'worklet';
          if (finished && target === 0 && !isDraggingSV.value) {
            activeSideSV.value = 0;
            scheduleOnRN(handleActiveSideChange, null);
          }
        });
        scheduleOnRN(handleSettleOpenSide, release.nextOpenSide, target);
      })
      .onFinalize(() => {
        'worklet';
        gestureBlockedSV.value = false;
        if (!isDraggingSV.value) {
          return;
        }
        // Gesture was interrupted/cancelled before `onEnd`: spring back cleanly to resting state.
        isDraggingSV.value = false;
        if (armedSideSV.value !== 0) {
          armedSideSV.value = 0;
          scheduleOnRN(handleArmedSideChange, null);
        }
        const fallback = restingOffset;
        translateX.value = withSpring(fallback, SWIPE_SPRING_CONFIG, (finished) => {
          'worklet';
          if (finished && fallback === 0 && !isDraggingSV.value) {
            activeSideSV.value = 0;
            scheduleOnRN(handleActiveSideChange, null);
          }
        });
      });

    return pan;
  }, [
    activeSideSV,
    armedSideSV,
    blocksExternalGesture,
    canFullSwipeLeft,
    canFullSwipeRight,
    effectiveOpenSide,
    gestureBlockedSV,
    gestureEnabled,
    handleActiveSideChange,
    handleArmedSideChange,
    handleCommitSide,
    handleSettleOpenSide,
    hasLeftActions,
    hasRightActions,
    isDraggingSV,
    leftBezelExclusion,
    leftTrayWidth,
    resolvedPanTestID,
    restingOffset,
    rightTrayWidth,
    rowWidthSV,
    simultaneousWithExternalGesture,
    startOffsetSV,
    translateX,
  ]);

  const foregroundAnimatedStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: translateX.value }],
  }));

  // Hide the tray on the UI thread if an underdamped closing spring briefly
  // overshoots past 0 to the opposite side, preventing wrong-side color flash.
  const trayAnimatedStyle = useAnimatedStyle(() => {
    const x = translateX.value;
    const side = activeSideSV.value;
    const onMatchingSide = (side === -1 && x < -0.5) || (side === 1 && x > 0.5);
    return {
      opacity: onMatchingSide ? 1 : 0,
    };
  });

  const resolveActionColors = useCallback(
    (action: SwipeableRowAction) => {
      if (action.backgroundColor && action.foregroundColor) {
        return { bg: action.backgroundColor, fg: action.foregroundColor };
      }
      switch (action.tone ?? 'neutral') {
        case 'danger':
          return {
            bg: action.backgroundColor ?? colors.statusErr,
            fg: action.foregroundColor ?? colors.accentFg,
          };
        case 'warn':
          return {
            bg: action.backgroundColor ?? colors.statusWarn,
            fg: action.foregroundColor ?? colors.accentFg,
          };
        case 'accent':
          return {
            bg: action.backgroundColor ?? colors.accent,
            fg: action.foregroundColor ?? colors.accentFg,
          };
        default:
          return {
            bg: action.backgroundColor ?? colors.bgSubtle,
            fg: action.foregroundColor ?? colors.textPrimary,
          };
      }
    },
    [colors.accent, colors.accentFg, colors.bgSubtle, colors.statusErr, colors.statusWarn, colors.textPrimary],
  );

  // In outer-edge mode the left tray hugs the revealed area exactly, so the outer primary
  // action (flex-grown) stretches to fill any over-drag instead of the inner action.
  const leftTrayRevealStyle = useAnimatedStyle(() => ({
    width: Math.max(0, -translateX.value),
  }));

  const visibleActions = activeSide === 'left' ? leftActions : rightActions;
  const useOuterEdgeTray = activeSide === 'left' && leftOuterEdgeLayout;
  const edgeFillAction =
    activeSide === 'left'
      ? useOuterEdgeTray
        ? leftPrimary
        : leftActions[0]
      : activeSide === 'right'
        ? rightActions[rightActions.length - 1]
        : undefined;
  const backdropFillColor = edgeFillAction ? resolveActionColors(edgeFillAction).bg : undefined;

  return (
    <View
      testID={testID}
      onLayout={handleLayout}
      style={[styles.container, containerStyle, dragLifted ? styles.containerLifted : null]}
    >
      {activeSide !== null && visibleActions.length > 0 ? (
        <Animated.View
          testID={trayTestID}
          style={[
            styles.trayBackdrop,
            activeSide === 'left' ? styles.trayRightAligned : styles.trayLeftAligned,
            useOuterEdgeTray ? [styles.trayOuterEdge, leftTrayRevealStyle] : null,
            backdropFillColor ? { backgroundColor: backdropFillColor } : null,
            trayAnimatedStyle,
          ]}
        >
          {commitArmedSide !== null ? (
            (() => {
              const primary = commitArmedSide === 'left' ? leftPrimary : rightPrimary;
              if (!primary) {
                return null;
              }
              const palette = resolveActionColors(primary);
              return (
                <View
                  testID={primary.commitTestID}
                  style={[
                    styles.trayCommitFill,
                    commitArmedSide === 'left' ? styles.trayCommitRight : styles.trayCommitLeft,
                    {
                      backgroundColor: palette.bg,
                      opacity: primary.disabled ? 0.45 : 1,
                    },
                  ]}
                >
                  {primary.icon(palette.fg)}
                  <Text
                    numberOfLines={1}
                    style={[typography.secondary, styles.trayCommitLabel, { color: palette.fg }]}
                  >
                    {primary.label}
                  </Text>
                </View>
              );
            })()
          ) : (
            visibleActions.map((action, index) => {
              const palette = resolveActionColors(action);
              const sizing = useOuterEdgeTray
                ? index === leftPrimaryIndex
                  ? styles.trayActionOuterPrimary
                  : styles.trayActionOuterSecondary
                : { width: actionWidth };
              return (
                <Pressable
                  key={action.key}
                  testID={action.testID}
                  disabled={action.disabled}
                  onPress={() => triggerAction(action)}
                  accessibilityRole="button"
                  accessibilityLabel={action.accessibilityLabel ?? action.label}
                  accessibilityState={{ disabled: Boolean(action.disabled) }}
                  style={[
                    styles.trayAction,
                    sizing,
                    useOuterEdgeTray ? { flexBasis: actionWidth } : null,
                    {
                      backgroundColor: palette.bg,
                      opacity: action.disabled ? 0.45 : 1,
                    },
                  ]}
                >
                  {action.icon(palette.fg)}
                  <Text
                    numberOfLines={1}
                    style={[typography.micro, styles.trayLabel, { color: palette.fg }]}
                  >
                    {action.shortLabel ?? action.label}
                  </Text>
                </Pressable>
              );
            })
          )}
        </Animated.View>
      ) : null}

      <GestureDetector gesture={panGesture}>
        <Animated.View
          testID={foregroundTestID}
          style={[styles.foreground, foregroundStyle, foregroundAnimatedStyle]}
        >
          {children}
          {effectiveOpenSide !== null && commitArmedSide === null ? (
            <Pressable
              testID={testID ? `${testID}-close-overlay` : undefined}
              accessibilityRole="button"
              accessibilityLabel="Close swipe actions"
              onPress={closeRow}
              style={StyleSheet.absoluteFill}
            />
          ) : null}
        </Animated.View>
      </GestureDetector>
    </View>
  );
});

const styles = StyleSheet.create({
  container: {
    position: 'relative',
    overflow: 'hidden',
  },
  containerLifted: {
    overflow: 'visible',
    zIndex: 50,
  },
  foreground: {
    position: 'relative',
  },
  trayBackdrop: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    flexDirection: 'row',
    alignItems: 'stretch',
  },
  trayRightAligned: {
    justifyContent: 'flex-end',
  },
  trayOuterEdge: {
    left: undefined,
    overflow: 'hidden',
  },
  trayLeftAligned: {
    justifyContent: 'flex-start',
  },
  trayActionOuterPrimary: {
    flexGrow: 1,
    flexShrink: 1,
    minWidth: 0,
  },
  trayActionOuterSecondary: {
    flexGrow: 0,
    flexShrink: 1,
    minWidth: 0,
  },
  trayAction: {
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
    paddingHorizontal: 6,
  },
  trayCommitFill: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 22,
  },
  trayCommitRight: {
    justifyContent: 'flex-end',
  },
  trayCommitLeft: {
    justifyContent: 'flex-start',
  },
  trayCommitLabel: {
    fontWeight: '600',
  },
  trayLabel: {
    fontWeight: '600',
    textAlign: 'center',
  },
});
