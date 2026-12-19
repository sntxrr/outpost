import { stripSignatureDiv } from '../../../mail/composer-engine/signature-html';

export const PLAIN_SIGNATURE_SEPARATOR = '-- ';

export interface ComposeTextAnalysis {
  /** Newly written text only, with signatures and quoted blocks stripped. */
  readonly text: string;
  /** True when the newly written HTML body contains an inline image outside signatures/quotes. */
  readonly hasInlineImage: boolean;
  /** True when the newly written body contains an Outpost Drive Share Link. */
  readonly hasDriveShareLink: boolean;
}

const FORWARD_MARKER_PATTERNS = [
  /^-{3,}\s*forwarded message\s*-{3,}$/iu,
  /^-{3,}\s*original message\s*-{3,}$/iu,
  /^begin forwarded message:$/iu,
];

const SHARE_LINK_PATH_RE = /^\/s\/[A-Za-z0-9_-]{4,}$/u;
const SHARE_LINK_CANDIDATE_RE =
  /(?:https?:\/\/[^\s<>()]+|(?:^|(?<=[\s<(\[]))\/s\/[A-Za-z0-9_-]{4,})(?=$|[\s<>().,;!?'"\]])/giu;

export function isForwardMarkerLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  return FORWARD_MARKER_PATTERNS.some((pattern) => pattern.test(trimmed));
}

export function isWroteAttributionText(text: string): boolean {
  return /wrote:\s*$/iu.test(text.trim());
}

export function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/giu, ' ')
    .replace(/&amp;/giu, '&')
    .replace(/&lt;/giu, '<')
    .replace(/&gt;/giu, '>')
    .replace(/&quot;/giu, '"')
    .replace(/&#39;|&apos;/giu, "'")
    .replace(/&#x([0-9a-f]+);/giu, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/gu, (_, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    });
}

export function escapeHtml(input: string): string {
  return input
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/**
 * Removes balanced tag blocks matching `openRe` (e.g. `blockquote`, `.gmail_quote`, `style`, `script`).
 */
function stripBalancedElements(html: string, tagName: string, openTagFilter?: RegExp): string {
  const lowerTag = tagName.toLowerCase();
  const tokenRe = new RegExp(`<\\/?${lowerTag}\\b[^>]*>`, 'giu');
  let out = '';
  let cursor = 0;
  let match: RegExpExecArray | null;

  while ((match = tokenRe.exec(html)) !== null) {
    const token = match[0];
    if (token.startsWith('</') || token.endsWith('/>')) {
      continue;
    }
    if (openTagFilter && !openTagFilter.test(token)) {
      continue;
    }
    const start = match.index;
    let depth = 1;
    let end = html.length;
    while (depth > 0) {
      const next = tokenRe.exec(html);
      if (!next) {
        end = html.length;
        break;
      }
      const nextToken = next[0];
      if (nextToken.startsWith('</')) {
        depth -= 1;
        if (depth === 0) {
          end = next.index + nextToken.length;
        }
      } else if (!nextToken.endsWith('/>')) {
        depth += 1;
      }
    }
    out += html.slice(cursor, start);
    cursor = end;
  }

  out += html.slice(cursor);
  return out;
}

/**
 * Strips all `<div data-signature...>...</div>` blocks from HTML.
 */
export function stripAllSignatureDivs(html: string): string {
  let current = html;
  for (let i = 0; i < 8; i += 1) {
    const stripped = stripSignatureDiv(current);
    if (stripped.signatureHtml === null) {
      return stripped.bodyHtml;
    }
    current = stripped.bodyHtml;
  }
  return current;
}

/**
 * Converts composer HTML to readable plain text (preserving paragraph breaks and line breaks).
 */
export function htmlToPlainText(html: string): string {
  if (!html) return '';
  let work = stripBalancedElements(html, 'script');
  work = stripBalancedElements(work, 'style');
  work = work.replace(/<br\s*\/?>/giu, '\n');
  work = work.replace(/<\/(?:p|div|h[1-6]|li|blockquote|pre|tr|hr)>/giu, '\n');
  work = work.replace(/<(?:p|div|h[1-6]|li|blockquote|pre|ul|ol|table|hr)\b[^>]*>/giu, '\n');
  work = work.replace(/<[^>]+>/gu, '');
  work = decodeHtmlEntities(work);
  return work
    .replace(/\r\n?/gu, '\n')
    .replace(/[ \t]+\n/gu, '\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();
}

/**
 * Converts plain text paragraphs/lines into simple safe composer `<p>` HTML.
 */
export function plainTextToHtml(text: string): string {
  const normalized = text.replace(/\r\n?/gu, '\n').trim();
  if (!normalized) {
    return '<p></p>';
  }
  const paragraphs = normalized.split(/\n{2,}/u);
  return paragraphs
    .map((para) => `<p>${escapeHtml(para).replace(/\n/gu, '<br>')}</p>`)
    .join('');
}

export function isDriveShareLinkURL(
  rawURL: string | null | undefined,
  insertedShareURLs?: ReadonlySet<string>,
  appOrigin?: string,
): boolean {
  const trimmed = (rawURL ?? '').trim();
  if (!trimmed) return false;
  if (insertedShareURLs?.has(trimmed)) return true;
  if (SHARE_LINK_PATH_RE.test(trimmed)) return true;
  const expectedOrigin = appOrigin?.trim() ?? '';
  if (!expectedOrigin) return false;
  try {
    const parsed = new URL(trimmed);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      parsed.origin === expectedOrigin &&
      SHARE_LINK_PATH_RE.test(parsed.pathname)
    );
  } catch {
    return false;
  }
}

function containsDriveShareLinkText(
  text: string,
  insertedShareURLs?: ReadonlySet<string>,
  appOrigin?: string,
): boolean {
  if (insertedShareURLs && insertedShareURLs.size > 0) {
    for (const url of insertedShareURLs) {
      if (url && text.includes(url)) return true;
    }
  }
  SHARE_LINK_CANDIDATE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SHARE_LINK_CANDIDATE_RE.exec(text)) !== null) {
    if (isDriveShareLinkURL(match[0], insertedShareURLs, appOrigin)) return true;
  }
  return false;
}

function nextNonEmptyLine(lines: readonly string[], startIndex: number): string | undefined {
  for (let i = startIndex; i < lines.length; i += 1) {
    if (lines[i]!.trim() !== '') return lines[i];
  }
  return undefined;
}

function stripPlainTextToNewlyWritten(
  bodyText: string,
  insertedShareURLs?: ReadonlySet<string>,
  appOrigin?: string,
): ComposeTextAnalysis {
  if (!bodyText.trim()) {
    return { text: '', hasInlineImage: false, hasDriveShareLink: false };
  }
  const lines = bodyText.replace(/\r\n?/gu, '\n').split('\n');
  const kept: string[] = [];
  let inSignature = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (isForwardMarkerLine(line)) {
      break;
    }

    if (line === PLAIN_SIGNATURE_SEPARATOR) {
      inSignature = true;
      continue;
    }

    if (trimmed.startsWith('>')) {
      inSignature = false;
      continue;
    }

    if (inSignature) {
      if (
        isWroteAttributionText(line) &&
        (nextNonEmptyLine(lines, i + 1)?.trimStart().startsWith('>') ?? false)
      ) {
        inSignature = false;
      }
      continue;
    }

    if (isWroteAttributionText(line)) {
      const next = nextNonEmptyLine(lines, i + 1);
      if (next?.trimStart().startsWith('>')) {
        continue;
      }
    }

    if (
      /^on\s+.+/iu.test(trimmed) &&
      i + 1 < lines.length &&
      /^wrote:\s*$/iu.test(lines[i + 1]!.trim()) &&
      (nextNonEmptyLine(lines, i + 2)?.trimStart().startsWith('>') ?? false)
    ) {
      i += 1;
      continue;
    }

    kept.push(line);
  }

  const text = kept.join('\n').replace(/\n{3,}/gu, '\n\n').trim();
  return {
    text,
    hasInlineImage: false,
    hasDriveShareLink: text ? containsDriveShareLinkText(text, insertedShareURLs, appOrigin) : false,
  };
}

function stripHtmlToNewlyWritten(
  bodyHTML: string,
  insertedShareURLs?: ReadonlySet<string>,
  appOrigin?: string,
): ComposeTextAnalysis {
  if (!bodyHTML.trim()) {
    return { text: '', hasInlineImage: false, hasDriveShareLink: false };
  }

  // 1. Strip signatures and Gmail quote containers.
  let work = stripAllSignatureDivs(bodyHTML);
  work = stripBalancedElements(work, 'div', /\bclass\s*=\s*["'][^"']*\bgmail_quote\b/iu);
  work = stripBalancedElements(work, 'script');
  work = stripBalancedElements(work, 'style');

  // 2. Strip reply attribution paragraphs directly preceding a <blockquote>.
  work = work.replace(
    /<(?:p|div)\b[^>]*>[^<]*wrote:\s*<\/(?:p|div)>\s*(?=<blockquote\b)/giu,
    '',
  );

  // 3. Strip all <blockquote> elements.
  work = stripBalancedElements(work, 'blockquote');

  // 4. Inspect newly written HTML for inline images and Drive Share Links before text extraction.
  const hasInlineImage = /<img\b[^>]*>/iu.test(work);
  let hasDriveShareLink = false;
  const hrefRe = /<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/giu;
  let hrefMatch: RegExpExecArray | null;
  while ((hrefMatch = hrefRe.exec(work)) !== null) {
    const href = decodeHtmlEntities(hrefMatch[1] ?? hrefMatch[2] ?? '');
    if (isDriveShareLinkURL(href, insertedShareURLs, appOrigin)) {
      hasDriveShareLink = true;
      break;
    }
  }

  // 5. Extract text and strip any inline forward headers / plain ">" quoted lines.
  const rawText = htmlToPlainText(work);
  const plainAnalyzed = stripPlainTextToNewlyWritten(rawText, insertedShareURLs, appOrigin);

  return {
    text: plainAnalyzed.text,
    hasInlineImage,
    hasDriveShareLink: hasDriveShareLink || plainAnalyzed.hasDriveShareLink,
  };
}

/**
 * Extracts newly written prose and attachment-satisfaction signals from the active
 * Compose body (RN-safe, zero DOMParser), stripping signatures, quoted blocks, and
 * forwarded message headers.
 */
export function extractComposeAnalysis(input: {
  readonly plain: boolean;
  readonly bodyHTML: string;
  readonly bodyText: string;
  readonly insertedShareURLs?: ReadonlySet<string>;
  readonly appOrigin?: string;
}): ComposeTextAnalysis {
  return input.plain
    ? stripPlainTextToNewlyWritten(input.bodyText, input.insertedShareURLs, input.appOrigin)
    : stripHtmlToNewlyWritten(input.bodyHTML, input.insertedShareURLs, input.appOrigin);
}
