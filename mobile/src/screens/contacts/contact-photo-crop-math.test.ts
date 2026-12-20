import {
  CONTACT_PHOTO_DOUBLE_TAP_SCALE,
  CONTACT_PHOTO_MAX_OUTPUT_SIZE,
  CONTACT_PHOTO_MAX_SCALE,
  CONTACT_PHOTO_MIN_SCALE,
  clampCropScale,
  clampCropTranslation,
  computeBaseCoverSize,
  computeDoubleTapCropTransform,
  computeInteractivePhotoCropRect,
  computePinchCropTransform,
  normalizePositivePhotoDimension,
} from './contact-photo-crop-math';

describe('contact-photo-crop-math (#1111)', () => {
  it('clamps zoom scale strictly within [1, 4] and handles non-finite inputs safely', () => {
    expect(CONTACT_PHOTO_MIN_SCALE).toBe(1);
    expect(CONTACT_PHOTO_MAX_SCALE).toBe(4);
    expect(clampCropScale(0.25)).toBe(1);
    expect(clampCropScale(-3)).toBe(1);
    expect(clampCropScale(1)).toBe(1);
    expect(clampCropScale(2.5)).toBe(2.5);
    expect(clampCropScale(4)).toBe(4);
    expect(clampCropScale(9.5)).toBe(4);
    expect(clampCropScale(Number.NaN)).toBe(1);
    expect(clampCropScale(Number.POSITIVE_INFINITY)).toBe(1);
  });

  it('computes cover-fit base dimensions filling the square viewport without letterbox gaps', () => {
    expect(computeBaseCoverSize(1600, 800, 300)).toEqual({ width: 600, height: 300 });
    expect(computeBaseCoverSize(800, 1600, 300)).toEqual({ width: 300, height: 600 });
    expect(computeBaseCoverSize(1000, 1000, 300)).toEqual({ width: 300, height: 300 });
  });

  it('clamps pan translation so the crop frame never exposes empty margins', () => {
    // Landscape 1600x800 in 300x300 viewport:
    // At 1x: displayed 600x300 -> maxX = 150, maxY = 0
    expect(
      clampCropTranslation({
        translateX: 500,
        translateY: 80,
        scale: 1,
        imageWidth: 1600,
        imageHeight: 800,
        viewportSize: 300,
      }),
    ).toEqual({ translateX: 150, translateY: 0 });

    expect(
      clampCropTranslation({
        translateX: -500,
        translateY: -80,
        scale: 1,
        imageWidth: 1600,
        imageHeight: 800,
        viewportSize: 300,
      }),
    ).toEqual({ translateX: -150, translateY: 0 });

    // At 2x: displayed 1200x600 -> maxX = 450, maxY = 150
    expect(
      clampCropTranslation({
        translateX: 999,
        translateY: -999,
        scale: 2,
        imageWidth: 1600,
        imageHeight: 800,
        viewportSize: 300,
      }),
    ).toEqual({ translateX: 450, translateY: -150 });

    // Portrait 900x1800 in 300x300 viewport at 1x -> maxX = 0, maxY = 150
    expect(
      clampCropTranslation({
        translateX: 40,
        translateY: 400,
        scale: 1,
        imageWidth: 900,
        imageHeight: 1800,
        viewportSize: 300,
      }),
    ).toEqual({ translateX: 0, translateY: 150 });
  });

  it('toggles double-tap zoom between 1x centered and zoomed-in clamped around tap point', () => {
    // From 1x, tapping near the right edge zooms in and shifts image left (negative translateX)
    const zoomed = computeDoubleTapCropTransform({
      currentScale: 1,
      tapX: 250,
      tapY: 150,
      imageWidth: 1000,
      imageHeight: 1000,
      viewportSize: 300,
    });
    expect(zoomed.scale).toBe(CONTACT_PHOTO_DOUBLE_TAP_SCALE);
    expect(zoomed.translateX).toBeLessThan(0);
    expect(zoomed.translateY).toBe(0);

    // From zoomed state, double-tapping resets cleanly back to 1x centered
    const reset = computeDoubleTapCropTransform({
      currentScale: zoomed.scale,
      tapX: 120,
      tapY: 120,
      imageWidth: 1000,
      imageHeight: 1000,
      viewportSize: 300,
    });
    expect(reset).toEqual({ scale: 1, translateX: 0, translateY: 0 });
  });

  it('anchors pinch zoom around an off-center finger focal point so the image pixel stays under the fingers', () => {
    // 1000x1000 photo in 300x300 viewport (center = 150, 150).
    // Fingers pinch at (225, 100) -> offset from center = (+75, -50).
    // Zooming from 1x to 2x should keep image point (+75, -50) right at viewport offset (+75, -50):
    // vx = px * scale + tx => 75 = 75 * 2 + tx => tx = -75; -50 = -50 * 2 + ty => ty = +50.
    const next = computePinchCropTransform({
      startScale: 1,
      startTranslateX: 0,
      startTranslateY: 0,
      gestureScale: 2,
      focalX: 225,
      focalY: 100,
      imageWidth: 1000,
      imageHeight: 1000,
      viewportSize: 300,
    });
    expect(next).toEqual({ scale: 2, translateX: -75, translateY: 50 });

    // Verify invariant: image point (75, -50) maps back to the exact focal offset (75, -50).
    expect(75 * next.scale + next.translateX).toBe(75);
    expect(-50 * next.scale + next.translateY).toBe(-50);

    // Pinching near the far edge clamps cleanly without exposing empty margins.
    const edgeZoom = computePinchCropTransform({
      startScale: 1,
      startTranslateX: 0,
      startTranslateY: 0,
      gestureScale: 2,
      focalX: 300,
      focalY: 300,
      imageWidth: 1000,
      imageHeight: 1000,
      viewportSize: 300,
    });
    expect(edgeZoom).toEqual({ scale: 2, translateX: -150, translateY: -150 });
  });

  it('normalizes zero or missing photo dimensions safely instead of collapsing to 1x1', () => {
    expect(normalizePositivePhotoDimension(0)).toBe(512);
    expect(normalizePositivePhotoDimension(-10)).toBe(512);
    expect(normalizePositivePhotoDimension(undefined)).toBe(512);
    expect(normalizePositivePhotoDimension(1200)).toBe(1200);
  });

  it('computes exact <=512x512 square crop rectangles across center, edge pans, zoom, and small images', () => {
    // Landscape 1600x800, viewport 300:
    // Center at 1x -> originX=400, originY=0, 800x800, resized to 512
    expect(
      computeInteractivePhotoCropRect({
        imageWidth: 1600,
        imageHeight: 800,
        viewportSize: 300,
        scale: 1,
        translateX: 0,
        translateY: 0,
      }),
    ).toEqual({
      originX: 400,
      originY: 0,
      width: 800,
      height: 800,
      targetSize: CONTACT_PHOTO_MAX_OUTPUT_SIZE,
    });

    // Pan all the way right (tx = +150) reveals the left edge of the photo -> originX = 0
    expect(
      computeInteractivePhotoCropRect({
        imageWidth: 1600,
        imageHeight: 800,
        viewportSize: 300,
        scale: 1,
        translateX: 150,
        translateY: 0,
      }),
    ).toEqual({
      originX: 0,
      originY: 0,
      width: 800,
      height: 800,
      targetSize: 512,
    });

    // Pan all the way left (tx = -150) reveals the right edge of the photo -> originX = 800
    expect(
      computeInteractivePhotoCropRect({
        imageWidth: 1600,
        imageHeight: 800,
        viewportSize: 300,
        scale: 1,
        translateX: -150,
        translateY: 0,
      }),
    ).toEqual({
      originX: 800,
      originY: 0,
      width: 800,
      height: 800,
      targetSize: 512,
    });

    // Zoomed 2x on 1000x1000 image, centered -> 500x500 crop, never upscaled to 512
    expect(
      computeInteractivePhotoCropRect({
        imageWidth: 1000,
        imageHeight: 1000,
        viewportSize: 300,
        scale: 2,
        translateX: 0,
        translateY: 0,
      }),
    ).toEqual({
      originX: 250,
      originY: 250,
      width: 500,
      height: 500,
      targetSize: 500,
    });

    // Zoomed 4x and panned to bottom-right corner on 2000x1000 image:
    // min(2000,1000)=1000 -> side = 250, originX = 1750, originY = 750, targetSize = 250
    const bottomRight = computeInteractivePhotoCropRect({
      imageWidth: 2000,
      imageHeight: 1000,
      viewportSize: 300,
      scale: 4,
      translateX: -10_000,
      translateY: -10_000,
    });
    expect(bottomRight).toEqual({
      originX: 1750,
      originY: 750,
      width: 250,
      height: 250,
      targetSize: 250,
    });
    expect(bottomRight.originX + bottomRight.width).toBeLessThanOrEqual(2000);
    expect(bottomRight.originY + bottomRight.height).toBeLessThanOrEqual(1000);
    expect(bottomRight.targetSize).toBeLessThanOrEqual(512);

    // Small 320x240 image -> side = 240, targetSize = 240 (never upscaled)
    expect(
      computeInteractivePhotoCropRect({
        imageWidth: 320,
        imageHeight: 240,
        viewportSize: 300,
        scale: 1,
        translateX: 0,
        translateY: 0,
      }),
    ).toEqual({
      originX: 40,
      originY: 0,
      width: 240,
      height: 240,
      targetSize: 240,
    });
  });
});
