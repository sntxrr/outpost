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
  cancelAnimation,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  type SharedValue,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { scheduleOnRN } from 'react-native-worklets';

import { useResponsiveLayout } from '../layout';
import { useTheme, type PaletteColors, type PaletteShadows, type radii as RadiiTokens } from '../theme';
import { MODAL_SUPPORTED_ORIENTATIONS } from './modal-orientations';
import { shadowTokenToStyle } from './shadows';
import {
  SHEET_ACTIVE_OFFSET_Y,
  SHEET_CLOSE_SPRING_CONFIG,
  SHEET_FAIL_OFFSET_X,
  SHEET_OPEN_SPRING_CONFIG,
  SHEET_SETTLE_SPRING_CONFIG,
  computeSheetDragFrame,
  computeSheetMaxHeight,
  resolveDetentHeights,
  resolveSheetRelease,
  type SwipeDismissSheetDetent,
} from './swipe-dismiss-sheet-math';
import { useKeyboardHeight } from './useKeyboardHeight';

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
 * - Bouncy spring open, crisp non-overshooting close.
 * - Swipe down anywhere on the sheet to dismiss; inside `SwipeDismissSheetScrollView` /
 *   `SwipeDismissSheetFlatList` the drag starts once the content is scrolled to the top.
 * - Optional detents for hierarchical sheets and `onSwipeUp` past the top detent.
 * - Optional `confirmDismiss` unsaved-changes guard on every user dismissal.
 * - Keyboard-aware: lifts above the keyboard and shrinks its max height so inputs stay visible.
 * - Single phone look on phones; a centered card honoring all three Surface styles on tablets.
 */
export function SwipeDismissSheet({ visible, ...props }: SwipeDismissSheetProps) {
  if (!visible) {
    return null;
  }
  return <SwipeDismissSheetHost {...props} />;
}

type SwipeDismissSheetHostProps = Omit<SwipeDismissSheetProps, 'visible'>;

