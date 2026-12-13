import { Compartment, EditorSelection } from '@codemirror/state';
import { syntaxTree } from '@codemirror/language';
import { describe, expect, it } from 'vitest';
import {
  createMarkdownEditorState,
  createRawExtension,
  createStyledExtension,
  serializeEditorDoc,
} from './editor-buffer';
import {
  MAX_TAG_BYTES,
  PRECEDING_FORBIDDEN_RE,
  TAG_CHAR_RE,
  matchInlineTagAt,
  normalizeCanonicalTag,
  tokenizeInlineTags,
} from './inline-tags';
import { frontmatterEnd } from './obsidian-syntax';
import { notePreviewText, notePreviewTokens } from './preview-text';
import { formatSelection } from './styled-actions';
import { finishParse } from './test-parse';
import {
  PRECEDING_FORBIDDEN_RE as AUTOCOMPLETE_PRECEDING_FORBIDDEN_RE,
  TAG_CHAR_RE as AUTOCOMPLETE_TAG_CHAR_RE,
} from './tag-autocomplete';

function extractEditorTagNodes(markdown: string): { raw: string; tag: string }[] {
  const modeCompartment = new Compartment();
  const state = finishParse(
    createMarkdownEditorState({
      doc: markdown,
      mode: 'styled',
      modeCompartment,
    }),
  );
  const start = frontmatterEnd(state);
  const found: { raw: string; tag: string }[] = [];
  syntaxTree(state).iterate({
    from: start,
    enter({ name, from, to }) {
      if (to <= start || name === 'Frontmatter' || name === 'FencedCode' || name === 'CodeBlock' || name === 'ObsidianComment') {
        return false;
      }
      if (name === 'ObsidianTag') {
        const raw = state.sliceDoc(from, to);
        const tag = normalizeCanonicalTag(raw);
        if (tag) found.push({ raw, tag });
        return false;
      }
    },
  });
  return found;
}

describe('inline-tags shared helper', () => {
  it('shares the exact TAG_CHAR_RE and PRECEDING_FORBIDDEN_RE instances with tag-autocomplete', () => {
    expect(AUTOCOMPLETE_TAG_CHAR_RE).toBe(TAG_CHAR_RE);
    expect(AUTOCOMPLETE_PRECEDING_FORBIDDEN_RE).toBe(PRECEDING_FORBIDDEN_RE);
  });

  const directMatchCases: { name: string; input: string; expected: string[] }[] = [
    { name: 'simple tag', input: 'Ship #launch soon', expected: ['launch'] },
    { name: 'nested hierarchical tag', input: 'Track #work/q2/goals today', expected: ['work/q2/goals'] },
    { name: 'underscores, hyphens, and mixed digits', input: '#v2_alpha-1 #2026-q2 #_123', expected: ['v2_alpha-1', '2026-q2', '_123'] },
    { name: 'unicode letters, marks, and Go case folding', input: '#Straße #Café #日本語', expected: ['strasse', 'café', '日本語'] },
    { name: 'punctuation wrappers', input: '(#one), [#two], "#three", **#four**.', expected: ['one', 'two', 'three', 'four'] },
    { name: 'numeric-only tags excluded (matches Go notemeta)', input: 'Issue #123 and #456/789 only', expected: [] },
    { name: 'mid-word and forbidden preceding chars', input: 'word#mid 123#num foo-#dash foo_#under ##double a/#slash \\#esc', expected: [] },
    { name: 'astral unicode letter before hash', input: '𝐀#tag', expected: [] },
    { name: 'malformed slash segments', input: '#/leading #trailing/ #double//slash #', expected: [] },
    {
      name: 'URL #anchor fragments excluded (matching Go Goldmark GFM Linkify)',
      input: 'https://example.com#top https://example.com/a?#sec https://example.com/?a=1&#frag (https://example.com/?#p) www.example.com/?#w #valid',
      expected: ['valid'],
    },
    {
      name: 'closed wikilinks and non-image embeds excluded while unclosed brackets still match',
      input: 'See [[Note#sec]], [[#self]], ![[Note #heading]], ![[#self-embed]], and unclosed ![[open #real',
      expected: ['real'],
    },
    {
      name: 'max 256 UTF-8 bytes accepted, 257 bytes rejected',
      input: `#${'a'.repeat(MAX_TAG_BYTES)} #${'b'.repeat(MAX_TAG_BYTES + 1)}`,
      expected: ['a'.repeat(MAX_TAG_BYTES)],
    },
  ];

  it.each(directMatchCases)('tokenizeInlineTags: $name', ({ input, expected }) => {
    const tokens = tokenizeInlineTags(input);
    const tags = tokens.filter((t) => t.kind === 'tag').map((t) => t.tag);
    expect(tags).toEqual(expected);
    // Tokenization is always lossless on the input string.
    expect(tokens.map((t) => (t.kind === 'tag' ? t.raw : t.text)).join('')).toBe(input);
  });

  it('matchInlineTagAt rejects non-hash positions and out-of-bounds indices', () => {
    expect(matchInlineTagAt('hello #tag', 0)).toBeNull();
    expect(matchInlineTagAt('hello #tag', -1)).toBeNull();
    expect(matchInlineTagAt('hello #tag', 99)).toBeNull();
    expect(matchInlineTagAt('hello #tag', 6)).toEqual({ from: 6, to: 10, raw: '#tag', tag: 'tag' });
  });
});

