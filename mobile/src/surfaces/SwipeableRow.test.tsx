import * as Haptics from 'expo-haptics';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import React from 'react';
import { Pressable, StyleSheet, Text } from 'react-native';
import * as GestureHandler from 'react-native-gesture-handler';
import * as Reanimated from 'react-native-reanimated';

import { ThemeProvider } from '@/theme';

import { SwipeableRow, type SwipeableRowAction, type SwipeableRowHandle } from './SwipeableRow';
import {
  SWIPE_ACTIVE_OFFSET_X,
  SWIPE_DEFAULT_ACTION_WIDTH,
  SWIPE_FAIL_OFFSET_Y,
  SWIPE_LEFT_BEZEL_EXCLUSION,
  SWIPE_SPRING_CONFIG,
  applySwipeResistance,
  computeCommitThreshold,
  computeSwipeDragStep,
  isTouchInLeftBezel,
  resolvePanActiveOffsetX,
  resolvePanHitSlop,
  resolveSwipeRelease,
} from './swipeable-row-math';

interface MockPanGesture {
  readonly config: Record<string, unknown>;
  readonly handlers: {
    readonly onBegin?: (event: Record<string, unknown>) => void;
    readonly onStart?: (event: Record<string, unknown>) => void;
    readonly onUpdate?: (event: Record<string, unknown>) => void;
    readonly onEnd?: (event: Record<string, unknown>, success: boolean) => void;
    readonly onFinalize?: (event: Record<string, unknown>, success: boolean) => void;
  };
}

function getMockPanGesture(testId: string): MockPanGesture {
  const mod = GestureHandler as unknown as {
    readonly __getMockGestureByTestId: (id: string) => MockPanGesture | undefined;
  };
  const found = mod.__getMockGestureByTestId(testId);
  if (!found) {
    throw new Error(`Expected mock Gesture.Pan with testId "${testId}"`);
  }
  return found;
}

async function simulatePan(
  testId: string,
  steps: {
    readonly beginX?: number;
    readonly updates?: readonly { readonly translationX: number; readonly velocityX?: number }[];
    readonly end: { readonly translationX: number; readonly velocityX?: number };
    readonly success?: boolean;
  },
) {
  const mod = GestureHandler as unknown as {
    readonly __fireMockPanGesture: (id: string, opts: typeof steps) => void;
  };
  await act(async () => {
    mod.__fireMockPanGesture(testId, steps);
  });
}

