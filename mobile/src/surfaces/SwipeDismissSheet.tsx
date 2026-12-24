import React, {
  createContext,
  forwardRef,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react';
import {
  Alert,
  FlatList,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
  type FlatListProps,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ScrollViewProps,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { Gesture, GestureDetector, GestureHandlerRootView } from 'react-native-gesture-handler';
import { KeyboardAvoidingView } from 'react-native-keyboard-controller';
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
import { useAppLockOverlayActive } from '../security/app-lock-overlay-context';
import { useTheme, type PaletteColors, type radii as RadiiTokens } from '../theme';
import { MODAL_SUPPORTED_ORIENTATIONS } from './modal-orientations';
import {
  SHEET_ACTIVE_OFFSET_Y,
  SHEET_CLOSE_SPRING_CONFIG,
  SHEET_FAIL_OFFSET_X,
  SHEET_HORIZONTAL_ACTIVE_OFFSET_X,
  SHEET_HORIZONTAL_FAIL_OFFSET_Y,
  SHEET_OFFSCREEN_MARGIN,
  SHEET_OPEN_SPRING_CONFIG,
  SHEET_RUBBER_BAND_MAX,
  SHEET_SETTLE_SPRING_CONFIG,
  clampSheetSettleVelocity,
  computeSheetCloseVelocity,
  computeSheetDetentVelocity,
  computeSheetDragFrame,
  computeSheetMaxHeight,
  resolveDetentHeights,
  resolveSheetHorizontalSwipe,
  resolveSheetRelease,
  type SwipeDismissSheetDetent,
} from './swipe-dismiss-sheet-math';
import { useKeyboardHeight } from './useKeyboardHeight';
import { ToastHost } from './ToastHost';

type NativeScrollGesture = ReturnType<typeof Gesture.Native>;

export interface SwipeDismissSheetProps {
  /**
   * Whether the sheet is open. Opening springs in. User dismissals animate out before
   * `onDismiss`; when the parent closes the sheet itself it unmounts at once, so its native
   * modal is gone before any next sheet or modal presents (iOS dismisses modals stacked on
   * a closing one).
   */
  readonly visible: boolean;
  /**
   * Called once the sheet has animated out after a user dismissal (swipe down, backdrop
   * tap, Android Back, VoiceOver escape, or `useSwipeDismissSheet().dismiss()`). The
   * parent must set `visible` to `false` in response.
   */
  readonly onDismiss: () => void;
  readonly children: React.ReactNode;
  /**
   * Optional unsaved-changes guard, asked before any user dismissal. Resolve `false` to keep
   * the sheet open (it springs back). See `confirmDiscardChanges` for the standard prompt.
   */
  readonly confirmDismiss?: () => boolean | Promise<boolean>;
  /**
   * Optional resting heights, smallest first (e.g. `[320, 'max']` for Quick Create → Full
   * editor). Swiping up moves one detent taller; swiping down moves one detent shorter and
   * dismisses only from the first. Omit for a sheet sized to its content.
   */
  readonly detents?: readonly SwipeDismissSheetDetent[];
  /** Controlled detent index. */
  readonly detentIndex?: number;
  /** Starting detent index when uncontrolled (default 0). */
  readonly initialDetentIndex?: number;
  /** Called when a swipe moves the sheet to another detent. */
  readonly onDetentIndexChange?: (index: number) => void;
  /** Called when the user swipes up past the top detent (e.g. Month day sheet → Day view). */
  readonly onSwipeUp?: () => void;
  /**
   * Optional horizontal swipe callback (`1` = swipe left / next, `-1` = swipe right / previous),
   * raced against the vertical dismiss/expand pan so vertical gestures stay intact.
   */
  readonly onSwipeHorizontal?: (direction: -1 | 1) => void;
  /** Swipe gestures on/off (default on). Backdrop, Back and escape still dismiss. */
  readonly swipeEnabled?: boolean;
  /** Whether tapping the backdrop dismisses (default true). */
  readonly dismissOnBackdropPress?: boolean;
  /** Show the grab handle (default true). */
  readonly showGrabHandle?: boolean;
  /**
   * `auto` (default): bottom sheet on phones, centered card on tablets.
   * `sheet`: bottom sheet everywhere.
   */
  readonly presentation?: 'auto' | 'sheet';
  /** Fraction of the window height the sheet may use (default 0.9). */
  readonly maxHeightRatio?: number;
  /** Max card width on tablets (default 520). */
  readonly tabletMaxWidth?: number;
  /** Lift the sheet above the software keyboard (default true). */
  readonly avoidKeyboard?: boolean;
  /** Optional explicit Reduced Motion override; defaults to `ReduceMotion.System`. */
  readonly reduceMotion?: boolean;
  /**
   * Present inside a native `<Modal>` (default `true`). Pass `false` for in-shell sheets
   * that must allow sibling overlays (such as `OverlayDetailHost`) to render above them.
   */
  readonly useModal?: boolean;
  /** Accessibility label for the backdrop (default `"Close"`). */
  readonly backdropAccessibilityLabel?: string;
  /** Extra styles merged onto the sheet surface. */
  readonly sheetStyle?: StyleProp<ViewStyle>;
  /** Root test ID (default `"swipe-dismiss-sheet"`). Children IDs derive from it. */
  readonly testID?: string;
  /** Overrides the sheet surface test ID (default `${testID}-sheet`). */
  readonly sheetTestID?: string;
}

interface SwipeDismissSheetContextValue {
  readonly dismiss: () => void;
}

/**
 * Shared scroll-coordination context provided by gesture-dismissible hosts
 * (`SwipeDismissSheet` and `OverlayDetailHost`) so inner `ScrollView` / `FlatList`
 * panes scroll normally and hand off downward drags to the host once `scrollY <= 0`.
 */
export interface SwipeDismissScrollContextValue {
  readonly registerScrollGesture: (gesture: NativeScrollGesture) => () => void;
  readonly touchInScrollSV: SharedValue<boolean>;
  readonly scrollOffsetSV: SharedValue<number>;
  readonly activeScrollIdSV: SharedValue<number>;
  readonly testID: string;
}

/** Writes a shared value through a worklet so the React Compiler lint treats it as a call, not a mutation. */
function writeSV<T>(shared: SharedValue<T>, next: T): void {
  'worklet';
  shared.value = next;
}

const SwipeDismissSheetContext = createContext<SwipeDismissSheetContextValue | null>(null);
const SwipeDismissScrollContext = createContext<SwipeDismissScrollContextValue | null>(null);

/** Provider mounted by swipe-dismiss hosts to coordinate nested scrollable bodies. */
export const SwipeDismissScrollProvider = SwipeDismissScrollContext.Provider;

/** Dismiss the enclosing `SwipeDismissSheet` (runs the unsaved-changes guard and close animation). */
export function useSwipeDismissSheet(): { readonly dismiss: () => void } | null {
  const ctx = useContext(SwipeDismissSheetContext);
  return useMemo(() => (ctx ? { dismiss: ctx.dismiss } : null), [ctx]);
}

export interface ConfirmDiscardChangesOptions {
  readonly title?: string;
  readonly message?: string;
  readonly discardLabel?: string;
  readonly keepLabel?: string;
}

/**
 * Standard unsaved-changes prompt for `confirmDismiss`: resolves `true` on Discard and
 * `false` on Keep editing (or when the alert is dismissed).
 */
export function confirmDiscardChanges(options: ConfirmDiscardChangesOptions = {}): Promise<boolean> {
  return new Promise((resolve) => {
    Alert.alert(
      options.title ?? 'Discard changes?',
      options.message ?? 'Your unsaved changes will be lost.',
      [
        { text: options.keepLabel ?? 'Keep editing', style: 'cancel', onPress: () => resolve(false) },
        { text: options.discardLabel ?? 'Discard', style: 'destructive', onPress: () => resolve(true) },
      ],
      { cancelable: true, onDismiss: () => resolve(false) },
    );
  });
}

/**
 * Shared gesture-driven sheet (Reanimated + RNGH `Gesture.Pan`):
 * - Calm critically damped Fluid Interfaces springs for open, detent-snap, settle, and close
 *   with velocity carry-through and smooth rubber-band drag (honoring system Reduce Motion).
 * - Swipe down anywhere on the sheet to dismiss; inside `SwipeDismissSheetScrollView` /
 *   `SwipeDismissSheetFlatList` the drag starts once the content is scrolled to the top.
 * - Optional detents for hierarchical sheets and `onSwipeUp` past the top detent.
 * - Optional `confirmDismiss` unsaved-changes guard on every user dismissal.
 * - Keyboard-aware: lifts above the keyboard and shrinks its max height so inputs stay visible.
 * - Single phone look on phones; centered Flat Architectural card on tablets.
 */
export function SwipeDismissSheet({ visible, ...props }: SwipeDismissSheetProps) {
  const appLockOverlayActive = useAppLockOverlayActive();
  if (!visible) {
    return null;
  }
  return <SwipeDismissSheetHost {...props} modalVisible={!appLockOverlayActive} />;
}

type SwipeDismissSheetHostProps = Omit<SwipeDismissSheetProps, 'visible'> & {
  readonly modalVisible: boolean;
};

function SwipeDismissSheetHost({
  onDismiss,
  children,
  confirmDismiss,
  detents,
  detentIndex,
  initialDetentIndex = 0,
  onDetentIndexChange,
  onSwipeUp,
  onSwipeHorizontal,
  swipeEnabled = true,
  dismissOnBackdropPress = true,
  showGrabHandle = true,
  presentation = 'auto',
  maxHeightRatio,
  tabletMaxWidth = 520,
  avoidKeyboard = true,
  reduceMotion,
  useModal = true,
  modalVisible,
  backdropAccessibilityLabel = 'Close',
  sheetStyle,
  testID = 'swipe-dismiss-sheet',
  sheetTestID,
}: SwipeDismissSheetHostProps) {
  const { theme } = useTheme();
  const { colors, radii, spacing } = theme;
  const reduceMotionMode = reduceMotion ? ReduceMotion.Always : ReduceMotion.System;
  const [initialReduceMotionMode] = useState(reduceMotionMode);
  const layout = useResponsiveLayout();
  const insets = useSafeAreaInsets();
  const rawKeyboardHeight = useKeyboardHeight();
  // A sheet that opts out of keyboard avoidance keeps its full size and padding.
  const keyboardHeight = avoidKeyboard ? rawKeyboardHeight : 0;
  const isBottomSheet = presentation === 'sheet' || layout.isPhone;

  const maxHeight = computeSheetMaxHeight({
    windowHeight: layout.windowHeight,
    topInset: insets.top,
    keyboardHeight,
    maxHeightRatio,
  });
  const detentHeights = useMemo(
    () => resolveDetentHeights(detents, maxHeight),
    [detents, maxHeight],
  );
  const detentCount = detentHeights.length;
  const hasDetents = detentCount > 0;

  const isIndexControlled = detentIndex !== undefined;
  const [internalIndex, setInternalIndex] = useState(initialDetentIndex);
  const rawIndex = isIndexControlled ? detentIndex : internalIndex;
  const currentIndex = hasDetents ? Math.min(Math.max(0, rawIndex), detentCount - 1) : 0;
  const baseHeight = hasDetents ? (detentHeights[currentIndex] ?? null) : null;
  const prevHeight = hasDetents && currentIndex > 0 ? (detentHeights[currentIndex - 1] ?? null) : null;
  const nextHeight =
    hasDetents && currentIndex < detentCount - 1 ? (detentHeights[currentIndex + 1] ?? null) : null;

  const windowHeight = layout.windowHeight;
  // A bottom sheet only needs to travel its own height (plus a little) to leave the screen,
  // so it opens and closes in step with the finger instead of flying a whole window height.
  // A centered tablet card travels from the middle of the screen, so it uses the window.
  const offscreenFor = useCallback(
    (sheetHeight: number) =>
      isBottomSheet ? Math.min(windowHeight, sheetHeight + SHEET_OFFSCREEN_MARGIN) : windowHeight,
    [isBottomSheet, windowHeight],
  );
  const translateY = useSharedValue(offscreenFor(baseHeight ?? maxHeight));
  const heightSV = useSharedValue(baseHeight ?? 0);
  const sheetHeightSV = useSharedValue(baseHeight ?? maxHeight);
  // The detent height the sheet last settled on (or is springing to), so the detent effect
  // can tell a gesture-driven change it already animated from one it still has to animate.
  const settledHeightSV = useSharedValue(baseHeight ?? -1);
  const mountedSV = useSharedValue(true);
  const isDraggingSV = useSharedValue(false);
  const dragInScrollSV = useSharedValue(false);
  const effectiveDySV = useSharedValue(0);
  const scrollBaselineSV = useSharedValue(0);
  const touchInScrollSV = useSharedValue(false);
  const scrollOffsetSV = useSharedValue(0);
  const activeScrollIdSV = useSharedValue(-1);

  const dismissingSV = useSharedValue(false);
  const confirmingSV = useSharedValue(false);
  const hasConfirm = confirmDismiss !== undefined;
  const canSwipeUp = onSwipeUp !== undefined;

  const [scrollGestures, setScrollGestures] = useState<readonly NativeScrollGesture[]>([]);
  const registerScrollGesture = useCallback((gesture: NativeScrollGesture) => {
    setScrollGestures((prev) => (prev.includes(gesture) ? prev : [...prev, gesture]));
    return () => {
      setScrollGestures((prev) => prev.filter((g) => g !== gesture));
    };
  }, []);

  // Spring in on open; stop every animation on unmount so nothing calls back into a sheet
  // that is gone.
  useEffect(() => {
    writeSV(mountedSV, true);
    writeSV(
      translateY,
      withSpring(0, { ...SHEET_OPEN_SPRING_CONFIG, reduceMotion: initialReduceMotionMode }),
    );
    return () => {
      writeSV(mountedSV, false);
      cancelAnimation(translateY);
      cancelAnimation(heightSV);
    };
  }, [heightSV, initialReduceMotionMode, mountedSV, translateY]);

  // Bumped every time a gesture asks for a new detent. A controlled parent that keeps the
  // old index still re-runs the effect below, which springs the sheet back to that index.
  const [detentRequest, setDetentRequest] = useState(0);

  // Settle on the current detent whenever it (or its resolved height) changes. A gesture
  // that already sprang to this height (with the finger's velocity) is left alone.
  useEffect(() => {
    if (baseHeight === null || isDraggingSV.value) {
      return;
    }
    writeSV(sheetHeightSV, baseHeight);
    if (settledHeightSV.value === baseHeight) {
      return;
    }
    writeSV(settledHeightSV, baseHeight);
    writeSV(
      heightSV,
      withSpring(baseHeight, { ...SHEET_SETTLE_SPRING_CONFIG, reduceMotion: reduceMotionMode }),
    );
  }, [
    baseHeight,
    detentRequest,
    heightSV,
    isDraggingSV,
    reduceMotionMode,
    settledHeightSV,
    sheetHeightSV,
  ]);

  const settle = useCallback(() => {
    writeSV(
      translateY,
      withSpring(0, { ...SHEET_SETTLE_SPRING_CONFIG, reduceMotion: reduceMotionMode }),
    );
    if (baseHeight !== null) {
      writeSV(
        heightSV,
        withSpring(baseHeight, { ...SHEET_SETTLE_SPRING_CONFIG, reduceMotion: reduceMotionMode }),
      );
    }
  }, [baseHeight, heightSV, reduceMotionMode, translateY]);

  // Bumped each time a dismissal finishes animating out. If the parent keeps the sheet
  // visible anyway, the effect below springs it back so it never lingers as an invisible
  // modal blocking touches.
  const [dismissCount, setDismissCount] = useState(0);
  const handleDismissFinished = useCallback(() => {
    if (!mountedSV.value) {
      return;
    }
    setDismissCount((n) => n + 1);
    onDismiss();
  }, [mountedSV, onDismiss]);

  useEffect(() => {
    if (dismissCount === 0) {
      return;
    }
    writeSV(dismissingSV, false);
    writeSV(
      translateY,
      withSpring(0, { ...SHEET_OPEN_SPRING_CONFIG, reduceMotion: reduceMotionMode }),
    );
  }, [dismissCount, dismissingSV, reduceMotionMode, translateY]);

  const animateOutThenDismiss = useCallback(
    (velocity: number) => {
      if (dismissingSV.value) {
        return;
      }
      writeSV(dismissingSV, true);
      const closeVelocity = computeSheetCloseVelocity(velocity);
      writeSV(
        translateY,
        withSpring(
          offscreenFor(sheetHeightSV.value),
          {
            ...SHEET_CLOSE_SPRING_CONFIG,
            velocity: closeVelocity,
            reduceMotion: reduceMotionMode,
          },
          (finished) => {
            'worklet';
            if (finished) {
              scheduleOnRN(handleDismissFinished);
            } else {
              // Something else took over the sheet mid-close: let it be dismissed again.
              writeSV(dismissingSV, false);
            }
          },
        ),
      );
    },
    [dismissingSV, handleDismissFinished, offscreenFor, reduceMotionMode, sheetHeightSV, translateY],
  );

  const requestDismiss = useCallback(
    async (velocity: number) => {
      if (dismissingSV.value || confirmingSV.value) {
        return;
      }
      if (confirmDismiss) {
        writeSV(confirmingSV, true);
        let ok = false;
        try {
          ok = await confirmDismiss();
        } catch {
          ok = false;
        } finally {
          writeSV(confirmingSV, false);
        }
        if (!mountedSV.value) {
          // The parent closed the sheet while the prompt was up.
          return;
        }
        if (!ok) {
          settle();
          return;
        }
      }
      animateOutThenDismiss(velocity);
    },
    [animateOutThenDismiss, confirmDismiss, confirmingSV, dismissingSV, mountedSV, settle],
  );

  const dismiss = useCallback(() => {
    void requestDismiss(0);
  }, [requestDismiss]);

  const handleGestureDismiss = useCallback(
    (velocity: number) => {
      void requestDismiss(velocity);
    },
    [requestDismiss],
  );

  const handleDetentChange = useCallback(
    (nextIndex: number) => {
      if (!isIndexControlled) {
        setInternalIndex(nextIndex);
      }
      setDetentRequest((n) => n + 1);
      onDetentIndexChange?.(nextIndex);
    },
    [isIndexControlled, onDetentIndexChange],
  );

  const handleSwipeUp = useCallback(() => {
    onSwipeUp?.();
  }, [onSwipeUp]);

  const handleSwipeHorizontal = useCallback(
    (direction: -1 | 1) => {
      onSwipeHorizontal?.(direction);
    },
    [onSwipeHorizontal],
  );

  const panGesture = useMemo(() => {
    const pan = Gesture.Pan()
      .enabled(swipeEnabled)
      .activeOffsetY([-SHEET_ACTIVE_OFFSET_Y, SHEET_ACTIVE_OFFSET_Y])
      .failOffsetX([-SHEET_FAIL_OFFSET_X, SHEET_FAIL_OFFSET_X])
      .withTestId(`${testID}-pan`);

    if (scrollGestures.length > 0) {
      pan.simultaneousWithExternalGesture(...scrollGestures);
    }

    const settleWorklet = (velocityY: number) => {
      'worklet';
      writeSV(
        translateY,
        withSpring(0, {
          ...SHEET_SETTLE_SPRING_CONFIG,
          velocity: clampSheetSettleVelocity(velocityY),
          reduceMotion: reduceMotionMode,
        }),
      );
      if (baseHeight !== null) {
        writeSV(
          heightSV,
          withSpring(baseHeight, {
            ...SHEET_SETTLE_SPRING_CONFIG,
            velocity: clampSheetSettleVelocity(-velocityY),
            reduceMotion: reduceMotionMode,
          }),
        );
      }
    };

    pan
      .onBegin(() => {
        'worklet';
        writeSV(effectiveDySV, 0);
        writeSV(scrollBaselineSV, 0);
      })
      .onStart(() => {
        'worklet';
        // Never grab a sheet that is already closing or waiting on the unsaved-changes
        // prompt: cancelling the close spring would strand it half off screen.
        if (dismissingSV.value || confirmingSV.value) {
          return;
        }
        writeSV(isDraggingSV, true);
        writeSV(dragInScrollSV, touchInScrollSV.value);
        cancelAnimation(translateY);
        cancelAnimation(heightSV);
      })
      .onUpdate((event) => {
        'worklet';
        if (!isDraggingSV.value) {
          return;
        }
        let dy = event.translationY;
        if (dragInScrollSV.value) {
          // Inside scrollable content: the sheet only follows once the content sits at the
          // top, measured from the moment it got there (scroll-at-top-then-swipe-down).
          // Once the sheet itself has started to follow, it keeps following.
          if (scrollOffsetSV.value > 0.5 && effectiveDySV.value <= 0.5) {
            writeSV(scrollBaselineSV, event.translationY);
            writeSV(effectiveDySV, 0);
            return;
          }
          dy = Math.max(0, event.translationY - scrollBaselineSV.value);
        }
        writeSV(effectiveDySV, dy);
        const frame = computeSheetDragFrame({
          translationY: dy,
          baseHeight,
          prevHeight,
          nextHeight,
        });
        writeSV(translateY, frame.translateY);
        if (frame.height !== null) {
          writeSV(heightSV, frame.height);
        }
      })
      .onEnd((event, success) => {
        'worklet';
        if (!isDraggingSV.value) {
          return;
        }
        writeSV(isDraggingSV, false);
        const dy = effectiveDySV.value;
        const velocityY = dragInScrollSV.value && dy === 0 ? 0 : event.velocityY;

        if (!success) {
          settleWorklet(velocityY);
          return;
        }

        const release = resolveSheetRelease({
          translationY: dy,
          velocityY,
          sheetHeight: sheetHeightSV.value,
          detentIndex: currentIndex,
          detentCount,
          canSwipeUp,
        });

        if (release.action === 'dismiss') {
          if (hasConfirm) {
            // Spring back while the unsaved-changes prompt is up.
            settleWorklet(velocityY);
            scheduleOnRN(handleGestureDismiss, 0);
          } else {
            scheduleOnRN(handleGestureDismiss, velocityY);
          }
          return;
        }

        if (release.action === 'collapse' || release.action === 'expand') {
          const target = detentHeights[release.targetIndex];
          writeSV(
            translateY,
            withSpring(0, { ...SHEET_SETTLE_SPRING_CONFIG, reduceMotion: reduceMotionMode }),
          );
          if (target !== undefined) {
            writeSV(
              heightSV,
              withSpring(target, {
                ...SHEET_SETTLE_SPRING_CONFIG,
                velocity: computeSheetDetentVelocity(release.action, velocityY),
                reduceMotion: reduceMotionMode,
              }),
            );
            writeSV(sheetHeightSV, target);
            writeSV(settledHeightSV, target);
          }
          scheduleOnRN(handleDetentChange, release.targetIndex);
          return;
        }

        settleWorklet(velocityY);
        if (release.action === 'swipe-up') {
          scheduleOnRN(handleSwipeUp);
        }
      })
      .onFinalize(() => {
        'worklet';
        writeSV(touchInScrollSV, false);
        writeSV(dragInScrollSV, false);
        if (!isDraggingSV.value) {
          return;
        }
        // Interrupted before `onEnd`: spring back to rest.
        writeSV(isDraggingSV, false);
        settleWorklet(0);
      });

    return pan;
  }, [
    baseHeight,
    canSwipeUp,
    confirmingSV,
    currentIndex,
    detentCount,
    detentHeights,
    dismissingSV,
    dragInScrollSV,
    effectiveDySV,
    handleDetentChange,
    handleGestureDismiss,
    handleSwipeUp,
    hasConfirm,
    heightSV,
    isDraggingSV,
    nextHeight,
    prevHeight,
    reduceMotionMode,
    scrollBaselineSV,
    scrollGestures,
    scrollOffsetSV,
    settledHeightSV,
    sheetHeightSV,
    swipeEnabled,
    testID,
    touchInScrollSV,
    translateY,
  ]);

  const horizontalPanGesture = useMemo(() => {
    if (!onSwipeHorizontal) {
      return null;
    }
    return Gesture.Pan()
      .enabled(swipeEnabled)
      .activeOffsetX([-SHEET_HORIZONTAL_ACTIVE_OFFSET_X, SHEET_HORIZONTAL_ACTIVE_OFFSET_X])
      .failOffsetY([-SHEET_HORIZONTAL_FAIL_OFFSET_Y, SHEET_HORIZONTAL_FAIL_OFFSET_Y])
      .withTestId(`${testID}-horizontal-pan`)
      .onEnd((event, success) => {
        'worklet';
        if (!success || dismissingSV.value || confirmingSV.value) {
          return;
        }
        const direction = resolveSheetHorizontalSwipe({
          translationX: event.translationX,
          translationY: event.translationY,
          velocityX: event.velocityX,
        });
        if (direction !== 0) {
          scheduleOnRN(handleSwipeHorizontal, direction);
        }
      });
  }, [confirmingSV, dismissingSV, handleSwipeHorizontal, onSwipeHorizontal, swipeEnabled, testID]);

  const sheetGesture = useMemo(
    () => (horizontalPanGesture ? Gesture.Race(panGesture, horizontalPanGesture) : panGesture),
    [horizontalPanGesture, panGesture],
  );

  const handleSheetLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const measured = event.nativeEvent.layout.height;
      if (measured > 0 && !isDraggingSV.value) {
        writeSV(sheetHeightSV, measured);
      }
    },
    [isDraggingSV, sheetHeightSV],
  );

  const translateStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: translateY.value }],
  }));
  const heightStyle = useAnimatedStyle(() => (hasDetents ? { height: heightSV.value } : {}));
  const backdropStyle = useAnimatedStyle(() => {
    const travel = Math.max(1, sheetHeightSV.value);
    const progress = Math.min(1, Math.max(0, translateY.value / travel));
    return { opacity: 1 - progress };
  });

  const sheetContextValue = useMemo<SwipeDismissSheetContextValue>(
    () => ({ dismiss }),
    [dismiss],
  );
  const scrollContextValue = useMemo<SwipeDismissScrollContextValue>(
    () => ({
      registerScrollGesture,
      touchInScrollSV,
      scrollOffsetSV,
      activeScrollIdSV,
      testID,
    }),
    [activeScrollIdSV, registerScrollGesture, scrollOffsetSV, testID, touchInScrollSV],
  );

  const surfaceStyle: ViewStyle = isBottomSheet
    ? {
        width: '100%',
        backgroundColor: colors.bgCanvas,
        borderTopWidth: 1,
        borderTopColor: colors.borderHairline,
        borderTopLeftRadius: radii.xl,
        borderTopRightRadius: radii.xl,
        borderBottomLeftRadius: 0,
        borderBottomRightRadius: 0,
        paddingLeft: insets.left,
        paddingRight: insets.right,
        paddingBottom: keyboardHeight > 0 ? spacing.sm : Math.max(insets.bottom, spacing.md),
      }
    : resolveTabletCardStyle(colors, radii, spacing.md);

  const resolvedSheetTestID = sheetTestID ?? `${testID}-sheet`;

  const hostContent = (
    <GestureHandlerRootView style={styles.fill}>
      <KeyboardAvoidingView
        testID={testID}
        behavior="padding"
        enabled={avoidKeyboard}
        accessibilityViewIsModal
        onAccessibilityEscape={dismiss}
        style={[styles.fill, isBottomSheet ? styles.rootBottom : styles.rootCentered]}
      >
        <Animated.View
          pointerEvents="box-none"
          style={[StyleSheet.absoluteFill, { backgroundColor: colors.overlayScrim }, backdropStyle]}
        >
          <Pressable
            testID={`${testID}-backdrop`}
            accessibilityRole="button"
            accessibilityLabel={backdropAccessibilityLabel}
            onPress={dismissOnBackdropPress ? dismiss : undefined}
            style={StyleSheet.absoluteFill}
          />
        </Animated.View>

        <GestureDetector gesture={sheetGesture}>
          <Animated.View
            style={[
              isBottomSheet ? styles.wrapperBottom : [styles.wrapperCentered, { maxWidth: tabletMaxWidth }],
              translateStyle,
            ]}
          >
            <Animated.View
              testID={resolvedSheetTestID}
              onLayout={handleSheetLayout}
              style={[
                styles.sheet,
                surfaceStyle,
                { maxHeight: hasDetents ? maxHeight + SHEET_RUBBER_BAND_MAX : maxHeight },
                sheetStyle,
                heightStyle,
              ]}
            >
              {showGrabHandle ? (
                <View style={styles.grabHandleRow}>
                  <View
                    testID={`${testID}-grab-handle`}
                    style={[styles.grabHandle, { backgroundColor: colors.borderStrong }]}
                  />
                </View>
              ) : null}
              <SwipeDismissSheetContext.Provider value={sheetContextValue}>
                <SwipeDismissScrollContext.Provider value={scrollContextValue}>
                  <View style={styles.content}>{children}</View>
                </SwipeDismissScrollContext.Provider>
              </SwipeDismissSheetContext.Provider>
            </Animated.View>
          </Animated.View>
        </GestureDetector>
      </KeyboardAvoidingView>
    </GestureHandlerRootView>
  );

  if (!useModal) {
    return (
      <View pointerEvents="box-none" style={styles.inlineOverlay}>
        {hostContent}
      </View>
    );
  }

  return (
    <Modal
      visible={modalVisible}
      transparent
      animationType="none"
      supportedOrientations={MODAL_SUPPORTED_ORIENTATIONS}
      onRequestClose={dismiss}
    >
      {hostContent}
      <ToastHost modalOverlay />
    </Modal>
  );
}

