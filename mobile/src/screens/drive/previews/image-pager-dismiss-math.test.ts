import {
  IMAGE_DISMISS_FLICK_MIN_DISTANCE,
  IMAGE_DISMISS_FLICK_VELOCITY,
  IMAGE_DISMISS_MAX_DISTANCE,
  IMAGE_DISMISS_MAX_RELEASE_VELOCITY,
  IMAGE_DISMISS_MIN_DISTANCE,
  IMAGE_DISMISS_REVERSE_VELOCITY_BLOCK,
  IMAGE_DISMISS_UPWARD_RUBBER_BAND_MAX,
  clampImageDismissSettleVelocity,
  computeImageDismissBackdropOpacity,
  computeImageDismissChromeOpacity,
  computeImageDismissCloseVelocity,
  computeImageDismissOffscreenY,
  computeImageDismissThreshold,
  computeImageDismissTranslateY,
  shouldDismissImageDrag,
} from './image-pager-dismiss-math';

describe('image-pager-dismiss-math', () => {
  it('computes a viewport-scaled dismiss distance clamped to [min, max]', () => {
    expect(computeImageDismissThreshold(200)).toBe(IMAGE_DISMISS_MIN_DISTANCE);
    expect(computeImageDismissThreshold(0)).toBe(IMAGE_DISMISS_MIN_DISTANCE);
    expect(computeImageDismissThreshold(Number.NaN)).toBe(IMAGE_DISMISS_MIN_DISTANCE);
    expect(computeImageDismissThreshold(2000)).toBe(IMAGE_DISMISS_MAX_DISTANCE);

    const phone = computeImageDismissThreshold(600);
    expect(phone).toBeGreaterThanOrEqual(IMAGE_DISMISS_MIN_DISTANCE);
    expect(phone).toBeLessThanOrEqual(IMAGE_DISMISS_MAX_DISTANCE);
  });

  it('tracks downward drags 1:1 and gently rubber-bands upward drags', () => {
    expect(computeImageDismissTranslateY(0)).toBe(0);
    expect(computeImageDismissTranslateY(120)).toBe(120);

    const slightUp = computeImageDismissTranslateY(-20);
    const farUp = computeImageDismissTranslateY(-600);
    expect(slightUp).toBeLessThan(0);
    expect(slightUp).toBeGreaterThan(-20);
    expect(farUp).toBeLessThan(slightUp);
    expect(farUp).toBeGreaterThan(-IMAGE_DISMISS_UPWARD_RUBBER_BAND_MAX);
  });

  it('fades backdrop opacity smoothly from 1 to 0 as translateY increases', () => {
    expect(computeImageDismissBackdropOpacity(0, 800)).toBe(1);
    expect(computeImageDismissBackdropOpacity(-40, 800)).toBe(1);

    const mid = computeImageDismissBackdropOpacity(200, 800);
    const further = computeImageDismissBackdropOpacity(400, 800);
    expect(mid).toBeLessThan(1);
    expect(mid).toBeGreaterThan(further);
    expect(further).toBeGreaterThanOrEqual(0);
    expect(computeImageDismissBackdropOpacity(900, 800)).toBe(0);
  });

  it('fades overlay chrome opacity early during a downward drag', () => {
    expect(computeImageDismissChromeOpacity(0)).toBe(1);
    expect(computeImageDismissChromeOpacity(-10)).toBe(1);
    expect(computeImageDismissChromeOpacity(30)).toBeCloseTo(0.5, 2);
    expect(computeImageDismissChromeOpacity(120)).toBe(0);
  });

  it('dismisses past distance threshold or on a fast downward flick, and cancels on reverse velocity', () => {
    const viewportHeight = 800;
    const threshold = computeImageDismissThreshold(viewportHeight);

    // Short drag with no flick stays open.
    expect(
      shouldDismissImageDrag({ translationY: threshold - 1, velocityY: 0, viewportHeight }),
    ).toBe(false);

    // Drag past threshold dismisses.
    expect(
      shouldDismissImageDrag({ translationY: threshold, velocityY: 0, viewportHeight }),
    ).toBe(true);

    // Fast downward flick dismisses once past minimum flick distance.
    expect(
      shouldDismissImageDrag({
        translationY: IMAGE_DISMISS_FLICK_MIN_DISTANCE,
        velocityY: IMAGE_DISMISS_FLICK_VELOCITY,
        viewportHeight,
      }),
    ).toBe(true);
    expect(
      shouldDismissImageDrag({
        translationY: IMAGE_DISMISS_FLICK_MIN_DISTANCE - 1,
        velocityY: IMAGE_DISMISS_FLICK_VELOCITY,
        viewportHeight,
      }),
    ).toBe(false);

    // Dragged past threshold then flung back upward stays open.
    expect(
      shouldDismissImageDrag({
        translationY: threshold + 80,
        velocityY: -IMAGE_DISMISS_REVERSE_VELOCITY_BLOCK,
        viewportHeight,
      }),
    ).toBe(false);

    // Upward drag never dismisses.
    expect(
      shouldDismissImageDrag({ translationY: -120, velocityY: 1200, viewportHeight }),
    ).toBe(false);
  });

  it('clamps close and settle velocities and computes offscreen exit target', () => {
    expect(computeImageDismissCloseVelocity(-400)).toBe(0);
    expect(computeImageDismissCloseVelocity(900)).toBe(900);
    expect(computeImageDismissCloseVelocity(9999)).toBe(IMAGE_DISMISS_MAX_RELEASE_VELOCITY);

    expect(clampImageDismissSettleVelocity(-9999)).toBe(-IMAGE_DISMISS_MAX_RELEASE_VELOCITY);
    expect(clampImageDismissSettleVelocity(9999)).toBe(IMAGE_DISMISS_MAX_RELEASE_VELOCITY);
    expect(clampImageDismissSettleVelocity(-0)).toBe(0);

    expect(computeImageDismissOffscreenY(844)).toBeGreaterThan(844);
    expect(computeImageDismissOffscreenY(0)).toBeGreaterThanOrEqual(320);
  });
});
