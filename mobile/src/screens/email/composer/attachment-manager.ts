import { newIdempotencyKey } from '@outpost/api-client';
import {
  estimateComposeMessageBytes,
  type ComposeInlineImageMeta,
  type InlineImageSizePreset,
} from '@outpost/mail-composer-core';
import * as DocumentPicker from 'expo-document-picker';
import * as ImagePicker from 'expo-image-picker';

import { MOBILE_PROTOCOL_HEADER, normalizeInstanceUrl } from '../../../core/http';
import {
  assertNoLocalFileOrDataImageLeaks,
  createPendingInlineImageSrc,
  extractCanonicalInlineImageAttrs,
  isDraftImageURL,
  reverseMapInlineImagesToCanonical,
} from '../../../mail/composer-engine/inline-image-mapper';
import {
  convertPickedImageForInlineInsert,
  type ConvertPickedImageOptions,
  type ConvertedInlineImage,
  type PickedImageInput,
} from '../../../mail/composer-engine/photo-converter';
import type { DurableMailStagingStore } from '../../../storage/durable-staging';
import type { ComposerAttachmentItem } from './types';

export const DEFAULT_SMTP_MAX_MESSAGE_BYTES = 25 * 1024 * 1024;

const ALLOWED_HYDRATE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/bmp',
]);

const BASE64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const MAX_HYDRATED_IMAGE_CACHE_ENTRIES = 48;
const hydratedDraftImageCache = new Map<string, string>();

function makeImageCacheKey(instanceUrl: string, canonicalUrl: string): string {
  return `${normalizeInstanceUrl(instanceUrl)}${canonicalUrl}`;
}

export function cacheDraftImagePreview(
  instanceUrl: string | null | undefined,
  canonicalUrl: string,
  dataUrl: string,
): void {
  if (!instanceUrl || !canonicalUrl || !dataUrl) return;
  const key = makeImageCacheKey(instanceUrl, canonicalUrl);
  if (hydratedDraftImageCache.has(key)) {
    hydratedDraftImageCache.delete(key);
  }
  hydratedDraftImageCache.set(key, dataUrl);
  while (hydratedDraftImageCache.size > MAX_HYDRATED_IMAGE_CACHE_ENTRIES) {
    const oldest = hydratedDraftImageCache.keys().next().value;
    if (oldest !== undefined) {
      hydratedDraftImageCache.delete(oldest);
    } else {
      break;
    }
  }
}

export function getCachedDraftImagePreviews(
  bodyHtml: string,
  instanceUrl: string | null | undefined,
): {
  readonly previewMap: Record<string, string>;
  readonly missingUrls: readonly string[];
} {
  const previewMap: Record<string, string> = {};
  if (!bodyHtml || !instanceUrl) {
    return { previewMap, missingUrls: [] };
  }
  const images = extractCanonicalInlineImageAttrs(bodyHtml);
  const uniqueDraftUrls = [...new Set(images.map((img) => img.src).filter(isDraftImageURL))];
  const missingUrls: string[] = [];
  for (const canonicalUrl of uniqueDraftUrls) {
    const key = makeImageCacheKey(instanceUrl, canonicalUrl);
    const cached = hydratedDraftImageCache.get(key);
    if (cached) {
      // Refresh LRU recency.
      hydratedDraftImageCache.delete(key);
      hydratedDraftImageCache.set(key, cached);
      previewMap[canonicalUrl] = cached;
    } else {
      missingUrls.push(canonicalUrl);
    }
  }
  return { previewMap, missingUrls };
}

export function clearDraftImagePreviewCache(): void {
  hydratedDraftImageCache.clear();
}

function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 12_288; // Multiple of 3 bytes (16,384 base64 chars per chunk).
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const end = Math.min(offset + chunkSize, bytes.length);
    const chars: string[] = [];
    for (let i = offset; i < end; i += 3) {
      const b0 = bytes[i]!;
      const has1 = i + 1 < bytes.length;
      const has2 = i + 2 < bytes.length;
      const b1 = has1 ? bytes[i + 1]! : 0;
      const b2 = has2 ? bytes[i + 2]! : 0;
      const triple = (b0 << 16) | (b1 << 8) | b2;
      chars.push(
        BASE64_CHARS[(triple >> 18) & 63]!,
        BASE64_CHARS[(triple >> 12) & 63]!,
        has1 ? BASE64_CHARS[(triple >> 6) & 63]! : '=',
        has2 ? BASE64_CHARS[triple & 63]! : '=',
      );
    }
    chunks.push(chars.join(''));
  }
  return chunks.join('');
}

