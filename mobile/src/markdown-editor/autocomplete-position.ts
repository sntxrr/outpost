export const MIN_AUTOCOMPLETE_ROW_HEIGHT = 44;
export const DEFAULT_AUTOCOMPLETE_GAP = 6;
export const DEFAULT_AUTOCOMPLETE_PADDING = 8;
export const DEFAULT_AUTOCOMPLETE_MAX_ROWS = 5;
export const AUTOCOMPLETE_CHROME_PADDING = 8;

export interface AutocompletePlacementInput {
  readonly viewportHeight: number;
  readonly keyboardInset: number;
  readonly cursorTop: number;
  readonly cursorBottom: number;
  readonly itemCount: number;
  readonly rowHeight?: number;
  readonly gap?: number;
  readonly padding?: number;
  readonly maxVisibleRows?: number;
}

export interface AutocompletePlacement {
  readonly placement: 'above' | 'below';
  readonly top: number;
  readonly maxHeight: number;
  readonly rowHeight: number;
}

/**
 * Computes keyboard-safe vertical placement for mobile Markdown autocomplete
 * popups (`[[Note]]`, `[[T-`, `#tag`, `:emoji:`) so every option row stays
 * at least 44pt tall and the menu flips cleanly above the cursor whenever the
 * software keyboard + formatting bar would obscure it below the cursor.
 */
export function computeAutocompletePlacement(
  input: AutocompletePlacementInput,
): AutocompletePlacement {
  const rowHeight = Math.max(
    MIN_AUTOCOMPLETE_ROW_HEIGHT,
    Math.ceil(input.rowHeight ?? MIN_AUTOCOMPLETE_ROW_HEIGHT),
  );
  const gap = Math.max(0, input.gap ?? DEFAULT_AUTOCOMPLETE_GAP);
  const padding = Math.max(0, input.padding ?? DEFAULT_AUTOCOMPLETE_PADDING);
  const maxVisibleRows = Math.max(1, input.maxVisibleRows ?? DEFAULT_AUTOCOMPLETE_MAX_ROWS);
  const visibleRows = Math.max(1, Math.min(Math.max(1, input.itemCount), maxVisibleRows));
  const desiredHeight = visibleRows * rowHeight + AUTOCOMPLETE_CHROME_PADDING;

  const safeViewport = Math.max(0, input.viewportHeight);
  const safeKeyboardInset = Math.max(0, input.keyboardInset);
  const usableBottom = Math.max(padding, safeViewport - safeKeyboardInset);
  const effectiveCursorTop = Math.min(input.cursorTop, usableBottom);

  const spaceBelow = Math.max(0, usableBottom - input.cursorBottom - gap - padding);
  const spaceAbove = Math.max(0, effectiveCursorTop - gap - padding);

  const shouldFlipAbove =
    spaceBelow < desiredHeight &&
    spaceAbove > spaceBelow &&
    (spaceBelow < rowHeight + AUTOCOMPLETE_CHROME_PADDING || spaceAbove >= desiredHeight || spaceAbove > spaceBelow);

  const placement: 'above' | 'below' = shouldFlipAbove ? 'above' : 'below';

  if (placement === 'above') {
    const maxHeight = Math.max(0, Math.min(desiredHeight, spaceAbove));
    const maxAllowedTop = Math.max(padding, usableBottom - padding - maxHeight);
    const top = Math.max(padding, Math.min(effectiveCursorTop - gap - maxHeight, maxAllowedTop));
    return {
      placement,
      top,
      maxHeight,
      rowHeight,
    };
  }

  const maxHeight = Math.max(0, Math.min(desiredHeight, spaceBelow));
  const top = Math.min(
    Math.max(padding, input.cursorBottom + gap),
    Math.max(padding, usableBottom - padding - maxHeight),
  );
  return {
    placement,
    top,
    maxHeight,
    rowHeight,
  };
}
