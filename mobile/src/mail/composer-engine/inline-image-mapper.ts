import {
  INLINE_IMAGE_PRESETS,
  activePresetForWidth,
  enabledPresetsForWidth,
  estimateComposeMessageBytes,
  estimatedInlineImageBytes,
  inlineImageWidthTargetsFromHTML,
  isAllowedInlineImageURL,
  isDraftImageURL,
  isPendingInlineImageURL,
  isPresetDisabled,
  parseInlineImageStyleWidth,
  parseInlineImageWidthAttr,
  presetWidthFor,
  resolveDefaultInlineImageWidth,
  sanitizeInlineImageWidth,
  targetImageDimensions,
  type ComposeInlineImageMeta,
  type InlineImagePresetOption,
  type InlineImageSizePreset,
} from '@outpost/mail-composer-core';

export {
  INLINE_IMAGE_PRESETS,
  activePresetForWidth,
  enabledPresetsForWidth,
  estimateComposeMessageBytes,
  estimatedInlineImageBytes,
  inlineImageWidthTargetsFromHTML,
  isAllowedInlineImageURL,
  isDraftImageURL,
  isPendingInlineImageURL,
  isPresetDisabled,
  parseInlineImageStyleWidth,
  parseInlineImageWidthAttr,
  presetWidthFor,
  resolveDefaultInlineImageWidth,
  sanitizeInlineImageWidth,
  targetImageDimensions,
  type ComposeInlineImageMeta,
  type InlineImagePresetOption,
  type InlineImageSizePreset,
};

const IMG_TAG_RE = /<img\b([^>]*)>/giu;
const ATTR_RE = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gu;

interface ParsedImgAttr {
  name: string;
  value: string;
}

function decodeBasicEntities(value: string): string {
  return value
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');
}

