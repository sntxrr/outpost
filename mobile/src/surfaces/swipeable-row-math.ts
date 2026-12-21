export type SwipeSide = 'left' | 'right';

/**
 * Whether a swipe action removes the row from the list (`'removing'`, e.g. Delete,
 * Archive, Complete-and-remove) or updates it in place (`'in-place'`, e.g. Pin,
 * Mark Read, Snooze). Omitting `kind` defaults to `'in-place'` for backwards
 * compatibility with existing callers.
 */
export type SwipeActionKind = 'removing' | 'in-place';

/** Default width in points of each action button in a SwipeableRow reveal tray. */
export const SWIPE_DEFAULT_ACTION_WIDTH = 68;

/** Outer-left bezel width in points reserved natively for AppDrawer / Android Back. */
export const SWIPE_LEFT_BEZEL_EXCLUSION = 20;

/** Horizontal distance (pt) before Pan gesture activates. */
export const SWIPE_ACTIVE_OFFSET_X = 10;

/** Vertical distance (pt) before Pan gesture fails in favor of vertical list scrolling. */
export const SWIPE_FAIL_OFFSET_Y = 12;

/** Minimum extra drag distance (pt) strictly past open tray width before full-swipe can arm. */
export const SWIPE_COMMIT_EXTRA_BEYOND_TRAY = 72;

/** Minimum fraction of row width required before full-swipe can arm. */
export const SWIPE_COMMIT_ROW_RATIO = 0.62;

/** Fallback row width (pt) before initial `onLayout` measurement completes. */
export const SWIPE_DEFAULT_ROW_WIDTH = 390;

/** Minimum distance (pt) from closed to snap open to the action tray when released at rest. */
export const SWIPE_REVEAL_MIN_DISTANCE = 36;

/** Release velocity (pt/s) in the opening direction that snaps a short flick open. */
export const SWIPE_OPEN_FLICK_VELOCITY = 420;

/** Release velocity (pt/s) in the closing direction that snaps an open or halfway row closed. */
export const SWIPE_CLOSE_FLICK_VELOCITY = 220;

/** Minimum closing drag distance (pt) from an open tray that snaps closed even at zero velocity. */
export const SWIPE_CLOSE_DRAG_THRESHOLD = 28;

/** Closing velocity (pt/s) that immediately disarms/blocks full-swipe commit. */
export const SWIPE_CLOSING_VELOCITY_COMMIT_BLOCK = 50;

/** Closing velocity (pt/s) that prefers closing over staying open when dragging from closed. */
export const SWIPE_CLOSING_VELOCITY_OPEN_BLOCK = 100;

/** Extra off-screen travel (pt) past row width so a removing row clears rounded edges. */
export const SWIPE_REMOVE_OFFSCREEN_MARGIN = 24;

/** Upper cap (pt/s) on release velocity carried into an off-screen removing exit spring. */
export const SWIPE_REMOVE_MAX_EXIT_VELOCITY = 3500;

/**
 * Calm critically damped spring physics (Fluid Interfaces, `overshootClamping: true`,
 * damping ratio ζ ≈ 1.01) for opening, closing, and in-place action returns.
 * Release `velocity` from `Gesture.Pan` is merged in at `onEnd` for natural momentum.
 */
export const SWIPE_SPRING_CONFIG = {
  damping: 36,
  stiffness: 320,
  mass: 1,
  overshootClamping: true,
} as const;

/**
 * Critically damped off-screen exit spring for `'removing'` actions (ζ ≈ 1.00).
 * Carries swipe release velocity smoothly off-screen before height collapse.
 */
export const SWIPE_REMOVE_EXIT_SPRING_CONFIG = {
  damping: 35,
  stiffness: 340,
  mass: 0.9,
  overshootClamping: true,
} as const;

/**
 * Critically damped height-collapse spring for `'removing'` actions (ζ ≈ 1.00).
 * Smoothly glides neighboring rows shut as the removed row collapses to height `0`.
 */
export const SWIPE_REMOVE_COLLAPSE_SPRING_CONFIG = {
  damping: 33,
  stiffness: 300,
  mass: 0.9,
  overshootClamping: true,
} as const;

export interface SwipeGestureInput {
  readonly startOffset: number;
  readonly translationX: number;
  readonly velocityX: number;
  readonly leftTrayWidth: number;
  readonly rightTrayWidth: number;
  readonly rowWidth: number;
  readonly canFullSwipeLeft: boolean;
  readonly canFullSwipeRight: boolean;
  /** Lifecycle kind of the left full-swipe primary action (defaults to `'in-place'`). */
  readonly leftPrimaryKind?: SwipeActionKind;
  /** Lifecycle kind of the right full-swipe primary action (defaults to `'in-place'`). */
  readonly rightPrimaryKind?: SwipeActionKind;
}

