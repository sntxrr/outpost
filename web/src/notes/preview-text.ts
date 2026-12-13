import { GFM, parser } from '@lezer/markdown';
import { frontmatterRange } from './frontmatter';
import { normalizeCanonicalTag, type InlineTagToken } from './inline-tags';
import { obsidianSyntax } from './obsidian-syntax';

const previewParser = parser.configure([GFM, obsidianSyntax]);
type SyntaxNode = ReturnType<typeof previewParser.parse>['topNode'];

const maxPreviewLength = 160;

const skippedInlineNodes = new Set([
  'CodeMark',
  'Comment',
  'EmphasisMark',
  'HeaderMark',
  'HTMLTag',
  'LinkLabel',
  'LinkMark',
  'LinkTitle',
  'ListMark',
  'ObsidianComment',
  'ObsidianEmbed',
  'ObsidianHighlightMark',
  'QuoteMark',
  'StrikethroughMark',
  'TaskMarker',
]);

const headingNodes = new Set([
  'ATXHeading1',
  'ATXHeading2',
  'ATXHeading3',
  'ATXHeading4',
  'ATXHeading5',
  'ATXHeading6',
  'SetextHeading1',
  'SetextHeading2',
]);

function normalizeTitle(value: string): string {
  return value.replace(/\s+/gu, ' ').trim().toLowerCase();
}

function pushTextToken(tokens: InlineTagToken[], text: string) {
  if (!text) return;
  const previous = tokens[tokens.length - 1];
  if (previous?.kind === 'text') {
    previous.text += text;
  } else {
    tokens.push({ kind: 'text', text });
  }
}

function appendTokens(target: InlineTagToken[], source: readonly InlineTagToken[]) {
  for (const token of source) {
    if (token.kind === 'text') {
      pushTextToken(target, token.text);
    } else {
      target.push(token);
    }
  }
}

function tokensLength(tokens: readonly InlineTagToken[]): number {
  let total = 0;
  for (const token of tokens) {
    total += token.kind === 'tag' ? token.raw.length : token.text.length;
  }
  return total;
}

export function previewTokensToText(tokens: readonly InlineTagToken[]): string {
  let out = '';
  for (const token of tokens) {
    out += token.kind === 'tag' ? token.raw : token.text;
  }
  return out;
}

function normalizeInlineTokens(rawTokens: readonly InlineTagToken[]): InlineTagToken[] {
  const collapsed: InlineTagToken[] = [];
  for (const token of rawTokens) {
    if (token.kind === 'text') {
      pushTextToken(collapsed, token.text);
    } else {
      collapsed.push(token);
    }
  }

  const normalized: InlineTagToken[] = [];
  for (const token of collapsed) {
    if (token.kind === 'text') {
      const text = token.text.replace(/\s+/gu, ' ');
      if (text) pushTextToken(normalized, text);
    } else {
      normalized.push(token);
    }
  }

  while (normalized.length > 0) {
    const first = normalized[0]!;
    if (first.kind !== 'text') break;
    const trimmed = first.text.trimStart();
    if (trimmed) {
      normalized[0] = { kind: 'text', text: trimmed };
      break;
    }
    normalized.shift();
  }

  while (normalized.length > 0) {
    const last = normalized[normalized.length - 1]!;
    if (last.kind !== 'text') break;
    const trimmed = last.text.trimEnd();
    if (trimmed) {
      normalized[normalized.length - 1] = { kind: 'text', text: trimmed };
      break;
    }
    normalized.pop();
  }

  return normalized;
}

function truncatePreviewTokens(tokens: readonly InlineTagToken[]): InlineTagToken[] {
  if (tokensLength(tokens) <= maxPreviewLength) return [...tokens];

  const out: InlineTagToken[] = [];
  let remaining = maxPreviewLength;

  for (const token of tokens) {
    if (remaining <= 0) break;
    const text = token.kind === 'tag' ? token.raw : token.text;
    if (text.length <= remaining) {
      if (token.kind === 'text') {
        pushTextToken(out, token.text);
      } else {
        out.push(token);
      }
      remaining -= text.length;
      continue;
    }

    // A tag truncated mid-token becomes plain text so previews never render a partial tag pill.
    const clipped = text.slice(0, remaining).replace(/[\uD800-\uDBFF]$/u, '');
    pushTextToken(out, clipped);
    remaining = 0;
  }

  while (out.length > 0) {
    const last = out[out.length - 1]!;
    if (last.kind !== 'text') break;
    const trimmed = last.text.trimEnd();
    if (trimmed) {
      out[out.length - 1] = { kind: 'text', text: trimmed };
      break;
    }
    out.pop();
  }

  pushTextToken(out, '…');
  return out;
}

