import {
  MAX_INLINE_PREVIEW_WIDTH,
  convertPickedImageForInlineInsert,
  isHeicImage,
  type ImageManipulatorAdapter,
} from './photo-converter';

describe('photo-converter (HEIC -> JPEG via expo-image-manipulator)', () => {
  it('detects HEIC and HEIF images by MIME type or filename extension', () => {
    expect(isHeicImage({ uri: 'file:///photo.HEIC' })).toBe(true);
    expect(isHeicImage({ uri: 'file:///photo.heif' })).toBe(true);
    expect(isHeicImage({ uri: 'file:///tmp/abc', mimeType: 'image/heic' })).toBe(true);
    expect(isHeicImage({ uri: 'file:///tmp/abc', mimeType: 'image/heif' })).toBe(true);
    expect(isHeicImage({ uri: 'file:///tmp/abc', fileName: 'IMG_42.HEIC' })).toBe(true);
    expect(isHeicImage({ uri: 'file:///photo.jpg', mimeType: 'image/jpeg' })).toBe(false);
    expect(isHeicImage({ uri: 'file:///photo.png', mimeType: 'image/png' })).toBe(false);
  });

  it('converts HEIC photos to full-res JPEG + preview-capped data: URL without upscaling', async () => {
    const calls: {
      uri: string;
      maxWidth?: number;
      format: string;
      base64: boolean;
    }[] = [];

    const adapter: ImageManipulatorAdapter = {
      async renderAndSave({ uri, maxWidth, format, base64 }) {
        calls.push({ uri, maxWidth, format, base64 });
        if (maxWidth && maxWidth < 4032) {
          return {
            uri: 'file:///cache/preview.jpg',
            width: maxWidth,
            height: Math.round((3024 * maxWidth) / 4032),
            base64: 'UFJFVklFVw==',
          };
        }
        return {
          uri: 'file:///cache/converted-full.jpg',
          width: 4032,
          height: 3024,
          base64: base64 ? 'RlVMTA==' : undefined,
        };
      },
    };

    const result = await convertPickedImageForInlineInsert(
      {
        uri: 'file:///photos/IMG_1001.HEIC',
        mimeType: 'image/heic',
        fileName: 'IMG_1001.HEIC',
        width: 4032,
        height: 3024,
      },
      { adapter, sizePreference: 'large' },
    );

    expect(result.convertedFromHeic).toBe(true);
    expect(result.mimeType).toBe('image/jpeg');
    expect(result.fileName).toBe('IMG_1001.jpg');
    expect(result.uploadUri).toBe('file:///cache/converted-full.jpg');
    expect(result.naturalWidth).toBe(4032);
    expect(result.naturalHeight).toBe(3024);
    expect(result.initialDisplayWidth).toBe(640);
    expect(result.previewDataUrl).toBe('data:image/jpeg;base64,UFJFVklFVw==');

    // First call converts full-res HEIC -> JPEG; second generates preview <= 1280px.
    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual({
      uri: 'file:///photos/IMG_1001.HEIC',
      maxWidth: undefined,
      format: 'jpeg',
      base64: false,
    });
    expect(calls[1]).toEqual({
      uri: 'file:///cache/converted-full.jpg',
      maxWidth: MAX_INLINE_PREVIEW_WIDTH,
      format: 'jpeg',
      base64: true,
    });
  });

  it('never upscales small images for either preview or initial display width', async () => {
    const calls: { maxWidth?: number }[] = [];
    const adapter: ImageManipulatorAdapter = {
      async renderAndSave({ maxWidth }) {
        calls.push({ maxWidth });
        return {
          uri: 'file:///cache/small-preview.jpg',
          width: 320,
          height: 240,
          base64: 'U01BTEw=',
        };
      },
    };

    const result = await convertPickedImageForInlineInsert(
      {
        uri: 'file:///photos/tiny.jpg',
        mimeType: 'image/jpeg',
        fileName: 'tiny.jpg',
        width: 320,
        height: 240,
      },
      { adapter, sizePreference: 'medium' },
    );

    expect(result.convertedFromHeic).toBe(false);
    expect(result.uploadUri).toBe('file:///photos/tiny.jpg');
    expect(result.naturalWidth).toBe(320);
    expect(result.initialDisplayWidth).toBeNull(); // 480 > 320 -> Original (never upscale)
    expect(result.previewDataUrl).toBe('data:image/jpeg;base64,U01BTEw=');
    // Preview must not request a width larger than 320px.
    expect(calls).toEqual([{ maxWidth: undefined }]);
  });
});