export interface SwipeDragStepResult {
  readonly visualOffset: number;
  readonly activeSide: SwipeSide | null;
  readonly armedSide: SwipeSide | null;
}

export type SwipeReleaseOutcome = 'close' | 'open' | 'commit';

export interface SwipeReleaseResult {
  readonly outcome: SwipeReleaseOutcome;
  readonly commitSide: SwipeSide | null;
  /** When `outcome === 'commit'`, whether the committed action removes or mutates in place. */
  readonly commitKind: SwipeActionKind | null;
  readonly nextOpenSide: SwipeSide | null;
  readonly targetOffset: number;
  /** Release velocity (pt/s) to carry into the resulting spring animation. */
  readonly exitVelocity: number;
}

/**
 * Resolves an optional swipe action kind with `'in-place'` as the backwards-compatible default.
 */
export function resolveSwipeActionKind(kind?: SwipeActionKind): SwipeActionKind {
  'worklet';
  return kind === 'removing' ? 'removing' : 'in-place';
}

/**
 * Computes the off-screen horizontal target (pt) for a `'removing'` swipe action.
 */
export function computeRemovingExitTarget(side: SwipeSide, rowWidth: number): number {
  'worklet';
  const safeRow = rowWidth > 0 ? rowWidth : SWIPE_DEFAULT_ROW_WIDTH;
  const distance = safeRow + SWIPE_REMOVE_OFFSCREEN_MARGIN;
  return side === 'left' ? -distance : distance;
}

/**
 * Computes the directed release velocity (pt/s) carried into a `'removing'` off-screen exit:
 * preserves swipe momentum in the exit direction, clamps opposite lift-off jitter to `0`,
 * and caps extreme gesture spikes.
 */
export function computeRemovingExitVelocity(side: SwipeSide, velocityX: number): number {
  'worklet';
  const sideSign = side === 'left' ? -1 : 1;
  const directedSpeed = Math.max(
    0,
    Math.min(SWIPE_REMOVE_MAX_EXIT_VELOCITY, velocityX * sideSign),
  );
  return directedSpeed === 0 ? 0 : directedSpeed * sideSign;
}

/**
 * Returns true if a touch began inside the outer-left bezel reserved for
 * `AppDrawer` edge swipes and Android system Back.
 */
export function isTouchInLeftBezel(
  startX: number,
  edgeBezelWidth = SWIPE_LEFT_BEZEL_EXCLUSION,
): boolean {
  'worklet';
  return edgeBezelWidth > 0 && startX <= edgeBezelWidth;
}

/**
 * Computes the native RNGH `hitSlop` config that excludes the outer-left bezel
 * before `Gesture.Pan` ever begins tracking touches.
 */
export function resolvePanHitSlop(
  edgeBezelWidth = SWIPE_LEFT_BEZEL_EXCLUSION,
): { readonly left: number } | undefined {
  if (edgeBezelWidth <= 0) {
    return undefined;
  }
  return { left: -edgeBezelWidth };
}

/**
 * Computes direction-aware `activeOffsetX` for `Gesture.Pan`:
 * - When open or both sides have actions, activates on either horizontal direction.
 * - When closed with only left actions, activates only on leftward drags (`-10`).
 * - When closed with only right actions, activates only on rightward drags (`+10`).
 */
export function resolvePanActiveOffsetX(
  hasLeftActions: boolean,
  hasRightActions: boolean,
  openSide: SwipeSide | null,
): number | [number, number] {
  if (openSide !== null || (hasLeftActions && hasRightActions)) {
    return [-SWIPE_ACTIVE_OFFSET_X, SWIPE_ACTIVE_OFFSET_X];
  }
  if (hasLeftActions) {
    return -SWIPE_ACTIVE_OFFSET_X;
  }
  if (hasRightActions) {
    return SWIPE_ACTIVE_OFFSET_X;
  }
  return [-SWIPE_ACTIVE_OFFSET_X, SWIPE_ACTIVE_OFFSET_X];
}

/**
 * Proportional full-swipe commit threshold strictly past the open tray width:
 * `max(trayWidth + 72pt, 62% of row width)`.
 */
export function computeCommitThreshold(trayWidth: number, rowWidth: number): number {
  'worklet';
  const safeTray = Math.max(0, trayWidth);
  const safeRow = rowWidth > 0 ? rowWidth : SWIPE_DEFAULT_ROW_WIDTH;
  return Math.max(
    safeTray + SWIPE_COMMIT_EXTRA_BEYOND_TRAY,
    safeRow * SWIPE_COMMIT_ROW_RATIO,
  );
}

/**
 * Maps raw horizontal offset to visual `translateX`:
 * - 1:1 tracking inside `[0, trayWidth]`.
 * - Smooth progressive elastic resistance between `trayWidth` and `commitThreshold`.
 * - Soft bounded rubber-band over-drag past `commitThreshold` (or tight rubber-band
 *   past `trayWidth` when full-swipe commit is disabled).
 */