function stripFrontmatter(markdown: string): string | null {
  const text = markdown.replace(/^\uFEFF/, '');
  if (/^---\r?\n/.test(text)) {
    const range = frontmatterRange(text);
    if (!range) return null;
    return text.slice(range.bodyFrom);
  }
  return text;
}

function wikilinkDisplayText(raw: string): string {
  const inner = raw.slice(2, -2);
  const bar = inner.indexOf('|');
  return (bar < 0 ? inner : inner.slice(bar + 1).trim() || inner.slice(0, bar)).trim();
}

function extractInlineRangeTokens(
  body: string,
  node: SyntaxNode,
  from: number,
  to: number,
): InlineTagToken[] {
  let position = from;
  const tokens: InlineTagToken[] = [];

  node.cursor().iterate((part) => {
    if (part.from === node.from && part.to === node.to && part.name === node.name) return;
    if (part.to <= position) return false;
    if (part.from >= to) return false;
    if (part.from < position) return;

    if (part.name === 'Link' || part.name === 'Image') {
      pushTextToken(tokens, body.slice(position, part.from));
      let labelFrom = part.from;
      let labelTo = Math.min(part.to, to);
      const first = part.node.firstChild;
      if (first?.name === 'LinkMark') labelFrom = first.to;
      for (let child = first?.nextSibling ?? null; child; child = child.nextSibling) {
        if (child.name === 'LinkMark' && body.slice(child.from, child.to) === ']') {
          labelTo = Math.min(child.from, to);
          break;
        }
      }
      if (labelTo > labelFrom) {
        appendTokens(tokens, extractInlineRangeTokens(body, part.node, labelFrom, labelTo));
      }
      position = Math.min(part.to, to);
      return false;
    }

    if (skippedInlineNodes.has(part.name)) {
      pushTextToken(tokens, body.slice(position, part.from));
      position = Math.min(part.to, to);
      return false;
    }

    if (part.name === 'Escape') {
      pushTextToken(tokens, body.slice(position, part.from) + body.slice(part.from + 1, Math.min(part.to, to)));
      position = Math.min(part.to, to);
      return false;
    }

    if (part.name === 'HardBreak') {
      pushTextToken(tokens, body.slice(position, part.from) + ' ');
      position = Math.min(part.to, to);
      return false;
    }

    if (part.name === 'ObsidianWikilink') {
      pushTextToken(tokens, body.slice(position, part.from) + wikilinkDisplayText(body.slice(part.from, part.to)));
      position = Math.min(part.to, to);
      return false;
    }

    if (part.name === 'ObsidianTag') {
      pushTextToken(tokens, body.slice(position, part.from));
      const raw = body.slice(part.from, Math.min(part.to, to));
      const tag = normalizeCanonicalTag(raw);
      if (tag) {
        tokens.push({ kind: 'tag', raw, tag });
      } else {
        pushTextToken(tokens, raw);
      }
      position = Math.min(part.to, to);
      return false;
    }
  });

  pushTextToken(tokens, body.slice(position, to));
  return tokens;
}

function extractInlineTokens(body: string, node: SyntaxNode, fromOffset = node.from): InlineTagToken[] {
  return normalizeInlineTokens(extractInlineRangeTokens(body, node, fromOffset, node.to));
}

function joinTokenGroups(groups: readonly InlineTagToken[][], separator: string): InlineTagToken[] {
  const out: InlineTagToken[] = [];
  for (let i = 0; i < groups.length; i++) {
    if (i > 0) pushTextToken(out, separator);
    appendTokens(out, groups[i]!);
  }
  return out;
}

function extractListTokens(body: string, listNode: SyntaxNode): InlineTagToken[] {
  const items: InlineTagToken[][] = [];
  let length = 0;

  function visitList(node: SyntaxNode) {
    for (let item = node.firstChild; item; item = item.nextSibling) {
      if (length > maxPreviewLength) return;
      if (item.name !== 'ListItem') continue;
      for (let child = item.firstChild; child; child = child.nextSibling) {
        if (length > maxPreviewLength) return;
        if (child.name === 'ListMark') continue;
        if (child.name === 'BulletList' || child.name === 'OrderedList') {
          visitList(child);
        } else {
          const tokens = extractBlockTokens(body, child);
          if (tokens.length > 0) {
            items.push(tokens);
            length += tokensLength(tokens) + 3;
          }
        }
      }
    }
  }

  visitList(listNode);
  return joinTokenGroups(items, ' · ');
}