describe('editor ObsidianTag parser and preview tokenizer parity', () => {
  const parityCases: { name: string; markdown: string; title?: string; expectedTags: string[] }[] = [
    {
      name: 'valid simple and nested tags',
      markdown: '# Plan\n\nShip #work/q2 and #Urgent today.\n',
      title: 'Plan',
      expectedTags: ['work/q2', 'urgent'],
    },
    {
      name: 'skips inline code spans',
      markdown: 'Use `#not-a-tag` and ``#also-code`` alongside #real-tag.',
      expectedTags: ['real-tag'],
    },
    {
      name: 'skips fenced code blocks',
      markdown: '```python\n#comment_tag\n```\n',
      expectedTags: [],
    },
    {
      name: 'skips indented code blocks',
      markdown: '    #indented_code_tag\n',
      expectedTags: [],
    },
    {
      name: 'skips YAML frontmatter (LF)',
      markdown: '---\ntags:\n  - #frontmatter\n---\n\nVisible #body-tag.\n',
      expectedTags: ['body-tag'],
    },
    {
      name: 'skips YAML frontmatter (BOM + CRLF + ellipsis closer)',
      markdown: '\uFEFF---\r\ntags: [#yaml-only]\r\n...\r\n\r\nVisible #crlf-tag.\r\n',
      expectedTags: ['crlf-tag'],
    },
    {
      name: 'skips URL #anchor in markdown links, autolinks, and bare URLs',
      markdown: 'See [Docs](https://example.com/?#anchor), <https://example.com/#frag>, and https://example.com/?q=1&#hash plus #kept.',
      expectedTags: ['kept'],
    },
    {
      name: 'skips numeric-only #123 and #123/456',
      markdown: 'Track #123 and #123/456 with #v123.',
      expectedTags: ['v123'],
    },
    {
      name: 'skips mid-word # and escaped \\#',
      markdown: 'Not word#mid, not foo-#bar, not \\#escaped, yes #real.',
      expectedTags: ['real'],
    },
    {
      name: 'skips wikilinks, image embeds, and non-image heading embeds',
      markdown: 'Read [[Note#section]], [[#self]], ![[Note #heading]], ![[#self-embed]], and ![[img.png]] with #real-tag.',
      expectedTags: ['real-tag'],
    },
    {
      name: 'matches tag after unclosed embed bracket (matches Go parse.go)',
      markdown: 'Unclosed ![[draft #real-tag stays a tag.',
      expectedTags: ['real-tag'],
    },
    {
      name: 'skips Obsidian comments',
      markdown: 'Visible %% #hidden-tag %% and #shown-tag.',
      expectedTags: ['shown-tag'],
    },
    {
      name: 'matches tags inside emphasis, checklists, blockquotes, and headings',
      markdown: '- [ ] **#alpha** and *#beta/one*\n',
      expectedTags: ['alpha', 'beta/one'],
    },
    {
      name: 'preserves underscores inside tags instead of splitting into emphasis',
      markdown: 'Check #foo_bar_baz today.',
      expectedTags: ['foo_bar_baz'],
    },
  ];

  it.each(parityCases)('agrees between editor AST and preview tokens: $name', ({ markdown, title, expectedTags }) => {
    const editorTags = extractEditorTagNodes(markdown).map((item) => item.tag);
    const previewTags = notePreviewTokens(markdown, title)
      .filter((token) => token.kind === 'tag')
      .map((token) => token.tag);

    expect(editorTags).toEqual(expectedTags);
    expect(previewTags).toEqual(expectedTags);
  });

  it('preserves 100% lossless byte-for-byte Markdown round-tripping with ObsidianTag and editing commands', () => {
    const original = '\uFEFF---\r\ntitle: "Release" # keep yaml comment\r\n---\r\n\r\nShip #work/q2 with #foo_bar_baz and `#code`.\r\n';
    const modeCompartment = new Compartment();
    let state = finishParse(
      createMarkdownEditorState({
        doc: original,
        mode: 'styled',
        modeCompartment,
      }),
    );

    expect(serializeEditorDoc(state)).toBe(original);

    // Toggle Raw -> Styled and verify exact bytes survive.
    state = state.update({ effects: modeCompartment.reconfigure(createRawExtension()) }).state;
    expect(serializeEditorDoc(state)).toBe(original);
    state = state.update({ effects: modeCompartment.reconfigure(createStyledExtension()) }).state;
    expect(serializeEditorDoc(state)).toBe(original);

    // Format a #tag with bold and toggle it back off: exact original bytes restored.
    const docText = state.doc.toString();
    const tagStart = docText.indexOf('#work/q2');
    const tagEnd = tagStart + '#work/q2'.length;
    state = state.update({ selection: EditorSelection.range(tagStart, tagEnd) }).state;
    const boldOn = formatSelection('bold')({
      state,
      dispatch: (tr) => {
        state = tr.state;
      },
    });
    expect(boldOn).toBe(true);
    expect(serializeEditorDoc(state)).toBe(original.replace('#work/q2', '**#work/q2**'));

    state = finishParse(state);
    const boldOff = formatSelection('bold')({
      state,
      dispatch: (tr) => {
        state = tr.state;
      },
    });
    expect(boldOff).toBe(true);
    expect(serializeEditorDoc(state)).toBe(original);
  });

  it('truncates long previews without emitting partial broken tag pills', () => {
    const prefix = 'a'.repeat(156) + ' ';
    const markdown = `${prefix}#longtagname trailing`;
    const tokens = notePreviewTokens(markdown);
    expect(notePreviewText(markdown)).toBe(`${prefix}#lo…`);
    expect(tokens.filter((t) => t.kind === 'tag')).toEqual([]);

    const fitPrefix = 'a'.repeat(154) + ' ';
    const fitMarkdown = `${fitPrefix}#work extra words`;
    const fitTokens = notePreviewTokens(fitMarkdown);
    expect(notePreviewText(fitMarkdown)).toBe(`${fitPrefix}#work…`);
    expect(fitTokens).toEqual([
      { kind: 'text', text: fitPrefix },
      { kind: 'tag', raw: '#work', tag: 'work' },
      { kind: 'text', text: '…' },
    ]);
  });
});
