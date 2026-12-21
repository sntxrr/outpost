import type { AutomaticFileCache } from '../storage/automatic-file-cache';

/**
 * Raster image types the Markdown editor may show inline. SVG is excluded:
 * it is a document format, and the editor only ever receives pixels.
 */
export const INLINE_IMAGE_MIME_ALLOWLIST: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/bmp',
]);

/**
 * Largest image the editor inlines as a `data:` URL. Bigger images show the
 * "Image unavailable" fallback instead of pushing tens of megabytes of base64
 * across the native ↔ WebView bridge.
 */
export const MAX_INLINE_IMAGE_BYTES = 12 * 1024 * 1024;

/** LRU cache category for inline Note and Drive Markdown images. */
export const MARKDOWN_IMAGE_CACHE_CATEGORY = 'markdown-images';

const DATA_URL_RE = /^data:(image\/[a-z0-9.+-]+);base64,[A-Za-z0-9+/]+={0,2}$/;

export function normalizeImageMime(raw: string | null | undefined): string | null {
  const mime = raw?.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (mime === 'image/jpg' || mime === 'image/pjpeg') return 'image/jpeg';
  return INLINE_IMAGE_MIME_ALLOWLIST.has(mime) ? mime : null;
}

/**
 * Accepts only base64 `data:` URLs whose type is on the raster allowlist.
 * The editor web view calls this before setting any `<img src>`, so a
 * `https:` URL (which would need a Bearer token) or an SVG never renders.
 */
export function isAllowedInlineImageDataUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = DATA_URL_RE.exec(value);
  return Boolean(match && normalizeImageMime(match[1]) === match[1]);
}

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export function bytesToBase64(bytes: Uint8Array): string {
  let out = '';
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
    out += BASE64_ALPHABET[(n >> 18) & 63]! + BASE64_ALPHABET[(n >> 12) & 63]!
      + BASE64_ALPHABET[(n >> 6) & 63]! + BASE64_ALPHABET[n & 63]!;
  }
  const rest = bytes.length - i;
  if (rest === 1) {
    const n = bytes[i]! << 16;
    out += `${BASE64_ALPHABET[(n >> 18) & 63]!}${BASE64_ALPHABET[(n >> 12) & 63]!}==`;
  } else if (rest === 2) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8);
    out += `${BASE64_ALPHABET[(n >> 18) & 63]!}${BASE64_ALPHABET[(n >> 12) & 63]!}${BASE64_ALPHABET[(n >> 6) & 63]!}=`;
  }
  return out;
}

/** Sniffs the real image type from magic bytes so a mislabeled file never passes the allowlist. */
export function sniffRasterMime(bytes: Uint8Array): string | null {
  const b = bytes;
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return 'image/gif';
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46
    && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp';
  if (b.length >= 12 && b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70
    && b[8] === 0x61 && b[9] === 0x76 && b[10] === 0x69 && (b[11] === 0x66 || b[11] === 0x73)) return 'image/avif';
  if (b.length >= 2 && b[0] === 0x42 && b[1] === 0x4d) return 'image/bmp';
  return null;
}

export interface HydrateAttachmentImageInput {
  readonly attachmentId: string;
  /** Version key (`id:modified_at:size`) so an edited image never serves stale bytes. */
  readonly versionKey: string;
  readonly instanceUrl: string;
  readonly getAccessToken: () => Promise<string | null>;
  readonly cache: AutomaticFileCache;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
  readonly maxBytes?: number;
}

/**
 * Loads a Drive image through the `2 GiB` LRU automatic cache and returns it
 * as a raster `data:` URL for the editor web view.
 *
 * - The cache key carries the version (`id@modified_at:size`), so a cached
 *   copy opens offline with no network call and an edited image is fetched
 *   fresh (older versions of the same image are dropped).
 * - The Bearer token stays on the native side: the web view only ever sees
 *   the finished `data:` URL.
 * - Only bytes that really are PNG, JPEG, GIF, WebP, AVIF, or BMP pass,
 *   whatever the server's `Content-Type` says.
 *
 * Returns `null` for non-raster or oversized files and any failure.
 */
export async function hydrateAttachmentImageDataUrl(input: HydrateAttachmentImageInput): Promise<string | null> {
  const id = input.attachmentId.trim();
  if (!id) return null;
  const cacheKey = `markdown-image:${id}@${input.versionKey}`;
  const maxBytes = input.maxBytes ?? MAX_INLINE_IMAGE_BYTES;
  const signal = input.signal;

  // The same image embedded twice shares one load. Each caller's own signal
  // only decides whether that caller still wants the answer.
  let shared = inFlightImageLoads.get(cacheKey);
  if (!shared) {
    shared = loadImageBytes({ ...input, attachmentId: id, maxBytes, signal: undefined }, cacheKey).finally(() => {
      inFlightImageLoads.delete(cacheKey);
    });
    inFlightImageLoads.set(cacheKey, shared);
  }
  const bytes = await shared;
  if (!bytes || signal?.aborted) return null;
  const mime = sniffRasterMime(bytes);
  if (!mime) return null;
  return `data:${mime};base64,${bytesToBase64(bytes)}`;
}

const inFlightImageLoads = new Map<string, Promise<Uint8Array | null>>();

async function loadImageBytes(
  {
    attachmentId: id,
    instanceUrl,
    getAccessToken,
    cache,
    fetchImpl,
    maxBytes = MAX_INLINE_IMAGE_BYTES,
  }: HydrateAttachmentImageInput,
  cacheKey: string,
): Promise<Uint8Array | null> {
  const keyPrefix = `markdown-image:${id}@`;
  try {
    let bytes: Uint8Array | null = null;
    const cached = await cache.get(cacheKey);
    if (cached) {
      if (cached.sizeBytes > maxBytes) return null;
      bytes = await cache.readBytes(cacheKey);
    }
    if (!bytes) {
      let parsed: URL;
      try {
        parsed = new URL(instanceUrl);
      } catch {
        return null;
      }
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
      const token = await getAccessToken();
      if (!token) return null;
      // Drop older versions of this image; loads are shared per version, so
      // this never removes a copy another caller is about to read.
      await cache.removeByPrefix(keyPrefix);
      const result = await cache.fetchOrRevalidate({
        cacheKey,
        url: `${parsed.origin}/api/v1/drive/items/${encodeURIComponent(id)}/content`,
        category: MARKDOWN_IMAGE_CACHE_CATEGORY,
        headers: { Authorization: `Bearer ${token}`, Accept: 'image/*' },
        ...(fetchImpl ? { fetchImpl } : {}),
      });
      if (result.status !== 'downloaded' && result.status !== 'revalidated' && result.status !== 'hit') {
        return null;
      }
      if (result.entry.sizeBytes > maxBytes) return null;
      bytes = await cache.readBytes(cacheKey);
    }
    if (!bytes || bytes.length === 0 || bytes.length > maxBytes) return null;
    return bytes;
  } catch {
    return null;
  }
}
