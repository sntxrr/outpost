/**
 * Pure UI-thread math for `SwipeDismissSheet`: spring configs, drag framing,
 * release resolution (stay / dismiss / collapse / expand / swipe-up), detent
 * heights, and keyboard-aware max height.
 */

/** A detent is a fixed sheet height in points, or `'max'` for the tallest height that fits. */
export type SwipeDismissSheetDetent = number | 'max';

/** Calm critically damped open spring (Fluid Interfaces, damping ratio ζ ≈ 1.01). */
export const SHEET_OPEN_SPRING_CONFIG = {
  damping: 36,
  stiffness: 320,
  mass: 1,
  overshootClamping: true,
} as const;

/** Critically damped detent-snap and drag-cancel settle spring (damping ratio ζ ≈ 1.00). */
export const SHEET_SETTLE_SPRING_CONFIG = {
  damping: 37,
  stiffness: 340,
  mass: 1,
  overshootClamping: true,
} as const;

/** Brisk critically damped close spring carrying release velocity off-screen (ζ = 1.00). */
export const SHEET_CLOSE_SPRING_CONFIG = {
  damping: 36,
  stiffness: 360,
  mass: 0.9,
  overshootClamping: true,
} as const;

/** Upper cap (pt/s) on release velocity carried into sheet springs. */
export const SHEET_MAX_RELEASE_VELOCITY = 3500;

/** Extra distance (pt) past its own height that a bottom sheet travels to leave the screen. */
export const SHEET_OFFSCREEN_MARGIN = 48;

/** Vertical distance (pt) before the sheet's pan activates. */
export const SHEET_ACTIVE_OFFSET_Y = 8;

/** Horizontal distance (pt) that fails the sheet pan so tab rows and swipe rows keep working. */
export const SHEET_FAIL_OFFSET_X = 24;

/** Horizontal distance (pt) before an optional horizontal sheet swipe activates. */
export const SHEET_HORIZONTAL_ACTIVE_OFFSET_X = 20;

/** Vertical distance (pt) that fails an optional horizontal sheet swipe so vertical dismiss/scroll wins. */
export const SHEET_HORIZONTAL_FAIL_OFFSET_Y = 14;

/** Minimum horizontal drag distance (pt) to commit a horizontal sheet swipe. */
export const SHEET_HORIZONTAL_SWIPE_DISTANCE = 48;

/** Minimum horizontal velocity (pt/s) that counts as a deliberate horizontal flick. */
export const SHEET_HORIZONTAL_SWIPE_VELOCITY = 500;

/** Minimum horizontal distance (pt) required alongside a horizontal flick. */
export const SHEET_HORIZONTAL_SWIPE_MIN_FLICK_DISTANCE = 16;

/** Horizontal-to-vertical ratio required so diagonal drags never trigger horizontal steps. */
export const SHEET_HORIZONTAL_SWIPE_RATIO = 1.5;

/** Release velocity (pt/s) that counts as a deliberate flick. */
export const SHEET_FLICK_VELOCITY = 800;

/** Minimum drag (pt) for a flick to count. */
export const SHEET_FLICK_MIN_DISTANCE = 12;

/** Dismiss distance is this fraction of the sheet height, clamped to [min, max]. */
export const SHEET_DISMISS_DISTANCE_RATIO = 0.25;
export const SHEET_DISMISS_MIN_DISTANCE = 64;
export const SHEET_DISMISS_MAX_DISTANCE = 160;

/** Upward drag (pt) that expands to the next detent or fires `onSwipeUp`. */
export const SHEET_EXPAND_DISTANCE = 56;

/** Release velocity (pt/s) back toward rest that cancels a dismiss or expand. */
export const SHEET_REVERSE_VELOCITY_BLOCK = 200;

/** Largest rubber-band stretch (pt) past a hard stop. */
export const SHEET_RUBBER_BAND_MAX = 28;

/** Smallest usable sheet height (pt). */
export const SHEET_MIN_HEIGHT = 200;

/** Gap (pt) kept between the sheet top and the status bar / keyboard-reduced window. */
export const SHEET_TOP_GAP = 12;

/** Default fraction of the window height a sheet may use. */
export const SHEET_DEFAULT_MAX_HEIGHT_RATIO = 0.9;

export type SheetReleaseAction = 'stay' | 'dismiss' | 'collapse' | 'expand' | 'swipe-up';

export interface SheetReleaseInput {
  /** Effective vertical drag (pt), positive = down. */
  readonly translationY: number;
  /** Release velocity (pt/s), positive = down. */
  readonly velocityY: number;
  /** Current measured sheet height (pt). */
  readonly sheetHeight: number;
  /** Current detent index (0 when the sheet has no detents). */
  readonly detentIndex: number;
  /** Number of detents (0 or 1 means a single resting height). */
  readonly detentCount: number;
  /** Whether swiping up past the top detent fires `onSwipeUp`. */
  readonly canSwipeUp: boolean;
}

