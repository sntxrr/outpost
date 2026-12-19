import {
  ImageManipulator,
  SaveFormat,
  type ImageResult,
} from 'expo-image-manipulator';
import {
  resolveDefaultInlineImageWidth,
  type InlineImageSizePreset,
} from '@outpost/mail-composer-core';

export const MAX_INLINE_PREVIEW_WIDTH = 1280;
export const DEFAULT_JPEG_QUALITY = 0.88;
export const PREVIEW_JPEG_QUALITY = 0.78;

export interface PickedImageInput {
  readonly uri: string;
  readonly mimeType?: string | null;
  readonly fileName?: string | null;
  readonly width?: number | null;
  readonly height?: number | null;
}

export interface ImageManipulatorRenderParams {
  readonly uri: string;
  readonly maxWidth?: number;
  readonly format: 'jpeg' | 'png' | 'webp';
  readonly compress: number;
  readonly base64: boolean;
}

export interface ImageManipulatorAdapter {
  readonly renderAndSave: (params: ImageManipulatorRenderParams) => Promise<ImageResult>;
}

function toSaveFormat(format: 'jpeg' | 'png' | 'webp'): SaveFormat {
  if (format === 'png') return SaveFormat.PNG;
  if (format === 'webp') return SaveFormat.WEBP;
  return SaveFormat.JPEG;
}

export const defaultImageManipulatorAdapter: ImageManipulatorAdapter = {
  async renderAndSave({ uri, maxWidth, format, compress, base64 }) {
    const context = ImageManipulator.manipulate(
      uri,
      maxWidth ? { maxWidth } : undefined,
    );
    try {
      const imageRef = await context.renderAsync();
      try {
        return await imageRef.saveAsync({
          format: toSaveFormat(format),
          compress,
          base64,
        });
      } finally {
        imageRef.release();
      }
    } finally {
      context.release();
    }
  },
};

const HEIC_MIME_RE = /^image\/hei[cf](?:-sequence)?$/iu;
const HEIC_EXT_RE = /\.hei[cf](?:[?#].*)?$/iu;

export function isHeicImage(input: Pick<PickedImageInput, 'uri' | 'mimeType' | 'fileName'>): boolean {
  if (input.mimeType && HEIC_MIME_RE.test(input.mimeType.trim())) {
    return true;
  }
  if (input.fileName && HEIC_EXT_RE.test(input.fileName.trim())) {
    return true;
  }
  return HEIC_EXT_RE.test(input.uri.trim());
}

function replaceHeicExtensionWithJpg(fileName: string | null | undefined): string {
  const base = (fileName ?? '').trim() || 'inline-photo.jpg';
  if (HEIC_EXT_RE.test(base)) {
    return base.replace(/\.hei[cf]$/iu, '.jpg');
  }
  return base;
}

export interface ConvertedInlineImage {
  readonly uploadUri: string;
  readonly previewDataUrl: string;
  readonly mimeType: string;
  readonly fileName: string;
  readonly naturalWidth: number;
  readonly naturalHeight: number;
  readonly initialDisplayWidth: number | null;
  readonly convertedFromHeic: boolean;
}

export interface ConvertPickedImageOptions {
  readonly adapter?: ImageManipulatorAdapter;
  readonly sizePreference?: InlineImageSizePreset | null;
  readonly maxPreviewWidth?: number;
}

/**
 * Prepares a camera/photo-picker image for inline insertion into the Mail
 * composer:
 * 1. Converts HEIC/HEIF photos to full-resolution JPEG via `expo-image-manipulator`
 *    so the uploaded `cid:` attachment is universally readable by email clients.
 * 2. Generates a preview-capped `data:image/jpeg;base64,...` (default max 1280px,
 *    never upscaling) so the Expo `"use dom"` Tiptap composer renders the image
 *    identically in Metro dev (`http://`) and production (`file://`) bundles
 *    without exposing local `file://` URIs.
 * 3. Resolves the initial display width from the user's preset preference
 *    (default Large 640px) without ever upscaling past `naturalWidth`.
 */
export async function convertPickedImageForInlineInsert(
  input: PickedImageInput,
  options: ConvertPickedImageOptions = {},
): Promise<ConvertedInlineImage> {
  const adapter = options.adapter ?? defaultImageManipulatorAdapter;
  const maxPreviewWidth = options.maxPreviewWidth ?? MAX_INLINE_PREVIEW_WIDTH;
  const convertedFromHeic = isHeicImage(input);

  let uploadUri = input.uri;
  let naturalWidth = input.width && input.width > 0 ? Math.round(input.width) : 0;
  let naturalHeight = input.height && input.height > 0 ? Math.round(input.height) : 0;
  let mimeType = input.mimeType?.trim() || 'image/jpeg';
  let fileName = input.fileName?.trim() || 'inline-photo.jpg';

  if (convertedFromHeic) {
    const converted = await adapter.renderAndSave({
      uri: input.uri,
      format: 'jpeg',
      compress: DEFAULT_JPEG_QUALITY,
      base64: false,
    });
    uploadUri = converted.uri;
    naturalWidth = converted.width || naturalWidth;
    naturalHeight = converted.height || naturalHeight;
    mimeType = 'image/jpeg';
    fileName = replaceHeicExtensionWithJpg(input.fileName);
  }

  const needsDownscaleForPreview = naturalWidth > maxPreviewWidth;
  const previewResult = await adapter.renderAndSave({
    uri: uploadUri,
    ...(needsDownscaleForPreview ? { maxWidth: maxPreviewWidth } : {}),
    format: 'jpeg',
    compress: PREVIEW_JPEG_QUALITY,
    base64: true,
  });

  if (naturalWidth <= 0 && previewResult.width > 0) {
    naturalWidth = previewResult.width;
  }
  if (naturalHeight <= 0 && previewResult.height > 0) {
    naturalHeight = previewResult.height;
  }

  if (!previewResult.base64) {
    throw new Error('expo-image-manipulator did not return base64 data for inline image preview');
  }

  const initialDisplayWidth = resolveDefaultInlineImageWidth(
    options.sizePreference ?? 'large',
    naturalWidth > 0 ? naturalWidth : null,
  );

  return {
    uploadUri,
    previewDataUrl: `data:image/jpeg;base64,${previewResult.base64}`,
    mimeType,
    fileName,
    naturalWidth,
    naturalHeight,
    initialDisplayWidth,
    convertedFromHeic,
  };
}
