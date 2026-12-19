import {
  reassembleSignatureDiv,
  stripSignatureDiv,
} from '../../../mail/composer-engine/signature-html';
import {
  PLAIN_SIGNATURE_SEPARATOR,
  htmlToPlainText,
  plainTextToHtml,
} from './html-text';
import type { MailIdentityResource, MailSignatureResource } from './types';

export interface SignatureContent {
  readonly id: string;
  readonly html: string;
  readonly text: string;
}

const FORWARD_HEADER_PREFIX = '---------- Forwarded message ---------';
const OUTER_SIGNATURE_OPEN_RE =
  /^<div\b[^>]*\bdata-signature(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?[^>]*>/iu;

export function signatureContentOf(
  sig: Pick<MailSignatureResource, 'id' | 'body_html' | 'body_text'>,
): SignatureContent {
  return { id: sig.id, html: sig.body_html, text: sig.body_text };
}

export function resolveIdentityDefaultSignature(
  identity: MailIdentityResource | undefined,
  isReplyOrForward: boolean,
): SignatureContent | undefined {
  if (!identity) return undefined;
  const id = isReplyOrForward ? identity.reply_signature_id : identity.new_signature_id;
  const html = isReplyOrForward ? identity.reply_signature_html : identity.new_signature_html;
  const text = isReplyOrForward ? identity.reply_signature_text : identity.new_signature_text;
  if (!id || (!html && !text)) return undefined;
  return { id, html, text };
}

function unwrapOuterSignatureDiv(html: string): string {
  const trimmed = html.trim();
  const openMatch = OUTER_SIGNATURE_OPEN_RE.exec(trimmed);
  if (!openMatch) return trimmed;
  if (trimmed.endsWith('</div>')) {
    return trimmed.slice(openMatch[0].length, -'</div>'.length).trim();
  }
  return trimmed;
}

function canonicalizeSignatureHtml(html: string): string {
  const inner = unwrapOuterSignatureDiv(html);
  // Normalize whitespace & tag casing while keeping tags and links intact so
  // server-cleaned HTML and editor HTML compare equal, while any edit differs.
  return inner
    .replace(/\s+/gu, ' ')
    .replace(/>\s+</gu, '><')
    .replace(/<br\s*\/?>/giu, '<br>')
    .trim()
    .toLowerCase();
}

export function matchSignatureByHtml(
  signatureHtml: string | null,
  signatures: readonly Pick<MailSignatureResource, 'id' | 'body_html'>[],
  preferredId?: string,
): string | null {
  if (!signatureHtml || !signatureHtml.trim()) {
    return '';
  }
  const canon = canonicalizeSignatureHtml(signatureHtml);
  if (preferredId) {
    const preferred = signatures.find((s) => s.id === preferredId && s.body_html.trim() !== '');
    if (preferred && canonicalizeSignatureHtml(preferred.body_html) === canon) {
      return preferred.id;
    }
  }
  const found = signatures.find(
    (s) => s.body_html.trim() !== '' && canonicalizeSignatureHtml(s.body_html) === canon,
  );
  return found ? found.id : null;
}

export interface ExtractedBodyAndSignature {
  readonly bodyHtml: string;
  readonly signatureHtml: string | null;
  readonly signatureId: string | null;
}

/**
 * Strips `<div data-signature="">` from a draft's `body_html` on load so the
 * rich-text editor edits only the message body while the swappable Signature
 * slot lives cleanly below it without cursor or HTML corruption.
 */
export function extractEditableBodyAndSignature(
  fullBodyHtml: string,
  signatures: readonly Pick<MailSignatureResource, 'id' | 'body_html'>[],
  preferredSignatureId?: string,
): ExtractedBodyAndSignature {
  const { bodyHtml, signatureHtml } = stripSignatureDiv(fullBodyHtml);
  const inner = signatureHtml ? unwrapOuterSignatureDiv(signatureHtml) : null;
  const signatureId = matchSignatureByHtml(inner, signatures, preferredSignatureId);
  return {
    bodyHtml,
    signatureHtml: inner && inner.trim() ? inner : null,
    signatureId,
  };
}

/**
 * Reassembles editable `bodyHtml` and the swappable `signatureHtml` slot into
 * canonical `<div data-signature="">...</div>` for server save / send.
 */
export function assembleDraftBodyHtml(bodyHtml: string, signatureHtml: string | null): string {
  if (!signatureHtml || !signatureHtml.trim()) {
    return stripSignatureDiv(bodyHtml).bodyHtml;
  }
  return reassembleSignatureDiv(bodyHtml, unwrapOuterSignatureDiv(signatureHtml));
}

export interface IdentitySignatureSwapResult {
  readonly swapped: boolean;
  readonly signatureHtml: string | null;
  readonly signatureId: string | null;
}

/**
 * Auto-swaps the signature slot when the User switches `From` (`Sending Identity`):
 * - If the current signature matches `oldDefault` (untouched), swaps to `nextDefault`.
 * - If `oldDefault` was absent and current signature is absent, inserts `nextDefault`.
 * - If the User edited or explicitly removed the signature, leaves it unchanged.
 */
export function swapSignatureOnIdentityChangeHtml(input: {
  readonly currentSignatureHtml: string | null;
  readonly currentSignatureId: string | null;
  readonly oldDefault: SignatureContent | undefined;
  readonly nextDefault: SignatureContent | undefined;
}): IdentitySignatureSwapResult {
  const { currentSignatureHtml, currentSignatureId, oldDefault, nextDefault } = input;

  if (oldDefault && nextDefault && oldDefault.id === nextDefault.id && oldDefault.html === nextDefault.html) {
    return {
      swapped: false,
      signatureHtml: currentSignatureHtml,
      signatureId: currentSignatureId,
    };
  }

  if (currentSignatureHtml && currentSignatureHtml.trim()) {
    if (!oldDefault) {
      return {
        swapped: false,
        signatureHtml: currentSignatureHtml,
        signatureId: currentSignatureId,
      };
    }
    const isUntouched =
      canonicalizeSignatureHtml(currentSignatureHtml) === canonicalizeSignatureHtml(oldDefault.html);
    if (!isUntouched) {
      return {
        swapped: false,
        signatureHtml: currentSignatureHtml,
        signatureId: currentSignatureId,
      };
    }
    if (nextDefault && nextDefault.html.trim()) {
      return {
        swapped: true,
        signatureHtml: nextDefault.html,
        signatureId: nextDefault.id,
      };
    }
    return {
      swapped: true,
      signatureHtml: null,
      signatureId: '',
    };
  }

  // No signature currently present: only adopt `nextDefault` when `oldDefault` had none
  // (meaning the User did not explicitly remove `oldDefault`).
  if (!oldDefault && nextDefault && nextDefault.html.trim()) {
    return {
      swapped: true,
      signatureHtml: nextDefault.html,
      signatureId: nextDefault.id,
    };
  }

  return {
    swapped: false,
    signatureHtml: currentSignatureHtml,
    signatureId: currentSignatureId,
  };
}

export function applyExplicitSignatureHtml(
  signature: Pick<MailSignatureResource, 'id' | 'body_html'> | null,
): { readonly signatureHtml: string | null; readonly signatureId: string } {
  if (!signature || !signature.body_html.trim()) {
    return { signatureHtml: null, signatureId: '' };
  }
  return {
    signatureHtml: unwrapOuterSignatureDiv(signature.body_html),
    signatureId: signature.id,
  };
}

// ---------------------------------------------------------------------------
// Plain-text signature helpers
// ---------------------------------------------------------------------------

function lineWords(text: string): string {
  return text
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() !== '')
    .join('\n');
}

