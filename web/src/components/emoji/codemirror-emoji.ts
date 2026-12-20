/*
 * Web adapter over @outpost/notes-editor-core/codemirror-emoji.
 *
 * Kept separate from web/src/components/emoji/index.ts so /mail never pulls
 * @codemirror/* into its bundle.
 */
import type { Extension } from '@codemirror/state';
import {
  createEmojiShortcodeExtension as coreCreateEmojiShortcodeExtension,
  type EmojiShortcodeExtensionBundle,
  type EmojiShortcodeExtensionOptions,
} from '@outpost/notes-editor-core/codemirror-emoji';
import { browserEmojiStorage } from './emoji-data';

export {
  emojiStorageAdapter,
  insertEmojiInCodeMirror,
  type EmojiShortcodeExtensionBundle,
  type EmojiShortcodeExtensionOptions,
} from '@outpost/notes-editor-core/codemirror-emoji';

export function createEmojiShortcodeExtension(
  options: EmojiShortcodeExtensionOptions = {},
): EmojiShortcodeExtensionBundle {
  return coreCreateEmojiShortcodeExtension({
    ...options,
    storage: options.storage !== undefined ? options.storage : browserEmojiStorage(),
  });
}

export function emojiShortcodeExtension(options: EmojiShortcodeExtensionOptions = {}): Extension {
  return createEmojiShortcodeExtension(options).extension;
}
