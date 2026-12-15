import { Node, type Editor } from '@tiptap/react';
import type { Node as DocNode } from '@tiptap/pm/model';
import { Selection, type Transaction } from '@tiptap/pm/state';
import type { ComposeInlineImage } from './drafts';

// The address of an image stored on a draft. The server serves it only to
// the draft's own Workspace, and swaps it for a cid: reference when the
// message is sent, so the recipient never sees this address.
const draftImage = /^\/api\/v1\/mail\/drafts\/drf_[A-Za-z0-9_-]+\/attachments\/att_[A-Za-z0-9_-]+$/u;

export function isDraftImageURL(src: string | null | undefined): src is string {
  return typeof src === 'string' && draftImage.test(src);
}

export type InlineImageSizePreset = 'small' | 'medium' | 'large' | 'original';

export interface InlineImagePresetOption {
  readonly key: InlineImageSizePreset;
  readonly label: string;
  readonly width: number | null;
}

export const MIN_INLINE_IMAGE_WIDTH = 1;
export const MAX_INLINE_IMAGE_WIDTH = 4096;
// Matches internal/mail/inline_image.go's maxInlineImagePixels: images above
// 50 MP are skipped by send-time downscaling and sent at original bytes.
export const MAX_INLINE_IMAGE_PIXELS = 50_000_000;

export const INLINE_IMAGE_PRESETS: readonly InlineImagePresetOption[] = [
  { key: 'small', label: 'Small', width: 240 },
  { key: 'medium', label: 'Medium', width: 480 },
  { key: 'large', label: 'Large', width: 640 },
  { key: 'original', label: 'Original', width: null },
];

export function presetWidthFor(preset: InlineImageSizePreset): number | null {
  return INLINE_IMAGE_PRESETS.find((option) => option.key === preset)?.width ?? null;
}

export function activePresetForWidth(width: number | null): InlineImageSizePreset | null {
  if (width === null) return 'original';
  return INLINE_IMAGE_PRESETS.find((option) => option.width === width)?.key ?? null;
}

export function sanitizeInlineImageWidth(raw: unknown): number | null {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return null;
    const rounded = Math.round(raw);
    return rounded >= MIN_INLINE_IMAGE_WIDTH && rounded <= MAX_INLINE_IMAGE_WIDTH ? rounded : null;
  }
  if (typeof raw === 'string') {
    return parseInlineImageWidthAttr(raw);
  }
  return null;
}

// Parses an HTML width attribute (e.g. "480" or "480px") into a bounded pixel
// integer matching internal/mail/inline_image.go's parseHTMLWidthAttr.
export function parseInlineImageWidthAttr(raw: string | null | undefined): number | null {
  if (!raw) return null;
  let value = raw.trim();
  if (value.length >= 2 && value.slice(-2).toLowerCase() === 'px') {
    value = value.slice(0, -2).trim();
  }
  if (!/^\d+$/u.test(value)) return null;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(parsed) || parsed < MIN_INLINE_IMAGE_WIDTH || parsed > MAX_INLINE_IMAGE_WIDTH) {
    return null;
  }
  return parsed;
}

function parseCSSPixelValue(raw: string): number | null {
  if (raw.length < 3 || raw.slice(-2).toLowerCase() !== 'px') return null;
  const numStr = raw.slice(0, -2).trim();
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/u.test(numStr)) return null;
  const parsed = Number.parseFloat(numStr);
  if (!Number.isFinite(parsed)) return null;
  const rounded = Math.round(parsed);
  return rounded >= MIN_INLINE_IMAGE_WIDTH && rounded <= MAX_INLINE_IMAGE_WIDTH ? rounded : null;
}

// Parses a fixed pixel width from an inline style attribute (e.g. "width: 350px;"),
// matching internal/mail/inline_image.go's parseStylePixelWidth. A later non-pixel
// width declaration (such as width: 100% or width: auto) clears an earlier pixel width.
export function parseInlineImageStyleWidth(style: string | null | undefined): number | null {
  if (!style) return null;
  let found: number | null = null;
  for (const decl of style.split(';')) {
    const colon = decl.indexOf(':');
    if (colon < 0) continue;
    const prop = decl.slice(0, colon).trim().toLowerCase();
    if (prop !== 'width') continue;
    let val = decl.slice(colon + 1).trim();
    if (val.toLowerCase().endsWith('!important')) {
      val = val.slice(0, -'!important'.length).trim();
    }
    found = parseCSSPixelValue(val);
  }
  return found;
}

