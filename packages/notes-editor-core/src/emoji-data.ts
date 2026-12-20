/*
 * Lazy-loaded emoji dataset, shortcode search/ranking, trigger boundary
 * detection, skin-tone application, and storage-adapter persistence for
 * Outpost's shared emoji picker and :shortcode: autocomplete.
 *
 * Kept strictly free of @codemirror/* and React imports so editor-agnostic
 * callers (such as web /mail and mobile native pickers) never pull CodeMirror
 * into their bundles. All emojibase-data JSON files are loaded strictly via
 * dynamic import(). Only MIT-licensed emojibase-data English compact +
 * emojibase shortcodes are loaded (never Unicode-licensed CLDR files).
 */

export type SkinTone = 0 | 1 | 2 | 3 | 4 | 5;
export type NonDefaultSkinTone = Exclude<SkinTone, 0>;

export interface EmojiStorage {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
}

export interface EmojiCategoryMeta {
  readonly id: number;
  readonly key: string;
  readonly label: string;
}

export const EMOJI_CATEGORIES: readonly EmojiCategoryMeta[] = [
  { id: 0, key: 'smileys-emotion', label: 'Smileys & Emotion' },
  { id: 1, key: 'people-body', label: 'People & Body' },
  { id: 3, key: 'animals-nature', label: 'Animals & Nature' },
  { id: 4, key: 'food-drink', label: 'Food & Drink' },
  { id: 5, key: 'travel-places', label: 'Travel & Places' },
  { id: 6, key: 'activities', label: 'Activities' },
  { id: 7, key: 'objects', label: 'Objects' },
  { id: 8, key: 'symbols', label: 'Symbols' },
  { id: 9, key: 'flags', label: 'Flags' },
] as const;

export interface SkinToneOption {
  readonly tone: SkinTone;
  readonly label: string;
  readonly swatch: string;
  readonly hexcode?: string;
}

export const SKIN_TONES: readonly SkinToneOption[] = [
  { tone: 0, label: 'Default skin tone', swatch: '#ffcc4d' },
  { tone: 1, label: 'Light skin tone', swatch: '#f7d7c4', hexcode: '1F3FB' },
  { tone: 2, label: 'Medium-light skin tone', swatch: '#d8b094', hexcode: '1F3FC' },
  { tone: 3, label: 'Medium skin tone', swatch: '#bb9167', hexcode: '1F3FD' },
  { tone: 4, label: 'Medium-dark skin tone', swatch: '#8e562e', hexcode: '1F3FE' },
  { tone: 5, label: 'Dark skin tone', swatch: '#613d30', hexcode: '1F3FF' },
] as const;

const TONE_HEXCODES: readonly (readonly [NonDefaultSkinTone, string])[] = [
  [1, '1F3FB'],
  [2, '1F3FC'],
  [3, '1F3FD'],
  [4, '1F3FE'],
  [5, '1F3FF'],
];

const ALL_TONE_HEX_SET = new Set(TONE_HEXCODES.map(([, hex]) => hex));

export interface RawCompactSkin {
  readonly hexcode: string;
  readonly unicode: string;
  readonly label?: string;
}

export interface RawCompactEmoji {
  readonly hexcode: string;
  readonly unicode: string;
  readonly label: string;
  readonly group?: number;
  readonly order?: number;
  readonly tags?: readonly string[];
  readonly skins?: readonly RawCompactSkin[];
}

export type RawShortcodesMap = Readonly<Record<string, string | readonly string[]>>;

export interface EmojiEntry {
  readonly hexcode: string;
  readonly unicode: string;
  readonly label: string;
  readonly group: number;
  readonly order: number;
  readonly shortcodes: readonly string[];
  readonly primaryShortcode: string;
  readonly tags: readonly string[];
  readonly skins?: Readonly<Partial<Record<NonDefaultSkinTone, string>>>;
}

export interface EmojiDataset {
  readonly entries: readonly EmojiEntry[];
  readonly byHexcode: ReadonlyMap<string, EmojiEntry>;
  readonly byGroup: ReadonlyMap<number, readonly EmojiEntry[]>;
}

export interface EmojiShortcodeMatch {
  readonly entry: EmojiEntry;
  readonly matchedShortcode: string;
}

