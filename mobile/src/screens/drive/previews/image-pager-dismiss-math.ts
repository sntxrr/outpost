/**
 * Pure UI-thread math for unzoomed vertical pan-down-to-dismiss on
 * `ImagePagerPreview` (ADR-0035 Fluid Interfaces motion standard).
 */

/** Critically damped snap-back spring when a dismiss drag cancels or falls short (ζ ≈ 1.00). */
export const IMAGE_DISMISS_SETTLE_SPRING_CONFIG = {
  damping: 37,
  stiffness: 340,
  mass: 1,
  overshootClamping: true,
} as const;

/** Brisk critically damped exit spring carrying release velocity off-screen (ζ = 1.00). */
export const IMAGE_DISMISS_CLOSE_SPRING_CONFIG = {
  damping: 36,
  stiffness: 360,
  mass: 0.9,
  overshootClamping: true,
} as const;

/** Downward pan activation threshold (pt). Positive-only so upward drags don't claim touches. */
export const IMAGE_DISMISS_ACTIVE_OFFSET_Y = 12;

/** Horizontal movement (pt) that fails the vertical dismiss pan so horizontal paging wins. */
export const IMAGE_DISMISS_FAIL_OFFSET_X = 16;

/** Fraction of viewport height required to dismiss without a fast flick. */
export const IMAGE_DISMISS_DISTANCE_RATIO = 0.22;

/** Minimum and maximum drag distance thresholds (pt). */
export const IMAGE_DISMISS_MIN_DISTANCE = 90;
export const IMAGE_DISMISS_MAX_DISTANCE = 180;

/** Release velocity (pt/s) that counts as a deliberate downward flick to dismiss. */
export const IMAGE_DISMISS_FLICK_VELOCITY = 800;

/** Minimum downward drag distance (pt) required for a fast flick to dismiss. */
export const IMAGE_DISMISS_FLICK_MIN_DISTANCE = 20;

/** Upward release velocity (pt/s) that cancels a dismiss even past the distance threshold. */
export const IMAGE_DISMISS_REVERSE_VELOCITY_BLOCK = 200;

/** Upper cap (pt/s) on release velocity carried into dismiss / snap-back springs. */
export const IMAGE_DISMISS_MAX_RELEASE_VELOCITY = 3500;

/** Maximum upward rubber-band stretch (pt) if a user pulls back above y=0 mid-drag. */
export const IMAGE_DISMISS_UPWARD_RUBBER_BAND_MAX = 24;

/** Extra distance (pt) past the viewport height so the image clears the screen cleanly. */
export const IMAGE_DISMISS_OFFSCREEN_MARGIN = 48;

/** Drag distance (pt) over which overlay toolbar chrome fades to 0. */
export const IMAGE_DISMISS_CHROME_FADE_DISTANCE = 60;

/** Fraction of viewport height over which the black media backdrop fades from 1 to 0. */
export const IMAGE_DISMISS_BACKDROP_FADE_RATIO = 0.65;

export interface ImageDismissReleaseInput {
  /** Live vertical translation (pt), positive = downward. */
  readonly translationY: number;
  /** Release vertical velocity (pt/s), positive = downward. */
  readonly velocityY: number;
  /** Current viewport height (pt). */
  readonly viewportHeight: number;
}

/** Distance (pt) a downward drag must reach to dismiss without a fast flick. */
export function computeImageDismissThreshold(viewportHeight: number): number {
  'worklet';
  const safeHeight = Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : 0;
  return Math.min(
    IMAGE_DISMISS_MAX_DISTANCE,
    Math.max(IMAGE_DISMISS_MIN_DISTANCE, safeHeight * IMAGE_DISMISS_DISTANCE_RATIO),
  );
}

/** Tracks downward drags 1:1 and gently rubber-bands upward drags past y=0. */
export function computeImageDismissTranslateY(translationY: number): number {
  'worklet';
  if (!Number.isFinite(translationY)) {
    return 0;
  }
  if (translationY >= 0) {
    return translationY;
  }
  const up = -translationY;
  const max = IMAGE_DISMISS_UPWARD_RUBBER_BAND_MAX;
  return -((max * up) / (up + max * 2));
}

/** Computes black backdrop opacity `[0, 1]` as the unzoomed image is dragged downward. */
export function computeImageDismissBackdropOpacity(
  translateY: number,
  viewportHeight: number,
): number {
  'worklet';
  if (!Number.isFinite(translateY) || translateY <= 0) {
    return 1;
  }
  const safeHeight =
    Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : 600;
  const fadeSpan = Math.max(1, safeHeight * IMAGE_DISMISS_BACKDROP_FADE_RATIO);
  return Math.max(0, Math.min(1, 1 - translateY / fadeSpan));
}

/** Computes overlay toolbar chrome opacity `[0, 1]` as the image starts dragging downward. */
export function computeImageDismissChromeOpacity(translateY: number): number {
  'worklet';
  if (!Number.isFinite(translateY) || translateY <= 0) {
    return 1;
  }
  return Math.max(0, Math.min(1, 1 - translateY / IMAGE_DISMISS_CHROME_FADE_DISTANCE));
}

/** Decides whether a released unzoomed drag should dismiss or spring back to rest. */
export function shouldDismissImageDrag({
  translationY,
  velocityY,
  viewportHeight,
}: ImageDismissReleaseInput): boolean {
  'worklet';
  if (!Number.isFinite(translationY) || translationY <= 0) {
    return false;
  }
  const safeVelocity = Number.isFinite(velocityY) ? velocityY : 0;
  if (safeVelocity <= -IMAGE_DISMISS_REVERSE_VELOCITY_BLOCK) {
    return false;
  }
  const threshold = computeImageDismissThreshold(viewportHeight);
  if (translationY >= threshold) {
    return true;
  }
  return (
    safeVelocity >= IMAGE_DISMISS_FLICK_VELOCITY &&
    translationY >= IMAGE_DISMISS_FLICK_MIN_DISTANCE
  );
}

/** Clamps downward exit velocity into `[0, MAX]` so upward lift jitter never pulls back. */
export function computeImageDismissCloseVelocity(velocityY: number): number {
  'worklet';
  if (!Number.isFinite(velocityY) || velocityY <= 0) {
    return 0;
  }
  return Math.min(IMAGE_DISMISS_MAX_RELEASE_VELOCITY, velocityY);
}

/** Clamps snap-back velocity into `[-MAX, MAX]` and normalizes `-0` to `0`. */
export function clampImageDismissSettleVelocity(velocityY: number): number {
  'worklet';
  if (!Number.isFinite(velocityY)) {
    return 0;
  }
  const clamped = Math.max(
    -IMAGE_DISMISS_MAX_RELEASE_VELOCITY,
    Math.min(IMAGE_DISMISS_MAX_RELEASE_VELOCITY, velocityY),
  );
  return clamped === 0 ? 0 : clamped;
}

/** Computes the off-screen target Y (pt) for the closing spring. */
export function computeImageDismissOffscreenY(viewportHeight: number): number {
  'worklet';
  const safeHeight =
    Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : 320;
  return Math.max(320, safeHeight) + IMAGE_DISMISS_OFFSCREEN_MARGIN;
}
