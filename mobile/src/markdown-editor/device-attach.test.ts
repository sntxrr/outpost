import { createOutpostClient } from '@outpost/api-client';
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator';

import type { DriveTransferManager, DriveTransfersSnapshot } from '@/screens/drive/drive-transfer-manager';
import type { PickedDriveUploadAsset } from '@/screens/drive/device-upload-pickers';
import type { UploadJob } from '@/storage';

import {
  ATTACH_HEIC_JPEG_QUALITY,
  CAMERA_PERMISSION_DENIED_MESSAGE,
  createDeviceAttachSources,
  createTransferManagerAttachUploader,
  defaultConvertHeicToJpeg,
  heicToJpegFileName,
  insertAttachmentMarkdownIntoDoc,
  isHeicUploadAsset,
  markdownFrontmatterEndOffset,
  resolveAttachmentUploadPlan,
} from './device-attach';

describe('resolveAttachmentUploadPlan (notes_attachment_destination)', () => {
  const inNoteFolder = { parentId: 'fld_sub', noteFolderId: 'fld_work' };
  const looseNote = { parentId: 'fld_loose', noteFolderId: null };

  it('puts attachments in `attachments/` of the Note folder, or of the file’s own folder outside one', () => {
    expect(resolveAttachmentUploadPlan({ location: 'note_folder' }, inNoteFolder)).toEqual({
      baseId: 'fld_work',
      folders: ['attachments'],
    });
    // Preferences not loaded yet: the same default.
    expect(resolveAttachmentUploadPlan(null, looseNote)).toEqual({ baseId: 'fld_loose', folders: ['attachments'] });
  });

  it('uses the document’s own folder for same_folder and the chosen folder (or root) for custom', () => {
    expect(resolveAttachmentUploadPlan({ location: 'same_folder' }, inNoteFolder)).toEqual({
      baseId: 'fld_sub',
      folders: [],
    });
    expect(resolveAttachmentUploadPlan({ location: 'custom', folder_id: 'fld_media' }, inNoteFolder)).toEqual({
      baseId: 'fld_media',
      folders: [],
    });
    expect(resolveAttachmentUploadPlan({ location: 'custom' }, inNoteFolder)).toEqual({ baseId: null, folders: [] });
  });

  it('files Scratchpad attachments under Notes/ instead of the Workspace root', () => {
    const scratchpad = { parentId: null, noteFolderId: null, standalone: true };
    expect(resolveAttachmentUploadPlan({ location: 'note_folder' }, scratchpad)).toEqual({
      baseId: null,
      folders: ['Notes', 'attachments'],
    });
    expect(resolveAttachmentUploadPlan({ location: 'same_folder' }, scratchpad)).toEqual({
      baseId: null,
      folders: ['Notes'],
    });
  });
});

function makeJob(overrides: Partial<UploadJob>): UploadJob {
  return {
    id: 'upl_1',
    localRelPath: 'upl_1.upload',
    targetParentId: 'fld_att',
    filename: 'clip.mov',
    mimeType: null,
    byteSize: 8 * 1024 * 1024,
    idempotencyKey: 'k',
    tier: 'tus',
    status: 'uploading',
    collisionPolicy: 'keep_both',
    interactive: false,
    bytesUploaded: 0,
    attemptCount: 1,
    tusUploadUrl: null,
    ifMatch: null,
    targetItemId: null,
    lastError: null,
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  } as UploadJob;
}

