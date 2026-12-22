/**
 * Shapes shared by the `outpost-tus` JS wrapper and its native modules
 * (iOS `TUSKit` + background `URLSession`; Android `tus-android-client` +
 * `JobScheduler` User-Initiated Data Transfer jobs / `WorkManager` fallback).
 */

export type TransferKind = 'upload' | 'download';

export type TransferProcess = 'app' | 'share-extension' | 'file-provider';

export type TransferState =
  | 'queued'
  | 'running'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type CollisionPolicy = 'keep_both' | 'replace';

export interface StartTusUploadOptions {
  /** Stable id for this transfer (the durable `upload_jobs` row id). UUID. */
  readonly transferId: string;
  /** Signed-in Instance origin, e.g. `https://outpost.example.com`. */
  readonly instanceUrl: string;
  /**
   * `file://` URI of the bytes to send. Native copies them into durable
   * app-private staging before returning, so the source may be a temporary
   * picker or camera file.
   */
  readonly sourceUri: string;
  readonly fileName: string;
  /** Destination folder; omitted or null uploads to the Drive root. */
  readonly parentId?: string | null;
  readonly byteSize: number;
  readonly chunkSizeBytes: number;
  readonly collision?: CollisionPolicy;
  /** Strong ETag from the `409` `WriteETag`, required with `collision: 'replace'`. */
  readonly ifMatch?: string;
  /** UUID sent as `Idempotency-Key` on the `tus` creation request. */
  readonly idempotencyKey: string;
  /** Hold the transfer until the device is on an unmetered network (Wi-Fi). */
  readonly requiresUnmeteredNetwork?: boolean;
  readonly protocolRevision?: number;
  /** Process partition owning this upload (`app` by default). */
  readonly ownerProcess?: TransferProcess;
}

export interface StartDownloadOptions {
  /** Stable id for this transfer (the durable `download_jobs` row id). UUID. */
  readonly transferId: string;
  readonly instanceUrl: string;
  /** Drive item to fetch through `GET /api/v1/drive/items/{id}/download`. */
  readonly itemId: string;
  /**
   * Path under the module's durable `Available Offline` root, such as
   * `<itemId>/<contentEtag>/report.pdf`. Never absolute and never `..`.
   */
  readonly relativePath: string;
  readonly expectedBytes?: number;
  readonly requiresUnmeteredNetwork?: boolean;
  readonly protocolRevision?: number;
}

export interface TransferError {
  readonly code: string;
  readonly message: string;
  readonly httpStatus?: number;
}

export interface TransferResult {
  /** Uploads: the committed Drive item id (`X-Outpost-Item-Id`). */
  readonly itemId?: string;
  /** Uploads: the committed item's strong ETag. */
  readonly etag?: string;
  /** Uploads: the `tus` upload URL (`/api/v1/uploads/{id}`). */
  readonly uploadUrl?: string;
  /** Downloads: `file://` URI of the finished offline copy. */
  readonly fileUri?: string;
}

export interface TransferSnapshot {
  readonly transferId: string;
  readonly kind: TransferKind;
  readonly state: TransferState;
  readonly ownerProcess?: TransferProcess;
  readonly instanceUrl?: string;
  readonly fileName?: string;
  readonly parentId?: string | null;
  readonly bytesTransferred: number;
  readonly totalBytes: number;
  readonly error?: TransferError;
  readonly result?: TransferResult;
}

export interface TransferProgressEvent {
  readonly transferId: string;
  readonly kind: TransferKind;
  readonly bytesTransferred: number;
  readonly totalBytes: number;
}

export type TransferStateChangeEvent = TransferSnapshot;

export interface CancelAllTransfersResult {
  /** Ids of the transfers that were stopped and whose staged bytes were deleted. */
  readonly cancelledTransferIds: readonly string[];
}
