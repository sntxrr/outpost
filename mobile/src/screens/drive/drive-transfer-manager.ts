import { newIdempotencyKey, type OutpostApiClient } from '@outpost/api-client';

import {
  MOBILE_CAPABILITIES,
  formatCapabilityGateMessage,
  hasCapability,
  type CapabilitySource,
} from '../../auth/capabilities';
import { DEFAULT_MOBILE_PROTOCOL_REVISION } from '../../../modules/outpost-auth-store/src/types';
import { MOBILE_PROTOCOL_HEADER } from '../../core/http';
import {
  ACTIVE_DOWNLOAD_JOB_STATUSES,
  ACTIVE_UPLOAD_JOB_STATUSES,
  joinStoragePath,
  type BinaryFileStore,
  type DownloadJob,
  type DurableAvailableOfflineStore,
  type DurableStore,
  type DurableUploadJobsStore,
  type StorageFilesystem,
  type UploadJob,
  type UploadJobCollisionPolicy,
} from '../../storage';
import type { SyncChangeItem } from '../../sync/types';

import type { DriveItem } from './drive-logic';
import { fetchDriveItem, fetchDriveListing } from './drive-queries';
import {
  DEFAULT_SIMPLE_UPLOAD_MAX_BYTES,
  TUS_CHUNK_BYTES_CELLULAR,
  buildOfflineLocalRelPath,
  planDriveUpload,
  planOfflineDownload,
  shouldConfirmFolderOffline,
  type DriveFolderSummary,
  type DriveUploadLimits,
  type NetworkKind,
} from './drive-transfer-policy';

export type FolderOfflineSummaryCheck =
  | {
      readonly kind: 'summary';
      readonly summary: DriveFolderSummary;
      readonly requiresConfirmation: boolean;
    }
  | {
      readonly kind: 'capability_missing';
      readonly message: string;
    }
  | {
      readonly kind: 'size_unknown';
      readonly message: string;
    };

export interface EnqueueDriveUploadInput {
  /** Optional explicit durable upload job ID (used by idempotent Share hand-off ingestion). */
  readonly id?: string;
  /** Optional explicit UUID Idempotency-Key (preserved from Share Extension capture). */
  readonly idempotencyKey?: string;
  /** Local `file://` URI (or raw bytes for tests / in-memory sources). */
  readonly sourceUri?: string;
  readonly bytes?: Uint8Array;
  readonly fileName: string;
  readonly mimeType?: string | null;
  /** Optional hint; the manager measures the real file size on disk when `sourceUri` is provided. */
  readonly byteSize?: number;
  readonly parentId?: string | null;
  /** Interactive Drive `+ New` uploads prompt on `409`; unattended uploads default to `keep_both`. */
  readonly interactive?: boolean;
  /** Override cellular `>100 MiB` hold immediately. */
  readonly forceCellular?: boolean;
}

export interface TransportTusUploadRequest {
  readonly transferId: string;
  readonly instanceUrl: string;
  readonly sourceUri: string;
  readonly fileName: string;
  readonly parentId: string | null;
  readonly byteSize: number;
  readonly chunkSizeBytes: number;
  readonly nativeChunkSizeBytes: 4194304 | 16777216;
  readonly collision: 'keep_both' | 'replace' | null;
  readonly ifMatch: string | null;
  readonly idempotencyKey: string;
  readonly tusUploadUrl: string | null;
  readonly requiresUnmeteredNetwork: boolean;
  readonly protocolRevision: number;
}

export interface TransportDownloadRequest {
  readonly transferId: string;
  readonly instanceUrl: string;
  readonly itemId: string;
  readonly relativePath: string;
  readonly expectedBytes: number;
  readonly ifNoneMatch?: string | null;
  readonly requiresUnmeteredNetwork: boolean;
  readonly protocolRevision: number;
}

export interface TransportTransferOutcome {
  readonly status: 'completed' | 'collision' | 'paused' | 'cancelled' | 'needs_retry' | 'failed';
  readonly itemId?: string | null;
  readonly etag?: string | null;
  readonly uploadUrl?: string | null;
  readonly fileUri?: string | null;
  readonly byteSize?: number;
  readonly notModified?: boolean;
  readonly existingName?: string | null;
  readonly errorMessage?: string | null;
}

export interface TransportTransferSnapshot {
  readonly transferId: string;
  readonly kind: 'upload' | 'download';
  readonly state: 'queued' | 'running' | 'paused' | 'completed' | 'failed' | 'cancelled';
  readonly ownerProcess?: 'app' | 'share-extension' | 'file-provider';
  readonly instanceUrl?: string;
  readonly fileName?: string;
  readonly parentId?: string | null;
  readonly bytesTransferred: number;
  readonly totalBytes: number;
  readonly error?: {
    readonly code: string;
    readonly message: string;
    readonly httpStatus?: number;
  };
  readonly result?: {
    readonly itemId?: string;
    readonly etag?: string;
    readonly uploadUrl?: string;
    readonly fileUri?: string;
  };
}

export interface DriveTransferTransportCallbacks {
  readonly onProgress?: (bytesTransferred: number, totalBytes: number) => void;
  readonly onTusSessionUrl?: (uploadUrl: string | null, idempotencyKey?: string) => Promise<void> | void;
  readonly onTerminal?: (outcome: TransportTransferOutcome) => Promise<void> | void;
}

export interface GlobalTransportEventHandlers {
  readonly onProgress?: (
    transferId: string,
    kind: 'upload' | 'download',
    bytesTransferred: number,
    totalBytes: number,
  ) => void;
  readonly onStateChange?: (snapshot: TransportTransferSnapshot) => Promise<void> | void;
}

/**
 * Abstraction over OS background transfers (`outpost-tus` native module on iOS/Android)
 * and the portable HTTP/HTTPS `tus` v1.0 + download implementation (used in Node TLS
 * integration tests, Jest, and Expo Go).
 */
export interface DriveTransferTransport {
  readonly isAsyncNative?: boolean;
  startTusUpload(
    request: TransportTusUploadRequest,
    callbacks?: DriveTransferTransportCallbacks,
  ): Promise<TransportTransferOutcome | void>;
  startDownload(
    request: TransportDownloadRequest,
    callbacks?: DriveTransferTransportCallbacks,
  ): Promise<TransportTransferOutcome | void>;
  pauseTransfer(transferId: string): Promise<boolean>;
  resumeTransfer(transferId: string): Promise<boolean>;
  cancelTransfer(transferId: string, options?: { readonly tusUploadUrl?: string | null }): Promise<boolean>;
  cancelAllTransfers(): Promise<readonly string[]>;
  listTransfers?(): Promise<readonly TransportTransferSnapshot[]>;
  setGlobalEventHandlers?(handlers: GlobalTransportEventHandlers | null): void;
  dispose?(): void;
}

export interface DriveTransfersSnapshot {
  readonly uploads: readonly UploadJob[];
  readonly downloads: readonly DownloadJob[];
  readonly activeCount: number;
  readonly activeUploadCount: number;
  readonly activeDownloadCount: number;
  readonly attentionCount: number;
  readonly waitingWifiCount: number;
  readonly totalBytes: number;
  readonly transferredBytes: number;
  /** Monotonic batch generation counter; increments only when a new active transfer batch begins. */
  readonly batchId?: number;
}

/**
 * Sync changes that can change an Available Offline file's bytes: Drive changes, and
 * Notes changes to a Note (`.md` in Drive) such as `note_metadata` after a Note edit.
 * The Scratchpad and Note pins never touch an offline copy.
 */
export function isAvailableOfflineSyncChange(change: Pick<SyncChangeItem, 'pillar' | 'resource_type'>): boolean {
  const pillar = change.pillar.trim().toLowerCase();
  if (pillar === 'drive') return true;
  if (pillar !== 'notes') return false;
  const type = change.resource_type.trim().toLowerCase();
  return type !== 'scratchpad' && type !== 'note_pin';
}

export interface DriveTransferManager {
  getSnapshot(): DriveTransfersSnapshot;
  subscribe(listener: () => void): () => void;
  refreshSnapshot(): Promise<DriveTransfersSnapshot>;
  reconcileNativeTransfers(): Promise<void>;
  onNetworkKindChange(network: NetworkKind): Promise<void>;
  getAllowCellularLargeTransfers(): boolean;
  /** Updates the policy; turning it on starts transfers that were holding for Wi-Fi. */
  setAllowCellularLargeTransfers(allow: boolean): Promise<void>;

  checkFolderOfflineSummary(
    folderId: string,
    options?: { readonly showHidden?: boolean },
  ): Promise<FolderOfflineSummaryCheck>;
  markAvailableOffline(
    item: Pick<DriveItem, 'id' | 'kind' | 'name' | 'path' | 'size_bytes'>,
    options?: { readonly showHidden?: boolean; readonly forceCellular?: boolean },
  ): Promise<void>;
  unmarkAvailableOffline(itemId: string): Promise<readonly string[]>;
  /**
   * Cleans up active downloads and orphaned files after `DriveAvailableOfflineController.unmark()`
   * has already removed the mark from `durable.db` and returned `orphanedLocalRelPaths`.
   */
  cleanupUnmarkedOfflineItem(
    itemId: string,
    orphanedLocalRelPaths: readonly string[],
  ): Promise<void>;
  syncFromDriveChanges(
    changes: readonly SyncChangeItem[],
    options?: { readonly showHidden?: boolean },
  ): Promise<void>;
  refreshAllOfflineMarks(options?: { readonly showHidden?: boolean }): Promise<void>;

  enqueueUpload(input: EnqueueDriveUploadInput): Promise<UploadJob>;
  resolveUploadCollision(
    jobId: string,
    choice: 'replace' | 'keep_both',
  ): Promise<UploadJob | null>;
  pauseUpload(jobId: string): Promise<void>;
  resumeUpload(jobId: string): Promise<void>;
  retryUpload(jobId: string): Promise<void>;
  uploadNow(jobId: string): Promise<void>;
  cancelUpload(jobId: string): Promise<void>;

  pauseDownload(jobId: string): Promise<void>;
  resumeDownload(jobId: string): Promise<void>;
  retryDownload(jobId: string): Promise<void>;
  downloadNow(jobId: string): Promise<void>;
  cancelDownload(jobId: string): Promise<void>;

  clearCompleted(): Promise<void>;
  cancelAll(): Promise<void>;
  dispose(): Promise<void>;
}

export interface CreateDriveTransferManagerOptions {
  readonly instanceUrl: string;
  readonly apiClient: OutpostApiClient;
  readonly durableStore: DurableStore;
  readonly availableOfflineStore: DurableAvailableOfflineStore;
  readonly uploadJobsStore: DurableUploadJobsStore;
  readonly availableOfflineDir: string;
  readonly tusStagingDir: string;
  readonly filesystem: StorageFilesystem;
  readonly binaryFiles: BinaryFileStore;
  readonly getAccessToken: () => Promise<string | null | undefined> | string | null | undefined;
  readonly getCapabilities?: () => CapabilitySource;
  readonly getDriveLimits?: () => DriveUploadLimits | null | undefined;
  readonly getNetworkKind?: () => NetworkKind;
  readonly allowCellularLargeTransfers?: boolean;
  readonly protocolRevision?: number;
  readonly fetchImpl?: typeof fetch;
  readonly transport?: DriveTransferTransport;
  /** Minimum interval (ms) between SQLite progress writes per transfer (default 250ms). */
  readonly progressPersistIntervalMs?: number;
  readonly onDriveMutated?: () => void | Promise<void>;
}

const BASE64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const DEFAULT_PROGRESS_PERSIST_INTERVAL_MS = 250;

function encodeBase64Utf8(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const has1 = i + 1 < bytes.length;
    const has2 = i + 2 < bytes.length;
    const b1 = has1 ? bytes[i + 1]! : 0;
    const b2 = has2 ? bytes[i + 2]! : 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    out += BASE64_CHARS[(triple >> 18) & 63]!;
    out += BASE64_CHARS[(triple >> 12) & 63]!;
    out += has1 ? BASE64_CHARS[(triple >> 6) & 63]! : '=';
    out += has2 ? BASE64_CHARS[triple & 63]! : '=';
  }
  return out;
}

