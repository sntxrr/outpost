export const GATE2_WEB_DRAFT_IMAGE_CANONICAL_SRC =
  '/api/v1/mail/drafts/drf_gate2demo01/attachments/att_webhero01';

export const GATE2_WEB_DRAFT_IMAGE_ALT = 'Quarterly architecture diagram';

// Spec-valid 64x40 PNG preview encoded as a data URL (zero external network).
// Rendered in the DOM composer NodeView while ProseMirror preserves the canonical
// `/api/v1/mail/drafts/...` src in `node.attrs.src` and `editor.getHTML()`.
export const GATE2_SAMPLE_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAAAoCAIAAADBrGu+AAAAWUlEQVR4nO3PUQkAIBTAwFfGZMa3hCH8OITBAtxm7fN1wwUNaEEDWtCAFjSgBQ1oQQNa0IAWNKAFDWhBA1rQgBY0oAUNaEEDWtCAFjSgBQ1oQQNa0IAWPHYBCC9+07liZxQAAAAASUVORK5CYII=';

// Spec-valid second 64x40 PNG preview used when testing local photo insert + resize.
export const GATE2_INSERTED_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAAAoCAIAAADBrGu+AAAAWUlEQVR4nO3PUQkAIBTAwBfBysaynSH8OITBAtxmnf11wwUNaEEDWtCAFjSgBQ1oQQNa0IAWNKAFDWhBA1rQgBY0oAUNaEEDWtCAFjSgBQ1oQQNa0IAWPHYB6ATktcjJmisAAAAASUVORK5CYII=';

/**
 * Realistic web-authored Tiptap v3 draft exercising every Gate 2 Check 2 & 3 construct:
 * - Headings H1, H2, H3
 * - Bold, italic, underline, strike, inline code, links
 * - Nested <ul> inside <ul>, nested <ol> inside <ol>, mixed <ul> inside <ol> and <ol> inside <ul>
 * - Nested <blockquote>
 * - <hr>
 * - <pre><code> code block
 * - Existing web draft inline cid: image (canonical src + width + alt)
 * - <div data-signature=""> block
 */
export const TIPTAP_GATE2_SAMPLE_DRAFT = [
  '<h1>Q4 Release Plan</h1>',
  '<h2>Executive Summary</h2>',
  '<h3>Key Milestones</h3>',
  '<p>Please review <strong>bold</strong>, <em>italic</em>, <u>underline</u>, <s>strike</s>, <code>inline_code()</code>, and <a target="_blank" rel="noopener noreferrer nofollow" href="https://outpost.example/plan">the rollout doc</a>.</p>',
  '<ul>',
  '<li><p>Top bullet A</p><ul><li><p>Nested bullet A.1</p><ol><li><p>Mixed ordered A.1.1</p></li><li><p>Mixed ordered A.1.2</p></li></ol></li><li><p>Nested bullet A.2</p></li></ul></li>',
  '<li><p>Top bullet B</p></li>',
  '</ul>',
  '<ol>',
  '<li><p>First numbered step</p><ol><li><p>Sub-step 1.a</p></li><li><p>Sub-step 1.b</p></li></ol></li>',
  '<li><p>Second numbered step</p><ul><li><p>Mixed bullet 2.1</p></li></ul></li>',
  '</ol>',
  '<blockquote><p>Outer quoted context</p><blockquote><p>Inner nested quote</p></blockquote></blockquote>',
  '<hr>',
  '<pre><code>const mode = "tiptap-dom";</code></pre>',
  `<img class="compose-inline-image" src="${GATE2_WEB_DRAFT_IMAGE_CANONICAL_SRC}" alt="${GATE2_WEB_DRAFT_IMAGE_ALT}" width="480">`,
  '<div data-signature=""><p>Best,</p><p><strong>Alex Rivera</strong> · <a target="_blank" rel="noopener noreferrer nofollow" href="mailto:alex@outpost.example">alex@outpost.example</a></p></div>',
].join('');

export const GATE2_DEFAULT_PREVIEW_MAP: Readonly<Record<string, string>> = {
  [GATE2_WEB_DRAFT_IMAGE_CANONICAL_SRC]: GATE2_SAMPLE_PNG_DATA_URL,
};

export interface Gate2RoundTripReport {
  readonly passed: boolean;
  readonly checks: Readonly<Record<string, boolean>>;
  readonly failures: readonly string[];
}

export function evaluateGate2RoundTrip(html: string): Gate2RoundTripReport {
  const checks: Record<string, boolean> = {
    hasH1H2H3: html.includes('<h1>') && html.includes('<h2>') && html.includes('<h3>'),
    hasInlineMarks:
      html.includes('<strong>') &&
      html.includes('<em>') &&
      html.includes('<u>') &&
      html.includes('<s>') &&
      html.includes('<code>'),
    hasLink: html.includes('href="https://outpost.example/plan"'),
    hasNestedBulletList: /<ul>[\s\S]*<li>[\s\S]*<ul>[\s\S]*<li>/u.test(html),
    hasNestedOrderedList: /<ol>[\s\S]*<li>[\s\S]*<ol>[\s\S]*<li>/u.test(html),
    hasMixedLists:
      /<ul>[\s\S]*<ol>[\s\S]*<li>/u.test(html) && /<ol>[\s\S]*<ul>[\s\S]*<li>/u.test(html),
    hasNestedBlockquote: /<blockquote>[\s\S]*<blockquote>/u.test(html),
    hasHorizontalRule: /<hr\s*\/?>/u.test(html),
    hasCodeBlock: html.includes('<pre><code>'),
    hasSignatureDiv: html.includes('<div data-signature="">'),
    hasCanonicalInlineImage:
      html.includes(`src="${GATE2_WEB_DRAFT_IMAGE_CANONICAL_SRC}"`) &&
      html.includes(`alt="${GATE2_WEB_DRAFT_IMAGE_ALT}"`),
    hasZeroLocalLeaks: !/src="(?:file:|data:|blob:|content:)/iu.test(html),
  };

  const failures = Object.entries(checks)
    .filter(([, ok]) => !ok)
    .map(([key]) => key);

  return {
    passed: failures.length === 0,
    checks,
    failures,
  };
}
