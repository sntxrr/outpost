import { describe, expect, it } from 'vitest';
import {
  ZOOM_MAX,
  ZOOM_MIN,
  clampZoom,
  computeImageFitDimensions,
  computePdfFitScale,
  formatZoomPercent,
  stepZoomIn,
  stepZoomOut,
  wheelZoom,
} from './zoom';

describe('preview zoom helpers', () => {
  it('clamps out-of-range and non-finite zoom scales without discarding fractional precision', () => {
    expect(clampZoom(0.05)).toBe(ZOOM_MIN);
    expect(clampZoom(9.5)).toBe(ZOOM_MAX);
    expect(clampZoom(Number.NaN)).toBe(1);
    expect(clampZoom(1.256)).toBe(1.256);
  });

  it('steps zoom in and out cleanly across discrete zoom presets', () => {
    expect(stepZoomIn(1.0)).toBe(1.1);
    expect(stepZoomIn(1.1)).toBe(1.25);
    expect(stepZoomIn(1.25)).toBe(1.5);
    expect(stepZoomIn(ZOOM_MAX)).toBe(ZOOM_MAX);

    expect(stepZoomOut(1.0)).toBe(0.9);
    expect(stepZoomOut(0.9)).toBe(0.8);
    expect(stepZoomOut(ZOOM_MIN)).toBe(ZOOM_MIN);
  });

  it('handles intermediate custom scales without skipping or sticking', () => {
    expect(stepZoomIn(1.18)).toBe(1.25);
    expect(stepZoomOut(1.18)).toBe(1.1);
  });

  it('zooms smoothly with wheel deltaY, accumulates slow trackpad pinches, and clamps bounds', () => {
    const zoomedIn = wheelZoom(1.0, -100);
    expect(zoomedIn).toBeGreaterThan(1.0);
    expect(zoomedIn).toBeLessThanOrEqual(ZOOM_MAX);

    const zoomedOut = wheelZoom(1.0, 100);
    expect(zoomedOut).toBeLessThan(1.0);
    expect(zoomedOut).toBeGreaterThanOrEqual(ZOOM_MIN);

    // Sixty small trackpad pinch ticks (-1 each) must accumulate noticeably instead of rounding back to 1.0.
    let pinch = 1.0;
    for (let i = 0; i < 60; i += 1) {
      pinch = wheelZoom(pinch, -1);
    }
    expect(pinch).toBeGreaterThan(1.15);

    expect(wheelZoom(ZOOM_MAX, -200)).toBe(ZOOM_MAX);
    expect(wheelZoom(ZOOM_MIN, 200)).toBe(ZOOM_MIN);
    expect(wheelZoom(1.25, 0)).toBe(1.25);
  });

  it('formats zoom percentages cleanly', () => {
    expect(formatZoomPercent(1)).toBe('100%');
    expect(formatZoomPercent(1.25)).toBe('125%');
    expect(formatZoomPercent(0.33)).toBe('33%');
  });

  it('computes PDF fit scale for desktop and phone widths without blowing up tiny pages', () => {
    expect(computePdfFitScale(612, 1360)).toBe(1.5);
    expect(computePdfFitScale(612, 358)).toBeCloseTo(358 / 612, 4);
    expect(computePdfFitScale(160, 1360)).toBe(1.5);
  });

  it('fits large images inside stage without upscaling small images', () => {
    expect(computeImageFitDimensions(4000, 2000, 1000, 800)).toEqual({ width: 1000, height: 500 });
    expect(computeImageFitDimensions(32, 24, 1000, 800)).toEqual({ width: 32, height: 24 });
    expect(computeImageFitDimensions(1200, 2400, 1000, 600)).toEqual({ width: 300, height: 600 });
  });
});