function resolveTabletCardStyle(
  colors: PaletteColors,
  radii: typeof RadiiTokens,
  bottomPadding: number,
): ViewStyle {
  return {
    width: '100%',
    backgroundColor: colors.bgCanvas,
    borderRadius: radii.none,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    paddingBottom: bottomPadding,
  };
}

let nextScrollableId = 0;

function allocateScrollableId(): number {
  nextScrollableId += 1;
  return nextScrollableId;
}

export interface SwipeDismissScrollableBinding {
  readonly gesture: NativeScrollGesture | null;
  readonly handleScroll: (event: NativeSyntheticEvent<NativeScrollEvent>) => void;
}

/**
 * Connects any scrollable view (`ScrollView`, `FlatList`, `KeyboardAwareScrollView`)
 * to an enclosing `SwipeDismissSheet` or `OverlayDetailHost` so downward drags at
 * `scrollY <= 0` smoothly drag and dismiss the host while normal scrolling works untouched.
 */
export function useSwipeDismissScrollable(
  userOnScroll?: ((event: NativeSyntheticEvent<NativeScrollEvent>) => void) | null,
  gestureTestID?: string,
): SwipeDismissScrollableBinding {
  const ctx = useContext(SwipeDismissScrollContext);
  const [id] = useState(allocateScrollableId);
  const ownOffsetSV = useSharedValue(0);

  const touchInScrollSV = ctx?.touchInScrollSV;
  const scrollOffsetSV = ctx?.scrollOffsetSV;
  const activeScrollIdSV = ctx?.activeScrollIdSV;
  const sheetTestID = ctx?.testID;

  const gesture = useMemo(() => {
    if (!touchInScrollSV || !scrollOffsetSV || !activeScrollIdSV) {
      return null;
    }
    const native = Gesture.Native()
      .onBegin(() => {
        'worklet';
        writeSV(touchInScrollSV, true);
        writeSV(activeScrollIdSV, id);
        writeSV(scrollOffsetSV, ownOffsetSV.value);
      })
      .onFinalize(() => {
        'worklet';
        // The sheet pan copies this flag when it starts, so clearing it here never cuts a
        // drag short; it only stops a stale flag leaking into the next touch when the sheet
        // pan never ran (for example `swipeEnabled={false}`).
        writeSV(touchInScrollSV, false);
      });
    native.withTestId(gestureTestID ?? `${sheetTestID ?? 'swipe-dismiss-sheet'}-scroll-${id}`);
    return native;
  }, [activeScrollIdSV, gestureTestID, id, ownOffsetSV, scrollOffsetSV, sheetTestID, touchInScrollSV]);

  const register = ctx?.registerScrollGesture;
  useEffect(() => {
    if (!gesture || !register) {
      return;
    }
    return register(gesture);
  }, [gesture, register]);

  const handleScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      const y = event.nativeEvent.contentOffset.y;
      writeSV(ownOffsetSV, y);
      if (scrollOffsetSV && activeScrollIdSV && activeScrollIdSV.value === id) {
        writeSV(scrollOffsetSV, y);
      }
      userOnScroll?.(event);
    },
    [activeScrollIdSV, id, ownOffsetSV, scrollOffsetSV, userOnScroll],
  );

  return { gesture, handleScroll };
}