export function applySwipeResistance(
  rawOffset: number,
  trayWidth: number,
  commitThreshold: number,
  rowWidth: number,
  canFullSwipe: boolean,
): number {
  'worklet';
  if (trayWidth <= 0 || rawOffset === 0) {
    return 0;
  }
  const sign = rawOffset < 0 ? -1 : 1;
  const absRaw = Math.abs(rawOffset);

  if (absRaw <= trayWidth) {
    return rawOffset;
  }

  const extra = absRaw - trayWidth;
  if (!canFullSwipe) {
    const tight = Math.min(trayWidth + 32, trayWidth + extra * 0.25);
    return tight * sign;
  }

  const commitSpan = Math.max(1, commitThreshold - trayWidth);
  if (extra <= commitSpan) {
    const p = extra / commitSpan;
    // Slope smoothly tapers from 1.0 at trayWidth down to 0.64 at commitThreshold.
    const damped = trayWidth + commitSpan * (p - 0.18 * p * p);
    return damped * sign;
  }

  const over = extra - commitSpan;
  const commitVisual = trayWidth + commitSpan * 0.82;
  const safeRow = rowWidth > 0 ? rowWidth : SWIPE_DEFAULT_ROW_WIDTH;
  const maxVisual = Math.max(safeRow * 0.92, commitVisual + 48);
  const damped = Math.min(maxVisual, commitVisual + over * 0.35);
  return damped * sign;
}

/**
 * Computes per-frame visual offset, active tray side, and full-swipe armed state
 * on the UI thread during an active horizontal drag.
 */
export function computeSwipeDragStep(input: SwipeGestureInput): SwipeDragStepResult {
  'worklet';
  const {
    startOffset,
    translationX,
    velocityX,
    leftTrayWidth,
    rightTrayWidth,
    rowWidth,
    canFullSwipeLeft,
    canFullSwipeRight,
  } = input;

  let rawOffset = startOffset + translationX;

  // Closing an already-open tray clamps cleanly at 0 so it never overshoots into
  // revealing the opposite side's tray in the same gesture.
  if (startOffset < 0 && rawOffset > 0) {
    rawOffset = 0;
  } else if (startOffset > 0 && rawOffset < 0) {
    rawOffset = 0;
  }

  const side: SwipeSide | null = rawOffset < 0 ? 'left' : rawOffset > 0 ? 'right' : null;
  if (side === null) {
    return { visualOffset: 0, activeSide: null, armedSide: null };
  }

  const trayWidth = side === 'left' ? leftTrayWidth : rightTrayWidth;
  if (trayWidth <= 0) {
    return { visualOffset: 0, activeSide: null, armedSide: null };
  }

  const canFullSwipe = side === 'left' ? canFullSwipeLeft : canFullSwipeRight;
  const commitThreshold = computeCommitThreshold(trayWidth, rowWidth);
  const visualOffset = applySwipeResistance(
    rawOffset,
    trayWidth,
    commitThreshold,
    rowWidth,
    canFullSwipe,
  );
  const activeSide: SwipeSide | null = Math.abs(visualOffset) > 2 ? side : null;

  const sideSign = side === 'left' ? -1 : 1;
  const openVelocity = velocityX * sideSign;
  const startedOpenOnSameSide =
    startOffset !== 0 && (startOffset < 0 ? -1 : 1) === sideSign;
  const movingFurtherOpen = translationX * sideSign > 0;

  const armed =
    canFullSwipe &&
    Math.abs(rawOffset) >= commitThreshold &&
    openVelocity >= -SWIPE_CLOSING_VELOCITY_COMMIT_BLOCK &&
    (!startedOpenOnSameSide || movingFurtherOpen);

  return {
    visualOffset,
    activeSide,
    armedSide: armed ? side : null,
  };
}

/**
 * Resolves the final gesture release state (`commit`, `open`, or `close`) and
 * resting target offset. Enforces the strict closing-direction guard so dragging
 * an open tray back toward `0` or releasing with closing velocity can NEVER fire
 * full-swipe commit.
 */
