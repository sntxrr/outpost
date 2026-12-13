import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import NotePreviewText from './note-preview';

describe('NotePreviewText', () => {
  it('renders canonical inline #tags as compact non-interactive Tag pills and leaves non-tags plain', () => {
    const html = renderToStaticMarkup(
      <NotePreviewText
        title="Launch Plan"
        markdown={'# Launch Plan\n\nShip #Work/Q2 and `#code` with [[#heading]], https://example.com/?#frag, and #123.\n'}
      />,
    );

    expect(html).toContain('<span class="notes-preview">');
    expect(html).toContain('<span class="tag-pill notes-preview-tag" data-size="compact" data-tag="work/q2">#Work/Q2</span>');
    expect(html).not.toContain('data-tag="code"');
    expect(html).not.toContain('data-tag="heading"');
    expect(html).not.toContain('data-tag="frag"');
    expect(html).not.toContain('data-tag="123"');
    expect(html).not.toContain('<button');
    expect(html).not.toContain('<a ');
  });

  it('returns empty markup when the note has no readable preview body', () => {
    expect(renderToStaticMarkup(<NotePreviewText title="Only Title" markdown={'# Only Title\n'} />)).toBe('');
  });
});
