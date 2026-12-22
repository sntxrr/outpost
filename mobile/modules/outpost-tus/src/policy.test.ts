import {
  OutpostTusValidationError,
  SIMPLE_UPLOAD_MAX_BYTES,
  TUS_CHUNK_BYTES_CELLULAR,
  TUS_CHUNK_BYTES_WIFI,
  isSafeRelativePath,
  normalizeInstanceOrigin,
  planUploadTier,
  tusChunkSizeForNetwork,
  validateStartDownloadOptions,
  validateStartTusUploadOptions,
} from './policy';
import type { StartTusUploadOptions } from './types';

const TRANSFER_ID = '0b6a4b0e-8f4a-4c55-9a43-5f5f0d6f6a01';
const IDEMPOTENCY_KEY = '7d7c3a2e-2b4f-4d0e-8f1e-2c9b8c1a2d33';

function uploadOptions(overrides: Partial<StartTusUploadOptions> = {}): StartTusUploadOptions {
  return {
    transferId: TRANSFER_ID,
    idempotencyKey: IDEMPOTENCY_KEY,
    instanceUrl: 'https://outpost.example.com/',
    sourceUri: 'file:///data/user/0/app/files/capture.mov',
    fileName: 'capture.mov',
    byteSize: SIMPLE_UPLOAD_MAX_BYTES + 1,
    chunkSizeBytes: TUS_CHUNK_BYTES_CELLULAR,
    ...overrides,
  };
}

function expectValidationCode(run: () => unknown, code: string): void {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(OutpostTusValidationError);
    expect((error as OutpostTusValidationError).code).toBe(code);
    return;
  }
  throw new Error(`expected validation error ${code}`);
}

describe('outpost-tus upload policy', () => {
  it('routes foreground <= 5 MiB to simple upload, > 5 MiB to tus, and all background uploads to tus regardless of size', () => {
    expect(SIMPLE_UPLOAD_MAX_BYTES).toBe(5 * 1024 * 1024);
    expect(planUploadTier(0)).toBe('simple');
    expect(planUploadTier(SIMPLE_UPLOAD_MAX_BYTES)).toBe('simple');
    expect(planUploadTier(SIMPLE_UPLOAD_MAX_BYTES + 1)).toBe('tus');
    expect(planUploadTier(0, { background: true })).toBe('tus');
    expect(planUploadTier(1024, { background: true })).toBe('tus');
    expect(planUploadTier(SIMPLE_UPLOAD_MAX_BYTES, { background: true })).toBe('tus');
    expect(planUploadTier(SIMPLE_UPLOAD_MAX_BYTES + 1, { background: true })).toBe('tus');
    expectValidationCode(() => planUploadTier(-1), 'invalid_byte_size');
    expectValidationCode(() => planUploadTier(1.5), 'invalid_byte_size');
  });

  it('uses 16 MiB chunks on Wi-Fi/Ethernet and 4 MiB on cellular or unknown networks', () => {
    expect(tusChunkSizeForNetwork('wifi')).toBe(16 * 1024 * 1024);
    expect(tusChunkSizeForNetwork('ethernet')).toBe(TUS_CHUNK_BYTES_WIFI);
    expect(tusChunkSizeForNetwork('cellular')).toBe(4 * 1024 * 1024);
    expect(tusChunkSizeForNetwork('unknown')).toBe(TUS_CHUNK_BYTES_CELLULAR);
  });

  it('normalizes HTTPS origins and only allows plain HTTP on loopback', () => {
    expect(normalizeInstanceOrigin(' https://outpost.example.com/ ')).toBe('https://outpost.example.com');
    expect(normalizeInstanceOrigin('https://host.ts.net:5200')).toBe('https://host.ts.net:5200');
    expect(normalizeInstanceOrigin('http://localhost:8080/')).toBe('http://localhost:8080');
    expectValidationCode(() => normalizeInstanceOrigin('http://outpost.example.com'), 'invalid_instance_url');
    expectValidationCode(() => normalizeInstanceOrigin('https://u:p@outpost.example.com'), 'invalid_instance_url');
    expectValidationCode(() => normalizeInstanceOrigin('not a url'), 'invalid_instance_url');
  });

  it('accepts only relative paths that stay inside the offline folder', () => {
    expect(isSafeRelativePath('item-1/etag-2/report.pdf')).toBe(true);
    expect(isSafeRelativePath('report.pdf')).toBe(true);
    for (const bad of ['', '/etc/passwd', '../escape', 'a/../../b', 'a//b', 'a/./b', 'a\\b', 'a\0b']) {
      expect(isSafeRelativePath(bad)).toBe(false);
    }
  });
});