describe('swipeable-row-math (pure UI-thread swipe physics & guards)', () => {
  it('computes proportional full-swipe commit threshold strictly past open tray width', () => {
    // 3-action Mail tray (204pt) on standard iPhone width (390pt): max(204 + 72, 0.62 * 390) = max(276, 241.8) = 276
    const threeActionPhone = computeCommitThreshold(3 * SWIPE_DEFAULT_ACTION_WIDTH, 390);
    expect(threeActionPhone).toBe(276);
    expect(threeActionPhone).toBeGreaterThan(204);

    // Narrow phone (320pt) with 3-action tray still stays strictly past open tray width by 72pt
    const threeActionNarrow = computeCommitThreshold(204, 320);
    expect(threeActionNarrow).toBe(276);
    expect(threeActionNarrow).toBeGreaterThan(204);

    // 2-action tray (136pt) on 390pt row uses 62% of row width (241.8 > 208)
    expect(computeCommitThreshold(136, 390)).toBeCloseTo(241.8, 5);

    // 1-action draft tray (84pt) on 390pt row uses 62% of row width (241.8 > 156)
    expect(computeCommitThreshold(84, 390)).toBeCloseTo(241.8, 5);

    // Wide tablet row (768pt) scales proportionally (0.62 * 768 = 476.16 > 276)
    expect(computeCommitThreshold(204, 768)).toBeCloseTo(476.16, 5);
  });

  it('tracks 1:1 up to tray width, applies progressive elastic resistance approaching commit, and rubber-bands beyond', () => {
    const trayWidth = 204;
    const rowWidth = 390;
    const commitThreshold = computeCommitThreshold(trayWidth, rowWidth); // 276

    // 1:1 direct tracking inside the tray range
    expect(applySwipeResistance(-50, trayWidth, commitThreshold, rowWidth, true)).toBe(-50);
    expect(applySwipeResistance(-204, trayWidth, commitThreshold, rowWidth, true)).toBe(-204);

    // Progressive elastic resistance between trayWidth (204) and commitThreshold (276):
    // early step past tray moves more than late step of equal raw delta near commit
    const at224 = Math.abs(applySwipeResistance(-224, trayWidth, commitThreshold, rowWidth, true));
    const at244 = Math.abs(applySwipeResistance(-244, trayWidth, commitThreshold, rowWidth, true));
    const at264 = Math.abs(applySwipeResistance(-264, trayWidth, commitThreshold, rowWidth, true));
    const at276 = Math.abs(applySwipeResistance(-276, trayWidth, commitThreshold, rowWidth, true));

    expect(at224).toBeGreaterThan(204);
    expect(at224).toBeLessThan(224);
    expect(at244 - at224).toBeGreaterThan(at264 - at244);
    expect(at276).toBeGreaterThan(at264);
    expect(at276).toBeLessThan(276);

    // Over-drag past commit threshold rubber-bands gently and stays bounded
    const at340 = Math.abs(applySwipeResistance(-340, trayWidth, commitThreshold, rowWidth, true));
    expect(at340).toBeGreaterThan(at276);
    expect(at340 - at276).toBeLessThan(340 - 276);

    // When full swipe is disabled, tightly rubber-bands past trayWidth
    const disabledOver = Math.abs(
      applySwipeResistance(-320, trayWidth, commitThreshold, rowWidth, false),
    );
    expect(disabledOver).toBeGreaterThan(trayWidth);
    expect(disabledOver).toBeLessThanOrEqual(trayWidth + 32);

    // Zero tray width never translates
    expect(applySwipeResistance(-120, 0, commitThreshold, rowWidth, false)).toBe(0);
  });

  it('strictly blocks commit when sliding a 3-action (204pt) open tray halfway open and back toward closed', () => {
    const base = {
      leftTrayWidth: 204,
      rightTrayWidth: 136,
      rowWidth: 390,
      canFullSwipeLeft: true,
      canFullSwipeRight: true,
    } as const;

    // 1. Open 3-action tray (-204) dragged back halfway toward closed (+102): NEVER arms, snaps closed
    const dragClosingHalfway = computeSwipeDragStep({
      ...base,
      startOffset: -204,
      translationX: 102,
      velocityX: 140,
    });
    expect(dragClosingHalfway.armedSide).toBeNull();
    expect(dragClosingHalfway.activeSide).toBe('left');
    expect(dragClosingHalfway.visualOffset).toBe(-102);

    const releaseClosingHalfway = resolveSwipeRelease({
      ...base,
      startOffset: -204,
      translationX: 102,
      velocityX: 0,
    });
    expect(releaseClosingHalfway.outcome).toBe('close');
    expect(releaseClosingHalfway.commitSide).toBeNull();
    expect(releaseClosingHalfway.nextOpenSide).toBeNull();
    expect(releaseClosingHalfway.targetOffset).toBe(0);

    // 2. Open 3-action tray (-204) nudged slightly toward closed (+12, v=0): bounces back open, NEVER commits
    const releaseSmallWobble = resolveSwipeRelease({
      ...base,
      startOffset: -204,
      translationX: 12,
      velocityX: 0,
    });
    expect(releaseSmallWobble.outcome).toBe('open');
    expect(releaseSmallWobble.commitSide).toBeNull();
    expect(releaseSmallWobble.nextOpenSide).toBe('left');
    expect(releaseSmallWobble.targetOffset).toBe(-204);

    // 3. Closed row dragged halfway open (-160) then slid back toward closed (-110, closing velocity +180):
    // NEVER fires Delete/Archive and snaps closed cleanly
    const releaseBackFromHalfway = resolveSwipeRelease({
      ...base,
      startOffset: 0,
      translationX: -110,
      velocityX: 180,
    });
    expect(releaseBackFromHalfway.outcome).toBe('close');
    expect(releaseBackFromHalfway.commitSide).toBeNull();
    expect(releaseBackFromHalfway.targetOffset).toBe(0);

    // 4. Closed row dragged past 204pt (-215, still below 276pt commit threshold) then released at rest:
    // settles to open tray (-204) and NEVER commits
    const releaseAt215 = resolveSwipeRelease({
      ...base,
      startOffset: 0,
      translationX: -215,
      velocityX: 0,
    });
    expect(releaseAt215.outcome).toBe('open');
    expect(releaseAt215.commitSide).toBeNull();
    expect(releaseAt215.targetOffset).toBe(-204);

    // 5. Right-side open tray (+204) dragged back toward closed (-90): NEVER commits, snaps closed
    const releaseRightClosing = resolveSwipeRelease({
      leftTrayWidth: 136,
      rightTrayWidth: 204,
      rowWidth: 390,
      canFullSwipeLeft: true,
      canFullSwipeRight: true,
      startOffset: 204,
      translationX: -90,
      velocityX: -80,
    });
    expect(releaseRightClosing.outcome).toBe('close');
    expect(releaseRightClosing.commitSide).toBeNull();
    expect(releaseRightClosing.targetOffset).toBe(0);
  });

  it('snaps closed cleanly on closing velocity and blocks commit even past threshold if releasing toward closed', () => {
    const base = {
      leftTrayWidth: 204,
      rightTrayWidth: 136,
      rowWidth: 390,
      canFullSwipeLeft: true,
      canFullSwipeRight: true,
    } as const;

    // Gentle closing flick on an open left tray snaps closed even with tiny drag (+10pt)
    const gentleFlickClose = resolveSwipeRelease({
      ...base,
      startOffset: -204,
      translationX: 10,
      velocityX: 260,
    });
    expect(gentleFlickClose.outcome).toBe('close');
    expect(gentleFlickClose.commitSide).toBeNull();
    expect(gentleFlickClose.targetOffset).toBe(0);

    // Dragged past commit threshold (-282) but flicking back toward closed (+240 pt/s):
    // closing-velocity guard blocks commit and snaps closed cleanly
    const abortCommitByClosingVelocity = resolveSwipeRelease({
      ...base,
      startOffset: 0,
      translationX: -282,
      velocityX: 240,
    });
    expect(abortCommitByClosingVelocity.outcome).toBe('close');
    expect(abortCommitByClosingVelocity.commitSide).toBeNull();
    expect(abortCommitByClosingVelocity.targetOffset).toBe(0);

    // Closing an open left tray past 0 (+260) clamps at 0 instead of popping open the opposite right tray
    const overshootCloseDrag = computeSwipeDragStep({
      ...base,
      startOffset: -204,
      translationX: 260,
      velocityX: 400,
    });
    expect(overshootCloseDrag.visualOffset).toBe(0);
    expect(overshootCloseDrag.activeSide).toBeNull();

    const overshootCloseRelease = resolveSwipeRelease({
      ...base,
      startOffset: -204,
      translationX: 260,
      velocityX: 400,
    });
    expect(overshootCloseRelease.outcome).toBe('close');
    expect(overshootCloseRelease.nextOpenSide).toBeNull();
    expect(overshootCloseRelease.targetOffset).toBe(0);
  });

  it('arms and commits only on deliberate deep swipe strictly past open tray width when full swipe is enabled', () => {
    const base = {
      leftTrayWidth: 204,
      rightTrayWidth: 136,
      rowWidth: 390,
      canFullSwipeLeft: true,
      canFullSwipeRight: true,
    } as const;

    // Just below threshold (-270 < 276): not armed
    expect(
      computeSwipeDragStep({
        ...base,
        startOffset: 0,
        translationX: -270,
        velocityX: -40,
      }).armedSide,
    ).toBeNull();

    // Past threshold (-280 >= 276) with opening/neutral velocity: armed & commits
    const armedStep = computeSwipeDragStep({
      ...base,
      startOffset: 0,
      translationX: -280,
      velocityX: -40,
    });
    expect(armedStep.armedSide).toBe('left');

    const commitRelease = resolveSwipeRelease({
      ...base,
      startOffset: 0,
      translationX: -280,
      velocityX: -40,
    });
    expect(commitRelease.outcome).toBe('commit');
    expect(commitRelease.commitSide).toBe('left');
    expect(commitRelease.nextOpenSide).toBeNull();
    expect(commitRelease.targetOffset).toBe(0);

    // Deep push from an already-open 204pt tray past commit threshold (-290pt) still commits
    // cleanly despite tiny thumb lift-off jitter (-10 pt/s in opening direction), while
    // active closing pull-back (+120 pt/s) or any net closing drag never commits.
    const openTrayJitterStep = computeSwipeDragStep({
      ...base,
      startOffset: -204,
      translationX: -86,
      velocityX: 10,
    });
    expect(openTrayJitterStep.armedSide).toBe('left');

    const openTrayJitterRelease = resolveSwipeRelease({
      ...base,
      startOffset: -204,
      translationX: -86,
      velocityX: 10,
    });
    expect(openTrayJitterRelease.outcome).toBe('commit');
    expect(openTrayJitterRelease.commitSide).toBe('left');

    const openTrayPullBackRelease = resolveSwipeRelease({
      ...base,
      startOffset: -204,
      translationX: -86,
      velocityX: 120,
    });
    expect(openTrayPullBackRelease.outcome).not.toBe('commit');
    expect(openTrayPullBackRelease.commitSide).toBeNull();

    // When canFullSwipeLeft is false (e.g., offline-disabled primary action), never arms or commits
    const disabledStep = computeSwipeDragStep({
      ...base,
      canFullSwipeLeft: false,
      startOffset: 0,
      translationX: -310,
      velocityX: -50,
    });
    expect(disabledStep.armedSide).toBeNull();

    const disabledRelease = resolveSwipeRelease({
      ...base,
      canFullSwipeLeft: false,
      startOffset: 0,
      translationX: -310,
      velocityX: -50,
    });
    expect(disabledRelease.outcome).toBe('open');
    expect(disabledRelease.commitSide).toBeNull();
    expect(disabledRelease.targetOffset).toBe(-204);
  });

  it('excludes the ~20pt outer-left bezel natively and configures direction-aware pan activation and critically damped spring', () => {
    expect(SWIPE_LEFT_BEZEL_EXCLUSION).toBe(20);
    expect(isTouchInLeftBezel(0)).toBe(true);
    expect(isTouchInLeftBezel(12)).toBe(true);
    expect(isTouchInLeftBezel(20)).toBe(true);
    expect(isTouchInLeftBezel(20.1)).toBe(false);
    expect(isTouchInLeftBezel(48)).toBe(false);

    expect(resolvePanHitSlop(20)).toEqual({ left: -20 });
    expect(resolvePanHitSlop(0)).toBeUndefined();

    // Direction-aware activeOffsetX avoids hijacking unsupported directions on single-sided rows
    expect(resolvePanActiveOffsetX(true, true, null)).toEqual([
      -SWIPE_ACTIVE_OFFSET_X,
      SWIPE_ACTIVE_OFFSET_X,
    ]);
    expect(resolvePanActiveOffsetX(true, false, null)).toBe(-SWIPE_ACTIVE_OFFSET_X);
    expect(resolvePanActiveOffsetX(false, true, null)).toBe(SWIPE_ACTIVE_OFFSET_X);
    expect(resolvePanActiveOffsetX(true, false, 'left')).toEqual([
      -SWIPE_ACTIVE_OFFSET_X,
      SWIPE_ACTIVE_OFFSET_X,
    ]);

    // Critically damped Fluid Interfaces spring config (overshootClamping: true)
    expect(SWIPE_SPRING_CONFIG.overshootClamping).toBe(true);
    expect(SWIPE_SPRING_CONFIG.damping).toBeGreaterThan(0);
    expect(SWIPE_SPRING_CONFIG.stiffness).toBeGreaterThan(0);
  });
});

