import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { TagPillList } from './tag-pill-list';

describe('TagPillList', () => {
  it('renders nothing for empty, null, or whitespace-only tag lists', () => {
    expect(renderToStaticMarkup(<TagPillList tags={null} />)).toBe('');
    expect(renderToStaticMarkup(<TagPillList tags={[]} />)).toBe('');
    expect(renderToStaticMarkup(<TagPillList tags={['', '  ', '#']} />)).toBe('');
  });

  it('renders compact non-interactive .tag-pill spans up to maxVisible with +N overflow', () => {
    const html = renderToStaticMarkup(
      <TagPillList
        tags={['finance', 'project/q2', 'urgent', 'archive', 'review']}
        maxVisible={3}
        testID="item-tags"
        pillTestIDPrefix="pill-"
      />,
    );

    expect(html).toContain('data-testid="item-tags"');
    expect(html).toContain('data-testid="pill-finance"');
    expect(html).toContain('data-size="compact"');
    expect(html).toContain('#finance');
    expect(html).toContain('#project/q2');
    expect(html).toContain('#urgent');
    expect(html).not.toContain('data-testid="pill-archive"');
    expect(html).not.toContain('<button');

    expect(html).toContain('data-testid="item-tags-overflow"');
    expect(html).toContain('role="note"');
    expect(html).toContain('title="#archive, #review"');
    expect(html).toContain('aria-label="2 more tags: #archive, #review"');
    expect(html).toContain('>+2</span>');
  });

  it('deduplicates tags and strips leading hashes', () => {
    const html = renderToStaticMarkup(
      <TagPillList tags={['#alpha', 'alpha', '  beta  ', '']} maxVisible={5} pillTestIDPrefix="p-" />,
    );
    expect(html.match(/data-testid="p-alpha"/g)).toHaveLength(1);
    expect(html).toContain('data-testid="p-beta"');
    expect(html).toContain('#alpha');
    expect(html).toContain('#beta');
    expect(html).not.toContain('tag-pill-list-overflow');
  });

  it('renders interactive buttons with data-interactive when onTagClick is provided', () => {
    const html = renderToStaticMarkup(
      <TagPillList
        tags={['finance', 'legal']}
        maxVisible={2}
        onTagClick={() => {}}
        pillTestIDPrefix="click-"
      />,
    );

    expect(html).toContain('<button type="button" class="tag-pill tag-pill-list-item" data-size="compact" data-interactive="" data-testid="click-finance"');
    expect(html).toContain('<button type="button" class="tag-pill tag-pill-list-item" data-size="compact" data-interactive="" data-testid="click-legal"');
  });
});