describe('validateStartTusUploadOptions', () => {
  it('normalizes a valid tus upload', () => {
    expect(validateStartTusUploadOptions(uploadOptions({ fileName: '  capture.mov ' }))).toMatchObject({
      instanceUrl: 'https://outpost.example.com',
      fileName: 'capture.mov',
    });
  });

  it('accepts background tus uploads of any non-negative size regardless of 5 MiB foreground threshold (ADR-0013)', () => {
    expect(validateStartTusUploadOptions(uploadOptions({ byteSize: 0 })).byteSize).toBe(0);
    expect(validateStartTusUploadOptions(uploadOptions({ byteSize: 1024 })).byteSize).toBe(1024);
    expect(validateStartTusUploadOptions(uploadOptions({ byteSize: SIMPLE_UPLOAD_MAX_BYTES })).byteSize).toBe(
      SIMPLE_UPLOAD_MAX_BYTES,
    );
    expect(
      validateStartTusUploadOptions(uploadOptions({ byteSize: 2048, ownerProcess: 'share-extension' })).ownerProcess,
    ).toBe('share-extension');
  });

  it('only accepts the cellular and Wi-Fi chunk sizes', () => {
    expect(() => validateStartTusUploadOptions(uploadOptions({ chunkSizeBytes: TUS_CHUNK_BYTES_WIFI }))).not.toThrow();
    expectValidationCode(
      () => validateStartTusUploadOptions(uploadOptions({ chunkSizeBytes: 1024 })),
      'invalid_chunk_size',
    );
  });

  it('requires a strong If-Match ETag for replace and rejects it otherwise', () => {
    expect(() =>
      validateStartTusUploadOptions(uploadOptions({ collision: 'replace', ifMatch: '"v2"' })),
    ).not.toThrow();
    expectValidationCode(
      () => validateStartTusUploadOptions(uploadOptions({ collision: 'replace' })),
      'if_match_required',
    );
    expectValidationCode(
      () => validateStartTusUploadOptions(uploadOptions({ collision: 'replace', ifMatch: 'W/"v2"' })),
      'if_match_required',
    );
    expectValidationCode(
      () => validateStartTusUploadOptions(uploadOptions({ collision: 'keep_both', ifMatch: '"v2"' })),
      'invalid_if_match',
    );
  });

  it('rejects non-UUID ids, non-file sources, and path-like names', () => {
    expectValidationCode(() => validateStartTusUploadOptions(uploadOptions({ transferId: 'job-1' })), 'invalid_id');
    expectValidationCode(
      () => validateStartTusUploadOptions(uploadOptions({ idempotencyKey: 'nope' })),
      'invalid_id',
    );
    expectValidationCode(
      () => validateStartTusUploadOptions(uploadOptions({ sourceUri: 'content://media/1' })),
      'invalid_source',
    );
    expectValidationCode(
      () => validateStartTusUploadOptions(uploadOptions({ fileName: 'a/b.mov' })),
      'invalid_file_name',
    );
    expectValidationCode(
      () => validateStartTusUploadOptions(uploadOptions({ parentId: '  ' })),
      'invalid_parent',
    );
  });
});

describe('validateStartDownloadOptions', () => {
  const base = {
    transferId: TRANSFER_ID,
    instanceUrl: 'https://outpost.example.com',
    itemId: '3f1d2c4b-5a69-4b7c-8d9e-0f1a2b3c4d5e',
    relativePath: '3f1d2c4b/etag/report.pdf',
  };

  it('accepts a download into the offline folder', () => {
    expect(validateStartDownloadOptions({ ...base, expectedBytes: 10 })).toMatchObject(base);
  });

  it('rejects escaping destinations and malformed item ids', () => {
    expectValidationCode(
      () => validateStartDownloadOptions({ ...base, relativePath: '../Library/Preferences/x.plist' }),
      'invalid_destination',
    );
    expectValidationCode(
      () => validateStartDownloadOptions({ ...base, itemId: '../../admin' }),
      'invalid_item',
    );
    expectValidationCode(
      () => validateStartDownloadOptions({ ...base, expectedBytes: -5 }),
      'invalid_byte_size',
    );
  });
});
