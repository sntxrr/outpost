import type { StartDownloadOptions, StartTusUploadOptions } from './types';

const MiB = 1024 * 1024;

/** Files at or under this size go through simple `POST /api/v1/drive/items/upload`. */
export const SIMPLE_UPLOAD_MAX_BYTES = 5 * MiB;
/** `tus` chunk size on cellular or unknown networks. */
export const TUS_CHUNK_BYTES_CELLULAR = 4 * MiB;
/** `tus` chunk size on Wi-Fi and Ethernet (the Instance's default chunk limit). */
export const TUS_CHUNK_BYTES_WIFI = 16 * MiB;

const ALLOWED_CHUNK_SIZES = new Set([TUS_CHUNK_BYTES_CELLULAR, TUS_CHUNK_BYTES_WIFI]);
const ALLOWED_PROCESSES = new Set(['app', 'share-extension', 'file-provider']);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export type UploadTier = 'simple' | 'tus';

export interface PlanUploadTierOptions {
  /**
   * Background uploads (including Share Extension and File Provider uploads)
   * always use `tus` regardless of file size (ADR-0013).
   */
  readonly background?: boolean;
}

export class OutpostTusValidationError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'OutpostTusValidationError';
    this.code = code;
  }
}

function assertByteSize(byteSize: number, field: string): void {
  if (!Number.isSafeInteger(byteSize) || byteSize < 0) {
    throw new OutpostTusValidationError('invalid_byte_size', `${field} must be a non-negative integer.`);
  }
}

/**
 * Foreground uploads over 5 MiB use resumable native `tus` and smaller ones use
 * one simple request; background uploads always use `tus` regardless of size (ADR-0013).
 */
export function planUploadTier(byteSize: number, options?: PlanUploadTierOptions): UploadTier {
  assertByteSize(byteSize, 'byteSize');
  if (options?.background) {
    return 'tus';
  }
  return byteSize > SIMPLE_UPLOAD_MAX_BYTES ? 'tus' : 'simple';
}

export type NetworkKind = 'wifi' | 'ethernet' | 'cellular' | 'unknown';

/** 16 MiB chunks on Wi-Fi/Ethernet; 4 MiB on cellular or when the network is unknown. */
export function tusChunkSizeForNetwork(network: NetworkKind): number {
  return network === 'wifi' || network === 'ethernet' ? TUS_CHUNK_BYTES_WIFI : TUS_CHUNK_BYTES_CELLULAR;
}

function assertUuid(value: string, field: string): void {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw new OutpostTusValidationError('invalid_id', `${field} must be a UUID.`);
  }
}

/** HTTPS origin only; plain HTTP is allowed for loopback development Instances. */
export function normalizeInstanceOrigin(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new OutpostTusValidationError('invalid_instance_url', 'instanceUrl must be an absolute URL.');
  }
  const isLoopback = LOOPBACK_HOSTS.has(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback)) {
    throw new OutpostTusValidationError('invalid_instance_url', 'instanceUrl must use HTTPS.');
  }
  if (url.username || url.password) {
    throw new OutpostTusValidationError('invalid_instance_url', 'instanceUrl must not carry credentials.');
  }
  const path = url.pathname.replace(/\/+$/, '');
  return `${url.protocol}//${url.host}${path}`;
}

/**
 * True for a relative path made only of ordinary segments: no leading `/`,
 * no `.`/`..`, no empty segments, no backslashes or NUL bytes.
 */
export function isSafeRelativePath(path: string): boolean {
  if (typeof path !== 'string' || path.length === 0 || path.length > 1024) return false;
  if (path.startsWith('/') || path.includes('\\') || path.includes('\0')) return false;
  return path.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

function isStrongEtag(value: string): boolean {
  return /^"[^"]*"$/.test(value);
}

export function validateStartTusUploadOptions(options: StartTusUploadOptions): StartTusUploadOptions {
  assertUuid(options.transferId, 'transferId');
  assertUuid(options.idempotencyKey, 'idempotencyKey');
  const instanceUrl = normalizeInstanceOrigin(options.instanceUrl);
  if (typeof options.sourceUri !== 'string' || !options.sourceUri.startsWith('file://')) {
    throw new OutpostTusValidationError('invalid_source', 'sourceUri must be a file:// URI.');
  }
  const fileName = typeof options.fileName === 'string' ? options.fileName.trim() : '';
  if (!fileName || fileName.includes('/') || fileName === '.' || fileName === '..') {
    throw new OutpostTusValidationError('invalid_file_name', 'fileName must be a single non-empty name.');
  }
  assertByteSize(options.byteSize, 'byteSize');
  if (options.ownerProcess !== undefined && !ALLOWED_PROCESSES.has(options.ownerProcess)) {
    throw new OutpostTusValidationError(
      'invalid_owner_process',
      `ownerProcess must be one of app, share-extension, or file-provider.`,
    );
  }
  if (!ALLOWED_CHUNK_SIZES.has(options.chunkSizeBytes)) {
    throw new OutpostTusValidationError(
      'invalid_chunk_size',
      `chunkSizeBytes must be ${TUS_CHUNK_BYTES_CELLULAR} or ${TUS_CHUNK_BYTES_WIFI}.`,
    );
  }
  if (options.collision === 'replace') {
    if (!options.ifMatch || !isStrongEtag(options.ifMatch)) {
      throw new OutpostTusValidationError(
        'if_match_required',
        'Replacing a file needs the strong ETag from the 409 WriteETag in ifMatch.',
      );
    }
  } else if (options.ifMatch !== undefined) {
    throw new OutpostTusValidationError('invalid_if_match', 'ifMatch is only sent with collision: replace.');
  }
  if (options.parentId != null && (typeof options.parentId !== 'string' || options.parentId.trim() === '')) {
    throw new OutpostTusValidationError('invalid_parent', 'parentId must be a non-empty string or null.');
  }
  return { ...options, instanceUrl, fileName };
}

export function validateStartDownloadOptions(options: StartDownloadOptions): StartDownloadOptions {
  assertUuid(options.transferId, 'transferId');
  const instanceUrl = normalizeInstanceOrigin(options.instanceUrl);
  if (typeof options.itemId !== 'string' || !/^[A-Za-z0-9_-]+$/.test(options.itemId)) {
    throw new OutpostTusValidationError('invalid_item', 'itemId must be a Drive item id.');
  }
  if (!isSafeRelativePath(options.relativePath)) {
    throw new OutpostTusValidationError(
      'invalid_destination',
      'relativePath must stay inside the Available Offline folder.',
    );
  }
  if (options.expectedBytes !== undefined) {
    assertByteSize(options.expectedBytes, 'expectedBytes');
  }
  return { ...options, instanceUrl };
}
