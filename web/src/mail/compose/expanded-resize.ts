export type VerticalResizeEdge = 'top' | 'bottom';

export interface ExpandedHeightBounds {
  min: number;
  max: number;
}

export const EXPANDED_DEFAULT_HEIGHT_REM = 48;
export const EXPANDED_MIN_HEIGHT_REM = 22;
export const EXPANDED_VIEWPORT_MARGIN_REM = 4;
export const EXPANDED_KEY_STEP_PX = 32;
export const EXPANDED_KEY_BIG_STEP_PX = 96;

export function expandedHeightBounds(viewportHeight: number, remPx = 16): ExpandedHeightBounds {
  const safeRem = Number.isFinite(remPx) && remPx > 0 ? remPx : 16;
  const max = Math.max(0, Math.round(viewportHeight - EXPANDED_VIEWPORT_MARGIN_REM * safeRem));
  const min = Math.min(Math.round(EXPANDED_MIN_HEIGHT_REM * safeRem), max);
  return { min, max };
}

export function defaultExpandedHeight(viewportHeight: number, remPx = 16): number {
  const safeRem = Number.isFinite(remPx) && remPx > 0 ? remPx : 16;
  const { min, max } = expandedHeightBounds(viewportHeight, safeRem);
  return Math.min(Math.max(Math.round(EXPANDED_DEFAULT_HEIGHT_REM * safeRem), min), max);
}

export function symmetricExpandedHeight(
  edge: VerticalResizeEdge,
  startHeight: number,
  deltaY: number,
): number {
  return edge === 'top' ? startHeight - 2 * deltaY : startHeight + 2 * deltaY;
}

export function clampExpandedHeight(value: number, viewportHeight: number, remPx = 16): number {
  const { min, max } = expandedHeightBounds(viewportHeight, remPx);
  return Math.min(Math.max(Math.round(value), min), max);
}

export type ExpandedResizeKeyResult =
  | { handled: false }
  | { handled: true; next: number | null };

export function expandedResizeKeyAction(
  key: string,
  options: {
    edge: VerticalResizeEdge;
    current: number;
    bounds: ExpandedHeightBounds;
    shiftKey?: boolean;
  },
): ExpandedResizeKeyResult {
  const { edge, current, bounds, shiftKey = false } = options;
  const step = shiftKey ? EXPANDED_KEY_BIG_STEP_PX : EXPANDED_KEY_STEP_PX;
  const growKey = edge === 'top' ? 'ArrowUp' : 'ArrowDown';
  const shrinkKey = edge === 'top' ? 'ArrowDown' : 'ArrowUp';
  const clamp = (value: number) => Math.min(Math.max(Math.round(value), bounds.min), bounds.max);

  switch (key) {
    case growKey:
      return { handled: true, next: clamp(current + step) };
    case shrinkKey:
      return { handled: true, next: clamp(current - step) };
    case 'Home':
      return { handled: true, next: bounds.min };
    case 'End':
      return { handled: true, next: bounds.max };
    case 'Enter':
      return { handled: true, next: null };
    default:
      return { handled: false };
  }
}
