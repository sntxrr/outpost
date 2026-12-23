import {
  SHEET_CLOSE_SPRING_CONFIG,
  SHEET_DISMISS_MAX_DISTANCE,
  SHEET_DISMISS_MIN_DISTANCE,
  SHEET_EXPAND_DISTANCE,
  SHEET_FLICK_VELOCITY,
  SHEET_HORIZONTAL_SWIPE_DISTANCE,
  SHEET_HORIZONTAL_SWIPE_VELOCITY,
  SHEET_MAX_RELEASE_VELOCITY,
  SHEET_MIN_HEIGHT,
  SHEET_OPEN_SPRING_CONFIG,
  SHEET_RUBBER_BAND_MAX,
  SHEET_SETTLE_SPRING_CONFIG,
  clampSheetSettleVelocity,
  computeSheetCloseVelocity,
  computeSheetDetentVelocity,
  computeSheetDismissDistance,
  computeSheetDragFrame,
  computeSheetMaxHeight,
  resolveDetentHeights,
  resolveSheetHorizontalSwipe,
  resolveSheetRelease,
  rubberBand,
} from './swipe-dismiss-sheet-math';

function dampingRatio(config: {
  readonly damping: number;
  readonly stiffness: number;
  readonly mass: number;
}): number {
  return config.damping / (2 * Math.sqrt(config.stiffness * config.mass));
}

