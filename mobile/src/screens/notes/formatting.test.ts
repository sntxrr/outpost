import {
  applyMarkdownFormat,
  computeFormattingBarOpenedOffset,
  deriveNotePreview,
} from './formatting';

describe('applyMarkdownFormat', () => {
  it('wraps selected text with bold markers and toggles them off when already wrapped', () => {
    const wrapped = applyMarkdownFormat(
      'Review surface styles',
      { start: 7, end: 14 },
      'bold',
    );
    expect(wrapped.text).toBe('Review **surface** styles');
    expect(wrapped.selection).toEqual({ start: 9, end: 16 });

    const unwrapped = applyMarkdownFormat(
      wrapped.text,
      wrapped.selection,
      'bold',
    );
    expect(unwrapped.text).toBe('Review surface styles');
    expect(unwrapped.selection).toEqual({ start: 7, end: 14 });
  });

  it('inserts placeholder text when cursor is collapsed for bold, italic, and inline code', () => {
    const bold = applyMarkdownFormat('Hello ', { start: 6, end: 6 }, 'bold');
    expect(bold.text).toBe('Hello **bold**');
    expect(bold.selection).toEqual({ start: 8, end: 12 });

    const italic = applyMarkdownFormat('Hello ', { start: 6, end: 6 }, 'italic');
    expect(italic.text).toBe('Hello _italic_');
    expect(italic.selection).toEqual({ start: 7, end: 13 });

    const code = applyMarkdownFormat('Run ', { start: 4, end: 4 }, 'code');
    expect(code.text).toBe('Run `code`');
    expect(code.selection).toEqual({ start: 5, end: 9 });
  });

  it('unwraps when the selection includes the surrounding markers', () => {
    const result = applyMarkdownFormat(
      'Check `PRAGMA` output',
      { start: 6, end: 14 },
      'code',
    );
    expect(result.text).toBe('Check PRAGMA output');
    expect(result.selection).toEqual({ start: 6, end: 12 });
  });

  it('toggles heading prefix on the active line and normalizes other heading levels', () => {
    const added = applyMarkdownFormat(
      'First line\nArchitecture',
      { start: 15, end: 15 },
      'heading',
    );
    expect(added.text).toBe('First line\n## Architecture');
    expect(added.selection).toEqual({ start: 18, end: 18 });

    const removed = applyMarkdownFormat(
      added.text,
      added.selection,
      'heading',
    );
    expect(removed.text).toBe('First line\nArchitecture');
    expect(removed.selection).toEqual({ start: 15, end: 15 });

    const normalized = applyMarkdownFormat(
      '### Deep Heading',
      { start: 6, end: 6 },
      'heading',
    );
    expect(normalized.text).toBe('## Deep Heading');
  });

  it('toggles bullet list, checklist, and quote prefixes across multi-line selections', () => {
    const bullets = applyMarkdownFormat(
      'One\nTwo\nThree',
      { start: 0, end: 7 },
      'bulletList',
    );
    expect(bullets.text).toBe('- One\n- Two\nThree');

    const checklist = applyMarkdownFormat(
      bullets.text,
      bullets.selection,
      'checklist',
    );
    expect(checklist.text).toBe('- [ ] One\n- [ ] Two\nThree');

    const cleared = applyMarkdownFormat(
      checklist.text,
      checklist.selection,
      'checklist',
    );
    expect(cleared.text).toBe('One\nTwo\nThree');

    const quoted = applyMarkdownFormat(
      'Calm software stays out of the way.',
      { start: 0, end: 0 },
      'quote',
    );
    expect(quoted.text).toBe('> Calm software stays out of the way.');

    const unquoted = applyMarkdownFormat(
      quoted.text,
      quoted.selection,
      'quote',
    );
    expect(unquoted.text).toBe('Calm software stays out of the way.');
  });

  it('inserts Markdown links for collapsed cursor, selected label, and selected URL', () => {
    const collapsed = applyMarkdownFormat('See ', { start: 4, end: 4 }, 'link');
    expect(collapsed.text).toBe('See [label](https://)');
    expect(collapsed.selection).toEqual({ start: 5, end: 10 });

    const labelSelected = applyMarkdownFormat(
      'Read Outpost docs',
      { start: 5, end: 12 },
      'link',
    );
    expect(labelSelected.text).toBe('Read [Outpost](https://) docs');
    expect(labelSelected.selection).toEqual({ start: 15, end: 23 });

    const urlSelected = applyMarkdownFormat(
      'Visit https://outpost.example',
      { start: 6, end: 29 },
      'link',
    );
    expect(urlSelected.text).toBe('Visit [link](https://outpost.example)');
    expect(urlSelected.selection).toEqual({ start: 7, end: 11 });
  });

  it('handles out-of-bounds and reversed selections safely', () => {
    const reversed = applyMarkdownFormat(
      'hello world',
      { start: 11, end: 6 },
      'italic',
    );
    expect(reversed.text).toBe('hello _world_');
    expect(reversed.selection).toEqual({ start: 7, end: 12 });
  });

  it('does not corrupt text when applying a line prefix at offset 0 on a leading newline', () => {
    const res = applyMarkdownFormat('\nhello', { start: 0, end: 0 }, 'heading');
    expect(res.text).toBe('## \nhello');
    expect(res.selection).toEqual({ start: 3, end: 3 });
  });
});

describe('deriveNotePreview', () => {
  it('skips top-level heading and strips Markdown punctuation', () => {
    const preview = deriveNotePreview(
      '# Note Title\n\n## Section\n**Bold** and `inline` notes.',
    );
    expect(preview).toBe('Section Bold and inline notes.');
  });

  it('returns calm fallback text for empty notes', () => {
    expect(deriveNotePreview('   \n  ')).toBe('Empty note — tap to start writing.');
  });
});

describe('computeFormattingBarOpenedOffset', () => {
  it('compensates for bottom tab bar and safe area on upright phones (iOS and Android)', () => {
    expect(
      computeFormattingBarOpenedOffset({
        navigationMode: 'bottom-tabs',
        bottomSafeAreaInset: 34,
        workSurfaceMargin: 0,
        platformOs: 'ios',
      }),
    ).toBe(85);

    expect(
      computeFormattingBarOpenedOffset({
        navigationMode: 'bottom-tabs',
        bottomSafeAreaInset: 0,
        workSurfaceMargin: 0,
        platformOs: 'ios',
      }),
    ).toBe(65);

    // Android 3-button nav (48dp) never subtracts from bottomSafeAreaInset.
    expect(
      computeFormattingBarOpenedOffset({
        navigationMode: 'bottom-tabs',
        bottomSafeAreaInset: 48,
        workSurfaceMargin: 0,
        platformOs: 'android',
      }),
    ).toBe(111);
  });

  it('returns zero on sideways phones and workSurfaceMargin on tablets', () => {
    expect(
      computeFormattingBarOpenedOffset({
        navigationMode: 'sideways-strip',
        bottomSafeAreaInset: 21,
        workSurfaceMargin: 0,
      }),
    ).toBe(0);

    expect(
      computeFormattingBarOpenedOffset({
        navigationMode: 'rail',
        bottomSafeAreaInset: 20,
        workSurfaceMargin: 12,
      }),
    ).toBe(12);

    expect(
      computeFormattingBarOpenedOffset({
        navigationMode: 'rail',
        bottomSafeAreaInset: 20,
        workSurfaceMargin: 0,
      }),
    ).toBe(0);
  });
});