export interface ShortcodeTriggerMatch {
  /** Index of the opening `:`. */
  readonly from: number;
  /** End index of the replacement range (includes optional trailing `:`). */
  readonly to: number;
  /** Lowercase shortcode query without colons (length >= 2). */
  readonly query: string;
  /** Whether a trailing `:` was included in `[from, to]`. */
  readonly hasTrailingColon: boolean;
}

export const EMOJI_RECENTS_STORAGE_KEY = 'outpost.emoji.recents.v1';
export const EMOJI_SKIN_TONE_STORAGE_KEY = 'outpost.emoji.skinTone.v1';
export const MAX_RECENT_EMOJIS = 24;
export const DEFAULT_SHORTCODE_LIMIT = 8;

/** Returns the deterministic DOM `id` for an option inside an emoji shortcode menu. */
export function emojiShortcodeOptionId(menuId: string, index: number): string {
  return `${menuId}-option-${index}`;
}

function extractUniformSkins(
  skins: readonly RawCompactSkin[] | undefined,
): Partial<Record<NonDefaultSkinTone, string>> | undefined {
  if (!skins || skins.length === 0) return undefined;
  const result: Partial<Record<NonDefaultSkinTone, string>> = {};
  let found = 0;

  for (const skin of skins) {
    const parts = skin.hexcode.toUpperCase().split('-');
    let matchedToneHex: string | null = null;
    let mixed = false;
    for (const part of parts) {
      if (!ALL_TONE_HEX_SET.has(part)) continue;
      if (matchedToneHex === null) {
        matchedToneHex = part;
      } else if (matchedToneHex !== part) {
        mixed = true;
        break;
      }
    }
    if (mixed || !matchedToneHex) continue;
    const pair = TONE_HEXCODES.find(([, hex]) => hex === matchedToneHex);
    if (!pair) continue;
    const [tone] = pair;
    if (!result[tone]) {
      result[tone] = skin.unicode;
      found++;
    }
  }

  return found > 0 ? result : undefined;
}

function normalizeShortcodes(raw: string | readonly string[] | undefined, fallbackLabel: string): string[] {
  const list = raw === undefined ? [] : typeof raw === 'string' ? [raw] : [...raw];
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const item of list) {
    const code = item.trim().toLowerCase();
    if (code && !seen.has(code)) {
      seen.add(code);
      normalized.push(code);
    }
  }
  if (normalized.length === 0) {
    const derived = fallbackLabel
      .toLowerCase()
      .replace(/[^a-z0-9_+-]+/g, '_')
      .replace(/^_+|_+$/g, '');
    if (derived) normalized.push(derived);
  }
  return normalized;
}

const VALID_GROUPS = new Set(EMOJI_CATEGORIES.map((category) => category.id));

export function buildEmojiDataset(
  compact: readonly RawCompactEmoji[],
  shortcodesMap: RawShortcodesMap,
): EmojiDataset {
  const entries: EmojiEntry[] = [];
  const byHexcode = new Map<string, EmojiEntry>();
  const byGroupMutable = new Map<number, EmojiEntry[]>();

  for (const category of EMOJI_CATEGORIES) {
    byGroupMutable.set(category.id, []);
  }

  for (let i = 0; i < compact.length; i++) {
    const raw = compact[i];
    if (!raw || raw.group === undefined || !VALID_GROUPS.has(raw.group)) continue;

    const rawCodes =
      shortcodesMap[raw.hexcode] ?? shortcodesMap[raw.hexcode.replace(/-FE0F/g, '')];
    const shortcodes = normalizeShortcodes(rawCodes, raw.label);
    const primaryShortcode = shortcodes[0] ?? raw.label.toLowerCase().replace(/\s+/g, '_');
    const tags = (raw.tags ?? []).map((tag) => tag.toLowerCase());
    const skins = extractUniformSkins(raw.skins);

    const entry: EmojiEntry = {
      hexcode: raw.hexcode,
      unicode: raw.unicode,
      label: raw.label,
      group: raw.group,
      order: raw.order ?? i,
      shortcodes,
      primaryShortcode,
      tags,
      ...(skins ? { skins } : {}),
    };

    entries.push(entry);
    byHexcode.set(entry.hexcode, entry);
    byGroupMutable.get(entry.group)?.push(entry);
  }

  entries.sort((a, b) => a.order - b.order);
  const byGroup = new Map<number, readonly EmojiEntry[]>();
  for (const [group, groupEntries] of byGroupMutable) {
    groupEntries.sort((a, b) => a.order - b.order);
    byGroup.set(group, groupEntries);
  }

  return { entries, byHexcode, byGroup };
}