describe('swipe-dismiss-sheet-math', () => {
  it('uses calm critically damped Fluid Interfaces spring configs for open, settle, and close', () => {
    for (const config of [
      SHEET_OPEN_SPRING_CONFIG,
      SHEET_SETTLE_SPRING_CONFIG,
      SHEET_CLOSE_SPRING_CONFIG,
    ]) {
      expect(config.overshootClamping).toBe(true);
      expect(dampingRatio(config)).toBeGreaterThanOrEqual(1);
    }
  });

  it('clamps close, detent-snap, and settle velocities cleanly in the motion direction', () => {
    // Close velocity carries downward flicks, never pulls upward on lift-off jitter, caps extremes
    expect(computeSheetCloseVelocity(960)).toBe(960);
    expect(computeSheetCloseVelocity(-120)).toBe(0);
    expect(computeSheetCloseVelocity(9000)).toBe(SHEET_MAX_RELEASE_VELOCITY);

    // Expand carries upward flick (-velocityY > 0), ignores downward jitter
    expect(computeSheetDetentVelocity('expand', -820)).toBe(820);
    expect(computeSheetDetentVelocity('expand', 80)).toBe(0);
    expect(computeSheetDetentVelocity('expand', -9000)).toBe(SHEET_MAX_RELEASE_VELOCITY);

    // Collapse carries downward flick (-velocityY < 0), ignores upward jitter
    expect(computeSheetDetentVelocity('collapse', 740)).toBe(-740);
    expect(computeSheetDetentVelocity('collapse', -90)).toBe(0);
    expect(computeSheetDetentVelocity('collapse', 9000)).toBe(-SHEET_MAX_RELEASE_VELOCITY);

    // Settle velocity stays bounded in both directions
    expect(clampSheetSettleVelocity(450)).toBe(450);
    expect(clampSheetSettleVelocity(-450)).toBe(-450);
    expect(clampSheetSettleVelocity(8000)).toBe(SHEET_MAX_RELEASE_VELOCITY);
    expect(clampSheetSettleVelocity(-8000)).toBe(-SHEET_MAX_RELEASE_VELOCITY);
  });

  it('computes smooth, monotonic, strictly bounded rubber-band drag past hard stops', () => {
    expect(rubberBand(0)).toBe(0);
    expect(rubberBand(-20)).toBe(0);

    const d10 = rubberBand(10);
    const d40 = rubberBand(40);
    const d70 = rubberBand(70);
    const d1000 = rubberBand(1000);

    expect(d10).toBeGreaterThan(0);
    expect(d40).toBeGreaterThan(d10);
    expect(d70).toBeGreaterThan(d40);
    expect(d1000).toBeGreaterThan(d70);
    expect(d1000).toBeLessThan(SHEET_RUBBER_BAND_MAX);
    // Decelerating slope across equal 30pt steps (smooth concave resistance)
    expect(d40 - d10).toBeGreaterThan(d70 - d40);
  });

  it('stays open for short drags and dismisses past threshold or on downward flick', () => {
    const base = {
      velocityY: 0,
      sheetHeight: 400,
      detentIndex: 0,
      detentCount: 0,
      canSwipeUp: false,
    };
    const threshold = computeSheetDismissDistance(400);
    expect(threshold).toBe(100);
    expect(computeSheetDismissDistance(100)).toBe(SHEET_DISMISS_MIN_DISTANCE);
    expect(computeSheetDismissDistance(2000)).toBe(SHEET_DISMISS_MAX_DISTANCE);

    expect(resolveSheetRelease({ ...base, translationY: threshold - 1 }).action).toBe('stay');
    expect(resolveSheetRelease({ ...base, translationY: threshold }).action).toBe('dismiss');
    expect(
      resolveSheetRelease({ ...base, translationY: 20, velocityY: SHEET_FLICK_VELOCITY }).action,
    ).toBe('dismiss');
    expect(resolveSheetRelease({ ...base, translationY: 300, velocityY: -600 }).action).toBe(
      'stay',
    );
  });

  it('walks hierarchical detents one level per swipe and frames rubber-band over-drags cleanly', () => {
    const base = { velocityY: 0, sheetHeight: 700, detentCount: 2, canSwipeUp: false };
    expect(
      resolveSheetRelease({ ...base, detentIndex: 0, translationY: -SHEET_EXPAND_DISTANCE }),
    ).toEqual({
      action: 'expand',
      targetIndex: 1,
    });
    expect(resolveSheetRelease({ ...base, detentIndex: 1, translationY: 400 })).toEqual({
      action: 'collapse',
      targetIndex: 0,
    });
    expect(resolveSheetRelease({ ...base, detentIndex: 0, translationY: 400 }).action).toBe(
      'dismiss',
    );
    expect(
      resolveSheetRelease({ ...base, detentIndex: 1, translationY: -200, canSwipeUp: true }).action,
    ).toBe('swipe-up');

    // Drag framing between detents + rubber-band beyond stop
    expect(
      computeSheetDragFrame({
        translationY: 200,
        baseHeight: 700,
        prevHeight: 320,
        nextHeight: null,
      }),
    ).toEqual({ translateY: 0, height: 500 });

    const pastLower = computeSheetDragFrame({
      translationY: 900,
      baseHeight: 700,
      prevHeight: 320,
      nextHeight: null,
    });
    expect(pastLower.height).toBe(320);
    expect(pastLower.translateY).toBeGreaterThan(0);
    expect(pastLower.translateY).toBeLessThan(SHEET_RUBBER_BAND_MAX);

    const pastUpper = computeSheetDragFrame({
      translationY: -600,
      baseHeight: 320,
      prevHeight: null,
      nextHeight: 700,
    });
    expect(pastUpper.translateY).toBe(0);
    expect(pastUpper.height).toBeGreaterThan(700);
    expect(pastUpper.height).toBeLessThan(700 + SHEET_RUBBER_BAND_MAX);
  });

  it('keeps the sheet above the keyboard and clamps resolved detents', () => {
    expect(computeSheetMaxHeight({ windowHeight: 844, topInset: 47, keyboardHeight: 0 })).toBe(
      Math.round(844 * 0.9),
    );
    expect(computeSheetMaxHeight({ windowHeight: 844, topInset: 47, keyboardHeight: 336 })).toBe(
      844 - 47 - 336 - 12,
    );
    expect(computeSheetMaxHeight({ windowHeight: 300, topInset: 20, keyboardHeight: 250 })).toBe(
      SHEET_MIN_HEIGHT,
    );
    expect(resolveDetentHeights([320, 'max'], 600)).toEqual([320, 600]);
    expect(resolveDetentHeights([900], 600)).toEqual([600]);
    expect(resolveDetentHeights(undefined, 600)).toEqual([]);
  });

  it('resolves horizontal sheet swipes by distance or flick while rejecting diagonal, short, or reversed drags', () => {
    expect(
      resolveSheetHorizontalSwipe({
        translationX: -SHEET_HORIZONTAL_SWIPE_DISTANCE,
        translationY: 4,
        velocityX: 0,
      }),
    ).toBe(1);
    expect(
      resolveSheetHorizontalSwipe({
        translationX: SHEET_HORIZONTAL_SWIPE_DISTANCE,
        translationY: -4,
        velocityX: 0,
      }),
    ).toBe(-1);
    // Quick horizontal flick succeeds past minimum flick distance
    expect(
      resolveSheetHorizontalSwipe({
        translationX: -20,
        translationY: 2,
        velocityX: -SHEET_HORIZONTAL_SWIPE_VELOCITY,
      }),
    ).toBe(1);
    expect(
      resolveSheetHorizontalSwipe({
        translationX: 20,
        translationY: 2,
        velocityX: SHEET_HORIZONTAL_SWIPE_VELOCITY,
      }),
    ).toBe(-1);
    // Diagonal/vertical-dominant, too short, or reversed-velocity drags return 0
    expect(
      resolveSheetHorizontalSwipe({ translationX: -60, translationY: 50, velocityX: -600 }),
    ).toBe(0);
    expect(
      resolveSheetHorizontalSwipe({ translationX: -24, translationY: 0, velocityX: -100 }),
    ).toBe(0);
    expect(
      resolveSheetHorizontalSwipe({ translationX: -80, translationY: 0, velocityX: 300 }),
    ).toBe(0);
    expect(
      resolveSheetHorizontalSwipe({ translationX: 80, translationY: 0, velocityX: -300 }),
    ).toBe(0);
  });
});
