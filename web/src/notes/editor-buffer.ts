import type { EditorState } from '@codemirror/state';
import {
  createMarkdownEditorState as coreCreateMarkdownEditorState,
  emojiStorageAdapter,
  type EditorBufferConfig,
} from '@outpost/notes-editor-core';
import { browserEmojiStorage } from '../components/emoji/emoji-data';

export {
  blurEditorToPane,
  concealedFrontmatterMinPos,
  createEditorEscapeExtension,
  createProfileExtensions,
  createRawExtension,
  createStandaloneMarkdownState,
  createStandaloneModeExtension,
  createStyledExtension,
  defaultEditorAnchor,
  detectLineSeparator,
  EDITOR_ESCAPE_TARGET_SELECTOR,
  editorDefaultKeymap,
  externalSync,
  outpostHighlightStyle,
  outpostSyntaxTheme,
  propertyEdit,
  serializeEditorDoc,
  shouldBlurEditorOnEscape,
  standaloneEditorSurface,
  syncEditorDoc,
  type EditorBufferConfig,
  type EditorEscapeBehavior,
  type EditorMode,
  type StandaloneEditorSurface,
  type StandaloneMarkdownStateConfig,
  type SyncEditorDocOptions,
} from '@outpost/notes-editor-core';

export function createMarkdownEditorState(config: EditorBufferConfig): EditorState {
  const storageExt = emojiStorageAdapter.of(browserEmojiStorage());
  return coreCreateMarkdownEditorState({
    ...config,
    resourceExtensions: config.resourceExtensions
      ? [storageExt, config.resourceExtensions]
      : storageExt,
  });
}