function buildTusMetadataHeader(entries: Readonly<Record<string, string | null | undefined>>): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(entries)) {
    if (value !== null && value !== undefined && value !== '') {
      parts.push(`${key} ${encodeBase64Utf8(value)}`);
    }
  }
  return parts.join(',');
}

function stripFileScheme(uriOrPath: string): string {
  if (!uriOrPath.startsWith('file://')) {
    return uriOrPath;
  }
  const withoutScheme = uriOrPath.slice('file://'.length);
  try {
    return decodeURIComponent(withoutScheme);
  } catch {
    return withoutScheme;
  }
}

function toFileUri(filePath: string): string {
  return filePath.startsWith('file://') ? filePath : `file://${filePath}`;
}

async function readProblemJson(response: Response): Promise<Record<string, unknown> | null> {
  try {
    const text = await response.text();
    if (!text) return null;
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function extractConflictEtag(response: Response, problem: Record<string, unknown> | null): string | null {
  const fromBody = typeof problem?.etag === 'string' && problem.etag.trim() ? problem.etag.trim() : null;
  const fromHeader = response.headers.get('etag')?.trim() || null;
  return fromBody ?? fromHeader;
}

function extractProblemMessage(problem: Record<string, unknown> | null, fallback: string): string {
  if (typeof problem?.detail === 'string' && problem.detail.trim()) {
    return problem.detail.trim();
  }
  if (typeof problem?.title === 'string' && problem.title.trim()) {
    return problem.title.trim();
  }
  return fallback;
}

function isAbortLike(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === 'AbortError' || error.message.toLowerCase().includes('abort'))
  );
}

function nativeSnapshotToOutcome(snap: TransportTransferSnapshot): TransportTransferOutcome | null {
  if (snap.state === 'completed') {
    return {
      status: 'completed',
      itemId: snap.result?.itemId ?? null,
      etag: snap.result?.etag ?? null,
      uploadUrl: snap.result?.uploadUrl ?? null,
      fileUri: snap.result?.fileUri ?? null,
      byteSize: snap.totalBytes > 0 ? snap.totalBytes : snap.bytesTransferred,
    };
  }
  if (snap.state === 'failed') {
    const isCollision =
      snap.error?.httpStatus === 409 || snap.error?.code === 'name_conflict';
    const isTransient =
      snap.error?.code === 'network_error' ||
      snap.error?.code === 'interrupted' ||
      (typeof snap.error?.httpStatus === 'number' &&
        (snap.error.httpStatus >= 500 || snap.error.httpStatus === 429));
    return {
      status: isCollision ? 'collision' : isTransient ? 'needs_retry' : 'failed',
      errorMessage: snap.error?.message ?? 'Transfer failed.',
    };
  }
  if (snap.state === 'cancelled') {
    return { status: 'cancelled' };
  }
  if (snap.state === 'paused') {
    return { status: 'paused' };
  }
  return null;
}

export interface CreateHttpDriveTransferTransportOptions {
  readonly fetchImpl?: typeof fetch;
  readonly availableOfflineDir: string;
  readonly binaryFiles: BinaryFileStore;
  readonly filesystem: StorageFilesystem;
  readonly getAccessToken: () => Promise<string | null | undefined> | string | null | undefined;
  readonly protocolRevision?: number;
}

/**
 * Portable HTTP/HTTPS `tus` v1.0 + Drive download transport used whenever the native
 * `outpost-tus` Expo module is absent (Node TLS integration tests, Jest, web, Expo Go)
 * or when server caps fall outside native's `>5 MiB` / `>=4 MiB` bucket validation.
 */
export function createHttpDriveTransferTransport(
  options: CreateHttpDriveTransferTransportOptions,
): DriveTransferTransport {
  const fetchImpl = options.fetchImpl ?? fetch;
  const protocolRevision = options.protocolRevision ?? DEFAULT_MOBILE_PROTOCOL_REVISION;
  const activeControllers = new Map<string, { controller: AbortController; reason: 'pause' | 'cancel' | null }>();
  const tusUrls = new Map<string, string>();
  let disposed = false;

  async function authHeaders(extra: Record<string, string> = {}): Promise<Record<string, string>> {
    const token = await options.getAccessToken();
    return {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      [MOBILE_PROTOCOL_HEADER]: String(protocolRevision),
      ...extra,
    };
  }

  async function sendTusDelete(uploadUrl: string): Promise<void> {
    try {
      await fetchImpl(uploadUrl, {
        method: 'DELETE',
        headers: await authHeaders({ 'Tus-Resumable': '1.0.0' }),
      });
    } catch {
      // Best-effort remote session cleanup.
    }
  }

  return {
    isAsyncNative: false,

    async startTusUpload(request, callbacks) {
      if (disposed) {
        return { status: 'cancelled' };
      }
      const controller = new AbortController();
      const entry = { controller, reason: null as 'pause' | 'cancel' | null };
      activeControllers.set(request.transferId, entry);

      try {
        const sourcePath = stripFileScheme(request.sourceUri);
        const fileBytes = await options.binaryFiles.readBytes(sourcePath);
        if (!fileBytes) {
          return {
            status: 'failed',
            errorMessage: 'The staged upload file is no longer available.',
          };
        }

        let currentUploadUrl = request.tusUploadUrl;
        let currentIdempotencyKey = request.idempotencyKey;
        let recreatedOnce = false;

        while (true) {
          if (disposed || entry.reason === 'cancel') {
            return { status: 'cancelled', uploadUrl: currentUploadUrl };
          }
          if (entry.reason === 'pause') return { status: 'paused', uploadUrl: currentUploadUrl };

          // 1. Create tus session if we don't have one yet.
          let offset = 0;
          if (!currentUploadUrl) {
            const createHeaders = await authHeaders({
              'Tus-Resumable': '1.0.0',
              'Upload-Length': String(fileBytes.byteLength),
              'Upload-Metadata': buildTusMetadataHeader({
                filename: request.fileName,
                parent_id: request.parentId,
                collision: request.collision,
              }),
              'Idempotency-Key': currentIdempotencyKey,
              ...(request.collision === 'replace' && request.ifMatch
                ? { 'If-Match': request.ifMatch }
                : {}),
            });
            const createRes = await fetchImpl(`${request.instanceUrl.replace(/\/+$/, '')}/api/v1/uploads`, {
              method: 'POST',
              headers: createHeaders,
              signal: controller.signal,
            });
            if (createRes.status === 409) {
              const problem = await readProblemJson(createRes);
              return {
                status: 'collision',
                etag: extractConflictEtag(createRes, problem),
                existingName:
                  typeof problem?.existing_name === 'string'
                    ? problem.existing_name
                    : request.fileName,
                errorMessage: extractProblemMessage(
                  problem,
                  `A file named “${request.fileName}” already exists.`,
                ),
              };
            }
            if (!createRes.ok) {
              const problem = await readProblemJson(createRes);
              return {
                status: createRes.status >= 500 || createRes.status === 429 ? 'needs_retry' : 'failed',
                errorMessage: extractProblemMessage(problem, `Upload failed (${createRes.status}).`),
              };
            }
            const location = createRes.headers.get('location');
            if (!location) {
              return { status: 'failed', errorMessage: 'Server did not return a tus Location.' };
            }
            currentUploadUrl = new URL(location, request.instanceUrl).toString();
            tusUrls.set(request.transferId, currentUploadUrl);
            await callbacks?.onTusSessionUrl?.(currentUploadUrl, currentIdempotencyKey);
          } else {
            tusUrls.set(request.transferId, currentUploadUrl);
            const headRes = await fetchImpl(currentUploadUrl, {
              method: 'HEAD',
              headers: await authHeaders({ 'Tus-Resumable': '1.0.0' }),
              signal: controller.signal,
            });
            if (headRes.status === 404 || headRes.status === 410) {
              if (!recreatedOnce) {
                recreatedOnce = true;
                currentUploadUrl = null;
                currentIdempotencyKey = newIdempotencyKey();
                tusUrls.delete(request.transferId);
                await callbacks?.onTusSessionUrl?.(null, currentIdempotencyKey);
                callbacks?.onProgress?.(0, fileBytes.byteLength);
                continue;
              }
              return { status: 'failed', errorMessage: 'Upload session expired.' };
            }
            if (!headRes.ok) {
              return {
                status: headRes.status >= 500 ? 'needs_retry' : 'failed',
                errorMessage: `Could not resume upload (${headRes.status}).`,
              };
            }
            const committedItemId = headRes.headers.get('x-outpost-item-id');
            if (committedItemId) {
              tusUrls.delete(request.transferId);
              return {
                status: 'completed',
                itemId: committedItemId,
                etag: headRes.headers.get('etag'),
                uploadUrl: currentUploadUrl,
              };
            }
            offset = Number(headRes.headers.get('upload-offset') ?? '0') || 0;
          }

          // 2. Stream PATCH chunks up to request.chunkSizeBytes.
          let expiredDuringPatch = false;
          while (offset < fileBytes.byteLength || fileBytes.byteLength === 0) {
            if (disposed || entry.reason === 'cancel') {
              return { status: 'cancelled', uploadUrl: currentUploadUrl };
            }
            if (entry.reason === 'pause') return { status: 'paused', uploadUrl: currentUploadUrl };

            const end = Math.min(offset + request.chunkSizeBytes, fileBytes.byteLength);
            const chunk = fileBytes.subarray(offset, end);
            const patchRes = await fetchImpl(currentUploadUrl, {
              method: 'PATCH',
              headers: await authHeaders({
                'Tus-Resumable': '1.0.0',
                'Content-Type': 'application/offset+octet-stream',
                'Upload-Offset': String(offset),
              }),
              body: chunk as unknown as BodyInit,
              signal: controller.signal,
            });

            if (patchRes.status === 404 || patchRes.status === 410) {
              if (!recreatedOnce) {
                recreatedOnce = true;
                currentUploadUrl = null;
                currentIdempotencyKey = newIdempotencyKey();
                tusUrls.delete(request.transferId);
                await callbacks?.onTusSessionUrl?.(null, currentIdempotencyKey);
                callbacks?.onProgress?.(0, fileBytes.byteLength);
                expiredDuringPatch = true;
                break;
              }
              return { status: 'failed', errorMessage: 'Upload session expired.' };
            }

            if (patchRes.status === 409) {
              const problem = await readProblemJson(patchRes);
              if (problem?.code === 'name_conflict') {
                return {
                  status: 'collision',
                  etag: extractConflictEtag(patchRes, problem),
                  existingName:
                    typeof problem?.existing_name === 'string'
                      ? problem.existing_name
                      : request.fileName,
                  errorMessage: extractProblemMessage(
                    problem,
                    `A file named “${request.fileName}” already exists.`,
                  ),
                };
              }
              return {
                status: 'needs_retry',
                uploadUrl: currentUploadUrl,
                errorMessage: extractProblemMessage(problem, 'Upload offset mismatch.'),
              };
            }

            if (!patchRes.ok) {
              const problem = await readProblemJson(patchRes);
              return {
                status: patchRes.status >= 500 || patchRes.status === 429 ? 'needs_retry' : 'failed',
                uploadUrl: currentUploadUrl,
                errorMessage: extractProblemMessage(problem, `Upload failed (${patchRes.status}).`),
              };
            }

            const nextOffsetHeader = patchRes.headers.get('upload-offset');
            offset = nextOffsetHeader !== null ? Number(nextOffsetHeader) : end;
            callbacks?.onProgress?.(offset, fileBytes.byteLength);

            const committedItemId = patchRes.headers.get('x-outpost-item-id');
            if (committedItemId || offset >= fileBytes.byteLength) {
              tusUrls.delete(request.transferId);
              return {
                status: 'completed',
                itemId: committedItemId,
                etag: patchRes.headers.get('etag'),
                uploadUrl: currentUploadUrl,
              };
            }
          }

          if (!expiredDuringPatch) {
            break;
          }
        }

        return { status: 'failed', errorMessage: 'Upload did not finish.' };
      } catch (error) {
        if (disposed || entry.reason === 'cancel') {
          return { status: 'cancelled', uploadUrl: tusUrls.get(request.transferId) ?? request.tusUploadUrl };
        }
        if (entry.reason === 'pause') return { status: 'paused', uploadUrl: tusUrls.get(request.transferId) ?? request.tusUploadUrl };
        if (isAbortLike(error)) return { status: 'needs_retry', errorMessage: 'Upload interrupted.' };
        return {
          status: 'needs_retry',
          errorMessage: error instanceof Error ? error.message : 'Network error during upload.',
        };
      } finally {
        activeControllers.delete(request.transferId);
      }
    },

    async startDownload(request, callbacks) {
      if (disposed) {
        return { status: 'cancelled' };
      }
      const controller = new AbortController();
      const entry = { controller, reason: null as 'pause' | 'cancel' | null };
      activeControllers.set(request.transferId, entry);

      try {
        const url = `${request.instanceUrl.replace(/\/+$/, '')}/api/v1/drive/items/${encodeURIComponent(request.itemId)}/download`;
        const res = await fetchImpl(url, {
          method: 'GET',
          headers: await authHeaders(
            request.ifNoneMatch ? { 'If-None-Match': request.ifNoneMatch } : {},
          ),
          signal: controller.signal,
        });

        if (res.status === 304) {
          return {
            status: 'completed',
            etag: res.headers.get('etag') ?? request.ifNoneMatch ?? null,
            notModified: true,
          };
        }

        if (!res.ok) {
          const problem = await readProblemJson(res);
          return {
            status: res.status >= 500 || res.status === 429 ? 'needs_retry' : 'failed',
            errorMessage: extractProblemMessage(problem, `Download failed (${res.status}).`),
          };
        }

        const buf = new Uint8Array(await res.arrayBuffer());
        // Never write bytes back to disk if cancelled or disposed (e.g. sign-out wipe).
        if (disposed || entry.reason === 'cancel') return { status: 'cancelled' };
        if (entry.reason === 'pause') return { status: 'paused' };

        const destPath = joinStoragePath(options.availableOfflineDir, request.relativePath);
        const parentDir = destPath.slice(0, destPath.lastIndexOf('/'));
        if (parentDir) {
          await options.filesystem.ensureDir(parentDir);
        }
        if (disposed || entry.reason === 'cancel') return { status: 'cancelled' };
        await options.binaryFiles.writeBytes(destPath, buf);
        callbacks?.onProgress?.(buf.byteLength, buf.byteLength);

        return {
          status: 'completed',
          etag: res.headers.get('etag'),
          fileUri: toFileUri(destPath),
          byteSize: buf.byteLength,
        };
      } catch (error) {
        if (disposed || entry.reason === 'cancel') return { status: 'cancelled' };
        if (entry.reason === 'pause') return { status: 'paused' };
        if (isAbortLike(error)) return { status: 'needs_retry', errorMessage: 'Download interrupted.' };
        return {
          status: 'needs_retry',
          errorMessage: error instanceof Error ? error.message : 'Network error during download.',
        };
      } finally {
        activeControllers.delete(request.transferId);
      }
    },

    async pauseTransfer(transferId) {
      const active = activeControllers.get(transferId);
      if (!active) return false;
      active.reason = 'pause';
      active.controller.abort();
      return true;
    },

    async resumeTransfer() {
      return true;
    },

    async cancelTransfer(transferId, cancelOptions) {
      const active = activeControllers.get(transferId);
      if (active) {
        active.reason = 'cancel';
        active.controller.abort();
      }
      const uploadUrl = cancelOptions?.tusUploadUrl ?? tusUrls.get(transferId) ?? null;
      tusUrls.delete(transferId);
      if (uploadUrl) {
        await sendTusDelete(uploadUrl);
      }
      return Boolean(active || uploadUrl);
    },

    async cancelAllTransfers() {
      const ids = [...new Set([...activeControllers.keys(), ...tusUrls.keys()])];
      for (const id of ids) {
        await this.cancelTransfer(id);
      }
      return ids;
    },

    dispose() {
      disposed = true;
      for (const entry of activeControllers.values()) {
        entry.reason = 'cancel';
        entry.controller.abort();
      }
      activeControllers.clear();
      tusUrls.clear();
    },
  };
}