export interface SwipeDismissSheetScrollViewProps extends ScrollViewProps {
  /** Test ID for the scroll view's native gesture (tests only). */
  readonly gestureTestID?: string;
}

/**
 * `ScrollView` for content inside `SwipeDismissSheet` or `OverlayDetailHost`:
 * scrolls normally, and once it is at the top a further downward drag moves
 * (and can dismiss) the enclosing sheet or overlay.
 */
export const SwipeDismissSheetScrollView = forwardRef<React.ComponentRef<typeof ScrollView>, SwipeDismissSheetScrollViewProps>(
  function SwipeDismissSheetScrollView({ onScroll, gestureTestID, ...rest }, ref) {
    const { gesture, handleScroll } = useSwipeDismissScrollable(onScroll, gestureTestID);
    const scroll = (
      <ScrollView
        ref={ref}
        bounces={gesture ? false : undefined}
        overScrollMode={gesture ? 'never' : undefined}
        scrollEventThrottle={16}
        keyboardShouldPersistTaps="handled"
        {...rest}
        onScroll={handleScroll}
      />
    );
    return gesture ? <GestureDetector gesture={gesture}>{scroll}</GestureDetector> : scroll;
  },
);

export interface SwipeDismissSheetFlatListProps<T> extends FlatListProps<T> {
  /** Test ID for the list's native gesture (tests only). */
  readonly gestureTestID?: string;
}