export function resolveSwipeRelease(input: SwipeGestureInput): SwipeReleaseResult {
  'worklet';
  const {
    startOffset,
    translationX,
    velocityX,
    leftTrayWidth,
    rightTrayWidth,
    rowWidth,
    canFullSwipeLeft,
    canFullSwipeRight,
    leftPrimaryKind,
    rightPrimaryKind,
  } = input;

  let rawOffset = startOffset + translationX;

  if (startOffset < 0 && rawOffset > 0) {
    rawOffset = 0;
  } else if (startOffset > 0 && rawOffset < 0) {
    rawOffset = 0;
  }

  const side: SwipeSide | null = rawOffset < 0 ? 'left' : rawOffset > 0 ? 'right' : null;
  if (side === null) {
    return {
      outcome: 'close',
      commitSide: null,
      commitKind: null,
      nextOpenSide: null,
      targetOffset: 0,
      exitVelocity: velocityX,
    };
  }

  const trayWidth = side === 'left' ? leftTrayWidth : rightTrayWidth;
  if (trayWidth <= 0) {
    return {
      outcome: 'close',
      commitSide: null,
      commitKind: null,
      nextOpenSide: null,
      targetOffset: 0,
      exitVelocity: velocityX,
    };
  }

  const sideSign = side === 'left' ? -1 : 1;
  const canFullSwipe = side === 'left' ? canFullSwipeLeft : canFullSwipeRight;
  const commitThreshold = computeCommitThreshold(trayWidth, rowWidth);
  const absRaw = Math.abs(rawOffset);
  const openVelocity = velocityX * sideSign;
  const startedOpenOnSameSide =
    startOffset !== 0 && (startOffset < 0 ? -1 : 1) === sideSign;
  const movingFurtherOpen = translationX * sideSign > 0;

  // Strict closing-direction guard: never commit when moving or releasing toward 0.
  // Allows minor lift-off jitter (up to SWIPE_CLOSING_VELOCITY_COMMIT_BLOCK) once
  // deliberately pushed past commitThreshold, including from an already-open tray.
  const canCommit =
    canFullSwipe &&
    absRaw >= commitThreshold &&
    openVelocity >= -SWIPE_CLOSING_VELOCITY_COMMIT_BLOCK &&
    (!startedOpenOnSameSide || movingFurtherOpen);

  if (canCommit) {
    const commitKind = resolveSwipeActionKind(
      side === 'left' ? leftPrimaryKind : rightPrimaryKind,
    );
    if (commitKind === 'removing') {
      return {
        outcome: 'commit',
        commitSide: side,
        commitKind,
        nextOpenSide: null,
        targetOffset: computeRemovingExitTarget(side, rowWidth),
        exitVelocity: computeRemovingExitVelocity(side, velocityX),
      };
    }
    return {
      outcome: 'commit',
      commitSide: side,
      commitKind,
      nextOpenSide: null,
      targetOffset: 0,
      exitVelocity: 0,
    };
  }

  const openTarget = sideSign * trayWidth;

  if (startedOpenOnSameSide) {
    const closingDistance = -translationX * sideSign;
    if (openVelocity <= -SWIPE_CLOSE_FLICK_VELOCITY) {
      return {
        outcome: 'close',
        commitSide: null,
        commitKind: null,
        nextOpenSide: null,
        targetOffset: 0,
        exitVelocity: velocityX,
      };
    }
    if (
      closingDistance >= SWIPE_CLOSE_DRAG_THRESHOLD &&
      openVelocity < SWIPE_OPEN_FLICK_VELOCITY
    ) {
      return {
        outcome: 'close',
        commitSide: null,
        commitKind: null,
        nextOpenSide: null,
        targetOffset: 0,
        exitVelocity: velocityX,
      };
    }
    if (absRaw <= trayWidth * 0.5) {
      return {
        outcome: 'close',
        commitSide: null,
        commitKind: null,
        nextOpenSide: null,
        targetOffset: 0,
        exitVelocity: velocityX,
      };
    }
    return {
      outcome: 'open',
      commitSide: null,
      commitKind: null,
      nextOpenSide: side,
      targetOffset: openTarget,
      exitVelocity: velocityX,
    };
  }

  // Started from closed (0)
  if (openVelocity <= -SWIPE_CLOSE_FLICK_VELOCITY) {
    return {
      outcome: 'close',
      commitSide: null,
      commitKind: null,
      nextOpenSide: null,
      targetOffset: 0,
      exitVelocity: velocityX,
    };
  }
  if (openVelocity >= SWIPE_OPEN_FLICK_VELOCITY && absRaw >= 16) {
    return {
      outcome: 'open',
      commitSide: null,
      commitKind: null,
      nextOpenSide: side,
      targetOffset: openTarget,
      exitVelocity: velocityX,
    };
  }
  if (
    absRaw >= SWIPE_REVEAL_MIN_DISTANCE &&
    openVelocity >= -SWIPE_CLOSING_VELOCITY_OPEN_BLOCK
  ) {
    return {
      outcome: 'open',
      commitSide: null,
      commitKind: null,
      nextOpenSide: side,
      targetOffset: openTarget,
      exitVelocity: velocityX,
    };
  }

  return {
    outcome: 'close',
    commitSide: null,
    commitKind: null,
    nextOpenSide: null,
    targetOffset: 0,
    exitVelocity: velocityX,
  };
}
