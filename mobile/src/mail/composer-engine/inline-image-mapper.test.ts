import {
  INLINE_IMAGE_PRESETS,
  activePresetForWidth,
  assertNoLocalFileOrDataImageLeaks,
  createPendingInlineImageSrc,
  extractCanonicalInlineImageAttrs,
  hydrateInlineImagesForPreview,
  isPresetDisabled,
  resolveDefaultInlineImageWidth,
  resolvePendingToCanonicalHtml,
  reverseMapInlineImagesToCanonical,
} from './inline-image-mapper';

const CANONICAL_A = '/api/v1/mail/drafts/drf_01ABC/attachments/att_01XYZ';
const CANONICAL_B = '/api/v1/mail/drafts/drf_01ABC/attachments/att_02QRS';
const DATA_PREVIEW_A = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/';
const LOCAL_FILE_B = 'file:///var/mobile/Containers/Data/staged-photo.jpg';

describe('inline-image-mapper (canonical URL hydration & reverse-mapping)', () => {
  it('hydrates canonical draft URLs to preview URLs while preserving alt and width', () => {
    const canonicalHtml =
      `<p>Before</p><img class="compose-inline-image" src="${CANONICAL_A}" alt="Architecture diagram" width="480"><p>After</p>`;

    const { previewHtml, hydratedCount } = hydrateInlineImagesForPreview(canonicalHtml, {
      [CANONICAL_A]: DATA_PREVIEW_A,
    });

    expect(hydratedCount).toBe(1);
    expect(previewHtml).toContain(`src="${DATA_PREVIEW_A}"`);
    expect(previewHtml).toContain(`data-canonical-src="${CANONICAL_A}"`);
    expect(previewHtml).toContain('alt="Architecture diagram"');
    expect(previewHtml).toContain('width="480"');
  });

  it('reverse-maps preview data: and file:// URLs back to canonical URLs with zero leaks', () => {
    const editedHtml =
      `<p>Updated</p>` +
      `<img class="compose-inline-image" src="${DATA_PREVIEW_A}" data-canonical-src="${CANONICAL_A}" alt="Architecture diagram" width="640">` +
      `<img class="compose-inline-image" src="${LOCAL_FILE_B}" alt="Whiteboard photo" width="240">`;

    const { canonicalHtml, unmappedLocalUris } = reverseMapInlineImagesToCanonical(editedHtml, {
      [DATA_PREVIEW_A]: CANONICAL_A,
      [LOCAL_FILE_B]: CANONICAL_B,
    });

    expect(unmappedLocalUris).toEqual([]);
    expect(canonicalHtml).toContain(`src="${CANONICAL_A}"`);
    expect(canonicalHtml).toContain(`src="${CANONICAL_B}"`);
    expect(canonicalHtml).not.toContain('data-canonical-src');
    expect(canonicalHtml).not.toContain('file://');
    expect(canonicalHtml).not.toContain('data:image/');

    expect(extractCanonicalInlineImageAttrs(canonicalHtml)).toEqual([
      { src: CANONICAL_A, alt: 'Architecture diagram', width: 640 },
      { src: CANONICAL_B, alt: 'Whiteboard photo', width: 240 },
    ]);
    expect(assertNoLocalFileOrDataImageLeaks(canonicalHtml)).toEqual({
      ok: true,
      leakedSrcs: [],
    });
  });

  it('flags any unmapped file:// or data: image src leaks', () => {
    const leakyHtml = `<p>Oops</p><img src="file:///tmp/photo.jpg" alt="leak">`;
    const reverse = reverseMapInlineImagesToCanonical(leakyHtml, {});
    expect(reverse.unmappedLocalUris).toEqual(['file:///tmp/photo.jpg']);
    expect(assertNoLocalFileOrDataImageLeaks(leakyHtml)).toEqual({
      ok: false,
      leakedSrcs: ['file:///tmp/photo.jpg'],
    });
  });

  it('swaps mobile pending://inline/ staging URLs to canonical draft attachment URLs', () => {
    const pending = createPendingInlineImageSrc('local_01');
    const html = `<img class="compose-inline-image" src="${pending}" alt="Receipt" width="480">`;
    const resolved = resolvePendingToCanonicalHtml(html, { [pending]: CANONICAL_A });
    expect(resolved).toBe(
      `<img class="compose-inline-image" src="${CANONICAL_A}" alt="Receipt" width="480">`,
    );
  });

  it('enforces resize presets (240 / 480 / 640 / Original) without ever upscaling', () => {
    expect(INLINE_IMAGE_PRESETS.map((p) => [p.key, p.width])).toEqual([
      ['small', 240],
      ['medium', 480],
      ['large', 640],
      ['original', null],
    ]);

    // A 320px wide image allows Small (240) & Original, but disables Medium (480) & Large (640).
    expect(isPresetDisabled('small', 320)).toBe(false);
    expect(isPresetDisabled('medium', 320)).toBe(true);
    expect(isPresetDisabled('large', 320)).toBe(true);
    expect(isPresetDisabled('original', 320)).toBe(false);

    // Default initial width caps at natural width (never upscaling).
    expect(resolveDefaultInlineImageWidth('large', 1600)).toBe(640);
    expect(resolveDefaultInlineImageWidth('large', 500)).toBeNull();
    expect(resolveDefaultInlineImageWidth('small', 200)).toBeNull();
    expect(activePresetForWidth(480)).toBe('medium');
    expect(activePresetForWidth(null)).toBe('original');
  });
});
