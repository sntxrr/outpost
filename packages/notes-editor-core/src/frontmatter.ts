export interface FrontmatterRange {
  from: number;
  to: number;
  bodyFrom: number;
}

/** Source offsets use the serialized buffer, including BOMs and line endings. */
export function frontmatterRange(source: string): FrontmatterRange | undefined {
  const start = source.startsWith('\uFEFF') ? 1 : 0;
  const opening = /^---\r?\n/.exec(source.slice(start));
  if (!opening) return;
  const from = start + opening[0].length;
  const closing = /^(?:---|\.\.\.)(?:\r?\n|$)/gm;
  closing.lastIndex = from;
  const match = closing.exec(source);
  if (match) return { from, to: match.index, bodyFrom: match.index + match[0].length };
}

/** The text of a level-1 heading on the first non-blank line after the frontmatter. */
export function leadingHeading(source: string): string | null {
  return leadingHeadingRange(source)?.text ?? null;
}

/** Where that heading's text sits in the source, without its `#` marks. */
export function leadingHeadingRange(source: string): { from: number; to: number; text: string } | null {
  const range = frontmatterRange(source);
  const start = range ? range.bodyFrom : source.startsWith('\uFEFF') ? 1 : 0;
  const lineStart = start + /^(?:[ \t]*\r?\n)*/.exec(source.slice(start))![0].length;
  const line = /^[^\r\n]*/.exec(source.slice(lineStart))![0];
  const match = /^( {0,3}#[ \t]+)(.*?)(?:[ \t]+#+)?[ \t]*$/.exec(line);
  if (!match || !match[2]) return null;
  const from = lineStart + match[1]!.length;
  return { from, to: from + match[2].length, text: match[2] };
}