let cachedDataset: EmojiDataset | null = null;
let loadingPromise: Promise<EmojiDataset> | null = null;

/**
 * Lazily loads the MIT-licensed emojibase-data English compact dataset and
 * emojibase shortcodes via dynamic import(). Cached after first resolution.
 */
export function loadEmojiDataset(): Promise<EmojiDataset> {
  if (cachedDataset) return Promise.resolve(cachedDataset);
  if (!loadingPromise) {
    loadingPromise = Promise.all([
      import('emojibase-data/en/compact.json'),
      import('emojibase-data/en/shortcodes/emojibase.json'),
    ])
      .then(([compactMod, shortcodesMod]) => {
        const compact = (compactMod.default ?? compactMod) as readonly RawCompactEmoji[];
        const shortcodes = (shortcodesMod.default ?? shortcodesMod) as RawShortcodesMap;
        cachedDataset = buildEmojiDataset(compact, shortcodes);
        return cachedDataset;
      })
      .catch((error) => {
        loadingPromise = null;
        throw error;
      });
  }
  return loadingPromise;
}

/** Returns the cached dataset synchronously if it has already been loaded. */
export function getLoadedEmojiDataset(): EmojiDataset | null {
  return cachedDataset;
}

/** Applies the selected skin tone (0 = default, 1..5 = light..dark) to an emoji. */
export function applySkinTone(entry: EmojiEntry, tone: SkinTone): string {
  if (tone === 0 || !entry.skins) return entry.unicode;
  return entry.skins[tone] ?? entry.unicode;
}

export function loadSkinTone(storage: EmojiStorage | null = null): SkinTone {
  if (!storage) return 0;
  try {
    const raw = storage.getItem(EMOJI_SKIN_TONE_STORAGE_KEY);
    if (raw === null) return 0;
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 5) {
      return parsed as SkinTone;
    }
  } catch {
    // Ignore storage read errors in restricted environments.
  }
  return 0;
}

export function saveSkinTone(tone: SkinTone, storage: EmojiStorage | null = null): void {
  if (!storage) return;
  try {
    storage.setItem(EMOJI_SKIN_TONE_STORAGE_KEY, String(tone));
  } catch {
    // Ignore storage quota / security errors.
  }
}

export function loadRecentEmojis(storage: EmojiStorage | null = null): string[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(EMOJI_RECENTS_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const result: string[] = [];
    for (const item of parsed) {
      if (typeof item === 'string' && item.length > 0 && !seen.has(item)) {
        seen.add(item);
        result.push(item);
        if (result.length >= MAX_RECENT_EMOJIS) break;
      }
    }
    return result;
  } catch {
    return [];
  }
}