export interface SheetReleaseResult {
  readonly action: SheetReleaseAction;
  /** Detent index to settle on (`collapse` / `expand` / `stay`). */
  readonly targetIndex: number;
}

export interface SheetDragFrameInput {
  /** Effective vertical drag (pt), positive = down. */
  readonly translationY: number;
  /** Resting height of the current detent, or `null` for a content-sized sheet. */
  readonly baseHeight: number | null;
  /** Height of the next-smaller detent, or `null` at the first detent. */
  readonly prevHeight: number | null;
  /** Height of the next-taller detent, or `null` at the top detent. */
  readonly nextHeight: number | null;
}

export interface SheetDragFrame {
  /** Visual `translateY` (pt). */
  readonly translateY: number;
  /** Visual height (pt), or `null` to keep the content-sized height. */
  readonly height: number | null;
}

/**
 * Clamps release velocity (pt/s) for a closing bottom sheet/card so minor upward lift-off
 * jitter never pulls the sheet back up while still carrying downward flick momentum.
 */
export function computeSheetCloseVelocity(velocityY: number): number {
  'worklet';
  return Math.max(0, Math.min(SHEET_MAX_RELEASE_VELOCITY, velocityY));
}

/**
 * Computes directed height velocity (pt/s) for detent-snap transitions:
 * - `'expand'` (growing taller): non-negative velocity carrying upward flick (`-velocityY`).
 * - `'collapse'` (shrinking shorter): non-positive velocity carrying downward flick (`-velocityY`).
 */
export function computeSheetDetentVelocity(
  action: 'expand' | 'collapse',
  velocityY: number,
): number {
  'worklet';
  const heightVelocity = -velocityY;
  if (action === 'expand') {
    const clamped = Math.max(0, Math.min(SHEET_MAX_RELEASE_VELOCITY, heightVelocity));
    return clamped === 0 ? 0 : clamped;
  }
  const clamped = Math.min(0, Math.max(-SHEET_MAX_RELEASE_VELOCITY, heightVelocity));
  return clamped === 0 ? 0 : clamped;
}

/**
 * Bounds release velocity (pt/s) for spring-back settle animations so extreme gesture
 * spikes stay calm.
 */
export function clampSheetSettleVelocity(velocity: number): number {
  'worklet';
  const clamped = Math.max(
    -SHEET_MAX_RELEASE_VELOCITY,
    Math.min(SHEET_MAX_RELEASE_VELOCITY, velocity),
  );
  return clamped === 0 ? 0 : clamped;
}

/** Soft, bounded stretch for drags past a hard stop. */
export function rubberBand(distance: number, max = SHEET_RUBBER_BAND_MAX): number {
  'worklet';
  if (distance <= 0) {
    return 0;
  }
  // Asymptotic: ~0.5x near the stop, approaching `max` for long drags.
  return (max * distance) / (distance + max * 2);
}

/** Distance (pt) a downward drag must reach to dismiss or collapse. */
export function computeSheetDismissDistance(sheetHeight: number): number {
  'worklet';
  const safe = sheetHeight > 0 ? sheetHeight : SHEET_MIN_HEIGHT;
  return Math.min(
    SHEET_DISMISS_MAX_DISTANCE,
    Math.max(SHEET_DISMISS_MIN_DISTANCE, safe * SHEET_DISMISS_DISTANCE_RATIO),
  );
}

/**
 * Maps a live drag to the sheet's visual frame:
 * - Down at the first detent (or a content-sized sheet): follows the finger 1:1.
 * - Down above the first detent: shrinks toward the next-smaller detent, then rubber-bands
 *   (a higher detent collapses one level per swipe; it never dismisses in one drag).
 * - Up below the top detent: grows toward the next-taller detent, then rubber-bands.
 * - Up at the top detent: rubber-bands the height (or lifts slightly when content-sized).
 */
export function computeSheetDragFrame(input: SheetDragFrameInput): SheetDragFrame {
  'worklet';
  const { translationY, baseHeight, prevHeight, nextHeight } = input;

  if (translationY >= 0) {
    if (baseHeight !== null && prevHeight !== null) {
      const span = Math.max(0, baseHeight - prevHeight);
      const shrink = Math.min(translationY, span);
      return {
        translateY: rubberBand(translationY - shrink),
        height: baseHeight - shrink,
      };
    }
    return { translateY: translationY, height: baseHeight };
  }

  const up = -translationY;
  if (baseHeight === null) {
    return { translateY: -rubberBand(up), height: null };
  }
  if (nextHeight !== null) {
    const span = Math.max(0, nextHeight - baseHeight);
    const grow = Math.min(up, span);
    return { translateY: 0, height: baseHeight + grow + rubberBand(up - grow) };
  }
  return { translateY: 0, height: baseHeight + rubberBand(up) };
}

/**
 * Resolves what a released drag does. Dragging far enough (or flicking) down dismisses at
 * the first detent and collapses one level above it; dragging far enough (or flicking) up
 * expands one level, or fires `onSwipeUp` at the top. Releasing while moving back toward
 * rest always stays put.
 */
