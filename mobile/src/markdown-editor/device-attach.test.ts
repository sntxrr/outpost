import type { DriveTransferManager, DriveTransfersSnapshot } from '@/screens/drive/drive-transfer-manager';
import type { UploadJob } from '@/storage';

import { createTransferManagerAttachUploader, resolveAttachmentUploadPlan } from './device-attach';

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
});

/** Resolves once the uploader has subscribed (it awaits `enqueueUpload` first). */
async function waitForListener(listenerCount: () => number): Promise<void> {
  for (let turn = 0; turn < 100 && listenerCount() === 0; turn++) {
    await Promise.resolve();
  }
  expect(listenerCount()).toBe(1);
}
