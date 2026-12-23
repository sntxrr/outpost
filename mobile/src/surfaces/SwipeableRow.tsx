import * as Haptics from 'expo-haptics';
import React, {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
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
  ReduceMotion,
  cancelAnimation,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  type SharedValue,
} from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';

import { useTheme } from '../theme';
import {
  SWIPE_ACTIVE_OFFSET_X,
  SWIPE_DEFAULT_ACTION_WIDTH,
  SWIPE_DEFAULT_ROW_WIDTH,
  SWIPE_FAIL_OFFSET_Y,
  SWIPE_LEFT_BEZEL_EXCLUSION,
  SWIPE_REMOVE_COLLAPSE_SPRING_CONFIG,
  SWIPE_REMOVE_EXIT_SPRING_CONFIG,
  SWIPE_SPRING_CONFIG,
  computeRemovingExitTarget,
  computeSwipeDragStep,
  isTouchInLeftBezel,
  resolvePanHitSlop,
  resolveSwipeActionKind,
  resolveSwipeRelease,
  type SwipeActionKind,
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
  /**
   * Lifecycle behavior when executed (defaults to `'in-place'`):
   * - `'removing'`: slides row off-screen carrying release velocity and collapses row height
   *   to `0` via critically damped spring before invoking `onPress`. Callers must only mark
   *   actions `'removing'` when executing them removes the row from the current list (e.g.
   *   Delete, Archive from Inbox — not Archive in All Mail). If removal is cancelled or fails,
   *   return `false` or a Promise resolving to `false` / rejecting so the row restores
   *   automatically; if a mounted row must be restored later (e.g. Undo or cell reuse),
   *   update `resetKey` or call `ref.current.restore()`.
   * - `'in-place'`: returns row calmly to `0` via critically damped spring and invokes `onPress`.
   */
  readonly kind?: SwipeActionKind;
  readonly backgroundColor?: string;
  readonly foregroundColor?: string;
  readonly icon: (color: string) => React.ReactNode;
  readonly disabled?: boolean;
  readonly accessibilityLabel?: string;
  readonly testID?: string;
  readonly commitTestID?: string;
  readonly onPress: () => void | boolean | Promise<void | boolean>;
}

