import {
  SWIPE_ACTIVE_OFFSET_X,
  SWIPE_DEFAULT_ACTION_WIDTH,
  SWIPE_DEFAULT_ROW_WIDTH,
  SWIPE_LEFT_BEZEL_EXCLUSION,
  SWIPE_REMOVE_COLLAPSE_SPRING_CONFIG,
  SWIPE_REMOVE_EXIT_SPRING_CONFIG,
  SWIPE_REMOVE_MAX_EXIT_VELOCITY,
  SWIPE_REMOVE_OFFSCREEN_MARGIN,
  SWIPE_SPRING_CONFIG,
  applySwipeResistance,
  computeCommitThreshold,
  computeRemovingExitTarget,
  computeRemovingExitVelocity,
  computeSwipeDragStep,
  isTouchInLeftBezel,
  resolvePanActiveOffsetX,
  resolvePanHitSlop,
  resolveSwipeActionKind,
  resolveSwipeRelease,
} from './swipeable-row-math';

function dampingRatio(config: {
  readonly damping: number;
  readonly stiffness: number;
  readonly mass: number;
}): number {
  return config.damping / (2 * Math.sqrt(config.stiffness * config.mass));
}

describe('swipeable-row-math', () => {
  it('defaults omitted action kind to in-place and preserves explicit removing kind', () => {
    expect(resolveSwipeActionKind(undefined)).toBe('in-place');
    expect(resolveSwipeActionKind('in-place')).toBe('in-place');
    expect(resolveSwipeActionKind('removing')).toBe('removing');
  });

  it('uses calm critically damped Fluid Interfaces spring configs with overshoot clamping', () => {
    for (const config of [
      SWIPE_SPRING_CONFIG,
      SWIPE_REMOVE_EXIT_SPRING_CONFIG,
      SWIPE_REMOVE_COLLAPSE_SPRING_CONFIG,
    ]) {
      expect(config.overshootClamping).toBe(true);
      expect(dampingRatio(config)).toBeGreaterThanOrEqual(1);
    }
  });

  it('computes off-screen removing exit targets and directed release velocities', () => {
    expect(computeRemovingExitTarget('left', 390)).toBe(-(390 + SWIPE_REMOVE_OFFSCREEN_MARGIN));
    expect(computeRemovingExitTarget('right', 390)).toBe(390 + SWIPE_REMOVE_OFFSCREEN_MARGIN);
    // Falls back to default row width if layout has not measured yet.
    expect(computeRemovingExitTarget('left', 0)).toBe(
      -(SWIPE_DEFAULT_ROW_WIDTH + SWIPE_REMOVE_OFFSCREEN_MARGIN),
    );

    // Left exit carries negative (leftward) release velocity, ignores positive lift-off jitter,
    // and caps extreme velocity spikes.
    expect(computeRemovingExitVelocity('left', -920)).toBe(-920);
    expect(computeRemovingExitVelocity('left', 35)).toBe(0);
    expect(computeRemovingExitVelocity('left', -9000)).toBe(-SWIPE_REMOVE_MAX_EXIT_VELOCITY);

    // Right exit carries positive (rightward) release velocity and clamps negative jitter to 0.
    expect(computeRemovingExitVelocity('right', 780)).toBe(780);
    expect(computeRemovingExitVelocity('right', -40)).toBe(0);
    expect(computeRemovingExitVelocity('right', 8000)).toBe(SWIPE_REMOVE_MAX_EXIT_VELOCITY);
  });

  it('resolves removing full-swipe commits to off-screen target with release velocity, and in-place commits to calm return at 0', () => {
    const base = {
      leftTrayWidth: 136,
      rightTrayWidth: 68,
      rowWidth: 390,
      canFullSwipeLeft: true,
      canFullSwipeRight: true,
    } as const;

    // Removing left commit (e.g. Delete / Archive): exits off-screen carrying leftward momentum
    const removeLeft = resolveSwipeRelease({
      ...base,
      leftPrimaryKind: 'removing',
      startOffset: 0,
      translationX: -270,
      velocityX: -840,
    });
    expect(removeLeft).toEqual({
      outcome: 'commit',
      commitSide: 'left',
      commitKind: 'removing',
      nextOpenSide: null,
      targetOffset: -(390 + SWIPE_REMOVE_OFFSCREEN_MARGIN),
      exitVelocity: -840,
    });

    // Removing right commit (e.g. Complete-and-remove): exits off-screen carrying rightward momentum
    const removeRight = resolveSwipeRelease({
      ...base,
      rightPrimaryKind: 'removing',
      startOffset: 0,
      translationX: 265,
      velocityX: 620,
    });
    expect(removeRight).toEqual({
      outcome: 'commit',
      commitSide: 'right',
      commitKind: 'removing',
      nextOpenSide: null,
      targetOffset: 390 + SWIPE_REMOVE_OFFSCREEN_MARGIN,
      exitVelocity: 620,
    });

    // Removing commit with tiny opposite lift-off jitter still exits off-screen with 0 reverse pull
    const removeWithJitter = resolveSwipeRelease({
      ...base,
      leftPrimaryKind: 'removing',
      startOffset: 0,
      translationX: -270,
      velocityX: 25,
    });
    expect(removeWithJitter.outcome).toBe('commit');
    expect(removeWithJitter.commitKind).toBe('removing');
    expect(removeWithJitter.targetOffset).toBe(-(390 + SWIPE_REMOVE_OFFSCREEN_MARGIN));
    expect(Object.is(removeWithJitter.exitVelocity, 0) || removeWithJitter.exitVelocity === 0).toBe(
      true,
    );

    // In-place commit (explicit or default): springs calmly back to 0 without outward velocity
    const inPlaceRight = resolveSwipeRelease({
      ...base,
      rightPrimaryKind: 'in-place',
      startOffset: 0,
      translationX: 265,
      velocityX: 620,
    });
    expect(inPlaceRight).toEqual({
      outcome: 'commit',
      commitSide: 'right',
      commitKind: 'in-place',
      nextOpenSide: null,
      targetOffset: 0,
      exitVelocity: 0,
    });

    const defaultLeft = resolveSwipeRelease({
      ...base,
      startOffset: 0,
      translationX: -270,
      velocityX: -840,
    });
    expect(defaultLeft.outcome).toBe('commit');
    expect(defaultLeft.commitKind).toBe('in-place');
    expect(defaultLeft.targetOffset).toBe(0);
    expect(defaultLeft.exitVelocity).toBe(0);
  });

  it('computes proportional commit threshold strictly past open tray width and applies progressive resistance', () => {
    expect(computeCommitThreshold(3 * SWIPE_DEFAULT_ACTION_WIDTH, 390)).toBe(276);
    expect(computeCommitThreshold(204, 320)).toBe(276);
    expect(computeCommitThreshold(136, 390)).toBeCloseTo(241.8, 5);
    expect(computeCommitThreshold(204, 768)).toBeCloseTo(476.16, 5);

    const trayWidth = 204;
    const rowWidth = 390;
    const commitThreshold = computeCommitThreshold(trayWidth, rowWidth);

    expect(applySwipeResistance(-50, trayWidth, commitThreshold, rowWidth, true)).toBe(-50);
    expect(applySwipeResistance(-204, trayWidth, commitThreshold, rowWidth, true)).toBe(-204);

    const at224 = Math.abs(applySwipeResistance(-224, trayWidth, commitThreshold, rowWidth, true));
    const at244 = Math.abs(applySwipeResistance(-244, trayWidth, commitThreshold, rowWidth, true));
    const at264 = Math.abs(applySwipeResistance(-264, trayWidth, commitThreshold, rowWidth, true));
    expect(at244 - at224).toBeGreaterThan(at264 - at244);

    const disabledOver = Math.abs(
      applySwipeResistance(-320, trayWidth, commitThreshold, rowWidth, false),
    );
    expect(disabledOver).toBeGreaterThan(trayWidth);
    expect(disabledOver).toBeLessThanOrEqual(trayWidth + 32);
  });

  it('strictly preserves closing-direction guard even for removing actions', () => {
    const base = {
      leftTrayWidth: 204,
      rightTrayWidth: 136,
      rowWidth: 390,
      canFullSwipeLeft: true,
      canFullSwipeRight: true,
      leftPrimaryKind: 'removing' as const,
      rightPrimaryKind: 'removing' as const,
    };

    // Dragged past commit threshold (-282) then flicked back toward closed (+240 pt/s): never commits
    const aborted = resolveSwipeRelease({
      ...base,
      startOffset: 0,
      translationX: -282,
      velocityX: 240,
    });
    expect(aborted.outcome).toBe('close');
    expect(aborted.commitSide).toBeNull();
    expect(aborted.commitKind).toBeNull();
    expect(aborted.targetOffset).toBe(0);

    // Open tray dragged back toward closed never arms or commits
    const closingDrag = computeSwipeDragStep({
      ...base,
      startOffset: -204,
      translationX: 102,
      velocityX: 140,
    });
    expect(closingDrag.armedSide).toBeNull();

    const closingRelease = resolveSwipeRelease({
      ...base,
      startOffset: -204,
      translationX: 102,
      velocityX: 0,
    });
    expect(closingRelease.outcome).toBe('close');
    expect(closingRelease.commitSide).toBeNull();
  });

  it('excludes the outer-left bezel and computes direction-aware activeOffsetX', () => {
    expect(SWIPE_LEFT_BEZEL_EXCLUSION).toBe(20);
    expect(isTouchInLeftBezel(20)).toBe(true);
    expect(isTouchInLeftBezel(20.1)).toBe(false);
    expect(resolvePanHitSlop(20)).toEqual({ left: -20 });
    expect(resolvePanHitSlop(0)).toBeUndefined();
    expect(resolvePanActiveOffsetX(true, false, null)).toBe(-SWIPE_ACTIVE_OFFSET_X);
    expect(resolvePanActiveOffsetX(false, true, null)).toBe(SWIPE_ACTIVE_OFFSET_X);
    expect(resolvePanActiveOffsetX(true, true, null)).toEqual([
      -SWIPE_ACTIVE_OFFSET_X,
      SWIPE_ACTIVE_OFFSET_X,
    ]);
  });
});
