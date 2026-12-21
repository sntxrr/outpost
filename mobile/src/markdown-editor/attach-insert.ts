const FRONTMATTER_RE = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/;

/**
 * Returns the character offset immediately after leading YAML frontmatter (`--- ... ---`),
 * or `0` when the document has none. Browser-safe (`'use dom'` compatible, zero native imports).
 */
export function markdownFrontmatterEndOffset(doc: string): number {
  if (!doc.startsWith('---\n') && !doc.startsWith('---\r\n')) {
    return 0;
  }
  const match = FRONTMATTER_RE.exec(doc);
  return match ? match[0].length : 0;
}

/**
 * Inserts attachment Markdown into a raw document string when recovering from WebView
 * eviction/reload. Uses `preferredOffset` when it sits cleanly in the body (never inside
 * YAML frontmatter), otherwise appends to the end with a clean newline separator.
 */
export function insertAttachmentMarkdownIntoDoc(
  doc: string,
  source: string,
  preferredOffset?: number | null,
): string {
  if (!source) {
    return doc;
  }
  const fmEnd = markdownFrontmatterEndOffset(doc);
  if (
    typeof preferredOffset === 'number' &&
    Number.isFinite(preferredOffset) &&
    Number.isInteger(preferredOffset) &&
    preferredOffset >= fmEnd &&
    preferredOffset <= doc.length
  ) {
    return `${doc.slice(0, preferredOffset)}${source}${doc.slice(preferredOffset)}`;
  }
  if (doc.length === 0) {
    return source;
  }
  if (doc.endsWith('\n')) {
    return `${doc}${source}`;
  }
  return `${doc}\n${source}`;
}
