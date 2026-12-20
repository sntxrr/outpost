import type { EditorView } from '@codemirror/view';
import {
  createEditorPositionController as coreCreateEditorPositionController,
  type EditorPositionController,
  type EditorPositionControllerOptions,
} from '@outpost/notes-editor-core';
import { webPositionStoreAdapter } from './resume';

export {
  isPageScrollEditor,
  readEditorScroll,
  SAVE_POSITION_DEBOUNCE_MS,
  writeEditorScroll,
  type EditorPositionController,
  type EditorPositionControllerOptions,
  type ScrollAnchor,
  type ScrollOffsets,
} from '@outpost/notes-editor-core';

export function createEditorPositionController(
  view: EditorView,
  options: EditorPositionControllerOptions,
): EditorPositionController {
  return coreCreateEditorPositionController(view, {
    ...options,
    positionStore: options.positionStore ?? webPositionStoreAdapter,
  });
}
