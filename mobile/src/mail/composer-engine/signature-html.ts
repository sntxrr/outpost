export interface StrippedSignatureResult {
  readonly bodyHtml: string;
  readonly signatureHtml: string | null;
}

const SIGNATURE_OPEN_RE = /<div\b[^>]*\bdata-signature(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?[^>]*>/iu;
const DIV_TAG_RE = /<\/?div\b[^>]*>/giu;

/**
 * Finds the balanced outer `<div data-signature...>...</div>` range in `html`,
 * handling arbitrary nested `<div>` elements inside the signature block.
 */
function findSignatureDivRange(html: string): { start: number; end: number } | null {
  const openMatch = SIGNATURE_OPEN_RE.exec(html);
  if (!openMatch) return null;

  const start = openMatch.index;
  let depth = 0;
  DIV_TAG_RE.lastIndex = start;
  let match: RegExpExecArray | null;
  while ((match = DIV_TAG_RE.exec(html)) !== null) {
    const token = match[0];
    if (token.startsWith('</')) {
      depth -= 1;
      if (depth === 0) {
        return { start, end: match.index + token.length };
      }
    } else if (!token.endsWith('/>')) {
      depth += 1;
    }
  }
  return null;
}

export function stripSignatureDiv(html: string): StrippedSignatureResult {
  if (!html) {
    return { bodyHtml: '', signatureHtml: null };
  }
  const range = findSignatureDivRange(html);
  if (!range) {
    return { bodyHtml: html, signatureHtml: null };
  }
  const signatureHtml = html.slice(range.start, range.end);
  const bodyHtml = `${html.slice(0, range.start)}${html.slice(range.end)}`;
  return { bodyHtml, signatureHtml };
}

function wrapSignatureDiv(signatureHtml: string): string {
  const trimmed = signatureHtml.trim();
  if (!trimmed) return '';
  if (SIGNATURE_OPEN_RE.test(trimmed)) {
    return trimmed;
  }
  return `<div data-signature="">${trimmed}</div>`;
}

export function reassembleSignatureDiv(bodyHtml: string, signatureHtml: string | null): string {
  if (!signatureHtml || !signatureHtml.trim()) {
    return bodyHtml;
  }
  const cleanedBody = stripSignatureDiv(bodyHtml).bodyHtml;
  const wrapped = wrapSignatureDiv(signatureHtml);
  return wrapped ? `${cleanedBody}${wrapped}` : cleanedBody;
}

export function replaceSignatureDiv(html: string, nextSignatureHtml: string | null): string {
  const { bodyHtml } = stripSignatureDiv(html);
  return reassembleSignatureDiv(bodyHtml, nextSignatureHtml);
}
