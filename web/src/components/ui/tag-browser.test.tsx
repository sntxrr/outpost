import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  buildVisibleTags,
  INITIAL_VISIBLE_TAGS,
  sortTagsByCount,
  TagBrowser,
  type TagBrowserItem,
} from './tag-browser';

describe('sortTagsByCount', () => {
  it('sorts tags by count descending and breaks ties lexicographically by path ascending', () => {
    const input: TagBrowserItem[] = [
      { path: 'work/beta', count: 1 },
      { path: 'work', count: 2 },
      { path: 'popular', count: 3 },
      { path: 'personal', count: 2 },
      { path: 'work/alpha', count: 1 },
    ];
    expect(sortTagsByCount(input)).toEqual([
      { path: 'popular', count: 3 },
      { path: 'personal', count: 2 },
      { path: 'work', count: 2 },
      { path: 'work/alpha', count: 1 },
      { path: 'work/beta', count: 1 },
    ]);
  });
});

describe('buildVisibleTags', () => {
  const manyTags: TagBrowserItem[] = Array.from({ length: 15 }, (_, i) => ({
    path: `tag${String(i + 1).padStart(2, '0')}`,
    count: 15 - i,
  }));

  it('returns the top 10 when collapsed and all tags when expanded', () => {
    const collapsed = buildVisibleTags(manyTags, [], false);
    expect(collapsed).toHaveLength(INITIAL_VISIBLE_TAGS);
    expect(collapsed?.[0]?.path).toBe('tag01');
    expect(collapsed?.[9]?.path).toBe('tag10');

    const expanded = buildVisibleTags(manyTags, [], true);
    expect(expanded).toHaveLength(15);
  });

  it('keeps active selected tags visible even below rank 10 or absent from loaded items', () => {
    const visible = buildVisibleTags(manyTags, ['tag14', 'unloaded/deep'], false);
    expect(visible).toHaveLength(INITIAL_VISIBLE_TAGS + 2);
    expect(visible?.[10]).toEqual({ path: 'tag14', key: 'tag14', count: 2 });
    expect(visible?.[11]).toEqual({ path: 'unloaded/deep', key: 'unloaded/deep' });
  });

  it('matches selected tags case-insensitively with Unicode case folding without duplicating pills', () => {
    const tags: TagBrowserItem[] = [{ path: 'strasse', count: 4 }];
    const visible = buildVisibleTags(tags, ['#Straße'], false);
    expect(visible).toEqual([{ path: 'strasse', key: 'strasse', count: 4 }]);
  });
});

describe('TagBrowser', () => {
  it('renders a collapsible <details> with count-sorted .tag-pill buttons and Show more when > 10 tags', () => {
    const tags: TagBrowserItem[] = [
      { path: 'zeta', count: 1 },
      { path: 'work/q2', count: 5 },
      { path: 'alpha', count: 3 },
      ...Array.from({ length: 10 }, (_, i) => ({ path: `extra${String(i).padStart(2, '0')}`, count: 1 })),
    ];
    const html = renderToStaticMarkup(
      <TagBrowser
        tags={tags}
        selected={['work/q2']}
        onToggle={() => {}}
        groupLabel="Filter tasks by tag"
        testID="tasks-tag-browser"
        pillsTestID="tasks-tag-pills"
        pillTestIDPrefix="tasks-side-tag-"
        defaultOpen
      />,
    );

    expect(html).toContain('<details class="tag-browser" open="" data-testid="tasks-tag-browser">');
    expect(html).toContain('aria-label="Filter tasks by tag"');
    expect(html).toContain('data-testid="tasks-tag-pills"');
    expect(html).toContain('data-testid="tasks-side-tag-work/q2"');
    expect(html).toContain('class="tag-pill tag-browser-pill" data-interactive=""');
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('#work/q2');
    expect(html).toContain('Show more');
    // work/q2 (count 5) appears before alpha (count 3)
    expect(html.indexOf('#work/q2')).toBeLessThan(html.indexOf('#alpha'));
  });

  it('disables unselected pills when selected reaches maxSelected while keeping active pills enabled', () => {
    const selected = Array.from({ length: 20 }, (_, i) => `t${i}`);
    const tags: TagBrowserItem[] = [
      { path: 't0', count: 5 },
      { path: 'other', count: 4 },
    ];
    const html = renderToStaticMarkup(
      <TagBrowser
        tags={tags}
        selected={selected}
        onToggle={() => {}}
        pillTestIDPrefix="p-"
        defaultOpen
      />,
    );

    const activeMatch = html.match(/<button[^>]*data-testid="p-t0"[^>]*>/);
    const inactiveMatch = html.match(/<button[^>]*data-testid="p-other"[^>]*>/);
    expect(activeMatch?.[0]).toContain('aria-pressed="true"');
    expect(activeMatch?.[0]).not.toContain('disabled');
    expect(inactiveMatch?.[0]).toContain('aria-pressed="false"');
    expect(inactiveMatch?.[0]).toContain('disabled=""');
  });

  it('renders loading, status, error retry, and empty states cleanly', () => {
    expect(
      renderToStaticMarkup(<TagBrowser isLoading selected={[]} onToggle={() => {}} defaultOpen />),
    ).toContain('Loading tags…');

    expect(
      renderToStaticMarkup(
        <TagBrowser statusMessage="Indexing notes…" selected={[]} onToggle={() => {}} defaultOpen />,
      ),
    ).toContain('Indexing notes…');

    expect(
      renderToStaticMarkup(
        <TagBrowser isError onRetry={() => {}} selected={[]} onToggle={() => {}} defaultOpen />,
      ),
    ).toContain('Reload tags');

    expect(
      renderToStaticMarkup(<TagBrowser tags={[]} selected={[]} onToggle={() => {}} defaultOpen />),
    ).toContain('No tags yet.');
  });
});