describe('SwipeableRow (UI-thread Reanimated + Gesture.Pan primitive)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  function makeThreeLeftActions(onDelete = jest.fn()): readonly SwipeableRowAction[] {
    return [
      {
        key: 'delete',
        label: 'Delete',
        tone: 'danger',
        icon: () => <Text>DelIcon</Text>,
        testID: 'action-delete',
        commitTestID: 'commit-delete',
        onPress: onDelete,
      },
      {
        key: 'archive',
        label: 'Archive',
        tone: 'accent',
        icon: () => <Text>ArchIcon</Text>,
        testID: 'action-archive',
        onPress: jest.fn(),
      },
      {
        key: 'snooze',
        label: 'Snooze',
        tone: 'warn',
        icon: () => <Text>SnoozeIcon</Text>,
        testID: 'action-snooze',
        onPress: jest.fn(),
      },
    ];
  }

  it('configures native hitSlop bezel exclusion, activeOffsetX/failOffsetY scroll disambiguation, and external gesture composition props', async () => {
    const externalLongPress = GestureHandler.Gesture.LongPress();
    const externalDrag = GestureHandler.Gesture.Pan();

    const view = await render(
      <ThemeProvider initialPaletteId="graphite" initialMode="light">
        <SwipeableRow
          testID="swipe-row-1"
          panTestID="swipe-pan-1"
          leftActions={makeThreeLeftActions()}
          rightActions={[
            {
              key: 'read',
              label: 'Read',
              tone: 'accent',
              icon: () => <Text>ReadIcon</Text>,
              onPress: jest.fn(),
            },
          ]}
          simultaneousWithExternalGesture={externalLongPress}
          blocksExternalGesture={externalDrag}
        >
          <Text>Row Content</Text>
        </SwipeableRow>
      </ThemeProvider>,
    );

    const pan = getMockPanGesture('swipe-pan-1');
    expect(pan.config.hitSlop).toEqual({ left: -SWIPE_LEFT_BEZEL_EXCLUSION });
    expect(pan.config.activeOffsetX).toEqual([-SWIPE_ACTIVE_OFFSET_X, SWIPE_ACTIVE_OFFSET_X]);
    expect(pan.config.failOffsetY).toEqual([-SWIPE_FAIL_OFFSET_Y, SWIPE_FAIL_OFFSET_Y]);
    expect(pan.config.enabled).toBe(true);
    expect(pan.config.simultaneousWith).toEqual([externalLongPress]);
    expect(pan.config.blocksHandlers).toEqual([externalDrag]);

    await view.unmount();
  });

  it('springs a 3-action (204pt) tray open with release velocity and NEVER fires Delete when dragged back toward closed', async () => {
    const onDelete = jest.fn();
    const onOpenSideChange = jest.fn();
    const withSpringMock = Reanimated.withSpring as unknown as jest.Mock;

    function ControlledHarness() {
      const [openSide, setOpenSide] = React.useState<'left' | 'right' | null>(null);
      return (
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <SwipeableRow
            testID="swipe-row-2"
            panTestID="swipe-pan-2"
            leftActions={makeThreeLeftActions(onDelete)}
            openSide={openSide}
            onOpenSideChange={(side) => {
              onOpenSideChange(side);
              setOpenSide(side);
            }}
          >
            <Text>Mail Item</Text>
          </SwipeableRow>
        </ThemeProvider>
      );
    }

    const view = await render(<ControlledHarness />);
    await fireEvent(screen.getByTestId('swipe-row-2'), 'layout', {
      nativeEvent: { layout: { width: 390, height: 72 } },
    });

    // 1. Halfway swipe open (-140pt) -> snaps open to -204pt using critically damped spring + release velocity
    await simulatePan('swipe-pan-2', {
      updates: [{ translationX: -140, velocityX: -320 }],
      end: { translationX: -140, velocityX: -320 },
    });

    expect(onDelete).not.toHaveBeenCalled();
    expect(onOpenSideChange).toHaveBeenLastCalledWith('left');
    expect(screen.getByTestId('action-delete')).toBeTruthy();
    expect(screen.getByTestId('action-archive')).toBeTruthy();
    expect(screen.getByTestId('action-snooze')).toBeTruthy();
    expect(withSpringMock).toHaveBeenCalledWith(
      -204,
      expect.objectContaining({
        overshootClamping: true,
        velocity: -320,
      }),
      expect.any(Function),
    );

    // 2. Slide open 204pt tray back toward closed (+100pt, +180 pt/s): NEVER fires Delete, snaps closed
    withSpringMock.mockClear();
    await simulatePan('swipe-pan-2', {
      updates: [{ translationX: 100, velocityX: 180 }],
      end: { translationX: 100, velocityX: 180 },
    });

    expect(onDelete).not.toHaveBeenCalled();
    expect(onOpenSideChange).toHaveBeenLastCalledWith(null);
    expect(withSpringMock).toHaveBeenCalledWith(
      0,
      expect.objectContaining({
        overshootClamping: true,
        velocity: 180,
      }),
      expect.any(Function),
    );
    expect(screen.queryByTestId('action-delete')).toBeNull();

    await view.unmount();
  });

  it('arms with haptic + expanding primary fill and commits only past proportional full-swipe threshold', async () => {
    const onDelete = jest.fn();
    const hapticSpy = jest
      .spyOn(Haptics, 'impactAsync')
      .mockResolvedValue(undefined);

    const view = await render(
      <ThemeProvider initialPaletteId="graphite" initialMode="light">
        <SwipeableRow
          testID="swipe-row-3"
          panTestID="swipe-pan-3"
          leftActions={makeThreeLeftActions(onDelete)}
        >
          <Text>Full Swipe Item</Text>
        </SwipeableRow>
      </ThemeProvider>,
    );
    await fireEvent(screen.getByTestId('swipe-row-3'), 'layout', {
      nativeEvent: { layout: { width: 390, height: 72 } },
    });

    const pan = getMockPanGesture('swipe-pan-3');
    await act(async () => {
      pan.handlers.onBegin?.({ x: 320, y: 24, absoluteX: 320, absoluteY: 120 });
      pan.handlers.onStart?.({
        x: 320,
        y: 24,
        absoluteX: 320,
        absoluteY: 120,
        translationX: 0,
        translationY: 0,
        velocityX: 0,
        velocityY: 0,
      });
      // At -230pt (< 276pt threshold): NOT armed yet
      pan.handlers.onUpdate?.({
        x: 90,
        y: 24,
        absoluteX: 90,
        absoluteY: 120,
        translationX: -230,
        translationY: 0,
        velocityX: -80,
        velocityY: 0,
      });
    });

    expect(screen.queryByTestId('commit-delete')).toBeNull();
    expect(hapticSpy).not.toHaveBeenCalled();

    // Past 276pt threshold (-285pt): arms, triggers Medium haptic, shows expanding primary commit fill
    await act(async () => {
      pan.handlers.onUpdate?.({
        x: 35,
        y: 24,
        absoluteX: 35,
        absoluteY: 120,
        translationX: -285,
        translationY: 0,
        velocityX: -80,
        velocityY: 0,
      });
    });

    expect(screen.getByTestId('commit-delete')).toBeTruthy();
    expect(hapticSpy).toHaveBeenCalledWith(Haptics.ImpactFeedbackStyle.Medium);

    // Release while armed -> fires primary Delete action and springs back to 0 without outward velocity
    const withSpringMock = Reanimated.withSpring as unknown as jest.Mock;
    withSpringMock.mockClear();
    await act(async () => {
      const endEvent = {
        x: 35,
        y: 24,
        absoluteX: 35,
        absoluteY: 120,
        translationX: -285,
        translationY: 0,
        velocityX: -480,
        velocityY: 0,
      };
      pan.handlers.onEnd?.(endEvent, true);
      pan.handlers.onFinalize?.(endEvent, true);
    });

    expect(onDelete).toHaveBeenCalledTimes(1);
    expect(withSpringMock).toHaveBeenCalledWith(
      0,
      expect.objectContaining({
        velocity: 0,
        overshootClamping: true,
      }),
      expect.any(Function),
    );

    hapticSpy.mockRestore();
    await view.unmount();
  });

  it('NEVER fires Delete/Archive when an armed swipe is cancelled (onEnd success=false)', async () => {
    const onDelete = jest.fn();
    const withSpringMock = Reanimated.withSpring as unknown as jest.Mock;

    // Case 1: Armed swipe from closed cancelled by OS/takeover -> returns to 0, never fires Delete
    const closedView = await render(
      <ThemeProvider initialPaletteId="graphite" initialMode="light">
        <SwipeableRow
          testID="swipe-row-cancel-closed"
          panTestID="swipe-pan-cancel-closed"
          leftActions={makeThreeLeftActions(onDelete)}
        >
          <Text>Cancellable Row</Text>
        </SwipeableRow>
      </ThemeProvider>,
    );
    await fireEvent(screen.getByTestId('swipe-row-cancel-closed'), 'layout', {
      nativeEvent: { layout: { width: 390, height: 72 } },
    });

    withSpringMock.mockClear();
    await simulatePan('swipe-pan-cancel-closed', {
      beginX: 320,
      updates: [{ translationX: -290, velocityX: -80 }],
      end: { translationX: -290, velocityX: -80 },
      success: false,
    });

    expect(onDelete).not.toHaveBeenCalled();
    expect(screen.queryByTestId('commit-delete')).toBeNull();
    expect(withSpringMock).toHaveBeenCalledWith(
      0,
      expect.objectContaining({ overshootClamping: true }),
      expect.any(Function),
    );
    await closedView.unmount();

    // Case 2: Armed deep push from already-open tray cancelled -> returns cleanly to -204, never fires Delete
    const openView = await render(
      <ThemeProvider initialPaletteId="graphite" initialMode="light">
        <SwipeableRow
          testID="swipe-row-cancel-open"
          panTestID="swipe-pan-cancel-open"
          leftActions={makeThreeLeftActions(onDelete)}
          openSide="left"
        >
          <Text>Open Cancellable Row</Text>
        </SwipeableRow>
      </ThemeProvider>,
    );
    await fireEvent(screen.getByTestId('swipe-row-cancel-open'), 'layout', {
      nativeEvent: { layout: { width: 390, height: 72 } },
    });

    withSpringMock.mockClear();
    await simulatePan('swipe-pan-cancel-open', {
      beginX: 260,
      updates: [{ translationX: -90, velocityX: -60 }],
      end: { translationX: -90, velocityX: -60 },
      success: false,
    });

    expect(onDelete).not.toHaveBeenCalled();
    expect(screen.queryByTestId('commit-delete')).toBeNull();
    expect(withSpringMock).toHaveBeenCalledWith(
      -204,
      expect.objectContaining({ overshootClamping: true }),
      expect.any(Function),
    );
    await openView.unmount();
  });

  it('excludes touches inside the 20pt outer-left bezel via native hitSlop and defense-in-depth onBegin guard', async () => {
    const onRightAction = jest.fn();
    const view = await render(
      <ThemeProvider initialPaletteId="graphite" initialMode="light">
        <SwipeableRow
          testID="swipe-row-bezel"
          panTestID="swipe-pan-bezel"
          rightActions={[
            {
              key: 'read',
              label: 'Mark Read',
              tone: 'accent',
              icon: () => <Text>R</Text>,
              onPress: onRightAction,
            },
          ]}
        >
          <Text>Bezel Row</Text>
        </SwipeableRow>
      </ThemeProvider>,
    );

    // Native RNGH hitSlop prevents recognition before touches ever reach AppDrawer / Android Back
    expect(getMockPanGesture('swipe-pan-bezel').config.hitSlop).toEqual({
      left: -SWIPE_LEFT_BEZEL_EXCLUSION,
    });

    // Defense-in-depth onBegin guard also blocks any simulated touch inside the 20pt left bezel
    await simulatePan('swipe-pan-bezel', {
      beginX: 12,
      updates: [{ translationX: 280, velocityX: 100 }],
      end: { translationX: 280, velocityX: 100 },
    });

    expect(onRightAction).not.toHaveBeenCalled();
    await view.unmount();
  });

  it('closes an open row when tapping its foreground without opening the item, and springs closed when openSide resets externally', async () => {
    const onOpenItem = jest.fn();
    const onOpenSideChange = jest.fn();

    const view = await render(
      <ThemeProvider initialPaletteId="graphite" initialMode="light">
        <SwipeableRow
          testID="swipe-row-4"
          panTestID="swipe-pan-4"
          leftActions={makeThreeLeftActions()}
          openSide="left"
          onOpenSideChange={onOpenSideChange}
        >
          <Pressable testID="row-child-press" onPress={onOpenItem}>
            <Text>Openable Item</Text>
          </Pressable>
        </SwipeableRow>
      </ThemeProvider>,
    );

    // Tray is visible and foreground close overlay catches taps
    expect(screen.getByTestId('action-delete')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('swipe-row-4-close-overlay'));
    expect(onOpenSideChange).toHaveBeenCalledWith(null);
    expect(onOpenItem).not.toHaveBeenCalled();

    // External close (e.g., another row opened or list scrolled) springs closed and hides tray
    await view.rerender(
      <ThemeProvider initialPaletteId="graphite" initialMode="light">
        <SwipeableRow
          testID="swipe-row-4"
          panTestID="swipe-pan-4"
          leftActions={makeThreeLeftActions()}
          openSide={null}
          onOpenSideChange={onOpenSideChange}
        >
          <Pressable testID="row-child-press" onPress={onOpenItem}>
            <Text>Openable Item</Text>
          </Pressable>
        </SwipeableRow>
      </ThemeProvider>,
    );

    expect(screen.queryByTestId('action-delete')).toBeNull();
    await view.unmount();
  });

  describe('outer-edge left full swipe (Tasks: Snooze | Delete)', () => {
    function panEvent(translationX: number, velocityX = 0) {
      return {
        x: 320 + translationX,
        y: 24,
        absoluteX: 320 + translationX,
        absoluteY: 120,
        translationX,
        translationY: 0,
        velocityX,
        velocityY: 0,
      };
    }

    async function renderTaskRow(onSnooze: jest.Mock, onDelete: jest.Mock) {
      const view = await render(
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <SwipeableRow
            testID="task-row"
            panTestID="task-pan"
            trayTestID="task-tray"
            enableFullSwipeLeft
            fullSwipeLeftTarget="outer-edge"
            leftActions={[
              {
                key: 'snooze',
                label: 'Snooze',
                tone: 'warn',
                icon: () => <Text>SnoozeIcon</Text>,
                testID: 'task-snooze',
                commitTestID: 'task-commit-snooze',
                onPress: onSnooze,
              },
              {
                key: 'delete',
                label: 'Delete',
                tone: 'danger',
                icon: () => <Text>DelIcon</Text>,
                testID: 'task-delete',
                commitTestID: 'task-commit-delete',
                onPress: onDelete,
              },
            ]}
          >
            <Text>Pay rent</Text>
          </SwipeableRow>
        </ThemeProvider>,
      );
      await fireEvent(screen.getByTestId('task-row'), 'layout', {
        nativeEvent: { layout: { width: 390, height: 64 } },
      });
      return view;
    }

    it('commits the outer-edge Delete (never the inner Snooze) on a deep left swipe, with haptics', async () => {
      const onSnooze = jest.fn();
      const onDelete = jest.fn();
      const hapticSpy = jest.spyOn(Haptics, 'impactAsync').mockResolvedValue(undefined);
      const view = await renderTaskRow(onSnooze, onDelete);
      const pan = getMockPanGesture('task-pan');

      // 2-action tray (136pt) on a 390pt row: threshold = max(136 + 72, 0.62 * 390) = 241.8pt
      await act(async () => {
        pan.handlers.onBegin?.(panEvent(0));
        pan.handlers.onStart?.(panEvent(0));
        pan.handlers.onUpdate?.(panEvent(-180, -90));
      });

      // Past the open tray but before the threshold, Delete (outer edge) stretches to fill
      // the reveal; Snooze keeps its own width.
      const tray = StyleSheet.flatten(screen.getByTestId('task-tray').props.style);
      expect(tray.right).toBe(0);
      expect(tray.left).toBeUndefined();
      expect(tray.width).toBeGreaterThan(136);
      expect(StyleSheet.flatten(screen.getByTestId('task-delete').props.style).flexGrow).toBe(1);
      expect(StyleSheet.flatten(screen.getByTestId('task-snooze').props.style).flexGrow).toBe(0);
      expect(screen.queryByTestId('task-commit-delete')).toBeNull();

      await act(async () => {
        pan.handlers.onUpdate?.(panEvent(-260, -90));
      });
      expect(screen.getByTestId('task-commit-delete')).toBeTruthy();
      expect(screen.queryByTestId('task-commit-snooze')).toBeNull();
      expect(hapticSpy).toHaveBeenCalledWith(Haptics.ImpactFeedbackStyle.Medium);

      await act(async () => {
        const end = panEvent(-260, -420);
        pan.handlers.onEnd?.(end, true);
        pan.handlers.onFinalize?.(end, true);
      });
      expect(onDelete).toHaveBeenCalledTimes(1);
      expect(onSnooze).not.toHaveBeenCalled();
      expect(hapticSpy).toHaveBeenCalledWith(Haptics.ImpactFeedbackStyle.Light);

      hapticSpy.mockRestore();
      await view.unmount();
    });

    it('keeps the closing-direction guard: pulling an open tray back toward closed never deletes', async () => {
      const onSnooze = jest.fn();
      const onDelete = jest.fn();
      const view = await renderTaskRow(onSnooze, onDelete);
      const pan = getMockPanGesture('task-pan');

      // Open the tray (136pt) with a short swipe.
      await act(async () => {
        pan.handlers.onBegin?.(panEvent(0));
        pan.handlers.onStart?.(panEvent(0));
        pan.handlers.onUpdate?.(panEvent(-120, -200));
        const end = panEvent(-120, -200);
        pan.handlers.onEnd?.(end, true);
        pan.handlers.onFinalize?.(end, true);
      });
      expect(screen.getByTestId('task-delete')).toBeTruthy();

      // From open, push deep past the threshold, then drag back toward closed and release.
      await act(async () => {
        pan.handlers.onBegin?.(panEvent(0));
        pan.handlers.onStart?.(panEvent(0));
        pan.handlers.onUpdate?.(panEvent(-160, -300));
        pan.handlers.onUpdate?.(panEvent(-60, 400));
        const end = panEvent(-60, 400);
        pan.handlers.onEnd?.(end, true);
        pan.handlers.onFinalize?.(end, true);
      });
      expect(onDelete).not.toHaveBeenCalled();
      expect(onSnooze).not.toHaveBeenCalled();

      await view.unmount();
    });
  });

  it('lets a row lifted for drag reordering draw outside its bounds instead of clipping it', async () => {
    const view = await render(
      <ThemeProvider initialPaletteId="graphite" initialMode="light">
        <SwipeableRow
          testID="lift-row"
          leftActions={makeThreeLeftActions()}
          containerStyle={{ borderRadius: 10, overflow: 'hidden' }}
        >
          <Text>Lifted</Text>
        </SwipeableRow>
      </ThemeProvider>,
    );
    const resting = StyleSheet.flatten(screen.getByTestId('lift-row').props.style);
    expect(resting.overflow).toBe('hidden');

    await view.rerender(
      <ThemeProvider initialPaletteId="graphite" initialMode="light">
        <SwipeableRow
          testID="lift-row"
          leftActions={makeThreeLeftActions()}
          containerStyle={{ borderRadius: 10, overflow: 'hidden' }}
          dragLifted
        >
          <Text>Lifted</Text>
        </SwipeableRow>
      </ThemeProvider>,
    );
    const lifted = StyleSheet.flatten(screen.getByTestId('lift-row').props.style);
    expect(lifted.overflow).toBe('visible');
    expect(lifted.zIndex).toBeGreaterThan(0);
    // Card rounding from the caller is kept.
    expect(lifted.borderRadius).toBe(10);

    await view.unmount();
  });

  describe('removing vs in-place action lifecycle (Fluid Interfaces)', () => {
    interface HeldSpring {
      readonly toValue: number;
      readonly config: Record<string, unknown> | undefined;
      readonly finish: (finished: boolean) => void;
    }

    function interceptSprings() {
      const mocked = Reanimated as unknown as {
        readonly withSpring: jest.Mock;
        readonly cancelAnimation: jest.Mock;
      };
      const original = mocked.withSpring.getMockImplementation();
      const held: HeldSpring[] = [];
      mocked.withSpring.mockImplementation(
        (
          toValue: number,
          config?: Record<string, unknown>,
          callback?: (finished?: boolean, current?: number) => void,
        ) => {
          held.push({
            toValue,
            config,
            finish: (finished: boolean) => callback?.(finished, toValue),
          });
          return toValue;
        },
      );
      return {
        held,
        cancelAnimation: mocked.cancelAnimation,
        restore: () => mocked.withSpring.mockImplementation(original),
      };
    }

    it('animates removing full-swipe off-screen with release velocity and collapses height to 0 BEFORE invoking onPress, preventing double-triggers', async () => {
      const onDelete = jest.fn();
      const interceptor = interceptSprings();
      try {
        const view = await render(
          <ThemeProvider initialPaletteId="graphite" initialMode="light">
            <SwipeableRow
              testID="removing-row"
              panTestID="removing-pan"
              leftActions={[
                {
                  key: 'delete',
                  label: 'Delete',
                  tone: 'danger',
                  kind: 'removing',
                  icon: () => <Text>DelIcon</Text>,
                  testID: 'removing-delete',
                  commitTestID: 'removing-commit-delete',
                  onPress: onDelete,
                },
              ]}
            >
              <Text>Removable Email</Text>
            </SwipeableRow>
          </ThemeProvider>,
        );

        await fireEvent(screen.getByTestId('removing-row'), 'layout', {
          nativeEvent: { layout: { width: 390, height: 72 } },
        });

        // Full swipe past threshold with release velocity -780 pt/s
        await simulatePan('removing-pan', {
          beginX: 340,
          updates: [{ translationX: -270, velocityX: -780 }],
          end: { translationX: -270, velocityX: -780 },
        });

        // Phase 1: off-screen exit spring carrying release velocity; onPress NOT called yet
        expect(onDelete).not.toHaveBeenCalled();
        expect(interceptor.held).toHaveLength(1);
        expect(interceptor.held[0]?.toValue).toBeLessThan(-390);
        expect(interceptor.held[0]?.config).toEqual(
          expect.objectContaining({
            velocity: -780,
            overshootClamping: true,
            reduceMotion: Reanimated.ReduceMotion.System,
          }),
        );

        // Attempting a second swipe while removing is in flight is ignored
        await simulatePan('removing-pan', {
          beginX: 340,
          updates: [{ translationX: -270, velocityX: -600 }],
          end: { translationX: -270, velocityX: -600 },
        });
        expect(interceptor.held).toHaveLength(1);
        expect(onDelete).not.toHaveBeenCalled();

        // Finish Phase 1 -> starts Phase 2 height collapse to 0; onPress STILL not called
        await act(async () => {
          interceptor.held[0]?.finish(true);
        });
        expect(onDelete).not.toHaveBeenCalled();
        expect(interceptor.held).toHaveLength(2);
        expect(interceptor.held[1]?.toValue).toBe(0);
        expect(interceptor.held[1]?.config).toEqual(
          expect.objectContaining({
            overshootClamping: true,
            reduceMotion: Reanimated.ReduceMotion.System,
          }),
        );

        // Finish Phase 2 -> invokes removal callback ONCE and row stays collapsed at height 0
        await act(async () => {
          interceptor.held[1]?.finish(true);
        });
        expect(onDelete).toHaveBeenCalledTimes(1);

        const collapsedStyle = StyleSheet.flatten(screen.getByTestId('removing-row').props.style);
        expect(collapsedStyle.height).toBe(0);

        // Extra stale callback or second gesture never double-triggers onPress
        await act(async () => {
          interceptor.held[1]?.finish(true);
        });
        await simulatePan('removing-pan', {
          beginX: 340,
          updates: [{ translationX: -270, velocityX: -600 }],
          end: { translationX: -270, velocityX: -600 },
        });
        expect(onDelete).toHaveBeenCalledTimes(1);

        await view.unmount();
      } finally {
        interceptor.restore();
      }
    });

    it('animates removing tray-button tap off-screen and collapses even when controlled openSide resets to null', async () => {
      const onDelete = jest.fn();
      const interceptor = interceptSprings();
      try {
        function ControlledRow() {
          const [openSide, setOpenSide] = React.useState<'left' | 'right' | null>('left');
          return (
            <ThemeProvider initialPaletteId="graphite" initialMode="light">
              <SwipeableRow
                testID="tray-removing-row"
                panTestID="tray-removing-pan"
                openSide={openSide}
                onOpenSideChange={setOpenSide}
                leftActions={[
                  {
                    key: 'delete',
                    label: 'Delete',
                    tone: 'danger',
                    kind: 'removing',
                    icon: () => <Text>DelIcon</Text>,
                    testID: 'tray-removing-delete',
                    onPress: onDelete,
                  },
                ]}
              >
                <Text>Row with Open Tray</Text>
              </SwipeableRow>
            </ThemeProvider>
          );
        }

        const view = await render(<ControlledRow />);
        await fireEvent(screen.getByTestId('tray-removing-row'), 'layout', {
          nativeEvent: { layout: { width: 390, height: 68 } },
        });
        interceptor.held.length = 0;

        // Tapping the Delete button twice triggers only one off-screen exit + collapse
        await fireEvent.press(screen.getByTestId('tray-removing-delete'));
        expect(onDelete).not.toHaveBeenCalled();
        expect(interceptor.held).toHaveLength(1);
        expect(interceptor.held[0]?.toValue).toBeLessThan(-390);

        // Complete exit -> collapse -> callback fires once
        await act(async () => {
          interceptor.held[0]?.finish(true);
        });
        expect(onDelete).not.toHaveBeenCalled();
        expect(interceptor.held).toHaveLength(2);
        expect(interceptor.held[1]?.toValue).toBe(0);

        await act(async () => {
          interceptor.held[1]?.finish(true);
        });
        expect(onDelete).toHaveBeenCalledTimes(1);

        await view.unmount();
      } finally {
        interceptor.restore();
      }
    });

    it('cancels animations and never invokes onPress if unmounted mid-collapse', async () => {
      const onDelete = jest.fn();
      const interceptor = interceptSprings();
      try {
        const view = await render(
          <ThemeProvider initialPaletteId="graphite" initialMode="light">
            <SwipeableRow
              testID="unmount-row"
              panTestID="unmount-pan"
              leftActions={[
                {
                  key: 'archive',
                  label: 'Archive',
                  tone: 'accent',
                  kind: 'removing',
                  icon: () => <Text>Arch</Text>,
                  onPress: onDelete,
                },
              ]}
            >
              <Text>Unmounting Row</Text>
            </SwipeableRow>
          </ThemeProvider>,
        );
        await fireEvent(screen.getByTestId('unmount-row'), 'layout', {
          nativeEvent: { layout: { width: 390, height: 72 } },
        });

        await simulatePan('unmount-pan', {
          beginX: 340,
          updates: [{ translationX: -270, velocityX: -500 }],
          end: { translationX: -270, velocityX: -500 },
        });
        await act(async () => {
          interceptor.held[0]?.finish(true);
        });
        expect(interceptor.held).toHaveLength(2);

        interceptor.cancelAnimation.mockClear();
        await view.unmount();
        expect(interceptor.cancelAnimation).toHaveBeenCalled();

        // Late spring callback after unmount is a safe no-op
        await act(async () => {
          interceptor.held[1]?.finish(true);
        });
        expect(onDelete).not.toHaveBeenCalled();
      } finally {
        interceptor.restore();
      }
    });

    it('restores the row cleanly without leaving it collapsed when removal is cancelled or animation is interrupted', async () => {
      // 1. Async removal returns false (e.g. user cancelled confirmation) -> row restores and can be swiped again
      const onDelete = jest.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      const view = await render(
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <SwipeableRow
            testID="restore-row"
            panTestID="restore-pan"
            leftActions={[
              {
                key: 'delete',
                label: 'Delete',
                tone: 'danger',
                kind: 'removing',
                icon: () => <Text>Del</Text>,
                onPress: onDelete,
              },
            ]}
          >
            <Text>Restorable Row</Text>
          </SwipeableRow>
        </ThemeProvider>,
      );
      await fireEvent(screen.getByTestId('restore-row'), 'layout', {
        nativeEvent: { layout: { width: 390, height: 72 } },
      });

      await simulatePan('restore-pan', {
        beginX: 340,
        updates: [{ translationX: -270, velocityX: -500 }],
        end: { translationX: -270, velocityX: -500 },
      });
      await act(async () => {
        await Promise.resolve();
      });

      expect(onDelete).toHaveBeenCalledTimes(1);
      // Height constraint cleared via concrete `null` (YGValueUndefined) after restore
      const restoredStyle = StyleSheet.flatten(screen.getByTestId('restore-row').props.style);
      expect(restoredStyle.height).toBeNull();
      expect(restoredStyle.opacity).toBe(1);

      // Row can be swiped and removed again after restoration
      await simulatePan('restore-pan', {
        beginX: 340,
        updates: [{ translationX: -270, velocityX: -500 }],
        end: { translationX: -270, velocityX: -500 },
      });
      expect(onDelete).toHaveBeenCalledTimes(2);
      await view.unmount();

      // 2. Interrupted off-screen exit (finished = false) never calls onPress and unlocks row
      const onInterruptedDelete = jest.fn();
      const interceptor = interceptSprings();
      try {
        const interruptedView = await render(
          <ThemeProvider initialPaletteId="graphite" initialMode="light">
            <SwipeableRow
              testID="interrupted-row"
              panTestID="interrupted-pan"
              leftActions={[
                {
                  key: 'delete',
                  label: 'Delete',
                  tone: 'danger',
                  kind: 'removing',
                  icon: () => <Text>Del</Text>,
                  onPress: onInterruptedDelete,
                },
              ]}
            >
              <Text>Interrupted Row</Text>
            </SwipeableRow>
          </ThemeProvider>,
        );
        await fireEvent(screen.getByTestId('interrupted-row'), 'layout', {
          nativeEvent: { layout: { width: 390, height: 72 } },
        });

        await simulatePan('interrupted-pan', {
          beginX: 340,
          updates: [{ translationX: -270, velocityX: -500 }],
          end: { translationX: -270, velocityX: -500 },
        });
        await act(async () => {
          interceptor.held[0]?.finish(false);
        });
        expect(onInterruptedDelete).not.toHaveBeenCalled();

        // Finish restore spring -> row is usable again
        const restoreSpring = interceptor.held[interceptor.held.length - 1];
        await act(async () => {
          restoreSpring?.finish(true);
        });
        const styleAfterInterrupt = StyleSheet.flatten(
          screen.getByTestId('interrupted-row').props.style,
        );
        expect(styleAfterInterrupt.height).toBeNull();
        expect(styleAfterInterrupt.opacity).toBe(1);

        await interruptedView.unmount();
      } finally {
        interceptor.restore();
      }
    });

    it('keeps in-place actions uncollapsed with threshold detent haptic and calm spring return, and honors reduceMotion', async () => {
      const onPin = jest.fn();
      const hapticSpy = jest.spyOn(Haptics, 'impactAsync').mockResolvedValue(undefined);
      const withSpringMock = Reanimated.withSpring as unknown as jest.Mock;
      withSpringMock.mockClear();

      const view = await render(
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <SwipeableRow
            testID="inplace-row"
            panTestID="inplace-pan"
            reduceMotion
            rightActions={[
              {
                key: 'pin',
                label: 'Pin',
                tone: 'accent',
                kind: 'in-place',
                icon: () => <Text>Pin</Text>,
                onPress: onPin,
              },
            ]}
          >
            <Text>Pinnable Note</Text>
          </SwipeableRow>
        </ThemeProvider>,
      );
      await fireEvent(screen.getByTestId('inplace-row'), 'layout', {
        nativeEvent: { layout: { width: 390, height: 64 } },
      });

      await simulatePan('inplace-pan', {
        beginX: 40,
        updates: [{ translationX: 260, velocityX: 300 }],
        end: { translationX: 260, velocityX: 300 },
      });

      expect(onPin).toHaveBeenCalledTimes(1);
      expect(hapticSpy).toHaveBeenCalledWith(Haptics.ImpactFeedbackStyle.Medium);
      expect(hapticSpy).toHaveBeenCalledWith(Haptics.ImpactFeedbackStyle.Light);
      expect(StyleSheet.flatten(screen.getByTestId('inplace-row').props.style).height).toBeNull();
      expect(withSpringMock).toHaveBeenCalledWith(
        0,
        expect.objectContaining({
          overshootClamping: true,
          reduceMotion: Reanimated.ReduceMotion.Always,
        }),
        expect.any(Function),
      );

      hapticSpy.mockRestore();
      await view.unmount();
    });

    it('animates right-side removing actions (Complete-and-remove) off-screen to the right and invokes onPress even without prior height measurement', async () => {
      const onComplete = jest.fn();
      const interceptor = interceptSprings();
      try {
        const view = await render(
          <ThemeProvider initialPaletteId="graphite" initialMode="light">
            <SwipeableRow
              testID="right-removing-row"
              panTestID="right-removing-pan"
              rightActions={[
                {
                  key: 'complete',
                  label: 'Complete',
                  tone: 'accent',
                  kind: 'removing',
                  icon: () => <Text>Check</Text>,
                  onPress: onComplete,
                },
              ]}
            >
              <Text>Task to Complete</Text>
            </SwipeableRow>
          </ThemeProvider>,
        );

        // Intentionally skip onLayout so rowHeight stays 0: must still exit right and invoke onPress once
        await simulatePan('right-removing-pan', {
          beginX: 40,
          updates: [{ translationX: 270, velocityX: 640 }],
          end: { translationX: 270, velocityX: 640 },
        });

        expect(onComplete).not.toHaveBeenCalled();
        expect(interceptor.held).toHaveLength(1);
        expect(interceptor.held[0]?.toValue).toBeGreaterThan(390);
        expect(interceptor.held[0]?.config).toEqual(
          expect.objectContaining({
            velocity: 640,
            overshootClamping: true,
          }),
        );

        await act(async () => {
          interceptor.held[0]?.finish(true);
        });
        expect(onComplete).toHaveBeenCalledTimes(1);

        await view.unmount();
      } finally {
        interceptor.restore();
      }
    });

    it('restores height and horizontal position cleanly when Phase 2 height collapse is interrupted or removal rejects', async () => {
      // 1. Phase 2 height collapse interrupted (finished = false): restores height back to auto, never calls onPress
      const onInterrupted = jest.fn();
      const interceptor = interceptSprings();
      try {
        const view = await render(
          <ThemeProvider initialPaletteId="graphite" initialMode="light">
            <SwipeableRow
              testID="collapse-interrupt-row"
              panTestID="collapse-interrupt-pan"
              leftActions={[
                {
                  key: 'delete',
                  label: 'Delete',
                  tone: 'danger',
                  kind: 'removing',
                  icon: () => <Text>Del</Text>,
                  onPress: onInterrupted,
                },
              ]}
            >
              <Text>Phase 2 Interrupted</Text>
            </SwipeableRow>
          </ThemeProvider>,
        );
        await fireEvent(screen.getByTestId('collapse-interrupt-row'), 'layout', {
          nativeEvent: { layout: { width: 390, height: 72 } },
        });

        await simulatePan('collapse-interrupt-pan', {
          beginX: 340,
          updates: [{ translationX: -270, velocityX: -600 }],
          end: { translationX: -270, velocityX: -600 },
        });
        // Complete Phase 1 (off-screen exit) -> starts Phase 2 (height collapse)
        await act(async () => {
          interceptor.held[0]?.finish(true);
        });
        expect(interceptor.held).toHaveLength(2);
        // Interrupt Phase 2 -> starts restore height spring (72) and restore translateX spring (0)
        await act(async () => {
          interceptor.held[1]?.finish(false);
        });
        expect(onInterrupted).not.toHaveBeenCalled();
        expect(interceptor.held).toHaveLength(4);
        expect(interceptor.held[2]?.toValue).toBe(72);
        expect(interceptor.held[3]?.toValue).toBe(0);

        await act(async () => {
          interceptor.held[2]?.finish(true);
          interceptor.held[3]?.finish(true);
        });
        expect(
          StyleSheet.flatten(screen.getByTestId('collapse-interrupt-row').props.style).height,
        ).toBeNull();

        await view.unmount();
      } finally {
        interceptor.restore();
      }

      // 2. Rejected async onPress restores row so it never stays stuck collapsed
      const onReject = jest.fn().mockRejectedValueOnce(new Error('network error'));
      const rejectedView = await render(
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <SwipeableRow
            testID="reject-row"
            panTestID="reject-pan"
            leftActions={[
              {
                key: 'delete',
                label: 'Delete',
                tone: 'danger',
                kind: 'removing',
                icon: () => <Text>Del</Text>,
                onPress: onReject,
              },
            ]}
          >
            <Text>Rejected Removal</Text>
          </SwipeableRow>
        </ThemeProvider>,
      );
      await fireEvent(screen.getByTestId('reject-row'), 'layout', {
        nativeEvent: { layout: { width: 390, height: 72 } },
      });

      await simulatePan('reject-pan', {
        beginX: 340,
        updates: [{ translationX: -270, velocityX: -500 }],
        end: { translationX: -270, velocityX: -500 },
      });
      await act(async () => {
        await Promise.resolve();
      });

      expect(onReject).toHaveBeenCalledTimes(1);
      expect(StyleSheet.flatten(screen.getByTestId('reject-row').props.style).height).toBeNull();
      expect(StyleSheet.flatten(screen.getByTestId('reject-row').props.style).opacity).toBe(1);

      // Re-lifting after a cancelled removal must keep overflow: 'visible' and concrete cleared height
      await rejectedView.rerender(
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <SwipeableRow
            testID="reject-row"
            panTestID="reject-pan"
            dragLifted
            leftActions={[
              {
                key: 'delete',
                label: 'Delete',
                tone: 'danger',
                kind: 'removing',
                icon: () => <Text>Del</Text>,
                onPress: onReject,
              },
            ]}
          >
            <Text>Rejected Removal</Text>
          </SwipeableRow>
        </ThemeProvider>,
      );
      const liftedAfterCancel = StyleSheet.flatten(screen.getByTestId('reject-row').props.style);
      expect(liftedAfterCancel.height).toBeNull();
      expect(liftedAfterCancel.overflow).toBe('visible');
      await rejectedView.unmount();
    });

    it('recovers a mounted collapsed row via imperative restore() and resetKey changes (Undo / cell reuse)', async () => {
      const onDelete = jest.fn();
      const rowRef = React.createRef<SwipeableRowHandle>();

      const renderRow = (resetKey: string) => (
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <SwipeableRow
            ref={rowRef}
            testID="recoverable-row"
            panTestID="recoverable-pan"
            resetKey={resetKey}
            leftActions={[
              {
                key: 'delete',
                label: 'Delete',
                tone: 'danger',
                kind: 'removing',
                icon: () => <Text>Del</Text>,
                onPress: onDelete,
              },
            ]}
          >
            <Text>Recoverable Row</Text>
          </SwipeableRow>
        </ThemeProvider>
      );

      const view = await render(renderRow('item-1'));
      await fireEvent(screen.getByTestId('recoverable-row'), 'layout', {
        nativeEvent: { layout: { width: 390, height: 72 } },
      });

      // 1. Complete a void removing action -> row stays collapsed at height 0
      await simulatePan('recoverable-pan', {
        beginX: 340,
        updates: [{ translationX: -270, velocityX: -600 }],
        end: { translationX: -270, velocityX: -600 },
      });
      expect(onDelete).toHaveBeenCalledTimes(1);
      expect(StyleSheet.flatten(screen.getByTestId('recoverable-row').props.style).height).toBe(0);

      // 2. Imperative restore() brings the mounted row back to intrinsic height and re-enables swipe
      await act(async () => {
        rowRef.current?.restore();
      });
      expect(
        StyleSheet.flatten(screen.getByTestId('recoverable-row').props.style).height,
      ).toBeNull();

      await simulatePan('recoverable-pan', {
        beginX: 340,
        updates: [{ translationX: -270, velocityX: -600 }],
        end: { translationX: -270, velocityX: -600 },
      });
      expect(onDelete).toHaveBeenCalledTimes(2);
      expect(StyleSheet.flatten(screen.getByTestId('recoverable-row').props.style).height).toBe(0);

      // 3. Changing resetKey (e.g. recycled cell for item-2) immediately resets collapse & swipe state
      await view.rerender(renderRow('item-2'));
      expect(
        StyleSheet.flatten(screen.getByTestId('recoverable-row').props.style).height,
      ).toBeNull();

      await simulatePan('recoverable-pan', {
        beginX: 340,
        updates: [{ translationX: -270, velocityX: -600 }],
        end: { translationX: -270, velocityX: -600 },
      });
      expect(onDelete).toHaveBeenCalledTimes(3);

      await view.unmount();
    });
  });

  describe('Android Fabric view-tree stability (#1309)', () => {
    it('enforces unconditional collapsable={false} wrappers and keeps the tray sibling unconditionally mounted before GestureDetector without inserting/removing siblings', async () => {
      const onDelete = jest.fn();
      const view = await render(
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <SwipeableRow
            testID="fabric-row"
            trayTestID="fabric-tray"
            foregroundTestID="fabric-fg"
            panTestID="fabric-pan"
            leftActions={makeThreeLeftActions(onDelete)}
          >
            <Text>Fabric Stable Row</Text>
          </SwipeableRow>
        </ThemeProvider>,
      );

      // 1. Resting state: container, tray, and foreground ALL exist with collapsable={false}
      const containerClosed = screen.getByTestId('fabric-row');
      const trayClosed = screen.getByTestId('fabric-tray');
      const fgClosed = screen.getByTestId('fabric-fg');
      expect(containerClosed.props.collapsable).toBe(false);
      expect(trayClosed.props.collapsable).toBe(false);
      expect(fgClosed.props.collapsable).toBe(false);
      expect(trayClosed.props.pointerEvents).toBe('none');
      expect(screen.queryByTestId('action-delete')).toBeNull();

      // Container keeps stable 2-child structure [tray, foreground] when closed
      const closedChildren = React.Children.toArray(containerClosed.props.children);
      expect(closedChildren).toHaveLength(2);

      // 2. Open left tray -> same 2-child structure, collapsable={false} preserved, actions mount inside tray
      await fireEvent(containerClosed, 'layout', {
        nativeEvent: { layout: { width: 390, height: 72 } },
      });
      await simulatePan('fabric-pan', {
        updates: [{ translationX: -140, velocityX: -280 }],
        end: { translationX: -140, velocityX: -280 },
      });

      const containerOpen = screen.getByTestId('fabric-row');
      const trayOpen = screen.getByTestId('fabric-tray');
      const fgOpen = screen.getByTestId('fabric-fg');
      expect(containerOpen.props.collapsable).toBe(false);
      expect(trayOpen.props.collapsable).toBe(false);
      expect(fgOpen.props.collapsable).toBe(false);
      expect(trayOpen.props.pointerEvents).toBe('auto');
      expect(screen.getByTestId('action-delete')).toBeTruthy();
      expect(React.Children.toArray(containerOpen.props.children)).toHaveLength(2);

      // 3. Close back to resting -> tray remains mounted with pointerEvents="none", actions unmount inside it
      await simulatePan('fabric-pan', {
        updates: [{ translationX: 120, velocityX: 240 }],
        end: { translationX: 120, velocityX: 240 },
      });
      expect(screen.getByTestId('fabric-tray').props.pointerEvents).toBe('none');
      expect(screen.queryByTestId('action-delete')).toBeNull();
      expect(React.Children.toArray(screen.getByTestId('fabric-row').props.children)).toHaveLength(2);

      await view.unmount();
    });

    it('never writes height:"auto" or undefined during removing exit/collapse/restore, clears collapsed height with concrete null/1, and clears outer-edge tray width when action count drops', async () => {
      const observedHeights: unknown[] = [];
      const observedOpacities: unknown[] = [];
      const useAnimatedStyleSpy = jest.spyOn(Reanimated, 'useAnimatedStyle');
      const origImpl = useAnimatedStyleSpy.getMockImplementation();
      useAnimatedStyleSpy.mockImplementation(((updater: () => Record<string, unknown>) => {
        const result = (
          origImpl ? origImpl(updater as never) : updater()
        ) as unknown as Record<string, unknown>;
        if (result && 'height' in result) {
          observedHeights.push(result.height);
          observedOpacities.push(result.opacity);
        }
        return result;
      }) as unknown as typeof Reanimated.useAnimatedStyle);

      const onDelete = jest.fn();
      const renderRow = (resetKey: string, extraAction = false) => (
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <SwipeableRow
            testID="fabric-collapse-row"
            trayTestID="fabric-collapse-tray"
            panTestID="fabric-collapse-pan"
            resetKey={resetKey}
            fullSwipeLeftTarget="outer-edge"
            leftActions={[
              ...(extraAction
                ? [
                    {
                      key: 'snooze',
                      label: 'Snooze',
                      tone: 'warn' as const,
                      icon: () => <Text>Snz</Text>,
                      onPress: jest.fn(),
                    },
                  ]
                : []),
              {
                key: 'delete',
                label: 'Delete',
                tone: 'danger',
                kind: 'removing',
                icon: () => <Text>Del</Text>,
                onPress: onDelete,
              },
            ]}
          >
            <Text>No Auto Height Row</Text>
          </SwipeableRow>
        </ThemeProvider>
      );

      try {
        const view = await render(renderRow('item-a:0', true));
        await fireEvent(screen.getByTestId('fabric-collapse-row'), 'layout', {
          nativeEvent: { layout: { width: 390, height: 72 } },
        });

        // Two outer-edge left actions -> tray width is a concrete number (0 at rest)
        expect(
          typeof StyleSheet.flatten(screen.getByTestId('fabric-collapse-tray').props.style).width,
        ).toBe('number');

        // Dropping to one left action transitions out of outer-edge mode and emits concrete
        // `width: null` so Fabric clears the previous numeric width instead of leaving it stuck at 0
        await view.rerender(renderRow('item-a:0', false));
        expect(
          StyleSheet.flatten(screen.getByTestId('fabric-collapse-tray').props.style).width,
        ).toBeNull();

        await simulatePan('fabric-collapse-pan', {
          beginX: 340,
          updates: [{ translationX: -270, velocityX: -620 }],
          end: { translationX: -270, velocityX: -620 },
        });
        expect(onDelete).toHaveBeenCalledTimes(1);
        expect(
          StyleSheet.flatten(screen.getByTestId('fabric-collapse-row').props.style).height,
        ).toBe(0);

        await view.rerender(renderRow('item-a:1', false));
        const restoredStyle = StyleSheet.flatten(
          screen.getByTestId('fabric-collapse-row').props.style,
        );
        expect(restoredStyle.height).toBeNull();
        expect(restoredStyle.opacity).toBe(1);

        // Must never emit string `'auto'` or JS `undefined` (dropped by JSIDynamic) in animated styles
        expect(observedHeights).not.toContain('auto');
        expect(observedHeights).not.toContain(undefined);
        expect(observedOpacities).not.toContain(undefined);

        await view.unmount();
      } finally {
        useAnimatedStyleSpy.mockRestore();
      }
    });

    it('does not recreate Gesture.Pan() mid-settle when openSide transitions between null, left, and right', async () => {
      function ControlledSwipeHarness() {
        const [openSide, setOpenSide] = React.useState<'left' | 'right' | null>(null);
        return (
          <ThemeProvider initialPaletteId="graphite" initialMode="light">
            <SwipeableRow
              testID="stable-pan-row"
              panTestID="stable-pan-gesture"
              openSide={openSide}
              onOpenSideChange={setOpenSide}
              leftActions={makeThreeLeftActions()}
              rightActions={[
                {
                  key: 'read',
                  label: 'Read',
                  tone: 'accent',
                  icon: () => <Text>R</Text>,
                  onPress: jest.fn(),
                },
              ]}
            >
              <Text>Stable Pan Row</Text>
            </SwipeableRow>
          </ThemeProvider>
        );
      }

      const view = await render(<ControlledSwipeHarness />);
      await fireEvent(screen.getByTestId('stable-pan-row'), 'layout', {
        nativeEvent: { layout: { width: 390, height: 72 } },
      });

      const initialPan = getMockPanGesture('stable-pan-gesture');

      // Swipe open left -> openSide transitions null -> 'left'
      await simulatePan('stable-pan-gesture', {
        updates: [{ translationX: -140, velocityX: -300 }],
        end: { translationX: -140, velocityX: -300 },
      });
      expect(getMockPanGesture('stable-pan-gesture')).toBe(initialPan);

      // Swipe closed -> openSide transitions 'left' -> null
      await simulatePan('stable-pan-gesture', {
        updates: [{ translationX: 140, velocityX: 300 }],
        end: { translationX: 140, velocityX: 300 },
      });
      expect(getMockPanGesture('stable-pan-gesture')).toBe(initialPan);

      // Swipe open right -> openSide transitions null -> 'right'
      await simulatePan('stable-pan-gesture', {
        updates: [{ translationX: 70, velocityX: 280 }],
        end: { translationX: 70, velocityX: 280 },
      });
      expect(getMockPanGesture('stable-pan-gesture')).toBe(initialPan);

      await view.unmount();
    });
  });
});