export interface SwipeableRowHandle {
  /** Smoothly restores a collapsed/removing row back to its uncollapsed resting state. */
  readonly restore: () => void;
  /** Smoothly closes an open swipe action tray back to resting position `0`. */
  readonly close: () => void;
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
  /** Optional explicit Reduced Motion override; defaults to `ReduceMotion.System`. */
  readonly reduceMotion?: boolean;
  /**
   * Optional identity/version key for recycled or kept-mounted rows (e.g. item ID or Undo
   * restore counter). Whenever `resetKey` changes, any in-flight or completed removing/collapse
   * state resets immediately so the row returns to its uncollapsed resting state.
   */
  readonly resetKey?: string | number;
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

interface RemovingAnimationTargets {
  readonly translateX: SharedValue<number>;
  readonly rowHeightSV: SharedValue<number>;
  readonly collapseHeightSV: SharedValue<number>;
  readonly collapseActiveSV: SharedValue<boolean>;
  readonly activeRemovalTokenSV: SharedValue<number>;
  readonly mountedSV: SharedValue<boolean>;
}

/**
 * Module-level UI-thread worklet driving Phase 1 (velocity-carrying off-screen exit)
 * followed by Phase 2 (critically damped height collapse to `0`) before notifying JS.
 */
function runRemovingExitAndCollapse(
  targets: RemovingAnimationTargets,
  token: number,
  exitTarget: number,
  exitVelocity: number,
  reduceMotionMode: ReduceMotion,
  onComplete: (completedToken: number) => void,
  onInterrupted: (interruptedToken: number) => void,
): void {
  'worklet';
  const {
    translateX,
    rowHeightSV,
    collapseHeightSV,
    collapseActiveSV,
    activeRemovalTokenSV,
    mountedSV,
  } = targets;

  translateX.value = withSpring(
    exitTarget,
    {
      ...SWIPE_REMOVE_EXIT_SPRING_CONFIG,
      velocity: exitVelocity,
      reduceMotion: reduceMotionMode,
    },
    (exitFinished) => {
      'worklet';
      if (!mountedSV.value || activeRemovalTokenSV.value !== token) {
        return;
      }
      if (!exitFinished) {
        scheduleOnRN(onInterrupted, token);
        return;
      }
      const measuredHeight = rowHeightSV.value;
      if (measuredHeight > 0) {
        collapseHeightSV.value = measuredHeight;
        collapseActiveSV.value = true;
        collapseHeightSV.value = withSpring(
          0,
          {
            ...SWIPE_REMOVE_COLLAPSE_SPRING_CONFIG,
            reduceMotion: reduceMotionMode,
          },
          (collapseFinished) => {
            'worklet';
            if (!mountedSV.value || activeRemovalTokenSV.value !== token) {
              return;
            }
            if (!collapseFinished) {
              scheduleOnRN(onInterrupted, token);
              return;
            }
            scheduleOnRN(onComplete, token);
          },
        );
      } else {
        scheduleOnRN(onComplete, token);
      }
    },
  );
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
 * Shared UI-thread swipeable list row built on `react-native-gesture-handler`
 * (`Gesture.Pan`) and `react-native-reanimated` (`useSharedValue` / `withSpring` worklets).
 *
 * Used by Email rows, Draft rows, Tasks List rows, Notes rows, Drive rows, and tablet Workbench rows:
 * - Calm critically damped Fluid Interfaces spring physics (`overshootClamping: true`) honoring Reduce Motion.
 * - `'removing'` actions (Delete, Archive, Complete-and-remove) carry swipe release velocity off-screen
 *   and collapse row height to `0` before invoking `onPress`, with cancellation/unmount/double-trigger guards.
 * - `'in-place'` actions (Pin, Mark Read, Snooze) trigger a threshold detent haptic and calm spring return.
 * - Proportional full-swipe commit threshold strictly past open tray width (`max(trayWidth + 72, 62% row)`).
 * - Strict closing-direction guard so dragging an open tray back toward closed can never fire Delete/Archive.
 * - Left full swipe commits `leftActions[0]` or, with `fullSwipeLeftTarget="outer-edge"`, the outer-edge
 *   action (Tasks' Delete), with an armed detent haptic and a light commit haptic.
 * - `dragLifted` stops the row clipping its own lifted drag-reorder shadow and translation.
 * - Native ~20pt outer-left bezel exclusion via `hitSlop` so `AppDrawer` and Android Back stay intact.
 * - External gesture composition props (`simultaneousWithExternalGesture` / `blocksExternalGesture`)
 *   for long-press-drag coexistence in Tasks and Workbench.
 */
export const SwipeableRow = memo(
  forwardRef<SwipeableRowHandle, SwipeableRowProps>(function SwipeableRow(
    {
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
      reduceMotion,
      resetKey,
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
    },
    ref,
  ) {
  const { theme } = useTheme();
  const { colors, typography } = theme;
  const reduceMotionMode = reduceMotion ? ReduceMotion.Always : ReduceMotion.System;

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
  const leftPrimaryKind: SwipeActionKind = resolveSwipeActionKind(leftPrimary?.kind);
  const rightPrimaryKind: SwipeActionKind = resolveSwipeActionKind(rightPrimary?.kind);

  const [activeSide, setActiveSide] = useState<SwipeSide | null>(effectiveOpenSide);
  const [commitArmedSide, setCommitArmedSide] = useState<SwipeSide | null>(null);
  const [removingDisplay, setRemovingDisplay] = useState<{
    readonly side: SwipeSide;
    readonly action: SwipeableRowAction;
  } | null>(null);
  // Tracks whether a removing collapse/restore is in flight so `dragLifted` stays clipped
  // while collapsing; `containerAnimatedStyle` itself stays unconditionally attached.
  const [collapsePhase, setCollapsePhase] = useState<'idle' | 'active' | 'collapsed'>('idle');

  const translateX = useSharedValue(restingOffset);
  const startOffsetSV = useSharedValue(restingOffset);
  const rowWidthSV = useSharedValue(SWIPE_DEFAULT_ROW_WIDTH);
  const rowHeightSV = useSharedValue(0);
  const collapseHeightSV = useSharedValue(0);
  const collapseActiveSV = useSharedValue(false);
  const isDraggingSV = useSharedValue(false);
  const activeSideSV = useSharedValue(sideToNum(effectiveOpenSide));
  const armedSideSV = useSharedValue(0);
  const gestureBlockedSV = useSharedValue(false);
  const removingSV = useSharedValue(false);
  const removingSeqSV = useSharedValue(0);
  const activeRemovalTokenSV = useSharedValue(0);
  const mountedSV = useSharedValue(true);
  const gestureConfigSV = useSharedValue({
    restingOffset,
    leftTrayWidth,
    rightTrayWidth,
    canFullSwipeLeft,
    canFullSwipeRight,
    leftPrimaryKind,
    rightPrimaryKind,
    reduceMotionMode,
    leftBezelExclusion,
  });

  // Track the last resting state already animated by a gesture or local action so controlled
  // re-renders do not clobber an in-flight velocity-carrying spring.
  const lastSettledOpenSideRef = useRef<SwipeSide | null>(effectiveOpenSide);
  const lastSettledOffsetRef = useRef<number>(restingOffset);
  const mountedRef = useRef(true);
  const removingTokenRef = useRef<number | null>(null);
  const pendingRemovalActionRef = useRef<SwipeableRowAction | null>(null);
  const reduceMotionModeRef = useRef<ReduceMotion>(reduceMotionMode);

  const leftPrimaryRef = useRef<SwipeableRowAction | null>(leftPrimary);
  const rightPrimaryRef = useRef<SwipeableRowAction | null>(rightPrimary);
  const onOpenSideChangeRef = useRef(onOpenSideChange);
  leftPrimaryRef.current = leftPrimary;
  rightPrimaryRef.current = rightPrimary;
  onOpenSideChangeRef.current = onOpenSideChange;
  reduceMotionModeRef.current = reduceMotionMode;

  useLayoutEffect(() => {
    gestureConfigSV.value = {
      restingOffset,
      leftTrayWidth,
      rightTrayWidth,
      canFullSwipeLeft,
      canFullSwipeRight,
      leftPrimaryKind,
      rightPrimaryKind,
      reduceMotionMode,
      leftBezelExclusion,
    };
  }, [
    canFullSwipeLeft,
    canFullSwipeRight,
    gestureConfigSV,
    leftBezelExclusion,
    leftPrimaryKind,
    leftTrayWidth,
    reduceMotionMode,
    restingOffset,
    rightPrimaryKind,
    rightTrayWidth,
  ]);

  useEffect(() => {
    mountedRef.current = true;
    mountedSV.value = true;
    return () => {
      mountedRef.current = false;
      mountedSV.value = false;
      activeRemovalTokenSV.value = 0;
      removingTokenRef.current = null;
      pendingRemovalActionRef.current = null;
      cancelAnimation(translateX);
      cancelAnimation(collapseHeightSV);
    };
  }, [activeRemovalTokenSV, collapseHeightSV, mountedSV, translateX]);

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

  const handleHeightRestoreSettled = useCallback(() => {
    if (!mountedRef.current || removingTokenRef.current !== null) {
      return;
    }
    setCollapsePhase('idle');
  }, []);

  const restoreRowAnimated = useCallback(() => {
    if (!mountedRef.current) {
      return;
    }
    removingTokenRef.current = null;
    pendingRemovalActionRef.current = null;
    activeRemovalTokenSV.value = 0;
    removingSV.value = false;
    setRemovingDisplay(null);
    setCommitArmedSide(null);
    armedSideSV.value = 0;
    lastSettledOpenSideRef.current = null;
    lastSettledOffsetRef.current = 0;
    if (!isControlled) {
      setInternalOpenSide(null);
    }

    const wasCollapsing = collapseActiveSV.value;
    const measuredHeight = rowHeightSV.value;
    const currentReduceMotionMode = reduceMotionModeRef.current;
    if (wasCollapsing && measuredHeight > 0) {
      setCollapsePhase('active');
      collapseHeightSV.value = withSpring(
        measuredHeight,
        {
          ...SWIPE_REMOVE_COLLAPSE_SPRING_CONFIG,
          reduceMotion: currentReduceMotionMode,
        },
        () => {
          'worklet';
          if (!removingSV.value) {
            collapseActiveSV.value = false;
            if (mountedSV.value) {
              scheduleOnRN(handleHeightRestoreSettled);
            }
          }
        },
      );
    } else {
      collapseActiveSV.value = false;
      collapseHeightSV.value = 0;
      setCollapsePhase('idle');
    }

    translateX.value = withSpring(
      0,
      {
        ...SWIPE_SPRING_CONFIG,
        velocity: 0,
        reduceMotion: currentReduceMotionMode,
      },
      (finished) => {
        'worklet';
        if (finished && !isDraggingSV.value && !removingSV.value) {
          activeSideSV.value = 0;
          scheduleOnRN(handleActiveSideChange, null);
        }
      },
    );
  }, [
    activeRemovalTokenSV,
    activeSideSV,
    armedSideSV,
    collapseActiveSV,
    collapseHeightSV,
    handleActiveSideChange,
    handleHeightRestoreSettled,
    isControlled,
    isDraggingSV,
    mountedSV,
    removingSV,
    rowHeightSV,
    translateX,
  ]);

  const restoreFromRemoval = useCallback(
    (token: number) => {
      if (!mountedRef.current || removingTokenRef.current !== token) {
        return;
      }
      restoreRowAnimated();
    },
    [restoreRowAnimated],
  );

  const handleRemovalInterrupted = useCallback(
    (token: number) => {
      restoreFromRemoval(token);
    },
    [restoreFromRemoval],
  );

  const handleRemovalComplete = useCallback(
    (token: number) => {
      if (!mountedRef.current || removingTokenRef.current !== token) {
        return;
      }
      const action = pendingRemovalActionRef.current;
      // Clear pending action immediately so even a duplicate callback cannot invoke onPress twice.
      pendingRemovalActionRef.current = null;
      if (collapseActiveSV.value) {
        setCollapsePhase('collapsed');
      }
      if (!action || action.disabled) {
        restoreFromRemoval(token);
        return;
      }

      try {
        const result = action.onPress();
        if (result === false) {
          restoreFromRemoval(token);
          return;
        }
        if (
          result !== null &&
          result !== undefined &&
          (typeof result === 'object' || typeof result === 'function') &&
          typeof (result as PromiseLike<unknown>).then === 'function'
        ) {
          void Promise.resolve(result).then(
            (resolved) => {
              if (resolved === false) {
                restoreFromRemoval(token);
              }
            },
            () => {
              restoreFromRemoval(token);
            },
          );
        }
      } catch {
        restoreFromRemoval(token);
      }
    },
    [collapseActiveSV, restoreFromRemoval],
  );

  const handleRemovingStartFromGesture = useCallback(
    (side: SwipeSide, token: number) => {
      if (!mountedRef.current) {
        return;
      }
      const primary = side === 'left' ? leftPrimaryRef.current : rightPrimaryRef.current;
      if (!primary || primary.disabled || resolveSwipeActionKind(primary.kind) !== 'removing') {
        activeRemovalTokenSV.value = 0;
        removingSV.value = false;
        collapseActiveSV.value = false;
        collapseHeightSV.value = 0;
        setCollapsePhase('idle');
        setRemovingDisplay(null);
        cancelAnimation(translateX);
        cancelAnimation(collapseHeightSV);
        translateX.value = withSpring(
          0,
          {
            ...SWIPE_SPRING_CONFIG,
            velocity: 0,
            reduceMotion: reduceMotionModeRef.current,
          },
          (finished) => {
            'worklet';
            if (finished && !isDraggingSV.value && !removingSV.value) {
              activeSideSV.value = 0;
              scheduleOnRN(handleActiveSideChange, null);
            }
          },
        );
        if (primary && !primary.disabled && resolveSwipeActionKind(primary.kind) === 'in-place') {
          lastSettledOpenSideRef.current = null;
          lastSettledOffsetRef.current = 0;
          setCommitArmedSide(null);
          if (!isControlled) {
            setInternalOpenSide(null);
          }
          onOpenSideChangeRef.current?.(null);
          void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined);
          void primary.onPress();
        }
        return;
      }
      removingTokenRef.current = token;
      pendingRemovalActionRef.current = primary;
      setCollapsePhase('active');
      setRemovingDisplay({ side, action: primary });
      setActiveSide(side);
      setCommitArmedSide(null);
      lastSettledOpenSideRef.current = null;
      lastSettledOffsetRef.current = 0;
      if (!isControlled) {
        setInternalOpenSide(null);
      }
      onOpenSideChangeRef.current?.(null);
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined);
    },
    [
      activeRemovalTokenSV,
      activeSideSV,
      collapseActiveSV,
      collapseHeightSV,
      handleActiveSideChange,
      isControlled,
      isDraggingSV,
      removingSV,
      translateX,
    ],
  );

  const handleCommitInPlaceSide = useCallback(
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
      void primary.onPress();
    },
    [isControlled],
  );

  const closeRow = useCallback(() => {
    if (removingSV.value || removingTokenRef.current !== null) {
      return;
    }
    setCommitArmedSide(null);
    armedSideSV.value = 0;
    lastSettledOpenSideRef.current = null;
    lastSettledOffsetRef.current = 0;
    if (!isControlled) {
      setInternalOpenSide(null);
    }
    onOpenSideChangeRef.current?.(null);
    translateX.value = withSpring(
      0,
      {
        ...SWIPE_SPRING_CONFIG,
        reduceMotion: reduceMotionMode,
      },
      (finished) => {
        'worklet';
        if (finished && !isDraggingSV.value && !removingSV.value) {
          activeSideSV.value = 0;
          scheduleOnRN(handleActiveSideChange, null);
        }
      },
    );
  }, [
    activeSideSV,
    armedSideSV,
    handleActiveSideChange,
    isControlled,
    isDraggingSV,
    reduceMotionMode,
    removingSV,
    translateX,
  ]);

  const triggerAction = useCallback(
    (action: SwipeableRowAction, side: SwipeSide) => {
      if (action.disabled || removingSV.value || removingTokenRef.current !== null) {
        return;
      }
      if (resolveSwipeActionKind(action.kind) === 'removing') {
        const nextToken = removingSeqSV.value + 1;
        removingSeqSV.value = nextToken;
        activeRemovalTokenSV.value = nextToken;
        removingSV.value = true;
        removingTokenRef.current = nextToken;
        pendingRemovalActionRef.current = action;
        activeSideSV.value = sideToNum(side);
        armedSideSV.value = 0;
        setCollapsePhase('active');
        setActiveSide(side);
        setCommitArmedSide(null);
        setRemovingDisplay({ side, action });
        lastSettledOpenSideRef.current = null;
        lastSettledOffsetRef.current = 0;
        if (!isControlled) {
          setInternalOpenSide(null);
        }
        onOpenSideChangeRef.current?.(null);
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined);

        const exitTarget = computeRemovingExitTarget(side, rowWidthSV.value);
        runRemovingExitAndCollapse(
          {
            translateX,
            rowHeightSV,
            collapseHeightSV,
            collapseActiveSV,
            activeRemovalTokenSV,
            mountedSV,
          },
          nextToken,
          exitTarget,
          0,
          reduceMotionMode,
          handleRemovalComplete,
          handleRemovalInterrupted,
        );
        return;
      }

      closeRow();
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined);
      void action.onPress();
    },
    [
      activeRemovalTokenSV,
      activeSideSV,
      armedSideSV,
      closeRow,
      collapseActiveSV,
      collapseHeightSV,
      handleRemovalComplete,
      handleRemovalInterrupted,
      isControlled,
      mountedSV,
      reduceMotionMode,
      removingSV,
      removingSeqSV,
      rowHeightSV,
      rowWidthSV,
      translateX,
    ],
  );