export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb >= 100 ? Math.round(kb) : Math.round(kb * 10) / 10} KB`;
  const mb = kb / 1024;
  const rounded = mb >= 10 ? Math.round(mb) : Math.round(mb * 10) / 10;
  return `${rounded} MB`;
}

function toInlineImageMeta(items: readonly ComposerAttachmentItem[]): ComposeInlineImageMeta[] {
  return items
    .filter((item) => item.inline && item.contentUrl)
    .map((item) => ({
      url: item.contentUrl!,
      sizeBytes: item.sizeBytes,
      contentType: item.contentType,
      width: item.width ?? undefined,
      height: item.height ?? undefined,
      animated: item.animated,
    }));
}

export interface AttachmentSizeCheckResult {
  readonly ok: boolean;
  readonly estimatedBytes: number;
  readonly limitBytes: number;
  readonly errorMessage: string | null;
}

export function validateTotalMessageSize(input: {
  readonly attachments: readonly ComposerAttachmentItem[];
  readonly inlineImages: readonly ComposerAttachmentItem[];
  readonly plainText: boolean;
  readonly bodyHtml: string;
  readonly bodyText: string;
  readonly quoteHtml: string;
  readonly smtpMaxMessageBytes: number;
}): AttachmentSizeCheckResult {
  const limitBytes =
    input.smtpMaxMessageBytes > 0 ? input.smtpMaxMessageBytes : DEFAULT_SMTP_MAX_MESSAGE_BYTES;
  const estimate = estimateComposeMessageBytes({
    attachments: input.attachments.filter((a) => !a.inline && !a.uploading && !a.error),
    inlineImages: toInlineImageMeta(input.inlineImages),
    uploads: input.attachments.filter((a) => !a.inline && a.uploading),
    plain: input.plainText,
    bodyHTML: input.bodyHtml,
    bodyText: input.bodyText,
    quoteHTML: input.quoteHtml,
  });

  if (estimate.messageBytes > limitBytes) {
    return {
      ok: false,
      estimatedBytes: estimate.messageBytes,
      limitBytes,
      errorMessage: `Message exceeds this account's ${formatByteSize(limitBytes)} size limit (${formatByteSize(estimate.messageBytes)} estimated). Remove attachments or resize inline images before sending.`,
    };
  }

  return {
    ok: true,
    estimatedBytes: estimate.messageBytes,
    limitBytes,
    errorMessage: null,
  };
}

export function validateAttachmentAgainstLimit(input: {
  readonly candidateFilename: string;
  readonly candidateSizeBytes: number;
  readonly existingAttachments: readonly ComposerAttachmentItem[];
  readonly inlineImages: readonly ComposerAttachmentItem[];
  readonly plainText: boolean;
  readonly bodyHtml: string;
  readonly bodyText: string;
  readonly quoteHtml: string;
  readonly smtpMaxMessageBytes: number;
}): AttachmentSizeCheckResult {
  const limitBytes =
    input.smtpMaxMessageBytes > 0 ? input.smtpMaxMessageBytes : DEFAULT_SMTP_MAX_MESSAGE_BYTES;
  const candidate: ComposerAttachmentItem = {
    id: '__candidate__',
    filename: input.candidateFilename,
    contentType: 'application/octet-stream',
    sizeBytes: Math.max(0, input.candidateSizeBytes),
    inline: false,
  };
  const estimate = estimateComposeMessageBytes({
    attachments: [
      ...input.existingAttachments.filter((a) => !a.inline && !a.uploading && !a.error),
      candidate,
    ],
    inlineImages: toInlineImageMeta(input.inlineImages),
    uploads: input.existingAttachments.filter((a) => !a.inline && a.uploading),
    plain: input.plainText,
    bodyHTML: input.bodyHtml,
    bodyText: input.bodyText,
    quoteHTML: input.quoteHtml,
  });

  if (estimate.messageBytes > limitBytes) {
    return {
      ok: false,
      estimatedBytes: estimate.messageBytes,
      limitBytes,
      errorMessage: `"${input.candidateFilename}" (${formatByteSize(input.candidateSizeBytes)}) would exceed this account's ${formatByteSize(limitBytes)} message size limit.`,
    };
  }

  return {
    ok: true,
    estimatedBytes: estimate.messageBytes,
    limitBytes,
    errorMessage: null,
  };
}

