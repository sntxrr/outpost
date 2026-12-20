import { Facet } from '@codemirror/state';
import type { PositionStoreAdapter } from './position-math';

export {
  clampEditorSelection,
  clampSelectionOffset,
  editorPositionKey,
  MAX_EDITOR_POSITIONS,
  normalizePositionScroll,
  resolveInitialEditorPosition,
  type EditorPosition,
  type EditorPositionSurface,
  type PositionStoreAdapter,
  type ResolvedInitialPosition,
  type ResolveInitialPositionOptions,
} from './position-math';

export const positionStoreAdapter = Facet.define<PositionStoreAdapter, PositionStoreAdapter | undefined>({
  combine: (values) => values[0],
});
