export interface PageTextSpanRange {
  itemIndex: number;
  start: number;
  end: number;
}

export interface PageTextIndex {
  pageNumber: number;
  text: string;
  /** Whitespace-collapsed lowercase search string. */
  searchText: string;
  /** Maps each UTF-16 index in `searchText` to the raw start offset in `text`. */
  searchToRawStart: number[];
  /** Maps each UTF-16 index in `searchText` to the raw exclusive end offset in `text`. */
  searchToRawEnd: number[];
  /** Character ranges in `text` for each string item in `TextContent.items`. */
  spans: PageTextSpanRange[];
}

export interface PdfSearchMatch {
  pageNumber: number;
  matchIndexOnPage: number;
  start: number;
  end: number;
}

export interface SpanHighlightSegment {
  text: string;
  matched: boolean;
  active: boolean;
}

export interface RawTextContentItem {
  str?: string;
  hasEOL?: boolean;
}

function isWhitespaceChar(ch: string): boolean {
  return ch === ' ' || ch === '\n' || ch === '\r' || ch === '\t' || ch === '\u00a0';
}

/**
 * Normalizes a query string the same way page search text is normalized:
 * trims edges, collapses whitespace runs to a single space, and lowercases.
 */
function normalizeQuery(query: string): string {
  const collapsed = query.trim().replace(/[\s\u00a0]+/gu, ' ');
  return collapsed.toLowerCase();
}

/**
 * Builds a searchable page index from PDF.js `getTextContent().items` while
 * tracking exact character ranges for every text item so matches — including
 * multi-line wrapped phrases and characters whose lowercase form changes length
 * (such as Turkish dotted `İ`) — map accurately back onto `TextLayer.textDivs`.
 */
export function buildPageTextIndex(
  pageNumber: number,
  items: readonly (RawTextContentItem | object)[],
): PageTextIndex {
  const parts: string[] = [];
  const spans: PageTextSpanRange[] = [];
  let offset = 0;
  let itemIndex = 0;

  for (const item of items) {
    if (!('str' in item) || typeof item.str !== 'string') continue;
    const str = item.str;
    const start = offset;
    const end = start + str.length;
    parts.push(str);
    spans.push({ itemIndex, start, end });
    offset = end;
    itemIndex += 1;

    if ('hasEOL' in item && item.hasEOL) {
      parts.push('\n');
      offset += 1;
    }
  }

  const text = parts.join('');
  const searchChars: string[] = [];
  const searchToRawStart: number[] = [];
  const searchToRawEnd: number[] = [];

  let i = 0;
  while (i < text.length) {
    if (isWhitespaceChar(text[i]!)) {
      const wsStart = i;
      while (i < text.length && isWhitespaceChar(text[i]!)) {
        i += 1;
      }
      searchChars.push(' ');
      searchToRawStart.push(wsStart);
      searchToRawEnd.push(i);
      continue;
    }

    const rawStart = i;
    const ch = text[i]!;
    i += 1;
    const lower = ch.toLowerCase();
    for (let k = 0; k < lower.length; k += 1) {
      searchChars.push(lower[k]!);
      searchToRawStart.push(rawStart);
      searchToRawEnd.push(i);
    }
  }

  return {
    pageNumber,
    text,
    searchText: searchChars.join(''),
    searchToRawStart,
    searchToRawEnd,
    spans,
  };
}

/**
 * Finds all non-overlapping case-insensitive occurrences of `query` across all
 * indexed pages (matching wrapped lines across `\n` seamlessly), ordered by
 * page number and raw character offset.
 */
export function searchPdfPages(
  pages: readonly PageTextIndex[],
  query: string,
): PdfSearchMatch[] {
  const needle = normalizeQuery(query);
  if (!needle) return [];

  const matches: PdfSearchMatch[] = [];
  for (const page of pages) {
    let from = 0;
    let matchIndexOnPage = 0;
    while (from <= page.searchText.length - needle.length) {
      const idx = page.searchText.indexOf(needle, from);
      if (idx === -1) break;
      const rawStart = page.searchToRawStart[idx]!;
      const rawEnd = page.searchToRawEnd[idx + needle.length - 1]!;
      matches.push({
        pageNumber: page.pageNumber,
        matchIndexOnPage,
        start: rawStart,
        end: rawEnd,
      });
      matchIndexOnPage += 1;
      from = idx + needle.length;
    }
  }
  return matches;
}

/**
 * Wraps match index stepping in either direction (`+1` next, `-1` previous).
 */
export function stepMatchIndex(current: number, delta: 1 | -1, total: number): number {
  if (total <= 0) return -1;
  if (current < 0 || current >= total) return delta > 0 ? 0 : total - 1;
  return (current + delta + total) % total;
}

/**
 * Splits a single `TextLayer` span's text into plain and highlighted segments
 * based on all matches overlapping `[spanStart, spanEnd)` on that page.
 */
export function computeSpanHighlightSegments(
  spanText: string,
  spanStart: number,
  spanEnd: number,
  pageMatches: readonly PdfSearchMatch[],
  activeMatchIndexOnPage: number,
): SpanHighlightSegment[] | null {
  if (!spanText || pageMatches.length === 0) return null;

  const overlapping: Array<{ localStart: number; localEnd: number; active: boolean }> = [];
  for (const match of pageMatches) {
    if (match.end <= spanStart) continue;
    if (match.start >= spanEnd) break;
    const localStart = Math.max(0, match.start - spanStart);
    const localEnd = Math.min(spanText.length, match.end - spanStart);
    if (localEnd > localStart) {
      overlapping.push({
        localStart,
        localEnd,
        active: match.matchIndexOnPage === activeMatchIndexOnPage,
      });
    }
  }

  if (overlapping.length === 0) return null;

  const segments: SpanHighlightSegment[] = [];
  let cursor = 0;
  for (const hit of overlapping) {
    if (hit.localStart > cursor) {
      segments.push({
        text: spanText.slice(cursor, hit.localStart),
        matched: false,
        active: false,
      });
    }
    segments.push({
      text: spanText.slice(hit.localStart, hit.localEnd),
      matched: true,
      active: hit.active,
    });
    cursor = hit.localEnd;
  }
  if (cursor < spanText.length) {
    segments.push({
      text: spanText.slice(cursor),
      matched: false,
      active: false,
    });
  }
  return segments;
}

/**
 * Determines which page is currently primary in a continuous vertical scroll
 * container given each page's top offset and height relative to the scroller.
 */
export function computeCurrentScrollPage(
  pageMetrics: readonly { pageNumber: number; top: number; height: number }[],
  scrollTop: number,
  viewportHeight: number,
): number {
  if (pageMetrics.length === 0) return 1;
  if (scrollTop <= 1) return pageMetrics[0]!.pageNumber;

  const focusY = scrollTop + viewportHeight * 0.35;
  let bestPage = pageMetrics[0]!.pageNumber;
  let bestDistance = Number.POSITIVE_INFINITY;

  for (const page of pageMetrics) {
    const bottom = page.top + page.height;
    if (focusY >= page.top && focusY <= bottom) {
      return page.pageNumber;
    }
    const dist = focusY < page.top ? page.top - focusY : focusY - bottom;
    if (dist < bestDistance) {
      bestDistance = dist;
      bestPage = page.pageNumber;
    }
  }
  return bestPage;
}
