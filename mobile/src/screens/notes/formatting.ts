/**
 * Pure Markdown formatting helpers for the Wave 0 prototype Notes editor.
 * Supports inline wrapping/toggling, line-prefix toggling across single or
 * multi-line selections, link insertion, and keyboard-bar offset calculation.
 */

export type MarkdownFormatAction =
  | 'bold'
  | 'italic'
  | 'strikethrough'
  | 'heading'
  | 'bulletList'
  | 'numberedList'
  | 'checklist'
  | 'code'
  | 'codeBlock'
  | 'quote'
  | 'link'
  | 'divider';

export interface TextSelection {
  readonly start: number;
  readonly end: number;
}

export interface MarkdownFormatResult {
  readonly text: string;
  readonly selection: TextSelection;
}

function clampSelection(text: string, selection: TextSelection): TextSelection {
  const max = text.length;
  const rawStart = Math.max(0, Math.min(selection.start, max));
  const rawEnd = Math.max(0, Math.min(selection.end, max));
  return rawStart <= rawEnd
    ? { start: rawStart, end: rawEnd }
    : { start: rawEnd, end: rawStart };
}

function applyInlineWrap(
  text: string,
  selection: TextSelection,
  marker: string,
  placeholder: string,
): MarkdownFormatResult {
  const { start, end } = clampSelection(text, selection);
  const selected = text.slice(start, end);
  const markerLen = marker.length;

  // Toggle off if the surrounding text already carries the marker.
  if (
    start >= markerLen &&
    end + markerLen <= text.length &&
    text.slice(start - markerLen, start) === marker &&
    text.slice(end, end + markerLen) === marker
  ) {
    const nextText =
      text.slice(0, start - markerLen) + selected + text.slice(end + markerLen);
    return {
      text: nextText,
      selection: {
        start: start - markerLen,
        end: end - markerLen,
      },
    };
  }

  // Toggle off if the selection itself starts and ends with the marker.
  if (
    selected.length >= markerLen * 2 &&
    selected.startsWith(marker) &&
    selected.endsWith(marker)
  ) {
    const unwrapped = selected.slice(markerLen, selected.length - markerLen);
    const nextText = text.slice(0, start) + unwrapped + text.slice(end);
    return {
      text: nextText,
      selection: {
        start,
        end: start + unwrapped.length,
      },
    };
  }

  // Collapsed cursor: insert marker + placeholder + marker and select placeholder.
  if (start === end) {
    const inserted = `${marker}${placeholder}${marker}`;
    const nextText = text.slice(0, start) + inserted + text.slice(end);
    return {
      text: nextText,
      selection: {
        start: start + markerLen,
        end: start + markerLen + placeholder.length,
      },
    };
  }

  // Wrap selected text and keep inner text selected.
  const wrapped = `${marker}${selected}${marker}`;
  const nextText = text.slice(0, start) + wrapped + text.slice(end);
  return {
    text: nextText,
    selection: {
      start: start + markerLen,
      end: end + markerLen,
    },
  };
}

function applyLinkFormat(
  text: string,
  selection: TextSelection,
): MarkdownFormatResult {
  const { start, end } = clampSelection(text, selection);
  const selected = text.slice(start, end);

  if (selected.length === 0) {
    const placeholder = 'label';
    const urlPlaceholder = 'https://';
    const inserted = `[${placeholder}](${urlPlaceholder})`;
    return {
      text: text.slice(0, start) + inserted + text.slice(end),
      selection: {
        start: start + 1,
        end: start + 1 + placeholder.length,
      },
    };
  }

  // If the selected text already looks like a URL, place it in the href slot.
  if (/^https?:\/\/\S+$/i.test(selected.trim())) {
    const labelPlaceholder = 'link';
    const inserted = `[${labelPlaceholder}](${selected.trim()})`;
    return {
      text: text.slice(0, start) + inserted + text.slice(end),
      selection: {
        start: start + 1,
        end: start + 1 + labelPlaceholder.length,
      },
    };
  }

  const urlPlaceholder = 'https://';
  const inserted = `[${selected}](${urlPlaceholder})`;
  const urlStart = start + 1 + selected.length + 2;
  return {
    text: text.slice(0, start) + inserted + text.slice(end),
    selection: {
      start: urlStart,
      end: urlStart + urlPlaceholder.length,
    },
  };
}