function fakeManager(initial: UploadJob) {
  let uploads: UploadJob[] = [initial];
  const listeners = new Set<() => void>();
  const enqueueUpload = jest.fn(async () => initial);
  const manager = {
    enqueueUpload,
    getSnapshot: () => ({ uploads }) as unknown as DriveTransfersSnapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as DriveTransferManager;
  const settle = (job: UploadJob) => {
    uploads = [job];
    for (const listener of [...listeners]) listener();
  };
  return { manager, enqueueUpload, settle, listenerCount: () => listeners.size };
}

describe('createTransferManagerAttachUploader', () => {
  it('uploads with keep-both and waits for a background (native tus) upload to finish', async () => {
    const { manager, enqueueUpload, settle, listenerCount } = fakeManager(makeJob({ status: 'uploading' }));
    const upload = createTransferManagerAttachUploader(manager);
    const pending = upload({ uri: 'file:///picker/clip.mov', name: 'clip.mov', size: 8 }, 'fld_att');
    await waitForListener(listenerCount);
    settle(makeJob({ status: 'completed', targetItemId: 'itm_clip' }));
    await expect(pending).resolves.toEqual({ id: 'itm_clip' });
    expect(enqueueUpload).toHaveBeenCalledWith(
      expect.objectContaining({ sourceUri: 'file:///picker/clip.mov', parentId: 'fld_att', interactive: false }),
    );
    expect(listenerCount()).toBe(0);
  });

  it('fails the attach with the upload’s error when it fails or needs a retry', async () => {
    const { manager, settle, listenerCount } = fakeManager(makeJob({ status: 'uploading' }));
    const pending = createTransferManagerAttachUploader(manager)({ uri: 'file:///a', name: 'a.jpg' }, null);
    await waitForListener(listenerCount);
    settle(makeJob({ status: 'needs_retry', lastError: 'Connection lost.' }));
    await expect(pending).rejects.toThrow('Connection lost.');
  });

  it('settles immediately with a clear error when a large upload enters waiting_wifi or paused instead of hanging', async () => {
    const wifi = fakeManager(makeJob({ status: 'waiting_wifi', filename: 'movie.mov' }));
    await expect(
      createTransferManagerAttachUploader(wifi.manager)({ uri: 'file:///movie.mov', name: 'movie.mov' }, null),
    ).rejects.toThrow(/waiting for Wi-Fi/);
    expect(wifi.listenerCount()).toBe(0);

    const paused = fakeManager(makeJob({ status: 'uploading', filename: 'clip.mov' }));
    const pendingPaused = createTransferManagerAttachUploader(paused.manager)(
      { uri: 'file:///clip.mov', name: 'clip.mov' },
      null,
    );
    await waitForListener(paused.listenerCount);
    paused.settle(makeJob({ status: 'paused', filename: 'clip.mov' }));
    await expect(pendingPaused).rejects.toThrow(/paused/);
    expect(paused.listenerCount()).toBe(0);
  });
});

/** Resolves once the uploader has subscribed (it awaits `enqueueUpload` first). */
async function waitForListener(listenerCount: () => number): Promise<void> {
  for (let turn = 0; turn < 100 && listenerCount() === 0; turn++) {
    await Promise.resolve();
  }
  expect(listenerCount()).toBe(1);
}

describe('HEIC/HEIF detection and JPEG filename normalization', () => {
  it('detects HEIC and HEIF assets by MIME type, filename, or URI', () => {
    expect(isHeicUploadAsset({ uri: 'file:///tmp/IMG_1.HEIC', name: 'IMG_1.HEIC' })).toBe(true);
    expect(isHeicUploadAsset({ uri: 'file:///tmp/photo.heif?v=1', name: 'photo' })).toBe(true);
    expect(isHeicUploadAsset({ uri: 'file:///tmp/blob', name: 'Capture-1', mimeType: 'image/heic' })).toBe(true);
    expect(isHeicUploadAsset({ uri: 'file:///tmp/blob', name: 'Capture-1', mimeType: 'image/heif-sequence; charset=binary' })).toBe(true);
    expect(isHeicUploadAsset({ uri: 'file:///tmp/photo.jpg', name: 'photo.jpg', mimeType: 'image/jpeg' })).toBe(false);
    expect(isHeicUploadAsset({ uri: 'file:///tmp/clip.mov', name: 'clip.mov', mimeType: 'video/quicktime' })).toBe(false);
  });

  it('rewrites HEIC/HEIF extensions to .jpg and appends .jpg when extensionless', () => {
    expect(heicToJpegFileName('IMG_1024.HEIC')).toBe('IMG_1024.jpg');
    expect(heicToJpegFileName('portrait.heif')).toBe('portrait.jpg');
    expect(heicToJpegFileName('Capture-1')).toBe('Capture-1.jpg');
    expect(heicToJpegFileName('already.JPEG')).toBe('already.JPEG');
    expect(heicToJpegFileName('   ')).toBe('photo.jpg');
  });
});

describe('insertAttachmentMarkdownIntoDoc (WebView recovery insertion helper)', () => {
  it('inserts at the remembered caret offset when valid and outside YAML frontmatter', () => {
    expect(insertAttachmentMarkdownIntoDoc('Hello world', '![[photo.jpg]]', 6)).toBe('Hello ![[photo.jpg]]world');
  });

  it('never inserts inside YAML frontmatter (matching core BOM, ..., trailing spaces, empty & CRLF rules) and appends cleanly', () => {
    const withFm = '---\ntags: [work]\n---\nBody line';
    expect(insertAttachmentMarkdownIntoDoc(withFm, '![[photo.jpg]]', 4)).toBe(`${withFm}\n![[photo.jpg]]`);

    // BOM + trailing spaces + `...` closer
    const withBomDots = '\uFEFF---  \ntags: [work]\n...  \nBody';
    const bomEnd = markdownFrontmatterEndOffset(withBomDots);
    expect(withBomDots.slice(bomEnd)).toBe('Body');
    expect(insertAttachmentMarkdownIntoDoc(withBomDots, '![[photo.jpg]]', 6)).toBe(
      `${withBomDots}\n![[photo.jpg]]`,
    );

    // Empty frontmatter at EOF without trailing newline: never corrupt closing `---`
    const emptyFmEof = '---\n---';
    expect(markdownFrontmatterEndOffset(emptyFmEof)).toBe(emptyFmEof.length);
    expect(insertAttachmentMarkdownIntoDoc(emptyFmEof, '![[photo.jpg]]', emptyFmEof.length)).toBe(
      '---\n---\n![[photo.jpg]]',
    );

    // CRLF frontmatter
    const crlfFm = '---\r\ntags: [a]\r\n---\r\nBody';
    expect(crlfFm.slice(markdownFrontmatterEndOffset(crlfFm))).toBe('Body');

    expect(insertAttachmentMarkdownIntoDoc('Body line\n', '![[photo.jpg]]', null)).toBe('Body line\n![[photo.jpg]]');
    expect(insertAttachmentMarkdownIntoDoc('Body line', '![[photo.jpg]]', null)).toBe('Body line\n![[photo.jpg]]');
    expect(insertAttachmentMarkdownIntoDoc('', '![[photo.jpg]]', null)).toBe('![[photo.jpg]]');
  });
});

function createFakeDriveClient(uploadedById: Record<string, { name: string; path: string }>) {
  const fakeFetch: typeof fetch = async (input, init) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(req.url);
    if (req.method === 'POST' && url.pathname === '/api/v1/drive/items/folders') {
      return new Response(JSON.stringify({ id: 'fld_att', name: 'attachments', kind: 'folder' }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      });
    }
    const match = /^\/api\/v1\/drive\/items\/([^/]+)$/.exec(url.pathname);
    if (req.method === 'GET' && match && uploadedById[match[1]!]) {
      const item = uploadedById[match[1]!]!;
      return new Response(
        JSON.stringify({ id: match[1], kind: 'file', hidden: false, starred: false, size_bytes: 1200, ...item }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response(JSON.stringify({ title: 'Not found' }), { status: 404 });
  };
  return createOutpostClient({ baseUrl: 'https://outpost.example.test', fetch: fakeFetch });
}

describe('createDeviceAttachSources (HEIC -> JPEG conversion, cleanup & error handling)', () => {
  it('converts Camera HEIC photos to JPEG before upload, preserves .jpg + image/jpeg, drops stale size, and cleans up temp file', async () => {
    const apiClient = createFakeDriveClient({
      itm_cam: { name: 'IMG_4040.jpg', path: 'Notes/Work/attachments/IMG_4040.jpg' },
    });
    const uploadedAssets: PickedDriveUploadAsset[] = [];
    const upload = jest.fn(async (asset: PickedDriveUploadAsset) => {
      uploadedAssets.push(asset);
      return { id: 'itm_cam' };
    });
    const convertHeicToJpeg = jest.fn(async (uri: string) => ({
      uri: `${uri}.converted.jpg`,
    }));
    const deleteTempFile = jest.fn(async () => undefined);
    const onError = jest.fn();

    const sources = createDeviceAttachSources({
      apiClient,
      upload,
      target: { parentId: 'fld_work', noteFolderId: 'fld_work' },
      destination: { location: 'note_folder' },
      notePath: 'Notes/Work/Plan.md',
      resolveSyntax: async () => 'markdown',
      pickers: {
        captureCamera: async () => [
          {
            uri: 'file:///camera/IMG_4040.HEIC',
            name: 'IMG_4040.HEIC',
            size: 3_500_000,
            mimeType: 'image/heic',
          },
        ],
      },
      convertHeicToJpeg,
      deleteTempFile,
      onError,
    });

    const camera = sources.find((s) => s.id === 'camera')!;
    const markdown = await camera.run({ query: '' });

    expect(convertHeicToJpeg).toHaveBeenCalledWith('file:///camera/IMG_4040.HEIC');
    expect(uploadedAssets).toEqual([
      {
        uri: 'file:///camera/IMG_4040.HEIC.converted.jpg',
        name: 'IMG_4040.jpg',
        mimeType: 'image/jpeg',
      },
    ]);
    expect(deleteTempFile).toHaveBeenCalledWith('file:///camera/IMG_4040.HEIC.converted.jpg');
    expect(markdown).toBe('![](attachments/IMG_4040.jpg)');
    expect(onError).not.toHaveBeenCalled();
  });

  it('converts Photo Library HEIC photos while passing non-HEIC photos and videos through untouched, and cleans up temp file even on upload failure', async () => {
    const apiClient = createFakeDriveClient({
      itm_1: { name: 'trip.jpg', path: 'Notes/attachments/trip.jpg' },
      itm_2: { name: 'clip.mov', path: 'Notes/attachments/clip.mov' },
    });
    const upload = jest.fn(async (asset: PickedDriveUploadAsset) => ({
      id: asset.name.endsWith('.jpg') ? 'itm_1' : 'itm_2',
    }));
    const convertHeicToJpeg = jest.fn(async () => ({ uri: 'file:///cache/trip-tmp.jpg' }));
    const deleteTempFile = jest.fn(async () => undefined);

    const sources = createDeviceAttachSources({
      apiClient,
      upload,
      target: { parentId: 'fld_notes', noteFolderId: 'fld_notes' },
      destination: { location: 'note_folder' },
      notePath: 'Notes/Trip.md',
      resolveSyntax: async () => 'wiki',
      pickers: {
        pickLibrary: async () => [
          { uri: 'file:///lib/trip.heif', name: 'trip.heif', mimeType: 'image/heif', size: 900 },
          { uri: 'file:///lib/clip.mov', name: 'clip.mov', mimeType: 'video/quicktime', size: 5000 },
        ],
      },
      convertHeicToJpeg,
      deleteTempFile,
    });

    const library = sources.find((s) => s.id === 'photo-library')!;
    const markdown = await library.run({ query: '' });

    expect(convertHeicToJpeg).toHaveBeenCalledTimes(1);
    expect(convertHeicToJpeg).toHaveBeenCalledWith('file:///lib/trip.heif');
    expect(upload).toHaveBeenNthCalledWith(
      1,
      { uri: 'file:///cache/trip-tmp.jpg', name: 'trip.jpg', mimeType: 'image/jpeg' },
      'fld_att',
    );
    expect(upload).toHaveBeenNthCalledWith(
      2,
      { uri: 'file:///lib/clip.mov', name: 'clip.mov', mimeType: 'video/quicktime', size: 5000 },
      'fld_att',
    );
    // Only the converted temp file is deleted, never the original picker URI.
    expect(deleteTempFile).toHaveBeenCalledTimes(1);
    expect(deleteTempFile).toHaveBeenCalledWith('file:///cache/trip-tmp.jpg');
    expect(markdown).toBe('![[Notes/attachments/trip.jpg]]\n[clip.mov](attachments/clip.mov)');

    // Upload failure still cleans up the temp JPEG file and reports the error via onError.
    const onError = jest.fn();
    deleteTempFile.mockClear();
    const failingSources = createDeviceAttachSources({
      apiClient,
      upload: async () => {
        throw new Error('Upload timed out.');
      },
      target: { parentId: 'fld_notes', noteFolderId: 'fld_notes' },
      destination: { location: 'note_folder' },
      notePath: 'Notes/Trip.md',
      resolveSyntax: async () => 'wiki',
      pickers: {
        captureCamera: async () => [
          { uri: 'file:///camera/shot.HEIC', name: 'shot.HEIC', mimeType: 'image/heic' },
        ],
      },
      convertHeicToJpeg: async () => ({ uri: 'file:///cache/shot-tmp.jpg' }),
      deleteTempFile,
      onError,
    });
    const failedResult = await failingSources.find((s) => s.id === 'camera')!.run({ query: '' });
    expect(failedResult).toBeNull();
    expect(deleteTempFile).toHaveBeenCalledWith('file:///cache/shot-tmp.jpg');
    expect(onError).toHaveBeenCalledWith('Upload timed out.');
  });

  it('surfaces picker and conversion errors via onError instead of throwing unhandled rejections', async () => {
    const apiClient = createFakeDriveClient({});
    const onError = jest.fn();
    const sources = createDeviceAttachSources({
      apiClient,
      upload: jest.fn(),
      target: { parentId: 'fld_notes', noteFolderId: 'fld_notes' },
      destination: { location: 'note_folder' },
      notePath: 'Notes/Plan.md',
      resolveSyntax: async () => 'markdown',
      pickers: {
        pickLibrary: async () => {
          throw new Error('Photos permission error.');
        },
        captureCamera: async () => [
          { uri: 'file:///camera/bad.HEIC', name: 'bad.HEIC', mimeType: 'image/heic' },
        ],
      },
      convertHeicToJpeg: async () => {
        throw new Error('Could not decode HEIC image.');
      },
      onError,
    });

    expect(await sources.find((s) => s.id === 'photo-library')!.run({ query: '' })).toBeNull();
    expect(onError).toHaveBeenLastCalledWith('Photos permission error.');

    expect(await sources.find((s) => s.id === 'camera')!.run({ query: '' })).toBeNull();
    expect(onError).toHaveBeenLastCalledWith('Could not decode HEIC image.');
  });

  it('preserves already-uploaded snippets in multi-select when a later asset fails and reports partial error', async () => {
    const apiClient = createFakeDriveClient({
      itm_ok: { name: 'first.jpg', path: 'Notes/attachments/first.jpg' },
    });
    const deleteTempFile = jest.fn(async () => undefined);
    const onError = jest.fn();
    const upload = jest.fn(async (asset: PickedDriveUploadAsset) => {
      if (asset.name === 'first.jpg') return { id: 'itm_ok' };
      throw new Error('Second upload failed.');
    });

    const sources = createDeviceAttachSources({
      apiClient,
      upload,
      target: { parentId: 'fld_notes', noteFolderId: 'fld_notes' },
      destination: { location: 'note_folder' },
      notePath: 'Notes/Trip.md',
      resolveSyntax: async () => 'markdown',
      pickers: {
        pickLibrary: async () => [
          { uri: 'file:///lib/first.HEIC', name: 'first.HEIC', mimeType: 'image/heic' },
          { uri: 'file:///lib/second.HEIC', name: 'second.HEIC', mimeType: 'image/heic' },
        ],
      },
      convertHeicToJpeg: async (uri) => ({ uri: `${uri}.tmp.jpg` }),
      deleteTempFile,
      onError,
    });

    const markdown = await sources.find((s) => s.id === 'photo-library')!.run({ query: '' });
    expect(markdown).toBe('![](attachments/first.jpg)');
    expect(onError).toHaveBeenCalledWith('Attached 1 of 2 files. Second upload failed.');
    expect(deleteTempFile).toHaveBeenCalledWith('file:///lib/first.HEIC.tmp.jpg');
    expect(deleteTempFile).toHaveBeenCalledWith('file:///lib/second.HEIC.tmp.jpg');
  });

  it('surfaces a clear error when Camera permission is denied instead of silently cancelling', async () => {
    const apiClient = createFakeDriveClient({});
    const captureCamera = jest.fn(async () => []);
    const onError = jest.fn();

    const sources = createDeviceAttachSources({
      apiClient,
      upload: jest.fn(),
      target: { parentId: 'fld_notes', noteFolderId: 'fld_notes' },
      destination: { location: 'note_folder' },
      notePath: 'Notes/Plan.md',
      resolveSyntax: async () => 'markdown',
      pickers: { captureCamera },
      requestCameraPermission: async () => ({ granted: false }),
      onError,
    });

    const result = await sources.find((s) => s.id === 'camera')!.run({ query: '' });
    expect(result).toBeNull();
    expect(captureCamera).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith(CAMERA_PERMISSION_DENIED_MESSAGE);
  });

  it('defaultConvertHeicToJpeg uses expo-image-manipulator JPEG save and releases native handles even on error', async () => {
    const releaseImage = jest.fn();
    const releaseContext = jest.fn();
    const saveAsync = jest.fn(async () => ({
      uri: 'file:///cache/converted.jpg',
      width: 4032,
      height: 3024,
    }));
    const renderAsync = jest.fn(async () => ({
      saveAsync,
      release: releaseImage,
    }));
    const manipulateSpy = jest.spyOn(ImageManipulator, 'manipulate').mockReturnValue({
      renderAsync,
      release: releaseContext,
    } as unknown as ReturnType<typeof ImageManipulator.manipulate>);

    try {
      const result = await defaultConvertHeicToJpeg('file:///camera/IMG_1.HEIC');
      expect(result).toEqual({ uri: 'file:///cache/converted.jpg' });
      expect(manipulateSpy).toHaveBeenCalledWith('file:///camera/IMG_1.HEIC');
      expect(saveAsync).toHaveBeenCalledWith({
        format: SaveFormat.JPEG,
        compress: ATTACH_HEIC_JPEG_QUALITY,
        base64: false,
      });
      expect(releaseImage).toHaveBeenCalledTimes(1);
      expect(releaseContext).toHaveBeenCalledTimes(1);

      saveAsync.mockRejectedValueOnce(new Error('Disk full'));
      await expect(defaultConvertHeicToJpeg('file:///camera/IMG_2.HEIC')).rejects.toThrow('Disk full');
      expect(releaseImage).toHaveBeenCalledTimes(2);
      expect(releaseContext).toHaveBeenCalledTimes(2);
    } finally {
      manipulateSpy.mockRestore();
    }
  });
});
