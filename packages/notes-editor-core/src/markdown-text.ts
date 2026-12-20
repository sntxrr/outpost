import type { SyntaxNode } from '@lezer/common';

export const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: '\'',
  nbsp: '\u00A0',
};

export function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, body: string) => {
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const code = Number.parseInt(body.slice(2), 16);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
        return '\uFFFD';
      }
      return String.fromCodePoint(code);
    }
    if (body.startsWith('#')) {
      const code = Number.parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
        return '\uFFFD';
      }
      return String.fromCodePoint(code);
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? match;
  });
}

export function unescapeMarkdown(text: string): string {
  return text.replace(/\\([!-/:-@[-`{-~])/g, '$1');
}

export function parseLinkTitle(
  source: string | { sliceDoc(from: number, to: number): string },
  node: SyntaxNode,
): string | undefined {
  const titleNode = node.getChild('LinkTitle');
  if (!titleNode) return undefined;
  const raw = (typeof source === 'string'
    ? source.slice(titleNode.from, titleNode.to)
    : source.sliceDoc(titleNode.from, titleNode.to)).trim();
  if (raw.length < 2) return undefined;
  const first = raw[0];
  const last = raw[raw.length - 1];
  const unwrapped = (first === '"' && last === '"') || (first === '\'' && last === '\'') || (first === '(' && last === ')')
    ? raw.slice(1, -1)
    : raw;
  const cleaned = decodeHtmlEntities(unescapeMarkdown(unwrapped)).replace(/\r?\n/g, ' ').trim();
  return cleaned || undefined;
}