export function resolveSheetRelease(input: SheetReleaseInput): SheetReleaseResult {
  'worklet';
  const { translationY, velocityY, sheetHeight, detentIndex, detentCount, canSwipeUp } = input;
  const lastIndex = Math.max(0, detentCount - 1);
  const index = Math.min(Math.max(0, detentIndex), lastIndex);
  const stay: SheetReleaseResult = { action: 'stay', targetIndex: index };

  if (translationY >= 0) {
    if (velocityY <= -SHEET_REVERSE_VELOCITY_BLOCK) {
      return stay;
    }
    const farEnough = translationY >= computeSheetDismissDistance(sheetHeight);
    const flick = velocityY >= SHEET_FLICK_VELOCITY && translationY >= SHEET_FLICK_MIN_DISTANCE;
    if (!farEnough && !flick) {
      return stay;
    }
    if (index > 0) {
      return { action: 'collapse', targetIndex: index - 1 };
    }
    return { action: 'dismiss', targetIndex: index };
  }

  if (velocityY >= SHEET_REVERSE_VELOCITY_BLOCK) {
    return stay;
  }
  const up = -translationY;
  const farEnough = up >= SHEET_EXPAND_DISTANCE;
  const flick = velocityY <= -SHEET_FLICK_VELOCITY && up >= SHEET_FLICK_MIN_DISTANCE;
  if (!farEnough && !flick) {
    return stay;
  }
  if (index < lastIndex) {
    return { action: 'expand', targetIndex: index + 1 };
  }
  if (canSwipeUp) {
    return { action: 'swipe-up', targetIndex: index };
  }
  return stay;
}

export interface SheetMaxHeightInput {
  readonly windowHeight: number;
  readonly topInset: number;
  readonly keyboardHeight: number;
  readonly maxHeightRatio?: number;
}

/**
 * Tallest height a sheet may take: a fraction of the window, and never taller than the
 * space left above the keyboard (so the focused input is never covered).
 */
export function computeSheetMaxHeight({
  windowHeight,
  topInset,
  keyboardHeight,
  maxHeightRatio = SHEET_DEFAULT_MAX_HEIGHT_RATIO,
}: SheetMaxHeightInput): number {
  const ratioCap = Math.round(windowHeight * maxHeightRatio);
  const spaceAboveKeyboard =
    windowHeight - Math.max(0, topInset) - Math.max(0, keyboardHeight) - SHEET_TOP_GAP;
  return Math.max(SHEET_MIN_HEIGHT, Math.min(ratioCap, spaceAboveKeyboard));
}

/** Resolves detents to concrete heights, each clamped to `maxHeight`. */
export function resolveDetentHeights(
  detents: readonly SwipeDismissSheetDetent[] | undefined,
  maxHeight: number,
): readonly number[] {
  if (!detents || detents.length === 0) {
    return [];
  }
  return detents.map((detent) =>
    detent === 'max' ? maxHeight : Math.min(maxHeight, Math.max(SHEET_MIN_HEIGHT, detent)),
  );
}

export interface SheetHorizontalSwipeInput {
  /** Horizontal drag distance (pt), negative = swipe left, positive = swipe right. */
  readonly translationX: number;
  /** Vertical drag distance (pt). */
  readonly translationY: number;
  /** Horizontal release velocity (pt/s). */
  readonly velocityX: number;
}

/**
 * Resolves a horizontal swipe on a sheet:
 * - Left swipe (`translationX < 0`) returns `+1` (next item/day).
 * - Right swipe (`translationX > 0`) returns `-1` (previous item/day).
 * - Vertical-dominant, short/slow, or reversed-velocity drags return `0`.
 */
export function resolveSheetHorizontalSwipe(input: SheetHorizontalSwipeInput): -1 | 0 | 1 {
  'worklet';
  const { translationX, translationY, velocityX } = input;
  if (Math.abs(translationX) <= Math.abs(translationY) * SHEET_HORIZONTAL_SWIPE_RATIO) {
    return 0;
  }
  if (translationX < 0) {
    if (velocityX >= SHEET_REVERSE_VELOCITY_BLOCK) {
      return 0;
    }
    const farEnough = translationX <= -SHEET_HORIZONTAL_SWIPE_DISTANCE;
    const flick =
      velocityX <= -SHEET_HORIZONTAL_SWIPE_VELOCITY &&
      translationX <= -SHEET_HORIZONTAL_SWIPE_MIN_FLICK_DISTANCE;
    return farEnough || flick ? 1 : 0;
  }
  if (translationX > 0) {
    if (velocityX <= -SHEET_REVERSE_VELOCITY_BLOCK) {
      return 0;
    }
    const farEnough = translationX >= SHEET_HORIZONTAL_SWIPE_DISTANCE;
    const flick =
      velocityX >= SHEET_HORIZONTAL_SWIPE_VELOCITY &&
      translationX >= SHEET_HORIZONTAL_SWIPE_MIN_FLICK_DISTANCE;
    return farEnough || flick ? -1 : 0;
  }
  return 0;
}
