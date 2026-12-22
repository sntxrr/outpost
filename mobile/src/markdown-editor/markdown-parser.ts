import { decodeHtmlEntities, unescapeMarkdown } from '@outpost/notes-editor-core/text';

export type NativeMarkdownInlineNode =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'bold'; readonly children: readonly NativeMarkdownInlineNode[] }
  | { readonly kind: 'italic'; readonly children: readonly NativeMarkdownInlineNode[] }
  | { readonly kind: 'strike'; readonly children: readonly NativeMarkdownInlineNode[] }
  | { readonly kind: 'highlight'; readonly children: readonly NativeMarkdownInlineNode[] }
  | { readonly kind: 'code'; readonly text: string }
  | { readonly kind: 'noteLink'; readonly target: string; readonly label: string; readonly alias?: string }
  | { readonly kind: 'taskLink'; readonly ref: string; readonly label: string; readonly alias?: string }
  | { readonly kind: 'externalLink'; readonly href: string; readonly label: string }
  | { readonly kind: 'tag'; readonly tag: string };

export type NativeMarkdownBlock =
  | { readonly kind: 'heading'; readonly level: 1 | 2 | 3 | 4 | 5 | 6; readonly children: readonly NativeMarkdownInlineNode[]; readonly lineIndex: number }
  | { readonly kind: 'paragraph'; readonly children: readonly NativeMarkdownInlineNode[]; readonly lineIndex: number }
  | { readonly kind: 'bullet'; readonly depth: number; readonly children: readonly NativeMarkdownInlineNode[]; readonly lineIndex: number }
  | { readonly kind: 'ordered'; readonly depth: number; readonly ordinal: string; readonly children: readonly NativeMarkdownInlineNode[]; readonly lineIndex: number }
  | { readonly kind: 'checkbox'; readonly depth: number; readonly checked: boolean; readonly children: readonly NativeMarkdownInlineNode[]; readonly lineIndex: number }
  | { readonly kind: 'blockquote'; readonly depth: number; readonly children: readonly NativeMarkdownInlineNode[]; readonly lineIndex: number }
  | { readonly kind: 'codeBlock'; readonly language: string; readonly code: string; readonly lineIndex: number }
  | { readonly kind: 'hr'; readonly lineIndex: number }
  /** A run of blank lines between blocks, shown as that many empty lines (like the editor). */
  | { readonly kind: 'blank'; readonly lines: number; readonly lineIndex: number };