  const prevResetKeyRef = useRef(resetKey);
  useEffect(() => {
    if (Object.is(prevResetKeyRef.current, resetKey)) {
      return;
    }
    prevResetKeyRef.current = resetKey;
    cancelAnimation(translateX);
    cancelAnimation(collapseHeightSV);
    activeRemovalTokenSV.value = 0;
    removingTokenRef.current = null;
    pendingRemovalActionRef.current = null;
    removingSV.value = false;
    collapseActiveSV.value = false;
    collapseHeightSV.value = 0;
    isDraggingSV.value = false;
    armedSideSV.value = 0;
    gestureBlockedSV.value = false;
    activeSideSV.value = sideToNum(effectiveOpenSide);
    translateX.value = restingOffset;
    lastSettledOpenSideRef.current = effectiveOpenSide;
    lastSettledOffsetRef.current = restingOffset;
    setCollapsePhase('idle');
    setRemovingDisplay(null);
    setCommitArmedSide(null);
    setActiveSide(effectiveOpenSide);
  }, [
    activeRemovalTokenSV,
    activeSideSV,
    armedSideSV,
    collapseActiveSV,
    collapseHeightSV,
    effectiveOpenSide,
    gestureBlockedSV,
    isDraggingSV,
    removingSV,
    resetKey,
    restingOffset,
    translateX,
  ]);