function extractBlockquoteTokens(body: string, quoteNode: SyntaxNode): InlineTagToken[] {
  let checkedCallout = false;
  for (let child = quoteNode.firstChild; child; child = child.nextSibling) {
    if (child.name === 'QuoteMark') continue;
    if (!checkedCallout && child.name === 'Paragraph') {
      checkedCallout = true;
      const callout = /^\[![^\]]+\][+-]?[ \t]*/u.exec(body.slice(child.from, child.to));
      if (callout) {
        const tokens = extractInlineTokens(body, child, child.from + callout[0].length);
        if (tokens.length > 0) return tokens;
        continue;
      }
    }
    checkedCallout = true;
    const tokens = extractBlockTokens(body, child);
    if (tokens.length > 0) return tokens;
  }
  return [];
}

function extractTableTokens(body: string, tableNode: SyntaxNode): InlineTagToken[] {
  for (let row = tableNode.firstChild; row; row = row.nextSibling) {
    if (row.name !== 'TableHeader' && row.name !== 'TableRow') continue;
    const cells: InlineTagToken[][] = [];
    for (let cell = row.firstChild; cell; cell = cell.nextSibling) {
      if (cell.name !== 'TableCell') continue;
      const tokens = extractInlineTokens(body, cell);
      if (tokens.length > 0) cells.push(tokens);
    }
    if (cells.length > 0) return joinTokenGroups(cells, ' · ');
  }
  return [];
}

function extractFencedCodeText(body: string, codeNode: SyntaxNode): string {
  for (let child = codeNode.firstChild; child; child = child.nextSibling) {
    if (child.name === 'CodeText') {
      return body.slice(child.from, child.to).replace(/\s+/gu, ' ').trim();
    }
  }
  return '';
}

function extractBlockTokens(body: string, node: SyntaxNode): InlineTagToken[] {
  if (node.name === 'Paragraph' || node.name === 'Task' || headingNodes.has(node.name)) {
    return extractInlineTokens(body, node);
  }
  if (node.name === 'BulletList' || node.name === 'OrderedList') {
    return extractListTokens(body, node);
  }
  if (node.name === 'Blockquote') {
    return extractBlockquoteTokens(body, node);
  }
  if (node.name === 'Table') {
    return extractTableTokens(body, node);
  }
  if (node.name === 'FencedCode') {
    const text = extractFencedCodeText(body, node);
    return text ? [{ kind: 'text', text }] : [];
  }
  if (node.name === 'CodeBlock') {
    const text = body.slice(node.from, node.to).replace(/\s+/gu, ' ').trim();
    return text ? [{ kind: 'text', text }] : [];
  }
  if (node.name === 'ObsidianCommentBlock') {
    return extractInlineTokens(body, node);
  }
  if (node.name === 'HTMLBlock') {
    const text = body
      .slice(node.from, node.to)
      .replace(/<!--[\s\S]*?-->/gu, ' ')
      .replace(/<[^>]+>/gu, ' ')
      .replace(/\s+/gu, ' ')
      .trim();
    return text ? [{ kind: 'text', text }] : [];
  }
  return [];
}

/**
 * Extracts structured preview tokens (literal text + canonical inline `#tag` tokens)
 * from the first readable content block after optional YAML frontmatter and the
 * note's leading title heading. Uses the shared Obsidian Markdown parser so code
 * spans/blocks, frontmatter, URL `#anchor`s, escapes, and wikilinks never turn into pills.
 */
export function notePreviewTokens(markdown: string, title?: string): InlineTagToken[] {
  const body = stripFrontmatter(markdown);
  if (body === null || !body.trim()) return [];

  const tree = previewParser.parse(body);
  let checkedLeadingTitle = false;

  for (let child = tree.topNode.firstChild; child; child = child.nextSibling) {
    if (child.name === 'CommentBlock' || child.name === 'HorizontalRule' || child.name === 'LinkReference') {
      continue;
    }

    if (!checkedLeadingTitle && (child.name === 'ATXHeading1' || child.name === 'SetextHeading1')) {
      checkedLeadingTitle = true;
      const headingTokens = extractInlineTokens(body, child);
      const heading = previewTokensToText(headingTokens);
      if (!heading) continue;
      if (title === undefined || normalizeTitle(heading) === normalizeTitle(title)) {
        continue;
      }
      return truncatePreviewTokens(headingTokens);
    }

    const tokens = extractBlockTokens(body, child);
    if (tokens.length > 0) {
      checkedLeadingTitle = true;
      return truncatePreviewTokens(tokens);
    }
  }

  return [];
}

/**
 * Extracts a clean plain-text preview snippet from the first readable content
 * block after optional YAML frontmatter and the note's leading title heading.
 * Returns an empty string when no readable body content exists.
 */
export function notePreviewText(markdown: string, title?: string): string {
  return previewTokensToText(notePreviewTokens(markdown, title));
}
