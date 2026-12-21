import type { components } from '@outpost/api-client';

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

/** Foreground uploads at or under this size use simple upload (capped by server limit). */
export const DEFAULT_SIMPLE_UPLOAD_MAX_BYTES = 5 * MiB;
/** `tus` chunk size on cellular or unknown networks. */
export const TUS_CHUNK_BYTES_CELLULAR = 4 * MiB;
/** Default `tus` chunk size on Wi-Fi / Ethernet. */
export const DEFAULT_TUS_CHUNK_BYTES_WIFI = 16 * MiB;
/** Large transfers over this threshold hold for Wi-Fi on cellular by default. */
export const CELLULAR_HOLD_BYTES = 100 * MiB;
/** Recursive folders at or above this total size prompt before marking Available Offline. */
export const AVAILABLE_OFFLINE_CONFIRM_BYTES = GiB;

export type NetworkKind = 'wifi' | 'ethernet' | 'cellular' | 'unknown';
export type DriveUploadTier = 'simple' | 'tus';

export type DriveFolderSummary = components['schemas']['FolderSummary'];

export interface DriveUploadLimits {
  readonly maxSimpleUploadBytes?: number | null;
  readonly tusChunkBytes?: number | null;
}

export interface PlanDriveUploadInput {
  readonly byteSize: number;
  readonly network: NetworkKind;
  readonly limits?: DriveUploadLimits | null;
  readonly allowCellularLargeTransfers?: boolean;
  /** Manual "Upload now" override on cellular. */
  readonly forceCellular?: boolean;
}

export interface DriveUploadPlan {
  readonly tier: DriveUploadTier;
  /** Exact chunk size bounded by network and server `capabilities.limits.tus_chunk_bytes`. */
  readonly chunkSizeBytes: number;
  /** Native `outpost-tus` supported bucket chunk size (`4 MiB` or `16 MiB`). */
  readonly nativeChunkSizeBytes: 4194304 | 16777216;
  readonly requiresUnmeteredNetwork: boolean;
  readonly initialStatus: 'queued' | 'waiting_wifi';
}

function positiveIntOrNull(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : null;
}

/**
 * Plans tier (`simple` vs `tus`), adaptive chunk size, and Wi-Fi-by-default hold
 * for a Drive upload (Spec #1132 / Ticket #1154).
 */
export function planDriveUpload(input: PlanDriveUploadInput): DriveUploadPlan {
  const byteSize = Math.max(0, Math.floor(input.byteSize));
  const serverSimpleCap = positiveIntOrNull(input.limits?.maxSimpleUploadBytes);
  const effectiveSimpleMax =
    serverSimpleCap !== null
      ? Math.min(DEFAULT_SIMPLE_UPLOAD_MAX_BYTES, serverSimpleCap)
      : DEFAULT_SIMPLE_UPLOAD_MAX_BYTES;
  const tier: DriveUploadTier = byteSize <= effectiveSimpleMax ? 'simple' : 'tus';

  const isUnmetered = input.network === 'wifi' || input.network === 'ethernet';
  const serverTusChunk = positiveIntOrNull(input.limits?.tusChunkBytes);
  const desiredChunk = isUnmetered
    ? serverTusChunk !== null
      ? Math.min(DEFAULT_TUS_CHUNK_BYTES_WIFI, serverTusChunk)
      : DEFAULT_TUS_CHUNK_BYTES_WIFI
    : serverTusChunk !== null
      ? Math.min(TUS_CHUNK_BYTES_CELLULAR, serverTusChunk)
      : TUS_CHUNK_BYTES_CELLULAR;
  const chunkSizeBytes = Math.max(1, desiredChunk);
  const nativeChunkSizeBytes: 4194304 | 16777216 =
    isUnmetered && chunkSizeBytes >= DEFAULT_TUS_CHUNK_BYTES_WIFI
      ? 16_777_216
      : 4_194_304;

  const requiresUnmeteredNetwork =
    byteSize > CELLULAR_HOLD_BYTES &&
    !input.allowCellularLargeTransfers &&
    !input.forceCellular;
  const initialStatus: 'queued' | 'waiting_wifi' =
    requiresUnmeteredNetwork && input.network === 'cellular' ? 'waiting_wifi' : 'queued';

  return {
    tier,
    chunkSizeBytes,
    nativeChunkSizeBytes,
    requiresUnmeteredNetwork,
    initialStatus,
  };
}

export interface PlanOfflineDownloadInput {
  readonly byteSize: number;
  readonly network: NetworkKind;
  readonly isAutomaticRefresh: boolean;
  readonly allowCellularLargeTransfers?: boolean;
  /** Manual "Download now" override on cellular. */
  readonly forceCellular?: boolean;
}

export interface OfflineDownloadPlan {
  readonly requiresUnmeteredNetwork: boolean;
  readonly initialStatus: 'queued' | 'waiting_wifi';
}

/**
 * Plans whether an `Available Offline` download (explicit mark or automatic delta
 * refresh) should start immediately or hold in `waiting_wifi` on cellular (`>100 MiB`).
 */
export function planOfflineDownload(input: PlanOfflineDownloadInput): OfflineDownloadPlan {
  const byteSize = Math.max(0, Math.floor(input.byteSize));
  const requiresUnmeteredNetwork =
    byteSize > CELLULAR_HOLD_BYTES &&
    !input.allowCellularLargeTransfers &&
    !input.forceCellular;
  const initialStatus: 'queued' | 'waiting_wifi' =
    requiresUnmeteredNetwork && input.network === 'cellular' ? 'waiting_wifi' : 'queued';
  return {
    requiresUnmeteredNetwork,
    initialStatus,
  };
}

/** Returns true whenever a recursive folder totals `>= 1 GiB` and needs user confirmation. */
export function shouldConfirmFolderOffline(summary: DriveFolderSummary): boolean {
  return Number(summary.total_bytes) >= AVAILABLE_OFFLINE_CONFIRM_BYTES;
}

/**
 * Deterministic safe relative path inside `available-offline/` (and native `outpost-offline/`)
 * so overlapping file and folder marks share one physical copy on disk.
 */
export function buildOfflineLocalRelPath(itemId: string, filename: string): string {
  const cleanId = itemId.trim().replace(/[^A-Za-z0-9_-]/g, '_');
  const lastSegment = filename.split(/[/\\]/).filter(Boolean).at(-1) ?? 'file';
  const cleanName = lastSegment.replace(/\0/g, '').trim();
  const safeName =
    !cleanName || cleanName === '.' || cleanName === '..' ? 'file' : cleanName;
  return `${cleanId || 'item'}/${safeName}`;
}