export function parseInlineImageWidthFromElement(element: Pick<Element, 'getAttribute'>): number | null {
  return parseInlineImageWidthAttr(element.getAttribute('width'))
    ?? parseInlineImageStyleWidth(element.getAttribute('style'));
}

// Presets wider than the image's natural width are disabled so Compose never upscales.
export function isPresetDisabled(preset: InlineImageSizePreset, naturalWidth: number | null | undefined): boolean {
  const width = presetWidthFor(preset);
  if (width === null) return false;
  if (naturalWidth == null || naturalWidth <= 0) return false;
  return width > naturalWidth;
}

export function enabledPresetsForWidth(naturalWidth: number | null | undefined): InlineImagePresetOption[] {
  return INLINE_IMAGE_PRESETS.filter((option) => !isPresetDisabled(option.key, naturalWidth));
}

// Steps through enabled presets for live ArrowLeft/ArrowRight/Home/End navigation.
export function stepEnabledPreset(
  current: InlineImageSizePreset | null,
  direction: 'prev' | 'next' | 'first' | 'last',
  naturalWidth: number | null | undefined,
): InlineImagePresetOption {
  const enabled = enabledPresetsForWidth(naturalWidth);
  if (direction === 'first') return enabled[0]!;
  if (direction === 'last') return enabled[enabled.length - 1]!;
  const index = current ? enabled.findIndex((option) => option.key === current) : -1;
  if (index < 0) {
    return direction === 'prev' ? enabled[enabled.length - 1]! : enabled[0]!;
  }
  const delta = direction === 'next' ? 1 : -1;
  return enabled[(index + delta + enabled.length) % enabled.length]!;
}

// Resolves the initial display width for a newly pasted or dropped inline image
// from the User's remembered mail_inline_image_size preference (defaulting to Large
// when wider than 640 px), capped at natural width so images are never upscaled.
export function resolveDefaultInlineImageWidth(
  preference: InlineImageSizePreset | null | undefined,
  naturalWidth: number | null | undefined,
): number | null {
  const target = presetWidthFor(preference ?? 'large');
  if (target === null) return null;
  if (naturalWidth == null || naturalWidth <= target) return null;
  return target;
}

export function targetImageDimensions(
  displayWidth: number | null,
  naturalWidth: number | null | undefined,
  naturalHeight: number | null | undefined,
): { width: number; height: number | null } | null {
  const natW = naturalWidth && naturalWidth > 0 ? naturalWidth : null;
  const natH = naturalHeight && naturalHeight > 0 ? naturalHeight : null;
  if (displayWidth !== null) {
    const height = natW && natH ? Math.max(1, Math.round((natH * displayWidth) / natW)) : null;
    return { width: displayWidth, height };
  }
  if (natW) {
    return { width: natW, height: natH };
  }
  return null;
}

// Conservatively estimates the post-downscale byte size of an inline image for
// the contextual readout and Compose's payload size warning. Mirrors #946's
// send-time 2x HiDPI downscaler: Original images, GIFs, animated images,
// >50 MP images, and images already at or below 2x target display width stay
// at exact bytes; larger resized static images scale by their 2x target
// pixel-area ratio.
export function estimatedInlineImageBytes(
  image: Pick<ComposeInlineImage, 'sizeBytes' | 'contentType' | 'width' | 'height' | 'animated'>,
  displayWidth: number | null,
): { bytes: number; estimated: boolean } {
  if (image.sizeBytes <= 0) return { bytes: 0, estimated: false };
  if (displayWidth === null) return { bytes: image.sizeBytes, estimated: false };
  if (image.animated || image.contentType?.toLowerCase() === 'image/gif') {
    return { bytes: image.sizeBytes, estimated: false };
  }
  if (!image.width || image.width <= 0) {
    return { bytes: image.sizeBytes, estimated: false };
  }
  if (image.height && image.height > 0 && image.width * image.height > MAX_INLINE_IMAGE_PIXELS) {
    return { bytes: image.sizeBytes, estimated: false };
  }
  const hiDpiWidth = displayWidth * 2;
  if (image.width <= hiDpiWidth) {
    return { bytes: image.sizeBytes, estimated: false };
  }
  const scale = hiDpiWidth / image.width;
  const areaRatio = scale * scale;
  const bytes = Math.min(image.sizeBytes, Math.max(1, Math.ceil(image.sizeBytes * areaRatio)));
  return { bytes, estimated: true };
}