export async function prepareInlineImageInsert(
  input: PickedImageInput,
  options: ConvertPickedImageOptions = {},
): Promise<ConvertedInlineImage> {
  return convertPickedImageForInlineInsert(input, options);
}

export interface HydrateDraftInlineImagesResult {
  readonly previewMap: Record<string, string>;
  readonly hydratedCount: number;
}

/**
 * Fetches authenticated draft inline attachment URLs (`/api/v1/mail/drafts/{id}/attachments/{att_id}`)
 * with the session Bearer token in React Native and returns a `canonicalUrl -> data:image/...`
 * preview map for `ComposeEditorDom` so zero Bearer tokens ever enter the WebView.
 */
export async function hydrateDraftInlineImages(input: {
  readonly bodyHtml: string;
  readonly instanceUrl: string | null | undefined;
  readonly accessToken: string | null | undefined;
  readonly protocolRevision?: number;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
  readonly onImageHydrated?: (canonicalUrl: string, dataUrl: string) => void;
}): Promise<HydrateDraftInlineImagesResult> {
  if (!input.bodyHtml || !input.instanceUrl || !input.accessToken) {
    return { previewMap: {}, hydratedCount: 0 };
  }

  const normalizedOrigin = normalizeInstanceUrl(input.instanceUrl);
  const fetchFn = input.fetchImpl ?? globalThis.fetch;
  const protocolRevision = input.protocolRevision ?? 1;
  const { previewMap, missingUrls } = getCachedDraftImagePreviews(
    input.bodyHtml,
    input.instanceUrl,
  );
  let hydratedCount = Object.keys(previewMap).length;

  for (const [canonicalUrl, dataUrl] of Object.entries(previewMap)) {
    input.onImageHydrated?.(canonicalUrl, dataUrl);
  }

  if (missingUrls.length === 0) {
    return { previewMap, hydratedCount };
  }

  await Promise.all(
    missingUrls.map(async (canonicalUrl) => {
      try {
        const res = await fetchFn(`${normalizedOrigin}${canonicalUrl}`, {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${input.accessToken}`,
            [MOBILE_PROTOCOL_HEADER]: String(protocolRevision),
          },
          signal: input.signal,
        });
        if (!res.ok) return;
        const rawMime = (res.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
        const mime = ALLOWED_HYDRATE_MIMES.has(rawMime) ? rawMime : 'image/jpeg';
        const buffer = await res.arrayBuffer();
        const bytes = new Uint8Array(buffer);
        if (bytes.byteLength === 0) return;
        const dataUrl = `data:${mime};base64,${bytesToBase64(bytes)}`;
        previewMap[canonicalUrl] = dataUrl;
        cacheDraftImagePreview(input.instanceUrl, canonicalUrl, dataUrl);
        hydratedCount += 1;
        input.onImageHydrated?.(canonicalUrl, dataUrl);
      } catch {
        // Ignore per-image hydration errors so the rest of the draft still loads.
      }
    }),
  );

  return { previewMap, hydratedCount };
}

export interface ReverseMapSaveResult {
  readonly ok: boolean;
  readonly canonicalHtml: string;
  readonly leakedSrcs: readonly string[];
}

/**
 * Reverse-maps any preview `data:`/`file://` inline image URIs back to canonical
 * `/api/v1/mail/drafts/...` or `pending://inline/...` URLs before saving or queuing.
 */
export function reverseMapBodyHtmlForSave(
  bodyHtml: string,
  canonicalToPreview: Readonly<Record<string, string>>,
): ReverseMapSaveResult {
  const previewToCanonical = new Map<string, string>();
  for (const [canonical, preview] of Object.entries(canonicalToPreview)) {
    if (preview && canonical) {
      previewToCanonical.set(preview, canonical);
    }
  }
  const { canonicalHtml, unmappedLocalUris } = reverseMapInlineImagesToCanonical(
    bodyHtml,
    previewToCanonical,
  );
  const leakCheck = assertNoLocalFileOrDataImageLeaks(canonicalHtml);
  const allLeaks = [...new Set([...unmappedLocalUris, ...leakCheck.leakedSrcs])];
  return {
    ok: allLeaks.length === 0,
    canonicalHtml,
    leakedSrcs: allLeaks,
  };
}

export interface StagedInlineImageResult {
  readonly canonicalSrc: string;
  readonly previewDataUrl: string;
  readonly attachmentItem: ComposerAttachmentItem;
}

/**
 * Durably stages an offline inline photo in `#1088` `DurableMailStagingStore`
 * using a `pending://inline/<id>` placeholder compatible with both Gate 2's
 * Tiptap `InlineImage` schema and `#1088`'s chained upload replay rule.
 */
export async function prepareStagedInlineImageForOffline(input: {
  readonly stagingStore: DurableMailStagingStore;
  readonly draftLocalKey: string;
  readonly converted: ConvertedInlineImage;
  readonly bytes: Uint8Array;
  readonly stagedId?: string;
}): Promise<StagedInlineImageResult> {
  const stagedId = input.stagedId?.trim() || `stg_${newIdempotencyKey().replace(/-/g, '')}`;
  const placeholder = createPendingInlineImageSrc(stagedId);
  const record = await input.stagingStore.stageAttachment({
    id: stagedId,
    draftLocalKey: input.draftLocalKey,
    placeholderId: placeholder,
    filename: input.converted.fileName,
    contentType: input.converted.mimeType,
    bytes: input.bytes,
    isInline: true,
    width: input.converted.naturalWidth || null,
    height: input.converted.naturalHeight || null,
  });

  const canonicalSrc = record.placeholderId ?? placeholder;
  return {
    canonicalSrc,
    previewDataUrl: input.converted.previewDataUrl,
    attachmentItem: {
      id: record.id,
      localStagedId: record.id,
      filename: record.filename,
      contentType: record.contentType,
      sizeBytes: record.byteSize,
      inline: true,
      contentUrl: canonicalSrc,
      width: record.width,
      height: record.height,
    },
  };
}

export interface PickedLocalFile {
  readonly uri: string;
  readonly filename: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly width?: number | null;
  readonly height?: number | null;
}

export interface ComposerAttachmentPickers {
  pickPhotoFromCamera(): Promise<PickedLocalFile | null>;
  pickPhotoFromLibrary(): Promise<PickedLocalFile | null>;
  pickDocument(): Promise<PickedLocalFile | null>;
  readFileBytes(uri: string): Promise<Uint8Array>;
}

export function createDefaultComposerAttachmentPickers(): ComposerAttachmentPickers {
  return {
    async pickPhotoFromCamera() {
      const perm = await ImagePicker.requestCameraPermissionsAsync();
      if (!perm.granted) return null;
      const result = await ImagePicker.launchCameraAsync({
        mediaTypes: ['images'],
        quality: 1,
      });
      if (result.canceled || !result.assets?.[0]) return null;
      const asset = result.assets[0];
      return {
        uri: asset.uri,
        filename: asset.fileName ?? 'camera-photo.jpg',
        mimeType: asset.mimeType ?? 'image/jpeg',
        sizeBytes: asset.fileSize ?? 0,
        width: asset.width ?? null,
        height: asset.height ?? null,
      };
    },
    async pickPhotoFromLibrary() {
      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        quality: 1,
      });
      if (result.canceled || !result.assets?.[0]) return null;
      const asset = result.assets[0];
      return {
        uri: asset.uri,
        filename: asset.fileName ?? 'photo.jpg',
        mimeType: asset.mimeType ?? 'image/jpeg',
        sizeBytes: asset.fileSize ?? 0,
        width: asset.width ?? null,
        height: asset.height ?? null,
      };
    },
    async pickDocument() {
      const result = await DocumentPicker.getDocumentAsync({
        multiple: false,
        copyToCacheDirectory: true,
      });
      if (result.canceled || !result.assets?.[0]) return null;
      const asset = result.assets[0];
      return {
        uri: asset.uri,
        filename: asset.name || 'attachment',
        mimeType: asset.mimeType ?? 'application/octet-stream',
        sizeBytes: asset.size ?? 0,
      };
    },
    async readFileBytes(uri: string) {
      const response = await fetch(uri);
      const buf = await response.arrayBuffer();
      return new Uint8Array(buf);
    },
  };
}

export type { InlineImageSizePreset };