/**
 * Wraps the native `mobile/modules/outpost-tus` Expo module when running on iOS/Android.
 * Loaded lazily so Node.js TLS integration tests never pull in `expo-modules-core`.
 */
export async function createNativeOutpostTusTransportIfAvailable(): Promise<DriveTransferTransport | null> {
  try {
    const mod =
      typeof require === 'function'
        ? // eslint-disable-next-line @typescript-eslint/no-require-imports
          (require('../../../modules/outpost-tus/src') as typeof import('../../../modules/outpost-tus/src'))
        : await import('../../../modules/outpost-tus/src');
    if (!mod.isOutpostTusAvailable()) {
      return null;
    }

    const callbacksById = new Map<string, DriveTransferTransportCallbacks>();
    let globalHandlers: GlobalTransportEventHandlers | null = null;

    const progressSub = mod.addTransferProgressListener((event) => {
      const cb = callbacksById.get(event.transferId);
      if (cb?.onProgress) {
        cb.onProgress(event.bytesTransferred, event.totalBytes);
      } else {
        globalHandlers?.onProgress?.(
          event.transferId,
          event.kind,
          event.bytesTransferred,
          event.totalBytes,
        );
      }
    });
    const stateSub = mod.addTransferStateListener((event) => {
      const cb = callbacksById.get(event.transferId);
      const outcome = nativeSnapshotToOutcome(event);
      if (cb) {
        if (event.state === 'completed' || event.state === 'failed' || event.state === 'cancelled') {
          callbacksById.delete(event.transferId);
        }
        if (outcome) {
          void cb.onTerminal?.(outcome);
        }
      } else {
        void globalHandlers?.onStateChange?.(event);
      }
    });

    return {
      isAsyncNative: true,
      setGlobalEventHandlers(handlers) {
        globalHandlers = handlers;
      },
      async listTransfers() {
        return mod.listTransfers();
      },
      async startTusUpload(request, callbacks) {
        if (callbacks) callbacksById.set(request.transferId, callbacks);
        try {
          await mod.startTusUpload({
            transferId: request.transferId,
            instanceUrl: request.instanceUrl,
            sourceUri: request.sourceUri,
            fileName: request.fileName,
            parentId: request.parentId,
            byteSize: request.byteSize,
            chunkSizeBytes: request.nativeChunkSizeBytes,
            ...(request.collision ? { collision: request.collision } : {}),
            ...(request.collision === 'replace' && request.ifMatch ? { ifMatch: request.ifMatch } : {}),
            idempotencyKey: request.idempotencyKey,
            requiresUnmeteredNetwork: request.requiresUnmeteredNetwork,
            protocolRevision: request.protocolRevision,
          });
        } catch (error) {
          callbacksById.delete(request.transferId);
          throw error;
        }
      },
      async startDownload(request, callbacks) {
        if (callbacks) callbacksById.set(request.transferId, callbacks);
        try {
          await mod.startDownload({
            transferId: request.transferId,
            instanceUrl: request.instanceUrl,
            itemId: request.itemId,
            relativePath: request.relativePath,
            expectedBytes: request.expectedBytes,
            requiresUnmeteredNetwork: request.requiresUnmeteredNetwork,
            protocolRevision: request.protocolRevision,
          });
        } catch (error) {
          callbacksById.delete(request.transferId);
          throw error;
        }
      },
      pauseTransfer: (id) => mod.pauseTransfer(id),
      resumeTransfer: (id) => mod.resumeTransfer(id),
      cancelTransfer: (id) => mod.cancelTransfer(id),
      async cancelAllTransfers() {
        const res = await mod.cancelAllTransfers();
        callbacksById.clear();
        return res.cancelledTransferIds;
      },
      dispose() {
        progressSub.remove();
        stateSub.remove();
        callbacksById.clear();
        globalHandlers = null;
      },
    };
  } catch {
    return null;
  }
}

function buildSnapshot(
  uploads: readonly UploadJob[],
  downloads: readonly DownloadJob[],
): DriveTransfersSnapshot {
  const activeUploadSet = new Set(ACTIVE_UPLOAD_JOB_STATUSES);
  const activeDownloadSet = new Set(ACTIVE_DOWNLOAD_JOB_STATUSES);
  let activeCount = 0;
  let activeUploadCount = 0;
  let activeDownloadCount = 0;
  let attentionCount = 0;
  let waitingWifiCount = 0;
  let totalBytes = 0;
  let transferredBytes = 0;

  for (const job of uploads) {
    if (activeUploadSet.has(job.status)) {
      activeCount += 1;
      activeUploadCount += 1;
      totalBytes += job.byteSize;
      transferredBytes += Math.min(job.bytesUploaded, job.byteSize);
    }
    if (job.status === 'failed' || job.status === 'needs_retry' || job.status === 'collision') {
      attentionCount += 1;
    }
    if (job.status === 'waiting_wifi') {
      waitingWifiCount += 1;
    }
  }
  for (const job of downloads) {
    if (activeDownloadSet.has(job.status)) {
      activeCount += 1;
      activeDownloadCount += 1;
      totalBytes += job.byteSize;
      transferredBytes += Math.min(job.bytesDownloaded, job.byteSize);
    }
    if (job.status === 'failed' || job.status === 'needs_retry') {
      attentionCount += 1;
    }
    if (job.status === 'waiting_wifi') {
      waitingWifiCount += 1;
    }
  }

  return {
    uploads,
    downloads,
    activeCount,
    activeUploadCount,
    activeDownloadCount,
    attentionCount,
    waitingWifiCount,
    totalBytes,
    transferredBytes,
  };
}