type LinePrefixKind = 'heading' | 'bulletList' | 'numberedList' | 'checklist' | 'quote';

function lineHasPrefix(line: string, kind: LinePrefixKind): boolean {
  switch (kind) {
    case 'heading':
      return /^##\s/.test(line);
    case 'bulletList':
      return /^-\s(?!\[[ xX]\]\s)/.test(line);
    case 'numberedList':
      return /^\d+\.\s/.test(line);
    case 'checklist':
      return /^-\s\[[ xX]\]\s/.test(line);
    case 'quote':
      return /^>\s/.test(line);
  }
}

function removeLinePrefix(line: string, kind: LinePrefixKind): string {
  switch (kind) {
    case 'heading':
      return line.replace(/^##\s/, '');
    case 'bulletList':
      return line.replace(/^-\s/, '');
    case 'numberedList':
      return line.replace(/^\d+\.\s/, '');
    case 'checklist':
      return line.replace(/^-\s\[[ xX]\]\s/, '');
    case 'quote':
      return line.replace(/^>\s/, '');
  }
}

function addLinePrefix(line: string, kind: LinePrefixKind, index: number): string {
  switch (kind) {
    case 'heading': {
      // Replace any existing heading level (e.g. `# ` or `### `) with `## `.
      const stripped = line.replace(/^#{1,6}\s+/, '');
      return `## ${stripped}`;
    }
    case 'bulletList': {
      // Convert checklist or numbered item to plain bullet cleanly.
      const stripped = line.replace(/^(?:-\s\[[ xX]\]\s|\d+\.\s)/, '');
      return `- ${stripped}`;
    }
    case 'numberedList': {
      const stripped = line.replace(/^(?:-\s\[[ xX]\]\s|-\s|\d+\.\s)/, '');
      return `${index + 1}. ${stripped}`;
    }
    case 'checklist': {
      // Upgrade plain bullet or numbered item to checklist item cleanly.
      const stripped = line.replace(/^(?:-\s|\d+\.\s)/, '');
      return `- [ ] ${stripped}`;
    }
    case 'quote':
      return `> ${line}`;
  }
}

function applyLinePrefix(
  text: string,
  selection: TextSelection,
  kind: LinePrefixKind,
): MarkdownFormatResult {
  const { start, end } = clampSelection(text, selection);

  // Expand selection bounds to cover every touched line cleanly.
  const blockStart = start === 0 ? 0 : text.lastIndexOf('\n', start - 1) + 1;
  const endSearchFrom = end > start && text[end - 1] === '\n' ? end - 1 : end;
  const nextNewline = text.indexOf('\n', endSearchFrom);
  const blockEnd = nextNewline === -1 ? text.length : nextNewline;

  const block = text.slice(blockStart, blockEnd);
  const lines = block.split('\n');
  const allHavePrefix = lines.every((line) => lineHasPrefix(line, kind));

  let firstLineDelta = 0;
  let totalDelta = 0;
  const updatedLines = lines.map((line, index) => {
    const nextLine = allHavePrefix
      ? removeLinePrefix(line, kind)
      : addLinePrefix(line, kind, index);
    const delta = nextLine.length - line.length;
    if (index === 0) {
      firstLineDelta = delta;
    }
    totalDelta += delta;
    return nextLine;
  });

  const nextBlock = updatedLines.join('\n');
  const nextText = text.slice(0, blockStart) + nextBlock + text.slice(blockEnd);

  if (start === end) {
    const nextCursor = Math.max(blockStart, start + firstLineDelta);
    return {
      text: nextText,
      selection: { start: nextCursor, end: nextCursor },
    };
  }

  return {
    text: nextText,
    selection: {
      start: Math.max(blockStart, start + firstLineDelta),
      end: Math.max(blockStart, end + totalDelta),
    },
  };
}

function applyCodeBlock(
  text: string,
  selection: TextSelection,
): MarkdownFormatResult {
  const { start, end } = clampSelection(text, selection);
  const selected = text.slice(start, end);
  const body = selected.length > 0 ? selected : 'code';
  const prefix = start > 0 && text[start - 1] !== '\n' ? '\n```\n' : '```\n';
  const suffix = '\n```';
  const nextText = text.slice(0, start) + prefix + body + suffix + text.slice(end);
  const contentStart = start + prefix.length;
  return {
    text: nextText,
    selection: { start: contentStart, end: contentStart + body.length },
  };
}

function applyDivider(
  text: string,
  selection: TextSelection,
): MarkdownFormatResult {
  const { start, end } = clampSelection(text, selection);
  const leading = start > 0 && text[start - 1] !== '\n' ? '\n\n' : '';
  const inserted = `${leading}---\n`;
  const nextText = text.slice(0, start) + inserted + text.slice(end);
  const cursor = start + inserted.length;
  return {
    text: nextText,
    selection: { start: cursor, end: cursor },
  };
}

/**
 * Applies a Markdown formatting action to `text` at the given `selection`,
 * returning the updated Markdown text and the next cursor/selection range.
 */
export function applyMarkdownFormat(
  text: string,
  selection: TextSelection,
  action: MarkdownFormatAction,
): MarkdownFormatResult {
  switch (action) {
    case 'bold':
      return applyInlineWrap(text, selection, '**', 'bold');
    case 'italic':
      return applyInlineWrap(text, selection, '_', 'italic');
    case 'strikethrough':
      return applyInlineWrap(text, selection, '~~', 'strikethrough');
    case 'code':
      return applyInlineWrap(text, selection, '`', 'code');
    case 'codeBlock':
      return applyCodeBlock(text, selection);
    case 'divider':
      return applyDivider(text, selection);
    case 'link':
      return applyLinkFormat(text, selection);
    case 'heading':
    case 'bulletList':
    case 'numberedList':
    case 'checklist':
    case 'quote':
      return applyLinePrefix(text, selection, action);
  }
}

/**
 * Derives a compact plain-text preview snippet from Markdown note content.
 */
export function deriveNotePreview(content: string): string {
  const lines = content
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('# '));

  const cleaned = lines
    .join(' ')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[*_`>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (cleaned.length === 0) {
    return 'Empty note — tap to start writing.';
  }
  return cleaned.length > 160 ? `${cleaned.slice(0, 157)}...` : cleaned;
}

export interface FormattingBarOffsetInput {
  readonly navigationMode: 'bottom-tabs' | 'sideways-strip' | 'rail';
  readonly bottomSafeAreaInset: number;
  readonly workSurfaceMargin: number;
}

/**
 * Bottom tab bar base height (1px top border + 2pt top padding + 44pt tab minHeight).
 * Matches `BottomTabBar.tsx` so `KeyboardStickyView` sits flush above the software
 * keyboard with zero gap and zero overlap when `BottomTabBar` is underneath the keyboard.
 */
const BOTTOM_TAB_BAR_FIXED_HEIGHT = 47;
const BOTTOM_TAB_BAR_MIN_BOTTOM_PADDING = 4;

/**
 * Computes the `opened` vertical offset for `KeyboardStickyView` so the
 * formatting bar rests flush on top of the software keyboard across:
 * - Upright phone (`bottom-tabs`): compensates for the bottom tab bar height
 * - Sideways phone (`sideways-strip`): sits flush at screen bottom (offset 0)
 * - Tablet (`rail`): compensates for any inset WorkSurface bottom margin
 */
export function computeFormattingBarOpenedOffset(
  input: FormattingBarOffsetInput,
): number {
  if (input.navigationMode === 'bottom-tabs') {
    const bottomPadding =
      input.bottomSafeAreaInset > 0
        ? Math.max(input.bottomSafeAreaInset - 14, 12)
        : BOTTOM_TAB_BAR_MIN_BOTTOM_PADDING;
    const tabBarHeight = BOTTOM_TAB_BAR_FIXED_HEIGHT + bottomPadding;
    return tabBarHeight + input.workSurfaceMargin;
  }

  return input.workSurfaceMargin;
}