const basicHTMLEntities: Record<string, string> = {
  '&amp;': '&',
  '&quot;': '"',
  '&#39;': "'",
  '&lt;': '<',
  '&gt;': '>',
};

function decodeBasicHTMLEntities(value: string): string {
  return value.replace(/&(?:amp|quot|#39|lt|gt);/gu, (entity) => basicHTMLEntities[entity] ?? entity);
}

// Inspects composer HTML and returns the effective display width required for
// each referenced inline image URL in allowedURLs. When an image appears more
// than once, the largest width wins and Original (null) beats any resized width,
// matching internal/mail/inline_image.go's inlineImageWidthTargets.
export function inlineImageWidthTargetsFromHTML(
  html: string,
  allowedURLs: ReadonlySet<string>,
): Map<string, number | null> {
  const targets = new Map<string, number | null>();
  if (!html || allowedURLs.size === 0) return targets;
  const imgTagRe = /<img\b([^>]*)>/giu;
  const attrRe = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gu;
  for (const match of html.matchAll(imgTagRe)) {
    const rawAttrs = match[1] ?? '';
    let src = '';
    let widthAttr: string | null = null;
    let styleAttr: string | null = null;
    for (const attr of rawAttrs.matchAll(attrRe)) {
      const name = (attr[1] ?? '').toLowerCase();
      const rawVal = attr[2] ?? attr[3] ?? attr[4] ?? '';
      if (name === 'src') src = decodeBasicHTMLEntities(rawVal).trim();
      else if (name === 'width') widthAttr = decodeBasicHTMLEntities(rawVal);
      else if (name === 'style') styleAttr = decodeBasicHTMLEntities(rawVal);
    }
    if (!src || !allowedURLs.has(src)) continue;
    const width = parseInlineImageWidthAttr(widthAttr) ?? parseInlineImageStyleWidth(styleAttr);
    if (!targets.has(src)) {
      targets.set(src, width);
      continue;
    }
    const prev = targets.get(src) ?? null;
    if (prev === null || width === null) {
      targets.set(src, null);
    } else if (width > prev) {
      targets.set(src, width);
    }
  }
  return targets;
}

// encodedBytes mirrors attachments.tsx's encodedSize (base64 turns every 57
// bytes into a 76-character line plus CRLF).
function encodedBytes(bytes: number): number {
  return Math.ceil(bytes / 57) * 78;
}

export interface ComposePayloadEstimate {
  messageBytes: number;
  hasEstimatedInlineImages: boolean;
  // Encoded regular attachments + pending uploads + text body/quote bytes,
  // matching the server's regularEncoded half of the 2x raw inline draft cap.
  regularEncodedBytes: number;
  // Total raw (pre-downscale, pre-base64) bytes of referenced inline images,
  // matching the server's inlineRaw half of the 2x raw inline draft cap.
  inlineRawBytes: number;
}

export function estimateComposeMessageBytes({
  attachments,
  inlineImages,
  uploads,
  plain,
  bodyHTML,
  bodyText,
  quoteHTML,
}: {
  attachments: readonly { sizeBytes: number }[];
  inlineImages: readonly ComposeInlineImage[];
  uploads: readonly { sizeBytes: number; error?: string }[];
  plain: boolean;
  bodyHTML: string;
  bodyText: string;
  quoteHTML: string;
}): ComposePayloadEstimate {
  let regularEncodedBytes = (plain ? bodyText.length : bodyHTML.length * 2) + quoteHTML.length * 2;
  for (const attachment of attachments) {
    regularEncodedBytes += encodedBytes(attachment.sizeBytes);
  }
  for (const upload of uploads) {
    if (!upload.error) regularEncodedBytes += encodedBytes(upload.sizeBytes);
  }
  let inlineEncodedBytes = 0;
  let inlineRawBytes = 0;
  let hasEstimatedInlineImages = false;
  if (!plain && inlineImages.length > 0 && bodyHTML) {
    const allowedURLs = new Set(inlineImages.map((image) => image.url));
    const widthTargets = inlineImageWidthTargetsFromHTML(bodyHTML, allowedURLs);
    const seen = new Set<string>();
    for (const image of inlineImages) {
      if (seen.has(image.url) || !widthTargets.has(image.url)) continue;
      seen.add(image.url);
      inlineRawBytes += image.sizeBytes;
      const { bytes, estimated } = estimatedInlineImageBytes(image, widthTargets.get(image.url) ?? null);
      if (estimated) hasEstimatedInlineImages = true;
      inlineEncodedBytes += encodedBytes(bytes);
    }
  }
  return {
    messageBytes: regularEncodedBytes + inlineEncodedBytes,
    hasEstimatedInlineImages,
    regularEncodedBytes,
    inlineRawBytes,
  };
}

// Reports whether a ProseMirror document position sits inside a Signature block
// (<div data-signature>). Signature images are never auto-resized and are
// skipped by the contextual sizing bar.
export function isInsideSignature(doc: DocNode, pos: number): boolean {
  const clamped = Math.max(0, Math.min(pos, doc.content.size));
  const resolved = doc.resolve(clamped);
  for (let depth = resolved.depth; depth > 0; depth -= 1) {
    if (resolved.node(depth).type.name === 'signature') return true;
  }
  return false;
}

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    inlineImage: {
      insertInlineImage: (attrs: { src: string; alt?: string; width?: number | null }) => ReturnType;
    };
  }
}