const ASCII_CONTROL_RE = /[\u0000-\u001F\u007F]/;
const HTTP_SCHEME_RE = /^https?:\/\/[^/\s?#]/i;
const WEBCAL_SCHEME_RE = /^webcals?:\/\/[^/\s?#]/i;
const MAILTO_SCHEME_RE = /^mailto:[^\s<>?#]+/i;
const MAILTO_RECIPIENT_RE = /^[^\s@<>]+@[^\s@<>]+$/;
const TASK_REF_RE = /^t-0*([1-9]\d*)$/i;

/**
 * Validates external URLs strictly to `http:`, `https:`, `webcal:`, `webcals:`, or `mailto:`.
 * Mirrors `@outpost/notes-editor-core`'s `parseSafeExternalURL` without pulling
 * CodeMirror into the native React Native bundle.
 */
export function parseSafeNativeExternalUrl(raw: string): string | null {
  if (!raw || ASCII_CONTROL_RE.test(raw)) return null;
  let candidate = raw.trim();
  if (candidate.startsWith('<') && candidate.endsWith('>')) {
    candidate = candidate.slice(1, -1).trim();
  }
  if (!candidate || candidate.includes('<') || candidate.includes('>') || ASCII_CONTROL_RE.test(candidate)) {
    return null;
  }
  candidate = unescapeMarkdown(candidate);
  if (!candidate || ASCII_CONTROL_RE.test(candidate)) return null;
  if (candidate.includes('&')) {
    candidate = decodeHtmlEntities(candidate);
    if (!candidate || ASCII_CONTROL_RE.test(candidate)) return null;
  }
  const isHttp = HTTP_SCHEME_RE.test(candidate);
  const isWebcal = !isHttp && WEBCAL_SCHEME_RE.test(candidate);
  const isMailto = !isHttp && !isWebcal && MAILTO_SCHEME_RE.test(candidate);
  if (!isHttp && !isWebcal && !isMailto) return null;
  try {
    if (isWebcal) {
      const schemeMatch = /^(webcals?):\/\//i.exec(candidate);
      if (!schemeMatch) return null;
      const scheme = schemeMatch[1]!.toLowerCase();
      const parsed = new URL(candidate.replace(/^webcals?:\/\//i, 'https://'));
      if (!parsed.hostname) return null;
      return `${scheme}://${parsed.href.slice('https://'.length)}`;
    }
    const parsed = new URL(candidate);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.hostname ? parsed.href : null;
    }
    if (parsed.protocol === 'mailto:') {
      if (!parsed.pathname) return null;
      const recipients = parsed.pathname.split(',').map((entry) => entry.trim());
      if (recipients.length === 0 || recipients.some((entry) => !MAILTO_RECIPIENT_RE.test(entry))) {
        return null;
      }
      return parsed.href;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Parses a wikilink target into a canonical `T-` ref (`t-1` -> `T-01`, `T-12|Label` -> `T-12`),
 * or returns null when it is a Note wikilink.
 */
export function parseNativeTaskWikilinkRef(target: string): string | null {
  const withoutLabel = target.split('|', 1)[0] ?? '';
  const withoutHeading = withoutLabel.split('#', 1)[0] ?? '';
  const match = TASK_REF_RE.exec(withoutHeading.trim());
  if (!match) return null;
  const num = Number(match[1]);
  if (!Number.isSafeInteger(num) || num <= 0) return null;
  return num < 10 ? `T-0${num}` : `T-${num}`;
}

function measureIndentDepth(leadingSpaces: string): number {
  let columns = 0;
  for (let i = 0; i < leadingSpaces.length; i += 1) {
    columns += leadingSpaces[i] === '\t' ? 2 : 1;
  }
  return Math.min(4, Math.floor(columns / 2));
}

const CHECKBOX_LINE_RE = /^([ \t]*)([-*+])[ \t]+\[([ xX])\](?:[ \t]+(.*))?$/;
const CHECKBOX_TOGGLE_RE = /^([ \t]*[-*+][ \t]+\[)([ xX])(\](?:[ \t].*)?)(\r?)$/;
const BULLET_LINE_RE = /^([ \t]*)([-*+])[ \t]+(.*)$/;
const ORDERED_LINE_RE = /^([ \t]*)(\d+[.)])[ \t]+(.*)$/;
const HEADING_LINE_RE = /^[ \t]{0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+[ \t]*)?$/;
const FENCE_LINE_RE = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*([^\s`~]*)[ \t]*$/;
const HR_LINE_RE = /^[ \t]{0,3}(?:(\*[ \t]*){3,}|(-[ \t]*){3,}|(_[ \t]*){3,})$/;
const QUOTE_LINE_RE = /^[ \t]{0,3}((?:>[ \t]?)+)(.*)$/;

/**
 * Toggles the Markdown checkbox `[ ]` <-> `[x]` at `lineIndex` while preserving
 * mixed CRLF/LF line endings, exact list prefix/spacing, and every other line
 * byte-for-byte untouched.
 */
export function toggleChecklistAtLine(markdown: string, lineIndex: number): string {
  const lines = markdown.split('\n');
  const current = lines[lineIndex];
  if (current === undefined) return markdown;
  const match = CHECKBOX_TOGGLE_RE.exec(current);
  if (!match) return markdown;
  const prefix = match[1] ?? '';
  const state = match[2] ?? ' ';
  const suffix = match[3] ?? '';
  const trailingCr = match[4] ?? '';
  const nextMark = state.toLowerCase() === 'x' ? ' ' : 'x';
  lines[lineIndex] = `${prefix}${nextMark}${suffix}${trailingCr}`;
  return lines.join('\n');
}

/**
 * Extracts readable plain text from parsed inline Markdown nodes (used for
 * screen-reader labels on interactive checklist items).
 */
export function flattenNativeInlineText(nodes: readonly NativeMarkdownInlineNode[]): string {
  let out = '';
  for (const node of nodes) {
    switch (node.kind) {
      case 'text':
      case 'code':
        out += node.text;
        break;
      case 'bold':
      case 'italic':
      case 'strike':
      case 'highlight':
        out += flattenNativeInlineText(node.children);
        break;
      case 'noteLink':
      case 'taskLink':
      case 'externalLink':
        out += node.label;
        break;
      case 'tag':
        out += `#${node.tag}`;
        break;
    }
  }
  return out.trim();
}

const INLINE_TOKEN_SOURCE =
  '(`+[^`]+`+)|(\\[\\[[^\\]\\n]+\\]\\])|(\\[[^\\]\\n]+\\]\\((?:[^()\\n]+|\\([^()\\n]*\\))+\\))|(\\*\\*[^*\\n]+?\\*\\*|(?:^|[^\\w])__[^_\\n]+?__(?=$|[^\\w]))|(~~[^~\\n]+?~~)|(==[^=\\n]+?==)|(\\*[^*\\n]+?\\*|(?:^|[^\\w])_[^_\\n]+?_(?=$|[^\\w]))|(https?:\\/\\/[^\\s<>"\'`]+|mailto:[^\\s<>"\'`]+)|((?:^|[\\s([{\'" ])#[a-zA-Z0-9/_-]*[a-zA-Z][a-zA-Z0-9/_-]*)';

const TRAILING_URL_PUNCT_RE = /[.,;:!?'"”’»]+$/;

export function parseInlineMarkdown(text: string): NativeMarkdownInlineNode[] {
  if (!text) return [];
  const nodes: NativeMarkdownInlineNode[] = [];
  let lastIndex = 0;

  // Allocate a fresh RegExp per invocation so recursive calls for nested
  // bold/italic/strike/highlight never clobber the caller's `lastIndex`.
  const tokenRe = new RegExp(INLINE_TOKEN_SOURCE, 'g');
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(text)) !== null) {
    const full = match[0];
    let matchStart = match.index;
    const matchEnd = matchStart + full.length;

    // Handle leading boundary character captured by underscore emphasis or inline tag groups.
    let tokenText = full;
    const hasLeadingBoundary =
      (Boolean(match[4]) && !full.startsWith('*') && !full.startsWith('_')) ||
      (Boolean(match[7]) && !full.startsWith('*') && !full.startsWith('_')) ||
      (Boolean(match[9]) && !full.startsWith('#'));

    if (hasLeadingBoundary) {
      const leadingChar = full[0] ?? '';
      if (matchStart >= lastIndex) {
        const prefix = text.slice(lastIndex, matchStart) + leadingChar;
        if (prefix) nodes.push({ kind: 'text', text: prefix });
      }
      matchStart += 1;
      tokenText = full.slice(1);
    } else if (matchStart > lastIndex) {
      nodes.push({ kind: 'text', text: text.slice(lastIndex, matchStart) });
    }

    if (match[1]) {
      // Inline code
      const tickMatch = /^(`+)([\s\S]*?)\1$/.exec(tokenText);
      const codeBody = tickMatch ? (tickMatch[2] ?? '').trim() : tokenText.slice(1, -1);
      nodes.push({ kind: 'code', text: codeBody });
    } else if (match[2]) {
      // [[Note]] or [[T-12|Alias]]
      const inner = tokenText.slice(2, -2);
      const pipeIdx = inner.indexOf('|');
      const rawTarget = (pipeIdx >= 0 ? inner.slice(0, pipeIdx) : inner).trim();
      const alias = pipeIdx >= 0 ? inner.slice(pipeIdx + 1).trim() : undefined;
      const taskRef = parseNativeTaskWikilinkRef(rawTarget);
      if (taskRef) {
        nodes.push({
          kind: 'taskLink',
          ref: taskRef,
          label: alias || taskRef,
          ...(alias ? { alias } : {}),
        });
      } else {
        const label = alias || rawTarget.split('/').pop() || rawTarget;
        nodes.push({
          kind: 'noteLink',
          target: rawTarget,
          label,
          ...(alias ? { alias } : {}),
        });
      }
    } else if (match[3]) {
      // [label](url) with balanced single-level parentheses
      const linkMatch = /^\[([^\]\n]+)\]\(((?:[^()\n]+|\([^()\n]*\))+)\)$/.exec(tokenText);
      if (linkMatch) {
        const label = linkMatch[1] ?? '';
        const rawDest = (linkMatch[2] ?? '').trim().split(/\s+/, 1)[0] ?? '';
        const safeHref = parseSafeNativeExternalUrl(rawDest);
        if (safeHref) {
          nodes.push({ kind: 'externalLink', href: safeHref, label });
        } else {
          // Reject unsafe URL schemes (e.g. javascript:, data:) as inert plain text.
          nodes.push({ kind: 'text', text: label });
        }
      } else {
        nodes.push({ kind: 'text', text: tokenText });
      }
    } else if (match[4]) {
      nodes.push({ kind: 'bold', children: parseInlineMarkdown(tokenText.slice(2, -2)) });
    } else if (match[5]) {
      nodes.push({ kind: 'strike', children: parseInlineMarkdown(tokenText.slice(2, -2)) });
    } else if (match[6]) {
      nodes.push({ kind: 'highlight', children: parseInlineMarkdown(tokenText.slice(2, -2)) });
    } else if (match[7]) {
      nodes.push({ kind: 'italic', children: parseInlineMarkdown(tokenText.slice(1, -1)) });
    } else if (match[8]) {
      const trimmedUrl = tokenText.replace(TRAILING_URL_PUNCT_RE, '');
      const trailing = tokenText.slice(trimmedUrl.length);
      const safeHref = parseSafeNativeExternalUrl(trimmedUrl);
      if (safeHref) {
        nodes.push({ kind: 'externalLink', href: safeHref, label: trimmedUrl });
      } else {
        nodes.push({ kind: 'text', text: trimmedUrl });
      }
      if (trailing) {
        nodes.push({ kind: 'text', text: trailing });
      }
    } else if (match[9]) {
      nodes.push({ kind: 'tag', tag: tokenText.slice(1) });
    }

    lastIndex = matchEnd;
  }

  if (lastIndex < text.length) {
    nodes.push({ kind: 'text', text: text.slice(lastIndex) });
  }
  return nodes;
}

export function parseNativeMarkdownBlocks(markdown: string): NativeMarkdownBlock[] {
  if (!markdown.trim()) return [];
  const normalized = markdown.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  const blocks: NativeMarkdownBlock[] = [];

  let i = 0;
  let blankStart = -1;
  while (i < lines.length) {
    const line = lines[i] ?? '';
    if (!line.trim()) {
      if (blankStart < 0) blankStart = i;
      i += 1;
      continue;
    }
    // Blank lines between blocks keep their space; leading and trailing ones add none.
    if (blankStart >= 0 && blocks.length > 0) {
      blocks.push({ kind: 'blank', lines: i - blankStart, lineIndex: blankStart });
    }
    blankStart = -1;

    // Fenced code block
    const fenceMatch = FENCE_LINE_RE.exec(line);
    if (fenceMatch) {
      const fenceChars = fenceMatch[1] ?? '```';
      const fenceChar = fenceChars[0] ?? '`';
      const language = fenceMatch[2] ?? '';
      const startLine = i;
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length) {
        const candidate = lines[i] ?? '';
        if (
          new RegExp(`^[ \\t]{0,3}${fenceChar}{${fenceChars.length},}[ \\t]*$`).test(candidate)
        ) {
          i += 1;
          break;
        }
        codeLines.push(candidate);
        i += 1;
      }
      blocks.push({
        kind: 'codeBlock',
        language,
        code: codeLines.join('\n'),
        lineIndex: startLine,
      });
      continue;
    }

    // Horizontal rule
    if (HR_LINE_RE.test(line)) {
      blocks.push({ kind: 'hr', lineIndex: i });
      i += 1;
      continue;
    }

    // Heading
    const headingMatch = HEADING_LINE_RE.exec(line);
    if (headingMatch) {
      const level = Math.min(6, Math.max(1, (headingMatch[1] ?? '#').length)) as 1 | 2 | 3 | 4 | 5 | 6;
      blocks.push({
        kind: 'heading',
        level,
        children: parseInlineMarkdown(headingMatch[2] ?? ''),
        lineIndex: i,
      });
      i += 1;
      continue;
    }

    // Checklist item
    const checkboxMatch = CHECKBOX_LINE_RE.exec(line);
    if (checkboxMatch) {
      blocks.push({
        kind: 'checkbox',
        depth: measureIndentDepth(checkboxMatch[1] ?? ''),
        checked: (checkboxMatch[3] ?? ' ').toLowerCase() === 'x',
        children: parseInlineMarkdown(checkboxMatch[4] ?? ''),
        lineIndex: i,
      });
      i += 1;
      continue;
    }

    // Unordered bullet
    const bulletMatch = BULLET_LINE_RE.exec(line);
    if (bulletMatch) {
      blocks.push({
        kind: 'bullet',
        depth: measureIndentDepth(bulletMatch[1] ?? ''),
        children: parseInlineMarkdown(bulletMatch[3] ?? ''),
        lineIndex: i,
      });
      i += 1;
      continue;
    }

    // Ordered list item
    const orderedMatch = ORDERED_LINE_RE.exec(line);
    if (orderedMatch) {
      blocks.push({
        kind: 'ordered',
        depth: measureIndentDepth(orderedMatch[1] ?? ''),
        ordinal: orderedMatch[2] ?? '1.',
        children: parseInlineMarkdown(orderedMatch[3] ?? ''),
        lineIndex: i,
      });
      i += 1;
      continue;
    }

    // Blockquote
    const quoteMatch = QUOTE_LINE_RE.exec(line);
    if (quoteMatch) {
      const markers = (quoteMatch[1] ?? '>').match(/>/g)?.length ?? 1;
      blocks.push({
        kind: 'blockquote',
        depth: Math.min(4, markers),
        children: parseInlineMarkdown((quoteMatch[2] ?? '').trim()),
        lineIndex: i,
      });
      i += 1;
      continue;
    }

    // Paragraph (join consecutive plain lines until blank line or structural block)
    const paraStart = i;
    const paraLines: string[] = [line];
    i += 1;
    while (i < lines.length) {
      const next = lines[i] ?? '';
      if (
        !next.trim() ||
        FENCE_LINE_RE.test(next) ||
        HR_LINE_RE.test(next) ||
        HEADING_LINE_RE.test(next) ||
        CHECKBOX_LINE_RE.test(next) ||
        BULLET_LINE_RE.test(next) ||
        ORDERED_LINE_RE.test(next) ||
        QUOTE_LINE_RE.test(next)
      ) {
        break;
      }
      paraLines.push(next);
      i += 1;
    }
    blocks.push({
      kind: 'paragraph',
      children: parseInlineMarkdown(paraLines.join('\n')),
      lineIndex: paraStart,
    });
  }

  return blocks;
}
