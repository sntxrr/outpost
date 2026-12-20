export const CONTACT_PHOTO_MIN_SCALE = 1;
export const CONTACT_PHOTO_MAX_SCALE = 4;
export const CONTACT_PHOTO_DOUBLE_TAP_SCALE = 2.5;
export const CONTACT_PHOTO_MAX_OUTPUT_SIZE = 512;

export interface CropTransformState {
  readonly scale: number;
  readonly translateX: number;
  readonly translateY: number;
}

export interface CropTranslationInput {
  readonly translateX: number;
  readonly translateY: number;
  readonly scale: number;
  readonly imageWidth: number;
  readonly imageHeight: number;
  readonly viewportSize: number;
}

export interface DoubleTapCropInput {
  readonly currentScale: number;
  readonly tapX: number;
  readonly tapY: number;
  readonly imageWidth: number;
  readonly imageHeight: number;
  readonly viewportSize: number;
}

export interface PinchCropInput {
  readonly startScale: number;
  readonly startTranslateX: number;
  readonly startTranslateY: number;
  readonly gestureScale: number;
  /** Pinch focal X inside `[0, viewportSize]`. Defaults to viewport center. */
  readonly focalX?: number;
  /** Pinch focal Y inside `[0, viewportSize]`. Defaults to viewport center. */
  readonly focalY?: number;
  readonly imageWidth: number;
  readonly imageHeight: number;
  readonly viewportSize: number;
}

/**
 * Normalizes a reported photo dimension so missing or zero dimensions never
 * collapse to a 1×1 crop plan.
 */
export function normalizePositivePhotoDimension(
  value: number | null | undefined,
  fallback: number = CONTACT_PHOTO_MAX_OUTPUT_SIZE,
): number {
  'worklet';
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value;
  }
  return fallback;
}

export interface InteractivePhotoCropInput {
  readonly imageWidth: number;
  readonly imageHeight: number;
  readonly viewportSize: number;
  readonly scale: number;
  readonly translateX: number;
  readonly translateY: number;
  readonly maxOutputSize?: number;
}

export interface InteractivePhotoCropRect {
  readonly originX: number;
  readonly originY: number;
  readonly width: number;
  readonly height: number;
  readonly targetSize: number;
}

/** Clamps a pinch/zoom scale strictly into `[1, 4]` (defaulting non-finite values to `1`). */
export function clampCropScale(scale: number): number {
  'worklet';
  if (!Number.isFinite(scale)) {
    return CONTACT_PHOTO_MIN_SCALE;
  }
  if (scale < CONTACT_PHOTO_MIN_SCALE) {
    return CONTACT_PHOTO_MIN_SCALE;
  }
  if (scale > CONTACT_PHOTO_MAX_SCALE) {
    return CONTACT_PHOTO_MAX_SCALE;
  }
  return scale;
}

/**
 * Computes the base (`1×`) rendered image dimensions that cover a square crop
 * viewport without leaving any empty letterbox margins.
 */
export function computeBaseCoverSize(
  imageWidth: number,
  imageHeight: number,
  viewportSize: number,
): { readonly width: number; readonly height: number } {
  'worklet';
  const safeW = Number.isFinite(imageWidth) && imageWidth > 0 ? imageWidth : 1;
  const safeH = Number.isFinite(imageHeight) && imageHeight > 0 ? imageHeight : 1;
  const safeViewport = Number.isFinite(viewportSize) && viewportSize > 0 ? viewportSize : 1;
  const baseScale = safeViewport / Math.min(safeW, safeH);
  return {
    width: safeW * baseScale,
    height: safeH * baseScale,
  };
}

/**
 * Clamps pan offsets (`translateX`, `translateY`) for the current zoom scale so
 * the image always fully covers the square crop viewport with zero empty border.
 */
export function clampCropTranslation(
  input: CropTranslationInput,
): { readonly translateX: number; readonly translateY: number } {
  'worklet';
  const safeScale = clampCropScale(input.scale);
  const safeViewport =
    Number.isFinite(input.viewportSize) && input.viewportSize > 0 ? input.viewportSize : 1;
  const base = computeBaseCoverSize(input.imageWidth, input.imageHeight, safeViewport);
  const displayedW = base.width * safeScale;
  const displayedH = base.height * safeScale;

  const maxX = Math.max(0, (displayedW - safeViewport) / 2);
  const maxY = Math.max(0, (displayedH - safeViewport) / 2);

  const rawX = Number.isFinite(input.translateX) ? input.translateX : 0;
  const rawY = Number.isFinite(input.translateY) ? input.translateY : 0;

  const translateX = Math.min(maxX, Math.max(-maxX, rawX));
  const translateY = Math.min(maxY, Math.max(-maxY, rawY));

  return {
    translateX: translateX === 0 ? 0 : translateX,
    translateY: translateY === 0 ? 0 : translateY,
  };
}

/**
 * Computes focal-point-anchored pinch zoom so the image pixel directly beneath
 * the user's fingers `(focalX, focalY)` stays pinned under the fingers while
 * zooming, then clamps translation strictly inside the crop viewport bounds.
 */