// An image pasted or dropped into the body. Only images stored on a draft
// load: any other <img> in HTML handed to the editor is dropped, so a quote
// or a pasted page can never make the composer fetch a remote address.
export const InlineImage = Node.create({
  name: 'inlineImage',
  group: 'block',
  atom: true,
  draggable: true,
  selectable: true,

  addAttributes() {
    return {
      src: { default: null },
      alt: { default: '' },
      width: { default: null },
    };
  },

  parseHTML() {
    return [{
      tag: 'img[src]',
      getAttrs: (element) => {
        const src = element.getAttribute('src');
        if (!isDraftImageURL(src)) return false;
        return {
          src,
          alt: element.getAttribute('alt') ?? '',
          width: parseInlineImageWidthFromElement(element),
        };
      },
    }];
  },

  renderHTML({ node }) {
    const width = sanitizeInlineImageWidth(node.attrs.width);
    const attrs: Record<string, string> = {
      class: 'compose-inline-image',
      src: String(node.attrs.src ?? ''),
      alt: typeof node.attrs.alt === 'string' ? node.attrs.alt : '',
    };
    if (width !== null) {
      attrs.width = String(width);
    }
    return ['img', attrs];
  },

  addCommands() {
    return {
      insertInlineImage: (attrs) => ({ commands }) => isDraftImageURL(attrs.src) &&
        commands.insertContent({
          type: this.name,
          attrs: {
            src: attrs.src,
            alt: attrs.alt ?? '',
            width: sanitizeInlineImageWidth(attrs.width),
          },
        }),
    };
  },
});

// pinCursor remembers where the cursor is and follows that place as the text
// changes, so images that finish uploading later land where they were pasted
// or dropped. insert puts the stored images there, in order, and lets go.
// When the editor was replaced meanwhile, they go at its cursor instead.
export function pinCursor(editor: Editor) {
  let at = pinPosition(editor.state.doc, editor.state.selection.from);
  const follow = ({ transaction }: { transaction: Transaction }) => {
    at = transaction.mapping.map(at, -1);
  };
  editor.on('transaction', follow);
  return (current: Editor | null, images: { src: string; alt?: string; width?: number | null }[]) => {
    editor.off('transaction', follow);
    const valid = images.filter((image) => isDraftImageURL(image.src));
    if (!current || valid.length === 0) return;
    const sameEditor = current === editor && !editor.isDestroyed;
    const targetPos = sameEditor
      ? Math.min(at, current.state.doc.content.size)
      : current.state.selection.from;
    const inSignature = isInsideSignature(current.state.doc, targetPos);
    const nodes = valid.map((image) => ({
      type: 'inlineImage',
      attrs: {
        src: image.src,
        alt: image.alt ?? '',
        width: inSignature ? null : sanitizeInlineImageWidth(image.width),
      },
    }));
    if (sameEditor) {
      current.chain().focus().insertContentAt(targetPos, nodes).run();
    } else {
      current.chain().focus().insertContent(nodes).run();
    }
  };
}

// pinPosition is the place to follow for a cursor at `from`. A click below
// the last line can leave the cursor between blocks instead of in the text.
// Followed from there, the place would slide past everything typed next, so
// it moves to the end of the block before it.
export function pinPosition(doc: DocNode, from: number): number {
  const place = doc.resolve(from);
  return place.parent.inlineContent ? from : Selection.near(place, -1).to;
}
