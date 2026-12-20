import type { MarkdownConfig } from '@lezer/markdown';
import { matchInlineTagAt } from './inline-tags';

const highlightDelimiter = { resolve: 'ObsidianHighlight', mark: 'ObsidianHighlightMark' };

function commentEnd(text: string, from: number): number {
  for (let position = text.indexOf('%%', from); position >= 0; position = text.indexOf('%%', position + 1)) {
    let before = position;
    while (before > 0 && text[before - 1] === '\\') before--;
    if ((position - before) % 2 === 0) return position;
  }
  return -1;
}

// Other Obsidian assets retain their existing Markdown parsing.
export function isWikiImageTarget(target: string) {
  return /\.(apng|avif|bmp|gif|jpe?g|png|svg|webp)$/i.test(target);
}

export const obsidianSyntax: MarkdownConfig = {
  defineNodes: [
    'ObsidianHighlight',
    'ObsidianHighlightMark',
    'ObsidianComment',
    { name: 'ObsidianCommentBlock', block: true },
    'ObsidianWikilink',
    'ObsidianEmbed',
    'ObsidianTag',
  ],
  parseBlock: [{
    name: 'ObsidianCommentBlock',
    before: 'HTMLBlock',
    endLeaf: (_context, line) => /^ {0,3}%%/.test(line.text),
    parse(cx, line) {
      if (cx.depth !== 1 || line.pos > 3 || !line.text.startsWith('%%', line.pos)) return false;
      const from = cx.lineStart + line.pos;
      let searchFrom = line.pos + 2;
      do {
        const close = commentEnd(line.text, searchFrom);
        if (close >= 0) {
          const to = cx.lineStart + close + 2;
          const rest = cx.parser.parseInline(line.text.slice(close + 2), to);
          cx.addElement(cx.elt('ObsidianCommentBlock', from, cx.lineStart + line.text.length, [
            cx.elt('ObsidianComment', from, to),
            ...rest,
          ]));
          cx.nextLine();
          return true;
        }
        searchFrom = 0;
      } while (cx.nextLine());
      cx.addElement(cx.elt('ObsidianCommentBlock', from, cx.prevLineEnd(), [
        cx.elt('ObsidianComment', from, cx.prevLineEnd()),
      ]));
      return true;
    },
  }],
  parseInline: [
    {
      name: 'ObsidianHighlight',
      parse(cx, next, pos) {
        if (next !== 61 || cx.char(pos + 1) !== 61 || cx.char(pos + 2) === 61) return -1;
        const before = cx.slice(pos - 1, pos);
        const after = cx.slice(pos + 2, pos + 3);
        return cx.addDelimiter(highlightDelimiter, pos, pos + 2, /\S/.test(after), /\S/.test(before));
      },
    },
    {
      name: 'ObsidianComment',
      parse(cx, next, pos) {
        if (next !== 37 || cx.char(pos + 1) !== 37) return -1;
        const start = pos + 2 - cx.offset;
        const nextLine = cx.text.indexOf('\n', start);
        const close = commentEnd(nextLine < 0 ? cx.text : cx.text.slice(0, nextLine), start);
        if (close === -1) return -1;
        return cx.addElement(cx.elt('ObsidianComment', pos, cx.offset + close + 2));
      },
    },
    {
      name: 'ObsidianEmbed',
      before: 'Image',
      parse(cx, next, pos) {
        if (next !== 33 || cx.char(pos + 1) !== 91 || cx.char(pos + 2) !== 91) return -1;
        const embed = /^!\[\[[^\][\r\n]+\]\]/.exec(cx.slice(pos, cx.end));
        const target = embed?.[0].slice(3, -2).split(/[|#]/, 1)[0]?.trim();
        if (!embed || !target || !isWikiImageTarget(target)) return -1;
        return cx.addElement(cx.elt('ObsidianEmbed', pos, pos + embed[0].length));
      },
    },
    {
      name: 'ObsidianWikilink',
      before: 'Link',
      parse(cx, next, pos) {
        if (next !== 91 || cx.char(pos + 1) !== 91 || cx.char(pos - 1) === 33) return -1;
        const link = /^\[\[[^\][\r\n]+\]\]/.exec(cx.slice(pos, cx.end));
        if (!link) return -1;
        return cx.addElement(cx.elt('ObsidianWikilink', pos, pos + link[0].length));
      },
    },
    {
      name: 'ObsidianTag',
      parse(cx, next, pos) {
        if (next !== 35) return -1;
        const match = matchInlineTagAt(cx.text, pos - cx.offset);
        if (!match) return -1;
        return cx.addElement(cx.elt('ObsidianTag', cx.offset + match.from, cx.offset + match.to));
      },
    },
  ],
};

// The YAML language wrapper does not recognize a UTF-8 BOM or a closing '...'.
// Keep those existing source lines out of Styled Markdown decoration as well.
export function frontmatterEnd(state: {
  doc: { lines: number; line: (n: number) => { text: string; to: number } };
}): number {
  if (state.doc.line(1).text.replace(/^\uFEFF/, '').trimEnd() !== '---') return 0;
  for (let number = 2; number <= state.doc.lines; number++) {
    const line = state.doc.line(number);
    if (/^(---|\.\.\.)\s*$/.test(line.text)) return line.to + 1;
  }
  return 0;
}
