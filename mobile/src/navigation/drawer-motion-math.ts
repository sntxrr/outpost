/**
 * Pure UI-thread motion math for `AppDrawer` (left edge) and `WorkbenchDrawer` (right edge).
 *
 * Keeps spring tuning, drag progress clamping, release commit decisions, translate/width
 * interpolation, and scrim opacity strictly testable without React or native worklets.
 */

export type DrawerSide = 'left' | 'right';

/** Calm critically damped open spring (Fluid Interfaces, damping ratio ζ ≈ 1.01). */
export const DRAWER_OPEN_SPRING_CONFIG = {
  damping: 36,
  stiffness: 320,
  mass: 1,
  overshootClamping: true,
} as const;

/** Brisk critically damped close spring carrying release velocity off-screen (ζ ≈ 1.05). */
export const DRAWER_CLOSE_SPRING_CONFIG = {
  damping: 38,
  stiffness: 360,
  mass: 0.9,
  overshootClamping: true,
} as const;

/** Critically damped docked width transition spring for >=1024pt tablets (ζ ≈ 1.01). */
export const DRAWER_DOCK_SPRING_CONFIG = {
  damping: 36,
  stiffness: 320,
  mass: 1,
  overshootClamping: true,
} as const;

/** Horizontal drag distance (pt) before a drawer pan activates. */
export const DRAWER_SWIPE_ACTIVE_OFFSET_X = 10;

/** Vertical drag distance (pt) that fails a drawer pan so vertical lists scroll freely. */
export const DRAWER_SWIPE_FAIL_OFFSET_Y = 20;

/** Horizontal drag distance (pt) that commits opening or closing a drawer without a flick. */
export const DRAWER_SWIPE_COMMIT_DISTANCE = 44;

/** Release velocity (pt/s) that counts as a deliberate flick to open or close. */
export const DRAWER_SWIPE_FLICK_VELOCITY = 500;

/** Minimum horizontal drag (pt) for a flick to commit. */
export const DRAWER_SWIPE_FLICK_MIN_DISTANCE = 12;

/** Opposite-direction release velocity (pt/s) that cancels an open or close commit. */
export const DRAWER_REVERSE_VELOCITY_BLOCK = 250;

/** Upper cap on normalized spring velocity (progress units / sec). */
export const DRAWER_MAX_PROGRESS_VELOCITY = 12;

/** Right-edge bezel width (pt) reserved for interactive Workbench open swipes. */
export const WORKBENCH_EDGE_SWIPE_WIDTH = 20;

/** Left-bezel width (pt) on WorkbenchDrawer reserved for pan-to-close (disjoint from SwipeableRow). */
export const WORKBENCH_CLOSE_BEZEL_WIDTH = 20;

/** Equal top, right, and bottom margin (pt) for an unpinned floating tablet Workbench card. */
export const WORKBENCH_FLOATING_MARGIN = 12;

/** Corner radius (pt) for an unpinned floating tablet Workbench card. */
export const WORKBENCH_FLOATING_RADIUS = 10;

export interface DrawerDragProgressInput {
  readonly side: DrawerSide;
  readonly startProgress: number;
  readonly translationX: number;
  readonly drawerWidth: number;
}

/** Maps a live horizontal pan translation into clamped `[0, 1]` drawer progress. */
export function computeDrawerDragProgress({
  side,
  startProgress,
  translationX,
  drawerWidth,
}: DrawerDragProgressInput): number {
  'worklet';
  const safeWidth = drawerWidth > 0 ? drawerWidth : 1;
  const directedDelta = side === 'left' ? translationX : -translationX;
  const next = startProgress + directedDelta / safeWidth;
  if (next <= 0) {
    return 0;
  }
  if (next >= 1) {
    return 1;
  }
  return next;
}

export interface DrawerSwipeCommitInput {
  readonly side: DrawerSide;
  readonly startOpen: boolean;
  readonly translationX: number;
  readonly velocityX: number;
  readonly drawerWidth: number;
  readonly distanceThreshold?: number;
  readonly flickVelocity?: number;
}

/**
 * Resolves whether a drawer should settle open (`true`) or closed (`false`) on release.
 * Reversing velocity back toward the starting state cancels a commit cleanly.
 */
export function resolveDrawerSwipeCommit({
  side,
  startOpen,
  translationX,
  velocityX,
  distanceThreshold = DRAWER_SWIPE_COMMIT_DISTANCE,
  flickVelocity = DRAWER_SWIPE_FLICK_VELOCITY,
}: DrawerSwipeCommitInput): boolean {
  'worklet';
  // Positive directed values move toward open; negative move toward closed.
  const directedDelta = side === 'left' ? translationX : -translationX;
  const directedVelocity = side === 'left' ? velocityX : -velocityX;

  if (!startOpen) {
    if (directedVelocity <= -DRAWER_REVERSE_VELOCITY_BLOCK) {
      return false;
    }
    const farEnough = directedDelta >= distanceThreshold;
    const flickedOpen =
      directedDelta >= DRAWER_SWIPE_FLICK_MIN_DISTANCE && directedVelocity >= flickVelocity;
    return farEnough || flickedOpen;
  }

  if (directedVelocity >= DRAWER_REVERSE_VELOCITY_BLOCK) {
    return true;
  }
  const farEnoughToClose = directedDelta <= -distanceThreshold;
  const flickedClosed =
    directedDelta <= -DRAWER_SWIPE_FLICK_MIN_DISTANCE && directedVelocity <= -flickVelocity;
  return !(farEnoughToClose || flickedClosed);
}

/** Converts horizontal release velocity (pt/s) into bounded progress velocity (units/s). */
export function computeDrawerSpringVelocity(
  velocityX: number,
  drawerWidth: number,
  side: DrawerSide,
): number {
  'worklet';
  const safeWidth = drawerWidth > 0 ? drawerWidth : 1;
  const directedVelocity = side === 'left' ? velocityX : -velocityX;
  const normalized = directedVelocity / safeWidth;
  const clamped = Math.max(
    -DRAWER_MAX_PROGRESS_VELOCITY,
    Math.min(DRAWER_MAX_PROGRESS_VELOCITY, normalized),
  );
  return clamped === 0 ? 0 : clamped;
}

/** Maps `[0, 1]` progress to horizontal slide offset (pt) for an overlay or floating drawer. */
export function computeDrawerTranslateX(
  progress: number,
  drawerWidth: number,
  side: DrawerSide,
  offscreenMargin = 0,
): number {
  'worklet';
  const clamped = progress <= 0 ? 0 : progress >= 1 ? 1 : progress;
  const travel = Math.max(0, drawerWidth) + Math.max(0, offscreenMargin);
  const value = side === 'left' ? (clamped - 1) * travel : (1 - clamped) * travel;
  return value === 0 ? 0 : value;
}

/** Maps `[0, 1]` progress to backdrop scrim opacity. */
export function computeDrawerScrimOpacity(progress: number): number {
  'worklet';
  if (progress <= 0) {
    return 0;
  }
  if (progress >= 1) {
    return 1;
  }
  return progress;
}

/** Maps `[0, 1]` progress to docked sidebar width (pt) for >=1024pt tablets. */
export function computeDockedDrawerWidth(progress: number, drawerWidth: number): number {
  'worklet';
  const clamped = progress <= 0 ? 0 : progress >= 1 ? 1 : progress;
  return Math.max(0, clamped * drawerWidth);
}