  useImperativeHandle(
    ref,
    () => ({
      restore: restoreRowAnimated,
      close: closeRow,
    }),
    [closeRow, restoreRowAnimated],
  );

  // Sync external controlled `openSide` changes (e.g. another row opened or list scrolled).
  useEffect(() => {
    if (removingSV.value || removingTokenRef.current !== null || isDraggingSV.value) {
      return;
    }
    if (
      lastSettledOpenSideRef.current === effectiveOpenSide &&
      lastSettledOffsetRef.current === restingOffset &&
      (effectiveOpenSide === null || activeSide === effectiveOpenSide)
    ) {
      return;
    }
    lastSettledOpenSideRef.current = effectiveOpenSide;
    lastSettledOffsetRef.current = restingOffset;

    if (effectiveOpenSide !== null) {
      activeSideSV.value = sideToNum(effectiveOpenSide);
      setActiveSide(effectiveOpenSide);
    }
    armedSideSV.value = 0;
    setCommitArmedSide(null);

    const target = restingOffset;
    translateX.value = withSpring(
      target,
      {
        ...SWIPE_SPRING_CONFIG,
        reduceMotion: reduceMotionMode,
      },
      (finished) => {
        'worklet';
        if (finished && target === 0 && !isDraggingSV.value && !removingSV.value) {
          activeSideSV.value = 0;
          scheduleOnRN(handleActiveSideChange, null);
        }
      },
    );
  }, [
    activeSide,
    activeSideSV,
    armedSideSV,
    effectiveOpenSide,
    handleActiveSideChange,
    isDraggingSV,
    reduceMotionMode,
    removingSV,
    restingOffset,
    translateX,
  ]);

