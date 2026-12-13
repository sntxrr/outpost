import { caseFold } from 'unicode-case-folding';

export const MAX_TAG_BYTES = 256;

/** Characters allowed inside an inline `#tag` body (letters, combining marks, numbers, `_`, `-`, `/`). */
export const TAG_CHAR_RE = /[\p{L}\p{M}\p{N}_/-]/u;

/** Characters that cannot immediately precede `#` for a valid inline `#tag` (mirrors Go `notemeta/parse.go`). */
export const PRECEDING_FORBIDDEN_RE = /[\p{L}\p{M}\p{N}_#/\\-]/u;

const TAG_SEGMENT_RE = /^[\p{L}\p{M}\p{N}_-]+$/u;
const TAG_NON_DIGIT_RE = /[^\p{N}/]/u;
const URL_TOKEN_PREFIX_RE = /^(?:https?:\/\/|www\.)/i;
const LEADING_URL_WRAPPER_RE = /^[([<]+/;
const utf8Encoder = new TextEncoder();

export interface InlineTagMatch {
  /** UTF-16 offset of the leading `#`. */
  from: number;
  /** UTF-16 offset immediately after the last character of the tag. */
  to: number;
  /** Exact verbatim slice including the leading `#` (preserves original casing). */
  raw: string;
  /** Canonical normalized tag path without leading `#` (matches Go `notemeta.NormalizeTag`). */
  tag: string;
}

export type InlineTagToken =
  | { kind: 'text'; text: string }
  | { kind: 'tag'; raw: string; tag: string };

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

function prevCodePointChar(text: string, index: number): string {
  if (index <= 0) return '';
  const low = text.charCodeAt(index - 1);
  if (low >= 0xdc00 && low <= 0xdfff && index >= 2) {
    const high = text.charCodeAt(index - 2);
    if (high >= 0xd800 && high <= 0xdbff) {
      return text.slice(index - 2, index);
    }
  }
  return text[index - 1]!;
}

/**
 * Detects whether `#` at `hashPos` sits inside a URL `#anchor` fragment
 * matched by Goldmark GFM Linkify (`http://`, `https://`, or `www.`).
 */
function isInsideURLToken(text: string, hashPos: number): boolean {
  let tokenStart = hashPos;
  while (tokenStart > 0 && !/\s/.test(text[tokenStart - 1]!)) {
    tokenStart--;
  }
  if (tokenStart === hashPos) return false;
  const prefix = text.slice(tokenStart, hashPos).replace(LEADING_URL_WRAPPER_RE, '');
  return URL_TOKEN_PREFIX_RE.test(prefix);
}

/**
 * Detects whether `#` at `hashPos` sits inside a closed `[[...]]` or `![[...]]`
 * wiki reference on the same line (mirrors Go `notemeta/parse.go` lines 266-282,
 * which consumes all `[[...]]` and `![[...]]` references including non-image embeds).
 */
function isInsideWikiReference(text: string, hashPos: number): boolean {
  const lineStart = text.lastIndexOf('\n', hashPos - 1) + 1;
  const nextNewline = text.indexOf('\n', hashPos);
  const lineEnd = nextNewline < 0 ? text.length : nextNewline;
  const before = text.slice(lineStart, hashPos);
  const open = before.lastIndexOf('[[');
  if (open < 0) return false;
  const innerBefore = before.slice(open + 2);
  if (/[\[\]\r\n]/.test(innerBefore)) return false;
  const after = text.slice(hashPos, lineEnd);
  const close = after.indexOf(']]');
  if (close < 0) return false;
  const innerAfter = after.slice(0, close);
  if (/[\[\]\r\n]/.test(innerAfter)) return false;
  return innerBefore.length + innerAfter.length > 0;
}

/**
 * Attempts to match one canonical inline `#tag` starting at `hashPos` in `text`.
 * Enforces the same boundary, segment, length, numeric-only, wiki-reference, and
 * URL-anchor rules as Go `internal/notemeta/parse.go` and `notes/tag-autocomplete.ts`.
 */
export function matchInlineTagAt(text: string, hashPos: number): InlineTagMatch | null {
  if (hashPos < 0 || hashPos >= text.length || text[hashPos] !== '#') return null;
  if (hashPos > 0) {
    const prev = prevCodePointChar(text, hashPos);
    if (PRECEDING_FORBIDDEN_RE.test(prev)) return null;
    if (isInsideURLToken(text, hashPos)) return null;
  }
  if (isInsideWikiReference(text, hashPos)) return null;

  let end = hashPos + 1;
  while (end < text.length) {
    const cp = text.codePointAt(end)!;
    const width = cp > 0xffff ? 2 : 1;
    const ch = text.slice(end, end + width);
    if (!TAG_CHAR_RE.test(ch)) break;
    end += width;
  }

  if (end <= hashPos + 1) return null;
  const rawValue = text.slice(hashPos + 1, end);
  const tag = normalizeCanonicalTag(rawValue);
  if (!tag) return null;

  return {
    from: hashPos,
    to: end,
    raw: text.slice(hashPos, end),
    tag,
  };
}

/**
 * Splits a plain-text string into alternating literal text and canonical `#tag`
 * tokens using `matchInlineTagAt`.
 */
export function tokenizeInlineTags(text: string): InlineTagToken[] {
  if (!text) return [];
  const tokens: InlineTagToken[] = [];
  let cursor = 0;

  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '#') continue;
    const match = matchInlineTagAt(text, i);
    if (!match) continue;
    if (match.from > cursor) {
      tokens.push({ kind: 'text', text: text.slice(cursor, match.from) });
    }
    tokens.push({ kind: 'tag', raw: match.raw, tag: match.tag });
    cursor = match.to;
    i = match.to - 1;
  }

  if (cursor < text.length) {
    tokens.push({ kind: 'text', text: text.slice(cursor) });
  }
  return tokens;
}
