import { Facet } from '@codemirror/state';

export interface EditorPosition {
  anchor: number;
  head: number;
  scrollTop: number;
  scrollLeft: number;
  /** Document offset of the top visible line block when saved (for height-independent restore). */
  topPos?: number;
  /** Pixel offset into the top visible line block when saved. */
  topOffset?: number;
}

export type EditorPositionSurface = 'notes' | 'drive' | 'scratchpad' | 'workbench';

export const MAX_EDITOR_POSITIONS = 100;

/**
 * Pure host-adapter interface for persisting per-item caret and scroll
 * positions without coupling `@outpost/notes-editor-core` to `localStorage`.
 */
export interface PositionStoreAdapter {
  read: (userID: string, itemKey: string) => EditorPosition | undefined;
  save: (userID: string, itemKey: string, position: EditorPosition) => void;
}

export const positionStoreAdapter = Facet.define<PositionStoreAdapter, PositionStoreAdapter | undefined>({
  combine: (values) => values[0],
});

/**
 * Returns the per-item key inside the user's editor position map.
 * Full-pane Scratchpad and Workbench Scratchpad use distinct keys so scrolling
 * one never jumps the other.
 */
export function editorPositionKey(surface: 'notes' | 'drive', itemID: string): string;
export function editorPositionKey(surface: 'scratchpad' | 'workbench'): string;
export function editorPositionKey(surface: EditorPositionSurface, itemID?: string): string;
export function editorPositionKey(surface: EditorPositionSurface, itemID?: string): string {
  if (surface === 'scratchpad') return 'scratchpad:pane';
  if (surface === 'workbench') return 'scratchpad:workbench';
  return `note:${itemID ?? ''}`;
}

export function normalizePositionScroll(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.max(0, value);
}

export function clampSelectionOffset(offset: number, docLength: number, minOffset = 0): number {
  const max = Math.max(0, Math.floor(docLength));
  const min = Math.max(0, Math.min(max, Math.floor(minOffset)));
  if (!Number.isFinite(offset)) return min;
  return Math.max(min, Math.min(max, Math.floor(offset)));
}

export function clampEditorSelection(
  selection: { anchor: number; head: number },
  docLength: number,
  minOffset = 0,
): { anchor: number; head: number } {
  return {
    anchor: clampSelectionOffset(selection.anchor, docLength, minOffset),
    head: clampSelectionOffset(selection.head, docLength, minOffset),
  };
}

export interface ResolveInitialPositionOptions {
  docLength: number;
  lineCount: number;
  lineFrom: (lineNumber: number) => number;
  /** First allowed offset after concealed frontmatter (or 0 when none is concealed). */
  minOffset: number;
  /** Default initial caret offset (e.g. skipping frontmatter and leading `# Title`). */
  defaultAnchor: number;
  autoFocusTitle?: boolean;
  jumpLine?: number;
  remembered?: EditorPosition;
}

export type ResolvedInitialPosition =
  | { kind: 'title' }
  | { kind: 'jump'; anchor: number; head: number }
  | {
      kind: 'remembered';
      anchor: number;
      head: number;
      scrollTop: number;
      scrollLeft: number;
      topPos?: number;
      topOffset?: number;
    }
  | { kind: 'default'; anchor: number; head: number };

/**
 * Enforces strict opening precedence for an editor:
 * 1. autoFocusTitle (newly created note or explicit rename)
 * 2. explicit line/heading jump (wikilink `?line=N`)
 * 3. remembered selection & scroll position (clamped to doc & skipping concealed frontmatter)
 * 4. default initial caret (skipping frontmatter and leading `# Title`)
 */
export function resolveInitialEditorPosition({
  docLength,
  lineCount,
  lineFrom,
  minOffset,
  defaultAnchor,
  autoFocusTitle = false,
  jumpLine,
  remembered,
}: ResolveInitialPositionOptions): ResolvedInitialPosition {
  if (autoFocusTitle) {
    return { kind: 'title' };
  }
  if (typeof jumpLine === 'number' && Number.isInteger(jumpLine) && jumpLine >= 1 && jumpLine <= lineCount) {
    const pos = clampSelectionOffset(lineFrom(jumpLine), docLength, 0);
    return { kind: 'jump', anchor: pos, head: pos };
  }
  if (remembered) {
    const clamped = clampEditorSelection(remembered, docLength, minOffset);
    const resolved: Extract<ResolvedInitialPosition, { kind: 'remembered' }> = {
      kind: 'remembered',
      anchor: clamped.anchor,
      head: clamped.head,
      scrollTop: normalizePositionScroll(remembered.scrollTop) ?? 0,
      scrollLeft: normalizePositionScroll(remembered.scrollLeft) ?? 0,
    };
    if (remembered.topPos !== undefined && Number.isFinite(remembered.topPos)) {
      resolved.topPos = clampSelectionOffset(remembered.topPos, docLength, minOffset);
      resolved.topOffset = normalizePositionScroll(remembered.topOffset) ?? 0;
    }
    return resolved;
  }
  const anchor = clampSelectionOffset(defaultAnchor, docLength, minOffset);
  return { kind: 'default', anchor, head: anchor };
}