export function recordRecentEmoji(
  hexcode: string,
  storage: EmojiStorage | null = null,
): string[] {
  const existing = loadRecentEmojis(storage);
  const next = [hexcode, ...existing.filter((code) => code !== hexcode)].slice(0, MAX_RECENT_EMOJIS);
  if (storage) {
    try {
      storage.setItem(EMOJI_RECENTS_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Ignore storage quota / security errors.
    }
  }
  return next;
}

const SHORTCODE_TRIGGER_RE = /(?:^|\s):([a-z0-9][a-z0-9_+-]+|[+-]1)(:?)$/;
const SHORTCODE_CHAR_RE = /^[a-z0-9_+-]$/;

/**
 * Detects an active `:shortcode:` trigger at `cursorPos` in `text`.
 *
 * Rules:
 * - Triggers ONLY after start-of-line or whitespace + `:` + 2+ `[a-z0-9_+-]` chars,
 *   requiring the first char to be `[a-z0-9]` (with explicit `+1` / `-1` exceptions)
 *   so emoticons like `:-p` or `:-o` never trigger the menu.
 * - Never triggers on `10:30`, `https://`, mid-word (`foo:bar`), `::ab`, or 1-char `:a`.
 * - Includes an optional trailing `:` (either right before or immediately after the caret)
 *   in `[from, to]` so accepting replaces `:query:` completely.
 */
export function findShortcodeTrigger(text: string, cursorPos: number): ShortcodeTriggerMatch | null {
  if (cursorPos < 0 || cursorPos > text.length) return null;

  let lineStart = cursorPos;
  while (lineStart > 0 && text[lineStart - 1] !== '\n' && text[lineStart - 1] !== '\r') {
    lineStart--;
  }

  const before = text.slice(lineStart, cursorPos);
  const match = SHORTCODE_TRIGGER_RE.exec(before);
  if (!match) return null;

  const query = match[1];
  if (!query) return null;

  const trailingBefore = match[2] === ':';
  const nextChar = text[cursorPos] ?? '';

  // Do not trigger when editing inside the middle of a longer shortcode token.
  if (!trailingBefore && SHORTCODE_CHAR_RE.test(nextChar)) {
    return null;
  }

  const fullMatchStart = lineStart + match.index;
  const colonPos = before[match.index] === ':' ? fullMatchStart : fullMatchStart + 1;

  const consumeTrailingAfter = !trailingBefore && nextChar === ':';
  const to = consumeTrailingAfter ? cursorPos + 1 : cursorPos;

  return {
    from: colonPos,
    to,
    query,
    hasTrailingColon: trailingBefore || consumeTrailingAfter,
  };
}

/**
 * Replaces a detected `:shortcode:` trigger in a plain string and returns the
 * updated string and new caret position right after the inserted UTF-8 emoji.
 */
export function applyShortcodeReplacement(
  text: string,
  trigger: ShortcodeTriggerMatch,
  emoji: string,
): { text: string; cursorPos: number } {
  const nextText = text.slice(0, trigger.from) + emoji + text.slice(trigger.to);
  return {
    text: nextText,
    cursorPos: trigger.from + emoji.length,
  };
}

function normalizeQuery(raw: string): string {
  return raw.trim().toLowerCase().replace(/^:+|:+$/g, '');
}

function scoreShortcodeOnly(
  entry: EmojiEntry,
  query: string,
): { rank: number; matchedShortcode: string; lengthPenalty: number } | null {
  let bestRank = Infinity;
  let bestShortcode = entry.primaryShortcode;
  let bestLength = entry.primaryShortcode.length;

  for (const sc of entry.shortcodes) {
    let rank = Infinity;
    if (sc === query) {
      rank = 0;
    } else if (sc.startsWith(query)) {
      rank = 1;
    } else if (sc.includes(`_${query}`) || sc.includes(`-${query}`)) {
      rank = 2;
    }
    if (rank < bestRank || (rank === bestRank && sc.length < bestLength)) {
      bestRank = rank;
      bestShortcode = sc;
      bestLength = sc.length;
    }
  }

  if (!Number.isFinite(bestRank)) return null;
  return { rank: bestRank, matchedShortcode: bestShortcode, lengthPenalty: bestLength };
}

function scorePickerEntry(
  entry: EmojiEntry,
  query: string,
  underscoreQuery: string,
  spaceQuery: string,
): { rank: number; matchedShortcode: string; lengthPenalty: number } | null {
  let bestRank = Infinity;
  let bestShortcode = entry.primaryShortcode;
  let bestLength = entry.primaryShortcode.length;

  for (const sc of entry.shortcodes) {
    let rank = Infinity;
    if (sc === query || sc === underscoreQuery) {
      rank = 0;
    } else if (sc.startsWith(query) || sc.startsWith(underscoreQuery)) {
      rank = 1;
    } else if (
      sc.includes(`_${query}`)
      || sc.includes(`-${query}`)
      || sc.includes(`_${underscoreQuery}`)
    ) {
      rank = 3;
    } else if (sc.includes(query) || sc.includes(underscoreQuery)) {
      rank = 5;
    }
    if (rank < bestRank || (rank === bestRank && sc.length < bestLength)) {
      bestRank = rank;
      bestShortcode = sc;
      bestLength = sc.length;
    }
  }

  const labelLower = entry.label.toLowerCase();
  if (labelLower === spaceQuery || labelLower === query) {
    if (2 < bestRank) {
      bestRank = 2;
      bestLength = labelLower.length;
    }
  } else if (labelLower.startsWith(spaceQuery) || labelLower.startsWith(query)) {
    if (2.5 < bestRank) {
      bestRank = 2.5;
      bestLength = labelLower.length;
    }
  } else if (labelLower.includes(` ${spaceQuery}`) || labelLower.includes(` ${query}`)) {
    if (3.5 < bestRank) {
      bestRank = 3.5;
      bestLength = labelLower.length;
    }
  } else if (labelLower.includes(spaceQuery) || labelLower.includes(query)) {
    if (6 < bestRank) {
      bestRank = 6;
      bestLength = labelLower.length;
    }
  }

  if (bestRank > 4) {
    for (const tag of entry.tags) {
      if (tag === query || tag === spaceQuery) {
        bestRank = Math.min(bestRank, 4);
        bestLength = Math.min(bestLength, tag.length);
        break;
      }
      if (tag.startsWith(query) || tag.startsWith(spaceQuery)) {
        bestRank = Math.min(bestRank, 4.5);
      } else if (tag.includes(query) || tag.includes(spaceQuery)) {
        bestRank = Math.min(bestRank, 6.5);
      }
    }
  }

  if (!Number.isFinite(bestRank)) return null;
  return { rank: bestRank, matchedShortcode: bestShortcode, lengthPenalty: bestLength };
}

export interface SearchEmojiOptions {
  readonly limit?: number;
  readonly recentHexcodes?: readonly string[];
}

function rankMatches(
  dataset: EmojiDataset,
  scorer: (entry: EmojiEntry) => { rank: number; matchedShortcode: string; lengthPenalty: number } | null,
  options: SearchEmojiOptions,
): EmojiShortcodeMatch[] {
  const recentIndex = new Map<string, number>();
  (options.recentHexcodes ?? []).forEach((hex, index) => {
    if (!recentIndex.has(hex)) recentIndex.set(hex, index);
  });

  const scored: {
    entry: EmojiEntry;
    matchedShortcode: string;
    rank: number;
    recentOrder: number;
    lengthPenalty: number;
  }[] = [];

  for (const entry of dataset.entries) {
    const score = scorer(entry);
    if (!score) continue;
    scored.push({
      entry,
      matchedShortcode: score.matchedShortcode,
      rank: score.rank,
      recentOrder: recentIndex.get(entry.hexcode) ?? Infinity,
      lengthPenalty: score.lengthPenalty,
    });
  }

  scored.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    if (a.recentOrder !== b.recentOrder) return a.recentOrder - b.recentOrder;
    if (a.lengthPenalty !== b.lengthPenalty) return a.lengthPenalty - b.lengthPenalty;
    return a.entry.order - b.entry.order;
  });

  const limit = options.limit ?? scored.length;
  return scored.slice(0, limit).map(({ entry, matchedShortcode }) => ({ entry, matchedShortcode }));
}

/**
 * Inline `:shortcode:` search: matches only exact, prefix, or word-start
 * shortcodes so typing unrelated tokens like `at 10 :30` never pops up
 * spurious substring matches.
 */
export function searchEmojiShortcodes(
  dataset: EmojiDataset,
  rawQuery: string,
  options: SearchEmojiOptions = {},
): EmojiShortcodeMatch[] {
  const query = normalizeQuery(rawQuery);
  if (!query) return [];
  return rankMatches(dataset, (entry) => scoreShortcodeOnly(entry, query), options);
}

/**
 * Full picker search across shortcodes, human-readable names/labels, and
 * keywords/tags (matching spaces and underscores interchangeably).
 */
export function searchEmojis(
  dataset: EmojiDataset,
  rawQuery: string,
  options: SearchEmojiOptions = {},
): EmojiEntry[] {
  const query = normalizeQuery(rawQuery);
  if (!query) return [];
  const underscoreQuery = query.replace(/\s+/g, '_');
  const spaceQuery = query.replace(/[_-]+/g, ' ');
  return rankMatches(
    dataset,
    (entry) => scorePickerEntry(entry, query, underscoreQuery, spaceQuery),
    options,
  ).map((match) => match.entry);
}
