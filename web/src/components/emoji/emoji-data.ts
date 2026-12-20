/*
 * Web adapter over @outpost/notes-editor-core/emoji (CodeMirror-free).
 *
 * Supplies browser localStorage defaults for skin tone and recent emojis while
 * delegating all dataset loading, shortcode matching, and search ranking to
 * the shared @outpost/notes-editor-core/emoji entry point.
 */
import {
  loadRecentEmojis as coreLoadRecentEmojis,
  loadSkinTone as coreLoadSkinTone,
  recordRecentEmoji as coreRecordRecentEmoji,
  saveSkinTone as coreSaveSkinTone,
  type EmojiStorage,
  type SkinTone,
} from '@outpost/notes-editor-core/emoji';

export {
  applyShortcodeReplacement,
  applySkinTone,
  buildEmojiDataset,
  DEFAULT_SHORTCODE_LIMIT,
  EMOJI_CATEGORIES,
  EMOJI_RECENTS_STORAGE_KEY,
  EMOJI_SKIN_TONE_STORAGE_KEY,
  emojiShortcodeOptionId,
  findShortcodeTrigger,
  getLoadedEmojiDataset,
  loadEmojiDataset,
  MAX_RECENT_EMOJIS,
  searchEmojis,
  searchEmojiShortcodes,
  SKIN_TONES,
  type EmojiCategoryMeta,
  type EmojiDataset,
  type EmojiEntry,
  type EmojiShortcodeMatch,
  type EmojiStorage,
  type NonDefaultSkinTone,
  type RawCompactEmoji,
  type RawCompactSkin,
  type RawShortcodesMap,
  type SearchEmojiOptions,
  type ShortcodeTriggerMatch,
  type SkinTone,
  type SkinToneOption,
} from '@outpost/notes-editor-core/emoji';

export function browserEmojiStorage(): EmojiStorage | null {
  try {
    return typeof globalThis.localStorage !== 'undefined' ? globalThis.localStorage : null;
  } catch {
    return null;
  }
}

export function loadSkinTone(storage: EmojiStorage | null = browserEmojiStorage()): SkinTone {
  return coreLoadSkinTone(storage);
}

export function saveSkinTone(tone: SkinTone, storage: EmojiStorage | null = browserEmojiStorage()): void {
  coreSaveSkinTone(tone, storage);
}

export function loadRecentEmojis(storage: EmojiStorage | null = browserEmojiStorage()): string[] {
  return coreLoadRecentEmojis(storage);
}

export function recordRecentEmoji(
  hexcode: string,
  storage: EmojiStorage | null = browserEmojiStorage(),
): string[] {
  return coreRecordRecentEmoji(hexcode, storage);
}