function escapeAttrValue(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function parseImgAttrs(rawAttrs: string): ParsedImgAttr[] {
  const attrs: ParsedImgAttr[] = [];
  for (const match of rawAttrs.matchAll(ATTR_RE)) {
    const name = (match[1] ?? '').toLowerCase();
    if (!name) continue;
    const rawVal = match[2] ?? match[3] ?? match[4] ?? '';
    attrs.push({ name, value: decodeBasicEntities(rawVal) });
  }
  return attrs;
}

function serializeImgTag(attrs: readonly ParsedImgAttr[]): string {
  const parts = attrs.map((attr) => `${attr.name}="${escapeAttrValue(attr.value)}"`);
  return parts.length > 0 ? `<img ${parts.join(' ')}>` : '<img>';
}

function lookupMap(
  map: ReadonlyMap<string, string> | Readonly<Record<string, string>>,
  key: string,
): string | undefined {
  if (map instanceof Map) {
    return map.get(key);
  }
  return (map as Readonly<Record<string, string>>)[key];
}

export function createPendingInlineImageSrc(localId: string): string {
  const sanitized = localId.replace(/[^A-Za-z0-9_-]/gu, '');
  if (!sanitized) {
    throw new Error('createPendingInlineImageSrc requires at least one alphanumeric identifier character');
  }
  return `pending://inline/${sanitized}`;
}

export interface HydrateInlineImagesResult {
  readonly previewHtml: string;
  readonly hydratedCount: number;
}

/**
 * Replaces canonical `/api/v1/mail/drafts/{id}/attachments/{att_id}` (or
 * `pending://inline/<id>`) image `src` attributes with hydrated preview URLs
 * (`data:` or local preview URIs) while recording `data-canonical-src` and
 * preserving `alt` and `width`.
 */
export function hydrateInlineImagesForPreview(
  html: string,
  canonicalToPreview: ReadonlyMap<string, string> | Readonly<Record<string, string>>,
): HydrateInlineImagesResult {
  if (!html) return { previewHtml: '', hydratedCount: 0 };
  let hydratedCount = 0;
  const previewHtml = html.replace(IMG_TAG_RE, (fullMatch, rawAttrs: string) => {
    const attrs = parseImgAttrs(rawAttrs);
    const srcAttr = attrs.find((attr) => attr.name === 'src');
    if (!srcAttr) return fullMatch;
    const canonical = srcAttr.value.trim();
    const preview = lookupMap(canonicalToPreview, canonical);
    if (!preview) return fullMatch;

    hydratedCount += 1;
    const nextAttrs: ParsedImgAttr[] = [];
    let wroteCanonical = false;
    for (const attr of attrs) {
      if (attr.name === 'src') {
        nextAttrs.push({ name: 'src', value: preview });
        nextAttrs.push({ name: 'data-canonical-src', value: canonical });
        wroteCanonical = true;
      } else if (attr.name === 'data-canonical-src') {
        if (!wroteCanonical) {
          nextAttrs.push({ name: 'data-canonical-src', value: canonical });
          wroteCanonical = true;
        }
      } else {
        nextAttrs.push(attr);
      }
    }
    return serializeImgTag(nextAttrs);
  });
  return { previewHtml, hydratedCount };
}

export interface ReverseMapInlineImagesResult {
  readonly canonicalHtml: string;
  readonly unmappedLocalUris: readonly string[];
}

function isLocalOrInlinePreviewSrc(src: string): boolean {
  const lower = src.trim().toLowerCase();
  return lower.startsWith('file://') || lower.startsWith('data:') || lower.startsWith('blob:') || lower.startsWith('content://');
}

/**
 * Maps any preview `data:` / `file://` image `src` values back to their
 * canonical `/api/v1/mail/drafts/{id}/attachments/{att_id}` (or
 * `pending://inline/<id>`) URLs, strips `data-canonical-src`, preserves `alt`
 * and `width`, and reports any unmapped local URIs.
 */
export function reverseMapInlineImagesToCanonical(
  html: string,
  previewToCanonical: ReadonlyMap<string, string> | Readonly<Record<string, string>>,
): ReverseMapInlineImagesResult {
  if (!html) return { canonicalHtml: '', unmappedLocalUris: [] };
  const unmappedLocalUris: string[] = [];

  const canonicalHtml = html.replace(IMG_TAG_RE, (fullMatch, rawAttrs: string) => {
    const attrs = parseImgAttrs(rawAttrs);
    const srcAttr = attrs.find((attr) => attr.name === 'src');
    if (!srcAttr) return fullMatch;

    const currentSrc = srcAttr.value.trim();
    const canonicalAttr = attrs.find((attr) => attr.name === 'data-canonical-src')?.value.trim();
    const mapped =
      lookupMap(previewToCanonical, currentSrc) ??
      (canonicalAttr && isAllowedInlineImageURL(canonicalAttr, { allowPending: true })
        ? canonicalAttr
        : undefined);

    const finalSrc = mapped ?? currentSrc;
    if (!mapped && isLocalOrInlinePreviewSrc(finalSrc)) {
      unmappedLocalUris.push(finalSrc);
    }

    const nextAttrs = attrs
      .filter((attr) => attr.name !== 'data-canonical-src')
      .map((attr) => (attr.name === 'src' ? { name: 'src', value: finalSrc } : attr));

    return serializeImgTag(nextAttrs);
  });

  return { canonicalHtml, unmappedLocalUris };
}

/**
 * Replaces `pending://inline/<id>` staging URLs with server-assigned canonical
 * `/api/v1/mail/drafts/{id}/attachments/{att_id}` URLs once upload finishes.
 */
export function resolvePendingToCanonicalHtml(
  html: string,
  pendingToCanonical: ReadonlyMap<string, string> | Readonly<Record<string, string>>,
): string {
  if (!html) return '';
  return html.replace(IMG_TAG_RE, (fullMatch, rawAttrs: string) => {
    const attrs = parseImgAttrs(rawAttrs);
    const srcAttr = attrs.find((attr) => attr.name === 'src');
    if (!srcAttr) return fullMatch;
    const mapped = lookupMap(pendingToCanonical, srcAttr.value.trim());
    if (!mapped) return fullMatch;
    const nextAttrs = attrs.map((attr) =>
      attr.name === 'src' ? { name: 'src', value: mapped } : attr,
    );
    return serializeImgTag(nextAttrs);
  });
}

export interface CanonicalInlineImageAttrs {
  readonly src: string;
  readonly alt: string;
  readonly width: number | null;
}

export function extractCanonicalInlineImageAttrs(html: string): CanonicalInlineImageAttrs[] {
  const results: CanonicalInlineImageAttrs[] = [];
  if (!html) return results;
  for (const match of html.matchAll(IMG_TAG_RE)) {
    const attrs = parseImgAttrs(match[1] ?? '');
    const src = attrs.find((attr) => attr.name === 'src')?.value.trim() ?? '';
    if (!src) continue;
    const alt = attrs.find((attr) => attr.name === 'alt')?.value ?? '';
    const widthRaw = attrs.find((attr) => attr.name === 'width')?.value ?? null;
    const styleRaw = attrs.find((attr) => attr.name === 'style')?.value ?? null;
    const width = parseInlineImageWidthAttr(widthRaw) ?? parseInlineImageStyleWidth(styleRaw);
    results.push({ src, alt, width });
  }
  return results;
}

export function assertNoLocalFileOrDataImageLeaks(html: string): {
  readonly ok: boolean;
  readonly leakedSrcs: readonly string[];
} {
  const leakedSrcs: string[] = [];
  for (const img of extractCanonicalInlineImageAttrs(html)) {
    if (isLocalOrInlinePreviewSrc(img.src)) {
      leakedSrcs.push(img.src);
    }
  }
  return { ok: leakedSrcs.length === 0, leakedSrcs };
}