function isReplyQuoteStart(lines: readonly string[], index: number): boolean {
  const line = lines[index] ?? '';
  if (line.startsWith(FORWARD_HEADER_PREFIX)) return true;
  if (/wrote:\s*$/u.test(line) && (lines[index + 1] ?? '').startsWith('>')) return true;
  return false;
}

function isSignatureEndBoundary(lines: readonly string[], index: number): boolean {
  return isReplyQuoteStart(lines, index) || (lines[index] ?? '').startsWith('>');
}

function findPlainTextSignature(lines: readonly string[]): {
  readonly start: number;
  readonly end: number;
  readonly text: string;
} | null {
  const start = lines.indexOf(PLAIN_SIGNATURE_SEPARATOR);
  if (start < 0) return null;
  let end = lines.findIndex((_, index) => index > start && isSignatureEndBoundary(lines, index));
  if (end < 0) end = lines.length;
  while (end > start + 1 && lines[end - 1]!.trim() === '') end -= 1;
  return { start, end, text: lines.slice(start + 1, end).join('\n') };
}

function removePlainTextSignature(
  lines: readonly string[],
  found: { readonly start: number; readonly end: number },
): string {
  const head = lines.slice(0, found.start);
  const tail = lines.slice(found.end);
  while (head.length > 0 && head[head.length - 1]!.trim() === '') head.pop();
  while (tail.length > 0 && tail[0]!.trim() === '') tail.shift();
  if (head.length === 0) return tail.join('\n');
  if (tail.length === 0) return head.join('\n');
  return `${head.join('\n')}\n\n${tail.join('\n')}`;
}

