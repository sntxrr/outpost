import type { EditorPosition } from '@outpost/notes-editor-core';

/** Native store for remembered caret and scroll per document (`note:<id>`, `scratchpad:pane`, …). */
export interface MarkdownPositionStore {
  read(key: string): EditorPosition | undefined;
  save(key: string, position: EditorPosition): void;
}

export const MAX_REMEMBERED_POSITIONS = 200;

/** In-memory store that keeps the most recently used positions for the app session. */
export function createMemoryPositionStore(limit = MAX_REMEMBERED_POSITIONS): MarkdownPositionStore {
  const positions = new Map<string, EditorPosition>();
  return {
    read: (key) => positions.get(key),
    save: (key, position) => {
      positions.delete(key);
      positions.set(key, position);
      while (positions.size > limit) {
        const oldest = positions.keys().next().value;
        if (oldest === undefined) break;
        positions.delete(oldest);
      }
    },
  };
}

/** Shared by every Markdown editor sheet unless a screen passes its own store. */
export const sharedMarkdownPositionStore = createMemoryPositionStore();

export function parseEditorPosition(json: string): EditorPosition | undefined {
  try {
    const value = JSON.parse(json) as Partial<EditorPosition> | null;
    if (
      !value ||
      typeof value.anchor !== 'number' ||
      typeof value.head !== 'number' ||
      typeof value.scrollTop !== 'number' ||
      typeof value.scrollLeft !== 'number'
    ) {
      return undefined;
    }
    return {
      anchor: value.anchor,
      head: value.head,
      scrollTop: value.scrollTop,
      scrollLeft: value.scrollLeft,
      ...(typeof value.topPos === 'number' ? { topPos: value.topPos } : {}),
      ...(typeof value.topOffset === 'number' ? { topOffset: value.topOffset } : {}),
    };
  } catch {
    return undefined;
  }
}
