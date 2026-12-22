import { requireOptionalNativeModule, type EventSubscription } from 'expo-modules-core';

import { DEFAULT_MOBILE_PROTOCOL_REVISION } from '../../outpost-auth-store/src/types';
import {
  validateStartDownloadOptions,
  validateStartTusUploadOptions,
} from './policy';
import type {
  CancelAllTransfersResult,
  StartDownloadOptions,
  StartTusUploadOptions,
  TransferProgressEvent,
  TransferSnapshot,
  TransferStateChangeEvent,
} from './types';

export * from './policy';
export type * from './types';

interface OutpostTusNativeModule {
  startTusUpload(options: Record<string, unknown>): Promise<void>;
  startDownload(options: Record<string, unknown>): Promise<void>;
  pauseTransfer(transferId: string): Promise<boolean>;
  resumeTransfer(transferId: string): Promise<boolean>;
  cancelTransfer(transferId: string): Promise<boolean>;
  cancelAllTransfers(): Promise<{ cancelledTransferIds: string[] }>;
  listTransfers(): Promise<TransferSnapshot[]>;
  addListener(
    eventName: 'onTransferProgress' | 'onTransferStateChange',
    listener: (event: never) => void,
  ): EventSubscription;
}

export class OutpostTusUnavailableError extends Error {
  readonly code = 'native_module_unavailable';

  constructor() {
    super('The outpost-tus native module is not linked in this build.');
    this.name = 'OutpostTusUnavailableError';
  }
}

function nativeModule(): OutpostTusNativeModule {
  const native = requireOptionalNativeModule<OutpostTusNativeModule>('OutpostTus');
  if (!native) {
    throw new OutpostTusUnavailableError();
  }
  return native;
}

export function isOutpostTusAvailable(): boolean {
  return requireOptionalNativeModule('OutpostTus') !== null;
}

/**
 * Copies `sourceUri` into durable app-private staging and schedules a
 * background `tus` upload: iOS `TUSKit` on a background `URLSession`;
 * Android 14+ a User-Initiated Data Transfer job, below 14 a `WorkManager`
 * `dataSync` foreground worker. Resolves once the bytes are staged.
 */
export async function startTusUpload(options: StartTusUploadOptions): Promise<void> {
  const valid = validateStartTusUploadOptions(options);
  await nativeModule().startTusUpload({
    ...valid,
    parentId: valid.parentId ?? null,
    collision: valid.collision ?? null,
    ifMatch: valid.ifMatch ?? null,
    requiresUnmeteredNetwork: valid.requiresUnmeteredNetwork ?? false,
    protocolRevision: valid.protocolRevision ?? DEFAULT_MOBILE_PROTOCOL_REVISION,
    ...(valid.ownerProcess ? { ownerProcess: valid.ownerProcess } : {}),
  });
}

/** Schedules an OS-background `Available Offline` download into durable app storage. */
export async function startDownload(options: StartDownloadOptions): Promise<void> {
  const valid = validateStartDownloadOptions(options);
  await nativeModule().startDownload({
    ...valid,
    expectedBytes: valid.expectedBytes ?? -1,
    requiresUnmeteredNetwork: valid.requiresUnmeteredNetwork ?? false,
    protocolRevision: valid.protocolRevision ?? DEFAULT_MOBILE_PROTOCOL_REVISION,
  });
}

/** Stops a running transfer and keeps its progress. Resolves false for unknown ids. */
export function pauseTransfer(transferId: string): Promise<boolean> {
  return nativeModule().pauseTransfer(transferId);
}

/** Continues a paused or failed transfer from the bytes already sent or received. */
export function resumeTransfer(transferId: string): Promise<boolean> {
  return nativeModule().resumeTransfer(transferId);
}

/**
 * Stops a transfer, deletes its staged bytes, and (for uploads) asks the
 * Instance to drop the `tus` session with `DELETE /api/v1/uploads/{id}`.
 */
export function cancelTransfer(transferId: string): Promise<boolean> {
  return nativeModule().cancelTransfer(transferId);
}

/**
 * Sign-out wipe: stops every upload and download session or job, deletes all
 * staged and partial bytes, and forgets every transfer. Finished
 * `Available Offline` files are left for the caller's storage wipe.
 */
export async function cancelAllTransfers(): Promise<CancelAllTransfersResult> {
  const native = requireOptionalNativeModule<OutpostTusNativeModule>('OutpostTus');
  if (!native) {
    // Nothing native can be running in a build without the module.
    return { cancelledTransferIds: [] };
  }
  const result = await native.cancelAllTransfers();
  return { cancelledTransferIds: [...result.cancelledTransferIds].sort() };
}

/** Every transfer the native side still remembers, including ones that ran while the app was closed. */
export function listTransfers(): Promise<TransferSnapshot[]> {
  return nativeModule().listTransfers();
}

export function addTransferProgressListener(
  listener: (event: TransferProgressEvent) => void,
): EventSubscription {
  return nativeModule().addListener('onTransferProgress', listener as (event: never) => void);
}

export function addTransferStateListener(
  listener: (event: TransferStateChangeEvent) => void,
): EventSubscription {
  return nativeModule().addListener('onTransferStateChange', listener as (event: never) => void);
}