function insertPlainTextSignature(
  body: string,
  lines: readonly string[],
  next: SignatureContent,
): string {
  const plainSig = `${PLAIN_SIGNATURE_SEPARATOR}\n${next.text}`;
  const quote = lines.findIndex((_, index) => isReplyQuoteStart(lines, index));
  if (quote < 0) {
    const trimmed = body.trimEnd();
    return trimmed ? `${trimmed}\n\n${plainSig}` : `\n\n${plainSig}`;
  }
  const before = lines.slice(0, quote).join('\n').trimEnd();
  return `${before}\n\n${plainSig}\n\n${lines.slice(quote).join('\n')}`;
}

export function swapSignatureOnIdentityChangeText(
  bodyText: string,
  oldDefault: SignatureContent | undefined,
  nextDefault: SignatureContent | undefined,
): string {
  if (oldDefault && nextDefault && oldDefault.id === nextDefault.id && oldDefault.text === nextDefault.text) {
    return bodyText;
  }
  const lines = bodyText.replace(/\r\n?/gu, '\n').split('\n');
  const found = findPlainTextSignature(lines);
  if (found) {
    if (!oldDefault || lineWords(found.text) !== lineWords(oldDefault.text)) {
      return bodyText;
    }
    if (nextDefault && nextDefault.text.trim()) {
      const head = lines.slice(0, found.start);
      const tail = lines.slice(found.end);
      return [...head, PLAIN_SIGNATURE_SEPARATOR, ...nextDefault.text.split('\n'), ...tail].join(
        '\n',
      );
    }
    return removePlainTextSignature(lines, found);
  }
  if (oldDefault || !nextDefault || !nextDefault.text.trim()) {
    return bodyText;
  }
  return insertPlainTextSignature(bodyText, lines, nextDefault);
}

export function applyExplicitSignatureText(
  bodyText: string,
  signature: Pick<MailSignatureResource, 'id' | 'body_html' | 'body_text'> | null,
): string {
  const lines = bodyText.replace(/\r\n?/gu, '\n').split('\n');
  const found = findPlainTextSignature(lines);
  const nextText = signature ? signature.body_text || htmlToPlainText(signature.body_html) : '';
  if (found) {
    if (signature && nextText.trim()) {
      const head = lines.slice(0, found.start);
      const tail = lines.slice(found.end);
      return [...head, PLAIN_SIGNATURE_SEPARATOR, ...nextText.split('\n'), ...tail].join('\n');
    }
    return removePlainTextSignature(lines, found);
  }
  if (!signature || !nextText.trim()) {
    return bodyText;
  }
  return insertPlainTextSignature(bodyText, lines, {
    id: signature.id,
    html: signature.body_html,
    text: nextText,
  });
}

export function convertRichPartsToPlainBody(
  bodyHtml: string,
  signature: Pick<MailSignatureResource, 'id' | 'body_html' | 'body_text'> | null,
  fallbackSignatureHtml?: string | null,
): string {
  const bodyPlain = htmlToPlainText(bodyHtml);
  const sigPlain = signature
    ? signature.body_text || htmlToPlainText(signature.body_html)
    : fallbackSignatureHtml
      ? htmlToPlainText(fallbackSignatureHtml)
      : '';
  if (!sigPlain.trim()) {
    return bodyPlain;
  }
  return bodyPlain
    ? `${bodyPlain}\n\n${PLAIN_SIGNATURE_SEPARATOR}\n${sigPlain}`
    : `${PLAIN_SIGNATURE_SEPARATOR}\n${sigPlain}`;
}

export function convertPlainBodyToRichParts(
  bodyText: string,
  signatures: readonly Pick<MailSignatureResource, 'id' | 'body_html' | 'body_text'>[],
): ExtractedBodyAndSignature {
  const lines = bodyText.replace(/\r\n?/gu, '\n').split('\n');
  const found = findPlainTextSignature(lines);
  if (!found) {
    return {
      bodyHtml: plainTextToHtml(bodyText),
      signatureHtml: null,
      signatureId: '',
    };
  }
  const withoutSig = removePlainTextSignature(lines, found);
  const sigWords = lineWords(found.text);
  const matched = signatures.find(
    (sig) =>
      (sig.body_text || htmlToPlainText(sig.body_html)).trim() !== '' &&
      lineWords(sig.body_text || htmlToPlainText(sig.body_html)) === sigWords,
  );
  if (matched) {
    return {
      bodyHtml: plainTextToHtml(withoutSig),
      signatureHtml: unwrapOuterSignatureDiv(matched.body_html),
      signatureId: matched.id,
    };
  }
  return {
    bodyHtml: plainTextToHtml(withoutSig),
    signatureHtml: plainTextToHtml(found.text),
    signatureId: null,
  };
}