/** `FlatList` counterpart of `SwipeDismissSheetScrollView`. */
export function SwipeDismissSheetFlatList<T>({
  onScroll,
  gestureTestID,
  ...rest
}: SwipeDismissSheetFlatListProps<T>) {
  const { gesture, handleScroll } = useSwipeDismissScrollable(onScroll, gestureTestID);
  const list = (
    <FlatList<T>
      bounces={gesture ? false : undefined}
      overScrollMode={gesture ? 'never' : undefined}
      scrollEventThrottle={16}
      keyboardShouldPersistTaps="handled"
      {...rest}
      // Always off: Fabric's clipping view manager crashes with it on (#1103).
      removeClippedSubviews={false}
      onScroll={handleScroll}
    />
  );
  return gesture ? <GestureDetector gesture={gesture}>{list}</GestureDetector> : list;
}

const styles = StyleSheet.create({
  inlineOverlay: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    zIndex: 25,
  },
  fill: {
    flex: 1,
  },
  rootBottom: {
    justifyContent: 'flex-end',
  },
  rootCentered: {
    justifyContent: 'center',
    alignItems: 'center',
    // Keyboard avoidance owns the bottom padding, so the bottom gap lives on the card.
    paddingHorizontal: 24,
    paddingTop: 24,
  },
  wrapperBottom: {
    width: '100%',
  },
  wrapperCentered: {
    width: '100%',
    marginBottom: 24,
  },
  sheet: {
    overflow: 'hidden',
  },
  content: {
    flexShrink: 1,
    flexGrow: 1,
  },
  grabHandleRow: {
    alignItems: 'center',
    paddingTop: 8,
    paddingBottom: 4,
  },
  grabHandle: {
    width: 36,
    height: 4,
    borderRadius: 2,
  },
});
