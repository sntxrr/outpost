import {
  buildEmojiDataset,
  getLoadedEmojiDataset,
  type EmojiDataset,
  type RawCompactEmoji,
  type RawShortcodesMap,
} from '@outpost/notes-editor-core/emoji';
import compactEmojiJson from 'emojibase-data/en/compact.json';
import emojibaseShortcodesJson from 'emojibase-data/en/shortcodes/emojibase.json';

let mobileCachedDataset: EmojiDataset | null = null;

/**
 * Loads the MIT-licensed emojibase-data English compact + emojibase shortcodes
 * dataset synchronously from the local mobile bundle (zero network / `fetch()`
 * calls, fully compatible with `connect-src 'none'` CSP and Jest/Hermes).
 */
export function getMobileEmojiDataset(): EmojiDataset {
  const shared = getLoadedEmojiDataset();
  if (shared) return shared;
  if (!mobileCachedDataset) {
    mobileCachedDataset = buildEmojiDataset(
      compactEmojiJson as readonly RawCompactEmoji[],
      emojibaseShortcodesJson as RawShortcodesMap,
    );
  }
  return mobileCachedDataset;
}
