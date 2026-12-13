import { describe, expect, it } from 'vitest';
import { notePreviewText, notePreviewTokens } from './preview-text';

describe('notePreviewText', () => {
  it('extracts plain text from a paragraph after a leading title', () => {
    expect(notePreviewText('# Plan\n\nShip the **onboarding** by _Friday_.\n', 'Plan')).toBe(
      'Ship the onboarding by Friday.',
    );
    expect(notePreviewText('# Plan\n\nShip the onboarding by Friday.\n')).toBe(
      'Ship the onboarding by Friday.',
    );
  });

  it('skips YAML frontmatter including BOM, CRLF, and ellipsis closers', () => {
    expect(notePreviewText('---\ntags: [work]\n---\n\n# Sprint\n\nReady for review.\n', 'Sprint')).toBe(
      'Ready for review.',
    );
    expect(notePreviewText('\uFEFF---\r\ntitle: "Seed"\r\n...\r\n\r\n## Agenda\r\n', 'Seed')).toBe(
      'Agenda',
    );
    // Unclosed or truncated frontmatter must never leak raw YAML keys into the preview.
    expect(notePreviewText('---\ntags:\n  - secret\n')).toBe('');
  });

  it('extracts headings when they are the first readable content block', () => {
    expect(notePreviewText('## Milestones\n\nDetails below.\n', 'Roadmap')).toBe('Milestones');
    expect(notePreviewText('# Roadmap\n\n### Q3 Goals ##\n', 'Roadmap')).toBe('Q3 Goals');
    // A leading H1 that differs from the note title is readable content, not a duplicate title.
    expect(notePreviewText('# Q3 Planning\n\nNotes here.\n', 'Meeting')).toBe('Q3 Planning');
    // Setext H2 heading.
    expect(notePreviewText('Release notes\n---\n\nDetails.\n', 'Changelog')).toBe('Release notes');
  });

  it('extracts unordered lists, ordered lists, and GFM checklists cleanly', () => {
    expect(notePreviewText('# Tasks\n\n- [ ] Ship release\n- [x] Update changelog\n', 'Tasks')).toBe(
      'Ship release · Update changelog',
    );
    expect(notePreviewText('- [ ] **Draft** spec\n- [X] Share with [team](https://example.com)\n')).toBe(
      'Draft spec · Share with team',
    );
    expect(notePreviewText('- Milk\n- Eggs\n- Bread\n')).toBe('Milk · Eggs · Bread');
    expect(notePreviewText('1. First step\n2. Second step\n')).toBe('First step · Second step');
    expect(notePreviewText('- Parent item\n  - Child item\n')).toBe('Parent item · Child item');
    expect(notePreviewText('- [ ] \n- [ ] Actual task\n')).toBe('Actual task');
  });

  it('extracts blockquotes, Obsidian callouts, code blocks, and tables', () => {
    expect(notePreviewText('> A quoted **thought**.\n')).toBe('A quoted thought.');
    expect(notePreviewText('> [!warning] **Line** Endings\n> Keep CRLF intact.\n')).toBe(
      'Line Endings Keep CRLF intact.',
    );
    expect(notePreviewText('> [!note]+\n>\n> Collapsible details.\n')).toBe('Collapsible details.');
    expect(notePreviewText('```sh\ngit status\n```\n')).toBe('git status');
    expect(notePreviewText('| Name | Role |\n| --- | --- |\n| Ada | Lead |\n')).toBe('Name · Role');
  });

  it('strips inline Markdown, Obsidian syntax, comments, and preserves readable text', () => {
    expect(
      notePreviewText(
        'Visit [Outpost](https://outpost.test "Home"), see [[Project Plan|the plan]], [[Notes/Spec]], ==key==, ~~old~~, `make dev`, and \\*literal\\*.',
      ),
    ).toBe('Visit Outpost, see the plan, Notes/Spec, key, old, make dev, and *literal*.');
    expect(notePreviewText('Keep <https://outpost.test> readable.')).toBe('Keep https://outpost.test readable.');
    expect(notePreviewText('Before %%hidden comment%% after <!-- also hidden --> end.')).toBe(
      'Before after end.',
    );
    expect(notePreviewText('%%block comment%%\n\nVisible paragraph.\n')).toBe('Visible paragraph.');
    expect(notePreviewText('![[photo.png]]\n\nCaption below.\n')).toBe('Caption below.');
    expect(notePreviewText('![](blank.png)\n\nCaption below.\n')).toBe('Caption below.');
  });

  it('skips horizontal rules, link references, and empty headings to reach the first readable block', () => {
    expect(notePreviewText('***\n\n[ref]: https://example.com\n\n## \n\nActual content.\n')).toBe(
      'Actual content.',
    );
    expect(notePreviewText('# Title\n\n---\n\nActual content.\n', 'Title')).toBe(
      'Actual content.',
    );
  });

  it('returns empty string when a note is truly empty or contains no readable body', () => {
    expect(notePreviewText('')).toBe('');
    expect(notePreviewText('   \n\t\r\n')).toBe('');
    expect(notePreviewText('---\ntags: [draft]\n---\n\n')).toBe('');
    expect(notePreviewText('# Just a title\n', 'Just a title')).toBe('');
    expect(notePreviewText('# Just a title\n')).toBe('');
    expect(notePreviewText('---\ntags: [draft]\n---\n\n# Just a title\n', 'Just a title')).toBe('');
    expect(notePreviewText('%%only a comment%%\n')).toBe('');
    expect(notePreviewText('<!-- only html comment -->\n')).toBe('');
    expect(notePreviewText('- [ ] \n- \n')).toBe('');
  });

  it('truncates long previews at 160 characters without splitting surrogate pairs', () => {
    const long = 'a'.repeat(159) + '😀' + 'b'.repeat(20);
    const preview = notePreviewText(long);
    expect(preview).toBe('a'.repeat(159) + '…');
  });

  it('preserves canonical #tags as text in notePreviewText and as structured tag tokens in notePreviewTokens', () => {
    const markdown = '# Plan\n\nShip #work/q2 and `#code` with [[#heading]] and #123.\n';
    expect(notePreviewText(markdown, 'Plan')).toBe('Ship #work/q2 and #code with #heading and #123.');
    expect(notePreviewTokens(markdown, 'Plan')).toEqual([
      { kind: 'text', text: 'Ship ' },
      { kind: 'tag', raw: '#work/q2', tag: 'work/q2' },
      { kind: 'text', text: ' and #code with #heading and #123.' },
    ]);
  });
});