  const handleLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const measuredWidth = event.nativeEvent.layout.width;
      const measuredHeight = event.nativeEvent.layout.height;
      if (measuredWidth > 0) {
        rowWidthSV.value = measuredWidth;
      }
      if (measuredHeight > 0 && !collapseActiveSV.value) {
        rowHeightSV.value = measuredHeight;
      }
    },
    [collapseActiveSV, rowHeightSV, rowWidthSV],
  );

  const hasLeftActions = leftActions.length > 0;
  const hasRightActions = rightActions.length > 0;
  const gestureEnabled = enabled && (hasLeftActions || hasRightActions);
  const resolvedPanTestID = panTestID ?? (testID ? `${testID}-pan` : undefined);

  const panGesture = useMemo(() => {
    // Symmetric horizontal activation offsets are deliberate so `Gesture.Pan()` never
    // recreates mid-settle when `openSide` changes (including on single-sided rows).
    // `failOffsetY` preserves vertical scrolling and `hitSlop` preserves left-bezel gestures,
    // while `computeSwipeDragStep` clamps drags toward an empty side to 0.
    const pan = Gesture.Pan()
      .enabled(gestureEnabled)
      .activeOffsetX([-SWIPE_ACTIVE_OFFSET_X, SWIPE_ACTIVE_OFFSET_X])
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
        // Never allow grabbing a row that is removing or restoring from collapse, and
        // preserve defense-in-depth alongside native `hitSlop` for the outer-left bezel.
        if (removingSV.value || collapseActiveSV.value) {
          gestureBlockedSV.value = true;
          return;
        }
        const cfg = gestureConfigSV.value;
        gestureBlockedSV.value =
          Math.abs(translateX.value) < 1 && isTouchInLeftBezel(event.x, cfg.leftBezelExclusion);
      })
      .onStart(() => {
        'worklet';
        if (gestureBlockedSV.value || removingSV.value || collapseActiveSV.value) {
          return;
        }
        isDraggingSV.value = true;
        cancelAnimation(translateX);
        startOffsetSV.value = translateX.value;
      })
      .onUpdate((event) => {
        'worklet';
        if (gestureBlockedSV.value || !isDraggingSV.value || removingSV.value) {
          return;
        }
        const cfg = gestureConfigSV.value;
        const step = computeSwipeDragStep({
          startOffset: startOffsetSV.value,
          translationX: event.translationX,
          velocityX: event.velocityX,
          leftTrayWidth: cfg.leftTrayWidth,
          rightTrayWidth: cfg.rightTrayWidth,
          rowWidth: rowWidthSV.value,
          canFullSwipeLeft: cfg.canFullSwipeLeft,
          canFullSwipeRight: cfg.canFullSwipeRight,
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
        if (gestureBlockedSV.value || !isDraggingSV.value || removingSV.value) {
          gestureBlockedSV.value = false;
          return;
        }
        isDraggingSV.value = false;

        if (armedSideSV.value !== 0) {
          armedSideSV.value = 0;
          scheduleOnRN(handleArmedSideChange, null);
        }

        const cfg = gestureConfigSV.value;

        // Cancelled gestures (incoming call, Notification Center, app backgrounded,
        // competing gesture takeover) arrive with `success === false`: never commit,
        // spring cleanly back to the resting position.
        if (!success) {
          const fallback = cfg.restingOffset;
          translateX.value = withSpring(
            fallback,
            {
              ...SWIPE_SPRING_CONFIG,
              reduceMotion: cfg.reduceMotionMode,
            },
            (finished) => {
              'worklet';
              if (finished && fallback === 0 && !isDraggingSV.value && !removingSV.value) {
                activeSideSV.value = 0;
                scheduleOnRN(handleActiveSideChange, null);
              }
            },
          );
          return;
        }

        const release = resolveSwipeRelease({
          startOffset: startOffsetSV.value,
          translationX: event.translationX,
          velocityX: event.velocityX,
          leftTrayWidth: cfg.leftTrayWidth,
          rightTrayWidth: cfg.rightTrayWidth,
          rowWidth: rowWidthSV.value,
          canFullSwipeLeft: cfg.canFullSwipeLeft,
          canFullSwipeRight: cfg.canFullSwipeRight,
          leftPrimaryKind: cfg.leftPrimaryKind,
          rightPrimaryKind: cfg.rightPrimaryKind,
        });

        const target = release.targetOffset;

        if (release.outcome === 'commit' && release.commitSide !== null) {
          if (release.commitKind === 'removing') {
            const nextToken = removingSeqSV.value + 1;
            removingSeqSV.value = nextToken;
            activeRemovalTokenSV.value = nextToken;
            removingSV.value = true;
            activeSideSV.value = sideToNum(release.commitSide);
            scheduleOnRN(handleRemovingStartFromGesture, release.commitSide, nextToken);
            runRemovingExitAndCollapse(
              {
                translateX,
                rowHeightSV,
                collapseHeightSV,
                collapseActiveSV,
                activeRemovalTokenSV,
                mountedSV,
              },
              nextToken,
              release.targetOffset,
              release.exitVelocity,
              cfg.reduceMotionMode,
              handleRemovalComplete,
              handleRemovalInterrupted,
            );
            return;
          }

          // In-place action commit: calm critically damped spring return to 0 without outward velocity.
          translateX.value = withSpring(
            0,
            {
              ...SWIPE_SPRING_CONFIG,
              velocity: 0,
              reduceMotion: cfg.reduceMotionMode,
            },
            (finished) => {
              'worklet';
              if (finished && !isDraggingSV.value && !removingSV.value) {
                activeSideSV.value = 0;
                scheduleOnRN(handleActiveSideChange, null);
              }
            },
          );
          scheduleOnRN(handleCommitInPlaceSide, release.commitSide);
          return;
        }

        const springConfig = {
          ...SWIPE_SPRING_CONFIG,
          velocity: release.exitVelocity,
          reduceMotion: cfg.reduceMotionMode,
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
          if (finished && target === 0 && !isDraggingSV.value && !removingSV.value) {
            activeSideSV.value = 0;
            scheduleOnRN(handleActiveSideChange, null);
          }
        });
        scheduleOnRN(handleSettleOpenSide, release.nextOpenSide, target);
      })
      .onFinalize(() => {
        'worklet';
        gestureBlockedSV.value = false;
        if (!isDraggingSV.value || removingSV.value) {
          return;
        }
        // Gesture was interrupted/cancelled before `onEnd`: spring back cleanly to resting state.
        isDraggingSV.value = false;
        if (armedSideSV.value !== 0) {
          armedSideSV.value = 0;
          scheduleOnRN(handleArmedSideChange, null);
        }
        const cfg = gestureConfigSV.value;
        const fallback = cfg.restingOffset;
        translateX.value = withSpring(
          fallback,
          {
            ...SWIPE_SPRING_CONFIG,
            reduceMotion: cfg.reduceMotionMode,
          },
          (finished) => {
            'worklet';
            if (finished && fallback === 0 && !isDraggingSV.value && !removingSV.value) {
              activeSideSV.value = 0;
              scheduleOnRN(handleActiveSideChange, null);
            }
          },
        );
      });

    return pan;
  }, [
    activeRemovalTokenSV,
    activeSideSV,
    armedSideSV,
    blocksExternalGesture,
    collapseActiveSV,
    collapseHeightSV,
    gestureBlockedSV,
    gestureConfigSV,
    gestureEnabled,
    handleActiveSideChange,
    handleArmedSideChange,
    handleCommitInPlaceSide,
    handleRemovalComplete,
    handleRemovalInterrupted,
    handleRemovingStartFromGesture,
    handleSettleOpenSide,
    isDraggingSV,
    leftBezelExclusion,
    mountedSV,
    removingSV,
    removingSeqSV,
    resolvedPanTestID,
    rowHeightSV,
    rowWidthSV,
    simultaneousWithExternalGesture,
    startOffsetSV,
    translateX,
  ]);

  // Keep `containerAnimatedStyle` unconditionally attached and return concrete `height: null`
  // and `opacity: 1` when idle. Unlike `undefined` (which RN's `JSIDynamic.cpp` skips when
  // converting to `folly::dynamic`, leaving stale `height: 0` / `opacity: 0` in Reanimated's
  // `UpdatesRegistry`), `null` serializes to `nullptr`, which Fabric's `convertRawProp` /
  // `YogaStylableProps` treats as "prop removed -> YGValueUndefined" without ever emitting `'auto'`.
  const containerAnimatedStyle = useAnimatedStyle(() => {
    if (!collapseActiveSV.value) {
      return {
        height: null as unknown as undefined,
        opacity: 1,
      };
    }
    const height = Math.max(0, collapseHeightSV.value);
    const ratio = rowHeightSV.value > 0 ? Math.min(1, Math.max(0, height / rowHeightSV.value)) : 0;
    return {
      height,
      opacity: ratio,
    };
  });

  const foregroundAnimatedStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: translateX.value }],
  }));

  // Keep the tray hidden on the UI thread whenever the row rests at 0 or shifts to the
  // opposite side, preventing any wrong-side color flash during settle transitions.
  // Always return a concrete `width` (`number` in outer-edge mode, `null` otherwise) so
  // transitioning a mounted row out of outer-edge mode clears any stale width in `UpdatesRegistry`.
  const trayAnimatedStyle = useAnimatedStyle(() => {
    const x = translateX.value;
    const side = activeSideSV.value;
    const onMatchingSide = (side === -1 && x < -0.5) || (side === 1 && x > 0.5);
    if (leftOuterEdgeLayout) {
      const hugReveal = side === -1 && !removingSV.value;
      return {
        opacity: onMatchingSide ? 1 : 0,
        width: hugReveal ? Math.max(0, -x) : rowWidthSV.value,
      };
    }
    return {
      opacity: onMatchingSide ? 1 : 0,
      width: null as unknown as undefined,
    };
  }, [leftOuterEdgeLayout]);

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

  const displayedSide = removingDisplay?.side ?? activeSide;
  const visibleActions = displayedSide === 'left' ? leftActions : rightActions;
  const useOuterEdgeTray =
    removingDisplay === null && displayedSide === 'left' && leftOuterEdgeLayout;
  const fullBleedFill: { readonly side: SwipeSide; readonly action: SwipeableRowAction } | null =
    removingDisplay ??
    (commitArmedSide !== null
      ? (() => {
          const primary = commitArmedSide === 'left' ? leftPrimary : rightPrimary;
          return primary ? { side: commitArmedSide, action: primary } : null;
        })()
      : null);
  const edgeFillAction =
    fullBleedFill?.action ??
    (displayedSide === 'left'
      ? useOuterEdgeTray
        ? leftPrimary
        : leftActions[0]
      : displayedSide === 'right'
        ? rightActions[rightActions.length - 1]
        : undefined);
  const backdropFillColor = edgeFillAction ? resolveActionColors(edgeFillAction).bg : undefined;
  const trayVisible =
    displayedSide !== null && (fullBleedFill !== null || visibleActions.length > 0);

  return (
    <Animated.View
      testID={testID}
      collapsable={false}
      onLayout={handleLayout}
      style={[
        styles.container,
        containerStyle,
        dragLifted && collapsePhase === 'idle' ? styles.containerLifted : null,
        containerAnimatedStyle,
      ]}
    >
      <Animated.View
        testID={trayTestID}
        collapsable={false}
        pointerEvents={trayVisible ? 'auto' : 'none'}
        style={[
          styles.trayBackdrop,
          displayedSide === 'left' ? styles.trayRightAligned : styles.trayLeftAligned,
          useOuterEdgeTray ? styles.trayOuterEdge : null,
          trayVisible && backdropFillColor ? { backgroundColor: backdropFillColor } : null,
          trayAnimatedStyle,
        ]}
      >
        {trayVisible ? (
          fullBleedFill !== null ? (
            (() => {
              const palette = resolveActionColors(fullBleedFill.action);
              return (
                <View
                  testID={fullBleedFill.action.commitTestID}
                  collapsable={false}
                  style={[
                    styles.trayCommitFill,
                    fullBleedFill.side === 'left' ? styles.trayCommitRight : styles.trayCommitLeft,
                    {
                      backgroundColor: palette.bg,
                      opacity: fullBleedFill.action.disabled ? 0.45 : 1,
                    },
                  ]}
                >
                  {fullBleedFill.action.icon(palette.fg)}
                  <Text
                    numberOfLines={1}
                    style={[typography.secondary, styles.trayCommitLabel, { color: palette.fg }]}
                  >
                    {fullBleedFill.action.label}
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
                  onPress={() => triggerAction(action, displayedSide)}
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
          )
        ) : null}
      </Animated.View>

      <GestureDetector gesture={panGesture}>
        <Animated.View
          testID={foregroundTestID}
          collapsable={false}
          style={[styles.foreground, foregroundStyle, foregroundAnimatedStyle]}
        >
          {children}
          {effectiveOpenSide !== null && commitArmedSide === null && removingDisplay === null ? (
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
    </Animated.View>
  );
  }),
);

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
