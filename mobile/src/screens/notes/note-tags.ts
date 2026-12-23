import {
  frontmatterRange,
  normalizeCanonicalTag,
  tokenizeInlineTags,
} from '@outpost/notes-editor-core/text';

function normalizeTagPath(tag: string): string {
  return tag.trim().replace(/^#/, '').toLowerCase();
}

// -----------------------------------------------------------------------------
// Bulk Tag (inline `#tag`s & YAML frontmatter `tags:`)
// -----------------------------------------------------------------------------

interface CodeSpanSegment {
  readonly text: string;
  readonly isCode: boolean;
}

/**
 * Splits one Markdown line into alternating literal text and CommonMark inline
 * backtick-code spans (supporting multi-backtick fences like `` ``#tag`` ``) so
 * tag extraction and removal never match `#tag` inside inline code.
 */
function splitLineOutsideInlineCode(line: string): CodeSpanSegment[] {
  const out: CodeSpanSegment[] = [];
  let cursor = 0;
  let i = 0;
  while (i < line.length) {
    if (line[i] !== '`') {
      i += 1;
      continue;
    }
    let tickCount = 1;
    while (i + tickCount < line.length && line[i + tickCount] === '`') {
      tickCount += 1;
    }
    // Find matching closing run of exact length `tickCount`.
    let j = i + tickCount;
    let closeStart = -1;
    while (j < line.length) {
      if (line[j] !== '`') {
        j += 1;
        continue;
      }
      let run = 1;
      while (j + run < line.length && line[j + run] === '`') {
        run += 1;
      }
      if (run === tickCount) {
        closeStart = j;
        break;
      }
      j += run;
    }
    if (closeStart >= 0) {
      if (i > cursor) {
        out.push({ text: line.slice(cursor, i), isCode: false });
      }
      const closeEnd = closeStart + tickCount;
      out.push({ text: line.slice(i, closeEnd), isCode: true });
      cursor = closeEnd;
      i = closeEnd;
    } else {
      i += tickCount;
    }
  }
  if (cursor < line.length) {
    out.push({ text: line.slice(cursor), isCode: false });
  }
  return out;
}

function cleanFrontmatterTagEntry(
  raw: string,
): { readonly display: string; readonly canonical: string } | null {
  const unquoted = raw
    .trim()
    .replace(/^["']|["']$/g, '')
    .trim()
    .replace(/^#/, '');
  if (!unquoted) {
    return null;
  }
  const canonical = normalizeCanonicalTag(unquoted);
  if (!canonical) {
    return null;
  }
  return { display: unquoted, canonical };
}

function removeTagsFromFrontmatterYaml(
  yamlInterior: string,
  removeCanonical: ReadonlySet<string>,
): string {
  if (removeCanonical.size === 0 || !yamlInterior) {
    return yamlInterior;
  }
  const eol = yamlInterior.includes('\r\n') ? '\r\n' : '\n';
  const hasTrailingEol = /\r?\n$/.test(yamlInterior);
  const rawLines = hasTrailingEol
    ? yamlInterior.slice(0, yamlInterior.length - eol.length).split(/\r?\n/)
    : yamlInterior.split(/\r?\n/);
  const out: string[] = [];
  let inTagsBlock = false;
  let tagsBlockHeaderIndex = -1;
  let keptBlockItems = 0;

  const flushEmptyTagsBlock = () => {
    if (inTagsBlock && tagsBlockHeaderIndex >= 0 && keptBlockItems === 0) {
      out.splice(tagsBlockHeaderIndex, 1);
    }
    inTagsBlock = false;
    tagsBlockHeaderIndex = -1;
    keptBlockItems = 0;
  };

  for (const line of rawLines) {
    const keyMatch = /^(\s*tags\s*:\s*)(.*)$/i.exec(line);
    if (keyMatch) {
      flushEmptyTagsBlock();
      const prefix = keyMatch[1]!;
      const rest = keyMatch[2]!.trim();
      if (!rest) {
        inTagsBlock = true;
        tagsBlockHeaderIndex = out.length;
        keptBlockItems = 0;
        out.push(line);
        continue;
      }
      if (rest.startsWith('[') && rest.endsWith(']')) {
        const inner = rest.slice(1, -1);
        const kept = inner
          .split(',')
          .map((part) => part.trim())
          .filter((part) => {
            if (!part) return false;
            const parsed = cleanFrontmatterTagEntry(part);
            return !parsed || !removeCanonical.has(parsed.canonical);
          });
        if (kept.length > 0) {
          out.push(`${prefix}[${kept.join(', ')}]`);
        }
        continue;
      }
      const sep = rest.includes(',') ? ',' : /\s+/;
      const joiner = rest.includes(',') ? ', ' : ' ';
      const kept = rest
        .split(sep)
        .map((part) => part.trim())
        .filter((part) => {
          if (!part) return false;
          const parsed = cleanFrontmatterTagEntry(part);
          return !parsed || !removeCanonical.has(parsed.canonical);
        });
      if (kept.length > 0) {
        out.push(`${prefix}${kept.join(joiner)}`);
      }
      continue;
    }
    if (inTagsBlock) {
      const itemMatch = /^\s*-\s+(.+)$/.exec(line);
      if (itemMatch) {
        const parsed = cleanFrontmatterTagEntry(itemMatch[1]!);
        if (parsed && removeCanonical.has(parsed.canonical)) {
          continue;
        }
        keptBlockItems += 1;
        out.push(line);
        continue;
      }
      if (/^\s*$/.test(line)) {
        out.push(line);
        continue;
      }
      flushEmptyTagsBlock();
    }
    out.push(line);
  }
  flushEmptyTagsBlock();
  if (out.length === 0) {
    return '';
  }
  return out.join(eol) + (hasTrailingEol ? eol : '');
}

/** Whether `#tag` already appears as a canonical tag in frontmatter or outside code spans/fences. */
function hasCanonicalNoteTag(content: string, canonicalTarget: string): boolean {
  return extractNoteTagsFromMarkdown(content).some(
    (existing) => (normalizeCanonicalTag(existing) ?? normalizeTagPath(existing)) === canonicalTarget,
  );
}

/**
 * Adds and removes Note tags across both inline `#tag`s (using `@outpost/notes-editor-core`'s
 * canonical tokenizer, skipping fenced and inline code, URLs, and wikilink anchors) and YAML
 * frontmatter `tags:` entries. Added tags go on one trailing line; untouched frontmatter keys
 * and tags remain intact.
 */
export function applyInlineNoteTags(
  content: string,
  add: readonly string[],
  remove: readonly string[],
  existingTags: readonly string[] = [],
): string {
  let body = content;
  const removeCanonical = new Set(
    remove
      .map((tag) => normalizeCanonicalTag(tag) ?? normalizeTagPath(tag))
      .filter(Boolean),
  );
  if (removeCanonical.size > 0) {
    const fm = frontmatterRange(content);
    const fmCut = fm ? fm.bodyFrom : 0;
    const head = fm
      ? content.slice(0, fm.from) +
        removeTagsFromFrontmatterYaml(content.slice(fm.from, fm.to), removeCanonical) +
        content.slice(fm.to, fm.bodyFrom)
      : '';
    const rest = content.slice(fmCut);
    const originalLines = rest.split('\n');
    let inFence = false;
    const nextLines = originalLines.map((line) => {
      if (/^\s*(```|~~~)/.test(line)) {
        inFence = !inFence;
        return line;
      }
      if (inFence) {
        return line;
      }
      let lineChanged = false;
      const rebuilt = splitLineOutsideInlineCode(line)
        .map((segment) => {
          if (segment.isCode) {
            return segment.text;
          }
          const tokens = tokenizeInlineTags(segment.text);
          let out = '';
          for (const token of tokens) {
            if (token.kind === 'tag' && removeCanonical.has(token.tag)) {
              lineChanged = true;
              continue;
            }
            out += token.kind === 'tag' ? token.raw : token.text;
          }
          return out;
        })
        .join('');
      if (!lineChanged) {
        return line;
      }
      return rebuilt
        .replace(/\(\s*\)/g, '')
        .replace(/\[\s*\]/g, '')
        .replace(/[ \t]{2,}/g, ' ')
        .replace(/^[ \t]+/, '')
        .replace(/[ \t]+$/, '');
    });
    // Drop lines a removal emptied entirely (e.g. a trailing tag line).
    body =
      head +
      nextLines
        .filter((line, index) => line.trim() !== '' || originalLines[index]?.trim() === '')
        .join('\n');
  }

  const known = new Set(
    existingTags
      .map((tag) => normalizeCanonicalTag(tag) ?? normalizeTagPath(tag))
      .filter((tag) => tag && !removeCanonical.has(tag)),
  );
  const toAdd: string[] = [];
  const addedCanonical = new Set<string>();
  for (const raw of add) {
    const display = raw.trim().replace(/^#/, '');
    if (!display) continue;
    const canonical = normalizeCanonicalTag(display) ?? normalizeTagPath(display);
    if (!canonical || addedCanonical.has(canonical) || known.has(canonical)) continue;
    if (hasCanonicalNoteTag(body, canonical)) continue;
    addedCanonical.add(canonical);
    toAdd.push(display);
  }
  if (toAdd.length === 0) {
    return body;
  }
  const line = toAdd.map((tag) => `#${tag}`).join(' ');
  const trimmed = body.replace(/\s+$/, '');
  return trimmed ? `${trimmed}\n\n${line}\n` : `${line}\n`;
}

/**
 * Extracts deduplicated YAML frontmatter `tags:` and canonical inline `#tag`s from
 * Markdown using `@outpost/notes-editor-core`'s `frontmatterRange` and
 * `tokenizeInlineTags` (matching server Go rules: Unicode letters, rejects numeric-only
 * `#123` and `-#tag`, skips fenced & inline code, URLs, and wikilink anchors).
 */
export function extractNoteTagsFromMarkdown(markdown: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (display: string, canonical: string) => {
    if (!display || !canonical || seen.has(canonical)) return;
    seen.add(canonical);
    out.push(display);
  };

  const fm = frontmatterRange(markdown);
  const bodyStart = fm ? fm.bodyFrom : 0;
  if (fm) {
    const fmLines = markdown.slice(fm.from, fm.to).split(/\r?\n/);
    let inTagsList = false;
    for (const line of fmLines) {
      const keyMatch = /^\s*tags\s*:\s*(.*)$/i.exec(line);
      if (keyMatch) {
        const rest = keyMatch[1]!.trim();
        if (rest.startsWith('[') && rest.endsWith(']')) {
          for (const entry of rest.slice(1, -1).split(',')) {
            const parsed = cleanFrontmatterTagEntry(entry);
            if (parsed) push(parsed.display, parsed.canonical);
          }
          inTagsList = false;
        } else if (rest.length > 0) {
          for (const entry of rest.split(/[,\s]+/)) {
            const parsed = cleanFrontmatterTagEntry(entry);
            if (parsed) push(parsed.display, parsed.canonical);
          }
          inTagsList = false;
        } else {
          inTagsList = true;
        }
        continue;
      }
      if (inTagsList) {
        const itemMatch = /^\s*-\s+(.+)$/.exec(line);
        if (itemMatch) {
          const parsed = cleanFrontmatterTagEntry(itemMatch[1]!);
          if (parsed) push(parsed.display, parsed.canonical);
        } else if (/^\S/.test(line)) {
          inTagsList = false;
        }
      }
    }
  }

  let inFence = false;
  for (const line of markdown.slice(bodyStart).split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    for (const segment of splitLineOutsideInlineCode(line)) {
      if (segment.isCode) continue;
      for (const token of tokenizeInlineTags(segment.text)) {
        if (token.kind === 'tag') {
          push(token.raw.slice(1), token.tag);
        }
      }
    }
  }
  return out;
}
