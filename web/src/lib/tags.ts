import { caseFold } from 'unicode-case-folding';

export const MAX_TAG_BYTES = 256;
export const MAX_TAG_FILTER_TAGS = 20;

const TAG_SEGMENT_RE = /^[\p{L}\p{M}\p{N}_-]+$/u;
const TAG_NON_DIGIT_RE = /[^\p{N}/]/u;
const utf8Encoder = new TextEncoder();

export function foldTagPrefix(raw: string): string {
  return caseFold(raw).normalize('NFC');
}

/**
 * Mirrors Go `notemeta.NormalizeTag`: strips whitespace and a single leading `#`,
 * validates non-empty `/`-separated segments and max 256 UTF-8 bytes, rejects
 * numeric-only tokens (`#123`, `#123/456`), and applies Unicode case folding + NFC.
 */
export function normalizeCanonicalTag(raw: string): string | null {
  let value = raw.trim();
  if (value.startsWith('#')) value = value.slice(1);
  if (!value) return null;
  if (utf8Encoder.encode(value).length > MAX_TAG_BYTES) return null;
  const segments = value.split('/');
  for (const seg of segments) {
    if (!seg || !TAG_SEGMENT_RE.test(seg)) return null;
  }
  if (!TAG_NON_DIGIT_RE.test(value)) return null;
  return caseFold(value).normalize('NFC');
}

/**
 * Toggles a tag in an OR multi-select filter list, normalizing with
 * `normalizeCanonicalTag` and enforcing `maxTags` (default 20) when adding.
 * Returns `undefined` when the resulting selection is empty.
 */
export function toggleTagSelection(
  current: readonly string[] | undefined,
  tag: string,
  maxTags = MAX_TAG_FILTER_TAGS,
): string[] | undefined {
  const norm = normalizeCanonicalTag(tag);
  if (!norm) return current && current.length > 0 ? [...current] : undefined;
  const list = current ?? [];
  if (list.some((item) => (normalizeCanonicalTag(item) ?? item) === norm)) {
    const next = list.filter((item) => (normalizeCanonicalTag(item) ?? item) !== norm);
    return next.length > 0 ? next : undefined;
  }
  if (list.length >= maxTags) return [...list];
  return [...list, norm];
}
