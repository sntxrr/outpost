import {
  DRAWER_CLOSE_SPRING_CONFIG,
  DRAWER_DOCK_SPRING_CONFIG,
  DRAWER_OPEN_SPRING_CONFIG,
  DRAWER_SWIPE_ACTIVE_OFFSET_X,
  DRAWER_SWIPE_COMMIT_DISTANCE,
  DRAWER_SWIPE_FAIL_OFFSET_Y,
  WORKBENCH_CLOSE_BEZEL_WIDTH,
  WORKBENCH_EDGE_SWIPE_WIDTH,
  WORKBENCH_FLOATING_MARGIN,
  WORKBENCH_FLOATING_RADIUS,
  computeDockedDrawerWidth,
  computeDrawerDragProgress,
  computeDrawerScrimOpacity,
  computeDrawerSpringVelocity,
  computeDrawerTranslateX,
  resolveDrawerSwipeCommit,
} from './drawer-motion-math';

describe('drawer-motion-math', () => {
  it('defines critically damped Fluid Interfaces spring configs with overshootClamping', () => {
    for (const cfg of [
      DRAWER_OPEN_SPRING_CONFIG,
      DRAWER_CLOSE_SPRING_CONFIG,
      DRAWER_DOCK_SPRING_CONFIG,
    ]) {
      expect(cfg.overshootClamping).toBe(true);
      const dampingRatio = cfg.damping / (2 * Math.sqrt(cfg.stiffness * cfg.mass));
      expect(dampingRatio).toBeGreaterThanOrEqual(0.95);
      expect(dampingRatio).toBeLessThanOrEqual(1.15);
    }
    expect(DRAWER_SWIPE_ACTIVE_OFFSET_X).toBeGreaterThan(0);
    expect(DRAWER_SWIPE_FAIL_OFFSET_Y).toBeGreaterThan(0);
    expect(WORKBENCH_EDGE_SWIPE_WIDTH).toBe(20);
    expect(WORKBENCH_CLOSE_BEZEL_WIDTH).toBe(20);
    expect(WORKBENCH_FLOATING_MARGIN).toBe(12);
    expect(WORKBENCH_FLOATING_RADIUS).toBe(10);
  });

  it('maps drag translation to clamped [0, 1] progress for both left and right drawers', () => {
    // Left drawer (AppDrawer): rightward drag opens (0 -> 1), leftward drag closes (1 -> 0).
    expect(
      computeDrawerDragProgress({
        side: 'left',
        startProgress: 0,
        translationX: 150,
        drawerWidth: 300,
      }),
    ).toBeCloseTo(0.5);
    expect(
      computeDrawerDragProgress({
        side: 'left',
        startProgress: 0,
        translationX: 450,
        drawerWidth: 300,
      }),
    ).toBe(1);
    expect(
      computeDrawerDragProgress({
        side: 'left',
        startProgress: 0,
        translationX: -40,
        drawerWidth: 300,
      }),
    ).toBe(0);
    expect(
      computeDrawerDragProgress({
        side: 'left',
        startProgress: 1,
        translationX: -120,
        drawerWidth: 300,
      }),
    ).toBeCloseTo(0.6);

    // Right drawer (WorkbenchDrawer): leftward drag opens (0 -> 1), rightward drag closes (1 -> 0).
    expect(
      computeDrawerDragProgress({
        side: 'right',
        startProgress: 0,
        translationX: -160,
        drawerWidth: 320,
      }),
    ).toBeCloseTo(0.5);
    expect(
      computeDrawerDragProgress({
        side: 'right',
        startProgress: 0,
        translationX: 40,
        drawerWidth: 320,
      }),
    ).toBe(0);
    expect(
      computeDrawerDragProgress({
        side: 'right',
        startProgress: 1,
        translationX: 160,
        drawerWidth: 320,
      }),
    ).toBeCloseTo(0.5);
    expect(
      computeDrawerDragProgress({
        side: 'right',
        startProgress: 1,
        translationX: 500,
        drawerWidth: 320,
      }),
    ).toBe(0);
  });

  it('commits or cancels open/close swipes by distance, flick velocity, and reverse-velocity block', () => {
    // Left drawer opening from closed:
    expect(
      resolveDrawerSwipeCommit({
        side: 'left',
        startOpen: false,
        translationX: DRAWER_SWIPE_COMMIT_DISTANCE + 4,
        velocityX: 100,
        drawerWidth: 272,
      }),
    ).toBe(true);
    expect(
      resolveDrawerSwipeCommit({
        side: 'left',
        startOpen: false,
        translationX: 20,
        velocityX: 650,
        drawerWidth: 272,
      }),
    ).toBe(true);
    // Short slow drag cancels back to closed.
    expect(
      resolveDrawerSwipeCommit({
        side: 'left',
        startOpen: false,
        translationX: 20,
        velocityX: 120,
        drawerWidth: 272,
      }),
    ).toBe(false);
    // Reversing velocity back toward closed cancels even past distance threshold.
    expect(
      resolveDrawerSwipeCommit({
        side: 'left',
        startOpen: false,
        translationX: 90,
        velocityX: -400,
        drawerWidth: 272,
      }),
    ).toBe(false);

    // Left drawer closing from open:
    expect(
      resolveDrawerSwipeCommit({
        side: 'left',
        startOpen: true,
        translationX: -(DRAWER_SWIPE_COMMIT_DISTANCE + 4),
        velocityX: -80,
        drawerWidth: 272,
      }),
    ).toBe(false);
    expect(
      resolveDrawerSwipeCommit({
        side: 'left',
        startOpen: true,
        translationX: -20,
        velocityX: -650,
        drawerWidth: 272,
      }),
    ).toBe(false);
    // Short drag stays open.
    expect(
      resolveDrawerSwipeCommit({
        side: 'left',
        startOpen: true,
        translationX: -18,
        velocityX: -90,
        drawerWidth: 272,
      }),
    ).toBe(true);
    // Reversing rightward stays open.
    expect(
      resolveDrawerSwipeCommit({
        side: 'left',
        startOpen: true,
        translationX: -90,
        velocityX: 350,
        drawerWidth: 272,
      }),
    ).toBe(true);

    // Right drawer (Workbench) opening from closed via leftward drag:
    expect(
      resolveDrawerSwipeCommit({
        side: 'right',
        startOpen: false,
        translationX: -(DRAWER_SWIPE_COMMIT_DISTANCE + 8),
        velocityX: -100,
        drawerWidth: 320,
      }),
    ).toBe(true);
    expect(
      resolveDrawerSwipeCommit({
        side: 'right',
        startOpen: false,
        translationX: -18,
        velocityX: -650,
        drawerWidth: 320,
      }),
    ).toBe(true);
    expect(
      resolveDrawerSwipeCommit({
        side: 'right',
        startOpen: false,
        translationX: -18,
        velocityX: -80,
        drawerWidth: 320,
      }),
    ).toBe(false);

    // Right drawer (Workbench) closing from open via rightward drag:
    expect(
      resolveDrawerSwipeCommit({
        side: 'right',
        startOpen: true,
        translationX: DRAWER_SWIPE_COMMIT_DISTANCE + 8,
        velocityX: 120,
        drawerWidth: 320,
      }),
    ).toBe(false);
    expect(
      resolveDrawerSwipeCommit({
        side: 'right',
        startOpen: true,
        translationX: 18,
        velocityX: 650,
        drawerWidth: 320,
      }),
    ).toBe(false);
    expect(
      resolveDrawerSwipeCommit({
        side: 'right',
        startOpen: true,
        translationX: 18,
        velocityX: 90,
        drawerWidth: 320,
      }),
    ).toBe(true);
    expect(
      resolveDrawerSwipeCommit({
        side: 'right',
        startOpen: true,
        translationX: 90,
        velocityX: -350,
        drawerWidth: 320,
      }),
    ).toBe(true);
  });

  it('computes translateX, scrim opacity, docked width, and bounded spring velocity', () => {
    expect(computeDrawerTranslateX(0, 272, 'left')).toBe(-272);
    expect(computeDrawerTranslateX(0.5, 272, 'left')).toBe(-136);
    expect(computeDrawerTranslateX(1, 272, 'left')).toBe(0);

    expect(computeDrawerTranslateX(0, 320, 'right', 12)).toBe(332);
    expect(computeDrawerTranslateX(0.5, 320, 'right', 12)).toBe(166);
    expect(computeDrawerTranslateX(1, 320, 'right', 12)).toBe(0);

    expect(computeDrawerScrimOpacity(-0.2)).toBe(0);
    expect(computeDrawerScrimOpacity(0.4)).toBeCloseTo(0.4);
    expect(computeDrawerScrimOpacity(1.5)).toBe(1);

    expect(computeDockedDrawerWidth(0, 320)).toBe(0);
    expect(computeDockedDrawerWidth(0.5, 320)).toBe(160);
    expect(computeDockedDrawerWidth(1, 320)).toBe(320);
    expect(computeDockedDrawerWidth(1.2, 320)).toBe(320);

    expect(computeDrawerSpringVelocity(640, 320, 'left')).toBe(2);
    expect(computeDrawerSpringVelocity(-640, 320, 'right')).toBe(2);
    expect(computeDrawerSpringVelocity(20_000, 320, 'left')).toBeLessThanOrEqual(12);
    expect(computeDrawerSpringVelocity(-20_000, 320, 'left')).toBeGreaterThanOrEqual(-12);
  });
});
