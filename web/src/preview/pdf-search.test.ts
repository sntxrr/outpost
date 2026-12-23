import { describe, expect, it } from 'vitest';
import {
  buildPageTextIndex,
  computeCurrentScrollPage,
  computeSpanHighlightSegments,
  searchPdfPages,
  stepMatchIndex,
} from './pdf-search';

describe('PDF all-page search and highlight mapping', () => {
  it('indexes PDF.js text items across lines while ignoring marked-content markers', () => {
    const page1 = buildPageTextIndex(1, [
      { str: 'Quarterly ' },
      { type: 'beginMarkedContent' } as unknown as { str?: string },
      { str: 'Report', hasEOL: true },
      { str: 'Summary line' },
    ]);
    expect(page1.text).toBe('Quarterly Report\nSummary line');
    expect(page1.spans).toEqual([
      { itemIndex: 0, start: 0, end: 10 },
      { itemIndex: 1, start: 10, end: 16 },
      { itemIndex: 2, start: 17, end: 29 },
    ]);
  });

  it('finds case-insensitive matches across multiple pages including wrapped multi-line phrases', () => {
    const page1 = buildPageTextIndex(1, [
      { str: 'Outpost ' },
      { str: 'Drive preview', hasEOL: true },
      { str: 'budget', hasEOL: true },
      { str: 'report section' },
    ]);
    const page2 = buildPageTextIndex(2, [
      { str: 'Second page mentions outpost again.' },
    ]);
    const page3 = buildPageTextIndex(3, [
      { str: 'OUTPOST final outpost' },
    ]);

    const matches = searchPdfPages([page1, page2, page3], 'Outpost');
    expect(matches).toEqual([
      { pageNumber: 1, matchIndexOnPage: 0, start: 0, end: 7 },
      { pageNumber: 2, matchIndexOnPage: 0, start: 21, end: 28 },
      { pageNumber: 3, matchIndexOnPage: 0, start: 0, end: 7 },
      { pageNumber: 3, matchIndexOnPage: 1, start: 14, end: 21 },
    ]);

    // Phrase wrapped across a line break matches and highlights both lines accurately.
    const wrapped = searchPdfPages([page1], 'budget report');
    expect(wrapped).toEqual([
      { pageNumber: 1, matchIndexOnPage: 0, start: 22, end: 35 },
    ]);
    const lineA = page1.spans[2]!;
    const lineB = page1.spans[3]!;
    expect(computeSpanHighlightSegments('budget', lineA.start, lineA.end, wrapped, 0)).toEqual([
      { text: 'budget', matched: true, active: true },
    ]);
    expect(computeSpanHighlightSegments('report section', lineB.start, lineB.end, wrapped, 0)).toEqual([
      { text: 'report', matched: true, active: true },
      { text: ' section', matched: false, active: false },
    ]);
  });

  it('keeps highlight offsets accurate after characters whose lowercase form changes UTF-16 length', () => {
    // '\u0130' (İ) expands to 2 UTF-16 code units ('i\u0307') under toLowerCase().
    const page = buildPageTextIndex(1, [{ str: '\u0130stanbul Outpost' }]);
    const matches = searchPdfPages([page], 'outpost');
    expect(matches).toEqual([
      { pageNumber: 1, matchIndexOnPage: 0, start: 9, end: 16 },
    ]);
    const span = page.spans[0]!;
    expect(computeSpanHighlightSegments('\u0130stanbul Outpost', span.start, span.end, matches, 0)).toEqual([
      { text: '\u0130stanbul ', matched: false, active: false },
      { text: 'Outpost', matched: true, active: true },
    ]);
  });

  it('returns no matches for blank or whitespace-only queries', () => {
    const page1 = buildPageTextIndex(1, [{ str: 'Hello world' }]);
    expect(searchPdfPages([page1], '')).toEqual([]);
    expect(searchPdfPages([page1], '   ')).toEqual([]);
  });

  it('wraps match stepping forward and backward cleanly', () => {
    expect(stepMatchIndex(-1, 1, 3)).toBe(0);
    expect(stepMatchIndex(0, 1, 3)).toBe(1);
    expect(stepMatchIndex(2, 1, 3)).toBe(0);
    expect(stepMatchIndex(0, -1, 3)).toBe(2);
    expect(stepMatchIndex(1, -1, 3)).toBe(0);
    expect(stepMatchIndex(0, 1, 0)).toBe(-1);
  });

  it('splits span text into plain, matched, and active highlight segments across span boundaries', () => {
    const page = buildPageTextIndex(1, [
      { str: 'Hello Out' },
      { str: 'post world, outpost!' },
    ]);
    const matches = searchPdfPages([page], 'outpost');
    expect(matches).toHaveLength(2);

    const firstSpan = page.spans[0]!;
    expect(
      computeSpanHighlightSegments('Hello Out', firstSpan.start, firstSpan.end, matches, 0),
    ).toEqual([
      { text: 'Hello ', matched: false, active: false },
      { text: 'Out', matched: true, active: true },
    ]);

    const secondSpan = page.spans[1]!;
    expect(
      computeSpanHighlightSegments('post world, outpost!', secondSpan.start, secondSpan.end, matches, 0),
    ).toEqual([
      { text: 'post', matched: true, active: true },
      { text: ' world, ', matched: false, active: false },
      { text: 'outpost', matched: true, active: false },
      { text: '!', matched: false, active: false },
    ]);

    expect(computeSpanHighlightSegments('No hit', 100, 106, matches, 0)).toBeNull();
  });

  it('computes the active scrolling page number from vertical scroll position', () => {
    const metrics = [
      { pageNumber: 1, top: 16, height: 800 },
      { pageNumber: 2, top: 832, height: 800 },
      { pageNumber: 3, top: 1648, height: 800 },
    ];
    expect(computeCurrentScrollPage(metrics, 0, 700)).toBe(1);
    expect(computeCurrentScrollPage(metrics, 650, 700)).toBe(2);
    expect(computeCurrentScrollPage(metrics, 1500, 700)).toBe(3);

    const shortMetrics = [
      { pageNumber: 1, top: 16, height: 180 },
      { pageNumber: 2, top: 212, height: 180 },
    ];
    expect(computeCurrentScrollPage(shortMetrics, 0, 700)).toBe(1);
  });
});