export function computePinchCropTransform(
  input: PinchCropInput,
): CropTransformState {
  'worklet';
  const safeStartScale = clampCropScale(input.startScale);
  const safeGestureScale =
    Number.isFinite(input.gestureScale) && input.gestureScale > 0 ? input.gestureScale : 1;
  const nextScale = clampCropScale(safeStartScale * safeGestureScale);
  const safeViewport =
    Number.isFinite(input.viewportSize) && input.viewportSize > 0 ? input.viewportSize : 1;
  const half = safeViewport / 2;

  const fx =
    (input.focalX !== undefined && Number.isFinite(input.focalX) ? input.focalX : half) - half;
  const fy =
    (input.focalY !== undefined && Number.isFinite(input.focalY) ? input.focalY : half) - half;

  const startTx = Number.isFinite(input.startTranslateX) ? input.startTranslateX : 0;
  const startTy = Number.isFinite(input.startTranslateY) ? input.startTranslateY : 0;
  const scaleRatio = nextScale / safeStartScale;

  const rawTx = fx - (fx - startTx) * scaleRatio;
  const rawTy = fy - (fy - startTy) * scaleRatio;

  const clamped = clampCropTranslation({
    translateX: rawTx,
    translateY: rawTy,
    scale: nextScale,
    imageWidth: input.imageWidth,
    imageHeight: input.imageHeight,
    viewportSize: safeViewport,
  });

  return {
    scale: nextScale,
    translateX: clamped.translateX,
    translateY: clamped.translateY,
  };
}

/**
 * Computes the target transform for a double-tap inside the crop viewport:
 * - If already zoomed (`> 1.05×`), resets cleanly to `1×` centered.
 * - Otherwise zooms to `CONTACT_PHOTO_DOUBLE_TAP_SCALE` anchored toward the tap
 *   point and clamped inside the viewport bounds.
 */
export function computeDoubleTapCropTransform(
  input: DoubleTapCropInput,
): CropTransformState {
  'worklet';
  const safeCurrent = clampCropScale(input.currentScale);
  if (safeCurrent > 1.05) {
    return { scale: CONTACT_PHOTO_MIN_SCALE, translateX: 0, translateY: 0 };
  }

  const nextScale = CONTACT_PHOTO_DOUBLE_TAP_SCALE;
  const half = input.viewportSize / 2;
  const offsetFromCenterX = (Number.isFinite(input.tapX) ? input.tapX : half) - half;
  const offsetFromCenterY = (Number.isFinite(input.tapY) ? input.tapY : half) - half;

  const clamped = clampCropTranslation({
    translateX: -offsetFromCenterX * (nextScale - 1),
    translateY: -offsetFromCenterY * (nextScale - 1),
    scale: nextScale,
    imageWidth: input.imageWidth,
    imageHeight: input.imageHeight,
    viewportSize: input.viewportSize,
  });

  return {
    scale: nextScale,
    translateX: clamped.translateX,
    translateY: clamped.translateY,
  };
}

/**
 * Projects the user's zoomed and panned square viewport back into exact integer
 * source-image crop pixel coordinates and a `<= 512×512` (never upscaled) target
 * resize dimension ready for `expo-image-manipulator`.
 */
export function computeInteractivePhotoCropRect(
  input: InteractivePhotoCropInput,
): InteractivePhotoCropRect {
  const safeW = Math.max(1, Math.floor(Number.isFinite(input.imageWidth) ? input.imageWidth : 1));
  const safeH = Math.max(1, Math.floor(Number.isFinite(input.imageHeight) ? input.imageHeight : 1));
  const safeViewport =
    Number.isFinite(input.viewportSize) && input.viewportSize > 0 ? input.viewportSize : 1;
  const maxOutput = Math.max(
    1,
    Math.floor(
      input.maxOutputSize !== undefined && Number.isFinite(input.maxOutputSize)
        ? input.maxOutputSize
        : CONTACT_PHOTO_MAX_OUTPUT_SIZE,
    ),
  );

  const safeScale = clampCropScale(input.scale);
  const clampedPan = clampCropTranslation({
    translateX: input.translateX,
    translateY: input.translateY,
    scale: safeScale,
    imageWidth: safeW,
    imageHeight: safeH,
    viewportSize: safeViewport,
  });

  const baseScale = safeViewport / Math.min(safeW, safeH);
  const effectiveScale = baseScale * safeScale;
  const displayedW = safeW * effectiveScale;
  const displayedH = safeH * effectiveScale;

  const rawOriginX = ((displayedW - safeViewport) / 2 - clampedPan.translateX) / effectiveScale;
  const rawOriginY = ((displayedH - safeViewport) / 2 - clampedPan.translateY) / effectiveScale;
  const rawSide = safeViewport / effectiveScale;

  const side = Math.max(1, Math.min(safeW, safeH, Math.round(rawSide)));
  const originX = Math.max(0, Math.min(safeW - side, Math.round(rawOriginX)));
  const originY = Math.max(0, Math.min(safeH - side, Math.round(rawOriginY)));
  const targetSize = Math.min(side, maxOutput);

  return {
    originX,
    originY,
    width: side,
    height: side,
    targetSize,
  };
}
