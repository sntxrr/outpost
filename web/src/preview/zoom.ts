export const ZOOM_MIN = 0.25;
export const ZOOM_MAX = 4.0;

export const ZOOM_STEPS: readonly number[] = [
  0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1.0, 1.1, 1.25, 1.5, 1.75, 2.0, 2.5, 3.0, 4.0,
];

export type ZoomState =
  | { mode: 'fit' }
  | { mode: 'custom'; scale: number };

export function clampZoom(scale: number): number {
  if (!Number.isFinite(scale)) return 1.0;
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, scale));
}

export function stepZoomIn(currentScale: number): number {
  const clamped = clampZoom(currentScale);
  for (const step of ZOOM_STEPS) {
    if (step > clamped + 0.005) return step;
  }
  return ZOOM_MAX;
}

export function stepZoomOut(currentScale: number): number {
  const clamped = clampZoom(currentScale);
  for (let i = ZOOM_STEPS.length - 1; i >= 0; i -= 1) {
    const step = ZOOM_STEPS[i]!;
    if (step < clamped - 0.005) return step;
  }
  return ZOOM_MIN;
}

/**
 * Computes a smooth, bounded zoom factor from a Ctrl/Cmd + wheel deltaY.
 * Keeps full floating-point precision so slow trackpad pinch ticks accumulate.
 * Negative deltaY zooms in; positive deltaY zooms out.
 */
export function wheelZoom(currentScale: number, deltaY: number): number {
  if (!Number.isFinite(deltaY) || deltaY === 0) return clampZoom(currentScale);
  const clampedDelta = Math.max(-240, Math.min(240, deltaY));
  const next = currentScale * Math.exp(-clampedDelta * 0.0025);
  return clampZoom(next);
}

export function formatZoomPercent(scale: number): string {
  return `${Math.round(clampZoom(scale) * 100)}%`;
}

/**
 * Computes the CSS pixel scale factor for fitting a PDF page width cleanly
 * inside the available stage width while capping tiny pages so they do not
 * blow up excessively on wide monitors.
 */
export function computePdfFitScale(
  pageWidthPt: number,
  availableWidthPx: number,
  maxAutoScale = 1.5,
): number {
  if (!(pageWidthPt > 0 && Number.isFinite(pageWidthPt))) return 1;
  if (!(availableWidthPx > 0 && Number.isFinite(availableWidthPx))) return 1;
  const widthFit = availableWidthPx / pageWidthPt;
  return Math.max(0.25, Math.min(widthFit, maxAutoScale));
}

/**
 * Computes the base CSS display dimensions for an image fitted inside a stage.
 * Large images shrink proportionally to fit; smaller images stay at natural size.
 */
export function computeImageFitDimensions(
  naturalWidth: number,
  naturalHeight: number,
  stageWidth: number,
  stageHeight: number,
): { width: number; height: number } {
  if (!(naturalWidth > 0 && naturalHeight > 0)) return { width: 0, height: 0 };
  if (!(stageWidth > 0 && stageHeight > 0)) {
    return { width: naturalWidth, height: naturalHeight };
  }
  const scale = Math.min(1, stageWidth / naturalWidth, stageHeight / naturalHeight);
  return {
    width: Math.max(1, Math.round(naturalWidth * scale)),
    height: Math.max(1, Math.round(naturalHeight * scale)),
  };
}