function SwipeDismissSheetHost({
  onDismiss,
  children,
  confirmDismiss,
  detents,
  detentIndex,
  initialDetentIndex = 0,
  onDetentIndexChange,
  onSwipeUp,
  swipeEnabled = true,
  dismissOnBackdropPress = true,
  showGrabHandle = true,
  presentation = 'auto',
  maxHeightRatio,
  tabletMaxWidth = 520,
  avoidKeyboard = true,
  backdropAccessibilityLabel = 'Close',
  sheetStyle,
  testID = 'swipe-dismiss-sheet',
  sheetTestID,
}: SwipeDismissSheetHostProps) {
  const { theme, surface } = useTheme();
  const { colors, radii, shadows, spacing } = theme;
  const layout = useResponsiveLayout();
  const insets = useSafeAreaInsets();
  const keyboardHeight = useKeyboardHeight();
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

  const offscreen = layout.windowHeight;
  const translateY = useSharedValue(offscreen);
  const heightSV = useSharedValue(baseHeight ?? 0);
  const sheetHeightSV = useSharedValue(baseHeight ?? maxHeight);
  const isDraggingSV = useSharedValue(false);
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

  // Spring in on open.
  useEffect(() => {
    writeSV(translateY, withSpring(0, SHEET_OPEN_SPRING_CONFIG));
  }, [translateY]);

  // Settle on the current detent whenever it (or its resolved height) changes.
  useEffect(() => {
    if (baseHeight === null || isDraggingSV.value) {
      return;
    }
    writeSV(heightSV, withSpring(baseHeight, SHEET_SETTLE_SPRING_CONFIG));
    writeSV(sheetHeightSV, baseHeight);
  }, [baseHeight, heightSV, isDraggingSV, sheetHeightSV]);

  const settle = useCallback(() => {
    writeSV(translateY, withSpring(0, SHEET_SETTLE_SPRING_CONFIG));
    if (baseHeight !== null) {
      writeSV(heightSV, withSpring(baseHeight, SHEET_SETTLE_SPRING_CONFIG));
    }
  }, [baseHeight, heightSV, translateY]);

  // Bumped each time a dismissal finishes animating out. If the parent keeps the sheet
  // visible anyway, the effect below springs it back so it never lingers as an invisible
  // modal blocking touches.
  const [dismissCount, setDismissCount] = useState(0);
  const handleDismissFinished = useCallback(() => {
    setDismissCount((n) => n + 1);
    onDismiss();
  }, [onDismiss]);

  useEffect(() => {
    if (dismissCount === 0) {
      return;
    }
    writeSV(dismissingSV, false);
    writeSV(translateY, withSpring(0, SHEET_OPEN_SPRING_CONFIG));
  }, [dismissCount, dismissingSV, translateY]);

  const animateOutThenDismiss = useCallback(
    (velocity: number) => {
      if (dismissingSV.value) {
        return;
      }
      writeSV(dismissingSV, true);
      writeSV(
        translateY,
        withSpring(offscreen, { ...SHEET_CLOSE_SPRING_CONFIG, velocity }, (finished) => {
          'worklet';
          if (finished) {
            scheduleOnRN(handleDismissFinished);
          }
        }),
      );
    },
    [dismissingSV, handleDismissFinished, offscreen, translateY],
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
        if (!ok) {
          settle();
          return;
        }
      }
      animateOutThenDismiss(velocity);
    },
    [animateOutThenDismiss, confirmDismiss, confirmingSV, dismissingSV, settle],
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
      onDetentIndexChange?.(nextIndex);
    },
    [isIndexControlled, onDetentIndexChange],
  );

  const handleSwipeUp = useCallback(() => {
    onSwipeUp?.();
  }, [onSwipeUp]);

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
      writeSV(translateY, withSpring(0, { ...SHEET_SETTLE_SPRING_CONFIG, velocity: velocityY }));
      if (baseHeight !== null) {
        writeSV(heightSV, withSpring(baseHeight, SHEET_SETTLE_SPRING_CONFIG));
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
        writeSV(isDraggingSV, true);
        cancelAnimation(translateY);
        cancelAnimation(heightSV);
      })
      .onUpdate((event) => {
        'worklet';
        if (!isDraggingSV.value) {
          return;
        }
        let dy = event.translationY;
        if (touchInScrollSV.value) {
          // Inside scrollable content: the sheet only follows once the content sits at the
          // top, measured from the moment it got there (scroll-at-top-then-swipe-down).
          if (scrollOffsetSV.value > 0.5 && translateY.value <= 0.5) {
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
        const velocityY = touchInScrollSV.value && dy === 0 ? 0 : event.velocityY;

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
          writeSV(translateY, withSpring(0, SHEET_SETTLE_SPRING_CONFIG));
          if (target !== undefined) {
            writeSV(
              heightSV,
              withSpring(target, { ...SHEET_SETTLE_SPRING_CONFIG, velocity: -velocityY }),
            );
            writeSV(sheetHeightSV, target);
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
    currentIndex,
    detentCount,
    detentHeights,
    effectiveDySV,
    handleDetentChange,
    handleGestureDismiss,
    handleSwipeUp,
    hasConfirm,
    heightSV,
    isDraggingSV,
    nextHeight,
    prevHeight,
    scrollBaselineSV,
    scrollGestures,
    scrollOffsetSV,
    sheetHeightSV,
    swipeEnabled,
    testID,
    touchInScrollSV,
    translateY,
  ]);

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

  const contextValue = useMemo<SwipeDismissSheetContextValue>(
    () => ({
      dismiss,
      registerScrollGesture,
      touchInScrollSV,
      scrollOffsetSV,
      activeScrollIdSV,
      testID,
    }),
    [activeScrollIdSV, dismiss, registerScrollGesture, scrollOffsetSV, testID, touchInScrollSV],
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
    : resolveTabletCardStyle(surface, colors, shadows, radii, spacing.md);

  const resolvedSheetTestID = sheetTestID ?? `${testID}-sheet`;

  return (
    <Modal
      visible
      transparent
      animationType="none"
      supportedOrientations={MODAL_SUPPORTED_ORIENTATIONS}
      onRequestClose={dismiss}
    >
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

          <GestureDetector gesture={panGesture}>
            <Animated.View
              style={[
                isBottomSheet ? styles.wrapperBottom : [styles.wrapperCentered, { maxWidth: tabletMaxWidth }],
                translateStyle,
              ]}
            >
              <Animated.View
                testID={resolvedSheetTestID}
                onLayout={handleSheetLayout}
                style={[styles.sheet, surfaceStyle, { maxHeight }, sheetStyle, heightStyle]}
              >
                {showGrabHandle ? (
                  <View style={styles.grabHandleRow}>
                    <View
                      testID={`${testID}-grab-handle`}
                      style={[styles.grabHandle, { backgroundColor: colors.borderStrong }]}
                    />
                  </View>
                ) : null}
                <SwipeDismissSheetContext.Provider value={contextValue}>
                  <View style={styles.content}>{children}</View>
                </SwipeDismissSheetContext.Provider>
              </Animated.View>
            </Animated.View>
          </GestureDetector>
        </KeyboardAvoidingView>
      </GestureHandlerRootView>
    </Modal>
  );
}

function resolveTabletCardStyle(
  surface: string,
  colors: PaletteColors,
  shadows: PaletteShadows,
  radii: typeof RadiiTokens,
  bottomPadding: number,
): ViewStyle {
  if (surface === 'inset') {
    return {
      ...shadowTokenToStyle(shadows.shadowOverlay),
      width: '100%',
      backgroundColor: colors.bgElevated,
      borderRadius: radii.lg,
      borderWidth: 1,
      borderColor: colors.borderHairline,
      paddingBottom: bottomPadding,
    };
  }
  if (surface === 'hybrid') {
    return {
      ...shadowTokenToStyle(shadows.shadowOverlay),
      width: '100%',
      backgroundColor: colors.bgCanvas,
      borderRadius: radii.sheet,
      borderWidth: 1,
      borderColor: colors.borderHairline,
      paddingBottom: bottomPadding,
    };
  }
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

interface SheetScrollableBinding {
  readonly gesture: NativeScrollGesture | null;
  readonly handleScroll: (event: NativeSyntheticEvent<NativeScrollEvent>) => void;
}

function useSheetScrollable(
  userOnScroll: ((event: NativeSyntheticEvent<NativeScrollEvent>) => void) | null | undefined,
  gestureTestID: string | undefined,
): SheetScrollableBinding {
  const ctx = useContext(SwipeDismissSheetContext);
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
    const native = Gesture.Native().onBegin(() => {
      'worklet';
      writeSV(touchInScrollSV, true);
      writeSV(activeScrollIdSV, id);
      writeSV(scrollOffsetSV, ownOffsetSV.value);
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
 * `ScrollView` for content inside `SwipeDismissSheet`: scrolls normally, and once it is at
 * the top a further downward drag moves (and can dismiss) the sheet.
 */
export const SwipeDismissSheetScrollView = forwardRef<React.ComponentRef<typeof ScrollView>, SwipeDismissSheetScrollViewProps>(
  function SwipeDismissSheetScrollView({ onScroll, gestureTestID, ...rest }, ref) {
    const { gesture, handleScroll } = useSheetScrollable(onScroll, gestureTestID);
    const scroll = (
      <ScrollView
        ref={ref}
        bounces={false}
        overScrollMode="never"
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
  const { gesture, handleScroll } = useSheetScrollable(onScroll, gestureTestID);
  const list = (
    <FlatList<T>
      bounces={false}
      overScrollMode="never"
      scrollEventThrottle={16}
      keyboardShouldPersistTaps="handled"
      {...rest}
      onScroll={handleScroll}
    />
  );
  return gesture ? <GestureDetector gesture={gesture}>{list}</GestureDetector> : list;
}

const styles = StyleSheet.create({
  fill: {
    flex: 1,
  },
  rootBottom: {
    justifyContent: 'flex-end',
  },
  rootCentered: {
    justifyContent: 'center',
    alignItems: 'center',
    padding: 24,
  },
  wrapperBottom: {
    width: '100%',
  },
  wrapperCentered: {
    width: '100%',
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