export function createDriveTransferManager(
  options: CreateDriveTransferManagerOptions,
): DriveTransferManager {
  const fetchImpl = options.fetchImpl ?? fetch;
  const protocolRevision = options.protocolRevision ?? DEFAULT_MOBILE_PROTOCOL_REVISION;
  const progressPersistIntervalMs =
    options.progressPersistIntervalMs ?? DEFAULT_PROGRESS_PERSIST_INTERVAL_MS;

  const httpFallbackTransport = createHttpDriveTransferTransport({
    fetchImpl,
    availableOfflineDir: options.availableOfflineDir,
    binaryFiles: options.binaryFiles,
    filesystem: options.filesystem,
    getAccessToken: options.getAccessToken,
    protocolRevision,
  });
  const transport = options.transport ?? httpFallbackTransport;
  const hasDistinctFallback = transport !== httpFallbackTransport;

  let allowCellularLargeTransfers = Boolean(options.allowCellularLargeTransfers);
  let disposed = false;
  let snapshot: DriveTransfersSnapshot = buildSnapshot([], []);
  const listeners = new Set<() => void>();
  const simpleControllers = new Map<string, { controller: AbortController; reason: 'pause' | 'cancel' | null }>();
  // Tracks which mark owns each download job ID in memory so `cleanupUnmarkedOfflineItem`
  // can still cancel the underlying transfer even after SQLite CASCADE deletes `download_jobs`.
  const downloadMarkByJobId = new Map<string, string>();
  const inFlightDownloadJobIds = new Set<string>();
  const nativeKnownTransferIds = new Set<string>();
  const lastProgressPersistAt = new Map<string, number>();
  // In-memory high-water mark per active job attempt so stale SQLite refreshSnapshot()
  // reads or out-of-order native ticks never step transfer progress backward.
  const highWaterBytesByJobId = new Map<
    string,
    { readonly attemptCount: number; readonly bytes: number }
  >();
  // Tracks all transfer IDs belonging to the current continuous active batch so
  // multi-file folder downloads keep completed sibling files in aggregate progress
  // until the entire active queue drains to zero.
  const activeBatchJobIds = new Set<string>();
  let batchId = 0;

  // Delta-sync coalescing queue so bursts of changes run one serialized pass.
  let pendingDeltaChanges: SyncChangeItem[] = [];
  let pendingDeltaShowHidden = false;
  let deltaReconcileInFlight: Promise<void> | null = null;

  function buildBatchSnapshot(
    uploads: readonly UploadJob[],
    downloads: readonly DownloadJob[],
  ): DriveTransfersSnapshot {
    const base = buildSnapshot(uploads, downloads);
    if (base.activeCount === 0) {
      activeBatchJobIds.clear();
      return { ...base, batchId };
    }
    if (activeBatchJobIds.size === 0) {
      batchId += 1;
    }
    const activeUploadSet = new Set(ACTIVE_UPLOAD_JOB_STATUSES);
    const activeDownloadSet = new Set(ACTIVE_DOWNLOAD_JOB_STATUSES);

    for (const job of uploads) {
      if (activeUploadSet.has(job.status)) {
        activeBatchJobIds.add(job.id);
      } else if (job.status === 'cancelled') {
        activeBatchJobIds.delete(job.id);
      }
    }
    for (const job of downloads) {
      if (activeDownloadSet.has(job.status)) {
        activeBatchJobIds.add(job.id);
      } else if (job.status === 'cancelled') {
        activeBatchJobIds.delete(job.id);
      }
    }

    let totalBytes = 0;
    let transferredBytes = 0;
    for (const job of uploads) {
      if (!activeBatchJobIds.has(job.id)) continue;
      if (activeUploadSet.has(job.status)) {
        totalBytes += job.byteSize;
        transferredBytes += Math.min(job.bytesUploaded, job.byteSize);
      } else if (job.status === 'completed') {
        totalBytes += job.byteSize;
        transferredBytes += job.byteSize;
      }
    }
    for (const job of downloads) {
      if (!activeBatchJobIds.has(job.id)) continue;
      if (activeDownloadSet.has(job.status)) {
        totalBytes += job.byteSize;
        transferredBytes += Math.min(job.bytesDownloaded, job.byteSize);
      } else if (job.status === 'completed') {
        totalBytes += job.byteSize;
        transferredBytes += job.byteSize;
      }
    }

    return {
      ...base,
      totalBytes,
      transferredBytes,
      batchId,
    };
  }

  function resolveMonotonicJobBytes(
    jobId: string,
    attemptCount: number,
    incomingBytes: number,
    maxBytes: number,
  ): number {
    const normalized =
      Number.isFinite(incomingBytes) && incomingBytes > 0 ? Math.floor(incomingBytes) : 0;
    const bounded = maxBytes > 0 ? Math.min(normalized, maxBytes) : normalized;
    const prev = highWaterBytesByJobId.get(jobId);
    const resolved =
      prev && prev.attemptCount === attemptCount ? Math.max(prev.bytes, bounded) : bounded;
    highWaterBytesByJobId.set(jobId, { attemptCount, bytes: resolved });
    return resolved;
  }

  function applyMonotonicHighWater(
    uploads: readonly UploadJob[],
    downloads: readonly DownloadJob[],
  ): { readonly uploads: readonly UploadJob[]; readonly downloads: readonly DownloadJob[] } {
    const activeUploadSet = new Set(ACTIVE_UPLOAD_JOB_STATUSES);
    const activeDownloadSet = new Set(ACTIVE_DOWNLOAD_JOB_STATUSES);

    const nextUploads = uploads.map((job) => {
      if (!activeUploadSet.has(job.status)) {
        highWaterBytesByJobId.delete(job.id);
        return job;
      }
      const hw = highWaterBytesByJobId.get(job.id);
      if (!hw || hw.attemptCount !== job.attemptCount) {
        return job;
      }
      const bounded = job.byteSize > 0 ? Math.min(hw.bytes, job.byteSize) : hw.bytes;
      return bounded > job.bytesUploaded ? { ...job, bytesUploaded: bounded } : job;
    });

    const nextDownloads = downloads.map((job) => {
      if (!activeDownloadSet.has(job.status)) {
        highWaterBytesByJobId.delete(job.id);
        return job;
      }
      const hw = highWaterBytesByJobId.get(job.id);
      if (!hw || hw.attemptCount !== job.attemptCount) {
        return job;
      }
      const bounded = job.byteSize > 0 ? Math.min(hw.bytes, job.byteSize) : hw.bytes;
      return bounded > job.bytesDownloaded ? { ...job, bytesDownloaded: bounded } : job;
    });

    return { uploads: nextUploads, downloads: nextDownloads };
  }

  function emit(): void {
    for (const listener of [...listeners]) {
      listener();
    }
  }

  async function refreshSnapshot(): Promise<DriveTransfersSnapshot> {
    const [uploads, downloads] = await Promise.all([
      options.uploadJobsStore.listUploadJobs(),
      options.availableOfflineStore.listDownloadJobs(),
    ]);
    for (const dl of downloads) {
      if (ACTIVE_DOWNLOAD_JOB_STATUSES.includes(dl.status)) {
        downloadMarkByJobId.set(dl.id, dl.markItemId);
      }
    }
    const merged = applyMonotonicHighWater(uploads, downloads);
    snapshot = buildBatchSnapshot(merged.uploads, merged.downloads);
    emit();
    return snapshot;
  }

  function currentNetwork(): NetworkKind {
    return options.getNetworkKind ? options.getNetworkKind() : 'wifi';
  }

  async function authHeaders(extra: Record<string, string> = {}): Promise<Record<string, string>> {
    const token = await options.getAccessToken();
    return {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      [MOBILE_PROTOCOL_HEADER]: String(protocolRevision),
      ...extra,
    };
  }

  async function copyOrWriteFile(srcPath: string, destPath: string): Promise<void> {
    if (options.filesystem.copyFile) {
      await options.filesystem.copyFile(srcPath, destPath);
      return;
    }
    const bytes = await options.binaryFiles.readBytes(srcPath);
    if (!bytes) {
      throw new Error(`Could not read source file: ${srcPath}`);
    }
    const parentDir = destPath.slice(0, destPath.lastIndexOf('/'));
    if (parentDir) {
      await options.filesystem.ensureDir(parentDir);
    }
    await options.binaryFiles.writeBytes(destPath, bytes);
  }

  async function relocateOfflineFileIfNeeded(
    fileUri: string | null | undefined,
    localRelPath: string,
  ): Promise<void> {
    if (!fileUri || disposed) {
      return;
    }
    const srcPath = stripFileScheme(fileUri);
    const destPath = stripFileScheme(joinStoragePath(options.availableOfflineDir, localRelPath));
    if (!srcPath || srcPath === destPath) {
      return;
    }
    const parentDir = destPath.slice(0, destPath.lastIndexOf('/'));
    if (parentDir) {
      await options.filesystem.ensureDir(parentDir);
    }
    if (options.filesystem.moveFile) {
      await options.filesystem.moveFile(srcPath, destPath);
      return;
    }
    const bytes = await options.binaryFiles.readBytes(srcPath);
    if (bytes) {
      await options.binaryFiles.writeBytes(destPath, bytes);
      await options.filesystem.remove(srcPath).catch(() => undefined);
    }
  }

  async function deleteOrphanedOfflineFiles(relPaths: readonly string[]): Promise<void> {
    for (const rel of relPaths) {
      if (!rel.trim()) continue;
      const fullPath = joinStoragePath(options.availableOfflineDir, rel);
      await options.filesystem.remove(fullPath).catch(() => undefined);
    }
  }

  /**
   * Probes the server with a zero-body `POST /api/v1/uploads` when native `outpost-tus`
   * reports a `409` without returning the server's `WriteETag`.
   */
  async function probeCollisionWriteEtag(
    job: Pick<UploadJob, 'filename' | 'targetParentId' | 'byteSize'>,
  ): Promise<{ readonly etag: string | null; readonly conflictGone: boolean }> {
    try {
      const res = await fetchImpl(`${options.instanceUrl.replace(/\/+$/, '')}/api/v1/uploads`, {
        method: 'POST',
        headers: await authHeaders({
          'Tus-Resumable': '1.0.0',
          'Upload-Length': String(job.byteSize),
          'Upload-Metadata': buildTusMetadataHeader({
            filename: job.filename,
            parent_id: job.targetParentId,
          }),
        }),
      });
      if (res.status === 409) {
        const problem = await readProblemJson(res);
        return { etag: extractConflictEtag(res, problem), conflictGone: false };
      }
      if (res.status === 201) {
        // Conflicting file vanished before the probe; drop the temporary probe session.
        const loc = res.headers.get('location');
        if (loc) {
          const probeUrl = new URL(loc, options.instanceUrl).toString();
          await fetchImpl(probeUrl, {
            method: 'DELETE',
            headers: await authHeaders({ 'Tus-Resumable': '1.0.0' }),
          }).catch(() => undefined);
        }
        return { etag: null, conflictGone: true };
      }
    } catch {
      // Ignore probe error; user can still choose Keep both.
    }
    return { etag: null, conflictGone: false };
  }

  async function maybeMarkFolderMarkSynced(markItemId: string): Promise<void> {
    const mark = await options.availableOfflineStore.getMark(markItemId);
    if (!mark) return;
    const files = await options.availableOfflineStore.listFiles(markItemId);
    if (files.every((f) => f.syncStatus === 'synced')) {
      await options.availableOfflineStore.markSynced(markItemId);
    }
  }

  async function collectFolderFilesRecursive(
    folderId: string,
    showHidden: boolean,
  ): Promise<{ readonly files: DriveItem[]; readonly folderIds: Set<string> }> {
    const files: DriveItem[] = [];
    const queue: string[] = [folderId];
    const visited = new Set<string>([folderId]);

    while (queue.length > 0) {
      const parentId = queue.shift()!;
      let cursor: string | null = null;
      for (let page = 0; page < 50; page += 1) {
        const listing = await fetchDriveListing(options.apiClient, {
          parentId,
          sort: 'name',
          order: 'asc',
          showHidden,
          cursor,
          limit: 200,
        });
        for (const item of listing.items ?? []) {
          if (item.kind === 'folder') {
            if (!visited.has(item.id)) {
              visited.add(item.id);
              queue.push(item.id);
            }
          } else {
            files.push(item);
          }
        }
        if (!listing.has_more || !listing.next_cursor) {
          break;
        }
        cursor = listing.next_cursor;
      }
    }
    return { files, folderIds: visited };
  }

  async function probeRemoteFileHead(
    itemId: string,
  ): Promise<{ readonly exists: boolean; readonly etag: string | null; readonly byteSize: number | null }> {
    const url = `${options.instanceUrl.replace(/\/+$/, '')}/api/v1/drive/items/${encodeURIComponent(itemId)}/download`;
    const res = await fetchImpl(url, {
      method: 'HEAD',
      headers: await authHeaders(),
    });
    if (res.status === 404) {
      return { exists: false, etag: null, byteSize: null };
    }
    if (!res.ok) {
      return { exists: true, etag: null, byteSize: null };
    }
    const lenHeader = res.headers.get('content-length');
    const parsedLen = lenHeader !== null ? Number(lenHeader) : NaN;
    return {
      exists: true,
      etag: res.headers.get('etag')?.trim() || null,
      byteSize: Number.isFinite(parsedLen) && parsedLen >= 0 ? Math.floor(parsedLen) : null,
    };
  }

  async function markOfflineFilesForItemStatus(
    itemId: string,
    status: 'pending' | 'downloading' | 'synced' | 'stale' | 'failed',
    extra?: { readonly contentEtag?: string | null; readonly byteSize?: number },
  ): Promise<readonly string[]> {
    const rows = await options.availableOfflineStore.listFilesForItem(itemId);
    const affectedMarkIds: string[] = [];
    for (const row of rows) {
      affectedMarkIds.push(row.markItemId);
      await options.availableOfflineStore.upsertFile({
        markItemId: row.markItemId,
        itemId: row.itemId,
        localRelPath: row.localRelPath,
        contentEtag: extra?.contentEtag !== undefined ? extra.contentEtag : row.contentEtag,
        byteSize: extra?.byteSize !== undefined ? extra.byteSize : row.byteSize,
        syncStatus: status,
      });
    }
    return affectedMarkIds;
  }

  function recordThrottledProgress(
    kind: 'upload' | 'download',
    jobId: string,
    bytesTransferred: number,
  ): void {
    const existingJob =
      kind === 'upload'
        ? snapshot.uploads.find((u) => u.id === jobId)
        : snapshot.downloads.find((d) => d.id === jobId);
    const attemptCount = existingJob?.attemptCount ?? 0;
    const maxBytes = existingJob?.byteSize ?? 0;
    const monotonicBytes = resolveMonotonicJobBytes(
      jobId,
      attemptCount,
      bytesTransferred,
      maxBytes,
    );

    // Always reflect monotonic progress in memory immediately so UI advances smoothly.
    if (kind === 'upload') {
      snapshot = buildBatchSnapshot(
        snapshot.uploads.map((u) => (u.id === jobId ? { ...u, bytesUploaded: monotonicBytes } : u)),
        snapshot.downloads,
      );
    } else {
      snapshot = buildBatchSnapshot(
        snapshot.uploads,
        snapshot.downloads.map((d) =>
          d.id === jobId ? { ...d, bytesDownloaded: monotonicBytes } : d,
        ),
      );
    }
    emit();

    const nowMs = Date.now();
    const last = lastProgressPersistAt.get(jobId) ?? 0;
    if (progressPersistIntervalMs > 0 && nowMs - last < progressPersistIntervalMs) {
      return;
    }
    lastProgressPersistAt.set(jobId, nowMs);
    if (kind === 'upload') {
      void options.uploadJobsStore
        .updateUploadJob(jobId, { bytesUploaded: monotonicBytes })
        .then(() => refreshSnapshot())
        .catch(() => undefined);
    } else {
      void options.availableOfflineStore
        .updateDownloadJob(jobId, { bytesDownloaded: monotonicBytes })
        .then(() => refreshSnapshot())
        .catch(() => undefined);
    }
  }

  async function applyDownloadOutcome(
    job: DownloadJob,
    outcome: TransportTransferOutcome,
  ): Promise<void> {
    lastProgressPersistAt.delete(job.id);
    if (outcome.status !== 'paused') {
      highWaterBytesByJobId.delete(job.id);
    }
    inFlightDownloadJobIds.delete(job.id);
    if (outcome.status !== 'paused') {
      nativeKnownTransferIds.delete(job.id);
    }

    if (outcome.status === 'completed') {
      // Relocate native `outpost-offline/<rel>` into user+Instance-scoped `availableOfflineDir/<rel>`.
      await relocateOfflineFileIfNeeded(outcome.fileUri, job.localRelPath);
      const nextEtag = outcome.etag ?? job.contentEtag;
      const nextBytes = outcome.byteSize ?? job.byteSize;
      await options.availableOfflineStore.updateDownloadJob(job.id, {
        status: 'completed',
        bytesDownloaded: nextBytes,
        contentEtag: nextEtag,
        lastError: null,
      });
      downloadMarkByJobId.delete(job.id);
      const affectedMarks = await markOfflineFilesForItemStatus(job.itemId, 'synced', {
        contentEtag: nextEtag,
        byteSize: nextBytes,
      });
      for (const markId of new Set([job.markItemId, ...affectedMarks])) {
        await maybeMarkFolderMarkSynced(markId);
      }
    } else if (outcome.status === 'paused') {
      await options.availableOfflineStore.updateDownloadJob(job.id, { status: 'paused' });
    } else if (outcome.status === 'cancelled') {
      downloadMarkByJobId.delete(job.id);
      await options.availableOfflineStore.updateDownloadJob(job.id, { status: 'cancelled' });
    } else {
      await options.availableOfflineStore.updateDownloadJob(job.id, {
        status: outcome.status === 'needs_retry' ? 'needs_retry' : 'failed',
        lastError: outcome.errorMessage ?? 'Download failed.',
      });
      await markOfflineFilesForItemStatus(job.itemId, 'failed');
    }
    await refreshSnapshot();
  }

  async function applyTusUploadOutcome(
    job: UploadJob,
    outcome: TransportTransferOutcome,
    runOptions: { readonly forceCellular?: boolean } = {},
  ): Promise<UploadJob> {
    lastProgressPersistAt.delete(job.id);
    if (outcome.status !== 'paused') {
      highWaterBytesByJobId.delete(job.id);
    }
    if (outcome.status !== 'paused') {
      nativeKnownTransferIds.delete(job.id);
    }
    const stagedPath = joinStoragePath(options.tusStagingDir, job.localRelPath);

    if (outcome.status === 'completed') {
      await options.filesystem.remove(stagedPath).catch(() => undefined);
      const done = (await options.uploadJobsStore.updateUploadJob(job.id, {
        status: 'completed',
        bytesUploaded: job.byteSize,
        targetItemId: outcome.itemId ?? null,
        tusUploadUrl: outcome.uploadUrl ?? null,
        lastError: null,
      }))!;
      await refreshSnapshot();
      await options.onDriveMutated?.();
      return done;
    }

    if (outcome.status === 'collision') {
      if (!job.interactive) {
        if (job.collisionPolicy === 'keep_both') {
          const failed = (await options.uploadJobsStore.updateUploadJob(job.id, {
            status: 'failed',
            lastError: outcome.errorMessage ?? 'Upload conflict could not be resolved.',
          }))!;
          await refreshSnapshot();
          return failed;
        }
        const retried = (await options.uploadJobsStore.updateUploadJob(job.id, {
          collisionPolicy: 'keep_both',
          ifMatch: null,
          tusUploadUrl: null,
          idempotencyKey: newIdempotencyKey(),
          status: 'queued',
        }))!;
        return runTusUpload(retried, runOptions);
      }

      let writeEtag = outcome.etag ?? null;
      if (!writeEtag) {
        const probe = await probeCollisionWriteEtag(job);
        if (probe.conflictGone) {
          const retried = (await options.uploadJobsStore.updateUploadJob(job.id, {
            tusUploadUrl: null,
            idempotencyKey: newIdempotencyKey(),
            status: 'queued',
            lastError: null,
          }))!;
          return runTusUpload(retried, runOptions);
        }
        writeEtag = probe.etag;
      }

      const collisionJob = (await options.uploadJobsStore.updateUploadJob(job.id, {
        status: 'collision',
        ifMatch: writeEtag,
        lastError: outcome.errorMessage ?? `A file named “${job.filename}” already exists.`,
      }))!;
      await refreshSnapshot();
      return collisionJob;
    }

    if (outcome.status === 'paused') {
      const paused = (await options.uploadJobsStore.updateUploadJob(job.id, {
        status: 'paused',
        ...(outcome.uploadUrl !== undefined ? { tusUploadUrl: outcome.uploadUrl } : {}),
      }))!;
      await refreshSnapshot();
      return paused;
    }

    if (outcome.status === 'cancelled') {
      await options.filesystem.remove(stagedPath).catch(() => undefined);
      const cancelled = (await options.uploadJobsStore.updateUploadJob(job.id, {
        status: 'cancelled',
      }))!;
      await refreshSnapshot();
      return cancelled;
    }

    const failed = (await options.uploadJobsStore.updateUploadJob(job.id, {
      status: outcome.status === 'needs_retry' ? 'needs_retry' : 'failed',
      ...(outcome.uploadUrl !== undefined ? { tusUploadUrl: outcome.uploadUrl } : {}),
      lastError: outcome.errorMessage ?? 'Upload failed.',
    }))!;
    await refreshSnapshot();
    return failed;
  }

  // Subscribe to native events for transfers started in a prior JS session (after relaunch).
  transport.setGlobalEventHandlers?.({
    onProgress: (transferId, kind, bytesTransferred) => {
      recordThrottledProgress(kind, transferId, bytesTransferred);
    },
    onStateChange: async (snap) => {
      if (snap.state === 'running' || snap.state === 'queued') {
        nativeKnownTransferIds.add(snap.transferId);
        return;
      }
      const outcome = nativeSnapshotToOutcome(snap);
      if (!outcome) return;
      if (snap.kind === 'upload') {
        const job = await options.uploadJobsStore.getUploadJob(snap.transferId);
        if (job && job.status !== 'completed' && job.status !== 'cancelled') {
          await applyTusUploadOutcome(job, outcome);
        }
      } else {
        const job = await options.availableOfflineStore.getDownloadJob(snap.transferId);
        if (job && job.status !== 'completed' && job.status !== 'cancelled') {
          await applyDownloadOutcome(job, outcome);
        }
      }
    },
  });

  /** Re-runs every transfer holding for Wi-Fi; each re-plans against the current network and setting. */
  async function releaseWaitingWifiJobs(): Promise<void> {
    const [waitingUploads, waitingDownloads] = await Promise.all([
      options.uploadJobsStore.listUploadJobs({ status: 'waiting_wifi' }),
      options.availableOfflineStore.listDownloadJobs({ status: 'waiting_wifi' }),
    ]);
    for (const job of waitingUploads) {
      if (disposed) return;
      await runUploadJob(job);
    }
    for (const job of waitingDownloads) {
      if (disposed) return;
      await executeDownloadJob(job);
    }
  }

  async function executeDownloadJob(
    job: DownloadJob,
    runOptions: { readonly forceCellular?: boolean; readonly ifNoneMatch?: string | null } = {},
  ): Promise<void> {
    if (disposed || inFlightDownloadJobIds.has(job.id)) {
      return;
    }
    const plan = planOfflineDownload({
      byteSize: job.byteSize,
      network: currentNetwork(),
      isAutomaticRefresh: false,
      allowCellularLargeTransfers,
      forceCellular: runOptions.forceCellular,
    });
    if (plan.initialStatus === 'waiting_wifi') {
      await options.availableOfflineStore.updateDownloadJob(job.id, { status: 'waiting_wifi' });
      await refreshSnapshot();
      return;
    }

    inFlightDownloadJobIds.add(job.id);
    downloadMarkByJobId.set(job.id, job.markItemId);
    highWaterBytesByJobId.delete(job.id);

    await options.availableOfflineStore.updateDownloadJob(job.id, {
      status: 'downloading',
      attemptCount: job.attemptCount + 1,
      bytesDownloaded: 0,
      lastError: null,
    });
    await markOfflineFilesForItemStatus(job.itemId, 'downloading');
    await refreshSnapshot();

    try {
      const immediate = await transport.startDownload(
        {
          transferId: job.id,
          instanceUrl: options.instanceUrl,
          itemId: job.itemId,
          relativePath: job.localRelPath,
          expectedBytes: job.byteSize,
          ifNoneMatch: runOptions.ifNoneMatch ?? null,
          requiresUnmeteredNetwork: plan.requiresUnmeteredNetwork,
          protocolRevision,
        },
        {
          onProgress: (bytesDownloaded) => {
            recordThrottledProgress('download', job.id, bytesDownloaded);
          },
          onTerminal: (outcome) => applyDownloadOutcome(job, outcome),
        },
      );
      if (transport.isAsyncNative) {
        nativeKnownTransferIds.add(job.id);
      }
      if (immediate) {
        await applyDownloadOutcome(job, immediate);
      }
    } catch (error) {
      await applyDownloadOutcome(job, {
        status: 'failed',
        errorMessage: error instanceof Error ? error.message : 'Could not start download.',
      });
    }
  }

  async function scheduleOfflineFileDownload(input: {
    readonly markItemId: string;
    readonly item: Pick<DriveItem, 'id' | 'name' | 'size_bytes'>;
    readonly contentEtag?: string | null;
    readonly isAutomaticRefresh: boolean;
    readonly forceCellular?: boolean;
  }): Promise<void> {
    const localRelPath = buildOfflineLocalRelPath(input.item.id, input.item.name);
    const fullPath = joinStoragePath(options.availableOfflineDir, localRelPath);

    // If another mark already synced this exact file with matching content ETag and bytes on disk,
    // link this mark to the same copy without re-downloading.
    const existingRows = await options.availableOfflineStore.listFilesForItem(input.item.id);
    const alreadySynced = existingRows.find(
      (row) =>
        row.syncStatus === 'synced' &&
        row.localRelPath === localRelPath &&
        (input.contentEtag == null || row.contentEtag === input.contentEtag),
    );
    if (alreadySynced && (await options.filesystem.exists(fullPath))) {
      await options.availableOfflineStore.upsertFile({
        markItemId: input.markItemId,
        itemId: input.item.id,
        localRelPath,
        contentEtag: alreadySynced.contentEtag,
        byteSize: alreadySynced.byteSize || input.item.size_bytes,
        syncStatus: 'synced',
      });
      await maybeMarkFolderMarkSynced(input.markItemId);
      await refreshSnapshot();
      return;
    }

    const existingForMark = existingRows.find((row) => row.markItemId === input.markItemId);
    await options.availableOfflineStore.upsertFile({
      markItemId: input.markItemId,
      itemId: input.item.id,
      localRelPath,
      contentEtag: existingForMark?.contentEtag ?? input.contentEtag ?? null,
      byteSize: Math.max(0, Math.floor(input.item.size_bytes || 0)),
      syncStatus: existingForMark?.syncStatus === 'synced' ? 'stale' : 'pending',
    });

    const plan = planOfflineDownload({
      byteSize: input.item.size_bytes || 0,
      network: currentNetwork(),
      isAutomaticRefresh: input.isAutomaticRefresh,
      allowCellularLargeTransfers,
      forceCellular: input.forceCellular,
    });

    const job = await options.availableOfflineStore.enqueueDownloadJob({
      id: newIdempotencyKey(),
      markItemId: input.markItemId,
      itemId: input.item.id,
      localRelPath,
      contentEtag: existingForMark?.contentEtag ?? input.contentEtag ?? null,
      byteSize: Math.max(0, Math.floor(input.item.size_bytes || 0)),
      status: plan.initialStatus,
    });
    downloadMarkByJobId.set(job.id, job.markItemId);
    await refreshSnapshot();

    if (job.status === 'waiting_wifi' || inFlightDownloadJobIds.has(job.id)) {
      return;
    }
    if (job.status === 'queued') {
      await executeDownloadJob(job, {
        forceCellular: input.forceCellular,
        ifNoneMatch: existingForMark?.contentEtag ?? null,
      });
    }
  }

  async function runSimpleUpload(job: UploadJob): Promise<UploadJob> {
    const controller = new AbortController();
    const entry = { controller, reason: null as 'pause' | 'cancel' | null };
    simpleControllers.set(job.id, entry);

    const stagedPath = joinStoragePath(options.tusStagingDir, job.localRelPath);
    try {
      highWaterBytesByJobId.delete(job.id);
      await options.uploadJobsStore.updateUploadJob(job.id, {
        status: 'uploading',
        attemptCount: job.attemptCount + 1,
        bytesUploaded: 0,
        lastError: null,
      });
      await refreshSnapshot();

      const bytes = await options.binaryFiles.readBytes(stagedPath);
      if (!bytes) {
        const failed = (await options.uploadJobsStore.updateUploadJob(job.id, {
          status: 'failed',
          lastError: 'The staged upload file is no longer available.',
        }))!;
        await refreshSnapshot();
        return failed;
      }

      const params = new URLSearchParams({ name: job.filename });
      if (job.targetParentId) {
        params.set('parent_id', job.targetParentId);
      }
      if (job.collisionPolicy === 'keep_both' || job.collisionPolicy === 'replace') {
        params.set('collision', job.collisionPolicy);
      }

      const headers = await authHeaders({
        'Content-Type': 'application/octet-stream',
        'Idempotency-Key': job.idempotencyKey,
        ...(job.collisionPolicy === 'replace' && job.ifMatch ? { 'If-Match': job.ifMatch } : {}),
      });

      const res = await fetchImpl(
        `${options.instanceUrl.replace(/\/+$/, '')}/api/v1/drive/items/upload?${params.toString()}`,
        {
          method: 'POST',
          headers,
          body: bytes as unknown as BodyInit,
          signal: controller.signal,
        },
      );

      if (res.status === 409) {
        const problem = await readProblemJson(res);
        const writeEtag = extractConflictEtag(res, problem);
        if (!job.interactive) {
          if (job.collisionPolicy === 'keep_both') {
            const failed = (await options.uploadJobsStore.updateUploadJob(job.id, {
              status: 'failed',
              lastError: extractProblemMessage(problem, 'Upload conflict could not be resolved.'),
            }))!;
            await refreshSnapshot();
            return failed;
          }
          const retried = (await options.uploadJobsStore.updateUploadJob(job.id, {
            collisionPolicy: 'keep_both',
            ifMatch: null,
            idempotencyKey: newIdempotencyKey(),
            status: 'queued',
          }))!;
          return runSimpleUpload(retried);
        }
        const collisionJob = (await options.uploadJobsStore.updateUploadJob(job.id, {
          status: 'collision',
          ifMatch: writeEtag,
          lastError: extractProblemMessage(
            problem,
            `A file named “${job.filename}” already exists.`,
          ),
        }))!;
        await refreshSnapshot();
        return collisionJob;
      }

      if (!res.ok) {
        const problem = await readProblemJson(res);
        const failed = (await options.uploadJobsStore.updateUploadJob(job.id, {
          status: res.status >= 500 || res.status === 429 ? 'needs_retry' : 'failed',
          lastError: extractProblemMessage(problem, `Upload failed (${res.status}).`),
        }))!;
        await refreshSnapshot();
        return failed;
      }

      const item = (await res.json()) as { id?: string };
      await options.filesystem.remove(stagedPath).catch(() => undefined);
      const completed = (await options.uploadJobsStore.updateUploadJob(job.id, {
        status: 'completed',
        bytesUploaded: bytes.byteLength,
        targetItemId: typeof item.id === 'string' ? item.id : null,
        lastError: null,
      }))!;
      await refreshSnapshot();
      await options.onDriveMutated?.();
      return completed;
    } catch (error) {
      if (entry.reason === 'pause') {
        const paused = (await options.uploadJobsStore.updateUploadJob(job.id, { status: 'paused' }))!;
        await refreshSnapshot();
        return paused;
      }
      if (entry.reason === 'cancel') {
        await options.filesystem.remove(stagedPath).catch(() => undefined);
        const cancelled = (await options.uploadJobsStore.updateUploadJob(job.id, { status: 'cancelled' }))!;
        await refreshSnapshot();
        return cancelled;
      }
      const retryable = (await options.uploadJobsStore.updateUploadJob(job.id, {
        status: 'needs_retry',
        lastError: error instanceof Error ? error.message : 'Upload interrupted.',
      }))!;
      await refreshSnapshot();
      return retryable;
    } finally {
      simpleControllers.delete(job.id);
    }
  }

  async function runTusUpload(
    job: UploadJob,
    runOptions: { readonly forceCellular?: boolean } = {},
  ): Promise<UploadJob> {
    const plan = planDriveUpload({
      byteSize: job.byteSize,
      network: currentNetwork(),
      limits: options.getDriveLimits?.(),
      allowCellularLargeTransfers,
      forceCellular: runOptions.forceCellular,
    });
    if (plan.initialStatus === 'waiting_wifi') {
      const held = (await options.uploadJobsStore.updateUploadJob(job.id, {
        status: 'waiting_wifi',
      }))!;
      await refreshSnapshot();
      return held;
    }

    // Native outpost-tus validates `byteSize > 5 MiB` and `chunkSizeBytes in {4 MiB, 16 MiB}`.
    // When a server advertises lower limits, route via HTTP fallback so native never rejects it.
    const useHttpFallback =
      Boolean(transport.isAsyncNative) &&
      (job.byteSize <= DEFAULT_SIMPLE_UPLOAD_MAX_BYTES ||
        plan.chunkSizeBytes < TUS_CHUNK_BYTES_CELLULAR);
    const activeTransport = useHttpFallback ? httpFallbackTransport : transport;

    const stagedPath = joinStoragePath(options.tusStagingDir, job.localRelPath);
    const sourceUri = toFileUri(stagedPath);
    const freshSession = job.tusUploadUrl === null;
    if (freshSession) {
      highWaterBytesByJobId.delete(job.id);
    }

    await options.uploadJobsStore.updateUploadJob(job.id, {
      status: 'uploading',
      attemptCount: job.attemptCount + 1,
      ...(freshSession ? { bytesUploaded: 0 } : {}),
      lastError: null,
    });
    await refreshSnapshot();

    const collision: 'keep_both' | 'replace' | null =
      job.collisionPolicy === 'keep_both' || job.collisionPolicy === 'replace'
        ? job.collisionPolicy
        : null;

    try {
      const immediate = await activeTransport.startTusUpload(
        {
          transferId: job.id,
          instanceUrl: options.instanceUrl,
          sourceUri,
          fileName: job.filename,
          parentId: job.targetParentId,
          byteSize: job.byteSize,
          chunkSizeBytes: plan.chunkSizeBytes,
          nativeChunkSizeBytes: plan.nativeChunkSizeBytes,
          collision,
          ifMatch: collision === 'replace' ? job.ifMatch : null,
          idempotencyKey: job.idempotencyKey,
          tusUploadUrl: job.tusUploadUrl,
          requiresUnmeteredNetwork: plan.requiresUnmeteredNetwork,
          protocolRevision,
        },
        {
          onProgress: (bytesUploaded) => {
            recordThrottledProgress('upload', job.id, bytesUploaded);
          },
          onTusSessionUrl: async (uploadUrl, nextIdempotencyKey) => {
            if (uploadUrl === null) {
              highWaterBytesByJobId.delete(job.id);
              const current = await options.uploadJobsStore.getUploadJob(job.id);
              const nextAttempt = (current?.attemptCount ?? job.attemptCount) + 1;
              await options.uploadJobsStore.updateUploadJob(job.id, {
                tusUploadUrl: null,
                attemptCount: nextAttempt,
                bytesUploaded: 0,
                ...(nextIdempotencyKey ? { idempotencyKey: nextIdempotencyKey } : {}),
              });
              await refreshSnapshot();
              return;
            }
            await options.uploadJobsStore.updateUploadJob(job.id, {
              tusUploadUrl: uploadUrl,
              ...(nextIdempotencyKey ? { idempotencyKey: nextIdempotencyKey } : {}),
            });
          },
          onTerminal: async (outcome) => {
            await applyTusUploadOutcome(job, outcome, runOptions);
          },
        },
      );
      if (activeTransport.isAsyncNative) {
        nativeKnownTransferIds.add(job.id);
      }
      if (immediate) {
        return applyTusUploadOutcome(job, immediate, runOptions);
      }
      return (await options.uploadJobsStore.getUploadJob(job.id)) ?? job;
    } catch (error) {
      return applyTusUploadOutcome(
        job,
        {
          status: 'failed',
          errorMessage: error instanceof Error ? error.message : 'Could not start upload.',
        },
        runOptions,
      );
    }
  }

  async function runUploadJob(
    job: UploadJob,
    runOptions: { readonly forceCellular?: boolean } = {},
  ): Promise<UploadJob> {
    if (job.tier === 'simple') {
      return runSimpleUpload(job);
    }
    return runTusUpload(job, runOptions);
  }

  async function reconcileMarks(
    showHidden: boolean,
    isAutomaticRefresh: boolean,
    scopeChanges: readonly SyncChangeItem[] | null,
  ): Promise<void> {
    const marks = await options.availableOfflineStore.listMarks();
    if (marks.length === 0) return;

    const changedIds = scopeChanges
      ? new Set(scopeChanges.map((c) => c.resource_id).filter(Boolean))
      : null;
    const changedParents = scopeChanges
      ? new Set(scopeChanges.map((c) => c.parent_id).filter((id): id is string => Boolean(id)))
      : null;
    const hasUnparentedChange = scopeChanges ? scopeChanges.some((c) => !c.parent_id) : true;

    for (const mark of marks) {
      if (disposed) return;

      if (mark.itemKind === 'file') {
        if (changedIds && !changedIds.has(mark.itemId)) {
          continue;
        }
        const head = await probeRemoteFileHead(mark.itemId);
        if (!head.exists) {
          const removed = await options.availableOfflineStore.removeMark(mark.itemId);
          await deleteOrphanedOfflineFiles(removed.orphanedLocalRelPaths);
          await refreshSnapshot();
          continue;
        }
        const tracked = (await options.availableOfflineStore.listFiles(mark.itemId))[0] ?? null;
        const localPath = tracked
          ? joinStoragePath(options.availableOfflineDir, tracked.localRelPath)
          : null;
        const hasDiskCopy = localPath ? await options.filesystem.exists(localPath) : false;
        if (
          tracked &&
          hasDiskCopy &&
          head.etag &&
          tracked.contentEtag === head.etag &&
          tracked.syncStatus === 'synced'
        ) {
          continue;
        }
        let itemMeta: Pick<DriveItem, 'id' | 'name' | 'size_bytes'>;
        try {
          const live = await fetchDriveItem(options.apiClient, mark.itemId, { showHidden: true });
          itemMeta = {
            id: live.id,
            name: live.name,
            size_bytes: head.byteSize ?? live.size_bytes,
          };
        } catch {
          const fallbackName = tracked?.localRelPath.split('/').at(-1) ?? 'file';
          itemMeta = {
            id: mark.itemId,
            name: fallbackName,
            size_bytes: head.byteSize ?? tracked?.byteSize ?? 0,
          };
        }
        await scheduleOfflineFileDownload({
          markItemId: mark.itemId,
          item: itemMeta,
          contentEtag: head.etag,
          isAutomaticRefresh,
        });
      } else {
        const trackedFiles = await options.availableOfflineStore.listFiles(mark.itemId);
        const trackedById = new Map(trackedFiles.map((f) => [f.itemId, f]));

        // When scoped to delta changes, skip unrelated folder marks unless the folder itself,
        // a tracked descendant, a direct child, or an unparented/nested move could affect it.
        if (changedIds && changedParents) {
          const touchesMark =
            changedIds.has(mark.itemId) ||
            changedParents.has(mark.itemId) ||
            hasUnparentedChange ||
            [...changedIds].some((id) => trackedById.has(id)) ||
            changedParents.size > 0;
          if (!touchesMark) {
            continue;
          }
        }

        // Always pass showHidden: true when verifying existence of a marked folder so hidden
        // folders are never spuriously deleted on sync.
        let folderExists = true;
        try {
          await fetchDriveItem(options.apiClient, mark.itemId, { showHidden: true });
        } catch (error) {
          const status = (error as { status?: number } | null)?.status;
          if (status === 404) {
            folderExists = false;
          } else {
            continue;
          }
        }
        if (!folderExists) {
          const removed = await options.availableOfflineStore.removeMark(mark.itemId);
          await deleteOrphanedOfflineFiles(removed.orphanedLocalRelPaths);
          await refreshSnapshot();
          continue;
        }

        const { files: liveFiles, folderIds: liveFolderIds } = await collectFolderFilesRecursive(
          mark.itemId,
          showHidden,
        );
        const liveById = new Map(liveFiles.map((f) => [f.id, f]));

        // Clean up deleted or moved-out descendants (respecting overlapping marks and preserving
        // hidden files that were already tracked under this mark when showHidden is false).
        for (const tracked of trackedFiles) {
          if (liveById.has(tracked.itemId)) {
            continue;
          }
          if (!showHidden) {
            // Confirm it didn't simply vanish because it's a hidden dotfile still inside this folder.
            try {
              const hiddenCheck = await fetchDriveItem(options.apiClient, tracked.itemId, {
                showHidden: true,
              });
              if (hiddenCheck.hidden && hiddenCheck.parent_id && liveFolderIds.has(hiddenCheck.parent_id)) {
                liveById.set(hiddenCheck.id, hiddenCheck);
                liveFiles.push(hiddenCheck);
                continue;
              }
            } catch {
              // 404 -> truly deleted; fall through to cleanup.
            }
          }
          const activeJob = await options.availableOfflineStore.getActiveDownloadJobForItem(
            tracked.itemId,
          );
          const removed = await options.availableOfflineStore.removeFile(
            mark.itemId,
            tracked.itemId,
          );
          if (activeJob) {
            const after = await options.availableOfflineStore.getDownloadJob(activeJob.id);
            if (!after || after.status === 'cancelled') {
              downloadMarkByJobId.delete(activeJob.id);
              await transport.cancelTransfer(activeJob.id).catch(() => undefined);
            }
          }
          await deleteOrphanedOfflineFiles(removed.orphanedLocalRelPaths);
        }

        // Sync new and changed descendants. When scoped to delta changes, only HEAD files that
        // either appeared in `changedIds`, are brand new (`!tracked`), or are missing on disk.
        for (const liveFile of liveFiles) {
          const tracked = trackedById.get(liveFile.id);
          const localPath = tracked
            ? joinStoragePath(options.availableOfflineDir, tracked.localRelPath)
            : null;
          const hasDiskCopy = localPath ? await options.filesystem.exists(localPath) : false;

          if (
            tracked &&
            hasDiskCopy &&
            tracked.syncStatus === 'synced' &&
            changedIds &&
            !changedIds.has(liveFile.id)
          ) {
            continue;
          }

          const head = await probeRemoteFileHead(liveFile.id);
          if (!head.exists) {
            continue;
          }
          if (
            tracked &&
            hasDiskCopy &&
            head.etag &&
            tracked.contentEtag === head.etag &&
            tracked.syncStatus === 'synced'
          ) {
            continue;
          }
          await scheduleOfflineFileDownload({
            markItemId: mark.itemId,
            item: {
              id: liveFile.id,
              name: liveFile.name,
              size_bytes: head.byteSize ?? liveFile.size_bytes,
            },
            contentEtag: head.etag,
            isAutomaticRefresh,
          });
        }
        await maybeMarkFolderMarkSynced(mark.itemId);
        await refreshSnapshot();
      }
    }
  }

  async function drainPendingDeltaReconciles(): Promise<void> {
    if (deltaReconcileInFlight) {
      return deltaReconcileInFlight;
    }
    const run = (async () => {
      while (pendingDeltaChanges.length > 0 && !disposed) {
        const batch = pendingDeltaChanges;
        const showHidden = pendingDeltaShowHidden;
        pendingDeltaChanges = [];
        pendingDeltaShowHidden = false;
        await reconcileMarks(showHidden, true, batch);
      }
    })().finally(() => {
      deltaReconcileInFlight = null;
    });
    deltaReconcileInFlight = run;
    return run;
  }

  async function reconcileNativeTransfers(): Promise<void> {
    if (!transport.listTransfers) {
      await refreshSnapshot();
      return;
    }
    const nativeList = await transport.listTransfers();
    const nativeById = new Map(nativeList.map((s) => [s.transferId, s]));

    const [uploads, downloads] = await Promise.all([
      options.uploadJobsStore.listUploadJobs(),
      options.availableOfflineStore.listDownloadJobs(),
    ]);
    const existingUploadIds = new Set(uploads.map((u) => u.id));
    const normalizedInstance = options.instanceUrl.trim().replace(/\/+$/, '').toLowerCase();

    // Adopt extension-initiated background tus uploads (Share Extension, File Provider)
    // that match the active Instance so they surface in the main app's Transfers sheet.
    for (const snap of nativeList) {
      if (snap.kind !== 'upload' || existingUploadIds.has(snap.transferId)) {
        continue;
      }
      if (snap.ownerProcess !== 'share-extension' && snap.ownerProcess !== 'file-provider') {
        continue;
      }
      if (
        snap.instanceUrl &&
        snap.instanceUrl.trim().replace(/\/+$/, '').toLowerCase() !== normalizedInstance
      ) {
        continue;
      }
      const adopted = await options.uploadJobsStore.enqueueUploadJob({
        id: snap.transferId,
        localRelPath: `extension/${snap.ownerProcess}/${snap.transferId}`,
        targetParentId: snap.parentId ?? null,
        filename: snap.fileName?.trim() || 'Shared file',
        byteSize: Math.max(0, Math.floor(snap.totalBytes)),
        idempotencyKey: snap.transferId,
        tier: 'tus',
        status: 'queued',
        collisionPolicy: 'keep_both',
        interactive: false,
      });
      existingUploadIds.add(adopted.id);
      uploads.push(adopted);
    }

    for (const job of uploads) {
      const snap = nativeById.get(job.id);
      if (snap) {
        if (snap.state === 'running' || snap.state === 'queued') {
          nativeKnownTransferIds.add(job.id);
          await options.uploadJobsStore.updateUploadJob(job.id, {
            status: 'uploading',
            bytesUploaded: snap.bytesTransferred,
          });
        } else {
          const outcome = nativeSnapshotToOutcome(snap);
          if (outcome && job.status !== 'completed' && job.status !== 'cancelled') {
            await applyTusUploadOutcome(job, outcome);
          }
        }
      } else if (job.tier === 'tus' && job.status === 'uploading') {
        await options.uploadJobsStore.updateUploadJob(job.id, {
          status: 'needs_retry',
          lastError: 'The upload stopped while the app was closed.',
        });
      }
    }

    for (const job of downloads) {
      const snap = nativeById.get(job.id);
      if (snap) {
        if (snap.state === 'running' || snap.state === 'queued') {
          nativeKnownTransferIds.add(job.id);
          downloadMarkByJobId.set(job.id, job.markItemId);
          await options.availableOfflineStore.updateDownloadJob(job.id, {
            status: 'downloading',
            bytesDownloaded: snap.bytesTransferred,
          });
        } else {
          const outcome = nativeSnapshotToOutcome(snap);
          if (outcome && job.status !== 'completed' && job.status !== 'cancelled') {
            await applyDownloadOutcome(job, outcome);
          }
        }
      } else if (job.status === 'downloading') {
        await options.availableOfflineStore.updateDownloadJob(job.id, {
          status: 'needs_retry',
          lastError: 'The download stopped while the app was closed.',
        });
      }
    }

    await refreshSnapshot();
  }

  return {
    getSnapshot: () => snapshot,

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    refreshSnapshot,
    reconcileNativeTransfers,

    async onNetworkKindChange(network) {
      if (disposed || (network !== 'wifi' && network !== 'ethernet')) {
        return;
      }
      await releaseWaitingWifiJobs();
    },

    getAllowCellularLargeTransfers: () => allowCellularLargeTransfers,
    async setAllowCellularLargeTransfers(allow) {
      const wasAllowed = allowCellularLargeTransfers;
      allowCellularLargeTransfers = allow;
      // Turning the switch on starts the transfers that were holding for Wi-Fi
      // right away, so the User sees the change without leaving Settings. They
      // run on their own (Transfers shows progress); the switch never waits on
      // them, so it can be turned back off at once.
      if (allow && !wasAllowed && !disposed) {
        void releaseWaitingWifiJobs().catch(() => undefined);
      }
    },

    async checkFolderOfflineSummary(folderId, checkOptions = {}) {
      const capabilities = options.getCapabilities?.();
      if (capabilities !== undefined && !hasCapability(capabilities, MOBILE_CAPABILITIES.DRIVE_FOLDER_SUMMARY)) {
        return {
          kind: 'capability_missing',
          message: formatCapabilityGateMessage(MOBILE_CAPABILITIES.DRIVE_FOLDER_SUMMARY),
        };
      }
      const result = await options.apiClient.GET('/api/v1/drive/items/{id}/summary', {
        params: {
          path: { id: folderId },
          query: checkOptions.showHidden ? { show_hidden: true } : {},
        },
      });
      if (result.response.ok && result.data) {
        return {
          kind: 'summary',
          summary: result.data,
          requiresConfirmation: shouldConfirmFolderOffline(result.data),
        };
      }
      if (result.response.status === 404 || result.response.status === 501) {
        return {
          kind: 'capability_missing',
          message: formatCapabilityGateMessage(MOBILE_CAPABILITIES.DRIVE_FOLDER_SUMMARY),
        };
      }
      return {
        kind: 'size_unknown',
        message: 'Could not determine folder size before downloading.',
      };
    },

    async markAvailableOffline(item, markOptions = {}) {
      await options.availableOfflineStore.upsertMark({
        itemId: item.id,
        itemKind: item.kind,
      });
      if (item.kind === 'file') {
        const head = await probeRemoteFileHead(item.id).catch(() => ({
          exists: true,
          etag: null,
          byteSize: null,
        }));
        await scheduleOfflineFileDownload({
          markItemId: item.id,
          item: {
            id: item.id,
            name: item.name,
            size_bytes: head.byteSize ?? item.size_bytes,
          },
          contentEtag: head.etag,
          isAutomaticRefresh: false,
          forceCellular: markOptions.forceCellular,
        });
      } else {
        const { files: descendants } = await collectFolderFilesRecursive(
          item.id,
          Boolean(markOptions.showHidden),
        );
        for (const file of descendants) {
          await scheduleOfflineFileDownload({
            markItemId: item.id,
            item: file,
            isAutomaticRefresh: false,
            forceCellular: markOptions.forceCellular,
          });
        }
        await maybeMarkFolderMarkSynced(item.id);
        await refreshSnapshot();
      }
    },

    async unmarkAvailableOffline(itemId) {
      const jobsBefore = await options.availableOfflineStore.listDownloadJobs({
        status: ACTIVE_DOWNLOAD_JOB_STATUSES,
      });
      for (const job of jobsBefore) {
        if (job.markItemId === itemId) {
          downloadMarkByJobId.set(job.id, itemId);
        }
      }
      const removed = await options.availableOfflineStore.removeMark(itemId);
      await this.cleanupUnmarkedOfflineItem(itemId, removed.orphanedLocalRelPaths);
      return removed.orphanedLocalRelPaths;
    },

    async cleanupUnmarkedOfflineItem(itemId, orphanedLocalRelPaths) {
      const candidateJobIds: string[] = [];
      for (const [jobId, markId] of downloadMarkByJobId.entries()) {
        if (markId === itemId) {
          candidateJobIds.push(jobId);
        }
      }
      for (const jobId of candidateJobIds) {
        const surviving = await options.availableOfflineStore.getDownloadJob(jobId);
        if (!surviving || surviving.status === 'cancelled') {
          downloadMarkByJobId.delete(jobId);
          inFlightDownloadJobIds.delete(jobId);
          nativeKnownTransferIds.delete(jobId);
          highWaterBytesByJobId.delete(jobId);
          await transport.cancelTransfer(jobId).catch(() => undefined);
        } else {
          // Rehomed to an overlapping mark: update our in-memory owner map.
          downloadMarkByJobId.set(jobId, surviving.markItemId);
        }
      }
      await deleteOrphanedOfflineFiles(orphanedLocalRelPaths);
      await refreshSnapshot();
    },

    async syncFromDriveChanges(changes, syncOptions = {}) {
      const driveChanges = changes.filter(isAvailableOfflineSyncChange);
      if (driveChanges.length === 0) {
        return;
      }
      pendingDeltaChanges.push(...driveChanges);
      if (syncOptions.showHidden) {
        pendingDeltaShowHidden = true;
      }
      await drainPendingDeltaReconciles();
    },

    async refreshAllOfflineMarks(refreshOptions = {}) {
      await reconcileMarks(Boolean(refreshOptions.showHidden), true, null);
    },

    async enqueueUpload(input) {
      const id = input.id?.trim() || newIdempotencyKey();
      const idempotencyKey = input.idempotencyKey?.trim() || newIdempotencyKey();
      const localRelPath = `${id}.upload`;
      const stagedPath = joinStoragePath(options.tusStagingDir, localRelPath);

      await options.filesystem.ensureDir(options.tusStagingDir);

      // Measure authoritative size on disk so missing/mismatched picker sizes never route
      // large videos to simple upload or fail native `source_size_mismatch`.
      let actualSize: number;
      if (input.bytes) {
        actualSize = input.bytes.byteLength;
      } else if (input.sourceUri) {
        const sourcePath = stripFileScheme(input.sourceUri);
        const measured = await options.filesystem.sizeBytes(sourcePath);
        if (measured > 0) {
          actualSize = measured;
        } else if (await options.filesystem.exists(sourcePath)) {
          actualSize = 0;
        } else {
          throw new Error(`Could not read bytes for upload “${input.fileName}”.`);
        }
      } else {
        throw new Error(`Could not read bytes for upload “${input.fileName}”.`);
      }

      const plan = planDriveUpload({
        byteSize: actualSize,
        network: currentNetwork(),
        limits: options.getDriveLimits?.(),
        allowCellularLargeTransfers,
        forceCellular: input.forceCellular,
      });

      // Always stage the source into app storage before any upload runs. A `Keep both` /
      // `Replace` collision answer, a Retry, or a relaunch re-runs the job from `stagedPath`
      // long after the picker's temporary file may be gone, so native `outpost-tus` must
      // never be handed a path that only existed for the first attempt.
      if (input.bytes) {
        await options.binaryFiles.writeBytes(stagedPath, input.bytes);
      } else if (input.sourceUri) {
        // Stream-copy via OS file copy without buffering multi-GB videos into JS memory.
        await copyOrWriteFile(stripFileScheme(input.sourceUri), stagedPath);
      }

      const interactive = input.interactive !== false;
      const collisionPolicy: UploadJobCollisionPolicy = interactive ? 'create_only' : 'keep_both';
      const job = await options.uploadJobsStore.enqueueUploadJob({
        id,
        localRelPath,
        targetParentId: input.parentId ?? null,
        filename: input.fileName,
        mimeType: input.mimeType ?? null,
        byteSize: actualSize,
        idempotencyKey,
        tier: plan.tier,
        status: plan.initialStatus,
        collisionPolicy,
        interactive,
      });
      await refreshSnapshot();

      if (job.status === 'waiting_wifi') {
        return job;
      }
      return runUploadJob(job, { forceCellular: input.forceCellular });
    },

    async resolveUploadCollision(jobId, choice) {
      const existing = await options.uploadJobsStore.getUploadJob(jobId);
      if (!existing) return null;
      highWaterBytesByJobId.delete(jobId);
      const updated = await options.uploadJobsStore.updateUploadJob(jobId, {
        collisionPolicy: choice,
        ifMatch: choice === 'replace' ? existing.ifMatch : null,
        tusUploadUrl: null,
        bytesUploaded: 0,
        idempotencyKey: newIdempotencyKey(),
        status: 'queued',
        lastError: null,
      });
      if (!updated) return null;
      await refreshSnapshot();
      return runUploadJob(updated);
    },

    async pauseUpload(jobId) {
      const job = await options.uploadJobsStore.getUploadJob(jobId);
      if (!job) return;
      if (job.tier === 'simple') {
        const active = simpleControllers.get(jobId);
        if (active) {
          active.reason = 'pause';
          active.controller.abort();
        }
      } else {
        await transport.pauseTransfer(jobId);
        if (hasDistinctFallback) {
          await httpFallbackTransport.pauseTransfer(jobId);
        }
      }
      await options.uploadJobsStore.updateUploadJob(jobId, { status: 'paused' });
      await refreshSnapshot();
    },

    async resumeUpload(jobId) {
      const job = await options.uploadJobsStore.getUploadJob(jobId);
      if (!job) return;
      if (job.tier === 'tus' && transport.isAsyncNative && nativeKnownTransferIds.has(jobId)) {
        const resumed = await transport.resumeTransfer(jobId);
        if (resumed) {
          await options.uploadJobsStore.updateUploadJob(jobId, {
            status: 'uploading',
            lastError: null,
          });
          await refreshSnapshot();
          return;
        }
      }
      await runUploadJob(job);
    },

    async retryUpload(jobId) {
      const job = await options.uploadJobsStore.getUploadJob(jobId);
      if (!job) return;
      if (job.tier === 'tus' && transport.isAsyncNative && nativeKnownTransferIds.has(jobId)) {
        const resumed = await transport.resumeTransfer(jobId);
        if (resumed) {
          await options.uploadJobsStore.updateUploadJob(jobId, {
            status: 'uploading',
            lastError: null,
          });
          await refreshSnapshot();
          return;
        }
      }
      await runUploadJob(job);
    },

    async uploadNow(jobId) {
      const job = await options.uploadJobsStore.getUploadJob(jobId);
      if (!job) return;
      await runUploadJob(job, { forceCellular: true });
    },

    async cancelUpload(jobId) {
      const job = await options.uploadJobsStore.getUploadJob(jobId);
      if (!job) return;
      nativeKnownTransferIds.delete(jobId);
      highWaterBytesByJobId.delete(jobId);
      if (job.tier === 'simple') {
        const active = simpleControllers.get(jobId);
        if (active) {
          active.reason = 'cancel';
          active.controller.abort();
        }
      } else {
        await transport.cancelTransfer(jobId, { tusUploadUrl: job.tusUploadUrl });
        if (hasDistinctFallback) {
          await httpFallbackTransport.cancelTransfer(jobId, { tusUploadUrl: job.tusUploadUrl });
        }
      }
      const stagedPath = joinStoragePath(options.tusStagingDir, job.localRelPath);
      await options.filesystem.remove(stagedPath).catch(() => undefined);
      await options.uploadJobsStore.updateUploadJob(jobId, {
        status: 'cancelled',
        lastError: null,
      });
      await refreshSnapshot();
    },

    async pauseDownload(jobId) {
      await transport.pauseTransfer(jobId);
      await options.availableOfflineStore.updateDownloadJob(jobId, { status: 'paused' });
      await refreshSnapshot();
    },

    async resumeDownload(jobId) {
      const job = await options.availableOfflineStore.getDownloadJob(jobId);
      if (!job) return;
      if (transport.isAsyncNative && nativeKnownTransferIds.has(jobId)) {
        const resumed = await transport.resumeTransfer(jobId);
        if (resumed) {
          await options.availableOfflineStore.updateDownloadJob(jobId, {
            status: 'downloading',
            lastError: null,
          });
          await refreshSnapshot();
          return;
        }
      }
      await executeDownloadJob(job);
    },

    async retryDownload(jobId) {
      const job = await options.availableOfflineStore.getDownloadJob(jobId);
      if (!job) return;
      if (transport.isAsyncNative && nativeKnownTransferIds.has(jobId)) {
        const resumed = await transport.resumeTransfer(jobId);
        if (resumed) {
          await options.availableOfflineStore.updateDownloadJob(jobId, {
            status: 'downloading',
            lastError: null,
          });
          await refreshSnapshot();
          return;
        }
      }
      await executeDownloadJob(job);
    },

    async downloadNow(jobId) {
      const job = await options.availableOfflineStore.getDownloadJob(jobId);
      if (!job) return;
      await executeDownloadJob(job, { forceCellular: true });
    },

    async cancelDownload(jobId) {
      downloadMarkByJobId.delete(jobId);
      inFlightDownloadJobIds.delete(jobId);
      nativeKnownTransferIds.delete(jobId);
      highWaterBytesByJobId.delete(jobId);
      await transport.cancelTransfer(jobId);
      await options.availableOfflineStore.updateDownloadJob(jobId, {
        status: 'cancelled',
        lastError: null,
      });
      await refreshSnapshot();
    },

    async clearCompleted() {
      const [uploads, downloads] = await Promise.all([
        options.uploadJobsStore.listUploadJobs({ status: ['completed', 'cancelled'] }),
        options.availableOfflineStore.listDownloadJobs({ status: ['completed', 'cancelled'] }),
      ]);
      for (const u of uploads) {
        await options.uploadJobsStore.removeUploadJob(u.id);
      }
      for (const d of downloads) {
        await options.availableOfflineStore.removeDownloadJob(d.id);
      }
      await refreshSnapshot();
    },

    async cancelAll() {
      for (const entry of simpleControllers.values()) {
        entry.reason = 'cancel';
        entry.controller.abort();
      }
      simpleControllers.clear();
      inFlightDownloadJobIds.clear();
      downloadMarkByJobId.clear();
      nativeKnownTransferIds.clear();
      highWaterBytesByJobId.clear();
      activeBatchJobIds.clear();
      await transport.cancelAllTransfers();
      if (hasDistinctFallback) {
        await httpFallbackTransport.cancelAllTransfers();
      }
      if (!disposed) {
        await refreshSnapshot();
      }
    },

    async dispose() {
      disposed = true;
      for (const entry of simpleControllers.values()) {
        entry.reason = 'cancel';
        entry.controller.abort();
      }
      simpleControllers.clear();
      inFlightDownloadJobIds.clear();
      downloadMarkByJobId.clear();
      nativeKnownTransferIds.clear();
      lastProgressPersistAt.clear();
      highWaterBytesByJobId.clear();
      activeBatchJobIds.clear();
      transport.setGlobalEventHandlers?.(null);
      transport.dispose?.();
      if (hasDistinctFallback) {
        httpFallbackTransport.dispose?.();
      }
      listeners.clear();
    },
  };
}
