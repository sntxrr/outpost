import {
  clearDraftImagePreviewCache,
  formatByteSize,
  getCachedDraftImagePreviews,
  hydrateDraftInlineImages,
  prepareInlineImageInsert,
  prepareStagedInlineImageForOffline,
  reverseMapBodyHtmlForSave,
  validateAttachmentAgainstLimit,
  validateTotalMessageSize,
} from './attachment-manager';
import type { ImageManipulatorAdapter } from '../../../mail/composer-engine/photo-converter';
import type { DurableMailStagingStore, StagedMailAttachmentRecord } from '../../../storage/durable-staging';
import type { ComposerAttachmentItem } from './types';

describe('composer attachment & inline cid: image manager', () => {
  describe('oversized-attachment validation against smtp_max_message_bytes', () => {
    it('rejects a new attachment whose MIME-encoded size would exceed smtp_max_message_bytes', () => {
      const limit = 10 * 1024 * 1024; // 10 MiB
      const existing: ComposerAttachmentItem[] = [
        {
          id: 'att_1',
          filename: 'deck.pdf',
          contentType: 'application/pdf',
          sizeBytes: 5 * 1024 * 1024, // ~6.8 MiB base64 encoded
          inline: false,
        },
      ];

      const check = validateAttachmentAgainstLimit({
        candidateFilename: 'video.mov',
        candidateSizeBytes: 3 * 1024 * 1024, // + ~4.1 MiB -> ~10.9 MiB > 10 MiB
        existingAttachments: existing,
        inlineImages: [],
        plainText: false,
        bodyHtml: '<p>Hi</p>',
        bodyText: '',
        quoteHtml: '',
        smtpMaxMessageBytes: limit,
      });

      expect(check.ok).toBe(false);
      expect(check.errorMessage).toContain('video.mov');
      expect(check.errorMessage).toContain('10 MB');
      expect(check.errorMessage).not.toMatch(/drive/i);
    });

    it('accepts an attachment that fits within smtp_max_message_bytes', () => {
      const limit = 25 * 1024 * 1024;
      const check = validateAttachmentAgainstLimit({
        candidateFilename: 'notes.pdf',
        candidateSizeBytes: 1_500_000,
        existingAttachments: [],
        inlineImages: [],
        plainText: false,
        bodyHtml: '<p>Notes</p>',
        bodyText: '',
        quoteHtml: '',
        smtpMaxMessageBytes: limit,
      });

      expect(check.ok).toBe(true);
      expect(check.errorMessage).toBeNull();
    });

    it('validates total message size when switching to an account with a tighter smtp_max_message_bytes', () => {
      const result = validateTotalMessageSize({
        attachments: [
          {
            id: 'att_big',
            filename: 'archive.zip',
            contentType: 'application/zip',
            sizeBytes: 8 * 1024 * 1024,
            inline: false,
          },
        ],
        inlineImages: [],
        plainText: false,
        bodyHtml: '<p>Big file</p>',
        bodyText: '',
        quoteHtml: '',
        smtpMaxMessageBytes: 5 * 1024 * 1024,
      });
      expect(result.ok).toBe(false);
      expect(result.errorMessage).toContain('5 MB');
    });

    it('formats human-readable byte sizes', () => {
      expect(formatByteSize(512)).toBe('512 B');
      expect(formatByteSize(2048)).toBe('2 KB');
      expect(formatByteSize(10 * 1024 * 1024)).toBe('10 MB');
    });
  });

  describe('inline cid: image presets, HEIC conversion, hydration, reverse-mapping & offline staging', () => {
    const fakeManipulator: ImageManipulatorAdapter = {
      async renderAndSave(params) {
        return {
          uri: params.uri.replace(/\.heic$/i, '.jpg'),
          width: params.maxWidth ? Math.min(params.maxWidth, 1600) : 1600,
          height: 1200,
          base64: params.base64 ? 'AAECAw==' : undefined,
        };
      },
    };

    it('converts HEIC photos to JPEG and honors mail_inline_image_size without upscaling', async () => {
      const large = await prepareInlineImageInsert(
        {
          uri: 'file:///photos/IMG_001.HEIC',
          mimeType: 'image/heic',
          fileName: 'IMG_001.HEIC',
          width: 1600,
          height: 1200,
        },
        {
          sizePreference: 'medium',
          adapter: fakeManipulator,
        },
      );

      expect(large.convertedFromHeic).toBe(true);
      expect(large.mimeType).toBe('image/jpeg');
      expect(large.fileName).toBe('IMG_001.jpg');
      expect(large.initialDisplayWidth).toBe(480);
      expect(large.previewDataUrl).toBe('data:image/jpeg;base64,AAECAw==');

      // Small photo (200px wide) must never upscale for Medium (480px) or Large (640px).
      const smallManipulator: ImageManipulatorAdapter = {
        async renderAndSave(params) {
          return {
            uri: params.uri,
            width: 200,
            height: 150,
            base64: params.base64 ? 'AAECAw==' : undefined,
          };
        },
      };
      const small = await prepareInlineImageInsert(
        {
          uri: 'file:///photos/icon.png',
          mimeType: 'image/png',
          fileName: 'icon.png',
          width: 200,
          height: 150,
        },
        {
          sizePreference: 'large',
          adapter: smallManipulator,
        },
      );
      expect(small.initialDisplayWidth).toBeNull();
    });

    it('hydrates authenticated server draft inline image URLs to preview data URLs, caches them, and streams callbacks', async () => {
      clearDraftImagePreviewCache();
      const canonicalUrl = '/api/v1/mail/drafts/drf_1/attachments/att_img1';
      const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const fakeFetch: typeof fetch = jest.fn(async (input, init) => {
        const headers = new Headers(init?.headers);
        expect(headers.get('Authorization')).toBe('Bearer tok_secret_123');
        expect(String(input)).toBe(`https://mail.example${canonicalUrl}`);
        return new Response(pngBytes, {
          status: 200,
          headers: { 'Content-Type': 'image/png' },
        });
      });

      const streamed: string[] = [];
      const hydrated = await hydrateDraftInlineImages({
        bodyHtml: `<p>Photo:</p><img src="${canonicalUrl}" alt="Sunset" width="480">`,
        instanceUrl: 'https://mail.example',
        accessToken: 'tok_secret_123',
        fetchImpl: fakeFetch,
        onImageHydrated: (url) => streamed.push(url),
      });

      expect(streamed).toEqual([canonicalUrl]);
      expect(hydrated.previewMap[canonicalUrl]).toMatch(/^data:image\/png;base64,/);
      expect(hydrated.previewMap[canonicalUrl]).not.toContain('tok_secret_123');

      // Second hydration hits the in-memory LRU cache without another network fetch!
      const cached = getCachedDraftImagePreviews(
        `<p>Photo:</p><img src="${canonicalUrl}" alt="Sunset">`,
        'https://mail.example',
      );
      expect(cached.missingUrls).toEqual([]);
      expect(cached.previewMap[canonicalUrl]).toBe(hydrated.previewMap[canonicalUrl]);

      await hydrateDraftInlineImages({
        bodyHtml: `<p>Photo:</p><img src="${canonicalUrl}" alt="Sunset" width="480">`,
        instanceUrl: 'https://mail.example',
        accessToken: 'tok_secret_123',
        fetchImpl: fakeFetch,
      });
      expect(fakeFetch).toHaveBeenCalledTimes(1);

      const previewUrl = hydrated.previewMap[canonicalUrl]!;
      const saved = reverseMapBodyHtmlForSave(
        `<p>Photo:</p><img src="${previewUrl}" alt="Sunset" width="480">`,
        hydrated.previewMap,
      );
      expect(saved.ok).toBe(true);
      expect(saved.canonicalHtml).toBe(
        `<p>Photo:</p><img src="${canonicalUrl}" alt="Sunset" width="480">`,
      );
      clearDraftImagePreviewCache();
    });

    it('stages offline inline photos durably via #1088 DurableMailStagingStore with pending://inline/ placeholders', async () => {
      const stagedRecord: StagedMailAttachmentRecord = {
        id: 'stg_photo_1',
        draftLocalKey: 'local_drf_1',
        pendingChangeId: null,
        placeholderId: 'pending://inline/stg_photo_1',
        localRelPath: 'mail-attachments/drf_1/stg_photo_1.jpg',
        absolutePath: '/durable/pending-uploads/mail-attachments/drf_1/stg_photo_1.jpg',
        filename: 'IMG_001.jpg',
        contentType: 'image/jpeg',
        byteSize: 4,
        isInline: true,
        width: 1600,
        height: 1200,
        serverDraftId: null,
        serverAttachmentId: null,
        serverContentUrl: null,
        status: 'staged',
        createdAt: '2026-05-11T14:00:00Z',
        updatedAt: '2026-05-11T14:00:00Z',
      };
      const stageAttachment = jest.fn(async () => stagedRecord);
      const fakeStagingStore = {
        stageAttachment,
      } as unknown as DurableMailStagingStore;

      const staged = await prepareStagedInlineImageForOffline({
        stagingStore: fakeStagingStore,
        draftLocalKey: 'local_drf_1',
        stagedId: 'stg_photo_1',
        converted: {
          uploadUri: 'file:///tmp/IMG_001.jpg',
          previewDataUrl: 'data:image/jpeg;base64,AAECAw==',
          mimeType: 'image/jpeg',
          fileName: 'IMG_001.jpg',
          naturalWidth: 1600,
          naturalHeight: 1200,
          initialDisplayWidth: 640,
          convertedFromHeic: true,
        },
        bytes: new Uint8Array([0, 1, 2, 3]),
      });

      expect(stageAttachment).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'stg_photo_1',
          draftLocalKey: 'local_drf_1',
          placeholderId: 'pending://inline/stg_photo_1',
          filename: 'IMG_001.jpg',
          contentType: 'image/jpeg',
          isInline: true,
          width: 1600,
          height: 1200,
        }),
      );
      expect(staged.canonicalSrc).toBe('pending://inline/stg_photo_1');
      expect(staged.attachmentItem.localStagedId).toBe('stg_photo_1');
      expect(staged.attachmentItem.inline).toBe(true);
    });
  });
});
