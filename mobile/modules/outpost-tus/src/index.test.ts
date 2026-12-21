import { requireOptionalNativeModule } from 'expo-modules-core';

import {
  OutpostTusUnavailableError,
  OutpostTusValidationError,
  SIMPLE_UPLOAD_MAX_BYTES,
  TUS_CHUNK_BYTES_WIFI,
  cancelAllTransfers,
  startDownload,
  startTusUpload,
} from './index';

jest.mock('expo-modules-core', () => ({
  requireOptionalNativeModule: jest.fn(),
}));

const mockedRequire = requireOptionalNativeModule as jest.MockedFunction<typeof requireOptionalNativeModule>;

function fakeNative() {
  return {
    startTusUpload: jest.fn().mockResolvedValue(undefined),
    startDownload: jest.fn().mockResolvedValue(undefined),
    pauseTransfer: jest.fn(),
    resumeTransfer: jest.fn(),
    cancelTransfer: jest.fn(),
    cancelAllTransfers: jest.fn().mockResolvedValue({ cancelledTransferIds: ['b', 'a'] }),
    listTransfers: jest.fn(),
    addListener: jest.fn(),
  };
}

beforeEach(() => {
  mockedRequire.mockReset();
});

describe('outpost-tus JS bridge', () => {
  it('passes validated upload options with explicit nulls and the default protocol revision', async () => {
    const native = fakeNative();
    mockedRequire.mockReturnValue(native);

    await startTusUpload({
      transferId: '0b6a4b0e-8f4a-4c55-9a43-5f5f0d6f6a01',
      idempotencyKey: '7d7c3a2e-2b4f-4d0e-8f1e-2c9b8c1a2d33',
      instanceUrl: 'https://outpost.example.com/',
      sourceUri: 'file:///tmp/video.mov',
      fileName: 'video.mov',
      byteSize: SIMPLE_UPLOAD_MAX_BYTES * 3,
      chunkSizeBytes: TUS_CHUNK_BYTES_WIFI,
    });

    expect(native.startTusUpload).toHaveBeenCalledWith(
      expect.objectContaining({
        instanceUrl: 'https://outpost.example.com',
        parentId: null,
        collision: null,
        ifMatch: null,
        requiresUnmeteredNetwork: false,
        protocolRevision: 1,
      }),
    );
  });

  it('never reaches native code with an invalid request', async () => {
    const native = fakeNative();
    mockedRequire.mockReturnValue(native);

    await expect(
      startDownload({
        transferId: '0b6a4b0e-8f4a-4c55-9a43-5f5f0d6f6a01',
        instanceUrl: 'https://outpost.example.com',
        itemId: 'item-1',
        relativePath: '/absolute/path',
      }),
    ).rejects.toBeInstanceOf(OutpostTusValidationError);
    expect(native.startDownload).not.toHaveBeenCalled();
  });

  it('throws a typed error when the native module is not linked, except for sign-out wipe', async () => {
    mockedRequire.mockReturnValue(null);

    await expect(
      startDownload({
        transferId: '0b6a4b0e-8f4a-4c55-9a43-5f5f0d6f6a01',
        instanceUrl: 'https://outpost.example.com',
        itemId: 'item-1',
        relativePath: 'item-1/file.pdf',
      }),
    ).rejects.toBeInstanceOf(OutpostTusUnavailableError);
    await expect(cancelAllTransfers()).resolves.toEqual({ cancelledTransferIds: [] });
  });

  it('returns cancelled transfer ids from the native wipe in a stable order', async () => {
    mockedRequire.mockReturnValue(fakeNative());
    await expect(cancelAllTransfers()).resolves.toEqual({ cancelledTransferIds: ['a', 'b'] });
  });
});
