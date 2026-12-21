/**
 * Returns the character offset immediately after leading YAML frontmatter, matching
 * `@outpost/notes-editor-core`'s `frontmatterEnd` semantics:
 * - Supports optional leading UTF-8 BOM (`\uFEFF`)
 * - Supports trailing spaces on opening `---` and closing `---` or `...`
 * - Supports empty frontmatter (`---\n---`) and both LF and CRLF line endings
 * - Returns `0` when no closed frontmatter block is present
 *
 * Browser-safe (`'use dom'` compatible, zero native imports).
 */
export function markdownFrontmatterEndOffset(doc: string): number {
  if (doc.length === 0) {
    return 0;
  }
  const lines = doc.split(/\r\n|\n/);
  if (lines[0]!.replace(/^\uFEFF/, '').trimEnd() !== '---') {
    return 0;
  }
  let pos = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const text = lines[i]!;
    const lineEnd = pos + text.length;
    const nextPos =
      doc[lineEnd] === '\r' && doc[lineEnd + 1] === '\n'
        ? lineEnd + 2
        : doc[lineEnd] === '\n'
          ? lineEnd + 1
          : lineEnd;
    if (i >= 1 && /^(---|\.\.\.)\s*$/.test(text)) {
      return nextPos;
    }
    pos = nextPos;
  }
  return 0;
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
  // If the document ends immediately on a closing frontmatter delimiter (`---` / `...`)
  // with no trailing newline, force a newline so we never corrupt the closing fence.
  const closesFrontmatterAtEof = fmEnd > 0 && fmEnd === doc.length && !doc.endsWith('\n');
  if (
    !closesFrontmatterAtEof &&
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
